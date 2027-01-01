---
title: 原生编译编排与严格终态裁决
type: module
source_files:
  - lib/engine/native-run.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Production_and_FSoft_Engine_Runtime/FSoft_Engine_JS_Runtime/Native_Runtime_Lifecycle_and_Snapshot_State/Native_Runtime_Lifecycle_and_Snapshot_State_orchestration.md
---
# 原生编译编排与严格终态裁决

本页文档化 `lib/engine/native-run.js` 中的 `runNativeJob` —— `@ikliml666/dsh-codewiki` 插件 FSoft 原生引擎通道的**一次完整编译编排器**（阶段 4 生产通道、阶段 5 统一增量）。它属于 [Native_Runtime_Lifecycle_and_Snapshot_State](native-runtime-lifecycle-and-snapshot-state.md) 的子模块，聚焦「裁决链如何被固定成一条直线、每一步的证据如何不被下一步洗白」。

## 为什么单独抽出这一层

`index.js` 的 `JobService` 已有 4800+ 行，如果把 `doctor` / 锁校验 / 模型桥 / `runEngine` / `gate` / `apply` 全部塞进任务 tick，「终态到底由谁裁决」会再次含糊。0.14.0 花一整轮修复的缺陷正是这一类：**引擎说 `done` 就 `done`，产物没入库也报完成**。因此 `native-run.js` 只做一件事——把一次编译的裁决链固定为：

```text
env(doctor + engine-lock)
  → 增量决议(change-set + 受管状态) → 水合 docs
  → 工作区快照 → graph/cluster/articles(引擎)
  → validate(质量门) → index/baseline/commit(落地器)
  → 严格合成终态
```

全部依赖注入：真实实现默认取自 `client.js`、`manifest.js`、`quality-gate.js`、`apply-plan.js`、`llm-bridge.js` 等；测试可替换为假 `runEngine` 搭配真实 `gate` / `apply`，从而同时覆盖接线与裁决。

### 硬不变量

这些不变量与 [Engine_Entrypoint,_Result_Contract,_and_Output](engine-entrypoint-result-contract-and-output.md) 的 `contract.js`、[Native_Output_Application_and_Quality_Gate](native-output-application-and-quality-gate.md) 的 `quality-gate.js` / `apply-plan.js` 叠加生效：

1. 锁不一致 / 依赖不闭合 / 探测失败 → 直接 `failed`，**不跑引擎**；跑出来的产物不可信，且「先跑再发现环境漂了」会让用户看到一堆无意义的失败文章。
2. 引擎 `done` **不能**替代质量门：门说 `partial`，终态就是 `partial`。
3. 落地器说 `partial` / `failed`，终态不许是 `done`：产物没入库就是没交付。
4. `failed` / `cancelled` / `partial` 一律不推进基线、不改写受管状态：未完整消化的变化留到下一轮。已写出的合格文章可以保留，但不能据此把整批变化记为已消费。
5. 取消是终态：取消后不再 gate / apply，也不覆盖已写好的终态；若落地事务已完成则按真实结果收尾。
6. `done` 不许带 `blockers`；若三者都 `done` 却仍有阻塞原因，宁可降级为 `partial`。
7. 终态强弱由 `RANK = { cancelled: 0, failed: 1, partial: 2, done: 3 }` 与 `weakest(a, b)` 合成，只允许单调变弱，绝不允许被后续步骤提升。

## 导出常量与入口参数

| 导出 | 值 / 定义 | 说明 |
| --- | --- | --- |
| `DEFAULT_ENGINE_ENTRY` | `path.join(here, 'python', 'entry.py')` | Python 侧引擎入口的缺省路径 |
| `DEFAULT_UPDATE_OPTIONS` | `Object.freeze({ rung: '3' })` | 传给 FSoft `_update_options()` 的组件级增量档位；显式给出而非依赖引擎内部默认，防止上游改默认值造成增量语义静默漂移，并让测试中的 `logCall` 能断言「确实要求了组件级增量」 |
| `DEFAULT_ENGINE_TIMEOUT_MS` | `180 * 60 * 1000`（3 小时） | 单次编译上限。真机 `job-mvt1mrvu-6` 实测约 174 分钟（articles 66.0 + crosscut 10.0 + review 68.9 + queued 29.2），45 分钟预算会在阶段 3 刚开头就被砍掉；超时后由 `client.js` 的 `writtenCount > 0` 抢救路径按 `partial` 交付 |
| `RESOLUTION` | `{ FULL: 'full', UPDATE: 'update' }` | 增量决议结论；**变化集为空不是跳过引擎的理由**——FSoft 用图 diff 判定「有没有变」，插件只用 change-set 判定「增量可不可信」 |

`runNativeJob({ ... } = {})` 返回 `Promise<object>`，形如 `EngineResult` 并附加 `apply` / `gate` / `engine` 现场证据。

