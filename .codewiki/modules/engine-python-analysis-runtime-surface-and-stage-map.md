---
title: 源码分析面与阶段映射
type: module
source_files:
  - lib/engine/python/search_index.py
  - lib/engine/python/source_surface.py
  - lib/engine/python/stage_map.py
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_Source_Analysis_and_Search_Foundation/engine_python_analysis_runtime/engine_python_analysis_runtime_surface_and_stage_map.md
---
# 源码分析面与阶段映射

本模块是 Python 引擎运行时中**两个与协议无关的基础口径模块**，连同独立检索分析入口一起，回答两个跨进程的关键问题：

1. 「什么算这个项目的源码？」——由 `lib\engine\python\source_surface.py` 唯一定义排除清单，供 `lib\engine\python\search_index.py` 与 `lib\engine\python\entry.py` 共用。
2. 「FSoft 的五段进度如何对齐引擎的八段（实为九项枚举）契约？」——由 `lib\engine\python\stage_map.py` 以纯函数固定映射表与百分比算法。

两者都是**纯策略层**：不持有进程、不写文件、不发起模型调用。`search_index.py` 则借用 `source_surface.py` 的口径，提供一条只读源码、仅向 stdout 输出检索 JSON 的独立入口，完全不进入 Wiki 生成管线。

## 组件清单

| 文件 | 核心符号 | 职责 |
| --- | --- | --- |
| `lib\engine\python\search_index.py` | `main`、`analyze` | 独立检索分析入口；调用 `AnalysisService` 构建组件/调用图并以紧凑 JSON 写到 stdout |
| `lib\engine\python\source_surface.py` | `_gitmodules_paths`、`dangling_gitlink_patterns`、`source_exclude_patterns`、`WIKI_PRODUCT_PATTERNS`、`VENDOR_PATTERNS` | 源码分析排除清单的唯一定义处 |
| `lib\engine\python\stage_map.py` | `articles_percent`、`ENGINE_STAGES`、`FSOFT_STAGE_NAMES`、`FSOFT_STAGE_WEIGHTS`、`FSOFT_TO_ENGINE`、`is_incremental`、`map_stage`、`percent_of`、`FSOFT_PROGRESS_CEILING` | FSoft 五段进度 → 引擎契约阶段与整体百分比的映射表 |

相关模块：[协议入口与 JSON-lines 守卫](engine-python-analysis-runtime-protocol-entry.md)、[熔断与增量检查点](engine-python-analysis-runtime-incremental-checkpoint.md)、[通道熔断](engine-python-analysis-runtime-channel-breaker.md)、[工作区检索索引](workspace-search-index.md)。

## 架构总览

```mermaid
flowchart TB
  subgraph Node["Node 侧"]
    A["lib/search/analyzer.js::analyzeWorkspace"]
    B["lib/search/store.js::WorkspaceIndex"]
    C["lib/engine/client.js::runEngine"]
    D["lib/engine/contract.js::ENGINE_STAGES"]
  end

  subgraph Py["Python 侧本模块"]
    E["search_index.py::main / analyze"]
    F["source_surface.py::source_exclude_patterns"]
    G["source_surface.py::dangling_gitlink_patterns"]
    H["source_surface.py::_gitmodules_paths"]
    I["stage_map.py::map_stage / percent_of / articles_percent / is_incremental"]
  end

  subgraph Entry["Python 协议入口"]
    J["entry.py::main / bridge_progress"]
    K["FSoft AnalysisService / ProgressTracker"]
  end

  A -->|"spawn --repo"| E
  E --> F
  F --> G
  G --> H
  E --> K
  E -->|"stdout 单行 JSON"| A
  A -->|"replaceStructure"| B
  C -->|"stdin 请求行"| J
  J -->|"re-export 兼容"| F
  J -->|"替换 tracker 三方法"| K
  K -->|"五段进度回调"| J
  J --> I
  I -.->|"枚举口径双向对账"| D
  J -->|"progress / result 协议行"| C
```

## 源码分析面：`source_surface.py`

### 为什么必须独立成模块

