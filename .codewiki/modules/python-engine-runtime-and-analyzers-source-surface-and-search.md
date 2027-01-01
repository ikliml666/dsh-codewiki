---
title: Python 引擎源码分析面与独立检索分析入口
type: module
source_files:
  - lib/engine/python/search_index.py
  - lib/engine/python/source_surface.py
tags: []
generated_by: fsoft-native
fsoft_page: Native_workspace_analysis,_search,_and_validation_toolchain/Python_engine_runtime_and_analyzers/Python_engine_runtime_and_analyzers_source_surface_and_search.md
---
# Python 引擎源码分析面与独立检索分析入口

本模块包含两个彼此解耦、但共同服务于「只读源码分析」的 Python 文件：

- `lib\engine\python\source_surface.py`：「什么算这个项目的源码」的**唯一定义处**，提供依赖分析排除清单 `source_exclude_patterns(repo_path=None)`。
- `lib\engine\python\search_index.py`：**独立检索分析入口**，只调用 FSoft 的结构与调用图分析，stdout 仅输出一行检索 JSON，不进入 Wiki 生成管线。

二者同属 [Python 引擎运行时与分析器](python-engine-runtime-and-analyzers.md)，与协议入口的边界划分见 [协议入口与阶段映射](python-engine-runtime-and-analyzers-protocol-entry.md)；检索索引的 Node 侧消费方见 [工作区检索索引与排序](workspace-search-indexing-and-ranking.md)。

## 1. 为什么必须把源码分析面单独成模块

`entry.py` 是 **JSON-lines 协议入口**：它在模块顶层（导入任何 `codewiki` 模块之前）就把 `sys.stdout` 替换成 `_ProtocolOnly` 守卫对象，把普通 `write()` / `flush()` 全部改道 stderr，只允许协议帧使用真实 stdout。原因是上游 FSoft 的 `branding.py` / `generate.py` 会向 stdout 打印横幅和进度条，直接污染 DSH 与引擎之间的协议流。

这套守卫在模块顶层生效，带来一个强约束：**任何 `from entry import source_exclude_patterns` 的调用方，在 import 的一瞬间自己的 stdout 也被劫持**。探针脚本踩过这个坑——它们 `print(json)` 的输出全部进了 stderr，父进程一个字节都读不到，表现为「构建没有输出 JSON」。

因此排除清单从 `entry.py` 迁出，独立为 `source_surface.py`：

- 需要排除规则的探针、检索入口可以安全 import，不会破坏 stdout；
- 协议守卫只作用于真正的协议入口；
- 「源码分析面」只有一份定义，编译管线与检索管线不会各自漂移。

## 2. 架构与组件关系

```mermaid
flowchart TB
  subgraph Python["lib/engine/python"]
    SS["source_surface.py<br/>WIKI_PRODUCT_PATTERNS / VENDOR_PATTERNS<br/>dangling_gitlink_patterns / _gitmodules_paths<br/>source_exclude_patterns"]
    SI["search_index.py<br/>analyze(repo) / main()"]
    EN["entry.py<br/>协议入口 + _ProtocolOnly 守卫"]
  end
  subgraph FSoft["FSoft 引擎（vendor/fsoft-codewiki）"]
    AS["AnalysisService<br/>_analyze_structure / _analyze_call_graph"]
  end
  subgraph Node["Node 侧"]
    AN["lib/search/analyzer.js<br/>analyzeWorkspace"]
    ST["lib/search/store.js<br/>WorkspaceIndex.replaceStructure"]
    RK["lib/search/rank.js<br/>graphPersonalization"]
  end
  subgraph Tools["验证探针"]
    PR["tools/fsoft-engine/probe-graph-callsites.py<br/>_exclude_patterns"]
    OT["其他 probe-graph-*.py"]
  end
  GIT["git ls-files --stage -z<br/>.gitmodules"]

  SI -->|"import source_exclude_patterns"| SS
  SI -->|"include_patterns=None, exclude_patterns=..."| AS
  EN -->|"编译管线排除清单"| SS
  PR -->|"import source_exclude_patterns"| SS
  OT -->|"图构建正确性/性能验收"| AS
  SS -->|"30s 超时读取索引"| GIT
  AN -->|"spawn: python search_index.py --repo workspace"| SI
  AN -->|"校验 schemaVersion/components/calls"| ST
  ST -->|"graphData() 供排序"| RK
```

