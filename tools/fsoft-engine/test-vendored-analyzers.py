#!/usr/bin/env python3
"""vendored 分析器的行为回归：以**上游快照为参照**逐项比对产物。

## 这个文件替代了什么

性能修复原先写在运行期补丁层，配套 test-graph-runtime.py 用 48 项断言 + 13 条变异
验证补丁。补丁层退役后那套测试被一起删掉了——但其中有一半根本不是在测补丁，而是在测
**优化后的分析器与本该等价的语义**：

  * Java 两个类各有同名字段时的字段初始化表达式（类节点必须在缓存键里）
  * Scala 同一方法内同名 val 声明前后的调用（位置桶）
  * C++ 嵌套块里的同名变量（最内层块做键）
  * JS 同一 scope 重复声明的 LIFO 顺序
  * TS 里 new 表达式优先于类型标注

这些是 vendor 源码也必须满足的语义，删掉它们等于在源码化过程中丢了覆盖。本文件把它们
拿回来，改成与上游快照逐项比对。

## 为什么以上游为参照而不是写死期望值

写死期望值要我先相信自己对每个用例的产物判断是对的——而上一轮已经证明过这种自信会错
（把 Ruby 判成「线性、无此问题」，只是因为用例没触发热点）。上游快照是「未优化的同一个
算法」，在它自身上跑出来的产物就是这份用例的正确答案。两边不同，一定是优化改坏了语义。

## 两份源码必须跑在两个进程里

`codewiki` 进了 sys.modules 之后，同一进程里改 sys.path 不会换实现。所以每份源码各起
一个解释器跑全部用例，再在父进程比对。

用法：

    python tools/fsoft-engine/test-vendored-analyzers.py
    python tools/fsoft-engine/test-vendored-analyzers.py --json

退出码 0 = 全部用例两边一致；1 = 有差异；3 = 环境问题。
"""
from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).parent
REPO_ROOT = HERE.parent.parent
# ---- 用例：每个都是「会踩到某条缓存键语义」的最小源码 ----

# Java：两个类各有同名字段 w，分别指向 A 与 B，调用点在**字段初始化表达式**里
# （不在任何方法内）。缓存键里丢了类节点，第二个调用点会复用第一个的答案，
# B.poke 被静默换成 A.poke。
JAVA_FIELD_INIT = """
class A { void poke() {} }
class B { void poke() {} }
class Holder1 {
  private A w = new A();
  private Object v = w.poke();
}
class Holder2 {
  private B w = new B();
  private Object v = w.poke();
}
"""

# Scala：同一个方法内，w 在声明前解析到类字段 FieldType，声明后解析到局部 LocalType。
# 只按 (方法, 变量名) 缓存会把第一个答案复用到第二个调用点。
SCALA_POSITION = """
class FieldType { def poke(): Unit = {} }
class LocalType { def poke(): Unit = {} }
class Holder {
  val w: FieldType = new FieldType()
  def run(): Unit = {
    w.poke()
    val w = new LocalType()
    w.poke()
  }
}
"""

# C++：外层与内层块各声明一个同名变量、指向不同类型。逐层祖先链搜索会先命中内层，
# 所以内层调用点必须解析成 Inner，外层调用点解析成 Outer。
CPP_NESTED = """
class Outer { public: void poke() {} };
class Inner { public: void poke() {} };
class Holder {
public:
  void run() {
    Outer w;
    w.poke();
    {
      Inner w;
      w.poke();
    }
    w.poke();
  }
};
"""

# JavaScript：同一 scope 里把 x 声明两次。原实现是 LIFO 栈遍历（子节点逆序），
# 所以命中**后**出现的 Second。表若取了先出现的那条，调用目标就静默换了。
JS_REDECLARED = """
class First { go() {} }
class Second { go() {} }
function pick() {
  const x = new First();
  const x = new Second();
  x.go();
}
"""

# TypeScript：同一个变量既有类型标注又由 new 初始化。上游让 new 表达式优先，
# 所以必须解析成 Fresh 而不是 Store。
TS_NEW_OVER_ANNOTATION = """
class Store { save(): void {} }
class Fresh { save(): void {} }
function a() {
  const s: Store = new Fresh();
  s.save();
}
"""

