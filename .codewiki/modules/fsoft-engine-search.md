---
title: fsoft-engine_search：本地工作区搜索与引用读取子系统
type: module
source_files:
  - lib/search/store.js
  - lib/search/tools.js
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine/fsoft-engine_search.md
---
# fsoft-engine_search：本地工作区搜索与引用读取子系统

`fsoft-engine_search` 是 `dsh-codewiki` 插件的**工作区检索与读取层**，由 `lib/search/store.js`（`WorkspaceIndex`）与 `lib/search/tools.js`（`createSearchTools`、`defaultWorkspaceOf`、`onAbort`）两个核心文件构成。它在宿主 DSH（DeepSeek Harness）中注册 `codewiki_search` 与 `codewiki_read` 两个工具，把「代码 + 已编译 CodeWiki 文档」的统一检索、个性化排序、分页游标以及带内容校验的引用读取封装为可供 agent 调用的能力。

模块的设计目标是：**新鲜度可校验、结果有界、绝不把过时或截断的索引结果伪装为完整结果**。当本地索引未就绪、存在超过上限的大文件、或查询范围未被索引覆盖时，自动回退到宿主原生 `grep`；返回的每个命中都携带一个绑定文件 SHA-256 哈希的 `ref`，供 `codewiki_read` 读取前复核，避免「搜索到旧行号却读错内容」。

> 相关页面：宿主集成与工具注册入口见 [Extension_UI,_Command_Controller,_and_Host_Integration.md](extension-ui-command-controller-and-host-integration.md)；分析器、排序、游标、引用编码等协作模块见 [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform.md](workspace-search-quality-and-vendored-fsoft-platform.md)；同组打包与状态记录见 [fsoft-engine_update_record_and_packaging.md](fsoft-engine-update-record-and-packaging.md)；CodeWiki 产物可见性来自 [CodeWiki_Generation_Engine_Pipeline.md](codewiki-generation-engine-pipeline.md)。

---

## 1. 核心职责与能力

| 能力 | 实现位置 | 说明 |
| --- | --- | --- |
| 本地 SQLite/FTS5 索引 | `lib/search/store.js::WorkspaceIndex` | 按「工作区 + 语料」隔离维护 `index.sqlite`，含 `files`、`files_trigram`、`files_fts`、`components`、`calls` 表 |
| 增量对账与文件监听 | `WorkspaceIndex.reconcile` / `reconcileNow` / `startWatching` | `fs.watch` 递归标脏 + 300ms 防抖；`rg --files` 枚举后按 `size/mtimeMs/ctimeMs` 增量更新 |
| 代码结构分析融合 | `WorkspaceIndex.replaceStructure` | 接收 `analyzeWorkspace` 产出的 `components` / `calls`，支撑 `symbol` 与 `references` 模式 |
| 多模式检索工具 | `lib/search/tools.js::createSearchTools` | 注册 `codewiki_search`：支持 `auto` / `exact` / `regex` / `symbol` / `references` / `semantic`（禁用）与 `code` / `wiki` / `both` 语料 |
| 上下文个性化与分页 | `respond` + `rank.js` + `cursor.js` | 基于最近读取路径与调用图做个性化提权，RRF 融合多结果集，`cursorPage` 生成有界分页 |
| 引用读取工具 | `codewiki_read` | 通过 `ref` 或 `file_path` 调用宿主原始 `read`，并回写上下文信号 |
| 原生 grep 回退 | `nativeSearch` / `nativeTargets` | 直接委托宿主 `originalGrep.execute`，在索引不可用/不完整时保证不漏命中 |
| 资源生命周期 | `createSearchTools().dispose` / `WorkspaceIndex.close` | 停止 watcher、等待在途对账与分析、WAL checkpoint 后关闭数据库 |

---

## 2. 架构与组件关系

