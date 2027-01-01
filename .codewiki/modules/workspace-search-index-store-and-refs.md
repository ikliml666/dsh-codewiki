---
title: 索引存储与搜索引用（workspace_search_index_store_and_refs）
type: module
source_files:
  - lib/search/refs.js
  - lib/search/store.js
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_Source_Analysis_and_Search_Foundation/workspace_search_index/workspace_search_index_store_and_refs.md
---
# 索引存储与搜索引用（workspace_search_index_store_and_refs）

## 简介

本模块是 [workspace_search_index](workspace-search-index.md) 的持久化与引用层，由两个文件构成：

- `lib/search/store.js`：导出 `WorkspaceIndex`、`MAX_FILE_BYTES`、`normalizeWorkspace`、`toPosixPath`、`resolveSearchScope`、`matchesScope`。负责本地 SQLite/FTS5 索引库、文件枚举与增量对账、文件系统监听、代码结构图写入，以及按符号/引用/精确串/词法/中文二元组的检索原语。
- `lib/search/refs.js`：导出 `encodeSearchRef`、`hashFileContent`、`refForCurrentFile`、`resolveSearchRef`、`searchRefWindow`（内部还有 `parseSearchRef`）。负责把命中项编码为**携带内容哈希与行窗口的不可变搜索引用**，并在读取时复核文件未被改动。

二者配合让 `codewiki_search` 返回的每一条命中都能安全、可追溯地交给 `codewiki_read`：索引层提供命中行号与 `contentHash`，引用层在返回前与读取前各做一次内容哈希校验，避免「搜索结果已过期却读到别的文件/别的代码」。检索流程、排序与分页策略不在本模块内，见 [workspace_search_index_ranking_and_pagination](workspace-search-index-ranking-and-pagination.md)；工具注册与工作区解析见 [workspace_search_index_tools_and_analyzer](workspace-search-index-tools-and-analyzer.md)。

## 架构与组件关系

```mermaid
flowchart TB
  subgraph Tools["工具层 lib/search/tools.js"]
    ST["codewiki_search.execute"]
    RD["codewiki_read.execute"]
    REF["computeRef / presentHits"]
  end

  subgraph Store["lib/search/store.js"]
    UTIL["路径与作用域工具<br/>normalizeWorkspace / toPosixPath<br/>resolveSearchScope / matchesScope"]
    WI["WorkspaceIndex"]
    WALK["文件枚举<br/>walkSources(rg --files) / walkWikiSources"]
    READ["readSourceFile<br/>MAX_FILE_BYTES = 16MiB"]
    DB[("index.sqlite<br/>WAL + FTS5")]
    WATCH["fs.watch 递归监听<br/>watchEventRelevant"]
  end

  subgraph Refs["lib/search/refs.js"]
    ENC["encodeSearchRef"]
    HASH["hashFileContent<br/>sha256 full + prefix"]
    RFC["refForCurrentFile"]
    PARSE["parseSearchRef"]
    WIN["searchRefWindow"]
    RES["resolveSearchRef"]
  end

  subgraph Ext["外部依赖"]
    RG["@vscode/ripgrep"]
    PT["terminateProcessTree<br/>(lib/engine/process-tree.js)"]
    CW["isVisibleWikiPath<br/>(lib/compiled-wiki.js)"]
    PY["analyzeWorkspace<br/>(lib/search/analyzer.js)"]
    READORIG["原生 DSH read / grep"]
  end

  ST --> UTIL
  ST --> WI
  ST --> PY
  WI --> WALK
  WI --> READ
  WI --> DB
  WI --> WATCH
  WALK --> RG
  WALK --> PT
  WALK --> CW
  WATCH --> CW
  PY -->|"replaceStructure(analysis)"| WI
  ST --> REF
  REF --> RFC
  RFC --> HASH
  RFC --> ENC
  ENC -->|"base64url ref"| ST
  RD --> RES
  RES --> PARSE
  RES --> HASH
  RES --> READORIG
  RD -->|"render 同步回填"| WIN
  WIN --> PARSE
```

