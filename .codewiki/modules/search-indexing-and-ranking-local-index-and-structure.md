---
title: 本地索引与代码结构分析
type: module
source_files:
  - lib/search/analyzer.js
  - lib/search/store.js
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_intelligence_and_analyzer_validation/Search_indexing_and_ranking/Search_indexing_and_ranking_local_index_and_structure.md
---
# 本地索引与代码结构分析

本页对应模块 `Search_indexing_and_ranking_local_index_and_structure`，是 `dsh-codewiki` 运行时检索能力的**存储与分析底座**。它由两个核心文件构成：

- `lib\search\store.js`（`WorkspaceIndex`）：基于 `node:sqlite` + FTS5 的工作区本地索引，负责源码/Wiki 文件枚举、增量对账、全文与符号查询、调用图存储以及文件系统监听。
- `lib\search\analyzer.js`（`analyzeWorkspace`）：以独立 Python 子进程调用 FSoft 分析器，产出组件与调用关系 JSON，供 `WorkspaceIndex.replaceStructure` 落库。

该模块只负责「把磁盘内容变成可查询的本地索引与结构数据」，不负责工具注册、查询融合、个性化排序与引用编解码；这些职责分别见 [查询工具与降级链路](search-indexing-and-ranking-query-tools.md)、[排序与上下文信号](search-indexing-and-ranking-ranking-and-signals.md)、[引用与游标](search-indexing-and-ranking-refs-and-cursor.md)，总览见 [搜索索引与排序](search-indexing-and-ranking.md)。整体插件入口与工具装配见 [扩展命令与任务入口](extension-command-and-job-entrypoints.md)。

## 1. 架构总览

```mermaid
flowchart TD
  subgraph Entry["宿主装配"]
    A["index.js::installSearchTools"]
    B["lib/search/tools.js::createSearchTools"]
  end
  subgraph Local["本模块"]
    C["lib/search/store.js::WorkspaceIndex"]
    D["lib/search/analyzer.js::analyzeWorkspace"]
  end
  subgraph Helpers["共享基础设施"]
    E["lib/engine/process-tree.js::terminateProcessTree"]
    F["lib/compiled-wiki.js::isVisibleWikiPath"]
    G["@vscode/ripgrep::rgPath"]
    H["node:sqlite::DatabaseSync"]
  end
  subgraph Python["Python 结构分析边界"]
    I["lib/engine/python/search_index.py::main"]
    J["AnalysisService / source_surface.py"]
  end
  subgraph Consumers["下游消费方"]
    K["lib/search/rank.js::graphPersonalization"]
    L["lib/search/cursor.js::cursorPage"]
    M["lib/search/refs.js::encodeSearchRef"]
  end

  A --> B
  B -->|"indexFor / structureFor"| C
  B -->|"structureFor 共享 structurePromise"| D
  D -->|"spawn --repo workspace"| I
  I --> J
  D -->|"超时与取消时终止进程树"| E
  C -->|"枚举源码"| G
  C -->|"持久化 files / FTS / components / calls"| H
  C -->|"wiki 语料过滤"| F
  C -->|"graphData"| K
  C -->|"revision 与命中"| L
  C -->|"contentHash 与行片段"| M
```

### 职责划分

| 组件 | 输入 | 输出 | 关键状态 |
| --- | --- | --- | --- |
| `analyzeWorkspace` | `{ workspace, python, signal, timeoutMs = 5000 }` | `schemaVersion: 1` 的结构 JSON | 无持久状态；单次子进程调用 |
| `WorkspaceIndex` | `root, cacheRoot, corpus = 'code', options` | SQLite 索引库与查询命中集 | `revision`、`dirty`、`structureReady`、`watchStatus`、`changeVersion` |

`options.isEnabled` 由 `createSearchTools` 注入，读取 `searchEnabled` 配置，用于决定 watcher 触发的后台对账是否执行；本模块自身不读插件 Config 对象。

## 2. `analyzeWorkspace`：独立结构分析进程

`lib\search\analyzer.js` 将 Python 结构分析封装为一个受超时与取消约束的 Promise。入口脚本由模块路径推导：`pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')`，`DEFAULT_ENTRY = <pluginRoot>/lib/engine/python/search_index.py`。

