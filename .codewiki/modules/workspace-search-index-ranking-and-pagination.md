---
title: 搜索结果排序、上下文信号与游标分页
type: module
source_files:
  - lib/search/cursor.js
  - lib/search/rank.js
  - lib/search/signals.js
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_Source_Analysis_and_Search_Foundation/workspace_search_index/workspace_search_index_ranking_and_pagination.md
---
# 搜索结果排序、上下文信号与游标分页

本模块是 `codewiki_search` 检索链路的「排序与分页」层，由 `lib/search/rank.js`、`lib/search/signals.js` 与 `lib/search/cursor.js` 三个无状态/轻状态单元组成。它把 `WorkspaceIndex` 提供的多路原始命中（定义、引用、精确文本、词法/BM25、CJK 二元组）与调用图、Agent 最近阅读路径融合为稳定有序的结果集，并以可校验的 base64url 游标支撑增量翻页，同时防止索引或上下文变化导致分页错位。

模块本身不直接访问磁盘或 SQLite，全部输入由 [工具编排与工作区分析](workspace-search-index-tools-and-analyzer.md) 中的 `lib/search/tools.js::createSearchTools` 注入；底层索引表与图数据来自 [索引存储与搜索引用](workspace-search-index-store-and-refs.md) 中的 `WorkspaceIndex`，调用图数据由 [Python 分析运行时](engine-python-analysis-runtime.md) 经 `analyzeWorkspace` 生成后写入 `components` / `calls` 表。

## 核心职责

| 文件 | 导出 | 职责 |
| --- | --- | --- |
| `lib/signals.js` | `createContextSignals` | 按 `agent` 记录最近读取（规范化后的相对路径）历史，提供上下文路径列表与版本指纹 |
| `lib/rank.js` | `graphPersonalization` | 基于最近路径与精确符号名种子，在调用图上做 30 轮带传送/悬挂节点处理的个性化 PageRank |
| `lib/rank.js` | `personalizeHits` | 用最近路径与图得分对命中做乘法加权，并输出 `scoreBreakdown.context` |
| `lib/rank.js` | `rrfFuse` | 对多路召回结果做 Reciprocal Rank Fusion，按 `kind` 优先级收敛重复命中 |
| `lib/cursor.js` | `requestedHitCount` | 计算本次检索需要召回的命中条数（含 1 条前瞻命中）并校验游标 |
| `lib/cursor.js` | `cursorPage` | 校验游标签名与 revision，切分当前页并生成下一页游标 |

## 架构与依赖

```mermaid
flowchart TB
  subgraph Tools["工具编排层 lib/search/tools.js"]
    CT["createSearchTools"]
    NS["nativeSearch / native grep 路径"]
    RESP["respond() 响应组装"]
    REC["recordRead / recordObservation"]
  end

  subgraph Current["本模块：排序与分页"]
    SIG["signals.js<br/>createContextSignals"]
    RANK["rank.js<br/>graphPersonalization / personalizeHits / rrfFuse"]
    CUR["cursor.js<br/>requestedHitCount / cursorPage"]
  end

  subgraph Store["索引存储层 lib/search/store.js"]
    WI["WorkspaceIndex"]
    GRAPH["graphData()"]
    SEARCH["searchSymbol / searchReferences /<br/>searchExact / searchLexical"]
    REV["revision / changeVersion"]
  end

  subgraph Refs["引用层 lib/search/refs.js"]
    ENC["encodeSearchRef / presentHits"]
  end

  CT --> SIG
  CT --> RANK
  CT --> CUR
  CT --> WI
  CT --> NS
  NS --> CUR
  REC --> SIG
  RESP --> RANK
  RESP --> CUR
  RESP --> ENC
  RANK --> GRAPH
  SEARCH --> RANK
  WI --> REV
  REV --> CUR
  SIG --> CUR
```

关键交互点：

