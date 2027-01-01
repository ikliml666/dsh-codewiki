---
title: Node-Python 客户端适配层
type: module
source_files:
  - lib/engine/client.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Generation_and_Quality_Pipeline/engine_javascript_orchestration_and_quality/Engine_Execution_Orchestration/Engine_Invocation_and_Native_Runner/Engine_Invocation_and_Native_Runner_node_python_client.md
---
# Node-Python 客户端适配层

## 简介与目的

本模块对应 `lib\engine\client.js`，是整个文档生成管线中 Node 宿主与上游 FSoft Python 引擎之间**唯一的跨语言边界**（迁移阶段 2 的薄适配层）。它把「启动一个受管子进程、写入一行请求 JSON、读回 JSON-lines 协议帧」封装成一次可审计的异步调用，并将引擎消息归一为 `contract.js` 定义的 `EngineResult` / `EngineProgress` / `EngineError`。

设计上刻意把职责收窄：

- **做什么**：管理子进程生命周期（spawn / stdin 请求行 / stdout 增量解析 / stderr 尾部留存 / 进程树终止），实施协议不变量，把超时、静默卡死、取消、崩溃、协议破坏统一翻译成**可机读**的失败结果，而不是抛出模糊异常。
- **不做什么**：不实现聚类、图 diff 或文章写作（那是 Python 引擎的职责，见 [引擎 Python 分析运行时](engine-python-analysis-runtime.md)）；不读凭证、不直连模型（模型通道由 [LLM 与 OpenAI 桥](llm-and-openai-bridges.md) 提供）；不写 `.codewiki`（产物落盘与映射见 [Wiki 计划应用、覆盖度与文档状态](wiki-plan-application-coverage-and-document-state.md)）。

这种窄边界的目的是防止本模块长成「第二个编译器」，并让上层裁决链（`native-run.js`）拿到稳定、语义明确的引擎结论。

## 架构与依赖

```mermaid
flowchart TD
  NR["native-run.js<br/>runNativeJob 编排器"] -->|"runEngine(options)"| RE["client.js<br/>runEngine"]
  MF["manifest.js<br/>doctor 探测"] -->|"action=doctor"| RE
  RE -->|"spawnPlan 规范化"| SP["node:child_process<br/>spawn(detached)"]
  RE -->|"一行请求 JSON + EOF"| SP
  SP <-->|"stdin / stdout / stderr 管道"| PY["lib/engine/python/entry.py<br/>FSoft 原生引擎"]
  RE -->|"push(chunk)"| PR["createProtocolReader<br/>增量 JSON-lines 解析器"]
  PR -->|"engineProgress / engineError / engineResult"| CJ["contract.js<br/>契约构造与校验"]
  RE -->|"killTree(reason)"| PT["process-tree.js<br/>terminateProcessTree"]
  RE -->|"onProgress / EngineResult"| NR
  RE -->|"onLog(stderr/terminate/result-grace)"| NR
```

### 外部依赖与边界

| 依赖 | 具体符号 | 在本模块中的作用 |
| --- | --- | --- |
| `node:child_process` | `spawn` | 以独立进程组（POSIX）启动 Python 入口，三条 stdio 管道全开 |
| `./contract.js` | `engineResult`、`engineProgress`、`engineError`、`ENGINE_CONTRACT_VERSION` | 把引擎帧构造成版本化契约对象；契约版本为 `3` |
| `./process-tree.js` | `terminateProcessTree` | 超时/静默/取消/结果宽限后终止整棵子进程树；相关实现见 [执行输出与进程存活性支持](execution-output-and-process-liveness-support.md) |
| `lib\engine\python\entry.py` | `PROTOCOL_VERSION = 1`、`CONTRACT_VERSION = 3` | 协议对端；入口在导入任何 codewiki 模块前用 `_ProtocolOnly` 接管 `sys.stdout`，保证 stdout 只有协议行 |

