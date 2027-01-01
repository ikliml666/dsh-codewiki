---
title: 引擎客户端生命周期与工作区快照
type: module
source_files:
  - lib/engine/client.js
  - lib/engine/manifest.js
  - lib/engine/workspace-snapshot.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Engine_Execution,_Native_Runtime,_and_Validation/Engine_JavaScript_Runtime_Planning_and_Quality_Pipeline/Engine_Client_Lifecycle_and_Workspace_Snapshot.md
---
# 引擎客户端生命周期与工作区快照

本页覆盖 `lib/engine/client.js`、`lib/engine/manifest.js`、`lib/engine/workspace-snapshot.js` 三个文件，是 Node 宿主与 FSoft Python 原生引擎之间的**进程边界、环境锁与输入对齐层**。

它们共同回答三个问题：

1. **怎么跑**：如何以受管子进程启动引擎、写一行请求 JSON、读回 JSON-lines，并在超时/静默/取消/崩溃/协议破坏时产出**可机读**的失败，而不是模糊异常（`client.js`）。
2. **跑的是哪份引擎**：如何只读探测环境、计算指纹、与落盘锁比对、诊断漂移与依赖闭合状态（`manifest.js`）。
3. **产物对应哪份代码**：如何把 `staged` / `unstaged` / `untracked` 未提交改动合成一个真实但不挂 ref 的临时 commit，交给只认 committed diff 的引擎记账（`workspace-snapshot.js`）。

三者位于 Engine JavaScript 运行时、规划与质量流水线 的入口侧：上游是 扩展入口与生命周期 的任务调度与取消，下游是 [LLM 与原生运行时桥](llm-bridge-integration.md) 的编排、[质量门、校对与结果契约](quality-gate-proofreading-and-result-contract.md) 的裁决和 [计划应用与 Wiki 文档维护](plan-application-and-wiki-documentation-maintenance.md) 的落盘。引擎子进程内部实现见 Python 引擎运行时。

---

## 1. 架构与职责边界

### 1.1 分层定位

```mermaid
flowchart TB
  subgraph HOST["Node 宿主（扩展进程）"]
    IDX["index.js：createJobService / startNativeRun / tickNative<br/>AbortController、任务状态、日志与 notes"]
    NR["native-run.js：runNativeJob<br/>环境锁 → 增量决议 → 工作区快照 → 引擎调用 → 门 → apply"]
    BR["llm-bridge.js：模型桥<br/>占位 key、阶段档位、空产出熔断"]
    subgraph THIS["本模块：客户端生命周期与环境/快照"]
      MF["manifest.js<br/>doctor / probeEnvironment / fingerprintOf / compareLock / buildLockBody / writeLock"]
      WS["workspace-snapshot.js<br/>createWorkspaceSnapshot / snapshotExists / shortSha"]
      CL["client.js<br/>runEngine / createProtocolReader"]
    end
    CT["contract.js<br/>engineResult / engineProgress / engineError / ENGINE_CONTRACT_VERSION"]
    PT["process-tree.js<br/>terminateProcessTree / isAlive"]
    GATE["quality-gate.js：gateNativeOutput / assessBaseline"]
    APPLY["apply-plan.js：applyNativeOutput"]
  end
  subgraph PY["Python 引擎子进程（独立进程组）"]
    EP["entry.py：main / _ProtocolOnly<br/>stdout 仅 JSON-lines"]
    FS["FSoft 引擎：doctor / generate / update"]
  end
  GIT[".git/objects 与真实 index"]

  IDX -->|signal / timeoutMs| NR
  NR -->|1. doctor 探测| MF
  MF -->|probe 回调| CL
  NR -->|1.9 未提交改动| WS
  WS -->|GIT_INDEX_FILE 隔离| GIT
  NR -->|2. 模型桥| BR
  NR -->|action=generate/update| CL
  CL -->|spawn + stdin 请求行| EP
  EP --> FS
  EP -->|stdout: hello/progress/error/result| CL
  CL -->|终止进程树| PT
  CL -->|归一结果| CT
  CT --> NR
  NR --> GATE
  GATE -->|consumedInputCommit=snapshot.sha| WS
  NR -->|buildLockBody 进写集| MF
  NR --> APPLY
```

### 1.2 三个文件的职责边界

