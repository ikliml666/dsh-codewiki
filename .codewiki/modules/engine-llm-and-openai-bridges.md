---
title: 引擎 LLM 与 OpenAI 桥接层
type: module
source_files:
  - lib/engine/llm-bridge.js
  - lib/engine/openai-bridge.js
tags: []
generated_by: fsoft-native
fsoft_page: Wiki_generation_and_quality_engine/Engine_LLM_and_OpenAI_bridges.md
---
# 引擎 LLM 与 OpenAI 桥接层

## 简介

本模块是宿主 DSH 与上游 FSoft Python 原生引擎之间的**模型通道适配层**，由两个文件组成，对应迁移中的「阶段 1B 薄桥」：

- `lib/engine/openai-bridge.js`：无 I/O、无网络、无密钥的**纯转换层**，负责 OpenAI-compatible 协议与 DSH `GenerateOptions` / `StreamChunk` 之间的双向翻译，使最容易出错的协议映射可被单元测试钉死。
- `lib/engine/llm-bridge.js`：跑在宿主机 `127.0.0.1` 随机端口上的**进程内 loopback HTTP 服务**，把 FSoft 发出的 OpenAI-compatible 请求转成 `llm.stream(GenerateOptions)`，再把 chunk 流转回 OpenAI JSON 或 SSE 响应；同时承担重试、备选模型、限流处置与空产出熔断。

核心约束（迁移的硬边界，见 `package.json` 与 `cordis.patch.yml`）：

1. **凭证不落地、不转发**：桥不读取任何凭证文件、不接收真实 `api_key`、不转发 `Authorization` 头。真实凭证只存在于宿主 provider 内部，桥通过注入的 `llm` 对象间接触发模型调用，自身全程不可见。
2. **三重准入**：绑定 `127.0.0.1`（阻断外网）+ 随机端口（同机进程无法预判）+ 每次启动随机生成并仅校验的占位 key `dsh-bridge-<64位十六进制>`（挡住误连和端口扫描）。占位 key 的唯一作用是让引擎的 OpenAI 客户端愿意发请求。
3. **最小协议面**：只实现引擎真正用到的 `POST /v1/chat/completions`（流式与非流式）、`GET /v1/models`、`GET /healthz`，不伪装成完整 OpenAI 服务。

本模块在整体链路中的位置参见 [Wiki 生成与质量引擎](wiki-generation-and-quality-engine.md)；上游编排与进程生命周期参见 [原生编排与模型桥接线](engine-execution-client-and-process-lifecycle-native-orchestration.md)，Python 侧熔断消费端参见 [FSoft Engine Python 运行时](fsoft-engine-python-runtime.md)。

## 架构与依赖

```mermaid
flowchart LR
  subgraph Host["宿主 DSH 进程（Node）"]
    CFG["配置与凭证\nindex.js / cordis.patch.yml"]
    LLM["宿主 llm 服务\nllm.stream(GenerateOptions)"]
    NR["runNativeJob\nnative-run.js"]
    LB["llm-bridge.js\nloopback HTTP 服务"]
    OB["openai-bridge.js\n纯转换层"]
  end

  subgraph Py["引擎子进程（Python）"]
    ENTRY["entry.py\n_model_config()"]
    FSOFT["FSoft CLIDocumentationGenerator\npydantic-ai / OpenAI SDK"]
    CB["channel_breaker.py\nGuardedModel / guarded_call_llm"]
  end

  subgraph Provider["宿主 Provider"]
    REAL["真实 provider 凭证与模型端点"]
  end

  CFG -->|"provider / model / effort\nfallback / emptyStreakLimit"| NR
  NR -->|"startLlmBridge({llm,...})\nsetStage(stage) / stats() / close()"| LB
  LB -->|"协议翻译"| OB
  NR -->|"nativeEnginePlan 注入环境变量\nCODEWIKI_BASE_URL / CODEWIKI_API_KEY"| ENTRY
  ENTRY -->|"config dict（openai-compatible）"| FSOFT
  FSOFT -->|"HTTP 127.0.0.1:随机端口/v1\nBearer dsh-bridge-..."| LB
  FSOFT --> CB
  CB -->|"GuardedModel.request /\nguarded_call_llm"| FSOFT
  LB -->|"llm.stream(options, signal)\n无密钥"| LLM
  LLM --> REAL
  LB -.->|"结构化日志（不含 Authorization）"| NR
```

