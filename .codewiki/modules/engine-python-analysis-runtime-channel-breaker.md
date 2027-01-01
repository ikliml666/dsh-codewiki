---
title: 模型通道空产出熔断器（channel_breaker）
type: module
source_files:
  - lib/engine/python/channel_breaker.py
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_Source_Analysis_and_Search_Foundation/engine_python_analysis_runtime/engine_python_analysis_runtime_channel_breaker.md
---
# 模型通道空产出熔断器（channel_breaker）

## 简介

`lib/engine/python/channel_breaker.py` 是原生 Python 引擎侧的**运行时补丁**，实现进程级模型通道熔断。它不改第三方 FSoft 源码，而是在模型调用的所有公共出口上统计「空产出」压力，达到阈值后立刻以 `ChannelBreakerTripped` 终止整轮编译，并把已写文章按 `partial` 交付。

本模块属于 [Python 引擎分析运行时](engine-python-analysis-runtime.md) 的核心组成，与 [协议入口与 doctor](engine-python-analysis-runtime-protocol-entry.md) 共同构成插件对上游 FSoft 引擎的接管层；其 Node 侧对端是 [LLM 与 OpenAI 桥](llm-and-openai-bridges.md)。

### 要解决的问题

当上游模型返回 HTTP 200，却只包含 `usage` 与 `finish`（无正文、无工具调用）时，pydantic-ai 会把它当作「这一轮模型没说话」，按 `max_output_retries`（默认 3）原地重试，每次重试都携带全量 `message_history`。真机 `job-mw80h05t-2` 中，#107–#158 是同一叶子连续 52 次请求、`inputTokens` 恒为 74,817；#159–#185 是 27 次三空响应分散在多个叶子上。

两个放大器把它变成额度黑洞：

| 放大器 | 位置 | 后果 |
| --- | --- | --- |
| `max_output_retries` 是 **per-run** 的 | pydantic-ai 内部 | 同一故障轮到每个叶子时各烧满一份重试预算（3 次请求 + 每次约 7 万输入 token），跨叶子不共享 |
| 引擎里到处是 `except Exception` | `updater/orchestrator.py:425-427`、上游 `leaf_agent.py:140-145`、`orchestrator.py` 叶子循环、Step 6.1 缺页补生成 | 一个叶子失败只记一条 error 就继续下一个，同一故障被逐叶子重新烧一遍；整轮仍可能报 `done` |

因此熔断必须满足三条硬要求：**跨叶子共享计数**、**在第 N 次即停（而非等 pydantic 重试至 N+1 次）**、**熔断后后续调用在入口即抛，不向游发出任何请求**。

## 架构与组件关系

### 总体架构

```mermaid
flowchart TB
  subgraph Node["Node 侧编排"]
    NR["native-run.js::runNativeJob<br/>下发 emptyStreakLimit"]
    BR["llm-bridge.js::startLlmBridge<br/>衰减计数 / 400 empty_response_breaker"]
    CL["client.js::runEngine<br/>stdin 一行 JSON 协议"]
  end

  subgraph Python["Python 引擎进程（单进程唯一 breaker）"]
    EP["entry.py::action_generate"]
    IN["channel_breaker.py::install<br/>运行时补丁"]
    CB["ChannelBreaker<br/>进程级共享状态 + Lock"]
    TR["ChannelBreakerTripped<br/>BaseException"]
    GM["GuardedModel.request<br/>WrapperModel 出口"]
    GL["guarded_call_llm<br/>裸直连出口"]
    US["UsageModel<br/>逐请求记账"]
    AD["CLIDocumentationGenerator<br/>FSoft adapter"]
  end

  NR -->|"启动桥"| BR
  NR -->|"generate / update + emptyStreakLimit"| CL
  CL -->|"JSON 请求行"| EP
  EP -->|"建 adapter 之前"| IN
  IN --> CB
  IN --> GM
  IN --> GL
  IN -->|"拦截 create_fallback_models"| AD
  GM --> US
  US -->|"HTTP /v1/chat/completions"| BR
  GL -->|"同步 OpenAI 直连"| BR
  GM -->|"计数 / 熔断"| CB
  GL -->|"计数 / 熔断"| CB
  CB -->|"达阈值"| TR
  TR -->|"穿透 except Exception"| EP
  EP -->|"_salvage → partial + blockers"| CL
  CL -->|"EngineResult"| NR
```

