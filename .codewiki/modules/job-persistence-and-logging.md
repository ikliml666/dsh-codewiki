---
title: 作业持久化与事件日志
type: module
source_files:
  - lib/job-logs.js
  - lib/job-store.js
tags: []
generated_by: fsoft-native
fsoft_page: Extension_Host_Interface_and_Job_Control/extension_entry_and_job_control/Job_Persistence_and_Logging.md
---
# 作业持久化与事件日志

本模块是 `dsh-codewiki` 插件的「跨进程现场」与「黑匣子」：由 `lib/job-store.js` 与 `lib/job-logs.js` 两个无反向依赖的独立文件构成。

- **作业持久化（`lib/job-store.js`）**：把 `JobService` 的作业状态以原子方式落到仓库外的 `jobs.json`，并在多个宿主实例共享同一份文件时提供损坏检测、跨进程 tick 锁、内存/磁盘现场合并、同仓幂等、所有权判定与原生引擎重放裁决。
- **事件日志（`lib/job-logs.js`）**：把原生引擎运行期间的每个事件逐条追加成「一任务一文件」的 NDJSON，使长批次编译在宿主重启、任务截断之后仍可复盘。

两者共同支撑 [Extension_Entry_and_Job_Orchestration](extension-entry-and-job-orchestration.md) 中的 `createJobService` 主循环；面板侧的最终呈现见 [ui_codewiki_panel](ui-codewiki-panel.md) 与 [Extension_Host_Interface_and_Job_Control](extension-host-interface-and-job-control.md)。引擎事件的产生源头见 [Engine_Execution_Orchestration](engine-execution-orchestration.md) 与 [LLM_and_OpenAI_Bridges](llm-and-openai-bridges.md)。

## 1. 设计动因与硬不变量

### 1.1 为什么持久化要单独成层

`jobs.json` 记录的不是单机内存状态，而是**跨进程现场**：同一台机器上两个宿主窗口各跑一个 `JobService`，共享同一个 `jobs.json`。旧实现把磁盘读写与 `tick` 的业务推进缠在 `index.js::createJobService` 中，任何一条持久化语义都只能靠「起两个真宿主」验证。本模块把纯逻辑（序列化闸门、状态合并、所有权分类、重放裁决）与小类（`createJobsStore`）抽离，全部可独立单测。

四条硬不变量：

| 编号 | 不变量 | 违反后果 / 防护手段 |
| --- | --- | --- |
| A | `jobs.json` 永远只由「写同卷临时文件 + `fsync` + `rename`」替换 | 旧实现直接 `writeFileSync` 覆盖，写一半崩溃得到截断 JSON，而 `loadJobs` 的 `catch` 把它当成「没有任务」→ 同仓重复提交、两个引擎同时写一个仓库 |
| B | 读不出来时**禁止**当成「没有活动任务」 | `load` 显式区分 `ok` / `missing` / `unreadable` / `corrupt`，`loadForIdempotency` 只在 `ok\|missing` 上给出 `safe: true`（fail-closed） |
| C | 敏感凭证与函数值不得进 `jobs.json` | `JSON.stringify` 对函数**静默丢弃**，会让 `llm` 等执行期依赖悄悄消失；`serializeJobs` 主动检测并抛 `JobsStoreError` |
| D | 取消是终态，任何重放裁决都不得复活 | `planNativeReplay` 先查终态、再查 `cancelRequested`；`mergeJobLists` 对终态不复活且保留磁盘取消标记 |

### 1.2 为什么日志必须落盘且放在仓库外

引擎事件原先只留在 `job.nativeLogs` 的最近 20 条里：纯内存、不序列化、不进 `jobSummary`。真机上一次 99 分钟的编译结束后，能查到的只有最后 3 分钟（20 条桥请求），前面 96 分钟无从追查；宿主重启或任务被 `MAX_JOBS_KEPT` 截断时更是全部消失。日志是事后解释「为什么慢、为什么 partial」的唯一依据，必须在进程死掉之后仍然存在。

