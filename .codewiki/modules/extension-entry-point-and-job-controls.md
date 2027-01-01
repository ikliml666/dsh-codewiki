---
title: 插件入口与任务控制（Extension_entry_point_and_job_controls）
type: module
source_files:
  - index.js
tags: []
generated_by: fsoft-native
fsoft_page: Extension_entry_point_and_job_controls.md
---
# 插件入口与任务控制（Extension_entry_point_and_job_controls）

`index.js` 是 `@ikliml666/dsh-codewiki`（cordis 插件 id 为 `codewiki`）的唯一插件入口与任务控制中枢。它把 DeepSeek Harness（DSH）宿主提供的 `llm`、`tools`、`webServer`、`workspaceRegistry`、`userQuestions`、`configEditor`、`schedule`、`systemPrompt` 等服务编织在一起，对外暴露 4 个模型工具与一组仅回环可访问的 HTTP 端点，对内维护一个持久化、可跨实例接管的后台任务机（JobService），并把实际编译委托给原生 FSoft Python 引擎裁决链。

页面定位：本文聚焦**入口装配、配置边界、工具契约、任务状态机、控制端点与调度器**；引擎裁决链、质量门与落地器见 [Engine_orchestration_and_quality_control.md](engine-orchestration-and-quality-control.md)，任务现场与日志的具体格式见 [Documentation_state,_change_tracking,_and_job_persistence.md](documentation-state-change-tracking-and-job-persistence.md)，前端面板渲染见 [Web_client_panel.md](web-client-panel.md)，打包与安装方式见 [Build,_packaging_and_configuration.md](build-packaging-and-configuration.md)。

---

## 1. 模块职责总览

| 职责域 | 主要导出 / 内部实现 | 说明 |
| --- | --- | --- |
| 插件生命周期 | `apply(ctx, config)`、`name`、`Config` |  cordis 入口：注入宿主服务、创建并启动 JobService、注册工具与 Web 路由、装载搜索/提醒/自动调度/脏工作区清理，并通过 `ctx.effect` 返回释放函数 |
| 配置解析与闸门 | `liveConfig`、`updateOptionsOf`、`retiredConfigKeys`、`nativeChannelFor`、`resolveNativePython`、`nativeEnginePlan`、`effortError`、`resolveModelEfforts` | 将 schemastery 配置对象（含 `.get()` 包装形态）归一为运行参数；检测升级遗留的死配置键；构造原生引擎子进程环境（占位 key 传递凭证） |
| 工具层 | `cwToolDefinition`、`generateToolDefinition`、`updateToolDefinition`、`progressToolDefinition`、`createDialogHelpers` | 4 个工具：`cw`、`codewiki_generate`、`codewiki_update`、`codewiki_progress`；首次编译与取消排除通过宿主 `userQuestions` 原生卡片征求用户表态 |
| 任务机 | `createJobService(config)`，返回 `submit` / `cancel` / `list` / `listRaw` / `findSummary` / `findActive` / `listActiveCwds` / `start` / `stop` / `tick`；`jobSummary`、`progressView`、`autoCommitState` | 10s 节拍推进任务，10s 级心跳 + 跨进程 tick 锁，429 限流接力，跨实例孤儿接管，原生引擎长任务三段式（启动 → 等结果 → 收割） |
| 判态与准入 | `parseStatus`、`normalizeArticlePath`、`detectLinkedWorktree`、`mainBranchGate`、`isWorktreeCwd`、`hasCompilableSources`、`isDeadCompileTarget`、`isDeadCompileTargetAsync`、`idleNativeReason`、`scanRepoFiles` | 统一「能不能编译 / 要不要编译」的闸门，带 TTL 缓存，避免在 HTTP 热路径同步执行 `git` 或全树扫描 |
| 排除清单 | `splitExcludeList`、`excludedItem`、`matchingExcludeItems`、`addExcludeItem`、`removeExcludeItems`、`workspaceFilterPaths` | 换行/分号/逗号分隔的绝对路径清单，支持父目录覆盖语义与工作区过滤 |
| 自动提交 | `autoCommitWiki`、`commitHintText`、`hasUncommittedSource`、`reposFileFor` | 只提交 `WIKI_PATHS = ['.codewiki', 'CodeWiki.md']`，主题分支提交后 `--no-ff` 合并回原分支；失败时向会话系统提示注入一次性「产物待提交」提醒 |
| 本机面板后端 | `installWebServer`、`isLoopbackRequest`、`listModelCatalog` | 6 个 `auth: 'anonymous'` 但仅回环可访问的路由：任务、仓库总览、日志、模型目录、思考档位、控制 |
| 调度与集成 | `autoScan`、`syncDirtyCleaners`、`installSearchTools`、`workspaceOf`、`installUpdateReminder` | 自动更新扫描（含 `pendingConfirm` 与顽固 partial 暂停）、脏工作区清理会话同步、运行时检索工具注入、会话系统提示分区注入 |

---

## 2. 总体架构与依赖

