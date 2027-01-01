---
title: 工作区搜索与索引
type: module
source_files:
  - lib/search/analyzer.js
  - lib/search/cursor.js
  - lib/search/rank.js
  - lib/search/refs.js
  - lib/search/signals.js
  - lib/search/store.js
  - lib/search/tools.js
tags: []
generated_by: fsoft-native
fsoft_page: User-Facing_Extension_and_Workspace_Intelligence_Layer/Workspace_Search_and_Indexing.md
---
# 工作区搜索与索引

## 简介与用途

`Workspace_Search_and_Indexing` 是 `@ikliml666/dsh-codewiki` 插件面向 DSH 宿主的工作区智能检索层。它把「本地源码」与「已编译的 CodeWiki 文档」统一到一组带新鲜度校验的本地索引中，并向 Agent 暴露两个受宿主绑定的工具：

- `codewiki_search`：按 `exact`、`regex`、`symbol`、`references`、`lexical`、`semantic`（已禁用）等模式检索当前工作区，返回带 `ref` 的有界命中列表与分页游标。
- `codewiki_read`：通过 `ref` 或传统 `file_path/offset/limit` 读取文件，并把读取行为记录为上下文信号。

设计目标与关键约束：

1. **新鲜度优先**：精确/结构类查询绝不把过期或截断的索引结果伪装为完整结果；一旦检测到索引等待超时、大文件截断（`MAX_FILE_BYTES = 16 * 1024 * 1024`）、范围未被索引覆盖或文件在返回前已变化，就回退原生 `grep`、降级状态或抛出 `STALE_SEARCH_RESULT` / `INVALID_SEARCH_REF` 等显式错误。
2. **Wiki 优先融合**：当工作区存在已编译 CodeWiki（`hasCompiledWiki`）时，默认语料为 `both`，并通过 `WIKI_FUSION_WEIGHT = 5` 让 Wiki 首位命中优先于代码多路融合命中。
3. **上下文个性化**：结合 Agent 最近读取的文件与 Python 调用图做个性化重排，提升与当前会话相关的结果排名。
4. **安全的引用协议**：每个命中携带 base64url 编码的 `ref`（路径、行窗口、内容 SHA-256），读取时复核文件 hash 与工作区边界，防止越界读取和陈旧行号。
5. **资源可控**：子进程超时与进程树终止、ripgrep 输出/时长上限、索引数据库版本隔离与损坏隔离、watcher 防抖与去重。

运行前提见 [构建、打包与配置](build-packaging-and-configuration.md)：`package.json` 要求 Node `>=24.9.0`（以使用内置 `node:sqlite` 的 `DatabaseSync`）并依赖 `@vscode/ripgrep` 提供文件枚举能力；Python 结构分析器则依赖 [FSoft 引擎 Python 运行时](fsoft-engine-python-runtime.md)。

## 架构总览

```mermaid
flowchart TB
  subgraph Host["DSH 宿主 / 插件入口"]
    Apply["index.js::apply"]
    Install["index.js::installSearchTools"]
    OrigRead["原始 read 工具"]
    OrigGrep["原始 grep 工具"]
    FSObs["fs/observed 事件"]
  end

  subgraph Tools["工具编排层 Workspace_Search_and_Indexing_search_tools"]
    Create["tools.js::createSearchTools"]
    SearchTool["codewiki_search"]
    ReadTool["codewiki_read"]
    Native["nativeSearch / nativeTargets"]
  end

  subgraph Store["索引存储与分析层 Workspace_Search_and_Indexing_index_store"]
    WIndex["store.js::WorkspaceIndex"]
    Walk["walkSources (rg --files) / walkWikiSources"]
    FTS["SQLite: files / files_trigram / files_fts"]
    Graph["SQLite: components / calls"]
    Analyzer["analyzer.js::analyzeWorkspace"]
    Py["lib/engine/python/search_index.py"]
  end

  subgraph Ranking["排序、引用与分页层 Workspace_Search_and_Indexing_ranking_and_refs"]
    Rank["rank.js: graphPersonalization / personalizeHits / rrfFuse"]
    Refs["refs.js: encodeSearchRef / resolveSearchRef"]
    Cursor["cursor.js: cursorPage / requestedHitCount"]
    Signals["signals.js::createContextSignals"]
  end

  Apply --> Install
  Install --> Create
  Install --> FSObs
  Create --> SearchTool
  Create --> ReadTool
  Create --> Native
  SearchTool --> WIndex
  SearchTool --> Native
  SearchTool --> Rank
  SearchTool --> Cursor
  SearchTool --> Signals
  SearchTool --> Refs
  ReadTool --> Refs
  ReadTool --> Signals
  Native --> OrigGrep
  ReadTool --> OrigRead
  WIndex --> Walk
  WIndex --> FTS
  WIndex --> Graph
  SearchTool --> Analyzer
  Analyzer --> Py
  Py -->|JSON: schemaVersion / components / calls| Analyzer
  Analyzer -->|replaceStructure| Graph
```

