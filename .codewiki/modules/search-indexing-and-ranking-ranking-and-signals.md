---
title: 排序融合与上下文信号（Search_indexing_and_ranking_ranking_and_signals）
type: module
source_files:
  - lib/search/rank.js
  - lib/search/signals.js
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_intelligence_and_analyzer_validation/Search_indexing_and_ranking/Search_indexing_and_ranking_ranking_and_signals.md
---
# 排序融合与上下文信号（Search_indexing_and_ranking_ranking_and_signals）

本模块实现 `dsh-codewiki` 运行时检索的**结果打分与个性化层**，由 `lib\search\rank.js` 与 `lib\search\signals.js` 两个无外部依赖的纯逻辑模块构成：

- `lib\search\signals.js::createContextSignals`：按 agent 维护「最近读取路径」历史（最多 20 条），并由此派生上下文版本字符串。
- `lib\search\rank.js`：提供 `rrfFuse`（多路命中倒数排名融合）、`graphPersonalization`（调用图上的 PageRank 式种子传播）与 `personalizeHits`（叠加最近读取与调用图加成的最终重排）。

模块本身不注册 DSH 工具，而是由 [查询工具与编排](search-indexing-and-ranking-query-tools.md) 的 `codewiki_search` 在「多路检索完成之后、分页与引用签发之前」统一调用；其输入来自 [本地索引与结构分析](search-indexing-and-ranking-local-index-and-structure.md) 的命中集合与调用图，其上下文版本参与 [搜索引用与分页游标](search-indexing-and-ranking-refs-and-cursor.md) 的 `revision` 构造。整体设计参见 [搜索索引与排序](search-indexing-and-ranking.md)。

## 架构与依赖

```mermaid
flowchart TB
  subgraph Host["宿主入口（index.js）"]
    H1["installSearchTools"]
    H2["fs/observed 事件监听<br/>kind = present 且 name = read"]
  end
  subgraph Signals["上下文信号（signals.js）"]
    G1["createContextSignals"]
    G2["WeakMap&lt;agent, string[]&gt;"]
    G3["record"]
    G4["recent"]
    G5["version"]
  end
  subgraph Tools["工具编排（tools.js）"]
    T1["createSearchTools<br/>recordRead / recordObservation"]
    T2["codewiki_search.execute<br/>respond()"]
    T3["codewiki_read.execute"]
    T4["WIKI_FUSION_WEIGHT = 5"]
  end
  subgraph Store["索引与结构（store.js / analyzer.js）"]
    S1["normalizeWorkspace / toPosixPath"]
    S2["WorkspaceIndex.graphData<br/>components / calls"]
    S3["searchSymbol / searchExact<br/>searchLexical / searchReferences"]
    S4["WorkspaceIndex.revision"]
  end
  subgraph Rank["排序层（rank.js）"]
    R1["rrfFuse"]
    R2["graphPersonalization"]
    R3["personalizeHits"]
    R4["KIND_PRIORITY"]
  end
  subgraph Down["下游（cursor.js / refs.js）"]
    D1["cursorPage<br/>revision 含 contextVersion"]
    D2["presentHits / computeRef"]
  end

  H1 --> G1
  H1 --> T1
  H2 -->|"target.displayPath"| G3
  T1 --> G3
  T3 -->|"recordRead"| G3
  T1 -->|"recordObservation"| G3
  G1 --> G2
  G2 --> G3
  G2 --> G4
  G2 --> G5
  G3 --> S1
  T2 --> S3
  T2 --> T4
  S3 -->|"rawHits 多路集合"| R1
  T4 -->|"Wiki 路权重"| R1
  R1 -->|"融合命中"| R3
  T2 -->|"recentPaths"| G4
  T2 -->|"recentPaths + query"| R2
  S2 -->|"components + calls"| R2
  S4 -->|"graphCache.key"| T2
  R2 -->|"graphScores"| R3
  G4 -->|"recentBoost"| R3
  G4 -->|"revision 组成"| G5
  R1 --> R4
  R3 --> D1
  G5 --> D1
  R3 --> D2
```

