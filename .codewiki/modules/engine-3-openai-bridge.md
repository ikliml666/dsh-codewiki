---
title: engine_3_openai_bridge：OpenAI-compatible ↔ DSH LLM 纯转换层（base）
type: module
source_files:
  - lib/engine/openai-bridge.js
tags: []
generated_by: fsoft-native
fsoft_page: CodeWiki_Generation_Engine_Pipeline/engine_3/engine_3_openai_bridge.md
---
# engine_3_openai_bridge：OpenAI-compatible ↔ DSH LLM 纯转换层（base）

## 简介

`engine_3_openai_bridge` 对应核心组件 `lib\engine\openai-bridge.js::base`，是整个 CodeWiki 生成引擎流水线中的**阶段 1B 纯转换层**。它只包含一个无 I/O、无网络、无密钥的模块：`lib/engine/openai-bridge.js`。

它存在的根本原因是两端的协议与凭证模型不一致：

- FSoft 原生 Python 引擎（见 [engine_3_native_run](engine-3-native-run.md)）只接受 OpenAI-compatible 的 `base_url` + `api_key`，并通过 HTTP 调用模型。
- DSH 的真实凭证保存在宿主 provider 配置中；插件自 0.10.1 起有硬约束：**既不保存也不传递密钥**。

因此服务器层（[engine_2](engine-2.md) 中的 `lib/engine/llm-bridge.js::startLlmBridge`）在 `127.0.0.1` 上起一个进程内 HTTP 端点，引擎携带占位 key 打过来，桥用宿主自己的 `llm.stream(GenerateOptions)` 调真实 provider。而本模块负责这个桥中**最容易出错、最需要被 TDD 钉死**的部分：OpenAI 协议与 DSH 协议之间的双向纯函数转换。

模块不持有 `AbortController`、不读写网络、不生成占位 key，也不引入任何配置或状态；这些职责属于 `startLlmBridge` 与上层编排。

## 架构与边界

```mermaid
flowchart LR
  subgraph Engine["原生 Python 引擎（仓库外子进程）"]
    E1["pydantic-ai / OpenAI SDK"]
    E2["OpenAI-compatible 请求体<br/>stream=true|false"]
  end

  subgraph BridgeServer["服务器层：lib/engine/llm-bridge.js"]
    S1["127.0.0.1 进程内 HTTP 端点"]
    S2["占位 key 准入 / 熔断 / 退避重试 / 超时"]
    S3["llm.stream(GenerateOptions)"]
  end

  subgraph PureLayer["本模块：lib/engine/openai-bridge.js（base）"]
    P1["请求方向<br/>toLlmRequest"]
    P2["响应方向<br/>chunksToCompletion / streamChunkToSse"]
    P3["错误映射<br/>finishFailureToHttp / finishReasonToOpenAI"]
    P4["帧工具<br/>sseFrame"]
  end

  subgraph Host["DSH 宿主"]
    H1["provider 凭证 + llm 服务"]
  end

  E1 --> E2 --> S1
  S1 --> S2
  S2 -->|"body"| P1
  P1 -->|"GenerateOptions 子集<br/>无 apiKey"| S3
  S3 --> H1
  H1 -->|"StreamChunk 流"| S3
  S3 -->|"chunks"| P2
  S3 -->|"finish.reason"| P3
  P2 --> P4
  P2 -->|"chat.completion JSON / SSE 帧"| S2
  P3 -->|"HTTP 错误描述 / finish_reason"| S2
  S2 -->|"HTTP 200 / SSE / 错误响应"| S1 --> E1
```

### 依赖与归属关系

```mermaid
flowchart TD
  UI["Extension_UI,_Command_Controller,_and_Host_Integration.md<br/>index.js::apply / 宿主 llm 注入"]
  NR["engine_3_native_run.md<br/>runNativeJob"]
  LB["engine_2.md<br/>startLlmBridge / setStage"]
  OB["本模块<br/>openai-bridge.js::base"]
  PY["engine_4.md<br/>channel_breaker.py / entry.py"]

  UI -->|"注入宿主 llm 服务（ctx.inject(['llm'])）"| NR
  NR -->|"启动桥：llm/provider/model/effortByStage/emptyStreakLimit"| LB
  NR -->|"onProgress → bridge.setStage(stage)"| LB
  LB -->|"toLlmRequest / finishFailureToHttp /<br/>finishReasonToOpenAI / chunksToCompletion / streamChunkToSse"| OB
  LB -->|"url + placeholderKey 注入引擎 env"| NR
  NR -->|"runEngine 拉起 entry.py"| PY
  PY -->|"empty_response_breaker / HTTP 状态"| LB
```

