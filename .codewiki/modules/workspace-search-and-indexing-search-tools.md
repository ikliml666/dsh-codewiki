---
title: Workspace_Search_and_Indexing_search_tools（CodeWiki 搜索工具层）
type: module
source_files:
  - lib/search/tools.js
tags: []
generated_by: fsoft-native
fsoft_page: User-Facing_Extension_and_Workspace_Intelligence_Layer/Workspace_Search_and_Indexing/Workspace_Search_and_Indexing_search_tools.md
---
# Workspace_Search_and_Indexing_search_tools（CodeWiki 搜索工具层）

## 1. 模块定位与职责

`lib/search/tools.js` 是工作区搜索能力的**对外工具适配层**。它通过 `createSearchTools(options)` 工厂同时产出两个 DSH 工具定义：`codewiki_search` 与 `codewiki_read`，把本地 SQLite 索引（`WorkspaceIndex`）、FSoft 结构分析、上下文个性化排序、游标分页和内容哈希引用（`ref`）包装成 agent 可调用的稳定接口，并在索引不新鲜、不完整或超时时**自动回退到 DSH 原生 `grep`/`read`**，绝不把过期或截断的结果当作完整结果返回。

本模块只负责**工具编排与策略决策**；索引存储与对账细节见 [Workspace_Search_and_Indexing_index_store.md](workspace-search-and-indexing-index-store.md)，排序融合、游标与引用编码细节见 [Workspace_Search_and_Indexing_ranking_and_refs.md](workspace-search-and-indexing-ranking-and-refs.md)，整体搜索子系统概览见 [Workspace_Search_and_Indexing.md](workspace-search-and-indexing.md)。插件级注册入口 `installSearchTools(ctx, config)` 位于顶层 `index.js`，属于 [Extension_Orchestration_API_and_Worker.md](extension-orchestration-api-and-worker.md) 范畴；本页重点说明工具层自身的执行逻辑。

核心设计目标：

1. **新鲜度优先**：搜索前强制 `index.reconcile()` 对账；对账、截断或结构分析超时均触发降级或原生 `grep` 回退。
2. **CodeWiki 优先**：当工作区存在已编译 Wiki（`hasCompiledWiki`）时，默认语料 `corpus='both'`，并在融合排序中给 Wiki 命中赋权 `WIKI_FUSION_WEIGHT = 5`，确保首位 Wiki 命中优先于代码双路命中（详见排序子模块）。
3. **引用可验证**：每条命中附带 base64url 编码的 `ref`，内含相对路径、行区间与文件内容 SHA-256；`codewiki_read` 通过 `resolveSearchRef` 校验哈希，文件变化即报 `STALE_SEARCH_RESULT`。
4. **上下文个性化**：结合 agent 最近读取路径与调用图传播分数对命中重排，使结果与当前任务上下文相关。
5. **有界输出**：默认 `limit = 20`（上限 100），通过 `cursorPage` 生成带查询签名与索引修订号的分页游标。

## 2. 架构与依赖关系

### 2.1 组件架构图

