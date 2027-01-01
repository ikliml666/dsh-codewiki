---
title: 原生编译编排与裁决链（native-run.js）
type: module
source_files:
  - lib/engine/native-run.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Generation_and_Quality_Pipeline/engine_javascript_orchestration_and_quality/Engine_Execution_Orchestration/Engine_Invocation_and_Native_Runner/Engine_Invocation_and_Native_Runner_native_orchestration.md
---
# 原生编译编排与裁决链（native-run.js）

## 简介

`lib/engine/native-run.js` 是生产通道上「一次完整原生编译」的顶层编排器，唯一核心入口为 `runNativeJob`。它把原本散落在 `index.js`（JobService，4800+ 行）tick 里的环境校验、锁比对、模型桥、引擎调用、质量门、落地器串成一条**固定裁决直线**，确保终态由最弱的一环裁决、且不会被后续步骤洗白：

```text
env(doctor + engine-lock) → 增量决议(change-set + 受管状态) → 水合 docs → 引擎(full|update) → gate → apply
```

这样设计的历史动因是 0.14.0 修掉的一类缺陷：「引擎说 done 就 done，产物没入库也报完成」。本模块通过依赖注入让测试可以换入假 `runEngine`、真实 `gate`/`apply`，既覆盖接线也覆盖裁决。

上层调用方与相邻职责见 [扩展宿主接口与任务控制](extension-entry-and-job-orchestration.md)；引擎进程协议客户端见 [Node/Python 引擎客户端](engine-invocation-and-native-runner-node-python-client.md)；输出采集与进程存活兜底见 [执行输出与进程存活性支持](execution-output-and-process-liveness-support.md)。

## 核心不变量

| 编号 | 不变量 | 实现位置 |
| --- | --- | --- |
| I1 | 锁不一致 / 依赖不闭合 → 直接 `failed`，**不跑引擎** | 阶段 1，`doctor` 之后早退 |
| I2 | 引擎 `done` 不能替代质量门：gate 说 `partial`，终态就是 `partial` | 阶段 5，`weakest(engineOutcome, gateOutcome, applyOutcome)` |
| I3 | 落地器 `partial`/`failed` 时终态不许是 `done`：产物没入库就是没交付 | 阶段 5 + `settle` 中 `engineResult` 校验 |
| I4 | `failed`/`cancelled`/`partial` 一律不推进基线；合格文章可保留，但未消化变化留到下一轮 | `advanceBaselineOk` 与 `extraFiles`/`pruneRoots` 控制 |
| I5 | 取消是终态：取消后不再 gate/apply，也不覆盖已写好的终态；若落地事务已完成则按真实结果收尾 | 入口 / 阶段 1 / 门后 / 阶段 5 四处 `signal?.aborted` |
| I6 | 终态强弱只降不升：`RANK = { cancelled: 0, failed: 1, partial: 2, done: 3 }`，`weakest` 取最弱 | `RANK` / `weakest` |
| I7 | `done` 不许带 `blockers`、`partial` 必须带 `blockers`、`failed` 必须带 `error` | `settle` 调用 `engineResult(base)` 强制校验 |
| I8 | 快照失败不阻塞编译；原始树留档、TechDocs 站点失败也不阻塞编译，只记 `notes` | 阶段 1.9 / 2.9 / 3.8 |

阶段 5 的增量补充不变量：只有「引擎真的做了组件级增量（`update_record.outcome=incremental` 或 `no_change`）且 gate/apply 全部 done」才推进基线；`full_fallback`、`detector_failure`、gate `partial` 一律不推进基线。未提交改动的账由 `native-state.js` 的 `unconsumed` 携带，因为引擎读的是工作区文件而 cw 基线只能推进到 HEAD。

## 架构与依赖

