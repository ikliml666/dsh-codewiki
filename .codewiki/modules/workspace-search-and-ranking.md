---
title: Workspace_Search_and_Ranking 工作区搜索与排序
type: module
source_files:
  - lib/search/analyzer.js
  - lib/search/cursor.js
  - lib/search/rank.js
  - lib/search/refs.js
  - lib/search/signals.js
  - lib/search/store.js
  - lib/search/tools.js
tags: []
generated_by: fsoft-native
fsoft_page: Shared_Foundation,_Artifact_State,_and_Workspace_Services/Workspace_Search_and_Ranking.md
---
# Workspace_Search_and_Ranking 工作区搜索与排序

## 简介与定位

`Workspace_Search_and_Ranking` 是 `@ikliml666/dsh-codewiki` 插件中面向 DSH 会话的本地代码与 Wiki 检索子系统。它把宿主原生 `grep` / `read` 工具包装为一对受索引约束、带新鲜度校验和稳定引用的工具 `codewiki_search` 与 `codewiki_read`，使 Agent 在会话中既能快速定位符号与文本，又能确保读取到的内容来自当前工作区的真实文件且未过期。

模块的入口由 `index.js::installSearchTools` 在插件启动时按需动态加载（`searchEnabled !== false` 时生效），并为每个 Agent 注入工具注册。核心实现分布在 `lib/search/` 下的 7 个 JavaScript 文件：

| 文件 | 主要职责 |
| --- | --- |
| `lib/search/tools.js` | 工具工厂 `createSearchTools`、`defaultWorkspaceOf`、`onAbort`，负责查询编排、原生回退、引用生成与读取 |
| `lib/search/store.js` | `WorkspaceIndex`：SQLite FTS5 索引、文件枚举、增量对账、监听与结构化查询 |
| `lib/search/analyzer.js` | `analyzeWorkspace`：启动 Python 结构分析器生成组件/调用图 |
| `lib/search/rank.js` | `graphPersonalization`、`personalizeHits`、`rrfFuse`：调用图个性化与 RRF 融合排序 |
| `lib/search/signals.js` | `createContextSignals`：按 Agent 记录近期读取路径，作为排序上下文信号 |
| `lib/search/cursor.js` | `cursorPage`、`requestedHitCount`：签名化、带版本校验的分页游标 |
| `lib/search/refs.js` | `encodeSearchRef`、`resolveSearchRef` 等：基于 SHA-256 的可验证搜索引用 |

## 架构总览

```mermaid
flowchart TB
  subgraph Host["DSH 宿主与插件入口"]
    A["index.js::apply"]
    B["index.js::installSearchTools"]
    C["DSH 原生 read / grep 工具"]
    D["Agent 会话与 fs/observed 事件"]
  end

  subgraph Tools["工具编排层 lib/search/tools.js"]
    E["createSearchTools"]
    F["codewiki_search.execute"]
    G["codewiki_read.execute"]
    H["nativeSearch / nativeTargets"]
    I["presentHits / computeRef"]
  end

  subgraph Index["索引与结构层"]
    J["WorkspaceIndex<br/>lib/search/store.js"]
    K["rg --files 枚举 + SQLite FTS5<br/>files_trigram / files_fts / components / calls"]
    L["analyzeWorkspace<br/>lib/search/analyzer.js"]
    M["lib/engine/python/search_index.py"]
  end

  subgraph Rank["排序、信号、分页与引用"]
    N["rrfFuse / graphPersonalization / personalizeHits<br/>lib/search/rank.js"]
    O["createContextSignals<br/>lib/search/signals.js"]
    P["cursorPage / requestedHitCount<br/>lib/search/cursor.js"]
    Q["encodeSearchRef / resolveSearchRef<br/>lib/search/refs.js"]
  end

  A --> B
  B --> E
  D --> B
  D --> O
  E --> F
  E --> G
  F --> J
  F --> H
  F --> N
  F --> P
  F --> I
  H --> C
  G --> C
  G --> Q
  I --> Q
  J --> K
  J --> L
  L --> M
  N --> O
  F --> O
  P --> O
```

### 设计原则