### 关键设计取舍

1. **补丁点在 `Model.request`**：这是所有 agent 调用的公共出口。选在这里而不是桥或 agent 循环，计数才能跨叶子共享（进程内所有 `PydanticAIBackend` 共用同一个 `ChannelBreaker`），并且停在第 N 次而不是等 pydantic 把重试预算用尽。
2. **包在 `UsageModel` 外层，不替换它**：`GuardedModel` 继承 `WrapperModel` 并包裹 `UsageModel`，使 `api_usage.py` 的逐请求记账照旧生效，熔断前已花的 token 仍然进入账本。
3. **关闭同源 `FallbackModel`**：插件的 `fallback_model` 恒等于 `main_model`（见 `entry.py::_model_config`），上游 `FallbackModel(main, fallback, fallback_on=(ModelAPIError, UnexpectedModelBehavior))` 在空响应重试耗尽抛 `UnexpectedModelBehavior` 时会切到**同一个模型、同一条桥、同一个上游**再烧一遍，零容错意义、纯双倍成本。`factory(config)` 因此只返回 `GuardedModel(UsageModel(...))`；若检测到 `config.fallback_model != config.main_model` 则直接 `RuntimeError` 拒绝启动，而不是维护一条永远不会执行的分支。
4. **`ChannelBreakerTripped` 继承 `BaseException` 而非 `Exception`**：引擎里把失败吞成 no-op 的位置写的都是 `except Exception`，普通异常会被吞成「这页无需改动」，整轮照样报 `done`。只有 `BaseException` 子类能穿过它们抵达 `entry.py::action_generate` 的显式 `except ChannelBreakerTripped` 分支，翻成契约终态。
5. **pydantic 导入全部延迟到 `install()` 内**：本模块被 `entry.py` 顶层导入（`except` 子句需要稳定的异常类型），而 `entry.py` 的 `doctor` 动作专门用来诊断「依赖缺失/损坏」。顶层拉 pydantic-ai 会让依赖损坏变成入口自身 `ImportError` 崩溃、Node 侧只拿到 `engine-crashed`，正好废掉 doctor 的意义。
6. **`sys.modules` 全量替换绑定**：`from X import f` 在导入时就复制了引用（`pydantic_ai_backend.py:30`、`agent_tools/generate_sub_module_documentations.py:10` 都是这么导的）。只改定义处 `llm_services.create_fallback_models` 无法覆盖已复制的引用，因此遍历 `sys.modules` 替换所有持有同一函数对象的模块绑定；一处都找不到就 `RuntimeError` 拒绝静默继续。

### 与模块树其它组件的关系

```mermaid
flowchart LR
  subgraph Cur["当前模块"]
    CH["channel_breaker.py<br/>ChannelBreaker"]
  end
  subgraph Siblings["同层模块"]
    EN["entry.py<br/>协议入口与 action_generate"]
    FR["fsoft_runtime.py / tree_coverage.py<br/>增量断点与文件归属"]
    SI["search_index.py / source_surface.py / stage_map.py<br/>索引面与阶段映射"]
  end
  subgraph JS["JavaScript 编排"]
    BR["llm-bridge.js<br/>空产出 / 限流 / 400 拒绝"]
    NR["native-run.js<br/>下发阈值并汇总终态"]
    CT["contract.js<br/>EngineResult 校验"]
  end
  subgraph Tool["工具链与环境"]
    SE["setup-env.sh<br/>锁定 openai / pydantic-ai 依赖"]
    PK["package.json / cordis.patch.yml<br/>原生引擎配置"]
  end

  EN -->|"顶层导入异常类型<br/>建 adapter 前调用 install"| CH
  CH -->|"BaseException 穿透<br/>_salvage 收口"| EN
  NR -->|"emptyStreakLimit 同源下发"| EN
  NR -->|"emptyStreakLimit 同源下发"| BR
  BR -->|"400 empty_response_breaker / 429"| CH
  CH -->|"EngineResult / usage"| CT
  SE -.->|"冻结依赖版本提供 WrapperModel 等 API"| CH
  PK -.->|"声明 nativeEngine 等配置项"| NR
```

