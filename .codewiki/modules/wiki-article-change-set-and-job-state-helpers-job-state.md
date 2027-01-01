---
title: 作业状态、引擎事件日志与更新记录辅助层
type: module
source_files:
  - lib/job-logs.js
  - lib/job-store.js
  - lib/update-record.js
tags: []
generated_by: fsoft-native
fsoft_page: Shared_platform_and_wiki_domain_foundation/Wiki_article,_change-set_and_job_state_helpers/Wiki_article,_change-set_and_job_state_helpers_job_state.md
---
# 作业状态、引擎事件日志与更新记录辅助层

本页文档化 `dsh-codewiki` 的**作业状态辅助层**，由三个低耦合、可单测的模块组成：

- `lib/job-store.js`：作业现场（`jobs.json`）的原子持久化、损坏隔离、跨实例合并与原生通道重放裁决；
- `lib/job-logs.js`：引擎事件 NDJSON 日志的追加、截断与读回；
- `lib/update-record.js`：一次编译「做了什么、为什么、是否完整」的机读更新记录与终态裁决。

它们从 `index.js` 的 `createJobService` 中抽出，使跨进程作业语义不再依赖「起两个真宿主」才能验证。本模块是父模块 [Wiki_article,_change-set_and_job_state_helpers](wiki-article-change-set-and-job-state-helpers.md) 的子模块，与兄弟模块 [Wiki_article,_change-set_and_job_state_helpers_article_contract](wiki-article-change-set-and-job-state-helpers-article-contract.md)、[Wiki_article,_change-set_and_job_state_helpers_change_set](wiki-article-change-set-and-job-state-helpers-change-set.md) 共同构成共享平台与 Wiki 领域基础层；整体包结构、配置与装法见 [Build,_patch,_manifest_and_environment_configuration](build-patch-manifest-and-environment-configuration.md) 和 [Shared_platform_and_wiki_domain_foundation](shared-platform-and-wiki-domain-foundation.md)。

## 1. 模块定位与系统关系

三个模块的共同目标是让**作业状态在进程死亡、宿主重启、多实例并存之后仍然可信且可解释**：

| 关注点 | 旧实现的问题 | 本层的解法 |
| --- | --- | --- |
| 作业现场持久化 | 直接 `writeFileSync` 覆盖；写一半崩溃得到截断 JSON，`loadJobs` 的 catch 当成「没有任务」，同一仓库被双提交 | 临时文件 + `fsync` + `rename` 原子替换；显式区分 `ok/missing/corrupt/unreadable`，幂等判定 fail-closed |
| 多实例协调 | `tick` 用过期内存快照互相覆盖、无条件删锁 | 文件签名缓存、`dirtyIds` 合并保护、带 `instanceTag` 的归属校验锁、心跳与孤儿接管 |
| 宿主重启后续跑 | 执行器丢失即判 `failed`，跑了一半的仓库没有成果 | 可重放配置快照 `snapshotNativeRun` + 有次数上限的 `planNativeReplay` |
| 引擎可观测性 | 日志只在 `job.nativeLogs` 最近 20 条内存里，99 分钟编译只剩最后 3 分钟 | 仓库外 NDJSON 落盘、体积上限自动折半、`/api/codewiki/logs` 按需读回 |
| 终态与基线 | 只留 `writtenCount/failedCount`，1 篇成功 19 篇失败也报「完成」并推进基线 | `judgeOutcome` 汇总 6 类 blocker，区分 `done/partial/failed/cancelled`；`partial` 不推进基线 |

```mermaid
flowchart TB
  subgraph ENTRY["入口与编排"]
    IDX["index.js: createJobService"]
    WEB["index.js: installWebServer"]
    PANEL["client.js: CodewikiPanel"]
  end
  subgraph STATE["本模块：lib/"]
    JS["job-store.js<br/>createJobsStore / normKey / 合并与裁决"]
    JL["job-logs.js<br/>appendLog / readLogTail / logStats"]
    UR["update-record.js<br/>judgeOutcome / buildUpdateRecord / isTerminalStage"]
  end
  subgraph ENGINE["Wiki_generation_and_quality_engine"]
    NR["lib/engine/native-run.js"]
    QG["lib/engine/quality-gate.js: gateNativeOutput"]
    CV["lib/engine/contract.js: validateEngineResult"]
  end
  subgraph DISK["仓库外磁盘"]
    JOBS["jobs.json + .lock + .corrupt"]
    NDJSON["<jobId>.ndjson"]
    REC["native-records/<jobId>/temp/update-record.json"]
  end

  IDX -->|"load / save / tick 锁"| JS
  IDX -->|"appendLog / logFileOf"| JL
  IDX -->|"buildUpdateRecord / saveUpdateRecord / TERMINAL"| UR
  IDX -->|"runNativeJob"| NR
  NR --> QG
  NR --> CV
  WEB -->|"readLogTail / logStats"| JL
  WEB -->|"service.list / findSummary"| IDX
  PANEL -->|"2s 轮询 /api/codewiki/jobs, /api/codewiki/logs"| WEB
  QG -->|"outcome / blockers"| IDX
  JS <--> JOBS
  JL <--> NDJSON
  UR --> REC
```

