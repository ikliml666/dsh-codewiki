---
title: workspace_search_index_tools_and_analyzer：搜索工具层与结构分析桥接
type: module
source_files:
  - lib/search/analyzer.js
  - lib/search/tools.js
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_Source_Analysis_and_Search_Foundation/workspace_search_index/workspace_search_index_tools_and_analyzer.md
---
# workspace_search_index_tools_and_analyzer：搜索工具层与结构分析桥接

## 简介

本模块是 `dsh-codewiki` 运行时搜索能力的**对外工具层与结构分析桥接层**，由两个文件构成：

- `lib\search\analyzer.js`：把工作区源码的结构/调用图分析委托给独立的 Python 子进程（`lib\engine\python\search_index.py`），负责进程生命周期、UTF-8 环境、超时、取消与结果 schema 校验。
- `lib\search\tools.js`：向 DSH 宿主注册 `codewiki_search` 与 `codewiki_read` 两个工具，编排「索引查询 / 原生 grep 回退 / 结构分析增强 / Wiki 与代码融合 / 分页 / 引用生成 / 读取记录」整条链路，并管理工作区索引实例的生命周期。

模块不做 SQLite 存储、不实现 BM25/trigram 查询、不实现 RRF 融合或图个性化算法本身；这些职责分别由同级模块 [workspace_search_index_store_and_refs](workspace-search-index-store-and-refs.md) 与 [workspace_search_index_ranking_and_pagination](workspace-search-index-ranking-and-pagination.md) 承担。Python 侧分析实现见 [engine_python_analysis_runtime_surface_and_stage_map](engine-python-analysis-runtime-surface-and-stage-map.md)，进程树终止工具见 [Execution_Output_and_Process_Liveness_Support](execution-output-and-process-liveness-support.md)。

## 模块定位与系统关系

插件入口 `index.js` 在 `apply(ctx, config)` 中调用 `installSearchTools(ctx, config)`（见 [Extension_Entry_and_Job_Orchestration](extension-entry-and-job-orchestration.md)）。当 `searchEnabled !== false` 时，入口动态导入本模块的 `createSearchTools` 与 `createContextSignals`，捕获宿主已注册的原始 `read`、`grep` 工具，为每个 agent 创建一套工具运行时并注册到宿主工具注册表。

关键设计原则：

1. **不替换宿主工具，而是包装/增强**：原始 `read`/`grep` 通过 `originalRead`/`originalGrep` 注入；`codewiki_read` 在传入 `file_path` 时直接委托，传入 `ref` 时先解析并校验内容哈希再委托。
2. **新鲜度优先，绝不把不完整结果伪装成完整结果**：索引等待超时、文件被截断、scope 未被索引覆盖时，精确/自动模式回退到 `originalGrep` 并给出 `indexStatus` 与 `coverage`；结构查询失败则显式降级或报错。
3. **CodeWiki 优先**：工作区存在已编译 Wiki（`hasCompiledWiki`）时 `corpus` 默认为 `both`，并在 RRF 融合中赋予 Wiki 命中权重 `WIKI_FUSION_WEIGHT = 5`，确保首位 Wiki 命中优先于代码命中。
4. **共享分析、独立取消**：结构分析 Promise 挂在 `WorkspaceIndex` 上跨调用方共享，但不绑定首个调用方的 `AbortSignal`，避免跨 agent 的取消连坐。

## 架构总览

