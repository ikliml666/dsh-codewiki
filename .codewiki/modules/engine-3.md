---
title: engine_3：原生引擎生产通道（编排、跨轮状态、模型协议转换）
type: module
source_files:
  - lib/engine/native-run.js
  - lib/engine/native-state.js
  - lib/engine/openai-bridge.js
tags: []
generated_by: fsoft-native
fsoft_page: CodeWiki_Generation_Engine_Pipeline/engine_3.md
---
# engine_3：原生引擎生产通道（编排、跨轮状态、模型协议转换）

## 模块定位

`engine_3` 是 CodeWiki 生成引擎流水线中**原生（FSoft Python）引擎生产通道**的核心分组，承担「一次编译从环境校验到产物入库」的全部裁决与支撑职责。它把宿主 `JobService` 中数千行的调度逻辑与三类强内聚的能力拆开，使「终态到底由谁裁决」不再模糊：

| 核心组件 | 文件 | 职责 |
| --- | --- | --- |
| [engine_3_native_run](engine-3-native-run.md) | `lib/engine/native-run.js` | **单次完整编译编排与终态裁决**：`env`（doctor + engine-lock）→ 增量决议 → 水合 docs → 引擎（`full` 或 `update`）→ 质量门 → 受管状态采集 → 落地提交，并以 `weakest` 合成不可回退的终态 |
| [engine_3_native_state](engine-3-native-state.md) | `lib/engine/native-state.js` | **跨轮受管状态层**：把引擎增量必需的 `module_tree.json`、依赖图、`metadata.json` 与上一轮文章持久化到 `.codewiki/_native-state/`，并在下一轮水合回临时 `docsDir`，同时维护 `state.json` 账本与未消费变化 |
| [engine_3_openai_bridge](engine-3-openai-bridge.md) | `lib/engine/openai-bridge.js` | **OpenAI-compatible 与 DSH LLM 的纯转换层**：请求体映射、StreamChunk 折叠、SSE 逐帧中转、错误与 finish_reason 映射，全程无 I/O、无密钥 |

这三者的共同目标，是让上游 FSoft 原生引擎在**不持有用户凭证、不污染仓库、不掩盖失败**的前提下，稳定地完成组件级增量编译。0.14.0 修复的正是「引擎报 `done` 就算完成，而产物根本没入库」这类缺陷，因此本分组把「裁决」提升为一等职责：每一步的结论都不能被下一步改写，环境漂移、质量门 `partial`、落地器回滚都不会被后续步骤掩盖成成功。

## 架构总览

```mermaid
flowchart TB
  subgraph Host["宿主与调度层"]
    UI["index.js / JobService<br/>调度与进度消费"]
  end

  subgraph E3["engine_3：原生引擎生产通道"]
    RUN["engine_3_native_run<br/>runNativeJob 编排与终态裁决"]
    ST["engine_3_native_state<br/>跨轮受管状态与账本"]
    OB["engine_3_openai_bridge<br/>OpenAI 协议纯转换"]
  end

  subgraph E2["engine_2：契约与环境"]
    CT["contract.js<br/>engineResult / engineProgress"]
    CL["client.js<br/>runEngine 进程协议"]
    LB["llm-bridge.js<br/>startLlmBridge 本地 HTTP"]
    MF["manifest.js<br/>doctor / buildLockBody"]
  end

  subgraph E1["engine：落地与门禁"]
    AP["apply-plan.js<br/>applyNativeOutput"]
    GT["quality-gate.js<br/>gateNativeOutput"]
  end

  subgraph Native["原生引擎"]
    ENT["python/entry.py<br/>FSoft 引擎"]
  end

  subgraph Store["存储"]
    NSD[".codewiki/_native-state/<br/>state.json + docs/"]
    TMP["临时 docsDir"]
  end

  UI -->|"注入 llm / config / signal"| RUN
  RUN --> MF
  RUN --> CL
  RUN --> LB
  RUN --> GT
  RUN --> AP
  RUN --> CT
  RUN --> ST
  ST -->|"hydrateDocsDir 复制"| TMP
  TMP -->|"captureDocsDir 采集"| ST
  ST --> NSD
  LB --> OB
  LB -->|"占位 key 本地 HTTP"| ENT
  CL -->|"JSONL 进程协议"| ENT
  ENT --> TMP
  TMP --> GT
  GT --> AP
  AP -->|"extraFiles + pruneRoots 同事务"| NSD
  RUN -->|"归一化 EngineResult"| UI
```