### 模块边界与主要依赖

| 依赖方向 | 对象 | 用途 |
| --- | --- | --- |
| `llm-bridge.js` → `openai-bridge.js` | `PLACEHOLDER_KEY_PATTERN`、`toLlmRequest`、`chunksToCompletion`、`streamChunkToSse`、`finishFailureToHttp` | 占位 key 校验、请求转换、响应折叠、失败码映射 |
| `native-run.js` → `llm-bridge.js` | `startLlmBridge` | 每次原生编译启动一座桥，结束后读取 `stats()` 并 `close()` |
| `index.js` → `native-run.js` | `deps.llm`、`effortByStage`、`emptyStreakLimit`、fallback 配置 | 注入宿主 `llm` 与各模型参数，并在 429 时判定接力重提 |
| `index.js::nativeEnginePlan` → `entry.py::_model_config` | `CODEWIKI_BASE_URL`、`CODEWIKI_API_KEY`、`CODEWIKI_MAIN_MODEL`、`CODEWIKI_CLUSTER_MODEL` | 把桥地址与占位 key 仅经进程环境变量传给引擎；另设 `CODEWIKI_NO_KEYRING=1` 禁止引擎读本机凭证库 |
| `channel_breaker.py::install` | `payload["emptyStreakLimit"]`、`BRIDGE_TRIP_CODE` | 与桥共享同一熔断阈值；识别桥侧 400 熔断码与 429，抛 `ChannelBreakerTripped` 终止整轮 |

配置来源与运行环境见 [构建、补丁与环境配置](build-patch-manifest-and-environment-configuration.md)（`cordis.patch.yml` 中的 `batchProvider`、`batchModel`、`fallbackProvider`/`fallbackModel`、`effortByStage`、`emptyStreakLimit`，以及 `tools/fsoft-engine/setup-env.sh` 建立闭合依赖的 venv）。

## 纯转换层：`lib/engine/openai-bridge.js`

### 导出接口

| 导出 | 方向 | 职责 |
| --- | --- | --- |
| `PLACEHOLDER_KEY_PATTERN` | 常量 | `/^dsh-bridge-[a-z0-9-]+$/`，占位 key 形态校验（桥仍要求与本次随机 key 完全相等） |
| `toLlmRequest({provider, model, reasoningEffort, body})` | OpenAI → DSH | 请求体转 `GenerateOptions` 子集；`provider`/`model` 必填，返回值**永不含 `apiKey`** |
| `finishReasonToOpenAI(reason)` | DSH → OpenAI | `tool-calls`→`tool_calls`、`max-tokens`→`length`、`stop`/空→`stop`；其余非终止型 reason 直接抛错 |
| `finishFailureToHttp(reason)` | DSH → HTTP 错误 | 把 `finish { reason: { kind: 'error' | 'aborted', failure } }` 转为 `{status, message, code, retryable, type, retryAfterMs?}` |
| `chunksToCompletion({id, model, chunks})` | DSH → OpenAI | 整条已结束 chunk 流折叠为非流式 `chat.completion` 响应体 |
| `sseFrame(payload)` | 辅助 | 生成 `data: <json>\n\n` 帧 |
| `streamChunkToSse(c, {id, model, created})` | DSH → SSE | 单个 chunk 转 SSE 帧数组；**不补 `finish_reason`，不补 `[DONE]`** |

### 请求方向的关键映射

```mermaid
flowchart TD
  A["OpenAI body.messages"] --> B["messageToDsh(msg, route)"]
  B --> C["system / developer\n抽到 system 槽（one-shot）"]
  B --> D["user\ncontentToBlocks → ContentBlock[]"]
  B --> E["assistant\ntext + tool-call 块\narguments 保持原始 JSON 字符串"]
  B --> F["tool\ntoolCallId / isError / content"]
  E --> G["附加 source:\n{kind:'model',provider,model}"]
  A --> H["tools[].function → ToolSchema"]
  A --> I["temperature / max_tokens / stop\n→ temperature / maxTokens / stop"]
  C --> J["toLlmRequest\nGenerateOptions（无 apiKey）"]
  D --> J
  G --> J
  F --> J
  H --> J
  I --> J
```

