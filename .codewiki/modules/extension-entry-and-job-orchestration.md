---
title: 扩展入口与任务编排
type: module
source_files:
  - index.js
tags: []
generated_by: fsoft-native
fsoft_page: Extension_Host_Interface_and_Job_Control/extension_entry_and_job_control/Extension_Entry_and_Job_Orchestration.md
---
# 扩展入口与任务编排

本页描述 `dsh-codewiki` 插件的宿主入口与任务编排核心 `index.js`。它是 `package.json` 声明的 `main` 入口，以 Cordis 服务 id `codewiki` 挂载到 DeepSeek Harness（DSH）宿主，承担「配置解析 → 工具注册 → 判态与任务提交 → 10 秒心跳推进原生引擎 → 产物自动提交 → 本机面板 HTTP 接口 → 自动更新调度与系统提示注入」的完整编排职责。

模块边界与分工：

- 更新守卫、变更集采集、编译产物判定、Git 路径解码与更新记录详见 [更新守卫与变更检测](update-guard-and-change-detection.md)。
- 任务现场持久化、跨实例合并与引擎 NDJSON 日志详见 [任务持久化与日志](job-persistence-and-logging.md)。
- 侧边栏面板渲染与前端轮询详见 [CodeWiki 面板](ui-codewiki-panel.md) 与 [宿主接口与任务控制总览](extension-host-interface-and-job-control.md)。
- 原生 FSoft Python 引擎的裁决链、质量门、落地器与搜索分析底座详见 [文档生成与质量流水线](documentation-generation-and-quality-pipeline.md) 及 [引擎调用与原生运行器](engine-invocation-and-native-runner.md)、[工作区源码分析与搜索基础](workspace-source-analysis-and-search-foundation.md)。
- 依赖环境构建与打包配置详见 [构建、部署与校验工具链](build-deployment-and-validation-toolchain.md) 中的 [构建与部署配置](build-deployment-configuration.md) 及 [FSoft 引擎工具链与环境脚本](fsoft-engine-tooling-probes-and-environment.md)。

## 1. 架构总览

```mermaid
flowchart TB
  subgraph HOST["DSH 宿主（Cordis）"]
    LLM["llm 服务<br/>provider/model 凭证解析"]
    TOOLS["tools 注册表"]
    WEB["webServer 路由"]
    WS["workspaceRegistry<br/>工作区清单"]
    UQ["userQuestions / configEditor<br/>确认卡片与配置持久化"]
    AGENTS["agents / workingDirectory / systemPrompt"]
  end

  subgraph ENTRY["index.js 扩展入口（本模块）"]
    APPLY["apply(ctx, config)"]
    CFG["Config / retireConfigKeys / liveConfig<br/>updateOptionsOf"]
    DEFS["工具层<br/>cw / codewiki_generate / codewiki_update / codewiki_progress"]
    SVC["createJobService<br/>10s tick 任务机"]
    NATIVE["原生通道适配<br/>nativeChannelFor / startNativeRun / tickNative"]
    HTTP["installWebServer<br/>6 个本机回环端点"]
    SCAN["autoScan<br/>自动更新调度"]
    REMIND["installUpdateReminder / installSearchTools<br/>系统提示与搜索装配"]
  end

  subgraph ENGINE["上游原生引擎（仓库外临时目录）"]
    RUN["runNativeJob<br/>lib/engine/native-run.js"]
    ENTRYPY["lib/engine/python/entry.py"]
    APPLAN["质量门 + 落地器 + autoCommit"]
  end

  subgraph STORE["仓库外持久化"]
    JOBS["JOBS_FILE<br/>dsh-codewiki-jobs.json"]
    REPOS["REPOS_FILE<br/>dsh-codewiki-repos.json"]
    LOGS["NDJSON 引擎日志"]
    RECORDS["native-records / native-raw"]
  end

  APPLY --> CFG
  APPLY --> DEFS
  APPLY --> SVC
  APPLY --> HTTP
  APPLY --> SCAN
  APPLY --> REMIND
  DEFS --> SVC
  SCAN --> DEFS
  SVC --> NATIVE
  NATIVE --> RUN
  RUN --> ENTRYPY
  RUN --> APPLAN
  SVC <--> JOBS
  SVC --> LOGS
  SVC --> RECORDS
  HTTP --> SVC
  HTTP --> REPOS
  LLM --> NATIVE
  LLM --> DEFS
  TOOLS --> DEFS
  WEB --> HTTP
  WS --> HTTP
  WS --> SCAN
  UQ --> DEFS
  AGENTS --> REMIND
```

### 核心符号速查

