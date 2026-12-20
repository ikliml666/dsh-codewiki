---
title: root_engine_client：Node ↔ Python 引擎薄适配层
type: module
source_files:
  - lib/engine/client.js
tags: []
generated_by: fsoft-native
fsoft_page: root/root_engine_client.md
---
# root_engine_client：Node ↔ Python 引擎薄适配层

## 简介

`lib/engine/client.js` 是整个 CodeWiki 编译流程中**唯一的跨语言边界**（阶段 2，被注释称为「迁移里唯一的跨语言边界」）。它刻意把职责收窄为三件事：

1. 启动一个受管 Python 子进程，向 stdin 写入一行请求 JSON，从 stdout 读回 JSON-lines；
2. 把引擎消息翻译成 [`contract.js`](root-2.md) 定义的 `EngineResult` / `EngineProgress` / `EngineError` 契约对象；
3. 在超时 / 取消 / 崩溃 / 协议破坏时给出**可机读的失败**（错误码、协议违规列表、stderr 尾部、退出码、耗时），而不是抛出一个模糊异常。

本模块的核心导出有两个：

- `runEngine(options)`：跑一次引擎动作并把结果归一成 `EngineResult`。
- `createProtocolReader(options)`：增量式 JSON-lines 读取器，纯逻辑、不碰进程，可被逐字节喂入（便于用任意 chunk 切分做单元测试）。

模块还导出协议版本常量 `ENGINE_PROTOCOL_VERSION = 1`。注意**协议版本独立于结果契约版本**：前者管「行怎么长」，后者（`ENGINE_CONTRACT_VERSION`，见 [`contract.js`](root-2.md)）管「结果字段」。

## 职责边界

文件头注释明确写下了「做什么 / 不做什么」，这是防止本模块长成第二个编译器的护栏：

| 本模块负责 | 本模块**不**负责 |
| --- | --- |
| 起受管子进程、写一行请求 JSON、读 JSON-lines | 不实现聚类、图 diff、文章写作（引擎的活，见 [`root_4.md`](root-4.md) 的 `entry.py`） |
| 把引擎消息翻译成 `EngineResult` / `EngineProgress` / `EngineError` | 不读凭证、不连模型（模型通道由 [`llm-bridge.js`](root-2.md) 单独提供） |
| 超时 / 取消 / 崩溃 / 协议破坏时给出可机读失败 | 不写 `.codewiki`（产物落盘与映射在 [`output.js`](root-3.md) / [`mapping.js`](root-2.md)） |
| 进程树终止（经 [`process-tree.js`](root-3.md)） | 不做质量门裁决（见 [`quality-gate.js`](root-5.md)）、不做落地（见 [`root_apply_plan.md`](root-apply-plan.md)） |

## 核心组件

### `createProtocolReader(options)`

增量式读取器。构造要求 `requestId` 非空，否则直接抛错；`maxLineBytes` 默认 4 MB，防止引擎失控吐超长行吃内存。内部维护 `buf`（字节缓冲）、`result`、`resultSeen`、`progress[]`、`errors[]`、`violations[]`、`cancelled`、`ended` 等状态。

对外方法 / 属性：

| 名称 | 作用 |
| --- | --- |
| `push(chunk)` | 喂一段 stdout（Buffer 或 string）。按字节缓冲，多字节 UTF-8 跨 chunk 不会被切坏；返回本次新解析出的 progress 快照（供实时回调）。 |
| `progress` | 已解析的进度快照（只读，调用方按索引增量推送）。 |
| `hasResult` | 是否已收到本次 `requestId` 的 `result`（用于「结果已到但进程不退」判定）。 |
| `markCancelled()` | 声明进入取消态，此后到达的 `result` 一律记为 `late-result`。 |
| `end()` | 收尾：把残留半行当成违规（截断的 JSON 不能当结果），清空缓冲，返回 `{result, progress, errors, violations, cancelled, endedWithResult, ended}`。幂等。 |

