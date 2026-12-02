#!/usr/bin/env python3
"""在真实仓库上做**调用点级**比对：逐条 relationship 的 (caller, callee, call_line)。

## 为什么需要它

`probe-graph-patch.py` 的 C1-C4 与内容指纹只覆盖组件级 `dependsOn`。若某个 callee 被
悄悄换成另一个，只要两者归属同一个组件，组件级比对就看不出来——本轮的「类节点不在缓存键
里」正是这个形态：`B.poke` 被解析成 `A.poke`，不报错、不改结构、不改边数。要抓它只能
下沉到 relationship 级别逐条比。

## 怎么拿到 relationships

不重新调分析器：给 `DependencyParser._build_components_from_analysis` 套一层记录器，
截获真实入口传进去的 `call_graph_result["relationships"]`。因此这是一次正常的
`build_dependency_graph`，只是顺手把中间产物留了一份。

## 两份源码必须跑在两个进程里

`codewiki` 一旦被 import 就进了 `sys.modules`，同一进程里再改 `sys.path` 也不会换实现。
所以基线（`--baseline-src`）与被测（`--fsoft-src`）各起一个解释器。

这条不是洁癖：此前这里图省事，只在第二次 collect 前往 sys.path 里插了插件目录。补丁层
还在时那样能切换实现，补丁层删除后两次 collect 其实是同一份源码——两侧「0 差异」因此
必然成立，等于什么都没验。现在两侧各起子进程，而且会显式检查两份源码确实不同。

用法：

    # 默认：上游快照 vs 仓库内 vendor 源码
    python tools/fsoft-engine/probe-graph-callsites.py <被测仓库>

    # 显式指定两份源码
    python tools/fsoft-engine/probe-graph-callsites.py <被测仓库> \
        --fsoft-src vendor/fsoft-codewiki --baseline-src .probe-fsoft/src

退出码 0 = 边集完全相同；1 = 有差异（会打印样本）；3 = 环境问题或两份源码相同。
"""
import argparse
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

REPO_ROOT = Path(__file__).parent.parent.parent


def _exclude_patterns(repo):
    """与真实入口同一套排除清单（vendor/、.codewiki/、孤立 gitlink）。

    从 source_surface 取而不是从 entry 取：entry 在模块顶层劫持 sys.stdout，
    import 它会把本探针自己的 print 也吞掉。
    """
    plugin_python = str(REPO_ROOT / "lib" / "engine" / "python")
    if plugin_python not in sys.path:
        sys.path.append(plugin_python)
    from source_surface import source_exclude_patterns

    return source_exclude_patterns(repo)


def collect(repo, out_root, tag):
    from codewiki.src.be.dependency_analyzer.ast_parser import DependencyParser
    from codewiki.src.be.dependency_analyzer.dependency_graphs_builder import (
        DependencyGraphBuilder,
    )
    from codewiki.src.config import Config

    captured = {"relationships": None}
    original = DependencyParser._build_components_from_analysis

    def record(self, call_graph_result):
        captured["relationships"] = list(call_graph_result.get("relationships") or [])
        return original(self, call_graph_result)

    DependencyParser._build_components_from_analysis = record
    try:
        out = os.path.join(str(out_root), tag)
        cfg = Config(
            repo_path=str(repo),
            output_dir=os.path.join(out, "temp"),
            dependency_graph_dir=os.path.join(out, "temp", "dependency_graphs"),
            docs_dir=out,
            max_depth=2,
            # 图构建完全不碰模型；占位值，填真值只会让误配置变得隐蔽。
            llm_base_url="not-needed",
            llm_api_key="not-needed",
            main_model="unused",
            cluster_model="unused",
            use_gitignore=True,
            agent_instructions={"exclude_patterns": _exclude_patterns(repo)},
        )
        comps, _ = DependencyGraphBuilder(cfg).build_dependency_graph()
    finally:
        DependencyParser._build_components_from_analysis = original

    rels = captured["relationships"]
    if rels is None:
        raise RuntimeError("没有截获到 relationships——上游改了 _build_components_from_analysis 的签名？")

    def norm(rel):
        if isinstance(rel, dict):
            return (
                str(rel.get("caller", "")),
                str(rel.get("callee", "")),
                int(rel.get("call_line", 0) or 0),
            )
        return (
            str(getattr(rel, "caller", "")),
            str(getattr(rel, "callee", "")),
            int(getattr(rel, "call_line", 0) or 0),
        )

    return {
        "components": sorted((str(n.id), str(n.component_type)) for n in comps.values()),
        "edges": sorted(norm(r) for r in rels),
    }


