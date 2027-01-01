---
title: engine_javascript_orchestration_and_quality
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
fsoft_page: Documentation_Generation_and_Quality_Pipeline/engine_javascript_orchestration_and_quality.md
---
## 目的与边界

`engine_javascript_orchestration_and_quality` 位于 `Documentation_Generation_and_Quality_Pipeline`，是 `dsh-codewiki` 原生编译流水线的 JavaScript 编排、契约裁决、模型桥接与质量落地层。它把插件宿主发起的一次仓库级 Wiki 编译请求，经由环境校验、增量决议、模型通道、Node 与 Python 子进程协议、输出事实采集、质量门和原子落地，串成一条可审计的严格裁决链。

模块关注的核心问题是：**「裁决允许入库」与「产物真正入库、下一轮增量有可信起点」之间的落差如何被消除**。跨进程结果必须语义明确，质量门不得被引擎 `done` 替代，模型凭证不越界，环境锁与工作区快照提供可核对事实，落地事务保证写集封闭、索引或基线失败时回滚、提交失败时如实降级。模块不实现聚类、图 diff 或文章写作；执行编排层不读凭证、不直连模型、不直接写 `.codewiki`，落盘由 `apply-plan.js` 承担。

跨进程执行遵循 `ENGINE_CONTRACT_VERSION = 3` 与 `ENGINE_PROTOCOL_VERSION = 1`：前者解释结果字段与终态语义，后者约束 JSON-lines 协议帧。

## 架构总览

图 1：`engine_javascript_orchestration_and_quality` 的核心协作关系

```mermaid
flowchart TB
  H["插件宿主与任务控制<br/>Extension_Host_Interface_and_Job_Control"] -->|"runNativeJob(options)"| NR["原生编译编排<br/>native-run.js"]
  NR -->|"doctor / engine-lock / 四路变化集 / 模型桥"| CTX["环境与输入<br/>manifest.js / change-set.js / native-state.js / llm-bridge.js"]
  NR -->|"未提交改动合成临时 commit"| SNAP["工作区快照<br/>workspace-snapshot.js"]
  NR -->|"spawn + stdin 一行请求 JSON"| CL["跨语言客户端<br/>client.js"]
  CL -->|"JSON-lines 协议帧"| PY["Python 引擎<br/>lib/engine/python/entry.py"]
  PY -->|"hello / progress / result / error"| CL
  PY -->|"OpenAI-compatible 请求"| BR["模型桥<br/>llm-bridge.js / openai-bridge.js"]
  BR -->|"宿主 llm.stream"| LLM["宿主 llm 服务<br/>持有真实凭证"]
  CL -->|"EngineResult / EngineProgress / EngineError"| NR
  NR -->|"水合预检与事实采集"| OUT["输出与进程存活性支持<br/>output.js / process-tree.js"]
  NR -->|"超时 / 静默 / 取消 / 结果宽限"| PT["进程树终止<br/>terminateProcessTree"]
  PT -->|"终止整棵受管进程树"| PY
  OUT -->|"collected + mapped + problems"| GATE["契约、质量门与校对<br/>contract.js / quality-gate.js / proofread.js"]
  GATE -->|"writable / rendered / blockers"| AP["原子落地器<br/>apply-plan.js"]
  AP -->|"extraFiles：状态与锁同事务"| STATE["跨轮受管状态<br/>native-state.js"]
  AP --> FS[".codewiki/ 与 CodeWiki.md<br/>cw index / cw meta update / git commit"]
  FS -->|"state.json / _meta.yaml"| STATE
  AP -->|"最弱环节裁决终态"| H
```

上游由 [`Extension_Host_Interface_and_Job_Control`](extension-host-interface-and-job-control.md) 注入任务控制、`runCw`、`autoCommitWiki`、日志与面板进度；文章契约与修复依赖 [`article_document_utilities`](article-document-utilities.md)；模块树、依赖图与树覆盖事实来自 [`Workspace_Source_Analysis_and_Search_Foundation`](workspace-source-analysis-and-search-foundation.md)。

## 严格裁决链

图 2：从环境校验到产物落地的裁决顺序