逐帧分类逻辑（`handleLine`，见下方「协议消息分类」图）：空行忽略；`not-json` / `bad-shape` 记违规但不丢弃已收结果；`hello` 校验 `protocolVersion`；`requestId` 不匹配记 `unknown-request`；`progress` 经 `engineProgress()` 归一后入队；`error` 经 `engineError()` 归一后入队；`result` 经 `engineResult()` 归一，但取消后 / 重复到达的 result 会被拒绝。

### `runEngine(options)`

一次引擎调用的完整生命周期管理器。参数：

| 参数 | 类型 / 默认 | 说明 |
| --- | --- | --- |
| `engine` | `{command, args?, env?, cwd?}` | 由 `spawnPlan()` 规范成 spawn 参数；`command` 不能为空。 |
| `requestId` | string（必填） | 唯一的关联键，缺失直接抛错。 |
| `action` | `'doctor' \| 'generate' \| 'update' \| 'cancel'` | 非四者之一直接抛错。 |
| `payload` | object | 动作附加字段（scope/language/model/commitId/updateOptions…），**平铺**进请求行。 |
| `cwd` / `env` | string / object | 合并进 spawn 环境变量（`process.env` → `engine.env` → `env`）。 |
| `timeoutMs` | number，默认 `600000` | 总超时兜底。 |
| `signal` | AbortSignal | 取消信号。 |
| `onProgress` | `(p) => void` | 实时进度回调；**异常不吞**，会从 data 事件冒出，由调用方 try/catch 收成 `engine-crashed`。 |
| `onLog` | `(e) => void` | 日志回调（stderr / terminate / stdin / result-grace）；异常一律忽略。 |
| `maxLineBytes` | number，默认 4 MB | 单行上限。 |
| `graceMs` | number，默认 `3000` | 终止进程树时 SIGTERM 的宽限。 |
| `resultGraceMs` | number，默认 `2000` | result 到达后等进程自行退出的宽限。 |
| `silenceMs` | number，默认 10 分钟 | 静默判定阈值（见下）。 |

子进程以 `detached: process.platform !== 'win32'` 启动：POSIX 上独立进程组，取消时可整组打掉；Windows 走 `taskkill /T`。

请求行写为 `JSON.stringify({ requestId, action, ...(options.payload ?? {}) }) + '\n'`，随后 `stdin.end()`（引擎读到 EOF 就该开始干活）。这与 [`entry.py`](root-4.md) 的 `handle_request` 的「顶层平铺优先」解析相对应——曾因只读 `msg["payload"]` 导致 `docsDir` / `commitId` 丢失，引起 `_native-state/docs/_native-state/docs/` 自嵌套和基线记账错位。

### 辅助函数

- `spawnPlan(engine, cwd, env)`：把引擎描述规范成 `{command, args, cwd, env}`；`engine` 非对象或 `command` 为空时抛错，最终由 `fail('engine-missing', …)` 收口。
- `tail(text, max = 4000)`：截取 stderr 尾部；超长时前缀 `…`。崩溃现场只有引擎自己吐得出来，所以 stderr 尾部会进失败 message，避免把可机读失败变成需要人工翻日志的失败。

## 架构与依赖

### 系统位置

```mermaid
flowchart LR
    subgraph NodeSide["Node 侧 plugin"]
        NativeRun["native-run.js<br/>任务调度与进度消费"]
        Client["lib/engine/client.js<br/>runEngine / createProtocolReader"]
        Contract["lib/engine/contract.js<br/>EngineResult / EngineProgress / EngineError"]
        ProcTree["lib/engine/process-tree.js<br/>terminateProcessTree"]
        LLMBridge["lib/engine/llm-bridge.js<br/>模型通道"]
    end
    subgraph PythonSide["Python 侧 受管子进程"]
        Entry["lib/engine/python/entry.py<br/>协议收发与动作分派"]
        FSoft["FSoft CodeWiki 引擎<br/>聚类 / 图 diff / 文章写作"]
    end
    NativeRun -->|"runEngine(options)"| Client
    Client -->|"spawn + 请求 JSON"| Entry
    Entry -->|"stdout JSON-lines"| Client
    Client -->|"翻译与归一"| Contract
    Client -->|"超时 / 取消 / 杀进程树"| ProcTree
    Entry -->|"模型调用"| LLMBridge
    Entry --> FSoft
```

