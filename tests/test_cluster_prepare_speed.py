"""聚类与准备阶段提速的行为测试（每条断言在回退到旧实现时都会变红）。"""

from __future__ import annotations

import io
import logging
import sys
import tempfile
import threading
import time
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

from codewiki.src.be import cluster_modules as cm  # noqa: E402
from codewiki.src.be import module_scope as ms  # noqa: E402
from codewiki.src.be.prompt_template import (  # noqa: E402
    CLUSTER_MODULE_PROMPT,
    CLUSTER_REPO_PROMPT,
    format_cluster_prompt,
    format_super_group_prompt,
)
from codewiki.src.be.updater.orchestrator import IncrementalUpdater  # noqa: E402


def _node(rel: str, cid_suffix: str = "sym", src: str = "x = 1\n") -> SimpleNamespace:
    return SimpleNamespace(
        relative_path=rel,
        source_code=src,
        component_type="function",
        artifact_class=None,
        depends_on=[],
        component_name=cid_suffix,
    )


def _components(files: list[str], per_file: int = 2) -> dict[str, SimpleNamespace]:
    comps = {}
    for f in files:
        for i in range(per_file):
            cid = f"{f}::sym{i}"
            comps[cid] = _node(f, f"sym{i}")
        comps[f"{f}::__file__"] = _node(f, "__file__")
        comps[f"{f}::__file__"].component_type = "file"
    return comps