```mermaid
flowchart TB
  subgraph Host["DSH 宿主与插件入口"]
    H1["index.js::apply"]
    H2["index.js::installSearchTools"]
    H3["原始工具 read / grep"]
    H4["agents / tools / workingDirectory 服务"]
  end

  subgraph Tools["lib/search/tools.js"]
    T1["createSearchTools(options)"]
    T2["codewiki_search.execute"]
    T3["codewiki_read.execute"]
    T4["indexFor / structureFor"]
    T5["nativeSearch / nativeTargets"]
    T6["presentHits / computeRef / recordRead"]
    T7["defaultWorkspaceOf"]
  end

  subgraph Analyzer["lib/search/analyzer.js"]
    A1["analyzeWorkspace(args)"]
    A2["spawn python search_index.py"]
    A3["abort / timeout / process-tree"]
  end

  subgraph Deps["同级与底层依赖"]
    D1["WorkspaceIndex / resolveSearchScope"]
    D2["rrfFuse / graphPersonalization / personalizeHits"]
    D3["cursorPage / requestedHitCount"]
    D4["encodeSearchRef / resolveSearchRef / hashFileContent"]
    D5["createContextSignals"]
    D6["hasCompiledWiki / isVisibleWikiPath"]
    D7["terminateProcessTree"]
  end

  subgraph Python["Python 结构分析进程"]
    P1["lib/engine/python/search_index.py"]
    P2["AnalysisService 结构 + 调用图"]
  end

  H1 --> H2 --> T1
  H4 --> H2
  H3 --> T1
  T1 --> T2
  T1 --> T3
  T1 --> T7
  T2 --> T4
  T2 --> T5
  T2 --> T6
  T3 --> T6
  T4 --> A1
  T4 --> D1
  T5 --> H3
  T5 --> D3
  T6 --> D4
  T2 --> D2
  T2 --> D5
  T2 --> D6
  A1 --> A2
  A1 --> A3
  A3 --> D7
  A2 --> P1 --> P2
  P2 -->|"stdout JSON schemaVersion=1"| A1
```

## 核心组件说明

### `analyzeWorkspace`（`lib\search\analyzer.js`）

```js
analyzeWorkspace({ workspace, python, signal, timeoutMs = 5000 }) -> Promise<AnalysisResult>
```

**输出契约**（由 `lib\engine\python\search_index.py::main` / `analyze` 生成，JSON 单行写入 stdout）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `schemaVersion` | `1` | 必须严格等于 `1` |
| `components` | Array | 元素含 `id`、`name`、`component_type`、`relative_path`、`start_line`、`end_line`、`language` |
| `calls` | Array | 元素含 `caller`、`callee`、`call_line`、`is_resolved` |
| `coverage` | Object（可选） | `sourceFiles`、`unsupportedFiles`、`supportedLanguages`，会被写入 `WorkspaceIndex.structureCoverage` |

**进程启动参数**：

- 可执行命令优先级：`python` 入参 → `process.env.DSH_CODEWIKI_PYTHON` → `'python'`。在 `tools.js` 中由宿主配置项 `nativeEnginePython` 提供 `python` 入参。
- 脚本路径：`DEFAULT_ENTRY = path.join(pluginRoot, 'lib', 'engine', 'python', 'search_index.py')`，其中 `pluginRoot` 由 `import.meta.url` 上溯两级得到。
- `spawn` 选项：`cwd: workspace`、`windowsHide: true`、`detached: process.platform !== 'win32'`（POSIX 上创建独立进程组以便整树终止）、`stdio: ['ignore', 'pipe', 'pipe']`。
- 环境变量叠加：`PYTHONIOENCODING: 'utf-8'`、`PYTHONUTF8: '1'`、`CODEWIKI_NO_KEYRING: '1'`，保证中文路径与输出编码稳定且不会弹出系统钥匙串。

**输出采集与终止语义**：

- `stdout` 全量累积为 UTF-8 字符串；`stderr` 仅保留末尾 8000 字符（`(stderr + chunk).slice(-8000)`），避免异常堆栈无限增长。
- `settled` 标志确保 `finish(error, value)` 只执行一次，并清理 `timer` 与 `signal` 上的 abort 监听器。
- `stop(message)` 是超时与取消的唯一收口：先置 `stopMessage` 防止重复触发，再用 `Promise.resolve().then(() => terminateProcessTree(child.pid, { graceMs: 500 }))` 终止整棵进程树，然后 `finish(new Error(message))`；若终止本身失败，错误信息附加 `; 进程终止失败：...`。
- 若 `signal?.aborted` 在进入时已为真，立即触发 `onAbort()`；否则注册 `{ once: true }` 监听器。
- `child.on('error')` 仅在 `stopMessage === null` 时以 `INDEX_NOT_READY: 无法启动 FSoft 分析器：${error.message}` 收尾；`child.on('close')` 若 `code !== 0` 抛出 `INDEX_NOT_READY: FSoft 分析退出码 ${code}：${stderr.trim()}`，否则解析 JSON 并校验 `schemaVersion`/`components`/`calls`，失败时抛出 `INDEX_NOT_READY: FSoft 分析结果无效：${error.message}; ${stderr.trim()}`。