```mermaid
flowchart TB
  HOST["DSH 宿主 cordis 上下文"]
  IDX["index.js 插件入口 apply"]

  subgraph HOSTSVC["注入的宿主服务"]
    LLM["llm"]
    TOOLS["tools"]
    WS["webServer"]
    WR["workspaceRegistry"]
    UQ["userQuestions / configEditor"]
    SCHED["schedule"]
    SP["systemPrompt / workingDirectory"]
    TRACE["fs/observed / agent/created / session/event"]
  end

  subgraph CORE["index.js 内部子系统"]
    CFG["Config / liveConfig / updateOptionsOf"]
    GATES["准入闸门 parseStatus / mainBranchGate / isDeadCompileTarget / idleNativeReason"]
    TOOLSET["4 个工具与提问卡片助手"]
    SVC["createJobService 任务机"]
    NAT["nativeChannelFor / nativeEnginePlan / startNativeRun"]
    WEB["installWebServer 回环路由"]
    SCAN["autoScan / syncDirtyCleaners"]
    COMMIT["autoCommitWiki / commitHintText"]
    REM["installSearchTools / installUpdateReminder"]
  end

  subgraph LIBS["lib 依赖层"]
    JOBSTORE["lib/job-store.js 持久化与跨实例锁"]
    JOBLOGS["lib/job-logs.js NDJSON 事件日志"]
    NATIVERUN["lib/engine/native-run.js 裁决链"]
    STATE["lib/engine/native-state.js 受管状态"]
    RECORD["lib/update-record.js / auto-update-guard.js"]
    CHANGE["lib/change-set.js / git-paths.js"]
    SEARCH["lib/search/tools.js / signals.js"]
    CW["bin/cw CLI + lib/compiled-wiki.js"]
  end

  HOST --> IDX
  HOST --> HOSTSVC
  LLM --> CFG
  LLM --> NAT
  TOOLS --> TOOLSET
  WS --> WEB
  WR --> WEB
  WR --> SCAN
  UQ --> TOOLSET
  SCHED --> SCAN
  SP --> REM
  TRACE --> REM
  TRACE --> SCAN

  IDX --> CFG
  CFG --> SVC
  CFG --> NAT
  TOOLSET --> GATES
  TOOLSET --> SVC
  TOOLSET --> CW
  GATES --> CW
  GATES --> CHANGE
  SVC --> JOBSTORE
  SVC --> JOBLOGS
  SVC --> NAT
  SVC --> COMMIT
  SVC --> RECORD
  WEB --> SVC
  WEB --> CW
  WEB --> JOBLOGS
  SCAN --> TOOLSET
  SCAN --> RECORD
  NAT --> NATIVERUN
  NATIVERUN --> STATE
  NATIVERUN --> COMMIT
  REM --> SEARCH
```

关键外部依赖的分工：

- `lib/job-store.js` 提供 `createJobsStore`（原子写、损坏隔离、跨进程 tick 锁）、`mergeJobLists`、`findActiveJob`、`reassignSession`、`heartbeat`、`adoptOrphan`、`lastSeenAt`、`planForeignJob`、`snapshotNativeRun`、`planNativeReplay`、`loadForIdempotency`、`normKey`。详见 [Documentation_state,_change_tracking,_and_job_persistence.md](documentation-state-change-tracking-and-job-persistence.md)。
- `lib/job-logs.js` 提供 `appendLog`、`readLogTail`、`logStats`、`logFileOf`，把引擎事件落为仓库外 NDJSON 文件；`index.js` 只把最近 40 条摘要放进内存与 `jobSummary`。
- `lib/engine/native-run.js` 的 `runNativeJob` 承载完整裁决链（环境锁 → 增量决议 → 工作区快照 → 模型桥 → 引擎 → 原始树留档 → 校对 → 质量门 → 受管状态采集 → 落地器 → 终态合成）。`index.js` 只负责「起进程 / 收进度 / 按结果判终态」，绝不在 tick 中重写裁决。详见 [Engine_orchestration_and_quality_control.md](engine-orchestration-and-quality-control.md)。
- `lib/search/tools.js` 与 `lib/search/signals.js` 实现 `codewiki_search` / `codewiki_read` 及上下文信号；`index.js` 的 `installSearchTools` 与 `workspaceOf` 负责把它们挂到 agent 工具注册表。详见 [Native_workspace_analysis,_search,_and_validation_toolchain.md](native-workspace-analysis-search-and-validation-toolchain.md)。

---

## 3. 配置边界与原生引擎通道

### 3.1 配置 Schema 与运行参数

`Config` 使用 `@deepseek-ai/schemastery` 声明全部字段，均为 `.volatile()`；安装与覆盖方式（`cordis.patch.yml`、`package.json`）见 [Build,_packaging_and_configuration.md](build-packaging-and-configuration.md)。`liveConfig(config)` 用 `val(x)` 兼容 schemastery 对象（有 `.get()` 方法）与普通字面量，并施加安全归一：

| 配置组 | 关键字段 | 归一规则与作用 |
| --- | --- | --- |
| 编译模型 | `batchProvider`、`batchModel`、`batchReasoningEffort`、`effortByStage`、`fallbackProvider/Model/ReasoningEffort` | 模型**无默认值**：留空在 `submit` 的唯一模型通道校验处显式报错；`effortByStage` 过滤空值，按阶段名（graph/cluster/articles/proofread/validate/index/baseline/commit）兜底 |
| 预算与熔断 | `requestLimit`、`emptyStreakLimit` | `requestLimit` 非正值退回 `DEFAULT_REQUEST_LIMIT = 300`，硬顶 1000；`emptyStreakLimit` 负值/非数字退回 3，0 表示关闭熔断 |
| 并发 | `serialProjects`、`parallelProjects` | `serialProjects !== false` 时 `parallelLimit = 1`；否则取 `parallelProjects`（1–4，默认 2） |
| 产物与提示 | `autoCommit`、`articleLanguage`、`updateReminder`、`techdocs` | `autoCommit` 默认开；`techdocs` 默认关（附加站点产物会让每轮提交多出约 37 个文件） |
| 搜索 | `searchEnabled`、`semanticEnabled`、`searchIndexWaitMs` | `searchEnabled` 默认 true，控制 `installSearchTools`；`semanticEnabled` 默认 false（显式 semantic 查询返回 `SEMANTIC_DISABLED`） |
| 定时与范围 | `autoUpdate`、`autoUpdateMin`、`mainBranchOnly`、`workspaceOnly`、`excludePaths`、`dirtyWorkspaceTask/Model/IntervalMin` | `autoUpdateMin` 最小 5 分钟；`workspaceOnly` 同时约束面板过滤与自动调度 |
| 原生引擎 | `nativeEngine`、`nativeEnginePython`、`nativeEngineEntry`、`nativeEngineTimeoutMs` | `nativeEngine !== false` 才透出 true（避免「开关打开却静默走旧路径」）；超时 0 表示用默认 180 分钟 |
| 增量档位 | `updateRung`、`updateTauNb/Grow/Full/Tree` | 留空 = 不向引擎传值、沿用上游默认；`updateOptionsOf` 校验 `updateRung ∈ {0,1,2,3,3b}` 与四个 `0–1` 阈值，非法值在 `submit` 阶段即以 job 失败告终 |

