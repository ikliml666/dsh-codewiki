---
title: dsh-codewiki 插件入口与生命周期
type: module
source_files:
  - index.js
tags: []
generated_by: fsoft-native
fsoft_page: Extension_Entry_and_Lifecycle.md
---
# dsh-codewiki 插件入口与生命周期

## 1. 简介

`index.js` 是 `@ikliml666/dsh-codewiki`（版本 `0.22.1`）的 cordis 插件主入口，由 `package.json` 的 `main` 与 `exports["."]` 指向，插件 id 固定为 `dsh-codewiki`（导出常量 `name`）。它是整个插件唯一的**编排层与生命周期边界**，职责可以概括为五件事：

1. **声明配置契约**：导出 `Config`（基于 `@deepseek-ai/schemastery` 的全 `volatile` schema），并提供 `liveConfig`、`retiredConfigKeys`、`updateOptionsOf` 等归一化与校验函数。
2. **宿主服务装配**：在 `apply(ctx, config)` 中通过 `ctx.inject` 注入 `llm`、`workspaceRegistry`、`userQuestions`、`configEditor`、`tools`、`webServer`、`workingDirectory`、`agents` 等服务，并在 `ctx.effect` 中注册清理钩子。
3. **常驻任务机**：`createJobService(config)` 维护磁盘持久化的任务队列，以 10s tick 推进编译；负责幂等、并发闸门、跨实例接管、取消、429 限流接力、进度裁剪、日志落盘与终态记账。**本模块只负责「起进程 / 收进度 / 按结果判终态」，不在 tick 中重写任何引擎裁决链**（裁决链固定在上游模块，见 [Documentation_Engine_Execution,_Native_Runtime,_and_Validation.md](documentation-engine-execution-native-runtime-and-validation.md)）。
4. **对外能力注册**：向会话注册 `cw`、`codewiki_generate`、`codewiki_update`、`codewiki_progress` 四个工具；向本机面板注册 6 个回环 HTTP 端点；按需安装 `codewiki_search` / `codewiki_read` 搜索工具与系统提示 section；运行自动更新调度器。
5. **产物与工作区闸门**：首次编译确认与取消排除卡片、排除清单、linked worktree 检测、空壳目录检测、自动提交（`autoCommitWiki`）与提交提醒（`commitHintText`）。

编译执行本身委托给原生 FSoft Python 引擎通道；文章契约、质量门、落地器、搜索索引、日志存储等基础能力位于其他模块，本文仅描述入口层如何调用它们，不重复其内部实现。

## 2. 系统上下文与总体架构

```mermaid
flowchart TB
  Host["DeepSeek Harness 宿主 (cordis)"]
  Patch["cordis.patch.yml / profile 覆盖配置"]
  Entry["index.js (apply, Config)"]
  Svc["createJobService 常驻任务机"]
  Tools["工具层: cw / codewiki_generate / codewiki_update / codewiki_progress"]
  Dialog["createDialogHelpers: userQuestions + configEditor"]
  Web["installWebServer: 本机回环 HTTP 后端"]
  Sched["autoScan 自动更新调度器"]
  Search["installSearchTools"]
  Prompt["installUpdateReminder 系统提示"]
  Guards["闸门与工具函数: 排除清单 / worktree / 源码探测 / parseStatus / idleNativeReason"]
  Native["runNativeJob 原生引擎通道"]
  Logs["job-logs / job-store / update-record"]
  Client["client.js Webview 面板"]

  Patch --> Host
  Host --> Entry
  Entry --> Svc
  Entry --> Tools
  Entry --> Dialog
  Entry --> Web
  Entry --> Sched
  Entry --> Search
  Entry --> Prompt
  Tools --> Guards
  Tools --> Svc
  Sched --> Tools
  Dialog --> Tools
  Svc --> Native
  Svc --> Logs
  Svc --> Guards
  Web --> Svc
  Web --> Guards
  Client --> Web
  Prompt --> Guards
  Web --> Dialog
  Search --> Web
```

相关模块文档：

- 打包形态、bundle patch 与依赖声明：Build_Packaging_and_Configuration.md
- 变更集、更新记录、作业存储、日志、编译产物检测与 worktree 路径工具：Shared_Foundation,_Artifact_State,_and_Workspace_Services.md，细分见 Top-Level_Library_Artifacts_Jobs_and_Path_Helpers.md、Top-Level_Library_Artifacts_Jobs_and_Path_Helpers_change_set_and_git_paths.md、Top-Level_Library_Artifacts_Jobs_and_Path_Helpers_job_state_and_records.md
- 运行时索引检索、上下文信号、排序与分页：Workspace_Search_and_Ranking.md，细分见 Workspace_Search_and_Ranking_tools.md
- 原生引擎执行、裁决链、质量门、落地器、LLM/原生进程桥与 Python 引擎运行时：[Documentation_Engine_Execution,_Native_Runtime,_and_Validation.md](documentation-engine-execution-native-runtime-and-validation.md)
- 侧边栏面板 UI 与卡片渲染：[Webview_UI_Client.md](webview-ui-client.md)

### 2.1 宿主服务注入清单

