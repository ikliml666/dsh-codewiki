---
title: Workspace_Search_and_Ranking_tools 工具层文档
type: module
source_files:
  - lib/search/tools.js
tags: []
generated_by: fsoft-native
fsoft_page: Shared_Foundation,_Artifact_State,_and_Workspace_Services/Workspace_Search_and_Ranking/Workspace_Search_and_Ranking_tools.md
---
# Workspace_Search_and_Ranking_tools 工具层文档

## 简介

`lib/search/tools.js` 是 CodeWiki 工作区搜索与读取能力的**工具装配层**。它把底层索引与分析组件封装为两个注册到 DSH 宿主的工具定义：

- `codewiki_search`：基于新鲜度校验的本地 SQLite/FTS5 索引进行搜索；当工作区存在已编译 CodeWiki 时，默认同时检索代码与 Wiki 语料，并在融合结果中优先呈现 Wiki 命中。
- `codewiki_read`：按 `codewiki_search` 返回的 `ref` 读取，或把 `file_path/offset/limit` 直接委托给宿主原始 `read` 工具。

本模块的核心导出是 `createSearchTools(options)`（工具工厂）与 `defaultWorkspaceOf(exec)`（默认工作区解析）；此外在 `structureFor` 内部实现了局部的 `onAbort` 监听器，将“取消等待”与“取消共享分析”解耦。索引存储、分析器、排序、分页与 ref 编解码的实现细节见同级与上级模块文档，本页只描述工具层的装配、路由与生命周期。

## 在系统中的位置

`index.js::installSearchTools` 在插件启动时按需动态导入 `./lib/search/tools.js` 与 `./lib/search/signals.js`，捕获宿主的原始 `read`/`grep` 工具（`originalRead`、`originalGrep`），为每个 agent 创建一套 `createSearchTools` 运行时，并注册 `runtime.search` 与 `runtime.read`。同时监听 `fs/observed` 事件，把宿主呈现的文件读取记录进 `contextSignals`，作为排序的上下文信号。

```mermaid
flowchart TD
  A["index.js::apply"] --> B["index.js::installSearchTools"]
  B --> C["动态导入 createSearchTools, createContextSignals"]
  B --> D["ctx.inject tools 捕获 originalRead / originalGrep"]
  B --> E["ctx.inject workingDirectory 注入 workspaceOf"]
  B --> F["ctx.on agent/created 逐 agent 安装"]
  C --> G["createSearchTools(options)"]
  D --> G
  E --> G
  F --> G
  G --> H["runtime.search: codewiki_search"]
  G --> I["runtime.read: codewiki_read"]
  G --> J["runtime.recordObservation"]
  G --> K["runtime.dispose"]
  B --> L["ctx.on fs/observed 记录读取历史"]
  L --> M["createContextSignals"]
  M --> G
```

与构建、配置的关系见 Build_Packaging_and_Configuration；插件入口与生命周期见 Extension_Entry_and_Lifecycle；共享基础与工作区服务总览见 [Shared_Foundation,_Artifact_State,_and_Workspace_Services](shared-foundation-artifact-state-and-workspace-services.md)。

## 架构与依赖

```mermaid
flowchart LR
  subgraph Tools["lib/search/tools.js（本模块）"]
    T1["createSearchTools"]
    T2["defaultWorkspaceOf"]
    T3["nativeTargets / nativeSearch"]
    T4["indexFor / structureFor"]
    T5["presentHits / computeRef"]
    T6["respond"]
  end
  subgraph Store["store.js"]
    S1["WorkspaceIndex"]
    S2["normalizeWorkspace"]
    S3["resolveSearchScope"]
    S4["matchesScope / toPosixPath"]
  end
  subgraph Others["搜索子模块"]
    A1["analyzer.js::analyzeWorkspace"]
    R1["rank.js::graphPersonalization / personalizeHits / rrfFuse"]
    C1["cursor.js::cursorPage / requestedHitCount"]
    F1["refs.js::encodeSearchRef / resolveSearchRef / hashFileContent / refForCurrentFile / searchRefWindow"]
    G1["signals.js::createContextSignals"]
  end
  subgraph Wiki["compiled-wiki.js"]
    W1["hasCompiledWiki / isVisibleWikiPath"]
  end
  T1 --> T3
  T1 --> T4
  T1 --> T5
  T1 --> T6
  T2 --> S2
  T3 --> S4
  T3 --> C1
  T3 --> W1
  T4 --> S1
  T4 --> A1
  T5 --> F1
  T6 --> R1
  T6 --> C1
  T6 --> G1
  T1 --> S1
  T1 --> S3
  T1 --> F1
  T1 --> W1
  T1 --> G1
```

