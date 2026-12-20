---
title: root_4_support 支撑层模块
type: module
source_files:
  - lib/engine/python/history_compaction.py
  - lib/engine/python/search_index.py
  - lib/engine/python/source_surface.py
  - lib/engine/python/stage_map.py
  - lib/engine/python/tree_coverage.py
tags: []
generated_by: fsoft-native
fsoft_page: root_4/root_4_support.md
---
# root_4_support 支撑层模块

## 简介

`root_4_support` 汇聚了 FSoft 原生引擎 Python 侧的五个**支撑性工具模块**。它们本身不对外暴露协议，也不直接生成文章，而是被协议入口、运行时适配器与独立探针在关键时刻调用，承担五类横切职责：

| 文件 | 核心组件 | 职责一句话 |
| --- | --- | --- |
| `lib/engine/python/history_compaction.py` | `_is_full_read` | 识别 agentic 循环里的「整篇文件读」，供历史压缩替换成占位符 |
| `lib/engine/python/search_index.py` | `main` | 独立检索分析入口，只读源码，stdout 只输出检索 JSON |
| `lib/engine/python/source_surface.py` | `_gitmodules_paths` | 「什么算这个项目的源码」的唯一定义处（排除清单） |
| `lib/engine/python/stage_map.py` | `articles_percent` | FSoft 五段进度 → 引擎八段契约的映射（纯函数） |
| `lib/engine/python/tree_coverage.py` | `file_owner` | 补齐 `module_tree` 未收录文件的叶子归属 |

这五个模块共同的特点是：**纯工具、旁路观测、失败不打断编译**。它们要么是纯函数（`stage_map`、`source_surface`、`tree_coverage` 的判定），要么在异常时静默降级（`history_compaction` 不影响消息语义、`search_index` 把失败转成非零退出、`source_surface` 读不到 git 索引就返回空列表）。设计意图一致：支撑逻辑绝不能成为编译失败的原因。

