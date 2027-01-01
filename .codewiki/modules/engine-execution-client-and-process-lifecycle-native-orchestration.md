---
title: 原生引擎编排与严格终态裁决
type: module
source_files:
  - lib/engine/native-run.js
tags: []
generated_by: fsoft-native
fsoft_page: Wiki_generation_and_quality_engine/Engine_orchestration_and_execution/Engine_execution_client_and_process_lifecycle/Engine_execution_client_and_process_lifecycle_native_orchestration.md
---
# 原生引擎编排与严格终态裁决

## 简介

`lib/engine/native-run.js` 是生产通道中「一次完整编译」的编排层，导出核心函数 `runNativeJob` 以及 `noop`、`DEFAULT_ENGINE_ENTRY`、`DEFAULT_UPDATE_OPTIONS`、`DEFAULT_ENGINE_TIMEOUT_MS`。它把一次原生编译的**裁决链**固定成一条直线，确保每一步的结论都不能被后续步骤洗白：

```text
env(doctor + engine-lock) → 增量决议(change-set + 受管状态) → 水合 docs → 引擎(full|update) → 校对/质量门 → 受管状态采集/落锁/站点/孤儿页 → 落地器(写盘/index/基线/提交) → 严格终态合成
```

之所以独立成层，是因为 `index.js`（JobService）已有 4800+ 行，若把 doctor、锁校验、模型桥、`runEngine`、gate、apply 全塞进 tick 里，「终态到底由谁裁决」会再次含糊——0.14.0 修复的正是这一类缺陷（引擎说 done 就报完成，产物没入库也算完成）。本模块**全部依赖注入**：真实实现默认取自 `client.js`、`manifest.js`、`quality-gate.js`、`apply-plan.js`、`llm-bridge.js` 等，测试可替换为假 `runEngine` 搭配真实 gate/apply，从而同时覆盖接线与裁决。

相关模块：[协议客户端与进程树](engine-execution-client-and-process-lifecycle-protocol-client.md)、[执行客户端与进程生命周期](engine-execution-client-and-process-lifecycle.md)、[编排与执行总览](engine-orchestration-and-execution.md)、[Wiki 生成与质量引擎总览](wiki-generation-and-quality-engine.md)。

## 一、模块定位与硬不变量

本模块同时承担「阶段 4：原生引擎一次完整编译编排」与「阶段 5：统一增量」两项职责，核心是**证据驱动的裁决**，而非调用方字面量驱动的流程。

| 编号 | 不变量 | 实现要点 |
| --- | --- | --- |
| I1 | 锁不一致 / 依赖不闭合 → 直接 `failed`，**不跑引擎** | `doctor` 返回 `probe-failed`、`drift`（非仅 upstreamCommit）、`unhealthy` 时提前 `settle` |
| I2 | 引擎 `done` **不能**替代质量门 | `gateNativeOutput` 判 `partial` 时 `gateOutcome` 仍为 `partial` |
| I3 | 落地器 `partial/failed` 时终态不许是 `done` | `finalOutcome = weakest(weakest(engineOutcome, gateOutcome), applyOutcome)` |
| I4 | `failed/cancelled/partial` 一律不推进基线 | `advanceBaselineOk` 要求 `persistState`、非漂移、非状态不完整、engine done、gate 可推进 |
| I5 | 取消是终态 | 引擎/门阶段取消直接返回；落地已完成时不抹掉已发生事实 |
| I6 | 终态强弱只降不升 | `RANK = { cancelled: 0, failed: 1, partial: 2, done: 3 }`，`weakest` 取最弱 |
| I7 | `done` 不许带 blockers；`partial` 必须带 blockers；`failed` 必须带 error | 由 `engineResult()` 强制校验，违反即抛错（接线 bug 必须响） |
| I8 | 唯一出口 `settle()` | 所有分支统一经 `engineResult(base)` 归一化并附现场证据 |

与契约层、质量门、落地器的不变量叠加见 [结果契约与校验](engine-result-contract-validation.md)、[计划应用与输出选择](engine-plan-application-and-output-selection.md)。

## 二、架构与依赖