必须遵守的转换语义：

- **system 槽**：`system` 与 `developer` 消息的文本汇总到 `system` 字段（DSH 的 one-shot 语义）；除 system 外没有任何消息时抛错。
- **assistant 工具调用链**：`assistant.tool_calls` 转 `type: 'tool-call'` 块，`arguments` 保持**原始 JSON 字符串**（DSH 的 `ToolCallBlock` 定义如此，提前 `JSON.parse` 会破坏增量拼接）；`content` 为 `null` 但带 `tool_calls` 的消息必须保留，否则工具循环断链。
- **`source` 不可省**：历史 assistant 消息带 `{ kind: 'model', provider, model }`。宿主 `LlmRuntime.forAdapter()` 会无条件读 `message.source.replayState`；桥没有 replay 能力，只填 provider/model、**不伪造 `replayState`**，避免 `Cannot read properties of undefined` 使整轮报 error。
- **tool 消息**：`tool_call_id` 转 `toolCallId`，`is_error === true` 转 `isError`；ID 必须对得上，否则工具循环断链。
- **tools**：`tools[].function`（或裸对象）转 `{name, description, parameters}`；缺这一步 agentic 循环退化成空谈。空数组返回 `undefined`。
- **非文本部分**：`content` 支持 string 或 parts 数组，`image_url` 等非文本部分显式跳过（引擎只发文本）。
- **路由字段**：`reasoningEffort` 仅在非空时写入，`temperature`、`maxTokens`、`stop` 按类型透传；`signal`、`sessionId` 由服务器层补充。

### 响应方向的关键映射

`foldChunks` 是流式与非流式共用的折叠内核：

- `text-delta` 累加正文；`tool-call-delta` 按 `index` 拼接 `id`/`name`/`argumentsDelta`；`usage` 与 `finish` 记录最后一次。
- 只产出**带 `name`** 的工具调用（无 name 的调用引擎无法执行，混入会造成难懂的报错）；缺省 `id` 时补 `call_<随机>`，`arguments` 空时补 `'{}'`。
- `reasoning-delta`、`block-start`、`block-end` 不进正文，也不映射为任何 SSE 帧——思考内容不应进入文章正文，也不应伪造结束。
- `chunksToCompletion`：纯工具调用时 `content` 为 `null`（OpenAI 语义，不是空串），`finish_reason` 由 `finish` 推导（无 finish 时按是否有工具调用给 `tool_calls`/`stop`）。
- `streamChunkToSse`：逐帧中转，`finish_reason` 恒为 `null`（除真实 `finish` chunk）；与「整条已结束流」不同，中间分片绝不能补 `finish_reason`，否则 OpenAI 客户端会把每片当一轮结束，工具调用还没发完就被截断。`[DONE]` 由桥在流真正收尾时写出。

**Token 计数口径**：DSH `TokenUsage` 是互斥计数（`inputTokens` 不含缓存），而 OpenAI 的 `prompt_tokens` 含缓存，故：

```
prompt_tokens = inputTokens + cacheReadTokens + cacheWriteTokens
prompt_tokens_details.cached_tokens = cacheReadTokens
completion_tokens = outputTokens
```

### 终止原因与错误翻译

| 上游 `finish.reason` | 处理方式 |
| --- | --- |
| `kind: 'tool-calls'` / `'max-tokens'` / `'stop'` / `null` | `finishReasonToOpenAI` 折为合法 OpenAI `finish_reason`（`tool_calls` / `length` / `stop`） |
| `kind: 'error'` / `'aborted'` | 必须先经 `finishFailureToHttp` 变为 HTTP 错误或流内 error 帧；`finishReasonToOpenAI` 对这类非终止型 reason 直接抛错，绝不发出非标准 `finish_reason: 'error'`（pydantic-ai 校验会失败） |

