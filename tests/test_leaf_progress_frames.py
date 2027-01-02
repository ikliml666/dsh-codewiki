"""叶子级进度帧测试：每完成一片叶子发一条 DSH leaf progress 日志，心跳帧按叶子完成度刷新。

回归背景：增量轮里 writtenCount 是「相对基线的文档路径改动数」，上限就是文档总数，
第一帧就饱和（真机曾停在 31 篇）；修复前每片叶子完成也不发任何进度日志/帧，
面板「已写 N 篇」与 articles 百分比整轮不动。
"""

from __future__ import annotations

import logging
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
VENDOR = ROOT / "vendor" / "fsoft-codewiki"
ENTRY_DIR = ROOT / "lib" / "engine" / "python"
for p in (str(VENDOR), str(ENTRY_DIR)):
    if p not in sys.path:
        sys.path.insert(0, p)

import entry  # noqa: E402
import fsoft_runtime as fr  # noqa: E402
from stage_map import articles_percent  # noqa: E402


class FakeTracker:
    """最小 ProgressTracker：只保留 bridge_progress 读取/包装的三个方法。"""

    def __init__(self):
        self.current_stage = 0
        self.stage_progress = 0.0

    def start_stage(self, stage, description=None):
        self.current_stage = stage
        self.stage_progress = 0.0

    def update_stage(self, progress, message=None):
        self.stage_progress = progress

    def complete_stage(self, message=None):
        self.stage_progress = 1.0


class LeafProgressPipeTests(unittest.TestCase):
    def setUp(self):
        entry._reset_detail()
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.docs = self.root / "docs"
        self.docs.mkdir()
        self.store = self.root / "checkpoint"
        self.store.mkdir()
        self.logger = logging.getLogger("codewiki.src.be")
        self.prev_level = self.logger.level
        self.handler = entry._DetailHandler()
        self.logger.setLevel(logging.INFO)
        self.logger.addHandler(self.handler)

    def tearDown(self):
        self.logger.removeHandler(self.handler)
        self.logger.setLevel(self.prev_level)
        entry._reset_detail()
        self.tmp.cleanup()

    def _emit(self, active, done_keys, state="merged"):
        """写账本行、把本轮 active 叶子集合放进上下文后发一条叶子进度日志。"""
        rows = "".join('{"key": "%s"}\n' % k for k in done_keys)
        (self.store / "progress.jsonl").write_text(rows, encoding="utf-8")
        token = fr._CURRENT_LEAF_KEYS.set(frozenset(active))
        try:
            fr._emit_leaf_progress(self.store, state)
        finally:
            fr._CURRENT_LEAF_KEYS.reset(token)

    def _bridge(self):
        tracker = FakeTracker()
        adapter = SimpleNamespace(progress_tracker=tracker)
        with patch.object(entry, "emit"):
            entry.bridge_progress(adapter, "req-test", docs_dir=str(self.docs))
        return tracker

    def test_leaf_log_drives_pages_written_and_percent(self):
        tracker = self._bridge()
        active = ["leaf-%d" % i for i in range(18)]
        frames = []
        with patch.object(entry, "emit", side_effect=frames.append):
            tracker.start_stage(2, "Incremental Update")
            self.logger.info("Updating leaf engine_4 (mode=update)")
            self._emit(active, active[:5], "merged")
            frames.clear()
            tracker.update_stage(0.5, "正在写 engine_4")
        frame = frames[-1]
        self.assertEqual(frame["stage"], "articles")
        self.assertEqual(frame["pagesWritten"], 5)
        self.assertEqual(frame["percent"], articles_percent(5, 18))
        self.assertEqual(frame["detail"], "已完成 5/18 个模块，正在写 engine_4")

    def test_zero_completed_leaves_reports_zero_not_changed_paths(self):
        tracker = self._bridge()
        active = ["leaf-%d" % i for i in range(18)]
        frames = []
        with patch.object(entry, "emit", side_effect=frames.append):
            tracker.start_stage(2, "Incremental Update")
            # 基线之后新增一篇文档 → written_now 报「改动 1 篇」
            (self.docs / "new_page.md").write_text("# new", encoding="utf-8")
            # 但本轮叶子还没完成任何一片：已写篇数必须是 0，不能回退到改动路径数
            self._emit(active, [], "running")
            frames.clear()
            tracker.complete_stage("")
        frame = frames[-1]
        self.assertEqual(frame["writtenCount"], 1)
        self.assertEqual(frame["pagesWritten"], 0)
        self.assertEqual(frame["percent"], articles_percent(0, 18))

    def test_leaf_progress_log_does_not_clobber_current_module(self):
        self._bridge()
        active = ["leaf-%d" % i for i in range(18)]
        self.logger.info("Updating leaf engine_4_entry_protocol (mode=update)")
        self._emit(active, active[:11], "merged")
        self.assertEqual(entry._DETAIL["leaf_done"], 11)
        self.assertEqual(entry._DETAIL["leaf_total"], 18)
        self.assertTrue(entry._DETAIL["leaf_active"])
        self.assertEqual(entry._DETAIL["module"], "engine_4_entry_protocol")
        self.assertEqual(entry.detail_suffix(), "，已完成 11/18 个模块，正在写 engine_4_entry_protocol")

    def test_done_counts_active_keys_once_ignoring_duplicates_and_foreign_rows(self):
        self._bridge()
        active = ["leaf-0", "leaf-1"]
        self._emit(active, ["leaf-0", "leaf-0", "leaf-foreign", "leaf-1"], "merged")
        self.assertEqual(entry._DETAIL["leaf_done"], 2)
        self.assertEqual(entry._DETAIL["leaf_total"], 2)

    def test_resume_running_log_starts_from_completed_leaves(self):
        self._bridge()
        active = ["leaf-%d" % i for i in range(18)]
        self._emit(active, active[:11], "running")
        self.assertEqual(entry._DETAIL["leaf_done"], 11)
        self.assertEqual(entry._DETAIL["leaf_total"], 18)
        self.assertEqual(entry.detail_suffix(), "，已完成 11/18 个模块")


if __name__ == "__main__":
    unittest.main()
