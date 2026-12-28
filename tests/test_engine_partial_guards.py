"""治理「经常性 partial」的 Python 侧根因回归：

1. 增量轮的权威 module_tree 覆盖写（orchestrator.py:387 重聚类新树）绝不能被全量
   `_merge_tree` 全局合并成并集而报「组件归属冲突」；合并语义只应在全量并行窗口内生效。
2. entry.py 的产物 metadata.generation_info.commit_id 必须对齐本轮实际输入 commit
   （包括增量中断/_salvage/增量成功后 metadata 被重水合旧值覆盖的场景）。
"""

from __future__ import annotations

import json
import os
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

from codewiki.src.utils import file_manager  # noqa: E402

import entry  # noqa: E402
import full_parallel_runtime as fpr  # noqa: E402


class TreeWriteSemanticsTests(unittest.TestCase):
    def setUp(self):
        fpr.install_full_runtime(2)
        self.tmp = tempfile.TemporaryDirectory(prefix="cw-tree-")
        self.tree_path = os.path.join(self.tmp.name, "module_tree.json")
        self.old_tree = {
            "old_module": {"components": ["src/a.py::A"], "children": {}},
            "shared": {"components": ["src/b.py::B", "src/c.py::C"], "children": {}},
        }
        fpr._ORIG_SAVE(self.old_tree, self.tree_path)

    def tearDown(self):
        self.tmp.cleanup()

    def test_authoritative_overwrite_outside_parallel_window(self):
        new_tree = {
            "renamed_module": {"components": ["src/b.py::B", "src/c.py::C"], "children": {}},
        }
        file_manager.save_json(new_tree, self.tree_path)
        on_disk = file_manager.load_json(self.tree_path)
        self.assertNotIn("old_module", on_disk, "权威覆盖写不能保留已废弃的旧模块")
        self.assertNotIn("shared", on_disk)
        self.assertIn("renamed_module", on_disk)
        self.assertEqual(
            on_disk["renamed_module"]["components"],
            ["src/b.py::B", "src/c.py::C"],
        )

    def test_parallel_window_still_merges_sibling_submodules(self):
        with fpr.parallel_tree_merge_scope():
            file_manager.save_json(
                {"root": {"components": ["src/a.py::A"], "children": {"sub_a": {"components": ["src/a.py::A"], "children": {}}}}},
                self.tree_path,
            )
            file_manager.save_json(
                {"root": {"components": ["src/b.py::B"], "children": {"sub_b": {"components": ["src/b.py::B"], "children": {}}}}},
                self.tree_path,
            )
        on_disk = file_manager.load_json(self.tree_path)
        children = on_disk["root"]["children"]
        self.assertIn("sub_a", children)
        self.assertIn("sub_b", children)
        self.assertEqual(sorted(on_disk["root"]["components"]), ["src/a.py::A", "src/b.py::B"])

    def test_merge_scope_is_task_local_under_async_gather(self):
        import asyncio

        entered_child = asyncio.Event()
        outside_done = asyncio.Event()

        async def writer_outside():
            # 在 scope 外并发写权威树：若误用全局 bool，会被并行窗口合并成保留 child_a
            await entered_child.wait()
            file_manager.save_json(
                {"outside": {"components": ["src/z.py::Z"], "children": {}}},
                self.tree_path,
            )
            outside_done.set()

        async def child_task():
            file_manager.save_json(
                {"root": {"components": ["src/a.py::A"], "children": {"child_a": {"components": ["src/a.py::A"], "children": {}}}}},
                self.tree_path,
            )
            entered_child.set()
            await outside_done.wait()

        async def run():
            with fpr.parallel_tree_merge_scope():
                await asyncio.gather(child_task(), writer_outside())

        # 把 scope 只包住并行子任务：child_task 在 scope 内、writer_outside 在另一 task 默认 context 里不带 scope
        async def run_isolated():
            async def isolated_child():
                with fpr.parallel_tree_merge_scope():
                    await child_task()

            await asyncio.gather(isolated_child(), writer_outside())

        asyncio.run(run_isolated())
        on_disk = file_manager.load_json(self.tree_path)
        self.assertIn("outside", on_disk)
        self.assertNotIn("root", on_disk, "scope 外的并发写不得继承其他 task 的合并标志")


class ArtifactCommitAlignmentTests(unittest.TestCase):
    def test_align_artifact_commit_updates_metadata_commit_id(self):
        self.assertTrue(hasattr(entry, "_align_artifact_commit"), "entry.py 缺少 _align_artifact_commit")
        target = "0123456789abcdef0123456789abcdef01234567"
        with tempfile.TemporaryDirectory(prefix="cw-meta-") as tmp:
            meta_path = Path(tmp) / "metadata.json"
            meta_path.write_text(
                json.dumps({"generation_info": {"commit_id": "f" * 40, "language": "zh"}}),
                encoding="utf-8",
            )
            entry._align_artifact_commit(Path(tmp), target)
            saved = json.loads(meta_path.read_text(encoding="utf-8"))
            self.assertEqual(saved["generation_info"]["commit_id"], target)
            self.assertEqual(saved["generation_info"]["language"], "zh")

    def test_handle_request_generate_rewrites_metadata_commit_id(self):
        target = "0123456789abcdef0123456789abcdef01234567"
        with tempfile.TemporaryDirectory(prefix="cw-req-") as tmp:
            docs = Path(tmp)
            (docs / "metadata.json").write_text(
                json.dumps({"generation_info": {"commit_id": "e" * 40}}),
                encoding="utf-8",
            )
            orig = entry.action_generate
            entry.action_generate = lambda request_id, payload, is_update=False: {
                "outcome": "done",
                "artifacts": {"docsDir": str(docs)},
            }
            try:
                _, result = entry.handle_request({
                    "requestId": "r1",
                    "action": "generate",
                    "commitId": target,
                    "docsDir": str(docs),
                })
            finally:
                entry.action_generate = orig
            self.assertEqual(result["outcome"], "done")
            saved = json.loads((docs / "metadata.json").read_text(encoding="utf-8"))
            self.assertEqual(saved["generation_info"]["commit_id"], target)


if __name__ == "__main__":
    unittest.main(verbosity=2)
