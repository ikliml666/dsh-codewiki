---
title: 更新记录与自动更新防死循环守卫
type: module
source_files:
  - lib/auto-update-guard.js
  - lib/update-record.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_production_workflow/Documentation_state,_change_tracking,_and_job_persistence/Documentation_state,_change_tracking,_and_job_persistence_update_record_and_guard.md
---
# 更新记录与自动更新防死循环守卫

本模块包含两个各司其职的纯逻辑单元：

- `lib/update-record.js`：把一次编译的「变更集 + 更新计划 + 逐篇结果 + 质量闸门」收敛成一份可机读、可复盘的版本化更新记录，并裁决终态（`done` / `partial` / `failed` / `cancelled`）与「是否可以推进编译基线」。
- `lib/auto-update-guard.js`：自动更新调度器的防死循环守卫，识别「连续多轮 `partial` 且编译基线未推进」的顽固状态，暂停本仓库的自动提交，并在基线、配置或源码状态发生变化时自动恢复。

二者共同解决同一类事故：**编译终态曾经只由 `writtenCount > 0` 判定，1 篇成功 + 19 篇失败也报「完成」并推进编译基线，未消化的变化从此再不会被看见**。更新记录负责「诚实记账与终态裁决」，守卫负责「即使记账诚实，也不让自动调度反复重跑同一批无法消化的变化」。

本模块属于 [Documentation_production_workflow/Documentation_state,_change_tracking,_and_job_persistence.md](documentation-state-change-tracking-and-job-persistence.md) 的子模块，与之平级的还有 [文章契约与修复](documentation-state-change-tracking-and-job-persistence-article-contract-and-repair.md)、[变更追踪与 Git 路径](documentation-state-change-tracking-and-job-persistence-change-tracking-and-git-paths.md)、[作业持久化与日志](documentation-state-change-tracking-and-job-persistence-job-persistence-and-logs.md)。引擎侧的质量门与落地器裁决见 [Engine_orchestration_and_quality_control/native_output_validation_and_quality.md](native-output-validation-and-quality.md)。

## 1. 模块定位与架构

```mermaid
flowchart TB
  subgraph Upstream["上游输入"]
    CS["lib/change-set.js<br/>collectChangeSet<br/>四路变更集"]
    PLAN["更新计划 plan<br/>(requiredNames/actions/unmappedSourceChanges)"]
    RES["逐篇落盘结果 results<br/>[{name, ok, error}]"]
    QG["质量闸门 / 落地器<br/>qualityIssues / extraBlockers"]
    CFG["liveConfig(config)<br/>批次模型/请求上限/增量档位"]
    JOBS["jobs.json<br/>历史任务 stage/outcome/changeSet"]
    BASE["_meta.yaml<br/>last_compiled_commit"]
    SRC["工作区源码状态"]
  end

  subgraph UR["lib/update-record.js"]
    JUDGE["judgeOutcome<br/>终态与 blockers 裁决"]
    BUILD["buildUpdateRecord<br/>组装版本化记录"]
    SAVE["saveUpdateRecord<br/>写 temp/update-record.json"]
    DESC["describeOutcome<br/>面板/工具文案"]
    TERM["TERMINAL / isTerminalStage"]
  end

  subgraph AG["lib/auto-update-guard.js"]
    FP["configFingerprintOf<br/>配置指纹"]
    EVAL["evaluateAutoUpdatePause<br/>连续 partial 暂停判定"]
    DIRTY["evaluateDirtySourcePause<br/>未提交源码暂停判定"]
  end

  subgraph Downstream["下游消费"]
    JOB["index.js JobService<br/>finishJob / saveRecord / submit"]
    SCAN["index.js autoScan<br/>自动更新调度"]
    PANEL["client.js 面板<br/>outcome / blockers 展示"]
    REC["更新记录 JSON<br/>.codewiki/temp/update-record.json<br/>或仓库外记账目录"]
  end

  CS --> PLAN
  CS --> BUILD
  PLAN --> JUDGE
  RES --> JUDGE
  QG --> JUDGE
  JUDGE --> BUILD
  BUILD --> SAVE --> REC
  JUDGE --> DESC --> PANEL
  TERM --> JOB
  TERM --> SCAN

  CFG --> FP --> EVAL
  JOBS --> EVAL
  BASE --> EVAL
  SRC --> EVAL
  EVAL --> DIRTY
  EVAL --> SCAN
  SCAN --> JOB
  JOB --> JOBS
```

