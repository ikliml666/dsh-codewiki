---
title: 任务持久化与引擎事件日志
type: module
source_files:
  - lib/job-logs.js
  - lib/job-store.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_production_workflow/Documentation_state,_change_tracking,_and_job_persistence/Documentation_state,_change_tracking,_and_job_persistence_job_persistence_and_logs.md
---
# 任务持久化与引擎事件日志

本模块把 `JobService` 的**跨进程任务现场**与**引擎事件日志**从 `index.js` 中剥离为两个可独立测试的底层模块：

- `lib/job-store.js`：作业状态文件 `jobs.json` 的序列化闸门、原子读写、损坏隔离、跨进程 tick 锁、多实例现场合并、同仓幂等与所有权裁决、原生通道重放快照。
- `lib/job-logs.js`：按任务一个文件的 NDJSON 引擎事件日志，负责追加、裁剪、尾部读取与统计。

两者共同的设计约束是**状态必须活在宿主进程之外，并且绝不污染被编译仓库的工作区**：`jobs.json` 与 `.ndjson` 都落在系统临时目录（仓库外），与原生更新记录同源理由——一旦在 `.codewiki/` 里多出一个文件，自动提交之后就会变成「提交之后产生的未跟踪文件」，每轮编译都脏工作区。相关上层调度与终态语义见 [Extension_entry_point_and_job_controls.md](extension-entry-point-and-job-controls.md) 与 [Documentation_state,_change_tracking,_and_job_persistence.md](documentation-state-change-tracking-and-job-persistence.md)。

## 1. 架构与组件关系

```mermaid
flowchart TB
  subgraph Host["宿主进程 / 多实例"]
    JS["index.js::createJobService<br/>submit / tick / flush / cancel"]
    SUM["index.js::jobSummary<br/>nativeLogBrief / tpsSamples"]
    WS["index.js::installWebServer<br/>/api/codewiki/jobs, /api/codewiki/logs"]
    PRG["index.js::progressToolDefinition<br/>codewiki_progress"]
    UI["client.js::CodewikiPanel<br/>engineLogBlock"]
  end

  subgraph Store["lib/job-store.js"]
    SER["serializeJobs<br/>函数值与凭证闸门"]
    IO["createJobsStore<br/>load / loadIfChanged / loadForIdempotency<br/>save / writeAtomic / quarantine"]
    LCK["acquireTickLock / releaseTickLock"]
    MERGE["mergeJobLists / findActiveJob<br/>classifyOwnership / planForeignJob<br/>heartbeat / adoptOrphan / reassignSession"]
    REPLAY["snapshotNativeRun / planNativeReplay"]
  end

  subgraph Logs["lib/job-logs.js"]
    APP["logFileOf / serialize / appendLog / trimIfNeeded"]
    TAIL["readLogTail / logStats"]
  end

  subgraph Engine["原生引擎执行链"]
    RUN["lib/engine/native-run.js::runNativeJob"]
    CLI["lib/engine/client.js::runEngine"]
    BRG["lib/engine/llm-bridge.js::startLlmBridge"]
  end

  subgraph Disk["仓库外临时目录 os.tmpdir()"]
    JF["dsh-codewiki-jobs.json<br/>schema=2, maxKept=30"]
    LF["jobs.json.lock / jobs.json.corrupt"]
    ND["dsh-codewiki-logs/jobId.ndjson"]
  end

  JS --> SER --> IO
  JS --> LCK
  JS --> MERGE
  JS --> REPLAY
  JS --> APP
  IO <--> JF
  IO <--> LF
  LCK <--> LF
  APP --> TAIL
  APP --> ND
  RUN -->|onProgress / onLog| JS
  CLI -->|stderr / terminate| RUN
  BRG -->|bridge 请求日志| RUN
  SUM -->|nativeLogs 40 条 + logFile| WS
  SUM --> PRG
  WS --> UI
  TAIL --> WS
```

两条持久化通道职责不同，不可互相替代：

