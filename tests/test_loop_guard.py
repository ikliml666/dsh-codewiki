"""工具调用死循环局部熔断验证：单次执行隔离、同名补写无残留、子 agent 不连坐父/兄弟。"""
import asyncio
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
for p in (str(ROOT / "lib" / "engine" / "python"), str(ROOT / "vendor" / "fsoft-codewiki")):
    if p not in sys.path:
        sys.path.insert(0, p)

from pydantic_ai import Agent
from pydantic_ai.messages import ModelRequest, ModelResponse, TextPart, ToolCallPart
from pydantic_ai.models.function import FunctionModel

import channel_breaker  # noqa: E402
from codewiki.src.be.api_usage import track_usage, usage_target  # noqa: E402


def _tool_resp(name="read_code_components", args=None):
    return ModelResponse(parts=[
        ToolCallPart(tool_name=name, args=args if args is not None else {"component_ids": ["a.py::A"]}, tool_call_id="t1")
    ])



_FN_HOLDER = {"fn": None}
_SHARED = {}
_SHARED_MODEL = []

def _install_shared(fn):
    import codewiki.src.be.llm_services as llm_services
    _FN_HOLDER["fn"] = fn
    if "breaker" not in _SHARED:
        orig_main = llm_services.create_main_model
        llm_services.create_main_model = lambda cfg: FunctionModel(lambda m, i: _FN_HOLDER["fn"](m, i))
        try:
            _SHARED["breaker"] = channel_breaker.install(3)
        finally:
            llm_services.create_main_model = orig_main
    _SHARED_MODEL.clear()
    _SHARED_MODEL.append(llm_services.create_fallback_models(types.SimpleNamespace(main_model="m", fallback_model="m")))
    return _SHARED["breaker"]


def _usage_limits(n=20):
    from pydantic_ai.usage import UsageLimits
    return UsageLimits(request_limit=n)


class TestLoopGuard(unittest.TestCase):
    def test_leaf_a_loop_does_not_affect_sibling_or_next_run(self):
        b = channel_breaker.ChannelBreaker(limit=10)
        ledger = types.SimpleNamespace(add=lambda *a, **k: None)
        cfg = types.SimpleNamespace(pricing={}, provider="test")

        with track_usage(ledger, cfg, "module_agent", "a"):
            for i in range(5):
                b.note_tools(_tool_resp(args={"component_ids": [f"{i}"]}))
            self.assertFalse(b.tripped)

        with track_usage(ledger, cfg, "module_agent", "a"):
            with self.assertRaises(channel_breaker.LeafLoopTripped):
                for _ in range(6):
                    b.note_tools(_tool_resp(args={"component_ids": ["same"]}))
        self.assertEqual(len(b.stopped_targets), 1)
        self.assertFalse(b.tripped, "叶子级工具循环卡死绝不能触发全局 tripped")

        # 同名页后续补写（新 track_usage 实例）不被上一轮的 stopped_targets 封死
        with track_usage(ledger, cfg, "module_agent", "a"):
            b.note_tools(_tool_resp(args={"component_ids": ["same"]}))
            self.assertFalse(b.tripped)

    def test_no_context_scope_does_not_stick_across_calls(self):
        b = channel_breaker.ChannelBreaker(limit=10)
        for _ in range(6):
            try:
                b.note_tools(_tool_resp(args={"component_ids": ["x"]}))
            except channel_breaker.LeafLoopTripped:
                pass
        self.assertFalse(b.tripped)

    def test_read_only_streak_breaks_locally_after_40_rounds(self):
        b = channel_breaker.ChannelBreaker(limit=10)
        ledger = types.SimpleNamespace(add=lambda *a, **k: None)
        cfg = types.SimpleNamespace(pricing={}, provider="test")
        with track_usage(ledger, cfg, "module_agent", "ro"):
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
        ledger = types.SimpleNamespace(add=lambda *a, **k: None)
        cfg = types.SimpleNamespace(pricing={}, provider="test")
        with track_usage(ledger, cfg, "module_agent", "m"):
            for i in range(45):
                if i % 10 == 5:
                    b.note_tools(_tool_resp("generate_sub_module_documentation", {"module_name": f"child{i}"}))
                else:
                    b.note_tools(_tool_resp(args={"component_ids": [f"m.py::C{i}"]}))
            self.assertFalse(b.tripped)
            self.assertEqual(b.stopped_targets, {})

    def test_sub_agent_trip_does_not_block_parent_or_sibling(self):
        self._run_child(_CHILD_PARENT_CASE)

    def test_submodule_loop_catches_leaf_trip_and_continues_siblings(self):
        self._run_child(_CHILD_SUBMODULE_CASE)

    def _run_child(self, code):
        import subprocess
        env = dict(os.environ, PYTHONPATH=os.pathsep.join([
            str(ROOT / "lib" / "engine" / "python"),
            str(ROOT / "vendor" / "fsoft-codewiki"),
        ]))
        proc = subprocess.run(
            [sys.executable, "-c", code],
            cwd=str(ROOT), env=dict(env, PYTHONIOENCODING="utf-8"), capture_output=True, encoding="utf-8", errors="replace", timeout=120,
        )
        self.assertEqual(proc.returncode, 0, f"子进程验证失败:\n{proc.stdout}\n{proc.stderr}")


