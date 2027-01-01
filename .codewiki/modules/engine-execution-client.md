---
title: engine_execution_client：原生引擎执行客户端与跨语言协议适配
type: module
source_files:
  - lib/engine/client.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_production_workflow/Engine_orchestration_and_quality_control/engine_execution_and_bridges/engine_execution_client.md
---
# engine_execution_client：原生引擎执行客户端与跨语言协议适配

`lib/engine/client.js` 是插件中 **Node ↔ Python 唯一的跨语言边界**（迁移阶段 2 的薄适配层）。它以受管子进程方式启动 FSoft 原生引擎入口 `lib/engine/python/entry.py`，向 stdin 写入一行平铺 JSON 请求，从 stdout 增量读取 JSON-lines 协议帧，并把引擎消息归一成 `lib/engine/contract.js` 定义的 `EngineResult` / `EngineProgress` / `EngineError`。

设计上的关键约束是**职责边界故意收窄**：本模块只负责「进程 + 协议」，不实现图构建、聚类、文章写作（属于原生 Python 引擎），不读取凭证或连接模型（由 [llm_and_openai_bridges.md](llm-and-openai-bridges.md) 的 loopback 桥提供），也不写 `.codewiki/` 产物（由 [native_output_validation_and_quality.md](native-output-validation-and-quality.md) 下的质量门与落地器负责）。超时、取消、崩溃、协议破坏一律输出**可机读的失败**，而不是抛出模糊异常。

## 1. 在系统架构中的位置

```mermaid
flowchart TB
  subgraph HOST["宿主与作业调度"]
    IDX["index.js<br/>createJobService / startNativeRun / nativeEnginePlan"]
    NR["lib/engine/native-run.js<br/>runNativeJob 裁决链"]
    BR["lib/engine/llm-bridge.js<br/>startLlmBridge 模型桥"]
    PT["lib/engine/process-tree.js<br/>terminateProcessTree / isAlive"]
  end
  subgraph CLIENT["本模块：lib/engine/client.js"]
    RE["runEngine(options)"]
    PR["createProtocolReader(options)<br/>增量 JSON-lines 读取器"]
    SP["spawnPlan(engine, cwd, env)"]
    RACE["Promise.race 六路终止仲裁"]
  end
  subgraph CONTRACT["契约与下游"]
    CT["lib/engine/contract.js<br/>engineResult / engineProgress / engineError"]
    GATE["quality-gate.js / apply-plan.js<br/>质量门与产物落地"]
  end
  subgraph PY["Python 侧"]
    EP["lib/engine/python/entry.py<br/>main / emit_hello / emit_result / handle_request"]
    FS["FSoft CLIDocumentationGenerator"]
    HB["心跳线程 _HEARTBEAT_SEC = 10s"]
  end

  IDX -->|"engineFor 注入 command/args/env"| NR
  NR -->|"requestId + action + payload"| RE
  NR -->|"bridge.setStage / bridge.stats / close"| BR
  RE --> SP -->|"spawn detached"| EP
  RE --> PR
  RE --> RACE
  RACE -->|"killTree"| PT
  PT -->|"taskkill /T /F 或 SIGTERM→SIGKILL"| EP
  EP -->|"stdin 一行 JSON"| FS
  FS -->|"进度回调"| HB
  EP -->|"stdout: hello / progress / error / result"| PR
  EP -->|"stderr"| RE
  PR -->|"engineProgress / engineError / engineResult"| CT
  CT -->|"EngineResult"| RE
  RE -->|"归一结果 + protocolViolations + stderrTail"| NR
  NR --> GATE
```

`native-run.js` 通过依赖注入调用 `runEngine`（`deps.runEngine ?? realRunEngine`），测试可以替换成假实现而保持裁决链一致；生产路径的 `engine` 描述由 `index.js` 的 `nativeEnginePlan(channel, { requestId, bridge, model, clusterModel })` 生成：

```javascript
// index.js::nativeEnginePlan 产出的 engine 描述
{
  command: channel.python,
  args: [channel.entry],
  env: {
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    CODEWIKI_NO_KEYRING: '1',
    CODEWIKI_BASE_URL: bridge.url,
    CODEWIKI_API_KEY: bridge.placeholderKey,
    CODEWIKI_MAIN_MODEL: mainModel,
    CODEWIKI_CLUSTER_MODEL: clusterModel
  }
}
```

