# 引擎 LLM 桥接层（engine_llm_bridges）

`engine_llm_bridges` 是 dsh-codewiki 的**宿主模型回环桥**。它只做一件事：把上游 FSoft 引擎发来的 OpenAI-compatible 请求翻译成宿主的 `llm.stream(GenerateOptions)`，再把宿主返回的 `StreamChunk` 流翻译回 OpenAI-compatible 的 JSON 响应或 SSE 流。

这个模块由两个文件组成：

| 文件 | 角色 | 核心职责 |
| --- | --- | --- |
| `lib\engine\llm-bridge.js` | HTTP 与生命周期层 | 在 `127.0.0.1` 上监听随机端口、校验占位 key、路由三种协议端点、调用宿主 `llm.stream`、记录统计与日志、执行空产出熔断、处理断连与超时 |
| `lib\engine\openai-bridge.js` | 纯转换基底层 | 在 OpenAI-compatible 与 DSH LLM 类型之间做无 I/O、无网络、无密钥的请求/响应转换 |

最重要的一条边界是：**桥不读凭证文件、不接收真实 `api_key`、不转发 `Authorization` 头、不把真实凭证写入任何日志或请求对象**。真实凭证只存在于宿主 provider 内部；引擎只拿到一个本地回环地址和每次启动随机生成的占位 key。

本页关注模型桥本身。配置来源见 [build_and_config](build_and_config.md)，运行时把桥接入编译链路的位置见 [engine_runtime](engine_runtime.md)，Python 侧熔断消费端见 [engine_python_runtime_model_guard](engine_python_runtime/engine_python_runtime_model_guard.md)。

---

## 1. 模块定位

### 1.1 它解决的问题

FSoft 原生引擎只认识 OpenAI-compatible 的 `base_url` + `api_key`；而 dsh-codewiki 的凭证位于宿主 provider 配置中，插件既不保存也不传递密钥。因此桥被设计成一个**进程内 HTTP 端点**：

- 引擎侧配置 `CODEWIKI_BASE_URL=http://127.0.0.1:<随机端口>/v1`
- 引擎侧配置 `CODEWIKI_API_KEY=dsh-bridge-<64 hex>`
- 桥接到请求后，只把占位 key 当作准入令牌校验
- 真正调用模型时，由宿主注入的 `llm.stream(...)` 使用宿主自己的凭证完成

这也解释了为什么它必须同时具备三道本地防护：

1. **绑定 `127.0.0.1`**：阻断外网访问。
2. **随机端口**：避免同机其它进程猜到端口。
3. **占位 key 精确校验**：挡住误连和端口扫描。

三者缺一，等同于把宿主凭证能力开放给本机任意进程。

### 1.2 它不负责什么

| 不负责的事项 | 归属 |
| --- | --- |
| 选择 provider/model、解析 `batchReasoningEffort` / `effortByStage` / `emptyStreakLimit` | [build_and_config](build_and_config.md) 的 `Config` 与 `liveConfig()` |
| 决定何时启动桥、何时关闭桥、把 `setStage` 接到进度帧 | [engine_runtime](engine_runtime.md) 的原生执行链 |
| 运行 Python 引擎、解析 JSON-lines 协议、进程树终止 | [engine_runtime](engine_runtime.md) 与 `engine_python_runtime` |
| 读取引擎输出、质量门、落盘与基线推进 | [engine_planning](../documentation_analysis_and_planning/engine_planning.md) |
| 面板日志持久化 | [job_management](../user_interface_and_job_orchestration/job_management.md) |

---

## 2. 架构总览

```mermaid
flowchart TB
    subgraph CFG["配置与运行时"]
        BC["build_and_config<br/>Config 与 liveConfig"]
        NR["native-run.js<br/>启动桥并接阶段"]
        CL["client.js<br/>启动引擎子进程"]
    end

    subgraph BRIDGE["engine_llm_bridges"]
        LB["llm-bridge.js<br/>HTTP 端点 鉴权 熔断 生命周期"]
        OB["openai-bridge.js<br/>纯转换基底层"]
    end

    subgraph HOST["宿主侧"]
        LLM["llm 服务<br/>仅暴露 stream"]
        PROV["provider 内部真实凭证<br/>桥不可见"]
    end

    subgraph ENG["引擎侧"]
        PY["Python 引擎<br/>OpenAI-compatible 客户端"]
        CB["channel_breaker.py<br/>读取熔断错误码"]
    end

    OBS["job_management<br/>结构化日志与状态展示"]

    BC --> NR
    NR --> LB
    NR --> CL
    LB --> OB
    OB --> LLM
    PROV --> LLM
    CL --> PY
    LB -->|"HTTP 127.0.0.1"| PY
    PY -->|"empty_response_breaker"| CB
    LB --> OBS
```

