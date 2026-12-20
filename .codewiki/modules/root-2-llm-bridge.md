---
title: root_2_llm_bridge 模块：宿主模型 Loopback 桥
type: module
source_files:
  - lib/engine/llm-bridge.js
tags: []
generated_by: fsoft-native
fsoft_page: root_2/root_2_llm_bridge.md
---
# root_2_llm_bridge 模块：宿主模型 Loopback 桥

## 简介

`root_2_llm_bridge` 对应源码 `lib/engine/llm-bridge.js`，是编译引擎链路中「阶段 1B 的薄桥」。它只做一件事：**把 FSoft 引擎发来的 OpenAI-compatible 请求翻译成宿主的 `llm.stream(GenerateOptions)` 调用，再把宿主返回的 chunk 流翻译回 OpenAI 风格响应**（JSON 或 SSE）。

它不是一个通用 OpenAI 服务端，只实现引擎真正用到的协议面：

- `POST /v1/chat/completions`：非流式（`stream` 缺省或 `false`）与流式（`stream: true`）。
- `GET /v1/models`：引擎或探针的连通性检查。
- `GET /healthz`：桥自身存活探测，不返回任何模型信息。

设计上的核心约束是**凭证边界**：桥不读凭证文件、不接收真实 `api_key`、不转发 `Authorization` 头。真实凭证只存在于宿主 provider 内部，桥通过注入的 `llm` 对象间接触发模型调用，自身从头到尾看不见凭证。

> 本页只描述桥本身。协议转换原语见 [root_3.md](root-3.md)（`openai-bridge.js`），引擎侧熔断消费者见 [root_3.md](root-3.md)（`channel_breaker.py`），引擎进程管理见 [root.md](root.md)（`client.js` / `runEngine`）。

---

## 架构总览

```mermaid
flowchart TB
  subgraph DSH["宿主 DSH 进程"]
    Ui["插件入口 index.js / 面板"]
    Bridge["llm-bridge<br/>127.0.0.1 随机端口"]
    Llm["宿主 llm 服务<br/>llm.stream"]
    Provider["宿主 Provider<br/>真实凭证"]
    Engine["FSoft 引擎<br/>Python entry.py"]
  end
  Ui -->|"注入 llm、provider、model"| Bridge
  Ui -->|"onProgress 同步 stage"| Bridge
  Bridge -->|"base URL + 占位 key 通过 env 注入"| Engine
  Engine -->|"OpenAI-compatible HTTP"| Bridge
  Bridge -->|"llm.stream(GenerateOptions)"| Llm
  Llm -->|"chunk 流"| Bridge
  Bridge -->|"JSON 或 SSE 响应"| Engine
  Llm --> Provider
```

桥在宿主进程内以 HTTP 服务形式存在，监听 `127.0.0.1` 上的**随机端口**。引擎侧只拿到两样东西：

1. `http://127.0.0.1:<随机端口>/v1`；
2. 一个占位 key（`dsh-bridge-...`），其唯一作用是让引擎的 OpenAI 客户端肯发请求。

桥启动时由调用方注入 `llm`、`provider`、`model` 等参数；运行期由 [native-run 模块](root-2-native-run.md) 通过 `setStage` 同步当前引擎阶段，用于选择推理档位。

---

## 依赖与边界

```mermaid
flowchart LR
  Bridge["llm-bridge.js"]
  Ob["openai-bridge.js"]
  Http["node:http"]
  Crypto["node:crypto"]
  LlmObj["宿主 llm 对象"]
  Native["native-run.js"]
  Channel["channel_breaker.py"]
  Bridge --> Ob
  Bridge --> Http
  Bridge --> Crypto
  Bridge --> LlmObj
  Native -->|"setStage 同步阶段"| Bridge
  Native -->|"env 注入 URL 与占位 key"| Bridge
  Bridge -.->|"400 empty_response_breaker"| Channel
```

