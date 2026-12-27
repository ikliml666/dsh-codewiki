---
title: 运行时支撑模块（root_5_runtime_support）
type: module
source_files:
  - lib/engine/workspace-snapshot.js
  - lib/git-paths.js
  - lib/job-logs.js
  - lib/job-store.js
tags: []
generated_by: fsoft-native
fsoft_page: root_5/root_5_runtime_support.md
---
# 运行时支撑模块（root_5_runtime_support）

## 简介

本模块是 dsh-codewiki 编译运行时的**基础设施层**。它不产出 wiki 文章，也不做质量裁决，而是为上层引擎与作业服务提供四类与「现场」有关的能力：

1. 把 git 输出的非 ASCII 转义路径与 Windows 反斜杠路径归一成可比较的 POSIX 路径；
2. 把工作区未提交改动合成一个真实但不挂 ref 的临时 commit，让引擎的记账与它实际读到的工作区内容对齐；
3. 把引擎事件以 NDJSON 形式落盘到仓库外，保证长任务在宿主重启后仍可追查；
4. 把作业状态、跨实例锁、所有权与原生通道重放裁决收口到可测试的持久化层。

| 文件 | 核心导出 | 职责 |
| --- | --- | --- |
| `lib/git-paths.js` | `decodeGitPath`、`toPosix`、`withQuotepathOff`、`decodeGitPaths` | git 路径转义解码与 POSIX 分隔符归一；路径语义的**唯一实现** |
| `lib/engine/workspace-snapshot.js` | `createWorkspaceSnapshot`、`snapshotExists`、`shortSha` | 用独立 index 造含工作区改动的临时 commit，不写 ref，不动用户现场 |
| `lib/job-logs.js` | `appendLog`、`readLogTail`、`logStats`、`logFileOf` | 单任务单文件 NDJSON 日志，仓库外存储，超限自动裁剪 |
| `lib/job-store.js` | `normKey`、`createJobsStore`、`serializeJobs`、`planNativeReplay` 等 | 作业持久化、原子写、损坏隔离、跨进程 tick 锁、所有权与重放裁决 |

设计上最重要的约定是：**支撑层只负责把事实保存准确，不替业务层做宽松判断**。读不出作业现场时必须 fail-closed，造不出快照时必须退回旧记账而不是让编译失败，日志写失败必须返回 `false` 而不是打断编译。

> 相关模块：变化集采集见 [root_change_set](root-change-set.md)，原生运行裁决见 [root_2_native_run](root-2-native-run.md)，质量门见 [root_5_quality_gate](root-5-quality-gate.md)，落地事务见 [root_apply_plan](root-apply-plan.md)，服务装配见 [index.js](index-js.md)。

## 一、架构与组件关系

### 1.1 在流水线中的位置

```mermaid
flowchart TB
    subgraph UP["上游"]
        A["index.js createJobService<br/>index.js.md"] --> B["collectChangeSet<br/>root_change_set.md"]
        B --> C["runNativeJob<br/>root_2_native_run.md"]
    end
    subgraph MOD["本模块 root_5_runtime_support"]
        GP["git-paths.js<br/>toPosix / decodeGitPath / withQuotepathOff"]
        WS["workspace-snapshot.js<br/>createWorkspaceSnapshot"]
        JL["job-logs.js<br/>appendLog / readLogTail"]
        JS["job-store.js<br/>normKey / createJobsStore / planNativeReplay"]
    end
    subgraph DOWN["下游"]
        G["gateNativeOutput<br/>root_5_quality_gate.md"]
        P["applyNativeOutput<br/>root_apply_plan.md"]
        UI["jobSummary 与面板端点<br/>index.js.md / client.js.md"]
    end
    B --> GP
    C --> WS
    C --> JL
    A --> JS
    WS --> G
    C --> P
    JS --> UI
    JL --> UI
```

### 1.2 依赖方向

