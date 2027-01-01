---
title: 原生编译任务编排与裁决链（native-run.js）
type: module
source_files:
  - lib/engine/native-run.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Engine_Execution,_Native_Runtime,_and_Validation/Engine_JavaScript_Runtime_Planning_and_Quality_Pipeline/LLM_and_Native_Runtime_Bridges/Native_Runtime_Process_and_Output_Support/Native_Runtime_Process_and_Output_Support_native_job_orchestration.md
---
# 原生编译任务编排与裁决链（native-run.js）

本模块是原生引擎通道的**一次完整编译编排器**，由 `lib\engine\native-run.js` 的 `runNativeJob()` 实现。它本身不实现 Python 引擎、不实现质量门、也不实现 wiki 落地，而是把「环境校验 → 增量决议 → 模型桥与引擎执行 → 质量门 → 受管状态采集 → 落地器」串成一条**裁决链**，并保证任何一步的结论都不能被后续步骤洗白：终态由链条上最弱的一环决定。

之所以单独抽出这一层，是因为宿主 `index.js` 的 `JobService` 已超过 4800 行；若继续把 doctor、锁校验、模型桥、`runEngine`、gate、apply 全部塞进 tick，就会出现「终态到底由谁裁决」含糊不清的缺陷（0.14.0 修掉的正是「引擎说 done 就 done、产物没入库也报完成」）。本模块同时承载阶段 4（生产通道裁决链）与阶段 5（统一增量决议）。

> 同层协作页面：输出校验与进程树、[父模块：原生运行时进程与输出支持](native-runtime-process-and-output-support.md)、[LLM 桥集成](llm-bridge-integration.md)。

## 1. 核心不变量

所有不变量与 [结果契约](quality-gate-proofreading-and-result-contract.md)、[落地器](plan-application-and-wiki-documentation-maintenance.md) 的不变量叠加生效，是本模块一切分支设计的依据：

| 编号 | 不变量 | 实现位置 |
| --- | --- | --- |
| I1 | 锁不一致 / 依赖不闭合 → 直接 `failed`，**不跑引擎** | `doctor` 后 `probe-failed` / `drift` / `unhealthy` 早退 |
| I2 | 引擎 `done` **不能**替代质量门；gate 说 `partial`，终态就是 `partial` | `weakest(engineOutcome, gateOutcome, applyOutcome)` |
| I3 | 落地器说 `partial` / `failed`，终态不许是 `done`；产物没入库就是没交付 | `applyOutcome` 参与 `weakest`，且 `done` 不许带 blockers |
| I4 | `failed` / `cancelled` / `partial` 一律不推进基线；未完整消化的变化留到下一轮 | `advanceBaselineOk`、`persistState`、不裁剪 `_native-state` |
| I5 | 取消是终态：取消后不再 gate/apply，也不覆盖已写好的终态 | 预检、gate 后、落盘后三处取消检查 |
| I6 | 终态强弱只可减弱不可提升；`done` 无 blockers、`partial` 必有 blockers、`failed` 必有 error | `RANK` / `weakest` / `engineResult()` |
| I7 | 全量还是增量由**证据**决定，不由调用方 `kind` 字面量决定 | 1.5 段增量决议与 `inc` 现场证据 |
| I8 | 未提交改写的账由 `state.json` 的 `unconsumed` 携带，直到它进入 `git diff base..HEAD` | `mergeUnconsumed()`、快照 `consumedCommit` |

常量导出：

- `DEFAULT_ENGINE_ENTRY`：`lib/engine/python/entry.py` 的绝对路径。
- `DEFAULT_UPDATE_OPTIONS = { rung: '3' }`：显式要求 FSoft 组件级增量（图 diff 决定重写哪些模块），避免依赖上游内部默认值造成增量语义静默漂移。
- `DEFAULT_ENGINE_TIMEOUT_MS = 180 * 60 * 1000`：3 小时。实测 `job-mvt1mrvu-6` 分阶段耗时约 174 分钟（articles 66.0 + crosscut 10.0 + review 68.9 + queued 29.2），早期 45 分钟预算会在第 3 阶段开头就砍掉编译；超时后由 `client.js` 的 `writtenCount > 0` 抢救路径按 `partial` 交付。
- `noop`：内部空函数，兼作 `onProgress` / `onLog` 默认回调。

## 2. 架构与依赖关系