`retiredConfigKeys(raw)` 在启动时对比 `cordis.patch.yml` 原始覆盖键与 `Config.dict`，`warnRetiredConfigKeys` 对未知键发出告警，避免升级后旧参数静默失效。

### 3.2 原生通道选择与环境构造

```mermaid
flowchart LR
  A["liveConfig cfg"] --> B{"nativeEngine === true?"}
  B -- 否 --> N["返回 null 编译明确失败"]
  B -- 是 --> C["effectiveScope = scope 或按 kind 推导 full/stale/auto"]
  C --> D{"scope ∈ full/stale/auto?"}
  D -- 否 --> N
  D -- 是 --> E["resolveNativePython 配置 > DSH_CODEWIKI_PYTHON > PATH python"]
  E --> F["nativeChannelFor 返回 python/entry/timeoutMs/scope"]
  F --> G["nativeEnginePlan 注入 UTF-8 与 CODEWIKI_NO_KEYRING=1"]
  G --> H{"bridge 已建立?"}
  H -- 是 --> I["设置 CODEWIKI_BASE_URL / CODEWIKI_API_KEY 占位 key / 主备模型名"]
  H -- 否 --> J["仅环境编码变量"]
```

`nativeEnginePlan(channel, { bridge, model, clusterModel })` 的关键约束：真实凭证从不进入子进程环境与日志，只传桥随机生成的 `placeholderKey`；模型名必须由调用方显式传入（`llm-bridge` 返回对象不含 `model` 字段），否则 `CODEWIKI_MAIN_MODEL` 为空会在 cluster 阶段以 `engine-model` 失败。环境脚本 `tools/fsoft-engine/setup-env.sh` 负责构造闭合的 Python venv（冻结快照 `--no-deps` 安装、editable 安装引擎本体、`pip check`、grammar 预下载、import 冒烟）。

---

## 4. 准入闸门与判态逻辑

所有提交入口（`cw` 之外的 `codewiki_generate` / `codewiki_update` / 面板 `compile` / `confirm` / 自动调度）共享同一套闸门，避免「同一个仓库在不同入口被不同规则放行」。

```mermaid
flowchart TD
  S["提交请求 cwd / scope / auto"] --> N["normalizeCwd 归一化 Windows MSYS /e/... 盘符"]
  N --> E{"excludePaths 命中?"}
  E -- 是 --> XEX["工具路径弹取消排除卡片 / 提交路径报错"]
  E -- 否 --> W{"detectLinkedWorktree 是 linked worktree?"}
  W -- 是 --> XW["拒绝或 auto 静默跳过"]
  W -- 否 --> B{"mainBranchOnly 且非主分支?"}
  B -- 是 --> XB["拒绝或 auto 静默跳过"]
  B -- 否 --> D{"auto 且 hasUncommittedSource?"}
  D -- 是 --> XD["跳过自动编译，等待脏工作区清理"]
  D -- 否 --> SRC["清缓存后 hasCompilableSources(cwd)"]
  SRC -- 无源码 --> XS["拒绝或 auto 静默跳过"]
  SRC -- 有源码 --> R["rememberRepo 登记 REPOS_FILE"]
  R --> IDEM["findActiveJob 幂等检查 / reassignSession"]
  IDEM --> SUB["submit 创建 job 并进入项目闸门"]
```