```mermaid
flowchart TB
  Host["DSH 宿主<br/>tools / read / grep / workingDirectory"]
  Install["index.js::installSearchTools<br/>注册与生命周期托管"]
  Factory["lib/search/tools.js::createSearchTools"]
  SearchTool["codewiki_search"]
  ReadTool["codewiki_read"]
  Store["lib/search/store.js::WorkspaceIndex"]
  Sqlite["index.sqlite<br/>WAL + FTS5 trigram/unicode61"]
  Watcher["fs.watch 递归监听"]
  Rg["@vscode/ripgrep<br/>rg --files"]
  Analyzer["lib/search/analyzer.js::analyzeWorkspace<br/>FSoft Python 结构分析"]
  StoreLock["lib/engine/python/fsoft_runtime.py::_store_lock<br/>跨进程断点文件锁"]
  LockFile[".codewiki/temp/CHECKPOINT_DIRNAME.lock<br/>锁文件放在 checkpoint 目录外"]
  Refs["lib/search/refs.js<br/>encode/resolve/hash/window"]
  Rank["lib/search/rank.js<br/>rrfFuse / personalizeHits / graphPersonalization"]
  Cursor["lib/search/cursor.js<br/>cursorPage / requestedHitCount"]
  Signals["lib/search/signals.js::createContextSignals"]
  WikiVis["lib/compiled-wiki.js::hasCompiledWiki / isVisibleWikiPath"]
  ProcTree["lib/engine/process-tree.js::terminateProcessTree"]

  Host --> Install --> Factory
  Factory --> SearchTool
  Factory --> ReadTool
  Factory --> Store
  Factory --> NativeGrep["originalGrep 原生回退"]
  Factory --> Analyzer
  Factory --> Signals
  Factory --> Refs
  Factory --> Rank
  Factory --> Cursor
  Factory --> WikiVis
  Store --> Sqlite
  Store --> Watcher
  Store --> Rg
  Store --> ProcTree
  Store --> WikiVis
  Analyzer --> ProcTree
  Analyzer --> StoreLock
  StoreLock --> LockFile
  SearchTool --> Refs
  SearchTool --> Rank
  SearchTool --> Cursor
  SearchTool --> Signals
  ReadTool --> Refs
  ReadTool --> OriginalRead["originalRead 原生读取"]
  ReadTool --> Signals
  Host -->|"fs/observed (read)"| Signals
```

### 2.1 宿主集成方式

- `index.js::apply` 在启动时调用 `installSearchTools(ctx, config)`；`liveConfig` 中 `searchEnabled` 默认 `false`（需显式开启），`searchIndexWaitMs` 默认 `5000`，`semanticEnabled` 默认 `false`。
- `installSearchTools` 从宿主 `tools` 注册表中解析**可见层**的原始 `read` 与 `grep` 定义（`registry.get` 失败时回退 `registry.visible(agent).get`），并为每个 agent 注入一套 `createSearchTools` 实例；`indexes` 与 `contextSignals` 在全局共享，避免重复建索引。
- `workspaceOf` 优先读取 `workingDirectory.get(session)`，回退 `session.header.cwd`；未提供时 `defaultWorkspaceOf` 从 `exec.agent.session.header.cwd` 取工作区，均不存在抛出 `WORKSPACE_UNAVAILABLE`。
- `ctx.on('fs/observed', ...)` 监听宿主 `read` 的 `present` 事件，把 `target.displayPath` 记入 `contextSignals`，作为个性化排序的「最近读取」信号。
- 插件 dispose 时统一 `runtime.dispose()`、注销工具注册并 `index.close()`；`closeIndexes: false` 使单个 agent 的运行时释放不会关闭共享索引，最终由 `installSearchTools` 统一收尾。

---

## 3. `WorkspaceIndex`：本地索引引擎

### 3.1 索引位置与 Schema

缓存目录为 `${DSH_PROFILE_DIR || ~/.dsh}/cache/codewiki-search/<sha256(归一化工作区 + '::' + corpus)>/index.sqlite`，其中 Windows 路径先小写再哈希。`SCHEMA_VERSION = 2`，`openSearchDatabase` 校验 `PRAGMA user_version`：版本不匹配或数据库打开报 `ERR_SQLITE_ERROR` 时，把 `.sqlite` 及其 `-wal`/`-shm` 文件隔离重命名为 `*.corrupt-<ts>-<uuid8>` 后重建，避免损坏文件反复阻塞搜索。

表结构：

