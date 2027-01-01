---
title: FSoft 引擎图探针与分析器验证工具
type: module
source_files:
  - tools/fsoft-engine/probe-graph-callsites.py
  - tools/fsoft-engine/probe-graph-parallel.py
  - tools/fsoft-engine/probe-graph-patch.py
  - tools/fsoft-engine/probe-graph-scan-scaling.py
  - tools/fsoft-engine/probe-graph-timing.py
  - tools/fsoft-engine/probe-no-llm-graph.py
  - tools/fsoft-engine/test-vendored-analyzers.py
  - tools/fsoft-engine/verify-vendored-analyzers.py
tags: []
generated_by: fsoft-native
fsoft_page: Native_workspace_analysis,_search,_and_validation_toolchain/FSoft_engine_graph_probes_and_analyzer_validation_tools.md
---
# FSoft 引擎图探针与分析器验证工具

本模块是 `dsh-codewiki` 源码仓库内的 **FSoft 依赖图性能与正确性验收工具集**。它不参与编译流水线，也不随 npm 包分发（见 `package.json` 的 `files` 白名单只收录 `tools/fsoft-engine/setup-env.sh`、`constraints.txt`、`locked-requirements.txt`），而是为 `vendor/fsoft-codewiki` 这份本地 fork 的图扫描修复提供可复现的「测慢 → 加速 → 验对 → 防退化」闭环：不花模型费、不依赖 DSH 插件、直接在真实仓库或合成用例上驱动 FSoft 原生分析器。

这套工具回答四个问题：

1. **哪里慢**：`probe-graph-timing.py` 与 `probe-graph-scan-scaling.py` 分别量真实仓库的分语言耗时与合成用例的增长指数 k，定位「按调用点重做重复扫描」的热点。
2. **能不能并行**：`probe-graph-parallel.py` 正面实测线程 / 进程 / 串行逐文件分析的收益，用数据排除「多线程加速」假设。
3. **修完是否等价、是否变快**：`probe-graph-patch.py`（组件级 C1–C5 + 内容指纹）与 `probe-graph-callsites.py`（relationship 级逐条比对）把同一仓库分别跑在「修复前上游快照」与「修复后 vendor 源码」两份源码树上，逐项比对产物并给出加速比。
4. **语义覆盖是否真实有效**：`test-vendored-analyzers.py` 以上游快照为参照做 14 条行为回归，`verify-vendored-analyzers.py` 对 vendor 源码做 6 条定点变异，确保测试「会变红」而不是恒绿。

## 与系统其他部分的关系

- **被测对象**：`vendor/fsoft-codewiki`（仓库内 vendored 的 FSoft Python 引擎，其全部魔改点见 `vendor/fsoft-codewiki/FORK.md`）；对照基线是 gitignore 的 `.probe-fsoft/src`（逐字节一致的上游快照，当前 commit `bfa95b6b201a12164e8713d4a802639a1c9a6dbe`）。
- **共享排除清单**：`probe-graph-patch.py` 与 `probe-graph-callsites.py` 从 `lib/engine/python/source_surface.py` 导入 `source_exclude_patterns`，与真实入口 `entry.py` 使用同一套排除规则（`.codewiki`、`CodeWiki.md`、`vendor`、孤立 gitlink），但**刻意不 import `entry.py`**——后者在模块顶层劫持 `sys.stdout`，会把探针自己的 `print(json)` 吞掉。详见 [Python_engine_runtime_and_analyzers_source_surface_and_search](python-engine-runtime-and-analyzers-source-surface-and-search.md)。
- **运行环境**：探针必须由 `tools/fsoft-engine/setup-env.sh` 建出的独立 venv 执行（该脚本 `--no-deps` 落盘冻结快照、editable 安装 FSoft 引擎、`pip check` 验证闭合、预下载 tree-sitter grammar）；运行期 `doctor` 与 `engine-lock.json` 的关系见 [Build,_packaging_and_configuration](build-packaging-and-configuration.md)。
- **引擎侧阶段 1A 验收**：`probe-no-llm-graph.py` 直接驱动 `codewiki.mcp.tools.analysis.handle_analyze_repo`，验证完全无模型的原生依赖图链路，是引擎编排与模型链路分层定位的第一关；引擎运行时的协议与执行编排见 [Python_engine_runtime_and_analyzers](python-engine-runtime-and-analyzers.md) 与 [Engine_orchestration_and_quality_control](engine-orchestration-and-quality-control.md)。
- **现象与实测数据**：`docs/graph-scan-hotspots.md` 记录本工具集产出的全语言热点表、真实仓库加速比、多线程/多进程结论以及变异验证记录；本页侧重工具本身的机制、契约与用法。

