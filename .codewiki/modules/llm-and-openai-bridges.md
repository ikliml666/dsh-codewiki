---
title: LLM 桥与 OpenAI 协议转换层
type: module
source_files:
  - lib/engine/llm-bridge.js
  - lib/engine/openai-bridge.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Generation_and_Quality_Pipeline/engine_javascript_orchestration_and_quality/LLM_and_OpenAI_Bridges.md
---
# LLM 桥与 OpenAI 协议转换层

本模块是插件与原生 Python 引擎之间的**模型通道**，由两个文件组成、职责严格分离：

- `lib/engine/openai-bridge.js`：无 I/O、无网络、无凭证的**纯转换层**，负责 OpenAI-compatible 请求体 ↔ DSH `GenerateOptions` / `StreamChunk` 双向翻译，使协议细节可被单元测试钉死。
- `lib/engine/llm-bridge.js`：进程内 HTTP 服务（「阶段 1B 薄桥」），监听 `127.0.0.1` 随机端口，把引擎的 OpenAI-compatible 请求翻译成宿主 `llm.stream(GenerateOptions)`，并把 DSH chunk 流转回 OpenAI 响应；同时承载重试、熔断、备选模型切换与阶段思考档位等韧性策略。

**凭证边界（最核心的不变量）**：桥不读任何凭证文件、不接收真实 `api_key`、不转发 `Authorization` 头。真实凭证只存在于宿主 provider 内部，桥通过注入的 `llm` 对象间接触发调用。引擎侧只拿到 `http://127.0.0.1:<随机端口>/v1` 与一个每次启动随机生成、不落盘、不进日志的占位 key（`dsh-bridge-<64 位十六进制字符>`），其唯一作用是让引擎的 OpenAI 客户端肯发请求。绑定 `127.0.0.1`、随机端口与占位 key 校验三者共同构成「用宿主凭证换任意模型调用」开关的准入闸门，缺一即相当于把宿主凭证开放给本机任意进程。

关于桥在整个编译裁决链中的位置，见 [Engine 执行编排](engine-execution-orchestration.md)；关于运行环境探测与锁校验，见 [清单、锁定与工作区快照](manifest-locking-and-workspace-snapshots.md)；关于桥熔断与引擎侧 `channel_breaker` 的配合，见 [Python 引擎分析运行时](engine-python-analysis-runtime.md)。

## 1. 架构与组件关系

```mermaid
flowchart LR
  subgraph Host["宿主进程"]
    LLM["宿主 llm 服务<br/>llm.stream(GenerateOptions)<br/>持有真实凭证"]
    NR["native-run.js<br/>runNativeJob"]
    BR["llm-bridge.js<br/>startLlmBridge<br/>127.0.0.1 随机端口"]
    TR["openai-bridge.js<br/>纯转换层"]
    CFG["cordis.patch.yml / index.js Config<br/>provider / model / fallback / effortByStage"]
  end
  subgraph Engine["Python 引擎子进程"]
    PY["lib/engine/python/entry.py<br/>OpenAI-compatible 客户端"]
    CB["channel_breaker.py<br/>进程级空产出压力计数"]
  end
  CFG --> NR
  NR -->|"创建桥，注入 llm"| BR
  NR -->|"nativeEnginePlan 注入<br/>CODEWIKI_BASE_URL / API_KEY / MAIN_MODEL"| PY
  NR -->|"onProgress 同步 p.stage<br/>bridge.setStage()"| BR
  BR -->|"toLlmRequest / streamChunkToSse<br/>finishFailureToHttp"| TR
  TR -->|"GenerateOptions + signal"| LLM
  LLM -->|"StreamChunk 异步迭代"| BR
  PY -->|"POST /v1/chat/completions<br/>Bearer 占位 key"| BR
  BR -->|"OpenAI JSON 或 SSE"| PY
  PY --> CB
  BR -->|"400 empty_response_breaker<br/>429 限流 立即不重试"| CB
```

桥的生命周期由 `native-run.js` 的 `runNativeJob` 严格管理：

