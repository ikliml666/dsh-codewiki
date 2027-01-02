"""跨任务断点续跑 + 撞 request_limit 预算扩容补全（真实子进程 + 不同临时 docsDir）。"""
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
REPO = Path(os.environ["TEST_REPO"])
MARKER = DOCS / "trace.jsonl"
FAIL_ON = os.environ.get("FAIL_ON", "")
LIMIT_ON = os.environ.get("LIMIT_ON", "")
ALWAYS_LIMIT_ON = os.environ.get("ALWAYS_LIMIT_ON", "")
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

async def fake_leaf_run(self, report, write_roles, component_ids):
    key = "/".join(report.leaf_path)
    trace("leaf_start", f"{key}@{report.page}@limit={self.backend._config.request_limit}")
    page_path = Path(self.docs_dir) / f"{report.page}.md"
    if report.mode == "delete":
        page_path.unlink(missing_ok=True)
        self.record.pages_removed.append(report.page)
    else:
        page_path.write_text(f"# partial {report.page}", encoding="utf-8")
        if key == FAIL_ON or report.page == FAIL_ON:
            trace("leaf_crash_exit", key)
            os._exit(9)
        if key == ALWAYS_LIMIT_ON or report.page == ALWAYS_LIMIT_ON:
            from codewiki.src.be.updater.record import CallCost
            limit = self.backend._config.request_limit
            trace("leaf_always_limit_fail", f"{key}@{limit}")
            self.record.add_call(CallCost("leaf_agent", report.page, 0.01, None, "UsageLimitExceeded: The next request would exceed the request_limit."))
            return
        if key == LIMIT_ON or report.page == LIMIT_ON:
            # 模拟预算扩容：只有 request_limit >= 400 才写完，否则记 UsageLimitExceeded 错误
            from codewiki.src.be.updater.record import CallCost
            limit = self.backend._config.request_limit
            if limit < 400:
                trace("leaf_limit_fail", f"{key}@{limit}")
                self.record.add_call(CallCost("leaf_agent", report.page, 0.01, None, "UsageLimitExceeded: The next request would exceed the request_limit of 200."))
                return
            trace("leaf_limit_ok", f"{key}@{limit}")
            self.record.add_call(CallCost("leaf_agent", report.page, 0.01, None, None))
            page_path.write_text(f"# complete {report.page}\n", encoding="utf-8")
            self.record.pages_written.append(report.page)
            self.record.write_sets[report.page] = sorted(write_roles)
            return
        page_path.write_text(f"# complete {report.page}\n", encoding="utf-8")
        self.record.pages_written.append(report.page)
    self.record.write_sets[report.page] = sorted(write_roles)
    from codewiki.src.be.updater.record import CallCost
    self.record.add_call(CallCost("leaf_agent", report.page, 0.01, {"input_tokens": 10, "output_tokens": 5}, None))

LeafAgentRunner.run = fake_leaf_run
IncrementalUpdater._plan = fake_plan

class _NoopDocGen:
    async def generate_module_documentation(self, new_graph, leaf_nodes):
        return None

from codewiki.src.be.dependency_analyzer.models.core import Node
graph = {
    "a.py::C1": Node(id="a.py::C1", name="C1", component_type="class", file_path="a.py", relative_path="a.py", source_code="class C1: pass", start_line=1, end_line=1),
    "b.py::C2": Node(id="b.py::C2", name="C2", component_type="class", file_path="b.py", relative_path="b.py", source_code="class C2: pass", start_line=1, end_line=1),
}

import logging as _logging
class _LeafLogHandler(_logging.Handler):
    def emit(self, record):
        try:
            m = record.getMessage()
        except Exception:
            return
        if m.startswith("DSH leaf progress:"):
            print("LEAFLOG " + m)
_lg = _logging.getLogger("codewiki.src.be")
_lg.setLevel(_logging.INFO)
_lg.addHandler(_LeafLogHandler())
"""


def _run_phase(docs: Path, repo: Path, resume: bool, fail_on: str = "", limit_on: str = "", reports_spec: dict | None = None, always_limit_on: str = "") -> subprocess.CompletedProcess:
    env = dict(
        os.environ,
        PYTHONPATH=os.pathsep.join([PY_LIB, VENDOR]),
        TEST_DOCS=str(docs),
        TEST_REPO=str(repo),
        FAIL_ON=fail_on,
        LIMIT_ON=limit_on,
        ALWAYS_LIMIT_ON=always_limit_on,
        REPORTS_SPEC=json.dumps(reports_spec) if reports_spec else "",
        PYTHONIOENCODING="utf-8",
    )
    phase_code = _COMMON + f"""
