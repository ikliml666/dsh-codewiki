# 任务管理与持久化基础

## 简介

`job_management` 是 dsh-codewiki 插件中「作业（job）现场的持久化、可观测性与终态判定」基础层。它本身不负责推进编译流程，而是给出三块被上层 `JobService` 反复调用的能力：

- **`lib/job-logs.js`**：把引擎事件以 NDJSON（每行一条）落到仓库外的临时目录，为长任务提供「进程死掉后仍然活着」的黑匣子。
- **`lib/job-store.js`**：`jobs.json` 的原子读写、损坏检测、跨进程 tick 锁；以及多实例现场合并、所有权判定、幂等查找、原生通道重放裁决。
- **`lib/update-record.js`**：把一次编译的变更集、更新计划与逐篇结果收成可机读记录，判定终态（`done`/`partial`/`failed`/`cancelled`）以及能否推进编译基线。

这三者都是「可测的纯函数/小 IO 助手」，刻意从主入口中抽出：作业状态是**跨进程现场**，若与 `tick` 的业务推进缠在一起，任何语义都只能靠「起两个真宿主」来验证。模块本身位于 [用户界面与作业编排](../user_interface_and_job_orchestration.md) 之下，服务于同级的 [插件入口 / JobService](plugin_entry.md) 与 [面板 UI](client_ui.md)。

> 版本与运行约束见仓库根 `package.json`（插件 `0.20.6`，Node `>=24.9.0`，dsh `>=0.2.0-rc.0`）；配置默认值见仓库根 `cordis.patch.yml`。

---

## 一、架构总览

```mermaid
flowchart TB
    subgraph UI["展示层"]
        Panel["面板 UI<br/>client.js"]
        Progress["codewiki_progress 工具"]
    end

    subgraph Orchestration["编排层 - JobService"]
        Service["createJobService<br/>index.js"]
        Tick["tick 循环"]
        Summary["jobSummary / progressView"]
    end

    subgraph JM["job_management 本模块"]
        Logs["job-logs.js<br/>appendLog/readLogTail/logStats"]
        Store["job-store.js<br/>createJobsStore / 合并 / 所有权 / 重放"]
        Record["update-record.js<br/>judgeOutcome / buildUpdateRecord"]
    end

    subgraph External["外部依赖"]
        Engine["原生引擎通道<br/>native-run.js"]
        Change["变更集与计划<br/>change-set / engine-planning"]
        Gate["质量闸门<br/>quality-gate.js"]
    end

    Panel --> Service
    Progress --> Summary
    Service --> Tick
    Tick --> Store
    Tick --> Logs
    Tick --> Record
    Tick --> Engine
    Record --> Change
    Record --> Gate
    Summary --> Logs
    Store --> Disk[("jobs.json + .lock + .corrupt 标记")]
    Logs --> DiskLog[("临时目录 NDJSON 日志")]
    Record --> DiskRec[("update-record.json")]
```

三个组件在职责上严格分层：

| 组件 | 关注点 | 是否跨进程 | 落盘位置 |
| --- | --- | --- | --- |
| `job-logs.js` | 事件留痕、事后复盘 | 只读共享（多实例可追加同一文件） | `os.tmpdir()/dsh-codewiki-logs/<jobId>.ndjson` |
| `job-store.js` | 作业现场、幂等、所有权、重放裁决 | 是（同一 `jobs.json` 多实例共享） | `jobs.json`（路径由上层注入） |
| `update-record.js` | 单次编译的「做了什么、为什么、是否完整」 | 否（每次编译一份） | `.codewiki/temp/update-record.json` 或仓库外记账目录 |

---

## 二、依赖与被调用关系