```mermaid
flowchart TD
  subgraph Entry["入口与依赖注入"]
    CALLER["index.js / JobService"]
    RUN["runNativeJob<br/>native-run.js"]
    DEPS["deps 依赖注入<br/>doctor / runEngine / gate / apply / bridge / probe / collectChangeSet / snapshot / captureSite / proofreadPages / find*Pages"]
  end

  subgraph Env["1 环境与锁"]
    PROBE["probe: runEngine doctor"]
    DOC["doctor + engine-lock<br/>manifest.js"]
  end

  subgraph Inc["1.5 增量决议与输入对齐"]
    CS["collectChangeSet<br/>change-set.js 四路变化"]
    BASE["readCommittedBaseline<br/>_meta.yaml"]
    STATE["native-state<br/>readState / mergeUnconsumed / isUpdateEligible / hydrateDocsDir"]
    SNAP["createWorkspaceSnapshot<br/>临时 commit 不挂 ref"]
  end

  subgraph Exec["2 引擎执行"]
    BRIDGE["startLlmBridge<br/>llm-bridge.js"]
    CLIENT["runEngine<br/>client.js"]
    PY["entry.py 进程树"]
  end

  subgraph Judge["2.9-3.8 证据采集与裁决"]
    ARCHIVE["archiveDocsTree<br/>原始树留档"]
    GATE["gateNativeOutput<br/>quality-gate.js"]
    PROOF["proofreadPages<br/>语义校对死链"]
    CAP["captureDocsDir + findGraphComponentDrift<br/>受管状态采集与漂移检测"]
    EXTRA["buildLockBody / captureSite / find*Pages<br/>落锁 / TechDocs / 孤儿与残留页"]
  end

  subgraph Apply["4-5 落地与收尾"]
    APPLY["applyNativeOutput<br/>apply-plan.js<br/>写盘 → cw index → 基线 → 提交"]
    SETTLE["settle: engineResult<br/>严格最弱终态"]
  end

  CALLER --> RUN
  DEPS -.-> RUN
  RUN --> PROBE --> DOC
  DOC -->|"probe-failed / drift / unhealthy"| SETTLE
  DOC -->|"match / absent / upstreamOnlyDrift"| CS
  CS --> BASE --> STATE
  STATE -->|"update 决议"| SNAP
  STATE -->|"hydration 失败 → full"| BRIDGE
  SNAP --> BRIDGE --> CLIENT --> PY
  PY -->|"result + 进度帧"| ARCHIVE
  ARCHIVE --> GATE
  GATE -->|"死链源页"| PROOF
  PROOF -->|"改写后重新判门"| GATE
  GATE --> CAP --> EXTRA --> APPLY
  APPLY --> SETTLE --> CALLER
```

### 依赖关系说明

| 依赖 | 来源文件 | 在本模块中的用途 |
| --- | --- | --- |
| `engineResult` / `engineError` / `engineProgress` | [结果契约与校验](engine-result-contract-validation.md) | 统一出口的硬不变量校验、错误码归一、合法阶段名校验 |
| `runEngine`（真实实现） | [协议客户端与进程生命周期](engine-execution-client-and-process-lifecycle-protocol-client.md) | 执行 `doctor` / `generate` / `update` 动作与进程树终止 |
| `doctor` / `buildLockBody` / `ENGINE_LOCK_REL` | [引擎清单、原生状态与工作区快照](engine-manifest-native-state-and-workspace-snapshots.md) | 环境指纹与锁校验、首次落锁写集项 |
| `gateNativeOutput` / `toContractBlockers` / `readCommittedBaseline` | [文档质量与映射](engine-documentation-quality-and-mapping.md) | 产物质量门、阻塞原因翻成契约 kind、读已提交基线 |
| `applyNativeOutput` / `find*Pages` / `isArticleProductPath` | [计划应用与输出选择](engine-plan-application-and-output-selection.md) | 原子落地、孤儿/残留页清理、正式文章计数口径 |
| `startLlmBridge` | [LLM 与 OpenAI 桥](engine-llm-and-openai-bridges.md) | 本地 OpenAI 兼容代理，占位 key 不进日志，按阶段选 effort |
| `collectChangeSet` | [共享平台与 Wiki 领域基础](wiki-article-change-set-and-job-state-helpers.md) | 四路变化集（committed/staged/unstaged/untracked） |
| `createWorkspaceSnapshot` | [引擎清单、原生状态与工作区快照](engine-manifest-native-state-and-workspace-snapshots.md) | 将未提交改动合成不挂 ref 的临时 commit |
| `native-state.js` | [引擎清单、原生状态与工作区快照](engine-manifest-native-state-and-workspace-snapshots.md) | 受管状态水合、采集、账本合并、`unconsumed` 携带 |
| `startLlmBridge` / `proofreadPages` / `captureSite` | [文档质量与映射](engine-documentation-quality-and-mapping.md) | 通道熔断、语义校对、TechDocs 站点导出 |
| Python 入口 `entry.py` | [Fsoft 引擎 Python 运行时](fsoft-engine-python-runtime.md) | `DEFAULT_ENGINE_ENTRY` 指向 `lib/engine/python/entry.py` |

配置与部署产物：`package.json`（`type: module`，Node >= 24.9.0，导出 `client`）、`cordis.patch.yml`（配置命名空间 `codewiki`，关键项 `batchProvider`、`batchModel`、`fallback*`、`articleLanguage`、`techdocs`、`nativeEngineTimeoutMs` 默认 180 分钟）、`tools/fsoft-engine/setup-env.sh`（`--no-deps` 安装冻结快照 + `pip check` + grammar 预下载 + import 冒烟，供 `doctor` 的 `unhealthy` 建议引用）。