1. **新鲜度优先**：精确、正则与结构模式绝不把过期或截断的结果当作完整结果返回；命中在返回前通过 `hashFileContent` 复核文件内容哈希，文件变化即报 `STALE_SEARCH_RESULT`。
2. **双重语料**：`corpus` 支持 `code`、`wiki`、`both`。当工作区存在已编译 CodeWiki（`hasCompiledWiki`）时默认 `both`，且融合排序中 Wiki 首位命中使用权重 `WIKI_FUSION_WEIGHT = 5`，优先于代码符号与精确命中组合。
3. **原生回退**：远程宿主、正则模式、显式窄范围、短精确查询、索引等待超时、存在截断文件或范围未被覆盖时，回退到捕获的 DSH 原生 `grep`，并如实标注 `indexStatus` 与 `coverage`。
4. **事件循环友好**：文件哈希与读取分块进行并每块 `setImmediate` 让出事件循环，避免大文件阻塞 DSH 主线程；所有异步 I/O 在 SQLite `BEGIN IMMEDIATE` 之前完成，避免事务交错。
5. **取消隔离**：结构分析 `structurePromise` 在索引上共享，不绑定首个调用方的 `signal`；每个调用仅取消自己的等待，避免跨 Agent 取消连坐。取消与超时均通过 `terminateProcessTree` 终止子进程树。

## 子模块概览

详细的组件职责、数据结构与流程见以下子模块文档：

- [Workspace_Search_and_Ranking_tools](workspace-search-and-ranking-tools.md)：`codewiki_search` / `codewiki_read` 工具编排、查询路由与原生回退。
- [Workspace_Search_and_Ranking_ranking_pagination_and_refs](workspace-search-and-ranking-ranking-pagination-and-refs.md)：排序融合、上下文信号、分页游标与搜索引用校验。

索引与结构分析层（`lib/search/store.js` 与 `lib/search/analyzer.js`）直接在本页「索引与结构分析层」一节中说明。

## 索引与结构分析层

### `WorkspaceIndex`（`lib/search/store.js`）

`WorkspaceIndex` 是每个「工作区 × 语料」一份的本地索引实例，由 `createSearchTools::indexFor` 以键 `` `${corpus}\0${workspace}` `` 缓存复用。缓存目录为 `cacheRoot/sha256(root::corpus)`，Windows 下工作区根先转小写再参与哈希；数据库文件为 `index.sqlite`，使用 `PRAGMA journal_mode = WAL` 与 `SCHEMA_VERSION = 2`。打开时若 `user_version` 不是 `0` 或 `2`、或 SQLite 打开报错，则将 `index.sqlite` 及 `-wal`/`-shm` 隔离到 `.corrupt-<时间戳>-<随机>` 后重建。

表结构：

| 表 / 索引 | 用途 |
| --- | --- |
| `files` | `path`、`content`、`content_hash`、`size`、`mtime_ms`、`ctime_ms`、`truncated`；单文件索引上限 `MAX_FILE_BYTES = 16 MiB`，超限仅保留前 16MiB 并标记 `truncated = 1` |
| `files_trigram` | FTS5 `tokenize='trigram'`，用于精确子串预筛（查询长度 ≥ 3 字符） |
| `files_fts` | FTS5 `tokenize='unicode61'`，用于拉丁词法 BM25 检索 |
| `components` | 结构分析产物：`id`、`name`、`component_type`、`path`、`start_line`、`end_line`、`language`，带 `components_name` 索引 |
| `calls` | 调用图：`caller`、`callee`、`call_line`、`is_resolved`，带 `calls_callee` 索引 |

**文件枚举与读取**：`walkSources` 调用 `@vscode/ripgrep` 的 `rg --files --null`（Electron 下将 `.asar` 替换为 `.asar.unpacked`），带 30 秒超时、64MiB stdout 上限与 1MiB stderr 上限，超时或超限通过 `terminateProcessTree` 终止进程树并抛 `SOURCE_ENUMERATION_FAILED`。随后 `lstat` 过滤非普通文件并按 POSIX 路径排序。`walkWikiSources` 则枚举工作区根 `CodeWiki.md` 与 `.codewiki/` 下满足 `isVisibleWikiPath` 的可见 Markdown 文件，跳过 `_` 开头的目录与符号链接。

`readSourceFile` 在 `open` 后重新 `stat` 取真实大小（避免枚举与读取间文件增长导致漏标截断），按上限读取，遇到 NUL 字节视为二进制返回 `null`，并返回基于实际读取内容计算的 SHA-256 `contentHash` 与 `truncated` 标记。

**增量对账 `reconcile` / `reconcileNow`**：

