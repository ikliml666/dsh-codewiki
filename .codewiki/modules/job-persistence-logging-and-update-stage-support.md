---
title: 作业持久化、日志与更新阶段支持
type: module
source_files:
  - lib/git-paths.js
  - lib/job-logs.js
  - lib/job-store.js
  - lib/update-record.js
tags: []
generated_by: fsoft-native
fsoft_page: User-Facing_Extension_and_Workspace_Intelligence_Layer/Extension_Orchestration_and_Job_Control/Job_Persistence,_Logging,_and_Update_Stage_Support.md
---
# 作业持久化、日志与更新阶段支持

本模块是 `dsh-codewiki` 插件编排服务的**基础支撑层**，由四个无界面、可独立单测的模块组成：`lib/job-store.js`（作业现场持久化与跨实例协调）、`lib/job-logs.js`（引擎事件 NDJSON 落盘）、`lib/update-record.js`（编译更新记录与终态裁决）、`lib/git-paths.js`（git 路径转义解码与 POSIX 归一）。

它不直接注册工具或 HTTP 端点，而是被上层的编排服务（见 [Extension_Orchestration_API_and_Worker](extension-orchestration-api-and-worker.md)）与变更采集、自动提交链路调用，解决三类问题：

1. **跨进程协作**：同一台机器可能存在多个宿主窗口 / 插件重载实例，共享一份 `jobs.json`；必须保证原子写、损坏时 fail-closed、同仓幂等、孤儿接管与原生执行快照重放。
2. **事后可解释性**：长时编译（真机实测可达约 99 分钟）的事件日志不能只留在内存的最近若干条里，必须落盘到仓库外，面板与排查者才能回答「为什么慢、为什么 partial」。
3. **终态与复盘的语义完整性**：编译不是「成功 / 失败」二态，而是 `done / partial / failed / cancelled` 四态；只有「所有变化都已被消化」才允许推进基线，且每个动作都要有可机读的原因。

## 模块定位与架构总览

```mermaid
flowchart TB
  subgraph API["上层编排层：index.js（见 Extension_Orchestration_API_and_Worker）"]
    SVC["createJobService<br/>submit / cancel / tick / list / flush"]
    LOGREC["recordNativeLog<br/>saveRecord / finishJob"]
    WEB["installWebServer<br/>/api/codewiki/jobs、/logs、/control"]
  end

  subgraph THIS["本模块：持久化、日志与终态支持"]
    STORE["lib/job-store.js<br/>createJobsStore / serializeJobs / normKey<br/>mergeJobLists / planForeignJob / planNativeReplay"]
    LOGS["lib/job-logs.js<br/>appendLog / readLogTail / logStats / logFileOf"]
    REC["lib/update-record.js<br/>judgeOutcome / buildUpdateRecord<br/>saveUpdateRecord / isTerminalStage"]
    GIT["lib/git-paths.js<br/>toPosix / withQuotepathOff<br/>decodeGitPath / decodeGitPaths"]
  end

  subgraph DISK["仓库外磁盘现场"]
    JOBS["%TEMP%/dsh-codewiki-jobs.json<br/>schema 2 + .lock + .corrupt 标记"]
    NDJSON["%TEMP%/dsh-codewiki-logs/&lt;jobId&gt;.ndjson"]
    RECORD["仓库外 native-records 或 .codewiki/temp/update-record.json"]
  end

  subgraph EXT["相关上下游模块"]
    CS["lib/change-set.js<br/>变更采集"]
    QG["lib/engine/quality-gate.js<br/>质量门裁决"]
    NATIVE["lib/engine/native-run.js<br/>原生引擎裁决链"]
  end

  SVC -->|"原子读写 / tick 锁 / 幂等 / 重放裁决"| STORE
  SVC -->|"findActiveJob、mergeJobLists、heartbeat"| STORE
  STORE -->|"writeAtomic / acquireTickLock"| JOBS
  LOGREC -->|"逐条追加"| LOGS
  LOGS -->|"appendFileSync + 超半截断"| NDJSON
  WEB -->|"readLogTail / logStats"| LOGS
  LOGREC -->|"汇总 ChangeSet + Plan + Results"| REC
  REC -->|"saveUpdateRecord"| RECORD
  SVC -->|"finishJob 终态与 describeOutcome"| REC
  SVC -->|"autoCommitWiki / 变更清单解码"| GIT
  CS -->|"decodeGitPath / decodeGitPaths"| GIT
  QG -->|"裁决结果 gate"| LOGREC
  NATIVE -->|"EngineResult"| LOGREC
```

与模块树中其他页面的分工：

