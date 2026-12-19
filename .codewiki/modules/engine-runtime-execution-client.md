---
title: engine_runtime_execution_client —— Node ↔ Python 引擎的跨进程执行适配层
type: module
source_files:
  - lib/engine/client.js
  - lib/engine/process-tree.js
tags: []
generated_by: fsoft-native
fsoft_page: engine_runtime_and_platform_foundation/engine_runtime/engine_runtime_execution/engine_runtime_execution_client.md
---
# engine_runtime_execution_client —— Node ↔ Python 引擎的跨进程执行适配层

## 1. 模块定位

`engine_runtime_execution_client` 是整个插件里**唯一的跨语言边界**：它把「跑一次 FSoft 原生引擎」这件事压缩成一个函数 `runEngine(options)` —— 起一个受管子进程、往 stdin 写一行请求 JSON、从 stdout 读回 JSON-lines、把消息归一成 `EngineResult`，并在超时 / 取消 / 崩溃 / 协议破坏时给出**可机读**的失败，而不是抛一个模糊异常。

它由两个文件组成：

| 文件 | 核心导出 | 职责 |
| --- | --- | --- |
| `lib/engine/client.js` | `runEngine`（另导出 `createProtocolReader`、`ENGINE_PROTOCOL_VERSION`） | 进程生命周期 + 协议编解码 + 结果归一 |
| `lib/engine/process-tree.js` | `isAlive`（另导出 `terminateProcessTree`） | 受管子进程树的存活探测与终止（含孙进程） |

模块刻意保持"薄"：源码注释里明确写下**不做什么**，用来防止这一层长成第二个编译器：

- 不实现聚类、图 diff、文章写作 —— 那是引擎的活；
- 不读凭证、不连模型 —— 模型通道由 `lib/engine/llm-bridge.js` 单独提供（见 [engine_llm_bridges](engine-llm-bridges.md)）；
- 不写 `.codewiki` —— 产物落盘与映射在 `output.js` / `mapping.js`（见 [engine_runtime_execution_output](engine-runtime-execution-output.md)）。

上游调用方是 `native-run.js` 的 `runNativeJob`，它把本模块当作依赖注入点（`deps.runEngine`），从而让测试可以换成假 `runEngine` 而仍覆盖真实裁决链 —— 详见 [engine_runtime_execution_native_run](engine-runtime-execution-native-run.md)。

## 2. 在系统中的位置

```mermaid
flowchart TD
    subgraph Node["Node 侧（宿主进程）"]
        NR["native-run.js<br/>runNativeJob 裁决链"]
        CL["client.js<br/>runEngine"]
        RD["createProtocolReader<br/>增量 JSON-lines 解析器"]
        PT["process-tree.js<br/>terminateProcessTree / isAlive"]
        CT["contract.js<br/>engineResult / engineProgress / engineError"]
        BR["llm-bridge.js<br/>loopback 模型桥"]
    end
    subgraph Py["Python 侧（受管子进程）"]
        EP["entry.py<br/>doctor / generate / update / cancel"]
        ENG["FSoft 引擎（图 / 聚类 / 写作 / 增量）"]
    end
    NR -->|"engine / requestId / action / payload / signal / timeoutMs"| CL
    CL --> RD
    CL --> PT
    CL --> CT
    CL -->|"stdin：一行请求 JSON + 换行，随后 EOF"| EP
    EP -->|"stdout：JSON-lines（hello / progress / error / result）"| RD
    EP --> ENG
    EP -->|"OpenAI 兼容请求（占位 key）"| BR
    CL -->|"EngineResult + protocolViolations + stderrTail"| NR
```

关键点：**模型调用不经过本模块**。引擎的模型请求走 `127.0.0.1` 上的 loopback 桥，`client.js` 只负责进程与协议；这条分离是凭证安全的边界（桥不读凭证、不转发 `Authorization`）。

## 3. 协议层：`createProtocolReader`

`createProtocolReader({ requestId, maxLineBytes })` 是**纯逻辑、不碰进程**的增量读取器，因此可以被逐字节喂入，用来模拟管道任意切分（多字节 UTF-8 跨 chunk 不会被切坏）。它按 `0x0a` 切行，逐条分类为 `hello` / `progress` / `error` / `result` / `violation`。

### 3.1 读取器接口

| 成员 | 说明 |
| --- | --- |
| `push(chunk)` | 喂入 `Buffer` 或 `string`；返回本次新解析出的 progress 快照数组，供实时回调 |
| `progress` | 已解析进度快照（只读；调用方按索引增量推送） |
| `hasResult` | 是否已收到本次 `requestId` 的 `result`（用于「结果已到但进程不退」的判定） |
| `markCancelled()` | 声明进入取消态，此后到达的 `result` 一律记为 `late-result` |
| `end()` | 收尾：残留半行记为违规（截断的 JSON 不能当结果），返回 `{ result, progress, errors, violations, cancelled, endedWithResult, ended }` |