- **上游调用者**：仅 `lib/engine/llm-bridge.js`（[engine_2](engine-2.md)）直接 `import` 本模块的全部导出函数；`runNativeJob`（[engine_3_native_run](engine-3-native-run.md)）通过 `deps.bridge` 间接依赖。
- **下游依赖**：无外部包依赖，纯 ECMAScript；仅依赖调用方提供的 `body` / `chunks` / `reason` 数据结构。
- **整体流水线位置**：[CodeWiki_Generation_Engine_Pipeline](codewiki-generation-engine-pipeline.md)。

## 安全边界

`PLACEHOLDER_KEY_PATTERN = /^dsh-bridge-[a-z0-9-]+$/`

- 占位 key 由 `startLlmBridge` 在每次启动时通过 `randomBytes(32)` 生成，不复用、不落盘、不进日志；本模块导出正则供服务器层做准入格式校验，服务器层再比对精确值。
- 任何真实凭证都不应出现在引擎侧配置中；错误响应也不回显收到的 key，避免把用户误配的真实 key 写进日志。
- `toLlmRequest` 的返回值是 `GenerateOptions` 的子集，**永远不包含 `apiKey` 字段**；`signal` 与 `sessionId` 由服务器层附加。

## 请求方向：OpenAI 请求体 → DSH GenerateOptions

```mermaid
flowchart TD
  A["toLlmRequest({provider, model, reasoningEffort, body})"]
  A --> B{"provider / model /<br/>body.messages 非空?"}
  B -->|"否"| ERR["throw Error<br/>路由不明或 messages 非法"]
  B -->|"是"| C["遍历 messages → messageToDsh(msg, route)"]
  C --> D["system / developer → systemParts<br/>抽取到 system 槽（one-shot 语义）"]
  C --> E["user → role:user + ContentBlock[]"]
  C --> F["assistant → tool-call 块<br/>arguments 保持 raw JSON 字符串<br/>附 source.kind='model'"]
  C --> G["tool → role:tool<br/>toolCallId / isError / content"]
  C --> H["其它 role → 忽略"]
  D --> I{"除 system 外<br/>有消息?"}
  E --> I
  F --> I
  G --> I
  I -->|"否"| ERR2["throw Error<br/>除 system 外没有任何消息"]
  I -->|"是"| J["toolsToSchemas(body.tools) → tools"]
  J --> K["映射 temperature / max_tokens / stop / reasoningEffort"]
  K --> OUT["GenerateOptions 子集<br/>provider, model, messages, system?,<br/>reasoningEffort?, tools?, temperature?, maxTokens?, stop?"]
```

### 导出函数 `toLlmRequest`

签名：`toLlmRequest({ provider, model, reasoningEffort, body } = {})`

参数校验（失败即抛错，由服务器层转成 HTTP 400 `invalid_request_error`）：

| 条件 | 错误信息 |
| --- | --- |
| `provider` 非字符串或缺失 | `toLlmRequest: 缺 provider（路由不明会让请求落到错误端点）` |
| `model` 非字符串或缺失 | `toLlmRequest: 缺 model` |
| `body.messages` 不是非空数组 | `toLlmRequest: messages 必须是非空数组` |
| 仅含 system/developer 消息 | `toLlmRequest: 除 system 外没有任何消息` |

字段映射：

