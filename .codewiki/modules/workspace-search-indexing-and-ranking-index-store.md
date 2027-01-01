---
title: 工作区索引存储与结构分析器
type: module
source_files:
  - lib/search/analyzer.js
  - lib/search/store.js
tags: []
generated_by: fsoft-native
fsoft_page: Native_workspace_analysis,_search,_and_validation_toolchain/Workspace_search_indexing_and_ranking/Workspace_search_indexing_and_ranking_index_store.md
---
# 工作区索引存储与结构分析器

本模块是 `dsh-codewiki` 运行时检索（`codewiki_search` / `codewiki_read`）的底层数据与计算核心，由两个文件组成：

- `lib/search/store.js`：导出 `WorkspaceIndex` 类以及路径/范围工具函数（`normalizeWorkspace`、`toPosixPath`、`resolveSearchScope`、`matchesScope`、`MAX_FILE_BYTES`），负责把工作区源码（或已编译 Wiki）落地到 SQLite + FTS5 索引，并提供增删改对账、结构数据写入、文件监听与五类检索接口。
- `lib/search/analyzer.js`：导出 `analyzeWorkspace`，通过受管子进程调用 Python 结构分析入口 `lib/engine/python/search_index.py`，把返回的组件/调用图 JSON 交给 `WorkspaceIndex.replaceStructure` 落库。

两者与上层的查询编排、排序融合、分页及引用解析分离：本模块只负责「索引是否新鲜、候选命中是什么」，不负责 RRF 融合、上下文个性化、cursor 签发和 `ref` 编码——这些见 [排序、上下文与分页](workspace-search-indexing-and-ranking-ranking-context-and-pagination.md) 与 [搜索工具与引用](workspace-search-indexing-and-ranking-search-tools-and-refs.md)。整体检索层概览见 [工作区搜索索引与排序](workspace-search-indexing-and-ranking.md)。

## 架构总览

```mermaid
flowchart TB
  subgraph upper["上层编排 lib/search/tools.js"]
    T["createSearchTools / codewiki_search"]
    S["contextSignals / cursorPage / rrfFuse"]
  end
  subgraph store["lib/search/store.js"]
    W["WorkspaceIndex"]
    RG["walkSources / rg --files"]
    WK["walkWikiSources / CodeWiki.md + .codewiki"]
    RD["readSourceFile / sha256 + 截断标记"]
    DB[("index.sqlite<br/>files / files_trigram / files_fts<br/>components / calls")]
    FS["fs.watch recursive"]
  end
  subgraph analyzer["lib/search/analyzer.js"]
    AW["analyzeWorkspace"]
    PT["terminateProcessTree"]
  end
  subgraph py["lib/engine/python"]
    SI["search_index.py --repo"]
    AS["AnalysisService 结构+调用图"]
  end
  subgraph cfg["配置与公共依赖"]
    CW["lib/compiled-wiki.js<br/>isVisibleWikiPath"]
    PKG["@vscode/ripgrep"]
  end

  T -->|"indexFor / reconcile"| W
  T -->|"structureFor"| AW
  T -->|"searchSymbol / searchExact / searchLexical"| W
  W --> RG
  W --> WK
  RG -->|"--no-config --files --null"| PKG
  RG --> RD
  WK --> RD
  RD -->|"BEGIN IMMEDIATE 写入"| DB
  W --> FS
  W -->|"replaceStructure"| DB
  AW -->|"spawn python"| SI
  SI --> AS
  SI -->|"stdout JSON schemaVersion=1"| AW
  AW -->|"超时/取消"| PT
  WK --> CW
  FS --> CW
```

## 工作区与缓存布局

`WorkspaceIndex` 的构造函数签名为 `new WorkspaceIndex(root, cacheRoot, corpus = 'code', options = {})`：

