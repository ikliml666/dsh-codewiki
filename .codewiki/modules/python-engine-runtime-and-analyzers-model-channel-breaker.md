---
title: Python 引擎模型通道空产出熔断器（ChannelBreaker）
type: module
source_files:
  - lib/engine/python/channel_breaker.py
tags: []
generated_by: fsoft-native
fsoft_page: Native_workspace_analysis,_search,_and_validation_toolchain/Python_engine_runtime_and_analyzers/Python_engine_runtime_and_analyzers_model_channel_breaker.md
---
# Python 引擎模型通道空产出熔断器（ChannelBreaker）

`lib/engine/python/channel_breaker.py` 是插件侧对上游 FSoft Python 引擎的**运行时补丁**，不修改第三方源码。它在「所有 agent 调用的公共出口」计数模型的空产出（上游返回 HTTP 200，但既无正文也无工具调用，只带 `usage` 与 `finish`），达到阈值即置熔断位并抛出 `ChannelBreakerTripped`，把整轮编译/更新提前收口为可机读的契约终态，同时保住已经写好的文章。

本模块是 [Python 引擎运行时与analyzers](python-engine-runtime-and-analyzers.md) 的一个叶子页面，其直接宿主为 [协议入口与阶段进度](python-engine-runtime-and-analyzers-protocol-entry.md) 中的 `entry.py::action_generate`；桥侧对应实现见 [LLM 与 OpenAI 桥](llm-and-openai-bridges.md)。

## 1. 问题背景：为什么需要在模型出口熔断

上游模型偶尔返回 200 却只有 `usage + finish`，没有正文、没有工具调用。pydantic-ai 把这种响应视为「这一轮模型没说话」，按 `max_output_retries`（默认 3）原地重试，每次都携带全量 `message_history`。真机任务 `job-mw80h05t-2` 的观测数据：

* `#107–#158`：同一个叶子连续 52 次请求，`inputTokens` 恒为 74,817；
* `#159–#185`：27 次三空响应分散在多个叶子上。

两个放大器把这种故障变成额度黑洞：

1. `max_output_retries` 是 **per-run** 的：同一上游故障轮到每个叶子时，各烧满一份重试预算（3 次请求 × 每次约 7 万输入 token），跨叶子不共享。
2. 引擎里广泛存在 `except Exception`（`updater/orchestrator.py:425-427`、上游 `leaf_agent.py:140-145`、`orchestrator.py` 叶子循环）：单个叶子失败只记一条 error 就继续下一个，同一故障被逐叶子重新烧一遍；`orchestrator.py:432-438` 的 Step 6.1 还会对缺页再跑一遍 `generate`。

因此熔断必须**跨叶子共享计数**、**早于 pydantic 的重试上限停手**，并且**能够穿过引擎里吞异常的那些分支**。

## 2. 架构与组件关系

```mermaid
flowchart TD
  subgraph Node["Node 宿主侧"]
    N1["native-run.js<br/>下发 emptyStreakLimit 与桥配置"]
    N2["lib/engine/llm-bridge.js<br/>startLlmBridge 记录 emptyStreak<br/>返回 400 + empty_response_breaker"]
    N3["lib/engine/client.js<br/>runEngine 读取协议帧"]
    N4["index.js 任务调度<br/>429 后自动重提接力"]
    N5["上游模型 API"]
    N1 --> N2
    N1 --> N3
    N2 -. "HTTP 400 / 429" .-> N5
  end

  subgraph Python["Python 引擎侧（entry.py 进程）"]
    E1["entry.py::action_generate<br/>顶层导入 ChannelBreakerTripped"]
    E2["channel_breaker.py::install<br/>必须在 adapter 构造前调用"]
    E3["进程唯一 ChannelBreaker<br/>衰减压力计数 + threading.Lock"]
    E4["GuardedModel.request<br/>包装 UsageModel 的 WrapperModel"]
    E5["guarded_call_llm<br/>覆盖聚类与 super-grouping 的裸 call_llm"]
    E6["sys.modules 全量替换<br/>create_fallback_models / call_llm"]
    E7["ChannelBreakerTripped<br/>BaseException 子类"]
    E8["entry.py::_salvage<br/>engine-model + model-channel-tripped"]
    E1 --> E2 --> E3
    E2 --> E6
    E6 --> E4
    E6 --> E5
    E4 --> E3
    E5 --> E3
    E3 --> E7 --> E8
  end

  N3 -. "stdin 请求行 JSON" .-> E1
  E8 -. "stdout 结果帧" .-> N3
  E4 -. "模型请求" .-> N5
  E5 -. "直连请求" .-> N5
```

