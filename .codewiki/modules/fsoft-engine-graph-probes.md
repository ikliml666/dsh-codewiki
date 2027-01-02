---
title: Graph 性能与正确性探针套件（fsoft-engine_graph_probes）
type: module
source_files:
  - tools/fsoft-engine/probe-graph-callsites.py
  - tools/fsoft-engine/probe-graph-parallel.py
  - tools/fsoft-engine/probe-graph-patch.py
  - tools/fsoft-engine/probe-graph-scan-scaling.py
  - tools/fsoft-engine/probe-graph-timing.py
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine/fsoft-engine_graph_probes.md
---
# Graph 性能与正确性探针套件（fsoft-engine_graph_probes）

本模块是 FSoft 原生引擎依赖图（`DependencyGraphBuilder.build_dependency_graph`）的**离线测量与验收探针集合**，隶属于 [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform](workspace-search-quality-and-vendored-fsoft-platform.md) 下 [fsoft-engine](fsoft-engine.md) 子模块。五个 Python 脚本全部位于 `tools/fsoft-engine/`，不调用模型、不需要 API Key、不触碰 DSH 插件进程，只围绕两份 `codewiki/` 源码树与真实/合成仓库展开：

- **修复后的源码**：`vendor/fsoft-codewiki`（本仓库内 vendored 的 FSoft 源码，含性能修复，见其 `FORK.md`；默认 `--fsoft-src`）。
- **修复前的参照**：`.probe-fsoft/src`（逐字节一致的上游快照，被 gitignore；默认 `--baseline-src` 或 `--no-patch` 场景）。

它们共同回答四类问题：优化后的依赖图**是否等价**（组件级、调用点级）、热点**增长指数 k** 是多少、**真实仓库上谁慢**、以及**逐文件并行有没有收益**。行为回归与元验证（14 条最小用例、6 条定点变异）由兄弟模块 [fsoft-engine_vendored_regression](fsoft-engine-vendored-regression.md) 负责，环境构建由 [fsoft-engine_update_record_and_packaging](fsoft-engine-update-record-and-packaging.md) 负责；探针背后的性能分析结论与实测数据记录在仓库的 `docs/graph-scan-hotspots.md` 与 `CHANGELOG.md`。

## 1. 背景：为什么是「两份源码树」而不是「运行期补丁」

FSoft 引擎的性能修复已从运行期补丁层 `lib/engine/python/graph_runtime.py`（11 条补丁，728 行）迁为 `vendor/fsoft-codewiki` 里的普通源码，补丁层退役。由此带来三条直接的设计约束，贯穿本模块所有脚本：

1. **前后对比靠切换源码树**：`--fsoft-src` 与 `--baseline-src` 指向不同源码根，同一被测仓库各构建一次，再比对产物与耗时。
2. **两份源码必须跑在不同进程**：`codewiki` 一旦被 import 就缓存进 `sys.modules`，同一解释器内修改 `sys.path` 不会换实现。因此 `probe-graph-patch.py` 与 `probe-graph-callsites.py` 都以 `--self-build` / `--self-collect` 子进程模式执行单次采集，再由父进程汇总判定。
3. **必须有防呆检查**：早期版本在同一进程里连续 `collect()`，补丁层删除后两侧实际跑的是同一份源码，「0 差异」恒真、等于什么都没验。现在所有双树比对脚本都先校验两份关键分析器文件内容确实不同，否则以退出码 3 拒绝给出结论。

此外，源码分析面的排除清单（vendor/、`.codewiki/`、孤立 gitlink）已从协议入口 `lib/engine/python/entry.py` 抽到 `lib/engine/python/source_surface.py` 的 `source_exclude_patterns()`：入口在模块顶层劫持 `sys.stdout`，探针若直接 import 它，自己的 `print(json)` 会被吞进 stderr，导致父进程读不到 JSON。相关 Python 运行时的公共职责见 [engine_5_python_runtime](engine-5-python-runtime.md)。

## 2. 组件清单与职责

