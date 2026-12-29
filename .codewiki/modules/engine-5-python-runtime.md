---
title: Python 运行时支撑层（engine_5_python_runtime）
type: module
source_files:
  - lib/engine/python/full_parallel_runtime.py
  - lib/engine/python/history_compaction.py
  - lib/engine/python/search_index.py
  - lib/engine/python/source_surface.py
  - lib/engine/python/stage_map.py
  - lib/engine/python/tree_coverage.py
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5/engine_5_python_runtime.md
---
# Python 运行时支撑层（engine_5_python_runtime）

## 简介

本模块汇集了 `dsh-codewiki` 原生引擎通道所依赖的六个 Python 运行时文件，位于 `lib/engine/python/` 下。它们承担两类职责：

1. **原生 FSoft 引擎的运行期适配与观测**：以"最小侵入、锚点失效即拒绝启动"的方式修补上游 `FSoft-AI4Code/CodeWiki`（仓库内 vendor 副本，见 [fsoft-engine.md](fsoft-engine.md)）的串行瓶颈、上下文膨胀与树覆盖缺口，并把 FSoft 的五段私有进度翻译成插件的契约阶段。
2. **独立的只读源码检索入口**：直接调用 FSoft 的依赖分析服务，向工作区搜索子系统提供结构化组件/调用图 JSON，不进入 Wiki 生成管线。

本模块是 [engine_5.md](engine-5.md) 的 Python 侧底座；与之协作的 Node 侧质量门、任务状态与工作区检索分别见 [engine_5_quality_gate.md](engine-5-quality-gate.md)、[engine_5_job_state.md](engine-5-job-state.md)、[engine_5_workspace_search.md](engine-5-workspace-search.md)；协议入口 `entry.py`、模型熔断 `channel_breaker.py` 与增量并行 `fsoft_runtime.py` 见 [CodeWiki_Generation_Engine_Pipeline/engine_4.md](engine-4.md)。

## 总体架构

```mermaid
flowchart TB
  subgraph NODE["Node 宿主侧"]
    HOST["cordis 插件 index.js"]
    CLIENT["协议客户端 lib/engine/client.js"]
    NATIVE["原生运行编排 lib/engine/native-run.js"]
    SEARCH["工作区检索 lib/search/analyzer.js"]
  end
  subgraph PY["Python 运行时（本模块 + 引擎入口）"]
    ENTRY["协议入口 lib/engine/python/entry.py"]
    SURFACE["source_surface.py<br/>源码排除清单"]
    STAGE["stage_map.py<br/>五段到契约阶段映射"]
    PARALLEL["full_parallel_runtime.py<br/>全量模块并行与树合并"]
    COVER["tree_coverage.py<br/>未归属文件补挂"]
    COMPACT["history_compaction.py<br/>整篇读历史压缩"]
    BREAKER["channel_breaker.py<br/>空产出熔断"]
    IDX["search_index.py<br/>独立检索分析入口"]
  end
  subgraph FSOFT["vendor/fsoft-codewiki（上游引擎）"]
    GEN["DocumentationGenerator"]
    FM["FileManager"]
    UPD["IncrementalUpdater"]
    ANALYSIS["AnalysisService"]
  end
  HOST --> NATIVE --> CLIENT
  NATIVE --> SEARCH
  CLIENT -->|"一行 JSON 请求 + 协议帧"| ENTRY
  SEARCH -->|"spawn --repo"| IDX
  ENTRY --> SURFACE
  ENTRY --> BREAKER
  ENTRY -->|"install_full_runtime"| PARALLEL
  ENTRY -->|"bridge_progress"| STAGE
  UPD -->|"adopt_tree_coverage"| COVER
  BREAKER -->|"compact_messages"| COMPACT
  PARALLEL -->|"patch 类方法"| GEN
  PARALLEL -->|"patch save_json/load_json"| FM
  COVER -->|"write_tree_exclusive"| PARALLEL
  IDX --> SURFACE
  IDX --> ANALYSIS
  COMPACT -.->|"GuardedModel.request"| BREAKER
```

## 核心组件一览