落点选在 `os.tmpdir()`（与原生更新记录、原始树留档同源理由）：`.codewiki/` 里多一个日志文件就会变成「提交之后产生的未跟踪文件」，每轮都脏工作区。

## 2. 架构与组件关系

```mermaid
flowchart TB
  subgraph Host["宿主进程与多实例"]
    SVC1["JobService 实例 A<br/>index.js::createJobService"]
    SVC2["JobService 实例 B<br/>index.js::createJobService"]
    WEB["WebServer 路由<br/>index.js::installWebServer<br/>/api/codewiki/logs"]
    UI["面板<br/>client.js::CodewikiPanel<br/>engineLogBlock"]
  end
  subgraph Store["lib/job-store.js"]
    KEY["normKey / findActiveJob<br/>同仓路径身份与幂等"]
    SER["serializeJobs<br/>凭证与函数值闸门"]
    CJS["createJobsStore<br/>load / loadIfChanged / loadForIdempotency<br/>save / writeAtomic / quarantine"]
    LCK["acquireTickLock / releaseTickLock<br/>跨进程 tick 锁"]
    OWN["classifyOwnership / planForeignJob<br/>heartbeat / adoptOrphan / mergeJobLists"]
    REP["snapshotNativeRun / planNativeReplay<br/>原生通道重放裁决"]
  end
  subgraph LogMod["lib/job-logs.js"]
    LAPP["appendLog / logFileOf / serialize<br/>逐条追加与半量截断"]
    LRD["readLogTail / logStats<br/>按需读回"]
  end
  subgraph Disk["仓库外磁盘 · os.tmpdir"]
    JF["dsh-codewiki-jobs.json<br/>JOBS_SCHEMA = 2"]
    LF["dsh-codewiki-jobs.json.lock"]
    CM["dsh-codewiki-jobs.json.corrupt<br/>.corrupt-时间戳 隔离副本"]
    ND["dsh-codewiki-logs/<br/>&lt;jobId&gt;.ndjson"]
  end

  SVC1 --> SER
  SVC2 --> SER
  SVC1 --> CJS
  SVC2 --> CJS
  SVC1 --> KEY
  SVC1 --> OWN
  SVC1 --> REP
  SVC1 --> LCK
  SVC2 --> LCK
  SER --> CJS
  CJS --> JF
  CJS --> LF
  CJS --> CM
  SVC1 --> LAPP
  WEB --> LRD
  UI --> WEB
  UI --> SVC1
  LAPP --> ND
  LRD --> ND
```

模块在依赖图中的位置：**只被 `index.js` 直接导入**，自身不反向依赖 `index.js`（`normKey` 在 `lib/job-store.js` 中独立实现一份，注释明确说明此约束）。`client.js` 通过 `jobSummary` 的 `logFile` / `nativeLogs` / `logError` 字段与 `/api/codewiki/logs` 端点间接消费本模块。

```mermaid
flowchart LR
  A["index.js::createJobService"] -->|"import"| B["lib/job-store.js"]
  A -->|"import appendLog/readLogTail/logStats/logFileOf"| C["lib/job-logs.js"]
  B -.->|"不反向依赖"| A
  A -->|"jobSummary + WebServer"| D["client.js::CodewikiPanel"]
  D -->|"GET /api/codewiki/logs?jobId=&limit="| A
```

## 3. 磁盘布局与运行环境配置

所有状态文件均在**仓库外**，避免污染被编译仓库的 git 状态；测试通过环境变量把路径隔离到独立文件。

