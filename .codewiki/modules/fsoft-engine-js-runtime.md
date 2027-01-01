---
title: FSoft_Engine_JS_Runtime 概览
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
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Production_and_FSoft_Engine_Runtime/FSoft_Engine_JS_Runtime.md
---
# FSoft_Engine_JS_Runtime 概览

`FSoft_Engine_JS_Runtime` 是 `@ikliml666/dsh-codewiki` 中承载 FSoft 原生 Python 引擎的 Node 侧运行与落地控制层。它把上层作业编排发起的 `doctor` / `generate` / `update` / `cancel` 动作转换为受管子进程执行，把模型调用通过本地 OpenAI 兼容桥转交宿主 `llm.stream`，并将引擎返回的 `docs` 树翻译、校对、质量裁决并原子落地为 `CodeWiki.md` 与 `.codewiki/`。迁移后 Node 不再自行计算依赖图、聚类或文章正文；语义事实来自 Python 引擎，而本模块用显式证据固定「引擎是否做成」「产物是否可写」「入库是否真的成立」三件事。

## 架构总览

图 1：核心组件与数据流

```mermaid
flowchart TB
  JOB["上层编排 index.js / JobService"]
  subgraph Runtime["FSoft_Engine_JS_Runtime"]
    R["Native_Runtime_Lifecycle_and_Snapshot_State<br/>runNativeJob 编排与严格裁决链"]
    S["Native_Runtime_Lifecycle_and_Snapshot_State<br/>doctor / engine-lock / native-state / snapshot / process-tree"]
    C["Engine_Entrypoint,_Result_Contract,_and_Output<br/>client.js / contract.js / output.js"]
    E["LLM_and_OpenAI_Bridge<br/>openai-bridge.js / llm-bridge.js"]
    M["Documentation_Mapping,_Proofreading,_and_Links<br/>mapping.js / wiki-links.js / proofread.js / techdocs.js"]
    Q["Native_Output_Application_and_Quality_Gate<br/>quality-gate.js 采用门"]
    A["Native_Output_Application_and_Quality_Gate<br/>apply-plan.js 落地器"]
  end
  subgraph Host["宿主进程"]
    L["宿主 llm 服务<br/>真实凭证仅在宿主内部"]
  end
  subgraph Py["FSoft Python 引擎"]
    P["entry.py<br/>进度帧与 docs 树"]
  end
  subgraph Repo["仓库产物"]
    O["CodeWiki.md / .codewiki/ / _meta.yaml"]
  end

  JOB -->|"请求与超时信号"| R
  R <-->|"环境校验与受管状态"| S
  R -->|"runEngine"| C
  C -->|"spawn 与请求行"| P
  P -->|"stdout JSON-lines"| C
  R -->|"startLlmBridge"| E
  P -->|"OpenAI 兼容请求"| E
  E -->|"GenerateOptions"| L
  L -->|"StreamChunk 流"| E
  E -->|"OpenAI JSON 或 SSE"| P
  C -->|"collectOutput 与 validateOutput"| M
  M -->|"写集描述与校对结果"| Q
  Q -->|"GateReport"| A
  A -->|"写盘、索引、基线、提交"| O
  A -->|"ApplyResult"| R
  R -->|"weakest 合成终态"| JOB
```

核心路径中，`native-run.js` 负责环境锁、增量决议与终态合成；`client.js`、`contract.js` 与 `output.js` 负责进程协议、结果契约与产物自洽；桥接层只负责协议转换与凭证隔离；映射与校对层负责把 `docs` 树转换成插件写集并修复死链正文；质量门与落地器把「裁决通过」和「入库成立」分成两步。

## 严格裁决链

图 2：编译编排与最弱环节裁决

```mermaid
flowchart LR
  A["1. env<br/>doctor 与 engine-lock"] --> B["1.5 增量决议<br/>full 或 update"]
  B --> C["1.9 工作区快照<br/>consumedCommit"]
  C --> D["2. 引擎<br/>generate 或 update"]
  D --> E["2.6/2.9 原始树留档、校对与质量门"]
  E --> F["3.5-3.8 采集状态、锁与站点"]
  F --> G["4. 落地器<br/>write / index / baseline / commit"]
  G --> H["5. 终态<br/>weakest 合成"]
  D -->|"signal 或 timeout"| I["terminateProcessTree"]
```

终态强弱由 `RANK = { cancelled: 0, failed: 1, partial: 2, done: 3 }` 与 `weakest` 合成，只允许单调变弱。质量门裁决 `partial` 或落地器回滚时，结果不能被 `EngineResult` 的 `done` 洗白；`failed` / `cancelled` / `partial` 不推进基线且不改写受管状态。

## 核心组件文档

| 组件 | 文档 | 职责 |
| --- | --- | --- |
| `Native_Runtime_Lifecycle_and_Snapshot_State` | [原生运行时生命周期与快照状态](native-runtime-lifecycle-and-snapshot-state.md) | 通过 `runNativeJob` 编排完整编译，锁定环境与依赖，管理跨轮受管状态、工作区快照和子进程树终止，并合成严格终态。 |
| `Engine_Entrypoint,_Result_Contract,_and_Output` | [引擎入口、结果契约与产物输出](engine-entrypoint-result-contract-and-output.md) | 起停受管子进程、解析 stdout JSON-lines 协议，固定 `EngineResult` / `EngineProgress` / `EngineError` 契约，并只读解析与校验 `docs` 产物。 |
| `LLM_and_OpenAI_Bridge` | [LLM 与 OpenAI 兼容桥接层](llm-and-openai-bridge.md) | 在 `127.0.0.1` 随机端口提供 OpenAI 兼容回环桥，将引擎请求转换为宿主 `llm.stream` 调用，并处理阶段档位、重试、限流与熔断。 |
| `Documentation_Mapping,_Proofreading,_and_Links` | [文档映射、校对与链接](documentation-mapping-proofreading-and-links.md) | 将 FSoft `docs` 树映射为 `CodeWiki.md` 与 `.codewiki/` 写集，统一跨页链接扫描，修复死链正文并回读 TechDocs 站点产物。 |
| `Native_Output_Application_and_Quality_Gate` | [原生输出采用门与落地器](native-output-application-and-quality-gate.md) | 通过 `quality-gate.js` 产出 `GateReport`，再由 `apply-plan.js` 按 `write` → `index` → `baseline` → `commit` 事务落盘并治理存量页面。 |

## 关键边界与不变量

- **协议与契约**：`ENGINE_PROTOCOL_VERSION = 1` 与 `ENGINE_CONTRACT_VERSION = 3` 独立演进；stdout 只承载 JSON-lines，缺少 `result` 即协议破坏；`done` 不许带 `blockers`，`partial` 必须带 `blockers`，`failed` 必须带 `error`。
- **凭证边界**：`llm-bridge.js` 绑定 `127.0.0.1` 随机端口并校验 `dsh-bridge-` 占位 key，不读取、不接收、不转发真实 `api_key`；真实凭证只留在宿主 provider 内部。
- **映射与校对**：`mapping.js` 不臆造 `source_files`、不静默丢弃未映射页、不覆盖 slug 冲突、不改技术内容；`proofread.js` 只修正文中的死链，改完仍须重新通过质量门。
- **质量与落地**：质量门区分 `defect` / `degradation` / `stale`，只有三类皆空且入口可读才算 `done`；落地写集仅覆盖 `.codewiki/` 与 `CodeWiki.md`，索引或基线失败按 pre-image 回滚，提交失败则保留文章并记 `commit-failed` 阻塞。