---
title: workspace_search_index：工作区源码分析与运行时检索基础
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
fsoft_page: Workspace_Source_Analysis_and_Search_Foundation/workspace_search_index.md
---
# workspace_search_index：工作区源码分析与运行时检索基础

## 模块定位与用途

`workspace_search_index` 是 `dsh-codewiki` 插件的**运行时检索与工作区源码分析底座**，独立于 Wiki 编译流水线运行。它负责把当前会话工作区（以及已编译的 CodeWiki 文章）组织成可快速查询的本地索引，并在宿主 DSH 中注册两个工具：

- `codewiki_search`：按新鲜度校验过的本地 SQLite/FTS5 索引检索代码与 Wiki，支持 `exact`、`regex`、`symbol`、`references`、`auto`、`semantic` 模式；索引不可靠时显式降级到宿主原生 `grep`，绝不把过期或截断的结果当成完整结果返回。
- `codewiki_read`：通过 `codewiki_search` 返回的 `ref` 读取指定行窗口，或直接把 `file_path` / `offset` / `limit` 委托给宿主原生 `read` 工具；同时把读取路径记录为上下文信号。

结构分析所需的 Python 侧实现（供 `analyzer.js` 调用）见 [engine_python_analysis_runtime](engine-python-analysis-runtime.md)，尤其是 [surface_and_stage_map](engine-python-analysis-runtime-surface-and-stage-map.md) 中的 `lib\engine\python\search_index.py::main`；进程树终止能力 `terminateProcessTree` 来自 [Execution_Output_and_Process_Liveness_Support](execution-output-and-process-liveness-support.md)；插件启动与工具注册入口属于 [Extension_Entry_and_Job_Orchestration](extension-entry-and-job-orchestration.md)。

## 架构总览

```mermaid
flowchart TB
  subgraph Host["DSH 宿主与插件入口"]
    H1["index.js::installSearchTools"]
    H2["tools 注册表 / fs/observed / workingDirectory"]
    H3["原生 grep 与 read 工具"]
    H1 --> H2
  end

  subgraph Tools["工具编排层：tools.js"]
    T1["createSearchTools: codewiki_search"]
    T2["createSearchTools: codewiki_read"]
    T3["indexFor / structureFor / nativeSearch"]
  end

  subgraph Index["本地索引层：store.js"]
    S1["WorkspaceIndex: code / wiki 双语料"]
    S2["files + files_fts + files_trigram"]
    S3["components + calls 结构图"]
    S4["fs.watch 增量标脏与 reconcile"]
    S1 --> S2
    S1 --> S3
    S1 --> S4
  end

  subgraph Analysis["结构分析层：analyzer.js + Python"]
    A1["analyzeWorkspace: spawn python"]
    A2["lib/engine/python/search_index.py::main"]
    A3["terminateProcessTree: 超时 / abort 终止"]
    A1 --> A2
    A1 --> A3
  end

  subgraph Assist["排序、分页与引用"]
    R1["rank.js: rrfFuse / graphPersonalization / personalizeHits"]
    R2["cursor.js: cursorPage / requestedHitCount"]
    R3["refs.js: encodeSearchRef / resolveSearchRef / refForCurrentFile"]
    R4["signals.js: createContextSignals"]
  end

  H1 --> T1
  H1 --> T2
  H2 -.捕获原始实现.-> H3
  T1 --> T3
  T2 --> R3
  T3 --> S1
  T3 --> A1
  T3 --> H3
  T3 --> R1
  T3 --> R2
  T3 --> R4
  A1 -->|"JSON: schemaVersion/components/calls"| S3
  R3 --> S2
```

模块由 `index.js::installSearchTools` 按需动态加载（仅在 `searchEnabled !== false` 时安装），按每个会话的 `agent` 注入 `codewiki_search` 与 `codewiki_read`；所有运行时索引共享 `indexes` Map（键为 `corpus + '\0' + workspace`），并在插件 dispose 时统一关闭。

## 核心数据流：一次 `codewiki_search` 调用

```mermaid
sequenceDiagram
  participant Agent as "DSH Agent"
  participant Search as "codewiki_search (tools.js)"
  participant Index as "WorkspaceIndex (store.js)"
  participant Py as "analyzeWorkspace (analyzer.js + search_index.py)"
  participant Grep as "原生 grep"
  participant Ref as "refs.js"

  Agent->>Search: "execute(query, mode, corpus, path, include, limit, cursor)"
  Search->>Search: "defaultWorkspaceOf / resolveSearchScope / hasCompiledWiki"
  alt "host 远程、regex、直接命中文件或短 exact"
    Search->>Grep: "nativeSearch(originalGrep.execute)"
    Grep-->>Search: "canonical.matches"
    Search->>Ref: "computeRef -> hashFileContent + refForCurrentFile"
  else "本地索引检索"
    Search->>Index: "indexFor(workspace, code[, wiki]) -> reconcile()"
    opt "auto + 标识符查询 + 结构未就绪"
      Search->>Py: "structureFor -> analyzeWorkspace"
      Py-->>Search: "components / calls / coverage"
      Search->>Index: "replaceStructure(analysis)"
    end
    Search->>Index: "searchSymbol / searchExact / searchLexical / searchReferences"
    Index-->>Search: "rawHits + contentHash"
    Search->>Search: "rrfFuse + graphPersonalization + personalizeHits"
    Search->>Search: "cursorPage(ranked, args, mode, query, revision)"
    Search->>Ref: "presentHits -> encodeSearchRef"
  end
  Search-->>Agent: "JSON: hits / nextCursor / indexStatus / coverage / timing"
```