```mermaid
flowchart TB
  subgraph Host["DSH 宿主与插件注册层"]
    IDX["index.js: installSearchTools"]
    ORIGGREP["原生 grep 工具"]
    ORIGREAD["原生 read 工具"]
    REG["agent tools 注册表"]
  end

  subgraph Tools["lib/search/tools.js（本模块）"]
    FACT["createSearchTools(options)"]
    SEARCH["codewiki_search"]
    READ["codewiki_read"]
    DWS["defaultWorkspaceOf(exec)"]
    NATIVE["nativeSearch / nativeTargets / computeRef"]
    INDEXFOR["indexFor(workspace, corpus)"]
    STRUCT["structureFor(index, workspace, exec)"]
    PRESENT["presentHits / recordRead"]
    DISPOSE["dispose() / recordObservation()"]
  end

  subgraph SearchCore["工作区搜索核心"]
    STORE["WorkspaceIndex（store.js）"]
    ANALYZER["analyzeWorkspace（analyzer.js）"]
    RANK["rrfFuse / personalizeHits / graphPersonalization（rank.js）"]
    CURSOR["cursorPage / requestedHitCount（cursor.js）"]
    REFS["refForCurrentFile / resolveSearchRef / searchRefWindow（refs.js）"]
    SIGNALS["createContextSignals（signals.js）"]
    WIKI["hasCompiledWiki / isVisibleWikiPath（compiled-wiki.js）"]
  end

  IDX -->|捕获原始工具并注册| FACT
  FACT --> SEARCH
  FACT --> READ
  FACT --> DWS
  FACT --> NATIVE
  FACT --> INDEXFOR
  FACT --> STRUCT
  FACT --> PRESENT
  FACT --> DISPOSE
  REG -.注册.-> SEARCH
  REG -.注册.-> READ

  SEARCH --> NATIVE
  SEARCH --> INDEXFOR
  SEARCH --> STRUCT
  SEARCH --> RANK
  SEARCH --> CURSOR
  SEARCH --> PRESENT
  SEARCH --> WIKI
  SEARCH --> SIGNALS
  NATIVE -->|originalGrep.execute| ORIGGREP
  NATIVE --> CURSOR
  NATIVE --> REFS
  INDEXFOR --> STORE
  INDEXFOR -->|startWatching / reconcile| STORE
  STRUCT -->|analyze| ANALYZER
  STRUCT -->|replaceStructure| STORE
  READ -->|resolveSearchRef| REFS
  READ -->|originalRead.execute| ORIGREAD
  PRESENT --> SIGNALS
  PRESENT --> REFS
```

### 2.2 外部依赖与配置来源

| 来源 | 注入/读取方式 | 用途 |
| --- | --- | --- |
| `options.config` | `configValue(name)` 兼容 schema 对象（含 `.get()`）与纯对象 | `searchEnabled`、`nativeEnginePython`、`searchIndexWaitMs` |
| `options.originalGrep` | 来自 `installSearchTools` 从 agent 可见工具层解析 | 原生 `grep` 回退、`resolveHost`、`pattern` 执行 |
| `options.originalRead` | 同上 | 原生 `read` 委托、输出 `render`/`presentCall`/`presentResult` 复用 |
| `options.cacheRoot` | 默认 `defaultCacheRoot()` | SQLite 索引缓存根目录 |
| `options.indexFactory` | 可选 | 替换默认 `WorkspaceIndex` 构造（测试/自定义存储） |
| `options.indexes` | 默认 `new Map()` | 跨 runtime 共享的索引实例缓存，键为 `${corpus}\0${workspace}` |
| `options.contextSignals` | 默认 `createContextSignals()` | 共享的最近读取历史（WeakMap，按 agent 隔离） |
| `options.workspaceOf` | 默认 `defaultWorkspaceOf(exec)` | 从会话头 `cwd` 解析规范化工作区 |
| `options.analyzeWorkspace` | 默认 `analyzeWorkspace` | 启动 Python 结构分析器 |
| `options.closeIndexes` | 默认 `true` | `dispose()` 时是否关闭并清空索引；插件注册传 `false` |

缓存根目录 `defaultCacheRoot()` 取 `process.env.DSH_PROFILE_DIR`，未设置时回落到 `~/.dsh/cache/codewiki-search`；配置与安装方式见 `cordis.patch.yml` 与 `package.json`（`codewiki` bundle patch、`dsh.profile.bundles`）。

### 2.3 关键常量与默认值

| 常量/参数 | 值 | 说明 |
| --- | --- | --- |
| `WIKI_FUSION_WEIGHT` | `5` | 融合排序中 Wiki 命中路权重，高于代码 `symbol`(2) + `exact`(1) |
| `SEARCH_PARAMETERS.limit` | `1..100`，默认 `20` | 单次返回命中上限 |
| `searchIndexWaitMs` | 默认 `5000` ms | 索引等待超时、结构分析超时、原生等待超时共用 |
| 索引 reconciled 后事件窗口 | `5` ms | watcher 为 `active` 时给刚发生的文件变更一个极短投递窗口，随后仍完整对账 |
| 最近读取历史长度 | `20` | `createContextSignals` 按 agent 保存的去重路径队列 |
| `ref` 行窗口上限 | `2000` 行 | `refForCurrentFile` 中 `boundedEnd = min(requestedEnd, startLine + 1999)` |
| `corpus` 默认值 | 有已编译 Wiki 时 `both`，否则 `code` | 由 `hasCompiledWiki(workspace)` 判定 |