| 文件 | 核心符号 | 职责摘要 |
| --- | --- | --- |
| `lib\engine\python\full_parallel_runtime.py` | `_install_shared_tree_io`、`install_full_runtime`、`configure_full_runtime`、`_merge_tree`、`write_tree_exclusive`、`parallel_tree_merge_scope` | 把全量生成的严格串行循环替换为保持拓扑序的受控并行，并串行化 `module_tree.json` 的读改写 |
| `lib\engine\python\history_compaction.py` | `_is_full_read`、`compact_messages`、`_placeholder`、`_replace_content` | 识别 agentic 历史中早期的整篇文件读，替换为带行数的占位符以削减输入 token |
| `lib\engine\python\search_index.py` | `main`、`analyze` | 只读源码、stdout 仅输出检索 JSON 的独立 CLI 入口 |
| `lib\engine\python\source_surface.py` | `_gitmodules_paths`、`dangling_gitlink_patterns`、`source_exclude_patterns`、`WIKI_PRODUCT_PATTERNS`、`VENDOR_PATTERNS` | "什么算本仓库源码"的排除清单唯一定义处 |
| `lib\engine\python\stage_map.py` | `articles_percent`、`map_stage`、`percent_of`、`is_incremental`、`ENGINE_STAGES` | FSoft 五段进度与引擎契约阶段之间的纯函数映射 |
| `lib\engine\python\tree_coverage.py` | `file_owner`、`adopt_unowned_files`、`_nearest_leaf` | 把依赖图中未收录的文件按上游规则补挂到最近的已有叶子模块 |

## 组件详解

### 全量并行运行时：`full_parallel_runtime.py`

上游 `DocumentationGenerator._generate_modules_in_order` 是严格串行的 `for module_path, module_name in processing_order: await ...`，单篇约 12 分钟；16 节点仓库串行会耗尽 180 分钟预算。本文件只替换这一个方法，并保证四条不变量：

1. 父模块必须等所有子模块结束，拓扑顺序不被并行破坏；
2. 并行分支各自新增的子模块都合并回主 `module_tree`，不能互相覆盖；
3. 单个模块失败不拖垮同批其它模块，失败清单仍按上游 `1b4af43` 的判据上抛；
4. 每个模块开始前从**磁盘**重读 `module_tree`，用磁盘状态判断是否为叶子及 `components`，而非内存快照。

```mermaid
flowchart TB
  A["install_full_runtime(concurrency)"] --> B["校验 _generate_modules_in_order 仍是原函数"]
  B --> C["_install_shared_tree_io<br/>在 FileManager 类上串行化读写"]
  C --> D["_generate_modules_in_order 代理<br/>del processing_order"]
  D --> E["_run_parallel"]
  E --> F{"module_tree 非空?"}
  F -->|"是"| G["parallel_tree_merge_scope()"]
  G --> H["asyncio.gather 顶层 _walk"]
  H --> I["_walk: 先 gather 所有子模块"]
  I --> J["_run_module: semaphore 内重读磁盘树"]
  J --> K{"is_leaf_module(node)?"}
  K -->|"是"| L["backend.run_module_agent"]
  K -->|"否"| M["generate_parent_module_docs"]
  H --> N["generate_parent_module_docs([])<br/>生成仓库总览"]
  F -->|"否：整仓单页"| O["preserve_incomplete_overviews<br/>run_module_agent(module_path=[])"]
  O --> P["validate_module_file_coverage + save_json<br/>repo_overview.md 归位 overview.md"]
  N --> Q["validate_module_file_coverage"]
  P --> Q
  Q --> R["organize_docs(working_dir, config_layout)"]
  R --> S{"failures 非空?"}
  S -->|"是"| T["raise RuntimeError Documentation failed for modules"]
  S -->|"否"| U["return working_dir"]
```

**共享 IO 与合并语义（`_install_shared_tree_io`）**：并行分支各自 `from codewiki.src.utils import file_manager` 拿到同一个类对象，因此必须在**类方法**上而非 `documentation_generator` 模块的局部名字上串行化 `save_json` / `load_json`；只针对 basename 为 `module_tree.json` 的文件生效，其余文件路径原样透传。仅在 `parallel_tree_merge_scope()` 的 `asyncio` 上下文内，`save_json` 才按 `read → _merge_tree → write` 处理；增量轮 Step 4 重聚类 `new_tree` 落盘与串行补缺页处在窗外，走权威覆盖。

`_merge_tree` 区分两类 `components`：父节点的值是整棵子树的组件并集，取并集即可；叶子节点的值是组件归属，只有两边**互不包含**（既非子集也非超集）才判为真冲突并抛 `RuntimeError`。子集关系被刻意放行——0.17.17 补挂写盘曾因"树里 3 个组件、分支看到 4 个"被误判，导致真机 `job-mw0rkcel-0` 整轮 `articles` 中断。

