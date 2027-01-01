---
title: 工作区搜索排序、上下文信号、分页游标与搜索引用
type: module
source_files:
  - lib/search/cursor.js
  - lib/search/rank.js
  - lib/search/refs.js
  - lib/search/signals.js
tags: []
generated_by: fsoft-native
fsoft_page: User-Facing_Extension_and_Workspace_Intelligence_Layer/Workspace_Search_and_Indexing/Workspace_Search_and_Indexing_ranking_and_refs.md
---
# 工作区搜索排序、上下文信号、分页游标与搜索引用

## 简介

本模块是 `dsh-codewiki` 工作区搜索链路中的「排序与引用」层，由四个无状态/轻状态工具文件组成：

- `lib/search/signals.js`：`createContextSignals`，按 agent 维护最近读取/观察文件路径的会话级上下文信号。
- `lib/search/rank.js`：`graphPersonalization`、`personalizeHits`、`rrfFuse`，负责基于调用图和最近访问路径的个性化排序，以及多路召回结果的 RRF（Reciprocal Rank Fusion）融合。
- `lib/search/cursor.js`：`requestedHitCount`、`cursorPage`，负责签名化、防篡改、防过期的分页游标。
- `lib/search/refs.js`：`encodeSearchRef`、`hashFileContent`、`refForCurrentFile`、`parseSearchRef`、`searchRefWindow`、`resolveSearchRef`，负责生成与校验携带内容哈希的搜索引用（ref），把 `codewiki_search` 的命中安全地传递给 `codewiki_read`。

这些组件本身不直接注册工具、不持有 SQLite 索引，而是被 [Workspace_Search_and_Indexing_search_tools.md](workspace-search-and-indexing-search-tools.md) 中的 `createSearchTools` 编排调用；索引的读写与结构图数据来自 [Workspace_Search_and_Indexing_index_store.md](workspace-search-and-indexing-index-store.md) 中的 `WorkspaceIndex` 与 `normalizeWorkspace` / `toPosixPath` / `MAX_FILE_BYTES`。整体搜索子系统见 [../Workspace_Search_and_Indexing.md](workspace-search-and-indexing.md)。

## 架构与依赖关系

```mermaid
flowchart TB
  subgraph Tools["工具编排层 lib/search/tools.js"]
    Search["codewiki_search.execute"]
    Read["codewiki_read.execute"]
    Present["presentHits / computeRef"]
    Render["output.render"]
  end

  subgraph Module["本模块：排序与引用层"]
    Signals["signals.js<br/>createContextSignals"]
    Rank["rank.js<br/>graphPersonalization<br/>personalizeHits<br/>rrfFuse"]
    Cursor["cursor.js<br/>requestedHitCount<br/>cursorPage"]
    Refs["refs.js<br/>encodeSearchRef<br/>hashFileContent<br/>refForCurrentFile<br/>parseSearchRef<br/>searchRefWindow<br/>resolveSearchRef"]
  end

  subgraph Store["索引与存储层 lib/search/store.js"]
    Index["WorkspaceIndex<br/>graphData / search* / revision"]
    Helpers["normalizeWorkspace<br/>toPosixPath<br/>MAX_FILE_BYTES"]
  end

  Search --> Signals
  Search --> Rank
  Search --> Cursor
  Search --> Present
  Search --> Index
  Present --> Refs
  Read --> Refs
  Render --> Refs
  Rank -.->|调用图与归一化工具| Store
  Signals --> Helpers
  Refs --> Helpers
  Cursor -.->|revision 由 tools.js 构造| Signals
```

依赖边界说明：

- `signals.js` 与 `refs.js` 依赖 `store.js` 的 `normalizeWorkspace`、`toPosixPath`、`MAX_FILE_BYTES`；`rank.js` 与 `cursor.js` 不依赖任何仓库内模块。
- `tools.js` 是本模块唯一的调用方：`createSearchTools` 通过 `options.contextSignals` 允许注入自定义信号实现，默认 `createContextSignals()`。
- `get` 类配置（`searchEnabled`、`searchIndexWaitMs`、`nativeEnginePython`）由 `tools.js` 读取后驱动本模块的调用时机，见 [Workspace_Search_and_Indexing_search_tools.md](workspace-search-and-indexing-search-tools.md)。插件装配与配置默认值见 [../../User-Facing_Extension_and_Workspace_Intelligence_Layer.md](user-facing-extension-and-workspace-intelligence-layer.md) 与 [../../Packaging,_Environment,_and_Verification_Tooling/Build,_Packaging,_and_Configuration.md](build-packaging-and-configuration.md) 中引用的 `package.json`、`cordis.patch.yml`。