```mermaid
flowchart TB
  subgraph Host["宿主层"]
    JS["index.js / JobService<br/>调用 runNativeJob"]
    LLM["宿主 llm 服务<br/>llm.stream"]
  end

  subgraph Orchestrator["本模块：lib/engine/native-run.js"]
    RN["runNativeJob<br/>裁决链 + settle 统一出口"]
    RANK["RANK / weakest<br/>终态只降不升"]
    DRIFT["findGraphComponentDrift<br/>受管图漂移检测"]
    PAY["buildBaseStatePayload<br/>跨轮状态载荷"]
  end

  subgraph Deps["注入或默认真实实现的协作者"]
    DOC["manifest.js<br/>doctor / buildLockBody"]
    CLIENT["client.js<br/>runEngine"]
    BRIDGE["llm-bridge.js<br/>startLlmBridge"]
    GATE["quality-gate.js<br/>gateNativeOutput / toContractBlockers"]
    APPLY["apply-plan.js<br/>applyNativeOutput"]
    STATE["native-state.js<br/>readState / hydrateDocsDir / captureDocsDir"]
    CHG["change-set.js<br/>collectChangeSet"]
    SNAP["workspace-snapshot.js<br/>createWorkspaceSnapshot"]
    ARCH["native-state.js<br/>archiveDocsTree"]
    PROOF["proofread.js<br/>deadLinkSources / proofreadPages"]
    TECH["techdocs.js<br/>captureSite"]
    MAP["mapping.js / output.js<br/>findMissingModuleDocs / staleDocPages / overviewStaleLinks"]
    CONTRACT["contract.js<br/>engineResult / engineError / engineProgress"]
  end

  JS -->|"repoRoot, scope, kind, signal, deps"| RN
  RN --> RANK
  RN --> DRIFT
  RN --> PAY
  RN --> DOC
  RN --> CLIENT
  RN --> BRIDGE
  RN --> GATE
  RN --> APPLY
  RN --> STATE
  RN --> CHG
  RN --> SNAP
  RN --> ARCH
  RN --> PROOF
  RN --> TECH
  RN --> MAP
  RN --> CONTRACT
  BRIDGE -->|"HTTP /v1/chat/completions"| LLM
  CLIENT -->|"spawn Python entry.py"| PY["lib/engine/python/entry.py<br/>FSoft 原生引擎"]
  PY -->|"占位 key 回调"| BRIDGE
```

导出常量与函数：

- `DEFAULT_ENGINE_ENTRY`：`path.join(here, 'python', 'entry.py')`，原生引擎入口。
- `DEFAULT_UPDATE_OPTIONS = Object.freeze({ rung: '3' })`：显式声明 FSoft 增量算法档位 3（组件级图 diff）。留空会依赖上游内部默认值，显式给出后测试可通过 `logCall` 断言「调用方确实要求组件级增量」。
- `DEFAULT_ENGINE_TIMEOUT_MS = 180 * 60 * 1000`：3 小时单次编译上限。实测 `job-mvt1mrvu-6` 分阶段耗时约 174 分钟（articles 66.0 + crosscut 10.0 + review 68.9 + queued 29.2），原 45 分钟预算会在阶段 3 刚开头就砍掉编译；超时后由 `client.js` 的 `writtenCount > 0` partial 抢救路径保住已写文章。
- `runNativeJob(options)`：主入口，返回 `Promise<object>`，形状为 `EngineResult` 加现场证据。

依赖注入映射（`deps` 未提供时用右侧真实实现）：

| `deps` 键 | 默认实现 | 作用 |
| --- | --- | --- |
| `doctor` | `manifest.js::doctor` | 环境与引擎锁校验 |
| `runEngine` | `client.js::runEngine` | 拉起 Python 引擎进程 |
| `gate` | `quality-gate.js::gateNativeOutput` | 产物质量门 |
| `apply` | `apply-plan.js::applyNativeOutput` | 落地器 |
| `bridge` | `llm-bridge.js::startLlmBridge` | 模型 HTTP 桥 |
| `collectChangeSet` | `change-set.js::collectChangeSet` | 四路变化集 |
| `snapshot` | `workspace-snapshot.js::createWorkspaceSnapshot` | 工作区临时快照（传 `false` 关闭） |
| `stateDir` | `native-state.NATIVE_STATE_DIR` | 受管状态目录 |
| `proofreadPages` | `proofread.js::proofreadPages` | 死链语义校对 |
| `captureSite` | `techdocs.js::captureSite` | TechDocs 站点读回 |
| `findOrphanPages` / `findStaleModulePages` / `findSupersededLegacyPages` / `findDeprecatedConceptPages` | `apply-plan.js` 同名函数 | 四类待删页检测 |
| `updateOptions` | `{}`（叠加 `DEFAULT_UPDATE_OPTIONS`） | 引擎侧增量参数，`rung='0'` 视作显式全量 |
| `probe` / `engineFor` | `null`（走 doctor 探测 / `cfg.engine`） | 自定义环境探测器与引擎启动配置 |
| `config` | `{}` | `engineRoot`、`upstreamCommit`、`batchProvider`、`batchModel`、`batchReasoningEffort`、`fallback*`、`effortByStage`、`engine` 等 |
| `llm` / `chat` | `null` | 宿主模型服务与校对会话 |
| `applyDeps` | `{}` | 透传给落地器（如 `runCw`、`commit`） |