| 文件 | 核心组件 | 问题类型 | 一句话职责 |
|---|---|---|---|
| `tools/fsoft-engine/probe-graph-patch.py` | `main`、`parse_args`、`_build`、`_build_in_subprocess`、`_sources_differ` | 正确性 + 收益 | 两份源码各跑一次完整依赖图构建，检查 C1–C5 并输出耗时、加速比与内容指纹 |
| `tools/fsoft-engine/probe-graph-callsites.py` | `main`、`collect`、`_collect_in_subprocess`、`_exclude_patterns`、`_sources_differ` | 正确性（关系级） | 截获 `call_graph_result["relationships"]`，逐条比对 `(caller, callee, call_line)` |
| `tools/fsoft-engine/probe-graph-scan-scaling.py` | `main` 及 `_c`/`_cpp`/`_csharp`/`_dart`/`_go`/`_java`/`_js`/`_kotlin`/`_php`/`_ruby`/`_rust`/`_scala`/`_ts`/`_zig` | 复杂度 | 14 种语言合成「一个对象 + N 个调用点」用例，反推扫描增长指数 k 并验证热点命中 |
| `tools/fsoft-engine/probe-graph-timing.py` | `main`、`parse_args` | 耗时归因 | 在任意真实仓库单独测量 graph 段总耗时，可按语言与最慢文件拆分 |
| `tools/fsoft-engine/probe-graph-parallel.py` | `main`、`_parse_one` | 并行可行性 | 实测串行 vs 线程池 vs 进程池在逐文件分析上的加速比与函数数一致性 |

## 3. 架构与依赖关系

```mermaid
flowchart TB
  subgraph ENV["前置环境与源码树"]
    SETUP["tools/fsoft-engine/setup-env.sh"]
    LOCK["locked-requirements.txt / constraints.txt"]
    VENDOR["vendor/fsoft-codewiki（修复后）"]
    BASE[".probe-fsoft/src（上游快照）"]
    SURF["lib/engine/python/source_surface.py<br/>source_exclude_patterns"]
    SETUP --> VENDOR
    SETUP --> BASE
    LOCK -.->|"冻结快照"| SETUP
  end

  subgraph PROBES["fsoft-engine_graph_probes"]
    PATCH["probe-graph-patch.py<br/>C1–C5 + 指纹 + 加速比"]
    CALLSITE["probe-graph-callsites.py<br/>relationship 级逐条比对"]
    SCALING["probe-graph-scan-scaling.py<br/>14 语言 k 指数"]
    TIMING["probe-graph-timing.py<br/>真实仓库耗时归因"]
    PARALLEL["probe-graph-parallel.py<br/>串行/线程/进程对比"]
  end

  subgraph ENGINE["FSoft codewiki 引擎内部"]
    CFG["codewiki.src.config.Config"]
    BUILDER["DependencyGraphBuilder<br/>build_dependency_graph"]
    PARSER["DependencyParser<br/>_build_components_from_analysis"]
    CGA["CallGraphAnalyzer<br/>_analyze_code_file / extract_code_files"]
    ANA["analyzers/{javascript,typescript,rust,java,...}.py"]
    BUILDER --> CGA
    CGA --> PARSER
    CGA --> ANA
  end

  subgraph OUT["判定与文档"]
    JSON["stdout JSON + 退出码"]
    DOC["docs/graph-scan-hotspots.md / CHANGELOG.md"]
  end

  PATCH -->|"--self-build 子进程"| CFG
  CALLSITE -->|"--self-collect 子进程"| CFG
  SURF -.->|"排除清单"| PATCH
  SURF -.->|"排除清单"| CALLSITE
  PATCH --> BUILDER
  CALLSITE -->|"包装器截获 relationships"| PARSER
  TIMING -->|"包一层计时器"| CGA
  TIMING --> BUILDER
  SCALING -->|"直接调用公开入口 + 热点计数器"| ANA
  PARALLEL -->|"复用文件发现"| CGA
  PARALLEL -->|"纯函数并行 _parse_one"| ANA
  VENDOR -.->|"--fsoft-src"| PROBES
  BASE -.->|"--baseline-src"| PATCH
  BASE -.->|"--baseline-src"| CALLSITE
  BASE -.->|"--fsoft-src 指定时量修复前"| SCALING
  BASE -.->|"--fsoft-src 指定时量修复前"| TIMING
  PROBES --> JSON
  JSON --> DOC
```