```mermaid
flowchart TB
  subgraph Host["宿主层"]
    JS["index.js / JobService"]
    CFG["deps.config（batchProvider/batchModel/engine 等）"]
  end

  subgraph Orchestrator["本模块：runNativeJob（lib/engine/native-run.js）"]
    DEC["裁决链：settle() + weakest()"]
    RES["增量决议与 inc 现场证据"]
    PATCH["写集装配：extraFiles / deleteFiles / pruneRoots"]
  end

  subgraph Env["环境与输入证据"]
    MAN["manifest.js: doctor / buildLockBody"]
    CLI["client.js: runEngine"]
    CS["change-set.js: collectChangeSet"]
    NS["native-state.js: readState / hydrateDocsDir / captureDocsDir ..."]
    SNAP["workspace-snapshot.js: createWorkspaceSnapshot"]
  end

  subgraph Engine["执行通道"]
    BR["llm-bridge.js: startLlmBridge"]
    PY["Python_Engine_Runtime（entry.py / FSoft）"]
  end

  subgraph Verify["裁决与落地"]
    GATE["quality-gate.js: gateNativeOutput / toContractBlockers"]
    PR["proofread.js: deadLinkSources / proofreadPages"]
    MAP["mapping.js: findMissingModuleDocs / staleDocPages"]
    OUT["output.js: overviewStaleLinks"]
    APPLY["apply-plan.js: applyNativeOutput + 孤儿页判定"]
    TD["techdocs.js: captureSite"]
  end

  JS --> Orchestrator
  CFG --> Orchestrator
  DEC --> MAN
  DEC --> CLI
  CLI --> PY
  DEC --> BR
  BR --> PY
  RES --> CS
  RES --> NS
  RES --> SNAP
  DEC --> GATE
  DEC --> PR
  RES --> MAP
  RES --> OUT
  PATCH --> NS
  PATCH --> TD
  DEC --> APPLY
  PATCH --> APPLY
  MAN --> PATCH
  CLI --> DEC
  GATE --> DEC
  APPLY --> DEC
```

### 依赖注入契约

`runNativeJob({ repoRoot, ..., deps, onProgress, onLog })` 的全部外部能力都可注入，生产路径直接使用真实实现，测试可换入假 `runEngine` 搭配真实 `gate` / `apply`，从而同时覆盖接线与裁决：

| `deps` 键 | 默认实现 | 说明 |
| --- | --- | --- |
| `doctor` | `manifest.js::doctor` | 环境与锁探测 |
| `runEngine` | `client.js::runEngine` | 子进程协议执行 |
| `gate` | `quality-gate.js::gateNativeOutput` | 产物质量门 |
| `apply` | `apply-plan.js::applyNativeOutput` | 写盘 / 索引 / 基线 / 提交 |
| `bridge` | `llm-bridge.js::startLlmBridge` | 本地模型通道 |
| `collectChangeSet` | `change-set.js::collectChangeSet` | 四路变化集 |
| `snapshot` | `workspace-snapshot.js::createWorkspaceSnapshot`；`false` 可关闭 | 工作区快照 |
| `proofreadPages` | `proofread.js::proofreadPages` | 死链语义校对 |
| `captureSite` | `techdocs.js::captureSite` | TechDocs 站点读回 |
| `findOrphanPages` / `findStaleModulePages` / `findSupersededLegacyPages` / `findDeprecatedConceptPages` | `apply-plan.js` 同名函数 | 存量页清理判据 |
| `probe` / `engineFor` / `chat` / `config` / `stateDir` / `rawTreeRoot` / `updateOptions` / `applyDeps` / `proofreadMaxPages` | `null` 或内置默认 | 探测、引擎配置、状态目录、测试注入 |

### 关键入参

| 参数 | 默认值 | 语义 |
| --- | --- | --- |
| `repoRoot` | 必填（绝对或相对路径，内部 `path.resolve`） | 仓库根；缺失直接抛 `runNativeJob: 需要 repoRoot` |
| `scope` | `'full'` | `'full'` / `'stale'` / `'auto'`；决定是否允许增量 |
| `kind` | `null` | 任务 kind（`'full'` / `'stale'`） |
| `requestId` | `native-${Date.now().toString(36)}` | 协议 requestId，同时是原始树留档目录名 |
| `signal` | `null` | 取消信号，终止受管子进程树 |
| `timeoutMs` | `DEFAULT_ENGINE_TIMEOUT_MS` | 引擎单次超时；doctor 探测取 `min(timeoutMs, 120000)`，桥取 `min(timeoutMs, 600000)` |
| `requireCommittedInput` | `true` | 透传给质量门，要求输入已提交 |
| `docsDir` | `null` | 引擎产物目录；**增量必须提供独立目录**，否则回退全量 |
| `language` | `''` | 文章书写语言，非空时下发到引擎 payload |
| `requestLimit` | `0` | 单模块写作 LLM 请求上限，`>0` 才下发 |
| `emptyStreakLimit` | `3` | 连续空产出熔断阈值；桥与引擎两侧必须一致（`0` 关闭） |
| `resume` | `false` | 断点续跑，只保留断点已完成叶子的页面 |
| `rawTreeRoot` | `null` | 仓库外原始树留档根 |
| `techdocsDir` | `null` | 仓库外 TechDocs 站点目录 |

