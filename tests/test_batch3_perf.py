"""Batch3 回归测试：update_history 有界与去 calls、UpdateRecord.outcome 默认 None、
桥侧 empty_response_breaker 不污染 prompt caching 标记、channel_breaker 覆盖同步 call_llm、
cluster_modules 映射解析 / 兜底命名 / 多批次并发与熔断穿透。"""

from __future__ import annotations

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
from unittest.mock import patch

REPO_ROOT = Path(__file__).resolve().parents[1]
VENDOR_SRC = REPO_ROOT / "vendor" / "fsoft-codewiki"
ENGINE_PY = REPO_ROOT / "lib" / "engine" / "python"
for p in (str(VENDOR_SRC), str(ENGINE_PY)):
    if p not in sys.path:
        sys.path.insert(0, p)

from codewiki.src.be import cluster_modules as cm  # noqa: E402
from codewiki.src.be import llm_services  # noqa: E402
from codewiki.src.be.updater.record import (  # noqa: E402
    HISTORY_LIMIT,
    UpdateRecord,
    append_update_history,
    compact_update_summary,
    merge_into_metadata,
)
from codewiki.cli.adapters.doc_generator import CLIDocumentationGenerator  # noqa: E402
from pydantic_ai.exceptions import ModelHTTPError  # noqa: E402
from pydantic_ai.models.openai import OpenAIChatModel  # noqa: E402

import channel_breaker  # noqa: E402


class RecordHistoryTests(unittest.TestCase):
    def _summary(self, run_id: str) -> dict:
        return {
            "run_id": run_id,
            "outcome": "incremental",
            "usage": {
                "n_calls": 40,
                "totals": {"input_tokens": 1000, "output_tokens": 200},
                "calls": [{"model": "m", "input": 25} for _ in range(40)],
            },
        }

    def test_history_bounded_and_strips_calls_including_legacy(self):
        self.assertEqual(HISTORY_LIMIT, 12)
        meta: dict = {}
        for i in range(20):
            append_update_history(meta, self._summary(f"r{i}"))
        hist = meta["update_history"]
        self.assertEqual(len(hist), 12)
        self.assertEqual(hist[0]["run_id"], "r8")
        self.assertEqual(hist[-1]["run_id"], "r19")
        for item in hist:
            self.assertNotIn("calls", item["usage"])
            self.assertEqual(item["usage"]["totals"]["input_tokens"], 1000)
        self.assertNotIn("calls", meta["last_update"]["usage"])

        legacy = {
            "update_history": [
                {
                    "run_id": f"old-{i}",
                    "usage": {"calls": [{"big": "x" * 100}], "n_calls": 1},
                }
                for i in range(30)
            ]
        }
        append_update_history(legacy, self._summary("r-new"))
        append_update_history(legacy, self._summary("r-new"))
        hist2 = legacy["update_history"]
        self.assertEqual(len(hist2), 12)
        self.assertEqual(sum(1 for x in hist2 if x.get("run_id") == "r-new"), 1)
        self.assertEqual(hist2[-1]["run_id"], "r-new")
        for item in hist2:
            if isinstance(item.get("usage"), dict):
                self.assertNotIn("calls", item["usage"])

    def test_compact_summary_and_merge_into_metadata_and_default_outcome(self):
        self.assertIsNone(UpdateRecord().outcome)
        self.assertIsNone(UpdateRecord().summary()["outcome"])

        compact = compact_update_summary(self._summary("c1"))
        self.assertNotIn("calls", compact["usage"])
        self.assertEqual(compact["usage"]["n_calls"], 40)

        with tempfile.TemporaryDirectory() as td:
            merge_into_metadata(td, self._summary("m1"))
            merge_into_metadata(td, self._summary("m2"))
            saved = json.loads((Path(td) / "metadata.json").read_text(encoding="utf-8"))
            self.assertEqual(len(saved["update_history"]), 2)
            self.assertEqual(saved["last_update"]["run_id"], "m2")
            self.assertNotIn("calls", saved["update_history"][0]["usage"])

    def test_finish_usage_strips_calls_and_appends_bounded_history(self):
        with tempfile.TemporaryDirectory() as td:
            out = Path(td)
            (out / "metadata.json").write_text(
                json.dumps({
                    "update_history": [{"run_id": f"prev-{i}"} for i in range(20)]
                }),
                encoding="utf-8",
            )
            fake = SimpleNamespace(
                _usage_ledger=SimpleNamespace(incomplete=False),
                _record_usage_statistics=lambda: None,
                job=SimpleNamespace(
                    statistics=SimpleNamespace(
                        usage_report={
                            "n_calls": 3,
                            "totals": {"input_tokens": 9},
                            "calls": [{"x": 1}, {"x": 2}, {"x": 3}],
                        }
                    )
                ),
                output_dir=out,
                _last_update_record=UpdateRecord(),
                config={"provider": "openai-compatible"},
            )
            CLIDocumentationGenerator._finish_usage(fake, incomplete=False)
            saved = json.loads((out / "metadata.json").read_text(encoding="utf-8"))
            self.assertNotIn("calls", saved["usage"])
            self.assertEqual(saved["usage"]["n_calls"], 3)
            self.assertEqual(len(saved["update_history"]), 12)