### 数据表与索引结构

`WorkspaceIndex` 构造函数在 `cacheRoot` 下按 `sha256(归一化工作区路径(win32 小写化) + '::' + corpus)` 建目录，库文件固定为 `index.sqlite`，因此**同一工作区的 `code` 与 `wiki` 两个语料互不干扰**，不同工作区也完全隔离。`cacheRoot` 默认来自 `DSH_PROFILE_DIR/cache/codewiki-search`，否则为 `~/.dsh/cache/codewiki-search`（见 `lib/search/tools.js::defaultCacheRoot`）。

| 表 / 虚拟表 | 用途 | 关键字段 |
| --- | --- | --- |
| `files` | 源文件正文与元数据 | `id`、`path`(UNIQUE)、`content`、`content_hash`、`size`、`mtime_ms`、`ctime_ms`、`truncated` |
| `files_trigram` | FTS5 `tokenize='trigram'` | 以 `files.id` 作为 `rowid` 存 `content`，支撑精确子串预筛 |
| `files_fts` | FTS5 `tokenize='unicode61'` | 以 `files.id` 作为 `rowid` 存 `content`，支撑 `bm25` 词法排序 |
| `components` | Python 分析产出的符号定义 | `id`、`name`、`component_type`、`path`、`start_line`、`end_line`、`language`，含 `components_name` 索引 |
| `calls` | Python 分析产出的调用关系 | `caller`、`callee`、`call_line`、`is_resolved`，含 `calls_callee` 索引 |

数据库打开时检查 `PRAGMA user_version`，当前 `SCHEMA_VERSION = 2`。若版本不匹配或打开抛 `ERR_SQLITE_ERROR`，则将 `index.sqlite` 及 `-wal`/`-shm` 一并重命名为 `index.sqlite.corrupt-<时间戳>-<8 位随机>` 隔离，再新建空库；不会让损坏文件反复阻塞搜索。

### 语料边界

- `corpus = 'code'`：由 `walkSources` 调用 `@vscode/ripgrep` 的 `rg --no-config --files --null` 枚举文件；Electron 环境下把 `.asar` 路径改写为 `.asar.unpacked`。`--null` 以 `\0` 分隔，正确处理含空格与中文的路径。退出码只接受 `0`/`1`，超时 30000ms、stdout 超过 64MiB、stderr 超过 1MiB 或进程启动失败都会抛出 `SOURCE_ENUMERATION_FAILED`；超时/超限时通过 `terminateProcessTree(child.pid, { graceMs: 500 })` 终止整棵子进程树。
- `corpus = 'wiki'`：由 `walkWikiSources` 递归枚举 `CodeWiki.md` 与 `.codewiki/` 下满足 `isVisibleWikiPath` 的 `.md` 文件，跳过符号链接与 `_` 前缀目录/文件。该可见性判据与 [Update_Guard_and_Change_Detection](update-guard-and-change-detection.md) 中的 `lib/compiled-wiki.js` 共用。

## 核心组件：WorkspaceIndex

### 路径与作用域归一化

- `normalizeWorkspace(input)`：去空白、`path.resolve`；在 `win32` 上把 Git-Bash/MSYS 形式 `/e/foo` 转换为 `E:/foo`（POSIX 上原样保留，避免误伤合法绝对路径）。
- `toPosixPath(value)`：把 `path.sep` 统一为 `/`，保证写入索引的 `path` 跨平台一致。
- `resolveSearchScope(workspace, rawPath, include)`：将 `rawPath` 解析为绝对路径并强制落在 `root` 内，否则抛 `PATH_OUTSIDE_WORKSPACE`；返回 `{ path, include, grepPath, active }`，`active` 表示是否有路径或 glob 限定。
- `matchesScope(relativePath, scope)`：路径限定要求等于 `scope.path` 或位于其下；`include` 含 `/` 时匹配完整相对路径，否则只匹配 `path.basename`，通过 `path.matchesGlob` 判定。

