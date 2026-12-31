"""验证增量只包装 LeafAgentRunner.run：上游串行主流程不变，断点按页面名恢复。"""
import asyncio
import inspect
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
for p in (str(ROOT / "lib" / "engine" / "python"), str(ROOT / "vendor" / "fsoft-codewiki")):
    sys.path.insert(0, p)

import fsoft_runtime as fr  # noqa: E402
from codewiki.src.be.updater import leaf_agent  # noqa: E402
from codewiki.src.be.updater.orchestrator import IncrementalUpdater  # noqa: E402


class _FakeRunner:
    orig_run_calls = []

    def __init__(self, config=None, backend=None, docs_dir=None, graph=None, tree=None, diff=None, opts=None, rec=None):
        self.docs_dir = str(docs_dir)
        self.record = rec

    async def run(self, report, write_roles, component_ids):
        _FakeRunner.orig_run_calls.append(report.page)
        stem = report.page
        (Path(self.docs_dir) / f"{stem}.md").write_text(f"# {stem}\n", encoding="utf-8")
        self.record.pages_written.append(stem)
        self.record.write_sets[stem] = sorted(write_roles)


def _record():
    return SimpleNamespace(
        active=[], pages_written=[], pages_removed=[], calls=[], verdicts=[],
        write_set_violations=[], detector_notes=[], errors=[], write_sets={},
    )