```mermaid
flowchart TD
  A["reconcile()"] --> B{"watcher active 且已对账<br/>且非 dirty 且 30s 内全量对账?"}
  B -->|是| C["返回 coverage: watcher"]
  B -->|否| D["reconcileNow()"]
  D --> E["walkSources / walkWikiSources"]
  E --> F["按 size/mtimeMs/ctimeMs 对比已有记录<br/>仅读取变化文件（全部异步 I/O）"]
  F --> G["BEGIN IMMEDIATE 事务<br/>删除过期行 + 同步 files / files_trigram / files_fts"]
  G --> H{"changed?"}
  H -->|是| I["structureReady = false; revision += 1"]
  H -->|否| J["保持结构缓存"]
  I --> K["hasReconciled = true; 更新 lastFullReconcile"]
  J --> K
  K --> L["dirty = changeVersion !== startedVersion"]
```

所有异步 I/O 均在 `BEGIN IMMEDIATE` 之前完成，避免同连接上的结构写入或查询与事务交错；失败时 `ROLLBACK`。`reconcile()` 并发复用同一个 `this.reconciling` Promise。

**结构注入 `replaceStructure(analysis)`**：在事务中清空并重写 `calls` 与 `components`，设置 `structureCoverage = analysis.coverage`、`structureReady = true` 并递增 `revision`。`graphData()` 把组件 `id` 映射到 `path`，只保留 `is_resolved = 1` 且两端均有组件的调用边，输出 `{ components, calls }` 供 `graphPersonalization` 使用。

**查询方法**：

| 方法 | 实现 |
| --- | --- |
| `searchSymbol(name, limit, scope)` | `components` 中精确匹配 `name`，关联 `files.content_hash` 取片段，标记 `kind: 'definition'`、分数 2 |
| `searchReferences(name, limit, scope)` | 已解析调用边反查调用方，标记 `kind: 'reference'`、分数 2；同时统计未解析调用中名字后缀匹配 `name` 的 `unresolved` 数量作为覆盖提示 |
| `searchExact(query, limit, scope)` | 长度 < 3 时全表扫描；否则用 `files_trigram MATCH "query"` 预筛，再逐行 `includes(query)` 精确过滤 |
| `searchLexical(query, limit, scope)` | 含汉字时委托 `searchCjkLexical`；否则提取 Unicode 词元以 `OR` 连接查询 `files_fts`，按 `bm25` 排序并给 `1/(index+1)` 递减分数 |
| `searchCjkLexical(query, limit, scope)` | 将汉字串拆为单字与相邻二元组、ASCII 词元转小写；仅对可安全预筛（纯汉字或 ASCII 小写）且 token 数 ≤ 400 时用 `LIKE ... ESCAPE` 预筛候选集，否则全表扫；在候选行上按命中 token 比例打分排序 |
| `coversScope(relativePath)` / `truncatedFiles()` / `lineSnippet()` | 范围覆盖检查、截断文件计数、带行缓存的片段提取 |

**文件系统监听**：`watchEventRelevant(rawFilename)` 过滤不相关事件（文件名 `null` 时保守标脏）。`code` 语料忽略 `.git`、`.codewiki`、`node_modules` 首段的写入，避免自动提交与依赖安装洪峰触发全仓对账；`wiki` 语料仅关注 `CodeWiki.md`、`.codewiki` 目录及可见路径（忽略 `_` 前缀段与非 Markdown 文件）。`startWatching` 使用 `fs.watch(root, { recursive: true })`，相关事件使 `changeVersion += 1` 与 `dirty = true`，300ms 防抖后触发 `reconcile()`（仅在 `isEnabled()` 为真时）；不支持递归监听的平台降级为 `metadata-only`。`stopWatching` 与 `close`（先 `PRAGMA wal_checkpoint(TRUNCATE)` 再切回 `DELETE` 并关闭数据库）负责资源回收。

**路径工具**：`normalizeWorkspace` 规范化工作区（Windows 下把 `/C/...` 转为 `C:/...` 再 `path.resolve`），`toPosixPath` 统一路径分隔符，`resolveSearchScope` 校验 `path` 越界并抛出 `PATH_OUTSIDE_WORKSPACE`，`matchesScope` 按目录前缀与 `path.matchesGlob` 判断命中是否在范围内。

### `analyzeWorkspace`（`lib/search/analyzer.js`）

`analyzeWorkspace({ workspace, python, signal, timeoutMs = 5000 })` 通过 `spawn` 启动 Python 结构分析器 `lib/engine/python/search_index.py --repo <workspace>`（入口由 `pluginRoot` 解析，属于 [Python_Engine_Runtime](python-engine-runtime.md)）。解释器选择顺序为传入 `python`（来自 `nativeEnginePython`）→ `DSH_CODEWIKI_PYTHON` → `'python'`，环境变量固定 `PYTHONIOENCODING=utf-8`、`PYTHONUTF8=1`、`CODEWIKI_NO_KEYRING=1`，非 Windows 平台以 `detached` 启动以便终止整个进程组。