### 职责边界

| 组件 | 职责 | 非职责 |
| --- | --- | --- |
| `judgeOutcome` | 从计划与逐篇结果算出 `outcome`、`blockers`、`canAdvanceBaseline`、`writtenCount`、`failedCount` | 不读磁盘、不执行 git、不推进基线 |
| `buildUpdateRecord` | 将变更集、计划、结果、质量结论裁剪组装成可序列化 JSON（每个 action 必带 `reason`） | 不决定终态（除非调用方未传 `outcome`，此时委托 `judgeOutcome`） |
| `saveUpdateRecord` | 创建 `temp/` 目录并写 `update-record.json`，失败返回 `{ok:false, reason}` 而不抛 | 不记录到 `jobs.json` |
| `describeOutcome` | 把 `done` / `partial` / `failed` / `cancelled` 渲染成一眼可分的中文文案 | 不参与判定 |
| `isTerminalStage` | 判断 stage 是否属于 `TERMINAL` | 不区分成功与失败 |
| `configFingerprintOf` | 将四个影响编译结果的配置项序列化为稳定指纹字符串 | 不含凭证、不含探针结果 |
| `evaluateAutoUpdatePause` | 依据历史任务与基线/配置/源码状态决定是否暂停自动更新 | 纯函数，不写盘、不提交任务 |

## 2. 更新记录：`lib/update-record.js`

### 2.1 版本与常量

- `UPDATE_RECORD_VERSION = 1`：记录格式版本，写入 `version` 字段，便于后续演进。
- `UPDATE_RECORD_REL = 'temp/update-record.json'`：记录相对于 wiki 根的路径。
- `TERMINAL = new Set(['done', 'partial', 'failed', 'cancelled'])`，`isTerminalStage(stage)` 对入参做 `String(stage ?? '')` 后查集合。

终态语义（源码注释明确定义）：

| 终态 | 含义 | 基线能否推进 |
| --- | --- | --- |
| `done` | 完整成功：计划内必需文章全部写好、变更全部有归属、质量闸门全过 | 可以 |
| `partial` | 部分完成：已成功文章可入库，但「全部已消化」不成立 | 不可以 |
| `failed` | 失败：没有可交付成果（0 篇成功，或硬性前置条件缺失） | 不可以 |
| `cancelled` | 取消：非成功消化，也非源码/模型导致的 partial | 不可以 |

> 与 `lib/job-store.js` 的 `TERMINAL_STAGES` / `isTerminalStage`（见 [作业持久化与日志](documentation-state-change-tracking-and-job-persistence-job-persistence-and-logs.md)）保持同一终态集合，但二者是独立定义，避免状态模块反向依赖作业持久化层。`index.js` 的 `JOB_TERMINAL` 直接引用本模块的 `TERMINAL`。

### 2.2 `judgeOutcome` 裁决链

`judgeOutcome({ plan = null, results = [], options = {} })` 按固定顺序累积 `blockers`：

