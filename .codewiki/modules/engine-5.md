---
title: engine_5
type: module
source_files:
  - lib/engine/python/context_budget.py
  - lib/engine/python/fsoft_runtime.py
  - lib/engine/python/leaf_progress_guard.py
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
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md
---
`engine_5` 是 `@ikliml666/dsh-codewiki` 中围绕原生引擎运行保障、产物采用门与工作区检索支撑的模块。它由 `engine_5_engine` 与 `search` 两个子模块组成：前者让上游 FSoft/CodeWiki 原生引擎稳定产出、把产物安全转换成 `.codewiki/` 里的可追溯 Wiki，并在多宿主进程之间可靠记账；后者提供工作区检索的分析、排序、分页、引用与上下文信号支撑。模块不启动 `engine_4` 协议入口，也不直接注册宿主工具。

## 架构总览

图 1：模块分层与依赖

```mermaid
flowchart TB
  subgraph ENG["engine_5_engine：运行保障与产物采用门"]
    direction TB
    PY["Python 运行时保障层<br/>fsoft_runtime.py / leaf_progress_guard.py / context_budget.py"]
    SRC["源码分析与进度契约<br/>source_surface.py / search_index.py / stage_map.py / tree_coverage.py"]
    GATE["采用门与文章加工<br/>quality-gate.js / wiki-links.js"]
    SNAP["工作区与站点回读<br/>workspace-snapshot.js / techdocs.js"]
    PERSIST["Git 路径与作业持久化<br/>lib/git-paths.js / lib/job-logs.js / lib/job-store.js"]
  end

  subgraph SEARCH["search：工作区检索支撑层"]
    direction TB
    AN["analyzer.js<br/>analyzeWorkspace"]
    RK["rank.js<br/>graphPersonalization / personalizeHits / rrfFuse"]
    CU["cursor.js<br/>requestedHitCount / cursorPage"]
    RF["refs.js<br/>encodeSearchRef / resolveSearchRef / searchRefWindow"]
    SG["signals.js<br/>createContextSignals"]
  end

  HOST["宿主作业控制器"] -->|"启动增量轮"| PY
  PY -->|"交回 docsDir"| GATE
  SNAP -->|"写集与站点回读"| GATE
  PERSIST -->|"路径支持"| GATE
  HOST <-->|"作业状态与日志"| PERSIST
  GATE -->|"GateReport"| APPLY["applyNativeOutput 落地器"]
  SRC -->|"进度映射与覆盖补齐"| PY
  AN -->|"独立进程调用"| SRC
  AN -->|"融合输入"| RK
  RK -->|"重排结果"| CU
  CU -->|"生成分页与引用"| RF
  SG -->|"最近读取路径"| RK
  SG -->|"修订号变化"| CU
```

图 2：生成与检索关键流程

```mermaid
sequenceDiagram
  participant Host as 宿主作业控制器
  participant Entry as entry.py 协议入口
  participant Runtime as fsoft_runtime.py
  participant Guard as leaf_progress_guard.py
  participant Gate as quality-gate.js
  participant Apply as applyNativeOutput 落地器
  participant Agent as DSH 代理
  participant Search as search 支撑层

  Host->>Entry: 启动原生编译 / 增量轮
  Entry->>Runtime: install_incremental_adapters(resume)
  Runtime->>Runtime: _load_saved_plan 校验 graph_hash / base_commit
  alt 断点匹配
    Runtime->>Runtime: _restore_base + _apply_done_overlay
  else 首轮或断点不匹配
    Runtime->>Runtime: _plan 冻结计划 + _snapshot_base
  end
  Runtime->>Guard: install_runtime(no_progress_limit)
  loop 每片叶子
    Guard->>Guard: 写命令后检查文件状态签名
    Guard-->>Runtime: LeafProgressTripped 或正常完成
    Runtime->>Runtime: 成功则追加 progress.jsonl
  end
  Runtime->>Gate: 交回 docsDir / metadata / module_tree
  Gate->>Gate: validateOutput → renderArticle → checkRendered → assessBaseline
  Gate-->>Apply: GateReport 含 defects / degradations / stale / rendered
  Apply->>Apply: 写盘 / cw index / cw meta update / 自动提交
  Agent->>Search: codewiki_search 或 codewiki_read
  Search->>Search: analyzeWorkspace / rrfFuse / cursorPage / refForCurrentFile
  Search-->>Agent: 分页命中、安全 ref 与读取窗口
```

## 核心组件文档

| 子模块文档 | 核心范围 | 关键组件 |
| --- | --- | --- |
| [engine_5_engine：运行保障与产物采用门](engine-5-engine.md) | Python 增量续跑与运行护栏、产物采用门、仓库外站点与工作区快照、Git 路径与作业持久化 | `fsoft_runtime.py`、`leaf_progress_guard.py`、`context_budget.py`、`source_surface.py`、`search_index.py`、`stage_map.py`、`tree_coverage.py`、`quality-gate.js`、`wiki-links.js`、`workspace-snapshot.js`、`techdocs.js`、`lib/git-paths.js`、`lib/job-logs.js`、`lib/job-store.js` |
| [search：工作区检索支撑层](search.md) | 结构分析进程边界、调用图个性化与 RRF 融合、游标分页、内容哈希绑定 ref、按 agent 读取上下文信号 | `analyzer.js`、`rank.js`、`cursor.js`、`refs.js`、`signals.js` |

## 关键边界与约束

- 采用门终态：只有 `defect`、`degradation`、`stale` 三类皆空且入口可写才是 `done`，`baselineEligible = (outcome === 'done')`；`baseline-uncommitted` 会阻止推进基线。
- 增量续跑：断点固定于 `<repo>/.codewiki/temp/dsh-leaf-checkpoint/`，锁文件位于 `.codewiki/temp/dsh-leaf-checkpoint.lock`；失败叶子回滚半成品并保留失败 `CallCost`，不写 `progress.jsonl`。
- 作业持久化：`jobs.json` 写入采用临时文件、`fsync` 与 `rename`；损坏时按状态不安全处理，不把损坏当成没有活动任务；取消是终态。日志落在仓库外 `DSH_CODEWIKI_LOG_DIR || os.tmpdir()/dsh-codewiki-logs`。
- 检索一致性：结构分析失败升级 `INDEX_NOT_READY`，游标失效升级 `INVALID_SEARCH_CURSOR` / `STALE_SEARCH_RESULT`，引用解码或哈希复核失败升级 `INVALID_SEARCH_REF` / `STALE_SEARCH_RESULT` / `PATH_OUTSIDE_WORKSPACE`。