## 核心组件详解

### `ChannelBreakerTripped`

整轮终止信号，继承 `BaseException`。触发来源有三类：

- 进程内衰减计数达到阈值（`note()`）；
- 桥侧先熔断，返回 `error.code == "empty_response_breaker"` 的 HTTP 400（`trip()`）；
- 上游真实 429 限流（`_is_rate_limit_error` 判定，排除额度耗尽）。

### `_is_rate_limit_error(status_code, code)` 与 `_QUOTA_CODES` / `_RATE_LIMIT_CODES`

```python
_QUOTA_CODES = frozenset({"ACCOUNT_QUOTA", "QUOTA"})
_RATE_LIMIT_CODES = frozenset({"RATE_LIMIT", "429"})
```

`code` 属于额度耗尽类时返回 `False`——它虽然也映射为 HTTP 429，但上层 Node 侧重新提交任务只会白撞上游；其余情况 `status_code == 429` 或 `code in {"RATE_LIMIT", "429"}` 判为真 429，立即整轮判停。

### `_disable_openai_sdk_retries()`

openai SDK 默认 `max_retries=2`，收到 429 会自行 sleep 退避重试，与「无需等待 429」相悖。此函数包装 `openai.OpenAI.__init__` 与 `openai.AsyncOpenAI.__init__`，用 `kwargs.setdefault("max_retries", 0)` 关闭 SDK 自带重试；调用方显式传了 `max_retries` 则不动。以 `_codewiki_no_sdk_retry` 属性保证幂等，重复 `install()` 不会叠加包装。非 429 的可恢复错误重试由桥内负责，429 由上层 Node 重新提交任务接力负责。

桥侧状态码选择 HTTP 400 而非 503 的原因：openai SDK 的 `_should_retry` 只对 408/409/429/>=500 返回 `True`（`_base_client.py:843-863`），400 是它唯一不重试的 4xx；503 会落入 `>=500` 被 SDK 重试，又被 pydantic 归成 `ModelUnavailableError` 命中 `fallback_on`，形成三重放大。

### `_produced(response)` 与 `_PRODUCING_KINDS`

```python
_PRODUCING_KINDS = frozenset({"text", "tool-call", "builtin-tool-call"})
```

遍历 `response.parts`，只有 `part_kind` 属于产出型集合且 `text` 类型的 `content` 非空时才认为有产出。只吃 `reasoning` 的响应算空——它既不能让引擎写文章，也已经计过费。使用字符串 `part_kind` 而非 `isinstance` 是为了跨 pydantic-ai 版本稳定（`NativeToolCallPart` 等类曾改名/搬家，`part_kind` 是协议字段）。

### `ChannelBreaker`

进程级空产出压力计数，构造参数 `limit: int`（0 表示关闭熔断）。

| 字段 | 含义 |
| --- | --- |
| `limit` | 熔断阈值，与 Node 桥 `emptyStreakLimit` 同源同值 |
| `streak` | 当前空产出压力值 |
| `max_streak` | 本轮压力峰值，用于熔断原因文案 |
| `tripped` | 熔断标志，置位后所有入口立即拒绝 |
| `empty_total` / `call_total` | 累计无产出次数与总调用次数 |
| `_lock` | `threading.Lock`，保证 `cluster_modules` 的 `ThreadPoolExecutor` 并发批次下计数与「检查-置位」原子 |

