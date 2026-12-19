---
title: Python 运行时并行适配器（engine_python_runtime_parallel_adapters）
type: module
source_files:
  - lib/engine/python/fsoft_runtime.py
  - lib/engine/python/full_parallel_runtime.py
  - lib/engine/python/tree_coverage.py
tags: []
generated_by: fsoft-native
fsoft_page: engine_runtime_and_platform_foundation/engine_python_runtime/engine_python_runtime_parallel_adapters.md
---
# Python 运行时并行适配器（engine_python_runtime_parallel_adapters）

## 简介

本模块承载 FSoft 原生 Python 引擎的**受控并行**改造。上游 CodeWiki 的两条主流程默认都是严格串行的：全量生成逐模块 `await`，增量更新在单个 `docsDir` 里逐叶子执行。串行意味着单篇文档约 12 分钟、整轮轻易耗尽 180 分钟预算。本模块通过“运行时适配（runtime patch）”的方式，只替换上游最关键的两个热点方法，把互不依赖的工作并发起来，同时严格保留上游语义：

- **全量轮**：把同一父节点下的兄弟模块并发执行，父模块仍等所有子模块结束；各并行分支对 `module_tree.json` 的写入按 read-merge-write 合并，绝不互相覆盖。
- **增量轮**：给每个叶子独立的工作副本并行完成模型调用，再按原顺序合并真实页面变化；同一页被多个叶子修改时，后序叶子在已合并现场串行重跑，从而保留串行语义而不把保守写集里的 `overview` 当成全局串行锁。
- **覆盖补齐**：把依赖图里历史遗留、从未被任何叶子认领的文件补挂到最近的叶子，避免上游 `validate_module_file_coverage` 每轮都失败且无法自愈。

一个关键设计约束是**不静默降级**：所有适配都通过源码锚点定位上游方法，锚点一旦变化则安装直接失败并抛错，绝不会退回另一套算法而让人误以为并行已生效。

三个核心文件及其职责：

| 文件 | 核心组件 | 作用阶段 | 一句话职责 |
| --- | --- | --- | --- |
| `lib/engine/python/full_parallel_runtime.py` | `_install_shared_tree_io` | 全量生成 | 安装模块级并行，并在 FileManager 类层面串行化 `module_tree.json` 的读改写 |
| `lib/engine/python/fsoft_runtime.py` | `run_leaf_agents` | 增量更新 | 替换 Step 5，实现叶子隔离并行、冲突串行重跑与断点续跑 |
| `lib/engine/python/tree_coverage.py` | `file_owner` | 增量更新（Step 5 前置） | 查询/补齐未归属文件的叶子归属 |

本模块由入口协议层在每次生成前安装，详见 [入口协议与阶段映射](engine-python-runtime-entry-protocol.md)；模型通道熔断作为 `BaseException` 穿过这些并行分支，详见 [模型防护与历史压缩](engine-python-runtime-model-guard.md)。

## 架构总览

```mermaid
flowchart TB
    subgraph NODE["Node 侧（引擎运行时）"]
        CLIENT["lib/engine/client.js::runEngine<br/>启动引擎进程，收发协议帧"]
        NATIVE["native-run.js<br/>下发 moduleConcurrency / updateOptions"]
    end

    subgraph ENTRY["Python 入口（entry.py）"]
        MAIN["main / handle_request"]
        ACT["action_generate"]
        BREAK["channel_breaker.install<br/>安装模型通道熔断"]
        CFG["config: module_concurrency<br/>update_options / request_limit"]
    end

    subgraph ADAPTERS["本模块：并行适配器"]
        FULL["full_parallel_runtime<br/>install_full_runtime<br/>_install_shared_tree_io"]
        INC["fsoft_runtime<br/>install_incremental_runtime<br/>run_leaf_agents"]
        COV["tree_coverage<br/>file_owner / adopt_unowned_files"]
    end

    subgraph UPSTREAM["上游 FSoft 引擎"]
        DG["DocumentationGenerator<br/>_generate_modules_in_order"]
        IU["IncrementalUpdater._run<br/>Step 5 sequential leaf agents"]
        FM["file_manager<br/>save_json / load_json"]
        VA["validate_module_file_coverage"]
    end

    CLIENT --> NATIVE --> MAIN --> ACT
    ACT --> CFG
    ACT --> BREAK
    ACT -->|"所有轮次"| FULL
    ACT -->|"is_update=True"| INC
    INC --> COV
    FULL -.->|"替换方法"| DG
    FULL -.->|"类方法加锁包装"| FM
    INC -.->|"替换 Step 5 源码段"| IU
    COV -.->|"补挂后仍由上游校验"| VA
```