## 主流程

```mermaid
flowchart TD
  S["runNativeJob 入口<br/>校验 repoRoot / 生成 requestId"] --> AB0{"signal.aborted?"}
  AB0 -->|是| C0["settle cancelled 提交前已取消"]
  AB0 -->|否| P1["progress env 3"]
  P1 --> E1["阶段 1：doctor + probe<br/>runEngine action=doctor"]
  E1 --> ECHK{"lockStatus / probeError"}
  ECHK -->|"probe-failed 或 probeError"| EF1["settle failed<br/>engine-missing 不跑引擎"]
  ECHK -->|"drift 且非仅 upstreamCommit"| EF2["settle failed engine-deps"]
  ECHK -->|unhealthy| EF3["settle failed 依赖不闭合"]
  ECHK -->|"match / absent / upstreamOnlyDrift"| INC["阶段 1.5 增量决议"]
  INC --> HYD["按决议水合 docsDir<br/>陈页清退 + 缺页/overview 陈链预检"]
  HYD --> SNAP["阶段 1.9 工作区快照<br/>未提交改动合成临时 commit"]
  SNAP --> BR["阶段 2 启动模型桥<br/>并 runEngine generate/update"]
  BR --> FIN["finally: bridge.stats + bridge.close"]
  FIN --> ERES{"engineOutcome"}
  ERES -->|cancelled| EC["settle cancelled"]
  ERES -->|failed| EF4["settle failed"]
  ERES -->|done/partial| ARC["阶段 2.9 原始树留档"]
  ARC --> G1["阶段 2.6 第一次 gate"]
  G1 --> PR{"deadLinkSources 非空?"}
  PR -->|是| PRF["proofreadPages 改写正文"]
  PRF --> G2["gate 重新判定"]
  PR -->|否| G2
  G2 --> ST["阶段 3.5 受管状态采集<br/>persistState / idleRound / drift"]
  ST --> LOCK["阶段 3.6 首次落锁进写集"]
  LOCK --> TD["阶段 3.8 TechDocs 站点进写集"]
  TD --> ORPH["阶段 3.7 孤儿/残留/旧模块/废弃目录页<br/>构造 deleteFiles"]
  ORPH --> AP["阶段 4 applyNativeOutput<br/>写盘 → cw index → 基线 → 提交"]
  AP --> FINAL["阶段 5 严格合成终态<br/>weakest + blockers + settle"]
```

### 统一出口 `settle`

`settle(patch)` 是所有分支唯一出口，统一调用 `engineResult(base)` 做契约校验，并附加以下现场证据：

- 基线三事实分离：`baselineEligible`（本轮裁决许可）、`baselineAdvanced`（落地器 `cw meta update` 事实）、兼容字段 `canAdvanceBaseline = baselineAdvanced`；再由外层按 `stage + blockers` 判 `deliveryComplete`（本模块不产出）。
- 增量现场证据 `incremental`（决议、变化集、水合、受管状态、快照、消费提交等）与 `updateOutcome`——缺了 `updateOutcome`，`full_fallback` 会在上层被当成普通 `done`，成为「基线悄悄前移、变化悄悄丢」的入口。
- 三计数 `keptCount` / `removedCount` / `unmappedCount` 只认调用方显式值（早退分支 `result` 仍在 TDZ，不能读它），最终成功路径取引擎自报值；`writtenCount` 只认落地器实际写入的正式文章数。
- 429 限流证据：`rateLimited`、`rateLimitFailures`、`rateLimitRetryAfterMs`、`rateLimitMessage`、`rateLimitChannelRejection`，来自桥统计 `bridgeStats`。
- 门与落地器明细：`gate`（outcome、writable、canAdvanceBaseline、baselineEligible、stateCaptured/stateMissing、counts、逐篇 `articles`）、`apply`（outcome、applied、rolledBack、written、deleted、pruned、index、baseline、commit）、`engineLock`、`artifacts`、`notes`。

