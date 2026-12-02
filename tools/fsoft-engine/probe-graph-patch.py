"""验收探针：graph 段性能修复的**正确性与收益**（真实仓库，不花模型费）。

修复已经落进仓库内 vendor 的 FSoft 源码（vendor/fsoft-codewiki，见其 FORK.md），
不再在运行期打补丁。所以「修复前 / 修复后」由**两份源码树**对比得出：

  --fsoft-src       修复后的源码（默认 ../vendor/fsoft-codewiki）
  --baseline-src    修复前的源码（默认 ../.probe-fsoft/src，逐字节一致的上游快照）

它把同一个仓库的依赖图构建跑两遍——一次用 baseline 源码，一次用修复后源码——
然后逐项比对两份图，最后打印耗时。

判据（全部必须为真，否则退出码 2）：
  C1 组件集合完全相同（数量 + 每一个 id）
  C2 每个组件的 dependsOn 集合完全相同
  C3 每个组件的 component_type / relative_path 完全相同
  C4 叶子节点集合完全相同
  C5 两份源码确实是不同的代码（防呆：若两份 diff 为空，耗时差异没有意义）

输出一份 JSON 到 stdout；退出码 0=全过，2=判据未过，3=异常。

用法：

    python tools/fsoft-engine/probe-graph-patch.py --repo . --out /tmp/graph-patch
"""


from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import time
import traceback
from pathlib import Path

HERE = Path(__file__).parent


def parse_args(argv: list[str]) -> argparse.Namespace:
    # 内部用的子进程模式：只跑一次构建并打印 JSON（见 _build_in_subprocess）。
    if "--self-build" in argv:
        payload = json.loads(argv[argv.index("--self-build") + 1])
        sys.path.insert(0, payload["fsoft_src"])
        print(json.dumps(_build(payload["repo"], payload["out_root"], payload["tag"]), ensure_ascii=False))
        raise SystemExit(0)
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument(
        "--fsoft-src",
        default=str(HERE.parent.parent / "vendor" / "fsoft-codewiki"),
        help="修复后的源码根（默认 <repo>/vendor/fsoft-codewiki）",
    )
    p.add_argument(
        "--baseline-src",
        default=str(HERE.parent.parent / ".probe-fsoft" / "src"),
        help="修复前的源码根（默认 <repo>/.probe-fsoft/src，上游快照）",
    )
    p.add_argument("--repo", default=".", help="被分析的仓库（默认当前目录）")
    p.add_argument("--out", default=None, help="工作目录（默认系统临时目录下的随机目录）")
    return p.parse_args(argv)


def _build(repo: str, out_root: str, tag: str) -> dict:
    """在指定的 fsoft 源码树上构建一次依赖图，返回可比对的快照。"""
    from codewiki.src.config import Config
    from codewiki.src.be.dependency_analyzer import DependencyGraphBuilder

    # 必须与真实入口用同一套排除清单（vendor/、.codewiki/、孤立 gitlink）。
    # 不传则 vendor 里那份第三方源码会被当成项目源码分析——本仓实测从 595 个组件
    # 膨胀到 2188 个，耗时与图结构都不是线上看到的那个。
    # 从 source_surface 取而不是从 entry 取：entry 在模块顶层劫持 sys.stdout，
    # import 它会把本探针自己的 print 也吞掉（输出全进 stderr）。
    plugin_python = str(HERE.parent.parent / "lib" / "engine" / "python")
    if plugin_python not in sys.path:
        sys.path.append(plugin_python)
    from source_surface import source_exclude_patterns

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
        agent_instructions={"exclude_patterns": source_exclude_patterns(repo)},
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


def _build_in_subprocess(fsoft_src: str, repo: str, out_root: str, tag: str) -> dict:
    """在独立解释器里跑一次 `_build`，把结果作为 JSON 取回来。

    必须换进程：`codewiki` 一旦被 import 就进了 sys.modules，同一进程里再改
    sys.path 也不会换实现。两次构建要用两份不同的源码，只能各起一个进程。
    """
    payload = json.dumps({"fsoft_src": fsoft_src, "repo": repo, "out_root": out_root, "tag": tag})
    proc = subprocess.run(
        [sys.executable, str(Path(__file__).resolve()), "--self-build", payload],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=3600,
    )
    if proc.returncode != 0:
        raise RuntimeError(
            f"{tag} 构建失败（退出码 {proc.returncode}）：{(proc.stderr or proc.stdout or '')[-1500:]}"
        )
    line = next((ln for ln in reversed(proc.stdout.splitlines()) if ln.startswith("{")), "")
    if not line:
        raise RuntimeError(f"{tag} 构建没有输出 JSON：{(proc.stdout or '')[-800:]}")
    return json.loads(line)


def _sources_differ(left: str, right: str) -> bool:
    """两份源码树里的分析器是否真的不同（比较关键文件的字节长度与内容哈希）。"""
    names = (
        "codewiki/src/be/dependency_analyzer/analyzers/javascript.py",
        "codewiki/src/be/dependency_analyzer/analyzers/typescript.py",
        "codewiki/src/be/dependency_analyzer/analyzers/rust.py",
        "codewiki/src/be/dependency_analyzer/ast_parser.py",
    )
    for name in names:
        a = Path(left) / name
        b = Path(right) / name
        if not a.is_file() or not b.is_file():
            continue
        if a.read_bytes() != b.read_bytes():
            return True
    return False


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    fsoft_src = str(Path(args.fsoft_src).resolve())
    repo = str(Path(args.repo).resolve())
    out_root = str(Path(args.out).resolve()) if args.out else tempfile.mkdtemp(prefix="dsh-graph-patch-")

    baseline_src = str(Path(args.baseline_src).resolve())
    for label, path in (("--fsoft-src", fsoft_src), ("--baseline-src", baseline_src)):
        if not (Path(path) / "codewiki").is_dir():
            print(json.dumps({"ok": False, "error": f"{label} 下没有 codewiki/ 包：{path}"}, ensure_ascii=False))
            return 3
    if not Path(repo).is_dir():
        print(json.dumps({"ok": False, "error": f"--repo 不存在：{repo}"}, ensure_ascii=False))
        return 3
    Path(out_root).mkdir(parents=True, exist_ok=True)

    result: dict = {
        "ok": False,
        "checks": {},
        "fsoft_src": fsoft_src,
        "baseline_src": baseline_src,
        "repo": repo,
        "out": out_root,
    }
    try:
        # 两次构建必须跑在两个**独立进程**里：同一进程内先 import 哪份源码，第二份就
        # 再也不会被加载（sys.modules 已缓存 `codewiki`）。早先靠补丁只改方法实现绕开
        # 了这点，现在两边的差异在源码里，必须真的换解释器。
        baseline = _build_in_subprocess(baseline_src, repo, out_root, "baseline")
        patched = _build_in_subprocess(fsoft_src, repo, out_root, "patched")

        # C5 防呆：两份源码必须真的不同，否则耗时差异无从谈起（比如误把两边指到同一处）。
        differs = _sources_differ(baseline_src, fsoft_src)
        result["checks"]["C5_sources_differ"] = differs
        if not differs:
            result["note"] = "两份 --fsoft-src 内容相同，耗时应近似相等"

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
