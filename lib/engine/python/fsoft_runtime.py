"""增量适配层：跨任务持久化冻结计划与叶子断点 + 撞预算自动扩容补全。

## 为什么断点不能放在 `<docsDir>`（`%TEMP%/dsh-codewiki-native-<jobId>`）

每个新任务都有不同的 `job.id`，也就有不同的临时 `docsDir`。把 `dsh_leaf_plan.json`
和进度放在这里，下一轮任务进场时目录已经换成另一个，断点永远读不到；再叠加上游 partial
也会走到函数末尾清理，结果每轮都从头重算 Step 0–4、重写同一批受影响文章。

## 现在的持久化位置与协议

断点仓库固定在 `<repo>/.codewiki/temp/dsh-leaf-checkpoint/`（`temp/` 非白名单文件由
`isStateDocPath` 排除，不进 git、不入 cw 索引）：

- `plan.json`：首轮 `_plan`（Step 0–4）冻结的执行计划 + 源码图指纹 `graph_hash`
  + 本轮起始基线 commit `base_commit` + 基线页面列表 `base_pages`。
- `progress.jsonl`：每完成一片叶子**立刻追加一行**（账本 delta + 改/删相对路径）。
- `base/`：`_plan` 之前的基线产物快照（.md、module_tree、引用索引、旧依赖图）。
- `pages/`：已完成叶子完成后的**增量成果副本**（每片叶子完成时同步新增/修改的 .md，
  并记录删除墓碑）。下一轮新 `docsDir` 水合基线后，直接把 `pages/` 覆盖进去、删掉
  墓碑页，就精确还原「已完成叶子已生效」的现场——不依赖上一轮临时目录还活着。

续跑条件（全部满足才续跑，否则清断点走干净首轮）：
1. `resume` 开启（增量轮）且断点目录有 `plan.json`；
2. `graph_hash` 与本轮新图指纹一致（源码图没变，冻结计划里的 diff/order 仍然成立）；
3. `base_commit` 与本轮基线 commit 一致（已提交基线没有被别的任务推进）。

撞预算（`request_limit` / `UsageLimitExceeded`）自动补全：
上游 `LeafAgentRunner` 把异常吞进 `CallCost.error`。在包装层检测本次叶子 delta 里是否有
预算超限错误；若有，按指数放大本次运行预算（×2，封顶 1000）重跑该叶子，最多 2 次。
`_regenerate_leaf` 会先删旧页重写，所以重试前若该页在重试过程中被删且原本基线有页，
保持磁盘当前状态由上游 `page_exists` 自然决定（create/edit 分支会自动补齐缺页）。
叶子最终仍失败则**不记进度**（下次续跑仍会重试它，但其他已完成叶子全部跳过）。
"""
from __future__ import annotations

import copy
import hashlib
import json
import logging
import os
import shutil
import subprocess
import time
from pathlib import Path
from typing import Any

from codewiki.src.be.dependency_analyzer.models.core import Node
from codewiki.src.be.updater.orchestrator import IncrementalUpdater
from codewiki.src.config import MODULE_TREE_FILENAME
from tree_coverage import adopt_unowned_files

logger = logging.getLogger("codewiki.src.be")

ADAPTER_VERSION = 6
CHECKPOINT_DIRNAME = "dsh-leaf-checkpoint"
MAX_LIMIT_RETRIES = 2
MAX_REQUEST_LIMIT = 1000
_RECORD_LISTS = (
    "calls",
    "verdicts",
    "pages_written",
    "pages_removed",
    "write_set_violations",
    "detector_notes",
    "errors",
)


def checkpoint_root(repo_path: str | os.PathLike[str]) -> Path:
    return Path(repo_path) / ".codewiki" / "temp" / CHECKPOINT_DIRNAME


def _plan_file(store: Path) -> Path:
    return store / "plan.json"


def _progress_file(store: Path) -> Path:
    return store / "progress.jsonl"


def _base_dir(store: Path) -> Path:
    return store / "base"


def _pages_dir(store: Path) -> Path:
    return store / "pages"


def clear_store(store: Path) -> None:
    if store.is_dir():
        shutil.rmtree(store, ignore_errors=True)