上游命令与作业入口（工具注册、提交、取消、`worker` 并发辅助）见 [Extension_command_and_job_entrypoints](extension-command-and-job-entrypoints.md)；面板轮询与日志折叠展示见 [Codewiki_UI_panel](codewiki-ui-panel.md)；引擎质量门与终态语义见 [Wiki_generation_and_quality_engine/Engine_documentation_quality_and_mapping](engine-documentation-quality-and-mapping.md)。

## 2. 核心 API 一览

### 2.1 `lib/job-store.js`

| 导出 | 类型 | 职责 |
| --- | --- | --- |
| `JOBS_SCHEMA` | 常量 `2` | 作业文件格式版本 |
| `JobsStoreError` | 类 | 带 `code` / `path` / `detail` 的存储异常 |
| `normKey(p)` | 纯函数 | 路径身份键：归一化、去尾分隔符，仅 `win32` 折叠大小写 |
| `serializeJobs(payload)` | 纯函数 | JSON 序列化闸门：拒绝函数值与疑似凭证键名 |
| `createJobsStore({ file, maxKept = 30, instanceTag = 'svc' })` | 工厂 | 返回 `load / loadIfChanged / loadForIdempotency / save / writeAtomic / acquireTickLock / releaseTickLock` |
| `TERMINAL_STAGES`、`isTerminalStage` | 常量/函数 | 终态集合 `done / partial / failed / cancelled` |
| `NO_EXECUTOR_STAGES` | 常量 | 无在飞执行器的阶段 `queued / submitting` |
| `OWNERSHIP`、`FOREIGN_ACTION` | 常量 | 归属分类与外来任务处置枚举 |
| `lastSeenAt`、`classifyOwnership`、`planForeignJob` | 纯函数 | 心跳与孤儿判定、跨实例接管/作废裁决 |
| `heartbeat`、`adoptOrphan`、`findActiveJob`、`reassignSession` | 纯函数 | 心跳节流、接管记账、同仓幂等、会话归属迁移 |
| `mergeJobLists({ mine, disk, dirtyIds })` | 纯函数 | 内存现场与磁盘现场合并 |
| `NATIVE_SNAPSHOT_VERSION`、`NATIVE_MAX_ATTEMPTS_DEFAULT` | 常量 `1` / `3` | 原生重放快照版本与最大连续中断次数 |
| `snapshotNativeRun`、`planNativeReplay` | 纯函数 | 执行配置快照与重启后重跑裁决 |

> `isTerminalStage` 在 `lib/job-store.js` 与 `lib/update-record.js` 中各有一份、语义一致。`index.js` 直接以 `update-record.js` 的 `TERMINAL` 作为 `JOB_TERMINAL`。

### 2.2 `lib/job-logs.js`

| 导出 | 职责 |
| --- | --- |
| `logFileOf(jobId)` | 生成仓库外 NDJSON 路径，`jobId` 中非 `[\\w.-]` 字符替换为 `_` |
| `appendLog(jobId, entry)` | 追加单条固定形状事件；成功返回 `true`，失败返回 `false` 且不抛出 |
| `readLogTail(jobId, limit = 200)` | 读回最近 N 条（`1..5000`），跳过坏 JSON 行 |
| `logStats(jobId)` | 返回 `{ path, bytes, updatedAt }`，文件缺失时 `bytes: 0, updatedAt: null` |

### 2.3 `lib/update-record.js`

| 导出 | 职责 |
| --- | --- |
| `UPDATE_RECORD_VERSION`、`UPDATE_RECORD_REL` | `1` / `'temp/update-record.json'` |
| `TERMINAL`、`isTerminalStage(stage)` | 终态集合与判定 |
| `judgeOutcome({ plan, results, options })` | 由逐篇结果、计划、质量闸门算出 `{ outcome, blockers, canAdvanceBaseline, writtenCount, failedCount }` |
| `buildUpdateRecord({...})` | 组装版本化可机读记录 |
| `recordPath(wikiPath)` | 拼接 `<wikiPath>/temp/update-record.json` |
| `saveUpdateRecord(wikiPath, record, fsImpl = fs)` | 落盘记录，返回 `{ ok, path }` 或 `{ ok: false, reason }` |
| `describeOutcome(outcome, blockers)` | 面板/工具中文文案 |

## 3. 作业持久化层：`lib/job-store.js`

### 3.1 四条硬不变量