1. 环境与锁校验通过、增量决议与水合完成后，调用 `startLlmBridge`（依赖注入为 `deps.bridge`），失败即以 `engine-model` 结束本轮。
2. 以 `deps.engineFor({ requestId, bridge })` 生成引擎子进程描述；`index.js` 的 `nativeEnginePlan` 把 `bridge.url`、`bridge.placeholderKey` 与显式传入的 `model` 写入 `CODEWIKI_BASE_URL`、`CODEWIKI_API_KEY`、`CODEWIKI_MAIN_MODEL`、`CODEWIKI_CLUSTER_MODEL`，并设 `CODEWIKI_NO_KEYRING=1` 禁止引擎自己翻凭证库。
3. 引擎每帧 `onProgress` 都调用 `bridge?.setStage?.(p.stage)`，把当前契约阶段同步给桥用于选取思考档位。
4. `finally` 中先 `bridge.stats()` 再 `await bridge.close()`：必须在引擎退出后关桥，否则仍在读流的引擎会拿到 502；取不到统计或关不掉视为异常，不吞掉「空产出」的成因。

## 2. 纯转换层 `openai-bridge.js`

`openai-bridge.js` 导出 `PLACEHOLDER_KEY_PATTERN` 与一组纯函数，不执行任何网络调用，也不接触凭证。

### 2.1 请求方向：OpenAI 请求体 → `GenerateOptions`

`toLlmRequest({ provider, model, reasoningEffort, body })` 返回不含 `signal` / `sessionId` / `apiKey` 的 `GenerateOptions` 子集；`signal` 由桥层附加。

| 转换点 | 规则与原因 |
| --- | --- |
| `system` / `developer` 消息 | 抽到顶层 `system` 槽并以 `\n` 拼接，符合 DSH 的 one-shot 语义；除 system 外无消息时抛错 |
| `user` 消息 | `contentToBlocks` 摊平 `string` 或 `parts` 数组；`image_url` 等非文本部分显式跳过（引擎只发文本） |
| `assistant` 消息 | `tool_calls` → `content` 中的 `tool-call` 块，`arguments` 保持原始 JSON **字符串**（DSH 的 `ToolCallBlock.arguments` 即 raw JSON string，提前 parse 会破坏增量拼接）；即使 `content` 为 `null` 也必须保留消息，否则工具调用链断 |
| `assistant.source` | 必须填 `{ kind: 'model', provider, model }`：宿主 `LlmRuntime.forAdapter()` 无条件读 `message.source.replayState`，缺 `source` 会抛 `Cannot read properties of undefined (reading 'replayState')` 使整轮判错；桥无 replay 能力，**不伪造** `replayState` |
| `tool` 消息 | → `ToolResultMessage`，`tool_call_id` → `toolCallId`，`is_error === true` → `isError`，`callId` 必须对上否则工具循环断链 |
| `tools[].function` | → `ToolSchema`（`name` / `description` / `parameters`），缺这一步 agentic 工具循环退化成空谈 |
| 其它参数 | `temperature` → `temperature`、`max_tokens` → `maxTokens`、`stop` 数组逐项转字符串、`reasoningEffort` 原样透传 |

`PLACEHOLDER_KEY_PATTERN = /^dsh-bridge-[a-z0-9-]+$/` 是占位键的格式约束；桥层除格式校验外还做与本次生成 key 的严格相等比较。

### 2.2 响应方向：DSH `StreamChunk` → OpenAI 响应

`foldChunks(chunks)` 把整条流折叠为 `{ text, finish, usage, toolCalls }`，非流式与流式共用同一套语义：

