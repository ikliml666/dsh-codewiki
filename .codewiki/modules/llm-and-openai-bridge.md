---
title: LLM 与 OpenAI 兼容桥接层
type: module
source_files:
  - lib/engine/llm-bridge.js
  - lib/engine/openai-bridge.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Production_and_FSoft_Engine_Runtime/FSoft_Engine_JS_Runtime/LLM_and_OpenAI_Bridge.md
---
# LLM 与 OpenAI 兼容桥接层

`LLM_and_OpenAI_Bridge` 是宿主与上游 FSoft Python 引擎之间的**进程内 OpenAI-compatible loopback 桥**。它由两个文件组成：

- `lib/engine/openai-bridge.js`：纯转换层（无 I/O、无网络、无密钥），负责 OpenAI Chat Completion 协议与宿主 DSH `GenerateOptions`/`StreamChunk` 之间的双向映射。
- `lib/engine/llm-bridge.js`：HTTP 服务层，监听 `127.0.0.1:<随机端口>`，实现准入校验、阶段档位选择、流式/非流式转发、上游退避重试、限流与空产出熔断、请求级取消和结构化日志统计。

本模块存在的唯一理由：FSoft 原生引擎只认 OpenAI-compatible 的 `base_url` + `api_key`，而真实模型凭证只存在于宿主 provider 内部。插件既不保存也不传递密钥，因此由桥把引擎的请求翻译成宿主的 `llm.stream(GenerateOptions)`，再把返回的 chunk 流翻译回 OpenAI 响应。编译编排与终态裁决见 [FSoft_Engine_JS_Runtime](fsoft-engine-js-runtime.md)，引擎侧进程协议与 Python 运行时见 [FSoft_Engine_Python_Runtime](fsoft-engine-python-runtime.md)。

## 1. 凭证边界与安全模型

这是整个迁移最不能破的一条约束：桥**不读**任何凭证文件、**不接收**真实 `api_key`、**不转发** `Authorization` 头。引擎侧只拿到 `http://127.0.0.1:<随机端口>/v1` 和一个每次启动随机生成、不复用、不落盘、不进日志的占位 key（`dsh-bridge-<64 位 hex>`）；占位 key 的唯一作用是让引擎的 OpenAI 客户端肯发请求。真实凭证只存在于宿主 provider 内部，桥通过注入的 `llm` 对象间接触发调用，全程看不见它。

三重防护缺一不可，因为桥本质上等于「用宿主凭证换任意模型调用」的开关：

| 防护 | 机制 | 阻断的威胁 |
| --- | --- | --- |
| loopback 绑定 | `server.listen(0, '127.0.0.1', ...)` | 外网访问 |
| 随机端口 | 监听端口 `0` 由系统分配 | 同机其它进程猜测端口 |
| 占位 key 校验 | `/v1` 请求须带 `Bearer dsh-bridge-...` 且与本次生成的 key 全等 | 误连、端口扫描、未授权本机调用 |

访问日志与错误日志只记录 `method/path/status/ms/请求 id` 等结构化字段，**不记** `Authorization`、请求体或文章正文；`bearerOf(req)` 取出的 token 只用于校验，取完即弃；401 错误体也不回显收到的 key，避免把用户误配的真实 key 写进日志。`toLlmRequest` 的返回值中永远没有 `apiKey` 字段。

```mermaid
flowchart LR
  subgraph Host["宿主进程（cordis）"]
    LLM["宿主 llm 服务<br/>llm.stream(GenerateOptions)<br/>真实凭证仅在此处"]
    CFG["插件配置<br/>batchProvider / batchModel<br/>effortByStage"]
    BR["startLlmBridge<br/>127.0.0.1 随机端口<br/>占位 key 闸门"]
    CONV["openai-bridge.js<br/>纯转换层"]
    LLM -->|"注入 llm 对象"| BR
    CFG -->|"provider / model / effort"| BR
    BR --> CONV
  end
  subgraph Engine["FSoft Python 引擎子进程"]
    PY["entry.py / FSoft adapter<br/>CODEWIKI_BASE_URL<br/>CODEWIKI_API_KEY=占位 key<br/>CODEWIKI_NO_KEYRING=1"]
    SDK["OpenAI SDK / pydantic-ai"]
    PY --> SDK
  end
  SDK -->|"HTTP 127.0.0.1 随机端口<br/>Bearer dsh-bridge-..."| BR
  BR -->|"GenerateOptions（无凭证）"| LLM
  LLM -->|"StreamChunk 流"| BR
  BR -->|"OpenAI JSON / SSE"| SDK
```

