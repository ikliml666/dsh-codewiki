---
title: engine_execution_and_bridges
type: module
source_files:
  - lib/engine/client.js
  - lib/engine/llm-bridge.js
  - lib/engine/native-run.js
  - lib/engine/openai-bridge.js
  - lib/engine/process-tree.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_production_workflow/Engine_orchestration_and_quality_control/engine_execution_and_bridges.md
---
## 目的与定位

`engine_execution_and_bridges` 负责把宿主作业调度与 FSoft 原生 Python 引擎连接起来：一侧通过本地回环 HTTP 模型桥承接宿主 `llm.stream`，另一侧以受管子进程启动 `lib/engine/python/entry.py`，使用 stdin/stdout JSON-lines 协议交换请求、进度与结果，并把超时、静默、取消、崩溃统一归一为可机读的 `EngineResult` / `EngineProgress` / `EngineError`。

本模块的职责边界刻意收窄：不实现图构建、聚类与文章写作，不读取真实模型凭证，也不直接写 `.codewiki/` 产物；这些职责分别属于 Python 原生引擎、宿主 provider 配置，以及质量门与产物落地器。

## 模块结构

```text
engine_execution_and_bridges/
├── engine_execution_client.md
├── llm_and_openai_bridges.md
└── native_process_execution.md
```

| 子文档 | 核心文件 | 职责摘要 |
| --- | --- | --- |
| [engine_execution_client（引擎执行客户端）](engine-execution-client.md) | `lib/engine/client.js` | `runEngine`、`createProtocolReader`、`spawnPlan`；JSON-lines 协议、六条协议不变量、六路终止仲裁与 `protocolViolations` |
| [llm_and_openai_bridges（模型桥与协议转换）](llm-and-openai-bridges.md) | `lib/engine/openai-bridge.js`、`lib/engine/llm-bridge.js` | 本地回环 HTTP 桥、占位 key 准入、OpenAI 与 DSH 纯转换、重试、备选切换、熔断、统计与日志 |
| [native_process_execution（原生进程执行与编译裁决链）](native-process-execution.md) | `lib/engine/native-run.js`、`lib/engine/process-tree.js` | `runNativeJob` 直线裁决链、`weakest(engine, gate, apply)` 终态合成、受管子进程树终止与存活探测 |

## 架构总览

```mermaid
flowchart TB
  subgraph HOST["宿主与作业控制"]
    IDX["index.js / JobService<br/>nativeEnginePlan / nativeAborters"]
    LLM["宿主 llm 服务<br/>llm.stream(GenerateOptions)"]
  end
  subgraph RUN["原生编译裁决链"]
    NR["lib/engine/native-run.js<br/>runNativeJob"]
    PT["lib/engine/process-tree.js<br/>isAlive / terminateProcessTree"]
  end
  subgraph BRIDGE["模型桥与协议转换"]
    LB["lib/engine/llm-bridge.js<br/>startLlmBridge"]
    OB["lib/engine/openai-bridge.js<br/>toLlmRequest / foldChunks / streamChunkToSse"]
  end
  subgraph CLIENT["引擎执行客户端"]
    EC["lib/engine/client.js<br/>runEngine / createProtocolReader / spawnPlan"]
    JP["JSON-lines 协议<br/>hello / progress / error / result"]
  end
  subgraph PY["Python 原生引擎"]
    EP["lib/engine/python/entry.py"]
    FS["FSoft CLIDocumentationGenerator"]
    CB["channel_breaker.py<br/>ChannelBreaker"]
  end
  subgraph DOWN["结果契约与下游"]
    CT["lib/engine/contract.js<br/>EngineResult / EngineProgress / EngineError"]
    GATE["quality-gate.js / apply-plan.js<br/>质量门与产物落地"]
  end

  IDX -->|"engineFor 注入 command / args / env"| NR
  IDX -->|"注入 llmRef 与模型配置"| NR
  NR -->|"启动本地回环模型桥"| LB
  NR -->|"requestId / action / payload"| EC
  NR -->|"bridge.url / placeholderKey 写入 env"| EC
  LB -->|"toLlmRequest"| OB
  OB -->|"GenerateOptions"| LLM
  LLM -->|"StreamChunk 流"| OB
  OB -->|"响应映射"| LB
  EP -->|"POST /v1/chat/completions"| LB
  LB -->|"OpenAI JSON / SSE"| EP
  EC -->|"独立进程组启动 + stdin 请求行"| EP
  EP -->|"产出协议帧"| JP
  JP -->|"stdout 协议帧"| EC
  EC -->|"归一结果"| CT
  CT -->|"契约结果"| NR
  EC -->|"timeout / silence / abort / result-grace"| PT
  PT -->|"taskkill /T /F 或 POSIX 信号"| EP
  EP --> FS
  EP --> CB
  NR -->|"调用质量门与落地器"| GATE
  GATE -->|"gate / apply 结果"| NR
  NR -->|"合成终态与证据"| IDX
```