两个版本号**独立演进**：`ENGINE_PROTOCOL_VERSION = 1` 管「JSON-lines 行长什么样」，`ENGINE_CONTRACT_VERSION = 3` 管「结果字段如何解释」。协议版本在 `hello` 帧中核对，契约版本写进每条归一后的结果对象。

## 跨进程协议

### 请求与响应帧

Node 侧写入 stdin 的请求是一行平铺 JSON（换行结束，随后关闭 stdin 表示开始干活）：

```json
{"requestId": "native-xxx", "action": "generate", "repoPath": "...", "docsDir": "..."}
```

`action` 仅允许 `doctor`、`generate`、`update`、`cancel` 四种。Python 入口 `handle_request` 以顶层平铺优先、嵌套 `payload` 兼容的方式读取附加字段，与这里发出的形状一致。

引擎向 stdout 输出的消息类型：

| `type` | 关键字段 | 本端处理 |
| --- | --- | --- |
| `hello` | `protocolVersion`、`engine` | 核对 `protocolVersion !== 1` 记 `protocol-version` 违规；不参与结果装配 |
| `progress` | `stage`、`percent`、`message`、`writtenCount` 等 | 经 `engineProgress(msg)` 归一后存入 `progress` 数组并实时通过 `onProgress` 推送；`stage` 未登记时构造抛错并记 `bad-shape` |
| `error` | `error` | 经 `engineError(msg.error ?? msg)` 归一后存入 `errors`；属于语义失败信号，不视为协议破坏，后面仍可到达 `result` |
| `result` | `result`（`EngineResult` 字段） | 经 `engineResult(msg.result ?? {})` 归一，是本次调用的**唯一语义裁决来源** |
| 其它 / 非法 JSON | — | 记 `bad-shape` 或 `not-json` 违规，不丢弃已收到的有效结果 |

### 六条协议不变量

以下不变量对应 `test-engine-client.mjs` 的断言，是正确处理「进程层退出码」与「语义结果」分离的关键：

1. **stdout 只承载 JSON-lines**：任何非 JSON 行记 `not-json` 违规，但**不丢弃**已经收到的结果。
2. **`requestId` 是唯一关联键**：每条消息（除 `hello`）必须带匹配的 `requestId`；缺失或不匹配记 `unknown-request`，绝不参与本次结果，哪怕全场只有一条消息也不靠猜。
3. **没有 `result` 消息即协议破坏**：即使退出码为 `0` 也判失败——区分 `engine-crashed`（非零退出）与 `engine-protocol`（零退出但缺 result）。
4. **退出码只表达进程层结果**：语义以 `result` 为准。退出码 `0` + 语义 `failed` 是失败；语义 `done` + 非零退出保留 `done` 并记 `nonzero-exit` 违规，提示查看 stderr。
5. **取消是终态**：取消之后到达的 `result` 记 `late-result` 并丢弃，不能被迟到的成功「洗白」。
6. **重复 `result` 先到者赢**：后到的记 `duplicate-result`（视为引擎 bug，而非本端结果变化）。

### 违规类型一览

`createProtocolReader` 产生的 `violations` 数组（每项 `{ kind, detail }`，`detail` 截断至 500 字符）与 `runEngine` 追加的违规共同组成返回结果的 `protocolViolations`：

| `kind` | 触发条件 | 来源 |
| --- | --- | --- |
| `not-json` | stdout 行（含 `end()` 时残留半行）无法 `JSON.parse` | reader |
| `bad-shape` | 非对象/数组、未知 `type`、进度或结果构造抛错 | reader |
| `protocol-version` | `hello.protocolVersion !== 1` | reader |
| `unknown-request` | `requestId` 缺失或不等于本次请求 | reader |
| `late-result` | `markCancelled()` 之后收到 `result` | reader |
| `duplicate-result` | 第二次收到 `result` | reader |
| `bad-result` | `engineResult()` 校验失败（如 `done` 带 blockers） | reader |
| `line-too-long` | 单行（或未终结缓冲）超过 `maxLineBytes`，跳过或丢弃 | reader |
| `engine-timeout` | 触发超时或静默卡死判定 | `runEngine` |
| `engine-cancelled` | 触发 `AbortSignal` 取消 | `runEngine` |
| `nonzero-exit` | 非主动终止且语义结果与非零退出码并存 | `runEngine` |

