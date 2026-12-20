---
title: OpenAI 桥接转换层（root_3_openai_bridge）
type: module
source_files:
  - lib/engine/openai-bridge.js
tags: []
generated_by: fsoft-native
fsoft_page: root_3/root_3_openai_bridge.md
---
# OpenAI 桥接转换层（root_3_openai_bridge）

## 简介

`lib/engine/openai-bridge.js` 是 **OpenAI-compatible ↔ DSH LLM 的纯转换层**（阶段 1B）。它处在「FSoft 原生引擎」与「DSH 宿主 LLM 服务」之间，承担双向协议翻译的**唯一职责**，并且刻意不包含任何 I/O、网络与密钥操作。

之所以需要这一层，源于两侧的结构性错配：

- FSoft 原生引擎只认识 OpenAI-compatible 的 `base_url` + `api_key`，它把请求打给一个本地端点；
- DSH 的真实凭证保存在宿主 provider 配置中，插件**既不保存也不传递密钥**（自 0.10.1 起的硬约束）。

因此桥的实际形态是：一个运行在 `127.0.0.1` 上的进程内 HTTP 端点（由 [`startLlmBridge`](root-2-llm-bridge.md) 提供），引擎携带占位 key 访问它，桥把请求转成 `llm.stream(GenerateOptions)`，再用宿主自己的凭证去调用真实 provider。`openai-bridge.js` 只负责其中最易出错的**纯函数转换部分**，从而可以被 TDD 钉死。

> 本模块的调用方/服务端封装见 [LLM 桥接服务（root_2_llm_bridge）](root-2-llm-bridge.md)；引擎进程与协议见 [引擎客户端（index.js）](index-js.md) 与 [原生引擎（root）](root.md)。桥的运行环境依赖 [原生引擎通道配置](cordis-patch-yml.md) 中 `batchProvider` / `batchModel` 等设置。

---

## 核心职责与设计约束

| 约束 | 说明 |
| --- | --- |
| 纯转换 | 无 I/O、无网络、无密钥。所有副作用（HTTP、鉴权、熔断、超时、统计）都在 `llm-bridge.js` 的服务层完成。 |
| 不携带密钥 | `toLlmRequest` 的返回值里永远没有 `apiKey` 字段；`signal` / `sessionId` 由服务器层追加。 |
| 工具调用链完整 | tool-call 的 `arguments` 保持为**原始 JSON 字符串**，提前 `parse` 会破坏增量拼接；`tool_call_id` 必须对齐。 |
| 正文纯净 | `reasoning-delta` 等思考块不进入正文，也不伪造结束帧。 |
| 流式/非流式同源 | 两者共用同一套 chunk 折叠语义，区别只在「流是否已经结束」。 |
| 可测试性 | 转换逻辑全部为导出的纯函数或纯内部函数，便于单元测试覆盖请求方向、响应方向、usage 映射、finish 映射。 |

---

## 架构与系统位置

```mermaid
flowchart TB
    subgraph ENGINE["FSoft 原生引擎（独立 Python 进程）"]
        SDK["引擎侧 openai SDK<br/>base_url 指向 127.0.0.1/v1<br/>api_key 为占位 key"]
    end

    subgraph PLUGIN["dsh-codewiki 插件进程"]
        SVC["llm-bridge.js :: startLlmBridge<br/>HTTP 服务 / 占位鉴权 / 空产出熔断 / 统计 / 取消"]
        CONV["openai-bridge.js（本模块）<br/>纯转换层"]
        SVC <-->|"toLlmRequest / chunksToCompletion / streamChunkToSse"| CONV
    end

    subgraph HOST["DSH 宿主"]
        LLM["llm.stream(GenerateOptions)<br/>使用宿主凭证"]
        PROV["真实 provider"]
    end

    SDK -->|"chat.completion 请求 + 占位 key"| SVC
    SVC -->|"GenerateOptions（无 apiKey）"| LLM
    LLM --> PROV
    PROV -->|"StreamChunk 流"| LLM
    LLM --> SVC
    SVC -->|"OpenAI JSON / SSE 响应"| SDK
```

**关键点**：真实密钥只存在于宿主 `llm` 服务内部，桥和引擎之间流动的始终是占位 key。这让「引擎侧配置泄露」在架构上不成立——引擎侧根本没有可泄露的真实凭证。

---

## 依赖关系