| 服务 | 注入位置 | 用途 | 缺失时的行为 |
| --- | --- | --- | --- |
| `llm` | `apply` | 唯一模型通道；`llmRef` 供提交时的模型校验、语义校对与原生引擎桥使用 | 提交任务时报错，要求重启宿主 |
| `workspaceRegistry` | `apply` / `installWebServer` | `workspaceOnly` 过滤：面板展示与自动调度均只覆盖已注册工作区 | 不过滤（兼容老宿主与测试 ctx） |
| `userQuestions` | `createDialogHelpers` | 首次编译确认、取消排除原生提问卡片 | `askUser` 返回 `{ok:false}`，工具给出替代路径（面板确认） |
| `configEditor` | `createDialogHelpers` | 持久化 `excludePaths`（工具与面板表单共享同一写路径） | 文档提示用户手动编辑设置 |
| `tools` | `apply` / `installSearchTools` | 注册四个编译工具，以及 `codewiki_search` / `codewiki_read` | 对应能力静默不注册 |
| `webServer` | `installWebServer` | 注册本机面板端点 | 面板不可查进度，但插件不报错 |
| `workingDirectory` | `installSearchTools` | 解析会话工作区（`workspaceOf`） | 回退 `session.header.cwd` |
| `agents` | `installSearchTools` / `installUpdateReminder` | 存量会话补装运行时（cordis 严格语义下不能 `ctx.agents` 直接访问） | 仅依赖 `agent/created` 事件 |

注入回调参数是「注入了所声明服务的 ctx 切片」，实现统一使用 `rc?.serviceName ?? rc` 兼容旧 mock，且校验方法存在性（如 `typeof wr.list === 'function'`）。

## 3. 配置契约与运行时归一

### 3.1 `Config` 字段分组

`Config` 中所有字段都标记为 `.volatile()`，由宿主 `configEditor` 热生效，不需要重启插件即可调整；`cordis.patch.yml` 的 `codewiki` 覆盖条目是整对象替换，未写字段回落到 schema 默认值（见 Build_Packaging_and_Configuration.md）。

| 分组 | 字段（默认值） | 说明 |
| --- | --- | --- |
| 总开关与 CLI | `enabled: true`、`binaryPath: ''` | `enabled=false` 后四个工具立即报错；`binaryPath` 留空时按 `resolveBinary` 解析 |
| 编译模型 | `batchProvider: ''`、`batchModel: ''`、`batchReasoningEffort: ''`、`effortByStage: {}` | **无默认值**：必须由用户在设置页选定已注册 provider/model；留空提交时显式报错，避免 200 + 空内容静默空跑 |
| 预算与熔断 | `requestLimit: 100`、`emptyStreakLimit: 3` | 单模块写作请求硬顶 1000；连续空产出 200 无正文/无工具调用熔断，正常任务最大 1 次、故障任务 27 次 |
| 并发与语言 | `serialProjects: true`、`parallelProjects: 2`、`articleLanguage: '中文'` | 串行模式等价于并行上限 1；关闭串行后按 1–4 并行推进多仓库 |
| 会话提示与搜索 | `updateReminder: true`、`searchEnabled: true`、`semanticEnabled: false`、`searchIndexWaitMs: 5000` | 搜索工具独立于 Wiki 生成；语义索引为预留开关 |
| 产物与自动更新 | `autoCommit: true`、`excludePaths: ''`、`autoUpdate: false`、`autoUpdateMin: 30`、`workspaceOnly: true` | 自动提交只处理 `.codewiki` 与 `CodeWiki.md`；自动更新默认关闭 |
| 原生引擎 | `nativeEngine: true`、`nativeEnginePython: ''`、`nativeEngineEntry: ''`、`nativeEngineTimeoutMs: 0` | 引擎是唯一编译通道；0 表示默认 180 分钟；解释器解析顺序见 3.4 |
| 附加产物与增量 | `techdocs: false`、`updateRung: ''`、`updateTauNb/Grow/Full/Tree: ''` | TechDocs 站点导出默认关闭；增量参数留空即使用上游默认值 |

### 3.2 `liveConfig` 与废弃配置键

`val(x)` 兼容 cordis 响应式配置代理（`x.get()`）与普通对象。`liveConfig(config)` 将配置归一为内部运行参数，关键约束：

- `requestLimit`：非正值退回 100，上限 1000；`emptyStreakLimit`：负值/非数字退回 3，0 表示关闭熔断。
- `parallelLimit`：`serialProjects !== false` 时恒为 1，否则取 `parallelProjects` 并钳制在 1–4。
- `autoUpdateMin` 最小 5，`searchIndexWaitMs` 最小 1。
- `nativeEngine` 必须显式透出（`val(c.nativeEngine) !== false`），否则 `nativeChannelFor` 永远读到 `undefined`，形成「开关打开但静默走旧路径」的假象。

`retiredConfigKeys(raw)` 对比 raw 键集与 `Config.dict`，`warnRetiredConfigKeys(ctx, raw)` 在 `apply` 启动时告警并指明清理位置（profile 的 `cordis.patch.yml` 中 `codewiki` 条目的 `config`）。这是因为 schemastery 对未知键既不报错也不清理，插件升级后删除/改名的旧键会静默失效。

### 3.3 增量参数与模型目录校验

```mermaid
flowchart LR
  Raw["Config: updateRung / updateTau*"]
  Options["updateOptionsOf"]
  Submit["submit 唯一校验点"]
  NativeRun["native-run 下发 updateOptions"]
  Catalog["listModelCatalog + resolveModelEfforts"]
  Effort["effortError 档位校验"]
  Raw --> Options --> Submit --> NativeRun
  Catalog --> Effort --> Submit
```

- `updateOptionsOf(cfg)`：`updateRung` 仅允许 `0 / 1 / 2 / 3 / 3b`，四个 `tau_*` 必须是 `[0,1]` 内的数；非法值或空串/NaN/越界分别表现为抛错或 `undefined`（交给上游默认，避免插件与上游默认值漂移）。只在 `submit` 中校验一次。
- `listModelCatalog(llm)` 走 `llm.listProviders()` + `llm.listModels(id)`，单 provider 失败只填充 `entry.error`，不影响其他 provider。
- `resolveModelEfforts(llm, provider, model)` 优先 `llm.resolveModelInfo`，兜底 `llm.resolveModel`，返回 `reasoning.efforts`、`defaultEffort`、`context`；`effortError(efforts, effort)` 在档位表存在且不匹配时拦下提交，防止 provider 返回 200 + 空内容导致整轮静默空跑。

