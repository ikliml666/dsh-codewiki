---
title: index.js 模块
type: module
source_files:
  - index.js
tags: []
generated_by: fsoft-native
fsoft_page: index.js.md
---
# index.js 模块

`index.js` 是 `@ikliml666/dsh-codewiki` 的服务端入口与插件编排层。它把 DSH/Cordis 宿主提供的服务注入、配置、工具、Web 路由、后台任务服务与原生编译引擎串联起来：对外暴露 `apply(ctx, config)` 作为插件生命周期入口，对内维护编译任务队列、取消语义、进度汇总、日志与增量基线推进。

根据 [package.json](../repo/package.json) 的清单，本包 `main` 与 `exports["."]` 都指向 `index.js`，`exports["./client"]` 指向 `client.js`；要求 Node.js `>=24.9.0`、DSH `>=0.2.0-rc.0`，并通过 `dsh.bundle.patch` 指向 [cordis.patch.yml](../repo/cordis.patch.yml)。插件安装与配置覆盖方式详见 [cordis.patch.yml.md](cordis-patch-yml.md)，面板前端详见 [client.js.md](client-js.md)。

## 1. 模块定位

`index.js` 本身不负责写文章，也不负责实现 Python 引擎；它的职责是：

- 启动时解析配置、检测废弃配置键、注入宿主服务。
- 创建并启动后台 `JobService`，以节拍推进任务状态机。
- 注册 `cw`、`codewiki_generate`、`codewiki_update`、`codewiki_progress` 工具。
- 注册只读 Web API 与控制端点，供侧边栏面板读取任务、仓库状态、日志和模型目录。
- 在模型侧安装搜索工具、已编译 Wiki 优先提示与 CodeWiki 维护提醒。
- 将原生引擎返回的 `progress`、`result`、质量门与落地结果整理成统一的 `jobSummary`。
- 处理首次编译确认、排除清单、工作区过滤、worktree 与空壳目录闸门。
- 在多实例并存时维护任务现场一致性、取消标记、孤儿任务接管与幂等提交。

引擎内部八段协议、契约校验、质量门和落地器的实现不在本页展开，分别参见 [root.md](root.md)、[root_2.md](root-2.md)、[root_3.md](root-3.md)、[root_4.md](root-4.md) 与 [root_5.md](root-5.md)。

## 2. 总体架构

```mermaid
flowchart LR
  A["DSH 与 Cordis 宿主"] --> B["index.js apply"]
  B --> C["配置 liveConfig"]
  B --> D["JobService createJobService"]
  B --> E["工具注册"]
  B --> F["Web 路由 installWebServer"]
  B --> G["搜索工具 installSearchTools"]
  B --> H["更新提醒 installUpdateReminder"]
  D --> I["原生引擎通道 runNativeJob"]
  I --> J["FSoft Python entry.py"]
  J --> K["质量门 gateNativeOutput"]
  K --> L["落地器 apply-plan"]
  L --> M[".codewiki 与 CodeWiki.md"]
  E --> N["LLM 宿主服务"]
  D --> O["任务现场文件与日志"]
  F --> P["侧边栏面板 client.js"]
  G --> Q["工作区与会话工具"]
```

### 2.1 依赖图

```mermaid
flowchart TB
  IDX["index.js"] --> PKG["package.json 入口与打包"]
  IDX --> PATCH["cordis.patch.yml 安装与配置覆盖"]
  IDX --> CLIENT["client.js 面板视图"]
  IDX --> STORE["lib/job-store.js 任务现场"]
  IDX --> LOGS["lib/job-logs.js 引擎日志"]
  IDX --> CHANGE["lib/change-set.js 变更采集"]
  IDX --> NATIVE["lib/engine/native-run.js 原生执行"]
  IDX --> SEARCH["lib/search/tools.js 搜索工具"]
  IDX --> CW["cw CLI 状态与索引"]
```

