# plugin_entry 模块：插件入口与任务编排

`plugin_entry` 是 `dsh-codewiki` 插件的宿主侧入口，实现文件只有一个：`index.js`（约 3000 行）。它承担三件事，且只有这三件：

1. **向 cordis 注册插件**：导出 `name` 与 `Config`，由 `apply(ctx, config)` 完成工具注册、HTTP 端点注册、系统提示注入、自动调度器启动；
2. **工具门面**：`cw`、`codewiki_generate`、`codewiki_update`、`codewiki_progress` 四个工具的定义、参数校验、输出渲染与执行入口；
3. **任务编排服务（JobService）**：把「一次编译」变成可持久化、可跨实例协调、可取消、可复盘的 job 状态机，并以 10s 节拍推进。

编译的**实质工作**不在这里：裁决链固定在 [engine_runtime](../engine_runtime_and_platform_foundation/engine_runtime.md) 的 `native-run.js`，job 的磁盘持久化与跨实例合并交给 [job_management](job_management.md)，变更采集交给 [change_tracking](../documentation_analysis_and_planning/change_tracking.md)。本页只描述「入口如何装配、任务如何被驱动、终态如何被判」。

---

## 1. 模块在系统中的位置

```mermaid
flowchart TD
    subgraph Host["DSH 宿主"]
        CTX["cordis ctx"]
        LLM["llm 服务"]
        TOOLS["tools 服务"]
        WEB["webServer 服务"]
        WSREG["workspaceRegistry 服务"]
        SP["systemPrompt 服务"]
    end

    subgraph Entry["plugin_entry: index.js"]
        APPLY["apply"]
        CFG["Config / liveConfig"]
        TOOLDEF["工具定义: cw / generate / update / progress"]
        SVC["createJobService: submit / tick / cancel / list"]
        ROUTES["installWebServer: /api/codewiki/*"]
        SCHED["autoScan 调度器"]
        COMMIT["autoCommitWiki / commitHintText"]
    end

    subgraph Deps["依赖模块"]
        NR["engine_runtime: native-run.js"]
        JS["job_management: job-store / job-logs / update-record"]
        CS["change_tracking: change-set / git-paths"]
        NSTATE["engine_runtime_state: native-state.js"]
    end

    subgraph Disk["仓库外现场"]
        JOBSFILE["dsh-codewiki-jobs.json"]
        REPOSFILE["dsh-codewiki-repos.json"]
        LOGS["dsh-codewiki-logs/*.ndjson"]
        RAW["dsh-codewiki-native-raw/"]
    end

    CTX --> APPLY
    APPLY --> CFG
    APPLY --> TOOLDEF
    APPLY --> ROUTES
    APPLY --> SCHED
    APPLY -->|inject| LLM
    APPLY -->|inject| TOOLS
    APPLY -->|inject| WEB
    APPLY -->|inject| WSREG
    APPLY -->|inject| SP

    TOOLDEF --> SVC
    ROUTES --> SVC
    SCHED --> TOOLDEF
    SVC --> NR
    SVC --> JS
    SVC --> CS
    SVC --> NSTATE
    NR --> NSTATE
    SVC --> COMMIT
    SVC --> JOBSFILE
    SVC --> REPOSFILE
    SVC --> LOGS
    NR --> RAW
```

前端面板（设置表单 + 侧边栏进度面板）在 [client_ui](client_ui.md) 中描述；它通过本模块注册的只读/控制端点取数，两侧共用同一份 `jobSummary` 结构。

### 组件依赖关系

```mermaid
flowchart LR
    IDX["index.js"]

    IDX -->|collectChangeSet| CSET["lib/change-set.js"]
    IDX -->|withQuotepathOff| GP["lib/git-paths.js"]
    IDX -->|buildUpdateRecord, saveUpdateRecord, TERMINAL| UR["lib/update-record.js"]
    IDX -->|runNativeJob, DEFAULT_ENGINE_ENTRY| NR["lib/engine/native-run.js"]
    IDX -->|createJobsStore, mergeJobLists, heartbeat| JST["lib/job-store.js"]
    IDX -->|appendLog, readLogTail, logStats| JL["lib/job-logs.js"]
    IDX -->|readState, mergeUnconsumed, stateDocsDir| NS["lib/engine/native-state.js"]
    IDX -->|spawnSync git| GIT["git 可执行文件"]
    IDX -->|spawn / spawnSync| CW["cw CLI"]
```

`index.js` 刻意**不反向依赖** `job-store.js`：`normKey` 与 `normPathKey` 各存一份同语义实现，避免循环依赖（见 `lib/job-store.js` 文件头注释）。

---

## 2. 插件装配：`apply(ctx, config)`

`apply` 是唯一的注册入口，执行顺序有严格含义：

```mermaid
sequenceDiagram
    participant C as cordis
    participant A as apply
    participant S as JobService
    participant T as tools 服务
    participant W as webServer 服务

    C->>A: apply(ctx, config)
    A->>A: warnRetiredConfigKeys 检测废弃配置键
    A->>C: inject(['llm']) 取 llmRef
    A->>C: inject(['workspaceRegistry']) 取调度用工作区注册表
    A->>S: createJobService(config)
    A->>S: service.start() 启动 10s tick
    A->>C: effect(() => () => service.stop())
    A->>A: 构造 generateDef / updateDef / progressDef
    A->>A: 启动 autoScan 60s 心跳
    A->>T: inject(['tools']) 逐个 register，单工具失败只丢该工具
    A->>W: installWebServer 注册 6 个端点
    A->>C: installUpdateReminder 注入 systemPrompt section
```

