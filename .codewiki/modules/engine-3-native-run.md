---
title: engine_3_native_run 模块：原生引擎完整编译编排（生产通道）
type: module
source_files:
  - lib/engine/native-run.js
tags: []
generated_by: fsoft-native
fsoft_page: CodeWiki_Generation_Engine_Pipeline/engine_3/engine_3_native_run.md
---
# engine_3_native_run 模块：原生引擎完整编译编排（生产通道）

## 简介

`lib/engine/native-run.js` 是 FSoft 原生引擎生产通道的**单次完整编译编排层**，核心导出为 `runNativeJob`。它存在的理由是把一次编译的「终态裁决链」固定成一条不可回退的直线：

```text
env(doctor + engine-lock) → 增量决议(change-set + 受管状态) → 水合或现场续跑 docs → 引擎(full|update) → gate → index/baseline/commit(apply)
```

宿主 `JobService`（见 [Extension_UI,_Command_Controller,_and_Host_Integration.md](extension-ui-command-controller-and-host-integration.md)）已有数千行代码，若把 doctor、锁校验、模型桥、`runEngine`、质量门、落地器全部塞进 tick，会导致「终态到底由谁裁决」再次模糊。0.14.0 修复的正是这类缺陷——引擎报 `done` 就算完成，而产物根本没入库。本模块因此**只负责裁决**：每一步的结论都不能被下一步洗白，且所有外部依赖均可注入，测试可用假 `runEngine` 搭配真实 gate/apply 同时覆盖接线与裁决。

本模块位于 [CodeWiki_Generation_Engine_Pipeline.md](codewiki-generation-engine-pipeline.md) 的 `engine_3` 分组，与同组 [engine_3_native_state.md](engine-3-native-state.md)（跨轮受管状态）、[engine_3_openai_bridge.md](engine-3-openai-bridge.md)（模型通道基础）并列；上游契约与客户端见 [engine_2.md](engine-2.md)，落地器与产物目录见 [engine.md](engine.md)，质量门、工作区快照、TechDocs 等见 [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform.md](workspace-search-quality-and-vendored-fsoft-platform.md)。

## 核心组件与导出

| 名称 | 类型 | 说明 |
| --- | --- | --- |
| `runNativeJob` | `async function` | 主入口。接收编译请求与依赖注入，返回严格归一化的 `EngineResult` 扩展对象 |
| `DEFAULT_ENGINE_ENTRY` | 常量 | `path.join(here, 'python', 'entry.py')`，Python 引擎入口脚本绝对路径 |
| `DEFAULT_UPDATE_OPTIONS` | 冻结常量 | `{ rung: '3' }`，显式声明组件级增量档位，避免依赖引擎内部默认值造成语义漂移 |
| `DEFAULT_ENGINE_TIMEOUT_MS` | 常量 | `180 * 60 * 1000`（3 小时）。真机 `job-mvt1mrvu-6` 实测 articles 66.0min + crosscut 10.0min + review 68.9min + queued 29.2min ≈ 174 分钟，45 分钟预算会在第 3 阶段开头被砍掉 |
| `noop` | 内部函数 | `function noop() {}`，作为 `onProgress` / `onLog` 的默认空实现，避免每次调用判空；测试中替换为 spy 以断言进度帧与日志 |
| `settle` | 内部函数 | 统一出口。所有分支都经过它，调用 `engineResult(base)` 做契约硬校验并补齐现场证据 |
| `RANK` / `weakest` | 内部常量/函数 | `cancelled:0, failed:1, partial:2, done:3`；合成终态取「最弱」一环，绝不允许后续步骤提升 |
| `RESOLUTION` | 冻结常量 | `FULL: 'full'`, `UPDATE: 'update'`，增量决议结论 |
| `applyBlockersOf` | 内部函数 | 把落地器 `blockers` 转成契约 `BLOCKER_KINDS` 允许的形态 |
| `buildBaseStatePayload` | 内部函数 | 组装写入 `state.json` 的基础账本（消费范围、四路变化、未消费账、引擎版本等） |
| `findGraphComponentDrift` | 内部函数 | 对比基线图与本轮图，仅对组件增删/签名/函数体/依赖边变化判定「图漂移」 |

## 硬不变量

与 `contract.js` / `quality-gate.js` / `apply-plan.js` 的不变量叠加，本模块保证：

