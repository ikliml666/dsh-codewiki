---
title: 搜索引用与分页游标（Search_indexing_and_ranking_refs_and_cursor）
type: module
source_files:
  - lib/search/cursor.js
  - lib/search/refs.js
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_intelligence_and_analyzer_validation/Search_indexing_and_ranking/Search_indexing_and_ranking_refs_and_cursor.md
---
# 搜索引用与分页游标（Search_indexing_and_ranking_refs_and_cursor）

本模块实现 `dsh-codewiki` 运行时检索的**两条安全边界**：`lib\search\cursor.js` 提供基于查询签名与结果版本（`revision`）的无状态分页游标，`lib\search\refs.js` 提供携带内容哈希、行号窗口与工作区边界校验的自描述搜索引用（`ref`）。两者共同保障「搜索 → 翻页 → 回读」闭环中结果不过期、不越界、不串行错乱。

模块本身不直接注册 DSH 工具，而是被 [查询工具与编排](search-indexing-and-ranking-query-tools.md) 中的 `codewiki_search` / `codewiki_read` 调用；其依赖的索引版本与文件内容哈希来自 [本地索引与结构分析](search-indexing-and-ranking-local-index-and-structure.md)，上下文版本号来自 [排序融合与上下文信号](search-indexing-and-ranking-ranking-and-signals.md)。整体设计参见 [搜索索引与排序](search-indexing-and-ranking.md)。

## 架构与依赖

```mermaid
flowchart TB
  subgraph Tools["工具编排层（tools.js）"]
    T1["codewiki_search.execute<br/>requestedHitCount / cursorPage / presentHits"]
    T2["nativeSearch<br/>cursorPage + computeRef"]
    T3["codewiki_read.execute / output.render<br/>resolveSearchRef / searchRefWindow"]
    T4["computeRef<br/>digest 缓存"]
  end
  subgraph Cursor["分页游标（cursor.js）"]
    C1["signature / parse"]
    C2["requestedHitCount"]
    C3["cursorPage"]
  end
  subgraph Refs["搜索引用（refs.js）"]
    R1["encodeSearchRef / parseSearchRef"]
    R2["hashFileContent"]
    R3["refForCurrentFile"]
    R4["searchRefWindow / resolveSearchRef"]
  end
  subgraph Store["索引基础（store.js）"]
    S1["normalizeWorkspace"]
    S2["MAX_FILE_BYTES = 16 MiB"]
    S3["WorkspaceIndex.revision<br/>readSourceFile.contentHash"]
  end
  subgraph Rank["上下文信号（signals.js）"]
    G1["createContextSignals.version"]
  end

  T1 --> C2
  T1 --> C3
  T1 --> T4
  T2 --> C3
  T2 --> T4
  T3 --> R4
  T4 --> R2
  T4 --> R3
  C2 --> C1
  C3 --> C1
  R3 --> R2
  R3 --> R1
  R3 --> S1
  R3 --> S2
  R4 --> R1
  R4 --> R2
  R4 --> S1
  R2 --> S2
  T1 -->|"revision 组成"| S3
  T1 -->|"revision 组成"| G1
```

两个文件均无外部 npm 依赖，仅使用 Node 内置模块（`node:crypto`、`node:fs`、`node:path`）；`refs.js` 从 `./store.js` 导入 `MAX_FILE_BYTES` 与 `normalizeWorkspace`。运行环境的 Node 版本要求（`>=24.9.0`）见 `package.json`，打包与装载配置见 `cordis.patch.yml`，详见 [构建、补丁、清单与环境配置](build-patch-manifest-and-environment-configuration.md)。

## 分页游标机制（cursor.js）

游标是一个 base64url 编码的 JSON 字符串，形如 `{ signature, offset, revision }`。服务端不保存结果集，每次翻页都会重新执行检索并切片，因此**游标仅用于定位偏移，一致性由签名与版本校验保证**。

### 查询签名 `signature`

`signature(args, mode, query)` 将以下字段序列化为 JSON 字符串，作为游标与当前请求的绑定凭据：

| 字段 | 来源 | 默认值 |
| --- | --- | --- |
| `query` | 归一化后的查询串（`regex:` 前缀已剥离） | 无 |
| `mode` | 检索模式（`auto` / `exact` / `regex` / `symbol` / `references` / `semantic`） | 无 |
| `corpus` | `args.corpus` | `'code'` |
| `path` | `args.path` | `''` |
| `include` | `args.include` | `''` |
| `limit` | `args.limit` | `20` |

