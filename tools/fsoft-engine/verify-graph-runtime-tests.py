#!/usr/bin/env python3
"""对 graph_runtime 的补丁逐个做变异，验证 test-graph-runtime.py 会因此变红。

## 为什么需要它

「每条断言都用变异验证过会变红」如果只是口头声明，读者无法复核——而恒真断言恰恰是
最容易混进去的东西：它长得跟真断言一模一样，跑起来也全绿。本轮评审就抓到过两条
（`<= 3` 少了下界、`installed_before_install` 是无条件赋值），它们都曾经"全绿"。

这个脚本把「断言会变红」变成可执行的事实：对源码做一处定点变异 → 跑测试 → 期望
**非零退出**。任何一条变异跑出绿色，脚本自己以非零码结束。

用法：

    python tools/fsoft-engine/verify-graph-runtime-tests.py --fsoft-src .probe-fsoft/src

退出码 0 = 每条变异都让测试变红（测试有区分力）；1 = 有变异跑出了绿（测试无效）；
3 = 环境问题。脚本退出时一定把源码还原，包括中途失败的情形。
"""
from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).parent
REPO_ROOT = HERE.parent.parent
TARGET = REPO_ROOT / "lib" / "engine" / "python" / "graph_runtime.py"
TEST = HERE / "test-graph-runtime.py"

# (说明, 原文, 变异后)
MUTATIONS = [
    (
        "预编码补丁退回「每次重编码整个文件」",
        '        return cached[1][node.start_byte : node.end_byte].decode("utf8")',
        '        return self.content.encode("utf8")[node.start_byte : node.end_byte].decode("utf8")',
    ),
    (
        "scope 表不写入缓存（每次调用都重建）",
        "            cache[key] = table",
        "            pass  # mutated",
    ),
    (
        "scope 表改成「后到得赢」（破坏 LIFO 先到先得）",
        "        if key is not None and key not in table:",
        "        if key is not None:",
    ),
    (
        "Rust 字段索引不缓存",
        "        value = original(self, root, owner, field_name)\n        cache[key] = value\n        return value",
        "        return original(self, root, owner, field_name)",
    ),
    (
        "Java 变量类型不缓存",
        "        if key not in cache:\n            cache[key] = original(self, node, variable_name, *args)\n        return cache[key]",
        "        return original(self, node, variable_name, *args)",
    ),
    (
        # 只删方法节点或只删类节点都测不出来：方法内的调用点由方法节点唯一确定所属类，
        # 类节点在那里是冗余的。能暴露的只有「调用点不在任何方法内」——字段初始化表达式。
        # 那时 method_node 为 None，键里再没有类节点，两个类的同名同字段就互相串味
        # （实测：B.poke 被解析成 A.poke）。
        "Java 变量类型键里丢掉类节点",
        "        class_node = _nearest_node(node, class_types)",
        "        class_node = None",
    ),
    (
        "C++ 变量类型不缓存",
        "        if key not in cache:\n            cache[key] = original(self, node, variable_name)\n        return cache[key]",
        "        return original(self, node, variable_name)",
    ),
    (
        "Scala 变量类型不缓存",
        "        if key not in cache:\n            cache[key] = original(self, node, variable_name)\n        return cache[key]\n\n    _find_variable_type.__dsh_scala_variable_type__ = True",
        "        return original(self, node, variable_name)\n\n    _find_variable_type.__dsh_scala_variable_type__ = True",
    ),
    (
        "Scala 同名声明位置索引不缓存",
        "            indexes[scope_key] = boundaries",
        "            pass  # mutated",
    ),
    (
        "Ruby 接收者类型不缓存",
        "        if key not in cache:\n            cache[key] = original(self, call_node, receiver_name)\n        return cache[key]",
        "        return original(self, call_node, receiver_name)",
    ),
    (
        "install() 退回「至少装上一条」的布尔",
        "    installed = [name for name, ok in status.items() if ok]",
        "    installed = [name for name, ok in status.items() if ok]\n    return bool(installed)",
    ),
    (
        "锚点缺失时不再兜住异常（改为直接抛）",
        "    except (AttributeError, ImportError) as exc:\n        logger.warning(\"dsh: graph 扫描补丁跳过（%s 锚点缺失：%s）\", class_name, exc)\n        return False",
        "    except (AttributeError, ImportError):\n        raise",
    ),
    (
        "自愈层不再复刻 __dsh_* 标记（install 不再幂等）",
        '        if attr_name.startswith("__dsh_"):\n            setattr(guarded, attr_name, value)',
        "        pass  # mutated",
    ),
]


def run_test(fsoft_src: str) -> tuple[int, str]:
    proc = subprocess.run(
        [sys.executable, str(TEST), "--fsoft-src", fsoft_src],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    return proc.returncode, (proc.stdout or "") + (proc.stderr or "")


def main(argv: list[str]) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--fsoft-src", default=str(REPO_ROOT / ".probe-fsoft" / "src"))
    args = p.parse_args(argv)

    if not TARGET.is_file():
        print(f"找不到 {TARGET}")
        return 3

    original = TARGET.read_text(encoding="utf-8")
    backup = Path(tempfile.mkdtemp(prefix="dsh-graph-mut-")) / "graph_runtime.py"
    shutil.copy2(TARGET, backup)

    failures: list[str] = []
    try:
        # 先确认基线是绿的：不绿的基线谈不上"变异让它变红"
        code, out = run_test(args.fsoft_src)
        if code != 0:
            print("基线测试本身就不通过，先修它再看变异：")
            print(out[-2000:])
            return 1
        print(f"基线：通过（{sum(1 for line in out.splitlines() if line.strip().startswith('ok'))} 项）")
        print()

        for index, (label, before, after) in enumerate(MUTATIONS, start=1):
            if before not in original:
                failures.append(f"{label}：源码里找不到变异锚点，变异未生效（这本身是缺陷）")
                print(f"  [{index}] {label} ... 锚点缺失")
                continue
            TARGET.write_text(original.replace(before, after, 1), encoding="utf-8")
            code, out = run_test(args.fsoft_src)
            TARGET.write_text(original, encoding="utf-8")
            red = code != 0
            failed_checks = [
                line.strip() for line in out.splitlines() if line.strip().startswith("FAIL")
            ]
            if red:
                print(f"  [{index}] {label} ... 变红 ✓  ({len(failed_checks)} 项失败)")
                for line in failed_checks[:2]:
                    print(f"        {line}")
            else:
                failures.append(f"{label}：变异后测试仍然全绿（断言对这项无区分力）")
                print(f"  [{index}] {label} ... 仍然全绿 ✗")
    finally:
        TARGET.write_text(original, encoding="utf-8")
        shutil.rmtree(backup.parent, ignore_errors=True)

    print()
    if failures:
        print(f"{len(failures)} 条变异没有被测试抓到：")
        for item in failures:
            print(f"  - {item}")
        return 1
    print(f"全部 {len(MUTATIONS)} 条变异都让测试变红——这些断言有区分力。")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except Exception:  # noqa: BLE001
        # 异常退出也要保证源码已还原（finally 已处理），这里只负责把现场打出来
        import traceback

        traceback.print_exc()
        sys.exit(3)