| 文件 | 做什么 | 明确不做什么 |
| --- | --- | --- |
| `lib/engine/client.js` | 起受管子进程；写一行请求 JSON；增量解析 JSON-lines；翻译为 `EngineResult` / `EngineProgress` / `EngineError`；超时/静默/取消/崩溃/协议破坏给出可机读失败 | 不实现聚类、图 diff、文章写作；不读凭证、不连模型（模型通道由 `llm-bridge.js` 提供）；不写 `.codewiki`（落盘与映射在 `output.js` / `mapping.js`） |
| `lib/engine/manifest.js` | 读引擎版本与依赖闭合状态、计算稳定指纹；与落盘 lock 比对并指出具体漂移项；构造/写入 `.codewiki/engine-lock.json`；`doctor` 只读诊断 | 不装依赖、不修环境、不联网；环境修复由 [tools/fsoft-engine/setup-env.sh](../../tools/fsoft-engine/setup-env.sh) 负责 |
| `lib/engine/workspace-snapshot.js` | 用独立 index 合成含全部工作区改动的临时 commit（不写 ref）；提供存在性与短 sha 辅助 | 不修改用户分支、HEAD、工作区或真实 index；不把快照当已提交基线推进 |

### 1.3 与宿主的依赖方向

- `client.js` 只依赖 `contract.js` 与 `process-tree.js`，是「阶段 2：Node ↔ Python 的薄适配层」。
- `manifest.js` 依赖 `node:fs` / `node:path` / `node:crypto` 与 `lib/git-paths.js::toPosix`；`probe` 由调用方注入，因此本层是纯的、可单测，进程管理留在 `client.js`。
- `workspace-snapshot.js` 依赖 `node:child_process` / `node:fs` / `node:os` / `node:path` 与 `lib/git-paths.js::toPosix`；`changeSet` 由 lib/change-set.js::collectChangeSet 提供。
- `native-run.js::runNativeJob` 按序调用三者：`doctor` → （工作区快照）→ `runEngine` → `gateNativeOutput` → `applyNativeOutput`；引擎锁正文通过 `buildLockBody` 作为 `extraFiles` 与产物同事务写入。
- `index.js::createJobService` 的 `startNativeRun` 创建 `AbortController` 并把 `signal` / `timeoutMs` / `onProgress` / `onLog` 传入 `runNativeJob`；`cancel(jobId)` 通过 `nativeAborters.get(job.id).abort()` 触发取消。

---

## 2. 引擎客户端生命周期（`lib/engine/client.js`）

### 2.1 协议不变量与关键常量

协议版本独立于结果契约版本：前者管「行怎么长」，后者管「结果字段」。

| 常量 / 导出 | 值 | 说明 |
| --- | --- | --- |
| `ENGINE_PROTOCOL_VERSION` | `1` | `hello.protocolVersion` 必须匹配，否则记 `protocol-version` 违规 |
| `DEFAULT_MAX_LINE_BYTES` | `4 * 1024 * 1024` | 单行上限，防引擎失控吐超长行吃内存；可通过 `maxLineBytes` 覆盖 |
| `DEFAULT_STDERR_TAIL` | `4000` | 返回字段 `stderrTail` 的截断长度，缓冲区最多保留其 4 倍 |
| `DEFAULT_RESULT_GRACE_MS` | `2000` | `result` 到达后等进程自行收场的窗口；可通过 `resultGraceMs` 覆盖 |
| `DEFAULT_SILENCE_MS` | `Math.max(30_000, Number(process.env.DSH_CODEWIKI_ENGINE_SILENCE_MS) || 10 * 60 * 1000)` | 静默判死阈值，默认 10 分钟；显著大于 `entry.py` 的 `_HEARTBEAT_SEC = 60s`，留 10 倍余量区分「慢」与「死」；可通过 `silenceMs` 覆盖 |
| `timeoutMs` 默认 | `600000`（10 分钟） | 整轮调用上限；`native-run` 通常注入 `channel.timeoutMs`（默认 180 分钟） |

`runEngine` 强制遵守 6 条协议不变量：

1. stdout **只**是 JSON-lines；任何非 JSON 行记 `not-json` 违规，但**不丢弃**已收结果。
2. 每条消息必须带匹配的 `requestId`；不匹配记 `unknown-request`，绝不参与本次结果。
3. 没有 `result` 消息 = 协议破坏，即使退出码是 0 也判失败。
4. 退出码只表达**进程层**结果，语义以 `result` 为准：退出码 0 + 语义 `failed` 是失败；语义 `done` + 退出码非 0 保留 `done` 并记 `nonzero-exit` 违规。
5. 取消后到达的 `result` 记 `late-result` 并丢弃——取消是终态，不能被迟到的成功洗白。
6. 重复 `result` 先到的赢，后到的记 `duplicate-result` 违规（引擎 bug）。

