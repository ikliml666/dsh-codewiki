"""FSoft 增量 Step 5 的受控并行与叶子级断点。

上游把所有叶子放在一个 docsDir 里串行执行。这里给每个叶子独立的工作副本，
并行完成模型调用，再按原顺序合并真实页面变化；同一页被多个叶子修改时，
后序叶子在已经合并的现场串行重跑。这样既保留串行语义，也不必把保守写集里
共同出现的 overview 当成全局串行锁。

只替换 IncrementalUpdater._run 的 Step 5。上游源码锚点变化时安装直接失败，
不会静默退回另一套算法。
"""
from __future__ import annotations

import asyncio
import copy
import hashlib
import inspect
import json
import logging
import os
import shutil
import tempfile
import threading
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
from full_parallel_runtime import write_tree_exclusive
from tree_coverage import adopt_unowned_files, file_owner

__all__ = [
    "ADAPTER_VERSION",
    "CHECKPOINT_FILENAME",
    "adopt_unowned_files",
    "adopt_tree_coverage",
    "checkpoint_path",
    "clear_checkpoint",
    "file_owner",
    "install_incremental_runtime",
    "run_leaf_agents",
    "run_leaf_order",
    "write_checkpoint",
]

logger = logging.getLogger(__name__)

ADAPTER_VERSION = 2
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


def _snapshot_dir(docs_dir: str | os.PathLike[str]) -> Path:
    # 放在 docsDir 同级目录，避免被引擎扫描或被 _sync_snapshot 自身 rglob 进去。
    return Path(docs_dir).parent / (Path(docs_dir).name + ".leaf-snapshot")


def _sync_snapshot(docs_dir: str, snapshot: Path) -> None:
    snapshot.mkdir(parents=True, exist_ok=True)
    # 只同步 markdown 页面（其余 module_tree / 状态文件由批次合并同步写入）
    for item in Path(docs_dir).rglob("*"):
        if item.is_file():
            rel = item.relative_to(docs_dir)
            dst = snapshot / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(item, dst)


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
    # resume / resumeBaselineDocsDir / moduleConcurrency 只是调度参数：
    # 若算进签名，第 1 次运行(resume=false)与重跑接管(resume=true)的签名必然不同，
    # 导致每次重启接管都判为「签名变化」、恢复基线并从头重跑全部叶子。
    for k in ("resume", "resumeBaselineDocsDir", "moduleConcurrency"):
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
    with path.open(encoding="utf-8") as f:
        saved = json.load(f)
    if saved.get("version") != ADAPTER_VERSION or saved.get("signature") != signature:
        baseline = updater.opts.extra.get("resumeBaselineDocsDir")
        if not baseline or not Path(baseline).is_dir():
            raise RuntimeError("增量断点签名已变化，且没有可恢复的受管基线，拒绝混用旧现场")
        retained = path.read_bytes()
        shutil.rmtree(updater.docs_dir)
        shutil.copytree(baseline, updater.docs_dir)
        path.write_bytes(retained)
        logger.warning("增量断点签名已变化，已恢复受管基线并重跑全部叶子：%s", path)
        return {}
    completed = saved["completed"]
    snapshot = _snapshot_dir(updater.docs_dir)
    if snapshot.is_dir():
        # 上一批合并回 docsDir 的页面正文必须一并恢复：
        # 外层在 resume 时已用受管基线覆盖了 docsDir，只恢复记账 delta 会把已完成页内容丢掉。
        for item in snapshot.rglob("*"):
            if item.is_file():
                rel = item.relative_to(snapshot)
                dst = Path(updater.docs_dir) / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(item, dst)
    for key in sorted(completed, key=int):
        _merge_delta(updater.record, completed[key])
    logger.info("从增量断点恢复 %d 个已完成叶子", len(completed))
    return completed


def _page_changes(before: dict[str, str], workspace: str) -> set[str]:
    return P.changed_pages(before, P.page_hashes(workspace))


def _apply_page(docs_dir: str, workspace: str, stem: str) -> None:
    source = Path(P.page_path(workspace, stem))
    if not source.exists():
        P.remove_page(docs_dir, stem)
        return
    target = Path(P.page_path(docs_dir, stem))
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, target)


