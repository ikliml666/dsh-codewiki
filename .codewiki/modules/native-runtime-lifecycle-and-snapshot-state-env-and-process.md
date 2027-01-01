---
title: 原生运行时环境与受管进程树
type: module
source_files:
  - lib/engine/manifest.js
  - lib/engine/process-tree.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Production_and_FSoft_Engine_Runtime/FSoft_Engine_JS_Runtime/Native_Runtime_Lifecycle_and_Snapshot_State/Native_Runtime_Lifecycle_and_Snapshot_State_env_and_process.md
---
# 原生运行时环境与受管进程树

本页覆盖 `lib/engine/manifest.js` 与 `lib/engine/process-tree.js` 两个底层支撑模块：前者回答「现在跑的是哪个引擎、哪个环境、和上次比有没有漂移」，后者负责「需要中止时，把 Python 引擎及其派生出的整棵子进程树干净地收掉」。两者共同构成原生引擎生命周期的**入口闸门**与**退出兜底**，是 [Native_Runtime_Lifecycle_and_Snapshot_State](native-runtime-lifecycle-and-snapshot-state.md) 中编排层的地基。

编排与裁决逻辑见 [Native_Runtime_Lifecycle_and_Snapshot_State_orchestration](native-runtime-lifecycle-and-snapshot-state-orchestration.md)，受管状态与工作区快照见 [Native_Runtime_Lifecycle_and_Snapshot_State_state_and_snapshot](native-runtime-lifecycle-and-snapshot-state-state-and-snapshot.md)，进程启动与协议交互见 [Engine_Entrypoint,_Result_Contract,_and_Output](engine-entrypoint-result-contract-and-output.md)。

## 1. 模块定位与设计边界

FSoft 是一个**外部** Python 引擎，其版本与依赖都不由本插件仓库控制。若不做环境指纹，同一份代码在不同机器或不同 pip 状态下会产出不同结果，而错误往往表现为「模型不听话」而非「环境漂了」——这是最难排查的一类故障。因此环境层被刻意设计得极窄：

| 模块 | 负责 | 明确不做 |
| --- | --- | --- |
| `lib/engine/manifest.js` | 只读探测事实、计算指纹、与 `.codewiki/engine-lock.json` 比对、构造/写入锁 | 不安装依赖、不修复环境、不联网；`doctor` 是只读诊断 |
| `lib/engine/process-tree.js` | 判断 pid 存活、按平台终止整棵受管子进程树 | 不启动进程、不实现协议、不触碰 stdout/stderr |

两项职责都保持纯逻辑与依赖注入（`probe` 函数、`pid` 参数），便于单测：环境采集与进程管理分别留在 `client.js` 与 `native-run.js`。

### 1.1 在整体系统中的位置

```mermaid
flowchart TB
  subgraph CFG["配置与安装"]
    PATCH["cordis.patch.yml<br/>nativeEngine / nativeEnginePython / nativeEngineEntry"]
    SETUP["tools/fsoft-engine/setup-env.sh<br/>冻结快照安装与 pip check"]
    PKG["package.json<br/>node >=24.9.0 与打包清单"]
  end

  subgraph ORCH["编排层 native-run.js"]
    ENV["1) env 阶段<br/>doctor + engine-lock"]
    DEC["增量决议与水合"]
    RUN["2) runEngine(generate/update)"]
    GATE["质量门与校对"]
    APPLY["落地器 apply"]
  end

  subgraph THIS["本页范围"]
    MAN["manifest.js<br/>doctor / probeEnvironment / compareLock / buildLockBody / writeLock"]
    PT["process-tree.js<br/>isAlive / terminateProcessTree"]
  end

  subgraph CLIENT["进程与协议层 client.js"]
    SPAWN["spawnPlan + spawn(detached)"]
    RACE["Promise.race<br/>exit / timeout / silence / abort / resultGrace"]
    READER["createProtocolReader"]
  end

  subgraph PY["FSoft Python 运行时"]
    ENTRY["lib/engine/python/entry.py"]
    CHILD["派生子进程 flake8 / find / 后端 fork"]
  end

  PATCH --> ENV
  SETUP --> MAN
  PKG --> SETUP
  ENV --> MAN
  MAN -->|"环境事实与漂移判据"| ENV
  ENV --> DEC --> RUN
  RUN --> SPAWN --> ENTRY
  ENTRY --> CHILD
  RUN --> RACE
  RACE --> READER
  RACE -->|"timeout / silence / abort / resultGrace"| PT
  PT -->|"整树终止"| ENTRY
  PT -->|"整树终止"| CHILD
  RUN --> GATE --> APPLY
  APPLY -->|"buildLockBody 写入集<br/>与产物同事务"| MAN
```