依赖边界说明：

| 依赖 | 用途 | 来源模块 |
| --- | --- | --- |
| `node:path` | `signals.js` 中 `path.resolve` / `path.relative` / `path.sep` 做工作区边界判定与相对路径转换 | Node 内置 |
| `./store.js` | `normalizeWorkspace`（含 Windows `/C/...` 归一化）、`toPosixPath`；`WorkspaceIndex.graphData` 与四类 `search*` 提供输入 | [本地索引与结构分析](search-indexing-and-ranking-local-index-and-structure.md) |
| `./tools.js` | 在 `respond()` 中编排 `rrfFuse` → `graphPersonalization` → `personalizeHits`，并在 `codewiki_read` / `fs/observed` 后写入信号 | [查询工具与编排](search-indexing-and-ranking-query-tools.md) |
| `index.js::installSearchTools` | 创建**全局共享**的 `contextSignals` 实例，注入 `createSearchTools`，并监听宿主 `fs/observed` 事件 | [扩展命令与任务入口](extension-command-and-job-entrypoints.md) |
| `./cursor.js` | `contextSignals.version(agent)` 是本地检索 `revision` 的最后一段 | [搜索引用与分页游标](search-indexing-and-ranking-refs-and-cursor.md) |

运行环境要求（Node `>=24.9.0`）与打包装载方式见 `package.json`、`cordis.patch.yml`，详见 [构建、补丁、清单与环境配置](build-patch-manifest-and-environment-configuration.md)。配置开关 `searchEnabled`（默认 `true`）、`searchIndexWaitMs`（默认 `5000`）见 `index.js`；本层没有独立配置项。

## 上下文信号（signals.js）

`createContextSignals()` 返回一个闭包对象，内部用 `WeakMap` 以 `agent` 对象为键存储该 agent 的历史路径数组。使用 `WeakMap` 意味着 agent 生命周期结束后历史可被垃圾回收，无需显式清理；数组本身被裁剪到固定上界，避免长会话无限增长。

### 数据结构与接口

| 方法 | 签名 | 行为 |
| --- | --- | --- |
| `record` | `record(agent, workspace, filePath)` | 记录一次文件读取；无 `agent` 或 `filePath` 时直接返回 |
| `recent` | `recent(agent)` | 返回 `agent ? (histories.get(agent) || []) : []`，即按「最近读取优先」排列的相对 POSIX 路径数组 |
| `version` | `version(agent)` | 返回 `histories.get(agent).join('|')`，作为上下文版本指纹；无历史时为 `''` |

### `record` 的归一化与安全边界

1. `root = normalizeWorkspace(workspace)`：将工作区根归一化为绝对路径（Windows 上兼容 MSYS `/C/...` 形式）。
2. `absolute = path.resolve(root, String(filePath))`：把传入路径解析为绝对路径。
3. 边界检查：仅当 `absolute === root` 或 `absolute.startsWith(root + path.sep)` 时继续，否则静默丢弃——防止工作区外路径污染信号。
4. `relative = toPosixPath(path.relative(root, absolute))`：转为以 `/` 分隔的相对路径，与 `WorkspaceIndex` 中的 `files.path` / `components.path` 口径一致，保证后续与命中路径及调用图路径可直接相等比较。
5. 历史更新：`next = [relative, ...previous.filter(item => item !== relative)].slice(0, 20)`。即**移动到队首 + 去重 + 最多保留 20 条**，因此 `recent[0]` 是最近读取的文件，排序权重 `1 / (index + 1)` 自然按时间衰减。

### 信号写入点

同一个 `contextSignals` 实例在 `index.js::installSearchTools` 中创建，被以下路径共享写入：