| 页面 | 职责 | 与本模块的关系 |
| --- | --- | --- |
| [Extension_Orchestration_API_and_Worker](extension-orchestration-api-and-worker.md) | `index.js` 的 cordis `apply`、`createJobService`、工具注册、Web 端点 | 调用本模块全部四个文件；`JOB_TERMINAL` 直接复用 `TERMINAL` |
| [Extension_Orchestration_and_Job_Control](extension-orchestration-and-job-control.md) | 编排总览 | 父级聚合页 |
| [User-Facing_Extension_and_Workspace_Intelligence_Layer](user-facing-extension-and-workspace-intelligence-layer.md) | 扩展与工作区智能层总览 | 顶层入口 |
| [Article_and_Wiki_Document_Pipeline](article-and-wiki-document-pipeline.md) | `lib/change-set.js`、`lib/article-contract.js` 等 | `changeSet` 结构进入 `buildUpdateRecord`；`decodeGitPath` 被用于变更采集 |
| [Native_Output_Application_and_Quality_Gate](native-output-application-and-quality-gate.md) | `apply-plan.js`、`quality-gate.js` | 产出 `res.outcome / res.blockers / res.gate / res.apply`，由编排层写入更新记录与终态 |
| [Native_Runtime_Lifecycle_and_Snapshot_State](native-runtime-lifecycle-and-snapshot-state.md) | `native-run.js` 等 | 消费 `planNativeReplay` 给出的 `resumeDocsDir`，并共享 `toPosix` 的路径归一语义 |
| [UI_Webview_Client](ui-webview-client.md) | 面板渲染 | 消费 `jobSummary` 中的 `nativeLogs / logFile / logError / outcome / blockers` |

## 依赖、打包形态与运行配置

本模块只使用 Node 内置模块（`node:fs`、`node:os`、`node:path`、`node:crypto`），不引入第三方依赖；以 ESM 形式发布（`package.json` 中 `"type": "module"`，`"files"` 包含整个 `lib` 目录），运行要求 `node >= 24.9.0`、`dsh >= 0.2.0-rc.0 <0.5.0-0`。插件通过 `cordis.patch.yml` 以 bundle 方式注入宿主，模块内部通过环境变量做隔离与调优。

| 环境变量 | 归属 | 默认 / 说明 |
| --- | --- | --- |
| `DSH_CODEWIKI_JOBS_FILE` | `index.js` → `createJobsStore` | `%TEMP%/dsh-codewiki-jobs.json`；测试可隔离到独立文件 |
| `DSH_CODEWIKI_REPOS_FILE` | `index.js` `reposFileFor` | 默认按 `JOBS_FILE` 基名把 `-jobs` 换为 `-repos` |
| `DSH_CODEWIKI_TICK_MS` | `index.js` | `10000`（最小 250） |
| `DSH_CODEWIKI_ORPHAN_TAKEOVER_MS` | `index.js` → `planForeignJob` | `5 * 60 * 1000`（最小 60000） |
| `DSH_CODEWIKI_LOG_DIR` | `lib/job-logs.js` | `os.tmpdir()/dsh-codewiki-logs` |
| `DSH_CODEWIKI_LOG_MAX_BYTES` | `lib/job-logs.js` | `2 * 1024 * 1024`（下限 64KB） |
| `DSH_CODEWIKI_NATIVE_RECORD_DIR` | `index.js` → `saveRecord` | `os.tmpdir()/dsh-codewiki-native-records` |
| `DSH_CODEWIKI_NATIVE_RAW_TREE_DIR` | `index.js` | `os.tmpdir()/dsh-codewiki-native-raw` |
| `DSH_CODEWIKI_PYTHON` | `index.js` `resolveNativePython` | 原生引擎解释器解析顺序：配置 > 环境变量 > `python` |

`cordis.patch.yml` 中与持久化 / 重放相关的配置项主要是 `nativeEngine`（默认 `true`）、`nativeEnginePython`、`nativeEngineEntry`、`nativeEngineTimeoutMs`（默认 180 分钟）；原生 Python 环境的构建与依赖闭合见 `tools/fsoft-engine/setup-env.sh` 及 [Build,_Packaging,_and_Configuration](build-packaging-and-configuration.md)。

## 一、`lib/job-store.js`：作业持久化与跨实例协调

该模块是从 `index.js` 抽出的「可测部分」，把 `createJobService` 中与磁盘和并发相关的事实集中为四类能力：磁盘层、现场合并与幂等、所有权判定、原生通道重放。核心常量：`JOBS_SCHEMA = 2`、`HEARTBEAT_MS = 30000`、`NATIVE_SNAPSHOT_VERSION = 1`、`NATIVE_MAX_ATTEMPTS_DEFAULT = 3`。

### 1.1 硬不变量

