# index.js：插件入口、命令控制器与宿主集成

`index.js` 是 `@ikliml666/dsh-codewiki` 包的主入口（`package.json` 的 `"main": "index.js"`，`cordis.patch.yml` 中以 `id: codewiki` 装载），承担整个插件与 DeepSeek Harness（DSH）宿主之间的集成层职责：定义配置 schema、注册四个模型可调用工具、运行常驻编译任务机、暴露仅本机可访问的面板 HTTP 后端、注入会话系统提示与检索工具，并把编译产物的 git 提交责任从会话模型收回到插件侧。

插件本身不实现文档生成算法。编译执行与终态裁决委托给 [CodeWiki_Generation_Engine_Pipeline](../CodeWiki_Generation_Engine_Pipeline.md) 中的 `runNativeJob` 裁决链与 FSoft Python 引擎；检索、质量门、工作区索引与 vendored 平台能力见 [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform](../Workspace_Search,_Quality,_and_Vendored_FSoft_Platform.md)；侧边栏 UI 与配置表单见 [client.js.md](client.js.md)，bundle patch 与安装方式见 [cordis.patch.yml.md](cordis.patch.yml.md)。

## 1. 架构总览

```mermaid
flowchart TB
  subgraph HOST["宿主 DSH / cordis 服务"]
    CTX["cordis ctx"]
    LLM["llm 服务"]
    TOOLS["tools 注册表"]
    WEB["webServer 服务"]
    WR["workspaceRegistry"]
    CE["configEditor"]
    UQ["userQuestions"]
    WD["workingDirectory"]
    SP["systemPrompt"]
  end

  subgraph CORE["index.js 插件核心"]
    CFG["Config / liveConfig / retiredConfigKeys"]
    CW["cw 工具与进程封装"]
    GEN["codewiki_generate / codewiki_update"]
    PROG["codewiki_progress / progressView"]
    SVC["createJobService 任务机"]
    HTTP["installWebServer 本机后端"]
    AUTO["autoCommitWiki / commitHintText"]
    SCAN["autoScan 自动调度"]
    SEARCH["installSearchTools / installUpdateReminder"]
    DIALOG["createDialogHelpers"]
  end

  subgraph DOWNSTREAM["下游模块"]
    ENGINE["CodeWiki_Generation_Engine_Pipeline<br/>native-run / apply-plan / llm-bridge"]
    SEARCHLIB["Workspace_Search<br/>search/tools / quality-gate / job-store"]
    UI["client.js 侧边栏面板"]
  end

  subgraph EXTERNAL["外部进程与存储"]
    CWCLI["cw Rust CLI 或 bin/cw"]
    PY["FSoft Python 引擎 venv"]
    GIT["git 仓库"]
    FS["jobs.json / repos.json / NDJSON 日志"]
  end

  CTX -->|apply 注入| CFG
  CTX -->|apply| SVC
  CTX -->|apply| HTTP
  CTX -->|apply| SCAN
  CTX -->|apply| SEARCH
  CTX -->|apply| DIALOG
  LLM -->|stream / listProviders / resolveModelInfo| GEN
  LLM -->|llmRef| SVC
  TOOLS -->|register| CW
  TOOLS -->|register| GEN
  TOOLS -->|register| PROG
  WEB -->|register 回环路由| HTTP
  WR -->|workspaceOnly 过滤| HTTP
  WR -->|workspaceOnly 过滤| SCAN
  CE -->|excludePaths 持久化| DIALOG
  UQ -->|首次编译 / 取消排除卡片| DIALOG
  WD -->|workspaceOf| SEARCH
  SP -->|代码优先 / 维护提醒| SEARCH
  UI -->|GET /api/codewiki/*| HTTP
  HTTP -->|compile / cancel / list| SVC
  GEN -->|submit / findActive| SVC
  PROG -->|list| SVC
  SVC -->|runNativeJob| ENGINE
  SVC -->|runCw| CWCLI
  SVC -->|autoCommitWiki| GIT
  SVC -->|appendLog / jobsStore| FS
  SEARCH -->|createSearchTools| SEARCHLIB
  PY -->|引擎进程| ENGINE
  CWCLI -->|status / init / meta / index| GIT
```

### 1.1 依赖清单

