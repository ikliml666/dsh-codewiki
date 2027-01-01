"""模型通道空产出熔断（插件侧运行时补丁，不改第三方源码）。

## 要解决的问题

上游模型返回 200、却只给 usage + finish（无正文、无工具调用）时，pydantic-ai 会把它
当成「这一轮模型没说话」并按 ``max_output_retries``（默认 3）原地重试，每次重试都带
全量 message_history。真机 job-mw80h05t-2 的 #107–#158 是同一叶子连续 52 次请求、
inputTokens 恒为 74,817；#159–#185 是 27 次三空响应分散在多个叶子上。

两个放大器让这件事变成额度黑洞：

1. ``max_output_retries`` 是 **per-run** 的。同一上游故障轮到每个叶子，各烧满一份
   重试预算（3 次请求 + 每次 7 万输入 token），跨叶子不共享。
2. 引擎里到处是 ``except Exception``：``updater/orchestrator.py:425-427``、
   上游 ``leaf_agent.py:140-145`` 与 ``orchestrator.py`` 的叶子循环。一个叶子失败只记一条 error 就继续下一个，
   于是同一故障被逐叶子重新烧一遍；``orchestrator.py:432-438`` 的 Step 6.1 还会对缺页
   再跑一遍 generate。

## 做法

在**所有 agent 调用的公共出口**——``Model.request``——数空产出：连续 N 次即置熔断位并
当场抛 :class:`ChannelBreakerTripped`。选这个位置而不是桥或 agent 循环，理由是：

* 计数在这里才跨叶子共享（进程内所有 ``PydanticAIBackend`` 共用同一个 breaker）；
* 停在**第 N 次**，而不是等 pydantic 重试到上限（N+1 次）再失败——止血更早；
* 熔断后每个后续调用在入口即抛，一分钱不花。

``ChannelBreakerTripped`` 必须是 ``BaseException`` 子类而不是 ``Exception``：上面那些
``except Exception`` 会把普通异常吞成「这页无需改动」，整轮照样报 done。只有非 Exception
才能穿过它们到达 ``entry.py`` 的 ``action_generate``，由那里翻成契约终态。

## 为什么 pydantic 的 import 全在 install() 里

本模块被 ``entry.py`` **顶层**导入（它的 except 子句需要一个稳定的异常类型），而
``entry.py`` 的 doctor 动作专门用来诊断「依赖缺失/损坏」的环境。顶层拉 pydantic-ai
会让「pydantic 装坏了」变成入口自己 ImportError 崩溃、Node 侧只能拿到 engine-crashed，
正好废掉 doctor 存在的意义。
"""

from __future__ import annotations

import contextlib
import contextvars
import sys
import threading

# 桥在熔断时回的 error.code（lib/engine/llm-bridge.js 的同一个契约）。
# HTTP 状态选 400 而不是 503：openai SDK 的 ``_should_retry`` 只对 408/409/429/>=500
# 返回 True（_base_client.py:843-863），400 是它唯一不重试的 4xx。503 落进 >=500 会被
# SDK 重试，又被 pydantic 归成 ModelUnavailableError 命中 fallback_on —— 三重放大。
BRIDGE_TRIP_CODE = "empty_response_breaker"

# 429 限流类失败：桥收到后立即判本次请求失败（不等待冷却、不重试），这里也要把整轮
# 判停——否则引擎里每个叶子会各自再撞一次 429。上层 Node 侧会自动重提任务接力。
# ACCOUNT_QUOTA/QUOTA（额度耗尽）不算：它也映射为 HTTP 429，但重提只会白撞上游。
_QUOTA_CODES = frozenset({"ACCOUNT_QUOTA", "QUOTA"})
_RATE_LIMIT_CODES = frozenset({"RATE_LIMIT", "429"})


def _is_rate_limit_error(status_code, code) -> bool:
    code = str(code or "")
    if code in _QUOTA_CODES:
        return False
    return status_code == 429 or code in _RATE_LIMIT_CODES


def _disable_openai_sdk_retries():
    """openai SDK 默认 max_retries=2，收到 429 会自行 sleep 退避重试——与「无需等待 429」
    相悖。包一层构造默认值把它关掉；重试由桥内（非 429 的可恢复错误）负责，429 由上层
    重新提交接力负责。调用方显式传了 max_retries 就不动。
    """
    import openai

    for cls in (openai.OpenAI, openai.AsyncOpenAI):
        orig = cls.__init__
        if getattr(orig, "_codewiki_no_sdk_retry", False):
            continue

        def init(self, *args, _orig=orig, **kwargs):
            kwargs.setdefault("max_retries", 0)
            _orig(self, *args, **kwargs)

        init._codewiki_no_sdk_retry = True
        cls.__init__ = init

