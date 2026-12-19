---
title: Python 运行时模型通道护栏（熔断与历史压缩）
type: module
source_files:
  - lib/engine/python/channel_breaker.py
  - lib/engine/python/history_compaction.py
tags: []
generated_by: fsoft-native
fsoft_page: engine_runtime_and_platform_foundation/engine_python_runtime/engine_python_runtime_model_guard.md
---
# Python 运行时模型通道护栏（熔断与历史压缩）

本模块属于原生引擎 Python 运行时的一部分，负责两件与「模型调用成本和安全」直接相关的事：

1. **模型通道空产出熔断**（`lib/engine/python/channel_breaker.py`）：当上游模型持续返回「200 但无正文、无工具调用」的空响应时，在进程级计数并提前终止整轮编译，避免重试预算在每个叶子上被反复烧掉。
2. **历史压缩**（`lib/engine/python/history_compaction.py`）：把 agentic 循环中早期的「整篇文件读」替换为占位符，降低每一轮请求的输入 token，同时保护开头的 system 提示与任务定义不被裁掉。

两者都被 `entry.py` 的 `action_generate` 在**创建任何 `PydanticAIBackend` 之前**通过同一个 `install(...)` 调用装上，并且都作用在「所有叶子、所有通道共用的模型调用出口」。相邻的入口协议、阶段映射见 [入口协议与阶段映射](engine-python-runtime-entry-protocol.md)，并行适配见 [并行运行时适配](engine-python-runtime-parallel-adapters.md)，桥侧的对称熔断见 [引擎 LLM 桥](engine-llm-bridges.md)。

---

## 1. 要解决的问题

### 1.1 空产出是「额度黑洞」

上游返回 200、却只给 `usage + finish`（无正文、无工具调用）时，pydantic-ai 会把它当成「这一轮模型没说话」，按 `max_output_retries`（默认 3）原地重试，每次都带全量 `message_history`。真机记录（`job-mw80h05t-2`）中：

- `#107–#158`：同一叶子连续 52 次请求，`inputTokens` 恒为 74,817；
- `#159–#185`：27 次空产出分散在多个叶子上。

两个放大器让单次故障演变成整轮浪费：

| 放大器 | 位置 | 后果 |
| --- | --- | --- |
| `max_output_retries` 是 per-run 的 | pydantic-ai 每次 `agent.run()` | 同一故障轮到每个叶子时各烧满一份预算（3 次请求 + 每次约 7 万输入 token），跨叶子不共享 |
| 大量 `except Exception` | `orchestrator.py:425-427`、`leaf_agent.py:140-145`、`full_parallel_runtime.py::_run_module`、`fsoft_runtime.py:220-222` | 叶子失败只记一条 error 就继续下一个，同一故障被逐叶子重烧；`orchestrator.py:432-438` 的 Step 6.1 还会对缺页再跑一遍 generate |

### 1.2 历史里堆满「已经读过的整篇文档」

真机 `job-mw8s9um1-4`（单次增量编译）记录：110 次模型请求共 1,039 万输入 token，其中 65.7% 是工具返回的整篇文件内容。模型在 `#2–#7` 把 16 篇文档整篇读进历史，之后每条请求都把全部 16 篇重发一遍，一直背到 `#110`。这是上游 prompt（WRITE_SET 只给页面路径不给内容）与 pydantic-ai「默认保留完整历史」叠加的结果，不是故障。

---

## 2. 架构与组件关系

```mermaid
flowchart TB
    Entry["entry.py action_generate"]
    Install["channel_breaker.install"]
    Breaker["ChannelBreaker<br/>进程级计数"]
    Guarded["GuardedModel WrapperModel"]
    Compact["history_compaction.compact_messages"]
    Usage["UsageModel 逐请求记账"]
    Main["create_main_model 上游模型"]
    Bridge["llm-bridge.js 桥侧熔断"]
    Upstream["模型上游"]

    Entry -->|"建 adapter 之前"| Install
    Install --> Breaker
    Install -->|"替换 create_fallback_models"| Guarded
    Guarded --> Compact
    Guarded --> Usage
    Usage --> Main
    Main --> Bridge
    Bridge --> Upstream
    Bridge -.->|"400 empty_response_breaker"| Guarded
    Entry -.->|"except ChannelBreakerTripped"| Salvage["_salvage partial 交付"]
```