## 3. 工具接口说明

### 3.1 `codewiki_search`

`SEARCH_PARAMETERS` 定义了严格的 JSON Schema（`required: ['query']`，`additionalProperties: false`）：

| 字段 | 类型/枚举 | 说明 |
| --- | --- | --- |
| `query` | string | 必填；空串抛 `EMPTY_QUERY`；`regex:` 前缀在 `auto` 模式下自动切到 `regex` |
| `mode` | `auto` / `exact` / `regex` / `symbol` / `references` / `semantic` | 默认 `auto`；`semantic` 抛 `SEMANTIC_DISABLED` |
| `corpus` | `code` / `wiki` / `both` | 默认依 `hasCompiledWiki` 决定；远程宿主仅支持 `code` |
| `path` | string | 工作区内相对/绝对路径，经 `resolveSearchScope` 校验防越界 |
| `include` | string | glob 过滤，与 `path` 共同构成 scope |
| `limit` | integer 1..100 | 每页命中数，默认 20 |
| `cursor` | string | `cursorPage` 生成的分页游标 |

工具声明还包含 `host: 'bound'`、`isConcurrencySafe: () => true`、`resolveHost: (args, exec) => originalGrep?.resolveHost?.(args, exec)` 以及 `output: { schema: { type: 'string' }, render }`，输出为 JSON 字符串并作为纯文本渲染。

返回 JSON 结构：

```json
{
  "hits": [
    {
      "ref": "<base64url 搜索引用>",
      "path": "lib/search/tools.js",
      "line": 42,
      "endLine": 42,
      "symbol": "...",
      "snippet": "...",
      "kind": "exact",
      "score": 1.2,
      "scoreBreakdown": { "exact": 1, "context": { "recent": 0.5, "graph": 0.1 } },
      "matchedBy": ["exact"]
    }
  ],
  "nextCursor": "<base64url 游标或 null>",
  "indexStatus": "ready | building | fallback | degraded | remote-bypass",
  "coverage": { "code": "complete", "watcher": "active | metadata-only", "backgroundError": "..." },
  "timing": { "totalMs": 12.34 }
}
```

其中 `indexStatus` 语义：`ready` = 本地索引完整可用；`building` = 索引等待超时后回退原生 grep；`fallback` = 索引存在截断文件后回退；`degraded` = 结构分析 `INDEX_NOT_READY` 但精确结果仍可用；`remote-bypass` = 远程宿主绕过索引直接原生 grep。

### 3.2 `codewiki_read`

| 字段 | 说明 |
| --- | --- |
| `ref` | `codewiki_search` 返回的搜索引用；远程宿主禁用，抛 `REMOTE_REF_UNSUPPORTED` |
| `file_path` / `offset` / `limit` | 无 `ref` 时直接委托原生 `read`，参数语义与原生一致 |

`codewiki_read` 复用原生 `read.output`（若存在），并特化 `render(args, value)`：当以 `ref` 调用时，入参没有 `file_path` 与 `limit`，原生渲染器会报错或丢失 “Output capped” 提示，因此使用 `value.path` 与 `searchRefWindow(args.ref)` 回填后再委托原生渲染。`presentCall` 在 `args.ref` 场景返回通用卡片 `{ card: 'generic', title: 'Read codewiki search reference', kind: 'read' }`，否则委托 `originalRead.presentCall`；`presentResult` 完全委托原生。

执行成功后调用 `recordRead(exec, result.path || mapped.file_path)`，把读取路径写入上下文信号，影响后续搜索的个性化排序。

### 3.3 工厂返回值

`createSearchTools` 返回 `{ search, read, recordObservation(filePath, exec), dispose() }`：