1. **锁不一致 / 依赖不闭合 → `failed`，不跑引擎**：跑出来的产物不可信，且「先跑再发现环境漂了」会让用户看到一堆无意义的失败文章。
2. **引擎 `done` 不能替代质量门**：门说 `partial`，终态就是 `partial`。
3. **落地器说 `partial` / `failed`，终态不许是 `done`**：产物没入库就是没交付。
4. **`failed` / `cancelled` / `partial` 一律不推进基线**：未完整消化的变化留到下一轮；已写出的合格文章可以保留，但不能据此把整批变化记为已消费。
5. **取消是终态**：取消后不再 gate/apply，也不覆盖已写好的终态；若落地事务已完成则按真实结果收尾。
6. **增量消费成立的条件**：只有「引擎确实做了组件级增量（`update_record.outcome=incremental` 或合法 `no_change`）且 gate/apply 均 done」才推进基线；`full_fallback`、`detector_failure`、门判 `partial` 一律不推进。
7. **契约硬约束**：`engineResult` 拒绝 `done` 携带 `blockers`、拒绝 `partial` 无 `blockers`、拒绝 `failed` 无 `error`；`engineProgress` 拒绝 `ENGINE_STAGES` 之外的阶段名。此类异常属于接线 bug，必须当场抛出而非被吞掉。

## 架构与依赖关系

```mermaid
flowchart TB
  subgraph Host["宿主层"]
    JS["index.js / JobService<br/>调度与进度消费"]
    CFG["cordis.patch.yml / package.json<br/>配置与依赖声明"]
  end

  subgraph Module["engine_3_native_run (native-run.js)"]
    RUN["runNativeJob<br/>编排与终态裁决"]
    SETTLE["settle<br/>统一出口与契约归一"]
    INCREC["增量决议 / 现场续跑 / hydrate<br/>RESOLUTION FULL / UPDATE"]
    DRIFT["findGraphComponentDrift<br/>受管状态漂移检测"]
  end

  subgraph Env["环境与锁 (engine_2)"]
    DOC["manifest.js: doctor / buildLockBody"]
    CLIENT["client.js: runEngine"]
    CONTRACT["contract.js: engineResult / engineProgress / engineError"]
  end

  subgraph State["跨轮状态 (engine_3_native_state)"]
    NSTATE["native-state.js<br/>readState / isUpdateEligible / hydrateDocsDir<br/>hasFrozenLeafPlan / captureDocsDir / buildStatePayload / archiveDocsTree"]
  end

  subgraph Bridge["模型桥 (engine_3_openai_bridge)"]
    BRIDGE["llm-bridge.js: startLlmBridge"]
  end

  subgraph Upstream["引擎与分析 (engine / engine_4)"]
    ENTRY["python/entry.py<br/>FSoft 原生引擎"]
    CHANGE["change-set.js: collectChangeSet"]
    SNAP["workspace-snapshot.js: createWorkspaceSnapshot"]
    PROOF["proofread.js: deadLinkSources / proofreadPages"]
    MAP["mapping.js / output.js<br/>findMissingModuleDocs / staleDocPages / overviewStaleLinks"]
    GATE["quality-gate.js: gateNativeOutput / toContractBlockers"]
    TECH["techdocs.js: captureSite"]
  end

  subgraph Land["落地器 (engine)"]
    APPLY["apply-plan.js: applyNativeOutput<br/>孤儿页判定 / isArticleProductPath"]
  end

  JS -->|"注入 llm/config/signal"| RUN
  CFG -.->|"batchProvider / batchModel<br/>nativeEngineTimeoutMs"| JS
  RUN --> DOC
  RUN --> BRIDGE
  BRIDGE -->|"占位 key 本地 HTTP"| ENTRY
  RUN --> CLIENT
  CLIENT -->|"JSONL 进程协议"| ENTRY
  RUN --> CHANGE
  RUN --> NSTATE
  RUN --> SNAP
  RUN --> MAP
  RUN --> PROOF
  RUN --> GATE
  RUN --> TECH
  RUN --> DRIFT
  RUN --> APPLY
  RUN --> SETTLE
  SETTLE --> CONTRACT
  SETTLE -->|"EngineResult + gate/apply/incremental"| JS
```

### 依赖注入表（`deps`）

真实实现默认取自各模块；测试可逐项替换：

| `deps` 键 | 默认真实实现 | 作用 |
| --- | --- | --- |
| `doctor` | `manifest.js::doctor` | 环境指纹与锁比对 |
| `probe` | `null`（自动调用 `runEngine` 的 `action:'doctor'`） | 覆盖引擎探测结果 |
| `runEngine` | `client.js::runEngine` | 启动受管 Python 子进程并解析协议 |
| `engineFor` | `null`（用 `cfg.engine`） | 按 `requestId`/`bridge` 动态构造引擎启动配置 |
| `bridge` | `llm-bridge.js::startLlmBridge` | 建立本地 OpenAI 兼容桥 |
| `llm` | `null` | 宿主 `llm.stream` 服务，传给桥 |
| `gate` | `quality-gate.js::gateNativeOutput` | 质量门；同时通过 `toContractBlockers` 转换结果 |
| `apply` | `apply-plan.js::applyNativeOutput` | 写盘 → `cw index` → 基线 → 自动提交 |
| `collectChangeSet` | `change-set.js::collectChangeSet` | 四路变化集采集 |
| `snapshot` | `workspace-snapshot.js::createWorkspaceSnapshot` | 工作区快照；传 `false` 跳过 |
| `captureSite` | `techdocs.js::captureSite` | TechDocs 站点读回 |
| `proofreadPages` | `proofread.js::proofreadPages` | 死链源页语义校对 |
| `chat` | `null` | 校对用模型函数；缺省时校对不烧预算 |
| `findOrphanPages` / `findStaleModulePages` / `findSupersededLegacyPages` / `findDeprecatedConceptPages` | `apply-plan.js` 同名函数 | 四类存量页判据 |
| `config` | `{}` | `engineRoot`、`upstreamCommit`、`batchProvider`、`batchModel`、`batchReasoningEffort`、`fallbackProvider`、`fallbackModel`、`fallbackReasoningEffort`、`effortByStage`、`engine` |
| `stateDir` | `native-state.js::NATIVE_STATE_DIR` | 受管状态目录，默认 `.codewiki/_native-state` |
| `updateOptions` | `{}` | 增量参数，与 `DEFAULT_UPDATE_OPTIONS` 合并传给 FSoft `_update_options()` |
| `applyDeps` | `{}` | 透传给落地器 |