def _collect_in_subprocess(fsoft_src, repo, out_root, tag):
    """在独立解释器里跑一次 collect，把结果作为 JSON 取回来。

    必须换进程：codewiki 进了 sys.modules 之后，同一进程里改 sys.path 不会换实现。
    """
    payload = json.dumps({"fsoft_src": fsoft_src, "repo": repo, "out_root": out_root, "tag": tag})
    proc = subprocess.run(
        [sys.executable, str(Path(__file__).resolve()), "--self-collect", payload],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=3600,
    )
    if proc.returncode != 0:
        raise RuntimeError(
            f"{tag} 采集失败（退出码 {proc.returncode}）：{(proc.stderr or proc.stdout or chr(39)+chr(39))[-1500:]}"
        )
    line = next((ln for ln in reversed(proc.stdout.splitlines()) if ln.startswith("{")), "")
    if not line:
        raise RuntimeError(f"{tag} 采集没有输出 JSON：{(proc.stdout or chr(39)+chr(39))[-800:]}")
    return json.loads(line)


def _sources_differ(left, right):
    """两份源码树里的分析器是否真的不同（比较关键文件内容）。"""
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


def main(argv):
    if "--self-collect" in argv:
        payload = json.loads(argv[argv.index("--self-collect") + 1])
        sys.path.insert(0, payload["fsoft_src"])
        result = collect(Path(payload["repo"]), payload["out_root"], payload["tag"])
        print(json.dumps(result, ensure_ascii=False))
        return 0

    p = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    p.add_argument("repo", help="被测仓库")
    p.add_argument(
        "--fsoft-src",
        default=str(REPO_ROOT / "vendor" / "fsoft-codewiki"),
        help="被测源码（默认仓库内 vendor 的源码）",
    )
    p.add_argument(
        "--baseline-src",
        default=str(REPO_ROOT / ".probe-fsoft" / "src"),
        help="基线源码（默认上游快照）",
    )
    p.add_argument("--json", action="store_true", help="只输出 JSON")
    args = p.parse_args(argv)

    repo = Path(args.repo).resolve()
    fsoft = Path(args.fsoft_src).resolve()
    baseline = Path(args.baseline_src).resolve()
    for label, path in (("--fsoft-src", fsoft), ("--baseline-src", baseline)):
        if not (path / "codewiki").is_dir():
            print(json.dumps({"ok": False, "error": f"{label} 下没有 codewiki/ 包：{path}"}, ensure_ascii=False))
            return 3
    if not repo.is_dir():
        print(json.dumps({"ok": False, "error": f"仓库不存在：{repo}"}, ensure_ascii=False))
        return 3

    # 防呆：两份源码必须真的不同，否则「0 差异」只是同一份代码跑了两遍。
    if not _sources_differ(str(baseline), str(fsoft)):
        print(
            json.dumps(
                {"ok": False, "error": "两份源码内容相同——两侧会得到同一结果，这个比对没有意义"},
                ensure_ascii=False,
            )
        )
        return 3

    out_root = Path(tempfile.mkdtemp(prefix="callsite-probe-"))
    try:
        base = _collect_in_subprocess(str(baseline), str(repo), str(out_root), "baseline")
        patched = _collect_in_subprocess(str(fsoft), str(repo), str(out_root), "patched")
    except Exception as exc:  # noqa: BLE001 — 采集失败是环境问题
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        return 3

    base_edges = {tuple(e) for e in base["edges"]}
    patched_edges = {tuple(e) for e in patched["edges"]}
    only_base = sorted(base_edges - patched_edges)
    only_patched = sorted(patched_edges - base_edges)
    comps_equal = base["components"] == patched["components"]

    result = {
        "ok": bool(comps_equal and not only_base and not only_patched),
        "sources_differ": True,
        "component_sets_equal": comps_equal,
        "relationship_sets_equal": not only_base and not only_patched,
        "relationships": len(patched_edges),
        "only_in_baseline": len(only_base),
        "only_in_patched": len(only_patched),
        "samples_only_in_baseline": only_base[:5],
        "samples_only_in_patched": only_patched[:5],
    }
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=1))
    else:
        for k, v in result.items():
            print(f"{k}: {v}")
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