### 3.4 原生通道参数

- `nativeChannelFor(cfg, {kind, scope})`：仅当 `nativeEngine === true` 且 `effectiveScope` 为 `full / stale / auto` 时返回 `{python, entry, timeoutMs, scope}`，否则返回 `null`。`scope` 缺省由 `kind` 推导；`full`、`stale`、`auto` 全部由 `native-run.js` 依据 change-set 与受管状态自行决议 update/full/no_change，入口层只如实传递 `scope`。
- `resolveNativePython(cfg)`：配置 `nativeEnginePython` > `process.env.DSH_CODEWIKI_PYTHON` > `'python'`；不做「找一个能用的解释器」的启发式，避免把环境不闭合伪装成引擎故障。
- `nativeEnginePlan(channel, {bridge, model, clusterModel})`：构造子进程环境，`PYTHONIOENCODING='utf-8'`、`PYTHONUTF8='1'`、`CODEWIKI_NO_KEYRING='1'`，以及 `CODEWIKI_BASE_URL`、`CODEWIKI_API_KEY`（桥随机生成的占位 key，真实凭证不进子进程环境或日志）、`CODEWIKI_MAIN_MODEL`、`CODEWIKI_CLUSTER_MODEL`。模型名必须由调用方从 `c.batchModel` 显式传入——`llm-bridge` 返回值不含 `model` 字段。

## 4. 插件入口 `apply` 与生命周期

```mermaid
sequenceDiagram
  participant Host as cordis 宿主
  participant Idx as index.js apply
  participant Cfg as Config / liveConfig
  participant Svc as createJobService
  participant Tools as tools 注册表
  participant Web as webServer
  participant Extra as 搜索与系统提示

  Host->>Idx: apply(ctx, config)
  Idx->>Cfg: warnRetiredConfigKeys(ctx, config)
  Idx->>Host: ctx.inject llm / workspaceRegistry
  Idx->>Idx: 构造 schedState 与 createDialogHelpers
  Idx->>Svc: createJobService(config); service.start()
  Idx->>Host: ctx.effect(() => () => service.stop())
  Idx->>Idx: generateToolDefinition / updateToolDefinition
  Idx->>Host: setInterval(autoScan, DSH_CODEWIKI_AUTO_SCAN_MS)
  Idx->>Host: ctx.effect(() => () => clearInterval(scanTimer))
  Idx->>Tools: 逐个注册 cw / codewiki_generate / codewiki_update / codewiki_progress
  Idx->>Web: installWebServer(ctx, service, {config, schedState, compile})
  Idx->>Extra: installSearchTools(ctx, config)
  Idx->>Extra: installUpdateReminder(ctx, config)
  Host->>Idx: dispose
  Idx->>Svc: service.stop()
  Idx->>Host: 释放 scanTimer / 工具 / 搜索索引
```

`apply` 中的关键防御性设计：

- **cordis effect 语义**：`ctx.effect(() => () => service.stop())` 返回清理函数本身；若写成 `() => service.stop()` 会在启动时立即停掉服务。
- **工具注册隔离**：逐个 `try/catch`，单工具 JSON Schema 校验失败只使该工具不可用，不让 fiber 回滚已注册的全部工具。
- **`workspaceRegistry` 双注入**：调度器与面板各自注入，保证 `workspaceOnly` 在后台编译与面板展示上语义一致，不会出现「面板看不见但后台在编译」。
- **面板编译入口**：`compile: (args, exec) => generateDef.execute({ ...args, confirmed: true }, exec)`，用户按按钮即视为确认，绕过首次编译卡片。
- **内部辅助函数**：`readJsonFile(p)` 静默解析 JSON 失败返回 `null`；`progressView(job)` 在 `jobSummary` 上按 `taskList` 完成比例附加 `progress` 百分比，供 `codewiki_progress` 输出渲染。

### 4.1 `stop()` 与多实例失效

`service.stop()` 设置 `stopped = true` 并清除 tick 定时器。由于飞行中的 tick 可能正在 await 引擎/模型，`flush()` 入口检查 `stopped` 直接让路，防止旧实例把已由新实例推进到终态的任务按旧阶段写回磁盘（「复活」任务并占住串行闸门）。

## 5. 工具层

| 工具 | 定义函数 | 语义 |
| --- | --- | --- |
| `cw` | `cwToolDefinition(cfg)` | Rust CLI 薄封装，仅允许 `init / status / index / meta / path / projects / setup / uninstall`；超时 120s；用于判态与维护，不用于手写文章 |
| `codewiki_generate` | `generateToolDefinition(cfg, svc, helpers)` | 判态后提交后台编译任务并立即返回；`scope=auto/full/stale`；支持 `unexclude` 取消排除 |
| `codewiki_update` | `updateToolDefinition(cfg, generateDef)` | 固定 `scope='auto'` 的日常维护快捷入口，复用 `generateDef.execute` 并替换报错文案与收尾引导 |
| `codewiki_progress` | `progressToolDefinition(cfg, svc)` | 只读查进度，支持按 `cwd` 或 `jobId` 过滤；输出与面板同源的 `jobSummary` + `progressView` |

