---
title: llm_and_openai_bridges：宿主模型 loopback 桥与 OpenAI 协议纯转换层
type: module
source_files:
  - lib/engine/llm-bridge.js
  - lib/engine/openai-bridge.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_production_workflow/Engine_orchestration_and_quality_control/engine_execution_and_bridges/llm_and_openai_bridges.md
---
# llm_and_openai_bridges：宿主模型 loopback 桥与 OpenAI 协议纯转换层

本模块由 `lib/engine/openai-bridge.js`（纯转换层）与 `lib/engine/llm-bridge.js`（进程内 HTTP loopback 桥）组成，承担「FSoft 原生引擎 ↔ 宿主 `llm` 服务」之间的唯一模型通道。

上游 FSoft 原生引擎只认 OpenAI-compatible 的 `base_url` + `api_key`，而真实凭证保存在宿主 provider 配置中，插件既不保存也不传递密钥（0.10.1 起的硬约束）。因此桥在 `127.0.0.1` 的随机端口上启一个进程内 HTTP 服务：引擎持占位 key 请求桥，桥把请求翻译成宿主的 `llm.stream(GenerateOptions)`，再把 DSH `StreamChunk` 流翻译回 OpenAI 响应（非流式 JSON 或流式 SSE）。

**凭证边界（不可破坏的第一约束）**：

- 桥不读任何凭证文件、不接收真实 `api_key`、不转发 `Authorization` 头，转换结果 `toLlmRequest()` 永不含 `apiKey` 字段；
- 引擎侧只拿到 `http://127.0.0.1:<随机端口>/v1` 和每次启动随机生成的占位 key（`dsh-bridge-<64位hex>`），占位 key 只用于让引擎的 OpenAI 客户端肯发请求；
- 真实凭证只存在于宿主 provider 内部，桥通过注入的 `llm` 对象（`llm.stream`）间接触发，全程看不见凭证；
- 访问日志与错误日志只记 method/path/状态/耗时/请求 id/工具摘要/token 用量，绝不记 `Authorization`，错误体也不回显收到的 key（避免把用户误配的真实 key 写进日志）。

绑定 `127.0.0.1`、随机端口、占位 key 校验三者缺一不可：桥等价于「用宿主凭证换任意模型调用」的开关，绑定阻断外网、随机端口防止同机猜测、占位 key 校验挡住误连与端口扫描。

## 1. 在系统架构中的位置

```mermaid
flowchart TB
  subgraph HOST["宿主与作业控制"]
    IDX["index.js<br/>apply / nativeEnginePlan / JobService"]
    LLMSVC["宿主 llm 服务<br/>llm.stream(GenerateOptions)"]
    CFG["cordis.patch.yml / Config<br/>batchProvider / batchModel / effortByStage / fallback*"]
  end
  subgraph RUN["原生编译裁决链"]
    NR["lib/engine/native-run.js<br/>runNativeJob"]
    CL["lib/engine/client.js<br/>runEngine"]
    EP["lib/engine/python/entry.py<br/>FSoft 引擎"]
  end
  subgraph BRIDGES["本模块：llm_and_openai_bridges"]
    START["startLlmBridge<br/>127.0.0.1 随机端口 HTTP 服务"]
    AUTH["准入闸门<br/>PLACEHOLDER_KEY_PATTERN + 随机 key"]
    RETRY["退避重试 / 备选切换 / 熔断<br/>stats + onLog"]
    PURE["openai-bridge.js 纯转换<br/>toLlmRequest / chunksToCompletion / streamChunkToSse / finishFailureToHttp"]
  end
  subgraph PY["引擎侧熔断"]
    CB["channel_breaker.py<br/>ChannelBreaker / GuardedModel"]
  end

  CFG --> IDX
  IDX -->|"注入 llmRef 与模型配置"| NR
  NR -->|"bridge.setStage(p.stage)"| START
  NR -->|"nativeEnginePlan 注入<br/>CODEWIKI_BASE_URL / CODEWIKI_API_KEY / CODEWIKI_MAIN_MODEL"| CL
  CL -->|"spawn detached"| EP
  EP -->|"POST /v1/chat/completions<br/>Bearer dsh-bridge-..."| AUTH
  AUTH --> RETRY --> PURE
  PURE -->|"llm.stream({...reqOptions, signal})"| LLMSVC
  LLMSVC -->|"StreamChunk 流"| PURE
  PURE -->|"OpenAI JSON / SSE / HTTP 错误"| EP
  EP --> CB
  CB -->|"BRIDGE_TRIP_CODE / 429 整轮判停"| EP
  EP -->|"JSON-lines progress/result"| CL --> NR
  NR -->|"bridge.stats() / bridge.close()"| START
```