- `recordObservation` 供宿主在 `fs/observed` 等外部读取事件中补记上下文信号。
- `dispose()` 依次停止所有索引 watcher、等待 `index.reconciling`、以 `Promise.allSettled` 消化未完成的 `index.structurePromise`；若 `options.closeIndexes !== false` 则调用 `index.close()` 并 `indexes.clear()`。插件注册 `installSearchTools` 传入 `closeIndexes: false`，由自身统一释放共享索引。

## 4. `defaultWorkspaceOf` 与工作区解析

```javascript
function defaultWorkspaceOf(exec) {
  const cwd = exec.agent?.session?.header?.cwd
  if (!cwd) throw new Error('WORKSPACE_UNAVAILABLE: 当前工具调用没有会话工作区')
  return normalizeWorkspace(cwd)
}
```

默认实现从 `exec.agent.session.header.cwd` 取会话工作区并规范化（Windows 下 `/C/foo` 形态转为 `C:/foo`，再 `path.resolve`）。插件实际注册时通过 `options.workspaceOf` 覆盖为优先读 `workingDirectory.get(session)`、再回落到 `session.header.cwd` 的实现，以兼容宿主工作区注册表。远程宿主 `exec.host` 为真时，`workspace` 被置为 `null`，跳过所有本地索引、Wiki 判定与 scope 计算。

## 5. `codewiki_search` 执行流程

### 5.1 决策总览

```mermaid
flowchart TD
  A["execute(rawArgs, exec)"] --> B{"searchEnabled === false?"}
  B -->|是| E1["SEARCH_DISABLED"]
  B -->|否| C["解析 query / mode<br/>regex: 前缀切换；空串 EMPTY_QUERY"]
  C --> D{"mode === semantic?"}
  D -->|是| E2["SEMANTIC_DISABLED"]
  D -->|否| F["workspace = exec.host ? null : resolveWorkspace(exec)<br/>compiledWiki = hasCompiledWiki(workspace)<br/>corpus = args.corpus || (compiledWiki ? both : code)"]
  F --> G{"corpus != code 且 exec.host?"}
  G -->|是| E3["INDEX_NOT_READY: 远程 wiki/both 未启用"]
  G -->|否| H["scope = resolveSearchScope(workspace, path, include)"]
  H --> I{"host 或 regex 或<br/>(code 且 exact/auto 且 directScope/shortExact)?"}
  I -->|是| N["nativeSearch → originalGrep"]
  I -->|否| J["indexFor(workspace, corpus 映射) 限时等待"]
  J --> K{"INDEX_WAIT_TIMEOUT 且 corpus=code 且 exact/auto?"}
  K -->|是| N2["nativeSearch(status='building')"]
  K -->|否| L["corpus=both 时取 wikiIndex<br/>检查 truncatedFiles 与 coversScope"]
  L --> M{"截断或 scope 未覆盖?"}
  M -->|"截断: fallback / 未覆盖: null"| N3["nativeSearch"]
  M -->|否| R["按 mode 分支检索 + 融合 + personalizeHits + cursorPage + presentHits"]
```

### 5.2 直接原生检索条件

满足任一条件即走 `nativeSearch`，不碰本地索引：

- `exec.host` 为真（远程工作区）。
- `mode === 'regex'`（正则交由宿主 `grep` 处理）。
- `corpus === 'code'` 且 `mode` 为 `exact`/`auto`，且满足 `directScope || shortExact`：
  - `directScope`：scope 路径任一段以 `.` 开头（隐藏目录/文件），或 `statSync(scope.grepPath).isFile()`，或路径不存在（`ENOENT`）。
  - `shortExact`：`mode === 'exact'` 且 query 字符数 `< 3`（trigram 索引无法有效支持）。

`nativeTargets` 负责确定原生 grep 的目标路径：