| 符号 | 角色 |
| --- | --- |
| `apply(ctx, config)` | Cordis 插件入口：启动服务、注册 4 个工具、安装 HTTP/搜索/提醒与自动扫描 |
| `liveConfig(config)` / `retiredConfigKeys(raw)` | 将 schemastery 契约（或旧版兼容对象）归一化为内部运行参数；启动时告警废弃配置键 |
| `nativeChannelFor(cfg, {kind, scope})` | 判定原生引擎是否接管本次编译，并解析解释器、入口与超时 |
| `nativeEnginePlan(channel, {...})` | 构造引擎子进程环境（`CODEWIKI_*` 占位 key + UTF-8 + 关闭 keyring） |
| `createJobService(config)` | 任务机工厂，返回 `submit / cancel / list / listActiveCwds / listRaw / findSummary / findActive / start / stop / tick` |
| `submit` / `cancel` / `list` | 提交任务（含全部前置闸门与幂等）、取消任务、生成面板/工具共享的任务摘要 |
| `jobSummary(job, {panel})` | 裁剪并汇总任务视图，面板与 `codewiki_progress` 共用 |
| `progressView(job)` | 在 `jobSummary` 基础上按 `taskList` 计算完成百分比 |
| `reposFileFor(jobsFile, explicit)` | 由 `JOBS_FILE` 推导已知仓库清单路径，保证测试隔离 |
| `readJsonFile(p)` | 容错 JSON 文件读取（失败返回 `null`），用于状态/元数据读取 |
| `parseStatus(stdout)` | 解析 `cw status` 三态输出并过滤 `.codewiki/` 产物变更 |
| `rateLimitRetryWaitMs` / `decideRateLimitRelay` | 429 限流接力等待时长与动作裁决（纯函数） |
| `autoCommitWiki(cwd, {jobId})` | 在主题分支上提交 wiki 产物再合并回原分支 |
| `commitHintText(cwd, jobs)` | 生成「产物待提交」一次性提醒文本（60s 缓存） |
| `installWebServer` / `installSearchTools` / `installUpdateReminder` | 面板后端、搜索工具与系统提示装配 |
| `createDialogHelpers(ctx, schedState)` | 提问卡片与排除清单写入助手 |
| `workspaceOf(exec)` | 从会话 `workingDirectory` 或 `session.header.cwd` 解析工作区 |
| `worker` / `onAbort` | `mapLimit` 的有界并发协程；`runCw` 中绑定到 `AbortSignal` 的子进程终止回调 |
| `stop()` | 置 `stopped=true` 并清除定时器，使飞行中的 tick/flush 立即失效 |

## 2. 宿主接入与插件生命周期

`package.json` 指定 `"main": "index.js"`、`"type": "module"`，`dsh.bundle.patch` 指向 `cordis.patch.yml`，安装后以 `codewiki` 为服务 id 注入 profile。`cordis.patch.yml` 强调「默认值不在 patch 中重复声明」，用户覆盖条目仅写需要修改的键；未写的键回落到 `index.js` 的 `Config` schema。插件版本为 `0.22.1`，要求 Node >= 24.9.0、DSH >= 0.2.0-rc.0 < 0.5.0-0。

```mermaid
sequenceDiagram
  participant C as Cordis 宿主
  participant I as index.js apply
  participant J as createJobService
  participant T as tools 注册表
  participant W as webServer
  participant A as autoScan / search / reminder

  C->>I: apply(ctx, config)
  I->>I: warnRetiredConfigKeys(ctx, config)
  I->>C: inject(["llm"]) 取 llmRef
  I->>C: inject(["workspaceRegistry"]) 取 schedWorkspaceRegistry
  I->>I: createDialogHelpers(ctx, schedState)
  I->>J: createJobService(config) 并 start()
  I->>C: ctx.effect(() => () => service.stop())
  I->>I: 构造 generateDef / updateDef
  I->>C: inject(["tools"]) 注册 cw / generate / update / progress
  I->>W: installWebServer(ctx, service, {config, schedState, compile})
  I->>A: installSearchTools + installUpdateReminder
  I->>A: 启动 60s autoScan 定时器
  C->>I: 卸载 fiber
  I->>J: effect disposer → service.stop()
  I->>A: clearInterval(scanTimer) / 释放搜索资源
```

`apply` 的关键约束：

- Cordis 严格注入语义：未声明 inject 的服务直接 `ctx.get(name)` 会抛 `cannot get property ... without inject`，因此 `llm`、`tools`、`webServer`、`agents`、`userQuestions`、`configEditor`、`workspaceRegistry` 均通过 `ctx.inject` 回调获取，回调参数为注入切片（优先 `rc.service`，兼容旧 mock 直传实例）。
- 单个工具 schema 校验失败只丢弃该工具并打印错误，避免 Cordis 将整个 `apply` 回滚。
- `ctx.effect` 必须返回 disposer 本身，`() => () => service.stop()` 的写法保证不会在启动时立即停服。
- 面板的 `compile` 入口传入 `confirmed: true`：用户按下按钮即视为完成首次编译确认。