## 3. 完整执行流水线

```mermaid
flowchart TD
  S0["0) signal 预检：已取消 → cancelled"]
  S1["1) 环境与锁：progress(env,3) → doctor(probe)"]
  E1{"锁状态 / probeError"}
  F1["failed: engine-missing / engine-deps，不跑引擎"]

  S15["1.5) 增量决议：readCommittedBaseline → collectChangeSet → mergeUnconsumed → isUpdateEligible → hydrateDocsDir → 缺页/陈链预检"]
  S19["1.9) 工作区快照：有未提交改动则 createWorkspaceSnapshot → consumedCommit"]
  S2["2) 模型桥：startLlmBridge（随机占位 key）"]
  S2E["2) runEngine(action=generate|update) → onProgress 同步 bridge.setStage"]
  S29["2.9) 原始树留档：archiveDocsTree（仓库外，失败只记 note）"]
  S26["2.6) 校对与判门：runGate → deadLinkSources → proofreadPages → 若有改写则 runGate"]
  S35["3.5) 受管状态采集：captureDocsDir + buildStatePayload（仅 done+可推进+非漂移+非idle）"]
  S36["3.6) 首次落锁 / 上游锁漂移：buildLockBody 进写集"]
  S38["3.8) TechDocs 站点读回：captureSite 进写集"]
  S37["3.7) 孤儿页与残留页扫描：四类判据 → deleteFiles"]
  S4["4) 落地器：applyNativeOutput（写盘 → cw index → 基线 → 提交，失败回滚）"]
  S5["5) 严格合成终态：weakest(engine, gate, apply) + blockers + notes"]

  S0 --> S1 --> E1
  E1 -->|probe-failed / drift / unhealthy| F1
  E1 -->|absent / match / upstreamOnlyDrift| S15 --> S19 --> S2 --> S2E --> S29 --> S26 --> S35 --> S36 --> S38 --> S37 --> S4 --> S5
```

### 阶段 0：取消预检

进入前若 `signal?.aborted`，直接经 `settle()` 返回 `cancelled`，blockers 为 `{ kind: 'cancelled', detail: '提交前已取消' }`。

### 阶段 1：环境与锁校验（不变量 I1）

先发 `engineProgress({ stage: 'env', percent: 3, ... })`。注意 `progress()` **不吞异常**：`engineProgress()` 会校验 stage 必须属于契约阶段集，非法阶段名是编程错误，必须当场抛出（0.17.32 曾因 try/catch 吞掉 `'proofread'` 帧导致面板校对格永不点亮）。

真实 `probe` 会执行一次 `action: 'doctor'` 的 `runEngine`（`timeoutMs = min(timeoutMs, 120000)`），把 `res.engine` 翻成 `manifest.js` 需要的 `{ version, pythonVersion, pipCheck }`；若 `res.outcome === 'failed'`，记录 `probeError` 供后续判「环境缺失」，避免把「引擎没装」和「装了但坏了」混为一谈。

`doctor()` 返回状态后的处置：

| `lockStatus` | 处置 |
| --- | --- |
| `probe-failed` 或存在 `probeError` | `failed` / `engine-missing`，message 取 `probeError \|\| doc.advice` |
| `drift` 且不是仅 `upstreamCommit` 漂移 | `failed` / `engine-deps`，提示删除 `.codewiki/engine-lock.json` 后重跑 |
| `unhealthy` | `failed` / `engine-deps`，pip check 不闭合绝不绕过、不自动装包 |
| `absent` 或仅 `upstreamCommit` 漂移 | 放行；`buildLockBody` 在 3.6 段进写集，**不在 doctor 阶段写盘**（否则 `.codewiki/` 早于 `cw init` 存在，落地器会判半截库 `wiki-missing` 并回滚全部文章） |
| `match` | 放行 |