模型占位 key 只经进程环境变量传递，不落盘、不进日志；Python 入口侧因此绕开 `ConfigManager` 的凭证库读取。参见 [llm_and_openai_bridges.md](llm-and-openai-bridges.md) 与 [Native_workspace_analysis,_search,_and_validation_toolchain/Python_engine_runtime_and_analyzers.md](python-engine-runtime-and-analyzers.md)。

## 2. 核心 API

### 2.1 `runEngine(options)`

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `engine` | `{command, args?, env?, cwd?}` | 引擎启动描述，`command` 必填；经 `spawnPlan` 归一成 `spawn` 参数，环境变量按 `process.env < engine.env < options.env` 合并 |
| `requestId` | `string` | 必填，协议关联键；缺失直接抛错 |
| `action` | `'doctor' \| 'generate' \| 'update' \| 'cancel'` | 必填，非枚举值直接抛错 |
| `payload` | `object` | 动作附加字段（平铺发送：`{requestId, action, ...payload}`），例如 `repoPath`、`docsDir`、`language`、`commitId`、`updateOptions`、`requestLimit`、`emptyStreakLimit` |
| `cwd` / `env` | `string` / `object` | 子进程工作目录与附加环境变量 |
| `timeoutMs` | `number` | 默认 `600000`（10 分钟）；生产 `native-run.js` 传入 `DEFAULT_ENGINE_TIMEOUT_MS = 180 * 60 * 1000`（180 分钟），插件配置键为 `nativeEngineTimeoutMs`（见 `cordis.patch.yml`） |
| `silenceMs` | `number` | 静默判定阈值，默认 `DEFAULT_SILENCE_MS = max(30_000, Number(process.env.DSH_CODEWIKI_ENGINE_SILENCE_MS) \|\| 10 * 60 * 1000)` |
| `signal` | `AbortSignal` | 取消信号，来自 `JobService` 的 `nativeAborters` |
| `onProgress` | `(p) => void` | 增量进度回调；回调抛出的异常**不吞**，从 `data` 事件冒出后被上层收成 `engine-crashed` |
| `onLog` | `(e) => void` | 日志回调，收到 `{kind:'stderr'|'stdin'|'terminate'|'result-grace', ...}` 事件 |
| `maxLineBytes` | `number` | 单行上限，默认 `DEFAULT_MAX_LINE_BYTES = 4 * 1024 * 1024` |
| `graceMs` | `number` | `terminateProcessTree` 的 SIGTERM 宽限，默认 `3000` |
| `resultGraceMs` | `number` | 收到 `result` 后等待进程自行退出的宽限，默认 `DEFAULT_RESULT_GRACE_MS = 2000` |

返回值始终是一个经 `finish()` 包装的 `EngineResult` 对象（不会因子进程失败而 reject）：在契约字段之上附加 `contractVersion`、`requestId`、`action`、`protocolViolations`、`exitCode`、`exitSignal`、`terminated`、`stderrTail`（最多 4000 字符）、`durationMs`、`startedAt`、`finishedAt`。`finish()` 幂等，只执行最后一次收尾。

### 2.2 `createProtocolReader(options)`

纯逻辑的增量 JSON-lines 解析器，不碰进程，因此可以按字节切分喂入以模拟管道任意分片。

| 方法/属性 | 说明 |
| --- | --- |
| `push(chunk)` | 喂入 `Buffer` 或 `string`，按字节缓冲（多字节 UTF-8 跨 chunk 不会切坏）；返回本次新解析出的 `progress` 快照数组，供实时回调 |
| `progress` | 已解析进度快照只读数组，调用方按索引增量推送 |
| `hasResult` | 是否已收到匹配 `requestId` 的 `result` |
| `markCancelled()` | 声明进入取消态，此后到达的 `result` 一律记为 `late-result` 并丢弃 |
| `end()` | 收尾且幂等：把残留半行记为 `not-json` 违规，返回 `{result, progress, errors, violations, cancelled, endedWithResult, ended}` |

