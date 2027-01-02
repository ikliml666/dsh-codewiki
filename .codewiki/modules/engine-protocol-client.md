---
title: engine_protocol_client：Node ↔ Python 引擎协议客户端
type: module
source_files:
  - lib/engine/client.js
tags: []
generated_by: fsoft-native
fsoft_page: CodeWiki_Generation_Engine_Pipeline/engine/engine_protocol_client.md
---
# engine_protocol_client：Node ↔ Python 引擎协议客户端

`lib/engine/client.js` 是 CodeWiki 生成引擎流水线中的**阶段 2 薄适配层**，也是整个迁移中唯一的跨语言边界。它负责启动一个受管的 Python 引擎子进程（`lib/engine/python/entry.py`），向 stdin 写入一行 JSON 请求，从 stdout 读回 JSON-lines 协议帧，并把引擎消息归一成 [engine_2.md](engine-2.md) 中 `lib/engine/contract.js` 定义的 `EngineResult` / `EngineProgress` / `EngineError`。

它的职责边界被刻意收窄：不实现聚类、图 diff 或文章写作（那是引擎的事），不读凭证、不连模型（模型通道由 `llm-bridge.js` 单独提供），也不写 `.codewiki`（产物落盘与映射在 `output.js` / `mapping.js`）。所有超时、取消、崩溃、协议破坏都转换为**可机读的失败结果**，而不是抛一个模糊异常。

本页是 [CodeWiki_Generation_Engine_Pipeline/engine.md](engine.md) 中 `engine` 子模块的一部分；上游编排见 [engine_3.md](engine-3.md)，契约词表见 [engine_2.md](engine-2.md)，进程树工具与 Python 入口见 [engine_4.md](engine-4.md)，产物落地见 [engine_apply_plan](engine-apply-plan.md)。

---

## 一、架构与在系统中的位置

```mermaid
flowchart TB
  subgraph Host["Node 宿主（dsh-codewiki 插件）"]
    UI["Extension_UI / Command Controller<br/>面板、进度与取消信号"]
    NR["native-run.js<br/>阶段 4 编译裁决链编排"]
    CLIENT["lib/engine/client.js（本模块）<br/>createProtocolReader / runEngine"]
    PGT["process-tree.js<br/>terminateProcessTree"]
    CONTRACT["contract.js<br/>engineResult / engineProgress / engineError<br/>ENGINE_CONTRACT_VERSION"]
    BRIDGE["llm-bridge.js<br/>本机 loopback 模型桥"]
  end

  subgraph Python["FSoft 原生 Python 引擎进程"]
    ENTRY["entry.py<br/>emit_hello / main / handle_request<br/>bridge_progress / emit_progress / emit_result"]
    FSOFT["FSoft CLIDocumentationGenerator<br/>依赖图、聚类、文章写作"]
  end

  subgraph Downstream["下游消费"]
    GATE["quality-gate.js<br/>质量门裁决"]
    APPLY["apply-plan.js<br/>原子落地 / 基线 / 提交"]
  end

  UI -->|"AbortSignal / 配置"| NR
  NR -->|"runEngine(engine, requestId, action, payload)"| CLIENT
  CLIENT -->|"stdin 单行 JSON 请求"| ENTRY
  ENTRY <-->|"FSoft 调用"| FSOFT
  ENTRY -->|"stdout JSON-lines<br/>hello / progress / error / result"| CLIENT
  FSOFT -->|"POST /v1/chat/completions"| BRIDGE
  CLIENT -->|"构造并校验帧"| CONTRACT
  CLIENT -->|"killTree：timeout / silence / abort / result-grace"| PGT
  NR -->|"EngineResult"| GATE
  GATE --> APPLY
```

### 模块依赖关系