### 2.1 进程启动

```javascript
const command = String(python || process.env.DSH_CODEWIKI_PYTHON || 'python')
spawn(command, [DEFAULT_ENTRY, '--repo', workspace], { cwd: workspace, ... })
```

- 解释器优先级：显式传入 `python`（来自 `nativeEnginePython` 配置）→ 环境变量 `DSH_CODEWIKI_PYTHON` → `'python'`。`cordis.patch.yml` 明确约定不做「找一个能用的解释器」的启发式猜测，环境不闭合时应显式失败。
- `detached: process.platform !== 'win32'`：POSIX 下让子进程自成进程组，便于 `terminateProcessTree` 用 `process.kill(-pid)` 一次终止整棵树；Windows 下由 `taskkill /T /F` 递归终止。
- 环境变量：`PYTHONIOENCODING: 'utf-8'`、`PYTHONUTF8: '1'`（保证中文路径与 JSON 输出编码稳定）、`CODEWIKI_NO_KEYRING: '1'`（禁用 keyring，避免后台进程卡在凭证交互）。
- `stdio: ['ignore', 'pipe', 'pipe']`：stdout 完整累积为 `stdout`，stderr 只保留最后 8000 字符用于错误诊断。

### 2.2 生命周期与终止流程

```mermaid
flowchart TD
  S["调用 analyzeWorkspace"] --> P["spawn python search_index.py --repo workspace"]
  P --> W["等待 close / error / timeout / abort"]
  W -->|"signal.aborted 或触发 abort"| T1["stop ABORTED: 代码索引分析已取消"]
  W -->|"超过 timeoutMs 默认 5000"| T2["stop INDEX_NOT_READY: 分析超时"]
  W -->|"child error"| T3["finish INDEX_NOT_READY: 无法启动分析器"]
  W -->|"child close code !== 0"| T4["finish INDEX_NOT_READY: 退出码与 stderr"]
  W -->|"child close code === 0"| V["JSON.parse stdout"]
  V -->|"schemaVersion === 1 且 components/calls 为数组"| OK["resolve 结构 JSON"]
  V -->|"解析失败或字段缺失"| T5["finish INDEX_NOT_READY: 分析结果无效"]
  T1 --> K["terminateProcessTree child.pid graceMs 500"]
  T2 --> K
  K -->|"终止成功"| E1["reject 原始错误消息"]
  K -->|"终止失败"| E2["reject 错误消息并附进程终止失败原因"]
```

终止语义由 `settled` 与 `stopMessage` 双重保护：

1. `stop(message)` 一旦设置 `stopMessage`，后续的 `error` / `close` 事件不再重复结算 Promise，避免取消后再抛出二次错误。
2. `finish(error, value)` 负责 `clearTimeout(timer)` 并移除 `signal` 上的 `abort` 监听，确保取消后的资源回收。
3. 当 `signal?.aborted` 在 spawn 之后已为真时立即触发 `onAbort()`，不依赖事件再次派发。
4. 进程树终止复用 [引擎执行客户端与进程生命周期](engine-execution-client-and-process-lifecycle.md) 中的 `terminateProcessTree`，宽限期 500ms。

### 2.3 输出契约与错误码

Python 侧 `lib\engine\python\search_index.py::main` 只读源码、不进入 Wiki 生成管线；成功时向 stdout 输出一行 `ensure_ascii=False` 的紧凑 JSON，异常时打印 `SEARCH_ANALYSIS_FAILED: <exc>` 到 stderr 并返回退出码 1。契约详见 [Python 运行时源码面与检索](fsoft-engine-python-runtime-source-surface-and-search.md)。

`analyzeWorkspace` 对 JSON 做最小结构校验：`value.schemaVersion === 1`、`Array.isArray(value.components)`、`Array.isArray(value.calls)`，缺少任一项即视为结果无效。有效结果形如：