## 3. 配置与模型通道

`Config` 使用 `@deepseek-ai/schemastery` 定义，字段均为 `.volatile()`（热生效）。`retiredConfigKeys(raw)` 对比原始配置键集与 `Config.dict`，启动时对已删除/改名的旧键发出告警，避免用户调整静默失效。`liveConfig(config)` 用 `val()` 兼容 schemastery 对象与普通对象，并把非法数值回退到安全默认。

关键配置与约束：

| 配置项 | 默认 / 约束 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关闭后 4 个工具立即报错 |
| `binaryPath` | `''` | 留空时 `resolveBinary` 优先 PATH 中的 `cw`，再回落 `bin/cw(.exe)` |
| `batchProvider` / `batchModel` | 均 `''`（无默认） | 编译模型无默认；留空时在 `submit` 唯一模型校验处显式失败，避免猜错模型导致上游 200 + 空内容静默空跑 |
| `batchReasoningEffort` / `effortByStage` | `''` / `{}` | 档位由模型目录 `/api/codewiki/model-efforts` 实时读取；`effortError` 在提交前拦下非法档位 |
| `fallbackProvider` / `fallbackModel` | 可选成对 | 主模型限流、渠道拒绝或持续故障时切换，本轮内持续使用 |
| `requestLimit` | `300`，1–1000 | 单模块写作请求上限，减少大模块撞 100 后陷入 partial 循环 |
| `emptyStreakLimit` | `3`，0–20 | 连续空产出熔断阈值（0 关闭） |
| `serialProjects` / `parallelProjects` | `true` / `2` | 串行时 `parallelLimit=1`；关闭串行后并行上限 1–4 |
| `articleLanguage` | `中文` | 文章语言，随任务下发原生引擎 |
| `autoCommit` | `true` | 插件在主题分支提交产物再合并回原分支 |
| `autoUpdate` / `autoUpdateMin` | `false` / `30`（最小 5） | 自动更新扫描开关与间隔（分钟） |
| `workspaceOnly` | `true` | 面板与自动调度只处理已注册 dsh 工作区 |
| `nativeEngine` | `true` | 唯一编译通道开关，关闭后提交直接失败而非回退旧实现 |
| `nativeEnginePython` / `nativeEngineEntry` / `nativeEngineTimeoutMs` | `''` / `''` / `0`（默认 180 分钟） | 解释器按「配置 > `DSH_CODEWIKI_PYTHON` > PATH `python`」解析，不做启发式猜测 |
| `searchEnabled` / `semanticEnabled` / `searchIndexWaitMs` | `true` / `false` / `5000` | 运行时检索工具；语义索引预留关闭 |
| `techdocs` | `false` | 额外导出 Backstage TechDocs 站点到仓库外临时目录 |
| `updateRung` / `updateTauNb` / `updateTauGrow` / `updateTauFull` / `updateTauTree` | 留空=上游默认 | `updateOptionsOf` 在提交时校验档位 `0 / 1 / 2 / 3 / 3b` 与 0–1 阈值 |

`llmChat` 是语义校对单轮调用通道：经 `llm.stream` 以宿主 provider/model 请求，`BlockAssembler` 汇总流式 chunk，遇到 `UNSUPPORTED_REASONING_EFFORT` 时剥掉 effort 重试一次。真实凭证只由宿主解析，引擎侧仅使用桥随机生成的占位 key（见 `nativeEnginePlan`）。

## 4. 工具层：判态、确认与提交

四个工具在 `apply` 中注册，共享 `liveConfig` 与 `createJobService` 实例：