```mermaid
flowchart TD
  A["汇总 results<br/>okNames / failed"] --> B{"options.cancelled?"}
  B -->|是| C["outcome=cancelled<br/>canAdvanceBaseline=false"]
  B -->|否| D["1) 计划内缺页<br/>write 动作未成功且未失败<br/>requiredNames 缺失<br/>expectedNames 缺失"]
  D --> E["2) 逐篇失败<br/>kind=article-failed<br/>error/stopReason 截断 300 字"]
  E --> F["3) 未归属源码变更<br/>unmappedSourceChanges<br/>或过滤 .md 后的 unmappedChanges"]
  F --> G["3b) missingSources<br/>文章缺 source_files"]
  G --> H["4) qualityIssues<br/>kind=quality"]
  H --> I["5) indexOk === false<br/>kind=index"]
  I --> J["6) extraBlockers<br/>调用方硬阻塞"]
  J --> K{"blockers/failed/missing<br/>全部为空?"}
  K -->|是| L["outcome=done"]
  K -->|否| M{"writtenCount===0<br/>且存在失败/缺页/阻塞?"}
  M -->|是| N["outcome=failed"]
  M -->|否| O["outcome=partial"]
  L --> P["canAdvanceBaseline=true"]
  O --> Q["canAdvanceBaseline<br/>outcome==='done' ||<br/>(outcome==='partial' && writtenCount>0 && blockers.length===0)"]
  N --> R["canAdvanceBaseline=false"]
```

要点：

1. **缺页与失败分开记账**：`plan.actions` 中 `action === 'write'` 但既不在 `okNames` 也不在 `failed` 的名字记为 `missing-article`；`plan.requiredNames` 与 `options.expectedNames` 同样做缺页核对（后者服务无 `plan` 的 `full` 编译通道）。两者处置不同，因此去重后分别入 blockers。
2. **未归属变更只算源码变更**：优先取 `plan.unmappedSourceChanges`；否则从 `plan.unmappedChanges` 中过滤 `/\.md$/i`。`README.md` / `CodeWiki.md` / `CHANGELOG` 未被引用的常态不应让正常增量永远落入 `partial`。
3. **质量与索引**：`options.qualityIssues` 逐条转 `kind:'quality'`；`options.indexOk === false` 追加 `kind:'index'`；`options.extraBlockers` 支持字符串或 `{kind, detail}` 对象（例如 git base 不可达导致的 full 退化、执行器整体失败）。
4. **`failed` 判据**：仅当 `writtenCount === 0` 且存在失败、缺页或阻塞时为 `failed`；「写成了一部分」即 `partial`，既不等于失败也不等于成功。
5. **`canAdvanceBaseline` 的刻意严格性**：源码注释记录了 `.tmp-cab-probe` 探针实测（2026-10-30）——`partial` 必然至少带一条 blocker（6 类降级来源每类都会 push blocker），因此 `partial` 分支当前不可达，行为等价于 `outcome === 'done'`。写成显式形式是为了区分「done-only」与「有成果且无硬缺陷」两种语义，并与 [Engine_orchestration_and_quality_control/native_output_validation_and_quality/engine_result_contract_and_quality_gate.md](engine-result-contract-and-quality-gate.md) 的通道口径对齐：本函数服务的 blocker 含「未归属变更」「缺页」这类「没消化完」语义，一旦放宽就会把未消化变化记成已消化，下一轮这些变化不再触发文章更新，wiki 会静默落后于代码。

### 2.3 `buildUpdateRecord` 记录结构

`buildUpdateRecord({ jobId, scope, changeSet, plan, results, outcome, wikiPath, qualityIssues, notes, startedAt, finishedAt })`：

- 若未显式传 `outcome`，调用 `judgeOutcome({ plan, results, options: { qualityIssues } })` 得到裁决。
- 顶层字段：`version`、`jobId`、`scope`（默认 `'auto'`）、`startedAt`、`finishedAt`、`baseCommit`、`headCommit`、`outcome`、`blockers`、`canAdvanceBaseline`、`writtenCount`、`failedCount`、`notes`（保留最后 20 条）、`wikiPath`。
- `changeSet` 摘要：`state`、`ok`、`fallback`、`reason`、`counts`（committed / staged / unstaged / untracked / deleted / renamed / ignored 的条数）、`sourceChanges`、`ignored`；**不塞整张图与任务快照**。
- `plan` 摘要：`version`、`fileLevel`、`needsFull`、`fullReason`、`summary`、`counts`、`changedComponents` / `cosmeticComponents` / `structuralComponents`、`actions`、`unmappedChanges`、`routedTo`、`missingSources`、`warnings`。每个 `action` 保留 `name`、`action`、`reason`、`sources`、`changedComponents`、`impactedBy`、`newFiles`、`staleIssues`，其中 `reason` 为必填项（缺省空串），是「可复盘」的最低要求。
- `results`：`name`、`ok`、`stopReason`、`error`（截断 300 字）。
- `qualityIssues`：`name`、`issue`（截断 300 字）。

