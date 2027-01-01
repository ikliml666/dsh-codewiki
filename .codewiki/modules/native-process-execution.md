---
title: 原生进程执行与编译裁决链
type: module
source_files:
  - lib/engine/native-run.js
  - lib/engine/process-tree.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_production_workflow/Engine_orchestration_and_quality_control/engine_execution_and_bridges/native_process_execution.md
---
# 原生进程执行与编译裁决链

## 目的与定位

本模块是 dsh-codewiki 插件「原生通道」的**一次完整编译编排层**与**受管子进程树终止层**，对应两个源文件：

- `lib/engine/native-run.js`：把一次原生编译的裁决链固定为一条直线，确保「终态到底由谁裁决」不被任何后续步骤洗白。它是阶段 4（原生引擎完整编译编排，生产通道）与阶段 5（统一增量）的落脚点。
- `lib/engine/process-tree.js`：提供受管子进程树的存活探测与递归终止，是取消、超时、静默检测能够真正生效的地基。

设计动机来自 0.14.0 修复的一类典型缺陷：把 `doctor` / 锁校验 / 模型桥 / `runEngine` / 质量门 / 落地器全部塞进 `index.js` 的 tick 里，会让「引擎说 done 就 done、产物没入库也报完成」成为可能。因此本模块只做一件事——固定裁决顺序，并让每一步的结论都带有可查证据，且**不能被下一步提升**。

与相邻模块的关系：

- 上游编排入口与进程启动、协议读取、超时/静默判定见 [engine_execution_client](engine-execution-client.md)（`lib/engine/client.js::runEngine`）。
- 模型桥（本地 OpenAI 兼容代理）的搭建、阶段档位、空产出熔断见 [llm_and_openai_bridges](llm-and-openai-bridges.md)。
- 本模块调用的产物校验、质量门、落地器分别见 [native_output_validation_and_quality](native-output-validation-and-quality.md) 与 [workspace_manifest_and_documentation_state](workspace-manifest-and-documentation-state.md)。
- 变化集、受管状态与任务持久化见 [Documentation_state,_change_tracking,_and_job_persistence](documentation-state-change-tracking-and-job-persistence.md)。
- 插件入口与任务调度见 [Extension_entry_point_and_job_controls](extension-entry-point-and-job-controls.md)。

## 架构总览

```mermaid
flowchart TD
  A["调用方 index.js / JobService"] --> B["runNativeJob<br/>lib/engine/native-run.js"]
  B --> C["1 环境与锁<br/>doctor + engine-lock"]
  B --> D["1.5 增量决议<br/>change-set + native-state"]
  B --> E["1.9 工作区快照<br/>createWorkspaceSnapshot"]
  B --> F["2 模型桥<br/>startLlmBridge"]
  B --> G["2 引擎执行<br/>runEngine: generate | update"]
  B --> H["2.9 原始树留档<br/>archiveDocsTree"]
  B --> I["2.6 语义校对<br/>proofreadPages"]
  B --> J["质量门<br/>gateNativeOutput"]
  B --> K["3.5 跨轮受管状态<br/>captureDocsDir + buildStatePayload"]
  B --> L["3.6/3.8 锁与 TechDocs 进写集"]
  B --> M["3.7 孤儿页与残留页扫描"]
  B --> N["4 落地器<br/>applyNativeOutput"]
  B --> O["5 严格合成终态<br/>weakest(engine, gate, apply)"]

  C -->|"不一致 / 依赖不闭合"| X["直接 failed，不跑引擎"]
  G -->|"signal / timeout / silence"| P["terminateProcessTree<br/>lib/engine/process-tree.js"]
  P --> P1["Windows: taskkill /T /F"]
  P --> P2["POSIX: SIGTERM -pid → SIGKILL -pid"]
  F -->|"setStage"| G
  G -->|"onProgress"| F
```

### 裁决链与硬不变量

一次编译的裁决链固定为：

```text
env(doctor + engine-lock) → 增量决议(change-set + 受管状态) → 水合 docs
  → 工作区快照 → 引擎(full|update) → 校对 → validate(质量门) → index/baseline/commit(落地器)
```

`RANK = { cancelled: 0, failed: 1, partial: 2, done: 3 }`，`weakest(a, b)` 取最弱一环，终态绝不允许被后续步骤提升。核心不变量与 `contract.js` / `quality-gate.js` / `apply-plan.js` 叠加：

