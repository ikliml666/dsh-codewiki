"""The incremental updater: Steps 1-6 in order, one record for everything."""

from __future__ import annotations

import asyncio
import copy
import logging
import os
import time
import traceback
from typing import Any

from codewiki.src.be.backend import LLMBackend
from codewiki.src.be.cluster_batch_cache import (
    clustering_cache_scope,
    delete_clustering_batch_cache,
)
from codewiki.src.be.cluster_modules import cluster_modules, get_clustering_input_token_count
from codewiki.src.be.module_scope import get_module_token_count
from codewiki.src.be.dependency_analyzer.models.core import Node
from codewiki.src.be.updater import pages as P
from codewiki.src.be.updater import tree as T
from codewiki.src.be.updater.change_report import (
    MODE_DELETE,
    LeafReport,
    active_set,
    build_reports,
    fallback_ratios,
    order_active,
)
from codewiki.src.be.updater.graph_diff import ChangeRecord, GraphDiff, diff_graphs
from codewiki.src.be.updater.graph_store import load_graph
from codewiki.src.be.updater.leaf_agent import LeafAgentRunner
from codewiki.src.be.updater.options import UpdateOptions
from codewiki.src.be.updater.ownership import close_ownership
from codewiki.src.be.updater.record import (
    OUTCOME_DETECTOR_FAILURE,
    OUTCOME_FULL_FALLBACK,
    OUTCOME_INCREMENTAL,
    OUTCOME_NO_CHANGE,
    CallCost,
    UpdateRecord,
)
from codewiki.src.be.updater.reference_index import (
    build_reference_index,
    inverse,
    load_reference_index,
    save_reference_index,
)
from codewiki.src.be.updater.routing import RoutingAgent
from codewiki.src.be.updater.stale_scan import StaleScanner
from codewiki.src.be.updater.tree_repair import (
    RULE_AGENT,
    RepairResult,
    RoutingDecision,
    repair_tree,
)
from codewiki.src.be.doc_layout import organize_docs, read_layout
from codewiki.src.config import MODULE_TREE_FILENAME, Config
from codewiki.src.utils import file_manager

logger = logging.getLogger(__name__)

_OVERVIEW_REFRESH_DEFAULT_CONCURRENCY = 2


def _overview_refresh_concurrency() -> int:
    raw = os.environ.get("CODEWIKI_OVERVIEW_REFRESH_CONCURRENCY")
    if raw is None or not raw.strip():
        return _OVERVIEW_REFRESH_DEFAULT_CONCURRENCY
    try:
        value = int(raw)
    except ValueError:
        raise ValueError(
            f"CODEWIKI_OVERVIEW_REFRESH_CONCURRENCY must be an integer in 1..8, got {raw!r}"
        ) from None
    if not 1 <= value <= 8:
        raise ValueError(f"CODEWIKI_OVERVIEW_REFRESH_CONCURRENCY must be in 1..8, got {value}")
    return value


def _graph_diff_from_dict(d: dict[str, Any]) -> GraphDiff:
    """Rebuild a ``GraphDiff`` (including change records) from a serialized plan dict."""
    return GraphDiff(
        added=set(d.get("added") or []),
        deleted=set(d.get("deleted") or []),
        interface=set(d.get("interface") or []),
        body=set(d.get("body") or []),
        edge=set(d.get("edge") or []),
        renamed=dict(d.get("renamed") or {}),
        records={
            k: ChangeRecord(**v)
            for k, v in (d.get("records") or {}).items()
            if isinstance(v, dict)
        },
    )


def _subtree_component_ids(level: dict[str, Any]) -> list[str]:
    """模块子树内所有节点 components 的去重排序并集（父节点聚合用）。"""
    ids: set[str] = set()
    for _, info in T.iter_nodes(level):
        ids.update(T.components_of(info))
    return sorted(ids)


