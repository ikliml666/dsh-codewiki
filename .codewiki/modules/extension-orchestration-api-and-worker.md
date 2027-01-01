---
title: 扩展编排 API 与任务 Worker
type: module
source_files:
  - index.js
tags: []
generated_by: fsoft-native
fsoft_page: User-Facing_Extension_and_Workspace_Intelligence_Layer/Extension_Orchestration_and_Job_Control/Extension_Orchestration_API_and_Worker.md
---
# 扩展编排 API 与任务 Worker

本页文档化 `dsh-codewiki` 插件的**主入口 `index.js`**：它是面向 DeepSeek Harness（cordis 宿主）的扩展编排 API 与后台任务 Worker 所在层。插件以 `name = 'dsh-codewiki'`、cordis 服务 id `codewiki` 装载（见 `package.json` 与 `cordis.patch.yml`），把仓库级 CodeWiki 编译能力封装为宿主工具、系统提示、定时自动更新调度以及仅监听回环地址的面板 HTTP 服务。

在分层上，本模块负责「**判态、闸门、提交、心跳推进、跨实例协调、终态收割、对外 API**」；具体的持久化与日志细节见 [Job_Persistence,_Logging,_and_Update_Stage_Support.md](job-persistence-logging-and-update-stage-support.md)，原生引擎内部的裁决链见 [Native_Runtime_Lifecycle_and_Snapshot_State.md](native-runtime-lifecycle-and-snapshot-state.md)，检索索引实现见 [Workspace_Search_and_Indexing.md](workspace-search-and-indexing.md)，面板渲染见 [UI_Webview_Client.md](ui-webview-client.md)。

---

## 1. 模块定位与核心职责

`index.js` 是模块的**唯一入口文件**（`package.json` 的 `main`），同时承担五种角色：

| 角色 | 主要导出/入口 | 说明 |
| --- | --- | --- |
| cordis 插件 | `name`、`Config`、`apply(ctx, config)` | 声明配置 schema、注入宿主服务、注册工具与生命周期清理 |
| 模型工具集 | `cwToolDefinition`、`generateToolDefinition`、`updateToolDefinition`、`progressToolDefinition` | 向会话模型暴露 `cw`、`codewiki_generate`、`codewiki_update`、`codewiki_progress` |
| 任务 Worker | `createJobService(config)`（`submit` / `tick` / `cancel` / `list` / `start` / `stop`） | 10s 节拍推进任务机，启动并收割原生引擎长任务 |
| 本机面板后端 | `installWebServer(ctx, service, extra)` | 注册 6 个 `auth: 'anonymous'` + 回环校验的 HTTP 路由 |
| 系统提示与检索挂载 | `installUpdateReminder`、`installSearchTools`、`commitHintText` | 注入 Wiki 优先/维护提醒，按需挂载 `codewiki_search` / `codewiki_read` |

设计基线（贯穿全文的硬约束）：

- **提交制**：编译工具调用即提交、立即返回，模型不等待、不轮询；编译由后台 Worker 推进。
- **单一原生通道**：`nativeEngine` 是编译开关而非「换通道开关」，关闭后不编译，**没有旧流水线兜底**；`full`、`stale`、`auto` 一律交由 `runNativeJob` 依变更集与受管状态决议。
- **终态由事实裁决**：`done` / `partial` / `failed` / `cancelled` 中，`done` 只表示完整成功；`partial` 可入库合格文章但**绝不推进编译基线**；取消是终态，不能被迟到的结果复活。
- **凭证零落盘**：真实凭证只由宿主 `llm` 服务解析，子进程只拿随机占位 key；`jobs.json` 严禁出现凭证字段与函数值（详见 [Job_Persistence,_Logging,_and_Update_Stage_Support.md](job-persistence-logging-and-update-stage-support.md)）。

---

## 2. 总体架构

```mermaid
flowchart TB
  subgraph Host["DeepSeek Harness cordis 宿主"]
    Ctx["ctx.inject: llm / tools / webServer / workspaceRegistry / userQuestions / configEditor / workingDirectory / agents / systemPrompt"]
    Agents["会话与 agent"]
    WB["Webview CodeWiki 面板"]
  end

  subgraph Entry["index.js 编排层"]
    Apply["apply(ctx, config)"]
    Config["Config / liveConfig / retiredConfigKeys / updateOptionsOf"]
    Tools["工具层<br/>cw / codewiki_generate / codewiki_update / codewiki_progress"]
    Dialog["createDialogHelpers<br/>firstCompileQuestion / unexcludeQuestion"]
    Svc["createJobService<br/>submit / tickBody / cancel / list / jobSummary"]
    Native["原生通道<br/>nativeChannelFor / nativeEnginePlan / startNativeRun / tickNative"]
    Auto["autoScan 定时调度"]
    Srv["installWebServer<br/>6 个回环端点"]
    Hooks["installUpdateReminder / installSearchTools<br/>autoCommitWiki / commitHintText"]
  end

  subgraph Ext["下游模块"]
    Store["lib/job-store.js<br/>createJobsStore / 原子读写 / tick 锁"]
    Logs["lib/job-logs.js<br/>NDJSON 事件日志"]
    Rec["lib/update-record.js<br/>TERMINAL / buildUpdateRecord"]
    CS["lib/change-set.js<br/>collectChangeSet"]
    GitP["lib/git-paths.js<br/>withQuotepathOff / decodeGitPaths"]
    Run["lib/engine/native-run.js<br/>runNativeJob 裁决链"]
    Search["lib/search/tools.js + signals.js"]
  end

  subgraph Data["磁盘与进程"]
    JobsFile["%TEMP%/dsh-codewiki-jobs.json"]
    ReposFile["%TEMP%/dsh-codewiki-repos.json"]
    Py["FSoft Python 引擎子进程"]
    Wiki[".codewiki/ 与 CodeWiki.md"]
  end

  Apply --> Config
  Apply --> Svc
  Apply --> Tools
  Apply --> Dialog
  Apply --> Srv
  Apply --> Auto
  Apply --> Hooks
  Ctx --> Apply
  Agents --> Tools
  Tools --> Dialog
  Tools --> Svc
  Svc --> Native
  Svc --> Store
  Svc --> Logs
  Svc --> Rec
  Svc --> CS
  Svc --> GitP
  Native --> Run
  Run --> Py
  Py --> Wiki
  Store --> JobsFile
  Svc --> ReposFile
  Auto --> Tools
  WB --> Srv
  Srv --> Svc
  Srv --> Store
  Srv --> Logs
  Hooks --> Search
```