`cw` 子进程由 `runCw(binary, cwd, args, timeoutMs, signal)` 管理，吸收 stdout/stderr、超时 `SIGKILL`、AbortSignal 取消；内部局部 `onAbort` 监听器在 `error` 与 `close` 时移除，避免泄漏。`resolveBinary(cfg)` 优先 `binaryPath`，其次 PATH 里的 `cw`（Win32 用 `where`，POSIX 用 `which`），找不到再回退插件自带 `bin/cw(.exe)`，与源码同步演进。

### 5.1 原生提问卡片与排除清单

`firstCompileQuestion(cwd)` 与 `unexcludeQuestion(cwd, hits)` 生成 DSH `userQuestions` 卡片：

- 首次编译选项：`确认` / `不编译（加入排除项）`。`scope=full` 不绕过卡片；放行只认 `args.confirmed === true`（面板按钮，schema 不暴露）、卡片确认或取消排除卡片中的「取消排除并编译」。
- 取消排除选项：`取消排除并编译` / `仅取消排除` / `保持排除`；命中父目录排除项时额外提示「该目录下所有仓库都会恢复编译」。
- `renderExcludeOutcome(value)` 让排除终态保持中性，不向模型解释用户自己的排除决定，避免模型追问或建议改设置。

排除清单工具函数：`splitExcludeList`（换行/分号/中英文逗号分隔）、`excludedItem` / `isExcluded`（命中即返回原文/布尔）、`matchingExcludeItems`（取消排除时移除所有覆盖该 cwd 的条目，含父目录项）、`addExcludeItem`、`removeExcludeItems`。匹配基于归一化小写路径前缀判断（Win32 大小写不敏感语义在本实现中统一用于排除判定）。`createDialogHelpers` 的 `editExcludePaths` 经 `configEditor.edit(ctx.fiber.entry, ...)` 写入，并通过 `onExcludeChanged` 递增 `schedState.excludeVersion` 使面板仓库总览缓存立即失效。

### 5.2 提交判态流程

```mermaid
flowchart TD
  Start["codewiki_generate / codewiki_update.execute"]
  Gate0["enabled / svc / cwd 存在性"]
  Excl["excludedItem 排除清单检查"]
  UnExcl["askUser 取消排除卡片 → editExcludePaths"]
  WT["detectLinkedWorktree + hasCompilableSources 闸门"]
  Status["runCw cw status → parseStatus + wikiPathFor"]
  Active["svc.findActive(cwd) 幂等"]
  First["missing/uncompiled 且未确认 → firstCompileQuestion"]
  Idle["nativeChannelFor 接管 stale/auto → idleNativeReason"]
  Clean["status=clean 且 scope!=full → 报告最新"]
  Full["cw init 如 missing → svc.submit kind=full"]
  Ret["返回 {cwd, scope, wikiPath, state, jobId?, stage?, submitted, notes}"]

  Start --> Gate0 --> Excl
  Excl -->|命中且 unexclude| UnExcl --> WT
  Excl -->|命中且非 unexclude| Ret
  Excl -->|未命中| WT
  WT -->|worktree / 无源码| Ret
  WT -->|放行| Status --> Active
  Active -->|已有活动任务| Ret
  Active -->|无| First
  First -->|未确认 / 拒绝 / 卡片不可用| Ret
  First -->|确认或已确认| Idle
  Idle -->|无变化且受管状态齐备| Ret
  Idle -->|stale 且原生接管| Full
  Idle -->|否则| Clean
  Clean -->|最新| Ret
  Clean -->|需编译| Full --> Ret
```

关键细节：

- `normalizeCwd(input)` 在 Win32 上把 Git-Bash `/e/...` 归一为 `E:/...`；POSIX 原样保留。
- `parseStatus(stdout)` 识别 `missing / uncompiled / clean / stale` 四态（三态判定 + clean 细分），解析 `M <file>` 与 `! <article>`，通过 `normalizeArticlePath` 统一 `/` 分隔符，并摘除 `.codewiki/` 产物变更（避免基线落后一个产物提交造成「刚编完仍显示有变更」）。
- `status=stale` 但原生通道接管时，**不执行旧 planner 的 needsFull/unmapped 判定**，也不对 `clean` 直接短路（`cw status` 只看 committed，看不见工作区未提交变化与受管状态缺失）；`idleNativeReason` 是唯一的乐观空转跳过判据：必须同时满足 cw 基线存在、`collectChangeSet` 成功、`readState` 成功、`consumedRange.headCommit === baseline`、`STATE_REQUIRED_DOCS` 齐备、依赖图文件存在、`mergeUnconsumed.effectiveChanges` 为空；任何一项判不准都返回 `null`（照常提交）。
- 保留兼容分支 `runStaleUpdate` / `attributeChanges`：当 `nativeChannelFor` 返回 `null`（如 `nativeEngine=false`，虽然目前编译只允许原生通道）时，用 frontmatter `source_files` 做文件级归属判定，未归属变更一律拒绝刷新基线。

## 6. 常驻任务机 `createJobService`

### 6.1 状态机与阶段映射

```mermaid
flowchart TD
  Sub["submit: 闸门 + 幂等 + 模型校验"]
  Subm["submitting 占位"]
  Queued["queued 排队等待项目闸门"]
  Articles["articles 原生引擎阶段"]
  TermDone["done 完整成功"]
  TermPart["partial 部分完成, 基线不推进"]
  TermFail["failed 无成果"]
  TermCancel["cancelled 基线不推进"]

  Sub --> Subm
  Subm -->|并行未满| Articles
  Subm -->|并行已满| Queued
  Queued -->|轮到| Articles
  Articles -->|runNativeJob 结果| TermDone
  Articles -->|runNativeJob 结果| TermPart
  Articles -->|runNativeJob 结果| TermFail
  Articles -->|cancelRequested| TermCancel
  Queued -->|cancelRequested| TermCancel
```