`runEngine` 的典型调用方是 [`native-run.js`](root-2.md)：它构造 `engine` 描述与 `payload`，把 `onProgress` 用于阶段推进（`onProgress` 内部会把阶段同步给 `startLlmBridge` 返回的 `setStage`，并按阶段选 reasoning effort），把终态 `EngineResult` 交给[质量门](root-5.md)与[落地器](root-apply-plan.md)。

### 直接依赖图

```mermaid
flowchart TD
    Client["client.js"]
    Child["node:child_process.spawn"]
    Contract["lib/engine/contract.js"]
    ProcTree["lib/engine/process-tree.js"]
    Entry["lib/engine/python/entry.py"]
    Client --> Child
    Client --> Contract
    Client --> ProcTree
    Client -.->|"协议行 跨语言边界"| Entry
```

- `node:child_process.spawn`：进程启动与 stdio 管道。
- [`contract.js`](root-2.md)：`engineResult` / `engineProgress` / `engineError` / `ENGINE_CONTRACT_VERSION`，负责所有归一与字段校验（例如 `partial` 必须带 blockers、`failed` 必须带 error、`updateOutcome` 必须是登记枚举）。
- [`process-tree.js`](root-3.md)：`terminateProcessTree`——Windows 用 `taskkill /T /F`，POSIX 先 `SIGTERM -pid`（整个进程组）再 `SIGKILL -pid`，失败退化成只打根进程。
- [`entry.py`](root-4.md)：协议对端。`emit_hello()` 报 `protocolVersion`；`emit_progress()` 发阶段进度；`emit_result()` 发终态；`emit()` 用锁串行化整行写入，避免心跳线程与主线程交错写坏 JSON 行。

## 协议规范

### 请求行

单行 JSON + `\n`，形如 `{ requestId, action, ...payload }`；payload 平铺（兼容外层嵌套 `payload` 对象）。`action` 四选一：`doctor`、`generate`、`update`、`cancel`。

### 响应消息类型（stdout 只可以是 JSON-lines）

| `type` | 关键字段 | 处理 |
| --- | --- | --- |
| `hello` | `protocolVersion`, `engine` | 校验版本，不等于 `ENGINE_PROTOCOL_VERSION` (1) 记 `protocol-version` 违规。 |
| `progress` | `stage`, `percent`, `writtenCount`, `failedCount`, `totalCount`, `usage` | 经 `engineProgress()` 归一（stage 必须登记、percent 截断到 0–100），入 `progress[]` 并实时推送。 |
| `error` | `error` | 语义失败（不是协议破坏），经 `engineError()` 归一后入 `errors[]`，后面可能仍有 `result`。 |
| `result` | `result`（`EngineResult` 形状） | 经 `engineResult()` 归为终态；只接受第一条匹配的，取消后 / 重复到达的视为违规。 |

### 六条协议不变量

对应 `test-engine-client.mjs` 的断言，是理解本模块行为的关键：

1. stdout **只**是 JSON-lines；任何非 JSON 行记 `not-json` 违规，但**不丢弃**已收结果。
2. 每条消息必须带匹配的 `requestId`；不匹配记 `unknown-request`，绝不参与本次结果。缺失也算不匹配——不能靠「只有一条消息」蒙对。
3. 没有 `result` 消息 = 协议破坏，即使退出码是 0 也判失败。
4. 退出码只表达**进程层**结果，语义以 `result` 为准：`exit 0 + failed` 是失败；`done + 非 0 退出` 保留 `done` 并记 `nonzero-exit` 违规（让人去看 stderr）。
5. 取消后到达的 `result` 记 `late-result` 并丢弃——取消是终态，不能被迟到的成功洗白。
6. 重复 `result` 先到的赢（后到的是引擎 bug，记为 `duplicate-result`）。

### 协议消息分类流程

