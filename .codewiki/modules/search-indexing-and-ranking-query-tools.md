---
title: 查询工具层：codewiki_search 与 codewiki_read
type: module
source_files:
  - lib/search/tools.js
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_intelligence_and_analyzer_validation/Search_indexing_and_ranking/Search_indexing_and_ranking_query_tools.md
---
# 查询工具层：codewiki_search 与 codewiki_read

本模块是工作区搜索能力的**对外工具面**，由 `lib\search\tools.js` 实现，核心工厂为 `createSearchTools(options)`，并导出工作区解析辅助函数 `defaultWorkspaceOf(exec)`。它把本地索引、结构分析、上下文信号、排序融合、游标分页、搜索引用与 DSH 宿主原生 `grep`/`read` 工具编排成两个注册到宿主的 bound 工具：`codewiki_search` 与 `codewiki_read`。

设计目标是：让 Agent 在会话中通过新鲜度受检的本地索引检索代码与已编译 Wiki，用带内容哈希的 `ref` 精确回读命中行；在索引未就绪、文件截断、范围未覆盖或短词/正则场景下透明回退到原生 `grep`，并且**绝不把陈旧或不完整的结果伪装成完整结果**。关于索引结构、引用编码、排序信号与分页算法的细节，分别参见同级文档 [本地索引与结构](search-indexing-and-ranking-local-index-and-structure.md)、[搜索引用与游标](search-indexing-and-ranking-refs-and-cursor.md)、[排序与上下文信号](search-indexing-and-ranking-ranking-and-signals.md)，总览见 [Search_indexing_and_ranking](search-indexing-and-ranking.md)。

---

## 1. 架构与依赖关系

```mermaid
flowchart LR
  HOST["DSH 宿主入口 installSearchTools (index.js)"]
  CFG["插件配置 Config (index.js)"]
  API["createSearchTools(options)<br/>lib/search/tools.js"]
  WORK["defaultWorkspaceOf / resolveWorkspace"]
  SEARCH["codewiki_search 工具"]
  READ["codewiki_read 工具"]
  OGREP["宿主原始 grep"]
  OREAD["宿主原始 read"]
  IDX["WorkspaceIndex<br/>store.js"]
  AN["analyzeWorkspace<br/>analyzer.js"]
  PY["FSoft Python 入口 entry.py"]
  CW["hasCompiledWiki / isVisibleWikiPath<br/>compiled-wiki.js"]
  RANK["graphPersonalization / personalizeHits / rrfFuse<br/>rank.js"]
  SIG["createContextSignals<br/>signals.js"]
  CUR["cursorPage / requestedHitCount<br/>cursor.js"]
  REFS["hashFileContent / refForCurrentFile / resolveSearchRef / searchRefWindow<br/>refs.js"]

  HOST --> API
  CFG --> API
  API --> WORK
  API --> SEARCH
  API --> READ
  SEARCH --> OGREP
  SEARCH --> IDX
  SEARCH --> AN
  SEARCH --> CW
  SEARCH --> RANK
  SEARCH --> SIG
  SEARCH --> CUR
  SEARCH --> REFS
  READ --> OREAD
  READ --> REFS
  READ --> SIG
  AN --> PY
```

### 1.1 宿主接入与配置

工具层本身不直接向宿主注册，而是由 `index.js` 中的 `installSearchTools(ctx, config)` 负责装配（详见 [Extension_command_and_job_entrypoints](extension-command-and-job-entrypoints.md)）：