| 条件 | 目标 |
| --- | --- |
| `exec.host` | `[args.path]`（交由远程宿主解析） |
| `corpus === 'code'` | `[scope.grepPath]` |
| 显式 `scope.path` 且指向 `.codewiki` / `CodeWiki.md` | `[scope.grepPath]` |
| 显式 `scope.path` 且为代码路径、`corpus === 'both'` | `[scope.grepPath]`（不扩展到根 Wiki） |
| 无 path、`corpus === 'both'` | `[scope.grepPath, workspace/.codewiki, workspace/CodeWiki.md]`（去重、仅存在项） |

`nativeSearch` 将 `mode === 'regex' ? args.query : 转义后的字面量` 交给 `originalGrep.execute`，把 `match.path` 统一为 POSIX 相对路径，按 `matchesScope` 与 `isVisibleWikiPath` 过滤（当 `corpus` 为 `wiki`/`both` 时排除隐藏 Wiki 路径），以 `[path, line, snippet]` 去重；随后合并各次 grep 的 `incomplete` 字段，计算 `revision = sha256(matches + incomplete)`，调用 `cursorPage`，最后为每个分页命中用 `computeRef` 计算 `ref`（本地场景）。`coverage.truncated = Boolean(page.nextCursor) || matchCount >= 250`。

### 5.3 索引检索与模式分支

`indexFor(workspace, corpus)` 以 `${corpus}\0${workspace}` 为键缓存 `WorkspaceIndex`，首次创建时调用 `startWatching()`；若 watcher 为 `active` 则等待 5ms 事件投递窗口，然后统一 `await index.reconcile()` 保证对账完成。

索引等待使用 `Promise.race([pending, timeout])`，超时抛带 `code = 'INDEX_WAIT_TIMEOUT'` 的错误；仅当 `corpus === 'code'` 且 `mode` 为 `exact`/`auto` 时才降级到 `nativeSearch(..., 'building', ...)`，其余模式（如 `symbol`、`references`）严格报错，避免静默返回不完整的结构化结果。

后续守卫：

- `corpus === 'both'` 时额外获取 `wikiIndex = await indexFor(workspace, 'wiki')`。
- 对 `exact`/`auto`，若 `index.truncatedFiles() > 0` 或 `wikiIndex.truncatedFiles() > 0`，回退 `nativeSearch(..., 'fallback', ...)`。
- 对 `exact`/`auto`，若 `scopePath` 非空且 `!index.coversScope(scopePath)`，回退 `nativeSearch`（`indexStatus = null` → 输出 `fallback`）。
- `wanted = requestedHitCount(args, mode, query)`：无游标时 `limit + 1`，有游标时 `cursor.offset + limit + 1`，多取一条用于判定 `nextCursor`。

`respond(rawHits, coverage, status)` 负责统一后处理：

1. 计算 `revision = ${index.revision}:${wikiIndex.revision?}:${contextSignals.version(exec.agent)}`，把 agent 最近读取路径纳入分页签名/版本。
2. 若 `index.structureReady`，以 `${index.revision}:${query}:${recentPaths.join(',')}` 为缓存键，复用 `index.graphCache.scores = graphPersonalization(graph.components, graph.calls, recentPaths, query)`。
3. `personalizeHits(rawHits, { recentPaths, graphScores })` 重排并写 `scoreBreakdown.context`。
4. `cursorPage(ranked, args, mode, query, revision)` 切页。
5. `presentHits` 为每条命中计算 `ref`（`computeRef` 使用按绝对路径缓存的 `digests` 避免同文件重复哈希），输出最终 JSON，`coverage.code = 'complete'` 并附带 `watcher` 与可选 `backgroundError`。

各 `mode` 分支（见 [Workspace_Search_and_Indexing_ranking_and_refs.md](workspace-search-and-indexing-ranking-and-refs.md) 了解排序函数细节）：

