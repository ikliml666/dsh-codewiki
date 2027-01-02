"""并发上限解析与线程上下文工具，共享给 stale-fix / 父总览 / 聚类三处并发出队。"""

from __future__ import annotations

import contextvars
import os
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from typing import Any


def read_concurrency_env(name: str, default: int = 2, low: int = 1, high: int = 8) -> int:
    """读环境变量里的并发上限；缺省或空白 → default，非整数或越界抛带变量名的 ValueError。"""
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        value = int(raw)
    except ValueError:
        raise ValueError(
            f"{name}: concurrency must be an integer in {low}..{high}, got {raw!r}"
        ) from None
    if not low <= value <= high:
        raise ValueError(f"{name}: concurrency must be in {low}..{high}, got {value}")
    return value


def pool_map_with_context(
    pool: ThreadPoolExecutor, fn: Callable[[Any], Any], items: list[Any]
) -> list[Any]:
    """线程池 worker 不继承提交线程的 ContextVar（UsageLedger.in_phase 的 phase/target
    依赖它），每个任务在提交线程 context 的独立副本里执行，账本标签才不丢、不串。"""
    base = contextvars.copy_context()
    futures = [pool.submit(base.copy().run, fn, item) for item in items]
    return [future.result() for future in futures]
