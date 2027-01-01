---
title: LLM 桥接集成
type: module
source_files:
  - lib/engine/llm-bridge.js
  - lib/engine/openai-bridge.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Engine_Execution,_Native_Runtime,_and_Validation/Engine_JavaScript_Runtime_Planning_and_Quality_Pipeline/LLM_and_Native_Runtime_Bridges/LLM_Bridge_Integration.md
---
# LLM 桥接集成

本页说明宿主模型 loopback 桥及其 OpenAI-compatible ↔ DSH LLM 纯转换层。它是「FSoft 原生 Python 引擎」与「DSH 宿主模型服务」之间唯一的模型通道：引擎只认 `base_url` + `api_key`，而真实凭证只存在于宿主 provider 内部，插件既不保存也不传递密钥（`package.json` 描述中 0.10.1 起的硬约束）。桥把引擎发来的 OpenAI 请求翻译成宿主 `llm.stream(GenerateOptions)`，再把 DSH chunk 流翻译回 OpenAI 非流式 JSON 或流式 SSE。

本模块对应 [LLM 与原生运行时桥接](llm-bridge-integration.md) 的「LLM 桥」半边；进程树终止、输出别名支持请见同级的 [原生运行时进程与输出支持](native-runtime-process-and-output-support.md)，Python 侧环境变量读取与 `channel_breaker` 请见 Python 引擎运行时。

## 1. 模块构成与职责

| 文件 | 核心导出 / 组件 | 职责 |
| --- | --- | --- |
| `lib/engine/llm-bridge.js` | `startLlmBridge`、`setStage`、`onReqAbort`、`onClientGone`、`isRateLimitFailure`、`isChannelRejectionFailure` | 进程内 HTTP 服务器（127.0.0.1 随机端口）、占位 key 准入、流式/非流式转发、桥内退避重试与熔断、统计与结构化日志 |
| `lib/engine/openai-bridge.js` | `PLACEHOLDER_KEY_PATTERN`、`toLlmRequest`、`chunksToCompletion`、`streamChunkToSse`、`sseFrame`、`finishReasonToOpenAI`、`finishFailureToHttp`（纯转换基座 `base`） | 无 I/O、无网络、无密钥的纯转换层，把 OpenAI 请求体与 DSH chunk 流双向映射，可被单元测试钉死 |

### 凭证边界（最高优先级不变量）

- 桥**不读**任何凭证文件、**不接收**真实 `api_key`、**不转发** `Authorization` 头；`toLlmRequest` 的返回值永远没有 `apiKey` 字段。
- 引擎侧只拿到 `http://127.0.0.1:<随机端口>/v1` 和一个每次启动随机生成的占位 key（`dsh-bridge-<64 位 hex>`）。占位 key 不复用、不落盘、不进日志，唯一作用是让引擎的 OpenAI 客户端肯发请求。
- 真实凭证只存在于宿主 provider 内部；桥通过传入的 `llm.stream` 对象间接触发，从头到尾看不见凭证。
- 访问日志与错误日志只记 `method` / `path` / `status` / `ms` / `chunkKinds` / `usage` / 工具名摘要，**不记** `Authorization`、请求体正文或占位 key；鉴权失败的错误体也不回显收到的 key，避免把用户误配的真实 key 写进日志。
- 绑定 `127.0.0.1`（阻断外网）+ 随机端口（同机其它进程猜不到）+ 占位 key 校验（挡误连与端口扫描）三者缺一不可，否则等于把宿主凭证开放给本机任意进程。

## 2. 系统架构