---

## 1. 工具总览

| 脚本 | 类型 | 输入 | 核心判据 / 输出 | 退出码 |
|------|------|------|----------------|--------|
| `tools/fsoft-engine/probe-graph-timing.py` | 真实仓库耗时 | `--fsoft-src`、`--repo`、`--per-language`、`--top` | `seconds`、组件/叶子数、按语言汇总与最慢 N 个文件 | 0 成功 / 3 环境异常 |
| `tools/fsoft-engine/probe-graph-scan-scaling.py` | 合成用例增长指数 | `--fsoft-src`、`--lang`、`--json`、`--no-patch` | 14 种语言在 N=100/400/1600 的毫秒数与 `k = log(t1600/t100)/log(16)`；热点命中计数 | 0 全跑完 / 1 部分语言报错 / 3 环境异常 |
| `tools/fsoft-engine/probe-graph-parallel.py` | 并行收益实测 | `--fsoft-src`、`--repo`、`--workers` | 串行 / 线程 / 进程在 1,2,4,8 workers 下的耗时与加速比 | 0 完成（异常写入 run.error） |
| `tools/fsoft-engine/probe-graph-patch.py` | 组件级正确性 + 收益 | `--fsoft-src`、`--baseline-src`、`--repo`、`--out` | C1–C5 全真 + 指纹 + `speedup` | 0 全过 / 2 判据未过 / 3 异常 |
| `tools/fsoft-engine/probe-graph-callsites.py` | relationship 级正确性 | `<被测仓库>`、`--fsoft-src`、`--baseline-src`、`--json` | 组件集合与 `(caller, callee, call_line)` 边集逐条相同 | 0 完全一致 / 1 有差异 / 3 环境或两份源码相同 |
| `tools/fsoft-engine/probe-no-llm-graph.py` | 引擎侧阶段 1A 验收 | `--fsoft-src`、`--fixture`、`--out` | R1–R5 全真 | 0 全过 / 2 判据未过 / 3 异常 |
| `tools/fsoft-engine/test-vendored-analyzers.py` | 行为回归 | `--fsoft-src`、`--baseline-src`、`--json` | 14 条用例在两份源码上产物逐项相同 | 0 全一致 / 1 有差异 / 3 环境异常 |
| `tools/fsoft-engine/verify-vendored-analyzers.py` | 测试有效性（变异验证） | `--fsoft-src` | 6 条定点变异全部让回归测试变红 | 0 全部变红 / 1 有变异仍绿 / 3 环境异常 |

所有脚本在「源码校验失败」时都输出 JSON 并给出非零码，便于 CI 或命令行直接消费；探针不调用任何 LLM，因此不产生模型费用。

---

## 2. 架构与共同设计约束

### 2.1 两份源码、两个进程

这是整套工具最关键的约束。`codewiki` 一旦被 import 就进入 `sys.modules`，**同一进程内改 `sys.path` 不会换实现**。因此凡是做「修复前 / 修复后」比对的脚本，都必须为每个源码树各起一个独立解释器：

```mermaid
flowchart TD
  P["父进程 main()"] --> D["路径校验<br/>codewiki/ 包与仓库存在"]
  D --> S["_sources_differ / 显式防呆<br/>确认两份源码确实不同"]
  S --> C1["子进程 1：baseline<br/>--self-build / --self-collect / --self-run"]
  S --> C2["子进程 2：patched / vendored<br/>sys.path.insert(0, fsoft_src)"]
  C1 --> J1["stdout 末行 JSON<br/>快照 / 关系集 / 用例产物"]
  C2 --> J2["stdout 末行 JSON"]
  J1 --> CMP["父进程逐项比对<br/>C1-C5 / edges / components"]
  J2 --> CMP
  CMP --> RC["退出码 0 / 1 / 2 / 3"]
```

