---
title: 工作区搜索索引与分析存储（Workspace_Search_and_Indexing_index_store）
type: module
source_files:
  - lib/search/analyzer.js
  - lib/search/store.js
tags: []
generated_by: fsoft-native
fsoft_page: User-Facing_Extension_and_Workspace_Intelligence_Layer/Workspace_Search_and_Indexing/Workspace_Search_and_Indexing_index_store.md
---
# 工作区搜索索引与分析存储（Workspace_Search_and_Indexing_index_store）

## 1. 模块定位

本模块是 `dsh-codewiki` 插件「工作区搜索与索引」体系的底层存储与分析层，由两个核心文件组成：

| 文件 | 核心导出 | 职责 |
| --- | --- | --- |
| `lib\search\store.js` | `WorkspaceIndex`、`MAX_FILE_BYTES`、`normalizeWorkspace`、`toPosixPath`、`resolveSearchScope`、`matchesScope` | 基于 `node:sqlite` 的本地持久索引：文件原文、FTS5 全文索引、组件与调用图；增量对账、文件监听与多模式检索。 |
| `lib\search\analyzer.js` | `analyzeWorkspace` | 通过子进程调用 FSoft Python 结构分析器，产出 `schemaVersion: 1` 的组件/调用 JSON，供 `WorkspaceIndex.replaceStructure` 落库。 |

模块本身不直接注册工具，而是由 [Workspace_Search_and_Indexing_search_tools.md](workspace-search-and-indexing-search-tools.md) 中的 `createSearchTools` 实例化并驱动：上层负责参数校验、模式选择、RRF 融合、个性化排序、游标分页与 `ref` 生成；本模块负责「索引是否新鲜、数据是否齐全、如何快速查到命中」。排序、游标、引用编码等细节参见 [Workspace_Search_and_Indexing_ranking_and_refs.md](workspace-search-and-indexing-ranking-and-refs.md)。

## 2. 架构与依赖

```mermaid
flowchart TB
  subgraph Ext["扩展编排层"]
    APPLY["index.js::installSearchTools / apply"]
  end
  subgraph Tools["搜索工具层（见 search_tools 页面）"]
    CST["createSearchTools<br/>indexFor / structureFor / respond"]
    NATIVE["nativeSearch<br/>原始 grep 回退"]
  end
  subgraph Store["本模块：索引与分析存储"]
    WI["WorkspaceIndex<br/>lib/search/store.js"]
    AW["analyzeWorkspace<br/>lib/search/analyzer.js"]
    HELP["normalizeWorkspace / toPosixPath<br/>resolveSearchScope / matchesScope"]
  end
  subgraph Deps["运行时依赖"]
    RG["@vscode/ripgrep<br/>rg --files --null"]
    SQLITE["node:sqlite DatabaseSync<br/>WAL + FTS5"]
    FS["node:fs<br/>fs.watch / open / stat"]
    PT["terminateProcessTree<br/>lib/engine/process-tree.js"]
    VIS["isVisibleWikiPath<br/>lib/compiled-wiki.js"]
    PY["lib/engine/python/search_index.py<br/>FSoft AnalysisService"]
  end
  APPLY --> CST
  CST --> WI
  CST --> AW
  CST --> NATIVE
  CST --> HELP
  WI --> RG
  WI --> SQLITE
  WI --> FS
  WI --> VIS
  WI --> PT
  AW --> PT
  AW -->|spawn python --repo| PY
  PY -->|JSON on stdout| AW
  AW -->|replaceStructure| WI
```

关键外部依赖与系统位置：