### 关键依赖清单

| 依赖 | 位置 | 关系 |
| --- | --- | --- |
| `entry.py::action_generate` | [协议入口与阶段进度](python-engine-runtime-and-analyzers-protocol-entry.md) | 顶层导入 `ChannelBreakerTripped`；在构造 `CLIDocumentationGenerator` 之前调用 `install(payload["emptyStreakLimit"])`；显式捕获 `ChannelBreakerTripped` 并走 `_salvage` |
| `llm-bridge.js::startLlmBridge` | [LLM 与 OpenAI 桥](llm-and-openai-bridges.md) | 同源阈值 `emptyStreakLimit`、同源衰减计数语义、同源错误码 `empty_response_breaker`；桥先熔断时由本模块把 400 升级为整轮熔断 |
| `client.js::runEngine` | [引擎执行客户端](engine-execution-client.md) | 若 `ChannelBreakerTripped` 逃出 `entry.py` 会破坏协议流，被判为 `engine-crashed` |
| `contract.js::validateEngineResult` / `normalizeBlocker` | [引擎结果契约与质量门](engine-result-contract-and-quality-gate.md) | `_salvage` 产出的 `engine-model` 错误与 `model-channel-tripped` blocker 需满足契约枚举 |
| `fsoft_runtime.py` | [增量断点与文件归属](python-engine-runtime-and-analyzers-incremental-checkpoint.md) | 同在 `action_generate` 中安装，位于熔断补丁之后、adapter 构造之前 |
| `setup-env.sh`、`package.json`、`cordis.patch.yml` | [构建、打包与配置](build-packaging-and-configuration.md) | 冻结的 Python 环境提供 `openai` / `pydantic-ai-slim`；`package.json` 发布 `lib`；`cordis.patch.yml` 声明原生引擎相关的插件配置 |

## 3. 核心实现

### 3.1 熔断位置与异常类型的选择

熔断挂在 `Model.request` 而非桥或 agent 循环，原因有三：

* 计数**跨叶子共享**：进程内所有 `PydanticAIBackend` 共用同一个 `ChannelBreaker` 实例，规避 pydantic 的 per-run 重试预算；
* 停在**第 N 次**而非等 pydantic 重试到上限（N+1 次）再失败，止血更早；
* 熔断后每个后续调用在入口即抛，不再向上游发任何请求，不产生新的 token 花费。

`ChannelBreakerTripped` 刻意继承 `BaseException` 而不是 `Exception`：引擎中多处 `except Exception` 会把普通异常吞成「这页无需改动」，整轮照样报 `done`。只有非 `Exception` 才能穿过它们抵达 `entry.py::action_generate`，由那里翻成契约终态。

另一条关键约束是**延迟导入**：本模块被 `entry.py` 顶层导入（其 `except ChannelBreakerTripped` 子句需要一个稳定的异常类型），但所有 pydantic-ai / openai / codewiki 的导入都放在 `install()` 内。这样 `entry.py` 的 `doctor` 动作仍能诊断「依赖缺失/损坏」的环境——若顶层导入 pydantic-ai，「pydantic 装坏了」会变成入口自身 `ImportError` 崩溃，Node 侧只拿到 `engine-crashed`，`doctor` 就失去意义。

### 3.2 空产出判定 `_produced`

产出型 part 的 `part_kind` 白名单为 `_PRODUCING_KINDS = frozenset({"text", "tool-call", "builtin-tool-call"})`。使用字符串常量而不是 `isinstance` 是为了跨 pydantic-ai 版本稳定：part 类在各版本间会改名/搬家（例如 `NativeToolCallPart` 换过层），而 `part_kind` 是稳定的协议字段。

`_produced(response)` 遍历 `response.parts`：命中白名单即返回 `True`，但 `part_kind == "text"` 且 `part.content` 为空字符串的 `TextPart` 被跳过（pydantic 自己也把它判成「无输出」）。只吃 `reasoning` 的响应算空产出——它既不能让引擎写文章，也已经计过费，正是需要熔断的目标。

### 3.3 `ChannelBreaker` 的衰减压力计数

```mermaid
stateDiagram-v2
  [*] --> Idle: ChannelBreaker(limit)
  Idle --> Idle: note(True) → streak = max(0, streak - 1)<br/>call_total += 1
  Idle --> Idle: note(False) → empty_total += 1<br/>streak += 1, 更新 max_streak<br/>streak < limit
  Idle --> Tripped: streak >= limit 且 limit > 0<br/>tripped = True → 抛 ChannelBreakerTripped
  Idle --> Tripped: trip(reason)<br/>桥侧熔断或 429 限流
  Idle --> Disabled: limit = 0<br/>不因空产出置位
  Tripped --> Tripped: note(False) / guarded_call_llm 入口<br/>立即抛 ChannelBreakerTripped
```