- `createSearchTools` 构造时通过 `options.contextSignals || createContextSignals()` 实例化上下文信号；`codewiki_read` 成功读取 `ref` 或 `file_path` 后调用 `recordRead(exec, result.path || mapped.file_path)`，而 `recordObservation(filePath, exec)` 允许外部观测直接写入同一历史。
- `search.execute` 在调用各路 `search*` 之前先执行 `requestedHitCount(args, mode, query)` 得到 `wanted`，使召回数恰好覆盖当前页与「是否还有下一页」的前瞻判断。
- `respond(rawHits, coverage, status)` 统一完成：生成 `revision` → 读取 `recentPaths` → 计算或复用 `graphScores` → `personalizeHits` → `cursorPage` → `presentHits`（含 `encodeSearchRef`）。
- `nativeSearch` 不经过排序层，但同样调用 `cursorPage` 做分页；其 `revision` 是所有原生 grep 结果的匹配集合与 `incomplete` 文本的 SHA-256 摘要，因此原生路径的游标绑定到那一次 grep 快照。

## 上下文信号：createContextSignals

`createContextSignals()` 返回一个持有 `WeakMap` 的轻量对象，键是 `agent` 实例，值是该 agent 的最近读取路径数组（最多 20 条）。以 `WeakMap` 为存储意味着 agent 会话结束后历史可被 GC，不会随长时间运行的宿主进程累积。

```mermaid
flowchart LR
  A["record(agent, workspace, filePath)"] --> B{"agent 与 filePath 非空?"}
  B -->|否| Z["忽略"]
  B -->|是| C["root = normalizeWorkspace(workspace)"]
  C --> D["absolute = path.resolve(root, filePath)"]
  D --> E{"位于 root 内?"}
  E -->|否| Z
  E -->|是| F["relative = toPosixPath(path.relative(root, absolute))"]
  F --> G["去重并置顶<br/>slice(0, 20)"]
  G --> H["histories.set(agent, next)"]
  H --> I["recent(agent)"]
  H --> J["version(agent) = join('|')"]
```

行为约束：

1. **路径安全边界**：先经 `normalizeWorkspace` 与 `path.resolve` 解析，再以 `absolute !== root && !absolute.startsWith(root + path.sep)` 排除工作区之外的路径（同时避免 `/root-evil` 这类前缀误判）。
2. **跨平台一致性**：`toPosixPath` 将路径分隔符统一为 `/`，与 SQLite 中 `files.path` / `components.path` 使用的相对路径格式一致，保证后续与命中 `hit.path` 直接匹配。
3. **最近访问优先**：命中路径先被移除再插到数组头部，等价于 LRU 排序；`slice(0, 20)` 保留最近 20 个不同文件。
4. **版本指纹**：`version(agent)` 将有序路径以 `|` 连接；由于顺序参与指纹，阅读顺序变化也会改变版本，进而影响分页游标的 `revision`（见下文分页失效策略）。

`recent(agent)` 与 `version(agent)` 在 `agent` 为空时分别返回 `[]` 与 `''`，使非 agent 上下文退化为无个性化排序。

## 排序管线

### 1. 调用图个性化：graphPersonalization

`graphPersonalization(components, calls, recentPaths, query)` 基于 `WorkspaceIndex.graphData()` 返回的 `components`（`id, name, path`）与 `calls`（已解析的 `callerPath -> calleePath` 边）构建按文件 `path` 聚合的个性化排名。

```mermaid
flowchart TD
  S1["recentPaths 种子<br/>权重 1 / (index + 1)"] --> SEEDS["seeds: Map(path, weight)"]
  S2["component.name === query<br/>权重 +1"] --> SEEDS
  SEEDS --> T0{"totalSeed > 0?"}
  T0 -->|否| EMPTY["返回空 Map"]
  T0 -->|是| NORM["归一化 seeds 至总和 1<br/>加入 paths 集合"]
  NORM --> OUT["由 calls 构建 outgoing<br/>callerPath -> Set(calleePath)<br/>两端加入 paths"]
  OUT --> INIT["ranks = seeds 初值<br/>其余 path 为 0"]
  INIT --> LOOP["30 轮迭代"]
  LOOP --> TELE["基础传送项 0.15 * seed"]
  LOOP --> EDGE["沿出边均分 0.85 * rank"]
  LOOP --> DANG["无出边：按 seed 权重<br/>回传 0.85 * rank"]
  TELE --> NEXT["next"]
  EDGE --> NEXT
  DANG --> NEXT
  NEXT --> LOOP
  LOOP -->|30 轮完成| RESULT["返回 ranks: Map(path, score)"]
```