- `text-delta` 拼接正文；`tool-call-delta` 按 `index` 聚合并拼接 `argumentsDelta`，**只保留带 `name` 的调用**（无 `name` 的调用引擎无法执行），`id` 缺失时生成 `call_xxx` 兜底。
- `reasoning-delta` / `block-start` / `block-end` 不进正文，避免思考内容污染文章。
- `usage` 字段映射：DSH 的 `inputTokens` 是**不含缓存**的净输入，而 OpenAI 的 `prompt_tokens` 含缓存，故 `prompt_tokens = inputTokens + cacheReadTokens + cacheWriteTokens`，`prompt_tokens_details.cached_tokens = cacheReadTokens`。
- `chunksToCompletion({ id, model, chunks })` 输出非流式 `chat.completion`；纯工具调用时 `content: null` 而非空串。
- `finishReasonToOpenAI(reason)` 仅接受 `tool-calls` / `max-tokens` / `stop` / 空值，映射为 `tool_calls` / `length` / `stop`；`error` / `aborted` 等非终止型 reason 必须先经 `finishFailureToHttp` 转为错误响应，绝不允许把非标准 `finish_reason` 发给 OpenAI 客户端（pydantic-ai 校验会失败）。

### 2.3 错误语义映射 `finishFailureToHttp`

DSH 适配器把上游零正文（`EMPTY_RESPONSE`）、限流（`RATE_LIMIT`）、5xx（`SERVER`）、超时/断流（`TIMEOUT` / `TRANSPORT`）统一以 `finish { reason: { kind: 'error', failure } }` 终止流，而不是抛异常。若桥把它折成 HTTP 200 + 空 `content`，客户端不会重试，Python 还会把它记成「模型空产出」累计触发整轮熔断。

`finishFailureToHttp(reason)` 对 `kind === 'error' | 'aborted'` 返回 `{ status, message, code, retryable, retryAfterMs?, type }`：

- 状态码优先取 `failure.status`（400–599 整数），否则按 `code` 推断：`RATE_LIMIT` / `ACCOUNT_QUOTA` / `QUOTA` → 429；`AUTH` / `INVALID_CREDENTIAL` / `MISSING_CREDENTIAL` / `ACCOUNT_TOKEN_INVALID` → 401；`INVALID_REQUEST` / `UNSUPPORTED_OPTION` / `UNSUPPORTED_REASONING_EFFORT` / `CONTEXT_WINDOW_EXCEEDED` / `INVALID_MODEL_MAX_TOKENS` → 400；`TIMEOUT` → 504；其余 → 502。
- `retryable`：`reason.kind === 'aborted'` 恒为不可重试；其余在 `EMPTY_RESPONSE` / `RATE_LIMIT` / `SERVER` / `TIMEOUT` / `TRANSPORT` / `STREAM_CLOSED` / `MALFORMED_RESPONSE` 或状态码 408 / 409 / 429 / ≥500 时为可重试。
- `retryAfterMs` 取 `failure.providerRetryAfterMs`（正数才带出）。
- `type`：429 → `rate_limit_error`，<500 → `invalid_request_error`，≥500 → `upstream_error`。

### 2.4 流式逐帧转换 `streamChunkToSse`

`streamChunkToSse(c, { id, model, created })` 把单个 chunk 映射为 SSE 帧数组（`sseFrame` 生成 `data: ...\n\n`）：

- `text-delta` → `delta.content`，首帧带 `role: 'assistant'`；`finish_reason: null`。
- `tool-call-delta` → `delta.tool_calls[0]`（含 `index`、`id`、`function.name`、`function.arguments`），`finish_reason: null`。
- `usage` → `choices: []` 且带 `usage` 的帧。
- `finish` → 带 `finish_reason` 的空 `delta` 帧。
- 其余类型返回 `[]`。

**逐帧转发绝不补 `finish_reason`，也不补 `[DONE]`**：`[DONE]` 由桥在整条流正常结束后单独写出。若在中间分片后提前补结束帧，OpenAI 客户端会认为「这一轮到此为止」，工具调用还没发完就被截断。

## 3. HTTP 桥 `llm-bridge.js`

### 3.1 启动契约与协议面

`startLlmBridge(opts)` 校验 `llm.stream` 为函数、`provider` 与 `model` 非空，返回 Promise，解析为：

```js
{ url: 'http://127.0.0.1:<随机端口>/v1', placeholderKey, port, stats(), setStage(stage), close() }
```