```mermaid
flowchart LR
  C["client.js<br/>本模块"]
  K["contract.js<br/>engine_2.md"]
  PT["process-tree.js<br/>engine_4.md"]
  EP["entry.py<br/>engine_4.md"]
  NR["native-run.js<br/>engine_3.md"]
  CP["cordis.patch.yml<br/>nativeEnginePython / nativeEngineEntry<br/>nativeEngineTimeoutMs"]

  C -->|"engineResult / engineProgress<br/>engineError / ENGINE_CONTRACT_VERSION"| K
  C -->|"terminateProcessTree"| PT
  C <-->|"stdin 请求行 / stdout JSON-lines"| EP
  NR -->|"依赖注入 runEngineImpl"| C
  CP -.->|"engine.command / args / env / timeoutMs"| NR
```

- `contract.js` 提供结果、进度与错误的唯一词汇表，详见 [engine_2.md](engine-2.md) 的「跨进程契约」章节；`ENGINE_CONTRACT_VERSION = 3` 管「结果字段」。
- `process-tree.js` 提供 `terminateProcessTree(pid, { graceMs, onLog })`，Windows 用 `taskkill /T /F`，POSIX 先对负 pid（进程组）发 `SIGTERM`、宽限后发 `SIGKILL`，见 [engine_4.md](engine-4.md)。
- `entry.py` 是协议的对端实现：启动时先 `emit_hello()`，再读一行 stdin JSON，`main()` 的任何路径都必须以 `emit_result()` 收尾；进度帧经 `bridge_progress()` 替换 `adapter.progress_tracker` 的阶段方法、并挂载心跳线程后由 `emit_progress()` 写出；`_ProtocolOnly` 把所有非协议 print 改道 stderr，保证 stdout 只承载 JSON-lines，见 [engine_4.md](engine-4.md)。
- `native-run.js` 通过依赖注入调用 `runEngineImpl`（默认即本模块的 `runEngine`），并把 `EngineResult` 接入「环境 → 增量决议 → 引擎 → 质量门 → 落地器」的裁决链，见 [engine_3.md](engine-3.md)。

---

## 二、导出与核心 API

| 导出 | 类型 | 职责 |
| --- | --- | --- |
| `ENGINE_PROTOCOL_VERSION = 1` | 常量 | 协议帧版本，独立于结果契约版本；前者管「行怎么长」，后者管「结果字段」 |
| `createProtocolReader(options)` | 纯逻辑工厂 | 增量式 JSON-lines 读取器，不碰进程，可按字节喂入以模拟管道任意切分 |
| `runEngine(options)` | async 函数 | 启动受管子进程、发送一次请求、竞速各类终止条件并返回归一化的 `EngineResult` |

文件内还有若干未导出的辅助函数：`spawnPlan`（把 `{command, args, env, cwd}` 规范成 spawn 参数）、`tail`（stderr 尾部截断）、`flushProgress`（把新增进度帧推给 `onProgress`）、`finish` / `fail`（统一补全协议违规、退出码、耗时与时间戳）、`killTree`（调用 `terminateProcessTree`）。

### 关键常量

| 常量 | 默认值 | 说明 |
| --- | --- | --- |
| `ENGINE_PROTOCOL_VERSION` | `1` | 与 `entry.py` 的 `PROTOCOL_VERSION = 1` 对齐；`hello` 帧不匹配时记 `protocol-version` 违规 |
| `DEFAULT_MAX_LINE_BYTES` | `4 * 1024 * 1024` | 单行上限，防引擎失控吐超长行吃内存，可由 `options.maxLineBytes` 覆盖 |
| `DEFAULT_STDERR_TAIL` | `4000` | 返回给调用方的 stderr 尾部长度；缓冲最多保留 `4 * DEFAULT_STDERR_TAIL`，超限时剪裁 |
| `DEFAULT_RESULT_GRACE_MS` | `2000` | 收到 `result` 后等进程自行退出的宽限，可由 `options.resultGraceMs` 覆盖 |
| `DEFAULT_SILENCE_MS` | `Math.max(30_000, Number(process.env.DSH_CODEWIKI_ENGINE_SILENCE_MS) \|\| 10 * 60 * 1000)` | 静默判死阈值；默认 10 分钟，测试可用 `DSH_CODEWIKI_ENGINE_SILENCE_MS` 覆盖，也可由 `options.silenceMs` 指定 |

