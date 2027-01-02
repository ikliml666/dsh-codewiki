---
title: 工作区检索、质量保障与 Vendored FSoft 平台概览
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
  - lib/engine/python/fsoft_runtime.py
  - lib/engine/python/context_budget.py
  - lib/engine/python/leaf_progress_guard.py
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_Search,_Quality,_and_Vendored_FSoft_Platform.md
---
# 工作区检索、质量保障与 Vendored FSoft 平台概览

`Workspace_Search,_Quality,_and_Vendored_FSoft_Platform` 是 `dsh-codewiki` 中面向“引擎可信、产物可准入、检索可追溯、终态可复盘”的横向支撑模块。它不重复实现 CodeWiki 文章生成流水线，而是围绕默认静态分析后端 FSoft 原生引擎，整合原生运行保障、质量门禁、工作区检索、源码级验证与编译终态记录。

模块主要由两条互补能力构成：`engine_5` 负责上游原生引擎的稳定产出、产物采用门与检索支撑；`fsoft-engine` 负责可信环境构建、vendored 源码的等价性与回归验证、本地搜索读取以及更新记录与分发打包。

## 模块职责

- **原生引擎运行保障与产物采用**：在 `engine_5` 中提供 Python 增量续跑、叶子进度护栏、上下文预算、产物质量门、仓库外站点回读以及 Git 路径与作业持久化能力。
- **可信环境与源码级验证**：在 `fsoft-engine` 中通过冻结依赖构建仓库外 Python venv，预下载 tree-sitter grammar，并以双源码树探针与 vendored 回归用例验证 FSoft 引擎优化的语义等价性和性能特征。
- **工作区检索与引用读取**：提供结构化分析、调用图个性化、RRF 融合排序、游标分页、内容哈希绑定的安全引用，以及 `codewiki_search` 与 `codewiki_read` 工具能力。
- **终态裁决与分发契约**：把 `ChangeSet`、`UpdatePlan` 与逐篇结果收敛为版本化更新记录，判定 `done`、`partial`、`failed`、`cancelled` 及是否可推进编译基线，并通过 `package.json` 明确运行环境、依赖白名单与随包脚本。

## 架构总览

图 1：模块分层与关键依赖

```mermaid
flowchart TB
  subgraph CALLERS["调用方与相邻模块"]
    HOST["宿主作业控制器"]
    AGENT["DSH 代理 / 宿主 UI"]
    PIPE["CodeWiki_Generation_Engine_Pipeline"]
  end

  subgraph CORE["Workspace_Search,_Quality,_and_Vendored_FSoft_Platform"]
    subgraph E5["engine_5"]
      E5E["engine_5_engine<br/>运行保障与产物采用门"]
      E5S["search<br/>分析、排序、分页、引用与上下文信号"]
    end

    subgraph FE["fsoft-engine"]
      ENV["可信环境与源码基线<br/>setup-env.sh / vendor / 上游快照"]
      VERIFY["图探针与 vendored 回归<br/>等价性、性能与元验证"]
      FES["本地搜索与引用读取<br/>SQLite/FTS5 与 codewiki_search/read"]
      REC["更新记录与打包<br/>终态裁决与分发清单"]
    end
  end

  APPLY["applyNativeOutput 落地器"]
  OUT["工作区 .codewiki/ 与站点产物"]

  PIPE -->|"依赖原生引擎与静态依赖图"| ENV
  HOST -->|"启动增量轮与维护作业状态"| E5E
  E5E -->|"GateReport 与可追溯产物"| APPLY
  APPLY -->|"写盘 / 索引 / 元数据更新"| OUT
  ENV -->|"可信 venv 与 vendored 分析后端"| E5E
  VERIFY -->|"语义等价与性能结论"| ENV
  AGENT -->|"搜索与引用读取请求"| FES
  FES -->|"分页命中与安全 ref"| AGENT
  REC -->|"outcome 与 blockers"| AGENT
```

在该架构中，`engine_5_engine` 把原生引擎运行与产物准入拉入同一质量闭环，`search` 提供检索分析、排序、分页、引用与上下文信号支撑；`fsoft-engine` 则通过可信环境、双源码树验证、本地搜索索引与更新记录，为引擎运行和结果复盘提供可复现证据。验证资产与运行期能力共享同一套环境与源码约定，但验证脚本始终以独立子进程切换源码树，避免模块缓存造成空真结论。

## 关键执行链路

图 2：从原生编译到产物落盘与本地检索的关键流程

