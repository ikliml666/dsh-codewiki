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

    # 修复后（默认指向仓库内 vendor 的源码）
    python tools/fsoft-engine/probe-graph-scan-scaling.py
    # 修复前（上游快照）
    python tools/fsoft-engine/probe-graph-scan-scaling.py --fsoft-src .probe-fsoft/src

    # 单语言 / JSON
    python tools/fsoft-engine/probe-graph-scan-scaling.py --lang rust --json

退出码 0 = 全部跑完；3 = 环境问题（源码树不存在等）。

**两条曲线必须各自说明来源**：默认源（vendor）量的是修复后，`.probe-fsoft/src`
（上游快照）量的是修复前。跨轮对比时两端要用同一种构造与同一份源码，否则数字没有可比性。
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
    # 必须是**局部变量** `w`，不能是实例变量 `@w`。
    # 上游 ruby.py:758 只在 receiver.type == "identifier" 时调 _receiver_class；
    # 实例变量走的是另一条分支，根本不会进那个逐层 DFS 的热点。用 @w 量出来的是
    # 一条与热点无关的曲线（k≈1.18），会把 Ruby 误判成「线性、无此问题」。
    body = "\n".join(["    w.poke"] * n)
    return (
        "class Widget\n  def poke; end\nend\n"
        "class Holder\n"
        "  def run\n"
        "    w = Widget.new\n"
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


# 语言 -> (工厂, (模块名, 入口函数名), (分析器类名, 热点方法名) 或 None)。
#
# 第三个元素是**这条曲线到底在量什么**的保证：热点方法是按调用点重复做同一份工作的
# 那一个（见 docs/graph-scan-hotspots.md）。脚本会先包一层计数器跑一次，确认它真的被
# 调用到——否则这条曲线量的是别的东西，k 值没有意义。Ruby 就是这么被判错的：用实例
# 变量 @w 构造用例时 _receiver_class 一次都不会被调用，量出来的是一条无关的浅曲线。
LANGS = {
    "js": (_js, ("javascript", "analyze_javascript_file_treesitter"),
           ("TreeSitterJSAnalyzer", "_find_new_initializer")),
    "ts": (_ts, ("typescript", "analyze_typescript_file_treesitter"),
           ("TreeSitterTSAnalyzer", "_find_declared_type")),
    "rust": (_rust, ("rust", "analyze_rust_file"),
             ("TreeSitterRustAnalyzer", "_struct_field_type")),
    "java": (_java, ("java", "analyze_java_file"),
             ("TreeSitterJavaAnalyzer", "_find_variable_type")),
    "kotlin": (_kotlin, ("kotlin", "analyze_kotlin_file"),
               ("TreeSitterKotlinAnalyzer", "_find_variable_type")),
    "csharp": (_csharp, ("csharp", "analyze_csharp_file"),
               ("TreeSitterCSharpAnalyzer", "_find_variable_type")),
    "cpp": (_cpp, ("cpp", "analyze_cpp_file"),
            ("TreeSitterCppAnalyzer", "_find_variable_type")),
    "scala": (_scala, ("scala", "analyze_scala_file"),
              ("TreeSitterScalaAnalyzer", "_find_variable_type")),
    "ruby": (_ruby, ("ruby", "analyze_ruby_file"),
             ("TreeSitterRubyAnalyzer", "_receiver_class")),
    # 下面五种实测线性，没有「按调用点重做」的热点方法，所以第三个元素是 None：
    # 它们的曲线量的是整份文件的解析成本，k<1 说明确实没有超线性项。
    "go": (_go, ("go", "analyze_go_file"), None),
    "dart": (_dart, ("dart", "analyze_dart_file"), None),
    "zig": (_zig, ("zig", "analyze_zig_file"), None),
    "php": (_php, ("php", "analyze_php_file"), None),
    "c": (_c, ("c", "analyze_c_file"), None),
}


def main(argv: list[str]) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--fsoft-src", default=str(REPO_ROOT / "vendor" / "fsoft-codewiki"),
                   help="FSoft 源码根目录（其下应有 codewiki/ 包）")
    p.add_argument("--lang", action="append", choices=sorted(LANGS),
                   help="只测这些语言（可重复）；省略则全部")
    p.add_argument("--json", action="store_true", help="只输出 JSON")
    p.add_argument(
        "--no-patch",
        action="store_true",
        help="不安装 graph 补丁，量「修复前」的原始曲线",
    )
    args = p.parse_args(argv)

    fsoft_src = Path(args.fsoft_src).resolve()
    if not (fsoft_src / "codewiki").is_dir():
        print(json.dumps({"ok": False, "error": f"{fsoft_src} 下没有 codewiki/ 包"}, ensure_ascii=False))
        return 3
    sys.path.insert(0, str(fsoft_src))
    sys.path.insert(0, str(REPO_ROOT / "lib" / "engine" / "python"))

    # 修复已经在仓库内 vendor 的源码里，所以「修复前 / 修复后」不再由运行期补丁
    # 切换，而是由 --fsoft-src 指向哪份源码决定：
    #   默认（../vendor/fsoft-codewiki）= 修复后
    #   --no-patch 会提醒你改指向 .probe-fsoft/src（逐字节一致的上游快照）
    if args.no_patch and "vendor" in fsoft_src.as_posix():
        print(
            json.dumps(
                {
                    "ok": False,
                    "error": "要量「修复前」，请把 --fsoft-src 指向 .probe-fsoft/src"
                    "（上游快照）；vendor 那份已含修复。",
                },
                ensure_ascii=False,
            )
        )
        return 3

    import importlib

    targets = args.lang or sorted(LANGS)
    results = {}
    try:
        for lang in targets:
            factory, (module_name, func_name), hotspot = LANGS[lang]
            module = importlib.import_module(
                f"codewiki.src.be.dependency_analyzer.analyzers.{module_name}"
            )
            analyze = getattr(module, func_name, None)
            if analyze is None:
                results[lang] = {"error": f"{module_name}.{func_name} 不存在"}
                continue

            # 先确认用例真的打到了热点方法。打不到就报错而不是悄悄给个 k——把一个
            # 与热点无关的数字当成「这门语言没问题」是最坏的结论形态。
            hits = 0
            hotspot_label = "（无热点方法，量整文件解析）"
            if hotspot is not None:
                cls_name, method_name = hotspot
                cls = getattr(module, cls_name, None)
                original = getattr(cls, method_name, None) if cls is not None else None
                if original is None:
                    results[lang] = {"error": f"{cls_name}.{method_name} 不存在（锚点漂移）"}
                    continue
                hotspot_label = f"{cls_name}.{method_name}"

                def _counting(self, *a, __o=original, **kw):
                    nonlocal hits
                    hits += 1
                    return __o(self, *a, **kw)

                setattr(cls, method_name, _counting)
                try:
                    probe_source, probe_name = factory(SIZES[0])
                    analyze(probe_name, probe_source, ".")
                finally:
                    setattr(cls, method_name, original)
                if hits == 0:
                    results[lang] = {
                        "error": f"用例没有触发 {hotspot_label}（0 次调用）——这条曲线量的不是热点",
                    }
                    continue

            row = []
            for n in SIZES:
                source, filename = factory(n)
                started = time.time()
                analyze(filename, source, ".")
                row.append(round((time.time() - started) * 1000, 1))
            growth = row[-1] / row[0] if row[0] else None
            exponent = round(math.log(growth) / math.log(SIZES[-1] / SIZES[0]), 2) if growth else None
            results[lang] = {
                "ms": row,
                "size_points": list(SIZES),
                "exponent": exponent,
                "hotspot": hotspot_label,
                "hotspot_hits_at_100": hits,
            }
    except Exception as exc:  # noqa: BLE001 — 测量脚本要把现场带出去
        print(json.dumps({"ok": False, "error": f"{type(exc).__name__}: {exc}",
                          "traceback": traceback.format_exc()}, ensure_ascii=False, indent=2))
        return 3

    if args.json:
        print(json.dumps({"ok": True, "results": results}, ensure_ascii=False, indent=2))
        return 0

    print(f"{'语言':<8} {SIZES[0]:>7} {SIZES[1]:>8} {SIZES[2]:>10}   k    热点命中  热点方法")
    failed = 0
    for lang, data in sorted(results.items(), key=lambda kv: -(kv[1].get("exponent") or 0)):
        if "error" in data:
            failed += 1
            print(f"{lang:<8} 错误：{data['error']}")
            continue
        a, b, c = data["ms"]
        hits = data.get("hotspot_hits_at_100")
        hit_text = "—" if hits is None else str(hits)
        print(
            f"{lang:<8} {a:>7} {b:>8} {c:>10}   {data['exponent']:>4}  {hit_text:>8}  {data.get('hotspot', '')}"
        )
    print()
    print("k <= 1.0 线性；k > 1.2 超线性（存在按调用点重做的重复工作）")
    if failed:
        print(f"\n{failed} 门语言没量出来（见上面的错误行）——这些行的缺省不是「线性」。")
        return 1
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except Exception:
        traceback.print_exc()
        sys.exit(3)