---

## 三、协议与六条不变量

### 3.1 请求与响应帧

请求行由 `runEngine` 写入 stdin，一行 JSON 加换行，随后立即 `child.stdin.end()`（引擎读到 EOF 即开始干活）。payload 采用**平铺**形状与 `entry.py::handle_request` 对齐：

```json
{"requestId": "<rid>", "action": "generate", "repoPath": "...", "docsDir": "...", "commitId": "...", "updateOptions": {}}
```

`action` 仅允许 `doctor`、`generate`、`update`、`cancel` 四种；`entry.py` 的 `ACTIONS` 与之同源。进度与结果帧由 `entry.py` 的 `emit()` 在 `_EMIT_LOCK` 下整行写出，stdout 上可能出现以下消息类型：

| `type` | 是否校验 `requestId` | 处理 | 对端来源 |
| --- | --- | --- | --- |
| `hello` | 否（核对 `protocolVersion`） | 版本不等于 `ENGINE_PROTOCOL_VERSION` 时记 `protocol-version` 违规 | `emit_hello()` |
| `progress` | 是 | 经 `engineProgress(msg)` 构造契约快照，存入 `progress` 并作为实时回调增量返回 | `entry.py::bridge_progress()` 的 `emit()`（调用 `emit_progress()`）/ 心跳线程 / `stage_map.py` |
| `error` | 是 | 经 `engineError(msg.error ?? msg)` 存入 `errors`；属于**语义失败**，不是协议破坏，后续可能还有 `result` | 引擎主动报错 |
| `result` | 是 | 经 `engineResult(msg.result ?? {})` 构造终态；取消后或重复到达均记为违规并丢弃 | `emit_result()` |
| 其它 | 是 | 记 `bad-shape` 违规 | 协议破坏 |

### 3.2 六条协议不变量

对应 `test-engine-client.mjs` 的断言，是阅读与修改 `client.js` 时的第一约束：

1. **stdout 只是 JSON-lines**：任何非 JSON 行记 `not-json` 违规，但**不丢弃**已收结果。
2. **`requestId` 是唯一关联键**：每条消息必须带匹配的 `requestId`，缺失也算不匹配；不匹配记 `unknown-request`，绝不参与本次结果。
3. **没有 `result` 消息 = 协议破坏**：即使退出码为 0 也判失败（`engine-protocol`），stderr 尾部进入错误文案。
4. **退出码只表达进程层结果**，语义以 `result` 为准：退出码 0 + 语义 `failed` 是失败；语义 `done` + 退出码非 0 保留 `done` 并记 `nonzero-exit` 违规（提示去看 stderr）。
5. **取消是终态**：取消后到达的 `result` 记 `late-result` 并丢弃，不能被迟到的成功洗白。
6. **重复 `result` 先到先赢**：后到的记 `duplicate-result`（视为引擎 bug，不是本端问题）。

---

## 四、`createProtocolReader`：纯逻辑协议读取器

```mermaid
stateDiagram-v2
  [*] --> Buffering: createProtocolReader({ requestId })
  Buffering --> Buffering: push(chunk)<br/>按 0x0a 切行 · 按字节缓冲 UTF-8
  Buffering --> Progressed: handleLine(type=progress)<br/>返回新增 progress 快照
  Progressed --> Buffering: push(chunk)
  Buffering --> GotResult: handleLine(type=result)<br/>resultSeen = true · hasResult = true
  GotResult --> GotResult: 重复 result → duplicate-result
  Buffering --> Cancelled: markCancelled()
  Cancelled --> Cancelled: 迟到 result → late-result
  Buffering --> Ended: end()<br/>残留半行 → not-json
  GotResult --> Ended: end()
  Cancelled --> Ended: end()
  Ended --> [*]
```