设计要点：

- **选择 `Model.request` 作为计数点**：它是所有 agent 调用的公共出口。在这里计数才能跨叶子共享（进程内所有 `PydanticAIBackend` 共用同一个 breaker）；并且能停在**第 N 次**，而不是等 pydantic 重试到上限（N+1 次）再失败；熔断后每个后续调用在入口即抛，不再向上游发一个 token。
- **熔断与桥双向联动**：桥（`lib/engine/llm-bridge.js`）更早看到连续空返回，达到阈值后返回 HTTP 400 且 `error.code = empty_response_breaker`；引擎侧 `GuardedModel.request` 捕获 `ModelHTTPError` 并识别该 code，把桥侧熔断升级为本进程熔断。
- **降级语义而非清零语义**：空产出 +1、有产出 -1（下限 0）。这样并行写作时一个坏叶子的计数不会被其他健康叶子的产出冲回 0。

---

## 3. 核心组件：ChannelBreaker

### 3.1 关键常量与异常

| 名称 | 值 / 类型 | 说明 |
| --- | --- | --- |
| `BRIDGE_TRIP_CODE` | `"empty_response_breaker"` | 桥侧熔断时回的 `error.code`，与 `lib/engine/llm-bridge.js` 同一契约 |
| `_PRODUCING_KINDS` | `frozenset({"text", "tool-call", "builtin-tool-call"})` | 产出型 part 的 `part_kind`；用字符串而非 `isinstance`，因为 part 类在 pydantic-ai 各版本间会改名/搬家，`part_kind` 才是跨版本稳定的协议字段 |
| `ChannelBreakerTripped` | `BaseException` 子类 | 整轮终止信号。**刻意不继承 `Exception`**：引擎里把失败吞成 no-op 的位置写的都是 `except Exception`，只有非 `Exception` 才能穿过它们到达 `entry.py` 的 `action_generate` |

HTTP 状态选 **400 而不是 503** 的原因：openai SDK 的 `_should_retry`（`_base_client.py:843-863`）只对 408/409/429/>=500 返回 `True`，400 是它唯一不重试的 4xx。503 落在 `>=500` 会被 SDK 重试，又被 pydantic 归成 `ModelUnavailableError` 命中 `fallback_on` —— 形成「SDK 重试 + fallback + 空产出重试」的三重放大。

### 3.2 状态机

```mermaid
stateDiagram-v2
    [*] --> Normal: install(limit, compaction_keep)
    Normal --> Normal: note(produced=True) 计数衰减
    Normal --> Normal: note(produced=False) streak 自增
    Normal --> Tripped: streak >= limit 且 limit > 0
    Normal --> Normal: 桥返回 400 empty_response_breaker<br/>trip(reason)
    Tripped --> Tripped: 后续 note()/request() 入口即抛
```

`ChannelBreaker` 的字段：

| 字段 | 含义 |
| --- | --- |
| `limit` | 熔断阈值，由 Node 侧下发；`0` 表示关闭熔断 |
| `streak` | 当前空产出压力值 |
| `max_streak` | 压力峰值，进入熔断原因文案与终态说明 |
| `tripped` | 熔断位 |
| `empty_total` / `call_total` | 累计空产出数 / 累计调用数，进入熔断原因文案 |
| `compacted_blocks` | 历史压缩累计替换块数，通过 `note_compaction(blocks)` 累加，供面板显示「省了多少」 |

`note(produced)` 的行为：

1. 若 `tripped` 已置位，直接抛 `ChannelBreakerTripped`（本轮不再向上游发请求）；
2. `call_total += 1`；
3. `produced=True`：`streak = max(0, streak - 1)` 后返回；
4. `produced=False`：`empty_total += 1`、`streak += 1`，更新 `max_streak`，当 `limit > 0 且 streak >= limit` 时调用 `trip(...)` 置位并抛异常。