## 核心功能详述

### 1. 上下文信号 `createContextSignals`

`createContextSignals()` 返回一个以 `WeakMap` 为后端的轻量信号收集器，键是 `exec.agent` 对象，值是该 agent 的最近文件路径列表（POSIX 相对路径）：

| 方法 | 行为 |
| --- | --- |
| `record(agent, workspace, filePath)` | 无 `agent` 或 `filePath` 直接返回；用 `normalizeWorkspace(workspace)` 解析绝对路径并做工作区边界校验（`absolute === root` 或以 `root + path.sep` 开头），越界路径静默忽略。将 `toPosixPath(path.relative(root, absolute))` 置于列表头部并去重，保留最多 20 条。 |
| `recent(agent)` | 返回最近访问路径数组（最新在前），无记录返回 `[]`。 |
| `version(agent)` | 将列表以 `|` 拼接成字符串，作为分页 `revision` 的组成部分，agent 读取文件后会使旧游标失效。 |

记录来源有三处：`codewiki_read` 使用 `ref` 或直接 `file_path` 完成读取后调用 `recordRead`；`codewiki_search` 以 `file_path` 读取后调用 `recordRead`；外部可通过 `createSearchTools().recordObservation(filePath, exec)` 显式上报一次观察。采用 `WeakMap` 使得 agent 对象销毁后历史自动回收，不产生跨会话泄漏。

### 2. 排序与融合 `lib/search/rank.js`

常量 `KIND_PRIORITY = { definition: 0, reference: 1, exact: 2, lexical: 3 }`，未知 kind 的优先级按 `9` 处理。

#### 2.1 `graphPersonalization(components, calls, recentPaths, query)`

基于 `WorkspaceIndex.graphData()` 提供的 `{ components, calls }` 计算每个文件路径的图个性化权重（类似带重启的 PageRank，固定 30 轮迭代）：

1. **种子构造**：`recentPaths` 按索引 `index` 赋权 `1 / (index + 1)`；`components` 中 `component.name === query` 的组件所在路径额外加 `1`。种子路径和调用图出现的所有路径合并进 `paths`。
2. **归一化**：若种子总权重为 0 返回空 `Map`；否则所有种子权重除以总权重。
3. **有向图**：`calls` 中每条调用构造 `callerPath -> Set(calleePath)` 的出边集合，并把两端路径加入 `paths`。
4. **迭代**：初始 `ranks` 在非种子路径上为 0；每轮先按 `0.15 * seedWeight` 做「重启/传送」项，再把上一轮 rank 的 `0.85` 沿出边均分；对没有出边的悬挂节点，将 `0.85 * rank` 按种子权重重新分配给全部种子。

结果是「路径 → 归一化权重」的 `Map`，在 `tools.js` 中以 `${index.revision}:${query}:${recentPaths.join(',')}` 为缓存键缓存在 `index.graphCache`。

#### 2.2 `personalizeHits(hits, { recentPaths, graphScores })`

对每个命中计算两项上下文加成：

- `recentBoost = recent.get(hit.path) || 0`，其中 `recent` 为 `recentPaths` 的 `1/(index+1)` 映射（未归一化，第一位最大为 1）。
- `graphBoost = graphScores.get(hit.path) || 0`。

新分数为 `(hit.score || 0) * (1 + 0.2 * recentBoost + 0.15 * graphBoost)`，同时在 `scoreBreakdown.context` 记录 `{ recent, graph }` 以便调试与结果解释。最大乘数为 `1 + 0.2 + 0.15 = 1.35`。排序按新分数降序，分数相同时按原始下标 `index` 升序稳定保序。

#### 2.3 `rrfFuse(sets, limit = 20)`

将多路召回结果融合为单一有序列表，每条结果集可带 `weight`（默认 1）：

- 去重键为 `${hit.path}:${hit.line}`；命中在第 `index` 位的 RRF 贡献为 `weight / (60 + index + 1)`。
- 重复命中累加 `score`，合并 `scoreBreakdown`（写入累计 `rrf` 值）与 `matchedBy`（命中 kind 的去重并集，用于结果展示）。
- 若新命中的 `KIND_PRIORITY` 更高（数值更小），则升级保留的 `kind`，并补齐 `symbol` 与 `endLine`。
- 最终按 `score` 降序、`KIND_PRIORITY` 升序、`path.localeCompare` 升序、`line` 升序排序，截取前 `limit` 条。