与系统其他部分的关系：探针消费的是 FSoft 引擎的 graph 段，即 [CodeWiki_Generation_Engine_Pipeline](codewiki-generation-engine-pipeline.md) 中编译管线的纯静态准备阶段；它验证的 `vendor/fsoft-codewiki` 与 `lib/engine/python/entry.py` 原生引擎入口共同构成 [Extension_UI,_Command_Controller,_and_Host_Integration](extension-ui-command-controller-and-host-integration.md) 的默认编译后端。环境准备与分发清单见 [fsoft-engine_update_record_and_packaging](fsoft-engine-update-record-and-packaging.md)，离线行为回归见 [fsoft-engine_vendored_regression](fsoft-engine-vendored-regression.md)，搜索侧的图个性化（`graphPersonalization`）等消费方见 [fsoft-engine_search](fsoft-engine-search.md) 与 [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform](workspace-search-quality-and-vendored-fsoft-platform.md)。

## 4. 公共约定

- **输出契约**：所有脚本把机器可读结果以 JSON 打印到 `stdout`（异常时附 `error` 与 `traceback`），用退出码表达结论；便于人工排查与自动化流水线消费，与 [fsoft-engine_vendored_regression](fsoft-engine-vendored-regression.md) 保持一致。
- **源码树校验**：凡接收 `--fsoft-src` / `--baseline-src` 的脚本，都先检查 `<dir>/codewiki` 是否为目录，缺失即报 JSON 错误并退出 3；被测仓库目录不存在同样退出 3。
- **子进程隔离**：双源码树对比时父进程通过 `subprocess.run([sys.executable, <self>, "--self-build"|"--self-collect", payload], timeout=3600)` 启动独立解释器，从 `stdout` 倒序找第一行以 `{` 开头的 JSON；子进程退出码非 0 或没有 JSON 都包装成 `RuntimeError` 并以退出码 3 上报。
- **防呆校验**：`_sources_differ()` 比对两份源码中 `javascript.py`、`typescript.py`、`rust.py`、`ast_parser.py` 四个关键文件的字节内容，只要有一个不同即认定源码不同；相同则拒绝给出「0 差异」结论。
- **占位 Config**：图构建完全不调用模型，`Config` 的 `llm_base_url="not-needed"`、`llm_api_key="not-needed"`、`main_model="unused"`、`cluster_model="unused"` 是刻意填的占位值——填真值只会让误配置变得隐蔽；`max_depth=2`、`use_gitignore=True`。
- **排除清单一致性**：`probe-graph-patch.py` 与 `probe-graph-callsites.py` 显式传入 `agent_instructions={"exclude_patterns": source_exclude_patterns(repo)}`，保证与真实入口用同一套排除规则（不传时 `vendor/` 那份第三方源码会被当成项目源码分析，本仓实测组件数由 595 膨胀到 2188，耗时与图结构都不是线上看到的那个）。`probe-graph-timing.py` 未传该清单，用于纯耗时归因时需留意口径差异。

## 5. 各探针详解

### 5.1 `probe-graph-patch.py`：组件级正确性 + 收益验收

```sh
python tools/fsoft-engine/probe-graph-patch.py --repo . --out /tmp/graph-patch
# 默认 --fsoft-src <repo>/vendor/fsoft-codewiki，--baseline-src <repo>/.probe-fsoft/src
```

`_build()` 在指定源码树上构建一次依赖图，收集每个组件的 `dependsOn`（兼容 `depends_on`）、`component_type`、`relative_path` 与 `leaf_nodes`，并对参与比对的字段做顺序无关的 SHA-256 内容指纹（取前 16 位）。`main()` 先做 C5 防呆，再逐项判定：

| 判据 | 含义 | 失败时的附加信息 |
|---|---|---|
| C1 | 组件集合完全相同（数量 + 每一个 id） | `missing_in_patched` / `extra_in_patched`（各取前 20） |
| C2 | 每个组件的 `dependsOn` 集合完全相同 | `dep_mismatches`（前 20） |
| C3 | `component_type` / `relative_path` 完全相同 | `meta_mismatches`（前 20） |
| C4 | 叶子节点集合完全相同 | `leaf_only_baseline` / `leaf_only_patched`（前 20） |
| C5 | 两份源码确实不同（防呆） | `note` 提示两份源码内容相同，耗时应近似相等 |