### 2.4 IO 助手与展示文案

- `recordPath(wikiPath)`：`path.join(wikiPath, ...UPDATE_RECORD_REL.split('/'))`，跨平台安全拼接。
- `saveUpdateRecord(wikiPath, record, fsImpl = fs)`：无 `wikiPath` 直接返回 `{ok:false, reason:'没有 wiki 路径'}`；否则 `mkdirSync(..., {recursive:true})` 后写 `${JSON.stringify(record, null, 2)}\n`，异常统一转为 `{ok:false, reason}`（截断 200 字）。`fsImpl` 注入便于单测。
- `describeOutcome(outcome, blockers = [])`：
  - `done` → `完成（所有变化已消化）`
  - `partial` → `部分完成（N 项未满足：首条 blocker 摘要）`
  - `cancelled` → `已取消`
  - `failed` → `失败（首条 blocker 摘要或「无可用成果」）`
  - 其他 → 原样字符串或 `未知`

### 2.5 落盘位置与 `jobs.json` 摘要

`index.js` 的 `saveRecord(job, judged, { outDir = null })` 是主要调用点：

- 常规路径：写入 `job.wikiPath` 下的 `.codewiki/temp/update-record.json`，`job.updateRecord` 仅保存 `{path, outcome, blockers, canAdvanceBaseline}` 摘要或失败时的 `{path:null, outcome, reason}`，避免 `/tmp/dsh-codewiki-jobs.json` 无限膨胀。
- 原生通道例外（`outDir = nativeRecordDir()`，默认 `%TEMP%/dsh-codewiki-native-records/<jobId>`）：原生通道的提交发生在落地器内部，记录要等落地结果出来才写得成。若写回 `.codewiki/temp/`，就会在提交之后留下未跟踪文件 `?? .codewiki/temp/update-record.json`，无变化轮「零副作用」失效。因此原生通道将记录写到仓库外，路径随 job 出去，可复盘性不丢而工作区保持干净。
- 生成或写入异常均只记 `job.notes`，不影响编译终态。

`finishJob(job, outcome, blockers)`（`index.js`）使用 `describeOutcome` 写入终态 note，并设置 `job.outcome`、`job.blockers`、`job.deliveryComplete = stage === 'done' && blockers.length === 0`、`job.canAdvanceBaseline = job.baselineAdvanced === true`；`jobSummary` 再把 `outcome`、`blockers`、`blockerCount`、`canAdvanceBaseline`、`updateRecord` 暴露给 `codewiki_progress` 与面板 `GET /api/codewiki/jobs`。

## 3. 自动更新防死循环守卫：`lib/auto-update-guard.js`

### 3.1 配置指纹 `configFingerprintOf`

```javascript
export function configFingerprintOf(c) {
  return JSON.stringify([
    String(c?.batchProvider ?? ''),
    String(c?.batchModel ?? ''),
    String(c?.requestLimit ?? ''),
    String(c?.updateRung ?? ''),
  ])
}
```

只纳入四个决定编译能力/预算的配置项（`liveConfig` 的字段，定义见 `index.js` 的 `Config`）：

| 字段 | 含义 |
| --- | --- |
| `batchProvider` | 编译模型提供商 |
| `batchModel` | 编译模型 id |
| `requestLimit` | 单模块写作 LLM 请求上限（默认 300，硬顶 1000） |
| `updateRung` | 增量档位（`0`/`1`/`2`/`3`/`3b`，留空=上游默认 3） |

