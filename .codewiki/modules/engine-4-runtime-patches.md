---
title: 模型通道运行时补丁（空产出熔断）
type: module
source_files:
  - lib/engine/python/channel_breaker.py
tags: []
generated_by: fsoft-native
fsoft_page: CodeWiki_Generation_Engine_Pipeline/engine_4/engine_4_runtime_patches.md
---
# 模型通道运行时补丁（空产出熔断）

`engine_4_runtime_patches` 是编译引擎运行期的**插件侧补丁层**：在不改动第三方 FSoft Python 引擎源码的前提下，通过运行时 monkey-patch 包住「模型调用出口」，为整轮编译加上**空产出熔断**与**限流整轮判停**两道上游止血机制。本模块的核心实现只有一处：`lib/engine/python/channel_breaker.py` 中的进程级计数器 `ChannelBreaker` 与它的安装函数 `install()`。

> 说明：本模块所在页面的模块名为 `engine_4_runtime_patches`，与实际文件名 `channel_breaker.py` 并不一致；文档路径沿用给定的模块名，代码标识符保持原样。

---

## 1. 要解决的问题

上游模型可能返回 HTTP 200，但只给出 `usage` 与 `finish`，既没有正文也没有工具调用（「三空响应」）。此时 pydantic-ai 会把它当成「这一轮模型没说话」，按 `max_output_retries`（默认 3）**原地重试**，而且每次重试都重发全量 `message_history`（真机记录中单次请求 `inputTokens` 恒为 74,817，同一叶子连续 52 次请求）。

两个放大器把它变成额度黑洞：

| 放大器 | 位置 | 后果 |
| --- | --- | --- |
| `max_output_retries` 是 **per-run** 的 | pydantic-ai 重试策略 | 同一上游故障轮到每个叶子时各烧满一份预算，**跨叶子不共享** |
| 引擎中大量使用 `except Exception` | `updater/orchestrator.py`、上游 `leaf_agent.py` 与叶子循环 | 单个叶子失败只记一条 error 就继续下一个，同一故障被逐叶子重复燃烧；Step 6.1 还会对缺页再跑一遍 generate |

因此补丁的目标不是「让某次调用更健壮」，而是**在空产出压力达到阈值时当场终止整轮**，让已写好的文章照常落盘，把剩余预算留给下一轮。

---

## 2. 架构与组件关系

```mermaid
flowchart TD
    Entry["entry.py（顶层 import channel_breaker）"]
    Install["channel_breaker.install(empty_streak_limit)"]
    Breaker["ChannelBreaker（进程级单例）"]
    Factory["patched: create_fallback_models(config)"]
    Guarded["GuardedModel(WrapperModel)"]
    Usage["UsageModel（逐请求记账，照旧生效）"]
    Main["create_main_model(config)"]
    CallLlm["patched: call_llm(...)（聚类 / super-grouping 直连）"]
    Trip["ChannelBreakerTripped(BaseException)"]
    Gen["action_generate → 契约终态"]
    Bridge["llm-bridge.js（Node 侧 HTTP 桥）"]
    Upstream["上游模型服务"]

    Entry --> Install
    Install --> Breaker
    Install --> Factory
    Install --> CallLlm
    Factory --> Guarded
    Guarded --> Usage
    Usage --> Main
    Main -->|"HTTP /v1/chat/completions"| Bridge
    CallLlm -->|"同步 OpenAI 直连"| Bridge
    Bridge --> Upstream
    Guarded -->|"note(produced)"| Breaker
    CallLlm -->|"note(produced)"| Breaker
    Breaker -->|"到阈值 / 桥侧 400 / 429"| Trip
    Trip -->|"穿透 except Exception"| Gen
```

### 2.1 计数与熔断核心：`ChannelBreaker`

`ChannelBreaker` 是进程内**唯一**的计数器实例，由一个 `threading.Lock` 保护（`cluster_modules` 会用 `ThreadPoolExecutor` 并发跑多批 `call_llm`，计数与「检查-置位」必须原子）。