| 路径 / 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| `DSH_CODEWIKI_JOBS_FILE` | `os.tmpdir()/dsh-codewiki-jobs.json` | `jobs.json` 主文件；`index.js` 构造 `createJobsStore({ file: JOBS_FILE, maxKept: MAX_JOBS_KEPT, instanceTag: instanceId })` |
| `${file}.lock` | 随 `JOBS_FILE` | 跨进程 tick 锁，内容为 `pid\|instanceTag\|Date.now()` |
| `${file}.corrupt` | 随 `JOBS_FILE` | 损坏隔离标记；存在即 `load` 返回 `corrupt`（即便标记 JSON 本身写坏） |
| `${file}.corrupt-<ts>` | 随 `JOBS_FILE` | 损坏主文件的改名副本，保留「上一版坏在哪」的证据 |
| `DSH_CODEWIKI_LOG_DIR` | `os.tmpdir()/dsh-codewiki-logs` | NDJSON 日志根目录（`LOG_ROOT`） |
| `DSH_CODEWIKI_LOG_MAX_BYTES` | `2 * 1024 * 1024`（下限 64KB） | 单任务日志上限（`MAX_LOG_BYTES`），超出后丢弃前一半行 |
| `DSH_CODEWIKI_TICK_MS` | `10000` | `JobService` tick 节拍（默认 10s） |
| `DSH_CODEWIKI_ORPHAN_TAKEOVER_MS` | `5 * 60 * 1000`（下限 60s） | 孤儿接管阈值，传给 `planForeignJob` 与 `classifyOwnership` |
| `DSH_CODEWIKI_REPOS_FILE` | `reposFileFor(JOBS_FILE)` | 已知仓库清单，与 `JOBS_FILE` 同目录同生命周期（见 `index.js::reposFileFor`） |

`JOBS_SCHEMA = 2`，`save` 每次写出 `{ schema, savedAt, jobs }`，其中 `jobs` 只保留最近 `maxKept` 条（默认 `MAX_JOBS_KEPT = 30`）。`package.json` 声明 `"type": "module"`、Node `>=24.9.0`，本模块使用 ESM `import`，并随 `"files": ["index.js", "client.js", "lib", ...]` 一起打包发布；`cordis.patch.yml` 以 id `codewiki` 装载插件，多实例/插件重载场景下共享同一份 `JOBS_FILE` 正是本模块存在的前提。

## 4. 作业持久化层：`lib/job-store.js`

### 4.1 路径身份与序列化闸门

- `normKey(p)`：`path.normalize` 后去掉尾分隔符，仅 `process.platform === 'win32'` 折叠大小写。与 `index.js::normPathKey` 同语义但独立一份，使本模块不反向依赖 `index.js`。在大小写敏感的平台不折叠，避免把 `/home/u/Foo` 与 `/home/u/foo` 误认成同一仓库。
- `serializeJobs(payload)`：`JSON.stringify` 的 replacer 闸门：
  - 遇到 `typeof value === 'function'` → 抛 `JobsStoreError`，`code = 'job-serialize-function'`。执行期依赖（如 `llm`、桥、`onProgress`/`onLog` 回调）应由新宿主按当前配置重建，不进快照。
  - 键名命中 `SECRET_KEY_RE = /api[-_]?key|secret|passw|authorization|private[-_]?key|(^|[-_])token$/i` → 抛 `JobsStoreError`，`code = 'job-secret-field'`。放宽到「包含」是因为真实事故里的键名是 `CODEWIKI_API_KEY` 这类环境变量名；不拦 `maxTokens`/`outputTokens` 等计数字段。
- `JobsStoreError`：携带 `code`、`path`、`detail`，便于上层把失败如实报给用户。

### 4.2 磁盘层：`createJobsStore`

`createJobsStore({ file, maxKept = 30, instanceTag = 'svc' })` 返回 `{ file, lockFile, instanceTag, load, loadIfChanged, loadForIdempotency, save, writeAtomic, acquireTickLock, releaseTickLock }`。

#### 读路径与损坏隔离

`fileSig()` 用 `mtimeMs:ctimeMs:size:ino`（主文件 + `.corrupt` 标记文件）构成磁盘签名，让 2s 面板轮询与每 tick 的 `mergeFromDisk`/`syncCancelFlags`/`flush` 在文件未变时仅需一次 `statSync`，不反复 `read + JSON.parse`。

`load()` 返回 `{ jobs, state, error?, quarantinedAt? }`：