### `createSearchTools(options)` 与 `defaultWorkspaceOf` / `onAbort`（`lib\search\tools.js`）

`createSearchTools` 返回 `{ search, read, recordObservation, dispose }` 四个成员。构造参数及默认值：

| 选项 | 默认值 | 用途 |
| --- | --- | --- |
| `config` | `{}` | 通过 `configValue(name)` 读取（兼容 schemastery 的 `.get()` 形态） |
| `cacheRoot` | `defaultCacheRoot()` | `DSH_PROFILE_DIR` 或 `~/.dsh` 下的 `cache/codewiki-search` |
| `originalRead` / `originalGrep` | 无（必需） | 宿主原始读取/检索工具 |
| `analyzeWorkspace` | `analyzer.js::analyzeWorkspace` | 可注入替换，便于测试 |
| `indexes` | `new Map()` | 索引缓存，按 `${corpus}\0${workspace}` 键复用（入口传入共享 Map） |
| `contextSignals` | `createContextSignals()` | 最近读取路径/调用图个性化信号 |
| `workspaceOf` | `defaultWorkspaceOf` | 工作区解析器 |
| `indexFactory` / `closeIndexes` | 无 / `true` | 测试可注入索引工厂；入口传 `closeIndexes: false` 由自己统一释放 |

**`defaultWorkspaceOf(exec)`**：从 `exec.agent?.session?.header?.cwd` 取工作区并调用 `normalizeWorkspace`；缺失时抛 `WORKSPACE_UNAVAILABLE: 当前工具调用没有会话工作区`。实际由 `index.js::installSearchTools` 覆盖为优先读取 `workingDirectory.get(session)` 再回退 `session.header.cwd` 的实现，但两者共享同一错误语义。

**`onAbort`（`structureFor` 内部的局部回调）**：`lib\search\tools.js` 的模块树条目中列出的 `onAbort` 是 `structureFor` 为每个调用方注册在 `exec.signal` 上的一次性中止回调，触发时以 `reject(new Error('ABORTED: 代码索引分析等待已取消'))` 只取消当前等待者；`analyzer.js` 中亦有一个同名局部 `onAbort`，产生 `ABORTED: 代码索引分析已取消` 并终止 Python 进程。二者职责不同：前者解除「等待」，后者终止「计算」。

**`indexFor(workspace, corpus)`**：按 `${corpus}\0${workspace}` 复用 `WorkspaceIndex`，`isEnabled` 回调读取 `searchEnabled !== false`；新建实例后调用 `startWatching()`；若 `watchStatus === 'active'` 则等待 5ms 给文件事件投递窗口，再执行 `reconcile()`。

**`structureFor(index, workspace, exec)`**（共享分析的关键实现）：

1. 入口与 `reconcile()` 之后各检查一次 `exec?.signal?.aborted`，命中即抛 `ABORTED: 代码索引分析等待已取消`。
2. 若 `index.structureReady` 为真直接返回；否则在 `index.structurePromise` 为空时创建共享 Promise：
   - 调用 `analyze({ workspace, python: configValue('nativeEnginePython'), timeoutMs: Number(configValue('searchIndexWaitMs')) > 0 ? Number(...) : 5000 })`；
   - `.then(analysis => index.replaceStructure(analysis))` 写入 SQLite 的 `components`/`calls` 表并置 `structureReady = true`；
   - `.finally(() => { index.structurePromise = null })`；
   - 额外挂接 `index.structurePromise.catch(() => {})` 防止首个调用方提前取消后出现未处理拒绝。
3. 每个调用方通过 `exec.signal.addEventListener('abort', onAbort, { once: true })` 包装等待，并在 `pending.then` 的成功/失败分支中移除监听器，做到「共享计算、独立取消、无监听泄漏」。

## 搜索执行流程

### 参数与前置闸门

`SEARCH_PARAMETERS` 定义 `codewiki_search` 的 JSON Schema，仅允许以下键（`additionalProperties: false`）：

