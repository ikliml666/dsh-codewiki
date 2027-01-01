---
title: 搜索索引与排序（Search_indexing_and_ranking）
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
fsoft_page: Workspace_intelligence_and_analyzer_validation/Search_indexing_and_ranking.md
---
# 搜索索引与排序（Search_indexing_and_ranking）

本模块为 `dsh-codewiki` 提供**运行时工作区检索能力**：在当前工作区上维护一份新鲜度受控的本地 SQLite/FTS5 索引，结合 Python 结构分析器产出的组件与调用图，对外暴露 `codewiki_search` / `codewiki_read` 两个 DSH 工具，使智能体能够以「精确、词法、符号、引用、正则、自动」多种模式检索代码与已编译 Wiki，并通过防过期的引用（`ref`）安全回读。

它与 Wiki 生成链路相互独立：由 `index.js` 的 `searchEnabled`（默认 `true`）控制运行时开关，由 `searchIndexWaitMs`（默认 `5000`）控制首次结构索引等待预算；语义索引 `semanticEnabled` 预留但默认关闭，显式 `semantic` 模式会报 `SEMANTIC_DISABLED`。相关配置默认值见 `index.js`，打包与装载方式见 `package.json` 与 `cordis.patch.yml`（详见 [构建、补丁、清单与环境配置](build-patch-manifest-and-environment-configuration.md)）。

## 架构概览

模块由 7 个源文件构成，按职责可分为四层：

```mermaid
flowchart TB
  subgraph Entry["工具入口与编排（tools.js）"]
    T1["codewiki_search / codewiki_read"]
    T2["createSearchTools"]
    T3["defaultWorkspaceOf"]
  end
  subgraph Store["索引存储与结构分析"]
    S1["WorkspaceIndex<br/>SQLite + FTS5 + fs.watch"]
    S2["analyzeWorkspace<br/>Python 子进程"]
  end
  subgraph Rank["排序、融合与上下文信号"]
    R1["graphPersonalization / personalizeHits / rrfFuse"]
    R2["createContextSignals"]
  end
  subgraph Safety["引用校验与分页"]
    P1["encodeSearchRef / resolveSearchRef / searchRefWindow"]
    P2["cursorPage / requestedHitCount"]
  end

  T1 --> T2
  T2 --> T3
  T2 --> S1
  T2 --> S2
  S2 -->|"replaceStructure"| S1
  T2 --> R1
  T2 --> R2
  T2 --> P1
  T2 --> P2
  R2 -->|"recentPaths / version"| R1
  R2 -->|"revision 组成部分"| P2
  S1 -->|"graphData / search*"| R1
  P1 -->|"ref 携带 contentHash"| T1
  P2 -->|"nextCursor"| T1
  T2 -->|"原生 grep / read 回退"| N["DSH 原始 grep / read 工具"]
```

## 核心数据流

1. **参数归一与路由**：`codewiki_search` 解析 `query`、`mode`（`auto`/`exact`/`regex`/`symbol`/`references`/`semantic`）、`corpus`（`code`/`wiki`/`both`，存在已编译 CodeWiki 时默认 `both`）、`path`、`include`、`limit`、`cursor`。若命中远程主机、正则模式、隐藏目录/单文件范围或短精确查询（`exact` 且长度 < 3），直接走捕获的 DSH 原始 `grep`（`nativeTargets` 支持在 `both` 下同时覆盖代码与 `.codewiki`/`CodeWiki.md`）。
2. **索引就绪与对账**：`indexFor(workspace, corpus)` 按 `corpus + workspace` 缓存 `WorkspaceIndex` 实例并启动 `fs.watch`；给 watcher 5ms 事件投递窗口后调用 `reconcile()`。等待超过 `searchIndexWaitMs` 时，`exact`/`auto` 回退原生 grep 并标记 `indexStatus: 'building'`。
3. **新鲜度守卫**：若存在 `truncated` 文件（超过 `MAX_FILE_BYTES = 16 MiB` 仅索引前 16 MiB），或 `exact`/`auto` 的 `path` 范围未被索引覆盖，则回退原生 grep，避免静默漏命中。
4. **多路检索与融合**：按模式组合 `searchSymbol`、`searchExact`、`searchLexical`/`searchCjkLexical`、`searchReferences`，在 `both` 语料下以 `WIKI_FUSION_WEIGHT = 5` 融合 Wiki 命中（保证首位 Wiki 命中优先于代码），通过 `rrfFuse` 做倒数排名融合。
5. **上下文个性化**：`createContextSignals` 按 agent 记录最近读取路径（最多 20 条，倒序去重）；`graphPersonalization` 以最近路径和精确符号同名组件为种子，在调用图上做 30 轮 PageRank 式传播；`personalizeHits` 叠加 `recent`（×0.2）与 `graph`（×0.15）加成，并将明细写入 `scoreBreakdown.context`。
6. **分页与引用**：`requestedHitCount` 按 `cursor` 计算需要的命中数，`cursorPage` 用 base64url 游标携带查询签名与 `revision`（含上下文版本），签名不匹配抛 `INVALID_SEARCH_CURSOR`，版本不匹配抛 `STALE_SEARCH_RESULT`。`presentHits` 为每条命中计算 `ref`（含 `contentHash`），`codewiki_read` 经 `resolveSearchRef` 校验哈希与工作区边界后委托原始 `read` 工具。

上述各步骤的详细实现分别见 [查询工具与编排](search-indexing-and-ranking-query-tools.md)、[本地索引与结构分析](search-indexing-and-ranking-local-index-and-structure.md)、[排序融合与上下文信号](search-indexing-and-ranking-ranking-and-signals.md) 与 [搜索引用与分页游标](search-indexing-and-ranking-refs-and-cursor.md)。