## 2. 环境清单与漂移诊断（`lib/engine/manifest.js`）

### 2.1 关键常量与上游源码锁

- `MANIFEST_VERSION = 1`：指纹算法版本，写进指纹输入，算法演进时可直接让旧锁失效。
- `ENGINE_LOCK_REL = '.codewiki/engine-lock.json'`：锁文件相对仓库根的路径。
- `UPSTREAM_COMMIT = 'bfa95b6b201a12164e8713d4a802639a1c9a6dbe'`：本仓库**显式声明**的上游 FSoft 源码锁。升级上游必须「改这个常量 + 跑契约测试」，而不是 `pip install` 到最新版。

这里有一个必须分清的概念差异：

- `upstreamCommit`：本仓库声明的上游源码锁，是审计与漂移判据的唯一来源。
- `engine.commit`：引擎自报的运行现场，取自引擎侧的 `_git_commit(repo_path)`，实际是**被编译仓库的 HEAD**，不是 FSoft 源码自己的 commit；它只作证据，绝不参与判定。

若把 `engine.commit` 当上游锁，会出现「换了上游源码永远不进指纹、本仓库提交一次反倒像换了引擎」的倒置。

`normalizeUpstreamCommit(value)` 将输入规整为 40 位小写十六进制，不合法则返回空串 `''`（表示「未知」），避免把半截或大写串写进锁造成「锁了但锁错了」。

### 2.2 事实采集：`probeEnvironment`

```javascript
probeEnvironment({ probe, engineRoot, upstreamCommit = UPSTREAM_COMMIT })
```

`probe` 是调用方注入的异步函数，返回 `{ version, pythonVersion, pipCheck: { ok, output } }`；模块自身绝不 `spawn`。产出的事实对象如下：

| 字段 | 来源 | 是否进指纹 |
| --- | --- | --- |
| `version` | `probe()` → `raw.version` | 是 |
| `pythonVersion` | `probe()` → `raw.pythonVersion` | 是 |
| `upstreamCommit` | 参数（默认 `UPSTREAM_COMMIT`）经规范化 | 是 |
| `pipCheckOk` | `raw.pipCheck.ok === true` | 否（健康闸门，非产物输入） |
| `pipCheckOutput` | `raw.pipCheck.output` | 否 |
| `engineRoot` | 参数经 `../git-paths.js` 的 `toPosix` 规整，仅作审计记录 | 否 |
| `fingerprint` | `fingerprintOf(facts)` | — |

`fingerprintOf(facts)` 以 SHA-256 串联 `manifest:<version>\n`、`version:<...>\n`、`python:<...>\n`、`upstream:<normalized>\n`，取前 16 位十六进制。为什么上游 commit 必须入指纹：引擎版本 `codewiki 2.0.0` 写死在 pyproject 中，从 git 安装上游源码时版本号不会跟着变；若只看 `version`，上游换 commit 会被静默判为「环境没变」，产物差异随之被误诊为模型问题。`pip check` 的闭合状态决定「能不能跑」，算进指纹会让每次修依赖都像换了引擎，因此只作为闸门。

### 2.3 锁的读取、比对与状态机

`readLock({ repoRoot })` 读取 `.codewiki/engine-lock.json`，去 BOM 后 `JSON.parse`；文件不存在或内容损坏一律返回 `null`（首次运行本就没有锁，不是错误）。

`compareLock({ current, lock })` 返回可机读的 `{ status, diffs, current, locked }`，不抛错（除 `current` 缺失外）。`diffs` 逐项比对 `version`、`pythonVersion`、`upstreamCommit`，若各字段一致而 `fingerprint` 不同则补一条 `fingerprint` 差异（说明指纹算法变更）。