1. **A（原子替换）**：`jobs.json` 永远只由「写同卷临时文件 → `fsync` → `rename`」替换，读者只会看到上一版或新版，不存在半写状态。
2. **B（fail-closed）**：读不出来时不允许当成「没有活动任务」。只有 `ok | missing` 才能作为幂等判定的前提；`corrupt` / `unreadable` 必须拒绝提交，否则同一仓库会被重复执行。
3. **C（凭证与函数禁入）**：`JSON.stringify` 对函数值静默丢弃（执行期依赖如 `llm` 会悄悄消失），且凭证不得进入 `jobs.json`。`serializeJobs` 主动检测并抛 `JobsStoreError`：
   - 函数值 → `code: 'job-serialize-function'`；
   - 命中 `SECRET_KEY_RE = /api[-_]?key|secret|passw|authorization|private[-_]?key|(^|[-_])token$/i` 的键 → `code: 'job-secret-field'`；
   - `maxTokens` / `outputTokens` 这类计数键**不**拦截（面板需要、且不含凭证）。
4. **D（取消是终态）**：`cancelRequested` 不可逆，任何重放、合并、接管裁决都不得复活被取消的任务。

`normKey` 与 `index.js` 的 `normPathKey` 同语义，但此处刻意独立一份，使本模块不反向依赖 `index.js`；`index.js` 的 `submit` 与 `findActive` 依赖它保证「同一仓库不同写法（尾分隔符、盘符大小写）」命中同一幂等记录。

### 3.2 磁盘读写与损坏隔离

`createJobsStore` 维护三个文件与一个内存签名：

- 主文件 `file`（`index.js` 默认 `process.env.DSH_CODEWIKI_JOBS_FILE || path.join(os.tmpdir(), 'dsh-codewiki-jobs.json')`）；
- 锁文件 `${file}.lock`；
- 损坏标记 `${file}.corrupt`，以及隔离备份 `${file}.corrupt-${now}`；
- `lastKnownSig`：由主文件与 `.corrupt` 标记的 `mtimeMs:ctimeMs:size:ino` 组合而成，使面板 2s 轮询与每轮 tick 的 `loadIfChanged()` 在未变化时只需一次 `statSync`。

```mermaid
flowchart TD
  A["load()"] --> B{"readFileSync(file)"}
  B -->|"ENOENT"| C{"存在 .corrupt 标记?"}
  C -->|"是"| D["state: corrupt, safe: false<br/>上一版损坏已被隔离"]
  C -->|"否"| E["state: missing, safe: true<br/>全新机器，可按空处理"]
  B -->|"其他 I/O 错误"| F["state: unreadable, safe: false"]
  B -->|"成功"| G{"JSON.parse 且 jobs 是数组?"}
  G -->|"否"| H["quarantine(): 改名保留证据 + 原子写 .corrupt<br/>state: corrupt, safe: false"]
  G -->|"是"| I["state: ok, safe: true<br/>更新 lastKnownSig"]
  D --> J["loadForIdempotency()<br/>仅 ok | missing 放行"]
  E --> J
  F --> K["拒绝提交，报错给用户<br/>fail-closed"]
  H --> K
  I --> J
```

关键实现细节：

- `loadForIdempotency()` 返回 `{ ...snap, safe: snap.state === 'ok' || snap.state === 'missing' }`。这是幂等判定的**前置闸门**，由调用方接到报错逻辑中（`index.js` 的 `mergeFromDisk()` 在 `!snap.safe` 时抛错并由 `tick()` 记录中止，`loadJobs()` 在损坏时抛错拒绝启动服务）。
- `quarantine(detail)` 把损坏主文件改名为 `${file}.corrupt-${now}`（保留证据而非删除），再用临时文件原子写 `${file}.corrupt` 标记。即便标记 JSON 写坏，只要标记文件存在，`load()` 的 ENOENT 分支即返回 `corrupt`，不会误报 `missing/safe:true`。
- `writeAtomic(text)` 临时文件与 `file` **同目录同卷**（跨卷 rename 会退化为复制、失去原子性）；先 `fsyncSync(fd)` 再 `renameSync`，Windows 上因目标被另一实例短暂占用引发的 EPERM/EBUSY 按 `[10, 30, 60, 100]` ms 退避重试（`Atomics.wait` 精确睡眠），仍失败抛 `code: 'jobs-rename'`。成功替换后 `clearCorruptMarker()`，现场恢复。
- `save(jobs)` 只保留最后 `maxKept` 条（`index.js` 中 `MAX_JOBS_KEPT = 30`），并写入 `{ schema: JOBS_SCHEMA, savedAt, jobs }`。

### 3.3 跨进程 tick 锁

`acquireTickLock({ staleMs = 60000 })` 以 `flag: 'wx'` 创建 `${file}.lock`，内容为 `${process.pid}|${instanceTag}|${Date.now()}`：