### 行为细节

- **按字节缓冲**：`push(chunk)` 接受 `Buffer` 或 `string`，内部用 `Buffer.concat` 累积，按 `0x0a` 拆行后再 `toString('utf8')`，因此多字节 UTF-8 字符跨 chunk 不会被切坏。
- **单行长度防线**：已终结行超过 `maxLineBytes` 时记 `line-too-long` 并跳过；无换行的残留缓冲超过上限时记 `line-too-long` 并清空缓冲，防止内存无限增长。
- **违规不中断**：`violate(kind, detail)` 把 `detail` 截断到 500 字符后追加到 `violations`；任何单帧违规都不会中断后续帧的解析。
- **幂等收尾**：`end()` 把缓冲里残留的半行记为 `not-json`（截断的 JSON 不能当结果），清空缓冲并返回 `{ result, progress, errors, violations, cancelled, endedWithResult, ended }`。

### 违规类别汇总

| `kind` | 触发条件 |
| --- | --- |
| `not-json` | stdout 行（或 `end()` 时的残留半行）不是合法 JSON |
| `bad-shape` | 消息不是对象 / 是数组、`engineProgress` 抛错（未登记 `stage` 等）、未登记 `type` |
| `protocol-version` | `hello.protocolVersion !== ENGINE_PROTOCOL_VERSION` |
| `unknown-request` | `String(msg.requestId ?? '') !== requestId` |
| `bad-result` | `engineResult(msg.result ?? {})` 抛错（如 `done` 带 `blockers`、`partial` 缺 `blockers`、`failed` 缺 `error`、未登记 `updateOutcome`） |
| `line-too-long` | 单行或未终结缓冲超过 `maxLineBytes` |
| `late-result` | `markCancelled()` 之后收到 `result` |
| `duplicate-result` | 已收到过 `result` 又收到第二条 |

### 暴露的成员

| 成员 | 说明 |
| --- | --- |
| `push(chunk)` | 喂入 stdout 片段，返回本次新解析出的 `progress` 快照数组，供调用方实时推送 |
| `get progress()` | 已解析的全部进度快照（只读，调用方按索引增量消费） |
| `get hasResult()` | 是否已收到本次 `requestId` 的 `result`（用于「结果已到但进程不退」的判定） |
| `markCancelled()` | 声明进入取消态，此后到达的 `result` 一律记为 `late-result` |
| `end()` | 幂等收尾，返回解析汇总 |

---

## 五、`runEngine`：进程生命周期与终态裁决

### 5.1 入参

| 参数 | 必需 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `engine` | 是 | — | `{ command, args?, env?, cwd? }`；`command` 不能为空，env 合并顺序为 `process.env` → `engine.env` → `options.env` |
| `requestId` | 是 | — | 本协议轮次唯一 ID，缺失直接抛错 |
| `action` | 是 | — | `doctor` / `generate` / `update` / `cancel` 之一，否则抛错 |
| `payload` | 否 | `{}` | 平铺附加字段（如 `repoPath`、`docsDir`、`language`、`commitId`、`updateOptions`） |
| `cwd` | 否 | — | 子进程工作目录，可被 `engine.cwd` 覆盖 |
| `env` | 否 | — | 覆盖注入的环境变量（例如模型桥的 `CODEWIKI_BASE_URL` / `CODEWIKI_API_KEY`） |
| `timeoutMs` | 否 | `600000` | 总超时；生产侧由 `nativeEngineTimeoutMs`（默认 180 分钟）传入 |
| `silenceMs` | 否 | `DEFAULT_SILENCE_MS` | 静默判死阈值 |
| `signal` | 否 | — | `AbortSignal`，触发即取消 |
| `onProgress` | 否 | 空函数 | 增量进度回调 |
| `onLog` | 否 | 空函数 | stderr、stdin 写入失败、终止、结果宽限等日志回调 |
| `maxLineBytes` | 否 | `4 MiB` | 单行上限 |
| `graceMs` | 否 | `3000` | `terminateProcessTree` 的温和终止宽限 |
| `resultGraceMs` | 否 | `2000` | `result` 到达后等进程自行退出的宽限 |