### 3.2 违规类别（`violations[].kind`）

协议破坏**不丢已收结果**，只被记成一条违规 —— 这是"尽量保住已经跑完的成果"的体现。

| kind | 触发条件 |
| --- | --- |
| `not-json` | 该行不是合法 JSON（最常见原因：引擎把人类日志误写到 stdout） |
| `bad-shape` | JSON 合法但不是对象 / 数组，或 `progress`、未登记类型字段不合法 |
| `unknown-request` | `requestId` 缺失或不匹配（缺失也算不匹配，不能靠"只有一条消息"蒙对） |
| `protocol-version` | `hello` 报的 `protocolVersion` 与 `ENGINE_PROTOCOL_VERSION`（当前 `1`）不一致 |
| `line-too-long` | 单行或未终结缓冲超过 `maxLineBytes`（默认 4 MiB），已跳过 / 丢弃以防内存涨 |
| `late-result` | 取消之后到达的 `result`（取消是终态，不能被迟到的成功洗白） |
| `duplicate-result` | 第二条 `result`（先到的赢，后到的是引擎 bug） |
| `bad-result` | `result` 字段无法归一成 `EngineResult` |

> 单行长度上限在两处生效：切出的整行超限时跳过；**未终结**缓冲超限时直接丢弃缓冲 —— 说明这一行永远等不到结尾，留着只会持续吃内存。

## 4. 协议不变量

源码注释把不变量写成了可断言的条目（对应 `test-engine-client.mjs` 的断言）：

1. **stdout 只允许是 JSON-lines**。任何非 JSON 行记 `not-json` 违规，但**不丢弃**已收结果。
2. **每条消息必须带匹配的 `requestId`**。不匹配记 `unknown-request`，绝不参与本次结果。
3. **没有 `result` 消息 = 协议破坏**，即使退出码是 `0` 也判失败（`engine-protocol`）。
4. **退出码只表达进程层结果**，语义以 `result` 为准：
   - 退出码 `0` + 语义 `failed` → 失败；
   - 语义 `done` + 退出码非 `0` → 保留 `done`，另记 `nonzero-exit` 违规（让人去看 stderr）。
5. **取消后到达的 result 记 `late-result` 并丢弃**。
6. **重复 result 先到的赢**。

## 5. `runEngine` 的执行流程

```mermaid
flowchart TD
    A["runEngine(options)"] --> B["校验 requestId 与 action<br/>（doctor / generate / update / cancel）"]
    B --> C["createProtocolReader + 统计状态初始化"]
    C --> D["spawnPlan：归一 command / args / cwd / env"]
    D -->|失败| E1["fail engine-missing"]
    D --> F["spawn（POSIX detached 独立进程组）"]
    F -->|抛错| E1
    F --> G["写 stdin 一行请求 JSON 并关闭 stdin"]
    G --> H["Promise.race<br/>exited / timeout / silence / abort / spawn-error / result-grace"]
    H -->|spawn-error| E1
    H -->|timeout| T["killTree(timeout)"]
    H -->|silence| S["killTree(silence)"]
    H -->|abort| U["markCancelled + killTree(abort)"]
    H -->|result-grace| RG["killTree(result-grace)，按已有 result 收尾"]
    H -->|exit| X["等待 stdout end，读尽剩余行"]
    T --> TQ{"writtenCount > 0 ?"}
    TQ -->|是| TP["partial + blocker engine-timeout"]
    TQ -->|否| TF["fail engine-timeout"]
    S --> SQ{"writtenCount > 0 ?"}
    SQ -->|是| SP["partial + blocker engine-timeout（判定卡死）"]
    SQ -->|否| SF["fail engine-timeout"]
    U --> UC["outcome cancelled"]
    RG --> X
    X --> R{"endedWithResult ?"}
    R -->|否| RC["engine-crashed / engine-protocol"]
    R -->|是| OK["finish(seen.result)"]
```

### 5.1 六路竞争

`runEngine` 用一个 `Promise.race` 覆盖六种收场方式，每一路都对应一条真实事故：