1. **锁不一致 / 依赖不闭合 → 直接 failed，不跑引擎**：跑出来的产物不可信，且「先跑再发现环境漂了」会让用户看到一堆无意义的失败文章。仅 `upstreamCommit` 漂移属于插件自身升级声明，放行并在落地时重写锁。
2. **引擎 done 不能替代质量门**：gate 说 partial，终态就是 partial；gate 的 `blockers` 必须通过 `toContractBlockers` 一律进入终态。
3. **落地器说 partial/failed，终态不许是 done**：产物没入库就是没交付；`writtenCount` 只认落地器的实际写入数，不用引擎自报值洗白。
4. **failed / cancelled / partial 一律不推进基线**：未完整消化的变化必须留到下一轮；已写出的合格文章可以保留，但不能据此把整批变化记为已消费。
5. **取消是终态**：引擎取消后不再 gate/apply；但落地器不接 `signal`，若取消来晚且落地事务已成功提交，则按真实结果收尾，只把「取消来晚了」记入 `notes`，避免已提交的一轮在账上变成「产物未落地」。

`DEFAULT_ENGINE_TIMEOUT_MS = 180 * 60 * 1000`（3 小时）是单次编译上限而非预期耗时：真机实测 `job-mvt1mrvu-6` 分阶段耗时约 174 分钟，45 分钟预算会让中等规模仓库在阶段 3 开头就被砍掉。超时后由 `client.js` 按 `writtenCount > 0` 走 partial 抢救路径。

`DEFAULT_UPDATE_OPTIONS = Object.freeze({ rung: '3' })` 显式指定组件级增量档位，避免依赖上游引擎内部默认值造成增量语义静默漂移。

## 核心组件与职责

### `lib/engine/native-run.js`

- `runNativeJob`：主编排函数，全部依赖通过 `deps` 注入（`doctor` / `runEngine` / `gate` / `apply` / `bridge` / `probe` / `collectChangeSet` / `snapshot` / `proofreadPages` / `captureSite` / 各类 `find*Pages` 与 `engineFor`），生产路径直接使用真实实现，测试可替换假引擎配合真实 gate/apply 覆盖接线与裁决。
- `noop`：默认空回调，用于 `onProgress` / `onLog` 的缺省值，避免每处调用都判空。
- `DEFAULT_ENGINE_ENTRY`：指向 `python/entry.py` 的默认引擎入口。
- `DEFAULT_UPDATE_OPTIONS`、`DEFAULT_ENGINE_TIMEOUT_MS`、`RESOLUTION`：增量档位、超时与增量决议常量。
- 内部辅助：`settle` 统一出口（保证 `engineResult` 硬不变量并附加现场证据）、`buildBaseStatePayload`（构造跨轮受管状态凭据）、`findGraphComponentDrift`（比对受管基线图与本轮输出图的组件级指纹，检测存量污染）。

关键输出字段（在 `EngineResult` 基础上附加）：`baselineEligible`（质量门许可）、`baselineAdvanced`（落地器事实，`canAdvanceBaseline` 为其兼容别名）、`incremental`（决议/变化集/水合/快照/受管状态现场证据）、`gate`、`apply`、`engineLock`、`artifacts`（含 `rawTree` 整棵原始树留档与 `techdocsDir`/`techdocsFiles`）、`notes`、`rateLimited` 及 `rateLimit*` 429 限流证据。

### `lib/engine/process-tree.js`

- `isAlive(pid)`：用 `process.kill(pid, 0)` 探测存在性，不抛错或 `EPERM` 视为存活，`ESRCH` 视为已退出。
- `terminateProcessTree(pid, options)`：递归终止受管子进程树；Windows 用 `taskkill /T /F /PID`，POSIX 先 `SIGTERM -pid`（宽限 `graceMs` 默认 3000ms）再 `SIGKILL -pid`，非独立进程组退化为只打根 pid。返回 `{ ok, rootAlive, method }`，`ok=false` 表示根进程超时后仍存活，调用方应据此报错而不是假装取消成功。

详见子模块文档（见下方交叉引用）。

## 关键流程

### 增量决议与基线推进

