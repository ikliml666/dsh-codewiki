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


_ALLOW_RESUME = False


def install_incremental_adapters(resume: bool = False) -> None:
    """安装增量适配：所有增量轮冻结首轮计划；`resume=True` 时额外允许现场续跑。

    resume 开关存模块级状态，重复调用会更新它，不受首次 monkeypatch 闭包影响。
    """
    global _ALLOW_RESUME
    _ALLOW_RESUME = bool(resume)
    if getattr(IncrementalUpdater, "_dsh_plan_resume_installed", False):
        return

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
        graph_hash = _graph_fingerprint(new_graph)
        plan: dict[str, Any] | None = None
        skip_pages: set[str] = set()

        effective_old_graph_path = old_graph_path
        if _ALLOW_RESUME:
            saved = _try_load_plan(docs_dir, graph_hash)
            if saved is not None:
                plan, skip_pages, base_pages = saved
                _restore_resume_scene(docs_dir, base_pages, progress_path(docs_dir))
                effective_old_graph_path = _restore_prev_graph_from_snapshot(docs_dir, old_graph_path) or old_graph_path
                _replay_progress(rec, progress_path(docs_dir))
                logger.info(
                    "从冻结计划续跑：跳过 %d 个已完成叶子，剩余叶子直接按原 order 执行",
                    len(skip_pages),
                )
            else:
                # Node 在现场续跑时不做基线水合：若计划因源码图变化或损坏失效，
                # 先把 docsDir 的 .md 恢复到基线快照，避免半成品现场污染新一轮 _plan。
                _reset_to_base_snapshot(docs_dir)
                effective_old_graph_path = _restore_prev_graph_from_snapshot(docs_dir, old_graph_path) or old_graph_path
                clear_checkpoint(docs_dir)

        if plan is None:
            clear_checkpoint(docs_dir)
            # 必须在 _plan 之前拍基线快照：_plan 内部 Step 4 就会覆写 module_tree.json / 引用索引等状态文件。
            base_pages = _snapshot_base_pages(docs_dir)
            planned = await self._plan(effective_old_graph_path, new_graph, leaf_nodes)
            if "early_outcome" in planned:
                clear_checkpoint(docs_dir)
                return planned["early_outcome"]
            plan = planned["plan"]
            tree = plan.get("new_tree")
            if isinstance(tree, dict) and tree:
                adopted = adopt_unowned_files(tree, new_graph, self.opts)
                if adopted:
                    rec.detector_notes.append(
                        f"补齐 {len(adopted)} 个未归属文件到已有叶子：{', '.join(adopted[:3])}"
                    )
            _atomic_write_json(plan_path(docs_dir), {
                "version": ADAPTER_VERSION,
                "graph_hash": graph_hash,
                "base_pages": base_pages,
                "plan": plan,
            })

        record = await orig_run(
            self, effective_old_graph_path, new_graph, leaf_nodes, revision,
            plan=plan, skip_pages=skip_pages,
        )
        clear_checkpoint(docs_dir)
        return record

    IncrementalUpdater.run = wrapped_run
    IncrementalUpdater._dsh_plan_resume_installed = True
    _install_progress_tap()


def _md_hashes(root: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    if not root.is_dir():
        return out
    for p in root.rglob("*.md"):
        if p.is_file():
            rel = p.relative_to(root).as_posix()
            try:
                out[rel] = hashlib.sha1(p.read_bytes()).hexdigest()
            except OSError:
                continue
    return out


def _snapshot_base_pages(docs_dir: str) -> list[str]:
    """把 docsDir 当前所有 .md（即本轮基线页）复制到同级快照目录，返回相对路径列表。"""
    snap = base_snapshot_dir(docs_dir)
    if snap.is_dir():
        shutil.rmtree(snap, ignore_errors=True)
    root = Path(docs_dir)
    hashes = _md_hashes(root)
    extra = ["module_tree.json", "metadata.json", "temp/reference_index.json", "temp/artifact_index.json"]
    gdir = root / "temp" / "dependency_graphs"
    if gdir.is_dir():
        extra.extend(f"temp/dependency_graphs/{p.name}" for p in sorted(gdir.glob("*.json")) if p.is_file())
    for rel in sorted(list(hashes) + extra):
        if (root / rel).is_file():
            dst = snap / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(root / rel, dst)
    return sorted(hashes)


def _restore_resume_scene(docs_dir: str, base_pages: list[str], gp: Path) -> None:
    """把 docsDir 恢复到「只有已完成叶子已生效」的现场（按精确相对路径，跨目录同名不误伤）。

    - 未完成叶子改过的基线页：从快照恢复原文；未动过的基线页保持原样；被未完成叶子删掉的恢复回来。
    - 已完成叶子删除的基线页（在 removed_rel 并集里）：保持删除，绝不从快照复活。
    - 已完成叶子新建/修改的页：保留当前 docsDir 中的成果。
    - 其余非基线页（未完成叶子写了一半的新页）：删除。
    """
    done_changed, done_removed = _done_rel_sets(gp)
    snap = base_snapshot_dir(docs_dir)
    root = Path(docs_dir)
    for rel in base_pages:
        dst = root / rel
        if rel in done_removed:
            dst.unlink(missing_ok=True)
        elif rel not in done_changed and (snap / rel).is_file():
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(snap / rel, dst)
    keep = set(base_pages) | done_changed
    for rel in _md_hashes(root):
        if rel not in keep:
            (root / rel).unlink(missing_ok=True)


def _reset_to_base_snapshot(docs_dir: str) -> None:
    """计划失效放弃续跑时：把 docsDir 非断点文件清空并从基线快照完整还原（含 module_tree 与旧依赖图）。"""
    root = Path(docs_dir)
    keep_names = {"dsh_leaf_plan.json", "dsh_leaf_progress.jsonl", "trace.jsonl"}
    for p in root.rglob("*"):
        if not p.is_file() or p.name in keep_names:
            continue
        p.unlink(missing_ok=True)
    snap = base_snapshot_dir(docs_dir)
    if not snap.is_dir():
        return
    for src in snap.rglob("*"):
        if src.is_file():
            rel = src.relative_to(snap)
            dst = root / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dst)