| 维度 | `lib/job-store.js`（`jobs.json`） | `lib/job-logs.js`（`<jobId>.ndjson`） |
| --- | --- | --- |
| 粒度 | 全部任务共享一份整文件快照 | 一个任务一个文件 |
| 写入方式 | 临时文件 + `fsync` + `rename` 原子替换 | `appendFileSync` 追加单行 JSON |
| 容量控制 | `maxKept` 条（默认 30） | `MAX_LOG_BYTES`（默认 2MB，超限丢前一半） |
| 失败语义 | 显式抛 `JobsStoreError`，上层 fail-closed | 返回 `false` 不抛，但写入 `job.logError` 如实上报 |
| 主要消费者 | `JobService` 幂等、面板 `2s` 轮询、`codewiki_progress` | `/api/codewiki/logs` 按需翻全量、事后解释「为什么慢/为什么 partial」 |
| 默认路径 | `%TEMP%/dsh-codewiki-jobs.json` | `%TEMP%/dsh-codewiki-logs/<jobId>.ndjson` |

## 2. `lib/job-store.js`：作业现场持久化

### 2.1 四条硬不变量

源码注释明确列出了本层的硬不变量，理解它们是看懂所有分支的前提：

- **A. `jobs.json` 只能由「写临时文件 + `fsync` + `rename`」替换。** 旧实现直接 `writeFileSync` 覆盖，写一半崩溃就得到截断的 JSON，而 `loadJobs` 的 `catch` 把它读成「没有任务」，于是同一仓库被重复提交、两个引擎同时往同一个仓库写。
- **B. 读不出来时不允许当成「没有活动任务」。** 调用方必须能区分 `ok` / `missing` / `corrupt` / `unreadable`，幂等判定只在 `ok|missing` 上成立（fail-closed）。
- **C. 敏感凭证与函数值不得进 `jobs.json`。** `JSON.stringify` 对函数值**静默丢弃**，`llm` 这类执行期依赖会悄悄消失而不报错，因此序列化时主动检测并抛错，让新宿主按当前配置重建执行器。
- **D. 取消是终态。** 任何重放裁决都必须先看 `cancelRequested`，绝不复活血。

### 2.2 序列化闸门与路径身份 `normKey`

`JOBS_SCHEMA = 2`；`JobsStoreError` 携带 `code`、`path`、`detail`，用于让上层区分写入失败、替换失败、锁失败与序列化违规。

`serializeJobs(payload)` 使用 `JSON.stringify` 的 replacer 做两道闸门：

1. 遇到 `typeof value === 'function'` → 抛 `JobsStoreError({ code: 'job-serialize-function' })`，提示执行期依赖由新宿主重建，不进快照。
2. 键名命中 `SECRET_KEY_RE = /api[-_]?key|secret|passw|authorization|private[-_]?key|(^|[-_])token$/i` → 抛 `JobsStoreError({ code: 'job-secret-field' })`。放宽到「包含」是因为真实事故里的键名是 `CODEWIKI_API_KEY` 这类环境变量名（见 `index.js::nativeEnginePlan`）；但 `maxTokens` / `outputTokens` 这类**计数**字段不含凭证，且面板要用，因此不拦。

`normKey(p)` 是路径身份归一化，与 `index.js::normPathKey` 同语义，本模块独立一份以避免反向依赖 `index.js`：先 `path.normalize` 并去掉尾分隔符，只在 `process.platform === 'win32'` 时折叠大小写。POSIX 上 `/home/u/Foo` 与 `/home/u/foo` 是两个不同仓库，无条件 `toLowerCase` 会把其中一条任务的提交吞掉。`findActiveJob(jobs, cwd, { keyOf = normKey })` 基于该 key 实现同仓幂等，并返回**最新**一条非终态任务（历史遗留可能让同一仓库挂着多条活动记录，该恢复的是最近那次提交）。

### 2.3 磁盘层：原子写、损坏隔离与签名缓存

`createJobsStore({ file, maxKept = 30, instanceTag = 'svc' })` 返回一组纯函数/小类方法，全部同步 API（写盘路径上不能 `await`，`tick` 的 `finally` 也要能同步落盘）。它维护三个文件：`file`、`${file}.lock`、`${file}.corrupt`。

`load()` 返回 `{ jobs, state, error? }`，`state` 语义如下：