### 2.2 `createProtocolReader`：纯逻辑增量解析器

`createProtocolReader({ requestId, maxLineBytes })` 与进程完全解耦，可按字节任意切分喂入，便于模拟管道分片单测。

```mermaid
flowchart TD
  A["push(chunk)<br/>Buffer 或 string"] --> B["Buffer.concat 追加到 buf"]
  B --> C{"buf 中有 0x0a？"}
  C -->|否| Z["检查残留 buf 是否超过 maxLineBytes<br/>超限则丢弃并记 line-too-long"]
  C -->|是| D["取出一行 lineBuf"]
  D --> E{"lineBuf.length > maxLineBytes？"}
  E -->|是| V1["violate('line-too-long') 并跳过"] --> C
  E -->|否| F["JSON.parse(utf8)"]
  F -->|抛错| V2["violate('not-json')<br/>记原始文本前 200 字符"] --> C
  F -->|非对象或数组| V3["violate('bad-shape')"] --> C
  F -->|对象| G{"type === 'hello'？"}
  G -->|是| H{"protocolVersion === 1？"}
  H -->|否| V4["violate('protocol-version')"] --> C
  H -->|是| C
  G -->|否| I{"msg.requestId === requestId？"}
  I -->|否| V5["violate('unknown-request')"] --> C
  I -->|是| J{"type"}
  J -->|progress| K["engineProgress(msg) 入 progress[]<br/>异常记 bad-shape；返回该快照供实时回调"]
  J -->|error| L["errors.push(engineError(msg.error ?? msg))<br/>语义失败，后面仍可能有 result"]
  J -->|result| M{"cancelled？"}
  M -->|是| V6["violate('late-result') 并丢弃"] --> C
  M -->|否| N{"resultSeen？"}
  N -->|是| V7["violate('duplicate-result')"] --> C
  N -->|否| O["result = engineResult(msg.result ?? {})<br/>resultSeen = true；异常记 bad-result"]
  J -->|其他| V8["violate('bad-shape') 未登记消息类型"]
  K --> C
  L --> C
  O --> C
  V2 --> C
  V3 --> C
  V4 --> C
  V5 --> C
  V6 --> C
  V7 --> C
  V8 --> C
  Z --> R["返回本次新解析的 progress 快照数组"]
```

对外 API：

| 成员 | 作用 |
| --- | --- |
| `push(chunk)` | 按字节缓冲并逐行解析，返回本次新解析出的 `progress` 快照数组（供实时回调）；多字节 UTF-8 跨 chunk 不会被切坏 |
| `get progress` | 已解析的进度快照（调用方按索引增量推送） |
| `get hasResult` | 是否已收到本次 `requestId` 的 `result`（用于「结果已到但进程不退」判定） |
| `markCancelled()` | 声明进入取消态，此后到达的 `result` 一律记 `late-result` |
| `end()` | 收尾：残留半行记 `not-json` 违规（截断 JSON 不能当结果）并清空缓冲；幂等；返回 `{result, progress, errors, violations, cancelled, endedWithResult, ended}` |

违规类别汇总：`not-json`、`bad-shape`、`protocol-version`、`unknown-request`、`bad-result`、`late-result`、`duplicate-result`、`line-too-long`。每条违规的 `detail` 截断至 500 字符。

### 2.3 `runEngine`：进程生命周期与竞态收敛

`spawnPlan(engine, cwd, env)` 把 `{command, args, env, cwd}` 规范为 `spawn` 参数，合并环境变量的顺序为 `{ ...process.env, ...(engine.env ?? {}), ...(env ?? {}) }`；`engine.command` 为空或 `engine` 非对象返回 `engine-missing` 失败。`spawn` 使用 `stdio: ['pipe', 'pipe', 'pipe']`、`windowsHide: true`，并在 POSIX 设置 `detached: true` 以形成独立进程组，Windows 侧由 `terminateProcessTree` 走 `taskkill /T /F`。

请求行写作 `JSON.stringify({ requestId, action, ...(options.payload ?? {}) }) + '\n'`，然后 `child.stdin.end()`（引擎读到 EOF 即开始干活）。`action` 仅允许 `doctor` / `generate` / `update` / `cancel`。