对应实现：

- `probe-graph-patch.py::_build_in_subprocess` 以 `--self-build <payload>` 重入自身，`parse_args` 在检测到该参数时先 `sys.path.insert(0, payload["fsoft_src"])` 再调用 `_build`，并把打印的最后一行 `{` 开头 JSON 作为结果；超时 3600s。
- `probe-graph-callsites.py::_collect_in_subprocess` 以同样模式用 `--self-collect <payload>` 调用 `collect()`，超时 3600s。
- `test-vendored-analyzers.py::_run_in_subprocess` 用 `--self-run <payload.json> <out.json>` 把产物写到临时文件（注释明确指出用 `mkdtemp` 而非 `mkstemp`，因为 Windows 上 `mkstemp` 的文件描述符一直开着会导致 WinError 32），超时 1800s，退出时 `shutil.rmtree(ignore_errors=True)` 清理。

**防呆检查**：`probe-graph-patch.py::_sources_differ` 与 `probe-graph-callsites.py::_sources_differ` 逐字节比较关键分析器文件（`analyzers/javascript.py`、`typescript.py`、`rust.py`、`ast_parser.py`）；若相同则直接报「两份源码内容相同」并返回退出码 3。`probe-graph-callsites.py` 还额外检查 `--fsoft-src` 与 `--baseline-src` 下必须有 `codewiki/` 包。这段历史教训写在 `docs/graph-scan-hotspots.md`：第一版 `probe-graph-callsites.py` 在同一进程里连跑两次 `collect()`，补丁层退役后两侧实为同一份源码，「0 差异」恒真，等于什么都没验。

### 2.2 与真实入口对齐的 Config 与排除清单

`probe-graph-patch.py::_build`、`probe-graph-callsites.py::collect`、`probe-no-llm-graph.py::main` 构造 `Config` 时都使用与真实入口一致的关键参数：

- `max_depth=2`、`use_gitignore=True`（`probe-no-llm-graph.py` 对 fixture 用 `False`）。
- `agent_instructions={"exclude_patterns": source_exclude_patterns(repo)}`——**不传此参数会让 vendor 里的第三方源码被当成项目源码**：实测本仓组件数从 595 膨胀到 2188，图结构与耗时都不是线上看到的那个。
- LLM 字段填占位值（`llm_base_url="not-needed"`、`llm_api_key="not-needed"`、`main_model="unused"`、`cluster_model="unused"`），因为图构建完全不碰模型；填真值只会让误配置变得隐蔽。

`probe-graph-timing.py::main` 在构造 `Config` 时**没有**注入 `source_exclude_patterns`，它依赖 `use_gitignore=True` 与被测仓库自身的忽略规则；对比不同探针的数字时需注意这一口径差异。

### 2.3 修订历史：运行期补丁退役

旧版探针曾通过 `--patch` 在运行期切换「补丁前 / 补丁后」，配套 `test-graph-runtime.py`（48 项断言）与 `verify-graph-runtime-tests.py`（13 条变异）。性能修复现已直接写进 `vendor/fsoft-codewiki` 源码，补丁层与那套测试一起退役；本模块的脚本以**两份真实源码树**替代运行期开关，消除了「补丁装没装上」这个中间态，并把原本就在测「优化后语义等价性」的那一半断言回收到 `test-vendored-analyzers.py`。

---

## 3. 定位与性能测量

### 3.1 真实仓库计时：`probe-graph-timing.py`

单独测量一次 `DependencyGraphBuilder(cfg).build_dependency_graph()` 的墙钟耗时，输出 `ok`、`repo`、`engine_source`（路径含 `vendor` 判为 `vendor`，否则 `upstream`）、`seconds`、`components`、`leaf_nodes`。

