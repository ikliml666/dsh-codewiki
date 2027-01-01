---
title: 引擎结果契约与校验
type: module
source_files:
  - lib/engine/contract.js
tags: []
generated_by: fsoft-native
fsoft_page: Wiki_generation_and_quality_engine/Engine_orchestration_and_execution/Engine_result_contract_validation.md
---
# 引擎结果契约与校验

本模块是 FSoft 原生引擎跨进程边界的**纯数据契约层**，核心文件为 `lib\engine\contract.js`，对外导出 `normalizeBlocker`、`validateEngineResult`（以及 `engineResult`、`engineProgress`、`engineError` 与全部枚举常量）。

迁移到原生引擎后，Node 侧不再自行计算依赖图、聚类与增量，一切事实都来自 Python 引擎的一次 `result` 返回。若这条边界含糊，每个消费方（JobService 终态判定、侧边栏面板、cw 基线、自动提交、降级提醒）都会各自猜测「引擎到底成功了没有」，由此产生过 0.14.0 那类缺陷：**1 篇成功 + 19 篇失败仍报 `done`**。因此契约把三件事固定下来：

- **EngineResult**：一次 `generate` / `update` 的完整结果（版本化、可构造、可校验）；
- **EngineProgress**：推进中的阶段与计数快照（面板与 tick 共用）；
- **EngineError**：可机读的失败事实，`code` 决定重试语义，`message` 只给人看。

`contract.js` 只做纯数据归一与校验，不碰文件、不碰进程、不碰模型，以便被 TDD 钉死。它是 [Engine_orchestration_and_execution](engine-orchestration-and-execution.md) 执行层中最靠内、被引用最广的一层：协议客户端、原生编排、质量门与落地器都围绕它的枚举与不变量对话。

## 契约版本与枚举词表

`ENGINE_CONTRACT_VERSION = 3`（0.17.38 时为 `ENGINE_STAGES` 补登 `'proofread'`）。阶段枚举是契约的一部分——改它就必须升版本，否则「同一份结果按哪个版本解释」无从谈起。

| 常量 | 值 | 语义与演进约束 |
| --- | --- | --- |
| `ENGINE_CONTRACT_VERSION` | `3` | 所有构造结果都写入 `contractVersion`；`validateEngineResult` 要求严格相等 |
| `ENGINE_STAGES` | `env`、`graph`、`cluster`、`articles`、`proofread`、`validate`、`index`、`baseline`、`commit` | 顺序即推进顺序：`env` 在最前（解释器/venv/依赖锁定），`commit` 在最后（自动提交）；面板步骤条、`job.stage` 映射、取消检查点均按此对齐 |
| `TERMINAL_OUTCOMES` | `done`、`partial`、`failed`、`cancelled` | 冻结数组；`done` = 完整成功，`partial` = 部分完成，`failed` = 失败，`cancelled` = 用户取消 |
| `UPDATE_OUTCOMES` | `incremental`、`no_change`、`full_fallback`、`detector_failure` | 阶段 5 引入的引擎自报**增量结局**，来自 FSoft `update_record.json:outcome`；它不是终态，而是「这一轮究竟是组件级增量、无变化，还是引擎自己退了全量」；非 update 轮为 `null` |
| `BLOCKER_KINDS` | `article-failed`、`article-missing`、`unmapped-change`、`unmapped-page`、`quality-gate`、`index-failed`、`baseline-failed`、`commit-failed`、`engine-error`、`cancelled`、`incremental-fallback`、`engine-timeout`、`model-channel-tripped` | 机读、稳定、可被终态判定与面板文案共用；**只允许追加，不允许改名**（消费者按 `kind` 分派） |
| `ENGINE_ERROR_CODES` | `engine-missing`、`engine-deps`、`engine-timeout`、`engine-cancelled`、`engine-crashed`、`engine-protocol`、`engine-model`、`engine-output`、`engine-unknown` | 可机读失败码；未登记码归一为 `engine-unknown` 并保留原文于 `rawCode` |
| `RETRYABLE_CODES` | `engine-timeout`、`engine-model`、`engine-unknown` | 仅这三种错误码视为可重试（同一输入再来一次可能成功），其余为确定性失败 |