| 编号 | 不变量 | 违反后的真实后果 |
| --- | --- | --- |
| A | `jobs.json` 只能通过「写同目录临时文件 → `fsyncSync` → `renameSync`」替换 | 旧实现直接 `writeFileSync` 覆盖，半写崩溃得到截断 JSON，`loadJobs` 的 `catch` 将其读作「没有任务」，同一仓库被重复提交、两个引擎同时写 |
| B | 读失败不得当作「没有活动任务」：`load()` 显式区分 `ok / missing / corrupt / unreadable`，幂等闸门只在 `ok \| missing` 上成立（fail-closed） | 把损坏现场当空 = 重复执行编译 |
| C | 敏感凭证与函数值不得进 `jobs.json` | `JSON.stringify` 对函数值**静默丢弃**，`llm` 等执行期依赖会悄悄消失；`CODEWIKI_API_KEY` 类键名会泄密 |
| D | 取消是终态：任何重放 / 接管裁决都必须先看 `cancelRequested`，绝不复活血 | 宿主重启后把用户已取消的任务重新拉起 |

### 1.2 路径身份与序列化闸门

`normKey(p)` 对路径做 `path.normalize` 并去掉尾分隔符，仅在 `process.platform === 'win32'` 时折叠大小写；与 `index.js` 的 `normPathKey` 同语义，但本模块刻意不反向依赖 `index.js`。这样避免无条件 `toLowerCase()` 在 Linux/macOS 上把 `/home/u/Foo` 与 `/home/u/foo` 误认成同一仓库。

`serializeJobs(payload)` 使用 `JSON.stringify` 的 replacer 作为写入闸门：

- 遇到 `typeof value === 'function'` 抛 `JobsStoreError`（`code: 'job-serialize-function'`），提示执行期依赖应由新宿主按当前配置重建，不进快照。
- 键名匹配 `SECRET_KEY_RE = /api[-_]?key|secret|passw|authorization|private[-_]?key|(^|[-_])token$/i` 即抛 `JobsStoreError`（`code: 'job-secret-field'`）。正则放宽到「包含」是为了拦住 `CODEWIKI_API_KEY` 这类环境变量名；但刻意不拦 `maxTokens` / `outputTokens` 等计数字段，因为面板需要它们且不含凭证。

### 1.3 磁盘层：`createJobsStore`

`createJobsStore({ file, maxKept = 30, instanceTag = 'svc' })` 返回 `{ file, lockFile, instanceTag, load, loadIfChanged, loadForIdempotency, save, writeAtomic, acquireTickLock, releaseTickLock }`。

- 伴随文件：`${file}.lock`（跨进程 tick 锁）、`${file}.corrupt`（损坏隔离标记）。`save` 只保留最后 `maxKept` 条（`index.js` 传入 `MAX_JOBS_KEPT = 30`）。
- `fileSig()` 由主文件与 `.corrupt` 标记的 `mtimeMs:ctimeMs:size:ino` 组成；`loadIfChanged()` 在签名未变时返回 `{ unchanged: true, state: 'ok', safe: true }`，避免面板 2s 轮询与每个 tick 反复 `read + JSON.parse`。磁盘签名变化时才返回快照，且**不返回共享缓存对象**（调用方会原地修改 job）。
- `loadForIdempotency()` 是幂等判定的前置闸门，返回 `{ jobs, state, error?, safe }`，其中 `safe = state === 'ok' || state === 'missing'`。调用方（`submit` 前）必须自行拒绝 `safe: false` 的提交，而不是把它当空现场。

```mermaid
flowchart TD
  A["load() 读取 file"] --> B{"readFileSync 结果"}
  B -->|"ENOENT"| C{"存在 .corrupt 标记?"}
  C -->|"是"| D["state: corrupt, safe: false<br/>保留 fail-closed 事实"]
  C -->|"否"| E["state: missing, safe: true<br/>全新机器"]
  B -->|"其他 I/O 错误"| F["state: unreadable, safe: false"]
  B -->|"成功"| G{"JSON.parse 且 jobs 是数组?"}
  G -->|"否"| H["quarantine(): 改名保留破损文件<br/>写 .corrupt 标记<br/>state: corrupt, safe: false"]
  G -->|"是"| I["state: ok, safe: true"]

  J["save(jobs)"] --> K["slice(-maxKept) + serializeJobs 闸门"]
  K --> L["同目录临时文件写入 + fsyncSync"]
  L --> M["renameSync 到 file<br/>Windows EPERM/EBUSY 退避 10/30/60/100ms"]
  M -->|"成功"| N["clearCorruptMarker() 清除损坏标记"]
  M -->|"重试耗尽"| O["抛 JobsStoreError jobs-rename"]
```

`quarantine(detail)` 把损坏的主文件改名为 `${file}.corrupt-${now}` 保留证据，并原子写入 `.corrupt` 标记（含 `quarantinedAt / detail / at`）。即使标记写到一半损坏，`load()` 的 ENOENT 分支也按「标记文件存在即 fail-closed」处理，绝不误报 `missing`。只有一次成功的 `writeAtomic` 才会 `clearCorruptMarker()`，证明现场已恢复。

`writeAtomic` 的临时文件必须与目标同目录（同卷），否则跨卷 rename 退化为复制、失去原子性；顺序必须是先 `fsyncSync(fd)` 再 `fs.renameSync(tmp, file)`，反了则断电后目标可能指向内容空洞的文件。