- 当 `searchEnabled === false` 时直接返回，不加载 `lib/search/tools.js`。
- 从宿主可见工具层解析原始 `read` 与 `grep`（包含 `registry.visible(agent)` 兼容 PTC root 仅返回 `run_code` 的情况），二者缺一则不安装。
- 为每个 agent 注入一次 `createSearchTools`，共享跨 agent 的 `indexes: Map`、`contextSignals` 与 `runtimes`；传入 `workspaceOf`（优先 `workingDirectory.get(session)`，回退 `session.header.cwd`）和 `closeIndexes: false`，由宿主在 dispose 阶段统一关闭索引。
- 监听 `fs/observed` 事件（`exec.name === 'read'` 且 `info.kind === 'present'`），把 `target.displayPath` 记入 `contextSignals.record(exec.agent, cwd, target.displayPath)`，作为“最近读取”个性化信号。

相关配置来自 `index.js::Config`（参见 [Extension_command_and_job_entrypoints](extension-command-and-job-entrypoints.md) 与 [cordis.patch.yml](build-patch-manifest-and-environment-configuration.md)）：

| 配置键 | 默认值 | 在本模块中的作用 |
| --- | --- | --- |
| `searchEnabled` | `true` | 关闭时 `codewiki_search` 与 `codewiki_read` 均抛 `SEARCH_DISABLED` |
| `searchIndexWaitMs` | `5000` | `indexFor` 与结构分析 `structureFor` 的等待预算；超时触发 `INDEX_WAIT_TIMEOUT` 或原生 grep 降级 |
| `nativeEnginePython` | `''` | 透传给 `analyzeWorkspace({ python })` 选择 FSoft Python 解释器 |
| `semanticEnabled` | `false` | 语义检索预留开关；本模块对 `mode: 'semantic'` 统一抛 `SEMANTIC_DISABLED` |

打包与运行环境见 [package.json](build-patch-manifest-and-environment-configuration.md)：`node >= 24.9.0`（本模块依赖递归 `fs.watch` 与 `path.matchesGlob`），依赖 `@deepseek-ai/schemastery` 与 `@vscode/ripgrep`，`dsh` 版本范围 `>=0.2.0-rc.0 <0.5.0-0`；bundle patch 见 [cordis.patch.yml](build-patch-manifest-and-environment-configuration.md)。

### 1.2 工厂选项与内部状态

`createSearchTools(options = {})` 接受以下注入点，便于测试与宿主定制：

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `config` | `{}` | 通过 `configValue(name)` 读取；兼容 schemastery 对象（`typeof value.get === 'function'` 时调用 `get()`）与普通对象 |
| `cacheRoot` | `defaultCacheRoot()` | SQLite 索引缓存根目录：`DSH_PROFILE_DIR/cache/codewiki-search`，否则 `os.homedir()/.dsh/cache/codewiki-search` |
| `originalRead` / `originalGrep` | `undefined` | 宿主原生 `read` / `grep` 工具；缺失时对应功能分别抛 `READ_UNAVAILABLE` / `GREP_UNAVAILABLE` |
| `analyzeWorkspace` | `./analyzer.js::analyzeWorkspace` | 结构分析执行器 |
| `indexes` | `new Map()` | 跨 agent 共享的索引缓存，键为 `` `${corpus}\0${workspace}` `` |
| `contextSignals` | `createContextSignals()` | 最近读取路径解释器 |
| `workspaceOf` | `defaultWorkspaceOf` | 从 `exec` 解析工作区根路径 |
| `indexFactory` | 未设置 | 自定义 `WorkspaceIndex` 构造，签名 `(workspace, cacheRoot, corpus)` |
| `closeIndexes` | `true` | `dispose()` 时是否真正关闭并清空 `indexes` |

`indexFor(workspace, corpus)` 为惰性构造入口：首次调用时创建 `WorkspaceIndex` 并 `startWatching()`；若 `watchStatus === 'active'` 则等待 5ms 给 watcher 事件投递窗口，随后 `reconcile()` 保证查询前的数据新鲜度。

---

## 2. 核心组件职责

### 2.1 `defaultWorkspaceOf(exec)`

```javascript
const cwd = exec.agent?.session?.header?.cwd
if (!cwd) throw new Error('WORKSPACE_UNAVAILABLE: 当前工具调用没有会话工作区')
return normalizeWorkspace(cwd)
```