| 表/虚拟表 | 用途 |
| --- | --- |
| `files` | `path UNIQUE`、`content`、`content_hash`、`size`、`mtime_ms`、`ctime_ms`、`truncated` |
| `files_trigram` | FTS5 `tokenize='trigram'`，支撑短于 3 字符之外的精确短语预筛 |
| `files_fts` | FTS5 `tokenize='unicode61'`，以 `bm25(files_fts)` 排序拉丁词元检索 |
| `components` | `id, name, component_type, path, start_line, end_line, language`，带 `components_name` 索引 |
| `calls` | `caller, callee, call_line, is_resolved`，带 `calls_callee` 索引 |

`MAX_FILE_BYTES = 16 * 1024 * 1024`：超过 16MiB 的文件只索引前 16MiB 并置 `truncated = 1`，`exact`/`auto` 模式一旦检测到 `truncatedFiles() > 0` 即整次回退原生 grep，防止静默漏命中。

### 3.2 文件枚举与语料边界

- `normalizeWorkspace` 处理 Windows 下 `/C:/...` 形式的 POSIX 盘符路径并 `path.resolve`；`toPosixPath` 统一分隔符；`resolveSearchScope` 校验 `path` 是否越出工作区（越界抛 `PATH_OUTSIDE_WORKSPACE`），返回 `{ path, include, grepPath, active }`；`matchesScope` 按目录前缀与 `path.matchesGlob` 过滤命中。
- `walkSources`（`corpus = 'code'`）：调用 `@vscode/ripgrep` 的 `rg --no-config --files --null`，Electron 环境下把 `.asar` 替换成 `.asar.unpacked`。30s 超时、64MiB stdout 上限、1MiB stderr 截断；失败时经 `terminateProcessTree` 清理进程树并抛 `SOURCE_ENUMERATION_FAILED`（退出码 0/1 均视为正常）。随后逐文件 `lstat` 并排序。
- `walkWikiSources`（`corpus = 'wiki'`）：收集 `CodeWiki.md` 与 `.codewiki/` 下满足 `isVisibleWikiPath` 的可见 `.md` 文件，跳过符号链接与 `_` 开头的内部目录。
- `watchEventRelevant`：`filename` 为空时保守标脏；`wiki` 语料只关心 `CodeWiki.md` / `.codewiki/` 可见路径；`code` 语料忽略 `.git`、`.codewiki`、`node_modules` 前缀（避免自动提交与依赖安装洪峰触发全仓对账）。

### 3.3 对账与结构分析

```mermaid
flowchart LR
  A["startWatching<br/>fs.watch recursive"] -->|"相关事件 + 300ms 防抖"| B["dirty = true<br/>changeVersion++"]
  B --> C["reconcile()"]
  C -->|"watcher 最新且 30s 内全量对账"| D["返回 coverage=watcher"]
  C -->|"否则"| E["reconcileNow()"]
  E --> F["walkSources / walkWikiSources"]
  F --> G["按 size/mtime/ctime 筛选<br/>异步 readSourceFile"]
  G --> H["BEGIN IMMEDIATE<br/>删除旧行 + 插入 files/fts 双表"]
  H --> I["COMMIT / ROLLBACK"]
  I -->|"changed"| J["revision++<br/>structureReady = false"]
```

所有异步 I/O 在 `BEGIN IMMEDIATE` 之前完成，避免同连接上的事务交错；`changeVersion` 用于识别对账期间发生的新变更，若期间有新变更则继续保持 `dirty = true`。

`replaceStructure(analysis)` 在单事务内清空并重写 `calls` / `components`，更新 `structureCoverage`、置 `structureReady = true` 并递增 `revision`。`graphData()` 只取 `is_resolved = 1` 且两端组件均存在的调用边，映射为文件路径级 `{ components, calls }` 供调用图个性化使用。

### 3.4 查询方法一览