计数器字段与线程安全：

| 字段 | 含义 |
| --- | --- |
| `limit` | 阈值，由 Node 侧下发；`0` 表示关闭空产出熔断 |
| `streak` | 当前空产出压力值，有产出则 `max(0, streak - 1)`，空产出则 `+1` |
| `max_streak` | 压力峰值，用于熔断原因文案 |
| `empty_total` / `call_total` | 累计无产出次数与总调用次数，用于熔断诊断文案 |
| `tripped` | 整轮熔断位；置位后所有入口立即失败 |
| `_lock` | `threading.Lock`；`cluster_modules` 用 `ThreadPoolExecutor` 并发跑多批次 `call_llm`，计数与熔断检查-置位必须原子 |

**为什么采用「衰减」而不是「有产出即清零」**：多个环节共享通道时，如果部分调用坏掉、其他叶子仍在正常写文章，健康流量会不断把故障叶子的压力计数冲回 0，熔断永不触发。实测 A 连空 6 次、B 正常 6 次交替时，`max_streak` 只有 2。衰减语义下，空产出与正常产出 1:1 交替时计数原地踏步，故障占比过半则持续上涨直至熔断；而通道真的恢复（持续有产出）时计数照样归零，不会把已好转的上游误判为故障。桥侧 `llm-bridge.js::noteOutcome` 采用完全相同的衰减语义。

`trip(reason)` 在锁内置 `tripped = True` 并抛 `ChannelBreakerTripped(reason)`，供桥侧先熔断时把失败升级为本进程的整轮熔断。`note(produced)` 在锁内完成全部计数与判定，把 `trip_reason` 带到锁外再抛，避免持锁抛异常的额外复杂度。

### 3.4 `install(empty_streak_limit)`：三层运行时补丁

`install()` 必须在**任何 `PydanticAIBackend` 实例化之前**调用：模型对象在 `PydanticAIBackend.__init__` 里就由 `create_fallback_models` 建好（`pydantic_ai_backend.py:67`），晚于此刻的 patch 对已建对象无效。`empty_streak_limit` 没有缺省值可退——`native-run` 恒下发它（无配置时也是 3），传不进来即视为协议对不上，让 `int(None)` 当场抛错，而不是悄悄使用一个与桥不同的阈值。

```mermaid
flowchart TD
  S["install(empty_streak_limit)"] --> A["_disable_openai_sdk_retries()<br/>OpenAI / AsyncOpenAI.__init__ 默认 max_retries=0"]
  A --> B["延迟导入 ModelHTTPError / WrapperModel<br/>UsageModel / create_main_model"]
  B --> C["limit = int(empty_streak_limit)<br/>breaker = ChannelBreaker(limit)<br/>进程内唯一"]
  C --> D["定义 GuardedModel(WrapperModel) 与 factory(config)"]
  D --> E{"factory 校验<br/>fallback_model == main_model?"}
  E -- 否 --> ERR["RuntimeError 拒绝启动<br/>非同源 fallback 熔断语义未定义"]
  E -- 是 --> F["GuardedModel(UsageModel(<br/>create_main_model(config), config.main_model))<br/>不再包 FallbackModel"]
  F --> G["遍历 sys.modules<br/>替换所有 create_fallback_models 绑定"]
  G --> H{"找到绑定?"}
  H -- 否 --> ERR2["RuntimeError 拒绝静默继续"]
  H -- 是 --> I["导入 cluster_modules / pydantic_ai_backend<br/>确保直连绑定已加载"]
  I --> J["定义 guarded_call_llm<br/>遍历 sys.modules 替换所有 call_llm 绑定"]
  J --> K{"找到绑定?"}
  K -- 否 --> ERR3["RuntimeError 拒绝静默继续"]
  K -- 是 --> L["返回 breaker"]
```

三个补丁面及各自职责：