_CHILD_PARENT_CASE = r"""
import asyncio, types
from pydantic_ai.messages import ModelRequest, ModelResponse, ToolCallPart
from pydantic_ai.models.function import FunctionModel
import channel_breaker
from codewiki.src.be.api_usage import track_usage, usage_target
import codewiki.src.be.llm_services as llm_services

upstream_calls = []
def fake_fn(messages, info):
    upstream_calls.append(len(upstream_calls) + 1)
    return ModelResponse(parts=[ToolCallPart(tool_name="read_code_components", args={"component_ids": ["x"]}, tool_call_id="t1")])

orig_main = llm_services.create_main_model
llm_services.create_main_model = lambda cfg: FunctionModel(fake_fn)
try:
    breaker = channel_breaker.install(3)
finally:
    llm_services.create_main_model = orig_main

cfg = types.SimpleNamespace(main_model="m", fallback_model="m", pricing={}, provider="test")
ledger = type("L", (), {"add": lambda self, *a, **k: {}})()
guarded = llm_services.create_fallback_models(cfg)

async def hit():
    from pydantic_ai.models import ModelRequestParameters
    return await guarded.request([ModelRequest.user_text_prompt("hi")], None, ModelRequestParameters())

async def run():
    with track_usage(ledger, cfg, "module_agent", "parent"):
        with usage_target("child1"):
            for _ in range(5):
                await hit()
            try:
                await hit()
            except channel_breaker.LeafLoopTripped:
                pass
            else:
                raise AssertionError("6th identical tool call should trip LeafLoopTripped")
            calls_before = len(upstream_calls)
            try:
                await hit()
            except channel_breaker.LeafLoopTripped:
                pass
            else:
                raise AssertionError("stopped scope must raise LeafLoopTripped at entry")
            assert len(upstream_calls) == calls_before, "blocked entry must not call upstream"

        # parent scope must NOT be blocked by child1 trip
        calls_before = len(upstream_calls)
        await hit()
        assert len(upstream_calls) == calls_before + 1, "parent was wrongly blocked by child1 trip"

    # New track_usage with same target name (Step 6.1 retry) must NOT be blocked
    with track_usage(ledger, cfg, "module_agent", "child1"):
        calls_before = len(upstream_calls)
        await hit()
        assert len(upstream_calls) == calls_before + 1, "same-name retry was wrongly blocked"
    assert not breaker.tripped

asyncio.run(run())
print("parent-isolation ok")
"""