`--per-language` 通过包一层 `CallGraphAnalyzer._analyze_code_file`（用 `time.perf_counter`）收集每文件耗时，并汇总为 `by_language`（按总耗时降序）、`slowest_files`（前 `--top`，默认 15）与 `parse_seconds_total`。代码注释明确提示：这层包装挂在全局测量路径上，因此 `--per-language` 下的 `seconds` 含每文件一次 `perf_counter` 的开销（微秒级，可忽略但非零），要量纯净全局耗时不要带这个开关。

与 `probe-graph-patch.py` 的分工是「那个前后对比，这个量谁慢」；`docs/graph-scan-hotspots.md` 用它在 `Wxxy-CampusLogin` 上按语言拆分，证明 JVM 侧语言（Kotlin）只占几个百分点、修这六处对本仓收益有限，真正的收益要以那些语言为主的大仓库才能显形。

### 3.2 增长指数：`probe-graph-scan-scaling.py`

`docs/graph-scan-hotspots.md` 的复现脚本。对每种语言合成「一个对象 + N 个调用点」的最小源码，按 `SIZES = (100, 400, 1600)` 调用该语言的公开入口 `analyze_<lang>_file`，用 `log(t1600/t100)/log(16)` 反推增长指数 k：`k <= 1.0` 线性，`k > 1.2` 超线性（存在按调用点重做的重复工作）。

`LANGS` 表登记 14 种语言，每项三元组为 `(源码工厂, (分析器模块, 入口函数), (分析器类名, 热点方法名) 或 None)`：

| 分类 | 语言 | 入口函数 | 热点方法锚点 |
|------|------|----------|--------------|
| 有热点（9 种） | `js` / `ts` / `rust` | `analyze_javascript_file_treesitter` / `analyze_typescript_file_treesitter` / `analyze_rust_file` | `_find_new_initializer` / `_find_declared_type` / `_struct_field_type` |
| 有热点 | `java` / `kotlin` / `csharp` / `cpp` / `scala` | `analyze_<lang>_file` | `_find_variable_type`（`scala` 为 `TreeSitterScalaAnalyzer._find_variable_type`） |
| 有热点 | `ruby` | `analyze_ruby_file` | `_receiver_class` |
| 无热点（5 种，量整文件解析） | `go` / `dart` / `zig` / `php` / `c` | `analyze_<lang>_file` | `None` |

**热点命中校验是这脚本的灵魂**：跑正式计时前，先用 100 档用例包一层计数器调用热点方法，若 `hits == 0` 直接报「用例没有触发 <hotspot>（0 次调用）——这条曲线量的不是热点」并拒绝给出 k；若锚点方法不存在则报「锚点漂移」。这条防线来自一次真实误判：Ruby 用例最初用实例变量 `@w`，而上游 `ruby.py:758` 只在 `receiver.type == "identifier"`（局部变量）时调 `_receiver_class`，结果量出 k≈1.18 把 Ruby 误判成「线性、无此问题」；改用局部变量 `w` 后 k=1.86，实际是六个待修语言里最陡的。`_ruby` 的注释专门保留了这条约束。

**用例构造必须同构**：`_js` 等工厂一律是「一个 `new` + N 次调用」，贴近真实代码中对象被反复使用的形态；文档记录了「每行各 new 一次再调用」会把 JS 的 k 从 2.08 降到 1.70，因此跨语言/跨轮比较只能用同一种构造与同一份源码。

`--fsoft-src` 默认指向 `vendor/fsoft-codewiki`（修复后）；`--no-patch` 若仍指向含 `vendor` 的路径会直接返回 3 并提示改指 `.probe-fsoft/src`（上游快照）。结果按 `exponent` 降序打印表格，失败语言单独标注「这些行的缺省不是『线性』」。

### 3.3 并行收益：`probe-graph-parallel.py`

只测 JS / TS / Rust 三个语言——它们的 `analyze_*_file` 是纯函数（不读写分析器实例的跨文件状态），可安全并行；Python / Dart / Go / Lean 有跨文件状态（`_python_project_modules` / `_dart_directives` / `_go_visible` / `_reset_lean_state`），不在测量范围。

