---
title: 搜索工具与结果引用（Search Tools and Refs）
type: module
source_files:
  - lib/search/refs.js
  - lib/search/tools.js
tags: []
generated_by: fsoft-native
fsoft_page: Native_workspace_analysis,_search,_and_validation_toolchain/Workspace_search_indexing_and_ranking/Workspace_search_indexing_and_ranking_search_tools_and_refs.md
---
# 搜索工具与结果引用（Search Tools and Refs）

本模块是 `dsh-codewiki` 运行时检索能力的**对外工具层与结果引用层**，由 `lib\search\tools.js` 与 `lib\search\refs.js` 两个文件构成。它把底层索引、排序与分页能力封装成 DSH 宿主可调用的两个工具 `codewiki_search` 与 `codewiki_read`，并用带内容哈希的 base64url 引用（`ref`）在两者之间建立一条**防陈旧、防越权、可定位行窗口**的信任链。

- 索引存储与新鲜度对账见 [Workspace_search_indexing_and_ranking_index_store](workspace-search-indexing-and-ranking-index-store.md)。
- RRF 融合、调用图个性化、上下文信号与游标分页见 [Workspace_search_indexing_and_ranking_ranking_context_and_pagination](workspace-search-indexing-and-ranking-ranking-context-and-pagination.md)。
- 索引分析所需的 Python 原生引擎见 [Python_engine_runtime_and_analyzers](python-engine-runtime-and-analyzers.md)。
- 模块总览见 [Workspace_search_indexing_and_ranking](workspace-search-indexing-and-ranking.md)，插件入口与工具注册见 [Extension_entry_point_and_job_controls](extension-entry-point-and-job-controls.md)。

## 1. 模块定位与职责

| 文件 | 核心职责 |
| --- | --- |
| `lib\search\tools.js` | `defaultWorkspaceOf`、`createSearchTools`；注册 `codewiki_search` / `codewiki_read`；决策「本地索引 vs 原生 grep」路径；融合 code/wiki 语料；取消与超时控制；上下文信号记录；资源释放 |
| `lib\search\refs.js` | `encodeSearchRef`、`hashFileContent`、`refForCurrentFile`、`parseSearchRef`、`searchRefWindow`、`resolveSearchRef`；生成与校验搜索引用，保证读到的文件与搜索时一致 |

关键设计原则：

1. **绝不静默返回陈旧或不完整结果**：`exact` / `regex` / 结构模式在索引截断、范围未覆盖、索引等待超时时一律回退到原生 `grep`，或显式抛出 `INDEX_NOT_READY` / `STALE_SEARCH_RESULT`。
2. **引用即快照校验**：`ref` 携带 `v`、`path`、`line`、`endLine`、`hash`（全文 SHA-256），读取时重新哈希比对，文件变化即拒绝读取。
3. **Wiki 优先融合**：当工作区存在已编译 CodeWiki 时，`corpus` 默认 `both`，Wiki 命中在 RRF 融合中赋予 `WIKI_FUSION_WEIGHT = 5`，确保首位 Wiki 命中优先于代码双路命中加调用图加成的组合。
4. **共享索引、独立取消**：`indexes` 与 `contextSignals` 可在多个 agent 会话间共享；结构分析 Promise 不绑定首个调用方的 signal，每个调用只取消自己的等待，避免跨 agent 取消连坐。

## 2. 架构与依赖关系

```mermaid
flowchart TB
  subgraph Host["DSH 宿主"]
    ToolsReg["tools 注册表"]
    OrigGrep["原始 grep 工具"]
    OrigRead["原始 read 工具"]
    Agent["agent 会话 / header.cwd"]
    FSObs["fs/observed 事件"]
  end

  subgraph Entry["插件入口 index.js"]
    Install["installSearchTools"]
    Config["Config: searchEnabled / searchIndexWaitMs / nativeEnginePython"]
  end

  subgraph ThisModule["本模块"]
    Factory["createSearchTools"]
    DefaultWs["defaultWorkspaceOf"]
    Search["codewiki_search"]
    Read["codewiki_read"]
    Native["nativeSearch / nativeTargets"]
    IndexFor["indexFor / structureFor"]
    Present["computeRef / presentHits"]
    Refs["refs.js: encodeSearchRef / hashFileContent / refForCurrentFile / parseSearchRef / searchRefWindow / resolveSearchRef"]
  end

  subgraph Deps["同级依赖"]
    Store["WorkspaceIndex"]
    Analyzer["analyzeWorkspace"]
    Rank["graphPersonalization / personalizeHits / rrfFuse"]
    Signals["createContextSignals"]
    Cursor["cursorPage / requestedHitCount"]
    Wiki["hasCompiledWiki / isVisibleWikiPath"]
  end

  Config --> Install
  FSObs --> Install
  Agent --> DefaultWs
  Install --> Factory
  Factory --> Search
  Factory --> Read
  Factory --> DefaultWs
  Install --> ToolsReg
  ToolsReg --> OrigGrep
  ToolsReg --> OrigRead
  Install -.捕获原始工具.-> OrigGrep
  Install -.捕获原始工具.-> OrigRead

  Search --> Native
  Search --> IndexFor
  Search --> Present
  Search --> Rank
  Search --> Cursor
  Search --> Signals
  Search --> Wiki
  Native --> OrigGrep
  Native --> Present
  IndexFor --> Store
  IndexFor --> Analyzer
  Read --> Refs
  Read --> OrigRead
  Read --> Signals
  Present --> Refs
  Refs --> Store
```