- `normalizeWorkspace(input)`：先 `trim`，在 `win32` 上把 Git-Bash/MSYS 盘符路径 `/e/foo` 归一化为 `E:/foo`，再执行 `path.resolve`；上层 `defaultWorkspaceOf` 与 `refs.js` 均复用该函数，保证同一路径在不同模块里得到相同 key。
- `toPosixPath(value)`：把 `path.sep` 统一替换为 `/`，作为 SQLite 中的规范相对路径。
- `corpus` 取 `code` 或 `wiki`：由 `createSearchTools` 按 `${corpus}\0${workspace}` 维护独立索引实例；当工作区存在已编译 CodeWiki 时默认 `both`，此时代码库与 Wiki 各持一个 `WorkspaceIndex`。
- 缓存目录：`sha256((win32 ? root.toLowerCase() : root) + '::' + corpus)` 作为子目录名，落在 `cacheRoot`（默认 `<DSH_PROFILE_DIR 或 ~/.dsh>/cache/codewiki-search`）下，库文件为 `index.sqlite`。大小写折叠使 Windows 上不同盘符写法的同一仓库共享索引。
- `options.isEnabled`：默认 `() => true`，上层传入 `() => configValue('searchEnabled') !== false` 作为后台 watcher 自动对账的开关；`searchEnabled` 定义在 `index.js` 的 `Config` 中，配置覆盖方式见 [构建、打包与配置](build-packaging-and-configuration.md)。

### SQLite 表结构与版本

`SCHEMA_VERSION = 2`，每次构造都会执行建表 DDL（`CREATE TABLE IF NOT EXISTS`）：

| 对象 | 类型 | 字段 / 用途 |
| --- | --- | --- |
| `files` | 普通表 | `id`、`path UNIQUE`、`content`、`content_hash`（sha256）、`size`、`mtime_ms`、`ctime_ms`、`truncated`；源码正文的唯一存储 |
| `files_trigram` | FTS5 虚表 | `tokenize='trigram'`，`rowid` 与 `files.id` 对齐；用于 `searchExact` 的短语预筛（≥3 字符） |
| `files_fts` | FTS5 虚表 | `tokenize='unicode61'`，`rowid` 与 `files.id` 对齐；用于非中文 `searchLexical` 的 BM25 检索 |
| `components` | 普通表 | `id PRIMARY KEY`、`name`、`component_type`、`path`、`start_line`、`end_line`、`language`；附 `components_name` 索引 |
| `calls` | 普通表 | `caller`、`callee`、`call_line`、`is_resolved`；附 `calls_callee` 索引 |

打开数据库时执行 `PRAGMA journal_mode = WAL` 与 `PRAGMA user_version = 2`。若 `PRAGMA user_version` 非 0 且不等于 `SCHEMA_VERSION`，或打开时抛 `ERR_SQLITE_ERROR`，则由 `openSearchDatabase` 把 `index.sqlite` 以及 `-wal`/`-shm` 一并重命名为 `index.sqlite.corrupt-<时间戳>-<随机8位>` 隔离，再新建干净库；因此 schema 破坏不会导致检索崩溃，只会重新建索引。

`close()` 先 `stopWatching()`，再 `PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;` 后关闭连接，避免缓存目录残留 WAL 文件。

## 文件枚举与读取

### 源码语料：`walkSources(root)`

使用 `@vscode/ripgrep` 提供的 `rg` 可执行文件（Electron 打包环境下把 `.asar` 替换为 `.asar.unpacked`），执行 `rg --no-config --files --null`，以 NUL 分隔输出文件列表：

- 30 秒超时或 stdout 超过 `MAX_STDOUT_BYTES = 64 MiB` 时调用 `terminateProcessTree(child.pid, { graceMs: 500 })` 终止整棵进程树，并抛出带 `code = 'SOURCE_ENUMERATION_FAILED'` 的错误。
- stderr 只保留最后 `1 MiB`；退出码只接受 `0` 或 `1`（`1` 表示无匹配），其它退出码失败。
- 逐条 `lstat` 过滤符号链接与非普通文件，结果按 POSIX 相对路径 `localeCompare` 排序。

### Wiki 语料：`walkWikiSources(root)`

