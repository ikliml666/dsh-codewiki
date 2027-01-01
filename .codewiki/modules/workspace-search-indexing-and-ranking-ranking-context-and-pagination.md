---
title: 排序、上下文信号与分页游标
type: module
source_files:
  - lib/search/cursor.js
  - lib/search/rank.js
  - lib/search/signals.js
tags: []
generated_by: fsoft-native
fsoft_page: Native_workspace_analysis,_search,_and_validation_toolchain/Workspace_search_indexing_and_ranking/Workspace_search_indexing_and_ranking_ranking_context_and_pagination.md
---
# 排序、上下文信号与分页游标

本模块负责 `codewiki_search` 结果交付前的「最后一公里」：将多路检索合并后的候选命中按 agent 的上下文与调用图重新排序，并基于不可变 revision 与 base64url 游标实现稳定分页与失效检测。它由三个文件组成：`lib/search/rank.js`（RRF 融合、调用图个性化、命中重排）、`lib/search/signals.js`（按 agent 记录最近访问路径）、`lib/search/cursor.js`（游标签名、预取数量、分页切片）。

本模块不直接访问文件系统或 SQLite，也不定义工具 schema；它接收上游索引层产出的命中与图数据，输出可直接分页并附带 `scoreBreakdown` 的命中列表。索引存储、增量对账与检索查询见 [Workspace_search_indexing_and_ranking_index_store](workspace-search-indexing-and-ranking-index-store.md)；工具注册、参数校验、原生 grep 回退与 `codewiki_read` 引用见 [Workspace_search_indexing_and_ranking_search_tools_and_refs](workspace-search-indexing-and-ranking-search-tools-and-refs.md)；Python 侧图/组件分析流程见 [Python_engine_runtime_and_analyzers](python-engine-runtime-and-analyzers.md)。

## 1. 模块定位与总体架构

```
codewiki_search.execute
  ├─ 索引检索（searchSymbol / searchReferences / searchExact / searchLexical）
  │     └─ rrfFuse(sets, wanted)            [rank.js]  多路加权融合
  ├─ 上下文信号
  │     ├─ createContextSignals()           [signals.js]  WeakMap<agent, recentPaths>
  │     ├─ record(agent, workspace, filePath)  来自 codewiki_read / fs/observed
  │     ├─ recent(agent)                    用于调用图与重排
  │     └─ version(agent)                   参与 revision 计算
  ├─ 图个性化
  │     ├─ graphPersonalization(...)        [rank.js]  30 轮 PageRank 式迭代
  │     └─ personalizeHits(rawHits, ...)     [rank.js]  分数缩放 + scoreBreakdown.context
  └─ 分页
        ├─ requestedHitCount(args, mode, query) [cursor.js] 预取 limit+1 或 offset+limit+1
        ├─ cursorPage(ranked, args, mode, query, revision) [cursor.js]
        └─ presentHits(...)                 [tools.js] 生成 ref 后输出 JSON
```

### 架构与数据流图

```mermaid
flowchart LR
  subgraph S["上下文信号来源"]
    R["codewiki_read.execute / recordObservation"]
    O["ctx.on('fs/observed', read present)"]
  end
  SIG["createContextSignals()<br/>WeakMap agent → recentPaths"]
  subgraph IDX["索引与图数据"]
    WF["WorkspaceIndex.reconcile / replaceStructure"]
    GD["graphData(): components, calls"]
    Q["searchSymbol / searchReferences<br/>searchExact / searchLexical"]
  end
  FUSE["rrfFuse(sets, wanted)"]
  GP["graphPersonalization(components, calls,<br/>recentPaths, query)"]
  PH["personalizeHits(hits, {recentPaths, graphScores})"]
  PAGE["cursorPage + requestedHitCount"]
  OUT["presentHits: ref, score, scoreBreakdown,<br/>matchedBy, nextCursor"]
  R --> SIG
  O --> SIG
  SIG -->|"recent(agent)"| GP
  SIG -->|"version(agent)"| REV["revision = codeRev:wikiRev:version"]
  WF -->|"revision += 1"| REV
  WF --> GD
  GD --> GP
  Q --> FUSE
  FUSE --> PH
  GP -->|"graphScores"| PH
  SIG -->|"recentPaths"| PH
  PH --> PAGE
  REV --> PAGE
  PAGE --> OUT
```

## 2. 上下文信号：`createContextSignals`

`lib/search/signals.js` 暴露工厂 `createContextSignals()`，返回一个持有 `WeakMap` 的闭包对象，按 `agent` 隔离，避免跨会话/跨 agent 的读取历史串扰，且 agent 回收后历史自动释放。