装配阶段的几个硬性约定：

- **`ctx.effect(() => () => service.stop())`**：必须返回清理函数本身。写成 `() => service.stop()` 会在启动时当场停掉服务。
- **工具注册逐个 try/catch**：宿主 `tools.register` 会校验 JSON Schema，单个工具 schema 违规不能炸掉整个 `inject` 回调——cordis 会把回调失败视为 fiber FAILED 并回滚已注册的全部工具。
- **服务一律经 `ctx.inject` 获取**：cordis 严格语义下直接访问 `ctx.llm` 会抛 `cannot get property "llm" without inject`，`typeof` 守卫拦不住。回调参数是「注入了所声明服务的 ctx 切片」，服务本体在切片同名属性上（`rc?.llm ?? rc` 是兼容旧 mock 的兜底）。
- **`llmRef` 是模块级变量**：JobService 与设置页端点都靠它，`apply` 时注入。

### 配置层

`Config` 由 `@deepseek-ai/schemastery` 定义，命名空间 `codewiki`（与 `cordis.patch.yml` 的条目 id 一致，见 [build_and_config](../engine_runtime_and_platform_foundation/build_and_config.md)）。`liveConfig(config)` 是配置到运行参数的**唯一转换点**，负责：

- 数值裁剪（`maxConcurrency` 硬顶 8、`moduleConcurrency` 0=跟随、`requestLimit` 硬顶 1000、`historyCompactionKeep` −1=关闭、`parallelProjects` 硬顶 4）；
- 布尔缺省（`nativeEngine`/`autoCommit`/`workspaceOnly` 缺省为 true，`techdocs`/`autoUpdate` 缺省为 false）；
- 计算 `parallelLimit`：`serialProjects` 开启时恒为 1，关闭后取 `parallelProjects`。

`nativeEngine`、`nativeEnginePython`、`nativeEngineEntry`、`nativeEngineTimeoutMs` **必须**经 `liveConfig` 透出——否则 `nativeChannelFor` 永远读到 `undefined`，表现为「开关打开了却一路走旧路径」的静默失效。

| 配置键 | 作用 | 默认 |
| --- | --- | --- |
| `enabled` | 停用后四个工具立即报错 | `true` |
| `binaryPath` | `cw` 路径；留空走 PATH 探测，再退化到 `bin/cw(.exe)` | `''` |
| `batchProvider` / `batchModel` | 编译模型（必须是模型设置里已注册的 provider/model） | `''`（留空无法提交） |
| `batchReasoningEffort` / `effortByStage` | 思考档位；后者按环节覆盖 | `''` / `{}` |
| `maxConcurrency` | LLM 请求并发（硬顶 8） | `2` |
| `moduleConcurrency` | 原生引擎模块生成并行度（0=跟随） | `0` |
| `requestLimit` | 单模块写作请求预算（硬顶 1000） | `100` |
| `emptyStreakLimit` | 连续空产出熔断（0=关闭） | `3` |
| `historyCompactionKeep` | 历史压缩保留的整篇读次数（−1=关闭） | `3` |
| `serialProjects` / `parallelProjects` | 单项目串行 / 并行仓库上限 | `true` / `2` |
| `articleLanguage` | 文章语言 | `中文` |
| `autoCommit` | 编译完成后插件自己提交产物 | `true` |
| `excludePaths` | 排除清单（换行/分号/逗号分隔绝对路径） | `''` |
| `autoUpdate` / `autoUpdateMin` | 定时扫描已编译工作区（最小 5 分钟） | `false` / `30` |
| `workspaceOnly` | 任务页只显示已添加工作区 | `true` |
| `nativeEngine` / `nativeEnginePython` / `nativeEngineEntry` / `nativeEngineTimeoutMs` | 原生引擎通道 | `true` / `''` / `''` / `0` |
| `techdocs` | 额外导出 Backstage TechDocs 站点 | `false` |
| `updateRung` / `updateTau*` | 增量档位与阈值（空串=用上游默认） | `''` |

**废弃配置键检测**：`retiredConfigKeys(raw)` 对比 raw 配置键集与 `Config.dict` 键集，启动时由 `warnRetiredConfigKeys` 打一条警告。原因是 schemastery 对未知键既不报错也不清理，`liveConfig` 只读认识的键，设置页表单也只投影当前 schema——用户当年调的值会静默失效，视角上就是「我改的参数被默认值覆盖了」。`updateOptionsOf(cfg)` 另行校验 `updateRung` 合法性（`0/1/2/3/3b`），非法值在**提交时**抛出，而不是等引擎子进程起来才以 `engine-protocol` 报错。

---

## 3. 工具层

四个工具都由 `xxxToolDefinition(cfg, svc)` 工厂生成，共享 `liveConfig` 与 `JobService` 引用。

