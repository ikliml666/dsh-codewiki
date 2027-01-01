---
title: 工作区智能与分析器校验（Workspace_intelligence_and_analyzer_validation）
type: module
source_files:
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
fsoft_page: Workspace_intelligence_and_analyzer_validation.md
---
# 工作区智能与分析器校验（Workspace_intelligence_and_analyzer_validation）

## 目的

`Workspace_intelligence_and_analyzer_validation` 汇总两条围绕工作区结构智能的能力：一条是面向智能体的在线检索服务，维护新鲜度受控的本地 SQLite/FTS5 索引并结合调用图排序，暴露 `codewiki_search` / `codewiki_read`；另一条是面向维护者的离线 FSoft 图探针与分析器校验工具集，在无需模型或凭证的前提下验收依赖图、调用点、缓存键语义与性能，把图链路故障与模型链路故障分开定位。

## 模块结构

```text
Workspace_intelligence_and_analyzer_validation/
├── Search_indexing_and_ranking/
│   ├── Search_indexing_and_ranking_local_index_and_structure/
│   ├── Search_indexing_and_ranking_refs_and_cursor/
│   ├── Search_indexing_and_ranking_ranking_and_signals/
│   └── Search_indexing_and_ranking_query_tools/
└── Fsoft_Engine_graph_probes_and_analyzer_validation/
```

## 架构概览

图 1：模块分层架构

```mermaid
flowchart TB
  M["工作区智能与分析器校验<br/>Workspace_intelligence_and_analyzer_validation"]

  subgraph ONLINE["在线工作区检索：Search_indexing_and_ranking"]
    T["tools.js<br/>codewiki_search / codewiki_read"]
    S["store.js<br/>WorkspaceIndex SQLite + FTS5 + fs.watch"]
    A["analyzer.js<br/>analyzeWorkspace"]
    PY["search_index.py<br/>components / calls / coverage"]
    R["rank.js / signals.js<br/>RRF 融合与上下文信号"]
    C["refs.js / cursor.js<br/>ref 校验与游标分页"]
    N["DSH 原始 grep / read"]
  end

  subgraph OFFLINE["离线图探针与校验：Fsoft_Engine_graph_probes_and_analyzer_validation"]
    E["tools/fsoft-engine/setup-env.sh<br/>独立 venv 与 tree-sitter grammars"]
    F["source_surface.py<br/>source_exclude_patterns"]
    B["两份源码树<br/>vendor/fsoft-codewiki 与 .probe-fsoft/src"]
    P["tools/fsoft-engine/ 下 8 个 Python 探针"]
    G["DependencyGraphBuilder / handle_analyze_repo / analyze_*_file"]
  end

  M -->|"运行时检索能力"| T
  M -->|"离线验收能力"| P
  T --> S
  T --> A
  A -->|"Python 子进程"| PY
  PY -->|"replaceStructure"| S
  S -->|"命中与 contentHash"| R
  R -->|"排序结果"| C
  T -->|"原生回退"| N
  C -->|"安全回读"| N
  E -->|"提供运行环境"| P
  F -->|"共享排除清单"| P
  B -->|"独立进程对比"| P
  P -->|"调用真实入口"| G
```

在线路径由 `index.js` 的 `searchEnabled`（默认 `true`）控制运行时开关，`searchIndexWaitMs`（默认 `5000`）控制首次结构索引等待预算；语义索引 `semanticEnabled` 预留但默认关闭，显式 `semantic` 模式会报 `SEMANTIC_DISABLED`。离线路径以 `--fsoft-src`（默认 `vendor/fsoft-codewiki`）与 `--baseline-src`（默认 `.probe-fsoft/src`）对比两份源码树，通过独立子进程隔离 `sys.modules`，并共用 `source_exclude_patterns(repo)` 保持与真实入口一致的源码分析面。

图 2：在线检索与离线验收的工作流关系

```mermaid
flowchart LR
  subgraph RUNTIME["在线检索路径"]
    A1["智能体"]
    A2["codewiki_search / tools.js"]
    A3["WorkspaceIndex / store.js"]
    A4["analyzer.js / search_index.py"]
    A5["rank.js / signals.js 与 refs.js / cursor.js"]
    A6["codewiki_read"]
    A1 -->|"查询"| A2
    A2 -->|"索引检索与结构模式"| A3
    A2 -->|"结构分析"| A4
    A4 -->|"replaceStructure"| A3
    A3 -->|"命中"| A5
    A5 -->|"排序、分页与 ref"| A1
    A1 -->|"ref 回读"| A6
  end

  subgraph VALIDATION["离线校验路径"]
    V1["维护者"]
    V2["8 个 Python 探针"]
    V3["baseline 子进程"]
    V4["patched 子进程"]
    V5["JSON 报告与退出码"]
    V1 -->|"运行探针"| V2
    V2 -->|"独立进程"| V3
    V2 -->|"独立进程"| V4
    V3 -->|"JSON 快照"| V2
    V4 -->|"JSON 快照"| V2
    V2 -->|"判据比较"| V5
  end

  SHARED["共享结构分析面<br/>source_surface.py 与 FSoft 分析器"]
  A4 -.->|"在线消费者"| SHARED
  V2 -.->|"离线验收"| SHARED
```

## 核心组件文档

| 组件 | 文档 | 职责 |
| --- | --- | --- |
| `Search_indexing_and_ranking` | [搜索索引与排序](search-indexing-and-ranking.md) | 提供 `codewiki_search` / `codewiki_read`，覆盖本地索引与结构分析、RRF 融合与上下文信号、`ref` 哈希校验与游标分页，并在必要时回退 DSH 原始 `grep` / `read` |
| `Fsoft_Engine_graph_probes_and_analyzer_validation` | [FSoft 引擎图探针与分析器校验](fsoft-engine-graph-probes-and-analyzer-validation.md) | 以 `tools/fsoft-engine/` 下 8 个 Python 脚本完成阶段 1A 端到端验收、组件与调用点等价、14 条缓存键语义回归、6 条变异验证与性能测量 |

## 与其他模块的关系

- `Search_indexing_and_ranking` 依赖 [共享平台与 Wiki 领域基础](shared-platform-and-wiki-domain-foundation.md) 的 `lib\compiled-wiki.js`，以及 [Wiki 生成与质量引擎](wiki-generation-and-quality-engine.md) 的 `lib\engine\process-tree.js` 与 `lib\engine\python\search_index.py`。
- `Fsoft_Engine_graph_probes_and_analyzer_validation` 与在线检索共享结构分析面，`source_exclude_patterns` 的约定见 [源码分析面与独立检索入口](fsoft-engine-python-runtime-source-surface-and-search.md)。
- 工具注册与宿主命令入口见 [扩展命令与任务入口](extension-command-and-job-entrypoints.md)；侧边栏展示见 [Codewiki UI 面板](codewiki-ui-panel.md)。