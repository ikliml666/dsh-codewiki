---
title: LLM 与原生运行时桥接
type: module
source_files:
  - lib/engine/llm-bridge.js
  - lib/engine/native-run.js
  - lib/engine/openai-bridge.js
  - lib/engine/output.js
  - lib/engine/process-tree.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Engine_Execution,_Native_Runtime,_and_Validation/Engine_JavaScript_Runtime_Planning_and_Quality_Pipeline/LLM_and_Native_Runtime_Bridges.md
---
# LLM 与原生运行时桥接

`LLM_and_Native_Runtime_Bridges` 是 FSoft 原生 Python 引擎与 DSH 宿主模型服务之间的桥接层，同时承担一次原生编译的编排、产物校验与进程树回收。模块由两条相互扣合的链路组成：

- **LLM 桥**：通过 `lib/engine/llm-bridge.js` 在 `127.0.0.1` 随机端口建立本地 OpenAI-compatible 代理，通过 `lib/engine/openai-bridge.js` 完成 OpenAI 请求体与 DSH `llm.stream(GenerateOptions)` / `StreamChunk` 之间的纯转换。引擎只获得 `base_url + api_key` 形式的本地通道与随机占位 key，真实凭证始终保留在宿主 provider 内部。
- **原生运行时进程与产物支撑**：通过 `lib\engine\native-run.js` 串起环境校验、增量决议、工作区快照、模型桥生命周期、引擎执行、质量门、语义校对、受管状态采集与落地器；通过 `lib\engine\output.js` 读取并校验文档产物；通过 `lib\engine\process-tree.js` 递归终止受管子进程树，避免孤儿进程继续消耗资源。

## 架构视图

```mermaid
flowchart TB
  subgraph Host["宿主插件进程"]
    Idx["index.js / JobService"]
    Run["native-run.js :: runNativeJob"]
    Bridge["llm-bridge.js :: startLlmBridge"]
    Pure["openai-bridge.js :: toLlmRequest / chunksToCompletion / streamChunkToSse"]
    Llm["宿主 llm.stream(GenerateOptions)<br/>凭证仅存在于 provider 内部"]
    Quality["quality-gate.js / proofread.js / apply-plan.js"]
    Support["output.js / process-tree.js"]
  end

  subgraph Loopback["本地回环 OpenAI 兼容代理"]
    Http["127.0.0.1 随机端口 /v1<br/>占位 key 准入"]
  end

  subgraph Child["Python 引擎子进程"]
    Env["CODEWIKI_BASE_URL / CODEWIKI_API_KEY<br/>CODEWIKI_MAIN_MODEL"]
    Entry["entry.py :: _model_config"]
    FSoft["FSoft CLIDocumentationGenerator"]
    Breaker["channel_breaker.py :: ChannelBreaker"]
  end

  Idx -->|"deps.llm / deps.engineFor"| Run
  Run -->|"启动并 setStage"| Bridge
  Bridge -->|"监听"| Http
  Bridge -->|"纯转换请求与响应"| Pure
  Bridge -->|"llm.stream options + signal"| Llm
  Llm -->|"StreamChunk 流"| Bridge
  Idx -->|"nativeEnginePlan 注入环境"| Env
  Env --> Entry
  Entry --> FSoft
  FSoft -->|"Bearer 占位 key"| Http
  Http -->|"准入通过后进入桥"| Bridge
  Bridge -->|"OpenAI JSON 或 SSE"| Http
  Http -->|"HTTP 响应"| FSoft
  FSoft -->|"429 或空产出"| Breaker
  Breaker -->|"整轮中止"| Entry
  Run -->|"gateNativeOutput / proofreadPages / applyNativeOutput"| Quality
  Quality -->|"validateOutput / pageAliases / overviewStaleLinks"| Support
  Run -->|"取消时 terminateProcessTree"| Support
  Run -->|"stats 后 close"| Bridge
```

## 执行时序

```mermaid
sequenceDiagram
  participant U as 调用方 index.js / JobService
  participant R as runNativeJob
  participant B as llm-bridge.js
  participant C as client.js :: runEngine
  participant E as Python 引擎
  participant Q as 质量门与落地器

  U->>R: runNativeJob(signal)
  R->>R: doctor + 锁校验 + 增量决议 + 快照
  R->>B: startLlmBridge 获取 url 与 placeholderKey
  U->>C: nativeEnginePlan 注入环境变量并调用 runEngine
  C->>E: spawn entry.py
  E->>B: POST /v1/chat/completions 或 GET /v1/models
  B->>B: 占位 key 准入与纯转换
  B-->>E: OpenAI JSON 或 SSE
  E-->>C: 进度帧 p.stage 与文档产物
  C-->>R: 转发进度与 outcome
  R->>B: 进度帧驱动 setStage 并读取 stats 后 close
  R->>Q: gateNativeOutput / proofreadPages / applyNativeOutput
  Q-->>R: gate / apply 结果
  R-->>U: EngineResult 与现场证据
```

## 关键边界

- **凭证隔离**：桥不读取凭证文件、不接收真实 `api_key`、不转发 `Authorization`；`toLlmRequest` 的返回值不包含 `apiKey`，访问与错误日志不记录正文、凭证或占位 key。
- **终态裁决**：`runNativeJob` 使用 `RANK` 与 `weakest()` 取最弱终态，引擎的 `done` 不能替代质量门或落地器；产物未入库不得报 `done`，`failed/cancelled/partial` 不推进基线。
- **失败协同**：空产出、连续上游失败、可恢复 429 与渠道级拒绝分别进入桥统计、引擎 `channel_breaker` 与上层 429 接力；熔断后返回 `400 empty_response_breaker`，避免 SDK 重试或误入 fallback。

## 核心组件文档

| 文档 | 核心文件 / 组件 | 职责 |
| --- | --- | --- |
| [LLM 桥接集成](llm-bridge-integration.md) | `lib/engine/llm-bridge.js`、`lib/engine/openai-bridge.js` | 本地回环 OpenAI 兼容代理、凭证隔离、协议纯转换、退避重试、空产出熔断、429 接力证据与统计日志。 |
| [原生运行时进程与产物支撑](native-runtime-process-and-output-support.md) | `lib\engine\native-run.js`、`lib\engine\output.js`、`lib\engine\process-tree.js` | 原生编译裁决链编排、产物读取与自洽性校验、页名别名与失效链接判断、受管子进程树终止。 |
| [原生任务编排](native-runtime-process-and-output-support-native-job-orchestration.md) | `runNativeJob` | 裁决链、增量决议、受管状态同事务采集、锁与站点写集、终态合成与关键不变量。 |
| [产物校验与进程树终止](native-runtime-process-and-output-support-output-validation-and-process-tree.md) | `output.js`、`process-tree.js` | `collectOutput`、`validateOutput`、`pageAliases`、`overviewStaleLinks` 与 `terminateProcessTree` 的实现细节。 |