```mermaid
flowchart TB
  subgraph Host["宿主插件进程（Node.js）"]
    Idx["index.js<br/>startNativeRun / nativeEnginePlan"]
    NR["native-run.js :: runNativeJob"]
    BR["llm-bridge.js :: startLlmBridge<br/>127.0.0.1 随机端口 /v1"]
    OB["openai-bridge.js<br/>toLlmRequest / chunksToCompletion / streamChunkToSse"]
    LLM["宿主 llm.stream(GenerateOptions)<br/>凭证仅存在于 provider 内部"]
    Job["JobService 429 接力<br/>index.js :: afterRateLimitOutcome"]
  end

  subgraph Child["引擎子进程（Python，独立环境）"]
    Env["index.js nativeEnginePlan 注入环境<br/>CODEWIKI_BASE_URL / CODEWIKI_API_KEY / CODEWIKI_MAIN_MODEL"]
    Ent["entry.py :: _model_config<br/>只读环境变量，不读 keyring"]
    FSoft["FSoft CLIDocumentationGenerator<br/>openai SDK + pydantic-ai"]
    CB["channel_breaker.py :: ChannelBreaker"]
  end

  Idx -->|deps.llm / deps.engineFor| NR
  NR -->|启动并 setStage| BR
  NR -->|进度帧 p.stage| BR
  BR -->|纯转换请求| OB
  BR -->|llm.stream options + signal| LLM
  LLM -->|StreamChunk 流| BR
  BR -->|纯转换响应| OB
  NR -->|bridge.stats / bridge.close| BR
  NR -->|rateLimited 等证据| Job

  BR -->|url + placeholderKey| Idx
  Idx -->|进程环境变量| Env
  Env --> Ent
  Ent -->|base_url + 占位 key + model| FSoft
  FSoft -->|POST /v1/chat/completions 或 GET /v1/models| BR
  FSoft -->|200 空产出 / 429 / 400 code| CB
  CB -->|整轮中止| Ent
```

桥的生命周期由 [引擎客户端与工作区快照](engine-client-lifecycle-and-workspace-snapshot.md) 与 `native-run.js` 共同管理：

1. `index.js` 在 `submit` 时校验 `batchProvider`、`batchModel`、`llmRef.stream` 与 reasoning effort 档位，并把 `llmRef` 作为 `deps.llm` 传入 `runNativeJob`。
2. `native-run.js` 在完成环境/锁检查、增量决议和工作区快照之后调用 `startLlmBridge`，传入 `llm`、`provider`、`model`、`reasoningEffort`、`effortByStage`、`emptyStreakLimit`、`timeoutMs` 与 `onLog`。
3. `index.js` 的 `deps.engineFor({ bridge })` 调用 `nativeEnginePlan(channel, { bridge, model, clusterModel })`，把 `bridge.url`、`bridge.placeholderKey` 与编译模型名写入引擎子进程环境变量 `CODEWIKI_BASE_URL`、`CODEWIKI_API_KEY`、`CODEWIKI_MAIN_MODEL`、`CODEWIKI_CLUSTER_MODEL`，并设 `CODEWIKI_NO_KEYRING=1`、`PYTHONIOENCODING=utf-8`、`PYTHONUTF8=1`。
4. `runEngine` 启动 `entry.py` 与引擎通信（详见 [引擎客户端生命周期](engine-client-lifecycle-and-workspace-snapshot.md)）；每收到一帧进度就调用 `bridge.setStage(p.stage)`。
5. 引擎退出后在 `finally` 中先取 `bridge.stats()` 再 `bridge.close()`——必须先关闭引擎再关桥，否则还在读流的引擎会拿到 502。统计里的 `emptyResponses`、`rateLimitFailures`、`lastRateLimit` 等进入终态证据，驱动 [质量门与结果契约](quality-gate-proofreading-and-result-contract.md) 和 429 接力。

## 3. HTTP 协议面

`startLlmBridge` 返回 `{ url, placeholderKey, port, stats(), setStage, close() }`；注意返回对象**不含** `model` 字段，引擎的模型名必须由 `index.js` 显式从配置中注入。