| `state` | 触发条件 | 幂等安全性 |
| --- | --- | --- |
| `ok` | 合法 JSON 且 `data.jobs` 为数组 | `safe: true` |
| `missing` | 主文件 `ENOENT`，且 `.corrupt` 标记不存在 | `safe: true`（全新机器） |
| `unreadable` | 权限或 I/O 异常 | `safe: false`（fail-closed） |
| `corrupt` | JSON 解析失败、`jobs` 非数组，或主文件 `ENOENT` 但 `.corrupt` 标记存在 | `safe: false`（fail-closed） |

`loadForIdempotency()` 是直接暴露给幂等判定的前置闸门：返回 `{ ...snap, safe: snap.state === 'ok' || snap.state === 'missing' }`。调用方（JobService）必须在拒绝提交时把错误报给用户；具体文案属于 JobService 而非本模块。`loadIfChanged()` 在签名未变时返回 `{ unchanged: true, state: 'ok', safe: true }`，不返回共享缓存对象（调用方会原地修改 job）。

`quarantine(detail)` 在检测到内容损坏时把主文件 `renameSync` 成 `${file}.corrupt-${now}`（保留证据而非删除），再原子写一个 `${file}.corrupt` 标记 JSON（`{ quarantinedAt, detail, at }`）。**只要标记文件存在就 fail-closed**，哪怕极端断电留下空标记文件也不会误报 `missing/safe:true`。标记由一次成功写入末尾的 `clearCorruptMarker()` 清除，表示现场已恢复。

#### 写路径：`save` / `writeAtomic`

```mermaid
flowchart TD
  A["save(jobs)"] --> B["slice(-maxKept) + serializeJobs<br/>函数值/凭证闸门"]
  B --> C["writeAtomic(text)"]
  C --> D["同卷临时文件<br/>.basename.tmp-pid-rand"]
  D --> E["openSync + writeFileSync + fsyncSync<br/>失败则关闭并 unlink，抛 jobs-write"]
  E --> F["statSync(tmp).ino + renameSync(tmp, file)<br/>RENAME_RETRY_MS = 10/30/60/100ms"]
  F -->|成功| G["clearCorruptMarker()<br/>核对 inode 更新 lastKnownSig"]
  F -->|"EPERM/EBUSY 重试耗尽"| H["unlink(tmp)<br/>抛 jobs-rename"]
```

`writeAtomic` 的关键约束：
- 临时文件必须与目标**同目录同卷**，否则跨卷 `rename` 退化为复制，失去原子性。
- 顺序必须是先 `fsyncSync(fd)` 再 `renameSync`；反了会令断电后目标指向长度已知但内容空洞的文件。
- Windows 上 `rename` 会因另一实例正在 `readFileSync` 短暂 `EPERM/EBUSY`，退避重试 `[10, 30, 60, 100]ms`；用 `Atomics.wait` 同步睡眠（写盘路径不能 `await`）。
- 通过 `tmpIno === nowIno` 校验 rename 结果，避免缓存签名失真。

#### 跨进程 tick 锁：`acquireTickLock` / `releaseTickLock`

- `acquireTickLock({ staleMs = 60000 })`：以 `{ flag: 'wx' }` 创建 `${file}.lock`，内容为 `pid|instanceTag|Date.now()`。
  - `EEXIST` 时按锁文件 `stat.mtimeMs` 与**真实时钟** `Date.now()` 判活（不混用调用方合成的 `now`）；未超 `staleMs` 返回 `null` 让路；超时则强删后重抢一次，抢不到仍返回 `null`。
  - 其他错误抛 `JobsStoreError`（`code = 'jobs-lock'`）。
- `releaseTickLock(token)`：先读回锁内容，**校验等于自己的 token 才 unlink**，绝不删掉「已被别的实例超时接管」的锁。

### 4.3 现场合并、幂等与所有权