引擎子进程的模型通道环境变量由 `index.js` 的 `nativeEnginePlan(channel, { requestId, bridge, model, clusterModel })` 注入：`CODEWIKI_BASE_URL = bridge.url`、`CODEWIKI_API_KEY = bridge.placeholderKey`、`CODEWIKI_MAIN_MODEL`、`CODEWIKI_CLUSTER_MODEL`，同时设 `CODEWIKI_NO_KEYRING = '1'` 禁止引擎自己翻本机凭证库。模型名必须显式传入，因为桥的返回对象只负责转发、不含 `model` 字段。

## 2. 架构与模块关系

```mermaid
flowchart TB
  subgraph Upstream["上层编排"]
    IDX["index.js<br/>createJobService / startNativeRun<br/>afterRateLimitOutcome"]
    NR["native-run.js<br/>runNativeJob"]
    CL["client.js<br/>runEngine（JSON-lines 进程协议）"]
  end
  subgraph BridgeMod["LLM_and_OpenAI_Bridge（本模块）"]
    LB["llm-bridge.js<br/>startLlmBridge / setStage<br/>stats / close / onClientGone / onReqAbort"]
    OB["openai-bridge.js<br/>PLACEHOLDER_KEY_PATTERN / toLlmRequest<br/>chunksToCompletion / streamChunkToSse<br/>finishFailureToHttp / finishReasonToOpenAI"]
    LB --> OB
  end
  subgraph Downstream["引擎侧"]
    EP["entry.py::_model_config<br/>channel_breaker.py::ChannelBreaker"]
  end
  IDX -->|"deps.llm=llmRef, emptyStreakLimit"| NR
  NR -->|"startLlmBridge(...)"| LB
  NR -->|"engineFor({bridge}) → nativeEnginePlan"| CL
  NR -->|"onProgress 中 setStage(p.stage)"| LB
  CL -->|"stdin 请求行 + 环境变量"| EP
  EP -->|"OpenAI-compatible HTTP"| LB
  LB -->|"stats() / close() in finally"| NR
  NR -->|"rateLimited / rateLimitChannelRejection"| IDX
```

上下游职责分工：

- 上层调度、进度帧映射与 429 接力重提在 [Extension_Orchestration_and_Job_Control](extension-orchestration-and-job-control.md) 与 [Extension_Orchestration_API_and_Worker](extension-orchestration-api-and-worker.md)。
- `runNativeJob` 的裁决链、环境校验、质量门与落地器见 [Native_Runtime_Lifecycle_and_Snapshot_State](native-runtime-lifecycle-and-snapshot-state.md) 和 [Native_Output_Application_and_Quality_Gate](native-output-application-and-quality-gate.md)。
- 引擎契约与结果校验见 [Engine_Entrypoint,_Result_Contract,_and_Output](engine-entrypoint-result-contract-and-output.md)。
- Python 侧熔断补丁 `channel_breaker.py` 与入口 `entry.py` 见 [FSoft_Engine_Python_Runtime](fsoft-engine-python-runtime.md)。

## 3. 协议面与导出契约

桥只实现引擎真正用到的部分，不假装完整 OpenAI 协议。