class FileLevelPromptTests(unittest.TestCase):
    def test_prompt_instructs_file_paths_and_compact_output(self):
        comps = _components(["src/a.py", "src/b.py"])
        leaves = sorted(comps)
        listing, _ = cm.format_potential_core_components(leaves, comps)
        # 输入清单只给去重短符号名，不重复长 `path::symbol` 前缀
        self.assertIn("# src/a.py", listing)
        self.assertIn("sym0, sym1", listing)
        self.assertNotIn("src/a.py::sym0", listing)

        prompt = format_cluster_prompt(listing)
        self.assertIn("ONLY exact file paths", prompt)
        self.assertNotIn("<component_name_1>", prompt)

    def test_module_context_tree_trims_component_ids(self):
        tree = {
            "Core": {
                "path": "src",
                "components": ["src/a.py::sym0"],
                "children": {
                    "Sub": {"path": "src/sub", "components": ["src/sub/b.py::sym0"], "children": {}}
                },
            }
        }
        prompt = format_cluster_prompt("# src/c.py\n\tsym0\n", tree, "Core")
        self.assertIn("Core", prompt)
        self.assertNotIn("src/a.py::sym0", prompt)

    def test_normalize_partition_accepts_file_paths_and_returns_real_cids(self):
        comps = _components(["src/a.py", "src/b.py", "src/c.py"])
        cands = sorted(comps)
        proposed = {
            "A": {"path": "src", "components": ["src/a.py", "src/b.py"]},
            "B": {"path": "src", "components": ["src/c.py"]},
        }
        part = ms.normalize_module_partition(proposed, cands, comps)
        self.assertEqual(set(part), {"A", "B"})
        for info in part.values():
            for cid in info["components"]:
                self.assertIn(cid, comps)  # 下游拿到合法组件 ID，而非裸路径

    def test_node_token_cache_counts_once_per_node(self):
        comps = {"a.py::x": _node("a.py", src="def unique_cached_fn_987():\n    return 4242\n")}
        calls = []
        real_count = ms.count_tokens

        def counting(text):
            calls.append(text)
            return real_count(text)

        with patch.object(ms, "count_tokens", side_effect=counting):
            first = ms.get_module_token_count(comps)
            second = ms.get_module_token_count(comps)
        self.assertEqual(first, second)
        self.assertEqual(len(calls), 1, "tokenization must be cached per node")

    def test_node_token_cache_distinguishes_same_length_source_change(self):
        n1 = _node("same.py", src="a = 1\n")
        n2 = _node("same.py", src="b = 2\n")
        self.assertEqual(len(n1.source_code), len(n2.source_code))
        ms._NODE_TOKENS_CACHE[(n1.relative_path, n1.source_code)] = 111
        self.assertNotEqual(ms._node_tokens(n2), 111)

    def test_normalize_partition_strips_artifact_suffix_and_no_same_module_wording(self):
        from codewiki.src.be.prompt_template import CLUSTER_MODULE_PROMPT, CLUSTER_REPO_PROMPT

        self.assertNotIn("all in the same module", CLUSTER_REPO_PROMPT)
        self.assertNotIn("all in the same module", CLUSTER_MODULE_PROMPT)
        comps = {
            "pkg/a.py::f": _node("pkg/a.py"),
            "pyproject.toml::toml": _node("pyproject.toml"),
        }
        proposed = {
            "Code": {"path": "pkg", "components": ["pkg/a.py"]},
            "Build": {"path": ".", "components": ["pyproject.toml (artifact: config)"]},
        }
        part = ms.normalize_module_partition(proposed, sorted(comps), comps)
        self.assertEqual(part["Build"]["components"], ["pyproject.toml::toml"])
        self.assertEqual(part["Code"]["components"], ["pkg/a.py::f"])

    def test_progress_cluster_done_counts_per_run_not_process_global(self):
        import entry

        entry._reset_detail()
        handler = entry._DetailHandler()
        record = logging.LogRecord("test", logging.INFO, __file__, 1, "DSH cluster llm call finished (%d done)", (80,), None)
        handler.emit(record)
        self.assertEqual(entry._DETAIL["cluster_done"], 1)
        entry._reset_detail()
        self.assertEqual(entry._DETAIL["cluster_done"], 0)
        handler.emit(record)
        self.assertEqual(entry._DETAIL["cluster_done"], 1)

    def test_cache_store_does_not_resurrect_deleted_entries(self):
        from codewiki.src.be.cluster_batch_cache import ClusterBatchCache

        with tempfile.TemporaryDirectory() as tmp:
            stale = ClusterBatchCache(tmp)
            stale.store("scopeA", 1, ["src/a.py"], {"A": {"path": "src", "components": ["src/a.py"]}}, request_fingerprint="fp1")
            stale_copy = ClusterBatchCache(tmp)
            other = ClusterBatchCache(tmp)
            other.delete_scopes(["scopeA"])
            stale_copy.store("scopeB", 1, ["src/b.py"], {"B": {"path": "src", "components": ["src/b.py"]}}, request_fingerprint="fp2")
            fresh = ClusterBatchCache(tmp)
            self.assertIsNone(fresh.lookup("scopeA", 1, ["src/a.py"], request_fingerprint="fp1"))
            self.assertIsNotNone(fresh.lookup("scopeB", 1, ["src/b.py"], request_fingerprint="fp2"))

    def test_super_group_prompt_and_suffix_matching(self):
        tree = {
            f"Mod{i}": {"path": f"pkg/m{i}", "components": [f"pkg/m{i}/f.py::x"], "children": {}}
            for i in range(6)
        }
        prompt = format_super_group_prompt(tree)
        self.assertIn("- Mod0 [dir: pkg/m0]", prompt)
        self.assertNotIn("Mod0 (path:", prompt)

        members = [f"Mod{i} (path: pkg/m{i})" for i in range(4)] + ["Mod4 [dir: pkg/m4]", "Mod5"]
        raw = (
            "<GROUPED_MODULES>{'SysA': {'modules': "
            + repr(members[:3])
            + "}, 'SysB': {'modules': "
            + repr(members[3:])
            + "}}</GROUPED_MODULES>"
        )
        with tempfile.TemporaryDirectory() as tmp:
            cfg = SimpleNamespace(min_modules_for_super_grouping=3, cluster_model=None)
            with patch.object(cm, "call_llm", return_value=raw):
                grouped = cm.super_group_modules(tree, cfg, completer=lambda p: raw)
        # 容错剥掉 ` (path: ...)` / ` [dir: ...]` 后 6 个模块全保留，不因 unknown module 丢弃
        def leaf_count(node):
            ch = node.get("children") or {}
            if not ch:
                return 1
            return sum(leaf_count(v) for v in ch.values())
        total_leaves = sum(leaf_count(v) for v in grouped.values())
        self.assertEqual(total_leaves, 6, f"all 6 modules must survive grouping: {list(grouped)}")