使用 `String(... ?? '')` 归一化，缺失与空串等价；**不含凭证**，因此指纹可安全持久化进 `jobs.json` 的 `configFingerprint` 字段（`submit` 在任务创建时写入）。任务创建后用户调整了上述任一配置，当前指纹与 `lastPartial.configFingerprint` 不一致，即视为「配置已变化，自动恢复增量编译」，避免用户换了模型/提高了请求上限后仍被旧 partial 循环卡住。

### 3.2 `evaluateAutoUpdatePause` 判定流程

```mermaid
flowchart TD
  A["输入: cwd, jobs, curBaseCommit,<br/>configFp, maxStreak=3, sourceDirty"] --> B["按 cwd 过滤 jobs<br/>按 createdAt/finishedAt 升序排序"]
  B --> C["从尾部倒序计数 streak<br/>partial 计数并记 oldestPartial<br/>IN_PROGRESS_STAGES 跳过<br/>遇到其它终态 break"]
  C --> D["找最后一个 partial<br/>lastPartial 计算 latestBase"]
  D --> E["计算 baseChanged / configChanged /<br/>nonPartialTerminalBetween"]
  E --> F{"streak >= maxStreak?"}
  F -->|是| G{"baseChanged?"}
  G -->|是| H["paused:false<br/>编译基线已变化，自动恢复"]
  G -->|否| I{"nonPartialTerminalBetween?"}
  I -->|是| J["paused:false<br/>中间已有新的非 partial 终态任务"]
  I -->|否| K{"configChanged?"}
  K -->|是| L["paused:false<br/>编译模型或请求上限配置已变化"]
  K -->|否| M["evaluateDirtySourcePause"]
  F -->|否| M
  M --> N{"sourceDirty 且无恢复条件<br/>且最近终态为 partial<br/>且带 uncommitted-input blocker?"}
  N -->|是| O["paused:true, streak:1<br/>源码未提交暂停"]
  N -->|否| P{"streak >= maxStreak?"}
  P -->|是| Q["paused:true<br/>连续 N 轮 partial 暂停"]
  P -->|否| R["paused:false, reason:''"]
```

关键设计：

1. **只比对编译基线 `baseCommit`，不用 git HEAD**：`partial` 轮也会 `git commit` wiki 产物让 HEAD 每轮前移；若拿 HEAD 比对，守卫永远不会触发。`curBaseCommit` 来自 `_meta.yaml` 的 `last_compiled_commit`（`index.js` 的 `readCompiledBaseline`），`latestBase` 来自最近 `partial` 任务的 `changeSet.baseCommit`。
2. **`IN_PROGRESS_STAGES`**：`['', 'queued', 'articles', 'prepare', 'running', 'submitting', 'cancelled']`。倒序计数时跳过这些阶段，以便「中间还夹着进行中任务」时仍能数到连续 partial；同时 `cancelled` 既不算成功消化，也不算源码/模型导致的 partial，跳过它往前数，避免用户取消一次就把连续 partial 计数清零。
3. **`stageOf(j) = String(j?.stage || j?.outcome || '')`**：兼容 `stage` 与 `outcome` 两种字段写法（历史任务可能只留其一）。
4. **三个自动恢复条件**（仅在 `streak >= maxStreak` 时先检查）：
   - `baseChanged`：编译基线已变化（`latestBase.slice(0,7) → curBase.slice(0,7)`），说明有新代码被提交并推进了基线；
   - `nonPartialTerminalBetween`：从 `oldestPartial` 起存在新的非 partial、非进行中终态任务（如手动 `done` 编译），说明已有一次成功消化；
   - `configChanged`：当前 `configFp` 与 `lastPartial.configFingerprint` 不同。