| 端点 | 准入 | 成功响应 | 说明 |
| --- | --- | --- | --- |
| `GET /healthz` | 公开 | `200 { ok: true, provider, model }` | 桥自身存活，不含任何模型凭证信息 |
| `GET /v1/models` | 占位 key | `200 { object: 'list', data: [{ id: model, object: 'model', owned_by: provider }] }` | 引擎/探针的连通性检查 |
| `POST /v1/chat/completions` | 占位 key | 非流式 JSON 或 `text/event-stream` SSE | `stream` 缺省/`false` 返回 `chunksToCompletion`；`stream: true` 逐帧 `streamChunkToSse` 并以 `data: [DONE]` 收尾 |
| 其它路径/方法 | — | `404 invalid_request_error` | 明确拒绝 |

请求体读取上限 `MAX_BODY_BYTES = 32 * 1024 * 1024`，超限回 `413` 并销毁连接；非合法 JSON 回 `400 invalid_request_error`。`startLlmBridge` 的入参校验要求 `llm.stream` 为函数、`provider` 与 `model` 非空，否则直接抛出。

`startLlmBridge(opts)` 返回对象契约：

```text
{
  url: `http://127.0.0.1:${port}/v1`,
  placeholderKey: 'dsh-bridge-' + randomBytes(32).toString('hex'),
  port,
  stats: () => ({ ...stats }),
  setStage: (stage) => void,
  close: () => Promise<void>
}
```

`lib/engine/openai-bridge.js` 导出的纯函数：

| 导出 | 职责 |
| --- | --- |
| `PLACEHOLDER_KEY_PATTERN` | `/^dsh-bridge-[a-z0-9-]+$/`，占位 key 格式校验 |
| `toLlmRequest({ provider, model, reasoningEffort, body })` | OpenAI 请求体 → DSH `GenerateOptions` 子集 |
| `finishReasonToOpenAI(reason)` | DSH 终止原因 → `stop` / `tool_calls` / `length`；非终止型 `error`/`aborted` 直接抛错 |
| `finishFailureToHttp(reason)` | DSH `finish { reason: { kind: 'error'|'aborted', failure } }` → HTTP 错误描述 `{ status, message, code, retryable, retryAfterMs?, type }` |
| `chunksToCompletion({ id, model, chunks })` | chunk 流 → OpenAI 非流式 `chat.completion` |
| `streamChunkToSse(c, { id, model, created })` | 单个 chunk → SSE 帧数组，不补 `finish_reason`、不补 `[DONE]` |
| `sseFrame(payload)` | 生成 `data: <json>\n\n` 单帧 |

`lib/engine/llm-bridge.js` 另外导出 `isRateLimitFailure(failure)` 与 `isChannelRejectionFailure(failure)`，供失败分类识别。

### 阶段档位选择

`effortByStage` 的键是引擎契约阶段名（`graph`/`cluster`/`articles`/`proofread`/`validate`/`index`/`baseline`/`commit`）。`native-run.js` 在 `runEngine` 的 `onProgress` 回调里同步调用 `bridge?.setStage?.(p.stage)`；桥内 `effortOf(stage)` 取 `effortByStage?.[stage]`，留空则回落到 `reasoningEffort`。未配置阶段档位时行为与全局单档完全一致。

## 4. 请求方向：OpenAI → DSH GenerateOptions

`toLlmRequest` 是纯函数，可独立 TDD；provider/model 由桥的路由决定，与请求体无关。

```mermaid
flowchart LR
  REQ["OpenAI chat.completion 请求体"] --> MSG["逐条 messageToDsh(msg, route)"]
  MSG --> SYS["system / developer<br/>抽到 system 槽并换行拼接"]
  MSG --> USER["user<br/>contentToBlocks 摊平 text"]
  MSG --> ASST["assistant<br/>text + tool-call 块<br/>附 source.kind='model'"]
  MSG --> TOOL["tool<br/>ToolResultMessage<br/>toolCallId = tool_call_id"]
  SYS --> OPT["GenerateOptions 子集<br/>provider / model / messages<br/>system / reasoningEffort<br/>tools / temperature / maxTokens / stop"]
  USER --> OPT
  ASST --> OPT
  TOOL --> OPT
  REQ --> SCH["tools[].function → ToolSchema"]
  SCH --> OPT