| 方法 | 检索方式 | 返回特征 |
| --- | --- | --- |
| `searchSymbol(name, limit, scope)` | `components.name = ?` 精确匹配，JOIN `files` 取 `content_hash` | `kind: 'definition'`，`score: 2`（`exactSymbol`），附 `lineSnippet` |
| `searchReferences(name, limit, scope)` | 已解析 `calls` 反查调用方，并统计未解析调用数 | `{ unresolved, hits }`，`kind: 'reference'`，`score: 2`（`resolvedCall`） |
| `searchExact(query, limit, scope)` | 字符数 < 3 全表扫描；否则 `files_trigram MATCH "phrase"` 预筛后逐行 `includes` | `kind: 'exact'`，`score: 1`，逐行展开 |
| `searchLexical(query, limit, scope)` | 含汉字转 `searchCjkLexical`；否则 `[\p{L}\p{N}_$]+` 词元 OR 查询 + `bm25` 排序 | `kind: 'lexical'`，`score: 1/(index+1)`，`scoreBreakdown.bm25` |
| `searchCjkLexical(query, limit, scope)` | 汉字拆单字与相邻二元组，ASCII 转小写；仅用安全 token（`[\u3400-\u9fff]+` 或 `[a-z0-9_$]+`）做 `LIKE ... ESCAPE` 预筛（token ≤ 400），否则全表扫 | 逐行按 token 命中率 `matched/unique` 打分，按分数、路径、行号排序 |
| `lineSnippet(path, line, cache)` | 按路径缓存拆分后的行数组 | 单行截断至 500 字符 |

`searchCjkLexical` 的预筛约束确保 SQL `LIKE` 候选集是 JS `lower.includes(token)` 的严格超集；对含非 ASCII 拉丁字符的折叠（如 `İ` → `i̇`）不进入预筛，从而保证命中行计数与排序逐位不变。

---

## 4. `createSearchTools`：工具构造与依赖注入

`createSearchTools(options)` 接受可注入依赖，便于测试与复用：

- `config`（支持普通对象或带 `.get()` 的配置对象）、`cacheRoot`、`originalRead`、`originalGrep`、`analyzeWorkspace`（默认 `analyzeWorkspace`）、`indexes`（共享 Map）、`contextSignals`、`workspaceOf`、`indexFactory`、`closeIndexes`。
- `indexFor(workspace, corpus)` 以 `${corpus}\0${workspace}` 为键缓存 `WorkspaceIndex`，首次创建即 `startWatching()`；若 watcher 为 `active` 先等 5ms 让最近的文件变更事件完成投递，再 `reconcile()`。
- `structureFor(index, workspace, exec)` 触发共享的 `analyze` 分析（默认调用 `lib/engine/python/entry.py --repo <workspace>`，由 `nativeEnginePython` / `DSH_CODEWIKI_PYTHON` / `python` 决定解释器，`searchIndexWaitMs` 决定超时），结果经 `index.replaceStructure` 落库。`structurePromise` 不绑定首个调用方的 signal，避免跨 agent 取消连坐；每个调用方各自注册 `onAbort` 监听 `exec.signal` 的 `abort` 事件，仅取消自己的等待并抛 `ABORTED: 代码索引分析等待已取消`，同时在 `pending` 完成或拒绝时移除监听器，避免监听器泄漏。
- FSoft Python 运行时的 `lib/engine/python/fsoft_runtime.py::_store_lock` 提供跨进程文件锁：锁文件位于 `${repo_path}/.codewiki/temp/${CHECKPOINT_DIRNAME}.lock`（checkpoint 目录之外，避免 `clear_store` 的 `rmtree` 删除锁 inode），Windows 使用 `msvcrt.locking`、其他平台使用 `fcntl.flock` 加排他锁，并在 `yield` 后于 `finally` 中释放和关闭文件，使并发的结构分析不会同时改写共享断点。

---

## 5. `codewiki_search` 执行流程

### 5.1 参数与前置校验

```json
{
  "query": "string (required)",
  "mode": "auto | exact | regex | symbol | references | semantic",
  "corpus": "code | wiki | both",
  "path": "string",
  "include": "string",
  "limit": "integer 1..100",
  "cursor": "string"
}
```

- `searchEnabled === false` → `SEARCH_DISABLED`；空 `query` → `EMPTY_QUERY`；`semantic` → `SEMANTIC_DISABLED`；`auto` 且 `query` 以 `regex:` 开头时切换 `mode = 'regex'` 并去掉前缀。
- `corpus` 缺省：工作区存在已编译 CodeWiki（`hasCompiledWiki`）时为 `both`，否则 `code`。远程 `exec.host` 且 `corpus !== 'code'` → `INDEX_NOT_READY`。