文件发现复用上游 `AnalysisService._analyze_structure` 与 `svc.call_graph_analyzer.extract_code_files(structure["file_tree"])`，保证文件集与真实构建完全一致。先串行跑一遍得 `total_fns` 与 `serial_seconds`，再对 `--workers`（默认 `1,2,4,8`）分别跑 `ThreadPoolExecutor` 与 `ProcessPoolExecutor`，记录 `seconds`、`speedup_vs_serial`、`functions_found`、`results_match`。

`_parse_one` 把读文件与分析异常都吞成返回 0 条函数，以便量完整个仓库而不在第一个坏文件上崩掉。因此脚本 docstring 强调：**这是性能探针而非正确性探针**，`results_match` 只能说明两边解析出的函数数一致，产物正确性由 `probe-graph-patch.py` 与 `probe-graph-callsites.py` 负责。`docs/graph-scan-hotspots.md` 的实测结论是多线程零收益（0.94–1.00×）、多进程反而慢 3–7 倍，从而排除了并行化路线，转向「别重复解析」。

```mermaid
flowchart LR
  subgraph MEAS["定位与测量"]
    T["probe-graph-timing.py<br/>真实仓库分语言耗时"]
    SC["probe-graph-scan-scaling.py<br/>14 语言合成用例 k"]
    PA["probe-graph-parallel.py<br/>线程/进程/串行"]
  end
  subgraph VERIFY["等价性与回归"]
    PP["probe-graph-patch.py<br/>C1-C5 + 指纹"]
    PC["probe-graph-callsites.py<br/>relationship 级"]
    TV["test-vendored-analyzers.py<br/>14 条行为用例"]
    VV["verify-vendored-analyzers.py<br/>6 条变异"]
  end
  subgraph E2E["引擎侧 1A"]
    NL["probe-no-llm-graph.py<br/>handle_analyze_repo R1-R5"]
  end
  T --> PP
  SC --> PP
  PA --> PP
  PP --> PC
  PC --> TV
  TV --> VV
  NL --> PP
```

---

## 4. 等价性与收益验收

### 4.1 组件级：`probe-graph-patch.py`

把同一仓库分别用两份源码构建依赖图，构建前后各起子进程，得到两份快照后逐项比对。快照内容为每个组件的 `depends_on`（兼容 `dependsOn` / `depends_on` 两种属性名）、`component_type`、`relative_path`，以及 `leaf_nodes`；内容指纹 `fingerprint` 是 `{"components": snapshot, "leaf_nodes": sorted(leaf_nodes)}` 经 `sort_keys=True` 序列化后的 SHA-256 前 16 位（顺序无关）。

五条判据全部为真才返回 0，否则 2：

| 判据 | 含义 | 失败时输出 |
|------|------|-----------|
| C1 | 组件集合完全相同（数量 + 每个 id） | `missing_in_patched` / `extra_in_patched`（各前 20） |
| C2 | 每个组件的 `dependsOn` 集合完全相同 | `dep_mismatches`（各前 10 条依赖样本） |
| C3 | 每个组件的 `component_type` / `relative_path` 完全相同 | `meta_mismatches` |
| C4 | 叶子节点集合完全相同 | `leaf_only_baseline` / `leaf_only_patched` |
| C5 | 两份源码确实不同（防呆） | `note` 提示耗时应近似相等 |

结果还包含 `baseline` 与 `patched` 的 `seconds` / `components` / `leaves` / `fingerprint`，以及 `speedup = baseline.seconds / patched.seconds`。异常路径把 `type(exc).__name__`、`error` 与 `traceback` 一起打印并返回 3，保证探针「把现场带出去而不是静默失败」。

典型用法（见 `vendor/fsoft-codewiki/FORK.md` 的升级验收步骤）：

```bash
PYTHONIOENCODING=utf-8 .probe-fsoft/venv/Scripts/python.exe \
  tools/fsoft-engine/probe-graph-patch.py --repo . --out /tmp/graph-patch
```

### 4.2 relationship 级：`probe-graph-callsites.py`