`cfg.upstreamCommit` 可覆盖上游声明常量，但不允许从引擎自报里「学到」上游锁。

### 阶段 1.5：增量决议（统一增量）

```mermaid
flowchart TD
  A["wantsIncremental?"] -->|否| F["resolution = full"]
  A -->|是| B{"deps.updateOptions.rung === '0'?"}
  B -->|是| LF["rungLegacyFull = true；full，不挂 incremental-fallback"]
  B -->|否| C{"changeSet.ok?"}
  C -->|否| FB["fallbackReason：变化集不可信"]
  C -->|是| D{"baseCommit 可达?"}
  D -->|否| FB2["fallbackReason：无已提交编译基线"]
  D -->|是| E{"给了独立 docsDir?"}
  E -->|否| FB3["fallbackReason：无法水合隔离目录"]
  E -->|是| G["nativeState.isUpdateEligible"]
  G -->|eligible| U["resolution = update → hydrateDocsDir"]
  G -->|not eligible| FB4["fallbackReason：缺图/树/版本不符/forceFullReason"]
  U --> H{"水合到文件?"}
  H -->|否| FB5["fallbackReason：受管状态目录为空"]
  H -->|是| I{"非 resume：陈页清理 + 缺页/overview 陈链预检"}
  I -->|有缺口且同树同缺口已试过全量| CONV["收敛：不重复全量；累计 missingRepair.attempts"]
  I -->|有缺口且首次| FF["resolution = full；删除陈链 overview；写 missingRepair 凭据"]
  I -->|无缺口| UKEEP["resolution = update；清除 missingRepair 凭据"]
```

决议回答三个问题，全部使用可查事实：

1. **变化是什么**：`readCommittedBaseline()` 取已提交的 `_meta.yaml` commit → `collectChangeSet()` 采四路（committed / staged / unstaged / untracked，带 `-M` 改名检测）→ `mergeUnconsumed()` 合并上轮 `state.json` 的 `unconsumed`，输出 `effectiveChanges`、`consumedNow`、`dropped`、`carried`。已被删除且从未提交的死条目会被丢弃，避免永久携带导致 idleRound 永不成立。
2. **能不能增量**：显式 `scope='full'` / `kind='full'` 直接全量；`rung='0'` 是用户显式选择「按文件失效全量重写」，与降级区分（`rungLegacyFull` 不挂 blocker）；否则要求 `changeSet.ok`、基线可达、独立 `docsDir`、`isUpdateEligible()` 通过（必需文档、依赖图、无 `forceFullReason`、引擎版本兼容）。
3. **水合与完整性**：`hydrateDocsDir()` 把基线状态复制到 `docsDir`；`resume=true` 时经 `readCheckpointPages()` 只保留已完成叶子的页面。非 resume 轮用 `staleDocPages()` 清退不属于当前模块树的旧页，再用 `findMissingModuleDocs()` 查缺页、`overviewStaleLinks()` 查 overview 指向已消失页面的陈链。发现缺口转全量修复并记录 `missingRepair` 凭据；若与上一轮同基线、同缺口、且 `effectiveChanges` 为空，则收敛为「不再重复全量」，仍如实计入终态（详见下文「缺页修复收敛」）。

`module_tree.json` 为 `SyntaxError` 时**直接 `failed` / `stage:'graph'` / `engine-output`**，与 3.7 段孤儿页扫描口径一致（只允许 ENOENT 跳过）；其他 errno 记 note 说明「完整性检查未执行」而非假装通过。

决议写入 `inc`（`incremental` 字段），无论后续走哪条分支都随结果返回，包含 `resolution`、`requestedScope`、`explicitFull`、`baseCommit`、`headCommit`、`changeSetState`、`changeCount`、`changes`、`unconsumed`、`consumedNow`、`dropped`、`carried`、`hydrated`、`retained`、`stateMissing`、`fallbackReason`、`updateOutcome`、`stateDir`、`workspaceSnapshot`、`consumedCommit`、`stateCaptured`、`statePersisted`。其中 `changes` 等数组统一截断到 500 项。

> 变化集为空**不是**跳过引擎的理由：FSoft 的「有没有变」由图 diff 决定，而非 git 路径集合决定；路径集只用于判断增量是否可信。

### 阶段 1.9：工作区快照

