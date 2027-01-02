---
title: engine_3：原生编译裁决链、跨轮受管状态与 OpenAI 协议适配
type: module
source_files:
  - lib/engine/native-run.js
  - lib/engine/native-state.js
  - lib/engine/openai-bridge.js
tags: []
generated_by: fsoft-native
fsoft_page: CodeWiki_Generation_Engine_Pipeline/engine_3.md
---
# engine_3：原生编译裁决链、跨轮受管状态与 OpenAI 协议适配

本页是 `CodeWiki_Generation_Engine_Pipeline` 的 `engine_3` 子模块文档，覆盖原生引擎生产通道的三层关键基础设施：

1. **一次完整编译的裁决链**（`lib/engine/native-run.js`）：把「环境校验 → 增量决议 → 引擎执行 → 质量门/校对 → 受管状态采集 → 原子落地 → 严格终态合成」固定成一条不可互相洗白的直线，确保「引擎说 done 就 done」这类缺陷不再复发。
2. **跨轮受管状态底座**（`lib/engine/native-state.js`）：持久化 FSoft 组件级增量（rung 3）硬依赖的模块树、依赖图、metadata、文章底稿与 `state.json` 凭据，并通过水合/采集/回滚实现「状态与文章同事务」。
3. **OpenAI-compatible ↔ DSH LLM 纯转换层**（`lib/engine/openai-bridge.js`）：把引擎发出的 OpenAI 协议请求与响应无状态地折叠/映射到宿主的 `GenerateOptions` / `StreamChunk`，不含网络与密钥。

本模块位于宿主插件（[Extension_UI,_Command_Controller,_and_Host_Integration.md](extension-ui-command-controller-and-host-integration.md)）与引擎执行、质量门、落地器之间。同流水线其他部分见 [engine.md](engine.md)（变更集、文章契约、协议客户端、落地器）、[engine_2.md](engine-2.md)（结果契约、LLM 桥、环境锁、页面映射）、[engine_4.md](engine-4.md)（产物收集、进程树、校对、Python 入口）、[Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md](engine-5.md)（质量门、工作区快照、搜索与索引）；总览见 [CodeWiki_Generation_Engine_Pipeline.md](codewiki-generation-engine-pipeline.md)。

## 架构总览

```mermaid
flowchart TB
  subgraph Host["宿主调用方 index.js"]
    J["JobService 调度与插件配置"]
  end

  subgraph M3["本模块 engine_3"]
    NR["native-run.js<br/>runNativeJob 裁决链"]
    NS["native-state.js<br/>受管状态持久化"]
    OB["openai-bridge.js<br/>纯协议转换"]
  end

  subgraph Deps["直接依赖"]
    DOC["manifest.js::doctor<br/>engine_2.md"]
    CL["client.js::runEngine<br/>engine.md"]
    BR["llm-bridge.js::startLlmBridge<br/>engine_2.md"]
    CS["change-set.js::collectChangeSet<br/>engine.md"]
    MAP["mapping.js / output.js<br/>engine_2.md / engine_4.md"]
    GW["quality-gate.js::gateNativeOutput<br/>engine_5.md"]
    AP["apply-plan.js::applyNativeOutput<br/>engine.md"]
    PR["proofread.js::proofreadPages<br/>engine_4.md"]
    SN["workspace-snapshot.js::createWorkspaceSnapshot<br/>engine_5.md"]
    TD["techdocs.js::captureSite<br/>engine_5.md"]
  end

  J -->|"deps 注入 + 配置"| NR
  NR --> DOC
  NR --> CS
  NR --> SN
  NR --> NS
  NR --> BR
  NR --> CL
  NR --> GW
  NR --> PR
  NR --> AP
  NR --> MAP
  NR --> TD
  BR -.->|"toLlmRequest / chunksToCompletion / streamChunkToSse"| OB
  CL <-->|"OpenAI-compatible HTTP"| BR
```

### 裁决链主流程

`runNativeJob` 是本模块的编排核心，所有分支都汇聚到统一的 `settle()` 出口，且终态由「最弱的一环」决定（权重 `cancelled < failed < partial < done`）：

```mermaid
flowchart LR
  E1["env<br/>doctor + engine-lock"] --> E2["增量决议<br/>change-set + 受管状态"]
  E2 --> E3["水合 docsDir<br/>hydrateDocsDir"]
  E3 --> E4["工作区快照<br/>临时 commit"]
  E4 --> E5["模型桥 + 引擎<br/>generate / update"]
  E5 --> E6["原始树留档<br/>archiveDocsTree"]
  E6 --> E7["质量门 + 语义校对<br/>gate / proofread"]
  E7 --> E8["采集受管状态<br/>state.json + 锁 + TechDocs"]
  E8 --> E9["落地器<br/>index / 基线 / commit"]
  E9 --> E10["严格终态<br/>weakest(engine, gate, apply)"]
```