def _atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + f".{os.getpid()}.{time.time_ns()}.tmp")
    with tmp.open("w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, sort_keys=True, default=str)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def _append_jsonl(path: Path, row: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as f:
        f.write(json.dumps(row, ensure_ascii=False, default=str) + "\n")
        f.flush()
        os.fsync(f.fileno())


def _read_progress_rows(gp: Path) -> list[dict[str, Any]]:
    if not gp.is_file():
        return []
    rows: list[dict[str, Any]] = []
    for line in gp.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if isinstance(row, dict) and row.get("key"):
            rows.append(row)
    return rows


def _md_hashes(root: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    if not root.is_dir():
        return out
    for p in root.rglob("*.md"):
        if p.is_file():
            rel = p.relative_to(root).as_posix()
            # checkpoint 自身也在 .codewiki/temp 下，但它不在引擎 docs_dir 里（docs_dir 是 %TEMP% 目录）
            if rel.startswith("temp/" + CHECKPOINT_DIRNAME + "/"):
                continue
            try:
                out[rel] = hashlib.sha1(p.read_bytes()).hexdigest()
            except OSError:
                continue
    return out


def _graph_fingerprint(new_graph: dict[str, Any]) -> str:
    h = hashlib.sha256()
    for cid in sorted(new_graph):
        node = new_graph[cid]
        src = getattr(node, "source_code", "") or ""
        deps = ",".join(sorted(getattr(node, "depends_on", None) or ()))
        h.update(f"{cid}\0{src}\0{deps}\n".encode("utf-8", "replace"))
    return h.hexdigest()


def _head_commit(repo_path: str | os.PathLike[str]) -> str:
    try:
        r = subprocess.run(
            ["git", "rev-parse", "HEAD"],
            cwd=str(repo_path),
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        return r.stdout.strip() if r.returncode == 0 else ""
    except Exception:
        return ""


def _baseline_commit(repo_path: str | os.PathLike[str], docs_dir: Path) -> str:
    """读 _meta.yaml 的 last_compiled_commit（只在整轮 done 时推进）。

    不能用 git HEAD：partial 轮也会自动提交 wiki 产物让 HEAD 前移，拿 HEAD 比对会让
    下一轮误判「基线变了」而清掉本可续跑的断点。
    """
    for cand in (docs_dir / "_meta.yaml", Path(repo_path) / ".codewiki" / "_meta.yaml"):
        try:
            if cand.is_file():
                for line in cand.read_text(encoding="utf-8").splitlines():
                    line = line.strip()
                    if line.startswith("last_compiled_commit:"):
                        val = line.split(":", 1)[1].strip().strip('"').strip("'")
                        if val:
                            return val
        except OSError:
            continue
    return _head_commit(repo_path)


def _snapshot_base(docs_dir: Path, base_dst: Path) -> list[str]:
    if base_dst.is_dir():
        shutil.rmtree(base_dst, ignore_errors=True)
    hashes = _md_hashes(docs_dir)
    extra = ["module_tree.json", "metadata.json", "temp/reference_index.json", "temp/artifact_index.json"]
    gdir = docs_dir / "temp" / "dependency_graphs"
    if gdir.is_dir():
        extra.extend(f"temp/dependency_graphs/{p.name}" for p in sorted(gdir.glob("*.json")) if p.is_file())
    for rel in sorted(list(hashes) + extra):
        src = docs_dir / rel
        if src.is_file():
            dst = base_dst / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dst)
    return sorted(hashes)


def _restore_base(docs_dir: Path, store: Path) -> None:
    root = Path(docs_dir)
    for p in list(root.rglob("*")):
        if p.is_file():
            p.unlink(missing_ok=True)
    snap = _base_dir(store)
    if snap.is_dir():
        for src in snap.rglob("*"):
            if src.is_file():
                rel = src.relative_to(snap)
                dst = root / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(src, dst)


def _apply_done_overlay(docs_dir: Path, store: Path, base_pages: list[str]) -> None:
    """在基线 docsDir 上精确叠加已完成叶子的改动（含删页），半成品的未提交改动不带入。"""
    root = Path(docs_dir)
    pages_store = _pages_dir(store)
    done_changed: set[str] = set()
    done_removed: set[str] = set()
    seen: set[str] = set()
    for row in _read_progress_rows(_progress_file(store)):
        key = str(row.get("key") or "")
        if not key or key in seen:
            continue
        seen.add(key)
        done_changed.update(str(x).replace("\\", "/") for x in (row.get("changed_rel") or []))
        done_removed.update(str(x).replace("\\", "/") for x in (row.get("removed_rel") or []))

    # 1. 非基线页只保留已完成叶子写出的；其余（半成品新页）清掉
    for rel in list(_md_hashes(root)):
        if rel not in set(base_pages) and rel not in done_changed:
            (root / rel).unlink(missing_ok=True)

    # 2. 基线页：未在 done_changed 且被中断现场动过的从 base/ 快照还原（保险）
    for rel in base_pages:
        if rel in done_removed:
            (root / rel).unlink(missing_ok=True)
        elif rel not in done_changed and (_base_dir(store) / rel).is_file():
            dst = root / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(_base_dir(store) / rel, dst)

    # 3. 把 pages/ 里已完成叶子写出的页面覆盖回 docsDir
    if pages_store.is_dir():
        for src in pages_store.rglob("*.md"):
            if src.is_file():
                rel = src.relative_to(pages_store).as_posix()
                dst = root / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(src, dst)

    # 4. 恢复基线的 module_tree / 旧依赖图：未完成叶子的树改动不带入，防止上层 snapshot_old_graph 污染
    for meta_rel in ["module_tree.json", "metadata.json"]:
        snap_meta = _base_dir(store) / meta_rel
        if snap_meta.is_file():
            shutil.copyfile(snap_meta, root / meta_rel)


def _restore_prev_graph_from_store(docs_dir: Path, store: Path, old_graph_path: str | None) -> str | None:
    if not old_graph_path:
        return None
    snap_gdir = _base_dir(store) / "temp" / "dependency_graphs"
    if not snap_gdir.is_dir():
        return None
    candidates = sorted(snap_gdir.glob("*.json"))
    if not candidates:
        return None
    dst = Path(old_graph_path)
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(candidates[0], dst)
    return old_graph_path


def _merge_delta(record: Any, delta: dict[str, Any]) -> None:
    for name in _RECORD_LISTS:
        getattr(record, name).extend(copy.deepcopy(delta.get(name, [])))
    record.write_sets.update(copy.deepcopy(delta.get("write_sets", {})))


def _replay_progress(record: Any, gp: Path) -> None:
    seen: set[str] = set()
    for row in _read_progress_rows(gp):
        key = str(row.get("key") or "")
        if not key or key in seen:
            continue
        seen.add(key)
        _merge_delta(record, row.get("delta") or {})


def _is_limit_error_text(text: str) -> bool:
    s = (text or "").lower()
    return (
        "usagelimitexceeded" in s
        or "request would exceed" in s
        or "request_limit" in s
        or ("request limit" in s and "exceed" in s)
    )


def _delta_has_limit_error(delta: dict[str, Any]) -> bool:
    for c in delta.get("calls", []):
        err = c.get("error") if isinstance(c, dict) else getattr(c, "error", None)
        if err and _is_limit_error_text(str(err)):
            return True
    return False


def _delta_has_error(delta: dict[str, Any]) -> bool:
    return any(
        (c.get("error") if isinstance(c, dict) else getattr(c, "error", None))
        for c in delta.get("calls", [])
    )


_ALLOW_RESUME = True


def install_incremental_adapters(resume: bool = True, repo_path: str | None = None) -> None:
    """安装增量适配。resume=True（增量轮）时跨任务复用固定断点仓库；全量轮清空断点重跑。"""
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
        docs_dir = Path(str(self.docs_dir))
        repo_root = repo_path or str(getattr(self.config, "repo_path", "") or "")
        store = checkpoint_root(repo_root) if repo_root else (docs_dir.parent / CHECKPOINT_DIRNAME)
        rec = self.record
        graph_hash = _graph_fingerprint(new_graph)
        plan: dict[str, Any] | None = None
        skip_pages: set[str] = set()

        effective_old_graph_path = old_graph_path
        if _ALLOW_RESUME and _plan_file(store).is_file():
            try:
                raw = json.loads(_plan_file(store).read_text(encoding="utf-8"))
            except (OSError, ValueError):
                raw = None
            base_commit_now = ""
            try:
                base_commit_now = _baseline_commit(repo_root, docs_dir) if repo_root else ""
            except Exception:
                base_commit_now = ""
            base_commit_saved = str(raw.get("base_commit") or "") if isinstance(raw, dict) else ""
            if (
                isinstance(raw, dict)
                and raw.get("version") == ADAPTER_VERSION
                and raw.get("graph_hash") == graph_hash
                and isinstance(raw.get("plan"), dict)
                and isinstance(raw.get("base_pages"), list)
                and _base_dir(store).is_dir()
                and (not base_commit_saved or not base_commit_now or base_commit_saved == base_commit_now)
            ):
                plan = raw["plan"]
                base_pages = list(raw["base_pages"])
                rows = _read_progress_rows(_progress_file(store))
                skip_pages = {str(r["key"]) for r in rows}
                _restore_base(docs_dir, store)
                _apply_done_overlay(docs_dir, store, base_pages)
                effective_old_graph_path = _restore_prev_graph_from_store(docs_dir, store, old_graph_path) or old_graph_path
                _replay_progress(rec, _progress_file(store))
                logger.info(
                    "跨任务续跑生效：跳过 %d 个已完成叶子，剩余叶子按冻结计划执行",
                    len(skip_pages),
                )
            else:
                logger.info("断点仓库与当前源码图/基线不匹配，清理后按全新增量计划执行")
                clear_store(store)

        if plan is None:
            clear_store(store)
            base_pages = _snapshot_base(docs_dir, _base_dir(store))
            planned = await self._plan(effective_old_graph_path, new_graph, leaf_nodes)
            if "early_outcome" in planned:
                clear_store(store)
                return planned["early_outcome"]
            plan = planned["plan"]
            tree = plan.get("new_tree")
            if isinstance(tree, dict) and tree:
                adopted = adopt_unowned_files(tree, new_graph, self.opts)
                if adopted:
                    rec.detector_notes.append(
                        f"补齐 {len(adopted)} 个未归属文件到已有叶子：{', '.join(adopted[:3])}"
                    )
            _atomic_write_json(_plan_file(store), {
                "version": ADAPTER_VERSION,
                "graph_hash": graph_hash,
                "base_commit": _baseline_commit(repo_root, docs_dir) if repo_root else "",
                "base_pages": base_pages,
                "plan": plan,
            })

        # 叶子包装从这里拿 store 路径与 docs_dir，逐叶落盘，进程强杀也不丢已完成叶子
        token_store = _CURRENT_STORE.set(str(store))
        try:
            record = await orig_run(
                self, effective_old_graph_path, new_graph, leaf_nodes, revision,
                plan=plan, skip_pages=skip_pages,
            )
        finally:
            _CURRENT_STORE.reset(token_store)

        # 只有冻结计划里的全部 active 叶子都成功记入进度才清断点；
        # 否则保留断点，让下一次任务（无论新 jobId 与否）接着写剩余叶子。
        active_keys = {"/".join(str(k).split("/")) for k in (plan.get("active_keys") or [])}
        done_keys = {str(r.get("key")) for r in _read_progress_rows(_progress_file(store))}
        if not active_keys or active_keys.issubset(done_keys):
            clear_store(store)
        else:
            logger.info(
                "本轮仍有 %d 个叶子未完成，断点已保留供下次续跑",
                len(active_keys - done_keys),
            )
        return record

    IncrementalUpdater.run = wrapped_run
    IncrementalUpdater._dsh_plan_resume_installed = True
    _install_progress_tap()


import contextvars
_CURRENT_STORE: contextvars.ContextVar[str] = contextvars.ContextVar("dsh_leaf_store", default="")


async def _run_leaf_with_budget_retry(self: Any, report: Any, write_roles: dict[str, list[str]], component_ids: list[str], orig_leaf_run) -> tuple[dict[str, Any], dict[str, str], dict[str, str]]:
    root = Path(str(self.docs_dir))
    cfg = getattr(self.backend, "_config", None)
    orig_limit = getattr(cfg, "request_limit", None) if cfg is not None else None

    # 重试成功前把每次尝试的临时账本回滚，避免 entry.py 的 _failed_calls_of 因残留的
    # 首次失败 call（或失败产生的 no-op verdict）把已经补全成功的整轮误判为 partial。
    # token 用量在 backend.usage_ledger 独立记账，回滚 record.calls 不会丢成本统计。
    snap_lists = {name: list(getattr(self.record, name)) for name in _RECORD_LISTS}
    snap_ws = copy.deepcopy(self.record.write_sets)

    for attempt in range(MAX_LIMIT_RETRIES + 1):
        before_lists = {name: len(getattr(self.record, name)) for name in _RECORD_LISTS}
        prev_ws = copy.deepcopy(self.record.write_sets)
        before_md = _md_hashes(root)

        if attempt > 0 and orig_limit is not None:
            boosted = min(MAX_REQUEST_LIMIT, int(orig_limit) * (2 ** attempt))
            logger.warning(
                "叶子 %s 撞 request_limit 预算上限，第 %d 次扩容至 %s 重试补全",
                report.page, attempt, boosted,
            )
            cfg.request_limit = boosted

        try:
            await orig_leaf_run(self, report, write_roles, component_ids)
        finally:
            if cfg is not None and orig_limit is not None:
                cfg.request_limit = orig_limit

        delta = {name: copy.deepcopy(getattr(self.record, name)[before_lists[name]:]) for name in _RECORD_LISTS}
        after_md = _md_hashes(root)
        changed_rel = {rel: h for rel, h in after_md.items() if before_md.get(rel) != h}
        removed_rel = sorted(rel for rel in before_md if rel not in after_md)

        if _delta_has_error(delta):
            # 失败尝试一律回滚账本：不污染 _failed_calls_of，也不让半成品 verdict 留下
            for name in _RECORD_LISTS:
                setattr(self.record, name, list(snap_lists[name]))
            self.record.write_sets = copy.deepcopy(snap_ws)
            if _delta_has_limit_error(delta) and attempt < MAX_LIMIT_RETRIES:
                continue
            return {}, {}, {}

        delta["write_sets"] = {
            k: copy.deepcopy(v) for k, v in self.record.write_sets.items()
            if k not in prev_ws or prev_ws[k] != v
        }
        return delta, changed_rel, {r: "" for r in removed_rel}

    return {}, {}, {}


def _install_progress_tap() -> None:
    from codewiki.src.be.updater.leaf_agent import LeafAgentRunner

    if getattr(LeafAgentRunner, "_dsh_progress_tap_installed", False):
        return
    orig_leaf_run = LeafAgentRunner.run

    async def tapped_run(self: Any, report: Any, write_roles: dict[str, list[str]], component_ids: list[str]) -> None:
        store_str = _CURRENT_STORE.get("")
        if not store_str:
            return await orig_leaf_run(self, report, write_roles, component_ids)
        store = Path(store_str)

        delta, changed_map, removed_map = await _run_leaf_with_budget_retry(
            self, report, write_roles, component_ids, orig_leaf_run
        )
        leaf_key = "/".join(getattr(report, "leaf_path", ()) or ()) or str(report.page)
        if not delta:
            logger.warning("叶子 %s 本次执行仍含失败调用，不记入断点进度（续跑时仅重试该叶）", leaf_key)
            return

        # 把本片叶子改写的 .md 立即同步进断点仓库 pages/，删除页从 pages/ 移除
        pages_store = _pages_dir(store)
        for rel in changed_map:
            src = Path(str(self.docs_dir)) / rel
            if src.is_file():
                dst = pages_store / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(src, dst)
        for rel in removed_map:
            (pages_store / rel).unlink(missing_ok=True)

        _append_jsonl(_progress_file(store), {
            "key": leaf_key,
            "delta": delta,
            "changed_rel": sorted(changed_map),
            "removed_rel": sorted(removed_map),
        })

    LeafAgentRunner.run = tapped_run
    LeafAgentRunner._dsh_progress_tap_installed = True