**启动与关闭顺序**（`lib/engine/native-run.js` 第 2 段与 `finally` 段）：`runNativeJob` 在环境校验、增量决议与工作区快照之后启动桥，通过 `deps.engineFor` 把 `bridge.url` / `bridge.placeholderKey` 写进子进程环境；引擎启动后，`onProgress` 每收到一帧就把阶段名传给 `bridge.setStage(p.stage)` 以选择分阶段推理档位；引擎进程退出后才调用 `bridge.stats()` 取走统计并 `bridge.close()`——**先关桥会让仍在读流的引擎拿到 502**。桥启动失败时整轮以 `stage: 'cluster'`、`error.code: 'engine-model'` 直接失败。

协议面只实现引擎真正用到的部分，不假装完整 OpenAI：

| 路由 | 方法 | 语义 |
| --- | --- | --- |
| `/healthz` | `GET` | 桥自身存活，返回 `{ok: true, provider, model}`，不含任何模型凭据信息 |
| `/v1/models` | `GET` | 引擎/探针连通性检查，返回 `{object: 'list', data: [{id: model, object: 'model', owned_by: provider}]}` |
| `/v1/chat/completions` | `POST` | 非流式（`stream` 缺省/false）与流式（`stream: true`）模型调用 |
| `/v1/*` 其他 | 任意 | 占位 key 校验后统一 `404`；未经 `/v1` 前缀的路径不做 key 校验 |

## 2. 核心组件与依赖

| 组件 | 文件 | 职责 |
| --- | --- | --- |
| `base` 常量与纯转换层 | `lib/engine/openai-bridge.js` | `PLACEHOLDER_KEY_PATTERN` 占位 key 格式基准；OpenAI ↔ DSH 的纯转换（无 I/O、无网络、无密钥），让最易出错的协议映射可被 TDD 钉死 |
| `startLlmBridge` | `lib/engine/llm-bridge.js` | 启动 loopback HTTP 服务，处理准入、重试、备选切换、熔断、取消、统计与日志；返回 `{url, placeholderKey, port, stats(), setStage(), close()}` |
| `setStage` | `lib/engine/llm-bridge.js` | 由 `native-run.js` 的 `onProgress` 同步当前引擎阶段，按 `effortByStage[stage]` 选择 `reasoningEffort`，缺省回落 `reasoningEffort` |
| `onClientGone` | `lib/engine/llm-bridge.js` | `res.on('close')` 回调：响应未写完时中止请求级 `AbortController`（`reqAc`），取消覆盖整个请求周期含重试退避，记 `499` 与 `client disconnected` |
| `onReqAbort` | `lib/engine/llm-bridge.js` | 每次上游尝试的 `reqAc.signal → ac.abort()` 转发器，把客户端断连传递到当次 `llm.stream({signal: ac.signal})`；尝试结束即 `removeEventListener` |

上下游协作模块：[engine_execution_client.md](engine-execution-client.md)（`runEngine` 启动引擎并注入桥地址）、[native_process_execution.md](native-process-execution.md)（进程树终止）、[engine_result_contract_and_quality_gate.md](engine-result-contract-and-quality-gate.md)（结果契约）、[Extension_entry_point_and_job_controls.md](extension-entry-point-and-job-controls.md)（429 接力与日志落盘）、[Python_engine_runtime_and_analyzers.md](python-engine-runtime-and-analyzers.md)（Python 入口与 `ChannelBreaker`）。

## 3. `openai-bridge.js`：纯转换层

本文件没有网络与文件系统 I/O，只有纯函数；`provider` / `model` 由桥的路由决定，不来自请求体。

### 3.1 请求方向：OpenAI 请求体 → `GenerateOptions`

```mermaid
flowchart LR
  REQ["OpenAI chat.completion body"] --> CTB["contentToBlocks<br/>string 或 parts 数组 → ContentBlock[]"]
  REQ --> MTD["messageToDsh(msg, route)"]
  CTB --> MTD
  REQ --> TTS["toolsToSchemas<br/>tools[].function → ToolSchema"]
  MTD --> SYS["system / developer 消息<br/>抽到 system 槽并按换行拼接"]
  MTD --> USR["user 消息 → RequestMessage"]
  MTD --> AST["assistant 消息<br/>tool_calls → tool-call 块<br/>arguments 保持原始 JSON 字符串"]
  MTD --> TOOL["tool 消息<br/>tool_call_id → toolCallId / isError"]
  SYS --> TOL["toLlmRequest"]
  USR --> TOL
  AST --> TOL
  TOOL --> TOL
  TTS --> TOL
  TOL --> OUT["GenerateOptions 子集<br/>provider / model / messages / system<br/>reasoningEffort / tools / temperature / maxTokens / stop"]
```