`server.listen(0, '127.0.0.1')` 分配随机端口；`placeholderKey = 'dsh-bridge-' + randomBytes(32).toString('hex')` 每次启动随机生成。

| 路由 | 准入 | 行为 |
| --- | --- | --- |
| `GET /healthz` | 无需 key | 200 `{ ok: true, provider, model }`，不含任何模型凭证信息 |
| `GET /v1/models` | 占位 key | 200 `{ object: 'list', data: [{ id: model, object: 'model', owned_by: provider }] }`，供引擎/探针连通性检查 |
| `POST /v1/chat/completions` | 占位 key | 主通道，支持 `stream` 缺省/false 的非流式与 `stream: true` 的 SSE；请求体上限 `MAX_BODY_BYTES = 32MB`（超限 413） |
| 其它 `/v1*` 或其它路径 | `/v1*` 先校验 key | 404 `unsupported route` |

`bearerOf(req)` 从 `Authorization: Bearer <token>` 中提取 token **仅用于校验占位 key**，取完即弃，绝不写入日志、不放入请求对象、不传给 `llm`；401 错误体固定为 `invalid bridge key`，不回显收到的 key，避免把用户误配的真实 key 写进日志。所有 `/v1` 请求在路由分发前统一过这道闸门。

### 3.2 核心内部组件

| 组件 | 职责 |
| --- | --- |
| `setStage(stage)` | 记录当前引擎阶段 `currentStage`，供 `effortOf(stage)` 从 `effortByStage[stage]` 选思考档位，缺省回落 `reasoningEffort`；由 `native-run.js` 在 `onProgress` 中同步调用 |
| `onClientGone()` | 监听 `res.on('close')`，响应未写完时触发请求级 `reqAc.abort()`；取消信号覆盖整个请求周期（含重试退避），以 499 `client disconnected` 收尾 |
| `onReqAbort()` | 把 `reqAc.signal` 的取消转发给单次尝试的 `AbortController`，其 `signal` 直接传入 `llm.stream({ ...reqOptions, signal })`；同时由 `timeoutMs`（默认 10 分钟）定时器触发 `ac.abort()` 并标记 `timedOut` → 504 `TIMEOUT` |
| `sleep(ms, signal)` | 可被 `reqAc.signal` 立即打断的退避等待，避免取消/客户端断连时悬挂在退避里 |
| `retryDelayMs(err, attempt, baseMs)` | 优先用上游 `retryAfterMs`（上限 60s），否则指数退避 `baseMs * 2^attempt`（上限 15s）+ 抖动 |
| `summarizeToolCalls(chunks)` | 仅用于日志：按 `index` 聚合工具调用摘要（工具名与 `command` / `path` / `file_path` / `name` / `query` / `component_ids` 等参数前 40 字符），不含正文，最多 4 条、240 字符 |
| `noteOutcome(produced)` | 空产出衰减计数（见 3.4），仅在「上游正常结束」出口调用；中途失败不计数也不清零 |
| `noteUpstreamFailure(err)` | 累加 `upstreamErrors` / `upstreamErrorStreak`，记录 `lastError`，连续达 `upstreamBreakerLimit` 即熔断本轮 |
| `switchToFallback(reason)` | 粘滞切到备选模型：置 `activeTarget = 'fallback'`，累加 `switchesToFallback`，清零空产出与上游失败游程，写 `model-switch` 日志 |

### 3.3 请求处理与失败决策流程

