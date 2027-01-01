---
title: 文档引擎执行、原生运行时与校验
type: module
source_files:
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
  - lib/engine/quality-gate.js
  - lib/engine/techdocs.js
  - lib/engine/wiki-links.js
  - lib/engine/workspace-snapshot.js
  - lib/engine/python/channel_breaker.py
  - lib/engine/python/entry.py
  - lib/engine/python/fsoft_runtime.py
  - lib/engine/python/search_index.py
  - lib/engine/python/source_surface.py
  - lib/engine/python/stage_map.py
  - lib/engine/python/tree_coverage.py
  - tools/fsoft-engine/setup-env.sh
  - tools/fsoft-engine/fixtures/中文 空格 fixture/scripts/run.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/core/engine.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/handler.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/task.ts
  - tools/fsoft-engine/probe-graph-callsites.py
  - tools/fsoft-engine/probe-graph-parallel.py
  - tools/fsoft-engine/probe-graph-patch.py
  - tools/fsoft-engine/probe-graph-scan-scaling.py
  - tools/fsoft-engine/probe-graph-timing.py
  - tools/fsoft-engine/probe-no-llm-graph.py
  - tools/fsoft-engine/test-vendored-analyzers.py
  - tools/fsoft-engine/verify-vendored-analyzers.py
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Engine_Execution,_Native_Runtime,_and_Validation.md
---
# 文档引擎执行、原生运行时与校验

## 模块用途

`Documentation_Engine_Execution,_Native_Runtime,_and_Validation` 是 DSH CodeWiki 插件中围绕文档生成引擎执行、原生 FSoft 运行时桥接与结果校验的模块。它把 Node 侧编排与质量管线、Python 侧原生运行时适配、以及离线探针验收工具组织成一条可观测、可熔断、可复核的链路。

- 执行入口：Node 侧通过 `native-run.js`、`client.js::runEngine`、`llm-bridge.js` 与 `contract.js` 管理子进程、JSON-lines 协议、loopback OpenAI 兼容桥和结果契约。
- 原生运行时：`Python_Engine_Runtime` 是薄入口 + 运行时补丁 + 适配层，不实现文档生成算法；依赖图、模块聚类、文章写作与增量 diff 由 `vendor/fsoft-codewiki` 完成。
- 校验闭环：运行时以 `EngineResult` 的 `done` / `partial` / `failed` / `cancelled` 收尾；离线侧以 `tools/fsoft-engine/` 的探针与 `中文 空格 fixture` 验证环境闭合、无 LLM 图、图等价性、性能与语义回归。

## 架构总览

```mermaid
flowchart TB
    subgraph JS["Node 侧引擎编排与质量管线"]
        NATIVE["native-run.js<br/>派生进程与任务编排"]
        CLIENT["client.js::runEngine<br/>JSON-lines 协议收发"]
        BRIDGE["llm-bridge.js<br/>loopback 模型桥"]
        CONTRACT["contract.js<br/>阶段契约与结果校验"]
        GATE["质量门与结果契约<br/>交付前校验"]
    end

    subgraph PY["Python_Engine_Runtime 原生运行时"]
        ENTRY["entry.py::main<br/>协议守卫与动作分发"]
        STAGE["stage_map.py<br/>五段到八段映射"]
        BREAKER["channel_breaker.py<br/>模型通道熔断补丁"]
        ADAPTER["fsoft_runtime.py / tree_coverage.py<br/>增量适配与文件归属补齐"]
        SURFACE["source_surface.py / search_index.py<br/>源码分析面与独立检索"]
    end

    subgraph ENGINE["vendor/fsoft-codewiki 上游引擎"]
        CLI["CLIDocumentationGenerator"]
        LEAF["LeafAgentRunner / IncrementalUpdater"]
        MODEL["PydanticAIBackend / UsageModel / call_llm"]
    end

    subgraph PROBE["离线探针与验收夹具"]
        SETUP["setup-env.sh<br/>独立 venv"]
        P1["probe-no-llm-graph.py<br/>无 LLM 图验收"]
        P2["probe-graph-patch.py / probe-graph-callsites.py<br/>等价性验收"]
        P3["probe-graph-timing.py / probe-graph-parallel.py / probe-graph-scan-scaling.py<br/>性能归因"]
        P4["test-vendored-analyzers.py / verify-vendored-analyzers.py<br/>语义回归与变异验证"]
        VENDOR["vendor/fsoft-codewiki<br/>修复后源码"]
        UPSTREAM[".probe-fsoft/src<br/>上游快照"]
        FIXTURE["中文 空格 fixture<br/>非 ASCII 路径夹具"]
    end

    NATIVE --> CLIENT
    NATIVE --> BRIDGE
    CLIENT -->|"stdin 一行 JSON"| ENTRY
    ENTRY -->|"stdout progress/result JSON 行"| CLIENT
    CLIENT --> CONTRACT
    CONTRACT --> GATE
    ENTRY --> STAGE
    ENTRY --> BREAKER
    ENTRY --> ADAPTER
    ENTRY --> SURFACE
    ENTRY --> CLI
    CLI --> LEAF
    LEAF --> MODEL
    MODEL -->|"HTTP /v1/chat/completions"| BRIDGE
    BREAKER -.->|"monkey-patch 补丁"| MODEL
    ADAPTER -.->|"包装 __init__ / run"| LEAF
    SETUP --> P1
    SETUP --> P2
    SETUP --> P3
    SETUP --> P4
    P1 --> FIXTURE
    P1 --> ENTRY
    P2 --> VENDOR
    P2 --> UPSTREAM
    P2 --> SURFACE
    P3 --> VENDOR
    P3 --> UPSTREAM
    P4 --> VENDOR
    P4 --> UPSTREAM
```