### 5.2 决策树

```mermaid
flowchart TD
  Start["codewiki_search.execute"] --> Guard{"searchEnabled / query / semantic / host 校验"}
  Guard -->|失败| Err["抛出显式错误码"]
  Guard -->|通过| Direct{"exec.host 或 mode=regex<br/>或 code 语料下 directMode 且<br/>directScope/shortExact?"}
  Direct -->|是| Native["nativeSearch<br/>委托 originalGrep"]
  Direct -->|否| Wait["indexFor + Promise.race(searchIndexWaitMs)"]
  Wait -->|INDEX_WAIT_TIMEOUT 且 code+exact/auto| NativeB["nativeSearch status=building"]
  Wait -->|成功| Trunc{"truncatedFiles > 0 ?"}
  Trunc -->|是| NativeF["nativeSearch status=fallback"]
  Trunc -->|否| Cover{"exact/auto 且 scopePath<br/>未被索引覆盖?"}
  Cover -->|是| NativeC["nativeSearch 原生回退"]
  Cover -->|否| Mode{"mode / corpus 分支"}
  Mode -->|auto + 标识符 + 长度≥3| Sym["structureFor<br/>symbol×2 + exact×1 + wikiExact×5<br/>rrfFuse"]
  Mode -->|auto + 非标识符| Lex["codeLexical×1 + wikiLexical×5<br/>rrfFuse 或纯 codeLexical"]
  Mode -->|symbol / references| Struct["structureFor<br/>结构结果×2 + wikiExact×5<br/>rrfFuse; 附 unresolvedCalls"]
  Mode -->|exact / auto| Exact["codeExact×1 + wikiExact×5<br/>rrfFuse 或纯 codeExact"]
  Sym --> Respond["respond: 个性化 + 分页 + ref 生成"]
  Lex --> Respond
  Struct --> Respond
  Exact --> Respond
  Native --> Out["JSON.stringify 结果"]
  NativeB --> Out
  NativeF --> Out
  NativeC --> Out
  Respond --> Out
```

`WIKI_FUSION_WEIGHT = 5` 的由来：Wiki 首位命中在 RRF 中权重 5/61 ≈ 0.082，足以压过代码 `symbol + exact` 双路合并（3/61 + 3/62）叠加最近读取与调用图最大加成（×1.35 ≈ 4.05），从而保证「已编译 Wiki 首位命中优先于代码」。

`directScope` 判定：`scope.path` 任意段以 `.` 开头，或 `scope.grepPath` 是文件 / 不存在；`shortExact` 判定：`mode === 'exact'` 且查询字符数 < 3。这两类以及所有 `regex` 与远程调用直接走原生 grep，避免 FTS5 trigram 对短词/点目录的语义偏差。

### 5.3 原生 grep 回退（`nativeSearch`）

`nativeTargets` 决定委托目标：

- `exec.host` 或 `corpus === 'code'`：仅 `[args.path]`（远程）或 `[scope.grepPath]`（本地）。
- `both` 且显式 `path`：仅该路径（wiki 路径只搜 wiki，代码目录不扩展到根 wiki）。
- `both` 且无 `path`：`scope.grepPath` + 存在的 `.codewiki`、`CodeWiki.md` 去重合并。

`pattern` 在 `regex` 模式原样透传，其余模式转义正则元字符；逐目标调用 `originalGrep.execute(input, exec)` 后统一相对路径化、按 `scope` 与 `isVisibleWikiPath` 过滤、按 `[path, line, snippet]` 去重；`incomplete` 合并所有目标的不完整标记，命中总数 ≥ 250 或存在下一页时 `coverage.truncated = true`。由所有匹配与 `incomplete` 计算 SHA-256 `revision` 传给 `cursorPage`，`indexStatus` 为 `remote-bypass` / `fallback` / `building` / 传入的 `status`。本地区域还会通过 `computeRef` 为分页命中补上 `ref`。

### 5.4 结果个性化、分页与引用生成（`respond`）

