---
title: 引擎编排与执行
type: module
source_files:
  - lib/engine/apply-plan.js
  - lib/engine/client.js
  - lib/engine/contract.js
  - lib/engine/manifest.js
  - lib/engine/native-run.js
  - lib/engine/native-state.js
  - lib/engine/output.js
  - lib/engine/process-tree.js
  - lib/engine/workspace-snapshot.js
tags: []
generated_by: fsoft-native
fsoft_page: Wiki_generation_and_quality_engine/Engine_orchestration_and_execution.md
---
# 引擎编排与执行

## 模块目的

`Engine_orchestration_and_execution` 是 `Wiki_generation_and_quality_engine` 中负责原生引擎执行、契约裁决、环境状态持久化与产物落地的核心编排层。它以 `runNativeJob` 为轴，把 Node 宿主与 FSoft Python 引擎之间的跨语言调用归一为 `EngineResult` / `EngineProgress` / `EngineError`，并把环境锁、跨轮受管状态、工作区快照、质量门裁决与落地事务串成一条不可洗白的裁决链，确保只有真正生效的产物才推进基线与形成提交。

## 架构总览

```mermaid
flowchart TB
  subgraph HOST["Node 宿主编排"]
    NR["runNativeJob<br/>native-run.js"]
    CT["contract.js<br/>EngineResult / EngineProgress / EngineError"]
  end

  subgraph BASE["清单、原生状态与快照"]
    MF["manifest.js<br/>doctor / engine-lock.json"]
    NS["native-state.js<br/>_native-state / 增量凭据"]
    WS["workspace-snapshot.js<br/>无 ref 临时 commit"]
  end

  subgraph EXEC["执行客户端与进程生命周期"]
    RC["runEngine / createProtocolReader<br/>client.js"]
    PT["terminateProcessTree / isAlive<br/>process-tree.js"]
  end

  subgraph PY["FSoft Python 引擎"]
    EP["entry.py::main<br/>hello / progress / error / result"]
    FC["FSoft 编译核心<br/>graph / cluster / articles"]
  end

  subgraph ADJ["相邻协作层"]
    LG["startLlmBridge<br/>llm-bridge.js"]
    QG["gateNativeOutput<br/>quality-gate.js"]
  end

  subgraph APPLY["计划应用与输出选择"]
    OUT["output.js<br/>collectOutput / buildWritePlan / validateOutput"]
    APL["apply-plan.js<br/>applyNativeOutput"]
  end

  subgraph REPO["仓库产物"]
    DOC[".codewiki/ 与 CodeWiki.md"]
    CW["cw index / cw meta update"]
    GIT["git commit"]
  end

  NR -->|"环境与锁"| MF
  NR -->|"增量决议"| NS
  NR -->|"记账对齐"| WS
  NR -->|"模型通道"| LG
  NR -->|"启动引擎"| RC
  RC -->|"写入请求"| EP
  EP --> FC
  EP -->|"返回协议行"| RC
  RC -->|"进程树终止"| PT
  RC -->|"归一消息"| CT
  NS -->|"水合 docsDir"| EP
  WS -->|"提供 commitId"| EP
  EP -->|"docs 目录"| OUT
  OUT -->|"自洽校验"| QG
  QG -->|"采用裁决"| APL
  MF -->|"lockBody"| APL
  NS -->|"stateFiles"| APL
  APL -->|"写集与索引"| DOC
  DOC --> CW
  CW --> GIT
  APL -->|"落地事实"| CT
  CT -->|"终态约束"| NR
```

一次完整编译的时序体现「事实先于判定、最弱一环说了算」：

```mermaid
sequenceDiagram
  participant NR as runNativeJob
  participant ST as manifest / native-state / workspace-snapshot
  participant CL as client.js
  participant PY as entry.py
  participant QG as gateNativeOutput
  participant AP as apply-plan.js
  participant R as cw 与 git

  NR->>ST: doctor、增量决议、工作区快照
  ST-->>NR: engine-lock、effectiveChanges、snapshot sha
  NR->>CL: runEngine generate 或 update
  CL->>PY: 启动进程并写入请求
  PY-->>CL: progress 与 result 协议行
  CL-->>NR: EngineResult 与进程元数据
  NR->>QG: 质量门裁决
  QG-->>NR: report 与 blockers
  NR->>AP: applyNativeOutput(report, extraFiles, pruneRoots, deleteFiles)
  AP->>R: 写盘、cw index、cw meta update、自动提交
  alt 索引或基线失败
    R-->>AP: 失败
    AP-->>NR: 回滚并上报 index-failed 或 baseline-failed
  else 提交前通过
    R-->>AP: 提交范围校验结果
    AP-->>NR: outcome、blockers、commit 事实
  end
  NR-->>NR: 严格终态合成，最弱一环说了算
```

## 关键不变量

- **契约先于终态**：`done` 不许带 `blockers`，`partial` 必须带 `blockers`，`failed` 必须带 `error`；`updateOutcome` 只能是已登记枚举或 `null`。
- **进程事故可机读**：`client.js` 将超时、静默、取消、崩溃归一为契约结果，并通过 `terminateProcessTree` 如实终止受管进程树。
- **状态与产物同事务**：`engine-lock.json`、`.codewiki/_native-state/` 与文章一起进入 `applyNativeOutput` 的写集，共享 pre-image、回滚与自动提交。
- **落地不假装成功**：写集封闭只允许 `.codewiki/` 与根 `CodeWiki.md`；索引或基线失败整体回滚；提交失败只记阻塞，不回滚已写文章。
- **只有完整成功才推进基线**：`partial`、`failed`、`cancelled` 以及 `full_fallback`、`detector_failure` 均不得推进基线。

## 核心组件文档

| 子模块 | 核心职责 | 文档 |
| --- | --- | --- |
| Engine_execution_client_and_process_lifecycle | `lib\engine\client.js`、`lib\engine\native-run.js`、`lib\engine\process-tree.js`：协议、进程树终止与完整编译编排 | [引擎执行客户端与进程生命周期](engine-execution-client-and-process-lifecycle.md) |
| Engine_result_contract_validation | `lib\engine\contract.js`：`EngineResult` / `EngineProgress` / `EngineError`、枚举与语义校验 | [引擎结果契约与校验](engine-result-contract-validation.md) |
| Engine_manifest,_native_state,_and_workspace_snapshots | `lib\engine\manifest.js`、`lib\engine\native-state.js`、`lib\engine\workspace-snapshot.js`：环境锁、跨轮受管状态与工作区快照 | [引擎清单、原生状态与工作区快照](engine-manifest-native-state-and-workspace-snapshots.md) |
| Engine_plan_application_and_output_selection | `lib\engine\output.js`、`lib\engine\apply-plan.js`：产物解析、写集校验、落地与回滚 | [引擎计划应用与输出选择](engine-plan-application-and-output-selection.md) |

相邻协作文档包括 [模型桥接](engine-llm-and-openai-bridges.md)、[文档质量、映射与审校](engine-documentation-quality-and-mapping.md)、[FSoft 引擎 Python 运行时](fsoft-engine-python-runtime.md) 与 [文章、变更集与作业状态助手](wiki-article-change-set-and-job-state-helpers.md)。