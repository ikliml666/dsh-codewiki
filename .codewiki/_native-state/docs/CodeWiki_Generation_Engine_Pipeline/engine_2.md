# engine_2：跨进程契约、宿主模型桥、引擎清单与产物映射

## 简介

`engine_2` 是 CodeWiki 生成引擎流水线（[CodeWiki_Generation_Engine_Pipeline](../CodeWiki_Generation_Engine_Pipeline.md)）的「边界与翻译层」。迁移到 FSoft 原生 Python 引擎后，Node 宿主不再自行计算依赖图、聚类与增量，而是通过一次跨进程调用从 Python 引擎拿回全部结果；`engine_2` 把这条边界上最容易失真的四件事固定下来：

| 文件 | 核心职责 | 关键导出 |
| --- | --- | --- |
| `lib\engine\contract.js` | 定义并校验跨进程结果 / 进度 / 错误契约，钉死终态语义不变量 | `normalizeBlocker`、`validateEngineResult`（及 `engineResult`、`engineProgress`、`engineError`、`ENGINE_CONTRACT_VERSION`、`ENGINE_STAGES`、`UPDATE_OUTCOMES`、`BLOCKER_KINDS`、`ENGINE_ERROR_CODES`） |
| `lib\engine\llm-bridge.js` | 启动本机 loopback OpenAI 兼容桥，把引擎的模型请求翻译为宿主 `llm.stream`，并做上游重试与通道熔断 | `startLlmBridge`、`setStage`、`onClientGone`、`onReqAbort` |
| `lib\engine\manifest.js` | 只读诊断引擎环境、计算版本/Python/上游 commit 指纹、比对并落盘 `.codewiki/engine-lock.json` | `doctor`、`writeLock`（及 `probeEnvironment`、`fingerprintOf`、`compareLock`、`buildLockBody`、`readLock`、`UPSTREAM_COMMIT`） |
| `lib\engine\mapping.js` | 将 FSoft 原生 `docs` 树映射为 `CodeWiki.md` + `.codewiki/` 写集描述，并检测缺页与陈旧页 | `findMissingModuleDocs`（及 `mapFsoftOutput`、`moduleSlug`、`moduleDocRelPath`、`staleDocPages`） |

四个模块的共同特点：**纯数据或窄 I/O 边界**。契约与映射层是纯函数（不碰文件、不 spawn），清单层仅只读探测 + 原子写锁文件，模型桥只监听 `127.0.0.1` 随机端口。这种设计让「引擎到底成功了没有」「凭证有没有泄露」「环境漂没漂」「产物该落到哪」四个问题各有唯一权威答案，而不是由 JobService 终态判定、面板、基线、自动提交各自猜测。

---

## 一、架构与在系统中的位置

```mermaid
flowchart TB
  subgraph Host["Node 宿主（dsh-codewiki 插件）"]
    UI["Extension_UI / Command Controller<br/>面板与配置"]
    CLIENT["client.js（engine.md）<br/>spawn 协议读写与超时/静默裁决"]
    NATIVERUN["native-run.js（engine_3.md）<br/>编排 doctor / generate / update"]
    BRIDGE["llm-bridge.js<br/>本机 loopback 模型桥"]
    CONTRACT["contract.js<br/>结果 / 进度 / 错误契约"]
    MANIFEST["manifest.js<br/>环境指纹与 lock"]
    MAPPING["mapping.js<br/>FSoft docs → .codewiki 写集"]
    GATE["quality-gate.js（engine_5.md）<br/>文章质量门"]
    APPLY["apply-plan.js（engine.md）<br/>原子落地 / 基线 / 提交"]
    OB["openai-bridge.js（engine_3.md）<br/>OpenAI ↔ llm.stream 转换"]
    LLM["宿主 llm 服务与真实凭证<br/>（仅 provider 内部可见）"]
  end

  subgraph Python["FSoft 原生 Python 引擎（engine_4.md / engine_5.md）"]
    ENTRY["entry.py + fsoft_runtime.py<br/>协议帧 / 图 / 聚类 / 文章"]
    CB["channel_breaker.py<br/>空产出压力计数"]
  end

  UI -->|"配置 provider/model/超时"| NATIVERUN
  NATIVERUN -->|"doctor"| MANIFEST
  NATIVERUN -->|"startLlmBridge"| BRIDGE
  NATIVERUN -->|"runEngine"| CLIENT
  CLIENT <-->|"stdin 请求行 / stdout JSONL 进度与结果"| ENTRY
  ENTRY -->|"POST /v1/chat/completions"| BRIDGE
  BRIDGE --> OB
  OB --> LLM
  BRIDGE -.->|"400 empty_response_breaker"| CB
  CLIENT -->|"engineResult / engineProgress / engineError 校验"| CONTRACT
  NATIVERUN -->|"engineResult 生成终态"| CONTRACT
  ENTRY -->|"docs 树 + module_tree.json + metadata.json"| GATE
  MAPPING -->|"映射写集描述"| GATE
  CONTRACT -->|"ENGINE_CONTRACT_VERSION"| MAPPING
  GATE --> APPLY
  MANIFEST -->|"lock 正文并入写集"| APPLY
```

### 模块依赖图