| 依赖 | 用途 | 说明 |
| --- | --- | --- |
| `node:http` `createServer` | 创建 loopback HTTP 服务 | 生命周期由 `close()` 管理 |
| `node:crypto` `randomBytes` | 生成占位 key 与端口随机性 | 占位 key 每次启动随机生成，不复用、不落盘、不进日志 |
| `./openai-bridge.js` | `PLACEHOLDER_KEY_PATTERN`、`toLlmRequest`、`chunksToCompletion`、`streamChunkToSse` | 协议转换原语详见 [root_3.md](root-3.md) |
| 宿主 `llm` 对象 | 仅使用 `llm.stream()` | 不接触凭证；调用时传入 `AbortSignal` |
| `native-run.js` | 调用 `setStage` 同步阶段 | 集成关系见 [root_2_native_run.md](root-2-native-run.md) |
| `channel_breaker.py` | 消费熔断错误码 | 引擎侧熔断语义见 [root_3.md](root-3.md) |

---

## 凭证安全边界

桥等价于「用宿主凭证换任意模型调用」的开关，因此三道防线缺一不可：

| 防线 | 机制 | 作用 |
| --- | --- | --- |
| 绑定 `127.0.0.1` | `server.listen(0, '127.0.0.1', ...)` | 阻断外网访问 |
| 随机端口 | `listen(0, ...)` 由系统分配 | 同机其它进程无法预先猜到端口 |
| 占位 key 校验 | 正则 `PLACEHOLDER_KEY_PATTERN` + 精确匹配本次随机 key | 挡住误连与端口扫描 |

补充约束：

- `bearerOf(req)` 只用于**校验占位 key**。取到 token 后即弃：不写日志、不放入请求对象、不传给 `llm`。
- 所有 `/v1` 请求都必须带合法 Bearer token，否则 `401 invalid_request_error / invalid_api_key`。
- 错误体**不回显收到的 key**（哪怕是错的），避免把用户误配的真实 key 写进日志。
- 访问日志与错误日志只记 `method/path/status/ms/chunks/usage`，**不记 `Authorization`**；chunk 正文一律不落日志（可能含源码与文章内容）。

---

## 协议面

| 方法 | 路径 | 认证 | 行为 | 成功响应 |
| --- | --- | --- | --- | --- |
| `GET` | `/healthz` | 无 | 桥存活探测 | `{ ok: true, provider, model }` |
| `GET` | `/v1/models` | 占位 key | 连通性检查 | `{ object: 'list', data: [{ id: model, object: 'model', owned_by: provider }] }` |
| `POST` | `/v1/chat/completions` | 占位 key | 非流式 / 流式模型调用 | `200` JSON completion 或 SSE 流 |
| 其它 | 任意 | — | 不支持路由 | `404 invalid_request_error` |

所有响应通过 `sendJson` 写出，带 `content-type: application/json; charset=utf-8`、`content-length`、`cache-control: no-store`。

---

## 核心 API：`startLlmBridge`

```js
startLlmBridge({
  llm, provider, model, reasoningEffort,
  effortByStage = {}, timeoutMs = DEFAULT_TIMEOUT_MS,
  emptyStreakLimit = DEFAULT_EMPTY_STREAK_LIMIT, onLog
})
```

### 参数

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `llm` | `{ stream: Function }` | 是 | — | 宿主 llm 服务；必须是带 `stream` 方法的对象，否则抛错 |
| `provider` | `string` | 是 | — | 宿主 provider id，如 `volces-ark` |
| `model` | `string` | 是 | — | 模型 id，如 `glm-5.3-flash` |
| `reasoningEffort` | `string` | 否 | — | 兜底思考档位；阶段未单独配置时使用 |
| `effortByStage` | `object` | 否 | `{}` | 阶段 → 档位映射，优先于 `reasoningEffort` |
| `timeoutMs` | `number` | 否 | `10 * 60 * 1000` | 单次模型调用超时，超时后 `AbortController` 中止上游 |
| `emptyStreakLimit` | `number` | 否 | `3` | 连续空产出熔断阈值；`0` 表示关闭熔断 |
| `onLog` | `(entry) => void` | 否 | — | 结构化日志回调，内部用 `try/catch` 包裹，日志失败不影响请求 |

### 返回值

`startLlmBridge` 返回 `Promise`，在 `server.listen` 成功后 resolve：

| 字段 | 说明 |
| --- | --- |
| `url` | `http://127.0.0.1:<port>/v1`，交给引擎的 base URL |
| `placeholderKey` | 本次随机生成的占位 key，交给引擎用于 Bearer 认证 |
| `port` | 实际监听端口 |
| `stats()` | 返回当前统计快照（见下表） |
| `setStage(stage)` | 更新当前引擎阶段，影响推理档位选择 |
| `close()` | 关闭 HTTP 服务，返回 `Promise` |