```mermaid
flowchart LR
    subgraph Callers["调用方"]
        A1["apply / autoScan"]
        A2["submitJob / tickNative"]
        A3["cancel / list"]
        A4["GET /api/codewiki/logs"]
        A5["finishJob / saveRecord"]
    end

    A1 -->|"findActiveJob / reassignSession"| S["job-store"]
    A2 -->|"snapshotNativeRun / planNativeReplay"| S
    A2 -->|"appendLog / recordNativeLog"| L["job-logs"]
    A3 -->|"createJobsStore / heartbeat / adoptOrphan"| S
    A3 -->|"readLogTail / logStats"| L
    A4 -->|"readLogTail / logStats"| L
    A5 -->|"judgeOutcome / buildUpdateRecord / saveUpdateRecord"| R["update-record"]

    S -->|"isTerminalStage"| S
    R -->|"isTerminalStage"| R

    S -.->|"TERMINAL_STAGES"| R
```

- `index.js` 顶部直接 `import` 本模块的全部公开函数（见 `createJobsStore`、`mergeJobLists`、`findActiveJob`、`planForeignJob`、`snapshotNativeRun`、`planNativeReplay`、`appendLog`、`buildUpdateRecord` 等）。
- `job-store.js` 与 `update-record.js` **各自**维护一份 `isTerminalStage`：前者导出 `TERMINAL_STAGES`（数组，含 `queued/submitting` 之外的四个终态），后者导出 `TERMINAL`（`Set`）。二者语义一致但刻意不互相依赖，保持模块独立可测。
- `normKey` 与上层 `index.js` 的 `normPathKey` 同语义（去尾分隔符 + 归一化，win32 折叠大小写），此处独立一份以避免反向依赖。

相关模块文档：
- 变更集采集：[变更跟踪](../documentation_analysis_and_planning/change_tracking.md)
- 更新计划的产出与质量闸门：[引擎规划](../documentation_analysis_and_planning/engine_planning.md)、[质量闸门](../documentation_analysis_and_planning/engine_planning/engine_planning_quality_gate.md)
- 原生引擎执行与进程树终止：[原生运行](../engine_runtime_and_platform_foundation/engine_runtime/engine_runtime_execution/engine_runtime_execution_native_run.md)

---

## 三、job-logs.js：引擎事件日志

### 3.1 为什么必须落盘

旧实现只把引擎日志留在 `job.nativeLogs` 的最近 20 条里——纯内存、不序列化、不进 `jobSummary`。真机上一次 99 分钟的编译结束后，能查到的只有最后 3 分钟（20 条桥请求），前面 96 分钟无从追查；宿主重启或任务被 `MAX_JOBS_KEPT` 截断时更是全部消失。日志是事后解释「为什么慢、为什么 partial」的唯一依据，必须在进程死掉之后还活着。

日志放在仓库外（与原生更新记录同源理由）：`.codewiki/` 里多一个日志文件就会变成「提交之后产生的未跟踪文件」，每轮都脏工作区。

### 3.2 关键常量与路径

| 名称 | 默认值 | 说明 |
| --- | --- | --- |
| `LOG_ROOT` | `process.env.DSH_CODEWIKI_LOG_DIR` 或 `os.tmpdir()/dsh-codewiki-logs` | 日志根目录，可用环境变量改写 |
| `MAX_LOG_BYTES` | `max(64KB, DSH_CODEWIKI_LOG_MAX_BYTES 或 2MB)` | 单任务日志上限，超过丢弃前一半 |
| `logFileOf(jobId)` | `<LOG_ROOT>/<jobId>.ndjson` | `jobId` 中非 `[\\w.-]` 字符被替换为 `_` |

### 3.3 核心函数

- **`appendLog(jobId, entry)`**：`mkdirSync` 后追加一行序列化 JSON，随后按需裁剪；成功返回 `true`，写失败返回 `false` 而**不抛**（观测不能打断编译），但调用方必须把失败如实报出去（`job.logError`），不许静默。
- **`serialize(jobId, entry)`**：固定字段 `at`/`jobId`/`phase`/`kind`，再展开 `entry`，压缩成一行，避免同一文件出现多种形状。
- **`trimIfNeeded(file)`**：超过 `MAX_LOG_BYTES` 时保留最近一半行。一次 28 篇文章的编译约产生数百到数千条事件，2MB 足够覆盖又不让临时目录失控。
- **`readLogTail(jobId, limit=200)`**：读回最近 N 条（`n` 被夹在 `1..5000`）；坏行跳过——日志被外部改动或不完整写入时，能读多少给多少比抛错更有用。
- **`logStats(jobId)`**：返回 `{ path, bytes, updatedAt }`，不存在时返回 `bytes: 0, updatedAt: null`。