```mermaid
flowchart LR
  C["contract.js"]
  B["llm-bridge.js"]
  M["manifest.js"]
  P["mapping.js"]
  OB["openai-bridge.js<br/>engine_3.md"]
  GP["git-paths.js<br/>engine_5.md"]

  B --> OB
  M --> GP
  P --> C
  P --> GP
  C -->|"纯函数：无内部依赖"| C

  CL["client.js<br/>engine.md"] --> C
  NR["native-run.js<br/>engine_3.md"] --> C
  NR --> B
  NR --> M
  NR --> P
  QG["quality-gate.js<br/>engine_5.md"] --> P
  AP["apply-plan.js<br/>engine.md"] --> P
```

- `contract.js` 是整个流水线的「词汇表」：`client.js` 的协议读取器用 `engineResult` / `engineProgress` / `engineError` 构造与校验消息；`mapping.js` 的返回值携带 `ENGINE_CONTRACT_VERSION`；`native-run.js` 用它合成终态；面板步骤条与 `job.stage` 映射按 `ENGINE_STAGES` 对齐（见 [Extension_UI,_Command_Controller,_and_Host_Integration.md](../Extension_UI,_Command_Controller,_and_Host_Integration.md)）。
- `llm-bridge.js` 依赖 [engine_3.md](engine_3.md) 中的 `openai-bridge.js`（`PLACEHOLDER_KEY_PATTERN`、`toLlmRequest`、`chunksToCompletion`、`streamChunkToSse`、`finishFailureToHttp`），自身不实现协议转换。
- `manifest.js` 与 `mapping.js` 依赖 [engine_5.md](../Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md) 中的 `lib\git-paths.js::toPosix` 统一路径分隔符。
- 环境变量与配置项由 [cordis.patch.yml](../Extension_UI,_Command_Controller,_and_Host_Integration/cordis.patch.yml.md) 及 `index.js` 的 Config 提供，包元信息见 [package.json](../Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine.md)。

---

## 二、跨进程契约：`lib\engine\contract.js`

### 2.1 为什么需要版本化契约

FSoft 引擎的 `generate` / `update` 结果以单一 JSON 消息返回。0.14.0 曾出现「1 篇成功 + 19 篇失败也报 done」的缺陷，根因是每个消费方各自猜测「引擎到底成功了没有」。契约层把结果固定为版本化、可校验的数据结构，并由 `engineResult` 与 `validateEngineResult` 双重保证硬不变量：

- `done` = 完整成功，**不许**带 `blockers`；
- `partial` = 部分完成，**必须**带至少一条 `blockers`；
- `failed` = 失败，**必须**带 `error`；
- `cancelled` = 取消，可带 `blockers` 说明已写成的部分。

`ENGINE_CONTRACT_VERSION = 3`，阶段枚举属于契约的一部分，改动必须升版本。3 相比前版补登了 `proofread`（0.17.32 校对格子不亮的根因：进度帧用了未登记的 stage 导致构造抛错被吞）。

### 2.2 枚举与词表

| 常量 | 取值 / 语义 |
| --- | --- |
| `ENGINE_STAGES` | `env` → `graph` → `cluster` → `articles` → `proofread` → `validate` → `index` → `baseline` → `commit`。顺序即推进顺序；`env` 在最前（解释器 / venv / 依赖锁定），`commit` 在最后（自动提交） |
| `TERMINAL_OUTCOMES` | `done`、`partial`、`failed`、`cancelled` |
| `UPDATE_OUTCOMES` | `incremental`（真实组件级增量）、`no_change`（图 diff 为空）、`full_fallback`（回退全量重建）、`detector_failure`（读不到旧状态回退全量）；`null` 表示非 update 动作。只有 `incremental` / `no_change` 才允许推进基线，否则这批变化会被永久丢失 |
| `BLOCKER_KINDS` | `article-failed`、`article-missing`、`unmapped-change`、`unmapped-page`、`quality-gate`、`index-failed`、`baseline-failed`、`commit-failed`、`engine-error`、`cancelled`、`incremental-fallback`、`engine-timeout`、`model-channel-tripped`。新增只允许追加，不允许改名（消费者按 `kind` 分派） |
| `ENGINE_ERROR_CODES` | `engine-missing`、`engine-deps`、`engine-timeout`、`engine-cancelled`、`engine-crashed`、`engine-protocol`、`engine-model`、`engine-output`、`engine-unknown` |
| `RETRYABLE_CODES` | 仅 `engine-timeout`、`engine-model`、`engine-unknown`；其余为确定性失败，重试只是浪费 |

`engine-timeout` 同时出现在 `BLOCKER_KINDS` 与 `ENGINE_ERROR_CODES`：超时但已写出文章时，[engine.md](engine.md) 中的 `client.js` 会把整轮判为 `partial` 并附该 kind 的 blocker，使「超时被救回」的事实不退化成泛泛的 `engine-error`。`model-channel-tripped` 与 `engine-error` 分开，用于区分「查引擎」与「查模型可用性/额度」。

### 2.3 构造与归一化函数

```mermaid
flowchart TB
  IN["外部输入 input"]
  R["engineResult(input)"]
  PR["engineProgress(input)"]
  ER["engineError(input)"]
  V["validateEngineResult(value)"]

  NB["normalizeBlocker<br/>未登记 kind → engine-error<br/>detail 截断 2000"]
  NC["normalizeChecks<br/>name 字符串 · ok === true<br/>detail 截断 2000"]
  NU["normalizeUsage<br/>正整数计数 / 否则 0"]
  NCODE["code 未登记 → engine-unknown<br/>原文保留在 rawCode"]

  IN --> R
  IN --> PR
  IN --> ER
  IN --> V
  R --> NB
  R --> NC
  R --> NU
  R --> ER
  PR --> NU
  ER --> NCODE
  V -->|"返回 {ok, errors} 不抛错"| OUT["反序列化边界<br/>磁盘残留 / 旧版本结果"]
```