- 锁存活判定仅使用文件系统 `mtime` 与真实时钟 `Date.now()`，避免合成时钟混入导致负年龄、崩溃锁永远无法接管；
- 超过 `staleMs` 后强删并重抢一次；`releaseTickLock(token)` 校验 token 归属，绝不误删已被其他实例接管的锁；
- `index.js` 的 `tick()` 在 `finally` 中释放锁，并以 `ticking` 与 `stopped` 双重标记防止并发推进与停止后的过期 flush 复活任务。

### 3.4 现场合并、心跳与所有权

`index.js` 中同一台机器可能存在多个宿主窗口，各自持有 `createJobService` 的内存 `jobs`，共享一份 `jobs.json`。本层提供纯函数裁决：

- `lastSeenAt(job)`：取 `heartbeatAt / updatedAt / createdAt` 中可解析时间戳的**最大值**（磁盘版本整体替换内存版本时两组时间戳可能不同步）。
- `classifyOwnership(job, { instanceId, now, orphanTakeoverMs })`：

| 条件 | 归属 |
| --- | --- |
| `owner` 为空 | `legacy`（0.4.2 之前残留，任何实例可接手续查） |
| `owner === instanceId` | `mine` |
| 时间戳损坏（`NaN`） | `legacy`（无法证明对方活着） |
| `now - lastSeenAt <= orphanTakeoverMs` | `live-other` |
| 超时且 `stage ∈ NO_EXECUTOR_STAGES` | `idle-no-executor` |
| 超时且其他阶段 | `orphan` |

- `planForeignJob(job, { instanceId, now, orphanTakeoverMs })` 把上述归属转成处置动作：

```mermaid
flowchart TD
  A["planForeignJob(job)"] --> B{"classifyOwnership"}
  B -->|"mine 或 live-other"| C["LEAVE：本轮不动"]
  B -->|"idle-no-executor 或 orphan 或 legacy"| D{"stage"}
  D -->|"submitting"| E["VOID：提交未完成，无可续状态"]
  D -->|"queued 且 auto === true"| F["VOID：自动调度遗留排队项<br/>下一轮扫描会重新提交"]
  D -->|"其他"| G["ADOPT：adoptOrphan 接管推进"]
```

`queued` / `submitting` 没有在飞执行器，超时不代表「执行器丢失」，因此不能按孤儿直接判失败；作废它们可以释放项目闸门与同仓幂等记录（否则宿主重启前的排队项永久卡住，用户连重试都做不到）。`index.js` 默认 `ORPHAN_TAKEOVER_MS = max(60000, env || 5 * 60 * 1000)`。

- `heartbeat(job, { instanceId, everyMs = HEARTBEAT_MS = 30000 })`：仅当 `owner === instanceId` 且距上次 `heartbeatAt` 超过节流窗口时更新 `heartbeatAt / updatedAt`，避免整文件重写过密。
- `adoptOrphan(job, { instanceId })`：写入 `owner`、`ownerAdoptedAt`、`heartbeatAt`、`updatedAt`。
- `findActiveJob(jobs, cwd, { keyOf = normKey })`：同仓返回**最新**一条非终态任务（历史遗留可能挂多条活动记录，恢复最近那次提交）。`reassignSession(job, sessionId)` 在另一会话再次提交同仓时更新 `sessionId`，并向 `sessionOwnerHistory` 追加记录（保留最近 10 条）。
- `mergeJobLists({ mine, disk, dirtyIds })` 的合并优先级：
  1. 磁盘有新 id → 吸收；
  2. `dirtyIds` 中的 job 以内存为准，但磁盘上的 `cancelRequested === true` 必须合并进来；
  3. 内存已终态、磁盘非终态 → 终态不复活，仅吸收取消标记；
  4. 磁盘已终态、内存非终态 → 磁盘胜出；
  5. 其余比较 `updatedAt` 字符串大小，较大者胜出；最终按 `createdAt` 排序。

### 3.5 原生通道重放裁决

宿主重启后执行器只存在于内存中，但原生通道的全部输入本来就在 job 上。`snapshotNativeRun(job, { channel, attempt, docsDir, rawTreeRoot, now })` 只序列化可原样再下发的执行配置（`version: 1`、`channel.{python, entry, timeoutMs, scope}`、`scope`、`kind`、`language`、`rawTreeRoot`、`docsDir`、`attempt`、`capturedAt`），明确排除 `llm` 服务、随机端口 + 占位 key 的 bridge、`onProgress/onLog` 回调与任何 provider 凭证——它们属于「当前宿主」，重启后必须重建。

`planNativeReplay(job, { maxAttempts = 3, exists })` 裁决是否重跑：

