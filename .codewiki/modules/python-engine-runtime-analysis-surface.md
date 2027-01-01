---
title: Python 引擎运行时：源码分析面与独立检索入口
type: module
source_files:
  - lib/engine/python/search_index.py
  - lib/engine/python/source_surface.py
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Engine_Execution,_Native_Runtime,_and_Validation/Python_Engine_Runtime/Python_Engine_Runtime_analysis_surface.md
---
# Python 引擎运行时：源码分析面与独立检索入口

本模块属于 [Python 引擎运行时](python-engine-runtime.md) 的第三个子模块，由两个互不依赖上层协议的文件组成：

- `lib\engine\python\search_index.py`：独立检索分析入口。只读源码、不写任何文件，`stdout` 只输出一份紧凑的检索 JSON，**不进入 Wiki 生成管线**。
- `lib\engine\python\source_surface.py`：「什么算这个项目的源码」的唯一定义处，集中维护依赖分析排除清单（Wiki 产物、vendor 副本、孤立 gitlink），供检索入口与探针脚本安全复用。

两者共同把「源码分析面（analysis surface）」从协议入口 `entry.py` 中剥离出来。它们与协议入口、增量适配器的分工见 [协议入口与阶段映射](python-engine-runtime-protocol-entry-and-stage-map.md) 和 [增量适配器与树覆盖](python-engine-runtime-incremental-adapters.md)。

## 1. 设计动机：为什么要从 `entry.py` 拆出来

`entry.py` 是**协议入口**，它在模块顶层就把 `sys.stdout` 替换成 `_ProtocolOnly` 守卫：上游 `codewiki` 的 `branding.py` / `generate.py` 会往 stdout 打横幅，若不改道就会污染 DSH 与引擎之间的协议流（`_ProtocolOnly.write` 把非协议输出全部改写进 `sys.stderr`，连 `flush` 也改道，因为进度条 flush 会把半行日志挤进协议流中间）。

后果是：任何 `from entry import source_exclude_patterns` 的调用方，在 import 的一瞬间自己的 stdout 也被守卫替换。探针脚本踩过这个坑——脚本 `print(json)` 的输出全进了 `stderr`，父进程一个字节都读不到，表现为「构建没有输出 JSON」。

把「源码分析面」独立到 `source_surface.py` 之后，两件事彻底解耦：

1. 需要排除规则的检索入口与探针可以安全 import，stdout 保持干净；
2. 协议守卫仅作用于真正的引擎协议入口 `entry.py`。

同时，排除规则从「散落在各处」收敛为单一真源，避免 `use_gitignore=True`（只管未跟踪文件）与 `dangling_gitlink_patterns`（只管 mode `160000`）之外的第三类非源码——被提交进索引的 vendor 目录——继续污染依赖图。

## 2. 架构与组件关系

```mermaid
flowchart TB
  subgraph Node["Node.js 宿主侧"]
    ANALYZER["lib/search/analyzer.js<br/>analyzeWorkspace"]
    CLIENT["lib/engine/client.js<br/>runEngine"]
    PROBES["tools/fsoft-engine/* 探针"]
  end

  subgraph PySurface["本模块：Python 源码分析面"]
    IDX["lib/engine/python/search_index.py<br/>main / analyze"]
    SURF["lib/engine/python/source_surface.py<br/>source_exclude_patterns<br/>dangling_gitlink_patterns<br/>_gitmodules_paths"]
  end

  subgraph PyEngine["FSoft 引擎（venv 内 vendor 源码）"]
    AS["AnalysisService<br/>_analyze_structure / _analyze_call_graph"]
    GIT["git ls-files --stage -z<br/>.gitmodules"]
  end

  subgraph Entry["协议入口（本模块之外）"]
    ENTRY["lib/engine/python/entry.py<br/>_ProtocolOnly / handle_request"]
  end

  ANALYZER -->|"spawn: --repo workspace"| IDX
  IDX -->|import| SURF
  PROBES -.->|"安全 import 排除规则"| SURF
  PROBES -.->|"直接调用 AnalysisService"| AS
  CLIENT -.->|"协议帧驱动编译"| ENTRY
  ENTRY -.->|"编译管线独立使用排除规则"| SURF
  IDX --> AS
  SURF --> GIT
  IDX -->|"stdout: 检索 JSON / stderr: 失败信息"| ANALYZER
```

上游消费者关系：