```mermaid
flowchart LR
    subgraph CORE["本模块"]
        GP["git-paths.js"]
        WS["workspace-snapshot.js"]
        JL["job-logs.js"]
        JS["job-store.js"]
    end
    WS -->|"toPosix"| GP
    IDX["index.js"] -->|"withQuotepathOff"| GP
    IDX -->|"createJobsStore 等"| JS
    IDX -->|"appendLog 等"| JL
    NR["native-run.js"] -->|"createWorkspaceSnapshot"| WS
    NR -->|"onLog 回调"| JL
    JS -.->|"独立实现 normKey<br/>不反向依赖 index.js"| IDX
```

依赖是单向的：`workspace-snapshot.js` 复用 `git-paths.js` 的 `toPosix`；其余三个文件只依赖 Node 内置模块。`job-store.js` 刻意复制了 `normKey` 的语义而不从 `index.js` 引入，目的是让持久化层可以独立测试，也避免形成循环依赖。

## 二、核心组件

### 2.1 `lib/git-paths.js`：路径语义的收口点

git 的路径输出与代码里的路径比较之间存在两层落差：

1. `core.quotepath` 默认为 `true`，非 ASCII 路径会以八进制字节转义并被双引号包裹，例如 `"a/\344\270\255.md"`。用字面量做白名单或 `startsWith('.codewiki/')` 时会当场失配。
2. 转义按**字节**进行，一个中文字符对应三个 `\NNN`，因此不能逐字符还原，必须把字节重新拼成 `Buffer` 再按 UTF-8 解码。

本模块同时提供两条互补路径：

| 导出 | 语义 |
| --- | --- |
| `GIT_QUOTEPATH_OFF` | `['-c', 'core.quotepath=false']`，必须紧跟 `git` 之后、子命令之前 |
| `withQuotepathOff(args)` | 给参数表前置关闭参数，已是关闭状态则不重复添加 |
| `decodeGitPath(p)` | 解开已被转义的路径；非双引号包裹的转义串原样返回，幂等 |
| `decodeGitPaths(list)` | 整份清单解码，保持顺序并丢弃空行 |
| `toPosix(p)` | 仅把 `\` 换成 `/`；不 trim、不去 `./`、不做 `path.posix.normalize` |

`toPosix` 是 POSIX 分隔符归一的**唯一实现**。此前该逻辑散落在 apply-plan、manifest、mapping、native-state、output、quality-gate 等多个模块，任何一处漏改都会让同一条路径在两份报告里「看起来一样却判不等」。它刻意不做 `normalize`，因为 `..` 的上跳语义属于安全判据，必须由调用方显式判定。

`decodeGitPath` 的解码流程如下：

```mermaid
flowchart TB
    A["输入字符串 p"] --> B{"是否双引号包裹"}
    B -->|"否"| Z["原样返回"]
    B -->|"是"| C["取 inner 并逐字符扫描"]
    C --> D{"遇到反斜杠"}
    D -->|"后跟 3 位八进制"| E["parseInt 后 push 字节"]
    D -->|"后跟简单转义"| F["按 SIMPLE_ESCAPES push 字节"]
    D -->|"未知转义"| G["保留反斜杠本体"]
    D -->|"普通字符"| H["ASCII 直取或 UTF-8 编码后 push 字节"]
    E --> I["Buffer.from(bytes).toString('utf8')"]
    F --> I
    G --> I
    H --> I
    I --> J["返回解码结果"]
```

解不开的输入一律保守返回原样：宁可让上层看到一个陌生字面量，也不吐出半个路径。

### 2.2 `lib/engine/workspace-snapshot.js`：未提交改动的临时消费基线

FSoft 引擎只从 `<old_commit>..<new_commit>` 取 diff，未提交改动不进它的 `update_record`。插件侧能采集到 committed、staged、unstaged、untracked 四路改动，但引擎实际读的是工作区文件，而 `metadata.json` 的 `commit_id` 只能写 HEAD。于是产物与账本错位：本轮写进文章的是工作区内容，下一轮却拿 HEAD 当 `old_commit`，这些改动会被当成已消化而漏掉。

`createWorkspaceSnapshot` 用**独立 index 文件**解决这个问题：

```mermaid
flowchart TB
    A["createWorkspaceSnapshot"] --> B{"repoRoot 是否存在"}
    B -->|"否"| F0["ok false 并带 error"]
    B -->|"是"| C{"changeSet 有脏改动"}
    C -->|"无"| F1["ok false 无需快照"]
    C -->|"有"| D["git rev-parse HEAD 取 parent"]
    D --> E["mkdtemp 建临时目录<br/>GIT_INDEX_FILE 指向其中 index"]
    E --> G["git read-tree parent"]
    G --> H["git add -A -- ."]
    H --> I["git write-tree 得 tree"]
    I --> J["git commit-tree tree -p parent<br/>不写任何 ref"]
    J --> K{"sha 是否 40 位十六进制"}
    K -->|"否"| F2["ok false 并带 error"]
    K -->|"是"| L["git diff --name-only parent..sha 统计 files"]
    L --> M["finally 删除临时目录"]
    M --> N["返回 ok true 与 sha"]