关键不变量（与 [engine_2.md](engine-2.md) 的 `contract.js`、[Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md](engine-5.md) 的 `quality-gate.js`、[engine.md](engine.md) 的 `apply-plan.js` 不变量叠加）：

| 编号 | 不变量 | 实现位置 |
| --- | --- | --- |
| 1 | 锁不一致 / 依赖不闭合 → 直接 `failed`，**不跑引擎** | `runNativeJob` 环境校验段（`doctor` 的 `probe-failed` / `drift` / `unhealthy`） |
| 2 | 引擎 `done` 不能替代质量门；门说 `partial` 终态就是 `partial` | `weakest(engineOutcome, gateOutcome, applyOutcome)` |
| 3 | 落地器说 `partial` / `failed`，终态不许 `done`（产物没入库即未交付） | `applyBlockersOf` + `finalOutcome` 合成 |
| 4 | `failed` / `cancelled` / `partial` 一律不推进基线，未消化变化留到下一轮 | `advanceBaselineOk` 与 `applyNativeOutput({ advanceBaseline })` |
| 5 | 取消是终态；取消后不再 gate/apply，但落地已完成时不抹掉已提交事实 | 三处 `signal?.aborted` 检查 + `signal?.aborted && applyRes?.applied !== true` |
| 6 | 增量消费成立仅当 `update_record.outcome=incremental/no_change` 且 gate/apply 全 `done` | `persistState` / `advanceBaselineOk` / `noChangeDrift` |

### 受管状态的数据流

FSoft 的组件级增量要读上一轮留下的四类输入，而这些文件默认位于每轮新建的临时 `docsDir`。`native-state.js` 在仓库 `.codewiki/_native-state/` 中维护权威副本（`_` 前缀确保 `cw index` 与落地器收录校验自动跳过），形成「基线快照 → 水合 → 引擎 → 采集 → 同事务提交」的闭环：

```mermaid
flowchart LR
  S0[".codewiki/_native-state/<br/>docs/ + state.json"]
  S1["临时 docsDir<br/>水合 overwrite:true"]
  S2["Python 引擎<br/>原地 patch / 图 diff"]
  S3["产物留档<br/>仓库外 rawTreeRoot"]
  S4["采集 extraFiles<br/>state.json + 锁 + TechDocs"]
  S5["applyNativeOutput<br/>同 pre-image / 回滚 / commit"]

  S0 -->|"hydrateDocsDir 复制"| S1
  S1 --> S2
  S2 -->|"archiveDocsTree 事实来源"| S3
  S2 -->|"captureDocsDir"| S4
  S4 --> S5
  S5 -->|"仅完整成功推进基线"| S0
```

## 子模块文档索引与概览

| 子模块页面 | 源文件与核心组件 | 职责摘要 |
| --- | --- | --- |
| [engine_3_native_run.md](engine-3-native-run.md) | `lib/engine/native-run.js::noop`（`runNativeJob` 等） | 原生编译编排与严格终态裁决 |
| [engine_3_native_state.md](engine-3-native-state.md) | `lib/engine/native-state.js::stateDocFiles` | 跨轮受管状态与未消费账本 |
| [engine_3_openai_bridge.md](engine-3-openai-bridge.md) | `lib/engine/openai-bridge.js::base` | OpenAI-compatible ↔ DSH LLM 纯转换 |

### [engine_3_native_run.md](engine-3-native-run.md) — 原生编译编排与严格终态裁决

`lib/engine/native-run.js`：`runNativeJob` 以全依赖注入方式编排一次原生编译，产出带 `baselineEligible` / `baselineAdvanced` / `incremental` / `gate` / `apply` / `engineLock` 现场证据的 `EngineResult`。包含增量决议（rung=0 显式全量、水合、缺页/陈链收敛、`missingRepair` 凭据）、工作区快照对齐、语义校对、受管状态采集与图组件漂移检测 `findGraphComponentDrift`、孤儿/残留/废弃页清理、TechDocs 与引擎锁同事务落盘、桥熔断统计上报。导出 `DEFAULT_ENGINE_ENTRY`、`DEFAULT_UPDATE_OPTIONS`（`rung: '3'`）、`DEFAULT_ENGINE_TIMEOUT_MS`（180 分钟）。