class CachingBreakerPassthroughTests(unittest.IsolatedAsyncioTestCase):
    async def test_breaker_400_does_not_disable_prompt_caching_or_retry(self):
        key = ("http://breaker-test", "model-breaker-test")
        llm_services._CACHE_UNSUPPORTED.discard(key)
        model = llm_services.CachingOpenAIModel.__new__(llm_services.CachingOpenAIModel)
        model._model_name = "model-breaker-test"
        model._prompt_caching_enabled = True
        model._cache_registry_key = key

        breaker_err = ModelHTTPError(
            status_code=400,
            model_name="model-breaker-test",
            body={"message": "tripped", "code": "empty_response_breaker"},
            provider_error_code="empty_response_breaker",
        )
        calls = []

        async def fake_super(self_inner, *args, **kwargs):
            calls.append(1)
            raise breaker_err

        with patch.object(OpenAIChatModel, "_completions_create", fake_super):
            with self.assertRaises(ModelHTTPError):
                await model._completions_create([], False, None, None)
        self.assertEqual(len(calls), 1)
        self.assertNotIn(key, llm_services._CACHE_UNSUPPORTED)

        # 对照：普通 400 仍按原语义禁用缓存并重试一次，证明上面的断言能变红。
        normal_calls = []

        async def fake_normal(self_inner, *args, **kwargs):
            normal_calls.append(1)
            if len(normal_calls) == 1:
                raise ModelHTTPError(status_code=400, model_name="model-breaker-test", body="bad cache_control")
            return "ok"

        with patch.object(OpenAIChatModel, "_completions_create", fake_normal):
            res = await model._completions_create([], False, None, None)
        self.assertEqual(res, "ok")
        self.assertEqual(len(normal_calls), 2)
        self.assertIn(key, llm_services._CACHE_UNSUPPORTED)
        llm_services._CACHE_UNSUPPORTED.discard(key)


