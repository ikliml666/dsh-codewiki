#!/usr/bin/env python3
"""graph_runtime 补丁的自动化回归测试（不需要 DSH、不需要模型、不碰网络）。

## 为什么要有这个文件

探针 `probe-graph-patch.py` 验的是「补丁装上之后，整张图与不装时逐项相同」——它是对
**真实仓库**的一次端到端核对，跑一次要几十秒到几分钟。这种检查没法放进每次改动的
循环里，于是「补丁悄悄失效」只能靠人偶尔跑一次才发现。实际发生过两次：

  - 第 4 条补丁（ast_parser 名字索引）只建了索引、没接上任何查询点，收益为 0，
    而探针当时断言的是 `install()` 的布尔返回值（「至少装上一条」就算 True），
    所以照旧全绿。
  - `_collect_first_wins` 曾误引用已删除的参数，`NameError` 被上游的
    `except Exception` 吞掉，表现为叶子数从 66 变成 81——不是报错。

这个文件把这两类事故都变成**会变红的断言**：每条补丁各自是否装上、装上之后
结果是否与未打补丁时一致、以及每条补丁是否真的减少了它该减少的那件事
（encode 次数 / 子树遍历次数 / 字段扫描次数）。全部用手指头算得清的小输入，
单文件、零依赖、秒级。

用法：

    python tools/fsoft-engine/test-graph-runtime.py --fsoft-src .probe-fsoft/src

退出码 0 = 全过；1 = 有断言失败（逐条打印）。**不需要 pytest**。
"""
from __future__ import annotations

import argparse
import sys
import traceback
from pathlib import Path

HERE = Path(__file__).parent
REPO_ROOT = HERE.parent.parent

FAILURES: list[str] = []
PASSES = 0


def check(name: str, condition: bool, detail: str = "") -> None:
    global PASSES
    if condition:
        PASSES += 1
        print(f"  ok   {name}")
    else:
        FAILURES.append(name if not detail else f"{name} :: {detail}")
        print(f"  FAIL {name}" + (f" :: {detail}" if detail else ""))


# --------------------------------------------------------------------------
# 小输入。每个都能在纸上推出来，这样「结果一样」不是靠跑两遍互相比对得出的。
# --------------------------------------------------------------------------

JS_TWO_FUNCTIONS = """
class Alpha { save() {} }
function one() {
  const store = new Alpha();
  store.save();
  store.save();
  store.save();
  store.save();
}
function two() {
  const other = new Alpha();
  other.save();
  other.save();
  other.save();
  other.save();
}
"""

# 同一 scope 里把同一个名字声明两次。原实现是 LIFO 栈遍历（子节点逆序），所以
# 重复声明命中**后**出现的那条；补丁的表必须复刻这个顺序，否则会静默换掉调用目标。
JS_REDECLARED = """
class First { go() {} }
class Second { go() {} }
function pick() {
  const x = new First();
  const x = new Second();
  x.go();
}
"""

TS_ANNOTATED = """
class Store { save(): void {} }
class Fresh { save(): void {} }
function a() {
  const s: Store = null as any;
  s.save();
  s.save();
  s.save();
  s.save();
}
function b() {
  const f = new Fresh();
  f.save();
  f.save();
  f.save();
  f.save();
}
"""

RUST_STRUCT = """
struct Holder { inner: Widget }
struct Widget { }
impl Widget { fn poke(&self) {} }
impl Holder {
    fn run(&self) {
        self.inner.poke();
        self.inner.poke();
        self.inner.poke();
    }
}
"""


JAVA_CALLS = """
class Widget { void poke() {} }
class Holder {
  void run() {
    Widget w = new Widget();
    w.poke();
    w.poke();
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
    w.poke()
    w.poke()
  }
}
"""

CSHARP_CALLS = """
class Widget { void Poke() {} }
class Holder {
  void Run() {
    var w = new Widget();
    w.Poke();
    w.Poke();
    w.Poke();
    w.Poke();
  }
}
"""