依赖模块的具体职责参见：

- [Workspace_Search_and_Ranking 总览中的索引与结构分析层](workspace-search-and-ranking.md#索引与结构分析层)：`WorkspaceIndex` 的 SQLite/FTS5 存储、watcher 对账与 `analyzeWorkspace` 分析器调用。
- [Workspace_Search_and_Ranking_ranking_pagination_and_refs](workspace-search-and-ranking-ranking-pagination-and-refs.md)：`rrfFuse`、`personalizeHits`、`graphPersonalization`、`cursorPage`、`requestedHitCount`、`encodeSearchRef`、`resolveSearchRef`、`createContextSignals`。
- [Workspace_Search_and_Ranking](workspace-search-and-ranking.md)：搜索子系统总览。
- Top-Level_Library_Artifacts_Jobs_and_Path_Helpers_change_set_and_git_paths：`hasCompiledWiki` 与 `isVisibleWikiPath` 的可见 Wiki 路径判定。

## 核心组件说明

### `defaultWorkspaceOf(exec)`

当 `createSearchTools` 未显式传入 `workspaceOf` 时的默认解析器。它从 `exec.agent.session.header.cwd` 取当前会话工作区；若缺失则抛出 `WORKSPACE_UNAVAILABLE: 当前工具调用没有会话工作区`，最后经 `normalizeWorkspace` 规范化路径（Windows 下会处理 `/C/...` 形式）。

在插件实际安装中，`index.js::installSearchTools` 会注入更优先的 `workspaceOf`：先读 `workingDirectory.get(session)`，再回退到 `session.header.cwd`。因此 `defaultWorkspaceOf` 主要作为独立调用或测试场景的兜底。

### 内部 `onAbort`（`structureFor` 中的取消等待器）

`structureFor` 在开始结构分析时创建局部 `onAbort` 回调，仅用于**取消当前调用方的等待**（`reject(new Error('ABORTED: 代码索引分析等待已取消'))`），并在 `pending` 完成或失败时通过 `removeEventListener` 解绑。由于 `index.structurePromise` 是所有调用方共享的、不绑定首个调用方 signal，这种设计避免了单个 agent 取消导致其他 agent 的分析被连带取消；同时 `.catch(() => {})` 挂接了空处理器，防止首个调用方提前取消后共享 Promise 变成未处理的拒绝。

### `createSearchTools(options)` 工厂

| 选项 | 默认值 | 作用 |
| --- | --- | --- |
| `config` | `{}` | 配置对象；支持 schemastery 风格的 `get()` 访问器，读取 `searchEnabled`、`nativeEnginePython`、`searchIndexWaitMs` |
| `cacheRoot` | `defaultCacheRoot()` | 索引缓存根目录，默认 `DSH_PROFILE_DIR/cache/codewiki-search`，未设置 `DSH_PROFILE_DIR` 时为 `~/.dsh/cache/codewiki-search` |
| `originalRead` | `undefined` | 宿主原始 `read` 工具；缺失时 `codewiki_read` 抛 `READ_UNAVAILABLE` |
| `originalGrep` | `undefined` | 宿主原始 `grep` 工具；缺失时原生检索抛 `GREP_UNAVAILABLE` |
| `analyzeWorkspace` | `analyzeWorkspace` | 结构分析实现，注入便于测试 |
| `indexes` | `new Map()` | 跨运行时共享的索引缓存，键为 `` `${corpus}\0${workspace}` `` |
| `contextSignals` | `createContextSignals()` | 读取历史与版本信号，跨运行时共享 |
| `workspaceOf` | `defaultWorkspaceOf` | 工作区解析器 |
| `indexFactory` | `undefined` | 自定义 `WorkspaceIndex` 构造 |
| `closeIndexes` | `true` | `dispose()` 时是否关闭并清空 `indexes`；`installSearchTools` 传入 `false` 以便多 agent 共享索引 |

工厂返回 `{ search, read, recordObservation, dispose }`。

### 内部辅助函数

| 函数 | 职责 |
| --- | --- |
| `nativeTargets(args, exec, workspace, scope, corpus)` | 计算原始 `grep` 的目标路径集合：远程宿主只取 `args.path`；`corpus === 'code'` 取 `scope.grepPath`；`both` 在全局范围下追加存在的 `.codewiki` 与 `CodeWiki.md`；显式 `path` 始终限定范围，Wiki 路径只搜其自身，代码目录在 `both` 下不扩展到根 Wiki |
| `nativeSearch(...)` | 调用 `originalGrep.execute` 执行原生检索，对命中做路径规范化、scope 与 Wiki 可见性过滤、去重、计算 `revision` 与 `cursorPage` 分页，并为本地命中补全 `ref` |
| `computeRef(workspace, hit, expectedHash, digests)` | 使用 `hashFileContent` 按绝对路径缓存文件摘要，再调用 `refForCurrentFile` 生成稳定引用 |
| `indexFor(workspace, corpus)` | 按 `(corpus, workspace)` 获取/创建 `WorkspaceIndex`，启动 watcher；`watchStatus === 'active'` 时等待 5ms 给事件投递窗口，再 `reconcile()` |
| `structureFor(index, workspace, exec)` | 复用 `index.structurePromise` 触发一次共享的 `analyzeWorkspace`，支持每调用方独立取消 |
| `presentHits(hits, workspace, digests)` | 将内部命中转换为对外结构，逐条计算 `ref` 并输出 `path/line/endLine/symbol/snippet/kind/score/scoreBreakdown/matchedBy` |
| `respond(rawHits, coverage, status)` | 统一完成个性化排序、游标分页、ref 生成及 `indexStatus/coverage/timing` 封装 |

## 工具接口与参数

### `codewiki_search`

`SEARCH_PARAMETERS` 定义了严格的参数 schema（`additionalProperties: false`，`required: ['query']`）：

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `query` | `string` | 必填；`regex:` 前缀在 `auto` 模式下会自动切换为 `regex` 并剥离前缀 |
| `mode` | `auto \| exact \| regex \| symbol \| references \| semantic` | 默认 `auto`；`semantic` 直接报 `SEMANTIC_DISABLED` |
| `corpus` | `code \| wiki \| both` | 默认：存在已编译 CodeWiki 时为 `both`（Wiki 命中优先），否则 `code` |
| `path` | `string` | 路径限定，经 `resolveSearchScope` 校验不得越出工作区 |
| `include` | `string` | 文件包含模式，传入原始 `grep` 或 scope |
| `limit` | `integer` (1..100) | 返回条数，默认 20 |
| `cursor` | `string` | 分页游标，由 `cursorPage` 校验签名与 revision |

工具元数据：`host: 'bound'`、`isConcurrencySafe: () => true`、`resolveHost` 委托 `originalGrep.resolveHost`；`output.render` 将序列化后的 JSON 字符串作为 text 块返回。

### `codewiki_read`

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `ref` | `string` | `codewiki_search` 返回的搜索引用；远程宿主上会报 `REMOTE_REF_UNSUPPORTED` |
| `file_path` | `string` | 直接委托给原始 `read` 工具；与 `ref` 均未给出时报 `INVALID_READ_ARGUMENTS` |
| `offset` | `integer` (>=1) | 仅 `file_path` 路径透传 |
| `limit` | `integer` (1..2000) | 仅 `file_path` 路径透传 |

`output.render` 在存在 `originalRead.output` 时继承之，但当调用走 `args.ref` 时，会用 `value.path` 与 `searchRefWindow(args.ref)` 回填 `file_path/offset/limit` 后再交给原生 `render`，避免原生实现按 `args.file_path` 解析或按请求 `limit` 判断字节截断时报错或丢失 `Output capped` 提示。`presentCall` 对 `ref` 调用返回卡片 `{'card':'generic','title':'Read codewiki search reference','kind':'read'}`，其余委托原生 `presentCall`；`presentResult` 完全委托原生实现。

## 关键流程

### `codewiki_search.execute` 决策流程

```mermaid
flowchart TD
  S0["execute(rawArgs, exec)"] --> S1{"searchEnabled === false?"}
  S1 -->|是| E1["SEARCH_DISABLED"]
  S1 -->|否| S2["解析 query 与 mode<br/>regex: 前缀切换"]
  S2 --> S3{"query 为空?"}
  S3 -->|是| E2["EMPTY_QUERY"]
  S3 -->|否| S4{"mode === semantic?"}
  S4 -->|是| E3["SEMANTIC_DISABLED"]
  S4 -->|否| S5["workspace = exec.host ? null : resolveWorkspace(exec)<br/>compiledWiki = hasCompiledWiki(workspace)<br/>corpus = args.corpus || both/code"]
  S5 --> S6{"corpus 非 code 且 exec.host?"}
  S6 -->|是| E4["INDEX_NOT_READY 远程语料未启用"]
  S6 -->|否| S7["scope = resolveSearchScope(...)"]
  S7 --> S8{"host / regex / code 直访 / 短 exact?"}
  S8 -->|是| N1["nativeSearch -> JSON 结果"]
  S8 -->|否| S9["indexFor(workspace, corpus)<br/>带 searchIndexWaitMs 超时"]
  S9 -->|INDEX_WAIT_TIMEOUT 且 code+exact/auto| N2["nativeSearch status=building"]
  S9 -->|其他错误| E5["抛出错误"]
  S9 -->|成功| S10["corpus === both ? indexFor(workspace, wiki) : null"]
  S10 --> S11{"exact/auto 且存在 truncatedFiles?"}
  S11 -->|是| N3["nativeSearch status=fallback"]
  S11 -->|否| S12{"exact/auto 且 scope 未被 index 覆盖?"}
  S12 -->|是| N4["nativeSearch status=null"]
  S12 -->|否| S13{"按 mode 与 identifier 选择索引查询"}
  S13 -->|auto + 标识符 + 结构可用| M1["symbol(2) + exact(1) + wiki exact(5) rrfFuse"]
  S13 -->|auto + 非标识符| M2["lexical + wiki lexical rrfFuse"]
  S13 -->|symbol / references| M3["structureFor + 结构查询 + wiki exact rrfFuse"]
  S13 -->|exact / auto 其他| M4["searchExact + wiki exact rrfFuse"]
  M1 --> R1["respond: personalizeHits + cursorPage + presentHits"]
  M2 --> R1
  M3 --> R1
  M4 --> R1
```

判定 `directScope` 的条件（`corpus === 'code'` 且 `scope.grepPath` 存在）：`scope.path` 的任一段以 `.` 开头，或 `fs.statSync(scope.grepPath).isFile()` 为真，或 `ENOENT`（路径不存在）。`shortExact` 指 `mode === 'exact'` 且 `Array.from(query).length < 3`。当 `exec.host || mode === 'regex' || (corpus === 'code' && directMode && (directScope || shortExact))` 时直接走原生 `grep`，绕过本地索引。

### 原生检索流程

```mermaid
sequenceDiagram
  participant Caller as codewiki_search.execute
  participant NS as nativeSearch
  participant Grep as originalGrep.execute
  participant Cur as cursorPage
  participant Ref as computeRef

  Caller->>NS: nativeSearch(args, exec, mode, workspace, originalGrep, scope, status, corpus)
  Note over NS: GREP_UNAVAILABLE 检查；非 regex 模式转义 query
  NS->>NS: nativeTargets 计算目标路径数组
  loop 每个 target
    NS->>Grep: execute({ pattern, path?, include? }, exec)
    Grep-->>NS: canonical.matches / incomplete
  end
  NS->>NS: 相对路径规范化、scope 过滤、Wiki 可见性过滤、按 path+line+snippet 去重
  NS->>NS: 用 matches 与 incomplete 计算 sha256 revision
  NS->>Cur: cursorPage(hits, args, mode, query, revision)
  Cur-->>NS: page.hits, nextCursor
  loop page.hits（仅 !exec.host）
    NS->>Ref: computeRef(workspace, hit, null, digests)
    Ref-->>NS: hit.ref
  end
  NS-->>Caller: hits, nextCursor, indexStatus, coverage, timing
```

`coverage` 返回 `{ source: 'native-grep', incomplete, truncated: Boolean(page.nextCursor) || matchCount >= 250 }`；`indexStatus` 优先使用传入的 `status`（`building` / `fallback`），否则为 `exec.host ? 'remote-bypass' : 'fallback'`。`timing.totalMs` 以 `performance.now()` 测量并保留两位小数。

### 索引路径与 `respond` 流程

```mermaid
sequenceDiagram
  participant Caller as execute
  participant Idx as indexFor / WorkspaceIndex
  participant Ana as analyzeWorkspace
  participant Sig as contextSignals
  participant Rk as rank.js
  participant Cur as cursorPage
  participant Ref as presentHits / computeRef

  Caller->>Idx: indexFor(workspace, code/wiki) + reconcile()
  Note over Caller,Idx: Promise.race 与 searchIndexWaitMs 超时竞争
  opt auto + 标识符 + corpus != wiki
    Caller->>Idx: structureFor(index, workspace, exec)
    Idx->>Ana: analyze({ workspace, python, timeoutMs })
    Ana-->>Idx: components / calls / coverage
    Idx->>Idx: replaceStructure(analysis)
  end
  Caller->>Caller: 按 mode 选择 searchSymbol / searchExact / searchLexical / searchReferences
  opt corpus === both
    Caller->>Idx: wikiIndex.searchExact / searchLexical
    Caller->>Rk: rrfFuse(sets, wanted)，Wiki 权重 WIKI_FUSION_WEIGHT = 5
  end
  Caller->>Sig: version(agent), recent(agent)
  opt structureReady
    Caller->>Rk: graphPersonalization(graph.components, graph.calls, recentPaths, query)
    Note over Caller: 缓存键 `${index.revision}:${query}:${recentPaths.join(',')}`
  end
  Caller->>Rk: personalizeHits(rawHits, { recentPaths, graphScores })
  Caller->>Cur: cursorPage(ranked, args, mode, query, revision)
  Cur-->>Caller: page.hits, nextCursor
  Caller->>Ref: presentHits(page.hits, workspace, new Map())
  Ref-->>Caller: 带 ref 的命中数组
  Caller-->>Caller: JSON.stringify({ hits, nextCursor, indexStatus, coverage, timing })
```

`revision` 由 `` `${wikiIndex ? `${index.revision}:${wikiIndex.revision}` : index.revision}:${contextSignals.version(exec.agent)}` `` 构成，因此索引内容变化或读取历史变化都会使分页游标失效，触发 `STALE_SEARCH_RESULT: 分页期间结果已变化，请重新搜索`。`wanted` 由 `requestedHitCount(args, mode, query)` 计算，以便 `cursorPage` 能判断是否存在下一页。

`respond` 输出的 `coverage` 固定包含 `code: 'complete'` 与 `watcher: index.watchStatus`，可选携带 `backgroundError`、`unresolvedCalls`、`structureCoverage`；当结构分析仅因 `INDEX_NOT_READY` 降级时 `indexStatus` 为 `'degraded'`，并附带 `structureError`。

### 语料融合与 Wiki 优先级

`WIKI_FUSION_WEIGHT = 5` 的设定是为了让 Wiki 首位命中优先于代码侧“symbol + exact 双路合并”的最高分（约 3）：即使叠加最近读取与调用图的最大加成（约 ×1.35 ≈ 4.05），Wiki 首位命中仍保持最高优先；而名次靠后的 Wiki 命中仍可能被代码双路命中反超，因此这里只保证首位命中的最高优先级。

`corpus` 的默认判定依赖 `hasCompiledWiki(workspace)`：存在可见 Wiki 产物时默认 `both`，否则 `code`。在 `both` 模式下，`nativeTargets` 会把代码范围与 `.codewiki`、`CodeWiki.md` 合并去重；`nativeSearch` 会过滤掉不可见 Wiki 路径（`isVisibleWikiPath`），索引路径下 `wikiIndex` 负责 Wiki 语料的精确/词法检索。

### `codewiki_read` 流程

```mermaid
flowchart TD
  R0["codewiki_read.execute(args, exec)"] --> R1{"searchEnabled === false?"}
  R1 -->|是| E1["SEARCH_DISABLED"]
  R1 -->|否| R2{"originalRead 存在?"}
  R2 -->|否| E2["READ_UNAVAILABLE"]
  R2 -->|是| R3{"args.ref 存在?"}
  R3 -->|是| R4{"exec.host?"}
  R4 -->|是| E3["REMOTE_REF_UNSUPPORTED"]
  R4 -->|否| R5["resolveSearchRef(ref, resolveWorkspace(exec))"]
  R5 --> R6["originalRead.execute(mapped, exec)"]
  R6 --> R7["recordRead(exec, result.path || mapped.file_path)"]
  R3 -->|否| R8{"args.file_path 存在?"}
  R8 -->|否| E4["INVALID_READ_ARGUMENTS"]
  R8 -->|是| R9["映射 file_path/offset/limit"]
  R9 --> R6
```

`recordRead` 调用 `contextSignals.record(exec.agent, resolveWorkspace(exec), filePath)`，将读取的文件计入最近读取历史（最多 20 条），进而影响后续搜索的 `recentPaths`、`graphPersonalization` 与 `revision`。`runtime.recordObservation(filePath, exec)` 对外暴露同一记录能力，供其他组件上报观测到的文件读取。

## 新鲜度与降级策略

工具层通过多层守卫保证“exact、regex 与结构模式不会静默把过期或不完整结果当作完整结果返回”：

1. **直访绕过**：`regex` 模式、远程宿主、代码语料下的点目录/单文件/不存在路径、长度小于 3 的短 `exact` 查询直接走 `nativeSearch`。
2. **索引等待超时**：`indexFor` 与 `searchIndexWaitMs`（默认 5000ms）竞速；`code` 语料下的 `exact`/`auto` 超时后以 `indexStatus: 'building'` 回退 `nativeSearch`。
3. **截断文件检查**：`exact`/`auto` 且 `index.truncatedFiles() > 0` 或 `wikiIndex.truncatedFiles() > 0` 时以 `indexStatus: 'fallback'` 回退。
4. **范围覆盖检查**：`exact`/`auto` 且 `scopePath` 未被 `index.coversScope(scopePath)` 覆盖时回退 `nativeSearch`。
5. **结构分析降级**：`structureFor` 仅在 `INDEX_NOT_READY` 时被 `execute` 吞掉并记为 `structureError`，结果以 `indexStatus: 'degraded'` 返回；其他错误继续抛出。
6. **引用与游标校验**：`resolveSearchRef` 校验工作区边界与文件哈希，变化则报 `STALE_SEARCH_RESULT`；`cursorPage` 校验签名与 revision。

## 错误码一览

| 错误码 | 触发场景 |
| --- | --- |
| `WORKSPACE_UNAVAILABLE` | `defaultWorkspaceOf` 或注入的 `workspaceOf` 无法取得会话 cwd |
| `SEARCH_DISABLED` | `config.searchEnabled === false`，搜索或读取被停用 |
| `EMPTY_QUERY` | `query` 为空（剥离 `regex:` 后） |
| `SEMANTIC_DISABLED` | `mode === 'semantic'`，语义索引未启用 |
| `GREP_UNAVAILABLE` | 未捕获宿主原始 `grep` 工具 |
| `READ_UNAVAILABLE` | 未捕获宿主原始 `read` 工具 |
| `INDEX_NOT_READY` | 远程 `wiki`/`both` 检索未启用、结构分析超时/失败，或不支持的索引模式 |
| `INDEX_WAIT_TIMEOUT` | 索引等待超过 `searchIndexWaitMs`（可被回退处理） |
| `ABORTED` | `structureFor` 等待被当前调用的 `exec.signal` 取消 |
| `PATH_OUTSIDE_WORKSPACE` | `resolveSearchScope` 判定 `path` 越出工作区 |
| `INVALID_READ_ARGUMENTS` | `codewiki_read` 既未提供 `ref` 也未提供 `file_path` |
| `REMOTE_REF_UNSUPPORTED` | 在远程宿主上使用本地搜索 `ref` |
| `INVALID_SEARCH_CURSOR` / `STALE_SEARCH_RESULT` | 由 `cursorPage` / `requestedHitCount` / `resolveSearchRef` 抛出 |

## 生命周期与资源释放

`dispose()` 依次执行：

1. 对当前 `indexes` 中所有索引调用 `stopWatching()`；
2. 等待全部 `index.reconciling` 结束；
3. 以 `Promise.allSettled` 等待全部 `index.structurePromise`（忽略单个失败）；
4. 若 `options.closeIndexes !== false`，对每个索引调用 `index.close()` 并 `indexes.clear()`。

`installSearchTools` 在 `ctx.effect` 清理回调中对所有 runtime 调用 `dispose()`，释放工具注册 disposer，并显式关闭共享 `indexes` 中的索引；由于传入 `closeIndexes: false`，单个 runtime 的释放不会过早销毁其他 agent 仍在使用的索引。watcher 的事件相关性过滤与 30 秒全量对账窗口由 `WorkspaceIndex` 负责，详见 [索引与结构分析层](workspace-search-and-ranking.md#索引与结构分析层)。

## 配置与打包说明

- `package.json`（`@ikliml666/dsh-codewiki`，`type: module`，`engines.node >= 24.9.0`）将 `lib` 纳入发布文件并声明 `@vscode/ripgrep` 依赖，为原生 `grep` 回退路径提供基础；插件通过 `cordis.patch.yml` 的 bundle patch 自动安装。
- `cordis.patch.yml` 定义了 `codewiki` 配置命名空间，其中 `nativeEnginePython`、`nativeEngineEntry` 等会影响 `structureFor` 传给 `analyzeWorkspace` 的 `python` 参数（配置键 `nativeEnginePython`）；`searchEnabled` 由 `installSearchTools` 与 `createSearchTools` 读取用于启用/停用搜索工具，其他运行时键包括 `searchIndexWaitMs` 与环境变量 `DSH_PROFILE_DIR`、`DSH_CODEWIKI_PYTHON`。

## 相关文档

- [Workspace_Search_and_Ranking](workspace-search-and-ranking.md)
- [索引与结构分析层](workspace-search-and-ranking.md#索引与结构分析层)
- [Workspace_Search_and_Ranking_ranking_pagination_and_refs](workspace-search-and-ranking-ranking-pagination-and-refs.md)
- Top-Level_Library_Artifacts_Jobs_and_Path_Helpers_change_set_and_git_paths
- Extension_Entry_and_Lifecycle
- Build_Packaging_and_Configuration
