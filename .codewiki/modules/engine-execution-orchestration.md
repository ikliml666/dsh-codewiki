---
title: 引擎执行编排（`Engine_Execution_Orchestration`）
type: module
source_files:
  - lib/engine/client.js
  - lib/engine/native-run.js
  - lib/engine/output.js
  - lib/engine/process-tree.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Generation_and_Quality_Pipeline/engine_javascript_orchestration_and_quality/Engine_Execution_Orchestration.md
---
# 引擎执行编排（`Engine_Execution_Orchestration`）

## 目的与边界

`Engine_Execution_Orchestration` 是 `dsh-codewiki` 原生编译执行的编排层，把插件宿主的一次仓库级 Wiki 编译请求，经过环境校验、增量决议、模型通道、Node 与 Python 协议调用、输出事实采集、质量门和落地器，串成一条可审计的严格裁决链。跨进程执行遵循 `ENGINE_CONTRACT_VERSION = 3` 与 `ENGINE_PROTOCOL_VERSION = 1`：前者解释结果字段，后者约束 JSON-lines 协议帧。

本模块保持窄职责：不实现聚类、图 diff 或文章写作，不读凭证或直连模型，也不直接写 `.codewiki`。`lib\engine\client.js` 与 `lib\engine\native-run.js` 负责把 Node 宿主交给 `lib/engine/python/entry.py`；`lib\engine\output.js` 与 `lib\engine\process-tree.js` 负责把引擎产物变成结构化事实，并保证取消、超时、静默和结果宽限时整棵子进程树可被终止。

## 架构总览

```mermaid
flowchart TD
  H["插件宿主与任务控制<br/>Extension_Host_Interface_and_Job_Control"] -->|"runNativeJob(options)"| NR["原生编译编排<br/>native-run.js"]
  NR -->|"1) doctor + engine-lock / 四路变化集 / 模型桥"| CTX["环境与输入<br/>manifest.js, change-set.js, native-state.js, llm-bridge.js"]
  NR -->|"1.9) 未提交改动合成临时 commit"| SNAP["工作区快照<br/>workspace-snapshot.js"]
  NR -->|"2/3) 一次编译调用"| CL["跨语言客户端<br/>client.js"]
  CL -->|"spawn + stdin 一行请求 JSON"| PY["Python 引擎<br/>lib/engine/python/entry.py"]
  PY -->|"stdout JSON-lines: hello / progress / result / error"| CL
  CL -->|"EngineResult / EngineProgress"| NR
  NR -->|"水合预检与事实采集"| OUT["执行输出支持<br/>output.js"]
  NR -->|"超时 / 静默 / 取消 / 结果宽限"| PT["进程树支持<br/>process-tree.js"]
  PT -->|"终止整棵受管进程树"| PY
  OUT -->|"collected + mapped + problems"| GT["质量门<br/>quality-gate.js"]
  GT -->|"writable / rendered / blockers"| AP["产物落地<br/>apply-plan.js"]
  AP -->|"最弱环节裁决终态"| H
```

图中的 `client.js` 是受管子进程与 JSON-lines 协议的适配边界，输出归一为 `EngineResult`、`EngineProgress`、`EngineError`。`native-run.js` 则是完整编译的生产编排器，负责固定每一步的裁决顺序。

## 严格裁决链

```mermaid
flowchart LR
  A["环境校验<br/>doctor + engine-lock"] --> B["增量决议<br/>四路变化集 + 受管状态"]
  B --> C["水合 docs<br/>full / update"]
  C --> D["引擎调用<br/>runEngine"]
  D --> E["预检与质量门<br/>validateOutput + gateNativeOutput"]
  E --> F["落地<br/>applyNativeOutput"]
  F --> G["终态裁决<br/>cancelled / failed / partial / done"]
```

裁决链上的关键不变量包括：锁不一致或依赖不闭合时直接 `failed`，不启动引擎，仅 `upstreamCommit` 漂移放行并在落地时重写锁；引擎 `done` 不能替代质量门，门判 `partial` 时终态就是 `partial`，且 `done` 不允许携带 blockers；落地器判 `partial/failed` 或产物未真正落盘时，终态不许是 `done`；`failed/cancelled/partial` 一律不推进基线。取消是终态，经 `terminateProcessTree` 落实为整机进程树终止。

## 核心组件文档

| 子模块 | 核心文件与入口 | 职责摘要 |
| --- | --- | --- |
| [引擎调用与原生执行器](engine-invocation-and-native-runner.md) | `lib\engine\client.js`：`createProtocolReader`、`runEngine`、`ENGINE_PROTOCOL_VERSION`<br/>`lib\engine\native-run.js`：`runNativeJob`、`noop`、`DEFAULT_ENGINE_ENTRY`、`DEFAULT_UPDATE_OPTIONS`、`DEFAULT_ENGINE_TIMEOUT_MS` | Node 与 Python 子进程协议适配、严格编译裁决链、增量决议、模型桥和落地协同 |
| [执行输出与进程存活性支持](execution-output-and-process-liveness-support.md) | `lib\engine\output.js`：`collectOutput`、`buildWritePlan`、`validateOutput`、`pageAliases`、`overviewStaleLinks`、`bodyLength`、`relativeLinks`<br/>`lib\engine\process-tree.js`：`isAlive`、`terminateProcessTree` | 读取并校验引擎 `docs` 产物事实，处理页名别名、overview 陈链、死链与跨平台进程树终止 |

建议先阅读[引擎调用与原生执行器](engine-invocation-and-native-runner.md)理解协议适配与裁决链，再阅读[执行输出与进程存活性支持](execution-output-and-process-liveness-support.md)理解产物事实层与进程终止保障。