| 字段 | 含义 |
| --- | --- |
| `limit` | 空产出压力阈值，由 Node 侧下发；`0` 表示关闭熔断 |
| `streak` | 当前空产出压力（衰减计数） |
| `max_streak` | 本轮峰值压力，用于错误文案与诊断 |
| `tripped` | 熔断位；置位后所有入口立即判停 |
| `empty_total` / `call_total` | 累计空产出次数与累计调用次数 |

`note(produced)` 是唯一记账口：

- `produced = True` → `streak = max(0, streak - 1)`（**衰减**，不是清零）
- `produced = False` → `empty_total++`、`streak++`，刷新 `max_streak`；`streak >= limit` 且 `limit > 0` 时置熔断位并抛 `ChannelBreakerTripped`

**为什么用衰减而不是「有产出即清零」**：多个环节共享同一通道时，一部分调用坏了、其他叶子仍在正常写；清零语义会让健康流量不断把故障计数冲回 0，熔断永不触发（实测 A 连空 6 次、B 正常 6 次交替时 `max_streak` 只有 2）。衰减语义下，空产出与正常产出 1:1 交替时计数原地踏步，故障占比过半才持续上涨直到熔断；而通道真的恢复（持续有产出）时计数照样归零，不会把已好转的上游误判为故障。这与 Node 侧 `llm-bridge.js` 的 `noteOutcome` 完全同一语义。

### 2.2 异常类型：`ChannelBreakerTripped(BaseException)`

继承 `BaseException` 是**刻意**的：引擎中把所有失败吞成 no-op（「这页无需改动」）的位置写的都是 `except Exception`。只有非 `Exception` 才能穿过它们，抵达 `entry.py` 的 `action_generate`，由那里翻成契约终态。

### 2.3 模型调用出口的包装：`GuardedModel`

`install()` 之后，模型工厂返回 `GuardedModel(UsageModel(create_main_model(config), config.main_model))`：

- **包在 `UsageModel` 外层**而不是替换它 —— 逐请求记账必须照旧生效，本轮已花的 token 仍然进得了账本；
- 只覆盖非流式 `request`（引擎全部走 `agent.run()`，没有 `event_stream_handler` / `.iter()`）；
- 入口先查 `tripped`，已熔断则**一个 token 都不发给上游**（`note(False)` 会再次抛 `ChannelBreakerTripped`）；
- 捕获 `ModelHTTPError`：`provider_error_code == "empty_response_breaker"` 时把桥侧判定升级为本进程熔断；识别到真 429 限流时立即整轮判停；
- 成功时 `note(_produced(response))`。

`_produced(response)` 判定规则：只看产出型 `part_kind`（`text` / `tool-call` / `builtin-tool-call`），空字符串 `TextPart` 不算；**只吃 reasoning 的响应算空**——它既不能让引擎写文章，也已经计过费。用 `part_kind` 字符串而不是 `isinstance`，因为 part 类在 pydantic-ai 各版本间会改名/搬家，而 `part_kind` 是跨版本稳定的协议字段。

### 2.4 聚类直连通道：`guarded_call_llm`

聚类与 super-grouping 走裸 `call_llm`（同步 OpenAI 直连），不经过 `GuardedModel`。若不处理，桥侧 400 熔断会被当成普通 `BadRequestError` 包成 `engine-model`（且并发批次继续撞桥），聚类连续拿到空内容也只静默退化成目录兜底模块而不计熔断。因此 `install()` 同时替换 `llm_services.call_llm`：入口查 `tripped`，异常里从 `exc.code` / `exc.body` / `exc.body["error"]` 等形态提取 `code`（兼容 openai SDK 把 body 剥成内层的形式），在 `empty_response_breaker` 与 429 时 `trip()`，成功则 `note(bool(text and str(text).strip()))`。

---

## 3. 关键设计决策