- **`normalizeBlocker(b)`**（内部函数）：`kind` 不在 `BLOCKER_SET` 时降级为 `engine-error`；`detail` 截断到 2000 字；可选透传 `target` 与 `source`。
- **`engineResult(input)`**：对非法输入**抛错**而非静默归一——契约破坏必须响。除上述终态不变量外，还拒绝未登记的 `updateOutcome`（避免把 `full_fallback` 洗成增量成功）。返回字段包括 `contractVersion`、`outcome`、`stage`、`blockers`、`error`、`writtenCount`、`failedCount`、`checks`、`keptCount`、`removedCount`、`unmappedCount`、`updateOutcome`、`usage`、`engine`（`version` / `commit` / `python` / `deps.ok` / `deps.summary`）、`artifacts`（`docsDir` / `rawTreeDir` / `updateRecord` / `rawTree` / `rawTreeFiles`）以及 `startedAt` / `finishedAt`。
  - `checks` 是 doctor 自检明细，只有 doctor 动作会填，其它动作恒为空数组——消费方应理解为「这项动作没有自检」，而不是「全部检查失败」。
  - `artifacts.rawTreeDir` 是引擎自报的原始树指针，`artifacts.rawTree` 是宿主在消费前留下的整棵原始 docs 树快照，两者不可混用。
  - `engine.commit` 来自引擎自报的运行现场（被编译仓库 HEAD），只作证据，不参与环境漂移判定（见 `manifest.js` 的 `UPSTREAM_COMMIT`）。
- **`engineProgress(input)`**：`stage` 必须是 `ENGINE_STAGES` 之一否则抛错；`percent` 钳制到 0–100 并四舍五入；字段只增不减，旧 job 缺字段按 0 / `null` 解释；可选透传 `pagesWritten`（数字）与 `detail`（字符串），缺省为 `undefined`。与 `tick` 和面板共用。
- **`engineError(input)`**：`code` 未登记时归入 `engine-unknown` 并把原文（截断 200 字）保留在 `rawCode`；`message` 截断 4000 字；自动计算 `retryable`。
- **`validateEngineResult(value)`**：用于「可能来自外部 / 旧版本 / 磁盘」的对象，**不抛错**，返回 `{ok, errors}`。检查 `contractVersion`、终态与 blocker 不变量、五个计数非负有限数、`blockers` 数组与每项 `kind` 已登记、`failed` 有 `error`、`updateOutcome` 枚举合法。

---

## 三、宿主模型 loopback 桥：`lib\engine\llm-bridge.js`

### 3.1 凭证边界（最不可破的一条）

```mermaid
flowchart LR
  subgraph Engine["FSoft Python 引擎"]
    EC["OpenAI 客户端<br/>base_url = http://127.0.0.1:随机端口/v1<br/>api_key = dsh-bridge-随机64位hex"]
  end
  subgraph Bridge["llm-bridge.js（本机回环）"]
    GATE["Bearer 占位 key 校验<br/>PLACEHOLDER_KEY_PATTERN + 全等"]
    TRANS["toLlmRequest / streamChunkToSse<br/>engine_3.md openai-bridge.js"]
    LOG["结构化日志<br/>method/path/status/ms/stage/chunk 类型/usage/tools/ttftMs/decodeMs<br/>model-switch 事件"]
  end
  subgraph Host["宿主"]
    LLM["llm.stream(GenerateOptions)"]
    PROV["provider 内部真实凭证"]
  end

  EC -->|"127.0.0.1 + 占位 key"| GATE
  GATE -->|"通过"| TRANS
  TRANS --> LLM
  PROV -.->|"仅 llm 内部使用，桥不可见"| LLM
  LLM --> TRANS
  TRANS -->|"OpenAI 响应 / SSE"| EC
  GATE -.->|"不读凭证文件 · 不转发 Authorization · 不记 key"| LOG
```

三条安全约束缺一不可：绑定 `127.0.0.1` 阻断外网；端口 0 随机分配让同机其它进程猜不到；每次启动随机生成、不复用不落盘的占位 key 校验挡住误连与端口扫描。桥**不读**任何凭证文件、**不接收**真实 `api_key`、**不转发** `Authorization`；访问与错误日志只记 `method` / `path` / 状态 / 耗时 / 请求 id、请求发出时所处的 `stage`、chunk 类型计数、`usage`、工具调用摘要与首 token/解码耗时，正文与 key 一律不落日志。

### 3.2 协议面与启动接口

`startLlmBridge(options)` 返回 `Promise<{ url, placeholderKey, port, stats(), setStage, close() }>`。