| OpenAI 侧 | DSH 侧 | 说明 |
| --- | --- | --- |
| `body.messages[].role = system / developer` | `system`（顶层字符串，多条以 `\n` 连接） | DSH 的 one-shot 语义 |
| `body.messages[].role = user` | `{ role: 'user', content: ContentBlock[] }` | content (string 或 parts 数组) 由 `contentToBlocks` 摊平 |
| `body.messages[].assistant.tool_calls[]` | `tool-call` 块 `{ type, id, name, arguments }` | 必须同时有 `id` 与 `fn.name`；`arguments` 保持原始 JSON **字符串**，提前 parse 会破坏增量拼接语义（DSH `ToolCallBlock.arguments` 定义为 raw JSON string） |
| assistant 消息（含 tool_calls） | `source: { kind: 'model', provider, model }` | **必需**：宿主 `LlmRuntime.forAdapter()` 会无条件读 `message.source.replayState`，缺 `source` 会抛 `Cannot read properties of undefined (reading 'replayState')` 导致整轮判 error；桥无 replay 能力，只填 provider/model，不伪造 `replayState` |
| `body.messages[].role = tool` | `{ role: 'tool', toolCallId, isError, content }` | `tool_call_id` 必须对上，否则工具循环断链；`isError = msg.is_error === true` |
| `body.tools[].function` | `ToolSchema[]`：`{ name, description, parameters }` | `toolsToSchemas` 兼容 `t.function ?? t`；`parameters` 缺省为 `{ type: 'object', properties: {} }`；转换结果为空时返回 `undefined`（不写 tools 字段）。缺这一步 agentic 工具循环会退化成空谈 |
| `reasoningEffort` | `reasoningEffort` | 服务器层按 `effortOf(currentStage)` 传入，实现按阶段选档 |
| `body.temperature` (number) | `temperature` | 仅 number 类型透传 |
| `body.max_tokens` (number) | `maxTokens` | 仅 number 类型透传 |
| `body.stop` (array) | `stop: string[]` | 逐项 `String()` |

内部辅助规则：

- `contentToBlocks(content)`：`null/undefined` → `[]`；空字符串 → `[]`；非空字符串 → `[{ type: 'text', text }]`；数组仅保留 `part.type === 'text' && typeof part.text === 'string'`，`image_url` 等非文本部分显式跳过（引擎写作只发文本）。
- `messageToDsh` 返回一条或多条 DSH `RequestMessage`；未知 role、缺 `tool_call_id` 的 tool 消息、缺 `id`/`name` 的 tool_call 会被静默丢弃；assistant 消息即使 `content` 为 `null`，只要带合法 `tool_calls` 就会保留。

## 响应方向：DSH StreamChunk → OpenAI 响应

```mermaid
flowchart TD
  IN["DSH StreamChunk 序列"]
  IN --> FOLD["foldChunks(chunks)<br/>text / finish / usage / calls(Map by index)"]
  FOLD --> T["text-delta → text +="]
  FOLD --> TC["tool-call-delta → 按 index 累加<br/>id / name / argumentsDelta"]
  FOLD --> U["usage → 覆盖 usage"]
  FOLD --> FI["finish → 记录 reason"]
  FOLD --> SKIP["reasoning-delta / block-start / block-end<br/>不进正文"]

  FOLD --> CALL["chunksToCompletion（非流式）"]
  CALL --> FC["仅保留带 name 的调用<br/>按 index 排序<br/>缺 id 补 call_随机串<br/>缺 args 补 '{}'"]
  FC --> COMP["chat.completion JSON<br/>纯工具调用时 content=null<br/>finish_reason=finishReasonToOpenAI(reason)"]
  CALL --> USAGE["usageToOpenAI"]
  USAGE --> DET["prompt_tokens = inputTokens + cacheRead + cacheWrite<br/>prompt_tokens_details.cached_tokens = cacheRead"]

  IN --> SSE["streamChunkToSse（逐帧中转）"]
  SSE --> SF["text-delta / tool-call-delta / usage / finish → sseFrame"]
  SSE --> SFSKIP["其它类型 → 空数组<br/>不补 finish_reason、不补 [DONE]"]
  SF --> USAGE
```

### `foldChunks`（内部）与 `chunksToCompletion`（导出）

`chunksToCompletion({ id, model, chunks } = {})` 处理一整条**已结束**的流，返回 OpenAI `chat.completion` 对象：

