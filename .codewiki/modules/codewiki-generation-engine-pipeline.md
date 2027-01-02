---
title: CodeWiki_Generation_Engine_Pipeline 模块总览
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
tags: []
generated_by: fsoft-native
fsoft_page: CodeWiki_Generation_Engine_Pipeline.md
---
# CodeWiki_Generation_Engine_Pipeline 模块总览

`CodeWiki_Generation_Engine_Pipeline` 是 CodeWiki 原生编译流水线的核心执行层，负责把目标仓库的源码与文档变化，经由外部 FSoft Python 引擎编译、文章治理、质量门校验，最终以原子方式落盘为 `CodeWiki.md` 与 `.codewiki/` 产物。该模块不处理 UI 展示与命令调度，而是以可机读的契约将「变更采集 → 跨进程编译 → 产物校验 → 原子落地」四段职责解耦：任何失败都必须被如实陈述，不得把部分完成伪装成成功。

## 设计原则

- **结论不可回退**：环境诊断、增量决议、引擎结果、质量门与落地结果按顺序收敛，后续步骤不能提升前面步骤给出的终态；只有质量门可入库且落地提交成立时才允许报告 `done`，否则一律 `partial` 并附带契约化的 `blockers`。
- **裁决与记账分离**：引擎报 `done` 不等于交付完成，质量门与落地事务分别记录「是否允许入库」与「是否真的成立」。
- **单一边界与单一权威**：跨进程结果、环境指纹、产物映射、模型通道访问分别由固定模块裁定，避免宿主各消费方各自猜测。
- **状态与产物同事务**：受管状态、引擎锁与文章共享同一份写集、回滚与自动提交，保证跨轮增量凭据不会脱离提交。

## 架构总览

```mermaid
flowchart TB
  subgraph Host["宿主与上游编排"]
    IDX["index.js / JobService"]
    CFG["cordis.patch.yml 与配置"]
    RUN["engine_3_native_run<br/>native-run.js 编排与终态裁决"]
    STATE["engine_3_native_state<br/>跨轮受管状态"]
    CHANGE["engine_change_tracking<br/>四路变更集"]
  end

  subgraph Boundary["跨进程边界与翻译层"]
    CONTRACT["engine_2<br/>contract.js 契约词表"]
    MANIFEST["engine_2<br/>manifest.js 环境诊断与锁"]
    MAPPING["engine_2<br/>mapping.js 产物映射"]
    BRIDGE["engine_2 / engine_3<br/>llm-bridge.js 与 openai-bridge.js"]
    CLIENT["engine<br/>engine_protocol_client"]
  end

  subgraph Runtime["原生引擎运行层"]
    ENTRY["engine_4_entry_protocol<br/>entry.py 协议入口"]
    PATCH["engine_4_runtime_patches<br/>channel_breaker.py 通道熔断"]
    OUTPUT["engine_4_output_validation<br/>output.js / proofread.js / process-tree.js"]
    FSOFT["vendored FSoft Python 引擎<br/>graph / cluster / articles"]
  end

  subgraph Governance["治理与落地"]
    QUALITY["engine_article_governance<br/>inspectArticle / repairArticle"]
    APPLY["engine_apply_plan<br/>写盘、索引、基线、提交"]
    FS[".codewiki/ 与 CodeWiki.md"]
  end

  IDX --> RUN
  CFG -.-> RUN
  RUN --> CHANGE
  RUN --> STATE
  RUN --> MANIFEST
  RUN --> BRIDGE
  RUN --> CLIENT
  CLIENT -->|"stdin 单行 JSON 请求"| ENTRY
  ENTRY --> PATCH
  PATCH --> FSOFT
  FSOFT -->|"POST /v1/chat/completions"| BRIDGE
  FSOFT --> OUTPUT
  ENTRY -->|"stdout progress / result 帧"| CLIENT
  CLIENT --> CONTRACT
  OUTPUT --> MAPPING
  MAPPING --> RUN
  RUN --> QUALITY
  QUALITY --> APPLY
  STATE --> APPLY
  APPLY --> FS
```