class CheckpointRunnerTests(unittest.TestCase):
    def setUp(self):
        _FakeRunner.orig_run_calls = []
        self.tmp = tempfile.TemporaryDirectory(prefix="cw-ckpt-")
        self.docs = Path(self.tmp.name) / "docs"
        self.docs.mkdir()
        self._orig_run = leaf_agent.LeafAgentRunner.run
        leaf_agent.LeafAgentRunner.run = _FakeRunner.run
        leaf_agent.LeafAgentRunner._dsh_resume_installed = False

    def tearDown(self):
        leaf_agent.LeafAgentRunner.run = self._orig_run
        if hasattr(self, '_orig_init'):
            leaf_agent.LeafAgentRunner.__init__ = self._orig_init
        leaf_agent.LeafAgentRunner._dsh_resume_installed = False
        leaf_agent.LeafAgentRunner._dsh_coverage_installed = False
        self.tmp.cleanup()

    def _install(self, resume=True):
        self._orig_init = leaf_agent.LeafAgentRunner.__init__
        leaf_agent.LeafAgentRunner._dsh_resume_installed = False
        leaf_agent.LeafAgentRunner._dsh_coverage_installed = False
        fr.install_incremental_adapters(resume=resume)

    def _runner(self, rec):
        cfg = SimpleNamespace(get_prompt_addition=lambda: "")
        return leaf_agent.LeafAgentRunner(cfg, None, str(self.docs), {}, {}, None, None, rec)

    @staticmethod
    def _report(page):
        return SimpleNamespace(page=page, leaf_path=(page,))

    def test_runtime_source_does_not_use_exec_on_upstream(self):
        src = inspect.getsource(fr)
        self.assertNotIn("exec(", src)
        self.assertNotIn("compile(", src)

    def test_fresh_run_does_not_install_wrapper_or_read_old_checkpoint(self):
        self.assertFalse(getattr(leaf_agent.LeafAgentRunner, "_dsh_resume_installed", False))
        rec = _record()
        runner = self._runner(rec)
        asyncio.run(runner.run(self._report("a"), {"a": ["leaf"]}, []))
        self.assertEqual(_FakeRunner.orig_run_calls, ["a"])
        self.assertFalse((self.docs / fr.CHECKPOINT_FILENAME).exists())

    def test_resume_run_writes_checkpoint_per_page(self):
        self._install()
        rec = _record()
        runner = self._runner(rec)
        async def go():
            await runner.run(self._report("b"), {"b": ["leaf"]}, [])
            await runner.run(self._report("a"), {"a": ["leaf"]}, [])
        asyncio.run(go())
        self.assertEqual(_FakeRunner.orig_run_calls, ["b", "a"])
        saved = json.loads((self.docs / fr.CHECKPOINT_FILENAME).read_text(encoding="utf-8"))
        self.assertEqual(saved["version"], 4)
        self.assertEqual(sorted(saved["completed"]), ["a", "b"])

    def test_resume_skips_completed_pages_and_replays_ledger(self):
        (self.docs / fr.CHECKPOINT_FILENAME).write_text(json.dumps({
            "version": 4,
            "completed": {
                "b": {"delta": {"pages_written": ["b"], "calls": [], "verdicts": [], "pages_removed": [], "write_set_violations": [], "detector_notes": [], "errors": [], "write_sets": {"b": ["b"]}}}
            },
        }), encoding="utf-8")
        self._install()
        rec = _record()
        runner = self._runner(rec)
        async def go():
            await runner.run(self._report("b"), {"b": ["leaf"]}, [])
            await runner.run(self._report("a"), {"a": ["leaf"]}, [])
        asyncio.run(go())
        self.assertEqual(_FakeRunner.orig_run_calls, ["a"], "已完成页面 b 不应再执行")
        self.assertEqual(rec.pages_written, ["b", "a"], "恢复 b 的账本并追加 a")
        saved = json.loads((self.docs / fr.CHECKPOINT_FILENAME).read_text(encoding="utf-8"))
        self.assertEqual(sorted(saved["completed"]), ["a", "b"])

    def test_leaf_with_model_error_is_not_marked_completed(self):
        orig = _FakeRunner.run
        async def failing_run(self, report, write_roles, component_ids):
            from codewiki.src.be.updater.record import CallCost
            self.record.calls.append(CallCost("rewrite", report.page, 0.1, None, "429 Too Many Requests"))
        leaf_agent.LeafAgentRunner.run = failing_run
        try:
            self._install()
            runner = self._runner(_record())
            asyncio.run(runner.run(self._report("x"), {"x": ["leaf"]}, []))
        finally:
            leaf_agent.LeafAgentRunner.run = orig
        self.assertFalse((self.docs / fr.CHECKPOINT_FILENAME).exists(), "失败的叶子不能写进断点 completed")

    def test_leaf_raising_exception_is_not_marked_completed(self):
        async def raising_run(self, report, write_roles, component_ids):
            raise RuntimeError("boom")
        leaf_agent.LeafAgentRunner.run = raising_run
        self._install()
        runner = self._runner(_record())
        with self.assertRaises(RuntimeError):
            asyncio.run(runner.run(self._report("y"), {"y": ["leaf"]}, []))
        self.assertFalse((self.docs / fr.CHECKPOINT_FILENAME).exists(), "抛异常的叶子不能写进断点")


if __name__ == "__main__":
    unittest.main()


class _AdoptTest(unittest.TestCase):
    def test_coverage_adapter_adopts_unowned_files_and_is_idempotent(self):
        from codewiki.src.be.dependency_analyzer.models.core import Node
        from codewiki.src.be.updater.options import UpdateOptions
        from codewiki.src.be.module_scope import module_file_owners
        n1 = Node(id="pkg.new_mod:Foo", name="Foo", component_type="class", file_path="pkg/new_mod.py", relative_path="pkg/new_mod.py", line_start=1, line_end=10)
        n2 = Node(id="pkg.other:Bar", name="Bar", component_type="class", file_path="pkg/other.py", relative_path="pkg/other.py", line_start=1, line_end=10)
        comps = {n1.id: n1, n2.id: n2}
        tree = {"alpha": {"components": [n2.id], "children": {}}}
        adopted1 = fr.adopt_unowned_files(tree, comps, UpdateOptions())
        adopted2 = fr.adopt_unowned_files(tree, comps, UpdateOptions())
        self.assertEqual(len(adopted1), 1)
        self.assertEqual(adopted2, [], "第二次补齐必须是幂等空操作")
        owners = module_file_owners(tree, comps)
        self.assertTrue(owners["pkg/new_mod.py"], "未归属文件必须被挂到叶子上")