_CHILD_SUBMODULE_CASE = r"""
import asyncio, os, sys, tempfile
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart
from pydantic_ai.models.function import FunctionModel
import channel_breaker
from codewiki.src.be.api_usage import track_usage
from codewiki.src.be.dependency_analyzer.models.core import Node
from codewiki.src.be.agent_tools.deps import CodeWikiDeps
from codewiki.src.config import Config

seen = {"c1": 0, "c2": 0}
def fake_fn(messages, info):
    # Look only at the latest user prompt for which sub-module run this is
    texts = [str(getattr(pt, "content", "")) for m in messages if getattr(m, "role", "") == "user" for pt in m.parts]
    text = "\n".join(texts)
    # usage_target prompt is format_user_prompt(module_name=...) -> mentions only its own module name in header
    is_two = "child_two" in text and "Format the documentation for `child_two`" in text or (text.startswith("Write") and "child_two" in text)
    # More robust: track via usage_target target name
    from codewiki.src.be.api_usage import _CONTEXT
    target = getattr(_CONTEXT.get(), "target", "")
    if target == "child_two":
        seen["c2"] += 1
        return ModelResponse(parts=[ToolCallPart(
            tool_name="str_replace_editor",
            args={"working_dir": "docs", "command": "create", "path": "child_two.md", "file_text": "# child_two\n"},
            tool_call_id=f"t2_{seen['c2']}",
        )])
    if target == "child_one":
        seen["c1"] += 1
        return ModelResponse(parts=[ToolCallPart(
            tool_name="read_code_components",
            args={"component_ids": ["a.py::A"]},
            tool_call_id=f"t1_{seen['c1']}",
        )])
    return ModelResponse(parts=[TextPart(content="parent done")])

import codewiki.src.be.llm_services as llm_services
orig_main = llm_services.create_main_model
llm_services.create_main_model = lambda cfg: FunctionModel(fake_fn)
try:
    channel_breaker.install(3)
finally:
    llm_services.create_main_model = orig_main

from codewiki.src.be.agent_tools.generate_sub_module_documentations import generate_sub_module_documentation
assert generate_sub_module_documentation.__doc__ and "Delegate documentation generation" in generate_sub_module_documentation.__doc__, "docstring must remain first statement"


with tempfile.TemporaryDirectory() as tmp:
    repo_dir = os.path.join(tmp, "repo")
    docs_dir = os.path.join(tmp, "docs")
    os.makedirs(repo_dir, exist_ok=True)
    os.makedirs(docs_dir, exist_ok=True)
    cfg = Config(
        repo_path=repo_dir, output_dir=docs_dir, dependency_graph_dir=tmp, docs_dir=docs_dir,
        max_depth=5, llm_base_url="http://localhost", llm_api_key="k", main_model="m", cluster_model="m", fallback_model="m",
        provider="openai-compatible",
    )
    cfg.min_token_per_module = 0
    cfg.max_token_per_module = 100000
    cfg.request_limit = 15
    nodes = {
        "a.py::A": Node(id="a.py::A", name="A", component_type="class", file_path="a.py", relative_path="a.py", source_code="class A: pass"),
        "b.py::B": Node(id="b.py::B", name="B", component_type="class", file_path="b.py", relative_path="b.py", source_code="class B: pass"),
    }
    deps = CodeWikiDeps(
        absolute_docs_path=docs_dir, absolute_repo_path=repo_dir, registry={}, components=nodes,
        path_to_current_module=["parent"], current_module_name="parent",
        module_tree={"parent": {"components": ["a.py::A", "b.py::B"], "children": {}}},
        max_depth=5, current_depth=0, config=cfg, custom_instructions="",
        scope_component_ids=["a.py::A", "b.py::B"],
    )
    ledger = type("L", (), {"add": lambda self, *a, **k: {}})()
    with track_usage(ledger, cfg, "module_agent", "parent"):
        report = asyncio.run(generate_sub_module_documentation(type("C", (), {"deps": deps})(), {
            "child_one": ["a.py::A"],
            "child_two": ["b.py::B"],
        }))
        assert channel_breaker._current_target_label() == "parent"
    print("c1=", seen["c1"], "c2=", seen["c2"], "report=", report)
    assert seen["c1"] >= 6, f"child_one did not trip loop breaker: {seen}"
    assert seen["c2"] >= 1, f"child_two did not run after child_one tripped: {seen}"
    found = [f for root, _, fs in os.walk(docs_dir) for f in fs if f.endswith("child_two.md") or "child_two" in f]
    assert found, f"child_two page missing in {os.listdir(docs_dir)}"
print("submodule-continue ok")
"""


if __name__ == "__main__":
    unittest.main()
