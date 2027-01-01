---
title: 引擎执行协议客户端与进程生命周期
type: module
source_files:
  - lib/engine/client.js
  - lib/engine/process-tree.js
tags: []
generated_by: fsoft-native
fsoft_page: Wiki_generation_and_quality_engine/Engine_orchestration_and_execution/Engine_execution_client_and_process_lifecycle/Engine_execution_client_and_process_lifecycle_protocol_client.md
---
# 引擎执行协议客户端与进程生命周期

本模块是 Node 宿主与 FSoft Python 原生引擎之间**唯一的跨语言边界**，由 `lib/engine/client.js` 和 `lib/engine/process-tree.js` 构成。核心职责是：启动一个受管 Python 子进程、写入一行请求 JSON、按 JSON-lines 读回进度与结果，并把超时、取消、崩溃、静默卡死、协议破坏等异常统一翻译成可机读的 `EngineResult` / `EngineProgress` / `EngineError`。

它是 [Engine_execution_client_and_process_lifecycle](engine-execution-client-and-process-lifecycle.md) 的协议与进程层；同级的原生编排层见 [Engine_execution_client_and_process_lifecycle_native_orchestration](engine-execution-client-and-process-lifecycle-native-orchestration.md)，结果契约的字段定义与校验见 [Engine_result_contract_validation](engine-result-contract-validation.md)，Python 入口侧实现见 [Fsoft_Engine_Python_runtime](fsoft-engine-python-runtime.md)。

## 职责边界

`lib/engine/client.js` 的边界**故意很窄**，源码注释明确列出了「做什么」与「不做什么」，防止它长成第二个编译器：

| 类别 | 内容 |
| --- | --- |
| 负责 | 起受管子进程；写一行请求 JSON、读回 JSON-lines；把引擎消息翻译成 `contract.js` 的 `EngineResult` / `EngineProgress` / `EngineError`；在超时、取消、崩溃、协议破坏时给出**可机读**失败而非模糊异常 |
| 不负责 | 聚类、图 diff、文章写作（引擎的职责）；读凭证、连模型（模型通道由 [Engine_LLM_and_OpenAI_bridges](engine-llm-and-openai-bridges.md) 的 `llm-bridge.js` 单独提供）；写 `.codewiki` 产物与映射（见 [Engine_plan_application_and_output_selection](engine-plan-application-and-output-selection.md) 与 `mapping.js`） |

`lib/engine/process-tree.js` **只做「终止」一件事**：不做进程启动、不做协议、不碰 stdout。它存在的原因是 FSoft 的 Python 进程还会派生子进程（flake8、find、某些后端 fork 出的 claude/codex），只杀直接子进程会让孙进程变成孤儿继续消耗资源——在 DSH 中表现为「任务已取消，但机器上还挂着一个 python 在烧 token」。

## 架构与组件关系

```mermaid
flowchart TB
  subgraph Host["Node 宿主侧"]
    INDEX["index.js 命令与任务入口<br/>nativeEnginePlan / cancel"]
    NATIVE["native-run.js<br/>runNativeJob 编排与裁决"]
    BRIDGE["llm-bridge.js<br/>本地 OpenAI 兼容桥"]
    CONTRACT["contract.js<br/>ENGINE_CONTRACT_VERSION = 3<br/>engineResult / engineProgress / engineError"]
    CLIENT["client.js<br/>runEngine / createProtocolReader<br/>ENGINE_PROTOCOL_VERSION = 1"]
    PTREE["process-tree.js<br/>isAlive / terminateProcessTree"]
  end

  subgraph Child["受管 Python 子进程"]
    ENTRY["entry.py<br/>JSON-lines 薄入口<br/>_ProtocolOnly 守卫 stdout"]
    FSOFT["FSoft CodeWiki 引擎<br/>图 / 聚类 / 文章 / 增量"]
    HB["心跳线程<br/>_HEARTBEAT_SEC = 10s"]
  end

  INDEX -->|"engine 描述<br/>command / args / env"| NATIVE
  NATIVE -->|"requestId + action + payload<br/>signal / timeoutMs / onProgress"| CLIENT
  NATIVE -->|"占位 key 与 loopback URL"| BRIDGE
  CLIENT -->|"spawn, detached<br/>stdin 一行 JSON"| ENTRY
  CLIENT -->|"stdout JSON-lines"| ENTRY
  CLIENT -->|"stderr 日志尾"| ENTRY
  CLIENT -->|"killTree"| PTREE
  PTREE -->|"taskkill /T /F 或 SIGTERM→SIGKILL"| Child
  CLIENT -->|"归一"| CONTRACT
  ENTRY -->|"type = hello / progress / error / result"| CLIENT
  ENTRY --> FSOFT
  ENTRY --> HB
  FSOFT -->|"/v1/chat/completions"| BRIDGE
```