| 方法 | 行为 | 关键约束 |
| --- | --- | --- |
| `record(agent, workspace, filePath)` | 将 `filePath` 解析为相对工作区的 POSIX 路径并插入历史头部；相同路径去重后最多保留 20 条 | `agent` 或 `filePath` 为空直接返回；`normalizeWorkspace` 统一 Windows/MSYS 盘符；`path.resolve` 后必须满足 `absolute === root` 或 `absolute.startsWith(root + path.sep)`，越界路径静默忽略 |
| `recent(agent)` | 返回该 agent 的最近路径数组（按时间倒序，最多 20 项），无历史返回 `[]` | 直接返回内部数组引用，调用方不应修改 |
| `version(agent)` | 用 `'|'` 拼接历史数组，作为上下文指纹字符串 | 历史变化即字符串变化，从而改变分页 revision |

`normalizeWorkspace` 与 `toPosixPath` 来自 `lib/search/store.js`：前者在 Windows 上把 `/e/...` 归一化为 `E:/...` 再 `path.resolve`，后者把 `path.sep` 换成 `'/'`，保证 SQLite `files.path`、调用图路径与信号路径使用同一套 POSIX 相对路径表示。

### 信号采集点（由 `index.js` 与 `lib/search/tools.js` 驱动）

1. `installSearchTools` 共享一个 `contextSignals` 实例给所有 agent 的 `createSearchTools`；`workspaceOf(exec)` 优先从注入的 `workingDirectory.get(session)` 取 cwd，其次 `session.header.cwd`。
2. `codewiki_read` 在 `originalRead.execute` 成功后调用 `recordRead(exec, result.path || mapped.file_path)`；`createSearchTools` 还暴露 `recordObservation(filePath, exec)` 供外部写入。
3. `ctx.on('fs/observed', ...)` 监听 `exec.name === 'read'` 且 `info.kind === 'present'` 的原生读观察事件，以 `target.displayPath` 记录；这使未经 `codewiki_read` 的原生读也能影响排序。
4. `record(agent, workspace, filePath)` 内部的越界检查阻止 `../` 或绝对路径把外部文件写进历史；`refForCurrentFile` 在生成引用时也会做同样的越界校验（见 [Workspace_search_indexing_and_ranking_search_tools_and_refs](workspace-search-indexing-and-ranking-search-tools-and-refs.md)）。

### 历史对排序的双重作用

- **位置权重**：`recentPaths` 中第 `index` 项的权重为 `1 / (index + 1)`，最近读到的文件获得最高加成。
- **调用图种子与分页 revision**：`recentPaths` 既作为 `graphPersonalization` 的种子，也经 `version(agent)` 拼进 `revision`。这意味着分页期间 agent 读取了新文件，旧游标会因 revision 不匹配而失效，避免「同一会话上下文已经变了，却继续按旧排序翻页」的不一致。

```mermaid
sequenceDiagram
  participant A as Agent
  participant T as codewiki_read / fs/observed
  participant S as createContextSignals()
  participant X as index.js installSearchTools
  A->>T: 读取文件或命中引用
  T->>X: workspaceOf(exec) 取 cwd
  X->>S: record(agent, workspace, displayPath)
  Note over S: 归一化 + 越界校验 + 去重<br/>保留最近 20 条
  A->>S: recent(agent) / version(agent)
  S-->>A: recentPaths 与 '|' 拼接指纹
```

## 3. 融合与排序：`lib/search/rank.js`

### 3.1 常数与命中类型优先级

`KIND_PRIORITY = { definition: 0, reference: 1, exact: 2, lexical: 3 }`，未知类型按 `9` 处理。数值越小优先级越高，用于：

- `rrfFuse` 合并同一条命中时决定保留哪个 `kind`（同时择优继承 `symbol`、`endLine`）；
- 总分相同时的最终排序 tie-break。

### 3.2 `rrfFuse(sets, limit = 20)`：Reciprocal Rank Fusion

输入 `sets` 为一组 `{ hits, weight }`，`weight` 缺省为 1。每条命中按 `key = "<path>:<line>"` 聚合，第 `index` 名的贡献为 `weight / (60 + index + 1)`（RRF 常数 60）。

- 首次出现：记录 `score = contribution`，`scoreBreakdown.rrf = contribution`，`matchedBy = [hit.kind]`。
- 再次出现：`score += contribution`；合并 `scoreBreakdown`（后到的键覆盖，但 `rrf` 写回累计值），`matchedBy` 去重追加；若新命中的 `KIND_PRIORITY` 更小，则升级 `kind` 并补齐 `symbol` / `endLine`。
- 输出按 `score` 降序 → `KIND_PRIORITY` 升序 → `path.localeCompare` → `line` 升序排列，最后 `.slice(0, limit)`。