枚举 `CodeWiki.md`（若存在）与 `.codewiki/` 下所有可见 Markdown：跳过符号链接与 `_` 前缀目录/文件，且用 `lib/compiled-wiki.js` 的 `isVisibleWikiPath` 过滤（仅 `CodeWiki.md` 或 `.codewiki/**/*.md` 且各段无 `_` 前缀）。与 `walkSources` 不同，它不依赖 `rg`，直接递归 `readdir`。

### 单文件读取：`readSourceFile(filePath)`

- 以 `open` 后的真实 `stat().size` 为准计算 `cap = Math.min(size, MAX_FILE_BYTES)`（`MAX_FILE_BYTES = 16 * 1024 * 1024`），避免枚举与读取之间文件增长导致漏读；循环 `handle.read` 直到读满或 EOF。
- 内容包含 NUL 字节（`0`）时判定为二进制文件，返回 `null`，不入库。
- 返回 UTF-8 文本、整段内容的 `sha256` 十六进制 `contentHash`、`truncated`（`size > cap || read < cap ? 1 : 0`）、`size`、`mtimeMs`、`ctimeMs`。

**截断的意义**：超过 16 MiB 的文件仍保留前 16 MiB 供模糊检索，但会标记 `truncated = 1`。上层 `createSearchTools` 在 `exact`/`auto` 模式下通过 `index.truncatedFiles() > 0` 检测到截断后，立即回退原生 grep，保证精确查询不静默漏命中。对应的 `refs.js` 也使用同一个 16 MiB 常量计算 `prefixHash` 与 `fullHash`，并校验 `refForCurrentFile` 的 `expectedHash`。

## 索引对账流程（Reconcile）

`reconcile()` 是并发安全的入口：`this.reconciling` 保存进行中的 Promise，重复调用直接复用。若 `watchStatus === 'active' && hasReconciled && !dirty && Date.now() - lastFullReconcile < 30000`，直接返回 `{ files: <rows>, coverage: 'watcher' }`，跳过全仓枚举；否则调用 `reconcileNow()`。

```mermaid
flowchart TD
  A["reconcile()"] --> B{"reconciling 已有?"}
  B -->|是| Z["复用进行中的 Promise"]
  B -->|否| C{"watcher 活跃 且未 dirty<br/>且距上次全量 < 30s?"}
  C -->|是| Y["返回 coverage: watcher"]
  C -->|否| D["reconcileNow(): startedVersion = changeVersion"]
  D --> E["walkSources 或 walkWikiSources"]
  E --> F["查询 files 表构建 existing Map / seen Set"]
  F --> G["对 size/mtime/ctime 变化的文件异步 readSourceFile"]
  G -->|"ENOENT 跳过"| H["prepared Map 就绪"]
  G -->|"其它错误"| ERR["向上抛出"]
  H --> I["BEGIN IMMEDIATE"]
  I --> J["删除已消失文件在 files / files_trigram / files_fts 的记录"]
  J --> K["对每个 prepared：先删旧 id 三张表记录，再插入新行与两个 FTS 行"]
  K --> L["COMMIT 或 ROLLBACK"]
  L --> M{"changed?"}
  M -->|是| N["structureReady = false<br/>revision += 1"]
  M -->|否| O["保持 structureReady"]
  N --> P
  O --> P["hasReconciled = true<br/>lastFullReconcile = now<br/>dirty = changeVersion !== startedVersion"]
  P --> Q["返回 files: current.length, coverage: complete"]
```

关键不变量：**所有异步 I/O 都在 `BEGIN IMMEDIATE` 之前完成**。枚举与读取阶段先构造 `prepared` Map，事务内只做同步 SQLite 语句，从而避免同连接上的结构写入或查询与事务交错（否则 `DatabaseSync` 会出现事务嵌套/交错错误）。

删除与更新时都按 `rowid = id` 同步清理 `files_trigram` 与 `files_fts`，防止 FTS 虚表残留旧行导致幽灵命中。`changed` 只在有新增/删除/内容变更时置真；一旦为真，`structureReady = false` 且 `revision += 1`，上层据此重新触发结构分析，同时 `cursorPage` 会因 `revision` 变化拒绝旧分页游标（`STALE_SEARCH_RESULT`）。

