"""历史压缩：把 agentic 循环里早期的工具返回替换成占位符。

对齐 dsh-live-compact / Penro Loop 的自动压缩控制：
  · 扩大范围：不再只裁「整篇 view 读」与 read_code_components，任何超过阈值的工具返回
    （含 view_range、str_replace 回显等）在超出保留窗口后都可被替换成占位符；
  · 自动触发：``budget_tokens > 0`` 时估算整份请求的 token，超过预算就把更早的候选
    按时间顺序继续压缩，直到降到 0.8× 预算（留出停滞带，避免每轮都改前缀）；0 = 关闭。
  · 保留策略：最近 keep_recent 个候选的原样保留（预算触发时才会动到它们），开头两轮
    任务定义永不压缩；只改本次外发副本，不修改 agent 持有的 message_history。
"""

from __future__ import annotations

import dataclasses
import json
import re

from pydantic_ai.messages import ModelRequest, ModelResponse, ToolReturnPart

# 整篇读的返回形态（str_replace_editor 的 view 不带 view_range）。
# `cat -n` 输出形如 `     1\t# 标题`，行号右对齐 + 空格 + 制表符。
_FULL_READ = re.compile(r"Here's the result of running `cat -n` on ([^:\n]+):")
_LINE_NO = re.compile(r"^\s*(\d+)\t", re.MULTILINE)

# read_code_components 的返回形态：`# Component <id>:\n<source>` 块由空行拼接。
# 旧结果同样占着每轮重发的历史（一个组件源码几百行，一次读多个 id 就上万 token），
# 模型随时可以按 id 重读，所以和整篇读一样按 keep_recent 压缩。
_COMPONENT_READ = re.compile(r"^# Component (.+):$", re.MULTILINE)

# 判据是**行数**而不是字符数。真机上整篇读的页面 100–800 行，而字符数受语言影响极大：
# 中文行很短，200 行只有约 2900 字符；英文行能到 12000+。按字符数卡阈值会漏掉中文页面
# （实测教训：用 4000 字符做阈值，200 行的中文测试数据判成「不是整篇读」）。
# 行段读（带 view_range）通常在 100 行以内，按行数能干净分开。
_MIN_LINES = 80

# 其它工具返回进入压缩候选的最小字符数：太小（如 "File created successfully"）压了没收益，
# 不成卡片。
_GENERIC_MIN_CHARS = 1600

# 预算触发后的目标水位：压到 budget × 0.8，留出增长余量，避免每加一条消息就重压一次导致
# 前缀缓存反复失效（live-compact 的 minTokens/turnEndGain 停滞带思想的简化版）。
_BUDGET_TARGET_RATIO = 0.8

# 开头的多少个 ModelRequest 不参与压缩。第 0 个是 system 提示词，第 1 个是任务定义
# （WRITE_SET / CHANGE_REPORT）——裁掉它们模型就不知道要改哪些页面了。
_PROTECTED_PREFIX = 2


def _line_count(text: str) -> int:
    return len(_LINE_NO.findall(text))


def _is_full_read(part: object) -> bool:
    if not isinstance(part, ToolReturnPart):
        return False
    content = part.content
    if not isinstance(content, str):
        return False
    if not _FULL_READ.search(content):
        return False
    return _line_count(content) >= _MIN_LINES


def _is_component_read(part: object) -> bool:
    if not isinstance(part, ToolReturnPart):
        return False
    if part.tool_name != "read_code_components":
        return False
    content = part.content
    return isinstance(content, str) and bool(_COMPONENT_READ.search(content))


def _is_large_tool_return(part: object) -> bool:
    if not isinstance(part, ToolReturnPart):
        return False
    content = part.content
    return isinstance(content, str) and len(content) >= _GENERIC_MIN_CHARS


def _is_candidate(part: object) -> bool:
    return _is_full_read(part) or _is_component_read(part) or _is_large_tool_return(part)


def _placeholder(part: ToolReturnPart) -> str:
    content = str(part.content)
    m = _FULL_READ.search(content)
    page = m.group(1).strip() if m else "?"
    lines = _line_count(content)
    return (
        f"Old environment output for {page}: ({lines} lines omitted). "
        f"Use str_replace_editor with command=view and view_range to re-read "
        f"the specific lines you need; avoid re-reading the whole file unless needed."
    )


def _component_placeholder(part: ToolReturnPart) -> str:
    ids = _COMPONENT_READ.findall(str(part.content))
    return (
        f"Old read_code_components({', '.join(ids)}) output omitted to save context. "
        f"Do not loop re-reading old outputs: finish writing the pages with what you already know; "
        f"only fetch a specific missing detail once right before editing."
    )