```mermaid
flowchart LR
    subgraph Tools["工具"]
        CW["cw: 薄封装 CLI"]
        GEN["codewiki_generate: 判态 + 提交"]
        UPD["codewiki_update: 固定 scope=auto"]
        PRG["codewiki_progress: 只读查询"]
    end
    GEN -->|findActive / submit| SVC["JobService"]
    UPD -->|复用 GEN.execute| GEN
    PRG -->|list + progressView| SVC
    CW -->|resolveBinary + runCw| CWBIN["cw 进程"]
    GEN -->|resolveBinary + runCw status| CWBIN
    SVC -->|jobSummary| PRG
```

### `cw`

白名单子命令 `init / status / index / meta / path / projects / setup / uninstall`，`runCw` 带 120s 超时与 abort 联动（`exec.signal` → `SIGKILL`）。`normalizeCwd` 处理 Windows/Git-Bash 兼容：仅 win32 把 `/e/...` 归一化为 `E:/...`，POSIX 上原样保留。

### `codewiki_generate`

提交制工具：**判态 → 提交 job → 立即返回**，不等待编译。执行链（按顺序，每道闸门都是「在跑 `cw status` 之前尽量拦住」）：

```mermaid
flowchart TD
    START["execute(args)"] --> EN{"enabled?"}
    EN -->|否| ERR1["抛错：插件已停用"]
    EN -->|是| CWD{"cwd 存在?"}
    CWD -->|否| ERR2["抛错：cwd 不存在"]
    CWD -->|是| EX{"命中 excludePaths?"}
    EX -->|是| EXCLUDED["state=excluded，notes 为空，不解释原因"]
    EX -->|否| WT{"linked worktree?"}
    WT -->|是| WTMSG["auto: 返回 state=worktree / 手动: 抛错"]
    WT -->|否| SRC{"有可编译源码?"}
    SRC -->|否| NOSRC["auto: state=no-source / 手动: 抛错"]
    SRC -->|是| STATUS["runCw status → parseStatus"]
    STATUS --> ACTIVE{"同仓已有活动任务?"}
    ACTIVE -->|是| RETURN1["返回现有 jobId，幂等"]
    ACTIVE -->|否| SCOPE["scope 修正: stale + 无 wiki → full"]
    SCOPE --> FIRST{"首次编译且 scope≠full 且未确认?"}
    FIRST -->|是| ASK["返回 notes：需用户点头"]
    FIRST -->|否| NATIVE{"原生通道接管增量?"}
    NATIVE -->|是| IDLE{"idleNativeReason 判定无可做?"}
    IDLE -->|是| SKIP["返回 notes：跳过本轮"]
    IDLE -->|否| SUBN["svc.submit kind=stale"]
    NATIVE -->|否| CLEAN{"state=clean 且 scope≠full?"}
    CLEAN -->|是| UPTODATE["返回：无需编译"]
    CLEAN -->|否| STALE{"stale 且有过期文章?"}
    STALE -->|是| RUNSTALE["runStaleUpdate: 变更采集 + 归属判定"]
    STALE -->|否| FULL["cw init 若 missing → svc.submit kind=full"]
```

`parseStatus` 把 `cw status` 的三态输出解析为 `{state, changedFiles, staleArticles, wikiChanges}`，并把 `.codewiki/` 产物从变更清单里摘出去（编译基线落在产物提交之前，否则「刚跑完却仍报有变更」）。

`attributeChanges` 做文件级归属判定：变更集里每个源码路径必须被某篇已存在文章的 `source_files` 认领（或是一次改名的源路径）才算「已消化」；存在未归属变更时**拒绝推进编译基线**。符号级/依赖级判定由原生引擎在 Python 侧完成。

### `codewiki_update`

固定 `scope=auto` 的快捷入口，直接复用 `generateDef.execute`，仅在返回值上追加「本步收尾、继续下一项」的引导文案，并把错误信息里的 `codewiki_generate` 替换为 `codewiki_update`。

### `codewiki_progress`

只读、立即返回。`progressView(job)` 在 `jobSummary` 之上按 `taskList` 计算 `progress` 百分比。支持按 `cwd`（`samePath` 归一化比较）或 `jobId` 过滤，输出 `stage`/`outcome`/`blockers`/`canAdvanceBaseline`/`nativeStage`/`usage`/`autoCommit`/`logFile` 等字段。

---

## 4. 任务编排服务（JobService）

`createJobService(config)` 返回 `{ submit, cancel, list, findActive, start, stop }`，内部持有内存 job 数组、脏标记、脏 id 集合与 tick 锁令牌。

### 4.1 提交：`submit`

```mermaid
sequenceDiagram
    participant G as codewiki_generate
    participant S as JobService
    participant D as jobs.json
    participant T as tick

    G->>S: submit({kind, cwd, wikiPath, scope, language, auto, sessionId, changeSet})
    S->>S: 排除清单闸门 + worktree 闸门 + 空壳闸门
    S->>S: rememberRepo(cwd) 登记已知仓库
    S->>S: mergeFromDisk + findActiveJob 幂等判定
    S->>D: 落一条 stage=submitting 占位
    S->>S: 模型通道校验 provider/model/llmRef/effort 合法性
    alt 校验失败
        S->>S: fail(job) → stage=failed
    else 校验通过
        S->>S: 通道闸门: 忙碌数 ≥ parallelLimit ? queued : articles
        S->>D: persist + flush 先落盘再推进
        S->>T: void tick() 立即推进一步
    end
    S-->>G: { job, existed }
```