```mermaid
flowchart TD
    Line["handleLine(text)"]
    Line --> Parse{"JSON.parse 成功?"}
    Parse -->|"否"| V1["violation: not-json"]
    Parse -->|"是"| Shape{"是对象且非数组?"}
    Shape -->|"否"| V2["violation: bad-shape"]
    Shape -->|"是"| IsHello{"type == hello?"}
    IsHello -->|"是"| Hello["校验 protocolVersion"]
    IsHello -->|"否"| IdMatch{"requestId 匹配?"}
    IdMatch -->|"否"| V3["violation: unknown-request"]
    IdMatch -->|"是"| Type{"type"}
    Type -->|"progress"| Prog["engineProgress(msg) 入 progress"]
    Type -->|"error"| Err["engineError(msg) 入 errors"]
    Type -->|"result"| Res{"cancelled 或重复?"}
    Res -->|"取消后到达"| V4["violation: late-result"]
    Res -->|"重复"| V5["violation: duplicate-result"]
    Res -->|"首次"| Result["engineResult(msg.result) 置 result"]
    Type -->|"其他未登记"| V6["violation: bad-shape"]
```

## 数据流与交互时序

```mermaid
sequenceDiagram
    participant Caller as native-run.js
    participant RE as runEngine
    participant Reader as createProtocolReader
    participant Proc as Python 子进程
    Caller->>RE: runEngine(engine, requestId, action, payload)
    RE->>Proc: spawn(command, args, detached)
    RE->>Proc: stdin 写 requestId, action, payload 一行 JSON
    Proc-->>RE: stdout hello(protocolVersion)
    loop 引擎执行
        Proc-->>RE: stdout progress(stage, percent, writtenCount)
        RE->>Reader: push(chunk)
        Reader-->>RE: fresh progress 快照
        RE->>Caller: onProgress(p)
    end
    Proc-->>RE: stdout result(outcome, blockers, counts)
    RE->>Reader: push(chunk) 置 hasResult
    RE->>RE: armResultGrace(2000ms) 或等 exit
    RE-->>Caller: EngineResult(契约字段 + 协议违规 + 退出码 + 耗时)
```

要点：

- `child.stdout.on('data')` 每次都 `markFrame()`（刷新静默时间戳）、`reader.push(chunk)`、`flushProgress()`；若 `hasResult` 则 `armResultGrace()`。
- `flushProgress()` 用 `reported.count` 做增量游标，逐条调 `onProgress`；**不吞异常**（见「职责边界」表）。
- `child.stderr.on('data')` 累加到 `stderrBuf`（上限 4000×4，保留尾部 8000），并 `onLog({kind:'stderr', text})`，异常忽略。
- stdin 写失败只记 `onLog({kind:'stdin', error})`，不直接判失败。

## 终止判定流程

`runEngine` 用 `Promise.race([exited, timeout, silence, abort, spawnError, resultGrace])` 等待**首个**事件，然后按事件分支收尾。竞速结束后立刻清掉 timer / silenceTimer / resultGraceTimer。

```mermaid
flowchart TD
    Start["Promise.race 等待"]
    Start --> R1{"首个事件?"}
    R1 -->|"spawn-error"| SpawnFail["fail(engine-missing)"]
    R1 -->|"timeout"| Timeout["killTree(timeout)<br/>writtenCount>0 则 partial 否则 failed"]
    R1 -->|"silence"| Silence["killTree(silence)<br/>与 timeout 同口径"]
    R1 -->|"abort"| Abort["markCancelled + killTree<br/>终态恒为 cancelled"]
    R1 -->|"result-grace"| Grace["killTree(result-grace)<br/>按已收 result 收尾"]
    R1 -->|"exit"| OnExit["等 stdout end 后 reader.end()"]
    OnExit --> Check{"endedWithResult?"}
    Check -->|"否"| ProtoFail["fail(engine-crashed 或 engine-protocol)"]
    Check -->|"是"| Final["finish(result)<br/>回填契约版本 / 退出码 / 违规 / 耗时"]
```

### 各分支细节