# 产出型 part 的 part_kind。用字符串而不是 isinstance：part 类在 pydantic-ai 各版本间
# 会改名/搬家（``NativeToolCallPart`` 就换过层），part_kind 是跨版本稳定的协议字段。
_PRODUCING_KINDS = frozenset({"text", "tool-call", "builtin-tool-call"})


class ChannelBreakerTripped(BaseException):
    """整轮终止信号：模型通道连续空产出已达阈值、桥侧熔断或上游真 429 限流。

    继承 ``BaseException`` 是刻意的，见模块 docstring：引擎里把所有失败吞成 no-op 的
    位置写的都是 ``except Exception``。
    """


# 每次 LeafAgentRunner.run 的独立作用域键：增量路径上游不设 api_usage._CONTEXT，
# 若按字符串名做键会让所有增量叶子共用 __default__ 连坐，或把同名页在后续补写阶段永久封死。
_RUN_SCOPE: contextvars.ContextVar[object | None] = contextvars.ContextVar("dsh_leaf_run_scope", default=None)


@contextlib.contextmanager
def leaf_run_scope():
    obj = object()
    token = _RUN_SCOPE.set(obj)
    try:
        yield obj
    finally:
        _RUN_SCOPE.reset(token)


def _current_target_label() -> str:
    try:
        from codewiki.src.be.api_usage import _CONTEXT as _API_CTX
        ctx = _API_CTX.get()
        if ctx is not None and getattr(ctx, "target", ""):
            return str(ctx.target)
    except Exception:
        pass
    return "当前叶子"


def _current_scope():
    scope = _RUN_SCOPE.get()
    if scope is not None:
        return scope
    try:
        from codewiki.src.be.api_usage import _CONTEXT as _API_CTX
        ctx = _API_CTX.get()
        if ctx is not None and getattr(ctx, "target", ""):
            return ("target", str(ctx.target))
    except Exception:
        pass
    # 非 LeafAgentRunner 且无 track_usage 上下文的单次调用：给当前 ContextVar 槽位绑定独立对象，
    # 不跨独立协程共享默认字符串键。
    token = _RUN_SCOPE.set(object())
    return _RUN_SCOPE.get()


class LeafLoopTripped(Exception):
    """单个叶子/模块工具循环卡死信号：只终止当前目标，不连坐其他健康叶子。

    普通 ``Exception`` 子类：上游全量（``documentation_generator.py`` 单模块失败不中止整轮）、
    增量叶子循环与补写循环的 ``except Exception`` 会接住它、记录该页失败并继续后续叶子。
    """


def _produced(response) -> bool:
    """这一轮模型是否真的产出了东西（正文或工具调用）。

    只吃 reasoning 的响应算空：它既不能让引擎写文章，也已经计过费，正是要熔断的那种。
    """
    for part in response.parts:
        if part.part_kind in _PRODUCING_KINDS:
            # 空字符串的 TextPart 不携带任何文本，pydantic 自己也把它判成「无输出」。
            if part.part_kind == "text" and not part.content:
                continue
            return True
    return False