关键点：

- **占位先行**：先落 `stage=submitting` 再校验，期间的并发提交靠「非终态 stage」挡重复。
- **幂等判定用归一化 key**：`normPathKey` 去尾分隔符 + 归一化，只在 win32 折叠大小写。严格字符串相等会让同一仓库各开一条任务，串行闸门与自动调度幂等当场失效。
- **唯一的模型通道校验**：`batchProvider`、`batchModel` 非空，`llmRef.stream` 存在，`batchReasoningEffort` 必须在 `resolveModelEfforts` 返回的档位表里（`effortError`）。档位配错时 provider 会回 200 + 空内容静默空跑，这种失败必须在提交入口拦住。档位表读不到（`ok:false`）时放行——「不知道」不等于「不支持」。
- **`prebuiltTasks`**：`stale` 任务在提交时已由 `runStaleUpdate` 预构建，排到队时才落到 `job.tasks`。

### 4.2 节拍：`tick`

`TICK_MS = max(250, DSH_CODEWIKI_TICK_MS || 10000)`。每轮固定动作：

```mermaid
flowchart TD
    T0["tick 入口"] --> STOP{"stopped / ticking?"}
    STOP -->|是| OUT["直接返回"]
    STOP -->|否| LOCK{"acquireTickLock 成功?"}
    LOCK -->|否| OUT
    LOCK -->|是| MERGE["mergeFromDisk: 吸收其它实例的 job"]
    MERGE --> SYNC["syncCancelFlags: 从磁盘拾取取消标记"]
    SYNC --> HB["heartbeat 刷新本实例 job 的 lastSeenAt"]
    HB --> GATE["计算 activeIds: 已推进项目 + 按提交顺序补足到 parallelLimit"]
    GATE --> LOOP["遍历 jobs"]
    LOOP --> FOREIGN{"owner 不是本实例?"}
    FOREIGN -->|LEAVE| LOOP
    FOREIGN -->|VOID| VOID["fail: 原实例停更的排队项作废"]
    FOREIGN -->|ADOPT| ADOPT["adoptOrphan 接管推进"]
    FOREIGN -->|否| CANCEL{"cancelRequested?"}
    CANCEL -->|原生在跑| ABORT["abort 进程树，终态交给真实结果"]
    CANCEL -->|是| CANCELLED["stage=cancelled，canAdvanceBaseline=false"]
    CANCEL -->|否| QUEUED{"stage=queued?"}
    QUEUED -->|未轮到| LOOP
    QUEUED -->|轮到| START["落 pendingTasks → stage=articles"]
    START --> NATIVE["tickNative: 起跑 / 等待 / 收割"]
    NATIVE --> LOOP
    LOOP --> FLUSH["flush: 合并磁盘 + 写回脏 job"]
    FLUSH --> UNLOCK["releaseTickLock"]
```

- **tick 锁**：`store.acquireTickLock()` 保证同一时刻只有一个实例推进，拿不到锁本轮让路。
- **脏标记**：只有状态变更过才整写 `JOBS_FILE`；`dirtyIds` 记录本实例改过的 job，flush 时这些内存对象是唯一现场，不允许被磁盘快照反向覆盖。
- **幽灵任务回收**：`owner` 不是我、本实例也没动过、磁盘上已不存在的任务会被丢弃——只增不删会让它永远占住项目闸门。
- **`occupancyHeld`**：非终态 ≠ 有实例在推进。停更超过 `ORPHAN_TAKEOVER_MS`（默认 5 分钟）的任务不占位，避免「重启后新任务卡在 queued」。

### 4.3 job 状态机

```mermaid
stateDiagram-v2
    [*] --> submitting
    submitting --> queued: 通道已满
    submitting --> articles: 直接推进
    submitting --> failed: 模型/配置校验失败
    queued --> articles: 轮到本项目
    articles --> prepare: 引擎报 env/graph/cluster
    prepare --> articles: 聚类完成，开始写作
    articles --> validate: proofread/validate
    validate --> index: index/baseline
    index --> commit
    commit --> done: 完整成功
    articles --> partial: 有产物但完整性不成立
    validate --> partial
    index --> partial
    articles --> failed: 无可交付成果
    articles --> cancelled: 取消
    partial --> [*]
    done --> [*]
    failed --> [*]
    cancelled --> [*]
```

`stage` 有两层含义，务必分清：

- **面板粗粒度 stage**（`queued/prepare/articles/validate/index/commit` + 四个终态）：由 `NATIVE_STAGE_TO_PANEL` 映射，决定面板步骤条。
- **引擎八/九段 `nativeStage`**（`env/graph/cluster/articles/proofread/validate/index/baseline/commit`）：引擎自报，另存 `job.nativeStage`，并在 `nativeStageTimings` 里按段累计真实耗时（面板 `stageTimings` 的 `prepare` 一格吞了 env/graph/cluster 三段，拆不开就看不到时间花在哪）。

终态语义（`TERMINAL` 来自 `lib/update-record.js`，见 [job_management](job_management.md)）：