```

关键性质：

- 用户的分支、HEAD、工作区、真实 index **一个字节都不动**；`add -A` 只作用于 `GIT_INDEX_FILE` 指向的临时 index。
- 得到的 sha 是真实可达 commit，对象落在 `.git/objects` 里，可被 `git cat-file` 校验。
- 它不挂在任何 ref 上，不能作为已提交基线推进，gc 后自然消失。因此质量门仍判 `partial`，因为快照不是仓库历史里的提交；重放时按快照重跑一轮，不会推进基线。
- 快照失败一律 `ok:false` + `error`，调用方退回「用 HEAD 记账」的旧行为并记 note，绝不因为造不出快照就让一次编译失败。

返回值形状：

```javascript
{ ok: boolean, sha: string, parent: string, files: number, skipped: string[], error?: string }
```

辅助导出：

| 导出 | 用途 |
| --- | --- |
| `snapshotExists({ repoRoot, sha })` | 用 `git cat-file -t` 校验对象类型是 `commit`，给测试与排障用，不参与裁决 |
| `shortSha(sha)` | 经 `toPosix` 后截取前 12 位，供日志与 note 显示 |

调用链见 [root_2_native_run](root-2-native-run.md)：`runNativeJob` 在引擎启动前按 `staged + unstaged + untracked` 的数量判断是否需要快照，成功时把 `snapshot.sha` 作为 `commitId` 下发给引擎，同时写入 `inc.workspaceSnapshot` 与 `inc.consumedCommit`；质量门收到 `consumedInputCommit` 后据此判断产物与输入是否对齐，细节见 [root_5_quality_gate](root-5-quality-gate.md)。

### 2.3 `lib/job-logs.js`：可跨进程存活的事件日志

引擎日志此前只留在 `job.nativeLogs` 的最近 20 条里，纯内存、不序列化、不进 `jobSummary`。真机上一次长编译结束后只能查到最后几分钟，宿主重启或任务被 `MAX_JOBS_KEPT` 截断时更是全部消失。本模块把日志落到**仓库外**的 NDJSON 文件，避免 `.codewiki/` 里多出未跟踪文件而每轮都脏工作区。

| 导出 | 行为 |
| --- | --- |
| `logFileOf(jobId)` | 路径为 `LOG_ROOT/<jobId 清洗后>.ndjson`，`jobId` 中非 `[\w.-]` 字符替换为 `_` |
| `appendLog(jobId, entry)` | 追加一行；写失败返回 `false` 而不抛，调用方需把失败如实报进 `job.logError` |
| `readLogTail(jobId, limit)` | 读回最近 N 条，limit 钳制到 1–5000，坏行跳过 |
| `logStats(jobId)` | 返回 `{ path, bytes, updatedAt }`，文件不存在时 `bytes: 0`、`updatedAt: null` |

固定字段由 `serialize` 生成：`at`、`jobId`、`phase`、`kind` 以及调用方传入的 `entry`。字段形状固定，避免同一文件里出现多种无法解析的结构。

容量控制由 `MAX_LOG_BYTES` 决定，默认 2 MB，最小 64 KB。超过阈值时 `trimIfNeeded` 丢弃前一半行，保留最近现场；截断失败只让文件继续变大，不打断编译。

```mermaid
sequenceDiagram
    participant E as "引擎与模型桥"
    participant N as "native-run.js"
    participant L as "job-logs.js"
    participant D as "NDJSON 文件"
    participant J as "jobSummary"
    participant U as "面板端点"
    E->>N: onLog 事件
    N->>L: appendLog(jobId, entry)
    L->>D: mkdirSync 后 appendFileSync 一行
    D-->>L: 写入结果
    L-->>N: true 或 false
    N->>J: 最近 40 条进 nativeLogs
    U->>J: 2s 轮询读取摘要
    U->>L: 按需调用 readLogTail 翻全量