Promise 内跟踪 `stdout`、`stderr`（保留尾部 8000 字符）、`settled` 与 `stopMessage`：

- `signal` 中止或超时（`timeoutMs`，默认 5000ms）时调用 `stop(message)`，通过 `terminateProcessTree(child.pid, { graceMs: 500 })` 终止进程树后以 `ABORTED: 代码索引分析已取消` 或 `INDEX_NOT_READY: FSoft 分析超过 <timeoutMs>ms，请稍后重试` 拒绝，终止失败时附加原因。
- 启动失败报 `INDEX_NOT_READY: 无法启动 FSoft 分析器`；非零退出码报 `INDEX_NOT_READY: FSoft 分析退出码 <code>` 并附 stderr。
- 成功时解析 stdout JSON，要求 `schemaVersion === 1` 且 `components`、`calls` 均为数组，否则报 `INDEX_NOT_READY: FSoft 分析结果无效`。

在 `tools.js::structureFor` 中，分析 Promise 缓存在 `index.structurePromise` 上供所有调用方共享，结果经 `index.replaceStructure(analysis)` 写入索引；每个调用用自己的 `exec.signal` 仅取消等待，避免跨 Agent 取消连坐。分析失败若以 `INDEX_NOT_READY` 开头，`codewiki_search` 会降级为精确索引结果并标记 `indexStatus: 'degraded'`。

## 核心检索流程

```mermaid
sequenceDiagram
  participant Agent as Agent 会话
  participant Search as codewiki_search
  participant Index as WorkspaceIndex
  participant Analyzer as Python 结构分析器
  participant Grep as DSH 原生 grep
  participant Rank as rank.js / cursor.js / refs.js

  Agent->>Search: execute(query, mode, corpus, path, include, limit, cursor)
  Search->>Search: 解析 regex: 前缀 / 检查 searchEnabled / 解析工作区与 scope
  alt 需要原生回退（host、regex、窄范围、短精确、超时、截断、覆盖不足）
    Search->>Grep: originalGrep.execute(pattern, path, include)
    Grep-->>Search: matches / incomplete
    Search->>Rank: cursorPage(hits, args, mode, query, revision)
    Search->>Rank: computeRef -> hashFileContent -> refForCurrentFile
  else 本地索引路径
    Search->>Index: indexFor(workspace, code|wiki) + reconcile()
    opt 符号或标识符自动模式
      Search->>Analyzer: analyzeWorkspace(workspace, python, signal, timeoutMs)
      Analyzer-->>Index: replaceStructure(components, calls)
    end
    Search->>Index: searchSymbol / searchExact / searchLexical / searchReferences
    Search->>Rank: rrfFuse(sets, wanted)
    Search->>Rank: graphPersonalization + personalizeHits(recentPaths, graphScores)
    Search->>Rank: cursorPage(ranked, args, mode, query, revision)
    Search->>Rank: presentHits -> computeRef(hash 复核)
  end
  Search-->>Agent: JSON(hits, nextCursor, indexStatus, coverage, timing)
```

### 查询模式与路由

`SEARCH_PARAMETERS` 定义的 `mode` 包括 `auto`、`exact`、`regex`、`symbol`、`references`、`semantic`；`semantic` 会直接抛出 `SEMANTIC_DISABLED`。`auto` 模式下 `regex:` 前缀切换为正则模式，合法标识符且长度 ≥ 3 时触发结构分析并做符号 + 精确（以及 `both` 下的 Wiki 精确）三路 RRF 融合；非标识符走词法检索（中文自动切换为 CJK 二元组打分）。

| 场景 | 路径 | `indexStatus` |
| --- | --- | --- |
| 远程宿主 `exec.host`、正则、显式文件/点开头目录、长度 < 3 的精确查询 | 原生 `grep` | `remote-bypass` / `fallback` |
| 索引等待超时且 `code` + `exact`/`auto` | 原生 `grep` | `building` |
| 存在 `truncated` 文件且 `exact`/`auto` | 原生 `grep` | `fallback` |
| `scope.path` 未被索引覆盖且 `exact`/`auto` | 原生 `grep` | `null`（不标降级） |
| 正常索引命中 | 本地 SQLite | `ready` |
| 结构分析失败但 `INDEX_NOT_READY` 可降级 | 本地索引 + 精确 | `degraded` |

## 读取与引用闭环

