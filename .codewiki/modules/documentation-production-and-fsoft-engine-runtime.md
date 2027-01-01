---
title: 文档生产与 FSoft 引擎运行时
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
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Production_and_FSoft_Engine_Runtime.md
---
# 文档生产与 FSoft 引擎运行时

`Documentation_Production_and_FSoft_Engine_Runtime` 是 `@ikliml666/dsh-codewiki` 中负责文档生产契约、FSoft 原生 Python 引擎跨进程适配与 Node 侧运行落地的模块。它位于上层作业编排与仓库 Wiki 产物之间，把源码变更、引擎执行、模型桥接、文档映射、质量裁决和事务落地串成一条可验证链路，并用显式证据固定「引擎是否做成」「产物是否可写」「入库是否真的成立」。

## 模块结构与职责

- `Article_and_Wiki_Document_Pipeline`：共享判据层，提供文章契约闸门 `inspectArticle`、存量文章修复 `repairArticle` / `repairFences`、四路 Git 变更采集 `collectChangeSet` 与已编译 Wiki 判定 `hasCompiledWiki`；自身不写盘、不执行 Git 写操作、不启动引擎。
- `FSoft_Engine_JS_Runtime`：Node 侧运行与落地控制层，把上层 `doctor` / `generate` / `update` / `cancel` 动作转换为受管子进程执行，转交模型请求，翻译并校对 `docs` 树，经质量门后落地 `CodeWiki.md` 与 `.codewiki/`。
- `FSoft_Engine_Python_Runtime`：Python 进程内适配层，负责 `entry.py` 协议入口、进度桥接、模型通道熔断、增量续跑、源码排除清单与独立检索；依赖图构建、模块聚类、文章写作和增量 diff 由 vendored FSoft 引擎完成。

目录结构如下：

- `Article_and_Wiki_Document_Pipeline`
- `FSoft_Engine_JS_Runtime`
  - `Native_Output_Application_and_Quality_Gate`
    - `Native_Output_Application_and_Quality_Gate_apply_plan`
    - `Native_Output_Application_and_Quality_Gate_quality_gate`
  - `Engine_Entrypoint,_Result_Contract,_and_Output`
  - `LLM_and_OpenAI_Bridge`
  - `Native_Runtime_Lifecycle_and_Snapshot_State`
    - `Native_Runtime_Lifecycle_and_Snapshot_State_env_and_process`
    - `Native_Runtime_Lifecycle_and_Snapshot_State_orchestration`
    - `Native_Runtime_Lifecycle_and_Snapshot_State_state_and_snapshot`
  - `Documentation_Mapping,_Proofreading,_and_Links`
- `FSoft_Engine_Python_Runtime`
  - `FSoft_Engine_Python_Runtime_entry_and_channel_guard`
  - `FSoft_Engine_Python_Runtime_incremental_adapters`
  - `FSoft_Engine_Python_Runtime_source_analysis`

## 架构总览

图 1：核心模块与数据流

```mermaid
flowchart TB
  subgraph UP["上层与输入"]
    U["上层编排<br/>doctor / generate / update / cancel"]
    G["Git 仓库与工作区<br/>committed / staged / unstaged / untracked"]
  end

  subgraph MOD["Documentation_Production_and_FSoft_Engine_Runtime"]
    P["Article_and_Wiki_Document_Pipeline<br/>文章契约、存量修复、四路变更采集、已编译判定"]
    J1["FSoft_Engine_JS_Runtime<br/>runNativeJob 与严格裁决链"]
    J2["FSoft_Engine_JS_Runtime<br/>client.js / contract.js / output.js"]
    J3["FSoft_Engine_JS_Runtime<br/>openai-bridge.js / llm-bridge.js"]
    J4["FSoft_Engine_JS_Runtime<br/>mapping.js / proofread.js / wiki-links.js"]
    J5["FSoft_Engine_JS_Runtime<br/>quality-gate.js / apply-plan.js"]
    PY["FSoft_Engine_Python_Runtime<br/>entry.py / stage_map.py / channel_breaker.py / fsoft_runtime.py / source_surface.py"]
  end

  subgraph FS["内置 FSoft 引擎"]
    FG["CLIDocumentationGenerator / IncrementalUpdater / LeafAgentRunner"]
  end

  subgraph HOST["宿主进程"]
    L["宿主 llm 服务<br/>真实凭证仅在宿主内部"]
  end

  subgraph OUTG["仓库产物"]
    O["CodeWiki.md / .codewiki/ / _meta.yaml"]
  end

  U -->|"请求与超时信号"| J1
  G -->|"四路 Git 改动"| P
  P -->|"ChangeSet 与文章判据"| J1
  P -->|"inspectArticle / repairArticle"| J5
  J1 -->|"runEngine"| J2
  J2 -->|"stdin 一行 JSON"| PY
  PY -->|"stdout JSON-lines"| J2
  PY -->|"OpenAI 兼容请求"| J3
  J3 -->|"GenerateOptions"| L
  L -->|"StreamChunk 流"| J3
  J3 -->|"OpenAI JSON 或 SSE"| PY
  PY -->|"驱动 FSoft 执行"| FG
  FG -->|"进度帧与异常"| PY
  J2 -->|"collectOutput 与 validateOutput"| J4
  J4 -->|"写集描述与校对结果"| J5
  J5 -->|"写盘、索引、基线、提交"| O
  J5 -->|"ApplyResult"| J1
  J1 -->|"weakest 合成终态"| U
```