1. `revision` 由 `index.revision`（`both` 时再拼 `wikiIndex.revision`）与 `contextSignals.version(exec.agent)` 组成，任何读取历史或索引变更都会使旧游标失效。
2. `index.structureReady` 时按 `index.revision:query:recentPaths` 缓存 `graphData()` 与 `graphPersonalization` 结果（30 轮迭代的 PageRank 式传播，种子为最近读取路径与同名组件路径），避免重复计算。
3. `personalizeHits` 按 `score * (1 + 0.2 * recentBoost + 0.15 * graphBoost)` 重排，并在 `scoreBreakdown.context` 中记录 `recent` 与 `graph`。
4. `cursorPage` 依据 `signature(args, mode, query)` 与 `revision` 校验游标一致性：参数不匹配抛 `INVALID_SEARCH_CURSOR`，结果已变化抛 `STALE_SEARCH_RESULT`；`requestedHitCount` 多取一条用于判断 `nextCursor`。
5. `presentHits` 通过 `computeRef` → `hashFileContent` → `refForCurrentFile` 为每个命中生成 `ref`；`refForCurrentFile` 将 `expectedHash` 与索引 `contentHash` 比对（大文件用前 16MiB 的 `prefixHash`），不一致抛 `STALE_SEARCH_RESULT`。
6. 返回 JSON 含 `hits`、`nextCursor`、`indexStatus`、`coverage`（`code: 'complete'`、`watcher`、`backgroundError`、结构覆盖信息）、`timing.totalMs`。

---

## 6. `codewiki_read` 与引用协议

`codewiki_read` 接受 `ref` 或 `file_path`（+ `offset`、`limit`）：

- `ref` 分支：远程调用抛 `REMOTE_REF_UNSUPPORTED`；本地经 `resolveSearchRef` 解码 base64url JSON（`{ v: 1, path, line, endLine, hash }`），校验版本/路径/行号窗口（≤ 2000 行）/64 位 hex 哈希，再校验工作区边界（`PATH_OUTSIDE_WORKSPACE`）与当前文件 SHA-256 `fullHash`（不一致抛 `STALE_SEARCH_RESULT`），映射为 `{ file_path, offset, limit }` 调用 `originalRead.execute`。
- `file_path` 分支：直接透传给 `originalRead.execute`，缺少两者抛 `INVALID_READ_ARGUMENTS`。
- 两条分支均调用 `recordRead`，把读取路径写入 `contextSignals`，影响后续搜索的个性化排序。
- `output.render` 特殊处理：原生 `read` 的渲染依赖 `args.file_path` 与请求 `limit`，因此 `ref` 调用时用 `value.path` 与 `searchRefWindow(args.ref)` 回填，避免渲染报错或丢失 `Output capped` 提示。
- `presentCall` / `presentResult` / `resolveHost` 委托给原始 `read`，保持宿主 UI 呈现一致。

---

## 7. 错误码与降级语义

| 错误码 | 触发条件 | 含义 |
| --- | --- | --- |
| `SEARCH_DISABLED` | `searchEnabled === false` | 搜索/读取工具被停用 |
| `WORKSPACE_UNAVAILABLE` | 无会话工作区 | 无法确定索引根目录 |
| `EMPTY_QUERY` | 查询为空 | 参数错误 |
| `SEMANTIC_DISABLED` | `mode = 'semantic'` | 语义索引尚未启用 |
| `READ_UNAVAILABLE` / `GREP_UNAVAILABLE` | 未捕获原始 `read` / `grep` | 宿主工具缺失 |
| `PATH_OUTSIDE_WORKSPACE` | 路径越界 | 安全边界校验 |
| `SOURCE_ENUMERATION_FAILED` | `rg --files` 超时/超限/异常退出 | 文件枚举失败 |
| `INDEX_WAIT_TIMEOUT` | 索引就绪超时 | `code` + `exact`/`auto` 回退原生 grep（`status: building`） |
| `INDEX_NOT_READY` | 远程 `wiki`/`both`、结构分析失败等 | 索引不具备能力或分析超时 |
| `ABORTED` | 结构分析等待被取消 | 调用方 signal 取消 |
| `INVALID_SEARCH_CURSOR` / `STALE_SEARCH_RESULT` | 游标签名/修订不匹配、文件哈希变化 | 防止分页错乱与陈旧读取 |
| `INVALID_SEARCH_REF` / `REMOTE_REF_UNSUPPORTED` | ref 格式非法 / 远程使用本地 ref | 引用协议校验 |

