"""partial 残留根因回归（先红后绿）。"""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace

REPO_ROOT = Path(__file__).resolve().parents[1]
VENDOR_SRC = REPO_ROOT / "vendor" / "fsoft-codewiki"
ENGINE_PY = REPO_ROOT / "lib" / "engine" / "python"
for p in (str(VENDOR_SRC), str(ENGINE_PY)):
    if p not in sys.path:
        sys.path.insert(0, p)

from codewiki.src.be.documentation_generator import DocumentationGenerator  # noqa: E402
from codewiki.src.be.module_scope import (  # noqa: E402
    reconcile_module_file_ownership,
    validate_module_file_coverage,
)
from codewiki.src.utils import file_manager  # noqa: E402

import entry  # noqa: E402


def _node(cid: str, rel: str, code: str = "x = 1\n"):
    return SimpleNamespace(id=cid, relative_path=rel, file_path=rel, source_code=code, component_type="function")


class _NullCtx:
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class OwnershipReconcileTests(unittest.TestCase):
    def test_duplicate_file_across_leaves_collapses_to_single_owner(self):
        components = {
            "src/a.rs::A": _node("src/a.rs::A", "android/src/a.rs"),
            "src/a.rs::A.b": _node("src/a.rs::A.b", "android/src/a.rs"),
            "src/b.rs::B": _node("src/b.rs::B", "src/b.rs"),
        }
        tree = {
            "M1": {"components": ["src/a.rs::A", "src/b.rs::B"], "children": {}},
            "M2": {"components": ["src/a.rs::A.b"], "children": {}},
        }
        reconcile_module_file_ownership(tree, components)
        validate_module_file_coverage(tree, components)

    def test_missing_files_from_graph_get_placed_into_tree(self):
        comps = {f"src/f{i}.py::C": _node(f"src/f{i}.py::C", f"src/f{i}.py") for i in range(4)}
        tree = {"OnlyOne": {"components": ["src/f0.py::C"], "children": {}}}
        reconcile_module_file_ownership(tree, comps)
        validate_module_file_coverage(tree, comps)

    def test_parent_only_components_promoted_and_backslash_paths_normalized(self):
        tree = {
            "P": {
                "components": ["c1", "c2"],
                "children": {"C1": {"components": ["c1"], "children": {}}},
            }
        }
        comps = {
            "c1": _node("c1", "src\\a.py"),
            "c2": _node("c2", "src\\extra.py"),
        }
        reconcile_module_file_ownership(tree, comps)
        # 叶子里应补上该文件在图里的全部代表组件 id，保证 component_files 能查到
        validate_module_file_coverage(tree, comps)


class Step61CoverageTests(unittest.TestCase):
    def test_step61_end_converges_partial_agent_tree_and_ignores_renamed_modules(self):
        from codewiki.src.be.backend import UsageLedger

        with tempfile.TemporaryDirectory(prefix="cw-step61-") as tmp:
            path = os.path.join(tmp, "module_tree.json")
            initial = {"A": {"components": ["src/a.py::A"], "children": {}}, "Gone": {"components": ["src/b.py::B"], "children": {}}}
            file_manager.save_json(initial, path)
            comps = {
                "src/a.py::A": _node("src/a.py::A", "src/a.py"),
                "src/b.py::B": _node("src/b.py::B", "src/b.py"),
                "src/c.py::C": _node("src/c.py::C", "src/c.py"),
            }
            cfg = SimpleNamespace(docs_dir=tmp, repo_path=tmp, language="zh", layout="hierarchical", max_depth=2)
            processed = []

            async def fake_run_agent(module_name, components, core_component_ids, module_path, working_dir):
                processed.append(module_name)
                # 模拟中途子 agent 把树改成只含一个已存在模块的子树，并改名
                partial = {"OnlyA": {"components": ["src/a.py::A"], "children": {}}}
                file_manager.save_json(partial, path)
                Path(tmp, "OnlyA.md").write_text("# OnlyA\n", encoding="utf-8")
                return partial

            class FakeBackend:
                usage_ledger = UsageLedger()
                run_module_agent = staticmethod(fake_run_agent)

            gen = DocumentationGenerator.__new__(DocumentationGenerator)
            gen.config = cfg
            gen.backend = FakeBackend()

            async def fake_parent(module_path, working_dir, components=None):
                return file_manager.load_json(path)

            gen.generate_parent_module_docs = fake_parent
            asyncio.run(
                gen._generate_modules_in_order(
                    comps, list(comps), tmp, path, initial,
                    [(["Gone"], "Gone"), (["A"], "A"), (["Gone"], "Gone")],
                )
            )
            validate_module_file_coverage(file_manager.load_json(path), comps)