| 参数 | 类型/取值 | 说明 |
| --- | --- | --- |
| `query` | string（必填） | 空串抛 `EMPTY_QUERY: query 不能为空` |
| `mode` | `auto` / `exact` / `regex` / `symbol` / `references` / `semantic` | 默认 `auto`；`query` 以 `regex:` 开头时自动转 `regex` 并去掉前缀 |
| `corpus` | `code` / `wiki` / `both` | 默认：`hasCompiledWiki(workspace)` 为真则 `both`，否则 `code` |
| `path` / `include` | string | 由 `resolveSearchScope` 归一化为 scope |
| `limit` | integer 1..100 | 默认 20 |
| `cursor` | string | 分页游标，由 `cursorPage` 校验签名与 revision |

前置校验：`searchEnabled === false` → `SEARCH_DISABLED`；`mode === 'semantic'` → `SEMANTIC_DISABLED: 语义索引未启用`；`corpus !== 'code' && exec.host` → `INDEX_NOT_READY: 远程 wiki/both 语料检索未启用...`。

### 路由决策树

```mermaid
flowchart TD
  S["codewiki_search.execute"] --> G1{"searchEnabled === false?"}
  G1 -->|是| E1["SEARCH_DISABLED"]
  G1 -->|否| G2["解析 query / regex: 前缀 / mode / corpus"]
  G2 --> G3{"semantic 或 远程 wiki/both?"}
  G3 -->|"semantic"| E2["SEMANTIC_DISABLED"]
  G3 -->|"远程 wiki/both"| E3["INDEX_NOT_READY"]
  G3 -->|否| G4{"exec.host / mode=regex / code直指范围 / 短 exact?"}
  G4 -->|是| N["nativeSearch 委托 originalGrep"]
  G4 -->|否| W1["Promise.race indexFor + searchIndexWaitMs 超时"]
  W1 -->|"INDEX_WAIT_TIMEOUT 且 code+exact/auto"| N2["nativeSearch status=building"]
  W1 -->|成功| W2{"exact/auto 且存在 truncatedFiles 或 scope 未覆盖?"}
  W2 -->|是| N3["nativeSearch status=fallback / null"]
  W2 -->|否| M{"mode 分派"}
  M -->|"auto + 标识符 + len>=3 + corpus!=wiki"| A1["structureFor + symbol(2)/exact(1)/wikiExact(5) RRF"]
  M -->|"auto + 非标识符"| A2["lexical 或 code(1)+wiki(5) RRF"]
  M -->|"symbol / references"| A3["structureFor + 结构查询 + 可选 wikiExact(5) RRF"]
  M -->|"exact / auto 其余"| A4["exact 或 code(1)+wiki(5) RRF"]
  A1 --> R["respond: graphPersonalization + personalizeHits + cursorPage + presentHits"]
  A2 --> R
  A3 --> R
  A4 --> R
  N --> OUT["JSON 字符串返回"]
  N2 --> OUT
  N3 --> OUT
  R --> OUT
```

其中 `WIKI_FUSION_WEIGHT = 5` 的注释给出定量依据：首位 Wiki 命中（权重 5，名次分母 `60 + rank + 1`）需压过代码 `symbol + exact` 双路合并（权重 `2 + 1 = 3`）再叠加最近读取/调用图最大加成（约 `×1.35` 得 `4.05`），因此只保证**首位** Wiki 命中拥有最高优先级，后续低名次 Wiki 命中仍可能被代码双路命中反超。

**直指范围（`directScope`）判定**：`corpus === 'code'` 且 `scope.grepPath` 存在时，若 `scope.path` 任一段以 `.` 开头，或 `fs.statSync(scope.grepPath).isFile()` 为真，或 `ENOENT`，则 `directScope = true`。配合 `mode === 'exact' || mode === 'auto'`，这些小范围/隐藏路径/单文件/不存在路径场景直接走原生 grep，避免为极小查询付出索引与结构分析成本。同理 `mode === 'exact' && Array.from(query).length < 3`（`shortExact`）也直接走 grep。

### 原生 grep 回退：`nativeTargets` 与 `nativeSearch`