| 终态 | 含义 | 推进基线 |
| --- | --- | --- |
| `done` | 计划内必需文章全部写好、变更全部有归属、质量门全过 | 可以 |
| `partial` | 已写文章可入库，但完整性不成立 | **不得** |
| `failed` | 没有可交付成果 | 不得 |
| `cancelled` | 取消，半成品 | 不得 |

`finishJob(job, outcome, blockers)` 是终态唯一入口；`fail(job, msg)` 是失败快捷入口。取消路径单独处理：不走 `finishJob`（它只认 done/partial/failed），并显式写 `outcome='cancelled'` 与 `canAdvanceBaseline=false`——留空会让人从 job 文件里读到「cancelled 且 canAdvanceBaseline 还是上一次的 true」。

### 4.4 `jobSummary` 与 `nativeResultBrief`

`jobSummary(job)` 是面板、`codewiki_progress`、`/api/codewiki/jobs` 三处共用的**唯一投影**。它做两件事值得注意：

1. **裁剪**：`nativeResult` 经 `nativeResultBrief` 只留 `outcome/stage/gate.outcome/apply.outcome`。原始结构里 `gate.articles`（57 项、11KB）与 `incremental` 现场占了 payload 大半，而 2s 轮询下等于每秒重复推送十几倍无用数据（30 个任务时接口 600KB/285ms）。
2. **`tps` 聚合**：由 `job.tpsSamples` 的总输出 token / 总生成毫秒算出。

`taskList` 把已结算（done/failed）在前、当前批次待办（pending）在后拼成一条全程清单，进度条分母即其长度。

### 4.5 记录与日志

- `saveRecord(job, judged, { outDir })`：调 `buildUpdateRecord` + `saveUpdateRecord` 落一份可机读 JSON。原生通道传 `outDir=nativeRecordDir()`（仓库外）——原生提交发生在落地器内部，记录只能在结果出来后才写得成，写进 `.codewiki/` 就成了「提交之后的未跟踪文件」，每轮都脏工作区。
- `recordNativeLog(job, entry)`：内存留最近 40 条给面板即时看，同时 `appendLog` 追加到仓库外 NDJSON。落盘失败不抛错但必须记 `job.logError`——日志是任务的唯一黑匣子，写不进去必须让用户看到。

---

## 5. 原生引擎通道

### 5.1 通道决议

```mermaid
flowchart LR
    CFG["liveConfig"] --> NCF{"nativeChannelFor"}
    NCF -->|nativeEngine !== true| NUL["null: 无替代通道"]
    NCF -->|scope 不支持| NUL
    NCF -->|通过| CH["{python, entry, timeoutMs, scope}"]
    CH --> RP["resolveNativePython: 配置 > DSH_CODEWIKI_PYTHON > 'python'"]
    CH --> EP["nativeEnginePlan: 注入 PYTHONIOENCODING / CODEWIKI_* 环境"]
```

- `nativeChannelFor(cfg, {kind, scope})`：`full`/`stale`/`auto` 都接管，**决议权在 `native-run.js`**（它拿到 change-set 与受管状态后自己判 update / full / no_change）。上层只如实把 scope 传下去，不按 kind 字面量猜「是不是全量」。
- `resolveNativePython`：配置 → 环境变量 → `python`。**不做「找一个能用的解释器」的启发式**——猜错解释器会让「环境不闭合」伪装成「引擎坏了」。
- `nativeEnginePlan(channel, {bridge, model, clusterModel})`：模型名**必须由调用方显式传入**。`startLlmBridge` 返回对象只有 `{url, placeholderKey, port, stats, close}`，不含 `model` 字段；用 `bridge.model` 会得到 `undefined` → `CODEWIKI_MAIN_MODEL` 空串 → 每次原生编译都在 cluster 阶段以 `engine-model` 失败。凭证用占位 key，真实 key 从不进子进程环境、也不进日志。

### 5.2 执行三段：启动 → 等待 → 收割

`runNativeJob` 是一条长任务（真机全量约 174 分钟），不能塞进 tick 的一步，所以拆成三段，用 `nativeRuns` / `nativeResults` / `nativeAborters` 三张表串起来：

```mermaid
sequenceDiagram
    participant T as tick
    participant TN as tickNative
    participant R as startNativeRun
    participant NJ as runNativeJob
    participant G as gate / apply
    participant F as finishJob

    T->>TN: tickNative(job, channel)
    alt nativeResults 有值
        TN->>TN: 收割: writtenCount/failedCount/usage/blockers
        TN->>G: 读取 res.gate / res.apply 结论
        TN->>TN: saveRecord(outDir=nativeRecordDir)
        TN->>F: finishJob(res.outcome, res.blockers)
    else nativeRuns 在跑
        TN-->>T: true 本轮无动作
    else 首次
        TN->>TN: planNativeReplay 判定可否续跑
        TN->>TN: snapshotNativeRun 落非敏感执行快照
        TN->>R: startNativeRun(job, channel)
        R->>NJ: runNativeJob(docsDir, deps, onProgress, onLog)
        NJ-->>R: EngineResult
        R->>TN: nativeResults.set(job.id, res)
    end
```

`startNativeRun` 的依赖注入决定了下游能力：

