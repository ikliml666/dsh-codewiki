---
title: 引擎编排与质量控制
type: module
source_files:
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
fsoft_page: Documentation_production_workflow/Engine_orchestration_and_quality_control.md
---
# 引擎编排与质量控制

## 用途

`Engine_orchestration_and_quality_control` 是 FSoft 原生引擎生产通道的编排与质量闭环。它把宿主作业控制、本地回环模型桥、受管子进程协议、环境清单与跨轮状态、产物映射、质量门、死链校对、原子落地和终态合成连接起来。核心目标是区分「引擎宣称成功」「产物可被采用」「真正落盘并入库成立」，避免仅在 `1 篇成功 + 19 篇失败` 时仍上报 `done`。

职责边界清晰：引擎执行与桥接不实现图构建、聚类与文章写作，不读取真实模型凭证，也不直接写 `.codewiki/` 产物；工作区清单与文档状态不启动引擎、不做质量裁决、也不直接落地；写盘、回滚、清理与终态裁决集中在原生输出校验与质量链路上。

关键不变量包括：

- 只有 `defect`、`degradation`、`stale` 三类问题均为空才判 `done`；`partial` 必须带 blockers，`failed` 必须有 `error`。
- 写集封闭：只允许写 `.codewiki/` 与根 `CodeWiki.md`；绝对路径、盘符、`..` 上跳与白名单外路径整批拒写。
- 校对只修正文死链，不放宽质量门；改写后必须重跑 `gateNativeOutput`。
- `runNativeJob` 通过 `weakest(engine, gate, apply)` 合成终态，防止后续步骤提升状态；只有完整成功才推进跨轮状态基线。
- 索引或基线失败即回滚，未提交不得上报 `done`。

## 架构

下图展示模块从宿主作业到产物落地的总体链路：

```mermaid
flowchart TB
  subgraph HOST["宿主作业与模型服务"]
    IDX["index.js / JobService<br/>nativeEnginePlan / nativeAborters"]
    LLM["宿主 llm 服务<br/>llm.stream(GenerateOptions)"]
  end

  subgraph CORE["引擎编排与质量控制"]
    subgraph STATE["工作区清单与文档状态"]
      MAN["manifest.js<br/>doctor / compareLock / writeLock"]
      MAP["mapping.js<br/>mapFsoftOutput / findMissingModuleDocs"]
      NAT["native-state.js<br/>hydrateDocsDir / captureDocsDir"]
      TECH["techdocs.js<br/>captureSite"]
      WS["workspace-snapshot.js<br/>createWorkspaceSnapshot"]
    end

    subgraph EXEC["引擎执行与桥接"]
      NR["native-run.js<br/>runNativeJob"]
      LB["llm-bridge.js / openai-bridge.js<br/>本地回环模型桥"]
      EC["client.js<br/>runEngine / createProtocolReader"]
      PT["process-tree.js<br/>terminateProcessTree"]
    end

    subgraph QUAL["原生输出校验与质量"]
      CR["contract.js<br/>EngineResult / EngineProgress / EngineError"]
      GD["quality-gate.js<br/>gateNativeOutput"]
      PR["proofread.js / wiki-links.js<br/>死链校对与链接扫描"]
      AP["output.js / apply-plan.js<br/>validateOutput / applyNativeOutput"]
    end
  end

  subgraph PY["Python 原生引擎"]
    EP["entry.py<br/>FSoft CLIDocumentationGenerator"]
  end

  subgraph DISK["落盘与持久化"]
    ART[".codewiki/ 与根 CodeWiki.md"]
    LOCK[".codewiki/engine-lock.json<br/>.codewiki/_native-state<br/>.codewiki/_techdocs"]
    DOCS["仓库外临时 docsDir"]
  end

  IDX -->|"engineFor 注入 command / args / env"| NR
  IDX -->|"注入 llmRef 与模型配置"| NR
  NR -->|"doctor 与锁校验"| MAN
  MAN -->|"环境凭据与锁状态"| NR
  NR -->|"增量决议与水合"| NAT
  NAT -->|"更新或全量决议"| NR
  NR -->|"缺页与产物映射"| MAP
  MAP -->|"missing / stale 页名与映射结果"| NR
  NR -->|"工作区脏时造快照"| WS
  WS -->|"真实 commit 或失败 error"| NR
  NR -->|"启动本地回环模型桥"| LB
  LB -->|"GenerateOptions 与响应映射"| LLM
  LLM -->|"StreamChunk 流"| LB
  EP -->|"POST /v1/chat/completions"| LB
  LB -->|"OpenAI JSON 或 SSE"| EP
  NR -->|"启动 doctor 或 generate / update"| EC
  EC -->|"独立进程组启动与 stdin 请求行"| EP
  EP -->|"stdout JSON-lines 协议帧"| EC
  EP --> DOCS
  EC -->|"归一结果"| CR
  CR -->|"契约结果"| NR
  EC -.->|"timeout / silence / abort / result-grace"| PT
  PT -.->|"终止子进程树"| EP
  NR -->|"调用质量门"| GD
  GD -->|"死链源页"| PR
  PR -->|"改写后重跑"| GD
  GD -->|"最终 GateReport"| AP
  NR -->|"extraFiles / deleteFiles"| AP
  NR -->|"TechDocs 回读"| TECH
  TECH -->|"站点文本写集"| AP
  MAN -->|"锁写集"| AP
  NAT -->|"状态写集"| AP
  AP --> ART
  AP --> LOCK
  NR -->|"weakest(engine, gate, apply) 终态与证据"| IDX
```