`write_tree_exclusive(filepath, mutate)` 在 `_TREE_LOCK` 内做无合并的读→改→覆盖写，供调用方已基于磁盘最新状态算出完整目标树的场景使用（如 [tree_coverage.py](#树覆盖补齐treecoveragepy) 的补挂）。它要求先调用 `install_full_runtime()`，否则抛错。

并发度由 `configure_full_runtime(concurrency)` 在构造 generator 之前设置，`current_concurrency()` 读取；`1` 即上游原始串行。安装幂等，但若 `DocumentationGenerator._generate_modules_in_order` 已被其它适配器替换则直接失败，不静默退回串行。`ChannelBreakerTripped` 是 `BaseException` 子类，可穿透 `_run_module` 的 `except Exception` 与 `asyncio.gather`，由 `entry.py::action_generate` 显式收口为整轮熔断终态（见 [engine_4.md](engine-4.md)）。

### 历史压缩：`history_compaction.py`

真机 `job-mw8s9um1-4`（单次增量编译）110 次模型请求共 1,039 万输入 token，其中 65.7% 是工具返回的整篇文件内容：模型在 #2–#7 把 16 篇文档整篇读进历史，之后每条请求都重发全部 16 篇。本文件沿用 SWE-agent `LastNObservations` 的思路（保留最近 n 个 observation），加上 Claude Code 的"占位符带行数"与 OpenHands 的"保护开头"。

```mermaid
flowchart LR
  A["messages: ModelRequest / ModelResponse"] --> B{"索引 >= _PROTECTED_PREFIX(2)<br/>且为 ModelRequest?"}
  B -->|"是"| C["_is_full_read(part)"]
  B -->|"否"| Z["原样保留"]
  C --> D{"ToolReturnPart + str 内容<br/>匹配 _FULL_READ<br/>且 _LINE_NO 行数 >= 80?"}
  D -->|"是"| E["记录 (消息索引, part 索引)"]
  D -->|"否"| Z
  E --> F["keep_from = max(0, len(positions) - keep_recent)"]
  F --> G["drop 早期位置"]
  G --> H["_replace_content(dataclasses.replace)<br/>_placeholder 带页数与行数"]
  H --> I["返回 (新消息列表, 被替换块数)"]
```

判据要点：

- ``_FULL_READ = re.compile(r"Here's the result of running `cat -n` on ([^:\n]+):")`` 与 ``_LINE_NO = re.compile(r"^\s*(\d+)\t", re.MULTILINE)`` 识别不带 `view_range` 的 `str_replace_editor view` 整篇读；
- 阈值按**行数** `_MIN_LINES = 80` 而非字符数：中文 200 行约 2,900 字符，用 4,000 字符阈值会漏判中文页面；行段读通常不足 100 行，按行数可干净分开（真机 46 次行段读 vs 24 次整篇读，且 16 篇整篇读中 10 篇再未被任何 `view_range` 访问）；
- `_PROTECTED_PREFIX = 2` 保护开头的 system 提示词与任务定义（WRITE_SET / CHANGE_REPORT）；
- `compact_messages` 不原地修改消息对象，用 `dataclasses.replace` 生成新的 `ToolReturnPart` 并重建 `ModelRequest`，因为 pydantic-ai 的下一次 run 还要带完整 `message_history`，原地修改会把"压缩"变成"永久丢失"；
- 占位符形如 `Old environment output for <page>: (<lines> lines omitted). Use str_replace_editor with command=view and view_range ...`，引导模型精准重读。

缓存顾虑在本项目不成立：`lib/engine/openai-bridge.js:35-48` 的 `contentToBlocks` 只取 `type === 'text'`、丢弃 `cache_control` 标记，110 次请求零缓存命中，因此裁剪没有 prompt cache 代价。该函数由 [engine_4.md](engine-4.md) 的 `channel_breaker.install(empty_streak_limit, compaction_keep)` 在 `GuardedModel.request` 入口调用，`compaction_keep < 0` 表示关闭压缩，替换块数计入 `ChannelBreaker.compacted_blocks` 供面板展示节省量。

### 阶段映射：`stage_map.py`

纯函数、无副作用，是 Node 与 Python 唯一共享的枚举口径。契约枚举 `ENGINE_STAGES` 为 `env`、`graph`、`cluster`、`articles`、`proofread`、`validate`、`index`、`baseline`、`commit`，与 [engine_2.md](engine-2.md) 的 `lib/engine/contract.js` 保持一致并由 `test-engine-python-entry.mjs` 反向双向断言，防止"面板显示在写作、实际已进校验"这类静默漂移。

| FSoft 阶段号 | FSoft 名称 | 权重 | 映射的契约阶段 |
| --- | --- | --- | --- |
| 1 | Dependency Analysis | 0.40 | `graph` |
| 2 | Module Clustering | 0.20 | `cluster` |
| 3 | Documentation Generation | 0.30 | `articles` |
| 4 | HTML Generation | 0.05 | `validate` |
| 5 | Finalization | 0.05 | `validate` |

- `map_stage` 对未知阶段返回 `DEFAULT_ENGINE_STAGE = "articles"`，进度上报是旁路，不因版本差异打断编译。
- `percent_of(fsoft_stage, stage_progress)` 与 FSoft `ProgressTracker.get_overall_progress` 同构（已完成阶段权重和 + 当前阶段权重 × 阶段内进度），再乘 `FSOFT_PROGRESS_CEILING = 90` 并夹紧到 `[0, 100]`。上限刻意压在 90%，因为 `env` 由 `doctor` 承担，`index` / `baseline` / `commit` 由 Node 侧收尾执行，避免"引擎报 100% 但 wiki 尚未索引/提交"的假完成。
- `is_incremental(description)` 以 `INCREMENTAL_DESCRIPTION_MARKER = "incremental update"` 识别增量轮。FSoft `_run_incremental_update` 复用 `start_stage(2, "Incremental Update")` 占用"模块聚类"槽位，按阶段号会误报 `cluster` 并把进度钉在 36%；因此以 `description` 语义为准，映射为 `articles`（`INCREMENTAL_ENGINE_STAGE`），并在 `INCREMENTAL_FSOFT_STAGE = 3` 的区间内算百分比。
- `articles_percent(written, total)` 按 `percent_of(3, 0.0)` 到 `percent_of(3, 1.0)`（即 36%–63%）的区间线性插值。FSoft 阶段 3 内所有 `update_stage` 都被 `if self.verbose:` 门控而 `entry.py` 传入 `verbose=False`，`stage_progress` 恒为 0，真实已写篇数才是这段长跑唯一的进度事实。

`entry.py::bridge_progress` 替换 `adapter.progress_tracker` 的 `start_stage` / `update_stage` / `complete_stage`，组合本模块的 `map_stage`、`percent_of`、`articles_percent`、`is_incremental`，并叠加文档指纹计数与心跳线程；进度帧最终经 `emit_progress` 进入 Node 侧协议流。

### 树覆盖补齐：`tree_coverage.py`

上游 `validate_module_file_coverage` 要求依赖图中每个文件都被某个叶子模块认领，而 Step 2 的 `repair_tree` 只处理本轮 `diff.added` 的组件。历史上某轮落在 `full_fallback` 或当时组件不属于叶子类型的文件会永远不进树，此后每轮增量都在校验处抛 `Invalid module file coverage: missing=[...]` 且不会自愈。

本文件按上游自己的规则补挂，不改变任何已写页面，只把缺失文件里的组件登记到最近的叶子：

```mermaid
flowchart TD
  A["adopt_unowned_files(tree, components, opts)"] --> B{"tree 与 components 均非空?"}
  B -->|"否：整仓单页模式"| Z["返回空列表"]
  B -->|"是"| C["expected = component_files(components)<br/>owned = module_file_owners(tree, components)<br/>missing = sorted(expected - owned)"]
  C --> D{"missing 为空?"}
  D -->|"是"| Z
  D -->|"否"| E["valid_types = compute_valid_leaf_types<br/>owner_map = T.owner_map(tree)<br/>leaves = _leaf_files(tree, components)"]
  E --> F{"leaves 为空?"}
  F -->|"是"| Z
  F -->|"否"| G["逐个缺失文件 rel"]
  G --> H["ids = 该文件的所有组件 id<br/>leafable = filter_leaf_nodes(ids, components, valid_types)"]
  H --> I["对 leafable 或 ids 依次调用<br/>route_by_rules 上游规则"]
  I --> J{"找到 decision.leaf_path?"}
  J -->|"是"| K["target = decision.leaf_path"]
  J -->|"否"| L["_nearest_leaf: 按 _shared_prefix 最大<br/>文件数最少、路径字典序最小"]
  K --> M["T.add_component(tree, target, cid)<br/>owner_map[cid] = target"]
  L --> M
  M --> N["记录 adopted 与 dsh 日志"]
```

核心符号：

- `file_owner(tree, components, relative_path)`：查询文件被哪个叶子认领，返回斜杠分隔路径或 `None`；
- `_leaf_files(tree, components)` 用 `T.iter_nodes(tree)` 跳过有 `children` 的节点，构建"叶子路径 → 认领文件集合"；
- `_nearest_leaf(file_rel, leaves)` 的排序键为 `(-proximity, len(files), "/".join(path))`，其中 `proximity` 是候选叶子文件与待挂文件目录共用前缀的最长长度；
- `adopt_unowned_files` 由 [engine_4.md](engine-4.md) 中的 `fsoft_runtime.adopt_tree_coverage` 在 `write_tree_exclusive` 锁内调用，且必须基于磁盘最新树而非 Step 4 的 `new_tree` 快照：盘上可能已被历史轮次写下更多节点，且补挂结果需要权威覆盖而非走 `_merge_tree`（旧值是新值的真子集会被合并逻辑误判为叶子冲突）。补挂失败只记入 `detector_notes` 与 warning，不让整轮增量崩掉。

### 源码分析面：`source_surface.py`

"什么算这个项目的源码"的唯一定义处。原先这套规则长在 `entry.py` 里，而 `entry.py` 在模块顶层就把 `sys.stdout` 换成 `_ProtocolOnly` 守卫（防止上游 `branding.py` / `generate.py` 打横幅污染协议流）。任何 `from entry import source_exclude_patterns` 的探针会连带被换掉 stdout，导致 `print(json)` 全进 stderr、父进程读不到 JSON。把规则独立到本文件后，探针可以安全 import，协议守卫仍只作用于真正的入口。

排除模式分三类：

| 常量 / 函数 | 内容 | 排除理由 |
| --- | --- | --- |
| `WIKI_PRODUCT_PATTERNS` | `".codewiki"`、`"CodeWiki.md"` | 本插件每轮改写的产物，不排掉会使图 diff 恒有变化、每轮白花一次 routing 模型调用并产生纯记账提交 |
| `VENDOR_PATTERNS` | `"vendor"` | 仓库内 tracked 的第三方依赖副本，不是本仓库源码；分析它会稀释聚类与叶子判定、吃光编译预算 |
| `dangling_gitlink_patterns(repo_path)` | `git ls-files --stage -z` 中 mode `160000` 且未在 `.gitmodules` 登记的孤立 gitlink | 指向另一个仓库的 commit，连 `git checkout` 都恢复不出内容；但又因为是 tracked，`use_gitignore=True` 拦不住它 |

`_gitmodules_paths(repo_path)` 解析 `.gitmodules` 中以 `path` 开头的行并统一斜杠，返回已登记 submodule 路径集合；正规 submodule 不排除，因为其内容属于项目架构。git 命令失败、超时（30 秒）或非 git 仓库时 `dangling_gitlink_patterns` 返回空列表——排除是优化，绝不是编译的前置条件。

`source_exclude_patterns(repo_path=None)` 每次返回**新列表**而非共享模块级常量，因为调用方 `RepoAnalyzer` 会把 default 与 user 两组模式合并进自己的字段，共享 list 会互相污染。省略 `repo_path` 时只返回 wiki 产物与 vendor 模式。

实测教训（0.16.3）：本仓库曾误提交 `.probe-fsoft/src` gitlink，18MB / 186 个文件进入分析面，stderr 刷出成片 `Skipping invalid leaf node ... - not found in components`，最终在 45 分钟引擎超时上限被进程树终止、整轮零产出；而本仓库真正的源码只有 7 个 `.py`。

### 独立检索入口：`search_index.py`

只读源码、stdout 只输出一行紧凑检索 JSON，不进入 Wiki 生成管线。

```mermaid
sequenceDiagram
  participant JS as "lib/search/analyzer.js::analyzeWorkspace"
  participant PY as "search_index.py::main"
  participant AN as "AnalysisService"
  participant SS as "source_surface.py"
  JS->>PY: "spawn python [search_index.py, --repo, workspace]"
  JS->>JS: "启动 5000ms 超时与 AbortSignal"
  PY->>PY: "argparse 解析 --repo 并 resolve"
  PY->>SS: "source_exclude_patterns(repo)"
  SS-->>PY: "排除模式列表"
  PY->>AN: "_analyze_structure(include_patterns=None, exclude_patterns=..., use_gitignore=True)"
  AN-->>PY: "structure[file_tree]"
  PY->>AN: "_analyze_call_graph(file_tree, repo)"
  AN-->>PY: "functions / relationships / coverage"
  PY-->>JS: "stdout: schemaVersion=1 JSON + 换行"
  Note over PY,JS: "异常路径: stderr 输出 SEARCH_ANALYSIS_FAILED 前缀, 返回码 1"
```

`analyze(repo)` 的 JSON 结构：

- `schemaVersion`: 固定 `1`；
- `components`: 由 `functions` 投影出 `id`、`name`、`component_type`、`relative_path`、`start_line`、`end_line`、`language`，其中 `relative_path` 统一把 `\` 替换为 `/`；
- `calls`: 由 `relationships` 投影出 `caller`、`callee`、`call_line`、`is_resolved`；
- `coverage`: `sourceFiles`、`unsupportedFiles`、`supportedLanguages`。

进程边界处理：`main()` 捕获所有异常，向 stderr 打印 `SEARCH_ANALYSIS_FAILED: <exc>` 并返回 `1`，保证 Node 侧 `analyzeWorkspace` 能区分"分析失败"与"JSON 无效"并统一包装成 `INDEX_NOT_READY` / `ABORTED` 错误。调用方的超时、取消与进程树终止策略见 [engine_5_workspace_search.md](engine-5-workspace-search.md) 与 [fsoft-engine.md](fsoft-engine.md)。

## 两条主数据流

### 流 A：原生编译中的 Python 运行时介入

```mermaid
sequenceDiagram
  participant N as "native-run.js / client.js"
  participant E as "entry.py"
  participant SR as "source_surface.py"
  participant CB as "channel_breaker.py"
  participant HC as "history_compaction.py"
  participant FR as "full_parallel_runtime.py"
  participant SM as "stage_map.py"
  participant TC as "tree_coverage.py"
  participant F as "vendor FSoft 引擎"
  N->>E: "stdin: {requestId, action, repoPath, docsDir, moduleConcurrency, ...}"
  E->>SR: "source_exclude_patterns(repo_path)"
  E->>CB: "install(emptyStreakLimit, historyCompactionKeep)"
  E->>FR: "install_full_runtime(module_concurrency)"
  FR->>F: "patch DocumentationGenerator._generate_modules_in_order"
  FR->>F: "patch FileManager.save_json / load_json"
  E->>F: "bridge_progress + adapter.generate()"
  F->>FR: "并行调度 _walk / _run_module"
  FR->>F: "run_module_agent / generate_parent_module_docs"
  F->>CB: "GuardedModel.request(messages, ...)"
  CB->>HC: "compact_messages(messages, keep_recent)"
  HC-->>CB: "裁剪后的 messages, dropped 块数"
  CB-->>F: "ModelResponse 或 ChannelBreakerTripped"
  F->>SM: "bridge_progress 翻译阶段与百分比"
  SM-->>E: "契约阶段名, 0..90 百分比, articles_percent"
  E-->>N: "stdout: progress 帧 / 心跳帧 / result 帧"
  opt 增量轮
    F->>TC: "adopt_tree_coverage → adopt_unowned_files"
    TC->>FR: "write_tree_exclusive 覆盖写 module_tree.json"
  end
```

`entry.py::action_generate` 把 `moduleConcurrency`（默认 1，上限 8）写入 `config["module_concurrency"]` 并传给 `install_full_runtime`，把 `source_exclude_patterns(repo_path)` 写入 `config["agent_instructions"]["exclude_patterns"]`。进度帧经 `stage_map.py` 换算后由 `emit_progress` 发出，`writtenCount` 来自 docs 目录的真实 `(size, mtime_ns)` 指纹差而非 FSoft 内部计数器；`client.js` 超时/静默判 `partial` 时依赖的正是这一字段。

### 流 B：工作区只读检索

`lib/search/analyzer.js::analyzeWorkspace` 以 `[search_index.py, '--repo', workspace]` 启动子进程，环境变量注入 `PYTHONIOENCODING=utf-8`、`PYTHONUTF8=1`、`CODEWIKI_NO_KEYRING=1`；`search_index.py` 复用 `source_surface.py` 的排除清单调用 `AnalysisService`，产出 `schemaVersion=1` 的组件/调用边 JSON；Node 侧校验 `schemaVersion`、`components`、`calls` 后交给 [engine_5_workspace_search.md](engine-5-workspace-search.md) 的索引与排序链路。

## 依赖关系与跨模块边界

```mermaid
flowchart LR
  subgraph CUR["engine_5_python_runtime"]
    FPR["full_parallel_runtime.py"]
    HC2["history_compaction.py"]
    SI["search_index.py"]
    SS2["source_surface.py"]
    SM2["stage_map.py"]
    TC2["tree_coverage.py"]
  end
  subgraph OTHER["其它模块页面"]
    E4["CodeWiki_Generation_Engine_Pipeline/engine_4.md<br/>entry.py, channel_breaker.py, fsoft_runtime.py"]
    E2["CodeWiki_Generation_Engine_Pipeline/engine_2.md<br/>contract.js ENGINE_STAGES"]
    WS["engine_5_workspace_search.md<br/>analyzeWorkspace, WorkspaceIndex"]
    QG["engine_5_quality_gate.md<br/>quality-gate.js"]
    JS["engine_5_job_state.md<br/>job-store.js, job-logs.js"]
    FS["fsoft-engine.md<br/>setup-env.sh, 探针脚本"]
  end
  FPR <-->|"write_tree_exclusive / adopt_tree_coverage"| E4
  HC2 <-->|"install / compact_messages"| E4
  SM2 <-->|"bridge_progress / 阶段枚举"| E4
  SM2 -.->|"ENGINE_STAGES 双向对账"| E2
  SS2 <-->|"exclude_patterns / stdout 守卫解耦"| E4
  SS2 --> SI
  SI --> WS
  FPR --> QG
  E4 --> JS
  FS --> FPR
  FS --> SI
```

| 协作对象 | 接口与方向 | 详见 |
| --- | --- | --- |
| `entry.py`、`channel_breaker.py`、`fsoft_runtime.py` | `entry.py` 依次安装 `source_exclude_patterns`、`install()`、`install_full_runtime()`、`bridge_progress()`；`channel_breaker` 调用 `compact_messages`；`fsoft_runtime.adopt_tree_coverage` 调用 `write_tree_exclusive` 与 `adopt_unowned_files` | [CodeWiki_Generation_Engine_Pipeline/engine_4.md](engine-4.md) |
| `lib/engine/contract.js` 的 `ENGINE_STAGES` | `stage_map.py` 的枚举与映射由 `test-engine-python-entry.mjs` 与契约双向断言 | [CodeWiki_Generation_Engine_Pipeline/engine_2.md](engine-2.md) |
| `lib/search/analyzer.js` 等检索模块 | 消费 `search_index.py` 的 `schemaVersion=1` JSON；提供超时、取消与结果校验 | [engine_5_workspace_search.md](engine-5-workspace-search.md) |
| `lib/engine/quality-gate.js` | 消费本模块保障的编译产物与进度事实，执行写集质量门 | [engine_5_quality_gate.md](engine-5-quality-gate.md) |
| `tools/fsoft-engine/setup-env.sh` 与探针 | 构造闭合 Python venv 并用独立入口验证 vendor 分析器，避免 import `entry.py` 触发 stdout 守卫 | [fsoft-engine.md](fsoft-engine.md) |

## 运行环境、配置与打包

- **Python 环境**：默认通道需要本机 Python 3.10+ 与闭合依赖的 venv。`tools/fsoft-engine/setup-env.sh` 以 `--no-deps -c constraints.txt -r locked-requirements.txt` 按冻结快照落盘（不走依赖重解析，规避 `pydantic-ai-slim` 等版本约束冲突造成的 `ResolutionImpossible`），再以 `--no-deps -e` 安装 FSoft 源码、`pip check` 校验闭合、预下载 `tree-sitter-language-pack` grammar（dart / go / javascript / lean / typescript / vue / zig）、最后做 import 冒烟。脚本只在插件仓库之外建环境，不污染 DSH 进程 Python，也不把 venv 提交进 git。
- **宿主配置**：`cordis.patch.yml` 声明 `nativeEngine`（默认 `true`）、`nativeEnginePython`（默认取环境变量 `DSH_CODEWIKI_PYTHON`，否则 `python`，不做启发式查找）、`nativeEngineEntry`（默认 `lib/engine/python/entry.py`）、`nativeEngineTimeoutMs`（默认 180 分钟）、`moduleConcurrency`（1–8，0 跟随 `maxConcurrency`）与 `articleLanguage`。插件包 `package.json` 的 `files` 包含 `lib`、`tools/fsoft-engine/setup-env.sh`、`constraints.txt`、`locked-requirements.txt`，确保运行时 Python 文件与建环境脚本随包发布，`!lib/**/__pycache__` 排除字节码缓存。
- **零额外宿主依赖**：`package.json` 的 `dependencies` 仅 `@deepseek-ai/schemastery` 与 `@vscode/ripgrep`，Python 侧依赖全部来自独立 venv。

## 关键不变量与故障模式

| 不变量 | 实现位置 | 违背时的后果 / 实测案例 |
| --- | --- | --- |
| 父模块等待全部子模块；并行不破坏拓扑序 | `_walk` 先 `gather` 子模块再 `await _run_module` | 父页在子页之前定稿会遗漏子模块信息 |
| `module_tree.json` 读改写串行且按上下文区分合并/覆盖 | `_TREE_LOCK`、`_MERGE_SCOPE`、`parallel_tree_merge_scope`、`write_tree_exclusive` | 后写分支覆盖先写分支的子模块；或把子集关系误判成叶子冲突（`job-mw0rkcel-0` 整轮 articles 中断） |
| 模块开始前从磁盘重读树 | `_run_module` 在 semaphore 内 `load_json` + `_node_at` | 用旧内存快照会把已有子模块的父节点当叶子写 |
| 单模块失败不拖垮同批，但失败清单必须上抛 | `failures` 列表与末尾 `RuntimeError("Documentation failed for modules: ...")` | 上游 `1b4af43` 起以该异常为失败判据；`entry.py::_classify_exception` 将其翻成 `partial` + `article-missing` blockers |
| 上游源码锚点变化即拒绝安装，不静默退回串行 | `install_full_runtime` 校验 `_ORIGINAL_RUN` 身份 | 静默退回串行会让 180 分钟预算耗尽（真实 `job-mvuf1c5b-5`） |
| 只裁整篇读、按行数判定、保护开头、不原地修改历史 | `_is_full_read`、`_MIN_LINES=80`、`_PROTECTED_PREFIX=2`、`dataclasses.replace` | 裁行段读会失去模型定位依据；按字符数会漏判中文页面；原地修改会让后续 run 永久丢历史 |
| 阶段枚举与百分比口径单一来源 | `stage_map.py` + `test-engine-python-entry.mjs` 双向断言 | 面板显示与实际阶段漂移；增量轮复用 `start_stage(2, "Incremental Update")` 时误报 `cluster` 且卡在 36% |
| 源码排除清单不依赖 `entry.py` | `source_surface.py` 独立成模块 | import `entry.py` 会触发 `_ProtocolOnly` 替换 stdout，探针 JSON 全进 stderr |
| 孤立 gitlink 与非源码产物不入分析面 | `source_exclude_patterns`、`dangling_gitlink_patterns` | 0.16.3 的 18MB / 186 文件 gitlink 导致 45 分钟超时零产出 |
| 未归属文件补挂不改变已写页面、失败不阻断增量 | `adopt_unowned_files` + `adopt_tree_coverage` 的异常兜底 | 历史遗留文件使每轮 `validate_module_file_coverage` 抛 `missing=[...]` 且不自愈 |

## 验证与测试

- `test-engine-python-entry.mjs` 对 `stage_map.py` 的 `ENGINE_STAGES` 与 `lib/engine/contract.js` 做双向对账，任一侧单独改动即失败。
- vendor FSoft 分析器的功能与性能验证脚本（`test-vendored-analyzers.py`、`verify-vendored-analyzers.py`、`probe-graph-timing.py`、`probe-no-llm-graph.py` 等）均基于 `source_surface.py` 与 `search_index.py` 所依赖的分析服务，通过独立 import 避开协议守卫；详见 [fsoft-engine.md](fsoft-engine.md)。
- 手工/真机回归关注 `moduleConcurrency`、`emptyStreakLimit`、`historyCompactionKeep` 三项下发配置与 Python 侧接收值同源一致；`historyCompactionKeep` 用 `get` 以容忍宿主热重载期间"旧 Node + 新 Python"的短暂窗口。
