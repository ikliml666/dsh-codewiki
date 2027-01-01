---
title: FSoft 引擎图探针与分析器校验（Fsoft_Engine_graph_probes_and_analyzer_validation）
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
fsoft_page: Workspace_intelligence_and_analyzer_validation/Fsoft_Engine_graph_probes_and_analyzer_validation.md
---
# FSoft 引擎图探针与分析器校验（Fsoft_Engine_graph_probes_and_analyzer_validation）

本模块是 `dsh-codewiki` 对上游 FSoft（`codewiki`）**依赖图构建与逐文件分析器**的离线验收、性能测量与行为回归工具集，全部位于 `tools/fsoft-engine/`，共 8 个独立 Python 脚本。它们直接在真实仓库或合成源码上调用 FSoft 的 `DependencyGraphBuilder` / `handle_analyze_repo` / 各语言 `analyze_*_file` 入口，**不依赖 DSH 插件、不需要模型或凭证**，因此在整条迁移链路中承担「把图/artifact 链路故障与模型链路故障分开定位」的职责。

核心背景是：性能修复（记忆化缓存等）已经源码化地落进仓库内 `vendor/fsoft-codewiki`（见其 `FORK.md`），不再在运行期打补丁。于是所有「修复前 / 修复后」对比都改为**两份源码树对比**：

| 源码参数 | 默认值 | 含义 |
| --- | --- | --- |
| `--fsoft-src` | `vendor/fsoft-codewiki` | 被测源码，已包含记忆化修复 |
| `--baseline-src` | `.probe-fsoft/src` | 逐字节一致的上游快照，作为语义参照与「修复前」读数 |

这四个关键纪律贯穿全部探针：

1. **两份源码必须跑在两个独立进程里**：`codewiki` 一旦被 import 就进入 `sys.modules`，同一进程内再改 `sys.path` 不会换实现。因此对比类脚本均通过 `--self-build` / `--self-collect` / `--self-run` 自调用子进程，并在父进程汇总 JSON；`probe-graph-patch.py` 与 `probe-graph-callsites.py` 还额外做 `_sources_differ` 防呆，避免「同一份代码跑两遍得到 0 差异」的假阳性。
2. **与真实入口共用同一套源码排除清单**：通过 `lib/engine/python/source_surface.py` 的 `source_exclude_patterns(repo)` 排除 `.codewiki`、`CodeWiki.md`、`vendor` 以及未登记在 `.gitmodules` 中的孤立 gitlink；不传会让分析面从 595 个组件膨胀到 2188 个，图结构与耗时都不是线上形态。
3. **绝不 import `entry.py`**：该协议入口在模块顶层劫持 `sys.stdout`（只允许协议帧），import 会把探针自己的 `print(json)` 吞到 stderr，父进程读不到任何 JSON。这也是排除清单独立成 `source_surface.py` 的直接原因（详见 [源码分析面与独立检索入口](fsoft-engine-python-runtime-source-surface-and-search.md)）。
4. **图构建不碰模型**：`Config` 中的 `llm_base_url="not-needed"`、`llm_api_key="not-needed"`、`main_model="unused"`、`cluster_model="unused"` 均为占位值——填真值只会让误配置变得隐蔽。Python 环境由 `tools/fsoft-engine/setup-env.sh` 在插件仓库之外建立，按 `locked-requirements.txt` 以 `--no-deps` 落盘冻结快照、editable 安装 FSoft 源码、`pip check` 并预下载 `tree_sitter_language_pack` 语法（详见 [构建、补丁、清单与环境配置](build-patch-manifest-and-environment-configuration.md)）。

## 架构总览