FSoft 只从 `<old_commit>..<new_commit>` 取 diff 记账，但读的是工作区文件。若存在 staged / unstaged / untracked 改动，调用 `createWorkspaceSnapshot()` 以独立 `GIT_INDEX_FILE` 造一个含全部未提交改动的临时 commit（不挂任何 ref），令 `consumedCommit = snapshot.sha` 并作为 payload 的 `commitId` 下发，使「内容」与「账本」对齐。快照失败只记 note 并退回 HEAD 记账，不升级为编译失败；`baseCommit` 与 `consumedCommit` 刻意分开命名，前者是增量起点（cw 基线），后者是本轮产物对应的内容状态。

### 阶段 2：模型桥与引擎执行

1. 启动 `startLlmBridge()`，传入 `llm`、provider/model、`reasoningEffort`、`effortByStage`、同一个 `emptyStreakLimit`、`timeoutMs = min(timeoutMs, 600000)`。占位 key 每次随机，仅在进程环境里传递，日志只记方法与状态码。桥建立失败 → `failed` / `engine-model` / `stage:'cluster'`。
2. 按决议选 `action`：`update`（读水合进来的旧图/旧树做图 diff）或 `generate`（从零建图），两者不可互换。
3. payload 下发 `repoPath`、`docsDir`、`language`、`requestLimit`、`emptyStreakLimit`、`commitId: consumedCommit`、`techdocsDir`；仅 `update` 时下发 `resume` 与 `updateOptions`（`{ ...DEFAULT_UPDATE_OPTIONS, ...deps.updateOptions, extra: { resume } }`）。
4. `onProgress` 原样透出引擎进度帧，并同步 `bridge?.setStage?.(p.stage)` 供桥按阶段选择 reasoningEffort；异常不吞。
5. `finally` 中**先取 `bridge.stats()` 再 `bridge.close()`**：桥必须在引擎退出后关闭，否则还在读流的引擎会拿到 502；统计取不到或关不掉直接抛出，不静默吞掉。
6. `engineOutcome` 为 `cancelled` → `cancelled`；`failed` → `failed`；无 `outDocsDir` → `failed` / `stage:'validate'` / `engine-output`。`engineEvidence` 记录版本、commit、python、deps 闭合结论。

### 阶段 2.9：原始树留档

消费前的整棵 `docsDir` 由 `archiveDocsTree()` 复制到仓库外 `rawTreeRoot/<rid>`（`rid` 仅保留 `[\w.-]`）。引擎自报的 `artifacts.rawTreeDir` 只指向 `module_tree.json` 单文件，不能充当「事实来源」；留档失败只记 note，绝不让编译失败。

### 阶段 2.6：校对与质量门

`runGate()` 调用 `gateNativeOutput({ docsDir: outDocsDir, repoRoot, requireCommittedInput, consumedInputCommit?, inputCommit? })`，并在成功造出快照时才传 `consumedInputCommit`（避免用不存在的对齐掩盖 commit-mismatch）。门纯读 `docsDir`，可安全调用两次：

1. 首轮判门后用 `deadLinkSources(report.defects ?? report.problems)` 找出死链源页；**没有死链就不烧模型预算逐页复查**。
2. 有死链时发 `progress('proofread', 88, ...)`，调用 `proofreadPages({ docsDir, sources, chat, maxPages, signal })`；校对异常只记 note。若 `proof.changed` 非空，重新 `runGate()`，改不掉仍照旧判 `partial`。
3. `progress('validate', 92, '质量门校验产物')`，并把 `report.baseline.consumedInput.paths` 记入 notes，使「本轮吞下哪些未提交改动」可见。
4. gate 后再次检查 `signal?.aborted` → `cancelled`（尚未落盘）。

### 阶段 3.5：受管状态采集（与文章同事务）

采集点位于「gate 之后、apply 之前」，此时引擎已写完 `docsDir` 而落地器还没动仓库，状态文件作为 `extraFiles` 与文章共享 pre-image、同批回滚、同批提交。

| 条件 | 处置 |
| --- | --- |
| `noChangeDrift`（引擎报 `no_change` 但 `findGraphComponentDrift()` 发现受管基线图与输出图在组件增删/签名/body_hash/依赖边上确有差异） | 只向 `state.json` 写 `forceFullReason` 凭据，不碰 `_native-state/docs/`，下一轮 `isUpdateEligible()` 强制全量重建 |
| `idleRound`（`update` + `no_change` + 无有效变化 + 无 unconsumed） | 沿用上一轮受管状态，不重写图/树/metadata/update_record/state.json |
| `engineOutcome === 'done'` 且 `report.canAdvanceBaseline === true` | `captureDocsDir()` 采集；若 `missing` 非空则 `stateIncomplete = true`、不写状态、不裁剪、不推进基线；否则 `buildStatePayload()` + `stateFileItem()` 进写集（指纹未变则复用原文以减少无意义 diff） |
| 其余（partial / failed / 未过门） | 保留基线受管状态逐字节不变，仅交付已写文章，基线不推进 |