## 核心组成

| 文档 | 对应实现 | 职责 |
| --- | --- | --- |
| [engine](engine.md) | `lib/change-set.js`、`lib/engine/client.js`、`lib/engine/apply-plan.js`、文章治理层 | 提供变更证据、进程协议读数与原子落地原语。子组件包括 [engine_change_tracking](engine-change-tracking.md)、[engine_protocol_client](engine-protocol-client.md)、[engine_article_governance](engine-article-governance.md)、[engine_apply_plan](engine-apply-plan.md) |
| [engine_2](engine-2.md) | `contract.js`、`llm-bridge.js`、`manifest.js`、`mapping.js` | 固定跨进程结果契约、宿主模型回环桥、环境指纹与锁、FSoft 产物到 CodeWiki 写集的映射 |
| [engine_3](engine-3.md) | `native-run.js`、`native-state.js`、`openai-bridge.js` | 编排一次完整编译并合成终态；把增量凭据持久化为跨轮受管状态。子组件包括 [engine_3_native_run](engine-3-native-run.md)、[engine_3_native_state](engine-3-native-state.md)、[engine_3_openai_bridge](engine-3-openai-bridge.md) |
| [engine_4](engine-4.md) | `entry.py`、`channel_breaker.py`、`output.js`、`proofread.js`、`process-tree.js` | 驱动原生 Python 引擎并回传进度；在模型通道异常时及时熔断；对产物事实采集、自洽校验并终止整棵进程树。子组件包括 [engine_4_entry_protocol](engine-4-entry-protocol.md)、[engine_4_runtime_patches](engine-4-runtime-patches.md)、[engine_4_output_validation](engine-4-output-validation.md) |

## 一次编译的协作主线

```mermaid
sequenceDiagram
  participant J as JobService
  participant N as native-run.js
  participant S as native-state.js
  participant C as client.js
  participant P as entry.py
  participant B as llm-bridge.js
  participant G as quality-gate.js
  participant A as apply-plan.js

  J->>N: runNativeJob 启动
  N->>N: doctor 与 engine-lock 校验
  N->>S: readState、isUpdateEligible、hydrateDocsDir
  N->>B: startLlmBridge 生成本机回环端点
  N->>C: runEngine(action 与 payload)
  C->>P: stdin 单行 JSON 请求
  P->>B: 请求模型通道
  B-->>P: OpenAI 兼容响应
  P-->>C: progress / result JSON-lines 帧
  C-->>N: 校验后的 EngineResult
  N->>G: gateNativeOutput 与文章契约检查
  G-->>N: report、defects 与 baselineEligible
  N->>S: captureDocsDir 生成新一轮状态
  N->>A: applyNativeOutput 提交写集
  A-->>N: applied、baseline、commit
  N-->>J: weakest 合成终态与判断依据
```

## 关键不变量

- **四路变更完整**：`committed`、`staged`、`unstaged`、`untracked` 必须合并采集；采集不全必须显式降级为 `full`，不得当作空变更。
- **协议破坏即失败**：缺少 `result`、`stage` 未登记、终态与 `blockers` / `error` 不匹配均视为契约破坏，不静默归一化。
- **凭证不可穿透**：模型桥只监听 `127.0.0.1` 随机端口并使用一次性占位 key，不读取宿主真实凭证，也不将 `Authorization` 或密钥写入日志。
- **质量门优先于引擎结论**：存在未映射页、缺失源文件、死链或文章契约错误时，不允许基线前移，也不允许报告 `done`。
- **落地原子性**：写盘、索引、基线与自动提交按固定次序执行；索引或基线失败回滚，提交失败不回滚，未提交成功不得报告 `done`。

## 相关文档

- 更广泛的上下文与宿主集成：[Extension_UI,_Command_Controller,_and_Host_Integration](extension-ui-command-controller-and-host-integration.md)
- 工作区搜索、质量门与随仓库引入的 FSoft 平台：[Workspace_Search,_Quality,_and_Vendored_FSoft_Platform](workspace-search-quality-and-vendored-fsoft-platform.md)