"""FSoft 增量 Step 5 的串行执行与叶子级断点续跑。

叶子调度完全沿用上游 `IncrementalUpdater._run` 的原生串行方式：直接在 `docs_dir` 上
按拓扑顺序逐个跑 `LeafAgentRunner`（不建隔离工作副本、不并行、不做合并与撞车重跑）。

这里只在上游串行循环外面包一层叶子级断点：每个叶子跑完后立即落盘
`dsh_leaf_checkpoint.json`（记录已完成叶子的页面清单和产出增量），宿主重启接管时
跳过已完成叶子继续往下跑。断点版本或签名不匹配时**绝不删除 docs_dir**，只清空断点
重新按上游流程执行（已写出的页面文件原样保留，上游按幂等判断跳过或更新）。
"""
from __future__ import annotations

import copy
import hashlib
import inspect
import json
import logging
import os
import textwrap
import time
from pathlib import Path
from typing import Any

from codewiki.src.be.updater import pages as P
from codewiki.src.be.updater import tree as T
from codewiki.src.be.updater.change_report import active_set, order_active
from codewiki.src.be.updater.leaf_agent import LeafAgentRunner
from codewiki.src.be.updater.orchestrator import IncrementalUpdater, _WholeRepoReport
from codewiki.src.be.updater.record import UpdateRecord
from codewiki.src.be.updater.reference_index import inverse
from codewiki.src.config import MODULE_TREE_FILENAME
from codewiki.src.utils import file_manager
from tree_coverage import adopt_unowned_files

__all__ = [
    "ADAPTER_VERSION",
    "CHECKPOINT_FILENAME",
    "checkpoint_path",
    "clear_checkpoint",
    "install_incremental_runtime",
    "run_leaf_agents",
    "run_leaf_order",
    "write_checkpoint",
]

logger = logging.getLogger(__name__)

ADAPTER_VERSION = 3
CHECKPOINT_FILENAME = "dsh_leaf_checkpoint.json"
_STEP5_START = "    # ---- Step 5: sequential leaf agents\n"
_STEP5_END = "    # ---- Step 6.1: generate any page still missing"
_RECORD_LISTS = (
    "calls",
    "verdicts",
    "pages_written",
    "pages_removed",
    "write_set_violations",
    "detector_notes",
    "errors",
)


def checkpoint_path(docs_dir: str | os.PathLike[str]) -> Path:
    return Path(docs_dir) / CHECKPOINT_FILENAME