| 分支 | 触发 | 处理 |
| --- | --- | --- |
| `exited` | 子进程正常/异常退出 | 等 stdout `end` 后读尽缓冲再判定 |
| `spawn-error` | `ENOENT` 等启动失败（`exit` 不会触发） | `fail('engine-missing', ...)` |
| `timeout` | 超过 `timeoutMs`（默认 600000，`native-run` 传 180 分钟） | 终止进程树；有进度则 `partial` |
| `silence` | 超过 `silenceMs` 未收到任何协议帧 | 终止进程树；有进度则 `partial` |
| `abort` | `options.signal` 触发 | `markCancelled()` 后终止进程树，结果 `cancelled` |
| `result-grace` | `result` 已到但进程 `resultGraceMs`（默认 2000）内不自行退出 | 终止进程树，按**已有 result** 收尾 |

### 5.2 静默检测：超时兜不住"已经卡死"

`timeoutMs` 只能兜"跑太久"，兜不住"卡死"：默认超时是 180 分钟，而僵死的引擎会把这 180 分钟全占满，同时把调度闸门锁死。因此本模块额外按"**多久没收到任何协议帧**"判死：

- 判据：`Date.now() - lastFrameAt >= silenceMs`，且**只在引擎仍存活时**才判（`child.exitCode === null`）；
- 默认值：`max(30_000, DSH_CODEWIKI_ENGINE_SILENCE_MS || 10 分钟)`；10 分钟是 `entry.py` 心跳间隔（`_HEARTBEAT_SEC = 60s`）的 10 倍余量，正常在跑的引擎绝不会静默这么久；
- 检查间隔：`clamp(silenceMs / 4, 1000, 30000)`；
- 静默超限的口径与 `timeout` 分支**一致**：已写篇数 `> 0` → `partial` 交付（保住十几分钟成果），否则 `failed`。区别只在错误码与文案 —— "被判定卡死"是比"跑太久"更明确的事实，直接重跑通常就能过。

### 5.3 结果宽限：result 已到就别再等进程自己退

协议不变量 4 说"语义以 `result` 为准"，但退出检测原本只等 `'exit'`：引擎发出 `result(done)` 后若卡在收尾（僵死线程、未关 pipe、忘了 return 的事件循环），这轮**已经确定成功**的编译会被静默/超时改判成失败，明明产物早写完却按 `partial` 交付、基线不推进、下一轮再跑一遍。

`armResultGrace()` 在 `reader.hasResult` 首次为真时启动一个 `resultGraceMs` 定时器（默认 `DEFAULT_RESULT_GRACE_MS = 2000`，可用 `options.resultGraceMs` 覆盖，`0` 表示立即生效），超时即杀进程并按已有 `result` 收尾。

### 5.4 进度透传不吞异常

`flushProgress()` 把 reader 里尚未上报的进度帧逐条交给 `onProgress`，且**故意不 try/catch**：`native-run` 的 `onProgress` 在契约阶段名对不上时会当场抛（"不吞异常"），若这里吞掉，这类编程错误就会变成"某一帧悄悄丢了、任务照样报成功"。异常会从 `data` 事件冒出来，由 `native-run` 的 `try/catch` 收成 `engine-crashed`，不留半截状态。

同一路回调里，`native-run` 还会把 `p.stage` 同步给模型桥（`bridge.setStage`），用于按阶段选 `reasoningEffort`。

## 6. 一次成功调用的时序

```mermaid
sequenceDiagram
    participant NR as native-run.js
    participant CL as client.js
    participant PY as entry.py
    participant PT as process-tree.js
    NR->>CL: runEngine({ requestId, action, payload, signal, timeoutMs })
    CL->>PY: spawn(command, args, detached) + stdin 一行请求 JSON
    PY-->>CL: type=hello, protocolVersion=1
    PY-->>CL: type=progress, stage=graph, percent=10
    CL-->>NR: onProgress(p) 逐帧透出，同时 bridge.setStage(p.stage)
    PY-->>CL: type=progress, stage=articles, percent=54
    PY-->>CL: type=result, outcome=done
    Note over CL: reader.hasResult 为真，启动 resultGrace 定时器
    PY-->>CL: 进程自行退出（exit code 0）
    CL->>CL: 等 stdout end 后 reader.end()
    CL-->>NR: EngineResult（含 contractVersion / protocolViolations / exitCode / stderrTail / durationMs）
    Note over CL,PT: 若超时 / 静默 / 取消 / 宽限到期，则先调用 terminateProcessTree(pid)
```

## 7. 结果归一

所有分支都经过两个内部出口，保证返回形状一致：

- `fail(code, message, extraViolations)` —— 用 `engineResult({ outcome: 'failed', error: engineError({...}) })` 构造；
- `finish(result, extraViolations)` —— 先 `flushProgress()`，再 `reader.end()`，把现场证据合并进结果。

返回对象 = 归一后的 `EngineResult` + 以下运行现场字段：