- 宿主服务依赖：`llm`、`workspaceRegistry`、`tools`、`webServer`、`userQuestions`、`configEditor`、`workingDirectory`、`agents`、`systemPrompt` 都通过 `ctx.inject` 获取，缺失时多数功能走静默降级或明确报错。
- 原生环境依赖：默认编译通道是上游 FSoft Python 引擎。环境准备依赖 [tools/fsoft-engine/setup-env.sh](../repo/tools/fsoft-engine/setup-env.sh)，脚本会创建独立 venv、按冻结清单安装依赖、执行 `pip check`、预下载 grammar 并做 import 冒烟。环境不闭合时，本模块以 `engine-deps` 类失败明确暴露，而不是伪装成引擎逻辑故障。
- 配置默认值与安装形态由 [cordis.patch.yml](../repo/cordis.patch.yml) 说明；同 id 覆盖条目会整对象替换配置，未写键回落到 `Config` schema 默认值。

## 3. 生命周期：`apply(ctx, config)`

`apply(ctx, config)` 是插件入口，所有副作用都在这里装配：

1. 调用 `warnRetiredConfigKeys(ctx, config)`，启动时显式警告已废弃但仍写在 profile 里的配置键，避免“设置悄悄失效”。
2. 通过 `ctx.inject(['llm'], ...)` 注入宿主 LLM 服务到模块级 `llmRef`。
3. 通过 `ctx.inject(['workspaceRegistry'], ...)` 注入工作区注册表，供自动调度和面板过滤共用。
4. 构造 `schedState`，保存扫描时间、扫描结果计数、待确认仓库、排除清单版本等内存态。
5. 通过 `createDialogHelpers(ctx, schedState)` 获得 `askUser`、`editExcludePaths`、`onExcludeChanged`，分别负责原生确认卡片、排除清单持久化和缓存失效。
6. 调用 `createJobService(config)` 并 `service.start()`；通过 `ctx.effect` 注册 `service.stop()` 清理器。
7. 构造 `generateDef`、`updateDef`，启动自动更新扫描定时器，并注册四个工具。
8. 调用 `installWebServer(ctx, service, { config, schedState, compile: ... })` 注册面板 API。面板编译入口强制带 `confirmed: true`，因为用户按下按钮本身就是确认。
9. 异步调用 `installSearchTools(ctx, config)`，失败只写宿主日志，不影响主插件。
10. 调用 `installUpdateReminder(ctx, config)`，在工作区已有编译 Wiki 时注入「已编译 Wiki 优先」提示，并在已有 `CodeWiki.md` 的会话工作区注入维护提醒。

```mermaid
sequenceDiagram
  participant H as Cordis宿主
  participant I as index.apply
  participant J as JobService
  participant T as tools
  participant W as webServer
  H->>I: apply(ctx, config)
  I->>I: warnRetiredConfigKeys 与 liveConfig 准备
  I->>H: inject llm, workspaceRegistry, tools, agents
  I->>J: createJobService, start, effect stop
  I->>T: register cw, generate, update, progress
  I->>W: register /api/codewiki 端点
  I->>H: installSearchTools, installUpdateReminder
```

### 3.1 工具注册隔离

工具注册被逐项包裹在 `try/catch` 中。宿主 `tools.register(definition)` 可能因为 JSON Schema 不受支持而抛错；此时只丢弃当前工具并记录 `console.error`，不让 `apply` 回调失败。否则 Cordis 会把 fiber 标成 `FAILED`，并回滚已经注册的全部工具。

### 3.2 自动更新调度

`apply` 内部启动 `autoScan` 定时器，默认 60 秒，可由 `DSH_CODEWIKI_AUTO_SCAN_MS` 覆盖。只有 `autoUpdate` 开启时才扫描。

扫描流程：