```mermaid
sequenceDiagram
  participant Host as 宿主作业控制器
  participant RT as fsoft_runtime.py
  participant GD as leaf_progress_guard.py
  participant GT as quality-gate.js
  participant AP as applyNativeOutput 落地器
  participant AG as DSH 代理
  participant FS as 本地搜索与引用读取

  Host->>RT: 启动原生编译或增量轮
  RT->>RT: install_incremental_adapters(resume)
  alt 断点匹配
    RT->>RT: _load_saved_plan 校验 graph_hash / base_commit
    RT->>RT: _restore_base + _apply_done_overlay
  else 首轮或断点不匹配
    RT->>RT: _plan 冻结计划 + _snapshot_base
  end
  RT->>GD: install_runtime(no_progress_limit)
  loop 每片叶子
    GD->>GD: 写命令后检查文件状态签名
    GD-->>RT: 正常完成或 LeafProgressTripped
    RT->>RT: 成功则追加 progress.jsonl，失败则回滚并保留 CallCost
  end
  RT->>GT: 交回 docsDir / metadata / module_tree
  GT->>GT: validateOutput → renderArticle → checkRendered → assessBaseline
  GT-->>AP: GateReport 含 defects / degradations / stale / rendered
  AP->>AP: 写盘 / cw index / cw meta update / 自动提交
  AG->>FS: codewiki_search 或 codewiki_read
  FS->>FS: 查询索引、个性化排序、游标分页、哈希引用校验
  FS-->>AG: 分页命中、安全 ref 与读取窗口
```

## 核心组件文档

| 文档 | 覆盖范围 | 关键能力与组件 |
| --- | --- | --- |
| [engine_5](engine-5.md) | 运行保障、产物采用门与工作区检索支撑的整体说明 | `engine_5_engine`、`search` |
| [engine_5_engine](engine-5-engine.md) | Python 增量续跑与运行护栏、产物采用门、站点与工作区快照、Git 路径与作业持久化 | `fsoft_runtime.py`、`leaf_progress_guard.py`、`context_budget.py`、`source_surface.py`、`search_index.py`、`stage_map.py`、`tree_coverage.py`、`quality-gate.js`、`wiki-links.js`、`workspace-snapshot.js`、`techdocs.js`、`lib/git-paths.js`、`lib/job-logs.js`、`lib/job-store.js` |
| [search](search.md) | 结构分析进程边界、调用图个性化与 RRF 融合、游标分页、内容哈希绑定 ref、按 agent 读取上下文信号 | `analyzer.js`、`rank.js`、`cursor.js`、`refs.js`、`signals.js` |
| [fsoft-engine](fsoft-engine.md) | 可信环境、源码级验证、本地搜索搜索与编译终态记录的平台级说明 | `vendor/fsoft-codewiki`、`.probe-fsoft/src`、`tools/fsoft-engine/setup-env.sh`、`package.json` |
| [fsoft-engine_graph_probes](fsoft-engine-graph-probes.md) | 依赖图组件级与调用点级等价性、扫描增长指数、耗时归因与并行收益测量 | `probe-graph-patch.py`、`probe-graph-callsites.py`、`probe-graph-scan-scaling.py`、`probe-graph-timing.py`、`probe-graph-parallel.py` |
| [fsoft-engine_vendored_regression](fsoft-engine-vendored-regression.md) | 无模型依赖图链路、14 条行为用例回归与 6 条定点变异元验证 | `probe-no-llm-graph.py`、`test-vendored-analyzers.py`、`verify-vendored-analyzers.py` |
| [fsoft-engine_search](fsoft-engine-search.md) | `WorkspaceIndex` 与 `createSearchTools`，提供确定性回退、分页游标、上下文个性化与哈希校验引用 | `WorkspaceIndex`、`createSearchTools`、`codewiki_search`、`codewiki_read` |
| [fsoft-engine_update_record_and_packaging](fsoft-engine-update-record-and-packaging.md) | 终态裁决与记录落盘、分发清单、可复现原生引擎环境构建 | `lib/update-record.js`、`package.json`、`setup-env.sh` |

## 关键边界与约束

- **采用门终态严格**：只有 `defect`、`degradation`、`stale` 三类皆空且入口可写才判定为 `done`；`baselineEligible = (outcome === 'done')`，`baseline-uncommitted` 会阻止推进基线。
- **增量续跑可恢复且可回滚**：检查点位于 `<repo>/.codewiki/temp/dsh-leaf-checkpoint/`，锁文件为 `.codewiki/temp/dsh-leaf-checkpoint.lock`；失败叶子会回滚半成品并保留失败 `CallCost`，不写入 `progress.jsonl`。
- **作业持久化必须原子化**：`jobs.json` 通过临时文件、`fsync` 与 `rename` 写入；损坏状态按不安全处理，不能误判为没有活动任务；取消属于终态。
- **验证结论不能空真**：双源码树对比前会校验关键分析器文件确实不同，否则以环境错误退出；跨源码树比较使用独立解释器，避免 `sys.modules` 缓存导致两侧实际运行同一实现。
- **搜索不伪装完整性**：索引超时、存在截断大文件或查询范围未覆盖时，回退到宿主原生 `grep` 并显式标注覆盖状态；游标、引用或哈希校验失败时升级为对应的索引、游标、引用或路径错误。
- **终态裁决防止静默丢失**：更新记录只有在所有变化已消化、不存在缺页、逐篇失败、未归属变更或质量问题等阻塞时，才允许推进编译基线。