- **插件运行时**：`package.json` 声明 `"type": "module"`、`"engines": { "node": ">=24.9.0", "dsh": ">=0.2.0-rc.0 <0.5.0-0" }`，依赖 `@vscode/ripgrep ^1.18.0`。`node:sqlite`（`DatabaseSync`）与 `path.matchesGlob` 依赖较新的 Node 版本；`node:sqlite` 提供 `files_trigram`/`files_fts` 所需的 FTS5。打包清单包含 `lib` 目录与 Python 入口所在源码树，安装与配置方式见 [Build,_Packaging,_and_Configuration.md](build-packaging-and-configuration.md) 与 `cordis.patch.yml`。
- **进程树终止**：`lib\engine\process-tree.js::terminateProcessTree` 在 POSIX 上先 `SIGTERM -pid` 再 `SIGKILL`，在 Windows 上执行 `taskkill /T /F /PID`，用于超时或取消时清理 Python 分析器与 `rg` 子进程；详见 [Native_Runtime_Lifecycle_and_Snapshot_State.md](native-runtime-lifecycle-and-snapshot-state.md)。
- **Wiki 可见性**：`lib\compiled-wiki.js::isVisibleWikiPath` 判定 `.codewiki/` 下哪些 Markdown 是可见产物（排除 `_` 前缀目录），被 `walkWikiSources` 和 `watchEventRelevant` 共用；详见 [Article_and_Wiki_Document_Pipeline.md](article-and-wiki-document-pipeline.md)。
- **Python 分析后端**：`lib\engine\python\search_index.py` 中的 `analyze()` 调用 FSoft `AnalysisService._analyze_structure` 与 `_analyze_call_graph`，使用 `source_exclude_patterns(repo)` 与 gitignore 过滤非源码，输出 `schemaVersion`、`components`、`calls`、`coverage`；`main()` 捕获异常并输出到 stderr、返回退出码 1。Python 环境构造见 [FSoft_Engine_Python_Runtime.md](fsoft-engine-python-runtime.md) 及 `tools/fsoft-engine/setup-env.sh`（`nativeEnginePython` 留空时回落到 `DSH_CODEWIKI_PYTHON` 或 `python`）。

## 3. 存储模型与缓存布局

### 3.1 缓存目录与数据库生命周期

`WorkspaceIndex` 构造参数：`constructor(root, cacheRoot, corpus = 'code', options = {})`，其中 `options.isEnabled` 默认为 `() => true`（上层传入 `searchEnabled !== false` 的门控）。

- `this.root = normalizeWorkspace(root)`；`corpus` 为 `'code'` 或 `'wiki'`（上层对 `'both'` 语料会同时维护两个独立实例）。
- 缓存键：`sha256((win32 ? root.toLowerCase() : root) + '::' + corpus)`，数据库位于 `<cacheRoot>/<key>/index.sqlite`。Windows 上大小写不敏感，故路径先转小写再哈希。
- `openSearchDatabase` 检查 `PRAGMA user_version`：为 `0` 或等于 `SCHEMA_VERSION = 2` 时直接使用；版本不匹配或打开抛 `ERR_SQLITE_ERROR` 时，将 `index.sqlite` 及其 `-wal`、`-shm` 重命名隔离为 `index.sqlite.corrupt-<timestamp>-<uuid前8位>` 并重建新库，避免损坏文件阻塞搜索。
- 初始化执行 `PRAGMA journal_mode = WAL; PRAGMA user_version = 2;` 并建表。`close()` 执行 `PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;` 后关闭，保证释放时落盘。

### 3.2 SQLite Schema

| 对象 | 列 / 索引 | 用途 |
| --- | --- | --- |
| `files` | `id`、`path UNIQUE`、`content`、`content_hash`、`size`、`mtime_ms`、`ctime_ms`、`truncated` | 文件原文与元数据；`content_hash` 用于生成陈旧性可校验的搜索 `ref`。 |
| `files_trigram` | FTS5 虚拟表，`tokenize='trigram'`，`content` | 3 字符及以上精确子串查询（`searchExact`），支持中文/符号片段匹配。 |
| `files_fts` | FTS5 虚拟表，`tokenize='unicode61'`，`content` | 非汉字词法检索（`searchLexical`），以 `bm25(files_fts)` 排序。 |
| `components` | `id PRIMARY KEY`、`name`、`component_type`、`path`、`start_line`、`end_line`、`language`；索引 `components_name` | FSoft 结构分析得到的函数/组件定义。 |
| `calls` | `caller`、`callee`、`call_line`、`is_resolved`；索引 `calls_callee` | 调用关系；`is_resolved` 区分可解析调用与未解析调用。 |

两张 FTS 表以 `rowid = files.id` 对齐，更新/删除文件时必须同步删除对应 `rowid` 的 FTS 行，否则会出现陈旧命中。

### 3.3 实例状态字段