面板粗粒度 `stage` 与引擎真实 `nativeStage` 的映射表 `NATIVE_STAGE_TO_PANEL`：

| 引擎 `nativeStage` | 面板 `stage` | 说明 |
| --- | --- | --- |
| `env` / `graph` / `cluster` | `prepare` | 三段对用户都是「摸清仓库」，另由 `nativeStageTimings` 保留细分耗时 |
| `articles` | `articles` | 写作阶段 |
| `proofread` / `validate` | `validate` | 校对与质量门同属「校验产物」，避免两个都叫检查的步骤 |
| `index` / `baseline` | `index` | 索引与基线 |
| `commit` | `commit` | 落地提交 |

`jobSummary(job, {panel})` 是面板与 `codewiki_progress` 共用的唯一投影：裁剪 `nativeResult` 为 `{outcome, stage, gate.outcome, apply.outcome}`（避免 2s 轮询推送 11KB 的 `gate.articles`），`nativeLogs` 仅最近 40 条、终态 `panel=true` 时 `taskList` 置空、`blockers` 截断（面板 3 条 / 工具 20 条），并计算 `tps` 与 `avgTtftMs`（最近 200 个桥请求样本）。`autoCommitState(job)` 将自动提交归为 `committed / no-changes / pending` 三态，供提示去重。

### 6.2 tick 推进与多实例并发

```mermaid
flowchart TD
  Tick["tick(): stopped / ticking / acquireTickLock"]
  Merge["mergeFromDisk + syncCancelFlags + heartbeat"]
  Occup["计算 activeIds 项目闸门, occupancyHeld 排停更实例"]
  Foreign["planForeignJob: LEAVE / VOID / ADOPT"]
  Cancel["cancelRequested 处理: abort 进程树 / 结果已就绪则收割"]
  Queue["queued 且轮到 → articles"]
  Channel["nativeChannelFor 初始化 job.channel / nativeChannel"]
  NativeTick["tickNative: 启动或收割 runNativeJob"]
  Flush["flush(): mergeFromDisk + dirtyIds 保护 + store.save"]

  Tick --> Merge --> Occup --> Foreign --> Cancel --> Queue --> Channel --> NativeTick --> Flush
```

- **锁与脏标记**：`acquireTickLock()` 保证同一时刻只有一个实例推进；`dirty` 使无事可做的实例不写 `JOBS_FILE`；`dirtyIds` 保护本实例内存现场不被磁盘快照反向覆盖；`flush` 保留磁盘上不可逆的 `cancelRequested` 与终态。
- **多实例职责**：`owner` 标识创建实例，`heartbeat` 更新 `lastSeenAt`；`planForeignJob` 结合 `ORPHAN_TAKEOVER_MS`（默认 5 分钟，最小 60s）决定 `LEAVE / VOID / ADOPT`，其中排队/提交阶段停更的任务被作废（否则重启后永久占住闸门与幂等）；`mergeJobLists` 回收已被拥有者删除的幽灵任务。
- **启动期清理**：移除位于系统临时目录的终态任务；移除 `isDeadCompileTarget` 命中的 worktree / 空壳目录历史任务，并从 `REPOS_FILE` 摘除。目录已不存在时不删除历史，保留查看价值。
- **取消语义**：运行中的原生任务先 `nativeAborters.get(id).abort()` 终止引擎进程树，但落地事务不接 signal；若结果已落地或执行器已结束（`nativeResults.has` / `nativeExecutionFinished`），交由 `tickNative` 按真实落盘事实收尾，绝不把「已提交、基线已推进」改写成 `cancelled`。

### 6.3 持久化文件布局

| 路径 | 来源 | 内容 |
| --- | --- | --- |
| `JOBS_FILE`：`DSH_CODEWIKI_JOBS_FILE` 或 `<tmp>/dsh-codewiki-jobs.json` | `lib/job-store.js` | 任务现场；`MAX_JOBS_KEPT = 30` |
| `REPOS_FILE`：`reposFileFor(JOBS_FILE, DSH_CODEWIKI_REPOS_FILE)` | 本模块 | 已知仓库登记；把 `JOBS_FILE` 基名中的 `-jobs` 替换为 `-repos`，保证测试隔离时不污染宿主清单 |
| `NATIVE_RECORD_DIR`：`DSH_CODEWIKI_NATIVE_RECORD_DIR` 或 `<tmp>/dsh-codewiki-native-records` | `saveRecord(..., {outDir})` | 更新记录按 jobId 分目录落盘，避免提交后污染工作区 |
| `NATIVE_RAW_TREE_DIR`：`DSH_CODEWIKI_NATIVE_RAW_TREE_DIR` 或 `<tmp>/dsh-codewiki-native-raw` | `runNativeJob.rawTreeRoot` | 引擎原始 docs 树留档（事实来源，不进 `.codewiki/`） |
| `<tmp>/dsh-codewiki-native-<jobId>` | `startNativeRun.docsDir` | 引擎消费工作副本，`finally` 清理；必须位于仓库外，否则落地器把已存在的 `.codewiki/` 判为 `wiki-missing` |
| `<tmp>/dsh-codewiki-techdocs-<jobId>` | `techdocsDir` | TechDocs 站点临时输出，读成写集后清理 |
| 每 job 的 NDJSON 日志 | `lib/job-logs.js` | `recordNativeLog` 同步落盘，完整黑匣子由 `/api/codewiki/logs` 翻查 |
| 仓库内 `.codewiki/`、`CodeWiki.md` | 落地器 / `autoCommitWiki` | 正式产物与入口；`_meta.yaml:last_compiled_commit` 是编译基线 |

## 7. 原生引擎执行、进度与终态