| 入参 | 默认值 | 说明 |
| --- | --- | --- |
| `llm` | 必填 | 宿主 llm 服务，只使用 `llm.stream`，否则抛错 |
| `provider` / `model` | 必填 | 宿主 provider id（如 `volces-ark`）与模型 id（如 `glm-5.3-flash`） |
| `reasoningEffort` / `effortByStage` | `undefined` / `{}` | 思考档位；`setStage(stage)` 由 `native-run` 在 `onProgress` 中同步，按阶段查 `effortByStage[stage]`，未配则回落到 `reasoningEffort` |
| `modelByStage` | `{}` | 按阶段覆盖模型；与 `effortByStage` 一起由内部 `targetOf(stage)`（委托 `stageTarget`）合成该阶段的 provider / model / reasoningEffort，未配回落主模型与 `reasoningEffort` |
| `fallbackProvider` / `fallbackModel` / `fallbackReasoningEffort` | `''` / `''` / `''` | 备选模型；`fbProvider` 与 `fbModel` 均非空时启用备选，切换后使用 `fallbackReasoningEffort`（未配则不传思考档位） |
| `timeoutMs` | `10 * 60 * 1000` | 单次上游模型调用超时，超时转 `504 TIMEOUT` |
| `emptyStreakLimit` | `3` | 连续空产出熔断阈值，0 表示关闭 |
| `upstreamRetries` | `4` | 单次请求中的最大重试次数（共试 `1 + retryBudget` 次） |
| `upstreamBreakerLimit` | `12` | 连续上游失败熔断阈值 |
| `onLog` | `undefined` | 结构化日志回调，异常被吞不影响请求 |

路由仅实现引擎真正用到的部分：

| 路由 | 行为 |
| --- | --- |
| `GET /healthz` | 200 `{ok: true, provider, model}`，不含模型信息以外的凭证 |
| `GET /v1/models` | 200 单模型列表，供引擎与探针做连通性检查 |
| `POST /v1/chat/completions` | 非流式（`chunksToCompletion`）与流式（`streamChunkToSse`），请求体上限 `MAX_BODY_BYTES = 32MB` |
| 其它 | 404；`/v1` 下 Bearer 与随机占位 key 不匹配一律 `401 invalid_api_key`，错误体不回显收到的 key |

### 3.3 请求处理、重试与熔断流程

```mermaid
flowchart TB
  REQ["收到 HTTP 请求"]
  CHK{"占位 key 合法？"}
  R401["401 authRejected++"]
  TRIP{"stats.tripped？"}
  R400["400 empty_response_breaker<br/>rejectedAfterBreak++<br/>不打上游"]
  PARSE["readBody + JSON.parse + toLlmRequest"]
  R400B["400 invalid_request_error"]
  LOOP["桥内重试循环 attempt = 0..retryBudget<br/>按 activeTarget 选主/备选模型"]
  CALL["llm.stream(reqOptions, signal)<br/>AbortController + timeoutMs<br/>逐次累加 attemptUsage"]
  CHUNK["统计 chunk 类型<br/>产出型 = text-delta / tool-call-delta<br/>记 firstProduceAt"]
  LIVE{"流已写出产出分片？"}
  FAIL{"有失败？"}
  SWITCH["主模型不可用且有备选<br/>switchToFallback 粘滞切换<br/>清空调产出/失败游程 · 重发当前请求"]
  LIMIT{"isRateLimitFailure？"}
  R429["429 回引擎 · noteUpstreamFailure<br/>rateLimitFailures++ · 记 lastRateLimit"]
  NORETRY["发流内 error 对象 + [DONE]<br/>不重试避免正文重复"]
  RETRY{"retryable 且 attempt < budget？"}
  SLEEP["retryDelayMs 退避<br/>retryAfterMs 优先 · 指数+抖动"]
  OK["上游成功：upstreamErrorStreak = 0<br/>markProduced → noteOutcome"]
  END["SSE [DONE] 或 chunksToCompletion"]

  REQ --> CHK
  CHK -->|"否"| R401
  CHK -->|"是"| TRIP
  TRIP -->|"是"| R400
  TRIP -->|"否"| PARSE
  PARSE -->|"解析失败"| R400B
  PARSE -->|"成功"| LOOP
  LOOP --> CALL
  CALL --> CHUNK
  CHUNK --> FAIL
  FAIL -->|"是"| LIVE
  LIVE -->|"是"| NORETRY
  LIVE -->|"否"| SWITCH
  SWITCH -->|"未切换且未开流且不可用"| LOOP
  SWITCH -->|"已切备选 / 无备选"| LIMIT
  LIMIT -->|"是"| R429
  LIMIT -->|"否"| RETRY
  RETRY -->|"是"| SLEEP
  SLEEP --> LOOP
  RETRY -->|"否 · 记录上游失败"| TRIP
  FAIL -->|"否 · 检查 ac.signal.aborted"| OK
  OK -->|"主模型空产出达阈值且有备选"| SWITCH
  OK --> END
  OK -->|"noteOutcome 达阈值"| TRIP
```

**空产出与上游失败的双重熔断**：