`parse(cursor)` 负责 base64url 解码与 JSON 解析；任何异常都会抛 `INVALID_SEARCH_CURSOR: cursor 不是有效的分页游标`。

### 预取命中数 `requestedHitCount`

`requestedHitCount(args, mode, query)` 决定本轮检索需要产出多少条原始命中：

- 无 `cursor` 时返回 `limit + 1`。
- 有 `cursor` 时先校验 `cursor.signature === signature(args, mode, query)`（不匹配抛 `INVALID_SEARCH_CURSOR: cursor 与当前查询参数不匹配`），再校验 `Number.isInteger(cursor.offset) && cursor.offset >= 0`（否则抛 `INVALID_SEARCH_CURSOR: cursor 偏移无效`），返回 `cursor.offset + limit + 1`。

多出的 `+1` 是**向前看一条（lookahead）**：用于判断当前页之后是否还有更多命中，从而决定 `nextCursor` 是否存在，而不必额外发起一次计数查询。`requestedHitCount` 在检索前调用，此时尚未计算 `revision`，因此该函数只校验签名与偏移，不校验版本。

### 切片与下一页游标 `cursorPage`

`cursorPage(hits, args, mode, query, revision)` 在排序/融合完成后执行：

1. `limit = args.limit || 20`，`offset = 0`。
2. 若传入 `args.cursor`，解码并校验 `signature` 一致；随后校验 `cursor.revision === revision`，不一致则抛 `STALE_SEARCH_RESULT: 分页期间结果已变化，请重新搜索`。
3. `page = hits.slice(offset, offset + limit)`。
4. 若 `hits.length > offset + limit`，生成 `nextCursor`：base64url 编码 `{ signature, offset: offset + limit, revision }`；否则 `nextCursor = null`。
5. 返回 `{ hits: page, nextCursor }`。

### `revision` 的来源

`revision` 由 `tools.js` 构造，不同检索路径使用不同口径，但都用于识别「结果集是否发生了变化」：

| 路径 | `revision` 构造方式 |
| --- | --- |
| 本地索引检索（`codewiki_search.execute` 的 `respond`） | `` `${wikiIndex ? `${index.revision}:${wikiIndex.revision}` : index.revision}:${contextSignals.version(exec.agent)}` ``；`WorkspaceIndex.revision` 在 `reconcileNow()` 检测到文件变化或 `replaceStructure()` 写入结构时递增，上下文版本随最近读取路径变化 |
| 原生 grep 回退（`nativeSearch`） | 对 `{ matches, incomplete }` 计算 SHA-256 摘要 |

这意味着分页期间只要发生文件变动、结构索引刷新、智能体读取了新文件，或原生 grep 结果变化，继续翻页就会收到 `STALE_SEARCH_RESULT`，从而避免使用旧偏移量假设新结果集。

```mermaid
sequenceDiagram
  participant Agent as 智能体
  participant Tools as codewiki_search (tools.js)
  participant Cursor as cursor.js
  participant Index as WorkspaceIndex / 原始 grep

  Agent->>Tools: codewiki_search(query, mode, cursor?)
  Tools->>Cursor: requestedHitCount(args, mode, query)
  alt 传入 cursor
    Cursor->>Cursor: parse + 校验 signature 与 offset
  end
  Cursor-->>Tools: wanted = offset + limit + 1
  Tools->>Index: 检索并取 wanted 条命中
  Index-->>Tools: rawHits + revision
  Tools->>Tools: personalizeHits(rawHits)
  Tools->>Cursor: cursorPage(ranked, args, mode, query, revision)
  alt signature 不匹配或非法
    Cursor-->>Tools: INVALID_SEARCH_CURSOR
  else revision 不匹配
    Cursor-->>Tools: STALE_SEARCH_RESULT
  else 校验通过
    Cursor-->>Tools: { hits: page, nextCursor }
  end
  Tools-->>Agent: JSON(hits, nextCursor, indexStatus, coverage, timing)
```

## 搜索引用机制（refs.js）

`ref` 是 `codewiki_search` 返回给智能体、供 `codewiki_read` 消费的不透明字符串。它同时承担三项职责：**定位**（相对路径 + 行号窗口）、**新鲜度校验**（内容哈希）与**边界防护**（限制在当前工作区内）。

### 编码格式 `encodeSearchRef`

