"""独立检索分析入口：只读源码，stdout 只输出检索 JSON，不进入 Wiki 生成管线。"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from source_surface import source_exclude_patterns  # noqa: E402

from codewiki.src.be.dependency_analyzer.analysis.analysis_service import AnalysisService  # noqa: E402


def analyze(repo: str) -> dict:
    service = AnalysisService()
    structure = service._analyze_structure(
        repo,
        include_patterns=None,
        exclude_patterns=source_exclude_patterns(repo),
        use_gitignore=True,
    )
    result = service._analyze_call_graph(structure["file_tree"], repo)
    component_fields = (
        "id", "name", "component_type", "relative_path",
        "start_line", "end_line", "language",
    )
    relationship_fields = ("caller", "callee", "call_line", "is_resolved")
    return {
        "schemaVersion": 1,
        "components": [
            {
                **{key: item.get(key) for key in component_fields},
                "relative_path": str(item.get("relative_path", "")).replace("\\", "/"),
            }
            for item in result.get("functions", [])
        ],
        "calls": [
            {key: item.get(key) for key in relationship_fields}
            for item in result.get("relationships", [])
        ],
        "coverage": {
            "sourceFiles": len(result.get("source_files", [])),
            "unsupportedFiles": result.get("call_graph", {}).get("unsupported_files", 0),
            "supportedLanguages": result.get("call_graph", {}).get("supported_languages", []),
        },
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", required=True)
    args = parser.parse_args()
    try:
        result = analyze(str(Path(args.repo).resolve()))
    except Exception as exc:  # 进程边界：把分析失败转成非零退出与可读 stderr。
        print(f"SEARCH_ANALYSIS_FAILED: {exc}", file=sys.stderr)
        return 1
    sys.stdout.write(json.dumps(result, ensure_ascii=False, separators=(",", ":")))
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