| `state` | 触发条件 | `safe` | 幂等判定含义 |
| --- | --- | --- | --- |
| `ok` | 文件存在且 `JSON.parse` 成功、`data.jobs` 是数组 | `true` | 读到了完整现场，可断言某仓库无活动任务 |
| `missing` | 主文件 `ENOENT` 且无 `.corrupt` 标记 | `true` | 全新机器，可当空 |
| `corrupt` | JSON 解析失败 / `jobs` 字段缺失或非数组 / 主文件 `ENOENT` 但存在隔离标记 | `false` | 上一版内容已被破坏或隔离，必须 fail-closed |
| `unreadable` | 权限或 I/O 错误（非 `ENOENT`） | `false` | 无法证明现场干净，必须 fail-closed |

`loadForIdempotency()` 是幂等判定的前置闸门，返回 `{ ...snap, safe: snap.state === 'ok' || snap.state === 'missing' }`。它只负责给出「现场是否可信」这一事实，不替调用方决定「拒绝提交要报什么错」——那是 `JobService` 的职责。`index.js` 中 `loadJobs()`（启动时）与 `mergeFromDisk()`（走 `store.loadIfChanged()` 的 `safe` 检查）都对 `!safe` 抛出「CodeWiki 任务现场不可读；为避免重复编译，已拒绝把损坏现场当作空任务」，从而让 `tick` 中止推进。

```mermaid
flowchart TD
  A["loadForIdempotency / load"] --> B{"fs.readFileSync(file)"}
  B -->|"ENOENT"| C{"存在 .corrupt 标记?"}
  C -->|"是"| D["state=corrupt<br/>safe=false<br/>fail-closed"]
  C -->|"否"| E["state=missing<br/>safe=true"]
  B -->|"其它错误"| F["state=unreadable<br/>safe=false"]
  B -->|"成功"| G{"JSON.parse 且 jobs 为数组?"}
  G -->|"否"| H["quarantine:<br/>rename 为 corrupt 时间戳备份<br/>原子写 .corrupt 标记"]
  H --> D
  G -->|"是"| I["state=ok, safe=true"]
```

`quarantine(detail, now)` 把损坏文件改名保留证据（而不是删除），标记文件同样走临时文件 + `rename` 原子落盘，内容是 `{ quarantinedAt, detail, at }`。即使极端断电导致空标记文件，`load()` 的 ENOENT 分支也按「标记文件存在即 fail-closed」处理，不会误报 `missing/safe:true`。一次成功写入后 `writeAtomic` 调用 `clearCorruptMarker()` 清掉标记，表示现场已恢复。

缓存方面，`fileSig()` 组合主文件与标记文件的 `mtimeMs:ctimeMs:size:ino` 与 `absent`/`nomark` 标签；`loadIfChanged()` 在签名与 `lastKnownSig` 相同时直接返回 `{ unchanged: true, state: 'ok', safe: true }`，不读文件，也不会返回共享对象（调用方会原地改 job 对象）。

`save(jobs)` 截取最后 `maxKept` 条，序列化 `{ schema: JOBS_SCHEMA, savedAt, jobs: kept }` 后调用 `writeAtomic(text)`：

1. 临时文件 `.${basename}.tmp-${pid}-${hex}` 必须与目标同目录（同卷），跨卷 `rename` 会退化成复制、失去原子性。
2. 先 `writeFileSync(fd, text)`，再 `fsyncSync(fd)`，最后 `closeSync`；顺序反了的话断电后目标可能指向一个长度已知但内容空洞的文件。
3. `renameSync` 在 Windows 上会因目标被另一个实例短暂占用而 `EPERM/EBUSY`，因此按 `RENAME_RETRY_MS = [10, 30, 60, 100]` 退避重试 4 次；`sleepSync` 用 `SharedArrayBuffer` + `Atomics.wait` 精确睡眠而非忙等。
4. 成功后清 `.corrupt` 标记并更新 `lastKnownSig`；仍失败则清理临时文件并抛 `JobsStoreError({ code: 'jobs-rename' })`。

### 2.4 跨进程 tick 锁

`acquireTickLock({ staleMs = 60000 })` 用 `${file}.lock` 的 `wx` 独占创建实现锁，token 为 `${process.pid}|${instanceTag}|${Date.now()}`：

