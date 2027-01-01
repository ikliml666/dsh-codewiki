---
title: 搜索结果排序、分页与引用
type: module
source_files:
  - lib/search/cursor.js
  - lib/search/rank.js
  - lib/search/refs.js
  - lib/search/signals.js
tags: []
generated_by: fsoft-native
fsoft_page: Shared_Foundation,_Artifact_State,_and_Workspace_Services/Workspace_Search_and_Ranking/Workspace_Search_and_Ranking_ranking_pagination_and_refs.md
---
# 搜索结果排序、分页与引用

本模块是 `dsh-codewiki` 本地搜索链路的「结果加工层」，负责把索引与图分析产出的原始命中（hit）转换为可稳定翻页、可安全读取的 `codewiki_search` 响应。它包含四个文件：`lib/search/signals.js`（上下文读取信号）、`lib/search/rank.js`（图个性化与 RRF 融合）、`lib/search/cursor.js`（游标分页与一致性校验）、`lib/search/refs.js`（内容寻址的搜索引用）。

索引构建、SQLite 存储与 FSoft 分析器调用见 [索引与结构分析层](workspace-search-and-ranking.md#索引与结构分析层)；`codewiki_search` / `codewiki_read` 两个工具的完整执行逻辑与原生 grep 回退见 [搜索工具](workspace-search-and-ranking-tools.md)。

## 1. 模块定位与架构

在整体系统中，本模块位于 `WorkspaceIndex` 之上、`createSearchTools` 之下，是纯函数/无状态服务（除 `createContextSignals` 的每 agent 历史表外）。它不直接访问 SQLite、不启动子进程，只依赖 `store.js` 提供的路径归一化与文件大小上限。

```mermaid
flowchart TB
    subgraph Ext["外部输入"]
        A1["宿主 fs/observed 与 codewiki_read 读操作"]
        A2["WorkspaceIndex.graphData()"]
        A3["WorkspaceIndex.search*() 原始 hits"]
    end

    subgraph Tools["lib/search/tools.js（见搜索工具页）"]
        T1["createSearchTools / respond()"]
        T2["codewiki_search / codewiki_read"]
    end

    subgraph Current["本模块"]
        S["signals.js<br/>createContextSignals"]
        R["rank.js<br/>graphPersonalization / personalizeHits / rrfFuse"]
        C["cursor.js<br/>requestedHitCount / cursorPage"]
        F["refs.js<br/>encodeSearchRef / hashFileContent<br/>refForCurrentFile / searchRefWindow / resolveSearchRef"]
    end

    subgraph Store["lib/search/store.js（见索引与分析页）"]
        ST["WorkspaceIndex / normalizeWorkspace<br/>toPosixPath / MAX_FILE_BYTES"]
    end

    A1 --> S
    A2 --> R
    A3 --> T1
    S -->|"recentPaths + version"| T1
    S -->|"recentPaths"| R
    R -->|"graphScores"| T1
    T1 --> R
    R -->|"排序后的全量 hits"| C
    ST -->|"revision / 路径工具 / 16MiB 上限"| C
    ST -->|"路径工具 / 16MiB 上限"| F
    C -->|"page.hits + nextCursor"| T1
    T1 -->|"生成引用"| F
    F -->|"ref 字符串"| T2
    T2 -->|"codewiki_read(ref) 解析"| F
    T1 -->|"响应 JSON"| T2
```

### 1.1 组件职责一览

| 文件 | 导出函数 | 职责 |
| --- | --- | --- |
| `lib/search/signals.js` | `createContextSignals` | 以 `WeakMap` 按 agent 记录最近读取/观察的文件路径，输出最近路径列表与版本指纹 |
| `lib/search/rank.js` | `graphPersonalization` | 在组件调用图上做带种子重启的近似 PageRank 传播，给出每个文件的图权重 |
| `lib/search/rank.js` | `personalizeHits` | 结合最近读取加权与图权重重排命中，并把上下文分解写入 `scoreBreakdown.context` |
| `lib/search/rank.js` | `rrfFuse` | 用 Reciprocal Rank Fusion 融合多路检索结果，处理去重、`matchedBy` 与命中类型升级 |
| `lib/search/cursor.js` | `requestedHitCount` | 根据游标与 `limit` 计算本次需要从排序结果中取多少条（额外多取 1 条） |
| `lib/search/cursor.js` | `cursorPage` | 校验游标签名与修订号，切片出页并编码下一页游标 |
| `lib/search/refs.js` | `encodeSearchRef` | 把命中位置与内容 hash 编码为 base64url 引用字符串 |
| `lib/search/refs.js` | `hashFileContent` | 分块计算整文件 SHA-256 与前 16MiB 前缀 SHA-256，期间让出事件循环 |
| `lib/search/refs.js` | `refForCurrentFile` | 对当前磁盘文件复核内容 hash 并生成带行窗口的引用 |
| `lib/search/refs.js` | `parseSearchRef` | 解码并校验引用结构（内部函数） |
| `lib/search/refs.js` | `searchRefWindow` | 同步解析引用中的 `{ offset, limit }`，供 `output.render` 使用 |
| `lib/search/refs.js` | `resolveSearchRef` | 解析引用并再次核验文件 hash，返回原生 `read` 所需参数 |

## 2. 上下文信号：`createContextSignals`

`lib/search/signals.js` 维护一个按 `agent` 对象为键的 `WeakMap`，因此 agent 销毁后历史自动回收，不存在跨会话泄漏。

- `record(agent, workspace, filePath)`：
  - 忽略缺少 `agent` 或 `filePath` 的调用；用 `normalizeWorkspace(workspace)` 归一化工作区根，再 `path.resolve(root, String(filePath))` 得到绝对路径。若解析结果不等于 `root` 且不以 `root + path.sep` 开头，直接忽略（防止越界路径污染信号）。
  - 转成 POSIX 相对路径 `toPosixPath(path.relative(root, absolute))`，采用「最近读优先」的去重队列：`[relative, ...previous.filter(item => item !== relative)].slice(0, 20)`，即最多保留最近 20 个不同文件。
- `recent(agent)`：返回该 agent 的相对路径数组（无历史返回 `[]`）。
- `version(agent)`：把数组用 `|` 拼接成字符串，作为上下文指纹参与分页 `revision`。

数据来源在 扩展入口与生命周期 的 `installSearchTools` 中：宿主 `fs/observed` 事件（`exec.name === 'read'` 且 `info.kind === 'present'`）以及 `codewiki_read` 成功执行后的 `recordRead` 都会调用 `contextSignals.record`。

`version(agent)` 被拼进 `respond()` 的 `revision`：

```js
const revision = `${wikiIndex ? `${index.revision}:${wikiIndex.revision}` : index.revision}:${contextSignals.version(exec.agent)}`
```

这意味着即使源码未变，只要 agent 读取了新的文件，`revision` 也会变化，从而让旧的翻页游标失效并提示重新搜索——这保证个性化排序在翻页期间语义一致。

## 3. 排序与融合：`lib/search/rank.js`

### 3.1 图个性化 `graphPersonalization(components, calls, recentPaths, query)`

输入来自 `WorkspaceIndex.graphData()`：`components` 为 `{ id, name, path }`，`calls` 为 `{ callerPath, calleePath }`（仅已解析调用边），以及 `recentPaths` 和 `query`。算法为带种子重启的 PageRank 风格迭代：

1. **构造种子权重 `seeds`**：
   - `recentPaths` 按位置衰减：第 `index` 个路径权重 `1 / (index + 1)`（同名路径权重累加）。
   - 对任何 `component.name === query` 的组件，其所在 `path` 再加 `1`。
   - 若 `totalSeed === 0`，返回空 `Map`（无个性化信号，避免无意义传播）。
2. **归一化**：所有种子权重除以 `totalSeed`，并把种子路径加入 `paths` 集合。
3. **构图**：遍历 `calls`，建立 `callerPath -> Set(calleePath)` 的出边表 `outgoing`，同时把 `callerPath`、`calleePath` 加入 `paths`。
4. **迭代 30 轮**：`ranks` 初始化为各 `path` 的种子值（无种子为 0）。每轮：
   - `next[path] = 0.15 * (seeds.get(path) || 0)`（重启项）。
   - 对每个有出边的 `(path, rank)`，将 `0.85 * rank` 均分给所有 `targets`。
   - 对无出边的悬挂节点（dangling node），将 `0.85 * rank` 按 `seeds` 权重重新分配回种子节点，保证总权重不流失。
   - `ranks = next`。

在 `tools.js` 中，结果按 `${index.revision}:${query}:${recentPaths.join(',')}` 做缓存（挂在 `index.graphCache`），仅在 `index.structureReady` 为真时计算，避免每次搜索都重复跑 30 轮迭代。

### 3.2 命中重排 `personalizeHits(hits, { recentPaths, graphScores })`

对每个命中计算两项加成并保留原始顺序 `index` 作为稳定排序依据：

- `recentBoost = recentPaths` 中找到 `hit.path` 时的 `1 / (index + 1)`，否则 0。
- `graphBoost = graphScores.get(hit.path) || 0`。
- 新分数：`(hit.score || 0) * (1 + 0.2 * recentBoost + 0.15 * graphBoost)`。
- 在 `scoreBreakdown` 中追加 `context: { recent: recentBoost, graph: graphBoost }`，便于调试排序来源。
- 按 `b.hit.score - a.hit.score || a.index - b.index` 排序，分数相同时保持原顺序。

### 3.3 多路融合 `rrfFuse(sets, limit = 20)`

`sets` 是形如 `{ hits, weight }` 的数组，融合规则：

- 每条命中按 `key = ${hit.path}:${hit.line}` 归并；第 `index` 名的贡献为 `weight / (60 + index + 1)`，累加到 `current.score`，并把该值记入 `scoreBreakdown.rrf`。
- 首次出现的命中初始化 `matchedBy: [hit.kind]`；重复命中把 `hit.kind` 去重并入 `matchedBy`。
- 命中类型优先级 `KIND_PRIORITY = { definition: 0, reference: 1, exact: 2, lexical: 3 }`，其余类型为 9。若新来的 `hit.kind` 优先级更高，则把 `current.kind` 升级，并补齐 `symbol`、`endLine`（有值才覆盖）。
- 最终排序：`score` 降序 → `KIND_PRIORITY` 升序 → `path.localeCompare` → `line` 升序，再 `slice(0, limit)`。

在 `tools.js` 中，符号/精确/词法与 Wiki 检索的组合均通过 `rrfFuse` 融合；`WIKI_FUSION_WEIGHT = 5` 保证在 `corpus: 'both'` 时 Wiki 首位命中优先于代码多路合并结果。

### 3.4 排序流程

```mermaid
flowchart LR
    G["graphData()<br/>components + calls"] --> GP["graphPersonalization<br/>30 轮迭代"]
    RP["recentPaths"] --> GP
    Q["query"] --> GP
    GP -->|"graphScores: Map"| PH["personalizeHits"]
    S1["searchSymbol w=2"] --> RF["rrfFuse"]
    S2["searchExact w=1"] --> RF
    S3["wikiIndex.searchExact<br/>w=WIKI_FUSION_WEIGHT"] --> RF
    RF -->|"原始 hits"| PH
    RP --> PH
    PH -->|"排序后的全量 hits"| PC["cursorPage"]
```

## 4. 游标分页：`lib/search/cursor.js`

### 4.1 查询签名

`signature(args, mode, query)` 用 `JSON.stringify` 序列化 `{ query, mode, corpus, path, include, limit }`，其中 `corpus`、`path`、`include` 默认 `''`，`limit` 默认 `20`。注意 `cursor` 本身不参与签名。游标是 `Buffer.from(JSON.stringify({ signature, offset, revision })).toString('base64url')` 编码的 JSON。

### 4.2 取数上界 `requestedHitCount(args, mode, query)`

在真正执行检索前，`tools.js` 先调用它决定每个检索通道需要多少条候选：

- 无游标时返回 `limit + 1`（多取 1 条用于判断是否存在下一页）。
- 有游标时先校验签名，再校验 `Number.isInteger(cursor.offset) && cursor.offset >= 0`，通过后返回 `cursor.offset + limit + 1`。

由于分页是在**全量排序结果**上做切片（而非在数据库层按 offset 跳过），多取 1 条候选与一致的分页语义配合，确保跨页排序稳定且能正确判断 `nextCursor`。

### 4.3 切片与校验 `cursorPage(hits, args, mode, query, revision)`

```mermaid
flowchart TD
    A["cursorPage 调用"] --> B{"args.cursor 存在?"}
    B -->|"否"| C["offset = 0"]
    B -->|"是"| D["parse: base64url 解码"]
    D -->|"解析失败"| E["INVALID_SEARCH_CURSOR"]
    D --> F{"signature 匹配?"}
    F -->|"否"| E
    F --> G{"revision 一致?"}
    G -->|"否"| H["STALE_SEARCH_RESULT<br/>请重新搜索"]
    G -->|"是"| I["offset = cursor.offset"]
    C --> J["page = hits.slice(offset, offset + limit)"]
    I --> J
    J --> K{"hits.length > offset + limit?"}
    K -->|"是"| L["nextCursor = base64url(signature, offset+limit, revision)"]
    K -->|"否"| M["nextCursor = null"]
```

`parse(cursor)` 对非法 base64url/JSON 统一抛出 `INVALID_SEARCH_CURSOR: cursor 不是有效的分页游标`。签名不匹配错误为 `INVALID_SEARCH_CURSOR: cursor 与当前查询参数不匹配`，偏移非整数或负数错误为 `INVALID_SEARCH_CURSOR: cursor 偏移无效`，修订号不匹配为 `STALE_SEARCH_RESULT: 分页期间结果已变化，请重新搜索`。

`revision` 的构成因检索路径而异：

- 索引路径：`index.revision`（可选叠加 `wikiIndex.revision`）+ `contextSignals.version(agent)`。
- 原生 grep 回退路径（`tools.js::nativeSearch`）：对 `matches` 与 `incomplete` 拼成的 JSON 做 SHA-256 得到 64 位十六进制字符串，同样经过 `cursorPage` 切片。

`index.revision` 在 `WorkspaceIndex.reconcileNow()` 内容变化或 `replaceStructure()` 替换结构时递增，因此索引重建或结构就绪都会让旧游标作废。

## 5. 搜索引用：`lib/search/refs.js`

搜索结果中的每条命中都附带一个 `ref` 字符串，供 `codewiki_read` 精确回读并做「返回前复核」，防止索引与磁盘内容不一致时读取错误行。

### 5.1 引用编码 `encodeSearchRef(hit)`

编码为 base64url 的 JSON 对象：

```json
{ "v": 1, "path": "lib/search/rank.js", "line": 12, "endLine": 12, "hash": "<sha256 hex>" }
```

其中 `v` 为版本号，`path` 为相对工作区的 POSIX 路径，`line`/`endLine` 为 1 基行号窗口，`hash` 为 `hit.contentHash`（整文件 SHA-256）。

### 5.2 文件摘要 `hashFileContent(absolute)`

- 以 `'r'` 打开目标文件；若 `ENOENT` 抛出 `STALE_SEARCH_RESULT: 文件已移动或删除，请重新搜索`，其余错误原样抛出。
- 以 `1 MiB` 缓冲区循环读取，同时更新 `full`（整文件 SHA-256）与 `prefix`（前 `MAX_FILE_BYTES` = 16 MiB 的 SHA-256，仅当 `size > MAX_FILE_BYTES` 时创建）。
- 每读一块后 `await new Promise(resolve => setImmediate(resolve))`，主动让出事件循环，避免大文件哈希阻塞 DSH 主线程及同进程其它工具调用。
- 返回 `{ size: position, fullHash, prefixHash }`；小文件 `prefixHash === fullHash`。`MAX_FILE_BYTES` 定义在 `lib/search/store.js`，超过该上限的索引文件只保留前 16MiB 并标记 `truncated`，精确查询会回退原生 grep（见 [索引与结构分析层](workspace-search-and-ranking.md#索引与结构分析层)）。

### 5.3 生成引用 `refForCurrentFile`

`tools.js::computeRef` 按绝对路径缓存 `hashFileContent` 结果（一页内同文件不重复哈希），然后调用 `refForCurrentFile(workspace, filePath, line, endLine = line, expectedHash = null, digest = null)`：

1. `normalizeWorkspace(workspace)` + `path.resolve(root, filePath)`，并校验绝对路径位于 `root` 内，否则 `PATH_OUTSIDE_WORKSPACE: 搜索结果超出当前工作区`。
2. 使用传入的 `digest` 或现算 `hashFileContent(absolute)`。
3. 计算索引侧哈希 `indexedHash = content.size > MAX_FILE_BYTES ? content.prefixHash : content.fullHash`；若传入 `expectedHash`（来自索引行 `content_hash`）且不相等，抛出 `STALE_SEARCH_RESULT: 返回前复核发现文件已变化，请重新搜索`。
4. 行号收敛：`startLine = max(1, 整数 line 否则 1)`，`requestedEnd` 为合法整数且不小于 `startLine` 时取之，否则回退 `startLine`；`boundedEnd = min(requestedEnd, startLine + 1999)`，保证读取窗口最多 2000 行。
5. 相对路径转 POSIX 后调用 `encodeSearchRef`，`contentHash` 始终写入 `content.fullHash`。

### 5.4 解析与回读

`parseSearchRef(ref)` 校验：base64url JSON 可解析；`v === 1`；`path` 为非空字符串；`line`、`endLine` 为整数且 `line >= 1`、`endLine >= line`、`endLine - line + 1 <= 2000`；`hash` 匹配 `/^[a-f0-9]{64}$/`。不满足则抛出 `INVALID_SEARCH_REF` 对应错误信息。

- `searchRefWindow(ref)`：同步返回 `{ offset: value.line, limit: value.endLine - value.line + 1 }`。因为 `output.render` 是同步的，无法调用异步 `resolveSearchRef`，而 `ref` 自身已携带窗口范围；`codewiki_read` 的 `output.render` 用 `value.path` 与 `searchRefWindow(args.ref)` 回填原生 `read` 渲染所需的 `file_path` 和 `limit`。
- `resolveSearchRef(ref, workspace)`：异步；在 `parseSearchRef` 后再次校验路径位于 `root` 内（否则 `PATH_OUTSIDE_WORKSPACE: 搜索引用超出当前工作区`），重新 `hashFileContent(absolute)`，若 `digest.fullHash !== value.hash` 则抛出 `STALE_SEARCH_RESULT: 文件已变化，请重新搜索后再读取`；通过则返回 `{ file_path: absolute, offset: value.line, limit: value.endLine - value.line + 1 }` 交给原生 `read` 执行。

### 5.5 引用生命周期时序

```mermaid
sequenceDiagram
    participant Agent as 模型 / 调用方
    participant Search as codewiki_search (tools.js)
    participant Refs as refs.js
    participant FS as 本地文件系统
    participant Read as codewiki_read (tools.js)
    participant Orig as 原生 read 工具

    Agent->>Search: execute(query, limit, cursor?)
    Search->>Refs: computeRef → refForCurrentFile(workspace, hit, line, endLine, expectedHash)
    Refs->>FS: hashFileContent(absolute), 1MiB 分块 + setImmediate
    FS-->>Refs: { size, fullHash, prefixHash }
    Refs-->>Search: base64url ref (v1, path, line, endLine, hash)
    Search-->>Agent: { hits: [{ ref, ... }], nextCursor, indexStatus, coverage, timing }
    Agent->>Read: execute({ ref })
    Read->>Refs: resolveSearchRef(ref, workspace)
    Refs->>FS: hashFileContent(absolute)
    FS-->>Refs: digest.fullHash
    alt hash 一致
        Refs-->>Read: { file_path, offset, limit }
        Read->>Orig: execute(mapped, exec)
        Orig-->>Read: 读取结果
        Read->>Search: contextSignals.record(agent, workspace, path)
        Read-->>Agent: 文件内容
    else hash 变化或文件缺失
        Refs-->>Read: STALE_SEARCH_RESULT
        Read-->>Agent: 错误：请重新搜索
    end
```

### 5.6 错误码汇总

| 错误码 | 触发条件 | 来源 |
| --- | --- | --- |
| `INVALID_SEARCH_CURSOR` | 游标不是有效 base64url JSON、签名与当前查询参数不匹配、偏移无效 | `cursor.js` |
| `STALE_SEARCH_RESULT` | 分页期间 `revision` 变化；文件移动/删除；返回前复核发现文件变化；回读时 `fullHash` 不匹配 | `cursor.js`、`refs.js` |
| `INVALID_SEARCH_REF` | ref 解码失败，或版本、路径、行号窗口、hash 格式不合法 | `refs.js` |
| `PATH_OUTSIDE_WORKSPACE` | 搜索结果或 ref 解析后的绝对路径超出当前工作区 | `refs.js`（与 `store.js::resolveSearchScope` 一致） |
| `REMOTE_REF_UNSUPPORTED` | 在远程工作区使用本机搜索 ref | `tools.js` |

## 6. 端到端数据流

`codewiki_search` 中 `respond(rawHits, coverage, status)` 串起了本模块的全部能力，调用顺序如下：

```mermaid
flowchart TD
    A["tools.js::execute 汇总 rawHits<br/>并计算 limit+1 / offset+limit+1"] --> B["requestedHitCount 校验游标<br/>确定 wanted"]
    B --> C["respond(): 计算 revision<br/>revision = index.revision(:wikiIndex.revision):contextSignals.version"]
    C --> D["recentPaths = contextSignals.recent(agent)"]
    D --> E{"index.structureReady?"}
    E -->|"是"| F["graphCache 命中或<br/>graphPersonalization(graphData, recentPaths, query)"]
    E -->|"否"| G["graphScores = 空 Map"]
    F --> H["personalizeHits(rawHits, recentPaths, graphScores)"]
    G --> H
    H --> I["cursorPage(ranked, args, mode, query, revision)"]
    I --> J["presentHits(page.hits) → computeRef → refForCurrentFile"]
    J --> K["JSON.stringify({ hits, nextCursor, indexStatus, coverage, timing })"]
```

关键顺序保证：**先个性化排序，再分页切片，最后为当前页生成引用**。因此：
- 同一 `revision` 下翻页得到确定性的页内容；
- 只为当页文件做增量哈希，避免为全量命中付出 I/O 成本；
- 引用携带 `fullHash` 与行窗口，使 `codewiki_read` 无需再次搜索即可安全回读。

## 7. 配置、构建与运行依赖

- 本模块无独立配置项，但受 `index.js` 中 `searchEnabled`、`searchIndexWaitMs` 以及 `nativeEnginePython` 影响；配置项默认值与 bundle patch 见 构建、打包与配置 与 `cordis.patch.yml`。
- 运行环境要求 `node >= 24.9.0`（`package.json` 中 `engines`），依赖 `node:sqlite`、`node:crypto`、`node:fs` 与 `@vscode/ripgrep`；`MAX_FILE_BYTES = 16 * 1024 * 1024` 与 `normalizeWorkspace` 由 `lib/search/store.js` 提供，Windows 上 `/e/...` 形式的 MSYS 盘符路径会被归一化为 `E:/...`。
- 搜索工具注册与 agent 生命周期由 `index.js::installSearchTools` 管理，见 扩展入口与生命周期；宿主注入的 `workingDirectory` 与 `session.header.cwd` 共同决定工作区根。

## 8. 与其它模块的关系

| 相关模块 | 关系 |
| --- | --- |
| [索引与结构分析层](workspace-search-and-ranking.md#索引与结构分析层) | 提供 `WorkspaceIndex`、`graphData()`、`content_hash`、`revision`、`normalizeWorkspace`、`toPosixPath`、`MAX_FILE_BYTES` 与 `analyzeWorkspace` |
| [搜索工具](workspace-search-and-ranking-tools.md) | 本模块的直接调用方；组织 `rrfFuse` / `personalizeHits` / `requestedHitCount` / `cursorPage` / ref 生成与解析，并实现原生 grep 回退 |
| [搜索与排序总览](workspace-search-and-ranking.md) | 父模块页面，汇总七个 `lib/search/*` 组件 |
| [共享基础、产物状态与工作区服务总览](shared-foundation-artifact-state-and-workspace-services.md) | 上级模块页面 |
| 扩展入口与生命周期 | `apply` → `installSearchTools` 注册 `codewiki_search` / `codewiki_read`，监听 `fs/observed` 并注入 `contextSignals` |
| 构建、打包与配置 | `package.json`、`cordis.patch.yml` 定义运行版本与配置入口 |