| 依赖 | 用途 | 详见 |
| --- | --- | --- |
| `./lib/compiled-wiki.js` `hasCompiledWiki` | 判断会话仓库是否存在可见文章，决定是否注入「CodeWiki 优先」提示 | [CodeWiki_Generation_Engine_Pipeline.md](../CodeWiki_Generation_Engine_Pipeline.md) |
| `./lib/change-set.js` `collectChangeSet` | 采集 committed/staged/unstaged/untracked/deleted/renamed 四路变更，供 `idleNativeReason` 与 stale 分支判空 | [CodeWiki_Generation_Engine_Pipeline.md](../CodeWiki_Generation_Engine_Pipeline.md) |
| `./lib/engine/native-run.js` `runNativeJob`、`DEFAULT_ENGINE_ENTRY`、`DEFAULT_ENGINE_TIMEOUT_MS` | 原生引擎唯一裁决链：决议 update/full/no_change，推进引擎八段，落地质量门与提交 | [CodeWiki_Generation_Engine_Pipeline/engine.md](../CodeWiki_Generation_Engine_Pipeline/engine.md) |
| `./lib/job-store.js` `createJobsStore`、`mergeJobLists`、`findActiveJob`、`reassignSession`、`snapshotNativeRun`、`planNativeReplay`、`heartbeat`、`adoptOrphan`、`planForeignJob`、`lastSeenAt` | 任务现场持久化、损坏隔离、跨进程 tick 锁、孤儿接管与重放规划 | [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md](../Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md) |
| `./lib/job-logs.js` `appendLog`、`readLogTail`、`logStats`、`logFileOf` | 仓库外 NDJSON 引擎事件日志 | [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md](../Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md) |
| `./lib/engine/native-state.js` `mergeUnconsumed`、`readState`、`NATIVE_STATE_DIR`、`STATE_REQUIRED_DOCS`、`graphFileName`、`stateDocsDir` | 原生受管状态读取与消费范围核对 | [CodeWiki_Generation_Engine_Pipeline/engine_2.md](../CodeWiki_Generation_Engine_Pipeline/engine_2.md) |
| `./lib/update-record.js` `buildUpdateRecord`、`saveUpdateRecord`、`describeOutcome`、`TERMINAL`、`UPDATE_RECORD_REL` | 终态集合与可机读更新记录 | [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine.md](../Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine.md) |
| `./lib/git-paths.js` `withQuotepathOff`、`decodeGitPaths`、`addWikiPaths` | 中文路径八进制转义处理与产物路径按文件精确暂存 | [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md](../Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md) |
| `./lib/auto-update-guard.js` `evaluateAutoUpdatePause`、`configFingerprintOf`、`DEFAULT_PARTIAL_PAUSE_STREAK` | 顽固 partial 暂停自动更新判定与配置指纹 | [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md](../Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md) |
| `./lib/dirty-workspace-cleaner.js` `syncDirtyCleanerTasks`、`parseProviderModel`、`DIRTY_TASK_MARKER` | 脏工作区提交清理定时任务的幂等同步与清理会话的模型解析 | [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md](../Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md) |
| `./lib/search/tools.js`、`./lib/search/signals.js`（动态 import） | `codewiki_search` / `codewiki_read` 工具与上下文信号 | [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine.md](../Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine.md) |
| `@deepseek-ai/schemastery`、`@deepseek-ai/dsh-llm` | Config schema、`createUserMessage`、`BlockAssembler` 流式组装 | `package.json` |

运行环境要求见 `package.json`（`node >= 24.9.0`，`dsh >= 0.2.0-rc.0 < 0.5.0-0`）；原生引擎的 Python 依赖环境由 `tools/fsoft-engine/setup-env.sh` 在插件仓库外构造并校验依赖闭合。

## 2. 核心组件速览

| 组件 | 层级 | 职责 |
| --- | --- | --- |
| `apply(ctx, config)` | 插件入口 | 废弃键告警、注入 `llm`/`workspaceRegistry`、启动任务机与调度器、注册四个工具与 HTTP 路由、安装搜索工具与系统提示 |
| `Config` / `liveConfig` / `updateOptionsOf` / `retiredConfigKeys` | 配置 | schema 定义、运行参数归一化与硬顶裁剪、阶段模型与增量档位校验、升级后废弃键诊断 |
| `nativeChannelFor` / `resolveNativePython` / `nativeEnginePlan` | 引擎桥接 | 判定原生通道是否接管、解析 Python 解释器、构造只含占位 key 的子进程环境 |
| `createProofreadChat` / `validateStageModels` | 阶段模型 | 按 `modelByStage` / `effortByStage` 解析语义校对的目标模型与档位，目标不可用时粘滞切备选模型；提交前校验阶段模型引用与档位 |
| `cwToolDefinition` / `resolveBinary` / `runCw` / `parseStatus` | 命令控制器 | `cw` CLI 薄封装、三态判态、超时与 `onAbort` 信号终止 |
| `generateToolDefinition` / `updateToolDefinition` / `progressToolDefinition` | 命令控制器 | 提交制编译、确认卡片、排除/主分支/worktree/空壳闸门、只读进度视图 |
| `createJobService` 及其 `submit` / `cancel` / `list` / `listRaw` / `stop` / `tick` | 任务机 | 10s 节拍状态推进、项目闸门、原生执行器启停与结果收割、多实例合并与孤儿接管、429 限流接力 |
| `jobSummary` / `progressView` | 视图投影 | 面板与 `codewiki_progress` 共用的任务摘要；`progressView` 补充完成百分比 |
| `autoCommitWiki` / `autoCommitState` / `commitHintText` | 产物入库 | 主题分支提交合并、自动提交状态、一次性待提交提醒 |
| `installWebServer` | 本机后端 | 六个 `auth: 'anonymous'` + 回环 guard 的 HTTP 端点、SWR 缓存与单飞刷新 |
| `installSearchTools` / `workspaceOf` / `installUpdateReminder` | 会话集成 | 注册检索工具、解析会话工作区、注入两段系统提示 |
| `syncDirtyCleaners` / 清理会话模型监听 | 脏工作区清理 | 经宿主 `schedule` 幂等建/停/复「脏工作区提交清理」定时任务，并给清理会话切 `dirtyWorkspaceModel` |
| `createDialogHelpers` / `firstCompileQuestion` / `unexcludeQuestion` | 交互 | 原生提问卡片与 `excludePaths` 持久化 |
| `reposFileFor` / `readJsonFile` / `scanRepoFiles` / `mapLimit`（内含 `worker`） | 基础工具 | 持久化路径推导、JSON 安全读取、源码扫描、有界并发执行 |

## 3. 配置体系

`Config` 使用 `@deepseek-ai/schemastery` 定义全部 `volatile()` 字段，默认覆盖在 `cordis.patch.yml` 的 `codewiki` 条目中。配置读取统一经 `val(x)` 兼容 schemastery 包装对象与普通对象，再由 `liveConfig(config)` 归一化为内部运行参数：