算法要点：

- **种子来源有两类**：Agent 最近阅读的文件（按名次衰减 `1/(index+1)`，重复路径累加）以及与 `query` 完全同名的组件所在文件（额外 `+1`）。精确符号名命中的文件因此获得最强先验。
- **归一化与阻尼**：种子归一化为概率分布后，每轮以 `0.15 * seed` 作为传送（teleport）保底，剩余 `0.85` 沿调用边平均传递；图规模或路径集合变化时仍保持数值有界。
- **悬挂节点处理**：没有出边的文件将其 `0.85 * rank` 按 `seeds` 权重重新分配回种子集合，避免排名质量在末端流失。
- **固定 30 轮**：不使用收敛阈值，保证同一输入下结果确定、耗时可控。
- **缓存**：`tools.js` 中以 `${index.revision}:${query}:${recentPaths.join(',')}` 为键将结果缓存在 `index.graphCache`，仅在 `index.structureReady === true` 时计算；未就绪时 `graphScores` 为空 `Map`。

### 2. RRF 多路融合：rrfFuse

`rrfFuse(sets, limit = 20)` 合并来自不同召回通道的有序命中列表，每个通道形如 `{ hits, weight }`（省略 `weight` 时默认为 1）。

- 去重键为 `${hit.path}:${hit.line}`；同一位置在多路出现时累加各路贡献 `weight / (60 + index + 1)`（`index` 为该通道内 0 基名次，常数 60 即 RRF 的平滑系数）。
- `scoreBreakdown.rrf` 记录累计 RRF 分，`scoreBreakdown` 合并各通道原始细分字段；`matchedBy` 收集去重后的 `hit.kind` 列表。
- 当后到命中的 `kind` 优先级更高时，覆盖 `kind`、`symbol`、`endLine`；优先级顺序由 `KIND_PRIORITY` 定义：`definition(0) < reference(1) < exact(2) < lexical(3)`，未知 `kind` 记为 `9`。
- 最终按 `score` 降序、`KIND_PRIORITY` 升序、`path.localeCompare` 升序、`line` 升序排序，再 `slice(0, limit)`。

在 `tools.js` 中，Wiki 通道使用 `WIKI_FUSION_WEIGHT = 5`（注释中说明该权重用于保证 `both` 语料下首位 Wiki 命中优先于代码 symbol + exact 双路合并再叠上下文最大加成的结果），代码符号通道权重为 2，精确/词法通道权重为 1。典型融合组合包括：

| 检索场景 | 融合通道 |
| --- | --- |
| `auto` + 标识符（长度 ≥ 3，非 `wiki` 语料） | `searchSymbol`(2) + `index.searchExact`(1) + `wikiIndex.searchExact`(5) |
| `auto` + 非标识符 | `index.searchLexical`(1) + `wikiIndex.searchLexical`(5)（有 Wiki 索引时） |
| `symbol` / `references` | 结构命中(2) + `wikiIndex.searchExact`(5) |
| `exact` / `auto` 兜底精确检索 | `index.searchExact`(1) + `wikiIndex.searchExact`(5) |

### 3. 个性化加权：personalizeHits

`personalizeHits(hits, { recentPaths = [], graphScores = new Map() })` 对融合后的每条命中计算：

```
recentBoost = recentPaths 中该 path 的 1 / (index + 1)，缺失为 0
graphBoost  = graphScores.get(hit.path) || 0
score       = (hit.score || 0) * (1 + 0.2 * recentBoost + 0.15 * graphBoost)
```