| 参数 | 默认值 | 作用 |
| --- | --- | --- |
| `repoRoot` | 必填 | 仓库根（绝对路径）；缺失即抛 `runNativeJob: 需要 repoRoot` |
| `scope` | `'full'` | `full` / `stale` / `auto`；`full` 决定 `generate` |
| `kind` | `null` | 任务 kind（`'full'` / `'stale'`） |
| `requestId` | `native-<timestamp36>` | 协议 requestId |
| `signal` | `null` | 取消信号，透传给 `runEngine` 终止受管子进程树 |
| `timeoutMs` | `180 * 60 * 1000` | 引擎单次超时 |
| `requireCommittedInput` | `true` | 透传质量门，是否要求已提交输入 |
| `docsDir` | `null` | 引擎产物目录；缺省落到临时目录；**增量必须给独立目录** |
| `language` | `''` | 文章书写语言；非空时下发到引擎 payload |
| `requestLimit` | `0` | 单模块写作 LLM 请求上限（插件设置默认 300）；仅 `> 0` 下发 |
| `emptyStreakLimit` | `3` | 连续空产出熔断阈值（0 关闭）；桥与引擎两侧必须取同一个值，否则会出现「引擎认为通道健康、桥已全部拒绝」的窗口 |
| `resume` | `false` | 现场续跑：检测 Python 冻结的增量计划时跳过水合与清页 |
| `rawTreeRoot` | `null` | 原始树留档根（仓库外；缺省不留档），按 `rid` 分目录 |
| `techdocsDir` | `null` | TechDocs 站点输出目录（仓库外；缺省不导出） |
| `deps` | `{}` | 依赖注入（见下表） |
| `onProgress` | `noop` | 进度帧回调，接收 `engineProgress` 归一化结果 |
| `onLog` | `noop` | 日志回调，带 `phase` 标记（`doctor` / `bridge` / `engine`） |

### 依赖注入点

| `deps` 键 | 真实实现 | 用途 |
| --- | --- | --- |
| `doctor` | `manifest.js::doctor` | 环境指纹与锁比对 |
| `config` | `{}` | 提供 `engineRoot`、`upstreamCommit`、`batchProvider`、`batchModel`、`batchReasoningEffort`、`effortByStage`、`engine` |
| `engineFor` | `null` | 按 `{ requestId, bridge }` 动态生成引擎启动配置 |
| `probe` | `null`（内置 doctor 探测） | 直接注入环境探测函数 |
| `runEngine` | `client.js::runEngine` | 执行 `doctor` / `generate` / `update` 动作 |
| `gate` | `quality-gate.js::gateNativeOutput` | 产物质量门 |
| `apply` | `apply-plan.js::applyNativeOutput` | 写盘 → 索引 → 基线 → 提交 |
| `applyDeps` | `{}` | 透传给落地器的依赖 |
| `bridge` | `llm-bridge.js::startLlmBridge` | 本地 OpenAI 兼容模型桥 |
| `llm` / `chat` | `null` | 宿主 LLM 服务 / 校对用 chat 函数 |
| `collectChangeSet` | `change-set.js::collectChangeSet` | 四路变化集 |
| `snapshot` | `workspace-snapshot.js::createWorkspaceSnapshot` | 工作区快照；传 `false` 显式关闭 |
| `stateDir` | `native-state.js::NATIVE_STATE_DIR` | 受管状态目录 |
| `updateOptions` | `undefined` | 覆盖 `DEFAULT_UPDATE_OPTIONS` |
| `proofreadPages` / `proofreadMaxPages` | `proofread.js::proofreadPages` | 语义校对 |
| `captureSite` | `techdocs.js::captureSite` | TechDocs 站点读回 |
| `findOrphanPages` / `findStaleModulePages` / `findSupersededLegacyPages` / `findDeprecatedConceptPages` | `apply-plan.js` 同名实现 | 存量页清理判据 |

## 架构与组件交互

### 编排主流程

```mermaid
flowchart TD
    S["runNativeJob 入口<br/>校验 repoRoot / 生成 requestId"] --> A0{"signal.aborted?"}
    A0 -->|"是"| C0["settle: cancelled<br/>提交前已取消"]
    A0 -->|"否"| A1["1. env: doctor + probe<br/>engine-lock 校验"]
    A1 -->|"probe-failed / drift / unhealthy / 异常"| C1["settle: failed<br/>engine-missing / engine-deps<br/>不跑引擎"]
    A1 -->|"match / absent / upstreamOnlyDrift"| A2["1.5 增量决议<br/>change-set + mergeUnconsumed<br/>isUpdateEligible"]
    A2 --> A3{"resolution = update?"}
    A3 -->|"是, resume 且冻结计划存在"| A4["保留现场续跑"]
    A3 -->|"是, 常规"| A5["hydrateDocsDir 水合<br/>陈页清退 / 缺页 / overview 陈链预检"]
    A3 -->|"否, full"| A6["全量编译"]
    A4 --> A7
    A5 --> A7
    A6 --> A7["1.9 工作区快照<br/>createWorkspaceSnapshot<br/>→ consumedCommit"]
    A7 --> A8["2. startLlmBridge<br/>模型通道占位 key"]
    A8 -->|"建桥失败"| C2["settle: failed<br/>engine-model"]
    A8 --> A9["2. runEngine<br/>action = update | generate"]
    A9 -->|"signal / timeout / silence"| PT["client.js 终止进程树<br/>process-tree.js"]
    A9 -->|"cancelled / failed"| C3["settle: cancelled / failed"]
    A9 -->|"done / partial"| A10["2.9 原始树留档<br/>archiveDocsTree"]
    A10 --> A11["2.6 质量门首判<br/>deadLinkSources → proofreadPages<br/>改后重判门"]
    A11 --> A12["3.5 受管状态采集<br/>findGraphComponentDrift<br/>buildStatePayload / stateFileItem"]
    A12 --> A13["3.6 引擎锁进写集<br/>3.8 TechDocs 站点进写集<br/>3.7 孤儿/残留/旧模块/废弃页进删除集"]
    A13 --> A14["4. applyNativeOutput<br/>写盘 → cw index → 基线 → 自动提交<br/>失败整体回滚"]
    A14 --> A15["5. 严格合成终态<br/>weakest(engine, gate, apply)<br/>聚合 blockers / notes / 证据"]
    A15 --> OUT["settle: done | partial | failed | cancelled"]
```