```

关键语义（任何一处错都会让 agentic 工具循环断链）：

- **system one-shot**：`system` 与 `developer` 消息统一抽到 `system` 槽；`content` 支持字符串或 parts 数组，`contentToBlocks` 只保留 `type === 'text'`，显式跳过 `image_url` 等非文本部分（引擎只发文本）。
- **assistant.tool_calls → tool-call 块**：`arguments` 保持原始 JSON **字符串**；DSH 的 `ToolCallBlock.arguments` 就定义为 raw JSON string，提前 parse 会破坏增量拼接。content 为 `null` 但带 `tool_calls` 的消息必须保留，否则调用链断。
- **assistant.source 不可省略**：宿主 `LlmRuntime.forAdapter()` 无条件读 `message.source.replayState`，缺 `source` 会抛 `Cannot read properties of undefined (reading 'replayState')` 使整轮判 error。桥填 `{ kind: 'model', provider, model }`，**不伪造** `replayState`（桥无 replay 能力）。
- **tool 消息**：`tool_call_id` 必填，映射为 `toolCallId`，`is_error === true` 映射为 `isError`。
- **tools 映射**：`tools[].function` → `ToolSchema`（`name` / `description` / `parameters`）；缺这一步工具循环退化成空谈；`parameters` 非对象时用 `{ type: 'object', properties: {} }` 兜底。
- 除 system 外没有其他消息时抛 `toLlmRequest: 除 system 外没有任何消息`；返回对象不含 `signal` 与 `sessionId`（由服务器层添加），也不含 `apiKey`。

## 5. 响应方向：DSH StreamChunk → OpenAI

`foldChunks` 是流式与非流式共用的折叠中间态，保证两条路径行为同源。

```mermaid
flowchart TB
  CH["llm.stream(GenerateOptions) 的 StreamChunk"] --> KIND{"chunk.type"}
  KIND -->|"text-delta"| TXT["累加 text"]
  KIND -->|"tool-call-delta"| CALL["按 index 累加 id / name / argumentsDelta"]
  KIND -->|"usage"| USG["记录 TokenUsage"]
  KIND -->|"finish"| FIN["记录 finish.reason"]
  KIND -->|"reasoning-delta / block-start / block-end"| SKIP["忽略：不进正文、不伪造结束"]
  TXT --> FOLD["foldChunks 中间态"]
  CALL --> FOLD
  USG --> FOLD
  FIN --> FOLD
  FOLD --> COMP["chunksToCompletion<br/>非流式 JSON"]
  FOLD --> SSE["streamChunkToSse<br/>逐帧 SSE，不补 finish_reason"]
```

- **工具调用拼接**：`tool-call-delta` 按 `index` 合并，只产出带 `name` 的调用（无 name 的调用引擎无法执行，混进去会产生难以定位的错误）；缺 `id` 时补 `call_<8 位随机>`；按 index 排序输出。
- **纯工具调用**：OpenAI 语义下 `content` 为 `null` 而不是空串，`finish_reason` 为 `tool_calls`。
- **finish_reason 合法值**：仅 `stop` / `tool_calls` / `length`；`error` / `aborted` 必须先经 `finishFailureToHttp` 转成 HTTP 错误或流内 error 帧，绝不允许折成 HTTP 200 + 空 `content`（否则 OpenAI SDK 不重试，Python 侧还会把它累计成 3 次空产出触发整轮熔断）。
- **usage 字段映射**：DSH 的 `inputTokens` 是**不含缓存**的净输入，而 OpenAI 的 `prompt_tokens` 含缓存，故 `prompt_tokens = inputTokens + cacheReadTokens + cacheWriteTokens`、`completion_tokens = outputTokens`、`prompt_tokens_details.cached_tokens = cacheReadTokens`。
- **逐帧转发 vs 整流折叠**：`streamChunkToSse` 的入参是单个中间 chunk，绝不替它补 `finish_reason` 或 `[DONE]`，否则引擎会把每个中间分片当成一轮结束（既不执行工具也没拿到正文）；`chunksToSse` 式的补结束语义只适用于已结束的整条流。
- **reasoning 不进正文**：`reasoning-delta` 等被显式丢弃，思考内容不该出现在文章正文里。

## 6. 请求生命周期、重试与熔断

```mermaid
sequenceDiagram
  participant E as FSoft 引擎（Python）
  participant B as llm-bridge.js
  participant L as 宿主 llm.stream
  E->>B: POST /v1/chat/completions（Bearer 占位 key）
  B->>B: 校验 /v1 占位 key 与 stats.tripped
  B->>B: readBody → toLlmRequest（effortOf(currentStage)）
  loop attempt = 0 .. upstreamRetries
    B->>L: llm.stream({ ...options, signal: ac.signal })
    alt 首个产出型 chunk 之前失败
      L-->>B: finish error / 异常 / 超时
      B->>B: failure 分类（429 不重试，retryable 则退避 sleep）
    else 正文或工具分片已写出后失败
      L-->>B: 流中断
      B-->>E: 流内 error 帧 + [DONE]（不重试以免正文重复）
    else 正常结束
      L-->>B: text-delta / tool-call-delta / usage / finish
      B-->>E: SSE 逐帧 + [DONE] 或 chunksToCompletion JSON
      B->>B: noteOutcome(produced)、重置 upstreamErrorStreak、finish(200)
    end
  end
  E-->>B: 响应未写完即 close
  B->>B: onClientGone → reqAc.abort → finishClientGone(499)
