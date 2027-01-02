---
title: CodeWiki_Generation_Engine_Pipeline 模块概览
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
  - lib/engine/python/fsoft_runtime.py
tags: []
generated_by: fsoft-native
fsoft_page: CodeWiki_Generation_Engine_Pipeline.md
---
# CodeWiki_Generation_Engine_Pipeline 模块概览

`CodeWiki_Generation_Engine_Pipeline` 是 CodeWiki 生成引擎流水线的目标模块（标记为 `is_target_for_overview_generation: true`）。它将一次原生引擎编译从变更感知、环境与契约校验、模型桥与进程协议、Python 原生运行、质量门，到 `.codewiki/` 与 `CodeWiki.md` 原子落地串成可验证链路。模块不重新实现依赖图、聚类或文章写作，而是围绕「变化是否被完整看见」「引擎结果是否可信」「模型凭证是否隔离」「文章是否合法」「产物是否真正入库」建立硬边界，并以 `done`、`partial`、`failed`、`cancelled` 归一终态。

## 模块结构

- `engine`：`engine_apply_plan`、`engine_article_governance`、`engine_change_tracking`、`engine_protocol_client`。
- `engine_2`：无独立子目录；文档聚焦 `lib\engine\contract.js`、`lib\engine\llm-bridge.js`、`lib\engine\manifest.js`、`lib\engine\mapping.js`。
- `engine_3`：`engine_3_native_run`、`engine_3_native_state`、`engine_3_openai_bridge`。
- `engine_4`：`engine_4_entry_protocol`、`engine_4_output_validation`、`engine_4_runtime_patches`。

## 架构总览

图 1：模块分组、宿主边界与仓库产物

```mermaid
flowchart TB
  subgraph HOST["宿主调度与模型服务"]
    H1["index.js / JobService<br/>调度与进度消费"]
    H2["宿主 llm 服务<br/>真实凭证仅 provider 内部可见"]
  end

  subgraph PIPE["CodeWiki_Generation_Engine_Pipeline"]
    subgraph E3["engine_3<br/>生产通道编排"]
      N3["engine_3_native_run<br/>runNativeJob / settle"]
      S3["engine_3_native_state<br/>readState / hydrateDocsDir / captureDocsDir"]
      B3["engine_3_openai_bridge<br/>OpenAI 与 DSH 纯转换"]
    end
    subgraph E2["engine_2<br/>边界与翻译层"]
      C2["contract.js<br/>validateEngineResult / engineResult"]
      L2["llm-bridge.js<br/>startLlmBridge"]
      M2["manifest.js<br/>doctor / buildLockBody"]
      P2["mapping.js<br/>mapFsoftOutput"]
    end
    subgraph E1["engine<br/>采集、协议、治理与落地"]
      T1["lib/change-set.js<br/>collectChangeSet"]
      C1["lib/engine/client.js<br/>createProtocolReader / runEngine"]
      A1["lib/article-contract.js / lib/article-repair.js<br/>inspectArticle / repairArticle"]
      Y1["lib/engine/apply-plan.js<br/>applyNativeOutput"]
    end
    subgraph E4["engine_4<br/>原生引擎运行层"]
      Q4["engine_4_entry_protocol<br/>entry.py"]
      P4["engine_4_runtime_patches<br/>channel_breaker.py / fsoft_runtime.py"]
      V4["engine_4_output_validation<br/>output.js / proofread.js / process-tree.js"]
    end
  end

  subgraph EXT["相邻系统、质量门与仓库产物"]
    GIT["git CLI<br/>仓库变更与提交范围"]
    QG["quality-gate.js<br/>gateNativeOutput"]
    PY["内置 FSoft 引擎<br/>CLIDocumentationGenerator"]
    FS[".codewiki/ 与 CodeWiki.md<br/>写集、索引、基线与提交"]
  end

  H1 -->|"注入 llm / config / signal"| N3
  GIT -->|"四路查询"| T1
  T1 -->|"ChangeSet 与 fallback 信号"| N3
  N3 <-->|"受管状态读写"| S3
  N3 -->|"doctor 与 buildLockBody"| M2
  N3 -->|"startLlmBridge"| L2
  L2 -->|"调用纯转换函数"| B3
  B3 --> H2
  N3 -->|"runEngine"| C1
  C1 -->|"一行 JSON 请求"| Q4
  Q4 --> P4
  P4 -->|"运行期补丁"| PY
  PY -->|"OpenAI 兼容请求"| L2
  PY -->|"hello / progress / result"| C1
  C1 -->|"EngineResult 校验"| C2
  N3 -->|"终态归一"| C2
  PY -->|"docs 树"| V4
  V4 -->|"problems 与写集计划"| QG
  PY -->|"docs 树与 module_tree.json"| P2
  P2 -->|"映射写集"| QG
  QG -->|"report"| Y1
  A1 -->|"契约检查与 repairArticle"| Y1
  N3 -->|"applyNativeOutput"| Y1
  Y1 -->|"写盘、索引、基线"| FS
  Y1 -->|"commitWikiArtifacts 或 autoCommitWiki"| GIT
```