## 阶段 1：环境与锁

`progress('env', 3, '校验引擎环境与依赖锁定')` 后先经 `probe` 获取 `version`、`pythonVersion`、`pipCheck`。真实探测以 `${rid}-doctor` 为 requestId 运行 `runEngine({ action: 'doctor' })`（`timeoutMs` 上限 120s），若 `res.outcome === 'failed'` 记下 `probeError`（避免 manifest 只看到空指纹、上层分不清「引擎没装」与「装了但坏了」）。

`doctor` 返回 `status` 及 `diffs`，处理口径：

| `status` / 条件 | 裁决 | 说明 |
| --- | --- | --- |
| `probe-failed` 或 `probeError` | `failed` / `engine-missing` | 如实失败，不降级到旧 Node 通道 |
| `drift` 且 diffs 仅为 `upstreamCommit` | 放行并记 note | 插件升级 `UPSTREAM_COMMIT` 声明必然产生差异，运行现场未变；锁在本轮落地时重写 |
| `drift`（其它字段） | `failed` / `engine-deps` | 版本/Python 漂移，提示删除 `.codewiki/engine-lock.json` 后重跑 |
| `unhealthy` | `failed` / `engine-deps` | `pip check` 未通过，不重试、不装包、不绕过；环境修复方式见 `tools/fsoft-engine/setup-env.sh`（[工具链与环境](fsoft-engine-tooling-probes-and-environment.md)） |
| `absent` | 放行并记 note | 首次运行不在 doctor 阶段写盘：过早创建 `.codewiki/` 会被落地器判成「缺 `_meta.yaml` 的半截库」`wiki-missing` 而整批回滚 |

进度帧 `progress()` **不吞异常**：`engineProgress` 会校验 stage 属于契约 `ENGINE_STAGES`，传错阶段名是编程错误必须当场响（0.17.32 曾因吞掉 `'proofread'` 帧导致面板校对格永不点亮）。

## 阶段 1.5：增量决议与水合

决议排在 env 之后、引擎之前，由**证据**而非调用方 `kind` 字面量决定，回答三个问题：变化是什么、能不能增量、上一轮的账是否继续携带。

```mermaid
flowchart TD
  A["readCommittedBaseline → baseCommit"] --> B["collectChangeSet<br/>committed/staged/unstaged/untracked"]
  B --> C["mergeUnconsumed<br/>合并 prevState.unconsumed"]
  C --> D{"wantsIncremental?<br/>非 explicitFull 且 scope/kind 含 stale 或 auto"}
  D -->|否| F["resolution = full"]
  D -->|是| R0{"deps.updateOptions.rung == '0'?"}
  R0 -->|是| LF["rungLegacyFull = true<br/>resolution = full 不挂降级 blocker"]
  R0 -->|否| C1{"changeSet.ok &amp;&amp; baseCommit &amp;&amp; docsDir?"}
  C1 -->|否| FB["记录 fallbackReason<br/>resolution = full"]
  C1 -->|是| EL["nativeState.isUpdateEligible<br/>必需文档/依赖图/forceFullReason/引擎版本/基线"]
  EL -->|eligible| UP["resolution = update"]
  EL -->|not eligible| FB
  UP --> RES{"resume 且有冻结叶子计划?"}
  RES -->|是| KEEP["effectiveResume = true<br/>不水合不清页 现场续跑"]
  RES -->|否| HYD["hydrateDocsDir 水合"]
  HYD --> H1{"水合为空或异常?"}
  H1 -->|是| FB
  H1 -->|否| CHK["staleDocPages 清退 + findMissingModuleDocs + overviewStaleLinks"]
  CHK --> REP{"sameMissingAsBefore?<br/>同基线 同缺口 无新变化"}
  REP -->|是| CONV["不重复全量<br/>写 missingRepair 凭据 attempts+1"]
  REP -->|否| TOFULL["删 overview 陈链/转全量修复<br/>写 missingRepair 凭据 attempts=1"]
```

关键规则：