### 3.4 写入与读取流程

```mermaid
sequenceDiagram
    participant E as 引擎 onLog/onProgress
    participant J as JobService.recordNativeLog
    participant L as job-logs.appendLog
    participant F as NDJSON 文件
    participant P as 面板 /logs 端点

    E->>J: 事件 entry
    J->>J: job.nativeLogs 保留最近 40 条
    J->>L: appendLog(jobId, item)
    L->>L: mkdirSync(LOG_ROOT)
    L->>F: appendFileSync(serialize(...))
    L->>L: trimIfNeeded 超限裁剪前半
    L-->>J: true 或 false
    alt 写入失败
        J->>J: 设置 job.logError 并 note
    else 写入成功
        J->>J: 清除 job.logError
    end
    P->>L: readLogTail(jobId, limit) + logStats
    L-->>P: 最近 N 条 + 文件统计
```

`jobSummary` 同时给出 `nativeLogs`（最近 40 条即时展示）、`logFile`（仅 `channel === 'native'`）、`logError`，完整日志由 `GET /api/codewiki/logs?jobId=&limit=` 按需翻取；没有这个端点，排查者只能手工去临时目录找文件。

---

## 四、job-store.js：持久化与跨实例协调

这是本模块最大的一块，文件头注释明确了「只保留三件事，并且全部做成纯函数/小类」。

### 4.1 硬不变量

| 不变量 | 内容 | 违反的后果（历史事故） |
| --- | --- | --- |
| A | `jobs.json` 永远只由「写临时文件 + fsync + rename」替换 | 旧实现直接 `writeFileSync` 覆盖，写一半崩溃得到截断 JSON，`loadJobs` 的 `catch` 把它读成「没有任务」，同一仓库被重复提交、两个引擎同时写 |
| B | 读不出来时不允许当成「没有活动任务」；调用方必须能区分 `ok`/`missing`/`corrupt`/`unreadable`，幂等只在 `ok\|missing` 上成立（fail-closed） | 把损坏当空会重复执行同一仓库 |
| C | 敏感凭证与函数值不得进 `jobs.json` | `JSON.stringify` 对函数静默丢弃，`llm` 等执行期依赖会悄悄消失；凭证落盘即泄密 |
| D | 取消是终态：任何重放裁决都必须先看 `cancelRequested`，绝不复活血 | 被取消的任务被当成可续跑重新提交 |

### 4.2 序列化闸门

`JOBS_SCHEMA = 2`；`JobsStoreError` 带 `code`/`path`/`detail`。`serializeJobs(payload)` 用 `JSON.stringify` 的 replacer 主动拦截两类值：

- **函数值**：抛 `job-serialize-function` 错误，提示执行期依赖应由新宿主按当前配置重建，不进快照。
- **疑似凭证字段**：正则 `SECRET_KEY_RE = /api[-_]?key|secret|passw|authorization|private[-_]?key|(^|[-_])token$/i` 命中即抛 `job-secret-field`。放宽到「包含」是因为真实事故里的键名是 `CODEWIKI_API_KEY` 这类环境变量名。不收 `maxTokens`/`outputTokens` 这类计数——它们不含凭证且是面板要用的。

### 4.3 磁盘层：`createJobsStore({ file, maxKept=30, instanceTag='svc' })`

返回 `{ file, lockFile, instanceTag, load, loadForIdempotency, save, writeAtomic, acquireTickLock, releaseTickLock }`。

**读状态机（`load`）**：