> 为什么不用「有产出即清零」：实测中 A 连空 6 次、B 正常 6 次交替时，清零语义下的 `max_streak` 只有 2，熔断永不触发。衰减语义下 1:1 交替时计数原地踏步，故障占比过半才持续上涨；通道真恢复（持续有产出）时计数照样归零。

`_produced(response)` 判定「这一轮模型是否真的产出了东西」：遍历 `response.parts`，命中 `_PRODUCING_KINDS` 即为产出；但 `part_kind == "text"` 且 `content` 为空字符串的 `TextPart` 不算产出（pydantic 自己也判成无输出）。只吃 reasoning 的响应算空——它既不能写文章，也已经计费。

### 3.3 install()：运行时补丁

`install(empty_streak_limit, compaction_keep=3) -> ChannelBreaker` 必须在任何 `PydanticAIBackend` 实例化**之前**调用，因为模型对象在 `PydanticAIBackend.__init__`（`pydantic_ai_backend.py:67`）里就由 `create_fallback_models` 建好，晚于此时的 patch 对已建对象无效。

**为什么 pydantic 的 import 全在 `install()` 里**：本模块被 `entry.py` **顶层**导入（它的 `except` 子句需要一个稳定的异常类型），而 `entry.py` 的 `doctor` 动作专门诊断「依赖缺失/损坏」。顶层拉 pydantic-ai 会让「pydantic 装坏了」变成入口自己 `ImportError` 崩溃、Node 侧只能拿到 `engine-crashed`，正好废掉 doctor 的意义。环境闭合由 [构建与环境配置](build-and-config.md) 中的 `tools/fsoft-engine/setup-env.sh` 保证。

`install()` 内部依赖：

```python
from pydantic_ai.exceptions import ModelHTTPError
from pydantic_ai.models.wrapper import WrapperModel
from codewiki.src.be import llm_services
from codewiki.src.be.api_usage import UsageModel
from codewiki.src.be.llm_services import create_main_model
from history_compaction import compact_messages
```

`limit = int(empty_streak_limit)` 没有缺省值可退：`native-run` 恒下发它（none 时也是 3），传不进来就是协议对不上，这里让 `int(None)` 当场抛，而不是悄悄用一个和桥不同的阈值。

#### GuardedModel

`GuardedModel(WrapperModel)` 包在 `UsageModel` **外层而不是替换它**：逐请求记账（`api_usage.py` 的 `UsageModel`）必须照旧生效，本轮已花的 token 仍进得了账本。只覆盖非流式路径——引擎全部走 `agent.run()`，pydantic 只在有事件流消费者时才改走 `request_stream`，而引擎没有任何 `event_stream_handler` / `.iter()`。

```mermaid
sequenceDiagram
    participant Agent as pydantic-ai agent
    participant G as GuardedModel.request
    participant B as ChannelBreaker
    participant C as compact_messages
    participant U as UsageModel
    participant Bridge as llm-bridge.js

    Agent->>G: request(messages, settings, params)
    alt breaker.tripped
        G->>B: note(False)
        B-->>Agent: raise ChannelBreakerTripped
    else 正常路径
        opt compaction_keep >= 0
            G->>C: compact_messages(messages, keep)
            C-->>G: (新消息列表, dropped)
            G->>B: note_compaction(dropped)
        end
        G->>U: wrapped.request(...)
        U->>Bridge: HTTP /v1/chat/completions
        alt 桥已熔断
            Bridge-->>U: 400 empty_response_breaker
            U-->>G: ModelHTTPError
            G->>B: trip(桥侧判定原因)
            B-->>Agent: raise ChannelBreakerTripped
        else 正常返回
            Bridge-->>U: 200 + chunks
            U-->>G: response
            G->>B: note(_produced(response))
            G-->>Agent: response
        end
    end
```

#### factory(config)：去掉同源 fallback

`factory` 替换 `codewiki.src.be.llm_services.create_fallback_models`：

