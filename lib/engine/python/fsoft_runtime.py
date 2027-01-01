"""增量适配层：冻结首轮执行计划 + 现场断点续跑（不还原目录、不重放 Step 0–4）。

职责划分：
1. **计划冻结（首轮/计划失效时）**：上游 `IncrementalUpdater._plan`（Step 0–4）算出的
   模块树 `new_tree`、叶子报告 `reports`、执行顺序 `order`、图 diff、重聚类删除清单
   一次性写进 `<docsDir>/dsh_leaf_plan.json`（原子写一次）。同时记录基线页面相对路径
   `base_pages` 与新图组件哈希 `graph_hash`。
2. **进度追加（叶子粒度）**：每完成一片无模型失败的叶子，往
   `<docsDir>/dsh_leaf_progress.jsonl` **追加一行** JSON（该叶子的账本 delta 与写删文件
   相对路径），避免旧版每次重写全量 `completed` 字典的 O(N²) IO。
3. **现场直跑（续跑 resume=True）**：
   - 校验 `dsh_leaf_plan.json` 存在、`graph_hash` 与本次新图一致；
   - 清理首轮遗留半成品页：只删「不在 `base_pages` 且不在已完成叶子写出文件集合里」的
     `.md` 文件（精确相对路径，不按文件名猜），保证未完成叶子的 `page_exists` 状态与
     首轮推进到当前进度时一致；
   - 回放已完成叶子的账本 delta 到 `updater.record`，把冻结计划直接传给
     `IncrementalUpdater._run(..., plan=plan, skip_pages=done_pages)` 执行 Step 5 剩余
     叶子与 Step 6 收尾——**不还原 `docsDir`、不重跑图 diff、不再调 RoutingAgent/重聚类
     LLM，也不会因现场页已写好而误报 `no_change` 或 `full_fallback`**。
   - 计划缺失/损坏或源码又发生变化（`graph_hash` 不同）：清掉断点走正常首轮。
"""
from __future__ import annotations

import copy
import shutil
import hashlib
import json
import logging
import os
import time
from pathlib import Path
from typing import Any

from codewiki.src.be.dependency_analyzer.models.core import Node
from codewiki.src.be.updater.orchestrator import IncrementalUpdater
from codewiki.src.config import MODULE_TREE_FILENAME
from codewiki.src.utils import file_manager
from tree_coverage import adopt_unowned_files

logger = logging.getLogger("codewiki.src.be")

ADAPTER_VERSION = 5
PLAN_FILENAME = "dsh_leaf_plan.json"
PROGRESS_FILENAME = "dsh_leaf_progress.jsonl"
_RECORD_LISTS = (
    "calls",
    "verdicts",
    "pages_written",
    "pages_removed",
    "write_set_violations",
    "detector_notes",
    "errors",
)


def plan_path(docs_dir: str | os.PathLike[str]) -> Path:
    return Path(docs_dir) / PLAN_FILENAME


def progress_path(docs_dir: str | os.PathLike[str]) -> Path:
    return Path(docs_dir) / PROGRESS_FILENAME


def base_snapshot_dir(docs_dir: str | os.PathLike[str]) -> Path:
    return Path(docs_dir).parent / (Path(docs_dir).name + ".dsh-leaf-base")


# 兼容外部查询入口：旧版 checkpoint_path 名字不再作为断点存储格式使用。
def clear_checkpoint(docs_dir: str | os.PathLike[str]) -> None:
    plan_path(docs_dir).unlink(missing_ok=True)
    progress_path(docs_dir).unlink(missing_ok=True)
    # 清掉旧版（version <= 4）遗留断点文件与基线页快照，避免占用空间与误读。
    (Path(docs_dir) / "dsh_leaf_checkpoint.json").unlink(missing_ok=True)
    snap = base_snapshot_dir(docs_dir)
    if snap.is_dir():
        shutil.rmtree(snap, ignore_errors=True)