```mermaid
flowchart LR
    OB["openai-bridge.js<br/>本模块（纯转换）"]
    LB["llm-bridge.js :: startLlmBridge<br/>HTTP 服务层"]
    NR["native-run.js<br/>原生引擎编排"]
    EC["engine/client.js :: runEngine<br/>进程协议客户端"]
    PY["python/entry.py<br/>引擎入口"]
    RC["root_3_runtime_control<br/>ChannelBreaker（同语义熔断）"]

    LB -->|"导入 4 个导出符号"| OB
    NR -->|"消费 url + placeholderKey"| LB
    EC --> PY
    NR --> EC
    RC -.->|"衰减式空产出计数<br/>语义对齐"| LB
```

- **上游依赖方**：`llm-bridge.js` 从本模块导入 `PLACEHOLDER_KEY_PATTERN`、`toLlmRequest`、`chunksToCompletion`、`streamChunkToSse`。
- **同级参考**：空产出熔断的「衰减语义」在 [`ChannelBreaker`](root-3-runtime-control.md)（Python 侧）使用同一套计数规则，二者必须保持一致，否则并行写作时熔断行为会分叉。
- **配置来源**：provider / model / reasoningEffort 由桥的路由决定，路由来自宿主配置（见 [`cordis.patch.yml`](cordis-patch-yml.md) 与 [`package.json`](root-6.md) 中的插件声明）。

---

## 对外 API 一览

| 导出符号 | 类型 | 方向 | 作用 |
| --- | --- | --- | --- |
| `PLACEHOLDER_KEY_PATTERN` | `RegExp` | 鉴权 | `/^dsh-bridge-[a-z0-9-]+$/`，校验占位 key 形状。 |
| `toLlmRequest` | 函数 | 请求 | OpenAI chat.completion 请求体 → DSH `GenerateOptions` 子集。 |
| `finishReasonToOpenAI` | 函数 | 响应 | DSH `FinishReason` → OpenAI `finish_reason`。 |
| `chunksToCompletion` | 函数 | 响应 | 整条 chunk 流 → OpenAI 非流式 `chat.completion` 响应体。 |
| `sseFrame` | 函数 | 响应 | 单个 SSE 帧序列化为 `data: ...\n\n`。 |
| `streamChunkToSse` | 函数 | 响应 | 单个 chunk → SSE 帧数组（逐帧中转，不补 finish、不补 `[DONE]`）。 |
| `base`（内部核心） | 函数 | 响应 | `streamChunkToSse` 内的 SSE 基础对象构造器，见下文。 |

---

## 请求方向：OpenAI 请求 → DSH GenerateOptions

### 数据流

```mermaid
flowchart LR
    BODY["OpenAI body.messages"]
    SYS["system / developer"]
    USR["user"]
    AST["assistant + tool_calls"]
    TOOL["tool 消息"]
    TOOLS["body.tools[].function"]
    PARAMS["temperature / max_tokens / stop"]

    OPT["toLlmRequest 输出<br/>GenerateOptions 子集"]

    BODY --> SYS
    BODY --> USR
    BODY --> AST
    BODY --> TOOL
    BODY --> TOOLS
    BODY --> PARAMS

    SYS -->|"抽取到 system 槽<br/>以 \n 连接"| OPT
    USR -->|"user + ContentBlock[]"| OPT
    AST -->|"tool-call 块<br/>arguments 保留原始字符串"| OPT
    TOOL -->|"role:tool + toolCallId"| OPT
    TOOLS -->|"ToolSchema[]"| OPT
    PARAMS -->|"maxTokens / stop / temperature"| OPT
```

### `toLlmRequest({ provider, model, reasoningEffort, body })`

**输入**：`{ provider, model, reasoningEffort?, body }`，其中 `provider`、`model` 由桥的路由注入，不来自请求体。

**校验**（失败即抛错）：

- 缺 `provider` 或非字符串 → `toLlmRequest: 缺 provider`（路由不明会让请求落到错误端点）；
- 缺 `model` 或非字符串 → `toLlmRequest: 缺 model`；
- `body.messages` 不是非空数组 → `toLlmRequest: messages 必须是非空数组`；
- 除 system 外没有任何消息 → `toLlmRequest: 除 system 外没有任何消息`。

**输出结构**（`GenerateOptions` 的子集）：

```js
{
  provider, model,
  messages,                 // 非 system 的 DSH RequestMessage[]
  system,                   // system 文本（以 \n 连接），无则不填
  reasoningEffort,          // 仅当传入时
  tools,                    // ToolSchema[]，无则不填
  temperature, maxTokens, stop
}
```

**消息转换规则**：