## 增量式协议读取器 `createProtocolReader`

`createProtocolReader({ requestId, maxLineBytes })` 是纯逻辑组件，不接触进程，可以按任意字节切片喂入 `push(chunk)`，因此能够精确模拟管道读写中的多行合并、半行截断与多字节 UTF-8 跨 chunk 边界。

```mermaid
flowchart TD
  A["push(chunk)<br/>Buffer.concat 追加到 buf"] --> B{"buf 中发现 0x0a?"}
  B -->|"是"| C["取出该行，检查长度上限"]
  C -->|"超过 maxLineBytes"| V1["violate('line-too-long') 并跳过"]
  C -->|"未超限"| D["handleLine(UTF-8 文本)"]
  D --> E{"类别"}
  E -->|"hello"| H["核对协议版本"]
  E -->|"progress"| P["engineProgress → progress[]，加入 fresh"]
  E -->|"error"| R1["engineError → errors[]"]
  E -->|"result"| G{"cancelled / resultSeen?"}
  G -->|"取消后"| V2["violate('late-result')"]
  G -->|"重复"| V3["violate('duplicate-result')"]
  G -->|"首次"| S["engineResult → result，resultSeen=true"]
  E -->|"其它"| V4["violate('bad-shape' / 'not-json' / 'unknown-request')"]
  B -->|"否"| F{"buf 超过 maxLineBytes?"}
  F -->|"是"| V5["violate('line-too-long') 并清空 buf"]
  F -->|"否"| Z["返回本次新增 progress 快照"]
  V1 --> B
  H --> B
  P --> B
  R1 --> B
  V2 --> B
  V3 --> B
  S --> B
  V4 --> B
  V5 --> Z
```

公开接口：

- `push(chunk)`：接受 `Buffer` 或 `string`，按行切分并返回**本次新解析的 progress 快照**数组，供实时回调按索引增量推送。
- `progress`（getter）：全量进度快照，只读。
- `hasResult`（getter）：是否已收到匹配 `requestId` 的 `result`，用于「结果已到但进程不退」的结果宽限判定。
- `markCancelled()`：进入取消态，此后 `result` 一律记为 `late-result`。
- `end()`：幂等收尾，把缓冲中残留的半行记 `not-json`，返回 `{ result, progress, errors, violations, cancelled, endedWithResult, ended }`。

默认单行上限 `DEFAULT_MAX_LINE_BYTES = 4 * 1024 * 1024`（4 MiB），用于防止引擎失控输出超长行耗尽内存；无论完整行还是无换行的残留缓冲都会受此限制。

## `runEngine` 执行流程

`runEngine(options)` 接受 `engine`（`{ command, args?, env?, cwd? }`）、`requestId`、`action`、`payload`、`cwd`、`env`、`timeoutMs`、`signal`、`onProgress`、`onLog`、`maxLineBytes`、`graceMs`、`resultGraceMs`、`silenceMs`。启动前校验 `requestId` 非空且 `action` 合法；`spawnPlan` 校验 `engine.command` 非空，并按 `{ ...process.env, ...engine.env, ...env }` 合并环境变量。`spawn` 使用 `stdio: ['pipe','pipe','pipe']`、`windowsHide: true`，在 POSIX 上设 `detached: true` 以获得独立进程组（Windows 上由 `terminateProcessTree` 走 `taskkill /T /F`）。