**为什么需要它**：C1–C4 与内容指纹只覆盖组件级 `dependsOn`。若某个 callee 被悄悄换成另一个、而两者归属同一个组件，组件级比对完全看不出来。本轮「类节点不在缓存键里」正是这个形态：`B.poke` 被解析成 `A.poke`，不报错、不改结构、不改边数。

**如何拿到 relationships**：不重新调分析器，而是给 `DependencyParser._build_components_from_analysis` 套一层记录器 `record()`，截获真实入口传进去的 `call_graph_result["relationships"]`，再调用原方法；`finally` 中恢复原方法。若 `rels is None` 则抛 `RuntimeError("没有截获到 relationships——上游改了 _build_components_from_analysis 的签名？")`。

`norm(rel)` 同时兼容 dict 与对象两种形态，归一为 `(caller, callee, call_line)` 三元组；`collect()` 返回 `components`（`(id, component_type)` 排序列表）与 `edges`（关系三元组排序列表）。父进程把两侧边集转成集合求差，输出 `ok`、`sources_differ`、`component_sets_equal`、`relationship_sets_equal`、`relationships`、`only_in_baseline`、`only_in_patched` 以及各前 5 条样本，退出码 0 = 完全一致，1 = 有差异，3 = 环境问题或两份源码相同。

用法：

```bash
# 默认：上游快照 vs 仓库内 vendor 源码
python tools/fsoft-engine/probe-graph-callsites.py <被测仓库>

# 显式指定两份源码
python tools/fsoft-engine/probe-graph-callsites.py <被测仓库> \
    --fsoft-src vendor/fsoft-codewiki --baseline-src .probe-fsoft/src
```

### 4.3 引擎侧阶段 1A：`probe-no-llm-graph.py`

这是**引擎侧**的验收，不碰 DSH 插件、不需要任何模型或凭证：`handle_analyze_repo` 走 tree-sitter 静态分析，是整条迁移里唯一完全无模型的一环，先跑通它才能在阶段 1B/1C 把「模型链路」与「图/artifact 链路」的故障分开定位。默认夹具是 `tools/fsoft-engine/fixtures/中文 空格 fixture`（含中文与空格路径的最小多语言仓库，见 [Build,_packaging_and_configuration](build-packaging-and-configuration.md)）。

调用 `SessionStore()` + `handle_analyze_repo({"repo_path": str(fixture), "output_dir": str(out), "use_gitignore": False}, store)` 后核验五条判据：

| 判据 | 内容 |
|------|------|
| R1 | 返回非 `error` JSON，含 `session_id` 与 `files`；不满足立即打印 `payload_head` 并返回 2 |
| R2 | `stats.total_components > 0`、`total_leaf_nodes > 0`，`languages` 同时含 `python` 与 `typescript` |
| R3 | 依赖图里存在 `core.engine -> web.handler` 方向的边（web 依赖 core）；直接用 `DependencyGraphBuilder` 构建后检查 handler 组件的 `dependsOn`，并检查 `edge_sample` / `edge_count` |
| R4 | workspace 的 `component_index` / `leaf_nodes` / `summary` 三个文件真实存在且可 `json.loads`，报告各自 `items` 数量 |
| R5 | 组件 id 中存在 `run.py`（artifact 节点被采集） |

全部为真返回 0，否则 2；异常附 `traceback.format_exc()` 返回 3。

---

## 5. 行为回归与变异验证

### 5.1 `test-vendored-analyzers.py`：以上游为参照

补丁层退役时删掉的 `test-graph-runtime.py` 中有一半并非测补丁，而是测「优化后分析器与本该等价的语义」。本文件把这些语义以 14 条最小源码用例带回，并**不写死期望值**——上游快照是「未优化的同一个算法」，在它自身上跑出的产物就是正确答案；两边不同即优化改坏了语义。

产物比较口径：`components` 为 `(id, component_type)` 排序列表，`edges` 为 `(caller, callee, call_line)` 排序列表（比到 `call_line`，因为「callee 被换成另一个但行号不变」正是最隐蔽的形态）。每条用例还要求两侧都有产物、且参照侧产物非空，否则判失败，避免「空真」。