`tools.js` 中的调用均传入 `wanted = requestedHitCount(args, mode, query)`，确保多取一条用于分页判断；典型权重配置：

| 场景 | 融合输入 | 权重 |
| --- | --- | --- |
| `auto` + 标识符（长度 ≥ 3） | `searchSymbol` / `searchExact` / `wikiIndex.searchExact` | 2 / 1 / `WIKI_FUSION_WEIGHT = 5` |
| `auto` + 非标识符且存在 wiki | `index.searchLexical` / `wikiIndex.searchLexical` | 1 / 5 |
| `symbol` / `references` + 存在 wiki | 结构命中 / `wikiIndex.searchExact` | 2 / 5 |
| `exact` + 存在 wiki | `index.searchExact` / `wikiIndex.searchExact` | 1 / 5 |

`WIKI_FUSION_WEIGHT = 5` 的注释说明了设计意图：在 `both` 语料下让 Wiki 首位命中压过代码的 `symbol + exact` 双路合并（3）再叠最大上下文加成（×1.35 = 4.05），但后续低名次 Wiki 命中仍可能被代码双路命中反超，因此只保证首位命中最高优先。

### 3.3 `graphPersonalization(components, calls, recentPaths, query)`：调用图个性化

实现 30 轮 PageRank 式迭代，输出 `Map<path, rank>`：

1. **种子构建**：对 `recentPaths` 中每个路径累加 `1 / (index + 1)`；对 `components` 中 `component.name === query` 的组件所在路径额外 `+1`（精确符号名命中）。
2. **归一化**：若种子总和为 0，返回空 `Map()`（无上下文可个性化）；否则把每个种子权重除以总权重。所有组件路径以及 `calls` 的 `callerPath` / `calleePath` 加入 `paths` 集合。
3. **有向图**：从 `calls` 构建 `callerPath → Set<calleePath>` 的出边表。
4. **初始化**：`ranks` 中每个路径初始分为该路径的种子值（非种子为 0）。
5. **30 轮迭代**：每轮先构造 `next[path] = 0.15 * seed(path)`（阻尼/传送项），再遍历 `ranks`：
   - 若该路径没有出边（sink），把 `0.85 * rank` 按归一化种子权重重新分配给所有种子；
   - 否则把 `0.85 * rank / 出边数` 平均分给每个 `calleePath`。
6. 返回最终 `ranks`。

图数据来自 `WorkspaceIndex.graphData()`：从 `components` 表建立 `component.id → path` 映射，取 `calls` 表中 `is_resolved = 1` 且两端都能映射到路径的记录，转成 `{ callerPath, calleePath }`。因此只有已解析的调用边参与传播，未解析调用只影响 `searchReferences` 返回的 `unresolved` 计数。

`tools.js` 对图分数做了缓存：`cacheKey = "<index.revision>:<query>:<recentPaths.join(',')>"`，缓存在 `index.graphCache`，只有 `index.structureReady` 为真时才计算；结构分析就绪前 `graphScores` 为空 Map。

### 3.4 `personalizeHits(hits, { recentPaths, graphScores })`：最终分数与解释字段

对每条命中计算两个提升项：

- `recentBoost = recent.get(hit.path) || 0`，即 `1 / (index + 1)`；
- `graphBoost = graphScores.get(hit.path) || 0`。

新分数：`score = (hit.score || 0) * (1 + 0.2 * recentBoost + 0.15 * graphBoost)`。因为种子归一化后的 `graphBoost ≤ 1`，`recentBoost ≤ 1`，最大乘数为 `1.35`，与 `WIKI_FUSION_WEIGHT` 的权重设计相呼应。

同时在 `scoreBreakdown.context` 中写入 `{ recent: recentBoost, graph: graphBoost }`，使调用方可以追溯分数来源。排序时保留原始下标 `index`，以 `b.hit.score - a.hit.score || a.index - b.index` 作稳定排序：分数相同则保持融合后的原有顺序，避免上下文无差异的命中随机抖动。