### 与周边模块的时序关系

```mermaid
sequenceDiagram
    participant Caller as "JobService / 测试调用方"
    participant NR as "native-run.js<br/>runNativeJob"
    participant MF as "manifest.js<br/>doctor / buildLockBody"
    participant CS as "change-set.js + native-state.js"
    participant WS as "workspace-snapshot.js"
    participant BR as "llm-bridge.js"
    participant CL as "client.js<br/>runEngine"
    participant QG as "quality-gate.js + proofread.js"
    participant AP as "apply-plan.js"

    Caller->>NR: "runNativeJob({ repoRoot, scope, docsDir, signal, deps })"
    NR->>NR: "settle 闭包 + progress 封装"
    NR->>CL: "action=doctor, requestId=rid-doctor"
    CL-->>NR: "engine 指纹 + deps"
    NR->>MF: "doctor({ probe, repoRoot, upstreamCommit })"
    MF-->>NR: "status: match / absent / drift / unhealthy"
    NR->>CS: "collectChangeSet + readState + mergeUnconsumed + isUpdateEligible"
    CS-->>NR: "resolution(full|update) + inc 证据"
    opt "resolution=update 且非冻结续跑"
        NR->>CS: "hydrateDocsDir + 陈页/缺页/overview 陈链预检"
    end
    opt "存在未提交改动"
        NR->>WS: "createWorkspaceSnapshot({ repoRoot, changeSet })"
        WS-->>NR: "临时 commit sha → consumedCommit"
    end
    NR->>BR: "startLlmBridge({ emptyStreakLimit, effortByStage })"
    BR-->>NR: "{ url, placeholderKey, stats(), setStage(), close() }"
    NR->>CL: "runEngine({ action=generate|update, payload, signal, onProgress })"
    CL->>BR: "HTTP /v1/chat/completions（占位 key）"
    CL-->>NR: "EngineResult + artifacts + updateOutcome"
    NR->>NR: "bridge.stats() 后 bridge.close()（顺序不可颠倒）"
    opt "rawTreeRoot 已配置"
        NR->>CS: "archiveDocsTree({ docsDir: outDocsDir, destDir })"
    end
    NR->>QG: "gateNativeOutput(...consumedInputCommit / inputCommit)"
    QG-->>NR: "report（writable / canAdvanceBaseline / defects）"
    opt "存在 dead-link 源页且未取消"
        NR->>QG: "proofreadPages({ docsDir, sources, chat })"
        NR->>QG: "有改写 → 再次 gateNativeOutput"
    end
    NR->>CS: "captureDocsDir + buildStatePayload + stateFileItem"
    NR->>MF: "buildLockBody(doc.current)（absent / upstreamOnlyDrift）"
    NR->>AP: "applyNativeOutput({ advanceBaseline, extraFiles, deleteFiles, pruneRoots })"
    AP-->>NR: "applied / outcome / written / baseline / commit / blockers"
    NR-->>Caller: "settle：严格终态 + gate/apply/engineLock/inc/notes"
```

## 逐段解析

### 0. 统一出口 `settle` 与进度帧

`startedAt` 在入口记录，`rid` 在入口生成，`settle(patch)` 是所有分支的唯一出口，保证 `outcome` 合法且带现场证据。它调用 `engineResult(base)` 执行硬契约校验（`done` 不许带 blockers、`partial` 必须带 blockers、`failed` 必须带 error、`updateOutcome` 必须是登记值），构造不合法会直接抛错——那是接线 bug，必须响。

三个基线事实**分开记、不互相冒充**：

| 字段 | 来源 | 语义 |
| --- | --- | --- |
| `baselineEligible` | 本轮裁决（`patch.baselineEligible`） | 质量门许可：「这一轮的变化都消化完了，可以推进」 |
| `baselineAdvanced` | 落地器事实（`patch.baselineAdvanced`） | `cw meta update` 真的成功 |
| `canAdvanceBaseline` | 兼容字段，取 `baselineAdvanced` | 老调用方（JobService 的 `judged`）只认这个名字 |

曾经把「`outcome==='partial'` 且 `rawTreeFiles>0` 就当可推进」——那是拿产物数量猜基线许可，与门和落地器的判断各说各话。

`progress(stage, percent, message, extra)` 调用 `engineProgress` 生成进度帧且**不吞异常**：契约阶段名对不上属于编程错误，必须当场响。0.17.32 曾把校对帧写成 `'proofread'`（当时不在契约里）并被 `try/catch` 静默丢弃，导致面板「校对」格永不点亮而全套测试仍全绿，因为没有任何用例给 `runNativeJob` 传 `onProgress`。

`keptCount` / `removedCount` / `unmappedCount` 只认调用方显式给的值：`settle` 定义在 `let result` 声明之前，早退分支调用它时 `result` 还在 TDZ 里，读取必抛 `ReferenceError`。

### 1. 环境与锁：不一致就不跑引擎

```mermaid
flowchart TD
    P["probe 数组装<br/>默认执行 runEngine(action=doctor)"] --> D["doctorImpl({ probe, repoRoot, engineRoot, upstreamCommit })"]
    D -->|"抛异常"| F1["failed / engine-missing<br/>环境探测异常"]
    D --> S{"lockStatus / probeError"}
    S -->|"probe-failed 或 probeError"| F2["failed / engine-missing<br/>解释器或入口不可用<br/>不降级旧实现"]
    S -->|"drift 且非 upstreamOnlyDrift"| F3["failed / engine-deps<br/>版本或指纹漂移<br/>提示删除 .codewiki/engine-lock.json"]
    S -->|"unhealthy"| F4["failed / engine-deps<br/>pip check 不通过<br/>不重试不装包不绕过"]
    S -->|"match / absent / upstreamOnlyDrift"| OK["放行<br/>absent / upstreamOnlyDrift 记 lockNote"]
    OK --> AC{"signal.aborted?"}
    AC -->|"是"| CAN["cancelled / 环境校验后取消"]
    AC -->|"否"| INC["1.5 增量决议"]
```