## 主流程与裁决链

```mermaid
flowchart TD
  A["runNativeJob 入口<br/>解析 repoRoot / requestId"] --> B{"signal.aborted?"}
  B -->|是| C["settle: cancelled<br/>提交前已取消"]
  B -->|否| D["阶段 env 3%<br/>doctorImpl(probe)"]

  D --> E{"lockStatus<br/>probe-failed / probeError?"}
  E -->|是| F["settle: failed<br/>engine-missing 不跑引擎"]
  E -->|否| G{"drift 且非<br/>upstreamOnlyDrift?"}
  G -->|是| H["settle: failed<br/>engine-deps 版本漂移"]
  G -->|否| I{"unhealthy?"}
  I -->|是| J["settle: failed<br/>engine-deps pip check 未通过"]
  I -->|否| K["增量决议<br/>change-set + native-state"]

  K --> L{"resolution?"}
  L -->|UPDATE| M{"resume 且检测到<br/>Python 冻结增量计划?"}
  M -->|是| M1["effectiveResume<br/>保留产物现场直接续跑"]
  M -->|否| M2["hydrateDocsDir overwrite:true<br/>清陈页 / 检缺页 / 检 overview 陈链"]
  L -->|FULL| N["记录 fallbackReason / rungLegacyFull"]
  M1 --> O["进度 graph 10%<br/>组装 inc 现场证据"]
  M2 --> O
  N --> O

  O --> P["工作区快照 createWorkspaceSnapshot<br/>得出 consumedCommit"]
  P --> Q["startLlmBridge<br/>占位 key 仅进程环境"]
  Q -->|失败| R["settle: failed<br/>engine-model 通道无法建立"]
  Q --> S["runEngineImpl<br/>action = update / generate"]
  S -->|cancelled / failed / 抛错| T["settle 对应终态<br/>finally 关闭桥"]
  S --> U["2.9 原始树留档 archiveDocsTree<br/>2.6 deadLinkSources → proofreadPages → 重判门"]
  U --> V["阶段 validate 92%<br/>gate 结果 report"]
  V --> W{"signal.aborted?"}
  W -->|是| X["settle: cancelled<br/>质量门后未落盘"]
  W -->|否| Y["3.5 受管状态采集<br/>persistState / idleRound / noChangeDrift"]
  Y --> Z["3.6 锁进写集 / 3.8 TechDocs / 3.7 四类孤儿页"]
  Z --> AA["阶段 index 95%<br/>applyNativeOutput 事务落地"]
  AA --> AB["5 严格合成终态<br/>weakest(engine, gate, apply)"]
  AB --> AC["settle 统一出口"]
```

### 各阶段明细

