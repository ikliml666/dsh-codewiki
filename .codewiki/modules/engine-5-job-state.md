---
title: 作业状态、事件日志与 Git 路径底座（engine_5_job_state）
type: module
source_files:
  - lib/git-paths.js
  - lib/job-logs.js
  - lib/job-store.js
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5/engine_5_job_state.md
---
# 作业状态、事件日志与 Git 路径底座（engine_5_job_state）

## 简介与定位

本模块是 `engine_5_job_state` 分片，对应 `@ikliml666/dsh-codewiki`（见 `package.json`）中支撑宿主作业服务的**状态持久化、可观测性与路径归一化底座**。它由三个互不重叠、但共同面向「跨进程、长任务、可复盘」的文件组成：

| 文件 | 核心导出 | 职责 |
| --- | --- | --- |
| `lib/git-paths.js` | `decodeGitPath`、`decodeGitPaths`、`toPosix`、`withQuotepathOff`、`GIT_QUOTEPATH_OFF` | 铲平 git 路径输出的两层落差（八进制字节转义 + 分隔符），提供 POSIX 归一化的唯一实现 |
| `lib/job-logs.js` | `appendLog`、`readLogTail`、`logStats`、`logFileOf` | 每任务一份仓库外 NDJSON 黑匣子日志，带体积上限与截断 |
| `lib/job-store.js` | `createJobsStore`、`loadForIdempotency`、`normKey`、`serializeJobs`、`snapshotNativeRun`、`planNativeReplay`、`planForeignJob`、`classifyOwnership`、`mergeJobLists` 等 | `JobService` 的磁盘层、跨实例现场合并、所有权/心跳判定、原生通道重放裁决 |

本模块是 [engine_5.md](engine-5.md) 的四个子模块之一：Python 运行时适配见 [engine_5_python_runtime.md](engine-5-python-runtime.md)，原生产物采用门与提交对齐见 [engine_5_quality_gate.md](engine-5-quality-gate.md)，工作区检索见 [engine_5_workspace_search.md](engine-5-workspace-search.md)。宿主侧 `createJobService`、面板端点与命令入口见 [Extension_UI,_Command_Controller,_and_Host_Integration.md](extension-ui-command-controller-and-host-integration.md)；变更集四路采集与 `decodeGitPath` 的业务消费见 [engine_change_tracking.md](engine-change-tracking.md)；落地器、质量门与状态文件的路径归一化消费方见 [engine_apply_plan.md](engine-apply-plan.md) 与 [engine_5_quality_gate.md](engine-5-quality-gate.md)；终态语义 `TERMINAL` / `isTerminalStage` 的更新记录侧见 [fsoft-engine.md](fsoft-engine.md)。

## 架构与依赖关系

```mermaid
flowchart TB
  subgraph Host["宿主编排（index.js: createJobService）"]
    SVC["submit / cancel / tick / tickBody / tickNative"]
    FLUSH["flush / mergeFromDisk / syncCancelFlags"]
    LOG["recordNativeLog / startNativeRun"]
    WEB["installWebServer<br/>/api/codewiki/jobs<br/>/api/codewiki/logs"]
  end

  subgraph ThisModule["本模块 engine_5_job_state"]
    GP["lib/git-paths.js<br/>decodeGitPath / toPosix / withQuotepathOff"]
    JL["lib/job-logs.js<br/>appendLog / readLogTail / logStats"]
    JS["lib/job-store.js<br/>createJobsStore / loadForIdempotency<br/>planForeignJob / planNativeReplay"]
  end

  subgraph Consumers["路径与终态消费方"]
    CS["lib/change-set.js<br/>parseNameStatus / collectChangeSet"]
    APPLY["lib/engine/apply-plan.js<br/>applyNativeOutput"]
    QG["lib/engine/quality-gate.js<br/>gateNativeOutput"]
    STATE["manifest.js / mapping.js / native-state.js / output.js"]
    REC["lib/update-record.js<br/>TERMINAL / isTerminalStage"]
  end

  subgraph Disk["进程外现场"]
    JOBS["%TEMP%/dsh-codewiki-jobs.json<br/>jobs.json / .lock / .corrupt"]
    NDJSON["DSH_CODEWIKI_LOG_DIR<br/>jobId.ndjson"]
  end

  SVC --> JS
  FLUSH --> JS
  LOG --> JL
  WEB --> JL
  WEB --> SVC
  JS --> JOBS
  JL --> NDJSON
  SVC -->|"loadForIdempotency / planNativeReplay"| JS
  SVC -->|"snapshotNativeRun"| JS
  CS --> GP
  APPLY --> GP
  QG --> GP
  STATE --> GP
  REC --> SVC
```