这些工具同时被 `lib/search/signals.js`、`lib/search/tools.js` 与 `refs.js` 复用，是全模块统一的工作区边界防线。

### 文件读取与大文件截断

`readSourceFile(filePath)` 使用 `open` 后的真实 `stat().size` 为上限读取，上限为 `MAX_FILE_BYTES = 16 * 1024 * 1024`；枚举与读取之间文件可能增长，以真实大小为准才不会漏掉新增内容与截断标记。若内容包含 NUL 字节（`content.includes(0)`）则视为二进制，返回 `null` 不入库。返回对象包含 `content`、按实际读取字节计算的 `sha256` `contentHash`、`truncated`（`size > cap || read < cap ? 1 : 0`）、`size`、`mtimeMs`、`ctimeMs`。

超过 16MiB 的文件仍保留前 16MiB 并标记 `truncated = 1`；`truncatedFiles() > 0` 时，`tools.js` 对 `exact`/`auto` 模式回退原生 grep，避免静默漏命中。

### 增量对账流程

`reconcile()` 是幂等的并发入口：若已有 `this.reconciling` 直接复用其 Promise；若 watcher 处于 `active`、已完成过首次对账、未标脏且距上次全量对账不足 30000ms，则直接返回 `{ files: count, coverage: 'watcher' }` 跳过磁盘枚举。其余情况调用 `reconcileNow()` 并在结束时清空 `reconciling`。

```mermaid
sequenceDiagram
  participant T as "tools.js / watcher"
  participant WI as "WorkspaceIndex"
  participant FS as "文件系统"
  participant DB as "index.sqlite"

  T->>WI: reconcile()
  alt "watcher 新鲜且未标脏 (<30000ms)"
    WI-->>T: "{ files, coverage: 'watcher' }"
  else "需要全量对账"
    WI->>WI: "reconcileNow(), startedVersion = changeVersion"
    WI->>FS: "walkSources(rg --files) 或 walkWikiSources()"
    FS-->>WI: "当前文件列表 + size/mtimeMs/ctimeMs"
    WI->>DB: "SELECT id, path, size, mtime_ms, ctime_ms FROM files"
    loop "每个当前文件"
      alt "size/mtime/ctime 均未变"
        WI->>WI: "跳过，不读内容"
      else "新增或元数据变化"
        WI->>FS: "readSourceFile(absolute)"
        FS-->>WI: "content / contentHash / truncated 或 null"
        WI->>WI: "prepared.set(path, source), changed = true"
      end
    end
    WI->>WI: "存在但已消失的路径 → changed = true"
    WI->>DB: "BEGIN IMMEDIATE"
    loop "删除消失文件与旧版本"
      WI->>DB: "DELETE FROM files_trigram / files_fts / files"
    end
    loop "prepared 中的新内容"
      WI->>DB: "INSERT INTO files(...)"
      WI->>DB: "INSERT INTO files_trigram(rowid, content)"
      WI->>DB: "INSERT INTO files_fts(rowid, content)"
    end
    WI->>DB: "COMMIT 或 ROLLBACK"
    opt "changed = true"
      WI->>WI: "structureReady = false, revision += 1"
    end
    WI->>WI: "hasReconciled = true, dirty = (changeVersion !== startedVersion)"
    WI-->>T: "{ files, coverage: 'complete' }"
  end
```

关键设计：**所有异步 I/O（枚举与读文件）都在 `BEGIN IMMEDIATE` 之前完成**，避免同连接上的结构写入或并发查询与事务交错。对账期间新到达的 watcher 事件通过 `changeVersion` 对比保留下来，使 `dirty` 为真，下一轮搜索会再次对账。