从当前工具调用的会话头读取工作区目录，经 `normalizeWorkspace`（含 Windows MSYS 盘符 `/e/...` → `E:/...` 归一化）后返回绝对路径；宿主 `installSearchTools` 提供的 `workspaceOf` 会优先查 `workingDirectory.get(session)`。远程执行（`exec.host` 为真）时工作区为 `null`，不会调用该函数。

### 2.2 工具层内部的 `onAbort`（结构分析等待取消）

`structureFor(index, workspace, exec)` 中定义了局部 `onAbort` 监听器，其行为是**只取消当前调用方的等待，不取消共享分析任务**：

- `index.structurePromise` 由首个请求创建，不绑定首个调用方的 `exec.signal`；多个 agent 并发查询共享同一次 `analyzeWorkspace` 调用。
- 创建后立即挂接 `index.structurePromise.catch(() => {})`，避免无等待者时产生 unhandled rejection。
- 若调用方提供 `exec.signal`，则注册 `{ once: true }` 的 `onAbort`，拒绝为 `ABORTED: 代码索引分析等待已取消`，并在 `pending` 完成/失败时移除监听。
- 分析进程本身的取消由 `analyzer.js::analyzeWorkspace` 的 `signal` 与进程树终止负责；宿主 `index.js` 中另有同名的 `onAbort`（杀子进程），二者职责不同。

### 2.3 `codewiki_search` 工具定义

- `name`: `codewiki_search`；`host: 'bound'`；`isConcurrencySafe: () => true`；`resolveHost` 委托 `originalGrep?.resolveHost?.(args, exec)`。
- `parameters` (`SEARCH_PARAMETERS`)：

| 参数 | 类型/约束 | 含义 |
| --- | --- | --- |
| `query` | `string`，必填 | 查询串；空串抛 `EMPTY_QUERY` |
| `mode` | `auto` / `exact` / `regex` / `symbol` / `references` / `semantic` | 默认 `auto`；`query` 以 `regex:` 开头时 `auto` 自动切为 `regex` 并去掉前缀 |
| `corpus` | `code` / `wiki` / `both` | 默认：工作区存在已编译 CodeWiki 时为 `both`（Wiki 命中优先），否则 `code` |
| `path` | `string` | 路径作用域，经 `resolveSearchScope` 校验不得越出工作区 |
| `include` | `string` | glob 过滤，经 `matchesScope` 应用 |
| `limit` | `integer`，1–100 | 单页命中数，默认 20 |
| `cursor` | `string` | `cursorPage` 生成的 base64url 分页游标 |

- `output`: `schema: { type: 'string' }`，`render` 将返回值包装为 `[{ type: 'text', text: String(value) }]`；实际载荷为 JSON 字符串，包含 `hits`、`nextCursor`、`indexStatus`、`coverage`、`timing`。

**`WIKI_FUSION_WEIGHT = 5` 的设计**：在 RRF 融合（`weight / (60 + rank + 1)`）中，Wiki 首位命中权重 5（贡献 `5/61 ≈ 0.082`）需压过代码 `symbol + exact` 双路合并（约 `2/61 + 1/61 = 3/61 ≈ 0.049`），再叠加最近读取/调用图最大加成（×1.35 后约 `0.066`）；低名次 Wiki 命中仍可能被代码双路命中反超，因此该常数只保证**首位 Wiki 命中最高优先**。详见 [排序与上下文信号](search-indexing-and-ranking-ranking-and-signals.md)。

### 2.4 `codewiki_read` 工具定义

