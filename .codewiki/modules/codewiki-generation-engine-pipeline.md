---
title: CodeWiki 生成引擎流水线（CodeWiki_Generation_Engine_Pipeline）总览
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
# CodeWiki 生成引擎流水线（CodeWiki_Generation_Engine_Pipeline）总览

`CodeWiki_Generation_Engine_Pipeline` 是 dsh-codewiki 插件中把「一次 Wiki 编译」从环境校验推进到产物入库的完整引擎链路。它对接 FSoft 原生 Python 引擎（`CLIDocumentationGenerator`），在 Node 宿主与 Python 引擎之间架起唯一的进程边界与模型边界，并把整条链路上最容易失真的环节——变更采集、协议终态、模型通道、文章质量、写盘事务——收敛为可机读、可回滚、可证伪的结论。

模块的核心目标是消除「静默乐观」：采集不全不得当成没有变化，引擎已死不得当成仍在写作，文章格式损坏不得继续入库，索引或基线失败不得留下脏库。因此每一层都显式输出证据与降级信号（`ok`、`fallback`、`blockers`、`problems`、`updateOutcome`），终态由最弱环节裁决，不允许后续步骤把 `partial` 或 `failed` 洗成 `done`。

## 模块架构

```mermaid
flowchart TB
  subgraph HOST["宿主与编排层"]
    UI["Extension_UI / Command Controller<br/>JobService 调度与进度消费"]
  end

  subgraph PIPE["CodeWiki_Generation_Engine_Pipeline"]
    subgraph E1["engine 控制与落地层"]
      CS["engine_change_tracking<br/>只读 git 四路变更采集"]
      PC["engine_protocol_client<br/>JSON-lines 协议客户端"]
      AG["engine_article_governance<br/>文章契约与存量治理"]
      AP["engine_apply_plan<br/>原子写盘 / 索引 / 基线 / 提交"]
    end
    subgraph E2["engine_2 边界与翻译层"]
      CT["contract<br/>结果 / 进度 / 错误契约"]
      LB["llm-bridge<br/>本机 loopback 模型桥"]
      MF["manifest<br/>环境指纹与 engine-lock"]
      MP["mapping<br/>FSoft docs 到写集描述"]
    end
    subgraph E3["engine_3 原生引擎生产通道"]
      NR["engine_3_native_run<br/>单轮编排与终态裁决"]
      NS["engine_3_native_state<br/>跨轮受管状态与账本"]
      OB["engine_3_openai_bridge<br/>OpenAI 协议纯转换"]
    end
    subgraph E4["engine_4 运行期护栏"]
      OUT["output / proofread<br/>产物校验与死链修复"]
      PT["process-tree<br/>进程树终止"]
      GUARD["channel_breaker / context_budget / leaf_progress_guard<br/>进程内熔断与预算护栏"]
    end
  end

  subgraph EXT["相邻组件与外部依赖"]
    QG["engine_5 quality-gate 质量门"]
    PY["FSoft Python 引擎 entry.py"]
    CW["cw CLI 与 git CLI"]
    FS[".codewiki/ 与 CodeWiki.md"]
  end

  UI -->|"runNativeJob 调度"| NR
  NR -->|"doctor / buildLockBody"| MF
  NR -->|"增量决议"| CS
  CS -->|"ChangeSet"| NR
  NR -->|"hydrate / capture"| NS
  NR -->|"startLlmBridge"| LB
  LB --> OB
  OB -->|"宿主 llm.stream"| UI
  NR -->|"runEngine 请求"| PC
  PC <-->|"stdin 请求 / stdout JSONL"| PY
  LB -->|"占位 key 的 chat/completions"| PY
  PY --> GUARD
  PY -->|"docs 树"| OUT
  PC -->|"取消时杀整树"| PT
  PT --> PY
  OUT -->|"problems"| QG
  QG -->|"契约检查与修复"| AG
  QG -->|"gate report"| AP
  MP -->|"写集描述"| QG
  AP -->|"存量体检"| AG
  AP -->|"原子写盘 / 删除"| FS
  AP -->|"cw index / cw meta update / git commit"| CW
  CT -.->|"词汇表"| PC
  CT -.->|"终态不变式"| NR
```