## 单轮协作时序

```mermaid
sequenceDiagram
  participant H as JobService
  participant N as runNativeJob
  participant S as native-state
  participant B as startLlmBridge / openai-bridge
  participant E as entry.py
  participant A as applyNativeOutput

  H->>N: runNativeJob(repoRoot, scope, deps)
  N->>N: doctor + engine-lock 校验（漂移即 failed，不跑引擎）
  N->>S: readState / mergeUnconsumed / isUpdateEligible
  N->>S: hydrateDocsDir(overwrite:true) 或保留冻结现场续跑
  N->>B: startLlmBridge(llm, provider, model, emptyStreakLimit)
  N->>E: runEngine(action=update|generate)
  E->>B: POST /v1/chat/completions（占位 key）
  B-->>E: chat.completion JSON 或 SSE 帧
  E-->>N: EngineResult + updateOutcome
  N->>B: stats() 然后 close()
  N->>N: archiveDocsTree 原始树留档 → 校对 → 质量门
  N->>S: captureDocsDir / buildStatePayload / stateFileItem
  N->>A: applyNativeOutput(advanceBaseline, extraFiles, deleteFiles)
  A-->>N: 写盘 / 索引 / 基线 / 提交结果
  N-->>H: 归一化 EngineResult（最弱环节终态 + 现场证据）
```

## 关键不变量

1. **环境不闭合就不跑引擎**：`probe-failed`、指纹漂移、`pip check` 未通过一律判 `failed`（`engine-missing` 或 `engine-deps`），不降级到旧通道、不自动装包。
2. **引擎 `done` 不能替代质量门**：门判 `partial`，终态即 `partial`；落地器 `partial` 或 `failed` 时终态不许是 `done`。
3. **只有完整成功才推进基线**：`partial`、`failed`、`cancelled` 与状态漂移轮一律保留上一轮受管状态，仅交付已写文章；`state.json` 与文章共享同一份 pre-image、同一次回滚、同一个提交。
4. **水合是复制而非移动**：仓库内 `.codewiki/_native-state/` 是下一轮权威，临时 `docsDir` 是引擎写盘目标，任何一侧被写坏都不影响另一侧；受管目录首段以 `_` 开头，被 `cw index` 与落地器一并跳过。
5. **增量由证据决定**：`rung`、变化集、基线提交、受管文件完整性、引擎版本任一不成立都显式退全量并记 `fallbackReason`，绝不「假装 clean」。
6. **凭证不出宿主**：桥只在进程环境传递随机占位 key，`toLlmRequest` 返回值永不含 `apiKey`，错误响应也不回显收到的 key。

## 与其他模块的边界

| 模块页面 | 边界 |
| --- | --- |
| [engine_3_native_run](engine-3-native-run.md) | 编排层：决定何时校验、何时水合、何时采集、何时落地，并合成终态 |
| [engine_3_native_state](engine-3-native-state.md) | 状态层：受管文件清单、资格判定、水合与采集、原始树留档、未消化变化合并 |
| [engine_3_openai_bridge](engine-3-openai-bridge.md) | 纯转换层：协议映射与错误语义，不持有连接、密钥或状态 |
| [engine_2.md](engine-2.md) | `contract.js` 契约校验、`client.js` 进程协议、`manifest.js` 环境与锁、`llm-bridge.js` 服务器层、`mapping.js` |
| [engine.md](engine.md) | `apply-plan.js` 写集/回滚/落地、`quality-gate.js` 门与基线评估、`change-set.js` |
| [engine_4.md](engine-4.md) | `proofread.js`、`output.js`、Python 引擎入口与通道熔断 |
| [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform.md](workspace-search-quality-and-vendored-fsoft-platform.md) | 质量门、工作区快照、TechDocs、搜索与 vendored 平台工具 |
| [Extension_UI,_Command_Controller,_and_Host_Integration.md](extension-ui-command-controller-and-host-integration.md) | `index.js` JobService 调度、面板进度消费与宿主 `llm` 服务注入 |
| [CodeWiki_Generation_Engine_Pipeline.md](codewiki-generation-engine-pipeline.md) | 整条生成引擎流水线的阶段总览 |