## 三、入口参数与关键常量

### 导出常量

| 常量 | 值 | 说明 |
| --- | --- | --- |
| `DEFAULT_ENGINE_ENTRY` | `path.join(here, 'python', 'entry.py')` | 原生引擎 Python 入口绝对路径 |
| `DEFAULT_UPDATE_OPTIONS` | `Object.freeze({ rung: '3' })` | 显式组件级增量档位；不依赖引擎内部默认，保证测试可断言调用方要求了组件级增量 |
| `DEFAULT_ENGINE_TIMEOUT_MS` | `180 * 60 * 1000` | 3 小时上限。实测 `job-mvt1mrvu-6` 分阶段耗时约 174 分钟（articles 66.0 + crosscut 10.0 + review 68.9 + queued 29.2 分钟），45 分钟预算低于物理耗时；超时由 `client.js` 的 partial 抢救路径保住已写文章 |

### `runNativeJob` 参数

| 参数 | 默认 | 作用 |
| --- | --- | --- |
| `repoRoot` | 必填 | 仓库根绝对路径，缺失直接抛 `runNativeJob: 需要 repoRoot` |
| `scope` | `'full'` | `'full'` / `'stale'` / `'auto'`；决定 `explicitFull` 与 `wantsIncremental` |
| `kind` | `null` | 任务 kind（`'full'` / `'stale'`），与 `scope` 共同参与增量决议 |
| `requestId` | `'native-<timestamp36>'` | 协议 requestId，随结果返回 |
| `signal` | `null` | 取消信号，透传给 `runEngine` 终止受管进程树 |
| `timeoutMs` | `DEFAULT_ENGINE_TIMEOUT_MS` | 单次引擎超时；doctor 探测取 `Math.min(timeoutMs, 120000)` |
| `requireCommittedInput` | `true` | 传给质量门，要求已提交输入 |
| `docsDir` | `null` | 引擎产物目录；增量必须提供独立目录，否则回退全量 |
| `language` | `''` | 文章书写语言，非空时下发给引擎 payload |
| `requestLimit` | `0` | 单模块写作 LLM 请求上限，>0 才下发 |
| `emptyStreakLimit` | `3` | 连续空产出熔断阈值，桥与引擎侧必须取同一个值 |
| `resume` | `false` | 现场续跑：存在 Python 冻结的增量计划时保留现场不水合 |
| `rawTreeRoot` | `null` | 原始树留档根（仓库外），缺省不留档 |
| `techdocsDir` | `null` | TechDocs 站点输出目录（仓库外），缺省不导出 |
| `deps` | `{}` | 依赖注入（含 `doctor`、`runEngine`、`gate`、`apply`、`bridge`、`probe`、`collectChangeSet`、`snapshot`、`captureSite`、`proofreadPages`、`chat`、`updateOptions`、`applyDeps`、`engineFor`、`config`、`stateDir` 等） |
| `onProgress` / `onLog` | `noop` | 进度帧与日志回调，阶段名异常时不吞异常 |

## 四、完整执行流程

```mermaid
flowchart TD
  S0["入口: settle 定义 + 提交前取消检查"] --> S1["1 env: progress('env',3) → probe → doctor"]
  S1 --> D1{"lockStatus?"}
  D1 -->|"probe-failed 或 probeError"| E1["failed: engine-missing<br/>不跑引擎"]
  D1 -->|"drift 且非仅 upstreamCommit"| E2["failed: engine-deps<br/>锁不一致"]
  D1 -->|"unhealthy"| E3["failed: engine-deps<br/>pip check 不闭合"]
  D1 -->|"match / absent / upstreamOnlyDrift"| S15["1.5 增量决议"]

  S15 --> C1["readCommittedBaseline + collectChangeSet<br/>mergeUnconsumed"]
  C1 --> C2{"wantsIncremental 且 rung≠0?"}
  C2 -->|"否"| FULL["resolution = full"]
  C2 -->|"是"| C3{"changeSet.ok / baseCommit / docsDir / isUpdateEligible?"}
  C3 -->|"全部成立"| UPD["resolution = update"]
  C3 -->|"任一不成立"| FULL
  UPD --> R1{"resume 且 hasFrozenLeafPlan?"}
  R1 -->|"是"| KEEP["保留现场 effectiveResume=true"]
  R1 -->|"否"| H1["hydrateDocsDir → staleDocPages 清退<br/>findMissingModuleDocs + overviewStaleLinks"]
  H1 --> L1{"缺页/陈链与上一轮相同且无源码变化?"}
  L1 -->|"是"| KEEP2["记录 missingRepair 凭据，本轮不重复全量"]
  L1 -->|"否，有缺口"| FULL
  L1 -->|"否，无缺口"| UPD
  H1 -->|"水合为空或异常"| FULL

  FULL --> S19["1.9 工作区快照"]
  KEEP --> S19
  KEEP2 --> S19
  UPD --> S19
  S19 --> S2["2 startLlmBridge → runEngine(generate|update)"]
  S2 --> EC{"engineOutcome?"}
  EC -->|"cancelled"| CANCEL["cancelled 终态"]
  EC -->|"failed"| FAIL["failed 终态"]
  EC -->|"done / partial"| S29["2.9 archiveDocsTree 原始树留档"]
  S29 --> S26["2.6 gateNativeOutput → deadLinkSources → proofreadPages → 重新判门"]
  S26 --> S35["3.5 captureDocsDir + findGraphComponentDrift<br/>决定 persistState"]
  S35 --> S36["3.6 首次/升级落锁进写集"]
  S36 --> S38["3.8 TechDocs 站点读回进写集"]
  S38 --> S37["3.7 孤儿页/残留页/旧模块页/废弃 concepts 页"]
  S37 --> S4["4 applyNativeOutput 原子落地"]
  S4 --> S5["5 严格合成终态（weakest + blockers 归一）"]
```

