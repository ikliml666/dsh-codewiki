"""增量叶子断点续跑：只包装上游 `LeafAgentRunner.run`，不改写上游 `_run` 源码。

工作方式（第一性原理）：
1. 续跑时由 Node 侧 `native-run.js` 把基线元数据（module_tree / 依赖图 / 索引）还原回
   上一轮受管基线，只保留断点已完成叶子的页面文件。因此上游 `IncrementalUpdater._run`
   算出的 `diff`、`reports`、`order` 与中断前完全一致，不会误报 no_change 或触发 full_fallback。
2. 这里只包住 `LeafAgentRunner.run`：`resume=True` 时若 `report.page` 已在断点 `completed`
   中直接跳过；否则正常执行，仅对无异常的叶子原子落盘断点与账本增量（上游把模型失败吞进
   `CallCost.error`，失败叶子不能记为完成，否则续跑会永久跳过）。
"""
from __future__ import annotations

import copy
import json
import logging
import os
import time
from pathlib import Path
from typing import Any

from codewiki.src.be.updater.leaf_agent import LeafAgentRunner

logger = logging.getLogger("codewiki.src.be")

ADAPTER_VERSION = 4
CHECKPOINT_FILENAME = "dsh_leaf_checkpoint.json"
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


def write_checkpoint(docs_dir: str | os.PathLike[str], completed: dict[str, Any]) -> None:
    target = checkpoint_path(docs_dir)
    payload = {"version": ADAPTER_VERSION, "completed": completed}
    tmp = target.with_name(target.name + f".{os.getpid()}.{time.time_ns()}.tmp")
    with tmp.open("w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, sort_keys=True, default=str)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, target)


def clear_checkpoint(docs_dir: str | os.PathLike[str]) -> None:
    checkpoint_path(docs_dir).unlink(missing_ok=True)


def _merge_delta(record: Any, delta: dict[str, Any]) -> None:
    for name in _RECORD_LISTS:
        getattr(record, name).extend(copy.deepcopy(delta.get(name, [])))
    record.write_sets.update(copy.deepcopy(delta.get("write_sets", {})))


def _load_completed(docs_dir: str, record: Any) -> dict[str, Any]:
    path = checkpoint_path(docs_dir)
    if not path.exists():
        return {}
    try:
        saved = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        logger.warning("增量断点文件损坏，忽略断点继续执行（不删除已写页面）：%s", exc)
        clear_checkpoint(docs_dir)
        return {}
    if saved.get("version") != ADAPTER_VERSION or not isinstance(saved.get("completed"), dict):
        logger.warning("增量断点版本不兼容，忽略断点继续执行（保留已有页面）：%s", path)
        clear_checkpoint(docs_dir)
        return {}
    completed = saved["completed"]
    for key in sorted(completed):
        _merge_delta(record, completed[key].get("delta") or {})
    logger.info("从断点恢复 %d 个已完成叶子，已写页面计数 %d", len(completed), len(record.pages_written))
    return completed


def install_incremental_runtime(resume: bool = False) -> None:
    """包装 `LeafAgentRunner.run`；非续跑先清旧断点，续跑只跳过已确认成功的叶子。"""
    if not resume:
        logger.debug("增量全新执行，不读取任何旧叶子断点")
        return
    if getattr(LeafAgentRunner, "_dsh_resume_installed", False):
        return

    orig_run = LeafAgentRunner.run
    state: dict[str, Any] = {"docs_dir": None, "completed": None, "loaded": False}

    async def wrapped_run(self: Any, report: Any, write_roles: dict[str, list[str]], component_ids: list[str]) -> None:
        docs_dir = str(self.docs_dir)
        if not state["loaded"]:
            state["completed"] = _load_completed(docs_dir, self.record)
            state["docs_dir"] = docs_dir
            state["loaded"] = True
        completed: dict[str, Any] = state["completed"]
        page = str(report.page)

        if page in completed:
            logger.info("Updating leaf %s (resumed from checkpoint, skipped)", page)
            return

        before_lists = {name: len(getattr(self.record, name)) for name in _RECORD_LISTS}
        prev_ws = copy.deepcopy(self.record.write_sets)
        await orig_run(self, report, write_roles, component_ids)

        delta = {name: copy.deepcopy(getattr(self.record, name)[before_lists[name]:]) for name in _RECORD_LISTS}
        has_error = any(
            (c.get("error") if isinstance(c, dict) else getattr(c, "error", None))
            for c in delta["calls"]
        )
        if has_error:
            logger.warning("叶子 %s 本次执行包含模型失败调用，不记入断点，留待续跑重试", page)
            return

        delta["write_sets"] = {
            k: copy.deepcopy(v) for k, v in self.record.write_sets.items()
            if k not in prev_ws or prev_ws[k] != v
        }
        completed[page] = {"delta": delta, "write_roles": sorted(write_roles)}
        write_checkpoint(docs_dir, completed)
        logger.info("DSH leaf checkpoint saved: completed=%d page=%s", len(completed), page)

    LeafAgentRunner.run = wrapped_run
    LeafAgentRunner._dsh_resume_installed = True
