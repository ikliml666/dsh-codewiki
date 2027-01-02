---
title: fsoft-engine 模块概览
type: module
source_files:
  - lib/search/store.js
  - lib/search/tools.js
  - lib/update-record.js
  - package.json
  - tools/fsoft-engine/setup-env.sh
  - tools/fsoft-engine/fixtures/中文 空格 fixture/scripts/run.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/core/engine.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/handler.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/task.ts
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
fsoft_page: Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine.md
---
# fsoft-engine 模块概览

`fsoft-engine` 隶属于 `Workspace_Search,_Quality,_and_Vendored_FSoft_Platform`，围绕 vendored FSoft 原生引擎 `vendor/fsoft-codewiki` 与上游快照 `.probe-fsoft/src`，把工作区检索与引用读取、编译终态记录与原生引擎环境构建、离线行为回归、依赖图性能与正确性探针组织为一组可复盘、可验证、可分发的模块。

其目标是：让运行期检索结果新鲜可校验、让编译结果与基线推进诚实可追踪、让原生引擎依赖环境可复现；其中离线回归与图探针不调用模型、不需要 API Key，用于守护优化后的分析器语义等价与性能收益。

## 架构总览

图 1：模块架构与主要依赖

```mermaid
flowchart TB
  subgraph FE["fsoft-engine 模块"]
    SEARCH["fsoft-engine_search<br/>本地索引与引用读取"]
    RECORD["fsoft-engine_update_record_and_packaging<br/>更新记录、终态裁决与打包环境"]
    REG["fsoft-engine_vendored_regression<br/>离线行为回归与变异验证"]
    PROBES["fsoft-engine_graph_probes<br/>图等价性与性能探针"]
  end

  subgraph HOST["宿主与运行期"]
    HOSTCORE["index.js / client.js / cordis.patch.yml<br/>宿主集成与面板"]
    PIPELINE["CodeWiki_Generation_Engine_Pipeline<br/>编译管线"]
    VENDOR["vendor/fsoft-codewiki<br/>含性能修复"]
    BASE[".probe-fsoft/src<br/>上游快照"]
    LOCK["locked-requirements.txt / constraints.txt<br/>冻结依赖清单"]
  end

  HOSTCORE -->|"安装与调度"| RECORD
  HOSTCORE -->|"注册工具"| SEARCH
  PIPELINE -->|"消费终态裁决"| RECORD
  RECORD -->|"提供可信环境"| REG
  RECORD -->|"提供可信环境"| PROBES
  LOCK -.->|"冻结快照"| RECORD
  SEARCH -->|"结构分析"| VENDOR
  REG -->|"子进程行为回归"| VENDOR
  REG -->|"参照比对"| BASE
  PROBES -->|"组件与调用点级验收"| VENDOR
  PROBES -->|"基线比对"| BASE
  REG -.->|"最小用例与路径门禁"| SEARCH
  PROBES -.->|"图等价性与性能证据"| SEARCH
```

## 核心流程

图 2：环境准备、离线验证与运行期协作

```mermaid
sequenceDiagram
  participant U as "维护者或 CI"
  participant SETUP as "setup-env.sh 环境构建"
  participant VENDOR as "vendor/fsoft-codewiki 含修复源码"
  participant BASE as ".probe-fsoft/src 上游快照"
  participant REG as "fsoft-engine_vendored_regression 回归套件"
  participant PROBES as "fsoft-engine_graph_probes 图探针"
  participant SEARCH as "fsoft-engine_search 检索层"
  participant RECORD as "fsoft-engine_update_record_and_packaging 记录与环境"

  U->>SETUP: "构建仓库外 venv 并预下载 grammar"
  SETUP->>VENDOR: "editable 安装含修复源码"
  SETUP->>BASE: "可选安装上游快照"
  U->>REG: "运行 probe-no-llm-graph.py 与 test-vendored-analyzers.py"
  REG->>VENDOR: "子进程导入分析器并比对 14 条用例"
  REG->>BASE: "子进程导入参照分析器"
  REG-->>U: "输出 JSON 与退出码"
  U->>PROBES: "运行 probe-graph-patch.py 等探针"
  PROBES->>VENDOR: "构建依赖图并采集耗时"
  PROBES->>BASE: "构建基线图并比对 relationships"
  PROBES-->>U: "输出等价性、k 指数、耗时归因与并行结果"
  RECORD-->>SEARCH: "通过 package.json 与 cordis.patch.yml 分发并启用"
  SEARCH->>VENDOR: "analyzeWorkspace 生成 components 与 calls"
```

## 核心组件文档

| 子模块 | 职责摘要 | 文档 |
| --- | --- | --- |
| `fsoft-engine_graph_probes` | `tools/fsoft-engine/` 下的离线图探针集合，覆盖 `DependencyGraphBuilder.build_dependency_graph` 的组件级 C1–C5 验收、relationship 级逐条比对、14 种语言增长指数 k、真实仓库耗时归因与串行/线程/进程并行实测。 | [fsoft-engine_graph_probes](fsoft-engine-graph-probes.md) |
| `fsoft-engine_search` | 由 `lib/search/store.js::WorkspaceIndex` 与 `lib/search/tools.js::createSearchTools` 构成的工作区检索与读取层，注册 `codewiki_search` 与 `codewiki_read`，提供 SQLite/FTS5 索引、个性化排序、分页游标、SHA-256 `ref` 校验与原生 grep 回退。 | [fsoft-engine_search](fsoft-engine-search.md) |
| `fsoft-engine_update_record_and_packaging` | 汇聚 `lib/update-record.js` 的更新记录与 `done` / `partial` / `failed` / `cancelled` 终态裁决、`package.json` 的分发清单，以及 `tools/fsoft-engine/setup-env.sh` 的仓库外 venv 构建与冻结依赖安装。 | [fsoft-engine_update_record_and_packaging](fsoft-engine-update-record-and-packaging.md) |
| `fsoft-engine_vendored_regression` | Vendored FSoft 的离线回归验证套件，包含 `probe-no-llm-graph.py` 的 R1–R5 无模型验收、`test-vendored-analyzers.py` 的 14 条最小用例行为回归，以及 `verify-vendored-analyzers.py` 的 6 条定点变异元验证。 | [fsoft-engine_vendored_regression](fsoft-engine-vendored-regression.md) |