---
title: FSoft 引擎 Python 运行时：源码分析面与独立检索入口
type: module
source_files:
  - lib/engine/python/search_index.py
  - lib/engine/python/source_surface.py
tags: []
generated_by: fsoft-native
fsoft_page: Wiki_generation_and_quality_engine/Fsoft_Engine_Python_runtime/Fsoft_Engine_Python_runtime_source_surface_and_search.md
---
# FSoft 引擎 Python 运行时：源码分析面与独立检索入口

本模块由 `lib\engine\python\source_surface.py` 与 `lib\engine\python\search_index.py` 两个文件组成，承担两项彼此耦合但职责清晰的边界工作：

1. **唯一定义「什么算这个项目的源码」**：`source_surface.py` 集中维护交给 FSoft 依赖分析的排除清单（wiki 产物、vendor 第三方源码、孤立 gitlink），供生成入口与探针脚本共同复用。
2. **提供与 Wiki 生成管线完全隔离的只读检索分析入口**：`search_index.py` 只读源码，stdout 只输出一份 `schemaVersion: 1` 的检索 JSON，供工作区检索侧建立组件/调用图索引，不触发任何文章写作、模型调用或状态写盘。

父模块与兄弟子模块见 [Fsoft_Engine_Python_runtime](fsoft-engine-python-runtime.md)、[入口协议、进度映射与模型通道熔断](fsoft-engine-python-runtime-protocol-and-progress.md) 与 [增量计划冻结、现场续跑与文件归属补齐](fsoft-engine-python-runtime-incremental-adapters.md)。

## 1. 为什么从 `entry.py` 拆出 `source_surface.py`

`entry.py` 是 JSON-lines **协议入口**：它在模块顶层把 `sys.stdout` 替换为 `_ProtocolOnly`（只允许协议帧流向真 stdout，其余全部改道 stderr，详见 [入口协议、进度映射与模型通道熔断](fsoft-engine-python-runtime-protocol-and-progress.md)），原因是上游 `codewiki` 的 `branding.py` / `generate.py` 会向 stdout 打印横幅，污染 DSH 与引擎之间的协议流。

原先 `source_exclude_patterns` 定义在 `entry.py` 中。任何探针或检索脚本只要 `from entry import source_exclude_patterns`，import 的一瞬间自己的 `sys.stdout` 就被守卫劫持：`print(json)` 的输出全部进了 stderr，父进程一个字节都读不到，表现为「构建没有输出 JSON」。拆出 `source_surface.py` 后：

- 需要排除规则的探针/检索入口可以安全 import `source_surface`，不经过任何协议守卫；
- `entry.py` 侧从 `source_surface` 导入同一套规则，协议守卫仍只作用于真正的引擎入口；
- 「源码分析面」成为单一事实来源，生成与检索两条路径不会漂移。

## 2. 核心组件与职责

| 文件 | 核心符号 | 职责 |
| --- | --- | --- |
| `lib\engine\python\source_surface.py` | `WIKI_PRODUCT_PATTERNS` | 本插件自己的 wiki 产物模式 `(".codewiki", "CodeWiki.md")`；每轮编译都会改写，绝不能当源码分析 |
| `lib\engine\python\source_surface.py` | `VENDOR_PATTERNS` | 仓库内 vendor 的第三方源码模式 `("vendor",)`；属于依赖副本而非本仓库架构 |
| `lib\engine\python\source_surface.py` | `dangling_gitlink_patterns(repo_path)` | 通过 `git ls-files --stage -z` 找出 mode `160000` 且未在 `.gitmodules` 登记的孤立 gitlink，返回相对 POSIX 路径列表 |
| `lib\engine\python\source_surface.py` | `_gitmodules_paths(repo_path)` | 解析 `.gitmodules` 中 `path = ...` 行，返回已登记 submodule 路径集合 |
| `lib\engine\python\source_surface.py` | `source_exclude_patterns(repo_path=None)` | 汇总上述三类排除模式；返回**新列表**以避免调用方合并模式时互相污染 |
| `lib\engine\python\search_index.py` | `analyze(repo)` | 组装 `AnalysisService`，执行结构分析与调用图分析，投影并规范化输出 schema |
| `lib\engine\python\search_index.py` | `main()` | CLI 入口（`--repo` 必填），把分析失败的异常转成 `SEARCH_ANALYSIS_FAILED: ...` + 非零退出 |

### 2.1 排除规则的三个层次与对应失效模式

