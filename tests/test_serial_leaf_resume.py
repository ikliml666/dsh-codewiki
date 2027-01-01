"""验证增量冻结计划 + 现场断点续跑（走真实上游 _execute_plan 跳过与收尾逻辑）。"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PY_LIB = str(ROOT / "lib" / "engine" / "python")
VENDOR = str(ROOT / "vendor" / "fsoft-codewiki")
if PY_LIB not in sys.path:
    sys.path.insert(0, PY_LIB)
if VENDOR not in sys.path:
    sys.path.insert(0, VENDOR)
import fsoft_runtime as fr  # noqa: E402

_COMMON = r"""
import asyncio, json, os, sys
from pathlib import Path
from types import SimpleNamespace

import fsoft_runtime as fr
from codewiki.src.be.updater.leaf_agent import LeafAgentRunner
from codewiki.src.be.updater.orchestrator import IncrementalUpdater

DOCS = Path(os.environ["TEST_DOCS"])
MARKER = DOCS / "trace.jsonl"
FAIL_ON = os.environ.get("FAIL_ON", "")
REPORTS_SPEC = json.loads(os.environ.get("REPORTS_SPEC") or "null") or {
    "A": {"leaf_path": ["A"], "mode": "edit", "own": ["a.py::C1"]},
    "B": {"leaf_path": ["B"], "mode": "create", "own": ["b.py::C2"]},
}
ACTIVE_KEYS = list(REPORTS_SPEC.keys())

def trace(kind, val):
    with MARKER.open("a", encoding="utf-8") as f:
        f.write(json.dumps({"kind": kind, "val": val}) + "\n")

async def fake_plan(self, old_graph_path, new_graph, leaf_nodes):
    trace("plan", "step0-4")
    (Path(self.docs_dir) / "module_tree.json").write_text('{"NEW_TREE": {"components": [], "children": {}}}', encoding="utf-8")
    gd = Path(self.docs_dir) / "temp" / "dependency_graphs" / "repo_dependency_graph.json"
    gd.parent.mkdir(parents=True, exist_ok=True)
    gd.write_text('{"NEW_GRAPH": {}}', encoding="utf-8")
    return {"plan": {
        "new_tree": {k: {"components": REPORTS_SPEC[k].get("own", []), "children": {}} for k in ACTIVE_KEYS},
        "repair": {"deleted_nodes": []},
        "reclustered_records": [],
        "reports": REPORTS_SPEC,
        "active_keys": ACTIVE_KEYS,
        "reclustered": [],
        "removed_pages": [],
        "deleted_nodes": [],
        "diff": {"added": [], "deleted": [], "interface": [], "body": [], "edge": [], "renamed": {}, "records": {}},
        "whole_repo": False,
        "leaf_nodes": ["a.py::C1", "b.py::C2"],
        "record_init": {"ownership": [{"leaf": "A"}], "fallback": {"fired": False}, "detector_notes": ["step0-note"]},
    }}

# 只替换 LLM 叶子执行方法本身：保留真实 LeafAgentRunner 类（progress tap 才能挂上去）与真实 _execute_plan
async def fake_leaf_run(self, report, write_roles, component_ids):
    key = "/".join(report.leaf_path)
    trace("leaf_start", key)
    if report.mode == "delete":
        p = Path(self.docs_dir) / f"{report.page}.md"
        p.unlink(missing_ok=True)
        self.record.pages_removed.append(report.page)
    else:
        (Path(self.docs_dir) / f"{report.page}.md").write_text(f"# partial {report.page}", encoding="utf-8")
        if report.page == FAIL_ON or key == FAIL_ON:
            trace("leaf_fail", key)
            trace("leaf_crash_exit", key)
            os._exit(9)
        (Path(self.docs_dir) / f"{report.page}.md").write_text(f"# complete {report.page}\n", encoding="utf-8")
        self.record.pages_written.append(report.page)
    self.record.write_sets[report.page] = sorted(write_roles)
    from codewiki.src.be.updater.record import CallCost
    self.record.add_call(CallCost("leaf_agent", report.page, 0.01, {"input_tokens": 10, "output_tokens": 5}, None))

LeafAgentRunner.run = fake_leaf_run
IncrementalUpdater._plan = fake_plan

# Step 6.1 用 doc_generator 补缺页：提供空实现（叶子已写页）
class _NoopDocGen:
    async def generate_module_documentation(self, new_graph, leaf_nodes):
        return None

from codewiki.src.be.dependency_analyzer.models.core import Node
graph = {
    "a.py::C1": Node(id="a.py::C1", name="C1", component_type="class", file_path="a.py", relative_path="a.py", source_code="class C1: pass", start_line=1, end_line=1),
    "b.py::C2": Node(id="b.py::C2", name="C2", component_type="class", file_path="b.py", relative_path="b.py", source_code="class C2: pass", start_line=1, end_line=1),
}
"""


def _run_phase(docs: Path, resume: bool, fail_on: str = "", reports_spec: dict | None = None) -> subprocess.CompletedProcess:
    env = dict(
        os.environ,
        PYTHONPATH=os.pathsep.join([PY_LIB, VENDOR]),
        TEST_DOCS=str(docs),
        FAIL_ON=fail_on,
        REPORTS_SPEC=json.dumps(reports_spec) if reports_spec else "",
        PYTHONIOENCODING="utf-8",
    )
    phase_code = _COMMON + f"""
