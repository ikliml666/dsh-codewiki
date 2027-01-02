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
  - lib/engine/python/fsoft_runtime.py
  - lib/engine/python/context_budget.py
  - lib/engine/python/leaf_progress_guard.py
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_Search,_Quality,_and_Vendored_FSoft_Platform.md
---
# Workspace_Search,_Quality,_and_Vendored_FSoft_Platform 模块概览

## 模块用途

`Workspace_Search,_Quality,_and_Vendored_FSoft_Platform` 汇总工作区检索、产物质量裁决与内置 FSoft 平台支撑能力，由 `engine_5` 与 `fsoft-engine` 两大子模块组成。`engine_5` 负责原生引擎运行保障、产物采用门与工作区检索支撑：一方面通过 Python 增量续跑、运行护栏、Git 路径与作业持久化让上游 FSoft/CodeWiki 原生引擎稳定产出，并把产物安全转换成 `.codewiki/` 中的可追溯 Wiki；另一方面提供分析、排序、分页、引用与上下文信号支撑。`fsoft-engine` 围绕 `vendor/fsoft-codewiki` 与 `.probe-fsoft/src` 的语义等价和性能收益，提供可信环境构建与打包、离线回归、依赖图探针以及运行期 `codewiki_search` / `codewiki_read`。

## 架构总览

图 1：模块分层与依赖

```mermaid
flowchart TB
  subgraph TARGET["Workspace_Search,_Quality,_and_Vendored_FSoft_Platform"]
    direction TB
    subgraph E5["engine_5：原生运行保障与工作区检索支撑"]
      direction TB
      subgraph E5E["engine_5_engine：运行保障与产物采用门"]
        direction TB
        PY["Python 运行时保障层<br/>fsoft_runtime.py / leaf_progress_guard.py / context_budget.py"]
        SRC["源码分析与进度契约<br/>source_surface.py / search_index.py / stage_map.py / tree_coverage.py"]
        GATE["采用门与文章加工<br/>quality-gate.js / wiki-links.js"]
        SNAP["工作区与站点回读<br/>workspace-snapshot.js / techdocs.js"]
        PERSIST["Git 路径与作业持久化<br/>lib/git-paths.js / lib/job-logs.js / lib/job-store.js"]
      end
      subgraph S5["search：工作区检索支撑层"]
        direction TB
        AN["analyzer.js<br/>analyzeWorkspace"]
        RK["rank.js<br/>graphPersonalization / personalizeHits / rrfFuse"]
        CU["cursor.js<br/>requestedHitCount / cursorPage"]
        RF["refs.js<br/>encodeSearchRef / resolveSearchRef / searchRefWindow"]
        SG["signals.js<br/>createContextSignals"]
      end
    end

    subgraph FSOFT["fsoft-engine：内置 FSoft 平台"]
      direction TB
      ENV["环境与分发<br/>setup-env.sh / locked-requirements.txt / constraints.txt / package.json / lib/update-record.js"]
      VERIFY["离线验证与性能探针<br/>fsoft-engine_vendored_regression / fsoft-engine_graph_probes"]
      RUNTIME["运行期检索与引用读取<br/>fsoft-engine_search / WorkspaceIndex / index.sqlite"]
      TREES["两份源码树<br/>vendor/fsoft-codewiki / .probe-fsoft/src"]
    end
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

  ENV -->|"冻结快照与可信 venv"| VERIFY
  VERIFY -->|"语义等价与性能探针"| TREES
  RUNTIME -->|"消费结构分析产物"| TREES
  RUNTIME -->|"注册工具"| TOOLS["codewiki_search / codewiki_read"]
  AGENT["DSH 代理"] -->|"检索与读取"| TOOLS
```

图 2：生成、采用与检索关键流程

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

  Host->>Entry: 启动原生编译或增量轮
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

模块入口文档为 [engine_5 文档](engine-5.md) 与 [fsoft-engine 文档](fsoft-engine.md)。