模块边界上的关键约定：

| 维度 | `source_surface.py` | `search_index.py` |
| --- | --- | --- |
| 职责 | 定义源码分析面与排除规则 | 执行只读结构与调用图分析并输出 JSON |
| 顶层副作用 | 无（仅 `subprocess`、`pathlib` import） | 把自身目录插入 `sys.path`，导入 `source_surface` 与 `AnalysisService` |
| stdout | 不涉及 | 仅一行紧凑 JSON（成功时） |
| 失败表达 | 排除项无法读取时静默降级为空列表 | stderr 打印 `SEARCH_ANALYSIS_FAILED: ...` 并返回退出码 1 |
| 协议守卫 | 不设置 | 不设置（不 import `entry.py`） |

## 3. 源码分析面：`source_surface.py`

### 3.1 排除清单的三类来源

`source_exclude_patterns(repo_path=None)` 返回给 FSoft 依赖分析使用的排除模式列表，按以下顺序拼装：

1. **`WIKI_PRODUCT_PATTERNS = (".codewiki", "CodeWiki.md")`**：本插件自己的 Wiki 产物。每轮编译都会改写，不能当成源码分析。
2. **`VENDOR_PATTERNS = ("vendor",)`**：仓库内 vendor 的第三方源码副本（见各目录 `FORK.md`）。它们被提交进仓库以保证克隆可复现、升级可审计，但并非本仓库源码；让引擎分析它们会把依赖误当成架构的一部分，引入大量无关组件、稀释聚类与叶子节点判定、耗尽编译预算。
3. **动态孤立 gitlink 路径**（仅当 `repo_path is not None`）：由 `dangling_gitlink_patterns(repo_path)` 从 git 索引中实时发现。

`source_exclude_patterns` 每次都返回**新列表**而非共享模块级常量：调用方（如 `RepoAnalyzer`）会把 default 与 user 两组模式合并进自己的字段，共享同一个 list 会导致两处互相污染。`repo_path` 省略时只返回 wiki 产物与 vendor 模式，保持调用方兼容。

### 3.2 孤立 gitlink 的识别：`dangling_gitlink_patterns`

```mermaid
flowchart TD
  A["dangling_gitlink_patterns(repo_path)"] --> B["git -C repo ls-files --stage -z<br/>timeout=30s, stdin=DEVNULL"]
  B --> C{"异常或 returncode != 0?"}
  C -->|"是：非 git 仓库 / git 缺失 / 超时"| Z["返回空列表 []"]
  C -->|"否"| D["按 NUL 切分，筛选 '160000 ' 前缀"]
  D --> E["按 tab 切分取 path<br/>反斜杠转斜杠"]
  E --> F{"gitlinks 为空?"}
  F -->|"是"| Z
  F -->|"否"| G["_gitmodules_paths(repo_path)<br/>读 .gitmodules 的 path= 行"]
  G --> H["返回未登记的 gitlink 路径<br/>[p for p in gitlinks if p not in registered]"]
```

关键设计点：

