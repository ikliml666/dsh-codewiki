"""验证增量冻结计划 + 现场断点续跑：跨进程续跑不重算 Step 0–4、跳过已完成叶子、清理半成品页。"""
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
from codewiki.src.be.updater import leaf_agent
from codewiki.src.be.updater.orchestrator import IncrementalUpdater
from codewiki.src.be.updater.change_report import LeafReport

DOCS = Path(os.environ["TEST_DOCS"])
MARKER = DOCS / "trace.jsonl"
FAIL_ON = os.environ.get("FAIL_ON", "")

def trace(kind, val):
    with MARKER.open("a", encoding="utf-8") as f:
        f.write(json.dumps({"kind": kind, "val": val}) + "\n")

async def fake_plan(self, old_graph_path, new_graph, leaf_nodes):
    trace("plan", "step0-4")
    # 模拟首轮路由 LLM 的耗时调用：只有首轮允许发生
    return {"plan": {
        "new_tree": {"A": {"components": ["a.py::C1"], "children": {}}, "B": {"components": ["b.py::C2"], "children": {}}},
        "repair": {"deleted_nodes": []},
        "reclustered_records": [],
        "reports": {
            "A": {"leaf_path": ["A"], "mode": "edit", "own": ["a.py::C1"]},
            "B": {"leaf_path": ["B"], "mode": "create", "own": ["b.py::C2"]},
        },
        "active_keys": ["A", "B"],
        "reclustered": [],
        "removed_pages": [],
        "deleted_nodes": [],
        "diff": {"added": [], "deleted": [], "interface": [], "body": [], "edge": [], "renamed": {}, "records": {}},
        "whole_repo": False,
        "leaf_nodes": ["a.py::C1", "b.py::C2"],
    }}

orig_exec = IncrementalUpdater._execute_plan
async def fake_leaf_run(self, report, write_roles, component_ids):
    trace("leaf_start", report.page)
    (Path(self.docs_dir) / f"{report.page}.md").write_text(f"# partial {report.page}", encoding="utf-8")
    if report.page == FAIL_ON:
        trace("leaf_fail", report.page)
        raise RuntimeError(f"simulated crash on {report.page}")
    (Path(self.docs_dir) / f"{report.page}.md").write_text(f"# complete {report.page}\n", encoding="utf-8")
    self.record.pages_written.append(report.page)
    self.record.write_sets[report.page] = sorted(write_roles)
    from codewiki.src.be.updater.record import CallCost
    self.record.add_call(CallCost("leaf_agent", report.page, 0.01, {"input_tokens": 10, "output_tokens": 5}, None))

IncrementalUpdater._plan = fake_plan
# LeafAgentRunner 直接换成轻量假类，避免构造真实 Agent 依赖
class FakeRunner:
    def __init__(self, config=None, backend=None, docs_dir=None, graph=None, tree=None, diff=None, opts=None, rec=None):
        self.docs_dir = str(docs_dir)
        self.record = rec
    async def run(self, report, write_roles, component_ids):
        await fake_leaf_run(self, report, write_roles, component_ids)
leaf_agent.LeafAgentRunner = FakeRunner
# orchestrator 模块内 import 的是同一个符号引用
import codewiki.src.be.updater.orchestrator as orch_mod
orig_exec_plan = IncrementalUpdater._execute_plan
async def fake_exec(self, new_graph, leaf_nodes, plan, skip_pages=None):
    runner = FakeRunner(docs_dir=self.docs_dir, rec=self.record)
    skip = skip_pages or set()
    for key in plan["active_keys"]:
        rp = LeafReport(**plan["reports"][key])
        if rp.page in skip:
            continue
        await runner.run(rp, {rp.page: ["leaf"]}, ["c1"])
    self.record.outcome = "incremental"
    return self.record
IncrementalUpdater._execute_plan = fake_exec

from codewiki.src.be.dependency_analyzer.models.core import Node
graph = {
    "a.py::C1": Node(id="a.py::C1", name="C1", component_type="class", file_path="a.py", relative_path="a.py", source_code="class C1: pass", start_line=1, end_line=1),
    "b.py::C2": Node(id="b.py::C2", name="C2", component_type="class", file_path="b.py", relative_path="b.py", source_code="class C2: pass", start_line=1, end_line=1),
}
"""


def _run_phase(docs: Path, resume: bool, fail_on: str = "") -> subprocess.CompletedProcess:
    phase_code = _COMMON + f"""