`reconciling`（进行中的对账 Promise，用于去重）、`structureReady`/`structurePromise`/`structureCoverage`（结构分析状态，分析 Promise 由上层共享）、`revision`（索引变更版本号，参与游标与个性化缓存签名）、`dirty`（watcher 标脏）、`hasReconciled`、`changeVersion`、`lastFullReconcile`、`watcher`/`watchTimer`/`watchStatus`（`'active'` 或 `'metadata-only'`）、`backgroundError`。

## 4. 路径规范化与范围约束

模块导出四个纯函数，供上层 `createSearchTools` 与 `nativeSearch` 复用：

- `normalizeWorkspace(input)`：`trim` 后 `path.resolve`；在非 win32 遇到 `/C/...` 风格路径时（如 MSYS/Git Bash），转换为 `C:/...` 再解析。
- `toPosixPath(value)`：将 `path.sep` 统一替换为 `/`，保证索引路径、scope 与 `ref` 跨平台一致。
- `resolveSearchScope(workspace, rawPath, include)`：解析 `rawPath` 为绝对路径，若不等于 root 且不以 `root + path.sep` 开头，抛出 `PATH_OUTSIDE_WORKSPACE: path 超出当前工作区`；返回 `{ path: relativePosix, include, grepPath, active: Boolean(relative || include) }`。
- `matchesScope(relativePath, scope)`：`scope` 为空直接通过；`scope.path` 要求路径等于该前缀或位于其下；`scope.include` 通过 `path.matchesGlob` 匹配，含 `/` 时匹配相对路径，不含 `/` 时匹配 `path.basename(relativePath)`。

当 `scope.active` 为真时，SQL 查询先取 `-1`（不限条数）的候选，再在 JS 中按 `matchesScope` 过滤并切片到 `limit`，从而避免「扫描前 N 行全在范围外」导致的漏命中。

## 5. 文件枚举与读取

### 5.1 code 语料：`walkSources(root)`

1. 解析 ripgrep 可执行文件：Electron 环境下把 `.asar` 替换为 `.asar.unpacked` 以适配打包。
2. 启动 `rg --no-config --files --null`，`cwd: root`、`windowsHide: true`、`stdio: ['ignore', 'pipe', 'pipe']`。
3. 超时 30000ms（`timer.unref()`）、stdout 上限 64 MiB、stderr 保留末尾 1 MiB；任一触发即调用 `terminateProcessTree(child.pid, { graceMs: 500 })`，并抛出带 `code = 'SOURCE_ENUMERATION_FAILED'` 的错误。
4. 退出码允许 `0` 或 `1`（`1` 表示无匹配文件），其余视为枚举失败。
5. 按 `\0` 拆分 stdout，逐项 `fs.promises.lstat`（`ENOENT` 跳过，非普通文件跳过），收集 `{ absolute, path: toPosixPath(relative), size, mtimeMs, ctimeMs }`，最后按 `path.localeCompare` 排序。

### 5.2 wiki 语料：`walkWikiSources(root)`

- 收录 `CodeWiki.md`（若存在）以及 `.codewiki/` 目录下的可见 Markdown。
- 递归遍历时跳过符号链接和以 `_` 开头的目录项，并调用 `isVisibleWikiPath(relativePosix)` 过滤；结果同样按路径排序。

### 5.3 单文件读取：`readSourceFile(filePath)`

- 以 `fs.promises.open(..., 'r')` 打开后**再次 `stat()`** 获取真实大小（注释指出枚举与读取之间文件可能增长，旧的 `size` 会漏掉截断标记与新增内容）。
- 单文件上限 `MAX_FILE_BYTES = 16 * 1024 * 1024`（16 MiB），仅读取 `min(size, MAX_FILE_BYTES)` 字节；循环 `handle.read` 直到读满或 EOF。
- 内容含 NUL 字节（`content.includes(0)`）判定为二进制，返回 `null`（跳过索引，不抛错）。
- 返回 `{ content: utf8 文本, contentHash: sha256(原始字节), truncated: size > cap || read < cap ? 1 : 0, size, mtimeMs, ctimeMs }`。截断文件仍保留前 16 MiB 且显式标记 `truncated`，使上层对 `exact`/`auto` 查询回退原生 grep，杜绝静默漏命中。

## 6. 增量对账流程（`reconcile` / `reconcileNow`）