- **为什么必须排除**：索引中 mode `160000` 的条目是指向另一个仓库 commit 的指针，不是本仓库源码，连 `git checkout` 都不会恢复内容；但它又是 **tracked**，`use_gitignore=True` 只管未跟踪文件，盖不住它。若放任引擎分析，会把嵌套仓库 entire 内容当成源码。
- **历史事故（0.16.3）**：本仓库 `.probe-fsoft/src` 是一次探针克隆误提交的 gitlink，18MB / 186 个文件进入分析面；引擎为其建图、聚类、判定叶子节点，stderr 刷出成片 `Skipping invalid leaf node '.probe-fsoft/src/...' - not found in components`，最终在 45 分钟引擎超时上限被进程树终止，整轮编译零产出，而本仓库真正的源码只有 7 个 `.py`。
- **正规 submodule 不排除**：`.gitmodules` 中有登记的 submodule 属于项目架构的一部分，改变其既有语义不在本机制范围内。`_gitmodules_paths` 读取 `.gitmodules` 逐行匹配 `path` 前缀，以 `=` 分割取值并规范化为斜杠分隔；文件不存在或不可读时返回空集。
- **失败绝不影响编译**：`subprocess.run` 显式设置 `timeout=30`、`capture_output=True`、`text=True`、`encoding="utf-8"`、`errors="replace"`、`stdin=subprocess.DEVNULL`；任何异常、非零退出码都返回 `[]`。排除是优化，不是编译的前置条件。

### 3.3 与探针脚本的关系

`tools\fsoft-engine\probe-graph-callsites.py` 的 `_exclude_patterns(repo)` 直接把 `lib\engine\python` 加入 `sys.path` 后 `from source_surface import source_exclude_patterns`，再传给 FSoft `Config(agent_instructions={"exclude_patterns": ...})`，保证探针与真实入口使用同一套排除清单。其余图探针与验收工具的覆盖范围见 [FSoft 引擎图探针与分析器验证工具](fsoft-engine-graph-probes-and-analyzer-validation-tools.md)。

## 4. 独立检索分析入口：`search_index.py`

### 4.1 定位与边界

`search_index.py` 的 docstring 明确了边界：**只读源码，stdout 只输出检索 JSON，不进入 Wiki 生成管线**。它不处理协议帧、不写文章、不触发模型调用，只复用 FSoft 的 `AnalysisService` 做结构与调用图分析。

`sys.path.insert(0, str(Path(__file__).resolve().parent))` 使脚本既能被 Node 以绝对路径直接 spawn，也能在被 import 时找到同目录的 `source_surface.py`。

### 4.2 `analyze(repo)` 的执行链

```mermaid
sequenceDiagram
  participant Node as lib/search/analyzer.js
  participant CLI as search_index.py::main
  participant FN as search_index.py::analyze
  participant SS as source_surface.py
  participant SVC as AnalysisService
  Node->>CLI: spawn python search_index.py --repo <workspace>
  CLI->>FN: analyze(str(Path(args.repo).resolve()))
  FN->>SS: source_exclude_patterns(repo)
  SS-->>FN: exclude_patterns 列表
  FN->>SVC: _analyze_structure(repo, include_patterns=None,<br/>exclude_patterns=..., use_gitignore=True)
  SVC-->>FN: structure["file_tree"]
  FN->>SVC: _analyze_call_graph(structure["file_tree"], repo)
  SVC-->>FN: functions / relationships / source_files / call_graph
  FN-->>CLI: schemaVersion=1 字典
  CLI-->>Node: stdout 单行紧凑 JSON + 换行，退出码 0
```

`analyze(repo)` 严格选取并投影字段：