class ChannelBreakerCallLlmTests(unittest.TestCase):
    def setUp(self):
        self._orig_factory = llm_services.create_fallback_models
        self._orig_call = llm_services.call_llm

    def tearDown(self):
        for m in list(sys.modules.values()):
            if m is None:
                continue
            if "create_fallback_models" in m.__dict__ and getattr(m.__dict__["create_fallback_models"], "__qualname__", "") == "install.<locals>.factory":
                m.__dict__["create_fallback_models"] = self._orig_factory
            if "call_llm" in m.__dict__ and getattr(m.__dict__["call_llm"], "__name__", "") == "guarded_call_llm":
                m.__dict__["call_llm"] = self._orig_call

    def _cfg(self):
        return SimpleNamespace(
            main_model="m",
            fallback_model="m",
            llm_base_url="http://127.0.0.1:1/v1",
            max_tokens=100,
            provider="openai-compatible",
        )

    def _fake_client(self, create_fn):
        return SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create_fn)))

    def test_empty_text_trips_and_blocks_further_upstream_calls(self):
        state = {"calls": 0}

        def fake_create(**kwargs):
            state["calls"] += 1
            return SimpleNamespace()

        breaker = channel_breaker.install(empty_streak_limit=3)
        self.assertIs(cm.call_llm, llm_services.call_llm)
        texts = iter(["", "   ", None, "never-reached"])
        with (
            patch.object(llm_services, "create_openai_client", return_value=self._fake_client(fake_create)),
            patch.object(llm_services, "_extract_content", side_effect=lambda *a, **k: next(texts, "x")),
        ):
            with self.assertRaises(channel_breaker.ChannelBreakerTripped):
                for _ in range(5):
                    llm_services.call_llm("p", self._cfg())
        self.assertTrue(breaker.tripped)
        self.assertEqual(state["calls"], 3, "熔断后不得再向上游发出新请求")

    def test_note_thread_safe_counters_and_trip_under_concurrency(self):
        from concurrent.futures import ThreadPoolExecutor
        breaker = channel_breaker.install(empty_streak_limit=5)
        breaker2 = channel_breaker.install(empty_streak_limit=100000)

        def one_produced(_):
            breaker2.note(True)
            return 1

        with ThreadPoolExecutor(max_workers=8) as pool:
            list(pool.map(one_produced, range(20000)))
        self.assertEqual(breaker2.call_total, 20000, "并发 note 不得丢 call_total 计数")

        # 10 线程同时 note(False)，limit=25：一旦 trip 立即抛 ChannelBreakerTripped，恰好第 25 次触线
        b3 = channel_breaker.install(empty_streak_limit=25)
        def one_empty(_):
            try:
                b3.note(False)
                return "ok"
            except channel_breaker.ChannelBreakerTripped:
                return "tripped"

        with ThreadPoolExecutor(max_workers=10) as pool:
            results = list(pool.map(one_empty, range(200)))
        self.assertTrue(b3.tripped)
        self.assertEqual(b3.streak, 25, f"熔断时 streak 应精确停在阈值 25，实际 {b3.streak}（无锁读改写会超限或丢计数）")
        self.assertEqual(results.count("ok"), 24, f"触线后前 24 次 note 应成功返回，实际 {results.count('ok')}")

    def test_bridge_400_code_variants_trip_breaker(self):
        for make_exc in (
            lambda: type("E", (Exception,), {"code": "empty_response_breaker"})("bad"),
            lambda: type("E", (Exception,), {"body": {"code": "empty_response_breaker"}})("bad"),
            lambda: type("E", (Exception,), {"body": {"error": {"code": "empty_response_breaker"}}})("bad"),
        ):
            with self.subTest(make_exc=make_exc):
                def fake_create(_e=make_exc(), **kwargs):
                    raise _e

                breaker = channel_breaker.install(empty_streak_limit=10)
                with patch.object(llm_services, "create_openai_client", return_value=self._fake_client(fake_create)):
                    with self.assertRaises(channel_breaker.ChannelBreakerTripped):
                        cm.call_llm("p", self._cfg())
                self.assertTrue(breaker.tripped)
                self.tearDown()

    def test_rate_limit_429_trips_breaker_immediately(self):
        class RateLimited(Exception):
            status_code = 429
            code = "RATE_LIMIT"

        breaker = channel_breaker.install(empty_streak_limit=10)
        from openai import OpenAI, AsyncOpenAI
        self.assertEqual(OpenAI(api_key="x", base_url="http://127.0.0.1:1/v1").max_retries, 0)
        self.assertEqual(AsyncOpenAI(api_key="x", base_url="http://127.0.0.1:1/v1").max_retries, 0)
        calls = {"n": 0}

        def fake_create(**kwargs):
            calls["n"] += 1
            raise RateLimited("wb-cn-cooldown")

        with patch.object(llm_services, "create_openai_client", return_value=self._fake_client(fake_create)):
            with self.assertRaises(channel_breaker.ChannelBreakerTripped):
                cm.call_llm("p", self._cfg())
        self.assertTrue(breaker.tripped)
        self.assertEqual(calls["n"], 1, "429 应立即熔断整轮，不再向上游重试")
        self.tearDown()