关键版本区分：**协议版本与结果契约版本相互独立**。`ENGINE_PROTOCOL_VERSION = 1`（`client.js`）管「stdout 的一行长什么样」，`ENGINE_CONTRACT_VERSION = 3`（`contract.js`）管「结果字段怎么解释」，二者不混用。Python 入口 `entry.py` 中 `PROTOCOL_VERSION = 1`、`CONTRACT_VERSION = 3` 与之对应，其中 `CONTRACT_VERSION` 被抽成单一常量以避免多处字面量漂移。

## 协议不变量

`client.js` 头部固定了 6 条协议不变量（对应 `test-engine-client.mjs` 的断言），它们决定了 `createProtocolReader` 与 `runEngine` 的所有判定分支：

1. **stdout 只承载 JSON-lines**。任何非 JSON 行记 `not-json` 违规，但**不丢弃**已收结果；引擎日志误写 stdout 是最常见的破坏形式。
2. **每条消息必须带匹配的 `requestId`**。不匹配记 `unknown-request`，绝不参与本次结果；缺失也算不匹配，不能靠「只有一条消息」蒙对。
3. **没有 `result` 消息 = 协议破坏**，即使退出码为 0 也判失败。
4. **退出码只表达进程层结果，语义以 `result` 为准**。退出码 0 + 语义 `failed` 是失败；语义 `done` + 退出码非 0 保留 `done` 并记 `nonzero-exit` 违规（提示查看 stderr）。
5. **取消后到达的 `result` 记 `late-result` 并丢弃**——取消是终态，不能被迟到的成功洗白。
6. **重复 `result` 先到的赢**，后到的记 `duplicate-result`（属于引擎 bug）。

### 消息形状

请求行由 `runEngine` 写入 stdin，单行 JSON 加 `\n`，随后立即关闭 stdin（引擎读到 EOF 开始工作），payload 采用**平铺**形状：

```json
{"requestId": "native-xxx", "action": "generate", "repoPath": "...", "docsDir": "...", "commitId": "..."}
```

`entry.py::handle_request` 同时兼容顶层平铺与显式 `payload` 对象（顶层优先），以兼容仍在用嵌套形状的外部调用方。

| `type` | 方向 | 处理函数 | 说明 |
| --- | --- | --- | --- |
| `hello` | Python → Node | `createProtocolReader` 直接检查 `protocolVersion` | 版本不匹配记 `protocol-version` 违规；不带 `requestId` 校验 |
| `progress` | Python → Node | `engineProgress(msg)` | `stage` 必须属于 `ENGINE_STAGES`（`env/graph/cluster/articles/proofread/validate/index/baseline/commit`），非法抛错记 `bad-shape`；解析成功即加入 `progress` 并实时回调 `onProgress` |
| `error` | Python → Node | `engineError(msg.error ?? msg)` | **语义失败而非协议破坏**，后续仍可能到达 `result`；未登记 `code` 归一为 `engine-unknown` 并保留 `rawCode` |
| `result` | Python → Node | `engineResult(msg.result ?? {})` | 终态语义来源；`outcome` ∈ `done/partial/failed/cancelled`，`engineResult` 对 `done+blockers`、`partial` 无 `blockers`、`failed` 无 `error` 等组合直接抛错并记 `bad-result` |