几个关键枚举的补充语义：

- **`proofread` 必须在 `ENGINE_STAGES` 内**：`engineProgress` 对未知 `stage` 直接抛错。0.17.32 的「校对格子不亮」正是因为进度帧使用了 `'proofread'` 而表里漏登记，构造抛错被 `catch` 吞掉后，面板上这一步永远不亮。
- **`updateOutcome` 必须严格校验**：`full_fallback` / `detector_failure` 意味着引擎**没有**真正做增量，哪怕产物看着完整，基线也不能推进——否则下一轮起点被抬到「其实没消化」的位置，这批变化永久丢失。写入未登记字符串（例如引擎升级后改名）必须抛错，而不是当成「不认识 → 忽略」。
- **`engine-timeout` 与 `model-channel-tripped` 必须是独立的 `BLOCKER_KINDS`**：`client.js` 在「超时但已写出文章」时判 `partial` 并附 `kind: 'engine-timeout'` 的 blocker；此前未登记导致 `normalizeBlocker` 静默降级为 `engine-error`，「超时被救回」的事实从终态与面板消失。模型通道熔断（`ChannelBreaker`）与崩溃的处置动作完全不同（查额度而非查引擎），混成一类会让人修错地方。
- **`incremental-fallback` 不是失败**：产物照写、基线不推进，下一轮仍从旧基线重新算出这批变化（不丢、不重复消费）。

## 语义硬不变量

由 `engineResult` 与 `validateEngineResult` 双重保证，构造端抛错、校验端返回逐条错误：

```mermaid
flowchart TD
  A["engineResult(input)"] --> B{"outcome ∈ TERMINAL_OUTCOMES?"}
  B -->|"否"| X["抛错：outcome 非法"]
  B -->|"是"| C{"outcome = done 且 blockers 非空?"}
  C -->|"是"| X2["抛错：done 不许带 blockers"]
  C -->|"否"| D{"outcome = partial 且 blockers 为空?"}
  D -->|"是"| X3["抛错：partial 必须带 blockers"]
  D -->|"否"| E{"outcome = failed 且无 error?"}
  E -->|"是"| X4["抛错：failed 必须带 error"]
  E -->|"否"| F{"updateOutcome 非空且未登记?"}
  F -->|"是"| X5["抛错：updateOutcome 未登记"]
  F -->|"否"| G["归一字段并返回 EngineResult"]
```

| 不变量 | 构造端 `engineResult` | 校验端 `validateEngineResult` |
| --- | --- | --- |
| `outcome` 合法 | 抛错 | `errors.push('outcome 非法')` |
| `done` 不许带 `blockers` | 抛错（自相矛盾） | `errors.push('outcome=done 却带 blockers')` |
| `partial` 必须带至少一条 `blockers` | 抛错（否则伪装成功） | `errors.push('outcome=partial 却没有 blockers')` |
| `failed` 必须带 `error` | 抛错 | `errors.push('outcome=failed 却缺 error')` |
| `updateOutcome` 只能是登记枚举或 `null`/缺省 | 抛错 | `errors.push('updateOutcome 未登记')` |
| `contractVersion === 3` | 自动写入 | 不匹配记错 |
| 计数非负有限数 | `num()` 归一为 `0` | 逐字段校验非负数 |

`cancelled` 可带 `blockers` 说明已写成的部分，这是它与 `done` 的关键差别。

## 架构与组件关系