```mermaid
flowchart TD
  S["scope / kind"] --> Q{"显式 full?"}
  Q -->|是| F["resolution = full"]
  Q -->|否| R["rung=0?"]
  R -->|是| F0["rungLegacyFull: 全量，不挂降级 blocker"]
  R -->|否| C["changeSet + native-state 合并 unconsumed"]
  C --> E{"isUpdateEligible<br/>状态齐全 / 版本兼容 / 基线可达?"}
  E -->|否| FB["显式 full + incremental-fallback"]
  E -->|是| H["水合 docsDir 或复用冻结计划 resume"]
  H --> T{"模块树缺页 / 陈链 / 空目录?"}
  T -->|是| FULL["转全量修复<br/>同树同缺口只尝试一次"]
  T -->|否| U["resolution = update → action=update"]
  F --> G["action=generate"]
  F0 --> G
  FB --> G
  FULL --> G
```

- 「变化集为空」**不是**跳过引擎的理由：FSoft 的「有没有变」由图 diff 决定，而非 git 路径集合决定。
- 水合必须使用**独立** `docsDir`，否则会污染用户库并让落地器 pre-image 覆盖自己的输入。
- 只有「引擎真的做了组件级增量（`updateOutcome=incremental` 或 `no_change`）且 gate/apply 全部 done、受管状态完整且非漂移」才推进基线；`full_fallback`、`detector_failure`、gate 判 partial 一律不推进。
- 未提交改动的账由 `native-state.js` 的 `unconsumed` 携带；`createWorkspaceSnapshot` 在引擎启动前合成不含任何 ref 的临时 commit，使本轮 `commitId` 与实际读到的工作区内容对齐，避免下一轮把未提交改动误判为已消化。快照失败不阻塞编译，退回 HEAD 记账并记 note。

### 产物落地与最终裁决

```mermaid
sequenceDiagram
  participant N as runNativeJob
  participant B as startLlmBridge
  participant E as runEngine
  participant P as terminateProcessTree
  participant G as gateNativeOutput
  participant A as applyNativeOutput
  N->>B: 启动本地模型桥（占位 key 不进日志）
  N->>E: runEngine(action=generate|update, payload, signal)
  E-->>N: onProgress(stage) → bridge.setStage
  alt 取消 / 超时 / 静默
    N->>P: terminateProcessTree(pid)
    P-->>N: { ok, rootAlive, method }
  end
  N->>B: bridge.stats() + bridge.close()
  N->>G: 首轮判门 → deadLinkSources
  opt 存在死链源页
    N->>N: proofreadPages 修正文 → 重新 runGate
  end
  N->>N: archiveDocsTree 留档原始树
  N->>N: captureDocsDir 采集跨轮受管状态 + 落锁 + TechDocs + 孤儿页扫描
  N->>A: applyNativeOutput(extraFiles, deleteFiles, pruneRoots, advanceBaseline)
  A-->>N: { applied, rolledBack, baseline, commit, blockers }
  N->>N: finalOutcome = weakest(engine, gate, apply)
```

### 受管子进程树终止

```mermaid
flowchart TD
  A["isAlive(pid)"] -->|false| B["noop / already-exited"]
  A -->|true| C{"platform === win32?"}
  C -->|是| D["taskkill /T /F /PID pid"]
  D --> E["waitForDeath(pid, 1000)"]
  C -->|否| F["process.kill(-pid, SIGTERM)<br/>失败退化 kill(pid, SIGTERM)"]
  F --> G{"waitForDeath(pid, graceMs)"}
  G -->|是| H["method = sigterm"]
  G -->|否| I["process.kill(-pid, SIGKILL)<br/>失败退化 kill(pid, SIGKILL)"]
  I --> J["waitForDeath(pid, 1000)"]
  E --> K["ok = !isAlive(pid)"]
  J --> K
```

FSoft 的 Python 进程会派生 `flake8`、`find` 及部分后端的 `claude`/`codex` 子进程；只杀直接子进程会留下孤儿继续烧 token。`client.js` 在 POSIX 上以 `detached: true` 启动引擎，使 `process.kill(-pid)` 可以一次打掉整个进程组，Windows 则依赖 `taskkill /T`。

## `runNativeJob` 详细阶段说明

### 参数与依赖注入