- **编译模型通道**：`batchProvider` / `batchModel` 无默认值，留空会在 `submit` 的唯一模型通道校验中显式报错，杜绝静默空跑；`batchReasoningEffort` 与 `effortByStage` 由模型目录 `reasoning.efforts` 校验（`effortError`），`resolveModelEfforts` 优先 `llm.resolveModelInfo`，兼容 `llm.resolveModel`。备选通道 `fallbackProvider` / `fallbackModel` / `fallbackReasoningEffort` 必须成对填写或都留空，且不得与主编译模型相同，其思考档位同样经 `resolveModelEfforts` 校验。
- **阶段模型与阶段档位**：`modelByStage` 按阶段名指定模型引用 `provider/model`，`effortByStage` 按阶段名指定思考档位，二者只认会调用模型的三个阶段（`cluster` / `articles` / `proofread`）；`liveConfig` 仅做 trim、去空与阶段白名单过滤（旧配置残留的非模型阶段键不阻塞提交也不生效），模型引用格式与阶段档位由 `submit` 前的 `validateStageModels` 统一校验，拼错 key 或引用非法当场报错，不静默不生效。
- **并发与预算**：`requestLimit`（默认 100，硬顶 1000）、`emptyStreakLimit`（默认 3，0 关闭）、`leafNoProgressLimit`（默认 6，0 关闭，上限 30）、`staleFixConcurrency`（陈旧引用修复并发页数）、`overviewRefreshConcurrency`（父总览刷新并发）、`proofreadConcurrency`（语义校对并发）——三者均经 `boundedConcurrency` 归一化为 1–8 的整数，缺省/非整数/越界一律退回默认 2 而不静默钳制——以及 `serialProjects`（默认 true）/ `parallelProjects`（默认 2，上限 4）。
- **原生引擎**：`nativeEngine`（默认 true）、`nativeEnginePython`、`nativeEngineEntry`、`nativeEngineTimeoutMs`（0 = `DEFAULT_ENGINE_TIMEOUT_MS`），以及增量档位 `updateRung`（`0/1/2/3/3b`）和四个阈值 `updateTauNb/Grow/Full/Tree`。阈值留空返回 `undefined` 交给上游引擎默认，避免插件侧焊死上游默认；非法档位在 `submit` 时由 `updateOptionsOf` 提前抛错。
- **行为开关**：`autoCommit`、`autoUpdate`/`autoUpdateMin`、`mainBranchOnly`（默认 true）、`dirtyWorkspaceTask`（默认 true）/`dirtyWorkspaceModel`（默认 `workbuddy/hy4.1-flash`）/`dirtyWorkspaceIntervalMin`（默认 30，最小 5）、`workspaceOnly`、`excludePaths`、`articleLanguage`、`updateReminder`、`searchEnabled`、`semanticEnabled`、`searchIndexWaitMs`、`techdocs`、`nativeEngine`。

```mermaid
flowchart LR
  PATCH["cordis.patch.yml<br/>codewiki.config"] --> RAW["raw config"]
  RAW -->|启动时一次| RETIRED["warnRetiredConfigKeys<br/>retiredConfigKeys"]
  RAW --> VAL["val 解包"]
  VAL --> LIVE["liveConfig 归一化与裁剪"]
  LIVE --> SUBMIT["submit 校验<br/>provider/model/阶段模型与档位/rung"]
  LIVE --> CH["nativeChannelFor<br/>resolveNativePython"]
  LIVE --> GATE["项目闸门<br/>serialProjects / parallelLimit"]
  LIVE --> SVC["tick / startNativeRun"]
  LIVE --> HTTP["installWebServer 过滤与总览"]
  SUBMIT --> OPT["updateOptionsOf"]
  OPT --> RUN["runNativeJob"]
  CH --> RUN
```

`reposFileFor(jobsFile, explicit)` 负责从任务文件路径推导已知仓库清单路径：把基名中的 `-jobs` 换成 `-repos`（默认 `dsh-codewiki-jobs.json` → `dsh-codewiki-repos.json`），否则追加 `.repos`；`DSH_CODEWIKI_REPOS_FILE` 永远最优先。这样各测试套件隔离 `DSH_CODEWIKI_JOBS_FILE` 时不会把 fixture 路径污染进真实宿主的清单。`readJsonFile` 是容错 JSON 读取工具（异常返回 `null`）。

## 4. 工具层：命令控制器

插件向宿主 `tools` 服务注册四个工具，均检查 `enabled` 开关，且 `cwd` 经 `normalizeCwd` 把 Windows/Git-Bash 的 `/e/...` 归一为 `E:/...`。

### 4.1 `cw` —— Rust CLI 薄封装

允许子命令集合 `CW_SUBCOMMANDS = ['init', 'status', 'index', 'meta', 'path', 'projects', 'setup', 'uninstall']`。`resolveBinary` 顺序为：`binaryPath` → PATH 中的 `cw`（`where` / `which`）→ 插件自带 `bin/cw(.exe)` → `'cw'`。`runCw` 以 120s 超时启动子进程，并注册 `onAbort` 监听 `signal` 以 `SIGKILL` 终止；返回 `{ exitCode, stdout, stderr, timedOut }`。`parseStatus` 把输出归为 `missing` / `uncompiled` / `clean` / `stale` 四态，并从变更清单中摘除 `.codewiki/` 产物（编译基线落在产物提交之前，`git diff` 必然包含整批 `.codewiki/`，不过滤会导致面板永远显示「有变更」）。

### 4.2 `codewiki_generate` 与 `codewiki_update`

`codewiki_generate` 是提交制工具：判态与提交后立即返回，编译由后台服务推进；`codewiki_update` 是固定 `scope=auto` 的快捷入口，复用 `generateDef.execute` 并改写引导文案与错误前缀。执行顺序如下：