### 依赖注入策略

cordis 严格语义下直接访问未声明属性会抛 `cannot get property "x" without inject`，因此本模块统一经 `ctx.inject([...], (rc) => ...)` 取服务，并兼容 `rc?.service ?? rc` 两种切片形态：

- `llm`：唯一模型通道，赋给模块级 `llmRef`，供语义校对 `llmChat` 与原生引擎 `chat` 注入使用。
- `tools`：注册四个模型工具，`tools.register` 的返回 disposer 交给 `ctx.effect` 释放；单个工具 schema 校验失败只丢弃该工具，不炸掉整个 fiber。
- `webServer`：注册面板路由；服务缺失时静默降级。
- `workspaceRegistry`：`workspaceOnly`（默认开）过滤面板任务与自动调度。
- `userQuestions` / `configEditor`：首次编译确认卡片与排除清单持久化；缺失时走明确降级路径。
- `workingDirectory` / `agents` / `systemPrompt`：供检索工具、系统提示按会话实时求值。

`apply` 中的 `ctx.effect` 必须返回清理函数本身（`() => () => service.stop()`），写成 `() => service.stop()` 会在启动时立即停掉服务。

---

## 3. 配置系统

`Config` 使用 `@deepseek-ai/schemastery` 声明，全部字段为 `.volatile()`（热生效，不重启插件即改即生效）。`liveConfig(config)` 负责解包 `val(x)`（兼容 schemastery getter 与普通对象）并给出内部运行参数。

### 3.1 配置分组

| 分组 | 字段（默认值） | 用途与边界 |
| --- | --- | --- |
| 开关与 CLI | `enabled` (`true`)、`binaryPath` (`''`) | 停用后四个工具立即报错；`resolveBinary` 顺序为 `binaryPath` → PATH 里的 `cw`（`where`/`which`）→ 插件自带 `bin/cw(.exe)` → `'cw'` |
| 编译模型 | `batchProvider` (`''`)、`batchModel` (`''`)、`batchReasoningEffort` (`''`)、`effortByStage` (`{}`)、`requestLimit` (`100`)、`emptyStreakLimit` (`3`) | **无默认模型**：`provider/model` 留空在 `submit` 明确报错；思考档位按环节覆写并回落到 `batchReasoningEffort`；`requestLimit` 范围 1–1000，非正值回退 100；连续空产出熔断 3（0 关闭） |
| 并发与语言 | `serialProjects` (`true`)、`parallelProjects` (`2`)、`articleLanguage` (`'中文'`) | 串行时 `parallelLimit = 1`；关闭串行后取 `parallelProjects` 并封顶 4 |
| 原生引擎 | `nativeEngine` (`true`)、`nativeEnginePython` (`''`)、`nativeEngineEntry` (`''`)、`nativeEngineTimeoutMs` (`0`) | 解释器顺序为配置 → `DSH_CODEWIKI_PYTHON` → `'python'`，不做能用的解释器启发式；超时 0 用 `DEFAULT_ENGINE_TIMEOUT_MS`；入口默认 `DEFAULT_ENGINE_ENTRY`（`lib/engine/python/entry.py`） |
| 增量参数 | `updateRung` (`''`)、`updateTauNb` / `updateTauGrow` / `updateTauFull` / `updateTauTree` (`''`) | 留空表示使用上游默认；`VALID_UPDATE_RUNGS = ['0','1','2','3','3b']`；`ratioOf` 只接受 0–1，空/NaN/越界返回 `undefined` |
| 产物与提示 | `autoCommit` (`true`)、`updateReminder` (`true`)、`techdocs` (`false`)、`articleLanguage` | `techdocs` 额外导出 Backstage 站点到 `.codewiki/_techdocs/`，默认关 |
| 排除与自动更新 | `excludePaths` (`''`)、`autoUpdate` (`false`)、`autoUpdateMin` (`30`)、`workspaceOnly` (`true`) | 排除清单按换行/分号/逗号分隔绝对路径；`autoUpdateMin` 最小 5 |
| 检索（预留） | `searchEnabled` (`true`)、`semanticEnabled` (`false`)、`searchIndexWaitMs` (`5000`) | 与 Wiki 生成独立；语义索引首版显式返回 `SEMANTIC_DISABLED` |

### 3.2 配置校验与诊断

- `retiredConfigKeys(raw)`：对比 `cordis.patch.yml` 覆盖条目的原始键集与 `Config.dict`，启动时 `warnRetiredConfigKeys` 输出警告，避免升级后被删除/改名的旧键静默失效（例如 `sessionTier` 与 `big*`）。
- `updateOptionsOf(cfg)`：唯一增量参数校验点，在 `submit` 中调用；非法 `updateRung` 直接使任务失败，而不等引擎子进程启动后报 `engine-protocol`。
- `effortError(efforts, effort)`：档位不在模型目录 `reasoning.efforts` 中时拦截提交。原因是档位配错时上游返回 HTTP 200 + 空内容，导致整轮静默空跑；档位表缺失时放行（「不知道」不等于「不支持」）。
- `listModelCatalog(llm)` / `resolveModelEfforts(llm, provider, model)`：设置页级联下拉的数据源，单 provider 探测失败不影响其它条目；优先调用宿主 `resolveModelInfo`，兼容旧宿主/测试桩的 `resolveModel`。
- `workspaceFilterPaths(registry, config)`：宿主注册表可用且 `workspaceOnly` 开启时返回工作区路径清单；若已注册工作区但主目录全部解析失败则返回 `[]`（暂停自动编译），不退回全量放行。

