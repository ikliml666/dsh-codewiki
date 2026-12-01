#!/usr/bin/env python3
"""验收探针：graph 段性能补丁在**真实上游源码树**上的正确性与收益。

这个探针测的是 `lib/engine/python/graph_runtime.py` 的补丁，不是算法本身：
它把同一个仓库的依赖图构建跑两遍——一次用未打补丁的上游分析器，一次用它——
然后逐项比对两份图，最后打印耗时。

判据（全部必须为真，否则退出码 2）：
  C1 组件集合完全相同（数量 + 每一个 id）
  C2 每个组件的 dependsOn 集合完全相同
  C3 每个组件的 component_type / relative_path 完全相同
  C4 叶子节点集合完全相同
  C5 补丁确实装上了（`install()` 返回 True）

输出一份 JSON 到 stdout；退出码 0=全过，2=判据未过，3=异常。

用法：

    # 直接对当前仓库跑（补丁与未打补丁各一遍）
    python tools/fsoft-engine/probe-graph-patch.py \
        --fsoft-src ../.probe-fsoft/src \
        --repo . \
        --out /tmp/graph-patch

`--repo` 默认是当前目录；`--out` 是工作目录（依赖图落在这里，不进仓库）。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import tempfile
import time
import traceback
from pathlib import Path

HERE = Path(__file__).parent


def parse_args(argv: list[str]) -> argparse.Namespace:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--fsoft-src", required=True, help="FSoft 源码根目录（其下应有 codewiki/ 包）")
    p.add_argument("--repo", default=".", help="被分析的仓库（默认当前目录）")
    p.add_argument("--out", default=None, help="工作目录（默认系统临时目录下的随机目录）")
    return p.parse_args(argv)


def _build(repo: str, out_root: str, tag: str) -> dict:
    """在指定的 fsoft 源码树上构建一次依赖图，返回可比对的快照。"""
    from codewiki.src.config import Config
    from codewiki.src.be.dependency_analyzer import DependencyGraphBuilder

    out = os.path.join(out_root, tag)
    cfg = Config(
        repo_path=repo,
        output_dir=os.path.join(out, "temp"),
        dependency_graph_dir=os.path.join(out, "temp", "dependency_graphs"),
        docs_dir=out,
        max_depth=2,
        # 图构建完全不碰模型，这里给的是占位值，填真实值只会让误配置变得隐蔽。
        llm_base_url="not-needed",
        llm_api_key="not-needed",
        main_model="unused",
        cluster_model="unused",
        use_gitignore=True,
    )
    started = time.time()
    components, leaf_nodes = DependencyGraphBuilder(cfg).build_dependency_graph()
    seconds = round(time.time() - started, 2)

    snapshot = {}
    for cid, node in components.items():
        deps = getattr(node, "dependsOn", None)
        if deps is None:
            deps = getattr(node, "depends_on", None)
        snapshot[cid] = {
            "depends_on": sorted(str(d) for d in (deps or [])),
            "component_type": str(getattr(node, "component_type", "")),
            "relative_path": str(getattr(node, "relative_path", "")),
        }
    # 图的内容指纹：只覆盖参与比对的字段，顺序无关，便于人眼核对。
    blob = json.dumps(
        {"components": snapshot, "leaf_nodes": sorted(leaf_nodes)},
        sort_keys=True,
        ensure_ascii=False,
        separators=(",", ":"),
    )
    return {
        "seconds": seconds,
        "component_count": len(components),
        "leaf_count": len(leaf_nodes),
        "snapshot": snapshot,
        "leaf_nodes": sorted(leaf_nodes),
        "fingerprint": hashlib.sha256(blob.encode("utf-8")).hexdigest()[:16],
    }


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    fsoft_src = str(Path(args.fsoft_src).resolve())
    repo = str(Path(args.repo).resolve())
    out_root = str(Path(args.out).resolve()) if args.out else tempfile.mkdtemp(prefix="dsh-graph-patch-")

    if not (Path(fsoft_src) / "codewiki").is_dir():
        print(json.dumps({"ok": False, "error": f"--fsoft-src 下没有 codewiki/ 包：{fsoft_src}"}, ensure_ascii=False))
        return 3
    if not Path(repo).is_dir():
        print(json.dumps({"ok": False, "error": f"--repo 不存在：{repo}"}, ensure_ascii=False))
        return 3

    # 插件侧的运行期补丁目录必须在 sys.path 上：被验收的对象就是它
    # （lib/engine/python/graph_runtime.py），而不是 FSoft 源码树里的任何东西。
    plugin_python = HERE.parent.parent / "lib" / "engine" / "python"
    if not (plugin_python / "graph_runtime.py").is_file():
        print(json.dumps({"ok": False, "error": f"找不到 graph_runtime.py：{plugin_python}"}, ensure_ascii=False))
        return 3
    sys.path.insert(0, str(plugin_python))
    sys.path.insert(0, fsoft_src)
    Path(out_root).mkdir(parents=True, exist_ok=True)

    result: dict = {"ok": False, "checks": {}, "fsoft_src": fsoft_src, "repo": repo, "out": out_root}
    try:
        # 基线：不装补丁，直接在未修改的分析器上跑一遍。
        baseline = _build(repo, out_root, "baseline")

        # 装补丁后在同一进程里再跑一遍。补丁只替换方法实现、不改任何状态，
        # 所以两次构建之间不需要重开进程；tree-sitter 的解析器缓存与实例无关。
        from graph_runtime import PATCH_NAMES, install as install_graph_runtime

        # C5 逐条断言：每条补丁各自装上才算过。早先这里断言的是 install() 的布尔返回，
        # 而它「至少装上一条」就算 True——某一条因上游改名被跳过时探针照旧全绿，
        # 正好漏掉「优化悄悄失效」这种最难察觉的情形。
        status = install_graph_runtime()
        result["patches"] = status
        result["checks"]["C5_patch_installed"] = all(status.get(name) for name in PATCH_NAMES)
        missing_patches = [name for name in PATCH_NAMES if not status.get(name)]
        if missing_patches:
            result["missing_patches"] = missing_patches

        patched = _build(repo, out_root, "patched")

        base_snap = baseline["snapshot"]
        patched_snap = patched["snapshot"]

        # C1 组件集合
        c1 = set(base_snap) == set(patched_snap)
        if not c1:
            result["missing_in_patched"] = sorted(set(base_snap) - set(patched_snap))[:20]
            result["extra_in_patched"] = sorted(set(patched_snap) - set(base_snap))[:20]
        result["checks"]["C1_component_set"] = c1

        # C2/C3 逐组件字段
        c2 = c3 = c1
        if c1:
            bad_deps = []
            bad_meta = []
            for cid in base_snap:
                if base_snap[cid]["depends_on"] != patched_snap[cid]["depends_on"]:
                    bad_deps.append(
                        {
                            "component": cid,
                            "baseline": base_snap[cid]["depends_on"][:10],
                            "patched": patched_snap[cid]["depends_on"][:10],
                        }
                    )
                for key in ("component_type", "relative_path"):
                    if base_snap[cid][key] != patched_snap[cid][key]:
                        bad_meta.append({"component": cid, "field": key, "baseline": base_snap[cid][key], "patched": patched_snap[cid][key]})
            c2 = not bad_deps
            c3 = not bad_meta
            if bad_deps:
                result["dep_mismatches"] = bad_deps[:20]
            if bad_meta:
                result["meta_mismatches"] = bad_meta[:20]
        result["checks"]["C2_dependencies"] = c2
        result["checks"]["C3_component_metadata"] = c3

        # C4 叶子集合
        c4 = baseline["leaf_nodes"] == patched["leaf_nodes"]
        if not c4:
            result["leaf_only_baseline"] = sorted(set(baseline["leaf_nodes"]) - set(patched["leaf_nodes"]))[:20]
            result["leaf_only_patched"] = sorted(set(patched["leaf_nodes"]) - set(baseline["leaf_nodes"]))[:20]
        result["checks"]["C4_leaf_nodes"] = c4

        result["baseline"] = {
            "seconds": baseline["seconds"],
            "components": baseline["component_count"],
            "leaves": baseline["leaf_count"],
            "fingerprint": baseline["fingerprint"],
        }
        result["patched"] = {
            "seconds": patched["seconds"],
            "components": patched["component_count"],
            "leaves": patched["leaf_count"],
            "fingerprint": patched["fingerprint"],
        }
        if patched["seconds"] > 0:
            result["speedup"] = round(baseline["seconds"] / patched["seconds"], 2)

        result["ok"] = all(result["checks"].values())
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0 if result["ok"] else 2
    except Exception as exc:  # noqa: BLE001 — 探针要把现场带出去，而不是静默失败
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
