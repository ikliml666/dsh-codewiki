"""断点续跑叠加层只铺账本内页面、清理孤儿页快照的回归测试。"""

from __future__ import annotations

import json
import shutil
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
            rt._apply_done_overlay(docs, store, base_pages, [])

            self.assertFalse((docs / "orphan" / "old.md").exists())
            self.assertFalse(orphan.exists(), "pages_store 里的孤儿残留应被清理")
            self.assertEqual((docs / "engine_4" / "api.md").read_text(encoding="utf-8"), "done")
            self.assertEqual((docs / "engine_4.md").read_text(encoding="utf-8"), "baseline")

    def test_prepare_removed_pages_not_restored_by_resume_overlay(self):
        """重聚类在首轮 prepare 删掉的旧叶页/父页，续跑恢复 base 快照后不能又铺回来。"""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            docs = root / "docs"
            store = root / "store"
            (docs / "engine_4").mkdir(parents=True)
            (docs / "engine_4" / "engine_4_entry_protocol.md").write_text("old leaf", encoding="utf-8")
            (docs / "engine_4.md").write_text("old parent", encoding="utf-8")
            (docs / "keep.md").write_text("keep", encoding="utf-8")

            base_pages = rt._snapshot_base(docs, store / "base")

            # 首轮 prepare 的重聚类删掉旧叶页与旧父页，新叶页完成并记入 pages/ 账本
            (docs / "engine_4" / "engine_4_entry_protocol.md").unlink()
            (docs / "engine_4.md").unlink()
            new_page = docs / "engine_4" / "engine_4_engine.md"
            new_page.write_text("new leaf", encoding="utf-8")
            copy = rt._pages_dir(store) / "engine_4" / "engine_4_engine.md"
            copy.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(new_page, copy)
            rt._append_jsonl(rt._progress_file(store), {
                "key": "leaf/new", "changed_rel": ["engine_4/engine_4_engine.md"], "removed_rel": [], "delta": {}
            })

            # 续跑：docs 先被还原成 base 快照，旧页随之回到现场
            rt._restore_base(docs, store)
            self.assertTrue((docs / "engine_4" / "engine_4_entry_protocol.md").exists())
            self.assertTrue((docs / "engine_4.md").exists())

            rt._apply_done_overlay(
                docs, store, base_pages, removed_pages=["engine_4_entry_protocol", "engine_4"]
            )

            self.assertFalse((docs / "engine_4" / "engine_4_entry_protocol.md").exists())
            self.assertFalse((docs / "engine_4.md").exists())
            self.assertEqual(new_page.read_text(encoding="utf-8"), "new leaf")
            self.assertEqual((docs / "keep.md").read_text(encoding="utf-8"), "keep")

    def test_load_saved_plan_reapplies_plan_removed_pages(self):
        """_load_saved_plan 从冻结计划取 removed_pages，续跑还原现场后重放删页。"""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            repo = root / "repo"
            docs = root / "docs"
            store = rt.checkpoint_root(repo)
            (docs / "engine_4").mkdir(parents=True)
            (docs / "engine_4" / "engine_4_entry_protocol.md").write_text("old", encoding="utf-8")
            base_pages = rt._snapshot_base(docs, rt._base_dir(store))
            rt._atomic_write_json(rt._plan_file(store), {
                "version": rt.ADAPTER_VERSION,
                "graph_hash": "H",
                "base_commit": "",
                "base_pages": base_pages,
                "plan": {"removed_pages": ["engine_4_entry_protocol"], "active_keys": []},
            })
            saved = rt._load_saved_plan(store, str(repo), docs, "H", True)
            self.assertIsNotNone(saved)
            self.assertFalse((docs / "engine_4" / "engine_4_entry_protocol.md").exists())


if __name__ == "__main__":
    unittest.main()