```mermaid
sequenceDiagram
  participant Tick as tickNative
  participant Run as startNativeRun / runNativeJob
  participant Bridge as LLM 桥与 Python 引擎
  participant Apply as 落地器与自动提交
  participant Log as recordNativeLog / saveRecord

  Tick->>Run: 启动一次长任务 (AbortController)
  Run->>Bridge: nativeEnginePlan 环境 + runNativeJob
  Bridge-->>Run: onProgress / onLog 事件流
  Run->>Log: 内存 40 条 + NDJSON 落盘 + tpsSamples
  Run->>Apply: gate 裁决 → applyNativeOutput → commit
  Apply-->>Run: EngineResult {outcome, blockers, gate, apply, usage}
  Run->>Tick: nativeResults.set(job.id, res)#59; void tick()
  Tick->>Tick: 收割 usage/articles/blockers/autoCommit/nativeResultBrief
  Tick->>Log: saveRecord(job, judged, {outDir: nativeRecordDir()})
  Tick->>Tick: finishJob 或 cancelled 终态 → afterRateLimitOutcome
  Tick->>Tick: flush() 立即落盘
```

- **进度只映射不裁决**：`onProgress` 记录 `nativeStage / nativePercent / nativeMessage / nativeStageTimings`，映射 `stage`，按 `${stage}|${percent}|${writtenCount}` 签名去重后写日志（防止高频进度帧挤掉关键事件）。`recordNativeLog` 同时采集 `phase='bridge'` 的 `usage.output` 与耗时，供 `tps` 徽标计算。
- **文章明细以质量门为准**：`job.articles` 取 `res.gate.articles` 中 `action === 'write'` 的页，`skip` 记为失败，而非采信引擎自报计数。
- **终态三态**：`done` 表示完整成功（必需文章全部写好、变更全部有归属、质量门全过）；`partial` 表示有部分成果但完整性不成立，**不推进编译基线**，未消化变化仍会在下次编译出现；`failed` 表示无可交付成果。`cancelled` 单独处理，`canAdvanceBaseline` 恒为 `false`。
- **原生通道任务快照**：`snapshotNativeRun` / `planNativeReplay` 在宿主重启后对 `nativeStarted` 任务进行断点续跑判定（保留已完成叶子），不可用则明确 `fail`。
- **清理**：`finally` 删除 `docsDir` 与 `techdocsDir`，保留 `rawTreeRoot` 留档；日志写入失败时置 `job.logError` 让用户可见，不静默。

原生引擎内部实现、质量门、落地器与 Python 运行时见 [Documentation_Engine_Execution,_Native_Runtime,_and_Validation.md](documentation-engine-execution-native-runtime-and-validation.md)，其中与本模块直接交互的环节包括：Engine_Client_Lifecycle_and_Workspace_Snapshot.md、LLM_and_Native_Runtime_Bridges.md、Quality_Gate_Proofreading_and_Result_Contract.md、Plan_Application_and_Wiki_Documentation_Maintenance.md 与 [Python_Engine_Runtime.md](python-engine-runtime.md)。

## 8. 429 限流接力

桥遇 429 立即判本轮失败、不等冷却；收尾时由 `afterRateLimitOutcome` 自动重新提交同仓库任务接力。`decideRateLimitRelay` 是纯函数（便于单测）：

```mermaid
flowchart TD
  In["afterRateLimitOutcome(job, res)"]
  Rej["rateLimitChannelRejection 渠道级拒绝"]
  Stop["none 不接力, 提示更换模型或渠道"]
  Dec["decideRateLimitRelay"]
  Wait["wait 冷却后重提"]
  Relay["relay 立即重提"]
  Delay["rateLimitRetryWaitMs: retryAfterMs → 错误消息最早可于 ISO 再试 → 60s, 上限 30min"]
  Pending["rateLimitRelay.pending 队列由 kickDeferredRelays 检查"]
  Submit["launchRelayJob → submit({relayOf, relayCount})"]

  In --> Rej
  Rej -->|是| Stop
  Rej -->|否| Dec
  Dec -->|none| Stop
  Dec -->|hasRetryAfter 或 relayDepth+1 ≥ 3| Wait --> Delay --> Pending --> Submit
  Dec -->|relay| Submit
```

`RATE_LIMIT_ALL_NODES_STREAK = 3`，等待默认 60s、上限 30 分钟；渠道级拒绝（如 `access_rejected [U002]`）立即停止接力，避免连续撞墙，并告知已写页保留在受管目录可供下轮增量续跑。接力参数保留 `kind / cwd / wikiPath / scope / language / auto / sessionId / prebuiltTasks / changeSet`，并写入 `relayOf` 与 `relayCount`。

## 9. 本机面板 HTTP 后端 `installWebServer`

所有端点声明 `auth: 'anonymous'`（面板用裸 HTTP 路由 + 浏览器 fetch，无宿主认证通道），由 `isLoopbackRequest` 守卫限制在 `127.0.0.1 / ::1 / ::ffff:127.0.0.1`，非回环返回 403；`readBodyJson` 限制 1MB。