```mermaid
flowchart TD
  A["compareLock(current, lock)"] --> B{"lock 存在?"}
  B -->|"否"| C{"pipCheckOk === true?"}
  C -->|"否"| U["status: unhealthy<br/>依赖不闭合，能跑但不可信"]
  C -->|"是"| AB["status: absent<br/>首次运行，需写锁"]
  B -->|"是"| D["逐项比对 version / pythonVersion / upstreamCommit / fingerprint"]
  D --> E{"pipCheckOk === true?"}
  E -->|"否"| U2["status: unhealthy<br/>同时保留 diffs"]
  E -->|"是"| F{"diffs 非空?"}
  F -->|"是"| DR["status: drift<br/>产物可能不同"]
  F -->|"否"| M["status: match<br/>环境与上次一致"]
```

五种状态的语义与上层处置：

| `status` | 含义 | `doctor.ok` | 上层裁决（`native-run.js`） |
| --- | --- | --- | --- |
| `absent` | 无锁，且依赖闭合 | `true` | 放行；锁在本轮落地时与产物同事务写入 |
| `match` | 指纹完全一致且依赖闭合 | `true` | 放行 |
| `drift` | 版本 / Python / 上游 commit 有差异 | `false` | 默认 `engine-deps` 硬失败、不跑引擎；**仅 `upstreamCommit` 单项漂移**视为插件自身升级，放行并本轮重写锁 |
| `unhealthy` | 依赖不闭合（`pip check` 失败），即便指纹一致 | `false` | `engine-deps` 硬失败，不自动绕过，提示先跑 `tools/fsoft-engine/setup-env.sh` |
| `probe-failed` | `probe()` 抛错（解释器缺失 / 入口崩溃） | `false` | `engine-missing` 硬失败，不降级到旧实现 |

特别地，「没有 lock」不等于「环境健康」：早期实现在比对字段之前直接返回 `absent`，会把 `pip check` 失败整条吞掉，导致首次运行照跑不误；当前实现先判 `pipCheckOk` 再返回 `absent`。

### 2.4 锁的构造与落盘：`buildLockBody` / `writeLock`

`buildLockBody(current)` 构造锁正文（不写盘），要求 `current.fingerprint` 非空，序列化字段包括 `manifestVersion`、`fingerprint`、`version`、`pythonVersion`、`upstreamCommit`、`engineRoot`、`pipCheckOk`、`recordedAt`。

把正文构造独立出来，是因为**落锁时机必须与产物同批**：`native-run.js` 将 `buildLockBody(doc.current)` 作为 `stateFiles`（apply 写集的 `extraFiles`）中的一项，与文章与受管状态共享同一份 pre-image——索引或基线失败时一起回滚，提交时一起进同一个 commit。若在 apply 之后调用 `writeLock` 直接写盘，文件会落在提交之外，下一轮被视为未跟踪脏文件，无变化的一轮也会凭空产生一个 commit；更糟的是在 `doctor` 阶段就写盘会让 `.codewiki/` 早于 `cw init` 存在，被落地器判为半截库（`wiki-missing`）而整批回滚。

`writeLock({ repoRoot, current })` 仍保留为独立的原子写工具：创建 `.codewiki/` 目录，先写 `${file}.${process.pid}.tmp` 再 `renameSync`，返回 `ENGINE_LOCK_REL`。

### 2.5 统一入口：`doctor`

```javascript
doctor({ probe, repoRoot, engineRoot, upstreamCommit = UPSTREAM_COMMIT })
  → { ok, status, current, diffs, advice }
```

`doctor` 串联 `probeEnvironment` → `readLock` → `compareLock`，**不抛异常**：`probe` 的错误被翻译成 `status: 'probe-failed'` 与 `advice`；当 `upstreamCommit` 非法时会追加「上游 commit 未声明或格式不合法（需 40 位十六进制）：本轮不构成有效锁定」提示。各状态对应的 `advice`：

- `absent`：首次运行：确认后写入 engine-lock.json
- `match`：环境与上次一致
- `drift`：引擎版本 / Python 版本 / 上游源码 commit 变化，产物可能不同；确认后重写 lock
- `unhealthy`：依赖不闭合（pip check 失败）：先用 `tools/fsoft-engine/setup-env.sh` 修复环境
- `probe-failed`：引擎不可用：检查 Python 路径与 FSoft 源码根

