"""断点续跑叠加层只铺账本内页面、清理孤儿页快照的回归测试。"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
VENDOR_SRC = REPO_ROOT / "vendor" / "fsoft-codewiki"
ENGINE_PY = REPO_ROOT / "lib" / "engine" / "python"
for p in (str(VENDOR_SRC), str(ENGINE_PY)):
    if p not in sys.path:
        sys.path.insert(0, p)

import fsoft_runtime as rt  # noqa: E402


class OverlayOrphanPagesTests(unittest.TestCase):
    def test_unaccounted_pages_store_files_not_copied_and_removed(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            docs = root / "docs"
            store = root / "store"
            (docs / "engine_4").mkdir(parents=True)
            (store / "base" / "engine_4").mkdir(parents=True)
            (store / "pages" / "engine_4").mkdir(parents=True)
            (store / "pages" / "orphan").mkdir(parents=True)

            # 基线页
            (docs / "engine_4.md").write_text("baseline", encoding="utf-8")
            (store / "base" / "engine_4.md").write_text("baseline", encoding="utf-8")
            # 账本记录的已完成页
            (docs / "engine_4" / "api.md").write_text("done", encoding="utf-8")
            (store / "pages" / "engine_4" / "api.md").write_text("done", encoding="utf-8")
            # pages/ 里的未记账残留孤儿页
            orphan = store / "pages" / "orphan" / "old.md"
            orphan.write_text("orphan", encoding="utf-8")

            rt._append_jsonl(rt._progress_file(store), {
                "key": "leaf/1", "changed_rel": ["engine_4/api.md"], "removed_rel": [], "delta": {}
            })

            base_pages = rt._snapshot_base(docs, store / "base")
            # 模拟 docsDir 已被半成品写过孤儿页或还没写孤儿页
            rt._apply_done_overlay(docs, store, base_pages)

            self.assertFalse((docs / "orphan" / "old.md").exists())
            self.assertFalse(orphan.exists(), "pages_store 里的孤儿残留应被清理")
            self.assertEqual((docs / "engine_4" / "api.md").read_text(encoding="utf-8"), "done")
            self.assertEqual((docs / "engine_4.md").read_text(encoding="utf-8"), "baseline")


if __name__ == "__main__":
    unittest.main()