关键语义与陷阱：

- `PLACEHOLDER_KEY_PATTERN = /^dsh-bridge-[a-z0-9-]+$/` 是占位 key 的格式基准；每次 `startLlmBridge` 以 `randomBytes(32).toString('hex')` 生成并不复用、不落盘、不进日志。
- `system`、`developer` 角色统一抽到 `system` 槽（DSH 的 one-shot 语义）；除 system 外没有任何消息时 `toLlmRequest` 抛 `messages 必须是非空数组` / `除 system 外没有任何消息`。
- `assistant.tool_calls` 的 `arguments` 保持**原始 JSON 字符串**：DSH 的 `ToolCallBlock.arguments` 就是 raw JSON string，提前 `JSON.parse` 会破坏增量拼接；`assistant` 带 tool_calls 且 `content` 为 `null` 时消息本身仍必须保留，否则工具调用链断。
- `assistant` 消息必须带 `source: {kind: 'model', provider, model}`：宿主 `LlmRuntime.forAdapter()` 会无条件读 `message.source.replayState`，缺 `source` 会抛 `Cannot read properties of undefined (reading 'replayState')` 使整轮判 error；桥无 replay 能力，因此只填 provider/model，**不伪造** `replayState`。
- `tool` 消息必须保留 `tool_call_id` 映射为 `toolCallId`，否则工具循环断链；`is_error === true` 映射为 `isError: true`。
- `tools[].function` 才转成 `ToolSchema`（缺 `name` 的项被跳过，空数组返回 `undefined`）；缺这一步 agentic 工具循环会退化成空谈。
- `image_url` 等非文本 part 显式跳过（引擎只发文本），不造块。

### 3.2 响应方向：DSH `StreamChunk` 流 → OpenAI 响应

```mermaid
flowchart LR
  CH["DSH StreamChunk 流"] --> FC["foldChunks<br/>text-delta / tool-call-delta / usage / finish"]
  FC --> TC["chunksToCompletion<br/>非流式 chat.completion"]
  FC --> SC["streamChunkToSse<br/>逐帧 SSE，不补 finish / [DONE]"]
  FC --> FR["finishReasonToOpenAI"]
  FC --> FF["finishFailureToHttp"]
  CH --> US["usageToOpenAI<br/>prompt_tokens = inputTokens + cacheRead + cacheWrite"]
  US --> TC
  US --> SC
  FF --> ERR["桥层 HTTP 错误 / 流内 error 帧"]
```

| 导出函数 | 作用与关键约束 |
| --- | --- |
| `finishReasonToOpenAI(reason)` | `tool-calls → tool_calls`、`max-tokens → length`、`stop/null/undefined → stop`；其他（如 `error`/`aborted`）必须抛出，不允许把非标准 `error` 折成正常结束（会让 OpenAI 客户端的 pydantic-ai 校验失败） |
| `finishFailureToHttp(reason)` | 把 `finish { reason: {kind:'error' \| 'aborted', failure} }` 转为 `{status, message, code, retryable, retryAfterMs?, type}`。DSH 适配器把 `EMPTY_RESPONSE` / `RATE_LIMIT` / 5xx / 超时 / 断流统一以 `finish` 错误终止流而非抛异常；若桥把它折成 HTTP 200 + 空 content，客户端不会重试，Python 还会把空产出累计 3 次触发整轮熔断。无显式 status 时按 code 推断：`RATE_LIMIT`/`ACCOUNT_QUOTA`/`QUOTA` → 429，鉴权类 → 401，请求/模型参数类 → 400，`TIMEOUT` → 504，其余 → 502；`retryable` 覆盖 `EMPTY_RESPONSE`/`RATE_LIMIT`/`SERVER`/`TIMEOUT`/`TRANSPORT`/`STREAM_CLOSED`/`MALFORMED_RESPONSE` 与 408/409/429/5xx，`aborted` 明确不可重试 |
| `usageToOpenAI(usage)` | DSH `TokenUsage` 是**互斥**计数（`inputTokens` 不含缓存），OpenAI 的 `prompt_tokens` 含缓存：故 `prompt_tokens = inputTokens + cacheRead + cacheWrite`，`prompt_tokens_details.cached_tokens = cacheRead`，`completion_tokens = outputTokens` |
| `foldChunks(chunks)` | fold 文本、`tool-call-delta` 按 `index` 拼接 `arguments`、usage、finish；**只保留带 `name` 的调用**（无 name 的调用引擎无法执行）；`reasoning-delta` / `block-start` / `block-end` 不进正文 |
| `chunksToCompletion({id, model, chunks})` | 非流式响应体：纯工具调用时 `content` 为 `null` 而不是空串；`finish_reason` 取 `finishReasonToOpenAI`，无 finish 且含工具调用时取 `tool_calls`，否则 `stop` |
| `sseFrame(payload)` | 生成 `data: <JSON>\n\n` 帧 |
| `streamChunkToSse(c, {id, model, created})` | 单 chunk → SSE 帧数组：`text-delta`、`tool-call-delta`、`usage`（`choices: []`）、`finish`；`reasoning-delta` 等返回空数组。**逐帧转发绝不补 `finish_reason` 或 `[DONE]`**，否则引擎会把中间分片当成一轮结束（工具调用未发完就被截断） |