```mermaid
sequenceDiagram
  participant Caller as native-run.js
  participant RE as runEngine
  participant Reader as createProtocolReader
  participant Child as entry.py 子进程
  participant PT as terminateProcessTree

  Caller->>RE: runEngine({requestId, action, payload, signal, timeoutMs, onProgress, onLog})
  RE->>Reader: createProtocolReader({requestId, maxLineBytes})
  RE->>Child: spawn(command, args, detached=POSIX)
  RE->>Child: stdin 写一行请求 JSON 后 end()
  Child-->>RE: stdout hello / progress / error / result（JSON-lines）
  Child-->>RE: stderr 日志
  RE->>Reader: push(chunk) + markFrame()
  Reader-->>RE: 新 progress 快照
  RE->>Caller: onProgress(p)（异常不吞，收成 engine-crashed）
  RE->>Caller: onLog({kind:'stderr', text})
  Note over RE: result 到达 → armResultGrace()（默认 2000ms）

  alt 首先收到 exit
    RE->>Reader: end()
    RE-->>Caller: EngineResult（无 result → failed；语义以 result 为准）
  else timeout
    RE->>PT: killTree('timeout')
    PT-->>RE: 进程树终止
    RE-->>Caller: writtenCount>0 → partial，否则 failed（engine-timeout）
  else silence
    RE->>PT: killTree('silence')
    RE-->>Caller: writtenCount>0 → partial，否则 failed（engine-timeout）
  else signal abort
    RE->>Reader: markCancelled()
    RE->>PT: killTree('abort')
    RE-->>Caller: outcome='cancelled'（迟到 result 记 late-result 并丢弃）
  else spawn-error
    RE-->>Caller: failed（engine-missing）
  else result-grace
    RE->>PT: killTree('result-grace')
    RE-->>Caller: 按已收到的 result 收尾
  end
```

核心竞态由 `Promise.race([exited, timeout, silence, abort, spawnError, resultGrace])` 收敛，胜出后清理所有定时器，再按分支处置：

| 分支 | 处理 | 终态口径 |
| --- | --- | --- |
| `spawn-error` | `ENOENT` 等统一记 `engine-missing` | `failed`，message 含原生错误 |
| `timeout` | `killTree('timeout')`，最多再等 `exited` 5000ms | 取最后一条 `progress.writtenCount`：`> 0` → `partial` + `engine-timeout` blocker；否则 `failed('engine-timeout')`；附 `engine-timeout` 协议违规 |
| `silence` | 仅当 `child.exitCode === null`（引擎仍存活）时触发；`killTree('silence')` | 与 `timeout` 同口径，`writtenCount > 0` → `partial`，否则 `failed('engine-timeout')`；message 写明多少秒未收到任何协议帧（心跳也停了） |
| `abort` | `reader.markCancelled()` + `killTree('abort')` | `cancelled`，`stage` / `writtenCount` 只取**已确认的进度快照**，不取迟到 `result`；附 `engine-cancelled` 违规 |
| `result-grace` | `result` 已到但进程未在宽限内自行退出；`killTree('result-grace')` | 按已收到的 `result` 收尾，绝不把已确定的语义成功改判成超时/卡死；记 `result-grace` 日志 |
| `exit` / race 收尾 | 等待 `child.stdout` 的 `end`（2000ms 保险）确保管道余行读尽，再 `reader.end()` | 无 `result` → `engine-crashed`（`exitCode !== 0`）或 `engine-protocol`（退出码 0 但协议破坏），stderr 尾部拼进 message；有 `result` → 若非主动终止且 `exitCode !== 0` 追加 `nonzero-exit` 违规，然后 `finish(seen.result, extraViolations)` |

设计要点：

- **静默检测的动机**：默认超时曾为 180 分钟，僵死引擎会锁死调度闸门（默认 `parallelLimit = 1`）。心跳线程按 `_HEARTBEAT_SEC = 60s` 补帧，因此「多久没收到任何协议帧」能区分慢与死；轮询间隔为 `Math.max(1000, Math.min(30000, Math.floor(silenceMs / 4)))`。
- **结果宽限的动机**：引擎发出 `result(done)` 后若卡在收尾（僵死线程、未关 pipe），已完成产物不应被 10 分钟静默或 180 分钟超时改判为 `partial`、阻止基线推进。
- **进度回调不吞异常**：`flushProgress()` 故意不捕获 `onProgress(p)` 抛出的错误；`native-run` 的 `onProgress` 在契约阶段名对不上时会当场抛，若此处吞掉会让编程错误变成「某帧悄悄丢失、任务照样报成功」。异常从 `data` 事件冒泡，由调用方收成 `engine-crashed`。
- **统一输出形状**：`finish()` 为所有分支补齐 `contractVersion`（`ENGINE_CONTRACT_VERSION`）、`requestId`、`action`、`protocolViolations`、`exitCode`、`exitSignal`、`terminated`、`stderrTail`、`durationMs`、`startedAt`、`finishedAt`。`terminated` 为真时不记 `nonzero-exit`——主动终止的退出码是终止方式的产物，不是引擎语义。