```mermaid
flowchart TB
  subgraph Py["Python 引擎侧（Fsoft_Engine_Python_runtime.md）"]
    ENTRY["entry.py::main / _done_result / _counts_of<br/>contractVersion = 3"]
    BRK["ChannelBreaker<br/>空产出熔断"]
  end
  subgraph Client["协议客户端（Engine_execution_client_and_process_lifecycle_protocol_client.md）"]
    RD["createProtocolReader<br/>engineProgress / engineError / engineResult"]
    RE["runEngine<br/>超时/静默/取消/崩溃归一"]
  end
  subgraph Contract["纯数据契约层（本模块）"]
    ENUMS["枚举：ENGINE_CONTRACT_VERSION / ENGINE_STAGES<br/>TERMINAL_OUTCOMES / UPDATE_OUTCOMES<br/>BLOCKER_KINDS / ENGINE_ERROR_CODES"]
    CTOR["构造器：engineResult / engineProgress / engineError<br/>normalizeBlocker / normalizeUsage / normalizeChecks"]
    VAL["validateEngineResult<br/>反序列化边界校验"]
  end
  subgraph Consumers["消费方"]
    NR["native-run.js::settle<br/>严格终态合成"]
    GATE["quality-gate.js::toContractBlockers<br/>质量门问题转契约 kind"]
    APPLY["apply-plan.js<br/>落地问题与 blockers"]
    JOB["index.js / JobService 与面板<br/>终态判定、步骤条、降级提醒"]
  end

  ENTRY -->|"stdout result / progress / error 帧"| RD
  ENTRY --> BRK
  BRK -.->|"model-channel-tripped"| CTOR
  RD --> CTOR
  RE --> CTOR
  ENUMS --> CTOR
  ENUMS --> VAL
  CTOR -->|"EngineResult / EngineProgress / EngineError"| RE
  CTOR --> NR
  CTOR --> RD
  GATE -->|"契约 kind"| NR
  APPLY -->|"落地事实"| NR
  NR -->|"EngineResult 写盘/回传"| JOB
  VAL -.->|"磁盘残留 / 旧版本对象"| JOB
```

协议版本与契约版本**相互独立**：`ENGINE_PROTOCOL_VERSION = 1`（`lib\engine\client.js`）管「stdout 的一行长什么样」（`hello` / `progress` / `error` / `result`、`requestId` 关联）；`ENGINE_CONTRACT_VERSION = 3` 管「结果字段如何解释」。二者独立演进，协议违规记入 `protocolViolations` 而不改变语义结果。详见 [Engine_execution_client_and_process_lifecycle_protocol_client.md](engine-execution-client-and-process-lifecycle-protocol-client.md)。

## 构造器与归一规则

### `engineResult(input)` — 一次编译的完整结果

非法输入**抛错而不是静默归一**，契约破坏必须响。归一细节：

- `outcome`：必须是 `TERMINAL_OUTCOMES` 之一，否则抛错。
- `blockers`：数组逐项经 `normalizeBlocker` 归一；未知 `kind` 归为 `'engine-error'`，`detail` 截断到 2000 字符，可选 `target` / `source` 转字符串。
- `error`：传入时经 `engineError` 归一，否则为 `null`。
- `stage`：必须是 `ENGINE_STAGES` 之一，否则为 `null`（引擎侧阶段终态，面板据此解释「停在哪一步」）。
- `writtenCount` / `failedCount` / `keptCount` / `removedCount` / `unmappedCount` / `rawTreeFiles`：经 `num()` 处理，仅接受有限正数，其余归 `0`。
- `checks`：`doctor` 自检明细，经 `normalizeChecks` 归一——`name` 必为非空字符串（截断 120）、`ok` 必须严格 `=== true`（字符串 `'true'` 不算过）、`detail` 截断 2000；非法项丢弃而不抛错（`checks` 是诊断信息，不能因格式错误让整个 doctor 失败）。**只有 doctor 会填 `checks`，其它动作恒为空数组**，消费方须按「空 = 该动作没有自检」理解，而非「全部检查失败」。
- `updateOutcome`：`null` 表示非 update 轮；给了值就必须是 `UPDATE_OUTCOMES` 之一。
- `usage`：经 `normalizeUsage` 归一为 `{ inputTokens, outputTokens, cachedTokens, requests }`，各字段非负。
- `engine`：`{ version, commit, python, deps: { ok, summary } }`；`deps.ok` 严格 `=== true`，`summary` 截断 2000（成功时也要带 `ok + pip check` 证据，doctor 的价值是「说出能不能信这个环境」）。
- `artifacts`：`{ docsDir, rawTreeDir, updateRecord, rawTree, rawTreeFiles }`。其中 `rawTreeDir` 是引擎自报的原始树指针（FSoft 只给 `module_tree.json` 一个文件），而 `rawTree` 是插件在**消费之前**留下的整棵原始 docs 树快照——两者是不同概念，不可混用。
- `startedAt` / `finishedAt`：有值则转字符串，否则 `null`。