- `noteOutcome(produced)` 统计「上游 200 却无正文、无工具调用」的调用（只吃 reasoning / usage / finish 也算空）。计数采用**衰减**而非「有产出即清零」：有产出时 `emptyStreak = max(0, emptyStreak - 1)`，空产出时 +1。这与 [engine_4.md](engine_4.md) 中的 Python `ChannelBreaker` 语义一致——多个环节共享通道时一个模块异常、其他模块还在正常写，清零语义会让健康流量不断把故障计数冲回 0，熔断永不触发，衰减语义下故障占比过半才持续上涨，通道真正恢复时照样归零。真机正常任务最大游程 1、故障任务 27，阈值 3 之间无过渡带。配置备选模型时，主模型空产出压力到阈值不立刻熔断整轮，而先 `switchToFallback` 切备选再试一次（仅限切换时未开流）；`noteOutcome` 在主模型阶段也跳过熔断置位。
- `noteUpstreamFailure(err)` 统计连续上游错误，达 `upstreamBreakerLimit`（默认 12）即熔断，避免各叶子反复撞不可恢复的 4xx 烧完重试预算。
- **备选模型粘滞切换**：`fallbackProvider` 与 `fallbackModel` 均非空时启用备选。主模型遇到 429 限流、401/403/404，或重试耗尽的可重试上游故障，且流式尚未写出正文分片时，`switchToFallback` 把 `activeTarget` 置为 `fallback`、清空调产出与失败游程、记 `model-switch` 事件（正文写明失败的具体 `provider/model`，按阶段选模型时还会标出失败阶段），并用备选 provider/model/effort 重发当前请求；本轮后续请求直接打备选，不再回跳主模型，SSE 帧与 completion 的 `model` 也改用 `currentModel`。并发下若另一请求已切备选，本请求拿主模型 429 时也直接改打备选，不透传给引擎触发整轮限流判停。
- **429 限流**：`isRateLimitFailure`（排除 `QUOTA_CODES`，认 `RATE_LIMIT` 或 HTTP 429）命中时不等待、不重试，立即 `rateLimitFailures++` 并记录 `lastRateLimit`（`status`、`code`、`message`、`retryAfterMs`、`at`，渠道拒绝额外标 `channelRejection`，由 `isChannelRejectionFailure` 识别 `access_rejected` / `[U002]` / `4011`），随后 `noteUpstreamFailure` 并把 429 回给引擎，由引擎侧 `channel_breaker` 判整轮结束，上层重新提交任务接力。
- 熔断后直接回 `400` + `error.code = 'empty_response_breaker'`。选 400 是因为 OpenAI SDK 只对 `408/409/429/>=500` 自动重试，且 `>=500` 会被 pydantic-ai 归为 `ModelUnavailableError` 命中 fallback，等于对坏上游再烧一遍；400 是唯一既不重试也不触发 fallback 的拒绝码，引擎侧 `channel_breaker` 据此把整轮判停，已写文章照常落盘。
- 被熔断挡下的请求在读取 body 与建立会话记录之前返回，既不进上游计费，也不在面板上产生新记录。

**退避与取消**：`retryDelayMs` 优先使用上游 `retryAfterMs`（上限 60s），否则 `min(800 * 2^attempt, 15000)` + 抖动。`sleep` 同样监听 abort 信号。流式响应在首个产出分片前先缓存 chunk，这样「只带 reasoning/usage/finish 的失败」尚未写出 200 头，可直接返回 HTTP 状态码让 SDK 按状态重试；一旦 `streamLive` 则失败时改写流内 error 对象，不再重试。

**取消信号**：`onClientGone` 在 `res` 的 `close` 事件（响应未写完）触发请求级 `reqAc.abort()`，贯穿整个重试周期；`onReqAbort` 把请求级中止传递到单次尝试的 `ac`。客户端断连记 499 `client disconnected`；上游超时记 504；其他流错误记 502（含 `retryAfterMs` 提示）。同时还要处理「上游流被 signal 中止后不抛错而直接结束迭代」的情况，防止误落 200 成功出口。

**统计快照 `stats()`**：`requests`、`stageRequests`（按请求发出时的 `stage` 分桶计数）、`streamRequests`、`authRejected`、`failures`、`emptyResponses`、`emptyStreak`、`emptyStreakMax`、`rejectedAfterBreak`、`tripped`、`lastError`、`upstreamErrors`、`upstreamRetries`、`upstreamErrorStreak`、`rateLimitFailures`、`lastRateLimit`、`switchesToFallback`、`fallbackRequests`、`usedFallback`、`inputTokens`、`outputTokens`、`cachedTokens`。其中 token 统计按次累加每次 attempt 的消耗，流中途断开或切备选重发时先前烧掉的 token 也计入。日志事件类型包括 `upstream-error`、`empty-breaker`、`upstream-retry`、`model-switch` 与逐请求 finish 记录（成功时含 `tools` 工具调用摘要、`ttftMs` 首 token 等待与 `decodeMs` 生成耗时、`chunks` 类型计数与 `usage`，请求发出时 `currentStage` 非空则附 `stage`）。`stage` 是**请求开始时的阶段快照**：请求在途时引擎可能已推进到下一阶段，日志、`stageRequests` 分桶与按阶段选模型都必须按发出时算。

---

## 四、引擎清单与环境诊断：`lib\engine\manifest.js`

### 4.1 指纹与上游源码锁

FSoft 是外部引擎，版本与依赖都不由本仓库控制。没有清单时，同一份 wiki 在不同机器 / 不同 pip 状态下产出不同结果，且错误常表现为「模型不听话」而非「环境漂了」。`manifest.js` 只做指纹、比对、落盘三件事，**不装依赖、不修环境、不联网**。