## 一次编译的推进链路

```mermaid
flowchart LR
  S1["环境校验<br/>doctor + engine-lock"] --> S2["增量决议与水合<br/>native-state / ChangeSet"]
  S2 --> S3["引擎执行<br/>client 协议 + 模型桥"]
  S3 --> S4["产物校验与校对<br/>output / proofread"]
  S4 --> S5["质量门<br/>quality-gate + 文章契约"]
  S5 --> S6["受管状态采集<br/>原始树留档"]
  S6 --> S7["原子落地<br/>写盘 / 索引 / 基线 / 提交"]
  S7 --> S8["终态归一<br/>取最弱环节结论"]
```

关键不变量贯穿整条链路：

1. **环境不闭合就不跑引擎**：指纹漂移、依赖未闭合、上游源码锁不一致一律判 `failed`，不降级、不自动装包。
2. **引擎 `done` 不能替代质量门**：门判 `partial` 则终态即 `partial`；落地器回滚或提交失败时终态不得是 `done`。
3. **只有完整成功才推进基线**：增量资格由变化集、基线提交、受管文件完整性与引擎版本共同决定，任一不成立就显式退全量并记 `fallbackReason`。
4. **凭证不出宿主**：Python 引擎只拿到随机占位 key，真实凭证仅存在于宿主 `llm` 服务内部；桥不读凭证文件、不转发 `Authorization`、不记录正文与 key。
5. **事务性落地**：写集、删除集、受管状态与 `engine-lock` 共享同一份 pre-image 与回滚机制，索引或基线失败整体还原。

## 核心组件文档

| 组件文档 | 覆盖范围 |
| --- | --- |
| [engine](engine.md) | 控制与落地总览：变更采集、协议客户端、文章治理与事务落地四个子页的协作关系 |
| [engine_change_tracking](engine-change-tracking.md) | 只读 `git` 的四路变更采集、路径归一与降级矩阵 |
| [engine_protocol_client](engine-protocol-client.md) | Node 与 Python 引擎的 JSON-lines 协议、超时 / 静默判断、取消与终态裁决 |
| [engine_article_governance](engine-article-governance.md) | 文章契约检查、围栏修复、存量文章「先修再删」判据与编译产物存在性检测 |
| [engine_apply_plan](engine-apply-plan.md) | `applyNativeOutput` 事务主流程、写集封闭、pre-image 快照、回滚与提交校验 |
| [engine_2](engine-2.md) | 跨进程契约、宿主模型回路桥、环境指纹与产物映射四件边界设施 |
| [engine_3](engine-3.md) | 原生引擎生产通道：编排与终态裁决、跨轮受管状态、模型协议纯转换 |
| [engine_3_native_run](engine-3-native-run.md) | `runNativeJob` 单轮完整编排：校验、水合、执行、门禁、采集、落地与终态合成 |
| [engine_3_native_state](engine-3-native-state.md) | `.codewiki/_native-state/` 受管状态、增量资格判定、水合与采集、未消费变化 |
| [engine_3_openai_bridge](engine-3-openai-bridge.md) | OpenAI-compatible 请求 / 响应 / SSE 与宿主 `llm.stream` 的无 I/O 转换 |
| [engine_4](engine-4.md) | 引擎运行期护栏：Node 侧产物校验与进程树治理、Python 侧协议入口与进程内熔断 |
| [engine_4_engine](engine-4-engine.md) | `output.js` / `proofread.js` / `process-tree.js` 与 `entry.py`、`channel_breaker.py`、`context_budget.py` |
| [engine_4_engine_2](engine-4-engine-2.md) | 跨任务叶子断点仓库与无净进展熔断等 Python 侧持久化护栏 |

相邻模块（不在本页范围内，但与引擎链路强耦合）：质量门与工作区/搜索能力见 [engine_5](engine-5.md)，环境装配与验证脚本见 [fsoft-engine](fsoft-engine.md)，面板步骤条与配置命名空间见 [Extension_UI,_Command_Controller,_and_Host_Integration](extension-ui-command-controller-and-host-integration.md)。