| 字段 | 含义 |
| --- | --- |
| `contractVersion` | `ENGINE_CONTRACT_VERSION`（当前 `3`） |
| `requestId` / `action` | 本次调用标识与动作 |
| `protocolViolations` | 本次协议违规 + 额外违规（如 `nonzero-exit`、`engine-timeout`、`engine-cancelled`） |
| `exitCode` / `exitSignal` | 进程层结果（只作证据，不表达语义） |
| `terminated` | 是否由本模块主动终止进程树 |
| `stderrTail` | stderr 尾部（默认保留 4000 字符，滚动截断） |
| `durationMs` / `startedAt` / `finishedAt` | 计时现场 |

`EngineResult` / `EngineProgress` / `EngineError` 的字段与硬不变量（`done` 不许带 blockers、`partial` 必须带 blockers、`failed` 必须有 error）由 `lib/engine/contract.js` 保证 —— 见 [engine_planning_contract](engine-planning-contract.md)。

### 7.1 错误码映射

| 场景 | `error.code` | 备注 |
| --- | --- | --- |
| 引擎描述非法 / 解释器或入口不存在（`ENOENT`） | `engine-missing` | 启动前即失败，不产生子进程 |
| 超过 `timeoutMs` | `engine-timeout` | 有进度 → `partial` + blocker `engine-timeout` |
| 静默超限（判定卡死） | `engine-timeout` | 文案明确写"心跳也停了" |
| 非零退出且没有 `result` | `engine-crashed` | `message` 里带 `code`/`signal` 与 stderr 尾部 |
| 退出码 0 但没有 `result` | `engine-protocol` | 退出码 0 救不了协议破坏 |
| `signal` 触发 | （`outcome: 'cancelled'`） | blocker `cancelled`，违规 `engine-cancelled` |

> `stderr` 尾部必须进 `message`：崩溃现场只有引擎自己吐得出来，让人再去翻日志等于把可机读的失败变成需要人工排查的失败。

`nonzero-exit` 违规**只在未被主动终止时**记录：被我们杀掉的进程，其退出码是终止方式的产物，不是引擎语义，不能污染一个已经明确的结果。

## 8. 进程树终止（`process-tree.js`）

`terminateProcessTree(pid, { graceMs, onLog })` 返回 `{ ok, rootAlive, method }`；`ok === false` 表示根进程在超时后仍活着，调用方应当据此报错而不是假装取消成功。

`isAlive(pid)` 用 `process.kill(pid, 0)` 做存在性探测（不发信号）：不抛错 → 活着（僵尸也算占用）；`ESRCH` → 已退出；`EPERM` → 存在但无权限（仍算活着）。非法 pid 一律返回 `false`。

```mermaid
flowchart TD
    A["terminateProcessTree(pid)"] --> B{"pid 合法？"}
    B -->|否| B1["{ ok: true, method: noop }"]
    B --> C{"isAlive(pid)？"}
    C -->|否| C1["{ ok: true, method: already-exited }"]
    C -->|是| D{"平台是 win32？"}
    D -->|是| W1["taskkill /T /F /PID pid"]
    W1 --> W2["waitForDeath(pid, 1000)"]
    W2 --> W3["{ ok: !rootAlive, method: taskkill }"]
    D -->|否| P1["process.kill(-pid, SIGTERM)（整进程组）"]
    P1 --> P2{"waitForDeath(pid, graceMs)？"}
    P2 -->|是| P3["{ ok: true, method: sigterm }"]
    P2 -->|否| P4["process.kill(-pid, SIGKILL)"]
    P4 --> P5["waitForDeath(pid, 1000)"]
    P5 --> P6["{ ok: !rootAlive, method: sigkill }"]
```

为什么需要单独一层：FSoft 的 Python 进程自己也会派生子进程（`flake8`、`find`，某些后端还会 fork `claude`/`codex`）。只 kill 直接子进程的 pid，孙进程会变成孤儿继续跑 —— 在 DSH 里表现为"任务已取消，但机器上还挂着一个 python 在烧 token"。

平台差异：

- **Windows** 没有进程组信号，可靠做法是 `taskkill /T /F`（`/T` 递归整棵树、`/F` 强制，不加 `/F` 时无控制台进程常常不响应）；
- **POSIX** 用 `detached: true` 起的子进程自成进程组，`process.kill(-pid)` 一次性打整组；先 `SIGTERM` 给收尾机会，`graceMs`（默认 3000）内未退再 `SIGKILL`。若子进程不是 `detached` 起的（无独立进程组），退化成只打自身。