| 注入项 | 作用 |
| --- | --- |
| `deps.config` | `liveConfig` 全量 + `updateOptions` |
| `deps.llm` | `llmRef`，桥接宿主模型 |
| `deps.chat` | 语义校对单轮通道，复用同一个编译模型 |
| `deps.engineFor` | `nativeEnginePlan(channel, {bridge, model})` |
| `deps.applyDeps.runCw` / `commit` | 落地器复用主实现的 `runCw` 与 `autoCommitWiki` |

两处刻意**不传 signal**：落地事务（写盘 → index → 基线 → 提交）不可中断。曾传了 signal，于是取消会 kill 正在跑的 `cw meta update` 触发回滚，把已落盘的文章连同基线一起撤掉，而终态只报一句「已取消」。

产物目录一律在仓库外（`os.tmpdir()`）：`docsDir`、`techdocsDir`、`rawTreeRoot`。放仓库内会让落地器误判「`.codewiki/` 存在但缺 `_meta.yaml`」→ `wiki-missing` → failed；`rawTreeRoot` 是引擎原始树的留档（证据，不是产物），落地后 `docsDir` 会被清理，留档保留。

`onProgress` 只做映射与记账：更新 `nativeStage/nativePercent/nativeMessage`、按 `NATIVE_STAGE_TO_PANEL` 切面板阶段、累计 `nativeStageTimings`、按 `stage|percent|written` 签名去重写日志。**绝不改终态语义**。

---

## 6. HTTP 端点（`installWebServer`）

全部端点经 `ctx.inject(['webServer'])` 注册，`auth: 'anonymous'` + `guard`（非回环请求 403）。`auth` 必须显式声明：0.3.0 起省略即按「需要认证」处理，面板的浏览器 fetch 没有那条通道的凭据，六个端点会全部 401。

| 路径 | 方法 | 作用 | 缓存 |
| --- | --- | --- | --- |
| `/api/codewiki/jobs` | GET | 任务列表；`workspaceOnly` 过滤、dead target 过滤、queued 任务附 `queueAhead` | 无（2s 轮询） |
| `/api/codewiki/repos` | GET | 仓库总览：逐仓 `cw status` + 文章数 + 调度器状态 | 30s + 工作区签名；`pendingConfirm` 每次实时求值 |
| `/api/codewiki/logs` | GET | 引擎事件日志（`?jobId=&limit=`），`stats` + `entries` | 无 |
| `/api/codewiki/models` | GET | 模型目录（`listModelCatalog`） | 30s |
| `/api/codewiki/model-efforts` | GET | 思考档位（`resolveModelEfforts`，`?provider=&model=`） | 60s |
| `/api/codewiki/control` | POST | `cancel` / `compile` / `confirm` / `refresh` | — |

`/api/codewiki/jobs` 的过滤顺序值得注意：非终态任务**始终显示**（单项目串行下闸门可能被一个不在工作区清单里的项目占住，藏掉它用户既看不到谁在编译也无法取消），只有终态任务受 `workspaceOnly` 约束。

`/api/codewiki/repos` 用 `pickOverviewJob(jobs)` 决定每个仓库展示哪条任务：**活动中的优先，其次按更新时间取最新**。旧实现「先到者胜」会让同仓多任务时永远显示最旧的那个（真机出现过五个仓库正在跑、总览却齐刷刷标着三小时前的失败）。

`confirm` 动作从 `schedState.pendingConfirm` 摘条目时用 `normPathKey` 比对——手写「总是折叠大小写」的版本会在大小写敏感平台误删不相干仓库的待确认项。

---

## 7. 自动提交与系统提示

### 7.1 `autoCommitWiki(cwd, {jobId, writtenCount})`

把「等编译完成 → 提交 `.codewiki/`」的责任从会话模型收回到插件侧。安全边界（任一不满足就只降级为提醒，绝不做半个提交）：

```mermaid
flowchart TD
    A["autoCommitWiki"] --> B{"WIKI_PATHS 存在?"}
    B -->|否| NO["noChanges: true"]
    B -->|是| C{"是 git 仓库且有 HEAD?"}
    C -->|否| R1["committed: false + reason"]
    C -->|是| D{"merge/rebase/cherry-pick 进行中?"}
    D -->|是| R2["拒绝：夹进别人的合并提交"]
    D -->|否| E{"目标路径有未解决冲突?"}
    E -->|是| R3["拒绝"]
    E -->|否| F{"新路径被 .gitignore 忽略?"}
    F -->|是| R4["拒绝：会静默丢产物"]
    F -->|否| G{"porcelain 有改动?"}
    G -->|否| NO2["noChanges: true"]
    G -->|是| H{"配置了 user.name/email?"}
    H -->|否| R5["拒绝"]
    H -->|是| I{"有当前分支?"}
    I -->|否| DIRECT["mode=direct 降级直接提交"]
    I -->|是| J["建主题分支 codewiki/wiki-jobId → commitOn"]
    J --> K{"合并回原分支成功?"}
    K -->|否| ABORT["merge --abort + 保留主题分支 + 报告"]
    K -->|是| OK["branch -d 主题分支，返回 sha"]
```