进度帧的一个关键边界是 `flushProgress` **不吞异常**：`onProgress` 的消费者异常会直接从 `stdout` 的 `data` 事件冒出，被上层的 `try/catch` 收成 `engine-crashed`，而不是让某一帧悄悄丢失、任务照样报成功。`native-run.js` 正是依赖这一点来暴露「契约阶段名对不上」这类编程错误。

### 协议违规清单

| `kind` | 触发条件 | 来源 |
| --- | --- | --- |
| `not-json` | 非 JSON 行，或 `end()` 时缓冲中残留未终结半行（截断 JSON 不能当结果） | `createProtocolReader` |
| `bad-shape` | JSON 不是对象、是数组、`progress` 构造失败、未登记 `type` | `createProtocolReader` |
| `protocol-version` | `hello.protocolVersion !== ENGINE_PROTOCOL_VERSION` | `createProtocolReader` |
| `unknown-request` | `msg.requestId` 与本次 `requestId` 不一致或缺失 | `createProtocolReader` |
| `bad-result` | `engineResult(msg.result)` 构造抛错 | `createProtocolReader` |
| `late-result` | `markCancelled()` 之后才收到 `result` | `createProtocolReader` |
| `duplicate-result` | 已收到 `result` 后又收到第二条 | `createProtocolReader` |
| `line-too-long` | 单行或残留缓冲超过 `maxLineBytes`（默认 `4 * 1024 * 1024`），跳过或丢弃 | `createProtocolReader.push` |
| `engine-timeout` | `timeout` 或 `silence` 分支触发 | `runEngine` |
| `engine-cancelled` | `abort` 分支触发 | `runEngine` |
| `nonzero-exit` | 语义结果已到且进程未被主动终止，但退出码非 0 | `runEngine` |

违规详情统一截断到 500 字符（`violate()`），最终汇总在返回结果的 `protocolViolations` 数组里。注意 `terminated === true` 时不记 `nonzero-exit`：主动终止（结果宽限、静默、超时、取消）导致的退出码是终止方式的产物，不该污染已经明确的语义结果。

## 增量式协议读取器 `createProtocolReader`

`createProtocolReader({ requestId, maxLineBytes })` 是**纯逻辑、不碰进程**的状态机，可以被逐字节喂入以模拟管道任意切分，因此易于逐条断言协议不变量：

```mermaid
stateDiagram-v2
  [*] --> Reading: push(chunk) 按 0x0a 切行
  Reading --> Reading: 合法 hello / progress / error
  Reading --> HasResult: 收到首个匹配的 result
  Reading --> Violation: not-json / bad-shape / unknown-request / line-too-long
  HasResult --> HasResult: 重复 result 记 duplicate-result
  Reading --> Cancelled: markCancelled()
  Cancelled --> Cancelled: 迟到 result 记 late-result
  Reading --> Ended: end()
  HasResult --> Ended: end()
  Cancelled --> Ended: end()
  Ended --> [*]
```

实现要点：

- **按字节缓冲**：`push(chunk)` 接受 `Buffer` 或 `string`，用 `Buffer.concat` 拼接到 `buf`，再按 `0x0a` 切行，多字节 UTF-8 跨 chunk 不会被切坏；每次返回本轮新解析出的 `progress` 快照供实时回调。
- **防失控内存**：单行长度超过 `maxLineBytes` 记 `line-too-long` 并跳过；无换行的残留缓冲超限则直接丢弃并清空 `buf`，避免「永远等不到行尾」把内存涨爆。
- **只读消费**：`progress` getter 返回累计进度快照（调用方按索引增量推送），`hasResult` getter 标识是否已收到 `result`（驱动结果宽限计时器）。
- **幂等收尾**：`end()` 把残留半行记为 `not-json`，返回 `{ result, progress, errors, violations, cancelled, endedWithResult, ended }`。

## `runEngine` 的并发竞速与收尾逻辑

`runEngine(options)` 把六类异步事件放进同一个 `Promise.race`，谁先到就决定本轮口径：