# 各语言一份普通用例，确保基本路径也在比对范围内。
JAVA_CALLS = """
class Widget { void poke() {} }
class Holder {
  void run() {
    Widget w = new Widget();
    w.poke();
    w.poke();
  }
}
"""
KOTLIN_CALLS = """
class Widget { fun poke() {} }
class Holder {
  fun run() {
    val w = Widget()
    w.poke()
    w.poke()
  }
}
"""
CSHARP_CALLS = """
class Widget { void Poke() {} }
class Holder {
  void Run() {
    Widget w = new Widget();
    w.Poke();
    w.Poke();
  }
}
"""
CPP_CALLS = """
class Widget { public: void poke() {} };
class Holder {
public:
  void run() {
    Widget w;
    w.poke();
    w.poke();
  }
};
"""
SCALA_CALLS = """
class Widget { def poke(): Unit = {} }
class Holder {
  def run(): Unit = {
    val w = new Widget()
    w.poke()
    w.poke()
  }
}
"""
RUBY_CALLS = """
class Widget
  def poke; end
end
class Holder
  def run
    w = Widget.new
    w.poke
    w.poke
  end
end
"""
# 两个结构体都有同名字段 `inner`，但类型不同。缓存键若只留字段名（丢了 owner），
# 第二个结构体的调用点会复用第一个的答案，Widget2.poke 被静默换成 Widget1.poke。
RUST_STRUCT = """
struct Widget1 { }
struct Widget2 { }
impl Widget1 { fn poke(&self) {} }
impl Widget2 { fn poke(&self) {} }
struct Holder1 { inner: Widget1 }
struct Holder2 { inner: Widget2 }
impl Holder1 {
    fn run(&self) {
        self.inner.poke();
        self.inner.poke();
    }
}
impl Holder2 {
    fn run(&self) {
        self.inner.poke();
        self.inner.poke();
    }
}
"""
JS_CALLS = """
class Alpha { save() {} }
function one() {
  const store = new Alpha();
  store.save();
  store.save();
}
"""
TS_CALLS = """
class Store { save(): void {} }
function a() {
  const s = new Store();
  s.save();
  s.save();
}
"""

# (用例名, 分析器模块, 入口函数, 文件名, 源码)
CASES = (
    ("java-field-init", "java", "analyze_java_file", "FieldInit.java", JAVA_FIELD_INIT),
    ("java-calls", "java", "analyze_java_file", "Calls.java", JAVA_CALLS),
    ("kotlin-calls", "kotlin", "analyze_kotlin_file", "Calls.kt", KOTLIN_CALLS),
    ("csharp-calls", "csharp", "analyze_csharp_file", "Calls.cs", CSHARP_CALLS),
    ("cpp-nested", "cpp", "analyze_cpp_file", "Nested.cpp", CPP_NESTED),
    ("cpp-calls", "cpp", "analyze_cpp_file", "Calls.cpp", CPP_CALLS),
    ("scala-position", "scala", "analyze_scala_file", "Position.scala", SCALA_POSITION),
    ("scala-calls", "scala", "analyze_scala_file", "Calls.scala", SCALA_CALLS),
    ("ruby-calls", "ruby", "analyze_ruby_file", "calls.rb", RUBY_CALLS),
    ("rust-struct", "rust", "analyze_rust_file", "s.rs", RUST_STRUCT),
    ("js-redeclared", "javascript", "analyze_javascript_file_treesitter", "redecl.js", JS_REDECLARED),
    ("js-calls", "javascript", "analyze_javascript_file_treesitter", "calls.js", JS_CALLS),
    ("ts-new-over-annotation", "typescript", "analyze_typescript_file_treesitter", "new.ts", TS_NEW_OVER_ANNOTATION),
    ("ts-calls", "typescript", "analyze_typescript_file_treesitter", "calls.ts", TS_CALLS),
)

def _run_all_cases(fsoft_src):
    """在一份源码上跑全部用例，返回 {用例名: 产物}。"""
    sys.path.insert(0, fsoft_src)
    out = {}
    for name, module_name, entry, filename, source in CASES:
        module = __import__(
            "codewiki.src.be.dependency_analyzer.analyzers." + module_name, fromlist=["x"]
        )
        nodes, rels = getattr(module, entry)(filename, source, ".")
        out[name] = {
            # 组件只比 id + 类型：这两项决定节点身份与分类。
            "components": sorted((str(n.id), str(n.component_type)) for n in nodes),
            # 调用关系比到 call_line：callee 被换成另一个但行号不变，正是最隐蔽的形态。
            "edges": sorted(
                (str(r.caller), str(r.callee), int(r.call_line or 0)) for r in rels
            ),
        }
    return out