`tools.js` 在 `both` 语料下以 `WIKI_FUSION_WEIGHT = 5` 给 Wiki 命中加权：首位 Wiki 命中得 `5/61 ≈ 0.082`，高于代码 `symbol`(权重 2) + `exact`(权重 1) 双路融合，也高于其叠加最大上下文加成后的 `4.05/61`；这保证了有已编译 CodeWiki 时 Wiki 首位命中优先，而后续名次的 Wiki 命中仍可能被代码双路命中反超。

融合的典型组合（见 `codewiki_search.execute`）：

| 场景 | 融合输入 |
| --- | --- |
| `auto` + 标识符查询（长度 >= 3） | `searchSymbol`（权重 2，结构就绪时）+ `searchExact`（权重 1）+ `wikiIndex.searchExact`（权重 5） |
| `auto` + 非标识符查询 | `searchLexical`（权重 1）+ `wikiIndex.searchLexical`（权重 5） |
| `symbol` / `references` | 结构命中（权重 2）+ `wikiIndex.searchExact`（权重 5） |
| `exact` | `index.searchExact`（权重 1）+ `wikiIndex.searchExact`（权重 5） |

融合之后统一进入 `respond()`，先做 `personalizeHits` 再做 `cursorPage`。

### 3. 分页游标 `lib/search/cursor.js`

游标是 base64url 编码的 JSON 对象 `{ signature, offset, revision }`。

- `signature(args, mode, query)`：对 `{ query, mode, corpus: args.corpus || 'code', path: args.path || '', include: args.include || '', limit: args.limit || 20 }` 做 `JSON.stringify`。调用方必须先把 `args.corpus` 规范化（解析默认语料后写回），否则签名会与实际检索语料不一致。
- `parse(cursor)`：base64url 解码 + `JSON.parse`，失败抛 `INVALID_SEARCH_CURSOR: cursor 不是有效的分页游标`。
- `requestedHitCount(args, mode, query)`：无 cursor 返回 `limit + 1`；有 cursor 时校验签名与 `offset`（必须为非负整数），返回 `offset + limit + 1`。多取 1 条是为了让 `rrfFuse` 在融合与重排后仍有余量填满当前页并判断是否存在下一页。此时尚未校验 `revision`，以确保结果变化时能给出更准确的 `STALE_SEARCH_RESULT`。
- `cursorPage(hits, args, mode, query, revision)`：校验签名，若有 cursor 还校验 `cursor.revision !== revision` → `STALE_SEARCH_RESULT: 分页期间结果已变化，请重新搜索`；切片 `hits.slice(offset, offset + limit)`；当 `hits.length > offset + limit` 时生成指向 `offset + limit` 的 `nextCursor`，否则为 `null`。

`revision` 的构造分两条路径：

- 本地索引路径：`${wikiIndex ? `${index.revision}:${wikiIndex.revision}` : index.revision}:${contextSignals.version(exec.agent)}`，即文件对账/结构替换版本号加上 agent 的读取历史。
- `nativeSearch` 回退路径：对 `canonicals` 的 `matches` 与 `incomplete` 拼接串做 SHA-256。

```mermaid
flowchart LR
  A["requestedHitCount(args, mode, query)"] --> B{"有 cursor?"}
  B -- "否" --> C["wanted = limit + 1"]
  B -- "是" --> D["parse + 校验 signature 与 offset"]
  D --> E["wanted = offset + limit + 1"]
  C --> F["召回 / rrfFuse(wanted) / personalizeHits"]
  E --> F
  F --> G["cursorPage(ranked, args, mode, query, revision)"]
  G --> H{"有 cursor 且 revision 不同?"}
  H -- "是" --> I["STALE_SEARCH_RESULT"]
  H -- "否" --> J["slice(offset, offset + limit)"]
  J --> K{"hits.length > offset + limit?"}
  K -- "是" --> L["生成 nextCursor"]
  K -- "否" --> M["nextCursor = null"]
```

### 4. 搜索引用 `lib/search/refs.js`

搜索引用使 `codewiki_search` 返回的命中可以被 `codewiki_read` 精确、安全地重新打开，同时检测文件在两次调用之间是否被修改。

**编码格式**：`encodeSearchRef(hit)` 将 `{ v: 1, path: hit.path, line: hit.line, endLine: hit.endLine, hash: hit.contentHash }` 序列化为 base64url。`path` 为工作区相对 POSIX 路径，`hash` 为文件内容的完整 SHA-256（64 位小写十六进制）。