```mermaid
flowchart TD
  A["planNativeReplay(job)"] --> B{"isTerminalStage?"}
  B -->|"是"| Z["replayable: false<br/>任务已是终态"]
  B -->|"否"| C{"cancelRequested === true?"}
  C -->|"是"| Y["replayable: false, cancelled: true<br/>取消是终态，不复活"]
  C -->|"否"| D{"nativeChannel 有 python 与 entry?"}
  D -->|"否"| X["replayable: false<br/>缺引擎快照，须重新提交"]
  D -->|"是"| E{"nativeSnapshot.attempt >= maxAttempts?"}
  E -->|"是"| W["replayable: false, exhausted: true<br/>崩溃循环保护，停止重跑"]
  E -->|"否"| F["replayable: true, attempt + 1<br/>resumeDocsDir = 存在的旧 docsDir 或 null"]
```

其中 `resumeDocsDir` 对应宿主强杀时 `startNativeRun` 的 `finally` 未执行、临时目录里保留的引擎已提交叶子终态：重放时只补水缺失状态，不覆盖它（Python 适配器按签名决定能否续用）。`index.js` 的 `tickNative` 在 `job.nativeStarted === true` 时调用本函数；不可重放时直接 `fail(job, replay.reason)`。

## 4. 引擎事件日志：`lib/job-logs.js`

### 4.1 设计动机与落盘策略

引擎日志此前只留在 `job.nativeLogs` 最近 20 条内存里：不序列化、不进 `jobSummary`；真机上一次 99 分钟编译结束后只能查到最后 3 分钟（20 条桥请求），且宿主重启或任务被 `MAX_JOBS_KEPT` 截断时全部消失。日志是事后解释「为什么慢、为什么 partial」的唯一依据，因此必须**在进程死掉之后还活着**，并且**放在仓库外**（与更新记录的原生通道同源理由：写入 `.codewiki/` 会变成提交之后的未跟踪文件，每轮都脏工作区）。

- 根目录 `LOG_ROOT = process.env.DSH_CODEWIKI_LOG_DIR || path.join(os.tmpdir(), 'dsh-codewiki-logs')`；
- 单任务上限 `MAX_LOG_BYTES = Math.max(64 * 1024, Number(process.env.DSH_CODEWIKI_LOG_MAX_BYTES) || 2 * 1024 * 1024)`（默认 2MB，覆盖一次约 28 篇文章编译的数百到数千条事件，同时不让临时目录失控）；
- 事件固定形状：`{ at, jobId, phase, kind, ...entry }`，一行一条 JSON（NDJSON），避免同一文件里出现多种无法解析的形状。

### 4.2 写入、截断与读回

```mermaid
flowchart LR
  E["onProgress / onLog<br/>引擎事件"] --> R["index.js: recordNativeLog"]
  R --> M["job.nativeLogs 最近 40 条<br/>经 nativeLogBrief 裁剪"]
  R --> A["appendLog(jobId, entry)"]
  A -->|"true"| OK["job.logError = null"]
  A -->|"false，不抛"| ERR["job.logError = 写入失败提示<br/>+ note(job) 如实上报"]
  A --> T["trimIfNeeded(file)<br/>超过 MAX_LOG_BYTES 丢弃前一半行"]
  R --> S["job.tpsSamples 最近 200 个<br/>桥请求吞吐采样"]
  Q["GET /api/codewiki/logs<br/>?jobId=&limit="] --> L["readLogTail(jobId, limit)"]
  Q --> ST["logStats(jobId)"]
  L --> P["面板 engineLogBlock / 排查者"]
  ST --> P
```

关键语义：

- `appendLog` 的写失败**返回 `false` 而不抛**，日志是观测手段，不能因它打断编译；但 `index.js` 的 `recordNativeLog` 必须把失败显式写进 `job.logError` 与 `job.notes`，不许静默。
- `trimIfNeeded` 在文件超过 `MAX_LOG_BYTES` 时按行切掉前一半，保留最近现场；截断失败仅意味着文件继续变大，不打断编译。
- `readLogTail` 将 `limit` 夹在 `1..5000`（默认 200），逐行 `JSON.parse`，坏行跳过——外部改动或不完整写入时「能读多少给多少」比抛错更有用。
- `index.js` 的 `jobSummary` 给出 `logFile: job.channel === 'native' ? logFileFor(job.id) : null`、`nativeLogs`（最近 40 条经 `nativeLogBrief` 裁剪）与 `logError`；完整 NDJSON 由 `installWebServer` 注册的 `GET /api/codewiki/logs` 端点按需翻取（仅回环访问，`auth: 'anonymous'` + loopback guard），避免 2s 面板轮询下载大文件。

## 5. 更新记录与终态裁决：`lib/update-record.js`

### 5.1 终态语义