- 合并 `loadKnownRepos()` 与任务历史中的 `cwd`。
- 按 `workspaceOnly` 过滤，只处理已添加到 DSH 的工作区及子目录。
- 跳过排除清单、worktree 目录和无可编译源码的空壳目录。
- 对“没有任务历史且 `cw status` 为 `missing` 或 `uncompiled`”的仓库，只登记到 `schedState.pendingConfirm`，不自动替用户决定首次编译。
- 其余仓库以 `scope=auto`、`auto=true`、`confirmed=true` 提交，结果是 `submitted`、`busy`、`noop` 三类计数分别累加。

### 3.3 系统提示注入：已编译 Wiki 优先

`installUpdateReminder(ctx, config)` 通过 `ctx.inject(['systemPrompt'])` 拿到宿主的 `systemPrompt` 服务，并为每个 agent（存量代理经 `ctx.inject(['agents'])` 取得，新会话经 `agent/created` 事件）注入两条 `sp.section(...)`：

- `codewiki:compiled-wiki-first`：本次新增。排在 persona 之后、其它指导之前，`order` 取 `sp.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX') + 1`（该值不可用时按 `0 + 1`）。其 `text()` 在 `updateReminder` 或 `searchEnabled` 任一为 `false` 时返回空；否则从 `agent.session.header.cwd` 取工作区，用 `hasCompiledWiki(cwd)` 判断 `.codewiki/` 下是否已有文章，只有存在时才注入提示。提示内容要求模型检索或理解代码时先使用 `codewiki_search` / `codewiki_read`：在已编译 Wiki 的仓库里，`codewiki_search` 默认同时检索代码与 Wiki，并在融合结果中把 Wiki 命中排在前面（显式 `corpus` 为 `code` 时只搜源码），仅当需要精确原码或该工具覆盖不到时才回退原生 `grep` / `read`。
- `codewiki:update-reminder`：沿用原有维护提醒，`order` 为 `sp.getSectionOrder('TOOL_REPORT') + 1`（缺省 `2900 + 1`），仅在 `updateReminder` 非 `false` 且会话仓库根目录存在 `CodeWiki.md` 时注入。

两条 section 都通过 `hasCompiledWiki` / `CodeWiki.md` 的存在性判定按需出现，在无编译 Wiki、无搜索能力或用户关闭提醒时静默不注入，不改变工具的注册与执行逻辑。

## 4. 核心组件速查

| 组件 | 类型 | 作用 |
| --- | --- | --- |
| `apply(ctx, config)` | 插件入口 | 装配配置、服务、任务队列、工具、Web 路由、搜索工具与提醒 |
| `cancel(jobId)` | 任务服务方法 | 合并磁盘现场后设置 `cancelRequested`，写入 note 并落盘；终态任务返回 `false` |
| `jobSummary(job, { panel = false } = {})` | 汇总函数 | 把内部 job 转换成面板与工具共用的只读摘要，包含原生通道字段与裁剪后的结果；`panel=true` 时对终态任务省略 `taskList` 并把 `blockers` 截到 3 条 |
| `list(opts)` | 任务服务方法 | 先从磁盘合并现场，再对每个 job 调用 `jobSummary(j, opts)` |
| `listActiveCwds()` | 任务服务方法 | 合并磁盘现场后返回所有非终态任务的 `cwd` 列表，供仓库总览缓存签名使用 |
| `findSummary(id)` | 任务服务方法 | 合并磁盘现场后按 id 查找单个任务并返回 `jobSummary`，找不到返回 `null` |
| `onAbort` | `runCw` 内的回调 | 收到 `AbortSignal` 时对 `cw` 子进程发送 `SIGKILL` |
| `progressView(job)` | 进度视图 | 基于 `job.taskList` 中 `state=done` 的比例计算 `progress` |
| `readJsonFile(p)` | 文件助手 | 同步读取并解析 JSON，读取或解析失败返回 `null` |
| `reposFileFor(jobsFile, explicit = null)` | 路径助手 | 从 jobs 文件路径推导 repos 文件路径，显式传入时直接返回显式值 |
| `stop()` | 任务服务方法 | 停止 tick 定时器并禁用后续 flush，避免插件重载时的旧现场回写 |
| `workspaceOf(exec)` | 工作区解析 | 从 `exec.agent.session` 或 `workingDirectory` 解析当前工作区，缺失时抛出 `WORKSPACE_UNAVAILABLE` |
| `worker` | `mapLimit` 内的并发通道 | 用共享游标 `next` 取下一个下标并 `await fn(list[i], i)`，与其它通道并发消费任务列表 |

