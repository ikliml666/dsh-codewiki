---
title: FSoft 引擎 Python 运行时：只读源码分析面
type: module
source_files:
  - lib/engine/python/search_index.py
  - lib/engine/python/source_surface.py
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Production_and_FSoft_Engine_Runtime/FSoft_Engine_Python_Runtime/FSoft_Engine_Python_Runtime_source_analysis.md
---
# FSoft 引擎 Python 运行时：只读源码分析面

本模块是 FSoft Python 运行时的**独立检索分析入口与源码排除清单的唯一定义处**，由两个文件组成：

- `lib\engine\python\search_index.py`：独立进程入口，只读源码，调用上游 FSoft 的结构与调用图分析服务，向 stdout 输出单行检索 JSON，**不进入 Wiki 生成管线**。
- `lib\engine\python\source_surface.py`：定义「什么算这个项目的源码」，集中给出依赖分析的排除清单（wiki 产物、vendor 目录、孤立 gitlink），供检索入口与探针脚本安全复用。

它服务于工作区搜索与索引能力（[Workspace_Search_and_Indexing](workspace-search-and-indexing.md)），与同一 Python 运行时中的协议入口、增量适配器并列，见 [FSoft_Engine_Python_Runtime](fsoft-engine-python-runtime.md)。

## 1. 设计动机与职责边界

### 1.1 为什么把「源码分析面」从 `entry.py` 拆出来

`lib\engine\python\entry.py` 是 Wiki 编译的**协议入口**：它在模块顶层就把 `sys.stdout` 替换为只允许协议帧的 `_ProtocolOnly`（把普通 `write` / `flush` 全部改道 `stderr`），原因是上游 codewiki 的 `branding.py` / `generate.py` 会向 stdout 打印横幅，污染 DSH 与引擎之间的协议流。

这带来一个隐蔽的 import 副作用：任何执行 `from entry import source_exclude_patterns` 的调用方，在 import 的一瞬间自己的 stdout 也被替换掉。探针脚本因此踩坑——它们的 `print(json)` 全进了 stderr，父进程一个字节都读不到，表现为「构建没有输出 JSON」。

把源码分析面迁到 `source_surface.py` 后，两件事彻底解耦：

- 需要排除规则的检索入口、探针脚本可以安全 import `source_surface`，保留干净 stdout；
- 协议守卫 `_ProtocolOnly` 只作用于真正的协议入口 `entry.py`。

协议入口与通道熔断的说明见 [FSoft_Engine_Python_Runtime_entry_and_channel_guard](fsoft-engine-python-runtime-entry-and-channel-guard.md)。

### 1.2 与 Wiki 编译管线的关系

| 维度 | 协议入口 `entry.py` | 本模块 `search_index.py` |
| --- | --- | --- |
| 触发方式 | Node 侧 `runEngine` 通过 stdin 发送一行 `{requestId, action, ...payload}` | Node 侧 `analyzeWorkspace` 通过命令行 `--repo <workspace>` 启动 |
| 输出通道 | stdout 为 DSH 协议帧（progress / result） | stdout **只输出一行紧凑 JSON**，任何分析失败写 stderr 并返回非零退出码 |
| 输入/副作用 | 读写 `.codewiki/` 产物与状态 | **只读源码**，不写 Wiki、不写状态、不发协议帧 |
| 超时量级 | 分钟级（默认 600000ms，带静默检测与心跳） | 秒级（`analyzeWorkspace` 默认 `timeoutMs = 5000`） |
| 使用方 | `lib\engine\client.js::runEngine`、`apply-plan`、`quality-gate` 等（见 [FSoft_Engine_JS_Runtime](fsoft-engine-js-runtime.md)） | `lib\search\analyzer.js::analyzeWorkspace` → `WorkspaceIndex.replaceStructure` |

因此本模块是**工作区索引的结构数据来源**，而不是文档生成链路的一环；两者共享底层的 FSoft `AnalysisService` 与同一份源码排除规则。

## 2. 整体架构与依赖关系