`TERMINAL = new Set(['done', 'partial', 'failed', 'cancelled'])`，`isTerminalStage(stage)` 服务于所有「任务是否结束」的闸门（`JOB_TERMINAL`、项目闸门、取消入口、面板活跃判定）。四种终态的含义：

| 终态 | 含义 | 基线 |
| --- | --- | --- |
| `done` | 完整成功：计划内必需文章全部写好、变更全部有归属、质量闸门全过 | 可推进 |
| `partial` | 部分完成：已成功文章可入库，但「全部已消化」不成立 | 不推进，下轮继续消费未消化变化 |
| `failed` | 失败：无可交付成果（0 篇成功，或硬性前置条件缺失） | 不推进 |
| `cancelled` | 取消是终态，绝不复活 | 不推进 |

### 5.2 `judgeOutcome` 的 blocker 分类与基线判据

`judgeOutcome({ plan = null, results = [], options = {} })` 输入：
- `plan`：`planUpdate` 产物（`full` 编译可为 `null`）；
- `results`：`[{ name, ok, error?, stopReason? }]` 逐篇落盘结果；
- `options`：`{ expectedNames, qualityIssues, indexOk, cancelled, extraBlockers }`，其中 `expectedNames` 是 `full` 编译无 `plan` 时的任务清单。

```mermaid
flowchart TD
  A["judgeOutcome"] --> B{"options.cancelled?"}
  B -->|"是"| Z["outcome: cancelled<br/>canAdvanceBaseline: false"]
  B -->|"否"| C["1. 缺页：plan.actions 中 write<br/>+ requiredNames + expectedNames"]
  C --> D["2. 逐篇失败：article-failed"]
  D --> E["3. 未归属源码变更：unmapped-changes<br/>missingSources: missing-sources"]
  E --> F["4. 质量闸门：quality"]
  F --> G["5. 索引/入口：indexOk === false"]
  G --> H["6. 调用方硬阻塞：extraBlockers"]
  H --> I{"blockers / failed / missing 全空?"}
  I -->|"是"| J["outcome: done<br/>canAdvanceBaseline: true"]
  I -->|"否"| K{"writtenCount === 0?"}
  K -->|"是"| L["outcome: failed<br/>canAdvanceBaseline: false"]
  K -->|"否"| M["outcome: partial<br/>canAdvanceBaseline: false<br/>当前 blocker 必非空，partial 分支不可达"]
```

六类 blocker 的产生规则与注意点：

1. `missing-article`：计划里 `action === 'write'` 却既无成功也无失败记录的文章、`plan.requiredNames` 缺失项，以及无 `plan` 通道下 `options.expectedNames` 中既没成功也没失败记录的文章。缺页与逐篇失败分开记账，因为处置不同。
2. `article-failed`：逐篇 `ok !== true` 的条目，`error` 截断至 300 字。
3. `unmapped-changes` / `missing-sources`：`unmapped = plan?.unmappedSourceChanges ?? (plan?.unmappedChanges ?? []).filter(f => !/\.md$/i.test(f))`。只算源码变更——README / CodeWiki.md / CHANGELOG 未被任何文章引用是常态，混入会让正常增量永远落 `partial`。
4. `quality`：`options.qualityIssues` 逐条入账。
5. `index`：索引重建或入口文件校验未过。
6. `extra`：调用方补充的硬阻塞（如 git base 不可达导致的 full 退化、执行器整体失败）。

`canAdvanceBaseline` 写成 `outcome === 'done' || (outcome === 'partial' && writtenCount > 0 && blockers.length === 0)`。源码注释中的探针结论（2026-10-30）指出：本函数生成的 `partial` 必然至少带一条 blocker，故 `partial` 分支**当前不可达**，实际等价于 `outcome === 'done'`。之所以仍显式写全，是为了与 `lib/engine/quality-gate.js` 的 `baselineEligible`（0.16.1 曾放宽以打破全量死循环）区分语义：本函数的 blocker 包含「未归属变更」「缺页」这类「没消化完」的信号，一旦放宽就会把未消化变化记成已消化，使 wiki 静默落后于代码。质量门侧的完整裁决见 [Wiki_generation_and_quality_engine/Engine_documentation_quality_and_mapping](engine-documentation-quality-and-mapping.md)。

### 5.3 记录组装与落盘

`buildUpdateRecord` 产出 `version: 1` 的可序列化 JSON，包含：`jobId / scope / startedAt / finishedAt / baseCommit / headCommit`，`changeSet` 摘要（各状态计数 + `sourceChanges` + `ignored`），精简 `plan`（`actions` 每条带 `reason`、`sources`、`changedComponents`、`impactedBy`、`newFiles`、`staleIssues`）、`results`、`qualityIssues`、`outcome / blockers / canAdvanceBaseline / writtenCount / failedCount`、`notes`（末 20 条）、`wikiPath`。