```mermaid
stateDiagram-v2
    [*] --> TryRead
    TryRead --> Ok: JSON 合法且 jobs 是数组
    TryRead --> Missing: ENOENT 且无 corrupt 标记
    TryRead --> Corrupt: ENOENT 且有 corrupt 标记
    TryRead --> Unreadable: 权限或 I/O 错误
    TryRead --> Corrupt: JSON 解析失败 / jobs 字段非法
    Corrupt --> Quarantine: 改名到 file.corrupt-<ts> 并写 .corrupt 标记
    Quarantine --> Corrupt
    Ok --> [*]
    Missing --> [*]
    Unreadable --> [*]
```

- `missing` 是「全新机器」，可当空；`corrupt` 与 `unreadable` 必须让幂等判定 fail-closed。
- `quarantine(detail)` 把坏文件**改名保留证据**而不是删掉（面板/人需要看到「上一版坏在哪」），并写 `${file}.corrupt` 标记；主路径空了之后若把 ENOENT 一律当 missing，幂等判定就会 fail-open。
- `loadForIdempotency()` 返回 `{ ...snap, safe: state === 'ok' || state === 'missing' }`；这是调用方必须自己接的一步——拒绝提交要报错给用户，而「报什么错」属于 `JobService`。

**写流程（`save` → `writeAtomic`）**：

1. 截取最近 `maxKept` 条；`JSON.stringify({ schema, savedAt, jobs }, null, 2)`。
2. 临时文件必须与目标**同目录同卷**（跨卷 `rename` 退化为复制，失去原子性）：`.<basename>.tmp-<pid>-<random>`。
3. 先 `writeFileSync`，再 `fsyncSync(fd)`，最后 `renameSync(tmp, file)`；顺序反了，断电后目标可能指向「长度已知但内容空洞」的文件。
4. Windows 上 `rename` 会因目标被短暂占用（另一实例正在 `readFileSync`）而 `EPERM`/`EBUSY`，按 `RENAME_RETRY_MS = [10,30,60,100]` 退避重试 4 次，仍失败抛 `jobs-rename`。
5. 成功替换后清除 `.corrupt` 标记——一次成功写入证明现场恢复正常。

**跨进程 tick 锁**：

- `acquireTickLock({ staleMs=60000 })`：用 `flag: 'wx'` 抢 `${file}.lock`，内容带 `process.pid|instanceTag|Date.now()`；锁年龄只用真实时钟 `Date.now() - st.mtimeMs`，避免合成 `now` 与文件系统 mtime 混用把崩溃锁读成「活的」。超时强删后重抢一次，抢不到说明别的实例已抢到。
- `releaseTickLock(token)`：释放时校验归属，`cur !== token` 就不删——绝不删掉「已被别的实例接管」的锁（旧实现无条件 `unlink`，两个实例交错时同时推进同一 job）。

### 4.4 现场合并 / 幂等 / 所有权

```mermaid
flowchart TD
    A[job 输入] --> B{"owner 为空?"}
    B -->|是| LEG["LEGACY 任意实例可接续"]
    B -->|否| C{"owner == instanceId?"}
    C -->|是| MINE["MINE"]
    C -->|否| D{"lastSeenAt 有效?"}
    D -->|否| LEG
    D -->|是| E{"now - last <= orphanTakeoverMs?"}
    E -->|是| LIVE["LIVE_OTHER 保留"]
    E -->|否| F{"stage 属于 NO_EXECUTOR_STAGES?"}
    F -->|是| IDLE["IDLE_NO_EXECUTOR"]
    F -->|否| ORPH["ORPHAN 可接管"]
```

`OWNERSHIP` 含 `mine`/`legacy`/`live-other`/`idle-no-executor`/`orphan`；`FOREIGN_ACTION` 含 `leave`/`adopt`/`void`。`planForeignJob(job, { instanceId, now, orphanTakeoverMs })` 的裁决：