```mermaid
flowchart TD
  A["codewiki_generate / codewiki_update / 面板 compile / autoScan"] --> B{"enabled 与 svc 可用"}
  B -->|否| ERR["显式报错"]
  B -->|是| C{"excludePaths 命中"}
  C -->|是| D{"unexclude=true 或面板 confirmed"}
  D -->|卡片确认取消排除| E["editExcludePaths 移除覆盖项"]
  D -->|保持排除| OUT1["返回 state=excluded 中性结果"]
  C -->|否| F{"detectLinkedWorktree"}
  F -->|是| OUT2["拒绝编译 worktree"]
  F -->|否| G{"hasCompilableSources 清缓存后判定"}
  G -->|否| OUT3["拒绝编译空壳目录"]
  G -->|是| H["runCw status → parseStatus 三态"]
  H --> I{"findActive(cwd) 幂等"}
  I -->|已有活动任务| OUT4["返回现有 jobId/stage"]
  I -->|无| J{"missing / uncompiled 且未确认"}
  J -->|是| Q["firstCompileQuestion 用户卡片<br/>确认 / 不编译并排除"]
  Q -->|不编译| OUT5["写入 excludePaths 并结束"]
  J -->|否| K{"nativeChannelFor 且增量"}
  K -->|是| L["idleNativeReason 判空转<br/>提交 kind=stale 由引擎决议"]
  K -->|否| M["clean 直接报告 / stale 文件级归属 / full 全量"]
  L --> SUB["svc.submit"]
  M --> SUB
  E --> A
  SUB --> OUT6["立即返回 jobId/stage，调用结束"]
```

### 4.1 `cw` 薄封装

`cwToolDefinition` 暴露 `CW_SUBCOMMANDS = ['init', 'status', 'index', 'meta', 'path', 'projects', 'setup', 'uninstall']`，`runCw` 以 `spawn` 执行并支持 120s 超时与 `AbortSignal` 终止（`onAbort` 监听一次后移除）。`normalizeCwd` 仅在 Windows 将 MSYS 盘符 `/e/...` 归一化为 `E:/...`。`parseStatus` 识别 `missing / uncompiled / clean / stale` 四态，并把 `.codewiki/` 产物变更从源码变更中摘除（编译基线落在产物提交前，`git diff baseline..HEAD` 必然包含 `.codewiki/`），避免刚编译完面板仍显示「有变更」。

### 4.2 首次编译与排除确认

- `firstCompileQuestion(cwd)`：仓库尚无 wiki 时通过宿主 `userQuestions` 弹卡片，选项为「确认」与「不编译（加入排除项）」；`scope=full` 也不能绕过卡片。
- `unexcludeQuestion(cwd, hits)`：仅当用户明确要求取消排除（`unexclude=true`）时弹卡片，选项为「取消排除并编译 / 仅取消排除 / 保持排除」；`matchingExcludeItems` 会提示父目录排除项的影响面。
- `createDialogHelpers` 中的 `editExcludePaths` 经宿主 `configEditor` 持久化 `excludePaths`，与面板/设置页共用唯一写路径；`onExcludeChanged` 递增 `schedState.excludeVersion` 使仓库总览缓存签名失效。

### 4.3 `codewiki_generate` / `codewiki_update` / `codewiki_progress`

- `generateToolDefinition` 的职责止于「判态 + 提交」：先过排除/排序/空壳闸门，再 `cw status`、`wikiPathFor`、幂等检查、首次确认卡片、`idleNativeReason` 空转判定，最后 `svc.submit`，立即返回 `{cwd, scope, wikiPath, state, jobId, stage, submitted, notes}`；明确要求模型不要等待或轮询。
- `updateToolDefinition` 是固定 `scope=auto` 的快捷入口，委托 `generateDef.execute` 并追加「后台进行、勿等待」提示，错误消息中替换工具名。
- `progressToolDefinition` 只读：按 `jobId` 或 `cwd` 过滤 `svc.list()`，经 `progressView` 补充完成百分比；输出含 `stage`、`outcome`、`blockers`、`canAdvanceBaseline`、引擎九段进度、吞吐 `tps`、`autoCommit` 与日志路径。

## 5. 任务机：提交、推进、终态与多实例协同

`createJobService` 以 `JOBS_FILE` 为现场，构造 `jobsStore = createJobsStore({ file: JOBS_FILE, maxKept: 30, instanceTag: instanceId })`；启动即剔除系统临时目录中的终态任务与无效编译目标（worktree、空壳目录），并同步清理 `REPOS_FILE` 中的登记。`TICK_MS` 默认 10000ms（最小 250ms，可由 `DSH_CODEWIKI_TICK_MS` 覆盖）。

### 5.1 任务状态机

```mermaid
stateDiagram-v2
  [*] --> submitting: submit 占位先行
  submitting --> queued: 项目闸门满<br/>pendingStage=pendingTasks
  submitting --> articles: 闸门空闲
  queued --> articles: tick 唤醒<br/>按提交顺序
  queued --> cancelled: cancel 立即终态
  articles --> prepare: 原生引擎 env/graph/cluster
  prepare --> articles: 引擎 articles
  articles --> validate: proofread/validate
  validate --> index: index/baseline
  index --> commit: commit 落地器提交
  commit --> done: gate/apply 完整成功<br/>推进基线
  commit --> partial: 部分完成<br/>不推进基线
  articles --> failed: 模型/引擎/配置失败
  articles --> cancelled: cancelRequested
  done --> [*]
  partial --> [*]
  failed --> [*]
  cancelled --> [*]
```