class GenerateOrderResilienceTests(unittest.TestCase):
    def test_module_path_still_present_when_tree_unchanged_is_processed(self):
        from codewiki.src.be.backend import UsageLedger

        with tempfile.TemporaryDirectory(prefix="cw-order-") as tmp:
            latest = {"Root": {"children": {"NewChild": {"components": ["src/c.py::C"], "children": {}}}}}
            path = os.path.join(tmp, "module_tree.json")
            file_manager.save_json(latest, path)
            processed = []

            async def fake_agent(module_name, components, core_component_ids, module_path, working_dir):
                processed.append(list(module_path))
                return latest

            class FakeBackend:
                usage_ledger = UsageLedger()
                run_module_agent = staticmethod(fake_agent)

            gen = DocumentationGenerator.__new__(DocumentationGenerator)
            gen.config = SimpleNamespace(repo_path=tmp, docs_dir=tmp, layout="hierarchical")
            gen.backend = FakeBackend()

            async def fake_parent(mp, wd, components=None):
                return latest

            gen.generate_parent_module_docs = fake_parent
            comps = {"src/c.py::C": _node("src/c.py::C", "src/c.py")}
            asyncio.run(
                gen._generate_modules_in_order(
                    comps, ["src/c.py::C"], tmp, path, latest,
                    [(["Gone", "Deep"], "Gone"), (["Root", "NewChild"], "NewChild")],
                )
            )
            self.assertEqual(processed, [["Root", "NewChild"]])


class RunModuleAgentScopeTests(unittest.TestCase):
    def test_parent_path_agent_does_not_full_tree_validate_partial_local_tree(self):
        with tempfile.TemporaryDirectory(prefix="cw-rma-") as tmp:
            from codewiki.src.be import pydantic_ai_backend as pb_mod
            from codewiki.src.be.backend import UsageLedger

            full_tree = {"Root": {"components": [], "children": {"Sub": {"components": ["a.py::A"], "children": {}}}}}
            file_manager.save_json(full_tree, os.path.join(tmp, "module_tree.json"))
            comps = {
                "a.py::A": _node("a.py::A", "a.py"),
                "other.py::B": _node("other.py::B", "other.py"),
            }
            cfg = SimpleNamespace(
                docs_dir=tmp, repo_path=tmp, layout="hierarchical", max_depth=1,
                max_token_per_module=100000, max_token_per_leaf_module=100000,
                min_token_per_module=10, request_limit=10, agent_retries=1,
            )
            backend = object.__new__(pb_mod.PydanticAIBackend)
            backend._config = cfg
            backend._fallback_models = None
            backend._custom_instructions = ""
            backend.__dict__["_usage_ledger"] = UsageLedger()

            # 让 property 返回自带 UsageLedger 实例
            orig_prop = pb_mod.PydanticAIBackend.usage_ledger
            pb_mod.PydanticAIBackend.usage_ledger = property(lambda self: UsageLedger())
            orig_run = pb_mod.run_until_doc_written
            orig_agent = pb_mod.Agent

            class DummyAgent:
                def __init__(self, *a, **kw):
                    pass

            async def fake_run(agent, prompt, deps, **kw):
                Path(tmp, "Sub.md").write_text("# Sub\n\ntext", encoding="utf-8")

            pb_mod.Agent = DummyAgent
            pb_mod.run_until_doc_written = fake_run
            try:
                res = asyncio.run(
                    backend.run_module_agent("Sub", comps, ["a.py::A"], ["Root", "Sub"], tmp)
                )
                self.assertIn("Root", res)
            finally:
                pb_mod.Agent = orig_agent
                pb_mod.run_until_doc_written = orig_run
                pb_mod.PydanticAIBackend.usage_ledger = orig_prop