- `name`: `codewiki_read`；`host: 'bound'`；`isConcurrencySafe: () => true`；`resolveHost`、`output`、`presentCall`、`presentResult` 均委托宿主原生 `read`。
- 参数：`ref`、`file_path`、`offset`（≥1）、`limit`（1–2000），`additionalProperties: false`。
- `output.render(args, value)`：当以 `ref` 调用时，入参没有原生 `render` 依赖的 `args.file_path` 与 `args.limit`，因此用 `value.path` 和 `searchRefWindow(args.ref)`（解析出 `offset`/`limit`）回填后再调用 `nativeReadOutput.render`，避免报错或丢失 `Output capped` 提示。
- `presentCall(args)`：`args.ref` 存在时返回 `{ card: 'generic', title: 'Read codewiki search reference', kind: 'read' }`；否则透传 `originalRead.presentCall`。

---

## 3. `codewiki_search` 执行流程

```mermaid
flowchart TD
  START["execute(rawArgs, exec)"] --> ENABLED{"searchEnabled === false?"}
  ENABLED -->|是| E1["抛 SEARCH_DISABLED"]
  ENABLED -->|否| NORM["解析 query 与 mode<br/>regex: 前缀自动切 regex"]
  NORM --> EMPTY{"query 为空?"}
  EMPTY -->|是| E2["抛 EMPTY_QUERY"]
  EMPTY -->|否| SEM{"mode === semantic?"}
  SEM -->|是| E3["抛 SEMANTIC_DISABLED"]
  SEM -->|否| WS["exec.host ? workspace = null : resolveWorkspace(exec)<br/>compiledWiki = hasCompiledWiki(workspace)<br/>corpus = args.corpus || both 或 code"]
  WS --> REMOTE{"corpus != code 且 exec.host?"}
  REMOTE -->|是| E4["抛 INDEX_NOT_READY 远程 wiki/both 未启用"]
  REMOTE -->|否| SCOPE["resolveSearchScope(workspace, path, include)<br/>判定 directScope 与 shortExact"]
  SCOPE --> FAST{"原生 grep 快通道?<br/>host 或 regex 或 code 且 directMode 且 directScope 或 shortExact"}
  FAST -->|是| NATIVE["nativeSearch<br/>indexStatus = remote-bypass 或 fallback"]
  FAST -->|否| IDXWAIT["Promise.race indexFor 与 searchIndexWaitMs 超时"]
  IDXWAIT -->|INDEX_WAIT_TIMEOUT 且 code 且 exact/auto| NATIVE_BUILD["nativeSearch status = building"]
  IDXWAIT -->|就绪| TRUNC{"exact/auto 且<br/>code 或 wiki 索引有 truncatedFiles?"}
  TRUNC -->|是| NATIVE_FB["nativeSearch status = fallback"]
  TRUNC -->|否| COVER{"exact/auto 且 scope 存在<br/>且 !index.coversScope?"}
  COVER -->|是| NATIVE_N["nativeSearch status = null"]
  COVER -->|否| BRANCH["按 mode 与 query 形态选择索引检索分支"]
  BRANCH --> RESPOND["respond: 个性化排序 + 游标分页 + presentHits"]
  RESPOND --> OUT["JSON 字符串输出"]
  NATIVE --> OUT
  NATIVE_BUILD --> OUT
  NATIVE_FB --> OUT
  NATIVE_N --> OUT
```

### 3.1 路径范围与原生 grep 快通道

`resolveSearchScope` 给出 `{ path, include, grepPath, active }`，并拒绝越出工作区的 `path`（`PATH_OUTSIDE_WORKSPACE`）。当 `corpus === 'code'` 且存在 `grepPath` 时计算 `directScope`：

- `scope.path.split('/').some(part => part.startsWith('.'))`（命中隐藏目录或文件），或
- `fs.statSync(scope.grepPath).isFile()` 为真，或
- `ENOENT`（路径不存在，交由原生 grep 报错/返回空）。

`directMode = mode === 'exact' || mode === 'auto'`，`shortExact = mode === 'exact' && Array.from(query).length < 3`。满足以下任一条件即直接走 `nativeSearch`，跳过本地索引：