终态语义（由 `finishJob` / `fail` / cancel 分支统一写入）：

- `done`：计划内必需文章全部写好、变更全部有归属、质量门全过，`deliveryComplete=true`。
- `partial`：有成果入库但完整性不成立，`canAdvanceBaseline=false`，未消化变化留待下次编译。
- `failed`：无可交付成果，`error` 与 `blockers` 记录引擎/裁决真实原因。
- `cancelled`：基线恒不推进；若原生结果已落地或执行器已进入落地阶段，按真实结果收割，绝不把「已落盘、已提交」的事实改写成「产物未落地」。

`autoCommitState(job)` 将产物入库状态归一为 `committed / no-changes / pending`，是 `commitHintText` 与 `codewiki_progress` 的唯一判据。

### 5.2 `submit` 的前置闸门与幂等

`submit` 顺序执行：排除清单检查 → `detectLinkedWorktree` → `clearSourceProbeCache` + `hasCompilableSources` → `rememberRepo` → `mergeFromDisk` + `findActiveJob(jobs, cwd)`（配合 `reassignSession` 更新会话归属）→ 写 `submitting` 占位 → 唯一模型通道校验（provider/model 非空、`llmRef.stream` 已注入、`resolveModelEfforts` + `effortError`、备选模型成对且不同于主模型、`updateOptionsOf`）→ 项目闸门决定 `articles` 或 `queued` → `persist()` + `flush()` + `void tick()`。

失败时调用 `fail(job, err)` 并抛出，使工具直接向模型报错；所有入口（工具、面板、自动调度、429 接力）都经此函数，保证闸门一致。

### 5.3 `tick` 节拍与多实例一致性

```mermaid
flowchart TD
  T0["tick(): acquireTickLock"] --> T1{"拿到锁且未 ticking"}
  T1 -->|否| END["本轮让路"]
  T1 -->|是| T2["kickDeferredRelays + mergeFromDisk + syncCancelFlags"]
  T2 --> T3["heartbeat 心跳 + occupancyHeld 判定"]
  T3 --> T4["项目闸门 activeIds<br/>上限 serial=1 / parallelLimit"]
  T4 --> T5["遍历非终态任务"]
  T5 --> T6{"owner 非本实例"}
  T6 -->|planForeignJob: LEAVE| SKIP["跳过"]
  T6 -->|VOID| FAIL["作废排队任务"]
  T6 -->|TAKEOVER| ADOPT["adoptOrphan 接管"]
  T6 -->|否| T7
  ADOPT --> T7{"cancelRequested"}
  FAIL --> T7
  SKIP --> T7
  T7 -->|是| CAN["abort 进程树<br/>结果就绪则按真实结果收割<br/>否则 cancelled"]
  T7 -->|queued 且轮到| START["落地 pendingTasks<br/>setStage articles"]
  T7 -->|非本轮推进| SKIP
  START --> T8["nativeChannelFor → tickNative"]
  T8 --> T9["flush 落盘 / releaseTickLock"]
  CAN --> T9
```

一致性机制：

- `acquireTickLock` / `releaseTickLock` 防止同一时刻双实例推进；`dirty` 与 `dirtyIds` 保证只有状态被本实例改过的任务以内存对象为准，空闲旧实例不会用过期快照覆盖磁盘。
- `mergeFromDisk` 用 `mergeJobLists({mine, disk, dirtyIds})` 吸收外部新增/更新，并回收已被拥有者删除的幽灵任务；损坏现场 fail-closed，拒绝把损坏文件当成空任务重复编译。
- 跨实例取消通过 `syncCancelFlags` 在每轮开头拾取，且取消标记不可逆。
- 停更超过 `ORPHAN_TAKEOVER_MS`（默认 5 分钟）的孤儿任务由 `planForeignJob` / `adoptOrphan` 接管；排队任务停更则作废，避免永久占住项目闸门。

### 5.4 429 限流接力

桥遇 429 立即判本轮失败不等待冷却。`afterRateLimitOutcome` 结合 `decideRateLimitRelay` 与 `rateLimitRetryWaitMs`（优先桥透出的 `retryAfterMs`，其次解析「最早可于 <ISO> 再试」，默认 60s、上限 30 分钟）决定 `none / relay / wait`：渠道级拒绝（如 `access_rejected`）停止接力以免连续撞墙；连续 `RATE_LIMIT_ALL_NODES_STREAK = 3` 个任务限流后改为等待冷却，由 `kickDeferredRelays` 在到期 tick 自动重提同仓库任务，并记 `relayOf / relayCount`。