import fsoft_runtime as fr
fr.install_incremental_adapters(resume={resume})
cfg = SimpleNamespace(docs_dir=r"{docs}", repo_path=r"{docs}", layout="flat", get_prompt_addition=lambda: "", pricing={{}}, provider="test")
from codewiki.src.be.updater.options import UpdateOptions
updater = IncrementalUpdater(cfg, None, None, UpdateOptions(extra={{"resume": {resume}}}))
try:
    rec = asyncio.run(updater.run(None, graph, list(graph.keys()), {{}}))
    print("OUTCOME", rec.outcome, "WRITTEN", sorted(set(rec.pages_written)), "CALLS", len(rec.calls))
except RuntimeError as e:
    print("CRASHED", e)
    sys.exit(9)
"""
    env = dict(
        os.environ,
        PYTHONPATH=os.pathsep.join([PY_LIB, VENDOR]),
        TEST_DOCS=str(docs),
        FAIL_ON=fail_on,
        PYTHONIOENCODING="utf-8",
    )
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

    def tearDown(self):
        self.tmp.cleanup()

    def _traces(self):
        p = self.docs / "trace.jsonl"
        if not p.exists():
            return []
        return [json.loads(l) for l in p.read_text(encoding="utf-8").splitlines() if l.strip()]

    def test_cross_process_resume_skips_plan_and_completed_and_cleans_half_page(self):
        # 1) 首轮进程：A 完整写完，B 写了一半崩溃
        p1 = _run_phase(self.docs, resume=False, fail_on="B")
        self.assertEqual(p1.returncode, 9, f"首轮应按预期崩溃：{p1.stdout}\n{p1.stderr}")
        t1 = self._traces()
        self.assertIn({"kind": "plan", "val": "step0-4"}, t1)
        self.assertIn({"kind": "leaf_start", "val": "A"}, t1)
        self.assertIn({"kind": "leaf_fail", "val": "B"}, t1)
        self.assertEqual((self.docs / "A.md").read_text(encoding="utf-8"), "# complete A\n")
        self.assertIn("partial", (self.docs / "B.md").read_text(encoding="utf-8"))
        self.assertTrue(fr.plan_path(self.docs).exists(), "中断后必须保留冻结计划")

        # 2) 新进程续跑：不重算 plan、跳过 A、重写 B（不是 partial 残留被当已存在）
        p2 = _run_phase(self.docs, resume=True, fail_on="")
        self.assertEqual(p2.returncode, 0, f"续跑失败：{p2.stdout}\n{p2.stderr}")
        self.assertIn("OUTCOME incremental WRITTEN ['A', 'B'] CALLS 2", p2.stdout, p2.stdout)
        t2 = [x for x in self._traces()[len(t1):]]
        self.assertNotIn("plan", [x["kind"] for x in t2], f"续跑绝不重算 Step 0–4 _plan：{t2}")
        self.assertEqual([x["val"] for x in t2 if x["kind"] == "leaf_start"], ["B"])
        self.assertEqual((self.docs / "A.md").read_text(encoding="utf-8"), "# complete A\n", "已完成 A 页不被触碰")
        self.assertEqual((self.docs / "B.md").read_text(encoding="utf-8"), "# complete B\n")
        self.assertFalse(fr.plan_path(self.docs).exists(), "成功后清理冻结计划")
        self.assertFalse(fr.progress_path(self.docs).exists(), "成功后清理进度文件")

    def test_graph_change_invalidates_frozen_plan_and_reruns_plan(self):
        p1 = _run_phase(self.docs, resume=False, fail_on="B")
        self.assertEqual(p1.returncode, 9)
        # 修改进度中的 graph_hash 模拟源码又变了
        raw = json.loads(fr.plan_path(self.docs).read_text(encoding="utf-8"))
        raw["graph_hash"] = "different"
        fr.plan_path(self.docs).write_text(json.dumps(raw), encoding="utf-8")
        (self.docs / "dsh_leaf_plan.json").write_text(json.dumps(raw), encoding="utf-8")

        p2 = _run_phase(self.docs, resume=True, fail_on="")
        self.assertEqual(p2.returncode, 0, p2.stderr)
        t2 = [x for x in self._traces() if x["kind"] == "plan"]
        self.assertEqual(len(t2), 2, "源码图变化后计划失效，必须重新走正常首轮 _plan")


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