CPP_CALLS = """
class Widget { public: void poke() {} };
class Holder {
  void run() {
    Widget w;
    w.poke();
    w.poke();
    w.poke();
    w.poke();
  }
};
"""

CPP_NESTED = """
class Outer { public: void poke() {} };
class Inner { public: void poke() {} };
void run() {
  Outer w;
  w.poke();
  {
    Inner w;
    w.poke();
  }
}
"""

SCALA_CALLS = """
class Widget { def poke(): Unit = {} }
class Holder {
  def run(): Unit = {
    val w = new Widget()
    w.poke()
    w.poke()
    w.poke()
    w.poke()
  }
}
"""

# 同名局部声明之前应命中类字段，之后才命中局部变量。只按方法节点缓存会把
# 第一次的结果错用于后一个调用点。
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

# 字段初始化表达式里的调用点**不在任何方法内**，method_node 为 None，键里只有类节点
# 能区分它属于哪个类。两个类各有同名字段 w、分别指向 A 和 B：键里丢了类节点时，第二个
# 调用点会复用第一个的答案，把 B.poke 误解析成 A.poke（实测过，见 verify 脚本的对应变异）。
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

RUBY_CALLS = """
class Widget
  def poke; end
end
class Holder
  def run
    w = Widget.new
    w.poke
    w.poke
    w.poke
    w.poke
  end
end
"""

SIX_LANG_CASES = (
    ("java-variable-type", "java", "analyze_java_file", "TreeSitterJavaAnalyzer", "_find_variable_type", "h.java", JAVA_CALLS),
    ("kotlin-variable-type", "kotlin", "analyze_kotlin_file", "TreeSitterKotlinAnalyzer", "_find_variable_type", "h.kt", KOTLIN_CALLS),
    ("csharp-variable-type", "csharp", "analyze_csharp_file", "TreeSitterCSharpAnalyzer", "_find_variable_type", "h.cs", CSHARP_CALLS),
    ("cpp-variable-type", "cpp", "analyze_cpp_file", "TreeSitterCppAnalyzer", "_find_variable_type", "h.cpp", CPP_CALLS),
    ("scala-variable-type", "scala", "analyze_scala_file", "TreeSitterScalaAnalyzer", "_find_variable_type", "h.scala", SCALA_CALLS),
    ("ruby-receiver-class", "ruby", "analyze_ruby_file", "TreeSitterRubyAnalyzer", "_receiver_class", "h.rb", RUBY_CALLS),
)


class CountingStr(str):
    """str 子类，记录 `encode` 被调用了多少次。

    补丁的核心就是把「每次取节点文本都重编码整个文件」换成「编一次」。计数是唯一
    能区分两者的可观测量：两者的返回值逐字节相同。
    """

    encodes = 0

    def encode(self, *args, **kwargs):
        CountingStr.encodes += 1
        return super().encode(*args, **kwargs)


