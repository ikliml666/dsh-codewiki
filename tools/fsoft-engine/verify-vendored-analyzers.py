#!/usr/bin/env python3
"""对 test-vendored-analyzers.py 做变异验证：改坏 vendor 源码，测试必须变红。

## 为什么需要它

刚写的断言全绿，不代表它有区分力——上一轮就抓到过四条恒真断言（`<= 3` 少了下界、
`installed_before_install` 是无条件赋值），它们都曾经「全绿」。这个脚本把「断言会变红」
变成可执行的事实：对源码做一处定点变异 → 跑测试 → 期望**非零退出**。任何一条变异跑出
绿色，脚本自己以非零码结束。

## 每条变异对应一条真实的失败形态

不是随便改坏一行。每条都写明它模拟什么 bug，这样变红才说明测试真的在防那个 bug。

用法：

    python tools/fsoft-engine/verify-vendored-analyzers.py

退出码 0 = 每条变异都让测试变红；1 = 有变异跑出了绿（测试无效）；3 = 环境问题。
脚本退出时一定把源码还原，包括中途失败的情形。
"""
from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).parent
REPO_ROOT = HERE.parent.parent
TEST = HERE / "test-vendored-analyzers.py"

ANALYZERS_REL = "codewiki/src/be/dependency_analyzer/analyzers"

# (说明, 文件名, 原文, 变异后)。每条说明写清它模拟什么 bug。
MUTATIONS = [
    (
        "Java 缓存键里丢掉类节点",
        "java.py",
        'scope_key(nearest_node(node, ("class_declaration",))),',
        "None,",
    ),
    (
        "Scala 缓存键里丢掉声明位置桶",
        "scala.py",
        "(*scope, position),",
        "(*scope, 0),",
    ),
    (
        "C++ 缓存键改用最外层 translation_unit",
        "cpp.py",
        'node, ("compound_statement", "field_declaration_list", "translation_unit")',
        'node, ("translation_unit",)',
    ),
    (
        # 上游是「先放进表的名字生效」（javascript.py:672 的 if name not in table）。
        # 去掉这个守卫就变成后写的覆盖先写的，重复声明解析到另一个类。
        "JS 重复声明改成后写覆盖（去掉 first-wins 守卫）",
        "javascript.py",
        "                    if name not in table:",
        "                    if True:",
    ),
    (
        # 上游让 new 表达式优先于类型标注。把 new 分支整个跳过，s: Store = new Fresh()
        # 就会解析成 Store 而不是 Fresh。
        "TS 让类型标注优先于 new 表达式",
        "typescript.py",
        "                        new_expr = self._find_child_by_type(current, \"new_expression\")",
        "                        new_expr = None",
    ),
    (
        "Rust 缓存键丢掉 owner",
        "rust.py",
        "        key = (owner, field_name)",
        "        key = field_name",
    ),
]


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    p = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    p.add_argument("--fsoft-src", default=str(REPO_ROOT / "vendor" / "fsoft-codewiki"))
    args = p.parse_args(argv)

    analyzers = Path(args.fsoft_src) / ANALYZERS_REL
    if not analyzers.is_dir():
        print("分析器目录不存在：" + str(analyzers), file=sys.stderr)
        return 3

    results = []
    for desc, filename, original_text, mutated_text in MUTATIONS:
        path = analyzers / filename
        backup = path.read_bytes()
        try:
            source = path.read_text(encoding="utf-8")
            if original_text not in source:
                print("  [!] " + desc + " —— 锚点没找到，这条变异无效（源码已变）", file=sys.stderr)
                results.append((desc, "锚点失效"))
                continue
            path.write_text(source.replace(original_text, mutated_text, 1), encoding="utf-8")
            proc = subprocess.run(
                [sys.executable, str(TEST), "--json"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                cwd=str(REPO_ROOT),
                timeout=1800,
            )
            if proc.returncode == 0:
                print("  [X] " + desc + " ... 仍然全绿（测试无效）")
                results.append((desc, "仍然全绿"))
            elif proc.returncode == 3:
                print("  [?] " + desc + " ... 环境问题：" + (proc.stderr or "")[-300:])
                results.append((desc, "环境问题"))
            else:
                print("  [v] " + desc + " ... 变红 OK")
                results.append((desc, "变红"))
        finally:
            path.write_bytes(backup)

    print()
    bad = [r for r in results if r[1] != "变红"]
    if bad:
        print(str(len(bad)) + " 条变异没有产生变红——这些断言缺乏区分力：")
        for desc, why in bad:
            print("  - " + desc + ": " + why)
        return 1
    print("全部 " + str(len(results)) + " 条变异都让测试变红——这些断言有区分力。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