- 只 add `WIKI_PATHS = ['.codewiki', 'CodeWiki.md']`（pathspec 形式，不是 `-A`），且只对磁盘上存在的路径操作（`CodeWiki.md` 未生成时固定 pathspec 会让 `git add` fatal）。
- rebase 判定用 `rebase-merge/` 与 `rebase-apply/` 目录，**不用** `.git/REBASE_HEAD`——rebase 结束后 git 不删它，真机上就因此每轮产物都被拒提交。
- `commit --no-verify`：自动提交不该被 husky/lint-staged 卡住或改写。
- 所有 git 调用经 `withQuotepathOff` 关掉 `core.quotepath`（中文页名默认会被输出成八进制转义串，见 [change_tracking](../documentation_analysis_and_planning/change_tracking.md)）。

### 7.2 `commitHintText` 与系统提示 section

`autoCommitState(job)` 把自动提交收成三态（`committed` / `no-changes` / `pending`），是「产物待提交提醒」与系统提示 section 的**唯一判据**——否则同一次「无需提交」会被两条通道各提醒一次。

`commitHintText(cwd)` 只在「最近一次成功编译的 `finishedAt` 晚于 `.codewiki/` 最后一次 git 提交时间」且 `autoCommitState === 'pending'` 时产出一次性提醒，60s TTL 缓存。

`installUpdateReminder(ctx, config)` 注入 `systemPrompt.section`，`text` 回调每次组装时求值：`updateReminder` 开关、会话 cwd、`CodeWiki.md` 存在性全部实时读取。判定**不看 `.codewiki/` 目录**——半途建出的空骨架会骗过目录存在性检查，而提醒指向一个读不到的入口。

---

## 8. 自动调度器（`autoScan`）

60s 心跳（`DSH_CODEWIKI_AUTO_SCAN_MS`），到点后对「已知仓库清单 ∪ job 历史」逐个 `scope=auto` 判态提交。

```mermaid
flowchart TD
    S0["autoScan"] --> S1{"autoUpdate 开 且 未在扫描 且 到间隔?"}
    S1 -->|否| OUT["返回"]
    S1 -->|是| S2["取 knownRepos ∪ job.cwd"]
    S2 --> LOOP["逐仓"]
    LOOP --> W1{"workspaceOnly 且不在工作区?"}
    W1 -->|是| SK1["lastScanSkipped++"]
    W1 -->|否| W2{"命中 excludePaths?"}
    W2 -->|是| SK2["摘掉 pendingConfirm 条目"]
    W2 -->|否| W3{"worktree 或 无源码?"}
    W3 -->|是| SK3["静默跳过"]
    W3 -->|否| W4{"无任务历史 且 cw status 报 missing/uncompiled?"}
    W4 -->|是| PEND["登记 pendingConfirm，等用户点确认"]
    W4 -->|否| SUB["generateDef.execute(confirmed: true)"]
    SUB --> CNT["submitted / busy / noop 三口径计数"]
```

- **`pendingConfirm` 只在内存里**：自动调度不得替用户决定「这个仓库要不要有 wiki」。判据取「无任务历史」与「`cw status` 报 missing/uncompiled」的**交集**：只看历史会被 `MAX_JOBS_KEPT` 截断影响，只看 status 会让 wiki 目录被删的仓库反复要求确认。
- **三口径计数**：`submitted`（真提交）、`busy`（幂等命中已有活动任务）、`noop`（判态干净）。只暴露 `submitted` 时，「扫到 N 仓、提交 0」无法区分「正在编译」与「无事可做」。
- `workspaceOnly` 必须在这里也遵守：只让面板过滤遵守，会出现「被移出工作区的仓库仍被后台编译、产物悄悄写进 `.codewiki/`，而面板上看不见也取消不了」。

---

## 9. 关键闸门与判定函数

| 函数 | 判定 | 备注 |
| --- | --- | --- |
| `excludedItem` / `isExcluded` | cwd 等于排除项或在其子树内（Windows 大小写不敏感） | 工具报错据此指明是哪条排除项 |
| `detectLinkedWorktree` | `git rev-parse --git-dir` 与 `--git-common-dir` resolve 后不同 | 只用 git 自身判据；submodule 两者相同不误判 |
| `isWorktreeCwd` | 上者 + 60s 缓存 | `/api/codewiki/jobs` 是 2s 轮询端点，逐任务 spawnSync git 会拖住事件循环 |
| `hasCompilableSources` | `scanRepoFiles(dir).length > 0` | 「有源码」缓存 10 分钟；「无源码」只缓存 60s（刚 checkout 的空窗不该锁死 10 分钟） |
| `isDeadCompileTarget` | worktree 或 目录在但无源码 | 目录不存在**不算** dead：历史记录仍有查看价值 |
| `idleNativeReason` | 无源码变化 + 受管状态齐备 + 记录的 headCommit 覆盖当前基线 | 判据必须乐观：任何一项判不准都返回 `null`（照常提交） |
| `scanRepoFiles` | 黑名单目录 + 二进制后缀 + 单文件 256KB + 总数 2000 | 本地规划输入 |
| `pickOverviewJob` | 活动任务优先，其次最新 | 见 §6 |

`idleNativeReason` 的存在意义：`cw status` 只看 committed，看不见工作区变化，所以 clean 也必须走原生通道；但反过来，真正无事可做的仓库不该每小时被提交一条要跑 3 分钟依赖分析的空转任务（真机 11-06 那一小时有 4 个仓库各跑了两轮纯空转）。