## 6. 原生引擎通道编排

`nativeChannelFor` 在 `nativeEngine=true` 且 `scope ∈ {full, stale, auto}` 时返回 `{python, entry, timeoutMs, scope}`，其余情况返回 `null` 并令提交显式失败——绝不中途换用其它实现冒充成功。full 与 stale/auto 均由原生引擎接管，具体走 generate 还是 update 由 `runNativeJob` 依变更集与受管状态裁决（详见 [引擎调用与原生运行器](engine-invocation-and-native-runner.md)）。

```mermaid
flowchart LR
  TICK["tickNative"] --> START["startNativeRun<br/>AbortController + 仓库外 docsDir/techdocsDir"]
  START --> PLAN["nativeEnginePlan<br/>CODEWIKI_BASE_URL / API_KEY 占位<br/>MAIN_MODEL / CLUSTER_MODEL / NO_KEYRING"]
  PLAN --> RUN["runNativeJob<br/>env→graph→cluster→articles→proofread→validate→index→baseline→commit"]
  RUN --> PROG["onProgress / onLog"]
  PROG --> MAP["NATIVE_STAGE_TO_PANEL<br/>nativeStageTimings / nativeLogs<br/>recordNativeLog → NDJSON"]
  RUN --> RES["nativeResults.set(job.id, res)"]
  RES --> HARVEST["tickNative 收割<br/>usage / gate.articles / autoCommit / baselineAdvanced"]
  HARVEST --> REC["saveRecord(outDir: nativeRecordDir)<br/>nativeResultBrief + finishJob"]
  HARVEST --> RELAY["afterRateLimitOutcome"]
```

关键实现细节：

- 引擎原始产物与 TechDocs 站点一律写入仓库外临时目录 `dsh-codewiki-native-<jobId>`、`dsh-codewiki-techdocs-<jobId>`：放在 `.codewiki/temp/native-docs` 会让落地器误判「`.codewiki/` 存在但缺 `_meta.yaml`」而整体失败，且会污染 git 状态。
- `NATIVE_STAGE_TO_PANEL` 将引擎九段映射为面板步骤条：`env/graph/cluster → prepare`、`articles → articles`、`proofread/validate → validate`、`index/baseline → index`、`commit → commit`；完整阶段另存 `job.nativeStage` 与 `job.nativeStageTimings`。
- `recordNativeLog` 同时维护内存最近 40 条（`nativeLogBrief` 裁剪字段）与仓库外 NDJSON（`appendLog`，详见 [任务持久化与日志](job-persistence-and-logging.md)）；桥请求 usage 用于 `tpsSamples` 采样（最近 200 条）。落盘失败时写入 `job.logError`，不静默。
- `applyDeps.runCw` 复用主实现，`commit` 复用 `autoCommitWiki`；**故意不向落地器传递 `ac.signal`**，因为落地事务（写盘→index→基线→提交）不可中断，否则取消会触发回滚并吞掉整轮成果。
- `nativeResultBrief` 仅保留 `outcome / stage / gate.outcome / apply.outcome`，避免 2s 轮询把 `gate.articles` 等大对象反复推送给面板。
- `idleNativeReason` 在提交前乐观判定「工作区与已提交范围均无源码变化、受管状态齐备且已覆盖 cw 基线」，用于阻断 AutoScan 每小时对同一仓库的空转提交；任何判不准都返回 `null`（照常提交）。
- `planNativeReplay` 在原生执行器意外中断时决定重放与断点续跑 Resume，`cleanupNativeTempDirs` 在终态或重放边界清理临时目录。
- 原生引擎依赖需本机 Python 3.10+ 与闭合依赖环境，通过 `tools/fsoft-engine/setup-env.sh` 以冻结快照 `--no-deps` 安装并 `pip check` + import 冒烟验收，详见 [FSoft 引擎工具链与环境脚本](fsoft-engine-tooling-probes-and-environment.md)。

## 7. 本机面板 HTTP 接口

`installWebServer(ctx, service, {config, schedState, compile})` 经 `ctx.inject(['webServer'])` 注册 6 个 `kind: 'exact'`、`auth: 'anonymous'` 的路由；`guard` 强制仅回环地址（`127.0.0.1`、`::1`、`::ffff:127.0.0.1`）可访问，非回环写返回 403。显式 `anonymous` 是必需的，否则 0.3.0 起省略 auth 会按需要认证处理，导致面板 fetch 全部 401。

