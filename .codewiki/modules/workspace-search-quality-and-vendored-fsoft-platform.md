---
title: "`Workspace_Search,_Quality,_and_Vendored_FSoft_Platform` 模块概览"
type: module
source_files:
  - lib/engine/python/full_parallel_runtime.py
  - lib/engine/python/history_compaction.py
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
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_Search,_Quality,_and_Vendored_FSoft_Platform.md
---
# `Workspace_Search,_Quality,_and_Vendored_FSoft_Platform` 模块概览

## 模块目的

`Workspace_Search,_Quality,_and_Vendored_FSoft_Platform` 是 `@ikliml666/dsh-codewiki` 插件中围绕工作区检索、原生产物质量采用、作业状态持久化与内置 FSoft 平台验证的支撑模块。它把两类核心能力组织在一起：`engine_5` 负责 Python 运行时适配、采用门、作业状态和检索排序增强；`fsoft-engine` 负责本地索引工具、更新终态判定、打包与原生环境引导，以及 vendored FSoft 探针和回归套件。宿主集成与生成主流水线分别见 [Extension_UI,_Command_Controller,_and_Host_Integration.md](extension-ui-command-controller-and-host-integration.md) 与 [CodeWiki_Generation_Engine_Pipeline.md](codewiki-generation-engine-pipeline.md)。

## 架构总览

```mermaid
flowchart TB
  subgraph Host["宿主与配置"]
    H["宿主入口 index.js / client.js / cordis.patch.yml"]
    J["作业服务 createJobService / tickNative"]
    NAT["原始 DSH grep / read"]
  end

  subgraph E5["engine_5：检索、采用门与作业底座"]
    P["Python 运行时适配层<br/>source_surface.py、full_parallel_runtime.py、history_compaction.py<br/>stage_map.py、tree_coverage.py、search_index.py"]
    G["原生产物采用门与提交对齐<br/>quality-gate.js、wiki-links.js、workspace-snapshot.js、techdocs.js"]
    S["作业状态底座<br/>git-paths.js、job-logs.js、job-store.js"]
    W["工作区检索引擎<br/>analyzer.js、cursor.js、rank.js、refs.js、signals.js"]
  end

  subgraph FS["fsoft-engine：本地搜索、更新终态与内置 FSoft 平台"]
    SI["本地检索工具<br/>WorkspaceIndex、createSearchTools、store.js、tools.js"]
    UR["更新终态与打包引导<br/>update-record.js、package.json、setup-env.sh"]
    VP["vendored FSoft 探针与回归<br/>probe-*.py、test-vendored-analyzers.py、verify-vendored-analyzers.py"]
    V["上游与内置源码对照<br/>.probe-fsoft/src、vendor/fsoft-codewiki"]
  end

  OUT["外部产物与基线<br/>FSoft-AI4Code/CodeWiki、docsDir、.codewiki、CodeWiki.md"]

  H --> J
  J -->|"启动原生运行"| P
  P -->|"EngineResult 与 docsDir"| G
  G -->|"GateReport 与基线裁决"| UR
  J --> S
  S -->|"路径、日志与幂等状态"| G
  W -->|"search_index.py 与结构分析"| P
  SI -->|"执行 codewiki_search 与 codewiki_read"| W
  SI -->|"新鲜度不足时回退"| NAT
  VP -->|"比较与回归"| V
  UR -->|"终态与更新记录"| OUT
```

模块的核心分层是：宿主侧通过 `createJobService` / `tickNative` 驱动原生运行；`engine_5` 在 Python 侧增强 `FSoft-AI4Code/CodeWiki` 的并行、历史压缩、进度映射和检索入口，并在 Node 侧用 `quality-gate.js` 对 `docsDir` 做出采用裁决；`fsoft-engine` 以 `WorkspaceIndex` 提供 SQLite FTS5（trigram + unicode61）与 FSoft 依赖图融合的本地检索，同时负责 `temp/update-record.json` 终态记录、独立 venv 引导和 vendored 回归验证。

## 主流程与数据流

