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
from dataclasses import asdict
from pathlib import Path
from typing import Any

from codewiki.src.be.dependency_analyzer.models.core import Node
from codewiki.src.be.updater.orchestrator import IncrementalUpdater
from codewiki.src.be.updater.record import CallCost
from codewiki.src.config import MODULE_TREE_FILENAME

import leaf_progress_guard as _leaf_guard
from tree_coverage import adopt_unowned_files

logger = logging.getLogger("codewiki.src.be")

ADAPTER_VERSION = 7
CHECKPOINT_DIRNAME = "dsh-leaf-checkpoint"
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


import contextlib


@contextlib.contextmanager
def _store_lock(repo_path: str | os.PathLike[str]):
    """跨进程文件锁：锁文件放在 checkpoint 目录外面，防止 clear_store(rmtree) 把锁 inode 删掉。"""
    lock_file = Path(repo_path) / ".codewiki" / "temp" / f"{CHECKPOINT_DIRNAME}.lock"
    lock_file.parent.mkdir(parents=True, exist_ok=True)
    f = lock_file.open("a+b")
    try:
        if os.name == "nt":
            import msvcrt
            f.seek(0)
            msvcrt.locking(f.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl
            fcntl.flock(f.fileno(), fcntl.LOCK_EX)
        yield True
    finally:
        try:
            f.seek(0)
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(f.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl
                fcntl.flock(f.fileno(), fcntl.LOCK_UN)
        except OSError:
            pass
        f.close()


@contextlib.contextmanager
def _try_store_lock(repo_path: str | os.PathLike[str]):
    """非阻塞尝试锁：已有其他进程正在操作断点时立即返回 False（本轮独立执行，不碰共享断点）。"""
    lock_file = Path(repo_path) / ".codewiki" / "temp" / f"{CHECKPOINT_DIRNAME}.lock"
    lock_file.parent.mkdir(parents=True, exist_ok=True)
    f = lock_file.open("a+b")
    got = False
    try:
        f.seek(0)
        if os.name == "nt":
            import msvcrt
            try:
                msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
                got = True
            except OSError:
                got = False
        else:
            import fcntl
            try:
                fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                got = True
            except OSError:
                got = False
        yield got
    finally:
        if got:
            try:
                f.seek(0)
                if os.name == "nt":
                    import msvcrt
                    msvcrt.locking(f.fileno(), msvcrt.LK_UNLCK, 1)
                else:
                    import fcntl
                    fcntl.flock(f.fileno(), fcntl.LOCK_UN)
            except OSError:
                pass
        f.close()


def _load_saved_plan(store: Path, repo_root: str, docs_dir: Path, graph_hash: str, allow_resume: bool):
    """在短锁内读取冻结计划、校验哈希/基线并还原 docsDir 现场。返回 (plan, skip_pages, effective_old_graph_path)。"""
    if not allow_resume:
        return None
    with _try_store_lock(repo_root) as got:
        if not got or not _plan_file(store).is_file():
            return None
        try:
            raw = json.loads(_plan_file(store).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        base_commit_now = _baseline_commit(repo_root, docs_dir)
        base_commit_saved = str(raw.get("base_commit") or "") if isinstance(raw, dict) else ""
        if not (
            isinstance(raw, dict)
            and raw.get("version") == ADAPTER_VERSION
            and raw.get("graph_hash") == graph_hash
            and isinstance(raw.get("plan"), dict)
            and isinstance(raw.get("base_pages"), list)
            and _base_dir(store).is_dir()
            and (not base_commit_saved or not base_commit_now or base_commit_saved == base_commit_now)
        ):
            logger.info("断点仓库与当前源码图/基线不匹配，清理后按全新增量计划执行")
            clear_store(store)
            return None
        plan = raw["plan"]
        base_pages = list(raw["base_pages"])
        skip_pages = {str(r["key"]) for r in _read_progress_rows(_progress_file(store))}
        _restore_base(docs_dir, store)
        _apply_done_overlay(docs_dir, store, base_pages, plan.get("removed_pages") or [])
        return (plan, skip_pages, base_pages)


def _replay_progress_into(rec: Any, store: Path, repo_root: str) -> None:
    with _try_store_lock(repo_root) as got:
        if got:
            _replay_progress(rec, _progress_file(store))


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


def _emit_leaf_progress(store: Path, state: str) -> None:
    """发一条 DSH leaf progress 日志：entry._DetailHandler 把它转成叶子完成度，
    心跳帧据此刷新百分比与已写篇数（否则默认只报「相对基线的路径改动数」，会饱和在文档总数上）。

    完成数按 active 叶子集合与账本 key 的交集去重计，与断点恢复的 skip 判定同口径：
    账本里的重复 key 只算一次，非本轮的 key 不算。"""
    active = _CURRENT_LEAF_KEYS.get()
    done_keys = {str(r.get("key")) for r in _read_progress_rows(_progress_file(store))}
    done = len(done_keys & active)
    logger.info("DSH leaf progress: %d/%d (%s) pages=%d", done, len(active), state, done)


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
    extra = ["module_tree.json", "metadata.json", "first_module_tree.json", "temp/reference_index.json", "temp/artifact_index.json"]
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
    """只把 docsDir 的 .md 清回基线并从 base/ 快照还原；不动 _meta.yaml / engine-lock.json 等其它文件。"""
    root = Path(docs_dir)
    for rel in list(_md_hashes(root)):
        (root / rel).unlink(missing_ok=True)
    snap = _base_dir(store)
    if snap.is_dir():
        for src in snap.rglob("*"):
            if src.is_file():
                rel = src.relative_to(snap)
                dst = root / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(src, dst)


def _apply_done_overlay(
    docs_dir: Path, store: Path, base_pages: list[str], removed_pages: list[str] | None = None
) -> None:
    """在基线 docsDir 上精确叠加已完成叶子的改动（含删页），半成品的未提交改动不带入。"""
    root = Path(docs_dir)
    removed_stems = {str(s) for s in (removed_pages or []) if str(s)}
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
    #    prepare（_recluster）删掉的页也躺在 base 快照里——不重放删页的话续跑结束后
    #    旧页仍在产物里，被判 unmapped-page/dead-link，整轮 partial。
    for rel in base_pages:
        if rel in done_removed:
            (root / rel).unlink(missing_ok=True)
        elif rel not in done_changed and Path(rel).stem in removed_stems:
            (root / rel).unlink(missing_ok=True)
        elif rel not in done_changed and (_base_dir(store) / rel).is_file():
            dst = root / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(_base_dir(store) / rel, dst)

    # 3. 只把「账本里已完成叶子改过」的页从 pages/ 铺回 docsDir；
    #    未记账的残留孤儿页既不铺回，也从 pages/ 顺手清掉，避免反复触发 unmapped-page。
    for rel in sorted(done_changed - done_removed):
        src = pages_store / rel
        if src.is_file():
            dst = root / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dst)
    if pages_store.is_dir():
        for src in list(pages_store.rglob("*.md")):
            if src.is_file() and src.relative_to(pages_store).as_posix() not in done_changed:
                src.unlink(missing_ok=True)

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
        plan_path_owned = False
        base_pages: list[str] = []
        got_init = False
        saved = _load_saved_plan(store, repo_root, docs_dir, graph_hash, _ALLOW_RESUME)
        if saved is not None:
            plan_path_owned = True
            plan, skip_pages, _ = saved
            _replay_progress_into(rec, store, repo_root)
            effective_old_graph_path = _restore_prev_graph_from_store(docs_dir, store, old_graph_path) or old_graph_path
            logger.info(
                "跨任务续跑生效：跳过 %d 个已完成叶子，剩余叶子按冻结计划执行",
                len(skip_pages),
            )
        else:
            with _try_store_lock(repo_root) as got_init:
                if got_init:
                    clear_store(store)
                    base_pages = _snapshot_base(docs_dir, _base_dir(store))
            planned = await self._plan(effective_old_graph_path, new_graph, leaf_nodes)
            if "early_outcome" in planned:
                if got_init:
                    with _try_store_lock(repo_root) as clr_init:
                        if clr_init:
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
            if got_init:
                with _try_store_lock(repo_root) as write_ok:
                    if write_ok:
                        _atomic_write_json(_plan_file(store), {
                            "version": ADAPTER_VERSION,
                            "graph_hash": graph_hash,
                            "base_commit": _baseline_commit(repo_root, docs_dir) if repo_root else "",
                            "base_pages": base_pages,
                            "plan": plan,
                        })
                        plan_path_owned = True

        # 叶子包装从这里拿 store 路径与 docs_dir，逐叶落盘，进程强杀也不丢已完成叶子
        tap_store = str(store) if plan_path_owned else ""
        active_leaf_keys = frozenset(str(k) for k in (plan.get("active_keys") or []) if str(k)) if plan_path_owned else frozenset()
        token_store = _CURRENT_STORE.set(tap_store)
        token_keys = _CURRENT_LEAF_KEYS.set(active_leaf_keys)
        if active_leaf_keys:
            _emit_leaf_progress(store, "running")
        try:
            record = await orig_run(
                self, effective_old_graph_path, new_graph, leaf_nodes, revision,
                plan=plan, skip_pages=skip_pages,
            )
        finally:
            _CURRENT_STORE.reset(token_store)
            _CURRENT_LEAF_KEYS.reset(token_keys)

        # 只有冻结计划里的全部 active 叶子都成功记入进度才清断点；
        # 否则保留断点，让下一次任务（无论新 jobId 与否）接着写剩余叶子。
        if plan_path_owned:
            with _try_store_lock(repo_root) as clr_ok:
                active_keys = {str(k) for k in (plan.get("active_keys") or []) if str(k)}
                done_keys = {str(r.get("key")) for r in _read_progress_rows(_progress_file(store))} if clr_ok else set()
                if clr_ok and (not active_keys or active_keys.issubset(done_keys)):
                    clear_store(store)
                elif clr_ok and active_keys:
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
# 本轮冻结计划的 active 叶子 key 集合；每完成一片叶子据此发一条 DSH leaf progress 日志，
# entry._DetailHandler 收到后推进 leaf_done/leaf_total，心跳帧按它刷新百分比与已写篇数。
_CURRENT_LEAF_KEYS: contextvars.ContextVar[frozenset[str]] = contextvars.ContextVar("dsh_leaf_keys", default=frozenset())


def _guard_trip_call(self: Any, report: Any, reason: str) -> CallCost:
    """守卫中断时叶子没跑完、上游不会记任何 call：补一条带 error 的失败 CallCost。"""
    return CallCost(
        "leaf_agent",
        str(getattr(report, "page", "") or ""),
        0.0,
        getattr(getattr(self, "backend", None), "last_usage", None),
        f"LeafProgressTripped: {reason}",
    )


async def _run_leaf_once(self: Any, report: Any, write_roles: dict[str, list[str]], component_ids: list[str], orig_leaf_run) -> tuple[dict[str, Any], dict[str, str], dict[str, str]] | None:
    # 撞 request_limit 只跑一次、绝不扩容预算整叶重跑（×2/×4 重跑会把上下文重复烧 3-7 遍）。
    # 失败的叶子不写断点、半成品回滚到基线并保留失败 CallCost（如实报 partial），
    # 下一轮断点续跑只重试这一个未完成的叶子。
    root = Path(str(self.docs_dir))
    leaf_start_md = _md_hashes(root)
    snap_lists = {name: list(getattr(self.record, name)) for name in _RECORD_LISTS}
    snap_ws = copy.deepcopy(self.record.write_sets)

    # 叶子级无净进展守卫的**作用域**由 leaf_progress_guard._wrap_update_agent 在
    # run_update_agent 外层建立（那里能拿到带写集的 deps）；这里只负责捕获它抛出的
    # LeafProgressTripped，把该叶按失败处理。
    tripped = None
    try:
        await orig_leaf_run(self, report, write_roles, component_ids)
    except _leaf_guard.LeafProgressTripped as exc:
        tripped = str(exc)

    delta = {name: copy.deepcopy(getattr(self.record, name)[len(snap_lists[name]):]) for name in _RECORD_LISTS}
    after_md = _md_hashes(root)
    changed_rel = {rel: h for rel, h in after_md.items() if leaf_start_md.get(rel) != h}
    removed_rel = sorted(rel for rel in leaf_start_md if rel not in after_md)

    if tripped is not None or _delta_has_error(delta):
        failed_calls = [
            c for c in delta["calls"]
            if (c.get("error") if isinstance(c, dict) else getattr(c, "error", None))
        ]
        if tripped is not None:
            # 守卫中断时叶子没跑完、上游不会记任何 call/verdict：补一条带 error 的失败 CallCost，
            # 让记录与 _delta_has_error 同形（entry 的 _failed_blockers 把它翻成 partial）。
            failed_calls = list(failed_calls) + [asdict(_guard_trip_call(self, report, tripped))]
        for name in _RECORD_LISTS:
            setattr(self.record, name, list(snap_lists[name]))
        self.record.write_sets = copy.deepcopy(snap_ws)
        self.record.calls = list(snap_lists["calls"]) + failed_calls
        store_str = _CURRENT_STORE.get("")
        store = Path(store_str) if store_str else None
        for rel in set(leaf_start_md) | set(after_md):
            if leaf_start_md.get(rel) == after_md.get(rel):
                continue
            dst = root / rel
            prev_src = None
            if store is not None:
                for cand in (_pages_dir(store) / rel, _base_dir(store) / rel):
                    if cand.is_file():
                        prev_src = cand
                        break
            if prev_src is not None:
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(prev_src, dst)
            else:
                dst.unlink(missing_ok=True)
        reason = f"leaf {report.page} failed within request_limit"
        if tripped is not None:
            reason = f"leaf {report.page} failed: no-progress guard tripped ({tripped})"
        self.record.errors = list(snap_lists["errors"]) + [reason]
        return None

    delta["write_sets"] = {
        k: copy.deepcopy(v) for k, v in self.record.write_sets.items()
        if k not in snap_ws or snap_ws[k] != v
    }
    return delta, changed_rel, {r: "" for r in removed_rel}


def _install_progress_tap() -> None:
    from codewiki.src.be.updater.leaf_agent import LeafAgentRunner

    if getattr(LeafAgentRunner, "_dsh_progress_tap_installed", False):
        return
    orig_leaf_run = LeafAgentRunner.run

    async def tapped_run(self: Any, report: Any, write_roles: dict[str, list[str]], component_ids: list[str]) -> None:
        store_str = _CURRENT_STORE.get("")
        if not store_str:
            try:
                return await orig_leaf_run(self, report, write_roles, component_ids)
            except _leaf_guard.LeafProgressTripped as exc:
                # 没有断点仓库时（非增量轮）仍要收口：不能让守卫异常穿到 entry 之外
                # 撕掉协议流。记一条失败 CallCost 与 error，按该叶失败处理。
                page = str(getattr(report, "page", "") or "")
                self.record.add_call(_guard_trip_call(self, report, str(exc)))
                self.record.errors.append(f"leaf {page} failed: no-progress guard tripped ({exc})")
                return
        store = Path(store_str)

        outcome = await _run_leaf_once(
            self, report, write_roles, component_ids, orig_leaf_run
        )
        leaf_key = "/".join(getattr(report, "leaf_path", ()) or ()) or str(report.page)
        if outcome is None:
            logger.warning("叶子 %s 本次执行仍含失败调用，不记入断点进度（续跑时仅重试该叶）", leaf_key)
            return
        delta, changed_map, removed_map = outcome

        repo_root = str(getattr(self.config, "repo_path", "") or "") or str(store.parent.parent)
        with _try_store_lock(repo_root) as _tap_ok:
            if not _tap_ok:
                return
            pages_store = _pages_dir(store)
            for rel in changed_map:
                src = Path(str(self.docs_dir)) / rel
                if src.is_file():
                    dst = pages_store / rel
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    tmp_dst = dst.with_name(dst.name + f".{os.getpid()}.{time.time_ns()}.tmp")
                    shutil.copyfile(src, tmp_dst)
                    os.replace(tmp_dst, dst)
            for rel in removed_map:
                (pages_store / rel).unlink(missing_ok=True)

            _append_jsonl(_progress_file(store), {
                "key": leaf_key,
                "delta": delta,
                "changed_rel": sorted(changed_map),
                "removed_rel": sorted(removed_map),
            })

            _emit_leaf_progress(store, "merged")

    LeafAgentRunner.run = tapped_run
    LeafAgentRunner._dsh_progress_tap_installed = True