```mermaid
flowchart TB
  START["execute cwd scope unexclude"] --> EXCL{"命中 excludePaths?"}
  EXCL -->|是且 unexclude 非 true| NEUTRAL["返回 state=excluded<br/>中性终态不转述"]
  EXCL -->|是且 unexclude=true| UNEX["unexcludeQuestion 卡片"]
  UNEX -->|用户确认移除| REMOVE["configEditor 移除排除项"]
  UNEX -->|跳过或保持| KEEP["排除清单不变并返回"]
  EXCL -->|否| BR{"mainBranchOnly 且非主分支?"}
  BR -->|是| BRRET["拒绝或 auto 静默跳过<br/>返回 state=branch"]
  BR -->|否| WT{"detectLinkedWorktree?"}
  REMOVE --> WT
  WT -->|是| WTRET["拒绝或 auto 静默跳过"]
  WT -->|否| SRC{"hasCompilableSources?"}
  SRC -->|否| EMPTY["拒绝或 auto 静默跳过"]
  SRC -->|是| ACTIVE{"svc.findActive cwd?"}
  ACTIVE -->|是| EXIST["返回已有活动任务"]
  ACTIVE -->|否| STATUS["runCw status + parseStatus + wikiPathFor"]
  STATUS --> FIRST{"missing/uncompiled 且未确认?"}
  FIRST -->|是| CARD["firstCompileQuestion 卡片"]
  CARD -->|确认| FULL0["effectiveScope=full"]
  CARD -->|不编译| ADDEX["写入排除清单并返回"]
  CARD -->|不可用或跳过| NOPE["不提交并给出替代路径"]
  FIRST -->|否| NATIVE{"nativeChannelFor 支持<br/>且非 full?"}
  FULL0 --> NATIVE
  NATIVE -->|是| IDLE{"idleNativeReason 判空?"}
  IDLE -->|有变化| SUBN["submit kind=stale<br/>决议权在 runNativeJob"]
  IDLE -->|无变化| SKIP["跳过本轮不提交任务"]
  NATIVE -->|否| CLEAN{"clean 且非 full?"}
  CLEAN -->|是| UPTODATE["报告 Wiki is up to date"]
  CLEAN -->|否| STALE{"stale 且有过期文章?"}
  STALE -->|是| RUNSTALE["collectChangeSet + attributeChanges<br/>提交 stale 或拒绝推进基线"]
  STALE -->|否| FULL["cw init 如需 + submit kind=full"]
```

关键闸门与交互：

- **排除清单**：`excludePaths` 以换行/分号/逗号分隔绝对路径，`excludedItem` / `isExcluded` / `matchingExcludeItems` / `addExcludeItem` / `removeExcludeItems` 统一处理父目录与精确项覆盖关系；取消排除一次移除所有覆盖该 `cwd` 的条目。工具改动经 `createDialogHelpers.editExcludePaths` 走宿主 `configEditor`，与面板表单共用同一配置键并 volatile 热生效。
- **首次编译确认**：`firstCompileQuestion` 弹出 DSH 原生卡片（「确认」/「不编译（加入排除项）」）；`scope=full` 也不能绕过卡片，放行只认卡片确认、`args.confirmed`（面板按钮，schema 不暴露）或自动调度的显式标记。自动调度对「无任务历史 + 无 wiki」的仓库只登记 `pendingConfirm`，不代用户决定。
- **主分支闸门**：`mainBranchOnly`（默认开启）时 `mainBranchGate(cwd)` 在跑 `cw status` 之前先判当前分支，非主分支在工具入口对非 auto 调用抛错、对 auto 返回 `state: 'branch'`，`submit` 侧返回 `skipped: 'branch'`。
- **worktree 与空壳闸门**：`detectLinkedWorktree` 比较 `git rev-parse --git-dir` 与 `--git-common-dir` 识别 linked worktree（缓存 60s）；`hasCompilableSources` 经 `scanRepoFiles`（黑名单目录、二进制后缀、单文件 256KB、最多 2000 文件）判定是否有源码，有结果缓存 10 分钟、空结果缓存 60 秒（`DSH_CODEWIKI_SOURCE_PROBE_EMPTY_TTL_MS`）。`isDeadCompileTarget` / `isDeadCompileTargetAsync` 合并两者，用于启动清理与面板过滤，但目录已不存在时保留历史任务。
- **原生增量接管**：`nativeChannelFor` 允许 `full`/`stale`/`auto`，决议权在 `runNativeJob`；`idleNativeReason` 乐观判空（状态带 `forceFullReason` 或 `missingRepair` 条目直接不判空；受管状态必备文档与图文件齐备、四路变更与未消费变更均空才跳过；`consumedRange.headCommit` 落后于 cw 基线时再核对 `recordedHead..HEAD` 区间无源码变化），避免 AutoScan 每小时提交空转任务。`tickNative` 在首次启动执行器前（非重放、非全量、未取消的增量任务）还会用它二次判空，排队期间已无变化的任务直接收尾不启引擎。

### 4.3 `codewiki_progress` 与 `progressView`

`progressView(job)` 基于 `job.taskList` 中 `state === 'done'` 的占比计算 `progress`（无任务时为 `null`），其余字段直接来自 `jobSummary`。工具只读调用 `svc.list()`，支持 `cwd` 或 `jobId` 过滤，立即返回不阻塞，渲染出 stage、百分比、篇数（活动期优先取 `nativePagesWritten`，终态回退 `writtenCount`）、引擎阶段/日志路径、吞吐与 token 用量行、自动提交结果与错误。

## 5. 任务机：`createJobService`

