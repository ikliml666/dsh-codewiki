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

用法：

    python tools/fsoft-engine/probe-graph-callsites.py <被测仓库> <fsoft-src>

退出码 0 = 边集完全相同；1 = 有差异（会打印样本）。
"""
import json
import os
import sys
import tempfile
from pathlib import Path

FSRC = Path(__file__).parent.parent.parent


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


def main(argv):
    if len(argv) != 3:
        print("用法: probe-graph-callsites.py <被测仓库> <fsoft-src>", file=sys.stderr)
        return 2
    repo = Path(argv[1]).resolve()
    fsoft = Path(argv[2]).resolve()
    sys.path.insert(0, str(fsoft))

    out_root = Path(tempfile.mkdtemp(prefix="callsite-probe-"))
    base = collect(repo, out_root, "baseline")

    sys.path.insert(0, str(FSRC / "lib" / "engine" / "python"))
    import graph_runtime

    status = graph_runtime.install()
    patched = collect(repo, out_root, "patched")

    only_base = sorted(set(base["edges"]) - set(patched["edges"]))
    only_patched = sorted(set(patched["edges"]) - set(base["edges"]))
    print(
        json.dumps(
            {
                "repo": str(repo),
                "patches_installed": all(status.values()),
                "components": len(base["components"]),
                "component_sets_equal": base["components"] == patched["components"],
                "relationships": len(base["edges"]),
                "relationship_sets_equal": base["edges"] == patched["edges"],
                "only_in_baseline": len(only_base),
                "only_in_patched": len(only_patched),
                "sample_baseline_only": only_base[:5],
                "sample_patched_only": only_patched[:5],
            },
            ensure_ascii=False,
            indent=1,
        )
    )
    return 0 if base["edges"] == patched["edges"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