5. **连续 partial 暂停**：`streak >= maxStreak`（默认 `DEFAULT_PARTIAL_PAUSE_STREAK = 3`）且无恢复条件时返回 `{paused:true, streak, reason}`，说明已暂停本仓库以免重复重写同一批文章；推进编译基线、提交新代码触发基线推进、调整编译模型/请求上限或手动点编译后会自动恢复。
6. **脏源码暂停 `evaluateDirtySourcePause`**：即使 `streak < maxStreak`，若 `sourceDirty` 为真、无上述恢复条件、最后一个终态是 `partial` 且其 `blockers` 含 `uncommitted-input`（`detail` 包含该串或 `kind` 等于该值，见 [质量门缺陷类别](engine-result-contract-and-quality-gate.md) 的 `GATE_DEFECT_KINDS`），立即返回 `{paused:true, streak:1, reason}`，提示提交或 stash 未提交源码改动后自动恢复。这防止了「工作区一直脏 → 编译基线永远推不动 → 自动调度反复全量/增量重跑」的另一种死循环。

### 3.3 在自动调度中的接入

`index.js` 的 `autoScan`（60s 心跳，实际扫描间隔由 `autoUpdateMin` 控制，最小 5 分钟）在每个已编译仓库上、通过排除清单/worktree/主分支/空源码/首次编译确认等闸门之后调用：

```javascript
const pauseInfo = evaluateAutoUpdatePause({
  cwd,
  jobs: typeof service.listRaw === 'function' ? service.listRaw() : jobList,
  curBaseCommit: String(readCompiledBaseline(path.join(cwd, '.codewiki')) || ''),
  configFp: configFingerprintOf(c),
  maxStreak: DEFAULT_PARTIAL_PAUSE_STREAK,
  sourceDirty: hasUncommittedSource(cwd),
})
```

- `service.listRaw()` 返回 `{cwd, stage, createdAt, finishedAt, blockers, changeSet, configFingerprint}`，正是守卫所需的最小字段集（见 [作业持久化与日志](documentation-state-change-tracking-and-job-persistence-job-persistence-and-logs.md)）。
- `hasUncommittedSource(cwd)` 用 `git diff --name-only HEAD` 与 `git ls-files --others --exclude-standard` 检查非 wiki 产物（`.codewiki` 与 `CodeWiki.md` 之外）的未提交源码改动。
- 暂停时 `lastScanSkipped++`，将 `{cwd, reason, streak, at}` 记入 `schedState.autoPausedRepos`，并由 `noteAutoScanOnce` 每小时最多打印一次 `[codewiki] 自动更新暂停 <cwd>：<reason>`；未暂停时删除该仓库的暂停记录，继续 `generateDef.execute({cwd, scope:'auto', auto:true, confirmed:true}, {})`。

## 4. 数据流与端到端流程

```mermaid
sequenceDiagram
  participant AS as autoScan (index.js)
  participant G as auto-update-guard.js
  participant TS as JobService.submit
  participant NR as runNativeJob / quality-gate
  participant UR as update-record.js
  participant FS as jobs.json / update-record.json

  AS->>FS: listRaw() 读取历史任务
  AS->>G: evaluateAutoUpdatePause(cwd, jobs, curBaseCommit, configFp, sourceDirty)
  G-->>AS: {paused, streak, reason}
  alt paused = true
    AS->>AS: 记入 autoPausedRepos 并跳过本仓库
  else paused = false
    AS->>TS: submit(scope=auto, auto=true)
    TS->>FS: job.configFingerprint = configFingerprintOf(liveConfig(config))
    TS->>FS: 落盘 submitting 占位 → articles
    TS->>NR: runNativeJob(...)
    NR-->>TS: EngineResult {outcome, blockers, canAdvanceBaseline, gate, apply}
    TS->>UR: buildUpdateRecord(changeSet, plan, results, judged)
    UR-->>TS: versioned record
    TS->>UR: saveUpdateRecord(outDir || wikiPath, record)
    UR->>FS: 写 update-record.json (仓库外或 .codewiki/temp/)
    TS->>TS: finishJob(job, outcome, blockers)
    TS->>FS: flush() 写 jobs.json（仅摘要）
  end
```