依赖要点：

- **唯一实现收口**：`toPosix` 是仓库内路径分隔符归一化的唯一实现，取代了此前散落在 `apply-plan.js`、`manifest.js`、`mapping.js`、`native-state.js`、`output.js`、`quality-gate.js` 六处的 `String(p ?? '').replace(/\\/g, '/')`。`lib/job-store.js` 的 `normKey` 则独立于 `index.js` 的 `normPathKey` 保留一份，使本模块不反向依赖 `index.js`，两者语义一致（去尾分隔符 + 归一化；仅 `win32` 折叠大小写）。
- **持久化与业务推进分离**：`lib/job-store.js` 只提供可单测的纯函数与小类，不触碰 `tick` 的业务推进；`index.js` 的 `createJobService` 持有 `jobs` 内存数组、`dirty` 标记与 `dirtyIds` 集合，负责调用本模块并在终态调用 `flush()`。
- **日志两条路并存**：内存 `job.nativeLogs` 只保留最近 40 条（`NATIVE_LOG_MEMORY`）供 2s 轮询即时展示，完整事件流由 `appendLog` 落到仓库外 NDJSON，通过 `/api/codewiki/logs?jobId=&limit=` 按需翻取（`index.js` 的 `installWebServer` 使用 `readLogTail` 与 `logStats`）。
- **运行环境**：`package.json` 要求 Node `>=24.9.0`、`dsh >=0.2.0-rc.0 <0.5.0-0`，通过 `dsh.bundle.patch` 指向 `cordis.patch.yml`；插件配置命名空间 `codewiki` 与原生引擎开关见 `cordis.patch.yml`。

## 一、Git 路径归一化（`lib/git-paths.js`）

### 两层落差与双保险策略

git 的路径输出与代码里「同一件事」之间存在两层落差，本模块只负责把它铲平：

1. **`core.quotepath` 默认 true**：非 ASCII 路径在 `--name-only` / `--name-status` 输出里会写成 `"a/\344\270\255.md"`——八进制字节转义 + 双引号包裹。任何按字面量比较路径的代码（`.codewiki/` 白名单、`startsWith('.codewiki/')`）都会当场失配。
2. **转义按字节进行**：一个中文字符对应三个 `\NNN`，不能逐字符还原，必须先把字节重新拼成 `Buffer`，再按 UTF-8 解码。

因此设计成两件独立成立的事：

- `GIT_QUOTEPATH_OFF = ['-c', 'core.quotepath=false']`：新发起的 git 调用前置该参数，从源头不再转义（首选，省一次解码）；`withQuotepathOff(args)` 在已是关闭状态时幂等不重复添加。
- `decodeGitPath(p)`：兜住「已经被转义」的输入（历史记录、外部清单、调用方自己的 git 调用未带参数），幂等——非转义串原样返回。

```mermaid
flowchart LR
  A["git 路径输入 p"] --> B{"双引号包裹<br/>且长度 >= 2?"}
  B -->|"否"| Z["原样返回（幂等）"]
  B -->|"是"| C["逐字符扫描 inner"]
  C --> D{"遇到反斜杠?"}
  D -->|"三位八进制 [0-7]{3}"| E["push parseInt(oct, 8)<br/>跳过 3 字符"]
  D -->|"SIMPLE_ESCAPES<br/>a b t n v f r 引号 反斜杠"| F["push 对应字节<br/>跳过 1 字符"]
  D -->|"未知转义"| G["保守 push 0x5c<br/>不猜"]
  D -->|"普通字符"| H["ASCII 直接 push<br/>非 ASCII 取 Buffer UTF-8 字节<br/>代理对跳过低半区"]
  E --> I["Buffer.from(bytes).toString('utf8')"]
  F --> I
  G --> I
  H --> I
```

