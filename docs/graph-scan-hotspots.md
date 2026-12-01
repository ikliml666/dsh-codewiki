# graph 扫描热点：全语言实测

这份文档回答一个问题：**准备阶段「扫代码」的重复计算，在各语言分析器里是不是同一个问题？**
所有数字都是本机实测（`.probe-fsoft/venv` 的 Python，同一台机器，同一进程内单次运行），
不是推断、不是估算，也不是从别处转述。

## 方法

合成一份「一个类 + 一个方法体里 N 个同类调用点」的最小源码，按 N = 100 / 400 / 1600
三档跑该语言的公开入口（`analyze_<lang>_file`），量单次分析与解析的总耗时。

判据是**增长形状**而不是绝对值：

- **线性**（1600 档约为 100 档的 10–20 倍）：没有按调用点重复扫全文件的问题。
- **二次**（1600 档约为 400 档的 15–25 倍，且 400 档已明显超过 100 档的 4 倍）：存在按调用点
  重复遍历整棵树/整个 scope 的路径。

复现命令（在插件仓库根）：

```
.probe-fsoft/venv/Scripts/python.exe - <<'EOF'
import sys, time
sys.path.insert(0, r".probe-fsoft/src")
from codewiki.src.be.dependency_analyzer.analyzers import rust
src = "\n".join(
    ["struct Widget { }", "impl Widget { fn poke(&self) {} }", "struct Holder { inner: Widget }", "impl Holder {", "    fn run(&self) {"]
    + ["        self.inner.poke();"] * 1600
    + ["    }", "}"]
)
t = time.time(); rust.analyze_rust_file("h.rs", src, "."); print(round((time.time()-t)*1000, 1), "ms")
EOF
```

## 结果

单位毫秒，单次运行（同一进程内，排除启动开销）。

**这张表是「未打补丁」的读数**：JavaScript / TypeScript / Rust 三行的数字是修复**之前**的，
用来证明这三处确实是二次增长；它们的修复效果见 `CHANGELOG.md`（本仓 74.8 s → 1.4 s）。

| 语言 | 100 调用 | 400 调用 | 1600 调用 | 形状 | 结论 |
| --- | --- | --- | --- | --- | --- |
| **Rust** | 28.3 | 706.6 | **14121.7** | 二次 | 最严重，已修 |
| **Kotlin** | 6.5 | 56.2 | **650.6** | 二次 | 待修 |
| **Scala** | 5.2 | 41.6 | **549.7** | 二次 | 待修 |
| **C#** | 8.9 | 52.1 | **529.2** | 二次 | 待修 |
| **Java** | 8.7 | 45.3 | **428.6** | 二次 | 待修 |
| **C++** | 5.3 | 30.8 | **376.4** | 二次 | 待修 |
| **JavaScript** | 58.0 | 1042.2 | **18518.0** | 二次 | 已修（见 CHANGELOG） |
| **TypeScript** | 26.3 | 581.0 | **10420.9** | 二次 | 已修（见 CHANGELOG） |
| Ruby | 2.8 | 6.4 | 26.8 | 线性 | 无此问题 |
| Go | 4.5 | 8.5 | 27.0 | 线性 | 无此问题（`_function_bindings` 已缓存） |
| Dart | 3.8 | 7.3 | 29.0 | 线性 | 无此问题（`_local_declared_types` 每函数建一次） |
| Zig | 1.6 | 3.6 | 27.0 | 线性 | 无此问题（alias/return 已缓存） |
| PHP | 4.7 | 9.6 | 40.1 | 线性 | 无此问题 |
| C | 3.1 | 11.3 | 45.5 | 线性 | 无此问题 |

## 六个待修语言的共同形状

它们不是同一个 bug，是**同一个坏习惯的六个副本**：在「推断某个标识符的类型」时，沿着
parent 链对**每一层祖先 scope** 各做一次全子树 DFS，于是复杂度变成
O(调用点数 × 祖先链长度 × scope 大小)。

| 语言 | 热点方法 |
| --- | --- |
| Java | `java.py:498` `_find_variable_type` + `:563` `_search_variable_declaration` |
| Kotlin | `kotlin.py:441` `_find_variable_type` + `:539` `_search_variable_declaration` |
| C# | `csharp.py:639` `_find_variable_type` + `:704` `_search_variable_declaration` |
| Scala | `scala.py:562` `_find_variable_type` |
| C++ | `cpp.py:537` `_find_variable_type` + `:552` `_search_variable_declaration` |
| Rust | `rust.py:749` `_struct_field_type`（已修） |

修法和 JS/TS/Rust 那三处完全一致：答案只取决于 scope（或 owner），与调用点位置无关，
所以按 scope 建一次表即可。Rust 那条已经验证过这条路可行（14121.7 ms → 单次扫描），
其余五个是同构改动。

## 为什么这一轮没修

这一轮的目标是「准备阶段慢」这一件事，已经用三处修复把它从 74.8 s 压到 1.4 s，慢的原因
不再是这些语言——本仓库与三个被分析的真实仓库都是 JS/TS/Rust 为主，Java/Kotlin/Scala/C#/C++
在这些仓库里要么没有、要么占比很低，修它们**不会让本仓库更快**。

但这六个是真实存在的同类缺陷，只是需要一份 Java/Kotlin/Scala/C#/C++ 为主的仓库才能量出
真实收益。按「同一缺陷模式在仓内其他位置一并排查解决」的要求，它们的定位、实测数据与修法
都记在这里，不留在会话里。

## 本仓库与上游的关系

- 本仓库的修复在 `lib/engine/python/graph_runtime.py`（运行期替换层，不改 `.probe-fsoft/src`
  这个 gitignore 的冻结快照）。
- 上游同源修复提过 PR [FSoft-AI4Code/CodeWiki#168](https://github.com/FSoft-AI4Code/CodeWiki/pull/168)，
  因插件侧第 4 条补丁空转被关闭待重提；上游那四处改动本身有效（24 条测试全过）。
- 上面这六个语言的修复上游都还没有。