`spawn` 使用 `stdio: ['pipe', 'pipe', 'pipe']`、`windowsHide: true`，并在 POSIX 上设置 `detached: true` 以形成独立进程组，使取消时能整组打掉（Windows 走 `taskkill /T`）。

### 5.2 执行流程

```mermaid
flowchart TB
  START["runEngine(options)"] --> VALID{"requestId / action / engine 合法?"}
  VALID -->|"否"| FAILMISS["fail('engine-missing')<br/>不 spawn"]
  VALID -->|"是"| SPAWN["spawn(plan.command, plan.args)<br/>detached POSIX"]
  SPAWN -->|"抛错"| FAILMISS
  SPAWN -->|"成功"| WRITE["stdin 写入一行 JSON + 换行<br/>stdin.end()"]
  WRITE --> RACE{"Promise.race 六路竞速"}

  RACE -->|"exited"| DRAIN["等待 stdout end<br/>reader.end()"]
  RACE -->|"result-grace"| KILLGRACE["killTree('result-grace')<br/>按已收 result 收尾"]
  RACE -->|"timeout"| KILLTO["killTree('timeout')<br/>writtenCount > 0 ? partial : failed"]
  RACE -->|"silence"| KILLSIL["killTree('silence')<br/>writtenCount > 0 ? partial : failed"]
  RACE -->|"abort"| KILLAB["markCancelled() + killTree('abort')<br/>outcome = cancelled"]
  RACE -->|"spawn-error"| FAILMISS

  KILLGRACE --> DRAIN
  KILLTO --> DONE["finish(...)"]
  KILLSIL --> DONE
  KILLAB --> DONE
  DRAIN --> CHECK{"endedWithResult?"}
  CHECK -->|"否"| NORESULT["exitCode != 0 ? engine-crashed : engine-protocol<br/>message 附 stderr 尾部"]
  CHECK -->|"是"| NONZERO{"非主动终止且 exitCode != 0?"}
  NONZERO -->|"是"| VIOL["保留 result 语义<br/>追加 nonzero-exit 违规"]
  NONZERO -->|"否"| DONE
  VIOL --> DONE
  NORESULT --> DONE
  FAILMISS --> DONE
  DONE --> RET["EngineResult + contractVersion / protocolViolations<br/>exitCode / exitSignal / terminated / stderrTail<br/>durationMs / startedAt / finishedAt"]
```

六路竞速的 Promise 分别是：`exited`（`child.on('exit')`）、`timeout`（`setTimeout(timeoutMs)`）、`silence`（`setInterval` 检查 `Date.now() - lastFrameAt >= silenceMs` 且 `child.exitCode === null`）、`abort`（`options.signal`）、`spawnError`（`child.on('error')`，覆盖 ENOENT 等不会触发 `exit` 的情况）、`resultGrace`（`reader.hasResult` 首次为真时启动的短定时器）。所有定时器均 `unref()`，竞速结束后统一清理。

### 5.3 各分支裁决口径