```mermaid
stateDiagram-v2
  [*] --> LEGACY: owner 为空（0.4.2 残留）
  [*] --> MINE: owner === instanceId
  MINE --> LIVE_OTHER: 别的实例接管并写入 owner
  LEGACY --> LIVE_OTHER: owner 已补齐且未超时
  LIVE_OTHER --> IDLE_NO_EXECUTOR: 停更超过 orphanTakeoverMs 且 stage 属于 queued/submitting
  LIVE_OTHER --> ORPHAN: 停更超过 orphanTakeoverMs 且持有执行器
  IDLE_NO_EXECUTOR --> MINE: adoptOrphan / planForeignJob
  ORPHAN --> MINE: adoptOrphan
```

| 导出项 | 语义 |
| --- | --- |
| `TERMINAL_STAGES` / `isTerminalStage` | `['done', 'partial', 'failed', 'cancelled']`；与 `index.js` 的 `JOB_TERMINAL = TERMINAL` 一致 |
| `NO_EXECUTOR_STAGES` | `['queued', 'submitting']`；排队/占位阶段没有在飞执行器，超时只意味着无人推进，不等于「原生执行器丢失」 |
| `OWNERSHIP` | `mine` / `legacy` / `live-other` / `idle-no-executor` / `orphan` |
| `FOREIGN_ACTION` | `leave` / `adopt` / `void` |
| `lastSeenAt(job)` | 取 `heartbeatAt`、`updatedAt`、`createdAt` 中 `Date.parse` 有效的**最大值**（`mergeFromDisk` 会整对象替换，时间戳可能不同步） |
| `classifyOwnership(job, { instanceId, now, orphanTakeoverMs })` | 无 owner → `legacy`；自己 → `mine`；时间戳损坏 → `legacy`；`now - last <= orphanTakeoverMs` → `live-other`；否则按 `NO_EXECUTOR_STAGES` 分 `idle-no-executor` / `orphan` |
| `planForeignJob(job, opts)` | `mine` / `live-other` → `leave`；`submitting` → `void`（未过凭证校验、无可续状态）；`queued && auto === true` → `void`（自动调度遗留项，下一轮扫描会重提并释放同仓幂等）；其余 → `adopt` |
| `heartbeat(job, { instanceId, now, everyMs = HEARTBEAT_MS })` | `HEARTBEAT_MS = 30000`；仅当 owner 是自己且距上次 `heartbeatAt` 超过 `everyMs` 才写 `heartbeatAt` 与 `updatedAt`，避免 `jobs.json` 整文件过度重写 |
| `adoptOrphan(job, { instanceId, now })` | 写 `owner`、`ownerAdoptedAt`、`heartbeatAt`、`updatedAt` |
| `findActiveJob(jobs, cwd, { keyOf = normKey })` | 同仓幂等查找：跳过终态，按 `normKey(j.cwd)` 匹配，返回 `createdAt` **最新**的一条（历史遗留同仓多条活动记录时恢复最近一次提交） |
| `reassignSession(job, sessionId)` | 会话变更记账：`sessionOwnerHistory` 保留最近 10 条 `{ from, to, at }`，更新 `sessionId` |

`mergeJobLists({ mine, disk, dirtyIds })` 合并内存与磁盘现场，返回 `{ jobs, changed }`：

1. 磁盘有而内存无 → 加入。
2. `dirtyIds` 中的 job（本实例有未落盘改动）→ 内存对象为唯一现场，不反向覆盖；但磁盘的 `cancelRequested === true` 必须合并进内存（多实例并发取消不可丢）。
3. 终态不复活：内存终态而磁盘非终态 → 保留内存终态（同样合并磁盘取消标记）；磁盘终态而内存非终态 → 采用磁盘终态。
4. 其余按 `updatedAt` 字符串比较取更新者；有变更时按 `createdAt` 升序返回新数组。

`index.js::createJobService` 在此基础上还做了幽灵任务回收（owner 与脏集合均不属于本实例且磁盘已删除的任务从内存移除），并把它作为 `mergeFromDisk()` 的调用方；`flush()` 用 `dirtyIds` 保护本实例改动、先吸收磁盘的终态与取消标记再 `store.save(jobs)`。