```mermaid
flowchart TD
  START["runEngine 参数校验<br/>requestId 必填, action ∈ doctor/generate/update/cancel"]
  SPAWN["spawnPlan 规范化<br/>spawn(command, args, detached: POSIX)"]
  WRITE["stdin 写一行请求 JSON 并 end<br/>stdout → reader.push + flushProgress<br/>stderr → stderrBuf 与 onLog"]
  RACE{"Promise.race 首个事件"}
  START --> SPAWN --> WRITE --> RACE

  RACE -->|"spawn-error"| E_MISSING["fail engine-missing<br/>ENOENT 解释器/入口不存在"]
  RACE -->|"abort"| E_ABORT["markCancelled + killTree abort<br/>outcome = cancelled<br/>只取已确认进度"]
  RACE -->|"timeout"| E_TIMEOUT["killTree timeout + 等退出最多 5s<br/>writtenCount > 0 ? partial : failed<br/>code = engine-timeout"]
  RACE -->|"silence"| E_SILENCE["killTree silence + 等退出最多 5s<br/>writtenCount > 0 ? partial : failed<br/>detail = 心跳也停了, 判定卡死"]
  RACE -->|"result-grace"| E_GRACE["onLog result-grace<br/>killTree result-grace"]
  RACE -->|"exit"| E_EXIT["等待 stdout end 最多 2s"]

  E_GRACE --> DRAIN
  E_EXIT --> DRAIN
  DRAIN["reader.end() 收尾"]
  DRAIN --> HAS{"endedWithResult?"}
  HAS -->|"否"| E_PROTO["exitCode != 0 ? engine-crashed : engine-protocol<br/>message 附 stderr 尾部 1200 字符"]
  HAS -->|"是"| FINISH["按 seen.result 收尾<br/>附加非零退出违规检查"]
  E_MISSING --> DONE["finish 统一补齐元数据<br/>contractVersion / requestId / action / protocolViolations<br/>exitCode / exitSignal / terminated / stderrTail / durationMs / startedAt / finishedAt"]
  E_ABORT --> DONE
  E_TIMEOUT --> DONE
  E_SILENCE --> DONE
  E_PROTO --> DONE
  FINISH --> DONE
```

### 六类竞速触发源

| 触发源 | 判据 | 处理口径 |
| --- | --- | --- |
| `exited` | `child.on('exit')` 记录 `exitCode`、`exitSignal` | 等 stdout 剩余行读完，再按 `result` 是否存在裁决 |
| `timeout` | `timeoutMs` 到期（默认 `600000`，编排层通常传 180 分钟） | `killTree('timeout')`，等待退出最多 5s；`writtenCount > 0` → `partial`（附 `engine-timeout` blocker 与违规），否则 `failed('engine-timeout')` |
| `silence` | 距最近一次协议帧超过 `silenceMs`，且 `child.exitCode === null` | `killTree('silence')`，等待退出最多 5s；口径与 `timeout` 一致，只是详情文案改为「未收到任何协议帧（心跳也停了），判定引擎卡死」 |
| `abort` | `options.signal` 已中止或触发 `abort` 事件 | `reader.markCancelled()` → `killTree('abort')` → 取 `reader.end()` 中已确认的 `stage`/`writtenCount`，返回 `cancelled` + `cancelled` blocker |
| `spawnError` | `child.on('error')`（如 ENOENT） | `fail('engine-missing', ...)`，属于启动/环境失败而非引擎崩溃 |
| `resultGrace` | 收到 `result` 后 `resultGraceMs`（默认 `2000`）内进程仍未退出 | 记 `result-grace` 日志并 `killTree('result-grace')`，然后**按已到的 `result` 收尾**，不把确定成功的编译改判成卡死/超时 |

### 为什么需要静默检测与结果宽限

这两条判据来自真机事故，解决的都是「超时只兜跑太久、兜不住已经卡死」以及「结果已到却卡在收尾」的问题：