```javascript
Buffer.from(JSON.stringify({
  v: 1,
  path: hit.path,
  line: hit.line,
  endLine: hit.endLine,
  hash: hit.contentHash,
})).toString('base64url')
```

- `v`：格式版本，当前为 `1`。
- `path`：相对工作区根并使用 `/` 分隔的 POSIX 路径。
- `line` / `endLine`：闭区间行号窗口，最多 2000 行。
- `hash`：64 位小写十六进制 SHA-256 内容摘要。

### 双哈希策略 `hashFileContent`

`hashFileContent(absolute)` 以只读方式打开目标文件，按 1 MiB 分块计算 SHA-256，并同时维护两个摘要：

- `fullHash`：整个文件内容的 SHA-256。
- `prefixHash`：仅前 `MAX_FILE_BYTES`（16 MiB）内容的 SHA-256；当文件不超过该上限时与 `fullHash` 相同。

每读完一块都会 `await new Promise(resolve => setImmediate(resolve))` 让出事件循环，避免大文件哈希阻塞 DSH 主线程与同进程的其他工具调用。文件不存在（`ENOENT`）时抛 `STALE_SEARCH_RESULT: 文件已移动或删除，请重新搜索`。返回 `{ size, fullHash, prefixHash }`。

该双哈希设计与 `store.js` 的 `readSourceFile()` 对齐：索引对超过 `MAX_FILE_BYTES` 的文件只读取前 16 MiB，其 `contentHash` 是**截断内容的哈希**（即 `prefixHash`）。因此：

- `refForCurrentFile` 校验 `expectedHash`（来自索引命中 `hit.contentHash`）时，按 `content.size > MAX_FILE_BYTES ? content.prefixHash : content.fullHash` 选取 `indexedHash`，保证与索引口径一致。
- `encodeSearchRef` 写入的 `hash` 始终是 `content.fullHash`，因此 `resolveSearchRef` 回读时对当前完整文件做严格全量哈希比对。

### 引用签发 `refForCurrentFile`

`refForCurrentFile(workspace, filePath, line, endLine = line, expectedHash = null, digest = null)` 是签发入口：

1. `root = normalizeWorkspace(workspace)`，`absolute = path.resolve(root, filePath)`；若 `absolute !== root` 且不以 `root + path.sep` 开头，抛 `PATH_OUTSIDE_WORKSPACE: 搜索结果超出当前工作区`。
2. 复用传入的 `digest`（由 `tools.js` 的 `computeRef` 在同一次响应内按绝对路径缓存）或调用 `hashFileContent(absolute)`。
3. 若提供 `expectedHash` 且 `indexedHash !== expectedHash`，抛 `STALE_SEARCH_RESULT: 返回前复核发现文件已变化，请重新搜索`——这是「索引快照 → 返回前复核」的最后一道新鲜度检查。
4. 行号规范化：`startLine = Math.max(1, Number.isInteger(line) ? line : 1)`；`requestedEnd = Number.isInteger(endLine) && endLine >= startLine ? endLine : startLine`；`boundedEnd = Math.min(requestedEnd, startLine + 1999)`，将窗口限制在最多 2000 行。
5. 将绝对路径转回相对 POSIX 路径并调用 `encodeSearchRef`。

### 解析与解码

`parseSearchRef(ref)` 是内部校验函数，负责 base64url 解码并验证所有字段，任一不合法都抛 `INVALID_SEARCH_REF`：

- 解码失败：`INVALID_SEARCH_REF: ref 不是有效的搜索引用`。
- `v === 1`、`path` 为非空字符串、`line` 为 `>= 1` 的整数、`endLine` 为整数且 `endLine >= line`、窗口行数 `endLine - line + 1 <= 2000`、`hash` 匹配 `/^[a-f0-9]{64}$/`；否则抛 `INVALID_SEARCH_REF: 搜索引用的版本、路径、行号或内容 hash 不合法`。

`searchRefWindow(ref)` 是同步导出函数，调用 `parseSearchRef` 后返回 `{ offset: value.line, limit: value.endLine - value.line + 1 }`。其存在原因是 `codewiki_read.output.render` 是同步的，无法等待异步的 `resolveSearchRef`；而 `ref` 自身已携带窗口范围，足以回填原生 read 渲染器所需的 `file_path` 与 `limit`。

### 引用解析 `resolveSearchRef`