```

### 6.1 流式缓冲与首 token 计时

流式请求在**首个正文/工具分片**到达前先把 chunk 存入 `buffered`：如果失败只带 reasoning/usage/finish 就来了，尚未写 200 头，桥可以直接回 HTTP 状态码让 OpenAI SDK 按状态重试。一旦出现 `text-delta` 或 `tool-call-delta`，写 SSE 头并冲刷缓冲，此后 `streamLive = true`。`ttftMs = firstProduceAt - started` 为首个产出分片等待时间，`decodeMs = Date.now() - firstProduceAt` 为生成阶段耗时；`index.js` 的 `recordNativeLog` 用这两个字段与 `usage.output` 采样计算面板的 `tps` 吞吐徽标。

### 6.2 上游错误与退避重试

`finishFailureToHttp` 把 DSH 的 `finish.reason`（`kind` 为 `error` / `aborted` 且带 `failure`）映射成 HTTP 错误：

| `failure.code` 或状态 | HTTP 状态 | `retryable` |
| --- | --- | --- |
| `RATE_LIMIT` / `ACCOUNT_QUOTA` / `QUOTA` / 429 | 429 | 限流类 `true`（但桥内特判不重试），额度类也 `true`（同样不重试） |
| `AUTH` / `INVALID_CREDENTIAL` / `MISSING_CREDENTIAL` / `ACCOUNT_TOKEN_INVALID` | 401 | `false` |
| `INVALID_REQUEST` / `UNSUPPORTED_OPTION` / `UNSUPPORTED_REASONING_EFFORT` / `CONTEXT_WINDOW_EXCEEDED` / `INVALID_MODEL_MAX_TOKENS` | 400 | `false` |
| `TIMEOUT` | 504 | `true` |
| 其它可识别 4xx/5xx 或 `SERVER` / `TRANSPORT` / `STREAM_CLOSED` / `MALFORMED_RESPONSE` / `EMPTY_RESPONSE` | 给定的 4xx/5xx 或 502 | 视码而定 |
| `reason.kind === 'aborted'` | 主动取消信号 | `false`（不可重试） |

桥内退避重试上限 `DEFAULT_UPSTREAM_RETRIES = 4`（单次引擎请求最多试 `1 + retryBudget` 次）。`retryDelayMs` 优先使用上游 `providerRetryAfterMs` / `retryAfterMs`（上限 60s），否则指数退避 `min(800 * 2^attempt, 15000)` 加随机抖动（基础退避 < 100ms 时抖 0–10ms，否则 0–300ms）。退避期间 `sleep(delay, reqAc.signal)` 可被客户端断连立即唤醒。

**429 是例外**：`isRateLimitFailure` 识别 `RATE_LIMIT` 或 `status === 429`，但排除 `ACCOUNT_QUOTA` / `QUOTA`（额度耗尽映射成 429，重提只会白撞上游）。命中限流时不等待、不重试，立即把 429 回给引擎，同时记录 `stats.rateLimitFailures` 与 `stats.lastRateLimit`（含 `status`、`code`、`message`、`retryAfterMs`、`at`、以及渠道拒绝标记）。`native-run.js` 在 `settle` 时把这些字段带进 `EngineResult`，`index.js` 的 `afterRateLimitOutcome` 与 `decideRateLimitRelay` 据此执行「立即重提 / 等冷却重提 / 停止接力」。`isChannelRejectionFailure` 用正则 `/access_rejected|\[U002\]|\b4011\b/i` 识别渠道级访问拒绝——它被映射成 429 但立即重提照样被拒，因此 `rateLimitChannelRejection = true` 时上层不接力，只提示更换模型/渠道。

### 6.3 空产出与持续失败双熔断

```mermaid
flowchart TD
  START["引擎请求到达"] --> TRIP{"stats.tripped?"}
  TRIP -->|"是"| REJ["rejectedAfterBreak++<br/>400 + error.code='empty_response_breaker'<br/>不读 body、不打上游"]
  TRIP -->|"否"| CALL["转发 llm.stream"]
  CALL --> OUT{"本次调用结果"}
  OUT -->|"上游失败且非 429"| UF["noteUpstreamFailure<br/>upstreamErrorStreak++"]
  UF --> UFL{"streak >= upstreamBreakerLimit(12)?"}
  UFL -->|"是"| SET1["stats.tripped = true<br/>kind='empty-breaker'"]
  UFL -->|"否"| RETRY{"retryable 且 attempt < 4?"}
  RETRY -->|"是"| SLEEP["退避后 continue"]
  RETRY -->|"否"| ERR["回 HTTP 错误"]
  OUT -->|"200 正常结束"| PROD{"produced?<br/>有 text-delta 或 tool-call-delta"}
  PROD -->|"是"| DEC["emptyStreak = max(0, emptyStreak-1)<br/>upstreamErrorStreak = 0"]
  PROD -->|"否"| INC["emptyResponses++<br/>emptyStreak++<br/>更新 emptyStreakMax"]
  INC --> INC_LIMIT{"streak >= emptyStreakLimit(3)?"}
  INC_LIMIT -->|"是"| SET2["stats.tripped = true<br/>kind='empty-breaker'"]