- `nativeTargets`：若 `exec.host` 或 `corpus === 'code'`，目标为 `[exec.host ? args.path : scope.grepPath]`；否则当显式 `scope.path` 存在时只搜该范围（`wikiScoped` 指 `.codewiki`、`.codewiki/` 前缀或 `CodeWiki.md`），在 `both` 下不扩展到根 wiki；无显式 path 且 `corpus === 'both'` 时加入 `scope.grepPath` 以及磁盘上存在的 `.codewiki`、`CodeWiki.md`，去重后返回。
- `nativeSearch`：非 `regex` 模式对 `query` 做正则元字符转义；对每个 target 调用 `originalGrep.execute(input, exec)`（`input` 含 `pattern`，可选 `path`、`include`）；将命中路径相对化为 POSIX 相对路径；用 `matchesScope` 与 `isVisibleWikiPath` 过滤；按 `[path, line, snippet]` 去重；用所有原始 `matches` 与 `incomplete` 串的 SHA-256 作为 `revision` 交给 `cursorPage`；本地场景（`!exec.host`）为当页命中调用 `computeRef` 生成 `ref`。
- 返回体包含 `hits`、`nextCursor`、`indexStatus`（`remote-bypass` / `fallback` / `building` / 外部传入状态）、`coverage: { source: 'native-grep', incomplete, truncated }` 与 `timing.totalMs`。`truncated` 为「存在 `nextCursor` 或原始匹配数 ≥ 250」。

### 索引路径与响应生成：`respond`

`respond(rawHits, coverage, status = 'ready')` 完成最终排序与封装：

1. `revision` = `${wikiIndex ? index.revision + ':' + wikiIndex.revision : index.revision}:${contextSignals.version(exec.agent)}`，保证分页游标对索引版本与读取历史变化敏感。
2. 若 `index.structureReady`，按 `${index.revision}:${query}:${recentPaths.join(',')}` 缓存 `graphPersonalization(index.graphData().components, graphData().calls, recentPaths, query)` 的结果。
3. `personalizeHits(rawHits, { recentPaths, graphScores })` 施加上下文加成。
4. `cursorPage(ranked, args, mode, query, revision)` 切片并生成 `nextCursor`。
5. `presentHits` 通过 `computeRef` 为每条命中生成基于内容哈希的 `ref`（同一文件的 `hashFileContent` 结果在 `digests` Map 中复用）。
6. 返回 `indexStatus` 与 `coverage: { code: 'complete', watcher, backgroundError?, ...coverage }` 以及 `timing.totalMs`。

`auto` + 标识符模式（`^[A-Za-z_$][\w$]*$` 且长度 ≥ 3、`corpus !== 'wiki'`）会先调用 `structureFor`；若 `INDEX_NOT_READY` 类错误被捕获，记入 `structureError` 并以 `indexStatus: 'degraded'` 返回精确检索结果，其余错误继续抛出。`symbol` / `references` 模式则必须等待 `structureFor` 成功，并在 `coverage` 中输出 `unresolvedCalls`（`references` 模式统计未解析调用数）与 `index.structureCoverage`。

## 读取工具与上下文信号

`codewiki_read` 参数仅允许 `ref`、`file_path`、`offset`（≥1）、`limit`（1..2000）；`searchEnabled === false` → `SEARCH_DISABLED`，缺 `originalRead` → `READ_UNAVAILABLE`，既无 `ref` 又无 `file_path` → `INVALID_READ_ARGUMENTS`。

- **通过 `ref` 读取**：`exec.host` 为真时抛 `REMOTE_REF_UNSUPPORTED: 本机搜索引用不能用于远程工作区`；否则 `resolveSearchRef(args.ref, resolveWorkspace(exec))` 校验路径不越界且文件 SHA-256 与 `ref` 中的 `hash` 一致（不一致抛 `STALE_SEARCH_RESULT`），映射为 `{ file_path, offset, limit }` 后委托 `originalRead.execute`。
- **通过 `file_path` 读取**：直接透传 `file_path`/`offset`/`limit` 给 `originalRead.execute`。
- 两种路径成功后均调用 `recordRead(exec, result.path || mapped.file_path)`，经 `contextSignals.record` 更新该 agent 的最近读取文件历史（最多 20 条、去重、最新在前），用于下一次搜索的 `personalizeHits` 与 `graphPersonalization`。
- **`output.render` 兼容修复**：原生 read 的 render 依据 `args.file_path` 解析并按请求 `limit` 判断字节截断；当 `codewiki_read` 用 `ref` 调用时入参没有这两个字段，因此代理 render 用 `value.path` 与 `searchRefWindow(args.ref)` 回填后再调用原生 render，避免报错或丢失 `Output capped` 提示。
- **`presentCall`**：带 `ref` 时返回 `{ card: 'generic', title: 'Read codewiki search reference', kind: 'read' }`，否则委托原生的 `presentCall`/`presentResult`。
- `recordObservation(filePath, exec)` 对外暴露同一 `recordRead` 能力，供宿主观察事件使用；入口 `installSearchTools` 即通过 `ctx.on('fs/observed', ...)` 把 `read` 工具的展示观察回写到 `contextSignals`。