`note(produced: bool)` 采用**衰减语义**而非「有产出即清零」：

- 有产出：`streak = max(0, streak - 1)`；
- 无产出：`empty_total += 1`，`streak += 1`，更新 `max_streak`，若 `limit > 0 and streak >= limit` 则置 `tripped = True` 并抛 `ChannelBreakerTripped`；
- 若进入时 `tripped` 已为真，直接以「模型通道已熔断（空产出压力峰值 …），本轮不再向上游发请求」抛出。

为什么不用清零语义：多个环节共享通道时，部分叶子故障、其他叶子仍在正常写，健康流量会不断把故障叶子的计数冲回 0，熔断永不触发——实测 A 连空 6 次、B 正常 6 次交替时 `max_streak` 只有 2。衰减语义下 1:1 交替时计数原地踏步，故障占比过半就持续上涨直到熔断；通道真的恢复（持续有产出）时照样归零，不会误判已好转的上游。

`trip(reason: str)` 供桥侧熔断/限流升级使用：在锁内置 `tripped = True` 后抛 `ChannelBreakerTripped(reason)`。

### `install(empty_streak_limit) -> ChannelBreaker`

必须在**任何 `PydanticAIBackend` 实例化之前**调用，因为模型对象在 `PydanticAIBackend.__init__` 中由 `create_fallback_models` 建好（`pydantic_ai_backend.py:67`），晚于此处的补丁对已建对象无效。`entry.py::action_generate` 在构造 `CLIDocumentationGenerator` 之前调用它，且用下标 `payload["emptyStreakLimit"]` 取值——阈值两侧必须同源同值，缺了就是协议对不上，让 `int(None)` 当场抛错而不用默认值掩盖。

`install()` 安装两个补丁出口：

#### 1. `GuardedModel(WrapperModel)` —— pydantic-ai 非流式路径

- `request()` 入口先检查 `breaker.tripped`，已熔断则 `breaker.note(False)` 立刻抛出，一个 token 都不发给上游；
- 调用 `self.wrapped.request(...)` 并检查 `ModelHTTPError`：若 `provider_error_code == BRIDGE_TRIP_CODE`（`"empty_response_breaker"`）则 `breaker.trip(...)`；若 `_is_rate_limit_error(status_code, provider_error_code)` 则 `breaker.trip(...)`；其余异常原样抛出；
- 正常返回时 `breaker.note(_produced(response))`，再返回 `response`。

只覆盖非流式路径：引擎全部走 `agent.run()`，pydantic 只在有事件流消费者时才改走 `request_stream`，而引擎没有任何 `event_stream_handler` / `.iter()`。

#### 2. `guarded_call_llm` —— 聚类与 super-grouping 裸直连路径

`cluster_modules` 等走 `call_llm`（同步 OpenAI 直连），不经过 `GuardedModel`。若不管它，桥侧 400 熔断会被当成普通 `BadRequestError` 包成 `engine-model`（且并发批次继续撞桥），聚类连续拿到 200 空内容也只会静默退化成目录兜底模块而不计熔断。

- 入口同样检查 `breaker.tripped`；
- 捕获 `Exception` 后从 `exc.code`、`exc.body["code"]`、`exc.body["error"]["code"]` 多种形态提取 `code`（兼容 openai SDK `_client.py` 剥壳行为），命中 `BRIDGE_TRIP_CODE`（或 `code` 缺失但字符串中含该码）或真 429 即 `breaker.trip(...)`；`ChannelBreakerTripped` 直接透传；
- 正常返回且 `limit > 0` 时以 `breaker.note(bool(text and str(text).strip()))` 计数。

