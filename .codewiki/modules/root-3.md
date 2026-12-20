---
title: root_3 模块：引擎运行时桥接、状态持久化与产物校验
type: module
source_files:
  - lib/engine/native-state.js
  - lib/engine/openai-bridge.js
  - lib/engine/output.js
  - lib/engine/process-tree.js
  - lib/engine/proofread.js
  - lib/engine/python/channel_breaker.py
tags: []
generated_by: fsoft-native
fsoft_page: root_3.md
---
# root_3 模块：引擎运行时桥接、状态持久化与产物校验

## 模块定位与目的

`root_3` 是 DSH CodeWiki 插件**原生引擎通道（FSoft 通道）**的一组基础设施组件。它不负责编译 wiki 的主流程，而是为主流程提供四类关键能力：

1. **跨轮受管状态**（`lib/engine/native-state.js`）：把引擎增量编译所硬依赖的文档树（模块树、依赖图、元数据、文章）跨轮持久化，使「组件级增量」真正成立，而不是每轮静默退化成全量。
2. **LLM 协议桥接**（`lib/engine/openai-bridge.js`）：在 OpenAI-compatible 请求/响应与 DSH 的 `llm.stream` 之间做**纯数据转换**，让引擎用占位 key 即可调用宿主凭证后面的真实模型。
3. **产物读取与校验**（`lib/engine/output.js`）：把引擎写出的 docs 目录读成结构化事实，并交由 `mapping.js` 映射成写集计划，同时输出可机读的问题清单。
4. **运行时调控与修复**：包括死链校对（`proofread.js`）、受管子进程树终止（`process-tree.js`）、模型通道空产出熔断（`channel_breaker.py`）。

这些组件横跨「编译前（水合状态、桥接 LLM、启动引擎）— 编译中（熔断、进程管控）— 编译后（采集状态、读产物、校对、校验）」三个阶段，是连接上游引擎与下游质量门/落地器的**承重层**。