### 关键设计约束

| 关注点 | 实现策略 |
| --- | --- |
| 新鲜度优先 | `WorkspaceIndex.reconcile()` 使用 `rg --files --null` 枚举、`size/mtimeMs/ctimeMs` 比对与 `BEGIN IMMEDIATE` 事务增量重建；`fs.watch` 标脏并在 300ms 防抖后对账；`revision` 参与分页游标校验。 |
| 有界与不静默漏命中 | 单文件索引上限 `MAX_FILE_BYTES = 16MiB`（超出只索引前 16MiB 并标记 `truncated`）；`exact`/`auto` 遇到截断文件、范围未覆盖或等待超时即回退原生 `grep`，并设置 `indexStatus` 为 `fallback` / `building`。 |
| 语料融合 | 仓库存在已编译 Wiki（`hasCompiledWiki`）时 `corpus` 默认 `both`，Wiki 命中通过 `WIKI_FUSION_WEIGHT = 5` 在 RRF 融合中获得首位优先；显式 `corpus: "code"` 只搜源码。 |
| 引用可信性 | `refs.js` 把 `path/line/endLine/hash` 编码成 base64url `ref`，`codewiki_read` 解析时复核工作区边界与 SHA-256 全文哈希，文件变化即报 `STALE_SEARCH_RESULT`。 |
| 取消与超时 | `analyzer.js` 对 Python 分析器设置 `timeoutMs`（默认 5000ms）与 `AbortSignal`，通过 `terminateProcessTree(pid, { graceMs: 500 })` 终止整棵进程树；`structureFor` 不把单个调用方的 signal 绑到共享分析 Promise 上，避免跨 agent 连坐取消。 |

### 主要错误语义

`INDEX_NOT_READY`（分析器启动/退出/协议异常或用错索引模式）、`INDEX_WAIT_TIMEOUT`、`STALE_SEARCH_RESULT`、`INVALID_SEARCH_CURSOR` / `INVALID_SEARCH_REF`、`PATH_OUTSIDE_WORKSPACE`、`SEARCH_DISABLED`、`SEMANTIC_DISABLED`、`GREP_UNAVAILABLE`、`READ_UNAVAILABLE`、`REMOTE_REF_UNSUPPORTED`、`WORKSPACE_UNAVAILABLE`、`SOURCE_ENUMERATION_FAILED`、`ABORTED`。这些错误码以显式文案暴露给调用方，是「绝不静默返回不完整结果」契约的一部分。

## 子模块文档

三个子模块按「工具编排 → 排序分页 → 存储引用」分层协作：

```mermaid
flowchart LR
  A["workspace_search_index_tools_and_analyzer<br/>tools.js + analyzer.js"] --> B["workspace_search_index_ranking_and_pagination<br/>rank.js + cursor.js + signals.js"]
  A --> C["workspace_search_index_store_and_refs<br/>store.js + refs.js"]
  B -->|"revision 与 recentPaths 参与游标签名"| C
  C -->|"hits / contentHash / graphData"| A
```

- [workspace_search_index_store_and_refs](workspace-search-index-store-and-refs.md)：`WorkspaceIndex` 的 SQLite/FTS5 存储、增量对账、文件监听与 `refs.js` 的引用编解码、哈希复核。
- [workspace_search_index_ranking_and_pagination](workspace-search-index-ranking-and-pagination.md)：调用图个性化、RRF 融合、上下文信号与分页游标。
- [workspace_search_index_tools_and_analyzer](workspace-search-index-tools-and-analyzer.md)：`codewiki_search` / `codewiki_read` 工具编排、原生 grep 回退路径与 Python 结构分析进程管理。

## 与系统其它部分的关系

- **宿主集成与配置**：`index.js::Config` 中 `searchEnabled`、`semanticEnabled`、`searchIndexWaitMs`、`nativeEnginePython` 控制检索行为；`index.js::installSearchTools` 捕获宿主 `read`/`grep` 并监听 `fs/observed` 记录最近读取；配置与安装方式见 [cordis.patch.yml](../cordis.patch.yml) 与 [package.json](../package.json)（Node `>=24.9.0`，依赖 `@vscode/ripgrep` 提供 `rgPath`）。Python 环境准备见 [setup-env.sh](../tools/fsoft-engine/setup-env.sh)。
- **Wiki 产物边界**：`isVisibleWikiPath` / `hasCompiledWiki` 来自 [compiled-wiki 模块](extension-entry-and-job-orchestration.md) 所依赖的 `lib\compiled-wiki.js`，决定哪些 `.codewiki/` 文章进入 wiki 语料并被视为「已编译」。
- **Python 分析入口**：`analyzer.js` 调用 `lib\engine\python\search_index.py`，其结构与调用图分析详见 [engine_python_analysis_runtime_surface_and_stage_map](engine-python-analysis-runtime-surface-and-stage-map.md)。
- **进程树终止**：复用引擎基础层 `lib\engine\process-tree.js::terminateProcessTree`，说明见 [Execution_Output_and_Process_Liveness_Support](execution-output-and-process-liveness-support.md)。
- **提示注入**：`index.js::installUpdateReminder` 在存在编译 Wiki 时向系统提示注入「CodeWiki 优先」指引，要求模型先使用 `codewiki_search` / `codewiki_read`，与运行时检索策略保持一致。
