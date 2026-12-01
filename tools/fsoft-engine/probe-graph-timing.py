#!/usr/bin/env python3
"""在任意仓库上单独测量 graph 段耗时（不依赖 DSH、不需要模型）。

用途：判断某个语言的分析器在**真实仓库**上的实际开销，而不用整轮编译。
和 probe-graph-patch.py 的分工：那个验「补丁对不对」，这个量「谁慢」。

用法：

    python tools/fsoft-engine/probe-graph-timing.py \
        --fsoft-src ../.probe-fsoft/src --patch \
        --repo "../Wxxy-CampusLogin" --out /tmp/gt

`--patch` 装插件侧的 graph_runtime 补丁；不传则测原始上游。
`--per-language` 额外按语言汇总每个文件的解析耗时（只统计最慢的 15 个文件）。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
import time
import traceback
from collections import defaultdict
from pathlib import Path

HERE = Path(__file__).parent


def parse_args(argv: list[str]) -> argparse.Namespace:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--fsoft-src", required=True, help="FSoft 源码根目录（其下应有 codewiki/ 包）")
    p.add_argument("--repo", required=True, help="被测量的仓库")
    p.add_argument("--out", default=None, help="工作目录（默认系统临时目录）")
    p.add_argument("--patch", action="store_true", help="安装插件侧 graph_runtime 补丁后再测")
    p.add_argument("--per-language", action="store_true", help="按语言汇总单文件解析耗时")
    p.add_argument("--top", type=int, default=15, help="--per-language 时列出最慢的 N 个文件")
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    fsoft_src = str(Path(args.fsoft_src).resolve())
    repo = str(Path(args.repo).resolve())
    out_root = str(Path(args.out).resolve()) if args.out else tempfile.mkdtemp(prefix="dsh-graph-timing-")

    if not (Path(fsoft_src) / "codewiki").is_dir():
        print(json.dumps({"ok": False, "error": f"--fsoft-src 下没有 codewiki/ 包：{fsoft_src}"}, ensure_ascii=False))
        return 3
    if not Path(repo).is_dir():
        print(json.dumps({"ok": False, "error": f"--repo 不存在：{repo}"}, ensure_ascii=False))
        return 3

    sys.path.insert(0, fsoft_src)
    if args.patch:
        plugin_python = HERE.parent.parent / "lib" / "engine" / "python"
        if not (plugin_python / "graph_runtime.py").is_file():
            print(json.dumps({"ok": False, "error": f"找不到 graph_runtime.py：{plugin_python}"}, ensure_ascii=False))
            return 3
        sys.path.insert(0, str(plugin_python))

    per_file: list[tuple[float, str, str]] = []

    try:
        from codewiki.src.config import Config
        from codewiki.src.be.dependency_analyzer import DependencyGraphBuilder

        if args.patch:
            from graph_runtime import install as install_graph_runtime

            install_graph_runtime()

        if args.per_language:
            # 每文件计时靠包一层 _analyze_code_file。这层包装挂在全局测量路径上，
            # 所以 --per-language 下的 `seconds` 含每文件一次 perf_counter 调用的开销
            # （量级是微秒，相对整体可忽略，但不是零）；要量纯净的全局耗时不要带这个开关。
            from codewiki.src.be.dependency_analyzer.analysis import call_graph_analyzer as cga

            original = cga.CallGraphAnalyzer._analyze_code_file

            def timed(self, repo_dir, file_info):
                t = time.perf_counter()
                result = original(self, repo_dir, file_info)
                per_file.append((round(time.perf_counter() - t, 3), str(file_info.get("path")), str(file_info.get("language"))))
                return result

            cga.CallGraphAnalyzer._analyze_code_file = timed

        Path(out_root).mkdir(parents=True, exist_ok=True)
        cfg = Config(
            repo_path=repo,
            output_dir=os.path.join(out_root, "temp"),
            dependency_graph_dir=os.path.join(out_root, "temp", "dependency_graphs"),
            docs_dir=out_root,
            max_depth=2,
            llm_base_url="not-needed",
            llm_api_key="not-needed",
            main_model="unused",
            cluster_model="unused",
            use_gitignore=True,
        )
        started = time.time()
        components, leaf_nodes = DependencyGraphBuilder(cfg).build_dependency_graph()
        seconds = round(time.time() - started, 2)

        result = {
            "ok": True,
            "repo": repo,
            "patched": bool(args.patch),
            "seconds": seconds,
            "components": len(components),
            "leaf_nodes": len(leaf_nodes),
        }

        if args.per_language and per_file:
            by_lang: dict[str, dict] = defaultdict(lambda: {"files": 0, "seconds": 0.0})
            for seconds_file, _path, lang in per_file:
                entry = by_lang[lang]
                entry["files"] += 1
                entry["seconds"] = round(entry["seconds"] + seconds_file, 3)
            result["by_language"] = dict(sorted(by_lang.items(), key=lambda kv: -kv[1]["seconds"]))
            result["slowest_files"] = [
                {"seconds": s, "path": p, "language": lang}
                for s, p, lang in sorted(per_file, reverse=True)[: args.top]
            ]
            result["parse_seconds_total"] = round(sum(s for s, _, _ in per_file), 3)

        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    except Exception as exc:  # noqa: BLE001 — 测量失败要带现场，不能静默
        print(
            json.dumps(
                {"ok": False, "error": f"{type(exc).__name__}: {exc}", "traceback": traceback.format_exc()},
                ensure_ascii=False,
                indent=2,
            )
        )
        return 3


if __name__ == "__main__":
    sys.exit(main())