## 5. 任务服务与状态机

`createJobService(config)` 是 `index.js` 的核心。它返回 `{ submit, cancel, list, listActiveCwds, findSummary, findActive, start, stop, tick }`，内部维护内存 `jobs`、磁盘现场合并、项目闸门、原生长任务和日志。

### 5.1 任务现场治理

- 实例身份：每个服务实例生成 `instanceId`，tick 只推进本实例拥有的任务；无 owner 的历史任务可被接管。
- 磁盘合并：`mergeFromDisk()` 使用 `store.loadIfChanged()`，磁盘签名自本实例上次读/写未变时直接返回 `null` 跳过；现场不可读时直接抛错并停止推进，避免重复执行；否则返回磁盘任务列表供取消标记同步复用。
- 脏标记：`dirty` 与 `dirtyIds` 确保只有本实例真正改动过的 job 能在 flush 时覆盖磁盘快照。
- 幽灵任务回收：磁盘上已不存在、owner 不是本实例、本实例也未修改的任务会被清掉，避免它们永久占用项目闸门。
- 启动清理：清理系统临时目录中的终态任务、worktree 目录任务和无可编译源码的空壳目录任务；目录不存在时不误删历史。
- 取消同步：`syncCancelFlags(diskJobs)` 使用 `mergeFromDisk()` 返回的磁盘任务列表（`null` 表示磁盘未变，直接跳过）拾取跨实例取消标记，避免每轮重复读盘。
- 停止语义：`stop()` 设置 `stopped` 并清除定时器；正在飞行中的 tick 也不能再 flush，避免旧实例把终态任务“复活”。
- tick 容错：`tick()` 在 `try/catch` 中调用 `tickBody()`，现场损坏或落盘异常时记录 `[codewiki] tick 中止` 并停止本轮推进，避免定时器或引擎回调里的 `void tick()` 变成 unhandledRejection。

### 5.2 状态流转

```mermaid
stateDiagram-v2
  state "提交中" as Submitting
  state "文章中" as Articles
  state "排队中" as Queued
  state "校验中" as Validate
  state "索引中" as Index
  state "提交产物" as Commit
  state "完成" as Done
  state "部分完成" as Partial
  state "失败" as Failed
  state "已取消" as Cancelled

  [*] --> Submitting
  Submitting --> Articles: 模型与凭证校验通过
  Submitting --> Failed: 校验失败
  Articles --> Queued: 项目闸门已满
  Queued --> Articles: 轮到该项目
  Articles --> Validate: 引擎进度映射
  Validate --> Index: 质量门收尾
  Index --> Commit: 落地阶段
  Commit --> Done: done 且无 blockers
  Commit --> Partial: 部分成果或 blockers
  Articles --> Cancelled: 用户取消且未进入落地事务
  Validate --> Failed: 引擎或契约失败
  Done --> [*]
  Partial --> [*]
  Failed --> [*]
  Cancelled --> [*]
```

面板看到的是粗粒度 `stage`；原生引擎真实阶段保存在 `job.nativeStage`，耗时保存在 `job.nativeStageTimings`。二者映射如下：