```mermaid
flowchart TD
  A["收到请求"] --> B{"GET /healthz?"}
  B -->|是| Z["200 ok"]
  B -->|否| C{"/v1 路径?"}
  C -->|是| D{"Bearer 等于 placeholderKey?"}
  D -->|否| E["401 invalid_api_key<br/>authRejected++"]
  D -->|是| F{"GET /v1/models?"}
  C -->|否| G["404"]
  F -->|是| H["200 模型列表"]
  F -->|否| I{"POST /v1/chat/completions?"}
  I -->|否| G
  I -->|是| J{"stats.tripped?"}
  J -->|是| K["400 empty_response_breaker<br/>rejectedAfterBreak++"]
  J -->|否| L["readBody 32MB + JSON.parse<br/>toLlmRequest({provider, model, reasoningEffort: effortOf(currentStage)})"]
  L --> M["重试循环 attempt = 0..upstreamRetries"]
  M --> N["llm.stream({...reqOptions, signal: ac.signal})<br/>逐 chunk 分类计数"]
  N --> O{"出现 failure?"}
  O -->|否| P["200 成功<br/>upstreamErrorStreak = 0<br/>noteOutcome(produced)"]
  P --> Q{"空产出达阈值且主模型有备选<br/>且未开流?"}
  Q -->|是| R["switchToFallback<br/>attempt = -1 重发"]
  Q -->|否| S["非流式回 JSON / 流式回 [DONE]"]
  O -->|是| T{"主模型不可用且有备选<br/>未开流且命中 401/403/404/429/重试耗尽?"}
  T -->|是| R
  T -->|否| U{"isRateLimitFailure?"}
  U -->|是| V["记录 lastRateLimit<br/>立即回 429，不重试不等待"]
  U -->|否| W{"流式已写出正文?"}
  W -->|是| X["发流内 error 帧 + [DONE]"]
  W -->|否| Y{"retryable 且 attempt < retryBudget<br/>且未熔断?"}
  Y -->|是| AA["sleep(retryDelayMs)<br/>attempt++ 重发"]
  Y -->|否| AB["noteUpstreamFailure<br/>sendHttpError"]
```

关于 `429` 的关键设计：`isRateLimitFailure(failure)` 对 `code === 'RATE_LIMIT'` 或 `status === 429` 返回 true，但显式排除 `ACCOUNT_QUOTA` / `QUOTA`（额度耗尽重提只会白撞上游）。命中后桥**不等待也不重试**，立刻把 429 回给引擎并记录 `lastRateLimit`（含 `status`、`code`、`message`、`retryAfterMs`、`channelRejection`、`at`）；引擎侧 `channel_breaker` 判整轮结束，再由 `index.js` 的 `afterRateLimitOutcome` / `decideRateLimitRelay` 自动重新提交任务接力。参见 [扩展宿主接口与作业控制](extension-host-interface-and-job-control.md)。

`isChannelRejectionFailure(failure)` 识别 `access_rejected` / `[U002]` / `4011` 等渠道级访问拒绝（常被映射成 429），在 `lastRateLimit` 中标记 `channelRejection: true`，使上层停止自动接力，避免密集重提连续撞墙。

### 3.4 熔断与备选模型策略

**空产出定义**：一次调用既无正文（`text-delta`）也无工具调用（`tool-call-delta`），只吃 `reasoning` / `usage` / `finish` 也算空产出——它既不能让引擎写文章，也已在计费，正是要熔断的调用。

**衰减计数语义**（与 Python 侧 `ChannelBreaker` 一致）：有产出时 `emptyStreak = max(0, emptyStreak - 1)`，无产出时 `emptyStreak++` 并更新 `emptyStreakMax`。不用「有产出即清零」是因为多个环节共享通道时，健康叶子流量会不断把故障计数冲回 0，熔断永不触发；衰减语义下空产出与正常产出 1:1 交替时计数持平，故障占比过半才持续上涨，通道真恢复时照样归零。

| 参数 | 默认值 | 语义 |
| --- | --- | --- |
| `emptyStreakLimit` | `3` | 连续空产出熔断阈值（0 = 关闭）。真机实测正常任务最大游程 1、故障任务 27，中间无过渡带，阈值 3 在第 4 次请求时停手；主模型有备选时先切换备选再试 |
| `upstreamRetries` | `4` | 单次引擎请求内的桥内退避重试预算（最多 `1 + retryBudget` 次尝试），覆盖短暂 5xx / `EMPTY_RESPONSE`；429 例外不重试 |
| `upstreamBreakerLimit` | `12` | 持续上游失败熔断阈值，避免每个叶子各自烧完重试预算（单次最多 5 次尝试，12 次即至少 60 次上游请求仍全败） |
| `timeoutMs` | `10 * 60 * 1000` | 单次模型调用超时（`native-run.js` 传入 `Math.min(timeoutMs, 10 * 60 * 1000)`） |