**内容哈希**：`hashFileContent(absolute)` 以 1MiB 缓冲分块读取文件，同时维护两个 SHA-256：

- `fullHash`：完整内容的哈希，写入 ref 并用于 `resolveSearchRef` 的最终校验。
- `prefixHash`：仅前 `MAX_FILE_BYTES`（16MiB，定义于 `store.js`）的哈希；当文件超过该上限时，`indexedHash` 取 `prefixHash` 以对齐 `store.js::readSourceFile` 中索引 `content_hash` 的计算口径。
- 每读完一块 `await new Promise(resolve => setImmediate(resolve))` 让出事件循环，避免大文件哈希阻塞 DSH 主线程与同进程工具调用；`ENOENT` 转为 `STALE_SEARCH_RESULT: 文件已移动或删除，请重新搜索`。

**生成**：`refForCurrentFile(workspace, filePath, line, endLine = line, expectedHash = null, digest = null)`：

1. 用 `normalizeWorkspace` + `path.resolve` 校验目标位于工作区内，否则 `PATH_OUTSIDE_WORKSPACE`。
2. 复用传入的 `digest` 或调用 `hashFileContent`；若提供 `expectedHash`（来自索引的 `contentHash`），按 `size > MAX_FILE_BYTES ? prefixHash : fullHash` 复核，不一致则 `STALE_SEARCH_RESULT: 返回前复核发现文件已变化，请重新搜索`。
3. 行号收敛：`startLine = max(1, 整数 line 或 1)`，`boundedEnd = min(requestedEnd, startLine + 1999)`，保证窗口最多 2000 行。
4. 路径转 POSIX 相对路径，调用 `encodeSearchRef` 并以 `content.fullHash` 作为 `hash`。

在 `tools.js` 中，`presentHits` 通过 `computeRef` 按绝对路径缓存 `digest`，避免同一批次命中重复哈希同一文件；`nativeSearch` 因命中无 `contentHash`，以 `expectedHash = null` 调用 `computeRef`。

**解析与消费**：

- `parseSearchRef(ref)`（内部函数）校验 base64url/JSON 可解析，且 `v === 1`、非空字符串 `path`、整数 `line >= 1`、整数 `endLine >= line`、窗口行数 `<= 2000`、`hash` 匹配 `/^[a-f0-9]{64}$/`；否则抛 `INVALID_SEARCH_REF` 开头的错误。
- `searchRefWindow(ref)`：同步返回 `{ offset: value.line, limit: value.endLine - value.line + 1 }`。`codewiki_read.output.render` 是同步的，不能调用异步的 `resolveSearchRef`，因此在渲染阶段直接使用 ref 自带的行窗口回填 `file_path` 与 `limit`，保证原生 read 的字节截断提示（`Output capped`）不丢失。
- `resolveSearchRef(ref, workspace)`：解析并校验工作区边界后重新 `hashFileContent`，要求 `digest.fullHash === value.hash`（**始终比较完整哈希**，即使文件超 16MiB），不一致则 `STALE_SEARCH_RESULT: 文件已变化，请重新搜索后再读取`；通过则返回 `{ file_path: absolute, offset: value.line, limit: value.endLine - value.line + 1 }`，由 `codewiki_read.execute` 转交原始 DSH read 工具。

```mermaid
sequenceDiagram
  participant Agent as DSH Agent
  participant Search as codewiki_search
  participant Rank as rank.js / signals.js / cursor.js
  participant Refs as refs.js
  participant Read as codewiki_read
  participant Origin as 原始 DSH read

  Agent->>Search: query, mode, corpus, limit, cursor
  Search->>Rank: requestedHitCount(args, mode, query)
  Rank-->>Search: wanted = offset + limit + 1
  Search->>Rank: graphPersonalization(components, calls, recentPaths, query)
  Search->>Rank: rrfFuse(sets, wanted)
  Search->>Rank: personalizeHits(rawHits, { recentPaths, graphScores })
  Search->>Rank: cursorPage(ranked, args, mode, query, revision)
  Rank-->>Search: { hits: page, nextCursor }
  loop 每个 page.hit
    Search->>Refs: computeRef -> hashFileContent + refForCurrentFile(..., contentHash)
    Refs-->>Search: base64url ref
  end
  Search-->>Agent: hits[].ref, nextCursor, scoreBreakdown
  Agent->>Read: ref
  Read->>Refs: resolveSearchRef(ref, workspace)
  Refs->>Refs: parseSearchRef + 边界校验 + hashFileContent
  alt fullHash 一致
    Refs-->>Read: { file_path, offset, limit }
    Read->>Origin: execute(mapped)
    Origin-->>Read: 读取结果
    Read->>Rank: recordRead -> contextSignals.record(agent, workspace, path)
    Read-->>Agent: 文件内容
  else 文件已变化
    Refs-->>Agent: STALE_SEARCH_RESULT
  end
```