```mermaid
flowchart TD
  A["reconcile()"] --> B{"已有 reconciling?"}
  B -->|是| Z["复用同一 Promise"]
  B -->|否| C{"watchStatus 为 active<br/>hasReconciled 且 !dirty<br/>且距上次全量不超过 30000ms?"}
  C -->|是| Y["返回 coverage 为 watcher<br/>files 取 COUNT(*)"]
  C -->|否| D["reconcileNow()<br/>记 startedVersion 为 changeVersion"]
  D --> E["枚举当前文件: walkSources 或 walkWikiSources"]
  E --> F["读取 files 表既有 size/mtime_ms/ctime_ms"]
  F --> G["逐文件比较元数据<br/>仅对新增/变更文件 await readSourceFile<br/>全部异步 I/O 在 BEGIN 前完成"]
  G --> H["BEGIN IMMEDIATE"]
  H --> I["删除消失文件的 files_trigram / files_fts / files 行"]
  I --> J["删除变更文件旧行并插入新行<br/>FTS rowid = files.lastInsertRowid"]
  J --> K{"异常?"}
  K -->|是| R["ROLLBACK 并抛出"]
  K -->|否| L["COMMIT"]
  L --> M{"changed?"}
  M -->|是| N["structureReady = false<br/>revision += 1"]
  M -->|否| O["保持 structureReady"]
  N --> P["hasReconciled = true<br/>lastFullReconcile = now<br/>dirty = changeVersion != startedVersion"]
  O --> P
  P --> Q["返回 files: current.length, coverage: complete"]
```

要点：

- **快速路径**：watcher 处于 `active`、已完成过首次对账、未标脏且 30 秒内做过全量对账时，`reconcile()` 直接返回 `{ files, coverage: 'watcher' }`，避免每次搜索都跑全仓 `rg --files`。
- **事务隔离**：所有异步 I/O（枚举与读文件）在 `BEGIN IMMEDIATE` 之前完成，避免同连接上的结构写入或查询与事务交错。
- **变更判定**：文件元数据 `(size, mtimeMs, ctimeMs)` 完全一致时跳过读取；新增、删除或任一元数据变化视作变更。若读取期间文件被删除（`ENOENT`），`source` 为 `null`，旧行仍会被删除。
- **一致性窗口**：`dirty = this.changeVersion !== startedVersion` 捕获对账执行期间到达的 watcher 事件；下一次 `reconcile` 会再次完整对账。
- **结构失效**：源码内容变化后 `structureReady = false` 且 `revision += 1`，促使上层的 `structureFor` 重新触发 Python 结构分析，并使游标/图个性化缓存签名失效。

## 7. 结构分析（`analyzeWorkspace` 与 `replaceStructure`）

### 7.1 `analyzeWorkspace({ workspace, python, signal, timeoutMs = 5000 })`

- 解释器解析顺序：显式 `python` 参数 → `process.env.DSH_CODEWIKI_PYTHON` → `'python'`。
- 入口固定为 `DEFAULT_ENTRY = <pluginRoot>/lib/engine/python/search_index.py`，调用参数 `[DEFAULT_ENTRY, '--repo', workspace]`，`cwd: workspace`，`windowsHide: true`，非 Windows 使用 `detached: true`（便于 `terminateProcessTree` 按负 PID 杀整组）。
- 环境变量注入：`PYTHONIOENCODING: 'utf-8'`、`PYTHONUTF8: '1'`、`CODEWIKI_NO_KEYRING: '1'`；`stdio: ['ignore', 'pipe', 'pipe']`。
- 生命周期与错误处理（Promise 只 settle 一次，统一 `finish(error, value)` 清理定时器与 abort 监听）：

| 触发条件 | 行为与错误消息 |
| --- | --- |
| `signal.aborted` / abort 事件 | `terminateProcessTree(child.pid, { graceMs: 500 })` → `ABORTED: 代码索引分析已取消` |
| 超过 `timeoutMs`（默认 5000ms） | 终止进程树 → `INDEX_NOT_READY: FSoft 分析超过 <timeoutMs>ms，请稍后重试` |
| spawn `error` | `INDEX_NOT_READY: 无法启动 FSoft 分析器：<message>` |
| 非零退出码 | `INDEX_NOT_READY: FSoft 分析退出码 <code>：<stderr>` |
| JSON 解析失败或结构不符 | `INDEX_NOT_READY: FSoft 分析结果无效：<message>; <stderr>` |
| 进程树终止失败 | `INDEX_NOT_READY/FSoft ...; 进程终止失败：<error>` |