`runNativeJob` 接收 `repoRoot`（必填）、`scope`（`full`/`stale`/`auto`）、`kind`、`requestId`、`signal`、`timeoutMs`、`requireCommittedInput`、`docsDir`、`language`、`requestLimit`（默认 300 由插件设置下发，0 时引擎退回自身默认 100）、`emptyStreakLimit`（默认 3，桥与引擎两侧必须取同一个值）、`resume`、`rawTreeRoot`、`techdocsDir`、`deps`、`onProgress`、`onLog`。

所有真实实现均可通过 `deps` 替换：`doctor`、`runEngine`、`gate`、`apply`、`bridge`、`probe`、`engineFor`、`collectChangeSet`、`snapshot`、`proofreadPages`、`captureSite`、`findOrphanPages`、`findStaleModulePages`、`findSupersededLegacyPages`、`findDeprecatedConceptPages`、`chat`、`config`、`stateDir`、`updateOptions`、`applyDeps`、`rawTreeRoot`、`proofreadMaxPages`。`deps.snapshot === false` 可显式关闭工作区快照。

### 统一出口 `settle`

所有分支（含早退）都必须经过 `settle(patch)`，由 `engineResult(base)` 校验硬不变量：`done` 不许带 blockers、`partial` 必须带 blockers、`failed` 必须有 error、`updateOutcome` 必须属于登记表。构造不合法会直接抛错，视为接线 bug。

`settle` 写入的现场证据包含：`writtenCount`（只认落地器实际写入数）、`failedCount`、`keptCount`/`removedCount`/`unmappedCount`（取引擎自报值，避免与落地器删页数混用）、`updateOutcome`、`engine`（version/commit/python/deps）、`usage`、`baselineEligible`/`baselineAdvanced`/`canAdvanceBaseline`、`incremental`、`gate`、`apply`、`engineLock`、`notes`、`artifacts`，以及 429 限流证据 `rateLimited`、`rateLimitFailures`、`rateLimitRetryAfterMs`、`rateLimitMessage`、`rateLimitChannelRejection`。桥统计 `bridgeStats` 在引擎退出后的 `finally` 中读取，因此早退分支也能安全读到 `null`；`bridge.stats()` / `bridge.close()` 由 `llm-bridge.js` 的返回契约保证，取不到统计或关不掉会大声失败。

### 阶段 1：环境与锁

`progress('env', 3, ...)` 后调用 `doctor`，真实探测通过 `runEngine({ action: 'doctor' })` 取得 `version`、`pythonVersion`、`pipCheck`，并将探测失败消息保存到 `probeError`（不放进 manifest 的 `facts`，因为 `facts` 描述环境事实而非本次调用事故）。

- `signal?.aborted` 在提交前、环境校验后分别检查，返回 `cancelled`。
- `probe-failed` 或存在 `probeError` → `failed`，错误码 `engine-missing`，不降级跑旧实现。
- `drift` → 除「仅 `upstreamCommit` 漂移」（插件升级自身声明，放行并本轮重写锁）外一律 `failed`，错误码 `engine-deps`，提示删除 `.codewiki/engine-lock.json` 后重跑。
- `unhealthy`（`pip check` 未通过）→ `failed`，错误码 `engine-deps`，不重试、不装包、不绕过。
- `absent`（首次运行）只记 note，**不在 doctor 阶段写锁**：过早创建 `.codewiki/` 会被落地器判为「存在但无 `_meta.yaml` 的半截库」而拒绝自动初始化。锁改为在 3.6 段进入写集，与产物同事务落地。

进度帧 `progress()` 直接调用 `engineProgress` 而不吞异常；契约阶段名写错（如历史上把校对帧写成不在契约里的 `'proofread'`）会当场抛出，避免面板「校对」格永不点亮而测试仍全绿。

### 阶段 1.5：增量决议、水合与完整性预检

按三个可查事实决议，绝不猜测：