```json
{
  "schemaVersion": 1,
  "components": [
    { "id": "...", "name": "...", "component_type": "...", "relative_path": "a/b.js", "start_line": 1, "end_line": 20, "language": "javascript" }
  ],
  "calls": [
    { "caller": "...", "callee": "...", "call_line": 12, "is_resolved": 1 }
  ],
  "coverage": { "sourceFiles": 0, "unsupportedFiles": 0, "supportedLanguages": [] }
}
```

| 触发条件 | 错误消息前缀 | 说明 |
| --- | --- | --- |
| `signal` 取消 | `ABORTED:` | 调用方主动取消等待 |
| `timeoutMs` 到期（默认 5000） | `INDEX_NOT_READY: FSoft 分析超过 ...ms` | 由 `searchIndexWaitMs` 配置控制 |
| `spawn` 失败 | `INDEX_NOT_READY: 无法启动 FSoft 分析器` | 解释器路径错误或不存在 |
| 退出码非 0 | `INDEX_NOT_READY: FSoft 分析退出码 ...` | 附 stderr 尾部（含 `SEARCH_ANALYSIS_FAILED`） |
| JSON 或字段校验失败 | `INDEX_NOT_READY: FSoft 分析结果无效` | 附解析错误与 stderr |
| 进程树终止失败 | 在原消息后追加 `; 进程终止失败：...` | 提示可能有残留子进程 |

所有 `INDEX_NOT_READY` 错误在 `createSearchTools.structureFor` 中被视为可降级：结构模式（如 `mode: 'symbol' | 'references'`）向上抛出，而 `auto` 标识符查询会记录 `structureError` 并以 `indexStatus: 'degraded'` 返回精确/词法结果。共享的 `index.structurePromise` **不绑定首个调用方的 `signal`**，每个调用方只取消自己的等待（避免跨 agent 取消连坐），并挂接空 `catch` 防止无等待者时出现未处理拒绝。

## 3. `WorkspaceIndex`：SQLite 本地索引

`lib\search\store.js` 提供路径与范围工具函数以及 `WorkspaceIndex` 类。核心常量：

- `SCHEMA_VERSION = 2`：写入 `PRAGMA user_version`；版本不匹配或数据库损坏时触发隔离重建。
- `MAX_FILE_BYTES = 16 * 1024 * 1024`（导出）：单文件索引上限；超限文件仍保留前 16MiB 但标记 `truncated = 1`，精确查询据此回退原生 grep，避免静默漏命中。

### 3.1 路径与范围工具

| 函数 | 行为 |
| --- | --- |
| `normalizeWorkspace(input)` | trim；Windows 下把 MSYS 盘符 `/C/...` 归一为 `C:/...`；再 `path.resolve` |
| `toPosixPath(value)` | 将 `path.sep` 统一替换为 `/`，保证索引路径跨平台一致 |
| `resolveSearchScope(workspace, rawPath, include)` | 校验路径不得越出工作区（否则抛 `PATH_OUTSIDE_WORKSPACE: path 超出当前工作区`）；返回 `{ path, include, grepPath, active }` |
| `matchesScope(relativePath, scope)` | 按目录前缀过滤 `scope.path`；`scope.include` 含 `/` 时对相对路径做 glob 匹配，否则对 `path.basename` 匹配（`path.matchesGlob`） |

### 3.2 缓存目录、数据库与表结构

缓存键为 `sha256((win32 ? root.toLowerCase() : root) + '::' + corpus)`，数据库文件位于 `<cacheRoot>/<key>/index.sqlite`；`cacheRoot` 由 `tools.js` 的 `defaultCacheRoot()` 决定（`DSH_PROFILE_DIR` 或 `~/.dsh/cache/codewiki-search`），同一工作区的 `code` 与 `wiki` 语料各自拥有独立数据库。

```mermaid
flowchart LR
  DB["index.sqlite WAL 模式 user_version = 2"]
  T1["files 表\nid, path UNIQUE, content, content_hash\nsize, mtime_ms, ctime_ms, truncated"]
  T2["files_trigram 虚拟表\nFTS5 tokenize trigram"]
  T3["files_fts 虚拟表\nFTS5 tokenize unicode61"]
  T4["components 表\nid PK, name, component_type, path\nstart_line, end_line, language\n索引 components_name"]
  T5["calls 表\ncaller, callee, call_line, is_resolved\n索引 calls_callee"]
  DB --- T1
  DB --- T2
  DB --- T3
  DB --- T4
  DB --- T5
  T1 -.->|"rowid 关联"| T2
  T1 -.->|"rowid 关联"| T3
```