| 引擎阶段 | 面板阶段 | 说明 |
| --- | --- | --- |
| `env` | `prepare` | 探测原生引擎环境 |
| `graph` | `prepare` | 解析代码图 |
| `cluster` | `prepare` | 聚类模块 |
| `articles` | `articles` | 写文章 |
| `proofread` | `validate` | 语义校对与失效链接修复 |
| `validate` | `validate` | 质量门校验 |
| `index` | `index` | 索引构建 |
| `baseline` | `index` | 基线与增量状态处理 |
| `commit` | `commit` | 自动提交产物 |

### 5.3 终态语义

- `done`：完整成功。计划内文章全部写好，变更全部有归属，质量门无阻塞。
- `partial`：有可交付成果，但存在未消化变化、失败文章、质量降级或超时后已写文章；不推进基线。
- `failed`：没有可交付成果。
- `cancelled`：终态但不是成功；`canAdvanceBaseline` 恒为 `false`。

`finishJob()` 只处理 `done`、`partial`、`failed`；原生取消由 `tickNative()` 单独落 `cancelled`，避免把取消误写成 `done`。

## 6. 原生编译数据流

```mermaid
sequenceDiagram
  participant U as 用户或模型
  participant G as codewiki_generate
  participant S as cw status
  participant Q as JobService
  participant N as runNativeJob
  participant E as Python引擎
  participant GATE as 质量门与落地器
  participant P as 面板

  U->>G: 提交 cwd 与 scope
  G->>S: runCw status
  S-->>G: missing, uncompiled, clean 或 stale
  G->>Q: submit 任务
  Q-->>G: jobId 与 stage
  Q->>N: tickNative 启动长任务
  N->>E: 写请求行并启动进程树
  E-->>N: progress 帧与 result 帧
  N-->>Q: onProgress 更新阶段和计数
  N->>GATE: gateNativeOutput 与 apply-plan
  GATE-->>N: gate, apply, artifacts 与 usage
  N-->>Q: nativeResults 落地并立即触发 tick 收割
  Q->>P: jobSummary 暴露结果
```

关键约束：

- 原生任务是一次长任务，`tick` 只负责启动、等待结果和收割，不能把完整执行塞进单个 10 秒节拍。
- 收割即落盘：结果落地后 `startNativeRun` 立刻 `void tick()` 推进一步收割，`tickNative` 收割完调用 `flush()` 落盘终态，执行失败路径同样 `flush()`，不等下一个 10 秒节拍。
- 引擎原始产物目录放在系统临时目录，不放在 `.codewiki/temp/native-docs`，避免落地器误判 `.codewiki` 已存在但缺 `_meta.yaml`。
- `AbortController` 只用于终止引擎进程树；落地事务 `runCw`、`commit` 不接 `ac.signal`，防止取消把已经落盘的文章和基线一起回滚。
- 结果宽限、静默检测、超时与取消都由 `lib/engine/client.js` 的协议读取器裁决；有已写文章时超时或静默走 `partial`，无产物时走 `failed`。
- 进度帧消费者异常不被吞掉，防止契约阶段错误被误判成“某一帧丢了但任务成功”。
- 引擎原始树留档写入 `rawTreeRoot`，消费后的临时 `docsDir` 与技术文档临时目录在 finally 中清理；留档不清，便于事后复盘。

引擎协议与运行时细节见 [root_2.md](root-2.md) 和 [root_4.md](root-4.md)；质量门见 [root_5.md](root-5.md)；落地与基线处理见 [root.md](root.md)。

## 7. 工具与 Web 接口

### 7.1 注册的工具

| 工具 | 作用 | 关键行为 |
| --- | --- | --- |
| `cw` | 直接运行 CodeWiki CLI 的只读维护子命令 | 允许 `status`、`init`、`index`、`meta update`、`path`、`projects`；写文章必须走 `codewiki_generate` |
| `codewiki_generate` | 编译或刷新指定仓库 | 支持 `scope=auto/full/stale`；首次编译需用户确认；返回立即提交后的 `jobId` 与 `stage` |
| `codewiki_update` | 固定 `scope=auto` 的日常维护入口 | 转发到 `codewiki_generate.execute({ ...args, scope: 'auto' })`，并改写错误信息前缀 |
| `codewiki_progress` | 查询任务进度 | 只读、立即返回；可按 `cwd` 或 `jobId` 过滤；与面板同源 |