| 第一到达 | 处置 | 终态口径 |
| --- | --- | --- |
| `spawn-error` / `spawnPlan` 抛错 | 不进入进程监控 | `failed`，`code = 'engine-missing'`，message 带原始错误 |
| `timeout` | `killTree('timeout')`，再等 `exit` 最多 5 秒 | 取最后一条 `progress.writtenCount`：`> 0` → `partial`（`stage`、`writtenCount`、`engine-timeout` blocker 与违规）；否则 `failed('engine-timeout')` |
| `silence` | `killTree('silence')`，再等 `exit` 最多 5 秒 | 口径与 `timeout` 一致，但 detail 写明「N 秒未收到任何协议帧（心跳也停了），判定引擎卡死」；错误码仍为 `engine-timeout` |
| `abort` | `reader.markCancelled()` + `killTree('abort')` | `outcome = 'cancelled'`；`stage` 与 `writtenCount` 只取已确认的进度快照，不取迟到 `result`；追加 `engine-cancelled` 违规与 `cancelled` blocker |
| `result-grace` | `onLog` 记录宽限原因 + `killTree('result-grace')` | 不等进程退出，直接按已收到的 `result` 收尾 |
| `exited` | 等 `stdout` 的 `end`（最多 2 秒保险）后 `reader.end()` | 无 `result` → `engine-crashed`（退出码非 0）或 `engine-protocol`（退出码 0 + 语义破坏）；有 `result` → 以 `result.outcome` 为准，非主动终止且退出码非 0 时追加 `nonzero-exit` 违规 |

`finish()` 统一补齐 `contractVersion: ENGINE_CONTRACT_VERSION`、`requestId`、`action`、`protocolViolations`、`exitCode`、`exitSignal`、`terminated`、`stderrTail`、`durationMs`、`startedAt`、`finishedAt`。`fail(code, message, extraViolations)` 只是 `finish(engineResult({ outcome: 'failed', error: engineError({ code, message }) }), extraViolations)` 的快捷方式。

### 5.4 进度回调与日志

- `flushProgress()` 按 `reported.count` 索引增量推送 `reader.progress`，在 `stdout` 的 `data` 事件与 `finish()` 中调用。
- **`onProgress` 抛出的异常绝不吞掉**：上游进度回调在契约阶段名对不上时会当场抛错（编程错误）；若这里吞掉，会变成「某一帧悄悄丢了、任务照样报成功」。异常从 `data` 事件冒出，由调用方的 `try/catch` 收成 `engine-crashed`，不会留下半截状态。
- `stderr` 分片累积到 `stderrBuf`，每片通过 `onLog({ kind: 'stderr', text })` 透出；最终以 `stderrTail` 截断后附在结果中。没有 `result` 的崩溃路径会把最多 1200 字符的 stderr 尾部拼进 `message`，避免把可机读的失败变成需要人工翻日志的失败。
- `killTree` 的每次调用都通过 `onLog({ kind: 'terminate', reason, pid })` 记录，并把 `terminateProcessTree` 的日志与结果透出；根进程仍存活时记 `error: '根进程仍存活'`。

---

## 六、关键设计取舍与真机事故教训

### 6.1 静默检测弥补超时的盲区

仅靠 `timeoutMs` 兜不住「进程已经僵死」：默认超时曾为 180 分钟，僵死引擎会把这 180 分钟全部占满，同时调度闸门（默认单仓库串行）被锁死，其它仓库一条都推不动。真机事故中某引擎 PID 的 CPU 在 52 分钟里只增长 14 秒，主线程停在 Windows `asyncio` 的 `_poll` 空转，产物篇数三次采样恒定，而任务仍显示「写文章中 54%」。

判据因此改为「多久没收到任何协议帧」：

- `entry.py::_HEARTBEAT_SEC = 10s`（早期为 60s），长阶段由心跳线程补帧，正常运行的引擎绝不会静默 10 分钟；
- `DEFAULT_SILENCE_MS` 取 10 分钟，留足余量区分「慢」（单模块模型调用实测 20 秒级、最长 22 秒）与「死」；
- 静默检测轮询间隔为 `Math.max(1000, Math.min(30000, Math.floor(silenceMs / 4)))`，并只在 `child.exitCode === null` 时触发，避免与正常退出竞争；
- 静默或超时判死时，只要已有 `writtenCount > 0` 就按 `partial` 交付，保住已写文章与推进基线的可能；一篇未写才 `failed`。

### 6.2 结果宽限：别让已确定的成功被收尾卡死改判