```mermaid
flowchart TD
  A["rawHits（多路检索或 rrfFuse 结果）"] --> B{"index.structureReady?"}
  B -->|是| C["graphCache 命中?<br/>key = revision:query:recentPaths"]
  C -->|否| D["graphData() → graphPersonalization 30 轮"]
  C -->|是| E["复用 graphCache.scores"]
  D --> F["graphScores"]
  E --> F
  B -->|否| G["graphScores = 空 Map"]
  R["recentPaths = contextSignals.recent(agent)"] --> F2["personalizeHits"]
  F --> F2
  A --> F2
  F2 --> H["score × (1 + 0.2×recent + 0.15×graph)<br/>scoreBreakdown.context<br/>稳定排序"]
  H --> I["cursorPage(ranked, args, mode, query, revision)"]
```

## 4. 游标分页：`lib/search/cursor.js`

### 4.1 查询签名 `signature(args, mode, query)`

```js
JSON.stringify({ query, mode, corpus: args.corpus || 'code', path: args.path || '', include: args.include || '', limit: args.limit || 20 })
```

签名覆盖影响结果集与顺序的关键参数（注意 `cursor` 本身不入签名）。`mode` 使用 `tools.js` 规范化后的值（例如 `regex:` 前缀已被剥离并转为 `regex`），`query` 亦为剥离后的查询串；`corpus` 由 `tools.js` 在调用前写回 `args.corpus`（默认 `both` 或 `code`）。任何一项变化都会触发 `INVALID_SEARCH_CURSOR: cursor 与当前查询参数不匹配`。

### 4.2 游标编解码与 `requestedHitCount`

`parse(cursor)` 用 `Buffer.from(String(cursor), 'base64url').toString('utf8')` 后 `JSON.parse`，失败抛 `INVALID_SEARCH_CURSOR: cursor 不是有效的分页游标`。

`requestedHitCount(args, mode, query)` 在检索前调用，用于决定每个检索通道需要取多少条候选：

- 无 `cursor`：返回 `limit + 1`（多取 1 条判断是否有下一页）；
- 有 `cursor`：校验 `signature` 与 `Number.isInteger(cursor.offset) && cursor.offset >= 0`，返回 `cursor.offset + limit + 1`。

> 设计含义：深度分页通过扩大底层候选集来实现，因此 `rrfFuse` 与 `personalizeHits` 必须对全量候选先排序、再由 `cursorPage` 切片；如果只对当前页做个性化，翻页顺序会不一致。注意 `nativeSearch` 回退路径不使用 `requestedHitCount`，它在全部原生 grep 命中上直接 `cursorPage`，因此同样能保证跨页顺序一致，但候选集受原生 grep 自身上限约束（覆盖度里 `truncated: Boolean(page.nextCursor) || matchCount >= 250`）。

### 4.3 `cursorPage(hits, args, mode, query, revision)`

1. `limit = args.limit || 20`，`offset = 0`。
2. 若传入 `args.cursor`：
   - `parse` 解码；
   - 校验 `cursor.signature === signature(...)`，否则 `INVALID_SEARCH_CURSOR: cursor 与当前查询参数不匹配`；
   - 校验 `cursor.revision === revision`，否则 `STALE_SEARCH_RESULT: 分页期间结果已变化，请重新搜索`；
   - `offset = cursor.offset`（`requestedHitCount` 已校验过偏移非负整数；直接调用 `cursorPage` 时需调用方保证）。
3. `page = hits.slice(offset, offset + limit)`。
4. 仅当 `hits.length > offset + limit` 时生成 `nextCursor`，内容为 base64url 编码的 `{ signature, offset: offset + limit, revision }`；否则 `nextCursor = null`。
5. 返回 `{ hits: page, nextCursor }`。

### 4.4 revision 的构成与失效语义

在 `tools.js` 的 `respond()` 中：

```js
const revision = `${wikiIndex ? `${index.revision}:${wikiIndex.revision}` : index.revision}:${contextSignals.version(exec.agent)}`
```

- `WorkspaceIndex.revision` 在 `reconcileNow()` 检测到文件增删改（`changed === true`）以及 `replaceStructure()` 替换结构数据时递增；`watcher` 标脏也会触发完整对账从而可能递增 revision。
- 存在 `both` 语料时，代码索引与 wiki 索引的 revision 都参与，任一变化即令旧游标失效。
- `contextSignals.version(exec.agent)` 把最近读取路径序列纳入 revision：agent 在翻页期间读取了某个命中，上下文信号变化，旧游标失效，下一次搜索会用新的上下文重新排序。
- 原生 grep 回退路径 `nativeSearch` 不使用 index revision，而是对 `canonicals` 的 `matches` 与 `incomplete` 串做 SHA-256 作为 revision，同样传入 `cursorPage`，因此索引回退与上下文失效语义一致。