编译只有原生引擎一条通道。`createJobService(config)` 返回 `{ submit, cancel, list, listActiveCwds, listRaw, findSummary, findActive, start, stop, tick }`，内部以 `TICK_MS`（默认 10000ms，`DSH_CODEWIKI_TICK_MS`）节拍推进，并用 `JOBS_FILE`（`DSH_CODEWIKI_JOBS_FILE`，默认 `os.tmpdir()/dsh-codewiki-jobs.json`）持久化最多 `MAX_JOBS_KEPT = 30` 条任务。

### 5.1 状态与终态语义

- 进度阶段：`queued` → `articles`；面板粗粒度阶段由 `NATIVE_STAGE_TO_PANEL` 映射：`env`/`graph`/`cluster` → `prepare`，`articles` → `articles`，`proofread`/`validate` → `validate`，`index`/`baseline` → `index`，`commit` → `commit`。引擎真实九段另存 `job.nativeStage`，八段耗时另存 `job.nativeStageTimings`。
- 终态：`done` 表示完整成功；`partial` 表示写成部分文章但存在未消化变化或质量阻塞（**不推进基线**）；`failed` 表示无可交付成果；`cancelled` 表示已取消且基线绝不前移。
- `jobSummary` 为面板与 `codewiki_progress` 的共用投影：`panel: true` 时终态任务省略 `taskList`、`blockers` 截断至 3 条，`nativeResult` 经 `nativeResultBrief` 裁剪为 `outcome`/`stage`/`gate.outcome`/`apply.outcome`，`nativeLogs` 保留最近 40 条经 `nativeLogBrief` 裁剪的事件，避免 2s 轮询推送十几倍冗余数据。`tps` 由 `tpsSamples` 聚合得到（生成阶段吞吐 = 总输出 token /（总请求耗时 − 总首 token 等待），无 `ttftMs` 的老样本退回端到端），另给 `avgTtftMs`；`nativePagesWritten` 与 `nativeDetail` 来自引擎进度帧。

### 5.2 原生执行器启停、收割与取消

```mermaid
sequenceDiagram
  participant M as 模型或面板
  participant S as JobService
  participant J as jobs.json / jobsStore
  participant R as runNativeJob 裁决链
  participant P as 面板轮询 /api/codewiki/jobs

  M->>S: submit kind cwd scope language
  S->>J: 先写 submitting 占位并校验模型通道
  S->>S: setStage articles 或 queued
  M-->>M: 立即返回 jobId
  loop 每 TICK_MS 或 submit 后立即 tick
    S->>J: acquireTickLock + mergeFromDisk + heartbeat
    S->>S: syncCancelFlags 与项目闸门 activeIds
    S->>R: startNativeRun 经 nativeEnginePlan 构造 env
    R-->>S: onProgress 阶段/百分比/篇数
    S->>S: nativeStageTimings 累加 + recordNativeLog
    R-->>S: EngineResult 含 gate/apply/commit/usage
    S->>S: tickNative 收割 usage/articles/blockers/autoCommit
    S->>S: saveRecord 写仓库外更新记录 + finishJob
    S->>J: flush 落盘终态并释放 tick 锁
  end
  P->>S: GET /api/codewiki/jobs
  S-->>P: jobSummary panel true
```

- `startNativeRun` 将引擎原始产物 `docsDir`、TechDocs `techdocsDir`、原始树留档根 `nativeRawTreeDir()`、更新记录目录 `nativeRecordDir()` 全部放在仓库外临时目录，避免 `.codewiki/` 被提前建出导致落地器误判 `wiki-missing`，也避免污染 git 状态；临时件的清理统一走 `cleanupNativeTempDirs(jobId)`（`docsDir`、`${docsDir}.dsh-leaf-base` 与 `techdocsDir`），但 `finally` 在非 `done`/非 `cancelled` 且未取消时保留 `docsDir` 现场供下一轮重放续跑，且同 job 已有新执行器接管时旧执行器不碰共享 `docsDir`；`finishJob` / `fail` 在无活动执行器时兜底清理，留档树始终保留。`deps.applyDeps.runCw` 与 `commit` 复用主实现，且落地事务**故意不接 `ac.signal`**：取消只终止引擎进程树，已启动的 apply 事务照常跑完，`tickNative` 按真实结果收割，杜绝把「已落盘、已提交」改写成「产物未落地」。
- `deps.chat` 由 `createProofreadChat` 构造：按阶段模型解析目标（`modelByStage.proofread` / `effortByStage.proofread`，没配就用主编译模型与全局兜底档），目标模型不可用时整轮粘滞切备选模型（单轮请求遇 429/401/403/404/5xx 立即切，桥内 5xx 需重试耗尽才切），切换以 `note` 记录到任务现场；实际请求经 `llmChat` 走宿主 `llm`，`llmChat` 抛出的错误带结构化 `code` / `status` 供切换判定。同一轮内 `staleFixConcurrency` / `overviewRefreshConcurrency` / `proofreadConcurrency` 分别控制陈旧引用修复、父总览刷新与语义校对的并发页数；`nativeEnginePlan` 只把 `bridge.placeholderKey` 放入 `CODEWIKI_API_KEY`，真实凭证不进入子进程环境或日志，并设置 `PYTHONIOENCODING=utf-8`、`PYTHONUTF8=1`、`CODEWIKI_NO_KEYRING=1`。
- `cancel(jobId)` 仅置 `cancelRequested` 并立即落盘（`queued` 且无执行器的任务当场置 `cancelled` 终态，已有 `nativeAborters` 入口则直接 `abort()`），不必等下一轮 tick；`tickBody` 在跨实例同步取消标记后分情况处理：结果已就绪或执行器已结束则按真实结果收割，执行器仍在跑则 `AbortController.abort()` 并等待收割，否则直接置 `cancelled` 终态。
- **429 限流接力**：桥遇 429 由 `llm-bridge` 判停整轮后，`afterRateLimitOutcome` 按 `decideRateLimitRelay` 决定是否自动重新提交同仓库任务接力（`relayOf` / `relayCount` 记录接力链，单链上限 `RATE_LIMIT_RELAY_MAX`）；连续 `RATE_LIMIT_ALL_NODES_STREAK` 个任务均 429 或带明确冷却时间时改为等待（`rateLimitRetryWaitMs`）后由 `tickBody` 的 `kickDeferredRelays` 到点重新提交；渠道级拒绝（`rateLimitChannelRejection`）直接停链并写 note 提示人工处理。等待队列只在内存，进程重启即丢。

