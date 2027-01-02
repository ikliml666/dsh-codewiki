---
title: engine_4 模块概述：原生 FSoft 引擎运行层
type: module
source_files:
  - lib/engine/output.js
  - lib/engine/process-tree.js
  - lib/engine/proofread.js
  - lib/engine/python/channel_breaker.py
  - lib/engine/python/entry.py
tags: []
generated_by: fsoft-native
fsoft_page: CodeWiki_Generation_Engine_Pipeline/engine_4.md
---
# engine_4 模块概述：原生 FSoft 引擎运行层

`engine_4` 处于 CodeWiki 生成引擎流水线的**阶段 2：原生引擎运行与产物自洽校验**。这一层把 Node 侧编排器与随仓库引入的 FSoft Python 引擎（`CLIDocumentationGenerator`）隔开，只承担三件事：用单行 JSON 协议驱动引擎并回传进度与终态；在不动 vendored 源码的前提下为模型通道打运行期补丁；把引擎写出的 `docs` 目录读成可机读事实并锁定问题清单。依赖图构建、模块聚类与文章写作仍全部由 FSoft 自身完成，本模块不重新实现这些编译能力。

它的输出既是阶段 3 质量门与落地器的输入，也是上层做「完成 / 部分完成 / 失败 / 取消」裁决的稳定依据。

## 架构总览

```mermaid
flowchart TB
  subgraph Host["Node 侧编排与宿主集成"]
    NR["native-run.js<br/>准备 payload 与受管状态"]
    CL["client.js::runEngine<br/>启动子进程与读取 JSON-lines"]
    BR["llm-bridge.js<br/>本地 OpenAI 兼容桥"]
    CT["contract.js<br/>结果契约校验"]
  end

  subgraph E4["engine_4 原生引擎运行层"]
    EP["entry.py<br/>JSON-lines 薄入口"]
    CB["channel_breaker.py<br/>运行期熔断补丁"]
    OV["output.js<br/>产物采集与校验"]
    PR["proofread.js<br/>死链语义校对"]
    TR["process-tree.js<br/>受管进程树终止"]
  end

  subgraph Vendor["vendored FSoft 引擎"]
    AD["CLIDocumentationGenerator<br/>graph / cluster / articles"]
  end

  subgraph Down["下游阶段"]
    GATE["quality-gate.js::gateNativeOutput"]
    E5["引擎 5 质量门与落地器"]
  end

  NR --> CL
  NR --> BR
  CL -->|"stdin：一行 JSON 请求"| EP
  EP -->|"环境变量注入模型通道"| BR
  EP -->|"实例化前安装补丁"| CB
  CB -->|"包装模型调用出口"| AD
  EP -->|"adapter.generate()"| AD
  AD -->|"POST /v1/chat/completions"| BR
  EP -->|"stdout：hello / progress / result"| CL
  CL --> CT
  CL --> TR
  TR -->|"取消/超时整树终止"| AD
  AD -->|"产出 docs 目录"| OV
  OV -->|"mapped / problems"| GATE
  OV --> PR
  PR -->|"仅修订死链并复检"| GATE
  GATE --> E5
```

数据流单向且层次清晰：`entry.py` 只负责协议与生命周期，`channel_breaker.py` 在进程内拦截异常模型通道，`output.js` 与 `proofread.js` 只处理引擎落盘后的产物，`process-tree.js` 负责在取消或超时时回收整棵子进程树。

## 核心组成

| 组成 | 角色 | 关键能力 |
| --- | --- | --- |
| [engine_4_entry_protocol](engine-4-entry-protocol.md) | 协议边界与进程入口 | 接管 stdout 与 stdin，保证协议流不被 FSoft 的人类可读输出污染；由环境变量组装模型配置而不读取本机凭证库；将 FSoft 五段进度映射为契约阶段枚举；把异常按类型归类为 `done`、`partial`、`failed` 或 `cancelled`；恒定以退出码 0 返回结构化 `result` |
| [engine_4_runtime_patches](engine-4-runtime-patches.md) | 模型通道运行期补丁 | 在 `PydanticAIBackend` 实例化前安装，用 `ChannelBreaker` 对空产出与限流做跨叶子共享计数，并以 `ChannelBreakerTripped` 穿透上游 `except Exception`，及时终止整轮、保留已写文章；与桥侧 `empty_response_breaker` 采用同一套衰减语义 |
| [engine_4_output_validation](engine-4-output-validation.md) | 产物事实采集与自洽校验 | `collectOutput` 与 `validateOutput` 以固定问题词表判定缺页、空正文、坏 JSON、未映射页、源文件缺失与死链；`proofreadPages` 只修复「链接指向不存在页面」这一类问题，并要求失效链接数严格下降；`terminateProcessTree` 在 Windows 使用 `taskkill /T /F`，在 POSIX 使用进程组信号完成整树终止 |

上游的启动与协议不变量见 [engine](engine.md) 与 [engine_2](engine-2.md)，运行期受管状态与编译裁决链见 [engine_3_native_run](engine-3-native-run.md)，下游质量门与落地器见 [engine_5](engine-5.md)。

## 必须保持的边界约束

- **协议流纯净**：入口在导入任何 codewiki 模块之前接管 `sys.stdout`，只有显式 `emit()` 写入真实 stdout；其余输出统一改道 stderr，避免 FSoft 的进度条与横幅破坏 JSON-lines。
- **不触碰宿主凭证**：模型地址、密钥与模型名只来自本轮下发或进程环境变量，不从 `~/.codewiki` 或系统 keyring 读取。
- **退出码不承载语义**：进程层正常退出，语义以最后一条 `result` 行为准；协议错误也返回结构化失败，便于 Node 侧机读。
- **缺页不降级**：`validateOutput` 发现的问题按 `kind` 分派，不把缺页或死链悄悄降为警告；校对只改正文链接，不能放宽判据。
- **熔断必须是 `BaseException`**：只有非 `Exception` 才能穿过上游大量吞异常的兜底分支，抵达协议边界并转换成契约终态。
- **终止必须覆盖整树**：取消任务时若只杀掉 Python 直接进程，由其派生的子进程仍会继续消耗额度；终止结果 `ok=false` 必须由调用方显式上报。

## 相关文档

- [CodeWiki_Generation_Engine_Pipeline](codewiki-generation-engine-pipeline.md)：整条生成流水线的阶段划分与模块关系。
- [engine_4_entry_protocol](engine-4-entry-protocol.md)：协议消息形状、进度桥接、心跳、异常分类与终态构造。
- [engine_4_runtime_patches](engine-4-runtime-patches.md)：空产出熔断、限流判停、阈值语义及与 Node 侧桥的协同约定。
- [engine_4_output_validation](engine-4-output-validation.md)：问题类别词表、校验流水线、死链校对与进程树终止策略。