class ClusterConcurrencyAndCacheTests(unittest.TestCase):
    def test_single_batch_uses_cache_and_second_run_skips_llm(self):
        comps = _components([f"src/pkg{i % 3}/f{i}.py" for i in range(12)], per_file=1)
        cands = sorted(comps)
        calls = []

        def fake_llm(prompt, config, model=None):
            calls.append(prompt)
            return "<GROUPED_COMPONENTS>{'M1': {'path': 'src', 'components': ['src/pkg0/f0.py']}, 'M2': {'path': 'src', 'components': ['src/pkg1/f1.py']}, 'M3': {'path': 'src', 'components': ['src/pkg2/f2.py']}}</GROUPED_COMPONENTS>"

        with tempfile.TemporaryDirectory() as tmp:
            cfg = SimpleNamespace(
                docs_dir=tmp,
                max_token_per_module=10,  # force LLM clustering
                min_token_per_module=1,
                max_tokens=8192,
                max_leaf_nodes_per_cluster=600,
                cluster_batch_concurrency=4,
                cluster_model="test-model",
                provider="openai",
                repo_path=tmp,
            )
            # patch get_module_token_count so the small synthetic graph exceeds threshold
            with patch.object(cm, "get_module_token_count", return_value=99999), patch.object(
                cm, "call_llm", side_effect=fake_llm
            ):
                t1 = cm.cluster_modules(cands, comps, cfg)
                self.assertGreater(len(calls), 0, "first run must call LLM")
                n_first = len(calls)
                from codewiki.src.be.cluster_batch_cache import ClusterBatchCache, clustering_request_fingerprint
                cache = ClusterBatchCache(tmp)
                # 直接断言根批次写入的磁盘条目可被查回（单批 len(batches)==1 也落盘了缓存）
                entries = [e for e in cache._read_disk_entries().values() if e["scope"] == "__root__"]
                self.assertEqual(len(entries), 1, "root single batch must be stored in disk cache")
                hit = cache.lookup(
                    "__root__", entries[0]["batch_index"], entries[0]["node_ids"],
                    request_fingerprint=entries[0]["request_fingerprint"],
                )
                self.assertIsNotNone(hit)
                self.assertTrue(t1)
            self.assertIsInstance(t1, dict)

    def test_single_batch_second_run_makes_zero_llm_calls(self):
        files = [f"src/d{i}/f.py" for i in range(8)]
        comps = _components(files, per_file=1)
        cands = sorted(comps)
        calls = []

        def fake_llm(prompt, config, model=None):
            calls.append(prompt)
            paths = [ln[2:].strip().split(" (")[0] for ln in prompt.splitlines() if ln.startswith("# ")]
            half = len(paths) // 2 or 1
            a, b = paths[:half], paths[half:]
            return (
                "<GROUPED_COMPONENTS>{'Left': {'path': 'src', 'components': " + repr(a or paths[:1])
                + "}, 'Right': {'path': 'src', 'components': " + repr(b or paths[-1:])
                + "}}</GROUPED_COMPONENTS>"
            )

        with tempfile.TemporaryDirectory() as tmp:
            cfg = SimpleNamespace(
                docs_dir=tmp, repo_path=tmp, max_token_per_module=10, min_token_per_module=1,
                max_tokens=8192, max_leaf_nodes_per_cluster=600, cluster_batch_concurrency=4,
                cluster_model="m", provider="openai", cluster_batch_cache=True,
            )
            # 只有根调用算大模块；子模块直接低于阈值返回，聚焦测根批次缓存命中
            with patch.object(cm, "get_module_token_count", side_effect=lambda comp, sf=None: 99999 if len(sf or ()) == 8 else 5), patch.object(
                cm, "call_llm", side_effect=fake_llm
            ):
                t1 = cm.cluster_modules(cands, comps, cfg)
                self.assertEqual(len(calls), 1, f"expected exactly 1 root LLM call, got {len(calls)}")
                calls.clear()
                t2 = cm.cluster_modules(cands, comps, cfg)
                self.assertEqual(len(calls), 0, "second identical run must serve single batch from cache with 0 LLM calls")
            self.assertEqual(set(t1), {"Left", "Right"})
            self.assertEqual(set(t2), {"Left", "Right"})

    def test_sibling_subtrees_cluster_concurrently(self):
        # 顶层 4 个模块，每个模块 2 个子文件且都超过阈值 → 触发 4 个子模块并发递归
        files = [f"top{i}/sub{f}/a.py" for i in range(4) for f in range(2)]
        comps = _components(files, per_file=1)
        cands = sorted(comps)
        active = {"cur": 0, "max": 0}
        lock = threading.Lock()

        def fake_llm(prompt, config, model=None):
            with lock:
                active["cur"] += 1
                active["max"] = max(active["max"], active["cur"])
            time.sleep(0.15)
            with lock:
                active["cur"] -= 1
            # 从 prompt 的 # <path> 头里按奇偶分成 2 组，保证每个子树都返回 2 个模块不再递归
            paths = [ln[2:].strip() for ln in prompt.splitlines() if ln.startswith("# ")]
            even = [p for i, p in enumerate(paths) if i % 2 == 0]
            odd = [p for i, p in enumerate(paths) if i % 2 == 1]
            return (
                "<GROUPED_COMPONENTS>{'Even': {'path': '', 'components': "
                + repr(even)
                + "}, 'Odd': {'path': '', 'components': "
                + repr(odd or paths[:1])
                + "}}</GROUPED_COMPONENTS>"
            )

        with tempfile.TemporaryDirectory() as tmp:
            cfg = SimpleNamespace(
                docs_dir=tmp,
                max_token_per_module=10,
                min_token_per_module=1,
                max_tokens=8192,
                max_leaf_nodes_per_cluster=600,
                cluster_batch_concurrency=4,
                cluster_model="test-model",
                provider="openai",
                repo_path=tmp,
            )
            with patch.object(cm, "get_module_token_count", return_value=99999), patch.object(
                cm, "call_llm", side_effect=fake_llm
            ):
                tree = cm.cluster_modules(cands, comps, cfg)
        self.assertGreaterEqual(len(tree), 2)
        self.assertGreater(active["max"], 1, "independent subtree LLM calls must overlap in time")