| 决策 | 理由 |
| --- | --- |
| 计数点选在 `Model.request` | 只有在这里计数才**跨叶子共享**（进程内所有 `PydanticAIBackend` 共用一个 breaker）；能停在**第 N 次**而不是等 pydantic 重试到上限（N+1 次）再失败；熔断后后续调用在入口即抛，零成本 |
| 桥侧熔断回 **HTTP 400** | openai SDK 的 `_should_retry` 只对 408/409/429/`>=500` 重试，400 是它唯一不重试的 4xx；若用 503 会落进 `>=500` 被 SDK 重试，又被 pydantic 归成 `ModelUnavailableError` 命中 `fallback_on`，形成三重放大 |
| 不再包 `FallbackModel` | 上游实现为 `FallbackModel(main, fallback, fallback_on=(ModelAPIError, UnexpectedModelBehavior))`，而本插件恒把 `fallback_model` 设成 `main_model` —— 主模型重试到上限抛 `UnexpectedModelBehavior` 就会命中 `fallback_on`，切到**同一模型、同一条桥、同一个上游**再烧一遍，纯双倍成本 |
| 非同源 fallback **断言崩溃** | 真有第二个模型时它必须也被熔断层包住（否则熔断信息在 fallback 内部丢失），那是另一份设计；写成 `RuntimeError` 比写成永不执行的分支更诚实 |
| pydantic / openai 的 import 全在 `install()` 内 | 本模块被 `entry.py` **顶层**导入（其 `except` 子句需要稳定的异常类型），而 `entry.py` 的 doctor 动作专门诊断「依赖缺失/损坏」。顶层拉 pydantic-ai 会让「pydantic 装坏了」变成入口自身 `ImportError` 崩溃、Node 侧只拿到 `engine-crashed`，正好废掉 doctor 的意义 |
| 遍历 `sys.modules` 替换绑定 | `from X import f` 在导入时就复制了引用；`pydantic_ai_backend.py` 与 `agent_tools/generate_sub_module_documentations.py` 都这么导的，只改定义处调用点仍会走未熔断的旧函数 |
| 关掉 openai SDK 自带重试（`max_retries=0`） | SDK 默认 `max_retries=2`，收到 429 会自行 sleep 退避重试，与「无需等待 429」相悖。重试只由桥内负责（非 429 的可恢复错误）；429 由上层重新提交接力 |
| 找不到绑定即抛 `RuntimeError` | 引擎版本若改变模型工厂/`call_llm` 的导出方式，补丁会静默失效——宁可直接崩溃也不静默继续 |

### 3.1 配额错误与限流错误的区分

```mermaid
flowchart LR
    Err["上游失败（HTTP / code）"] --> Q{"code 属于 ACCOUNT_QUOTA / QUOTA ？"}
    Q -->|是| NoTrip["不判停：额度耗尽，重提只会白撞上游"]
    Q -->|否| R{"status_code == 429 或 code 为 RATE_LIMIT / 429 ？"}
    R -->|是| Trip["breaker.trip()：整轮判停，由 Node 侧自动重提接力"]
    R -->|否| Other["按普通异常抛给调用方"]
```

---

## 4. 安装流程

```mermaid
sequenceDiagram
    participant Entry as entry.py
    participant CB as channel_breaker.install
    participant Mods as sys.modules 中的绑定
    participant Backend as PydanticAIBackend
    participant Bridge as llm-bridge.js

    Entry->>CB: install(empty_streak_limit)
    CB->>CB: _disable_openai_sdk_retries()（setdefault max_retries=0）
    CB->>CB: breaker = ChannelBreaker(int(empty_streak_limit))
    CB->>Mods: 遍历 sys.modules，替换 create_fallback_models 的所有绑定
    Mods-->>CB: patched 模块名单（空则 RuntimeError）
    CB->>Mods: 遍历 sys.modules，替换 call_llm 的所有绑定
    Mods-->>CB: llm_patched 模块名单（空则 RuntimeError）
    CB-->>Entry: 返回本轮 breaker
    Entry->>Backend: 之后才实例化，模型对象由 patched 工厂构建
    Backend->>Bridge: 请求经 GuardedModel → UsageModel → create_main_model
```

**顺序约束**：`install()` 必须在任何 `PydanticAIBackend` 实例化**之前**调用 —— 模型对象在 `PydanticAIBackend.__init__` 里就由 `create_fallback_models` 建好，晚于此的 patch 对已建对象无效。