- **不再包 `FallbackModel`**。上游实现是 `FallbackModel(main, fallback, fallback_on=(ModelAPIError, UnexpectedModelBehavior))`，而插件恒把 `fallback_model` 设成 `main_model`（见 `entry.py::_model_config`）——主模型空响应重试到上限抛 `UnexpectedModelBehavior`，命中 `fallback_on`，于是切到**同一个模型、同一条桥、同一个上游**再烧一遍，零容错意义、纯双倍成本。
- 非同源 fallback 断言掉而不是随手支持：`if config.fallback_model != config.main_model: raise RuntimeError(...)`。真有第二个模型时它必须也被熔断层包住，那是另一份设计；当前恒同源，写成崩溃比写成一条永不执行的分支诚实。
- 返回 `GuardedModel(UsageModel(create_main_model(config), config.main_model))`。

#### 全量替换 `sys.modules` 中的绑定

`from X import f` 在导入时就复制了引用（`pydantic_ai_backend.py:30` 与 `agent_tools/generate_sub_module_documentations.py:10` 都这么导），只改定义处会让这些调用点继续走未熔断的旧函数。`install()` 遍历 `list(sys.modules.values())`，把所有持有原函数对象的模块的 `create_fallback_models` 一起换成 `factory`；若一个都没找到则抛 `RuntimeError`，拒绝静默继续。

---

## 4. 核心组件：历史压缩

### 4.1 裁切策略的来源

策略组合了三个成熟项目的实证：

| 项目 | 策略 | 本模块借鉴 |
| --- | --- | --- |
| SWE-agent | `LastNObservations`（论文默认 n=5），旧 observation 换成 `Old environment output: (n lines omitted)` | 主体策略；同样是「读文件→改→再读」循环 |
| Claude Code | 第一级压缩清掉旧工具结果、只留最近 5 个，占位符带行数 | 占位符带行数 |
| OpenHands | `keep_first`：保护开头 system 与任务定义，永不压缩 | 保护开头 |

**缓存顾虑在本项目不成立**：SWE-agent 警告裁剪会破坏 prompt cache（历史每轮都变 → 缓存全失效）。但上游给消息加的 `cache_control` 标记在桥的 `contentToBlocks`（`lib/engine/openai-bridge.js:35-48`）里只取 `type === 'text'`，标记被丢弃；110 次请求零缓存命中（会话记录 `cachedTokens` 全为空）。

### 4.2 裁什么、不裁什么

只裁**整篇读**（`str_replace_editor` 的 `view` 不带 `view_range`，返回整篇 `cat -n`）。行段读（带 `view_range`）是模型的精准定位手段，裁掉会让它失去工作依据——真机 46 次行段读 vs 24 次整篇读，前者才是它实际依赖的。16 篇被整篇读入的文档里，10 篇读入后再未被任何 `view_range` 访问，纯占历史。

关键常量：

| 常量 | 值 | 说明 |
| --- | --- | --- |
| `_FULL_READ` | `re.compile(r"Here's the result of running \`cat -n\` on ([^:\n]+):")` | 识别整篇读返回形态 |
| `_LINE_NO` | `re.compile(r"^\s*(\d+)\t", re.MULTILINE)` | 匹配 `cat -n` 输出的行号，用于计数 |
| `_MIN_LINES` | `80` | 判据是**行数**不是字符数：中文行短（200 行约 2900 字符），按字符数卡阈值会漏掉中文页面；行段读通常 100 行以内，按行数能干净分开 |
| `_PROTECTED_PREFIX` | `2` | 开头 2 个 `ModelRequest` 不参与压缩：第 0 个 system 提示、第 1 个任务定义（WRITE_SET / CHANGE_REPORT） |

### 4.3 组件与数据流

```mermaid
flowchart LR
    Msg["messages: list[ModelRequest|ModelResponse]"] --> Scan["扫描 i >= 2 的 ModelRequest.parts"]
    Scan --> IsFull{"_is_full_read(part)?"}
    IsFull -->|"否"| Keep["保留原 part"]
    IsFull -->|"是 ToolReturnPart 且 content 为 str<br/>匹配 _FULL_READ 且行数 >= 80"| Pos["记录 (i, j)"]
    Pos --> Pick["keep_from = max(0, len(positions) - keep_recent)<br/>drop = positions[:keep_from]"]
    Pick --> Replace["dataclasses.replace(part, content=_placeholder(part))"]
    Replace --> Out["(新消息列表, 被替换块数)"]
    Keep --> Out
```