| 所有权 | 阶段 | 动作 | 理由 |
| --- | --- | --- | --- |
| `mine` / `live-other` | 任意 | `leave` | 本实例或对方正在推进 |
| `idle-no-executor` / `orphan` / `legacy` | `submitting` | `void` | 提交未完成（还没过凭证校验），没有可续状态 |
| 同上 | `queued` 且 `auto === true` | `void` | 自动调度遗留的排队项，下一轮扫描会重新提交 |
| 同上 | 其它 | `adopt` | 接管后按原阶段继续 |

`NO_EXECUTOR_STAGES = ['queued','submitting']`：这些阶段不持有在飞请求，超时只意味着没人推进，绝不等于「原生执行器丢失」。旧实现把这类 job 按孤儿接管并直接判失败，会把正常排队项写成失败；而一律 `continue` 又会让宿主重启前提交的排队项永久卡在 `queued`（既占闸门窗口，又让同仓幂等一直命中它，用户连重试都做不到）。

其它关键函数：

- **`lastSeenAt(job)`**：`heartbeatAt`/`updatedAt`/`createdAt` 的 `max`（而非第一个存在的），因为 `mergeJobLists` 会用磁盘版本整体替换内存版本，两组时间戳可能不同步。
- **`HEARTBEAT_MS = 30000`**；`heartbeat(job, { instanceId, everyMs })` 仅对本实例拥有的任务按节流刷新 `heartbeatAt`/`updatedAt`，让长批次/等引擎时不被别的实例判成孤儿（`jobs.json` 是整文件重写，不必每 tick 都写）。
- **`adoptOrphan(job, { instanceId })`**：刷新 `owner`/`ownerAdoptedAt`/`heartbeatAt`/`updatedAt`。
- **`findActiveJob(jobs, cwd, { keyOf })`**：同仓只返回一个活动任务，取**最新**而非最早——历史遗留可能让同一仓库挂多条活动记录，该恢复的是最近那次提交。
- **`reassignSession(job, sessionId)`**：同仓被另一个会话再次提交时，把记账指向新会话，`sessionOwnerHistory` 保留最近 10 条归属历史。
- **`mergeJobLists({ mine, disk, dirtyIds })`**：磁盘覆盖内存只有两个条件——本实例没改过（`dirtyIds` 不含）且磁盘版本 `updatedAt` 更新；否则慢 tick 会用过期快照把对方的 `note`/`batchRef` 洗掉。

### 4.5 原生通道重放

`snapshotNativeRun(job, { channel, attempt, docsDir, moduleConcurrency, rawTreeRoot, now })` 产出 `NATIVE_SNAPSHOT_VERSION = 1` 的可序列化快照，**只收下次还能原样再下发的执行配置**：`channel.python`/`entry`/`timeoutMs`/`scope`，以及 `scope`/`kind`/`language`/`moduleConcurrency`/`rawTreeRoot`/`docsDir`/`attempt`/`capturedAt`。明确**不收** `llm` 服务、bridge（随机端口 + 占位 key）、`onProgress`/`onLog` 回调、任何 provider 凭证——它们属于「当前宿主」，重启后必须重建，持久化只会留下过期指针或泄密面。

`planNativeReplay(job, { maxAttempts = 3, exists })` 的裁决链：

```mermaid
flowchart TD
    A[planNativeReplay] --> B{"终态?"}
    B -->|是| R1["不可重放: 任务已是终态"]
    B -->|否| C{"cancelRequested?"}
    C -->|是| R2["不可重放: 已请求取消, 不复活"]
    C -->|否| D{"nativeChannel 有 python 与 entry?"}
    D -->|否| R3["不可重放: 缺引擎快照, 请重新提交"]
    D -->|是| E{"attempt >= maxAttempts?"}
    E -->|是| R4["不可重放: 连续中断到顶, 停止重跑"]
    E -->|否| F["可重放: attempt+1, resumeDocsDir 视存在与否"]
```