```mermaid
flowchart TB
  subgraph JS["Node 侧调用方（工作区搜索与索引）"]
    A["lib/search/analyzer.js :: analyzeWorkspace"]
    B["lib/search/store.js :: WorkspaceIndex.replaceStructure"]
    C["lib/search/tools.js :: defaultWorkspaceOf / onAbort"]
    A -->|"schemaVersion=1 JSON"| B
    C -->|"workspace / abort signal"| A
  end

  subgraph PY["本模块：FSoft_Engine_Python_Runtime_source_analysis"]
    D["lib/engine/python/search_index.py :: main"]
    E["lib/engine/python/search_index.py :: analyze"]
    F["lib/engine/python/source_surface.py :: source_exclude_patterns"]
    G["lib/engine/python/source_surface.py :: dangling_gitlink_patterns"]
    H["lib/engine/python/source_surface.py :: _gitmodules_paths"]
    D --> E
    E --> F
    F --> G
    G --> H
  end

  subgraph FSOFT["上游 FSoft 引擎（venv 内 editable 安装）"]
    I["AnalysisService._analyze_structure"]
    J["AnalysisService._analyze_call_graph"]
    I --> J
  end

  subgraph ENV["环境与外部命令"]
    K["git ls-files --stage -z"]
    L[".gitmodules"]
    M["tools/fsoft-engine/setup-env.sh"]
  end

  A -->|"spawn python search_index.py --repo workspace"| D
  E --> I
  E --> J
  G --> K
  H --> L
  M -.->|"提供 codewiki 与 tree-sitter grammars"| FSOFT
```

代码级依赖要点：

- `search_index.py` 通过 `sys.path.insert(0, str(Path(__file__).resolve().parent))` 将自身目录置前，从而可以脱离包上下文直接 `from source_surface import source_exclude_patterns`；随后导入 `codewiki.src.be.dependency_analyzer.analysis.analysis_service.AnalysisService`。
- `source_surface.py` 只依赖标准库 `subprocess` 与 `pathlib.Path`，无 FSoft 引擎依赖，因此对探针与轻量调用方友好。
- 环境准备依赖 `tools/fsoft-engine/setup-env.sh` 与 `package.json` 中声明的本地 Python 3.10+ venv（见 [Build,_Packaging,_and_Configuration](build-packaging-and-configuration.md)）。

## 3. 源码分析面：排除清单 (`source_surface.py`)

### 3.1 四类过滤机制各管什么

| 机制 | 来源 | 覆盖对象 | 说明 |
| --- | --- | --- | --- |
| `WIKI_PRODUCT_PATTERNS` | 模块常量 `(".codewiki", "CodeWiki.md")` | 本插件每轮编译都会改写的 wiki 产物 | 不是源码，不能进入分析面 |
| `VENDOR_PATTERNS` | 模块常量 `("vendor",)` | 仓库内 vendor 的第三方源码副本 | 是依赖而非本仓库源码；分析它会把依赖当成架构，稀释聚类与叶子判定并耗尽编译预算。新增 vendor 目录需加入此处 |
| `use_gitignore=True` | 传给 `AnalysisService._analyze_structure` | 未跟踪文件 | 只管未跟踪文件，覆盖不到 tracked 的 wiki 产物 / vendor / gitlink |
| `dangling_gitlink_patterns(repo_path)` | 动态计算 | tracked 但无 `.gitmodules` 登记的孤立 gitlink（mode `160000`） | 指向另一仓库的 commit，连 `git checkout` 都不会恢复内容；正规 submodule 不排除 |

关于孤立 gitlink 的历史教训（来自 `dangling_gitlink_patterns` 的 docstring）：0.16.3 现场中，`.probe-fsoft/src` 是一次探针克隆误提交的 gitlink，18MB / 186 个文件进入分析面，引擎为其建图、聚类、判定叶子节点，stderr 刷出成片 `Skipping invalid leaf node '.probe-fsoft/src/...' - not found in components`，最终在 45 分钟超时上限被进程树终止，整轮编译零产出，而本仓库真正的源码只有 7 个 `.py`。

