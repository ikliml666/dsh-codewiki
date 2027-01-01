"""叶子级无净进展熔断：编辑工具反复回到旧文件状态时强行结束该叶。

真机 job-mycwjj39-1：cordis.patch.yml.md 一个叶子 41 次 undo_edit + 537 次
str_replace，文件哈希在 7 个状态间来回振荡、两个状态各出现 7 次；该次
``agent.run`` 共 444 次请求，没撞到 ``request_limit=500``，额度被一路烧到 666 次
请求才被手动取消。现有保险都拦不住它：

* ``request_limit`` 是单次 ``agent.run`` 的预算，振荡几十轮根本到不了顶；
* ``doc_guard`` 只在页面缺失时提醒；
* ``fsoft_runtime._run_leaf_once`` 只在叶子**结束后**才检查（它不知道叶子内部在转圈）。

本模块在 ``str_replace_editor`` 工具出口（每次写命令后）检查该叶子写集里的文件
状态，发现「又回到了已经出现过的状态」就计数，达到阈值抛
:class:`LeafProgressTripped`：它是 ``BaseException`` 子类，刻意穿过 pydantic-ai 的
工具循环与引擎里所有 ``except Exception``（leaf_agent._run_editing_agent /
orchestrator 叶子循环），落到 ``fsoft_runtime._run_leaf_once`` 的显式捕获里——该叶
按失败处理：回滚半成品、保留失败 CallCost、不写断点（下一轮只重试它），其余叶子
照常推进。

判据（任一命中即停）：
1. 连续 ``leafNoProgressLimit`` 次写操作后，叶子写集的整体状态签名仍是旧签名
   （此前见过）：A→B→A→B 两个状态来回振荡，从第二次回到旧状态起开始累计；
2. 同一文件累计 ``undo_edit`` 次数 ≥ ``leafNoProgressLimit``（每次撤销都把文件带回
   旧状态，属于判据 1 的强信号；提前停，省掉后面那几次）；
3. 同一文件累计 ``create`` 次数 ≥ 3（反复删了重建说明撤销过度把文件撤没了）。

2、3 只在对应命令确实改变了文件状态时才累计（计的是「这次写把文件改成了什么」，
不是「命令被调用了几次」）。**文件状态没有变化（写命令失败、被写集拒绝、old_str
不匹配等）不计入任何判据**：``str_replace_editor`` 对这类失败只返回提示字符串而
不抛异常，若把它们也计入，正常叶子几次改错就会被误熔断。同一响应内并发执行的
多个工具调用也靠这一条对齐：后完成的调用读到同一状态时不计数。

只在**增量编辑代理**里激活：``ctx.deps.allowed_write_paths`` 非空（= 写集），且当前
叶子上下文由 ``_wrap_update_agent`` 在 ``PydanticAIBackend.run_update_agent`` 外层
建立。全量生成 / 模块重写（``run_module_agent`` 的 deps 没有写集，也不走该方法）
不经过该上下文，守卫不计数。

Step 6.2 的 ``StaleScanner._fix`` 同样带着写集调 ``run_update_agent``，但它不是叶子
编辑：它只 ``except Exception``，``LeafProgressTripped``（BaseException）会一路穿出
``orchestrator`` 与 ``action_generate`` 撕掉协议流。因此在 ``_wrap_stale_scan`` 里
于 ``_fix`` 期间抑制守卫作用域——stale_scan 页面修复不受本守卫管辖。
"""

from __future__ import annotations

import contextvars
import hashlib
from pathlib import Path

DEFAULT_CREATE_LIMIT = 3
# 写命令：只有这些会改变文件；view 是只读、不计入。
_WRITE_COMMANDS = frozenset({"create", "str_replace", "insert", "undo_edit"})
_LIMIT = 0


def set_limit(limit: int) -> int:
    """设置全局阈值（0 = 关闭）。之后执行的每次 run_update_agent 都按它武装当前叶子。"""
    global _LIMIT
    _LIMIT = max(0, int(limit or 0))
    return _LIMIT


# 工具抛出的中断信号。继承 BaseException 的理由与 channel_breaker.ChannelBreakerTripped
# 相同：pydantic-ai 只捕获 Exception 类的工具错误转成重试提示，引擎里到处是
# except Exception 把叶子失败吞成 no-op；只有非 Exception 才能穿透它们到达捕获点。
class LeafProgressTripped(BaseException):
    """叶子编辑无净进展，强行结束该叶。"""