补丁前先导入 `cluster_modules` 与 `pydantic_ai_backend` 以确保 `call_llm` 绑定已加载；随后遍历 `sys.modules` 替换所有引用；若找不到任何绑定则 `RuntimeError` 拒绝静默继续。最后返回进程内唯一的 `breaker` 实例。

## 熔断判定与数据流

```mermaid
flowchart TD
  A["一次模型调用<br/>GuardedModel.request / guarded_call_llm"] --> B{"breaker.tripped?"}
  B -->|"是"| C["入口即抛 ChannelBreakerTripped<br/>不发任何上游请求"]
  B -->|"否"| D["调用 wrapped.request / original_call_llm"]
  D --> E{"异常?"}
  E -->|"ModelHTTPError 或 Exception"| F{"code == empty_response_breaker<br/>或真 429 限流?"}
  F -->|"是"| G["breaker.trip(reason)<br/>置位并抛 BaseException"]
  F -->|"否"| H["原样抛出交给上层分类"]
  E -->|"正常返回 200"| I["_produced(response)<br/>或文本非空判定"]
  I --> J["breaker.note(produced)"]
  J --> K["加锁更新计数<br/>有产出 -1 / 无产出 +1"]
  K --> L{"streak >= limit 且 limit > 0?"}
  L -->|"是"| M["tripped = True<br/>抛 ChannelBreakerTripped"]
  L -->|"否"| N["返回响应 / 文本"]
```

### 与桥侧、入口的协作时序

```mermaid
sequenceDiagram
  participant NR as native-run.js
  participant BR as llm-bridge.js
  participant PY as Python 引擎进程
  participant CB as ChannelBreaker
  participant EP as entry.py::action_generate

  NR->>BR: startLlmBridge(emptyStreakLimit)
  NR->>PY: runEngine(generate/update, emptyStreakLimit)
  PY->>CB: install(emptyStreakLimit) 建唯一 breaker
  Note over PY: 建 CLIDocumentationGenerator<br/>之前安装补丁
  loop 每个 agent / 聚类调用
    PY->>CB: 入口检查 tripped
    PY->>BR: POST /v1/chat/completions
    BR->>BR: noteOutcome(produced) 衰减计数
    alt 桥侧先达阈值或真 429
      BR-->>PY: HTTP 400 empty_response_breaker / HTTP 429
      PY->>CB: trip(reason) 置位
      CB-->>PY: raise ChannelBreakerTripped
    else 上游 200 但无产出
      BR-->>PY: usage + finish 无正文无工具调用
      PY->>CB: note(False)
      CB-->>PY: streak 达阈值时 raise ChannelBreakerTripped
    else 正常产出
      BR-->>PY: text-delta / tool-call-delta
      PY->>CB: note(True) 衰减 streak
    end
  end
  CB-->>EP: ChannelBreakerTripped 穿过 except Exception
  EP->>EP: _salvage(engine-model, kind=model-channel-tripped)
  EP->>EP: _usage_of_ledger(adapter) 补真实花费
  EP-->>NR: partial + blockers + usage
```

### 终态与契约

`entry.py::action_generate` 对 `ChannelBreakerTripped` 有专门的 `except` 分支（位于 `except SystemExit` 与 `except Exception` 之前）：

- 调用 `_salvage(request_id, docs_dir, repo_path, started, reached["stage"], "engine-model", str(exc), usage=_usage_of_ledger(adapter), adapter=adapter, kind="model-channel-tripped")`；
- 已写文章 > 0 时输出 `outcome="partial"`，`error.code="engine-model"`，`blockers=[{"kind": "model-channel-tripped", "detail": ...}]`，`failedCount=1`，并保留 `updateOutcome`（由 `_update_outcome_of(adapter)` 读取，供基线处置判断）；
- 一篇未写时退化为 `failure("engine-model", ...)`（即 `failed`）。