### 1.4 跨进程 tick 锁

```mermaid
sequenceDiagram
  participant A as 实例 A 的 tick
  participant L as jobs.json.lock
  participant B as 实例 B 的 tick
  A->>L: writeFileSync(token = pid|instanceTag|Date.now(), flag wx)
  L-->>A: 获得 token
  B->>L: writeFileSync(tokenB, flag wx)
  L-->>B: EEXIST
  B->>L: statSync 读取 mtimeMs
  alt 锁龄 <= staleMs 默认 60000ms
    L-->>B: 锁存活，本轮让路返回 null
  else 锁已超时
    B->>L: unlinkSync 强删崩溃锁后重抢一次
    L-->>B: 抢占成功或让路
  end
  A->>L: releaseTickLock(token) 先校验内容等于 token 再 unlink
  Note over B,L: 释放时校验归属，绝不会删掉已被别的实例接管的锁
```

锁的年龄只使用文件系统真实时钟 `mtimeMs` 与 `Date.now()`，不能混入调用方合成的时钟；释放时校验 token 归属，避免两个实例交错时互相删锁导致同时推进同一 job。

### 1.5 现场合并、幂等与所有权

核心判定均导出为纯函数：

| 导出 | 语义 |
| --- | --- |
| `TERMINAL_STAGES` / `isTerminalStage(stage)` | 终态集合 `['done', 'partial', 'failed', 'cancelled']`；与 `lib/update-record.js` 的 `TERMINAL` 一致 |
| `NO_EXECUTOR_STAGES` | `['queued', 'submitting']`：没有在飞执行器，超时只意味着没人推进 |
| `OWNERSHIP` | `mine / legacy / live-other / idle-no-executor / orphan` |
| `FOREIGN_ACTION` | `leave / adopt / void` |
| `lastSeenAt(job)` | 取 `heartbeatAt / updatedAt / createdAt` 中可解析时间戳的最大值，容忍 `mergeFromDisk` 导致的版本时间戳不同步 |
| `classifyOwnership(job, { instanceId, now, orphanTakeoverMs })` | 无 `owner` 判 `legacy`；本实例判 `mine`；停更未超阈值判 `live-other`；超阈值且处于 `NO_EXECUTOR_STAGES` 判 `idle-no-executor`，否则 `orphan` |
| `planForeignJob(job, opts)` | `mine / live-other → leave`；`submitting → void`（没有可续状态）；`queued && auto === true → void`（自动调度遗留排队项，下一轮扫描会重提）；其余 `→ adopt` |
| `heartbeat(job, { instanceId, now, everyMs = HEARTBEAT_MS })` | 仅本实例拥有的 job 按 30s 节流刷新 `heartbeatAt` 与 `updatedAt`，避免 `jobs.json` 每 tick 整文件重写 |
| `adoptOrphan(job, { instanceId })` | 改写 `owner`、`ownerAdoptedAt`、`heartbeatAt`、`updatedAt` |
| `findActiveJob(jobs, cwd, { keyOf = normKey })` | 同仓幂等：按 `normKey` 找非终态任务，多条遗留时返回 `createdAt` **最新**的一条 |
| `reassignSession(job, sessionId)` | 新会话接管同仓时把记账指向新 `sessionId`，并在 `sessionOwnerHistory`（最近 10 条）保留归属历史 |
| `mergeJobLists({ mine, disk, dirtyIds })` | 合并内存与磁盘：本实例未改过且磁盘更新时采用磁盘版；终态不复活；磁盘上的 `cancelRequested` 始终不可被洗掉；结果按 `createdAt` 升序 |

`NO_EXECUTOR_STAGES` 的区分是为了修复「宿主重启前提交的排队项永久卡在 `queued`」：旧实现把所有停更任务一律视为孤儿接管并在原生通道直接判失败；现在 `queued + auto` 直接作废释放同仓幂等记录，用户手动提交的 `queued` 接管后按 FIFO 继续排队，`submitting` 任何来源都作废。

### 1.6 原生通道快照与重放裁决

`snapshotNativeRun(job, { channel, attempt, docsDir, rawTreeRoot, now })` 只收集「下次还能原样再下发的执行配置」：

- 收集：`channel.python`、`channel.entry`、`channel.timeoutMs`、`channel.scope`、`job.scope`、`job.kind`、`job.language`、`rawTreeRoot`、`docsDir`、`attempt`、`capturedAt`。
- 明确不收集：`llm` 服务、bridge（随机端口 + 占位 key）、`onProgress / onLog` 回调、任何 provider 凭证——它们属于「当前宿主」，重启后必须重建，持久化只会留下过期指针或泄密面。

`planNativeReplay(job, { maxAttempts = NATIVE_MAX_ATTEMPTS_DEFAULT, exists })` 决定宿主重启后是否重跑：