```

`index.js` 的 `jobSummary` 会暴露 `nativeLogs`、`logFile` 与 `logError`，面板据此区分「日志未开启」与「日志写入失败」。桥的 `onLog` 只记方法与状态码，不记请求头、body 或占位 key，凭证不会随日志泄漏。

### 2.4 `lib/job-store.js`：作业现场与跨实例协调

这是从 `index.js` 中抽出的可测部分。`index.js` 里的 `createJobService` 把磁盘读写与 `tick` 的业务推进缠在一起，任何一条语义都只能靠起两个真宿主来验证。本模块只保留三件事：磁盘层、现场合并、原生通道重放。

#### 2.4.1 硬不变量

| 编号 | 不变量 |
| --- | --- |
| A | `jobs.json` 只通过「写临时文件 + fsync + rename」替换，读到的内容要么是上一版要么是新版，不存在半写状态 |
| B | 读不出来时不允许当成「没有活动任务」；调用方必须能区分 `ok`、`missing`、`corrupt`、`unreadable`，幂等判定只在 `ok`、`missing` 上成立 |
| C | 敏感凭证与函数值不得进 `jobs.json`；`JSON.stringify` 对函数静默丢弃，因此主动检测并抛错 |
| D | 取消是终态；任何重放裁决都必须先看 `cancelRequested`，绝不复活血 |

#### 2.4.2 `normKey` 与序列化闸门

`normKey(p)` 做 `path.normalize`、去尾部分隔符，并仅在 `win32` 上折叠大小写。它与 `index.js` 的 `normPathKey` 同语义，但独立实现，以免持久化层反向依赖服务层。

`serializeJobs(payload)` 在 `JSON.stringify` 的 replacer 中拦截两类值：

- 函数值：抛 `JobsStoreError`，code 为 `job-serialize-function`。执行期依赖应由新宿主按当前配置重建，不进快照。
- 键名命中 `api[-_]?key|secret|passw|authorization|private[-_]?key|(^|[-_])token$` 的字段：抛 `JobsStoreError`，code 为 `job-secret-field`。放宽到「包含」是因为真实事故里的键名是 `CODEWIKI_API_KEY` 这类环境变量名。`maxTokens`、`outputTokens` 等计数字段不含凭证，不受影响。

#### 2.4.3 磁盘层与跨进程锁

`createJobsStore({ file, maxKept = 30, instanceTag = 'svc' })` 返回 `{ file, lockFile, instanceTag, load, loadIfChanged, loadForIdempotency, save, writeAtomic, acquireTickLock, releaseTickLock }`。

本实例缓存一份磁盘签名（主文件与 `.corrupt` 标记的 `mtimeMs:ctimeMs:size:ino` 拼成）：`load` 在读取前后签名一致时记下它，所有坏状态路径（`unreadable`、`corrupt`、标记存在）都清空它；`writeAtomic` 成功 rename 后按临时文件与目标的 inode 是否一致重新取签名。`loadIfChanged()` 先比签名，未变时直接返回 `{ unchanged: true, state: 'ok', safe: true }`，既不读文件也不返回共享对象（调用方会原地改 job 对象，共享缓存会把内存改动污染进缓存）；签名变了或未知时才回落到 `load()`，并补上 `unchanged: false` 与 `safe`。

```mermaid
flowchart TB
    LC["loadIfChanged"] --> SG{"磁盘签名与上次一致"}
    SG -->|"是"| U["unchanged true 直接返回"]
    SG -->|"否"| A["load"]
    A --> B{"readFileSync"}
    B -->|"ENOENT"| C{"有 .corrupt 标记"}
    C -->|"有"| D["state corrupt 带历史原因或隔离标记存在"]
    C -->|"无"| E["state missing"]
    B -->|"其他 I/O 错误"| F["state unreadable"]
    B -->|"成功"| G{"JSON.parse 且 jobs 是数组"}
    G -->|"是"| H["state ok"]
    G -->|"否"| I["quarantine 改名为 .corrupt 时间戳<br/>写 .corrupt 标记"]
    I --> J["state corrupt"]
    H --> K["loadIfChanged / loadForIdempotency 给出 safe 布尔"]
    E --> K
    D --> L["safe false 上层 fail closed"]
    F --> L
    J --> L