旧行为（`nativeStarted === true` 且内存里没有执行器 → 直接 `failed`）把「执行器丢了」误当成「这轮编译不可续」；实际上原生通道的全部输入都在 job 上，重启后完全可重放。三条刹车：取消（终态）、尝试次数到顶（宿主崩溃循环不能无限烧全量编译）、终态。`resumeDocsDir` 只在旧 `docsDir` 仍存在时给出——宿主强杀不会执行 `startNativeRun` 的 `finally`，临时目录里保留的是引擎已提交的叶子终态，重放时只补水缺失状态，不覆盖它。

---

## 五、update-record.js：更新记录与终态判定

### 5.1 目的

编译结束只留 `writtenCount`/`failedCount` 两个数字，job 文件里塞的是整张图与任务快照，于是「为什么这篇没重写」「哪几个变更没人管」事后无法复盘，面板也只能显示一句「完成」——而实际上可能 1 篇成功、19 篇失败。本模块把一次编译收成版本化记录（`UPDATE_RECORD_VERSION = 1`，默认相对路径 `UPDATE_RECORD_REL = 'temp/update-record.json'`），明确回答「能不能推进编译基线」。

### 5.2 终态语义

`TERMINAL = new Set(['done','partial','failed','cancelled'])`；`isTerminalStage(stage)` 供上层与 `job-store` 各自使用。

| 终态 | 含义 | 能否推进基线 |
| --- | --- | --- |
| `done` | 完整成功：计划内必需文章全部写好、变更全部有归属、质量闸门全过 | 是 |
| `partial` | 部分完成：已成功的文章可入库，但「全部已消化」不成立 | 否 |
| `failed` | 失败：没有可交付成果（0 篇成功，或硬性前置条件缺失） | 否 |
| `cancelled` | 已取消 | 否 |

### 5.3 `judgeOutcome({ plan, results, options })`

返回 `{ outcome, blockers, canAdvanceBaseline, writtenCount, failedCount }`。`options` 含 `expectedNames`（full 编译没有 plan，用它判缺页）、`qualityIssues`、`indexOk`、`cancelled`、`extraBlockers`。阻塞来源共六类：

```mermaid
flowchart LR
    R[逐篇结果 + 计划] --> J{judgeOutcome}
    B1["1 计划内缺页<br/>missing-article"] --> J
    B2["2 逐篇失败<br/>article-failed"] --> J
    B3["3 未归属源码变更<br/>unmapped-changes"] --> J
    B4["4 缺 source_files<br/>missing-sources"] --> J
    B5["5 质量闸门<br/>quality"] --> J
    B6["6 索引/入口 + extraBlockers<br/>index / extra"] --> J
    J --> O["outcome: done / partial / failed / cancelled"]
    J --> C["canAdvanceBaseline"]
```

- 缺页（要求写但没写）与失败分开记，因为处置不同。
- `unmapped` 只算源码变更：`unmappedSourceChanges` 或过滤掉 `.md` 后的 `unmappedChanges`。非源码文件（README/CodeWiki.md/CHANGELOG）没被任何文章引用是常态，混进来会让正常增量永远落 `partial`。
- `nothingDelivered = writtenCount === 0 && (failed 或 missing 或 blockers)` 才判 `failed`；写成了一部分就是 `partial`——「部分完成」不等于失败，也不等于 `done`。
- `canAdvanceBaseline` 的判据写成显式形式 `outcome === 'done' || (outcome === 'partial' && writtenCount > 0 && blockers.length === 0)`。源码注释记录了实测结论：当前 `partial` 必然至少带一条 blocker（六类来源每个都会 `push blocker`），因此 `partial` 分支目前不可达，行为与旧的 `done`-only 一致；写全是为了区分「done-only」与「有成果且无硬缺陷」两种语义，并让将来放宽 blocker 规则时自动生效。此处刻意比 `native-run.js`/`quality-gate.js` 更严——一旦放宽就会把未消化的变化记成已消化，下一轮不再触发更新，wiki 会静默落后于代码。

### 5.4 记录组装与落盘

`buildUpdateRecord({ jobId, scope, changeSet, plan, results, outcome, wikiPath, qualityIssues, notes, startedAt, finishedAt })` 产出可序列化记录，job 里只存路径与摘要，不塞整图。记录包含：