在 `native-run.js` 的 env 阶段，`probe` 的真实实现是运行一次 `action: 'doctor'` 的 `runEngine` 调用（超时取 `min(timeoutMs, 120000)`），把返回的 `res.engine` 翻成 `{ version, pythonVersion, pipCheck }`。若该次调用 `outcome === 'failed'`，额外记录 `probeError` 供上层区分「引擎没装」与「装了但坏了」，且此错误只存于本次调用的事故字段，不污染 `manifest` 的对外事实形状。

## 3. 受管子进程树终止（`lib/engine/process-tree.js`）

### 3.1 为什么不能只 kill 直接子进程

FSoft 的 Python 进程自身还会派生子进程（flake8、find，某些后端甚至 fork 出 claude/codex）。只杀直接子进程的 pid 会让孙进程变成孤儿继续运行，在 DSH 中表现为「任务已取消，但机器上还挂着一个 python 在烧 token」。因此平台相关的整树终止被单独抽成一层，只做「终止」一件事。

### 3.2 存活探测：`isAlive(pid)`

`process.kill(pid, 0)` 不发送信号，只做存在性探测：

- 不抛错 → 活着（或僵尸进程，仍需视为占用）
- 抛 `ESRCH` → 已退出
- 抛 `EPERM` → 存在但无权限，仍算活着

非正整数或非整数 pid 直接返回 `false`。

### 3.3 终止流程：`terminateProcessTree(pid, options)`

参数：`graceMs`（默认 3000，POSIX 上 SIGTERM 后的宽限）、`onLog`（诊断日志回调）。返回 `{ ok, rootAlive, method }`，其中 `ok = false` 表示根进程超时后仍活着，调用方应据此报错，不能假装取消成功。

```mermaid
flowchart TD
  S["terminateProcessTree(pid)"] --> V{"pid 合法?"}
  V -->|"否"| N1["ok:true, method:'noop'"]
  V -->|"是"| A{"isAlive(pid)?"}
  A -->|"否"| N2["ok:true, method:'already-exited'"]
  A -->|"是"| OS{"process.platform === 'win32'?"}
  OS -->|"是"| W["spawn taskkill /T /F /PID pid<br/>waitForDeath(pid, 1000)"]
  W --> WR["ok: !rootAlive, method:'taskkill'"]
  OS -->|"否"| T["process.kill(-pid, 'SIGTERM')<br/>失败则退化 process.kill(pid, 'SIGTERM')"]
  T --> D{"waitForDeath(pid, graceMs)?"}
  D -->|"是"| TR["ok:true, method:'sigterm'"]
  D -->|"否"| K["process.kill(-pid, 'SIGKILL')<br/>失败则退化 process.kill(pid, 'SIGKILL')"]
  K --> W2["waitForDeath(pid, 1000)"]
  W2 --> KR["ok: !rootAlive, method:'sigkill'"]
```

平台差异要点：

- **Windows**：没有进程组信号，使用 `taskkill /T /F /PID <pid>`（`/T` 递归整棵树，`/F` 强制；不加 `/F` 时 GUI 或无控制台子进程常不响应）。`run()` 以 `windowsHide: true, stdio: 'ignore'` 派生该命令，并等待 `error`/`exit`；`taskkill` 返回后再给 1000ms 回收窗口判定。
- **POSIX**：`client.js` 以 `detached: process.platform !== 'win32'` 启动引擎，使其自成独立进程组；`process.kill(-pid, 'SIGTERM')` 一次打整组，若子进程并非 detached 启动（无独立进程组）则退化为只打 `pid`。宽限期内未退出则升级 `SIGKILL`，再等 1000ms 复核。
- `waitForDeath(pid, timeoutMs)` 以 25ms 为步长轮询 `isAlive`，到期做最后一次判定。

### 3.4 与 `client.js` 的调用契约

`runEngine` 的 `killTree(reason)` 是此模块的唯一生产调用者，通过 `Promise.race([exited, timeout, silence, abort, spawnError, resultGrace])` 触发，且受 `terminated` 标志保护只会执行一次：