适配器采用**安装（install）而非继承**的方式切入上游：在进程内直接改写类属性或类方法，并且都做了幂等与冲突检测（`__dsh_runtime__` 标记、`_INSTALLED` 标志、“已被其它适配器替换”检查）。这样上游主流程的其余部分保持原文执行，改动面被压缩到单一方法/单一源码段。

## 依赖关系

```mermaid
flowchart LR
    subgraph INPUT["输入依赖"]
        ENTRY["entry.py<br/>action_generate"]
        OPTS["UpdateOptions<br/>moduleConcurrency / extra.resume"]
        CFGPATCH["cordis.patch.yml<br/>moduleConcurrency 配置"]
    end

    subgraph CORE["并行适配器核心"]
        FPR["full_parallel_runtime.py"]
        FSR["fsoft_runtime.py"]
        TC["tree_coverage.py"]
    end

    subgraph UP["上游 codewiki 包"]
        DG["DocumentationGenerator"]
        IU["IncrementalUpdater / _WholeRepoReport"]
        LA["LeafAgentRunner"]
        UP_TREE["updater.tree<br/>leaf_dependents / node_at / owner_map / add_component"]
        CHANGE["change_report<br/>active_set / order_active"]
        REFS["reference_index.inverse"]
        SCOPE["module_scope<br/>component_files / module_file_owners / route_by_rules"]
        LEAFSEL["leaf_selection<br/>compute_valid_leaf_types / filter_leaf_nodes"]
        PAGES["updater.pages<br/>page_hashes / changed_pages / page_path / remove_page"]
        RECORD["UpdateRecord"]
    end

    subgraph LOCAL["本地兄弟模块"]
        SS["source_surface.py"]
        SM["stage_map.py"]
        CB["channel_breaker.py"]
    end

    ENTRY --> FPR
    ENTRY --> FSR
    CFGPATCH --> OPTS --> FSR
    OPTS --> FPR
    FSR --> TC
    FSR --> LA
    FSR --> UP_TREE
    FSR --> CHANGE
    FSR --> REFS
    FSR --> PAGES
    FSR --> RECORD
    FSR --> IU
    TC --> SCOPE
    TC --> LEAFSEL
    TC --> UP_TREE
    FPR --> DG
    FPR --> SCOPE
    SS --> ENTRY
    SM --> ENTRY
    CB --> ENTRY
```

要点：

- `fsoft_runtime.py` 通过 `from full_parallel_runtime import write_tree_exclusive` 复用全量运行时的**独占覆盖写**能力，用于把基于磁盘最新树算出的补挂结果直接写回，绕过会被误判为冲突的合并逻辑。这是两个适配器之间的直接耦合点。
- `tree_coverage.py` 使用上游 `module_scope`、`leaf_selection` 与 `updater.tree` 的公开规则，保证补挂判据与上游一致；校验本身仍由上游 `validate_module_file_coverage` 执行，本模块不替代校验。
- 并发度来自 Node 侧配置：入口把 `moduleConcurrency`（经 `max(1, min(x, 8))` 归一）写入 `config["module_concurrency"]`；`cordis.patch.yml` 将其声明为 1–8，0 表示跟随 `maxConcurrency`。全量轮据此设置模块级信号量，增量轮据此设置叶子批处理大小。

## 组件一：全量模块并行与共享树 IO（`full_parallel_runtime.py`）

### 目标与不变量

上游 `_generate_modules_in_order` 是 `for module_path, module_name in processing_order: await ...` 的严格串行循环。本适配器只替换这一个方法，并保证四条不变量：