| 条件 | 检索策略 |
| --- | --- |
| `auto` + `corpus !== 'wiki'` + 合法标识符（`^[A-Za-z_$][\w$]*$`）且长度 ≥ 3 | 尝试 `structureFor`；融合 `searchSymbol`(权重 2)、`searchExact`(权重 1)、可选 `wikiIndex.searchExact`(权重 5)；结构失败且为 `INDEX_NOT_READY` 时以 `degraded` 状态返回 |
| `auto` + 非标识符 | `searchLexical`（CJK 走 bigram 打分）；`both` 时与 `wikiIndex.searchLexical`(权重 5) 融合 |
| `symbol` | `corpus === 'wiki'` 时直接 `index.searchExact`；否则 `structureFor` 后 `index.searchSymbol`；`both` 时与 Wiki `searchExact`(权重 5) 融合 |
| `references` | `corpus === 'wiki'` 时直接 `index.searchExact`；否则 `structureFor` 后 `index.searchReferences`，并在 `coverage.unresolvedCalls` 报告未解析调用数；`both` 时与 Wiki `searchExact`(权重 5) 融合 |
| `exact` | `index.searchExact`；`both` 时与 `wikiIndex.searchExact`(权重 5) 融合 |
| `auto`（其余，即短标识符或 `corpus === 'wiki'`） | 走 `exact` 分支 |
| 其他未知 mode | 抛 `INDEX_NOT_READY: ${mode} 索引尚未就绪` |

### 5.4 `structureFor` 与局部取消（`onAbort`）

`structureFor(index, workspace, exec)` 是结构分析的共享调度器，实现两个关键约束：

1. **不跨 agent 连坐取消**：`index.structurePromise` 发起 `analyze({ workspace, python: configValue('nativeEnginePython'), timeoutMs: Number(configValue('searchIndexWaitMs')) > 0 ? ... : 5000 })` 时不绑定首个调用方的 `signal`，分析完成后 `replaceStructure(analysis)` 并在 `finally` 清空 `structurePromise`；紧接着挂一个空 `.catch(() => {})` 防止无等待者时的未处理拒绝。
2. **调用方独立可取消**：若 `exec.signal` 存在，则注册一次性的局部 `onAbort` 监听器，取消时只 `reject(new Error('ABORTED: 代码索引分析等待已取消'))` 并移除监听；成功或失败都会 `removeEventListener`。进入函数、对账后以及等待前均检查 `exec.signal.aborted`。

结构分析由 `analyzeWorkspace` 拉起 Python 原生引擎（默认 `lib/engine/python/entry.py`，解释器取 `nativeEnginePython` → `DSH_CODEWIKI_PYTHON` → `python`），超时或非零退出统一包装为 `INDEX_NOT_READY`，详见 [FSoft_Engine_Python_Runtime.md](fsoft-engine-python-runtime.md)。

### 5.5 搜索时序图

```mermaid
sequenceDiagram
  participant A as Agent
  participant S as codewiki_search
  participant G as originalGrep
  participant I as WorkspaceIndex
  participant W as WikiIndex
  participant X as analyzeWorkspace
  participant R as rank + cursor + refs

  A->>S: execute({ query, mode, corpus, path, include, limit, cursor })
  S->>S: searchEnabled / EMPTY_QUERY / SEMANTIC_DISABLED / regex: 归一化
  S->>S: resolveWorkspace + hasCompiledWiki + resolveSearchScope
  alt 原生直达（host / regex / directScope / shortExact）
    S->>G: execute({ pattern, path, include })
    G-->>S: canonical.matches + incomplete
    S->>R: scope/可见性过滤 + 去重 + cursorPage
    R-->>S: page.hits + nextCursor + revision
    S->>R: computeRef(workspace, hit)
    R-->>S: hits 带 ref
    S-->>A: JSON（indexStatus=remote-bypass 或 fallback）
  else 本地索引路径
    S->>I: indexFor(workspace, code) → reconcile()
    opt corpus=both
      S->>W: indexFor(workspace, wiki) → reconcile()
    end
    alt INDEX_WAIT_TIMEOUT 且 exact/auto
      S->>G: nativeSearch(status=building)
      G-->>S: 原生结果
      S-->>A: JSON（indexStatus=building）
    else 截断或 scope 未覆盖
      S->>G: nativeSearch(status=fallback)
      G-->>S: 原生结果
      S-->>A: JSON（indexStatus=fallback）
    else 索引可用
      opt 标识符 auto / symbol / references 且未结构就绪
        S->>X: analyzeWorkspace (共享 structurePromise)
        X-->>S: components + calls
        S->>I: replaceStructure(analysis)
        Note over S: exec.signal 的 onAbort 仅取消本调用等待
      end
      S->>I: searchSymbol / searchExact / searchLexical / searchReferences
      S->>W: searchExact / searchLexical（corpus=both）
      S->>R: rrfFuse + graphPersonalization + personalizeHits + cursorPage
      R-->>S: ranked page
      S->>R: presentHits → refForCurrentFile
      R-->>S: 带 ref 的 hits
      S-->>A: JSON（indexStatus=ready 或 degraded）
    end
  end
```