## 结构分析器：`analyzeWorkspace`

`lib/search/analyzer.js` 把 Python 结构分析封装为一条带超时、可取消、协议受校验的子进程调用。

```mermaid
sequenceDiagram
  participant T as "createSearchTools.structureFor"
  participant A as "analyzeWorkspace"
  participant C as "spawn python search_index.py --repo workspace"
  participant P as "terminateProcessTree"
  participant I as "WorkspaceIndex"

  T->>A: analyzeWorkspace({ workspace, python, signal, timeoutMs=5000 })
  A->>C: spawn(command, [DEFAULT_ENTRY, '--repo', workspace])
  Note over A,C: cwd=workspace, detached=非win32, windowsHide=true, PYTHONIOENCODING=utf-8, PYTHONUTF8=1, CODEWIKI_NO_KEYRING=1
  alt 正常完成
    C-->>A: stdout JSON + close(0)
    A->>A: 校验 schemaVersion===1 / components / calls 为数组
    A-->>T: analysis 对象
    T->>I: replaceStructure(analysis)
  else 超时或 signal abort
    A->>P: terminateProcessTree(child.pid, { graceMs: 500 })
    P-->>A: 进程树已终止
    A-->>T: reject Error('INDEX_NOT_READY' 或 'ABORTED')
  else 启动失败 / 非零退出 / JSON 无效
    C-->>A: error 或 close(code != 0)
    A-->>T: reject Error('INDEX_NOT_READY: ...')
  end
```

- 解释器优先级：`python` 参数 → 环境变量 `DSH_CODEWIKI_PYTHON` → `'python'`；这对应 `index.js` 中 `nativeEnginePython` 留空时的回落链，配置注释见 `cordis.patch.yml`。
- 入口路径 `DEFAULT_ENTRY = <pluginRoot>/lib/engine/python/search_index.py`，由 `import.meta.url` 相对定位。
- `stderr` 只保留末尾 8000 字符，用于拼入失败消息；`stdout` 全量收集后 `JSON.parse`。
- 协议校验：`value.schemaVersion === 1 && Array.isArray(value.components) && Array.isArray(value.calls)`，否则报 `INDEX_NOT_READY: FSoft 分析结果无效`。
- 超时默认 `timeoutMs = 5000`，上层 `structureFor` 传入 `searchIndexWaitMs`（`index.js` 默认 5000）。超时消息为 `INDEX_NOT_READY: FSoft 分析超过 <timeoutMs>ms，请稍后重试`；取消消息为 `ABORTED: 代码索引分析已取消`。
- `stop()` 只执行一次（`settled` / `stopMessage` 双重守卫），先经 `terminateProcessTree` 杀掉整棵进程树（Python 分析器自身可能派生子进程），再 `finish(error)`；若终止失败则把原因附在错误消息中。
- 细节见 [Python 引擎运行时与分析器](python-engine-runtime-and-analyzers.md) 与 [源码面与检索分析入口](python-engine-runtime-and-analyzers-source-surface-and-search.md)；`search_index.py` 输出的 `coverage` 字段（源文件或不支持语言统计）会由 `replaceStructure` 保存到 `structureCoverage`。

### `replaceStructure(analysis)`

在单条 `BEGIN IMMEDIATE` 事务中先 `DELETE FROM calls`、`DELETE FROM components`，再把 `analysis.components` 逐条写入 `components`（`relative_path` 落 `path`，`start_line`/`end_line` 缺省 0），把 `analysis.calls` 逐条写入 `calls`（`is_resolved` 归一化为 0/1）。事务提交后设置 `structureCoverage = analysis.coverage || {}`、`structureReady = true`、`revision += 1`。

上层 `structureFor` 用 `index.structurePromise` 在多个并发 agent 之间共享同一次分析，且不把首个调用方的 `signal` 绑定到共享 Promise 上，避免跨 agent 取消连坐；`structureReady` 为 `true` 时直接复用，直到文件内容对账导致 `structureReady = false`。