1. **`system` / `developer`** → 抽到 DSH 的 `system` 槽（one-shot 语义），不进入 `messages`。`developer` 与 `system` 一视同仁，内容摊平为文本后以 `\n` 合并。
2. **`user`** → `role: 'user'`，`content` 为 `ContentBlock[]`。`contentToBlocks` 只接受字符串或 `parts` 数组中的 `text` 部分；`image_url` 等非文本部分被显式跳过（引擎只发文本）。
3. **`assistant`** → `role: 'assistant'`，正文块后追加 `tool-call` 块。关键点：
   - `arguments` 保持原始 JSON **字符串**（`fn.arguments` 为字符串时原样保留，否则 `JSON.stringify`）——DSH `ToolCallBlock.arguments` 定义为 raw JSON string，提前 parse 会破坏增量拼接；
   - 必须带 `source: { kind: 'model', provider, model }`。宿主 `LlmRuntime.forAdapter()` 会无条件读 `message.source.replayState` 来决定是否丢弃跨适配器 replay 数据；缺少 `source` 会抛 `Cannot read properties of undefined (reading 'replayState')`，整轮调用被判 error。桥没有 replay 能力，因此**只填 provider/model，不伪造 replayState**；
   - 正文和 tool_calls 都为空时不产出消息（但带 tool_calls 且 content 为 `null` 的消息必须保留，否则调用链断）。
4. **`tool`** → `role: 'tool'`，`toolCallId` 取自 `tool_call_id`（缺失则丢弃），`isError` 取自 `is_error === true`。`callId` 必须与此前 tool-call 的 `id` 对齐，否则工具循环断链。
5. **`tools[].function`** → `ToolSchema { name, description, parameters }`。缺少这一步，agentic 工具循环会退化成「空谈」。`parameters` 非对象时回退为 `{ type: 'object', properties: {} }`。

---

## 响应方向：DSH StreamChunk → OpenAI 响应

### 数据流

```mermaid
flowchart TB
    STREAM["DSH StreamChunk 流"]
    FOLD["foldChunks（共用折叠语义）"]
    TEXT["text-delta 累加正文"]
    CALL["tool-call-delta 按 index 拼接<br/>仅保留带 name 的调用"]
    USAGE["usage 缓存映射"]
    FIN["finish 映射"]
    OTHER["reasoning-delta / block-start / block-end<br/>忽略"]

    NC["chunksToCompletion<br/>非流式 chat.completion"]
    SSE["streamChunkToSse + sseFrame<br/>逐帧 SSE"]

    STREAM --> FOLD
    FOLD --> TEXT
    FOLD --> CALL
    FOLD --> USAGE
    FOLD --> FIN
    FOLD --> OTHER
    FOLD --> NC
    STREAM --> SSE
```

### `foldChunks`：共用中间态

两种响应路径都从 `foldChunks` 出发（非流式直接折叠整条流；流式逐帧转发时由服务层另外用 `chunksToCompletion` 折出统计），产出 `{ text, finish, usage, toolCalls }`：

- `text-delta` → 字符串累加；
- `tool-call-delta` → 以 `index` 为键存入 `Map`，逐帧拼接 `argumentsDelta`，同时更新 `id` / `name`；
- `usage` → 记录 usage 对象；
- `finish` → 记录 finish reason；
- `reasoning-delta` / `block-start` / `block-end` → 不进正文。

**工具调用过滤**：拼接后按 `index` 排序，只保留带 `name` 的调用。无 `name` 的调用引擎无法执行，混入只会制造莫名错误。缺失 `id` 时以 `call_${随机串}` 兜底；缺失 `arguments` 时填 `'{}'`。

### `chunksToCompletion`：非流式响应

产出 `object: 'chat.completion'`：

- `message.role = 'assistant'`；
- `content = text || (hasCalls ? null : '')`——**纯工具调用时 `content` 为 `null`**（OpenAI 语义），不是空串；
- 有工具调用时附带 `tool_calls`；
- `finish_reason = finish ? finishReasonToOpenAI(finish) : (hasCalls ? 'tool_calls' : 'stop')`；
- `usage` 见下方映射。

`id` / `model` 缺省时分别回退为 `chatcmpl-${Date.now()}` / `''`；`created` 取当前秒级时间戳。

### `finishReasonToOpenAI`

| DSH `reason.kind` | OpenAI `finish_reason` |
| --- | --- |
| `tool-calls` | `tool_calls` |
| `max-tokens` | `length` |
| `error` / `aborted` | `error` |
| `stop` | `stop` |
| 其他 / 缺省 | `stop` |

### `usageToOpenAI`：缓存计费映射

