---
title: engine_3：原生引擎生产通道编排层
type: module
source_files:
  - lib/engine/native-run.js
  - lib/engine/native-state.js
  - lib/engine/openai-bridge.js
tags: []
generated_by: fsoft-native
fsoft_page: CodeWiki_Generation_Engine_Pipeline/engine_3.md
---
# engine_3：原生引擎生产通道编排层

`engine_3` 是 FSoft 原生引擎生产通道的**编排与状态层**，位于 `CodeWiki_Generation_Engine_Pipeline` 的中间环节，上承 `engine_2` 的环境校验、进程协议与契约校验，下接 `engine`/`engine_4` 的质量门、落地器与 Python 引擎入口。这一分组解决的核心问题是：**一次编译的终态由谁裁决**——引擎自报 `done` 不等于产物已入库，也不等于基线已可推进。

围绕这一问题，本分组由三个职责互补的子模块构成：

| 子模块 | 职责 | 一句话边界 |
| --- | --- | --- |
| [engine_3_native_run](engine-3-native-run.md) | `runNativeJob` 完整编译编排 | 把环境校验、增量决议、模型桥、引擎调用、质量门、落地器串成一条不可回退的直线，并合成终态 |
| [engine_3_native_state](engine-3-native-state.md) | 跨轮受管状态 | 决定「上一轮留下的图/树/metadata/文章」如何持久化、水合与采集，使组件级增量真正成立 |
| [engine_3_openai_bridge](engine-3-openai-bridge.md) | OpenAI ↔ DSH 纯转换层 | 无 I/O、无网络、无密钥的双向协议转换函数，是模型桥最容易出错的部分 |

## 模块架构

```mermaid
flowchart TB
  subgraph Host["宿主与配置"]
    JS["index.js / JobService<br/>调度与进度消费"]
    CFG["cordis.patch.yml / package.json<br/>provider、Python、超时配置"]
  end

  subgraph E3["engine_3 分组"]
    RUN["engine_3_native_run<br/>runNativeJob 编排与终态裁决"]
    STATE["engine_3_native_state<br/>受管状态水合/采集/账本"]
    BRIDGE["engine_3_openai_bridge<br/>OpenAI 与 DSH 纯转换"]
  end

  subgraph Up["上游契约与协议 (engine_2 / engine)"]
    MAN["manifest.js<br/>doctor / engine-lock"]
    CLI["client.js<br/>runEngine JSONL 协议"]
    CON["contract.js<br/>engineResult / engineProgress"]
    LBS["llm-bridge.js<br/>startLlmBridge 本地 HTTP"]
  end

  subgraph Eng["引擎与质量 (engine_4)"]
    PY["python/entry.py<br/>FSoft 原生引擎"]
    GATE["quality-gate.js<br/>gateNativeOutput"]
    APPLY["apply-plan.js<br/>applyNativeOutput"]
    CS["change-set.js<br/>四路变化集"]
  end

  subgraph Store["存储"]
    REPO[".codewiki/_native-state<br/>state.json + docs"]
    TMP["临时 docsDir<br/>每轮独立 job id"]
    META[".codewiki/_meta.yaml<br/>编译基线"]
  end

  JS -->|"注入 llm / config / signal"| RUN
  CFG -.-> JS
  RUN --> MAN
  RUN --> CS
  RUN --> CLI
  RUN --> LBS
  RUN --> GATE
  RUN --> APPLY
  RUN --> STATE
  CLI -->|"JSONL 进程协议"| PY
  LBS -->|"占位 key 本地端点"| PY
  LBS --> BRIDGE
  BRIDGE -->|"GenerateOptions 子集<br/>无 apiKey"| JS
  STATE -->|"hydrateDocsDir 复制"| TMP
  PY --> TMP
  TMP --> GATE
  TMP -->|"captureDocsDir"| STATE
  STATE -->|"extraFiles 同事务"| APPLY
  APPLY --> REPO
  APPLY --> META
  RUN -->|"settle：EngineResult"| CON
```

### 主链路与裁决顺序