def _uniquify_subtree_names(
    sub: dict[str, Any], parent_name: str | None, reserved: set[str]
) -> dict[str, Any]:
    """保证重聚类子树内所有模块名不与全树其它模块重名（含子树内部互不重名）。"""
    from codewiki.src.be.module_naming import resolve_unique_name, sanitize_module_name

    out: dict[str, Any] = {}
    for name, info in sub.items():
        uniq = resolve_unique_name(sanitize_module_name(name), parent_name, reserved)
        reserved.add(uniq)
        children = info.get("children") if isinstance(info, dict) else None
        new_info = dict(info)
        if isinstance(children, dict) and children:
            new_info["children"] = _uniquify_subtree_names(children, uniq, reserved)
        out[uniq] = new_info
    return out


class IncrementalUpdater:
    """Runs one incremental step over an existing docs directory.

    ``doc_generator`` is the normal ``DocumentationGenerator``; its
    ``generate_module_documentation`` regenerates whatever page is missing
    after the leaf agents ran (Step 6.1).
    """

    def __init__(
        self,
        config: Config,
        backend: LLMBackend,
        doc_generator: Any,
        opts: UpdateOptions,
    ) -> None:
        self.config = config
        self.backend = backend
        self.doc_generator = doc_generator
        self.opts = opts
        self.docs_dir = os.path.abspath(config.docs_dir)
        # Updated pages keep the layout the docs were generated in. The config
        # is shared with the doc generator and backend (their agents write the
        # pages), so align it rather than keeping a second source of truth.
        self.layout = read_layout(self.docs_dir)
        if getattr(config, "layout", None) != self.layout:
            logger.info("Docs use the %s layout; updating them in place", self.layout)
            config.layout = self.layout
        self.repo_name = os.path.basename(os.path.normpath(config.repo_path))
        self.whole_repo = False
        self._deleted_nodes: list[tuple[str, ...]] = []
        self._old_tree: dict[str, Any] = {}
        self.record = UpdateRecord(options=opts.to_dict())

    # ------------------------------------------------------------------ steps
    def _load_state(self, old_graph_path: str) -> tuple[dict[str, Node], dict[str, Any]]:
        old_graph = load_graph(old_graph_path)
        tree = file_manager.load_json(os.path.join(self.docs_dir, MODULE_TREE_FILENAME))
        if tree is None:
            raise FileNotFoundError(f"{MODULE_TREE_FILENAME} missing in {self.docs_dir}")
        if len(tree) == 0:
            self.whole_repo = True
            tree = T.virtual_whole_repo_tree(P.OVERVIEW_STEM, sorted(old_graph))
            self.record.detector_notes.append("whole-repository mode: one virtual leaf (overview)")
        return old_graph, tree

    def _route_to_overview(
        self, orphans: list[str], context: dict[str, Any]
    ) -> list[RoutingDecision]:
        """Whole-repository mode: every orphan belongs to the single page."""
        return [
            RoutingDecision(
                cid, RULE_AGENT, (P.OVERVIEW_STEM,), detail="whole-repository mode: single page"
            )
            for cid in orphans
        ]

    def _module_path(self, path: tuple[str, ...]) -> list[str]:
        if self.whole_repo and path == (P.OVERVIEW_STEM,):
            return []
        return list(path)

    def _recluster(
        self,
        tree: dict[str, Any],
        flagged: list[tuple[str, ...]],
        new_graph: dict[str, Node],
        tracked_new: set[str],
    ) -> tuple[set[tuple[str, ...]], set[str]]:
        """Re-cluster the parent subtree of every growth-flagged leaf.

        Returns the set of unit paths whose pages must be regenerated and the
        set of page stems removed from disk."""
        reclustered: set[tuple[str, ...]] = set()
        removed_pages: set[str] = set()
        parents = sorted({p[:-1] for p in flagged if len(p) > 1}, key=len)
        done: set[tuple[str, ...]] = set()
        targets: list[tuple[tuple[str, ...], dict[str, Any], list[str], list[tuple[str, ...]]]] = []
        for parent in parents:
            if any(parent[: len(d)] == d for d in done):
                continue  # an ancestor was already selected
            info = T.node_at(tree, parent)
            if info is None:
                continue
            comps = [c for c in T.components_of(info) if c in new_graph and c in tracked_new]
            if not comps:
                continue
            old_units = [p for p, _ in T.iter_nodes(info.get("children", {}), parent)]
            targets.append((parent, info, comps, old_units))
            done.add(parent)

        def _cluster_one(item):
            parent, _, comps, _ = item
            cluster_model = self.config.cluster_model or None
            started = time.time()
            tree_snapshot = copy.deepcopy(tree)
            from contextlib import nullcontext
            from codewiki.src.be.api_usage import track_usage

            ledger = getattr(self.backend, "usage_ledger", None)
            scope_ctx = track_usage(ledger, self.config, "recluster", "/".join(parent)) if ledger is not None else nullcontext(None)
            try:
                # UsageContext keeps a parent chain so nested complete() track_usage blocks
                # also append into this worker's context; ContextVar isolates sibling workers.
                with scope_ctx as tracked:
                    sub = cluster_modules(
                        comps,
                        new_graph,
                        self.config,
                        current_module_tree=tree_snapshot,
                        current_module_name=parent[-1],
                        current_module_path=list(parent),
                        completer=lambda p, m=cluster_model: self.backend.complete(p, model=m),
                    )
                usage = tracked.totals() if tracked is not None else getattr(self.backend, "last_usage", None)
                return sub, time.time() - started, None, usage
            except Exception as e:  # noqa: BLE001 — recorded; subtree left as is
                return None, time.time() - started, e, None

        if len(targets) > 1:
            from concurrent.futures import ThreadPoolExecutor
            with ThreadPoolExecutor(max_workers=min(len(targets), 4)) as pool:
                fetched = list(pool.map(_cluster_one, targets))
        else:
            fetched = [_cluster_one(it) for it in targets]

        done.clear()
        for (parent, info, comps, old_units), (sub, elapsed, exc, usage) in zip(targets, fetched):
            err = f"{type(exc).__name__}: {exc}" if exc is not None else None
            if err is not None:
                logger.error("Re-clustering %s failed: %s", "/".join(parent), exc)
                self.record.errors.append(f"recluster {'/'.join(parent)}: {err}")
            else:
                if sub:
                    from codewiki.src.be.module_naming import collect_module_tree_names

                    rest_tree = copy.deepcopy(tree)
                    cursor = rest_tree
                    for seg in parent[:-1]:
                        cursor = cursor[seg]["children"]
                    cursor[parent[-1]]["children"] = {}
                    reserved = collect_module_tree_names(rest_tree)
                    info["children"] = _uniquify_subtree_names(sub, parent[-1], reserved)
                    # 父节点保持树契约：components 是子节点并集（owner_map 以最深节点为归属，
                    # 不产生重复归属）；缺键会让 prompt/artifact 等消费方 KeyError。
                    info["components"] = _subtree_component_ids(info["children"])
                else:
                    # Subtree clustering could not split into two viable children.
                    # Keep existing child ownership intact instead of flattening
                    # the subtree into one oversized leaf and deleting its pages.
                    merged_parent = list(T.components_of(info) or [])
                    seen_parent = set(merged_parent)
                    for cid in comps:
                        if cid not in seen_parent:
                            seen_parent.add(cid)
                            merged_parent.append(cid)
                    info["components"] = merged_parent
            self.record.add_call(
                CallCost(
                    "recluster",
                    "/".join(parent),
                    elapsed,
                    usage,
                    err,
                )
            )
            if err:
                continue
            done.add(parent)
            if not sub:
                continue
            for p in old_units:
                stem = p[-1]
                if P.remove_page(self.docs_dir, stem):
                    removed_pages.add(stem)
                    self.record.pages_removed.append(stem)
            if P.remove_page(self.docs_dir, parent[-1]):
                removed_pages.add(parent[-1])
                self.record.pages_removed.append(parent[-1])
            new_info = T.node_at(tree, parent) or {}
            for p, _ in T.iter_nodes(new_info.get("children", {}), parent):
                reclustered.add(p)
            if T.is_leaf(new_info):
                reclustered.add(parent)
            self.record.reclustered.append(list(parent))
        return reclustered, removed_pages

    def _write_roles(
        self,
        report: LeafReport,
        new_tree: dict[str, Any],
        dep: dict[tuple[str, ...], set[tuple[str, ...]]],
        inv: dict[str, set[str]],
    ) -> dict[str, list[str]]:
        # Leaf sessions write only their own page. Cross-page contracts (signature
        # moves, dependents, renamed/deleted references) are already propagated to
        # referencing leaves via LeafReport.up / refch (change_report.py) and via
        # StaleScanner's interface-changed pass; parent overviews are refreshed once
        # per round by _refresh_changed_overviews.
        stem = report.page
        roles: dict[str, list[str]] = {}
        if report.mode != MODE_DELETE:
            roles[stem] = ["leaf"]
        existing = set(P.list_pages(self.docs_dir))
        doomed = {p[-1] for p in self._deleted_nodes} - {stem}
        return {
            p: roles[p]
            for p in (stem,)
            if (p in existing or (p == stem and report.mode != MODE_DELETE)) and p not in doomed
        }

    # ------------------------------------------------------------------- main
    async def run(
        self,
        old_graph_path: str | None,
        new_graph: dict[str, Node],
        leaf_nodes: list[str],
        revision: dict[str, Any],
        plan: dict[str, Any] | None = None,
        skip_pages: set[str] | None = None,
    ) -> UpdateRecord:
        rec = self.record
        rec.revision = dict(revision)
        t0 = time.time()
        try:
            return await self._run(old_graph_path, new_graph, leaf_nodes, plan=plan, skip_pages=skip_pages)
        finally:
            rec.wall_seconds = round(time.time() - t0, 2)
            rec.finished_at = time.strftime("%Y-%m-%dT%H:%M:%S%z")
            try:
                rec.save(self.docs_dir)
            except OSError as e:
                logger.error("Could not save update record: %s", e)

    async def _run(
        self, old_graph_path: str | None, new_graph: dict[str, Node], leaf_nodes: list[str],
        plan: dict[str, Any] | None = None, skip_pages: set[str] | None = None,
    ) -> UpdateRecord:
        if plan is not None:
            return await self._execute_plan(old_graph_path, new_graph, leaf_nodes, plan, skip_pages=skip_pages)
        planned = await self._plan(old_graph_path, new_graph, leaf_nodes)
        if "early_outcome" in planned:
            return planned["early_outcome"]
        return await self._execute_plan(old_graph_path, new_graph, leaf_nodes, planned["plan"], skip_pages=skip_pages)

    async def _plan(
        self, old_graph_path: str | None, new_graph: dict[str, Node], leaf_nodes: list[str]
    ) -> dict[str, Any]:
        rec = self.record
        # ---- Step 0: load what the previous build left behind
        try:
            if not old_graph_path or not os.path.exists(old_graph_path):
                raise FileNotFoundError("previous dependency graph not found")
            old_graph, old_tree = self._load_state(old_graph_path)
        except Exception as e:  # noqa: BLE001 — a detector failure is an outcome, not a crash
            rec.outcome = OUTCOME_DETECTOR_FAILURE
            rec.errors.append(f"load previous state: {type(e).__name__}: {e}")
            logger.warning("Incremental update impossible (%s); falling back to a full build", e)
            return {"early_outcome": rec}

        ref_index = load_reference_index(self.docs_dir)
        if ref_index is None:
            ref_index = build_reference_index(
                self.docs_dir, old_graph, None if self.whole_repo else old_tree
            )
            rec.detector_notes.append(
                "reference index rebuilt from pages (none saved by previous build)"
            )

        # ---- Step 1: diff
        diff: GraphDiff = diff_graphs(old_graph, new_graph, self.opts)
        rec.diff = diff.to_dict()
        if diff.is_empty:
            rec.outcome = OUTCOME_NO_CHANGE
            logger.info("No component-level change detected; documentation is up to date")
            return {"early_outcome": rec}

        # ---- Step 2: repair
        self._old_tree = old_tree
        tracked_new = set(leaf_nodes) | (T.tracked_ids(old_tree) & set(new_graph))
        router = (
            RoutingAgent(self.backend, self.docs_dir, rec, self.config.cluster_model or None)
            if self.opts.use_routing_agent
            else None
        )
        if self.whole_repo:
            # One page documents everything: orphans go to the virtual leaf
            # without an LLM call and without creating leaves. Each created
            # leaf would otherwise map back onto the overview page and rewrite
            # it once more in Step 5 (issue #113).
            router = self._route_to_overview
        repair: RepairResult = repair_tree(
            old_tree, diff, new_graph, tracked_new, self.opts, route_orphans=router
        )
        new_tree = repair.tree
        reclustered: set[tuple[str, ...]] = set()
        removed_pages: set[str] = set()
        if self.opts.use_growth_recluster and repair.growth_flagged and not self.whole_repo:
            reclustered, removed_pages = self._recluster(
                new_tree, repair.growth_flagged, new_graph, tracked_new
            )
        rec.repair = repair.to_dict()
        self._deleted_nodes = list(repair.deleted_nodes)

        # ---- Step 3a: effective owners for changed components no leaf tracks
        adopted = {}
        if not self.whole_repo:
            adopted = close_ownership(
                diff, old_tree, new_tree, old_graph, new_graph, self.opts, router, repair
            )
            rec.ownership = [a.to_dict() for a in adopted.values()]

        # ---- Step 3: reports
        reports = build_reports(
            diff,
            old_tree,
            new_tree,
            old_graph,
            new_graph,
            ref_index,
            repair,
            self.opts,
            reclustered,
            adopted,
        )
        active = active_set(reports)
        rec.reports = {"/".join(p): r.to_dict() for p, r in reports.items() if p in active}

        # ---- Step 4: fallback check
        ratios = fallback_ratios(reports, new_tree, repair, reclustered)
        ratios["tau_full"] = self.opts.tau_full
        ratios["tau_tree"] = self.opts.tau_tree
        # r_leaf (share of touched leaves) alone is a poor reason to throw away a
        # healthy tree: when structure barely changed (r_tree < tau_tree) we already
        # hold a repaired new_tree and only rewrite the active leaves. Falling back
        # to full build instead discards all pages, re-runs full LLM clustering and
        # regenerates every page from scratch. Only structural churn (r_tree) or
        # whole-repo scope overflow justifies a full rebuild.
        ratios["fired"] = ratios["r_tree"] >= self.opts.tau_tree
        if ratios["r_leaf"] >= self.opts.tau_full and not ratios["fired"]:
            note = (
                f"high leaf churn (r_leaf={ratios['r_leaf']:.2f}) with stable module tree "
                f"(r_tree={ratios['r_tree']:.2f} < tau_tree={self.opts.tau_tree}); "
                "updating active leaves incrementally instead of full fallback"
            )
            ratios["note"] = note
            rec.detector_notes.append(note)
            logger.info(note)
        if self.whole_repo:
            # One virtual leaf: any change is 100% active by construction, so
            # r_leaf says nothing. What matters is whether the *current* scope
            # still fits one page under the same threshold a fresh build uses
            # to skip clustering. A whole-repo baseline built from a narrow
            # --include and then updated against the full repo does not, and
            # feeding that to the single-page agent runs unbounded (issue #113).
            scope = [c for c in leaf_nodes if c in new_graph]
            tokens = get_module_token_count(new_graph)
            leaf_tokens = get_clustering_input_token_count(scope, new_graph)
            threshold = self.config.max_token_per_module
            ratios["clustering_tokens"] = tokens
            ratios["leaf_tokens"] = leaf_tokens
            ratios["tau_cluster"] = threshold
            if tokens <= threshold:
                ratios["fired"] = False
                note = "whole-repository mode: scope still fits one page; fallback rule not applied"
                ratios["note"] = note
                logger.info(
                    "Whole-repository mode: current scope is %d clustering tokens "
                    "(threshold %d, %d leaf nodes); updating the single page in place",
                    tokens,
                    threshold,
                    len(scope),
                )
            else:
                ratios["fired"] = True
                ratios["note"] = (
                    "whole-repository baseline but current scope exceeds the clustering "
                    "threshold; a fresh build would cluster, so fall back to a full build"
                )
                rec.detector_notes.append(ratios["note"])
                logger.warning(
                    "Whole-repository baseline cannot be updated in place: current scope is "
                    "%d clustering tokens (threshold %d, %d leaf nodes); falling back to a full build",
                    tokens,
                    threshold,
                    len(scope),
                )
        rec.fallback = ratios
        if ratios["fired"]:
            rec.outcome = OUTCOME_FULL_FALLBACK
            logger.warning(
                "Fallback to full build: r_leaf=%.2f (tau %.2f), r_tree=%.2f (tau %.2f)",
                ratios["r_leaf"],
                self.opts.tau_full,
                ratios["r_tree"],
                self.opts.tau_tree,
            )
            return {"early_outcome": rec}

        # Persist the repaired tree so the normal pipeline and the agents see it.
        if not self.whole_repo:
            file_manager.save_json(new_tree, os.path.join(self.docs_dir, MODULE_TREE_FILENAME))
            delete_clustering_batch_cache(
                self.docs_dir,
                scopes=[clustering_cache_scope(path) for path in rec.reclustered],
            )

        # ---- Step 5: sequential leaf agents
        order = order_active(active, new_tree, new_graph)
        if self.whole_repo and len(order) > 1:
            # Every active unit is the same overview page; regenerate it once.
            overview_path = (P.OVERVIEW_STEM,)
            order = [overview_path if overview_path in reports else order[0]]
            rec.detector_notes.append(
                f"whole-repository mode: {len(active)} active units collapsed into one overview run"
            )
        plan = {
            "new_tree": new_tree,
            "repair": rec.repair,
            "reclustered_records": list(rec.reclustered),
            "reports": {"/".join(p): r.to_dict() for p, r in reports.items()},
            "active_keys": ["/".join(p) for p in order],
            "reclustered": [list(p) for p in reclustered],
            "removed_pages": sorted(removed_pages),
            "deleted_nodes": [list(p) for p in self._deleted_nodes],
            "diff": {
                **diff.to_dict(),
                "records": {k: v.to_dict() for k, v in diff.records.items()},
            },
            "whole_repo": self.whole_repo,
            "leaf_nodes": list(leaf_nodes),
            "record_init": {
                "ownership": copy.deepcopy(rec.ownership),
                "fallback": copy.deepcopy(rec.fallback),
                "detector_notes": list(rec.detector_notes),
            },
        }
        return {"plan": plan}

    async def _execute_plan(
        self, old_graph_path: str | None, new_graph: dict[str, Node], leaf_nodes: list[str], plan: dict[str, Any],
        skip_pages: set[str] | None = None,
    ) -> UpdateRecord:
        rec = self.record
        if not rec.repair:
            rec.repair = dict(plan.get("repair") or {})
        if not rec.reclustered:
            rec.reclustered = list(plan.get("reclustered_records") or [])
        rec_init = plan.get("record_init") or {}
        if not rec.ownership:
            rec.ownership = copy.deepcopy(rec_init.get("ownership") or [])
        if not rec.fallback:
            rec.fallback = copy.deepcopy(rec_init.get("fallback") or {})
        for note in rec_init.get("detector_notes") or []:
            if note not in rec.detector_notes:
                rec.detector_notes.append(note)
        if not rec.reports and isinstance(plan.get("reports"), dict):
            rec.reports = copy.deepcopy(plan["reports"])
        new_tree = plan["new_tree"]
        leaf_nodes = plan.get("leaf_nodes") or leaf_nodes
        removed_pages = set(plan.get("removed_pages", []))
        self._deleted_nodes = [tuple(p) for p in plan.get("deleted_nodes", [])]
        self.whole_repo = bool(plan.get("whole_repo", self.whole_repo))

        diff = _graph_diff_from_dict(plan.get("diff") or {})
        rec.diff = diff.to_dict()
        reports = {}
        for key, data in plan.get("reports", {}).items():
            d = dict(data)
            d.pop("page", None)
            d["leaf_path"] = tuple(d["leaf_path"])
            reports[tuple(key.split("/"))] = LeafReport(**d)
        order = [tuple(k.split("/")) for k in plan.get("active_keys", [])]

        if not self.whole_repo:
            file_manager.save_json(new_tree, os.path.join(self.docs_dir, MODULE_TREE_FILENAME))

        # ---- Step 5: sequential leaf agents
        if self.whole_repo and len(order) > 1:
            overview_path = (P.OVERVIEW_STEM,)
            order = [overview_path if overview_path in reports else order[0]]
        dep = T.leaf_dependents(new_tree, new_graph)
        inv = inverse(load_reference_index(self.docs_dir) or {})
        rec.active = [
            {"leaf": "/".join(p), "page": reports[p].page, "mode": reports[p].mode, "order": i}
            for i, p in enumerate(order)
        ]
        runner = LeafAgentRunner(
            self.config, self.backend, self.docs_dir, new_graph, new_tree, diff, self.opts, rec
        )
        skip = skip_pages or set()
        for path in order:
            report = reports[path]
            if "/".join(path) in skip:
                logger.info("Leaf %s skipped (already completed in checkpoint)", "/".join(path))
                continue
            roles = self._write_roles(report, new_tree, dep, inv)
            info = T.node_at(new_tree, path) or {}
            component_ids = [c for c in T.components_of(info) if c in new_graph]
            if self.whole_repo:
                component_ids = [c for c in leaf_nodes if c in new_graph]
            report.leaf_path = tuple(path)
            try:
                logger.info(
                    "Updating leaf %s (mode=%s, write set=%s)",
                    "/".join(path),
                    report.mode,
                    sorted(roles),
                )
                if self.whole_repo:
                    # The virtual leaf is the overview page with an empty module path.
                    await runner.run(
                        _WholeRepoReport(report, P.OVERVIEW_STEM), roles, component_ids
                    )
                else:
                    await runner.run(report, roles, component_ids)
            except Exception as e:  # noqa: BLE001 — one failed leaf must not abort the update
                rec.errors.append(f"leaf {'/'.join(path)}: {type(e).__name__}: {e}")
                logger.error("Leaf %s failed: %s\n%s", "/".join(path), e, traceback.format_exc())

        # ---- Step 6.1: generate any page still missing (new parents, re-clustered subtrees, root)
        before = P.page_hashes(self.docs_dir)
        started = time.time()
        err = None
        try:
            await self.doc_generator.generate_module_documentation(new_graph, leaf_nodes)
        except Exception as e:  # noqa: BLE001 — recorded
            err = f"{type(e).__name__}: {e}"
            rec.errors.append(f"missing pages: {err}")
            logger.error("Generating missing pages failed: %s", e)
        created = sorted(P.changed_pages(before, P.page_hashes(self.docs_dir)))
        rec.add_call(
            CallCost("missing_pages", ",".join(created) or "-", time.time() - started, None, err)
        )
        rec.pages_written.extend(created)

        # ---- Step 6.2: stale-name scan over pages not written this round
        removed_all = set(rec.pages_removed) | removed_pages
        if self.opts.use_stale_scan:
            scanner = StaleScanner(
                self.config, self.backend, self.docs_dir, new_graph, new_tree, rec
            )
            old_graph: dict[str, Node] = {}
            if old_graph_path and os.path.exists(old_graph_path):
                try:
                    old_graph = load_graph(old_graph_path)
                except Exception as e:  # noqa: BLE001 — stale scan is best-effort
                    logger.warning("Could not load previous graph for stale scan: %s", e)
            rec.stale_scan = await scanner.run(diff, old_graph, set(rec.pages_written))

        # ---- Step 6.2b: refresh ancestor overviews affected by written/removed pages
        if not self.whole_repo and (rec.pages_written or removed_all):
            await self._refresh_changed_overviews(new_tree, new_graph, removed_all)

        # ---- Step 6.3: move misplaced pages, fix links, rebuild the reference index
        if not self.whole_repo:
            organize_docs(self.docs_dir, self.layout)
        new_index = build_reference_index(
            self.docs_dir, new_graph, None if self.whole_repo else new_tree
        )
        save_reference_index(new_index, self.docs_dir)
        rec.outcome = OUTCOME_INCREMENTAL
        return rec

    async def _refresh_changed_overviews(
        self,
        new_tree: dict[str, Any],
        new_graph: dict[str, Node],
        removed_all: set[str],
    ) -> None:
        """Regenerate only ancestor pages and ``overview.md`` touched by this round.

        Leaf editing sessions patch only their own page. Parent overviews and the
        repository overview are refreshed once here from their immediate children's
        text (single completion per overview, no tool loop), so they reflect child
        updates without bloating every leaf session with sibling/ancestor writes.
        """
        stem_to_paths: dict[str, list[tuple[str, ...]]] = {}
        for p, info in T.iter_nodes(new_tree):
            if isinstance(p, tuple) and p:
                stem_to_paths.setdefault(p[-1], []).append(p)
        old_stem_to_paths: dict[str, list[tuple[str, ...]]] = {}
        for p, info in T.iter_nodes(getattr(self, "_old_tree", {}) or {}):
            if isinstance(p, tuple) and p:
                old_stem_to_paths.setdefault(p[-1], []).append(p)
        ancestors: dict[tuple[str, ...], tuple[str, ...]] = {}
        touched = set(self.record.pages_written) | set(removed_all)
        for stem in sorted(touched):
            paths = stem_to_paths.get(stem) or old_stem_to_paths.get(stem) or []
            for path in paths:
                for k in range(1, len(path)):
                    anc = path[:k]
                    # 只保留在 new_tree 中仍存在的祖先节点，避免向已删除目录写孤儿总览
                    if T.node_at(new_tree, anc) is not None:
                        ancestors[anc] = anc
        # Deleted leaves/parents no longer exist in new_tree; refresh their surviving
        # ancestors via exact old-tree module paths (deleted_nodes stores full prefixes).
        for deleted_path in self.record.repair.get("deleted_nodes", []) if getattr(self.record, "repair", None) else []:
            dp = tuple(deleted_path)
            for k in range(1, len(dp)):
                if T.node_at(new_tree, dp[:k]) is not None:
                    ancestors[dp[:k]] = dp[:k]
        ordered = sorted(ancestors, key=lambda p: (-len(p), p))
        # 同层总览互不依赖（各读自己的直接子页），按层并发、层间串行：父层要读
        # 子层刚刷新的页。每层一个信号量，并发上限由 CODEWIKI_OVERVIEW_REFRESH_CONCURRENCY
        # 决定（默认 2，1–8 严格校验）。
        layers: list[list[tuple[str, ...]]] = []
        for anc in ordered:
            if layers and len(layers[-1][0]) == len(anc):
                layers[-1].append(anc)
            else:
                layers.append([anc])
        limit = _overview_refresh_concurrency()
        started = time.time()
        refreshed = 0
        for layer in layers:
            semaphore = asyncio.Semaphore(limit)

            async def _refresh_one(anc: tuple[str, ...]) -> bool:
                async with semaphore:
                    try:
                        await self.doc_generator.generate_parent_module_docs(
                            list(anc), self.docs_dir, force=True
                        )
                        return True
                    except Exception as e:  # noqa: BLE001 — keep old overview on failure
                        self.record.detector_notes.append(
                            f"overview refresh skipped for {'/'.join(anc)}: {type(e).__name__}: {e}"
                        )
                        logger.warning("Overview refresh failed for %s: %s", "/".join(anc), e)
                        return False

            # 与 stale_scan 同一纪律：先排干整层再重抛 BaseException（例如限流熔断
            # 穿透 generate_parent_module_docs），否则普通 gather 提前抛出会留下
            # 兄弟总览在 salvage 期间继续写盘。
            results = await asyncio.gather(
                *(_refresh_one(anc) for anc in layer), return_exceptions=True
            )
            for result in results:
                if isinstance(result, BaseException):
                    raise result
            refreshed += sum(1 for r in results if r is True)
        try:
            await self.doc_generator.generate_parent_module_docs(
                [], self.docs_dir, components=new_graph, force=True
            )
            refreshed += 1
        except Exception as e:  # noqa: BLE001
            self.record.detector_notes.append(
                f"overview refresh skipped for overview: {type(e).__name__}: {e}"
            )
            logger.warning("Repository overview refresh failed: %s", e)
        if refreshed:
            self.record.add_call(
                CallCost("overview_refresh", f"{refreshed} overviews", time.time() - started, None, None)
            )


class _WholeRepoReport:
    """Proxy so the leaf agent treats the whole-repo virtual leaf as the
    overview page with an empty module path."""

    def __init__(self, report: LeafReport, page: str) -> None:
        self._r = report
        self._page = page

    def __getattr__(self, item: str) -> Any:
        return getattr(self._r, item)

    @property
    def page(self) -> str:
        return self._page

    @property
    def leaf_path(self) -> tuple[str, ...]:
        return tuple()