1. 父模块必须等它所有子模块结束，拓扑顺序不能被并行破坏；
2. 并行分支各自向 `module_tree` 添加的子模块都要合并回主树，不能互相覆盖；
3. 单个模块失败不拖垮同批其它模块，但失败清单最终仍上抛（上游 1b4af43 起“有模块失败即 raise”的判据不能被并行化吃掉）；
4. 每个模块开始前从**磁盘**重读 `module_tree`（子模块可能是兄弟分支刚写入的），用磁盘状态而非内存快照决定它是否还有子节点、`components` 是什么。

调度策略是“按初始树递归、孩子先全部 `await`、再生成父页”。父节点此时尚未占用并发槽位，因此不需要 AgentSlots 那种“父等待时让出槽位”的复杂机制，也不会自锁。

### `_install_shared_tree_io` 的工作机制

```mermaid
flowchart TD
    A["install_full_runtime(concurrency)"] --> B{"已安装 _INSTALLED?"}
    B -->|是| Z["直接返回（幂等）"]
    B -->|否| C{"_generate_modules_in_order<br/>已被其它适配器替换?"}
    C -->|是| E["抛 RuntimeError<br/>拒绝重复安装"]
    C -->|否| D["_install_shared_tree_io()"]
    D --> D1["保存原始 file_manager 类方法<br/>_ORIG_LOAD / _ORIG_SAVE"]
    D1 --> D2["在 FileManager 类上包装 save_json / load_json<br/>仅针对 module_tree.json，其他文件原样透传"]
    D2 --> D3["_IO_INSTALLED = True<br/>全进程只装一次"]
    D3 --> F["替换 DocumentationGenerator._generate_modules_in_order"]
    F --> G["_INSTALLED = True<br/>记录 concurrency 日志"]

    D2 --> SAVE["save_json(data, filepath)"]
    D2 --> LOAD["load_json(filepath)"]
    SAVE --> S1["持有 _TREE_LOCK"]
    S1 --> S2["original_load 读现有树"]
    S2 --> S3["_merge_tree(existing, data)<br/>只补缺 + 真冲突报错"]
    S3 --> S4["original_save 写回"]
    LOAD --> L1["持有 _TREE_LOCK<br/>original_load 直接读"]
```

为什么必须在**类方法**上加锁而不是只替换 `documentation_generator` 模块里的名字：并行分支各自 `from codewiki.src.utils import file_manager` 拿到的是同一个类对象，而真实后端（`pydantic_ai_backend` / `caw_backend`）还会用自己 import 的那份。若只改一处引用，两条分支的 read-modify-write 会互相覆盖，后写者的子模块直接丢失。`_TREE_LOCK` 是一把 `threading.RLock`，保护进程内所有对 `module_tree.json` 的访问。

### `_merge_tree` 的冲突判据

`_merge_tree(base, incoming, path)` 负责把分支树合并回主树，只补缺，真冲突显式报错。它区分两类节点：

- **父模块的 `components`** 是整棵子树的组件并集。两个分支各自新增不同子模块时，写回的并集本就不同——这是信息互补，取并集即可。
- **叶子模块的 `components`** 就是它的组件归属。同一叶子被两个分支分给不同组件是真矛盾，静默取一会丢内容且无法回溯，必须报错。
- **真子集不是矛盾**：树里记着 3 个组件、某分支看到 4 个，说明另一分支还没见到本轮新符号；子集关系下同样取并集。只有“两边都有对方没有的组件”才算真冲突。

`write_tree_exclusive(filepath, mutate)` 则用于另一场景：调用方已经基于磁盘最新状态算出了完整目标树（例如 `adopt_tree_coverage` 的补挂结果），此时再走一次合并会被误判为叶子组件冲突（旧值是新值的真子集），导致整轮中断。该函数在锁内做一次“读 → `mutate` → 覆盖写”，跳过合并；它要求 `install_full_runtime()` 已经执行过，否则抛错。

### 全量并行执行流程