- `probe` 的真实实现执行一次 `action: 'doctor'` 的 `runEngine`（`timeoutMs: Math.min(timeoutMs, 120000)`），把 `res.engine` 翻成 `manifest.js` 需要的 `{ version, pythonVersion, pipCheck }`。探测失败时记录 `probeError`，否则 `doctor` 只会看到一个空指纹、分不清「引擎没装」与「装了但坏了」。
- `upstreamCommit` 由 `config` 覆盖，缺省回落到 `manifest.js` 的显式常量：上游锁是**声明**而不是探测结果，只允许从这里换，不允许从引擎自报里「学到」。`engine.commit` 记的是被编译仓库的 HEAD。
- 仅 `upstreamCommit` 单项漂移（`upstreamOnlyDrift`）视为插件自身升级了引擎声明，放行并在本轮重写锁；`version` / `pythonVersion` 反映真实环境，仍按硬失败处理。
- 首次运行 `absent` **不在这里写锁**：写 `.codewiki/engine-lock.json` 会让 `.codewiki/` 目录早于 `cw init` 存在，被落地器判成人工破坏的半截库（`wiki-missing`），首次编译会在最后一步整批失败且回滚所有文章。真正的落盘在 3.6 段进写集，与产物同事务写入并提交。

### 1.5 增量决议：由证据决定 full 还是 update

增量决议排在 env 之后、引擎之前，回答三个问题，每个都用可查的事实：

```mermaid
flowchart TD
    W{"wantsIncremental?<br/>!explicitFull 且 scope/kind 属于 stale 或 auto"} -->|"否"| FULL["resolution = full"]
    W -->|"是"| R{"deps.updateOptions.rung === '0'?"}
    R -->|"是"| LEG["rungLegacyFull = true<br/>resolution = full<br/>不挂 incremental-fallback blocker"]
    R -->|"否"| C1{"changeSet.ok?"}
    C1 -->|"否"| FB1["fallbackReason: 变化集不可信"]
    C1 -->|"是"| C2{"baseCommit 存在?"}
    C2 -->|"否"| FB2["fallbackReason: 无已提交编译基线"]
    C2 -->|"是"| C3{"docsDir 存在?"}
    C3 -->|"否"| FB3["fallbackReason: 缺独立水合目录"]
    C3 -->|"是"| EL["nativeState.isUpdateEligible<br/>state.json / 必需文档 / 依赖图 / forceFullReason / 版本"]
    EL -->|"eligible"| UPD["resolution = update"]
    EL -->|"not eligible"| FB4["fallbackReason = elig.reason"]
    FB1 --> FULL
    FB2 --> FULL
    FB3 --> FULL
    FB4 --> FULL
```

决议前置事实：

- `baseline = readCommittedBaseline({ repoRoot: root })` 读取 `.codewiki/_meta.yaml` 的 `HEAD` 版本；`baseCommit` 是增量起点，不是本轮消费终点。
- `changeSet = collectChangeSet(root, baseCommit)` 采集 committed / staged / unstaged / untracked 四路；异常时兜底为 `{ ok: false, state: 'git-error', fallback: 'full' }`。
- `prevState = nativeState.readState(stateDir, root)`，`merged = nativeState.mergeUnconsumed({ changeSet, prevUnconsumed })`：staged / unstaged / untracked 一律算未消费；上一轮携带的条目只有在出现在 committed 里时才算消化；git 已看不见的死条目被 `dropped` 并记 note，避免永久携带导致 `idleRound` 永不成立。

**水合与续跑**：

- `resume` 且 `resolution === UPDATE` 时先查 `nativeState.hasFrozenLeafPlan(docsDir)`：存在 Python 冻结的增量计划则 `effectiveResume = true`，保留现场不水合、不清页，由 Python 侧跳过已完成叶子、复用冻结计划执行；读取失败则回退标准基线水合。
- 非续跑时 `hydrateDocsDir({ stateDir, repoRoot: root, docsDir, overwrite: true })` 把上一轮受管状态水合进独立的 `docsDir`；**不能水合进仓库里的 `.codewiki/`**（会污染用户库，且 apply 的 pre-image 会覆盖自己的输入）。水合不到任何文件 → 退全量。
- `docsDir` 隔离是增量硬条件：没有独立目录时记 `fallbackReason` 并显式全量。

**水合后的完整性预检**（仅 `UPDATE && !effectiveResume`）：

1. 遍历 `docsDir` 收集 `.md` 页面，读 `module_tree.json`。
2. `staleDocPages({ pages, moduleTree })` 清退不属于当前模块树的陈页（模块重聚类或嵌套目录写页留下的同名副本）；清退后重新收集页面，否则刚删掉的副本会被算作「已有页面」而漏补。
3. `findMissingModuleDocs({ pages, moduleTree })` 判缺页；`overviewStaleLinks({ overviewText, pages, moduleTree })` 判 overview 中指向已消失页面的陈链（上游 `reusable_overview()` 只判空页/未完成 preamble，聚类改名后旧链接会被误判可复用）。
4. 若有缺口，用 `prevState.state.missingRepair` 与**已提交编译基线** `baseCommit` 做收敛判断：相同基线 + 相同缺口清单 + `merged.effectiveChanges.length === 0` 表示上一轮已试过一次全量修复仍补不上，本轮不再重复全量（仍如实计入终态，缺页与陈链一条都不豁免），只递增 `attempts` 写回 `pendingMissingRepair`；否则转全量修复，删除陈旧的 `overview.md` 并记 `pendingMissingRepair`（`attempts: 1`）；缺口已补齐时把 `pendingMissingRepair` 置 `null` 清除凭据。
5. `module_tree.json` 损坏（`SyntaxError`）直接 `failed / engine-output`（stage `graph`），与 3.7 段「`ENOENT` 才吞、JSON 损坏必须抛」口径一致；目录读不到等其他 errno 只记「完整性检查**未执行**」并附原始 errno，不假装检查过。