### `stats()` 字段

| 字段 | 含义 |
| --- | --- |
| `requests` | 通过准入（非 401/404/熔断）并进入处理的请求数 |
| `streamRequests` | 其中 `stream === true` 的请求数 |
| `authRejected` | 占位 key 校验失败数（401） |
| `failures` | JSON 解析失败、`toLlmRequest` 失败、上游异常、顶层异常 |
| `emptyResponses` | 上游返回 200 但无产出型 chunk 的调用次数 |
| `emptyStreak` | 当前连续空产出游程 |
| `emptyStreakMax` | 历史最大游程 |
| `rejectedAfterBreak` | 熔断后挡下的请求数（不计入 `emptyResponses`，因为它们没有打上游） |
| `tripped` | 是否已进入熔断态 |
| `lastError` | 最近一次错误消息 |

### 内部组件

- **`setStage(stage)`**：把 `stage` 转为字符串并 trim 后写入 `currentStage`。`effortOf(stage)` 优先取 `effortByStage?.[stage]`，为空则回落到 `reasoningEffort`。缺省阶段为空串时行为与旧版一致。
- **`onClose`**：在每次 `POST /v1/chat/completions` 内创建的请求级闭包 `() => ac.abort()`，绑定到 `res.on('close')`。客户端断连即中止上游调用，既省 token，也让引擎的取消语义真正生效。清理时通过 `res.off('close', onClose)` 解绑。

---

## 数据流与协议转换

```mermaid
flowchart LR
  A["HTTP 请求"] --> B["readBody 读取上限 32MB"]
  B --> C{"JSON 合法?"}
  C -->|"否"| E1["400 invalid_request_error"]
  C -->|"是"| D["toLlmRequest 转换"]
  D --> F["GenerateOptions"]
  F --> G["llm.stream 带 signal"]
  G --> H["chunk 流"]
  H --> I["类型统计 + usage + produced"]
  I --> J{"stream?"}
  J -->|"是"| K["streamChunkToSse 逐帧"]
  J -->|"否"| L["chunksToCompletion 折叠"]
  K --> M["SSE + data:[DONE]"]
  L --> N["200 JSON completion"]
```

关键点：

1. **请求转换**：`toLlmRequest` 校验 `provider`、`model`、`messages`（非空数组），把 system 消息合并到 `system` 字段，把 OpenAI `tools` 转成宿主 schema，并透传 `temperature`、`max_tokens`、`stop`。转换失败记 `400 invalid_request_error`。
2. **chunk 观测**：每个请求维护 `chunkKinds`（只记类型名与条数）、`chunkTotal`、`usageSeen`。`usage` 事件保留 `input`、`output`、`cacheRead`、`cacheWrite` 四个字段，使面板显示的上游记账量与账单一致。
3. **产出判定**：仅 `text-delta` 或 `tool-call-delta` 被视为产出型 chunk。只有 `reasoning` / `usage` / `finish` 的调用算「空产出」——既不能让引擎写文章，也已在计费。
4. **流式转换**：边收边转，用 `streamChunkToSse` 逐帧生成 SSE。注释特别强调**不能**用 `chunksToSse` 逐帧调用：后者会把每帧当作「一整条已结束的流」而补 `finish_reason`，导致引擎以为本轮结束（既不执行工具也没拿到正文），最终触发 pydantic-ai 的 `Please return text or call a tool` 并重试到上限。
5. **非流式折叠**：调用公开的 `chunksToCompletion` 折出正文、工具调用、usage 与 `finish_reason`，语义与私有 `foldChunks` 一致但不导出内部实现。
6. **请求体上限**：`MAX_BODY_BYTES = 32MB`。`readBody` 超限会以带 `statusCode: 413` 的错误拒绝并 `req.destroy()`；由于该 Promise 在顶层 `try` 内被 `await`，最终由顶层 `catch` 按 `500 bridge_error` 记账并尝试写回（连接此时可能已被销毁）。

---

## 组件交互时序