- `id` 缺省 `chatcmpl-${Date.now()}`；`object: 'chat.completion'`；`created` 为秒级时间戳；`model` 缺省空串。
- `choices[0].message`：`role: 'assistant'`；`content = text || (hasCalls ? null : '')`——**纯工具调用时 `content` 为 `null` 而非空串**，符合 OpenAI 语义；有调用时附加 `tool_calls`。
- `finish_reason`：`finish ? finishReasonToOpenAI(finish) : (hasCalls ? 'tool_calls' : 'stop')`。
- `usage`：见下文 `usageToOpenAI`。

`foldChunks` 的关键语义：

- `tool-call-delta` 按 `Number(c.index) || 0` 聚合到 `Map`，逐帧拼接 `argumentsDelta`，后到的 `id`/`name` 覆盖旧值；最终按 index 升序输出，**只保留 `name` 非空的调用**（无 name 的调用引擎无法执行，混入会制造莫名其妙的错误）。
- `reasoning-delta`、`block-start`、`block-end` 一律忽略：思考内容不该出现在文章正文里。

### `usageToOpenAI`（内部）

DSH `TokenUsage` 是**互斥**计数，`inputTokens` 不含缓存；OpenAI 的 `prompt_tokens` 含缓存。因此：

```
prompt_tokens = inputTokens + cacheReadTokens + cacheWriteTokens
completion_tokens = outputTokens
total_tokens = prompt_tokens + completion_tokens
prompt_tokens_details.cached_tokens = cacheReadTokens
```

### `finishReasonToOpenAI`（导出）

仅映射 OpenAI 合法终止值（`stop` / `tool_calls` / `length` / `content_filter`）：

| DSH `reason.kind` | OpenAI `finish_reason` |
| --- | --- |
| `tool-calls` | `tool_calls` |
| `max-tokens` | `length` |
| `stop` | `stop` |
| `undefined` / `null` | `stop`（兜底） |
| 其它（如 `error` / `aborted`） | **抛错**：必须先经 `finishFailureToHttp` 转为错误响应，绝不允许把非标准的 `'error'` 发给 OpenAI 客户端（pydantic-ai 校验会失败） |

### `finishFailureToHttp`（导出）

DSH 适配器把上游零正文（`EMPTY_RESPONSE`）、限流（`RATE_LIMIT`）、5xx（`SERVER`）、超时/断流（`TIMEOUT` / `TRANSPORT`）统一以 `finish { reason: { kind: 'error', failure } }` 终止流，而不是抛异常。若桥把它折成 HTTP 200 + 空 content，客户端既不会重试，Python 侧还会把它当成「模型空产出」累计触发整轮熔断。

本函数对 `reason.kind === 'error' | 'aborted'` 返回错误描述对象 `{ status, message, code, retryable, retryAfterMs?, type }`；其它情况返回 `null`。

状态码判定优先级：

1. `failure.status` 若为 400–599 的整数则直接采用；
2. 否则按 `failure.code` 推断：`RATE_LIMIT` / `ACCOUNT_QUOTA` / `QUOTA` → 429；`AUTH` / `INVALID_CREDENTIAL` / `MISSING_CREDENTIAL` / `ACCOUNT_TOKEN_INVALID` → 401；`INVALID_REQUEST` / `UNSUPPORTED_OPTION` / `UNSUPPORTED_REASONING_EFFORT` / `CONTEXT_WINDOW_EXCEEDED` / `INVALID_MODEL_MAX_TOKENS` → 400；`TIMEOUT` → 504；其余 → 502。

`retryable`：`reason.kind !== 'aborted'`（`aborted` 是主动取消信号，不可重试）且满足以下任一：
`code ∈ { EMPTY_RESPONSE, RATE_LIMIT, SERVER, TIMEOUT, TRANSPORT, STREAM_CLOSED, MALFORMED_RESPONSE }` 或 `status ∈ { 408, 409, 429 }` 或 `status >= 500`。这与 OpenAI SDK 只自动重试 408/409/429/≥500 的行为对齐，也供 `llm-bridge.js` 的桥内退避重试使用。

`type`：`status === 429` → `rate_limit_error`；`status < 500` → `invalid_request_error`；否则 `upstream_error`。`retryAfterMs` 仅当 `failure.providerRetryAfterMs` 为正有限数时出现。

