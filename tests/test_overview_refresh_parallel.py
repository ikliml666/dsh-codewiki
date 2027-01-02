"""P1：父总览按层并发生成（同层并发、层间串行、根最后），账本上下文隔离。"""

import asyncio
import json
import os
import sys
import tempfile
import threading
import time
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

from codewiki.src.be.backend import UsageLedger  # noqa: E402
from codewiki.src.be.updater import orchestrator as orch_mod  # noqa: E402
from codewiki.src.be.updater.orchestrator import IncrementalUpdater  # noqa: E402


class _Breaker(BaseException):
    """Stand-in for ChannelBreakerTripped (a BaseException, not Exception)."""


class _DocGen:
    def __init__(self, delay=0.08, fail_on=None, breaker_on=None):
        self.delay = delay
        self.fail_on = fail_on
        self.breaker_on = breaker_on
        self.active = 0
        self.max_active = 0
        self.events = []  # (kind, tuple(path), t)
        self._lock = threading.Lock()

    async def generate_parent_module_docs(self, module_path, working_dir, components=None, *, force=False):
        key = tuple(module_path)
        with self._lock:
            self.active += 1
            self.max_active = max(self.max_active, self.active)
            self.events.append(("start", key, time.monotonic()))
        try:
            await asyncio.sleep(self.delay)
            if self.breaker_on is not None and key == tuple(self.breaker_on):
                raise _Breaker("tripped")
            if self.fail_on is not None and key == tuple(self.fail_on):
                raise RuntimeError("boom")
        finally:
            with self._lock:
                self.active -= 1
                self.events.append(("end", key, time.monotonic()))


def _leaf():
    return {"components": [], "children": {}}


def _make_updater(doc_gen, pages_written, tree):
    up = IncrementalUpdater.__new__(IncrementalUpdater)
    up.docs_dir = tempfile.gettempdir()
    up.doc_generator = doc_gen
    up._old_tree = {}
    up.record = SimpleNamespace(
        pages_written=list(pages_written),
        detector_notes=[],
        repair={},
        calls=[],
        add_call=lambda cost: up.record.calls.append(cost),
    )
    return up


def _tree():
    # 层 2：top/mid/leaf_deep；层 1：grp1..grp4 与 top
    return {
        "grp1": {"components": [], "children": {"leaf_a": _leaf()}},
        "grp2": {"components": [], "children": {"leaf_b": _leaf()}},
        "grp3": {"components": [], "children": {"leaf_c": _leaf()}},
        "grp4": {"components": [], "children": {"leaf_d": _leaf()}},
        "top": {"components": [], "children": {"mid": {"components": [], "children": {"leaf_deep": _leaf()}}}},
    }


_PAGES = ["leaf_a", "leaf_b", "leaf_c", "leaf_d", "leaf_deep"]