### `engineProgress(input)` — 推进中的快照

- `stage` 必填且必须属于 `ENGINE_STAGES`，否则抛错（这是 0.17.32 缺陷能当场暴露的关键）。
- `percent` 为有限数时四舍五入并夹在 `[0, 100]`，否则 `0`。
- 返回 `{ contractVersion, stage, percent, message, writtenCount, failedCount, totalCount, pagesWritten?, detail?, usage, at }`。字段只增不减，旧 job 缺字段按 `0` / `null` 解释；`pagesWritten` 与 `detail` 在没有值时省略。

### `engineError(input)` — 可机读失败事实

- `code` 属于 `ENGINE_ERROR_CODES` 时保留，否则归一为 `'engine-unknown'` 并把原始 `rawCode` 截断到 200 保留在 `rawCode` 字段，便于排障而不污染机读语义。
- `message` 截断 4000；`stage` 必须属于 `ENGINE_STAGES` 否则为 `null`；`retryable = RETRYABLE_CODES.has(code)`。
- `code` 决定重试语义，`message` 只给人看。例如 `engine-missing` / `engine-deps` 属确定性失败，不该重试；`engine-timeout` / `engine-model` / `engine-unknown` 可重试。

### `normalizeBlocker(b)` 与 `validateEngineResult(value)`

`normalizeBlocker` 是 `engineResult` 内部使用的归一函数：未知 `kind` 降级为 `'engine-error'`，`detail` 截断 2000，可选 `target` / `source` 转字符串。

`validateEngineResult` 用于**反序列化边界**（磁盘残留、旧版本对象、外部输入）：不抛错、不归一，返回 `{ ok, errors }` 逐条列出问题。它检查：

1. `value` 必须是非数组对象；
2. `contractVersion` 严格等于 `ENGINE_CONTRACT_VERSION`；
3. `outcome` 合法，且 `done`/`partial` 与 `blockers` 的组合自洽；
4. 五个计数字段在存在时必须是非负有限数；
5. `blockers` 在存在时必须是数组，每项为对象且 `kind` 属于 `BLOCKER_KINDS`；
6. `outcome === 'failed'` 时 `error` 必须是对象；
7. `updateOutcome` 为 `null`/缺省合法，一旦给值必须在 `UPDATE_OUTCOME_SET` 内。

注意两者的职责差异：构造器负责「从引擎消息建立可信事实」，校验器负责「检查可能来自外部/旧版本/磁盘的对象是否可信」。校验器不检查 `stage`、`error.code` 或 `checks` 的合法性——这些由构造器在写入时保证。

## 数据流与时序

```mermaid
sequenceDiagram
  participant PY as entry.py + FSoft
  participant RD as createProtocolReader
  participant RE as runEngine
  participant CT as contract.js
  participant NR as native-run.js::settle
  participant VAL as validateEngineResult
  participant UI as JobService / 面板

  PY->>RD: stdout {"type":"progress","stage":"proofread","percent":88}
  RD->>CT: engineProgress(msg)
  CT-->>RD: EngineProgress 或抛错记 bad-shape
  RD-->>RE: onProgress(p)
  RE-->>NR: 实时进度（同步 bridge.setStage）
  PY->>RD: stdout {"type":"result","result":{...}}
  RD->>CT: engineResult(msg.result)
  CT-->>RD: EngineResult 或抛错记 bad-result
  RD-->>RE: seen.result + protocolViolations
  RE-->>NR: EngineResult + 进程元数据
  NR->>CT: engineResult(base) 严格终态合成
  CT-->>NR: 合法 EngineResult
  NR-->>UI: 终态 + blockers + updateOutcome + 基线事实
  UI->>VAL: 读取磁盘残留/旧 job 结果
  VAL-->>UI: { ok, errors }
```