- **工作区搜索与索引**：工作区索引与分析 中的 `analyzeWorkspace` 是本模块 `search_index.py` 的唯一生产调用方，它把返回的 JSON 校验后交给 `WorkspaceIndex`。
- **FSoft 探针工具**：[FSoft 引擎探针工具与夹具](fsoft-engine-probe-tooling-and-fixtures.md) 下的 `probe-graph-parallel.py`、`probe-graph-scan-scaling.py` 会把 `lib/engine/python` 加入 `sys.path` 以复用分析面；其他探针直接调用 `AnalysisService` 或 `DependencyGraphBuilder`，但共享同一套「两份源码分进程加载」「JSON 诊断输出」的约定。
- **引擎客户端生命周期**：引擎客户端生命周期与工作区快照 描述另一条完全独立的协议通道（`runEngine` / `entry.py`），与检索入口互不干扰。
- **打包与环境准备**：构建、打包与配置 及 `package.json` 的 `files` 清单打包了 `lib`、`tools/fsoft-engine/setup-env.sh`、`constraints.txt`、`locked-requirements.txt`。

## 3. `source_surface.py`：源码边界的唯一定义

### 3.1 排除清单的四类来源

`source_exclude_patterns(repo_path=None)` 按固定顺序拼装返回**新列表**（绝不返回共享模块级常量，因为调用方 `RepoAnalyzer` 会把 default 与 user 两组模式合并进自己的字段，共享同一个 list 会让两处互相污染）：

| 来源 | 常量 / 函数 | 覆盖对象 | 原因 |
| --- | --- | --- | --- |
| Wiki 产物 | `WIKI_PRODUCT_PATTERNS = (".codewiki", "CodeWiki.md")` | 每轮编译改写的 `.codewiki/` 与根入口 `CodeWiki.md` | 每轮都会改写，不能当成项目源码 |
| 第三方 vendor 副本 | `VENDOR_PATTERNS = ("vendor",)` | 仓库内 tracked 且非 gitlink 的 vendor 目录（见各目录 `FORK.md`） | 是依赖而非本仓库源码；分析它会让图里冒出成百无关组件，稀释聚类与叶子判定并吃光编译预算 |
| 孤立 gitlink | `dangling_gitlink_patterns(repo_path)` | 索引中 mode `160000`、且未在 `.gitmodules` 登记的路径（如 `.probe-fsoft/src`） | 指向另一个仓库的 commit，`git checkout` 不会恢复内容，却会被引擎整棵当成源码分析 |
| （不排除）正规 submodule | `_gitmodules_paths(repo_path)` 反选 | `.gitmodules` 中已登记的 submodule | 其内容属于项目架构的一部分，保持既有语义 |

省略 `repo_path` 时只返回 Wiki 产物模式 + vendor 模式（保持旧调用方兼容）；传入仓库路径后才追加孤立 gitlink 路径。

### 3.2 孤立 gitlink 的识别流程

```mermaid
flowchart TD
  A["source_exclude_patterns(repo_path)"] --> B["patterns = list(WIKI_PRODUCT_PATTERNS)"]
  B --> C["patterns.extend(VENDOR_PATTERNS)"]
  C --> D{"repo_path is None?"}
  D -->|是| Z["返回 patterns 新列表"]
  D -->|否| E["dangling_gitlink_patterns(repo_path)"]
  E --> F["git -C repo ls-files --stage -z<br/>timeout=30s, utf-8/replace, stdin=DEVNULL"]
  F --> G{"异常或 returncode != 0?"}
  G -->|是| H["返回空列表<br/>排除只是优化，不能让编译挂掉"]
  G -->|否| I["按 NUL 切分，筛 '160000 ' 前缀"]
  I --> J["按制表符取路径并规范化为 /"]
  J --> K{"gitlinks 为空?"}
  K -->|是| H
  K -->|否| L["_gitmodules_paths(repo_path)<br/>读 .gitmodules 的 path= 行"]
  L --> M["差集: 未登记的 gitlink 路径"]
  M --> N["patterns.extend(差集)"]
  N --> Z
```

