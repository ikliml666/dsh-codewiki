"""context_budget 历史裁剪与叶子写集/父总览刷新的单元测试。"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "lib" / "engine" / "python"))

from pydantic_ai.messages import ModelRequest, ModelResponse, TextPart, ToolCallPart, ToolReturnPart

from context_budget import trim_history


def _call_msg(tcid: str, name: str, args):
    return ModelResponse(parts=[ToolCallPart(tool_name=name, args=args, tool_call_id=tcid)])


def _ret_msg(tcid: str, name: str, content: str):
    return ModelRequest(parts=[ToolReturnPart(tool_name=name, content=content, tool_call_id=tcid)])


def _assert_tool_pairs(test: unittest.TestCase, messages):
    call_ids = set()
    for m in messages:
        for p in m.parts:
            tcid = getattr(p, "tool_call_id", None)
            if tcid is None:
                continue
            if p.part_kind == "tool-call":
                call_ids.add(tcid)
            else:
                test.assertIn(tcid, call_ids, f"dangling tool return {tcid}")


class TrimHistoryTests(unittest.TestCase):
    def test_compresses_old_large_returns_and_str_replace_args(self):
        big_body = "x" * 30000
        args = {"command": "str_replace", "path": "a.md", "old_str": "o" * 20000, "new_str": big_body}
        messages = [
            ModelRequest.user_text_prompt("initial task"),
            _call_msg("c1", "str_replace_editor", args),
            _ret_msg("c1", "str_replace_editor", big_body),
            _call_msg("c2", "view", {"command": "view"}),
            _ret_msg("c2", "view", big_body),
        ]
        # recent messages containing the very large returns are still within keep_recent,
        # so pad enough trailing turns to push c1/c2 before cutoff.
        for i in range(8):
            messages.append(_call_msg(f"t{i}", "view", {"path": f"f{i}.py"}))
            messages.append(_ret_msg(f"t{i}", "view", "ok"))

        trimmed = trim_history(messages, keep_recent=10, max_return_chars=4000, max_args_chars=6000)
        self.assertEqual(len(trimmed), len(messages))
        self.assertEqual(trimmed[0].parts[0].content, "initial task")

        call1 = trimmed[1].parts[0]
        self.assertIsInstance(call1.args, dict)
        self.assertLess(len(call1.args["new_str"]), 1000)
        self.assertEqual(call1.args["path"], "a.md")
        self.assertLess(len(trimmed[2].parts[0].content), 1000)
        self.assertLess(len(trimmed[4].parts[0].content), 1000)
        # 最近窗口内的工具结果保持原样
        self.assertEqual(trimmed[-1].parts[0].content, "ok")
        _assert_tool_pairs(self, trimmed)

    def test_handles_json_string_args(self):
        raw = json.dumps({"command": "str_replace", "path": "a.md", "new_str": "z" * 15000})
        messages = [ModelRequest.user_text_prompt("start")]
        for i in range(12):
            messages.append(_call_msg(f"c{i}", "str_replace_editor", raw))
            messages.append(_ret_msg(f"c{i}", "str_replace_editor", "y" * 15000))
        trimmed = trim_history(messages, keep_recent=2, max_return_chars=3000, max_args_chars=4000)
        parsed = json.loads(trimmed[1].parts[0].args)
        self.assertLess(len(parsed["new_str"]), 1000)
        self.assertLess(len(trimmed[2].parts[0].content), 1000)
        _assert_tool_pairs(self, trimmed)

    def test_budget_pressure_keeps_head_and_recent_tail(self):
        messages = [ModelRequest.user_text_prompt("KEEP_THIS_TASK_PROMPT")]
        for i in range(40):
            messages.append(_call_msg(f"c{i}", "str_replace_editor", {"command": "str_replace", "new_str": "n" * 6000}))
            messages.append(_ret_msg(f"c{i}", "str_replace_editor", "r" * 15000))
        messages.append(ModelResponse(parts=[TextPart(content="FINAL_TAIL_MARKER")]))

        trimmed = trim_history(messages, keep_recent=4, max_return_chars=40000, max_args_chars=40000, max_tokens=40000, target_tokens=8000)
        self.assertEqual(trimmed[0].parts[0].content, "KEEP_THIS_TASK_PROMPT")
        self.assertEqual(trimmed[-1].parts[0].content, "FINAL_TAIL_MARKER")
        total_chars = sum(
            len(getattr(p, "content", "") or "") + len(str(getattr(p, "args", "") or ""))
            for m in trimmed
            for p in m.parts
        )
        self.assertLess(total_chars, sum(6000 + 15000 for _ in range(40)) // 2)
        _assert_tool_pairs(self, trimmed)

    def test_real_pydantic_ai_agent_runs_with_capability(self):
        from pydantic_ai import Agent
        from pydantic_ai.models.test import TestModel
        from context_budget import history_capabilities

        caps = history_capabilities()
        self.assertTrue(caps, "ProcessHistory capability must be available")

        async def main():
            agent = Agent(TestModel(call_tools=[]), capabilities=caps)
            res = await agent.run("hello")
            return res

        asyncio.run(main())


class VendorOrchestratorChangesTests(unittest.TestCase):
    def test_write_roles_only_leaf_and_recluster_keeps_children_on_empty(self):
        from codewiki.src.be.updater.orchestrator import IncrementalUpdater

        src = Path(sys.modules[IncrementalUpdater.__module__].__file__).read_text(encoding="utf-8")
        self.assertIn("for p in (stem,)", src)
        self.assertIn("if not sub:\n                continue", src)
        self.assertIn("await self._refresh_changed_overviews(new_tree, new_graph, removed_all)", src)

    def test_refresh_overviews_only_touches_ancestor_chains(self):
        import tempfile
        from unittest.mock import AsyncMock
        from codewiki.src.be.updater.orchestrator import IncrementalUpdater

        up = IncrementalUpdater.__new__(IncrementalUpdater)
        up.docs_dir = tempfile.gettempdir()
        up.doc_generator = SimpleNamespace(generate_parent_module_docs=AsyncMock())
        up.record = SimpleNamespace(
            pages_written=["child_a"],
            detector_notes=[],
            add_call=lambda cost: None,
        )
        new_tree = {
            "parent_x": {
                "children": {
                    "child_a": {"components": ["a"], "children": {}},
                    "child_b": {"components": ["b"], "children": {}},
                },
                "components": [],
            },
            "unrelated_parent": {
                "children": {"other_leaf": {"components": ["z"], "children": {}}},
                "components": [],
            },
        }
        asyncio.run(up._refresh_changed_overviews(new_tree, {}, set()))
        calls = up.doc_generator.generate_parent_module_docs.await_args_list
        paths = [c.args[0] for c in calls]
        self.assertEqual(paths, [["parent_x"], []], f"unexpected refreshed overview paths: {paths}")
        self.assertTrue(all(c.kwargs.get("force") is True for c in calls))


if __name__ == "__main__":
    unittest.main()