def _atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    tmp = path.with_name(path.name + f".{os.getpid()}.{time.time_ns()}.tmp")
    with tmp.open("w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, sort_keys=True, default=str)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def _append_jsonl(path: Path, row: dict[str, Any]) -> None:
    with path.open("a", encoding="utf-8") as f:
        f.write(json.dumps(row, ensure_ascii=False, default=str) + "\n")
        f.flush()
        os.fsync(f.fileno())


def _list_md_files(docs_dir: str | os.PathLike[str]) -> list[str]:
    root = Path(docs_dir)
    out: list[str] = []
    if not root.is_dir():
        return out
    for p in root.rglob("*.md"):
        if p.is_file():
            out.append(p.relative_to(root).as_posix())
    return sorted(out)


def _merge_delta(record: Any, delta: dict[str, Any]) -> None:
    for name in _RECORD_LISTS:
        getattr(record, name).extend(copy.deepcopy(delta.get(name, [])))
    record.write_sets.update(copy.deepcopy(delta.get("write_sets", {})))


def _graph_fingerprint(new_graph: dict[str, Any]) -> str:
    """新图内容哈希：组件 id + source_code + depends_on。源码未再变动则哈希不变。"""
    h = hashlib.sha256()
    for cid in sorted(new_graph):
        node = new_graph[cid]
        src = getattr(node, "source_code", "") or ""
        deps = ",".join(sorted(getattr(node, "depends_on", None) or ()))
        h.update(f"{cid}\0{src}\0{deps}\n".encode("utf-8", "replace"))
    return h.hexdigest()


def install_incremental_adapters(resume: bool = False) -> None:
    """安装增量适配：所有增量轮冻结首轮计划；`resume=True` 时额外允许现场续跑。"""
    IncrementalUpdater._dsh_allow_resume_default = bool(resume)
    if getattr(IncrementalUpdater, "_dsh_plan_resume_installed", False):
        return

    orig_init = IncrementalUpdater.__init__

    def wrapped_init(self: Any, *args: Any, **kwargs: Any) -> None:
        orig_init(self, *args, **kwargs)
        self._dsh_resume = bool(resume)

    IncrementalUpdater.__init__ = wrapped_init

    orig_run = IncrementalUpdater.run

    async def wrapped_run(
        self: Any,
        old_graph_path: str | None,
        new_graph: dict[str, Node],
        leaf_nodes: list[str],
        revision: dict[str, Any],
    ) -> Any:
        docs_dir = str(self.docs_dir)
        rec = self.record
        allow_resume = resume or bool(self._dsh_resume)
        graph_hash = _graph_fingerprint(new_graph)

        plan: dict[str, Any] | None = None
        skip_pages: set[str] = set()

        if allow_resume:
            saved = _try_load_plan(docs_dir, graph_hash)
            if saved is not None:
                plan, skip_pages, base_pages = saved
                _restore_unfinished_base_pages(docs_dir, base_pages, skip_pages)
                _clean_half_written_pages(docs_dir, base_pages, skip_pages, progress_path(docs_dir))
                _replay_progress(rec, progress_path(docs_dir))
                logger.info(
                    "从冻结计划续跑：跳过 %d 个已完成叶子，剩余叶子直接按原 order 执行",
                    len(skip_pages),
                )
            else:
                clear_checkpoint(docs_dir)

        if plan is None:
            clear_checkpoint(docs_dir)
            planned = await self._plan(old_graph_path, new_graph, leaf_nodes)
            if "early_outcome" in planned:
                return planned["early_outcome"]
            plan = planned["plan"]
            tree = plan.get("new_tree")
            if isinstance(tree, dict) and tree:
                adopted = adopt_unowned_files(tree, new_graph, self.opts)
                if adopted:
                    rec.detector_notes.append(
                        f"补齐 {len(adopted)} 个未归属文件到已有叶子：{', '.join(adopted[:3])}"
                    )
            # 把本轮开始前的基线页快照到 docsDir 同级目录：续跑时只还原未完成叶子改过的基线页，
            # 已完成叶子的新页完全不动，也不用在 Node 侧整目录覆盖还原。
            base_pages = _snapshot_base_pages(docs_dir)
            _atomic_write_json(plan_path(docs_dir), {
                "version": ADAPTER_VERSION,
                "graph_hash": graph_hash,
                "base_pages": base_pages,
                "plan": plan,
            })

        try:
            record = await orig_run(
                self, old_graph_path, new_graph, leaf_nodes, revision,
                plan=plan, skip_pages=skip_pages,
            )
        except BaseException:
            raise

        clear_checkpoint(docs_dir)
        return record

    IncrementalUpdater.run = wrapped_run
    IncrementalUpdater._dsh_plan_resume_installed = True
    _install_progress_tap()


def _snapshot_base_pages(docs_dir: str) -> list[str]:
    """把 docsDir 当前所有 .md（即本轮基线页）复制到同级快照目录，返回相对路径列表。"""
    snap = base_snapshot_dir(docs_dir)
    if snap.is_dir():
        shutil.rmtree(snap, ignore_errors=True)
    pages = _list_md_files(docs_dir)
    for rel in pages:
        dst = snap / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(Path(docs_dir) / rel, dst)
    return pages


def _restore_unfinished_base_pages(docs_dir: str, base_pages: list[str], done_pages: set[str]) -> None:
    """把未完成的基线页从快照还原为中断前原文（已完成叶子的新页保持原样）。"""
    # 只还原不在已完成写出页里的基线页：已完成的 edit 叶子其页也算已完成，不还原。
    # 已完成页集合 = 断点进度里 pages_written 的页名 -> 由于 base_pages 是相对路径、page 是 stem，
    # 更精确的判据：若某页所在文件已被完成叶子写过，progress 行的 written_rel_paths / 已有页 mtime 会变。
    # 简化且可靠：通过回放 delta 里 pages_written 的 stem 建集合，再按 P.page_exists 找对应路径。
    done_written_stems = _done_written_stems(gp=progress_path(docs_dir))
    snap = base_snapshot_dir(docs_dir)
    if not snap.is_dir():
        return
    for rel in base_pages:
        if _stem_for_rel(docs_dir, rel) in done_written_stems:
            continue
        src = snap / rel
        if src.is_file():
            dst = Path(docs_dir) / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dst)