## 主流程与终态裁决

图 2：`runNativeJob` 正常主链

```mermaid
flowchart TD
  A["环境与锁校验<br/>doctor + engine-lock"] --> B["增量决议<br/>change-set + native-state"]
  B --> C{"决议结果？"}
  C -->|"UPDATE"| D["水合或现场续跑 docs"]
  C -->|"FULL"| E["记录 fallbackReason"]
  D --> F["工作区快照<br/>createWorkspaceSnapshot"]
  E --> F
  F --> G["startLlmBridge + runEngine"]
  G --> H["archiveDocsTree<br/>原始树留档"]
  H --> I["gateNativeOutput<br/>必要时死链源页校对并重判门"]
  I --> J["采集受管状态与写集<br/>persistState / lock / TechDocs / 存量页清理"]
  J --> K["applyNativeOutput<br/>写盘、索引、基线、提交"]
  K --> L["weakest 合成终态<br/>settle 归一 EngineResult"]
```

## 关键约束

- `engine`：四路采集不可信时返回 `ok=false` 或 `state='missing-base'` 并带 `fallback='full'`；`lib/engine/client.js` 要求 stdout 仅承载 JSON-lines，没有 `result` 即协议破坏；`applyNativeOutput` 以 `APPLY_WRITE_ROOTS` 限定 `.codewiki/` 与 `CodeWiki.md`，索引或基线失败整批回滚。
- `engine_2`：`ENGINE_CONTRACT_VERSION = 3` 固定终态不变量，`done` 不带 `blockers`、`partial` 至少一条 `blockers`、`failed` 必须带 `error`；`startLlmBridge` 只监听 `127.0.0.1` 随机端口并校验每次生成的占位 key，不读凭证文件、不转发 `Authorization`；`UPSTREAM_COMMIT` 与 `engine.commit` 语义分离。
- `engine_3`：`runNativeJob` 以 `weakest(engine, gate, apply)` 合成终态并统一经 `settle` 归一；`failed` / `cancelled` / `partial` 一律不推进基线，锁不一致或依赖不闭合时不启动引擎。
- `engine_4`：`channel_breaker.py` 必须在构造 `CLIDocumentationGenerator` 前安装；`ChannelBreakerTripped` 继承 `BaseException` 以穿透 `except Exception`；取消时通过 `terminateProcessTree` 回收整棵子进程树，产物问题以稳定 `kind` 上报而不降级为警告。

## 核心组件文档

| 分组文档 | 覆盖范围 |
| --- | --- |
| [engine.md](engine.md) | 变更采集、协议客户端、文章治理与原生产物落地 |
| [engine_2.md](engine-2.md) | 跨进程契约、宿主模型回环桥、环境清单与 FSoft 产物映射 |
| [engine_3.md](engine-3.md) | 生产通道编排、跨轮受管状态与 OpenAI 兼容纯转换 |
| [engine_4.md](engine-4.md) | 原生运行层、运行时补丁与产物自洽校验 |

| 子组件文档 | 关键入口与边界 |
| --- | --- |
| [变更采集与增量凭据](engine-change-tracking.md) | `collectChangeSet`、`parseNameStatus`、`normChangePath`、`isWikiProduct` |
| [引擎协议客户端](engine-protocol-client.md) | `createProtocolReader`、`runEngine`，以 `requestId` 关联协议帧并归一超时、静默、取消、崩溃 |
| [文章治理](engine-article-governance.md) | `inspectArticle`、`repairArticle`、`repairFences`、`hasCompiledWiki` |
| [原生产物落地器](engine-apply-plan.md) | `applyNativeOutput`、`checkWriteTargets`、`checkDeleteTargets`、`toApplyBlockers` |
| [生产通道编排与终态裁决](engine-3-native-run.md) | `runNativeJob`、`settle`、`RANK`、`weakest` |
| [跨轮受管状态](engine-3-native-state.md) | `stateDocFiles`、`readState`、`isUpdateEligible`、`hydrateDocsDir`、`captureDocsDir`、`mergeUnconsumed` |
| [OpenAI 与 DSH 纯转换](engine-3-openai-bridge.md) | `toLlmRequest`、`chunksToCompletion`、`streamChunkToSse`、`finishFailureToHttp` |
| [薄入口与协议边界](engine-4-entry-protocol.md) | `entry.py` 分派 `doctor` / `generate` / `update` / `cancel`，stdout 守卫与终态翻译 |
| [运行时补丁](engine-4-runtime-patches.md) | `channel_breaker.py`、`fsoft_runtime.py`，熔断与增量并行补丁 |
| [产物校验与进程树](engine-4-output-validation.md) | `output.js`、`proofread.js`、`process-tree.js`，写集计划、死链校对与整树终止 |