`finishFailureToHttp` 的状态与可重试性映射（背景：DSH 适配器把上游零正文、限流、5xx、超时/断流统一以 `finish { reason: { kind: 'error', failure } }` 终止流而非抛异常；若桥折成 HTTP 200 + 空 content，客户端不重试，Python 还会把空正文累计成「模型空产出」进而误触熔断）：

| `failure.code` / 状态 | HTTP 状态 | `retryable` | `type` |
| --- | --- | --- | --- |
| `RATE_LIMIT`、`ACCOUNT_QUOTA`、`QUOTA`（无合法 status 时） | 429 | 是（状态 429 命中 `status === 429`；但桥对 `ACCOUNT_QUOTA`/`QUOTA` 不走 429 限流分支，见下文） | `rate_limit_error` |
| `AUTH`、`INVALID_CREDENTIAL`、`MISSING_CREDENTIAL`、`ACCOUNT_TOKEN_INVALID` | 401 | 否 | `invalid_request_error` |
| `INVALID_REQUEST`、`UNSUPPORTED_OPTION`、`UNSUPPORTED_REASONING_EFFORT`、`CONTEXT_WINDOW_EXCEEDED`、`INVALID_MODEL_MAX_TOKENS` | 400 | 否 | `invalid_request_error` |
| `TIMEOUT` | 504 | 是 | `upstream_error` |
| `EMPTY_RESPONSE`、`SERVER`、`TRANSPORT`、`STREAM_CLOSED`、`MALFORMED_RESPONSE`，或 408/409/429/≥500 | 沿用 `failure.status`（合法 4xx/5xx）否则 502 | 是 | 按状态 <500 判 `invalid_request_error`，否则 `upstream_error` |
| `reason.kind === 'aborted'` | 沿用状态或 502 | **否**（主动取消，非上游超时/断流） | 同上 |

`providerRetryAfterMs > 0` 时透出为 `retryAfterMs`，供桥内退避与上层 429 冷却使用。

## Loopback 服务：`lib/engine/llm-bridge.js`

### `startLlmBridge(options)` 契约

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `llm`（必填） | — | 宿主 llm 服务，必须提供 `stream` 方法；不碰凭证 |
| `provider` / `model`（必填） | — | 宿主 provider id 与模型 id，决定路由 |
| `reasoningEffort` | 无 | 兜底思考档位 |
| `effortByStage` | `{}` | 按阶段名覆盖档位，由 `setStage(stage)` 同步当前阶段 |
| `fallbackProvider` / `fallbackModel` / `fallbackReasoningEffort` | 空 | 两者同时非空才启用备选；主模型不可用时本轮内粘滞切换 |
| `timeoutMs` | `10 * 60 * 1000`（10 分钟） | 单次上游模型调用超时；`native-run.js` 传入 `Math.min(timeoutMs, 10 * 60 * 1000)` |
| `emptyStreakLimit` | `3` | 连续空产出熔断阈值，`0` 关闭；须与 Python 侧同值 |
| `upstreamRetries` | `4` | 单次引擎请求内的桥内退避重试次数（最多 `1 + 4` 次尝试） |
| `upstreamBreakerLimit` | `12` | 连续上游失败熔断阈值，防止每个叶子各烧完重试预算 |
| `onLog` | 无 | 结构化日志回调，**不含 `Authorization`**；回调异常被吞，不影响请求 |

返回值：`{ url, placeholderKey, port, close(), stats(), setStage }`。

- `url`：`http://127.0.0.1:<随机端口>/v1`
- `placeholderKey`：`dsh-bridge-${randomBytes(32).toString('hex')}`，每次启动随机生成，不复用、不落盘、不进日志
- `stats()`：返回统计快照（见下文「可观测性」）
- `setStage(stage)`：同步当前引擎阶段，`effortOf(stage)` 优先取 `effortByStage[stage]`，否则回落到 `reasoningEffort`
- `close()`：关闭 HTTP 服务；`native-run.js` 在 `finally` 中**先取 `stats()`、后 `close()`**，且必须在引擎退出后关闭（先关会让仍在读流的引擎拿到 502）

### HTTP 端点与准入