```

损坏文件被改名保留证据而不是删掉，面板与人需要看到「上一版到底坏在哪」。`.corrupt` 标记会一直存在，直到一次成功写入证明现场恢复正常；`writeAtomic` 成功 rename 后会清掉该标记。标记文件本身也走「临时文件 + rename」原子落盘，避免留下半截 JSON；即使极端断电残留一个读不出内容的空标记，只要 `${file}.corrupt` 文件存在，`load` 的 ENOENT 分支就返回 `corrupt` 并 fail-closed，不会误报成「全新机器」的 `missing`。

写入流程的要点：

- 临时文件与目标同目录同卷，避免跨卷 rename 退化成复制而失去原子性；
- 先 `fsyncSync(fd)` 再 `renameSync`，顺序反了会在断电后留下长度已知但内容空洞的文件；
- Windows 上 rename 可能因目标被短暂占用而 `EPERM`/`EBUSY`，按 `[10, 30, 60, 100]` ms 退避重试 4 次，仍失败抛 `JobsStoreError`；
- `save(jobs)` 只保留最后 `maxKept` 条，序列化为紧凑 JSON（不带缩进）。

tick 锁用 `${file}.lock`，内容带 `process.pid|instanceTag|Date.now()`：

```mermaid
sequenceDiagram
    participant T1 as "实例 A tick"
    participant LK as "jobs.json.lock"
    participant T2 as "实例 B tick"
    participant S as "jobs.json"
    T1->>LK: writeFileSync flag wx 获取 token
    T2->>LK: writeFileSync flag wx 遇 EEXIST
    T2->>LK: statSync 检查 mtime
    LK-->>T2: 年龄小于 staleMs 让路
    T1->>S: mergeFromDisk 后推进并 save
    T1->>LK: releaseTickLock 校验 token 后 unlink