```mermaid
flowchart TD
  A["source_exclude_patterns(repo_path)"] --> B["WIKI_PRODUCT_PATTERNS<br/>.codewiki / CodeWiki.md"]
  A --> C["VENDOR_PATTERNS<br/>vendor"]
  A --> D{"repo_path 不为 None?"}
  D -->|"否"| E["返回新 list<br/>保持旧调用方兼容"]
  D -->|"是"| F["dangling_gitlink_patterns(repo_path)"]
  F --> G["git -C repo ls-files --stage -z"]
  G --> H{"执行成功且 returncode == 0?"}
  H -->|"否：非 git / 缺 git / 超时"| I["返回空列表<br/>排除是优化，不能阻断编译"]
  H -->|"是"| J["筛选 160000 索引项<br/>路径反斜杠统一为正斜杠"]
  J --> K["_gitmodules_paths(repo_path)<br/>读取已登记 submodule 路径"]
  K --> L["差集：孤立 gitlink 路径"]
  L --> M["追加到 patterns"]
  B --> E
  C --> E
  M --> N["返回新 list 给 AnalysisService"]
```

三类排除各有明确的存在理由，且互相不重叠：

| 类别 | 典型值 | 为什么必须排除 | 既有机制为何盖不住 |
| --- | --- | --- | --- |
| Wiki 产物 | `.codewiki`、`CodeWiki.md` | 每轮编译都会改写，是输出而非输入源码 | 它们是 tracked 文件，`use_gitignore=True` 无效 |
| Vendor 源码 | `vendor` | 提交进仓库的第三方依赖副本（见各目录 `FORK.md`），分析它会使依赖冒充项目架构，图里冒出成百无关组件、稀释聚类与叶子判定、吃光编译预算 | 同为 tracked 且不是 gitlink，两条既有排除均无效 |
| 孤立 gitlink | 如 `.probe-fsoft/src` | 索引中 mode `160000` 指向另一个仓库的 commit，`git checkout` 不会恢复内容；正规 submodule（`.gitmodules` 有登记）是架构的一部分，**不排除** | `use_gitignore=True` 只管未跟踪文件；只有识别 `160000` 并对照 `.gitmodules` 才能区分 |

`dangling_gitlink_patterns` 对 subprocess 设 `timeout=30`、`stdin=subprocess.DEVNULL`、`encoding="utf-8"`、`errors="replace"`。任何异常（非 git 仓库、git 缺失、超时、非零退出）一律返回 `[]`——排除是优化，绝不能因为排除失败而让整轮编译挂掉。`_gitmodules_paths` 同样容错：没有 `.gitmodules` 或不可读即返回空集；仅解析以 `path` 开头的行，取 `=` 后的值并统一 `\` 为 `/`。

> **历史事故（0.16.3）**：本仓库曾误提交一个探针克隆产生的 gitlink `.probe-fsoft/src`，18MB / 186 个文件进入分析面；引擎为其建图、聚类、判定叶子，stderr 刷出成片 `Skipping invalid leaf node '.probe-fsoft/src/...' - not found in components`，最终在 45 分钟引擎超时上限被 [进程树终止](engine-execution-client-and-process-lifecycle.md)——整轮编译零产出，而本仓库真正的源码只有 7 个 `.py`。这正是新增孤立 gitlink 排除的直接动因。

## 3. 独立检索分析入口 `search_index.py`

### 3.1 架构与数据流

```mermaid
flowchart TB
  subgraph Consumer["工作区检索侧 Node"]
    ST["lib/search/tools.js<br/>createSearchTools / structureFor"]
    AN["lib/search/analyzer.js<br/>analyzeWorkspace"]
    IDX["WorkspaceIndex.replaceStructure<br/>SQLite components / calls"]
    RANK["graphPersonalization / 排序融合"]
  end

  subgraph Entry["本模块 Python 进程"]
    CLI["search_index.py main<br/>argparse --repo"]
    ANA["analyze(repo)"]
    SVC["FSoft AnalysisService<br/>_analyze_structure / _analyze_call_graph"]
    SURF["source_surface.py<br/>source_exclude_patterns(repo)"]
    GIT["git ls-files --stage -z<br/>+ .gitmodules"]
  end

  ST -->|"structureReady=false 且<br/>共享 structurePromise"| AN
  AN -->|"spawn python search_index.py --repo workspace<br/>env: PYTHONIOENCODING/PYTHONUTF8/CODEWIKI_NO_KEYRING"| CLI
  CLI --> ANA
  ANA --> SURF
  SURF --> GIT
  SURF -->|"exclude_patterns<br/>use_gitignore=True"| SVC
  ANA -->|"structure['file_tree']"| SVC
  SVC -->|"functions / relationships / source_files / call_graph"| ANA
  ANA -->|"投影字段 + 路径规范化 + coverage"| CLI
  CLI -->|"stdout 单行紧凑 JSON"| AN
  AN -->|"校验 schemaVersion==1<br/>components/calls 为数组"| ST
  ST --> IDX
  IDX --> RANK