```mermaid
flowchart LR
  A["doctor + engine-lock<br/>环境与锁校验"] --> B["四路变化集 + 受管状态<br/>增量决议"]
  B --> C["水合 docs<br/>full / update"]
  C --> D["引擎调用<br/>runEngine"]
  D --> E["预检与质量门<br/>validateOutput / gateNativeOutput"]
  E --> F["语义校对与站点回读<br/>proofreadPages / captureSite"]
  F --> G["原子落地<br/>applyNativeOutput"]
  G --> H["终态裁决<br/>cancelled / failed / partial / done"]
```

关键不变量包括：

- `contract.js` 固定 `done` 不携带 blockers，`partial` 必须携带 blockers，`failed` 必须携带 `error`；`cancelled` 是终态，经 `terminateProcessTree` 落实为整棵受管进程树终止。
- `quality-gate.js` 将问题分流为 `defect`、`degradation`、`stale`；只有三类皆空且 `writable === true` 才是 `done`，`baselineEligible` / `canAdvanceBaseline` 的唯一来源是 `outcome === 'done'`。
- `llm-bridge.js` 只绑定 `127.0.0.1` 随机端口并校验每次启动随机生成的 `dsh-bridge-<64 位十六进制字符>` 占位 key；`Authorization` 仅用于校验，不写日志、不转发；真实凭证留在宿主 provider 内，`openai-bridge.js` 负责 OpenAI-compatible 请求体与 `GenerateOptions` / `StreamChunk` 双向转换。
- `manifest.js` 的 `doctor` 串起 `probeEnvironment`、`readLock`、`compareLock`；生产路径通过 `buildLockBody` 把 `.codewiki/engine-lock.json` 放入 `extraFiles`，与文章同事务提交，不在 `apply` 后直接 `writeLock`。
- `workspace-snapshot.js` 的 `createWorkspaceSnapshot` 用独立 `GIT_INDEX_FILE` 合成不挂 ref 的真实 commit，解决未提交改动与 `metadata.generation_info.commit_id` 的错位；它不是已提交基线。
- `apply-plan.js` 以 `checkTargetPath`、`checkWriteTargets`、`checkDeleteTargets` 封闭路径范围；索引或基线失败时按写前快照逆序恢复，提交失败不回滚产物，提交成立后以 `verifyCommitScope` 反查路径范围。

## 核心组件文档

| 核心组件文档 | 职责摘要 |
| --- | --- |
| [`Wiki_Plan_Application,_Coverage,_and_Document_State`](wiki-plan-application-coverage-and-document-state.md) | 落地层、覆盖检测层与跨轮状态层：`mapping.js` 的 FSoft 产物映射与模块覆盖、`apply-plan.js` 的原子落地和自动提交、`native-state.js` 的 `.codewiki/_native-state` 跨轮状态持久化。 |
| [`Engine_Execution_Orchestration`](engine-execution-orchestration.md) | `native-run.js` 的完整编译裁决链、`client.js` 的 JSON-lines 协议适配、`output.js` 的产物事实采集与 `process-tree.js` 的进程树终止。 |
| [`Contract_Validation,_Quality_Gate,_and_Proofreading`](contract-validation-quality-gate-and-proofreading.md) | `contract.js` 的跨进程契约、`quality-gate.js` 的采用门、`proofread.js` 的单轮语义校对、`wiki-links.js` 的共享链接规则、`techdocs.js` 的 TechDocs 站点回读。 |
| [`LLM_and_OpenAI_Bridges`](llm-and-openai-bridges.md) | `openai-bridge.js` 的纯协议转换与 `llm-bridge.js` 的本机 HTTP 薄桥，承载凭证边界、阶段思考档位、重试、熔断、备选模型与限流处理。 |
| [`Manifest,_Locking,_and_Workspace_Snapshots`](manifest-locking-and-workspace-snapshots.md) | `manifest.js` 的环境探测、指纹与锁比对，`workspace-snapshot.js` 的不挂 ref 工作区快照。 |

建议按「执行编排 → 契约与质量门 → 模型桥与环境锁 → 落地与跨轮状态」的顺序阅读上述文档，以理解一次编译请求如何被逐级裁决、修正、提交并形成下一轮增量起点。