---

## 4. 工具 API

四个工具定义均包含 `name`、`description`、`parameters`（JSON Schema）、`output.schema` 与 `render(args, value)`，返回值直接渲染成会话文本块。

```mermaid
flowchart LR
  Req["模型调用工具"] --> Guard["enabled / cwd 存在性 / 闸门"]
  Guard --> CW["cw<br/>薄封装 CLI"]
  Guard --> Gen["codewiki_generate<br/>scope=auto/full/stale"]
  Guard --> Upd["codewiki_update<br/>固定 scope=auto"]
  Guard --> Prog["codewiki_progress<br/>只读 jobSummary"]
  Gen --> Ask["askUser 原生提问卡片"]
  Ask --> Dialog["createDialogHelpers<br/>userQuestions + configEditor"]
  Gen --> Sub["svc.submit"]
  Upd -->|"委托并追加收尾提示"| Gen
  Prog --> List["svc.list + progressView"]
```

### 4.1 `cw`

薄封装 Rust CLI（`CW_SUBCOMMANDS = ['init','status','index','meta','path','projects','setup','uninstall']`），经 `normalizeCwd`（Windows 下把 MSYS `/e/...` 归一化为 `E:/...`）与 `runCw(binary, cwd, args, timeoutMs = 120000, signal)` 执行。

`runCw` 内 `onAbort` 监听 `AbortSignal` 并 `child.kill('SIGKILL')`；超时同样 SIGKILL，返回 `{ exitCode, stdout, stderr, timedOut }`。`parseStatus(stdout)` 解析 `cw status` 的三态与逐行清单：