`ENGINE_PROTOCOL_VERSION = 1` 独立于 `ENGINE_CONTRACT_VERSION`（当前为 3）：前者管「行怎么长」，后者管「结果字段」。

## 3. JSON-lines 协议与不变量

### 3.1 消息流

```mermaid
sequenceDiagram
  autonumber
  participant N as runEngine (Node)
  participant P as entry.py (Python)
  participant F as FSoft 引擎
  N->>P: spawn(command, args, env, detached)
  P-->>N: stdout: {"type":"hello","protocolVersion":1,"engine":"fsoft-native"}
  N->>P: stdin 写入一行 JSON: {requestId, action, ...payload} 加换行，随后关闭 stdin (EOF)
  P->>F: handle_request 解析平铺 payload 并调用动作
  loop 长阶段心跳与进度
    F-->>P: update_stage / 心跳线程 (_HEARTBEAT_SEC=10s)
    P-->>N: stdout: {"type":"progress","requestId":rid,...}
    N->>N: reader.push → engineProgress → onProgress
  end
  opt 引擎主动报错
    P-->>N: stdout: {"type":"error","requestId":rid,"error":{...}}
    N->>N: errors.push(engineError(...))，不视为协议破坏
  end
  P-->>N: stdout: {"type":"result","requestId":rid,"result":EngineResult}
  N->>N: reader.hasResult → armResultGrace(2000ms)
  P-->>N: 进程自行退出 (exit)
  N->>N: stdout end → reader.end → finish(seen.result)
```

Python 侧 `entry.py` 在导入任何 `codewiki` 模块前就把 `sys.stdout` 换成 `_ProtocolOnly` 守卫对象：普通 `write`/`flush` 改道 stderr，只有 `emit()` 能写真实 stdout，从而避免 FSoft 的 `print`/`click.secho` 污染协议流。`emit()` 用 `_EMIT_LOCK` 串行化整行写出，防止心跳线程与主线程交错切碎 JSON 行。三条流统一 UTF-8（并给 `subprocess.Popen.__init__` 打 UTF-8 默认编码补丁），保证中文路径与中文错误信息在 Windows 上不至于乱码。

### 3.2 六条协议不变量

| # | 不变量 | 实现机制 |
| --- | --- | --- |
| 1 | stdout **只**是 JSON-lines；非 JSON 行记 `not-json` 违规，但不丢弃已收结果 | `handleLine` 的 `JSON.parse` catch 分支与 `end()` 的残留半行处理 |
| 2 | 每条消息必须带匹配的 `requestId`；不匹配记 `unknown-request`，绝不参与本次结果 | `id !== requestId` 分支；`hello` 例外，只校验 `protocolVersion` |
| 3 | 没有 `result` 消息 = 协议破坏，即使退出码是 0 也判失败 | `!seen.endedWithResult` 分支判 `engine-crashed` 或 `engine-protocol` |
| 4 | 退出码只表达**进程层**结果，语义以 `result` 为准 | 语义 failed + 退出码 0 仍失败；语义 done + 非零退出保留 done 并记 `nonzero-exit` 违规 |
| 5 | 取消后到达的 `result` 记 `late-result` 并丢弃，取消是终态 | `abort` 分支调用 `reader.markCancelled()` |
| 6 | 重复 `result` 先到的赢，后到的记为引擎 bug | `resultSeen` 判 `duplicate-result` |

### 3.3 违规类型（写入 `protocolViolations`）

`handleLine` 与 `push`/`end` 产生的违规：`not-json`、`bad-shape`、`protocol-version`、`unknown-request`、`bad-result`、`duplicate-result`、`late-result`、`line-too-long`。`runEngine` 追加的运行时违规：`engine-timeout`、`engine-cancelled`、`nonzero-exit`。每类违规的 `detail` 截断至 500 字符。

单行超限（默认 4 MiB）会在两个位置拦截：已终结的超长行跳过并记 `line-too-long`；未终结的超长残留直接清空缓冲，防止失控 stdout 吃尽内存。

## 4. 生命周期与终止仲裁

`runEngine` 把六路异步事件放进同一个 `Promise.race`，先到者决定本轮收尾方式：