- `baseCommit`/`headCommit` 与 `changeSet.counts`（committed/staged/unstaged/untracked/deleted/renamed/ignored）及 `sourceChanges`；
- `plan` 的摘要、计数、变更组件分类，以及**每个 action 都带 `reason`**（「可复盘」的最低要求）、`unmappedChanges`、`routedTo`、`missingSources`、`warnings`；
- `results`（`name`/`ok`/`stopReason`/截断到 300 字的 `error`）、`qualityIssues`、`outcome`/`blockers`/`canAdvanceBaseline`/`writtenCount`/`failedCount`、`notes`（最近 20 条）、`wikiPath`。

`recordPath(wikiPath)` = `path.join(wikiPath, 'temp', 'update-record.json')`；`saveUpdateRecord(wikiPath, record, fsImpl)` 建目录后写盘，失败返回 `{ ok:false, reason }` 而不抛。`describeOutcome(outcome, blockers)` 给出面板/工具文案，`done`/`partial`/`failed` 三态必须一眼能分（如 `部分完成（N 项未满足：…）`）。

上层 `saveRecord(job, judged, { outDir })` 有一个重要例外：**原生通道把记录写到仓库外的记账目录**（`outDir`），因为原生通道的提交发生在落地器内部，此时再往 `.codewiki/temp/` 写必然晚于提交，每轮都会留下未跟踪的 `?? .codewiki/temp/update-record.json`。

---

## 六、端到端数据流

```mermaid
flowchart TB
    Submit["提交编译 generateDef.execute"] --> Idem["findActiveJob 幂等查找"]
    Idem --> Lock["acquireTickLock 跨进程互斥"]
    Lock --> Merge["mergeFromDisk + loadForIdempotency"]
    Merge --> Own{"planForeignJob 所有权裁决"}
    Own -->|void/adopt/leave| Advance["tick 推进"]
    Advance --> Stage["setStage + heartbeat + touch"]
    Stage --> Native["tickNative / snapshotNativeRun"]
    Native --> Replay{"nativeStarted? planNativeReplay"}
    Replay -->|重放| Run["startNativeRun 起长任务"]
    Replay -->|失败| Fail["fail 终态"]
    Run --> Logs2["appendLog 逐事件落盘"]
    Run --> Result["nativeResults 收割"]
    Result --> Judge["judgeOutcome / buildUpdateRecord"]
    Judge --> Save["saveRecord 仓库外记账"]
    Judge --> Finish["finishJob done/partial/failed"]
    Stage --> Summary2["jobSummary 投影给面板"]
    Logs2 --> LogsAPI["GET /api/codewiki/logs"]
    Summary2 --> UI["面板 2s 轮询"]
```

关键流程要点：

1. **提交**阶段用 `findActiveJob` 保证同仓只有一个活动任务，并用 `loadForIdempotency().safe` 做 fail-closed 闸门。
2. **推进**阶段先抢 tick 锁，再 `mergeJobLists` 合并磁盘现场、`syncCancelFlags` 拾取跨实例取消标记，然后对非终态任务按心跳刷新。
3. **原生执行**是一次长任务，`tickNative` 把「启动 → 等结果 → 收割」三段分开；结果 `null` 表示执行器已自行 fail，收割方只看「有没有结果」。
4. **取消**是终态且不复活：`tick` 面对 `cancelRequested` 时，若原生结果已落地或执行器已结束，交由 `tickNative` 按真实结果收尾（不丢弃已落盘产物）；若执行器仍在跑则 `abort()` 终止进程树并把终态交给真实结果；否则直接落 `cancelled`，`canAdvanceBaseline` 恒为 `false`。
5. **终态**由 `finishJob` / `judgeOutcome` 统一裁决，报告给面板与 `codewiki_progress` 共用同一份 `jobSummary`。

---

## 七、与上层模块的契约