覆盖的键语义与对应真实失败形态：

| 用例 | 语言 | 防止的失败形态 |
|------|------|----------------|
| `java-field-init` | Java | 两个类各有同名字段 `w`（分别指向 `A` / `B`），调用点在字段初始化表达式里（`method_node is None`）。缓存键丢类节点会让 `B.poke` 静默变成 `A.poke` |
| `scala-position` | Scala | 同一方法内 `w` 在声明前解析到类字段 `FieldType`、声明后解析到局部 `LocalType`；只按 `(方法, 变量名)` 缓存会串味，需位置桶 |
| `cpp-nested` | C++ | 外层与内层块同名变量 `w` 指向不同类型；必须以最内层块为键，逐层祖先链搜索先命中内层 |
| `js-redeclared` | JavaScript | 同一 scope 重复声明 `const x = new First()` 与 `const x = new Second()`；上游是 first-wins，表若取先出现的那条会静默换 callee |
| `ts-new-over-annotation` | TypeScript | `const s: Store = new Fresh()`；上游让 `new` 表达式优先于类型标注，必须解析成 `Fresh` |
| `rust-struct` | Rust | 两个结构体同名字段 `inner` 类型不同；缓存键若丢 owner，`Widget2.poke` 被换成 `Widget1.poke` |
| 其余 8 条 `*-calls` | Java / Kotlin / C# / C++ / Scala / Ruby / JS / TS | 普通调用路径的基本覆盖，确保比对范围包含常规场景 |

### 5.2 `verify-vendored-analyzers.py`：让「断言会变红」成为事实

全绿不代表有区分力（上一轮曾抓到四条恒真断言）。本脚本对 `vendor/fsoft-codewiki/codewiki/src/be/dependency_analyzer/analyzers/` 做 6 条定点变异，每条对应一个真实失败形态，然后以 `subprocess.run([sys.executable, str(TEST), "--json"], cwd=REPO_ROOT)` 跑回归测试，期望非零退出；`finally` 中无条件 `path.write_bytes(backup)` 还原原字节。

| 变异 | 文件 | 原文 → 变异后 | 模拟的 bug |
|------|------|--------------|-----------|
| Java 缓存键丢掉类节点 | `java.py` | `scope_key(nearest_node(node, ("class_declaration",))),` → `None,` | 字段初始化表达式中跨类串味 |
| Scala 缓存键丢掉位置桶 | `scala.py` | `(*scope, position),` → `(*scope, 0),` | 同名声明前后位置混淆 |
| C++ 缓存键改用最外层 `translation_unit` | `cpp.py` | `("compound_statement", "field_declaration_list", "translation_unit")` → `("translation_unit",)` | 嵌套块同名变量冲突 |
| JS 重复声明去掉 first-wins 守卫 | `javascript.py` | `if name not in table:` → `if True:` | 后写覆盖先写，重复声明解析到另一个类 |
| TS 让类型标注优先于 `new` 表达式 | `typescript.py` | `new_expr = self._find_child_by_type(current, "new_expression")` → `new_expr = None` | `s: Store = new Fresh()` 解析成 `Store` |
| Rust 缓存键丢掉 owner | `rust.py` | `key = (owner, field_name)` → `key = field_name` | 不同结构体的同名字段串味 |

判定：`proc.returncode == 0` 报「仍然全绿（测试无效）」，`3` 报「环境问题」，其余视为「变红 OK」；只要有一条不是「变红」就返回 1，并列出缺乏区分力的条目。锚点找不到时记「锚点失效」并继续（源码已变，该条变异无效）。

**覆盖边界**：`docs/graph-scan-hotspots.md` 指出，真实仓库里 `method_node is None` 的调用点确实存在（`Wxxy-CampusLogin` 有 10 次，均为 Kotlin 的 `context` / `activity` / `java` 这类变量），但没有出现「同一文件两个类里同名变量指向不同类型」的碰撞，因此注入缺陷后真实仓库仍全绿。结论要分两层看：真实仓库比对证明「修复没有破坏任何现有解析」，而「类节点串味」这个具体 bug 由合成用例与最小样例覆盖。