- `_is_full_read(part)`：仅当 `part` 是 `ToolReturnPart`、`content` 是 `str`、匹配 `_FULL_READ` 且 `_line_count(content) >= _MIN_LINES` 时返回 `True`。
- `_placeholder(part)`：生成形如 `Old environment output for <page>: (<lines> lines omitted). Use str_replace_editor with command=view and view_range to re-read the specific lines you need; do not view the whole file again.` 的占位符，其中 `page` 从 `_FULL_READ` 的捕获组取，`lines` 由 `_line_count` 统计。
- `compact_messages(messages, keep_recent)`：先定位所有整篇读的 `(消息索引, part 索引)`，再「从后往前保留」最近 `keep_recent` 次；`keep_recent=0` 全部替换；无整篇读或无需替换时原样返回 `(messages, 0)`。返回的新列表通过 `ModelRequest(parts=new_parts, timestamp=..., instructions=..., run_id=...)` 重建。
- `_replace_content` 用 `dataclasses.replace` 保持 `ToolReturnPart` 其余字段不变。

> **不修改原始消息对象**：pydantic-ai 的 `message_history` 在本次 run 之后还要继续用（下一次 run 带完整历史），原地改会让「压缩」变成「永久丢失」。压缩只作用于本次请求传给上游的消息列表。

### 4.4 压缩在何处生效

压缩在 `GuardedModel.request` 中、`wrapped.request` 之前执行，`compaction_keep >= 0` 时启用（负数关闭）。每次替换的块数通过 `breaker.note_compaction(dropped)` 累加到 `compacted_blocks`。阈值由 Node 侧下发字段 `historyCompactionKeep` 控制，缺省 3，与插件 `Config` 默认值一致。

---

## 5. 与入口、桥的集成

### 5.1 安装时机与参数来源

`entry.py::action_generate` 在导入 `CLIDocumentationGenerator` 之后、创建 adapter 之前调用：

```python
install_channel_breaker(
    payload["emptyStreakLimit"],
    payload.get("historyCompactionKeep", 3),
)
```

- `emptyStreakLimit` 用**下标**取值：熔断阈值两侧必须同源同值，缺了就是协议对不上，当场 `KeyError` 比悄悄用另一个值诚实。
- `historyCompactionKeep` 用 `get`：它是新增下发字段，宿主热重载时可能出现「旧 Node 下发 + 新 Python 接收」的窗口，下标取值会让每轮编译都以 `KeyError` 失败，代价远大于「用默认值 3 跑一轮」。

阈值由 Node 侧（`Config` → `native-run` → 桥与 Python 入口）同源下发；配置项见 [构建与环境配置](build-and-config.md)。桥侧的对称实现（`stats.emptyStreak`、`noteOutcome`、400 拒绝）见 [引擎 LLM 桥](engine-llm-bridges.md)；进程启动与协议读写的时序见 [引擎执行与客户端](engine-runtime-execution.md)。

### 5.2 熔断终态的收口

`ChannelBreakerTripped` 是 `BaseException`，**不会**被 `action_generate` 里的 `except Exception` 捕获，必须显式收口：

```mermaid
flowchart TD
    A["GuardedModel / bridge 抛 ChannelBreakerTripped"] --> B["action_generate except ChannelBreakerTripped"]
    B --> C{"docs_dir 已写篇数 > 0?"}
    C -->|"否"| D["failure(engine-model, ..., usage)"]
    C -->|"是"| E["_salvage(kind=model-channel-tripped)"]
    E --> F["outcome=partial, error.code=engine-model"]
    F --> G["读取 _usage_of_ledger(adapter) 补真实用量"]
    F --> H["读取 updateOutcome 供基线推进判定"]
```