### 5.3 多实例安全、持久化与 `stop`

- 启动即从磁盘种子 `rememberRepo`，清理 Temp 沙箱终态任务与 `isDeadCompileTarget` 命中的噪音任务，并从已知仓库清单摘除空壳/worktree。
- `mergeFromDisk` + `dirtyIds` + `dirty` 实现「只写变更过的任务」与「本实例内存现场不被磁盘旧快照反向覆盖」；`flush` 在把本地脏任务写回前还会读一次磁盘任务：磁盘已请求取消时把 `cancelRequested` 补到本地（取消标记不可逆），磁盘已进入终态而本地仍非终态时直接采用磁盘快照，避免本实例把别的实例刚推进到的终态洗掉。`heartbeat` 与 `lastSeenAt` 判定归属存活，`planForeignJob` / `adoptOrphan` 接管停更孤儿或作废无执行状态的排队项，`planNativeReplay` + `snapshotNativeRun` 按非敏感执行快照重跑并尽量复用已落盘叶子断点。`listRaw()` 给自动调度提供任务精简现场（`cwd`、`stage`、时间、`blockers`、`changeSet`、`configFingerprint`）。
- `acquireTickLock` / `releaseTickLock` 通过 `${file}.lock` 与 `instanceTag` 保证同一时刻只有一个实例推进 tick，释放时校验 token 归属。任务现场损坏时 `loadJobs` fail-closed 抛错，拒绝把损坏现场当成空任务以避免重复编译。
- `occupancyHeld` 防止停更任务长期占住项目闸门；`serialProjects`（`parallelLimit = 1`）或 `parallelProjects` 决定 `activeIds` 上限，其余任务保持 `queued` 并注入 `queueAhead` 排队可见性。
- `stop()` 置 `stopped = true` 并清除定时器，tick 入口与 `flush` 同时让路，防止停机过程中的在途 tick 用旧内存现场把其他实例已推进到终态的任务「复活」；cordis 生命周期通过 `ctx.effect(() => () => service.stop())` 挂载清理器。

## 6. 产物自动提交与系统提示

`autoCommitWiki(cwd, { jobId })` 把「等待编译完成 → 提交 `.codewiki/`」完全收归插件：仅操作 `WIKI_PATHS = ['.codewiki', 'CodeWiki.md']` 固定 pathspec（两个根路径始终保留，便于整目录被删除时 `ls-files --deleted` 仍能捕获并提交删除），暂存改由 `addWikiPaths(run, paths)` 按文件精确 `git add`，先用 `withQuotepathOff` 关闭 `core.quotepath` 保证中文页名可读，再检查 git 仓库、HEAD、merge/rebase/cherry-pick 进行中、未解决冲突、`.gitignore` 忽略与 `user.name`/`user.email`；正常路径在主题分支 `codewiki/wiki-<jobId>` 上 `git commit --no-verify` 后 `--no-ff` 合并回原分支并 `-d` 删除主题分支，detached HEAD 或建分支失败降级 `mode: 'direct'` 直接提交，合并失败立即 `merge --abort` 并保留主题分支。

`autoCommitState(job)` 把 `committed` / `no-changes` / `pending` 统一为单一判据，保证提示与系统提示不会重复提醒；`commitHintText(cwd, jobs)` 以 60s 缓存比较最近成功编译完成时间与 `WIKI_PATHS` 最后提交时间，仅在自动提交失败时注入一次性「产物待提交」提醒。

`installUpdateReminder(ctx, config)` 为每个 agent 注入两段 `systemPrompt.section`：

1. `codewiki:compiled-wiki-first`（位于 persona 之后、其他指导之前）：`hasCompiledWiki(cwd)` 为真时要求优先使用 `codewiki_search` / `codewiki_read`。
2. `codewiki:update-reminder`（位于 `TOOL_REPORT` 之后）：会话仓库根存在 `CodeWiki.md` 时注入 `reminderText`（收尾必须调用 `codewiki_generate`、不要手改 `.codewiki/`、不要等待轮询、自动提交成功则无需跑 git）并追加 `commitHintText`。

## 7. 本机面板后端：`installWebServer`

通过 `ctx.inject(['webServer'])` 注册六个路由，全部显式 `auth: 'anonymous'` 并叠加 `guard` 仅允许 `127.0.0.1` / `::1` / `::ffff:127.0.0.1` 回环访问（非回环写 403）；同时 `ctx.inject(['workspaceRegistry'])` 支持 `workspaceOnly` 过滤。