```mermaid
flowchart TB
  subgraph ENV["环境与共享依赖"]
    SETUP["tools/fsoft-engine/setup-env.sh<br/>独立 venv 与 tree-sitter grammars"]
    SURF["source_surface.py<br/>source_exclude_patterns"]
    FIX["fixtures/中文 空格 fixture<br/>run.py / engine.py / handler.py / task.ts"]
    SETUP -->|"提供 codewiki 运行环境"| SRC
  end

  subgraph SRC["两份源码树"]
    BASE["--baseline-src 默认 .probe-fsoft/src<br/>上游未优化快照"]
    VEND["--fsoft-src 默认 vendor/fsoft-codewiki<br/>已含记忆化修复"]
  end

  subgraph ACC["验收探针"]
    P1["probe-no-llm-graph.py<br/>R1–R5 阶段 1A 端到端"]
    P2["probe-graph-patch.py<br/>C1–C5 组件级等价 + 耗时"]
    P3["probe-graph-callsites.py<br/>relationship 级逐条比对"]
  end

  subgraph REG["行为回归与变异验证"]
    P7["test-vendored-analyzers.py<br/>14 条缓存键语义用例"]
    P8["verify-vendored-analyzers.py<br/>6 条定点变异验证区分力"]
  end

  subgraph PERF["性能探针"]
    P4["probe-graph-timing.py<br/>真实仓库耗时与单文件分解"]
    P5["probe-graph-parallel.py<br/>串行 vs 线程 vs 进程"]
    P6["probe-graph-scan-scaling.py<br/>14 语言增长指数 k 与热点锚点"]
  end

  subgraph TARGET["FSoft codewiki 内部入口"]
    HANDLE["handle_analyze_repo / SessionStore"]
    BUILDER["DependencyGraphBuilder.build_dependency_graph"]
    PARSER["DependencyParser._build_components_from_analysis"]
    CGA["CallGraphAnalyzer._analyze_code_file"]
    ANALYZERS["analyzers/* 的 analyze_*_file 与热点方法"]
  end

  BASE --> P1
  BASE --> P2
  BASE --> P3
  BASE --> P7
  BASE --> P4
  BASE --> P6
  VEND --> P1
  VEND --> P2
  VEND --> P3
  VEND --> P7
  VEND --> P4
  VEND --> P5
  VEND --> P6
  FIX --> P1
  SURF --> P2
  SURF --> P3
  SURF --> P1

  P1 --> HANDLE
  P1 --> BUILDER
  P2 --> BUILDER
  P3 --> PARSER
  P4 --> CGA
  P5 --> ANALYZERS
  P6 --> ANALYZERS
  P7 --> ANALYZERS
  P8 -->|"定点篡改并还原 vendor 源码"| ANALYZERS
  P8 -->|"subprocess 运行 test-vendored-analyzers.py"| P7
```

## 子进程隔离与比对数据流

所有「两棵树对比」的探针都遵循同一条执行路径：父进程校验路径与源码差异 → 为每个源码树起一个解释器子进程 → 子进程把 `sys.path.insert(0, fsoft_src)` 后跑一次构建或用例集并输出 JSON → 父进程做集合/字段/边集比对并输出结论与退出码。

```mermaid
sequenceDiagram
  participant U as 维护者
  participant M as 探针主进程
  participant CB as 子进程 baseline
  participant CV as 子进程 patched
  participant FS as FSoft codewiki

  U->>M: 调用探针并传入 repo / --fsoft-src / --baseline-src
  M->>M: 检查 codewiki/ 包、repo 目录与 _sources_differ
  alt 路径缺失或两份源码内容相同
    M-->>U: JSON ok=false + error, 退出码 3
  end
  M->>CB: --self-build / --self-collect / --self-run + payload JSON
  CB->>FS: sys.path.insert(0, baseline_src) 后构建或分析
  FS-->>CB: components / leaf_nodes / relationships / 用例产物
  CB-->>M: stdout 或 out.json 中的 JSON 快照
  M->>CV: --self-build / --self-collect / --self-run + payload JSON
  CV->>FS: sys.path.insert(0, fsoft_src) 后构建或分析
  FS-->>CV: components / leaf_nodes / relationships / 用例产物
  CV-->>M: stdout 或 out.json 中的 JSON 快照
  M->>M: 逐项判据比较 + 计算耗时/加速比/差异样本
  M-->>U: JSON 报告 + 退出码 0 / 1 / 2 / 3
```