```mermaid
sequenceDiagram
  participant E as FSoft 引擎
  participant B as llm-bridge
  participant L as 宿主 llm

  E->>B: POST /v1/chat/completions，Bearer 占位 key
  B->>B: 校验占位 key，检查熔断态
  B->>B: readBody，JSON.parse，toLlmRequest
  B->>L: llm.stream，传入 GenerateOptions 与 signal
  loop 每个 chunk
    L-->>B: chunk
    B->>B: 统计 chunkKinds、usage、produced
    opt stream 为 true
      B->>E: SSE 帧 streamChunkToSse
    end
  end
  L-->>B: 流结束
  B->>B: chunksToCompletion，noteOutcome
  alt stream 为 true
    B->>E: data:[DONE]
  else stream 为 false
    B->>E: 200 JSON completion
  end
```

流式失败时，若响应头已发出，桥只能写入一个 `upstream_error` 事件帧加 `data: [DONE]` 并结束，日志记 `200`；若响应头尚未发出，则返回 `502 upstream_error`。

---

## 空产出熔断机制

```mermaid
flowchart TD
  S["上游正常结束"] --> T{"produced?"}
  T -->|"是"| U["emptyStreak 减 1，下限 0"]
  T -->|"否"| V["emptyResponses 加 1，emptyStreak 加 1"]
  V --> W{"emptyStreak 达到阈值且未熔断?"}
  W -->|"是"| X["tripped=true，记录 empty-breaker 日志"]
  W -->|"否"| Y["保持服务"]
  X --> Z["后续请求直接 400 empty_response_breaker"]
```

### 为什么用衰减而不是清零

`noteOutcome` 采用**衰减语义**：有产出时 `emptyStreak = max(0, emptyStreak - 1)`，无产出时 `+1`。这与引擎侧 `ChannelBreaker` 保持同一语义：

- 并行写作（`moduleConcurrency > 1`）时，一个叶子坏掉、其他叶子仍在正常输出。若「有产出即清零」，健康流量会不断把故障计数冲回 0，熔断永不触发。
- 衰减语义下，空产出与正常产出 1:1 交替时计数持平；故障占比过半才会持续上涨直到熔断；通道真正恢复（持续有产出）时照样归零。

真机数据：正常任务最大游程为 1，故障任务（`job-mw80h05t-2`）为 27 次连续空返回，中间没有过渡带，因此默认阈值 `3` 既不会误伤正常任务，又能在故障第 4 次请求时停手。

### 为什么选择 400

熔断后返回 `400` 而非 `502/503`，原因写在源码注释中：

- 引擎侧 openai SDK 只对 `408/409/429/>=500` 自动重试；
- `>=500` 还会被 pydantic-ai 归成 `ModelUnavailableError`，命中 `FallbackModel` 的 `fallback_on`，等于让同一条坏上游再烧一遍；
- `400` 是唯一「既不重试、也不进 fallback 分类」的 4xx。

引擎侧读取 `error.code === 'empty_response_breaker'` 后在 `channel_breaker.py` 中把整轮判停。已发出的调用照常计费，但后续注定失败的调用不再烧额度。熔断检查位于读 body 与建立会话记录之前，因此被挡下的请求既不进上游计费，也不会在面板上新增记录。

引擎侧熔断实现详见 [root_3.md](root-3.md)。

---

## 阶段化推理档位

`startLlmBridge` 接受 `effortByStage` 映射，并由 `setStage(stage)` 在运行期切换当前阶段：

- `effortOf(stage)` 先查 `effortByStage?.[stage]`，trim 后非空则用该值；
- 否则回落到 `reasoningEffort`；
- 每次 `POST /v1/chat/completions` 调用 `toLlmRequest` 时传入 `reasoningEffort: effortOf(currentStage)`。

阶段由 [native-run 模块](root-2-native-run.md) 在 `onProgress` 中同步过来。环节未单独配置时，行为与旧版完全一致。

---

## 生命周期、取消与超时

- **启动**：`server.listen(0, '127.0.0.1', ...)`，`server.once('error', reject)` 处理监听失败。
- **单次调用超时**：`setTimeout(() => ac.abort(), timeoutMs)`，默认 10 分钟。
- **客户端断连**：`res.on('close', onClose)` 触发 `ac.abort()`。
- **清理**：正常结束、上游异常后调用 `cleanup()`，清除定时器并解绑 `close` 监听。
- **关闭**：返回的 `close()` 用 `server.close()` 关闭服务，返回 `Promise`。