`installSearchTools`（`index.js`）在 `searchEnabled !== false` 时按 agent 动态安装本模块：从可见工具层解析出原始 `read` 与 `grep`，为每个 agent 创建一个 `createSearchTools` 运行时并注册 `runtime.search` / `runtime.read`；同时监听 `fs/observed` 事件，把 agent 实际读取过的文件记入共享的 `contextSignals`，供后续搜索做「最近读取」个性化。工作区解析优先取 `workingDirectory.get(session)`，回退到 `session.header.cwd`；`defaultWorkspaceOf` 则是 `createSearchTools` 在没有注入 `workspaceOf` 时的兜底实现，直接读取 `exec.agent.session.header.cwd` 并调用 `normalizeWorkspace` 归一化（Windows 下把 `/e/...` 修正为 `E:/...`）。缺少工作区时抛出 `WORKSPACE_UNAVAILABLE`。

## 3. 搜索引用（`lib\search\refs.js`）

### 3.1 引用结构与编码

`encodeSearchRef(hit)` 把命中对象序列化为 base64url 字符串，仅保留最小且足以定位与校验的字段：

```json
{ "v": 1, "path": "lib/search/tools.js", "line": 42, "endLine": 42, "hash": "<64 位 sha256 hex>" }
```

- 版本号固定 `v: 1`，`parseSearchRef` 对版本、路径、行号范围与 hash 格式做严格校验，任何不合法输入均抛出 `INVALID_SEARCH_REF`。
- 合法行窗口要求：`line >= 1`、`endLine >= line`、`endLine - line + 1 <= 2000`；`hash` 必须是 `/^[a-f0-9]{64}$/`。
- `searchRefWindow(ref)` 是**同步**版本，仅返回 `{ offset: value.line, limit: value.endLine - value.line + 1 }`。它存在的理由是 `codewiki_read` 的 `output.render` 必须是同步函数，无法再走异步的 `resolveSearchRef`，而 ref 自身已携带完整的读取窗口。

### 3.2 文件内容哈希与事件循环让渡

`hashFileContent(absolute)` 以 1 MiB 缓冲区流式计算全文 SHA-256：

- `ENOENT` 时立即抛出 `STALE_SEARCH_RESULT: 文件已移动或删除，请重新搜索`。
- 同时维护一个 `prefixHash`：当文件大于 `MAX_FILE_BYTES`（16 MiB，定义于 `lib\search\store.js`）时，额外计算前 16 MiB 的哈希。
- 每读满一块即 `await new Promise(resolve => setImmediate(resolve))`，**主动让出事件循环**，避免大文件哈希阻塞 DSH 主线程与同进程中的其它工具调用。
- 返回 `{ size, fullHash, prefixHash }`；小文件 `prefixHash === fullHash`。

这一双哈希设计对应索引层的截断策略：超过 16 MiB 的文件在 SQLite 中只索引前 16 MiB 并标记 `truncated = 1`，因此 `refForCurrentFile` 用 `indexedHash = content.size > MAX_FILE_BYTES ? content.prefixHash : content.fullHash` 与索引命中自带的 `expectedHash` 比对，避免大文件误判为陈旧；但写入 `ref` 的始终是 `content.fullHash`，读取时 `resolveSearchRef` 再用全文哈希严格复核。

### 3.3 引用生成与解析的安全边界