class ChannelBreaker:
    """进程级空产出压力计数。空产出 +1，有产出 -1（下限 0），到阈值即熔断。

    为什么不是「有产出即清零」：多个环节共享通道时部分调用坏掉、
    其他叶子还在正常写，健康流量会不断把故障叶子的空产出计数冲回 0，熔断永远不
    触发——实测 A 连空 6 次、B 正常 6 次交替时 max_streak 只有 2。衰减语义下，
    空产出与正常产出 1:1 交替时计数原地踏步，故障占比过半就持续上涨直到熔断；
    而通道真的恢复（持续有产出）时计数照样归零，不会把已经好转的上游误判成故障。
    """

    def __init__(self, limit: int):
        self.limit = limit
        self.streak = 0
        self.max_streak = 0
        self.tripped = False
        self.empty_total = 0
        # 每个 agent run 目标（leaf/page 名）最近一次工具调用签名与连续重复次数。
        self._tool_sigs = {}
        # 已因工具循环卡死局部中止的作用域 -> 中止原因（作用域为 object 或 ("target", name)，不影响全局 tripped）。
        self.stopped_targets = {}
        self.call_total = 0
        # cluster_modules 用 ThreadPoolExecutor 并发跑多批次 call_llm，计数与熔断检查-置位必须原子。
        self._lock = threading.Lock()

    def note_tools(self, response) -> None:
        """检测同一叶子执行内连续重复同一组工具调用的死循环。

        真机 job-myb5edss-0：模型 630 次请求 100% 带工具调用、输出恒 ~35 token、
        输入卡在 2.4–3 万 token 反复重读，空产出熔断永远看不到空响应、无法拦截。
        同一作用域连续 6 次发出完全相同的工具调用（工具名+参数）即局部中止该叶子。
        """
        import json as _json
        target = _current_scope()
        calls = []
        for part in getattr(response, "parts", ()):
            if getattr(part, "part_kind", None) in ("tool-call", "builtin-tool-call"):
                args = getattr(part, "args", None)
                if not isinstance(args, str):
                    try:
                        args = _json.dumps(args, sort_keys=True, ensure_ascii=False, default=str)
                    except Exception:
                        args = str(args)
                calls.append((str(getattr(part, "tool_name", "")), args or ""))
        if not calls:
            # 纯文本回复（收尾）不属于工具重读循环，清掉该 target 的重复计数
            with self._lock:
                self._tool_sigs.pop(target, None)
            return
        import json as _json2
        sig = tuple(sorted(calls))
        # 写入动作：str_replace_editor 的 create/str_replace/insert/undo_edit（view 不算写入）；
        # generate_sub_module_documentation 会把子模块写入委派给子 agent，同样属于写推进。
        def _is_write_call(name: str, args_str: str) -> bool:
            if name == "generate_sub_module_documentation":
                return True
            if name != "str_replace_editor":
                return False
            try:
                cmd = (_json2.loads(args_str) or {}).get("command")
            except Exception:
                return False
            return cmd in ("create", "str_replace", "insert", "undo_edit")

        has_write = any(_is_write_call(n, a) for n, a in calls)
        trip_reason = None
        with self._lock:
            if self.tripped or target in self.stopped_targets:
                return
            last_sig, cnt, ro_streak = self._tool_sigs.get(target, (None, 0, 0))
            cnt = cnt + 1 if last_sig == sig else 1
            ro_streak = 0 if has_write else ro_streak + 1
            self._tool_sigs[target] = (sig, cnt, ro_streak)
            label = target[1] if isinstance(target, tuple) else _current_target_label()
            if cnt >= 6:
                names = sorted({n for n, _ in calls})
                trip_reason = (
                    f"检测到重复工具调用死循环：{label} 连续 {cnt} 次发出完全相同的工具调用 {names}，"
                    f"仅中止该叶子，其余叶子继续"
                )
            elif ro_streak >= 40:
                trip_reason = (
                    f"检测到只读不写空转：{label} 已连续 {ro_streak} 轮模型响应只调读取类工具、没有任何写文件动作，"
                    f"仅中止该叶子，其余叶子继续"
                )
            if trip_reason is not None:
                self.stopped_targets[target] = trip_reason
        if trip_reason is not None:
            raise LeafLoopTripped(trip_reason)

    def trip(self, reason: str):
        """置熔断位并抛 :class:`ChannelBreakerTripped`。桥侧先熔断时也走这里。"""
        with self._lock:
            self.tripped = True
        raise ChannelBreakerTripped(reason)

    def note(self, produced: bool) -> None:
        """记一次调用结果。熔断那一刻抛 :class:`ChannelBreakerTripped`。"""
        trip_reason = None
        with self._lock:
            if self.tripped:
                trip_reason = f"模型通道已熔断（空产出压力峰值 {self.max_streak}），本轮不再向上游发请求"
            else:
                self.call_total += 1
                if produced:
                    self.streak = max(0, self.streak - 1)
                else:
                    self.empty_total += 1
                    self.streak += 1
                    if self.streak > self.max_streak:
                        self.max_streak = self.streak
                    if self.limit > 0 and self.streak >= self.limit:
                        self.tripped = True
                        trip_reason = (
                            f"模型通道空产出压力达 {self.streak}（累计 {self.empty_total}/{self.call_total} 次调用无正文、无工具调用），"
                            f"已中止本轮：后续请求不再转发上游，已写文章照常落盘"
                        )
        if trip_reason is not None:
            raise ChannelBreakerTripped(trip_reason)