桥位于宿主 `llm` 服务与 Python 引擎之间。它不持有凭证，也不做业务判断；所有模型调用都通过宿主注入的 `llm` 对象完成。`openai-bridge.js` 是纯函数层，因此请求与响应转换可以脱离 HTTP 与模型服务单独验证。

---

## 3. 核心组件

### 3.1 `startLlmBridge`

`startLlmBridge` 是 `lib\engine\llm-bridge.js` 的唯一公开启动入口。

```javascript
startLlmBridge({
  llm,
  provider,
  model,
  reasoningEffort,
  effortByStage = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
  emptyStreakLimit = DEFAULT_EMPTY_STREAK_LIMIT,
  onLog,
} = {})
```

启动参数：

| 参数 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- |
| `llm` | 是 | — | 宿主注入的 LLM 服务，必须提供 `stream` 函数；桥只使用 `llm.stream`，不接触凭证 |
| `provider` | 是 | — | 宿主 provider id，例如 `volces-ark` |
| `model` | 是 | — | 模型 id，例如 `glm-5.3-flash` |
| `reasoningEffort` | 否 | — | 兜底思考档位；未配置按阶段档位时使用 |
| `effortByStage` | 否 | `{}` | 阶段到思考档位的映射，例如 `graph` / `articles` / `proofread` |
| `timeoutMs` | 否 | `10 * 60 * 1000` | 单次模型调用超时，到点后 `AbortController.abort()` |
| `emptyStreakLimit` | 否 | `3` | 连续空产出熔断阈值；`0` 表示关闭熔断 |
| `onLog` | 否 | — | 结构化日志回调；桥保证日志中不含 `Authorization` |

启动校验非常保守：缺少 `llm.stream`、`provider` 或 `model` 会直接抛错，避免请求落到错误路由。

返回值是一个 Promise，监听成功后 resolve：

| 字段 | 说明 |
| --- | --- |
| `url` | `http://127.0.0.1:<随机端口>/v1` |
| `placeholderKey` | 本次启动随机生成的 `dsh-bridge-<64 hex>`，不复用、不落盘、不进日志 |
| `port` | 实际监听端口，由 `server.listen(0, '127.0.0.1')` 分配 |
| `stats()` | 返回统计快照 |
| `setStage(stage)` | 设置当前引擎阶段，用于按阶段选择 `reasoningEffort` |
| `close()` | 关闭 HTTP server |

### 3.2 `setStage`

`setStage` 由 `startLlmBridge` 闭包返回。桥内部维护 `currentStage`，实际转换请求时调用：

```javascript
effortOf(stage)
```

规则是：

1. 若 `effortByStage[stage]` 存在且非空，使用该阶段档位。
2. 否则回落到 `reasoningEffort`。
3. 若两者都为空，则不设置 `reasoningEffort`。

这让原生执行链可以在 `onProgress` 中同步阶段，例如 `graph`、`articles`、`proofread`，而无需重启桥或重建 HTTP server。阶段配置本身来自 [build_and_config](build_and_config.md)，桥只负责消费。

### 3.3 `onClose`

模块树中的 `onClose` 是 `startLlmBridge` 内部的响应关闭回调，不是公开导出函数：

```javascript
const ac = new AbortController()
const onClose = () => ac.abort()
res.on('close', onClose)
```

它承载取消语义：当客户端连接关闭时，桥立即中止上游 `llm.stream`，避免继续生成已经无人消费的 token。调用结束后 `cleanup()` 会清除超时定时器并移除 `close` 监听。

### 3.4 `openai-bridge.js` 的纯转换基底层

`lib\engine\openai-bridge.js` 没有导出名为 `base` 的对象；这里的“base”指整个纯转换基底层。它导出以下公开能力：