### 4.4 原生通道快照与重放裁决

`snapshotNativeRun(job, { channel, attempt, docsDir, rawTreeRoot, now })`（`NATIVE_SNAPSHOT_VERSION = 1`）生成可序列化快照：

- **收集**：`channel.{ python, entry, timeoutMs, scope }`、`scope`、`kind`、`language`、`rawTreeRoot`、`docsDir`、`attempt`、`capturedAt`。
- **明确不收**：`llm` 服务、随机端口与占位 key 的 `bridge`、`onProgress`/`onLog` 回调、任何 provider 凭证。这些属于「当前宿主」，重启后必须由新宿主重建；落盘只会留下过期指针（死掉的桥端口）或泄密面。

`planNativeReplay(job, { maxAttempts = NATIVE_MAX_ATTEMPTS_DEFAULT = 3, exists })` 决定宿主重启后是否重跑原生编译：

```mermaid
flowchart TD
  A["planNativeReplay(job)"] --> B{"isTerminalStage?"}
  B -->|是| Z1["replayable: false<br/>任务已是终态"]
  B -->|否| C{"cancelRequested === true?"}
  C -->|是| Z2["replayable: false<br/>cancelled: true<br/>取消是终态，不复活"]
  C -->|否| D{"nativeChannel 有 python 与 entry?"}
  D -->|否| Z3["replayable: false<br/>缺少引擎快照，提示重新提交"]
  D -->|是| E{"nativeSnapshot.attempt >= maxAttempts?"}
  E -->|是| Z4["replayable: false<br/>exhausted: true<br/>防止崩溃循环无限烧全量编译"]
  E -->|否| F{"prevDocsDir 存在?"}
  F -->|是| G["replayable: true<br/>attempt + 1<br/>resumeDocsDir = prevDocsDir"]
  F -->|否| H["replayable: true<br/>attempt + 1<br/>resumeDocsDir = null"]
```

旧行为（`nativeStarted === true` 且内存无执行器 → 直接 `failed`）把「执行器丢了」误当成「不可续」。原生通道输入本就在快照里，重启后完全可重放；`resumeDocsDir` 用于保留宿主强杀前引擎已提交的叶子终态，重放时只补水缺失状态，不覆盖它（Python 适配器按签名决定是否续用）。`index.js::tickNative` 在 `job.nativeStarted === true` 且本实例无在跑执行器时调用本函数，不可重放则 `fail(job, replay.reason)`。

## 5. 事件日志层：`lib/job-logs.js`

### 5.1 文件格式与生命周期

一任务一文件：`logFileOf(jobId) = path.join(LOG_ROOT, `${String(jobId).replace(/[^\w.-]/g, '_')}.ndjson`)`。文件名过滤非 `[\w.-]` 字符，保证 `jobId` 无法越出 `LOG_ROOT`。

`serialize(jobId, entry)` 把每条事件压成一行固定形状：

```json
{"jobId":"job-xxx","at":"2026-01-01T00:00:00.000Z","phase":"bridge","kind":null,"method":"POST","path":"/v1/chat/completions","status":200,"ms":1234}
```

- `at` 缺省取当前 ISO 时间；`phase`、`kind` 缺省为 `null`；固定字段后展开 `...entry`（`entry` 中的 `jobId` 会被删除后由外层统一注入，保证同一文件里字段形状一致）。
- 事件来源：`index.js::recordNativeLog` 汇总 `runEngine` 的 `onLog`（`phase: 'engine'` 的 stderr/进度/terminate 等）、`startLlmBridge` 的 `onLog`（`phase: 'bridge'` 的请求/状态码/usage/熔断事件）与医生探测（`phase: 'doctor'`），以及按 `stage|percent|writtenCount` 去重后的进度帧（`kind: 'progress'`）。
- 桥的日志只记方法、路径、状态码、耗时与 token 用量，绝不记请求头/body/占位 key（见 [LLM_and_OpenAI_Bridges](llm-and-openai-bridges.md)）。

### 5.2 写入与读回