```mermaid
flowchart LR
  A["搜索命中 hit"] --> B["refForCurrentFile"]
  B --> C{"path.resolve 仍在 root 内?"}
  C -- 否 --> E1["PATH_OUTSIDE_WORKSPACE"]
  C -- 是 --> D["hashFileContent 或复用 digest"]
  D --> F{"expectedHash 匹配?"}
  F -- 否 --> E2["STALE_SEARCH_RESULT"]
  F -- 是 --> G["行号归一: start >= 1, end <= start + 1999"]
  G --> H["encodeSearchRef → ref 字符串"]
  H --> I["codewiki_read(ref)"]
  I --> J["resolveSearchRef + parseSearchRef"]
  J --> K{"越权 / 哈希变化?"}
  K -- 是 --> E3["PATH_OUTSIDE_WORKSPACE / STALE_SEARCH_RESULT"]
  K -- 否 --> L["原 read.execute(file_path, offset, limit)"]
```

- `refForCurrentFile(workspace, filePath, line, endLine = line, expectedHash = null, digest = null)`：
  - 用 `normalizeWorkspace` 归一化根目录，`path.resolve` 后检查绝对路径必须等于根或以 `root + path.sep` 开头，防止 `../` 逃逸；越权抛 `PATH_OUTSIDE_WORKSPACE`。
  - `digest` 参数允许调用方复用已计算的哈希（如 `computeRef` 的按文件缓存），避免对同一文件的多个命中重复哈希。
  - `expectedHash` 非空时与 `indexedHash` 比对，不一致说明「索引后、返回前」文件已变化，抛 `STALE_SEARCH_RESULT`。
  - 行号裁剪：`startLine = Math.max(1, Number.isInteger(line) ? line : 1)`，`boundedEnd = Math.min(requestedEnd, startLine + 1999)`，保证窗口最多 2000 行（与 `codewiki_read` 的 `limit` 上限一致）。
  - 输出 `relative` 统一为 POSIX 分隔符。
- `resolveSearchRef(ref, workspace)`：解析后再次做工作区边界校验，重新计算全文哈希并与 `value.hash` 比对；通过后返回 `{ file_path: absolute, offset: value.line, limit: value.endLine - value.line + 1 }` 交给原始 `read` 工具。`exec.host` 为真时 `codewiki_read` 直接拒绝 ref（`REMOTE_REF_UNSUPPORTED`），因为本机引用不能用于远程工作区。

## 4. 工具层（`lib\search\tools.js`）

### 4.1 工具定义

`SEARCH_PARAMETERS` 定义 `codewiki_search` 的入参：

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `query` | string（必填） | 查询串；`mode=auto` 且以 `regex:` 开头时自动切到 `regex` 并去掉前缀 |
| `mode` | `auto` / `exact` / `regex` / `symbol` / `references` / `semantic` | 默认 `auto`；`semantic` 显式抛 `SEMANTIC_DISABLED` |
| `corpus` | `code` / `wiki` / `both` | 默认：存在已编译 CodeWiki 时为 `both`（Wiki 优先），否则 `code` |
| `path` / `include` | string | 通过 `resolveSearchScope` 转成范围对象，越界抛 `PATH_OUTSIDE_WORKSPACE` |
| `limit` | integer 1–100 | 默认 20，与 `cursorPage` 配合 |
| `cursor` | string | base64url 游标，携带查询签名与索引 revision |

`codewiki_read` 接受 `ref` 或 `file_path` + `offset` + `limit`：

- 有 `ref` 时先 `resolveSearchRef` 再委托 `originalRead.execute`，随后 `recordRead` 记录上下文信号。
- 无 `ref` 时必须有 `file_path`（否则 `INVALID_READ_ARGUMENTS`），直接透传 `file_path` / `offset` / `limit` 给原始 `read`，同样记录信号。
- `output.render` 在 `args.ref !== undefined` 时用 `value.path` 与 `searchRefWindow(args.ref)` 回填 `file_path` / `limit` 后调用原生 `render`，否则原生渲染器会因缺少这两个入参而报错或丢失 `Output capped` 提示。
- `presentCall` / `presentResult` / `resolveHost` / `isConcurrencySafe` 均向原始 `read` 或 `grep` 委托或保持一致（`isConcurrencySafe: () => true`）。

### 4.2 `codewiki_search.execute` 决策链