| 输出特征 | `state` | 说明 |
| --- | --- | --- |
| `No wiki found` | `missing` | 需先 `cw init` |
| `has not been compiled yet` | `uncompiled` | `.codewiki` 存在但未编译 |
| `Wiki is up to date` | `clean` | 干净 |
| `M <file>` / `! <article>` 清单 | `stale` / `clean` | 剥离 `.codewiki/` 产物变更后，仅源码变更或过期文章非空判 `stale`；`normalizeArticlePath` 统一 `\` 为 `/` |

### 4.2 `codewiki_generate` 与 `codewiki_update`

执行顺序（每道闸门均对应真实事故）：

1. **排除清单**：`excludedItem` 命中则默认返回中性 `state='excluded'`（不向模型解释原因）；`unexclude=true` 时必须经 `askUser(unexcludeQuestion(...))` 得到用户点选，才能用 `editExcludePaths(removeExcludeItems)` 移除并递增 `schedState.excludeVersion`。
2. **worktree 闸门**：`detectLinkedWorktree` 比较 `git rev-parse --git-dir` 与 `--git-common-dir`，linked worktree 拒绝编译（等合并回主仓库），`auto` 路径静默跳过。
3. **空壳目录闸门**：`hasCompilableSources` 调用 `scanRepoFiles`（黑名单目录 + 二进制后缀 + 单文件 256KB + 总数 2000）确认存在可编译源码；手动路径先 `clearSourceProbeCache`。
4. **判态与幂等**：`runCw(status)` → `parseStatus` → `wikiPathFor` → `svc.findActive(cwd)` 命中已有活动任务则直接返回。
5. **首次编译确认**：`missing` / `uncompiled` 且未持用户确认（`args.confirmed !== true` 仅面板入口可用，且 `compileConfirmedByUser` 为 false）时弹 `firstCompileQuestion`，选项 `确认` / `不编译（加入排除项）`；`scope=full` 不能绕过卡片；提问服务不可用时不提交并给出面板替代路径。
6. **原生通道接管**：`nativeChannelFor(liveConfig(cfg), { kind: 'stale', scope: effectiveScope })` 成立时先用 `idleNativeReason` 判空转（变更集、受管状态、`consumedRange.headCommit`、必需文档与图均齐备才跳过），否则 `svc.submit({ kind: 'stale', ... })`，由 `runNativeJob` 自行决议 `update` / `full` / `no_change`。
7. **旧文件级分支（仅原生通道关闭时）**：`collectChangeSet`、`collectWikiArticles`（含根级横切文章、`source_files` frontmatter 解析）、`attributeChanges` 做归属判定；无归属变更拒绝 `cw meta update` 推进基线；全量路径先 `cw init` 再 `svc.submit({ kind: 'full' })`。

`codewiki_update` 是指向 `generateDef.execute({ ...args, scope: 'auto' })` 的快捷入口，追加「本步收尾、不要等待/轮询、产物由插件自动提交」提示，并把异常文案中的 `codewiki_generate` 替换为 `codewiki_update`。

### 4.3 `codewiki_progress`

只读查询，支持 `cwd` 或 `jobId` 过滤，`execute` 返回 `{ jobs: list.map(progressView) }`。`progressView(job)` 按 `taskList` 中 `state === 'done'` 的比例补 `progress` 百分比（无任务时为 `null`）；文本渲染包含阶段、吞吐 `tps`、token 用量、逐篇清单、引擎九段进度、日志路径、`autoCommit` 结果与错误。

### 4.4 原生提问卡片与排除清单写入

`createDialogHelpers(ctx, schedState)` 返回 `askUser`、`editExcludePaths`、`onExcludeChanged`：

- `askUser` 通过 `userQuestions.ask({ questions: [question], agent: exec.agent, signal: exec.signal })` 按 `question.id` 匹配答案；服务缺失或无会话返回 `{ ok: false, reason }`。
- `editExcludePaths` 经 `configEditor.edit(ctx.fiber.entry, ...)` 持久化 `excludePaths`，同时计算 `removed` / `added`；工具路径与面板表单共用同一配置项。
- `onExcludeChanged` 在排除时清掉 `pendingConfirm` 对应项，并递增 `excludeVersion` 使面板仓库总览缓存签名失效。

---

## 5. 编排服务与任务 Worker

`createJobService(config)` 是模块的心脏，管理内存 `jobs` 列表、磁盘 `jobsStore`、Tick 锁、脏标记、原生执行器 Map 与 429 接力队列。

### 5.1 关键常量与存储

| 名称 | 默认/来源 | 说明 |
| --- | --- | --- |
| `JOBS_FILE` | `DSH_CODEWIKI_JOBS_FILE` 或 `%TEMP%/dsh-codewiki-jobs.json` | 任务现场；测试通过环境变量隔离 |
| `TICK_MS` | `DSH_CODEWIKI_TICK_MS`（≥250）或 10000 | Worker 节拍 |
| `REPOS_FILE` | `reposFileFor(JOBS_FILE, DSH_CODEWIKI_REPOS_FILE)` | 已知仓库登记，与 `JOBS_FILE` 同名联动 |
| `MAX_JOBS_KEPT` | 30 | 磁盘仅保留最近 30 条 |
| `ORPHAN_TAKEOVER_MS` | `DSH_CODEWIKI_ORPHAN_TAKEOVER_MS`（≥60000）或 5 分钟 | 停更超时后接管或作废 |
| `NATIVE_RECORD_DIR` | `DSH_CODEWIKI_NATIVE_RECORD_DIR` 或 `%TEMP%/dsh-codewiki-native-records` | 原生通道更新记录（仓库外） |
| `NATIVE_RAW_TREE_DIR` | `DSH_CODEWIKI_NATIVE_RAW_TREE_DIR` 或 `%TEMP%/dsh-codewiki-native-raw` | 引擎原始产物树留档（事实来源，仓库外） |
| `WIKI_PATHS` | `['.codewiki', 'CodeWiki.md']` | 自动提交与提醒共用的唯一 pathspec，绝不扩成 `-A` |

`reposFileFor(jobsFile, explicit)` 把基名中的 `-jobs` 替换为 `-repos`（否则附加 `.repos`），使各测试套件的隔离作业文件不会污染真实宿主的 `%TEMP%/dsh-codewiki-repos.json`。

### 5.2 启动清理与多实例并发

启动时执行三步清理：移除位于系统临时目录的终态沙箱任务；用 `isDeadCompileTarget` 移除 linked worktree 与空壳目录上的历史任务并 `forgetRepo`；同步过滤已知仓库清单中已失效的登记。目录不存在的历史记录**不删除**，保留可查看性。

多实例共享一份 `jobs.json` 的机制：

- `instanceId`：每个服务实例的唯一标识；`heartbeat(job, { instanceId })` 每 30s 节流更新心跳，防止活跃任务被误判孤儿。
- `mergeFromDisk()` 用 `store.loadIfChanged()` 检测文件签名变化，经 `mergeJobLists({ mine, disk, dirtyIds })` 合并；本实例改过的 `dirtyIds` 不被磁盘旧快照反向覆盖，但对方的 `cancelRequested` 与终态始终优先。
- `flush()` 仅在 `dirty` 时整写，合并时保留取消标记不可逆，并同步磁盘已终态版本；`stop()` 置 `stopped = true` 使飞行中 tick 的 `flush` 让路，避免「复活」旧任务。
- `tick()` 通过 `store.acquireTickLock()`（带实例 token、`staleMs = 60000`）互斥，释放时校验归属；`tickBody` 的整体异常被捕获记录，防止 `void tick()` 变成 unhandledRejection。

### 5.3 任务提交 `submit`

```mermaid
flowchart TD
  A["submit(kind, cwd, wikiPath, scope, language, ...)"] --> B["excludePaths / detectLinkedWorktree / hasCompilableSources"]
  B -->|"auto 跳过"| S1["返回 skipped"]
  B --> C["rememberRepo + mergeFromDisk + findActiveJob"]
  C -->|"已有活动任务"| S2["reassignSession 并返回 existed"]
  C --> D["建 submitting 占位并落盘"]
  D --> E["唯一模型通道校验<br/>batchProvider / batchModel / llmRef / effortError / updateOptionsOf"]
  E -->|"失败"| F["fail(job) 并抛错"]
  E --> G["项目闸门: activeIds >= parallelLimit ?"]
  G -->|"满"| H["setStage queued<br/>寄存 pendingTasks"]
  G -->|"未满"| I["setStage articles"]
  H --> J["flush + void tick"]
  I --> J