这套排除规则原先定义在 `entry.py`。但 `entry.py` 是**协议入口**：它在模块顶层（import 任何 `codewiki` 模块之前）就把 `sys.stdout` 替换成 `_ProtocolOnly`，普通 `write` / `flush` 全部改道 stderr，只允许协议写出走真实 stdout（详见[协议入口与 JSON-lines 守卫](engine-python-analysis-runtime-protocol-entry.md)）。

于是任何写 `from entry import source_exclude_patterns` 的调用方，import 的一瞬间自己的 stdout 也被守卫接管：探针脚本 `print(json)` 的输出全进入 stderr，父进程读不到任何字节，表现为「构建没有输出 JSON」。

将「源码分析面」拆到 `source_surface.py` 后，职责解耦：

```mermaid
sequenceDiagram
  participant Probe as "search_index.py / 探针脚本"
  participant Surf as "source_surface.py"
  participant Entry as "entry.py"
  participant Out as "真实 stdout"

  Probe->>Surf: "import source_exclude_patterns"
  Note over Surf: "只 import subprocess 与 pathlib<br/>不触碰 sys.stdout"
  Probe->>Out: "print(json.dumps(result))"
  Note over Entry: "仅在真正作为协议入口运行时<br/>顶层 sys.stdout = _ProtocolOnly()"
  Entry->>Surf: "re-export 兼容既有 import 路径"
```

`entry.py` 仍保留 `from source_surface import VENDOR_PATTERNS, WIKI_PRODUCT_PATTERNS, dangling_gitlink_patterns, source_exclude_patterns` 的 re-export，不破坏既有调用点。

### 三层排除规则

`source_exclude_patterns(repo_path=None)` 返回给 FSoft 依赖分析的排除清单，按来源分三层：

| 层级 | 常量 / 函数 | 内容 | 要挡住的问题 |
| --- | --- | --- | --- |
| 1. Wiki 产物 | `WIKI_PRODUCT_PATTERNS = (".codewiki", "CodeWiki.md")` | 本插件每轮编译改写的产物 | 不能把生成结果当成源码分析 |
| 2. vendor 副本 | `VENDOR_PATTERNS = ("vendor",)` | 仓库内 tracked 的第三方源码副本（见各目录 `FORK.md`） | 依赖的副本不是本仓库架构；否则图里冒出成百无关组件，聚类与叶子判定被稀释，编译预算被吃光 |
| 3. 孤立 gitlink | `dangling_gitlink_patterns(repo_path)` | 索引中 mode `160000` 且未在 `.gitmodules` 登记的嵌套仓库指针 | `git checkout` 根本不会恢复其内容，但 `use_gitignore=True` 对 tracked 条目无效，引擎会把整个嵌套仓库当成源码 |

为什么第 2、3 层缺一不可：`use_gitignore=True` 只管未跟踪文件；`VENDOR_PATTERNS` 只覆盖 tracked 的 vendor 目录；`dangling_gitlink_patterns` 只覆盖 mode `160000` 的孤立指针。三者互补，新的 vendor 目录需要显式加入 `VENDOR_PATTERNS`。

`repo_path` 省略时只返回前两层（`WIKI_PRODUCT_PATTERNS` + `VENDOR_PATTERNS`），保持调用方兼容；给出路径时才追加孤立 gitlink 检查。函数每次返回**新列表**而不是共享模块级常量，因为调用方（`RepoAnalyzer`）会把 default 与 user 两组模式合并进自己的字段，共享同一个 list 会造成互相污染。

### 孤立 gitlink 的识别流程

```mermaid
flowchart TD
  A["dangling_gitlink_patterns(repo_path)"] --> B["git -C repo ls-files --stage -z<br/>timeout=30 stdin=DEVNULL"]
  B -->|"异常 或 returncode != 0"| Z["返回空列表<br/>排除是优化，不是编译前置条件"]
  B -->|"成功"| C["按 NUL 切分，筛选以 160000 开头的条目"]
  C --> D["解析 '160000 sha stage\tpath'<br/>路径反斜杠转正斜杠"]
  D -->|"无 gitlink"| Z
  D -->|"有 gitlink"| E["_gitmodules_paths(repo_path)"]
  E --> F["读取 .gitmodules 中所有 path = 值<br/>不可读则空集"]
  F --> G["返回未登记的 gitlink 相对路径列表"]
```