| 方法与路径 | 功能 | 要点 |
| --- | --- | --- |
| `GET /api/codewiki/jobs` | 任务列表（2s 轮询） | `panel:true` 裁剪；`workspaceOnly` 过滤终态任务（非终态始终显示）；`cachedOnly` 排除死目标；为 `queued` 附加 `queueAhead` / `queueAheadCount` |
| `GET /api/codewiki/repos` | 仓库总览 | 有界并发 8 跑 `cw status`；`SWR` 30s 缓存 + 单飞刷新 + 启动 800ms 预热；合并 `scheduler` 与 `pendingConfirm` 实时态；排除 `/ stale` 由签名 `computeReposSig` 判定 |
| `GET /api/codewiki/logs?jobId=&limit=` | NDJSON 引擎事件日志 | 默认 200 条，附 `stats` 与 `logError` |
| `GET /api/codewiki/models` | 模型目录 | 30s 缓存，数据源为宿主 `llm` |
| `GET /api/codewiki/model-efforts?provider=&model=` | 思考档位目录 | 60s 缓存，数据源为 `resolveModelInfo` |
| `POST /api/codewiki/control` | 控制入口 | `cancel`（`service.cancel`）、`refresh`（清 repos 缓存）、`compile`（`confirmed:true`）、`confirm`（从 `pendingConfirm` 摘除后编译） |

`pickOverviewJob(jobs)` 决定仓库总览展示的任务：优先活动任务，其次按 `updatedAt / finishedAt / createdAt` 取最新，避免同仓多任务时永远显示最旧的失败记录。`buildReposSnapshot` 中 wiki 路径固定为 `<cwd>/.codewiki`（省去每仓一次 `cw path`），子进程超时或非零退出显式标记 `state='error'`，避免把超时谎报为 `clean`。面板 UI 的卡片与渲染逻辑见 [Webview_UI_Client.md](webview-ui-client.md)。

## 10. 自动更新调度器 `autoScan`

`apply` 中每 `max(100, DSH_CODEWIKI_AUTO_SCAN_MS || 60000)` 触发一次，间隔受 `autoUpdateMin`（分钟，最小 5）与 `schedState.lastScan` 控制；`scanning` 单飞。

```mermaid
flowchart TD
  Start["autoScan: c.autoUpdate 且间隔到点"]
  Sources["合并 loadKnownRepos 与 service.list 的 cwd"]
  Ws["workspaceOnly 过滤 isExcluded(cwd, wsPaths)"]
  Ex["excludePaths / worktree / 无源码 → 跳过"]
  Built["compiledKeys = job 历史中的仓库集合"]
  Check["无历史交集 → runCw cw status"]
  Pending["missing/uncompiled → pendingConfirm 登记, 不提交"]
  Submit["generateDef.execute({scope: auto, auto: true, confirmed: true})"]
  Count["lastScanSubmitted / Busy / Noop / Skipped / Pending / Error"]

  Start --> Sources --> Ws --> Ex --> Built --> Check
  Check -->|首次且无 wiki| Pending --> Count
  Check -->|已有 wiki 或已有历史| Submit --> Count
```

「首次编译必须用户确认」的判据是**「无编译任务历史 ∩ 磁盘上无 wiki」**的交集：只看历史会在历史被截断后重复询问，只看 status 会在 wiki 被删后重复询问。判态失败时本轮跳过该仓库并记录 `lastError`，不替用户做决定。`pendingConfirm` 仅存在于内存，重启后重扫；用户点过确认的仓库已有任务历史，不会再次登记。

## 11. 编译产物自动提交与提交提醒

`autoCommitWiki(cwd, {jobId})` 把「等编译完成 → 提交 `.codewiki/`」的责任从会话模型收回到插件侧。路径白名单 `WIKI_PATHS = ['.codewiki', 'CodeWiki.md']`，使用 `git add -- <paths>` 的 pathspec 形式，绝不 `-A`；且始终 `withQuotepathOff` 处理中文路径（见 Top-Level_Library_Artifacts_Jobs_and_Path_Helpers.md）。

```mermaid
flowchart TD
  In["autoCommitWiki(cwd, {jobId})"]
  Pre["存在产物路径 / git 仓库 / HEAD / 非 merge-rebase-cherry-pick / 无冲突 / 未被 ignore / 有 user.name+email / 有改动"]
  Branch{"当前分支?"}
  Direct["detached HEAD → commitOn → mode direct"]
  Topic["switch -c codewiki/wiki-jobId → commitOn → switch 回原分支"]
  Merge["merge --no-ff --no-verify --no-edit topic"]
  Abort["merge --abort, 保留主题分支, 返回失败原因"]
  Done["branch -d topic, 返回 sha/message/mode/branch"]

  In --> Pre --> Branch
  Branch -->|无| Direct
  Branch -->|有| Topic --> Merge
  Merge -->|成功| Done
  Merge -->|失败| Abort
```

安全边界：不 amend、不 push、不改写历史、不跑仓库钩子（`--no-verify`）；rebase 进行中判据用 `rebase-merge/`、`rebase-apply/` 目录而非残留的 `REBASE_HEAD`；进入主题分支后的任何失败都在 `finally` 中切回原分支；`commitOn` 按实际暂存的正式 `.md` 文章数生成 `docs(wiki): 更新 CodeWiki 编译产物（任务 <id>，N 篇文章）` 提交信息。任一条件不满足即降级返回 `{committed:false, reason}`。

`commitHintText(cwd, jobs)`（60s TTL 缓存）只在「自动提交确实没成功」时向系统提示注入一次性「CodeWiki 产物待提交」提醒：比较最近一次 `done/partial` 且有文章写成功任务的 `finishedAt` 与 `git log -1 --format=%ct -- .codewiki CodeWiki.md` 的时间戳，并要求 `autoCommitState(latest) === 'pending'`。`reminderText(cwd)` 提供常规 wiki 维护指引（调用 `codewiki_generate`、不要手改 `.codewiki/`、不要等待/轮询、不要跑 git）。

## 12. 会话提示与搜索工具安装

### 12.1 `installUpdateReminder(ctx, config)`

对每个 agent（存量经 `ctx.inject(['agents'])`，新增经 `agent/created`）注入两个 `systemPrompt.section`：