```

### 5.4 Tick 主循环与阶段机

`tickBody` 顺序：`kickDeferredRelays()` → `mergeFromDisk()` → `syncCancelFlags()` → 心跳 → 计算项目闸门 `activeIds`（已在推进者优先，空位按提交顺序唤醒 `queued`）→ 逐任务处理：

- 异主任务：`planForeignJob` 判定 `LEAVE` / `VOID` / `ADOPT`；`submitting` 与自动调度遗留的 `queued` 直接作废，手动 `queued` 接管续排，其余 `adoptOrphan` 后继续推进。
- `submitting`：占位，跳过。
- `cancelRequested`：见 §5.6。
- `queued`：轮到时切 `articles` 并落地 `pendingTasks`。
- 首阶段无 `channel` 时由 `nativeChannelFor` 决定，不可用即 `fail`；`job.channel = 'native'`。
- 调用 `await tickNative(job, ch)`，终态则 `persist()`，循环末 `flush()`。

面板阶段与引擎九段的映射固定为 `NATIVE_STAGE_TO_PANEL`：

```mermaid
flowchart LR
  subgraph Engine["引擎 nativeStage"]
    E1["env"] --> E2["graph"] --> E3["cluster"] --> E4["articles"] --> E5["proofread"] --> E6["validate"] --> E7["index"] --> E8["baseline"] --> E9["commit"]
  end
  subgraph Panel["面板 stage"]
    P1["prepare"] --> P4["articles"] --> P6["validate"] --> P7["index"] --> P9["commit"]
  end
  E1 --> P1
  E2 --> P1
  E3 --> P1
  E4 --> P4
  E5 --> P6
  E6 --> P6
  E7 --> P7
  E8 --> P7
  E9 --> P9
  P9 --> T["done / partial / failed / cancelled"]