### API 语义

| 导出 | 行为与不变量 |
| --- | --- |
| `decodeGitPath(p)` | 仅解析「双引号包裹的转义串」；解不开的一律保守原样返回，宁可让上层看到陌生字面量，也不吐出半个路径；支持代理对（码点 `> 0xffff` 时 `i += 1` 跳过低半区） |
| `decodeGitPaths(list)` | 对路径清单整体解码，保持顺序、丢弃空行 |
| `toPosix(p)` | `String(p ?? '').replace(/\\/g, '/')`：只换分隔符，不 trim、不去 `./`、不做 `path.posix.normalize`（`..` 上跳是安全判据，必须由调用方显式判定后再动） |
| `withQuotepathOff(args)` | 前置 `GIT_QUOTEPATH_OFF`；参数表首两项已是 `-c` 与 `core.quotepath=false` 时原样返回 |

`lib/change-set.js` 的 `parseNameStatus` 对每条路径调用 `decodeGitPath`，`untracked` 清单走 `decodeGitPaths`；若不还原，中文名的 `.codewiki/` 产物会被 `isWikiProduct` 漏判并当成源码变更，导致增量 planner 每轮都以为产物是新源码。

## 二、事件日志（`lib/job-logs.js`）

### 为什么必须落盘

引擎日志此前只留在 `job.nativeLogs` 的最近 20 条里——纯内存、不序列化、不进 `jobSummary`。真机上一次 99 分钟的编译结束后，能查到的只有最后 3 分钟（20 条桥请求）；宿主重启或任务被 `MAX_JOBS_KEPT` 截断时更是全部消失。日志是事后解释「为什么慢、为什么 partial」的唯一依据，必须在进程死掉之后还活着。放在仓库外则与原生更新记录同源理由：`.codewiki/` 里多一个日志文件就会变成「提交之后产生的未跟踪文件」，每轮都脏工作区。

### 配置与形状

| 项 | 默认值 | 说明 |
| --- | --- | --- |
| `LOG_ROOT` | `process.env.DSH_CODEWIKI_LOG_DIR \|\| path.join(os.tmpdir(), 'dsh-codewiki-logs')` | 所有任务 NDJSON 的落点，与仓库无关 |
| `MAX_LOG_BYTES` | `Math.max(64 * 1024, Number(process.env.DSH_CODEWIKI_LOG_MAX_BYTES) \|\| 2 * 1024 * 1024)` | 单任务日志上限，默认 2MB；一次 28 篇文章的编译产生数百到数千条事件，2MB 足够覆盖且不让临时目录失控 |
| 文件名 | `logFileOf(jobId)` → `${LOG_ROOT}/${String(jobId).replace(/[^\w.-]/g, '_')}.ndjson` | jobId 仅保留安全字符，避免路径穿越 |
| 行格式 | `serialize(jobId, entry)` | 固定字段 `{ jobId, at, phase, kind, ...entry }`，`at` 缺省为 ISO 时间、`phase`/`kind` 缺省 `null`；`...entry` 覆盖后删除内部 `e.jobId`，保证同一文件里只有一种可解析形状 |

### 读写语义

```mermaid
flowchart TB
  A["recordNativeLog(job, entry)"] --> B["内存 job.nativeLogs<br/>nativeLogBrief 裁剪 + slice(-40)"]
  A --> C["appendLog(job.id, item)"]
  C --> D{"mkdirSync + appendFileSync<br/>成功?"}
  D -->|"是"| E["trimIfNeeded(file)<br/>超 MAX_LOG_BYTES 丢前一半行"]
  E --> F["返回 true → job.logError = null"]
  D -->|"否"| G["返回 false（不抛）"]
  G --> H["job.logError = 引擎日志写入失败<br/>note(job, ...) 如实上报"]
  I["GET /api/codewiki/logs"] --> J["logStats(jobId) + readLogTail(jobId, limit)"]
  J --> K["取最后 N 行（1..5000，默认 200）<br/>跳过坏行，能读多少给多少"]
```