| 错误码 | 触发条件 | 含义 |
| --- | --- | --- |
| `INVALID_SEARCH_CURSOR: cursor 不是有效的分页游标` | base64url/JSON 解码失败 | 游标被篡改或格式错误 |
| `INVALID_SEARCH_CURSOR: cursor 与当前查询参数不匹配` | `signature` 不一致（`requestedHitCount` 与 `cursorPage` 均校验） | 查询/模式/语料/路径/包含/limit 变化后复用旧游标 |
| `INVALID_SEARCH_CURSOR: cursor 偏移无效` | `cursor.offset` 非非负整数（`requestedHitCount` 校验） | 游标结构损坏 |
| `STALE_SEARCH_RESULT: 分页期间结果已变化，请重新搜索` | `cursor.revision !== revision`（`cursorPage` 校验） | 索引内容、结构或 agent 上下文已变化 |

## 5. 完整调用流程

```mermaid
sequenceDiagram
  participant AG as Agent / codewiki_search
  participant T as createSearchTools.execute
  participant S as contextSignals
  participant I as WorkspaceIndex
  participant R as rank.js
  participant C as cursor.js
  AG->>T: execute({query, mode, limit, cursor})
  T->>S: recent(agent), version(agent)
  S-->>T: recentPaths, version
  T->>C: requestedHitCount(args, mode, query)
  C-->>T: wanted = limit+1 或 offset+limit+1
  T->>I: searchSymbol/searchExact/searchLexical(wanted)
  I-->>T: 候选 hits
  T->>R: rrfFuse(sets, wanted)
  R-->>T: 融合并按 kind 优先级排序
  opt index.structureReady
    T->>I: graphData()
    I-->>T: components, calls
    T->>R: graphPersonalization(components, calls, recentPaths, query)
    R-->>T: graphScores
  end
  T->>R: personalizeHits(hits, {recentPaths, graphScores})
  R-->>T: 重排命中 + scoreBreakdown.context
  T->>C: cursorPage(ranked, args, mode, query, revision)
  Note over C: 校验 signature 与 revision<br/>slice(offset, offset+limit)<br/>生成 base64url nextCursor
  C-->>T: {hits, nextCursor}
  T-->>AG: JSON.stringify({hits: presentHits(...), nextCursor, indexStatus, coverage, timing})
```

## 6. 配置与运行约束

| 配置 / 环境 | 默认值 | 影响 |
| --- | --- | --- |
| `searchEnabled`（`index.js` Config，默认 `true`） | 关闭时 `codewiki_search` 与 `codewiki_read` 抛 `SEARCH_DISABLED` | 本模块所在的搜索链整体停用 |
| `searchIndexWaitMs`（默认 `5000`） | 首次索引与结构分析等待预算 | 超时后 `exact`/`auto` 回退 `nativeSearch`（`indexStatus: building`），结构查询报 `INDEX_NOT_READY`；`nativeSearch` 同样通过本模块 `cursorPage` 分页 |
| `nativeEnginePython` / `DSH_CODEWIKI_PYTHON` | 见 `cordis.patch.yml` 与 `index.js` Config | 决定 `analyzeWorkspace` 启动的 Python 解释器，间接决定 `components`/`calls` 图数据是否就绪 |
| `package.json` 的 `engines.node` | `>=24.9.0` | 提供 `Buffer` base64url、FTS5/ripgrep 等运行时依赖；`"type": "module"` 决定 ESM 导入方式 |

配置说明见 `cordis.patch.yml` 与 `package.json`。`semantic` 模式在 `tools.js` 中显式返回 `SEMANTIC_DISABLED`，不进入本模块的排序与分页流程。

## 7. 与其他模块的关系

- 上游：[Workspace_search_indexing_and_ranking_index_store](workspace-search-indexing-and-ranking-index-store.md) 提供 `WorkspaceIndex` 的 `revision`、`graphData()` 与四类 `search*` 方法；[Python_engine_runtime_and_analyzers](python-engine-runtime-and-analyzers.md) 提供 `components`/`calls` 的原始分析数据。
- 下游：[Workspace_search_indexing_and_ranking_search_tools_and_refs](workspace-search-indexing-and-ranking-search-tools-and-refs.md) 使用 `presentHits` 将本模块输出封装为带 `ref` 的响应，并由 `codewiki_read` 反哺 `createContextSignals.record`。
- 宿主集成：[Extension_entry_point_and_job_controls](extension-entry-point-and-job-controls.md) 的 `apply` 通过 `installSearchTools` 注入共享 `contextSignals`、`indexes` 与 `workspaceOf`，并监听 `fs/observed` 事件。