def _run_in_subprocess(fsoft_src):
    """在独立解释器里跑一遍全部用例，把产物取回来。

    必须换进程：codewiki 进了 sys.modules 之后，同一进程里改 sys.path 不会换实现。
    """
    # 用 mkdtemp 而不是 mkstemp：Windows 上 mkstemp 返回的 fd 一直开着，
    # 再去写那个路径会报 WinError 32（另一个程序正在使用此文件）。
    work = Path(tempfile.mkdtemp(prefix="vendored-analyzers-"))
    payload_path = work / "payload.json"
    out_path = work / "out.json"
    try:
        payload_path.write_text(json.dumps({"fsoft_src": fsoft_src}), encoding="utf-8")
        proc = subprocess.run(
            [
                sys.executable,
                str(Path(__file__).resolve()),
                "--self-run",
                str(payload_path),
                str(out_path),
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=1800,
        )
        if proc.returncode != 0:
            raise RuntimeError(
                fsoft_src + " 跑用例失败（退出码 " + str(proc.returncode) + "）："
                + (proc.stderr or proc.stdout or "")[-1500:]
            )
        return json.loads(out_path.read_text(encoding="utf-8"))
    finally:
        shutil.rmtree(work, ignore_errors=True)


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv

    if "--self-run" in argv:
        i = argv.index("--self-run")
        payload = json.loads(Path(argv[i + 1]).read_text(encoding="utf-8"))
        result = _run_all_cases(payload["fsoft_src"])
        Path(argv[i + 2]).write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
        return 0

    p = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    p.add_argument(
        "--fsoft-src",
        default=str(REPO_ROOT / "vendor" / "fsoft-codewiki"),
        help="被测源码（默认仓库内 vendor 的源码）",
    )
    p.add_argument(
        "--baseline-src",
        default=str(REPO_ROOT / ".probe-fsoft" / "src"),
        help="参照源码（默认上游快照）",
    )
    p.add_argument("--json", action="store_true", help="只输出 JSON")
    args = p.parse_args(argv)

    baseline_src = str(Path(args.baseline_src).resolve())
    fsoft_src = str(Path(args.fsoft_src).resolve())
    for label, path in (("--fsoft-src", fsoft_src), ("--baseline-src", baseline_src)):
        if not (Path(path) / "codewiki").is_dir():
            print(
                json.dumps(
                    {"ok": False, "error": label + " 下没有 codewiki/ 包：" + path},
                    ensure_ascii=False,
                )
            )
            return 3

    try:
        baseline = _run_in_subprocess(baseline_src)
        vendored = _run_in_subprocess(fsoft_src)
    except Exception as exc:  # noqa: BLE001 — 跑不起来是环境问题
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        return 3

    failures = []
    # 每条用例必须两边都有产物：缺一条说明该用例根本没跑到（比如入口改名），
    # 那会让「一致」变成空真。同理参照侧产物为空时比对没有意义。
    for name, _module, _entry, _filename, _source in CASES:
        b = baseline.get(name)
        v = vendored.get(name)
        if b is None or v is None:
            failures.append({"case": name, "reason": "某一侧没有产物（用例没跑到）"})
            continue
        if not b["components"] and not b["edges"]:
            failures.append(
                {
                    "case": name,
                    "reason": "参照侧产物为空——用例对上游本身就没有产出，比对没有意义",
                }
            )
            continue
        if b["components"] != v["components"]:
            only_b = sorted(set(map(tuple, b["components"])) - set(map(tuple, v["components"])))
            only_v = sorted(set(map(tuple, v["components"])) - set(map(tuple, b["components"])))
            failures.append(
                {
                    "case": name,
                    "reason": "组件不同",
                    "only_baseline": only_b[:5],
                    "only_vendored": only_v[:5],
                }
            )
        if b["edges"] != v["edges"]:
            only_b = sorted(set(map(tuple, b["edges"])) - set(map(tuple, v["edges"])))
            only_v = sorted(set(map(tuple, v["edges"])) - set(map(tuple, b["edges"])))
            failures.append(
                {
                    "case": name,
                    "reason": "调用关系不同",
                    "only_baseline": only_b[:5],
                    "only_vendored": only_v[:5],
                }
            )

    result = {"ok": not failures, "cases": len(CASES), "failures": failures}
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=1))
    else:
        failed_names = {f["case"] for f in failures}
        for name, *_rest in CASES:
            print(("  ok   " if name not in failed_names else "  FAIL ") + name)
        print()
        if failures:
            for f in failures:
                print("FAIL " + f["case"] + ": " + f["reason"])
                for k in ("only_baseline", "only_vendored"):
                    if f.get(k):
                        print("     " + k + ": " + str(f[k]))
            print(f"\n{len(failures)} 项失败 / {len(CASES)} 条用例")
        else:
            print(f"全部通过（{len(CASES)} 条用例，两边产物逐项相同）")
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