- `codewiki_read.execute`：无论通过 `ref` 还是直接 `file_path` 读取，原生 `read.execute` 成功后调用 `recordRead(exec, result.path || mapped.file_path)`，其中 `recordRead = (exec, filePath) => contextSignals.record(exec.agent, resolveWorkspace(exec), filePath)`。
- `createSearchTools` 返回的 `recordObservation(filePath, exec)`：供外部观察结果复用同一记录入口。
- `ctx.on('fs/observed', ...)`：监听宿主文件观察事件，过滤条件为 `!exec.host && exec.name === 'read' && info?.kind === 'present' && exec.agent && target?.displayPath`，再用 `workingDirectory?.get?.(session) || session?.header?.cwd` 解析工作区并调用 `contextSignals.record`。这使得即使读取发生在 `codewiki_read` 之外，上下文信号也能同步更新。

```mermaid
sequenceDiagram
  participant Agent as 智能体
  participant Host as index.js (fs/observed)
  participant Read as codewiki_read (tools.js)
  participant Sig as signals.js
  participant Search as codewiki_search.respond
  participant Cursor as cursor.js

  Agent->>Read: codewiki_read(ref) 或 file_path
  Read->>Read: originalRead.execute(mapped, exec)
  Read->>Sig: recordRead → record(agent, workspace, path)
  Host->>Sig: fs/observed → record(agent, cwd, displayPath)
  Sig->>Sig: normalizeWorkspace + path.resolve + 前缀校验
  Sig->>Sig: toPosixPath + 去重前移 + slice(0, 20)
  Agent->>Search: codewiki_search(query, ...)
  Search->>Sig: recent(agent)
  Sig-->>Search: recentPaths（最多 20 条）
  Search->>Sig: version(agent)
  Sig-->>Search: recentPaths.join('|')
  Search->>Cursor: revision = index.revision(:wikiIndex.revision):contextVersion
  Note over Agent,Cursor: 任意一次读取改变 contextVersion 后<br/>翻阅旧 cursor 将收到 STALE_SEARCH_RESULT
```

## 调用图个性化（graphPersonalization）

`graphPersonalization(components, calls, recentPaths, query)` 将「最近读取路径」与「精确符号名命中」作为种子，在调用有向图上做 30 轮带传送（teleport）的 PageRank 式迭代，返回 `Map<path, score>`。输入由 `tools.js::respond()` 在 `index.structureReady` 为真时通过 `index.graphData()` 取得：

- `components`：来自 `components` 表，形如 `{ id, name, path }`。
- `calls`：来自 `calls` 表 `is_resolved = 1` 且两端组件均存在的边，已映射为 `{ callerPath, calleePath }`。

### 算法步骤

1. **构建种子 `seeds`**：
   - 对 `recentPaths` 中每个路径（按索引 `index`），累加权值 `1 / (index + 1)`；同一路径重复出现则累加。
   - 遍历 `components`，凡 `component.name === query` 者，对其 `component.path` 额外 `+1`。
   - 计算 `totalSeed = [...seeds.values()].reduce(...)`；**若 `totalSeed` 为 0，直接返回空 `Map()`**（既无最近读取、也无同名组件，不做传播）。
   - 归一化：将每个种子权重除以 `totalSeed`，使种子总权重为 1。
2. **构建路径全集 `paths` 与出边 `outgoing`**：
   - `paths` 初始包含所有 `components.path` 与所有种子路径；遍历 `calls` 时把 `callerPath`、`calleePath` 一并加入 `paths`，并在 `outgoing` 中建立 `callerPath → Set<calleePath>` 邻接关系（同一对调用边去重，但一条调用边对目标路径的贡献按出边数均分）。
3. **初始化排名**：`ranks = new Map([...paths].map(path => [path, seeds.get(path) || 0]))`，即种子路径从归一化权重出发，其余路径为 0。
4. **30 轮迭代**：每轮先构造 `next`，所有路径获得传送项 `0.15 * (seeds.get(path) || 0)`；再遍历 `ranks`：
   - 若有出边 `targets`：`0.85 * rank / targets.length` 均分给每个 `target`。
   - 若为汇点（无出边）：把 `0.85 * rank` 按种子权重 `weight` 重新投放到所有种子路径：`next.set(seed, next.get(seed) + 0.85 * rank * weight)`。这保证排名质量不会在叶节点泄漏。
   - 迭代结束后 `ranks = next`。
