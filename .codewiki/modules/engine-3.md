---
title: engine_3 模块总览：原生引擎生产通道编排、跨轮受管状态与模型桥转换层
type: module
source_files:
  - lib/engine/native-run.js
  - lib/engine/native-state.js
  - lib/engine/openai-bridge.js
tags: []
generated_by: fsoft-native
fsoft_page: CodeWiki_Generation_Engine_Pipeline/engine_3.md
---
# engine_3 模块总览：原生引擎生产通道编排、跨轮受管状态与模型桥转换层

## 模块目的

`engine_3` 是 CodeWiki 生成引擎流水线中**阶段 3** 的分组，围绕「FSoft 原生 Python 引擎的生产通道」提供三件互为前提的能力：

1. **一次完整编译的编排与终态裁决**——`native-run.js::runNativeJob` 把环境校验（doctor + engine-lock）、增量决议、水合基线、模型桥、引擎调用、语义校对、质量门、受管状态采集与落地器串成一条**不可回退的裁决系**：`env → 增量决议 → 水合 → 引擎 → gate → index/baseline/commit`，任一步的结论都不能被后续步骤「提升」。
2. **跨轮受管状态**——`native-state.js` 把上游引擎真正需要上一轮遗留物（`module_tree.json`、`metadata.json`、`temp/dependency_graphs/*`、上一轮文章 `.md`）持久化到 `.codewiki/_native-state/`，并在下一轮**复制**回临时 `docsDir`，使组件级增量（rung 3）成立；同时以 `state.json` 记录消费范围、未消费变化、强制全量凭据与缺页修复凭据。
3. **OpenAI 协议的纯转换层**——`openai-bridge.js` 在本地 HTTP 桥（`llm-bridge.js`）与 DSH 宿主 `llm.stream` 之间做无 I/O、无密钥的双向函数转换，使插件「不保存也不传递密钥」的硬约束得以成立，并保证工具调用循环、缓存用量口径与错误语义不被破坏。

模块存在的核心理由是：引擎报 `done` 不等于交付完成。它把「环境是否可信、本轮该否增量、候选终态取最弱环节、什么条件下才允许推进基线」全部收敛到可注入、可测试、可审计的裁决点上，避免这些逻辑散落在数千行的宿主 `JobService` 里而持续退化。

## 架构总览

```mermaid
flowchart TB
  subgraph Host["宿主层"]
    IDX["index.js / JobService<br/>调度、进度消费与 llm 注入"]
  end

  subgraph E3["engine_3 分组（阶段 3）"]
    RUN["engine_3_native_run<br/>native-run.js: runNativeJob<br/>编排与终态裁决"]
    NS["engine_3_native_state<br/>native-state.js<br/>跨轮受管状态与增量资格"]
    OB["engine_3_openai_bridge<br/>openai-bridge.js<br/>OpenAI 与 DSH 协议纯转换"]
  end

  subgraph Neighbors["依赖的相邻模块"]
    E2["engine_2<br/>contract / client / manifest / llm-bridge"]
    ENG["engine<br/>apply-plan / quality-gate / change-set"]
    E4["engine_4<br/>entry.py / proofread / output / 熔断"]
    PLAT["Workspace_Search,_Quality,_and_Vendored_FSoft_Platform<br/>workspace-snapshot / techdocs"]
  end

  IDX -->|"注入 llm、config、signal"| RUN
  RUN -->|"readState / hydrateDocsDir / captureDocsDir"| NS
  RUN -->|"启动桥、同步阶段、读取统计"| E2
  E2 -->|"toLlmRequest、chunksToCompletion 等纯函数"| OB
  RUN -->|"runEngine 进程协议与契约校验"| E2
  RUN -->|"质量门、落地器、变化集"| ENG
  RUN -->|"拉起 Python 引擎、校对"| E4
  RUN -->|"工作区快照、TechDocs 读回"| PLAT
  RUN -->|"终态归一的 EngineResult"| IDX
```

### 核心组件与文档入口

| 组件文档 | 对应实现 | 职责定位 |
| --- | --- | --- |
| [engine_3_native_run](engine-3-native-run.md) | `lib/engine/native-run.js` | 单次编译编排层。负责 doctor/锁校验、增量决议（`full` 或 `update`）、水合与现场续跑、模型桥与 `runEngine` 调用、语义校对与质量门、受管状态采集、落地器事务，以及 `weakest(engine, gate, apply)` 终态合成与统一出口 `settle` |
| [engine_3_native_state](engine-3-native-state.md) | `lib/engine/native-state.js` | 跨轮受管状态层。负责 `stateDocFiles` 清单、`readState` 凭据校验、`isUpdateEligible` 资格判定、`hydrateDocsDir` 复制水合、`captureDocsDir` 采集、`archiveDocsTree` 原始树留档与 `mergeUnconsumed` 未消化变化合并 |
| [engine_3_openai_bridge](engine-3-openai-bridge.md) | `lib/engine/openai-bridge.js` | 协议转换层。负责 `toLlmRequest`（请求方向）、`chunksToCompletion`、`streamChunkToSse`、`finishReasonToOpenAI`、`finishFailureToHttp`、`usageToOpenAI` 与占位 key 正则 `PLACEHOLDER_KEY_PATTERN` |