`stdout` 全量收集用于 `JSON.parse`，`stderr` 仅保留末尾 8000 字符以防止异常输出撑爆内存。返回前校验 `value.schemaVersion === 1` 且 `components`、`calls` 均为数组。解析成功返回 Python 端 `analyze()` 产出的完整对象（额外带 `coverage: { sourceFiles, unsupportedFiles, supportedLanguages }`）。

### 7.2 上层调用与 `replaceStructure(analysis)`

`createSearchTools.structureFor` 在 `index.structureReady === false` 时创建共享 `index.structurePromise`（不绑定首个调用方的 `signal`，避免跨 agent 取消连坐；每个调用方只取消自己的等待），完成后调用 `replaceStructure`。只有 `mode === 'symbol' | 'references'`，或 `auto` 模式下查询是合法标识符且长度 ≥ 3、语料非 `wiki` 时才触发结构分析；若分析抛出 `INDEX_NOT_READY` 前缀错误，`auto` 会退化为仅精确/词法结果并标记 `indexStatus: 'degraded'` 与 `coverage.structureError`。

`replaceStructure` 在 `BEGIN IMMEDIATE` 事务中清空 `calls` 与 `components`，批量插入 `analysis.components`（`relative_path` → `path`，`start_line`/`end_line` 缺省 0）与 `analysis.calls`（`is_resolved` 转 0/1）；成功后设置 `structureCoverage = analysis.coverage || {}`、`structureReady = true`、`revision += 1`。

```mermaid
sequenceDiagram
  participant T as createSearchTools.structureFor
  participant A as analyzeWorkspace
  participant P as search_index.py
  participant S as WorkspaceIndex

  T->>S: reconcile() 检查 structureReady
  S-->>T: false
  T->>A: analyze(workspace, python, timeoutMs)
  A->>P: spawn python search_index.py --repo workspace
  alt 成功在 timeoutMs 内完成
    P-->>A: stdout JSON schemaVersion=1 + stderr
    A-->>T: analysis 对象
    T->>S: replaceStructure(analysis)
    S->>S: BEGIN IMMEDIATE / 清空并写入 components 与 calls / COMMIT
    S-->>T: structureReady=true, revision++
  else 超时或 AbortSignal 取消
    T->>A: abort 或 5000ms 超时
    A->>A: terminateProcessTree(child.pid, graceMs=500)
    A-->>T: ABORTED 或 INDEX_NOT_READY
  end
```

## 8. 查询接口与评分规则

所有检索方法签名均为 `(query, limit = 20, scope = null)`，返回统一命中结构 `{ path, line, endLine, snippet, kind, score, scoreBreakdown, contentHash }`（`searchReferences` 额外返回 `unresolved` 计数；`snippet` 截断到 500 字符）。

| 方法 | 索引/数据源 | 匹配与评分 | 适用场景 |
| --- | --- | --- | --- |
| `searchSymbol(name)` | `components JOIN files` | `c.name = ?` 精确匹配；`kind: 'definition'`，`score: 2`，`scoreBreakdown: { exactSymbol: 2 }`；按 `path, start_line, id` 排序 | 符号定义 |
| `searchReferences(name)` | `calls JOIN components JOIN files` | `is_resolved = 1` 且 `callee` 属于同名组件；`kind: 'reference'`，`score: 2`，`scoreBreakdown: { resolvedCall: 2 }`；另统计 `is_resolved = 0` 且 `callee === name` 或以 `::name`/`.name` 结尾的数量作为 `unresolved` | 调用点查找与未解析覆盖率 |
| `searchExact(query)` | `files_trigram` 或 `files` 全表 | 长度 < 3 时全表扫描；否则 `files_trigram MATCH ftsPhrase(query)`（`"` 转义为 `""`）预筛；逐行 `includes(query)`；`kind: 'exact'`，`score: 1`，`scoreBreakdown: { exact: 1 }` | 精确子串、短查询 |
| `searchLexical(query)` | `files_fts`（unicode61）+ `bm25` | 非汉字查询；`[\p{L}\p{N}_$]+` 分词后以 `"token" OR ...` 匹配，`ORDER BY bm25(files_fts), f.path`；逐行找首个命中任意小写 token 的行；`score: 1/(index+1)`，`scoreBreakdown: { bm25: row.rank }` | 英文/标识符词法查询 |
| `searchCjkLexical(query)` | `files` 表 SQL LIKE 预筛 + JS 打分 | 含 `\p{Script=Han}` 时走此路径；汉字切为单字与相邻 bigram，ASCII 字母数字转小写；去重后 `score = 命中 token 数 / 总 token 数`，按 `score DESC, path ASC, line ASC` 排序，`scoreBreakdown: { cjkBigram: matched }` | 中文与中英混合查询 |