| 方法 | 路径 | 占位 key | 说明 |
| --- | --- | --- | --- |
| `GET` | `/healthz` | 不需要 | 桥自身存活，返回 `{ ok: true, provider, model }`，不含任何模型凭据信息 |
| `GET` | `/v1/models` | 需要 | 连通性检查，返回 `{ object: 'list', data: [{ id: model, object: 'model', owned_by: provider }] }` |
| `POST` | `/v1/chat/completions` | 需要 | 非流式（`stream` 缺省/false）与流式（`stream: true`）模型调用；请求体上限 32 MiB（超限 413） |
| 其它 | — | 按需 | 404 `unsupported route` |

所有 `/v1` 请求由唯一准入闸门校验：`PLACEHOLDER_KEY_PATTERN.test(token) && token === placeholderKey`；失败返回 401 `{ error: { message: 'invalid bridge key', type: 'invalid_request_error', code: 'invalid_api_key' } }`，且**不回显收到的 key**（避免把用户误配的真实 key 写进日志）。`bearerOf(req)` 只用于校验，取完即弃，绝不写入日志、请求对象或 `llm` 参数。

### 请求处理流程

```mermaid
flowchart TD
  A["请求进入"] --> B{"GET /healthz?"}
  B -->|是| Z200["200 ok"]
  B -->|否| C{"路径以 /v1 开头?"}
  C -->|是| D["bearerOf 校验占位 key"]
  D -->|失败| Z401["401 invalid_api_key\nauthRejected++"]
  D -->|通过| E{"GET /v1/models?"}
  C -->|否| F{"POST /v1/chat/completions?"}
  F -->|否| Z404["404 unsupported route"]
  E -->|是| ZM["200 models"]
  E -->|否| F
  F -->|是| G{"stats.tripped?"}
  G -->|是| ZB["400 empty_response_breaker\nrejectedAfterBreak++\n不读 body、不打上游"]
  G -->|否| H["readBody + JSON.parse\n+ toLlmRequest(effortOf(currentStage))"]
  H -->|解析失败| Z400["400 invalid_request_error"]
  H -->|成功| I["建立 reqAc 与 res.close→onClientGone\n进入重试循环"]
  I --> J{"llm.stream 迭代\n成功 finish?"}
  J -->|"error/aborted finish 或抛错/超时"| K{"限流或备选可切?"}
  K -->|"可切备选且未开流"| L["switchToFallback\nattempt=-1 重发"]
  L --> I
  K -->|"429 限流/渠道拒绝"| M["sendHttpError(429)\nrateLimitFailures++"]
  K -->|"可重试且未超预算"| N["退避 sleep(delay, reqAc.signal)\nupstreamRetries++"]
  N --> I
  K -->|"不可重试或超预算"| O["noteUpstreamFailure\n+ sendHttpError"]
  J -->|"成功（含空产出）"| P["markProduced\nupstreamErrorStreak=0"]
  P --> Q{"主模型空产出达阈值\n且有备选/未开流?"}
  Q -->|是| L
  Q -->|否| R["流式写 [DONE] 或\nsendJson(chunksToCompletion)"]
  R --> Z200B["finish(200)"]
```

### 取消、超时与流式缓冲

- **请求级取消**：`res.on('close', onClientGone)` 在响应未写完时触发 `reqAc.abort()`，贯穿整个请求周期（含重试退避）。每次上游尝试创建子 `AbortController`，通过 `onReqAbort` 挂到 `reqAc.signal`，并设 `timeoutMs` 定时器；超时记 `504 TIMEOUT`，被客户端取消记 `499 client disconnected`（`finishClientGone`）。
- **异常退出防误判**：上游流被 abort 后可能不抛错而直接结束迭代；桥显式检查 `ac.signal.aborted`，超时却无 failure 时补 `504`，防止落进 200 成功出口。
- **流式缓冲**：流式响应在首个产出型 chunk（`text-delta` 或 `tool-call-delta`）到达前先缓存于 `buffered`，只有 `streamLive = true` 才 `writeHead(200, sseHeaders())` 并逐帧转发。这样失败只带 `reasoning`/`usage`/`finish` 且未写 200 头时，可直接回 HTTP 状态码让 OpenAI SDK 按状态重试。
- **流内错误**：流已写出正文/工具分片后失败不能再改状态码或重发（会重复拼接正文/参数），改为写出 OpenAI 标准流内 `error` 对象（十进制 HTTP 状态码作为 `error.code`，使 pydantic-ai 还原状态）与 `data: [DONE]`，且**不重试**。