- **静默检测**：默认 `180` 分钟的超时会让僵死的引擎占满调度闸门（并行上限默认 1），阻塞其它仓库。判据是「多久没收到任何协议帧」：正常引擎由 `entry.py` 的心跳线程持续补帧（当前 `_HEARTBEAT_SEC = 10.0`，历史上为 60s），所以静默即卡死或半死。默认 `DEFAULT_SILENCE_MS = Math.max(30_000, Number(process.env.DSH_CODEWIKI_ENGINE_SILENCE_MS) || 10 * 60 * 1000)`，相对心跳留有充足余量以区分「慢」与「死」；轮询间隔为 `max(1000, min(30000, floor(silenceMs / 4)))`，测试可用 `options.silenceMs` 或环境变量 `DSH_CODEWIKI_ENGINE_SILENCE_MS` 覆盖。触发后按 `writtenCount` 决定 `partial` 还是 `failed`，保住已写文章与推进基线的可能。
- **结果宽限**：语义以 `result` 为准，但退出检测过去只等 `exit`；引擎发出 `result(done)` 后若卡在僵死线程、未关的 pipe 或未退出的事件循环，编译会被静默/超时改判成卡死，明明产物已写完却按 `partial` 交付、基线不推进、下一轮重跑。`resultGraceMs` 默认 2000ms，超时即杀并按既有 `result` 收尾（此时 `terminated = true`，不记 `nonzero-exit`）。

### 输入、环境变量与 stderr 处理

- `spawnPlan(engine, cwd, env)` 接受 `{ command, args, env, cwd }`，环境变量按 `{ ...process.env, ...engine.env, ...env }` 合并，`command` 为空或 `engine` 非对象时返回 `engine-missing` 失败。
- `spawn` 使用 `stdio: ['pipe', 'pipe', 'pipe']`、`windowsHide: true`，POSIX 上 `detached: true` 令子进程自成进程组，便于整组终止。
- `stderr` 以 UTF-8 累积到 `stderrBuf`，超过 `DEFAULT_STDERR_TAIL * 4`（16000 字符）时保留后半 `DEFAULT_STDERR_TAIL * 2`；每块通过 `onLog({ kind: 'stderr', text })` 透出（回调异常被忽略）。失败时把 `tail(stderrBuf, 1200)` 拼进 `message`，因为崩溃现场只有引擎自己吐得出来；返回结果也携带 `stderrTail`（默认尾部 4000 字符）。
- `onLog` 还会发出 `terminate`、`result-grace`、`stdin` 等诊断事件；所有终止日志带 `pid` 与 `reason`，由 `terminateProcessTree` 的回调补充具体命令/信号细节。

### 返回结果的统一形状

所有分支都经由 `finish()` 补齐元数据，`fail()` 则是 `finish(engineResult({ outcome: 'failed', error: engineError({ code, message }) }))` 的快捷方式：

```js
{
  ...result,                    // contract.js::engineResult 的归一结果
  contractVersion: 3,           // ENGINE_CONTRACT_VERSION
  requestId, action,
  protocolViolations: [...],    // reader 违规 + 本轮额外违规
  exitCode, exitSignal, terminated,
  stderrTail,
  durationMs, startedAt, finishedAt
}
```

`finish()` 由 `finished` 标志保证只执行一次，并先 `flushProgress()` 再 `reader.end()`，确保收尾前所有进度帧都已投递给调用方。

## 受管进程树终止 `process-tree.js`

```mermaid
flowchart TD
  A["terminateProcessTree(pid, graceMs = 3000)"] --> B{"pid 是正整数?"}
  B -->|"否"| C["noop<br/>ok = true, rootAlive = false"]
  B -->|"是"| D{"isAlive(pid)?"}
  D -->|"否"| E["already-exited<br/>ok = true, rootAlive = false"]
  D -->|"是"| F{"Windows?"}
  F -->|"是"| G["taskkill /T /F /PID pid<br/>waitForDeath(pid, 1000)"]
  G --> H["ok = !rootAlive, method = taskkill"]
  F -->|"否"| I["process.kill(-pid, SIGTERM)<br/>失败退化 kill(pid, SIGTERM)"]
  I --> J{"waitForDeath(pid, graceMs)?"}
  J -->|"是"| K["ok = true, method = sigterm"]
  J -->|"否"| L["process.kill(-pid, SIGKILL)<br/>失败退化 kill(pid, SIGKILL)<br/>waitForDeath(pid, 1000)"]
  L --> M["ok = !rootAlive, method = sigkill"]
```