决议现场 `inc` 无论后续走哪条分支都随结果出去（失败时也能看出「本来打算增量、卡在哪一步」），包含 `resolution`、`requestedScope`、`explicitFull`、`baseCommit`、`headCommit`、`changeSetState`、`changeSetOk`、`changes`、`changeCount`、`unconsumed`、`consumedNow`、`dropped`、`carried`、`hydrated`、`retained`、`stateMissing`、`fallbackReason`、`updateOutcome`、`stateDir`。

### 1.9 工作区快照：让内容与账本对齐

FSoft 只从 `<old_commit>..<new_commit>` 取 diff。引擎读的是工作区文件（内容是对的），但记账只能写 HEAD，于是「文章反映了工作区、账却指向 HEAD」：下一轮拿 HEAD 当 `old_commit` 就把这些未提交改动当成已消化，正是「变化悄悄丢」的入口。

这里在引擎启动前调用 `createWorkspaceSnapshot({ repoRoot: root, changeSet })`，用独立 `GIT_INDEX_FILE` 造一个含全部未提交改动的临时 commit（不写任何 ref），让本轮 `commitId` 指向它。`deps.snapshot === false` 可关闭；`staged + unstaged + untracked` 均为 0 时不造快照。

快照失败**不算编译失败**：退回用 HEAD 记账并记 note（快照是「对齐精度」的改进，不是编译成立的前提；把 git 太旧/对象只读升级成编译失败是本末倒置）。

`consumedCommit = snapshot.ok ? snapshot.sha : changeSet.headCommit` 单独命名，与 `baseCommit`（增量起点）区分；`inc.workspaceSnapshot` 与 `inc.consumedCommit` 记录现场。

### 2. 模型桥

`bridgeImpl({ llm, provider, model, reasoningEffort, effortByStage, emptyStreakLimit, timeoutMs: Math.min(timeoutMs, 10 * 60 * 1000), onLog })` 在引擎启动前建立；建桥失败直接 `failed / engine-model`（stage `cluster`）。占位 key 每次随机、只在进程环境里传、不进日志。

引擎退出后的 `finally` 块中，**先 `bridge.stats()` 再 `bridge.close()`**：先关桥会让还在读流的引擎拿到 502；`stats()` / `close()` 由 `startLlmBridge` 的返回契约保证，取不到统计或关不掉就大声失败，不吞掉「空产出」这类假 done 的成因。

### 2. 引擎执行

`action = resolution === UPDATE ? 'update' : 'generate'`。两者不能互换：增量动作在空 `docsDir` 上会走 `missing_page` 全量重建（比 `generate` 还慢），全量动作在带旧状态的 `docsDir` 上会覆盖旧图却仍按全量记账，让下一轮「可比性」变成假象。

`runEngineImpl` 的 payload 关键字段：

| 字段 | 条件 | 说明 |
| --- | --- | --- |
| `repoPath` | 总是 | 仓库根 |
| `docsDir` | 总是（可为 null） | 产物目录 |
| `language` | 非空 | 文章书写语言；上游只从 `agent_instructions.language` 读，不传等于静默按英文写 |
| `requestLimit` | `> 0` | 单模块写作 LLM 请求上限 |
| `emptyStreakLimit` | 总是 | 引擎在模型调用出口独立计数并整轮中止，与桥同阈值 |
| `resume` / `updateOptions` | 仅 `UPDATE` | 传 `effectiveResume` 与 `{ ...DEFAULT_UPDATE_OPTIONS, ...deps.updateOptions, extra: { resume } }` |
| `commitId` | `consumedCommit` 非空 | 落进 `metadata.json:generation_info.commit_id`，是下一轮 updater 眼里的 `old_commit` |
| `techdocsDir` | 非空 | 上游导出直接写盘，故指向仓库外再读回写集 |

`onProgress` 把引擎进度帧直接透出（不改语义），并同步调用 `bridge?.setStage?.(p.stage)` 供桥按阶段选 `reasoningEffort`；异常不吞（契约阶段名对不上必须当场响）。`onLog` 加 `phase: 'engine'`。

`engineOutcome === 'cancelled'` → `settle({ outcome: 'cancelled', blockers: [{ kind: 'cancelled', detail: '已终止引擎进程树' }] })`；`failed` → `settle({ outcome: 'failed', error: result.error })`；`runEngineImpl` 本身抛错 → `failed / engine-crashed`（stage `articles`）。`engineEvidence` 汇总 `version / commit / python / deps.ok / deps.summary`。

### 2.9 原始树留档

之后每一步都在同一棵 `docs` 树上动手（采集受管状态、落地器改写、裁剪删文件）。设计文档 L20 要求「保留 FSoft 输出原始树作为事实来源」，而引擎自报的 `artifacts.rawTreeDir` 只指向 `module_tree.json` 一个文件，无法回答「产物差异是引擎给的，还是落地时加工出来的」。