1. **变化是什么**：`collectChangeSet(root, baseCommit)` 采集四路变化（committed/staged/unstaged/untracked），并与 `native-state.readState` 的 `unconsumed` 合并（`mergeUnconsumed`），丢弃已不存在且从未提交的旧账。
2. **能不能增量**：`explicitFull`（`scope === 'full' || kind === 'full'`）或 `rung=0`（用户显式放弃组件级增量，`rungLegacyFull` 不挂 `incremental-fallback` blocker）走全量；否则要求 `changeSet.ok`、存在已提交基线 `baseCommit`、提供独立 `docsDir`，且 `nativeState.isUpdateEligible`（受管状态齐全、版本兼容、基线可达）成立才进入 `resolution = 'update'`。任一不满足 → 显式 `full` + `fallbackReason`。
3. **现场续跑与水合**：`resume` 且 `nativeState.hasFrozenLeafPlan(docsDir)` 时保留冻结计划现场直接续跑（`effectiveResume = true`）；否则 `hydrateDocsDir` 把上一轮图/树/metadata/文章水合到独立 `docsDir`，一个文件都没水合到则退全量。

水合后（非 `effectiveResume`）进行产物完整性预检：

- `staleDocPages` 清理不属于当前模块树的旧页副本（只操作仓库外临时产物目录），清退后重新收集页面。
- `findMissingModuleDocs` 检测缺页模块，`overviewStaleLinks` 检测 overview 中指向已消失页面的陈链（上游 `reusable_overview()` 只判空页/未完成 preamble，不判链接正确性）。
- 若同一已提交基线 `baseCommit` 上出现同一批缺口、上轮已尝试过全量修复且 `effectiveChanges.length === 0`，则**收敛**：不重复全量，仅递增 `missingRepair.attempts` 凭据，缺页与陈链仍如实计入终态 partial；否则转全量修复并删除陈链 overview。
- 缺口补齐时通过 `pendingMissingRepair = null` 清除凭据。
- `module_tree.json` 是 `SyntaxError` 必须 `failed`（错误码 `engine-output`，stage `graph`）；其他目录读取类 errno 不阻塞增量，但记 note 明示「完整性检查未执行」，与 3.7 段「ENOENT 才吞、JSON 损坏必抛」口径一致。

决议结果写入 `inc`，随所有分支的结果出去，便于面板/测试/排障查看「本轮本来打算增量、卡在哪一步」。

### 阶段 1.9：工作区快照

FSoft 只从 `<old_commit>..<new_commit>` 取 diff，但引擎实际读工作区文件，导致「文章反映工作区、账却指向 HEAD」。当 `changeSet.ok` 且 `staged/unstaged/untracked` 之和大于 0 时，调用 `createWorkspaceSnapshot` 用独立 `GIT_INDEX_FILE` 执行 `read-tree` → `add -A` → `write-tree` → `commit-tree`，生成不挂任何 ref 的临时 commit，令本轮 `commitId` 指向它（`consumedCommit`）。快照失败不升级为编译失败，退回用 HEAD 记账并记 note。`baseCommit`（增量起点）与 `consumedCommit`（本轮产物对应的内容状态）分开命名，不可混用。

### 阶段 2：模型桥与引擎执行

`bridgeImpl` 启动本地模型桥，传入 `provider`、`model`、`reasoningEffort`、`fallback*`、`effortByStage`、`emptyStreakLimit`、`timeoutMs`（不超过 10 分钟）与仅记方法/状态码的 `onLog`。启动失败 → `failed`（错误码 `engine-model`，stage `cluster`）。

按 `resolution` 选择 `action`：增量用 `update`（读水合进来的旧图/旧树做图 diff），全量用 `generate`（从零建图）；两者不可互换。payload 传递 `repoPath`、`docsDir`、`language`、`requestLimit`、`emptyStreakLimit`、`resume`/`updateOptions`（增量时）、`commitId: consumedCommit`、`techdocsDir`。`onProgress` 透出引擎进度并同步 `bridge.setStage(p.stage)` 以按阶段选 `reasoningEffort`；异常不吞。`finally` 中先 `bridge.stats()` 再 `bridge.close()`（先关桥会让还在读流的引擎拿到 502）。

引擎返回 `cancelled`/`failed` 直接收尾；无 `outDocsDir` → `failed`（`engine-output`，stage `validate`）。`engineResult` 中的 `writtenCount` 与引擎自报计数分开记账。

### 阶段 2.9 / 2.6：原始树留档与语义校对