非流式与流式共用 `foldChunks` 的折叠语义，区别只在「这条流是否已经结束」。

## 4. `llm-bridge.js`：loopback HTTP 桥

### 4.1 `startLlmBridge` 契约

```javascript
startLlmBridge({
  llm,                       // 必填：宿主 llm 服务，只使用 llm.stream
  provider,                  // 必填：宿主 provider id（如 volces-ark）
  model,                     // 必填：模型 id（如 glm-5.3-flash）
  reasoningEffort,           // 兜底思考档位
  fallbackProvider = '',     // 与 fallbackModel 同时非空才启用备选
  fallbackModel = '',
  fallbackReasoningEffort = '',
  effortByStage = {},        // {[stage]: effort}，stage 来自 setStage
  timeoutMs = 600000,        // 单次模型调用超时（native-run 传 min(timeoutMs, 10min)）
  emptyStreakLimit = 3,      // 连续空产出熔断阈值，0 = 关闭
  upstreamRetries = 4,       // 可恢复上游错误在桥内的最大重试次数
  upstreamBreakerLimit = 12, // 连续上游失败熔断阈值
  onLog                      // 结构化日志回调，不含 Authorization
})
```

返回 `{url: 'http://127.0.0.1:<port>/v1', placeholderKey, port, stats(), setStage, close()}`。`server.listen(0, '127.0.0.1')` 由系统分配随机端口；`server.once('error', reject)` 把端口冲突等启动错误交给调用方转成 `engine-model`。

**统计字段 `stats()`**：`requests`、`streamRequests`、`authRejected`、`failures`、`emptyResponses`、`emptyStreak`、`emptyStreakMax`、`rejectedAfterBreak`、`tripped`、`lastError`、`upstreamErrors`、`upstreamRetries`、`upstreamErrorStreak`、`rateLimitFailures`、`lastRateLimit`、`switchesToFallback`、`fallbackRequests`、`usedFallback`。引擎退出后 `native-run.js` 把 `rateLimitFailures`、`lastRateLimit.message/retryAfterMs/channelRejection` 写进 `EngineResult` 的 `rateLimited` 等字段，供上层 429 接力判定。

### 4.2 请求生命周期

```mermaid
sequenceDiagram
  autonumber
  participant EP as FSoft 引擎 (OpenAI 客户端)
  participant B as llm-bridge.js
  participant P as openai-bridge.js
  participant L as 宿主 llm.stream

  EP->>B: POST /v1/chat/completions, Bearer dsh-bridge-...
  B->>B: bearerOf + PLACEHOLDER_KEY_PATTERN + 精确匹配 placeholderKey
  alt key 无效
    B-->>EP: 401 invalid_api_key（不回显收到的 key）
  else stats.tripped 已熔断
    B-->>EP: 400 empty_response_breaker（不读 body、不打上游、不记请求）
  else 准入通过
    B->>B: readBody（上限 32 MiB）+ JSON.parse
    B->>P: toLlmRequest({provider, model, reasoningEffort: effortOf(stage), body})
    P-->>B: GenerateOptions
    loop 桥内退避重试 / 备选切换
      B->>L: llm.stream({...reqOptions, signal: ac.signal})
      L-->>B: StreamChunk（text-delta / tool-call-delta / usage / finish / reasoning-delta）
      B->>B: 统计 chunkKinds / chunkTotal / usageSeen / ttftMs / decodeMs / produced
      alt 流已产出分片
        B->>P: streamChunkToSse(chunk)
        P-->>B: SSE 帧
        B-->>EP: 实时写 200 SSE 帧
      else 仅 reasoning / usage / finish，尚未写 200 头
        B->>B: 暂存 buffered（失败时可直接回 HTTP 状态码）
      end
    end
    alt 成功
      B->>P: chunksToCompletion（非流式）或 flushBufferedSse + [DONE]（流式）
      P-->>B: 响应体 / SSE
      B-->>EP: 200 JSON / SSE
    else 失败
      B-->>EP: HTTP 错误体，或流已写出正文后的流内 error 帧 + [DONE]
    end
  end
```