| 阶段 | 进度帧 | 关键动作 | 失败/取消语义 |
| --- | --- | --- | --- |
| 1 环境与锁 | `env` 3% → 8% | `doctorImpl({ probe })` 比对指纹；`probe` 通过 `runEngine(action:'doctor', timeoutMs ≤ 120000)` 探测版本与 `pip check` | `probe-failed`/`probeError` → `engine-missing`；指纹漂移 → `engine-deps`；`unhealthy` → `engine-deps`，均不跑引擎 |
| 1.5 增量决议 | `graph` 10% | 四路变化集 + `unconsumed` 合并 + `isUpdateEligible` + 现场续跑判定 + 水合后完整性检查 | 任一前提不成立则显式 `full` 并记 `fallbackReason`；`module_tree.json` JSON 损坏直接 `failed(stage:'graph')` |
| 1.9 工作区快照 | — | `createWorkspaceSnapshot` 用独立 `GIT_INDEX_FILE` 合成不挂 ref 的临时 commit | 快照失败只记 note，退回 HEAD 记账，不升级为编译失败 |
| 2 模型桥与引擎 | `graph` 12% 透传引擎帧 | `startLlmBridge` + `runEngineImpl`；`onProgress` 同步 `bridge.setStage(p.stage)` | 建桥失败 → `engine-model`；进程异常 → `engine-crashed`；取消 → `cancelled`；`finally` 先取 `bridge.stats()` 再 `close()` |
| 2.9 原始树留档 | — | `archiveDocsTree` 复制到仓库外 `rawTreeRoot` | 证据非产物，失败只记 note |
| 2.6 校对与门 | `proofread` 88% / `validate` 92% | 先跑门取 `deadLinkSources`，仅对死链源页校对，改写后重判门 | 校对异常只记 note；门异常 → `failed(stage:'validate')` |
| 3.5–3.8 写集组装 | — | 采集受管状态、首次落锁、TechDocs 读回、四类存量页清理 | 状态采集失败 → `persistState=false`、`stateIncomplete=true`，终态降 `partial` |
| 4 落地器 | `index` 95% → `baseline`/`commit` 99% | `applyNativeOutput` 同事务写盘、裁剪、删孤儿页、`cw index`、基线、提交 | 异常 → `failed(stage:'index')`；落地器自身失败自行回滚 |
| 5 终态合成 | — | `weakest` 取最弱环节 + blocker 汇总 + `settle` | `done` 不许带 blockers；`partial` 必须带 blockers |

## 环境与锁校验

`doctor` 的 `probe` 是一个真实引擎动作（`action:'doctor'`），返回 `{ version, pythonVersion, pipCheck }`，探测失败时把 `probeError` 单独保留，避免 manifest 只看到一个空指纹而把「引擎没装」误判为「版本不明」。

| `lockStatus` | 处理 |
| --- | --- |
| `probe-failed` 或 `probeError` | `failed(engine-missing)`，如实失败而不降级到旧 Node 通道 |
| `drift` 且仅有 `upstreamCommit` 字段 | **放行**：声明随插件升级必然变化，不代表运行现场变了；本轮重写锁 |
| `drift` 含其他字段 | `failed(engine-deps)`，列出 `field: locked → current`，提示删除 `.codewiki/engine-lock.json` 后重跑 |
| `unhealthy` | `failed(engine-deps)`，`pip check` 未通过不自动绕过、不装包 |
| `absent` | 放行并记 note；**不在 doctor 阶段写盘**（避免 `.codewiki/` 早于 `cw init` 存在，被落地器判成 `wiki-missing` 半截库），改由 3.6 段进写集同事务提交 |

环境准备依赖仓库外的独立 venv，见 `tools/fsoft-engine/setup-env.sh`（`--no-deps` 安装冻结快照 + editable 安装引擎本体 + `pip check` + 预下载 tree-sitter grammar + import 冒烟）。相关配置见 `cordis.patch.yml` 的 `nativeEnginePython`、`nativeEngineTimeoutMs`、`moduleConcurrency` 等项，包信息见 `package.json`。

## 增量决议机制

「这一轮是全量还是增量」由证据决定，而不是由调用方的 `scope` / `kind` 字面量决定。决议回答三个问题：

1. **变化是什么**：四路 `committed / staged / unstaged / untracked` 加上一轮 `state.json` 的 `unconsumed` 携带；`mergeUnconsumed` 会丢弃已不存在且从未提交的旧账。`change-set` 为空**不是**跳过引擎的理由——FSoft 用**图 diff** 判断变没变。
2. **能不能增量**：依次检查 `rung=0`（用户显式放弃组件级增量，记 `rungLegacyFull`，不挂降级 blocker）、`changeSet.ok`、已提交基线 `baseCommit`、独立 `docsDir`（增量必须水合到隔离目录，否则污染用户库）、`isUpdateEligible`（受管文件齐全、`forceFullReason` 凭据、引擎版本一致、基线可比）。在此基础上，若 `resume=true` 且 `native-state.js::hasFrozenLeafPlan` 检测到 `docsDir` 里已有 Python 冻结的增量计划，则 `effectiveResume=true`：不水合、不清页、跳过陈页/缺页/overview 陈链预检，把 `resume` 下发给 Python 侧以跳过已完成叶子并复用冻结计划；否则按普通增量标准水合。读取冻结计划失败时记 note 并回退标准基线水合。
3. **消费成立吗**：只有引擎 `updateOutcome` 为 `incremental`/`no_change` 且 gate/apply 全 `done`，才由 `advanceBaselineOk` 放行基线推进。

