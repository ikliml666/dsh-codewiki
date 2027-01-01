---
title: 工作区源码分析与搜索基础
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
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_Source_Analysis_and_Search_Foundation.md
---
# 工作区源码分析与搜索基础

`Workspace_Source_Analysis_and_Search_Foundation` 是 `dsh-codewiki` 的工作区源码分析与运行时检索底座，由 `engine_python_analysis_runtime` 与 `workspace_search_index` 两个一级子模块组成。`engine_python_analysis_runtime` 将上游 FSoft（`codewiki`）Python 引擎接入插件作业体系，不实现依赖图构建、聚类、文章写作或增量 diff 算法，而是负责 JSON-lines 协议、UTF-8 与协议流隔离、模型通道熔断、增量断点、源码排除清单与阶段映射。`workspace_search_index` 独立于 Wiki 编译流水线，围绕本地 SQLite/FTS5 索引注册 `codewiki_search` 与 `codewiki_read`，组织工作区代码与已编译 Wiki 语料，并在索引不可靠时显式回退宿主原生 `grep`。

## 总体架构

图 1：总体架构

```mermaid
flowchart TB
  subgraph Host["宿主与上游"]
    H1["Node 侧引擎编排与契约校验"]
    H2["DSH Agent"]
    H3["FSoft codewiki"]
    H4["原生 grep 与 read"]
  end

  subgraph Target["Workspace_Source_Analysis_and_Search_Foundation"]
    subgraph PyRuntime["engine_python_analysis_runtime"]
      P1["entry.py<br/>JSON-lines 入口与协议守卫"]
      P2["channel_breaker.py<br/>模型通道熔断"]
      P3["fsoft_runtime.py 与 tree_coverage.py<br/>增量断点与文件归属补齐"]
      P4["source_surface.py 与 stage_map.py<br/>源码分析面与阶段映射"]
      P5["search_index.py<br/>独立只读结构分析"]
    end

    subgraph Search["workspace_search_index"]
      S1["index.js::installSearchTools<br/>工具安装"]
      S2["tools.js<br/>codewiki_search 与 codewiki_read"]
      S3["store.js<br/>SQLite FTS5 本地索引"]
      S4["analyzer.js<br/>Python 结构分析进程"]
      S5["rank.js cursor.js refs.js signals.js<br/>排序分页与引用"]
    end
  end

  H1 -->|"stdin 一行 JSON 请求"| P1
  P1 -->|"hello progress result JSON 行"| H1
  P1 -->|"monkeypatch 安装"| P2
  P1 -->|"monkeypatch 安装"| P3
  P1 -->|"进度映射与排除规则"| P4
  P1 -->|"generate 与 update"| H3
  P2 -->|"包裹 Model.request 与 call_llm"| H3
  H2 -->|"调用检索与读取工具"| S2
  S1 -->|"注册工具"| S2
  S1 -->|"捕获原始实现"| H4
  S2 -->|"索引查询与回退"| S3
  S2 -->|"按需结构分析"| S4
  S2 -->|"排序分页与引用编解码"| S5
  S4 -->|"spawn --repo 获取单一 JSON"| P5
  P5 -->|"使用排除规则"| P4
  S2 -->|"不可靠索引回退"| H4
```

引擎路径以 `entry.py` 为协议入口，把 stdin 上的一行请求分派为 `doctor` / `generate` / `update` / `cancel`，并把进度与终态以结构化 JSON 行返回 Node 侧；同时通过 monkeypatch 安装 `channel_breaker.py` 与 `fsoft_runtime.py`，在不修改 vendor 源码的前提下完成熔断、冻结计划与断点续跑。检索路径由 `index.js::installSearchTools` 按需安装，`tools.js` 协调本地索引、原生回退与 `analyzer.js`，`search_index.py` 提供独立只读结构分析。

## 运行时检索数据流

图 2：运行时检索数据流