历史事故（0.16.3）：本仓库 `.probe-fsoft/src` 是一次探针克隆误提交的 gitlink，18MB / 186 个文件进入分析面；引擎为其建图、聚类、判定叶子节点，stderr 刷出成片 `Skipping invalid leaf node ... - not found in components`，最终在 45 分钟引擎超时上限被进程树终止，整轮编译零产出——而仓库真正的源码只有 7 个 `.py`。正规 submodule（`.gitmodules` 有登记）**不排除**，因为它是项目架构的一部分。

## 独立检索分析入口：`search_index.py`

这是与 Wiki 生成完全隔离的只读分析进程：stdout 只输出检索 JSON，不进入生成管线，也不触发任何模型调用或写盘。

### `analyze(repo)` 的执行链

```mermaid
flowchart LR
  A["Path(args.repo).resolve()"] --> B["AnalysisService()"]
  B --> C["_analyze_structure<br/>include_patterns=None<br/>exclude_patterns=source_exclude_patterns(repo)<br/>use_gitignore=True"]
  C --> D["_analyze_call_graph(structure['file_tree'], repo)"]
  D --> E["投影字段并规范化 relative_path 斜杠"]
  E --> F["schemaVersion 1 字典"]
```

输出结构固定为 `schemaVersion: 1`，包含三部分：

| 字段 | 来源 | 保留字段 |
| --- | --- | --- |
| `components` | `result["functions"]` | `id`、`name`、`component_type`、`relative_path`、`start_line`、`end_line`、`language`；`relative_path` 统一把 `\` 替换为 `/` |
| `calls` | `result["relationships"]` | `caller`、`callee`、`call_line`、`is_resolved` |
| `coverage` | `result["source_files"]` 与 `result["call_graph"]` | `sourceFiles`（数量）、`unsupportedFiles`、`supportedLanguages` |

### 进程边界与 Node 侧契约

`main()` 解析必填参数 `--repo`，把 `analyze()` 的结果以 `json.dumps(result, ensure_ascii=False, separators=(",", ":"))` 加换行写到 stdout 并返回 0；任何异常都被捕获，向 stderr 打印 `SEARCH_ANALYSIS_FAILED: {exc}` 并返回 1。这样「进程层退出码」与「可机读结果」严格分离。

调用方是 `lib\search\analyzer.js::analyzeWorkspace`，其契约细节见[工作区检索索引](workspace-search-index.md)：

```mermaid
sequenceDiagram
  participant JS as "analyzeWorkspace"
  participant Py as "search_index.py::main"
  participant Svc as "AnalysisService"
  participant DB as "WorkspaceIndex"

  JS->>Py: "spawn python search_index.py --repo workspace<br/>env: PYTHONIOENCODING=utf-8, PYTHONUTF8=1, CODEWIKI_NO_KEYRING=1"
  Py->>Svc: "analyze(resolved repo)"
  Svc-->>Py: "structure + call_graph"
  Py-->>JS: "stdout 单行紧凑 JSON, exit 0"
  alt "异常"
    Py-->>JS: "stderr SEARCH_ANALYSIS_FAILED, exit 1"
    JS-->>JS: "INDEX_NOT_READY: 退出码 + stderr"
  else "成功"
    JS->>JS: "校验 schemaVersion===1 且 components/calls 为数组"
    JS->>DB: "replaceStructure(analysis)"
  end
  Note over JS: "超时或 AbortSignal 时 terminateProcessTree<br/>默认 timeoutMs=5000"