```mermaid
flowchart TD
  S["execute(rawArgs, exec)"] --> C1{"searchEnabled === false?"}
  C1 -- 是 --> E1["SEARCH_DISABLED"]
  C1 -- 否 --> C2["解析 mode / regex: 前缀 / 非空 query"]
  C2 --> C3{"mode === semantic?"}
  C3 -- 是 --> E2["SEMANTIC_DISABLED"]
  C3 -- 否 --> C4["workspace = exec.host ? null : resolveWorkspace(exec)"]
  C4 --> C5["corpus = args.corpus || (hasCompiledWiki ? both : code)"]
  C5 --> C6{"corpus != code 且 exec.host?"}
  C6 -- 是 --> E3["INDEX_NOT_READY 远程 wiki/both 未启用"]
  C6 -- 否 --> C7["scope = resolveSearchScope"]
  C7 --> C8["判定 directScope: 路径含点开头段 / 目标是文件 / 不存在"]
  C8 --> D1{"exec.host 或 regex 或 code 且 directMode 且 directScope/shortExact?"}
  D1 -- 是 --> N["nativeSearch → cursorPage → computeRef"]
  D1 -- 否 --> I["indexFor + 5s 超时竞速"]
  I --> T{"INDEX_WAIT_TIMEOUT 且 code 且 exact/auto?"}
  T -- 是 --> N2["nativeSearch, indexStatus=building"]
  T -- 否 --> C9{"截断文件 > 0 或 scope 未覆盖?"}
  C9 -- "exact/auto 且是" --> N3["nativeSearch, indexStatus=fallback / null"]
  C9 -- 否 --> R["respond: 个性化 + 分页 + presentHits"]
```

**原生 grep 直连条件**（`nativeSearch`）：

- `exec.host` 为真（远程工作区）、`mode === 'regex'`、或 `corpus === 'code'` 且 `directMode`（`exact` / `auto`）且命中以下任一：`directScope`（路径中含 `.` 开头的片段、路径指向文件、或路径不存在）、`shortExact`（`exact` 且 query 字符数 < 3）。
- `nativeTargets(args, exec, workspace, scope, corpus)` 决定搜索目标集合：
  - `exec.host` 时传入 `args.path`；`corpus === 'code'` 时传入 `scope.grepPath`。
  - `both` 且无显式 `path` 时，先加入 `scope.grepPath`，再附加存在的 `.codewiki` 与 `CodeWiki.md`，用 `Set` 去重。
  - 显式 `path` 始终限定在该范围内：若指向 wiki 路径只搜它本身，代码目录在 `both` 下也不扩展到根 wiki。
- `nativeSearch` 将非 regex 模式的 query 用转义后的字面量传给 `originalGrep.execute`，把匹配行组装为 `hit`（`kind: mode`、`score: null`、`scoreBreakdown: { source: 'native-grep' }`），按 `scope` 与 `isVisibleWikiPath` 过滤，并以 `[path, line, snippet]` 去重。
- 结果 `revision` 由所有 `canonical.matches` 与 `incomplete` 汇总后 SHA-256 得出，用于 `cursorPage` 的分页一致性校验；`coverage` 标记 `incomplete` 与 `truncated`（`Boolean(nextCursor) || matchCount >= 250`）；`indexStatus` 为 `remote-bypass` / `fallback` / `building` 或调用方指定值；非 host 模式下为每页命中计算 `ref`。
- `exact` / `auto` 在索引等待超时（`INDEX_WAIT_TIMEOUT`，阈值取 `searchIndexWaitMs`，默认 5000）、`truncatedFiles() > 0`、或 `scopePath && !index.coversScope(scopePath)` 时都会回退 `nativeSearch`，保证不静默漏命中。

**本地索引路径**：

- `indexFor(workspace, corpus)` 以 `` `${corpus}\0${workspace}` `` 为键在共享 `indexes` Map 中缓存 `WorkspaceIndex`；首次创建时调用 `startWatching()`；若 watcher 为 `active`，先等待 5 ms 给文件变更事件投递窗口，再 `await index.reconcile()`。
- `structureFor(index, workspace, exec)` 负责结构索引（组件/调用图）的按需分析：先对账、检查 `abort`，若 `structureReady` 直接返回；否则创建共享的 `index.structurePromise = analyze({ workspace, python: configValue('nativeEnginePython'), timeoutMs: searchIndexWaitMs || 5000 }).then(analysis => index.replaceStructure(analysis)).finally(...)`，并挂接 `.catch(() => {})` 防止无等待者时出现未处理拒绝。调用方在自身 `exec.signal` 上注册一次性的 `onAbort` 监听器（仅取消自己的等待，不终止共享分析），并在 Promise 结算时移除该监听器；无 signal 则直接返回共享 Promise。
- `indexFor` 的等待与 `searchIndexWaitMs` 做 `Promise.race`，超时错误带 `code = 'INDEX_WAIT_TIMEOUT'`。