1. **变化集为空不是跳过引擎的理由**：FSoft 的「有没有变」由**图 diff**决定，不由 git 路径集合决定；本层只用变化集判断「增量可不可信」。
2. **rung=0** 表示用户显式放弃组件级增量（上游 `_update_options()` 返回 `None` 走全量）。必须与 `fallbackReason` 分开，用 `rungLegacyFull` 摘除，不能每轮挂 `incremental-fallback` blocker。
3. **增量必须水合进独立 `docsDir`**：把状态水合进仓库内 `.codewiki/` 会污染用户库并让 apply 的 pre-image 覆盖自己的输入；缺 `docsDir` 直接退全量。
4. **水合后预检**（`resume` 不跑）：`staleDocPages` 清退不属于当前模块树的旧页（只动仓库外临时目录，清退后重收页面再做缺页判定）；`findMissingModuleDocs` 检模块树缺页；`overviewStaleLinks` 检 overview 指向已消失页面的陈链。缺页或陈链默认转全量修复并删除陈链 overview；若与 `prevState.state.missingRepair` 相同（同一已提交基线、同一批模块与链接、无新 `effectiveChanges`）说明上一轮全量修复仍补不上，则**不重复全量**，仅递增 `attempts` 并保留质量门与 partial 终态（强制重试用 `scope=full`）。缺口补齐时 `pendingMissingRepair = null` 清除凭据。
5. **`module_tree.json` 解析错误分两类**：`SyntaxError` 是产物损坏，直接 `failed` + `stage='graph'`；其它 errno（目录读不到等）记 note 说明「完整性检查未执行」，与 3.7 段孤儿页扫描「ENOENT 才吞、JSON 损坏必须抛」口径一致。

决议现场写入 `inc`：包含 `resolution`、`requestedScope`、`explicitFull`、`baseCommit`、`headCommit`、`changeSetState/Ok`、`changes`、`unconsumed`、`consumedNow`、`dropped`、`carried`、`hydrated`、`retained`、`fallbackReason`、`updateOutcome`、`stateDir` 等（数组均截断到 500 项）。`mergeUnconsumed` 丢弃的旧账会计入 notes：只有 committed 才算消化，永久携带已不存在且从未提交的条目会让每轮白跑。

## 阶段 1.9：工作区快照

FSoft 只从 `<old_commit>..<new_commit>` 取 diff，却读工作区文件——内容与账本可能不一致。当 `changeSet.ok` 且 `staged + unstaged + untracked > 0` 时调用 `createWorkspaceSnapshot`，用独立 `GIT_INDEX_FILE` 合成一个含全部未提交改动的临时 commit（不写任何 ref），把 `commitId` 指向它，使内容与账本对齐。详情见 [清单、锁定与工作区快照](manifest-locking-and-workspace-snapshots.md)。

`consumedCommit = snapshot.ok ? snapshot.sha : changeSet.headCommit`，与 `baseCommit`（增量起点）分开命名。快照造不出只记 note 退回 HEAD 记账，不升级成编译失败。

## 阶段 2：模型桥与引擎调用

1. 启动 `startLlmBridge`：传 `provider`、`model`、`reasoningEffort`、`fallback*`、`effortByStage`、`emptyStreakLimit`（桥与引擎两侧必须同值，避免「引擎认为通道健康、桥已全部拒绝」的 APIError 窗口）、`timeoutMs = Math.min(timeoutMs, 10 * 60 * 1000)`。占位 key 每次随机、仅在进程环境中传递、不进日志。失败则 `failed` + `engine-model`。
2. 动作选择：`resolution === UPDATE ? 'update' : 'generate'`，两者不可互换。
3. `runEngine` payload 关键字段：
   - `repoPath`、`docsDir`、`language`（否则静默按英文写）、`requestLimit`（>0 才下发）、`emptyStreakLimit`；
   - `update` 时附 `resume: effectiveResume` 与 `updateOptions: { ...DEFAULT_UPDATE_OPTIONS, ...deps.updateOptions, extra: { ..., resume: effectiveResume } }`；
   - `commitId: consumedCommit`（引擎落进 `metadata.json.generation_info.commit_id`，成为下一轮 `old_commit`）；
   - `techdocsDir`（仓库外，避开落地器写集封闭与回滚）。