用量从 `adapter._usage_ledger` 补记（`_usage_of_ledger`）：`adapter.generate()` 只在正常返回与 `except Exception` 分支写 `job.statistics`，而 `BaseException` 两条路都不经过，不补则本轮真实花费会在终态里显示为 0。若熔断发生在后端初始化阶段、账本尚未挂上，则返回全 0 而不是抛二次异常撕掉协议流。

桥侧熔断后返回 400 `empty_response_breaker` 时，被挡下的请求计入 `stats.rejectedAfterBreak` 而不进 `emptyResponses`（它们压根没打上游），也不产生面板请求记录；Node 侧 `native-run.js` 的 `settle()` 汇总 `rateLimited` 等证据并由 `contract.js::validateEngineResult` 校验终态合法性（`partial` 必须带 `blockers`）。

## 配置与运行依赖

| 项 | 来源 | 说明 |
| --- | --- | --- |
| `emptyStreakLimit` | `native-run.js::runNativeJob` 默认 3，同时下发给 `startLlmBridge` 与引擎 payload | 连续空产出压力阈值，0 = 关闭熔断；两侧必须同源同值，避免「桥已全部拒绝、引擎仍认为通道健康」的窗口 |
| `empty_response_breaker` | `BRIDGE_TRIP_CODE`，与 `lib/engine/llm-bridge.js` 同一契约 | 桥熔断时 `error.code`，HTTP 400 |
| `RATE_LIMIT` / `429` | 桥与上游 | 真 429 判停整轮；`ACCOUNT_QUOTA` / `QUOTA` 排除 |
| 模型环境变量 | `entry.py::_model_config` | `ENV_BASE_URL`、`ENV_API_KEY`、`ENV_MAIN_MODEL`，`fallback_model` 恒等于 `main_model` |
| `nativeEngine` / `nativeEnginePython` / `nativeEngineEntry` | `cordis.patch.yml` 的 `codewiki` 配置命名空间 | 原生引擎开关、venv 解释器与入口脚本（默认 `lib/engine/python/entry.py`）；见 [构建与部署配置](build-deployment-configuration.md) |
| Python 依赖环境 | `tools/fsoft-engine/setup-env.sh` | 按 `locked-requirements.txt` 以 `--no-deps` 复制已解析快照，再 `pip check` 验证闭合、editable 安装 FSoft 引擎本体并做 import 冒烟；提供 `WrappedModel` / `UsageModel` 等补丁目标 API，见 [fsoft 引擎工具链](fsoft-engine-tooling-probes-and-environment.md) |

`package.json` 声明默认通道驱动上游 FSoft Python 引擎，需本机 Python 3.10+ 的闭合依赖 venv；环境不闭合时由 `entry.py` 的 `doctor` 动作以 `engine-deps` 明确失败（这也正是 pydantic 导入延迟到 `install()` 内的原因）。

## 与其他文档的链接

- [Python 引擎分析运行时](engine-python-analysis-runtime.md)：本模块所属的运行时总览
- [协议入口与 doctor](engine-python-analysis-runtime-protocol-entry.md)：`entry.py` 顶层导入、协议流、`action_generate` 与 `_salvage`
- [增量检查点与受管状态](engine-python-analysis-runtime-incremental-checkpoint.md)：`fsoft_runtime.py`、`tree_coverage.py` 与增量续跑
- [索引面与阶段映射](engine-python-analysis-runtime-surface-and-stage-map.md)：`search_index.py`、`source_surface.py`、`stage_map.py`
- [LLM 与 OpenAI 桥](llm-and-openai-bridges.md)：桥侧衰减计数、400 熔断、429 不重试与备选切换
- [原生编排与调用入口](engine-invocation-and-native-runner-native-orchestration.md)：`native-run.js` 下发 `emptyStreakLimit` 与终态裁决
- [Node / Python 协议客户端](engine-invocation-and-native-runner-node-python-client.md)：`client.js::runEngine` 的协议读取与进程树管理