```mermaid
flowchart TD
  START["runEngine 启动<br/>spawn detached 子进程 + 写请求行"] --> RACE["Promise.race 六路仲裁"]
  RACE --> E1["exited<br/>子进程 exit"]
  RACE --> E2["spawn-error<br/>ENOENT 等启动失败"]
  RACE --> E3["timeout<br/>timeoutMs 到期"]
  RACE --> E4["silence<br/>lastFrameAt 超过 silenceMs"]
  RACE --> E5["abort<br/>signal 取消"]
  RACE --> E6["result-grace<br/>result 已到但 2000ms 未退"]

  E2 --> F2["fail('engine-missing')"]
  E3 --> K1["killTree('timeout')"] --> W1{"writtenCount > 0?"}
  W1 -->|是| P1["partial + engine-timeout blocker"]
  W1 -->|否| F1["failed(engine-timeout)"]
  E4 --> K2["killTree('silence')"] --> W2{"writtenCount > 0?"}
  W2 -->|是| P2["partial + engine-timeout blocker"]
  W2 -->|否| F3["failed(engine-timeout)"]
  E5 --> C1["reader.markCancelled<br/>killTree('abort')"] --> C2["cancelled<br/>仅取已确认进度"]
  E6 --> K3["killTree('result-grace')"] --> DRAIN["等待 stdout end"]
  E1 --> DRAIN
  DRAIN --> HAS{"reader.end()<br/>endedWithResult?"}
  HAS -->|否| NORES{"exitCode !== 0?"}
  NORES -->|是| F4["failed(engine-crashed)<br/>message 带 stderrTail"]
  NORES -->|否| F5["failed(engine-protocol)<br/>message 带 stderrTail"]
  HAS -->|是| CHECK{"!terminated 且 exitCode !== 0?"}
  CHECK -->|是| V1["保留 seen.result<br/>追加 nonzero-exit 违规"]
  CHECK -->|否| V2["保留 seen.result"]
  V1 --> FINISH["finish(...) 统一补齐元数据"]
  V2 --> FINISH
  P1 --> FINISH
  P2 --> FINISH
  F1 --> FINISH
  F2 --> FINISH
  F3 --> FINISH
  F4 --> FINISH
  F5 --> FINISH
  C2 --> FINISH
```

### 4.1 六路竞速的设计要点

- **静默检测弥补总超时的盲区**：默认超时 180 分钟，僵死引擎（如真机 `job-mvubmj6v-1`，Python 主线程空转在 `_poll`，52 分钟 CPU 只涨 14 秒）会把串行闸门锁死整整 180 分钟。判据是「多久没收到**任何协议帧**」；`entry.py` 的 `_HEARTBEAT_SEC = 10s` 心跳保证健康引擎永不静默。`DEFAULT_SILENCE_MS` 相对心跳留 10 倍余量（默认 10 分钟，可用 `DSH_CODEWIKI_ENGINE_SILENCE_MS` 覆盖测试），检查周期为 `max(1000, min(30000, floor(silenceMs / 4)))`，且只在 `child.exitCode === null` 时判定。
- **超时/静默的 partial 抢救口径一致**：两者都从 `reader.progress.at(-1).writtenCount` 取已写篇数；`writtenCount > 0` 时构造 `outcome: 'partial'`、`stage` 取最后进度阶段（缺省 `'articles'`），带 `blockers: [{kind:'engine-timeout', detail}]` 与 `error`，从而允许已写文章入库与基线推进，打破「超时 → 白跑 → 再超时」的死循环；一篇未写则判 `failed`。两者的 `error.code` 统一为 `'engine-timeout'`，区别只在文案（静默给出「多少秒未收到任何协议帧（心跳也停了）」这一更明确的证据）。
- **结果宽限（result-grace）守护已确定的成功**：协议不变量 4 要求语义以 `result` 为准，但过去只等 `exit`，导致引擎发出 `result(done)` 后卡在收尾线程/未关闭 pipe 时，已写完的产物被 10 分钟静默或 180 分钟超时改判成 partial。`reader.hasResult` 一变真即 `armResultGrace()`（默认 2000ms），超时就 `killTree('result-grace')` 并按已收到的 `result` 收尾，绝不把确定结果改判为超时。
- **取消是终态**：`abort` 分支先 `reader.markCancelled()`，再 `killTree('abort')`，最后用 `reader.end()` 中已确认的 `progress.at(-1)` 决定 `stage` 与 `writtenCount`，追加 `protocolViolations: [{kind:'engine-cancelled', detail:'signal'}]` 与 `blockers: [{kind:'cancelled', detail:'用户取消'}]`。迟到的成功会被记为 `late-result`。
- **进程树终止策略**：`killTree` 调用 [native_process_execution.md](native-process-execution.md) 的 `terminateProcessTree(child.pid, {graceMs, onLog})`。`spawn` 在 POSIX 上设 `detached: true` 形成独立进程组，先 `SIGTERM -pid`、宽限后 `SIGKILL -pid`；Windows 走 `taskkill /T /F /PID`。终止后等待 `exited` 最多 5 秒，且凡 `terminated === true` 都不再追加 `nonzero-exit` 违规，以免主动杀进程的退出码污染已明确的结果。
- **stderr 尾部入 message**：崩溃分支把 `tail(stderrBuf, 1200)` 拼进失败 message，并作为 `stderrTail`（默认尾部 4000 字符）随结果返回，使崩溃现场可机读、无需人工翻日志。
- **进度回调不吞异常**：`flushProgress()` 直接调用 `onProgress(p)`；`native-run.js` 在阶段名不在 `ENGINE_STAGES` 时会当场抛错（编程错误），若在此吞掉会让丢帧伪装成成功。异常从 `stdout` 的 `data` 事件冒出，由上层 `try/catch` 收成 `engine-crashed`。`onLog` 的异常则被忽略，日志失败不影响主流程。