`UPSTREAM_COMMIT = 'bfa95b6b201a12164e8713d4a802639a1c9a6dbe'` 是显式声明的上游源码锁，`normalizeUpstreamCommit` 只接受 40 位小写十六进制，否则返回 `''`（未知）。它必须与 `engine.commit` 严格区分：后者取自被编译仓库的 HEAD，只作运行现场证据；前者才是升级上游的判据（升级须「改常量 + 跑契约测试」，见 [fsoft-engine.md](../Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine.md) 中的 `tools/fsoft-engine/setup-env.sh`）。注释中记录了从 `a1b9f4a` → `9c50ecb` → `7fcf935` → `bfa95b6` 的升级理由与锚点复核结果。

`fingerprintOf(facts)` 用 SHA-256 计算 `manifest:1` + `version` + `python` + `upstream` 并取前 16 位十六进制。**`pipCheckOk` 不进指纹**：依赖闭合是「能不能跑」的闸门，不是「产物会是什么」的输入；把它算进指纹会让每次修依赖都像换了引擎。`probeEnvironment({ probe, engineRoot, upstreamCommit })` 接收注入的 `probe` 函数（返回 `{version, pythonVersion, pipCheck:{ok, output}}`），保持纯函数可单测，进程管理留给 [engine_3.md](engine_3.md) 的 `native-run.js`。

### 4.2 比对状态机与 doctor

```mermaid
flowchart TB
  D["doctor({probe, repoRoot, engineRoot, upstreamCommit})"]
  PE["probeEnvironment"]
  PF["probe 抛错？"]
  PFAILED["ok:false · status:probe-failed<br/>advice:检查 Python 路径与 FSoft 源码根"]
  RL["readLock(.codewiki/engine-lock.json)<br/>缺失或损坏 → null"]
  CMP["compareLock(current, lock)"]
  UNH["unhealthy<br/>pipCheckOk !== true<br/>advice: 用 setup-env.sh 修复环境"]
  ABS["absent<br/>无 lock 且依赖闭合<br/>advice: 确认后写 engine-lock.json"]
  DIFF["逐字段比对<br/>version / pythonVersion / upstreamCommit / fingerprint"]
  DRIFT["drift<br/>advice: 确认后重写 lock"]
  MATCH["match<br/>ok:true · advice:环境与上次一致"]
  NOTE["upstreamCommit 格式非法时追加 upstreamNote"]

  D --> PE
  PE --> PF
  PF -->|"是"| PFAILED
  PF -->|"否"| RL
  RL --> CMP
  CMP -->|"pipCheckOk !== true<br/>优先于 absent/drift"| UNH
  CMP -->|"lock 为 null 且闭合"| ABS
  CMP -->|"lock 存在且闭合"| DIFF
  DIFF -->|"有差异"| DRIFT
  DIFF -->|"无差异"| MATCH
  PFAILED --> NOTE
  UNH --> NOTE
  ABS --> NOTE
  DRIFT --> NOTE
  MATCH --> NOTE
```

- `doctor` 返回 `{ok, status, current, diffs, advice}`，**不抛错**；`ok` 仅在 `status` 为 `match` 或 `absent` 时为 `true`。
- `compareLock` 的判定优先级：`pipCheckOk !== true` → `unhealthy`（即使没有 lock 也不能被当成「首次运行」放行）；否则有字段差异 → `drift`；否则 `match`。`upstreamCommit` 单列一条 diff，因为 `codewiki 2.0.0` 在 pyproject 中写死、不会随上游源码变化，只报 `version` 会让人误以为环境没变。
- `readLock` 对缺失、损坏兼容 BOM 的非法 JSON 返回 `null`。

### 4.3 落锁时机：`buildLockBody` 与 `writeLock`

`buildLockBody(current)` 生成 lock 正文（`manifestVersion`、`fingerprint`、`version`、`pythonVersion`、`upstreamCommit`、`engineRoot`、`pipCheckOk`、`recordedAt`），**不写盘**。拆出它是因为落锁时机必须与产物同批：[engine_3.md](engine_3.md) 的 `native-run` 把这份正文作为 `apply-plan` 写集里的一项，与文章、受管状态共享同一份 pre-image，写入、回滚与提交跟着产物走。若仍由 `writeLock` 在 apply 之后直接写盘，lock 文件会落在提交之外，下一轮被当成未提交改动再提交一次，无变化的一轮也会凭空产生 commit。

`writeLock({ repoRoot, current })` 仍保留独立原子写能力：写临时文件 `<file>.<pid>.tmp` 后 `renameSync`，返回相对路径 `.codewiki/engine-lock.json`。

---

## 五、FSoft 产物映射：`lib\engine\mapping.js`

### 5.1 边界与四条硬规则

FSoft 原生引擎产出 `overview.md` + 模块页 + `module_tree.json` + `metadata.json` + `update_record.json` 的 docs 树，而 CodeWiki 需要 `.codewiki/` 的五类文章与顶层 `CodeWiki.md`。两边不是同一模型，`mapping.js` 是迁移中唯一一处「格式翻译」，边界窄到可完整读一遍：

| FSoft 原生产物 | CodeWiki 目标 |
| --- | --- |
| `overview.md` | `CodeWiki.md` 入口页（不是文章） |
| 模块页 `{Name}.md` | `.codewiki/modules/<slug>.md`，`type=module` |
| `module_tree.json` | 仅作 `source_files` 证据来源，不落盘 |
| `metadata.json`（`generation_info`） | `.codewiki/_meta.yaml` 的 `last_compiled_commit` / `layout` / `language` |
| `update_record.json` | `.codewiki/temp/update-record.json` 原样搬运 |
| artifact 页 / 父模块页 | `pageKind=artifact` / `pageKind=parent`，仍 `type=module` |