三者的关系是「编排者 — 账本 — 通道零件」：`native-run` 决定**何时**读取与写入状态、**何时**启动桥；`native-state` 只管**怎样**持久化与水合；`openai-bridge` 只做**无副作用**的报文映射，服务器层 `startLlmBridge`（见 [engine_2](engine-2.md)）负责落成 `127.0.0.1` 的 HTTP 端点。

## 主流程时序

```mermaid
sequenceDiagram
  participant J as JobService
  participant N as runNativeJob
  participant S as native-state
  participant B as llm-bridge 与 openai-bridge
  participant E as entry.py
  participant G as quality-gate
  participant A as applyNativeOutput

  J->>N: runNativeJob(repoRoot, scope, deps, onProgress)
  N->>N: doctor 与 engine-lock 校验（不跑引擎即可失败）
  N->>S: readState、mergeUnconsumed、isUpdateEligible
  N->>S: hydrateDocsDir 复制基线状态到临时 docsDir（冻结增量计划且 resume 时保留现场）
  N->>B: startLlmBridge，生成一次性占位 key
  N->>E: runEngine(action=update 或 generate)
  E-->>N: 进度帧与 EngineResult（含 updateOutcome、artifacts）
  N->>B: 先读取 stats() 再 close()
  N->>G: gateNativeOutput 与死链源页 semantic 校对
  G-->>N: report（outcome、defects、canAdvanceBaseline）
  N->>S: captureDocsDir、buildStatePayload、stateFileItem
  N->>A: applyNativeOutput(extraFiles、deleteFiles、pruneRoots)
  A-->>N: 落地结果、基线推进与提交信息
  N-->>J: weakest 合成终态并附加现场证据
```

## 关键设计约束

| 约束 | 含义 | 保障位置 |
| --- | --- | --- |
| 环境不可信即失败 | `probe-failed`、指纹漂移、`pip check` 未通过一律 `failed(engine-deps + engine-missing)`，不降级到旧通道 | `native-run`（doctor + lock） |
| 引擎 `done` 不替代质量门 | 质量门判 `partial` 终态即 `partial`；落地器未完成则终态不许是 `done` | `native-run` 终态合成 |
| 未完整消化不推进基线 | `failed` / `cancelled` / `partial`、状态漂移、状态采集不完整一律保留上一轮基线，已写出的合格文章仍可交付 | `native-run` 与 `native-state` |
| 状态与文章同事务 | `.codewiki/_native-state/**` 作为 `extraFiles` 与文章共享 pre-image、回滚与自动提交，裁剪顺序为写盘之后再 index | `native-run` 与 `apply-plan` |
| 受管目录首段以 `_` 开头 | `.codewiki/_native-state/` 被 `cw index` 与 `isArticleProductPath` 跳过，避免文章重复收录 | `native-state` 目录约定 |
| 水合是复制而非移动 | 仓库内状态为下一轮权威，临时 `docsDir` 由引擎就地改写，两侧互不污染 | `native-state::hydrateDocsDir` |
| 不保存、不传递密钥 | 转换层返回值永不含 `apiKey`，占位 key 仅在进程环境传递 | `openai-bridge` 与 `llm-bridge` |
| 逐帧 SSE 不补结束帧 | `streamChunkToSse` 不补 `finish_reason`、不补 `[DONE]`，非终止 `finish.reason` 必须先转 HTTP 错误 | `openai-bridge` |
| 状态漂移必须自愈 | 引擎报 `no_change` 但组件级图漂移成立时写入 `forceFullReason`，下一轮强制全量 | `native-run` + `native-state::isUpdateEligible` |

## 与其他模块的边界

| 相邻页面 | 边界 |
| --- | --- |
| [engine_2](engine-2.md) | `contract.js` 契约校验、`client.js` 进程协议、`manifest.js` 环境与锁、`llm-bridge.js` HTTP 服务器层（调用本组的 `openai-bridge` 纯函数） |
| [engine](engine.md) | `apply-plan.js` 写集、回滚与落地，`quality-gate.js` 质量门与基线评估，`change-set.js` 四路变化集 |
| [engine_4](engine-4.md) | Python 引擎入口、`proofread.js`、`output.js` 与通道熔断阈值协同 |
| [Extension_UI,_Command_Controller,_and_Host_Integration](extension-ui-command-controller-and-host-integration.md) | `index.js` 的 `JobService` 调度、宿主 `llm` 注入、面板进度消费与配置项 |
| [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform](workspace-search-quality-and-vendored-fsoft-platform.md) | 工作区快照、TechDocs、质量门与 vendored FSoft 平台工具 |

配置与运行条件（`batchProvider`、`nativeEnginePython`、`nativeEngineTimeoutMs`、`autoCommit` 等）由宿主配置提供，环境准备脚本为仓库外的 `tools/fsoft-engine/setup-env.sh`；详细字段与排障清单见各组件文档的「配置与运行条件」「诊断速查」章节。