def _restore_prev_graph_from_snapshot(docs_dir: str, old_graph_path: str | None) -> str | None:
    """重放续跑时外层 snapshot_old_graph 已把上轮半成品图复制成 *.prev.json；
    用快照里的基线依赖图覆盖 *.prev.json，保证续跑剩余叶子的 diff 与 stale scan 对的是真基线。"""
    if not old_graph_path:
        return None
    snap_gdir = base_snapshot_dir(docs_dir) / "temp" / "dependency_graphs"
    if not snap_gdir.is_dir():
        return None
    candidates = sorted(snap_gdir.glob("*.json"))
    if not candidates:
        return None
    dst = Path(old_graph_path)
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(candidates[0], dst)
    return old_graph_path


def _done_rel_sets(gp: Path) -> tuple[set[str], set[str]]:
    changed: set[str] = set()
    removed: set[str] = set()
    seen: set[str] = set()
    if not gp.is_file():
        return changed, removed
    for line in gp.read_text(encoding="utf-8").splitlines():
        try:
            row = json.loads(line)
        except ValueError:
            continue
        key = str(row.get("key") or "")
        if not key or key in seen:
            continue
        seen.add(key)
        changed.update(str(x).replace("\\", "/") for x in (row.get("changed_rel") or []))
        removed.update(str(x).replace("\\", "/") for x in (row.get("removed_rel") or []))
    return changed, removed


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
        or not base_snapshot_dir(docs_dir).is_dir()
    ):
        logger.info("增量计划断点与当前源码图不匹配或快照缺失，按正常首轮执行")
        return None

    done_keys: set[str] = set()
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
                key = str(row.get("key") or "")
                if key:
                    done_keys.add(key)
        except OSError as exc:
            logger.warning("读取增量进度文件失败，忽略断点重跑：%s", exc)
            return None
    return raw["plan"], done_keys, list(raw["base_pages"])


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
        key = str(row.get("key") or "")
        if not key or key in seen:
            continue
        seen.add(key)
        _merge_delta(record, row.get("delta") or {})


# ── 叶子进度采集：包装 LeafAgentRunner.run 记录单叶 delta 与实际触碰的相对路径 ──
# 跳过由上游 IncrementalUpdater._execute_plan(skip_pages=...) 按 "/".join(leaf_path) 负责。

def _install_progress_tap() -> None:
    from codewiki.src.be.updater.leaf_agent import LeafAgentRunner

    if getattr(LeafAgentRunner, "_dsh_progress_tap_installed", False):
        return
    orig_leaf_run = LeafAgentRunner.run

    async def tapped_run(self: Any, report: Any, write_roles: dict[str, list[str]], component_ids: list[str]) -> None:
        docs_dir = str(self.docs_dir)
        if not plan_path(docs_dir).is_file():
            return await orig_leaf_run(self, report, write_roles, component_ids)

        root = Path(docs_dir)
        before_lists = {name: len(getattr(self.record, name)) for name in _RECORD_LISTS}
        prev_ws = copy.deepcopy(self.record.write_sets)
        before_md = _md_hashes(root)

        await orig_leaf_run(self, report, write_roles, component_ids)

        delta = {name: copy.deepcopy(getattr(self.record, name)[before_lists[name]:]) for name in _RECORD_LISTS}
        has_error = any(
            (c.get("error") if isinstance(c, dict) else getattr(c, "error", None))
            for c in delta["calls"]
        )
        leaf_key = "/".join(getattr(report, "leaf_path", ()) or ()) or str(report.page)
        if has_error:
            logger.warning("叶子 %s 本次执行包含模型失败调用，不记入断点进度", leaf_key)
            return

        delta["write_sets"] = {
            k: copy.deepcopy(v) for k, v in self.record.write_sets.items()
            if k not in prev_ws or prev_ws[k] != v
        }
        after_md = _md_hashes(root)
        changed_rel = sorted(rel for rel, h in after_md.items() if before_md.get(rel) != h)
        removed_rel = sorted(rel for rel in before_md if rel not in after_md)
        _append_jsonl(progress_path(docs_dir), {
            "key": leaf_key,
            "delta": delta,
            "changed_rel": changed_rel,
            "removed_rel": removed_rel,
        })

    LeafAgentRunner.run = tapped_run
    LeafAgentRunner._dsh_progress_tap_installed = True
