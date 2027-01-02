"""设置页「父总览刷新并发」经 entry.py 下发的协议接线。"""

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

_ENV_KEYS = (
    "CODEWIKI_BASE_URL",
    "CODEWIKI_API_KEY",
    "CODEWIKI_MAIN_MODEL",
    "CODEWIKI_STALE_FIX_CONCURRENCY",
    "CODEWIKI_OVERVIEW_REFRESH_CONCURRENCY",
)


class OverviewRefreshConcurrencySettingTest(unittest.TestCase):
    def _call(self, payload):
        import entry

        env = {"CODEWIKI_BASE_URL": "http://127.0.0.1:9/v1", "CODEWIKI_API_KEY": "k", "CODEWIKI_MAIN_MODEL": "m"}
        old = {k: os.environ.get(k) for k in _ENV_KEYS}
        os.environ.update(env)
        os.environ.pop("CODEWIKI_OVERVIEW_REFRESH_CONCURRENCY", None)
        try:
            with tempfile.TemporaryDirectory(prefix="cw-orc-entry-") as tmp:
                full = {**payload, "repoPath": tmp, "docsDir": str(Path(tmp) / ".codewiki")}
                res = entry.action_generate("req-orc", full, is_update=False)
                return res, os.environ.get("CODEWIKI_OVERVIEW_REFRESH_CONCURRENCY")
        finally:
            for k, v in old.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v

    def test_missing_key_fails_loudly(self):
        res, _env = self._call(
            {"emptyStreakLimit": 3, "leafNoProgressLimit": 6, "staleFixConcurrency": 2}
        )
        self.assertEqual(res.get("outcome"), "failed")
        self.assertIn("overviewRefreshConcurrency", str(res.get("error")))

    def test_payload_value_becomes_engine_env(self):
        import codewiki.cli.adapters.doc_generator as dg

        orig = dg.CLIDocumentationGenerator

        class _Stop(Exception):
            pass

        class _Boom:
            def __init__(self, *args, **kwargs):
                raise _Stop("stop right after env wiring")

        dg.CLIDocumentationGenerator = _Boom
        try:
            res, env = self._call(
                {
                    "emptyStreakLimit": 3,
                    "leafNoProgressLimit": 6,
                    "staleFixConcurrency": 2,
                    "overviewRefreshConcurrency": 4,
                }
            )
        finally:
            dg.CLIDocumentationGenerator = orig
        self.assertEqual(env, "4", "payload.overviewRefreshConcurrency 必须写入 CODEWIKI_OVERVIEW_REFRESH_CONCURRENCY")
        self.assertEqual(res.get("outcome"), "failed")


if __name__ == "__main__":
    unittest.main()