1. `exec.host` 为真（远程工作区无本地索引）；
2. `mode === 'regex'`（本地索引不存储正则匹配能力）；
3. `corpus === 'code'` 且 `directMode` 且（`directScope` 或 `shortExact`）—— 短于 3 字符的精确查询无法利用 trigram FTS 预筛，隐藏目录/单文件/不存在路径也直接交给宿主 `grep` 更准确。

### 3.2 索引就绪、截断与覆盖闸门

本地索引路径的三次确定性降级保证“不返回假完整”：

| 触发条件 | 动作 | `indexStatus` |
| --- | --- | --- |
| `indexFor` 超过 `searchIndexWaitMs` 且 `corpus === 'code'` 且 `mode` 为 `exact`/`auto` | 回退 `nativeSearch` | `building` |
| `mode` 为 `exact`/`auto` 且 `index.truncatedFiles() > 0` 或 `wikiIndex.truncatedFiles() > 0` | 回退 `nativeSearch` | `fallback` |
| `mode` 为 `exact`/`auto` 且 `scope.path` 非空且 `!index.coversScope(scopePath)` | 回退 `nativeSearch` | 无状态参数（原生路径自动填 `fallback` 或 `remote-bypass`） |

非 `exact`/`auto` 模式（如 `symbol`、`references`）在超时时会继续抛 `INDEX_NOT_READY` 或 `ABORTED`，不会静默降级为 grep。

### 3.3 检索分支与 RRF 融合

`wanted = requestedHitCount(args, mode, query)` 在分页时按 `cursor.offset + limit + 1` 多取一条用于判定 `nextCursor`（校验 `signature` 与 `offset`，不匹配抛 `INVALID_SEARCH_CURSOR`）。

| 分支条件 | 检索集合与权重 | 结构分析 |
| --- | --- | --- |
| `mode === 'auto'` 且 `corpus !== 'wiki'` 且 `query` 是标识符（`/^[A-Za-z_$][\w$]*$/`）且长度 ≥ 3 | `index.searchSymbol`（权重 2）+ `index.searchExact`（权重 1）+ 可选 `wikiIndex.searchExact`（权重 5），经 `rrfFuse` | `await structureFor`；若仅 `INDEX_NOT_READY` 失败则记录 `structureError` 并降为 `degraded`，其余错误直接抛出 |
| `mode === 'auto'` 且 `!identifier` | `index.searchLexical`（权重 1）+ 可选 `wikiIndex.searchLexical`（权重 5）`rrfFuse`；无 wiki 索引时直接 `searchLexical` | 否 |
| `mode === 'symbol'` | `index.searchSymbol`；`corpus === 'wiki'` 时退化为 `wikiIndex.searchExact`；可选 Wiki 精确融合（2 vs 5） | 是（`structureFor` 必达） |
| `mode === 'references'` | `index.searchReferences`（返回 `unresolved` 计数写进 `coverage.unresolvedCalls`）；`corpus === 'wiki'` 时退化为 `searchExact`；可选 Wiki 精确融合 | 是 |
| `mode === 'exact'` 或 `auto` 兜底 | `index.searchExact` + 可选 `wikiIndex.searchExact` 融合（1 vs 5） | 否 |

`corpus === 'both'` 时索引选择为 `indexFor(workspace, 'code')` 与 `indexFor(workspace, 'wiki')` 两个独立 `WorkspaceIndex`；`corpus === 'wiki'` 时仅创建 `wiki` 索引（以它作为 `index` 变量），因此 `symbol`/`references` 在纯 wiki 语料下自然退化为精确检索。

### 3.4 `respond` 与个性化排序

`respond(rawHits, coverage = {}, status = 'ready')` 完成从原始命中到工具输出的最后一段：