## 5. 错误码与结果契约联动

本模块产出的 `error.code` 与 `blockers[].kind` 均取自 [engine_result_contract_and_quality_gate.md](engine-result-contract-and-quality-gate.md) 所述契约枚举：

| 场景 | `error.code` | `outcome` | `blockers[].kind` |
| --- | --- | --- | --- |
| `spawnPlan` 非法 / `spawn` 抛错 / `spawn-error` | `engine-missing` | `failed` | — |
| 超时且 `writtenCount > 0` | `engine-timeout` | `partial` | `engine-timeout` |
| 超时且 `writtenCount === 0` | `engine-timeout` | `failed` | — |
| 静默且 `writtenCount > 0` | `engine-timeout` | `partial` | `engine-timeout` |
| 静默且 `writtenCount === 0` | `engine-timeout` | `failed` | — |
| `AbortSignal` 取消 | — | `cancelled` | `cancelled` |
| 无 `result` 且退出码非 0 | `engine-crashed` | `failed` | — |
| 无 `result` 且退出码为 0 | `engine-protocol` | `failed` | — |

`engineResult()` 与 `validateEngineResult()` 双重保证语义硬不变量：`done` 不许带 `blockers`、`partial` 必须带至少一条 `blockers`、`failed` 必须带 `error`、`cancelled` 可带 blockers 说明已写部分。本模块所有输出都经 `engineResult` / `engineError` 构造，因此 partial 分支必须显式提供 `blockers`，否则会在构造阶段就抛错。

`runEngine` 返回的 `EngineResult` 随后进入 `native-run.js` 的裁决链：引擎 `cancelled` → 直接 `settle({outcome:'cancelled'})`；引擎 `failed` → 继承 `result.error`；`done`/`partial` 再接受质量门（`quality-gate.js`）与落地器（`apply-plan.js`）的裁决，**引擎的 done 不能替代质量门，落地器 partial/failed 也不能被提升成 done**。详见 [native_output_validation_and_quality.md](native-output-validation-and-quality.md)。

## 6. 构建、环境与运行配置