`cw` 与 `codewiki_generate` 都会先检查 `enabled`、`cwd` 存在性，以及 worktree 和空壳目录闸门。`resolveBinary(cfg)` 的查找顺序是：显式 `binaryPath`、PATH 中的 `cw`、插件自带 `bin/cw.exe` 或 `bin/cw`，最后是裸 `cw`。

### 7.2 首次编译与排除清单

- 仓库状态为 `missing` 或 `uncompiled` 时，模型调用工具不会直接建 wiki；必须弹原生确认卡片，用户选择“确认”后继续，选择“不编译（加入排除项）”后写入排除清单。
- `scope=full` 不绕过确认卡片；只有面板按钮的 `confirmed` 或用户卡片选择能放行。
- `unexclude=true` 只是请求，仍要弹卡片确认“取消排除并编译 / 仅取消排除 / 保持排除”。
- 排除清单通过宿主 `configEditor` 持久化，工具路径与面板设置页共用同一配置项；变更后 `schedState.excludeVersion` 递增，使仓库总览缓存立即失效。

### 7.3 Web 路由

所有路由显式声明 `auth: 'anonymous'`，因为面板使用自身注册的裸 HTTP 路由与浏览器 `fetch`；访问边界由 `guard()` 负责，非回环请求返回 `403 loopback only`。

| 端点 | 方法 | 用途 |
| --- | --- | --- |
| `/api/codewiki/jobs` | GET | 以 `list({ panel: true })` 返回任务摘要，按工作区过滤、用缓存判定隐藏无效编译对象（`cachedOnly`，不在 HTTP 热路径 spawnSync git 或扫目录）、补充排队可见性 |
| `/api/codewiki/repos` | GET | 返回仓库总览、`cw status`、文章数、排除状态与调度器统计；SWR 缓存 30 秒，单飞刷新、有界并发 8、启动预热 |
| `/api/codewiki/logs` | GET | 按 `jobId` 读取仓库外完整 NDJSON 日志尾部 |
| `/api/codewiki/models` | GET | 从宿主 LLM 服务读取 provider 与模型目录；30 秒缓存 |
| `/api/codewiki/model-efforts` | GET | 读取指定 provider/model 的思考档位；60 秒缓存 |
| `/api/codewiki/control` | POST | 支持 `cancel`、`refresh`、`compile`、`confirm` |

`confirm` 与 `compile` 都会清掉仓库总览缓存，并调用带 `confirmed: true` 的面板编译入口。待确认列表与 `needsConfirm` 不进 30 秒缓存，确保用户点确认后 2 秒轮询即可看到状态变化。

`/api/codewiki/repos` 在首次无缓存时并行拉取后返回真实数据（失败显式 500，不伪造空仓库）；已有旧缓存时立即返回旧结果并后台单飞刷新，响应带 `stale` 与 `refreshError`。每个仓库的 `cw status` 超时为 8 秒，超时或非零退出记为 `state=error`；`wikiPath` 固定为仓库内 `.codewiki`，不再为每仓额外调用 `cw path`。`/api/codewiki/logs` 通过 `findSummary(jobId)` 查找任务摘要。

## 8. 配置模型

`liveConfig(config)` 是运行时配置的唯一归一化入口。它把 Cordis 传入的原始配置转换成稳定的字段和默认值，后续工具、调度器、引擎通道与 Web 端点都读它。