`captureDocsDir()` 要求 `STATE_REQUIRED_DOCS` 与 `temp/dependency_graphs/` 存在，且拒绝含 U+FFFD 的非 utf8 文本。`state.json` 的指纹由 `stateFingerprint()` 计算（忽略 `updatedAt` 与 `notes`）。

`findGraphComponentDrift()` 的判据与上游 `graph_diff.py` 对齐：`body_hash = sha1(normalize_body(doc + '\n' + source_code))`、签名 `{ name, parameters, base_classes }`、边 `set(depends_on)`；纯路径命中（顶层 import、注释、空行）不算漂移。

`entryMode` 固定 `'keep'`，仓库根 `CodeWiki.md` 由人工维护，落地器不覆盖。

### 阶段 3.6 ～ 3.8：写集装配

- **3.6 首次落锁**：`lockStatus === 'absent'` 或 `upstreamOnlyDrift`，且非 `idleRound` 且有 `doc.current.fingerprint` 时，将 `buildLockBody(doc.current)` 作为 `ENGINE_LOCK_REL` 项加入 `stateFiles`，与产物同事务写入并提交；构造失败只记 note。
- **3.8 TechDocs 站点**：`techdocsDir` 非空且非 `idleRound` 时，`captureSite({ siteDir: techdocsDir, destDir: TECHDOCS_DIR })` 读回站点文件进写集，失败只记 note（附加产物，不拖垮编译）。
- **3.7 孤儿页与残留页扫描**：四类判据均通过 `deleteFiles` 交给落地器（不能就地 `rm`，以保证可回滚、同事务、同提交）：
  1. `findOrphanPages`：模块被删，`source_files` 全部失效；
  2. `findStaleModulePages`：聚类重构后页名对不上当前 `module_tree.json` 中任何模块；
  3. `findSupersededLegacyPages`：源码已被新树接手但页名对不上任何模块；
  4. `findDeprecatedConceptPages`：`concepts/` 废弃目录（Node 通道横切层产物，原生通道不产出，整仓模式下也要清）。

  `keepPages` 取本轮 `report.articles` / `report.rendered` 的 `wikiPath` 与 `report.entry.path`，本轮产物一律不算孤儿。`module_tree.json` 仅 ENOENT 跳过（整仓模式无树），其他读取错误直接抛出（由 catch 记 note 并跳过清理）。

### 阶段 4：落地器调用

```javascript
applyImpl({
  repoRoot: root,
  report,
  docsDir: outDocsDir,
  advanceBaseline: advanceBaselineOk,
  entryMode: 'keep',
  noChanges: idleRound,
  extraFiles: stateFiles,
  deleteFiles,
  pruneRoots: [
    ...(persistState ? [path.posix.join(stateDir, 'docs')] : []),
    ...(siteCapture.captured.length ? [TECHDOCS_DIR] : []),
  ],
  deps: deps.applyDeps ?? {},
})
```

`advanceBaselineOk = persistState && !noChangeDrift && !stateIncomplete && engineOutcome === 'done' && report.canAdvanceBaseline === true`。显式传布尔至关重要：传 `null` 会让落地器回退到 `report.canAdvanceBaseline`，而 `no_change` 轮引擎已把 `metadata.commit_id` 刷成 HEAD，可能误判可推。`pruneRoots` 只在 `persistState` 为真时包含 `_native-state/docs`，否则 partial / idle / 漂移轮会把基线状态整批裁空。apply 异常 → `failed` / `stage:'index'` / `engine-output`。

### 阶段 5：严格合成终态

```mermaid
flowchart LR
  E["engineOutcome"] --> W["weakest：cancelled=0 < failed=1 < partial=2 < done=3"]
  G["gateOutcome（stateIncomplete 时从 done 降 partial）"] --> W
  A["applyOutcome"] --> W
  W --> F{"finalOutcome"}
  F -->|done 且 blockers 非空| P["降为 partial（宁可降级也不掩盖）"]
  F -->|partial 且 blockers 为空| PB["补一条 quality-gate blocker"]
  P --> R["settle() → engineResult() 校验契约"]
  PB --> R
  F -->|done / partial / failed| R
```