- `EEXIST` 时读锁文件 `mtime`，`Date.now() - st.mtimeMs <= staleMs` 视为活锁、本轮让路返回 `null`。
- 存活判定只用真实时钟（文件系统 `mtime`），不拿调用方合成的 `now` 去减它，否则两个时钟混用会把负年龄读成「活的」，崩溃锁永远等不到接管。
- 超时强删后重抢一次，抢不到说明别的实例已抢到。
- `releaseTickLock(token)` 释放时校验内容等于自己持有的 token，绝不会删掉「已经超时被别的实例接管」的锁（旧实现无条件 `unlink`，两个实例交错时会把对方的锁删掉，于是两边同时推进同一 job）。

`index.js::tick` 以 `acquireTickLock` 为入口、`finally` 中 `releaseTickLock`，并配合 `ticking` / `stopped` 标志：插件停止后飞行中的旧 tick 不得再 `flush` 复活任务。

### 2.5 现场合并、幂等与所有权

`TERMINAL_STAGES = ['done', 'partial', 'failed', 'cancelled']`，`NO_EXECUTOR_STAGES = ['queued', 'submitting']`，`isTerminalStage(stage)` 判断终态。`NO_EXECUTOR_STAGES` 表示「没有执行器可丢」的阶段：超时只意味着没人替它推进，绝不意味着「原生引擎执行器丢失」。

`classifyOwnership(job, { instanceId, now, orphanTakeoverMs })` 返回五种归属：

| `OWNERSHIP` | 判定 | 含义 |
| --- | --- | --- |
| `MINE` | `owner === instanceId` | 本实例拥有 |
| `LEGACY` | 无 `owner`，或时间戳损坏不可解析 | 0.4.2 之前残留，任何实例可接手续查 |
| `LIVE_OTHER` | `now - lastSeenAt(job) <= orphanTakeoverMs` | 别的实例仍活着，让路 |
| `IDLE_NO_EXECUTOR` | 停更超阈值且 stage 属于 `NO_EXECUTOR_STAGES` | 排队/提交中断，无执行器可丢 |
| `ORPHAN` | 停更超阈值且处于执行阶段 | 宿主重启遗留，可接管推进 |

`lastSeenAt(job)` 取 `heartbeatAt`、`updatedAt`、`createdAt` 中可解析时间戳的**最大值**，因为 `mergeFromDisk` 会用磁盘版本整体替换内存版本，两组时间戳可能不同步。`heartbeat(job, { instanceId, now, everyMs = HEARTBEAT_MS })`（默认 `HEARTBEAT_MS = 30000`）按节流频率刷新心跳，避免整文件重写过频；`adoptOrphan(job, { instanceId })` 改写 `owner`、`ownerAdoptedAt`、`heartbeatAt`、`updatedAt`。

`planForeignJob(job, { instanceId, now, orphanTakeoverMs })` 决定 `tick` 遇到别的实例拥有的非终态任务时的处置（`FOREIGN_ACTION`）：

```mermaid
flowchart TD
  A["planForeignJob"] --> B["classifyOwnership"]
  B -->|"MINE / LIVE_OTHER"| C["LEAVE: 跳过"]
  B -->|"IDLE_NO_EXECUTOR / ORPHAN / LEGACY"| D{"job.stage"}
  D -->|"submitting"| E["VOID: 提交未完成<br/>没有可续状态"]
  D -->|"queued 且 auto=true"| F["VOID: 自动调度遗留排队项<br/>下一轮扫描重新提交"]
  D -->|"其它"| G["ADOPT: 接管推进"]
```

旧实现在排队阶段一律 `continue`，导致宿主重启前提交的排队项永久卡在 `queued`：既占着闸门窗口，又让同仓幂等一直命中它，用户连重试都做不到。现在自动调度遗留的排队项直接作废（释放同仓幂等），用户手动提交的排队项接管后按 FIFO 继续排队。

`mergeJobLists({ mine, disk, dirtyIds })` 合并内存现场与磁盘现场，disk 覆盖内存的条件只有两条：本实例没改过它（不在 `dirtyIds`），且磁盘版本 `updatedAt` 更新。三条额外保护：

