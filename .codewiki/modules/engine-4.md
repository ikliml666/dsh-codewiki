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

`engine_4` 属于 [CodeWiki_Generation_Engine_Pipeline](codewiki-generation-engine-pipeline.md) 的原生引擎运行层，围绕 vendored FSoft 引擎 `CLIDocumentationGenerator` 提供协议入口、运行期补丁与产物校验三类能力。它不重新实现依赖图、聚类、文章写作与增量 diff，这些由 FSoft 自身完成；`engine_4` 负责把 Node 侧一行 JSON 请求翻译为一次 FSoft 调用，把进度与终态翻成跨语言契约，在不改第三方源码的前提下注入熔断与守卫，并把产物自洽性判定为可机读的问题列表。

## 架构总览

```mermaid
flowchart TB
  subgraph Node["Node 侧（宿主 / 插件）"]
    NR["native-run.js<br/>准备 payload、水合 docsDir、启动桥"]
    CL["client.js::runEngine<br/>启动子进程、写一行 JSON 请求、读 JSON-lines"]
    BR["llm-bridge.js<br/>127.0.0.1 loopback OpenAI 兼容桥"]
  end

  subgraph E4["engine_4"]
    ENTRY["engine_4_entry_protocol<br/>entry.py::main<br/>协议流与请求分派"]
    PATCH["engine_4_runtime_patches<br/>channel_breaker.install<br/>空产出熔断与限流判停"]
    VALID["engine_4_output_validation<br/>output.js / proofread.js / process-tree.js<br/>产物校验、校对、进程树终止"]
  end

  subgraph FSoft["vendored FSoft"]
    ADAPTER["CLIDocumentationGenerator<br/>依赖图、聚类、文章"]
  end

  NR --> CL
  NR --> BR
  CL -->|"stdin: 一行 JSON 请求"| ENTRY
  ENTRY -->|"建 adapter 前安装"| PATCH
  PATCH -->|"GuardedModel 与 guarded_call_llm"| ADAPTER
  ENTRY -->|"action_generate / update"| ADAPTER
  ADAPTER -->|"模型请求"| BR
  ENTRY -->|"hello / progress / result"| CL
  ADAPTER -->|"docs 目录"| VALID
  VALID -->|"problems 与写集计划"| NR
  CL -->|"取消时终止进程树"| VALID
```

## 典型调用顺序

```mermaid
sequenceDiagram
  participant NODE as client.js::runEngine（协议客户端）
  participant ENTRY as entry.py::main（薄入口）
  participant PATCH as channel_breaker.install（熔断补丁）
  participant FSOFT as FSoft 原生引擎（adapter）
  participant BRIDGE as llm-bridge.js（模型桥）
  participant VALID as output.js 与 proofread.js（校验与校对）

  NODE->>ENTRY: stdin 一行 JSON + EOF
  ENTRY-->>NODE: hello(protocolVersion=1)
  ENTRY->>PATCH: install(empty_streak_limit)
  PATCH-->>ENTRY: 返回本轮 breaker
  ENTRY->>FSOFT: bridge_progress 与 action_generate
  FSOFT->>BRIDGE: POST /v1/chat/completions
  BRIDGE-->>FSOFT: 完成响应或 SSE，或 HTTP 400 empty_response_breaker
  loop 阶段 1..5 / 心跳 10s
    FSOFT->>ENTRY: start_stage / update_stage / complete_stage
    ENTRY-->>NODE: progress(stage, percent, writtenCount, detail)
  end
  FSOFT-->>ENTRY: job / UpdateRecord
  ENTRY-->>NODE: result(EngineResult)
  NODE->>VALID: validateOutput 与 deadLinkSources
  VALID-->>NODE: problems 与死链源页
  NODE->>VALID: proofreadPages 改写失效链接
```

## 职责边界

- **协议流纯净**：`entry.py` 在导入任何 `codewiki` 模块之前用 `_ProtocolOnly` 接管 `sys.stdout`，仅 `emit()` 通过保存的真实 stdout 写 `hello` / `progress` / `result`；`_popen_init_utf8` 为 Windows 中文路径提供 UTF-8 兜底。
- **契约翻译与异常归一**：`_model_config()` 只读环境变量组装模型配置，不读本机凭证库；`handle_request` 分派 `doctor` / `generate` / `update` / `cancel`，对 `docsDir` 加进程级排他锁；`bridge_progress` 将 FSoft 五段进度映射为契约阶段，入口产生 `env` / `graph` / `cluster` / `articles`，`proofread` 及之后阶段由 Node 侧后续流水线推进；终态归为 `done` / `partial` / `failed` / `cancelled`。
- **运行期止血**：`channel_breaker.install(empty_streak_limit)` 在 `PydanticAIBackend` 实例化前安装，包住 `create_fallback_models` 与 `call_llm`，以衰减计数共享空产出压力；`ChannelBreakerTripped(BaseException)` 穿透 FSoft 内部的 `except Exception`，由入口翻成契约终态。入口上下文还引用 `leaf_progress_guard.py` 的叶子无净进展守卫与 `fsoft_runtime.py` 的增量适配。
- **产物自洽与受管终止**：`output.js::validateOutput` 把 FSoft 输出读成 `collected` / `mapped` / `problems`，按冻结类别报告 `missing-docs-dir`、`missing-metadata`、`empty-body`、`article-missing`、`source-missing`、`dead-link` 等；`proofread.js` 仅在安全闸门满足时修正文链接；`process-tree.js::terminateProcessTree` 按平台终止整棵受管子进程树。

## 核心组件文档

| 子模块 | 关键文件与组件 | 文档 |
| --- | --- | --- |
| `engine_4_entry_protocol` | `lib/engine/python/entry.py`、`_ProtocolOnly`、`_popen_init_utf8`、`bridge_progress`、`handle_request`、`_classify_exception` | [薄入口协议](engine-4-entry-protocol.md) |
| `engine_4_runtime_patches` | `lib/engine/python/channel_breaker.py`、`ChannelBreaker`、`GuardedModel`、`guarded_call_llm`、`ChannelBreakerTripped` | [运行期补丁](engine-4-runtime-patches.md) |
| `engine_4_output_validation` | `lib\engine\output.js`、`lib\engine\proofread.js`、`lib\engine\process-tree.js`、`validateOutput`、`proofreadPages`、`terminateProcessTree` | [产物校验与进程树](engine-4-output-validation.md) |