```mermaid
stateDiagram-v2
  [*] --> queued: submit 命中项目闸门
  queued --> articles: 轮到执行
  [*] --> articles: submit 立即执行
  articles --> done: judgeOutcome 无 blockers 且无失败/缺页
  articles --> partial: 有成果但完整性不成立
  articles --> failed: 0 篇成功且有失败/缺页/阻塞
  articles --> cancelled: 用户取消
  partial --> partial: 自动更新连续 >=3 轮且基线未变 → 守卫暂停
  partial --> articles: 基线推进 / 新非 partial 终态 / 配置变化 / 手动编译
  cancelled --> articles: 用户重新提交（cancelled 不计入连续 partial）
```

## 5. 依赖与关联模块

| 依赖 | 方向 | 说明 |
| --- | --- | --- |
| `lib/change-set.js` | 数据上游 | 提供 `ChangeSet`（`state`、`baseCommit`、`headCommit`、`sourceChanges`、`ignored` 等），被 `buildUpdateRecord` 裁剪为摘要；见 [变更追踪与 Git 路径](documentation-state-change-tracking-and-job-persistence-change-tracking-and-git-paths.md) |
| `lib/job-store.js` | 数据上游 | `listRaw()` 提供守卫所需的历史任务最小字段集，`TERMINAL_STAGES` 与本模块 `TERMINAL` 语义一致；见 [作业持久化与日志](documentation-state-change-tracking-and-job-persistence-job-persistence-and-logs.md) |
| `lib/engine/quality-gate.js` | 数据上游 | `uncommitted-input` / `quality` / 索引等缺陷与降级来源进入 blockers；见 [质量门与结果契约](engine-result-contract-and-quality-gate.md) |
| `index.js` | 调用方 | `Config` / `liveConfig` 定义指纹四字段；`saveRecord`、`finishJob`、`jobSummary`、`submit`、`autoScan` 串联两模块；入口与任务控制见 [Extension_entry_point_and_job_controls.md](extension-entry-point-and-job-controls.md) |
| `client.js` | 展示下游 | 面板根据 `outcome` / `blockers` / `describeOutcome` 展示三态差异；见 [Web_client_panel.md](web-client-panel.md) |
| `package.json` / `cordis.patch.yml` | 配置 | `package.json` 的 `version: 0.22.1`、`engines.node >= 24.9.0` 与 `dsh.bundle.patch: ./cordis.patch.yml` 决定插件装载与配置覆盖方式；`autoUpdate` 默认 `false`、`autoUpdateMin` 默认 30、`requestLimit` 默认 300、`updateRung` 留空走上游默认，配置覆盖时注意同 id 覆盖条目为整对象替换，未写键回落到 `Config` 默认值 |

## 6. 可测试性与不变量

两个模块均设计为纯函数（仅 `saveUpdateRecord` 持有一个可注入的 `fsImpl` 默认参数），便于离线单测：

- 构造不同的 `plan.actions`、`results`、`qualityIssues`、`indexOk`、`extraBlockers` 验证 `judgeOutcome` 的 blocker 分类与 `canAdvanceBaseline` 严格性；
- 构造 `jobs` 数组验证 `evaluateAutoUpdatePause` 的连续 partial 计数（跳过 `cancelled` 与进行中阶段）、三个恢复条件、以及 `evaluateDirtySourcePause` 的提前暂停；
- 用 `configFingerprintOf` 验证四个字段变化/缺失时的指纹稳定性；
- 用临时目录 + 假 `fsImpl` 验证 `saveUpdateRecord` 的路径与失败返回。

不变量清单：

1. `TERMINAL` 与 `job-store.js` 的 `TERMINAL_STAGES` 一致，且 `isTerminalStage` 对 `null`/`undefined` 返回 `false`。
2. `partial` 必然带至少一条 blocker，因此 `canAdvanceBaseline` 在 `judgeOutcome` 中实际仅 `done` 为真；基线只代表「所有变化已被消化」。
3. 更新记录 job 内只存路径与摘要，不存整图/长任务快照；凭证不进入 `configFingerprintOf` 与 `jobs.json`。
4. 守卫只比对编译基线 `_meta.yaml last_compiled_commit`，不比对 git HEAD；`cancelled` 永不清零连续 partial 计数，也永不作为自动恢复依据。