---

## 6. 端到端验收流程

升级上游或改动 vendor 分析器后，建议按以下顺序执行（不花模型费）：

```mermaid
sequenceDiagram
  participant Dev as 维护者
  participant Env as setup-env.sh
  participant T as 计时/缩放/并行探针
  participant P as probe-graph-patch.py
  participant C as probe-graph-callsites.py
  participant V as test / verify-vendored-analyzers.py
  participant N as probe-no-llm-graph.py

  Dev->>Env: 建独立 venv（vendor 与 .probe-fsoft/src 对照）
  Env-->>Dev: pip check + grammar + import 冒烟通过
  Dev->>T: 量修复前/后耗时与增长指数 k
  T-->>Dev: 确认热点消除、并行无收益
  Dev->>P: 组件级 C1-C5 + 指纹 + speedup（退出码须为 0）
  P-->>Dev: 产物等价 + 加速比
  Dev->>C: relationship 级逐条比对（退出码须为 0）
  C-->>Dev: (caller, callee, call_line) 0 差异
  Dev->>V: 14 条行为回归 + 6 条变异验证（均须为 0）
  V-->>Dev: 语义等价且断言有区分力
  Dev->>N: 阶段 1A 中文空格 fixture 验收（R1-R5）
  N-->>Dev: 无 LLM 图链路与 artifact 正常
```

在 `vendor/fsoft-codewiki/FORK.md` 的升级流程中，`probe-graph-patch.py` 与 `probe-graph-callsites.py` 两条命令都必须退出码 0，之后才跑真实编译（全量 / committed stale / 无变化轮）并更新 `CHANGELOG.md`。

### 常见「假绿」与防呆清单

| 风险 | 表现 | 本工具集的防线 |
|------|------|----------------|
| 两份源码实为同一份 | 0 差异、加速比 ≈1 | `_sources_differ` 逐字节比对四个关键分析器文件，相同则退出 3 |
| `codewiki` 已在 `sys.modules` | 第二次改 `sys.path` 不生效 | 所有双源码比对均用 `--self-*` 子进程重入 |
| 导入 `entry.py` 吞掉 stdout | 父进程读不到 JSON，报「构建没有输出 JSON」 | 从 `source_surface.py` 取 `source_exclude_patterns`，绝不 import `entry.py` |
| 漏传排除清单 | vendor 第三方源码混入，组件数 595 → 2188 | `probe-graph-patch.py` / `probe-graph-callsites.py` 显式注入 `source_exclude_patterns(repo)` |
| 用例没打到热点 | 把有问题的语言误判为「线性」 | `probe-graph-scan-scaling.py` 先包计数器校验 `hits > 0`，否则报错不给 k |
| 断言恒真 | 变异后测试仍全绿 | `verify-vendored-analyzers.py` 6 条定点变异，任一不红即失败 |
| 组件级比对漏掉 callee 替换 | C1–C4 全 true 但语义已变 | `probe-graph-callsites.py` 下沉到 relationship 级逐条比对 |
| 参照侧无产物导致空真 | 用例没跑到却报一致 | `test-vendored-analyzers.py` 要求两侧均有产物且参照侧非空 |

### 相关文档

- 实测数据、热点方法与缓存键细则：`docs/graph-scan-hotspots.md`
- 被测 fork 的全部魔改点与升级步骤：`vendor/fsoft-codewiki/FORK.md`
- 环境准备与中文空格 fixture：[Build,_packaging_and_configuration](build-packaging-and-configuration.md)
- Python 引擎运行时与源码分析面：[Python_engine_runtime_and_analyzers](python-engine-runtime-and-analyzers.md)、[Python_engine_runtime_and_analyzers_source_surface_and_search](python-engine-runtime-and-analyzers-source-surface-and-search.md)
- 引擎执行编排与质量门：[Engine_orchestration_and_quality_control](engine-orchestration-and-quality-control.md)
- 检索侧只读分析入口：[Workspace_search_indexing_and_ranking](workspace-search-indexing-and-ranking.md)