```mermaid
sequenceDiagram
  participant Eng as "原生引擎 / 模型桥"
  participant Svc as "index.js::recordNativeLog"
  participant Log as "lib/job-logs.js::appendLog"
  participant Disk as "<jobId>.ndjson"
  participant Web as "/api/codewiki/logs"
  participant UI as "client.js::engineLogBlock"

  Eng->>Svc: "onLog(entry) / onProgress(p) 去重"
  Svc->>Svc: "job.nativeLogs 留最近 40 条<br/>bridge 请求采样进 job.tpsSamples<br/>touch(job)"
  Svc->>Log: "appendLog(job.id, item)"
  Log->>Disk: "mkdirSync(LOG_ROOT, recursive) + appendFileSync(serialize)"
  Log->>Log: "trimIfNeeded: 超过 MAX_LOG_BYTES 时保留后半段行"
  alt "写入成功"
    Log-->>Svc: "true → job.logError = null"
  else "写入失败"
    Log-->>Svc: "false → job.logError 提示临时目录权限<br/>note(job, ...) 显式可见"
  end
  UI->>Web: "GET /api/codewiki/logs?jobId=&limit="
  Web->>Svc: "service.findSummary(jobId)"
  Web->>Log: "logStats(jobId) + readLogTail(jobId, limit)"
  Log->>Disk: "readFileSync 后取末尾 n 行，逐行 JSON.parse"
  Web-->>UI: "{ jobId, stage, channel, logError, stats, entries }"
```

| 函数 | 行为与容错 |
| --- | --- |
| `appendLog(jobId, entry)` | 返回 `true`/`false`，**不抛**：日志是观测，不能打断编译；调用方必须把失败如实报出（`job.logError`），不许静默 |
| `trimIfNeeded(file)` | 超过 `MAX_LOG_BYTES` 时按行切掉前一半（`lines.slice(Math.floor(lines.length / 2))`），保留最近现场；截断失败只让文件继续变大，不打断编译 |
| `readLogTail(jobId, limit = 200)` | `limit` 夹到 `[1, 5000]`，读末尾 N 行；坏行（外部改动/不完整写入）逐行 `JSON.parse` 跳过，文件不存在返回 `[]` |
| `logStats(jobId)` | 返回 `{ path, bytes, updatedAt }`（`mtime.toISOString()`）；文件不存在时 `{ path, bytes: 0, updatedAt: null }` |

### 5.3 展示路径与两端分工

`index.js::jobSummary` 同时给出双通道数据，二者缺一不可：

- `nativeLogs`：`job.nativeLogs` 最近 40 条经 `nativeLogBrief` 裁剪（字符串截断到 500 字符，仅保留 `at`/`phase`/`kind`/`detail`/`method`/`path`/`status`/`ms`/`text`/`message`/`reason`/`tools`），供面板 2s 轮询即时查看。
- `logFile`：原生通道时为 `logFileFor(job.id)`，面板 `engineLogBlock` 显示其绝对路径，引导按需翻全量 NDJSON，避免把轮询变成大文件下载。
- `logError`：落盘失败时的显式告警，直接渲染在日志折叠区。

`installWebServer` 注册的 `GET /api/codewiki/logs?jobId=&limit=` 使用 `auth: 'anonymous'` + 回环守卫 `guard`（非回环请求返回 `403 loopback only`），响应 `{ jobId, stage, channel, logError, stats: logStats(jobId), entries: readLogTail(jobId, limit) }`；缺 `jobId` 返回 400。

## 6. 与 JobService 的协同流程

