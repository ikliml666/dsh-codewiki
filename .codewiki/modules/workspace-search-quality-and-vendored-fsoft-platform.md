---
title: Workspace_Search,_Quality,_and_Vendored_FSoft_Platform 模块概览
type: module
source_files:
  - lib/engine/python/search_index.py
  - lib/engine/python/source_surface.py
  - lib/engine/python/stage_map.py
  - lib/engine/python/tree_coverage.py
  - lib/engine/quality-gate.js
  - lib/engine/techdocs.js
  - lib/engine/wiki-links.js
  - lib/engine/workspace-snapshot.js
  - lib/git-paths.js
  - lib/job-logs.js
  - lib/job-store.js
  - lib/search/analyzer.js
  - lib/search/cursor.js
  - lib/search/rank.js
  - lib/search/refs.js
  - lib/search/signals.js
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
  - lib/engine/python/context_budget.py
  - lib/engine/python/fsoft_runtime.py
  - lib/engine/python/leaf_progress_guard.py
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_Search,_Quality,_and_Vendored_FSoft_Platform.md
---
# Workspace_Search,_Quality,_and_Vendored_FSoft_Platform 模块概览

`Workspace_Search,_Quality,_and_Vendored_FSoft_Platform` 聚合两条相互衔接的能力线：`engine_5` 负责工作区检索、Python 运行时适配、原生产物采用门与作业持久化；`fsoft-engine` 围绕 `vendor/fsoft-codewiki` 与 `.probe-fsoft/src`，组织 vendored FSoft 的本地索引与引用读取、终态记录与环境构建、离线回归和图探针。模块共同支撑原生 FSoft 引擎通道，使检索结果可校验、产物采用可裁决、依赖环境与基线推进可复盘。

## 目录结构

```text
Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/
├─ engine_5/
│  ├─ engine_5_engine
│  └─ search
└─ fsoft-engine/
   ├─ fsoft-engine_graph_probes
   ├─ fsoft-engine_search
   ├─ fsoft-engine_update_record_and_packaging
   └─ fsoft-engine_vendored_regression
```

## 架构总览

图 1：模块结构与主要协作关系

```mermaid
flowchart TB
  subgraph MODULE["Workspace_Search,_Quality,_and_Vendored_FSoft_Platform"]
    subgraph E5["engine_5"]
      E5PY["Python 运行时适配层<br/>full_parallel_runtime.py 与 stage_map.py"]
      E5GATE["原生产物采用门<br/>quality-gate.js 与 workspace-snapshot.js"]
      E5STATE["作业持久化底座<br/>job-store.js 与 job-logs.js"]
      E5SEARCH["工作区检索引擎<br/>analyzer.js 与 rank.js"]
    end

    subgraph FS["fsoft-engine"]
      FSSEARCH["本地检索与引用读取<br/>fsoft-engine_search"]
      FSRECORD["终态记录与环境构建<br/>fsoft-engine_update_record_and_packaging"]
      FSREG["离线回归与变异验证<br/>fsoft-engine_vendored_regression"]
      FSPROBE["图等价性与性能探针<br/>fsoft-engine_graph_probes"]
    end
  end

  HOST["宿主与面板<br/>index.js 与 client.js"] -->|"调度与注册工具"| E5GATE
  HOST -->|"安装与调度"| FSRECORD
  E5PY -->|"检索分析入口与进度映射"| E5SEARCH
  E5SEARCH -->|"结构分析"| FSSEARCH
  E5GATE -->|"采用门与快照"| E5STATE
  E5STATE -->|"tickNative 与日志"| E5GATE
  E5SEARCH -->|"consumedInputCommit 与 verify"| E5GATE
  FSRECORD -->|"分发与启用"| FSSEARCH
  FSRECORD -->|"可信环境"| FSREG
  FSRECORD -->|"可信环境"| FSPROBE
  FSREG -->|"最小用例与路径门禁"| FSSEARCH
  FSPROBE -->|"图等价性与性能证据"| FSSEARCH
```

`engine_5` 在引擎交回 docs 树之后、写入 `.codewiki/` 与 `CodeWiki.md` 之前，由 `quality-gate.js` 合成「产物自洽、目标格式契约、基线可推进性」的机读裁决。`fsoft-engine` 则以 `WorkspaceIndex` 与 `createSearchTools` 提供 `codewiki_search`、`codewiki_read`，覆盖 SQLite FTS5、图个性化、分页游标、SHA-256 `ref` 校验与原生 grep 回退。

## 主流程

图 2：原生产物采用与主流程

```mermaid
sequenceDiagram
  participant H as createJobService
  participant S as workspace-snapshot.js
  participant P as Python 引擎与适配层
  participant T as techdocs.js
  participant G as quality-gate.js
  participant A as apply-plan.js

  H->>S: createWorkspaceSnapshot(repoRoot, changeSet)
  S-->>H: 临时 commit sha，不挂 ref
  H->>P: 启动 entry.py，docsDir 在仓库外
  P->>P: source_surface 排除，full_parallel_runtime 并行，history_compaction 压缩
  P->>P: stage_map 映射进度，tree_coverage 补齐归属
  P-->>H: EngineResult 与 docsDir 与 metadata
  H->>T: captureSite(siteDir)
  T-->>H: .codewiki/_techdocs 写集项
  H->>G: gateNativeOutput(docsDir, repoRoot, consumedInputCommit)
  G->>G: validateOutput，renderArticle，inspectArticle，assessBaseline
  G-->>H: GateReport，包含 outcome，blockers，rendered，baselineEligible
  H->>A: applyNativeOutput(report, extraFiles)
```

## 关键设计边界

- 采用门将 `defect`、`degradation`、`stale` 三类分开，只有三类皆空才是 `done` 且可推进基线；基线真实性只读 `git show HEAD:.codewiki/_meta.yaml`。
- `jobs.json` 使用原子写与损坏隔离标记；`corrupt` 或 `unreadable` 时拒绝继续执行，绝不视为空现场。
- `setup-env.sh` 在插件仓库之外建立 venv，以 `locked-requirements.txt` 和 `--no-deps` 精确复制已验证依赖组合，并预下载动态 grammar；`fsoft-engine_vendored_regression` 与 `fsoft-engine_graph_probes` 不调用模型、不需要 API Key。

## 核心组件文档

| 文档 | 覆盖内容 |
| --- | --- |
| [engine_5 文档](engine-5.md) | `lib/engine/python/` 适配层、`quality-gate.js` 采用门、`wiki-links.js`、`workspace-snapshot.js`、`techdocs.js`、`job-store.js`、`job-logs.js`、`analyzer.js`、`rank.js`、`cursor.js`、`refs.js`、`signals.js` |
| [fsoft-engine 文档](fsoft-engine.md) | `fsoft-engine_graph_probes`、`fsoft-engine_search`、`fsoft-engine_update_record_and_packaging`、`fsoft-engine_vendored_regression` |