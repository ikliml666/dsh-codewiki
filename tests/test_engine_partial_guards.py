"""治理「经常性 partial」的 Python 侧根因回归：

1. entry.py 的产物 metadata.generation_info.commit_id 必须对齐本轮实际输入 commit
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