`resolveSearchRef(ref, workspace)` 供 `codewiki_read` 在委托原生 `read` 前调用：

1. `parseSearchRef(ref)` 校验结构与哈希格式。
2. 以 `normalizeWorkspace(workspace)` 为根解析 `value.path`，做相同的路径前缀边界检查，越界抛 `PATH_OUTSIDE_WORKSPACE: 搜索引用超出当前工作区`。
3. `digest = await hashFileContent(absolute)`；若 `digest.fullHash !== value.hash`，抛 `STALE_SEARCH_RESULT: 文件已变化，请重新搜索后再读取`。
4. 返回 `{ file_path: absolute, offset: value.line, limit: value.endLine - value.line + 1 }`，由 `tools.js` 传给原始 `read.execute`。

```mermaid
flowchart TB
  subgraph Issue["签发链路（搜索返回阶段）"]
    A1["命中 hit<br/>path / line / endLine / contentHash"]
    A2["computeRef（tools.js）<br/>按绝对路径复用 digest"]
    A3["refForCurrentFile"]
    A4{"工作区边界检查"}
    A5["hashFileContent<br/>1 MiB 分块 + setImmediate"]
    A6{"expectedHash 与<br/>indexedHash 一致?"}
    A7["行号归一化与 2000 行截断"]
    A8["encodeSearchRef<br/>base64url(v,path,line,endLine,fullHash)"]
    A1 --> A2 --> A3 --> A4
    A4 -->|"越界"| E1["PATH_OUTSIDE_WORKSPACE"]
    A4 -->|"通过"| A5 --> A6
    A6 -->|"否"| E2["STALE_SEARCH_RESULT"]
    A6 -->|"是"| A7 --> A8
  end
  subgraph Resolve["解析链路（codewiki_read 阶段）"]
    B1["codewiki_read(ref)"]
    B2["parseSearchRef<br/>版本 / 路径 / 行号 / hash 格式"]
    B3["工作区边界检查"]
    B4["hashFileContent"]
    B5{"fullHash === value.hash?"}
    B6["返回 file_path / offset / limit<br/>委托原始 read.execute"]
    B1 --> B2 --> B3
    B3 -->|"越界"| E3["PATH_OUTSIDE_WORKSPACE"]
    B3 -->|"通过"| B4 --> B5
    B5 -->|"否"| E4["STALE_SEARCH_RESULT"]
    B5 -->|"是"| B6
  end
  B1 -.->|"同步渲染分支"| S1["searchRefWindow(ref)<br/>回填 output.render 的 file_path / limit"]
  A8 -.->|"作为 ref 返回给智能体"| B1
```

## 端到端组件交互

以下时序展示游标与引用如何嵌入 `codewiki_search` / `codewiki_read` 的完整生命周期，包括原生 grep 回退与上下文信号对游标有效性的影响。

```mermaid
sequenceDiagram
  participant Agent as 智能体
  participant Search as codewiki_search (tools.js)
  participant Cursor as cursor.js
  participant Refs as refs.js
  participant Read as codewiki_read (tools.js)
  participant Native as 原始 grep / read

  Agent->>Search: search(query, mode, limit, cursor?)
  Search->>Cursor: requestedHitCount(args, mode, query)
  Cursor-->>Search: wanted
  alt 本地索引路径
    Search->>Search: 多路检索 + rrfFuse + personalizeHits
    Search->>Search: revision = index.revision(:wikiIndex.revision):contextVersion
  else 原生 grep 回退
    Search->>Native: grep.execute(pattern, path?, include?)
    Native-->>Search: matches / incomplete
    Search->>Search: revision = sha256({matches, incomplete})
  end
  Search->>Cursor: cursorPage(ranked, args, mode, query, revision)
  Cursor-->>Search: { hits, nextCursor }
  loop 每条命中（presentHits / computeRef）
    Search->>Refs: refForCurrentFile(workspace, hit.path, hit.line, hit.endLine, hit.contentHash, digest)
    Refs-->>Search: ref
  end
  Search-->>Agent: JSON(hits[].ref, nextCursor, indexStatus, coverage, timing)

  Agent->>Search: search(..., cursor: nextCursor)
  Note over Search,Cursor: 重新检索并校验 signature + revision，变化则 STALE_SEARCH_RESULT

  Agent->>Read: codewiki_read(ref)
  Read->>Refs: resolveSearchRef(ref, resolveWorkspace(exec))
  Refs-->>Read: file_path / offset / limit
  Read->>Native: originalRead.execute(mapped, exec)
  Native-->>Read: result（含 path）
  Read->>Read: recordRead → contextSignals.record（更新 contextVersion）
  Read-->>Agent: 读取结果
  Note over Agent,Cursor: 该读取会改变 contextVersion，翻阅旧游标将收到 STALE_SEARCH_RESULT
```