下图概括一次原生编译的主要时序与裁决点：

```mermaid
sequenceDiagram
  participant IDX as index.js / JobService
  participant RN as runNativeJob
  participant STATE as manifest.js / native-state.js / mapping.js
  participant BRIDGE as llm-bridge.js / openai-bridge.js
  participant EC as runEngine
  participant PY as entry.py
  participant GATE as quality-gate.js / proofread.js
  participant APPLY as applyNativeOutput

  IDX->>RN: 提交请求与 signal
  RN->>STATE: doctor、readState、isUpdateEligible、findMissingModuleDocs
  STATE-->>RN: 环境凭据、增量决议、缺页与状态诊断
  opt 需要组件级增量且非续跑
    RN->>STATE: hydrateDocsDir 复制受管状态到 docsDir
  end
  opt 工作区存在未提交改动
    RN->>STATE: createWorkspaceSnapshot
    STATE-->>RN: 快照 sha 或失败 error
  end
  RN->>BRIDGE: 启动本地回环模型桥
  BRIDGE-->>RN: url、placeholderKey、stats、close
  RN->>EC: 启动 doctor 或 generate / update
  EC->>PY: 独立进程组启动并写入 stdin 请求行
  PY->>BRIDGE: POST /v1/chat/completions, Bearer dsh-bridge-...
  BRIDGE-->>PY: OpenAI JSON 或 SSE 或 HTTP 错误
  PY-->>EC: stdout hello, progress, error, result
  EC-->>RN: EngineProgress 与 EngineResult
  opt 取消、超时、静默或 result-grace
    RN->>EC: 六路终止仲裁
    EC->>PY: terminateProcessTree
  end
  RN->>GATE: gateNativeOutput(docsDir, repoRoot, componentFiles)
  GATE-->>RN: GateReport(defects, outcome, writable, rendered)
  opt 有死链源页且未取消
    RN->>GATE: proofreadPages 与二次 gateNativeOutput
    GATE-->>RN: 更新后的 GateReport
  end
  RN->>STATE: captureDocsDir、buildStatePayload、captureSite
  RN->>APPLY: applyNativeOutput(extraFiles, deleteFiles)
  APPLY-->>RN: applied、outcome、baselineAdvanced、commit
  RN-->>IDX: weakest(engine, gate, apply) 终态与证据
```

## 核心组件文档

| 核心文档 | 职责摘要 |
| --- | --- |
| [工作区清单与文档状态](workspace-manifest-and-documentation-state.md) | `manifest.js`、`mapping.js`、`native-state.js`、`techdocs.js`、`workspace-snapshot.js` 提供环境指纹与锁、FSoft 产物映射、跨轮受管状态、TechDocs 回读与工作区快照；自身不启动引擎、不做质量裁决、不直接落地。 |
| [引擎执行与桥接](engine-execution-and-bridges.md) | 通过本地回环模型桥承接宿主 `llm.stream`，用 `runEngine` 和 JSON-lines 协议启动 `entry.py`，把超时、静默、取消、崩溃归一为 `EngineResult` / `EngineProgress` / `EngineError`。 |
| [引擎执行客户端](engine-execution-client.md) | `lib/engine/client.js` 的 `runEngine`、`createProtocolReader`、`spawnPlan`、六条协议不变量、六路终止仲裁与 `protocolViolations`。 |
| [模型桥与协议转换](llm-and-openai-bridges.md) | `lib/engine/openai-bridge.js`、`lib/engine/llm-bridge.js` 的回环 HTTP 桥、占位 key 准入、OpenAI 与 DSH 纯转换、重试、备选切换、熔断、统计与日志。 |
| [原生进程执行与编译裁决链](native-process-execution.md) | `lib/engine/native-run.js`、`lib/engine/process-tree.js` 的直线裁决链、`weakest(engine, gate, apply)` 终态合成与受管子进程树终止。 |
| [原生输出校验与质量](native-output-validation-and-quality.md) | 跨进程结果契约、产物自洽校验、采用质量门、页面校对与链接完整性、原子落地与清理。 |
| [原生产物落地与清理](native-output-application-and-cleanup.md) | `lib/engine/output.js`、`lib/engine/apply-plan.js` 的产物读取、写集计划、自洽校验、原子落地与回滚、清理与存量自愈。 |
| [引擎结果契约与质量闸门](engine-result-contract-and-quality-gate.md) | `lib/engine/contract.js`、`lib/engine/quality-gate.js` 的结果契约与终态不变量、`GateReport`、`BLOCKER_KINDS` 与基线可推进性。 |
| [页面校对与链接完整性](page-proofreading-and-link-integrity.md) | `lib/engine/wiki-links.js`、`lib/engine/proofread.js` 的统一链接扫描、死链源页单轮正文校对与写回前严格改进校验。 |