典型的生产者—消费者映射：

| 来源 | 产出 | 契约用途 |
| --- | --- | --- |
| `lib\engine\python\entry.py::_done_result` / `_counts_of` | `contractVersion: 3`、`outcome: 'done'`、`updateOutcome`、`keptCount`/`removedCount`/`unmappedCount`、`engine.deps`、`artifacts.stateFiles` | 引擎自报事实；`_counts_of` 从 `UpdateRecord` 的 `verdicts`/`pages_removed`/`repair.orphans` 取真实计数，避免把「评估 30 页全 no-op」记成「一页没动」 |
| `lib\engine\client.js::runEngine` | `fail(code, message)` → `engineResult({ outcome:'failed', error: engineError({ code, message }) })`；超时/静默且 `writtenCount > 0` → `partial` + `engine-timeout` blocker；取消 → `cancelled` + `cancelled` blocker | 把进程层事故翻译成可机读终态；所有分支经 `finish()` 补齐 `contractVersion`、`requestId`、`action`、`protocolViolations`、`exitCode`、`terminated`、`stderrTail` 等元数据 |
| `lib\engine\quality-gate.js::toContractBlockers` | 把质量门 `report.blockers` 映射为 `BLOCKER_KINDS` 中的 kind，并附 `[kind/scope]` 前缀、`source`/`target` | 保证真实质量门拦下的死链/空正文不会在终态里消失，且与注入的假 gate 走同一个转换器 |
| `lib\engine\apply-plan.js::applyNativeOutput` | `problems` → `blockers`（`toApplyBlockers`），`outcome` 由 `done` 降级为 `partial`/`failed` | 落地器不许把 `partial` 洗成 `done`；提交未成立时终态绝不 `done` |
| `lib\engine\native-run.js::settle` | 统一出口调用 `engineResult(base)`，硬不变量生效；`finalOutcome` 取 `weakest(weakest(engineOutcome, gateOutcome), applyOutcome)` | 「最弱一环说了算」；`done` 若带 blockers 降级为 `partial`，`partial` 无 blockers 时补 `quality-gate` blocker |

## 与基线、面板和系统其他部分的关系

契约不仅描述「引擎成功没有」，还直接决定**基线能否推进**与**面板显示什么**：

- `baselineEligible`（质量门许可）与 `baselineAdvanced`（落地器 `cw meta update` 成功事实）是两个独立字段，分别来自 `gateNativeOutput` 与 `applyNativeOutput`，`native-run.js::settle` 不拿产物数量去猜许可。`updateOutcome === 'full_fallback'` / `'detector_failure'` 时即便产物完整，基线也不得推进。
- `ENGINE_STAGES` 决定面板步骤条与 `job.stage` 映射；`BLOCKER_KINDS` 决定降级提醒文案；`ENGINE_ERROR_CODES.retryable` 决定重试语义。
- 终态落盘后，下游读取磁盘残留或旧版本 job 结果时经 `validateEngineResult` 复核，防止损坏/版本错配的对象被当作可信事实。

