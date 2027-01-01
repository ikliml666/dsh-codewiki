"""单叶会话内的历史预算控制（基于 pydantic-ai ProcessHistory）。

目标（只改外发历史，不动文件内容，不让模型丢当前工作锚点）：
1. 跨会话不混用：每个叶子 / 子模块代理各自 `agent.run`（本就独立会话），
   `run_until_doc_written` 的提醒轮也走这里裁剪，不会把膨胀历史原样续传。
2. 原位替换，不删整条消息：保留 `ToolCallPart` 与 `ToolReturnPart` 的 `tool_call_id`
   配对，避免 OpenAI 兼容上游报 tool_call 配对错误。
3. 旧大工具参数先瘦身：历史里的 `str_replace`（old_str/new_str/file_text）一旦写入成功，
   旧的大段源码/正文不再需要逐字留在上下文里；只保留最近窗口内的完整参数。
4. 旧大工具返回再瘦身：`view` / `read_code_components` 的旧输出超出最近窗口后
   替换为带行数/字数的占位说明，提示模型按需按行段或组件重读。
5. 总历史 token 超预算时做保尾压缩（保留首条任务 prompt 与最近若干轮完整交互）。
"""

from __future__ import annotations

import json
import logging
import os
from dataclasses import replace
from typing import Any

logger = logging.getLogger("dsh.codewiki.context_budget")

# 环境变量可覆盖（便于压测与回滚）
def _env_int(name: str, default: int) -> int:
    try:
        return max(0, int(os.environ.get(name, default)))
    except (TypeError, ValueError):
        return default


KEEP_RECENT_MESSAGES = _env_int("DSH_CW_KEEP_RECENT_MSGS", 10)
KEEP_TOOL_RETURN_CHARS = _env_int("DSH_CW_TOOL_RETURN_KEEP_CHARS", 12000)
KEEP_TOOL_ARGS_CHARS = _env_int("DSH_CW_TOOL_ARGS_KEEP_CHARS", 8000)
MAX_HISTORY_TOKENS = _env_int("DSH_CW_MAX_HISTORY_TOKENS", 90000)
TARGET_HISTORY_TOKENS = _env_int("DSH_CW_TARGET_HISTORY_TOKENS", 55000)

CHARS_PER_TOKEN = 3.0


def estimate_tokens(text: str) -> int:
    return int(len(text) / CHARS_PER_TOKEN) + 1