`openSearchDatabase` 在打开时检查 `PRAGMA user_version`：仅当版本非 0 且不等于 `SCHEMA_VERSION`，或出现 `ERR_SQLITE_ERROR` 时，将数据库文件连同 `-wal`、`-shm` 一并重命名到 `<databasePath>.corrupt-<timestamp>-<uuid8>` 隔离目录，再新建空库重建；不会在损坏库上直接执行 DDL。

### 3.3 文件枚举与读取策略

| 语料 | 枚举函数 | 规则 |
| --- | --- | --- |
| `code` | `walkSources(root)` | 通过 `@vscode/ripgrep` 的 `rgPath` 执行 `rg --no-config --files --null`（Electron 下替换 `.asar` 为 `.asar.unpacked`）；30s 超时、stdout 上限 64MiB、stderr 上限 1MiB；接受退出码 0/1；对每项 `lstat`，跳过 `ENOENT` 与非普通文件；按路径排序。失败错误带 `code = 'SOURCE_ENUMERATION_FAILED'` 并终止进程树 |
| `wiki` | `walkWikiSources(root)` | 收录根目录 `CodeWiki.md`（若存在）与递归遍历 `.codewiki`：跳过符号链接与 `_` 开头条目，只用 `isVisibleWikiPath` 判定可见文章；按路径排序 |

`readSourceFile(filePath)` 使用 `fs.promises.open` 后**再次 `stat`**，以打开后的真实大小为准，避免枚举与读取之间文件增长导致漏掉新增内容与截断标记；按 `min(size, MAX_FILE_BYTES)` 循环读取，若含 NUL 字节（`content.includes(0)`）则视为二进制并返回 `null`；返回 `sha256` 的 `contentHash` 以及 `truncated`、`size`、`mtimeMs`、`ctimeMs`。

### 3.4 增量对账：`reconcile` / `reconcileNow`

```mermaid
flowchart TD
  A["reconcile"] --> B{"已有 reconciling 在途?"}
  B -->|是| Z["复用同一 Promise"]
  B -->|否| C{"watcher active 且 hasReconciled\n且 !dirty 且距上次全量 < 30000ms?"}
  C -->|是| Y["返回 coverage watcher 与文件计数"]
  C -->|否| D["reconcileNow: 记录 startedVersion = changeVersion"]
  D --> E["枚举当前文件集 current"]
  E --> F["查询 DB 中 existing 元数据"]
  F --> G["逐个比对 size mtimeMs ctimeMs\n未变则跳过"]
  G --> H["对变化文件 readSourceFile\n异步 I/O 全部在 BEGIN 前完成"]
  H --> I["BEGIN IMMEDIATE"]
  I --> J["删除消失文件及其两个 FTS 行"]
  I --> K["替换变化文件并同步写入 files_trigram 与 files_fts"]
  J --> L{"有增删改动 changed?"}
  K --> L
  L -->|是| M["structureReady = false\nrevision += 1"]
  L -->|否| N["结构状态不变"]
  M --> O["COMMIT 或失败 ROLLBACK"]
  N --> O
  O --> P["hasReconciled = true\nlastFullReconcile = now\ndirty = changeVersion !== startedVersion"]
```

要点：

- **事务边界**：所有异步 I/O（枚举、`readSourceFile`）都在 `BEGIN IMMEDIATE` 之前完成，防止同一 `DatabaseSync` 连接上的结构写入或查询与事务交错。
- **变更判定**：以 `size`、`mtimeMs`、`ctimeMs` 三元组判断是否跳过读取；只要有文件新增、删除或内容变化，`changed = true`，即令 `structureReady = false` 并递增 `revision`（使旧游标失效，并触发下一次结构查询重新分析）。
- **并发去重**：`this.reconciling` 保证同时只有一次对账；`dirty = this.changeVersion !== startedVersion` 捕获对账期间新到达的 watcher 事件。