class OverviewRefreshConcurrencyTest(unittest.TestCase):
    def test_same_layer_concurrent_and_layers_serial(self):
        doc_gen = _DocGen(delay=0.08)
        up = _make_updater(doc_gen, _PAGES, _tree())
        with mock.patch.dict(os.environ, {"CODEWIKI_OVERVIEW_REFRESH_CONCURRENCY": "2"}):
            asyncio.run(up._refresh_changed_overviews(_tree(), {}, set()))
        starts = [e for e in doc_gen.events if e[0] == "start"]
        ends = [e for e in doc_gen.events if e[0] == "end"]
        layer2 = ("top", "mid")
        layer1 = {("grp1",), ("grp2",), ("grp3",), ("grp4",), ("top",)}
        root = ()
        self.assertEqual(starts[-1][1], root, "根总览必须最后生成")
        # 层 2 全部结束后才开始层 1
        last_layer2_end = max(e[2] for e in ends if e[1] == layer2)
        first_layer1_start = min(e[2] for e in starts if e[1] in layer1)
        self.assertLessEqual(last_layer2_end, first_layer1_start, "父层必须等子层全部完成")
        # 层 1 有 5 个总览、上限 2：同一时刻最多 2 个在飞
        self.assertEqual(doc_gen.max_active, 2, "5 个同层总览、并发上限 2 时必须恰好两两并行")
        refreshed = [c for c in up.record.calls if c.kind == "overview_refresh"]
        self.assertEqual(len(refreshed), 1)
        self.assertIn("7 overviews", refreshed[0].target)

    def test_failure_recorded_and_other_overviews_continue(self):
        doc_gen = _DocGen(delay=0.02, fail_on=("grp1",))
        up = _make_updater(doc_gen, _PAGES, _tree())
        with mock.patch.dict(os.environ, {"CODEWIKI_OVERVIEW_REFRESH_CONCURRENCY": "3"}):
            asyncio.run(up._refresh_changed_overviews(_tree(), {}, set()))
        self.assertTrue(any("overview refresh skipped for grp1" in n for n in up.record.detector_notes))
        refreshed = [c for c in up.record.calls if c.kind == "overview_refresh"]
        self.assertIn("6 overviews", refreshed[0].target, "失败一篇不应拦住其余 6 篇")

    def test_base_exception_drains_layer_before_raising(self):
        doc_gen = _DocGen(delay=0.12, breaker_on=("grp1",))
        up = _make_updater(doc_gen, _PAGES, _tree())
        with mock.patch.dict(os.environ, {"CODEWIKI_OVERVIEW_REFRESH_CONCURRENCY": "3"}):
            with self.assertRaises(_Breaker):
                asyncio.run(up._refresh_changed_overviews(_tree(), {}, set()))
        ended = {e[1] for e in doc_gen.events if e[0] == "end"}
        # 熔断异常重抛前，同层已在飞的兄弟总览必须已经排干
        for anc in (("grp1",), ("grp2",), ("grp3",)):
            self.assertIn(anc, ended, f"{anc} 必须在 BaseException 重抛前结束")