- `parseStatus(stdout)` 解析 `cw status` 三态与逐行清单：`No wiki found` → `missing`、`has not been compiled yet` → `uncompiled`、`Wiki is up to date` → `clean`；其余按 `M <file>` / `! <article>` 收集变更与过期文章，并过滤 `.codewiki/` 产物变更（编译基线落在产物提交之前，故 `git diff` 必然包含整批产物，不过滤会导致刚编完仍显示「有变更」）。`normalizeArticlePath` 将 `\` 归一为 `/`（纵深防御，兼容旧二进制）。
- `detectLinkedWorktree` 比较 `git rev-parse --git-dir` 与 `--git-common-dir` resolve 后的路径；linked worktree 不为它编译 wiki，避免与主仓库产物互相覆盖。结果由 `isWorktreeCwd` 缓存 60s；HTTP 热路径使用 `{ cachedOnly: true }`，绝不在 2s 轮询里同步 `spawnSync git`。
- `mainBranchGate` 优先取 `origin/HEAD` 指向的分支，回退本地 `main`、`master`，都没有时退回当前分支（不误伤自定义主干仓库）；带缓存 60s。
- `hasCompilableSources` 使用 `scanRepoFiles`（黑名单目录 + 二进制后缀 + 单文件 256KB + 最多 2000 文件）判断是否存在可编译源码。「有源码」缓存 10 分钟，「无源码」只缓存 `DSH_CODEWIKI_SOURCE_PROBE_EMPTY_TTL_MS`（默认 60s），手动入口先 `clearSourceProbeCache` 再判。`isDeadCompileTarget` / `isDeadCompileTargetAsync` 统一判定「worktree 或目录存在但为空壳」，目录已被删除不算 dead（保留历史记录价值）。
- `idleNativeReason({ cwd, wikiPath })` 是乐观空转闸门：读 `_meta.yaml:last_compiled_commit`，合并四路变更与上轮 `unconsumed`，确认受管状态齐备、无 `forceFullReason` / `missingRepair` 待补、且 `consumedRange.headCommit` 与基线之间的区间也无源码变化，才返回跳过原因；任何一项判不准都返回 `null`（照常提交）。此闸门既用于增量提交前，也用于排队任务开跑前二次核对。

核心辅助函数索引：`readJsonFile(p)` 提供容错 JSON 读取（失败返回 `null`）；`mapLimit(items, limit, fn)` 内部的 `worker` 实现有界并发（用于 `/api/codewiki/repos` 的 8 路并发扫描）；`runCw` 内部的 `onAbort` 监听 `AbortSignal` 并以 `SIGKILL` 终止子进程。

---

## 5. 工具契约与用户确认

| 工具名 | 作用 | 关键入参 / 输出 |
| --- | --- | --- |
| `cw` | `cw` Rust CLI 薄封装 | `cwd`、`args`；仅允许 `init/status/index/meta/path/projects/setup/uninstall`；输出 `exitCode/stdout/stderr/timedOut`，120s 超时 |
| `codewiki_generate` | 判态并**提交**后台编译任务，立即返回 | `cwd`、`scope ∈ {auto, full, stale}`、`language`、`unexclude`（内部还有 `auto`、`confirmed`）；输出 `state`、`submitted`、`jobId`、`stage`、`wikiPath`、`notes` |
| `codewiki_update` | 固定 `scope=auto` 的日常维护快捷入口 | 复用 `generateDef.execute`，注入引导文案「提交后本步收尾、不要等待/轮询」，错误文案中的工具名替换为 `codewiki_update` |
| `codewiki_progress` | 只读查看进度，立即返回 | 可选 `cwd` 或 `jobId`；输出 `jobs[]`，每项含 `stage/progress/writtenCount/failedCount/taskList/nativeStage/nativePercent/nativeLogs/logFile/tps/usage/autoCommit/error` |

`progressView(job)` 在 `jobSummary` 之上按 `taskList` 计算完成百分比；`jobSummary(job, { panel })` 是面板与 `codewiki_progress` 的共同数据源，裁剪 `nativeResult` 为 `{ outcome, stage, gate.outcome, apply.outcome }`，`nativeLogs` 仅保留最近 40 条，`blockers` 在面板模式最多 3 条、非面板最多 20 条，并聚合 `tpsSamples` 计算吞吐 `tps` 与 `avgTtftMs`。

### 5.1 首次编译与取消排除确认卡片

`createDialogHelpers(ctx, schedState)` 注入宿主 `userQuestions` 与 `configEditor`：

- `askUser(question, exec)` 通过 `uq.ask({ questions: [question], agent: exec.agent, signal: exec.signal })` 弹出原生提问卡片；服务不可用或无会话时返回 `{ ok:false, reason }`，工具走明确降级路径而不替用户决定。
- `editExcludePaths(mutate)` 是排除清单的唯一写路径，经 `configEditor.edit(ctx.fiber.entry, ...)` 持久化到同一个 `excludePaths` 配置项（volatile 热生效），返回 `{ added, removed }`；`onExcludeChanged` 递增 `schedState.excludeVersion` 使面板总览缓存签名失效。
- `firstCompileQuestion(cwd)`（选项：`确认` / `不编译（加入排除项）`）拦截「`missing`/`uncompiled` 且无 `confirmed` 且非用户卡片确认」的首次编译；`scope=full` **不能**绕过卡片，自动调度也不代劳（它把这类仓库放进 `pendingConfirm`）。
- `unexcludeQuestion(cwd, hits)`（选项：`取消排除并编译` / `仅取消排除` / `保持排除`）在模型传 `unexclude=true` 时弹出；命中父目录排除项时会在 `detail` 中说明影响范围。`matchingExcludeItems` 用于找出所有覆盖该 cwd 的排除项，取消时必须全部移除。

`renderExcludeOutcome(value)` 让排除终态保持中性（不向模型解释用户自己排除的仓库，避免模型追问原因），只有用户在卡片里表态时才输出 notes。

---

## 6. JobService 任务机与生命周期

`createJobService(config)` 是入口的核心：`TICK_MS = max(250, DSH_CODEWIKI_TICK_MS || 10000)`，`MAX_JOBS_KEPT = 30`，`ORPHAN_TAKEOVER_MS = max(60000, DSH_CODEWIKI_ORPHAN_TAKEOVER_MS || 5min)`。存储文件 `JOBS_FILE` 默认 `%TEMP%/dsh-codewiki-jobs.json`；仓库清单 `REPOS_FILE` 由 `reposFileFor(jobsFile, explicit)` 推导（把基名中的 `-jobs` 换成 `-repos`，`DSH_CODEWIKI_REPOS_FILE` 最优先），确保测试隔离不会污染宿主真实清单。

### 6.1 任务阶段与终态

```mermaid
stateDiagram-v2
  [*] --> submitting: submit 落占位防并发重复
  submitting --> queued: 项目闸门满（serialProjects / parallelLimit）
  submitting --> articles: 闸门空闲
  queued --> articles: tick 唤醒（activeIds 轮到）
  queued --> cancelled: cancel 且无执行器
  articles --> prepare: 原生引擎 env/graph/cluster
  prepare --> articles: 引擎 articles
  articles --> validate: 引擎 proofread/validate
  prepare --> validate: 引擎 proofread/validate
  validate --> index: 引擎 index/baseline
  index --> commit: 基线推进且提交完成
  articles --> done: runNativeJob outcome=done
  prepare --> partial: outcome=partial（基线不推进）
  validate --> partial: outcome=partial
  index --> partial: outcome=partial
  articles --> failed: 通道不可用 / 模型校验失败 / 引擎失败
  validate --> failed: 引擎崩溃 / 协议破坏
  index --> failed: 落地器异常
  articles --> cancelled: cancel 终止引擎进程树
  prepare --> cancelled: cancel
  validate --> cancelled: cancel
  done --> [*]
  partial --> [*]
  failed --> [*]
  cancelled --> [*]