全部判据为真才 `ok: true`、退出码 0；任一失败退出码 2；环境异常退出码 3 并带 `traceback`。结果还包含 `baseline`/`patched` 的 `seconds`、`components`、`leaves`、`fingerprint`，以及 `speedup = baseline.seconds / patched.seconds`。

```mermaid
flowchart TD
  A["parse_args（--self-build 则走子进程构建）"] --> B["校验两份 codewiki/ 与 --repo"]
  B -->|缺失| E3["JSON error，退出码 3"]
  B --> C["_build_in_subprocess baseline"]
  C --> D["_build_in_subprocess patched"]
  D --> E{"C5 两份源码不同?"}
  E -->|否| F["ok=false，退出码 2"]
  E -->|是| G["C1 组件集合 / C2 dependsOn / C3 元数据 / C4 叶子集合"]
  G --> H["计算指纹、seconds、speedup"]
  H --> I{"全部 checks 为真?"}
  I -->|是| J["JSON 报告，退出码 0"]
  I -->|否| K["JSON 报告 + 差异样本，退出码 2"]
```

### 5.2 `probe-graph-callsites.py`：relationship 级逐条比对

```sh
python tools/fsoft-engine/probe-graph-callsites.py <被测仓库>
python tools/fsoft-engine/probe-graph-callsites.py <被测仓库> \
    --fsoft-src vendor/fsoft-codewiki --baseline-src .probe-fsoft/src --json
```

**动机**：C1–C4 与内容指纹只覆盖组件级 `dependsOn`。若某个 callee 被悄悄换成另一个、而两者归属同一个组件，组件级比对看不出来——「类节点不在缓存键里」正是这种形态（`B.poke` 被解析成 `A.poke`，不报错、不改结构、不改边数）。要抓它只能下沉到 relationship 级逐条比 `(caller, callee, call_line)`。

**采集方式**：不重新实现分析器，而是给 `DependencyParser._build_components_from_analysis` 套一层记录器，截获真实入口传入的 `call_graph_result["relationships"]`，然后调用原方法；`finally` 中恢复原方法。`norm()` 同时兼容 dict 与对象两种关系表示，归一为 `(str(caller), str(callee), int(call_line or 0))`。若没有截获到 relationships，抛 `RuntimeError`（提示上游可能改了方法签名）。`_exclude_patterns()` 直接复用 `source_surface.source_exclude_patterns()`，避免 import 协议入口 `entry.py` 劫持 stdout。

**判定**：比较组件集合与边集差集，输出 `ok`、`sources_differ`、`component_sets_equal`、`relationship_sets_equal`、`relationships`、`only_in_baseline`、`only_in_patched` 及各 5 条样本；退出码 0 = 完全一致，1 = 有差异，3 = 环境问题或两份源码相同。

### 5.3 `probe-graph-scan-scaling.py`：按语言量扫描增长指数 k

```sh
python tools/fsoft-engine/probe-graph-scan-scaling.py
python tools/fsoft-engine/probe-graph-scan-scaling.py --fsoft-src .probe-fsoft/src
python tools/fsoft-engine/probe-graph-scan-scaling.py --lang rust --json
```

对 `LANGS` 中 14 种语言各合成一份「一个对象 + N 个调用点」源码（默认 N = 100/400/1600，`SIZES`），按公开入口各跑一次，用 `log(t1600/t100)/log(16)` 反推增长指数 k：