- `dirtyIds` 中的 job 不允许被磁盘快照反向覆盖，但磁盘上的 `cancelRequested: true` 必须单向吸收到内存。
- 终态不复活：若内存已终态而磁盘还是旧快照，保留内存终态，同样只吸收取消标记。
- 磁盘已终态而内存非终态时直接采用磁盘版本；结果按 `createdAt` 升序排序。

`reassignSession(job, sessionId)` 在同一仓库被另一个会话再次提交时把记账指向新会话，并把变更记录追加到 `sessionOwnerHistory`（最近 10 条）。`index.js::submit` 在 `mergeFromDisk()` 后用 `findActiveJob(jobs, cwd)` 做同仓幂等，命中已有活动任务时调用 `reassignSession` 并返回 `{ job: existing, existed: true }`；否则先落一条 `submitting` 占位，再校验凭证与模型、按项目闸门决定 `queued` 或 `articles`，最后 `flush()` 落盘。

### 2.6 原生通道重放快照与裁决

`snapshotNativeRun(job, { channel, attempt, docsDir, rawTreeRoot, now })` 只收集「下次还能原样再下发的执行配置」：`version: NATIVE_SNAPSHOT_VERSION`（值为 1）、`channel.python` / `channel.entry` / `channel.timeoutMs` / `channel.scope`、`scope`、`kind`、`language`、`rawTreeRoot`、`docsDir`、`attempt`、`capturedAt`。明确**不收** `llm` 服务、bridge（随机端口 + 占位 key）、`onProgress` / `onLog` 回调与任何 provider 凭证——它们属于「当前宿主」，重启后必须由新宿主重建，持久化只会留下过期指针（桥端口已死）或泄密面。

`planNativeReplay(job, { maxAttempts = NATIVE_MAX_ATTEMPTS_DEFAULT, exists })`（默认上限 3）裁决宿主重启后该不该重跑这一轮原生编译：

```mermaid
flowchart TD
  A["planNativeReplay"] --> B{"isTerminalStage?"}
  B -->|"是"| Z["不可重跑: 任务已是终态"]
  B -->|"否"| C{"cancelRequested === true?"}
  C -->|"是"| Y["不可重跑: 取消是终态，不复活"]
  C -->|"否"| D{"nativeChannel 有 python 与 entry?"}
  D -->|"否"| X["不可重跑: 缺少原生引擎快照<br/>请重新提交编译"]
  D -->|"是"| E{"attempt >= maxAttempts?"}
  E -->|"是"| W["不可重跑: 连续中断到顶<br/>停止重跑"]
  E -->|"否"| F["replayable: true<br/>attempt = attempt + 1<br/>resumeDocsDir = 存在的旧 docsDir 或 null"]
```

旧行为（`job.nativeStarted === true` 且内存没有执行器 → 直接 `failed`）把「执行器丢了」误当成「这轮编译不可续」；实际上原生通道的全部输入本来就在 `job` 上，重启后完全可重放。三条刹车保证安全：取消优先、尝试次数到顶（防止宿主崩溃循环无限烧全量编译）、终态不复活。`index.js::tickNative` 在 `job.nativeStarted === true` 时调用该裁决，通过则写入 `job.nativeResumeDocsDir` 与 `job.nativeSnapshot.attempt` 并重新 `startNativeRun`；重放时只补水缺失状态，不覆盖引擎已提交的叶子终态，Python 适配器按签名决定能否续用。

## 3. `lib/job-logs.js`：引擎事件日志

### 3.1 为什么必须落盘且放在仓库外

引擎日志此前只留在 `job.nativeLogs` 的最近 20 条里——纯内存、不序列化、不进 `jobSummary`。真机上一次 99 分钟的编译结束后，能查到的日志只有最后 3 分钟（20 条桥请求），前面 96 分钟里引擎在干什么完全无从追查；宿主重启或任务被 `MAX_JOBS_KEPT` 截断时更是全部消失。日志是事后解释「为什么慢、为什么 partial」的唯一依据，必须在进程死掉之后还活着。

落点由 `LOG_ROOT = process.env.DSH_CODEWIKI_LOG_DIR || path.join(os.tmpdir(), 'dsh-codewiki-logs')` 决定，与原生更新记录、原始树留档一样放在仓库外，避免污染 git 状态。

### 3.2 事件格式与容量控制