### 结构图写入与图数据

`replaceStructure(analysis)` 在 `BEGIN IMMEDIATE` 事务内清空 `calls`、`components`，批量插入 `analyzeWorkspace`（见 [engine_python_analysis_runtime](engine-python-analysis-runtime.md)）产出的组件与调用记录，随后设置 `structureCoverage = analysis.coverage || {}`、`structureReady = true`、`revision += 1`。文件正文发生变更时 `reconcileNow` 会把 `structureReady` 置回 `false`，促使下一次结构查询重新分析。

`graphData()` 返回 `{ components, calls }`，其中 `calls` 仅保留 `is_resolved = 1` 且 `caller`/`callee` 都在 `components` 中的记录，并把组件 id 映射为文件路径，供 [workspace_search_index_ranking_and_pagination](workspace-search-index-ranking-and-pagination.md) 的 `graphPersonalization` 使用。

### 文件系统监听与生命周期

`startWatching()` 通过 `fs.watch(root, { recursive: true })` 监听变更；平台不支持递归监听（`ERR_FEATURE_UNAVAILABLE_ON_PLATFORM` / `ERR_METHOD_NOT_IMPLEMENTED`）时退化为 `watchStatus = 'metadata-only'`。事件经 `watchEventRelevant(rawFilename)` 过滤：

- `filename` 为 `null`/空（目录重命名或缓冲溢出）时**保守标脏**；
- `wiki` 语料只关心 `CodeWiki.md`、`.codewiki` 及其下满足 `isVisibleWikiPath` 的可见文件，或路径内含 `_` 前缀段以外的目录事件（无扩展名）；
- `code` 语料忽略首段为 `.git`、`.codewiki`、`node_modules` 的事件——`.git` 内部写入（含 autoCommit）、 wiki 状态回写与依赖安装洪峰都不是源码改动，避免把 `dirty` 置真触发每次搜索前全仓 `rg --files`。

命中相关事件时 `changeVersion += 1`、`dirty = true`，若 `isEnabled()`（由 `config.searchEnabled` 决定）为真，则 300ms 防抖后调用 `reconcile()`，后台错误记录在 `backgroundError`；watcher 自身出错时降级为 `metadata-only`。`stopWatching()` 清定时器并关闭 watcher；`close()` 额外执行 `PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;` 后关闭数据库。

### 检索原语

所有检索方法签名均接受 `(..., limit = 20, scope = null)`，并在作用域激活时先把 SQL `LIMIT` 放宽到 `-1`、再经 `matchesScope` 过滤后截断到 `limit`，保证限定范围内不会因先截断而丢结果。每条命中都携带 `path`、`line`、`endLine`、`snippet`（最多 500 字符）、`kind`、`score`、`scoreBreakdown`，以及用于生成引用的 `contentHash`。

| 方法 | 检索方式 | 命中与打分 |
| --- | --- | --- |
| `searchSymbol(name)` | `components` 表精确匹配 `c.name`，JOIN `files` 取 `content_hash` | `kind: 'definition'`，`score: 2`，`scoreBreakdown: { exactSymbol: 2 }`；片段由 `lineSnippet` 从起始行读取并带缓存 |
| `searchReferences(name)` | `calls.is_resolved = 1` 且 `callee` 属于名为 `name` 的组件；另统计 `unresolved` 数量 | 返回 `{ unresolved, hits }`；`kind: 'reference'`，`score: 2`，`scoreBreakdown: { resolvedCall: 2 }`；未解析调用按 `name` / `::name` / `.name` 后缀匹配计数 |
| `searchExact(query)` | 长度 < 3 字符时全表扫；否则用 `files_trigram MATCH ftsPhrase(query)` 预筛，再在 JS 中逐行 `.includes(query)` | `kind: 'exact'`，`score: 1`，`scoreBreakdown: { exact: 1 }`；双引号在 FTS 短语中转义为 `""` |
| `searchLexical(query)` | 含汉字转 `searchCjkLexical`；否则提取 `[\p{L}\p{N}_$]+` token，以 `OR` 短语查 `files_fts`，`ORDER BY bm25(files_fts)` | `kind: 'lexical'`，`score: 1 / (index + 1)`，`scoreBreakdown: { bm25: row.rank }`；行号取首个包含任意小写 token 的行 |
| `searchCjkLexical(query)` | 汉字串切单字与相邻二元组，ASCII 串小写；安全 token（`/^[\u3400-\u9fff]+$/` 或 `/^[a-z0-9_$]+$/`）且总数 ≤ 400 时用 SQL `LIKE ... ESCAPE '\'` 预筛，否则全表扫 | `score = matched / unique.length`，按分数降序、路径升序、行号升序排序；`scoreBreakdown: { cjkBigram: best.matched }` |