---

## 10. 数据与文件布局

```mermaid
flowchart LR
    subgraph Outside["仓库外（临时目录）"]
        J["dsh-codewiki-jobs.json<br/>job 现场"]
        R["dsh-codewiki-repos.json<br/>已知仓库清单"]
        L["dsh-codewiki-logs/&lt;jobId&gt;.ndjson"]
        REC["dsh-codewiki-native-records/&lt;jobId&gt;/"]
        RAW["dsh-codewiki-native-raw/"]
        DOCS["dsh-codewiki-native-&lt;jobId&gt;/ 引擎工作副本，落地后清理"]
    end
    subgraph Inside["仓库内（随 git 提交）"]
        W[".codewiki/ 文章与索引"]
        NS[".codewiki/_native-state/ 跨轮受管状态"]
        MD["CodeWiki.md 入口"]
    end
    J -.->|jobSummary| Panel["面板 / progress 工具"]
    L -.->|readLogTail| Panel
    REC -.->|updateRecord.path| J
    DOCS -->|gate + apply| W
    W --> NS
```

- `reposFileFor(jobsFile, explicit)`：已知仓库清单的落点**跟随 `JOBS_FILE` 的名字**而不是只跟随目录。各测试套件把 `JOBS_FILE` 指向 `dsh-codewiki-jobs-test-<pid>-<token>.json` 做隔离，若只按目录推导，测试写出的清单与真实宿主的是同一个文件——跑一次测试就会把 fixture 路径塞进宿主清单，自动调度随后每轮去扫早已删除的目录。命名规则：基名里的 `-jobs` 换成 `-repos`，默认形态仍推导出 `dsh-codewiki-repos.json`。
- `readJsonFile(p)`：`JSON.parse(readFileSync)` 的容错包装，失败返回 `null`。
- `forgetRepo(cwd)`：从已知仓库清单摘条目（worktree 与彻底空掉的目录不该占着总览），只改插件自己的登记，不碰用户磁盘。
- `REPOS_FILE` 在模块加载时求值一次；`JOBS_FILE` 默认与真实宿主共享路径，`DSH_CODEWIKI_JOBS_FILE` 用于测试隔离。

---

## 11. 环境变量与运维开关

| 变量 | 作用 | 默认 |
| --- | --- | --- |
| `DSH_CODEWIKI_JOBS_FILE` | job 现场路径 | `os.tmpdir()/dsh-codewiki-jobs.json` |
| `DSH_CODEWIKI_REPOS_FILE` | 已知仓库清单路径 | 由 `JOBS_FILE` 推导 |
| `DSH_CODEWIKI_TICK_MS` | 编排节拍 | `10000`（下限 250） |
| `DSH_CODEWIKI_AUTO_SCAN_MS` | 自动调度心跳 | `60000`（下限 100） |
| `DSH_CODEWIKI_ORPHAN_TAKEOVER_MS` | 孤儿任务接管阈值 | `300000`（下限 60000） |
| `DSH_CODEWIKI_NATIVE_RECORD_DIR` | 原生更新记录目录 | `os.tmpdir()/dsh-codewiki-native-records` |
| `DSH_CODEWIKI_NATIVE_RAW_TREE_DIR` | 引擎原始树留档根 | `os.tmpdir()/dsh-codewiki-native-raw` |
| `DSH_CODEWIKI_LOG_DIR` | 引擎日志目录 | `os.tmpdir()/dsh-codewiki-logs` |
| `DSH_CODEWIKI_LOG_MAX_BYTES` | 单任务日志上限 | `2MB`（下限 64KB） |
| `DSH_CODEWIKI_SOURCE_PROBE_EMPTY_TTL_MS` | 「无源码」判定缓存 | `60000` |
| `DSH_CODEWIKI_PYTHON` | 原生引擎解释器 | `python` |

`MAX_JOBS_KEPT = 30`：job 历史上限，超出截断。启动时还有两次一次性清理——Temp 沙箱里的终态任务、以及 worktree / 空壳目录上的历史任务（同时 `forgetRepo` 摘出已知仓库清单）。

---

## 12. 相关页面

- 前端面板与设置表单：[client_ui](client_ui.md)
- job 持久化、跨实例合并、日志与更新记录：[job_management](job_management.md)
- 原生引擎裁决链、进程管理与状态快照：[engine_runtime](../engine_runtime_and_platform_foundation/engine_runtime.md)
- 模型桥与 OpenAI 兼容端点：[engine_llm_bridges](../engine_runtime_and_platform_foundation/engine_llm_bridges.md)
- 跨轮受管状态与 workspace 快照：[engine_runtime_state](../engine_runtime_and_platform_foundation/engine_runtime/engine_runtime_state.md)
- 变更采集与 git 路径处理：[change_tracking](../documentation_analysis_and_planning/change_tracking.md)
- 质量门、落地器与映射：[engine_planning](../documentation_analysis_and_planning/engine_planning.md)
- `package.json` 与 `cordis.patch.yml` 的安装/配置方式：[build_and_config](../engine_runtime_and_platform_foundation/build_and_config.md)