```mermaid
flowchart TD
  A["生成请求到达<br/>runNativeJob"] --> B["环境与锁校验<br/>不一致即 failed，不跑引擎"]
  B --> C["增量决议<br/>change-set + 受管状态资格判定"]
  C --> D{"可增量?"}
  D -->|"UPDATE"| E["水合上一轮受管状态<br/>保留冻结计划时现场续跑"]
  D -->|"FULL"| F["记录 fallbackReason<br/>从零建图"]
  E --> G["工作区快照<br/>对齐内容与账本"]
  F --> G
  G --> H["模型桥 + 引擎调用<br/>onProgress 同步阶段"]
  H --> I["质量门 + 死链页校对<br/>校对后重判门"]
  I --> J["受管状态采集<br/>与文章同 pre-image"]
  J --> K["落地器事务<br/>写盘 / 索引 / 基线 / 提交"]
  K --> L["终态合成 weakest<br/>engine、gate、apply 取最弱"]
  L --> M["settle 统一出口<br/>契约硬校验 + 现场证据"]
```

## 贯穿分组的不变量

三条不变量同时约束三个子模块的行为，也是本层存在的理由：

1. **终态取「最弱一环」**：`engine` / `gate` / `apply` 的结论不允许相互洗白——引擎报 `done` 而质量门判 `partial`，终态就是 `partial`；落地器未完成落地，终态不许是 `done`；`failed` / `partial` / `cancelled` 一律不推进基线。
2. **只有完整成功才推进基线**：仅当引擎 `done`、质量门许可推进且状态无漂移时才把本轮采集的受管状态写成下一轮基线；未完整消化的变化由 `state.json` 的 `unconsumed` 携带到下一轮，绝不「丢变化」。
3. **凭证不落地**：真实 provider 凭证只存在于宿主侧，桥使用随机占位 key，转换层返回值永不包含 `apiKey`；占位 key 不落盘、不进日志。

此外，环境与锁不闭合（依赖漂移、`pip check` 未通过）直接判 `failed` 而不跑引擎，「先跑再发现环境漂了」会让用户拿到一批无意义的失败文章。

## 核心组件参考

- [engine_3_native_run](engine-3-native-run.md)：`runNativeJob` 完整编译编排——环境与锁校验、增量决议机制、工作区快照记账对齐、模型桥调用与用量口径、校对与质量门、受管状态事务、终态合成与结果结构。
- [engine_3_native_state](engine-3-native-state.md)：跨轮受管状态——`stateDocFiles` 路径清单与 `isUpdateEligible` 资格判定、`hydrateDocsDir` / `captureDocsDir` / `archiveDocsTree` 水合与留档、`mergeUnconsumed` 未消化变化合并、状态写入触发条件与漂移防线。
- [engine_3_openai_bridge](engine-3-openai-bridge.md)：`toLlmRequest` 请求方向映射、`chunksToCompletion` / `streamChunkToSse` / `sseFrame` 响应方向折叠与逐帧中转、`finishFailureToHttp` / `finishReasonToOpenAI` 错误与终止原因映射、`usageToOpenAI` 用量口径。

## 与相邻模块的边界

| 相关页面 | 边界 |
| --- | --- |
| [engine_2.md](engine-2.md) | 契约校验、进程协议客户端、环境与引擎锁、`startLlmBridge` 服务器层 |
| [engine.md](engine.md) | 写集落地与回滚、质量门与基线评估、变化集采集 |
| [engine_4.md](engine-4.md) | Python 引擎入口、校对与输出映射、通道熔断 |
| [CodeWiki_Generation_Engine_Pipeline.md](codewiki-generation-engine-pipeline.md) | 整条引擎流水线的上一级总览 |
| [Extension_UI,_Command_Controller,_and_Host_Integration.md](extension-ui-command-controller-and-host-integration.md) | `JobService` 调度、面板进度消费与宿主 `llm` 注入 |
| [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform.md](workspace-search-quality-and-vendored-fsoft-platform.md) | 质量门、工作区快照、TechDocs 读回与 vendored 平台工具 |