中文检索预筛刻意排除含非 ASCII 拉丁字符的折叠 token（如 `İ`→`i̇`），因为 SQLite `LIKE` 匹配不到这类结果，预筛集必须是 JS `lower.includes(token)` 命中集的超集；无法安全预筛时直接全表扫，保证命中行计数与排序逐位不变。

## 核心组件：搜索引用（refs.js）

### 引用编码格式

`encodeSearchRef(hit)` 将 `{ v: 1, path, line, endLine, hash: hit.contentHash }` 序列化后做 `base64url` 编码。`path` 是相对工作区的 POSIX 路径，`hash` 是 64 位小写十六进制 SHA-256。引用本身即携带窗口范围，因此不需要额外的服务端状态，也**可跨请求传递并独立验真**。

```mermaid
flowchart LR
  H["搜索命中 hit<br/>path / line / endLine / contentHash"] --> R["refForCurrentFile"]
  F["磁盘文件"] --> HF["hashFileContent<br/>分块 1MiB + setImmediate"]
  HF -->|"size / fullHash / prefixHash"| R
  R -->|"路径越界 & expectedHash 复核<br/>行窗口钳制 ≤2000 行"| E["encodeSearchRef<br/>base64url v1 JSON"]
  E -->|"ref 交给 codewiki_read"| P["parseSearchRef"]
  P --> W["searchRefWindow<br/>同步 render 回填"]
  P --> S["resolveSearchRef<br/>重新 hashFileContent"]
  S -->|"fullHash 一致"| M["{ file_path, offset, limit }"]
  M --> O["原生 DSH read.execute"]
```

### hashFileContent

以 `r` 模式打文件句柄，按 1MiB 分块读取并更新 SHA-256 `full`；当 `size > MAX_FILE_BYTES` 时同时维护一个 `prefix` 哈希，只累计前 16MiB，最终返回 `{ size, fullHash, prefixHash }`（小文件 `prefixHash === fullHash`）。每读一块 `await new Promise(resolve => setImmediate(resolve))` **让出事件循环**，避免大文件哈希阻塞 DSH 主线程与同进程工具调用。文件不存在（`ENOENT`）时抛 `STALE_SEARCH_RESULT: 文件已移动或删除，请重新搜索`；`finally` 保证句柄关闭。

### refForCurrentFile

返回前复核，防止「索引对账完成 → 结果返回」之间文件被修改：

1. `root = normalizeWorkspace(workspace)`，`absolute = path.resolve(root, filePath)`，拒绝越出 `root` 的路径（`PATH_OUTSIDE_WORKSPACE`）。
2. 复用已算好的 `digest` 或调用 `hashFileContent(absolute)`；按索引判据选择 `indexedHash = content.size > MAX_FILE_BYTES ? content.prefixHash : content.fullHash`。
3. 若传入 `expectedHash`（来自命中行的 `contentHash`）且与 `indexedHash` 不一致，抛 `STALE_SEARCH_RESULT: 返回前复核发现文件已变化，请重新搜索`。
4. 行号规范化：`startLine = Math.max(1, 整数 line ? line : 1)`，`endLine` 至少为 `startLine`，上限 `startLine + 1999`（最大 2000 行窗口）；相对路径转 POSIX 后调用 `encodeSearchRef`，其中 `contentHash` 始终写入 **`fullHash`**。