### 阶段 0：统一出口 `settle`

`settle(patch)` 是所有分支的唯一出口，调用 `engineResult(base)` 让硬不变量生效，并附带现场证据：

- 契约字段：`outcome`、`stage`、`blockers`、`error`、`writtenCount`、`failedCount`、`keptCount`、`removedCount`、`unmappedCount`、`updateOutcome`、`engine`、`usage`、`startedAt`、`finishedAt`。
- 三个基线事实分开记，不互相冒充：`baselineEligible`（本轮裁决许可）、`baselineAdvanced`（落地器事实）、`deliveryComplete`（由外层按 stage+blockers 判，本模块不产出）。兼容字段 `canAdvanceBaseline` 取 `baselineAdvanced`。
- 现场证据：`requestId`、`artifacts`、`incremental`、`gate`、`apply`、`engineLock`、`notes`，以及 429 限流证据 `rateLimited`、`rateLimitFailures`、`rateLimitRetryAfterMs`、`rateLimitMessage`、`rateLimitChannelRejection`。
- `settle` 定义在 `let result` 之前，早退分支不读取 `result`（避免 TDZ `ReferenceError`）；`keptCount/removedCount/unmappedCount` 只认显式传入值，最终成功路径显式传引擎自报值。

### 阶段 1：环境与锁校验

进度帧 `progress('env', 3, '校验引擎环境与依赖锁定')`，`engineProgress` 对非法阶段名直接抛错，不吞异常（0.17.32 曾因把校对帧写成契约外 `'proofread'` 被静默丢弃，导致面板「校对」格永不点亮）。

真实 `probe` 通过 `runEngineImpl` 执行一次 `action: 'doctor'`（`requestId: <rid>-doctor`，超时不超过 120s），把 `res.engine` 翻成 `manifest.js` 需要的 `version`、`pythonVersion`、`pipCheck`；若 `res.outcome === 'failed'`，记录 `probeError` 以防 doctor 把「引擎坏了」误判为「版本不明」。

| `lockStatus` | 处理 |
| --- | --- |
| `probe-failed` 或 `probeError` | `failed` / `engine-missing`，不降级去跑旧实现 |
| `drift`（仅 `upstreamCommit` 一项） | 放行；声明随插件升级变化，不代表运行现场变化；本轮落地时重写锁 |
| `drift`（其它字段） | `failed` / `engine-deps`，提示删除 `.codewiki/engine-lock.json` 后重跑 |
| `unhealthy` | `failed` / `engine-deps`，不重试、不装包、不绕过 `pip check` |
| `absent` | 放行；**不在 doctor 阶段写锁**，避免 `.codewiki/` 早于 `cw init` 存在而被落地器判成 `wiki-missing` 半截库 |

### 阶段 1.5：增量决议（证据驱动）

决议回答三个问题，全部用可查事实：

1. **变化是什么**：`readCommittedBaseline` 读 `_meta.yaml` 的 `last_compiled_commit`，`collectChangeSet` 采集四路变化，`nativeState.mergeUnconsumed` 合并上一轮 `unconsumed` 账本（本轮 `committed` 才算消化；git 已看不见的死条目丢弃，避免永久携带导致 idle 永不成立），产出 `effectiveChanges`、`consumedNow`、`dropped`、`carried`。
2. **能不能增量**：`explicitFull = scope === 'full' || kind === 'full'`；`wantsIncremental` 为真时检查 `rung !== '0'`、变化集可信、基线可达、有独立 `docsDir`、`nativeState.isUpdateEligible`（必需状态文档、依赖图、`forceFullReason`、引擎版本、基线一致性）。任一不成立 → `resolution = full` 并记 `fallbackReason`。`rung=0` 是用户显式选档，用 `rungLegacyFull` 与降级区分，不挂 `incremental-fallback` blocker。
3. **消费成立吗**：只有引擎 `updateOutcome=incremental`（或 `no_change`）且 gate/apply 全 done，才推进基线；`full_fallback`、`detector_failure`、gate partial 一律不推进。