- `isAlive(pid)` 用 `process.kill(pid, 0)` 只做存在性探测：不抛错 → 活着（含僵尸，仍视为占用）；`ESRCH` → 已退出；`EPERM` → 存在但无权限，仍算活着；`pid` 非正整数 → `false`。
- `waitForDeath(pid, timeoutMs)` 以 25ms 步长轮询 `isAlive`，直到超时；返回后再次检查 `isAlive`。
- Windows 使用 `taskkill /T /F`（`/T` 递归整棵树，`/F` 强制，因为无控制台/GUI 进程常常不响应温和终止）；POSIX 用负 pid 打整个进程组，先 `SIGTERM` 留 `graceMs` 收尾机会，超时再 `SIGKILL`。若子进程并非 `detached` 启动、没有独立进程组，则退化为只打 pid 自身。
- 返回 `{ ok, rootAlive, method }`。**`ok = false` 表示根进程在超时后仍存活**，调用方应据此报错（`runEngine` 的 `killTree` 会记 `terminate` 错误与「根进程仍存活」），而不是假装取消成功。

## 数据流与上下游链路

```mermaid
sequenceDiagram
  participant JS as index.js / JobService
  participant NR as native-run.js
  participant BR as llm-bridge.js
  participant CL as client.js::runEngine
  participant RD as createProtocolReader
  participant PT as process-tree.js
  participant PY as entry.py + FSoft

  JS->>NR: runNativeJob(repoRoot, scope, signal, timeoutMs)
  NR->>CL: runEngine(requestId, action, payload, engine, signal, onProgress)
  CL->>PY: spawn(python, [entry.py], detached on POSIX)
  CL->>PY: stdin 写 {requestId, action, ...payload} + \n 然后 end
  PY-->>CL: stdout {"type":"hello","protocolVersion":1}
  CL->>RD: push(chunk)
  loop 引擎编译循环
    PY-->>CL: stdout progress / error 帧
    CL->>RD: push(chunk)
    RD-->>CL: 新增 progress 快照
    CL->>NR: onProgress(p)
    NR->>BR: bridge.setStage(p.stage)
    PY->>BR: /v1/chat/completions（占位 key）
    BR-->>PY: 宿主 llm.stream 转 OpenAI 响应
  end
  PY-->>CL: stdout {"type":"result","requestId":...,"result":...}
  CL->>RD: push(chunk) → hasResult = true
  CL->>CL: armResultGrace(2000ms)
  CL->>RD: end() → result / progress / errors / violations
  CL-->>NR: EngineResult + protocolViolations + stderrTail + 元数据
  NR->>NR: gate → apply → 终态裁决
  alt 取消 / 超时 / 静默 / 结果宽限
    CL->>PT: terminateProcessTree(pid, graceMs)
    PT-->>CL: {ok, rootAlive, method}
  end
```

上游调用链的关键衔接点：

- `index.js::nativeEnginePlan` 构造 `{ command: channel.python, args: [channel.entry], env }`，其中 `PYTHONIOENCODING=utf-8`、`PYTHONUTF8=1`、`CODEWIKI_NO_KEYRING=1`，以及模型桥的 `CODEWIKI_BASE_URL`、`CODEWIKI_API_KEY`（占位 key）、`CODEWIKI_MAIN_MODEL`、`CODEWIKI_CLUSTER_MODEL`。真实凭证从不进子进程环境或日志。
- `index.js::cancel(jobId)` 设置 `job.cancelRequested = true` 并调用 `nativeAborters.get(job.id).abort()`，该 `AbortSignal` 传入 `runNativeJob` → `runEngine`，触发本模块的 `abort` 分支与 `terminateProcessTree`，从而带上整棵子树一并终止。
- `native-run.js` 把 `DEFAULT_ENGINE_TIMEOUT_MS = 180 * 60 * 1000` 作为默认超时，doctor 探针单独用 `Math.min(timeoutMs, 120000)`；`onProgress` 原样透出契约阶段并同步 `bridge.setStage(p.stage)`；`finally` 中在引擎退出后才关闭模型桥，避免还在读流的引擎拿到 502。
- `entry.py::_ProtocolOnly` 在导入任何 `codewiki` 模块之前接管 `sys.stdout`，把普通 `write`/`flush` 改道 stderr，只让 `emit()` 经保存的真 stdout 写出协议行；`emit()` 用 `_EMIT_LOCK` 保证心跳线程与主线程并发写整行不交错。这与本模块的 `not-json` 检测构成双保险。