| 导出 | 方向 | 作用 |
| --- | --- | --- |
| `PLACEHOLDER_KEY_PATTERN` | 安全 | 占位 key 格式 `/^dsh-bridge-[a-z0-9-]+$/`，只做格式判断；精确匹配仍由桥完成 |
| `toLlmRequest` | 请求 | OpenAI chat completion 请求体 → DSH `GenerateOptions` |
| `chunksToCompletion` | 响应 | DSH chunk 流 → OpenAI 非流式 `chat.completion` |
| `streamChunkToSse` | 响应 | 单个 DSH chunk → OpenAI SSE 帧数组，逐帧转发时不补结束帧 |
| `sseFrame` | 响应 | 生成 `data: ...\n\n` 帧 |
| `finishReasonToOpenAI` | 响应 | DSH `FinishReason` → OpenAI `finish_reason` |

该文件的设计约束是：**无 I/O、无网络、无密钥**。所有字段映射、工具调用拼接、usage 换算和 finish reason 转换都留在这里，便于用单元测试钉死。

---

## 4. 协议面

桥只实现引擎真正用到的协议，不假装是完整的 OpenAI 服务。

| 方法 | 路径 | 是否需要占位 key | 响应 |
| --- | --- | --- | --- |
| `GET` | `/healthz` | 否 | `{ ok: true, provider, model }`，用于桥自身存活检查 |
| `GET` | `/v1/models` | 是 | OpenAI 风格模型列表，包含当前 `model` 与 `owned_by: provider` |
| `POST` | `/v1/chat/completions` | 是 | 非流式 JSON 或流式 SSE |
| 任意 | 其它路径 | `/v1` 路径先校验 key | `404 unsupported route` |

所有 `/v1` 请求都必须带 Bearer token。校验包含两步：

1. `PLACEHOLDER_KEY_PATTERN.test(token)` 通过。
2. `token === placeholderKey` 精确相等。

失败时返回 `401`，`error.code='invalid_api_key'`。错误体不会回显收到的 key，避免把用户误配的真实 key 写进日志或响应。

```mermaid
flowchart TD
    A["收到 HTTP 请求"] --> B{"路径是 /healthz"}
    B -->|"是"| C["返回 200 ok"]
    B -->|"否"| D{"路径以 /v1 开头"}
    D -->|"是"| E{"Bearer 占位 key 精确匹配"}
    E -->|"否"| F["401 invalid_api_key"]
    E -->|"是"| G{"路径与方法"}
    D -->|"否"| H["404 unsupported route"]
    G -->|"GET /v1/models"| I["返回模型列表"]
    G -->|"POST /v1/chat/completions"| J{"桥已熔断"}
    G -->|"其它"| H
    J -->|"是"| K["400 empty_response_breaker"]
    J -->|"否"| L["读取 JSON 请求体并转换"]
```

请求体上限为 `MAX_BODY_BYTES = 32 * 1024 * 1024`。`readBody` 在超限时拒绝并销毁请求；外层统一记为 `failures` 与 `lastError`。请求体不是合法 JSON 时返回 `400 invalid_request_error`。

---

## 5. 请求方向：OpenAI 请求体到 `GenerateOptions`

`toLlmRequest` 是请求转换的核心。它接收 `{ provider, model, reasoningEffort, body }`，返回 DSH `GenerateOptions` 的一个子集。

```mermaid
flowchart LR
    A["OpenAI chat.completion body"] --> B["toLlmRequest"]
    B --> C["system 与 developer 消息"]
    B --> D["user 消息"]
    B --> E["assistant 消息与 tool_calls"]
    B --> F["tool 消息"]
    B --> G["tools 函数定义"]
    B --> H["temperature max_tokens stop"]
    C --> I["GenerateOptions.system"]
    D --> J["RequestMessage role=user"]
    E --> K["tool-call 块与 source.kind=model"]
    F --> L["ToolResultMessage"]
    G --> M["ToolSchema"]
    H --> N["GenerateOptions 参数"]
    I --> O["llm.stream GenerateOptions"]
    J --> O
    K --> O
    L --> O
    M --> O
    N --> O
```

映射规则如下：