| 文档 | 核心范围 | 关键实现 |
| --- | --- | --- |
| [engine_5_engine：运行保障与产物采用门](engine-5-engine.md) | Python 增量续跑与运行护栏、产物采用门、仓库外站点与工作区快照、Git 路径与作业持久化 | `fsoft_runtime.py`、`leaf_progress_guard.py`、`context_budget.py`、`source_surface.py`、`search_index.py`、`stage_map.py`、`tree_coverage.py`、`quality-gate.js`、`wiki-links.js`、`workspace-snapshot.js`、`techdocs.js`、`lib/git-paths.js`、`lib/job-logs.js`、`lib/job-store.js` |
| [search：工作区检索支撑层](search.md) | 结构分析进程边界、调用图个性化与 RRF 融合、游标分页、内容哈希绑定 ref、按 agent 读取上下文信号 | `analyzer.js`、`rank.js`、`cursor.js`、`refs.js`、`signals.js` |
| [图性能与正确性探针套件](fsoft-engine-graph-probes.md) | 以 `vendor/fsoft-codewiki` 与 `.probe-fsoft/src` 两份源码树为核心，检查组件级和调用点级等价性，并测量扫描复杂度、真实仓库耗时与并行收益 | `probe-graph-patch.py`、`probe-graph-callsites.py`、`probe-graph-scan-scaling.py`、`probe-graph-timing.py`、`probe-graph-parallel.py` |
| [本地工作区搜索与引用读取子系统](fsoft-engine-search.md) | 注册 `codewiki_search` 与 `codewiki_read`，维护 `WorkspaceIndex` 与 `index.sqlite`，提供个性化排序、有界分页、哈希 `ref` 校验和原生 `grep` 回退 | `lib/search/store.js`、`lib/search/tools.js`、`lib/search/refs.js`、`lib/search/rank.js`、`lib/search/cursor.js` |
| [更新记录、终态裁决与原生引擎打包环境](fsoft-engine-update-record-and-packaging.md) | 产出版本化更新记录，判定 `done` / `partial` / `failed` / `cancelled` 与 `canAdvanceBaseline`，声明 npm 发布清单并构建可信 venv | `lib/update-record.js`、`package.json`、`tools/fsoft-engine/setup-env.sh` |
| [内置 FSoft 回归验证套件](fsoft-engine-vendored-regression.md) | 无模型验收依赖图链路，以上游快照为参照验证 14 条最小用例，并用 6 条定点变异确认断言有效 | `probe-no-llm-graph.py`、`test-vendored-analyzers.py`、`verify-vendored-analyzers.py`、`fixtures/中文 空格 fixture` |

## 关键边界与不变量

- 采用门终态：只有 `defect`、`degradation`、`stale` 三类皆空且入口可写才是 `done`；`baselineEligible = (outcome === 'done')`，`baseline-uncommitted` 会阻止推进基线。
- 增量续跑与持久化：断点固定于 `<repo>/.codewiki/temp/dsh-leaf-checkpoint/`，锁文件位于 `.codewiki/temp/dsh-leaf-checkpoint.lock`；`jobs.json` 采用临时文件、`fsync` 与 `rename` 写入，损坏时按状态不安全处理，取消是终态；日志落在 `DSH_CODEWIKI_LOG_DIR || os.tmpdir()/dsh-codewiki-logs`。
- 检索一致性：结构分析失败升级 `INDEX_NOT_READY`，游标失效升级 `INVALID_SEARCH_CURSOR` / `STALE_SEARCH_RESULT`，引用解码或哈希复核失败升级 `INVALID_SEARCH_REF` / `STALE_SEARCH_RESULT` / `PATH_OUTSIDE_WORKSPACE`。
- 离线验证与读取安全：离线验证与探针不调用模型，结果以 JSON 输出到 `stdout` 并通过退出码表达；`codewiki_search` 在索引未就绪、大文件截断或范围覆盖不足时回退原生 `grep` 或抛出明确错误码；命中 `ref` 与文件 SHA-256 绑定，读取前复核；`judgeOutcome` 将阻塞写入 `blockers`，只有满足基线判据才允许 `canAdvanceBaseline`。