```

同时记录两套耗时：`stageTimings`（面板粗粒度，由 `setStage` 累计）与 `nativeStageTimings`（引擎九段真实耗时，由 `onProgress` 中的 `nativeStageAt` 累计）。

### 5.5 终态判定与 `jobSummary`

`finishJob(job, outcome, blockers)` 计算 `deliveryComplete = (stage === 'done' && blockers.length === 0)`，并把 `canAdvanceBaseline` 设为 `job.baselineAdvanced === true`；`fail` 写入 `outcome='failed'`、`canAdvanceBaseline=false` 与 blocker。`saveRecord` 经 `buildUpdateRecord` 生成可机读更新记录，原生通道写到仓库外 `nativeRecordDir()`，避免提交后工作区出现未跟踪文件。

`jobSummary(job, { panel = false })` 是面板与 `codewiki_progress` 的共同投影，包含：

- 阶段与计数：`stage`、`writtenCount`、`failedCount`、`cancelRequested`、裁剪后的 `taskList`（面板终态仅保留计数）、`articles`。
- 完整性与基线：`outcome`、`blockers`（panel 模式最多 3 条）、`blockerCount`、`canAdvanceBaseline`、`baselineEligible`、`baselineAdvanced`、`deliveryComplete`、`updateRecord`、`updatePlan`、`autoCommit`。
- 原生通道观测：`channel`、引擎真实阶段 `nativeStage`、`nativePercent` / `nativeMessage` / `nativeTotal` / `nativePagesWritten` / `nativeDetail`、`nativeStageTimings`、裁剪后的 `nativeResult`（仅 `outcome`/`stage`/`gate.outcome`/`apply.outcome`）、最近 40 条 `nativeLogs`（`nativeLogBrief` 裁剪长字符串）、`logFile`、`logError`。
- 性能：`tpsSamples`（最近 200 次桥请求）聚合出 `tps = outputTokens / (durationMs - ttftMs)` 与 `avgTtftMs`。

`autoCommitState(job)` 统一三态：`committed` / `no-changes` / `pending`，供 `commitHintText` 与系统提示共用，避免同一「无需提交」被重复提醒。

### 5.6 取消语义

取消是终态且**绝不推进基线**：

1. `cancel(jobId)` 先 `mergeFromDisk`，置 `cancelRequested = true`；`queued` 且无执行器时立即落 `cancelled`；存在 `nativeAborters` 时立即 `nac.abort()`；`flush`。
2. tick 中若原生结果已就绪或 `nativeExecutionFinished === true`，按真实结果收割，不丢弃已落盘产物。
3. 若原生执行器仍在跑，abort 仅终止引擎进程树；**落地器 `applyDeps.runCw` 故意不接 `ac.signal`**，使写盘→index→基线→提交事务不可中断，终态由执行器结果裁决，避免「取消吞掉一整轮成果」。
4. 其余情形 `setStage('cancelled')`、`outcome='cancelled'`、`canAdvanceBaseline=false`。

### 5.7 429 限流接力

桥遇到 429 立即判本轮失败不等冷却，收尾后由 `afterRateLimitOutcome(job, res)` 自动重提同仓库任务：

- `decideRateLimitRelay({ rateLimited, cancelled, relayDepth, channelRejection, hasRetryAfter })`：`channelRejection`（如 `access_rejected [U002]`）视为账号/渠道权限拒绝，返回 `'none'` 停止接力；`hasRetryAfter` 或连续 `relayDepth + 1 >= RATE_LIMIT_ALL_NODES_STREAK`（3）返回 `'wait'`，否则 `'relay'`。
- `rateLimitRetryWaitMs` 优先取桥的 `retryAfterMs`，其次解析错误消息中的「最早可于 `<ISO>` 再试」，兜底 60s，上限 30 分钟。
- `launchRelayJob` 在 `fromJob.relayJobId` 记录接力链；`kickDeferredRelays` 在每次 tick 检查冷却到点的 `rateLimitRelay.pending`（进程重启会丢 pending，可接受）。

---

## 6. 原生引擎通道

### 6.1 通道选择与环境构造

- `nativeChannelFor(cfg, { kind, scope })`：只有 `nativeEngine === true` 且 `scope ∈ {full, stale, auto}` 时返回 `{ python, entry, timeoutMs, scope }`，否则 `null`。`effectiveScope` 缺省按 `kind` 推导（`stale` → `stale`，`full` → `full`，其它 → `auto`）。
- `resolveNativePython(cfg)`：`nativeEnginePython` → `DSH_CODEWIKI_PYTHON` → `'python'`。
- `nativeEnginePlan(channel, { bridge, model, clusterModel })`：设置 `PYTHONIOENCODING=utf-8`、`PYTHONUTF8=1`、`CODEWIKI_NO_KEYRING=1`；有桥时注入 `CODEWIKI_BASE_URL`、`CODEWIKI_API_KEY = bridge.placeholderKey`、`CODEWIKI_MAIN_MODEL`、`CODEWIKI_CLUSTER_MODEL`。**模型名必须由调用方显式传入**（`c.batchModel`），桥返回对象不含 `model` 字段。

### 6.2 启动、进度与收割

三个独立 Map 保证「启动 → 等结果 → 收割」三段分离，避免 10s tick 重复提交长任务：`nativeRuns`（Promise）、`nativeResults`（结果或 `null`）、`nativeAborters`（AbortController）。

`startNativeRun(job, channel)` 构造 `runNativeJob` 入参：

| 参数 | 来源与理由 |
| --- | --- |
| `repoRoot` / `scope` / `kind` / `requestId` | job 字段，`requestId = <jobId>-native` |
| `docsDir` | `%TEMP%/dsh-codewiki-native-<jobId>`，**必须在仓库外**：放 `.codewiki/temp/native-docs` 会让落地器误判 `.codewiki/` 已存在但缺 `_meta.yaml` |
| `techdocsDir` | `c.techdocs` 时 `%TEMP%/dsh-codewiki-techdocs-<jobId>`，由 3.8 段读回写集 |
| `resume` | `job.nativeResumeDocsDir === docsDir`（重放断点） |
| `language` / `requestLimit` / `emptyStreakLimit` | job 与 `liveConfig`，保证设置项与语言不被引擎默认值覆盖 |
| `rawTreeRoot` | `nativeRawTreeDir()`，消费前留档引擎原始产物 |
| `deps.config` / `deps.updateOptions` | `liveConfig` 与 `updateOptionsOf`，空键不下发 |
| `deps.llm` / `deps.chat` | 宿主 `llmRef`；语义校对复用同一编译模型走 `llmChat` |
| `deps.engineFor` | `nativeEnginePlan(...)`，注入占位 key 而非真实凭证 |
| `deps.applyDeps` | `runCw` 复用主实现（不传 signal），`commit` 指向 `autoCommitWiki` |

`onProgress` 更新 `nativeStage`、`nativePercent`、`nativeMessage`、`writtenCount`、`failedCount`、`nativeTotal`、`nativePagesWritten`、`nativeDetail`，映射面板阶段并按 `stage|percent|writtenCount` 去重写进度日志；`onLog` 经 `recordNativeLog` 同时写内存最近 40 条与仓库外 NDJSON（`appendLog`），并把桥请求的 `usage.output`/`ms`/`ttftMs` 收为 `tpsSamples`。日志写失败时置 `job.logError` 显式告知，不静默。

结果落地（`then`）立刻 `void tick()` 收割，缩短「git 已有产物提交但 jobs.json 仍非终态」的窗口；`finally` 清理 `docsDir` 与 `techdocsDir`，但**保留 `rawTreeRoot` 留档**。

`tickNative` 收割时消费 `EngineResult`：写入计数、`blockers`、`autoCommit`、`usage`（映射为 `inputTok`/`outputTok`/`requests`/`cachedTok` 等面板形状）、`baselineEligible`、`baselineAdvanced`、`res.error`、`nativeResultBrief`、以质量门 `gate.articles` 的 `action === 'write'` 为准重建 `job.articles`，再 `saveRecord` 与 `finishJob` / `cancelled` 分支，最后立即 `flush()`。

`job.nativeStarted === true` 但执行器丢失（宿主重启）时，`planNativeReplay(job)` 按 `nativeSnapshot.attempt`（上限 `NATIVE_MAX_ATTEMPTS_DEFAULT = 3`）裁决重放，并尽可能复用 `%TEMP%` 中保留的 `resumeDocsDir` 断点；取消或终态绝不复活。

---

## 7. 本机面板 HTTP API

`installWebServer(ctx, service, extra)` 通过 `ctx.inject(['webServer'], ...)` 注册 6 条 `kind: 'exact'`、`auth: 'anonymous'` 路由。所有路由先过 `guard`：`isLoopbackRequest` 仅接受 `127.0.0.1` / `::1` / `::ffff:127.0.0.1`，否则 403 `{ error: 'loopback only' }`。显式声明 `anonymous` 是必需的——0.3.0 起省略.auth 会按需要认证处理，面板裸 HTTP fetch 会被 401 挡掉。

| 路由 | 方法 | 行为 |
| --- | --- | --- |
| `/api/codewiki/jobs` | GET | `service.list({ panel: true })`，按 `workspaceOnly` 过滤终态任务，按缓存 `cachedOnly` 过滤失效编译对象，为 `queued` 任务附 `queueAhead` / `queueAheadCount` |
| `/api/codewiki/repos` | GET | 仓库总览：并发 8 跑 `cw status` + SWR 缓存（30s）+ 单飞刷新 + 启动 800ms 预热；签名含工作区清单、已知仓库、活动任务与 `excludeVersion`；实时合并 `schedState` 调度字段与 `needsConfirm` |
| `/api/codewiki/logs` | GET | `?jobId=&limit=`，返回 `logStats` 与 `readLogTail`（完整 NDJSON） |
| `/api/codewiki/models` | GET | `listModelCatalog`，30s 缓存，设置页模型级联下拉 |
| `/api/codewiki/model-efforts` | GET | `?provider=&model=`，`resolveModelEfforts`，60s 缓存 |
| `/api/codewiki/control` | POST | `{"action":"cancel","jobId":...}`、`{"action":"compile","cwd":...,"scope":...}`、`{"action":"confirm","cwd":...}`、`{"action":"refresh"}`；编译/确认入口调用 `extra.compile`（带 `confirmed: true`）并清空 `reposCache` |

`readBodyJson` 限制请求体 ≤1MB；handler 异常写 500 并附前 8 行堆栈，避免宿主把 reject 变成 400 空 body。

```mermaid
flowchart LR
  Panel["CodeWiki Panel (client.js)"] -->|"GET /api/codewiki/jobs 每 2s"| Jobs["guard + workspaceOnly + cachedOnly + queueAhead"]
  Panel -->|"GET /api/codewiki/repos"| Repos["SWR 缓存 / 单飞 refreshRepos"]
  Panel -->|"GET /api/codewiki/logs"| Logs["readLogTail NDJSON"]
  Panel -->|"GET /api/codewiki/models<br/>model-efforts"| Catalog["listModelCatalog / resolveModelEfforts"]
  Panel -->|"POST /api/codewiki/control"| Ctrl["cancel / compile / confirm / refresh"]
  Jobs --> Svc["service.list"]
  Repos --> Svc
  Ctrl --> Svc
  Repos --> CW["并发 8 × runCw status"]
