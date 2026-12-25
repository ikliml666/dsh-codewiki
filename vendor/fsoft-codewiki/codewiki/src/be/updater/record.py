"""The update record: every decision of one incremental step, written to
``update_record.json`` in the docs dir and summarised in ``metadata.json``."""

from __future__ import annotations

import json
import os
import time
import uuid
from dataclasses import asdict, dataclass, field
from typing import Any

RECORD_FILENAME = "update_record.json"
# 跨轮保留的历史条数上限；summary 里不带逐请求 ``calls`` 明细（单轮可达百 KB 级，
# 无上限累积会让 metadata.json 随轮数膨胀到数十 MB 并被反复提交进 git）。
HISTORY_LIMIT = 12

OUTCOME_NO_CHANGE = "no_change"
OUTCOME_INCREMENTAL = "incremental"
OUTCOME_FULL_FALLBACK = "full_fallback"
OUTCOME_DETECTOR_FAILURE = "detector_failure"


@dataclass
class CallCost:
    kind: str  # leaf_agent | rewrite | routing | stale_fix | missing_page | recluster
    target: str
    seconds: float
    usage: dict[str, Any] | None = None
    error: str | None = None


@dataclass
class PageVerdict:
    page: str
    verdict: str  # no-op | patch | rewrite | create | delete
    reason: str = ""
    by_leaf: str = ""
    changed_on_disk: bool | None = None


@dataclass
class UpdateRecord:
    started_at: str = field(default_factory=lambda: time.strftime("%Y-%m-%dT%H:%M:%S%z"))
    finished_at: str | None = None
    # 默认 None 而非 OUTCOME_INCREMENTAL：orchestrator 只在四条正常结局路径显式赋值；
    # 中途熔断/崩溃经 finally 落盘时若带默认 incremental，会把未完成轮谎报成增量完成。
    outcome: str | None = None
    options: dict[str, Any] = field(default_factory=dict)
    revision: dict[str, Any] = field(default_factory=dict)  # old/new commit, repo path
    diff: dict[str, Any] = field(default_factory=dict)
    repair: dict[str, Any] = field(default_factory=dict)
    reclustered: list[list[str]] = field(default_factory=list)
    reports: dict[str, Any] = field(default_factory=dict)
    # Step 3a: effective owners given to changed components no leaf tracks
    ownership: list[dict[str, Any]] = field(default_factory=list)
    active: list[dict[str, Any]] = field(default_factory=list)  # {leaf, mode, order}
    write_sets: dict[str, list[str]] = field(default_factory=dict)
    fallback: dict[str, Any] = field(default_factory=dict)
    verdicts: list[dict[str, Any]] = field(default_factory=list)
    pages_written: list[str] = field(default_factory=list)
    pages_removed: list[str] = field(default_factory=list)
    write_set_violations: list[dict[str, Any]] = field(default_factory=list)
    stale_scan: dict[str, Any] = field(default_factory=dict)
    calls: list[dict[str, Any]] = field(default_factory=list)
    detector_notes: list[str] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)
    wall_seconds: float | None = None
    usage_report: dict[str, Any] | None = None
    run_id: str = field(default_factory=lambda: str(uuid.uuid4()))

    def add_call(self, cost: CallCost) -> None:
        self.calls.append(asdict(cost))

    def add_verdict(self, v: PageVerdict) -> None:
        self.verdicts.append(asdict(v))

    def summary(self) -> dict[str, Any]:
        usage_total: dict[str, float] = {}
        for c in self.calls:
            for k, v in (c.get("usage") or {}).items():
                if isinstance(v, (int, float)):
                    usage_total[k] = usage_total.get(k, 0) + v
        return {
            "run_id": self.run_id,
            "started_at": self.started_at,
            "outcome": self.outcome,
            "finished_at": self.finished_at,
            "rung": self.options.get("rung"),
            "revision": self.revision,
            "diff_counts": self.diff.get("counts", {}),
            "n_active": len(self.active),
            "n_adopted": len(self.ownership),
            "n_adopted_by_agent": sum(
                1 for a in self.ownership if str(a.get("rule", "")).startswith("4:")
            ),
            "fallback": self.fallback,
            "n_calls": self.usage_report["n_calls"] if self.usage_report else len(self.calls),
            "usage_total": self.usage_report["totals"] if self.usage_report else usage_total,
            "usage": self.usage_report,
            "pages_written": sorted(set(self.pages_written)),
            "pages_removed": sorted(set(self.pages_removed)),
            "wall_seconds": self.wall_seconds,
        }

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    def save(self, docs_dir: str) -> str:
        path = os.path.join(docs_dir, RECORD_FILENAME)
        with open(path, "w", encoding="utf-8") as f:
            json.dump(self.to_dict(), f, indent=2, ensure_ascii=False, default=str)
        return path


def compact_update_summary(summary: dict[str, Any]) -> dict[str, Any]:
    out = dict(summary)
    usage = out.get("usage")
    if isinstance(usage, dict) and "calls" in usage:
        out["usage"] = {k: v for k, v in usage.items() if k != "calls"}
    return out


def append_update_history(
    meta: dict[str, Any],
    summary: dict[str, Any],
    prior_history: list[dict[str, Any]] | None = None,
) -> None:
    compact = compact_update_summary(summary)
    history = meta.get("update_history")
    base = list(history) if isinstance(history, list) and history else (
        list(prior_history) if isinstance(prior_history, list) else []
    )
    run_id = compact.get("run_id")
    kept = [
        compact_update_summary(item) if isinstance(item, dict) else item
        for item in base
        if not (run_id and isinstance(item, dict) and item.get("run_id") == run_id)
    ]
    kept.append(compact)
    meta["last_update"] = compact
    meta["update_history"] = kept[-HISTORY_LIMIT:]


def merge_into_metadata(
    docs_dir: str, summary: dict[str, Any], prior_history: list[dict[str, Any]] | None = None
) -> None:
    """Append ``summary`` under ``last_update`` (and a bounded ``update_history`` list).

    ``prior_history`` restores the history when the caller rewrote metadata.json
    in between (the update path regenerates it before merging).
    """
    path = os.path.join(docs_dir, "metadata.json")
    meta: dict[str, Any] = {}
    if os.path.exists(path):
        try:
            with open(path, encoding="utf-8") as f:
                meta = json.load(f) or {}
        except (OSError, json.JSONDecodeError):
            meta = {}
    append_update_history(meta, summary, prior_history=prior_history)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(meta, f, indent=4, ensure_ascii=False, default=str)