**核心不变量**：`exact`、`regex` 与结构模式绝不把过时或局部结果当作完整结果返回；任何截断、未覆盖、超时场景要么回退原生 grep 并显式标注 `coverage.incomplete` / `indexStatus`，要么抛出明确错误码。

---

## 8. 配置与运行依赖

| 配置项 | 来源 | 默认值 | 影响 |
| --- | --- | --- | --- |
| `searchEnabled` | `index.js::liveConfig` | `false`（`=== true` 才启用） | 是否安装搜索工具并允许执行 |
| `searchIndexWaitMs` | `index.js::liveConfig` | `5000`（下限 1） | 索引/结构分析等待超时 |
| `semanticEnabled` | `index.js::liveConfig` | `false`（`=== true` 才启用） | 语义检索开关（`semantic` 模式默认不可用） |
| `nativeEnginePython` | `index.js::liveConfig` / `cordis.patch.yml` | 空 → `DSH_CODEWIKI_PYTHON` → `python` | 结构分析器解释器 |
| `DSH_PROFILE_DIR` | 环境变量 | `~/.dsh` | 缓存根目录定位 |
| `DSH_CODEWIKI_PYTHON` | 环境变量 | `python` | 结构分析器解释器回退 |

运行依赖包括 Node.js `>=24.9.0`（`package.json` 的 `engines`，提供 `node:sqlite` 的 `DatabaseSync` 与 `path.matchesGlob`）、`@vscode/ripgrep`、`lib/engine/process-tree.js`、`lib/compiled-wiki.js`、`lib/engine/python/fsoft_runtime.py`（`_store_lock` 跨进程断点锁），以及 `lib/search` 目录下的 `refs.js`、`rank.js`、`cursor.js`、`signals.js`、`analyzer.js`。宿主安装/打包方式见 `cordis.patch.yml` 与 [fsoft-engine_update_record_and_packaging.md](fsoft-engine-update-record-and-packaging.md)。

---

## 9. 数据流总览

```mermaid
sequenceDiagram
  participant Agent as DSH Agent
  participant Tool as codewiki_search
  participant Idx as WorkspaceIndex
  participant FSoft as FSoft 结构分析
  participant Rank as rank/cursor/refs
  participant Host as 原生 grep / read
  participant Sig as contextSignals

  Agent->>Tool: codewiki_search(query, mode, corpus, path)
  Tool->>Tool: 校验参数、解析 scope、判定 corpus
  alt 直接原生路径 / 回退条件
    Tool->>Host: originalGrep.execute(pattern, path, include)
    Host-->>Tool: matches + incomplete
    Tool->>Rank: cursorPage + computeRef
    Tool-->>Agent: JSON hits + nextCursor + coverage
  else 本地索引路径
    Tool->>Idx: startWatching + reconcile()
    Idx->>Idx: rg --files → 增量更新 files/fts
    opt 结构模式 / auto 标识符
      Tool->>FSoft: analyzeWorkspace(repo)
      FSoft->>FSoft: _store_lock 跨进程排他锁
      FSoft-->>Tool: components + calls + coverage
      Tool->>Idx: replaceStructure(analysis)
    end
    Tool->>Idx: searchSymbol/searchExact/searchLexical/searchReferences
    Idx-->>Tool: rawHits + contentHash
    Tool->>Rank: rrfFuse(权重: code 1~2, wiki 5)
    Tool->>Sig: recent(agent) / version(agent)
    Tool->>Rank: graphPersonalization + personalizeHits + cursorPage
    Tool->>Rank: refForCurrentFile(expectedHash, fullHash)
    Tool-->>Agent: JSON hits + nextCursor + indexStatus + coverage
  end
  Agent->>Tool: codewiki_read(ref)
  Tool->>Rank: resolveSearchRef(hash 校验)
  Tool->>Host: originalRead.execute(mapped)
  Host-->>Tool: 文件内容
  Tool->>Sig: record(agent, workspace, path)
  Tool-->>Agent: 文件内容
  Host-->>Sig: fs/observed(read, present) 同样记录路径
```