### `sseFrame`（导出）与 `streamChunkToSse`（导出）

- `sseFrame(payload)`：把对象 `JSON.stringify` 或字符串包装为 `data: ${body}\n\n`。
- `streamChunkToSse(c, { id, model, created } = {})`：单个 chunk → SSE 帧数组，逐帧中转用。

| `c.type` | SSE 内容 |
| --- | --- |
| `text-delta` | `choices[0].delta = { role: 'assistant', content }`，`finish_reason: null` |
| `tool-call-delta` | `choices[0].delta.tool_calls = [{ index, id?, type: 'function', function: { name?, arguments: argumentsDelta } }]`，`finish_reason: null` |
| `usage` | `choices: []` + `usage: usageToOpenAI(c.usage)` |
| `finish` | `choices[0].delta = {}` + `finish_reason: finishReasonToOpenAI(c.reason)` |
| 其它 | `[]`（不映射任何帧） |

**关键区分**：`streamChunkToSse` 用于**逐帧中转**，绝不补 `finish_reason`，也不补 `[DONE]`；在流尚未结束时替中间分片补结束帧，会让 OpenAI 客户端认为「这一轮到此为止」，工具调用还没发完就被截断。`[DONE]` 由服务器层在整条流正常结束后写入。非流式路径则由 `chunksToCompletion` 对完整流做一次折叠，二者共用 `foldChunks` 与 `usageToOpenAI` 以保证语义同源。

## 与服务器层的协作流程

```mermaid
sequenceDiagram
  participant PY as 原生 Python 引擎
  participant BR as startLlmBridge（llm-bridge.js）
  participant OB as openai-bridge.js::base
  participant HOST as 宿主 llm.stream

  PY->>BR: POST /v1/chat/completions<br/>Authorization: Bearer dsh-bridge-...
  BR->>BR: 占位 key 校验 / 熔断态检查 / JSON 解析
  BR->>OB: toLlmRequest({provider, model,<br/>reasoningEffort: effortOf(currentStage), body})
  OB-->>BR: GenerateOptions 子集（无 apiKey）
  loop 退避重试（attempt ≤ retryBudget）
    BR->>HOST: llm.stream({...options, signal})
    HOST-->>BR: StreamChunk（text-delta / tool-call-delta /<br/>usage / finish / reasoning-delta）
    BR->>OB: finishFailureToHttp(chunk.reason)（当 type=finish）
    alt reason.kind 为 error / aborted
      OB-->>BR: {status, code, retryable, type, retryAfterMs?}
      BR-->>PY: HTTP 错误 或 流内 error 帧
    else 正常产出
      BR->>OB: streamChunkToSse(chunk, {id, model, created})
      OB-->>BR: SSE 帧数组（无 finish_reason 补全）
      BR-->>PY: res.write(frame)（首个产出分片后才发 200 头）
    end
  end
  BR->>OB: chunksToCompletion({id, model, chunks})（非流式）
  OB-->>BR: chat.completion 对象
  BR-->>PY: 200 JSON 或 data: [DONE]
```

### 服务器层如何使用各导出

- `PLACEHOLDER_KEY_PATTERN`：`/v1` 路径的准入闸门（配合随机生成的精确 `placeholderKey`）。
- `toLlmRequest`：请求体解析成功后调用；异常转 400 `invalid_request_error`。
- `finishFailureToHttp`：每个 `finish` chunk 到达时调用以判定是否上游失败；`finish.reason` 中的失败信息也决定 `noteUpstreamFailure` 与桥内重试。
- `finishReasonToOpenAI`：由 `chunksToCompletion` 与 `streamChunkToSse` 内部调用；非法非终止 reason 由 `finishFailureToHttp` 先行拦截。
- `chunksToCompletion`：非流式响应（`body.stream !== true`）在流成功结束后一次性构造。
- `streamChunkToSse` + `sseFrame`：流式响应逐帧转发；首个正文/工具分片前先缓冲 `buffered`，若失败且尚未写 200 头即可直接回 HTTP 状态码让 OpenAI SDK 按状态重试；流已写出正文后再失败则发流内 OpenAI 标准 error 对象（code 用十进制状态码，便于 pydantic-ai 还原状态），且不重试以避免正文重复。