| OpenAI 输入 | DSH 输出 | 关键约束 |
| --- | --- | --- |
| `system` / `developer` | `system` 字符串槽 | 多条消息拼接为 `\n`；`toLlmRequest` 要求除 system 外至少还有一条消息 |
| `user.content` | `RequestMessage.role='user'` | `string` 或文本 parts 数组统一摊平成 `ContentBlock[]`；`image_url` 等非文本部分跳过 |
| `assistant.content` | `RequestMessage.role='assistant'` | 文本块保留 |
| `assistant.tool_calls[]` | `tool-call` 块 | `arguments` 保持原始 JSON 字符串，不提前 `JSON.parse`，否则会破坏增量拼接语义 |
| `assistant.source` | `{ kind: 'model', provider, model }` | 宿主 `LlmRuntime.forAdapter()` 会读取 `source.replayState`；桥没有 replay 能力，因此只填 provider/model，不伪造 replayState |
| `tool` | `ToolResultMessage` | `tool_call_id` → `toolCallId`；`is_error` → `isError` |
| `tools[].function` | `ToolSchema` | 缺少这一步会让 agentic 工具循环退化成空谈 |
| `temperature` | `temperature` | 仅 number 类型映射 |
| `max_tokens` | `maxTokens` | 仅 number 类型映射 |
| `stop` | `stop` | 数组元素按字符串映射 |
| `reasoningEffort` | `reasoningEffort` | 由桥根据 `effortOf(currentStage)` 注入，不来自请求体 |

返回值中永远没有 `apiKey` 字段。这正是“插件既不保存也不传递密钥”的实现落点。

---

## 6. 响应方向：`StreamChunk` 到 OpenAI 响应

宿主 `llm.stream(...)` 返回的是 DSH chunk 流。桥在消费时做三件事：

1. 记录 chunk 类型与条数，用于判断“模型真的返回空”还是“桥丢包”。
2. 判断本次调用是否产生过正文或工具调用。
3. 根据请求是否 `stream: true` 选择非流式折叠或逐帧 SSE 转发。

### 6.1 chunk 类型映射

| DSH chunk 类型 | 非流式 `chunksToCompletion` | 流式 `streamChunkToSse` | 是否算产出 |
| --- | --- | --- | --- |
| `text-delta` | 累积到文本 | `delta.content` | 是 |
| `tool-call-delta` | 按 `index` 拼接完整工具调用 | `delta.tool_calls` 增量帧 | 是 |
| `usage` | 记录 usage | `choices: []` 的 usage 帧 | 否 |
| `finish` | 记录 finish reason | `finish_reason` 帧 | 否 |
| `reasoning-delta` | 忽略 | 不生成帧 | 否 |
| `block-start` / `block-end` | 忽略 | 不生成帧 | 否 |

“产出型 chunk”只有 `text-delta` 与 `tool-call-delta`。只有 reasoning、usage、finish 的调用被视为空产出：它既不能让引擎写文章，也已经在计费。

### 6.2 非流式响应

`chunksToCompletion` 内部通过 `foldChunks` 折叠整条流：

- 文本与工具调用分开累积。
- 工具调用按 `index` 拼接 `argumentsDelta`。
- 只保留带 `name` 的调用；无 name 的调用引擎无法执行，混进去只会制造噪音。
- 纯工具调用时 `message.content` 为 `null`，不是空字符串。
- `finish_reason` 优先使用 DSH finish reason，否则根据是否有工具调用回落为 `tool_calls` 或 `stop`。

`finishReasonToOpenAI` 映射：

| DSH finish reason | OpenAI `finish_reason` |
| --- | --- |
| `tool-calls` | `tool_calls` |
| `max-tokens` | `length` |
| `error` / `aborted` | `error` |
| `stop` | `stop` |
| 其它 | `stop` |

### 6.3 流式响应

流式路径使用 `streamChunkToSse` 逐帧转换。它与 `chunksToSse` 那种“折叠整条已结束流”的思路不同：**逐帧转发绝不补 `finish_reason`，也不补 `[DONE]`**。

如果每个中间分片都补一个结束帧，OpenAI 客户端会以为这一轮已经结束，既不执行工具，也拿不到正文，最终报 `Please return text or call a tool` 并重试到上限。

桥只在流正常结束后写入一次：

```text
data: [DONE]\n\n
```

若上游在流已经开始后失败，桥写入 OpenAI 风格的 error 事件和 `[DONE]`，然后结束响应；若流尚未开始，则返回 `502 upstream_error`。

### 6.4 usage 换算

DSH `TokenUsage` 的 `inputTokens` 是**不含缓存**的净输入，而 OpenAI 的 `prompt_tokens` 含缓存。因此：