落盘由 `recordPath(wikiPath)`（`<wikiPath>/temp/update-record.json`，即 `UPDATE_RECORD_REL`）与 `saveUpdateRecord(wikiPath, record, fsImpl = fs)` 完成：创建父目录、写带缩进的 JSON + 换行，返回 `{ ok: true, path }`；任何异常转为 `{ ok: false, reason }`（截断至 200 字），不抛出。`describeOutcome(outcome, blockers)` 生成面板中文文案（`完成（所有变化已消化）` / `部分完成（N 项未满足：…）` / `已取消` / `失败（…）`）。

`index.js` 的 `saveRecord(job, judged, { outDir = null })` 在 job 里只保留摘要与路径（`job.updateRecord = { path, outcome, blockers, canAdvanceBaseline }`），避免整张图塞进 `jobs.json`。原生通道传 `outDir: nativeRecordDir()`（默认 `%TEMP%/dsh-codewiki-native-records`，可用 `DSH_CODEWIKI_NATIVE_RECORD_DIR` 覆盖）并按 `<outDir>/<jobId>` 落盘：因为原生通道的提交发生在落地器内部，此时再写 `.codewiki/temp/update-record.json` 必然晚于提交、每轮留下未跟踪文件。旧/非原生通道直接写 `job.wikiPath` 下的 `temp/update-record.json`。

## 6. 端到端时序：一次原生编译中的状态流转

```mermaid
sequenceDiagram
  participant U as "工具 / 面板 / 自动调度"
  participant S as "index.js: createJobService"
  participant ST as "lib/job-store.js"
  participant R as "native-run.js + quality-gate.js"
  participant L as "lib/job-logs.js"
  participant UR as "lib/update-record.js"
  participant D as "磁盘 / API"

  U->>S: submit({ cwd, scope, ... })
  S->>ST: createJobsStore + normKey / findActiveJob
  ST-->>S: 活动任务或 null
  S->>ST: save(jobs) 原子落盘 submitting 占位
  S->>D: 写 jobs.json
  S->>ST: acquireTickLock
  S->>ST: snapshotNativeRun(job, channel)
  S->>R: runNativeJob(...)
  loop 引擎事件
    R->>S: onProgress / onLog
    S->>L: appendLog(job.id, entry)
    L->>D: 追加 <jobId>.ndjson + trimIfNeeded
    L-->>S: true / false
    S->>S: 维护 nativeLogs 最近 40 条、logError、tpsSamples
  end
  R-->>S: EngineResult（outcome / blockers / gate / apply）
  S->>UR: buildUpdateRecord + saveUpdateRecord(outDir)
  UR->>D: temp/update-record.json
  S->>UR: describeOutcome(stage, blockers)
  S->>ST: save(jobs) 写终态与摘要
  S->>ST: releaseTickLock(token)
  U->>D: GET /api/codewiki/jobs
  D-->>U: jobSummary（含 logFile / logError）
  U->>D: GET /api/codewiki/logs?jobId=&limit=
  D->>L: readLogTail + logStats
  L-->>U: NDJSON 事件与 stats
```

宿主重启场景的补充流程：`loadJobs()` 通过 `jobsStore.load()` 读取现场；`tickNative` 见到 `job.nativeStarted === true` 时调用 `planNativeReplay(job)`，若 `replayable` 则递增 `nativeSnapshot.attempt`、带上 `resumeDocsDir` 重新启动 `runNativeJob`，否则 `fail(job, replay.reason)` 并落盘；`planForeignJob` 处理其他实例的 `queued / submitting / articles` 任务。

## 7. 配置与环境变量

| 变量 / 参数 | 归属 | 默认值 | 作用 |
| --- | --- | --- | --- |
| `DSH_CODEWIKI_JOBS_FILE` | `index.js` | `%TEMP%/dsh-codewiki-jobs.json` | 作业现场主文件路径，锁与 `.corrupt` 标记随之派生 |
| `DSH_CODEWIKI_TICK_MS` | `index.js` | `10000`（最小 250） | `createJobService` 的 tick 周期 |
| `DSH_CODEWIKI_ORPHAN_TAKEOVER_MS` | `index.js` | `300000`（最小 60000） | 孤儿接管阈值，传给 `classifyOwnership` / `planForeignJob` |
| `DSH_CODEWIKI_LOG_DIR` | `lib/job-logs.js` | `%TEMP%/dsh-codewiki-logs` | NDJSON 日志根目录 |
| `DSH_CODEWIKI_LOG_MAX_BYTES` | `lib/job-logs.js` | `2097152`（最小 65536） | 单任务日志上限，超出丢弃前一半 |
| `DSH_CODEWIKI_NATIVE_RECORD_DIR` | `index.js` | `%TEMP%/dsh-codewiki-native-records` | 原生通道更新记录的仓库外记账根 |
| `DSH_CODEWIKI_REPOS_FILE` | `index.js` | 由 `JOBS_FILE` 基名推导 | 已知仓库清单，与作业现场同生命周期 |
| `createJobsStore({ maxKept, instanceTag })` | `lib/job-store.js` | `30` / `'svc'` | 保留任务数与锁归属标记；`index.js` 传入 `MAX_JOBS_KEPT = 30` 与 `instanceId` |
| `acquireTickLock({ staleMs })` | `lib/job-store.js` | `60000` | 崩溃 tick 锁的接管超时 |
| `planNativeReplay({ maxAttempts })` | `lib/job-store.js` | `3` | 连续宿主中断重跑上限 |
| `heartbeat({ everyMs })` | `lib/job-store.js` | `HEARTBEAT_MS = 30000` | 心跳写盘节流 |