`logFileOf(jobId)` 返回 `${LOG_ROOT}/${String(jobId).replace(/[^\w.-]/g, '_')}.ndjson`，对 jobId 做白名单字符替换防止路径穿越。`serialize(jobId, entry)` 把一条事件压成一行，字段固定以避免同一文件出现多种形状：

```json
{"jobId":"job-xxx","at":"2026-01-01T00:00:00.000Z","phase":"bridge","kind":null,"method":"POST","path":"/v1/chat/completions","status":200,"ms":1234}
```

`jobId` 由参数强制注入并删除 `entry` 里可能自带的 `jobId`，因此 `entry` 无法伪造归属；`at` 缺省补当前 ISO 时间，`phase` / `kind` 缺省补 `null`。事件来源包括：

- `lib/engine/llm-bridge.js`：带 `phase: 'bridge'` 的桥请求日志（方法、路径、状态码、耗时、工具摘要、chunk 类型计数、usage、熔断与模型切换事件），以及 `kind: 'model-switch'`、`kind: 'upstream-error'`、`kind: 'empty-breaker'`、`kind: 'upstream-retry'`。
- `lib/engine/client.js`：`phase: 'engine'` 的进度帧与 `kind: 'stderr'`、`kind: 'terminate'`、`kind: 'result-grace'` 等进程事件。
- `index.js::recordNativeLog` 的去重进度帧：`{ kind: 'progress', phase: 'engine', detail, written, total }`。

`MAX_LOG_BYTES = Math.max(64 * 1024, Number(process.env.DSH_CODEWIKI_LOG_MAX_BYTES) || 2 * 1024 * 1024)`。一次 28 篇文章的编译约产生数百到数千条事件，2MB 足够覆盖，同时不让临时目录失控。超过上限时 `trimIfNeeded(file)` 按行读入并**丢掉前一半**（保留最近的现场）；截断失败只让文件继续变大，不值得打断编译。

### 3.3 读接口与失败语义

- `appendLog(jobId, entry)`：`mkdirSync(LOG_ROOT, { recursive: true })` → `appendFileSync(file, serialize(...), 'utf8')` → `trimIfNeeded(file)`，成功返回 `true`；任何异常返回 `false` 而**不抛**，因为日志是观测，不能因为写日志把编译打断。
- `readLogTail(jobId, limit = 200)`：把 `limit` 夹在 `1..5000`，读文件后取最后 N 行逐行 `JSON.parse`；坏行跳过，日志文件被外部改动或不完整写入时能读多少给多少比抛错更有用；文件不存在返回 `[]`。
- `logStats(jobId)`：返回 `{ path, bytes, updatedAt }`，文件不存在时为 `{ bytes: 0, updatedAt: null }`。

**失败必须如实报出去**：`index.js::recordNativeLog` 同时维护内存最近 40 条（`NATIVE_LOG_MEMORY = 40`）供面板即时看，并调用 `appendLog(job.id, item)`。落盘失败时写入 `job.logError = '引擎日志写入失败（详见宿主临时目录权限）'` 并记一条 `note`，不许静默；落盘成功后清除 `job.logError`。同时从 `phase === 'bridge'` 且含有效 `usage.output` 与 `ms` 的事件中抽取最近 200 个吞吐样本（`job.tpsSamples`），供 `jobSummary.tps` 与 `codewiki_progress` 展示 tok/s。

```mermaid
sequenceDiagram
  participant E as "llm-bridge / client.js"
  participant R as "index.js::recordNativeLog"
  participant L as "lib/job-logs.js"
  participant J as "jobs.json (job-store)"
  participant U as "面板 / codewiki_progress"

  E->>R: onLog(entry) / onProgress 去重帧
  R->>R: 抽取 tpsSamples, nativeLogs 保留最近 40 条
  R->>L: appendLog(jobId, item)
  L-->>R: true / false
  alt 落盘成功
    R->>R: job.logError = null
  else 落盘失败
    R->>R: job.logError = 写入失败提示并记 note
  end
  R->>J: touch(job) 标脏 → flush() 落盘
  U->>J: 2s 轮询 /api/codewiki/jobs
  J-->>U: jobSummary: nativeLogs 40 条, logFile, logError
  U->>L: GET /api/codewiki/logs?jobId=... 与 limit
  L-->>U: logStats + readLogTail 全量 NDJSON
```