**阈值来源**：`empty_streak_limit` 由 Node 侧下发（与桥同一个配置项、同源同值），`0` = 关闭熔断。它**没有缺省值可退**：`native-run` 恒下发它（`none` 时也是 3），传不进来就是协议对不上，`int(None)` 当场抛错，而不是悄悄用一个与桥不同的阈值。

---

## 5. 与 Node 侧桥的契约

熔断是**双侧协同**的：桥（`lib/engine/llm-bridge.js::startLlmBridge`，属于 [engine_2](engine-2.md)）比引擎更早知道上游连续空返回，它在自己的 `stats.emptyStreak` 上按同一衰减语义计数，到阈值后不再转发上游，返回 HTTP 400 且 `error.code = "empty_response_breaker"`；引擎侧读到该 code 后把桥侧判定**升级成本进程熔断**，避免「把 400 当普通 APIError 逐叶子继续撞桥」。

| 契约项 | 桥侧（`llm-bridge.js`） | 引擎侧（`channel_breaker.py`） |
| --- | --- | --- |
| 阈值配置 | `emptyStreakLimit`（默认 3） | `empty_streak_limit`（同源下发，`0` 关闭） |
| 计数语义 | `noteOutcome`：有产出 `-1`（下限 0）、空产出 `+1` | `ChannelBreaker.note`：同一衰减语义 |
| 熔断信号 | HTTP 400 + `error.code = empty_response_breaker` | `BRIDGE_TRIP_CODE` 常量比对，命中即 `trip()` |
| 限流 | 429 不等待、不重试，立即判本次请求失败 | `_is_rate_limit_error` 命中即整轮判停，由上层重提接力 |
| 阻塞后行为 | 后续请求不再转发上游，`stats.rejectedAfterBreak++` | 后续调用入口即抛，不发任何 token |

---

## 6. 与其他模块的关系

- 上游调用链的入口与协议：[engine_4_entry_protocol.md](engine-4-entry-protocol.md)（`entry.py` 的 `main` / 请求分发）。
- 同层的输出校验与进程存活判定：[engine_4_output_validation.md](engine-4-output-validation.md)。
- 本模块所属的父级说明：[engine_4.md](engine-4.md)。
- 与桥、契约校验、阻塞项归一化的协同：[engine_2.md](engine-2.md)。
- 引擎整体架构：[CodeWiki_Generation_Engine_Pipeline.md](codewiki-generation-engine-pipeline.md)。
- 相关配置项（`batchProvider` / `batchModel` / `fallbackProvider` / `fallbackModel` / `nativeEngine` / 环境变量等）的声明与覆盖方式见 `cordis.patch.yml`；Python 依赖环境由 `tools/fsoft-engine/setup-env.sh` 建立（后者属 vendored FSoft 平台相关内容，见 [fsoft-engine_update_record_and_packaging.md](fsoft-engine-update-record-and-packaging.md)）。

---

## 7. 运维与诊断要点

- **熔断文案即诊断**：`ChannelBreakerTripped` 的 message 带 `max_streak`、`empty_total/call_total`（如「空产出压力达 N（累计 X/Y 次调用无正文、无工具调用）」）或桥侧判定来源，日志里可直接定位是引擎侧计数达阈还是桥侧先熔断。
- **桥侧 `stats()`** 提供 `emptyResponses`、`emptyStreak`、`emptyStreakMax`、`rejectedAfterBreak`、`tripped`、`upstreamErrors`、`rateLimitFailures` 等字段，与引擎计数互为对照。
- **`doctor` 仍可用**：由于依赖延迟导入，依赖缺失/损坏仍能被 `entry.py` 的 doctor 动作报告，而不是变成 `engine-crashed`。
- **阈值调优**：真机数据中正常任务最大连续空产出游程为 1，故障任务为 27 连续空返回，两者之间没有过渡带，因此阈值 3 既能不误伤正常任务，又能在故障第 4 次请求时停手。