```

### 3.2 `analyze(repo)` 的处理步骤

1. 构造 `AnalysisService()`（来自 `codewiki.src.be.dependency_analyzer.analysis.analysis_service`）。
2. 调用 `service._analyze_structure(repo, include_patterns=None, exclude_patterns=source_exclude_patterns(repo), use_gitignore=True)`：注意传入**已 resolve 的绝对路径**与动态排除清单，并且保持 `use_gitignore=True` 以继续尊重 `.gitignore`。
3. 以 `structure["file_tree"]` 调用 `service._analyze_call_graph(...)`，得到 `functions`、`relationships`、`source_files` 与 `call_graph`。
4. 按固定字段表投影，不把上游内部对象结构泄露给消费方：
   - `component_fields = ("id", "name", "component_type", "relative_path", "start_line", "end_line", "language")`，并对 `relative_path` 执行 `.replace("\\", "/")` 统一为 POSIX 分隔符（Windows 上尤其关键，因为索引侧按 `/` 匹配路径与范围）。
   - `relationship_fields = ("caller", "callee", "call_line", "is_resolved")`。
5. 输出 `coverage`：`sourceFiles = len(result.get("source_files", []))`、`unsupportedFiles = result.get("call_graph", {}).get("unsupported_files", 0)`、`supportedLanguages = result.get("call_graph", {}).get("supported_languages", [])`。

输出 JSON 契约（`schemaVersion: 1`）：

```json
{
  "schemaVersion": 1,
  "components": [
    {"id": "...", "name": "...", "component_type": "...", "relative_path": "src/core/engine.py", "start_line": 1, "end_line": 20, "language": "python"}
  ],
  "calls": [
    {"caller": "...", "callee": "...", "call_line": 12, "is_resolved": true}
  ],
  "coverage": {"sourceFiles": 7, "unsupportedFiles": 0, "supportedLanguages": ["python", "typescript"]}
}
```

### 3.3 进程边界与错误处理

```mermaid
sequenceDiagram
  participant N as analyzeWorkspace
  participant P as search_index.py
  participant S as AnalysisService

  N->>P: spawn python search_index.py --repo workspace
  P->>P: main(): argparse 解析 --repo
  P->>S: analyze(Path(args.repo).resolve())
  alt 分析成功
    S-->>P: functions / relationships / coverage
    P-->>N: stdout 单行 JSON + 换行, exit 0
    N->>N: JSON.parse + schemaVersion/components/calls 校验
    N-->>N: resolve(value) → replaceStructure
  else 抛出异常
    P-->>N: stderr "SEARCH_ANALYSIS_FAILED: {exc}", return 1
    N-->>N: reject Error("INDEX_NOT_READY: FSoft 分析退出码 1：...")
  end
  opt 超过 timeoutMs 或 signal abort
    N->>P: terminateProcessTree(pid, graceMs=500)
    N-->>N: reject INDEX_NOT_READY / ABORTED
  end