1. 计算分页修订号 `revision = [index.revision, wikiIndex?.revision, contextSignals.version(exec.agent)].join(':')`；任一索引内容变化或最近读取历史变化都会使旧游标因 `STALE_SEARCH_RESULT` 失效。
2. 若 `index.structureReady`，以 `` `${index.revision}:${query}:${recentPaths.join(',')}` `` 为键缓存 `graphPersonalization(graph.components, graph.calls, recentPaths, query)` 的结果到 `index.graphCache`，避免同一修订号下重复做 30 轮 PageRank 式传播。
3. `personalizeHits(rawHits, { recentPaths, graphScores })` 对分数乘以 `1 + 0.2 * recentBoost + 0.15 * graphBoost`，并把明细写入 `scoreBreakdown.context`。
4. `cursorPage(ranked, args, mode, query, revision)` 切页生成 `nextCursor`。
5. `presentHits` 逐条调用 `computeRef(workspace, hit, hit.contentHash, digests)` 生成 `ref`（同页同文件的 digest 复用），并输出 `path`、`line`、`endLine`、`symbol`、`snippet`、`kind`、`score`、`scoreBreakdown`、`matchedBy`。
6. 返回 `coverage: { code: 'complete', watcher: index.watchStatus, backgroundError, ...coverage }` 与 `timing.totalMs`。

### 3.5 `nativeSearch` 与 `nativeTargets`

`nativeSearch` 不依赖本地索引，直接调用捕获的 `originalGrep.execute(input, exec)`：

- `pattern`：`mode === 'regex'` 时用原始 `args.query`，否则转义正则元字符做字面匹配。
- `nativeTargets` 决定调用目标：
  - `exec.host` 或 `corpus === 'code'` → 单个目标（`undefined` 表示宿主默认范围，或 `scope.grepPath`）。
  - 显式 `path` 作用域 → 只搜该路径；Wiki 路径仅搜其自身，代码目录在 `both` 下也不扩展到根 Wiki。
  - 无路径且 `corpus === 'both'` → `[scope.grepPath, workspace/.codewiki, workspace/CodeWiki.md]`（仅包含实际存在的目标，去重）。
- 每个目标可叠加 `include`；把 `match.path` 相对化为 POSIX 路径（远程 `exec.host` 保留原路径）。
- 过滤：`matchesScope`（当 `scope.active`）、`isVisibleWikiPath`（`corpus === 'wiki'` 时丢弃非可见 Wiki 路径；`both` 时仅对 Wiki 命中应用）。
- 按 `JSON.stringify([hit.path, hit.line, hit.snippet])` 去重；合并各次 `incomplete`；以 `matches` 与 `incomplete` 的 SHA-256 作为 `revision` 交给 `cursorPage`。
- `indexStatus` 优先取传入 `status`（`building`/`fallback`），否则 `exec.host ? 'remote-bypass' : 'fallback'`；`coverage.truncated` 为 `Boolean(page.nextCursor) || matchCount >= 250`。
- 非远程场景对当前页逐条 `computeRef` 补齐 `ref`；`timing.totalMs` 记录耗时。

---

## 4. `codewiki_read` 与搜索引用闭环

```mermaid
sequenceDiagram
  participant Agent as Agent
  participant S as codewiki_search
  participant R as codewiki_read
  participant Refs as refs.js
  participant ORead as 宿主原始 read
  participant Sig as contextSignals

  Agent->>S: codewiki_search(query, mode, corpus, path, limit)
  S->>Refs: computeRef 逐条生成 ref
  Note over S,Refs: hashFileContent + refForCurrentFile<br/>编码 v1/path/line/endLine/hash
  S-->>Agent: JSON hits 含 ref 与 nextCursor
  Agent->>R: codewiki_read(ref)
  R->>Refs: resolveSearchRef(ref, resolveWorkspace(exec))
  Note over R,Refs: 越界检查 PATH_OUTSIDE_WORKSPACE<br/>哈希不符 STALE_SEARCH_RESULT
  Refs-->>R: file_path, offset, limit
  R->>ORead: execute(mapped, exec)
  ORead-->>R: result 含 path 与正文
  R->>Sig: record(exec.agent, workspace, result.path || mapped.file_path)
  R-->>Agent: result 经 output.render 回填窗口
  Agent->>R: codewiki_read(file_path, offset, limit)
  R->>ORead: 透传 mapped 参数
  ORead-->>R: result
  R->>Sig: record 最近读取路径
  R-->>Agent: result
```