def _file_state(path: Path) -> str:
    """单个文件的当前状态：内容 sha1，或 'absent'（被删掉也是一种状态）。

    只把 FileNotFoundError 当 'absent'：权限不足等 IO 错误是真实故障，不能被
    记成一个「状态」参与振荡判定（会掩盖故障并误熔断），交给调用方上抛。
    """
    try:
        return hashlib.sha1(path.read_bytes()).hexdigest()
    except FileNotFoundError:
        return "absent"


class LeafProgressState:
    """一片叶子编辑过程中的无净进展状态（按写集文件分别记状态签名）。"""

    def __init__(self, paths: list[str], no_progress_limit: int):
        self.paths = [Path(p) for p in paths]
        self.no_progress_limit = max(0, int(no_progress_limit))
        self.create_limit = DEFAULT_CREATE_LIMIT
        # 签名 = 按路径排序的 (路径, 状态) 元组；整体相同才算「回到旧状态」。
        self.seen_signatures: set[tuple[tuple[str, str], ...]] = set()
        self.last_signature: tuple[tuple[str, str], ...] | None = None
        self.no_progress_streak = 0
        self.undo_counts: dict[str, int] = {}
        self.create_counts: dict[str, int] = {}
        self.write_calls = 0

    def signature(self) -> tuple[tuple[str, str], ...]:
        return tuple((str(p), _file_state(p)) for p in self.paths)

    def note_initial(self) -> None:
        """叶子开始时记下初始签名：第一次写回原状就是「回到已见状态」。"""
        self.last_signature = self.signature()
        self.seen_signatures.add(self.last_signature)

    def on_write(self, command: str, target_path: str | None, label: str | None = None) -> str:
        """写命令完成后检查。返回触发原因文本；未触发返回空串。"""
        self.write_calls += 1
        if self.no_progress_limit <= 0:
            return ""
        sig = self.signature()
        if sig == self.last_signature:
            # 文件状态没变（写命令失败、被写集拒绝、old_str 不匹配，或同一响应里
            # 并发调用中的另一笔已写入同一结果）：不是「回到旧状态」，不计数。
            return ""
        key = str(target_path or "")
        if command == "undo_edit" and key:
            n = self.undo_counts.get(key, 0) + 1
            self.undo_counts[key] = n
            if n >= self.no_progress_limit:
                return (
                    f"同一文件累计 undo_edit {n} 次（阈值 {self.no_progress_limit}），"
                    f"编辑在来回撤销：{label or Path(key).name}"
                )
        if command == "create" and key:
            n = self.create_counts.get(key, 0) + 1
            self.create_counts[key] = n
            if n >= self.create_limit:
                return (
                    f"同一文件累计 create {n} 次（阈值 {self.create_limit}），"
                    f"反复删除后重建：{label or Path(key).name}"
                )
        if sig in self.seen_signatures:
            self.no_progress_streak += 1
            if self.no_progress_streak >= self.no_progress_limit:
                return (
                    f"连续 {self.no_progress_streak} 次写操作后文件状态仍是已出现过的旧状态"
                    f"（阈值 {self.no_progress_limit}），编辑在振荡；写操作共 {self.write_calls} 次"
                )
        else:
            self.seen_signatures.add(sig)
            self.no_progress_streak = 0
        self.last_signature = sig
        return ""


_CURRENT_LEAF: contextvars.ContextVar[LeafProgressState | None] = contextvars.ContextVar(
    "dsh_leaf_progress_state", default=None
)

# 抑制标志：为 True 期间不改建叶子守卫作用域（用于 Step 6.2 stale_scan 的 _fix）。
_SUPPRESSED: contextvars.ContextVar[bool] = contextvars.ContextVar(
    "dsh_leaf_progress_suppressed", default=False
)


def is_suppressed() -> bool:
    return _SUPPRESSED.get()


def current_state() -> LeafProgressState | None:
    return _CURRENT_LEAF.get()


def begin_leaf(paths: list[str], limit: int) -> contextvars.Token | None:
    """为一次叶子执行建立守卫状态并设为当前。limit<=0 或 paths 为空时不激活（返回 None）。"""
    if int(limit) <= 0 or not paths:
        return None
    state = LeafProgressState(paths, int(limit))
    state.note_initial()
    return _CURRENT_LEAF.set(state)


def end_leaf(token: contextvars.Token | None) -> None:
    if token is not None:
        _CURRENT_LEAF.reset(token)