```

## 阶段映射：`stage_map.py`

这是 Node 与 Python 唯一共享的**枚举口径**。契约侧 `ENGINE_STAGES`（`lib\engine\contract.js`，见 [契约校验、质量门与校对](contract-validation-quality-gate-and-proofreading.md)）是面板步骤条、`job.stage` 与取消检查点的共同依据；FSoft 自己的 `ProgressTracker` 只有五段。两边各自漂移的表现是「面板显示在写作，实际已经在校验」——错得不响但很难查。

因此映射被固定成表，并由 `test-engine-python-entry.mjs` 反向断言两边集合完全一致：改一边不改另一边，测试立刻红。

### 双口径枚举对照

`ENGINE_STAGES` 的九项顺序即契约推进顺序（文档注释称「八段契约」，对应 FSoft 之外的九项枚举，其中 `proofread` 由 Node 侧在质量门之后执行）：

| 引擎契约阶段 | 含义 | 承担方 | FSoft 阶段号 |
| --- | --- | --- | --- |
| `env` | 解释器与依赖锁定校验（`doctor`） | `entry.py` | — |
| `graph` | 依赖图构建（无 LLM） | FSoft | 1 → `Dependency Analysis` |
| `cluster` | 模块聚类（LLM） | FSoft | 2 → `Module Clustering` |
| `articles` | 模块文章写作（LLM） | FSoft | 3 → `Documentation Generation` |
| `proofread` | 语义校对（LLM，质量门后） | Node 侧 | — |
| `validate` | 文章质量门 | FSoft 收口 + Node 侧 | 4 → `HTML Generation`；5 → `Finalization` |
| `index` | `cw index` | Node 侧 | — |
| `baseline` | `cw meta update`（仅完整成功推进） | Node 侧 | — |
| `commit` | 自动提交 `.codewiki/` 与 `CodeWiki.md` | Node 侧 | — |

`FSOFT_STAGE_NAMES` 与 `FSOFT_STAGE_WEIGHTS` 是 FSoft `ProgressTracker` 的镜像，权重依次为 `0.40 / 0.20 / 0.30 / 0.05 / 0.05`；权重若漂移，整体进度条会在阶段交界处跳变。

`FSOFT_TO_ENGINE` 固定为 `{1: "graph", 2: "cluster", 3: "articles", 4: "validate", 5: "validate"}`。第 4、5 段都落在 `validate`：HTML 生成不做，Finalization 是产物整理，两者都属于「文章已写完、在收口」，报成 `articles` 会让面板一直显示在写作。未知阶段不抛错，归到 `DEFAULT_ENGINE_STAGE = "articles"`——进度上报是旁路，任何时刻都不该因为版本差异把编译打断，且第 3 段是耗时最长、最需要让用户看见的阶段。

### 进度上限与百分比算法

FSoft 只覆盖契约前四段（`env` 由 doctor 承担，`index / baseline / commit` 由 Node 侧在阶段 3-7 执行），因此 `FSOFT_PROGRESS_CEILING = 90`，刻意留出 10% 给 Node 收尾，避免「引擎说 100% 但 wiki 还没索引/没提交」的假完成。

`percent_of(fsoft_stage, stage_progress)` 与 FSoft `ProgressTracker.get_overall_progress` 同构：

```text
p = clamp(stage_progress, 0, 1)
completed = sum(FSOFT_STAGE_WEIGHTS[s] for s in range(1, n))
current = FSOFT_STAGE_WEIGHTS[n] * p
percent = clamp(round((completed + current) * 90), 0, 100)
```

非法阶段号返回 0，非法阶段内进度按 0.0 处理。自己重算而不调用 tracker 方法的原因：需要在**不持有 tracker 实例**时也能算（测试与日志回放都要用），且必须夹紧非法输入。

例如阶段 3 起点 `percent_of(3, 0.0) = (0.40 + 0.20) * 90 = 54%`，阶段 3 终点 `percent_of(3, 1.0) = 81%`。这正是 `articles_percent` 的区间 `[54, 81]`。

### 增量轮特判与 `articles_percent`

FSoft 的 `_run_incremental_update` 复用 `start_stage(2, "Incremental Update")` 的槽位，但整轮都在逐页写文章。照阶段号 2 映射成 `cluster` 会让面板把 90 分钟的文章写作显示成「聚合类模块」，进度还钉死在 `percent_of(2, 0.0) = 36%`。因此阶段号是 FSoft 的私有槽位，`description` 才是语义来源：

- `INCREMENTAL_DESCRIPTION_MARKER = "incremental update"`
- `is_incremental(description)` 做大小写不敏感的子串判断
- 命中时 `INCREMENTAL_ENGINE_STAGE = "articles"`，百分比区间取 `INCREMENTAL_FSOFT_STAGE = 3` 的 `[54, 81]`

`articles_percent(written, total)` 按「已写篇数 / 预期篇数」计算 `articles` 槽位内的百分比：

```text
lo = percent_of(3, 0.0) = 54
hi = percent_of(3, 1.0) = 81
ratio = clamp(written / total, 0, 1)   # 转换失败或 total <= 0 时 ratio = 0
return round(lo + (hi - lo) * ratio)
```

为什么不用 `stage_progress`：FSoft 在阶段 3 内的所有 `update_stage` 都被 `if self.verbose:` 门控，而 `entry.py` 传的是 `verbose=False`，阶段内进度永远是 0；真实篇数才是这段长跑唯一的进度事实。

### 阶段决策流程

```mermaid
flowchart TD
  A["start_stage / update_stage / complete_stage"] --> B{"is_incremental(description)?"}
  B -->|"是"| C["增量模式: stage = articles<br/>区间取 INCREMENTAL_FSOFT_STAGE = 3"]
  B -->|"否"| D["map_stage(fsoft_stage)<br/>未知归 DEFAULT_ENGINE_STAGE = articles"]
  C --> E{"增量或阶段 3?"}
  D --> E
  E -->|"是"| F["articles_percent(written, total)<br/>优先用叶子合并进度 leaf_done/leaf_total"]
  E -->|"否，且阶段 1 有逐文件解析计数"| G["percent_of(1, parsed / parsed_total)"]
  E -->|"其它"| H["percent_of(stage, stage_progress)"]
  F --> I["emit_progress: stage, percent, writtenCount, totalCount, detail"]
  G --> I
  H --> I
  I --> J["上限 90%，余下 10% 留给 Node 收尾"]