```mermaid
sequenceDiagram
  participant Agent as 智能体
  participant Tools as codewiki_search (tools.js)
  participant Index as WorkspaceIndex (store.js)
  participant Py as search_index.py (analyzer.js)
  participant Rank as rank.js / signals.js
  participant Refs as refs.js / cursor.js
  participant Native as 原始 grep / read

  Agent->>Tools: 调用 codewiki_search(query, mode, corpus, cursor)
  alt 正则 / 远程 / 隐藏范围 / 短精确查询
    Tools->>Native: 原始 grep.execute
    Native-->>Tools: matches / incomplete
    Tools->>Refs: cursorPage + computeRef
  else 本地索引路径
    Tools->>Index: reconcile() + truncate/scope 检查
    opt 截断或范围未覆盖或等待超时
      Tools->>Native: 回退原始 grep
    end
    opt 结构模式且 structureReady=false
      Tools->>Py: analyzeWorkspace(repo)
      Py-->>Tools: schemaVersion 1 + components + calls + coverage
      Tools->>Index: replaceStructure(analysis)
    end
    Tools->>Index: searchSymbol / searchExact / searchLexical / searchReferences
    Index-->>Tools: 命中列表 + contentHash
    Tools->>Rank: rrfFuse + graphPersonalization + personalizeHits
    Rank-->>Tools: 排序后的命中
    Tools->>Refs: cursorPage + computeRef
  end
  Tools-->>Agent: JSON(hits, nextCursor, indexStatus, coverage, timing)
  Agent->>Tools: codewiki_read(ref)
  Tools->>Refs: resolveSearchRef(ref, workspace)
  Refs-->>Tools: file_path + offset + limit（哈希校验通过）
  Tools->>Native: 原始 read.execute
  Tools->>Rank: recordRead → createContextSignals.record
  Tools-->>Agent: 读取结果
```

## 子模块概览

| 子模块 | 主要文件 | 职责 |
| --- | --- | --- |
| [查询工具与编排](search-indexing-and-ranking-query-tools.md) | `lib\search\tools.js` | `createSearchTools` 装配 `codewiki_search` 与 `codewiki_read`，负责工作区解析、模式路由、原生回退、索引等待与生命周期管理 |
| [本地索引与结构分析](search-indexing-and-ranking-local-index-and-structure.md) | `lib\search\store.js`、`lib\search\analyzer.js` | `WorkspaceIndex` 的 SQLite/FTS5 存储、增量对账、文件监听与四类检索；`analyzeWorkspace` 调用 Python 结构分析器 |
| [排序融合与上下文信号](search-indexing-and-ranking-ranking-and-signals.md) | `lib\search\rank.js`、`lib\search\signals.js` | RRF 融合、调用图个性化、最近读取信号记录 |
| [搜索引用与分页游标](search-indexing-and-ranking-refs-and-cursor.md) | `lib\search\refs.js`、`lib\search\cursor.js` | `ref` 编码/解码/哈希新鲜度校验、工作区边界防护、查询签名游标分页 |

## 与其他模块的关系

- 依赖 [共享平台与 Wiki 领域基础](shared-platform-and-wiki-domain-foundation.md) 的 `lib\compiled-wiki.js`（`hasCompiledWiki`、`isVisibleWikiPath` 判定可见 Wiki 路径）与 [Wiki 生成与质量引擎](wiki-generation-and-quality-engine.md) 的 `lib\engine\process-tree.js`（`terminateProcessTree` 终止超时/取消的 Python 进程树）、`lib\engine\python\search_index.py`（`main` / `analyze` 产出 `schemaVersion: 1` 的 `components`/`calls`/`coverage`），以及 `@vscode/ripgrep` 的 `rgPath` 用于文件枚举。
- 与 [FSoft 引擎图探针与校验器](fsoft-engine-graph-probes-and-analyzer-validation.md) 同属 [工作区智能与分析器校验](workspace-intelligence-and-analyzer-validation.md)：后者通过独立脚本校验图分析与分词器，本模块则是面向智能体的在线检索服务。
- 工具注册与宿主命令入口见 [扩展命令与任务入口](extension-command-and-job-entrypoints.md)；侧边栏展示见 [Codewiki UI 面板](codewiki-ui-panel.md)。

## 错误语义与降级策略

| 错误码 | 触发条件 | 处理方式 |
| --- | --- | --- |
| `SEARCH_DISABLED` | `searchEnabled === false` | 直接拒绝 `codewiki_search` / `codewiki_read` |
| `EMPTY_QUERY` | `query` 为空 | 参数校验失败 |
| `SEMANTIC_DISABLED` | `mode === 'semantic'` | 未启用云端嵌入，显式报错 |
| `INDEX_NOT_READY` | Python 分析超时/退出码非 0/输出无效，或结构查询未就绪 | `exact`/`auto` 可降级原生 grep；结构查询明确报错并在 `coverage.structureError` 留痕 |
| `INDEX_WAIT_TIMEOUT` | 等待索引超过 `searchIndexWaitMs` | `exact`/`auto` 回退原生 grep 并标记 `indexStatus: 'building'` |
| `INVALID_SEARCH_CURSOR` / `STALE_SEARCH_RESULT` | 游标签名或 revision 不匹配、文件变更 | 要求重新搜索 |
| `INVALID_SEARCH_REF` / `PATH_OUTSIDE_WORKSPACE` | `ref` 格式非法或越出工作区 | 拒绝读取 |
| `SOURCE_ENUMERATION_FAILED` | `rg --files` 超时、输出超限或退出码异常 | 索引对账失败，由调用方处理 |
| `ABORTED` | 请求取消（`AbortSignal`） | 终止进程树并取消等待 |
