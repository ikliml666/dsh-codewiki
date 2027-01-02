---
title: CodeWiki 生成引擎流水线总览
type: module
source_files:
  - lib/article-contract.js
  - lib/article-repair.js
  - lib/change-set.js
  - lib/compiled-wiki.js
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
  - lib/engine/python/channel_breaker.py
  - lib/engine/python/entry.py
  - lib/engine/python/fsoft_runtime.py
  - lib/engine/python/context_budget.py
  - lib/engine/python/leaf_progress_guard.py
tags: []
generated_by: fsoft-native
fsoft_page: CodeWiki_Generation_Engine_Pipeline.md
---
# CodeWiki 生成引擎流水线总览

`CodeWiki_Generation_Engine_Pipeline` 是 CodeWiki 生成引擎的编排与落地流水线，位于宿主插件 [Extension_UI,_Command_Controller,_and_Host_Integration.md](extension-ui-command-controller-and-host-integration.md) 与上游平台 [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform.md](workspace-search-quality-and-vendored-fsoft-platform.md) 之间。它把 git 变更、环境指纹、FSoft 原生 Python 引擎输出、质量门报告和跨轮受管状态统一收敛为可回滚、可推进基线的 `.codewiki/` 写集与 `CodeWiki.md` 入口页。

## 目的与核心不变量

该流水线围绕以下硬不变量组织：

1. **变化不能丢**：`lib/change-set.js` 合并 committed / staged / unstaged / untracked 四路改动，采集不全时显式给出 `state` 与 `fallback='full'`，不假装 clean。
2. **坏文章不能静默入库**：`lib/article-contract.js`、`lib/article-repair.js`、`quality-gate.js` 与 `lib/engine/apply-plan.js` 共用文章契约口径；只有内容本身是模型输出泄漏时才判删。
3. **入库必须成立且原子**：`lib/engine/client.js` 以 JSON-lines 协议与 `result` 消息作为语义权威；`lib/engine/apply-plan.js` 以预快照 + 回滚保证写盘、索引与基线一致，自动提交失败不回滚产物，只记 `commit-failed` 并将终态降为 `partial`。
4. **终态从严、基线谨慎**：`lib/engine/native-run.js::runNativeJob` 按最弱一环合成终态，权重为 `cancelled < failed < partial < done`；`failed`、`cancelled`、`partial` 一律不推进基线，未消化变化留到下一轮。
5. **凭证与模型通道安全**：`lib/engine/llm-bridge.js` 仅绑定 `127.0.0.1` 随机端口并使用占位 key，不读凭证文件、不转发 `Authorization`；连续空产出或上游失败时返回 `400 empty_response_breaker`。

## 架构总览

```mermaid
flowchart TB
  subgraph Host["宿主插件 index.js"]
    H1["配置与命令入口"]
    H2["JobService 调度"]
  end

  subgraph Pipeline["CodeWiki_Generation_Engine_Pipeline"]
    E3["engine_3.md<br/>native-run.js 裁决链"]
    E1["engine.md<br/>change-set.js / client.js / apply-plan.js"]
    E2["engine_2.md<br/>contract.js / llm-bridge.js / manifest.js / mapping.js"]
    E4["engine_4.md<br/>entry.py / output.js / proofread.js / process-tree.js"]
  end

  subgraph Adjacent["协作边界"]
    GW["quality-gate.js"]
    CW["cw index / cw meta update"]
    GIT["git commit"]
  end

  H1 --> H2
  H2 --> E3
  E3 --> E1
  E3 --> E2
  E3 --> GW
  E1 <-->|"JSON-lines 协议"| E4
  E4 -->|"/v1/chat/completions"| E2
  E2 -->|"OpenAI 响应或 SSE"| E4
  GW -->|"report"| E1
  E1 -->|"cw index / cw meta update"| CW
  E1 -->|"提交产物"| GIT
```

## 端到端协作时序

```mermaid
sequenceDiagram
  participant Host as "index.js 宿主"
  participant Run as "native-run.js"
  participant Client as "client.js"
  participant Entry as "entry.py"
  participant Bridge as "llm-bridge.js"
  participant Gate as "quality-gate.js"
  participant Apply as "apply-plan.js"

  Host->>Run: runNativeJob(repoRoot, scope, deps)
  Run->>Run: doctor 环境与锁校验
  Run->>Client: runEngine(action=generate/update, payload)
  Client->>Entry: spawn + 单行请求 JSON
  Entry->>Bridge: /v1/chat/completions
  Bridge-->>Entry: OpenAI 响应或 SSE
  Entry-->>Client: hello / progress / result(JSON-lines)
  Client-->>Run: EngineResult
  Run->>Gate: gateNativeOutput 与 proofreadPages 后重判
  Gate-->>Run: report
  Run->>Apply: applyNativeOutput(report, extraFiles, advanceBaseline)
  Apply-->>Run: ApplyResult
  Run-->>Host: 严格终态与现场证据
```

## 核心组件文档

| 文档 | 覆盖结构 | 核心职责 |
| --- | --- | --- |
| [engine.md](engine.md) | `engine_article_governance`、`engine_change_tracking`、`engine_apply_plan`、`engine_protocol_client` | 四路 git 变更采集、文章契约与修复、Node ↔ Python JSON-lines 协议客户端、原生产物预快照与原子落地 |
| [engine_2.md](engine-2.md) | `lib\engine\contract.js`、`lib\engine\llm-bridge.js`、`lib\engine\manifest.js`、`lib\engine\mapping.js` | 跨进程结果 / 进度 / 错误契约、本机 loopback 模型桥、环境诊断与 `.codewiki/engine-lock.json`、FSoft docs 到写集描述映射 |
| [engine_3.md](engine-3.md) | `engine_3_native_run`、`engine_3_native_state`、`engine_3_openai_bridge` | `runNativeJob` 裁决链、`.codewiki/_native-state/` 跨轮受管状态、OpenAI-compatible ↔ DSH LLM 纯转换 |
| [engine_4.md](engine-4.md) | `engine_4_output_validation`、`engine_4_runtime_patches`、`engine_4_entry_protocol` | 产物自洽性校验与死链校对、受管进程树终止、Python `entry.py` 协议入口、模型通道熔断与增量叶子并行补丁 |

## 相邻协作边界

宿主命令、配置与面板由 [Extension_UI,_Command_Controller,_and_Host_Integration.md](extension-ui-command-controller-and-host-integration.md) 提供；质量门、工作区快照、搜索与索引由 [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform.md](workspace-search-quality-and-vendored-fsoft-platform.md) 及 [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md](engine-5.md) 提供。