```

终态语义（`TERMINAL = { done, partial, failed, cancelled }`）：

- `done`：完整成功，所有变化已消化，可推进基线；
- `partial`：写成的文章可入库，但有未消化变化或质量门阻塞，**绝不推进编译基线**，下一轮仍会看到这些变化；
- `failed`：没有可交付成果；
- `cancelled`：取消是终态，基线永不因半成品前移。若取消到达时原生结果已落地或执行器已结束，按真实结果收割，不把已提交产物改写成「未落地」。

面板粗粒度阶段与引擎九段契约的映射 `NATIVE_STAGE_TO_PANEL`：`env/graph/cluster → prepare`、`articles → articles`、`proofread/validate → validate`、`index/baseline → index`、`commit → commit`；同时单独保存 `job.nativeStage`、`nativePercent`、`nativeMessage`、`nativeStageTimings`，避免三层阶段被压平后丢失耗时信息。

### 6.2 `submit` 与取消

`submit` 顺序执行：排除 → worktree → 主分支 → 脏源码（仅 auto）→ 空壳 → `rememberRepo` → `mergeFromDisk` → `findActiveJob` 幂等（存在则 `reassignSession` 并返回 `{ job, existed:true }`）→ 创建 `submitting` 占位并 `persist` → 唯一模型通道校验（`batchProvider`/`batchModel`/`llmRef.stream`/`effortError` 档位校验/备选模型成对且不同于主模型/`updateOptionsOf`）→ 项目闸门（忙任务数达 `parallelLimit` 则进 `queued` 并寄存 `pendingStage`/`pendingTasks`）→ `flush` → `void tick()`。校验失败时 `fail(job, msg)` 并 `flush` 后抛错。

`cancel(jobId)` 设置 `cancelRequested`、写 note；若 `queued` 且无执行器则立即落 `cancelled`；若原生执行器在跑则调用 `nativeAborters.get(job.id).abort()`，但**不立即写终态**，由执行器/收割方按是否已进入落地事务决定真实终态（落地器不接 signal，一旦开始就会跑完，因此取消不会回滚已落盘成果）。

### 6.3 `tick` / `tickBody` 与多实例一致

```mermaid
flowchart TD
  T["tick 入口"] --> L{"acquireTickLock 跨进程锁"}
  L -- 未获得 --> R["本轮让路"]
  L -- 获得 --> B["tickBody"]
  B --> M["mergeFromDisk + syncCancelFlags + heartbeat"]
  M --> O["计算 activeIds 项目闸门"]
  O --> LOOP["遍历非终态 job"]
  LOOP --> F{"owner 属于其它实例?"}
  F -- 是 --> P["planForeignJob: LEAVE / VOID / ADOPT"]
  F -- 否 --> Q{"cancelRequested?"}
  P -- LEAVE --> LOOP
  P -- VOID --> FAIL["fail 作废排队项"] --> LOOP
  P -- ADOPT --> X["adoptOrphan 接管"]
  Q -- 是 --> C["按原生执行状态 abort 或收割后收尾"] --> LOOP
  Q -- 否 --> W{"stage === queued?"}
  W -- 是 --> A["在 activeIds 中则切到 articles"] --> NAT
  W -- 否 --> NAT["nativeChannelFor 校验并定时快照"]
  NAT --> TN["await tickNative: 收割结果或 startNativeRun"]
  TN --> LOOP
  LOOP --> FL["flush 按 dirtyIds 合并落盘"]
  FL --> RE["releaseTickLock"]