```

---

## 8. 自动提交、系统提示与检索挂载

### 8.1 `autoCommitWiki(cwd, { jobId })`

把「等编译完成 → 提交 `.codewiki/`」的责任从会话模型收回插件侧。安全边界：

- 仅对磁盘存在的 `WIKI_PATHS` 以 `git add -- .codewiki CodeWiki.md` pathspec 形式操作；先 `withQuotepathOff` 关闭 `core.quotepath` 并用 `decodeGitPaths` 解码中文路径。
- 拒绝：非 git 仓库、无 HEAD、`MERGE_HEAD` / `CHERRY_PICK_HEAD` 存在、`rebase-merge` / `rebase-apply` 目录存在（而非残留 `REBASE_HEAD`）、目标路径未解决冲突、被 `.gitignore` 忽略、未配置 `user.name` / `user.email`。
- 分支合并式：在 `codewiki/wiki-<jobId>`（冲突时追加 `-2`…`-20`）提交，提交信息 `docs(wiki): 更新 CodeWiki 编译产物（<任务/篇数>）`（`--no-verify`），切回原分支后 `git merge --no-ff --no-verify --no-edit`，成功删除主题分支；合并失败则 `merge --abort` 并保留主题分支。detached HEAD 或建分支失败降级为 `mode: 'direct'` 直接提交。

### 8.2 `commitHintText` 与 `installUpdateReminder`

- `commitHintText(cwd, jobs)`：60s 缓存，仅在 `autoCommitState(latest) === 'pending'` 且最新 `done`/`partial` 任务 `finishedAt` 晚于 `git log -1 --format=%ct -- .codewiki CodeWiki.md` 时输出一次性「产物待提交」提醒。
- `installUpdateReminder(ctx, config)` 按 `agent/created` 与存量 `agents.list()` 注入两条系统提示 section：
  - `codewiki:compiled-wiki-first`（优先级 = `DEPLOYMENT_PERSONA_PREFIX` + 1）：有编译 Wiki 时引导先用 `codewiki_search` / `codewiki_read`。
  - `codewiki:update-reminder`（`TOOL_REPORT` + 1）：仅当 `CodeWiki.md` 存在时输出 `reminderText`（必须调用 `codewiki_generate`、不要手改 `.codewiki/`、不要等待轮询），并拼接 `commitHintText`。

### 8.3 `installSearchTools` 与 `workspaceOf`

`searchEnabled` 开启时动态导入 `./lib/search/tools.js` 与 `./lib/search/signals.js`，为每个 agent 注册 `runtime.search` 与 `runtime.read`，监听 `fs/observed` 记录 `read` 的 `present` 信号，并在 `ctx.effect` 释放 runtimes、注册项与 `WorkspaceIndex`。`workspaceOf(exec)` 从 `workingDirectory.get(session)` 或 `session.header.cwd` 解析工作区，缺失抛 `WORKSPACE_UNAVAILABLE`。实现细节见 [Workspace_Search_and_Indexing.md](workspace-search-and-indexing.md)。

### 8.4 自动更新调度 `autoScan`

60s 心跳，`autoUpdate` 开启且距上次扫描 ≥ `autoUpdateMin` 分钟时遍历已知仓库 ∪ job 历史工作区：

- 过滤：`workspaceOnly` 工作区清单、排除清单、worktree、无源码目录。
- 首次编译确认：只有「**无任务历史 ∩ 磁盘 status 为 `missing`/`uncompiled`**」的仓库进入内存 `pendingConfirm` 等待面板点「确认编译」，自动调度绝不代劳；判态失败记 `lastError` 并跳过。
- 其余以 `generateDef.execute({ cwd, scope: 'auto', auto: true, confirmed: true }, {})` 提交，分别统计 `lastScanSubmitted` / `lastScanBusy` / `lastScanNoop`。

---

## 9. 端到端数据流

```mermaid
sequenceDiagram
  participant M as 会话模型或面板
  participant T as codewiki_generate
  participant Q as userQuestions
  participant S as createJobService
  participant D as jobs.json
  participant N as runNativeJob
  participant G as 质量门与落地器
  participant W as .codewiki 与 git

  M->>T: 提交 cwd 与 scope
  T->>T: 排除清单 / worktree / 空壳闸门
  T->>Q: 首次编译时弹确认卡片
  Q-->>T: 用户确认或加入排除
  T->>S: submit(kind, cwd, wikiPath, scope, language)
  S->>D: 原子写 submitting 占位
  S-->>T: 返回 jobId 与 stage
  T-->>M: 立即返回 不等待
  loop 每 10s tick
    S->>D: acquireTickLock + mergeFromDisk + heartbeat
    S->>N: startNativeRun(docsDir 在仓库外)
    N->>S: onProgress / onLog 回调
    S->>D: flush 阶段与日志摘要
    N->>G: env → 增量决议 → 引擎 → gate → apply
    G->>W: 写文章 建索引 刷新基线 autoCommitWiki
    G-->>S: EngineResult
  end
  S->>D: 收割 usage blockers gate/apply 并 finishJob
  M->>T: 可选 codewiki_progress
  T->>S: svc.list 与 progressView
  S-->>M: 阶段 百分比 篇数 吞吐 错误
