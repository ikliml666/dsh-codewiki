---
title: Documentation_production_workflow 模块概览
type: module
source_files:
  - lib/article-contract.js
  - lib/article-repair.js
  - lib/auto-update-guard.js
  - lib/change-set.js
  - lib/compiled-wiki.js
  - lib/git-paths.js
  - lib/job-logs.js
  - lib/job-store.js
  - lib/update-record.js
  - lib/engine/apply-plan.js
  - lib/engine/client.js
  - lib/engine/contract.js
  - lib/engine/llm-bridge.js
  - lib/engine/manifest.js
  - lib/engine/mapping.js
  - lib/engine/native-run.js
  - lib/engine/native-state.js
  - lib/engine/openai-bridge.js
  - lib/engine/output.js
  - lib/engine/process-tree.js
  - lib/engine/proofread.js
  - lib/engine/quality-gate.js
  - lib/engine/techdocs.js
  - lib/engine/wiki-links.js
  - lib/engine/workspace-snapshot.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_production_workflow.md
---
# Documentation_production_workflow 模块概览

## 用途与职责边界

`Documentation_production_workflow` 服务于 `@ikliml666/dsh-codewiki` 的文档生产流水线，由两大核心层组成：

- `Documentation_state,_change_tracking,_and_job_persistence` 是状态与一致性底座，回答「什么变了、什么才算合格、作业现场是否可信、本轮能否推进编译基线」。它负责四路 Git 变更采集与路径归一、文章契约与存量修复、`jobs.json` 原子读写和跨实例协调、NDJSON 引擎事件日志，以及 `done / partial / failed / cancelled` 终态裁决与自动更新守卫。
- `Engine_orchestration_and_quality_control` 是 FSoft 原生引擎生产通道的编排与质量闭环，连接宿主作业控制、本地回环模型桥、受管子进程协议、环境清单与跨轮状态、产物映射、质量门、死链校对、原子落地和终态合成，避免仅在「引擎宣称成功」时误报 `done`。

职责边界上，状态层不驱动引擎、不渲染文章；引擎执行与桥接不实现图构建、聚类与文章写作，也不读取真实模型凭证。写盘、回滚、清理与终态裁决集中在原生输出校验与质量链路上。

## 架构总览

```mermaid
flowchart TB
  subgraph EXT["外部入口与消费方"]
    IDX["Extension_entry_point_and_job_controls<br/>index.js::apply / cancel / list"]
    UI["Web_client_panel<br/>client.js"]
    PY["Python 原生引擎<br/>entry.py"]
  end

  subgraph STATE["文档状态与一致性底座"]
    GUARD["auto-update-guard.js<br/>evaluateAutoUpdatePause"]
    CHANGE["change-set.js + git-paths.js<br/>四路变更采集与路径归一"]
    PERSIST["job-store.js + job-logs.js<br/>loadForIdempotency / appendLog"]
    ARTICLE["article-contract.js + article-repair.js<br/>结构门槛与存量修复"]
    RECORD["update-record.js<br/>judgeOutcome / buildUpdateRecord"]
  end

  subgraph ENGINE["原生引擎编排与质量控制"]
    MANIFEST["manifest.js + mapping.js + native-state.js<br/>workspace-snapshot.js"]
    EXEC["native-run.js + process-tree.js<br/>runNativeJob 与子进程树终止"]
    BRIDGE["llm-bridge.js + openai-bridge.js<br/>本地回环模型桥"]
    QUALITY["contract.js + quality-gate.js<br/>EngineResult 与 GateReport"]
    PROOF["proofread.js + wiki-links.js<br/>死链校对与链接完整性"]
    APPLY["output.js + apply-plan.js<br/>validateOutput / applyNativeOutput"]
  end

  subgraph STORAGE["受管与仓库外现场"]
    JOBS["jobs.json + .lock + .corrupt 隔离标记"]
    NDJSON["NDJSON 引擎事件日志"]
    UPD["update-record.json"]
    ARTIFACT[".codewiki/ 与根 CodeWiki.md"]
    LOCKS[".codewiki/engine-lock.json + _native-state + _techdocs"]
  end

  IDX -->|"暂停守卫"| GUARD
  GUARD -->|"暂停结果"| IDX
  IDX -->|"采集变更"| CHANGE
  IDX -->|"幂等与作业控制"| PERSIST
  UI -->|"读取作业与日志"| PERSIST
  CHANGE -->|"路径口径与快照依据"| MANIFEST
  PERSIST -->|"作业文件"| JOBS
  PERSIST -->|"事件日志"| NDJSON
  IDX -->|"提交请求"| EXEC
  EXEC -->|"清单与增量决议"| MANIFEST
  MANIFEST -->|"诊断与映射"| EXEC
  EXEC -->|"启动模型桥"| BRIDGE
  BRIDGE -->|"OpenAI 协议"| PY
  PY -->|"JSON-lines 协议帧"| EXEC
  EXEC -->|"质量门"| QUALITY
  QUALITY -->|"死链源页"| PROOF
  PROOF -->|"改写后重跑"| QUALITY
  QUALITY -->|"落盘闸门"| ARTICLE
  QUALITY -->|"GateReport"| APPLY
  EXEC -->|"写集计划"| APPLY
  APPLY -->|"原子落地"| ARTIFACT
  APPLY -->|"受管状态与锁"| LOCKS
  EXEC -->|"weakest 终态"| RECORD
  IDX -->|"终态消费"| RECORD
  RECORD -->|"版本化记录"| UPD
```