### 阶段档位与熔断协同

- `runNativeJob`（[engine_3_native_run](engine-3-native-run.md)）在 `onProgress` 中同步调用 `bridge.setStage(p.stage)`；服务器层 `effortOf(currentStage)` 优先取 `effortByStage[stage]`，缺省回落到 `reasoningEffort`，再交给 `toLlmRequest`。
- `emptyStreakLimit` 由上层同时下发给桥与引擎侧的 `ChannelBreaker`（见 [engine_4](engine-4.md) 中的 `ChannelBreaker`）：桥在连续空产出达阈值后返回 400 + `error.code='empty_response_breaker'`。400 是 OpenAI SDK 既不自动重试、也不被 pydantic-ai 归入 `ModelUnavailableError` 触发 fallback 的拒绝码；引擎读到该 code 后即把整轮判停。若两侧阈值不一致，会出现「引擎认为通道健康、桥已全部拒绝」的窗口，那段请求会被记成 APIError 而非熔断。

## 关键不变式速查

| 不变式 | 保障位置 |
| --- | --- |
| 返回值永不携带 `apiKey`、不碰宿主凭证 | `toLlmRequest` |
| `assistant` 历史消息必须有 `source.kind='model'`，但不伪造 `replayState` | `messageToDsh` |
| `tool-call` 的 `arguments` 保持 raw JSON 字符串 | `messageToDsh`、`foldChunks`、`streamChunkToSse` |
| `tool` 消息的 `tool_call_id` 与调用链一致 | `messageToDsh` |
| 只产出带 `name` 的工具调用，按 `index` 拼接 | `foldChunks` |
| `reasoning-delta` 不进正文、不生成 SSE 帧 | `foldChunks`、`streamChunkToSse` |
| `prompt_tokens` 含缓存、`cached_tokens` 单列 | `usageToOpenAI` |
| 非终止型 `finish.reason` 不得折成正常结束 | `finishReasonToOpenAI`、`finishFailureToHttp` |
| 逐帧 SSE 绝不补 `finish_reason` 与 `[DONE]` | `streamChunkToSse` |
| 纯工具调用时 `content` 为 `null` | `chunksToCompletion` |

## 配置与运行环境

本模块自身无配置项；相关设置由宿主插件配置提供，见 [cordis.patch.yml](cordis-patch-yml.md) 与 `index.js` 的 `Config`：`batchProvider`、`batchModel`、`batchReasoningEffort`、`effortByStage`、`emptyStreakLimit`、`nativeEngine`、`nativeEnginePython`、`nativeEngineEntry`。`index.js::apply` 在启动/重载时调用 `warnRetiredConfigKeys` 对 schema 外的废弃键告警，并通过 `ctx.inject(['llm'])` 注入宿主 `llm` 服务（供 `runNativeJob` 启动桥）。运行包与依赖声明见 [package.json](fsoft-engine.md)（Node ≥ 24.9.0，DSH ≥ 0.2.0-rc.0 < 0.5.0-0），Python 环境安装脚本见 [setup-env.sh](fsoft-engine.md)。

## 关联文档

- [CodeWiki_Generation_Engine_Pipeline](codewiki-generation-engine-pipeline.md)：整条引擎流水线的总览。
- [engine_2](engine-2.md)：`lib/engine/llm-bridge.js::startLlmBridge`、`setStage`、`onClientGone`、`onReqAbort` 与契约校验。
- [engine_3](engine-3.md)：阶段 3 分组概览。
- [engine_3_native_run](engine-3-native-run.md)：`runNativeJob` 如何启动桥、注入占位 key、同步阶段并读取桥统计。
- [engine_3_native_state](engine-3-native-state.md)：跨轮受管状态。
- [engine_4](engine-4.md)：`ChannelBreaker`、Python 入口与进程树处理。
- [Extension_UI,_Command_Controller,_and_Host_Integration](extension-ui-command-controller-and-host-integration.md)：宿主 `llm` 注入与命令/面板集成。