```text
prompt_tokens = inputTokens + cacheReadTokens + cacheWriteTokens
completion_tokens = outputTokens
prompt_tokens_details.cached_tokens = cacheReadTokens
```

桥的结构化日志也保留 `input`、`output`、`cacheRead`、`cacheWrite` 四个字段，面板显示的是上游实际记账口径。

---

## 7. 完整调用时序

```mermaid
sequenceDiagram
    participant NR as native-run.js
    participant B as llm-bridge.js
    participant O as openai-bridge.js
    participant E as FSoft 引擎
    participant L as llm.stream
    participant LOG as onLog

    NR->>B: startLlmBridge llm provider model effortByStage
    B-->>NR: url placeholderKey port setStage close stats
    NR->>B: setStage 当前阶段
    E->>B: POST /v1/chat/completions Bearer 占位 key
    B->>B: 校验 token 与熔断状态
    B->>O: toLlmRequest body reasoningEffort
    O-->>B: GenerateOptions
    B->>L: llm.stream options signal
    loop 每个 StreamChunk
        L-->>B: chunk
        B->>B: 统计 chunkKinds 与 produced
        B->>O: streamChunkToSse chunk
        O-->>B: SSE 帧数组
        B-->>E: data frame
    end
    B-->>E: data DONE
    B->>O: chunksToCompletion chunks
    O-->>B: OpenAI completion
    B->>B: noteOutcome produced
    B->>LOG: finish status ms chunks usage
```

非流式路径与上图基本相同，只是不逐帧输出 SSE，而是在 `llm.stream` 结束后通过 `chunksToCompletion` 返回一次 JSON。

---

## 8. 空产出熔断

空产出熔断是 `engine_llm_bridges` 与 `engine_python_runtime` 共同实现的一条保护链。桥侧在 HTTP 层先计数和熔断，Python 侧 `ChannelBreaker` 读取错误码并终止整轮。

### 8.1 计数语义

桥维护以下状态：

| 字段 | 含义 |
| --- | --- |
| `requests` | 通过准入与熔断检查后读取的请求数 |
| `streamRequests` | `stream: true` 的请求数 |
| `authRejected` | 占位 key 校验失败数 |
| `failures` | 请求处理失败数 |
| `emptyResponses` | 上游正常结束但无正文、无工具调用的次数 |
| `emptyStreak` | 当前连续空产出压力值 |
| `emptyStreakMax` | 历史最大空产出压力值 |
| `rejectedAfterBreak` | 熔断后被挡下的请求数，不计入上游调用 |
| `tripped` | 是否已熔断 |
| `lastError` | 最近一次错误文本 |

计数采用**衰减**而不是“有产出即清零”：

- 空产出：`emptyStreak += 1`
- 有产出：`emptyStreak = max(0, emptyStreak - 1)`

这与 Python 侧 `ChannelBreaker` 的语义一致。并行写作时，一个叶子坏掉、其它叶子仍正常写，清零语义会让健康流量不断把故障计数冲回 0；衰减语义下，空产出与正常产出 1:1 交替时计数持平，故障占比过半才持续上涨。

### 8.2 熔断触发

```mermaid
flowchart TD
    A["上游正常结束"] --> B{"有 text-delta 或 tool-call-delta"}
    B -->|"有"| C["emptyStreak 减一"]
    B -->|"无"| D["emptyResponses 加一<br/>emptyStreak 加一"]
    D --> E{"emptyStreak 达到阈值且未熔断"}
    E -->|"否"| F["继续服务"]
    E -->|"是"| G["tripped=true 并写 empty-breaker 日志"]
    G --> H["后续 /v1/chat/completions 直接 400"]
    I["上游调用异常或客户端断连"] --> J["记 failures<br/>不清空 emptyStreak"]
```

默认阈值 `DEFAULT_EMPTY_STREAK_LIMIT = 3`。源码注释记录了真机依据：正常任务最大游程为 1，故障任务出现 27 次连续空返回，中间没有过渡带。阈值为 3 时，故障第 4 次请求会被挡下。

熔断后的响应为：

- 状态码：`400`
- `error.type`：`bridge_error`
- `error.code`：`empty_response_breaker`