```mermaid
flowchart TD
  A["planNativeReplay(job)"] --> B{"isTerminalStage(stage)?"}
  B -->|"是"| Z["replayable: false<br/>任务已是终态"]
  B -->|"否"| C{"cancelRequested === true?"}
  C -->|"是"| Y["replayable: false, cancelled: true<br/>取消是终态，不复活"]
  C -->|"否"| D{"nativeChannel 有 python 与 entry?"}
  D -->|"否"| X["replayable: false<br/>缺少引擎快照，请重新提交"]
  D -->|"是"| E{"nativeSnapshot.attempt >= maxAttempts?"}
  E -->|"是"| W["replayable: false, exhausted: true<br/>连续中断到顶，停止重跑"]
  E -->|"否"| F["replayable: true, attempt + 1"]
  F --> G{"resumeDocsDir 仍存在?"}
  G -->|"是"| H["resumeDocsDir = 上轮 docsDir<br/>只补水缺失状态，不覆盖叶子终态"]
  G -->|"否"| I["resumeDocsDir = null<br/>整轮重跑"]
```

旧行为把 `nativeStarted === true` 且内存里没有执行器直接判 `failed`，误把「执行器丢失」当成「编译不可续」；事实上原生通道的全部输入都在 job 快照上，重启后完全可以重跑。三条刹车保证不会死循环：取消、尝试次数到顶（默认 3 次）、终态。

## 二、`lib/job-logs.js`：事件日志落盘

日志存在的理由是**长任务的事后可解释性**：引擎日志此前只留在 `job.nativeLogs` 的最近 20 条里，纯内存、不序列化、不进 `jobSummary`；真机一次 99 分钟编译结束后只能查到最后 3 分钟，宿主重启或 `MAX_JOBS_KEPT` 截断更是全部丢失。日志与原生更新记录同源理由放在**仓库外**（`LOG_ROOT = process.env.DSH_CODEWIKI_LOG_DIR || path.join(os.tmpdir(), 'dsh-codewiki-logs')`）：写进 `.codewiki/` 会在提交之后产生未跟踪文件，每轮都脏工作区。

关键 API：

| 导出 | 行为 |
| --- | --- |
| `logFileOf(jobId)` | 返回 `LOG_ROOT/<jobId 清洗后>.ndjson`，jobId 中非 `[\w.-]` 字符替换为 `_` |
| `appendLog(jobId, entry)` | 追加一行固定形状 NDJSON：`{ jobId, at, phase, kind, ...entry }`（`at` 缺省取 ISO 时间，`phase / kind` 缺省为 `null`）；写成功返回 `true`，失败返回 `false` **而不抛** |
| `readLogTail(jobId, limit = 200)` | 读回最近 N 条（`limit` 被夹到 1–5000），逐行 `JSON.parse`，坏行跳过；文件不存在返回 `[]` |
| `logStats(jobId)` | 返回 `{ path, bytes, updatedAt }`；文件不存在时 `bytes: 0, updatedAt: null` |

`MAX_LOG_BYTES = Math.max(64 * 1024, Number(process.env.DSH_CODEWIKI_LOG_MAX_BYTES) || 2 * 1024 * 1024)`：文件超过上限时 `trimIfNeeded` 按行切分并**丢弃前一半**，保留最近的现场，避免临时目录失控。一次 28 篇文章的编译通常产生数百到数千条事件（桥请求 + stderr + 阶段切换），2MB 足够覆盖。

写失败的策略是「观测不能打断编译，但不允许静默」：`appendLog` 返回 `false` 后，编排层的 `recordNativeLog` 设置 `job.logError = '引擎日志写入失败（详见宿主临时目录权限）'` 并写入 `job.notes`，使面板与 `codewiki_progress` 能如实报告「只剩内存最近 40 条」。

```mermaid
sequenceDiagram
  participant E as 原生引擎回调 onLog / onProgress
  participant S as createJobService.recordNativeLog
  participant M as job.nativeLogs（内存）
  participant L as lib/job-logs.js
  participant F as &lt;jobId&gt;.ndjson
  participant W as /api/codewiki/logs

  E->>S: onLog(entry) 或去重后的 progress 帧
  S->>S: bridge 样本记入 tpsSamples（上限 200）
  S->>M: nativeLogBrief 裁剪后保留最近 40 条
  S->>L: appendLog(job.id, item)
  L->>F: mkdirSync + appendFileSync 单行 NDJSON
  L->>F: trimIfNeeded 超 MAX_LOG_BYTES 则丢前一半
  L-->>S: true / false
  alt 返回 false
    S->>S: job.logError + note(job) 如实暴露
  else 返回 true
    S->>S: job.logError = null
  end
  W->>L: readLogTail(jobId, limit) + logStats(jobId)
  L-->>W: entries + 文件字节数/修改时间
```

注意面板只渲染 `nativeLogBrief` 裁剪出的列（`at / phase / kind / detail / method / path / status / ms / text / message / reason / tools`，字符串截断到 500 字符）；`chunks / usage` 等大对象只留在 NDJSON 全量日志中，不进内存 job、不进 `jobs.json`、不进 2s 轮询。