1. **关闭 SDK 自带重试**（`_disable_openai_sdk_retries`）：`openai` SDK 默认 `max_retries=2`，收到 429 会自行 sleep 退避重试，与「无需等待 429」相悖。包一层 `OpenAI.__init__` / `AsyncOpenAI.__init__` 执行 `kwargs.setdefault("max_retries", 0)`；调用方显式传了 `max_retries` 则不动；用 `_codewiki_no_sdk_retry` 标记防止重复包装。重试责任回到桥内（仅非 429 的可恢复错误），429 由上层重新提交任务接力。
2. **替换 `create_fallback_models` → `GuardedModel`**：
   * `GuardedModel` 继承 `WrapperModel`，包在 `UsageModel` **外层**而不是替换它，逐请求计费账本（`api_usage.py`）照旧生效，本轮已花 token 仍进得了账本。
   * 只覆盖非流式路径：`agent.run()` 不使用事件流消费者，引擎没有 `event_stream_handler` / `.iter()`，pydantic 不会走 `request_stream`。
   * `factory(config)` **不再包 `FallbackModel`**：上游实现是 `FallbackModel(main, fallback, fallback_on=(ModelAPIError, UnexpectedModelBehavior))`，而本插件 `fallback_model` 恒等于 `main_model`（见 `entry.py::_model_config`）。主模型空响应重试到上限抛 `UnexpectedModelBehavior`，命中 `fallback_on` 后切到同一个模型、同一条桥、同一个上游再烧一遍，零容错意义、纯双倍成本。若 `config.fallback_model != config.main_model` 则直接 `RuntimeError` 拒绝启动，而不是写一条永不执行的兼容分支。
   * 必须遍历 `sys.modules` 替换**所有**持有原函数对象的模块绑定，而非只改 `llm_services`：调用点使用 `from X import f` 在导入时就复制了引用（`pydantic_ai_backend.py:30`、`agent_tools/generate_sub_module_documentations.py:10`）。一个绑定都找不到则抛错，避免补丁静默失效。
3. **替换裸 `call_llm` → `guarded_call_llm`**：聚类与 super-grouping 走同步 OpenAI 直连，不经过 `GuardedModel`。若不管它，桥侧 400 熔断会被当成普通 `BadRequestError` 包成 `engine-model` 且并发批次继续撞桥，聚类连续拿到 200 空内容也只会静默退化成目录兜底模块而不计熔断。`guarded_call_llm` 在入口检查 `breaker.tripped`，并用与 `GuardedModel` 相同的规则把桥侧熔断码和真 429 升级为整轮熔断；正常返回且 `limit > 0` 时按 `bool(text and str(text).strip())` 计入衰减计数。

### 3.5 与桥侧协同：错误码、400 与 429

桥与本模块共用的关键常量与判定：

| 项 | 值 / 规则 | 理由 |
| --- | --- | --- |
| `BRIDGE_TRIP_CODE` | `"empty_response_breaker"` | 与 `lib/engine/llm-bridge.js` 返回的错误 `code` 一致；用于区分「桥先熔断」与普通 `BadRequestError` |
| 桥熔断 HTTP 状态 | `400` | openai SDK `_should_retry` 只对 `408/409/429/>=500` 返回 True（`_base_client.py:843-863`）；400 是唯一既不触发 SDK 重试、也不落入 pydantic `ModelUnavailableError`→`fallback_on` 的 4xx。若选 503 会落进 `>=500`，被 SDK 重试、再被 pydantic 归成不可用命中 fallback，形成三重放大 |
| `_QUOTA_CODES` | `{"ACCOUNT_QUOTA", "QUOTA"}` | 也映射为 HTTP 429，但额度耗尽时上层重提只会白撞上游，故**不算**限流判停 |
| `_RATE_LIMIT_CODES` | `{"RATE_LIMIT", "429"}` | `_is_rate_limit_error(status_code, code)`：配额码排除后，`status_code == 429 or code in _RATE_LIMIT_CODES` 即判真 429 限流 |
| 真 429 处理 | 立即 `breaker.trip(...)`，整轮判停 | 桥不再退避重试，若让引擎继续跑，每个叶子会各自再撞一次 429；上层 Node 侧会自动重提任务接力 |

```mermaid
sequenceDiagram
  participant B as llm-bridge.js
  participant M as GuardedModel / guarded_call_llm
  participant C as ChannelBreaker
  participant E as entry.py::action_generate
  participant U as 上游模型 API

  rect rgb(235,245,255)
  Note over B,U: 场景 A：连续空产出达阈值
  M->>U: request / call_llm
  U-->>M: 200 仅 usage + finish
  M->>C: note(False)
  C-->>M: streak += 1
  Note over C: streak >= limit → tripped = True
  C-->>M: 抛 ChannelBreakerTripped
  M-->>E: 穿过引擎 except Exception
  E->>E: _salvage(engine-model, model-channel-tripped)<br/>已写文章照常落盘 + 从账本补 usage
  end

  rect rgb(255,240,240)
  Note over B,U: 场景 B：桥先熔断或真 429
  B->>M: HTTP 400 empty_response_breaker / HTTP 429
  M->>C: trip(reason)
  C-->>M: 抛 ChannelBreakerTripped
  Note over M: 后续所有请求在入口即抛<br/>零 token 发往上游
  end
```