```mermaid
flowchart TD
  A["wantsIncremental?<br/>scope=stale/auto 或 kind=stale/auto"] -->|否| B["resolve = FULL<br/>explicitFull 或非法 scope"]
  A -->|是| C{"updateOptions.rung == '0'?"}
  C -->|是| D["rungLegacyFull = true<br/>resolve = FULL（非降级）"]
  C -->|否| E{"changeSet.ok && baseCommit && docsDir?"}
  E -->|否| F["fallbackReason<br/>resolve = FULL"]
  E -->|是| G{"isUpdateEligible?"}
  G -->|否| F
  G -->|是| H{"resume 且<br/>hasFrozenLeafPlan?"}
  H -->|是| H1["resolve = UPDATE<br/>effectiveResume 保留现场<br/>跳过水合与预检"]
  H -->|否| H2["resolve = UPDATE<br/>hydrateDocsDir overwrite:true"]
  H2 --> I{"水合非空?"}
  I -->|否| F
  I -->|是| J["staleDocPages 清陈页<br/>findMissingModuleDocs + overviewStaleLinks"]
  J --> K{"有缺页或陈链?"}
  K -->|否| L["保留 UPDATE<br/>清除旧 missingRepair 凭据"]
  K -->|是| M{"与上一轮 missingRepair<br/>同一基线同一批缺口且无新变化?"}
  M -->|是| N["收敛：不再重复全量<br/>attempts+1，终态仍如实 partial"]
  M -->|否| O["resolve = FULL<br/>删陈链 / 记录 missingRepair 凭据"]
```

水合后的**产物完整性检查**是防永久 `partial` 的关键：模块树里有从未写过页面的模块，或 `overview.md` 仍指向已消失页面（上游 `reusable_overview()` 只判空页，不判链接正确性）时，即使源码 `no_change` 也转全量修复；同一棵基线上同一批缺口若上一轮全量修复失败则收敛，不再每轮浪费几十分钟。`module_tree.json` 为合法 JSON 但解析失败（`SyntaxError`）必须立刻 `failed(stage:'graph')`；`ENOENT` 与目录读取异常则只记 note「检查未执行」。现场续跑（`effectiveResume`）不跑这套预检——已完成删页会让基线旧树暂时报 missing、已完成新建页会被 `staleDocPages` 误删，改由上游 `repair_tree`、Step 4 fallback 检查与 Step 6.1 按 `new_tree` 处理。

## 工作区快照与记账对齐

FSoft 只从 `<old_commit>..<new_commit>` 取 diff，而引擎实际读的是工作区文件。若仅用 HEAD 记账，就会出现「文章反映了工作区、账却指向 HEAD」，下一轮把未提交改动当成已消化。因此引擎启动前，若 `staged/unstaged/untracked` 非空，调用 `createWorkspaceSnapshot` 在独立 index 上造一个**不挂任何 ref** 的临时 commit，把 `consumedCommit = snapshot.sha` 作为 `payload.commitId` 下发，使内容与账本对齐。

- `baseCommit`（增量起点，来自 `readCommittedBaseline` 的 HEAD `_meta.yaml`）与 `consumedCommit`（本轮产物对应的内容状态）分成两个变量，绝不混用。
- 未提交部分仍由 `state.json` 的 `unconsumed` 携带，直到出现在 `git diff base..HEAD` 里才移出。
- 快照失败只记 note 并退回 HEAD，不把「git 太旧/对象只读」升级成编译失败。
- 质量门仅在快照成立时收到 `consumedInputCommit: snapshot.sha`，否则按 HEAD 判 `commit-mismatch`，不用不存在的对齐掩盖不一致。
- 质量门同时收到 `inputCommit: changeSet.headCommit`（编译开始时的输入 HEAD，放行期间因 wiki 产物提交而前进的 HEAD）与 `allowLateChanges: true`：编译 40–50 分钟里主会话新产生的提交/未提交改动记为 `lateChanges` 留给下一轮消化，不判 `partial` 卡死基线，以免下一轮从老基线重算几十篇；这些明细在基线推进时写入 `notes`。

## 模型桥与引擎调用

`startLlmBridge` 启动本地 HTTP 服务，每次生成随机占位 key，只在进程环境传递、不落盘、不进日志，日志仅记方法、路径、状态码与 chunk 类型计数。`onProgress` 把契约阶段同步给 `bridge.setStage(p.stage)`，供按阶段选择 `effortByStage`。

`runEngineImpl` 按决议选择 `action`：

- `UPDATE` → `action: 'update'`，读水合进 `docsDir` 的旧图/旧树做图 diff；现场续跑时下发 `resume: effectiveResume` 与 `extra.resume: effectiveResume`；
- `FULL` → `action: 'generate'`，从零建图。

两者不可互换：空 `docsDir` 上跑 `update` 会走 `missing_page` 全量重建，带旧状态的 `docsDir` 上跑 `generate` 会覆盖旧图却按全量记账。

下发的关键 `payload`：