`searchCjkLexical` 的预筛安全性值得注意：仅当 token 满足 `/^[\u3400-\u9fff]+$/`（纯汉字、无大小写折叠）或 `/^[a-z0-9_$]+$/`（ASCII 小写）且 `unique.length <= 400` 时，才生成 `content LIKE ? ESCAPE '\'` 的 OR 子句（转义 `\`、`%`、`_`）；含非 ASCII 拉丁字符的大小写折叠结果（如 `'İ'→'i̇'`）SQLite LIKE 匹配不到，因此不进预筛，直接全表扫描。预筛只是 `lower.includes(token)` 的超集，候选集内仍执行原 JS 逐行打分，保证命中行计数与排序完全一致。

辅助方法：

- `truncatedFiles()`：`SELECT COUNT(*) FROM files WHERE truncated = 1`，上层据此对 `exact`/`auto` 回退原生 grep。
- `coversScope(relativePath)`：检查 `files` 表是否存在该路径或以其为前缀的文件，用于判断目录范围是否已被索引覆盖；未覆盖时上层回退原生 grep。
- `lineSnippet(path, line, cache)`：读取并拆分 `files.content`（可传入按路径缓存行数组），返回第 `line` 行前 500 字符。
- `graphData()`：返回 `{ components, calls }`，其中 `calls` 仅保留 `is_resolved = 1` 且 `caller`/`callee` 均存在于 `components` 的记录，并把 ID 映射为 `callerPath`/`calleePath`，供 `graphPersonalization` 做图个性化排序（见 [Workspace_Search_and_Indexing_ranking_and_refs.md](workspace-search-and-indexing-ranking-and-refs.md)）。

## 9. 文件监听与状态机

```mermaid
stateDiagram-v2
  [*] --> Init: 构造 WorkspaceIndex
  Init --> Reconciling: reconcile() 首次对账
  Reconciling --> Active: fs.watch 成功<br/>watchStatus = active
  Reconciling --> MetadataOnly: 平台不支持 recursive watch<br/>或 watcher error
  Active --> Dirty: watchEventRelevant(filename) 为真<br/>changeVersion++ / dirty = true
  Dirty --> Active: 300ms 防抖后 reconcile<br/>coverage = complete
  Active --> Active: 30s 内未标脏<br/>coverage = watcher
  Active --> Closed: stopWatching / close
  MetadataOnly --> Closed: close
  Closed --> [*]