- `readBody` 上限 `MAX_BODY_BYTES = 32 * 1024 * 1024`，超限返回 `413` 并 `req.destroy()`；非法 JSON 返回 `400`。
- `toLlmRequest` 抛错（缺 provider/model、messages 非法等）返回 `400 invalid_request_error`。
- 流式路径在首个**产出型** chunk（`text-delta` 或 `tool-call-delta`）到达前先攒 `buffered`：若失败只带 reasoning/usage/finish 且尚未写 `200` 头，就能直接回 HTTP 状态码，让 OpenAI SDK 按状态重试；一旦 `streamLive`，失败不能再改 HTTP 状态码或重发（会重复拼接正文/参数），改发 OpenAI 标准流内 error 对象，其 `error.code` 用十进制状态码让 pydantic-ai 的 `stream_error` 还原状态。
- 每次请求独立记录 `chunkKinds`（只记类型名与条数，正文不落日志，可能含源码与文章内容）、`chunkTotal`、`usageSeen`、`ttftMs`（首 token 等待）、`decodeMs`（从首个产出版分片到收尾的生成时间）、`tools`（`summarizeToolCalls` 只含工具名与参数前 40 字符，最多 4 项、总长 240 字符）。`finish(status)` 统一输出结构化日志，日志回调异常被吞掉不影响请求。

### 4.3 取消、超时与客户端断连

请求级 `AbortController`（`reqAc`）贯穿整个请求周期（含重试退避）；每次上游尝试再建一个子 `ac`，由 `onReqAbort = () => ac.abort()` 把 `reqAc` 的 abort 转发给 `llm.stream({signal: ac.signal})`。

- `onClientGone`：响应未写完时 `res.on('close')` 触发 `reqAc.abort()`；`finishClientGone()` 记 `failures++`、`lastError = 'client disconnected'`、`finish(499)`，并在未写头时回 `499`。
- 超时：`setTimeout(() => { timedOut = true; ac.abort() }, timeoutMs)` 把超时转成 `{status: 504, code: 'TIMEOUT', retryable: true}`；`sleep(delay, reqAc.signal)` 在退避期间监听 abort，取消时立即结束等待。
- 上游流被 `signal` 中止后可能不抛错而直接结束迭代：出口显式检查 `!failure && ac.signal.aborted`，绝不把超时/取消落进 `200` 成功分支。
- 请求结束时清理 `timer`、移除 `onReqAbort` 与 `res.off('close', onClientGone)`，避免监听器泄漏。

### 4.4 重试、备选切换与熔断决策

```mermaid
flowchart TD
  A["收到上游 chunk 或失败"] --> B{"得到 failure?"}
  B -->|否| OK["成功出口<br/>upstreamErrorStreak = 0<br/>noteOutcome(produced)"]
  OK --> OK1{"空产出达阈值且主模型 + 有备选?"}
  OK1 -->|是| SW["switchToFallback<br/>attempt = -1 重发当前请求"]
  OK1 -->|否| RET["200 JSON / SSE 返回引擎"]
  B -->|是| C{"主模型 + 有备选<br/>且未开流<br/>且 modelUnavailable?"}
  C -->|"429 / 401 / 403 / 404 / 重试耗尽"| SW
  C -->|否| D{"isRateLimitFailure?"}
  D -->|是| RL["rateLimitFailures++ / lastRateLimit<br/>noteUpstreamFailure<br/>立即回 429，不等待不重试"]
  D -->|否| E{"wantsStream 且 streamLive?"}
  E -->|是| SE["noteUpstreamFailure<br/>流内 error 帧，不重试"]
  E -->|否| F{"retryable 且 attempt &lt; retryBudget<br/>且未熔断?"}
  F -->|是| RT["upstreamRetries++<br/>指数退避 retryDelayMs<br/>await sleep(delay, reqAc.signal)"]
  RT --> A
  F -->|否| EF["noteUpstreamFailure<br/>sendHttpError"]
```