## 探针清单与判据

| 脚本 | 定位 | 输入与关键参数 | 判据 / 输出 | 退出码 |
| --- | --- | --- | --- | --- |
| `probe-no-llm-graph.py` | 阶段 1A 引擎侧端到端验收 | `--fsoft-src`（必填）、`--fixture`（默认 `fixtures/中文 空格 fixture`）、`--out`（默认 `out-1a`） | R1–R5，含中文/空格路径、workspace 文件与 artifact | 0 全过 / 2 判据未过 / 3 异常 |
| `probe-graph-patch.py` | 组件级正确性与收益验收 | `--repo`（默认 `.`）、`--fsoft-src`、`--baseline-src`、`--out` | C1–C5 + 内容指纹 + `speedup` | 0 全过 / 2 判据未过 / 3 异常 |
| `probe-graph-callsites.py` | 调用点级逐条关系比对 | 位置参数 `<被测仓库>`、`--fsoft-src`、`--baseline-src`、`--json` | 组件集合 + `(caller, callee, call_line)` 边集完全相等 | 0 相同 / 1 有差异 / 3 环境或源码相同 |
| `probe-graph-timing.py` | 单仓库图段耗时归因 | `--fsoft-src`、`--repo`（均必填）、`--out`、`--per-language`、`--top`（默认 15） | `seconds`、`engine_source`、按语言汇总与最慢文件 | 0 成功 / 3 异常 |
| `probe-graph-parallel.py` | 逐文件分析并行收益测量 | `--fsoft-src`、`--repo`（均必填）、`--workers`（默认 `1,2,4,8`） | 串行基线 vs 线程/进程池 `speedup_vs_serial` | 0（异常记入 JSON 的 `error`） |
| `probe-graph-scan-scaling.py` | 扫描复杂度热点复现 | `--fsoft-src`、`--lang`（可重复）、`--json`、`--no-patch` | 各语言 `ms` / `exponent` / `hotspot` / `hotspot_hits_at_100` | 0 全跑完 / 1 有语言未量出 / 3 环境 |
| `test-vendored-analyzers.py` | vendored 分析器行为回归 | `--fsoft-src`、`--baseline-src`、`--json` | 14 条用例的产物与上游快照逐项相同 | 0 全过 / 1 有差异 / 3 环境 |
| `verify-vendored-analyzers.py` | 回归测试的区分力（变异）验证 | `--fsoft-src` | 6 条定点变异必须全部让回归测试变红 | 0 全部变红 / 1 有绿变异 / 3 环境 |

### 阶段 1A：`probe-no-llm-graph.py`

在默认 `fixtures/中文 空格 fixture`（含 `scripts/run.py`、`src/core/engine.py`、`src/web/handler.py`、`src/web/task.ts`）上调用 `codewiki.mcp.tools.analysis.handle_analyze_repo` 与 `SessionStore`，验证**唯一完全无模型的环节**先跑通，从而把后续阶段 1B/1C 的模型故障与图链路故障解耦。判据全部通过才算成功：

- **R1**：返回非 `error` JSON，且含 `session_id` 与 `files`。
- **R2**：`stats.total_components > 0`、`stats.total_leaf_nodes > 0`，语言集合同时含 `python` 与 `typescript`。
- **R3**：`DependencyGraphBuilder` 的组件依赖中存在 `core.engine -> web.handler` 方向（web 依赖 core）的边；脚本先扫 `dependsOn`，必要时退一步检查 `handler` 组件是否声明了 `core` 依赖。
- **R4**：`files` 指向的 `component_index.json`、`leaf_nodes.json`、`summary.json` 均真实存在且可解析为 JSON。
- **R5**：artifact 节点存在（组件 id 中含 `run.py`，对应 `scripts/run.py`）。

### 组件级等价：`probe-graph-patch.py`