```mermaid
flowchart TD
  A["wantsIncremental?"] -->|"否"| F["full"]
  A -->|"是"| B{"rung === '0'?"}
  B -->|"是"| F0["full: rungLegacyFull<br/>不挂 incremental-fallback"]
  B -->|"否"| C{"changeSet.ok / baseCommit / docsDir / isUpdateEligible?"}
  C -->|"否"| F1["full + fallbackReason"]
  C -->|"是"| U["update"]
  U --> D{"resume 且 hasFrozenLeafPlan?"}
  D -->|"是"| R["保留现场，跳过水合与预检"]
  D -->|"否"| E["hydrateDocsDir"]
  E -->|"空或异常"| F2["full: 水合失败"]
  E --> G["staleDocPages 清退陈页<br/>重新收集 pages"]
  G --> H{"findMissingModuleDocs 或 overviewStaleLinks?"}
  H -->|"无"| U2["维持 update"]
  H -->|"有，且与上轮同树同缺口且无新源码变化"| N["不重复全量<br/>写 missingRepair 凭据<br/>仍如实判 partial"]
  H -->|"有，新缺口"| F3["full 修复<br/>删 overview 陈链 / 转全量补缺页"]
  H -->|"缺口已补齐"| CLR["pendingMissingRepair = null"]
```

**水合后完整性预检的要点**：

- `module_tree.json` 为 `SyntaxError` 时直接 `failed` / `engine-output`（与 3.7 孤儿页扫描口径一致：ENOENT 才吞，JSON 损坏必须抛）；其它 errno 仅记 note「未执行」，不假装检查过。
- `staleDocPages` 清退不属于当前模块树的旧页副本，清退后必须重新收集 `pages` 再做缺页判定。
- `overviewStaleLinks` 检测指向已消失页面的陈链；上游 `reusable_overview()` 只判空页/未完成 preamble，陈链会被每轮复用而永不重建，因此删除 `overview.md` 并转全量重建。
- 收敛机制：`missingRepair` 凭据记录 `baseCommit`、`modules`、`overviewLinks`、`attempts`；同一已提交基线、同一批缺口、且 `merged.effectiveChanges.length === 0` 时不再重复几十分钟的全量修复，仍如实计入终态 partial，强制重试需 `scope=full`。

进度帧：决议后 `progress('graph', 10, ...)`；启动引擎前 `progress('graph', 12, ...)`。

### 阶段 1.9：工作区快照与账本对齐

FSoft 只从 `<old_commit>..<new_commit>` 取 diff，但读的是工作区文件，于是「文章反映工作区、账却指向 HEAD」会把未提交改动在下一轮当成已消化。当 `changeSet.ok` 且 `staged+unstaged+untracked > 0` 且 `deps.snapshot !== false` 时调用 `createWorkspaceSnapshot`：用独立 `GIT_INDEX_FILE` 造一个含全部改动的临时 commit（不挂任何 ref），`consumedCommit` 指向它；快照失败只记 note 并退回 HEAD，不升级为编译失败。

`baseCommit`（增量起点）与 `consumedCommit`（本轮产物对应的内容状态）严格分开命名；两者都写进 `inc` 现场证据。

### 阶段 2：模型桥与引擎调用

1. `bridgeImpl` 建立本地 OpenAI 兼容通道，占位 key 每次随机、只在进程环境里传递、绝不进日志；`emptyStreakLimit` 同时下发给桥与引擎，避免两侧阈值不一致产生「桥已拒绝、引擎仍认为健康」的窗口。桥失败 → `failed` / `engine-model`（stage `cluster`）。
2. `action = resolution === UPDATE ? 'update' : 'generate'`，两者不可互换（空目录上 `update` 会走 `missing_page` 全量重建；带旧状态的目录上 `generate` 会覆盖旧图却按全量记账）。
3. payload 下发：`repoPath`、`docsDir`、`language`、`requestLimit`、`emptyStreakLimit`、`commitId: consumedCommit`、`techdocsDir`；增量时下发 `resume: effectiveResume` 与 `updateOptions: { ...DEFAULT_UPDATE_OPTIONS, ...deps.updateOptions, extra: { resume } }`。
4. `onProgress` 直接透出引擎进度帧并同步调用 `bridge.setStage(p.stage)`，桥据此选 `reasoningEffort`；异常不吞。`onLog` 标记 `phase: 'engine'`。
5. `finally` 中先取 `bridge.stats()` 再 `await bridge.close()`（先关桥会让还在读流的引擎拿到 502）；统计取不到或关不掉大声失败。`engineOutcome` 为 `cancelled`/`failed` 时直接 `settle`，并带 `engineEvidence` 与 `inc.updateOutcome`。