选择 `400` 而非 `502` / `503` 是刻意设计：引擎侧 OpenAI SDK 只对 `408` / `409` / `429` / `>=500` 自动重试，`>=500` 还会被 pydantic-ai 归成 `ModelUnavailableError` 命中 fallback。使用 `400` 可以避免重试和 fallback 把同一条坏上游再烧一遍；引擎侧读取 `error.code` 后在 [engine_python_runtime_model_guard](engine_python_runtime/engine_python_runtime_model_guard.md) 中把整轮判停。

熔断检查发生在读取 body 与建立会话记录之前，因此被挡下的请求：

- 不转发上游，不产生计费。
- 不进入 `emptyResponses`。
- 只在 `rejectedAfterBreak` 中计数。

### 8.3 日志与统计

熔断触发时桥会写入一条结构化日志：

```javascript
{
  kind: 'empty-breaker',
  detail: '模型通道空产出压力达 N（上游 200 却无正文、无工具调用），已熔断：后续请求不再转发上游'
}
```

调用方可以用 `stats()` 获取当前快照，用于面板或诊断。日志回调失败会被吞掉，不影响请求处理。

---

## 9. 安全边界

### 9.1 凭证不进入桥

```mermaid
flowchart LR
    subgraph ENGINE["引擎侧"]
        E1["CODEWIKI_BASE_URL"]
        E2["CODEWIKI_API_KEY 占位 key"]
        E3["OpenAI-compatible 客户端"]
    end

    subgraph BRIDGE["桥"]
        B1["只校验占位 key"]
        B2["不读凭证文件"]
        B3["不转发 Authorization"]
        B4["日志不含 Authorization"]
    end

    subgraph HOST["宿主"]
        L["llm.stream"]
        P["provider 内部真实凭证"]
    end

    E1 --> E3
    E2 --> E3
    E3 --> B1
    B1 --> B2
    B2 --> B3
    B3 --> B4
    B1 --> L
    P --> L
```

桥从请求中取出的 `Authorization` 只用于校验占位 key，取完即弃：

- 不写入日志。
- 不放入请求对象。
- 不传给 `llm`。
- 错误响应不回显收到的 key。

相关环境变量由 [build_and_config](build_and_config.md) 组装，例如 `CODEWIKI_NO_KEYRING=1`、`CODEWIKI_BASE_URL`、`CODEWIKI_API_KEY`、`CODEWIKI_MAIN_MODEL` 与 `CODEWIKI_CLUSTER_MODEL`。桥本身不读取这些环境变量。

`package.json` 只声明 `@deepseek-ai/schemastery` 作为运行时依赖，`llm` 是宿主通过 cordis 注入的服务；`cordis.patch.yml` 负责装载与配置键文档。Python 侧 `openai` 依赖由 `tools/fsoft-engine/setup-env.sh` 在独立 venv 中闭合安装，这保证引擎客户端可运行，但不是桥的凭证来源。

### 9.2 本地回环三件套

| 防护 | 实现 | 作用 |
| --- | --- | --- |
| 本地绑定 | `server.listen(0, '127.0.0.1')` | 阻断外网访问 |
| 随机端口 | 端口 `0` 由系统分配 | 同机其它进程无法预知端口 |
| 占位 key | `dsh-bridge-${randomBytes(32).toString('hex')}` | 挡住误连与端口扫描 |

启动返回对象中的 `placeholderKey` 是唯一合法 token。即使某个 token 符合 `PLACEHOLDER_KEY_PATTERN`，只要不等于本次启动生成的 key，也会被拒绝。

---

## 10. 可观测性

### 10.1 结构化日志

`onLog` 收到的日志包含两类主要事件。

请求完成日志：

| 字段 | 说明 |
| --- | --- |
| `at` | ISO 时间 |
| `method` | HTTP 方法 |
| `path` | 去掉 query 的路径 |
| `status` | 响应状态码 |
| `ms` | 请求耗时 |
| `chunks` | chunk 类型计数，仅在有 chunk 时出现 |
| `chunkTotal` | chunk 总数 |
| `usage` | `input` / `output` / `cacheRead` / `cacheWrite` |

熔断日志：

| 字段 | 说明 |
| --- | --- |
| `kind` | `empty-breaker` |
| `detail` | 触发时的压力值与说明 |

日志**不记录**正文、工具调用参数、`Authorization`。正文可能包含源码与文章内容，落入日志既浪费又敏感。

日志的持久化与面板展示由 [job_management](../user_interface_and_job_orchestration/job_management.md) 负责；本模块只负责产生结构化事件。