## 三、`lib/update-record.js`：更新记录与终态裁决

背景缺陷：编译结束一度只留 `writtenCount / failedCount` 两个数字，job 文件里塞整张图与任务快照；「为什么这篇没重写」「哪几个变更没人管」事后无法复盘，面板只能显示「完成」——实际上可能 1 篇成功、19 篇失败。

模块职责：把 `ChangeSet + UpdatePlan + 逐篇结果` 收成版本化记录（`UPDATE_RECORD_VERSION = 1`，`UPDATE_RECORD_REL = 'temp/update-record.json'`），判定终态与阻塞项，并明确回答「能不能推进编译基线」。

### 3.1 终态语义与 `isTerminalStage`

`TERMINAL = new Set(['done', 'partial', 'failed', 'cancelled'])`，`isTerminalStage(stage)` 以此判定终态（`index.js` 的 `JOB_TERMINAL` 直接复用此集合；`lib/job-store.js` 另有等价的 `TERMINAL_STAGES`）。

| 终态 | 含义 | 基线 |
| --- | --- | --- |
| `done` | 完整成功：计划内必需文章全部写好、变更全部有归属、质量闸门全过 | 可推进 |
| `partial` | 部分完成：已成功的文章可以入库，但「全部已消化」不成立 | **不得推进**，未消化变化下轮仍可见 |
| `failed` | 失败：没有可交付成果（0 篇成功，或硬性前置条件缺失） | 不得推进 |
| `cancelled` | 任务被取消；也是终态，绝不复活血 | 不得推进 |

### 3.2 `judgeOutcome`：六类阻塞与基线判据

`judgeOutcome({ plan = null, results = [], options = {} })` 返回 `{ outcome, blockers, canAdvanceBaseline, writtenCount, failedCount }`。`options` 支持 `expectedNames`（无 `plan` 的 full 通道用它判缺页）、`qualityIssues`、`indexOk`、`cancelled`、`extraBlockers`。

阻塞项按来源分六类：

1. `missing-article`：`plan.actions` 中 `write` 却既未成功也未失败、或 `plan.requiredNames` 缺产出、或 `expectedNames`（full 通道任务清单）无结果记录。
2. `article-failed`：`results` 中逐篇失败，错误原文截断到 300 字。
3. `unmapped-changes`：源码变更没有任何文章归属（优先取 `plan.unmappedSourceChanges`，否则过滤 `plan.unmappedChanges` 中的非 `.md` 文件）。刻意排除 README / CodeWiki.md / CHANGELOG 等非源码文档——它们不被文章引用是常态，混进来会让正常增量永远落 `partial`。
4. `missing-sources`：`plan.missingSources`（文章缺 `source_files`）。
5. `quality`：质量闸门问题（`options.qualityIssues`）。
6. `index` / `extra`：索引重建或入口文件校验未通过；调用方补充的硬阻塞（如 git base 不可达导致 full 退化、执行器整体失败）。

终态推导：`cancelled` 直接短路；`writtenCount === 0` 且存在失败 / 缺页 / 阻塞时为 `failed`；有成果但任一阻塞存在时为 `partial`；全空且无失败缺页为 `done`。

`canAdvanceBaseline` 的判据写成显式形式 `outcome === 'done' || (outcome === 'partial' && writtenCount > 0 && blockers.length === 0)`。源码注释明确记录了一个实测事实（`.tmp-cab-probe` 探针，2026-10-30）：六类降级来源每一个都会 push blocker，因此 `partial` 分支**当前不可达**，行为与 `outcome === 'done'` 完全一致；这样写是为了把「done-only」与「有成果且无硬缺陷」两种语义分离，并与 `native-run.js` / `quality-gate.js` 的口径对齐，同时避免把「未归属变更」「缺页」这类未消化变化误记成已消化。

```mermaid
flowchart TD
  A["judgeOutcome(plan, results, options)"] --> B{"options.cancelled?"}
  B -->|"是"| C["outcome: cancelled<br/>canAdvanceBaseline: false"]
  B -->|"否"| D["汇总 okNames / failed<br/>统计 writtenCount、failedCount"]
  D --> E["1 缺页：plan.write / requiredNames / expectedNames"]
  E --> F["2 逐篇失败 article-failed"]
  F --> G["3 未归属源码变更 unmapped-changes<br/>4 missing-sources"]
  G --> H["5 质量闸门 quality<br/>6 索引与 extraBlockers"]
  H --> I{"blockers / failed / missing 全为空?"}
  I -->|"是"| J["outcome: done"]
  I -->|"否"| K{"writtenCount === 0?"}
  K -->|"是"| L["outcome: failed"]
  K -->|"否"| M["outcome: partial"]
  J --> N["canAdvanceBaseline: true"]
  L --> O["canAdvanceBaseline: false"]
  M --> P["canAdvanceBaseline: false（当前 blockers 必非空）"]
```