fr.install_incremental_adapters(resume={resume})
cfg = SimpleNamespace(docs_dir=r"{docs}", repo_path=r"{docs}", layout="flat", get_prompt_addition=lambda: "", pricing={{}}, provider="test", max_token_per_module=1000)
from codewiki.src.be.updater.options import UpdateOptions
opts = UpdateOptions(extra={{"resume": {resume}}})
opts.use_stale_scan = False
updater = IncrementalUpdater(cfg, None, _NoopDocGen(), opts)
try:
    rec = asyncio.run(updater.run(None, graph, list(graph.keys()), {{}}))
    print("OUTCOME", rec.outcome, "WRITTEN", sorted(set(rec.pages_written)), "REMOVED", sorted(set(rec.pages_removed)), "OWN", len(rec.ownership or []), "FB", (rec.fallback or {{}}).get("fired"), "NOTES", "step0-note" in (rec.detector_notes or []))
except RuntimeError as e:
    print("CRASHED", e)
    sys.exit(9)
"""
    return subprocess.run(
        [sys.executable, "-c", phase_code], env=env, cwd=str(ROOT),
        capture_output=True, encoding="utf-8", errors="replace", timeout=90,
    )


class FrozenPlanResumeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="cw-plan-resume-")
        self.docs = Path(self.tmp.name) / "docs"
        self.docs.mkdir()
        (self.docs / "A.md").write_text("# baseline A\n", encoding="utf-8")
        (self.docs / "module_tree.json").write_text('{"A": {"components": ["a.py::C1"], "children": {}}}', encoding="utf-8")
        gdir = self.docs / "temp" / "dependency_graphs"
        gdir.mkdir(parents=True)
        (gdir / "repo_dependency_graph.json").write_text('{"BASE": {"id": "BASE"}}', encoding="utf-8")

    def tearDown(self):
        fr.install_incremental_adapters(resume=False)
        self.tmp.cleanup()

    def _traces(self):
        p = self.docs / "trace.jsonl"
        if not p.exists():
            return []
        return [json.loads(l) for l in p.read_text(encoding="utf-8").splitlines() if l.strip()]

    def test_cross_process_resume_skips_plan_and_completed_and_cleans_half_page(self):
        p1 = _run_phase(self.docs, resume=False, fail_on="B")
        self.assertEqual(p1.returncode, 9, f"首轮应按预期崩溃：{p1.stdout}\n{p1.stderr}")
        t1 = self._traces()
        self.assertEqual((self.docs / "A.md").read_text(encoding="utf-8"), "# complete A\n")
        self.assertIn("partial", (self.docs / "B.md").read_text(encoding="utf-8"))

        p2 = _run_phase(self.docs, resume=True, fail_on="")
        self.assertEqual(p2.returncode, 0, f"续跑失败：{p2.stdout}\n{p2.stderr}")
        self.assertIn("OUTCOME incremental WRITTEN ['A', 'B'] REMOVED [] OWN 1 FB False NOTES True", p2.stdout, p2.stdout)
        t2 = [x for x in self._traces()[len(t1):]]
        self.assertNotIn("plan", [x["kind"] for x in t2], f"续跑绝不重算 Step 0–4 _plan：{t2}")
        self.assertEqual([x["val"] for x in t2 if x["kind"] == "leaf_start"], ["B"])
        self.assertEqual((self.docs / "A.md").read_text(encoding="utf-8"), "# complete A\n")
        self.assertEqual((self.docs / "B.md").read_text(encoding="utf-8"), "# complete B\n")
        self.assertFalse(fr.plan_path(self.docs).exists())
        self.assertFalse(fr.progress_path(self.docs).exists())
        self.assertFalse(fr.base_snapshot_dir(self.docs).exists(), "正常结束后基线快照目录必须清理")

    def test_graph_change_invalidates_frozen_plan_and_reruns_plan(self):
        p1 = _run_phase(self.docs, resume=False, fail_on="B")
        self.assertEqual(p1.returncode, 9)
        raw = json.loads(fr.plan_path(self.docs).read_text(encoding="utf-8"))
        raw["graph_hash"] = "different"
        fr.plan_path(self.docs).write_text(json.dumps(raw), encoding="utf-8")

        fr._reset_to_base_snapshot(str(self.docs))
        self.assertEqual(json.loads((self.docs / "module_tree.json").read_text(encoding="utf-8")), {"A": {"components": ["a.py::C1"], "children": {}}}, "基线 module_tree.json 必须能从快照还原")
        self.assertEqual(json.loads((self.docs / "temp" / "dependency_graphs" / "repo_dependency_graph.json").read_text(encoding="utf-8")), {"BASE": {"id": "BASE"}})
        prev = self.docs / "temp" / "dependency_graphs" / "repo_dependency_graph_prev.json"
        prev.write_text('{"HALF_B": {}}', encoding="utf-8")
        fr._restore_prev_graph_from_snapshot(str(self.docs), str(prev))
        self.assertEqual(json.loads(prev.read_text(encoding="utf-8")), {"BASE": {"id": "BASE"}})

        p2 = _run_phase(self.docs, resume=True, fail_on="")
        self.assertEqual(p2.returncode, 0, p2.stderr)
        t2 = [x for x in self._traces() if x["kind"] == "plan"]
        self.assertEqual(len(t2), 2, "源码图变化后计划失效，必须重新走正常首轮 _plan")
        self.assertNotIn("partial", (self.docs / "B.md").read_text(encoding="utf-8"), "计划失效重跑前必须退回基线快照")

    def test_completed_delete_leaf_is_not_resurrected_from_snapshot(self):
        spec = {
            "A": {"leaf_path": ["A"], "mode": "delete", "own": []},
            "B": {"leaf_path": ["B"], "mode": "create", "own": ["b.py::C2"]},
        }
        p1 = _run_phase(self.docs, resume=False, fail_on="B", reports_spec=spec)
        self.assertEqual(p1.returncode, 9, p1.stdout)
        self.assertFalse((self.docs / "A.md").exists(), "A delete 叶子首轮已删掉 A.md")

        p2 = _run_phase(self.docs, resume=True, fail_on="", reports_spec=spec)
        self.assertEqual(p2.returncode, 0, p2.stdout)
        self.assertIn("WRITTEN ['B'] REMOVED ['A']", p2.stdout, p2.stdout)
        self.assertFalse((self.docs / "A.md").exists(), "已完成 delete 叶子的页绝不能在续跑时被快照复活")
        t2 = [x["val"] for x in self._traces() if x["kind"] == "leaf_start"][2:]
        self.assertEqual(t2, ["B"], "续跑不应重跑已完成的 delete 叶子 A")

    def test_same_stem_under_different_module_paths_are_distinct(self):
        spec = {
            "mod1/Sub": {"leaf_path": ["mod1", "Sub"], "mode": "create", "own": ["a.py::C1"]},
            "mod2/Sub": {"leaf_path": ["mod2", "Sub"], "mode": "create", "own": ["b.py::C2"]},
        }
        # 叶子 page 都是 Sub，但模块路径不同；第一个完成后第二个不能因 stem 同名被跳过
        self.docs.mkdir(exist_ok=True)
        p1 = _run_phase(self.docs, resume=False, fail_on="mod2/Sub", reports_spec=spec)
        self.assertEqual(p1.returncode, 9, p1.stdout)
        p2 = _run_phase(self.docs, resume=True, fail_on="", reports_spec=spec)
        self.assertEqual(p2.returncode, 0, p2.stdout)
        self.assertIn("WRITTEN ['Sub']", p2.stdout, p2.stdout)

    def test_reinstall_adapters_updates_resume_flag(self):
        fr.install_incremental_adapters(resume=True)
        self.assertTrue(fr._ALLOW_RESUME)
        fr.install_incremental_adapters(resume=False)
        self.assertFalse(fr._ALLOW_RESUME)


class _AdoptTest(unittest.TestCase):
    def test_coverage_adapter_adopts_unowned_files_and_is_idempotent(self):
        sys.path.insert(0, PY_LIB)
        sys.path.insert(0, VENDOR)
        from codewiki.src.be.dependency_analyzer.models.core import Node
        from codewiki.src.be.updater.options import UpdateOptions
        from codewiki.src.be.module_scope import module_file_owners
        from tree_coverage import adopt_unowned_files

        n1 = Node(id="pkg/new_mod.py::Foo", name="Foo", component_type="class", file_path="pkg/new_mod.py", relative_path="pkg/new_mod.py", start_line=1, end_line=10)
        n2 = Node(id="pkg/other.py::Bar", name="Bar", component_type="class", file_path="pkg/other.py", relative_path="pkg/other.py", start_line=1, end_line=10)
        comps = {n1.id: n1, n2.id: n2}
        tree = {"alpha": {"components": [n2.id], "children": {}}}
        adopted1 = adopt_unowned_files(tree, comps, UpdateOptions())
        adopted2 = adopt_unowned_files(tree, comps, UpdateOptions())
        self.assertEqual(len(adopted1), 1)
        self.assertEqual(adopted2, [], "第二次补齐必须是幂等空操作")
        owners = module_file_owners(tree, comps)
        self.assertTrue(owners["pkg/new_mod.py"], "未归属文件必须被挂到叶子上")


if __name__ == "__main__":
    unittest.main()