### 模块在系统中的位置

- 插件入口 `index.js` 在 `apply` 中异步调用 `installSearchTools`：仅当 `searchEnabled !== false` 且宿主支持 `ctx.on` 时安装；它按 agent 粒度注入 `createSearchTools` 生成的 `codewiki_search` 与 `codewiki_read`，并在卸载时统一释放 watcher、索引数据库与工具注册。详见 [扩展编排 API 与 Worker](extension-orchestration-api-and-worker.md)。
- 文档可见性规则来自 `lib/compiled-wiki.js` 的 `hasCompiledWiki` 与 `isVisibleWikiPath`：仅 `CodeWiki.md` 与 `.codewiki/` 下不以 `_` 开头目录中的 `.md` 文件进入 wiki 语料。详见 [文章与 Wiki 文档流水线](article-and-wiki-document-pipeline.md)。
- 子进程清理复用 `lib/engine/process-tree.js::terminateProcessTree`，保证超时或取消时 ripgrep 与 Python 分析器整棵进程树被终止。详见 [原生运行时生命周期与快照状态](native-runtime-lifecycle-and-snapshot-state.md)。
- CodeWiki 编译任务决定 `.codewiki/` 产物的存在与更新，本模块只消费这些产物，不负责生成；编译侧见 [扩展编排与任务控制](extension-orchestration-and-job-control.md)。

## 子模块概览

| 子模块文档 | 覆盖组件 | 职责摘要 |
| --- | --- | --- |
| [Workspace_Search_and_Indexing_index_store.md](workspace-search-and-indexing-index-store.md) | `lib/search/store.js`、`lib/search/analyzer.js` | SQLite/FTS5 索引、文件枚举与 watcher、Python 结构分析 |
| [Workspace_Search_and_Indexing_search_tools.md](workspace-search-and-indexing-search-tools.md) | `lib/search/tools.js` | `codewiki_search` / `codewiki_read` 门面与回退路由 |
| [Workspace_Search_and_Indexing_ranking_and_refs.md](workspace-search-and-indexing-ranking-and-refs.md) | `lib/search/rank.js`、`lib/search/refs.js`、`lib/search/cursor.js`、`lib/search/signals.js` | 个性化重排、RRF 融合、引用校验、游标分页、上下文信号 |

### [索引存储与结构分析](workspace-search-and-indexing-index-store.md)

由 `lib/search/store.js` 与 `lib/search/analyzer.js` 组成。负责工作区规范化、搜索范围解析、文件枚举（`@vscode/ripgrep` 的 `rg --files`）与 wiki 目录遍历、SQLite 索引（`files`、`files_trigram`、`files_fts`、`components`、`calls`）的增量对账与版本化损坏隔离、文件系统 watcher，以及通过 Python `search_index.py` 获取组件/调用图结构并落库。提供 `definition`、`reference`、`exact`、`lexical` / `cjkBigram` 等多种底层检索原语。

### [搜索与读取工具编排](workspace-search-and-indexing-search-tools.md)

由 `lib/search/tools.js` 构成，是模块对外的核心门面。实现 `createSearchTools`、`defaultWorkspaceOf` 与 `onAbort`，管理索引生命周期、原生 grep 回退路径、多语料/多模式查询路由、Wiki 加权融合、结构分析共享与取消隔离、命中 `ref` 回填、原生 `read` 渲染兼容以及 `dispose` 资源回收。