```mermaid
sequenceDiagram
  participant Agent as "DSH Agent"
  participant Tools as "tools.js"
  participant Index as "WorkspaceIndex"
  participant Analyzer as "analyzer.js"
  participant Py as "search_index.py"
  participant Grep as "原生 grep"

  Agent->>Tools: "execute(query, mode, corpus, path, include, limit, cursor)"
  alt "宿主远程、regex、直接命中文件或短 exact"
    Tools->>Grep: "nativeSearch(originalGrep.execute)"
    Grep-->>Tools: "canonical.matches"
  else "本地索引检索"
    Tools->>Index: "indexFor(workspace, code[, wiki]) 与 reconcile()"
    opt "auto 标识符查询且结构未就绪"
      Tools->>Analyzer: "structureFor -> analyzeWorkspace"
      Analyzer->>Py: "spawn --repo"
      Py-->>Analyzer: "schemaVersion=1 的组件与调用图 JSON"
      Analyzer-->>Tools: "components / calls / coverage"
      Tools->>Index: "replaceStructure(analysis)"
    end
    Tools->>Index: "searchSymbol / searchExact / searchLexical / searchReferences"
    Index-->>Tools: "rawHits 与 contentHash"
    Tools->>Tools: "rrfFuse 与 graphPersonalization 与 personalizeHits"
    Tools->>Tools: "cursorPage(ranked, args, mode, query, revision)"
  end
  Tools-->>Agent: "hits / nextCursor / indexStatus / coverage / timing"
```

`codewiki_search` 以新鲜度优先：索引通过 `WorkspaceIndex.reconcile()` 对账，`fs.watch` 标脏后防抖重建；遇到截断文件、范围未覆盖或等待超时即回退原生 `grep`，并暴露 `indexStatus`。`codewiki_read` 通过 `ref` 读取行窗口时复核工作区边界与 SHA-256 全文哈希，文件变化返回 `STALE_SEARCH_RESULT`。

## 模块结构与核心组件文档

- [engine_python_analysis_runtime](engine-python-analysis-runtime.md)：Python 原生分析运行时。
  - [engine_python_analysis_runtime_protocol_entry](engine-python-analysis-runtime-protocol-entry.md)：`entry.py` 协议入口、进程守卫、动作分派与排他锁。
  - [engine_python_analysis_runtime_channel_breaker](engine-python-analysis-runtime-channel-breaker.md)：`channel_breaker.py` 进程级空产出压力熔断。
  - [engine_python_analysis_runtime_incremental_checkpoint](engine-python-analysis-runtime-incremental-checkpoint.md)：`fsoft_runtime.py` 与 `tree_coverage.py` 增量断点、预算扩容与文件归属补齐。
  - [engine_python_analysis_runtime_surface_and_stage_map](engine-python-analysis-runtime-surface-and-stage-map.md)：`source_surface.py`、`stage_map.py` 与 `search_index.py` 的源码分析面、阶段映射和只读检索入口。
- [workspace_search_index](workspace-search-index.md)：工作区源码分析与运行时检索基础。
  - [workspace_search_index_store_and_refs](workspace-search-index-store-and-refs.md)：`WorkspaceIndex` 的 SQLite/FTS5 存储、增量对账与 `refs.js` 引用复核。
  - [workspace_search_index_ranking_and_pagination](workspace-search-index-ranking-and-pagination.md)：调用图个性化、RRF 融合、上下文信号与分页游标。
  - [workspace_search_index_tools_and_analyzer](workspace-search-index-tools-and-analyzer.md)：`codewiki_search` / `codewiki_read` 工具编排、原生 `grep` 回退与 Python 结构分析进程管理。

## 关键契约

| 关注点 | 约束 |
| --- | --- |
| 引擎协议 | `PROTOCOL_VERSION = 1`、`CONTRACT_VERSION = 3`；动作集合为 `doctor`、`generate`、`update`、`cancel`。 |
| 进度口径 | FSoft 五段进度映射为引擎八段契约，引擎内部百分比上限 90%。 |
| 结构分析 | `search_index.py` 输出 `schemaVersion=1` 的组件与调用图 JSON；默认 `timeoutMs` 为 5000ms，超时返回 `INDEX_NOT_READY`。 |
| 新鲜度与引用 | `reconcile()` 使用 `rg --files --null` 枚举与元数据比对，`fs.watch` 300ms 防抖；`refs.js` 复核 SHA-256 全文哈希，文件变化报 `STALE_SEARCH_RESULT`。 |

宿主与作业控制由 [扩展宿主接口与作业控制](extension-host-interface-and-job-control.md) 承担；引擎编排、契约校验与模型桥见 [文档生成与质量流水线](documentation-generation-and-quality-pipeline.md)；进程树终止复用 [Execution_Output_and_Process_Liveness_Support](execution-output-and-process-liveness-support.md)；环境搭建与验证工具见 [构建、部署与验证工具链](build-deployment-and-validation-toolchain.md)。