| 方法与路径 | 鉴权 | 行为 |
| --- | --- | --- |
| `GET /healthz` | 无 | 返回 `{ ok: true, provider, model }`，桥自身存活检查，不含任何模型凭证信息 |
| `GET /v1/models` | 占位 key | 返回 `{ object: 'list', data: [{ id: model, object: 'model', owned_by: provider }] }`，供引擎/探针连通性检查 |
| `POST /v1/chat/completions` | 占位 key | 核心端点：`stream` 缺省/false 走非流式 JSON，`stream: true` 走 SSE 流 |
| 其它路径 | `/v1` 下需占位 key | `404` + `errorBody('unsupported route: ...', 'invalid_request_error')` |

准入闸门：`/v1` 下所有请求都要带 `Authorization: Bearer <token>`，且 token 必须匹配 `PLACEHOLDER_KEY_PATTERN = /^dsh-bridge-[a-z0-9-]+$/` 并**严格等于**本次启动生成的 `placeholderKey`。否则记 `stats.authRejected++` 并返回 `401 invalid_api_key`。请求体上限 `MAX_BODY_BYTES = 32 MiB`，超限返回 `413`；单模型调用默认超时 `DEFAULT_TIMEOUT_MS = 10 * 60 * 1000`。

只实现引擎真正用到的协议子集，不假装完整 OpenAI；桥在熔断态、非法 JSON、转换失败、上游失败时统一返回 OpenAI 风格错误体 `{ error: { message, type, code } }`，引擎按 `status + error.message` 记账。

## 4. 纯转换层（`lib/engine/openai-bridge.js`）

### 4.1 请求方向：OpenAI 请求体 → `GenerateOptions`

`toLlmRequest({ provider, model, reasoningEffort, body })` 校验 `provider`、`model` 与非空 `messages` 数组，输出不含 `signal` / `sessionId` / `apiKey` 的 `GenerateOptions` 子集：

| OpenAI 字段 | DSH 字段 | 关键细节 |
| --- | --- | --- |
| `role: 'system' | 'developer'` | `system: string` | 所有 system 消息抽到 one-shot 的 `system` 槽，多条以 `\n` 拼接；`system` 之外的消息必须非空，否则抛错 |
| `role: 'user'` | `messages[].role = 'user'`, `content: ContentBlock[]` | `content` 可为 string 或 parts 数组；`image_url` 等非文本部分显式跳过（引擎只发文本） |
| `role: 'assistant'` + `tool_calls` | `messages[].role = 'assistant'` + `tool-call` 块 | `content` 为 null 时仍必须保留消息，否则工具调用链断链；`arguments` 保持**原始 JSON 字符串**（DSH `ToolCallBlock.arguments` 即 raw string，提前 parse 会破坏增量拼接） |
| assistant 消息的 `source` | `{ kind: 'model', provider, model }` | 必填：宿主 `LlmRuntime.forAdapter()` 无条件读 `message.source.replayState`；桥无 replay 能力，只填 `provider`/`model`，**不伪造** `replayState` |
| `role: 'tool'` | `messages[].role = 'tool'`, `toolCallId`, `isError` | `tool_call_id` 必须对上，否则工具循环断链；`is_error === true` 映射到 `isError` |
| `tools[].function` | `tools: ToolSchema[]` | 缺这一步 agentic 工具循环会退化成空谈；缺 `name` 的条目跳过，空数组返回 `undefined` |
| `temperature` / `max_tokens` / `stop` | `temperature` / `maxTokens` / `stop` | 按数字/数组类型透传；`reasoningEffort` 由路由（桥按阶段选档）注入 |

### 4.2 响应方向：DSH `StreamChunk` → OpenAI

`foldChunks` 是流式与非流式共用的折叠中间态：`text`、`finish`、`usage`、`calls(index → {id, name, args})`。

- `text-delta` 累加正文；`tool-call-delta` 按 `index` 拼接 `argumentsDelta`；`usage` / `finish` 只记录最后一条。
- `reasoning-delta`、`block-start`、`block-end` 不进正文，也不映射成 SSE 帧——思考内容不该出现在文章正文里。
- 工具调用折叠后**只保留带 `name` 的调用**（引擎无法执行无 name 调用）；`id` 缺失时补随机 `call_xxx`，`args` 空时补 `'{}'`。