## 结构分析调用时序

```mermaid
sequenceDiagram
  participant Agent as "DSH Agent"
  participant Search as "codewiki_search"
  participant SF as "structureFor"
  participant Index as "WorkspaceIndex"
  participant AZ as "analyzeWorkspace"
  participant Py as "search_index.py"

  Agent->>Search: "execute({ query, mode: 'symbol' })"
  Search->>Index: "reconcile()"
  Search->>SF: "structureFor(index, workspace, exec)"
  SF->>Index: "检查 structureReady / structurePromise"
  alt "structurePromise 不存在"
    SF->>AZ: "analyze({ workspace, python, timeoutMs })"
    AZ->>Py: "spawn python --repo workspace"
    Py-->>AZ: "stdout JSON(schemaVersion, components, calls, coverage)"
    AZ-->>SF: "AnalysisResult"
    SF->>Index: "replaceStructure(analysis)"
    Index-->>SF: "structureReady = true, revision += 1"
  end
  alt "调用方 signal 触发 abort"
    Agent->>SF: "abort"
    SF-->>Agent: "ABORTED: 代码索引分析等待已取消"
    Note over SF,AZ: "共享 analyze 不随单个调用方取消而中断"
  else "分析完成"
    SF-->>Search: "structureReady"
    Search->>Index: "searchSymbol / searchReferences"
    Search-->>Agent: "hits + nextCursor + indexStatus"
  end
```

超时或取消发生在子进程侧时，`analyzeWorkspace` 通过 `terminateProcessTree(child.pid, { graceMs: 500 })` 杀掉整个进程树（Windows 上 `taskkill /T /F`，POSIX 上 `SIGTERM -pid` → 宽限后 `SIGKILL -pid`，详见 [Execution_Output_and_Process_Liveness_Support](execution-output-and-process-liveness-support.md)），再以 `INDEX_NOT_READY` / `ABORTED` 拒绝 Promise。

## 错误码与降级语义

| 错误码 | 触发位置 | 含义与处理 |
| --- | --- | --- |
| `SEARCH_DISABLED` | `search.execute` / `read.execute` | 配置 `searchEnabled === false`，工具停用 |
| `WORKSPACE_UNAVAILABLE` | `defaultWorkspaceOf`（及入口 `workspaceOf`） | 会话无工作区 cwd |
| `EMPTY_QUERY` | `search.execute` | `query` 为空 |
| `SEMANTIC_DISABLED` | `search.execute` | `semantic` 模式未启用，且不调用云端/嵌入模型 |
| `GREP_UNAVAILABLE` | `nativeSearch` | 未捕获宿主原始 grep 工具 |
| `READ_UNAVAILABLE` | `read.execute` | 未捕获宿主原始 read 工具 |
| `REMOTE_REF_UNSUPPORTED` | `read.execute` | 本机搜索 `ref` 不能用于 `exec.host` 远程工作区 |
| `INVALID_READ_ARGUMENTS` | `read.execute` | 既无 `ref` 也无 `file_path` |
| `PATH_OUTSIDE_WORKSPACE` | `resolveSearchScope` / `resolveSearchRef` / `refForCurrentFile` | 路径越出工作区 |
| `INVALID_SEARCH_CURSOR` / `STALE_SEARCH_RESULT` | `cursorPage` / `requestedHitCount` / `refs.js` | 游标签名/偏移非法，或索引版本/文件哈希变化 |
| `INDEX_WAIT_TIMEOUT` | `indexFor` 竞速定时器 | 超时后 `code`+`exact/auto` 回退原生 grep（`indexStatus: 'building'`），其它模式抛出 |
| `INDEX_NOT_READY` | `analyzeWorkspace` / `search.execute` | 分析进程启动失败、非零退出、JSON schema 无效、超时、远程 wiki/both 未启用或结构索引未就绪 |
| `ABORTED` | `analyzeWorkspace` / `structureFor` | 取消，分析侧终止子进程，等待侧仅解除当前调用方等待 |

