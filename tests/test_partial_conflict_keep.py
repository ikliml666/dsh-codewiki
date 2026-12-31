"""冲突时只串行重跑撞车页、保留非撞车已写页；断点重载账本不翻倍。"""
import asyncio
import os
import shutil
import sys
import tempfile
import types
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "lib" / "engine" / "python"))
sys.path.insert(0, str(ROOT / "vendor" / "fsoft-codewiki"))

import fsoft_runtime as fr  # noqa: E402
from codewiki.src.be.updater import pages as P  # noqa: E402
from codewiki.src.be.updater.record import CallCost, UpdateRecord  # noqa: E402

RUN_LOG = []


class FakeOptions:
    def __init__(self, resume=False):
        self.extra = {"resume": resume, "moduleConcurrency": 2}

    def to_dict(self):
        return {"extra": dict(self.extra)}


class FakeReport:
    def __init__(self, page):
        self.page = page
        self.mode = "edit"
        self.leaf_path = (page,)


class FakeRunner:
    def __init__(self, config, backend, docs_dir, graph, tree, diff, opts, record):
        self.docs_dir = docs_dir
        self.record = record

    async def run(self, report, roles, component_ids):
        isolated = os.path.basename(os.path.normpath(self.docs_dir)).isdigit()
        tag = "iso" if isolated else "serial"
        RUN_LOG.append((report.page, sorted(roles.keys()), tag))
        for stem in roles:
            path = P.page_path(self.docs_dir, stem)
            Path(path).parent.mkdir(parents=True, exist_ok=True)
            Path(path).write_text(f"new {stem} by {report.page} ({tag})\n", encoding="utf-8")
            self.record.pages_written.append(stem)
        self.record.write_sets[report.page] = sorted(roles.keys())
        self.record.add_call(CallCost("leaf_agent", report.page, 1.0, {"requests": 10}, None))


class TestPartialConflictKeep(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="cw-conflict-test-")
        self.docs = os.path.join(self.d, "docs")
        os.makedirs(self.docs)
        (Path(self.docs) / "metadata.json").write_text('{"generation_info": {"layout": "flat"}}', encoding="utf-8")
        for stem in ("shared", "a_only", "b_only"):
            Path(self.docs, f"{stem}.md").write_text(f"old {stem}\n", encoding="utf-8")
        self._orig_runner = fr.LeafAgentRunner
        fr.LeafAgentRunner = FakeRunner
        RUN_LOG.clear()

    def tearDown(self):
        fr.LeafAgentRunner = self._orig_runner
        shutil.rmtree(self.d, ignore_errors=True)

    def _updater(self, resume=False):
        rec = UpdateRecord(options=FakeOptions(resume), revision={})
        roles_map = {
            "leafA": {"shared": ["c1"], "a_only": ["c2"]},
            "leafB": {"shared": ["c1"], "b_only": ["c3"]},
        }
        return types.SimpleNamespace(
            record=rec, docs_dir=self.docs, config=types.SimpleNamespace(docs_dir=""), backend=None,
            opts=FakeOptions(resume), whole_repo=False,
            _write_roles=lambda report, *a: roles_map[report.page],
        )

    def test_partial_keep_and_resume_consistency(self):
        order = [("leafA",), ("leafB",)]
        reports = {("leafA",): FakeReport("leafA"), ("leafB",): FakeReport("leafB")}
        asyncio.run(fr.run_leaf_order(self._updater(False), order, reports, {}, {"c1": 1, "c2": 2, "c3": 3}, ["c1", "c2", "c3"]))

        # 第一次跑后 checkpoint 已清理，手工验证结果：
        b_only = (Path(self.docs) / "b_only.md").read_text(encoding="utf-8")
        self.assertIn("by leafB (iso)", b_only, "未撞车的 b_only 必须直接保留隔离成果，不能丢弃重跑")
        iso_b_roles = [r for r in RUN_LOG if r[0] == "leafB" and r[2] == "iso"][0][1]
        self.assertEqual(iso_b_roles, ["b_only", "shared"])
        serial_runs = [r for r in RUN_LOG if r[2] == "serial"]
        self.assertTrue(len(serial_runs) >= 1, "存在 shared 冲突，必须至少有一次串行补跑")
        for _, rroles, _ in serial_runs:
            self.assertNotIn("b_only", rroles, "串行补跑只允许跑撞车页，不能重跑非冲突页")

        # 强一致性校验：completed[key] 的 calls 合并起来必须等于第一轮 rec.calls 的条数（不丢串行 calls、不翻倍）
        import json as _json
        u3 = self._updater(False)
        orig_sig3 = fr._signature
        fr._signature = lambda *a: "resume-check"
        try:
            fr.write_checkpoint(self.docs, "resume-check", {})
            # 直接模拟每合并一片写 checkpoint 后的内容：重跑一次完整流程但禁用 clear_checkpoint 末尾清理
            orig_cc = fr.clear_checkpoint
            captured = {}
            def fake_clear(d):
                captured['data'] = _json.loads(Path(fr.checkpoint_path(d)).read_text(encoding='utf-8'))
            fr.clear_checkpoint = fake_clear
            try:
                RUN_LOG.clear()
                asyncio.run(fr.run_leaf_order(u3, order, reports, {}, {"c1":1,"c2":2,"c3":3}, ["c1","c2","c3"]))
            finally:
                fr.clear_checkpoint = orig_cc
            saved_calls = sum(len(v.get('calls', [])) for v in captured['data']['completed'].values())
            assert saved_calls == len(u3.record.calls), f"completed 存档 calls({saved_calls}) 与 rec.calls({len(u3.record.calls)}) 不一致"
        finally:
            fr._signature = orig_sig3

        # 再测中途有 checkpoint 断点恢复时，_merge_delta 合并 completed 与 rec 的一致性
        u1 = self._updater(False)
        # 模拟一个已完成叶子的 checkpoint
        sig = "test-sig"
        completed = {"0": {
            "calls": [{"kind": "leaf_agent", "target": "leafA", "seconds": 1, "usage": {"requests": 10}, "error": None}],
            "verdicts": [], "pages_written": ["a_only"], "pages_removed": [],
            "write_set_violations": [], "detector_notes": [], "errors": [],
            "write_sets": {"leafA": ["a_only"]},
        }}
        fr.write_checkpoint(self.docs, sig, completed)
        u1.opts.extra["resume"] = True
        orig_sig = fr._signature
        fr._signature = lambda *a: sig
        try:
            RUN_LOG.clear()
            asyncio.run(fr.run_leaf_order(u1, order, reports, {}, {"c1": 1, "c2": 2, "c3": 3}, ["c1", "c2", "c3"]))
        finally:
            fr._signature = orig_sig
        # leafA(index 0) 从 checkpoint 恢复，只跑 index 1 的 leafB
        self.assertFalse(any(r[0] == "leafA" for r in RUN_LOG), "已完成断点叶子不应重跑")
        self.assertEqual(len(u1.record.calls), 1 + sum(1 for r in RUN_LOG), f"calls 数量应等于断点恢复(1) + 新跑次数，实得 {len(u1.record.calls)}")


if __name__ == "__main__":
    unittest.main()