def _done_written_stems(gp: Path) -> set[str]:
    out: set[str] = set()
    if not gp.is_file():
        return out
    for line in gp.read_text(encoding="utf-8").splitlines():
        try:
            row = json.loads(line)
        except ValueError:
            continue
        delta = row.get("delta") or {}
        for stem in delta.get("pages_written") or []:
            out.add(str(stem))
    return out


def _stem_for_rel(docs_dir: str, rel: str) -> str:
    return Path(rel).stem


def _try_load_plan(
    docs_dir: str, graph_hash: str
) -> tuple[dict[str, Any], set[str], list[str]] | None:
    pp = plan_path(docs_dir)
    if not pp.is_file():
        return None
    try:
        raw = json.loads(pp.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        logger.warning("增量计划断点损坏，按正常首轮执行：%s", exc)
        return None
    if (
        raw.get("version") != ADAPTER_VERSION
        or raw.get("graph_hash") != graph_hash
        or not isinstance(raw.get("plan"), dict)
        or not isinstance(raw.get("base_pages"), list)
    ):
        logger.info("增量计划断点与当前源码图不匹配或版本不符，按正常首轮执行")
        return None

    done_pages: set[str] = set()
    seen_rows: set[str] = set()
    gp = progress_path(docs_dir)
    if gp.is_file():
        try:
            for line in gp.read_text(encoding="utf-8").splitlines():
                line = line.strip()
                if not line:
                    continue
                try:
                    row = json.loads(line)
                except ValueError:
                    continue  # 崩溃时最后一行可能截断，忽略残行
                page = str(row.get("page") or "")
                if not page or page in seen_rows:
                    continue
                seen_rows.add(page)
                done_pages.add(page)
        except OSError as exc:
            logger.warning("读取增量进度文件失败，忽略断点重跑：%s", exc)
            return None
    return raw["plan"], done_pages, list(raw["base_pages"])


def _replay_progress(record: Any, gp: Path) -> None:
    if not gp.is_file():
        return
    seen: set[str] = set()
    for line in gp.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            row = json.loads(line)
        except ValueError:
            continue
        page = str(row.get("page") or "")
        if not page or page in seen:
            continue
        seen.add(page)
        _merge_delta(record, row.get("delta") or {})


def _clean_half_written_pages(
    docs_dir: str, base_pages: list[str], done_pages: set[str], gp: Path
) -> None:
    """删除首轮未完成的叶子写了一半的新建页。

    保留：基线原有页 + 已完成叶子写出的页。删除后，未完成 `create` 叶子看到的仍是
    `page_exists=False`（与首轮一致），未完成 `edit` 叶子对应页面仍在基线页集合里。
    """
    keep = set(base_pages)
    if gp.is_file():
        for line in gp.read_text(encoding="utf-8").splitlines():
            try:
                row = json.loads(line)
            except ValueError:
                continue
            if str(row.get("page") or "") not in done_pages:
                continue
            for rel in row.get("written_rel_paths") or []:
                keep.add(str(rel).replace("\\", "/"))
    for rel in _list_md_files(docs_dir):
        if rel not in keep:
            try:
                (Path(docs_dir) / rel).unlink(missing_ok=True)
            except OSError:
                pass


# ── 叶子进度采集：通过轻量包装 LeafAgentRunner.run 记录单叶 delta，不决定跳过 ──
# 注意：跳过由上游 IncrementalUpdater._execute_plan(skip_pages=...) 负责，这里只负责记账落盘。

def _install_progress_tap() -> None:
    from codewiki.src.be.updater.leaf_agent import LeafAgentRunner

    if getattr(LeafAgentRunner, "_dsh_progress_tap_installed", False):
        return
    orig_leaf_run = LeafAgentRunner.run

    async def tapped_run(self: Any, report: Any, write_roles: dict[str, list[str]], component_ids: list[str]) -> None:
        docs_dir = str(self.docs_dir)
        # 非适配层场景（未冻结计划）不记账，避免往无关目录写文件。
        if not plan_path(docs_dir).is_file():
            return await orig_leaf_run(self, report, write_roles, component_ids)

        before_lists = {name: len(getattr(self.record, name)) for name in _RECORD_LISTS}
        prev_ws = copy.deepcopy(self.record.write_sets)
        before_md = set(_list_md_files(docs_dir))

        await orig_leaf_run(self, report, write_roles, component_ids)

        delta = {name: copy.deepcopy(getattr(self.record, name)[before_lists[name]:]) for name in _RECORD_LISTS}
        has_error = any(
            (c.get("error") if isinstance(c, dict) else getattr(c, "error", None))
            for c in delta["calls"]
        )
        if has_error:
            logger.warning("叶子 %s 本次执行包含模型失败调用，不记入断点进度", report.page)
            return

        delta["write_sets"] = {
            k: copy.deepcopy(v) for k, v in self.record.write_sets.items()
            if k not in prev_ws or prev_ws[k] != v
        }
        after_md = set(_list_md_files(docs_dir))
        written_rel = sorted(after_md - before_md)
        # edit 模式就地修改的基线页即使已在 before_md 里，也在 keep 集合（base_pages）中，无需重复记录。
        _append_jsonl(progress_path(docs_dir), {
            "page": str(report.page),
            "delta": delta,
            "written_rel_paths": written_rel,
        })

    LeafAgentRunner.run = tapped_run
    LeafAgentRunner._dsh_progress_tap_installed = True