1. `codewiki:compiled-wiki-first`：`order = getSectionOrder('DEPLOYMENT_PERSONA_PREFIX') + 1`，仅当 `updateReminder !== false`、`searchEnabled !== false` 且 `hasCompiledWiki(cwd)` 时返回文本，要求优先使用 `codewiki_search / codewiki_read`。
2. `codewiki:update-reminder`：`order = getSectionOrder('TOOL_REPORT') + 1`，仅当 `cwd` 下存在 `CodeWiki.md` 时返回 `reminderText(cwd)`，有必要时附加 `commitHintText(cwd)`。

两个 `text` 回调均实时求值，开关切换、项目切换或删除 wiki 无需重启；判定入口文件用 `CodeWiki.md` 而非 `.codewiki/` 目录，避免空骨架误触发。

### 12.2 `installSearchTools(ctx, config)`

`searchEnabled === false` 时直接返回。动态导入 `./lib/search/tools.js` 与 `./lib/search/signals.js`，经 `createSearchTools` 注册 `runtime.search` 与 `runtime.read`（覆盖包住原 `read`/`grep`），`workspaceOf` 解析会话工作区，`ctx.on('fs/observed')` 记录上下文信号，`ctx.effect` 统一释放 runtime、注册项与所有 `WorkspaceIndex`。PTC root 下通过 `registry.visible(agent)` 读取真实定义。检索实现与排序见 Workspace_Search_and_Ranking.md。

## 13. 闸门、缓存与环境变数

| 机制 | 函数 | 判据与缓存 |
| --- | --- | --- |
| 排除清单 | `excludedItem` / `isExcluded` / `addExcludeItem` / `removeExcludeItems` / `matchingExcludeItems` | 换行/分号/逗号分隔，绝对路径前缀覆盖；无缓存，经 `configEditor` 热更新 |
| linked worktree | `detectLinkedWorktree`、`isWorktreeCwd` | `git rev-parse --git-dir --git-common-dir` 归一化后不同即为 worktree；`isWorktreeCwd` 缓存 60s，`cachedOnly:true` 用于 2s HTTP 热路径，避免事件循环 `spawnSync` |
| 可编译源码探测 | `hasCompilableSources`、`scanRepoFiles`、`clearSourceProbeCache` | 黑名单目录/二进制后缀/单文件 256KB/总数 2000；「有源码」缓存 10 分钟，「无源码」缓存 60s（可由 `DSH_CODEWIKI_SOURCE_PROBE_EMPTY_TTL_MS` 调整）；未知时 `cachedOnly` 保守放行 |
| 死目标判定 | `isDeadCompileTarget` / `isDeadCompileTargetAsync` | worktree 或目录存在但无源码；目录已不存在不算 dead（保留历史记录），异步版用于 repos 总览 |
| 总览首选任务 | `pickOverviewJob` | 活动任务优先，其次按时间戳取最新 |
| 路径身份键 | `normPathKey` | 去尾分隔符 + 归一化；仅 win32 折叠大小写，避免 Linux/macOS 上 `Foo`/`foo` 被误认为同仓 |

环境变量一览：

| 变量 | 作用 |
| --- | --- |
| `DSH_CODEWIKI_PYTHON` | 原生引擎解释器（配置 `nativeEnginePython` 之后的第二优先级） |
| `DSH_CODEWIKI_JOBS_FILE` | 隔离任务现场文件；`reposFileFor` 据此推导仓库清单 |
| `DSH_CODEWIKI_REPOS_FILE` | 显式指定已知仓库清单路径 |
| `DSH_CODEWIKI_NATIVE_RECORD_DIR` | 更新记录仓库外目录 |
| `DSH_CODEWIKI_NATIVE_RAW_TREE_DIR` | 引擎原始 docs 树留档根 |
| `DSH_CODEWIKI_TICK_MS` | 任务机 tick 间隔（默认 10000，最小 250） |
| `DSH_CODEWIKI_ORPHAN_TAKEOVER_MS` | 孤儿任务接管阈值（默认 5 分钟，最小 60s） |
| `DSH_CODEWIKI_SOURCE_PROBE_EMPTY_TTL_MS` | 「无源码」探测缓存 TTL（默认 60s） |
| `DSH_CODEWIKI_AUTO_SCAN_MS` | 自动调度心跳（默认 60000，最小 100） |

## 14. 运维与排障要点

- **编译模型留空**：提交时显式报「编译模型提供商为空 / 编译模型为空」，不会静默降级子代理；模型、provider 与思考档位必须与宿主模型目录一致（`effortError` 在提交入口拦下错误档位）。
- **环境不闭合**：`nativeEngine=true` 是唯一编译通道；缺少 Python 3.10+ venv 与闭合依赖时以 `engine-deps` 明确失败，不会中途换用其它实现冒充成功，环境脚本见 `tools/fsoft-engine/setup-env.sh`。
- **`engine-model` 失败排查**：确认调用方从 `c.batchModel` 显式传入模型名；`llm-bridge` 返回对象不含 `model`，误用 `bridge.model` 会导致 `CODEWIKI_MAIN_MODEL` 为空。
- **配置漂移**：升级后若日志出现「插件已不认识的键」，按 `retiredConfigKeys` 指出的键名在设置页改用新字段，并从 profile 的 `cordis.patch.yml` 删除死键。
- **日志黑匣子**：`job.nativeLogs` 仅内存 40 条，完整事件通过 `GET /api/codewiki/logs?jobId=...` 读取；日志落盘失败会置 `logError` 与 note，而非静默。
- **取消后产物丢失风险**：落地事务不接取消 signal；取消只终止引擎阶段，已落盘/已提交结果按事实收割，防止取消吞掉整轮成果。