blockers 来源合并：`result.blockers` + `toContractBlockers(report)`（真实 gate 与注入 gate 走同一转换器）+ `applyBlockersOf(applyRes)` + 显式追加的 `stateIncomplete`（`quality-gate`）、`noChangeDrift`（`incremental-fallback`）、以及增量降级（`incremental-fallback`，仅在 `finalOutcome !== 'done'` 时追加）。`degradedToFull` 与 `engineRolledBack` 在产物完整时只进 notes，避免「每次 full_fallback 的仓库永远绿不了」。

取消的特殊处理：落地器不接 `signal`，因此走到阶段 5 说明事务已跑完。只有 `signal?.aborted && applyRes?.applied !== true` 才报 `cancelled`；若产物真的落地了，按真实结果收尾并把「取消来晚了」记入 notes，避免把已提交、已推进基线的轮次谎报成未交付。

`writtenCount` 只数 `applyRes.written` 中通过 `isArticleProductPath()` 的正式文章 `.md`（不含状态底稿、图、json、入口），与提交信息口径一致；`keptCount` / `removedCount` / `unmappedCount` 直接取引擎自报值，不从落地器删除数反推。

## 4. 统一出口与结果结构

所有分支都经过 `settle(patch)`，它调用 `engineResult()` 执行硬不变量校验（合法性违例会抛错，属于接线 bug），并附加本模块特有的现场证据：

| 字段 | 含义 |
| --- | --- |
| `outcome` / `stage` / `blockers` / `error` | 契约终态字段（`engineResult` 归一化） |
| `writtenCount` / `failedCount` / `keptCount` / `removedCount` / `unmappedCount` | 计数；`writtenCount` 取落地事实，三项保留/删除/未映射取引擎自报 |
| `updateOutcome` | 增量结局（`incremental` / `no_change` / `full_fallback` 等），区分「组件级增量成立」与「引擎退全量」 |
| `engine` / `usage` / `artifacts` | 引擎指纹、用量、产物位置；`artifacts.rawTree` 与 `artifacts.rawTreeFiles` 是整棵原始树留档，与引擎自报 `rawTreeDir` 分开 |
| `baselineEligible` | 本模块裁决给出的基线许可（`advanceBaselineOk`） |
| `baselineAdvanced` / `canAdvanceBaseline` | 落地器事实（`applyRes.baseline.advanced`）；兼容字段 `canAdvanceBaseline` 语义取落地事实 |
| `incremental`（`inc`） | 增量决议现场，含变化集、水合、快照、状态采集证据 |
| `gate` / `apply` / `engineLock` | 质量门明细（含逐篇 `articles`）、落地明细（含 `deleted`/`pruned`/`index`/`baseline`/`commit`）、锁状态与 diff |
| `rateLimited` / `rateLimitFailures` / `rateLimitRetryAfterMs` / `rateLimitMessage` / `rateLimitChannelRejection` | 429 限流证据；撞到 429 即不再退避等待，直接判本轮失败 |
| `notes` | 环境落锁、水合跳过、缺页修复、快照、未提交改动、校对、空产出、熔断、孤儿页清理等全部可观测事实 |

桥统计在引擎退出后写入 `bridgeStats`，`settle()` 在调用时读取，因此早期 settle 分支也能安全拿到 `rateLimited: false` 等默认值；而 `notes` 中关于空产出与熔断的记录只在阶段 4 之后追加。

## 5. 关键流程时序