5. 返回 30 轮后的 `ranks`，由 `tools.js` 缓存到 `index.graphCache`。

### 缓存与触发条件

`tools.js::respond()` 仅在 `index.structureReady` 为真时计算图分数，缓存键为 `${index.revision}:${query}:${recentPaths.join(',')}`：

- `index.revision` 变化（文件对账发现变更或 `replaceStructure` 刷新结构）→ 缓存失效；
- `query` 变化 → 缓存失效；
- `recentPaths` 变化 → 缓存失效。

因此同一会话内连续搜索相同查询且未读取新文件时，30 轮迭代只执行一次；一旦 `codewiki_read` 更新了上下文，`recentPaths.join(',')` 改变，下一轮搜索会重新传播。若结构分析未就绪（`INDEX_NOT_READY`，例如 Python 分析超时或结构模式被降级），`graphScores` 保持空 `Map()`，个性化仅由 `recent` 项生效。

```mermaid
flowchart TB
  A["components / calls / recentPaths / query"] --> B["seeds = recentPaths 的 1/(index+1)<br/>+ name === query 的组件 +1"]
  B --> C{"totalSeed > 0?"}
  C -->|"否"| Z["返回空 Map"]
  C -->|"是"| D["seeds 归一化除以 totalSeed<br/>paths 加入组件与种子路径"]
  D --> E["calls 构建 outgoing<br/>callerPath → Set(calleePath)<br/>paths 加入两端路径"]
  E --> F["ranks 初始化<br/>种子路径取归一化权重，其余 0"]
  F --> G["迭代 30 轮"]
  G --> H["每路径传送项 0.15 × seed"]
  H --> I{"当前路径有出边?"}
  I -->|"有"| J["均分 0.85 × rank / 出边数<br/>累加到各 target"]
  I -->|"无（汇点）"| K["按种子权重投放<br/>0.85 × rank × weight 到各 seed"]
  J --> L["ranks = next"]
  K --> L
  L --> M{"已达 30 轮?"}
  M -->|"否"| G
  M -->|"是"| N["返回 Map&lt;path, graphScore&gt;<br/>供 personalizeHits 消费"]
```

## 命中个性化（personalizeHits）

`personalizeHits(hits, { recentPaths = [], graphScores = new Map() } = {})` 对已融合的命中做最终重排：

1. 构造 `recent = new Map(recentPaths.map((path, index) => [path, 1 / (index + 1)]))`，与种子构建使用相同的衰减函数。
2. 对每条命中（保留原始下标 `index` 用于稳定排序）：
   - `recentBoost = recent.get(hit.path) || 0`
   - `graphBoost = graphScores.get(hit.path) || 0`
   - 新分数：`score = (hit.score || 0) * (1 + 0.2 * recentBoost + 0.15 * graphBoost)`。最大加成系数约为 `1 + 0.2 * 1 + 0.15 * 1 = 1.35`（当最近读取权重与图分数都接近 1 时）。
   - 在 `scoreBreakdown` 上追加 `context: { recent: recentBoost, graph: graphBoost }`，使排序依据可解释、可调试。
3. 排序规则：`b.hit.score - a.hit.score || a.index - b.index`，即分数降序，同分按原始顺序稳定排列；最后映射回 `hit` 数组。

注意：加成系数作用于**文件路径**而非行号，因此同一文件的多个命中会一并提升；`scoreBreakdown.context` 与上游 `scoreBreakdown`（`exactSymbol`、`resolvedCall`、`exact`、`bm25`、`cjkBigram`、`rrf`）并存，不被覆盖。

## 多路倒数排名融合（rrfFuse）

`rrfFuse(sets, limit = 20)` 将不同检索通道的命中列表按权重融合为单一有序列表。`sets` 中每项形如 `{ hits, weight }`，`weight` 缺省为 `1`。`tools.js` 中的典型组合：