| 字段 | 来源 | 说明 |
| --- | --- | --- |
| `repoPath` / `docsDir` | `repoRoot` / `docsDir` | 引擎工作目录与产物目录 |
| `language` | `language` | 非空才下发，否则引擎按英文写 |
| `fallbackProvider` / `fallbackModel` / `fallbackReasoningEffort` | `cfg` 同名项（去空白，非空才下发） | 降级模型通道配置 |
| `requestLimit` | `requestLimit`（>0 才下发） | 单模块写作 LLM 请求上限，默认引擎为 100 |
| `emptyStreakLimit` | `emptyStreakLimit`（默认 3） | 桥与引擎两侧取同一个值，避免「引擎认为健康、桥已全部拒绝」的窗口 |
| `leafNoProgressLimit` | `leafNoProgressLimit`（默认 6，0 关闭） | 叶子级无净进展熔断阈值：引擎在 `str_replace_editor` 出口检测同叶编辑振荡（A→B→A→B、反复 `undo_edit` 或删了重建），达阈值即停该叶并记 `partial`（不写断点，下轮只重试它），不再烧到 `request_limit` |
| `resume` | `effectiveResume` | 仅 `UPDATE` 时下发，与 `updateOptions.extra.resume` 一致，供 Python 侧按冻结计划续跑 |
| `updateOptions` | `DEFAULT_UPDATE_OPTIONS` + `deps.updateOptions` | 仅 `UPDATE` 时下发；`extra` 带 `resume` |
| `commitId` | `consumedCommit` | 写入 `metadata.json:generation_info.commit_id`，即下一轮 updater 的 `old_commit` |
| `techdocsDir` | `techdocsDir` | 上游直接写盘的站点目录，必须在仓库外 |

超时默认 180 分钟由 `client.js` 的进程树终止兜底；`finally` 中**先取 `bridge.stats()` 再 `close()`**（先关桥会让正在读流的引擎拿到 502），`catch` 块内求值 `settle` 之前也先取一次 `bridge.stats()`，避免引擎崩溃时已烧掉的 token 记成 0。`emptyResponses` 与 `tripped` 只进 `notes` 作为独立可观测证据，不参与裁决——上游 200 但无正文无工具调用会被引擎记成「这一页无需改动」，是假 `done` 的来源之一。`usage` 取引擎自报与 `bridge.stats()` 各字段的较大值（`inputTokens`/`outputTokens`/`requests`/`cachedTokens`），两者全为 0 时不填。

## 校对、质量门与状态事务

### 语义校对

先跑一次纯读的 `gateImpl` 拿到 `deadLinkSources(report.defects ?? report.problems)`，仅对有失效跨页链接的源页调用 `proofreadPages`（`chat` 缺省时跳过）。校对修正文而非放宽判据：若 `proof.changed` 非空，重新 `runGate()`；改不掉就照旧判 `partial`。

### 受管状态与跨轮凭据

采集点在「gate 之后、apply 之前」，此时引擎已写完 `outDocsDir` 而落地器尚未动仓库。采集结果作为 `extraFiles` 与文章共享同一份 pre-image、同一次回滚、同一个提交。

| 条件 | 受管状态行为 |
| --- | --- |
| `idleRound`（`UPDATE` + `no_change` + 无有效变化 + 无 `unconsumed`） | 沿用上一轮状态，不重写图/树/metadata/state.json，也不落锁、不推基线、不提交 |
| `noChangeDrift`（`findGraphComponentDrift` 检出组件级漂移） | 只持久化 `forceFullReason` 凭据到 `state.json`，下轮 `isUpdateEligible` 强制全量；不碰被污染的 `_native-state/docs` |
| `engineOutcome==='done' && report.canAdvanceBaseline===true` | `captureDocsDir` 采集，构造 `buildStatePayload` + `stateFileItem`；内容指纹与旧 `state.json` 相同时保留旧文本 |
| `stateCapture.missing` 非空或采集异常 | `stateIncomplete=true`，`persistState=false`，不裁剪旧状态、不推基线、门结果降为 `partial` |
| 其余（partial / failed / cancelled） | 保留基线受管状态逐字节不变，仅交付已写文章 |

`findGraphComponentDrift` 的判据与上游 `graph_diff.py` 对齐：`body_hash = sha1(normalize_body(doc + '\n' + source_code))`，`normalize_body` 把 `\s+` 压成单个空格；指纹包含 `name`、`parameters`、`base_classes`、`bodyHash` 和排序后的 `depends_on` 集合。纯顶层 import/注释/格式改动不改变组件指纹，因此不误判为图污染。

### 与文章同事务的其他写集项

- **引擎锁（3.6）**：`lockStatus === 'absent' || upstreamOnlyDrift` 且非 `idleRound` 时，用 `buildLockBody(doc.current)` 生成 `.codewiki/engine-lock.json` 加入 `extraFiles`，避免遗留未跟踪脏文件。
- **TechDocs 站点（3.8）**：`techdocsDir && !idleRound` 时用 `captureSite` 读回成 `TECHDOCS_DIR`（`.codewiki/_techdocs/`）写集项；失败只记 note。
- **存量页清理（3.7）**：`findOrphanPages`（`source_files` 全部失效）、`findStaleModulePages`（聚类重构残留）、`findSupersededLegacyPages`（源码已被当前树接手）、`findDeprecatedConceptPages`（废弃 `concepts/` 目录）。本轮产物页（`report.articles` / `report.rendered` / `report.entry`）一律进 `keepPages` 豁免；清理走 `deleteFiles` 进落地器事务，可回滚、可审计。`module_tree.json` 的 `ENOENT` 跳过残留页判定，JSON 损坏必须抛出。
- **裁剪根 `pruneRoots`**：仅 `persistState` 为真时含 `<stateDir>/docs`，`siteCapture.captured` 非空时含 `TECHDOCS_DIR`；partial/idle/漂移轮不裁剪，避免把基线状态删空。
- **入口 `entryMode = 'keep'`**：保护人工维护的 `CodeWiki.md` 不被覆盖。