### 重试、备选与限流策略

**桥内退避重试**（`retryDelayMs`）：上游给出 `retryAfterMs` 时取 `min(hint, 60000)`；否则指数退避 `min(800 * 2^attempt, 15000) + 随机抖动`（`baseMs < 100` 抖动 <10ms，否则 <300ms）。可重试错误包括 `EMPTY_RESPONSE`、`RATE_LIMIT`、`SERVER`、`TIMEOUT`、`TRANSPORT`、`STREAM_CLOSED`、`MALFORMED_RESPONSE` 及 408/409/429/≥500；`reason.kind === 'aborted'` 不可重试。429 限流**例外**：不重试、不等待。

**429 限流的特殊语义**：

- `isRateLimitFailure(failure)`：`code === 'RATE_LIMIT'` 或 `status === 429` 为真，但 `ACCOUNT_QUOTA`/`QUOTA`（额度耗尽，同样映射 429）返回 `false`——重提只会白撞上游。
- `isChannelRejectionFailure(failure)`：文本匹配 `access_rejected|\[U002\]|\b4011\b`，标记 `stats.lastRateLimit.channelRejection = true`。渠道级访问拒绝并非瞬时限流，上层不得立即重提。
- 桥立即回 429，由引擎侧 `channel_breaker.py` 判整轮结束；上层 `index.js` 依据 `rateLimited` / `rateLimitChannelRejection` / `rateLimitRetryAfterMs` 通过 `decideRateLimitRelay` 决定 `relay` / `wait` / `none`，自动重新提交任务接力（见 [入口与任务编排](extension-command-and-job-entrypoints.md)）。

**备选模型粘滞切换**（`switchToFallback`）：

- 触发条件：`isRateLimitFailure`、401/403/404、或 `retryable && attempt >= retryBudget`；以及主模型连续空产出达到 `emptyStreakLimit`。
- 限制条件：`hasFallback === true`、当前仍在 `primary`、且**未开流**（`!(wantsStream && streamLive)`）。流已发正文后改打备选会拼接两份正文。
- 切换后 `activeTarget = 'fallback'`，记 `switchesToFallback++`、`usedFallback = true`，清零 `emptyStreak` 与 `upstreamErrorStreak`，并设 `attempt = -1` 重发当前请求；本轮后续请求直接使用备选（含 `fbProvider`/`fbModel`/`fbEffort`），不再回跳，避免故障期来回抖动。
- 并发保护：某请求切换前已打主模型、回来时另一请求已切备选，则仍拿到主模型 429 时直接改打备选，不透传给引擎触发整轮限流判停。

### 熔断机制（桥侧 + 引擎侧协同）

桥统计的是**连续空产出衰减游程**，与 Python `ChannelBreaker` 保持同一语义：

- **空产出定义**：一次调用既无正文（`text-delta`）也无工具调用（`tool-call-delta`）。只吃 `reasoning` 的调用也算空——既不能让引擎写文章，又已计费。
- **衰减计数**（`noteOutcome`）：有产出时 `emptyStreak = max(0, emptyStreak - 1)`；无产出时 `emptyResponses++`、`emptyStreak++`。采用衰减而非「有产出即清零」，是因为多叶子共享通道时健康流量会不断把故障计数冲回 0，使熔断永不触发；衰减语义下空产出与正常产出 1:1 交替时计数持平，故障占比过半才上涨，通道真恢复时照样归零。
- **只在「上游正常结束」出口调用 `markProduced`**：中途失败由 `failures` 记账，既不算空产出也不清零熔断游程。
- **阈值依据**：真机实测正常任务最大游程 1、故障任务 27，中间无过渡带，默认阈值 3 既不误伤又能在第 4 次请求停手。