4. `onProgress` 直接透传引擎进度帧（不吞异常），同时 `bridge?.setStage?.(p.stage)` 让桥按阶段选 `reasoningEffort`。
5. `finally` 中先 `bridge.stats()` 再 `bridge.close()`：先关桥会让还在读流的引擎拿到 502。异常或取不到统计视为接线错误，不吞。

引擎 `cancelled` / `failed` 直接 `settle` 早退；`outDocsDir = result.artifacts.docsDir || docsDir || null` 为空则 `failed` + `engine-output` / `stage='validate'`。

## 阶段 2.9 与 2.6：原始树留档、校对与质量门

**原始树留档**：在落地器改写 `docsDir` 之前，以 `path.join(archiveRoot, rid 清洗后)` 调 `nativeState.archiveDocsTree` 留一份完整快照（`artifacts.rawTree` / `rawTreeFiles`）。它与引擎自报的 `artifacts.rawTreeDir`（只指向 `module_tree.json` 一个文件）语义不同。留档目录必须在仓库外（放进 `.codewiki/` 会被 cw 收成第二份文章，放进仓库会污染 git 状态）；失败只记 note。

**先校对、再判门**（校对修正文而非放宽判据）：

1. 第一次 `gateNativeOutput`：传 `requireCommittedInput`、`consumedInputCommit`（仅当真造出快照）、`inputCommit: changeSet.headCommit`（编译期间若 HEAD 只因 wiki 产物提交前进则放行）。
2. 仅在未取消时取 `deadLinkSources(report.defects ?? report.problems)`；有死链源页才调 `proofreadPages`（不逐页复查、不烧无谓预算），进度帧为 `progress('proofread', 88, ...)`。异常只记 note。
3. 若校对改写了正文，重跑一次门；改不掉就照旧判 `partial`。
4. 进度 `progress('validate', 92, '质量门校验产物')`；若 `report.baseline.consumedInput.paths` 非空，记 note 说明本轮把哪些未提交改动一并写进产物。门后取消早退（`stage='validate'`）不落盘。

门的实现与缺陷/降级分流见 [契约校验、质量门与校对](contract-validation-quality-gate-and-proofreading.md)。

## 阶段 3.5：跨轮受管状态采集

采集点在「gate 之后、apply 之前」，采集结果作为 `extraFiles` 与文章共享 pre-image、回滚与提交事务。相关细节见 [原生状态与模块映射](wiki-plan-application-coverage-and-document-state-native-state.md)。

判定要素：

- `idleRound`：`resolution === UPDATE && updateOutcome === 'no_change' && effectiveChanges.length === 0 && unconsumed.length === 0`。无变化轮沿用上一轮状态，不重写图/树/metadata/update_record/state.json。
- `driftFiles`：`!idleRound && resolution === UPDATE && updateOutcome === 'no_change'` 时调用 `findGraphComponentDrift`，比对受管基线图（`stateDir/docs`）与本轮输出图（`outDocsDir`）中每个文件内组件的 `name`、`parameters`、`base_classes`、`body_hash`（`sha1(normalize_body(doc + '\n' + source_code))`，`\s+` 压单空格）及 `depends_on` 边；纯路径命中（顶层 import、注释、格式改动）不误判为污染。`noChangeDrift` 时只持久化 `forceFullReason` 凭据到 `state.json`，不碰被污染的 `_native-state/docs/`，下一轮 `isUpdateEligible` 读到凭据强制全量重建。
- `persistState` 唯一条件：`engineOutcome === 'done' && report.canAdvanceBaseline === true && !noChangeDrift && !idleRound && !stateIncomplete`。`nativeState.captureDocsDir` 若报 `missing` 则 `stateIncomplete = true`，保留旧状态、不裁剪、不推进基线。
- 成功时用 `buildBaseStatePayload`（consumedRange、pendingChanges、unconsumed、previous、engineVersion、scope、effectiveScope、updateOutcome、fallbackReason）构造 `statePayload`，经 `nativeState.buildStatePayload` 与 `stateFileItem` 生成写集项；若指纹与上一轮一致则复用原文以避免无意义 diff。
- 采集异常不悄悄退化为「不持久化」：置 `persistState = false`、`stateIncomplete = true`、过滤掉已加入的状态写集项，并在终态加 `quality-gate` blocker。