| 配置项 | 默认或约束 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 插件总开关 |
| `binaryPath` | 空 | `cw` 可执行文件路径，留空走 PATH 探测与内置副本 |
| `batchProvider` / `batchModel` | 见配置 schema | 编译模型；必须来自宿主模型设置，插件不保存密钥 |
| `batchReasoningEffort` | 空 | 默认思考档位；非法档位在提交时阻断 |
| `effortByStage` | 空对象 | 按引擎阶段覆盖思考档位 |
| `maxConcurrency` | 默认档，硬上限 `CONCURRENCY_HARD_CAP` | LLM 请求并发上限 |
| `moduleConcurrency` | `0` | 原生模块生成并行度，`0` 表示跟随默认 |
| `requestLimit` | 默认档，硬上限 `1000` | 单模块写作请求上限 |
| `emptyStreakLimit` | `3` | 连续空产出熔断阈值，`0` 关闭 |
| `historyCompactionKeep` | `3` | 历史压缩保留次数，`-1` 关闭 |
| `serialProjects` | `true` | 单项目串行；关闭后按 `parallelProjects` 并行 |
| `parallelLimit` | 串行时 `1`，否则按 `parallelProjects` | 项目闸门并发上限 |
| `articleLanguage` | `中文` | 文章语言 |
| `excludePaths` | 空字符串 | 排除仓库清单 |
| `autoUpdate` | `false` | 自动更新扫描开关 |
| `autoUpdateMin` | 最小 `5`，默认 `30` | 自动扫描最小间隔，单位分钟 |
| `autoCommit` | `true` | 编译完成后自动提交 wiki 产物 |
| `workspaceOnly` | `true` | 只处理已加入 DSH 工作区的仓库 |
| `nativeEngine` | `true` | 是否启用原生 FSoft 引擎通道 |
| `nativeEnginePython` | 空 | venv 解释器；留空依次尝试 `DSH_CODEWIKI_PYTHON`、`python` |
| `nativeEngineEntry` | 空 | 引擎入口脚本；留空使用默认入口 |
| `nativeEngineTimeoutMs` | `0` | 单次引擎调用上限，`0` 表示使用引擎默认 |
| `searchEnabled` / `semanticEnabled` | `false` | 搜索与语义能力开关；`searchEnabled` 为 `false` 时不注入「已编译 Wiki 优先」提示 |
| `updateReminder` | `true` | 会话系统提示注入开关：为 `false` 时不注入维护提醒，也不注入「已编译 Wiki 优先」提示 |
| `searchIndexWaitMs` | `5000` | 搜索索引等待上限 |
| `techdocs` | `false` | 是否导出 Backstage TechDocs 站点 |
| `updateRung` / `updateTau*` | 空 | 增量档位与阈值，留空使用上游默认 |

配置说明与 bundle 覆盖规则见 [cordis.patch.yml.md](cordis-patch-yml.md)。原生环境安装必须按 [tools/fsoft-engine/setup-env.sh](../repo/tools/fsoft-engine/setup-env.sh) 准备独立 venv，避免依赖解析冲突。

## 9. `jobSummary` 与进度视图

`jobSummary(job, { panel = false } = {})` 是面板、`codewiki_progress`、Web API 共用的数据契约。主要字段包括：

- 基础标识：`id`、`cwd`、`kind`、`scope`、`auto`、`stage`、`batchId`。
- 结果与计数：`writtenCount`、`failedCount`、`outcome`、`blockers`、`blockerCount`、`canAdvanceBaseline`、`baselineEligible`、`baselineAdvanced`、`deliveryComplete`。
- 文章明细：`articles` 与 `taskList`。`taskList` 将已结算文章放在前面，当前批次待办放在后面，作为进度条分母；`panel=true` 且任务已终态时 `taskList` 返回空数组（面板终态只渲染 `articles` 计数），`blockers` 也截到 3 条（默认 20 条）。
- 阶段信息：`stageStartedAt`、`stageTimings`、`nativeStage`、`nativeStageTimings`、`nativePercent`、`nativeMessage`、`nativeTotal`。
- 资源与提交：`usage`、`tps`、`autoCommit`、`updateRecord`、`updatePlan`。
- 原生现场：`channel`、`nativeResult`、`nativeLogs`、`logFile`、`logError`、`error`。
- 时间：`createdAt`、`updatedAt`、`finishedAt`。