- `appendLog` 写失败返回 `false` 而不抛：日志是观测，不能因为它把编译打断；但调用方必须如实报出（`job.logError`），不许静默。
- `trimIfNeeded` 在超限时读回全部行并保留 `lines.slice(Math.floor(lines.length / 2))`，保留最近现场；截断失败只会导致文件继续变大，不值得打断编译。
- `readLogTail(jobId, limit = 200)` 将 `limit` 钳制在 `1..5000`，坏行跳过：日志文件被外部改动或不完整写入时，能读多少给多少比抛错更有用。
- `logStats(jobId)` 返回 `{ path, bytes, updatedAt }`；文件不存在时 `bytes: 0, updatedAt: null`。

## 三、作业持久化与跨实例协调（`lib/job-store.js`）

### 四条硬不变量

模块文件头明确声明四条硬不变量，所有 API 都围绕它们设计：

- **A. 原子替换**：`jobs.json` 永远只由「写临时文件 + `fsync` + `rename`」替换，读到的内容要么是上一版要么是新版，不存在半写状态。旧实现直接 `writeFileSync` 覆盖，写一半崩溃得到截断 JSON，而 `loadJobs` 的 `catch` 把它读成「没有任务」，于是同一仓库被重复提交、两个引擎同时往同一仓库写。
- **B. 显式失败（fail-closed）**：读不出来时不允许当成「没有活动任务」；调用方必须能区分 `ok` / `missing` / `unreadable` / `corrupt`，幂等判定只在 `ok | missing` 上成立。
- **C. 敏感凭证与函数值不得进 `jobs.json`**：`JSON.stringify` 对函数值**静默丢弃**，执行期依赖（如 `llm`）会悄悄消失而不是报错，因此序列化时主动检测并抛错，让新宿主按当前配置重建执行器，而不是读取一个「看起来正常」但缺字段的快照。
- **D. 取消是终态**：任何重放裁决都必须先看 `cancelRequested`，绝不复活血。

### 磁盘层与隔离标记

`createJobsStore({ file, maxKept = 30, instanceTag = 'svc' })` 需要 `file`，否则抛 `JobsStoreError`（`code: 'jobs-store-no-file'`）。相关文件：`file`、`${file}.lock`、`${file}.corrupt`、`${file}.corrupt-<now>`，以及同目录 `.${basename}.tmp-<pid>-<hex>`。

`load()` 返回 `{ jobs, state, error? }`，`state` 的四种取值：

| state | 含义 | `safe` | 幂等判定 |
| --- | --- | --- | --- |
| `ok` | 读到完整合法的 `{ jobs: [...] }` | `true` | 允许断言「无活动任务」 |
| `missing` | 主文件不存在且无损坏标记 | `true` | 全新机器，可当空 |
| `corrupt` | JSON 解析失败 / `jobs` 字段缺失或不是数组 / 主文件被隔离但 `.corrupt` 标记仍在 | `false` | 拒绝断言，避免重复执行 |
| `unreadable` | 权限或 I/O 错误（非 `ENOENT`） | `false` | 拒绝断言，避免重复执行 |

`loadForIdempotency()` 直接返回 `{ ...snap, safe: snap.state === 'ok' || snap.state === 'missing' }`；这是调用方必须自己接的一步闸门——拒绝提交要报错给用户，而「报什么错」属于 `JobService`。`loadIfChanged()` 先用 `fileSig()`（`mtimeMs:ctimeMs:size:ino` 加 `.corrupt` 标记签名）比对 `lastKnownSig`，未变时返回 `{ unchanged: true, state: 'ok', safe: true }` 而不返回共享对象（调用方会原地改 job 对象，共享缓存对象会把内存改动污染进缓存）。