- **原始树留档**：在 `rawTreeRoot` 指定时调用 `nativeState.archiveDocsTree`，按 `rid` 分目录留下被消费前的整棵 `docsDir` 快照（引擎自报的 `artifacts.rawTreeDir` 只指向 `module_tree.json` 一个文件）。留档目录必须放在仓库外；留档失败只记 note，绝不拖垮编译。
- **语义校对**：先纯读运行一次 `gateNativeOutput`，从 `deadLinkSources(report.defects ?? report.problems)` 取死链源页；仅对源页调用 `proofreadPages` 修正文（模型常编造页面名），若发生改写则重新判门。校对异常不影响终态，门照旧如实上报死链。校对帧用契约阶段名 `proofread`，进度 88。

### 阶段 3.5：跨轮受管状态与图漂移检测

采集点在「gate 之后、apply 之前」，通过 `extraFiles` 与文章共享 pre-image、同批回滚、同批提交。

- `idleRound`：增量决议为 update、`updateOutcome === 'no_change'`、有效变化与未消费账均为空 → 沿用上一轮受管状态，不重写图/树/metadata/state.json。
- `findGraphComponentDrift`：针对「引擎报 `no_change` 但依赖图内文件有组件级变化」的存量污染，比对 `temp/dependency_graphs/*.json` 的组件指纹（name / parameters / base_classes / `sha1(normalize_body(doc + '\n' + source_code))` / `depends_on` 集合），与上游 `graph_diff.py` 的 `diff_graphs` 口径一致；纯顶层 import/注释/格式改动不误判。命中 `noChangeDrift` 时只持久化一条 `forceFullReason` 凭据到 `state.json`，不碰被污染的 `_native-state/docs/`，下一轮 `isUpdateEligible` 读到即强制全量重建；同时挂 `incremental-fallback` blocker 且基线不推进。
- 只有 `engineOutcome === 'done' && report.canAdvanceBaseline === true` 且非漂移、非 idle 时才 `captureDocsDir` 并 `buildStatePayload`（含 `consumedRange`、`pendingChanges`、`unconsumed`、`previous`、`engineVersion`、`scope`、`effectiveScope`、`updateOutcome`、`fallbackReason`、`missingRepair`）；若 `cap.missing` 非空则 `stateIncomplete = true`、不裁剪旧状态、终态降为 partial 并挂 `quality-gate` blocker。状态采集异常同样置 `stateIncomplete`，并剔除已加入的 `_native-state` 写集项。

`advanceBaselineOk = persistState && !noChangeDrift && !stateIncomplete && engineOutcome === 'done' && report.canAdvanceBaseline === true`，以显式布尔传给落地器，避免传 `null` 回退到 `report.canAdvanceBaseline` 而把未消化变化静默基线化。

### 阶段 3.6 / 3.8 / 3.7：锁、TechDocs 与孤儿页扫描

- **首次落锁**：`lockStatus === 'absent' || upstreamOnlyDrift` 且非 idle 轮时，`buildLockBody(doc.current)` 以 `ENGINE_LOCK_REL` 进 `stateFiles`，与产物同事务写入并提交；正文构造失败只记 note。
- **TechDocs 站点**：`techdocsDir` 存在且非 idle 轮时，`captureSite` 从仓库外站点目录读回写集项到 `TECHDOCS_DIR`（`.codewiki/_techdocs/`），并按需设置 `pruneRoots`，失败只记 note。
- **孤儿与残留页**（全部通过 `deleteFiles` 走落地器写集，绝不直接 `rm`）：`findOrphanPages`（source_files 全部失效）、`findStaleModulePages`（页名对不上当前模块树，依据本轮产物的 `module_tree.json`）、`findSupersededLegacyPages`（源码已被新树接手）、`findDeprecatedConceptPages`（已下线的 `concepts/` 目录）。本轮产物中的 `articles`/`rendered`/`entry` 路径作为 `keepPages` 豁免。`module_tree.json` 的 `ENOENT` 表示整仓模式无树、跳过残留页判定，其余 JSON 损坏必须抛出。

### 阶段 4 / 5：落地与终态合成

`applyImpl` 接收 `advanceBaseline: advanceBaselineOk`、`entryMode: 'keep'`（保护人工维护的 `CodeWiki.md`）、`noChanges: idleRound`、`extraFiles: stateFiles`、`deleteFiles`、`pruneRoots`（仅 `persistState` 时包含 `${stateDir}/docs`，以及 `siteCapture.captured.length` 非空时的 `TECHDOCS_DIR`）、`deps: deps.applyDeps`。落地器异常 → `failed`（`engine-output`，stage `index`）。