`_gitmodules_paths(repo_path)` 读取 `<repo_path>/.gitmodules`，逐行筛选以 `path` 开头的行，以 `=` 分割后取右侧值并去空白、把 `\` 统一成 `/`；文件不存在或不可读一律视为空集。

`dangling_gitlink_patterns` 的所有异常分支（非 git 仓库、git 缺失、超时、非零退出）都返回 `[]`，遵循「排除是优化，不是编译的前置条件」原则，绝不让排除逻辑导致整轮编译失败。

### 3.3 真实失效案例（0.16.3）

本仓库曾误提交 `.probe-fsoft/src` 这个孤立 gitlink：18MB / 186 个文件进入分析面，引擎为其建图、聚类、判定叶子节点，stderr 刷出成片 `Skipping invalid leaf node '.probe-fsoft/src/...' - not found in components`，最终撞上 45 分钟引擎超时上限被进程树终止，整轮编译零产出——而本仓库真正的源码当时只有 7 个 `.py`。这正是 `VENDOR_PATTERNS` 与 `dangling_gitlink_patterns` 要解决的两条来路；另见 `ChannelBreaker` 空产出压力计数与 `client.js` 静默检测在 [协议入口与阶段映射](python-engine-runtime-protocol-entry-and-stage-map.md) 和 引擎客户端生命周期与工作区快照 中的兜底策略。

## 4. `search_index.py`：独立检索分析入口

### 4.1 调用契约

`main()` 只接受一个必需参数 `--repo`：

- 进程启动后先 `sys.path.insert(0, str(Path(__file__).resolve().parent))`，再导入同目录的 `source_surface.source_exclude_patterns`；
- 导入 `codewiki.src.be.dependency_analyzer.analysis.analysis_service.AnalysisService`（来自 venv 内的 FSoft 引擎，环境准备见 `tools/fsoft-engine/setup-env.sh`）；
- 将 `--repo` 解析为绝对路径后交给 `analyze(repo)`；
- 成功：`stdout` 写一行紧凑 JSON（`ensure_ascii=False, separators=(",", ":")` + `\n`），退出码 `0`；
- 失败：捕获所有 `Exception`，向 `stderr` 写 `SEARCH_ANALYSIS_FAILED: <exc>`，退出码 `1`。这是明确的进程边界——把分析失败转成非零退出与可读 stderr，而不是让 Python traceback 混入调用方的 JSON 解析。

### 4.2 分析流程与输出 schema

`analyze(repo)` 只做只读分析、不触发任何 Wiki 生成：

1. 构造 `AnalysisService()`；
2. `service._analyze_structure(repo, include_patterns=None, exclude_patterns=source_exclude_patterns(repo), use_gitignore=True)` 得到 `structure["file_tree"]`；
3. `service._analyze_call_graph(structure["file_tree"], repo)` 得到 `result`；
4. 裁剪字段并规范化路径，输出 `schemaVersion: 1` 的三段式 JSON。

```mermaid
flowchart LR
  A["--repo 绝对路径"] --> B["source_exclude_patterns(repo)"]
  B --> C["AnalysisService._analyze_structure<br/>use_gitignore=True"]
  C --> D["structure['file_tree']"]
  D --> E["AnalysisService._analyze_call_graph"]
  E --> F["functions / relationships / source_files / call_graph"]
  F --> G["字段裁剪 + relative_path 反斜杠转斜杠"]
  G --> H["stdout: schemaVersion=1 JSON"]
```

输出结构：

| 顶层字段 | 来源 | 保留字段 / 语义 |
| --- | --- | --- |
| `schemaVersion` | 常量 `1` | 供 Node 侧校验 |
| `components` | `result["functions"]` | `id`, `name`, `component_type`, `relative_path`, `start_line`, `end_line`, `language`；`relative_path` 的 `\` 统一替换为 `/` |
| `calls` | `result["relationships"]` | `caller`, `callee`, `call_line`, `is_resolved` |
| `coverage` | `result["source_files"]` 与 `result["call_graph"]` | `sourceFiles`（文件数）、`unsupportedFiles`、`supportedLanguages` |

### 4.3 Node 侧调用与超时/取消语义

`lib\search\analyzer.js::analyzeWorkspace` 以子进程方式调用本入口：

- 命令：`spawn(command, [DEFAULT_ENTRY, '--repo', workspace])`，其中 `command` 取参数 `python` → 环境变量 `DSH_CODEWIKI_PYTHON` → 默认 `'python'`；
- 环境：`PYTHONIOENCODING=utf-8`、`PYTHONUTF8=1`、`CODEWIKI_NO_KEYRING=1`；
- 默认超时 `5000ms`，支持 `signal` 中止，两种情形都会通过 `terminateProcessTree(child.pid, { graceMs: 500 })` 杀进程树并分别抛出 `INDEX_NOT_READY: FSoft 分析超过 <timeoutMs>ms` 与 `ABORTED: 代码索引分析已取消`；
- 退出码非 0 时抛 `INDEX_NOT_READY: FSoft 分析退出码 <code>：<stderr 尾部>`，正好把本入口的 `SEARCH_ANALYSIS_FAILED` 信息透出；
- 成功时 `JSON.parse(stdout)` 并校验 `schemaVersion === 1` 且 `components`、`calls` 都是数组，否则报 `INDEX_NOT_READY: FSoft 分析结果无效`。

```mermaid
sequenceDiagram
  participant W as analyzeWorkspace (Node)
  participant P as search_index.py (子进程)
  participant S as source_surface.py
  participant A as AnalysisService
  W->>P: spawn python search_index.py --repo workspace
  W->>P: stdout/stderr pipe, timeout=5000ms, abort signal
  P->>S: import source_exclude_patterns
  P->>S: source_exclude_patterns(abs repo)
  S->>S: git ls-files --stage -z + .gitmodules 差集
  S-->>P: 排除模式列表
  P->>A: _analyze_structure(repo, exclude_patterns, use_gitignore=True)
  A-->>P: structure["file_tree"]
  P->>A: _analyze_call_graph(file_tree, repo)
  A-->>P: functions / relationships / source_files / call_graph
  P-->>W: stdout 紧凑 JSON, exit 0
  Note over P,W: 失败时 stderr 输出 SEARCH_ANALYSIS_FAILED, exit 1