def write_checkpoint(docs_dir: str | os.PathLike[str], signature: str, completed: dict[str, Any]) -> None:
    target = checkpoint_path(docs_dir)
    payload = {"version": ADAPTER_VERSION, "signature": signature, "completed": completed}
    tmp = target.with_name(target.name + f".{os.getpid()}.{time.time_ns()}.tmp")
    with tmp.open("w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, sort_keys=True, default=str)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, target)


def clear_checkpoint(docs_dir: str | os.PathLike[str]) -> None:
    checkpoint_path(docs_dir).unlink(missing_ok=True)


def _canonical(value: Any) -> Any:
    if hasattr(value, "model_dump"):
        return _canonical(value.model_dump(mode="json"))
    if isinstance(value, dict):
        return {str(k): _canonical(v) for k, v in sorted(value.items(), key=lambda item: str(item[0]))}
    if isinstance(value, (set, frozenset)):
        return sorted((_canonical(v) for v in value), key=lambda v: json.dumps(v, sort_keys=True, default=str))
    if isinstance(value, (list, tuple)):
        return [_canonical(v) for v in value]
    return value


def _signature(updater: IncrementalUpdater, order: list[tuple[str, ...]], new_tree: dict[str, Any], new_graph: dict[str, Any]) -> str:
    options = copy.deepcopy(updater.opts.to_dict())
    extra = options.get("extra", {})
    for k in ("resume", "resumeBaselineDocsDir"):
        extra.pop(k, None)
    material = {
        "adapter": ADAPTER_VERSION,
        "revision": updater.record.revision,
        "options": options,
        "tree": new_tree,
        "graph": new_graph,
        "order": order,
    }
    encoded = json.dumps(_canonical(material), ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def _delta(record: UpdateRecord) -> dict[str, Any]:
    result = {name: copy.deepcopy(getattr(record, name)) for name in _RECORD_LISTS}
    result["write_sets"] = copy.deepcopy(record.write_sets)
    return result


def _merge_delta(record: UpdateRecord, delta: dict[str, Any]) -> None:
    for name in _RECORD_LISTS:
        getattr(record, name).extend(copy.deepcopy(delta.get(name, [])))
    record.write_sets.update(copy.deepcopy(delta.get("write_sets", {})))


def _load_completed(updater: IncrementalUpdater, signature: str) -> dict[str, Any]:
    if not updater.opts.extra.get("resume"):
        return {}
    path = checkpoint_path(updater.docs_dir)
    if not path.exists():
        return {}
    try:
        with path.open(encoding="utf-8") as f:
            saved = json.load(f)
    except (OSError, ValueError) as exc:
        logger.warning("增量断点文件损坏，忽略断点继续执行（不删除已写页面）：%s", exc)
        clear_checkpoint(updater.docs_dir)
        return {}
    if saved.get("version") != ADAPTER_VERSION or saved.get("signature") != signature:
        logger.warning("增量断点签名或版本已变化，重跑剩余叶子（保留 docsDir 已有页面，不清空重跑）")
        return {}
    completed = saved.get("completed") or {}
    for key in sorted(completed, key=int):
        _merge_delta(updater.record, completed[key])
    logger.info("从增量断点恢复 %d 个已完成叶子", len(completed))
    return completed


async def run_leaf_order(
    updater: IncrementalUpdater,
    order: list[tuple[str, ...]],
    reports: dict[tuple[str, Any], Any],
    new_tree: dict[str, Any],
    new_graph: dict[str, Any],
    leaf_nodes: list[str],
    ref_index: dict[str, Any] | None = None,
    diff: Any = None,
) -> None:
    """按上游顺序在 updater.docs_dir 上串行执行叶子，支持断点跳过已完成项。"""
    rec = updater.record
    dep = T.leaf_dependents(new_tree, new_graph)
    inv = inverse(ref_index or {})
    rec.active = [
        {"leaf": "/".join(p), "page": reports[p].page, "mode": reports[p].mode, "order": i}
        for i, p in enumerate(order)
    ]
    signature = _signature(updater, order, new_tree, new_graph)
    completed = _load_completed(updater, signature)
    total_leaves = len(order)
    # 走 codewiki.src.be logger：entry.py 的进度探针只挂在这个命名空间上。
    progress_logger = logging.getLogger("codewiki.src.be")
    written_stems = {stem for st in rec.pages_written for stem in [st]}
    progress_logger.info(
        "DSH leaf progress: %d/%d (running) pages=%d",
        len(completed), total_leaves, len(written_stems),
    )

    runner = LeafAgentRunner(
        updater.config,
        updater.backend,
        updater.docs_dir,
        new_graph,
        new_tree,
        diff if diff is not None else getattr(updater, "_dsh_graph_diff", None),
        updater.opts,
        rec,
    )
    for index, path in enumerate(order):
        key = str(index)
        if key in completed:
            continue
        report = reports[path]
        roles = updater._write_roles(report, new_tree, dep, inv)
        info = T.node_at(new_tree, path) or {}
        component_ids = [c for c in T.components_of(info) if c in new_graph]
        if updater.whole_repo:
            component_ids = [c for c in leaf_nodes if c in new_graph]
        report.leaf_path = tuple(path)
        target = _WholeRepoReport(report, P.OVERVIEW_STEM) if updater.whole_repo else report
        progress_logger.info("Updating leaf %s (mode=%s, write set=%s)", "/".join(path), report.mode, sorted(roles))
        before_pages = set(rec.pages_written)
        before_lists = {name: len(getattr(rec, name)) for name in _RECORD_LISTS}
        prev_ws = copy.deepcopy(rec.write_sets)
        try:
            await runner.run(target, roles, component_ids)
        except Exception as exc:  # noqa: BLE001 — 上游同样单叶失败不中断整轮
            rec.errors.append(f"leaf {'/'.join(path)}: {type(exc).__name__}: {exc}")
            logger.error("Leaf %s failed: %s", "/".join(path), exc)
        new_pages = [st for st in rec.pages_written if st not in before_pages]
        written_stems.update(rec.pages_written)
        # 只把本叶新增的记账增量存进断点，恢复时按序回放即可精确重建 rec。
        delta = {name: copy.deepcopy(getattr(rec, name)[before_lists[name]:]) for name in _RECORD_LISTS}
        delta["write_sets"] = {
            k: copy.deepcopy(v) for k, v in rec.write_sets.items()
            if k not in prev_ws or prev_ws[k] != v
        }
        completed[key] = delta
        write_checkpoint(updater.docs_dir, signature, completed)
        progress_logger.info(
            "DSH leaf progress: %d/%d (merged) pages=%d",
            len(completed), total_leaves, len(written_stems),
        )
        logger.debug("leaf %s produced %d pages", "/".join(path), len(new_pages))
    clear_checkpoint(updater.docs_dir)


async def run_leaf_agents(updater, reports, new_tree, new_graph, leaf_nodes, ref_index) -> None:
    active = active_set(reports)
    order = order_active(active, new_tree, new_graph)
    if updater.whole_repo and len(order) > 1:
        overview_path = (P.OVERVIEW_STEM,)
        order = [overview_path if overview_path in reports else order[0]]
        updater.record.detector_notes.append(
            f"whole-repository mode: {len(active)} active units collapsed into one overview run"
        )
    adopt_tree_coverage(updater, new_tree, new_graph)
    await run_leaf_order(updater, order, reports, new_tree, new_graph, leaf_nodes, ref_index)


def adopt_tree_coverage(updater, new_tree: dict[str, Any], new_graph: dict[str, Any]) -> None:
    """把树里从未收录的文件补挂到已有叶子，避免上游 Step 6.1 的覆盖校验永远失败。"""
    if updater.whole_repo:
        return
    path = os.path.join(updater.docs_dir, MODULE_TREE_FILENAME)
    try:
        tree = file_manager.load_json(path) or {}
        adopted = adopt_unowned_files(tree, new_graph, updater.opts)
        if adopted:
            file_manager.save_json(tree, path)
    except Exception as exc:  # noqa: BLE001 — 补挂失败不能让整轮增量崩掉
        updater.record.detector_notes.append(f"文件归属补齐失败：{type(exc).__name__}: {exc}")
        logger.warning("dsh: 文件归属补齐失败：%s", exc)
        return
    if adopted:
        updater.record.detector_notes.append(
            f"补齐 {len(adopted)} 个未归属文件到已有叶子：{', '.join(adopted[:3])}"
            + ("…" if len(adopted) > 3 else "")
        )


def install_incremental_runtime() -> None:
    """只替换上游 Step 5 的循环体为带断点的串行循环；其余增量主流程仍执行上游原文。"""
    current = IncrementalUpdater._run
    if getattr(current, "__dsh_runtime__", False):
        return
    source = textwrap.dedent(inspect.getsource(current))
    start = source.find(_STEP5_START)
    end = source.find(_STEP5_END, start + len(_STEP5_START))
    if start < 0 or end < 0:
        raise RuntimeError("FSoft IncrementalUpdater Step 5 源码锚点不匹配，拒绝安装运行时适配")
    replacement = (
        "    # ---- Step 5: sequential leaf agents with checkpoint resume (no isolation/parallel)\n"
        "    self._dsh_graph_diff = diff\n"
        "    await _dsh_run_leaf_agents(self, reports, new_tree, new_graph, leaf_nodes, ref_index)\n\n"
    )
    transformed = source[:start] + replacement + source[end:]
    namespace = dict(vars(__import__(IncrementalUpdater.__module__, fromlist=["*"])))
    namespace["_dsh_run_leaf_agents"] = run_leaf_agents
    exec(compile(transformed, inspect.getsourcefile(current) or "<fsoft-runtime>", "exec"), namespace)
    replacement_fn = namespace["_run"]
    replacement_fn.__dsh_runtime__ = True
    IncrementalUpdater._run = replacement_fn