```mermaid
sequenceDiagram
  participant Caller as native-run.js / manifest.js
  participant C as client.js runEngine
  participant R as createProtocolReader
  participant Child as Python 引擎子进程
  participant T as process-tree.js

  Caller->>C: runEngine({requestId, action, engine, payload, signal})
  C->>R: createProtocolReader({requestId, maxLineBytes})
  C->>Child: spawn(command, args, detached) + 写一行请求 JSON 并 end(stdin)
  Child-->>C: stdout: hello(protocolVersion=1)
  loop 协议帧流
    Child-->>C: stdout chunk
    C->>R: push(chunk)
    R-->>C: 新增 progress 快照
    C-->>Caller: onProgress(p)（异常不吞）
    C->>C: markFrame()，hasResult 则 armResultGrace()
    Child-->>C: stderr chunk
    C-->>Caller: onLog({kind:'stderr', text})
  end
  alt 任一终止条件先触发
    C->>T: terminateProcessTree(pid, {graceMs})
    T-->>C: {ok, rootAlive, method}
  end
  C->>R: end()
  C-->>Caller: EngineResult + protocolViolations + stderrTail + exitCode/durationMs
```

### 六路终止条件的竞速

`runEngine` 用 `Promise.race([exited, timeout, silence, abort, spawnError, resultGrace])` 等待第一个终止事件，随后清理定时器并按分支收尾：

```mermaid
flowchart TD
  S["Promise.race 首个事件"] --> E1{"spawn-error?"}
  E1 -->|"是"| F1["failed / engine-missing"]
  E1 -->|"否"| E2{"timeout?"}
  E2 -->|"是"| K1["killTree('timeout') + 等 exit 最多 5s"]
  K1 --> W{"writtenCount > 0?"}
  W -->|"是"| P1["partial<br/>blocker=engine-timeout"]
  W -->|"否"| F2["failed / engine-timeout"]
  E2 -->|"否"| E3{"silence?"}
  E3 -->|"是"| K2["killTree('silence') + 等 exit 最多 5s"]
  K2 --> W2{"writtenCount > 0?"}
  W2 -->|"是"| P2["partial<br/>blocker=engine-timeout"]
  W2 -->|"否"| F3["failed / engine-timeout"]
  E3 -->|"否"| E4{"abort?"}
  E4 -->|"是"| K3["markCancelled + killTree('abort')"]
  K3 --> C1["cancelled<br/>blocker=cancelled"]
  E4 -->|"否"| E5{"result-grace?"}
  E5 -->|"是"| K4["killTree('result-grace')"]
  E5 -->|"否"| X["等 stdout end 最多 2s → reader.end()"]
  K4 --> X
  X --> V{"endedWithResult?"}
  V -->|"否"| F4{"exitCode !== 0?"}
  F4 -->|"是"| F5["failed / engine-crashed + stderr 提示"]
  F4 -->|"否"| F6["failed / engine-protocol + stderr 提示"]
  V -->|"是"| N{"未主动终止且 exitCode !== 0?"}
  N -->|"是"| D1["保留引擎 result + nonzero-exit 违规"]
  N -->|"否"| D2["直接返回引擎 result"]
```

各分支细节：