class DocsDirLockTests(unittest.TestCase):
    def test_file_pid_without_os_lock_does_not_kill(self):
        with tempfile.TemporaryDirectory(prefix="cw-lock-") as tmp:
            docs = Path(tmp) / "docs"
            docs.mkdir()
            lock_file = docs.parent / f"{docs.name}{entry.DOCS_LOCK_SUFFIX}"
            pid_file = docs.parent / f"{lock_file.name}.pid"
            holder = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
            try:
                pid_file.write_text(str(holder.pid), encoding="ascii")
                self.assertTrue(entry._acquire_docs_dir_lock(docs, timeout_s=1.0, poll_s=0.05))
                entry._release_docs_dir_lock(docs)
                self.assertIsNone(holder.poll(), "没有活进程持 OS 锁时不应误杀文件里写的 pid")
            finally:
                if holder.poll() is None:
                    holder.kill()

    def test_real_holder_process_is_killed_and_replaced(self):
        tmp = tempfile.mkdtemp(prefix="cw-lock2-")
        try:
            docs = Path(tmp) / "docs"
            docs.mkdir()
            lock_file = docs.parent / f"{docs.name}{entry.DOCS_LOCK_SUFFIX}"
            pstr = str(lock_file).replace(chr(92), chr(92) * 2)
            ppstr = str(lock_file.parent / (lock_file.name + ".pid")).replace(chr(92), chr(92) * 2)
            lock_py = (
                "import os, msvcrt, time\n"
                "open(r'" + ppstr + "', 'w').write(str(os.getpid()))\n"
                f"f = open(r'{pstr}', 'a+b')\n"
                "f.seek(4096)\n"
                "msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)\n"
                "print('locked', flush=True)\n"
                "time.sleep(60)\n"
            )
            holder = subprocess.Popen([sys.executable, "-c", lock_py, "entry.py"], stdout=subprocess.PIPE, text=True)
            try:
                self.assertEqual(holder.stdout.readline().strip(), "locked")
                self.assertTrue(entry._acquire_docs_dir_lock(docs, timeout_s=5.0, poll_s=0.05))
                self.assertIsNotNone(holder.poll(), "残留持锁旧进程应被终止")
                entry._release_docs_dir_lock(docs)
            finally:
                if holder.poll() is None:
                    holder.kill()
        finally:
            import shutil
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    unittest.main(verbosity=2)