```

「空产出」的定义是既无正文也无工具调用；只吃 reasoning/usage/finish 的调用也算空——它既不能让引擎写文章，又已经在计费。计数采用**衰减**而非「有产出即清零」，与 Python 侧 `channel_breaker.py::ChannelBreaker.note` 保持同一语义：多个环节共享通道时，一个叶子异常而其它叶子正常写，清零语义会让健康流量不断把故障计数冲回 0，熔断永不触发；衰减语义下空产出与正常产出 1:1 交替时计数持平，故障占比过半才持续上涨，通道真恢复（持续有产出）时照样归零。

- `DEFAULT_EMPTY_STREAK_LIMIT = 3`：真机实测正常任务最大连续空产出游程为 1，故障任务（如 `job-mw80h05t-2`）为 27，中间无过渡带；0 表示关闭熔断。桥与引擎侧必须收同一个 `emptyStreakLimit` 值，否则会出现「引擎认为通道健康、桥已全部拒绝」的窗口。
- `DEFAULT_UPSTREAM_BREAKER_LIMIT = 12`：持续失败（含不可自动恢复的 4xx 配置/额度错误被各叶子反复撞）时，`upstreamErrorStreak` 达阈值即熔断本轮，避免每个叶子各自烧完重试预算。
- 熔断状态码选 **400 + `error.code = 'empty_response_breaker'`**，而不是 502/503：openai SDK 只对 `408/409/429/>=500` 自动重试，且 `>=500` 会被 pydantic-ai 归成 `ModelUnavailableError` 命中 `FallbackModel` 的 `fallback_on`（而本插件 `fallback_model` 恒等于 `main_model`，等于同一坏上游再烧一遍）。400 是唯一「既不重试、也不进 fallback 分类」的拒绝码。Python 侧 `channel_breaker.py` 的 `BRIDGE_TRIP_CODE` 与之对齐，收到该 code 即以 `ChannelBreakerTripped`（`BaseException` 子类，穿过引擎里的 `except Exception`）终止整轮，已写文章照常落盘。
- 熔断检查在读 body 与建立会话记录**之前**：被挡下的请求既不进上游计费，也不在面板日志里多出一条「请求干了什么」的记录。

### 6.4 取消与超时

`res.on('close', onClientGone)` 在整个请求周期（含重试退避）有效：客户端断连时 `reqAc.abort()`，随后 `finishClientGone()` 记 `499` 与 `client disconnected`。每次尝试另建独立 `AbortController` 并挂 `timeoutMs` 定时器（上层 `native-run.js` 传 `Math.min(timeoutMs, 10 * 60 * 1000)`），超时生成 `504 TIMEOUT` 的可重试失败；上游流被 signal 中止后可能不抛错直接结束迭代，桥显式检查 `ac.signal.aborted` 与 `timedOut`，绝不让被中止的调用落进 200 成功出口。外层 `try/catch` 兜底所有未预期异常为 `500 bridge_error`。

## 7. 日志、统计与上层消费

`onLog` 回调是结构化日志出口，异常被吞掉以免影响请求。日志字段按事件区分：

| 事件 | 字段 |
| --- | --- |
| 常规请求结束 `finish(status)` | `at`、`method`、`path`、`status`、`ms`，成功时可选 `tools`、`ttftMs`、`decodeMs`、`chunks`（各 chunk 类型计数）、`chunkTotal`、`usage`（input/output/cacheRead/cacheWrite） |
| `upstream-error` | `at`、`kind`、`detail`（上游错误码、HTTP 状态与截断后的消息） |
| `upstream-retry` | `at`、`kind`、`detail`（上游 code、第几次重试、退避毫秒数） |
| `empty-breaker` | `at`、`kind`、`detail`（空产出压力或上游持续失败次数，以及熔断声明） |

`summarizeToolCalls(chunks)` 从成功请求的 chunk 中汇总最多 4 条工具调用摘要，只取工具名与参数中 `command`、`path`、`file_path`、`name`、`query`、`component_ids` 的前 40 字符，整体截断到 240 字符，**不含正文**。日志从不写 `Authorization`、请求体或文章正文。

`stats()` 返回的计数供上层复盘与终态附加证据：

```text
requests, streamRequests, authRejected, failures, emptyResponses,
emptyStreak, emptyStreakMax, rejectedAfterBreak, tripped,
lastError, upstreamErrors, upstreamRetries, upstreamErrorStreak,
rateLimitFailures, lastRateLimit
```

消费路径：

- `native-run.js` 在 `runEngine` 的 `finally` 中先取 `bridgeStats = bridge.stats()` 再 `await bridge.close()`——先关桥会让仍在读流的引擎拿到 502。`stats` 中的空产出与限流证据写进 `EngineResult`（`rateLimited`、`rateLimitFailures`、`rateLimitRetryAfterMs`、`rateLimitMessage`、`rateLimitChannelRejection`）。
- `index.js` 的 `recordNativeLog` 把 `phase: 'bridge'` 的事件同时写入内存（最近 40 条给面板）与仓库外 NDJSON（见 [Job_Persistence,_Logging,_and_Update_Stage_Support](job-persistence-logging-and-update-stage-support.md)）；其中带 `usage.output > 0` 与 `ms > 0` 的桥请求成为 `tpsSamples`，供 `jobSummary` 计算 `tps` 与 `avgTtftMs`。`nativeLogBrief` 只白名单透传 `at/phase/kind/detail/method/path/status/ms/text/message/reason/tools` 等字段。

## 8. 配置、环境与构建依赖

桥的参数来自插件设置并经 `liveConfig` / `runNativeJob` 逐层下发：

| 设置键 | 对应桥参数 | 默认值与作用 |
| --- | --- | --- |
| `batchProvider` / `batchModel` | `provider` / `model` | 无默认，提交时显式校验非空；凭证由宿主按 provider 解析 |
| `batchReasoningEffort` | `reasoningEffort` | 留空用模型默认档；档位非法会 200 + 空内容静默空跑 |
| `effortByStage` | `effortByStage` | 按引擎阶段设思考档，缺省回落到 `batchReasoningEffort` |
| `emptyStreakLimit` | `emptyStreakLimit` | 默认 3；同时下发给桥与 Python `channel_breaker`，0 关闭 |
| `nativeEngine` / `nativeEnginePython` / `nativeEngineEntry` / `nativeEngineTimeoutMs` | 引擎进程的启用与超时 | 决定桥是否启动以及 `runEngine` 的整体超时（默认 180 分钟） |

配置声明见 `cordis.patch.yml`（`codewiki` 条目的 `config`，bundle 随包自动合并到 profile；覆盖条目为整对象替换，未写键回落到 `index.js` 的 `Config` 默认值），打包清单见 `package.json`（`type: module`、`node >= 24.9.0`、随包发布 `lib/` 与 `tools/fsoft-engine/setup-env.sh`）。引擎依赖环境由 `tools/fsoft-engine/setup-env.sh` 在独立 venv 中按冻结快照 `--no-deps` 安装并做 `pip check` 与 import 冒烟；依赖不闭合时以 `engine-deps` 明确失败，不会让桥把环境问题伪装成模型问题。

相关构建、环境与验证工具见 [Build,_Packaging,_and_Configuration](build-packaging-and-configuration.md) 与 [Engine_Probe_and_Analyzer_Verification_Tools](engine-probe-and-analyzer-verification-tools.md)。

## 9. 关键不变量与排障提示

1. **凭证不跨界**：引擎子进程环境只有 `CODEWIKI_BASE_URL`、`CODEWIKI_API_KEY`（占位 key）、`CODEWIKI_MAIN_MODEL`、`CODEWIKI_CLUSTER_MODEL` 与 `CODEWIKI_NO_KEYRING=1`；任何真实 key 出现在请求体、日志或环境变量里都是违规。
2. **纯转换可测**：`openai-bridge.js` 不做任何 I/O，请求/响应映射与错误码分类应通过纯函数单测钉死。
3. **流式不补结束帧**：逐帧中转时补 `finish_reason` 会在工具调用发完之前截断一轮。
4. **两侧熔断同源同值**：桥的 `emptyStreakLimit` 与 `entry.py` 下发给 `channel_breaker.install()` 的值必须一致；`empty_response_breaker` 与 `BRIDGE_TRIP_CODE` 必须一致。
5. **桥晚于引擎关闭**：`bridge.close()` 必须在 `runEngine` 退出之后，且先 `stats()` 再 `close()`。
6. **429 不等待**：桥不重试限流，冷却与接力由上层 `index.js` 负责；`ACCOUNT_QUOTA`/`QUOTA` 与 `access_rejected [U002]` 类渠道拒绝不自动接力。
7. **熔断拒绝码必须是 400**：改为 5xx 会触发 OpenAI SDK 重试与 pydantic-ai fallback 双重放大。

常见症状与线索：`cluster` 阶段 `engine-model` 且提示缺少模型通道，检查 `nativeEnginePlan` 是否显式传了 `model`（桥没有 `model` 字段）；大量 `401 authRejected`，检查引擎侧是否误配真实 key 或占位 key 是否过期（桥每次启动重新生成）；`emptyResponses` 增长但最终无文章，属上游 200 空产出，结合 `emptyStreakMax` 与 `channel_breaker` 日志判断是模型档位、凭证还是上游故障；`429 rateLimitFailures > 0` 时查看 `rateLimitMessage` 与 `rateLimitChannelRejection` 以区分普通限流和渠道拒绝。