```mermaid
sequenceDiagram
  participant C as 调用方 JobService
  participant N as runNativeJob
  participant B as startLlmBridge
  participant E as client.runEngine / entry.py
  participant G as quality-gate
  participant S as native-state
  participant A as applyNativeOutput

  C->>N: runNativeJob(repoRoot, scope, deps, onProgress)
  N->>N: doctor + engine-lock 校验
  N->>S: readState / mergeUnconsumed / isUpdateEligible
  N->>S: hasFrozenLeafPlan 或 hydrateDocsDir(overwrite:true)
  N->>N: createWorkspaceSnapshot → consumedCommit
  N->>B: startLlmBridge(llm, provider, model, emptyStreakLimit)
  B-->>N: {url, placeholderKey, stats, setStage, close}
  N->>E: runEngine(action=update|generate, payload, engine, signal)
  E-->>N: onProgress 帧 → bridge.setStage(stage)
  E-->>N: EngineResult（含 updateOutcome / artifacts）
  N->>B: stats() 然后 close()
  N->>N: archiveDocsTree(原始树留档)
  N->>G: gateNativeOutput(docsDir, consumedInputCommit, inputCommit, allowLateChanges=true)
  G-->>N: report（outcome / defects / rendered / canAdvanceBaseline / baseline.lateChanges）
  opt 有 dead-link 源页且提供 chat
    N->>N: proofreadPages → 改写死链 → 重判门
  end
  N->>S: captureDocsDir / buildStatePayload / stateFileItem
  N->>N: 组装 lock / TechDocs / deleteFiles / pruneRoots
  N->>A: applyNativeOutput(report, advanceBaseline, extraFiles, deleteFiles)
  A-->>N: {outcome, applied, rolledBack, written, deleted, baseline, commit}
  N->>N: weakest(engine, gate, apply) + blockers → engineResult
  N-->>C: EngineResult + baselineEligible / baselineAdvanced / gate / apply / incremental / notes
```

## 终态合成与结果结构

```mermaid
flowchart TD
  A["engineOutcome / gateOutcome / applyOutcome"] --> B["finalOutcome = weakest(weakest(engine, gate), apply)"]
  B --> C{"stateIncomplete 且 gate=done?"}
  C -->|是| D["gateOutcome = partial"]
  C -->|否| E["汇总 blockers"]
  D --> E
  E --> F["result.blockers + toContractBlockers(report)<br/>+ applyBlockersOf(applyRes)"]
  F --> G["stateIncomplete → quality-gate blocker"]
  G --> H["noChangeDrift → incremental-fallback blocker"]
  H --> I["degradedToFull 或 engineRolledBack<br/>且 finalOutcome != done → incremental-fallback blocker"]
  I --> J{"finalOutcome=done 且 blockers 非空?"}
  J -->|是| K["降级为 partial（宁可降级也不掩盖）"]
  J -->|否| L{"finalOutcome=partial 且 blockers 为空?"}
  K --> M["settle"]
  L -->|是| N["补 quality-gate 兜底 blocker"]
  L -->|否| M
  N --> M
  M --> O["engineResult 硬校验<br/>done 无 blockers / partial 有 blockers / failed 有 error"]
```

`settle` 在 `engineResult(base)` 之上附加三类现场证据，供上层面板、测试与排障共用：