```

`entry.py::bridge_progress` 替换 `adapter.progress_tracker` 的 `start_stage` / `update_stage` / `complete_stage` 三个方法，按上表把 FSoft 事件转成协议帧；阶段切换与完成走 `force=True` 强制重算 `writtenCount`（超时判 partial 的关键帧），普通 `update_stage` 按 `_WRITTEN_RECOUNT_SEC = 2.0` 节流。完整桥接逻辑见[协议入口与 JSON-lines 守卫](engine-python-analysis-runtime-protocol-entry.md)。

## 端到端协作

```mermaid
flowchart LR
  subgraph Surface["源码分析面"]
    S1["source_surface.py<br/>排除清单"]
    S2["search_index.py<br/>只读 JSON 分析"]
    S3["entry.py<br/>re-export 兼容"]
  end
  subgraph Stage["进度口径"]
    M1["stage_map.py<br/>纯函数映射"]
    M2["entry.py::bridge_progress<br/>协议帧"]
  end
  subgraph Consumers["消费者"]
    N1["Node: analyzeWorkspace / WorkspaceIndex"]
    N2["Node: runEngine / 面板步骤条 / job.stage"]
    N3["FSoft: AnalysisService / ProgressTracker"]
  end

  S1 --> S2
  S1 --> S3
  S2 --> N1
  S3 --> N3
  N3 -->|"五段进度"| M2
  M2 --> M1
  M1 --> N2
  M2 --> N2