---

## 3. 引擎清单与环境诊断（`lib/engine/manifest.js`）

### 3.1 为什么需要显式上游锁

FSoft 是**外部**引擎，版本与依赖都不由本仓库控制。没有清单时，同一份 wiki 在不同机器/不同 pip 状态下会产出不同结果，而错误会表现为「模型不听话」而不是「环境漂了」。

- `MANIFEST_VERSION = 1`，`ENGINE_LOCK_REL = '.codewiki/engine-lock.json'`。
- `UPSTREAM_COMMIT = 'bfa95b6b201a12164e8713d4a802639a1c9a6dbe'`：显式声明的上游 FSoft 源码锁。升级上游必须「改这个常量 + 跑契约测试」，而不是「pip install 到最新版然后祈祷」。
- 必须区分两个概念：`upstreamCommit` 是本仓库声明的上游源码锁（审计与漂移判据的唯一来源）；引擎自报的 `engine.commit` 取自 `_git_commit(repo_path)`，即**被编译仓库的 HEAD**，只作运行现场证据，不参与判定。
- `normalizeUpstreamCommit(value)` 仅接受 40 位小写十六进制，否则返回 `''`（未知），避免把半截或大写串写进锁造成「锁了但锁错了」。

### 3.2 指纹与比对

`probeEnvironment({ probe, engineRoot, upstreamCommit })` 调用注入的 `probe()`（返回 `{version, pythonVersion, pipCheck:{ok, output}}`），产出事实与指纹：

- `fingerprintOf(facts)` 用 `sha256` 取前 16 位，输入为 `manifest:${MANIFEST_VERSION}`、`version:${version}`、`python:${pythonVersion}`、`upstream:${normalizeUpstreamCommit(upstreamCommit)}`。
- `pipCheckOk` **不参与指纹**：依赖闭合是「能不能跑」的闸门，不是「产物会是什么」的输入；把它算进指纹会让每次修依赖都像换了引擎。但 `pipCheckOk !== true` 会直接把状态判为 `unhealthy`。

`compareLock({ current, lock })` 逐字段比对 `version`、`pythonVersion`、`upstreamCommit`、`fingerprint`，返回可机读的 `{status, diffs, current, locked}`：

| `status` | 判据 | 含义 |
| --- | --- | --- |
| `absent` | 无 lock 且 `pipCheckOk === true` | 首次运行，需要写一份 |
| `match` | 各字段一致且 `pipCheckOk === true` | 环境与上次一致 |
| `drift` | `diffs` 非空且 `pipCheckOk === true` | 引擎版本、Python 版本或上游源码 commit 变化，产物可能不同；上层决定是否接受并重写锁 |
| `unhealthy` | `pipCheckOk !== true`（无论有无 lock、有无 diffs） | 依赖不闭合：能跑但不可信，建议先跑 `tools/fsoft-engine/setup-env.sh` 修环境 |

`readLock({ repoRoot })` 对不存在或 JSON 损坏的 lock 返回 `null`（首次运行本来没有 lock，不是错误），读取时剥离 BOM。

### 3.3 `doctor` 与 `writeLock` / `buildLockBody`

```mermaid
flowchart LR
  A["native-run.js::runNativeJob<br/>1) 环境与锁"] --> B["doctor({probe, repoRoot, engineRoot, upstreamCommit})"]
  B --> C["probeEnvironment → probe()<br/>probe 内部跑一次 runEngine(action='doctor')"]
  C --> D["readLock(.codewiki/engine-lock.json)"]
  D --> E["compareLock → status/diffs"]
  E --> F{"status"}
  F -->|probe-failed| G["ok:false，advice 指向解释器与源码根"]
  F -->|unhealthy| H["engine-deps 硬失败，不自动绕过"]
  F -->|drift 且非仅 upstreamCommit| I["engine-deps 硬失败，提示删 lock 重跑"]
  F -->|absent / match / 仅 upstreamCommit 漂移| J["放行；仅 upstreamCommit 漂移时本轮重写锁"]
  J --> K["buildLockBody(doc.current)"]
  K --> L["作为 extraFiles 交给 applyNativeOutput<br/>与文章同 pre-image、同回滚、同提交"]
```