- **spawn-error**：`ENOENT` 等启动失败统一记为 `engine-missing`（启动失败，不是引擎崩溃）。
- **timeout**：`killTree('timeout')` 后最多再等 5 s 让 `exit` 到达。取最后一条 progress 的 `writtenCount`：>0 则 `outcome: 'partial'`（保住已写文章、允许基线推进、打破死循环），否则 `fail('engine-timeout')`。两条路径都附带 `engine-timeout` 违规。
- **silence**：静默检测是超时之外的第二道闸。默认 `DEFAULT_SILENCE_MS = max(30_000, DSH_CODEWIKI_ENGINE_SILENCE_MS || 600_000)`，即 10 分钟，显著大于 [`entry.py`](root-4.md) 的心跳间隔（60 s），留 10 倍余量区分「慢」与「死」。判据是「多久没收到任何协议帧」，且只在 `child.exitCode === null`（进程仍存活）时触发；口径与 timeout 一致：有进度 → partial，无进度 → failed，错误码同为 `engine-timeout`。引入背景：0.16.9 真机事故中僵死引擎占满 180 分钟超时、锁死调度闸门，产物 md 三次采样恒为 3 篇，而 job 一直挂着「写文章中 54%」。
- **abort**：`reader.markCancelled()` 后 `killTree('abort')`。终态恒为 `outcome: 'cancelled'`，`stage` / `writtenCount` 只取**已确认的进度**，绝不取迟到 result；附带 `engine-cancelled` 违规。
- **result-grace**：`result` 到达后给进程 `resultGraceMs`（默认 2000 ms）自行收场；超时即 `killTree('result-grace')` 并按已收到的 result 收尾。**绝不把已经确定的语义结果改判成超时/卡死**——避免「产物早写完却因收尾卡住被判 partial、基线不推进、下一轮重跑」。
- **exit**：等 `stdout` 的 `end`（含 2 s 兜底保险，兼容某些平台 close 后不再触发 end），再 `reader.end()`。若无 result：退出码非 0 → `engine-crashed`，退出码 0 → `engine-protocol`（协议破坏）；失败 message 拼上 stderr 尾部。
- **有 result**：`finish(seen.result, extraViolations)`。仅当**未被主动终止**且退出码非 0 时追加 `nonzero-exit` 违规——被结果宽限 / 静默 / 超时 / 取消终止过的进程，其退出码是终止方式的产物，不是引擎语义，不能污染一个已明确的结果。

### `finish()` 的返回结构

无论成功失败，最终对象都带统一外壳：

```
{
  ...result,                    // EngineResult（或 fail 构造的 failed 结果）
  contractVersion,              // ENGINE_CONTRACT_VERSION
  requestId, action,
  protocolViolations,           // [...reader.violations, ...extraViolations]
  exitCode, exitSignal, terminated,
  stderrTail,                   // tail(stderrBuf)
  durationMs, startedAt, finishedAt
}
```

## 配置与超时参数

| 参数 | 默认值 | 来源 / 覆盖方式 | 用途 |
| --- | --- | --- | --- |
| `DEFAULT_MAX_LINE_BYTES` | 4 MB | `options.maxLineBytes` | 单行上限，防失控行吃内存。 |
| `DEFAULT_STDERR_TAIL` | 4000 字符 | 内部固定 | stderr 保留尾部，用于崩溃诊断。 |
| `DEFAULT_RESULT_GRACE_MS` | 2000 ms | `options.resultGraceMs`（须 ≥ 0） | result 到达后进程自行退出的窗口。 |
| `DEFAULT_SILENCE_MS` | 10 分钟（下限 30 s） | `process.env.DSH_CODEWIKI_ENGINE_SILENCE_MS` / `options.silenceMs` | 静默判定阈值（测试用）。 |
| `timeoutMs` | 600000 ms | `options.timeoutMs` | 总超时兜底。配置层 `nativeEngineTimeoutMs` 默认 180 分钟（见 [`cordis.patch.yml`](cordis-patch-yml.md)）。 |
| `graceMs` | 3000 ms | `options.graceMs` | 进程树 SIGTERM 宽限。 |

运行环境由 [`tools/fsoft-engine/setup-env.sh`](root-6.md) 在插件仓库外搭建独立 venv（以 `--no-deps` 安装冻结快照 + `pip check` 验收 + 预下载 grammar），保证 `doctor` 动作能报出闭合依赖证据；配置见 [`cordis.patch.yml`](cordis-patch-yml.md) 中 `nativeEnginePython` / `nativeEngineEntry` / `nativeEngineTimeoutMs`。包元数据见 `package.json`。