| 语言键 | 合成工厂 / 公开入口 | 热点锚点（`cls.method`） |
|---|---|---|
| `js` | `_js` / `javascript.analyze_javascript_file_treesitter` | `TreeSitterJSAnalyzer._find_new_initializer` |
| `ts` | `_ts` / `typescript.analyze_typescript_file_treesitter` | `TreeSitterTSAnalyzer._find_declared_type` |
| `rust` | `_rust` / `rust.analyze_rust_file` | `TreeSitterRustAnalyzer._struct_field_type` |
| `java` | `_java` / `java.analyze_java_file` | `TreeSitterJavaAnalyzer._find_variable_type` |
| `kotlin` | `_kotlin` / `kotlin.analyze_kotlin_file` | `TreeSitterKotlinAnalyzer._find_variable_type` |
| `csharp` | `_csharp` / `csharp.analyze_csharp_file` | `TreeSitterCSharpAnalyzer._find_variable_type` |
| `cpp` | `_cpp` / `cpp.analyze_cpp_file` | `TreeSitterCppAnalyzer._find_variable_type` |
| `scala` | `_scala` / `scala.analyze_scala_file` | `TreeSitterScalaAnalyzer._find_variable_type` |
| `ruby` | `_ruby` / `ruby.analyze_ruby_file` | `TreeSitterRubyAnalyzer._receiver_class` |
| `go` / `dart` / `zig` / `php` / `c` | `_go` / `_dart` / `_zig` / `_php` / `_c` 及对应 `analyze_*_file` | 无（量整份文件解析成本） |

**热点命中自检（关键防呆）**：对每个有热点锚点的语言，先包装热点方法跑一次 100 档用例统计 `hits`，`hits == 0` 直接报「这条曲线量的不是热点」而不给 k；锚点方法不存在则报「锚点漂移」。Ruby 曾因用实例变量 `@w` 导致 `_receiver_class` 零命中、误判成 k≈1.18「线性、无此问题」，因此 `_ruby` 特意使用局部变量 `w`。**用例构造也必须统一**：「一个 new + N 次调用」（本脚本）与「每行各 new 一次」在同一门语言上测出的 k 不同（JS 2.08 vs 1.70），跨语言与跨轮比较必须使用同一种构造与同一份源码。

`--no-patch` 用于提醒「修复前」应把 `--fsoft-src` 指向 `.probe-fsoft/src`；若此时路径中含 `vendor`，直接返回退出码 3 与说明 JSON（vendor 那份已含修复）。其余环境异常退出 3；有语言度量出错（如锚点漂移）时退出 1，并在末尾提示这些行的缺省不是「线性」。默认文本输出按 k 降序排列，并标注 `k <= 1.0 线性`、`k > 1.2 超线性（存在按调用点重做的重复工作）`。

### 5.4 `probe-graph-timing.py`：真实仓库的 graph 段耗时归因

```sh
python tools/fsoft-engine/probe-graph-timing.py \
    --fsoft-src ../vendor/fsoft-codewiki --repo "../Wxxy-CampusLogin" --out /tmp/gt \
    --per-language --top 15
```

与 `probe-graph-patch.py` 的分工是「那个前后对比，这个量『谁慢』」：在任意仓库单独构建一次依赖图，`sys.path.insert(0, fsoft_src)` 后调用 `DependencyGraphBuilder(cfg).build_dependency_graph()`，输出 `seconds`、`components`、`leaf_nodes`、`engine_source`（路径含 `vendor` → `vendor`，否则 `upstream`）。

`--per-language` 通过给 `CallGraphAnalyzer._analyze_code_file` 包一层 `perf_counter` 计时器收集 `per_file`，按语言汇总 `by_language`（按耗时降序）、列出最慢 `--top` 个 `slowest_files` 及 `parse_seconds_total`。注意这层包装挂在全局测量路径上，因此该开关下的 `seconds` 含每文件一次 `perf_counter` 调用开销（微秒级，可忽略但不是零）；要量纯净全局耗时不要带这个开关。环境变量/路径异常以退出码 3 输出 `error` + `traceback`，成功退出 0。

### 5.5 `probe-graph-parallel.py`：串行 / 线程 / 进程并行实测

```sh
python tools/fsoft-engine/probe-graph-parallel.py \
    --fsoft-src <含 codewiki/ 的源码根> --repo <被测仓库> --workers 1,2,4,8
```

只测 JS/TS/Rust 三种语言：`analyze_javascript_file_treesitter`、`analyze_typescript_file_treesitter`、`analyze_rust_file` 是纯函数（返回 functions/relationships，不读写分析器实例的跨文件状态），可安全并行；Python/Dart/Go/Lean 有跨文件状态（`_python_project_modules` / `_dart_directives` / `_go_visible` / `_reset_lean_state`），不在测量范围。