损坏隔离 `quarantine(detail, now)` 把主文件改名为 `${file}.corrupt-${now}` 保留证据（供面板/人查看「上一版到底坏在哪」），再用临时文件 + `rename` 原子写入 `${file}.corrupt` 标记。只要标记文件存在，`load()` 的 `ENOENT` 分支就按 `corrupt` fail-closed——即便极端断电导致标记 JSON 半截，也不能误报成 `missing/safe`。一次成功写入 `writeAtomic` 后调用 `clearCorruptMarker()` 清除标记，现场恢复正常。

`writeAtomic(text)` 的关键顺序：

1. 临时文件必须与目标同目录（同卷），跨卷 `rename` 会退化成复制、失去原子性。
2. `fs.openSync` → `fs.writeFileSync` → `fs.fsyncSync(fd)` → `fs.closeSync(fd)`；`fsync` 必须在 `rename` 之前，顺序反了断电后目标可能指向长度已知但内容空洞的文件。
3. `renameSync` 在 Windows 上可能因另一实例正在 `readFileSync` 而 `EPERM/EBUSY`，因此按 `RENAME_RETRY_MS = [10, 30, 60, 100]` 退避重试；`sleepSync` 用 `SharedArrayBuffer` + `Atomics.wait` 精确睡眠，避免同步写盘路径上 `await` 或忙等。
4. 仍失败则清理临时文件并抛 `JobsStoreError`（`code: 'jobs-rename'`）。

`serializeJobs(payload)` 的闸门：

- 键名命中 `SECRET_KEY_RE = /api[-_]?key|secret|passw|authorization|private[-_]?key|(^|[-_])token$/i` 即抛 `JobsStoreError`（`code: 'job-secret-field'`）。放宽到「包含」是因为真实事故里的键名是 `CODEWIKI_API_KEY` 这类环境变量名；不收 `maxTokens`/`outputTokens` 这类不含凭证的计数字段。
- 遇到函数值抛 `JobsStoreError`（`code: 'job-serialize-function'`），提示执行期依赖应由新宿主按当前配置重建。

### 跨进程 tick 锁

`acquireTickLock({ staleMs = 60000 })` 用 `fs.writeFileSync(lockFile, token, { flag: 'wx' })` 抢锁，token 形如 `${process.pid}|${instanceTag}|${Date.now()}`。锁存在时按文件系统 `mtimeMs` 判断年龄（只用真实时钟，绝不拿调用方合成的 `now` 去减文件 mtime，否则负年龄会被读成「活的」，崩溃锁永远等不到接管）；未超 `staleMs` 返回 `null` 让路，超时则强删后再抢一次。`releaseTickLock(token)` 先读回锁内容校验归属再 `unlink`，绝不会删掉「已被别的实例超时接管」的锁。

### 现场合并、幂等与所有权

```mermaid
flowchart TB
  A["findActiveJob(jobs, cwd, keyOf=normKey)"] --> B["按 normKey 比较 cwd<br/>跳过 isTerminalStage"]
  B --> C["选 createdAt 最新的一条"]
  D["classifyOwnership(job, instanceId, now, orphanTakeoverMs)"] --> E{"owner 为空?"}
  E -->|"是"| F["LEGACY<br/>0.4.2 残留，任何实例可接管"]
  E -->|"否"| G{"owner === instanceId?"}
  G -->|"是"| H["MINE"]
  G -->|"否"| I["lastSeenAt = max(heartbeatAt, updatedAt, createdAt)"]
  I --> J{"时间戳可解析?"}
  J -->|"否"| F
  J -->|"是"| K{"now - last <= orphanTakeoverMs?"}
  K -->|"是"| L["LIVE_OTHER"]
  K -->|"否"| M{"stage ∈ NO_EXECUTOR_STAGES<br/>queued / submitting ?"}
  M -->|"是"| N["IDLE_NO_EXECUTOR"]
  M -->|"否"| O["ORPHAN"]
  D --> P["planForeignJob"]
  P --> Q{"ownership"}
  Q -->|"MINE / LIVE_OTHER"| R["LEAVE"]
  Q -->|"submitting"| S["VOID：提交未完成，无可续状态"]
  Q -->|"queued 且 auto=true"| T["VOID：自动调度遗留排队项<br/>下一轮扫描会重新提交"]
  Q -->|"其他"| U["ADOPT：接管推进"]
```