### 4.3 各模式下的检索与融合

`respond(rawHits, coverage, status)` 是所有索引命中路径的统一出口：

1. `revision` = `index.revision`（`both` 时为 `code:wiki`）+ `contextSignals.version(exec.agent)`，使阅读历史变化也会作废旧游标。
2. `index.structureReady` 时以 `index.revision:query:recentPaths` 为缓存键调用 `graphPersonalization(graph.components, graph.calls, recentPaths, query)` 计算文件级调用图分数，缓存在 `index.graphCache`。
3. `personalizeHits(rawHits, { recentPaths, graphScores })` 做个性化重排，再由 `cursorPage(ranked, args, mode, query, revision)` 分页。
4. `presentHits` 通过 `computeRef` 按文件缓存 `hashFileContent` 的结果，逐条调用 `refForCurrentFile(..., hit.contentHash, digest)` 生成 `ref`，并输出 `path`、`line`、`endLine`、`symbol`、`snippet`、`kind`、`score`、`scoreBreakdown`、`matchedBy`。
5. 返回 JSON 字符串，包含 `hits`、`nextCursor`、`indexStatus`、`coverage`（`code: 'complete'`、`watcher`、`backgroundError` 等）与 `timing.totalMs`。

| 模式 | 代码语料命中 | Wiki 语料融合（`wikiIndex` 存在时） | 权重 |
| --- | --- | --- | --- |
| `auto` + 标识符（`/^[A-Za-z_$][\w$]*$/`，长度 ≥ 3，`corpus !== 'wiki'`） | `structureFor` 后 `searchSymbol` + `searchExact`，结构超时只记 `structureError` 并降级 `degraded` | `wikiIndex.searchExact` | 2 / 1 / 5 |
| `auto` + 非标识符 | `index.searchLexical` | `wikiIndex.searchLexical` | 1 / 5 |
| `symbol` | `structureFor` 后 `searchSymbol`（`unresolved: 0`） | `wikiIndex.searchExact` | 2 / 5 |
| `references` | `structureFor` 后 `searchReferences`（`unresolved` 计入 coverage） | `wikiIndex.searchExact` | 2 / 5 |
| `exact` / `auto`（其余情况） | `index.searchExact` | `wikiIndex.searchExact` | 1 / 5 |
| `wiki` + `symbol` / `references` | 直接 `index.searchExact`（等价于在 wiki 索引上做精确检索） | — | — |

`wanted = requestedHitCount(args, mode, query)` 用于向索引层多取一条以判断是否存在下一页；`rrfFuse` 按 `weight / (60 + rank + 1)` 累加分数并合并 `matchedBy` / `scoreBreakdown`，Wiki 首位命中权重 5 的设计用于压过代码 symbol+exact 双路合并（3）叠加调用图与最近读取加成（约 4.05）后的反超。

### 4.4 顺序图：一次 `codewiki_search` + `codewiki_read` 往返

```mermaid
sequenceDiagram
  participant A as Agent
  participant S as codewiki_search
  participant N as nativeSearch / grep
  participant IX as WorkspaceIndex
  participant R as respond
  participant RF as refs.js
  participant RD as codewiki_read
  participant O as 原始 read

  A->>S: execute(query, mode, corpus, cursor)
  S->>S: defaultWorkspaceOf / resolveWorkspace + hasCompiledWiki
  alt 直连或回退条件触发
    S->>N: originalGrep.execute(pattern, path, include)
    N-->>S: canonical.matches + incomplete
    S->>RF: computeRef → hashFileContent → refForCurrentFile
    RF-->>S: ref
    S-->>A: JSON(hits, nextCursor, indexStatus, coverage)
  else 本地索引路径
    S->>IX: indexFor / reconcile（wiki 时用双索引）
    opt 结构模式 / auto 标识符
      S->>IX: structureFor → analyzeWorkspace → replaceStructure
    end
    S->>R: rawHits + contextSignals + graphPersonalization
    R->>R: personalizeHits → cursorPage
    R->>RF: presentHits → computeRef → refForCurrentFile
    RF-->>R: ref
    R-->>A: JSON(hits, nextCursor, coverage)
  end
  A->>RD: execute(ref)
  RD->>RF: resolveSearchRef(ref, workspace)
  RF->>RF: parseSearchRef + 边界校验 + hashFileContent 比对
  RF-->>RD: file_path, offset, limit
  RD->>O: originalRead.execute(mapped, exec)
  O-->>RD: result(path, content, ...)
  RD->>RD: recordRead(exec, result.path || mapped.file_path)
  RD-->>A: result
```