def _wrap_tool() -> None:
    """包装 str_replace_editor 工具函数：写命令完成后检查无净进展。

    改的是 Tool 共享的 ``function_schema.function``：pydantic_ai_backend 与
    generate_sub_module_documentations 都持同一个 ``str_replace_editor_tool`` 对象，
    改一次对所有导入点生效。
    """
    from codewiki.src.be.agent_tools import str_replace_editor as sre

    schema = sre.str_replace_editor_tool.function_schema
    original = schema.function
    if getattr(original, "_dsh_progress_guard", False):
        return
    if not schema.is_async or not schema.takes_ctx:
        raise RuntimeError(
            "str_replace_editor 工具签名异常（期望 async + takes_ctx）；"
            "无法安装叶子无净进展守卫，拒绝静默继续"
        )

    async def guarded(ctx, *args, **kwargs):
        command = kwargs.get("command")
        state = _CURRENT_LEAF.get()
        deps = getattr(ctx, "deps", None)
        # 只在增量编辑代理里计：有写集（allowed_write_paths 非空）且当前叶子上下文存在。
        if (
            state is None
            or command not in _WRITE_COMMANDS
            or getattr(deps, "allowed_write_paths", None) is None
        ):
            return await original(ctx, *args, **kwargs)
        raw_path = kwargs.get("path")
        if raw_path is None:
            raw_path = kwargs.get("file")
        target = None
        if isinstance(raw_path, str) and raw_path:
            docs = getattr(deps, "absolute_docs_path", None)
            target = str((Path(docs) / raw_path) if docs else raw_path)
        result = await original(ctx, *args, **kwargs)
        label = str(raw_path) if isinstance(raw_path, str) and raw_path else None
        tripped = state.on_write(str(command), target, label)
        if tripped:
            raise LeafProgressTripped(tripped)
        return result

    guarded._dsh_progress_guard = True  # type: ignore[attr-defined]
    schema.function = guarded


def install(no_progress_limit: int) -> int:
    """安装工具层守卫。no_progress_limit<=0 表示关闭（不包装）。返回生效阈值。"""
    limit = set_limit(no_progress_limit)
    if limit <= 0:
        return 0
    _wrap_tool()
    return limit


def _wrap_update_agent() -> None:
    """在 PydanticAIBackend.run_update_agent 外层为每次编辑建立 guard 作用域。

    选这里而不是 fsoft_runtime._run_leaf_once：编辑代理是 sync 引擎里唯一走
    run_update_agent 的路径（叶子 edit 与 related pages 都经它），且 deps 里带着
    写集 allowed_write_paths——守卫激活条件与它同源，不必依赖 write_roles 的键名
    与断点存储是否装载。全量/模块重写走 run_module_agent，不经过这里。
    """
    from codewiki.src.be import pydantic_ai_backend as pab

    cls = pab.PydanticAIBackend
    orig = cls.run_update_agent
    if getattr(orig, "_dsh_progress_guard", False):
        return

    async def guarded(self, system_prompt, user_prompt, deps):
        if _SUPPRESSED.get():
            return await orig(self, system_prompt, user_prompt, deps)
        limit = _LIMIT
        token = None
        if limit > 0:
            allowed = getattr(deps, "allowed_write_paths", None)
            paths = sorted(str(p) for p in allowed) if allowed else []
            if paths:
                token = begin_leaf(paths, limit)
        try:
            return await orig(self, system_prompt, user_prompt, deps)
        finally:
            end_leaf(token)

    guarded._dsh_progress_guard = True  # type: ignore[attr-defined]
    cls.run_update_agent = guarded


def _wrap_stale_scan() -> None:
    """抑制 Step 6.2 ``StaleScanner._fix`` 期间的叶子守卫作用域。

    该路径同样以写集调 ``run_update_agent``，但 stale_scan 只 ``except Exception``，
    ``LeafProgressTripped`` 会穿出 ``orchestrator`` 与 ``action_generate`` 撕掉协议流。
    它不是叶子编辑，守卫本就不该在此激活；在 ``_fix`` 期间置抑制标志，
    ``_wrap_update_agent`` 见到后不建作用域（工具层因当前叶状态为 None 也不计数）。
    """
    from codewiki.src.be.updater.stale_scan import StaleScanner

    orig = StaleScanner._fix
    if getattr(orig, "_dsh_progress_guard_skip", False):
        return

    async def skipped(self, stem, items):
        token = _SUPPRESSED.set(True)
        try:
            return await orig(self, stem, items)
        finally:
            _SUPPRESSED.reset(token)

    skipped._dsh_progress_guard_skip = True  # type: ignore[attr-defined]
    StaleScanner._fix = skipped


def install_runtime(no_progress_limit: int) -> int:
    """entry.py 在 action_generate 里调用：装工具守卫 + run_update_agent 作用域。"""
    limit = install(no_progress_limit)
    if limit > 0:
        _wrap_update_agent()
        _wrap_stale_scan()
    return limit

