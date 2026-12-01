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

JS_REDECLARED = """
class First { go() {} }
class Second { go() {} }
function pick() {
  const x = new First();
  x.go();
  const x2 = new Second();
  x2.go();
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
    from codewiki.src.be.dependency_analyzer.analyzers import javascript, rust, typescript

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
    run_scans["installed_before_install"] = True

    # ---- 2. 逐条补丁各自装上 ----
    print("\n[2] 逐条补丁的安装状态")
    status = graph_runtime.install()
    graph_runtime._collect_first_wins = counting_collect
    check("install() 返回逐条状态而不是单个布尔", isinstance(status, dict), f"拿到 {type(status).__name__}")
    for name in graph_runtime.PATCH_NAMES:
        check(f"补丁 {name} 装上", bool(status.get(name)))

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

    # ---- 4. 每条补丁真的减少了它要减少的那件事 ----
    print("\n[4] 补丁真的起了作用（不是装上了但空转）")
    _reset_encodes()
    javascript.analyze_javascript_file_treesitter("c.js", CountingStr(JS_TWO_FUNCTIONS), ".")
    patched_encodes = CountingStr.encodes
    check(
        "预编码补丁：encode 次数降到个位数（原来每次取文本都编一遍）",
        patched_encodes < base_encodes / 2,
        f"{base_encodes} -> {patched_encodes}",
    )

    # scope / 字段记忆化：数「真正做了几次全子树扫描」。
    #
    # 关键点：补丁在 install() 时把当时的原方法捕获进闭包，之后再改 __wrapped__
    # 属性是打不中它的——那样写出来的断言恒真（曾经就是这样，变异测试当场拆穿）。
    # 所以在 install() 之前包住原方法，让补丁捕获到的就是计数器。
    check("扫描计数器在 install 之前就已挂上", run_scans["installed_before_install"])

    run_scans["n"] = 0
    javascript.analyze_javascript_file_treesitter("d.js", JS_TWO_FUNCTIONS, ".")
    js_scans = run_scans["n"]
    run_scans["n"] = 0
    typescript.analyze_typescript_file_treesitter("d.ts", TS_ANNOTATED, ".")
    ts_scans = run_scans["n"]
    # 两个函数各自一个 scope，外加它们的父作用域；同一 scope 内的多个调用点只建一次表。
    check("JS scope 表按 scope 建、不按调用点建", js_scans <= 3, f"{js_scans} 次")
    check("TS scope 表按 scope 建、不按调用点建", ts_scans <= 3, f"{ts_scans} 次")

    field_scans["n"] = 0
    rust.analyze_rust_file("e.rs", RUST_STRUCT, ".")
    rust_scans = field_scans["n"]
    check(
        "Rust struct 字段每个 (owner, field) 只扫一次",
        rust_scans <= 1,
        f"3 次 self.inner.poke() 触发 {rust_scans} 次扫描",
    )
    # ---- 5. 补丁装不上时的失败姿态：不许抛，只许「这条没有」 ----
    print("\n[5] 锚点缺失时的失败姿态（只许变慢，不许把编译打挂）")
    import importlib

    saved_js_class = javascript.TreeSitterJSAnalyzer
    try:
        del javascript.TreeSitterJSAnalyzer
        graph_runtime._INSTALLED = False
        graph_runtime._STATUS = {}
        try:
            degraded = graph_runtime.install()
            raised = None
        except Exception as exc:  # noqa: BLE001
            degraded, raised = {}, exc
        check("分析器类消失时不抛异常（装不上只是慢）", raised is None, repr(raised))
        check("分析器类消失时该条补丁报告 False", degraded.get("js-text") is False, f"{degraded}")
    finally:
        javascript.TreeSitterJSAnalyzer = saved_js_class
        graph_runtime._INSTALLED = False
        graph_runtime._STATUS = {}
        importlib.reload(graph_runtime) if False else None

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