用两份源码各构建一次真实仓库的依赖图，对同一份 `snapshot` 做五项判据。构建时通过 `source_exclude_patterns(repo)` 传入排除清单，并产出顺序无关的 SHA-256 前 16 位内容指纹便于人工核对。

| 判据 | 校验内容 | 失败时补充输出 |
| --- | --- | --- |
| C1 | 组件 `id` 集合完全相同 | `missing_in_patched` / `extra_in_patched`（各取前 20） |
| C2 | 每个组件的 `dependsOn`（兼容 `depends_on`）集合完全相同 | `dep_mismatches`（含两侧前 10 项） |
| C3 | 每个组件的 `component_type` 与 `relative_path` 完全相同 | `meta_mismatches` |
| C4 | 叶子节点集合完全相同 | `leaf_only_baseline` / `leaf_only_patched` |
| C5 | `_sources_differ` 为真：两份源码的 `javascript.py` / `typescript.py` / `rust.py` / `ast_parser.py` 至少一个字节不同 | `note` 提示两侧内容相同、耗时无意义 |

同时报告 `baseline.seconds`、`patched.seconds`、`fingerprint` 及 `speedup = baseline / patched`。

### 调用点级等价：`probe-graph-callsites.py`

组件级 `dependsOn` 无法发现「callee 被静默换成同组件内的另一个符号」——上一轮「类节点不在缓存键里」使 `B.poke` 被解析成 `A.poke`，不报错、不改结构、不改边数。为此该探针不重新实现分析器，而是给 `DependencyParser._build_components_from_analysis` 套一层记录器，截获真实入口传入的 `call_graph_result["relationships"]`，再做关系级集合比对：

- 归一化每条 relationship 为 `(caller, callee, call_line)` 三元组，兼容 dict 与对象两种形态。
- 输出 `component_sets_equal`、`relationship_sets_equal`、`relationships`、`only_in_baseline`、`only_in_patched` 与各 5 条差异样本。
- 若没有截获到 `relationships`，抛出「上游改了 `_build_components_from_analysis` 的签名？」提示，避免空真通过。

### 行为回归：`test-vendored-analyzers.py`

性能修复源码化后，原先运行期补丁层的 `test-graph-runtime.py`（48 项断言 + 13 条变异）被删除，但其中一部分实际测的是「优化后分析器必须保持的语义」。本文件以**上游快照为参照**恢复这部分覆盖——不写死期望值，因为写死期望值需要先相信自己对每个用例产物的判断，而此前正是这种自信把 Ruby 误判成「线性、无此问题」。每条用例比较 `components`（`(id, component_type)` 排序）与 `edges`（`(caller, callee, call_line)` 排序）。

| 用例 | 语言与入口 | 守护的缓存键语义 |
| --- | --- | --- |
| `java-field-init` | `java.analyze_java_file` | 字段初始化表达式中两个 `Holder` 类各有同名 `w`，类节点必须在缓存键里，否则 `B.poke` 复用 `A.poke` |
| `java-calls` | `java.analyze_java_file` | 普通同对象多次调用基本路径 |
| `kotlin-calls` | `kotlin.analyze_kotlin_file` | 基本路径 |
| `csharp-calls` | `csharp.analyze_csharp_file` | 基本路径 |
| `cpp-nested` | `cpp.analyze_cpp_file` | 嵌套块同名变量，最内层块做键，逐层祖先搜索先命中内层 |
| `cpp-calls` | `cpp.analyze_cpp_file` | 基本路径 |
| `scala-position` | `scala.analyze_scala_file` | 同一方法内 `val w` 声明前后的位置桶，声明前解析到类字段、声明后解析到局部变量 |
| `scala-calls` | `scala.analyze_scala_file` | 基本路径 |
| `ruby-calls` | `ruby.analyze_ruby_file` | 局部变量 `w` 的基本路径 |
| `rust-struct` | `rust.analyze_rust_file` | 结构体字段缓存键必须含 owner，否则 `Holder2.inner.poke` 复用 `Holder1` 的答案 |
| `js-redeclared` | `javascript.analyze_javascript_file_treesitter` | 同 scope 重复声明按上游语义命中后出现的 `Second`（LIFO / 表遍历顺序） |
| `js-calls` | `javascript.analyze_javascript_file_treesitter` | 基本路径 |
| `ts-new-over-annotation` | `typescript.analyze_typescript_file_treesitter` | `const s: Store = new Fresh()` 中 `new` 表达式优先于类型标注 |
| `ts-calls` | `typescript.analyze_typescript_file_treesitter` | 基本路径 |