| 场景 | 融合通道与权重 |
| --- | --- |
| `auto` + 标识符查询（`>= 3` 字符）、`corpus !== 'wiki'` | `searchSymbol` 权重 `2`（结构就绪时）、`searchExact` 权重 `1`、`wikiIndex.searchExact` 权重 `WIKI_FUSION_WEIGHT = 5` |
| `auto` + 非标识符查询 + `wikiIndex` | `index.searchLexical` 权重 `1`、`wikiIndex.searchLexical` 权重 `5` |
| `symbol` / `references` + `wikiIndex` | 结构命中权重 `2`、`wikiIndex.searchExact` 权重 `5` |
| `exact` + `wikiIndex` | `index.searchExact` 权重 `1`、`wikiIndex.searchExact` 权重 `5` |

`WIKI_FUSION_WEIGHT = 5` 的取值在 `tools.js` 中有明确注释：Wiki 首位命中需压过代码 `symbol + exact` 双路合并（权重 `2 + 1 = 3`）再叠最大上下文加成（×1.35 ≈ 4.05），因此首位 Wiki 命中取 `5 / 61` 保持最高优先；后续名次因分母 `60 + rank + 1` 增大，仍可能被代码双路命中反超。

### 合并规则

- **去重键**：`${hit.path}:${hit.line}`。同一路径同一行在不同通道出现时合并为一条命中。
- **贡献值**：`contribution = weight / (60 + index + 1)`，`index` 为该通道内的 0 基排名（RRF 常数 60）。
- **分数与明细**：首次出现时 `score = contribution`、`scoreBreakdown.rrf = contribution`、`matchedBy = [hit.kind]`；再次出现时累加 `score`，合并 `scoreBreakdown` 并保留累计 `rrf`，`matchedBy` 取所有 `hit.kind` 的去重并集。
- **代表命中升级**：`KIND_PRIORITY = { definition: 0, reference: 1, exact: 2, lexical: 3 }`，优先级数字越小越具体；未知 `kind` 视作 `9`。若新命中的 `kind` 优先级更高，则升级 `current.kind`，并用新命中的 `symbol` / `endLine` 补齐（仅在非空时覆盖）。
- **最终排序**：`score` 降序 → `KIND_PRIORITY` 升序 → `path.localeCompare` 升序 → `line` 升序，最后 `slice(0, limit)`。

```mermaid
flowchart TB
  A["sets: 多路 { hits, weight }"] --> B["遍历每个 set<br/>weight = set.weight ?? 1"]
  B --> C["遍历 set.hits（index 从 0 起）"]
  C --> D["key = path + ':' + line<br/>contribution = weight / (60 + index + 1)"]
  D --> E{"merged 中已有该 key?"}
  E -->|"否"| F["新建命中<br/>score = contribution<br/>scoreBreakdown.rrf = contribution<br/>matchedBy = [kind]"]
  E -->|"是"| G["score += contribution<br/>合并 scoreBreakdown<br/>matchedBy 去重并集"]
  G --> H{"新命中 kind 优先级<br/>高于当前代表命中?"}
  H -->|"是"| I["升级 kind / symbol / endLine"]
  H -->|"否"| J["保留当前代表命中"]
  F --> K["排序: score 降序<br/>→ KIND_PRIORITY 升序<br/>→ path 升序 → line 升序"]
  I --> K
  J --> K
  K --> L["slice(0, limit) → 融合命中"]
```

## 端到端排序流水线

以下时序展示一次本地索引检索中，信号、排序与分页/引用如何串联。注意 `rrfFuse` 先于 `personalizeHits`，而 `graphPersonalization` 与 `personalizeHits` 在 `respond()` 内紧邻执行；`nativeSearch` 回退路径**不经过**本排序层，直接使用原生 grep 返回顺序（其 `score` 为 `null`）。