- **component_fields**：`id`, `name`, `component_type`, `relative_path`, `start_line`, `end_line`, `language`，取自 `result["functions"]`；其中 `relative_path` 统一将 `\` 替换为 `/`，保证跨平台路径与 SQLite 索引中的 POSIX 路径一致。
- **relationship_fields**：`caller`, `callee`, `call_line`, `is_resolved`，取自 `result["relationships"]`。
- **coverage**：`sourceFiles = len(result["source_files"])`、`unsupportedFiles = result["call_graph"]["unsupported_files"]`、`supportedLanguages = result["call_graph"]["supported_languages"]`（后两项缺失时默认 `0` / `[]`）。

### 4.3 输出契约

```json
{
  "schemaVersion": 1,
  "components": [
    {"id": "...", "name": "...", "component_type": "...", "relative_path": "src/core/engine.py",
     "start_line": 1, "end_line": 20, "language": "python"}
  ],
  "calls": [
    {"caller": "...", "callee": "...", "call_line": 12, "is_resolved": true}
  ],
  "coverage": {"sourceFiles": 7, "unsupportedFiles": 0, "supportedLanguages": ["python"]}
}
```

`main()` 只接受 `--repo`（必填），并把路径 `resolve()` 成绝对路径后传给 `analyze`。这是**进程边界**：分析中的任何异常都被捕获为 `SEARCH_ANALYSIS_FAILED: {exc}` 写到 stderr，返回退出码 `1`；成功时 `json.dumps(result, ensure_ascii=False, separators=(",", ":"))` 加换行写入 stdout，返回 `0`。

Node 侧 `lib\search\analyzer.js::analyzeWorkspace` 以 `spawn(command, [DEFAULT_ENTRY, '--repo', workspace], { cwd: workspace, ... })` 启动该脚本，设置 `PYTHONIOENCODING=utf-8`、`PYTHONUTF8=1`、`CODEWIKI_NO_KEYRING=1`，默认 `timeoutMs = 5000`。`close` 时校验退出码为 `0`，再 `JSON.parse(stdout)` 并断言 `schemaVersion === 1`、`Array.isArray(components)`、`Array.isArray(calls)`；任何不符统一包装成 `INDEX_NOT_READY: ...` 错误。超时或 `AbortSignal` 取消时通过 `terminateProcessTree(child.pid, { graceMs: 500 })` 终止整棵进程树，分别报 `INDEX_NOT_READY: FSoft 分析超过 ...ms` 与 `ABORTED: 代码索引分析已取消`。

### 4.4 输出的下游消费

检索索引 `WorkspaceIndex.replaceStructure(analysis)` 在一个 `BEGIN IMMEDIATE` 事务中清空并重建 `components` 与 `calls` 表，把 `analysis.coverage || {}` 记入 `structureCoverage`，置 `structureReady = true` 并递增 `revision`。随后：

- `components` 表支持 `searchSymbol` 的精确符号查找，并与 `files` 表 JOIN 取 `contentHash` 与行片段；
- `calls` 表支持 `searchReferences`（区分 `is_resolved = 1` 的已解析调用与未解析调用计数）；
- `graphData()` 仅取 `is_resolved = 1` 且两端组件都存在的边，供 `graphPersonalization` 做 30 轮 PageRank 风格个性化排序，种子来自最近访问路径与精确符号名命中。

因此 `source_surface.py` 的排除清单不仅影响编译预算，也直接决定搜索图里会出现哪些组件和调用边。

## 5. 端到端流程

```mermaid
flowchart TD
  A["用户发起代码搜索 / 符号查询"] --> B["analyzeWorkspace(workspace, python, signal, timeoutMs=5000)"]
  B --> C["spawn python search_index.py --repo <workspace><br/>cwd=workspace, UTF-8 环境"]
  C --> D["analyze(resolve(repo))"]
  D --> E["source_exclude_patterns(repo)<br/>= WIKI_PRODUCT + VENDOR + dangling_gitlink"]
  E --> F["AnalysisService._analyze_structure<br/>use_gitignore=True"]
  F --> G["AnalysisService._analyze_call_graph(file_tree, repo)"]
  G --> H["投影字段 + 规范化 relative_path 为 /"]
  H --> I{"成功?"}
  I -->|"异常"| J["stderr: SEARCH_ANALYSIS_FAILED<br/>exit 1 → INDEX_NOT_READY"]
  I -->|"是"| K["stdout 单行 JSON, exit 0"]
  K --> L["JSON.parse + schemaVersion=1 校验"]
  L --> M["WorkspaceIndex.replaceStructure<br/>重建 components / calls"]
  M --> N["searchSymbol / searchReferences / graphPersonalization<br/>cursorPage 分页 + encodeSearchRef 引用"]
  B -.->|"超过 5000ms 或 abort"| O["terminateProcessTree(graceMs=500)"]