### 3.2 排除判定流程

```mermaid
flowchart TD
  S["source_exclude_patterns(repo_path=None)"] --> P["patterns = list(WIKI_PRODUCT_PATTERNS)"]
  P --> V["patterns.extend(VENDOR_PATTERNS)"]
  V --> Q{"repo_path is not None?"}
  Q -->|"否（保持调用方兼容）"| R["返回新列表"]
  Q -->|"是"| G["dangling_gitlink_patterns(repo_path)"]

  G --> T["git -C repo_path ls-files --stage -z<br/>timeout=30s, stdin=DEVNULL, errors=replace"]
  T --> U{"git 可用且 rc == 0?"}
  U -->|"否（非 git 仓库 / 缺失 / 超时）"| EMPTY["返回空列表 []"]
  U -->|"是"| F["筛选以 '160000 ' 开头的条目<br/>按 tab 取 path，反斜杠转正斜杠"]
  F --> Z{"gitlinks 为空?"}
  Z -->|"是"| EMPTY
  Z -->|"否"| M["_gitmodules_paths(repo_path)<br/>读 .gitmodules 中 path= 行"]
  M --> N["返回未登记的 gitlink 路径列表"]
  N --> R
  EMPTY --> R
```

实现细节与不变量：

- `source_exclude_patterns` **每次返回新列表**，不共享模块级常量。调用方（如 RepoAnalyzer）会把 default 与 user 两组模式合并进自己的字段，共享 list 会造成互相污染。
- `dangling_gitlink_patterns` 的 Git 调用带 `timeout=30`、`encoding="utf-8"`、`errors="replace"`、`stdin=subprocess.DEVNULL`，解析 `\0` 分隔输出并识别 `"160000 <sha> <stage>\t<path>"` 格式；路径统一转为 `/`。
- **失败不阻断编译**：Git 不存在、非 Git 仓库、超时、非零退出、`.gitmodules` 不存在或不可读，都退化为 `[]` / 空集。注释明确指出「排除是优化，不是编译的前置条件，绝不能因为它失败而让整轮编译挂掉」。
- 正规 submodule（在 `.gitmodules` 中登记）视为项目架构的一部分，不排除；只有「没有 `.gitmodules` 就永远 checkout 不出来」的孤立指针才被排除。

## 4. 检索分析入口 (`search_index.py`)

### 4.1 `analyze(repo)` 的处理链

1. 构造 `AnalysisService()`；
2. 调用 `service._analyze_structure(repo, include_patterns=None, exclude_patterns=source_exclude_patterns(repo), use_gitignore=True)`；
3. 以 `structure["file_tree"]` 调用 `service._analyze_call_graph(structure["file_tree"], repo)`；
4. 将上游结果裁剪、规范化为固定 schema 的字典。

输出 schema（`schemaVersion: 1`）：

| 字段 | 来源 | 字段/计算规则 |
| --- | --- | --- |
| `components` | `result["functions"]` | 仅保留 `id`、`name`、`component_type`、`relative_path`、`start_line`、`end_line`、`language`；`relative_path` 用 `str(...).replace("\\", "/")` 统一为正斜杠 |
| `calls` | `result["relationships"]` | 仅保留 `caller`、`callee`、`call_line`、`is_resolved` |
| `coverage.sourceFiles` | `len(result["source_files"])` | 计入分析面的源文件数 |
| `coverage.unsupportedFiles` | `result["call_graph"]["unsupported_files"]` | 不支持语言的文件数，默认 0 |
| `coverage.supportedLanguages` | `result["call_graph"]["supported_languages"]` | 支持语言列表，默认 `[]` |

### 4.2 `main()` 的进程契约