防空真检查：某侧缺少某条用例产物视为失败；参照侧 `components` 与 `edges` 都为空也视为失败（用例对上游本身就没有产出，比对无意义）。子进程通过 `mkdtemp` + `payload.json` / `out.json` 通信而非 `mkstemp`，以规避 Windows 上文件描述符未关闭导致的 `WinError 32`。

### 变异验证：`verify-vendored-analyzers.py`

针对「断言全绿不代表有区分力」的问题（此前抓到过四条恒真断言），对 vendor 源码做定点变异后运行 `test-vendored-analyzers.py --json`，期望其以非零码退出；每条变异在 `finally` 中恢复原始字节，中途失败也会还原。

| 变异说明 | 目标文件 | 原文 → 变异后 | 模拟的 bug |
| --- | --- | --- | --- |
| Java 缓存键丢掉类节点 | `java.py` | `scope_key(nearest_node(node, ("class_declaration",))),` → `None,` | 跨类同名字段误复用 |
| Scala 丢掉声明位置桶 | `scala.py` | `(*scope, position),` → `(*scope, 0),` | 声明前后同名变量误复用 |
| C++ 改用最外层 `translation_unit` | `cpp.py` | `("compound_statement", "field_declaration_list", "translation_unit")` → `("translation_unit",)` | 嵌套块同名变量误复用 |
| JS 去掉 first-wins 守卫 | `javascript.py` | `if name not in table:` → `if True:` | 重复声明解析目标被静默替换 |
| TS 让类型标注优先于 `new` | `typescript.py` | `new_expr = self._find_child_by_type(current, "new_expression")` → `new_expr = None` | `s: Store = new Fresh()` 误判为 `Store` |
| Rust 缓存键丢掉 owner | `rust.py` | `key = (owner, field_name)` → `key = field_name` | 跨结构体同名字段误复用 |

## 性能探针的分工与测量方法

三个性能脚本回答不同问题，且各自明确标注测量边界，不能互相替代：

```mermaid
flowchart LR
  Q1["谁慢？<br/>probe-graph-timing.py"] --> T1["真实仓库整图 seconds<br/>--per-language 逐文件耗时与最慢 N 个文件"]
  Q2["并行能提速多少？<br/>probe-graph-parallel.py"] --> T2["仅 JS/TS/Rust 纯函数分析器<br/>串行 vs thread vs process"]
  Q3["超线性热点在哪？<br/>probe-graph-scan-scaling.py"] --> T3["14 语言 × 100/400/1600 调用点<br/>log(t1600/t100)/log(16) 反推 k"]
```