| 输出函数 | 语义 |
| --- | --- |
| `chunksToCompletion({ id, model, chunks })` | 整条流折叠成 `chat.completion`；纯工具调用时 `content: null`（而非空串）；`finish_reason` 由 `finishReasonToOpenAI` 映射（`tool-calls → tool_calls`、`max-tokens → length`、`stop/null → stop`），非终止型 `error`/`aborted` 必须先经 `finishFailureToHttp` 转错误，否则抛错 |
| `streamChunkToSse(c, { id, model, created })` | 单个 chunk → SSE 帧数组，**不补 `finish_reason`，不补 `[DONE]`**。逐帧中转时若替中间分片补结束帧，OpenAI 客户端会误判本轮结束（工具调用还没发完就被截断）；这与「整条流已结束才补结束帧」的 `chunksToSse` 语义严格区分 |
| `usageToOpenAI(usage)` | DSH `TokenUsage` 的 `inputTokens` **不含缓存**，而 OpenAI `prompt_tokens` 含缓存，故 `prompt_tokens = inputTokens + cacheReadTokens + cacheWriteTokens`，`prompt_tokens_details.cached_tokens = cacheReadTokens` |

`finishFailureToHttp(reason)` 把 `finish { reason: { kind: 'error' | 'aborted', failure } }` 翻译为 HTTP 错误描述 `{ status, message, code, retryable, retryAfterMs?, type }`：

- DSH 适配器把 `EMPTY_RESPONSE`、`RATE_LIMIT`、`SERVER`、`TIMEOUT`、`TRANSPORT` 等统一以 `finish` 终止流而不抛异常。若桥把它折成 `200 + 空 content`，客户端既不会重试，Python 还会把它当成「模型空产出」累计，触发整轮误熔断。
- 状态码：显式 4xx/5xx 优先；否则按 code 推断（`RATE_LIMIT` / `ACCOUNT_QUOTA` / `QUOTA` → 429；`AUTH` / `INVALID_CREDENTIAL` / `MISSING_CREDENTIAL` / `ACCOUNT_TOKEN_INVALID` → 401；`INVALID_REQUEST` / `UNSUPPORTED_OPTION` / `UNSUPPORTED_REASONING_EFFORT` / `CONTEXT_WINDOW_EXCEEDED` / `INVALID_MODEL_MAX_TOKENS` → 400；`TIMEOUT` → 504；其余 502）。
- `retryable`：`reason.kind !== 'aborted'` 且（`EMPTY_RESPONSE` / `RATE_LIMIT` / `SERVER` / `TIMEOUT` / `TRANSPORT` / `STREAM_CLOSED` / `MALFORMED_RESPONSE` 或 `408` / `409` / `429` / `>=500`）；`providerRetryAfterMs` 透出为 `retryAfterMs`。

## 5. 单次请求生命周期

```mermaid
sequenceDiagram
  participant E as FSoft 引擎 (Python)
  participant B as llm-bridge.js
  participant O as openai-bridge.js
  participant L as 宿主 llm.stream

  E->>B: POST /v1/chat/completions (Bearer 占位 key)
  B->>B: bearerOf + PLACEHOLDER_KEY_PATTERN 校验
  alt stats.tripped
    B-->>E: 400 empty_response_breaker（不读 body、不打上游）
  else 准入通过
    B->>B: readBody <= 32 MiB, JSON.parse
    B->>O: toLlmRequest({provider, model, reasoningEffort: effortOf(currentStage), body})
    O-->>B: GenerateOptions（无 apiKey）
    loop 退避重试 attempt <= retryBudget
      B->>L: llm.stream({...options, signal: ac.signal})
      alt 首个正文/工具分片前失败
        L-->>B: finish(error) 或异常
        B->>O: finishFailureToHttp
        B-->>E: HTTP 4xx/5xx（SDK 可重试或判停）
      else 收到 text-delta / tool-call-delta
        L-->>B: StreamChunk
        B->>O: streamChunkToSse（仅 stream=true）
        O-->>B: SSE 帧
        B-->>E: 200 + SSE 帧（只写一次头）
        B->>B: firstProduceAt / produced = true
      end
    end
    alt 非流式成功
      B->>O: chunksToCompletion
      O-->>B: chat.completion JSON
      B-->>E: 200 JSON
    else 流式成功
      B-->>E: data: [DONE]
    end
    B->>B: markProduced() + finish(200)
  end
```