图 2：端到端编译、质量门与落地流程

```mermaid
sequenceDiagram
  participant U as 上层编排
  participant IX as index.js
  participant CS as change-set.js
  participant EN as FSoft 引擎与 runEngine
  participant BR as llm-bridge.js
  participant QG as quality-gate.js
  participant AC as article-contract.js
  participant AR as article-repair.js
  participant AP as apply-plan.js

  U->>IX: generate / update
  IX->>CS: collectChangeSet(cwd, baseCommit)
  CS-->>IX: ChangeSet，采不全时 fallback='full'
  IX->>EN: doctor / generate / update，受管子进程与严格裁决
  EN->>BR: OpenAI 兼容请求，凭证隔离
  BR-->>EN: 宿主 llm.stream 返回流
  EN-->>IX: docs 树、result 与进度帧
  IX->>QG: gateNativeOutput(docsDir, ...)
  QG->>AR: repairFences(body)
  QG->>AC: checkRendered → inspectArticle(NATIVE_ARTICLE_OPTS, allowedLinks)
  AC-->>QG: issues[]，区分 error 与 warning
  QG-->>IX: GateReport
  IX->>AP: applyNativeOutput(report, ...)
  AP->>AC: auditExistingArticles → inspectArticle(NATIVE_ARTICLE_OPTS)
  AP->>AR: healExistingArticles → repairArticle
  AR-->>AP: repairs[] 与 drops[]
  AP-->>IX: 写盘、cw index、基线、自动提交与 ApplyResult
```

## 关键边界与不变量

- 协议与终态：`ENGINE_PROTOCOL_VERSION = 1` 与 `ENGINE_CONTRACT_VERSION = 3` 固定跨进程契约；stdout 只承载 JSON-lines，缺少 `result` 即协议破坏。终态通过 `RANK = { cancelled: 0, failed: 1, partial: 2, done: 3 }` 与 `weakest` 单调合成；`failed` / `cancelled` / `partial` 不推进基线且不改写受管状态。
- 凭证隔离：`llm-bridge.js` 绑定 `127.0.0.1` 随机端口并校验 `dsh-bridge-` 占位 key，真实凭证只留在宿主 provider 内部；Python 侧模型通道来自 Node 注入的进程环境变量，不读取本机凭证库。
- 文章判据与修复：`quality-gate.js` 与 `apply-plan.js` 共用 `NATIVE_ARTICLE_OPTS` 和 `inspectArticle`；`collectChangeSet` 合并 committed / staged / unstaged / untracked 四路改动，采不全时显式 `fallback='full'`；存量页先由 `repairArticle` 保内容修复，仅在正文混入模型思考或提示原文时判删。
- 质量与落地：`mapping.js` 不臆造 `source_files`、不静默丢弃未映射页、不覆盖 slug 冲突、不改技术内容；`proofread.js` 只修正死链，改后仍须重新通过质量门；`apply-plan.js` 按写盘、`cw index`、基线、提交顺序落地，索引或基线失败按 pre-image 回滚。

## 核心组件文档

| 核心模块 | 文档 | 职责摘要 |
| --- | --- | --- |
| `Article_and_Wiki_Document_Pipeline` | [文章与 Wiki 文档流水线](article-and-wiki-document-pipeline.md) | 文章契约闸门、存量修复、四路变更采集与已编译 Wiki 判定的共享底座。 |
| `FSoft_Engine_JS_Runtime` | [FSoft 引擎 JS 运行时](fsoft-engine-js-runtime.md) | 子进程协议、结果契约、模型桥接、映射校对、质量门与落地器。 |
| `FSoft_Engine_Python_Runtime` | [FSoft 引擎 Python 运行时](fsoft-engine-python-runtime.md) | `entry.py` 协议守卫、进度桥接、通道熔断、增量续跑与源码分析面。 |

关键子组件入口：

- `FSoft_Engine_JS_Runtime`
  - [原生运行时生命周期与快照状态](native-runtime-lifecycle-and-snapshot-state.md)
  - [引擎入口、结果契约与产物输出](engine-entrypoint-result-contract-and-output.md)
  - [LLM 与 OpenAI 兼容桥接层](llm-and-openai-bridge.md)
  - [文档映射、校对与链接](documentation-mapping-proofreading-and-links.md)
  - [原生输出采用门与落地器](native-output-application-and-quality-gate.md)
- `FSoft_Engine_Python_Runtime`
  - [Python 运行时入口与通道守卫](fsoft-engine-python-runtime-entry-and-channel-guard.md)
  - [Python 运行时增量适配](fsoft-engine-python-runtime-incremental-adapters.md)
  - [Python 运行时源码分析](fsoft-engine-python-runtime-source-analysis.md)