落地后把桥统计写入 notes：`emptyResponses/requests` 提示上游 200 但无正文与工具调用（引擎会误记「无需改动」），`tripped` 提示连续空产出熔断及挡下的请求数。

终态合成：

- 若 `signal?.aborted && applyRes?.applied !== true` → `cancelled`（未落盘部分已回滚）。若落地事务已成功提交，则按真实结果收尾，只记「取消来晚了」。
- `gateOutcome = report.outcome`；若 `stateIncomplete` 则即使 gate 为 done 也降为 partial。
- `finalOutcome = weakest(weakest(engineOutcome, gateOutcome), applyOutcome)`。
- blockers 汇总 `result.blockers`、`toContractBlockers(report)`、`applyBlockersOf(applyRes)`，并按条件追加 `stateIncomplete`（`quality-gate`）、`noChangeDrift`（`incremental-fallback`）、`degradedToFull || engineRolledBack`（`incremental-fallback`，仅在 `finalOutcome !== 'done'` 时）。`done` 不许带 blockers，否则降级为 partial；`partial` 无 blockers 时补一条兜底 blocker。
- `writtenCount` 只数 `applyRes.written` 中满足 `isArticleProductPath` 的正式文章 `.md`，排除 `_native-state` 底稿/图/json 与入口页。
- `stage` 取 `applyRes.baseline.advanced ? 'commit' : 'index'`。`artifacts` 同时给出引擎自报的 `rawTreeDir` 与本模块留档的整棵 `rawTree`/`rawTreeFiles`。`gate.articles` 逐篇带出 `wikiPath`/`source`/`type`/`action`/`defects`/`degradations`，供面板展示真实产物清单。

## `lib/engine/process-tree.js` 核心组件

| 组件 | 职责 |
| --- | --- |
| `isAlive(pid)` | 用 `process.kill(pid, 0)` 做存在性探测；非正整数返回 `false`；不抛错视为存活（含僵尸进程），`ESRCH` 视为已退出，`EPERM` 视为存活但无权限。 |
| `terminateProcessTree(pid, options)` | 递归终止受管子进程树。`graceMs` 默认 3000，`onLog` 输出诊断；返回 `{ ok, rootAlive, method }`，方法取值 `noop` / `already-exited` / `taskkill` / `sigterm` / `sigkill`。 |
| `run(command, args)`（内部） | 以 `windowsHide: true, stdio: 'ignore'` 派生辅助命令并等待 `exit`/`error`。 |
| `waitForDeath(pid, timeoutMs)`（内部） | 以 25ms 步长轮询 `isAlive`，直到超时或确认退出。 |

平台差异：

- **Windows**：`taskkill /T /F /PID <pid>`（`/T` 递归整棵树，`/F` 强制，避免 GUI/无控制台进程收不到信号），返回后额外等待 1000ms 回收窗口再判定 `isAlive`。
- **POSIX**：先 `process.kill(-pid, 'SIGTERM')` 打整个进程组；若子进程不是 `detached` 起的（无独立进程组）则退化成 `process.kill(pid, 'SIGTERM')`。宽限期内未退再发 `SIGKILL`（同样有负 pid 退化），等待 1000ms 后返回 `ok: !rootAlive`。

该模块只负责「终止」，不负责启动、协议或 stdout，保持小而可测；任何取消语义的 bug 都应在此暴露，而非散落在业务逻辑中。`client.js` 在 `timeout`、`silence`、`abort`、`result-grace` 四条路径上调用 `killTree`，并把 `r.ok === false`（根进程仍存活）与终止日志经 `onLog` 上报。

## 构建与运行环境依赖

`package.json` 声明 `engines.node >= 24.9.0`、`type: module`，并将 `lib` 与 `tools/fsoft-engine/setup-env.sh`、`tools/fsoft-engine/constraints.txt`、`tools/fsoft-engine/locked-requirements.txt` 一并打包。原生引擎通道依赖本地 Python 3.10+ 虚拟环境与闭合依赖，环境初始化脚本见 `tools/fsoft-engine/setup-env.sh`；依赖不闭合时由 `manifest.js::doctor` 的 `pip check` 在阶段 1 直接拦下，不会进入本模块的引擎执行与裁决链。