- `doctor()` 的 `probe` 抛错被收成 `{ok:false, status:'probe-failed', current:null, diffs:[], advice}`，**不抛异常**。`ok` 仅在 `match` 或 `absent` 时为真。
- `buildLockBody(current)` 单独拆出正文构造（不写盘）：落锁时机必须与产物同批。`native-run` 在 3.6 段把正文作为 `applyNativeOutput` 的 `extraFiles` 一项，与文章共享 pre-image，失败一起回滚；若在 `apply` 之后直接 `writeLock`，该文件会落在提交之外，下一轮被当成「有未提交改动」再提交一次，无变化的一轮也会凭空产生 commit。
- `writeLock({ repoRoot, current })` 仍提供原子写（临时文件 `${file}.${process.pid}.tmp` → `renameSync`），返回相对路径 `ENGINE_LOCK_REL`。但首轮编译不能提前写盘：写 `.codewiki/engine-lock.json` 会让 `.codewiki/` 早于 `cw init` 存在，被落地器判成「存在但缺 `_meta.yaml`」的人工破坏半截库并拒绝自动初始化。
- lock 正文包含 `manifestVersion`、`fingerprint`、`version`、`pythonVersion`、`upstreamCommit`、`engineRoot`、`pipCheckOk`、`recordedAt`。

环境搭建脚本 `tools/fsoft-engine/setup-env.sh` 的用法：`bash tools/fsoft-engine/setup-env.sh <目标目录> <FSoft 源码根> [python]`。它按 `--no-deps` 安装冻结清单 `locked-requirements.txt` 与约束 `constraints.txt`、editable 安装引擎本体、执行 `pip check`、预下载 `tree-sitter-language-pack` grammar、import 冒烟；只在插件仓库之外建环境，不碰 DSH 进程的 Python。背景见 构建、打包与配置。

---

## 4. 工作区快照（`lib/engine/workspace-snapshot.js`）

### 4.1 问题与解法

FSoft 只从 `<old_commit>..<new_commit>` 取 diff，未提交改动不进其 `update_record`。插件侧 `collectChangeSet` 能采到 `committed/staged/unstaged/untracked` 四路，但采到之后只是记账（state.json 的 `unconsumed`）；引擎读的是工作区文件（内容是对的），`metadata.json` 的 `commit_id` 却只能写 HEAD，导致：

1. 工作区脏时产物与 HEAD 的对应关系是假的：文章写工作区内容，记账指向 HEAD，下一轮以 HEAD 作 `old_commit` 会漏掉这些改动；
2. 质量门只能报「工作区有 N 个未提交源码改动」，无法回答产物到底对应哪个状态。

`createWorkspaceSnapshot` 解掉第 1 条：用**独立 index 文件**（`GIT_INDEX_FILE`）走 `read-tree → add -A -- . → write-tree → commit-tree`，parent 指向 HEAD，**不写任何 ref**。因此用户分支、HEAD、工作区、真实 index 一个字节都不动；得到的 sha 是真实可达 commit（对象在 `.git/objects` 里，可被 `rev-parse` 校验），引擎写进 `metadata.generation_info.commit_id` 后下一轮可作 `old_commit`；但它不挂任何 ref，所以**不能作为已提交基线推进**（gc 后自然消失），质量门仍可能对工作区脏判 `partial`。

### 4.2 执行流程

```mermaid
flowchart TD
  A["createWorkspaceSnapshot({repoRoot, changeSet})"] --> B{"repoRoot 存在？"}
  B -->|否| F0["ok:false, error"]
  B -->|是| C{"changeSet 已给？<br/>staged+unstaged+untracked 总数"}
  C -->|为 0| F1["ok:false, error='工作区没有未提交改动，无需快照'"]
  C -->|未给或 >0| D["git rev-parse HEAD → parent"]
  D -->|失败| F2["ok:false, error='读 HEAD 失败'"]
  D -->|成功| E["fs.mkdtempSync(os.tmpdir(), 'cw-snapshot-')<br/>GIT_INDEX_FILE = tmpDir/index"]
  E --> G["git read-tree parent"]
  G --> H["git add -A -- ."]
  H --> I["git write-tree → tree"]
  I --> J["git -c user.name=dsh-codewiki<br/>-c user.email=dsh-codewiki@localhost<br/>commit-tree tree -p parent -m '...'"]
  J --> K{"sha 是 40 位小写十六进制？"}
  K -->|否| F3["ok:false, error"]
  K -->|是| L["git diff --name-only -M parent..sha 统计 files"]
  L --> M["ok:true, sha, parent, files, skipped:[], error:''<br/>finally 删除临时 index 目录"]
```