`advanceBaselineOk = persistState && !noChangeDrift && !stateIncomplete && engineOutcome === 'done' && report.canAdvanceBaseline === true`。`entryMode` 固定 `'keep'`，入口 `CodeWiki.md` 由人工维护。

## 阶段 3.6 / 3.8 / 3.7：写集组装

**首次落锁（3.6）**：`(lockStatus === 'absent' || upstreamOnlyDrift) && !idleRound && doc.current.fingerprint` 时把 `buildLockBody(doc.current)` 作为 `ENGINE_LOCK_REL` 加入 `extraFiles`，与产物同事务写入并提交，避免旧实现在 apply 后直接 `writeLock` 留下 `?? .codewiki/engine-lock.json` 脏文件。

**TechDocs 站点（3.8）**：`techdocsDir && !idleRound` 时 `captureSite({ siteDir: techdocsDir, destDir: TECHDOCS_DIR })` 把站点文件读进写集（非 utf8 资源跳过）。无变化轮跳过以免制造纯改动提交；读回失败只记 note（附加产物，不拖垮编译）。

**四类待删页（3.7）**：先构造 `keepPages`（本轮 `report.articles`、`report.rendered`、`report.entry.path` 的 `wikiPath`）排除本轮产物：
- `findOrphanPages`：模块被删、`source_files` 全部失效；
- `findStaleModulePages`：聚类重构后页名对不上当前 `module_tree.json` 任何模块；
- `findSupersededLegacyPages`：源码已被新树接手但页名对不上任何模块；
- `findDeprecatedConceptPages`：`concepts/` 废弃目录（Node 通道横切层产物，不看树也清）。

全部走落地器 `deleteFiles` 而非直接 `rm`，以保证索引/基线失败可回滚、提交进同一 commit。扫描失败只记 note；`module_tree.json` 的 `ENOENT`（整仓模式无树）跳过残留页判定，JSON 损坏则抛错。

## 阶段 4：落地器

`progress('index', 95, '写入 wiki、建索引、推进基线、自动提交')` 后调用 `applyNativeOutput`：

- `advanceBaseline: advanceBaselineOk`（显式布尔，不能传 `null` 让 apply 回退 `report.canAdvanceBaseline`——`no_change` 轮引擎已把 metadata.commit_id 刷成 HEAD，会导致误推基线）；
- `entryMode: 'keep'`、`noChanges: idleRound`、`extraFiles: stateFiles`、`deleteFiles`、`pruneRoots`（仅 `persistState` 时含 `${stateDir}/docs`，`siteCapture.captured` 非空时含 `TECHDOCS_DIR`）、`deps: deps.applyDeps`。

落地器异常 → `failed` + `stage='index'`。随后把桥的 `emptyResponses`、`tripped`、`emptyStreakMax`、`rejectedAfterBreak` 写入 `notes`，解释「一轮看起来 done 却没写文章」及后续请求减少的原因。落地器事务细节见 [Wiki 计划应用与清理](wiki-plan-application-coverage-and-document-state-legacy-cleanup.md)。

## 阶段 5：严格终态合成

```mermaid
flowchart TD
  A["applyRes 返回"] --> AB{"signal.aborted 且 !applyRes.applied?"}
  AB -->|是| C["settle cancelled 落盘期间取消已回滚"]
  AB -->|否| G["gateOutcome = report.outcome"]
  G --> SI{"stateIncomplete 且 gateOutcome=done?"}
  SI -->|是| P["gateOutcome = partial"]
  SI -->|否| W
  P --> W["finalOutcome = weakest(weakest(engine, gate), apply)"]
  W --> B["汇总 blockers: engine + toContractBlockers(report) + applyBlockersOf(applyRes)"]
  B --> B1["stateIncomplete → quality-gate blocker"]
  B1 --> B2["noChangeDrift → incremental-fallback blocker"]
  B2 --> B3{"degradedToFull 或 engineRolledBack 且 finalOutcome != done?"}
  B3 -->|是| B4["追加 incremental-fallback blocker"]
  B3 -->|否| B5
  B4 --> B5{"finalOutcome=done 且有 blockers?"}
  B5 -->|是| D["降级 partial"]
  B5 -->|否| E{"finalOutcome=partial 且无 blockers?"}
  D --> E
  E -->|是| F["补 quality-gate 兜底 blocker"]
  E -->|否| R["settle 输出<br/>writtenCount 取 applyRes.written 正式文章数"]
```

