---
title: Native_workspace_analysis,_search,_and_validation_toolchain
type: module
source_files:
  - lib/engine/python/channel_breaker.py
  - lib/engine/python/entry.py
  - lib/engine/python/fsoft_runtime.py
  - lib/engine/python/search_index.py
  - lib/engine/python/source_surface.py
  - lib/engine/python/stage_map.py
  - lib/engine/python/tree_coverage.py
  - lib/search/analyzer.js
  - lib/search/cursor.js
  - lib/search/rank.js
  - lib/search/refs.js
  - lib/search/signals.js
  - lib/search/store.js
  - lib/search/tools.js
  - tools/fsoft-engine/probe-graph-callsites.py
  - tools/fsoft-engine/probe-graph-parallel.py
  - tools/fsoft-engine/probe-graph-patch.py
  - tools/fsoft-engine/probe-graph-scan-scaling.py
  - tools/fsoft-engine/probe-graph-timing.py
  - tools/fsoft-engine/probe-no-llm-graph.py
  - tools/fsoft-engine/test-vendored-analyzers.py
  - tools/fsoft-engine/verify-vendored-analyzers.py
tags: []
generated_by: fsoft-native
fsoft_page: Native_workspace_analysis,_search,_and_validation_toolchain.md
---
## 模块定位

`Native_workspace_analysis,_search,_and_validation_toolchain` 是 `dsh-codewiki` 围绕原生引擎与本地检索形成的工具链集合。它包含三组能力：以 `lib/engine/python` 为核心的 `Python_engine_runtime_and_analyzers`，以 `lib/search` 为核心的 `Workspace_search_indexing_and_ranking`，以及 `tools/fsoft-engine` 中的 `FSoft_engine_graph_probes_and_analyzer_validation_tools`。

其中，`Python_engine_runtime_and_analyzers` 是 `dsh-codewiki` 原生 FSoft 引擎通道的 Python 侧薄运行时，不实现依赖图、聚类、文章写作或增量 diff 算法；这些由仓库内 vendor 的 `codewiki`（`CLIDocumentationGenerator`）完成。它负责把 Node 侧 JSON-lines 协议请求转换为一次 FSoft 调用，守住协议流与凭证边界，翻译进度，并在长任务、模型故障与增量续跑条件下保证结果可交付、可诊断、可恢复。

`Workspace_search_indexing_and_ranking` 向 DSH 宿主提供 `codewiki_search` 与 `codewiki_read`，把源代码与已编译的 `.codewiki` / `CodeWiki.md` 文档纳入新鲜度可校验的本地索引，并结合调用图个性化排序、游标分页与内容哈希引用避免陈旧或截断结果。`FSoft_engine_graph_probes_and_analyzer_validation_tools` 则不参与编译流水线，也不随 npm 包分发，提供无模型的图扫描性能与正确性验收闭环。

## 架构总览

图 1：目标模块与 Node 侧、vendor 引擎之间的协作关系。

```mermaid
flowchart TB
  subgraph NodeSide["Node 侧协作边界"]
    Client["client.js::runEngine<br/>JSON-lines 协议"]
    Bridge["llm-bridge.js::startLlmBridge<br/>OpenAI 兼容模型通道"]
    Install["index.js::installSearchTools<br/>工具装配"]
  end

  subgraph Target["Native_workspace_analysis,_search,_and_validation_toolchain"]
    subgraph Py["Python_engine_runtime_and_analyzers"]
      Entry["entry.py<br/>协议守卫与动作分发"]
      Breaker["channel_breaker.py<br/>空产出熔断"]
      Runtime["fsoft_runtime.py<br/>增量断点与续跑"]
      SearchIdx["search_index.py<br/>只读结构分析"]
    end

    subgraph Search["Workspace_search_indexing_and_ranking"]
      Tools["tools.js<br/>codewiki_search 与 codewiki_read"]
      Store["WorkspaceIndex<br/>SQLite FTS5 与 trigram"]
      Analyzer["analyzer.js<br/>结构分析子进程"]
      Rank["rank.js<br/>RRF 与调用图个性化"]
    end

    subgraph Probe["FSoft_engine_graph_probes_and_analyzer_validation_tools"]
      Timing["probe-graph-timing.py 等探针<br/>耗时、缩放与并行测量"]
      Compare["probe-graph-patch.py 与 probe-graph-callsites.py<br/>等价性验收"]
      Verify["test-vendored-analyzers.py 与 verify-vendored-analyzers.py<br/>行为回归与变异验证"]
    end
  end

  subgraph Vendor["vendor/fsoft-codewiki"]
    Engine["CLIDocumentationGenerator<br/>依赖图与文章生成"]
  end

  Client -->|"stdin 一行 JSON"| Entry
  Entry -->|"doctor / generate / update / cancel"| Engine
  Bridge -->|"/v1/chat/completions"| Breaker
  Entry --> Breaker
  Entry --> Runtime

  Install --> Tools
  Tools --> Store
  Tools --> Rank
  Tools --> Analyzer
  Analyzer -->|"--repo"| SearchIdx
  SearchIdx -->|"components / calls"| Store
  SearchIdx --> Engine

  Timing --> Engine
  Compare --> Engine
  Verify --> Engine
```

