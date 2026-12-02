#!/usr/bin/env python3
"""测 graph 段逐文件分析的并行收益（进程 vs 线程 vs 串行）。

补丁之后逐文件分析占剩余时间的 57%-81%，且当前是串行 for 循环
（call_graph_analyzer.py:123）。用户最初的假设是"可以用多线程"，这里直接量。

只测 JS/TS/Rust 三个语言：它们的 analyze_*_file 是纯函数（返回 functions/relationships，
不读写分析器实例的跨文件状态），因此可安全并行。Python/Dart/Go/Lean 有跨文件状态
（_python_project_modules / _dart_directives / _go_visible / _reset_lean_state），不在此列。

## 这是性能探针，不是正确性探针

`_parse_one` 把读文件与分析异常都吞成返回值 0 条函数（为了量完整个仓库而不是在第一个坏文件
上崩掉），因此结果里的 `results_match` **只能说明两边解析出的函数数一致，不能作为产物
正确的证据**。正确性由 `probe-graph-patch.py`（C1–C5 + 指纹）与 `probe-graph-callsites.py`
（relationship 级）负责。
"""
import argparse
import json
import os
import sys
import time
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from pathlib import Path

FSOFT = None


def _parse_one(args):
    fsoft, repo, rel_path, language = args
    if fsoft not in sys.path:
        sys.path.insert(0, fsoft)
    full = Path(repo) / rel_path
    try:
        content = full.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return 0
    try:
        if language == "javascript":
            from codewiki.src.be.dependency_analyzer.analyzers.javascript import (
                analyze_javascript_file_treesitter as fn,
            )
        elif language == "typescript":
            from codewiki.src.be.dependency_analyzer.analyzers.typescript import (
                analyze_typescript_file_treesitter as fn,
            )
        elif language == "rust":
            from codewiki.src.be.dependency_analyzer.analyzers.rust import analyze_rust_file as fn
        else:
            return 0
        fns, rels = fn(rel_path, content, repo_path=repo)
        return len(fns)
    except Exception:
        return 0


def main(argv):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--fsoft-src", required=True)
    p.add_argument("--repo", required=True)
    p.add_argument("--workers", default="1,2,4,8")
    a = p.parse_args(argv)

    fsoft = str(Path(a.fsoft_src).resolve())
    repo = str(Path(a.repo).resolve())
    sys.path.insert(0, fsoft)
    sys.path.insert(0, str(Path(__file__).parent.parent.parent / "lib" / "engine" / "python"))

    # 复用上游的文件发现，保证文件集与真实构建一致
    from codewiki.src.be.dependency_analyzer.analysis.analysis_service import AnalysisService

    svc = AnalysisService()
    structure = svc._analyze_structure(
        repo, include_patterns=None, exclude_patterns=None, use_gitignore=True
    )
    # 用上游自己的 extract_code_files，保证拿到的文件集与真实构建完全一致
    # （file_tree 是目录树 dict，不是 code_files 列表）。
    files = [
        (f["path"], f["language"])
        for f in svc.call_graph_analyzer.extract_code_files(structure["file_tree"])
        if f["language"] in ("javascript", "typescript", "rust")
    ]
    tasks = [(fsoft, repo, rel, lang) for rel, lang in files]

    base_start = time.time()
    total_fns = 0
    for t in tasks:
        total_fns += _parse_one(t)
    serial = time.time() - base_start

    out = {
        "repo": repo,
        "files": len(tasks),
        "by_language": {
            lang: sum(1 for _, l in files if l == lang) for lang in ("javascript", "typescript", "rust")
        },
        "functions_found": total_fns,
        "serial_seconds": round(serial, 3),
        "runs": [],
    }

    for w in [int(x) for x in a.workers.split(",") if x.strip()]:
        if w <= 0 or len(tasks) == 0:
            continue
        for kind, pool_cls in (("thread", ThreadPoolExecutor), ("process", ProcessPoolExecutor)):
            try:
                start = time.time()
                got = 0
                with pool_cls(max_workers=w) as pool:
                    for n in pool.map(_parse_one, tasks, chunksize=max(1, len(tasks) // (w * 4) or 1)):
                        got += n
                sec = time.time() - start
                out["runs"].append(
                    {
                        "kind": kind,
                        "workers": w,
                        "seconds": round(sec, 3),
                        "speedup_vs_serial": round(serial / sec, 2) if sec > 0 else None,
                        "functions_found": got,
                        "results_match": got == total_fns,
                    }
                )
            except Exception as exc:
                out["runs"].append({"kind": kind, "workers": w, "error": str(exc)[:200]})

    print(json.dumps(out, ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