### 3.5 结构写入：`replaceStructure`

由 `createSearchTools.structureFor` 在 `analyzeWorkspace` 成功后调用。在 `BEGIN IMMEDIATE` 事务内清空 `calls` 与 `components`，批量插入分析得到的组件与调用关系（`start_line || 0`、`end_line || 0`、`is_resolved ? 1 : 0`），提交后设置 `structureCoverage = analysis.coverage || {}`、`structureReady = true` 并递增 `revision`。失败时 `ROLLBACK`，避免半写入的调用图污染后续排序。

`graphData()` 把 `components` 映射为 `{ id, name, path }`，并筛选 `is_resolved = 1` 且调用两端均存在于组件表中的 `calls`，转换为 `{ callerPath, calleePath }` 交给 [排序与上下文信号](search-indexing-and-ranking-ranking-and-signals.md) 的 `graphPersonalization`。

### 3.6 查询能力矩阵

所有查询方法统一返回含 `path`、`line`、`endLine`、`snippet`（单行最多 500 字符）、`kind`、`score`、`scoreBreakdown`、`contentHash` 的命中对象；`scope?.active` 时 SQL 的 `LIMIT` 放宽为 `-1`，先按 `matchesScope` 在 JS 中过滤再 `slice(0, limit)`，保证范围过滤不会在极限前被截断。

| 方法 | 检索路径 | 打分与 `scoreBreakdown` |
| --- | --- | --- |
| `searchSymbol(name, limit, scope)` | `components JOIN files`，按 `name` 精确匹配，排序 `path, start_line, id` | `score: 2`，`{ exactSymbol: 2 }`，`kind: 'definition'` |
| `searchReferences(name, limit, scope)` | 已解析 `calls` 中 `callee` 属于同名组件；另统计 `is_resolved = 0` 且 `callee` 等于或后缀匹配 `::name` / `.name` 的 `unresolved` 数量 | `score: 2`，`{ resolvedCall: 2 }`，`kind: 'reference'`；返回 `{ unresolved, hits }` |
| `searchExact(query, limit, scope)` | 字符数 `< 3` 时全表按 `path` 扫描；否则 `files_trigram MATCH ftsPhrase(query)`（转义双引号）；再在 JS 中逐行 `includes(query)` | `score: 1`，`{ exact: 1 }`，`kind: 'exact'` |
| `searchLexical(query, limit, scope)` | 含汉字走 `searchCjkLexical`；否则按 `/[\p{L}\p{N}_$]+/gu` 分词，以 `OR` 连接短语查询 `files_fts` 并按 `bm25(files_fts)` 排序 | `score: 1 / (index + 1)`，`{ bm25: row.rank }`，`kind: 'lexical'` |
| `searchCjkLexical(query, limit, scope)` | 汉字串拆成单字与相邻二元组，ASCII 串转小写，去重后做 `LIKE ... ESCAPE '\'` 候选预筛，再在 JS 中按首 `lower.includes(token)` 最佳行打分 | `score = matched / unique.length`，`{ cjkBigram: best.matched }`，按得分降序、路径、行号排序 |

`lineSnippet(path, line, cache)` 从 `files.content` 按 `/\r?\n/` 拆分取第 `line - 1` 行并截断到 500 字符，接受可选 `Map` 作为行缓存以复用同一文件的多次取行。

#### 中文词法预筛的安全性

`searchCjkLexical` 中不是所有 token 都能安全下推到 SQLite：只有 `/^[\u3400-\u9fff]+$/`（纯汉字、无大小写折叠）与 `/^[a-z0-9_$]+$/`（ASCII 小写）构成的 `safeTokens` 能保证 `content LIKE ?` 的结果集是 JS `lower.includes(token)` 的超集；含非 ASCII 拉丁字符的折叠结果（例如 `'İ' → 'i̇'`）SQLite `LIKE` 匹配不到，因此不进入预筛。当 `safeTokens` 为空或 token 总数超过 400 时退化为全表扫描，候选集内仍执行原始 JS 打分，保证命中计数与排序逐位不变。