### 阶段 2.9 / 2.6：原始树留档、语义校对与质量门

- **原始树留档**：`nativeState.archiveDocsTree` 把 `outDocsDir` 整棵树复制到仓库外 `rawTreeRoot/<rid>`（防止 `.codewiki/` 被 `cw index` 收成第二份文章或污染 git 状态），留档失败只记 note，不影响终态。与引擎自报的 `artifacts.rawTreeDir`（仅指向 `module_tree.json`）语义不同。
- **质量门**：`runGate()` 调用 `gateNativeOutput`，传 `requireCommittedInput`、有快照时传 `consumedInputCommit: snapshot.sha`、有 `changeSet.headCommit` 时传 `inputCommit`（编译期间 HEAD 若只因 wiki 产物提交而前进，源码树未变则放行）。门异常 → `failed` / `engine-output`。
- **语义校对**：只对门报出的 `deadLinkSources(report.defects ?? report.problems)` 源页调用 `proofreadPages`（修正文而非放宽判据）；有改写则重新 `runGate()`。校对异常只记 note，门照旧如实上报死链。
- 若 `report.baseline.consumedInput.paths` 非空，记 note 明示本轮吞下的未提交改动路径与快照 sha。门后取消 → `cancelled`（未落盘）。

### 阶段 3.5：跨轮受管状态采集与图漂移检测

采集点位于「gate 之后、apply 之前」，通过 `extraFiles` 与文章共享 pre-image、同批回滚、同批提交、同事务落库。

| 条件 | 行为 |
| --- | --- |
| `noChangeDrift`（`findGraphComponentDrift` 检出引擎报 `no_change` 但依赖图内组件确有差异） | 只写一条 `forceFullReason` 凭据到 `state.json`，不碰被污染的 `_native-state/docs/`，下一轮 `isUpdateEligible` 强制全量 |
| `idleRound`（`update` + `no_change` + 无有效变化 + 无 `unconsumed`） | 沿用上一轮受管状态，不重写图/树/metadata/update_record/state.json |
| `engineOutcome === 'done' && report.canAdvanceBaseline === true` | `captureDocsDir` 采集受管状态；缺项则 `stateIncomplete = true`、保留旧状态并加 `quality-gate` blocker；否则 `buildStatePayload` + `stateFileItem` 进写集（与上一轮 `stateFingerprint` 相同时复用原文以保持提交干净） |
| 其它（partial / failed / 未过门） | 保留基线受管状态，仅交付已写文章，基线不推进 |

`findGraphComponentDrift` 按上游 `graph_diff.py` 口径比对组件指纹：读取 `temp/dependency_graphs/*.json`（排除 `.prev.json`），对每个组件计算 `bodyHash = sha1(normalize_body(doc + '\n' + source_code))`（`\s+` 压成单空格）与 `signature = { name, parameters, base_classes }`、`depends_on` 集合；只对 `effectiveChanges` 中文件报告指纹差异，纯顶层 import/注释/格式改动不误判为污染。

`entryMode = 'keep'`：入口 `CodeWiki.md` 由人工维护，apply 侧保护不覆盖。

### 阶段 3.6 / 3.8 / 3.7：附加写集与清理集

| 段 | 来源与处理 | 失败策略 |
| --- | --- | --- |
| 3.6 首次落锁 | `lockStatus === 'absent' || upstreamOnlyDrift` 且非 `idleRound` 时把 `buildLockBody(doc.current)` 作为 `ENGINE_LOCK_REL` 写集项，与产物同事务 | 正文构造失败记 note，不拖垮编译 |
| 3.8 TechDocs 站点 | `captureSite({ siteDir: techdocsDir, destDir: TECHDOCS_DIR })` 读回仓库外站点到 `.codewiki/_techdocs/`；无变化轮跳过 | 站点为附加产物，读回失败只记 note |
| 3.7 孤儿与残留页 | `keepPages` 取本轮 `report.articles`、`report.rendered`、`report.entry.path`；依次跑 `findOrphanPages`（source_files 全失效）、`findStaleModulePages`、`findSupersededLegacyPages`（需读本轮 `module_tree.json`，ENOENT 跳过、JSON 损坏抛错）、`findDeprecatedConceptPages`（`concepts/` 废弃目录） | 扫描失败记 note，不清理；清理一律走落地器 `deleteFiles` 而非直接 `rm`，保证可回滚、同事务、进同一 commit |