def _generic_placeholder(part: ToolReturnPart) -> str:
    content = str(part.content)
    lines = content.count("\n") + 1
    if part.tool_name == "str_replace_editor":
        m = _FULL_READ.search(content)
        where = f" for {m.group(1).strip()}" if m else ""
        return (
            f"Old environment output for str_replace_editor{where}: ({lines} lines, {len(content)} chars omitted). "
            f"Use str_replace_editor with command=view and view_range to re-read the file if you need this content; "
            f"do not repeat the edit."
        )
    return (
        f"Old environment output for {part.tool_name}: ({lines} lines, {len(content)} chars omitted). "
        f"Call {part.tool_name} again if you need this content."
    )


def _placeholder_for(part: ToolReturnPart) -> str:
    if _is_full_read(part):
        return _placeholder(part)
    if _is_component_read(part):
        return _component_placeholder(part)
    return _generic_placeholder(part)


def _part_text(part: object) -> str:
    args = getattr(part, "args", None)
    if args is not None and not hasattr(part, "content"):
        if isinstance(args, str):
            return args
        return json.dumps(args, ensure_ascii=False, default=str)
    content = getattr(part, "content", None)
    if isinstance(content, str):
        return content
    if content is None:
        return ""
    return str(content)


def _text_tokens(text: str) -> int:
    """与宿主 Penro Loop 的快速字符启发式一致的 token 估算（避免逐请求 tiktoken）。"""
    if not text:
        return 0
    cjk = sum(1 for ch in text if ord(ch) > 255)
    return int(cjk * 0.85 + (len(text) - cjk) / 3.6) + 1


def estimate_messages_tokens(messages: list[ModelRequest | ModelResponse]) -> int:
    total = 0
    for msg in messages:
        for part in getattr(msg, "parts", ()):
            total += _text_tokens(_part_text(part))
    return total


def compact_messages(
    messages: list[ModelRequest | ModelResponse],
    keep_recent: int,
    *,
    budget_tokens: int = 0,
) -> tuple[list[ModelRequest | ModelResponse], int]:
    """把超出保留窗口的旧工具返回替换成占位符；``budget_tokens > 0`` 时按预算再压。

    返回 (新消息列表, 被替换的块数)。``keep_recent`` 为 0 时窗口内全部替换。
    原始消息对象不被修改——pydantic-ai 的 message_history 在本次 run 之后还要
    继续用（下一次 run 会带完整历史），原地改会让「压缩」变成「永久丢失」。
    """
    # keep_recent < 0：关闭「固定保留窗口」硬裁剪，只做 budget_tokens 预算保险丝压缩。
    # 代码组件素材（read_code_components）是写文章的原料，不能像 SWE-agent 的目录 view 那样
    # 只看最近 3 条——否则模型读到后面忘了前面，跟着占位符提示反复重读，陷入乒乓重读死循环。

    positions: list[tuple[int, int]] = []
    for i, msg in enumerate(messages):
        if i < _PROTECTED_PREFIX or not isinstance(msg, ModelRequest):
            continue
        for j, part in enumerate(msg.parts):
            if _is_candidate(part):
                positions.append((i, j))

    if not positions:
        return messages, 0

    # keep_recent >= 0 时 positions[:keep_from] 是窗口外的旧项；<0 时 keep_from=0，窗口外为空、只走预算分支。
    keep_from = max(0, len(positions) - keep_recent) if keep_recent >= 0 else 0
    drop = set(positions[:keep_from])

    if budget_tokens > 0:
        savings = {pos: max(0, _text_tokens(_part_text(messages[pos[0]].parts[pos[1]])) - _text_tokens(_placeholder_for(messages[pos[0]].parts[pos[1]]))) for pos in positions}
        total = estimate_messages_tokens(messages) - sum(savings[pos] for pos in drop)
        if total > budget_tokens:
            target = int(budget_tokens * _BUDGET_TARGET_RATIO)
            for pos in positions[keep_from:]:
                if total <= target:
                    break
                drop.add(pos)
                total -= savings[pos]

    if not drop:
        return messages, 0

    out: list[ModelRequest | ModelResponse] = []
    for i, msg in enumerate(messages):
        if not isinstance(msg, ModelRequest) or not any(i == di for di, _ in drop):
            out.append(msg)
            continue
        new_parts = []
        for j, part in enumerate(msg.parts):
            if (i, j) in drop:
                # ToolReturnPart 是 dataclass，用 dataclasses.replace 保持其余字段
                new_parts.append(_replace_content(part, _placeholder_for(part)))
            else:
                new_parts.append(part)
        out.append(ModelRequest(parts=new_parts, timestamp=msg.timestamp,
                                instructions=msg.instructions, run_id=msg.run_id))
    return out, len(drop)


def _replace_content(part: ToolReturnPart, content: str) -> ToolReturnPart:
    return dataclasses.replace(part, content=content)
