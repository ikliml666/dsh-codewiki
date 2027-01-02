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

`CodeWiki_Generation_Engine_Pipeline` 是 CodeWiki 原生编译流水线的引擎侧实现，负责把一次文档生成请求从变更采集、模型桥接、Python 引擎执行，推进到产物校验、质量门裁决与原子入库。该模块不处理面板与命令调度，而是提供一条可观测、可取消、可回滚且能如实陈述终态的跨语言编译通道：Node 宿主负责编排与事务边界，vendored FSoft Python 引擎负责依赖图、聚类与文章生成，二者通过版本化契约和本地 loopback 模型桥解耦。

模块的核心目标可以概括为三点：**引擎自报成功不等于产物可用，产物可用不等于已入库，已入库不等于可以推进基线**。每一道关口都以机读契约传递证据，任何降级、超时、协议破坏或部分完成都必须显式落入 `blockers`，而不是被合并成模糊的 `done`。

## 模块架构

```mermaid
flowchart TB
  subgraph INPUT["输入与宿主环境"]
    CFG["cordis.patch.yml<br/>provider / Python / 超时配置"]
    GIT["目标仓库与 git 工作区"]
    HOST["JobService 与面板<br/>调度、进度与 llm 注入"]
  end

  subgraph PIPELINE["CodeWiki_Generation_Engine_Pipeline"]
    MAN["engine_2<br/>manifest / 契约 / 产物映射"]
    RUN["engine_3<br/>native-run 编排与受管状态"]
    BR["engine_2<br/>llm-bridge loopback 模型桥"]
    CLI["engine<br/>client 协议客户端与变更采集"]
    PY["engine_4<br/>entry.py 与运行时补丁"]
    GOV["engine<br/>文章治理与质量门"]
    AP["engine<br/>apply-plan 原子落地"]
  end

  subgraph EXTERNAL["外部依赖与产物"]
    LLM["宿主 llm.stream<br/>真实凭证仅 provider 可见"]
    CW["cw 与 git CLI"]
    WIKI[".codewiki/ 与 CodeWiki.md"]
  end

  CFG -.-> RUN
  GIT -->|"四路变更查询"| CLI
  HOST -->|"生成或更新请求"| RUN
  RUN -->|"环境诊断与锁"| MAN
  RUN -->|"runEngine"| CLI
  RUN -->|"启动模型桥"| BR
  CLI <-->|"JSON-lines 进程协议"| PY
  PY -->|"OpenAI 兼容请求"| BR
  BR --> LLM
  PY -->|"docs 树与 metadata"| MAN
  MAN -->|"映射写集描述"| GOV
  GOV -->|"裁决报告"| AP
  AP -->|"写盘、索引、基线与提交"| CW
  CW --> WIKI
```

流水线内部按职责分为四个相互衔接的层次：

- **边界与翻译层**：`manifest` 负责环境指纹与引擎锁，`contract` 统一跨进程结果、进度与错误语义，`mapping` 把 FSoft 原生 docs 树映射为 CodeWiki 写集描述，`llm-bridge` 把引擎的模型请求转换为宿主 `llm.stream` 调用。
- **编排与状态层**：`native-run` 串联环境校验、增量决议、受管状态水合、模型桥、引擎调用、质量门和落地器，并按“最弱一环”合成终态；受管状态保证组件级增量跨轮成立。
- **原生引擎运行层**：Python `entry.py` 接管协议输出并分派动作，运行时补丁安装空产出熔断、无进展守卫与增量适配器，输出校验与死链校对保证产物自身自洽。
- **治理与落地层**：文章契约与修复逻辑判断页面是否达到入库标准，`apply-plan` 以写集封闭和回滚策略完成写盘、`cw index`、基线推进与自动提交。

## 一次编译的主链路

```mermaid
flowchart LR
  S["采集四路变更<br/>change-set"] --> R["环境与锁校验<br/>增量决议"]
  R --> H["水合受管状态<br/>对齐工作区快照"]
  H --> E["调用原生引擎<br/>progress 与模型桥"]
  E --> M["映射产物<br/>缺页与陈旧页检测"]
  M --> G["文章治理与质量门<br/>校对后重判门"]
  G --> A["原子落地<br/>写盘、索引、基线、提交"]
  A --> T["终态合成<br/>engine、gate、apply 取最弱"]
```

主链路中，变更采集必须覆盖 `committed`、`staged`、`unstaged`、`untracked` 四路；采集不完整时显式回退全量，而不是把失败当作空变更。引擎执行阶段通过单行 JSON 请求与 JSON-lines 响应帧通信，进度阶段必须属于契约登记的 `ENGINE_STAGES`。模型请求经过本机回环桥，桥只监听 `127.0.0.1` 随机端口并使用随机占位 key，真实凭证始终留在宿主 provider 内部。

## 核心组件文档

| 组件文档 | 说明 | 关键关注点 |
| --- | --- | --- |
| [engine](engine.md) | 核心引擎层 | 四路变更采集及降级举证、进程协议客户端、文章契约与存量修复、`apply-plan` 落地事务与回滚边界 |
| [engine_2](engine-2.md) | 边界与翻译层 | 版本化 `EngineResult` 契约、loopback 模型桥的重试与熔断、引擎清单与 `engine-lock.json`、FSoft docs 到 CodeWiki 写集的映射 |
| [engine_3](engine-3.md) | 编排与状态层 | `runNativeJob` 编排与终态裁决、受管状态水合与未消化变化账本、OpenAI 与 DSH 协议的纯转换函数 |
| [engine_4](engine-4.md) | 原生引擎运行层 | Python 协议入口与终态构造、空产出熔断与运行时补丁、输出校验、死链校对与进程树终止 |

## 关键设计不变量

1. **终态不可洗白**：`done` 不允许携带 `blockers`，`partial` 必须携带至少一条 blocker，`failed` 必须携带 `error`。引擎、质量门与落地器的结论取最弱结果，引擎报成功不能掩盖未完成入库的事实。
2. **基线只在完整成功时推进**：只有引擎完成、质量门许可且状态无漂移时，本轮受管状态才能成为下一轮基线；否则通过 `unconsumed` 把未消化变化带到下一轮，避免静默丢变化。
3. **落地是封闭事务**：写集封闭、索引或基线失败即回滚、提交失败不回滚但必须如实报告为 `partial`；落地结果只有在 `problems` 为空且提交成立或无变化时才允许报 `done`。
4. **真实凭证不落宿主之外**：模型桥不读取凭证文件、不接收真实 `api_key`、不转发 `Authorization`，日志只记录方法、路径、状态、耗时、chunk 类型与用量摘要。
5. **通道故障按压力熔断**：空产出计数采用衰减语义而非“有产出即清零”，避免多模块共享通道时健康流量掩盖持续故障；主模型不可用且配置了备选模型时执行粘滞切换，429 限流交回引擎整轮判停。
6. **产物归属只能来自证据**：映射层不臆造 `source_files`，不静默丢弃未映射页，不覆盖同名模块页；无法归属的页面进入 `unmapped` 或标记 `unattributed`，由上层决定 `partial`。

## 阅读路径

- 先阅读 [engine_3](engine-3.md)，理解一次编译的编排顺序、受管状态和终态裁决。
- 再阅读 [engine](engine.md)，理解客户端协议、文章治理与原子落地的失败边界。
- 随后阅读 [engine_2](engine-2.md)，掌握跨进程契约、模型桥安全边界与 FSoft 产物映射规则。
- 若需排查 Python 引擎运行期问题或产物自洽问题，阅读 [engine_4](engine-4.md)。