class ReviewRegressionTests(unittest.TestCase):
    def test_same_leaf_multiple_cids_are_preserved_and_cross_leaf_cids_dropped(self):
        comps = {
            "a.py::A": _node("a.py::A", "a.py"),
            "a.py::B": _node("a.py::B", "a.py"),
            "b.py::C": _node("b.py::C", "b.py"),
        }
        tree = {
            "L1": {"components": ["a.py::A", "a.py::B", "b.py::C"], "children": {}},
            "L2": {"components": ["a.py::B"], "children": {}},
        }
        reconcile_module_file_ownership(tree, comps)
        self.assertEqual(tree["L1"]["components"], ["a.py::A", "a.py::B", "b.py::C"])
        self.assertEqual(tree["L2"]["components"], [])
        validate_module_file_coverage(tree, comps)

    def test_lock_file_is_not_deleted_on_release_and_non_engine_pid_not_killed(self):
        with tempfile.TemporaryDirectory(prefix="cw-lock3-") as tmp:
            docs = Path(tmp) / "docs"
            docs.mkdir()
            entry._acquire_docs_dir_lock(docs, timeout_s=1.0)
            lp = docs.parent / f"{docs.name}{entry.DOCS_LOCK_SUFFIX}"
            self.assertTrue(lp.exists())
            entry._release_docs_dir_lock(docs)
            self.assertTrue(lp.exists(), "锁文件必须常驻，防止 unlink 造成双 inode 双锁并存")

            # 非引擎命令行的活进程（sleep 60）即使 pid 写进 .pid 文件也不被杀
            p = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
            try:
                entry._pid_path_for(lp).write_text(str(p.pid), encoding="ascii")
                with open(lp, "a+b") as blocker:
                    blocker.seek(entry.MSVC_LOCK_OFFSET if hasattr(entry, "MSVC_LOCK_OFFSET") else 4096)
                    import msvcrt
                    msvcrt.locking(blocker.fileno(), msvcrt.LK_NBLCK, 1)
                    try:
                        with self.assertRaises(TimeoutError):
                            entry._acquire_docs_dir_lock(docs, timeout_s=0.4, poll_s=0.05)
                    finally:
                        blocker.seek(4096)
                        msvcrt.locking(blocker.fileno(), msvcrt.LK_UNLCK, 1)
                self.assertIsNone(p.poll(), "非 entry.py 命令行进程不得被 taskkill")
            finally:
                if p.poll() is None:
                    p.kill()

    def test_entry_py_command_line_holder_is_terminated(self):
        tmp = tempfile.mkdtemp(prefix="cw-lock4-")
        try:
            docs = Path(tmp) / "docs"
            docs.mkdir()
            lp = docs.parent / f"{docs.name}{entry.DOCS_LOCK_SUFFIX}"
            pp = docs.parent / f"{lp.name}.pid"
            # 子进程以 entry.py 参数启动（命令行含 entry.py），自己写 pid 并持锁
            code = (
                "import os,sys,msvcrt,time\n"
                f"open(r'{str(pp)}', 'w').write(str(os.getpid()))\n"
                f"f=open(r'{str(lp)}', 'a+b')\n"
                f"f.seek({entry.MSVC_LOCK_OFFSET})\n"
                "msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)\n"
                "print('ok', flush=True)\n"
                "time.sleep(60)\n"
            )
            holder = subprocess.Popen([sys.executable, "-c", code, "entry.py"], stdout=subprocess.PIPE, text=True)
            try:
                self.assertEqual(holder.stdout.readline().strip(), "ok")
                self.assertTrue(entry._acquire_docs_dir_lock(docs, timeout_s=5.0, poll_s=0.05))
                self.assertIsNotNone(holder.poll())
                entry._release_docs_dir_lock(docs)
            finally:
                if holder.poll() is None:
                    holder.kill()
        finally:
            import shutil
            shutil.rmtree(tmp, ignore_errors=True)

    def test_lock_open_failure_raises_timeout_instead_of_hanging(self):
        with tempfile.TemporaryDirectory(prefix="cw-lock5-") as tmp:
            # 把 docsDir 的父路径指向一个文件，使 open(lp) 必抛 OSError
            blocker_file = Path(tmp) / "not_a_dir"
            blocker_file.write_text("x")
            t0 = time.time()
            with self.assertRaises(TimeoutError):
                entry._acquire_docs_dir_lock(blocker_file / "docs", timeout_s=0.3, poll_s=0.05)
            self.assertLess(time.time() - t0, 2.0)

    def test_budget_retry_deletes_partial_doc_and_none_limit_does_not_retry(self):
        from unittest.mock import patch
        from fsoft_runtime import install_module_budget_retry
        from codewiki.src.be.pydantic_ai_backend import PydanticAIBackend

        install_module_budget_retry()
        wrapped_marker = PydanticAIBackend.run_module_agent

        with tempfile.TemporaryDirectory(prefix="cw-budget-") as tmp:
            calls = []

            async def flaky(self, module_name, components, core_component_ids, module_path, working_dir):
                calls.append(self._config.request_limit)
                Path(working_dir, "Sub.md").write_text("# partial", encoding="utf-8")
                if len(calls) == 1:
                    raise RuntimeError("The next request would exceed the request_limit of 200")
                return {"Sub": {"components": [], "children": {}}}

            cfg = SimpleNamespace(request_limit=200, layout="hierarchical")
            backend = object.__new__(PydanticAIBackend)
            backend._config = cfg
            with patch.object(PydanticAIBackend, "run_module_agent", flaky):
                PydanticAIBackend._dsh_module_budget_retry_installed = False
                install_module_budget_retry()
                try:
                    res = asyncio.run(PydanticAIBackend.run_module_agent(backend, "Sub", {}, [], ["Sub"], tmp))
                finally:
                    PydanticAIBackend.run_module_agent = wrapped_marker
            self.assertEqual(calls, [200, 800])
            self.assertEqual(cfg.request_limit, 200)

            calls.clear()
            cfg.request_limit = None
            async def fail_always(self, *a, **kw):
                calls.append(1)
                raise RuntimeError("request_limit exceeded")
            with patch.object(PydanticAIBackend, "run_module_agent", fail_always):
                PydanticAIBackend._dsh_module_budget_retry_installed = False
                install_module_budget_retry()
                try:
                    with self.assertRaises(RuntimeError):
                        asyncio.run(PydanticAIBackend.run_module_agent(backend, "Sub", {}, [], ["Sub"], tmp))
                finally:
                    PydanticAIBackend.run_module_agent = wrapped_marker
            self.assertEqual(len(calls), 1, "orig_limit=None 时不应无意义重跑")