`codewiki_read` 接受 `ref` 或 `file_path` / `offset` / `limit`。使用 `ref` 时先经 `resolveSearchRef` 解码 base64url JSON、校验版本/路径/行号窗口/64 位十六进制 SHA-256，再校验路径未越出工作区并对当前文件重新哈希比对；不一致即拒绝读取。其 `render` 包装会利用 `searchRefWindow(ref)` 回填 `file_path`、`offset`、`limit`，确保原生 `read` 的输出渲染与字节截断提示正确。读取成功后通过 `contextSignals.record` 记录近期访问路径，用于后续个性化排序。

```mermaid
flowchart LR
  A["搜索命中 hit"] --> B["hashFileContent<br/>分块 SHA-256 + setImmediate"]
  B --> C["refForCurrentFile<br/>PATH_OUTSIDE_WORKSPACE / STALE_SEARCH_RESULT 校验"]
  C --> D["encodeSearchRef<br/>base64url(v,path,line,endLine,hash)"]
  D --> E["codewiki_read(ref)"]
  E --> F["resolveSearchRef + 重新哈希比对"]
  F --> G["originalRead.execute"]
  G --> H["contextSignals.record"]
```

## 错误码与降级语义

| 错误码 | 触发条件 | 含义 |
| --- | --- | --- |
| `SEARCH_DISABLED` / `READ_UNAVAILABLE` / `GREP_UNAVAILABLE` | 配置关闭或未捕获宿主工具 | 工具不可用 |
| `WORKSPACE_UNAVAILABLE` | 会话缺少 `cwd` | 无法定位工作区 |
| `PATH_OUTSIDE_WORKSPACE` | `path` 或 `ref` 解析越界 | 安全边界拒绝 |
| `INVALID_SEARCH_CURSOR` / `STALE_SEARCH_RESULT` | 游标签名/偏移无效、分页期间修订号或文件哈希变化 | 需重新搜索 |
| `INVALID_SEARCH_REF` | `ref` 版本、路径、行号或 hash 不合法 | 无效引用 |
| `INDEX_NOT_READY` / `INDEX_WAIT_TIMEOUT` | 分析器无法启动、超时、分析失败或结果 schema 不合法 | 索引不可用，按模式回退 |
| `ABORTED` | 会话取消或分析超时终止 | 等待或分析被取消 |
| `SOURCE_ENUMERATION_FAILED` | `rg --files` 超时、输出超限或启动失败 | 源枚举失败 |
| `SEMANTIC_DISABLED` / `REMOTE_REF_UNSUPPORTED` | 语义模式或远程 ref | 不支持的操作 |

## 与其他模块的关系

- **插件入口与生命周期**：工具注册、工作区解析与 `fs/observed` 监听由 Extension_Entry_and_Lifecycle 中的 `index.js::installSearchTools` 提供；`defaultWorkspaceOf` 是 `workspaceOf` 的独立默认实现。
- **共享基础与产物状态**：Wiki 可见性判定 `hasCompiledWiki`、`isVisibleWikiPath` 见 Top-Level_Library_Artifacts_Jobs_and_Path_Helpers 与 [Shared_Foundation,_Artifact_State,_and_Workspace_Services](shared-foundation-artifact-state-and-workspace-services.md)。
- **引擎与 Python 运行时**：`terminateProcessTree` 来自 [Engine_JavaScript_Runtime_Planning_and_Quality_Pipeline](engine-javascript-runtime-planning-and-quality-pipeline.md) 的 `LLM_and_Native_Runtime_Bridges`；Python 分析入口 `lib/engine/python/search_index.py` 属于 [Python_Engine_Runtime](python-engine-runtime.md)。
- **构建与配置**：`package.json` 声明 `@vscode/ripgrep` 与 Node `>=24.9.0`，`package.json::dsh.bundle.patch` 指向 `cordis.patch.yml`，相关说明见 Build_Packaging_and_Configuration。

### 配置与环境变量

- `codewiki.searchEnabled`：关闭后工具不注册且执行时抛出 `SEARCH_DISABLED`。
- `codewiki.nativeEnginePython`：传递给 `analyzeWorkspace` 的 Python 解释器；回退顺序为 `DSH_CODEWIKI_PYTHON` → `'python'`（`cordis.patch.yml`）。
- `codewiki.searchIndexWaitMs`：索引等待、结构分析超时与工具等待超时（默认 `5000` ms）。
- `DSH_PROFILE_DIR`：`defaultCacheRoot()` 决定索引缓存位置，默认 `~/.dsh/cache/codewiki-search`，按工作区与语料 SHA-256 分目录存放 `index.sqlite`（WAL 模式，`SCHEMA_VERSION = 2`，不兼容版本隔离到 `.corrupt-*`）。