```

一致性机制：

- `store.acquireTickLock()` / `releaseTickLock(token)` 基于 `${file}.lock` 的 `wx` 独占创建与 mtime 判定（60s 陈旧锁强删），token 带 `instanceTag`，释放时校验归属，避免删掉别的实例的锁。
- `mergeFromDisk()` 使用 `loadIfChanged()` 的文件签名（mtime/ctime/size/ino + `.corrupt` 标记）避免无变化重复解析；`mergeJobLists({ mine, disk, dirtyIds })` 以「终态不复活」「磁盘终态胜出」「`dirtyIds` 保护本实例内存现场」「取消标记不可逆」四条规则合并，并回收被拥有者删除的幽灵任务。
- 只有状态变更经过 `touch(job)`（更新 `updatedAt`、标脏、加入 `dirtyIds`）才整写 `JOBS_FILE`；`flush` 在写前再次合并磁盘，禁止旧实例用过期快照覆盖新实例的活动 job。`stop()` 设置 `stopped = true` 使飞行中的 tick 入口与 `flush` 立即让路，防止任务被"复活"。
- `heartbeat` / `lastSeenAt` / `planForeignJob` / `adoptOrphan` 处理宿主重启：停更超过 `ORPHAN_TAKEOVER_MS` 的任务由本实例接管；`submitting` 或 auto 遗留的 `queued` 被 `VOID` 作废（避免永久占住闸门），其余按 `snapshotNativeRun` / `planNativeReplay` 保存的非敏感执行快照重跑，最多 `NATIVE_MAX_ATTEMPTS_DEFAULT` 次，并尽可能复用 `resumeDocsDir` 中已完成的叶子断点。

### 6.4 原生长任务三段式与 429 接力

`runNativeJob` 是一次可能持续上百分钟的长任务，不能塞进 10s tick，因此拆成：

1. `nativeRuns`（jobId → Promise）、`nativeResults`（jobId → EngineResult|null）、`nativeAborters`（jobId → AbortController）三个表；
2. `startNativeRun` 传入 `docsDir = os.tmpdir()/dsh-codewiki-native-<jobId>`（必须在仓库外，否则 `.codewiki/` 提前出现会被落地器判成 `wiki-missing`）、可选 `techdocsDir`、语言、请求上限、空产出阈值、原始树留档根 `nativeRawTreeDir()`、`deps.updateOptions`、`deps.chat`（语义校对单轮调用）、`deps.engineFor`、`deps.applyDeps`（`runCw` 与 `autoCommitWiki`，**故意不传 `ac.signal`**，保证落地事务不可中断）；
3. `onProgress` 映射面板阶段、累加 `nativeStageTimings`、按 `stage|percent|writtenCount` 去重写进度日志；`onLog` 经 `recordNativeLog` 同时写内存最近 40 条与仓库外 NDJSON（`appendLog`），并从桥请求采样 `tpsSamples`；
4. 执行器 `.then(res)` 将结果放入 `nativeResults` 并立即 `void tick()` 收割，缩短「git 已有产物提交但 jobs.json 仍非终态」窗口；`.finally` 清理非续跑场景的临时目录。

`tickNative` 收割时把 `res.usage`、`res.gate.articles`（`action === 'write'` 才算成功）、`res.blockers`、`res.apply.commit`、`baselineEligible`/`baselineAdvanced`、`res.error` 落到 job，调用 `saveRecord(job, judged, { outDir: nativeRecordDir() })` 把更新记录写到仓库外（`%TEMP%/dsh-codewiki-native-records`），再 `finishJob` 并 `flush`。

429 接力链路：`afterRateLimitOutcome` 使用纯函数 `decideRateLimitRelay({ rateLimited, cancelled, relayDepth, channelRejection, hasRetryAfter })` 判定 `none / relay / wait`；渠道级拒绝（`access_rejected`）立即停止接力；明确冷却或连续 `RATE_LIMIT_ALL_NODES_STREAK = 3` 个任务都 429 时进等待队列，`rateLimitRetryWaitMs` 优先取 `retryAfterMs`，其次解析错误消息「最早可于 <ISO> 再试」，否则默认 60s（上限 30 分钟）；`kickDeferredRelays` 在 tick 中提交到点接力。

---

## 7. 本机面板 HTTP 后端

`installWebServer(ctx, service, extra)` 通过 `ctx.inject(['webServer'])` 注册 6 个 `kind: 'exact'`、`auth: 'anonymous'` 的路由；`guard` 使用 `isLoopbackRequest` 仅允许 `127.0.0.1` / `::1` / `::ffff:127.0.0.1`，非回环写 403。

| 端点 | 方法 | 核心行为 |
| --- | --- | --- |
| `/api/codewiki/jobs` | GET | `service.list({ panel:true })`，按 `workspaceOnly` 过滤终态任务（非终态始终可见）、`cachedOnly` 排除 dead target、为 `queued` 注入 `queueAhead` / `queueAheadCount`；异常直接把错误栈前 8 行写进 500 响应体 |
| `/api/codewiki/repos` | GET | 合并 `service.list()`、`loadKnownRepos()` 与活动 cwd；`isDeadCompileTargetAsync` 并行剔除空壳；有界并发 8 跑 `cw status`（8s 超时）+ `countWikiArticles`；缓存签名 = 工作区 + 已知仓库 + 活动 cwd + `excludeVersion`；30s 新鲜度 + 单飞刷新 + SWR（`stale:true` 时后台刷新）；实时合并 `schedState` 调度与 `pendingConfirm` |
| `/api/codewiki/logs` | GET | `?jobId=&limit=`，返回 `readLogTail`、`logStats`、阶段与通道信息 |
| `/api/codewiki/models` | GET | `listModelCatalog(extra.llm ?? llmRef)`，缓存 30s；单个 provider 的 `listModels` 失败只在该条目附 `error` |
| `/api/codewiki/model-efforts` | GET | `?provider=&model=`，`resolveModelEfforts` 读 `resolveModelInfo` 的 `reasoning.efforts` / `defaultEffort`，缓存 60s |
| `/api/codewiki/control` | POST | `action: cancel`（`service.cancel`）、`refresh`（清 reposCache）、`compile`（带 `confirmed:true` 调编译入口）、`confirm`（从 `pendingConfirm` 摘除后编译） |

`pickOverviewJob(jobs)` 决定仓库总览展示哪条任务：活动任务优先，其次按 `updatedAt/finishedAt/createdAt` 取最新，避免「活动任务在跑，总览却标着三小时前的失败」。`workspaceFilterPaths(registry, config)` 兼容 DSH 0.4.0 移除了 `Workspace.path` 的 `registry.environments.mainDirectory(w.defaultEnvironmentId)` 形态；注册表抛错降级不过滤，但「已注册工作区却全部解析不出目录」时返回 `[]` 暂停自动编译而非全量放行。启动 800ms 后后台预热一次总览缓存。

---

## 8. 自动调度、脏工作区清理与系统提示

### 8.1 自动更新扫描 `autoScan`

60s 心跳、`autoUpdateMin`（默认 30 分钟）节流，`schedState` 记录每轮 `lastScanRepos/Submitted/Busy/Noop/Skipped/Pending` 与 `lastError`。扫描对象为 `loadKnownRepos()` 与 `service.list()` cwd 的并集；依次过滤：工作区过滤、`excludePaths`（同时清理 `pendingConfirm`）、worktree 缓存、主分支缓存、空壳目录。

首次编译确认判据是「`jobList` 无该 cwd 历史 **且** `cw status` 为 `missing`/`uncompiled`」的交集：命中则登记到 `pendingConfirm` 等用户在面板点「确认编译」，不替用户做决定。其余仓库先经 `evaluateAutoUpdatePause` 检查顽固 partial（连续 N 轮 partial 且基线/配置/源码未变则暂停，见 `lib/auto-update-guard.js`），再以 `confirmed: true` 调 `generateDef.execute({ scope:'auto', auto:true })`；按 `submitted` / `jobId`（幂等 busy） / 其余（noop）分别计数。

### 8.2 脏工作区清理

`syncDirtyCleaners` 从已知仓库与 job 历史中取 `isGitRepoDir` 候选，经 `lib/dirty-workspace-cleaner.js` 的 `syncDirtyCleanerTasks` 按宿主 `schedule` 服务创建/同步定时任务：在脏仓库新建独立会话提交未提交源码（不碰 `.codewiki/` 与 `CodeWiki.md`，不触发编译），间隔由 `dirtyWorkspaceIntervalMin` 控制（最小 5 分钟）。`ctx.on('session/event')` 监听标题带 `DIRTY_TASK_MARKER` 的会话，通过 `queueMicrotask` 调用 `agent.model.select` 切换到 `parseProviderModel(dirtyWorkspaceModel)` 指定的模型（默认 `workbuddy/hy4.1-flash`），不影响用户默认模型。

### 8.3 产物自动提交 `autoCommitWiki`

分支合并式提交的安全边界与流程：

```mermaid
flowchart TD
  A["autoCommitWiki cwd, jobId"] --> B["paths = 磁盘上存在的 WIKI_PATHS"]
  B --> C{"git 仓库 / HEAD / 无 MERGE_HEAD / 无 REBASE 目录 / 无冲突 / 未被 ignore / 有改动 / user.name+email 齐全?"}
  C -- 任一不满足 --> NO["返回 committed:false + reason，降级为提醒"]
  C -- 全部满足 --> D{"当前分支名非空?"}
  D -- detached HEAD --> E["commitOn 直接提交 mode=direct"]
  D -- 有分支 --> F["switch -c codewiki/wiki-<jobId> 存在则加后缀"]
  F --> G["addWikiPaths 按 pathspec 只暂存 WIKI_PATHS"]
  G --> H["commit --no-verify -m docs(wiki): ..."]
  H --> I[" finally 切回原分支"]
  I --> J["merge --no-ff --no-verify --no-edit 主题分支"]
  J -- 失败 --> K["merge --abort，保留主题分支，返回失败原因"]
  J -- 成功 --> L["branch -d 主题分支，返回 mode=branch"]