fr.install_incremental_adapters(resume={resume}, repo_path=r"{repo}")
class _Backend:
    def __init__(self):
        self._config = SimpleNamespace(request_limit=200)
cfg = SimpleNamespace(docs_dir=r"{docs}", repo_path=r"{repo}", layout="flat", get_prompt_addition=lambda: "", pricing={{}}, provider="test", max_token_per_module=1000)
from codewiki.src.be.updater.options import UpdateOptions
opts = UpdateOptions(extra={{"resume": {resume}}})
opts.use_stale_scan = False
updater = IncrementalUpdater(cfg, _Backend(), _NoopDocGen(), opts)
try:
    rec = asyncio.run(updater.run(None, graph, list(graph.keys()), {{}}))
    print("OUTCOME", rec.outcome, "WRITTEN", sorted(set(rec.pages_written)), "REMOVED", sorted(set(rec.pages_removed)), "OWN", len(rec.ownership or []), "FB", (rec.fallback or {{}}).get("fired"), "ERRCALLS", sum(1 for c in (rec.calls or []) if (c.get("error") if isinstance(c, dict) else getattr(c, "error", None))), "NOTES", "step0-note" in (rec.detector_notes or []))
except RuntimeError as e:
    print("CRASHED", e)
    sys.exit(9)
"""
    return subprocess.run(
        [sys.executable, "-c", phase_code], env=env, cwd=str(ROOT),
        capture_output=True, encoding="utf-8", errors="replace", timeout=90,
    )


class CrossTaskCheckpointTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="cw-xjob-resume-")
        self.repo = Path(self.tmp.name) / "repo"
        (self.repo / ".codewiki").mkdir(parents=True)
        (self.repo / ".codewiki" / "_meta.yaml").write_text("last_compiled_commit: basecommit123\n", encoding="utf-8")
        self.docs1 = Path(self.tmp.name) / "native-job-1"
        self._seed_baseline(self.docs1)

    def tearDown(self):
        fr.install_incremental_adapters(resume=False)
        self.tmp.cleanup()

    def _seed_baseline(self, docs: Path):
        docs.mkdir(parents=True, exist_ok=True)
        (docs / "A.md").write_text("# baseline A\n", encoding="utf-8")
        (docs / "module_tree.json").write_text('{"A": {"components": ["a.py::C1"], "children": {}}}', encoding="utf-8")
        gdir = docs / "temp" / "dependency_graphs"
        gdir.mkdir(parents=True, exist_ok=True)
        (gdir / "repo_dependency_graph.json").write_text('{"BASE": {"id": "BASE"}}', encoding="utf-8")

    def test_resume_across_different_job_temp_dirs_skips_done_leaves(self):
        """任务 1 在 docs1 崩溃；任务 2 用全新 docs2（水合基线后现场）续跑，跳过 A 不重算 _plan。"""
        p1 = _run_phase(self.docs1, self.repo, resume=True, fail_on="B")
        self.assertEqual(p1.returncode, 9, f"{p1.stdout}\n{p1.stderr}")
        store = fr.checkpoint_root(self.repo)
        self.assertTrue((store / "plan.json").is_file(), "崩溃后断点仓库必须保留")

        # 模拟下一轮新 jobId 的临时目录：Node 只做标准基线水合
        docs2 = Path(self.tmp.name) / "native-job-2"
        self._seed_baseline(docs2)

        p2 = _run_phase(docs2, self.repo, resume=True, fail_on="")
        self.assertEqual(p2.returncode, 0, f"{p2.stdout}\n{p2.stderr}")
        t2 = [json.loads(l) for l in (docs2 / "trace.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertNotIn("plan", [x["kind"] for x in t2], f"续跑绝不能重算 _plan：{t2}")
        leaf_starts = [x["val"].split("@")[0] for x in t2 if x["kind"] == "leaf_start"]
        self.assertEqual(leaf_starts, ["B"], f"只应重跑未完成的 B：{leaf_starts}")
        self.assertEqual((docs2 / "A.md").read_text(encoding="utf-8"), "# complete A\n", "A 的完成正文必须从断点仓库恢复到新 docsDir")
        self.assertEqual((docs2 / "B.md").read_text(encoding="utf-8"), "# complete B\n")
        self.assertFalse(store.exists(), "全部叶子完成后断点仓库必须清理")

    def test_each_completed_leaf_emits_dsh_leaf_progress_log(self):
        """每完成一片叶子必须发一条 DSH leaf progress 日志（面板计数/百分比据此刷新）。"""
        p = _run_phase(self.docs1, self.repo, resume=True)
        self.assertEqual(p.returncode, 0, f"{p.stdout}\n{p.stderr}")
        logs = [l.split("LEAFLOG ", 1)[1] for l in p.stdout.splitlines() if "LEAFLOG " in l]
        self.assertIn("DSH leaf progress: 0/2 (running) pages=0", logs, logs)
        self.assertIn("DSH leaf progress: 1/2 (merged) pages=1", logs, logs)
        self.assertIn("DSH leaf progress: 2/2 (merged) pages=2", logs, logs)

    def test_partial_finish_without_crash_keeps_checkpoint_for_next_task(self):
        """叶子撞预算失败导致本轮正常返回时，断点仍保留供下轮续跑。"""
        src = "import fsoft_runtime as fr\n" + _COMMON
        phase_code = src + f"""
