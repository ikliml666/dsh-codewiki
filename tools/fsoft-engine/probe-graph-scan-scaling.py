#!/usr/bin/env python3
"""按语言测量 graph 扫描的增长指数 k（`docs/graph-scan-hotspots.md` 的复现脚本）。

## 为什么要有它

那篇文档里每个数字都标注了"本机实测"，那么读者就应该能自己复现——否则那些数字只是
"作者说"。这个脚本就是复现路径：它对每种语言合成一份「一个对象 + N 个调用点」的源码，
按 N = 100/400/1600 跑该语言的公开入口，用 `log(t1600/t100)/log(16)` 反推 k。

## 用例构造为什么重要

同一门语言，两种构造给出的 k 差别很大：

  一个 new + N 次调用（本脚本的做法，贴近真实代码——一个对象被反复使用）
      JS: 71.6 / 1121.1 / 19274.6 ms  →  k = 2.08
  每行各 new 一次再调用
      JS: 14.9 /  131.3 /  1656.3 ms  →  k = 1.70

两者都超线性（都抓住了同一个重复计算），但幅度不同：后者每次 new 都让查找在最近的
声明处命中，探索得更浅。所以比较跨语言时**必须用同一种构造**，否则数字没有可比性。

用法：

    python tools/fsoft-engine/probe-graph-scan-scaling.py --fsoft-src .probe-fsoft/src
    python tools/fsoft-engine/probe-graph-scan-scaling.py --fsoft-src .probe-fsoft/src --lang rust --json

退出码 0 = 全部跑完；3 = 环境问题（源码树不存在等）。
"""
from __future__ import annotations

import argparse
import json
import math
import sys
import time
import traceback
from pathlib import Path

HERE = Path(__file__).parent
REPO_ROOT = HERE.parent.parent

SIZES = (100, 400, 1600)


# 每种语言一份「一个对象 + N 个调用点」的合成源码。返回 (源码, 文件名)。
def _js(n: int) -> tuple[str, str]:
    body = "\n".join(["  w.save();"] * n)
    return (
        "class Widget { save() {} }\n"
        "function run() {\n"
        "  const w = new Widget();\n"
        f"{body}\n"
        "}\n",
        "h.js",
    )


def _ts(n: int) -> tuple[str, str]:
    body = "\n".join(["  w.save();"] * n)
    return (
        "class Widget { save(): void {} }\n"
        "function run() {\n"
        "  const w = new Widget();\n"
        f"{body}\n"
        "}\n",
        "h.ts",
    )


def _rust(n: int) -> tuple[str, str]:
    body = "\n".join(["        self.inner.poke();"] * n)
    return (
        "struct Widget { }\n"
        "impl Widget { fn poke(&self) {} }\n"
        "struct Holder { inner: Widget }\n"
        "impl Holder {\n"
        "    fn run(&self) {\n"
        f"{body}\n"
        "    }\n"
        "}\n",
        "h.rs",
    )


def _java(n: int) -> tuple[str, str]:
    body = "\n".join(["    w.poke();"] * n)
    return (
        "class Widget { void poke() {} }\n"
        "class Holder {\n"
        "  void run() {\n"
        "    Widget w = new Widget();\n"
        f"{body}\n"
        "  }\n"
        "}\n",
        "h.java",
    )


def _kotlin(n: int) -> tuple[str, str]:
    body = "\n".join(["    w.poke()"] * n)
    return (
        "class Widget { fun poke() {} }\n"
        "class Holder {\n"
        "  fun run() {\n"
        "    val w = Widget()\n"
        f"{body}\n"
        "  }\n"
        "}\n",
        "h.kt",
    )


def _csharp(n: int) -> tuple[str, str]:
    body = "\n".join(["    w.Poke();"] * n)
    return (
        "class Widget { void Poke() {} }\n"
        "class Holder {\n"
        "  void Run() {\n"
        "    var w = new Widget();\n"
        f"{body}\n"
        "  }\n"
        "}\n",
        "h.cs",
    )


def _cpp(n: int) -> tuple[str, str]:
    body = "\n".join(["    w.poke();"] * n)
    return (
        "class Widget { public: void poke() {} };\n"
        "class Holder {\n"
        "  void run() {\n"
        "    Widget w;\n"
        f"{body}\n"
        "  }\n"
        "};\n",
        "h.cpp",
    )


def _scala(n: int) -> tuple[str, str]:
    body = "\n".join(["    w.poke()"] * n)
    return (
        "class Widget { def poke(): Unit = {} }\n"
        "class Holder {\n"
        "  def run(): Unit = {\n"
        "    val w = new Widget()\n"
        f"{body}\n"
        "  }\n"
        "}\n",
        "h.scala",
    )


def _ruby(n: int) -> tuple[str, str]:
    body = "\n".join(["    @w.poke"] * n)
    return (
        "class Widget\n  def poke; end\nend\n"
        "class Holder\n"
        "  def initialize\n    @w = Widget.new\n  end\n"
        "  def run\n"
        f"{body}\n"
        "  end\n"
        "end\n",
        "h.rb",
    )