辅助导出：

- `snapshotExists({ repoRoot, sha })`：校验 `sha` 为 40 位十六进制并通过 `git cat-file -t <sha>` 确认类型为 `commit`，给测试与排障用，不参与裁决。
- `shortSha(sha)`：`toPosix(String(sha ?? '')).slice(0, 12)`，用于日志与 note 的前缀显示。

`gitWith` 通过 `execFileSync('git', args, { cwd, encoding:'utf8', stdio:['ignore','pipe','pipe'], maxBuffer: 64MB, env:{...process.env, ...env} })` 执行，所有失败一律收敛为 `{ok:false, sha:'', parent:'', files:0, skipped:[], error}`。

### 4.3 在整条流水线中的位置

```mermaid
sequenceDiagram
  participant CS as change-set.js
  participant NR as native-run.js（1.9 段）
  participant WS as workspace-snapshot.js
  participant RE as client.js::runEngine
  participant GATE as quality-gate.js::assessBaseline
  participant APPLY as apply-plan.js

  CS-->>NR: collectChangeSet(root, baseCommit)
  NR->>NR: dirty = staged + unstaged + untracked
  alt changeSet.ok 且 dirty > 0 且 snapshot !== false
    NR->>WS: createWorkspaceSnapshot({repoRoot, changeSet})
    WS-->>NR: {ok, sha, parent, files}
    alt snapshot.ok
      NR->>NR: consumedCommit = snapshot.sha<br/>inc.workspaceSnapshot = {...}
      NR->>RE: payload.commitId = snapshot.sha
      NR->>GATE: consumedInputCommit = snapshot.sha
      GATE-->>NR: consumedInput = {commit, paths}（非缺陷）
    else 快照未成立或异常
      NR->>NR: note 退回用 HEAD 记账<br/>consumedCommit = changeSet.headCommit
      NR->>RE: payload.commitId = headCommit
    end
  else 工作区干净
    NR->>RE: payload.commitId = changeSet.headCommit
  end
  RE-->>NR: EngineResult
  NR->>APPLY: applyNativeOutput(extraFiles 含 buildLockBody)
```

关键契约：

- 造不出快照**不算编译失败**：退回用 HEAD 记账并记 note。快照是「对齐精度」的改进，不是编译成立的前提；不把 git 版本过旧或对象只读升级成编译失败。
- `consumedCommit` 单独命名而非原地改写 `baseCommit`：`baseCommit` 是**增量起点**（cw 基线），`consumedCommit` 是**本轮产物对应的内容状态**，两者不能混用。
- `quality-gate.js::assessBaseline` 在 `consumedInputCommit` 等于产物 `commit_id` 且工作区有未提交源码改动时，将其记为 `consumedInput = {commit, paths}`（本轮吞下的未提交改动）而非 `uncommitted-input` / `commit-mismatch` 缺陷；`native-run` 据此在 note 中列出吞下的路径。
- `native-run` 把快照 sha 通过 `payload.commitId` 传给引擎（`entry.py` → `metadata.generation_info.commit_id`），下一轮增量据此对齐；同时 `state.json` 的 `unconsumed` 携带连续性。

---

## 5. 端到端生命周期与取消语义

```mermaid
flowchart TD
  S0["index.js::submit 创建 job<br/>AbortController"] --> S1["startNativeRun → runNativeJob"]
  S1 --> S2["1) doctor：probeEnvironment + compareLock"]
  S2 -->|probe-failed / unhealthy / 版本漂移| X["failed(engine-missing / engine-deps)"]
  S2 --> S3["1.5) 增量决议 + 1.9) 工作区快照"]
  S3 --> S4["2) 启动 llm-bridge，runEngine(action=generate/update)"]
  S4 --> S5{"Promise.race 首个事件"}
  S5 -->|result| S6["质量门 + 校对 + applyNativeOutput"]
  S5 -->|timeout / silence| P["writtenCount>0 → partial；否则 failed"]
  S5 -->|abort| C["cancelled；markCancelled + killTree"]
  S5 -->|spawn-error| X
  S5 -->|result-grace| S6
  S6 --> F["weakest(engine, gate, apply) 合成终态"]
  F --> T["tickNative 收割：job.usage / blockers / articles / baselineAdvanced<br/>saveRecord 到仓库外记账目录"]
```

取消语义由宿主与本模块共同保证：