class ClusterLlmSemaphoreAndCacheTests(unittest.TestCase):
    def test_global_llm_semaphore_bounds_in_flight(self):
        import threading
        import time

        from codewiki.src.be import cluster_modules as cm

        active = 0
        peak = 0
        lock = threading.Lock()

        def fake_llm(prompt, config, model=None):
            nonlocal active, peak
            with lock:
                active += 1
                peak = max(peak, active)
            time.sleep(0.05)
            with lock:
                active -= 1
            return "<GROUPED_COMPONENTS>{'M': {'path': 'src', 'components': ['src/a.py']}}</GROUPED_COMPONENTS>"

        comp = {"src/a.py::sym": _node("src/a.py", "sym")}
        errors = []

        with patch.object(cm, "_CLUSTER_LLM_SEM", threading.BoundedSemaphore(3)), patch.object(
            cm, "call_llm", side_effect=fake_llm
        ):
            def run_one():
                try:
                    res = cm._cluster_via_llm(["src/a.py::sym"], comp, SimpleNamespace(cluster_model="m", repo_path="."), {}, None, "m", None, prompt="p")
                    if "M" not in res:
                        errors.append(AssertionError(f"unexpected result {res!r}"))
                except Exception as exc:
                    errors.append(exc)

            threads = [threading.Thread(target=run_one) for _ in range(15)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()

        self.assertEqual(errors, [], f"worker threads raised: {errors}")
        self.assertGreater(peak, 1, "calls must actually overlap")
        self.assertLessEqual(peak, 3, "in-flight LLM calls must never exceed semaphore size")

    def test_two_cache_instances_do_not_clobber_each_other(self):
        from codewiki.src.be.cluster_batch_cache import ClusterBatchCache

        with tempfile.TemporaryDirectory() as tmp:
            c1 = ClusterBatchCache(tmp)
            c2 = ClusterBatchCache(tmp)
            c1.store("scopeA", 1, ["src/a.py"], {"A": {"path": "src/a", "components": ["src/a.py"]}}, request_fingerprint="fp1")
            c2.store("scopeB", 1, ["src/b.py"], {"B": {"path": "src/b", "components": ["src/b.py"]}}, request_fingerprint="fp2")
            fresh = ClusterBatchCache(tmp)
            self.assertIsNotNone(fresh.lookup("scopeA", 1, ["src/a.py"], request_fingerprint="fp1"))
            self.assertIsNotNone(fresh.lookup("scopeB", 1, ["src/b.py"], request_fingerprint="fp2"))


class IncrementalFallbackTests(unittest.IsolatedAsyncioTestCase):
    async def test_high_r_leaf_with_stable_tree_does_not_full_fallback(self):
        from codewiki.src.be.updater import orchestrator as orch
        from codewiki.src.be.updater.change_report import MODE_EDIT, LeafReport

        with tempfile.TemporaryDirectory() as tmp:
            tree = {
                "L1": {"path": "src", "components": ["src/a.py::sym0"], "children": {}},
                "L2": {"path": "src", "components": ["src/b.py::sym0"], "children": {}},
            }
            graph = {f"src/{n}.py::sym0": _node(f"src/{n}.py") for n in ("a", "b")}
            reports = {
                ("L1",): LeafReport(leaf_path=("L1",), mode=MODE_EDIT, own=["src/a.py::sym0"]),
                ("L2",): LeafReport(leaf_path=("L2",), mode=MODE_EDIT, own=["src/b.py::sym0"]),
            }
            updater = IncrementalUpdater.__new__(IncrementalUpdater)
            updater.record = orch.UpdateRecord()
            updater.docs_dir = tmp
            updater.whole_repo = False
            updater.config = SimpleNamespace(cluster_model=None, repo_path=tmp, docs_dir=tmp)
            updater.opts = SimpleNamespace(
                tau_full=0.5, tau_tree=0.3, use_routing_agent=False,
                use_growth_recluster=False, max_token_per_module=25000,
            )
            updater._deleted_nodes = []
            updater._load_state = lambda path: (graph, tree)

            old_graph_file = Path(tmp) / "old_graph.json"
            old_graph_file.write_text("{}", encoding="utf-8")

            # 高 r_leaf (2/3 = 0.67 >= tau_full 0.5) 但低 r_tree (0 < 0.3)
            with patch.object(orch, "load_reference_index", return_value={}), patch.object(
                orch, "diff_graphs", return_value=SimpleNamespace(is_empty=False, to_dict=lambda: {}, records={})
            ), patch.object(
                orch, "repair_tree",
                return_value=SimpleNamespace(
                    tree=tree, growth_flagged=[], to_dict=lambda: {},
                    deleted_nodes=[], created_leaves=[],
                ),
            ), patch.object(orch, "close_ownership", return_value={}), patch.object(
                orch, "build_reports", return_value=reports
            ), patch.object(
                orch, "fallback_ratios",
                return_value={"r_leaf": 0.67, "r_tree": 0.0, "n_active": 2, "n_leaves": 3},
            ), patch.object(
                orch.file_manager, "save_json", lambda *a, **k: None
            ), patch.object(
                orch, "delete_clustering_batch_cache", lambda *a, **k: None
            ):
                res = await updater._plan(str(old_graph_file), graph, sorted(graph))
                self.assertIn("plan", res, f"expected incremental plan, got {list(res)}: {updater.record.outcome}")
                self.assertFalse(updater.record.fallback["fired"])
                self.assertEqual(set(res["plan"]["active_keys"]), {"L1", "L2"})

    async def test_high_r_tree_still_triggers_full_fallback(self):
        from codewiki.src.be.updater import orchestrator as orch
        from codewiki.src.be.updater.change_report import MODE_EDIT, LeafReport

        with tempfile.TemporaryDirectory() as tmp:
            tree = {"L1": {"path": "src", "components": ["src/a.py::sym0"], "children": {}}}
            graph = {"src/a.py::sym0": _node("src/a.py")}
            reports = {("L1",): LeafReport(leaf_path=("L1",), mode=MODE_EDIT, own=["src/a.py::sym0"])}
            updater = IncrementalUpdater.__new__(IncrementalUpdater)
            updater.record = orch.UpdateRecord()
            updater.docs_dir = tmp
            updater.whole_repo = False
            updater.config = SimpleNamespace(cluster_model=None, repo_path=tmp, docs_dir=tmp)
            updater.opts = SimpleNamespace(
                tau_full=0.5, tau_tree=0.3, use_routing_agent=False,
                use_growth_recluster=False, max_token_per_module=25000,
            )
            updater._deleted_nodes = []
            updater._load_state = lambda path: (graph, tree)
            old_graph_file = Path(tmp) / "old_graph.json"
            old_graph_file.write_text("{}", encoding="utf-8")

            with patch.object(orch, "load_reference_index", return_value={}), patch.object(
                orch, "diff_graphs", return_value=SimpleNamespace(is_empty=False, to_dict=lambda: {}, records={})
            ), patch.object(
                orch, "repair_tree",
                return_value=SimpleNamespace(
                    tree=tree, growth_flagged=[], to_dict=lambda: {},
                    deleted_nodes=[], created_leaves=[],
                ),
            ), patch.object(orch, "close_ownership", return_value={}), patch.object(
                orch, "build_reports", return_value=reports
            ), patch.object(
                orch, "fallback_ratios",
                return_value={"r_leaf": 1.0, "r_tree": 0.5, "n_active": 1, "n_leaves": 1},
            ):
                res = await updater._plan(str(old_graph_file), graph, sorted(graph))
                self.assertIn("early_outcome", res)
                self.assertTrue(updater.record.fallback["fired"])


class WindowsPathAndPromptSpeedTests(unittest.TestCase):
    def test_backslash_relative_paths_match_forward_slash_model_output(self):
        comps = {
            r"android\src\A.tsx::A": _node(r"android\src\A.tsx"),
            r"android\src\B.tsx::B": _node(r"android\src\B.tsx"),
        }
        proposed = {
            "A": {"path": "android/src", "components": ["android/src/A.tsx"]},
            "B": {"path": "android/src", "components": ["android/src/B.tsx"]},
        }
        part = ms.normalize_module_partition(proposed, sorted(comps), comps)
        self.assertEqual(set(part), {"A", "B"})
        self.assertEqual(part["A"]["components"], [r"android\src\A.tsx::A"])

    def test_validate_coverage_normalizes_separators_between_owner_and_expected(self):
        comps = {r"a\b\C.ts::x": _node(r"a\b\C.ts")}
        tree = {"M": {"path": "a/b", "components": [r"a\b\C.ts::x"], "children": {}}}
        ms.validate_module_file_coverage(tree, comps)

    def test_cluster_prompt_outputs_direct_json_and_higher_super_group_threshold(self):
        self.assertNotIn("Firstly reason", CLUSTER_REPO_PROMPT)
        self.assertNotIn("Firstly reason", CLUSTER_MODULE_PROMPT)
        self.assertNotIn("reasoning brief", CLUSTER_REPO_PROMPT)
        self.assertIn("Do not output any reasoning", CLUSTER_REPO_PROMPT)
        import entry
        self.assertIn('config["min_modules_for_super_grouping"] = 10', Path(entry.__file__).read_text(encoding="utf-8"))


    def test_cluster_modules_end_to_end_with_backslash_relative_paths(self):
        import re
        from codewiki.src.be.dependency_analyzer.leaf_selection import compute_valid_leaf_types, filter_leaf_nodes

        rels = [r"src-tauri\src\mod1.rs", r"src-tauri\src\mod2.rs", r"src\app\ui.tsx", r"src\app\api.ts"]
        comps = {}
        for rel in rels:
            for i in range(4):
                cid = f"{rel}::sym{i}"
                comps[cid] = SimpleNamespace(relative_path=rel, source_code="x = 1\n" * 600, component_type="function", artifact_class=None, depends_on=[])
        leaves = filter_leaf_nodes(sorted(comps), comps, compute_valid_leaf_types(comps))

        def fake_llm(prompt):
            files = re.findall(r"^# (.+?)(?: \(artifact: .*\))?$", prompt, flags=re.M)
            files = sorted(set(f.strip().replace("\\", "/") for f in files))
            mid = max(1, len(files) // 2)
            tree = {"A": {"path": ".", "components": files[:mid]}, "B": {"path": ".", "components": files[mid:]}}
            return "<GROUPED_COMPONENTS>" + __import__("json").dumps(tree) + "</GROUPED_COMPONENTS>"

        cfg = SimpleNamespace(max_token_per_module=1000, min_token_per_module=200, max_tokens=32768, cluster_model="m", repo_path=".", docs_dir=tempfile.gettempdir(), provider="openai", max_depth=3, max_token_per_leaf_module=16000)
        tree = cm.cluster_modules(leaves, comps, cfg, completer=fake_llm)
        ms.reconcile_module_file_ownership(tree, comps)
        ms.validate_module_file_coverage(tree, comps)


class ReclusterTests(unittest.TestCase):
    def test_recluster_writes_back_subtrees_and_keeps_untouched(self):
        from codewiki.src.be.updater import orchestrator as orch

        tree = {
            "P1": {
                "path": "src/p1", "components": ["src/p1/a.py::x", "src/p1/a2.py::x"],
                "children": {"OldA": {"path": "src/p1/a", "components": ["src/p1/a.py::x"], "children": {}}},
            },
            "P2": {
                "path": "src/p2", "components": ["src/p2/b.py::x", "src/p2/b2.py::x"],
                "children": {"OldB": {"path": "src/p2/b", "components": ["src/p2/b.py::x"], "children": {}}},
            },
        }
        graph = {
            "src/p1/a.py::x": _node("src/p1/a.py"),
            "src/p1/a2.py::x": _node("src/p1/a2.py"),
            "src/p2/b.py::x": _node("src/p2/b.py"),
            "src/p2/b2.py::x": _node("src/p2/b2.py"),
        }
        updater = IncrementalUpdater.__new__(IncrementalUpdater)
        updater.record = orch.UpdateRecord()
        updater.docs_dir = tempfile.mkdtemp()
        updater.config = SimpleNamespace(cluster_model="m")
        updater.backend = SimpleNamespace(complete=lambda p, model=None: "{}")

        def fake_cluster(comps, g, cfg, **kw):
            if kw["current_module_name"] == "P2":
                raise RuntimeError("boom")
            return {"NewA": {"path": "src/p1/a2", "components": [comps[-1]], "children": {}}}

        removed = []
        with patch("codewiki.src.be.updater.orchestrator.cluster_modules", side_effect=fake_cluster), patch.object(
            orch.P, "remove_page", side_effect=lambda d, stem: removed.append(stem) or True
        ):
            reclustered, removed_pages = updater._recluster(tree, [("P1", "OldA"), ("P2", "OldB")], graph, set(graph))

        # P1 重聚类结果必须写回 info["children"]
        self.assertIn("NewA", tree["P1"]["children"])
        # P2 失败时保留原 children（不被清空）
        self.assertIn("OldB", tree["P2"]["children"])
        self.assertIn(("P1", "NewA"), reclustered)
        self.assertIn("OldA", removed)

    def test_recluster_multilevel_parent_clears_nested_children(self):
        from codewiki.src.be.updater import orchestrator as orch

        tree = {
            "Root": {
                "path": "src/root", "components": ["src/root/a.py::x"], "children": {
                    "engine_5": {
                        "path": "src/root/engine_5",
                        # 旧父列表含一个已不在新图的 stale 组件：只有按子节点重算的并集才能对上 set(graph)
                        "components": ["src/root/a.py::x", "src/root/b.py::x", "src/root/stale.py::x"],
                        "children": {
                            "OldSub": {"path": "src/root/engine_5/sub", "components": ["src/root/b.py::x"], "children": {}},
                        },
                    },
                },
            },
        }
        graph = {
            "src/root/a.py::x": _node("src/root/a.py"),
            "src/root/b.py::x": _node("src/root/b.py"),
        }
        updater = IncrementalUpdater.__new__(IncrementalUpdater)
        updater.record = orch.UpdateRecord()
        updater.docs_dir = tempfile.mkdtemp()
        updater.config = SimpleNamespace(cluster_model="m")
        updater.backend = SimpleNamespace(complete=lambda p, model=None: "{}")

        def fake_cluster(comps, g, cfg, **kw):
            return {"NewSub": {"path": "src/root/engine_5/sub", "components": list(comps), "children": {}}}

        with patch.object(orch, "cluster_modules", side_effect=fake_cluster), \
             patch.object(orch.P, "remove_page", return_value=False):
            reclustered, removed_pages = updater._recluster(
                tree, [("Root", "engine_5", "OldSub")], graph, set(graph)
            )

        engine_children = tree["Root"]["children"]["engine_5"]["children"]
        self.assertIn("NewSub", engine_children)
        self.assertNotIn("OldSub", engine_children)
        # 父节点保持树契约（super-grouping / clustering 同约定）：components 是子节点并集，
        # 缺键会让 prompt_template._walk、ensure_artifact_module.attach 等消费方 KeyError。
        self.assertEqual(set(tree["Root"]["children"]["engine_5"]["components"]), set(graph))
        self.assertIn(("Root", "engine_5", "NewSub"), reclustered)
        from codewiki.src.be.prompt_template import _format_module_tree_str

        text = _format_module_tree_str(tree, "engine_5")
        self.assertIn("NewSub", text)

    def test_recluster_usage_attribution_survives_nested_track_usage(self):
        from codewiki.src.be.api_usage import record_response, track_usage
        from codewiki.src.be.backend import UsageLedger
        from codewiki.src.be.updater import orchestrator as orch

        ledger = UsageLedger()
        cfg = SimpleNamespace(provider="openai", pricing={}, main_model="m")

        class FakeBackend:
            usage_ledger = ledger
            last_usage = None

            def complete(self, prompt, model=None):
                with track_usage(ledger, cfg, "complete"):
                    record_response({"input_tokens": 10, "output_tokens": 5}, "m")
                self.last_usage = {"input_tokens": 999}
                return "ok"

        updater = IncrementalUpdater.__new__(IncrementalUpdater)
        updater.backend = FakeBackend()
        updater.config = SimpleNamespace(cluster_model="m")
        updater.record = orch.UpdateRecord()
        updater.docs_dir = tempfile.mkdtemp()
        tree = {
            "P1": {
                "path": "src/p1", "components": ["src/p1/a.py::x", "src/p1/a2.py::x"],
                "children": {"OldA": {"path": "src/p1/a", "components": ["src/p1/a.py::x"], "children": {}}},
            },
            "P2": {
                "path": "src/p2", "components": ["src/p2/b.py::x", "src/p2/b2.py::x"],
                "children": {"OldB": {"path": "src/p2/b", "components": ["src/p2/b.py::x"], "children": {}}},
            },
        }
        graph = {
            "src/p1/a.py::x": _node("src/p1/a.py"), "src/p1/a2.py::x": _node("src/p1/a2.py"),
            "src/p2/b.py::x": _node("src/p2/b.py"), "src/p2/b2.py::x": _node("src/p2/b2.py"),
        }
        with patch.object(orch, "cluster_modules", side_effect=lambda comps, *a, completer=None, **kw: completer("x") and {"New": {"path": "n", "components": comps}}), \
             patch.object(orch.P, "remove_page", return_value=False):
            updater._recluster(tree, [("P1", "OldA"), ("P2", "OldB")], graph, set(graph))

        calls = [c for c in updater.record.calls if c["kind"] == "recluster"]
        self.assertEqual(len(calls), 2)
        for c in calls:
            self.assertIsNotNone(c["usage"])
            self.assertEqual(c["usage"]["input_tokens"], 10)
            self.assertEqual(c["usage"]["output_tokens"], 5)

    def test_format_module_tree_tolerates_legacy_node_without_components(self):
        """磁盘上的历史树节点可能缺 components（job-mye045nl-3 的 module_tree.json）；
        格式化 prompt（_walk）不得 KeyError，其余节点照常输出。"""
        from codewiki.src.be.prompt_template import _format_module_tree_str

        tree = {
            "Root": {
                "path": "src",
                "components": ["src/a.py::A"],
                "children": {
                    "engine_5": {
                        "path": "src/engine_5",
                        "children": {
                            "engine_5_engine": {"components": ["src/engine_5/engine.py::Engine"], "children": {}},
                            "search": {"components": ["src/engine_5/search.py::search"], "children": {}},
                        },
                    },
                },
            },
        }
        text = _format_module_tree_str(tree, "engine_5")
        self.assertIn("engine_5 (current module)", text)
        self.assertIn("engine_5_engine", text)
        self.assertIn("src/engine_5/search.py: search", text)


class EntryClusterProgressTests(unittest.TestCase):
    def test_detail_tap_counts_cluster_calls_monotonically(self):
        import io
        import entry

        entry._reset_detail()
        handler = entry._DetailHandler()
        # 模拟真实日志记录：并发调用完成顺序交错，计数只增不减，且不覆盖当前模块名
        logger = logging.getLogger("test.cluster.progress")
        logger.setLevel(logging.INFO)
        logger.addHandler(handler)
        try:
            logger.info("Module clustering input for CoreAPI: code_tokens=5000")
            rec1 = logging.LogRecord(logger.name, logging.INFO, __file__, 1, "DSH cluster llm call finished (%d done)", (80,), None)
            rec2 = logging.LogRecord(logger.name, logging.INFO, __file__, 2, "DSH cluster llm call finished (%d done)", (81,), None)
            handler.emit(rec1)
            self.assertEqual(entry._DETAIL["cluster_done"], 1)
            handler.emit(rec2)
            self.assertEqual(entry._DETAIL["cluster_done"], 2, "cluster_done increments per finished call")
            self.assertEqual(entry._DETAIL["module"], "CoreAPI", "cluster counter must not clobber current module label")
        finally:
            logger.removeHandler(handler)
            entry._reset_detail()


if __name__ == "__main__":
    unittest.main()