### 10.2 `stats()` 快照

`stats()` 返回的是浅拷贝，适合诊断：

```javascript
{
  requests,
  streamRequests,
  authRejected,
  failures,
  emptyResponses,
  emptyStreak,
  emptyStreakMax,
  rejectedAfterBreak,
  tripped,
  lastError,
}
```

---

## 11. 失败模式速查

| 现象 | 位置 | 响应或行为 | 排障方向 |
| --- | --- | --- | --- |
| 缺少 `llm.stream` | `startLlmBridge` 启动校验 | 抛错 | 检查宿主是否注入 `llm` 服务 |
| 缺少 `provider` / `model` | `startLlmBridge` 启动校验 | 抛错 | 检查配置是否选定编译模型 |
| 占位 key 错误 | `/v1` 准入校验 | `401 invalid_api_key` | 检查 `CODEWIKI_API_KEY` 是否来自本次 `placeholderKey` |
| 未知路径 | 路由检查 | `404 unsupported route` | 检查引擎 `base_url` 是否指向 `/v1` |
| 请求体不是 JSON | `JSON.parse` | `400 invalid_request_error` | 检查引擎客户端构造的请求体 |
| 请求体超限 | `readBody` | 记录失败并由外层按桥错误收尾 | 检查是否发送了过大的上下文或文件内容 |
| 上游异常 | `llm.stream` catch | 流未开始时 `502 upstream_error`；流已开始时写 error 事件与 `[DONE]` | 检查 provider 可用性、模型名、超时设置 |
| 桥内部异常 | 外层 catch | `500 bridge_error` | 结合 `lastError` 与日志定位 |
| 连续空产出 | `noteOutcome` | `400 empty_response_breaker` | 检查模型是否只返回 reasoning、工具定义是否丢失、提示词是否导致空回答 |
| 客户端断连 | `onClose` | `AbortController.abort()` | 通常由取消任务或引擎退出触发，属预期行为 |
| 超时 | `setTimeout` | `AbortController.abort()` | 检查 `timeoutMs` 与 provider 延迟 |

---

## 12. 关键不变量

维护本模块时必须保持以下约束：

1. **桥永远不接触真实凭证**：不读文件、不接收真实 key、不写日志、不放入 `GenerateOptions`。
2. **占位 key 必须每次随机生成，并且精确匹配**：仅格式匹配不够。
3. **`Authorization` 只用于校验，取完即弃**。
4. **请求转换不生成 `apiKey` 字段**。
5. **`assistant.tool_calls[].function.arguments` 保持原始 JSON 字符串**。
6. **历史 assistant 消息必须有 `source.kind='model'`**，但不伪造 `replayState`。
7. **tool-call 必须带 name 才能返回给引擎**。
8. **reasoning 内容不得进入正文**。
9. **逐帧 SSE 不得补 `finish_reason` 或 `[DONE]`**。
10. **usage 换算必须包含缓存读写**，否则账单口径与面板不一致。
11. **空产出计数采用衰减语义**，与 Python 侧 `ChannelBreaker` 保持一致。
12. **熔断必须发生在读 body 与转发上游之前**。
13. **熔断响应必须使用 `400` 与 `empty_response_breaker`**，避免 SDK 重试和 fallback。
14. **网络失败不得清空空产出游程**。
15. **日志只记方法、路径、状态、耗时、chunk 类型与 usage**，不记正文和凭证。

---

## 13. 相关模块

- [build_and_config](build_and_config.md) —— provider/model、按阶段思考档位、熔断阈值、子进程环境变量与依赖环境来源。
- [engine_runtime](engine_runtime.md) —— 原生执行链如何启动桥、同步阶段、关闭桥并把模型通道结果纳入终态裁决。
- [engine_python_runtime](engine_python_runtime.md) —— Python 侧入口协议与运行时能力。
- [engine_python_runtime_model_guard](engine_python_runtime/engine_python_runtime_model_guard.md) —— `ChannelBreaker` 如何消费 `empty_response_breaker`。
- [job_management](../user_interface_and_job_orchestration/job_management.md) —— 引擎事件日志的持久化、查询与面板消费。
- [engine_planning](../documentation_analysis_and_planning/engine_planning.md) —— 质量门与落地器，位于模型调用之后的产品化链路。