```mermaid
sequenceDiagram
  participant H as 宿主 createJobService
  participant S as 快照 workspace-snapshot.js
  participant P as Python 引擎与适配层
  participant T as 站点回读 techdocs.js
  participant G as 采用门 quality-gate.js
  participant A as 落地器 apply-plan.js

  H->>S: createWorkspaceSnapshot(repoRoot, changeSet)
  S-->>H: 临时 commit sha，不挂 ref
  H->>P: 启动 entry.py，docsDir 在仓库外
  P->>P: source_surface 排除、full_parallel_runtime 并行、history_compaction 压缩
  P->>P: stage_map 映射进度、tree_coverage 补齐归属
  P-->>H: EngineResult，docsDir，metadata
  H->>T: captureSite(siteDir)
  T-->>H: .codewiki/_techdocs 写集项
  H->>G: gateNativeOutput(docsDir, repoRoot, consumedInputCommit)
  G->>G: validateOutput、renderArticle、inspectArticle、assessBaseline
  G-->>H: GateReport，outcome，blockers，baselineEligible
  H->>A: applyNativeOutput(report, extraFiles)
```

该流程体现了模块的关键边界：引擎原始产物 `docsDir`、TechDocs 站点与作业日志放在仓库外系统临时目录；在写入 `.codewiki/` 与 `CodeWiki.md` 之前，须由采用门把「产物自洽 / 目标格式契约 / 基线可推进性」合成为机读 `GateReport`。

## 核心组件文档

| 核心分片 | 文档 | 职责摘要 |
| --- | --- | --- |
| `engine_5` | [engine_5.md](engine-5.md) | Python 运行时适配、原生产物采用门与提交对齐、作业状态底座、工作区检索引擎 |
| `fsoft-engine` | [fsoft-engine.md](fsoft-engine.md) | 本地索引与检索工具、更新终态判定、打包与独立 venv 引导、vendored FSoft 探针与回归 |

| 所属分片 | 子模块文档 | 覆盖范围 |
| --- | --- | --- |
| `engine_5` | [engine_5/engine_5_python_runtime.md](engine-5-python-runtime.md) | 全量模块并行、`module_tree.json` 并发合并、历史压缩、源码排除清单、进度映射、未归属文件补挂与只读检索入口 |
| `engine_5` | [engine_5/engine_5_quality_gate.md](engine-5-quality-gate.md) | `gateNativeOutput`、基线可推进性、跨页链接扫描、TechDocs 回读与工作区快照 |
| `engine_5` | [engine_5/engine_5_job_state.md](engine-5-job-state.md) | `git-paths.js`、`job-logs.js`、`job-store.js`、`jobs.json` 原子持久化与原生通道重放裁决 |
| `engine_5` | [engine_5/engine_5_workspace_search.md](engine-5-workspace-search.md) | `analyzeWorkspace`、图个性化与 RRF 融合、分页游标、内容哈希引用与上下文信号 |
| `fsoft-engine` | [fsoft-engine/fsoft-engine_search.md](fsoft-engine-search.md) | `WorkspaceIndex` 的 SQLite/FTS5 索引、watcher 新鲜度对账、`createSearchTools` 与原生 grep 回退 |
| `fsoft-engine` | [fsoft-engine/fsoft-engine_update_record_and_packaging.md](fsoft-engine-update-record-and-packaging.md) | `isTerminalStage`、`judgeOutcome`、`buildUpdateRecord`、`package.json` 与 `tools/fsoft-engine/setup-env.sh` |
| `fsoft-engine` | [fsoft-engine/fsoft-engine_graph_probes.md](fsoft-engine-graph-probes.md) | 图段正确性与性能探针，以及多语言增长指数测量 |
| `fsoft-engine` | [fsoft-engine/fsoft-engine_vendored_regression.md](fsoft-engine-vendored-regression.md) | 无模型图验收、中文空格 fixture、语义回归与变异验证 |

## 关键设计约束

- 采用门分级保留 `defect` / `degradation` / `stale` 三类结论，只有三类皆空才可判定 `done` 并推进基线，且基线只读 `git show HEAD:.codewiki/_meta.yaml`。
- 作业状态以 `jobs.json` 原子写和损坏隔离为基础，`corrupt` / `unreadable` 时 fail-closed，绝不视为空现场。
- 检索执行坚持新鲜度优先：范围未覆盖、文件 `truncated` 或索引等待超时时回退原生 grep，搜索引用通过 SHA-256 内容哈希防陈旧结果。
- `tools/fsoft-engine/setup-env.sh` 在插件仓库外以 `--no-deps -c constraints.txt -r locked-requirements.txt` 精确复制冻结依赖；由于 `codewiki` 进入 `sys.modules` 后同一进程不会换实现，上游快照与 `vendor/fsoft-codewiki` 的图探针必须在两个独立解释器中采集。