```mermaid
sequenceDiagram
  autonumber
  participant JS as JobService
  participant NR as runNativeJob
  participant DOC as doctor/manifest
  participant CS as change-set+native-state
  participant BR as llm-bridge
  participant EN as client.runEngine
  participant GT as quality-gate
  participant AP as apply-plan

  JS->>NR: runNativeJob({repoRoot,scope,kind,signal,docsDir,...})
  NR->>DOC: doctor({probe, repoRoot, upstreamCommit})
  DOC-->>NR: status / diffs / current
  alt 锁不一致或依赖不闭合
    NR-->>JS: failed(engine-missing|engine-deps), 不跑引擎
  else 环境通过
    NR->>CS: readCommittedBaseline + collectChangeSet + mergeUnconsumed
    NR->>CS: isUpdateEligible / hydrateDocsDir / 缺页陈链预检
    NR->>CS: createWorkspaceSnapshot(未提交改动)
    NR->>BR: startLlmBridge(emptyStreakLimit)
    BR-->>NR: {url, placeholderKey, stats, setStage, close}
    NR->>EN: runEngine({action: update|generate, payload, signal, timeoutMs})
    EN-->>NR: onProgress(stage) → bridge.setStage
    EN-->>NR: result(outcome, updateOutcome, artifacts, counts)
    NR->>BR: stats() → close()
    NR->>CS: archiveDocsTree(原始树留档)
    NR->>GT: gateNativeOutput(docsDir, consumedInputCommit?)
    GT-->>NR: report(outcome, canAdvanceBaseline, defects, rendered)
    opt 有死链源页
      NR->>NR: proofreadPages(sources) → 有改写则再 runGate
    end
    NR->>CS: captureDocsDir + buildStatePayload（仅完整消化轮）
    NR->>AP: applyNativeOutput(report, advanceBaseline, extraFiles, deleteFiles, pruneRoots)
    AP-->>NR: {outcome, applied, written, deleted, baseline, commit}
    NR-->>JS: settle(outcome = weakest(engine, gate, apply))
  end
```

## 6. 设计要点与排障线索

- **为什么用 `weakest` 而不是「最后一步优先」**：早期缺陷是「引擎说 done 就 done，产物没入库也报完成」。现在 `RANK` 固定为 `cancelled(0) < failed(1) < partial(2) < done(3)`，任何环的降级都不可逆；`done` 若带 blockers 会主动降为 `partial`，`partial` 若无 blockers 补一条 `quality-gate`。
- **缺页修复收敛**：同一已提交基线、同一批缺页/overview 陈链、且无新源码变化时，上一轮已尝试过一次全量修复仍补不上，则本轮跳过重复全量，只累计 `missingRepair.attempts`；缺页与陈链仍由质量门如实上报，终态仍为 `partial`。如需强制重试，调用方使用 `scope=full`。
- **429 限流与空产出熔断**：429 由桥记入 `rateLimitFailures` 并立即回给引擎，不做退避等待；连续空产出达到 `emptyStreakLimit` 时桥与引擎侧独立计数并熔断，熔断后后续请求以 400 / `empty_response_breaker` 挡下，不进上游计费。两者都在 `notes` / `rateLimit*` 字段留证，避免面板只看到「写了 N 篇」而无从知晓通道已挂。
- **进度帧契约**：`engineProgress()` 校验阶段名，非法阶段名会当场抛出；`client.js` 的 `flushProgress()` 同样不吞异常，因此这类编程错误会收成 `engine-crashed` 而不会静默丢帧。
- **首次落锁时机**：锁绝不写进 `.codewiki/` 于 `cw init` 之前；只在真正落地的轮次作为 `extraFiles` 进写集，随产物同事务提交。若 `notes` 出现「引擎锁未写入」，说明本轮未落地（wiki 未初始化或落地失败），下次成功编译时再落锁。
- **原始树留档与快照**：`artifacts.rawTree`（整棵原始树，仓库外、被消费前）区别于 `artifacts.rawTreeDir`（引擎协议字段，仅 `module_tree.json`）；工作区快照是 40 位 sha 的临时 commit，不挂 ref，不能作为已提交基线推进。

## 7. 相关模块

- [结果契约、质量门与校对](quality-gate-proofreading-and-result-contract.md)：`engineResult`、`engineProgress`、`gateNativeOutput`、`toContractBlockers`、`proofreadPages`。
- [引擎客户端生命周期与工作区快照](engine-client-lifecycle-and-workspace-snapshot.md)：`runEngine`、`doctor`、`buildLockBody`、`createWorkspaceSnapshot`。
- [计划应用与 wiki 维护](plan-application-and-wiki-documentation-maintenance.md)：`applyNativeOutput`、孤儿页判定、引擎锁与受管状态目录。
- [LLM 桥集成](llm-bridge-integration.md)、输出校验与进程树：`startLlmBridge` 与 `output.js` / `process-tree.js`。
- Python 引擎运行时：`entry.py`、FSoft 分析器与 `channel_breaker.py`。
- [共享基础、产物状态与工作区服务](shared-foundation-artifact-state-and-workspace-services.md)：`collectChangeSet` 四路变化集与路径解码。
- 扩展入口与生命周期：宿主 `index.js` 的 `JobService` 调用方。
- 构建与打包配置见 `package.json`（Node `>=24.9.0`，入口 `index.js`，`type: module`）。