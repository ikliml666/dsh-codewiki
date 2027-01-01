"""工具调用死循环局部熔断验证：单叶子卡死不连坐整轮。"""
import asyncio
import sys
import types
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
for p in (str(ROOT / "lib" / "engine" / "python"), str(ROOT / "vendor" / "fsoft-codewiki")):
    sys.path.insert(0, p)

from pydantic_ai.messages import ModelRequest, ModelResponse, ToolCallPart  # noqa: E402

import channel_breaker  # noqa: E402


def _fake_model_response(tool_name="read_code_components", ids=None):
    return ModelResponse(parts=[
        ToolCallPart(tool_name=tool_name, args={"component_ids": ids or ["a.py::A"]}, tool_call_id="t1")
    ])


def pydantic_ai_usage_limits():
    from pydantic_ai.usage import UsageLimits
    return UsageLimits(request_limit=2)


class TestLoopGuard(unittest.TestCase):
    def test_identical_tool_loop_stops_only_that_leaf(self):
        b = channel_breaker.ChannelBreaker(limit=10)
        from codewiki.src.be import api_usage

        for target in ("leafA", "leafB"):
            token = api_usage._CONTEXT.set(types.SimpleNamespace(target=target))
            try:
                for _ in range(5):
                    b.note_tools(_fake_model_response(ids=[f"{target}.py::X"]))
                self.assertFalse(b.tripped, f"{target} 连续 5 次重复不应触发阈值 6")
            finally:
                api_usage._CONTEXT.reset(token)

        token = api_usage._CONTEXT.set(types.SimpleNamespace(target="leafA"))
        try:
            with self.assertRaises(channel_breaker.LeafLoopTripped):
                b.note_tools(_fake_model_response(ids=["leafA.py::X"]))
            self.assertFalse(b.tripped, "叶子级工具循环卡死绝不能触发全局 tripped")
            self.assertIn("leafA", b.stopped_targets)
        finally:
            api_usage._CONTEXT.reset(token)

        # leafB 不受影响，继续正常写；leafA 再调 note_tools 直接忽略不重复计
        token = api_usage._CONTEXT.set(types.SimpleNamespace(target="leafB"))
        try:
            for i in range(10):
                b.note_tools(_fake_model_response(ids=[f"leafB.py::Y{i}"]))
            self.assertFalse(b.tripped)
        finally:
            api_usage._CONTEXT.reset(token)

    def test_read_only_streak_breaks_locally_after_40_rounds(self):
        b = channel_breaker.ChannelBreaker(limit=10)
        from codewiki.src.be import api_usage
        token = api_usage._CONTEXT.set(types.SimpleNamespace(target="reader"))
        try:
            for i in range(39):
                b.note_tools(_fake_model_response(ids=[f"m.py::C{i}"]))
            b.note_tools(ModelResponse(parts=[ToolCallPart(tool_name="str_replace_editor", args={"command": "create", "path": "x.md", "file_text": "hi"}, tool_call_id="w")]))
            for i in range(39):
                b.note_tools(ModelResponse(parts=[ToolCallPart(tool_name="str_replace_editor", args={"command": "view", "path": f"f{i}.md"}, tool_call_id="v")]))
            with self.assertRaises(channel_breaker.LeafLoopTripped):
                b.note_tools(ModelResponse(parts=[ToolCallPart(tool_name="str_replace_editor", args={"command": "view", "path": "last.md"}, tool_call_id="v")]))
            self.assertFalse(b.tripped)
            self.assertIn("reader", b.stopped_targets)
        finally:
            api_usage._CONTEXT.reset(token)

    def test_generate_sub_module_documentation_counts_as_write(self):
        b = channel_breaker.ChannelBreaker(limit=10)
        from codewiki.src.be import api_usage
        token = api_usage._CONTEXT.set(types.SimpleNamespace(target="parent_mod"))
        try:
            for i in range(45):
                if i % 10 == 5:
                    b.note_tools(ModelResponse(parts=[ToolCallPart(tool_name="generate_sub_module_documentation", args={"module_name": f"child{i}"}, tool_call_id="s")]))
                else:
                    b.note_tools(_fake_model_response(ids=[f"m.py::C{i}"]))
            self.assertFalse(b.tripped)
            self.assertEqual(b.stopped_targets, {})
        finally:
            api_usage._CONTEXT.reset(token)

    def test_guarded_model_blocks_stopped_leaf_without_calling_upstream(self):
        from codewiki.src.be import api_usage, llm_services
        from pydantic_ai.models.function import FunctionModel

        upstream_calls = []
        orig_main = llm_services.create_main_model

        def fake_fn(messages, info):
            upstream_calls.append(len(upstream_calls) + 1)
            return ModelResponse(parts=[ToolCallPart(tool_name="read_code_components", args={"component_ids": ["x"]}, tool_call_id="c")])

        captured = {}
        orig_factory = llm_services.create_fallback_models

        def fake_main_factory(cfg):
            m = FunctionModel(fake_fn)
            captured["m"] = m
            return m

        llm_services.create_main_model = fake_main_factory
        breaker = channel_breaker.install(3)
        # install 已把 llm_services.create_fallback_models 换成 factory，直接调用它得到 GuardedModel
        guarded = llm_services.create_fallback_models(types.SimpleNamespace(main_model="m", fallback_model="m"))
        llm_services.create_main_model = orig_main

        # 先把 leafA 打入局部熔断
        token = api_usage._CONTEXT.set(types.SimpleNamespace(target="leafA"))
        try:
            for _ in range(6):
                breaker.note_tools(_fake_model_response(ids=["same"]))
        except channel_breaker.LeafLoopTripped:
            pass
        finally:
            api_usage._CONTEXT.reset(token)

        from pydantic_ai import Agent

        # leafA 再次发请求：必须在入口抛 LeafLoopTripped 且不调用底层模型
        token = api_usage._CONTEXT.set(types.SimpleNamespace(target="leafA"))
        try:
            async def run_leaf_a():
                with api_usage.track_usage(types.SimpleNamespace(config=None), None, "test", "leafA"):
                    await Agent(guarded).run("hi")
            try:
                asyncio.run(run_leaf_a())
            except Exception as e:
                cur = e
                seen_leaf_trip = False
                while cur is not None:
                    if isinstance(cur, channel_breaker.LeafLoopTripped):
                        seen_leaf_trip = True
                    cur = cur.__cause__ or cur.__context__
                self.assertTrue(seen_leaf_trip, f"应传播 LeafLoopTripped，实际: {type(e)}: {e}")
            self.assertEqual(upstream_calls, [])
        finally:
            api_usage._CONTEXT.reset(token)

        # leafB 发请求：正常透传到上游模型（上游返回工具调用，Agent 循环直到无工具或 request_limit）
        token = api_usage._CONTEXT.set(types.SimpleNamespace(target="leafB"))
        try:
            upstream_calls.clear()
            try:
                asyncio.run(Agent(guarded).run("hi", usage_limits=pydantic_ai_usage_limits()))
            except Exception:
                pass
            self.assertGreaterEqual(len(upstream_calls), 1)
            self.assertFalse(breaker.tripped)
        finally:
            api_usage._CONTEXT.reset(token)
        _ = captured, orig_factory


if __name__ == "__main__":
    unittest.main()