```

- `main()` 把 `Path(args.repo).resolve()` 交给 `analyze`，捕获所有 `Exception` 后向 stderr 打印 `SEARCH_ANALYSIS_FAILED: {exc}` 并返回 `1`；成功时以 `json.dumps(result, ensure_ascii=False, separators=(",", ":"))` 加一个换行写 stdout，保证**stdout 只有检索 JSON 这一行**。
- `sys.path.insert(0, str(Path(__file__).resolve().parent))` 后再 `from source_surface import source_exclude_patterns`，确保脚本以任意工作目录启动时都能找到同目录模块；`entry.py` 完全不被导入，因此不会触发 `_ProtocolOnly` 与 `_popen_init_utf8`。
- 该入口不读取本机凭证库，也不调用模型：它只做静态结构/调用图分析。环境变量 `CODEWIKI_NO_KEYRING=1` 由 Node 侧额外注入，进一步保证与凭证系统隔离。

## 4. 上游消费者与调用契约

| 对端 | 交互细节 | 参见 |
| --- | --- | --- |
| `lib\search\analyzer.js::analyzeWorkspace` | `DEFAULT_ENTRY` 指向 `lib/engine/python/search_index.py`；解释器优先级 `python` 参数 → `process.env.DSH_CODEWIKI_PYTHON` → `'python'`；`cwd=workspace`，POSIX 上 `detached: true`；默认 `timeoutMs=5000`；stderr 仅保留尾部 8000 字符；超时/取消调用 `terminateProcessTree(graceMs=500)`；校验 `schemaVersion === 1` 且 `components`/`calls` 为数组，否则报 `INDEX_NOT_READY` | [工作区检索与排序](search-indexing-and-ranking.md) |
| `lib\search\tools.js::structureFor` | 每个 workspace 共享单个 `index.structurePromise`，`structureReady=false` 时发起一次分析；共享分析不绑定首个调用方的 `signal`，各调用方仅取消自己的等待结果，避免跨 agent 取消连坐；成功后调用 `index.replaceStructure(analysis)` | [工作区检索与排序](search-indexing-and-ranking.md) |
| `WorkspaceIndex` | `replaceStructure` 在 `BEGIN IMMEDIATE` 事务中清空并重写 `components(id, name, component_type, path, start_line, end_line, language)` 与 `calls(caller, callee, call_line, is_resolved)` 表，随后置 `structureReady=true`、`revision += 1`；`graphData()` 仅取 `is_resolved=1` 且两端都在 `components` 中的边供 `graphPersonalization` 使用 | [工作区检索与排序](search-indexing-and-ranking.md) |
| `entry.py` / FSoft 生成入口 | 通过 `from source_surface import source_exclude_patterns` 获取同一份排除清单，传入生成期 `AnalysisService`；协议守卫仍只在 `entry.py` 内生效 | [入口协议、进度映射与模型通道熔断](fsoft-engine-python-runtime-protocol-and-progress.md) |
| 图探针脚本 | 如 `tools\fsoft-engine\probe-graph-parallel.py` 把 `lib/engine/python` 加入 `sys.path` 以复用排除规则；探针可安全 `print(json)` 而不被 stdout 守卫劫持 | [FSoft 引擎图探针与分析器验证](fsoft-engine-graph-probes-and-analyzer-validation.md) |

## 5. 环境依赖与运行约束

- **Python 环境**：`search_index.py` 直接导入 `codewiki.src.be.dependency_analyzer.analysis.analysis_service`，因此必须运行在装有 FSoft 引擎的独立 venv 中（由 [构建、补丁、清单与环境配置](build-patch-manifest-and-environment-configuration.md) 描述的 `tools/fsoft-engine/setup-env.sh` 以 `--no-deps` 冻结快照 + editable 安装 FSoft 源码 + `pip check` / grammar 预下载 / import 冒烟建立）。解释器选择遵循 `cordis.patch.yml` 的 `nativeEnginePython` / 环境变量 `DSH_CODEWIKI_PYTHON`（见 [构建、补丁、清单与环境配置](build-patch-manifest-and-environment-configuration.md)）。
- **打包范围**：`package.json`（`@ikliml666/dsh-codewiki` 0.22.1）的 `files` 包含 `lib`，因此 `lib/engine/python/` 下两个文件随包分发；`files` 明确排除 `lib/**/__pycache__`。
- **与生成管线的 timeout 差异**：生成调用经 [引擎执行客户端与进程生命周期](engine-execution-client-and-process-lifecycle.md) 的 `runEngine` 默认 180 分钟超时与心跳静默检测；检索分析是短任务，默认仅 5 秒（`searchIndexWaitMs` 可配），超时即杀进程树并让检索降级到 native grep，绝不阻塞会话搜索。

关键不变量：

1. `source_exclude_patterns()` 必须返回**新列表**：调用方会把默认模式与用户模式合并进自己的字段，共享模块级列表会造成互相污染。
2. 生成与分析必须共用同一份排除清单；新增 vendor 目录时只需更新 `VENDOR_PATTERNS`，`entry.py` 与 `search_index.py` 同时生效。
3. 正规 submodule（`.gitmodules` 中有 `path` 登记）绝不排除，避免改变既有架构语义。
4. `source_surface.py` 不得 import `entry.py` 或任何会写 `sys.stdout` 的协议模块，否则探针与检索入口的 JSON 输出会被劫持。
5. `search_index.py` 的 stdout 只允许单行 JSON；所有诊断信息走 stderr，异常必须转成非零退出以便 `analyzeWorkspace` 报 `INDEX_NOT_READY`。