| 字段 | 来源与语义 |
| --- | --- |
| `outcome` / `stage` / `blockers` / `error` / `usage` / `engine` | 契约字段，经 `engineResult` 归一化；`usage` 为 `resolveUsage` 合并引擎自报与 `bridge.stats()` 后的值 |
| `rateLimited` / `rateLimitFailures` / `rateLimitRetryAfterMs` / `rateLimitMessage` / `rateLimitChannelRejection` | 429 限流证据：`rateLimited` 默认取 `bridgeStats.rateLimitFailures > 0`（撞过 429 即不再退避等待，直接判本轮失败）；其余记录失败次数、末次 `retryAfterMs`（无则 `null`）、消息与是否通道拒绝 |
| `writtenCount` | **只认落地器实际写入的正式文章数**（`applyRes.written.filter(isArticleProductPath)`），不含 `_native-state` 底稿/图/json/入口；绝不用引擎自报值回填 |
| `failedCount` / `keptCount` / `removedCount` / `unmappedCount` | 直接取引擎自报值（`entry.py:_counts_of` 由 `update_record` 算出），不重新推导，避免与落地器删除数混淆 |
| `updateOutcome` | 引擎自报增量结局；缺失时取 `inc.updateOutcome` |
| `baselineEligible` | 本轮裁决许可（`advanceBaselineOk`），非事实 |
| `baselineAdvanced` / `canAdvanceBaseline` / `baselineCommit` | 落地器事实（`applyRes.baseline.advanced === true`），兼容旧字段名；`baselineCommit` 为推进成功时的已提交起点 `changeSet.headCommit`，否则为 `null` |
| `artifacts` | `docsDir`、`rawTreeDir`（引擎自报）、`updateRecord`、`rawTree`/`rawTreeFiles`（消费前整树留档）、`techdocsDir`/`techdocsFiles` |
| `incremental` (`inc`) | `resolution`、`requestedScope`、`explicitFull`、`baseCommit`、`headCommit`、`changeSetState`、`changes`/`changeCount`、`unconsumed`/`consumedNow`/`dropped`、`hydrated`/`retained`、`stateMissing`/`stateCaptured`/`statePersisted`、`fallbackReason`、`updateOutcome`、`workspaceSnapshot`、`consumedCommit`、`stateDir` |
| `gate` | `outcome`、`writable`、`canAdvanceBaseline`、`baselineEligible`、`stateCaptured`/`stateMissing`、`counts`、`articles` 逐篇明细 |
| `apply` | `outcome`、`applied`、`rolledBack`、`written`、`deleted`、`pruned`、`index`、`baseline`、`commit` |
| `engineLock` | `status`、`diffs` |
| `notes` | 全过程可观测事实：快照、留档、缺页修复收敛、空产出统计、熔断、未提交改动清单、落锁结果等 |

**基线推进的提交对齐**：真实提交只写分支上的已提交起点 HEAD（工作区快照不挂 ref，写进 `_meta.yaml` 会在 gc 后消失）。因此 `advanceBaselineOk && snapshot?.ok && baselineTargetCommit` 时，把落盘 `metadata.json` 的 `generation_info.commit_id` 同步改为 `changeSet.headCommit`，使上游 updater 从水合的 `metadata.json` 读到的 `old_commit` 与基线一致；同时把 `report.baseline.lateChanges` 明细写入 `notes`。

**取消的特殊处理**：`signal.aborted` 且 `applyRes?.applied !== true` 时报 `cancelled(stage:'index')`；若落地事务已完成，则按真实结果收尾并仅在 `notes` 记「取消来晚了」，绝不把已提交、已推进基线的那一轮改写成未落地。

## 配置与运行条件

- 运行环境要求 Node `>=24.9.0`、本地 Python 3.10+ 与依赖闭合的 FSoft venv（`package.json`、`cordis.patch.yml`）。
- `cordis.patch.yml` 中与本模块直接相关的设置：`batchProvider`、`batchModel`、`batchReasoningEffort`、`fallbackProvider`、`fallbackModel`、`fallbackReasoningEffort`、`moduleConcurrency`、`articleLanguage`、`nativeEnginePython`、`nativeEngineEntry`（默认 `lib/engine/python/entry.py`）、`nativeEngineTimeoutMs`（默认 180 分钟）、`techdocs`、`autoCommit`。
- 进度阶段名必须属于 `contract.js::ENGINE_STAGES`：`env`、`graph`、`cluster`、`articles`、`proofread`、`validate`、`index`、`baseline`、`commit`。`onProgress` 抛出的契约错误不能被吞掉（0.17.32 的 `'proofread'` 漏登记导致面板校对格永不点亮的根因）。

## 与其他模块的边界

| 模块页面 | 边界 |
| --- | --- |
| [engine_3_native_state.md](engine-3-native-state.md) | 跨轮受管状态的持久化、水合、完整性判据与 `state.json` 账本；本模块负责在何时采集、何时持久化 |
| [engine_3_openai_bridge.md](engine-3-openai-bridge.md) | 模型桥的基础实现；本模块负责建桥、同步阶段、透传熔断阈值并读取统计 |
| [engine_2.md](engine-2.md) | `contract.js` 契约校验、`client.js` 进程协议、`manifest.js` 环境与锁、`llm-bridge.js`、`mapping.js` |
| [engine.md](engine.md) | `apply-plan.js` 写集/回滚/落地、`quality-gate.js` 门与基线评估、`change-set.js`、`article-repair.js` |
| [engine_4.md](engine-4.md) | `proofread.js`、`output.js`、Python 引擎入口与通道熔断 |
| [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform.md](workspace-search-quality-and-vendored-fsoft-platform.md) | 质量门、工作区快照、TechDocs、搜索与 vendored 平台工具 |
| [Extension_UI,_Command_Controller,_and_Host_Integration.md](extension-ui-command-controller-and-host-integration.md) | `index.js` JobService 调度、面板进度消费与工具注册 |