`indexStatus` 可取值：`ready`（索引路径正常）、`degraded`（结构分析失败但精确结果可用）、`building`（索引等待超时后回退）、`fallback`（索引存在截断文件后回退）、`remote-bypass`（远程宿主直接走原生 grep），以及 `nativeSearch` 外部传入的状态。

## 生命周期与资源释放

`dispose()` 按以下顺序释放资源：

1. 对所有 `indexes.values()` 调用 `stopWatching()`；
2. `Promise.all(current.map(index => index.reconciling))` 等待在途对账结束；
3. `Promise.allSettled(current.map(index => index.structurePromise))` 等待共享结构分析收尾（忽略失败）；
4. 若 `options.closeIndexes !== false`，逐个 `index.close()`（SQLite WAL checkpoint + 关闭）并 `indexes.clear()`。

插件入口 `installSearchTools` 传入 `closeIndexes: false` 与跨 agent 共享的 `indexes` Map，并在 `ctx.effect` 的 disposer 中先调用各 runtime 的 `dispose()`，再统一注销工具注册并关闭所有索引，最后以 `AggregateError` 汇总释放异常。

## 依赖与配置参考

- **同级页面**：[workspace_search_index](workspace-search-index.md)（父模块总览）、[workspace_search_index_store_and_refs](workspace-search-index-store-and-refs.md)（`WorkspaceIndex`、scope 与 ref 编解码）、[workspace_search_index_ranking_and_pagination](workspace-search-index-ranking-and-pagination.md)（RRF、图个性化、命中个性化与 cursor）。
- **Python 分析侧**：[engine_python_analysis_runtime](engine-python-analysis-runtime.md) 及 [engine_python_analysis_runtime_surface_and_stage_map](engine-python-analysis-runtime-surface-and-stage-map.md)；协议入口见 [engine_python_analysis_runtime_protocol_entry](engine-python-analysis-runtime-protocol-entry.md)。
- **宿主集成**：[Extension_Entry_and_Job_Orchestration](extension-entry-and-job-orchestration.md)（`apply`/`installSearchTools`）；Wiki 可见性判定依赖 `lib\compiled-wiki.js::hasCompiledWiki` 与 `isVisibleWikiPath`，见 [Update_Guard_and_Change_Detection](update-guard-and-change-detection.md)。
- **进程终止**：[Execution_Output_and_Process_Liveness_Support](execution-output-and-process-liveness-support.md)（`terminateProcessTree` / `isAlive`）。

运行期相关配置与环境变量（见 `index.js` 的 `Config`、`cordis.patch.yml`、`package.json`）：

| 名称 | 默认值 | 影响 |
| --- | --- | --- |
| `searchEnabled` | `true` | 关闭则不安装/执行两个搜索工具 |
| `semanticEnabled` | `false` | 预留；本模块 `semantic` 模式固定报 `SEMANTIC_DISABLED` |
| `searchIndexWaitMs` | `5000` | 同时用作结构分析 `timeoutMs` 与索引等待竞速上限 |
| `nativeEnginePython` | 空 | 传给 `analyzeWorkspace` 的 `python` 参数；留空时由 `DSH_CODEWIKI_PYTHON` → `'python'` 决定 |
| `DSH_PROFILE_DIR` | `~/.dsh` | `defaultCacheRoot()` 决定 SQLite 索引缓存根目录 |
| `DSH_CODEWIKI_PYTHON` | 无 | Python 解释器回退环境变量 |

`package.json` 声明 `node >= 24.9.0`、`dsh >=0.2.0-rc.0 <0.5.0-0`，依赖 `@deepseek-ai/schemastery` 与 `@vscode/ripgrep`；原生 Python 引擎依赖环境由 `tools\fsoft-engine\setup-env.sh` 安装（见 [fsoft_engine_tooling_probes_and_environment](fsoft-engine-tooling-probes-and-environment.md) 与 [build_deployment_configuration](build-deployment-configuration.md)）。若 Python 环境未闭合，`search_index.py` 会以 `SEARCH_ANALYSIS_FAILED` 写入 stderr 并返回非零退出码，本模块将其转译为 `INDEX_NOT_READY` 错误。
