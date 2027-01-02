---
title: engine_4 模块概览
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
# engine_4 模块概览

`engine_4` 是 CodeWiki 生成引擎流水线中的**原生 FSoft 引擎运行层**，位于 Node 侧编排与 vendored Python FSoft 引擎之间。它不是编译器实现：依赖图、模块聚类、文章生成与增量 diff 均由 FSoft 自身完成；本模块负责把一次原生编译封装成**可机读、可观测、可取消、可校验**的跨语言运行过程，并在不改动第三方引擎源码的前提下，通过运行时补丁为上游客服故障设置保护。

## 模块定位

本模块处于原生引擎执行与产物进入质量门之间的关键边界，主要承担三类职责：

- **协议与生命周期**：Node 侧通过单行 JSON 请求启动 Python 入口，入口以 JSON-lines 回传 `hello`、`progress`、`result`，并把 FSoft 的异常与终态翻译成稳定的 `EngineResult` 契约；同时保证 stdout 只承载协议消息、不读取本机凭证库，并处理 Windows 中文路径的 UTF-8 解码问题。
- **运行时保护与增量适配**：在模型调用出口安装空产出熔断与限流整轮判停机制，在叶子执行处安装无进展守卫，并在增量轮接入文件归属补齐与断点续跑适配器，避免上游故障把整轮编译变成额度黑洞。
- **产物自洽与清理**：对 FSoft 写出的 `docs` 目录生成结构化事实、写集计划与问题清单，对幻觉死链进行受控校对，并在取消或超时时可靠终止整棵子进程树。本层只判断产物自身是否自洽，目标格式闸门与最终写盘属于后续阶段。

## 架构

```mermaid
flowchart TB
  subgraph Host["Node 宿主侧与共享契约"]
    CL["client.js::runEngine"]
    NR["native-run.js"]
    BR["llm-bridge.js"]
    CT["contract.js / mapping.js"]
  end

  subgraph E4["engine_4 原生引擎运行层"]
    EP["engine_4_entry_protocol<br/>entry.py 协议边界"]
    RP["engine_4_runtime_patches<br/>运行时补丁层"]
    OV["engine_4_output_validation<br/>产物校验 / 校对 / 进程树"]
  end

  subgraph Native["vendored FSoft 引擎"]
    FS["CLIDocumentationGenerator<br/>graph / cluster / articles"]
  end

  subgraph Downstream["下游阶段"]
    GATE["阶段 3 质量门与落地器"]
  end

  CL -->|"一行 JSON 请求"| EP
  EP -->|"hello / progress / result"| CL
  EP -->|"安装保护补丁"| RP
  RP -->|"包装模型出口与增量路径"| FS
  FS -->|"模型请求"| BR
  BR -->|"OpenAI 兼容响应"| FS
  FS -->|"docs 产物目录"| OV
  NR -->|"编排 gate → proofread → gate → apply"| OV
  CT -->|"契约版本与映射规则"| EP
  CT -->|"映射与契约校验"| OV
  OV -->|"problems / 已校对产物"| GATE
  CL -->|"取消或超时时终止进程树"| OV
```

一次原生编译的主链路如下：`client.js::runEngine` 启动 Python 子进程并写入一行请求，`entry.py` 在导入 FSoft 之前接管 stdout，随后按 `doctor` / `generate` / `update` / `cancel` 分派动作；真正的生成动作由 `action_generate` 安装运行时补丁、构造 adapter，并通过进度桥把 FSoft 五段进度映射为 `contract.js` 的契约阶段。模型请求经 `llm-bridge.js` 的本地兼容桥转发到上游，桥侧与引擎侧共享同一套空产出熔断语义。FSoft 写出的 `docs` 目录随后由 `output.js` 读取并校验，必要时由 `proofread.js` 修复死链正文，最终结果交给阶段 3 的质量门与落地器裁决。

## 核心组件文档

| 文档 | 关注点 |
| --- | --- |
| [engine_4_entry_protocol](engine-4-entry-protocol.md) | `lib/engine/python/entry.py` 的协议边界：stdout 接管、环境变量模型配置、`docsDir` 排他锁、五段进度到契约阶段的映射、心跳与细节探针、异常分类及 `done` / `partial` / `failed` / `cancelled` 终态构造。 |
| [engine_4_runtime_patches](engine-4-runtime-patches.md) | `channel_breaker.py` 的进程级空产出计数、`ChannelBreakerTripped(BaseException)` 穿透 `except Exception`、模型工厂与 `call_llm` 绑定替换、桥侧 HTTP 400 熔断信号协同，以及叶子无进展守卫与增量适配器的运行期接入。 |
| [engine_4_output_validation](engine-4-output-validation.md) | `output.js` 的 `collectOutput` / `buildWritePlan` / `validateOutput` 与问题类别词表、`proofread.js` 的死链语义校对、`process-tree.js` 的跨平台进程树终止，以及“缺页不降级、代码不是链接、别名歧义不猜”等判定不变量。 |

与相邻阶段的关系可概括为：上游协议与模型桥接见 `engine` / `engine_2`，受管状态与编译编排见 `engine_3`，目标格式闸门与落地见 `engine_5`；本模块的文档重点始终是**原生 FSoft 引擎运行时的边界、保护与产物自洽性**。