- `ref` 路径：`exec.host` 为真时抛 `REMOTE_REF_UNSUPPORTED`（本机搜索引用不能用于远程工作区）；否则 `resolveSearchRef` 校验工作区边界与全文件 SHA-256，随后调用 `originalRead.execute`。这保证了命中之后若文件被改动，读取会显式失败而不是读错行。
- `file_path` 路径：仅透传 `file_path` 与可选 `offset`/`limit`；二者皆无则抛 `INVALID_READ_ARGUMENTS`。
- 两条路径都执行 `recordRead(exec, result.path || mapped.file_path)`，把读取结果路径写入 `contextSignals`，影响后续 `codewiki_search` 的 `recentBoost`、`graphPersonalization` 种子与 `revision`。
- `recordObservation(filePath, exec)` 是供外部（如宿主观察事件）直接写入同一信号通道的公开入口。

关于 `ref` 编解码、大文件前缀哈希与游标校验的细节，参见 [搜索引用与游标](search-indexing-and-ranking-refs-and-cursor.md)。

---

## 5. 生命周期、并发与取消

```mermaid
flowchart TD
  INIT["createSearchTools 创建运行时"] --> REG["注册 search 与 read"]
  REG --> Q1["首个查询触发 indexFor(corpus)"]
  Q1 --> IDXCREATE["new WorkspaceIndex / indexFactory<br/>startWatching + reconcile"]
  Q1 --> Q2["结构查询触发 structureFor"]
  Q2 --> SHARE["共享 index.structurePromise<br/>不绑定首个调用方 signal"]
  SHARE --> ABORT["某调用方 abort<br/>局部 onAbort 仅拒绝自身等待"]
  SHARE --> ANALYZE["analyzeWorkspace 输出 replaceStructure<br/>finally 清空 structurePromise"]
  DISPOSE["runtime.dispose()"] --> STOP["index.stopWatching"]
  STOP --> WAIT["await index.reconciling<br/>Promise.allSettled structurePromise"]
  WAIT --> KEEP{"options.closeIndexes === false?"}
  KEEP -->|是| RETURN["返回, 索引由宿主统一 close"]
  KEEP -->|否| CLOSE["index.close + indexes.clear"]
```

- **索引共享与并发安全**：`indexes` 按 `corpus\0workspace` 复用；`WorkspaceIndex.reconcile()` 自身合并并发对账；`codewiki_search` / `codewiki_read` 均声明 `isConcurrencySafe: () => true`。
- **取消隔离**：`structureFor` 的局部 `onAbort` 只终止等待，不终止共享分析；`pending.then` 的成功与失败分支都会 `removeEventListener`，避免监听器泄漏；`.catch(() => {})` 兜底未等待的拒绝。
- **释放顺序**：`dispose()` 先 `stopWatching()`，再等待进行中的 `reconciling`，以 `Promise.allSettled` 消化所有 `structurePromise`；仅当 `options.closeIndexes !== false` 时才 `close()` 并清空 Map。宿主 `installSearchTools` 传入 `closeIndexes: false`，在 effect 清理钩子中自行关闭共享索引，防止一个 agent 的运行时销毁影响其它 agent。

---

## 6. 错误码与降级矩阵