### 4.5 资源释放

`createSearchTools` 返回的 `dispose()` 依次：停止所有索引的 watcher、等待 `index.reconciling`、以 `Promise.allSettled` 等待 `structurePromise`，当 `options.closeIndexes !== false` 时关闭所有索引并清空 `indexes`。`installSearchTools` 因为跨 agent 共享 `indexes`，传入 `closeIndexes: false`，由插件卸载时的 disposer 统一关闭索引。

## 5. 错误码与异常语义

| 错误码 | 触发位置 | 含义与处理建议 |
| --- | --- | --- |
| `WORKSPACE_UNAVAILABLE` | `defaultWorkspaceOf` / `installSearchTools.workspaceOf` | 会话无 `cwd`，无法确定工作区 |
| `SEARCH_DISABLED` | `search.execute` / `read.execute` | 配置 `searchEnabled === false` |
| `EMPTY_QUERY` | `search.execute` | `query` 为空 |
| `SEMANTIC_DISABLED` | `search.execute` | `mode === 'semantic'`，语义索引未启用，不调用云端或嵌入模型 |
| `GREP_UNAVAILABLE` | `nativeSearch` | 未捕获 DSH 原始 `grep` 工具 |
| `READ_UNAVAILABLE` | `read.execute` | 未捕获 DSH 原始 `read` 工具 |
| `REMOTE_REF_UNSUPPORTED` | `read.execute` | 远程工作区不能使用本机搜索 `ref` |
| `PATH_OUTSIDE_WORKSPACE` | `resolveSearchScope` / `refForCurrentFile` / `resolveSearchRef` | 路径或引用越出当前工作区 |
| `INVALID_SEARCH_REF` | `parseSearchRef` | ref 不是合法 base64url JSON，或版本/路径/行号/hash 不合法 |
| `STALE_SEARCH_RESULT` | `hashFileContent` / `refForCurrentFile` / `resolveSearchRef` / `cursorPage` | 文件已移动、删除或变化，或分页期间结果集变化；需重新搜索 |
| `INDEX_WAIT_TIMEOUT` | `search.execute` / `structureFor` / `analyzeWorkspace` | 索引等待或原生分析超时；`exact`/`auto` 的 code 语料回退原生 grep，结构查询报 `INDEX_NOT_READY` |
| `INDEX_NOT_READY` | `search.execute` / `analyzeWorkspace` | 远程 `wiki`/`both` 未启用；原生分析器无法启动、超时或结果无效；结构模式等待失败 |
| `INVALID_SEARCH_CURSOR` | `cursorPage` / `requestedHitCount` | 游标解析失败、查询签名不匹配或 offset 无效 |
| `ABORTED` | `structureFor` / `analyzeWorkspace` | 调用方 signal 取消等待或分析进程被终止 |

## 6. 配置与打包约束

运行时行为由 `index.js` 的 `Config`（schemastery）控制，`cordis.patch.yml` 中 `codewiki` 条目的 `config` 可覆盖：

- `searchEnabled`（默认 `true`）：关闭后 `installSearchTools` 直接返回，两个工具注册也不会发生。
- `semanticEnabled`（默认 `false`）：预留开关；本模块对 `semantic` 模式一律抛 `SEMANTIC_DISABLED`。
- `searchIndexWaitMs`（默认 `5000`）：既是 `indexFor` 的等待预算和 `structureFor` 的分析超时，也是超时后 `nativeSearch` 回退的触发条件。
- `nativeEnginePython`：透传给 `analyzeWorkspace` 的 Python 解释器路径，留空时用 `DSH_CODEWIKI_PYTHON` 或 `python`（见 `cordis.patch.yml` 的配置说明与 `tools/fsoft-engine/setup-env.sh`）。

`package.json` 声明 Node `>=24.9.0`、依赖 `@vscode/ripgrep` 与 `@deepseek-ai/schemastery`，并通过 `dsh.bundle.patch: "./cordis.patch.yml"` 随包合并配置；`lib` 目录整体随包发布，因此 `lib\search\tools.js` / `refs.js` 与 `index.js` 的 install 流程一同生效。`tools.js` 使用 `Promise.race`、`fs.watch(..., { recursive: true })`、`node:sqlite` 等能力，均依赖上述 Node 版本基线。