## 6. `codewiki_read` 执行流程

```mermaid
flowchart TD
  A["execute(args, exec)"] --> B{"searchEnabled === false?"}
  B -->|是| E1["SEARCH_DISABLED"]
  B -->|否| C{"存在 originalRead?"}
  C -->|否| E2["READ_UNAVAILABLE"]
  C -->|是| D{"args.ref 存在?"}
  D -->|是| F{"exec.host?"}
  F -->|是| E3["REMOTE_REF_UNSUPPORTED"]
  F -->|否| G["resolveSearchRef(ref, resolveWorkspace(exec))<br/>路径越界 / 哈希校验 / 行窗口"]
  G --> H["originalRead.execute(mapped, exec)"]
  D -->|否| I{"args.file_path 存在?"}
  I -->|否| E4["INVALID_READ_ARGUMENTS"]
  I -->|是| J["映射 file_path / offset / limit"]
  J --> H
  H --> K["recordRead(exec, result.path || mapped.file_path)"]
  K --> L["返回原生 read 结果"]
```

`resolveSearchRef` 在解码后做三层校验：路径必须位于工作区根目录内（否则 `PATH_OUTSIDE_WORKSPACE`）、文件当前内容 SHA-256 必须与 ref 中的 `hash` 一致（否则 `STALE_SEARCH_RESULT`：文件已变化/已移动或删除），并给出 `offset = line`、`limit = endLine - line + 1` 的读取窗口。相关实现见 [Workspace_Search_and_Indexing_ranking_and_refs.md](workspace-search-and-indexing-ranking-and-refs.md)。

## 7. 错误码与降级语义

| 错误码 | 触发条件 | 处理语义 |
| --- | --- | --- |
| `SEARCH_DISABLED` | `configValue('searchEnabled') === false` | 两个工具均直接拒绝 |
| `WORKSPACE_UNAVAILABLE` | `defaultWorkspaceOf` 无法取到会话 `cwd` | 拒绝本地工作区检索 |
| `EMPTY_QUERY` | 归一化后 `query` 为空 | 参数错误 |
| `SEMANTIC_DISABLED` | `mode === 'semantic'` | 语义索引未启用 |
| `READ_UNAVAILABLE` | 未捕获宿主原生 `read` | `codewiki_read` 不可用 |
| `GREP_UNAVAILABLE` | 未捕获宿主原生 `grep` 却触发 `nativeSearch` | 无法回退 |
| `INVALID_READ_ARGUMENTS` | `ref` 与 `file_path` 均缺失 | 参数错误 |
| `REMOTE_REF_UNSUPPORTED` | `exec.host` 下使用本地 `ref` | 远程工作区不支持本机引用 |
| `PATH_OUTSIDE_WORKSPACE` | `path` 或 `ref.path` 越出工作区 | 安全边界拒绝 |
| `INDEX_WAIT_TIMEOUT` | 索引等待超过 `searchIndexWaitMs` | 仅 `code` + `exact`/`auto` 降级原生；其余抛错 |
| `ABORTED` | `exec.signal` 取消等待结构分析 | 仅影响当前调用 |
| `INDEX_NOT_READY` | 远程 `wiki`/`both`；结构分析失败；未知 mode | 显式失败，不伪装成完整结果 |
| `INVALID_SEARCH_CURSOR` | 游标签名与当前查询参数不符或 offset 无效 | 拒绝分页 |
| `STALE_SEARCH_RESULT` | 分页期间 `revision` 变化，或读取时文件哈希/索引哈希不一致 | 要求重新搜索 |
| `INVALID_SEARCH_REF` | ref 解码或版本/路径/行号/hash 格式不合法 | 拒绝读取 |