### 3.7 文件监听与脏标记

```mermaid
flowchart TD
  A["startWatching fs.watch root recursive"] --> B{"watchEventRelevant filename?"}
  B -->|否| X["忽略事件"]
  B -->|是| C["changeVersion += 1\n dirty = true"]
  C --> D{"isEnabled()?"}
  D -->|否| X2["仅标脏 等待后续查询对账"]
  D -->|是| E["清除旧 watchTimer\n300ms 防抖"]
  E --> F["reconcile 后台执行\n异常写入 backgroundError"]
  F --> G["timer.unref 不阻塞进程退出"]
```

`watchEventRelevant(rawFilename)` 的过滤规则：

- `rawFilename` 为 `null` / `undefined` / `''`（目录重命名或系统缓冲溢出）→ 保守返回 `true`，标脏。
- `corpus === 'wiki'`：命中 `CodeWiki.md` 或 `.codewiki` 返回 `true`；不在 `.codewiki/` 下返回 `false`；通过 `isVisibleWikiPath` 返回 `true`；路径段以 `_` 开头返回 `false`；其余无扩展名（目录事件）返回 `true`。
- `corpus === 'code'`：首段为 `.git`、`.codewiki` 或 `node_modules` 时返回 `false`。这样 `.git` 内部对象写入（含编译器 `autoCommit`）、`.codewiki` 状态回写以及依赖安装洪峰都不会把索引标脏，避免每次搜索都触发全仓 `rg --files` 对账。

`startWatching` 在 `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM` / `ERR_METHOD_NOT_IMPLEMENTED` 时把 `watchStatus` 置为 `'metadata-only'` 而不抛错；watcher 运行时报错同样降级为 `'metadata-only'` 并记录 `backgroundError`。`stopWatching` 关闭定时器与 watcher；`close` 额外执行 `PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;` 后关闭数据库。

### 3.8 一致性保障汇总

| 机制 | 作用 |
| --- | --- |
| `revision` | 文件对账或结构替换时递增；`cursorPage` 用它检测分页期间的结果变化并报 `STALE_SEARCH_RESULT` |
| `truncatedFiles()` | 精确/自动模式发现任一截断文件时立即回退原生 grep |
| `coversScope(relativePath)` | 检查索引是否包含目标路径或子目录；未覆盖时精确/自动模式回退原生 grep |
| `structureReady` | 文件对账有改动即失效；`structureFor` 据此重新启动结构分析 |
| `watchStatus` + `dirty` + `lastFullReconcile` | 30 秒内的干净 watcher 状态可跳过全量对账，必要时再完整扫描 |
| `isEnabled()` | 停用状态下 watcher 仍标脏但不起后台对账，查询时再按需对账 |

## 4. 组件协作与端到端数据流

下述时序展示 `createSearchTools` 如何串联本模块与 [查询工具](search-indexing-and-ranking-query-tools.md)、[排序与信号](search-indexing-and-ranking-ranking-and-signals.md)、[引用与游标](search-indexing-and-ranking-refs-and-cursor.md)：

```mermaid
sequenceDiagram
  participant Agent as Agent 调用 codewiki_search
  participant Tools as lib/search/tools.js
  participant Index as WorkspaceIndex
  participant Rg as rg --files
  participant Analyzer as analyzeWorkspace
  participant Py as search_index.py
  participant Rank as rank.js / cursor.js / refs.js

  Agent->>Tools: execute query mode corpus path include
  Tools->>Index: indexFor workspace corpus
  Index->>Tools: startWatching 并等待 5ms 事件窗口
  Tools->>Index: reconcile
  Index->>Rg: 枚举当前源码文件
  Rg-->>Index: NUL 分隔文件列表
  Index->>Index: 增量比对 size mtimeMs ctimeMs 并事务更新 files 与 FTS
  Index-->>Tools: coverage complete 或 watcher
  Note over Tools,Index: exact/auto 先检查 truncatedFiles 与 coversScope 决定是否回退原生 grep
  alt 结构查询或 auto 标识符查询且 structureReady 为 false
    Tools->>Analyzer: analyzeWorkspace workspace python timeoutMs
    Analyzer->>Py: spawn python search_index.py --repo workspace
    Py-->>Analyzer: stdout schemaVersion 1 的 components 与 calls JSON
    Analyzer-->>Tools: 结构 JSON 或 INDEX_NOT_READY
    Tools->>Index: replaceStructure analysis
    Index->>Index: 事务替换 components 与 calls 并 revision += 1
  end
  Tools->>Index: searchExact / searchLexical / searchSymbol / searchReferences
  Index-->>Tools: 原始命中集与 contentHash
  Tools->>Rank: graphData 交给 graphPersonalization 并 personalizeHits
  Tools->>Rank: cursorPage 使用 revision 生成 nextCursor
  Tools->>Rank: encodeSearchRef 使用 contentHash 生成 ref
  Rank-->>Tools: 分页结果与引用
  Tools-->>Agent: hits nextCursor indexStatus coverage timing
```