四条不可破的硬规则：

1. **不臆造 `source_files`**。只能来自 `componentFiles` 或 `module_tree.components` 的真实组件→文件证据，拿不到就是空数组 + warning。编造它会让未消化的变化被静默基线化。
2. **不静默丢弃**。未映射页全部进 `unmapped` 并带可机读 `reason`，由上层决定 `partial`。
3. **不覆盖**。`A_B` 与 `A-B` 都规范化为 `a-b` 时由 `uniqueSlugPath` 自动改名为 `a-b-2.md`（依次顺延），保留两页内容，并在改名页的 `warnings` 中记录 `文件名冲突` 与原始规范化名；先占用者不被撤出 `articles`，也不再进入 `unmapped`。
4. **不改技术内容**。只搬路径与类型，正文一字不动；链接规范化在引擎侧完成，原始树另存。

### 5.2 映射数据流

```mermaid
flowchart TB
  subgraph In["mapFsoftOutput 入参"]
    PAGES["pages：引擎产出的页路径列表"]
    TREE["moduleTree：module_tree.json"]
    CF["componentFiles：组件 id → 仓库相对文件"]
    META["metadata：generation_info"]
    UR["updateRecord"]
    FE["fileExists（可选）"]
  end

  IDX["indexModuleTree<br/>按 name 建索引<br/>记完整 modulePath / components / hasChildren / artifact / parent"]

  subgraph Loop["逐页分类"]
    OV{"是 overviewName？"}
    ENTRY["entry = {path: CodeWiki.md, source}"]
    MD{"是 .md？"}
    UNM["unmapped.push(reason)"]
    NODE{"树中有同名节点？"}
    EMPTYTREE{"tree.size === 0？<br/>whole-repository 模式"}
    UNATTR["attribution=unattributed<br/>sourceFiles=[] + warning"]
    SLUG["moduleSlug → kebab-case<br/>uniqueSlugPath 冲突改名 slug-N.md"]
    SF["sourceFilesOf<br/>componentFiles 优先<br/>否则 cid.split('::')[0]<br/>fileExists 过滤死路径"]
    ART["articles.push<br/>type=module · pageKind=leaf/parent/artifact<br/>sourceFiles · warnings"]
  end

  MISS["模块树有但没产出页 → warnings"]
  REC["updateRecord → .codewiki/temp/update-record.json"]
  OUT["写集描述：contractVersion · entry · articles<br/>unmapped · meta · updateRecord · warnings"]

  PAGES --> OV
  OV -->|"是"| ENTRY
  OV -->|"否"| MD
  MD -->|"否"| UNM
  MD -->|"是"| NODE
  NODE -->|"否"| EMPTYTREE
  EMPTYTREE -->|"是"| UNATTR
  EMPTYTREE -->|"否"| UNM
  NODE -->|"是"| SLUG
  EMPTYTREE -->|"是 → 继续"| SLUG
  SLUG -->|"冲突改名 + warning"| SF

  SF --> ART
  FE --> SF
  TREE --> IDX
  CF --> SF
  IDX --> NODE
  IDX --> MISS
  META --> REC
  ENTRY --> OUT
  ART --> OUT
  UNM --> OUT
  MISS --> OUT
  UR --> REC
  REC --> OUT
```

关键实现细节：

- `indexModuleTree` 递归遍历 `module_tree.json`，按顶层模块名建立 `Map`，记录**完整层级 `modulePath`**（含自身）。只记名字会让「模块从上层搬到更深一层」看起来像「页已存在」，把真实缺页漏掉。
- `sourceFilesOf(components, componentFiles, fileExists)`：`componentFiles[key]` 显式映射优先（调用方给的证据，指错由 `validateOutput` 的 `source-missing` 如实报出）；否则从形如 `src/a.py::Class.method` 的组件 id 取 `::` 前文件部分，并在提供 `fileExists` 时过滤掉已删除文件——`module_tree` 是引擎增量合并的产物，删掉的文件不会从旧树消失，照收会让 `source_files` 带死路径，每轮判 `source-missing` 导致终态恒 `partial`、基线永不推进。无 `::` 且无映射则跳过，不猜。`normalizeSourceFiles` 统一 POSIX 路径、去 `./` 前缀并去重。
- `moduleSlug(name)`：ASCII 字母数字保留，其余折叠成 `-`，去首尾 `-`，转小写。`uniqueSlugPath(slug, usedSlug)` 以 `<WIKI_MODULES_REL>/<slug>.md` 为基准，若已被占用则顺延为 `<slug>-2.md`、`<slug>-3.md` …，返回 `{ wikiPath, conflictWith }`；`conflictWith` 非空时向对应文章的 `warnings` 追加 `文件名冲突` 提示（whole-repository 模式同样处理）。
- **whole-repository 模式**：`module_tree.json` 为 `{}`，页名不在树里不等于孤儿页，仍进入 `articles`，但 `sourceFiles: []`、`attribution: 'unattributed'` 并附 warning；绝不伪造归属。
- `moduleDocRelPath(modulePath, layout)`：与上游 `doc_layout.module_doc_relpath()` 同口径，`hierarchical`（默认）为 `<父路径...>/<模块名>.md`，`flat` 为 `<模块名>.md`，空路径返回 `overview.md`。