- `_salvage` 把已写文章降为 `partial` 交付而不是整轮 `failed`：原生引擎一轮动辄几十上百分钟，失败点多在阶段 3 中途；`failed` 会让上层短路、不留存原始树与受管状态，下一轮增量退回全量、再撞同一堵墙。一篇都没写时仍是 `failed`。
- `blocker.kind = "model-channel-tripped"`，与崩溃区分——前者要检查模型通道/额度，后者要查引擎。
- **用量补全**：`adapter.generate()` 的 `_finish_usage` 在 `except Exception` 分支里，`BaseException` 走不到；`_usage_of_ledger(adapter)` 直接读 `_usage_ledger.summary()["totals"]`，映射 `input_tokens/output_tokens/cache_read_tokens/requests`。账本为 `None`（熔断发生在后端初始化、早于账本挂载）时返回全 0，且绝不在此二次抛异常。

### 5.3 与 doctor 的关系

`entry.py` 顶层只导入本模块稳定的异常类型与 `install` 符号，pydantic-ai 的 import 延迟到 `install()` 内。因此 `doctor` 动作能在依赖缺失/损坏的环境里正常返回可机读的 `engine-deps` 失败（见 [引擎运行时状态](engine-runtime-state.md)），而不是让入口在 import 阶段崩溃。

---

## 6. 端到端流程

```mermaid
flowchart TD
    S["runEngine 下发 payload<br/>emptyStreakLimit / historyCompactionKeep"] --> E["entry.action_generate"]
    E --> I["channel_breaker.install<br/>替换 create_fallback_models"]
    I --> A["创建 adapter / CLIDocumentationGenerator"]
    A --> G["agent 循环：每轮请求经 GuardedModel.request"]
    G --> H{"本轮产出正文或工具调用?"}
    H -->|"有"| OK["streak 衰减, 文章落盘"]
    H -->|"无"| INC["streak 自增, empty_total 自增"]
    INC --> T{"streak >= limit?"}
    T -->|"否"| G
    T -->|"是"| TRIP["trip(): 置位 + 抛 ChannelBreakerTripped"]
    TRIP --> R["_salvage: partial + usage + updateOutcome"]
    OK --> DONE["done / partial（按缺页与账本失败）"]
    R --> OUT["emit_result → Node 协议读取 → job 终态"]
    DONE --> OUT
```

同时，桥侧在更早一层独立计数：每次上游流结束且无产出型 chunk 时 `noteOutcome(false)`，达到阈值即拒绝后续请求（HTTP 400，`error.code = empty_response_breaker`）并计入 `stats.rejectedAfterBreak`。引擎侧识别该错误码后把桥侧熔断升级为本进程熔断，两侧共用同一衰减语义与同源阈值。

---

## 7. 设计取舍速查

| 取舍 | 选择 | 理由 |
| --- | --- | --- |
| 熔断计数位置 | `Model.request` | 跨叶子共享、更早止血、熔断后零成本 |
| 异常基类 | `BaseException` | 穿过引擎里大量 `except Exception` 的吞错点 |
| 空产出语义 | 衰减（+1 / -1）而非清零 | 并行写入时健康流量不会冲掉故障计数 |
| 熔断后 HTTP 状态 | 400 而非 503 | 唯一不触发 SDK 重试与 fallback 的 4xx |
| fallback | 不去包同源 `FallbackModel` | 同源 fallback 是双倍烧钱；非同源直接断言拒绝 |
| 历史压缩判据 | 行数 >= 80 而非字符数 | 中文行短，字符阈值会漏判 |
| 压缩对象 | 仅整篇读，保护开头 2 个请求 | 保住模型精确定位的依据与任务定义 |
| 消息处理 | 重建而非原地修改 | `message_history` 后续 run 还要用 |
| pydantic import | 放在 `install()` 内 | 保住 `doctor` 对依赖损坏的诊断能力 |
| 参数取值 | 阈值用下标、压缩数用 get | 协议错配即时暴露；新增字段容忍热重载窗口 |

---

## 8. 相关文档

- [Python 运行时总览](engine-python-runtime.md)
- [入口协议与阶段映射](engine-python-runtime-entry-protocol.md)
- [并行运行时适配](engine-python-runtime-parallel-adapters.md)
- [源码分析面](engine-python-runtime-source-surface.md)
- [引擎 LLM 桥](engine-llm-bridges.md)
- [引擎执行与客户端](engine-runtime-execution.md)
- [引擎运行时状态](engine-runtime-state.md)
- [构建与环境配置](build-and-config.md)
