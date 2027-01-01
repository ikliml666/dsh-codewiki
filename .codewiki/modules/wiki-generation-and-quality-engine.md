---
title: Wiki 生成与质量引擎总览
type: module
source_files:
  - lib/engine/apply-plan.js
  - lib/engine/client.js
  - lib/engine/contract.js
  - lib/engine/manifest.js
  - lib/engine/native-run.js
  - lib/engine/native-state.js
  - lib/engine/output.js
  - lib/engine/process-tree.js
  - lib/engine/workspace-snapshot.js
  - lib/engine/llm-bridge.js
  - lib/engine/openai-bridge.js
  - lib/engine/mapping.js
  - lib/engine/proofread.js
  - lib/engine/quality-gate.js
  - lib/engine/techdocs.js
  - lib/engine/wiki-links.js
  - lib/engine/python/channel_breaker.py
  - lib/engine/python/entry.py
  - lib/engine/python/fsoft_runtime.py
  - lib/engine/python/search_index.py
  - lib/engine/python/source_surface.py
  - lib/engine/python/stage_map.py
  - lib/engine/python/tree_coverage.py
tags: []
generated_by: fsoft-native
fsoft_page: Wiki_generation_and_quality_engine.md
---
# Wiki 生成与质量引擎总览

## 模块目的

`Wiki_generation_and_quality_engine` 负责把宿主 DSH 与上游 FSoft `codewiki` 原生引擎连接为一条受契约约束的 Wiki 生成与质量流水线。它覆盖原生作业编排、模型通道适配、FSoft 产物映射与采用裁决、Python 运行时四个层面，把跨语言调用归一为 `EngineResult` / `EngineProgress` / `EngineError`，并让环境锁、工作区快照、质量门裁决、写集与自动提交处于同一条可追溯链路中。

只有真正生效、通过质量门且基线可推进的产物才进入 `.codewiki/` 与 `CodeWiki.md`，并由 `cw index`、`cw meta update` 与 `git commit` 落地。

## 架构总览

```mermaid
flowchart TB
  subgraph HOST["Node 宿主编排"]
    NR["runNativeJob / native-run.js"]
    CT["contract.js<br/>EngineResult / EngineProgress / EngineError"]
    CL["client.js<br/>协议客户端"]
    PT["process-tree.js<br/>进程树终止与存活检查"]
    MF["manifest.js / native-state.js / workspace-snapshot.js<br/>环境锁、增量状态与快照"]
  end

  subgraph BRIDGE["模型通道适配"]
    LB["llm-bridge.js<br/>loopback HTTP 服务"]
    OB["openai-bridge.js<br/>OpenAI 与 GenerateOptions 转换"]
    LLM["宿主 llm.stream(GenerateOptions)"]
  end

  subgraph PY["FSoft Python 运行时"]
    EP["entry.py<br/>JSON-lines 协议与结果契约"]
    SM["stage_map.py<br/>进度映射"]
    CB["channel_breaker.py<br/>空产出熔断"]
    RT["fsoft_runtime.py / tree_coverage.py<br/>增量计划与覆盖补齐"]
    FS["FSoft codewiki<br/>CLIDocumentationGenerator"]
  end

  subgraph QUALITY["质量、映射与采用裁决"]
    OUT["output.js<br/>validateOutput / buildWritePlan"]
    MAP["mapping.js<br/>FSoft docs 树映射"]
    WL["wiki-links.js<br/>统一链接扫描"]
    PR["proofread.js<br/>死链校对"]
    GATE["quality-gate.js<br/>gateNativeOutput / assessBaseline"]
    TD["techdocs.js<br/>站点回读"]
  end

  subgraph APPLY["落地与仓库产物"]
    APL["apply-plan.js<br/>applyNativeOutput"]
    DOC[".codewiki/ 与 CodeWiki.md"]
    CW["cw index / cw meta update"]
    GIT["git commit"]
  end

  NR -->|"环境与快照"| MF
  NR -->|"启动模型桥"| LB
  NR -->|"启动引擎"| CL
  CL -->|"取消与终止"| PT
  LB -->|"协议翻译"| OB
  LB -->|"无密钥调用"| LLM
  CL -->|"stdin JSON 请求"| EP
  EP -->|"进度与结果 JSON 行"| CL
  CL -->|"归一消息"| CT
  CT -->|"终态约束"| NR
  EP --> SM
  EP --> CB
  EP --> RT
  EP -->|"config dict 与 adapter"| FS
  CB -.->|"熔断补丁"| FS
  RT -.->|"增量适配"| FS
  FS -->|"HTTP /v1/chat/completions"| LB
  FS -->|"FSoft 五段进度"| EP
  FS -->|"docs 树"| OUT
  NR -->|"质量门裁决"| GATE
  OUT --> MAP
  OUT --> GATE
  MAP --> GATE
  WL --> GATE
  WL --> PR
  GATE -->|"死链问题"| PR
  PR -->|"校对后 docs 树"| GATE
  GATE -->|"report 与 rendered"| APL
  TD -->|"extraFiles"| APL
  APL --> DOC
  DOC --> CW
  CW --> GIT
```

## 典型执行时序

