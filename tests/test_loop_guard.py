"""重复工具调用死循环与只读不写死循环熔断验证。"""
import asyncio
import sys
import types
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
for p in (str(ROOT / "lib" / "engine" / "python"), str(ROOT / "vendor" / "fsoft-codewiki")):
    sys.path.insert(0, p)

from pydantic_ai.messages import ModelRequest, ModelResponse, ToolCallPart, ToolReturnPart  # noqa: E402

import channel_breaker  # noqa: E402


def _fake_model_response(tool_name="read_code_components", ids=None):
    return ModelResponse(parts=[
        ToolCallPart(tool_name=tool_name, args={"component_ids": ids or ["a.py::A"]}, tool_call_id="t1")
    ])


class TestLoopGuard(unittest.TestCase):
    def test_channel_breaker_catches_identical_tool_loop_per_target(self):
        b = channel_breaker.ChannelBreaker(limit=10)
        b.tripped = False
        # 直接调 note_tools，用 SimpleNamespace 伪造 api_usage._CONTEXT 的 target
        from codewiki.src.be import api_usage
        for target in ("leafA", "leafB"):
            ctx = types.SimpleNamespace(target=target)
            token = api_usage._CONTEXT.set(ctx)
            try:
                for i in range(5):
                    b.note_tools(_fake_model_response(ids=[f"{target}.py::X"]))
                self.assertFalse(b.tripped, f"{target} 连续 5 次重复不应触发阈值 6")
            finally:
                api_usage._CONTEXT.reset(token)

        # 第 6 次 leafA 继续重复相同调用 -> 熔断
        ctx = types.SimpleNamespace(target="leafA")
        token = api_usage._CONTEXT.set(ctx)
        try:
            with self.assertRaises(channel_breaker.ChannelBreakerTripped):
                b.note_tools(_fake_model_response(ids=["leafA.py::X"]))
        finally:
            api_usage._CONTEXT.reset(token)
        self.assertTrue(b.tripped)



    def test_read_only_streak_breaks_after_40_rounds(self):
        b = channel_breaker.ChannelBreaker(limit=10)
        from codewiki.src.be import api_usage
        ctx = types.SimpleNamespace(target="reader")
        token = api_usage._CONTEXT.set(ctx)
        try:
            for i in range(39):
                # 每次读不同 id，避免触发「完全相同」6 次熔断，专测只读不写
                b.note_tools(_fake_model_response(ids=[f"m.py::C{i}"]))
            self.assertFalse(b.tripped)
            # 中间插入一次写入会重置只读计数
            b.note_tools(ModelResponse(parts=[ToolCallPart(tool_name="str_replace_editor", args={"command": "create", "path": "x.md", "file_text": "hi"}, tool_call_id="w")]))
            # 模拟 str_replace_editor create 参数格式（ids 参数被覆盖为 file_text 不影响 _is_write_call 只看 command）
        finally:
            api_usage._CONTEXT.reset(token)

        # 新实例干净测 40 次只读
        b2 = channel_breaker.ChannelBreaker(limit=10)
        token = api_usage._CONTEXT.set(types.SimpleNamespace(target="reader2"))
        try:
            for i in range(39):
                b2.note_tools(ModelResponse(parts=[ToolCallPart(tool_name="str_replace_editor", args={"command": "view", "path": f"f{i}.md"}, tool_call_id="v")]))
            self.assertFalse(b2.tripped)
            with self.assertRaises(channel_breaker.ChannelBreakerTripped):
                b2.note_tools(ModelResponse(parts=[ToolCallPart(tool_name="str_replace_editor", args={"command": "view", "path": "last.md"}, tool_call_id="v")]))
        finally:
            api_usage._CONTEXT.reset(token)


if __name__ == "__main__":
    unittest.main()