关键 API：

| 导出 | 语义 |
| --- | --- |
| `TERMINAL_STAGES` / `isTerminalStage` | `['done', 'partial', 'failed', 'cancelled']`；`partial` 表示可入库但不推进基线 |
| `NO_EXECUTOR_STAGES` | `['queued', 'submitting']`：没有执行器可丢，超时绝不意味着「原生引擎执行器丢失」 |
| `OWNERSHIP` / `FOREIGN_ACTION` | `mine`、`legacy`、`live-other`、`idle-no-executor`、`orphan`；`leave`、`adopt`、`void` |
| `lastSeenAt(job)` | `heartbeatAt`、`updatedAt`、`createdAt` 中最大的合法时间戳；取 `max` 而非第一个存在的，因为 `mergeJobLists` 会用磁盘版本整体替换内存版本，两组时间戳可能不同步 |
| `heartbeat(job, { instanceId, now, everyMs = HEARTBEAT_MS })` | `HEARTBEAT_MS = 30000`；仅本实例拥有的任务按节流刷新 `heartbeatAt`/`updatedAt`；`jobs.json` 是整文件重写，每 tick 都写没必要 |
| `adoptOrphan(job, { instanceId, now })` | 改写 `owner`、`ownerAdoptedAt`、`heartbeatAt`、`updatedAt` |
| `findActiveJob(jobs, cwd, { keyOf = normKey })` | 同仓只需一个活动任务，返回**最新**那条（历史遗留可能让同一仓库挂着多条活动记录，应恢复最近一次提交） |
| `reassignSession(job, sessionId, { now })` | 同一仓库被另一会话再次提交时，记账指向新会话；`sessionOwnerHistory` 保留最近 10 条变更历史 |
| `mergeJobLists({ mine, disk, dirtyIds })` | 仅当「本实例没改过（`!dirtyIds.has(id)`）且磁盘 `updatedAt` 更新」时用磁盘版本覆盖内存版本；返回按 `createdAt` 升序的 `jobs` 与 `changed`；否则慢 tick 会用过期快照洗掉对方的 `note`/`batchRef`。两条额外保护：磁盘上的 `cancelRequested === true` 会透传进内存版本（即便本实例有未落盘改动、或内存版本已是终态），多 profile 实例并发写同一文件时取消请求不会被洗掉；终态不复活——内存已是终态而磁盘快照仍在 `articles`/`queued` 时保留内存版本，磁盘已是终态而内存未到终态时反而直接用磁盘版本 |

`planForeignJob` 解决的是「宿主重启后排队项永久卡死」：旧实现遇到别的实例停更的 job 一律 `continue`，于是宿主重启前提交的 `queued` 项既占着闸门窗口，又让同仓幂等一直命中它，用户连重新提交都做不到。现在按阶段区分：`submitting` 任何来源都作废；`queued` 且 `auto === true` 作废（与下一轮自动扫描重复，几小时前的旧请求没有继续排队价值）；用户手动提交的排队项 `ADOPT` 后按 FIFO 继续。

### 原生通道快照与重放裁决

`snapshotNativeRun(job, { channel, attempt = 1, docsDir, rawTreeRoot, now })` 生成 `NATIVE_SNAPSHOT_VERSION = 1` 的可重放执行配置快照，只收「下次还能原样再下发的执行配置」：

- 收：`channel.{python, entry, timeoutMs, scope}`、`scope`、`kind`、`language`、`rawTreeRoot`、`docsDir`、`attempt`、`capturedAt`。
- 明确不收：`llm` 服务、bridge（随机端口 + 占位 key）、`onProgress`/`onLog` 回调、任何 provider 凭证——它们属于「当前宿主」，重启后必须由新宿主重建，持久化只会留下过期指针（桥端口已死）或泄密面。