### 3.3 记录组装、落盘与面板文案

`buildUpdateRecord(...)` 产出可序列化记录：版本、`jobId`、`scope`、起止时间、`baseCommit / headCommit`、压缩后的 `changeSet`（仅计数与清单）、压缩后的 `plan`（每个 action 都带 `reason`、`sources`、`changedComponents`、`impactedBy`、`newFiles`、`staleIssues`）、逐篇 `results`、`qualityIssues`、`outcome / blockers / canAdvanceBaseline / writtenCount / failedCount`、`notes`（最近 20 条）、`wikiPath`。

`recordPath(wikiPath)` 拼出 `<wikiPath>/temp/update-record.json`，`saveUpdateRecord(wikiPath, record, fsImpl = fs)` 创建父目录并格式化写入，失败返回 `{ ok: false, reason }` 而不抛。**原生通道的例外**：原生引擎的提交发生在落地器内部，记录要等落地结果出来才写得成，写入 `.codewiki/` 必然晚于提交、留下未跟踪文件；因此 `index.js` 的 `saveRecord(job, judged, { outDir: nativeRecordDir() })` 把记录写到仓库外记账目录，路径随 `job.updateRecord.path` 出去，可复盘性不丢而工作区保持干净。

`describeOutcome(outcome, blockers)` 生成面板与 `codewiki_progress` 文案：`done → 完成（所有变化已消化）`，`partial → 部分完成（N 项未满足：首条 blocker）`，`cancelled → 已取消`，`failed → 失败（首条 blocker 或无可用成果）`。

## 四、`lib/git-paths.js`：git 路径转义解码与归一

git 的路径输出与代码中的「同一件事」存在两层落差，本文件负责把它们铲平，并被 `lib/change-set.js` 与 `index.js::autoCommitWiki` 共用。

1. **`core.quotepath`（默认 true）**：非 ASCII 路径在 `--name-only` / `--name-status` 输出里写成 `"a/\344\270\255.md"`（八进制字节转义 + 双引号包裹）。按字面量比较路径的白名单、`startsWith('.codewiki/')` 会当场失配。
2. **转义按字节进行**：不能逐字符还原，必须把字节重新拼成 `Buffer` 再按 UTF-8 解码（一个中文字符对应三个 `\NNN`）。

| 导出 | 语义 |
| --- | --- |
| `GIT_QUOTEPATH_OFF = ['-c', 'core.quotepath=false']` | 前置参数，必须紧跟 `git` 之后、子命令之前；让新发起的调用不再转义（首选，省一次解码） |
| `withQuotepathOff(args)` | 给参数表前置关闭项，已关闭则不重复添加 |
| `decodeGitPath(p)` | 只解「双引号包裹的转义串」，非该形状**原样返回（幂等）**；八进制 `\NNN`、`SIMPLE_ESCAPES`（`a b t n v f r " \\`）、普通 ASCII 与 UTF-8 多字节 / 代理对逐字节入 `Buffer` 后 `toString('utf8')`；不认识的转义保守保留反斜杠本体，解不开一律原样返回，宁可让上层看见陌生字面量也不吐半个路径 |
| `decodeGitPaths(list)` | 整体解码并保持顺序、丢弃空行 |
| `toPosix(p)` | 路径分隔符归一的**唯一实现**：`String(p ?? '').replace(/\\/g, '/')`；只换分隔符，不 trim、不去 `./`、不做 `path.posix.normalize`（`.`/`..` 的「上跳」是安全判据，必须由调用方显式判定） |

`toPosix` 收口在这里，是因为同一段反斜杠归一曾在 `apply-plan / manifest / mapping / native-state / output / quality-gate` 六个模块各抄一份，任何一处漏改都会让同一条路径在两份报告里判不等。两层措施必须并存：只加 `GIT_QUOTEPATH_OFF` 挡不住已写进历史记录的清单与外部传入清单；只解码则每次调用都要多绕一层，且 `--name-status` 的 `R100` 行按 tab 切分时引号包裹的路径仍可能带内嵌转义。

在 `autoCommitWiki` 中，`run = (...args) => spawnSync('git', withQuotepathOff(args), opts)` 统一关闭转义，随后 `decodeGitPaths(stagedOut.split(...))` 解码暂存文件清单，再按 `.codewiki/` 下非 `_` 开头的 `.md` 统计文章数写入 `docs(wiki)` 提交信息。

## 五、端到端数据流与生命周期

下面的时序把四个文件放回真实任务生命周期中，展示它们与上层编排服务的协作。