## 查询接口

`WorkspaceIndex` 提供以下方法，所有命中统一携带 `path`、`line`、`endLine`、`snippet`（截断到 500 字符）、`kind`、`score`、`scoreBreakdown`、`contentHash`。范围过滤统一使用 `matchesScope(relativePath, scope)`：`scope.path` 限制为同路径或前缀目录，`scope.include` 用 `path.matchesGlob`（含 `/` 时匹配完整相对路径，否则只匹配 `path.basename`）。当 `scope.active` 为真时，SQL 取 `-1` 行（不限）再在 JS 侧过滤并 `slice(0, limit)`，防止 SQL 提前 LIMIT 后过滤不足。

| 方法 | 说明 | 命中类型与基础分 |
| --- | --- | --- |
| `searchSymbol(name, limit, scope)` | `components.name` 精确匹配，JOIN `files` 取 `content_hash`，按 `path, start_line, id` 排序；`lineSnippet` 取起始行 | `definition`，`score = 2`，`scoreBreakdown.exactSymbol = 2` |
| `searchReferences(name, limit, scope)` | 找 `name` 对应的组件 id，JOIN `calls`（`is_resolved = 1`）与调用方组件；同时统计未解析调用中 `callee` 等于 `name` 或以 `::name`/`.name` 结尾的数量作为 `unresolved`，返回 `{ unresolved, hits }` | `reference`，`score = 2`，`scoreBreakdown.resolvedCall = 2` |
| `searchExact(query, limit, scope)` | `< 3` 字符时全表按 `path` 扫描；否则 `files_trigram MATCH ftsPhrase(query)`（双引号转义）预筛，再逐行 `includes(query)` 精排 | `exact`，`score = 1`，`scoreBreakdown.exact = 1` |
| `searchLexical(query, limit, scope)` | 含汉字委托 `searchCjkLexical`；其余按 `[\p{L}\p{N}_$]+` 分词，以 `OR` 拼成 `files_fts MATCH`，按 `bm25(files_fts)` 排序，再定位首个包含任一 token 的行 | `lexical`，`score = 1/(index+1)`，`scoreBreakdown.bm25` |
| `searchCjkLexical(query, limit, scope)` | 汉字取单字与二元组、ASCII 取小写 token；用 `content LIKE ? ESCAPE '\'` 的 `OR` 子句预筛候选文件（仅纯汉字 `[\u3400-\u9fff]+` 或 `[a-z0-9_$]+` 这类安全 token，且 token 数 ≤ 400），否则全表扫；逐行按 `matched / unique.length` 打分并排序截断 | `lexical`，`scoreBreakdown.cjkBigram = matched` |
| `graphData()` | 返回 `{ components, calls }`，其中 `calls` 仅保留 `is_resolved = 1` 且 caller/callee 均存在于 `components` 的边，并映射为 `callerPath`/`calleePath`；供上层 `graphPersonalization` 使用 | 图数据，非命中 |
| `lineSnippet(path, line, cache)` | 从 `files.content` 拆行取第 `line` 行前 500 字符，支持按路径的 `Map` 行缓存 | 辅助 |
| `truncatedFiles()` / `coversScope(relativePath)` | 统计 `truncated = 1` 的文件数；判断指定路径或前缀在 `files` 表中是否有记录 | 新鲜度/回退判定 |

`ftsPhrase(query)` 将内部 `"` 转义为 `""` 后加双引号，避免 FTS5 短语语法注入。中文预筛保留 `LIKE` 与 JS `lower.includes(token)` 的等价性：含非 ASCII 拉丁字符的小写折叠结果（如 `İ`→`i̇`）SQLite `LIKE` 无法匹配，故不进入预筛集合，宁可退化为全表扫也不改变命中计数与排序。

`resolveSearchScope(workspace, rawPath, include)` 还会做越界检查：`path.resolve(root, rawPath)` 不在 `root` 内时抛 `PATH_OUTSIDE_WORKSPACE: path 超出当前工作区`，这是搜索与引用读取共用的安全边界。