```mermaid
flowchart TB
    A["_run_parallel"] --> B{"module_tree 非空?"}
    B -->|否| C["整仓单页分支<br/>preserve_incomplete_overviews<br/>run_module_agent → validate → save_json → rename overview"]
    B -->|是| D["concurrency = max(1, current_concurrency)<br/>semaphore = asyncio.Semaphore"]
    D --> E["asyncio.gather 调度所有顶层 _walk"]
    E --> F["_walk: 递归 gather 所有 children"]
    F --> G["_walk: children 全部结束后 await _run_module(当前节点)"]
    G --> H["_run_module: 进入 semaphore 后从磁盘重读 module_tree"]
    H --> I{"_node_at 找到节点?"}
    I -->|否| J["failures += 模块已不存在"]
    I -->|是| K{"DocumentationGenerator.is_leaf_module?"}
    K -->|是| L["backend.run_module_agent<br/>核心组件 = node.components"]
    K -->|否| M["gen.generate_parent_module_docs"]
    L --> N{"异常?"}
    M --> N
    N -->|CancelledError| N1["向上抛出"]
    N -->|其它异常| N2["failures += 错误<br/>记录日志，不中断同批"]
    F --> O["所有顶层结束后生成仓库 overview<br/>generate_parent_module_docs([])"]
    O --> P["validate_module_file_coverage(磁盘树, components)"]
    P --> Q["organize_docs(working_dir, config_layout)"]
    C --> P
    Q --> R{"failures 非空?"}
    R -->|是| S["raise RuntimeError<br/>Documentation failed for modules: ..."]
    R -->|否| T["return working_dir"]
```

三个收尾动作必须保留：`validate_module_file_coverage` 覆盖校验、`organize_docs` 页面归位、失败清单上抛。`ChannelBreakerTripped` 是 `BaseException` 子类，在 `_run_module` 的 `except Exception` 之外，会一路穿到入口 `action_generate` 的显式收口。

## 组件二：增量叶子隔离并行与断点（`fsoft_runtime.py`）

### 目标与语义保证

上游把所有叶子放在一个 `docsDir` 里串行执行。本适配器给每个叶子独立的工作副本，并行完成模型调用，再按原顺序合并真实页面变化；同一页被多个叶子修改时，后序叶子在**已经合并的现场**串行重跑。这样既保留串行语义，也不必把保守写集里共同出现的 `overview` 当成全局串行锁。

只替换 `IncrementalUpdater._run` 的 Step 5，其余增量主流程仍执行上游原文。`ADAPTER_VERSION = 2`，断点文件名 `dsh_leaf_checkpoint.json`。

安装通过源码锚点定位：

```
_STEP5_START = "    # ---- Step 5: sequential leaf agents\n"
_STEP5_END   = "    # ---- Step 6.1: generate any page still missing"
```

`install_incremental_runtime()` 读取当前 `_run` 源码，`textwrap.dedent` 后定位两个锚点；任一锚点找不到就抛 `RuntimeError("FSoft IncrementalUpdater Step 5 源码锚点不匹配，拒绝安装运行时适配")`。定位成功后用一段替换文本（设置 `self._dsh_graph_diff = diff` 并 `await _dsh_run_leaf_agents(...)`）拼回源码，在保留原模块命名空间的字典里 `exec(compile(...))`，生成的新函数打上 `__dsh_runtime__ = True` 标记并替换类属性。重复安装时检测到标记直接返回。

### 断点账本与签名

```mermaid
flowchart TD
    A["run_leaf_order"] --> B["_signature(updater, order, new_tree, new_graph)"]
    B --> B1["材料：adapter 版本 / record.revision / options<br/>（剔除 extra.resume）/ tree / graph / order"]
    B1 --> B2["_canonical 归一：model_dump / 排序 dict / 排序 set / list"]
    B2 --> B3["json.dumps(sort_keys) → sha256 十六进制签名"]
    B3 --> C["_load_completed(updater, signature)"]
    C --> D{"opts.extra.resume 开启<br/>且断点文件存在?"}
    D -->|否| E["completed = {}"]
    D -->|是| F{"saved.version == ADAPTER_VERSION<br/>且 saved.signature == 签名?"}
    F -->|是| G["按 index 升序 _merge_delta<br/>把已完成叶子的账本并回 record<br/>日志：从断点恢复 N 个叶子"]
    F -->|否| H{"resumeBaselineDocsDir 是有效目录?"}
    H -->|否| I["抛 RuntimeError<br/>签名变化且无可恢复受管基线，拒绝混用旧现场"]
    H -->|是| J["删除 docs_dir → copytree(baseline)<br/>保留断点文件字节，返回 {} 全部重跑"]
```