### 阶段 4：落地器调用

`progress('index', 95, '写入 wiki、建索引、推进基线、自动提交')` 后调用 `applyNativeOutput`，关键传参：

- `advanceBaseline: advanceBaselineOk`（显式布尔，避免 `null` 回退到 `report.canAdvanceBaseline` 把 `no_change` 轮刷成可推进）。
- `entryMode: 'keep'`、`noChanges: idleRound`、`extraFiles: stateFiles`、`deleteFiles`、`pruneRoots`（仅 `persistState` 时裁剪 `<stateDir>/docs`，有站点产出时裁剪 `TECHDOCS_DIR`）、`deps: deps.applyDeps ?? {}`。
- 异常 → `failed` / `engine-output`（stage `index`）。
- 落地后把桥统计写入 notes：`emptyResponses/bridgeRequests` 空产出提示、`tripped` 熔断提示（解释后续请求减少与叶子未写成的原因）。

### 阶段 5：严格合成终态

```mermaid
sequenceDiagram
  participant R as runNativeJob
  participant E as runEngine
  participant B as llm-bridge
  participant G as gateNativeOutput
  participant P as proofreadPages
  participant A as applyNativeOutput

  R->>G: 首次判门(docsDir, consumedInputCommit, inputCommit)
  G-->>R: report(defects, articles, rendered, canAdvanceBaseline)
  alt 存在死链源页且未取消
    R->>P: proofreadPages(docsDir, sources, chat, signal)
    P-->>R: changed / failed / notes
    opt changed 非空
      R->>G: 重新判门
      G-->>R: report(更新后)
    end
  end
  R->>A: applyNativeOutput(report, advanceBaselineOk, extraFiles, deleteFiles)
  A-->>R: applyRes(applied, outcome, baseline, commit, rolledBack)
  Note over R: weakest(engineOutcome, gateOutcome, applyOutcome)<br/>合并 result.blockers + toContractBlockers(report) + applyBlockersOf(applyRes)<br/>stateIncomplete / noChangeDrift / degradedToFull 追加 blocker<br/>done 带 blockers → 降 partial；partial 无 blockers → 补 quality-gate
  R-->>R: settle(engineResult(base))
```

终态合成细节：

1. **取消与落地事实**：`signal?.aborted && applyRes?.applied !== true` 才报 `cancelled`；落地器不接 signal，若事务已跑完且 `applied === true`，按真实结果收尾，仅把「取消来晚了」记进 notes，避免把已提交/已推进基线的轮次报成未落地。
2. **状态不完整升级**：`stateIncomplete` 且 `gateOutcome === 'done'` 时把 `gateOutcome` 降为 `partial`，并追加 `quality-gate` blocker。
3. **漂移阻断**：`noChangeDrift` 追加 `incremental-fallback` blocker，明示基线未推进、下一轮强制全量。
4. **增量降级可见性**：`degradedToFull = !rungLegacyFull && wantsIncremental && resolution === FULL && Boolean(fallbackReason)`；`engineRolledBack = resolution === UPDATE && updateOutcome ∉ {incremental, no_change}`。仅在 `finalOutcome !== 'done'` 时追加 `incremental-fallback` blocker——产物完整时降级只进 notes，避免「每次都 full_fallback」的仓库永远绿不了、基线永远不推进。
5. **done 自洽**：`finalOutcome === 'done' && blockers.length` 时宁可降 `partial` 也不掩盖；`partial` 无 blockers 时补一条 `quality-gate` blocker 以满足 `engineResult` 不变量。
6. **计数口径**：`writtenCount` 只数 `applyRes.written` 中满足 `isArticleProductPath` 的正式文章 `.md`（不含 `_native-state` 底稿/图/json/入口），与提交信息同一口径，绝不拿引擎自报值洗白整批回滚；`keptCount/removedCount/unmappedCount` 直接取引擎自报值（由 `entry.py:_counts_of` 从 `update_record` 算出），不与落地器 `deleted` 混用。
7. **阶段**：`applyRes?.baseline?.advanced ? 'commit' : 'index'`；`applyRes.applied` 时 `progress(..., 99, '收尾')`。
8. **锁说明**：`lockStatus === 'absent'` 时按 `applyRes.written.includes(ENGINE_LOCK_REL)` 说明锁是否已入库，避免调用方误以为 done 就等于锁已落盘。

## 五、返回结果结构

`runNativeJob` 返回经 `engineResult()` 归一化的 `EngineResult` 扩展对象：

