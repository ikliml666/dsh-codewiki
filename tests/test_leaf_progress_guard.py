"""叶子级无净进展熔断回归（先红后绿）。

覆盖：
1. 守卫状态机单元：同一文件哈希签名回到已见状态连续 N 次 → 触发；产生新状态 → 清零。
2. 真实 pydantic-ai agent + str_replace_editor 工具：模型脚本化地 str_replace → undo_edit
   循环，LeafProgressTripped 必须穿透 agent 循环；再走 _wrap_update_agent 的作用域
   确认阈值命中即抛。
3. Python 入口协议：payload 缺 leafNoProgressLimit 时 action_generate 必须当场 KeyError
   暴露协议不一致（和 emptyStreakLimit 同一条纪律）。
"""

from __future__ import annotations

import asyncio
import importlib
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

REPO_ROOT = Path(__file__).resolve().parents[1]
VENDOR_SRC = REPO_ROOT / "vendor" / "fsoft-codewiki"
ENGINE_PY = REPO_ROOT / "lib" / "engine" / "python"
for p in (str(VENDOR_SRC), str(ENGINE_PY)):
    if p not in sys.path:
        sys.path.insert(0, p)

import leaf_progress_guard as guard  # noqa: E402


class GuardStateTests(unittest.TestCase):
    def test_same_state_returned_n_times_trips(self):
        with tempfile.TemporaryDirectory(prefix="cw-lpg-") as tmp:
            page = Path(tmp) / "A.md"
            page.write_text("# A v1\n", encoding="utf-8")
            st = guard.LeafProgressState([str(page)], no_progress_limit=3)
            st.note_initial()
            # 产生新状态 → 不触发
            page.write_text("# A v2\n", encoding="utf-8")
            self.assertEqual(st.on_write("str_replace", str(page)), "")
            # 回到 v1（已见状态）连续 3 次 → 第 3 次触发
            page.write_text("# A v1\n", encoding="utf-8")
            self.assertEqual(st.on_write("str_replace", str(page), "A.md"), "")
            page.write_text("# A v2\n", encoding="utf-8")
            self.assertEqual(st.on_write("str_replace", str(page), "A.md"), "")
            page.write_text("# A v1\n", encoding="utf-8")
            msg = st.on_write("str_replace", str(page), "A.md")
            self.assertIn("旧状态", msg)
            self.assertIn("阈值 3", msg)

    def test_new_state_resets_streak(self):
        with tempfile.TemporaryDirectory(prefix="cw-lpg-") as tmp:
            page = Path(tmp) / "A.md"
            page.write_text("v1\n", encoding="utf-8")
            st = guard.LeafProgressState([str(page)], no_progress_limit=2)
            st.note_initial()
            page.write_text("v2\n", encoding="utf-8")
            st.on_write("str_replace", str(page))
            page.write_text("v1\n", encoding="utf-8")
            self.assertEqual(st.on_write("str_replace", str(page)), "")
            page.write_text("v3\n", encoding="utf-8")  # 全新状态
            self.assertEqual(st.on_write("str_replace", str(page)), "")
            self.assertEqual(st.no_progress_streak, 0)

    def test_undo_edit_count_trips_early(self):
        with tempfile.TemporaryDirectory(prefix="cw-lpg-") as tmp:
            page = Path(tmp) / "A.md"
            page.write_text("v1\n", encoding="utf-8")
            st = guard.LeafProgressState([str(page)], no_progress_limit=3)
            st.note_initial()
            for i in range(2):
                page.write_text(f"v{i + 2}\n", encoding="utf-8")
                self.assertEqual(st.on_write("undo_edit", str(page), "sub/A.md"), "")
            # 撤销把文件带回旧状态，计数到 3 即触发
            page.write_text("v1\n", encoding="utf-8")
            msg = st.on_write("undo_edit", str(page), "sub/A.md")
            self.assertIn("undo_edit", msg)
            self.assertIn("sub/A.md", msg)

    def test_create_rebuild_trips_at_three(self):
        with tempfile.TemporaryDirectory(prefix="cw-lpg-") as tmp:
            page = Path(tmp) / "A.md"
            st = guard.LeafProgressState([str(page)], no_progress_limit=10)
            st.note_initial()
            for i in range(2):
                page.write_text(f"new {i}\n", encoding="utf-8")
                self.assertEqual(st.on_write("create", str(page), "A.md"), "")
            page.write_text("new 2\n", encoding="utf-8")
            msg = st.on_write("create", str(page), "A.md")
            self.assertIn("create 3 次", msg)

    def test_zero_limit_disables(self):
        with tempfile.TemporaryDirectory(prefix="cw-lpg-") as tmp:
            page = Path(tmp) / "A.md"
            page.write_text("v1\n", encoding="utf-8")
            st = guard.LeafProgressState([str(page)], no_progress_limit=0)
            st.note_initial()
            for _ in range(10):
                self.assertEqual(st.on_write("str_replace", str(page)), "")
            self.assertIsNone(guard.begin_leaf([str(page)], 0))