账本以 `_RECORD_LISTS` 为粒度：`calls`、`verdicts`、`pages_written`、`pages_removed`、`write_set_violations`、`detector_notes`、`errors`，外加 `write_sets`。`_delta(record)` 深拷贝这些字段，`_merge_delta(record, delta)` 把它们 `extend`/`update` 回 `UpdateRecord`。`write_checkpoint` 用临时文件 + `flush` + `os.fsync` + `os.replace` 保证原子落盘；`clear_checkpoint` 在正常收尾时删除断点。

### 叶子隔离并行主流程

```mermaid
flowchart TB
    A["run_leaf_agents"] --> B["active_set(reports) → order_active(active, new_tree, new_graph)"]
    B --> C{"whole_repo 且 order 长度 > 1?"}
    C -->|是| D["折叠为单个 overview 叶子<br/>detector_notes 记录折叠数量"]
    C -->|否| E["保持原顺序"]
    D --> F["adopt_tree_coverage(updater, new_tree, new_graph)"]
    E --> F
    F --> G["run_leaf_order(...)"]

    G --> H["dep = leaf_dependents; inv = inverse(ref_index)<br/>rec.active = 每叶子的 page/mode/order"]
    H --> I["limit = max(1, min(moduleConcurrency, 8))"]
    I --> J["为每个叶子算 roles=_write_roles、component_ids<br/>whole_repo 时组件取所有 leaf_nodes"]
    J --> K["workspaces = tempfile.mkdtemp<br/>（位于 docs_dir 同目录）"]
    K --> L["按 batch=limit 分批"]

    L --> M["pending = 本批未完成叶子<br/>asyncio.gather(isolated(t))"]
    M --> N["isolated: copytree docs_dir 到 workspace<br/>忽略断点文件；记录 workspace_baseline<br/>复制 config/record/tree，构造 LeafAgentRunner.run()"]
    N --> O["_page_changes = changed_pages(baseline, page_hashes(workspace))<br/>返回 changes 与 task_tree != new_tree 标志"]

    O --> P{"逐叶子：changes 与 claimed 冲突?<br/>或 tree_changed?"}
    P -->|是| Q["丢弃隔离分支页面结果<br/>保留 calls/detector_notes 进账本<br/>在主 docs_dir 串行 rerun<br/>serial 增量并入 completed[key]"]
    P -->|否| R["_apply_page 逐页 copy2/remove 回主 docs_dir<br/>_merge_delta 并回 record<br/>completed[key] = _delta(task_record)"]
    Q --> S["claimed 更新；write_checkpoint 写断点"]
    R --> S
    S --> T{"还有批次?"}
    T -->|是| L
    T -->|否| U["clear_checkpoint + finally 删除 workspaces"]
```

`isolated(task)` 的关键点：

- 工作副本用 `shutil.copytree` 从 `updater.docs_dir` 复制，忽略 `CHECKPOINT_FILENAME` 及其 `.*` 变体，避免把断点带进每个叶子；
- `config = copy.copy(updater.config)` 并把 `config.docs_dir` 指向 workspace，`task_record` 与 `task_tree` 都是独立副本，互不污染；
- `target = _WholeRepoReport(report, P.OVERVIEW_STEM)`（整仓模式）或 `report` 本身；
- 模型调用异常被捕获并写入 `task_record.errors`，不抛出，保证同批其它叶子继续；
- `_page_changes` 用 `P.changed_pages(before, P.page_hashes(workspace))` 精确识别真实页面变化，而不是依赖保守写集。

**冲突处理**是核心：`conflict = bool(changes & claimed) or tree_changed`。一旦冲突，隔离分支的页面结果被丢弃（模型调用仍计入本轮账本——对应 `discarded["calls"]` 与补充的 `detector_notes`），随后在已经合并的主 `docs_dir` 上用同一个 `LeafAgentRunner` 串行重跑；重跑产生的账本增量被并入 `discarded`。无冲突时则把每个变化的 stem 通过 `_apply_page` 顺序搬回主目录，并合并账本。批内 `claimed` 集合保证“后序叶子看到前序叶子已合并的现场”。