```

### 4.4 与 Wiki 编译通道的隔离

| 维度 | 检索入口 `search_index.py` | Wiki 编译通道 `entry.py` |
| --- | --- | --- |
| 启动方式 | `analyzeWorkspace` 直接 spawn，`--repo` 命令行参数 | `runEngine` spawn，stdin 一行 JSON 请求 `{requestId, action, ...payload}` |
| stdout 语义 | 单一检索 JSON，无协议帧 | 仅允许 `hello` / `progress` / `result` 协议帧，`_ProtocolOnly` 改道其余输出 |
| 写盘 | 只读源码，零写入 | 写 `.codewiki/` 文章、状态与增量断点 |
| 失败表达 | stderr `SEARCH_ANALYSIS_FAILED` + 非零退出码 | 协议 `result` 中的 `failure(...)` 结构 + 退出码 0 |
| 超时/生命周期 | 5 秒快速超时，失败即 `INDEX_NOT_READY` | 长跑，含心跳、静默检测、结果宽限与进程树终止 |

因此，检索入口绝不能借用 `entry.py` 的 stdout 守卫，且在 `entry.py` 编译期间两者也互不共享进程或状态。

## 5. 运行环境依赖

`search_index.py` 依赖 `codewiki` Python 包可导入。可信环境的搭建流程由 `tools/fsoft-engine/setup-env.sh` 固化：

1. 在插件仓库**之外**的独立目录创建 venv（不把 venv 提交进 git，也不碰 DSH 进程的 Python）；
2. `pip install --no-deps -c constraints.txt -r locked-requirements.txt`：FSoft 依赖树中 `openai` / `pydantic-ai-slim` / `pydantic` 版本约束互相打架，正常解析必然 `ResolutionImpossible`，冻结清单是已解析完成的快照，直接按快照落盘；
3. `pip install --no-deps -e <FSoft 源码根>`：editable 安装引擎本体（`pip freeze` 不会包含自身）；
4. `pip check` 反向验证 `--no-deps` 环境的依赖闭合；
5. `tree_sitter_language_pack.download([...])` 预下载 `dart`、`go`、`javascript`、`lean`、`typescript`、`vue`、`zig` grammar，避免离线机器首次分析这些语言时在 `GrammarUnavailableError` 上失败；
6. import 冒烟：`codewiki`、`openai`、`pydantic`、`tree_sitter`、`litellm`、`tiktoken`。

`package.json` 将该脚本连同 `constraints.txt`、`locked-requirements.txt` 一并发布，并说明默认通道需要本地 Python 3.10+ 且依赖闭合的 venv；无该环境的宿主可退回内置 Node 通道。

## 6. 维护要点

- **新增 vendor 目录必须更新 `VENDOR_PATTERNS`**：这类目录是 tracked 且非 gitlink，`use_gitignore=True` 与孤立 gitlink 排除都盖不住它。
- **不要从 `entry.py` 导入源码面规则**：会连带触发 `_ProtocolOnly` 的 stdout 改道；探针与独立入口应只 import `source_surface`。
- **保持 `source_exclude_patterns` 返回新列表**：任何共享可变列表都会被 `RepoAnalyzer` 的合并逻辑污染。
- **保持排除逻辑的容错性**：`dangling_gitlink_patterns` 的 30 秒超时与所有异常分支都必须降级为空列表，不能把编译前置条件化。
- **保持输出 schema 与路径分隔符**：`schemaVersion=1`、`components`、`calls`、`coverage` 以及 `relative_path` 的 `/` 规范化被 `analyzeWorkspace` 与下游 `WorkspaceIndex` 依赖；改动需同步 工作区索引与分析。
- **分析面性能与等价性验证**：改动排除规则或上游分析器后，应使用 [FSoft 引擎探针工具与夹具](fsoft-engine-probe-tooling-and-fixtures.md) 中的 `probe-graph-patch.py`、`probe-graph-callsites.py`、`test-vendored-analyzers.py` 做基线对照（组件集合、依赖边、叶子集合一致性与加速比）。