---

## 可观测性与日志

`finish(status)` 在请求出口统一写日志，字段包括：

- `at`（ISO 时间）、`method`、`path`、`status`、`ms`（耗时）；
- `chunks` + `chunkTotal`（仅当产生 chunk 时）；
- `usage`（仅当见到 `usage` chunk 时，含四个 token 字段）。

额外事件：

- `kind: 'empty-breaker'`：熔断触发时记录压力值；
- `stats.lastError`：最近一次错误消息。

所有日志都经过 `log()` 包裹的 `onLog` 回调，回调异常被吞掉，不影响请求处理。**日志中永远不出现 `Authorization` 或 chunk 正文。**

日志聚合与任务记账见 [job-logs（root_5）](root-5.md) 与 [index.js](index-js.md)。

---

## 错误与状态码

| 状态 | 触发条件 | 错误体 type / code |
| --- | --- | --- |
| `200` | `healthz`、`models`、正常完成（含流内错误事件） | — |
| `400` | JSON 非法、`toLlmRequest` 失败、**熔断拦截** | `invalid_request_error` / `bridge_error` + `empty_response_breaker` |
| `401` | 占位 key 缺失或不匹配 | `invalid_request_error` / `invalid_api_key` |
| `404` | 不支持的路由或方法 | `invalid_request_error` |
| `413` | `readBody` 内部拒绝（最终经顶层 catch 记为 500） | — |
| `500` | 顶层兜底异常 | `bridge_error` |
| `502` | 上游异常且响应头未发出 | `upstream_error` |

错误体统一为 `{ error: { message, type, code } }`，由 `errorBody` 生成，引擎按 `status + error.message` 记账。

---

## 与其他模块的关系

| 模块 | 关系 | 文档 |
| --- | --- | --- |
| `root_2_native_run` | 调用 `setStage` 同步阶段；把 `url` 与 `placeholderKey` 通过 env 注入引擎 | [root_2_native_run.md](root-2-native-run.md) |
| `root_3`（`openai-bridge.js`） | 提供 `toLlmRequest`、`chunksToCompletion`、`streamChunkToSse`、`PLACEHOLDER_KEY_PATTERN` | [root_3.md](root-3.md) |
| `root_3`（`channel_breaker.py`） | 消费 `empty_response_breaker` 错误码，执行引擎侧熔断 | [root_3.md](root-3.md) |
| `root_2_contract` | 引擎结果契约校验（`validateEngineResult`、`normalizeBlocker`） | [root_2_contract.md](root-2-contract.md) |
| `root`（`client.js` / `runEngine`） | 引擎子进程启动、协议帧读取、超时与取消 | [root.md](root.md) |
| `root`（`apply-plan.js`） | 落地器，消费引擎产物 | [root.md](root.md) |
| `index.js` | 配置注入与任务调度 | [index.js.md](index-js.md) |
| 插件面板 | 进度、引擎日志与分阶段模型设置 | [client.js.md](client-js.md) |

---

## 配置与运行前提

桥的 `provider`、`model`、`reasoningEffort` 来自插件配置，配置命名空间为 `codewiki`。相关项在 [cordis.patch.yml.md](cordis-patch-yml.md) 与 [index.js.md](index-js.md) 中说明：

- `batchProvider`：编译模型提供商（默认 `volces-ark`）；
- `batchModel`：编译模型 id（默认 `glm-5.3-flash`）；
- `batchReasoningEffort`：思考程度档位；
- `moduleConcurrency`：原生引擎模块生成并行度，影响熔断衰减语义的必要性。

运行前提：

- Node.js `>=24.9.0`、dsh `>=0.2.0-rc.0`（见 `package.json`，[root_6.md](root-6.md)）；
- 默认通道为 FSoft Python 引擎，需要本机 Python 3.10+ 与闭合依赖环境，环境脚本见 `tools/fsoft-engine/setup-env.sh`（[root_6.md](root-6.md)）；
- `llm` 对象必须由宿主注入，且具备 `stream` 方法；`provider` 与 `model` 不可为空，否则 `startLlmBridge` 直接抛错。