```

## 6. 运行环境与部署约束

- **Python 环境**：`search_index.py` 需要能导入 FSoft 的 `AnalysisService`。默认解释器取 `python` 或环境变量 `DSH_CODEWIKI_PYTHON`，也可由 `nativeEnginePython` 指向独立 venv。环境构建见 `tools/fsoft-engine/setup-env.sh`：以冻结清单 `locked-requirements.txt` 配合 `constraints.txt` 执行 `pip install --no-deps`，再 editable 安装 FSoft 源码，`pip check` 验证依赖闭合，并预下载 `tree_sitter_language_pack` 的 grammar（dart / go / javascript / lean / typescript / vue / zig）以保证离线可用。相关打包配置见 [构建、打包与配置](build-packaging-and-configuration.md)。
- **配置入口**：`cordis.patch.yml` 中 `nativeEnginePython` 留空时按 `DSH_CODEWIKI_PYTHON` → `python` 解析，明确不做「找一个能用的解释器」的启发式，避免环境不闭合被误判成引擎故障；`nativeEngineEntry` 默认 `lib/engine/python/entry.py`，与检索入口 `search_index.py` 是两个独立进程入口。
- **包内容**：`package.json` 的 `files` 包含 `lib`、`tools/fsoft-engine/setup-env.sh`、`constraints.txt`、`locked-requirements.txt`，确保发布包中检索入口与源码面规则一同交付。
- **Node 版本**：`package.json` 要求 `node >= 24.9.0`、`dsh >= 0.2.0-rc.0 <0.5.0-0`。

## 7. 设计要点与故障排查

| 现象 | 根因 | 处理 |
| --- | --- | --- |
| 探针/脚本 `print(json)` 输出消失，父进程读不到 JSON | 从 `entry.py` import 导致顶层 `_ProtocolOnly` 劫持 stdout | 只从 `source_surface.py` 导入排除规则，见其 docstring 与 `probe-graph-callsites.py::_exclude_patterns` |
| 编译分析 45 分钟超时、零产出，stderr 大量 `Skipping invalid leaf node ... not found in components` | 孤立 gitlink（mode 160000）被当成源码分析 | `dangling_gitlink_patterns` 排除未登记在 `.gitmodules` 的 gitlink；新 vendor 目录需加入 `VENDOR_PATTERNS` |
| 搜索提示 `INDEX_NOT_READY: FSoft 分析超过 5000ms` | 分析耗时超过默认 5s 阈值，或解释器/依赖缺失 | 检查 `DSH_CODEWIKI_PYTHON` 与 venv 依赖闭合；stderr 尾部会拼进错误信息 |
| 搜索提示 `INDEX_NOT_READY: FSoft 分析结果无效` | stdout 非合法 JSON 或缺 `schemaVersion/components/calls` | 确认没有第三方库向 stdout 打印；`search_index.py` 自身只在成功时写一行 JSON |
| 排除规则只作用于部分调用方 | `repo_path` 省略时 `source_exclude_patterns` 不检查孤立 gitlink | 传入仓库绝对路径（如 `search_index.py` 与 `probe-graph-callsites.py` 的做法） |

与编译管线的 stdout 守卫、UTF-8 编码补丁、心跳与协议帧细节，参见 [协议入口与阶段映射](python-engine-runtime-and-analyzers-protocol-entry.md)；增量检查点与覆盖率统计参见 [增量检查点与文件归属](python-engine-runtime-and-analyzers-incremental-checkpoint.md)；模型通道熔断参见 [模型通道与熔断器](python-engine-runtime-and-analyzers-model-channel-breaker.md)。