### [排序、引用与分页](workspace-search-and-indexing-ranking-and-refs.md)

由 `lib/search/rank.js`、`lib/search/refs.js`、`lib/search/cursor.js`、`lib/search/signals.js` 组成。实现基于调用图与最近读取路径的个性化 PageRank 式打分、RRF 多结果集融合、base64url `ref` 编解码与文件内容 hash 复核、带查询签名和 revision 校验的游标分页，以及按 agent 维护的 WeakMap 阅读历史信号。

## 核心检索数据流

```mermaid
flowchart TD
  Q["Agent 调用 codewiki_search"] --> Gate{"searchEnabled / query 非空 / 非 semantic"}
  Gate -->|失败| Err["抛出 SEARCH_DISABLED / EMPTY_QUERY / SEMANTIC_DISABLED"]
  Gate --> Ws["解析 workspace 与 corpus (code / wiki / both)"]
  Ws --> Direct{"远程 host / regex / 直接文件或短 exact?"}
  Direct -->|是| Native["nativeSearch 回退宿主 grep"]
  Direct -->|否| Idx["indexFor 等待索引并 reconcile"]
  Idx -->|INDEX_WAIT_TIMEOUT 且 exact/auto| Native
  Idx --> Check{"截断文件 / 范围未覆盖?"}
  Check -->|是| Native
  Check -->|否| Mode{"查询模式"}
  Mode -->|auto + 标识符 >=3 字符| Struct["structureFor 并行获取调用图"]
  Struct --> Fuse["searchSymbol + searchExact + wikiExact -> rrfFuse"]
  Mode -->|auto + 非标识符| Lex["searchLexical / searchCjkLexical (+ wikiLexical)"]
  Mode -->|symbol / references| Sym["searchSymbol / searchReferences (+ wikiExact)"]
  Mode -->|exact| Exact["searchExact (+ wikiExact)"]
  Fuse --> Ranking["graphPersonalization + personalizeHits"]
  Lex --> Ranking
  Sym --> Ranking
  Exact --> Ranking
  Ranking --> Page["cursorPage (signature + revision)"]
  Page --> Refs["presentHits -> computeRef (SHA-256 复核)"]
  Refs --> Out["返回 hits / nextCursor / indexStatus / coverage / timing"]
  Native --> Out
```

返回结构统一为 JSON 字符串，包含 `hits`、`nextCursor`、`indexStatus`（`ready`、`degraded`、`building`、`fallback`、`remote-bypass`）、`coverage`（含 `code`、`watcher`、`backgroundError`、结构覆盖信息或 `native-grep` 的 `incomplete` / `truncated`）与 `timing.totalMs`。

## 引用与读取闭环

```mermaid
sequenceDiagram
  participant A as Agent
  participant S as codewiki_search
  participant R as refs.js
  participant F as 文件系统
  participant RD as codewiki_read
  participant O as 原始 read

  A->>S: execute(query, mode, corpus, path, include, limit, cursor)
  S->>R: computeRef -> hashFileContent + refForCurrentFile
  R->>F: 分块读取并计算 SHA-256
  F-->>R: 文件内容与 digest
  R-->>S: base64url ref(v, path, line, endLine, hash)
  S-->>A: hits[].ref + nextCursor
  A->>RD: execute({ ref })
  RD->>R: resolveSearchRef(ref, workspace)
  R->>F: hashFileContent 复核 fullHash
  F-->>R: 当前 digest
  alt hash 一致且在 workspace 内
    R-->>RD: file_path / offset / limit
    RD->>O: execute(mapped)
    O-->>RD: 读取结果
    RD->>RD: recordRead -> contextSignals.record
    RD-->>A: 文件内容
  else 文件已变化或越界
    R-->>A: STALE_SEARCH_RESULT / PATH_OUTSIDE_WORKSPACE
  end
```

`codewiki_read` 在通过 `ref` 调用时，`output.render` 使用 `searchRefWindow(args.ref)` 回填 `file_path`、`offset`、`limit`，以兼容原生 `read` 渲染器对「Output capped」的判定；`presentCall` / `presentResult` 与 `resolveHost` 均委托给原始 `read` 工具。