```

`addWikiPaths`（来自 `lib/git-paths.js`）与 `decodeGitPaths` 保证中文页名与路径转义正确；提交信息中的文章数只按实际暂存的正式 `.md` 计（排除 `_index.md`、`_native-state/` 底稿与状态文件）。`autocommitState(job)` 归一为 `committed / no-changes / pending`，是 `commitHintText(cwd, jobs)` 与系统提示 section 的唯一判据：只有 `pending` 且最后一次成功编译的 `finishedAt` 晚于 `.codewiki/` 与 `CodeWiki.md` 的最后一次 git 提交时间时，才注入一次性「产物待提交」提醒（60s TTL 缓存）。

### 8.4 搜索工具与系统提示注入

- `installSearchTools(ctx, config)`（受 `searchEnabled` 控制）注入 `workingDirectory`，`workspaceOf(exec)` 优先取 `workingDirectory.get(session)`，回退 `session.header.cwd`，缺失时抛 `WORKSPACE_UNAVAILABLE`；对每个 agent 捕获原始 `read`/`grep`，注册 `createSearchTools` 产出的 `codewiki_search` / `codewiki_read`；监听 `fs/observed` 记录上下文信号；`ctx.effect` 释放时按 runtime → registration → index 顺序清理并聚合错误。
- `installUpdateReminder(ctx, config)` 为每个 agent 注入两个 `systemPrompt.section`：
  - `codewiki:compiled-wiki-first`（persona 之后最高优先级）：仅当 `hasCompiledWiki(cwd)` 为真时提示优先使用 `codewiki_search` / `codewiki_read`；
  - `codewiki:update-reminder`（`TOOL_REPORT` 之后）：仅当 cwd 根存在 `CodeWiki.md` 时注入维护提醒与可能的 `commitHintText`；两者均实时求值，受 `updateReminder` 开关控制。

---

## 9. 关键流程时序

```mermaid
sequenceDiagram
  participant M as 会话模型
  participant T as codewiki_generate
  participant Q as userQuestions
  participant S as JobService tick
  participant N as runNativeJob 裁决链
  participant P as CodewikiPanel /api/codewiki/jobs
  participant G as autoCommitWiki

  M->>T: codewiki_generate(cwd, scope=auto)
  T->>T: 排除/worktree/主分支/空壳闸门 + cw status + wikiPathFor
  alt 首次编译且未确认
    T->>Q: firstCompileQuestion
    Q-->>T: 确认 / 不编译（加入排除项）
  end
  T->>S: submit(kind, cwd, wikiPath, scope, language, auto, sessionId)
  S-->>T: { job, existed:false } 立即返回
  T-->>M: submitted=true, jobId, stage（本步结束，不等待）
  S->>S: tick 项目闸门 / nativeChannelFor / snapshotNativeRun
  S->>N: startNativeRun（占位 key 模型桥 + 独立 docsDir）
  loop 引擎进度帧与日志
    N-->>S: onProgress / onLog
    S->>P: jobSummary 与 NDJSON 落盘（面板 2s 轮询）
  end
  N->>G: 落地器内部执行自动提交
  N-->>S: EngineResult（outcome/gate/apply/usage/blockers/rateLimit）
  S->>S: tickNative 收割 + saveRecord + finishJob + flush
  S-->>P: 终态 done/partial/failed/cancelled
  M->>T: 可选 codewiki_progress（只读，立即返回）
  T-->>M: progressView(job)