流式缓冲策略（`buffered` / `streamLive`）：在**首个产出型 chunk**（`text-delta` 或 `tool-call-delta`）到达之前，所有 chunk 先缓存而不写 HTTP 200 头。这样若失败只带 `reasoning` / `usage` / `finish`，桥仍可直接回 HTTP 状态码让 OpenAI SDK 按状态重试；一旦 `streamLive`，后续 chunk 逐帧转发；若流已写出部分正文后才失败，**不重试**（避免正文重复拼接），改为发 OpenAI 标准流内 error 对象（`code` 用十进制状态码让 pydantic-ai 的 `stream_error` 还原状态）与 `data: [DONE]`。

取消与超时（`onClientGone` / `onReqAbort`）：

- `res.on('close', onClientGone)`：客户端在响应未写完时断开，通过请求级 `AbortController`（`reqAc`）中止整个请求周期（含重试退避的 `sleep(delay, reqAc.signal)`），记 `finish(499)` 与 `stats.lastError = 'client disconnected'`。
- 每次重试尝试创建子 `AbortController`；`onReqAbort` 把 `reqAc.signal` 的 abort 传播给 `ac`；`timeoutMs` 定时器到点也 abort `ac`，超时记 `504 TIMEOUT`。
- 上游流被 `signal` 中止后可能不抛错而直接结束迭代：若 `ac.signal.aborted` 而 `failure` 为空，仍必须补失败，绝不能落进 `200` 成功出口；若是客户端断连则走 `finishClientGone`，若是超时则构造 504。

## 6. 重试、熔断与限流协同

桥内维护三层保护，用于弥补 pydantic-ai agent 层不重试 `ModelHTTPError`、OpenAI SDK 默认 `max_retries=2` 退避不足 1 秒的缺口；常量默认值为 `DEFAULT_UPSTREAM_RETRIES = 4`、`DEFAULT_EMPTY_STREAK_LIMIT = 3`、`DEFAULT_UPSTREAM_BREAKER_LIMIT = 12`。

```mermaid
flowchart TD
  A["单次引擎请求"] --> B{"stats.tripped?"}
  B -->|是| C["400 empty_response_breaker<br/>rejectedAfterBreak++，不打上游"]
  B -->|否| D["调用 llm.stream（最多 1 + upstreamRetries 次）"]
  D --> E{"上游失败?"}
  E -->|否| F["markProduced()：有产出则 emptyStreak-1<br/>否则 emptyResponses++ / emptyStreak++"]
  F --> G{"emptyStreak >= limit 或<br/>upstreamErrorStreak >= breaker?"}
  G -->|是| H["stats.tripped = true<br/>后续请求直接 400"]
  G -->|否| I["返回 OpenAI 200"]
  E -->|是 429 且非额度耗尽| J["isRateLimitFailure = true<br/>不等待不重试，立即回 429<br/>rateLimitFailures++"]
  E -->|是 可恢复错误且未超预算| K["retryDelayMs 退避后重发<br/>upstreamRetries++"]
  K --> D
  E -->|是 其余失败| L["noteUpstreamFailure<br/>upstreamErrorStreak++"]
  L --> M{"连续失败 >= upstreamBreaker?"}
  M -->|是| H
  M -->|否| N["回 HTTP 或流内 error"]
  J --> O["引擎 channel_breaker 判整轮结束<br/>index.js afterRateLimitOutcome 自动接力"]
```