### 3.4 展示与消费端点

`index.js::jobSummary` 暴露 `nativeLogs`（经 `nativeLogBrief` 裁剪为面板所需列，字符串截 500 字）、`logFile`（仅 `channel === 'native'` 时由 `logFileFor(job.id)` 给出）、`logError`。`client.js::engineLogBlock` 渲染可展开的日志块，显示 `logError`、日志文件路径与最近 40 行；`codewiki_progress` 的 `render` 在有 `logFile` 时打印路径，落盘失败则提示只剩内存最近若干条。

`index.js::installWebServer` 注册 `GET /api/codewiki/logs?jobId=&limit=`（回环 guard + `auth: 'anonymous'`），返回 `{ jobId, stage, channel, logError, stats: logStats(jobId), entries: readLogTail(jobId, limit) }`，默认 `limit = 200`。缺 `jobId` 返回 400。这让用户/排查者不必手工去临时目录找文件。

## 4. 与 JobService 的端到端协作

```mermaid
sequenceDiagram
  participant A as "提交方 / 自动调度"
  participant S as "createJobService"
  participant T as "createJobsStore"
  participant L as "appendLog"
  participant N as "runNativeJob"

  A->>S: submit(cwd, scope) 提交任务
  S->>T: mergeFromDisk() / loadIfChanged()
  T-->>S: jobs 与 safe 标志
  S->>S: findActiveJob(jobs, cwd) 幂等判定
  S->>S: 落 submitting 占位, 校验凭证, 决定 queued 或 articles
  S->>T: save(jobs) 原子写
  S->>T: acquireTickLock()
  alt 另一实例持有活锁
    T-->>S: null, 本轮让路
  else 拿到锁
    S->>S: tickBody: mergeFromDisk / syncCancelFlags / heartbeat / planForeignJob
    S->>S: tickNative: snapshotNativeRun + planNativeReplay
    S->>T: save(jobs) 写入快照与心跳
    S->>N: startNativeRun(job, channel)
    loop 编译期间事件流
      N->>L: onLog / onProgress 调用 appendLog
      N->>S: recordNativeLog 调用 touch(job)
      S->>T: flush() 原子写 jobs.json
    end
    N-->>S: EngineResult 或 null
    S->>S: 收割结果, finishJob 或 cancel, flush()
    S->>T: releaseTickLock(token)
  end
```

多实例协调的关键点：

- `index.js` 的 `instanceId = svc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}` 作为 `instanceTag` 传入 `createJobsStore`，用于 tick 锁 token 与 job 归属。
- `flush()` 只在 `dirty` 时整写，并且用 `dirtyIds` 保护本实例未落盘的内存对象；`syncCancelFlags` 每轮从磁盘拾取另一实例的取消请求（取消标记不可逆）。
- `mergeFromDisk()` 在合并后回收「幽灵任务」：owner 不是我、本实例也没动过且磁盘上已不存在的任务（被拥有者删除或 `MAX_JOBS_KEPT` 截断），避免它们永久占住项目闸门。
- 启动时的 `loadJobs()` 与 `createJobService` 中的 Temp 沙箱/空壳目录清理都通过 `jobsStore.save()` 走原子写；已知仓库清单 `REPOS_FILE` 由 `reposFileFor(JOBS_FILE, ...)` 从 `JOBS_FILE` 名推导，与 `jobs.json` 同目录同生命周期，避免测试污染真实宿主清单。

## 5. 配置与运行环境

打包与依赖见 [Build,_packaging_and_configuration.md](build-packaging-and-configuration.md)（`package.json` 要求 Node `>=24.9.0`、ESM `"type": "module"`；`cordis.patch.yml` 声明 `id: codewiki` 的 bundle 条目）。本模块相关环境变量：