```

取消流程与上述主流程的差异：`POST /api/codewiki/control {action:"cancel", jobId}` → `service.cancel` 设 `cancelRequested` 并 abort `AbortController` → 原生进程树被终止；若已进入落地事务，收割方仍按真实 `EngineResult` 收尾；否则落 `cancelled` 终态且 `canAdvanceBaseline=false`。

---

## 10. 环境变量与运行注意

| 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| `DSH_CODEWIKI_PYTHON` | 空 | 原生引擎解释器回退顺序的第二级（配置 > 本变量 > PATH `python`） |
| `DSH_CODEWIKI_JOBS_FILE` | `%TEMP%/dsh-codewiki-jobs.json` | 任务现场文件；`reposFileFor` 据此推导仓库清单 |
| `DSH_CODEWIKI_REPOS_FILE` | 由 JOBS_FILE 推导 | 已知工作区清单显式路径 |
| `DSH_CODEWIKI_NATIVE_RECORD_DIR` | `%TEMP%/dsh-codewiki-native-records` | 原生通道的更新记录目录（仓库外，避免提交后产生未跟踪文件） |
| `DSH_CODEWIKI_NATIVE_RAW_TREE_DIR` | `%TEMP%/dsh-codewiki-native-raw` | 引擎原始 docs 树留档根（按 jobId 分目录，事实来源） |
| `DSH_CODEWIKI_TICK_MS` | 10000（最小 250） | JobService 节拍 |
| `DSH_CODEWIKI_ORPHAN_TAKEOVER_MS` | 300000（最小 60000） | 停更判定与孤儿接管阈值 |
| `DSH_CODEWIKI_SOURCE_PROBE_EMPTY_TTL_MS` | 60000 | 「无源码」判定的短缓存时长 |
| `DSH_CODEWIKI_AUTO_SCAN_MS` | 60000（最小 100） | 自动更新扫描心跳 |
| `DSH_CODEWIKI_DIRTY_SYNC_MS` | 60000（最小 30000） | 脏工作区清理任务同步心跳 |

`installWebServer` 与 `apply` 均遵守 cordis 严格注入语义：所有服务通过 `ctx.inject([...])` 获取，且兼容「注入回调参数是服务切片（`rc.xxx`）」与「旧 mock 直传实例」两种形态；工具注册逐条 try/catch，单个工具 schema 违规只令该工具不可用，不会让整个 fiber 失败。

---

## 11. 与其他模块的关系

| 关联模块页面 | 关系说明 |
| --- | --- |
| [Documentation_production_workflow.md](documentation-production-workflow.md) | 文档生产总流水线；`index.js` 是其入口与任务调度外壳 |
| [Documentation_production_workflow/Documentation_state,_change_tracking,_and_job_persistence.md](documentation-state-change-tracking-and-job-persistence.md) | `lib/job-store.js`、`lib/job-logs.js`、`lib/change-set.js`、`lib/update-record.js`、`lib/auto-update-guard.js` 的状态格式、变更采集与幂等语义 |
| [Documentation_production_workflow/Engine_orchestration_and_quality_control.md](engine-orchestration-and-quality-control.md) | `runNativeJob` 裁决链、模型桥、质量门、落地器；`startNativeRun` / `tickNative` 是其宿主 |
| [Documentation_production_workflow/Engine_orchestration_and_quality_control/engine_execution_and_bridges.md](engine-execution-and-bridges.md) | `runEngine` 协议读取、静默/超时/结果宽限、LLM 桥 429 与占位 key |
| [Native_workspace_analysis,_search,_and_validation_toolchain.md](native-workspace-analysis-search-and-validation-toolchain.md) | Python 引擎入口 `entry.py`、`installSearchTools` 依赖的 `codewiki_search` / `codewiki_read` 实现 |
| [Web_client_panel.md](web-client-panel.md) | 消费 `/api/codewiki/jobs`、`/repos`、`/logs`、`/models`、`/model-efforts`、`/control` 的前端面板 |
| [Build,_packaging_and_configuration.md](build-packaging-and-configuration.md) | `package.json`、`cordis.patch.yml`、`tools/fsoft-engine/setup-env.sh` 的安装与运行环境构造 |