`rawTreeRoot` 配置时调用 `nativeState.archiveDocsTree({ docsDir: outDocsDir, destDir: path.join(archiveRoot, rid 净化) })`，留档整棵原始树（仓库外，避免被 `cw index` 收成第二份文章或污染 git 状态）。留档失败只记 note，绝不让编译失败——它是证据，不是产物。

### 2.6 语义校对与质量门

`runGate()` 闭包调用 `gateImpl`，传入：

- `docsDir: outDocsDir`、`repoRoot`、`requireCommittedInput`
- `consumedInputCommit: snapshot.sha`（仅快照成立时传；否则不传，让 `commit-mismatch` 照旧按 HEAD 判，不能用一个不存在的对齐掩盖不一致）
- `inputCommit: changeSet.headCommit`（编译开始时的输入 HEAD；编译期间 HEAD 若只因 wiki 产物提交而前进，源码树未变，门据此放行）

先跑一次门只为拿到死链源页清单（门纯读 `docsDir`，跑两次无副作用）。`deadLinkSources(report?.defects ?? report?.problems)` 提取源页后，若未取消且非空，发 `proofread` 进度帧（88%）并调用 `proofreadPages({ docsDir, sources, chat, maxPages, signal })`——**修正文而不是放宽判据**：只对门报出的死链源页动手，不烧模型预算逐页复查；校对异常只记 note，改后重新 `runGate()`，改不掉照旧判 `partial`。

`report.baseline.consumedInput.paths` 非空时落一条 note，让「本轮把 N 个未提交源码改动一并写进产物（快照 sha）」可见。质量门后若取消，返回 `cancelled`（stage `validate`，未落盘）。

### 3.5 跨轮受管状态采集

采集点是「gate 之后、apply 之前」：引擎已写完 `docsDir`，apply 还没动仓库。采集结果放进 `apply` 的 `extraFiles`，与文章共享同一份 `pre-image`——索引/基线失败时一起回滚，提交时随文章进同一个 commit，实现「图/模块树/metadata/update_record 与文章同事务」。

关键判定：

- `idleRound`：`resolution === UPDATE && updateOutcome === 'no_change' && merged.effectiveChanges.length === 0 && merged.unconsumed.length === 0`。
- `noChangeDrift`：引擎报 `no_change` 但 `findGraphComponentDrift` 发现受管基线图与本轮输出图在有效变化文件上有组件差异，说明引擎水合的旧图不是基线源码的图（存量污染）。此时只持久化一条 `forceFullReason` 凭据到 `state.json`，不碰被污染的 `_native-state/docs/`；下一轮 `isUpdateEligible` 读到它即强制全量重建，打破「污染图 → no_change → 污染图」死循环。
- `persistState`：仅当 `engineOutcome === 'done' && report?.canAdvanceBaseline === true && !noChangeDrift && !idleRound` 且 `captureDocsDir` 无 `missing`。采集到 `cap.files` 后经 `buildStatePayload` + `stateFileItem` 生成 `state.json` 写集项；若 `stateFingerprint(prevText) === stateFingerprint(item.content)`（忽略 `updatedAt` / `notes`）则复用旧文本，避免纯时间戳 noise。
- `stateIncomplete`：`cap.missing` 非空或采集抛异常 → 保留上一轮状态、不裁剪、不推进基线，终态降级为 `partial` 并追加 `quality-gate` blocker。
- `partial` / 失败 / 未过门轮：`_native-state` 与已提交基线 commit 保持逐字节一致，仅交付已写文章；下一轮从旧基线图做 diff 仍会得到全部未消化变化。

`entryMode = 'keep'`：入口 `CodeWiki.md` 由人工维护，交由落地器保护不覆盖。

`advanceBaselineOk = Boolean(persistState && !noChangeDrift && !stateIncomplete && engineOutcome === 'done' && report?.canAdvanceBaseline === true)`——必须显式给落地器布尔值；传 `null` 会让 apply-plan 回退到 `report.canAdvanceBaseline`（`no_change` 轮引擎已把 `metadata.commit_id` 刷成 HEAD，门会误判可推）。

### 3.6 / 3.8 / 3.7 同事务写集装配

| 阶段 | 内容 | 关键约束 |
| --- | --- | --- |
| 3.6 引擎锁 | `(lockStatus === 'absent' || upstreamOnlyDrift) && !idleRound && doc?.current?.fingerprint` 时以 `buildLockBody(doc.current)` 生成 `ENGINE_LOCK_REL` 加入 `extraFiles` | 与文章共享 pre-image、同回滚、同提交；不在 doctor 阶段写盘；无变化轮与提前返回分支都不碰它 |
| 3.8 TechDocs | `techdocsDir && !idleRound` 时 `captureSite({ siteDir, destDir: TECHDOCS_DIR })` 读回站点文件进 `extraFiles` | 上游 `techdocs_generator.py` 直接写盘，故输出到仓库外再读回；附加产物失败只记 note，不拖垮编译 |
| 3.7 存量页清理 | 四类判据汇总进 `deleteFiles` | 必须走落地器 `deleteFiles`，不能本地 `rm`，以便与索引/基线同事务回滚并进同一个 commit |

四类清理判据：

1. `findOrphanPages`：模块被删，`source_files` 指向的文件全没了。
2. `findStaleModulePages`：聚类重构让模块改名/合并，文件都在但页名对不上当前树的任何模块；读本轮产物的 `module_tree.json`（`ENOENT` 跳过整仓模式，JSON 损坏必须抛）。
3. `findSupersededLegacyPages`：源码已被新树接手、但页名对不上任何模块的旧页。
4. `findDeprecatedConceptPages`：`concepts/` 是 Node 通道横切层产物，原生通道从不写它，不看模块树也要清。