## 构建、配置与运行环境依赖

| 文件 | 与本模块的关系 |
| --- | --- |
| `package.json` | `engines.node >= 24.9.0`、`engines.dsh >= 0.2.0-rc.0 <0.5.0-0`；`files` 包含 `lib` 与 `tools/fsoft-engine/setup-env.sh`，确保协议客户端与 Python 入口随包分发 |
| `cordis.patch.yml` | 配置 `nativeEngine` 默认开启、`nativeEnginePython`（留空依次用 `DSH_CODEWIKI_PYTHON` → `python`，不做解释器启发式）、`nativeEngineEntry`（默认 `lib/engine/python/entry.py`）、`nativeEngineTimeoutMs`（默认 180 分钟）；环境不闭合时以 `engine-deps` 明确失败 |
| `tools/fsoft-engine/setup-env.sh` | 在独立 venv 中用 `--no-deps -c constraints.txt -r locked-requirements.txt` 按冻结快照落盘，editable 安装 FSoft 本体，`pip check` 验证闭合，预下载 tree-sitter grammar 并做 import 冒烟——这是 `doctor`/`engine-missing`/`engine-deps` 判定的物理前提，详见 [Build,_patch,_manifest_and_environment_configuration](build-patch-manifest-and-environment-configuration.md) |
| `DSH_CODEWIKI_ENGINE_SILENCE_MS` | 覆盖静默阈值（下限 30s，默认 10 分钟），供测试或真机调参 |
| `options.resultGraceMs` / `options.graceMs` / `options.silenceMs` / `options.maxLineBytes` | `runEngine` 的注入式参数，便于测试逐字节喂管道、模拟进程僵死与超长行 |

## 与其他模块的关系

- [Engine_execution_client_and_process_lifecycle](engine-execution-client-and-process-lifecycle.md)：本模块的父页面，串联协议客户端与原生编排。
- [Engine_execution_client_and_process_lifecycle_native_orchestration](engine-execution-client-and-process-lifecycle-native-orchestration.md)：`native-run.js` 的裁决链（env → 增量决议 → 引擎 → gate → apply），是 `runEngine` 的主要调用者。
- [Engine_result_contract_validation](engine-result-contract-validation.md)：`contract.js` 的 `engineResult` / `engineProgress` / `engineError` / `validateEngineResult` 与枚举定义，本模块直接复用其构造与校验。
- [Engine_LLM_and_OpenAI_bridges](engine-llm-and-openai-bridges.md)：`llm-bridge.js` 提供模型通道与阶段档位，与进程内的 `entry.py` 通过 loopback HTTP 交互；本模块不接触凭证。
- [Fsoft_Engine_Python_runtime](fsoft-engine-python-runtime.md)：`entry.py` 的协议输出、心跳、`_ProtocolOnly` 守卫与 UTF-8 补丁，是本模块 stdout 契约的对端实现。
- [Engine_manifest,_native_state,_and_workspace_snapshots](engine-manifest-native-state-and-workspace-snapshots.md)：`manifest.js` 的 doctor 与锁校验依赖 `runEngine` 的 `doctor` 动作探测环境。
- [Extension_command_and_job_entrypoints](extension-command-and-job-entrypoints.md)：`index.js` 的 `cancel` / `stop` / `worker` 等命令与任务入口，提供取消信号与串行调度闸门。