| 首个事件 | 终止动作 | 返回语义 | 附加违规 / 阻塞 |
| --- | --- | --- | --- |
| `spawn-error` | 无 | `failed`，`error.code = 'engine-missing'` | 含启动错误信息 |
| `timeout` | `killTree('timeout')` + 等待 `exit` 最多 5s | 取最后一条 progress 的 `writtenCount`：`> 0` → `partial`（保留已写文章、允许基线推进打破死循环）；否则 `failed` / `engine-timeout` | `engine-timeout` 违规；`partial` 带 `blocker.kind='engine-timeout'` |
| `silence` | `killTree('silence')` + 等待 `exit` 最多 5s | 与超时同口径：`writtenCount > 0` → `partial`，否则 `failed` / `engine-timeout`；文案点明「心跳也停了，判定引擎卡死」 | `engine-timeout` 违规（detail 为静默秒数） |
| `abort` | `reader.markCancelled()` + `killTree('abort')` + 等待 `exit` 最多 5s | `cancelled`，`stage` 与 `writtenCount` 只取已确认的最后一条 progress，绝不取迟到 `result` | `engine-cancelled` 违规；`blocker.kind='cancelled'`（用户取消） |
| `result-grace` | `killTree('result-grace')`，随后等 stdout 排空 | 按已收到的 `result` 收尾（不把确定成功的语义改判为超时/卡死） | 记 `result-grace` 日志 |
| `exit` / `spawn-error` 之外正常结束 | 无（或已由宽限终止） | 无 `result` → `failed`（`engine-crashed` 或 `engine-protocol`）；有 `result` → 原样返回引擎语义 | `stderrTail`（取末尾 4000 字符，崩溃消息内嵌末尾 1200 字符）；`nonzero-exit` 违规仅在**非主动终止**且退出码非零时追加 |

所有返回对象都经 `finish()` 统一补齐 `contractVersion`、`requestId`、`action`、`protocolViolations`、`exitCode`、`exitSignal`、`terminated`、`stderrTail`、`durationMs`、`startedAt`、`finishedAt`。`finish` 幂等，`fail(code, message, extraViolations)` 是构造 `failed` 结果的快捷路径。

### 为什么需要静默检测与结果宽限

这两项机制都源于真机事故，是理解本模块行为的关键：

- **静默检测**：默认总超时由 `native-run.js` 给出（180 分钟），单靠超时兜不住「进程还活着但已经空转」——僵死引擎会占满整个调度闸门，阻塞其它仓库。判据是「多久未收到任何协议帧」：默认 `DEFAULT_SILENCE_MS = Math.max(30_000, Number(process.env.DSH_CODEWIKI_ENGINE_SILENCE_MS) || 10 * 60 * 1000)`（环境变量 `DSH_CODEWIKI_ENGINE_SILENCE_MS` 可用于测试覆盖），检测间隔为 `silenceMs / 4` 并钳制在 1s–30s，且只在 `child.exitCode === null`（进程仍存活）时触发。`entry.py` 的 `_HEARTBEAT_SEC = 10.0` 会在长阶段定时补帧（代码注释仍保留早期 60s 心跳的历史说明），因此正常运行的引擎不会静默到 10 分钟；检查间隔内 `markFrame()` 在每次 stdout 帧到达时刷新。
- **结果宽限 `resultGraceMs`（默认 2000ms）**：当 `result` 已经到达，说明语义结果已经确定（产物写完）；但引擎可能卡在收尾线程、未关闭的管道或未退出的事件循环。若继续只等 `exit`，这轮确定成功的编译会被 10 分钟静默或 180 分钟超时误判为卡死/超时，进而按 `partial` 交付、基线不推进、下一轮重跑。因此 `reader.hasResult` 为真时启动一次性宽限计时器；宽限到期即杀进程树，并按**已经收到的 `result`** 收尾，绝不改判成超时。

### 进度回调的异常语义

`flushProgress()` 逐个调用 `onProgress(p)` 且**不吞异常**。上层 `native-run.js` 的 `onProgress` 在契约阶段名对不上时会当场抛错（属于编程错误）；若此处吞掉，就会变成「某一帧悄悄丢失、任务照样报成功」。异常从 stdout 的 `data` 事件冒出，由调用方 `try/catch` 收成 `engine-crashed`，避免留下半截状态。相比之下，`stderr` 的 `onLog` 与 `killTree` 内部的日志回调异常则被忽略，保证日志噪声不影响主流程。

## 关键参数