## 失败与结果矩阵

| 场景 | `outcome` | 错误码 / 违规 | 备注 |
| --- | --- | --- | --- |
| spawn 失败 / 引擎描述非法 | `failed` | `engine-missing` | 启动失败，非崩溃。 |
| 总超时、无已写页 | `failed` | `engine-timeout` + `engine-timeout` 违规 | 进程树已终止。 |
| 总超时、已有已写页 | `partial` | `engine-timeout`（error）+ blockers | 保住成果、允许基线推进。 |
| 静默卡死、无已写页 | `failed` | `engine-timeout` + 违规 | 文案注明「心跳也停了」。 |
| 静默卡死、已有已写页 | `partial` | 同上 | 口径与 timeout 一致。 |
| 用户取消（signal） | `cancelled` | `engine-cancelled` 违规 + `cancelled` blocker | 迟到 result 丢弃。 |
| 非 0 退出且无 result | `failed` | `engine-crashed` | message 带 stderr 尾部。 |
| 退出 0 但无 result | `failed` | `engine-protocol` | 退出码救不了协议破坏。 |
| 有 result 且语义 failed | `failed`（保留引擎结果） | 引擎自带 error | 不因退出码 0 而洗白。 |
| 有 result 且语义 done 但非 0 退出 | `done`（保留引擎结果） | `nonzero-exit` 违规 | 仅未主动终止时记。 |
| 非 JSON 行 / 半行 / 类型未登记 / 版本不符 / 未知 requestId | 不影响终态 | `not-json` / `bad-shape` / `protocol-version` / `unknown-request` / `line-too-long` 等违规 | 违规进入 `protocolViolations`，供上层诊断。 |

## 与其他模块的集成

```mermaid
flowchart TD
    Apply["index.js apply / 任务服务"]
    NativeRun["native-run.js<br/>nativeEnginePlan + startNativeRun"]
    Client["client.js runEngine"]
    Gate["quality-gate.js<br/>gateNativeOutput"]
    ApplyPlan["apply-plan.js<br/>applyNativeOutput"]
    Contract["contract.js<br/>validateEngineResult"]
    Apply --> NativeRun
    NativeRun --> Client
    Client -->|"EngineResult"| Contract
    Contract --> Gate
    Gate -->|"裁决 report"| ApplyPlan
    Client -->|"writtenCount / stage 驱动进度面板"| Apply
```

- 上游入口与任务服务：[`index.js.md`](index-js.md)；面板客户端：[`client.js.md`](client-js.md)。
- 调度与模型通道：[`root_2.md`](root-2.md)（[`native-run.js`](root-2.md) / [`llm-bridge.js`](root-2.md) / [`contract.js`](root-2.md)）。
- 进程树终止实现：[`root_3.md`](root-3.md)（[`process-tree.js`](root-3.md)）。
- Python 引擎对端：[`root_4.md`](root-4.md)（[`entry.py`](root-4.md) 的 `main` / `handle_request` / `emit_*`）。
- 质量门：[`root_5.md`](root-5.md)（[`quality-gate.js`](root-5.md) 的 `gateNativeOutput`）。
- 产物落地：[`root/root_apply_plan.md`](root-apply-plan.md)（[`apply-plan.js`](root-apply-plan.md) 的 `applyNativeOutput`）。

客户端返回的 `EngineResult` 会先经 `validateEngineResult()` 复核（`contractVersion` 一致、`outcome` 合法、`partial` 带 blockers、`failed` 带 error、计数字段非负、`updateOutcome` 已登记），再进入质量门；`writtenCount` 与 `stage` 同时驱动面板进度与超时/静默分支的 partial 判定。

## 参考

- 协议不变量与边界说明：`lib/engine/client.js` 文件头注释；断言见 `test-engine-client.mjs`。
- 契约定义与校验：[`root_2.md`](root-2.md) 的 `contract.js`。
- Python 协议对端与动作分派：[`root_4.md`](root-4.md) 的 `entry.py`。
- 依赖闭合环境脚本：`tools/fsoft-engine/setup-env.sh`（见 [`root_6.md`](root-6.md)）。
- 插件配置：`cordis.patch.yml`、`package.json`。