包运行要求 `node >= 24.9.0`、`dsh >= 0.2.0-rc.0 <0.5.0-0`（`package.json`）；原生引擎 Python 环境的安装与依赖闭合见 [Build,_patch,_manifest_and_environment_configuration](build-patch-manifest-and-environment-configuration.md) 中的 `tools/fsoft-engine/setup-env.sh` 说明。

## 8. 故障模式与排障要点

| 现象 | 根因 | 本层机制 / 处置 |
| --- | --- | --- |
| 宿主重启后同一仓库被重复提交 | 截断的 `jobs.json` 被读成「空任务」 | `loadForIdempotency` 的 `safe` 闸门 + `.corrupt` 标记 fail-closed；`quarantine` 保留 `${file}.corrupt-${now}` 证据 |
| 多个宿主窗口互相覆盖活动任务 | 过期内存快照整文件覆写 | `loadIfChanged` 签名缓存、`mergeJobLists` 的 `dirtyIds` 保护、`cancelRequested` 单向合并、终态不复活 |
| 崩溃后 tick 锁永不释放 | 进程未能执行 `unlink` | `acquireTickLock` 依据文件 `mtime` 判定 `staleMs` 后强删重抢，`releaseTickLock` 校验 token 归属 |
| 重启后任务永久卡在 `queued` | 无执行器的排队项被当成孤儿 | `NO_EXECUTOR_STAGES` + `planForeignJob` 对 `submitting` 与 `auto: true` 的 `queued` 判 `VOID` |
| 编译跑了一半被标 `failed` | 旧行为「执行器丢失即失败」 | `snapshotNativeRun` + `planNativeReplay` 按快照重跑（最多 3 次），`resumeDocsDir` 保留已提交叶子断点 |
| `jobs.json` 缺少 `llm` 等字段或泄露凭证 | 函数被 `JSON.stringify` 静默丢弃 / 凭证误写 | `serializeJobs` 抛 `job-serialize-function` / `job-secret-field`，由新宿主按当前配置重建执行器 |
| 99 分钟编译事后无法解释 | 仅内存保留 20 条日志 | `appendLog` 追加仓库外 NDJSON，`/api/codewiki/logs` 读回；写盘失败置 `job.logError` 而非静默 |
| 1 篇成功 19 篇失败却报「完成」并推基线 | 只记 `writtenCount/failedCount` | `judgeOutcome` 汇总 6 类 blocker，输出 `partial` / `failed`，`partial` 不推进基线 |
| 每轮提交后工作区出现未跟踪文件 | 记录写入 `.codewiki/` 晚于原生通道自动提交 | 原生通道 `saveRecord(..., { outDir: nativeRecordDir() })` 写到仓库外 |

## 9. 相关文档

- 父模块：[Wiki_article,_change-set_and_job_state_helpers](wiki-article-change-set-and-job-state-helpers.md)
- 兄弟模块：[Wiki_article,_change-set_and_job_state_helpers_article_contract](wiki-article-change-set-and-job-state-helpers-article-contract.md)、[Wiki_article,_change-set_and_job_state_helpers_change_set](wiki-article-change-set-and-job-state-helpers-change-set.md)
- 构建与配置：[Build,_patch,_manifest_and_environment_configuration](build-patch-manifest-and-environment-configuration.md)、[Shared_platform_and_wiki_domain_foundation](shared-platform-and-wiki-domain-foundation.md)
- 入口与面板：[Extension_command_and_job_entrypoints](extension-command-and-job-entrypoints.md)、[Codewiki_UI_panel](codewiki-ui-panel.md)
- 引擎侧：[Wiki_generation_and_quality_engine](wiki-generation-and-quality-engine.md)、[Engine_documentation_quality_and_mapping](engine-documentation-quality-and-mapping.md)、[Engine_result_contract_validation](engine-result-contract-validation.md)、[Engine_execution_client_and_process_lifecycle](engine-execution-client-and-process-lifecycle.md)
