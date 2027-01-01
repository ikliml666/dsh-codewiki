---
title: Documentation_Generation_and_Quality_Pipeline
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
  - lib/article-contract.js
  - lib/article-repair.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Generation_and_Quality_Pipeline.md
---
## 目的与边界

`Documentation_Generation_and_Quality_Pipeline` 是 `dsh-codewiki` 原生编译流水线中负责文档生成、契约裁决、质量门、文章校验修复与原子落地的核心模块。它把 `Extension_Host_Interface_and_Job_Control` 发起的仓库级 Wiki 编译请求，经由环境校验、增量决议、模型通道、Node 与 Python 子进程协议、输出事实采集、语义校对和原子提交，串成一条可审计的严格裁决链。

模块要解决的核心问题是消除「裁决允许入库」与「产物真正入库、下一轮增量有可信起点」之间的落差。跨进程执行遵循 `ENGINE_CONTRACT_VERSION = 3` 与 `ENGINE_PROTOCOL_VERSION = 1`；质量门不得被引擎 `done` 替代；真实模型凭证留在宿主 provider 内；环境锁与工作区快照提供可核对事实；落地事务保证写集封闭，并在索引或基线失败时回滚。

模块由两部分互补构成：

- `engine_javascript_orchestration_and_quality`：JavaScript 编排、契约裁决、模型桥接、质量门、环境锁、工作区快照与原子落地层。
- `article_document_utilities`：纯函数文章契约与存量修复层，负责结构判定与格式修复，不碰文件系统、不写盘、不提交。

## 架构总览

图 1：`Documentation_Generation_and_Quality_Pipeline` 的总体协作关系

```mermaid
flowchart TB
  H["插件宿主与任务控制<br/>Extension_Host_Interface_and_Job_Control"] -->|"runNativeJob(options)"| E["JavaScript 编排与质量落地<br/>engine_javascript_orchestration_and_quality"]
  E -->|"水合文档、调用引擎、采集输出、质量门、原子落地"| A["纯函数文章契约与修复<br/>article_document_utilities"]
  A -->|"issues[] / repairs / drops"| E
  E -->|"spawn 与 stdin 请求 JSON"| CL["跨语言客户端<br/>client.js"]
  CL -->|"JSON-lines 协议帧"| PY["Python 引擎<br/>lib/engine/python/entry.py"]
  PY -->|"hello / progress / result / error"| CL
  CL -->|"EngineResult / EngineProgress / EngineError"| E
  PY -->|"OpenAI-compatible 请求"| BR["模型桥<br/>llm-bridge.js / openai-bridge.js"]
  BR -->|"宿主 llm.stream"| LLM["宿主 llm 服务<br/>持有真实凭证"]
  E -->|"extraFiles：状态与锁同事务"| ST["跨轮受管状态<br/>native-state.js / engine-lock.json"]
  E -->|"写集封闭、索引、提交"| FS[".codewiki/ 与 CodeWiki.md"]
  FS -->|"state.json / _meta.yaml"| ST
  E -->|"终态裁决"| H
```

图 2：从环境校验到产物落地的严格裁决链

```mermaid
flowchart LR
  A["doctor + engine-lock<br/>环境与锁校验"] --> B["四路变化集 + 受管状态<br/>增量决议"]
  B --> C["水合 docs<br/>full / update"]
  C --> D["引擎调用<br/>runEngine"]
  D --> E["预检与质量门<br/>validateOutput / gateNativeOutput"]
  E -->|"checkRendered / repairFences"| F["文章结构校验与围栏修复<br/>inspectArticle / repairFences"]
  F -->|"issues[] 与修复结果"| E
  E --> G["语义校对与站点回读<br/>proofreadPages / captureSite"]
  G --> H["存量页体检与就地修复<br/>repairArticle / healExistingArticles"]
  H --> I["原子落地<br/>applyNativeOutput"]
  I --> J["终态裁决<br/>cancelled / failed / partial / done"]
```

## 关键不变量

- `contract.js` 固定终态语义：`done` 不携带 blockers，`partial` 必须携带 blockers，`failed` 必须携带 `error`；`cancelled` 经 `terminateProcessTree` 落实为整棵受管进程树终止。
- `quality-gate.js` 将问题分流为 `defect`、`degradation`、`stale`；只有三类皆空且 `writable === true` 才是 `done`，`baselineEligible` / `canAdvanceBaseline` 的唯一来源是 `outcome === 'done'`。
- `llm-bridge.js` 只绑定 `127.0.0.1` 随机端口并校验每次启动随机生成的 `dsh-bridge-<64 位十六进制字符>` 占位 key；`Authorization` 仅用于校验，不写日志、不转发。
- `manifest.js` 的 `doctor` 串起 `probeEnvironment`、`readLock`、`compareLock`；生产路径通过 `buildLockBody` 把 `.codewiki/engine-lock.json` 放入 `extraFiles`，与文章同事务提交。
- `workspace-snapshot.js` 的 `createWorkspaceSnapshot` 用独立 `GIT_INDEX_FILE` 合成不挂 ref 的真实 commit，解决未提交改动与 `metadata.generation_info.commit_id` 的错位。
- `apply-plan.js` 以 `checkTargetPath`、`checkWriteTargets`、`checkDeleteTargets` 封闭路径范围；索引或基线失败时按写前快照逆序恢复，提交成立后以 `verifyCommitScope` 反查路径范围。
- `article_document_utilities` 中，`SEVERITY` 的 `error` 拒写，`warning` 降级；`repairArticle` 对存量页做 `keep` / `repair` / `drop`，只有文首命中 `LEAK_MARKERS` 的模型输出泄漏才判删；`repairFences` 修复不成对围栏，避免整批重复消费。

## 核心组件文档

| 核心组件文档 | 职责摘要 |
| --- | --- |
| [`engine_javascript_orchestration_and_quality`](engine-javascript-orchestration-and-quality.md) | JavaScript 编排、契约裁决、模型桥接、质量门与原子落地；包含执行编排、契约与质量门、模型桥、环境锁与工作区快照、落地与跨轮状态等核心组件文档。 |
| [`article_document_utilities`](article-document-utilities.md) | 纯函数文章契约与存量修复；`lib/article-contract.js` 判定结构合规，`lib/article-repair.js` 处理存量页修复与围栏修复。 |

`engine_javascript_orchestration_and_quality` 进一步索引以下核心组件文档：`Wiki_Plan_Application,_Coverage,_and_Document_State`、`Engine_Execution_Orchestration`、`Contract_Validation,_Quality_Gate,_and_Proofreading`、`LLM_and_OpenAI_Bridges`、`Manifest,_Locking,_and_Workspace_Snapshots`。建议按「执行编排 → 契约与质量门 → 模型桥与环境锁 → 落地与跨轮状态」的顺序阅读。