```

---

## 10. 组件与页面索引

| 本模块组件 | 对应文档页 |
| --- | --- |
| `createJobsStore`、`mergeJobLists`、`findActiveJob`、`adoptOrphan`、`planNativeReplay`、`appendLog`、`isTerminalStage` | [Job_Persistence,_Logging,_and_Update_Stage_Support.md](job-persistence-logging-and-update-stage-support.md) |
| `installSearchTools`、`workspaceOf`、`createContextSignals`、`WorkspaceIndex` | [Workspace_Search_and_Indexing.md](workspace-search-and-indexing.md) |
| `runNativeJob`、`snapshotNativeRun`、`mergeUnconsumed`、`doctor`、`writeLock`、`isAlive`、`createWorkspaceSnapshot` | [Native_Runtime_Lifecycle_and_Snapshot_State.md](native-runtime-lifecycle-and-snapshot-state.md) |
| `gateNativeOutput`、`applyNativeOutput`、`findOrphanPages` | [Native_Output_Application_and_Quality_Gate.md](native-output-application-and-quality-gate.md) |
| `runEngine`、`validateEngineResult`、`add` | [Engine_Entrypoint,_Result_Contract,_and_Output.md](engine-entrypoint-result-contract-and-output.md) |
| `startLlmBridge`、`onClientGone`、`onReqAbort`、`ChannelBreaker`、`entry.py` | [LLM_and_OpenAI_Bridge.md](llm-and-openai-bridge.md) 与 [FSoft_Engine_Python_Runtime.md](fsoft-engine-python-runtime.md) |
| `collectChangeSet`、`article-repair.js`、`article-contract.js` | [Article_and_Wiki_Document_Pipeline.md](article-and-wiki-document-pipeline.md) |
| 面板 `jobCard` / `engineLogBlock` / 总览交互 | [UI_Webview_Client.md](ui-webview-client.md) |
| `package.json`、`cordis.patch.yml`、`tools/fsoft-engine/setup-env.sh` | [Build,_Packaging,_and_Configuration.md](build-packaging-and-configuration.md) |
| 上层模块边界 | [Extension_Orchestration_and_Job_Control.md](extension-orchestration-and-job-control.md) · [User-Facing_Extension_and_Workspace_Intelligence_Layer.md](user-facing-extension-and-workspace-intelligence-layer.md) |

---

## 11. 运维、环境变量与常见故障定位

### 11.1 环境变量

| 变量 | 作用 |
| --- | --- |
| `DSH_CODEWIKI_JOBS_FILE` | 作业现场文件路径（默认 `%TEMP%/dsh-codewiki-jobs.json`） |
| `DSH_CODEWIKI_REPOS_FILE` | 已知仓库清单路径（默认由 `reposFileFor` 推导） |
| `DSH_CODEWIKI_TICK_MS` | Worker 节拍（≥250ms，默认 10000ms） |
| `DSH_CODEWIKI_ORPHAN_TAKEOVER_MS` | 孤儿接管阈值（≥60000ms，默认 300000ms） |
| `DSH_CODEWIKI_NATIVE_RECORD_DIR` / `DSH_CODEWIKI_NATIVE_RAW_TREE_DIR` / `DSH_CODEWIKI_LOG_DIR` | 更新记录、原始产物留档、NDJSON 日志根目录（均在仓库外） |
| `DSH_CODEWIKI_SOURCE_PROBE_EMPTY_TTL_MS` | 「无源码」探测缓存 TTL（默认 60s，避免误判后长时间静默跳过） |
| `DSH_CODEWIKI_AUTO_SCAN_MS` | 自动更新扫描心跳（默认 60000ms） |
| `DSH_CODEWIKI_PYTHON` | 原生引擎 Python 解释器兜底路径 |

### 11.2 诊断路径

| 现象 | 排查入口 |
| --- | --- |
| 提交即报「编译模型为空」或思考档位错误 | `Config.batchProvider` / `batchModel` / `batchReasoningEffort`，`/api/codewiki/models` 与 `/api/codewiki/model-efforts` |
| 设置调整「没生效」 | `retiredConfigKeys` 启动警告；检查 profile `cordis.patch.yml` 的 `codewiki` 覆盖条目是否为已删除旧键（`cordis.patch.yml` 中同 id 覆盖条目是整对象替换） |
| 任务一直 `queued` | 项目闸门 `serialProjects` / `parallelProjects`，面板 `queueAhead` 字段，`occupancyHeld` 与 `ORPHAN_TAKEOVER_MS` |
| 429 反复重提 | `decideRateLimitRelay`、`relayCount`、`relayJobId`、`channelRejection` 停止接力提示 |
| 报「已取消」但产物丢失 | 检查 `applyDeps.runCw` 是否误传 signal；取消到达时 `nativeResults` 是否已就绪 |
| 编译成功却提示「产物待提交」 | `autoCommitState`、`commitHintText`、`autoCommitWiki` 的 `reason`（非 git、被忽略、合并中、冲突、无 user.name/email） |
| 找不到引擎执行细节 | `job.logFile` 指向的 NDJSON 与 `/api/codewiki/logs?jobId=...&limit=...`；日志落盘失败看 `job.logError` |
| 任务现场损坏 | `jobs.json` 被隔离为 `.corrupt-<ts>` 并留下 `.corrupt` 标记，`loadForIdempotency` 以 fail-closed 拒绝提交，直到一次成功写入清除标记 |