```mermaid
sequenceDiagram
  participant U as 工具 / 面板 / autoScan
  participant S as createJobService
  participant ST as lib/job-store.js
  participant J as jobs.json + .lock
  participant N as 原生引擎
  participant LG as lib/job-logs.js
  participant RC as lib/update-record.js
  participant D as NDJSON / 更新记录

  U->>S: submit(cwd, scope, ...)
  S->>ST: mergeFromDisk / findActiveJob(jobs, cwd)
  ST-->>S: 归一化 key 的幂等结果（或 safe=false 拒绝）
  S->>ST: save() 落 submitting / queued / articles 占位
  ST->>J: serializeJobs 闸门 + writeAtomic
  S->>ST: acquireTickLock()
  ST->>J: 写 .lock
  S->>ST: heartbeat / classifyOwnership / planForeignJob
  S->>ST: snapshotNativeRun / planNativeReplay
  S->>N: startNativeRun(job, channel)
  loop 每个引擎事件
    N-->>S: onProgress / onLog(entry)
    S->>LG: appendLog(job.id, item)
    LG->>D: 追加 NDJSON + 超半截断
    LG-->>S: true / false（失败写 job.logError）
  end
  N-->>S: EngineResult（gate / apply / outcome / blockers）
  S->>RC: buildUpdateRecord + saveUpdateRecord（仓库外 outDir）
  RC->>D: 写更新记录 JSON
  S->>RC: describeOutcome(stage, blockers)
  S->>S: finishJob / tickNative 收割终态
  S->>ST: flush() → save(jobs)
  ST->>J: writeAtomic + clearCorruptMarker
  S->>ST: releaseTickLock(token)
```

关键时序保障：

- **先落盘再推进**：`submit` 在调用 `tick()` 前先 `flush()`，tick 中途崩溃也能从 `jobs.json` 恢复现场。
- **引擎完成即收割**：`startNativeRun` 的 `.then` 立刻触发 `void tick()`，并在收割后 `flush()`，缩短「git 已有产物提交但 `jobs.json` 仍是非终态」的窗口，避免重启后被当孤儿整轮重放。
- **停止即失效**：`stop()` 置 `stopped = true` 并 `clearInterval`；飞行中的 tick 入口与 `flush` 一并让路，避免旧内存现场把别的实例已推进到终态的任务按旧阶段写回磁盘（任务「复活」并占住项目闸门）。
- **取消不覆盖落地事实**：原生执行器仍在跑时，取消只 `abort()` 引擎进程树、不接 `applyDeps` 的 signal，终态交给执行器的真实结果；取消到达时若 `nativeResults` 已就绪或 `nativeExecutionFinished === true`，按真实结果收割而不是改写成「产物未落地」。

## 六、故障处置速查

| 场景 | 判定 / 处理 | 依据 |
| --- | --- | --- |
| `jobs.json` JSON 损坏或 `jobs` 非数组 | 改名隔离为 `.corrupt-<now>`、写 `.corrupt` 标记、`loadForIdempotency().safe === false`、停止推进并报错 | 硬不变量 B、`quarantine` |
| `jobs.json` 权限 / I/O 不可读 | `state: 'unreadable'`、`safe: false`，不视为空现场 | `load()` |
| 存在 `.corrupt` 标记但主文件缺失 | 仍判 `corrupt`，直到一次成功 `writeAtomic` 清标记 | `load()` ENOENT 分支 |
| Windows 上 rename 遇 EPERM/EBUSY | 退避 10/30/60/100ms 重试 4 次，仍失败抛 `JobsStoreError('jobs-rename')` | `RENAME_RETRY_MS` |
| 序列化遇到函数值 / 凭证键 | 拒绝写入并抛 `JobsStoreError`，不静默丢字段或泄密 | `serializeJobs` |
| 另一实例停更超过接管阈值 | `planForeignJob` 按阶段 `leave / void / adopt`；`queued + auto` 作废释放幂等，`submitting` 作废 | `NO_EXECUTOR_STAGES` |
| 宿主崩溃后原生执行器丢失 | `planNativeReplay` 按 `nativeChannel` 快照重跑，复用尚存的 `resumeDocsDir`；取消 / 尝试到顶 / 终态三条刹车 | `NATIVE_MAX_ATTEMPTS_DEFAULT = 3` |
| 事件日志写不进去 | `appendLog` 返回 `false` 不打断编译；`job.logError` 与 `note` 如实暴露 | `recordNativeLog` |
| 日志文件超过上限 | 按行丢弃前一半，保留最近现场 | `MAX_LOG_BYTES`、`trimIfNeeded` |
| 编译有成果但存在未消化变更 / 失败 / 质量问题 | `judgeOutcome` 判 `partial`，写入 `blockers`，`canAdvanceBaseline = false`；记录写到仓库外避免脏工作区 | `judgeOutcome`、`saveRecord` |
| git 输出中文路径八进制转义 | `withQuotepathOff` 前置关闭 + `decodeGitPath(s)` / `decodeGitPaths` 兜底解码 | `lib/git-paths.js` |
| 报告间同名路径判不等 | 统一使用 `toPosix` 归一分隔符，不做路径规范化或大小写折叠 | `toPosix` |