`run_leaf_order` 被注释为“适配器与测试共用的公开 seam”，是并行语义的可测试入口。`run_leaf_agents` 在整仓模式下把多个活动单元折叠成一次 overview 运行，并在开始时调用 `adopt_tree_coverage`。

## 组件三：树覆盖补齐（`tree_coverage.py`）

### 问题背景

上游 `validate_module_file_coverage` 要求“依赖图里出现的每个文件都被某个叶子认领”，而 Step 2 的 `repair_tree` 只处理**本轮 `diff.added`** 的组件。于是历史上某轮没写进树里的文件（例如新增文件正好落在 full_fallback 轮，或当时组件不属于叶子类型）永远不进树，之后每轮增量都会在校验处抛 `Invalid module file coverage: missing=[...]`，且不会自愈。

本模块按上游自己的规则补挂：同文件 → 同目录 → 邻居多数 → 目录最近邻。补挂不改变任何已写页面，只把缺失文件里的组件登记到最近的叶子上；校验仍由上游执行。

### `file_owner` 与补挂算法

```mermaid
flowchart TD
    A["adopt_unowned_files(tree, components, opts)"] --> B{"tree 或 components 为空?"}
    B -->|是| Z["返回 []<br/>整仓单页模式无叶子可挂"]
    B -->|否| C["expected = component_files(全部 components)<br/>owned = set(module_file_owners(tree, components))<br/>missing = sorted(expected - owned)"]
    C --> D{"missing 为空?"}
    D -->|是| Z2["返回 []"]
    D -->|否| E["valid_types = compute_valid_leaf_types<br/>owner_map = T.owner_map(tree)<br/>leaves = _leaf_files(tree, components)"]
    E --> F{"leaves 为空?"}
    F -->|是| Z3["返回 []"]
    F -->|否| G["逐文件 rel in missing"]

    G --> H["ids = components 中 relative_path == rel 的 cid<br/>leafable = filter_leaf_nodes(ids, components, valid_types)"]
    H --> I["对 leafable or ids 逐个 route_by_rules<br/>取首个 decision.leaf_path 作为 target"]
    I --> J{"target 仍为空?"}
    J -->|是| K["target = _nearest_leaf(rel, leaves)<br/>按共享目录前缀深度、文件数、路径排序取最近"]
    J -->|否| L["对每个 cid: T.add_component(tree, target, cid)<br/>owner_map[cid] = target；adopted += rel"]
    K --> L
    L --> M{"还有 missing?"}
    M -->|是| G
    M -->|否| N["返回 adopted 文件列表"]
```

- `file_owner(tree, components, relative_path)` 是轻量查询接口：返回认领该文件的叶子路径（斜杠分隔），无人认领时返回 `None`。它基于上游 `module_file_owners`，不修改树。
- `_leaf_files` 遍历 `T.iter_nodes(tree)`，跳过有 `children` 的节点，建立“叶子路径 → 认领文件集合”的映射。
- `_nearest_leaf` 用 `_shared_prefix`（比较目录段的共同前缀长度）衡量就近程度，先按 `-proximity` 再按文件数、路径排序，取最小者作为兜底目标。

### 与增量适配器的集成

`adopt_tree_coverage`（在 `fsoft_runtime.py` 中）把本模块的 `adopt_unowned_files` 接入增量 Step 5 之前，并处理两个易错细节：

1. **必须基于磁盘最新树**而不是 Step 4 的 `new_tree` 快照做补挂——盘上可能已被本仓库历史轮次写下更多节点，用快照会丢掉它们；
2. 补挂结果必须**覆盖写**：因为旧值是新值的真子集，走 `_merge_tree` 会被叶子判据当成“两个分支分给不同组件”而抛错。因此调用 `write_tree_exclusive(path, mutate)`，其中 `mutate` 调 `adopt_unowned_files` 收集 `adopted` 列表。

整仓模式（`updater.whole_repo`）直接跳过补挂。补挂异常被捕获并写入 `record.detector_notes`（`文件归属补齐失败：...`），不会让整轮增量崩溃。

## 配置与并发控制