- **`probe-graph-timing.py`**：在任意仓库上跑一次 `DependencyGraphBuilder(cfg).build_dependency_graph()`，`--per-language` 时包装 `CallGraphAnalyzer._analyze_code_file` 收集 `(耗时, path, language)`，输出 `by_language` 汇总、`slowest_files` 与 `parse_seconds_total`；`engine_source` 依据 `--fsoft-src` 路径是否含 `vendor` 标为 `vendor` 或 `upstream`。包装会给全局 `seconds` 引入每文件一次 `perf_counter` 的微秒级开销，量纯净全局耗时不带该开关。它不传 `source_exclude_patterns`（与 `probe-graph-patch.py` 的分工是「这个量谁慢，那个做前后对比」）。
- **`probe-graph-parallel.py`**：复用 `AnalysisService._analyze_structure` 与 `call_graph_analyzer.extract_code_files` 保证文件集与真实构建一致，只筛 `javascript` / `typescript` / `rust`——它们的 `analyze_*_file` 是纯函数；Python/Dart/Go/Lean 存在 `_python_project_modules` / `_dart_directives` / `_go_visible` / `_reset_lean_state` 等跨文件状态，不在并行范围。`_parse_one` 把读文件与分析异常都吞成 0 条函数，因此 `results_match` **只说明两侧解析出的函数数一致，不能作为产物正确的证据**；正确性由 `probe-graph-patch.py`、`probe-graph-callsites.py` 与 `test-vendored-analyzers.py` 负责。
- **`probe-graph-scan-scaling.py`**：复现 `docs/graph-scan-hotspots.md` 的数字，为每门语言合成「一个对象 + N 个调用点」的源码，在 `N = 100/400/1600` 跑公开入口，用 `log(t1600/t100)/log(16)` 反推增长指数 `k`（`k <= 1.0` 线性、`k > 1.2` 超线性）。**用例构造必须统一**：一个 `new` + N 次调用（JS 实测 `k = 2.08`）与每行各 `new` 一次再调用（JS `k = 1.70`）都超线性但幅度不同，后者在最近声明处命中、探索更浅，不统一就无法跨语言比较。脚本对带热点的语言先包一层计数器跑 `N = 100`，命中数为 0 就报错而不是给出 `k`，以免把与热点无关的浅曲线误读成「这门语言没问题」（Ruby 必须用局部变量 `w` 而非实例变量 `@w`，否则 `TreeSitterRubyAnalyzer._receiver_class` 永不被调用）。

| 语言 | 入口函数 | 热点锚点 | 说明 |
| --- | --- | --- | --- |
| `js` | `analyze_javascript_file_treesitter` | `TreeSitterJSAnalyzer._find_new_initializer` | 超线性 |
| `ts` | `analyze_typescript_file_treesitter` | `TreeSitterTSAnalyzer._find_declared_type` | 超线性 |
| `rust` | `analyze_rust_file` | `TreeSitterRustAnalyzer._struct_field_type` | 超线性 |
| `java` | `analyze_java_file` | `TreeSitterJavaAnalyzer._find_variable_type` | 超线性 |
| `kotlin` | `analyze_kotlin_file` | `TreeSitterKotlinAnalyzer._find_variable_type` | 超线性 |
| `csharp` | `analyze_csharp_file` | `TreeSitterCSharpAnalyzer._find_variable_type` | 超线性 |
| `cpp` | `analyze_cpp_file` | `TreeSitterCppAnalyzer._find_variable_type` | 超线性 |
| `scala` | `analyze_scala_file` | `TreeSitterScalaAnalyzer._find_variable_type` | 超线性 |
| `ruby` | `analyze_ruby_file` | `TreeSitterRubyAnalyzer._receiver_class` | 超线性；必须局部变量 `w` 才能命中 |
| `go` / `dart` / `zig` / `php` / `c` | `analyze_*_file` | 无（量整文件解析） | 实测线性，无按调用点重做的热点 |

`--no-patch` 在指向含 `vendor` 的源码时会明确拒绝并提示改为 `--fsoft-src .probe-fsoft/src`：修复已在 vendor 源码里，「修复前 / 修复后」由 `--fsoft-src` 指向哪份源码决定，而不是运行期开关。

## 验收推荐流程