`tps` 由 `job.tpsSamples` 聚合得到，即总输出 token 除以总生成毫秒；无样本时为 `null`。

`nativeResultBrief(nr)` 只保留 `outcome`、`stage`、`gate.outcome`、`apply.outcome`。这是为了避免 `gate.articles` 与增量水合清单在 2 秒轮询中反复推送大量无用数据。完整引擎日志由 `lib/job-logs.js` 写到仓库外临时目录，通过 `/api/codewiki/logs` 按需读取。

`progressView(job)` 在 `jobSummary` 基础上追加 `progress`：当 `taskList` 为空时返回 `null`，否则返回 `done` 数量占总任务数的百分比。

## 10. 关键助手函数细节

- `readJsonFile(p)`：同步读取 UTF-8 JSON；文件不存在、权限不足或 JSON 损坏时返回 `null`。适合不希望因历史文件异常中断主流程的读取路径。
- `reposFileFor(jobsFile, explicit = null)`：显式路径优先；否则从 `xxx-jobs` 推导 `xxx-repos`，再否则追加 `.repos`。它把任务现场文件与已知仓库清单文件绑定在同一目录。
- `workspaceOf(exec)`：先取 `exec.agent.session`，再优先从 `workingDirectory.get(session)` 获取工作区，回退到 `session.header.cwd`；两者都没有时抛出 `WORKSPACE_UNAVAILABLE`。这是搜索工具解析会话仓库的唯一入口。
- `onAbort`：定义在 `runCw(binary, cwd, args, timeoutMs, signal)` 内部，收到 `AbortSignal` 后调用 `child.kill('SIGKILL')`。它只负责 `cw` 子进程，不负责原生 Python 进程树；原生取消由 `AbortController` 与 `terminateProcessTree` 处理。
- `stop()`：设置 `stopped = true` 并清除 tick 定时器。由于 `flush()` 也检查 `stopped`，插件卸载期间的飞行 tick 不会用旧内存现场覆盖新实例写盘结果。

## 11. 错误治理与安全边界

- 任务现场不可读时抛错并停止推进，宁可中断也不冒重复执行风险。
- 非回环 Web 请求统一 `403`，避免本机面板端点暴露给远程调用者。
- 首次编译、取消排除都要求用户明确表态，模型不能仅凭调用参数替用户决定。
- worktree 与空壳目录在工具入口和 `submit()` 双闸门拦截，避免产生永远无法完成的垃圾任务。
- 原生引擎协议破坏、异常退出、无 result、静默卡死、超时都有明确错误码与 blockers；有产物时按 `partial` 交付，避免下一轮重复消费同一批变更。
- 跨实例取消通过磁盘标记与 `syncCancelFlags()` 同步；已落盘的原生结果不会被迟到取消改写。
- 工具注册失败只影响单个工具；搜索工具安装失败只写宿主日志。
- 日志落盘失败会写入 `job.logError` 与 note，不让黑匣子静默消失。

## 12. 延伸阅读

- [client.js.md](client-js.md)：侧边栏面板、仓库总览、进度与设置界面。
- [cordis.patch.yml.md](cordis-patch-yml.md)：bundle 安装、配置覆盖与设置项说明。
- [root.md](root.md)：文章契约、变更集、落地器与主引擎入口。
- [root_2.md](root-2.md)：引擎协议契约、LLM 桥、manifest 与原生执行入口。
- [root_3.md](root-3.md)：原生状态、输出映射、进程树、校对与 Python 通道。
- [root_4.md](root-4.md)：Python 引擎入口、并行运行时、历史压缩、搜索索引与树覆盖。
- [root_5.md](root-5.md)：质量门与 TechDocs 站点捕获。