def _text_of(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    try:
        return json.dumps(value, ensure_ascii=False)
    except Exception:  # noqa: BLE001
        return str(value)


def _compress_str_replace_args(tool_name: str, args: Any) -> tuple[Any, int]:
    """把历史里已执行的大段编辑参数压成摘要，返回 (new_args, saved_chars)。"""
    if not tool_name:
        return args, 0
    if isinstance(args, str):
        raw_len = len(args)
        try:
            data = json.loads(args)
        except Exception:  # noqa: BLE001
            data = None
        if isinstance(data, dict):
            shrunk, saved = _shrink_arg_dict(tool_name, data)
            if saved > 0:
                return json.dumps(shrunk, ensure_ascii=False), raw_len - len(json.dumps(shrunk, ensure_ascii=False))
        return args, 0
    if isinstance(args, dict):
        shrunk, saved = _shrink_arg_dict(tool_name, args)
        if saved > 0:
            return shrunk, saved
    return args, 0


def _shrink_arg_dict(tool_name: str, data: dict[str, Any]) -> tuple[dict[str, Any], int]:
    out = dict(data)
    saved = 0
    lowered = tool_name.lower()
    if "str_replace" in lowered or "edit" in lowered or "write" in lowered:
        # 只省略已落盘的新正文（大头）；保留 old_str / path / command 作为定位锚点，
        # 避免模型因丢失 old_str 上下文而反复重读整页。
        for key in ("file_text", "new_str", "content"):
            val = out.get(key)
            if isinstance(val, str) and len(val) > 1500:
                head = val[:400]
                out[key] = f"{head}\n…（已落盘的 {key} 共 {len(val)} 字符，历史省略；后续修改请基于下方保留的 old_str 或按行段小范围读取）"
                saved += len(val) - len(out[key])
    return out, saved


def _shrink_view_return(tool_name: str, text: str) -> str:
    """view / read_code_components 返回瘦身时保留行段/长度线索，降低重读概率。"""
    lines = text.count("\n") + 1
    return (
        f"[早期读取已折叠：{tool_name or 'tool'}，共 {lines} 行 / {len(text)} 字符。开头预览：]\n"
        f"{text[:800]}\n"
        f"…（中间已省略；确需具体行段请用带 offset/view_range 的小范围读取，不要整篇重拉）"
    )


def _replace_in_part(part: Any, **changes: Any) -> Any:
    try:
        return replace(part, **changes)
    except Exception:  # noqa: BLE001
        return part


def trim_history(
    messages: list[Any],
    *,
    keep_recent: int = KEEP_RECENT_MESSAGES,
    max_return_chars: int = KEEP_TOOL_RETURN_CHARS,
    max_args_chars: int = KEEP_TOOL_ARGS_CHARS,
    max_tokens: int = MAX_HISTORY_TOKENS,
    target_tokens: int = TARGET_HISTORY_TOKENS,
) -> list[Any]:
    """裁剪外发历史，返回新列表（不修改原对象引用）。"""
    if not messages:
        return messages

    n = len(messages)
    cutoff = max(1, n - max(0, keep_recent))
    out = list(messages)

    def part_chars(p: Any) -> int:
        if hasattr(p, "content") and isinstance(getattr(p, "content"), (str, list, dict)):
            return len(_text_of(getattr(p, "content")))
        args = getattr(p, "args", None)
        if args is not None:
            return len(_text_of(args))
        t = getattr(p, "text", None)
        return len(t) if isinstance(t, str) else 0

    # 第一轮：对 cutoff 之前的工具参数和工具返回做原位替换
    for i in range(1, cutoff):
        msg = out[i]
        parts = getattr(msg, "parts", None)
        if not parts:
            continue
        new_parts = []
        changed = False
        for p in parts:
            pname = getattr(p, "part_kind", "")
            if pname == "tool-return":
                content = getattr(p, "content", None)
                text = _text_of(content)
                if len(text) > max_return_chars:
                    tname = str(getattr(p, "tool_name", "") or "")
                    summary = (
                        _shrink_view_return(tname, text)
                        if ("view" in tname.lower() or "read" in tname.lower())
                        else f"{text[:600]}\n…（旧工具返回已省略，共 {len(text)} 字符；如需细节请小范围读取）"
                    )
                    new_parts.append(_replace_in_part(p, content=summary))
                    changed = True
                    continue
            elif pname == "tool-call":
                args = getattr(p, "args", None)
                tname = str(getattr(p, "tool_name", "") or "")
                args_size = len(_text_of(args))
                if args_size > max_args_chars:
                    new_args, saved = _compress_str_replace_args(tname, args)
                    if saved > 0:
                        new_parts.append(_replace_in_part(p, args=new_args))
                        changed = True
                        continue
            new_parts.append(p)
        if changed:
            out[i] = _replace_in_part(msg, parts=new_parts)

    def total_tokens() -> int:
        return sum(part_chars(p) for m in out for p in (getattr(m, "parts", None) or [])) // int(CHARS_PER_TOKEN)

    # 第二轮：整体预算水位控制。保护首条消息（任务说明）和最后 keep_recent 条。
    est = total_tokens()
    if max_tokens > 0 and est > max_tokens:
        protected_tail = max(2, keep_recent)
        hard_cutoff = max(1, n - protected_tail)
        # 从最老的非首条开始压，把 return 阈值降到更紧（2500 字符），直到降到目标水位
        for tighter_chars in (4000, 1500, 500):
            for i in range(1, hard_cutoff):
                if est <= target_tokens:
                    break
                msg = out[i]
                parts = getattr(msg, "parts", None)
                if not parts:
                    continue
                new_parts = []
                changed = False
                for p in parts:
                    pname = getattr(p, "part_kind", "")
                    if pname == "tool-return":
                        text = _text_of(getattr(p, "content", None))
                        if len(text) > tighter_chars:
                            summary = text[:200] + f"\n…（历史预算压缩，原 {len(text)} 字符已省略，需要请重读）"
                            new_parts.append(_replace_in_part(p, content=summary))
                            changed = True
                            continue
                    elif pname == "tool-call":
                        args = getattr(p, "args", None)
                        if len(_text_of(args)) > tighter_chars:
                            tname = str(getattr(p, "tool_name", "") or "")
                            new_args, saved = _compress_str_replace_args(tname, args)
                            if saved > 0:
                                new_parts.append(_replace_in_part(p, args=new_args))
                                changed = True
                                continue
                            if isinstance(args, dict):
                                slim = {k: (v if isinstance(v, (int, bool)) or (isinstance(v, str) and len(v) < 120) else f"<{len(_text_of(v))} chars omitted>") for k, v in args.items()}
                                new_parts.append(_replace_in_part(p, args=slim))
                                changed = True
                                continue
                    new_parts.append(p)
                if changed:
                    out[i] = _replace_in_part(msg, parts=new_parts)
            est = total_tokens()
            if est <= target_tokens:
                break
        logger.info("context budget trim: final history est ~%d tokens over %d messages", est, n)

    return out


def history_capabilities() -> list[Any]:
    try:
        from pydantic_ai.capabilities import ProcessHistory
    except ImportError as exc:
        logger.warning("ProcessHistory unavailable (%s); context trimming disabled", exc)
        return []
    return [ProcessHistory(trim_history)]