## 关键数据流

图 2：引擎调用、模型通道熔断与检索结构分析的主要数据流。

```mermaid
sequenceDiagram
  participant N as Node client.js
  participant E as entry.py
  participant B as channel_breaker.py
  participant L as llm-bridge.js
  participant F as CLIDocumentationGenerator
  participant A as analyzer.js
  participant S as search_index.py
  participant W as WorkspaceIndex

  N->>E: stdin 一行 JSON {requestId, action, ...payload}
  E->>E: 顶层替换 sys.stdout 为 _ProtocolOnly 并钉死 UTF-8
  E->>B: install(payload["emptyStreakLimit"])（先于建 adapter）
  E->>F: 构造 config 并调用 generate()
  F->>B: 模型请求（UsageModel → GuardedModel）
  B->>L: HTTP /v1/chat/completions
  L-->>B: 200（产出或空产出）或 400 empty_response_breaker 或 429
  B-->>F: 正常响应或抛 ChannelBreakerTripped
  F-->>E: start/update/complete_stage 或日志细节探针
  E-->>N: progress {contractVersion:3, stage, percent, writtenCount, detail}
  E-->>N: result {contractVersion:3, outcome, blockers, usage, artifacts, updateOutcome}
  A->>S: --repo 调用独立只读结构分析
  S-->>A: stdout 检索 JSON
  A-->>W: schemaVersion=1 components/calls
```

## 核心组件与文档索引

| 组成 | 核心组件 | 职责 | 文档 |
| --- | --- | --- | --- |
| `Python_engine_runtime_and_analyzers` | `entry.py`、`channel_breaker.py`、`stage_map.py`、`fsoft_runtime.py`、`tree_coverage.py`、`source_surface.py`、`search_index.py` | JSON-lines 协议守卫、五段到八段进度映射、空产出熔断、增量断点与未归属文件补挂、源码排除清单与只读检索分析 | [Python 引擎运行时与分析器](python-engine-runtime-and-analyzers.md) |
| `Workspace_search_indexing_and_ranking` | `codewiki_search`、`codewiki_read`、`WorkspaceIndex`、`analyzeWorkspace`、`rrfFuse`、`graphPersonalization`、`cursorPage`、`encodeSearchRef` | 代码与 Wiki 双语料索引、调用图个性化排序、游标分页和内容哈希引用 | [工作区搜索索引与排序](workspace-search-indexing-and-ranking.md) |
| `FSoft_engine_graph_probes_and_analyzer_validation_tools` | `probe-graph-timing.py`、`probe-graph-scan-scaling.py`、`probe-graph-parallel.py`、`probe-graph-patch.py`、`probe-graph-callsites.py`、`probe-no-llm-graph.py`、`test-vendored-analyzers.py`、`verify-vendored-analyzers.py` | 无模型图性能测量、修复前后等价性比对、行为回归与变异验证 | [FSoft 引擎图探针与分析器验证工具](fsoft-engine-graph-probes-and-analyzer-validation-tools.md) |

细粒度子模块入口：

- `Python_engine_runtime_and_analyzers`：[协议入口与阶段映射](python-engine-runtime-and-analyzers-protocol-entry.md)、[模型通道熔断](python-engine-runtime-and-analyzers-model-channel-breaker.md)、[增量断点与树覆盖](python-engine-runtime-and-analyzers-incremental-checkpoint.md)、[源码分析面与检索入口](python-engine-runtime-and-analyzers-source-surface-and-search.md)
- `Workspace_search_indexing_and_ranking`：[索引存储与结构分析](workspace-search-indexing-and-ranking-index-store.md)、[排序、上下文与分页](workspace-search-indexing-and-ranking-ranking-context-and-pagination.md)、[搜索工具与引用完整性](workspace-search-indexing-and-ranking-search-tools-and-refs.md)

## 设计要点

1. **协议流与凭证边界**：`entry.py` 在导入 `codewiki` 前替换 `sys.stdout` 为 `_ProtocolOnly`，仅 `emit()` 写真实 stdout；模型通道只从 `CODEWIKI_BASE_URL`、`CODEWIKI_API_KEY`、`CODEWIKI_MAIN_MODEL` 等环境变量读取，错误不回显密钥值。
2. **熔断与可恢复执行**：`channel_breaker.py` 与 `llm-bridge.js` 共享 `empty_response_breaker` 与 `emptyStreakLimit` 语义；`fsoft_runtime.py` 负责冻结执行计划、逐叶进度断点与跨任务续跑，结果终态以 `result` 行为准。
3. **检索新鲜度**：`WorkspaceIndex` 在索引超时、文件截断或范围未覆盖时回退到原生 `grep` 并标注 `coverage`；`cursorPage` 与 `refs.js` 通过游标签名、修订号和 SHA-256 `contentHash` 防止陈旧读取，内容变化触发 `STALE_SEARCH_RESULT`。
4. **无模型验证闭环**：探针不调用 LLM，通过两份源码树与 `--self-*` 子进程重入规避 `sys.modules` 假绿，并从 `source_surface.py` 共享 `source_exclude_patterns` 而不导入 `entry.py`。