一次编译的关键闭环如下：

```mermaid
sequenceDiagram
  participant IDX as index.js / JobService
  participant ST as 状态与变更底座
  participant RN as runNativeJob
  participant BR as llm-bridge.js / openai-bridge.js
  participant GATE as quality-gate.js / proofread.js
  participant AP as applyNativeOutput

  IDX->>ST: evaluateAutoUpdatePause(jobs, curBaseCommit, configFp)
  ST-->>IDX: paused / streak / reason
  IDX->>ST: collectChangeSet(cwd, last_compiled_commit)
  ST-->>IDX: ChangeSet
  IDX->>ST: loadForIdempotency() 与 findActiveJob()
  ST-->>IDX: safe 判定与活动任务
  IDX->>RN: runNativeJob 提交 changeSet 与 signal
  RN->>ST: inspectArticle / repairArticle 落盘闸门
  RN->>BR: 启动本地回环模型桥
  BR-->>RN: url / placeholderKey / stats / close
  RN->>GATE: gateNativeOutput(docsDir, repoRoot, componentFiles)
  GATE-->>RN: GateReport(defects, outcome, writable, rendered)
  opt 有死链源页且未取消
    RN->>GATE: proofreadPages 与二次 gateNativeOutput
    GATE-->>RN: 更新后的 GateReport
  end
  RN->>AP: applyNativeOutput(extraFiles, deleteFiles)
  AP-->>RN: applied / outcome / baselineAdvanced / commit
  RN-->>IDX: weakest(engine, gate, apply) 终态与证据
  IDX->>ST: judgeOutcome 与 buildUpdateRecord
  ST-->>IDX: outcome / blockers / canAdvanceBaseline
```

关键不变量包括：

- `loadForIdempotency` 对损坏或不可读状态采用 fail-closed，避免重复提交同一仓库。
- 只有 `defect`、`degradation`、`stale` 均为空且 `judgeOutcome` 无 blockers 时才可判 `done` 并推进编译基线；`partial`、`failed`、`cancelled` 均不得推进 `_meta.yaml:last_compiled_commit`，`cancelled` 是终态。
- 写集封闭，只允许写 `.codewiki/` 与根 `CodeWiki.md`；校对只修正文死链，改写后必须重跑 `gateNativeOutput`。
- `runNativeJob` 通过 `weakest(engine, gate, apply)` 合成终态，防止后续步骤提升状态；索引或基线失败即回滚，未提交不得上报 `done`。

## 核心组件文档

| 文档 | 职责摘要 |
| --- | --- |
| [文档状态、变更跟踪与作业持久化](documentation-state-change-tracking-and-job-persistence.md) | 状态与一致性底座，覆盖变更集、文章契约、持久化、日志和终态守卫 |
| [引擎编排与质量控制](engine-orchestration-and-quality-control.md) | FSoft 原生引擎通道，覆盖环境清单、桥接、子进程协议、质量门、校对与落地 |
| [文章契约闸门与存量修复](documentation-state-change-tracking-and-job-persistence-article-contract-and-repair.md) | 纯函数判定文章结构门槛并修复存量页 |
| [变更采集、编译 Wiki 判定与 Git 路径归一](documentation-state-change-tracking-and-job-persistence-change-tracking-and-git-paths.md) | 合成 committed / staged / unstaged / untracked 四路改动并归一 Git 路径 |
| [作业持久化、跨实例协调与引擎日志](documentation-state-change-tracking-and-job-persistence-job-persistence-and-logs.md) | `jobs.json` 原子读写、跨进程锁、重放快照与 NDJSON 日志 |
| [更新记录、终态裁决与自动更新守卫](documentation-state-change-tracking-and-job-persistence-update-record-and-guard.md) | 版本化更新记录、终态裁决和自动更新暂停守卫 |
| [工作区清单与文档状态](workspace-manifest-and-documentation-state.md) | 环境指纹与锁、产物映射、跨轮状态、TechDocs 回读与工作区快照 |
| [引擎执行与桥接](engine-execution-and-bridges.md) | 本地回环模型桥、`runEngine` 与 JSON-lines 协议总览 |
| [引擎执行客户端](engine-execution-client.md) | `client.js` 协议读取、启动计划与六路终止仲裁 |
| [模型桥与协议转换](llm-and-openai-bridges.md) | `openai-bridge.js` 与 `llm-bridge.js` 的协议转换、重试、熔断与统计 |
| [原生进程执行与编译裁决链](native-process-execution.md) | `native-run.js` 直线裁决链、`weakest` 终态合成与进程树终止 |
| [原生输出校验与质量](native-output-validation-and-quality.md) | 结果契约、质量门、死链校对、原子落地与清理总览 |
| [原生产物落地与清理](native-output-application-and-cleanup.md) | `output.js` 与 `apply-plan.js` 的写集、自洽校验、落地回滚与清理 |
| [引擎结果契约与质量闸门](engine-result-contract-and-quality-gate.md) | `contract.js` 与 `quality-gate.js` 的终态不变量和基线可推进性 |
| [页面校对与链接完整性](page-proofreading-and-link-integrity.md) | `wiki-links.js` 与 `proofread.js` 的链接扫描和正文校对 |