def _reset_encodes() -> None:
    CountingStr.encodes = 0


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument(
        "--fsoft-src",
        default=str(REPO_ROOT / ".probe-fsoft" / "src"),
        help="FSoft 源码根目录（其下应有 codewiki/ 包），默认 <repo>/.probe-fsoft/src",
    )
    args = parser.parse_args(argv)

    sys.path.insert(0, str(REPO_ROOT / "lib" / "engine" / "python"))
    sys.path.insert(0, args.fsoft_src)

    import graph_runtime
    from codewiki.src.be.dependency_analyzer.analyzers import (
        csharp,
        cpp,
        java,
        javascript,
        kotlin,
        ruby,
        rust,
        scala,
        typescript,
    )
    six_modules = {"java": java, "kotlin": kotlin, "csharp": csharp, "cpp": cpp, "scala": scala, "ruby": ruby}

    # ---- 1. 未打补丁时的基线：先量出「不做任何优化」的数字 ----
    print("\n[1] 未打补丁的基线（这些数字是后面断言的分母）")
    _reset_encodes()
    base_nodes, base_rels = javascript.analyze_javascript_file_treesitter(
        "sample.js", CountingStr(JS_TWO_FUNCTIONS), "."
    )
    base_encodes = CountingStr.encodes
    check("基线确实每取一次文本就重编码一次（encode 次数远大于 1）", base_encodes > 10, f"{base_encodes} 次")

    base_ts_nodes, base_ts_rels = typescript.analyze_typescript_file_treesitter(
        "sample.ts", TS_ANNOTATED, "."
    )
    base_rust_nodes, base_rust_rels = rust.analyze_rust_file("sample.rs", RUST_STRUCT, ".")
    six_baseline = {}
    for _, lang, entry, _, _, filename, source in SIX_LANG_CASES:
        six_baseline[lang] = getattr(six_modules[lang], entry)(filename, source, ".")
    six_baseline["cpp-nested"] = cpp.analyze_cpp_file("nested.cpp", CPP_NESTED, ".")
    six_baseline["scala-position"] = scala.analyze_scala_file("position.scala", SCALA_POSITION, ".")
    six_baseline["java-field-init"] = java.analyze_java_file("fieldinit.java", JAVA_FIELD_INIT, ".")

    # ---- 1b. 在 install() 之前挂计数器 ----
    # 补丁在 install() 时把当时的原方法捕获进闭包；事后再改属性打不中它。
    # 两类计数分开，各自对应「一次全子树扫描」：
    #   - scope 表构建走模块级 _collect_first_wins（补丁按名字查它，所以 install 之后
    #     替换它仍然生效）；
    #   - Rust 字段扫描是实例方法，补丁把 install 时的原方法捕获进闭包，因此必须在
    #     install 之前包住。
    run_scans = {"n": 0, "installed_before_install": False}
    field_scans = {"n": 0}

    _orig_collect = graph_runtime._collect_first_wins

    def counting_collect(*args, **kwargs):
        run_scans["n"] += 1
        return _orig_collect(*args, **kwargs)

    _orig_struct_field_type = rust.TreeSitterRustAnalyzer._struct_field_type

    def counting_struct_field_type(self, root, owner, field_name):
        field_scans["n"] += 1
        return _orig_struct_field_type(self, root, owner, field_name)

    rust.TreeSitterRustAnalyzer._struct_field_type = counting_struct_field_type

    six_scans = {lang: 0 for _, lang, *_ in SIX_LANG_CASES}
    for _, lang, _, class_name, method_name, _, _ in SIX_LANG_CASES:
        cls = getattr(six_modules[lang], class_name)
        original = getattr(cls, method_name)
        # 优化正确时首次推断仍要调用它；用真实返回值而不是固定替身，同时验证
        # 这条接缝在补丁异常自愈后也能继续提供原始行为。
        def counting_original(self, *args, __original=original, __lang=lang, **kwargs):
            six_scans[__lang] += 1
            return __original(self, *args, **kwargs)

        setattr(cls, method_name, counting_original)

    # ---- 2. 逐条补丁各自装上 ----
    print("\n[2] 逐条补丁的安装状态")
    status = graph_runtime.install()
    graph_runtime._collect_first_wins = counting_collect
    check("install() 返回逐条状态而不是单个布尔", isinstance(status, dict), f"拿到 {type(status).__name__}")
    for name in graph_runtime.PATCH_NAMES:
        check(f"补丁 {name} 装上", bool(status.get(name)))

    # 幂等：重复 install 不能再包一层。自愈层若不把原补丁的 __dsh_* 标记搬到新 wrapper 上，
    # 各补丁的「装过了吗」判据就永远为假，每轮再调一次 install 就多叠一层包装（曾经叠到
    # 3 层，每层多一次函数调用与一次异常捕获）。这里数包装层数，让它无从叠起。
    def _wrapper_depth(fn) -> int:
        depth = 0
        while hasattr(fn, "__wrapped__"):
            fn = fn.__wrapped__
            depth += 1
        return depth

    depths_before = _wrapper_depth(javascript.TreeSitterJSAnalyzer._get_node_text)
    for _ in range(3):
        graph_runtime._INSTALLED = False
        graph_runtime._STATUS = {}
        graph_runtime.install()
        graph_runtime._collect_first_wins = counting_collect
    depths_after = _wrapper_depth(javascript.TreeSitterJSAnalyzer._get_node_text)
    check(
        "重复 install 不再叠加包装层（幂等）",
        depths_after == depths_before,
        f"{depths_before} -> {depths_after}（3 轮重复 install 后）",
    )

    # ---- 3. 装上之后，结果与基线逐项相同 ----
    print("\n[3] 装上之后产物不变")
    js_nodes, js_rels = javascript.analyze_javascript_file_treesitter(
        "sample.js", JS_TWO_FUNCTIONS, "."
    )
    check(
        "JS 节点集合不变",
        {(n.id, n.component_type) for n in js_nodes} == {(n.id, n.component_type) for n in base_nodes},
    )
    check(
        "JS 调用关系不变",
        {(r.caller, r.callee) for r in js_rels} == {(r.caller, r.callee) for r in base_rels},
        f"{sorted((r.caller, r.callee) for r in js_rels)}",
    )

    ts_nodes, ts_rels = typescript.analyze_typescript_file_treesitter("sample.ts", TS_ANNOTATED, ".")
    check(
        "TS 调用关系不变",
        {(r.caller, r.callee) for r in ts_rels} == {(r.caller, r.callee) for r in base_ts_rels},
        f"{sorted((r.caller, r.callee) for r in ts_rels)}",
    )

    rust_nodes, rust_rels = rust.analyze_rust_file("sample.rs", RUST_STRUCT, ".")
    check(
        "Rust 调用关系不变",
        {(r.caller, r.callee) for r in rust_rels} == {(r.caller, r.callee) for r in base_rust_rels},
        f"{sorted((r.caller, r.callee) for r in rust_rels)}",
    )

    # 重复声明：补丁的表若取了「先出现的那条」，这里就会由 Second 变成 First。
    redecl_nodes, redecl_rels = javascript.analyze_javascript_file_treesitter(
        "redecl.js", JS_REDECLARED, "."
    )
    redecl_targets = {r.callee for r in redecl_rels}
    check(
        "重复声明仍命中后出现的那个构造器（LIFO 遍历顺序被复刻）",
        "redecl.js::Second.go" in redecl_targets,
        f"{sorted(redecl_targets)}",
    )

    for _, lang, entry, _, _, filename, source in SIX_LANG_CASES:
        patched = getattr(six_modules[lang], entry)(filename, source, ".")
        expected = six_baseline[lang][1]
        check(
            f"{lang} 调用关系与未打补丁一致",
            [(r.caller, r.callee, r.call_line) for r in patched[1]]
            == [(r.caller, r.callee, r.call_line) for r in expected],
            f"{[(r.caller, r.callee) for r in patched[1]]}",
        )

    cpp_nested = cpp.analyze_cpp_file("nested.cpp", CPP_NESTED, ".")
    check(
        "C++ 嵌套块保留同名变量的内外层类型",
        {(r.callee, r.call_line) for r in cpp_nested[1]}
        == {(r.callee, r.call_line) for r in six_baseline["cpp-nested"][1]},
        f"{[(r.callee, r.call_line) for r in cpp_nested[1]]}",
    )
    scala_position = scala.analyze_scala_file("position.scala", SCALA_POSITION, ".")
    check(
        "Scala 同名局部声明前的调用仍解析为类字段",
        {(r.callee, r.call_line) for r in scala_position[1]}
        == {(r.callee, r.call_line) for r in six_baseline["scala-position"][1]},
        f"{[(r.callee, r.call_line) for r in scala_position[1]]}",
    )

    # 类节点必须进键：两个类各有同名字段 w、分别指向 A 与 B，两处都有调用点。
    # 键里丢了类节点时第二个会复用第一个的答案（B.poke → A.poke），这是本题最容易
    # 漏掉的失败形态——它不报错、不改结构，只把一个 callee 悄悄换成另一个。
    java_field_init = java.analyze_java_file("fieldinit.java", JAVA_FIELD_INIT, ".")
    _fi_callees = {(r.caller, r.callee, r.call_line) for r in java_field_init[1]}
    check(
        "两个类的同名字段各自解析到自己的类型（类节点在缓存键里）",
        _fi_callees == {(r.caller, r.callee, r.call_line) for r in six_baseline["java-field-init"][1]},
        f"{sorted(_fi_callees)}",
    )
    check(
        "字段初始化里的两个调用点分别命中 A.poke 与 B.poke",
        {"A.poke", "B.poke"} <= {c for _, c, _ in _fi_callees},
        f"{sorted({c for _, c, _ in _fi_callees})}",
    )

    # ---- 4. 每条补丁真的减少了它要减少的那件事 ----
    print("\n[4] 补丁真的起了作用（不是装上了但空转）")
    _reset_encodes()
    javascript.analyze_javascript_file_treesitter("c.js", CountingStr(JS_TWO_FUNCTIONS), ".")
    patched_encodes = CountingStr.encodes

    # TS 必须单独测：ts-text 是**另一条**补丁（打在 TreeSitterTSAnalyzer 上），
    # 只验 JS 的话它从装上到彻底空转都不会变红。
    _reset_encodes()
    typescript.analyze_typescript_file_treesitter("c.ts", CountingStr(TS_ANNOTATED), ".")
    patched_ts_encodes = CountingStr.encodes
    # 也卡下界：encode 次数不能是 0——那说明根本没编码，补丁把内容读丢了。
    check(
        "JS 预编码补丁：encode 次数降到个位数（原来每次取文本都编一遍）",
        0 < patched_encodes < base_encodes / 2,
        f"{base_encodes} -> {patched_encodes}",
    )
    check(
        "TS 预编码补丁：encode 次数降到个位数",
        0 < patched_ts_encodes < base_encodes / 2,
        f"{patched_ts_encodes} 次（JS 基线 {base_encodes}）",
    )

    # scope / 字段记忆化：数「真正做了几次全子树扫描」。
    #
    # 关键点：补丁在 install() 时把当时的原方法捕获进闭包，之后再改 __wrapped__
    # 属性是打不中它的——那样写出来的断言恒真（曾经就是这样，变异测试当场拆穿）。
    # 所以在 install() 之前包住原方法，让补丁捕获到的就是计数器。
    # 这里不再断言「计数器挂上了」——那只是一句无条件赋值，断言它恒真。真正的证据在
    # 下面几条：计数必须落在 [1, 上界] 区间里。

    run_scans["n"] = 0
    javascript.analyze_javascript_file_treesitter("d.js", JS_TWO_FUNCTIONS, ".")
    js_scans = run_scans["n"]
    run_scans["n"] = 0
    typescript.analyze_typescript_file_treesitter("d.ts", TS_ANNOTATED, ".")
    ts_scans = run_scans["n"]
    # 两个函数各自一个 scope，外加它们的父作用域；同一 scope 内的多个调用点只建一次表。
    #
    # 下界 1 是必需的：只写 `<= 3` 时，「补丁没接上查询点」这个事故形态（扫描 0 次）
    # 也会通过——那正是第 4 条补丁翻车的样子。上界 3 挡住「按调用点建表」（8 个调用点
    # 会建 8 次以上）。两头都卡住，这条断言才区分得开三种情形。
    check("JS scope 表按 scope 建、不按调用点建", 1 <= js_scans <= 3, f"{js_scans} 次")
    check("TS scope 表按 scope 建、不按调用点建", 1 <= ts_scans <= 3, f"{ts_scans} 次")

    field_scans["n"] = 0
    rust.analyze_rust_file("e.rs", RUST_STRUCT, ".")
    rust_scans = field_scans["n"]
    # 同样要下界：只写 `<= 1` 时「补丁没接上查询点」（扫描 0 次）也会通过。
    check(
        "Rust struct 字段每个 (owner, field) 只扫一次",
        rust_scans == 1,
        f"3 次 self.inner.poke() 触发 {rust_scans} 次扫描",
    )
    for patch_name, lang, entry, _, _, filename, source in SIX_LANG_CASES:
        six_scans[lang] = 0
        getattr(six_modules[lang], entry)(filename, source, ".")
        scans = six_scans[lang]
        check(
            f"{patch_name} 同一方法四个调用点只推断一次",
            scans == 1,
            f"实际触发原热点 {scans} 次（下界 1、上界 1）",
        )

    # ---- 5. 补丁装不上时的失败姿态：不许抛，只许「这条没有」 ----
    print("\n[5] 锚点缺失时的失败姿态（只许变慢，不许把编译打挂）")
    # 三条都验：只删 JS 类的话，TS 与 Rust 的守护从装上到失效都不会变红。
    saved_js_class = javascript.TreeSitterJSAnalyzer
    saved_ts_class = typescript.TreeSitterTSAnalyzer
    saved_rust_class = rust.TreeSitterRustAnalyzer
    try:
        del javascript.TreeSitterJSAnalyzer
        del typescript.TreeSitterTSAnalyzer
        del rust.TreeSitterRustAnalyzer
        graph_runtime._INSTALLED = False
        graph_runtime._STATUS = {}
        try:
            degraded = graph_runtime.install()
            raised = None
        except Exception as exc:  # noqa: BLE001
            degraded, raised = {}, exc
        check("分析器类消失时不抛异常（装不上只是慢）", raised is None, repr(raised))
        for patch_name in ("js-text", "ts-text", "js-receiver", "ts-declared-type", "rust-struct-fields"):
            check(f"类消失时 {patch_name} 报告 False", degraded.get(patch_name) is False, f"{degraded}")

    finally:
        javascript.TreeSitterJSAnalyzer = saved_js_class
        typescript.TreeSitterTSAnalyzer = saved_ts_class
        rust.TreeSitterRustAnalyzer = saved_rust_class
        graph_runtime._INSTALLED = False
        graph_runtime._STATUS = {}

    # 另一条路径：类**在场**，但补丁函数内部抛。上一条走的是 getattr 那层 try，
    # 这一条走的是第二个 try——两处独立的兜底，只测前者会漏掉后者。
    # （这一段之前被误写在 del 类的块里，于是 getattr 先抛、补丁函数根本没被执行，
    #   断言恒真；变异测试当场把它抓了出来。）
    real_node_text_patch = graph_runtime._patch_node_text

    def raising_patch(cls, label):
        raise AttributeError("simulated: upstream renamed an inner attribute")

    graph_runtime._patch_node_text = raising_patch
    graph_runtime._INSTALLED = False
    graph_runtime._STATUS = {}
    raised_inner = None
    try:
        try:
            inner_status = graph_runtime.install()
        except Exception as exc:  # noqa: BLE001
            inner_status, raised_inner = {}, exc
    finally:
        graph_runtime._patch_node_text = real_node_text_patch
        graph_runtime._INSTALLED = False
        graph_runtime._STATUS = {}
    check("补丁函数内部抛 AttributeError 时不外泄", raised_inner is None, repr(raised_inner))
    check(
        "补丁函数内部抛时该条报告 False",
        inner_status.get("js-text") is False,
        f"{inner_status}",
    )

    print()
    if FAILURES:
        print(f"{len(FAILURES)} 项失败 / {PASSES} 项通过")
        for item in FAILURES:
            print(f"  - {item}")
        return 1
    print(f"全部通过（{PASSES} 项）")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except Exception:
        traceback.print_exc()
        sys.exit(2)