class ClusterModulesTests(unittest.TestCase):
    def test_parse_mapping_text_variants(self):
        self.assertEqual(
            cm._parse_mapping_text('```json\n{"m": {"components": ["a"], "flag": true, "other": null}}\n```'),
            {"m": {"components": ["a"], "flag": True, "other": None}},
        )
        self.assertEqual(
            cm._parse_mapping_text("<GROUPED_COMPONENTS>{'m': {'components': ['a'], 'flag': False}}</GROUPED_COMPONENTS>"),
            {"m": {"components": ["a"], "flag": False}},
        )
        self.assertIsNone(cm._parse_mapping_text("not a mapping at all"))
        self.assertIsNone(cm._parse_mapping_text(""))

    def test_batch_fallback_name_uses_meaningful_segment_or_stem(self):
        comps = {
            "a": SimpleNamespace(relative_path="src/auth/a.py"),
            "b": SimpleNamespace(relative_path="src/auth/b.py"),
            "c": SimpleNamespace(relative_path="src/billing/c.py"),
        }
        name = cm._batch_fallback_name(["a", "b", "c"], comps, {})
        self.assertIn("auth", name)
        self.assertNotEqual(name, "root")
        uniq = cm._batch_fallback_name(["a", "b"], comps, {name: {}})
        self.assertNotEqual(uniq, name)

        stem_comps = {
            "x": SimpleNamespace(relative_path="src/alpha.py"),
            "y": SimpleNamespace(relative_path="lib/alpha.py"),
        }
        self.assertEqual(cm._batch_fallback_name(["x", "y"], stem_comps, {}), "alpha")

    def _run_cluster(self, n_batches=4, completer=None, concurrency=4):
        leaf_nodes = [f"n{i}" for i in range(n_batches * 2)]
        components = {
            cid: SimpleNamespace(relative_path=f"src/mod{i // 2}/f{i}.py", component_type="file", source_code="pass")
            for i, cid in enumerate(leaf_nodes)
        }
        batches = [[f"n{2*b}", f"n{2*b+1}"] for b in range(n_batches)]
        config = SimpleNamespace(
            max_token_per_module=100,
            min_token_per_module=10,
            docs_dir="",
            cluster_batch_cache=False,
            cluster_batch_concurrency=concurrency,
            cluster_model="test-model",
        )
        with (
            patch.object(cm, "format_cluster_prompt", return_value="cluster prompt"),
            patch.object(cm, "get_module_token_count", side_effect=lambda _c, sf: 100000 if len(sf) > 2 else 10),
            patch.object(cm, "get_clustering_input_token_count", return_value=5000),
            patch.object(cm, "partition_leaf_nodes_by_structure", return_value=batches),
            patch.object(cm, "_cluster_batch_fits", return_value=True),
            patch.object(cm, "normalize_module_partition", side_effect=lambda tree, *a, **k: tree),
            patch.object(cm, "coalesce_small_modules", side_effect=lambda tree, *a, **k: (tree, 0)),
            patch.object(cm, "validate_module_file_coverage", return_value=None),
        ):
            return cm.cluster_modules(
                leaf_nodes, components, config, scope_files={c.relative_path for c in components.values()}, completer=completer
            )

    def test_batches_run_concurrently_and_merge_all_components(self):
        lock = threading.Lock()
        active = {"cur": 0, "max": 0}

        def completer(prompt: str) -> str:
            with lock:
                active["cur"] += 1
                active["max"] = max(active["max"], active["cur"])
            try:
                time.sleep(0.06)
                # 从 prompt 中找一个真实存在的组件 id 作为归属，确保归属校验后仍有效
                found = [f"n{i}" for i in range(8) if f'"{f"src/mod{i // 2}/f{i}.py"}"' in prompt or f"f{i}.py" in prompt]
                return json.dumps({"mod_" + "_".join(found[:2] or ["x"]): {"components": found or ["n0"], "path": "src"}})
            finally:
                with lock:
                    active["cur"] -= 1

        # 直接 patch _cluster_via_llm 观察真实并发与合并顺序，避免 prompt 内容解析噪声
        order = []
        def fake_via_llm(batch, *args, **kwargs):
            with lock:
                active["cur"] += 1
                active["max"] = max(active["max"], active["cur"])
            try:
                time.sleep(0.06)
                return {f"mod_{batch[0]}": {"components": list(batch), "path": ""}}
            finally:
                with lock:
                    active["cur"] -= 1
                    order.append(batch[0])

        with patch.object(cm, "_cluster_via_llm", side_effect=fake_via_llm):
            tree = self._run_cluster(4, concurrency=4)
        self.assertGreaterEqual(active["max"], 2, "多批次聚类应当并发拉取 LLM")
        merged = sorted(c for v in tree.values() for c in v.get("components", []))
        self.assertEqual(merged, sorted(f"n{i}" for i in range(8)))

        # 并发度 1 时退化为串行
        active["max"] = 0
        with patch.object(cm, "_cluster_via_llm", side_effect=fake_via_llm):
            self._run_cluster(4, concurrency=1)
        self.assertEqual(active["max"], 1)

    def test_threadpool_workers_keep_usage_phase(self):
        """线程池 worker 不继承 ContextVar：聚类批次线程里账本 phase 必须仍是 clustering。"""
        from codewiki.src.be.backend import UsageLedger

        ledger = UsageLedger()
        seen = []

        def fake_via_llm(batch, *args, **kwargs):
            seen.append((ledger.phase, ledger.target))
            return {f"mod_{batch[0]}": {"components": list(batch), "path": ""}}

        with patch.object(cm, "_cluster_via_llm", side_effect=fake_via_llm):
            with ledger.in_phase("clustering"):
                self._run_cluster(4, concurrency=4)
        self.assertEqual(seen, [("clustering", "")] * 4, "线程池 worker 必须继承提交线程的账本 phase")

    def test_batch_exception_falls_back_but_breaker_tripped_propagates(self):
        def fail_one(batch, *args, **kwargs):
            if batch[0] == "n2":
                raise RuntimeError("boom")
            return {f"mod_{batch[0]}": {"components": list(batch), "path": ""}}

        with patch.object(cm, "_cluster_via_llm", side_effect=fail_one):
            tree = self._run_cluster(3, concurrency=3)
        merged = sorted(c for v in tree.values() for c in v.get("components", []))
        self.assertEqual(merged, sorted(f"n{i}" for i in range(6)), "单批普通异常不得丢失该批组件")

        def trip(batch, *args, **kwargs):
            raise channel_breaker.ChannelBreakerTripped("tripped")

        with patch.object(cm, "_cluster_via_llm", side_effect=trip):
            with self.assertRaises(channel_breaker.ChannelBreakerTripped):
                self._run_cluster(3, concurrency=3)

    def test_cluster_concurrency_rejects_invalid_values(self):
        cfg = SimpleNamespace(cluster_batch_concurrency=None)
        for raw in ("abc", "0", "99", "-1"):
            with patch.dict(os.environ, {"CODEWIKI_CLUSTER_CONCURRENCY": raw}):
                with self.assertRaises(ValueError) as ctx:
                    cm._resolve_cluster_concurrency(cfg)
                self.assertIn("concurrency", str(ctx.exception))
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("CODEWIKI_CLUSTER_CONCURRENCY", None)
            self.assertEqual(cm._resolve_cluster_concurrency(cfg), 4)
        with patch.dict(os.environ, {"CODEWIKI_CLUSTER_CONCURRENCY": " 3 "}):
            self.assertEqual(cm._resolve_cluster_concurrency(cfg), 3)
        with self.assertRaises(ValueError):
            cm._resolve_cluster_concurrency(SimpleNamespace(cluster_batch_concurrency=0))


if __name__ == "__main__":
    unittest.main(verbosity=2)