| 参数 / 常量 | 默认值 | 说明 |
| --- | --- | --- |
| `ENGINE_PROTOCOL_VERSION` | `1` | 与 `entry.py` 的 `PROTOCOL_VERSION` 对应，在 `hello` 帧核对 |
| `ENGINE_CONTRACT_VERSION` | `3` | 来自 `contract.js`，写入每条归一后的结果 |
| `engine` | 必填 | `{ command, args?, env?, cwd? }`；由 `native-run.js` 依据 `cordis.patch.yml` 的 `nativeEnginePython`、`nativeEngineEntry` 等配置派生 |
| `requestId` | 必填 | 协议关联键，全局唯一（如 `native-<timestamp>`、`native-<timestamp>-doctor`） |
| `action` | 必填 | `doctor` / `generate` / `update` / `cancel` |
| `payload` | `{}` | 平铺下发 `repoPath`、`docsDir`、`language`、`commitId`、`updateOptions` 等 |
| `timeoutMs` | `600000`（10 分钟，本层默认） | 实际生产调用由 `native-run.js` 传入 `DEFAULT_ENGINE_TIMEOUT_MS = 180 * 60 * 1000`（与 doctor 探测的 120000 上限区分） |
| `silenceMs` | `DEFAULT_SILENCE_MS`（10 分钟，下限 30s；`DSH_CODEWIKI_ENGINE_SILENCE_MS` 可覆盖） | 无协议帧即判定卡死 |
| `resultGraceMs` | `2000` | `result` 到达后等待进程自行退出的宽限 |
| `graceMs` | `3000` | 传给 `terminateProcessTree` 的 SIGTERM 宽限 |
| `maxLineBytes` | `4 * 1024 * 1024` | 单行与未终结缓冲上限 |

构建与部署侧的相关约束：`package.json` 声明 Node `>=24.9.0`、ESM (`"type": "module"`)，随包发布 `lib` 与 `tools/fsoft-engine/setup-env.sh`；`cordis.patch.yml` 中的 `nativeEngine`、`nativeEnginePython`、`nativeEngineEntry`、`nativeEngineTimeoutMs` 决定引擎命令与超时输入；Python 依赖环境需由 `tools/fsoft-engine/setup-env.sh` 以冻结快照 `--no-deps` 安装并通过 `pip check` 与 import 冒烟，相关背景见 [构建、部署与配置](build-deployment-configuration.md) 与 [fsoft 引擎工具链探针与环境](fsoft-engine-tooling-probes-and-environment.md)。

## 与其他模块的关系

- 父模块：[引擎调用与原生执行器](engine-invocation-and-native-runner.md)；同父兄弟模块：[引擎调用与原生执行器 · 原生编译编排](engine-invocation-and-native-runner-native-orchestration.md) 负责裁决链并在 `runNativeJob` 中注入 `runEngine`；[引擎执行编排](engine-execution-orchestration.md) 与 [执行输出与进程存活性支持](execution-output-and-process-liveness-support.md) 提供上层编排与 `terminateProcessTree`。
- 契约校验：[契约校验、质量门与校对](contract-validation-quality-gate-and-proofreading.md) 提供 `engineResult`、`engineProgress`、`engineError`、`validateEngineResult`，是本协议结果的字段与不变量定义处。
- 环境与探测：[清单、锁定与工作区快照](manifest-locking-and-workspace-snapshots.md) 的 `doctor` 会先以 `action='doctor'` 调用本模块探测引擎版本/Python 版本与 `pip check` 结果，再与 `engine-lock.json` 比对。
- 模型通道：[LLM 与 OpenAI 桥](llm-and-openai-bridges.md) 由 `native-run.js`（而非本模块）启动并注入占位 key 环境变量，供 Python 引擎经 loopback 回连。
- 协议对端：[引擎 Python 分析运行时](engine-python-analysis-runtime.md) 描述 `entry.py` 的 `_ProtocolOnly` 输出守卫、心跳线程与 `main` / `handle_request` 行为。
- 宿主调用链：[扩展宿主接口与任务控制](extension-host-interface-and-job-control.md) 所管理的任务最终经由 [原生编译编排](engine-invocation-and-native-runner-native-orchestration.md) 抵达本模块。