`keepPages` 由 `report.articles` / `report.rendered` 的 `wikiPath` 与 `report.entry.path` 组成：本轮产物里的页一律不算孤儿（重命名时新路径可能本轮才写进来）。扫描异常只记 note，不拖垮编译，但必须可见（沉默会让孤儿页永久堆积）。

### 4. 落地器与严格终态合成

```mermaid
flowchart TD
    A["applyNativeOutput<br/>advanceBaseline / noChanges / extraFiles / deleteFiles / pruneRoots"] --> B{"signal.aborted 且 applyRes.applied !== true?"}
    B -->|"是"| C["settle: cancelled<br/>落盘期间取消（已回滚未完成部分）"]
    B -->|"否"| D["gateOutcome = report.outcome<br/>stateIncomplete 且 done → partial"]
    D --> E["finalOutcome = weakest(weakest(engineOutcome, gateOutcome), applyOutcome)"]
    E --> F["聚合 blockers<br/>result.blockers + toContractBlockers(report)<br/>+ applyBlockersOf(applyRes)"]
    F --> G{"stateIncomplete / noChangeDrift / degradedToFull / engineRolledBack?"}
    G -->|"是"| H["补充对应 blocker"]
    G -->|"否"| I{"finalOutcome === done 且 blockers.length > 0?"}
    H --> I
    I -->|"是"| J["降级为 partial（绝不让 done 带 blockers）"]
    I -->|"否"| K{"partial 且无 blockers?"}
    J --> K
    K -->|"是"| L["补一条兜底 quality-gate blocker"]
    K -->|"否"| M["settle 返回最终证据"]
    L --> M
```

传给落地器的关键参数：

- `advanceBaseline: advanceBaselineOk`（显式布尔，见 3.5）
- `noChanges: idleRound`（完整无变化轮连基线/提交也不能碰，否则每次状态查询都会制造 wiki 提交）
- `extraFiles: stateFiles`（受管状态 + 引擎锁 + TechDocs 站点）
- `deleteFiles`（孤儿/残留/旧模块/废弃目录页）
- `pruneRoots`：`persistState ? [stateDir/docs] : []` 加上 `siteCapture.captured.length ? [TECHDOCS_DIR] : []`——只有本轮真正写受管状态才允许按写集裁剪 `_native-state/docs`，partial/idle/漂移轮若裁剪会把基线状态整批删空
- `deps: deps.applyDeps ?? {}`

落地器异常 → `failed / engine-output`（stage `index`）。

**取消与已落地事实**：`signal?.aborted && applyRes?.applied !== true` 才报 `cancelled`。落地器不接 `signal`，走到这里说明落地事务已跑完；若产物真的落地了，就按真实结果收尾，只把「取消来晚了」记进 notes——曾无条件报 `cancelled`，于是已提交、已推进基线的那一轮在终态里变成「产物未落地、基线未推进」，下一轮从旧基线重新消费已消化的变化。

**Blockers 聚合与降级**：

- `toContractBlockers(report)` 统一转换质量门阻塞原因；真实门与注入门都走同一个公开转换器，避免真实门拦下的死链/空正文在终态里消失。
- `stateIncomplete` → 追加 `quality-gate` blocker（「下一轮无法增量，本轮不裁旧状态、不推进基线」）。
- `noChangeDrift` → 追加 `incremental-fallback` blocker（「受管状态漂移：基线未推进，下一轮强制全量重建」）。
- `degradedToFull = !rungLegacyFull && wantsIncremental && resolution === FULL && Boolean(fallbackReason)`，`engineRolledBack = resolution === UPDATE && updateOutcome && updateOutcome !== 'incremental' && updateOutcome !== 'no_change'`。两者仅在 `finalOutcome !== 'done'` 时追加 `incremental-fallback` blocker：产物完整时全量重建确实覆盖了当前全部源码，变化是消化掉的，强行降 `partial` 会让「每次都 full_fallback」的仓库永远绿不了。
- `rungLegacyFull` 是用户显式选的档位而非失败降级，不挂 `incremental-fallback` blocker。
- 三者都 `done` 但仍有 blockers → 降级 `partial`；`partial` 无 blockers → 补兜底 `quality-gate` blocker。

**`writtenCount` 口径**：只数 `applyRes.written` 中 `isArticleProductPath` 为真的正式文章 `.md`（不含 `_native-state` 底稿/图/json/入口），与提交信息里的「N 篇文章」一致。曾写成 `written || 引擎自报值`，导致整批回滚的一轮在账上仍是「写入了 N 篇」。

**模型通道可观测性**：`emptyResponses > 0`、`bridgeStats.tripped === true` 分别落 note，解释「上游 200 却无正文/工具调用」与「熔断挡下后续请求」，不参与裁决、只进 notes；429 限流证据（`rateLimited` / `rateLimitFailures` / `rateLimitRetryAfterMs` / `rateLimitMessage` / `rateLimitChannelRejection`）由 `settle` 从 `bridgeStats` 写入终态。

## 辅助函数

### `buildBaseStatePayload`

把 `repoRoot`、`consumedRange`、`pendingChanges`（四路 + reason）、`unconsumed`、`previous`、`engineVersion`、`scope`、`effectiveScope`（`update` 决议为 `'stale'`，否则 `'full'`）、`updateOutcome`、`fallbackReason` 组装成 `nativeState.buildStatePayload` 的输入。它同时是 `noChangeDrift` 分支写 `forceFullReason` 凭据与正常持久化分支的共同基座。