fr.install_incremental_adapters(resume=True, repo_path=r"{self.repo}")
from types import SimpleNamespace
class _B:
    def __init__(self): self._config = SimpleNamespace(request_limit=200)
cfg = SimpleNamespace(docs_dir=r"{self.docs1}", repo_path=r"{self.repo}", layout="flat", get_prompt_addition=lambda: "", pricing={{}}, provider="test", max_token_per_module=1000)
from codewiki.src.be.updater.options import UpdateOptions
opts = UpdateOptions(); opts.use_stale_scan = False
up = IncrementalUpdater(cfg, _B(), _NoopDocGen(), opts)
rec = asyncio.run(up.run(None, graph, list(graph.keys()), {{}}))
print("STORE_LEFT", (fr.checkpoint_root(r"{self.repo}") / "plan.json").is_file())
"""
        r = subprocess.run([sys.executable, "-c", phase_code], env=dict(os.environ, PYTHONPATH=os.pathsep.join([PY_LIB, VENDOR]), TEST_DOCS=str(self.docs1), TEST_REPO=str(self.repo), LIMIT_ON="B", PYTHONIOENCODING="utf-8"), capture_output=True, encoding="utf-8", timeout=90)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("STORE_LEFT True", r.stdout, r.stdout)

    def test_request_limit_no_budget_boost_fails_once_then_resumes_next_round(self):
        p1 = _run_phase(self.docs1, self.repo, resume=True, limit_on="B")
        self.assertEqual(p1.returncode, 0, f"{p1.stdout}\n{p1.stderr}")
        traces = [json.loads(l) for l in (self.docs1 / "trace.jsonl").read_text(encoding="utf-8").splitlines()]
        limits_seen = [x["val"] for x in traces if x["kind"] == "leaf_limit_fail" or x["kind"] == "leaf_limit_ok"]
        self.assertEqual(limits_seen, ["B@200"], f"撞预算不得扩容到 400 整叶重跑：{limits_seen}")
        self.assertFalse((self.docs1 / "B.md").exists(), "新增失败叶子没有基线页，半成品页回滚后不应残留")
        self.assertIn("ERRCALLS 1", p1.stdout, f"失败叶子必须保留失败 CallCost 如实报 partial：{p1.stdout}")

        docs2 = self.docs1.parent / "native-job-2"
        self._seed_baseline(docs2)
        p2 = _run_phase(docs2, self.repo, resume=True)
        self.assertEqual(p2.returncode, 0, f"{p2.stdout}\n{p2.stderr}")
        traces2 = [json.loads(l) for l in (docs2 / "trace.jsonl").read_text(encoding="utf-8").splitlines()]
        starts2 = [x["val"].split("@")[0] for x in traces2 if x["kind"] == "leaf_start"]
        self.assertEqual(starts2, ["B"], f"下一轮续跑只应重试失败的 B：{starts2}")
        self.assertFalse(fr.checkpoint_root(self.repo).exists(), "续跑完成后断点仓库清空")

    def test_persistent_limit_failure_keeps_errors_rolls_back_half_page_and_resumes_only_failed_leaf(self):
        # 首轮基线 B.md 写入标记，以便断言失败叶半成品页被回滚
        (self.docs1 / "B.md").write_text("BASELINE_B\n", encoding="utf-8")
        p1 = _run_phase(self.docs1, self.repo, resume=True, always_limit_on="B")
        self.assertEqual(p1.returncode, 0, f"{p1.stdout}\n{p1.stderr}")
        # 1) 只以原始预算 200 跑一次，不扩容重跑
        traces = [json.loads(l) for l in (self.docs1 / "trace.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertEqual([x["val"] for x in traces if x["kind"] == "leaf_always_limit_fail"], ["B@200"])
        # 2) record.calls 保留 error，entry._failed_calls_of 读得到（不被洗白成 done）
        self.assertIn("ERRCALLS 1", p1.stdout, p1.stdout)
        # 失败叶子不落账也不发 merged 进度日志：A 完成是 1/2，不能被 B 推成 2/2
        leaf_logs = [l.split("LEAFLOG ", 1)[1] for l in p1.stdout.splitlines() if "LEAFLOG " in l]
        self.assertIn("DSH leaf progress: 1/2 (merged) pages=1", leaf_logs, leaf_logs)
        self.assertNotIn("DSH leaf progress: 2/2 (merged) pages=2", leaf_logs, leaf_logs)
        # 3) B.md 已回滚到基线内容（而非半成品 "# partial B"），且断点未清
        self.assertEqual((self.docs1 / "B.md").read_text(encoding="utf-8"), "BASELINE_B\n")
        store = fr.checkpoint_root(self.repo)
        self.assertTrue((store / "plan.json").is_file(), "最终失败的叶子必须保留断点供下轮续跑")

        # 第二轮恢复上限（不再 LIMIT），新 docsDir：A 被跳过，仅重试 B，完成后断点清空
        self.docs2 = self.docs1.parent / "native-job-2"
        self._seed_baseline(self.docs2)
        p2 = _run_phase(self.docs2, self.repo, resume=True)
        self.assertEqual(p2.returncode, 0, f"{p2.stdout}\n{p2.stderr}")
        traces2 = [json.loads(l) for l in (self.docs2 / "trace.jsonl").read_text(encoding="utf-8").splitlines()]
        leaf_starts = [x["val"] for x in traces2 if x["kind"] == "leaf_start"]
        self.assertTrue(all(not x.startswith("A@") for x in leaf_starts), f"续跑不得重写已完成的 A：{leaf_starts}")
        self.assertTrue(any(x.startswith("B@") for x in leaf_starts), f"续跑必须重试失败的 B：{leaf_starts}")
        self.assertFalse(store.exists(), "全部叶子完成后断点清空")

    def test_graph_change_invalidates_checkpoint(self):
        p1 = _run_phase(self.docs1, self.repo, resume=True, fail_on="B")
        self.assertEqual(p1.returncode, 9)
        store = fr.checkpoint_root(self.repo)
        raw = json.loads((store / "plan.json").read_text(encoding="utf-8"))
        raw["graph_hash"] = "different"
        (store / "plan.json").write_text(json.dumps(raw), encoding="utf-8")

        docs2 = Path(self.tmp.name) / "native-job-3"
        self._seed_baseline(docs2)
        p2 = _run_phase(docs2, self.repo, resume=True, fail_on="")
        self.assertEqual(p2.returncode, 0, p2.stderr)
        plans = [json.loads(l) for l in (docs2 / "trace.jsonl").read_text(encoding="utf-8").splitlines() if '"plan"' in l]
        self.assertEqual(len(plans), 1, "graph_hash 不一致时必须在干净基线上重新 _plan")

    def test_baseline_commit_advance_invalidates_checkpoint(self):
        p1 = _run_phase(self.docs1, self.repo, resume=True, fail_on="B")
        self.assertEqual(p1.returncode, 9)
        # 模拟另一任务把基线推进了
        (self.repo / ".codewiki" / "_meta.yaml").write_text("last_compiled_commit: newbase999\n", encoding="utf-8")
        docs2 = Path(self.tmp.name) / "native-job-4"
        self._seed_baseline(docs2)
        p2 = _run_phase(docs2, self.repo, resume=True, fail_on="")
        self.assertEqual(p2.returncode, 0, p2.stderr)
        plans = [json.loads(l) for l in (docs2 / "trace.jsonl").read_text(encoding="utf-8").splitlines() if '"plan"' in l]
        self.assertEqual(len(plans), 1, "基线 commit 变化后不能套用旧冻结计划")


if __name__ == "__main__":
    unittest.main()