```

释放时校验归属，绝不会删掉「已经超时被别的实例接管」的锁。存活判定只用真实时钟的 mtime，不拿调用方合成的 `now` 去减，否则负年龄会被读成「活的」，崩溃锁永远等不到接管。

#### 2.4.4 现场合并、所有权与心跳

| 导出 | 语义 |
| --- | --- |
| `TERMINAL_STAGES` | `done`、`partial`、`failed`、`cancelled` |
| `NO_EXECUTOR_STAGES` | `queued`、`submitting`，没有执行器可丢，超时不等于「原生执行器丢失」 |
| `isTerminalStage(stage)` | 终态判断 |
| `OWNERSHIP` | `mine`、`legacy`、`live-other`、`idle-no-executor`、`orphan` |
| `FOREIGN_ACTION` | `leave`、`adopt`、`void` |
| `lastSeenAt(job)` | 取 `heartbeatAt`、`updatedAt`、`createdAt` 中最大的有效时间戳 |
| `classifyOwnership(job, opts)` | 无 owner 视为 `legacy`，同实例为 `mine`，停更按阶段分 `idle-no-executor` 或 `orphan` |
| `planForeignJob(job, opts)` | 非终态且属别人的任务如何处置 |
| `heartbeat(job, opts)` | 仅本人任务按 `HEARTBEAT_MS = 30000` 节流刷新心跳 |
| `adoptOrphan(job, opts)` | 改写 owner 与时间戳，接管孤儿 |
| `findActiveJob(jobs, cwd, opts)` | 同仓返回**最新**一条非终态任务，避免历史遗留多条活动记录 |
| `reassignSession(job, sessionId, opts)` | 会话变更时保留最近 10 条归属历史 |
| `mergeJobLists({ mine, disk, dirtyIds })` | 磁盘版本仅在「本实例未改过且更新时间更新」时覆盖内存版本 |

`planForeignJob` 的关键分流是：`queued` 且 `auto === true` 的遗留排队项直接 `void`，因为它与下一轮扫描重复，几小时前的旧请求没有继续排队价值；用户手动提交的排队项则 `adopt` 后按 FIFO 继续。`submitting` 没有可续状态，任何来源都 `void`。旧实现一概跳过，会让宿主重启前提交的排队项永久卡住，既占闸门窗口，又让同仓幂等一直命中它。

`index.js` 的 `mergeFromDisk` 会调用 `loadIfChanged`：磁盘签名未变时直接返回 `unchanged`，跳过读盘与合并；确实要读盘时若 `safe` 为假就抛错停止推进，避免把损坏现场当空任务而重复编译。

#### 2.4.5 原生通道重放

`snapshotNativeRun(job, opts)` 只收「下次还能原样再下发的执行配置」：解释器和入口、超时、scope、kind、language、并发度、原始树根目录、产物目录、尝试次数与时间戳。明确**不收** llm 服务、bridge、随机端口、占位 key、`onProgress`/`onLog` 回调和任何 provider 凭证。

`planNativeReplay(job, opts)` 的裁决顺序：

```mermaid
flowchart TB
    A["planNativeReplay"] --> B{"终态"}
    B -->|"是"| F0["不可重播 任务已是终态"]
    B -->|"否"| C{"cancelRequested"}
    C -->|"是"| F1["不可重播 取消是终态"]
    C -->|"否"| D{"nativeChannel 完整"}
    D -->|"否"| F2["不可重播 缺少引擎快照"]
    D -->|"是"| E{"attempt 达到上限"}
    E -->|"是"| F3["不可重播 连续中断到顶"]
    E -->|"否"| G["重播 attempt 加一"]
    G --> H{"旧 docsDir 仍存在"}
    H -->|"是"| I["resumeDocsDir 保留已完成叶子断点"]
    H -->|"否"| J["resumeDocsDir 为 null"]
```

默认 `NATIVE_MAX_ATTEMPTS_DEFAULT = 3`，`NATIVE_SNAPSHOT_VERSION = 1`。重放时只补水缺失状态，不覆盖引擎已提交的叶子终态；Python 适配器按签名决定能否续用。旧行为把「执行器丢失」直接判 `failed`，是纯损失；新行为在三条刹车（取消、尝试次数到顶、终态）之外允许重跑，用户不必手工重新提交。

## 三、跨模块协作流程

### 3.1 一轮编译中的支撑调用

```mermaid
sequenceDiagram
    participant S as "JobService"
    participant N as "native-run.js"
    participant C as "change-set.js"
    participant W as "workspace-snapshot.js"
    participant E as "FSoft 引擎"
    participant G as "quality-gate.js"
    participant P as "apply-plan.js"
    participant L as "job-logs.js"
    S->>N: tickNative 启动 runNativeJob
    N->>C: collectChangeSet 采集四路改动
    C-->>N: changeSet
    N->>W: createWorkspaceSnapshot 有脏改动时
    W-->>N: sha 或 error
    N->>E: runEngine 下发 commitId 为快照或 HEAD
    E->>L: onLog 事件经 appendLog 落盘
    N->>G: gateNativeOutput 带 consumedInputCommit
    G-->>N: GateReport
    N->>P: applyNativeOutput 写盘索引基线提交
    P-->>N: ApplyResult
    N->>L: 收尾事件落盘
    N-->>S: EngineResult
    S->>S: jobSummary 暴露日志路径与结果摘要