| 配置项 | 来源 | 作用 | 约束 |
| --- | --- | --- | --- |
| `moduleConcurrency` | `cordis.patch.yml` → Node payload → `config["module_concurrency"]` | 全量轮模块级信号量、增量轮叶子批处理大小 | 1–8；0 跟随 `maxConcurrency`；代码侧再 `max(1, min(x, 8))` 归一 |
| `extra.resume` | `updateOptions` | 是否启用增量断点续跑 | 布尔；关闭时 `_load_completed` 返回空 |
| `extra.resumeBaselineDocsDir` | `updateOptions` | 签名变化时可恢复的受管基线目录 | 必须是有效目录，否则签名变化即拒绝运行 |
| `request_limit` | payload | 单模块 LLM 请求上限（入口默认 300） | 1–1000；影响并行分支内的 agent 循环预算 |
| `emptyStreakLimit` / `historyCompactionKeep` | payload | 模型通道熔断阈值与历史压缩保留块数 | 熔断作为 `BaseException` 穿过并行分支 |

运行环境由 `tools/fsoft-engine/setup-env.sh` 以冻结快照 `--no-deps` 安装、editable 挂载 FSoft 源码并预下载 tree-sitter grammar；`package.json` 声明默认通道走该 Python 引擎（需本机 Python 3.10+ 与闭合依赖环境），并将 `lib/`（含这些适配器）随包发布。并发相关约定见 [构建与配置](build-and-config.md)。

## 可观测性与验证

- **阶段映射**：`stage_map.py::articles_percent` 按“已写篇数 / 预期篇数”计算 articles 槽位百分比。因为 FSoft 在阶段 3 内的 `update_stage` 被 `if self.verbose:` 门控而入口传 `verbose=False`，真实篇数是这段长跑唯一的进度事实；它属于 [入口协议与阶段映射](engine-python-runtime-entry-protocol.md)。
- **进度桥**：入口的 `bridge_progress` 把适配器运行中的阶段写到 `record`，供 Node 侧 `runEngine` 的 `onProgress` 消费；静默超时判定依赖入口心跳，与并行分支无关。
- **探测脚本**：`tools/fsoft-engine/probe-graph-parallel.py` 等用于验证并行图行为，见 [FSoft Engine 探针](fsoft-engine-probes.md)。
- **失败可见性**：模块级失败汇总进 `failures` 并最终 `raise RuntimeError`；叶子级失败进 `record.errors` 并经入口的 `_failed_blockers` 转成 `partial` 终态的 blockers，避免“模型连续空产出被读成整轮无需改动”。

## 与其他模块的关系

```mermaid
flowchart LR
    SELF["本模块<br/>parallel_adapters"]
    PARENT["Python 运行时<br/>engine_python_runtime.md"]
    GUARD["模型防护与历史压缩<br/>engine_python_runtime_model_guard.md"]
    PROTO["入口协议与阶段映射<br/>engine_python_runtime_entry_protocol.md"]
    SRC["源码面与依赖图<br/>engine_python_runtime_source_surface.md"]
    EXEC["引擎执行<br/>engine_runtime_execution_client.md"]
    PLAN["规划与质量门<br/>engine_planning_quality_gate.md"]
    PROBE["FSoft Engine 探针<br/>fsoft_engine_probes.md"]

    PARENT --> SELF
    PROTO -->|"安装适配器 / 下发并发度"| SELF
    SELF -->|"ChannelBreakerTripped 穿透"| GUARD
    SELF -->|"排除产物路径来自"| SRC
    EXEC -->|"runEngine 启动并收协议帧"| PROTO
    SELF -->|"产物经质量门校验"| PLAN
    PROBE -->|"并行行为验证"| SELF
```

- 上级总览：[Python 运行时](engine-python-runtime.md)、[引擎运行时与平台基础](engine-runtime-and-platform-foundation.md)。
- 安装与调用链：[入口协议与阶段映射](engine-python-runtime-entry-protocol.md)；进程启动与协议帧收发见 [引擎执行客户端](engine-runtime-execution-client.md)。
- 熔断与历史压缩：[模型防护与历史压缩](engine-python-runtime-model-guard.md)；源码面排除规则（`.codewiki/`、`CodeWiki.md`、孤立 gitlink）见 [源码面与依赖图](engine-python-runtime-source-surface.md)。
- 产物落地前的契约与质量校验：[规划质量门](engine-planning-quality-gate.md)。