同时写入 `scoreBreakdown.context = { recent: recentBoost, graph: graphBoost }`，便于调用方解释排序依据。排序使用「原始名次」作为稳定 tie-break：先按新 `score` 降序，分数相同则保留输入相对顺序（`a.index - b.index`）。因此即使所有加权因子为 0，输出顺序也与输入完全一致，不会破坏 RRF 的确定性。

```mermaid
sequenceDiagram
  participant T as tools.js::respond
  participant S as signals.js
  participant R as rank.js
  participant C as cursor.js
  participant P as presentHits / refs.js
  T->>S: version(agent) 与 recent(agent)
  S-->>T: revision 后缀与 recentPaths
  alt index.structureReady
    T->>R: graphPersonalization(components, calls, recentPaths, query)
    R-->>T: graphScores (按 index.graphCache 复用)
  end
  T->>R: personalizeHits(rawHits, { recentPaths, graphScores })
  R-->>T: ranked hits 与 scoreBreakdown.context
  T->>C: cursorPage(ranked, args, mode, query, revision)
  C-->>T: page.hits 与 nextCursor
  T->>P: presentHits(page.hits, workspace, new Map())
  P-->>T: 带 codewiki_read ref 的最终命中
```

## 游标分页：cursor.js

### 查询签名与游标格式

`signature(args, mode, query)` 将影响结果集的关键参数序列化为 JSON 字符串：

```json
{
  "query": "<已解析的查询>",
  "mode": "<已解析的检索模式>",
  "corpus": "<默认 code>",
  "path": "<默认空字符串>",
  "include": "<默认空字符串>",
  "limit": 20
}
```

游标是把 `{ signature, offset, revision }` 序列化后做 base64url 编码的字符串；`parse(cursor)` 解码失败时抛出 `INVALID_SEARCH_CURSOR: cursor 不是有效的分页游标`。

### 前瞻召回与分页切分

`requestedHitCount(args, mode, query)` 决定需要向索引层索取多少条命中：

- 无 `cursor` 时返回 `limit + 1`；
- 有 `cursor` 时校验签名与 `Number.isInteger(cursor.offset) && cursor.offset >= 0`，返回 `cursor.offset + limit + 1`。

多出的 1 条是「前瞻命中」：`cursorPage` 通过 `hits.length > offset + limit` 判断是否还存在后续结果，从而准确决定 `nextCursor` 是否为 `null`，而不需要额外查询总数。

```mermaid
flowchart TD
  START["cursorPage(hits, args, mode, query, revision)"] --> L["limit = args.limit || 20"]
  L --> HAS{"args.cursor 存在?"}
  HAS -->|否| OFF0["offset = 0"]
  HAS -->|是| P["parse(cursor) base64url"]
  P --> SIG{"cursor.signature === signature(args, mode, query)?"}
  SIG -->|否| E1["INVALID_SEARCH_CURSOR<br/>cursor 与当前查询参数不匹配"]
  SIG -->|是| REV{"cursor.revision === revision?"}
  REV -->|否| E2["STALE_SEARCH_RESULT<br/>分页期间结果已变化，请重新搜索"]
  REV -->|是| OFF["offset = cursor.offset"]
  OFF0 --> PAGE["page = hits.slice(offset, offset + limit)"]
  OFF --> PAGE
  PAGE --> MORE{"hits.length > offset + limit?"}
  MORE -->|是| NEXT["nextCursor = base64url({ signature, offset + limit, revision })"]
  MORE -->|否| NULL["nextCursor = null"]
  NEXT --> RET["返回 { hits: page, nextCursor }"]
  NULL --> RET
```

### 失效与一致性策略

| 错误码 | 触发条件 | 语义 |
| --- | --- | --- |
| `INVALID_SEARCH_CURSOR` | base64url/JSON 解码失败；签名不匹配；`offset` 非整数或为负 | 游标损坏或被复用到不同查询参数（含 `query`、`mode`、`corpus`、`path`、`include`、`limit`） |
| `STALE_SEARCH_RESULT` | `cursor.revision !== revision` | 分页期间索引或上下文已变化，要求客户端重新发起搜索而非返回错位结果 |