## 一次原生运行的调用顺序

```mermaid
sequenceDiagram
  autonumber
  participant IDX as index.js / JobService
  participant NR as runNativeJob
  participant LB as startLlmBridge
  participant EC as runEngine
  participant EP as entry.py
  participant PT as terminateProcessTree

  IDX->>NR: 提交请求与 signal
  NR->>LB: 启动本地回环模型桥
  LB-->>NR: url / placeholderKey / stats / setStage / close
  NR->>EC: 启动 doctor 或 generate / update
  EC->>EP: 以独立进程组启动并写入 stdin 请求行
  EP-->>EC: stdout hello / progress / error / result
  EC-->>NR: EngineProgress 与 EngineResult
  NR->>LB: onProgress 同步 setStage
  EP->>LB: POST /v1/chat/completions, Bearer dsh-bridge-...
  LB-->>EP: OpenAI JSON / SSE / HTTP 错误
  opt 取消 / 超时 / 静默 / result-grace
    EC->>PT: killTree(pid)
    PT-->>EC: ok / rootAlive / method
  end
  NR->>LB: 先 stats 再 close
  NR-->>IDX: weakest(engine, gate, apply) 终态与证据
```

## 关键约束

- **凭证边界**：模型桥不读取凭证文件、不接收真实 `api_key`、不转发 `Authorization`；`toLlmRequest()` 永不含 `apiKey`。引擎只拿到 `127.0.0.1` 随机端口与当次随机占位 key，真实凭证仅留在宿主 provider 内部。
- **协议边界**：stdout 只承载 JSON-lines；`hello` 校验 `protocolVersion`，其余消息必须匹配 `requestId`；没有 `result` 即视为协议破坏；语义以 `result` 为准，取消后到达的结果记为 `late-result` 并丢弃。
- **终止与裁决**：`timeout`、`silence`、`abort`、`result-grace` 由 `runEngine` 的六路仲裁收口，并通过 `terminateProcessTree` 跨平台终止整棵子进程树；`runNativeJob` 使用 `weakest(engine, gate, apply)` 防止后续步骤提升终态，`writtenCount > 0` 时按 partial 路径抢救已写文章。

## 关联文档

- 结果契约与质量门：[engine_result_contract_and_quality_gate.md](engine-result-contract-and-quality-gate.md)、[native_output_validation_and_quality.md](native-output-validation-and-quality.md)
- 插件入口与任务调度：[Extension_entry_point_and_job_controls.md](extension-entry-point-and-job-controls.md)
- 工作区清单与受管状态：[workspace_manifest_and_documentation_state.md](workspace-manifest-and-documentation-state.md)
- Python 引擎运行时与分析器：[Python_engine_runtime_and_analyzers.md](python-engine-runtime-and-analyzers.md)
- 构建、打包与配置：[Build,_packaging_and_configuration.md](build-packaging-and-configuration.md)