| 字段组 | 关键字段 | 来源 |
| --- | --- | --- |
| 契约主体 | `outcome`、`stage`、`blockers`、`error`、`writtenCount`、`failedCount`、`keptCount`、`removedCount`、`unmappedCount`、`updateOutcome`、`engine`、`usage`、`startedAt`、`finishedAt` | `settle` → `engineResult` |
| 基线事实 | `baselineEligible`、`baselineAdvanced`、`canAdvanceBaseline` | 本轮裁决 / 落地器事实 |
| 现场证据 | `incremental`（`resolution`、`requestedScope`、`explicitFull`、`baseCommit`、`headCommit`、`changeSetState`、`changeSetOk`、`changes`、`changeCount`、`unconsumed`、`consumedNow`、`dropped`、`carried`、`hydrated`、`retained`、`stateMissing`、`fallbackReason`、`updateOutcome`、`stateDir`、`workspaceSnapshot`、`consumedCommit`、`stateCaptured`、`statePersisted`）、`notes` | 增量决议与采集各段 |
| 质量门 | `gate.outcome`、`writable`、`canAdvanceBaseline`、`baselineEligible`、`stateCaptured`、`stateMissing`、`counts`、`articles[]`（逐篇 `wikiPath/source/type/action/defects/degradations`） | `gateNativeOutput` |
| 落地器 | `apply.outcome`、`applied`、`rolledBack`、`written`、`deleted`、`pruned`、`index`、`baseline`、`commit` | `applyNativeOutput` |
| 产物 | `artifacts.docsDir`、`rawTreeDir`、`updateRecord`、`rawTree`、`rawTreeFiles`、`techdocsDir`、`techdocsFiles` | 引擎自报 + 原始树留档 + 站点导出 |
| 限流 | `rateLimited`、`rateLimitFailures`、`rateLimitRetryAfterMs`、`rateLimitMessage`、`rateLimitChannelRejection` | `bridge.stats()` |
| 环境锁 | `engineLock: { status, diffs }` | `doctor` |

`incremental` 在所有分支都随结果返回，失败时也能看出「这一轮本来打算增量、卡在哪一步」；`gate.articles` 逐篇明细让面板的「已写/失败」来自真实产物清单而非引擎自报计数猜测。

## 六、关键设计决策与排障要点

| 主题 | 决策 | 理由 |
| --- | --- | --- |
| 锁写入时机 | 首次落锁进 `extraFiles`，与产物同事务 | 直接写盘会让 `.codewiki/` 早于 `cw init` 存在，落地器判 `wiki-missing`；apply 后写盘会留下 `?? .codewiki/engine-lock.json` 脏文件 |
| 进度帧异常 | `onProgress` 不吞异常 | 契约阶段名错误是编程错误，吞掉会让面板某格永不点亮而测试全绿 |
| 关闭模型桥顺序 | 引擎退出后取 stats 再 close | 先关桥会让仍在读流的引擎拿到 502 |
| 空产出与熔断 | 桥与引擎共用 `emptyStreakLimit` | 阈值不同会出现「引擎认为健康、桥已全部拒绝」的窗口，期间请求以 APIError 记账像上游故障 |
| 原始树留档 | 放仓库外，失败只记 note | 事实来源必须在采集/映射/裁剪消费之前保留；放进仓库会污染 git 与索引 |
| 无变化轮 | `idleRound` 不写状态、不落锁、不导出站点、不推进基线 | 避免每次状态查询制造纯改动 wiki 提交 |
| 超时预算 | 180 分钟默认 | 低于实测 174 分钟会让中等仓库在 articles 阶段刚开头被砍掉，重试无意义 |
| 环境修复 | 按 `tools/fsoft-engine/setup-env.sh` 重建独立 venv | 冻结快照 `--no-deps` 安装 + `pip check` + grammar 预下载 + import 冒烟，解决 `ResolutionImpossible` 与离线图阶段失败 |

## 七、与其他文档的关联

- 上游调用方与任务队列、取消信号、进度视图：[命令与任务入口](extension-command-and-job-entrypoints.md)、[UI 面板](codewiki-ui-panel.md)
- 协议帧、进程树终止、超时与静默检测：[协议客户端与进程生命周期](engine-execution-client-and-process-lifecycle-protocol-client.md)
- 契约校验与 blocker 词表：[结果契约与校验](engine-result-contract-validation.md)
- 环境与锁、受管状态、工作区快照：[引擎清单、原生状态与工作区快照](engine-manifest-native-state-and-workspace-snapshots.md)
- 质量门、映射、校对、TechDocs：[文档质量与映射](engine-documentation-quality-and-mapping.md)
- 落地事务、基线推进、孤儿页判据：[计划应用与输出选择](engine-plan-application-and-output-selection.md)
- 模型桥熔断与阶段 effort：[LLM 与 OpenAI 桥](engine-llm-and-openai-bridges.md)
- Python 入口与增量计划：[Fsoft 引擎 Python 运行时](fsoft-engine-python-runtime.md)
- 配置、补丁与构建环境：[共享平台与 Wiki 领域基础](shared-platform-and-wiki-domain-foundation.md)
