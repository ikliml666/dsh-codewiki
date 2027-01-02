"""Step 6.2: stale fixes run concurrently across hit pages, bounded by env."""

import asyncio
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[1]
VENDOR_SRC = REPO_ROOT / "vendor" / "fsoft-codewiki"
ENGINE_PY = REPO_ROOT / "lib" / "engine" / "python"
for p in (str(VENDOR_SRC), str(ENGINE_PY)):
    if p not in sys.path:
        sys.path.insert(0, p)

from codewiki.src.be.backend import AgentReply  # noqa: E402
from codewiki.src.be.updater.record import UpdateRecord  # noqa: E402
from codewiki.src.be.updater import stale_scan  # noqa: E402
from codewiki.src.be.updater.stale_scan import StaleScanner  # noqa: E402


class _FakeBackend:
    supports_concurrent_update_agents = True

    def __init__(self, delay=0.15):
        self.delay = delay
        self.active = 0
        self.max_active = 0
        self.calls = []

    async def run_update_agent(self, system_prompt, user_prompt, deps):
        self.calls.append(deps.current_module_name)
        self.active += 1
        self.max_active = max(self.max_active, self.active)
        try:
            await asyncio.sleep(self.delay)
            page = Path(deps.absolute_docs_path) / f"{deps.current_module_name}.md"
            page.write_text(
                page.read_text(encoding="utf-8").replace("old::X", "new::X"),
                encoding="utf-8",
            )
        finally:
            self.active -= 1
        return AgentReply(text='{"verdicts": {}}', usage=None, seconds=self.delay)


class _SerialOnlyBackend(_FakeBackend):
    supports_concurrent_update_agents = False


class _Breaker(BaseException):
    """Stand-in for ChannelBreakerTripped (a BaseException, not Exception)."""


class _BreakerBackend(_FakeBackend):
    async def run_update_agent(self, system_prompt, user_prompt, deps):
        if deps.current_module_name == "A":
            await asyncio.sleep(0.02)
            raise _Breaker("tripped")
        return await super().run_update_agent(system_prompt, user_prompt, deps)


def _make_scanner(tmp, backend, pages=("A", "B", "C")):
    docs = Path(tmp) / "docs"
    docs.mkdir()
    tree = {name: {"components": [], "children": {}} for name in pages}
    for name in pages:
        (docs / f"{name}.md").write_text(f"# {name}\n\n旧组件 old::X 说明。\n", encoding="utf-8")
    (docs / "module_tree.json").write_text(json.dumps(tree), encoding="utf-8")
    cfg = SimpleNamespace(repo_path=tmp, max_depth=1, get_prompt_addition=lambda: "")
    scanner = StaleScanner(cfg, backend, str(docs), {}, tree, UpdateRecord())
    diff = SimpleNamespace(renamed={"old::X": "new::X"}, deleted=set(), interface=set())
    return scanner, docs, diff


def _run_scanner(tmp, backend, pages=("A", "B", "C")):
    scanner, docs, diff = _make_scanner(tmp, backend, pages)
    summary = asyncio.run(scanner.run(diff, {}, set()))
    return scanner, summary, docs


class StaleFixConcurrencyTest(unittest.TestCase):
    def test_hit_pages_fixed_concurrently_within_limit(self):
        with tempfile.TemporaryDirectory() as tmp:
            backend = _FakeBackend(delay=0.15)
            with mock.patch.dict(os.environ, {"CODEWIKI_STALE_FIX_CONCURRENCY": "2"}):
                scanner, summary, docs = _run_scanner(tmp, backend)
            self.assertEqual(summary["fixed"], ["A", "B", "C"])
            self.assertEqual(sorted(backend.calls), ["A", "B", "C"])
            self.assertEqual(backend.max_active, 2, "3 页命中、并发上限 2 时必须两页同时在飞")
            self.assertEqual(len(scanner.record.calls), 3)
            self.assertTrue(all(c["kind"] == "stale_fix" for c in scanner.record.calls))
            for name in ("A", "B", "C"):
                text = (docs / f"{name}.md").read_text(encoding="utf-8")
                self.assertIn("new::X", text)
                self.assertNotIn("old::X", text)

    def test_env_one_keeps_serial(self):
        with tempfile.TemporaryDirectory() as tmp:
            backend = _FakeBackend(delay=0.05)
            with mock.patch.dict(os.environ, {"CODEWIKI_STALE_FIX_CONCURRENCY": "1"}):
                _scanner, summary, _docs = _run_scanner(tmp, backend)
            self.assertEqual(summary["fixed"], ["A", "B", "C"])
            self.assertEqual(backend.max_active, 1)

    def test_backend_without_concurrency_support_stays_serial(self):
        with tempfile.TemporaryDirectory() as tmp:
            backend = _SerialOnlyBackend(delay=0.05)
            with mock.patch.dict(os.environ, {"CODEWIKI_STALE_FIX_CONCURRENCY": "3"}):
                _scanner, summary, _docs = _run_scanner(tmp, backend)
            self.assertEqual(summary["fixed"], ["A", "B", "C"])
            self.assertEqual(backend.max_active, 1)

    def test_base_exception_waits_for_sibling_fixes_before_raising(self):
        with tempfile.TemporaryDirectory() as tmp:
            backend = _BreakerBackend(delay=0.15)
            scanner, docs, diff = _make_scanner(tmp, backend)
            with mock.patch.dict(os.environ, {"CODEWIKI_STALE_FIX_CONCURRENCY": "3"}):
                with self.assertRaises(_Breaker):
                    asyncio.run(scanner.run(diff, {}, set()))
            self.assertEqual(sorted(backend.calls), ["B", "C"])
            for name in ("B", "C"):
                text = (docs / f"{name}.md").read_text(encoding="utf-8")
                self.assertIn("new::X", text, f"{name} 的并发修复必须在熔断异常重抛前带账落盘")
            self.assertEqual(len(scanner.record.calls), 2)

    def test_dangling_page_links_are_not_stale_fix_items(self):
        from codewiki.src.be.updater.stale_scan import find_stale_items

        diff = SimpleNamespace(renamed={}, deleted=set(), interface=set())
        items = find_stale_items(
            "# A\n\nSee [x](gone.md) and [[missing_page]].\n", diff, {}
        )
        self.assertEqual(items, [], "死链/缺页必须交 JS 语义校对，不再进入 stale-fix")

    def test_default_concurrency(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("CODEWIKI_STALE_FIX_CONCURRENCY", None)
            self.assertEqual(stale_scan._stale_fix_concurrency(), 2)

    def test_invalid_env_value_raises_with_variable_name(self):
        for raw in ("abc", "1.5", "0", "99", "-1"):
            with mock.patch.dict(os.environ, {"CODEWIKI_STALE_FIX_CONCURRENCY": raw}):
                with self.assertRaises(ValueError) as ctx:
                    stale_scan._stale_fix_concurrency()
                self.assertIn("CODEWIKI_STALE_FIX_CONCURRENCY", str(ctx.exception))
        for raw, expected in (("2", 2), ("8", 8), (" 3 ", 3), ("", 2), ("  ", 2)):
            with mock.patch.dict(os.environ, {"CODEWIKI_STALE_FIX_CONCURRENCY": raw}):
                self.assertEqual(stale_scan._stale_fix_concurrency(), expected, raw)


if __name__ == "__main__":
    unittest.main()
