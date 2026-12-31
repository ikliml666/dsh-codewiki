"""验证增量 Step 5 已改回上游串行执行，且只保留不删目录的叶子断点续跑。"""
import asyncio
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
for p in (str(ROOT / "lib" / "engine" / "python"), str(ROOT / "vendor" / "fsoft-codewiki")):
    sys.path.insert(0, p)

import fsoft_runtime as fr  # noqa: E402
from codewiki.src.be.updater.orchestrator import IncrementalUpdater  # noqa: E402


class _FakeOpts:
    def __init__(self, extra=None):
        self.extra = dict(extra or {})

    def to_dict(self):
        return {"extra": dict(self.extra)}


class _FakeRunner:
    active_now = 0
    max_active = 0
    calls = []
    fail_on = None

    def __init__(self, config, backend, docs_dir, graph, tree, diff, opts, rec):
        self.docs_dir = docs_dir
        self.rec = rec

    async def run(self, report, roles, component_ids):
        _FakeRunner.calls.append(report.page)
        _FakeRunner.active_now += 1
        _FakeRunner.max_active = max(_FakeRunner.max_active, _FakeRunner.active_now)
        await asyncio.sleep(0.02)
        _FakeRunner.active_now -= 1
        if report.page == _FakeRunner.fail_on:
            raise RuntimeError("simulated leaf failure")
        page_file = Path(self.docs_dir) / f"{report.page}.md"
        page_file.parent.mkdir(parents=True, exist_ok=True)
        page_file.write_text(f"# {report.page}\n", encoding="utf-8")
        self.rec.pages_written.append(report.page)


class SerialLeafResumeTests(unittest.TestCase):
    def setUp(self):
        _FakeRunner.calls = []
        _FakeRunner.max_active = 0
        _FakeRunner.fail_on = None
        self._orig_runner = fr.LeafAgentRunner
        fr.LeafAgentRunner = _FakeRunner
        self.tmp = tempfile.TemporaryDirectory(prefix="cw-serial-")
        self.docs = Path(self.tmp.name) / "docs"
        self.docs.mkdir()

    def tearDown(self):
        fr.LeafAgentRunner = self._orig_runner
        self.tmp.cleanup()

    def _updater(self, resume=False):
        rec = SimpleNamespace(
            revision="rev1", active=[], pages_written=[], pages_removed=[],
            calls=[], verdicts=[], write_set_violations=[], detector_notes=[],
            errors=[], write_sets={},
        )
        return SimpleNamespace(
            record=rec, docs_dir=str(self.docs), config={}, backend=object(),
            opts=_FakeOpts({"resume": resume}), whole_repo=False,
            _write_roles=lambda report, *_: {report.page: ["self"]},
        )

    def _inputs(self):
        order = [("m1",), ("m2",), ("m3",)]
        reports = {p: SimpleNamespace(page=p[0], mode="create", leaf_path=p) for p in order}
        new_tree = {
            k[0]: {"components": [f"{k[0]}.py"]}
            for k in order
        }
        graph = {
            k: type("FakeNode", (), {"depends_on": [], "model_dump": lambda self, mode="json": {"depends_on": []}})()
            for k in ("m1.py", "m2.py", "m3.py")
        }
        return order, reports, new_tree, graph, ["m1.py", "m2.py", "m3.py"]

    def test_strictly_serial_and_never_parallel(self):
        order, reports, tree, graph, leaves = self._inputs()
        asyncio.run(fr.run_leaf_order(self._updater(), order, reports, tree, graph, leaves))
        self.assertEqual(_FakeRunner.calls, ["m1", "m2", "m3"])
        self.assertEqual(_FakeRunner.max_active, 1, "任何时刻最多只能有一个叶子在跑")
        self.assertFalse(fr.checkpoint_path(str(self.docs)).exists(), "全部跑完后断点文件应清除")

    def test_resume_skips_completed_and_signature_change_keeps_pages(self):
        order, reports, tree, graph, leaves = self._inputs()
        # 中途宿主重启（用 KeyboardInterrupt/BaseException 模拟进程被直接终止，断点文件已落盘到 m1）
        class _KillSim(BaseException):
            pass

        class _CrashRunner(_FakeRunner):
            async def run(self, report, roles, component_ids):
                if report.page == "m2":
                    raise _KillSim()
                await super().run(report, roles, component_ids)

        fr.LeafAgentRunner = _CrashRunner
        try:
            asyncio.run(fr.run_leaf_order(self._updater(), order, reports, tree, graph, leaves))
        except _KillSim:
            pass
        finally:
            fr.LeafAgentRunner = _FakeRunner
        self.assertTrue(fr.checkpoint_path(str(self.docs)).exists(), "进程中断时断点文件已落盘")
        self.assertTrue((self.docs / "m1.md").exists(), "m1 已写出文件留在 docsDir")

        # resume=True 接管：m1 不重跑，直接从 m2 继续
        _FakeRunner.calls = []
        asyncio.run(fr.run_leaf_order(self._updater(resume=True), order, reports, tree, graph, leaves))
        self.assertEqual(_FakeRunner.calls, ["m2", "m3"], f"应跳过已完成 m1，实跑 {_FakeRunner.calls}")

        # 签名变化（例如图内容变了）：保留已有 m1/m2/m3 文件，只重跑流程，绝不 rmtree
        (self.docs / "sentinel_keep.md").write_text("keep me", encoding="utf-8")
        _FakeRunner.calls = []
        sig_before = fr._signature(self._updater(True), order, tree, graph)
        changed_tree = dict(tree, extra={"components": []})
        sig_after = fr._signature(self._updater(True), order, changed_tree, graph)
        self.assertNotEqual(sig_before, sig_after)
        u = self._updater(resume=True)
        u.opts.extra["resumeBaselineDocsDir"] = str(Path(self.tmp.name) / "nonexistent-baseline")
        asyncio.run(fr.run_leaf_order(u, order, reports, tree, graph, leaves))
        self.assertTrue((self.docs / "sentinel_keep.md").exists(), "断点重跑绝不能删除 docsDir 里已有文件")

    def test_upstream_patch_anchors_and_installs(self):
        fr.install_incremental_runtime()
        src = IncrementalUpdater._run
        self.assertTrue(getattr(src, "__dsh_runtime__", False))
        self.assertFalse(any("asyncio.gather" in line for line in inspect_source(src).splitlines()), "Step 5 不能再有并行 gather")


def inspect_source(fn):
    import inspect
    return inspect.getsource(fn)


if __name__ == "__main__":
    unittest.main()