```mermaid
stateDiagram-v2
  [*] --> Primary: startLlmBridge
  Primary --> Primary: 有产出 → emptyStreak-1\n失败可重试 → 退避
  Primary --> Fallback: 主模型 429/401/403/404/\n重试耗尽/空产出达阈值
  Fallback --> Fallback: 粘滞使用备选\n空产出达阈值 → Tripped
  Primary --> Tripped: emptyStreak >= limit 且无备选\n或 upstreamErrorStreak >= 12
  Tripped --> Tripped: 后续请求直接 400\nempty_response_breaker
  Tripped --> [*]: close()
  Fallback --> [*]: close()
```

**熔断出口设计**：`stats.tripped` 时在读 body 与建立会话记录之前直接返回 `400` + `error.code = 'empty_response_breaker'`。选择 400 是刻意的：OpenAI SDK 只对 408/409/429/≥500 自动重试，而 ≥500 又会被 pydantic-ai 归为 `ModelUnavailableError` 命中 FallbackModel 的 `fallback_on`；400 是唯一既不重试、也不进 fallback 分类的拒绝码。`rejectedAfterBreak` 记录被挡下的请求数（不打上游、不进 `emptyResponses`、不在面板长出新记录）。

桥侧与引擎侧阈值必须**同源同值**：`native-run.js` 把同一个 `emptyStreakLimit` 同时传给 `startLlmBridge` 与引擎请求体的 `emptyStreakLimit`，`entry.py` 用下标 `payload["emptyStreakLimit"]` 调用 `channel_breaker.install()`（缺失即 `KeyError`，不允许 quietly 用不同阈值）。两侧分工：

| 层 | 阻塞点 | 作用 |
| --- | --- | --- |
| `llm-bridge.js` | HTTP 入口 + `llm.stream` 出口 | 早于 Python 感知连续空产出/上游失败，熔断后 400 拒绝；不重试 429 |
| `channel_breaker.py` | `GuardedModel.request` 与 `guarded_call_llm`（含聚类直连） | 进程级共享计数，抛 `ChannelBreakerTripped`（`BaseException` 子类，穿透引擎的 `except Exception` 吞异常点），整轮中止并 `_salvage` 已写文章；识别桥侧 400 熔断码与 429 升级为本进程熔断 |

## 可观测性

日志与错误只记 `method`、`path`、`status`、`ms`、`tools` 摘要、`ttftMs`/`decodeMs`、`chunks`/`chunkTotal`、`usage`，**绝不记 `Authorization`、请求正文或文章正文**（正文可能含源码与文章内容）。

- 请求完成 `finish(status)`：附带工具调用摘要（`summarizeToolCalls`，只取工具名与 `command`/`path`/`file_path`/`name`/`query`/`component_ids` 前 40 字符，最多 4 项、总计 240 字符）、首 token 等待 `ttftMs = firstProduceAt - started` 与生成耗时 `decodeMs = Date.now() - firstProduceAt`、各 chunk 类型计数与 usage 快照。
- `stats()` 字段：`requests`、`streamRequests`、`authRejected`、`failures`、`emptyResponses`、`emptyStreak`、`emptyStreakMax`、`rejectedAfterBreak`、`tripped`、`lastError`、`upstreamErrors`、`upstreamRetries`、`upstreamErrorStreak`、`rateLimitFailures`、`lastRateLimit`、`switchesToFallback`、`fallbackRequests`、`usedFallback`。
- 专用事件 `onLog`：`kind: 'upstream-retry'`、`'upstream-error'`、`'empty-breaker'`、`'model-switch'`。
- 下游消费：`native-run.js` 的 `settle()` 在引擎退出后读取 `bridgeStats`，输出 `rateLimited`、`rateLimitFailures`、`rateLimitRetryAfterMs`、`rateLimitMessage`、`rateLimitChannelRejection` 等字段；`emptyResponses` 用于识别「上游 200 却零产出」这类假 done 来源（引擎账本会把它记成「这一页无需改动」）。

## 生命周期与阶段联动