`guarded_call_llm` 的异常解码兼容 openai SDK 的两种形态：`_client.py` 把传给异常的 body 剥成内层 `body["error"]`，同时把 code 提到 `exc.code`。因此依次尝试 `exc.code`、`body["code"]`、`body["error"]["code"]`；当 `code == BRIDGE_TRIP_CODE`，或 `code is None` 且 `BRIDGE_TRIP_CODE in str(exc)`，即升级为桥侧熔断。

### 3.6 与 `entry.py` 的终态收口

`entry.py::action_generate` 在构造 `CLIDocumentationGenerator` 之前调用 `install_channel_breaker(payload["emptyStreakLimit"])`，随后用专门的 `except ChannelBreakerTripped as exc:` 收口：

* 由于它是 `BaseException`，**不会**被后面的 `except Exception` 捕获，也不会穿过 `action_generate` 撕掉 stdout 协议流（否则 `runEngine` 会报 `engine-crashed`）。
* 调用 `_salvage(request_id, docs_dir, repo_path, started, reached["stage"], "engine-model", str(exc), usage=_usage_of_ledger(adapter), adapter=adapter, kind="model-channel-tripped")`，按 partial 语义交付已写文章。
* 必须从 adapter 账本补 usage：上游 `generate()` 的 `_finish_usage` 位于 `except Exception` 分支，`BaseException` 走不到那里，不补的话本轮真实花费会在终态里显示为 0。

## 4. 配置、环境与不变量

| 项 | 说明 |
| --- | --- |
| `emptyStreakLimit` | Node 侧经请求行 payload 下发，与桥同一个配置项、同源同值；`0` 关闭熔断；缺省即协议错误，不静默取默认值 |
| 模型通道环境变量 | `entry.py::_model_config` 读取 base URL、API key、主模型名，并令 `fallback_model = main_model`，这是 `factory()` 同源断言成立的前提 |
| Python 环境 | 依赖 `openai` 与 `pydantic-ai-slim` 的冻结组合，由 `tools/fsoft-engine/setup-env.sh` 以 `--no-deps` 按 `locked-requirements.txt` 落盘并用 `pip check` 验证闭合；打包清单见 `package.json` 的 `files` 字段 |
| 插件配置 | `nativeEngine` / `nativeEnginePython` / `nativeEngineEntry` / `fallbackProvider` / `fallbackModel` 等见 `cordis.patch.yml`，运行期熔断阈值不在这份配置里直接暴露，而由 `native-run` 统一注入 |

关键不变量（修改本模块时需保持）：

1. `ChannelBreakerTripped` 必须保持 `BaseException` 子类，否则引擎中的 `except Exception` 会把熔断吞成 no-op。
2. 所有第三方导入必须留在 `install()` 内，保证 `doctor` 可诊断损坏的依赖环境。
3. 熔断阈值必须与桥同源同值；没有下发就报错，不得回落到本地默认值。
4. `install()` 必须早于任何 `PydanticAIBackend` 实例化；替换绑定必须覆盖 `sys.modules` 中所有引用，找不到绑定必须 `RuntimeError` 拒绝静默继续。
5. `UsageModel` 必须保留在 `GuardedModel` 内层，计费不可绕过；同源 `fallback_model` 的 `FallbackModel` 必须去掉。
6. 空产出计数采用衰减语义，与 `llm-bridge.js` 保持一致；并发计数与置位必须持 `_lock` 原子执行。

## 5. 延伸阅读

* [Python 引擎运行时与analyzers](python-engine-runtime-and-analyzers.md) —— 模块总览
* [Python_engine_runtime_and_analyzers_protocol_entry](python-engine-runtime-and-analyzers-protocol-entry.md) —— `entry.py` 协议入口、`_model_config`、`action_generate` 与 `doctor`
* [Python_engine_runtime_and_analyzers_incremental_checkpoint](python-engine-runtime-and-analyzers-incremental-checkpoint.md) —— `fsoft_runtime.py` 的同轮安装顺序与文件归属
* [LLM 与 OpenAI 桥](llm-and-openai-bridges.md) —— 桥侧 `emptyStreak`、`empty_response_breaker`、429 与备选模型切换
* [引擎执行客户端](engine-execution-client.md) —— `runEngine` 的协议读取与 `engine-crashed` 判定
* [引擎结果契约与质量门](engine-result-contract-and-quality-gate.md) —— `validateEngineResult` / `normalizeBlocker`
* [构建、打包与配置](build-packaging-and-configuration.md) —— `setup-env.sh`、`package.json`、`cordis.patch.yml`