## 文件监听与新鲜度

`startWatching()` 使用 `fs.watch(this.root, { recursive: true }, ...)`：

- 事件先经 `watchEventRelevant(rawFilename)` 过滤：`filename` 为空（目录重命名或系统缓冲溢出）时保守标脏；`wiki` 语料只关心 `CodeWiki.md`、`.codewiki` 及 `.codewiki/` 下可见 Markdown（忽略 `_` 前缀段与目录事件）；`code` 语料忽略 `.git`、`.codewiki`、`node_modules` 第一层路径（`.git` 内部对象写入与 `autoCommit` 回写、`.codewiki` 状态回写、依赖安装洪峰都不应触发全仓 `rg --files` 对账）。
- 相关事件使 `changeVersion += 1`、`dirty = true`；若 `isEnabled()` 为真，防抖 300ms 后调用 `reconcile()`，后台错误记入 `backgroundError`（timer 调用 `unref()`）。
- watcher 报错时降级为 `watchStatus = 'metadata-only'`；平台不支持递归监听（`ERR_FEATURE_UNAVAILABLE_ON_PLATFORM` / `ERR_METHOD_NOT_IMPLEMENTED`）时同样进入 `metadata-only`，此时 `reconcile` 不再走 30 秒 watcher 快速路径，每次查询都完整对账。
- `reconcileNow()` 结尾的 `dirty = this.changeVersion !== startedVersion` 处理事务执行期间又到达的新事件：若期间有新改动，仍保持 `dirty`，下一次查询继续对账。

上层 `indexFor` 在 `watchStatus === 'active'` 时额外等待 5ms 给事件投递窗口，随后 `await index.reconcile()`；`dispose()` 会先 `stopWatching()`、等待 `reconciling` 与 `structurePromise` 收尾，再按 `closeIndexes` 决定是否 `close()`（见 [搜索工具与引用](workspace-search-indexing-and-ranking-search-tools-and-refs.md)）。

## 依赖与系统位置

- **上游编排**：`lib/search/tools.js` 调用 `WorkspaceIndex` 完成 `reconcile`、`truncatedFiles`、`coversScope`、`searchSymbol`、`searchReferences`、`searchExact`、`searchLexical`、`graphData`、`replaceStructure`、`startWatching`/`stopWatching`/`close`；结构分析超时/失败时，`exact`/`auto` 回退原生 grep（`indexStatus: 'building'` 或 `'fallback'`），结构模式明确报 `INDEX_NOT_READY`。
- **同层协作**：`graphData()` 的输出交给 `lib/search/rank.js` 的 `graphPersonalization`；`revision` 交给 `lib/search/cursor.js` 的 `cursorPage` 作为游标新鲜度令牌；`contentHash` 交给 `lib/search/refs.js` 的 `refForCurrentFile` 生成并校验 `codewiki_read` 的引用。
- **公共依赖**：`lib/engine/process-tree.js::terminateProcessTree` 负责超时/取消时终止 Python 进程树；`lib/compiled-wiki.js::isVisibleWikiPath` 决定 Wiki 语料可见性；`@vscode/ripgrep` 提供文件枚举器（见 [构建、打包与配置](build-packaging-and-configuration.md) 中的 `package.json`）。
- **Python 侧**：`lib/engine/python/search_index.py` 的 `main()` 调用 `AnalysisService._analyze_structure` 与 `_analyze_call_graph`，输出 `schemaVersion: 1` 的 `components`/`calls`/`coverage` JSON；异常统一转为 `SEARCH_ANALYSIS_FAILED` 与退出码 1。详见 [源码面与检索分析入口](python-engine-runtime-and-analyzers-source-surface-and-search.md)。
- **独立边界**：本模块只读源码与 Wiki 产物，与 Wiki 生成流水线（`lib/engine/*`）无写耦合；配置开关与默认等待预算见 `index.js` 的 `Config` 中 `searchEnabled`、`searchIndexWaitMs`、`nativeEnginePython`，以及 `cordis.patch.yml` 的 `codewiki` 配置项。
