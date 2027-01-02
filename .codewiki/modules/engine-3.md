---
title: engine_3
type: module
source_files:
  - lib/engine/native-run.js
  - lib/engine/native-state.js
  - lib/engine/openai-bridge.js
tags: []
generated_by: fsoft-native
fsoft_page: CodeWiki_Generation_Engine_Pipeline/engine_3.md
---
## 用途

`engine_3` 是 CodeWiki 生成引擎流水线中的原生引擎生产通道分组，对应仓库结构中被标记为 `is_target_for_overview_generation: true` 的目标模块。它将一次编译从环境检查到最终交付的裁决链固定下来：`env(doctor + engine-lock)` → 增量决议与受管状态水合或现场续跑 → `startLlmBridge` 与 `runEngine` → `gateNativeOutput` → `applyNativeOutput` → `settle` 归一 `EngineResult`。

该分组由三个子模块组成：`engine_3_native_run` 负责生产通道编排与终态裁决，`engine_3_native_state` 负责跨轮受管状态持久化与水合，`engine_3_openai_bridge` 负责 OpenAI-compatible 协议与 DSH 协议之间的纯转换。

## 架构

图 1：`engine_3` 组成与外部依赖

```mermaid
flowchart TB
  subgraph Host["宿主层"]
    JS["index.js / JobService<br/>调度与进度消费"]
  end

  subgraph E3["engine_3 核心"]
    RUN["engine_3_native_run<br/>runNativeJob<br/>编排与终态裁决"]
    STATE["engine_3_native_state<br/>native-state.js<br/>跨轮受管状态"]
    BRIDGEBASE["engine_3_openai_bridge<br/>openai-bridge.js::base<br/>OpenAI 与 DSH 纯转换"]
  end

  subgraph Server["服务器层"]
    LB["engine_2<br/>llm-bridge.js::startLlmBridge<br/>本地 HTTP 占位 key 与 llm.stream"]
  end

  subgraph EngineAndLand["引擎、质量门与落地层"]
    PY["python/entry.py<br/>FSoft 原生引擎"]
    GATE["quality-gate.js<br/>gateNativeOutput"]
    APPLY["apply-plan.js<br/>applyNativeOutput"]
    REPO[".codewiki/_native-state<br/>state.json 与 docs/"]
  end

  JS -->|"注入 llm/config/signal"| RUN
  RUN <-->|"readState / isUpdateEligible / hydrateDocsDir / captureDocsDir"| STATE
  STATE -->|"读写 state.json 与 docs/"| REPO
  RUN -->|"启动桥、同步阶段并读取 stats"| LB
  LB -->|"调用纯转换函数"| BRIDGEBASE
  LB -->|"url 与 placeholderKey 注入引擎 env"| PY
  RUN -->|"runEngine JSONL 进程协议"| PY
  PY -->|"OpenAI-compatible HTTP 请求"| LB
  RUN --> GATE
  GATE --> APPLY
  RUN --> APPLY
  APPLY -->|"extraFiles 与 pruneRoots 同事务"| REPO
```

## 主流程与裁决链

图 2：`runNativeJob` 正常主链

```mermaid
flowchart TD
  A["环境与锁校验<br/>doctor + engine-lock"] --> B["增量决议<br/>change-set + native-state"]
  B --> C{"resolution?"}
  C -->|"UPDATE"| D["水合或现场续跑 docs"]
  C -->|"FULL"| E["记录 fallbackReason"]
  D --> F["工作区快照<br/>createWorkspaceSnapshot"]
  E --> F
  F --> G["startLlmBridge + runEngine"]
  G --> H["archiveDocsTree<br/>原始树留档"]
  H --> I["gateNativeOutput<br/>必要时死链源页校对并重判门"]
  I --> J["采集受管状态与写集<br/>persistState / lock / TechDocs / 存量页清理"]
  J --> K["applyNativeOutput<br/>写盘、索引、基线、提交"]
  K --> L["weakest 合成终态<br/>settle 归一 EngineResult"]
```

关键不变量包括：

- 锁不一致或依赖不闭合时直接 `failed`，不启动引擎。
- 引擎 `done` 不能替代质量门；落地器 `partial` / `failed` 时终态不能是 `done`。
- `failed` / `cancelled` / `partial` 一律不推进基线；只有真实组件级增量或合法 `no_change` 且 gate/apply 均 `done` 才推进。
- 终态由 `weakest(engine, gate, apply)` 合成，所有分支统一经 `settle` 按 `engineResult` 契约归一化。
- 取消是终态；若落地事务已完成，则按真实结果收尾。

## 核心组件文档

| 文档 | 核心组件 | 职责 |
| --- | --- | --- |
| [engine_3_native_run.md](engine-3-native-run.md) | `runNativeJob`、`settle`、`RANK` / `weakest` | 单次完整编译编排、依赖注入、环境与锁校验、增量决议、模型桥启动、质量门与落地器接线、终态裁决 |
| [engine_3_native_state.md](engine-3-native-state.md) | `stateDocFiles`、`readState`、`isUpdateEligible`、`hydrateDocsDir`、`captureDocsDir`、`mergeUnconsumed` | `.codewiki/_native-state/` 跨轮受管状态、水合与采集、未消化变化合并、增量资格判定 |
| [engine_3_openai_bridge.md](engine-3-openai-bridge.md) | `toLlmRequest`、`chunksToCompletion`、`streamChunkToSse`、`finishFailureToHttp`、`finishReasonToOpenAI`、`sseFrame` | OpenAI-compatible 请求体与 DSH `GenerateOptions` 的双向纯转换、错误映射与 SSE 帧构造 |