| 触发源 | 条件 | 终止后的结果口径 |
| --- | --- | --- |
| `timeout` | 超过 `timeoutMs`（默认 600000，编排层传 180 分钟） | 已写 `writtenCount > 0` → `partial`，否则 `failed('engine-timeout')` |
| `silence` | 超过 `silenceMs` 未收到任何协议帧（默认 10 分钟，`DSH_CODEWIKI_ENGINE_SILENCE_MS` 可覆盖；须显著大于 Python 侧 `_HEARTBEAT_SEC = 60s`） | 与 timeout 一致，但文案明确为「引擎卡死」 |
| `abort` | `AbortSignal` 触发；先 `reader.markCancelled()` 再 `killTree` | `cancelled` 终态，迟到 `result` 记 `late-result` 并丢弃 |
| `result-grace` | 已收到 `result` 但进程在 `resultGraceMs`（默认 2000ms）内未自行退出 | 按已收到的 `result` 收尾，不把确定成功改判成超时 |

`graceMs` 由 `options.graceMs ?? 3000` 透传；终止结果 `r.ok === false` 时仅记 `onLog({ kind: 'terminate', error: '根进程仍存活' })`，不被吞成静默成功。被主动终止过的进程，其非零退出码不记 `nonzero-exit` 违规，避免污染已明确的语义结果。

## 4. 端到端流程与数据流

### 4.1 环境闸门与写锁时序

```mermaid
sequenceDiagram
  participant NR as native-run.js
  participant CL as client.js
  participant MAN as manifest.js
  participant DISK as .codewiki/engine-lock.json
  participant AP as apply-plan.js

  NR->>CL: runEngine(action='doctor', timeout<=120000)
  CL-->>NR: EngineResult.engine = {version, python, deps}
  NR->>MAN: doctor({probe, repoRoot, engineRoot, upstreamCommit})
  MAN->>MAN: probeEnvironment -> fingerprintOf
  MAN->>DISK: readLock()
  MAN->>MAN: compareLock -> {status, diffs, advice}
  MAN-->>NR: {ok, status, current, diffs, advice}
  alt probe-failed / probeError
    NR-->>NR: failed('engine-missing')，不跑引擎
  else drift 且非仅 upstreamCommit / unhealthy
    NR-->>NR: failed('engine-deps')，不跑引擎
  else absent / match / 仅 upstreamCommit 漂移
    NR->>NR: 继续增量决议与引擎编译
    NR->>MAN: buildLockBody(doc.current)
    MAN-->>NR: 锁正文
    NR->>AP: 锁正文并入 stateFiles 写集
    AP->>DISK: 与文章同 pre-image、同事务提交
  end
```

### 4.2 取消与异常终止时序

```mermaid
sequenceDiagram
  participant U as 上层/用户
  participant CL as client.js
  participant PT as process-tree.js
  participant PY as Python 引擎进程组

  U->>CL: AbortSignal 或 timeout / silence / result-grace
  alt abort
    CL->>CL: reader.markCancelled()
  end
  CL->>PT: terminateProcessTree(child.pid, {graceMs, onLog})
  PT->>PT: isAlive(pid) 判定
  alt Windows
    PT->>PY: taskkill /T /F /PID pid
    PT->>PT: waitForDeath(pid, 1000)
  else POSIX
    PT->>PY: SIGTERM -pid 整组
    PT->>PT: waitForDeath(pid, graceMs)
    opt 宽限期内未退
      PT->>PY: SIGKILL -pid 整组
      PT->>PT: waitForDeath(pid, 1000)
    end
  end
  PT-->>CL: {ok, rootAlive, method}
  CL-->>U: cancelled / partial / failed（含 terminate 日志与 stderrTail）
```

## 5. 配置、安装与运行依赖

本模块的行为与构建、打包和环境准备直接相关，相关文件位于 `package.json`、`cordis.patch.yml` 与 `tools/fsoft-engine/setup-env.sh`。