`tools.js::computeRef` 按绝对路径缓存 `digest`（同一页多个命中不必重复哈希整个文件），再调用 `refForCurrentFile`；`presentHits` 把 `hit.contentHash` 作为 `expectedHash` 传入。`nativeSearch` 回退路径没有 `contentHash`，因此传 `null`，只保证引用携带当前文件的 `fullHash`。

### 解析、同步窗口与读取验真

- `parseSearchRef(ref)`（内部）：`base64url` 解码并 `JSON.parse`，失败抛 `INVALID_SEARCH_REF`；校验 `v === 1`、非空字符串 `path`、`line >= 1`、`endLine >= line`、`endLine - line + 1 <= 2000`、`hash` 匹配 `/^[a-f0-9]{64}$/`，否则抛 `INVALID_SEARCH_REF: 搜索引用的版本、路径、行号或内容 hash 不合法`。
- `searchRefWindow(ref)`：因 `output.render` 是同步的、无法调用异步 `resolveSearchRef`，直接由已解析引用返回 `{ offset: value.line, limit: value.endLine - value.line + 1 }`。`lib/search/tools.js` 中 `codewiki_read.output.render` 用它把 `value.path` 与窗口回填给原生 read 的 `render`，否则原生 render 会因入参缺少 `file_path` / `limit` 报错或丢失 `Output capped` 提示。
- `resolveSearchRef(ref, workspace)`：解析引用后再次做工作区越界校验，调用 `hashFileContent(absolute)`，仅当 `digest.fullHash === value.hash` 时返回 `{ file_path: absolute, offset: value.line, limit: value.endLine - value.line + 1 }`；否则抛 `STALE_SEARCH_RESULT: 文件已变化，请重新搜索后再读取`。`codewiki_read.execute` 把该结果交给原生 `originalRead.execute`，并在成功后通过 `recordRead` 写入上下文信号。

> 注意截断文件的一致性：索引内容只取前 16MiB，`refForCurrentFile` 用 `prefixHash` 与 `expectedHash` 比较，但引用内编码的是整文件 `fullHash`；由于截断文件在精确查询时已回退原生 grep（`ref: null`、无 `contentHash`），不会出现用前缀哈希通过复核却用全量哈希解析失败的路径。

## 端到端数据流

```mermaid
sequenceDiagram
  participant A as "Agent / codewiki_search"
  participant T as "tools.js"
  participant I as "WorkspaceIndex"
  participant R as "refs.js"
  participant D as "磁盘 / 原生 read"

  A->>T: "codewiki_search(query, mode, path, cursor)"
  T->>T: "resolveSearchScope / 判断是否回退 nativeSearch"
  T->>I: "indexFor → reconcile() → 检索原语"
  I->>D: "rg --files / readSourceFile"
  I-->>T: "hits (含 contentHash) + revision"
  T->>T: "rrfFuse / personalizeHits / cursorPage"
  loop "每条命中"
    T->>R: "refForCurrentFile(..., hit.contentHash, digest)"
    R->>D: "hashFileContent(absolute)"
    R-->>T: "base64url ref"
  end
  T-->>A: "{ hits: [{ ref, path, line, ... }], nextCursor, indexStatus, coverage, timing }"

  A->>T: "codewiki_read(ref)"
  T->>R: "resolveSearchRef(ref, workspace)"
  R->>D: "hashFileContent(absolute)"
  R-->>T: "fullHash 一致 → { file_path, offset, limit }"
  T->>D: "originalRead.execute(mapped)"
  D-->>T: "读取结果"
  T->>T: "recordRead(agent, workspace, filePath)"
  T-->>A: "result (render 由 searchRefWindow 回填窗口)"
```