```

`startWatching()` 在 `this.watcher`、`watchStatus === 'active'` 或 `'metadata-only'` 时幂等返回；使用 `fs.watch(this.root, { recursive: true })`。回调中若 `!this.isEnabled()` 仅标脏、不触发对账；否则 300ms 防抖（`watchTimer.unref()`）后调用 `reconcile()`，后台错误写入 `this.backgroundError`。监听器 `error` 事件降级为 `metadata-only`；捕获 `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM` / `ERR_METHOD_NOT_IMPLEMENTED` 亦降级为 `metadata-only` 而不抛出。

`watchEventRelevant(rawFilename)` 的过滤策略：

- `rawFilename` 为 `null`/`undefined`/`''`（目录重命名或系统缓冲溢出）时保守返回 `true`（标脏并做全量对账）。
- **wiki 语料**：`CodeWiki.md` 或 `.codewiki` 本身相关；`.codewiki/` 下经 `isVisibleWikiPath` 判定可见，或内部路径分段不以 `_` 开头且无扩展名（目录）时相关；其余忽略。
- **code 语料**：忽略首段为 `.git`、`.codewiki`、`node_modules` 的事件——这些分别对应 git 内部对象/autoCommit、wiki 状态回写与依赖安装洪峰，均非源码改动，避免把 `dirty` 置真触发无谓的全仓 `rg --files` 对账。

`stopWatching()` 清理定时器并关闭 watcher；`close()` 在 `stopWatching()` 之后做 WAL checkpoint 并关闭数据库。上层 `installSearchTools` 在插件 dispose 时调用各 runtime `dispose()`（等待 `reconciling` 与 `structurePromise` 沉降），再逐个 `index.close()`，确保资源释放完整。

## 10. 新鲜度与「不静默返回陈旧结果」的协作契约

本模块与上层的职责边界构成搜索可靠性的核心：

1. **索引构建超时**：`indexFor` 使用 `searchIndexWaitMs`（默认 5000ms）与 `reconcile()` 竞速；超时且 `code` + `exact`/`auto` 时回退 `nativeSearch(..., 'building')`。
2. **单文件截断**：`truncatedFiles() > 0` 时 `exact`/`auto` 回退原生 grep（`indexStatus: 'fallback'`）。
3. **范围未覆盖**：`coversScope(scopePath)` 为假时回退原生 grep，避免目录片段索引不完整。
4. **直接/短精确查询**：直接指向隐藏路径、具体文件或查询长度 < 3 的 `exact` 直接走原生 grep，不依赖 trigram 索引。
5. **版本一致性**：`revision` 结合 `contextSignals.version(agent)` 构成 `cursorPage` 的 revision 签名；索引变化后旧游标报 `STALE_SEARCH_RESULT`，图个性化缓存按 `revision:query:recentPaths` 失效。
6. **引用防陈旧**：命中附带的 `contentHash` 来自 `files.content_hash`，上层 `computeRef`/`encodeSearchRef` 用它编码 `ref`，读取时校验当前文件摘要，防止索引与磁盘不一致时误读旧行。

## 11. 配置与运行前提

| 项 | 来源 | 影响 |
| --- | --- | --- |
| `searchEnabled` | `codewiki` 配置（`index.js::installSearchTools` / `createSearchTools`） | 为 `false` 时不安装搜索工具；`isEnabled()` 门控后台 watcher 自动对账。 |
| `searchIndexWaitMs` | `codewiki` 配置，默认 5000ms | `analyzeWorkspace` 的 `timeoutMs` 与 `indexFor` 等待上限。 |
| `nativeEnginePython` | `codewiki` 配置（`cordis.patch.yml` 注释） | 传给 `analyzeWorkspace` 的 `python` 解释器；留空回落到 `DSH_CODEWIKI_PYTHON` → `'python'`。 |
| `DSH_CODEWIKI_PYTHON` | 环境变量 | Python 解释器回落值；原生引擎环境可用 `tools/fsoft-engine/setup-env.sh` 在独立 venv 中安装冻结依赖与 tree-sitter grammar。 |
| `PYTHONIOENCODING` / `PYTHONUTF8` / `CODEWIKI_NO_KEYRING` | `analyzeWorkspace` 注入 | 保证 stdout UTF-8 JSON 稳定解析并禁用 keyring。 |
| `@vscode/ripgrep`、`node:sqlite` | `package.json` 依赖与 Node ≥ 24.9.0 | 文件枚举与 FTS5 存储能力。 |

## 12. 相关文档

- 父模块：[Workspace_Search_and_Indexing.md](workspace-search-and-indexing.md)
- 搜索工具与回退策略：[Workspace_Search_and_Indexing_search_tools.md](workspace-search-and-indexing-search-tools.md)
- 排序、游标与引用：[Workspace_Search_and_Indexing_ranking_and_refs.md](workspace-search-and-indexing-ranking-and-refs.md)
- 扩展入口与工具安装：[Extension_Orchestration_API_and_Worker.md](extension-orchestration-api-and-worker.md)、[User-Facing_Extension_and_Workspace_Intelligence_Layer.md](user-facing-extension-and-workspace-intelligence-layer.md)
- 引擎与产物支持：[FSoft_Engine_Python_Runtime.md](fsoft-engine-python-runtime.md)、[Native_Runtime_Lifecycle_and_Snapshot_State.md](native-runtime-lifecycle-and-snapshot-state.md)、[Article_and_Wiki_Document_Pipeline.md](article-and-wiki-document-pipeline.md)
- 打包与环境：[Build,_Packaging,_and_Configuration.md](build-packaging-and-configuration.md)