DSH `TokenUsage` 是**互斥**计数，`inputTokens` 不含缓存；OpenAI 的 `prompt_tokens` 含缓存。映射规则：

```text
prompt_tokens = inputTokens + cacheReadTokens + cacheWriteTokens
completion_tokens = outputTokens
total_tokens = prompt_tokens + completion_tokens
prompt_tokens_details.cached_tokens = cacheReadTokens
```

缓存读写单列在 `details` 中，避免面板显示的实际计费量与账单不符。

---

## 流式路径与核心组件 `base`

### `streamChunkToSse(c, { id, model, created })`

逐帧把单个 chunk 转成 SSE 帧数组。**关键约束：绝不补 `finish_reason`，也不补 `[DONE]`。** 因为逐帧中转时每个中间 chunk 之后流并未结束，若补结束标记，OpenAI 客户端会误认为「这一轮到此为止」——工具调用还没发完就被截断，最终触发 pydantic-ai 的 `Please return text or call a tool` 并重试到上限。

映射规则：

| chunk `type` | SSE 帧内容 |
| --- | --- |
| `text-delta` | `delta: { role, content }`，`finish_reason: null` |
| `tool-call-delta` | `delta.tool_calls: [{ index, id?, type:'function', function:{ name?, arguments } }]`，`finish_reason: null` |
| `usage` | `choices: []`，附 `usage`（OpenAI 流式 usage 帧） |
| `finish` | `delta: {}`，`finish_reason: finishReasonToOpenAI(reason)` |
| 其他 | `[]`（不产出任何帧） |

`withRole` 保证每个 delta 至少带 `role: 'assistant'`。

### 核心组件 `base`（本模块标识组件）

`base` 是 `streamChunkToSse` 内部的箭头函数，负责构造**每一帧 SSE 的公共基础对象**：

```js
base = () => ({ id: id || `chatcmpl-${Date.now()}`, object: 'chat.completion.chunk', created: ts, model: model || '' })
```

- `id` 缺省回退为 `chatcmpl-${Date.now()}`；
- `object` 固定为 `chat.completion.chunk`；
- `created` 使用调用方传入的 `ts`（有限数字则原样使用，否则取当前秒级时间戳），保证同一条流所有帧的时间戳一致；
- `model` 缺省为空串。

所有分支的帧都通过展开 `base()` 生成，因此它在流式响应中扮演「帧模板」的角色——任何字段口径变化只需改这一处。

### `sseFrame(payload)`

将对象或字符串序列化为 `data: ${body}\n\n`，是 SSE 帧的最终写出格式。

---

## 组件交互：一次工具调用循环（时序）

```mermaid
sequenceDiagram
    participant SDK as 引擎 openai SDK
    participant SVC as startLlmBridge
    participant CONV as openai-bridge 纯转换
    participant LLM as 宿主 llm.stream
    participant PROV as 真实 provider

    SDK->>SVC: POST /v1/chat/completions（占位 key）
    SVC->>SVC: 校验占位 key / 熔断检查
    SVC->>CONV: toLlmRequest(provider, model, body)
    CONV-->>SVC: GenerateOptions（system 抽取 + tools 映射）
    SVC->>LLM: llm.stream(options + signal)
    LLM->>PROV: 携带宿主凭证调用
    PROV-->>LLM: StreamChunk 流
    loop 逐帧
        LLM-->>SVC: text-delta / tool-call-delta
        SVC->>CONV: streamChunkToSse(chunk)
        CONV-->>SVC: SSE 帧（无 finish）
        SVC-->>SDK: 写 SSE 帧
    end
    LLM-->>SVC: finish（tool-calls）
    SVC->>CONV: streamChunkToSse(finish)
    CONV-->>SVC: finish_reason = tool_calls
    SVC-->>SDK: finish 帧 + [DONE]
    SDK->>SVC: 下一轮请求（assistant.tool_calls + tool 消息）
    Note over CONV: tool_calls.arguments 保持原始字符串<br/>tool 消息 toolCallId 必须对齐
```

---

## 服务端处理流程（startLlmBridge）

服务端把所有副作用集中在本模块之外，本模块仅被其「纯函数」调用。理解整条请求生命周期有助于判断哪些行为属于转换层、哪些属于服务层：