| 端点 | 方法 | 内容 |
| --- | --- | --- |
| `/api/codewiki/jobs` | GET | `service.list({panel: true})` + `workspaceOnly` 过滤（终态才过滤）+ `isDeadCompileTarget(cachedOnly)` + `queueAhead` 排队可见性 |
| `/api/codewiki/repos` | GET | 仓库总览：并发 8 跑 `cw status`、`pickOverviewJob` 选展示任务、`countWikiArticles` 数正式文章、SWR 缓存 30s 与单飞刷新、实时合并 `schedState` 调度统计 |
| `/api/codewiki/logs` | GET | `?jobId=&limit=` 读取 NDJSON 日志尾部与 `logStats` |
| `/api/codewiki/models` | GET | `listModelCatalog(llm)`：宿主 `listProviders` + `listModels`，缓存 30s |
| `/api/codewiki/model-efforts` | GET | `?provider=&model=` 经 `resolveModelEfforts` 取 `reasoning.efforts`，缓存 60s |
| `/api/codewiki/control` | POST | `cancel`（由 `service.cancel` 执行）、`refresh`（清 repos 缓存）、`compile`、`confirm`（摘掉 `pendingConfirm` 并带 `confirmed:true` 提交） |

HTTP 热路径严禁 `spawnSync git` 或同步扫全目录：`isWorktreeCwd` / `hasCompilableSources` 的 `cachedOnly` 模式在未命中缓存时保守放行，缓存由后台扫描与总览预热（启动后 800ms）填充。`/api/codewiki/repos` 的缓存签名由工作区清单、已知仓库清单、活动任务 cwd 与 `excludeVersion` 组成。

```mermaid
sequenceDiagram
  participant P as CodeWiki 面板 client.js
  participant H as installWebServer
  participant S as JobService
  participant F as 文件系统 / cw

  P->>H: GET /api/codewiki/jobs（2s 轮询）
  H->>S: list({panel: true})
  S->>F: mergeFromDisk 读取 JOBS_FILE
  H->>H: workspaceOnly / cachedOnly / queueAhead 过滤
  H-->>P: {now, jobs}
  P->>H: GET /api/codewiki/repos
  alt 缓存新鲜且未超 30s
    H-->>P: reposCache + 实时 schedState
  else 有旧缓存
    H-->>P: 立即返回旧快照 stale=true
    H->>F: 后台单飞 refreshRepos（并发 8 跑 cw status）
  else 无缓存
    H->>F: refreshRepos 并行拉取
    H-->>P: 真实数据或 500
  end
  P->>H: POST /api/codewiki/control {action:"cancel", jobId}
  H->>S: cancel(jobId)
  S->>S: abort 引擎进程树 + 标 cancelRequested
  H-->>P: {ok}
```

## 8. 自动提交、系统提示与搜索装配

### 8.1 `autoCommitWiki`

仅提交 `WIKI_PATHS = ['.codewiki', 'CodeWiki.md']` 两个 pathspec 中存在的文件，绝不 `-A`。安全边界：必须是 git 仓库且有 HEAD；无 `MERGE_HEAD` / `CHERRY_PICK_HEAD` 且无进行中的 `rebase-merge` / `rebase-apply`；目标无未解决冲突；未被 `.gitignore` 忽略；已配置 `user.name` / `user.email`。提交时排除 `dsh-leaf-checkpoint` 及其锁文件，使用 `--no-verify` 跳过仓库钩子，提交信息按实际暂存的正式文章数生成 `docs(wiki): 更新 CodeWiki 编译产物（...）`。默认采用「主题分支 `codewiki/wiki-<jobId>` 提交 → `--no-ff` 合并回原分支 → `branch -d` 删除主题分支」；detached HEAD 或建分支失败降级为 `mode:'direct'` 直接提交；合并失败则 `merge --abort` 并保留主题分支，返回 `committed:false`。

### 8.2 系统提示与 `commitHintText`

`installUpdateReminder` 为每个 agent 注入两个 section：

- `codewiki:compiled-wiki-first`（位于 persona 之后）：仅当 `hasCompiledWiki(cwd)` 为真时提示优先使用 `codewiki_search / codewiki_read`。
- `codewiki:update-reminder`（位于 `TOOL_REPORT` 之后）：仅当会话仓库根存在 `CodeWiki.md` 时提示收尾调用 `codewiki_generate(scope=auto)`；若 `commitHintText(cwd)` 非空，追加一次性「产物待提交」提醒。

`commitHintText` 对比最近一次有文章写成功的 `done/partial` 任务完成时间与 `git log -1 --format=%ct -- .codewiki CodeWiki.md`，只在 `autoCommitState(latest) === 'pending'` 且产物未入库时提醒；结果缓存 60s，非 git 仓库或现场损坏一律静默。

### 8.3 搜索工具装配