```mermaid
flowchart TD
  A["submit(params)"] --> B["mergeFromDisk() 吸收其他实例现场"]
  B --> C{"loadForIdempotency().safe?"}
  C -->|"false (corrupt/unreadable)"| X["拒绝推进并报错<br/>fail-closed，避免重复编译"]
  C -->|"true"| D["findActiveJob(jobs, cwd)<br/>normKey 同仓幂等"]
  D -->|命中| E["reassignSession + touch + flush<br/>返回既有任务"]
  D -->|未命中| F["创建 submitting 占位 → 凭证校验 → setStage<br/>flush() 先落盘再 tick()"]
  G["tick()"] --> H["acquireTickLock()<br/>拿不到则本轮让路"]
  H --> I["mergeFromDisk + syncCancelFlags + heartbeat"]
  I --> J["planForeignJob 处置他实例任务<br/>leave / void / adopt"]
  J --> K["推进任务 / 取消 / 原生重放"]
  K --> L["flush(): 合并终态与取消标记 → save()<br/>原子替换 jobs.json"]
  L --> M["finally: releaseTickLock(token)"]
  F -.->|"onLog / onProgress"| N["appendLog → NDJSON"]
  K -.->|"onLog / onProgress"| N
```

关键协同点：

1. **取消跨实例生效**：`index.js::syncCancelFlags` 在每轮 tick 开头从磁盘拾取 `cancelRequested`；`flush()` 在合并时同样不允许内存覆盖磁盘取消标记。无执行器的 `queued` 任务由 `cancel()` 立即写 `cancelled` 落盘，不必等 tick。
2. **停止即失效**：`stop()` 置 `stopped = true`，`tick` 入口与 `flush` 均让路，避免飞行中的旧 tick 用过期内存快照把其他实例已推进到终态的任务「复活」。
3. **启动清理**：`createJobService` 启动即移除位于系统临时目录的终态任务以及 worktree/空壳目录上的历史任务，并立即 `saveJobs` 落盘——仅标脏会被 `mergeFromDisk` 吸回磁盘残留。这是 `MAX_JOBS_KEPT` 与日志寿命之外任务现场的另一类截断来源，进一步凸显 NDJSON 独立落盘的必要性。
4. **历史截断与仓库清单分离**：`jobs.json` 仅保留最近 30 条；已知仓库清单由 `index.js::reposFileFor` 派生为 `dsh-codewiki-repos.json` 独立保存，使 `findActiveJob` 与自动调度不会因历史截断而失忆。

## 7. 故障语义速查

| 故障场景 | 模块行为 | 上层可见结果 |
| --- | --- | --- |
| `jobs.json` 写入中断（半写） | `writeAtomic` 只替换临时文件再 rename；旧版保留 | 下次 `load` 仍是完整上一版 |
| `jobs.json` 外部损坏 / 非法 JSON | `quarantine` 改名留证 + 写 `.corrupt` 标记，返回 `corrupt` | `loadJobs` / `mergeFromDisk` 抛错，拒绝提交与推进；直到一次成功 `save` 清除标记 |
| `jobs.json` 权限不可读 | 返回 `unreadable`，`safe: false` | 同上 fail-closed |
| 主文件不存在但 `.corrupt` 标记仍在 | 返回 `corrupt` 而非 `missing` | 隔离瞬间到恢复写入之间不会 fail-open |
| Windows `rename` 短暂占用 | 退避 `[10,30,60,100]ms` 重试 | 多数竞争自愈；耗尽抛 `jobs-rename` |
| 锁文件残留（进程崩溃） | 按 `mtime` 与 `staleMs = 60000` 强删重抢；释放时校验 token | 死锁可被接管，且不会误删对方锁 |
| `job` 中出现函数或凭证字段 | `serializeJobs` 抛 `JobsStoreError` | 写盘失败显式暴露，不产生缺字段/泄密快照 |
| 宿主重启后原生执行器丢失 | `planNativeReplay` 按快照裁决重跑（上限 3 次），取消/终态不复活 | 用户不必手工重提；崩溃循环有刹车 |
| 引擎日志写入失败 | `appendLog` 返回 `false` 不抛 | `job.logError` 与 `notes` 明确提示临时目录权限，内存仍留最近 40 条 |
| NDJSON 日志文件过大 | `trimIfNeeded` 丢弃前一半行 | 保留最近现场，临时目录不失控 |
| NDJSON 含坏行 | `readLogTail` 跳过坏行 | 能读多少给多少，不抛错 |
