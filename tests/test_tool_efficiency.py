"""工具调用效率测试：批量/并行提示词与工具描述、Mermaid 校验缓存与 3.12 远程跳过、
旧 read_code_components 结果的历史压缩。"""

from __future__ import annotations

import asyncio
import sys
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

REPO_ROOT = Path(__file__).resolve().parents[1]
VENDOR_SRC = REPO_ROOT / "vendor" / "fsoft-codewiki"
ENGINE_PY = REPO_ROOT / "lib" / "engine" / "python"
for p in (str(VENDOR_SRC), str(ENGINE_PY)):
    if p not in sys.path:
        sys.path.insert(0, p)

from pydantic_ai.messages import ModelRequest, ToolReturnPart  # noqa: E402

from codewiki.src.be import utils as mermaid_utils  # noqa: E402
from codewiki.src.be.agent_tools.read_code_components import read_code_components_tool  # noqa: E402
from codewiki.src.be.agent_tools.str_replace_editor import str_replace_editor_tool  # noqa: E402
from codewiki.src.be.prompt_template import (  # noqa: E402
    TOOL_EFFICIENCY_GUIDE,
    format_leaf_system_prompt,
    format_system_prompt,
)
from codewiki.src.be.updater.prompts import (  # noqa: E402
    UPDATE_LEAF_SYSTEM_PROMPT,
    format_stale_fix_system_prompt,
    format_update_system_prompt,
    format_update_user_prompt,
)
from history_compaction import compact_messages, estimate_messages_tokens  # noqa: E402


def _component_request(ids: list[str], lines: int = 5) -> ModelRequest:
    blocks = [
        f"# Component {cid}:\n" + "\n".join(f"line {n} of {cid}" for n in range(lines))
        for cid in ids
    ]
    return ModelRequest(
        parts=[
            ToolReturnPart(
                tool_name="read_code_components",
                content="\n".join(blocks),
                tool_call_id="call_1",
            )
        ]
    )


class ToolEfficiencyPromptTests(unittest.TestCase):
    def test_generation_prompts_carry_batch_guide(self):
        self.assertIn("parallel tool calls", TOOL_EFFICIENCY_GUIDE)
        for prompt in (
            format_system_prompt("mod"),
            format_leaf_system_prompt("mod"),
        ):
            self.assertIn("<TOOL_EFFICIENCY>", prompt)
            self.assertIn("parallel tool calls", prompt)

    def test_update_and_stale_prompts_carry_batch_guide(self):
        self.assertIn("<TOOL_EFFICIENCY>", format_update_system_prompt("leaf", None))
        self.assertIn("<TOOL_EFFICIENCY>", format_update_system_prompt("leaf", "zt"))
        self.assertIn("<TOOL_EFFICIENCY>", format_stale_fix_system_prompt(None))
        self.assertIn("<TOOL_EFFICIENCY>", format_stale_fix_system_prompt("zt"))

    def test_update_prompt_skips_viewing_the_inlined_leaf_page(self):
        self.assertIn("CURRENT_LEAF_PAGE", UPDATE_LEAF_SYSTEM_PROMPT)
        self.assertIn("do not view it", UPDATE_LEAF_SYSTEM_PROMPT)

    def test_update_user_prompt_actually_inlines_leaf_page(self):
        report = SimpleNamespace(
            own=[], up=[], context=[], refch=[], entered=[], left=[],
            children_added=[], children_removed=[], reclustered=False,
        )
        prompt = format_update_user_prompt(
            leaf_name="mod",
            mode="edit",
            roles={"mod": ["leaf"]},
            report=report,
            diff=SimpleNamespace(record_for=lambda cid: None),
            tree={"mod": {"components": []}},
            component_ids=[],
            graph={},
            leaf_page_text="UNIQUE_LEAF_BODY",
            page_paths={"mod": "mod.md"},
        )
        self.assertIn("UNIQUE_LEAF_BODY", prompt)

    def test_tool_descriptions_ask_for_batched_calls(self):
        self.assertIn("ONE call", read_code_components_tool.description)
        self.assertIn("Batch independent calls", str_replace_editor_tool.description)


class MermaidValidationTests(unittest.TestCase):
    TEMPLATE = "```mermaid\nflowchart TD\n  A[Start] --> B[End]\n```\n"

    def setUp(self):
        mermaid_utils._DIAGRAM_VALIDATION_CACHE.clear()

    def test_remote_timeout_is_short_and_latches(self):
        old_broken = mermaid_utils._MERMAID_PY_BROKEN
        old_timeout = mermaid_utils._MERMAID_REMOTE_TIMEOUT
        try:
            mermaid_utils._MERMAID_PY_BROKEN = False
            mermaid_utils._MERMAID_REMOTE_TIMEOUT = 0.05

            def slow(_content):
                time.sleep(1)
                return mermaid_utils.DiagramResult("valid")

            with patch.object(mermaid_utils, "_PYTHONMONKEY_BROKEN", True), patch.object(
                mermaid_utils, "_parse_via_mermaid_py", side_effect=slow
            ):
                started = time.monotonic()
                report = asyncio.run(mermaid_utils.validate_mermaid_content(self.TEMPLATE))
                elapsed = time.monotonic() - started
            self.assertLess(elapsed, 0.5, f"remote timeout not enforced: {elapsed:.2f}s")
            self.assertTrue(mermaid_utils._MERMAID_PY_BROKEN)
            self.assertEqual(len(report.unavailable), 1)
        finally:
            mermaid_utils._MERMAID_PY_BROKEN = old_broken
            mermaid_utils._MERMAID_REMOTE_TIMEOUT = old_timeout

    def test_same_diagram_is_validated_once(self):
        calls = []

        async def fake_validate(content):
            calls.append(content)
            return mermaid_utils.DiagramResult("valid")

        with patch.object(mermaid_utils, "_validate_diagram_uncached", side_effect=fake_validate):
            asyncio.run(mermaid_utils.validate_mermaid_content(self.TEMPLATE))
            asyncio.run(mermaid_utils.validate_mermaid_content(self.TEMPLATE))
        self.assertEqual(len(calls), 1)

    def test_unavailable_is_not_cached(self):
        calls = []

        async def fake_validate(content):
            calls.append(content)
            return mermaid_utils.DiagramResult("unavailable", "renderer offline")

        with patch.object(mermaid_utils, "_validate_diagram_uncached", side_effect=fake_validate):
            asyncio.run(mermaid_utils.validate_mermaid_content(self.TEMPLATE))
            asyncio.run(mermaid_utils.validate_mermaid_content(self.TEMPLATE))
        self.assertEqual(len(calls), 2)