`installSearchTools` 在 `searchEnabled` 开启时动态导入 `lib/search/tools.js` 与 `lib/search/signals.js`，为每个 agent 注册增强后的 `search` / `read`，监听 `fs/observed` 记录上下文信号，并在 fiber 释放时 `dispose` 全部 runtime 与索引（详见 [工作区搜索索引](workspace-search-index.md)）。`workspaceOf(exec)` 从注入的 `workingDirectory.get(session)` 或 `session.header.cwd` 解析工作区，缺失时抛 `WORKSPACE_UNAVAILABLE`。

## 9. 自动更新调度（`autoScan`）

`apply` 启动 60s 心跳（`DSH_CODEWIKI_AUTO_SCAN_MS` 可覆盖）的 `autoScan`，满足 `autoUpdate=true`、非重入且距上次扫描超过 `autoUpdateMin` 分钟时执行。候选仓库取 `loadKnownRepos()` 与 `service.list()` 的并集，逐个应用下列闸门：

```mermaid
flowchart TD
  S0["autoScan 60s 心跳"] --> S1{"autoUpdate 且到间隔"}
  S1 -->|否| E["结束"]
  S1 -->|是| S2["合并已知仓库 + job 历史 cwd"]
  S2 --> S3["workspaceOnly 过滤 → excludePaths"]
  S3 --> S4["跳过 worktree / 空壳目录"]
  S4 --> S5{"无编译历史 且 cw status missing/uncompiled"}
  S5 -->|是| PC["登记 pendingConfirm 等待用户确认<br/>不替用户建 wiki"]
  S5 -->|否| G["evaluateAutoUpdatePause<br/>顽固 partial 暂停"]
  G -->|paused| E2["记 autoPausedRepos 与一次性日志"]
  G -->|未暂停| SUB["generateDef.execute(scope=auto, auto=true, confirmed=true)"]
  SUB --> STAT["分别统计 lastScanSubmitted / Busy / Noop"]
```

无编译历史且尚无 wiki 的仓库进入内存 `pendingConfirm`，等待用户在面板点「确认编译」或「排除」；重启后重新扫描而确认过的仓库已有任务历史，不会重复登记。`evaluateAutoUpdatePause` 与 `configFingerprintOf` 的细节见 [更新守卫与变更检测](update-guard-and-change-detection.md)。

## 10. 持久化落点与环境变量

| 路径 / 变量 | 用途 |
| --- | --- |
| `JOBS_FILE`（`DSH_CODEWIKI_JOBS_FILE`） | 任务现场 JSON，默认 `%TEMP%/dsh-codewiki-jobs.json`，最多保留 30 条；测试可隔离 |
| `reposFileFor` → `REPOS_FILE`（`DSH_CODEWIKI_REPOS_FILE`） | 已知仓库清单，默认与 jobs 同目录的 `dsh-codewiki-repos.json`；按 `-jobs`→`-repos` 派生以保证测试隔离 |
| `DSH_CODEWIKI_NATIVE_RECORD_DIR` | 原生通道更新记录目录（仓库外），避免提交后产生未跟踪文件 |
| `DSH_CODEWIKI_NATIVE_RAW_TREE_DIR` | 引擎原始产物树留档根（仓库外，事实来源证据） |
| `DSH_CODEWIKI_TICK_MS` / `DSH_CODEWIKI_AUTO_SCAN_MS` | 任务机 tick 与自动扫描心跳 |
| `DSH_CODEWIKI_ORPHAN_TAKEOVER_MS` | 孤儿任务接管阈值（默认 5 分钟，最小 60s） |
| `DSH_CODEWIKI_SOURCE_PROBE_EMPTY_TTL_MS` | 「无源码」探测缓存 TTL（默认 60s；「有源码」固定 10 分钟） |
| `DSH_CODEWIKI_PYTHON` | 原生引擎解释器环境变量（低于 `nativeEnginePython` 配置，高于 PATH `python`） |
| `DSH_CODEWIKI_JOBS_FILE` 等路径 | 所有仓库外临时目录与文件均遵循「不污染工作树、不进 `.codewiki/`」原则 |

## 11. 延伸阅读

- [宿主接口与任务控制总览](extension-host-interface-and-job-control.md)
- [CodeWiki 面板](ui-codewiki-panel.md)
- [更新守卫与变更检测](update-guard-and-change-detection.md)
- [任务持久化与日志](job-persistence-and-logging.md)
- [文档生成与质量流水线](documentation-generation-and-quality-pipeline.md)
- [工作区源码分析与搜索基础](workspace-source-analysis-and-search-foundation.md)
- [构建、部署与校验工具链](build-deployment-and-validation-toolchain.md)