- **插件入口 / JobService**：`apply` 里 `createJobService` → `service.start()`，通过 `ctx.effect` 注册 `service.stop()` 作为 disposer；`autoScan` 每 60s 心跳提交 `scope=auto` 任务；`list()` 先 `mergeFromDisk()` 再映射 `jobSummary`；`cancel(jobId)` 先 `mergeFromDisk()` 再设 `cancelRequested`。详见 [插件入口 / JobService](plugin_entry.md)。
- **面板 UI**：`jobSummary` 提供 `taskList`（已结算在前、pending 在后）、`batchProgress`、`nativeStage`/`nativeStageTimings`/`nativePercent`、`nativeResult`（已裁剪，`gate.articles` 与 `incremental.hydrated` 等大结构不下发）、`nativeLogs`/`logFile`/`logError`。`progressView` 由 `taskList` 中 `done` 占比算出 `progress`。详见 [面板 UI](client_ui.md)。
- **原生引擎通道**：`runNativeJob` 的裁决链不在本模块也不在 `tick` 里重写；本模块只提供快照、重放裁决与日志存储。详见 [原生运行](../engine_runtime_and_platform_foundation/engine_runtime/engine_runtime_execution/engine_runtime_execution_native_run.md)。
- **计划与变更**：`judgeOutcome` 读取的 `plan.requiredNames`/`actions`/`unmappedSourceChanges` 由引擎规划阶段产出；质量闸门问题经 `qualityIssues` 注入。详见 [引擎规划](../documentation_analysis_and_planning/engine_planning.md) 与 [质量闸门](../documentation_analysis_and_planning/engine_planning/engine_planning_quality_gate.md)。

---

## 八、配置与排错参考

| 环境变量 / 配置 | 作用 | 相关文件 |
| --- | --- | --- |
| `DSH_CODEWIKI_LOG_DIR` | 覆盖日志根目录 | `lib/job-logs.js` |
| `DSH_CODEWIKI_LOG_MAX_BYTES` | 单任务日志上限（最小 64KB） | `lib/job-logs.js` |
| `DSH_CODEWIKI_AUTO_SCAN_MS` | 自动扫描周期（默认 60000ms） | `index.js` |
| `maxKept`（`createJobsStore`） | `jobs.json` 保留最近多少条任务（默认 30） | `lib/job-store.js` |
| `instanceTag`（`createJobsStore`） | 锁归属标记（默认 `svc`） | `lib/job-store.js` |
| `orphanTakeoverMs`（`planForeignJob`） | 孤儿接管阈值，上层默认 5 分钟 | `index.js` / `lib/job-store.js` |
| `staleMs`（`acquireTickLock`） | tick 锁超时（默认 60000ms） | `lib/job-store.js` |
| `maxAttempts`（`planNativeReplay`） | 原生重跑上限（默认 3） | `lib/job-store.js` |
| `nativeEnginePython` / `DSH_CODEWIKI_PYTHON` | 原生引擎解释器，环境不闭合以 `engine-deps` 明确失败 | 仓库根 `cordis.patch.yml`、`tools/fsoft-engine/setup-env.sh` |

排错入口：

- 看不到日志 → 查 `job.logError` 与 `GET /api/codewiki/logs` 的 `stats.path`；确认宿主临时目录权限与 `DSH_CODEWIKI_LOG_DIR`。
- 同仓被重复提交 → 查 `.corrupt` 标记与 `loadForIdempotency().state`；`corrupt`/`unreadable` 是 fail-closed 的正确表现，需人工修复 `jobs.json` 或等待一次成功写入清标记。
- 排队任务卡住 → 查 `planForeignJob` 的 `void`/`adopt` note；`submitting`/自动 `queued` 遗留项会被作废，手动 `queued` 会被接管。
- 终态误判 → 用 `describeOutcome` 与 `updateRecord.blockers` 定位六类阻塞；注意 `judgeOutcome` 的基线判据刻意严格。

设计取舍的完整背景写在三个源文件头部注释中，维护时应与本文同步阅读。