与兄弟模块的关系见文末[与其他模块的关系](#与其他模块的关系)；协议入口与运行时适配器的完整说明分别见 [root_4_entry](root-4-entry.md) 与 [root_4_runtime](root-4-runtime.md)。

## 架构总览

```mermaid
flowchart TB
    subgraph Node["Node 侧（上层）"]
        N1["lib/engine/contract.js<br/>ENGINE_STAGES 契约"]
        N2["lib/search/*<br/>检索消费方"]
        N3["entry.py 协议入口<br/>bridge_progress / action_generate"]
    end

    subgraph Support["root_4_support（本模块）"]
        S1["history_compaction.py<br/>_is_full_read"]
        S2["search_index.py<br/>main"]
        S3["source_surface.py<br/>_gitmodules_paths"]
        S4["stage_map.py<br/>articles_percent"]
        S5["tree_coverage.py<br/>file_owner"]
    end

    subgraph Consumers["Python 侧调用方"]
        C1["channel_breaker.py<br/>install / GuardedModel"]
        C2["fsoft_runtime.py<br/>adopt_tree_coverage"]
        C3["FSoft 依赖分析<br/>AnalysisService"]
    end

    N1 -.枚举对账.-> S4
    N3 --> S4
    N3 --> S3
    N2 --> S2
    C1 --> S1
    C2 --> S5
    S2 --> S3
    S3 --> C3
    S4 -.进度帧.-> N1
```

从图中可以看出两个「枢纽」：

- `source_surface.py` 被**两处**复用——协议入口 `entry.py` 用它组装 `agent_instructions.exclude_patterns`，独立检索 `search_index.py` 也用它排除非源码。这正是它从 `entry.py` 拆出来的根本原因（见下文）。
- `stage_map.py` 是 Node 与 Python **唯一共享的枚举口径**，向上对接 `lib/engine/contract.js` 的 `ENGINE_STAGES`，向下被 `entry.py::bridge_progress` 用于生成进度帧。

## 组件详解

### 1. history_compaction.py —— agentic 历史压缩

**问题背景**：真机实测（job-mw8s9um1-4，单次增量编译）110 次模型请求共 1,039 万输入 token，其中 65.7% 是工具返回的整篇文件内容。模型在 #2–#7 把 16 篇文档整篇读进历史，之后每条请求都把全部 16 篇重发一遍，一直背到第 110 次。这不是故障，而是上游 prompt 的 `WRITE_SET` 只给页面路径（模型必须自己读）+ pydantic-ai agentic 循环默认保留完整历史的叠加效果。

**核心判定 `_is_full_read(part)`**：判断一个 `ToolReturnPart` 是否为「整篇文件读」，需同时满足三个条件：

1. `part` 是 `ToolReturnPart` 实例；
2. `part.content` 是字符串，且匹配 `_FULL_READ` 正则——即 `str_replace_editor` 的 `view` 不带 `view_range` 时返回的 `Here's the result of running \`cat -n\` on <path>:` 形态；
3. 内容行数 ≥ `_MIN_LINES`（**80 行**）。

关键设计取舍：

- **按行数而非字符数**：中文行短（200 行仅约 2900 字符）、英文行长（可到 12000+），按字符数卡阈值会漏判中文页面。行段读（带 `view_range`）通常在 100 行以内，按行数能干净分开。
- **只裁整篇读，不裁行段读**：真机 46 次行段读 vs 24 次整篇读，行段读是模型精准定位的实际依据，裁掉会让它失去工作依据。
- **保护开头 `_PROTECTED_PREFIX = 2`**：第 0 条是 system 提示词，第 1 条是任务定义（`WRITE_SET` / `CHANGE_REPORT`），永不压缩（借鉴 OpenHands 的 `keep_first`）。
- **保留最近 N 次**：`compact_messages(messages, keep_recent)` 从后往前保留最近 `keep_recent` 次整篇读，其余替换成带行数的占位符（借鉴 SWE-agent 的 `LastNObservations` + Claude Code 的「占位符带行数」）。
- **不原地修改**：原始消息对象不动——pydantic-ai 的 `message_history` 在本次 run 之后还要继续用，原地改会让「压缩」变成「永久丢失」。用 `dataclasses.replace` 保持 `ToolReturnPart` 其余字段。

**缓存顾虑不成立**：SWE-agent 警告裁剪会破坏 prompt cache，但本项目上游消息加的 `cache_control` 标记在桥的 `contentToBlocks`（`lib/engine/openai-bridge.js:35-48`）里只取 `type === 'text'`，标记被丢弃；110 次请求零缓存命中（会话记录 `cachedTokens` 全为空），裁剪没有缓存代价。

**接入方式**：由 [channel_breaker.py 的 `install`](root-3.md) 在模型调用出口 `GuardedModel.request` 中调用——压缩只作用于本次请求的消息列表，所有叶子、所有通道都经过它。压缩块数累加到 `ChannelBreaker.compacted_blocks`，供面板显示「省了多少」。`historyCompactionKeep` 由 Node 侧下发（缺省 3，负数关闭压缩；用 `get` 而非下标以兼容热重载窗口）。

### 2. search_index.py —— 独立检索分析入口

**定位**：只读源码，stdout 只输出检索 JSON，**不进入 Wiki 生成管线**。它是给 Node 侧检索子系统（`lib/search/*`）用的独立探针，与生成管线完全解耦。

**`main()` 流程**：

1. `argparse` 解析必填参数 `--repo`；
2. `analyze(str(Path(args.repo).resolve()))` 做实际分析；
3. 任何异常被捕获，向 stderr 打印 `SEARCH_ANALYSIS_FAILED: <exc>` 并返回 **1**（进程边界：把分析失败转成非零退出与可读 stderr，不让脏数据流向父进程）；
4. 成功时用 `json.dumps(..., ensure_ascii=False, separators=(",", ":"))` 把紧凑 JSON 写到 stdout（末尾补 `\n`），返回 0。

**`analyze(repo)` 产出**（`schemaVersion: 1`）：

- `components`：取自 `AnalysisService._analyze_call_graph` 结果的 `functions`，只保留 `id / name / component_type / relative_path / start_line / end_line / language` 七个字段，并把 `relative_path` 的反斜杠统一成正斜杠；
- `calls`：取自 `relationships`，保留 `caller / callee / call_line / is_resolved`；
- `coverage`：`sourceFiles` 数量、`unsupportedFiles` 数量、`supportedLanguages` 列表。

分析时通过 `source_exclude_patterns(repo)` 排除非源码，并置 `use_gitignore=True`。模块顶层把自身目录插入 `sys.path`，以便安全 import `source_surface`（这正是拆分 `source_surface` 的直接受益者——若 import `entry`，协议守卫会污染 stdout，JSON 全进 stderr，父进程一个字节都读不到）。

### 3. source_surface.py —— 源码面定义

**为什么单独成模块**：这套判断原先长在 `entry.py` 里。但 `entry.py` 是**协议入口**，在模块顶层就把 `sys.stdout` 换成只允许协议帧的守卫（`_ProtocolOnly`），因为上游 codewiki 的 `branding.py` / `generate.py` 会往 stdout 打横幅污染协议流。后果是任何 `from entry import source_exclude_patterns` 的调用方 import 瞬间自己的 stdout 也被换掉——探针脚本就踩了这个坑，`print(json)` 全进了 stderr，表现为「构建没有输出 JSON」。把「源码分析面」放到这里，需要这套规则的探针可以安全 import，协议守卫仍只作用于真正的入口。

**排除清单的三个来源**：

| 常量 / 函数 | 排除对象 | 原因 |
| --- | --- | --- |
| `WIKI_PRODUCT_PATTERNS = (".codewiki", "CodeWiki.md")` | 本插件自己的 wiki 产物 | 每轮编译都改写，不能当源码；否则图 diff 恒有变化，每轮都产生纯记账提交 |
| `VENDOR_PATTERNS = ("vendor",)` | 仓库内 vendor 的第三方源码副本 | 不是本仓库源码，分析它们会把依赖当架构，稀释聚类与叶子判定、吃光预算 |
| `dangling_gitlink_patterns(repo_path)` | 孤立 gitlink（tracked 但无 `.gitmodules` 登记的嵌套仓库） | mode 160000，指向另一个仓库，`git checkout` 恢复不出内容；`use_gitignore=True` 只管未跟踪文件，盖不住它 |

**`_gitmodules_paths(repo_path)` 核心组件**：读取仓库根 `.gitmodules`，逐行找出以 `path` 开头的行，取 `=` 后的值（去空白、反斜杠转正斜杠）构成路径集合；文件不存在或不可读时返回空集。「正规 submodule 不排除」——`.gitmodules` 里登记的内容是项目架构的一部分；只收「没有 `.gitmodules` 就永远 checkout 不出来」的孤立指针。

**`dangling_gitlink_patterns`** 通过 `git -C <repo> ls-files --stage -z` 读取索引，筛出 `160000 ` 开头的条目，取 `<sha> <stage>\t<path>` 中的 path，再剔除已在 `_gitmodules_paths` 中登记的路径。读不到索引时返回空列表——**排除是优化，不是编译前置条件，绝不能因它失败让整轮编译挂掉**（30 秒超时、`stdin=DEVNULL`、异常全吞）。

**`source_exclude_patterns(repo_path=None)`**：返回**新列表**而非共享模块级常量——调用方（`RepoAnalyzer`）会把 default 与 user 两组模式合并进自己的字段，共享同一个 list 会互相污染。省略 `repo_path` 时只返回 wiki 产物模式（保持调用方兼容），给了路径才额外排除孤立 gitlink。

> 真机教训（0.16.3）：`.probe-fsoft/src` 是一次探针克隆误提交的 gitlink，18MB / 186 个文件进了分析面，引擎为它建图、聚类、判定叶子，stderr 刷出成片 `Skipping invalid leaf node ...`，最终在 45 分钟引擎超时上限上被进程树终止——整轮编译零产出，而本仓库真正的源码只有 7 个 `.py`。

### 4. stage_map.py —— 阶段映射

**定位**：FSoft 五段进度 → 引擎八段契约的映射，**纯函数、无副作用**。这是 Node 与 Python 唯一共享的枚举口径。契约里的 `ENGINE_STAGES`（`lib/engine/contract.js:21-30`）是面板步骤条、`job.stage` 与取消检查点的共同依据；FSoft 自己的 `ProgressTracker` 只有五段。两边一旦各自漂移，表现是「面板显示在写作，实际已经在校验」——错得不响但很难查。因此映射固定成一张表，并由 `test-engine-python-entry.mjs` 反向断言两边集合完全一致。

**映射表**：

| FSoft 阶段号 | FSoft 名称 | 权重 | → 引擎阶段 |
| --- | --- | --- | --- |
| 1 | Dependency Analysis | 0.40 | `graph` |
| 2 | Module Clustering | 0.20 | `cluster` |
| 3 | Documentation Generation | 0.30 | `articles` |
| 4 | HTML Generation | 0.05 | `validate` |
| 5 | Finalization | 0.05 | `validate` |

4/5 都落在 `validate`：HTML 不做，finalization 是产物整理，两者都属于「文章已写完、在收口」，报成 `articles` 会让面板一直显示在写作。

**引擎契约八段**（`ENGINE_STAGES`，必须与 `lib/engine/contract.js` 完全一致）：`env → graph → cluster → articles → proofread → validate → index → baseline → commit`。FSoft 只覆盖前四段：`env` 由 doctor 承担，`index / baseline / commit` 由 Node 侧后续执行（阶段 3-7），`proofread` 由 Node 在质量门之后执行。

**核心函数 `articles_percent(written, total)`**：按「已写篇数 / 预期篇数」算 `articles` 槽位内的百分比（区间为 `percent_of(3, 0.0)` 到 `percent_of(3, 1.0)`）。不用 `stage_progress`——FSoft 在阶段 3 内的所有 `update_stage` 都被 `if self.verbose:` 门控，而入口传 `verbose=False`，阶段内进度永远是 0；真实篇数才是这段长跑唯一的进度事实。参数无法转浮点或 `total <= 0` 时返回区间下限。

**辅助函数**：

- `is_incremental(description)`：description 含 `incremental update` 即判为增量轮。FSoft 的 `_run_incremental_update` 复用 `start_stage(2, "Incremental Update")`（聚类槽位），照阶段号 2 映射会把 90 分钟的文章写作显示成「聚合类模块」且进度钉在 36%；因此**按 description 认，不按阶段号**。
- `map_stage(fsoft_stage)`：阶段号 → 契约阶段名，未知阶段归 `DEFAULT_ENGINE_STAGE = "articles"`（最耗时、最需可见的阶段），不抛错——进度上报是旁路，不该因版本差异打断编译。
- `percent_of(fsoft_stage, stage_progress)`：与 FSoft `ProgressTracker.get_overall_progress` 同构（已完成阶段权重之和 + 当前阶段权重×阶段内进度），乘 `FSOFT_PROGRESS_CEILING = 90` 并夹到 `[0, 100]`。自己算而不是调 tracker 方法，是为了在不持有实例时（测试与日志回放）也能算，且夹紧非法输入。**进度上限刻意压在 90%**，剩下 10% 留给 Node 收尾，避免「引擎说 100% 但 wiki 还没索引/没提交」的假完成。

### 5. tree_coverage.py —— 模块树覆盖补齐

**问题背景**：上游 `validate_module_file_coverage` 要求「依赖图里出现的每个文件都被某个叶子模块认领」，而 Step 2 的 `repair_tree` 只处理**本轮 `diff.added`** 的组件。历史上某轮没写进树里的文件（新增文件正好落在 `full_fallback` 轮、或当时组件不属于叶子类型）永远不进树，之后每轮增量都会在校验处抛 `Invalid module file coverage: missing=[...]` 且不会自愈。

**核心组件 `file_owner(tree, components, relative_path)`**：调用上游 `module_file_owners(tree, components)` 查询某文件被哪个叶子认领（斜杠分隔路径），返回第一个 owner；无人认领时返回 `None`。

**`adopt_unowned_files(tree, components, opts)`**：按上游自己的规则补挂缺失文件到最合适的已有叶子，返回补挂的文件列表。流程：

1. 空树或空 components 直接返回 `[]`（空树是上游的整仓单页模式，没有叶子可挂）；
2. `expected - owned` 算出 `missing`（`component_files` vs `module_file_owners`）；
3. 对每个缺失文件，先找出该文件的组件 id，筛出合法叶子类型（`compute_valid_leaf_types` + `filter_leaf_nodes`），逐个用 `route_by_rules` 按上游规则路由到叶子；
4. 若规则路由失败，回退到 `_nearest_leaf`——按 `_shared_prefix` 目录最近邻、`len(files)` 文件数、`/`.join(path) 字典序三级排序取最近叶子；
5. 用 `T.add_component` 把组件挂到目标叶子，同时更新 `owner_map`，并记 info 日志。

补挂**不改变任何已写页面**，只把缺失文件里的组件登记到最近的叶子上；校验本身仍由上游执行。

**接入方式**：由 [root_4_runtime 的 `fsoft_runtime.py::adopt_tree_coverage`](root-4-runtime.md) 在增量轮的叶子 agent 运行前调用。注意它必须基于**磁盘最新树**（而非 Step 4 的 `new_tree` 快照）做补挂，且结果要覆盖写、不能走 `_merge_tree`——旧值是新值的真子集，合并会被叶子判据当成「两个分支分给不同组件」而抛错。补挂失败时只记 `detector_notes` 与 warning，不让整轮增量崩掉。

## 依赖关系

```mermaid
flowchart LR
    HC["history_compaction.py"]
    SI["search_index.py"]
    SS["source_surface.py"]
    SM["stage_map.py"]
    TC["tree_coverage.py"]

    CB["channel_breaker.py<br/>root_3"]
    ENT["entry.py<br/>root_4_entry"]
    RT["fsoft_runtime.py<br/>root_4_runtime"]
    CT["contract.js<br/>root_2_contract"]
    SRCH["lib/search/*<br/>root_5 / root_6"]
    UPC["codewiki 上游<br/>AnalysisService / tree / updater"]

    HC -->|compact_messages| CB
    CB -->|install| ENT
    ENT -->|exclude_patterns| SS
    ENT -->|map_stage / percent_of / articles_percent| SM
    SI -->|source_exclude_patterns| SS
    SRCH -->|子进程调用| SI
    RT -->|adopt_unowned_files| TC
    TC -->|module_file_owners / route_by_rules| UPC
    SI -->|AnalysisService| UPC
    CT -.ENGINE_STAGES 对账.-> SM
```

依赖要点：

- **本模块内部仅一条依赖边**：`search_index.py → source_surface.py`。其余四个模块彼此独立，可单独测试。
- **对外依赖方向**：`history_compaction` 被 `channel_breaker` 调用；`stage_map` 与 `source_surface` 被 `entry.py` 调用；`tree_coverage` 被 `fsoft_runtime` 调用；`search_index` 被 Node 检索子系统以子进程方式调用。
- **上游耦合**：`tree_coverage` 与 `search_index` 深度依赖 vendored 的 codewiki 上游包（`leaf_selection`、`module_scope`、`updater.tree`、`AnalysisService`），因此上游 API 漂移是这两个模块的主要维护风险。
- **跨语言契约**：`stage_map` 与 `contract.js` 的 `ENGINE_STAGES` 集合由测试双向对账，是唯一的强一致性约束。

## 数据流

### 历史压缩的数据流

```mermaid
flowchart LR
    A["agentic 循环<br/>message_history"] --> B["GuardedModel.request"]
    B --> C{"compaction_keep >= 0?"}
    C -->|否| H["原样转发上游"]
    C -->|是| D["compact_messages"]
    D --> E["_is_full_read 逐 part 判定"]
    E --> F["早期整篇读 → 占位符<br/>保留最近 keep_recent 次"]
    F --> G["breaker.note_compaction<br/>累加省下的块数"]
    G --> H
    H --> I["上游模型<br/>输入 token 大幅下降"]
```

### 源码排除清单的数据流

```mermaid
flowchart LR
    A["source_exclude_patterns(repo)"] --> B["WIKI_PRODUCT_PATTERNS"]
    A --> C["VENDOR_PATTERNS"]
    A --> D["dangling_gitlink_patterns"]
    D --> E["git ls-files --stage -z"]
    E --> F["筛 mode 160000"]
    F --> G["_gitmodules_paths 读 .gitmodules"]
    G --> H["剔除已登记 submodule"]
    B --> I["新 list（不共享）"]
    C --> I
    H --> I
    I --> J1["entry.py: agent_instructions<br/>.exclude_patterns"]
    I --> J2["search_index.py: analyze<br/>exclude_patterns"]
```

### 阶段映射的数据流

```mermaid
flowchart LR
    A["FSoft ProgressTracker<br/>start/update/complete_stage"] --> B["bridge_progress 替换三方法"]
    B --> C{"增量轮?<br/>is_incremental"}
    C -->|是| D["强制 articles 槽位"]
    C -->|否| E["map_stage 阶段号→契约名"]
    D --> F{"阶段 3 或增量?"}
    E --> F
    F -->|是| G["articles_percent 已写/预期"]
    F -->|否| H["percent_of 权重累加×90"]
    G --> I["emit_progress 协议帧<br/>stage/percent/written/total"]
    H --> I
    I --> J["Node 面板步骤条 / job.stage"]
```

## 组件交互

以一次增量编译为主线，展示五个支撑组件被调度的时序：

```mermaid
sequenceDiagram
    participant Node as Node 侧
    participant Entry as entry.py
    participant SS as source_surface
    participant SM as stage_map
    participant CB as channel_breaker
    participant HC as history_compaction
    participant RT as fsoft_runtime
    participant TC as tree_coverage
    participant Engine as FSoft 引擎

    Node->>Entry: 下发 update 请求（平铺 payload）
    Entry->>SS: source_exclude_patterns(repo)
    SS-->>Entry: 排除清单（wiki 产物+vendor+孤立 gitlink）
    Entry->>CB: install(emptyStreakLimit, historyCompactionKeep)
    Entry->>SM: bridge_progress(adapter, on_stage, docs_dir)
    Entry->>Engine: adapter.generate()
    loop 每个叶子 agent 的每次模型请求
        Engine->>CB: GuardedModel.request(messages)
        CB->>HC: compact_messages(messages, keep)
        HC->>HC: _is_full_read 判定并替换早期整篇读
        HC-->>CB: (新消息列表, 压缩块数)
        CB->>CB: breaker.note_compaction / note(produced)
        CB->>Engine: 上游请求与响应
    end
    Engine->>SM: start/update/complete_stage 事件
    SM->>SM: is_incremental / map_stage / articles_percent / percent_of
    SM-->>Node: emit_progress 协议帧
    Engine->>RT: 增量轮 adopt_tree_coverage
    RT->>TC: adopt_unowned_files(tree, graph, opts)
    TC->>TC: route_by_rules → _nearest_leaf 回退
    TC-->>RT: 补挂的文件列表
    RT-->>Engine: detector_notes 记录补齐结果
    Engine-->>Entry: generate() 完成
    Entry-->>Node: result 协议帧（EngineResult）
```

## 关键流程

### 历史压缩判定流程

```mermaid
flowchart TD
    A["ToolReturnPart"] --> B{"是 ToolReturnPart?"}
    B -->|否| N["不是整篇读"]
    B -->|是| C{"content 是 str?"}
    C -->|否| N
    C -->|是| D{"匹配 _FULL_READ<br/>cat -n 返回形态?"}
    D -->|否| N
    D -->|是| E["_LINE_NO 统计行数"]
    E --> F{"行数 >= 80?"}
    F -->|否| N
    F -->|是| Y["是整篇读 → 可压缩"]
```

`compact_messages` 在此判定基础上：跳过前 2 条保护消息 → 收集所有 `(消息索引, part 索引)` → 保留最近 `keep_recent` 次 → 其余用 `_placeholder` 生成带行数的占位符 → `dataclasses.replace` 构造新 `ModelRequest`（保留 `timestamp / instructions / run_id`）。

### 树覆盖补齐流程

```mermaid
flowchart TD
    A["adopt_unowned_files"] --> B{"tree 和 components 非空?"}
    B -->|否| Z["返回空列表"]
    B -->|是| C["missing = expected - owned"]
    C --> D{"missing 为空?"}
    D -->|是| Z
    D -->|否| E["计算 valid_types / owner_map / leaves"]
    E --> F{"有叶子?"}
    F -->|否| Z
    F -->|是| G["逐缺失文件: 筛 leafable 组件"]
    G --> H["route_by_rules 按上游规则路由"]
    H --> I{"路由到 leaf_path?"}
    I -->|是| K["T.add_component 挂到目标叶子"]
    I -->|否| J["_nearest_leaf 目录最近邻回退"]
    J --> K
    K --> L["更新 owner_map + info 日志"]
    L --> M["返回补挂文件列表"]
```

### 独立检索分析流程

```mermaid
flowchart TD
    A["main()"] --> B["argparse 解析 --repo（必填）"]
    B --> C["Path.resolve() 绝对路径"]
    C --> D["AnalysisService._analyze_structure<br/>exclude=source_exclude_patterns(repo)<br/>use_gitignore=True"]
    D --> E["AnalysisService._analyze_call_graph<br/>(file_tree, repo)"]
    E --> F["筛选 components / calls 字段<br/>relative_path 正斜杠化"]
    F --> G["组装 coverage 统计"]
    G --> H["stdout 输出紧凑 JSON + 换行"]
    H --> I["return 0"]
    D -.异常.-> X["stderr: SEARCH_ANALYSIS_FAILED"]
    E -.异常.-> X
    X --> Y["return 1"]
```

## 运行环境与部署约束

这些 Python 模块依赖一个**独立的 FSoft 原生引擎运行环境**，其构建方式由 `tools/fsoft-engine/setup-env.sh` 固定（`package.json` 的 `files` 字段收录了该脚本与 `lib/` 目录，`engines` 要求 `node >= 24.9.0`、`dsh >= 0.2.0-rc.0`）：

- 该脚本在插件仓库**之外**建 venv，不把 venv 提进 git，也不碰 DSH 进程的 Python；
- 因 FSoft 依赖树中 openai / pydantic-ai-slim / pydantic 版本约束互相打架，正常 `pip install -r` 必然 `ResolutionImpossible`，故脚本用 `--no-deps` 按冻结快照落盘（`locked-requirements.txt` + `constraints.txt`），再 `pip check` 验证依赖闭合；
- 引擎本体以 editable 方式安装（指向仓库内 vendor 的 `vendor/fsoft-codewiki`，含本仓库修复），因此本模块对上游包（`codewiki.src.be.*`）的 import 才能解析到正确版本；
- 脚本还会预下载 `tree-sitter-language-pack` 的 grammar（dart / go / javascript / lean / typescript / vue / zig），否则离线机器首次编译含这些语言的仓库会在图阶段因 `GrammarUnavailableError` 失败。

这一构建约束对本模块的意义：`tree_coverage.py` 与 `search_index.py` 依赖的 vendored 上游 API 版本由该环境保证；`history_compaction.py` 依赖的 `pydantic_ai.messages` 也在其中。详见 [root_4_entry](root-4-entry.md) 对协议入口与 FSoft 环境准备的完整说明。

## 与其他模块的关系

| 相关模块 | 页面 | 关系 |
| --- | --- | --- |
| `root_4_entry` | [root_4_entry.md](root-4-entry.md) | 协议入口 `entry.py`：`action_generate` 调用 `source_surface`，`bridge_progress` 调用 `stage_map`，安装 `channel_breaker`（其内部调用 `history_compaction`） |
| `root_4_runtime` | [root_4_runtime.md](root-4-runtime.md) | `fsoft_runtime.py::adopt_tree_coverage` 调用 `tree_coverage::adopt_unowned_files`；`full_parallel_runtime.py` 共享树合并 |
| `root_3` | [../root_3.md](root-3.md) | `channel_breaker.py::install` 在模型调用出口调用 `history_compaction::compact_messages`；`channel_breaker.py` 自身也在该模块 |
| `root_2_contract` | [../root_2/root_2_contract.md](root-2-contract.md) | `lib/engine/contract.js` 的 `ENGINE_STAGES` 与 `stage_map.py` 双向对账；`validateEngineResult` 校验阶段字段 |
| `root_5` / `root_6` | [../root_5.md](root-5.md) / [../root_6.md](root-6.md) | Node 检索子系统（`lib/search/*`，如 `analyzer.js`、`tools.js`）以子进程方式消费 `search_index.py` 的 JSON |
| `root_4` | [../root_4.md](root-4.md) | 本模块所属的父级分组（Python 引擎运行时与支撑集合） |