协议不变量 4 规定语义以 `result` 为准，但过去只等 `exit` 事件：引擎发出 `result(done)` 后若卡在收尾（僵死线程、未关闭的 pipe、未 return 的事件循环），这轮已经写完产物的编译会被 10 分钟静默或 180 分钟超时改判成卡死/超时，按 `partial` 交付、基线不推进，下一轮重复全量执行。

因此 `stdout` 的 `data` 回调在 `reader.hasResult` 首次为真时启动 `armResultGrace()`（默认 2000ms）：窗口内进程自行退出则走 `exited`；否则 `killTree('result-grace')` 后按已收到的 `result` 收尾，绝不把确定的语义结果改判为超时。同时 `terminated === true` 时不会追加 `nonzero-exit` 违规——主动终止后的退出码是终止方式的产物，不是引擎语义。

### 6.3 取消是不可逆终态

`abort` 分支先调用 `reader.markCancelled()`，再杀整棵进程树。此后任何迟到的 `result` 都会被 `createProtocolReader` 记为 `late-result` 并丢弃，返回的 `outcome` 与 `writtenCount` 只取已确认的进度快照；`finish()` 也不会覆盖已定的 `cancelled` 结果。

### 6.4 与对端 `entry.py` 的协同约定

| 约定 | 本端（`client.js`） | 对端（`entry.py`） |
| --- | --- | --- |
| 协议版本 | `ENGINE_PROTOCOL_VERSION = 1`，校验 `hello` | `PROTOCOL_VERSION = 1`，`emit_hello()` |
| 结果契约版本 | `ENGINE_CONTRACT_VERSION = 3`（经 `contract.js`） | `CONTRACT_VERSION = 3`，`failure()` / `_done_result()` |
| stdout 纯净性 | 非 JSON 行记 `not-json` 但不丢结果 | `_ProtocolOnly` 在导入 codewiki 前接管 `sys.stdout`，普通 print 改道 stderr；`emit()` 用 `_EMIT_LOCK` 整行串行写出 |
| UTF-8 编码 | 按字节缓冲，UTF-8 解码整行 | 三条流钉死 UTF-8，并给 text 模式 `subprocess.Popen` 打 UTF-8 补丁，避免中文路径乱码 |
| 请求形状 | `{requestId, action, ...payload}` 平铺 | `handle_request` 顶层平铺优先、兼容嵌套 `payload` |
| 心跳与静默 | 默认 10 分钟静默判死 | `_HEARTBEAT_SEC = 10s` 定时补帧（心跳线程挂在 `adapter.generate` 上，调用 `bridge_progress()` 的 `emit()` 经 `emit_progress()` 发出） |
| 退出码语义 | 只作进程层信息，语义以 `result` 为准 | 协议破坏用退出码 0 + `failed` result 表达 |

---

## 七、配置、环境与测试

- 宿主配置项见 [cordis.patch.yml](cordis-patch-yml.md)：`nativeEngine`（默认 `true`）、`nativeEnginePython`（留空依次取 `DSH_CODEWIKI_PYTHON` 与 `python`）、`nativeEngineEntry`（默认 `lib/engine/python/entry.py`）、`nativeEngineTimeoutMs`（默认 180 分钟）。Python 环境安装脚本见 `tools/fsoft-engine/setup-env.sh`。
- 包元信息见 `package.json`：ESM（`"type": "module"`），Node `>=24.9.0`；`createProtocolReader` 依赖 `Buffer` 与 `node:child_process`，无需额外运行时依赖。
- 协议不变量对应 `test-engine-client.mjs` 的断言；`createProtocolReader` 被设计成纯逻辑、可逐字节喂入，便于在测试中模拟管道任意切分、超长行、跨 chunk UTF-8、迟到/重复 result 等场景。
- 与 `native-run.js` 协作时，本模块的返回值会继续经过质量门（`quality-gate.js`）与落地器（[engine_apply_plan](engine-apply-plan.md)）的裁决；引擎的 `done` 不能替代后续裁决，见 [engine_3.md](engine-3.md) 与 [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md](engine-5.md)。