## 关键执行与校验时序

```mermaid
sequenceDiagram
    participant Node as Node 侧 client.js::runEngine
    participant Entry as Python 侧 entry.py::main
    participant Bridge as Node 侧 llm-bridge.js
    participant Engine as 上游引擎 CLIDocumentationGenerator
    participant Contract as contract.js 结果校验
    participant Probe as 离线探针工具链

    Node->>Entry: stdin: {requestId, action, ...payload}
    Entry->>Node: stdout: hello {protocolVersion, engine: "fsoft-native"}
    Note over Entry: _model_config 组装配置<br/>install_channel_breaker<br/>install_incremental_adapters
    Engine->>Entry: start_stage / update_stage / complete_stage
    Entry->>Node: stdout: progress {contractVersion:3, stage, percent, writtenCount}
    Engine->>Bridge: /v1/chat/completions（经 GuardedModel）
    Bridge-->>Engine: 200 / 400 empty_response_breaker / 429
    Entry->>Node: stdout: result {contractVersion:3, outcome, usage, artifacts}
    Node->>Contract: 按 result 收尾并校验
    Note over Node,Contract: resultGrace 后未退出则杀进程树
    Probe->>Probe: setup-env.sh 建独立 venv
    Probe->>Probe: probe-no-llm-graph.py 与 probe-graph-patch.py 离线验收
```

关键边界包括：

- `entry.py` 在导入 `codewiki` 之前替换 `sys.stdout`，仅 `emit()` 通过 `_REAL_STDOUT` 写协议行，避免 `print`、横幅或 `click.secho` 污染协议流；`_EMIT_LOCK` 保证并发帧整行串行。
- 入口绕开会读取本机凭证的 `ConfigManager`，只从 `CODEWIKI_BASE_URL`、`CODEWIKI_API_KEY`、`CODEWIKI_MAIN_MODEL`、`CODEWIKI_CLUSTER_MODEL` 组装配置，模型通道密钥由 Node 侧 loopback 桥注入，错误文案只提环境变量名而不打印值。
- 入口顶层钉死 UTF-8，并用 `_popen_init_utf8` 兜底子进程文本编码；`中文 空格 fixture` 专门覆盖含中文与空格路径。
- `_salvage()` 在崩溃、模型失败或 `ChannelBreakerTripped` 时，如已写出文章则降级 `partial` 并保留真实产物与 `usage`，避免状态未留档导致下一轮退回全量；一篇未写才判 `failed`。

## 核心组件文档与模块结构

| 顶层组件 | 文档入口 | 关联内容与子页 |
| --- | --- | --- |
| 引擎 JavaScript 运行时、规划与质量管线 | 引擎 JavaScript 运行时、规划与质量管线 | 引擎客户端生命周期与工作区快照、LLM 与原生运行时桥 |
| Python 引擎运行时 | [Python 引擎运行时](python-engine-runtime.md) | [协议入口、进度映射与模型通道熔断](python-engine-runtime-protocol-entry-and-stage-map.md)、[增量适配与文件归属补齐](python-engine-runtime-incremental-adapters.md)、[源码分析面与独立检索入口](python-engine-runtime-analysis-surface.md) |
| FSoft 引擎探针工具与夹具 | [FSoft 引擎探针工具与夹具](fsoft-engine-probe-tooling-and-fixtures.md) | `setup-env.sh`、`probe-no-llm-graph.py`、`probe-graph-patch.py`、`probe-graph-callsites.py`、`test-vendored-analyzers.py`、`verify-vendored-analyzers.py` |