### 5.3 缺页与陈旧页检测

| 导出 | 输入 | 输出 | 用途 |
| --- | --- | --- | --- |
| `findMissingModuleDocs` | `pages`、`moduleTree`、`overviewName` | 缺失模块的 `name[]` | 用于增量轮决议时判断是否需要修复性全量。`hasPageForModule` 先看层级路径 `moduleDocRelPath`，再看根部 `<name>.md`，**不接受其它目录下的同名页**（模块搬家后的旧页算缺页，避免把 `partial` 伪装成 `done`） |
| `staleDocPages` | `pages`、`moduleTree`、`overviewName` | 不属于当前模块树的 `.md` 页路径 | 模块改名或聚类重建后遗留的旧页。修复性全量须先清掉它们，否则新页写完后旧页仍被映射成 `unmapped-page`，质量门每轮判 `partial`。`tree.size === 0` 时返回 `[]`（whole-repository 模式无权威模块名，不能凭名字删页）；只针对 `docsDir` 临时产物目录，不动已提交 wiki 页 |

---

## 六、端到端协同流程

下面的时序图展示 `engine_2` 的四个组件如何参与一次原生引擎编译（其余组件见对应模块页）：

```mermaid
sequenceDiagram
  participant NR as native-run.js (engine_3.md)
  participant MAN as manifest.js
  participant BR as llm-bridge.js
  participant CL as client.js (engine.md)
  participant PY as entry.py (engine_4.md)
  participant MAP as mapping.js
  participant QG as quality-gate.js (engine_5.md)
  participant AP as apply-plan.js (engine.md)

  NR->>MAN: doctor({probe, repoRoot, engineRoot})
  MAN-->>NR: {ok, status, current, diffs, advice}
  NR->>BR: startLlmBridge({llm, provider, model, modelByStage, effortByStage, fallbackProvider, fallbackModel})
  BR-->>NR: {url, placeholderKey, port, setStage, stats, close}
  NR->>CL: runEngine({action, payload: bridgeUrl + placeholderKey, onProgress})
  CL->>PY: stdin 请求行 JSON + EOF
  loop 引擎执行各阶段
    PY->>CL: stdout progress 帧
    CL->>NR: onProgress(p) → engineProgress 构造并校验
    NR->>BR: setStage(p.stage)
    PY->>BR: POST /v1/chat/completions (Bearer placeholderKey)
    BR->>BR: 占位 key 校验 · 上游重试 · 备选模型切换 · 429 限流处理 · 空产出/失败熔断
    BR-->>PY: OpenAI 响应或 SSE 流
  end
  PY->>CL: stdout result 帧
  CL->>CL: engineResult + engineError 校验契约不变量
  CL-->>NR: 终态 EngineResult
  NR->>BR: stats() + close()
  NR->>MAP: mapFsoftOutput(pages, moduleTree, componentFiles, metadata)
  MAP-->>NR: {entry, articles, unmapped, meta, updateRecord, warnings}
  NR->>QG: gateNativeOutput(docsDir, mapped)
  QG-->>NR: {outcome, writable, baselineEligible, rendered, blockers}
  NR->>MAN: buildLockBody(current)
  NR->>AP: applyNativeOutput(report, extraFiles 含 lock 正文)
  AP-->>NR: {applied, outcome, baselineAdvanced, commit}
```

关键不变量串联：

1. `contract.js` 保证进度帧 `stage` 一定在 `ENGINE_STAGES` 中（因此 `setStage` 能按阶段选模型与推理档位），且终态不会把 `partial` 洗成 `done`。
2. `llm-bridge.js` 熔断时回 `400 empty_response_breaker`，引擎侧 `ChannelBreaker` 把整轮判停并产出 `model-channel-tripped` 类 blocker，属于 `contract.js` 的登记词表。
3. `manifest.js` 的 `doctor` 决定是否允许进入生成；`buildLockBody` 与文章同批落地，避免无变化轮凭空提交。
4. `mapping.js` 的 `unmapped`、`warnings` 与 `sourceFiles` 证据由 [engine_5.md](../Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md) 的 `quality-gate.js` 转成 `defects` / `degradations`，再由 [engine.md](engine.md) 的 `apply-plan.js` 决定是否推进基线与自动提交。

---

## 七、关联文档

- [CodeWiki_Generation_Engine_Pipeline.md](../CodeWiki_Generation_Engine_Pipeline.md)：整条生成引擎流水线的总览与阶段划分。
- [engine.md](engine.md)：`client.js` 协议读取 / 超时静默裁决、`apply-plan.js` 原子落地与 `article-contract` / `change-set`。
- [engine_3.md](engine_3.md)：`native-run.js` 编排、`openai-bridge.js` 协议转换、`native-state.js` 受管状态。
- [engine_4.md](engine_4.md)：`python/channel_breaker.py` 空产出熔断、`entry.py` 协议入口、`proofread.js` 语义校对。
- [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md](../Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md)：`quality-gate.js` 质量门、`git-paths.js` 路径工具与 Python 侧分析器。
- [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine.md](../Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine.md)：`tools/fsoft-engine/setup-env.sh` 环境装配、`package.json` 包清单与验证脚本。
- [Extension_UI,_Command_Controller,_and_Host_Integration.md](../Extension_UI,_Command_Controller,_and_Host_Integration.md)：面板步骤条、配置命名空间 `codewiki` 与宿主集成。
