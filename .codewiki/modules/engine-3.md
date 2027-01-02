---
title: engine_3 模块概览
type: module
source_files:
  - lib/engine/native-run.js
  - lib/engine/native-state.js
  - lib/engine/openai-bridge.js
tags: []
generated_by: fsoft-native
fsoft_page: CodeWiki_Generation_Engine_Pipeline/engine_3.md
---
# engine_3 模块概览

## 目的与职责边界

`engine_3` 是 `CodeWiki_Generation_Engine_Pipeline` 中围绕 FSoft 原生引擎生产通道的核心分组，由三个相互协作的子模块组成：`engine_3_native_run` 负责单次完整编译编排与不可回退的终态裁决；`engine_3_native_state` 负责跨轮受管状态与组件级增量底座；`engine_3_openai_bridge` 负责 OpenAI-compatible 协议与 DSH LLM 协议之间的纯转换。

该模块的设计重点是让「一次编译到底由谁裁决」保持明确：锁不一致或依赖不闭合时直接 `failed` 且不跑引擎；引擎 `done` 不能替代质量门与落地器结论；`partial` / `failed` / `cancelled` 一律不推进基线。跨轮状态与文章共享同一个 pre-image、同一次回滚、同一个自动提交，避免图、模块树、metadata 与文章脱节。

## 架构总览

```mermaid
flowchart TB
  subgraph Host["宿主与相邻模块"]
    H1["index.js / JobService<br/>调度、进度与配置注入"]
    H2["engine_2<br/>契约、进程协议、环境锁与 llm-bridge.js"]
    H3["engine_4 / engine<br/>Python 引擎入口、质量门、落地器"]
  end

  subgraph E3["engine_3 模块"]
    NR["engine_3_native_run.md<br/>runNativeJob<br/>单次完整编译编排与终态裁决"]
    NS["engine_3_native_state.md<br/>native-state.js<br/>跨轮受管状态与增量底座"]
    OB["engine_3_openai_bridge.md<br/>openai-bridge.js::base<br/>OpenAI-compatible ↔ DSH LLM 纯转换"]
  end

  subgraph Storage["状态与产物"]
    ST[".codewiki/_native-state<br/>state.json + docs"]
    TMP["临时 docsDir<br/>每轮独立 job id"]
    RAW["仓库外 rawTreeRoot<br/>原始树留档"]
  end

  H1 -->|"注入 llm/config/signal"| NR
  NR -->|"readState / hydrateDocsDir / captureDocsDir"| NS
  NS <-->|"复制到临时目录 / 采集写集"| TMP
  NR -->|"startLlmBridge / runEngine"| H2
  H2 -->|"toLlmRequest / chunksToCompletion / streamChunkToSse"| OB
  OB -->|"GenerateOptions 子集<br/>无 apiKey"| H2
  NR -->|"gate / apply / proofread"| H3
  NR -->|"archiveDocsTree"| RAW
  H3 -->|"extraFiles + pruneRoots 同事务"| ST
```

`engine_3_native_run` 处在编排中心，所有外部依赖均可通过 `deps` 注入；`engine_3_native_state` 以 `.codewiki/_native-state` 保存 `state.json` 与 `docs`，水合是复制而不是移动；`engine_3_openai_bridge` 无 I/O、无网络、无密钥，真实 HTTP 服务由相邻 `engine_2` 中的 `lib/engine/llm-bridge.js::startLlmBridge` 承载。

## 主裁决链

```mermaid
flowchart TD
  A["env<br/>doctor + engine-lock"] --> B{"锁校验与依赖闭合?"}
  B -->|"否"| F["settle: failed<br/>不跑引擎"]
  B -->|"是"| C["增量决议<br/>change-set + native-state"]
  C --> D{"resume 且 docsDir 有冻结增量计划?"}
  D -->|"是"| E["effectiveResume = true<br/>保留现场并跳过水合与预检"]
  D -->|"否"| G["hydrateDocsDir overwrite:true<br/>清陈页与完整性检查"]
  E --> H["createWorkspaceSnapshot<br/>startLlmBridge + runEngineImpl"]
  G --> H
  H --> I["archiveDocsTree<br/>proofreadPages<br/>gateNativeOutput"]
  I --> J["captureDocsDir / buildStatePayload<br/>组装 lock / TechDocs / deleteFiles"]
  J --> K["applyNativeOutput<br/>写盘 / cw index / 基线 / 提交"]
  K --> L["weakest(engine, gate, apply)<br/>settle 统一出口"]
```

这条链路把环境探测、增量决议、模型桥、引擎执行、校对与质量门、受管状态采集、落地器事务和最终 `engineResult` 归一化串成一条直线；最终终态由 `weakest(engine, gate, apply)` 合成，任何后续步骤都不能提升前序步骤的失败或降级结论。

## 核心组件文档

| 组件 | 文档 | 职责 |
| --- | --- | --- |
| `engine_3_native_run` | [engine_3_native_run.md](engine-3-native-run.md) | 生产通道单次完整编译编排层，核心导出 `runNativeJob`，负责锁校验、增量决议、桥与引擎调用、质量门、落地器与终态合成 |
| `engine_3_native_state` | [engine_3_native_state.md](engine-3-native-state.md) | 跨轮受管状态层，核心组件 `stateDocFiles`，负责 `state.json`、依赖图、模块树、metadata 与文章副本的持久化、水合、采集和 `mergeUnconsumed` |
| `engine_3_openai_bridge` | [engine_3_openai_bridge.md](engine-3-openai-bridge.md) | OpenAI-compatible ↔ DSH LLM 纯转换层，负责 `toLlmRequest`、`chunksToCompletion`、`streamChunkToSse`、`finishFailureToHttp`、`finishReasonToOpenAI` 与 `sseFrame` |