### `findGraphComponentDrift`

对比受管基线图（`path.resolve(root, stateDir, 'docs')`）与本轮输出图（`outDocsDir`）的 `temp/dependency_graphs/*.json`（排除 `.prev.json`），只对 `effectiveChanges` 中命中的文件判漂移。组件指纹与上游 `graph_diff.py` 的 `diff_graphs` + `body_hash` + `signature` 保持一致：

- `body_hash = sha1(normalize_body(doc + '\n' + source_code))`，`normalize_body` 把 `\s+` 压成单个空格；
- `signature = { name, parameters, base_classes }`；
- 边 = `set(depends_on)` 排序去重。

组件数量变化或任一 `id` 的指纹变化即报漂移；纯文件路径命中（顶层 import、注释、空行改动等组件 hash 不变的情况）不算漂移，避免误判。任一图目录读不到或为空则返回 `[]`。

## 失败与降级矩阵

| 场景 | 终态 | 关键字段 / 证据 | 是否推进基线 |
| --- | --- | --- | --- |
| 提交前 / 环境校验后取消 | `cancelled` | `blockers: [{ kind: 'cancelled' }]` | 否 |
| `probe-failed` / `probeError` | `failed` | `error.code = 'engine-missing'`，`engineLock` | 否 |
| 锁 `drift`（非仅 upstreamCommit）/ `unhealthy` | `failed` | `error.code = 'engine-deps'`，`engineLock.diffs` | 否 |
| 建桥失败 | `failed` | `error.code = 'engine-model'`，stage `cluster` | 否 |
| `module_tree.json` 损坏 | `failed` | `error.code = 'engine-output'`，stage `graph` | 否 |
| 引擎 `cancelled` / `failed` / 抛错 | `cancelled` / `failed` | `engine`、`writtenCount`、`notes` | 否 |
| 门后取消（未落盘） | `cancelled` | `gate`、`blockers: cancelled` | 否 |
| 落盘期间取消但未落地 | `cancelled` | `apply.applied = false`、`apply.rolledBack` | 否 |
| 落盘期间取消但已落地 | 按真实 `weakest` 结果 | notes 记「取消来晚了」 | 按落地事实 |
| `stateIncomplete` | 至少 `partial` | `quality-gate` blocker、`gate.stateMissing` | 否 |
| `noChangeDrift` | 至少 `partial` | `incremental-fallback` blocker、`state.json` 的 `forceFullReason` | 否 |
| 增量决议降级且产物不完整 | 至少 `partial` | `incremental-fallback` blocker、`inc.fallbackReason` | 否 |
| 快照造不出 | 不影响终态 | note 记「退回用 HEAD 记账」 | 取决于裁决 |
| 留档 / TechDocs / 孤儿扫描失败 | 不影响终态 | note 如实记录 | 取决于裁决 |
| `idleRound` | 落地器短路 `done` | `noChanges: true`，不写盘、不索引、不提交 | 否 |

## 与其他模块的协作

- [Native_Runtime_Lifecycle_and_Snapshot_State](native-runtime-lifecycle-and-snapshot-state.md)：父模块，提供整体架构与不变量总览。
- [Native_Runtime_Lifecycle_and_Snapshot_State_env_and_process](native-runtime-lifecycle-and-snapshot-state-env-and-process.md)：`manifest.js` 的 `doctor` / `buildLockBody` / `ENGINE_LOCK_REL` 与 `process-tree.js` 的进程树终止。
- [Native_Runtime_Lifecycle_and_Snapshot_State_state_and_snapshot](native-runtime-lifecycle-and-snapshot-state-state-and-snapshot.md)：`native-state.js` 的状态读写/水合/采集与 `workspace-snapshot.js` 的临时 commit 实现。
- [Engine_Entrypoint,_Result_Contract,_and_Output](engine-entrypoint-result-contract-and-output.md)：`runEngine` 的进程启动、协议帧、静默检测与 `result` 宽限；`engineResult` / `engineError` / `engineProgress` 的契约校验。
- [LLM_and_OpenAI_Bridge](llm-and-openai-bridge.md)：`startLlmBridge` 的 `stats()`（含 `emptyResponses`、`tripped`、`rateLimitFailures`）与 `setStage()`。
- [Native_Output_Application_and_Quality_Gate](native-output-application-and-quality-gate.md)：`gateNativeOutput` / `toContractBlockers` / `readCommittedBaseline` 与 `applyNativeOutput` 的 pre-image、回滚、索引、基线、提交。
- [Documentation_Mapping,_Proofreading,_and_Links](documentation-mapping-proofreading-and-links.md)：`findMissingModuleDocs`、`staleDocPages`、`overviewStaleLinks`、`proofreadPages`、`deadLinkSources`、`captureSite` 等判据与修复工具。
- [FSoft_Engine_Python_Runtime](fsoft-engine-python-runtime.md)：`entry.py` 执行 `doctor` / `generate` / `update` 并产出图、树、文章与 `update_record`。
- [Article_and_Wiki_Document_Pipeline](article-and-wiki-document-pipeline.md)：`collectChangeSet` 的四路变化采集与 wiki 产物路径判据。
- [Build,_Packaging,_and_Configuration](build-packaging-and-configuration.md)：`tools/fsoft-engine/setup-env.sh` 在仓库外以冻结清单 `--no-deps` 安装并执行 `pip check`；`doctor` 报 `unhealthy` 时上层据此提示修复环境。`package.json` 声明插件入口 `index.js`、Node 引擎要求 `>=24.9.0` 及打包范围（`lib`、脚本、`docs` 等）。