- `index.js::cancel(jobId)` 设置 `job.cancelRequested = true` 并调用 `nativeAborters.get(job.id).abort()`，将 `AbortSignal` 传进 `runEngine`。
- `client.js` 在 `abort` 分支调用 `reader.markCancelled()` 后 `killTree('abort')`，取消后到达的 `result` 记 `late-result` 并丢弃，`outcome='cancelled'`、`writtenCount` 只取已确认进度，附 `engine-cancelled` 违规。
- `index.js::tickNative` 区分三种情况：若 `nativeResults` 已有结果或 `nativeExecutionFinished === true`，按真实结果收尾（不把已落盘/已提交的产物改写成 cancelled）；若 `nativeRuns` 仍在跑，仅 abort 进程树并把终态交给执行器；`applyDeps` **故意不传 `ac.signal`**，落地事务（写盘 → `cw index` → 基线 → 提交）不可中断，靠自身 120s 超时兜底。
- `native-run` 第 5 段：若 `signal.aborted` 但 `applyRes.applied !== true` 才报 `cancelled`；已落地则按真实结果收尾，只把「取消来晚了」记进 notes。

---

## 6. 排障与可观测性

| 现象 | 诊断入口 | 处置 |
| --- | --- | --- |
| `engine-missing` | `runEngine` 的 `spawn-error` 或 `spawnPlan` 抛错；`doctor.status='probe-failed'` | 检查 `nativeEnginePython` / `DSH_CODEWIKI_PYTHON` / `nativeEngineEntry` 与 FSoft 源码根 |
| `engine-deps` | `doctor.status='unhealthy'`（`pipCheckOk !== true`）或 `drift` 且非仅 `upstreamCommit` | 运行 `bash tools/fsoft-engine/setup-env.sh <目标目录> <FSoft 源码根> [python]`；接受版本变更则删 `.codewiki/engine-lock.json` 后重跑 |
| 引擎卡死但任务长时间挂起 | `protocolViolations` 中的 `engine-timeout`、`stderrTail`、静默秒数 | 默认 `DEFAULT_SILENCE_MS` 为 10 分钟；可用 `DSH_CODEWIKI_ENGINE_SILENCE_MS` / `silenceMs` 调整；`writtenCount > 0` 时按 `partial` 保住已写文章 |
| 产物已写完却报超时 | 检查是否走到 `result-grace` 日志与 `resultGraceMs` | 默认 2000ms；语义以 `result` 为准，进程收场卡住不应改判 |
| `engine-protocol` / `engine-crashed` | `protocolViolations`（`not-json`、`unknown-request`、`bad-result`、`line-too-long` 等）与 `stderrTail` | Python 侧 `_ProtocolOnly` 把非协议输出改道 stderr；若仍出现非 JSON 行，多为上游库直接写 stdout |
| 工作区脏导致 `partial` / 下一轮漏改动 | `notes` 中的「工作区未提交改动已合成临时 commit …」与 `inc.workspaceSnapshot` / `consumedInput` | 快照未成立时退回 HEAD 记账；检查 `git rev-parse HEAD`、`.git/objects` 可写性与 `collectChangeSet` 的 `ok` |
| 引擎锁未入库 | `notes` 中「引擎锁已随产物入库 / 未写入」 | 锁经 `buildLockBody` 进 `extraFiles`；首轮未落地时不提前写盘，下次成功编译时落锁 |

### 相关文档

- Documentation_Engine_Execution,_Native_Runtime,_and_Validation：整体执行架构与原生运行时概览
- Engine JavaScript 运行时、规划与质量流水线：本页所属的父模块
- [LLM 与原生运行时桥](llm-bridge-integration.md) / [原生运行时进程与输出支持](native-runtime-process-and-output-support.md)：`runNativeJob` 编排、`terminateProcessTree` 与日志
- [质量门、校对与结果契约](quality-gate-proofreading-and-result-contract.md)：`engineResult` / `engineProgress` / `engineError` / `gateNativeOutput`
- [计划应用与 Wiki 文档维护](plan-application-and-wiki-documentation-maintenance.md)：`applyNativeOutput` 与引擎锁的同事务落盘
- Python 引擎运行时：`entry.py` 协议帧、`_ProtocolOnly` 与心跳
- [共享基础、产物状态与工作区服务](shared-foundation-artifact-state-and-workspace-services.md) 及 变更集、编译 Wiki 与 Git 路径：`collectChangeSet`、`toPosix`
- 扩展入口与生命周期：`createJobService`、`cancel`、`apply`
- 构建、打包与配置：`package.json` 与 `cordis.patch.yml`