async def run_leaf_order(
    updater: IncrementalUpdater,
    order: list[tuple[str, ...]],
    reports: dict[tuple[str, Any], Any],
    new_tree: dict[str, Any],
    new_graph: dict[str, Any],
    leaf_nodes: list[str],
    ref_index: dict[str, Any] | None = None,
) -> None:
    """执行已排序的叶子；这是适配器与测试共用的公开 seam。"""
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
    # 走 codewiki.src.be logger：entry.py 的进度探针只挂在这个命名空间上，
    # 而 fsoft_runtime 自身 logger 不在其下，探针收不到 Updating leaf。
    progress_logger = logging.getLogger("codewiki.src.be")
    live_lock = threading.Lock()
    live_stems = set()
    for delta in completed.values():
        live_stems.update(delta.get("pages_written", []))
    finished_so_far = [len(completed)]

    def _record_live_pages(page_stems):
        # 叶子一旦在隔离工作区写完就立即计入已写页数，不等整批合并落盘：
        # 否则同批有 1 个大叶子跑十几分钟时，已完成叶子的文章也一直显示 0 篇。
        with live_lock:
            live_stems.update(page_stems)
            finished_so_far[0] += 1
            done_pages = len(live_stems)
            done_leaves = finished_so_far[0]
        progress_logger.info(
            "DSH leaf finished pages=%d leaves=%d/%d",
            done_pages, done_leaves, total_leaves,
        )
        return done_pages

    def _pages_written_count():
        with live_lock:
            return len(live_stems)

    progress_logger.info("DSH leaf progress: %d/%d (running) pages=%d", len(completed), total_leaves, _pages_written_count())
    limit = max(1, min(int(updater.opts.extra.get("moduleConcurrency", 1)), 8))

    tasks = []
    for index, path in enumerate(order):
        report = reports[path]
        roles = updater._write_roles(report, new_tree, dep, inv)
        info = T.node_at(new_tree, path) or {}
        component_ids = [c for c in T.components_of(info) if c in new_graph]
        if updater.whole_repo:
            component_ids = [c for c in leaf_nodes if c in new_graph]
        report.leaf_path = tuple(path)
        tasks.append((index, path, report, roles, component_ids))

    async def isolated(task):
        index, path, report, roles, component_ids = task
        workspace = os.path.join(workspaces, str(index))
        shutil.copytree(
            updater.docs_dir,
            workspace,
            ignore=shutil.ignore_patterns(CHECKPOINT_FILENAME, CHECKPOINT_FILENAME + ".*"),
        )
        workspace_baseline = P.page_hashes(workspace)
        config = copy.copy(updater.config)
        config.docs_dir = workspace
        task_record = UpdateRecord(options=rec.options, revision=rec.revision)
        task_tree = copy.deepcopy(new_tree)
        runner = LeafAgentRunner(
            config, updater.backend, workspace, new_graph, task_tree,
            getattr(updater, "_dsh_graph_diff", None), updater.opts, task_record,
        )
        target = _WholeRepoReport(report, P.OVERVIEW_STEM) if updater.whole_repo else report
        progress_logger.info("Updating leaf %s (mode=%s, write set=%s)", "/".join(path), report.mode, sorted(roles))
        try:
            await runner.run(target, roles, component_ids)
        except Exception as exc:
            task_record.errors.append(f"leaf {'/'.join(path)}: {type(exc).__name__}: {exc}")
            logger.error("Leaf %s failed: %s", "/".join(path), exc)
        changes = _page_changes(workspace_baseline, workspace)
        _record_live_pages(task_record.pages_written)
        return task, workspace, task_record, changes, task_tree != new_tree

    workspaces = tempfile.mkdtemp(prefix="dsh-codewiki-leaves-", dir=os.path.dirname(updater.docs_dir))
    try:
        for start in range(0, len(tasks), limit):
            batch = tasks[start:start + limit]
            pending = [t for t in batch if str(t[0]) not in completed]
            outcomes = await asyncio.gather(*(isolated(t) for t in pending)) if pending else []
            by_index = {t[0]: outcome for t, outcome in zip(pending, outcomes)}
            claimed: set[str] = set()
            for task in batch:
                index, path, report, roles, component_ids = task
                key = str(index)
                if key in completed:
                    claimed.update(completed[key].get("pages_written", []))
                    claimed.update(completed[key].get("pages_removed", []))
                    continue
                _, workspace, task_record, changes, tree_changed = by_index[index]
                # 只串行重跑真正撞车的页面：未冲突页面直接合入正式目录保留，
                # 不再因 1 篇撞车把整片 20+ 篇隔离成果全部作废重跑（真机一次重跑烧上百次请求）。
                clash = set() if tree_changed else (set(changes) & claimed)
                safe = set(changes) - clash
                for stem in sorted(safe):
                    _apply_page(updater.docs_dir, workspace, stem)
                kept = _delta(task_record)
                kept["pages_written"] = [st for st in task_record.pages_written if st in safe]
                kept["pages_removed"] = [st for st in task_record.pages_removed if st in safe]
                kept["verdicts"] = [
                    v for v in task_record.verdicts
                    if (getattr(v, 'page', None) or (v.get('page') if isinstance(v, dict) else None)) in safe
                ]
                if tree_changed or clash:
                    before = {name: len(getattr(rec, name)) for name in _RECORD_LISTS}
                    prev_ws = copy.deepcopy(rec.write_sets.get(report.page))
                    runner = LeafAgentRunner(
                        updater.config, updater.backend, updater.docs_dir, new_graph, new_tree,
                        getattr(updater, "_dsh_graph_diff", None), updater.opts, rec,
                    )
                    target = _WholeRepoReport(report, P.OVERVIEW_STEM) if updater.whole_repo else report
                    rerun_roles = roles if tree_changed else {st: r for st, r in roles.items() if st in clash}
                    try:
                        await runner.run(target, rerun_roles, component_ids)
                    except Exception as exc:
                        rec.errors.append(f"leaf {'/'.join(path)}: {type(exc).__name__}: {exc}")
                        logger.error("Leaf %s failed: %s", "/".join(path), exc)
                    _record_live_pages(rec.pages_written[before['pages_written']:])
                    serial_rec = UpdateRecord(options=rec.options, revision=rec.revision)
                    for name in _RECORD_LISTS:
                        setattr(serial_rec, name, copy.deepcopy(getattr(rec, name)[before[name]:]))
                    serial_rec.write_sets = (
                        {report.page: copy.deepcopy(rec.write_sets[report.page])}
                        if report.page in rec.write_sets else {}
                    )
                    # 回退串行临时写入 rec 的切片，下面统一一次 _merge_delta 合入，保证 completed 与 rec 不重复
                    for name in _RECORD_LISTS:
                        del getattr(rec, name)[before[name]:]
                    if prev_ws is None:
                        rec.write_sets.pop(report.page, None)
                    else:
                        rec.write_sets[report.page] = prev_ws
                    kept["detector_notes"].append(
                        f"[{report.page}] partial isolated merge: kept {len(safe)} pages, reran conflicting pages serially"
                    )
                    for name in _RECORD_LISTS:
                        kept[name].extend(serial_rec.__dict__[name])
                    kept["write_sets"].update(serial_rec.write_sets)
                _merge_delta(rec, kept)
                completed[key] = copy.deepcopy(kept)
                claimed.update(changes)
                write_checkpoint(updater.docs_dir, signature, completed)
                _sync_snapshot(updater.docs_dir, _snapshot_dir(updater.docs_dir))
            progress_logger.info("DSH leaf progress: %d/%d (merged) pages=%d", len(completed), total_leaves, _pages_written_count())
        clear_checkpoint(updater.docs_dir)
    finally:
        shutil.rmtree(workspaces, ignore_errors=True)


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
    """把树里从未收录的文件补挂到已有叶子，避免 Step 6.1 的覆盖校验永远失败。

    Step 2 的 repair 只处理本轮 diff.added；历史遗留文件不会自己回到树里，而
    上游 Step 6.1 每次都要按全量组件校验叶子归属。这里补挂不改变任何已写页面，
    只把缺失文件里的组件按上游规则挂到最近的叶子。
    """
    if updater.whole_repo:
        return
    path = os.path.join(updater.docs_dir, MODULE_TREE_FILENAME)
    try:
        # 必须基于磁盘最新树（而不是 Step 4 的 new_tree 快照）做补挂：
        # ①盘上可能已被本仓库历史轮次写下更多节点，用快照会丢掉它们；
        # ②补挂结果要覆盖写，不能走 _merge_tree——旧值是新值的真子集，
        #   合并会被叶子判据当成「两个分支分给不同组件」而抛错。
        adopted: list[str] = []

        def mutate(tree: dict[str, Any]) -> dict[str, Any]:
            adopted.extend(adopt_unowned_files(tree, new_graph, updater.opts))
            return tree

        write_tree_exclusive(path, mutate)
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
    """只替换上游 Step 5；其余增量主流程仍执行上游原文。"""
    current = IncrementalUpdater._run
    if getattr(current, "__dsh_runtime__", False):
        return
    source = textwrap.dedent(inspect.getsource(current))
    start = source.find(_STEP5_START)
    end = source.find(_STEP5_END, start + len(_STEP5_START))
    if start < 0 or end < 0:
        raise RuntimeError("FSoft IncrementalUpdater Step 5 源码锚点不匹配，拒绝安装运行时适配")
    replacement = (
        "    # ---- Step 5: isolated parallel leaf agents with resume\n"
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