def _go(n: int) -> tuple[str, str]:
    body = "\n".join(["  w.Poke()"] * n)
    return (
        "package main\n"
        "type Widget struct{}\n"
        "func (w Widget) Poke() {}\n"
        "func Run() {\n"
        "  w := Widget{}\n"
        f"{body}\n"
        "}\n",
        "h.go",
    )


def _dart(n: int) -> tuple[str, str]:
    body = "\n".join(["  w.poke();"] * n)
    return (
        "class Widget { void poke() {} }\n"
        "void run() {\n"
        "  var w = Widget();\n"
        f"{body}\n"
        "}\n",
        "h.dart",
    )


def _zig(n: int) -> tuple[str, str]:
    body = "\n".join(["  w.poke();"] * n)
    return (
        "const Widget = struct { fn poke(self: Widget) void {} };\n"
        "fn run() void {\n"
        "  var w = Widget{};\n"
        f"{body}\n"
        "}\n",
        "h.zig",
    )


def _php(n: int) -> tuple[str, str]:
    body = "\n".join(["  $w->poke();"] * n)
    return (
        "<?php\n"
        "class Widget { function poke() {} }\n"
        "function run() {\n"
        "  $w = new Widget();\n"
        f"{body}\n"
        "}\n",
        "h.php",
    )


def _c(n: int) -> tuple[str, str]:
    body = "\n".join(["  use(w);"] * n)
    return (
        "struct Widget { int x; };\n"
        "void run() {\n"
        "  struct Widget w;\n"
        f"{body}\n"
        "}\n",
        "h.c",
    )


# 语言 -> (工厂, 该语言分析器的入口函数名)
LANGS = {
    "js": (_js, ("javascript", "analyze_javascript_file_treesitter")),
    "ts": (_ts, ("typescript", "analyze_typescript_file_treesitter")),
    "rust": (_rust, ("rust", "analyze_rust_file")),
    "java": (_java, ("java", "analyze_java_file")),
    "kotlin": (_kotlin, ("kotlin", "analyze_kotlin_file")),
    "csharp": (_csharp, ("csharp", "analyze_csharp_file")),
    "cpp": (_cpp, ("cpp", "analyze_cpp_file")),
    "scala": (_scala, ("scala", "analyze_scala_file")),
    "ruby": (_ruby, ("ruby", "analyze_ruby_file")),
    "go": (_go, ("go", "analyze_go_file")),
    "dart": (_dart, ("dart", "analyze_dart_file")),
    "zig": (_zig, ("zig", "analyze_zig_file")),
    "php": (_php, ("php", "analyze_php_file")),
    "c": (_c, ("c", "analyze_c_file")),
}


def main(argv: list[str]) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--fsoft-src", default=str(REPO_ROOT / ".probe-fsoft" / "src"),
                   help="FSoft 源码根目录（其下应有 codewiki/ 包）")
    p.add_argument("--lang", action="append", choices=sorted(LANGS),
                   help="只测这些语言（可重复）；省略则全部")
    p.add_argument("--json", action="store_true", help="只输出 JSON")
    args = p.parse_args(argv)

    fsoft_src = Path(args.fsoft_src).resolve()
    if not (fsoft_src / "codewiki").is_dir():
        print(json.dumps({"ok": False, "error": f"{fsoft_src} 下没有 codewiki/ 包"}, ensure_ascii=False))
        return 3
    sys.path.insert(0, str(fsoft_src))

    import importlib

    targets = args.lang or sorted(LANGS)
    results = {}
    try:
        for lang in targets:
            factory, (module_name, func_name) = LANGS[lang]
            module = importlib.import_module(
                f"codewiki.src.be.dependency_analyzer.analyzers.{module_name}"
            )
            analyze = getattr(module, func_name, None)
            if analyze is None:
                results[lang] = {"error": f"{module_name}.{func_name} 不存在"}
                continue
            row = []
            for n in SIZES:
                source, filename = factory(n)
                started = time.time()
                analyze(filename, source, ".")
                row.append(round((time.time() - started) * 1000, 1))
            growth = row[-1] / row[0] if row[0] else None
            exponent = round(math.log(growth) / math.log(SIZES[-1] / SIZES[0]), 2) if growth else None
            results[lang] = {"ms": row, "size_points": list(SIZES), "exponent": exponent}
    except Exception as exc:  # noqa: BLE001 — 测量脚本要把现场带出去
        print(json.dumps({"ok": False, "error": f"{type(exc).__name__}: {exc}",
                          "traceback": traceback.format_exc()}, ensure_ascii=False, indent=2))
        return 3

    if args.json:
        print(json.dumps({"ok": True, "results": results}, ensure_ascii=False, indent=2))
        return 0

    print(f"{'语言':<8} {SIZES[0]:>7} {SIZES[1]:>8} {SIZES[2]:>10}   k")
    for lang, data in sorted(results.items(), key=lambda kv: -(kv[1].get("exponent") or 0)):
        if "error" in data:
            print(f"{lang:<8} {data['error']}")
            continue
        a, b, c = data["ms"]
        print(f"{lang:<8} {a:>7} {b:>8} {c:>10}   {data['exponent']}")
    print()
    print("k <= 1.0 线性；k > 1.2 超线性（存在按调用点重做的重复工作）")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except Exception:
        traceback.print_exc()
        sys.exit(3)