分页游标 `nextCursor` 由 `cursorPage` 编码查询签名、`offset` 与 `revision`，`revision` 包含 `WorkspaceIndex.revision` 与上下文信号版本；索引内容变化或读取历史变化都会使旧游标失效，见 [workspace_search_index_ranking_and_pagination](workspace-search-index-ranking-and-pagination.md)。

## 错误码与边界条件

| 错误码/前缀 | 抛出位置 | 触发条件与含义 |
| --- | --- | --- |
| `PATH_OUTSIDE_WORKSPACE` | `resolveSearchScope`、`refForCurrentFile`、`resolveSearchRef` | 请求路径或引用路径越出归一化后的工作区根目录 |
| `STALE_SEARCH_RESULT` | `hashFileContent`、`refForCurrentFile`、`resolveSearchRef`、`cursorPage` | 文件被移动/删除、返回前复核哈希不匹配、读取前全量哈希不匹配，或分页期间结果集变化 |
| `INVALID_SEARCH_REF` | `parseSearchRef` | 引用非合法 base64url JSON，或版本/路径/行号/2000 行窗口/64 位哈希任一不合法 |
| `SOURCE_ENUMERATION_FAILED` | `walkSources` | `rg --files` 无法启动、退出码非 0/1、超时 30000ms 或输出超上限 |
| `INVALID_SEARCH_CURSOR` | `cursorPage` | 游标解析失败、查询签名不匹配或偏移无效 |
| `INDEX_NOT_READY` / `INDEX_WAIT_TIMEOUT` | `tools.js`、`analyzer.js` | 首次索引等待超时；精确/自动模式回退原生 grep，结构查询明确报错 |
| `SEARCH_DISABLED` / `READ_UNAVAILABLE` / `REMOTE_REF_UNSUPPORTED` | `tools.js` | `config.searchEnabled === false`、未捕获原生 read，或把本机 `ref` 用于远程工作区 |

## 配置、依赖与系统定位

- **运行开关与预算**：`index.js` 的 `Config` 定义 `searchEnabled`（默认 `true`）、`searchIndexWaitMs`（默认 5000ms）、`nativeEnginePython` 与 `semanticEnabled`（默认 `false`）；`WorkspaceIndex` 通过构造参数 `isEnabled` 读取 `searchEnabled` 控制后台对账。配置覆盖方式见 [Extension_Entry_and_Job_Orchestration](extension-entry-and-job-orchestration.md) 与 [build_deployment_configuration](build-deployment-configuration.md)（`cordis.patch.yml`）。
- **包与平台约束**：`package.json` 声明 `"node": ">=24.9.0"`（依赖 `node:sqlite` 的 `DatabaseSync` 与 `path.matchesGlob`）及 `@vscode/ripgrep` 依赖，打包文件包含 `lib`；`dsh.bundle.patch` 指向 `./cordis.patch.yml`。
- **跨模块依赖**：`terminateProcessTree` 来自 `lib/engine/process-tree.js`，其进程存活探测与终止策略见 [Execution_Output_and_Process_Liveness_Support](execution-output-and-process-liveness-support.md)；`isVisibleWikiPath` 与编译产物的可见性判据见 [Update_Guard_and_Change_Detection](update-guard-and-change-detection.md)；结构分析入口见 [engine_python_analysis_runtime](engine-python-analysis-runtime.md)。
- **上层入口**：本模块被 [workspace_search_index_tools_and_analyzer](workspace-search-index-tools-and-analyzer.md) 的 `createSearchTools` 装配为 `codewiki_search` / `codewiki_read`，由 [Extension_Host_Interface_and_Job_Control](extension-host-interface-and-job-control.md) 注册到 DSH 宿主。