**连续空产出熔断**（`emptyStreakLimit`，默认 3）：

- 「产出」定义为出现 `text-delta` 或 `tool-call-delta`；只有 `reasoning-delta` / `usage` / `finish` 的调用算空——既不能让引擎写文章，也已在计费。
- 计数采用**衰减**而非「有产出即清零」：有产出时 `emptyStreak = max(0, emptyStreak - 1)`，空产出时 `+1`；空产出与正常产出 1:1 交替时计数持平，故障占比过半才持续上涨，通道真恢复时照样归零。该语义与 Python 侧 `ChannelBreaker.note()` 完全一致。
- 依据真机数据：正常任务最大游程 1，故障任务（`job-mw80h05t-2`）连续 27 次，中间无过渡带，阈值 3 既不误伤又能在第 4 次请求时停手。
- 达到阈值时：若当前为主模型且配置了备选，先 `switchToFallback()` 再试一次；否则 `stats.tripped = true`，后续请求在**读 body 与建立会话记录之前**直接回 `400` + `error.code = 'empty_response_breaker'`，`rejectedAfterBreak++`，不进 `emptyResponses`（未打上游）。选 `400` 是因为 openai SDK 只对 408/409/429/>=500 自动重试，且 >=500 会被 pydantic-ai 归成 `ModelUnavailableError` 命中 `FallbackModel` 实现同源二次烧额度；`400` 是唯一既不重试也不进 fallback 分类的拒绝码。
- 仅在「上游正常结束」的出口调用 `noteOutcome(produced)`；中途失败已由 `failures`/`noteUpstreamFailure` 记账，不清零熔断游程。

**持续上游失败熔断**（`upstreamBreakerLimit`，默认 12）：`noteUpstreamFailure` 累加 `upstreamErrors` 与 `upstreamErrorStreak`，成功后清零；连续失败达 12 次即置 `stats.tripped`，日志记 `empty-breaker`，避免每个叶子各自烧完重试预算（单次桥内重试最多 5 次，12 次即至少 60 次上游请求仍全败）。

**429 与渠道拒绝例外**：

| 判定函数 | 语义 |
| --- | --- |
| `isRateLimitFailure(failure)` | `code === 'RATE_LIMIT'` 或 `status === 429`；但 `ACCOUNT_QUOTA` / `QUOTA` 虽同样映射为 429，不算限流（重提只会白撞额度） |
| `isChannelRejectionFailure(failure)` | 对 `code + message` 做不区分大小写正则匹配，命中 `access_rejected`、`[U002]` 或 `4011` 之一即为渠道级访问拒绝（如池化账号 `access_rejected [U002]`）；它映射为 429，但立即重提照样被拒，上层据此停止自动接力 |

429 在桥内**不等待、不重试**：立即回 429 给引擎，由引擎侧 `channel_breaker.py` 判整轮结束、上层 `index.js` 自动重新提交任务接力（真机 `wb-cn-cooldown` 可达一小时，桥内退避只会把整轮拖死）。`retryAfterMs` 优先取上游 `providerRetryAfterMs`（上限 60000ms），否则指数退避 `min(baseMs * 2^attempt, 15000) + 随机抖动`。

**备选模型切换**：`fallbackProvider` 与 `fallbackModel` 同时非空时启用；主模型遇 429、401/403/404、重试耗尽或空产出压力达阈值即切到备选，本轮内**粘滞使用**（`activeTarget = 'fallback'`），不再回跳，避免两个模型在故障期来回抖动；切换时重置 `emptyStreak` 与 `upstreamErrorStreak`，记 `kind: 'model-switch'` 日志。流式已写出正文后不能切换重发（会拼接两份正文）。

### 4.5 日志事件类型

`onLog` 输出结构化事件（全部不含 `Authorization` / 正文 / 占位 key）：

| `kind` | 触发时机 | 主要字段 |
| --- | --- | --- |
| 普通访问日志 | `finish(status)` | `at`、`method`、`path`、`status`、`ms`、`tools?`、`ttftMs?`、`decodeMs?`、`chunks?`、`chunkTotal?`、`usage?` |
| `upstream-error` | `noteUpstreamFailure` | `at`、`detail`（code、HTTP status、消息前 200 字符） |
| `upstream-retry` | 桥内退避重试前 | `at`、`detail`（code、第几次/预算、延迟毫秒） |
| `model-switch` | 切换到备选模型 | `at`、`detail`（主/备 provider/model、原因） |
| `empty-breaker` | 空产出或持续上游失败触发熔断 | `at`、`detail`（压力峰值/连续失败次数） |