文件集复用上游 `AnalysisService._analyze_structure()` + `call_graph_analyzer.extract_code_files()`（注意 `file_tree` 是目录树 dict，不是 code_files 列表），保证与真实构建一致；再按语言过滤后构造任务列表 `_parse_one`。先跑一次串行基线得到 `serial_seconds` 与 `total_fns`，再对每个 worker 数分别用 `ThreadPoolExecutor` 与 `ProcessPoolExecutor`（`chunksize=max(1, len(tasks)//(w*4) or 1)`）跑一遍，记录 `seconds`、`speedup_vs_serial`、`functions_found`、`results_match`；池创建失败则把错误摘要写入该次 `runs` 条目而非中断整体。脚本始终退出 0（除非外部中断）。

**这是性能探针，不是正确性探针**：`_parse_one` 把读文件失败与分析异常都吞成「返回 0 条函数」，以免在第一个坏文件上崩掉；因此 `results_match` 只能说明两侧解析出的函数数一致，**不能作为产物正确的证据**。正确性由 `probe-graph-patch.py`、`probe-graph-callsites.py` 与 [fsoft-engine_vendored_regression](fsoft-engine-vendored-regression.md) 负责。

## 6. 数据流与验证闭环

```mermaid
sequenceDiagram
  participant U as "维护者 / CI"
  participant M as "probe-graph-patch.py 或 callsites.py"
  participant P as "父进程 main"
  participant S as "子进程 --self-build / --self-collect"
  participant C as "FSoft codewiki 引擎"
  participant O as "stdout JSON"

  U->>M: "指定 repo、--fsoft-src、--baseline-src"
  M->>P: "校验 codewiki/、repo、_sources_differ"
  alt "源码相同或路径缺失"
    P->>O: "ok=false + error，退出码 3"
  else "两份源码确实不同"
    P->>S: "subprocess baseline（sys.path=baseline_src）"
    S->>C: "Config + DependencyGraphBuilder.build_dependency_graph"
    C-->>S: "components / leaf_nodes / relationships"
    S-->>P: "末行 JSON 快照"
    P->>S: "subprocess patched（sys.path=fsoft_src）"
    S->>C: "Config + DependencyGraphBuilder.build_dependency_graph"
    C-->>S: "components / leaf_nodes / relationships"
    S-->>P: "末行 JSON 快照"
    P->>P: "集合差集 / 逐组件字段 / 指纹 / speedup"
    P->>O: "判定报告 + 差异样本 + 退出码 0/1/2"
  end
```

性能侧则形成「指数 → 归因 → 并行」的递进闭环：`probe-graph-scan-scaling.py` 用合成用例证明某处是超线性热点（`k > 1.2` 且热点命中 > 0）→ `probe-graph-timing.py --per-language` 在真实仓库上确认该语言是否真的占显著耗时（避免把合成用例的收益高估为端到端收益）→ `probe-graph-parallel.py` 排除「多线程/多进程」这条看似直接的优化路径。三者共同把优化方向收敛到「按语义确定缓存键、消除按调用点重复计算」，而最终的正确性由两个双树对比探针兜底。

## 7. 参数与退出码速查

| 脚本 | 主要参数（默认值） | 退出码 |
|---|---|---|
| `probe-graph-patch.py` | `--fsoft-src`(=`vendor/fsoft-codewiki`)、`--baseline-src`(=`.probe-fsoft/src`)、`--repo`(=`.`)、`--out`(=临时目录)、`--self-build`（内部） | 0=全过；2=C1–C5 未过；3=环境异常 |
| `probe-graph-callsites.py` | 位置参数 `repo`、`--fsoft-src`、`--baseline-src`、`--json`、`--self-collect`（内部） | 0=边集相同；1=有差异；3=环境问题或两份源码相同 |
| `probe-graph-scan-scaling.py` | `--fsoft-src`(=`vendor/fsoft-codewiki`)、`--lang`（可重复）、`--json`、`--no-patch` | 0=全部跑完；1=有语言度量出错；3=环境/锚点异常 |
| `probe-graph-timing.py` | `--fsoft-src`（必填）、`--repo`（必填）、`--out`(=临时目录)、`--per-language`、`--top`(=15) | 0=成功；3=路径缺失或构建异常 |
| `probe-graph-parallel.py` | `--fsoft-src`（必填）、`--repo`（必填）、`--workers`(=`1,2,4,8`) | 0=测量完成（池错误记录在 `runs` 中） |