```mermaid
sequenceDiagram
  participant Agent as 智能体
  participant Tools as codewiki_search.respond (tools.js)
  participant Store as WorkspaceIndex (store.js)
  participant Sig as signals.js
  participant Rank as rank.js
  participant Cursor as cursor.js / refs.js

  Agent->>Tools: codewiki_search(query, mode, cursor?)
  Tools->>Store: searchSymbol / searchExact / searchLexical / searchReferences
  Store-->>Tools: 各通道 rawHits（含 score / scoreBreakdown / contentHash）
  Tools->>Rank: rrfFuse(sets, wanted)
  Rank-->>Tools: fusedHits
  Tools->>Sig: recent(agent) / version(agent)
  Sig-->>Tools: recentPaths / contextVersion
  opt index.structureReady
    Tools->>Store: graphData()（命中 graphCache 键则复用）
    Store-->>Tools: components + calls
    Tools->>Rank: graphPersonalization(components, calls, recentPaths, query)
    Rank-->>Tools: graphScores
  end
  Tools->>Rank: personalizeHits(fusedHits, { recentPaths, graphScores })
  Rank-->>Tools: rankedHits（score 已叠加 context 加成）
  Tools->>Cursor: cursorPage(rankedHits, args, mode, query, revision)
  Note over Tools,Cursor: revision = index.revision(:wikiIndex.revision):contextVersion
  Cursor-->>Tools: { hits: page, nextCursor }
  Tools->>Cursor: presentHits → computeRef（contentHash 校验）
  Tools-->>Agent: JSON(hits, nextCursor, indexStatus, coverage, timing)
```

## 设计特性与边界

| 维度 | 说明 |
| --- | --- |
| 无外部依赖 | `rank.js` 为纯函数集合；`signals.js` 仅使用 `node:path` 与 `store.js` 的路径工具，便于单独测试与复用 |
| 状态隔离 | 上下文历史以 `agent` 为键存于 `WeakMap`；不同 agent 的读取历史互不干扰，agent 销毁后自动回收 |
| 有界内存 | 每个 agent 最多 20 条路径；`graphCache` 仅保留最近一组键值，随 `revision` / `query` / `recentPaths` 覆盖 |
| 确定性 | 排序在同分时回退到原始下标或 `(path, line)` 字典序，不依赖哈希表遍历顺序；`graphPersonalization` 的迭代次数固定为 30 |
| 静默降级 | 种子为空时 `graphPersonalization` 返回空 `Map`；`record` 对无 `agent`、无 `filePath` 或越界路径静默跳过；本层不抛出业务错误码 |
| 与游标一致性 | `contextSignals.version(agent)` 参与 `revision`，使「搜索 → 读取 → 继续翻页」自动失效旧游标，详见 [搜索引用与分页游标](search-indexing-and-ranking-refs-and-cursor.md) |

## 与其他模块的关系

- 父模块与全局视角：[搜索索引与排序](search-indexing-and-ranking.md)、[工作区智能与分析器校验](workspace-intelligence-and-analyzer-validation.md)。
- 上游调用与事件源：[查询工具与编排](search-indexing-and-ranking-query-tools.md)（`respond()`、`recordRead`、`recordObservation`、`WIKI_FUSION_WEIGHT`）、[扩展命令与任务入口](extension-command-and-job-entrypoints.md)（`installSearchTools` 与 `fs/observed`）。
- 数据与路径基础：[本地索引与结构分析](search-indexing-and-ranking-local-index-and-structure.md)（`WorkspaceIndex.graphData`、`search*`、`revision`、`normalizeWorkspace`、`toPosixPath`、`analyzeWorkspace` 产出的结构）。
- 下游一致性：[搜索引用与分页游标](search-indexing-and-ranking-refs-and-cursor.md)（`cursorPage` 使用 `contextSignals.version` 拼装 `revision`）。
- 图分析器校验脚本：[FSoft 引擎图探针与校验器](fsoft-engine-graph-probes-and-analyzer-validation.md)（与本层消费的 `components` / `calls` 结构同源）。