- `cordis.patch.yml` 中 `codewiki` 配置项：`nativeEngine`（默认 `true`，交给上游 FSoft Python 引擎）、`nativeEnginePython`（venv 解释器绝对路径，留空依次回落到环境变量 `DSH_CODEWIKI_PYTHON` → `'python'`；不做「找一个能用的解释器」的启发式，以免把环境不闭合伪装成引擎坏了）、`nativeEngineEntry`（默认 `lib/engine/python/entry.py`）、`nativeEngineTimeoutMs`（默认 180 分钟）。环境不闭合时以 `engine-deps` 明确失败。详见 [Build,_Packaging,_and_Configuration](build-packaging-and-configuration.md)。
- `tools/fsoft-engine/setup-env.sh`：在独立目录（插件仓库之外）按 `locked-requirements.txt` 与 `constraints.txt` 用 `--no-deps` 全量落盘已解析的冻结环境快照，避免正常依赖解析必然触发的 `ResolutionImpossible`；随后 editable 安装 FSoft 本体、`pip check` 验证依赖闭合、预下载 `tree_sitter_language_pack` grammar（dart/go/javascript/lean/typescript/vue/zig），最后 import 冒烟。这正是 `doctor` 在 `unhealthy` 分支给出的修复路径，也是 `pipCheckOk` 的事实来源。
- `package.json`：声明 `node >=24.9.0`、`dsh >=0.2.0-rc.0 <0.5.0-0`，且 `files` 包含 `tools/fsoft-engine/setup-env.sh`、`constraints.txt`、`locked-requirements.txt`，使打包后的插件仍具备重建闭合环境的能力。
- 上游 Python 入口与心跳机制见 [FSoft_Engine_Python_Runtime](fsoft-engine-python-runtime.md)；`doctor`/`generate`/`update` 动作的 JSON-lines 协议与 `EngineResult` 契约见 [Engine_Entrypoint,_Result_Contract,_and_Output](engine-entrypoint-result-contract-and-output.md)。

## 6. 与其他模块的关系

| 关联模块 | 依赖方向 | 交互内容 |
| --- | --- | --- |
| [Native_Runtime_Lifecycle_and_Snapshot_State_orchestration](native-runtime-lifecycle-and-snapshot-state-orchestration.md) | 编排层 → 本模块 | 注入 `doctor`/`probe`/`engineFor`；env 阶段据状态裁决 `engine-missing`/`engine-deps`；用 `buildLockBody` 组写集 |
| [Native_Runtime_Lifecycle_and_Snapshot_State_state_and_snapshot](native-runtime-lifecycle-and-snapshot-state-state-and-snapshot.md) | 并列 | 受管状态与工作区快照与引擎锁共享同一份写集 pre-image 与事务 |
| [Engine_Entrypoint,_Result_Contract,_and_Output](engine-entrypoint-result-contract-and-output.md) | 双向 | `client.js` 提供 `probe` 与 `detached` spawn；调用 `terminateProcessTree` 收尾 |
| [Native_Output_Application_and_Quality_Gate](native-output-application-and-quality-gate.md) | 编排层 → 落地器 | `buildLockBody` 的结果与文章同批 apply，避免锁文件游离于提交之外 |
| [Build,_Packaging,_and_Configuration](build-packaging-and-configuration.md) | 安装层 → 本模块 | 提供闭合 venv 与 `pip check` 事实来源 |

## 7. 关键不变量与排障提示

1. **锁不一致不跑引擎**：`drift`（非仅 `upstreamCommit`）与 `unhealthy` 在 env 阶段即失败，防止「先跑再发现环境漂了」产生一堆无意义的失败文章。
2. **指纹包含上游源码 commit**：只报 `version` 会掩盖源码切换；`engine.commit` 是被编译仓库 HEAD，不可作为上游锁。
3. **`pip check` 是闸门而非指纹输入**：无锁时也要先判 `pipCheckOk`，否则首次运行的依赖破损会被吞掉。
4. **锁与产物同事务**：绝不在 `doctor` 阶段或 apply 之后直接 `writeLock` 落盘。
5. **整树终止且如实上报**：`taskkill /T /F` 与 `process.kill(-pid)` 保证不留孤儿烧 token；`ok: false` 意味着根进程仍存活，属必须上报的终止失败。
6. **常见失败对应**：`engine-missing` → 检查 `nativeEnginePython`/`DSH_CODEWIKI_PYTHON` 与入口脚本；`engine-deps` + `unhealthy` → 运行 `tools/fsoft-engine/setup-env.sh`；`engine-deps` + `drift` → 确认是环境升级还是插件升级（仅 `upstreamCommit` 漂移自动放行），确需接受环境变化时删除 `.codewiki/engine-lock.json` 后重跑；取消后仍有 Python 残留 → 检查 `terminate` 日志中的 `method` 与 `rootAlive`。