```mermaid
sequenceDiagram
  participant IX as index.js / 入口
  participant NR as runNativeJob
  participant ST as manifest / native-state / workspace-snapshot
  participant LB as llm-bridge.js
  participant LL as 宿主 llm
  participant CL as client.js
  participant PY as entry.py + FSoft
  participant OUT as output.js + mapping.js
  participant GATE as quality-gate.js
  participant AP as apply-plan.js
  participant REPO as cw 与 git

  IX->>NR: runNativeJob 传入 deps.llm 与配置
  NR->>ST: doctor、增量决议、工作区快照
  ST-->>NR: engine-lock、effectiveChanges、snapshot sha
  NR->>LB: startLlmBridge({llm, provider, model, effortByStage, emptyStreakLimit})
  LB-->>NR: url、placeholderKey、stats、setStage、close
  NR->>CL: runEngine generate 或 update
  CL->>PY: 写入 stdin JSON 请求并启动进程
  PY->>LB: POST /v1/chat/completions 使用 Bearer placeholderKey
  LB->>LL: llm.stream(options, signal)
  LL-->>LB: StreamChunk (text-delta / tool-call-delta / usage / finish)
  LB-->>PY: 200 SSE 或 JSON，熔断时 400 empty_response_breaker
  PY-->>CL: progress 与 result JSON 行
  CL-->>NR: EngineResult 与进程元数据
  PY-->>OUT: docs 树、module_tree.json、metadata.json
  OUT-->>GATE: 产物自洽问题、articles、pageAliases
  NR->>GATE: gateNativeOutput 采用裁决
  GATE-->>NR: report、blockers、baselineEligible
  NR->>AP: applyNativeOutput(report, extraFiles, pruneRoots, deleteFiles)
  AP->>REPO: 写盘、cw index、cw meta update、自动提交
  REPO-->>AP: outcome、blockers、commit 事实
  AP-->>NR: 落地事实
  NR-->>IX: 严格终态合成，最弱一环说了算
```

## 关键不变量

- 契约先于终态：`done` 不带 `blockers`，`partial` 必须带 `blockers`，`failed` 必须带 `error`。
- 模型通道最小且隔离：桥绑定 `127.0.0.1` 随机端口，仅校验占位 key，不读取、不转发真实凭证。
- 状态与产物同事务：`engine-lock.json`、`.codewiki/_native-state/`、文章与可选 `extraFiles` 进入 `applyNativeOutput` 的写集，共享 pre-image、回滚与自动提交。
- 只有 `outcome === 'done'` 才推进基线；`partial`、`failed`、`cancelled` 以及 `full_fallback`、`detector_failure` 均不得推进基线。

## 核心组件文档

| 子模块 | 核心职责 | 文档 |
| --- | --- | --- |
| `Engine_orchestration_and_execution` | `native-run.js`、`client.js`、`contract.js`、`manifest.js`、`native-state.js`、`workspace-snapshot.js`、`output.js`、`apply-plan.js`：原生作业编排、结果契约、进程生命周期、环境状态与产物落地 | [引擎编排与执行](engine-orchestration-and-execution.md) |
| `Engine_LLM_and_OpenAI_bridges` | `lib/engine/openai-bridge.js` 与 `lib/engine/llm-bridge.js`：协议转换、loopback HTTP 服务、重试、备选模型、限流处置与熔断 | [引擎 LLM 与 OpenAI 桥接层](engine-llm-and-openai-bridges.md) |
| `Engine_documentation_quality_and_mapping` | `mapping.js`、`wiki-links.js`、`proofread.js`、`quality-gate.js`、`techdocs.js`：产物映射、链接自洽、死链校对、采用门与站点回读 | [文档质量、映射与站点回读引擎](engine-documentation-quality-and-mapping.md) |
| `Fsoft_Engine_Python_runtime` | `lib/engine/python/`：JSON-lines 入口、进度映射、空产出熔断、增量计划冻结、覆盖补齐与源码分析面 | [FSoft 原生引擎 Python 运行时](fsoft-engine-python-runtime.md) |

### 核心细化入口

| 关注点 | 文档 |
| --- | --- |
| 协议客户端、原生编排与进程树 | [协议客户端与进程生命周期](engine-execution-client-and-process-lifecycle-protocol-client.md)、[原生编排](engine-execution-client-and-process-lifecycle-native-orchestration.md) |
| 结果契约、输出解析与写集落地 | [结果契约与校验](engine-result-contract-validation.md)、[输出解析](engine-plan-application-and-output-selection-output-parsing.md)、[计划应用与输出选择](engine-plan-application-and-output-selection.md) |
| 清单、原生状态与工作区快照 | [引擎清单、原生状态与工作区快照](engine-manifest-native-state-and-workspace-snapshots.md) |
| Python 入口、进度与熔断 | [入口协议、进度映射与模型通道熔断](fsoft-engine-python-runtime-protocol-and-progress.md) |
| Python 增量适配与源码分析面 | [增量执行计划冻结与依赖图覆盖补齐](fsoft-engine-python-runtime-incremental-adapters.md)、[源码分析面与独立检索入口](fsoft-engine-python-runtime-source-surface-and-search.md) |