| 变量 | 默认值 | 作用位置 |
| --- | --- | --- |
| `DSH_CODEWIKI_JOBS_FILE` | `path.join(os.tmpdir(), 'dsh-codewiki-jobs.json')` | `index.js` 的 `JOBS_FILE`，测试可隔离到独立路径 |
| `DSH_CODEWIKI_REPOS_FILE` | 由 `JOBS_FILE` 推导 `-repos` | `index.js::reposFileFor` |
| `DSH_CODEWIKI_TICK_MS` | `10000`（最小 250） | `index.js` 的 `TICK_MS` |
| `DSH_CODEWIKI_ORPHAN_TAKEOVER_MS` | `300000`（最小 60000） | `index.js` 的 `ORPHAN_TAKEOVER_MS`，传给 `classifyOwnership` / `planForeignJob` |
| `DSH_CODEWIKI_LOG_DIR` | `path.join(os.tmpdir(), 'dsh-codewiki-logs')` | `lib/job-logs.js` 的 `LOG_ROOT` |
| `DSH_CODEWIKI_LOG_MAX_BYTES` | `2 * 1024 * 1024`（最小 64KB） | `lib/job-logs.js` 的 `MAX_LOG_BYTES` |

`createJobsStore` 的参数 `maxKept` 在 `index.js` 中固定为 `MAX_JOBS_KEPT = 30`；`acquireTickLock` 默认 `staleMs = 60000`；`planNativeReplay` 默认 `maxAttempts = 3`。

## 6. 排障要点

- **「任务现场不可读」报错**：`jobs.json` 已损坏（或此前损坏被隔离），`loadForIdempotency` / `loadIfChanged` 返回 `safe: false`，`tick` 主动中止以避免重复编译。检查 `${JOBS_FILE}.corrupt` 与 `${JOBS_FILE}.corrupt-<timestamp>` 中的 `detail`；一次成功写入后标记会自动清除。
- **Windows 上 `jobs-rename`**：另一实例正在读 `jobs.json` 导致短暂 `EPERM/EBUSY`，已内建 10/30/60/100ms 退避重试；仍失败则显式抛错，不静默。
- **同一仓库被重复提交**：优先核对 `normKey` 与 `findActiveJob` 是否一致、以及 `loadForIdempotency` 的 `safe` 是否为 `true`；POSIX 上大小写不同的目录必须保持不同 key。
- **日志只有最近 40 条**：说明 `appendLog` 返回 `false`，检查 `job.logError` 与 `LOG_ROOT` 权限，并通过 `/api/codewiki/logs` 查看 `stats.bytes` 与 `entries`；若 `stats.bytes` 增长到 2MB，旧日志已按半文件裁剪。
- **宿主重启后任务卡住或失败**：`tick` 锁的 `mtime` 超过 `staleMs` 后会被强删接管；执行阶段由 `classifyOwnership` 判 `ORPHAN` 后 `adoptOrphan` 接管，再由 `planNativeReplay` 按 `nativeChannel` 快照重跑；排队项则按 `planForeignJob` 作废或接管。

## 7. 相关文档

- 上级页面：[Documentation_state,_change_tracking,_and_job_persistence.md](documentation-state-change-tracking-and-job-persistence.md)
- 更新记录与自动更新守卫：[Documentation_state,_change_tracking,_and_job_persistence_update_record_and_guard.md](documentation-state-change-tracking-and-job-persistence-update-record-and-guard.md)
- 变更集与 Git 路径：[Documentation_state,_change_tracking,_and_job_persistence_change_tracking_and_git_paths.md](documentation-state-change-tracking-and-job-persistence-change-tracking-and-git-paths.md)
- 文章契约与修复：[Documentation_state,_change_tracking,_and_job_persistence_article_contract_and_repair.md](documentation-state-change-tracking-and-job-persistence-article-contract-and-repair.md)
- 引擎执行与桥接：[Engine_orchestration_and_quality_control/engine_execution_and_bridges.md](engine-execution-and-bridges.md)
- LLM 与 OpenAI 桥：[Engine_orchestration_and_quality_control/engine_execution_and_bridges/llm_and_openai_bridges.md](llm-and-openai-bridges.md)
- 工作区清单与文档状态：[Engine_orchestration_and_quality_control/workspace_manifest_and_documentation_state.md](workspace-manifest-and-documentation-state.md)
- 插件入口与任务控制：[Extension_entry_point_and_job_controls.md](extension-entry-point-and-job-controls.md)
- Web 面板：[Web_client_panel.md](web-client-panel.md)