`planNativeReplay(job, { maxAttempts = NATIVE_MAX_ATTEMPTS_DEFAULT, exists })` 决定宿主重启后该不该重跑本轮原生编译（默认上限 3 次）：

```mermaid
flowchart TB
  A["planNativeReplay(job)"] --> B{"isTerminalStage(stage)?"}
  B -->|"是"| Z1["replayable: false<br/>任务已是终态"]
  B -->|"否"| C{"cancelRequested === true?"}
  C -->|"是"| Z2["replayable: false, cancelled: true<br/>取消是终态，不复活"]
  C -->|"否"| D{"nativeChannel.python 与 entry<br/>均非空?"}
  D -->|"否"| Z3["replayable: false<br/>缺引擎快照，请重新提交"]
  D -->|"是"| E{"nativeSnapshot.attempt >= maxAttempts?"}
  E -->|"是"| Z4["replayable: false, exhausted: true<br/>连续中断到顶，停止重跑"]
  E -->|"否"| F["replayable: true<br/>attempt+1<br/>resumeDocsDir = 存在的 docsDir 或 null"]
```

裁决背后的判断：旧行为（`job.nativeStarted === true` 且内存无执行器 → 直接 `failed`）把「执行器丢了」误当成「这轮编译不可续」；原生通道的全部输入本来就在 `job` 上，重启后完全可重放，代价是重跑一次编译，收益是用户不必手工重新提交。`resumeDocsDir` 存在的意义在于宿主强杀不会执行 `startNativeRun` 的 `finally`，临时目录里保留的是引擎已提交的叶子终态；重放时只补水缺失状态、不覆盖它，Python 适配器按签名决定能否续用。三条刹车分别是取消（终态）、尝试次数到顶（防止宿主崩溃循环无限烧全量编译）、任务本身已是终态。

## 四、与宿主 `createJobService` 的协作流程

以下流程描述 `index.js` 如何把本模块接入任务机（`JOBS_FILE = process.env.DSH_CODEWIKI_JOBS_FILE || path.join(os.tmpdir(), 'dsh-codewiki-jobs.json')`，`TICK_MS` 默认 10000ms，最小 250ms，`MAX_JOBS_KEPT = 30`，`ORPHAN_TAKEOVER_MS` 默认 5 分钟、最小 60 秒）：

```mermaid
sequenceDiagram
  participant U as "用户 / 自动调度"
  participant S as "JobService (index.js)"
  participant J as "job-store.js"
  participant L as "job-logs.js"
  participant E as "原生引擎 runNativeJob"

  U->>S: submit({ cwd, scope, kind, sessionId })
  S->>J: mergeFromDisk() → loadIfChanged()
  J-->>S: { jobs, state, safe }
  alt state 为 corrupt / unreadable（safe=false）
    S-->>U: 停止推进并拒绝提交（fail-closed，避免重复执行）
  else safe 为 true
    S->>J: findActiveJob(jobs, cwd)
    alt 已有活动任务
      S->>J: reassignSession(existing, sessionId)
      S-->>U: { job: existing, existed: true }
    else 新建 submitting 占位
      S->>S: 校验排除清单 / worktree / 可编译源码 / 模型与凭证
      S->>J: store.save(jobs)（原子写）
      S-->>U: { job, existed: false }
    end
  end

  loop 每 TICK_MS 或引擎回调触发 tick()
    S->>J: acquireTickLock()
    S->>J: loadIfChanged() + mergeJobLists({ mine, disk, dirtyIds })
    S->>J: syncCancelFlags / heartbeat / planForeignJob
    S->>J: snapshotNativeRun(job, { channel, attempt })
    S->>E: startNativeRun(job, channel)
    E->>S: onProgress / onLog
    S->>L: appendLog(job.id, item)
    L-->>S: true / false（失败写 job.logError）
    E-->>S: EngineResult 或 reject
    S->>S: tickNative 收割终态 → finishJob / flush()
    S->>J: store.save(jobs)
    S->>J: releaseTickLock(token)
  end
```

协作要点：