### 6.1 空产出熔断与衰减语义

「空产出」指一次调用既无正文、也无工具调用——只吃 `reasoning` 的调用也算空，因为它既不能让引擎写文章，也已经在计费。

- `emptyStreak` 采用**衰减**而非「有产出即清零」，与 Python 侧 `ChannelBreaker.note` 保持同一语义：多个环节共享通道时，健康流量会不断把故障计数冲回 0，导致熔断永不触发；衰减语义下空产出与正常产出 1:1 交替时计数持平，故障占比过半才持续上涨，通道真恢复时照样归零。
- 仅在上游**正常结束**出口调用 `markProduced`；中途失败由 `failures` 记账，既不累计空产出，也不清零熔断游程。
- 阈值默认 3（`emptyStreakLimit = 0` 可关闭）：真机实测正常任务最大游程 1、故障任务 27，中间没有过渡带。桥与引擎侧必须收到同一个值（`native-run.js` 同时传给 `startLlmBridge` 与引擎 payload `emptyStreakLimit`），否则会出现「引擎还认为通道健康、桥已全部拒绝」的窗口。
- 熔断后返回 `400` + `error.code = 'empty_response_breaker'`：OpenAI SDK 只对 `408` / `409` / `429` / `>=500` 自动重试，`>=500` 还会被 pydantic-ai 归成 `ModelUnavailableError` 命中 `FallbackModel`，导致同一坏上游反复烧额度；`400` 是唯一既不重试也不进 fallback 分类的拒绝码。引擎侧 `channel_breaker.py` 读到该 code 即整轮判停，已写文章照常落盘。
- `noteUpstreamFailure` 独立累计 `upstreamErrors` / `upstreamErrorStreak`，连续达 `upstreamBreakerLimit`（默认 12）同样置 `stats.tripped`，覆盖「持续失败（含不可自动恢复的 4xx 配置/额度错误被各叶子反复撞）」场景，避免每个叶子各自烧完重试预算。
- 退避 `retryDelayMs` 优先用上游 `retryAfterMs`（上限 60s），否则 `min(baseMs * 2^attempt, 15000)` 加抖动（base 800ms），且可被 `reqAc.signal` 打断。

### 6.2 429 限流与渠道级拒绝

`isRateLimitFailure(failure)`：`code === 'RATE_LIMIT'` 或 `status === 429`，但**排除** `ACCOUNT_QUOTA` / `QUOTA`（额度耗尽虽也映射 429，重提只会白撞上游）。这类可恢复限流在桥内**不重试也不等待**，立即回 429；引擎的 `channel_breaker` 判整轮结束，`native-run.js` 把 `rateLimited`、`rateLimitFailures`、`rateLimitRetryAfterMs`、`rateLimitMessage`、`rateLimitChannelRejection` 写入终态证据，`index.js` 的 `afterRateLimitOutcome` / `decideRateLimitRelay` / `rateLimitRetryWaitMs` 自动重新提交同仓库任务接力（连续 3 个任务都 429 才等冷却，默认 60s，上限 30 分钟）。

`isChannelRejectionFailure(failure)` 识别池化账号访问拒绝（`access_rejected` / `[U002]` / `4011`）：它常被映射成 429，但立刻重提照样被拒，因此 `stats.lastRateLimit.channelRejection = true`，上层停止自动接力并提示更换模型/渠道，避免密集重提连续撞墙。

## 7. 阶段档位与可观测性