`native-run.js` 给每条日志加 `phase: 'bridge'`；`index.js` 的 `recordNativeLog` 从 `phase === 'bridge'` 且 `usage.output > 0 && ms > 0` 的条目采样 `outputTokens / durationMs / ttftMs`，形成面板的 `tok/s` 徽标与 `codewiki_progress` 吞吐行。

## 5. 与引擎侧熔断和 429 接力的协同

桥与引擎侧独立计数、共享同一阈值：`index.js` 的 `Config.emptyStreakLimit`（默认 3）经 `liveConfig` → `runNativeJob({emptyStreakLimit})` 同时传给 `startLlmBridge` 与 `runEngine` 的 `payload.emptyStreakLimit`，Python 侧 `channel_breaker.py::install(empty_streak_limit)` 用它构造进程级 `ChannelBreaker`。两侧阈值必须一致：否则会出现「引擎还认为通道健康、桥已全部拒绝」的窗口，那段每次请求都以 `APIError` 记账，看起来像上游故障。

```mermaid
sequenceDiagram
  autonumber
  participant B as llm-bridge.js
  participant EP as entry.py / FSoft 引擎
  participant CB as channel_breaker.py
  participant NR as native-run.js
  participant IDX as index.js JobService

  B->>EP: 400 empty_response_breaker 或 429
  EP->>CB: GuardedModel.request / guarded_call_llm 捕获 ModelHTTPError
  alt code == BRIDGE_TRIP_CODE
    CB->>CB: breaker.trip（置熔断位，抛 ChannelBreakerTripped(BaseException)）
  else 429 且非 ACCOUNT_QUOTA/QUOTA
    CB->>CB: breaker.trip（整轮判停）
  else 空产出达阈值
    CB->>CB: breaker.note(False) → ChannelBreakerTripped
  end
  CB-->>EP: ChannelBreakerTripped 穿透各叶子的 except Exception
  EP-->>NR: JSON-lines result（带失败证据）
  NR->>B: bridge.stats() / bridge.close()
  NR-->>IDX: EngineResult（rateLimited / rateLimitRetryAfterMs / rateLimitChannelRejection）
  alt 429 且非渠道拒绝
    IDX->>IDX: decideRateLimitRelay → relay 立即重提 / wait 冷却后重提
  else 渠道拒绝 access_rejected [U002]
    IDX->>IDX: 停止自动接力并提示更换模型/渠道
  end
```

设计要点：

- `ChannelBreakerTripped` 继承 `BaseException` 而非 `Exception`：引擎中把失败吞成「这页无需改动」的位置写的都是 `except Exception`，只有非 `Exception` 能穿透到 `entry.py` 翻成契约终态。
- `channel_breaker.py` 的 `install()` 把 `create_fallback_models` 与 `call_llm` 的所有 `sys.modules` 绑定换成熔断包装（`GuardedModel` 包在 `UsageModel` 外层以保留逐请求记账），同时通过 `_disable_openai_sdk_retries()` 把 `openai.OpenAI` / `AsyncOpenAI` 默认 `max_retries` 置 0，避免 SDK 对 429 自行退避。
- 桥侧 `stats.tripped` 与引擎侧 `ChannelBreaker.tripped` 是两道独立闸门：桥先熔断时返回 `400 empty_response_breaker`，引擎据此升级本进程熔断位；引擎先熔断时后续请求在入口即抛，不再向桥发一个 token。

## 6. 配置、构建与运行环境