```mermaid
flowchart TD
  A["main()"] --> B["argparse: --repo required=True"]
  B --> C["analyze(str(Path(args.repo).resolve()))"]
  C -->|"成功"| D["json.dumps(result, ensure_ascii=False, separators=(',', ':'))"]
  D --> E["写入 stdout 并追加换行，返回 0"]
  C -->|"任意异常"| F["stderr: SEARCH_ANALYSIS_FAILED: {exc}"]
  F --> G["返回 1"]
```

进程边界约定：

- `--repo` 为必填参数，内部先 `Path(args.repo).resolve()` 得到绝对路径；
- 成功时 stdout **只有一行紧凑 JSON**（`ensure_ascii=False`，不缩进），不打印横幅、进度或诊断；
- 任何异常统一在 `main()` 捕获，转成 `SEARCH_ANALYSIS_FAILED: <exc>` 写入 stderr 并返回退出码 `1`，让父进程拿到可读的失败原因；
- 模块以 `if __name__ == "__main__": raise SystemExit(main())` 收尾，可直接作为独立脚本执行。

## 5. 与 Node 侧工作区索引的交互

调用方是 `lib\search\analyzer.js::analyzeWorkspace`（详见 [Workspace_Search_and_Indexing_index_store](workspace-search-and-indexing-index-store.md) 与 [Workspace_Search_and_Indexing_search_tools](workspace-search-and-indexing-search-tools.md)）：

- 启动命令：`spawn(command, [DEFAULT_ENTRY, '--repo', workspace])`，其中 `DEFAULT_ENTRY` 由 `pluginRoot` 拼出 `lib/engine/python/search_index.py`，`command` 取 `python` / `process.env.DSH_CODEWIKI_PYTHON`；`cwd` 设为 `workspace`，`windowsHide: true`，POSIX 上 `detached: true`，`stdio` 为 `['ignore', 'pipe', 'pipe']`；
- 环境变量：`PYTHONIOENCODING=utf-8`、`PYTHONUTF8=1`、`CODEWIKI_NO_KEYRING=1`，确保中文路径与 JSON 输出的编码稳定；
- 时限与取消：默认 `timeoutMs = 5000`，超时或 `AbortSignal` 触发时调用 `terminateProcessTree(child.pid, { graceMs: 500 })` 终止进程树，分别报 `INDEX_NOT_READY: FSoft 分析超过 ...` 或 `ABORTED: 代码索引分析已取消`；
- 结果校验：进程 `close` 且 `code === 0` 后解析 stdout JSON，要求 `schemaVersion === 1` 且 `components`、`calls` 均为数组，否则统一转成 `INDEX_NOT_READY` 错误并附上 stderr 尾部（最多保留 8000 字节）；
- 入库：`WorkspaceIndex.replaceStructure(analysis)` 在 `BEGIN IMMEDIATE` 事务中清空并重写 SQLite 的 `components` / `calls` 表，记录 `structureCoverage = analysis.coverage || {}`，置 `structureReady = true` 并递增 `revision`。后续 `graphData()` 只取 `is_resolved = 1` 的边，`searchSymbol` / `searchReferences` 基于这些表提供定义与引用检索。

```mermaid
sequenceDiagram
  participant T as "搜索工具 / WorkspaceIndex"
  participant A as "analyzeWorkspace (Node)"
  participant P as "search_index.py main"
  participant S as "source_surface.py"
  participant F as "FSoft AnalysisService"

  T->>A: "analyzeWorkspace({ workspace, python, signal, timeoutMs })"
  A->>P: "spawn python search_index.py --repo workspace 绝对路径"
  P->>P: "resolve --repo, 构造 AnalysisService"
  P->>S: "source_exclude_patterns(repo)"
  S->>S: "WIKI_PRODUCT_PATTERNS + VENDOR_PATTERNS"
  S->>S: "dangling_gitlink_patterns(repo) → _gitmodules_paths(repo)"
  S-->>P: "排除模式新列表"
  P->>F: "_analyze_structure(repo, exclude_patterns, use_gitignore=True)"
  F-->>P: "structure['file_tree'] / source_files"
  P->>F: "_analyze_call_graph(structure['file_tree'], repo)"
  F-->>P: "functions / relationships / call_graph"
  P->>P: "字段裁剪 + relative_path 正斜杠化"
  alt "分析成功"
    P-->>A: "stdout 单行 JSON (schemaVersion=1) / exit 0"
    A->>A: "JSON.parse + schema 校验"
    A-->>T: "analysis 对象"
    T->>T: "WorkspaceIndex.replaceStructure(analysis)"
  else "分析异常"
    P-->>A: "stderr SEARCH_ANALYSIS_FAILED / exit 1"
    A-->>T: "reject Error('INDEX_NOT_READY: ...')"
  else "超过 timeoutMs 或 signal abort"
    A->>P: "terminateProcessTree(graceMs=500)"
    A-->>T: "reject Error('INDEX_NOT_READY' / 'ABORTED')"
  end
```