## 错误语义与防护边界

| 错误码 | 抛出位置 | 触发条件 | 含义与处理 |
| --- | --- | --- | --- |
| `INVALID_SEARCH_CURSOR` | `cursor.js::parse` / `requestedHitCount` / `cursorPage` | cursor 非合法 base64url JSON、签名与当前查询参数不一致、offset 非非负整数 | 游标损坏或跨查询复用，要求重新搜索 |
| `STALE_SEARCH_RESULT` | `cursor.js::cursorPage` | `cursor.revision !== revision` | 分页期间索引版本、上下文版本或原生 grep 结果发生变化，要求重新搜索 |
| `STALE_SEARCH_RESULT` | `refs.js::hashFileContent` | 打开文件返回 `ENOENT` | 文件已移动或删除 |
| `STALE_SEARCH_RESULT` | `refs.js::refForCurrentFile` | `expectedHash !== indexedHash` | 返回前复核发现索引快照与当前文件不一致 |
| `STALE_SEARCH_RESULT` | `refs.js::resolveSearchRef` | `digest.fullHash !== value.hash` | 回读前文件已变化，拒绝按旧行号读取 |
| `INVALID_SEARCH_REF` | `refs.js::parseSearchRef` | base64url 解码失败，或 `v`、`path`、`line`、`endLine`、2000 行上限、SHA-256 格式校验失败 | 拒绝解析伪造/损坏的 ref |
| `PATH_OUTSIDE_WORKSPACE` | `refs.js::refForCurrentFile` / `resolveSearchRef` | `path.resolve(root, filePath)` 越出 `root` 前缀 | 拒绝签发或读取工作区外文件 |
| `REMOTE_REF_UNSUPPORTED` | `tools.js::codewiki_read.execute` | 带 `ref` 调用且 `exec.host` 非空 | 本机搜索引用不能用于远程工作区 |

防护边界说明：

- 路径校验采用 `normalizeWorkspace`（含 Windows `/C/...` 形式归一化）与 `path.resolve` 后的前缀比较，同时放行 `absolute === root` 的边界情况；校验属于**词法路径归一化**，不解析符号链接。
- 行号窗口固定限制为 `[startLine, startLine + 1999]`（最多 2000 行），与 `codewiki_read.parameters.limit` 的上限 `2000` 对齐。
- 远程主机（`exec.host`）场景下 `nativeSearch` 不计算 `ref`，`codewiki_search` 仍可返回游标，但 `codewiki_read` 会拒绝 `ref`；详见 [查询工具与编排](search-indexing-and-ranking-query-tools.md)。

## 与上下游模块的接口契约

- **`lib\search\tools.js`**：`requestedHitCount` 与 `cursorPage` 在 `codewiki_search.execute` 的 `respond()` 以及 `nativeSearch()` 中被调用；`computeRef` 通过 `hashFileContent` 与 `refForCurrentFile` 为每条命中生成 `ref` 并用 `Map` 缓存同轮文件摘要；`codewiki_read.execute` 使用 `resolveSearchRef`，`codewiki_read.output.render` 使用 `searchRefWindow` 回填原生渲染参数。
- **`lib\search\store.js`**：提供 `normalizeWorkspace` 与 `MAX_FILE_BYTES = 16 MiB`；`WorkspaceIndex.revision` 构成索引侧游标版本，`readSourceFile` 的截断内容哈希构成 `expectedHash` 的比对基准。详见 [本地索引与结构分析](search-indexing-and-ranking-local-index-and-structure.md)。
- **`lib\search\signals.js`**：`createContextSignals.version(exec.agent)` 作为游标 `revision` 的组成部分，`recordRead` 在每次 `codewiki_read` 后更新它。详见 [排序融合与上下文信号](search-indexing-and-ranking-ranking-and-signals.md)。
- **上游总览**：本模块与图探针/分析器校验脚本同属 [工作区智能与分析器校验](workspace-intelligence-and-analyzer-validation.md)，父模块页面为 [搜索索引与排序](search-indexing-and-ranking.md)。