| 端点 | 方法 | 说明 |
| --- | --- | --- |
| `/api/codewiki/jobs` | GET | `service.list({ panel: true })`，按工作区与非终态规则过滤、`cachedOnly` 编译对象过滤，并给 `queued` 任务注入 `queueAhead` / `queueAheadCount` |
| `/api/codewiki/repos` | GET | 仓库总览：签名失效 + SWR 30s 缓存 + 单飞刷新 + 启动 800ms 预热；`computeReposSig` 含工作区、已知仓库、活动任务与 `excludeVersion`；`buildReposSnapshot` 用 `mapLimit(..., 8)`（内含 `worker`）并发执行异步空壳检测与 `cw status`（8s），给出 `state`、`articleCount`、`lastJob`（`pickOverviewJob` 活动优先其次最新）、`excluded`、`needsConfirm` 与调度统计 |
| `/api/codewiki/logs` | GET | `?jobId=&limit=`，读取仓库外 NDJSON 全量日志（`readLogTail` / `logStats`） |
| `/api/codewiki/models` | GET | `listModelCatalog(llm)`，返回宿主已注册 provider/model，30s 缓存；单 provider 探测失败仅附 `error` 不影响其他 |
| `/api/codewiki/model-efforts` | GET | `?provider=&model=`，`resolveModelEfforts` 拉取 `reasoning.efforts`、`defaultEffort`、`context`，60s 缓存 |
| `/api/codewiki/control` | POST | `cancel`（`service.cancel`）、`refresh`（清总览缓存）、`compile`（带 `confirmed: true` 调 `generateDef.execute`）、`confirm`（从 `pendingConfirm` 摘除并提交）；请求体上限 1MB |

```mermaid
sequenceDiagram
  participant UI as client.js 面板
  participant HTTP as installWebServer 路由
  participant SVC as JobService
  participant FS as reposCache / NDJSON / jobs.json
  participant CW as cw status

  UI->>HTTP: GET /api/codewiki/repos
  alt 缓存命中且未过期
    HTTP-->>UI: reposCache + 实时 scheduler / needsConfirm
  else 首次无缓存
    HTTP->>FS: computeReposSig + buildReposSnapshot mapLimit 8
    HTTP->>CW: 并发 cw status
    HTTP->>FS: 写 reposCache
    HTTP-->>UI: 真实数据
  else 有旧缓存
    HTTP-->>UI: 旧数据 stale=true
    HTTP->>FS: 后台单飞 refreshRepos
    UI->>HTTP: 800ms 后补拉
  end
  UI->>HTTP: POST /api/codewiki/control compile 或 confirm
  HTTP->>SVC: compile confirmed true
  SVC-->>HTTP: jobId / stage
  HTTP-->>UI: ok true 并清 reposCache
  UI->>HTTP: GET /api/codewiki/jobs（2s 轮询）
  HTTP->>SVC: list panel true
  SVC-->>UI: jobSummary 列表
```

## 8. 宿主集成与自动调度

### 8.1 `apply` 生命周期

```mermaid
flowchart TB
  A["apply ctx config"] --> B["warnRetiredConfigKeys"]
  B --> C["ctx.inject llm 与 workspaceRegistry"]
  C --> D["createDialogHelpers + createJobService + service.start"]
  D --> E["ctx.effect 注册 service.stop"]
  E --> F["生成 cw / generate / update / progress 四个 tool 定义"]
  F --> G["ctx.inject tools 逐个 register<br/>单工具 schema 失败只丢该工具"]
  G --> H["installWebServer 六个本机路由"]
  H --> I["installSearchTools 动态导入检索模块"]
  I --> J["installUpdateReminder 注入系统提示段"]
  J --> K["60s autoScan 定时器 + effect 清理"]
  K --> L["session/event 监听切脏工作区清理会话模型"]
  L --> M["syncDirtyCleaners 120s 定时同步宿主定时任务"]
```

`installSearchTools(ctx, config)` 在 `searchEnabled` 开启时动态导入 `./lib/search/tools.js` 与 `./lib/search/signals.js`，通过 `ctx.inject(['workingDirectory'])` 与会话 `header.cwd` 实现 `workspaceOf(exec)`，为每个 agent 注册 `runtime.search` 与 `runtime.read`，监听 `fs/observed` 记录上下文信号，并在 `ctx.effect` 释放索引、运行时与工具注册。`createDialogHelpers` 注入 `userQuestions` 与 `configEditor`，`askUser` 发出 `firstCompileQuestion` / `unexcludeQuestion` 卡片，`onExcludeChanged` 递增 `excludeVersion` 令总览缓存立即失效。

`apply` 还通过 `ctx.on('session/event')` 监听 `session/title`：标题以 `DIRTY_TASK_MARKER` 开头的清理会话在 `queueMicrotask` 中经 `parseProviderModel(dirtyWorkspaceModel)`（默认 `workbuddy/hy4.1-flash`）改写 agent 模型；`syncDirtyCleaners` 以 `DSH_CODEWIKI_DIRTY_SYNC_MS`（默认 120000ms，启动 3s 后再跑一次）经 `ctx.get('schedule')` 调 `syncDirtyCleanerTasks`，为已知仓库与任务历史里的 git 目录幂等建/停/复「脏工作区提交清理」定时任务，间隔取 `dirtyWorkspaceIntervalMin`，并在 `ctx.effect` 中清定时器。

### 8.2 自动更新调度器 `autoScan`

以 `DSH_CODEWIKI_AUTO_SCAN_MS`（默认 60000ms）心跳检查 `autoUpdate` 与 `autoUpdateMin`（最小 5 分钟），合并 `loadKnownRepos()` 与 `service.list()` 的 `cwd`，并遵守 `workspaceFilterPaths(schedWorkspaceRegistry, config)`、`excludedItem`、`isWorktreeCwd`、`mainBranchGate`（`mainBranchOnly` 开启时非主分支静默跳过，带 60s 缓存）与 `hasCompilableSources`：