def install(empty_streak_limit) -> ChannelBreaker:
    """装上模型通道熔断器，返回本轮 breaker。

    ``empty_streak_limit`` 由 Node 侧下发（与桥同一个配置项、同源同值），0 = 关闭熔断。
    没有缺省值可退：native-run 恒下发它（none 时也是 3），传不进来就是协议对不上，
    这里让 ``int(None)`` 当场抛，而不是悄悄用一个和桥不同的阈值。

    在任何 PydanticAIBackend 实例化**之前**调用：模型对象在
    ``PydanticAIBackend.__init__`` 里就由 ``create_fallback_models`` 建好
    （pydantic_ai_backend.py:67），晚于此刻的 patch 对已建对象无效。
    """
    # 429 不等待：连 SDK 自带的退避重试一并关掉（桥内对非 429 错误仍会重试）。
    _disable_openai_sdk_retries()
    from pydantic_ai.exceptions import ModelHTTPError
    from pydantic_ai.models.wrapper import WrapperModel

    from codewiki.src.be import llm_services
    from codewiki.src.be.api_usage import UsageModel
    from codewiki.src.be.llm_services import create_main_model

    limit = int(empty_streak_limit)

    # 进程内唯一的熔断器。多个 PydanticAIBackend 实例（写作 agent、子模块 agent）共用它，
    # 这正是「跨叶子共享空产出预算」的实现方式——pydantic 的 max_output_retries 是
    # per-run 的，跨叶子不共享，同一故障会让每个叶子各烧满一份。
    breaker = ChannelBreaker(limit)

    class GuardedModel(WrapperModel):
        """在模型调用出口做空产出熔断。

        包在 ``UsageModel`` 外层而不是替换它：逐请求记账（api_usage.py 的 UsageModel）
        必须照旧生效，本轮已花的 token 仍然进得了账本。

        只覆盖非流式路径：引擎全部走 ``agent.run()``，pydantic 只在有事件流消费者时才
        改走 ``request_stream``，而引擎没有任何 ``event_stream_handler`` / ``.iter()``。
        """

        def __init__(self, wrapped):
            super().__init__(wrapped)

        async def request(self, messages, model_settings, model_request_parameters):
            # 当前叶子执行已判局部中止时（仅当调用方内部捕获后继续循环发请求才会走到这里），
            # 入口直接拦截，不再向上游发请求；leaf_run_scope 退出后自动失效，不误伤后续同名页。
            _scope = _current_scope()
            with breaker._lock:
                _stopped_reason = breaker.stopped_targets.get(_scope)
            if _stopped_reason is not None and not breaker.tripped:
                raise LeafLoopTripped(f"{_current_target_label()} 已因工具循环卡死中止，本次执行不再重试")
            # 熔断后在入口就停：这一次请求一个 token 都不发给上游。
            if breaker.tripped:
                breaker.note(False)
            try:
                response = await self.wrapped.request(messages, model_settings, model_request_parameters)
            except ModelHTTPError as exc:
                # 桥先到阈值时由桥拒绝（它比引擎更早知道上游连续空返回）。把那条失败
                # 升级成本进程的熔断，否则引擎会把它当普通 APIError 逐叶子继续撞。
                if exc.provider_error_code == BRIDGE_TRIP_CODE:
                    breaker.trip(f"模型通道已熔断（桥侧判定）：{exc.message}")
                # 429 限流：桥已不再退避重试，立即整轮判停，别让每个叶子各自再撞 429。
                if _is_rate_limit_error(getattr(exc, "status_code", None), exc.provider_error_code):
                    breaker.trip(f"模型通道限流（HTTP {getattr(exc, 'status_code', '?')}），本轮不再重试：{exc.message}")
                raise
            breaker.note(_produced(response))
            breaker.note_tools(response)
            return response

    def factory(config):
        """替换 ``codewiki.src.be.llm_services.create_fallback_models``。

        **不再包 FallbackModel。** 上游的实现是
        ``FallbackModel(main, fallback, fallback_on=(ModelAPIError, UnexpectedModelBehavior))``，
        而本插件恒把 ``fallback_model`` 设成 ``main_model``（entry.py 的
        ``_model_config``）——主模型空响应重试到上限抛 ``UnexpectedModelBehavior``，
        命中 fallback_on，于是切到**同一个模型、同一条桥、同一个上游**再烧一遍。
        零容错意义，纯双倍成本。

        非同源 fallback 断言掉而不是随手支持：真有第二个模型时，它必须也被熔断层包住
        （否则熔断信息在 fallback 内部丢失），那是另一份设计。当前恒同源，写成崩溃
        比写成一条永远不执行的分支诚实。
        """
        if config.fallback_model != config.main_model:
            raise RuntimeError(
                f"fallback_model({config.fallback_model}) 与 main_model({config.main_model}) 不同："
                "本插件的模型通道只有一条上游，非同源 fallback 的熔断语义未定义，拒绝启动"
            )
        return GuardedModel(UsageModel(create_main_model(config), config.main_model))

    # 必须遍历 sys.modules 而不是只改 llm_services：``from X import f`` 在导入时就复制了
    # 引用，``pydantic_ai_backend.py:30`` 与
    # ``agent_tools/generate_sub_module_documentations.py:10`` 都这么导的——只改定义处，
    # 这两处调用点仍会走未熔断的旧函数。所有持有同一函数对象的模块一起换掉。
    original = llm_services.create_fallback_models
    patched = []
    for module in list(sys.modules.values()):
        if module is None:
            continue
        if getattr(module, "create_fallback_models", None) is original:
            setattr(module, "create_fallback_models", factory)
            patched.append(getattr(module, "__name__", "?"))
    if not patched:
        raise RuntimeError(
            "未找到 codewiki.src.be.llm_services.create_fallback_models 的任何绑定；"
            "引擎版本可能已改变模型工厂的导出方式，熔断补丁未生效，拒绝静默继续"
        )

    # 聚类与 super-grouping 走裸 `call_llm`（同步 OpenAI 直连），不经过上面的 GuardedModel：
    # 若不管它，桥侧 400 熔断会被当成普通 BadRequestError 包成 engine-model（且并发批次继续
    # 撞桥），聚类连续拿到 200 空内容也只会静默退化成目录兜底模块而不计熔断。
    from codewiki.src.be import cluster_modules as _cluster_mod  # noqa: F401 — 确保绑定已加载
    from codewiki.src.be import pydantic_ai_backend as _backend_mod  # noqa: F401 — 同上

    original_call_llm = llm_services.call_llm

    def guarded_call_llm(*args, **kwargs):
        if breaker.tripped:
            breaker.trip(
                f"模型通道已熔断（空产出压力峰值 {breaker.max_streak}），本轮不再向上游发请求"
            )
        try:
            text = original_call_llm(*args, **kwargs)
        except ChannelBreakerTripped:
            raise
        except Exception as exc:
            # openai SDK _client.py 把传给异常的 body 剥成内层 body["error"]，
            # 同时把 code 提到 exc.code；两种形态与完整外层包壳都兼容。
            code = getattr(exc, "code", None)
            body = getattr(exc, "body", None)
            if isinstance(body, dict):
                if code is None:
                    code = body.get("code")
                if code is None and isinstance(body.get("error"), dict):
                    code = body["error"].get("code")
            if code == BRIDGE_TRIP_CODE or (
                code is None and BRIDGE_TRIP_CODE in str(exc)
            ):
                breaker.trip(f"模型通道已熔断（桥侧判定，聚类/直连通道）：{str(exc)[:300]}")
            if _is_rate_limit_error(getattr(exc, "status_code", None), code):
                breaker.trip(f"模型通道限流（聚类/直连通道），本轮不再重试：{str(exc)[:300]}")
            raise
        if limit > 0:
            breaker.note(bool(text and str(text).strip()))
        return text

    llm_patched = []
    for module in list(sys.modules.values()):
        if module is None:
            continue
        if getattr(module, "call_llm", None) is original_call_llm:
            setattr(module, "call_llm", guarded_call_llm)
            llm_patched.append(getattr(module, "__name__", "?"))
    if not llm_patched:
        raise RuntimeError(
            "未找到 codewiki.src.be.llm_services.call_llm 的任何绑定；聚类直连熔断未生效，拒绝静默继续"
        )

    from codewiki.src.be.updater.leaf_agent import LeafAgentRunner

    orig_leaf_run = LeafAgentRunner.run
    if not getattr(LeafAgentRunner, "_dsh_loop_scope_installed", False):
        async def scoped_leaf_run(self, report, *args, **kwargs):
            with leaf_run_scope():
                return await orig_leaf_run(self, report, *args, **kwargs)

        LeafAgentRunner.run = scoped_leaf_run
        LeafAgentRunner._dsh_loop_scope_installed = True
    return breaker