| 错误码/消息 | 触发位置 | 语义与处理建议 |
| --- | --- | --- |
| `WORKSPACE_UNAVAILABLE` | `defaultWorkspaceOf` / 宿主 `workspaceOf` | 会话无工作区；需在有 cwd 的会话中调用 |
| `SEARCH_DISABLED` / `READ_UNAVAILABLE` / `GREP_UNAVAILABLE` | 工具入口 | 配置停用或宿主未捕获原始工具 |
| `EMPTY_QUERY` / `SEMANTIC_DISABLED` | `search.execute` | 空查询或请求了未启用的语义模式 |
| `PATH_OUTSIDE_WORKSPACE` | `resolveSearchScope`、`refForCurrentFile`、`resolveSearchRef` | 路径或引用越出当前工作区边界 |
| `INDEX_NOT_READY` | 远程 `wiki`/`both`、超时后的结构查询、超时分析器 | 索引未就绪或远程语料不支持；重试或改用 `code` 语料 |
| `INVALID_SEARCH_CURSOR` | `cursorPage` / `requestedHitCount` | cursor 与当前查询参数签名不匹配 |
| `STALE_SEARCH_RESULT` | `cursorPage`、`refForCurrentFile`、`resolveSearchRef` | 分页期间结果变化、返回前复核文件变化或读取时哈希不符；重新搜索 |
| `INVALID_READ_ARGUMENTS` / `REMOTE_REF_UNSUPPORTED` | `read.execute` | 既无 `ref` 又无 `file_path`，或用本机 `ref` 访问远程工作区 |
| `ABORTED` | `structureFor` / `analyzeWorkspace` | 等待或分析被取消 |
| `INDEX_WAIT_TIMEOUT` | `indexFor` 超时包装 | `exact`/`auto` + `code` 自动降级 `nativeSearch(status='building')` |

| 场景 | 本地索引路径 | 原生 grep 路径 |
| --- | --- | --- |
| `exact`/`auto` + 索引超时、截断、范围未覆盖 | 不可用 | `nativeSearch`，命中带 `scoreBreakdown.source = 'native-grep'`，必要时附 `coverage.incomplete` |
| `regex`、`code` 下短精确词或隐藏/单文件路径、远程工作区 | 跳过 | 直接 `nativeSearch` |
| 标识符 `auto`、`symbol`、`references` | `WorkspaceIndex` + 可选 Wiki 融合 + 个性化排序 | 不降级（结构语义需 Python 分析器，参见 [Fsoft_Engine_Python_runtime](fsoft-engine-python-runtime.md)） |

---

## 7. 相关模块与延伸阅读

- 父模块总览：[Search_indexing_and_ranking](search-indexing-and-ranking.md)；上层领域：[Workspace_intelligence_and_analyzer_validation](workspace-intelligence-and-analyzer-validation.md)
- 本地 SQLite/FTS5 索引与结构对账：[Search_indexing_and_ranking_local_index_and_structure](search-indexing-and-ranking-local-index-and-structure.md)
- `ref` 编解码、内容哈希与游标协议：[Search_indexing_and_ranking_refs_and_cursor](search-indexing-and-ranking-refs-and-cursor.md)
- RRF 融合、调用图个性化与最近读取信号：[Search_indexing_and_ranking_ranking_and_signals](search-indexing-and-ranking-ranking-and-signals.md)
- 宿主注册、配置与工作区解析：[Extension_command_and_job_entrypoints](extension-command-and-job-entrypoints.md)
- 已编译 Wiki 可见性判定：[Wiki_article,_change-set_and_job_state_helpers_article_contract](wiki-article-change-set-and-job-state-helpers-article-contract.md)
- Python 分析器与图能力验证：[Fsoft_Engine_Python_runtime](fsoft-engine-python-runtime.md)、[Fsoft_Engine_graph_probes_and_analyzer_validation](fsoft-engine-graph-probes-and-analyzer-validation.md)
- 构建、打包与配置清单：[Build,_patch,_manifest_and_environment_configuration](build-patch-manifest-and-environment-configuration.md)