本模块只做"终止"一件事，不启动进程、不做协议、不碰 stdout —— 保持小而可测，任何取消语义的 bug 都会在这里暴露，而不是散落在业务里。

## 9. 参数与环境变量

`runEngine` 的选项：

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| `engine` | 必填 | `{ command, args?, env?, cwd? }`；`command` 为空直接 `engine-missing` |
| `requestId` | 必填 | 协议关联键 |
| `action` | 必填 | `doctor` / `generate` / `update` / `cancel` |
| `payload` | `{}` | 动作附加字段（`repoPath` / `docsDir` / `language` / `moduleConcurrency` / `updateOptions` / `commitId` …） |
| `cwd` / `env` | 进程默认 | `env` 会与 `engine.env` 及 `process.env` 合并 |
| `timeoutMs` | `600000` | 上层 `native-run` 传 `DEFAULT_ENGINE_TIMEOUT_MS`（180 分钟） |
| `signal` | — | `AbortSignal`，取消 → 终止进程树 |
| `onProgress` / `onLog` | noop | 进度帧 / 诊断日志（`kind: stderr \| stdin \| terminate \| result-grace`） |
| `maxLineBytes` | `4 MiB` | 单行上限 |
| `graceMs` | `3000` | 终止进程树时的 SIGTERM 宽限 |
| `resultGraceMs` | `2000` | `result` 到达后等进程自行退出的宽限 |
| `silenceMs` | 见下 | 静默阈值（仅内部默认，通常由环境变量覆盖） |

环境变量 `DSH_CODEWIKI_ENGINE_SILENCE_MS` 可覆盖静默阈值，实际取值 `max(30_000, 该值 || 600_000)`（测试用它把静默判定压到秒级）。

与构建/配置相关的外部开关在 `cordis.patch.yml` 与 `package.json` 中声明，详见 [build_and_config](build-and-config.md)：

- `cordis.patch.yml`：`nativeEngine`（默认 `true`，编译交给上游 FSoft Python 引擎）、`nativeEnginePython`（venv 解释器绝对路径；留空 → 环境变量 `DSH_CODEWIKI_PYTHON` → `'python'`，不做"找一个能用的解释器"的启发式）、`nativeEngineEntry`（默认 `lib/engine/python/entry.py`，即 `native-run.js` 的 `DEFAULT_ENGINE_ENTRY`）、`nativeEngineTimeoutMs`（默认 180 分钟）。环境不闭合时以 `engine-deps` 明确失败。
- `package.json`：`engines.node >= 24.9.0`、`engines.dsh >= 0.2.0-rc.0`；运行时唯一依赖 `@deepseek-ai/schemastery`。
- `tools/fsoft-engine/setup-env.sh`：在插件仓库**之外**造一个可信的 Python 环境（`--no-deps` 按冻结快照落盘 → `pip check` 反向验证闭合 → editable 安装 FSoft 源码 → 预下载 tree-sitter grammar → import 冒烟），任何一步非零立即退出。它是 `doctor` 报 `engine-deps` 时的修复入口，但 `doctor` 本身**只读诊断**，从不自动装包或修环境。

## 10. 可测性设计

- **协议解析与进程解耦**：`createProtocolReader` 是纯逻辑，可以逐字节喂入，覆盖任意管道切分、超长行、截断 JSON、跨 chunk 的多字节 UTF-8；
- **依赖注入**：`native-run` 通过 `deps.runEngine` 注入本模块，测试可用假引擎（记录 `logCall`）断言"调用方确实要求了某动作/某参数"，而不必真的起 Python；
- **失败一律可机读**：所有异常路径都收敛成 `EngineResult`（`outcome` + `error.code` + `protocolViolations`），不向上抛模糊异常，使"1 篇成功 + 19 篇失败也报 done"这类缺陷无法复现。

## 11. 相关文档

- [engine_runtime_execution_native_run](engine-runtime-execution-native-run.md) —— 上游裁决链：`env → 增量决议 → 引擎 → gate → apply`
- [engine_runtime_execution_output](engine-runtime-execution-output.md) —— 产物解析、校验与映射
- [engine_runtime](engine-runtime.md) —— 运行时总览
- [engine_runtime_state](engine-runtime-state.md) —— `doctor` / `engine-lock` / 工作区快照
- [engine_llm_bridges](engine-llm-bridges.md) —— 模型通道（loopback 桥、占位 key）
- [engine_python_runtime_entry_protocol](engine-python-runtime-entry-protocol.md) —— 对端：`entry.py` 的 JSON-lines 入口与心跳
- [engine_planning_contract](engine-planning-contract.md) —— `EngineResult` / `EngineProgress` / `EngineError` 契约与硬不变量