## 8. 实测结论与复现口径

以下已核对的数值来自 `CHANGELOG.md` 的本机实测，用于说明探针的实际用途与比较口径；完整推导、消融数据与逐语言对照表见 `docs/graph-scan-hotspots.md`，版本变更记录见 `CHANGELOG.md`：

- **组件级端到端**（`probe-graph-patch.py`）：本仓 65.0 s → 1.1 s（59.1×），两端产物指纹一致且 C1–C4 逐项相同；`openrevo`（2597 组件）5.48 s → 3.54 s、`Wxxy-CampusLogin`（2807 组件）21.5 s → 5.2 s。修复前的三处重复计算按补丁逐条消融：`_get_node_text` 预编码省 7.76 s、scope 记忆化省 8.51 s、Rust `_struct_field_type` 记忆化省 0.11 s（历史消融手表现已随补丁层删除，仅保留数值作为贡献度依据）。
- **调用点级**（`probe-graph-callsites.py`）：验收改为两份源码树的端到端对比 + relationship 级逐条比对，专门兜住「类节点不在缓存键里」这类组件级不可见的 callee 串味（`B.poke` 被解析成 `A.poke`）。
- **增长指数**（`probe-graph-scan-scaling.py`）：六处记忆化修复的合成用例 k 分别为 Java 1.57 → 1.10、Kotlin 1.63 → 1.03、C# 1.53 → 1.00、C++ 1.63 → 0.95、Scala 1.74 → 0.95、Ruby 1.85 → 1.03；14 种语言各一次完整运行，100 调用用例的热点命中均为 100（JS 为 200）。缓存键按语言语义分别确定（Java/Kotlin/C# 用方法+类+变量名，C++ 用最内层块+变量名，Scala 多一个同名声明位置桶，Ruby 用最近方法+变量名），类节点必须在键里以防字段初始化表达式的 callee 串味。
- **并行收益**（`probe-graph-parallel.py`）：脚本作者的最初假设是「可以用多线程」，该探针直接量化进程/线程/串行的实际收益；修复后逐文件分析占剩余 graph 段时间的 57%–81%，且当前上游 `call_graph_analyzer.py:123` 仍是串行 for 循环，实测结论是优先消除重复计算而非并行。

**口径注意**：`修复前` = `.probe-fsoft/src`，`修复后` = `vendor/fsoft-codewiki`；跨轮不要直接比绝对值（组件数会随源码改动而变），看加速比与指纹。加速比较小的仓库单次读数有抖动，须重复测量再下结论；`--no-patch` 与默认 vendor 曲线必须各自说明来源，跨轮对比两端要用同一种合成构造与同一份源码。

## 9. 边界与维护提醒

- 新增/重命名 FSoft 分析器公开入口或热点方法时，需同步更新 `probe-graph-scan-scaling.py` 的 `LANGS` 锚点；脚本的锚点自检会把漂移报成「不存在」或「0 次调用」，不会静默给出误导性 k 值。
- 更换 vendored 目录名时，需同步 `source_surface.VENDOR_PATTERNS`、`setup-env.sh` 示例与探针默认路径；排除清单漏配会让 vendor 源码被计入依赖图，使耗时与组件数与线上不一致。
- `probe-graph-timing.py`、`probe-graph-parallel.py` 与双树对比脚本使用不同排除清单/入口，横向对比耗时数据时需先确认口径一致。
- 这些探针是离线验证工具，不进入 `package.json` 的 `files` 白名单（该清单仅发布 `index.js`、`client.js`、`cordis.patch.yml`、`lib`、`docs`、`bin`、`tools/fsoft-engine/setup-env.sh` 与冻结依赖清单）；运行前需按 [fsoft-engine_update_record_and_packaging](fsoft-engine-update-record-and-packaging.md) 准备好的 Python 环境与两份源码树执行。