```mermaid
flowchart TD
    A["收到 HTTP 请求"] --> B{"GET /healthz"}
    B -->|是| Z1["200 { ok:true, provider, model }"]
    B -->|否| C{"路径以 /v1 开头"}
    C -->|是| D{"占位 key 校验通过"}
    D -->|否| Z2["401 invalid_api_key<br/>错误体不回显收到的 key"]
    D -->|是| E{"GET /v1/models"}
    E -->|是| Z3["200 模型列表"]
    E -->|否| F{"POST /v1/chat/completions"}
    F -->|否| Z4["404 unsupported route"]
    F -->|是| G{"熔断已触发"}
    G -->|是| Z5["400 empty_response_breaker<br/>不重试、不进 fallback"]
    G -->|否| H["解析 JSON + toLlmRequest"]
    H -->|失败| Z6["400 invalid_request_error"]
    H -->|成功| I["llm.stream + 超时/断连 AbortController"]
    I --> J{"stream 请求"}
    J -->|是| K["逐帧 streamChunkToSse 写出<br/>末尾 [DONE]"]
    J -->|否| L["chunksToCompletion 折叠整条流"]
    K --> M["记录空产出游程 noteOutcome"]
    L --> M
    M --> N["200 响应"]
```

**服务层要点**（属于 [`startLlmBridge`](root-2-llm-bridge.md)，非本模块）：

- 占位 key 每次启动随机生成 `dsh-bridge-${randomBytes(32).toString('hex')}`，形状由 `PLACEHOLDER_KEY_PATTERN` 校验；不复用、不落盘、不进日志。
- 空产出熔断采用**衰减语义**（有产出 `-1`，无产出 `+1`，下限 0），与 [`ChannelBreaker`](root-3-runtime-control.md) 对齐；阈值 3 时第 4 次连续空产出即熔断。熔断返回 400 而非 5xx，避免 openai SDK 自动重试或 pydantic-ai FallbackModel 再次消耗同一条坏上游。
- `setStage` 按原生引擎阶段选择 `reasoningEffort` 档位，缺省回落到全局 `reasoningEffort`。
- 客户端断连或超时通过 `AbortController` 中止上游调用，节省 token。

---

## 安全边界

1. **占位 key 闸门**：桥只接受自己生成的占位 key；`PLACEHOLDER_KEY_PATTERN` 先校验形状，再与本次随机值精确比对。任何真实 key 都不应出现在引擎侧配置中。
2. **错误体不回显 key**：鉴权失败时错误体不回显收到的 key，避免把用户误配的真实 key 写进日志。
3. **转换层无密钥**：`toLlmRequest` 的输出结构里不存在 `apiKey` 字段，真实凭证始终留在宿主 `llm.stream` 内部。
4. **正文不泄漏思考**：`reasoning-delta` 不映射为任何帧，避免思考内容进入文章正文或伪造工具调用结束。

---

## 配置与环境引用

- 插件通过 bundle patch 自动合并，id 为 `codewiki`（见 [`cordis.patch.yml`](cordis-patch-yml.md)）。provider / model / 思考档位分别来自 `batchProvider` / `batchModel` / `batchReasoningEffort` 等配置项。
- 引擎为 FSoft Python 原生引擎，需要本机 Python 3.10+ 与闭合依赖环境，安装脚本见 [`tools/fsoft-engine/setup-env.sh`](root-6.md)。该环境因 openai / pydantic 版本约束冲突，必须用冻结快照 `--no-deps` 安装，这正是桥存在的前提之一——引擎侧使用 openai SDK，因此必须提供 OpenAI-compatible 端点。
- 插件包元信息与 Node 版本要求见 [`package.json`](root-6.md)。

---

## 与其他模块的关系

| 相关模块 | 关系 |
| --- | --- |
| [LLM 桥接服务（root_2_llm_bridge）](root-2-llm-bridge.md) | 本模块的直接调用方；提供 HTTP 服务、鉴权、熔断、统计与 `setStage`。 |
| [引擎契约（root_2_contract）](root-2-contract.md) | 校验引擎最终结果契约，与桥的响应转换同属「协议正确性」防线。 |
| [运行时控制（root_3_runtime_control）](root-3-runtime-control.md) | Python 侧 `ChannelBreaker` 与桥的空产出熔断共享衰减语义。 |
| [原生状态（root_3_native_state）](root-3-native-state.md) | 原生引擎状态文档落盘，消费桥驱动引擎产出的文章。 |
| [输出（root_3_output）](root-3-output.md) | 文章别名与真实页的候选索引，位于桥之后的产物链路。 |
| [引擎客户端（index.js）](index-js.md) | `runEngine` 负责引擎进程、协议帧与超时/取消，桥只处理 LLM 协议。 |
| [原生引擎（root）](root.md) | 上游 FSoft 引擎与 `apply-plan` 等，决定何时发起 LLM 请求。 |