```

## 与系统其它模块的关系

| 关联模块 | 关系 |
| --- | --- |
| [engine_python_analysis_runtime_protocol_entry](engine-python-analysis-runtime-protocol-entry.md) | 消费 `source_surface.py`（re-export）与 `stage_map.py`；独占 stdout 协议守卫，故排除规则必须外置 |
| [engine_python_analysis_runtime_incremental_checkpoint](engine-python-analysis-runtime-incremental-checkpoint.md) | 增量轮的状态持久化与文件归属判定；增量轮的阶段识别依赖 `is_incremental` |
| [workspace_search_index](workspace-search-index.md) | `analyzeWorkspace` 启动 `search_index.py`，校验 `schemaVersion` 并调用 `WorkspaceIndex.replaceStructure` |
| [Contract_Validation,_Quality_Gate,_and_Proofreading](contract-validation-quality-gate-and-proofreading.md) | `lib\engine\contract.js` 的 `ENGINE_STAGES` 与 `validateEngineResult` 是 `stage_map.py` 的契约对端 |
| [Engine_Invocation_and_Native_Runner_node_python_client](engine-invocation-and-native-runner-node-python-client.md) | `lib\engine\client.js::runEngine` 消费 progress/result 协议行，按 `writtenCount` 判定 timeout/silence 后的 partial 交付 |
| [fsoft_engine_tooling_probes_and_environment](fsoft-engine-tooling-probes-and-environment.md) | 探针脚本与 `setup-env.sh` 建立闭合的 FSoft venv；探针正是 `source_surface.py` 解耦的直接受益者 |

## 构建、配置与测试依赖

- `package.json` 声明插件为 Node >= 24.9.0、默认通道驱动上游 FSoft Python 引擎（需本地 Python 3.10+ 与闭合依赖 venv），`files` 字段包含整个 `lib` 目录，因此本模块的三个 `.py` 随包发布；`tools/fsoft-engine/setup-env.sh` 与锁定清单同在发布清单中。
- `cordis.patch.yml` 的 `nativeEnginePython`（可由环境变量 `DSH_CODEWIKI_PYTHON` 覆盖）与 `nativeEngineEntry`（默认 `lib/engine/python/entry.py`）决定运行时解释器；`search_index.py` 由 `lib\search\analyzer.js` 按同一解释器解析路径启动，并注入 `PYTHONIOENCODING=utf-8`、`PYTHONUTF8=1`、`CODEWIKI_NO_KEYRING=1`。
- `tools/fsoft-engine/setup-env.sh` 以 `--no-deps` 安装冻结快照、`pip check` 验证依赖闭合、预下载 tree-sitter language pack grammar 并做 import 冒烟；这是 `source_surface.py` 中 `use_gitignore=True` 与 `AnalysisService` 能正常工作的环境前提。
- `test-engine-python-entry.mjs` 反向断言 `stage_map.ENGINE_STAGES` 与 `lib\engine\contract.js::ENGINE_STAGES` 集合完全一致，是两侧枚举漂移的守门测试。

## 排障要点

| 现象 | 根因与检查点 |
| --- | --- |
| 探针脚本 `print(json)` 父进程读不到输出 | 误从 `entry.py` import 排除规则，导致 `_ProtocolOnly` 劫持 stdout；改从 `source_surface.py` import |
| 图里出现大量与本项目无关的组件、编译 45 分钟零产出 | 检查 `source_exclude_patterns(repo)` 是否覆盖新增 vendor 目录与孤立 gitlink（`git ls-files --stage` 中 mode `160000` 且不在 `.gitmodules`） |
| 面板显示在「聚类」却已写文章、进度钉在 36% | 增量轮 `start_stage(2, "Incremental Update")` 被按阶段号映射；确认 `is_incremental(description)` 与 `INCREMENTAL_ENGINE_STAGE` |
| 阶段 3 长时间停在 54% | `verbose=False` 下 FSoft `stage_progress` 恒为 0；应由 `articles_percent` 按真实 `written/total` 或叶子合并进度推进，并依赖心跳帧区分「慢」与「僵死」 |
| 引擎报 100% 但 wiki 未索引/未提交 | `FSOFT_PROGRESS_CEILING` 被改动；引擎侧上限必须保持 90% |
| 进度帧阶段名在构造时抛错、面板校对格子不亮 | `ENGINE_STAGES` 与 `lib\engine\contract.js` 漂移；运行双向对账测试 |
