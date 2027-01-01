"""工具调用死循环局部熔断验证：单叶子卡死不连坐整轮，且作用域随 run 结束失效。"""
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


def _tool_resp(name="read_code_components", args=None):
    return ModelResponse(parts=[
        ToolCallPart(tool_name=name, args=args if args is not None else {"component_ids": ["a.py::A"]}, tool_call_id="t1")
    ])


def _usage_limits(n=2):
    from pydantic_ai.usage import UsageLimits
    return UsageLimits(request_limit=n)


class TestLoopGuard(unittest.TestCase):
    def test_leaf_a_loop_does_not_affect_sibling_or_next_run(self):
        b = channel_breaker.ChannelBreaker(limit=10)
        with channel_breaker.leaf_run_scope():
            for i in range(5):
                b.note_tools(_tool_resp(args={"component_ids": [f"{i}"]}))
            self.assertFalse(b.tripped)
        scope_a = None
        with channel_breaker.leaf_run_scope() as scope_a:
            with self.assertRaises(channel_breaker.LeafLoopTripped):
                for _ in range(6):
                    b.note_tools(_tool_resp(args={"component_ids": ["same"]}))
        self.assertIn(scope_a, b.stopped_targets)
        self.assertFalse(b.tripped, "叶子级工具循环卡死绝不能触发全局 tripped")

        # 增量叶子都不设 api_usage._CONTEXT，但每个新 run 的 scope 必须彼此独立
        with channel_breaker.leaf_run_scope():
            for i in range(10):
                b.note_tools(_tool_resp(args={"component_ids": [f"y{i}"]}))
            self.assertFalse(b.tripped)

        # 同名页/下一轮新 run 是新 scope，不会被上一轮的 stopped_targets 永久封死
        with channel_breaker.leaf_run_scope():
            b.note_tools(_tool_resp(args={"component_ids": ["same"]}))
            self.assertFalse(b.tripped)

    def test_read_only_streak_breaks_locally_after_40_rounds(self):
        b = channel_breaker.ChannelBreaker(limit=10)
        with channel_breaker.leaf_run_scope():
            for i in range(5):
                b.note_tools(_tool_resp(args={"component_ids": [f"m.py::C{i}"]}))
            b.note_tools(_tool_resp("str_replace_editor", {"command": "create", "path": "x.md", "file_text": "hi"}))
            for i in range(39):
                b.note_tools(_tool_resp("str_replace_editor", {"command": "view", "path": f"f{i}.md"}))
            with self.assertRaises(channel_breaker.LeafLoopTripped):
                b.note_tools(_tool_resp("str_replace_editor", {"command": "view", "path": "last.md"}))
            self.assertFalse(b.tripped)
            self.assertEqual(len(b.stopped_targets), 1)

    def test_generate_sub_module_documentation_counts_as_write(self):
        b = channel_breaker.ChannelBreaker(limit=10)
        with channel_breaker.leaf_run_scope():
            for i in range(45):
                if i % 10 == 5:
                    b.note_tools(_tool_resp("generate_sub_module_documentation", {"module_name": f"child{i}"}))
                else:
                    b.note_tools(_tool_resp(args={"component_ids": [f"m.py::C{i}"]}))
            self.assertFalse(b.tripped)
            self.assertEqual(b.stopped_targets, {})

    def test_guarded_model_stops_current_scope_only(self):
        from pydantic_ai import Agent
        from pydantic_ai.models.function import FunctionModel

        upstream_calls = []
        orig_main = llm_main = None

        def fake_fn(messages, info):
            upstream_calls.append(len(upstream_calls) + 1)
            return _tool_resp(args={"component_ids": ["x"]})

        import codewiki.src.be.llm_services as llm_services
        orig_main = llm_services.create_main_model
        llm_services.create_main_model = lambda cfg: FunctionModel(fake_fn)
        try:
            channel_breaker.install(3)
            guarded = llm_services.create_fallback_models(types.SimpleNamespace(main_model="m", fallback_model="m"))
        finally:
            llm_services.create_main_model = orig_main

        # 在一个 run 内跑满 6 次相同工具调用触发 LeafLoopTripped
        def agent_with_tool():
            a = Agent(guarded)

            @a.tool_plain
            def read_code_components(component_ids: list[str]) -> str:
                return "code content"

            return a

        with channel_breaker.leaf_run_scope():
            async def run_stuck():
                await agent_with_tool().run("hi", usage_limits=_usage_limits(10))
            with self.assertRaises(Exception) as ctx:
                asyncio.run(run_stuck())
            cur, tripped_seen = ctx.exception, False
            while cur is not None:
                if isinstance(cur, channel_breaker.LeafLoopTripped):
                    tripped_seen = True
                cur = cur.__cause__ or cur.__context__
            self.assertTrue(tripped_seen, f"应传播 LeafLoopTripped，实际: {ctx.exception}")
            calls_before = len(upstream_calls)
            # 同一 scope 内（调用方内部 catch 后继续循环）再发请求会被入口拦截且不发上游
            with self.assertRaises(channel_breaker.LeafLoopTripped):
                asyncio.run(guarded.request([ModelRequest.user_text_prompt("again")], None, None))
            self.assertEqual(len(upstream_calls), calls_before)

        # 下一个新 scope（下一个增量叶子）正常透传上游
        with channel_breaker.leaf_run_scope():
            calls_before = len(upstream_calls)
            try:
                asyncio.run(agent_with_tool().run("hi", usage_limits=_usage_limits(2)))
            except Exception:
                pass
            self.assertGreater(len(upstream_calls), calls_before)
            self.assertFalse(guarded.wrapped is None)


if __name__ == "__main__":
    unittest.main()