class ComponentReadCompactionTests(unittest.TestCase):
    def test_old_component_reads_are_compacted_and_recent_kept(self):
        prefix = [ModelRequest(parts=[]), ModelRequest(parts=[])]
        messages = prefix + [
            _component_request(["a.py::A"]),
            _component_request(["b.py::B", "c.py::C"]),
            _component_request(["d.py::D"]),
        ]
        out, dropped = compact_messages(messages, keep_recent=1)
        self.assertEqual(dropped, 2)
        self.assertIn("a.py::A", str(out[2].parts[0].content))
        self.assertIn("omitted", str(out[2].parts[0].content))
        self.assertIn("read_code_components(a.py::A) output omitted", str(out[2].parts[0].content))
        self.assertNotIn("again with the ids", str(out[2].parts[0].content))
        self.assertIn("b.py::B, c.py::C", str(out[3].parts[0].content))
        self.assertIn("line 0 of d.py::D", str(out[4].parts[0].content))

    def test_original_messages_are_not_mutated(self):
        messages = [
            ModelRequest(parts=[]),
            ModelRequest(parts=[]),
            _component_request(["a.py::A"]),
            _component_request(["b.py::B"]),
        ]
        before = str(messages[2].parts[0].content)
        compact_messages(messages, keep_recent=0)
        self.assertEqual(str(messages[2].parts[0].content), before)


class AutoCompactionTests(unittest.TestCase):
    """预算触发与扩大范围的压缩（对齐 live-compact / Penro Loop 的自动压缩控制）。"""

    @staticmethod
    def _tool_req(name, content):
        return ModelRequest(parts=[ToolReturnPart(tool_name=name, content=content, tool_call_id="call")])

    def test_generic_large_tool_return_compacted_outside_keep_window(self):
        big = "x" * 2000
        messages = [
            ModelRequest(parts=[]),
            ModelRequest(parts=[]),
            self._tool_req("str_replace_editor", big),
            self._tool_req("str_replace_editor", big),
            self._tool_req("str_replace_editor", big),
        ]
        out, dropped = compact_messages(messages, keep_recent=2)
        self.assertEqual(dropped, 1)
        self.assertIn("Old environment output for str_replace_editor", out[2].parts[0].content)
        # 编辑工具的大返回不能用「再调用一次」的提示，否则模型可能重复执行编辑
        self.assertIn("command=view and view_range", out[2].parts[0].content)
        self.assertNotIn("Call str_replace_editor again", out[2].parts[0].content)
        self.assertEqual(out[3].parts[0].content, big)

    def test_small_tool_return_not_compacted(self):
        messages = [
            ModelRequest(parts=[]),
            ModelRequest(parts=[]),
            self._tool_req("str_replace_editor", "ok"),
            self._tool_req("str_replace_editor", "x" * 2000),
        ]
        out, dropped = compact_messages(messages, keep_recent=0, budget_tokens=0)
        self.assertEqual(dropped, 1)
        self.assertEqual(out[2].parts[0].content, "ok")

    def test_budget_triggers_compaction_inside_keep_window(self):
        big = "x" * 8000
        messages = [ModelRequest(parts=[]), ModelRequest(parts=[])] + [
            self._tool_req("read_code_components", f"# Component a{i}.py::A{i}:\n" + big)
            for i in range(4)
        ]
        out0, dropped0 = compact_messages(messages, keep_recent=10, budget_tokens=0)
        self.assertEqual(dropped0, 0)

        total = estimate_messages_tokens(messages)
        budget = total // 2
        out, dropped = compact_messages(messages, keep_recent=10, budget_tokens=budget)
        self.assertGreater(dropped, 0)
        self.assertLessEqual(estimate_messages_tokens(out), budget)
        # 最新的候选原样保留，开头保护前缀不动
        self.assertIn("a3.py::A3", out[-1].parts[0].content)
        self.assertEqual(out[0].parts, messages[0].parts)

    def test_budget_not_triggered_below_threshold(self):
        big = "x" * 8000
        messages = [ModelRequest(parts=[]), ModelRequest(parts=[])] + [
            self._tool_req("read_code_components", f"# Component a{i}.py::A{i}:\n" + big)
            for i in range(2)
        ]
        out, dropped = compact_messages(messages, keep_recent=10, budget_tokens=1_000_000)
        self.assertEqual(dropped, 0)
        self.assertIs(out, messages)


if __name__ == "__main__":
    unittest.main()