- **启动清理**：`createJobService` 启动时把 `cwd` 位于系统临时目录的终态任务、以及位于 worktree 或「无可编译源码空壳目录」上的历史任务一次性移除并立即 `saveJobs`，同时从 `REPOS_FILE` 摘出已知仓库登记，避免面板与自动调度反复被噪音干扰。`loadJobs()` / `saveJobs()` 在 `index.js` 中是对 `jobsStore.load()` / `jobsStore.save()` 的薄包装，前者在 `state` 非 `ok|missing` 时抛「CodeWiki 任务现场不可读」，与 `loadForIdempotency()` 共同落实 fail-closed 语义。
- **磁盘吸收与幽灵回收**：`mergeFromDisk()` 在 `loadIfChanged()` 的 `safe === false` 时抛错，让 `tick()` 中止而非把损坏现场当空；合并后还会回收「owner 不是我、本实例也没动过、磁盘上已不存在」的幽灵任务，否则它们会永远占住项目闸门。
- **脏标记与停止失效**：只有任务状态变更过才由 `touch(job)` 标脏并加入 `dirtyIds`，`flush()` 整写 `JOBS_FILE` 且先恢复 `dirtyJobs` 再写；`stop()` 置 `stopped = true`，使飞行中的 tick 在入口与 `flush` 都让路，避免把别的实例已推进到终态的任务按旧阶段写回磁盘（任务被「复活」）。
- **取消语义**：`cancel(jobId)` 先 `mergeFromDisk()` 再设 `cancelRequested = true`、`touch`、`flush`。若原生结果已落地或执行器已结束，按真实结果收尾而不丢弃产物；若执行器仍在跑，仅 `abort()` 引擎进程树，终态交给结果收割核对落盘事实，因为落地器不接 `signal`、事务不可中断。
- **日志端点**：`installWebServer` 注册 `/api/codewiki/logs?jobId=&limit=`（回环保护、`auth: 'anonymous'`），返回 `stage`、`channel`、`logError`、`stats: logStats(jobId)`、`entries: readLogTail(jobId, limit)`；`/api/codewiki/jobs` 的 `jobSummary` 只带 `logFile: logFileFor(job.id)` 与最近 40 条裁剪后的 `nativeLogs`。

## 五、可观测性与运维参数

| 环境变量 | 默认值 | 消费位置与用途 |
| --- | --- | --- |
| `DSH_CODEWIKI_JOBS_FILE` | `%TEMP%/dsh-codewiki-jobs.json` | `index.js` 的 `JOBS_FILE`，测试可隔离到独立路径避免与宿主互洗内存字段 |
| `DSH_CODEWIKI_REPOS_FILE` | 由 `reposFileFor(JOBS_FILE)` 推导（`-jobs` → `-repos`） | 已知仓库清单，跟随 `JOBS_FILE` 名字而非仅目录 |
| `DSH_CODEWIKI_TICK_MS` | `10000`（最小 250） | 任务机推进节拍 |
| `DSH_CODEWIKI_ORPHAN_TAKEOVER_MS` | `300000`（最小 60000） | 孤儿接管阈值，传给 `planForeignJob` 与 `classifyOwnership` |
| `DSH_CODEWIKI_LOG_DIR` | `%TEMP%/dsh-codewiki-logs` | `lib/job-logs.js` 的 `LOG_ROOT` |
| `DSH_CODEWIKI_LOG_MAX_BYTES` | `2097152`（下限 65536） | 单任务 NDJSON 上限，超限丢前一半行 |

故障排查顺序建议：先看 `/api/codewiki/jobs` 中的 `stage`、`outcome`、`blockers`、`logError`；`logError` 非空时检查 `DSH_CODEWIKI_LOG_DIR` 权限；需要复盘长任务时按 `jobId` 请求 `/api/codewiki/logs?jobId=<id>&limit=5000`；若提交被拒且报「任务现场不可读」，检查 `JOBS_FILE` 同目录下的 `.corrupt` 标记与 `.corrupt-<timestamp>` 证据文件，并在确认现场后修复或移除损坏文件（一次成功写入会自动清除标记）。