```

### 3.2 宿主重启与多实例并存

```mermaid
flowchart TB
    A["宿主启动 createJobService"] --> B["loadForIdempotency"]
    B --> C{"safe"}
    C -->|"否"| D["抛错拒绝提交<br/>避免重复编译"]
    C -->|"是"| E["mergeJobLists 合并磁盘现场"]
    E --> F["tick 获取跨进程锁"]
    F --> G{"拿到锁"}
    G -->|"否"| H["本轮让路"]
    G -->|"是"| I["心跳与非终态任务巡检"]
    I --> J{"owner 不是本实例"}
    J -->|"活着的"| K["leave 跳过"]
    J -->|"停更"| L["planForeignJob 判 void 或 adopt"]
    I --> M{"nativeStarted 且执行器丢失"}
    M -->|"是"| N["planNativeReplay 按快照重跑或显式失败"]
    F --> O["releaseTickLock 校验 token"]
```

## 四、配置与运维

| 变量或参数 | 作用 | 默认值 |
| --- | --- | --- |
| `DSH_CODEWIKI_LOG_DIR` | NDJSON 日志根目录 | `os.tmpdir()/dsh-codewiki-logs` |
| `DSH_CODEWIKI_LOG_MAX_BYTES` | 单任务日志上限，最小 64 KB | 2 MB |
| `DSH_CODEWIKI_NATIVE_RECORD_DIR` | 原生更新记录输出目录，由 `index.js` 读取 | 仓库外临时目录 |
| `DSH_CODEWIKI_NATIVE_RAW_TREE_DIR` | 引擎原始树留档目录，由 `index.js` 读取 | 仓库外临时目录 |
| `maxKept` | `createJobsStore` 保留的作业条数 | 30 |
| `instanceTag` | 锁与所有权标记，实际由 `createJobService` 传入实例 id | `svc` |
| `orphanTakeoverMs` | 判定别的实例停更的阈值 | 由 `index.js` 传入 |
| `staleMs` | tick 锁超时接管阈值 | 60000 |

包运行要求见 `package.json`：`node >= 24.9.0`、`dsh >= 0.2.0-rc.0`。原生引擎环境的安装方式见 `tools/fsoft-engine/setup-env.sh`，该脚本在仓库外建 venv，按冻结清单 `--no-deps` 落盘后跑 `pip check` 与 import 冒烟；相关配置说明见 [root_6](root-6.md)。

排障时可按现象定位：

| 现象 | 首先检查 |
| --- | --- |
| 面板显示 `logError` | `appendLog` 返回 `false`，检查 `DSH_CODEWIKI_LOG_DIR` 是否可写 |
| 下一轮增量漏掉改动 | `createWorkspaceSnapshot` 是否失败并退回 HEAD 记账，看 note 与 `nativeResult.incremental.consumedCommit` |
| 中文路径判不等 | 上游 git 调用是否带 `withQuotepathOff`，历史清单是否经 `decodeGitPaths` |
| 提交被拒并提示现场不可读 | `loadIfChanged` / `loadForIdempotency` 的 `state` 与 `safe`，查看 `.corrupt` 标记与 `.corrupt-时间戳` 文件 |
| 同仓任务被重复提交 | 跨进程 tick 锁、`findActiveJob` 与 `mergeFromDisk` 的 `dirtyIds` 合并逻辑 |
| 宿主重启后任务被判失败 | `planNativeReplay` 的 `reason`，检查 `nativeChannel` 快照与 `attempt` |

## 五、边界与不变量总结

- 支撑层**不做业务裁决**：快照失败只降级记账，日志失败只返回 `false`，质量门与终态仍由 [root_5_quality_gate](root-5-quality-gate.md) 与 [root_2_native_run](root-2-native-run.md) 决定。
- 路径归一只有一处实现；`toPosix` 不改 `.`/`..` 语义，安全判据由调用方显式处理。
- 工作区快照不写 ref、不改用户 index、不能推进基线；它只是让产物与账本对齐的临时 commit。
- 作业现场读不出来就是 fail-closed；`missing` 才是「全新机器」，`corrupt` 与 `unreadable` 都不能当空任务。
- 凭证与函数值不进 `jobs.json`，桥与日志不落请求头和占位 key。
- 取消是终态，重放、接管、心跳都不能复活血。

搜索索引等运行时旁路能力不在本模块范围，见 [root_6](root-6.md)。