**降级策略总结**：`exact`/`auto`（以及 `code` 语料）在任何索引不确定场景下都可回退原生 `grep` 并通过 `coverage`、`indexStatus` 显式标注；`symbol`、`references`、`regex`、`semantic` 与远程 `wiki`/`both` 不做静默降级，保证结构化查询的可信度。

## 8. 运行时生命周期与集成

```mermaid
sequenceDiagram
  participant Ctx as cordis ctx
  participant Inst as index.js: installSearchTools
  participant F as createSearchTools
  participant Reg as agent tools registry
  participant Idx as indexes Map

  Ctx->>Inst: apply(ctx, config) 异步调用
  Inst->>Inst: searchEnabled === false 则 return
  Inst->>F: 动态 import tools.js / signals.js<br/>传入 originalRead、originalGrep、indexes、contextSignals、workspaceOf
  Ctx->>Inst: agents.list / agent/created
  Inst->>Reg: register(runtime.search) / register(runtime.read)
  Ctx->>Inst: fs/observed（原生 read 呈现事件）
  Inst->>F: contextSignals.record(agent, cwd, displayPath)
  Note over Idx: 同一 indexes Map 被所有 agent runtime 共享<br/>索引键为 corpus + 规范化 workspace
  Ctx->>Inst: effect disposer（插件卸载）
  Inst->>F: runtime.dispose()（closeIndexes=false，仅停 watcher/等对账）
  Inst->>Idx: index.close() 并 indexes.clear()
```

- `installSearchTools` 先按 `resolveVisible` 从注册表直接读取或 `registry.visible(agent)` 读取原生 `read`/`grep`；缺失则不为该 agent 注册搜索工具。
- `ctx.on('fs/observed', ...)` 只接受非远程、名为 `read` 且 `kind === 'present'` 的事件，用 `target.displayPath` 补记上下文信号，使非 `codewiki_read` 路径的读取也能参与个性化排序。
- 多 agent 共享 `indexes`、`contextSignals` 与 `runtimes`/`registrations` 集合，避免重复建库与重复分析；`dispose()` 与插件 effect 清理函数共同保证 watcher、watcher timer、reconcile 与 SQLite 连接被完整释放。

## 9. 与其他模块的关系

| 关联模块 | 关系说明 |
| --- | --- |
| [Workspace_Search_and_Indexing_index_store.md](workspace-search-and-indexing-index-store.md) | 提供 `WorkspaceIndex`、scope 解析与 `analyzeWorkspace`；本模块负责调度其 `reconcile`/`startWatching`/`replaceStructure` 与查询方法 |
| [Workspace_Search_and_Indexing_ranking_and_refs.md](workspace-search-and-indexing-ranking-and-refs.md) | 提供 `rrfFuse`、`personalizeHits`、`graphPersonalization`、`cursorPage`、`requestedHitCount` 与 `ref` 编解码/哈希；本模块决定何时、以何权重调用 |
| [Workspace_Search_and_Indexing.md](workspace-search-and-indexing.md) | 搜索子系统总览 |
| [Extension_Orchestration_API_and_Worker.md](extension-orchestration-api-and-worker.md) | `index.js` 的 `apply`/`installSearchTools` 负责动态导入、捕获宿主工具、注册与卸载 |
| [Article_and_Wiki_Document_Pipeline.md](article-and-wiki-document-pipeline.md) | `lib/compiled-wiki.js` 判定可见 Wiki 路径，决定 `corpus` 默认值与融合优先策略 |
| [FSoft_Engine_Python_Runtime.md](fsoft-engine-python-runtime.md) | `analyzeWorkspace` 调用 Python 入口生成 `components`/`calls` 供结构与调用图排序使用 |
| [User-Facing_Extension_and_Workspace_Intelligence_Layer.md](user-facing-extension-and-workspace-intelligence-layer.md) | 面向用户扩展与工作区智能层的总体架构 |