> 本页只做总览与关系说明。每个组件的细节、边界条件与不变量见对应的子模块文档（见[子模块概览](#子模块概览)）。

## 架构总览

```mermaid
flowchart TB
    subgraph UP["上游：引擎与宿主"]
        PY["FSoft 原生引擎<br/>lib/engine/python/*<br/>entry.py / fsoft_runtime.py"]
        HOST["宿主 llm.stream<br/>DSH provider 凭证"]
    end

    subgraph R3["root_3 模块（本页）"]
        OB["openai-bridge.js<br/>OpenAI ↔ DSH 纯转换"]
        CB["channel_breaker.py<br/>空产出熔断 + 历史压缩"]
        PT["process-tree.js<br/>子进程树终止"]
        NS["native-state.js<br/>跨轮状态持久化"]
        OUT["output.js<br/>产物解析与校验"]
        PF["proofread.js<br/>死链校对"]
    end

    subgraph ADJ["相邻模块"]
        BR["llm-bridge.js<br/>root_2：HTTP 桥服务"]
        MAP["mapping.js<br/>root_2：写集映射"]
        MG["manifest.js / contract.js<br/>root_2"]
        QG["quality-gate.js<br/>root_5：质量门"]
        AP["apply-plan.js<br/>root：落地器"]
        CS["change-set.js<br/>四路变化集"]
    end

    HOST -->|"GenerateOptions / StreamChunk"| BR
    BR -->|"toLlmRequest / chunksToCompletion / streamChunkToSse"| OB
    OB -->|"占位 key + /v1/chat/completions"| PY
    PY -->|"空产出计数 BRIDGE_TRIP_CODE"| CB
    CB -->|"ChannelBreakerTripped 终止整轮"| PY
    PT -->|"taskkill /T 或 SIGTERM→SIGKILL"| PY

    CS -->|"本轮变化集"| NS
    NS -->|"hydrateDocsDir 复制状态→docs"| PY
    PY -->|"docs 产物"| OUT
    OUT -->|"mapFsoftOutput"| MAP
    OUT -->|"problems / collected"| QG
    QG -->|"dead-link 源页"| PF
    PF -->|"改写后的正文"| QG
    NS -->|"captureDocsDir / stateFileItem"| AP
    QG -->|"report"| AP
```

四个子系统的职责边界清晰、互不重叠：

- **状态层**（`native-state.js`）只管「哪些文件要跨轮保留、何时可推进基线」，不碰文章内容本身；
- **桥接层**（`openai-bridge.js`）只做纯函数式协议转换，不含任何 I/O、网络或密钥；
- **产物层**（`output.js`）只读、不修、不重聚类，坏输入变成 `problems` 而不是异常；
- **运行时层**（`proofread.js` / `process-tree.js` / `channel_breaker.py`）管的是「执行过程中的纠错与止损」，而非编译语义。

## 子模块概览

| 子模块 | 核心文件 | 职责一句话 | 详细文档 |
| --- | --- | --- | --- |
| 跨轮受管状态 | `lib/engine/native-state.js` | 增量所需文档树的持久化、水合、采集、未消化变化合并 | [root_3_native_state.md](root-3-native-state.md) |
| OpenAI 协议桥 | `lib/engine/openai-bridge.js` | OpenAI 请求/响应与 DSH 消息块、工具调用、流式帧的双向转换 | [root_3_openai_bridge.md](root-3-openai-bridge.md) |
| 产物解析与校验 | `lib/engine/output.js` | 读 docs 目录 → 映射计划 → 自洽性问题清单 | [root_3_output.md](root-3-output.md) |
| 运行时调控 | `proofread.js` / `process-tree.js` / `channel_breaker.py` | 死链校对、子进程树终止、空产出熔断 | [root_3_runtime_control.md](root-3-runtime-control.md) |

以上四份子模块文档均已生成并存放在 `root_3/` 目录下，分别对应：[跨轮受管状态](root-3-native-state.md)、[OpenAI 协议桥](root-3-openai-bridge.md)、[产物解析与校验](root-3-output.md)、[运行时调控](root-3-runtime-control.md)。

## 端到端数据流

下面按一次「增量编译」的真实时序，展示本模块各组件何时介入：

```mermaid
sequenceDiagram
    participant IDX as index.js
    participant NS as native-state.js
    participant BR as llm-bridge.js
    participant OB as openai-bridge.js
    participant PY as FSoft 引擎
    participant CB as channel_breaker.py
    participant OUT as output.js
    participant QG as quality-gate.js
    participant PF as proofread.js
    participant AP as apply-plan.js

    IDX->>NS: isUpdateEligible() 判定能否增量
    NS-->>IDX: eligible / fallbackReason
    IDX->>NS: hydrateDocsDir() 复制上轮状态→docs
    IDX->>BR: startLlmBridge() 启动进程内 HTTP 端点
    BR->>OB: toLlmRequest() 转换请求
    BR->>PY: /v1/chat/completions（占位 key）
    PY->>CB: install() 安装空产出熔断
    PY-->>BR: StreamChunk 流
    BR->>OB: chunksToCompletion / streamChunkToSse
    BR-->>PY: OpenAI 响应 / SSE
    Note over CB,PY: 连续空产出达阈值 → ChannelBreakerTripped 终止整轮
    PY-->>IDX: docs 产物
    IDX->>OUT: validateOutput() 读产物 + 映射
    OUT-->>IDX: problems / mapped / collected
    IDX->>QG: gateNativeOutput() 质量裁决
    QG-->>IDX: dead-link 源页
    IDX->>PF: proofreadPages() 校对改写
    PF-->>QG: 改写后正文重新过门
    IDX->>NS: captureDocsDir() + buildStatePayload() + mergeUnconsumed()
    NS-->>IDX: extraFiles 写集项
    IDX->>AP: applyNativeOutput() 文章与状态同事务落地
```

## 与相邻模块的依赖关系

```mermaid
flowchart LR
    subgraph A["root_2"]
        A1["llm-bridge.js"]
        A2["mapping.js"]
    end
    subgraph B["root_3（本模块）"]
        B1["openai-bridge.js"]
        B2["output.js"]
        B3["native-state.js"]
        B4["proofread.js"]
    end
    subgraph C["root_5"]
        C1["quality-gate.js"]
        C2["wiki-links.js"]
    end
    subgraph D["root"]
        D1["apply-plan.js"]
        D2["article-contract.js"]
        D3["change-set.js"]
    end

    A1 --> B1
    B2 --> A2
    B2 --> C1
    C1 --> B4
    B4 --> C2
    D3 --> B3
    B3 --> D1
    D2 --> B4
    D2 --> B2
```

- **依赖 `root_2`**：`output.js` 调用 `mapping.js::mapFsoftOutput` 做写集映射；`openai-bridge.js` 被 `llm-bridge.js::startLlmBridge` 调用（HTTP 层在 `root_2`，纯转换在本模块）。详见 [`root_2.md`](root-2.md)。
- **依赖 `root_5`**：`output.js` 的 `problems` 与 `collected` 交给 `quality-gate.js::gateNativeOutput`；`proofread.js` 复用 `wiki-links.js::isExternalTarget` / `scanPageLinks` 判定链接。详见 [`root_5.md`](root-5.md)。
- **依赖 `root`**：`native-state.js` 消费 `change-set.js` 的四路变化集，产出 `extraFiles` 交给 `apply-plan.js::applyNativeOutput` 与文章同事务落地；`proofread.js` / `output.js` 复用 `article-contract.js::stripCode`。详见 [`root.md`](root.md)。
- **依赖 `root_4`**：`channel_breaker.py` 在运行时由引擎侧的 `history_compaction.py` 提供历史压缩函数，二者同处 Python 引擎补丁层。详见 [`root_4.md`](root-4.md)。

## 贯穿性设计不变量

本模块各组件共享几条一致的立场，理解它们有助于读懂子模块文档中的大量「为什么」注释：

1. **失败要显式可见，绝不静默降级**。`native-state.js` 的每次全量回退都写 `fallbackReason`；`output.js` 的缺页就是 `problem` 而不是 warning；`channel_breaker.py` 的熔断异常继承 `BaseException` 以穿透引擎里的 `except Exception`。
2. **纯函数边界**。桥接、状态合并、产物判定都尽量做成可 TDD 钉死的纯函数，把最容易出错的协议/计数逻辑与 I/O 分离。
3. **同事务落地**。状态文件与文章共用同一份 pre-image、同一次回滚、同一个自动提交（由 `apply-plan.js` 的 `extraFiles` 机制保证），"状态与文章一致"是结构性的而非约定性的。
4. **复制而非移动**。跨轮状态水合用复制（`hydrateDocsDir`），源（仓库内受 git 管理）与目标（临时 docs 目录）互不破坏。

## 构建与部署依赖

- `channel_breaker.py` 依赖 FSoft 引擎的 Python 环境（`pydantic-ai`、`codewiki.src.be.llm_services`）。该环境由 [`tools/fsoft-engine/setup-env.sh`](../tools/fsoft-engine/setup-env.sh) 在**插件仓库之外的独立 venv** 中按冻结快照落盘，并以 `pip check` + import 冒烟验收；脚本预下载 tree-sitter grammar 以保证离线可用。本脚本也随包发布（见 [`package.json`](../package.json) 的 `files` 字段）。
- 整个插件以 ESM 发布，`node >= 24.9.0`、`dsh >= 0.2.0-rc.0`（见 [`package.json`](../package.json)）。
