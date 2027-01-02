---
title: engine_4
type: module
source_files:
  - lib/engine/output.js
  - lib/engine/process-tree.js
  - lib/engine/proofread.js
  - lib/engine/python/channel_breaker.py
  - lib/engine/python/entry.py
  - lib/engine/python/fsoft_runtime.py
tags: []
generated_by: fsoft-native
fsoft_page: CodeWiki_Generation_Engine_Pipeline/engine_4.md
---
## 模块定位

`engine_4` 是 `CodeWiki_Generation_Engine_Pipeline` 中的原生引擎运行层，围绕 vendored FSoft 引擎构建协议边界、运行期补丁与产物自洽校验。它不重新实现依赖图、聚类或文章写作，而是把 Node 侧请求安全送入 `CLIDocumentationGenerator`，将进度与异常归一为跨语言契约，并在产出后校验 `docs` 目录、校对死链、可靠终止受管进程树。

模块守住两条核心红线：**不读本机凭证库**，模型配置只由环境变量注入；**不让 FSoft 的打印污染协议流**，仅由受锁保护的协议通道写出 JSON-lines。

## 模块架构

图 1：模块架构

```mermaid
flowchart TB
  subgraph Node["Node 侧宿主与协议"]
    NR["native-run.js<br/>准备请求与下发阈值"]
    CL["client.js::runEngine<br/>启动子进程并读写 JSON-lines"]
    BR["llm-bridge.js<br/>模型回环代理"]
  end

  subgraph E4["engine_4 原生运行层"]
    ENTRY["engine_4_entry_protocol<br/>薄入口与进度桥"]
    PATCH["engine_4_runtime_patches<br/>熔断与增量并行补丁"]
    VALID["engine_4_output_validation<br/>产物校验与进程树"]
  end

  subgraph FSoft["vendored FSoft 引擎"]
    GEN["CLIDocumentationGenerator<br/>解析图 聚类 文章"]
    DOC["docs 目录<br/>metadata 与 module_tree"]
  end

  subgraph Next["下游裁决与落地"]
    GATE["quality-gate.js<br/>目标格式闸门"]
    APPLY["apply-plan.js<br/>落地写集"]
  end

  NR --> CL
  NR --> BR
  CL -->|"一行 JSON 请求"| ENTRY
  ENTRY -->|"构造 adapter 前安装"| PATCH
  PATCH -->|"运行期补丁"| GEN
  ENTRY -->|"adapter.generate()"| GEN
  GEN -->|"模型请求"| BR
  BR -->|"400 empty_response_breaker"| PATCH
  ENTRY -->|"hello / progress / result"| CL
  GEN --> DOC
  DOC -->|"collectOutput 与 validateOutput"| VALID
  VALID -->|"problems 与写集计划"| GATE
  GATE --> APPLY
  CL -.->|"取消时调用 terminateProcessTree"| VALID
```

图 2：核心运行链路

```mermaid
sequenceDiagram
  participant NR as native-run.js
  participant PY as entry.py
  participant CB as channel_breaker.py
  participant FS as fsoft_runtime.py
  participant AD as FSoft 适配层
  participant BR as llm-bridge.js
  participant OV as output.js 与 proofread.js
  NR->>PY: 发送一行 JSON 请求
  PY->>CB: 构造 adapter 前 install
  PY->>FS: 增量轮 install_incremental_runtime
  PY->>AD: adapter.generate()
  AD->>BR: /v1/chat/completions 模型请求
  BR-->>AD: SSE / completion 或 400 empty_response_breaker
  CB->>CB: 衰减计数与 ChannelBreakerTripped 熔断
  FS->>FS: 增量 Step 5 隔离并行与冲突重跑
  PY-->>NR: hello / progress / result
  NR->>OV: collectOutput 与 validateOutput
  OV-->>NR: problems 与写集计划
  NR->>OV: 若有死链则 proofreadPages
```

## 核心组件文档

| 文档 | 模块 | 核心职责与边界 |
| --- | --- | --- |
| [薄入口与协议边界](engine-4-entry-protocol.md) | `engine_4_entry_protocol` | `entry.py` 负责 `doctor` / `generate` / `update` / `cancel` 分派、环境变量模型配置、stdout 守卫、FSoft 五段进度到契约阶段枚举的桥接，以及 `done` / `partial` / `failed` / `cancelled` 终态翻译。退出码只表达进程层结果，语义以最后一条 `result` 为准。 |
| [运行时补丁](engine-4-runtime-patches.md) | `engine_4_runtime_patches` | `channel_breaker.py` 在 `Model.request` 与 `call_llm` 出口做空产出压力熔断，并与 `llm-bridge.js` 协同识别 `400 empty_response_breaker`；`fsoft_runtime.py` 替换 `IncrementalUpdater._run` 的 Step 5，实现叶子隔离并行、冲突串行重跑与叶子级断点恢复。 |
| [产物校验与进程树](engine-4-output-validation.md) | `engine_4_output_validation` | `output.js` 读取 `docs` 目录、建立写集计划并输出 `OUTPUT_PROBLEM_KINDS`；`proofread.js` 仅修正失效链接正文而不放宽判据；`process-tree.js` 在取消时终止整棵子进程树。 |

## 关键不变量

- **安装顺序是硬约束**：`channel_breaker.py` 必须在构造 `CLIDocumentationGenerator` 前安装；增量轮再安装 `fsoft_runtime.install_incremental_runtime()`。源码锚点或函数绑定不匹配时显式失败，绝不静默降级。
- **熔断异常必须穿透**：`ChannelBreakerTripped` 继承 `BaseException`，用于穿过引擎内部的 `except Exception`，最终由 `entry.py` 收口为 `partial` 与 `model-channel-tripped`；一篇未写则退回 `failed`。
- **校验结论不降级**：缺页、空正文、坏 JSON、未映射页、死链等问题以稳定 `kind` 上报给上层裁决，不把问题悄悄改成警告。
- **取消必须整树终止**：FSoft 会派生子进程，取消时通过 `terminateProcessTree` 回收孙进程；根进程在超时后仍存活时如实返回 `ok=false`。