**熔断响应为何选 400**：openai SDK 只对 408/409/429/≥500 自动重试，且 ≥500 会被 pydantic-ai 归成 `ModelUnavailableError` 命中 `FallbackModel` 的 `fallback_on`；400 是唯一「既不自动重试、也不进 fallback 分类」的拒绝码。桥在 `stats.tripped` 时直接回 `400` + `error.code = 'empty_response_breaker'`，引擎侧 `channel_breaker` 据此判整轮停止，已写文章照常落盘；被挡下的请求计入 `rejectedAfterBreak`，不进 `emptyResponses`，也不转发上游计费。

**备选模型**：`fallbackProvider` 与 `fallbackModel` 同时非空才启用。触发条件包括主模型限流（429）、渠道拒绝、401/403/404 与重试耗尽的上游故障，以及空产出达到阈值。切换是**本轮内粘滞**的（`activeTarget = 'fallback'`），不回跳主模型，避免两个模型在故障期来回抖动；流已写出正文/工具分片后不能切换重发，否则会拼接两份正文。并发场景下，若其它请求已切换备选，本请求即使拿到的是主模型 429 也会改打备选而非透传给引擎判整轮限流停。

### 3.5 流式缓冲与响应写出

流式请求在首个正文/工具分片到达前把 chunk 暂存在 `buffered` 中：若失败只带 `reasoning` / `usage` / `finish`，此时尚未写 200 头，可直接回 HTTP 状态码让 OpenAI SDK 按状态重试。首个产出型分片到达时 `flushBufferedSse` 才写 200 头（`text/event-stream`、`cache-control: no-store`、`connection: keep-alive`、`x-accel-buffering: no`）并逐帧转发；正常结束时写 `data: [DONE]\n\n`。流已写出正文后若失败，不能再改 HTTP 状态码，改发 OpenAI 标准流内 error 对象（`code` 用十进制状态码，便于 pydantic-ai `stream_error` 还原状态）后接 `[DONE]`。

上游流被 `signal` 中止后可能不抛错而直接结束迭代：桥在 `!failure && ac.signal.aborted` 时显式补 `TIMEOUT`（504）或走 `finishClientGone`，绝不把异常退出折成 200 成功出口。

### 3.6 可观测性与日志安全

`stats()` 返回快照：

`requests`、`streamRequests`、`authRejected`、`failures`、`emptyResponses`、`emptyStreak`、`emptyStreakMax`、`rejectedAfterBreak`、`tripped`、`lastError`、`upstreamErrors`、`upstreamRetries`、`upstreamErrorStreak`、`rateLimitFailures`、`lastRateLimit`、`switchesToFallback`、`fallbackRequests`、`usedFallback`。

`onLog` 结构化日志分两类：

- 请求完成日志（`finish(status)`）：`at`、`method`、`path`、`status`、`ms`，可选 `tools`（工具调用摘要）、`ttftMs` / `decodeMs`（`firstProduceAt` 区分首 token 等待与生成耗时）、`chunks`（chunk 类型计数）与 `chunkTotal`、`usage`。
- 事件日志：`upstream-error`、`upstream-retry`、`model-switch`、`empty-breaker`。

**日志只记 method/path/状态/耗时/请求 id 与 chunk 类型计数**，`Authorization`、正文与工具参数原文一律不落日志（正文可能含源码与文章内容）。`native-run.js` 在 `settle` 中把 `bridgeStats` 的 `rateLimitFailures` / `lastRateLimit` / `rateLimitChannelRejection` 透出为 `rateLimited` 等字段，供作业层判 429 接力；`emptyResponses` 是「上游 200 却什么也没产出」的唯一可量化源头。