| 相关模块 | 交互点 |
| --- | --- |
| [Engine_execution_client_and_process_lifecycle.md](engine-execution-client-and-process-lifecycle.md) | `runEngine` 用 `engineResult` / `engineProgress` / `engineError` 归一化全部协议帧与进程异常 |
| [Engine_execution_client_and_process_lifecycle_protocol_client.md](engine-execution-client-and-process-lifecycle-protocol-client.md) | `createProtocolReader` 把 `bad-result` / `bad-shape` 记入 `protocolViolations`；协议版本 1 与契约版本 3 分工 |
| [Engine_execution_client_and_process_lifecycle_native_orchestration.md](engine-execution-client-and-process-lifecycle-native-orchestration.md) | `runNativeJob::settle` 以 `engineResult` 作为唯一终态出口，`toContractBlockers` 汇总门/落地器阻塞原因 |
| [Engine_plan_application_and_output_selection.md](engine-plan-application-and-output-selection.md) | `applyNativeOutput` 的 `problems`/`blockers` 与 `outcome` 参与最弱一环裁决 |
| [Engine_documentation_quality_and_mapping.md](engine-documentation-quality-and-mapping.md) | `gateNativeOutput` 的 `writable` / `baselineEligible` / `blockers` 经 `toContractBlockers` 进入契约 |
| [Fsoft_Engine_Python_runtime.md](fsoft-engine-python-runtime.md) | `entry.py` 的 `PROTOCOL_VERSION = 1`、`CONTRACT_VERSION = 3` 与 `_done_result` / `_counts_of` / `ChannelBreaker` |
| [Engine_manifest,_native_state,_and_workspace_snapshots.md](engine-manifest-native-state-and-workspace-snapshots.md) | `doctor` 的 `checks` 与 `engine.deps` 证据、受管状态与 `updateOutcome` 的基线语义 |
| [Extension_command_and_job_entrypoints.md](extension-command-and-job-entrypoints.md)、[Codewiki_UI_panel.md](codewiki-ui-panel.md) | 终态判定、取消检查点、步骤条与降级提醒消费 `outcome` / `stage` / `blockers` / `error.code` |
| [Shared_platform_and_wiki_domain_foundation.md](shared-platform-and-wiki-domain-foundation.md) | `lib\update-record.js::isTerminalStage` 等状态辅助与 `tools/fsoft-engine/setup-env.sh` 的环境闭合前提 |

## 构建、配置与运行环境依赖

`lib\engine\contract.js` 本身无外部依赖，纯 ESM 模块。相关运行环境由 [Build,_patch,_manifest_and_environment_configuration.md](build-patch-manifest-and-environment-configuration.md) 说明：

- `package.json`：`"type": "module"`、`engines.node >= 24.9.0`、`engines.dsh >= 0.2.0-rc.0 <0.5.0-0`，`files` 包含 `lib`，因此契约随包分发。
- `cordis.patch.yml`：`codewiki` 命名空间中的 `nativeEngine`（默认 `true`）、`nativeEnginePython`、`nativeEngineEntry`（默认 `lib/engine/python/entry.py`）、`nativeEngineTimeoutMs`（默认 180 分钟）；环境不闭合时以 `engine-deps` 明确失败，对应 `ENGINE_ERROR_CODES` 中的确定性失败码。
- `tools/fsoft-engine/setup-env.sh`：用冻结清单建闭合 venv 并 `pip check`，这是 `doctor` 的 `engine.deps.ok` 与 `checks` 能够给出可信证据的物理前提。

## 排障要点

| 现象 | 契约层的检查方向 |
| --- | --- |
| 面板某阶段步骤条永不点亮 | 检查该阶段名是否在 `ENGINE_STAGES` 中；`engineProgress` 对未知 `stage` 抛错，异常被吞会造成「帧悄悄丢失」（0.17.32 的 `'proofread'`） |
| 超时后终态只显示泛泛的引擎错误 | 检查 `BLOCKER_KINDS` 是否登记了 `'engine-timeout'`；缺失会让 `normalizeBlocker` 静默降级成 `'engine-error'` |
| `outcome=done` 却有阻塞项，或 `partial` 无阻塞项 | 构造端会直接抛错；消费者捕获后应视为接线 bug，而不是继续按成功处理 |
| 引擎报 `full_fallback` 却像正常增量一样推进了基线 | 检查 `updateOutcome` 是否在结果中传递且通过 `validateEngineResult`；未登记值必须抛错而非忽略 |
| 失败后重试无意义 | 查看 `engineError.code` 与 `retryable`；仅 `engine-timeout` / `engine-model` / `engine-unknown` 可重试，`engine-missing` / `engine-deps` 属环境确定性失败 |