```mermaid
sequenceDiagram
  participant IDX as index.js / startNativeRun
  participant NR as native-run.js
  participant BR as llm-bridge.js
  participant OB as openai-bridge.js
  participant LL as 宿主 llm
  participant PY as entry.py + FSoft

  IDX->>NR: runNativeJob({deps:{llm, engineFor, config}})
  NR->>BR: startLlmBridge({llm, provider, model, effortByStage, emptyStreakLimit,...})
  BR-->>NR: {url, placeholderKey, port, stats, setStage, close}
  NR->>PY: spawn(entry.py, env: CODEWIKI_BASE_URL / CODEWIKI_API_KEY)
  PY->>PY: _model_config() 构造 openai-compatible config dict
  PY->>BR: POST /v1/chat/completions (Bearer placeholderKey)
  BR->>BR: bearerOf + PLACEHOLDER_KEY_PATTERN 校验
  BR->>OB: toLlmRequest({provider, model, reasoningEffort: effortOf(stage), body})
  OB-->>BR: GenerateOptions（无 apiKey）
  BR->>LL: llm.stream(options, signal)
  LL-->>BR: StreamChunk (text-delta / tool-call-delta / usage / finish)
  BR->>OB: streamChunkToSse / chunksToCompletion
  OB-->>BR: SSE 帧或 JSON 响应体
  BR-->>PY: 200 SSE 或 JSON（含 [DONE]）
  PY-->>NR: progress 帧（JSON lines）
  NR->>BR: setStage(p.stage)
  Note over NR,BR: 进度帧同步当前阶段 → 按 effortByStage 选思考档位
  PY-->>NR: result 帧（done / partial / failed / cancelled）
  NR->>BR: stats() 后 close()（必须在引擎退出之后）
```

- **阶段思考档位**：`native-run.js` 在 `onProgress` 中同步调用 `bridge?.setStage?.(p.stage)`，桥按 `effortByStage[stage] || reasoningEffort` 为本次请求选档；环节未单独配置时行为与统一档位完全一致。阶段名来自 [契约与结果校验](engine-result-contract-validation.md) 定义的 `ENGINE_STAGES`。
- **关闭顺序**：桥必须在引擎退出后关闭；`native-run.js` 的 `finally` 中先 `bridgeStats = bridge.stats()` 再 `await bridge.close()`，统计取不到或关不掉视为需显式暴露的异常，避免「空产出」成因不可见。
- **协议客户端**：引擎进程由 `client.js::runEngine` 以 JSON-lines 协议启动与守护（静默检测、超时、进程树终止），详见 [协议客户端与进程生命周期](engine-execution-client-and-process-lifecycle-protocol-client.md)。

## 与其他模块的协作及排障要点

| 现象 | 桥侧线索 | 处置与相关模块 |
| --- | --- | --- |
| 401 `invalid_api_key` | `stats.authRejected` 增加 | 引擎侧 `CODEWIKI_API_KEY` 与本次 `placeholderKey` 不匹配；检查 `nativeEnginePlan` 环境变量注入 |
| 上游 200 但文章没写 | `emptyResponses`、`emptyStreakMax`、`chunks` 仅含 `reasoning`/`usage`/`finish` | 属「空产出」假 done；桥与 Python `ChannelBreaker` 双侧熔断，核对 `emptyStreakLimit` 同值 |
| 400 `empty_response_breaker` | `stats.tripped`、`rejectedAfterBreak` | 通道已熔断本轮；已写文章照常落盘，检查上游模型与额度 |
| 429 且很快重提或等待 | `rateLimitFailures`、`lastRateLimit`、`channelRejection` | `index.js::decideRateLimitRelay` 与 `rateLimitRetryWaitMs` 控制 relay/wait/none；`channelRejection` 不重提 |
| 主模型限流但任务仍完成 | `switchesToFallback`、`usedFallback`、`fallbackRequests` | `fallbackProvider`/`fallbackModel` 生效且本轮粘滞；检查备选思考档位 `fallbackReasoningEffort` |
| 请求卡住或连接断开 | `lastError` 为 `client disconnected`（499）或 `TIMEOUT`（504） | `onClientGone`/`onReqAbort` 已中止上游流；排查 `timeoutMs`（单请求上限 10 分钟）与上层取消信号 |
| 环境不闭合 | 桥未启动，报 `engine-deps` / `engine-missing` | 与桥无关；按 [构建、补丁与环境配置](build-patch-manifest-and-environment-configuration.md) 运行 `tools/fsoft-engine/setup-env.sh`，参见 `manifest.js::doctor` |