```mermaid
sequenceDiagram
  participant NR as native-run.js
  participant PY as Python 引擎
  participant BR as llm-bridge.js
  participant TR as openai-bridge.js
  participant LLM as 宿主 llm.stream
  NR->>BR: startLlmBridge({llm, provider, model, fallback*, effortByStage, emptyStreakLimit, onLog})
  BR-->>NR: {url, placeholderKey, port, stats, setStage, close}
  NR->>PY: nativeEnginePlan 注入 CODEWIKI_BASE_URL / CODEWIKI_API_KEY / CODEWIKI_MAIN_MODEL
  PY->>BR: POST /v1/chat/completions (Bearer placeholderKey, stream=true)
  BR->>BR: bearerOf 校验 / stats.tripped 检查 / readBody
  BR->>TR: toLlmRequest({provider, model, reasoningEffort: effortOf(currentStage), body})
  TR-->>BR: GenerateOptions（无 apiKey）
  loop 重试循环 attempt = 0..retryBudget
    BR->>LLM: llm.stream({...reqOptions, signal: ac.signal})
    alt 产出型 chunk
      LLM-->>BR: text-delta / tool-call-delta / usage / finish
      BR->>TR: streamChunkToSse(chunk, {id, model, created})
      TR-->>BR: SSE 帧数组
      BR-->>PY: 200 SSE 帧（首分片前先缓冲）
    else finish.reason.kind = error/aborted
      LLM-->>BR: finish {reason: {kind, failure}}
      BR->>TR: finishFailureToHttp(reason)
      TR-->>BR: {status, code, retryable, retryAfterMs}
    end
  end
  BR-->>PY: data: [DONE] 或错误响应 / 流内 error 帧
  NR->>BR: onProgress 中 setStage(p.stage)
  NR->>BR: finally 中 stats() 后 close()
```

## 4. 配置与集成

桥的行为由插件配置驱动（定义于 `index.js` 的 `Config` / `liveConfig`，部署说明见 [cordis.patch.yml](build-deployment-configuration.md)）：

| 配置项 | 默认值 | 与桥的关系 |
| --- | --- | --- |
| `batchProvider` / `batchModel` | 空（提交时必填） | `startLlmBridge` 的 `provider` / `model`，决定 `CODEWIKI_MAIN_MODEL` 与 `/v1/models` 返回；留空提交失败而非静默空跑 |
| `batchReasoningEffort` | 空 | `effortOf(stage)` 的兜底档位 |
| `effortByStage` | `{}` | 阶段名 → 思考档位映射，`setStage` 同步当前阶段后按阶段选档 |
| `fallbackProvider` / `fallbackModel` / `fallbackReasoningEffort` | 空 | 备选模型三元组；前两者同时非空启用粘滞切换 |
| `emptyStreakLimit` | `3` | 桥与 Python 引擎**必须收同一个值**（由 `runNativeJob` 同时传给 `startLlmBridge` 与引擎 payload），阈值不同会出现「引擎认为通道健康、桥已全部拒绝」的窗口 |
| `nativeEngineTimeoutMs` | `0`（→ 180 分钟） | 引擎单次超时上限；桥的单次模型调用超时取 `Math.min(timeoutMs, 10 * 60 * 1000)` |
| `nativeEnginePython` / `nativeEngineEntry` | 空 / `lib/engine/python/entry.py` | 引擎解释器与入口，优先级见 `nativeChannelFor` 与 `resolveNativePython` |

插件打包清单见 [package.json](build-deployment-configuration.md)：`"type": "module"`、`engines.node >= 24.9.0`，`files` 包含 `lib` 与 `tools/fsoft-engine/setup-env.sh`，桥所属 `lib/engine/` 随包发布。

相关模块：引擎调用与进程树终止见 [Engine 调用与原生运行器](engine-invocation-and-native-runner.md)；结果契约与质量门见 [契约校验、质量门与校对](contract-validation-quality-gate-and-proofreading.md)；文档计划落地见 [Wiki 计划应用、覆盖与文档状态](wiki-plan-application-coverage-and-document-state.md)；父级流水线概览见 [文档生成与质量流水线](documentation-generation-and-quality-pipeline.md)。