class OverviewRefreshEnvTest(unittest.TestCase):
    def test_default_is_two(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("CODEWIKI_OVERVIEW_REFRESH_CONCURRENCY", None)
            self.assertEqual(orch_mod._overview_refresh_concurrency(), 2)

    def test_invalid_env_value_raises_with_variable_name(self):
        for raw in ("abc", "1.5", "0", "9", "-1"):
            with mock.patch.dict(os.environ, {"CODEWIKI_OVERVIEW_REFRESH_CONCURRENCY": raw}):
                with self.assertRaises(ValueError) as ctx:
                    orch_mod._overview_refresh_concurrency()
                self.assertIn("CODEWIKI_OVERVIEW_REFRESH_CONCURRENCY", str(ctx.exception))
        for raw, expected in (("1", 1), ("2", 2), ("8", 8), (" 3 ", 3), ("", 2), ("  ", 2)):
            with mock.patch.dict(os.environ, {"CODEWIKI_OVERVIEW_REFRESH_CONCURRENCY": raw}):
                self.assertEqual(orch_mod._overview_refresh_concurrency(), expected, raw)


class UsageLedgerContextIsolationTest(unittest.TestCase):
    def test_concurrent_tasks_keep_their_own_phase_and_target(self):
        ledger = UsageLedger()

        async def task(name):
            with ledger.in_phase("parent_modules", target=name):
                await asyncio.sleep(0.03)
                return ledger.phase, ledger.target

        async def main():
            return await asyncio.gather(task("grp1"), task("grp2"), task("grp3"))

        results = asyncio.run(main())
        self.assertEqual(
            results,
            [("parent_modules", "grp1"), ("parent_modules", "grp2"), ("parent_modules", "grp3")],
        )
        self.assertEqual((ledger.phase, ledger.target), ("generate", ""), "任务结束后必须复位")

    def test_worker_thread_inherits_phase_and_target(self):
        ledger = UsageLedger()

        def worker():
            time.sleep(0.02)
            return ledger.phase, ledger.target

        async def main():
            with ledger.in_phase("parent_modules", target="grp1"):
                return await asyncio.to_thread(worker)

        self.assertEqual(asyncio.run(main()), ("parent_modules", "grp1"))


class ParentOverviewThreadingTest(unittest.TestCase):
    """真实的 generate_parent_module_docs：同步 complete 必须经线程并发，账本 target 不串。"""

    def test_sync_complete_runs_concurrently_in_threads(self):
        from codewiki.src.be import documentation_generator as dg_mod
        from codewiki.src.be.documentation_generator import DocumentationGenerator

        class _Backend:
            supports_concurrent_update_agents = True

            def __init__(self):
                self.usage_ledger = UsageLedger()
                self.active = 0
                self.max_active = 0
                self._lock = threading.Lock()

            def complete(self, prompt, *, model=None, system_prompt=None):
                with self._lock:
                    self.active += 1
                    self.max_active = max(self.max_active, self.active)
                try:
                    time.sleep(0.15)
                    self.usage_ledger.add("complete", "", None)
                    return "# Overview\n\nExplanatory body for this module.\n"
                finally:
                    with self._lock:
                        self.active -= 1

        with tempfile.TemporaryDirectory() as tmp:
            docs = Path(tmp) / "docs"
            docs.mkdir()
            tree = {
                "grp1": {"components": [], "children": {"leaf_a": {"components": [], "children": {}}}},
                "grp2": {"components": [], "children": {"leaf_b": {"components": [], "children": {}}}},
            }
            (docs / "module_tree.json").write_text(json.dumps(tree), encoding="utf-8")
            for name in ("leaf_a", "leaf_b"):
                (docs / f"{name}.md").write_text(f"# {name}\n\nChild body.\n", encoding="utf-8")
            cfg = SimpleNamespace(
                repo_path=tmp, docs_dir=str(docs), layout="flat", max_depth=1,
                get_prompt_addition=lambda: "", language="中文",
            )
            gen = DocumentationGenerator.__new__(DocumentationGenerator)
            gen.config = cfg
            backend = _Backend()
            gen.backend = backend

            async def fake_validate(content, repair=True):
                return SimpleNamespace(
                    errors=[], unavailable=True, repairs=[], content=content,
                    format=lambda *_: "",
                )

            with mock.patch.object(dg_mod, "validate_mermaid_content", fake_validate):
                async def main():
                    await asyncio.gather(
                        gen.generate_parent_module_docs(["grp1"], str(docs), force=True),
                        gen.generate_parent_module_docs(["grp2"], str(docs), force=True),
                    )

                asyncio.run(main())

            self.assertEqual(backend.max_active, 2, "两个同层父总览的同步 complete 必须在线程里真正并行")
            entries = [e for e in backend.usage_ledger.entries if e["kind"] == "complete"]
            self.assertEqual(len(entries), 2)
            for e in entries:
                self.assertEqual(e["phase"], "parent_modules")
            self.assertEqual(sorted(e["target"] for e in entries), ["grp1", "grp2"], "并发时账本 target 不得串")
            self.assertTrue((docs / "grp1.md").is_file())
            self.assertTrue((docs / "grp2.md").is_file())


class MermaidStderrConcurrencyTest(unittest.TestCase):
    """并发 validate_mermaid_content 时 stderr 静音必须并发安全（不关闭真 stderr）。"""

    def test_concurrent_parse_restores_real_stderr(self):
        import io
        import types
        from codewiki.src.be import utils

        async def parse_mermaid_py(content):
            await asyncio.sleep(0.05)
            sys.stderr.write("noise\n")
            return ""

        fake_pkg = types.ModuleType("mermaid_parser")
        fake_parser = types.ModuleType("mermaid_parser.parser")
        fake_parser.parse_mermaid_py = parse_mermaid_py
        fake_pkg.parser = fake_parser

        real_stderr = sys.stderr
        fake_err = io.StringIO()
        sys.stderr = fake_err

        async def main():
            return await asyncio.gather(
                utils._try_pythonmonkey_parse("a"),
                utils._try_pythonmonkey_parse("b"),
            )

        try:
            with mock.patch.object(utils, "_PYTHONMONKEY_BROKEN", False), \
                    mock.patch.object(utils, "_main_loop", None), \
                    mock.patch.dict(sys.modules, {"mermaid_parser": fake_pkg, "mermaid_parser.parser": fake_parser}):
                results = asyncio.run(main())
            self.assertEqual(results, ["", ""])
            self.assertIs(sys.stderr, fake_err, "并发结束后必须恢复原 stderr")
            self.assertFalse(fake_err.closed, "真 stderr 不得被并发路径关闭")
            self.assertEqual(fake_err.getvalue(), "", "解析噪声必须被静音")
        finally:
            sys.stderr = real_stderr


if __name__ == "__main__":
    unittest.main()
