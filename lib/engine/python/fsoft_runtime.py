"""增量适配层（只包装上游类方法，不 exec、不改写上游 `_run` 源码）：

- `LeafAgentRunner.__init__`：把依赖图里未被任何叶子认领的文件补挂到已有叶子。
  上游 Step 6.1 `generate_module_documentation` 末尾会执行
  `validate_module_file_coverage`，而 `repair_tree` / `close_ownership` 只认领本轮 diff
  涉及的变更组件；历史漏挂文件不清掉，Step 6.1 末尾必抛 Invalid module file coverage。
- `LeafAgentRunner.run`（仅 `resume=True` 时挂载）：续跑跳过断点已完成叶子并回放账本。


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
from codewiki.src.config import MODULE_TREE_FILENAME
from codewiki.src.utils import file_manager
from tree_coverage import adopt_unowned_files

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


def adopt_tree_coverage(runner: Any) -> None:
    """在叶子执行前补齐未归属文件（内存树与磁盘 module_tree.json 同步、幂等）。"""
    tree = getattr(runner, "tree", None)
    graph = getattr(runner, "graph", None)
    if not isinstance(tree, dict) or not tree or not graph:
        return
    adopted = adopt_unowned_files(tree, graph, runner.opts)
    docs_path = Path(str(runner.docs_dir)) / MODULE_TREE_FILENAME
    if docs_path.is_file():
        disk_tree = file_manager.load_json(str(docs_path))
        if isinstance(disk_tree, dict) and disk_tree:
            adopt_unowned_files(disk_tree, graph, runner.opts)
            file_manager.save_json(disk_tree, str(docs_path))
    if adopted:
        runner.record.detector_notes.append(
            f"补齐 {len(adopted)} 个未归属文件到已有叶子：{', '.join(adopted[:3])}"
        )


def install_incremental_adapters(resume: bool = False) -> None:
    """包装增量叶子执行器：所有增量补齐文件归属；`resume=True` 时额外启用断点续跑。"""
    if not getattr(LeafAgentRunner, "_dsh_coverage_installed", False):
        orig_init = LeafAgentRunner.__init__

        def wrapped_init(self: Any, *args: Any, **kwargs: Any) -> None:
            orig_init(self, *args, **kwargs)
            adopt_tree_coverage(self)

        LeafAgentRunner.__init__ = wrapped_init
        LeafAgentRunner._dsh_coverage_installed = True

    if not resume:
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