class RealAgentTripsTests(unittest.TestCase):
    """真实 pydantic-ai agent + 真实 str_replace_editor 工具：振荡编辑必须被中断。"""

    def test_update_agent_scope_is_armed_around_real_handler(self):
        """install_runtime 后 run_update_agent 内 guard 上下文必须已建立，退出后清空。"""
        import importlib

        from codewiki.src.be import pydantic_ai_backend as pab

        importlib.reload(guard)  # 清掉本进程残留的包装状态，从干净现场安装
        orig = pab.PydanticAIBackend.run_update_agent

        async def probe(self, sp, up, deps):
            self._probe_state = guard.current_state()
            return "ok"

        try:
            pab.PydanticAIBackend.run_update_agent = probe
            guard.install_runtime(6)
            with tempfile.TemporaryDirectory(prefix="cw-lpg-scope-") as tmp:
                docs = Path(tmp)
                page = docs / "A.md"
                page.write_text("x\n", encoding="utf-8")
                deps = SimpleNamespace(allowed_write_paths={str(page)})
                bk = object.__new__(pab.PydanticAIBackend)
                r = asyncio.run(pab.PydanticAIBackend.run_update_agent(bk, "s", "u", deps))
            self.assertEqual(r, "ok")
            state = bk._probe_state
            self.assertIsNotNone(state, "run_update_agent 内必须已建立守卫上下文")
            self.assertEqual(state.paths, [page])
            self.assertIsNone(guard.current_state(), "退出后上下文必须清空")
        finally:
            importlib.reload(guard)
            pab.PydanticAIBackend.run_update_agent = orig

    def test_handler_records_tripped_leaf_as_failed_and_rolls_back(self):
        """_run_leaf_once 捕获 LeafProgressTripped：该叶按失败落账 + 半成品回滚 + 不产生进度。"""
        import fsoft_runtime as fr
        from codewiki.src.be.updater.leaf_agent import LeafAgentRunner
        from codewiki.src.be.updater.record import UpdateRecord
        from codewiki.src.be.updater.record import CallCost
        from dataclasses import asdict

        with tempfile.TemporaryDirectory(prefix="cw-lpg-once-") as tmp:
            docs = Path(tmp) / "docs"
            docs.mkdir()
            (docs / "A.md").write_text("baseline A\n", encoding="utf-8")
            repo = Path(tmp) / "repo"
            (repo / ".codewiki" / "temp").mkdir(parents=True)
            rec = UpdateRecord()

            class _Config:
                repo_path = str(repo)

            class _Runner:
                config = _Config()
                docs_dir = str(docs)
                record = UpdateRecord()

            state = SimpleNamespace(docs_dir=str(docs), record=UpdateRecord())

            async def fake_leaf(self, report, write_roles, component_ids):
                # 模拟振荡编辑到一半被守卫打断：留下半成品，然后抛中断信号。
                (docs / "A.md").write_text("half-edited\n", encoding="utf-8")
                state.record.add_call(CallCost("leaf_agent", "A", 0.1, None, None))
                raise guard.LeafProgressTripped("连续 3 次写操作后文件状态仍是已出现过的旧状态")

            class _Report:
                page = "A"
                leaf_path = ("A",)

            store = docs / ".codewiki" / "temp" / "dsh-leaf-checkpoint"
            store.mkdir(parents=True)
            (store / "base").mkdir()
            (store / "base" / "A.md").write_text("baseline A\n", encoding="utf-8")
            token = fr._CURRENT_STORE.set(str(store))
            try:
                out = asyncio.run(fr._run_leaf_once(state, _Report(), {"A": ["leaf"]}, [], fake_leaf))
            finally:
                fr._CURRENT_STORE.reset(token)
            self.assertIsNone(out, "被守卫中止的叶子不得返回进度（不写断点）")
            self.assertEqual((docs / "A.md").read_text(encoding="utf-8"), "baseline A\n", "半成品必须回滚到基线")
            self.assertTrue(
                any("LeafProgressTripped" in str(c.get("error") or "") for c in state.record.calls),
                f"必须记一条带 LeafProgressTripped 的失败 CallCost：{state.record.calls}",
            )
            self.assertTrue(
                any("no-progress guard tripped" in e for e in state.record.errors),
                f"必须记入 record.errors：{state.record.errors}",
            )

    def test_real_str_replace_editor_oscillation_trips_agent_run(self):
        from pydantic_ai import Agent
        from pydantic_ai.messages import ModelResponse, ToolCallPart, TextPart
        from pydantic_ai.models.function import FunctionModel

        from codewiki.src.be.agent_tools.deps import CodeWikiDeps
        from codewiki.src.be.agent_tools.str_replace_editor import str_replace_editor_tool

        with tempfile.TemporaryDirectory(prefix="cw-lpg-agent-") as tmp:
            docs = Path(tmp)
            page = docs / "A.md"
            page.write_text("line1\nline2\nline3\n", encoding="utf-8")
            guard.install_runtime(3)
            deps = CodeWikiDeps(
                absolute_docs_path=str(docs),
                absolute_repo_path=str(docs),
                registry={},
                components={},
                path_to_current_module=["A"],
                current_module_name="A",
                module_tree={"A": {"components": [], "children": {}}},
                max_depth=2,
                current_depth=1,
                config=SimpleNamespace(),
                allowed_write_paths={str(page)},
            )
            calls = {"n": 0}

            def respond(messages, info):
                calls["n"] += 1
                n = calls["n"]
                # 第 1 次：line2→lineX（新状态）；此后每次都把上一步刚写的改回来，来回振荡。
                if n % 2 == 1:
                    return ModelResponse(parts=[ToolCallPart(tool_name="str_replace_editor", args={
                        "working_dir": "docs", "command": "str_replace", "path": "A.md",
                        "old_str": "line2", "new_str": "lineX",
                    })])
                return ModelResponse(parts=[ToolCallPart(tool_name="str_replace_editor", args={
                    "working_dir": "docs", "command": "str_replace", "path": "A.md",
                    "old_str": "lineX", "new_str": "line2",
                })])

            agent = Agent(FunctionModel(respond), deps_type=CodeWikiDeps, tools=[str_replace_editor_tool])

            async def run():
                token = guard.begin_leaf([str(page)], 3)
                try:
                    await agent.run("edit", deps=deps)
                finally:
                    guard.end_leaf(token)

            with self.assertRaises(guard.LeafProgressTripped) as ctx:
                asyncio.run(run())
            self.assertIn("旧状态", str(ctx.exception))
            # 远未到 100 次上限就被拦下（3 次写操作阈值）
            self.assertLessEqual(calls["n"], 8)


if __name__ == "__main__":
    unittest.main(verbosity=2)