- `package.json` 声明 `engines.node >= 24.9.0`、ESM（`"type": "module"`），产物包含 `lib` 与 `tools/fsoft-engine/setup-env.sh`，默认通道为需要本机 Python 3.10+ 闭合 venv 的 FSoft 引擎。
- `cordis.patch.yml` 中 `nativeEngine`（默认 true）、`nativeEnginePython`（留空取 `DSH_CODEWIKI_PYTHON` 再取 `python`）、`nativeEngineEntry`（默认 `lib/engine/python/entry.py`）、`nativeEngineTimeoutMs`（默认 180 分钟）决定 `nativeChannelFor()` 返回的通道快照；环境不闭合时由 `manifest.js` 的 `doctor` 以 `engine-deps` 明确失败，不进入引擎进程。参见 [workspace_manifest_and_documentation_state.md](workspace-manifest-and-documentation-state.md) 与 [Build,_packaging_and_configuration.md](build-packaging-and-configuration.md)。
- `tools/fsoft-engine/setup-env.sh` 在仓库外创建独立 venv：以 `--no-deps -c constraints.txt -r locked-requirements.txt` 复制已解析快照（避免 `ResolutionImpossible`）、editable 安装引擎本体、`pip check` 验证依赖闭合、预下载 tree-sitter-language-pack grammar、做 import 冒烟。它保证了 `client.js` 启动的解释器处于可信环境，也是 `doctor` 自检的依据。
- 环境变量：`DSH_CODEWIKI_ENGINE_SILENCE_MS` 覆盖静默阈值（测试用）；`CODEWIKI_BASE_URL` / `CODEWIKI_API_KEY` / `CODEWIKI_MAIN_MODEL` / `CODEWIKI_CLUSTER_MODEL` 由 `nativeEnginePlan` 注入，供引擎直连 loopback 模型桥；`PYTHONIOENCODING=utf-8`、`PYTHONUTF8=1`、`CODEWIKI_NO_KEYRING=1` 保证编码与凭证隔离。

## 7. 与其他模块的关系

| 关联模块 | 交互 |
| --- | --- |
| [Extension_entry_point_and_job_controls.md](extension-entry-point-and-job-controls.md) | `JobService` 通过 `nativeAborters` 下发取消、通过 `onProgress`/`onLog` 记录阶段与引擎日志、收割 `EngineResult` 决定终态 |
| [native_process_execution.md](native-process-execution.md) | `terminateProcessTree` 与 `isAlive` 提供跨平台进程树终止与存活判定 |
| [llm_and_openai_bridges.md](llm-and-openai-bridges.md) | 提供 `CODEWIKI_BASE_URL` 指向的本地模型桥；`native-run.js` 在 `onProgress` 中调用 `bridge.setStage(p.stage)` 选择分阶段推理档位 |
| [engine_result_contract_and_quality_gate.md](engine-result-contract-and-quality-gate.md) | 提供 `engineResult`/`engineProgress`/`engineError` 归一化与结果校验 |
| [Native_workspace_analysis,_search,_and_validation_toolchain/Python_engine_runtime_and_analyzers.md](python-engine-runtime-and-analyzers.md) | `entry.py` 与 `channel_breaker.py`、`stage_map.py` 构成 Python 侧协议生产端 |

## 8. 排障指引

1. **看到 `engine-protocol` 且 stderr 有人类可读日志**：优先检查 `protocolViolations` 中的 `not-json` / `line-too-long`，通常是日志误写 stdout 或单行超 4 MiB；`entry.py` 的 `_ProtocolOnly` 已兜住常规 `print`，此类违规多来自假引擎或外部入口。
2. **看到 `engine-missing`**：解释器/入口路径不存在或 `spawn` 失败（`ENOENT`），检查 `nativeEnginePython` / `DSH_CODEWIKI_PYTHON` 与 `setup-env.sh` 产出的 venv；这是环境层问题，不是引擎崩溃。
3. **看到 `engine-timeout` 且 `partial`**：查 `writtenCount` 与 `stderrTail`；若 `writtenCount > 0`，已写文章受 partial 路径保护，可直接重跑核对增量。
4. **看到 `silence` 判定**：查 `protocolViolations` 与引擎心跳；默认 10 分钟无任何协议帧即认定卡死，`DSH_CODEWIKI_ENGINE_SILENCE_MS` 仅建议测试环境覆盖。
5. **语义 `done` 但 `nonzero-exit` 违规**：按协议不变量 4 保留 `done`，但需查看 `exitCode` 与 `stderrTail` 排查引擎收尾异常。
6. **取消后仍收到 `late-result`**：属预期防御行为；取消是终态，结果已按 `late-result` 丢弃，不会洗白已取消状态。