## 6. 环境、构建与验证

### 6.1 运行环境的前置条件

`search_index.py` 直接 import `codewiki.src.be.dependency_analyzer.analysis.analysis_service.AnalysisService`，因此必须有正确安装的 FSoft 引擎环境。`package.json` 描述默认通道依赖本地 Python 3.10+ venv（含锁定依赖），`tools/fsoft-engine/setup-env.sh` 负责在独立目录构造该环境：

1. 以 `--no-deps -c constraints.txt -r locked-requirements.txt` 按冻结快照落盘，避免 `ResolutionImpossible`；
2. `--no-deps -e <FSoft 源码根>` editable 安装引擎本体；
3. `pip check` 验证依赖闭合；
4. `tree_sitter_language_pack.download(["dart", "go", "javascript", "lean", "typescript", "vue", "zig"])` 预下载 grammar，保证离线机器上图阶段不因 `GrammarUnavailableError` 失败；
5. import 冒烟测试 `codewiki`、`openai`、`pydantic`、`tree_sitter`、`litellm`、`tiktoken`。

若环境未就绪，`AnalysisService` 导入或分析会抛异常，由 `main()` 转为 `SEARCH_ANALYSIS_FAILED` + 退出码 1，最终在 Node 侧呈现为 `INDEX_NOT_READY`，不会污染搜索结果。

环境诊断由 `lib\engine\manifest.js::doctor` 负责（见 [Native_Runtime_Lifecycle_and_Snapshot_State_env_and_process](native-runtime-lifecycle-and-snapshot-state-env-and-process.md)）。

### 6.2 与探针及分析器验证工具的关系

`source_surface.py` 的文档明确提到探针脚本曾因 import `entry.py` 而丢失 stdout JSON；如今探针与验证脚本可以安全使用这份排除规则。仓库中相关的验证工具包括 `tools\fsoft-engine\probe-no-llm-graph.py`（无 LLM 的图构建检查，验证组件、语言、依赖边与 workspace 文件）、`tools\fsoft-engine\probe-graph-callsites.py`（vendor 与基线源码的 callsite 集合比对）、`tools\fsoft-engine\test-vendored-analyzers.py` 与 `tools\fsoft-engine\verify-vendored-analyzers.py`（vendor 分析器与上游一致性用例）。详见 [Engine_Probe_and_Analyzer_Verification_Tools](engine-probe-and-analyzer-verification-tools.md)。

## 7. 相关文档

- 运行时总览：[FSoft_Engine_Python_Runtime](fsoft-engine-python-runtime.md)
- 协议入口与通道守卫：[FSoft_Engine_Python_Runtime_entry_and_channel_guard](fsoft-engine-python-runtime-entry-and-channel-guard.md)
- 增量断点与树覆盖：[FSoft_Engine_Python_Runtime_incremental_adapters](fsoft-engine-python-runtime-incremental-adapters.md)
- JS 侧运行时与协议客户端：[FSoft_Engine_JS_Runtime](fsoft-engine-js-runtime.md)
- 工作区搜索与索引：[Workspace_Search_and_Indexing](workspace-search-and-indexing.md)
- 打包与环境配置：[Build,_Packaging,_and_Configuration](build-packaging-and-configuration.md)