要点：

- **取消不抹掉事实**：落地器不接 `signal`，若 `applyRes.applied === true` 则按真实结果收尾，只把「取消来晚了」记进 notes；只有确实没落地时才报 `cancelled`，避免下一轮从旧基线重复消费已消化的变化。
- **gate blockers 一律进终态**：通过公开转换器 `toContractBlockers(report)` 转换，不论真实或注入实现，杜绝「引擎 done 就 done」复发。
- **增量降级可见性**：`degradedToFull = !rungLegacyFull && wantsIncremental && resolution === FULL && Boolean(fallbackReason)`；`engineRolledBack = resolution === UPDATE && updateOutcome ∉ {incremental, no_change}`。仅在 `finalOutcome !== 'done'` 时挂 `incremental-fallback` blocker——产物完整（gate/apply 都 done）时只进 notes，否则「每次都 full_fallback」的仓库永远绿不了、基线永远不推进。
- **`writtenCount` 只数落地器实际写入且 `isArticleProductPath` 为真的正式 `.md`**，与提交信息「N 篇文章」同口径；`keptCount`/`removedCount`/`unmappedCount` 取引擎自报值（落地器删除数与引擎判定的 `removedCount` 语义不同，不混用）。
- `stage` 取 `applyRes.baseline.advanced ? 'commit' : 'index'`；`failed` 时 `error` 取 `applyRes.blockers[0]` 详情或 `engine-unknown`。

## 返回值证据结构

| 字段 | 来源 | 含义 |
| --- | --- | --- |
| `outcome` / `stage` / `blockers` / `error` | `settle` + `engineResult` | 严格契约终态 |
| `writtenCount` / `failedCount` / `keptCount` / `removedCount` / `unmappedCount` | 落地器 / 引擎自报 | 五类计数 |
| `updateOutcome` | 引擎 `result.updateOutcome` 或 `inc` | 区分组件级增量成立与 `full_fallback` |
| `baselineEligible` / `baselineAdvanced` / `canAdvanceBaseline` | 本轮裁决 / 落地器 | 基线许可与落地事实分离 |
| `incremental` | 阶段 1.5 / 1.9 / 3.5 | 决议、变化集、水合、状态、快照、消费提交 |
| `gate` / `apply` | 门与落地器结果 | 逐篇明细、写/删/裁剪清单、索引与提交证据 |
| `artifacts` | 引擎 / 留档 / 站点采集 | `docsDir`、`rawTreeDir`、`updateRecord`、`rawTree`、`rawTreeFiles`、`techdocsDir`、`techdocsFiles` |
| `engine` / `engineLock` | 引擎自报 / doctor | 版本、Python、依赖闭合结论、锁状态与 diffs |
| `rateLimited` / `rateLimitFailures` / `rateLimitRetryAfterMs` / `rateLimitMessage` / `rateLimitChannelRejection` | `bridge.stats()` | 429 限流证据，撞到即不再退避等待 |
| `notes` | 各阶段 | 环境、增量、校对、桥空产出、熔断、清理等可审计说明 |

## 相关模块

- 父级：[引擎调用与原生运行器](engine-invocation-and-native-runner.md) · [引擎执行编排](engine-execution-orchestration.md) · [JavaScript 引擎编排与质量体系](engine-javascript-orchestration-and-quality.md)
- 客户端与输出：[Node/Python 引擎客户端](engine-invocation-and-native-runner-node-python-client.md) · [执行输出与进程存活性支持](execution-output-and-process-liveness-support.md)
- 契约与质量：[契约校验、质量门与校对](contract-validation-quality-gate-and-proofreading.md) · [LLM 与 OpenAI 桥](llm-and-openai-bridges.md)
- 状态与落地：[Wiki 计划应用、覆盖与文档状态](wiki-plan-application-coverage-and-document-state.md) · [清单、锁定与工作区快照](manifest-locking-and-workspace-snapshots.md)
- 宿主与引擎侧：[扩展宿主接口与任务控制](extension-host-interface-and-job-control.md) · [Python 分析运行时](engine-python-analysis-runtime.md) · [构建、部署与验证工具链](build-deployment-and-validation-toolchain.md)