索引的生命周期由宿主管理：`index.js::installSearchTools` 创建跨 agent 共享的 `indexes` Map；`dispose()` 先 `stopWatching()`、等待在途 `reconciling` 与 `structurePromise`，再按需 `close()` 数据库并清空 Map。

## 5. 依赖、配置与相关文档

- **运行依赖**：`package.json` 声明 `engines.node >= 24.9.0`（需要 `node:sqlite` 的 `DatabaseSync` 与 `path.matchesGlob`），依赖 `@vscode/ripgrep` 提供 `rgPath`；模块类型为 ESM。
- **Python 环境**：`lib\engine\python\search_index.py` 依赖 FSoft 上游 `AnalysisService` 及 `source_surface.py::source_exclude_patterns`，安装方式见 `tools/fsoft-engine/setup-env.sh`；分析器与源代码面说明见 [Python 运行时源码面与检索](fsoft-engine-python-runtime-source-surface-and-search.md)，协议与进程边界见 [Python 运行时协议与进度](fsoft-engine-python-runtime-protocol-and-progress.md)。
- **配置项**：`searchEnabled`、`searchIndexWaitMs`（默认 5000）、`nativeEnginePython` 与环境变量 `DSH_CODEWIKI_PYTHON` 的定义见 `index.js::Config`；bundle 合并与配置覆盖方式见 `cordis.patch.yml` 及 [构建、补丁、清单与环境配置](build-patch-manifest-and-environment-configuration.md)。
- **共享工具**：`isVisibleWikiPath` 的 Wiki 可见性判据见 [Wiki 文章契约](wiki-article-change-set-and-job-state-helpers-article-contract.md)；`terminateProcessTree` 的平台差异见 [引擎执行客户端与进程生命周期](engine-execution-client-and-process-lifecycle.md)。
- **验证工具**：图调用点与扫描规模的离线探针见 [FSoft 引擎图探针与分析器验证](fsoft-engine-graph-probes-and-analyzer-validation.md)。

## 6. 边界与故障语义

| 场景 | 行为 |
| --- | --- |
| 工作区路径越界 | `resolveSearchScope` 抛 `PATH_OUTSIDE_WORKSPACE` |
| `rg --files` 超时 30s、输出超 64MiB 或异常退出 | 终止进程树并抛带 `code = 'SOURCE_ENUMERATION_FAILED'` 的错误 |
| 数据库版本不符或损坏 | 连同 WAL/SHM 隔离到 `.corrupt-*` 后重建空库 |
| 单文件超过 16MiB 或含 NUL 字节 | 前者保留前 16MiB 并标 `truncated = 1`，后者跳过索引；精确查询回退原生 grep |
| Python 分析超时、启动失败、非零退出或 JSON 无效 | 统一包装为 `INDEX_NOT_READY`；结构查询失败、标识符 `auto` 查询降级 |
| 取消等待或取消分析 | `ABORTED: 代码索引分析已取消`；共享分析不因单个 agent 取消而中断其他调用方 |
| 平台不支持递归 `fs.watch` | `watchStatus = 'metadata-only'`，查询时仍通过 `reconcile` 保证新鲜度 |