```mermaid
flowchart TB
  A["encodeSearchRef(hit)<br/>v=1, path, line, endLine, fullHash"] --> B["parseSearchRef(ref)<br/>版本/路径/行号/2000 行/64 位 hex"]
  B --> C{"调用场景"}
  C -- "output.render 同步路径" --> D["searchRefWindow(ref)<br/>offset, limit"]
  C -- "codewiki_read 执行路径" --> E["resolveSearchRef(ref, workspace)<br/>路径边界校验"]
  E --> F["hashFileContent(absolute)<br/>1MiB 分块 + setImmediate"]
  F --> G{"fullHash == ref.hash?"}
  G -- "是" --> H["返回 file_path, offset, limit<br/>交由原始 read"]
  G -- "否" --> I["STALE_SEARCH_RESULT"]
  B -. "格式非法" .-> J["INVALID_SEARCH_REF"]
  E -. "越界" .-> K["PATH_OUTSIDE_WORKSPACE"]
```

### 5. 错误码与失败语义

| 错误码 | 抛出位置 | 触发条件与语义 |
| --- | --- | --- |
| `INVALID_SEARCH_CURSOR` | `cursor.js::parse`、`requestedHitCount`、`cursorPage` | 游标非法、与当前 query/mode/corpus/path/include/limit 签名不匹配，或 offset 非非负整数。 |
| `STALE_SEARCH_RESULT` | `cursor.js::cursorPage` | 分页期间索引 revision 或上下文信号版本发生变化，需重新搜索。 |
| `STALE_SEARCH_RESULT` | `refs.js::hashFileContent` | 文件在生成 ref 时已不存在（`ENOENT`）。 |
| `STALE_SEARCH_RESULT` | `refs.js::refForCurrentFile` | 返回前按 `expectedHash` 复核发现文件已变化（大文件按 16MiB 前缀哈希比较）。 |
| `STALE_SEARCH_RESULT` | `refs.js::resolveSearchRef` | 读取时完整 SHA-256 与 ref 中记录的不一致，需重新搜索后再读取。 |
| `PATH_OUTSIDE_WORKSPACE` | `refs.js::refForCurrentFile`、`resolveSearchRef` | 解析后的绝对路径不在 `normalizeWorkspace(workspace)` 根目录内。 |
| `INVALID_SEARCH_REF` | `refs.js::parseSearchRef` | ref 的版本、路径、行号窗口（<= 2000 行）或 hex 哈希不合法。 |

`signals.js::record` 对越界路径采取静默忽略而非抛错，因为记录上下文不应打断读取流程。

## 与其他模块的关系

- [Workspace_Search_and_Indexing_search_tools.md](workspace-search-and-indexing-search-tools.md)：`createSearchTools` 是本模块的编排者，负责语料判定、`revision` 构造、`graphCache` 缓存、`WIKI_FUSION_WEIGHT` 加权、`computeRef` 摘要复用以及把 `codewiki_read` 的 ref 解析结果转交原始 read。
- [Workspace_Search_and_Indexing_index_store.md](workspace-search-and-indexing-index-store.md)：`WorkspaceIndex` 提供 `graphData()`、`revision`、各路 `search*` 结果（含 `contentHash`、`scoreBreakdown`、`kind`）以及 `normalizeWorkspace` / `toPosixPath` / `MAX_FILE_BYTES` 常量；调用图来源 `analyzeWorkspace` 由 [../../Documentation_Production_and_FSoft_Engine_Runtime/FSoft_Engine_Python_Runtime.md](fsoft-engine-python-runtime.md) 中的 Python 运行时支撑。
- [../Workspace_Search_and_Indexing.md](workspace-search-and-indexing.md)：搜索子系统总览。
- [../../Packaging,_Environment,_and_Verification_Tooling/Build,_Packaging,_and_Configuration.md](build-packaging-and-configuration.md)：`package.json` 声明 `type: module`、`engines.node >= 24.9.0` 与 `@vscode/ripgrep` 依赖，`cordis.patch.yml` 以 id `codewiki`、`config: {}` 装配插件；本模块随 `lib` 目录一起打包发布。