### [engine_3_native_state.md](engine-3-native-state.md) — 跨轮受管状态与未消费账本

`lib/engine/native-state.js`：以 `.codewiki/_native-state/`（常量 `NATIVE_STATE_DIR`）保存增量硬依赖文件（`module_tree.json`、`metadata.json`、`temp/dependency_graphs/` 等，见 `stateDocFiles` / `STATE_REQUIRED_DOCS` / `isStateDocPath`）。提供 `readState`、`isUpdateEligible`、`hydrateDocsDir`、`captureDocsDir`、`archiveDocsTree`、`buildStatePayload` / `stateFileItem` / `stateFingerprint` 与未提交改动的跨轮携带 `mergeUnconsumed`。`graphFileName` 按 Unicode 字母数字规则对齐 Python `sanitize_repo_name`。

### [engine_3_openai_bridge.md](engine-3-openai-bridge.md) — OpenAI-compatible ↔ DSH LLM 纯转换

`lib/engine/openai-bridge.js`：无 I/O、无密钥的纯函数转换层。请求方向以 `toLlmRequest` 将 OpenAI `chat.completion` 消息、`tools`、采样参数映射为 DSH `GenerateOptions`（system 抽槽、assistant `tool_calls` 保持原始 JSON 字符串、assistant 历史消息带 `source.kind='model'`）；响应方向以 `chunksToCompletion` / `streamChunkToSse` / `sseFrame` 折叠或逐帧中转 `StreamChunk`，`finishReasonToOpenAI` / `finishFailureToHttp` 区分正常终止与上游故障，`usageToOpenAI` 把不含缓存的 `inputTokens` 折算成 OpenAI `prompt_tokens`。占位 key 约束见 `PLACEHOLDER_KEY_PATTERN`。

## 关键协作与运行条件

```mermaid
sequenceDiagram
  participant Host as "index.js（宿主）"
  participant NR as "native-run.js"
  participant BR as "llm-bridge.js"
  participant CL as "client.js"
  participant PY as "entry.py（FSoft）"
  participant GW as "quality-gate.js"
  participant AP as "apply-plan.js"

  Host->>NR: runNativeJob(repoRoot, scope, deps)
  NR->>NR: doctor 环境与锁校验
  NR->>NR: 增量决议 + hydrateDocsDir
  NR->>BR: startLlmBridge(emptyStreakLimit, effortByStage)
  BR-->>NR: url + placeholderKey + stats/setStage/close
  NR->>CL: runEngine(action=generate|update, payload)
  CL->>PY: spawn + 单行请求 JSON
  PY->>BR: /v1/chat/completions（占位 key）
  BR->>BR: toLlmRequest / streamChunkToSse
  BR-->>PY: OpenAI 响应或 SSE
  PY-->>CL: progress / result（JSON-lines）
  CL-->>NR: EngineResult
  NR->>BR: stats() 后 close()
  NR->>GW: gateNativeOutput + proofreadPages 修正死链后重判
  GW-->>NR: report
  NR->>AP: applyNativeOutput(report, extraFiles, deleteFiles, advanceBaseline)
  AP-->>NR: ApplyResult
  NR-->>Host: settle() 严格终态 + 现场证据
```

- **依赖注入边界**：`deps` 可替换 `doctor`、`runEngine`、`gate`、`apply`、`bridge`、`collectChangeSet`、`snapshot`、`captureSite`、`proofreadPages`、`findOrphanPages` 等（以及 `deps.applyDeps`、`deps.updateOptions`、`deps.config`），使测试能用假引擎配合真实质量门/落地器同时覆盖接线与裁决。
- **超时与熔断**：`DEFAULT_ENGINE_TIMEOUT_MS = 180 * 60 * 1000`（按真机实测约 174 分钟留出余量）；`DEFAULT_UPDATE_OPTIONS = { rung: '3' }` 显式声明组件级增量，避免上游默认值漂移；连续空产出熔断阈值 `emptyStreakLimit`（默认 3）由桥与引擎侧共同持有，`historyCompactionKeep`（默认 3）控制历史文件读压缩。
- **环境要求**：`package.json` 声明 `node >= 24.9.0`、`type: module`，FSoft Python 环境由 `tools/fsoft-engine/setup-env.sh` 准备；`lib/engine/python/entry.py` 的入口路径由 `DEFAULT_ENGINE_ENTRY` 给出（详见 [engine_4.md](engine-4.md)）。