`revision` 在两条路径上的构成不同：

- **索引检索路径**：`${wikiIndex ? wikiIndex.revision + ':' : ''}${index.revision}:${contextSignals.version(exec.agent)}`。`WorkspaceIndex.revision` 在 `reconcileNow()` 检测到文件变化或 `replaceStructure()` 写入新结构时递增，因此文件修改、结构分析完成都会使旧游标失效。
- **原生 grep 路径**：对 `matches` 与 `incomplete` 的 JSON 串做 SHA-256，作为该次 grep 快照的唯一标识；快照变化即分页失效。

特别需要注意的是 `contextSignals.version(exec.agent)` 被拼入 revision：翻页之间只要同一 agent 读取了任意工作区内文件（触发 `recordRead` / `recordObservation`），历史顺序就会变化，旧游标会以 `STALE_SEARCH_RESULT` 被拒绝。这是一致性优先于翻页连续性的设计，因为最近路径既参与 `graphPersonalization` 也参与 `personalizeHits`，历史变化会改变排序结果。

## 端到端数据流

```mermaid
flowchart LR
  Q["Agent 调用 codewiki_search<br/>query / mode / corpus / path / include / limit / cursor"] --> EXEC["tools.js::search.execute"]
  EXEC --> W["requestedHitCount<br/>得到 wanted"]
  W --> IDX["WorkspaceIndex 多路召回<br/>symbol / references / exact / lexical"]
  IDX --> FUSE["rrfFuse(sets, wanted)"]
  FUSE --> REV["revision = index.revision +<br/>wikiIndex.revision + signals.version"]
  SIG["createContextSignals<br/>recent / version"] --> REV
  REV --> GP["graphPersonalization<br/>30 轮图传播"]
  GP --> PH["personalizeHits<br/>最近路径与图加权"]
  FUSE --> PH
  PH --> CP["cursorPage<br/>切片与 nextCursor"]
  REV --> CP
  W --> CP
  CP --> PRES["presentHits + encodeSearchRef"]
  PRES --> OUT["JSON.stringify<br/>hits / nextCursor / indexStatus / coverage / timing"]
  OUT --> READ["codewiki_read(ref)"]
  READ --> REC["recordRead -> signals.record"]
  REC -.->|"影响后续查询的排序与 revision"| SIG
```

## 与其他模块的边界

- [工具编排与工作区分析](workspace-search-index-tools-and-analyzer.md)：`createSearchTools` 负责参数解析、索引等待与降级（`nativeSearch`）、`WIKI_FUSION_WEIGHT` 配置、`respond()` 组装以及 `codewiki_read` 回调；本模块只提供纯计算与信号容器。
- [索引存储与搜索引用](workspace-search-index-store-and-refs.md)：`WorkspaceIndex` 负责 SQLite/FTS5 表、文件监听、`revision` 递增与 `graphData()`；`refs.js` 的 `encodeSearchRef` 在 `presentHits` 阶段把每条命中封装为可读取引用。
- [Python 分析运行时](engine-python-analysis-runtime.md)：`analyzeWorkspace` 生成 `components` / `calls`，经 `WorkspaceIndex.replaceStructure` 落库后成为 `graphPersonalization` 的输入。
- [扩展宿主与任务控制](extension-host-interface-and-job-control.md)：`defaultWorkspaceOf` 从 `exec.agent.session.header.cwd` 解析工作区，是 `signals.record` 归一化路径的起点。

## 构建与运行约束

`package.json` 声明本包为 ESM（`"type": "module"`），要求 `node >= 24.9.0`、`dsh >= 0.2.0-rc.0 <0.5.0-0`，并以 `@vscode/ripgrep` 作为原生 grep 降级通道的依赖；`lib/search` 目录随 `files` 中的 `lib` 一起打包发布。`cursor.js` 使用 Node 的 `Buffer.from(..., 'base64url')`，`signals.js` 使用 `node:path`，均依赖上述 Node 运行时版本，不引入额外第三方排序或分页库。