```mermaid
flowchart TB
  T["60s 心跳 autoScan"] --> G{"autoUpdate 且无扫描中<br/>且距上次超过 autoUpdateMin?"}
  G -->|否| END["返回"]
  G -->|是| REPOS["合并 knownRepos 与 job 历史 cwd"]
  REPOS --> EACH["逐仓库遍历"]
  EACH --> WS{"workspaceOnly 命中?"}
  WS -->|否| SKIP["lastScanSkipped++"]
  WS -->|是| EX{"在 excludePaths?"}
  EX -->|是| CLR["摘除 pendingConfirm"]
  EX -->|否| DEAD{"worktree 或空壳?"}
  DEAD -->|是| IGN["静默跳过"]
  DEAD -->|否| HIST{"有编译任务历史?"}
  HIST -->|否| ST["cw status 判态"]
  ST -->|missing/uncompiled| PEND["登记 pendingConfirm<br/>等待用户确认"]
  ST -->|判态失败| ERR["记 lastError 下一轮重试"]
  ST -->|其它| PAUSE{"evaluateAutoUpdatePause<br/>顽固 partial 暂停?"}
  HIST -->|是| PAUSE
  PAUSE -->|是| PZ["记 autoPausedRepos<br/>noteAutoScanOnce 每小时一次"]
  PAUSE -->|否| SUB["generateDef.execute<br/>scope=auto auto=true confirmed=true"]
  SUB -->|submitted| CNT1["lastScanSubmitted++"]
  SUB -->|jobId 幂等命中| CNT2["lastScanBusy++"]
  SUB -->|无变更| CNT3["lastScanNoop++"]
```

`pendingConfirm` 仅存在内存：无任务历史且无 wiki 的仓库等用户在面板点「确认编译」或 `POST /api/codewiki/control {action:"confirm"}`；用户点排除后 `onExcludeChanged` 摘除该条目。自动调度不会替用户做首次建 wiki 的决定。

顽固 partial 防死循环：`autoScan` 先取 `hasUncommittedSource(cwd)`（`git status` 失败记入 `schedState.lastError` 并跳过该仓库），再把 `service.listRaw()`、`readCompiledBaseline`、`configFingerprintOf(c)` 交给 `evaluateAutoUpdatePause`；连续 `DEFAULT_PARTIAL_PAUSE_STREAK` 轮 partial 且 HEAD 与模型配置未变（或源码仍有未提交改动）时该仓库记入 `schedState.autoPausedRepos` 并跳过本轮，条件解除后自动移出；暂停原因经 `noteAutoScanOnce` 同一仓库每小时最多打印一次。`autoScan` 自身异常由定时器 `.catch` 记入 `schedState.lastError`。

## 9. 关键设计约束与故障边界

| 约束 | 实现位置 | 目的 |
| --- | --- | --- |
| 原生通道唯一且显式 | `nativeChannelFor`、`tickBody` | 开关关闭或 scope 不支持时直接 fail，绝不中途静默切回旧实现冒充成功 |
| 模型通道唯一 | `submit`、`llmChat` | 只走宿主 `llm` 服务已注册的 provider/model；凭证不进插件配置与子进程环境 |
| 独占模型选择权归调用方 | `nativeEnginePlan` | `CODEWIKI_MAIN_MODEL` 必须由 `submit` 显式传入 `c.batchModel`，不依赖 `bridge.model` |
| `workspaceOnly` 语义一致 | `workspaceFilterPaths` | 面板、总览与自动调度共用同一过滤清单；注册表异常降级不过滤，全部解析失败则返回空清单暂停自动编译 |
| 归一化路径身份 | `normPathKey` | 仅在 win32 折叠大小写；POSIX 上保持大小写敏感，避免 `/home/u/Foo` 与 `/home/u/foo` 混淆 |
| jobs 现场 fail-closed | `loadJobs`、`createJobsStore` | 损坏文件时隔离并拒绝提交，防止幂等判定失效导致重复编译 |
| 取消不吞产物 | `tickNative`、`tickBody` | 落地事务不接取消信号，终态以真实 EngineResult 为准；半成品绝不前移基线 |
| 自动编译不跑脏工作区 | `submit`（`auto` 分支）、`autoScan`、`syncDirtyCleaners` | 质量门与基线推进都以已提交 HEAD 为准；脏工作区由宿主定时任务提交源码后自动恢复，手动编译（`auto=false`）仍可显式触发 |
| 只编译主分支 | `mainBranchGate`、`generateToolDefinition`、`submit`、`autoScan` | 非主分支在判态与提交前静默跳过（60s 缓存），避免分支现场推进基线 |

## 10. 与其他模块的关联

- [client.js.md](client.js.md)：消费本页 `/api/codewiki/jobs`、`/api/codewiki/repos`、`/api/codewiki/models`、`/api/codewiki/model-efforts`、`/api/codewiki/control` 端点，渲染 `jobSummary` 的任务卡片、阶段分段带、引擎日志块与设置表单。
- [cordis.patch.yml.md](cordis.patch.yml.md)：随包合并的安装条目与配置覆盖说明，对应本页 `Config` schema 与 `apply`。
- [CodeWiki_Generation_Engine_Pipeline.md](../CodeWiki_Generation_Engine_Pipeline.md) 及其 [engine.md](../CodeWiki_Generation_Engine_Pipeline/engine.md)、[engine_2.md](../CodeWiki_Generation_Engine_Pipeline/engine_2.md)、[engine_3.md](../CodeWiki_Generation_Engine_Pipeline/engine_3.md)、[engine_4.md](../CodeWiki_Generation_Engine_Pipeline/engine_4.md)：`runNativeJob` 裁决链、变更集、LLM 桥、质量门、落地器与 Python 引擎入口；本页只负责起进程、收进度、按结果判终态。
- [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform.md](../Workspace_Search,_Quality,_and_Vendored_FSoft_Platform.md) 及其 [engine_5.md](../Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md)、[fsoft-engine.md](../Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine.md)：`job-store` 持久化语义、NDJSON 日志、检索工具实现、更新记录、质量门与 vendored FSoft 环境脚本。