| 来源 | 键 / 字段 | 对桥的影响 |
| --- | --- | --- |
| `index.js` `Config` / `liveConfig` | `batchProvider`、`batchModel`、`batchReasoningEffort` | 决定 `startLlmBridge` 的 `provider`、`model`、`reasoningEffort`；二者留空会在提交任务时显式报错，不静默猜模型 |
| 同上 | `effortByStage` | 按 `ENGINE_STAGES` 阶段名分别配置思考档位，`setStage()` 据此选档，未配阶段回落 `batchReasoningEffort` |
| 同上 | `fallbackProvider`、`fallbackModel`、`fallbackReasoningEffort` | 备选模型路由与粘滞切换 |
| 同上 | `emptyStreakLimit`（默认 3）、`requestLimit` | 空产出熔断阈值；前者桥/引擎共享 |
| `cordis.patch.yml` | `codewiki` 配置覆盖条目 | 声明上述键（以及 `nativeEngine`、`nativeEngineTimeoutMs` 等），bundle 补丁随包自动合并；`nativeEngineTimeoutMs` 影响桥单次调用超时 `min(timeoutMs, 10min)` |
| `index.js` `nativeEnginePlan` | `CODEWIKI_BASE_URL`、`CODEWIKI_API_KEY`、`CODEWIKI_MAIN_MODEL`、`CODEWIKI_CLUSTER_MODEL`、`CODEWIKI_NO_KEYRING=1` | 传给引擎子进程的唯一模型通道信息，占位 key 只活在进程环境里，不落盘不进日志；同时关闭 keyring 防止引擎自行翻凭证库 |
| `package.json` | `engines.node >= 24.9.0`、`"type": "module"`、`dsh.bundle.patch: "./cordis.patch.yml"` | 决定 ESM 加载方式与 bundle 补丁装配 |
| `tools/fsoft-engine/setup-env.sh` | 独立 venv、`pip check`、import 冒烟 | 保证引擎侧 OpenAI SDK / pydantic-ai 版本闭合，是 `finishFailureToHttp` 与 `channel_breaker.py` 所依赖的异常形态能稳定成立的前提；详见 [Build,_packaging_and_configuration.md](build-packaging-and-configuration.md) |

详见 [workspace_manifest_and_documentation_state.md](workspace-manifest-and-documentation-state.md) 的环境与锁校验，以及 [engine_execution_client.md](engine-execution-client.md) 的进程启动与 JSON-lines 协议。

## 7. 关键不变量与排障

1. **凭证不越界**：任何日志、错误体、返回值、`toLlmRequest()` 结果都不含真实 `api_key` 或 `Authorization`；`Authorization` 仅被 `bearerOf()` 取出用于校验占位 key，取完即弃。
2. **占位 key 闸门不可绕过**：所有 `/v1` 请求必须精确匹配当次随机 `placeholderKey` 且符合 `PLACEHOLDER_KEY_PATTERN`，否则 `401 invalid_api_key`；错误体不回显收到的 key。
3. **熔断状态码必须是 400 + `empty_response_breaker`**：换成 503/502 会被 openai SDK 重试并被 pydantic-ai 归入 fallback，导致同源模型二次烧额度。
4. **流式不补 `finish_reason`、不重发已开流请求**：`streamChunkToSse` 逐帧只映射真实 chunk；`streamLive` 后失败只发流内 error 帧，不切备选、不退避重试。
5. **先关桥会制造 502**：`native-run.js` 必须在引擎进程退出后才 `bridge.close()`，关闭前先 `bridge.stats()` 取走统计。

| 现象 | 排查方向 |
| --- | --- |
| `engine-model`：模型通道无法建立 | 检查 `startLlmBridge` 入参（`llm.stream`、`provider`、`model`）与端口绑定错误 |
| 大量 `401 invalid_api_key` | 引擎侧 `CODEWIKI_API_KEY` 未取到 `bridge.placeholderKey`，或外部进程扫端口（查 `stats().authRejected`） |
| `400 empty_response_breaker` | 查 `stats().emptyResponses`、`emptyStreakMax` 与 `usage` 日志：上游 200 却无正文无工具调用；确认 `emptyStreakLimit` 桥/引擎一致，必要时配置 `fallbackModel` |
| 桥内 `upstream-retry` 密集且最终熔断 | 查 `stats().upstreamErrors`、`upstreamErrorStreak`、`lastError` 与 `upstreamRetries`；`upstreamBreakerLimit` 默认 12 |
| 429 后本轮直接失败而非等待 | 预期行为：`isRateLimitFailure` 立即回 429，由 `index.js::decideRateLimitRelay` 判定 relay/wait/none；若为 `access_rejected [U002]`，`rateLimitChannelRejection` 为 true，上层会停止自动接力 |
| `finish_reason` 异常 / pydantic 校验失败 | 检查是否把 `error`/`aborted` 误折成 `finishReasonToOpenAI`；这类 reason 必须先经 `finishFailureToHttp` 转为错误响应 |
| 工具调用链断或参数截断 | 检查 `messageToDsh` 是否保留 assistant 消息与 `source`、tool `tool_call_id` 是否映射为 `toolCallId`、arguments 是否保持原始 JSON 字符串；以及 `foldChunks` 是否过滤了无 name 的调用 |
| 面板吞吐为空 | 查桥日志是否含 `phase:'bridge'`、`usage.output > 0`、`ms > 0`；`499` 客户端断连与空产出不计入 tps 采样 |