- `setStage(stage)` 记录 `native-run.js` 在 `onProgress` 中同步过来的当前引擎阶段；`effortOf(stage)` 优先取 `effortByStage[stage]`，缺省回落到 `reasoningEffort`。配置入口见 `cordis.patch.yml` 的 `batchReasoningEffort` 与 `effortByStage`，以及 `index.js` 的 `Config` schema。
- `stats()` 快照字段：`requests`、`streamRequests`、`authRejected`、`failures`、`emptyResponses`、`emptyStreak`、`emptyStreakMax`、`rejectedAfterBreak`、`tripped`、`lastError`、`upstreamErrors`、`upstreamRetries`、`upstreamErrorStreak`、`rateLimitFailures`、`lastRateLimit`。
- 每次请求结束的 `finish(status)` 输出结构化日志：`method`、`path`、`status`、`ms`，以及有值时附 `tools`（`summarizeToolCalls` 只含最多 4 个工具名与参数前 40 字符摘要，不含正文）、`ttftMs`（首产出分片等待）、`decodeMs`（首产出到收尾的生成时间）、`chunks` / `chunkTotal`（chunk 类型计数，是区分「上游空产出」与「桥丢包」的唯一手段）、`usage`。正文一律不落日志。
- 特殊事件日志：`kind: 'upstream-error'`、`kind: 'upstream-retry'`、`kind: 'empty-breaker'`。`onLog` 回调异常被吞掉，日志失败不影响请求。

## 8. 配置与依赖

| 配置项 / 契约 | 来源 | 作用 |
| --- | --- | --- |
| `batchProvider` / `batchModel` / `batchReasoningEffort` / `effortByStage` | `cordis.patch.yml` 与 `index.js::Config` | 决定 `llm.stream` 路由与阶段思考档位；`submit` 时校验非空与档位合法性 |
| `emptyStreakLimit` | `index.js::Config`（默认 3，0–20） | 桥与引擎共同的连续空产出熔断阈值 |
| `tools/fsoft-engine/setup-env.sh` | 环境准备脚本 | 在独立 venv 里按冻结快照安装 FSoft 引擎并做 `pip check` 与 import 冒烟；环境不闭合时 `entry.py` 的 `doctor` 以 `engine-deps` 明确失败，不进入模型调用 |
| `CODEWIKI_BASE_URL` / `CODEWIKI_API_KEY` / `CODEWIKI_MAIN_MODEL` / `CODEWIKI_CLUSTER_MODEL` | `index.js::nativeEnginePlan` | 引擎侧唯一模型通道；`entry.py::_model_config` 只读这些环境变量并显式设置 `provider: 'openai-compatible'`，`fallback_model` 显式给主模型以避免上游 `create_fallback_models` 崩溃 |

运行前置条件见 构建、打包与配置（`package.json` 要求 Node `>=24.9.0`，`cordis.patch.yml` 描述 bundle 合并与 `codewiki` 配置覆盖方式）；引擎环境细节见 FSoft 引擎探针工具与夹具。

## 9. 与其他模块的协作关系

- [引擎客户端生命周期与工作区快照](engine-client-lifecycle-and-workspace-snapshot.md)：`runEngine` 启动 `entry.py`、转发进度帧并判定超时/静默/取消；桥与引擎的进程生命周期在其外层由 `native-run.js` 编排。
- [原生运行时进程与输出支持](native-runtime-process-and-output-support.md)：进程树终止与输出别名管理，与桥同为「LLM 与原生运行时桥接」的两半。
- Python 引擎运行时：`entry.py::_model_config` 消费桥注入的环境变量，`channel_breaker.py::ChannelBreaker` 与桥的 `empty_response_breaker` / 429 判停协同。
- [质量门、校对与结果契约](quality-gate-proofreading-and-result-contract.md)：桥统计（`emptyResponses`、`rateLimitFailures`）作为证据进入结果契约与终态判定。
- [计划应用与 Wiki 文档维护](plan-application-and-wiki-documentation-maintenance.md)：桥熔断后已写文章照常由质量门与落地器处理，未消费变化留待下一轮增量。
- 扩展入口与生命周期：宿主 `llm` 服务与任务取消信号的源头。