```mermaid
flowchart TB
  S0["setup-env.sh 建立独立 venv<br/>editable 安装 vendor/fsoft-codewiki"]
  S1["1. probe-no-llm-graph.py<br/>中文/空格 fixture 上 R1–R5"]
  S2["2. probe-graph-patch.py<br/>真实仓库 C1–C5 + 指纹 + 加速比"]
  S3["3. probe-graph-callsites.py<br/>relationship 级逐条等价"]
  S4["4. test-vendored-analyzers.py<br/>14 条缓存键语义回归"]
  S5["5. verify-vendored-analyzers.py<br/>6 条变异必须全红"]
  S6["6. 性能探针（按需要）<br/>timing / parallel / scan-scaling"]

  S0 --> S1
  S1 -->|"0"| S2
  S2 -->|"0"| S3
  S3 -->|"0"| S4
  S4 -->|"0"| S5
  S5 -->|"0"| S6
  S1 -.->|"2 或 3：先定位图/artifact 链路"| X["中止：不进入模型链路验收"]
  S2 -.->|"2：组件级语义不等价"| X
  S3 -.->|"1：调用点被静默替换"| X
  S4 -.->|"1：缓存键语义回归"| X
  S5 -.->|"1：断言缺乏区分力"| X
```

性能探针存在明确的先后依赖：`probe-graph-timing.py` 先定位真实仓库里哪门语言、哪些文件最慢；`probe-graph-parallel.py` 判断逐文件分析能否安全并行；`probe-graph-scan-scaling.py` 用统一构造复核热点与增长指数 `k`。跨轮对比时，两端必须使用同一种用例构造与同一份源码，否则 `k` 与耗时数字没有可比性。

## 退出码与故障定位

| 退出码 | 常见来源 | 含义与排查方向 |
| --- | --- | --- |
| `0` | 全部脚本 | 判据通过 / 测量完成 |
| `1` | `probe-graph-callsites.py`、`test-vendored-analyzers.py`、`probe-graph-scan-scaling.py`、`verify-vendored-analyzers.py` | 存在关系差异、用例产物差异、语言未量出或变异仍为绿色；按输出中的 `only_in_baseline` / `only_in_patched` / `failures` 定位 |
| `2` | `probe-no-llm-graph.py`、`probe-graph-patch.py` | 判据未过（R1–R5 或 C1–C5）；先看 `payload_head` / `checks` / `dep_mismatches` |
| `3` | 所有脚本 | 环境或配置问题：`codewiki/` 包不存在、`--repo`/`--fixture` 不存在、子进程构建异常、`_sources_differ` 为假、`--no-patch` 与 `vendor` 冲突；脚本附带 `traceback` 与 stderr 尾部现场，不静默失败 |

子进程超时统一为 `3600s`（`probe-graph-patch.py` / `probe-graph-callsites.py`）、`1800s`（`test-vendored-analyzers.py` / `verify-vendored-analyzers.py`）；所有对比脚本默认在 `tempfile.mkdtemp` 下写 `baseline` / `patched` 两个输出目录，避免互相污染。

## 与其他模块的关系

- **源码排除清单与检索入口**：`source_exclude_patterns` 定义在 `lib/engine/python/source_surface.py`，由 `entry.py`、`search_index.py` 与本模块多个探针共享；其架构与不 import `entry.py` 的原因见 [源码分析面与独立检索入口](fsoft-engine-python-runtime-source-surface-and-search.md) 与 [FSoft 原生引擎 Python 运行时](fsoft-engine-python-runtime.md)。
- **在线检索消费者**：`lib/search/analyzer.js` 经 `search_index.py` 产出 `schemaVersion: 1` 的 `components`/`calls`/`coverage`，与本模块的离线图校验互补；见 [搜索索引与排序](search-indexing-and-ranking.md) 及 [本地索引与结构分析](search-indexing-and-ranking-local-index-and-structure.md)。
- **环境与打包**：`tools/fsoft-engine/setup-env.sh`、`locked-requirements.txt`、`constraints.txt`、`package.json` 与 `cordis.patch.yml` 的约定见 [构建、补丁、清单与环境配置](build-patch-manifest-and-environment-configuration.md)；fixture 源文件亦列于 [共享平台与 Wiki 领域基础](shared-platform-and-wiki-domain-foundation.md)。
- **上游生成链路**：探针所校验的 `DependencyGraphBuilder` 与 `CallGraphAnalyzer` 最终服务于 Wiki 生成与质量引擎，见 [Wiki 生成与质量引擎总览](wiki-generation-and-quality-engine.md)。
