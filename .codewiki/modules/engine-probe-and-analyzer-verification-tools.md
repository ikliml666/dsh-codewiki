---
title: 引擎探针与分析器验证工具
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
fsoft_page: Packaging,_Environment,_and_Verification_Tooling/Engine_Probe_and_Analyzer_Verification_Tools.md
---
# 引擎探针与分析器验证工具

本模块汇集 `tools/fsoft-engine/` 下的 8 个 Python 验收与性能探针脚本，是 FSoft 原生引擎「源码化修复」（运行期补丁退役、修复落进 `vendor/fsoft-codewiki`）之后的**可执行证据链**。它们全部在真实仓库或合成用例上直接调用 FSoft 的 `codewiki` 包，**不经过 DSH 插件、不调用模型、不消耗模型费**，用于在阶段 1A～1C 的迁移过程中把「图/artifact 链路故障」「语义回归」「性能瓶颈」分开定位。

与发布、打包和 venv 构建相关的基础设施见 [构建、打包与环境配置](build-packaging-and-configuration.md)；本模块在整体包结构中的位置见 [打包、环境与验证工具总览](packaging-environment-and-verification-tooling.md)。引擎本地 Python 侧的入口与源码分析面见 [FSoft Python 运行时](fsoft-engine-python-runtime.md) 与 [FSoft Python 运行时：源码分析](fsoft-engine-python-runtime-source-analysis.md)。

## 核心设计原则

### 1. 两份源码树，而不是运行期补丁

修复已经固化在仓库内 `vendor/fsoft-codewiki`（见其 `FORK.md`）；对比的「修复前 / 修复后」由两份源码目录决定：

| 角色 | 默认路径 | 含义 |
|------|----------|------|
| 被测 / 修复后 | `vendor/fsoft-codewiki` | 仓库内 vendored FSoft 源码，含记忆化与缓存键修复 |
| 基线 / 修复前 | `.probe-fsoft/src` | 逐字节一致的上游快照，仅用于对照测量 |

两个目录都可由 `--fsoft-src` / `--baseline-src` 覆盖。环境本身由 `tools/fsoft-engine/setup-env.sh` 在仓库外创建（见 [构建、打包与环境配置](build-packaging-and-configuration.md)）；`package.json` 的 `files` 白名单只收录 `setup-env.sh` 与锁定依赖文件，**这些探针脚本与 fixture 不随 npm 包发布**，它们是开发与验收工具。

### 2. 两份源码必须跑在两个进程里

`codewiki` 一旦被 `import` 就进入 `sys.modules`，同一解释器内再修改 `sys.path` 不会换实现。早期靠「第二次 collect 前往 `sys.path` 插入插件目录」切换实现，在补丁层删除后两次 collect 实际跑的是同一份源码，于是「0 差异」必然成立、等于什么都没验。

因此所有对比类探针都采用**自调用子进程模式**：

- `probe-graph-patch.py`：`--self-build <JSON payload>`
- `probe-graph-callsites.py`：`--self-collect <JSON payload>`
- `test-vendored-analyzers.py`：`--self-run <payload.json> <out.json>`

父进程用 `sys.executable` 分别拉起基线与被测两份源码，子进程把产物以 JSON 传回，再由父进程逐项比对。多数探针还额外做 `_sources_differ` 防呆：比较 `analyzers/javascript.py`、`typescript.py`、`rust.py`、`ast_parser.py` 四个关键文件的字节内容，若两份源码完全相同直接判环境问题退出，避免「空对空」的假阳性。

### 3. 复用真实入口的排除清单

构建依赖图时，`Config` 的 `agent_instructions.exclude_patterns` 必须来自 `lib/engine/python/source_surface.py` 的 `source_exclude_patterns(repo)`（排除 `.codewiki`、`CodeWiki.md`、`vendor` 与孤立 gitlink），否则 `vendor` 里的第三方源码会被当成项目源码：本仓实测组件数从 595 膨胀到 2188，耗时与图结构都不再是线上看到的那个。

探针刻意**不 import `entry.py`** 来取这套规则：`entry.py` 在模块顶层劫持 `sys.stdout` 为协议帧守卫，import 它会把探针自己的 `print(json)` 一并吞进 stderr，父进程读不到输出。这也是 `source_surface.py` 被单独拆成模块的直接原因。图构建完全不碰模型，探针中的 `llm_base_url="not-needed"` 等字段只是占位值——填真值只会让误配置变得隐蔽。

### 4. 正确性、回归与性能的分工

```mermaid
flowchart TB
  subgraph Correct["正确性验证"]
    P1["probe-no-llm-graph.py\n阶段 1A：无模型端到端 R1-R5"]
    P2["probe-graph-patch.py\n图结构等价 C1-C5 + 指纹 + 加速比"]
    P3["probe-graph-callsites.py\nrelationship 调用点级逐条比对"]
    P4["test-vendored-analyzers.py\n14 条语义回归用例"]
    P5["verify-vendored-analyzers.py\n6 条变异验证断言区分力"]
  end

  subgraph Perf["性能测量"]
    P6["probe-graph-timing.py\n真实仓库图段耗时 + 按语言/文件"]
    P7["probe-graph-parallel.py\n串行 / 线程 / 进程并行收益"]
    P8["probe-graph-scan-scaling.py\n14 语言扫描增长指数 k"]
  end

  P5 -->|改坏 vendor 后运行| P4
  P1 -->|打通图与 artifact 链路| P2
  P2 -->|组件级等价| P3
  P3 -->|调用点级等价| P4
  P2 -.->|定位谁慢| P6
  P6 -.->|验证并行假设| P7
  P6 -.->|定位超线性热点| P8
```

## 组件清单与退出码约定

| 脚本 | 角色 | 主要输入 | 成功 / 失败退出码 |
|------|------|----------|------------------|
| `tools/fsoft-engine/probe-no-llm-graph.py` | 阶段 1A 引擎侧无模型验收（R1–R5） | `--fsoft-src`、`--fixture`、`--out` | 0 全过 / 2 判据未过 / 3 异常 |
| `tools/fsoft-engine/probe-graph-patch.py` | 图构建正确性 C1–C5 与修复收益 | `--fsoft-src`、`--baseline-src`、`--repo`、`--out` | 0 全过 / 2 判据未过 / 3 异常 |
| `tools/fsoft-engine/probe-graph-callsites.py` | 调用点级 `(caller, callee, call_line)` 比对 | 位置参数 `repo`、`--fsoft-src`、`--baseline-src`、`--json` | 0 边集相同 / 1 有差异 / 3 环境与源码相同 |
| `tools/fsoft-engine/test-vendored-analyzers.py` | 以上游为参照的 14 条分析器行为回归 | `--fsoft-src`、`--baseline-src`、`--json` | 0 全一致 / 1 有差异 / 3 环境问题 |
| `tools/fsoft-engine/verify-vendored-analyzers.py` | 对回归测试的 6 条变异验证 | `--fsoft-src` | 0 全部变红 / 1 有变异仍绿 / 3 环境错误 |
| `tools/fsoft-engine/probe-graph-timing.py` | 单仓库图段耗时与按语言/文件分解 | `--fsoft-src`、`--repo`、`--out`、`--per-language`、`--top` | 0 成功 / 3 异常 |
| `tools/fsoft-engine/probe-graph-parallel.py` | 逐文件分析串行 vs 线程 vs 进程 | `--fsoft-src`、`--repo`、`--workers` | 0 输出 JSON（含单次运行错误字段） |
| `tools/fsoft-engine/probe-graph-scan-scaling.py` | 14 种语言扫描复杂度的增长指数 k | `--fsoft-src`、`--lang`、`--json`、`--no-patch` | 0 全部跑完 / 1 部分语言未量出 / 3 环境问题 |

除 `verify-vendored-analyzers.py` 的进度行与 `probe-graph-scan-scaling.py` 的表格输出外，所有探针都以 JSON 作为机器可读输出（多数支持 `--json` 或默认只输出 JSON），异常时附带 `traceback` 字段把现场带出去，而不是静默失败。

## 架构与依赖关系

```mermaid
flowchart TB
  subgraph Sources["两份 FSoft 源码树"]
    VENDOR["vendor/fsoft-codewiki\n修复后 / vendored"]
    BASE[".probe-fsoft/src\n修复前 / 上游快照"]
  end

  subgraph Shared["共享运行时与规则"]
    SURF["lib/engine/python/source_surface.py\nsource_exclude_patterns"]
    FIX["tools/fsoft-engine/fixtures/中文 空格 fixture\nPython + TS + scripts/run.py"]
    VENV["setup-env.sh 建成的 venv\ncodewiki + tree-sitter grammar"]
  end

  subgraph Probes["tools/fsoft-engine 探针家族"]
    NOLLM["probe-no-llm-graph.py"]
    PATCHP["probe-graph-patch.py\n--self-build"]
    CALLS["probe-graph-callsites.py\n--self-collect"]
    TEST["test-vendored-analyzers.py\n--self-run"]
    VERIFY["verify-vendored-analyzers.py"]
    TIMING["probe-graph-timing.py"]
    PARALLEL["probe-graph-parallel.py"]
    SCALING["probe-graph-scan-scaling.py"]
  end

  subgraph Engine["codewiki 包内被测量的接口"]
    BUILD["DependencyGraphBuilder\n.build_dependency_graph"]
    MCP["handle_analyze_repo\nSessionStore"]
    AN["analyzers/analyze_*_file\nTreeSitter*Analyzer 热点方法"]
    CGA["CallGraphAnalyzer\n_analyze_code_file"]
    CGA2["AnalysisService\n_extract_code_files"]
    DP["DependencyParser\n_build_components_from_analysis"]
  end

  VENDOR --> NOLLM
  VENDOR --> PATCHP
  BASE --> PATCHP
  VENDOR --> CALLS
  BASE --> CALLS
  VENDOR --> TEST
  BASE --> TEST
  VENDOR --> VERIFY
  VENDOR --> TIMING
  VENDOR --> PARALLEL
  VENDOR --> SCALING
  BASE -.->|换 --fsoft-src 量修复前| SCALING
  BASE -.->|换 --fsoft-src 量修复前| TIMING

  SURF -->|排除清单| PATCHP
  SURF -->|排除清单| CALLS
  FIX --> NOLLM
  VENV --> Probes

  VERIFY -->|定点改坏并还原 vendor| TEST
  NOLLM --> MCP
  NOLLM --> BUILD
  PATCHP --> BUILD
  CALLS --> DP
  CALLS --> BUILD
  TEST --> AN
  TIMING --> CGA
  TIMING --> BUILD
  PARALLEL --> CGA2
  PARALLEL --> AN
  SCALING --> AN
```

## 阶段 1A 无模型图链路验收（`probe-no-llm-graph.py`）

这是整条迁移里唯一完全无模型的一环，因此最先跑通：先证明 tree-sitter 静态图与 artifact 采集在**中文 + 空格路径**下成立，后续阶段才能把「模型链路」与「图/artifact 链路」的故障清晰分开。它使用 `tools/fsoft-engine/fixtures/中文 空格 fixture/`（结构见 [构建、打包与环境配置](build-packaging-and-configuration.md)）作为默认 fixture。

调用 `codewiki.mcp.session.SessionStore` 与 `handle_analyze_repo({"repo_path", "output_dir", "use_gitignore": False}, store)`，再额外调用 `DependencyGraphBuilder(cfg).build_dependency_graph()` 检查依赖边与 artifact 节点。

| 判据 | 检查内容 |
|------|----------|
| R1 `analyze_returned` | 返回 JSON 不含 `error`，且含 `session_id` 与 `files`（不满足则立即打印并退出 2） |
| R2 `nodes_and_languages` | `stats.total_components > 0`、`total_leaf_nodes > 0`，语言集合含 `python` 与 `typescript` |
| R3 `dependency_edge` | 依赖图中存在 `core.engine -> web.handler` 方向的边（web 依赖 core；同时保留从 `handler` 组件 `dependsOn` 判断的回退逻辑） |
| R4 `workspace_files` | `files` 中的 `component_index.json`、`leaf_nodes.json`、`summary.json` 真实存在且可被 `json.loads` 解析 |
| R5 `artifact_node` | 组件 id 中存在含 `run.py` 的 artifact 节点（对应 `scripts/run.py`） |

```mermaid
flowchart TD
  A["参数校验\n--fsoft-src/codewiki 存在\n--fixture 存在"] --> B["sys.path.insert(0, src_root)\n创建 --out 目录"]
  B --> C["handle_analyze_repo\nuse_gitignore=False"]
  C --> R1{"R1 非 error\n且 session_id + files?"}
  R1 -->|否| E2["退出码 2\n打印 payload_head"]
  R1 -->|是| R2["R2 stats 组件/叶子 > 0\n含 python 与 typescript"]
  C --> R4["R4 三个 workspace JSON\n存在且可解析"]
  B --> D["DependencyGraphBuilder\n.build_dependency_graph"]
  D --> R3["R3 handler 依赖 engine"]
  D --> R5["R5 存在 run.py artifact 节点"]
  R2 --> ALL{"所有判据为真?"}
  R3 --> ALL
  R4 --> ALL
  R5 --> ALL
  ALL -->|是| E0["退出码 0"]
  ALL -->|否| E2
  C -.->|异常| E3["退出码 3\n输出 exception traceback"]
  D -.->|异常| E3
```

## 图构建正确性验收（`probe-graph-patch.py`）

对同一仓库分别用基线与修复后源码完整构建一次依赖图，逐项比对两份快照并输出耗时与内容指纹。用法：

```bash
python tools/fsoft-engine/probe-graph-patch.py --repo . --out /tmp/graph-patch
```

`_build` 生成的快照包含每个组件的 `depends_on`（兼容 `dependsOn` / `depends_on` 两种属性名）、`component_type`、`relative_path`，以及 `leaf_nodes`；内容指纹是对排序后的 `{"components", "leaf_nodes"}` 做 SHA-256 并截取前 16 位，只覆盖参与比对的字段、顺序无关，便于人眼核对。

| 判据 | 含义 | 失败时附带信息 |
|------|------|----------------|
| C1 `component_set` | 组件 id 集合完全相同 | `missing_in_patched`、`extra_in_patched`（各取前 20） |
| C2 `dependencies` | 每个组件的 `depends_on` 集合完全相同 | `dep_mismatches`（含组件 id 与两侧前 10 项） |
| C3 `component_metadata` | `component_type` 与 `relative_path` 完全相同 | `meta_mismatches` |
| C4 `leaf_nodes` | 叶子节点集合完全相同 | `leaf_only_baseline`、`leaf_only_patched` |
| C5 `sources_differ` | 两份源码的关键分析器文件确实不同（防呆） | `note` 提示耗时应近似相等 |

结果还包含 `baseline` / `patched` 的 `seconds`、`components`、`leaves`、`fingerprint`，以及 `speedup = baseline.seconds / patched.seconds`。全部 C1–C5 为真时退出 0，否则 2；`--fsoft-src` / `--baseline-src` 下缺 `codewiki/`、`--repo` 不存在或子进程构建失败时输出 `error` 并退出 3。

## 调用点级比对（`probe-graph-callsites.py`）

**为什么需要它**：`probe-graph-patch.py` 的 C1–C4 与内容指纹只覆盖组件级 `dependsOn`。若某个 callee 被悄悄换成另一个、而两者归属同一个组件，组件级比对完全看不出来——本轮「类节点不在缓存键里」正是这个形态：`B.poke` 被解析成 `A.poke`，不报错、不改结构、不改边数。必须下沉到 relationship 级别逐条比对 `(caller, callee, call_line)`。

**如何拿到 relationships**：不重新调用分析器，而是给 `DependencyParser._build_components_from_analysis` 套一层记录器，截获真实入口传入的 `call_graph_result["relationships"]`，随后调用原方法——因此这只是一次正常的 `build_dependency_graph`，顺手保留了中间产物。`collect` 在 `finally` 中恢复原方法，兼容 dict 与对象两种 relationship 形态。

```mermaid
sequenceDiagram
  participant Main as probe-graph-callsites.py 主进程
  participant SubB as 子进程 baseline
  participant SubP as 子进程 patched
  participant DP as DependencyParser
  participant GB as DependencyGraphBuilder

  Main->>Main: 校验两份 codewiki/、repo、_sources_differ
  Main->>SubB: --self-collect {fsoft_src: baseline, tag: baseline}
  SubB->>DP: 包装 _build_components_from_analysis
  SubB->>GB: build_dependency_graph()
  GB->>DP: call_graph_result["relationships"]
  DP-->>SubB: captured relationships
  SubB-->>Main: JSON {components, edges}
  Main->>SubP: --self-collect {fsoft_src: fsoft, tag: patched}
  SubP->>DP: 包装 _build_components_from_analysis
  SubP->>GB: build_dependency_graph()
  GB->>DP: call_graph_result["relationships"]
  DP-->>SubP: captured relationships
  SubP-->>Main: JSON {components, edges}
  Main->>Main: 集合差集 only_in_baseline / only_in_patched
  Main-->>Main: ok = component_sets_equal 且 relationship_sets_equal
```

用法：

```bash
python tools/fsoft-engine/probe-graph-callsites.py <被测仓库>
python tools/fsoft-engine/probe-graph-callsites.py <被测仓库> \
    --fsoft-src vendor/fsoft-codewiki --baseline-src .probe-fsoft/src --json
```

输出包含 `ok`、`sources_differ`、`component_sets_equal`、`relationship_sets_equal`、`relationships`（被测侧边数）、`only_in_baseline` / `only_in_patched`（差异边数）与两侧各 5 条样本。退出码 0 = 边集完全相同，1 = 有差异，3 = 环境问题或两份源码内容相同。

## 分析器行为回归（`test-vendored-analyzers.py`）

运行期补丁层退役时，配套测试一起被删掉；但其中一半测的并非补丁本身，而是**优化后分析器必须维持的等价语义**。本文件将这 14 条用例以**上游快照为参照**恢复：上游是「未优化的同一个算法」，其产物就是这份用例的正确答案；两边不同即说明优化改坏了语义，无需人工写死期望值（此前正是因为相信手写期望值，把 Ruby 误判成「线性、无此问题」）。

每条用例比较 `(component.id, component_type)` 与 `(caller, callee, call_line)` 的排序列表——调用关系精确到 `call_line`，因为「callee 被换成另一个但行号不变」正是最隐蔽的形态。

| 用例 | 针对的缓存键语义 |
|------|------------------|
| `java-field-init` | 两个类各有同名字段 `w` 指向 `A` / `B`，调用点在字段初始化表达式里；缓存键丢掉类节点会把 `B.poke` 静默换成 `A.poke` |
| `scala-position` | 同方法内 `w` 在 `val w` 声明前解析到类字段、声明后解析到局部变量；只按 `(方法, 变量名)` 缓存会串味 |
| `cpp-nested` | 外层与内层块各有同名变量 `w`；必须按最内层块做键，逐层祖先搜索先命中内层 |
| `js-redeclared` | 同一 scope 的重复声明命中后出现的 `Second`（LIFO / first-wins 表语义）；取了先出现的那条就会换目标 |
| `ts-new-over-annotation` | `const s: Store = new Fresh()` 中 `new` 表达式优先于类型标注，应解析为 `Fresh` |
| `rust-struct` | 两个结构体都有同名字段 `inner` 但类型不同；缓存键若只留字段名而丢掉 owner，会静默换 callee |
| 其余 8 条 | `java-calls`、`kotlin-calls`、`csharp-calls`、`cpp-calls`、`scala-calls`、`ruby-calls`、`js-calls`、`ts-calls`：普通调用路径的基本覆盖 |

实现要点：

- `--self-run <payload.json> <out.json>` 在独立解释器里跑完 14 条用例并把产物写入 JSON 文件；临时目录用 `tempfile.mkdtemp` 而非 `mkstemp`，因为 Windows 上 `mkstemp` 返回的 fd 一直打开，再写该路径会报 `WinError 32`。
- **空真防护**：若某一侧缺少某条用例产物（入口改名导致用例没跑到），或参照侧产物为空（用例对上游本身就没有产出），都直接计为失败，不让「一致」变成空真。
- 支持 `--json`，默认逐条打印 `ok` / `FAIL` 与差异样本；退出码 0 全一致、1 有差异、3 环境问题。

## 回归测试的区分力验证（`verify-vendored-analyzers.py`）

「刚写的断言全绿」不代表它有区分力——此前抓到过四条恒真断言，它们都曾经全绿。本脚本把「断言会变红」变成可执行事实：对 `vendor/fsoft-codewiki` 做一处定点变异 → 运行 `test-vendored-analyzers.py --json` → 期望**非零退出**。若任何一条变异跑出绿色，脚本自身以 1 结束。

| 变异（模拟的真实 bug） | 文件 | 改动 |
|------------------------|------|------|
| Java 缓存键丢掉类节点 | `java.py` | `scope_key(nearest_node(node, ("class_declaration",)))` → `None` |
| Scala 缓存键丢掉声明位置桶 | `scala.py` | `(*scope, position)` → `(*scope, 0)` |
| C++ 缓存键改用最外层 `translation_unit` | `cpp.py` | 块节点类型集合 → `("translation_unit",)` |
| JS 重复声明改成后写覆盖（去掉 first-wins 守卫） | `javascript.py` | `if name not in table:` → `if True:` |
| TS 让类型标注优先于 `new` 表达式 | `typescript.py` | `new_expr = self._find_child_by_type(...)` → `new_expr = None` |
| Rust 缓存键丢掉 owner | `rust.py` | `key = (owner, field_name)` → `key = field_name` |

每条变异与上一节的 6 条语义用例一一对应。脚本在 `try/finally` 中按原始字节备份并还原文件，包括中途失败的情形；结果按「变红 / 仍然全绿 / 锚点失效 / 环境问题」分类打印。锚点失效意味着上游或 vendor 源码已变、该变异无效，需要同步更新 `MUTATIONS`。

```mermaid
flowchart TD
  S["遍历 MUTATIONS 6 条"] --> B["读取原文件字节 backup"]
  B --> F{"原文锚点存在?"}
  F -->|否| BAD["记 锚点失效\nstderr 告警"]
  F -->|是| M["replace(..., 1) 定点变异"]
  M --> T["subprocess 运行\ntest-vendored-analyzers.py --json"]
  T --> C{"退出码"}
  C -->|0| G["记 仍然全绿\n测试无效"]
  C -->|3| E["记 环境问题"]
  C -->|其他| R["记 变红 OK"]
  R --> RESTORE
  G --> RESTORE
  E --> RESTORE
  BAD --> RESTORE
  RESTORE["finally: path.write_bytes(backup)\n无条件还原源码"] --> N{"还有变异?"}
  N -->|是| S
  N -->|否| OUT{"全部为 变红?"}
  OUT -->|是| OK["退出码 0"]
  OUT -->|否| FAIL["列出缺乏区分力的变异\n退出码 1"]
```

## 性能探针

三个性能脚本回答不同层级的问题，且都明确标注了测量口径的边界。

### 真实仓库图段耗时（`probe-graph-timing.py`）

回答「谁慢」；与 `probe-graph-patch.py` 的「修复前后对比」分工。`--fsoft-src` 指向 `vendor/fsoft-codewiki` 或 `.probe-fsoft/src` 即可切换两侧读数（`engine_source` 字段按路径是否含 `vendor` 标为 `vendor` / `upstream`；此前用于切换的 `--patch` 开关已随补丁层退役）。

`--per-language` 通过包装 `CallGraphAnalyzer._analyze_code_file` 用 `time.perf_counter()` 给每个文件计时，汇总 `by_language`（按总耗时降序）、`slowest_files`（前 `--top` 个，默认 15）与 `parse_seconds_total`。注意这层包装会带来微秒级的 per-file `perf_counter` 开销，因此要量纯净全局耗时不应带 `--per-language`。另外，该脚本的 `Config` **未注入 `source_exclude_patterns`**，其读数口径包含 `vendor` 等目录，与真实入口的排除清单不完全一致；跨轮比较须固定同一口径。

### 并行收益（`probe-graph-parallel.py`）

补丁后逐文件分析占剩余时间的 57%–81%，而原实现是串行 `for` 循环（`call_graph_analyzer.py:123`）。本脚本直接量化进程池 vs 线程池 vs 串行的收益，仅测 JS/TS/Rust 三种语言：它们的 `analyze_*_file` 是纯函数，不读写分析器实例的跨文件状态，可安全并行；Python / Dart / Go / Lean 存在 `_python_project_modules` / `_dart_directives` / `_go_visible` / `_reset_lean_state` 等跨文件状态，不在范围内。

文件集通过 `AnalysisService._analyze_structure` + `call_graph_analyzer.extract_code_files` 复用上游发现逻辑，保证与真实构建一致。对 `--workers`（默认 `1,2,4,8`）逐一跑 `ThreadPoolExecutor` 与 `ProcessPoolExecutor`，输出 `serial_seconds` 及每次运行的 `seconds`、`speedup_vs_serial`、`functions_found`、`results_match`。

> **重要边界**：这是性能探针，不是正确性探针。`_parse_one` 把读文件 `OSError` 与分析异常都吞成「0 条函数」，以便量完整个仓库而不在第一个坏文件上崩掉；因此 `results_match` 只能说明两侧解析出的函数数一致，**不能作为产物正确的证据**。正确性由 `probe-graph-patch.py`、`probe-graph-callsites.py` 与 `test-vendored-analyzers.py` 负责。

### 扫描复杂度增长指数（`probe-graph-scan-scaling.py`）

`docs/graph-scan-hotspots.md` 的复现脚本：为每种语言合成「一个对象 + N 个调用点」的源码，在 `SIZES = (100, 400, 1600)` 上跑该语言的公开入口，以 `log(t1600 / t100) / log(16)` 反推增长指数 `k`（`k <= 1.0` 线性，`k > 1.2` 超线性，表示存在按调用点重做的重复工作）。

构造方式必须统一：同样在 JS 上，「一个 `new` + N 次调用」（本脚本采用，贴近真实代码）量出 `71.6 / 1121.1 / 19274.6 ms → k = 2.08`，而「每行各 `new` 一次再调用」量出 `14.9 / 131.3 / 1656.3 ms → k = 1.70`。两者都超线性但幅度不同，因此跨语言、跨轮比较必须用同一种构造与同一份源码。

| 类别 | 语言 | 热点锚点 `(类, 方法)` | 说明 |
|------|------|------------------------|------|
| 超线性、有热点 | `js` | `TreeSitterJSAnalyzer._find_new_initializer` | 按调用点重复查找 `new` 初始化器 |
| 超线性、有热点 | `ts` | `TreeSitterTSAnalyzer._find_declared_type` | 按调用点重复查找声明类型 |
| 超线性、有热点 | `rust` | `TreeSitterRustAnalyzer._struct_field_type` | 按调用点重复解析结构体字段类型 |
| 超线性、有热点 | `java`、`kotlin`、`csharp`、`cpp`、`scala` | 各自的 `_find_variable_type` | 按调用点重复查找变量类型 |
| 超线性、有热点 | `ruby` | `TreeSitterRubyAnalyzer._receiver_class` | 必须用**局部变量** `w`；用实例变量 `@w` 不会触发该分支，误得 `k≈1.18` |
| 线性、无热点 | `go`、`dart`、`zig`、`php`、`c` | `None` | 量整份文件解析成本，`k < 1` 表示无超线性项 |

脚本先用 N=100 的用例给热点方法包一层计数器，验证 `hits > 0` 才继续测量；若命中 0 次则直接报「这条曲线量的不是热点」而不是给出一个会误导结论的 `k`。`--lang` 可重复指定语言，`--json` 输出结构化结果。`--no-patch` 在指向 `vendor` 时会主动报错，提醒改用 `--fsoft-src .probe-fsoft/src` 量「修复前」——修复已固化在 vendor 源码里，不再由运行期开关切换。

## 命令速查

```bash
# 1. 环境准备（在仓库外建 venv，见 构建、打包与环境配置）
bash tools/fsoft-engine/setup-env.sh ../.probe-fsoft/venv ../vendor/fsoft-codewiki

# 2. 阶段 1A：无模型图 + artifact 链路（中文空格路径）
python tools/fsoft-engine/probe-no-llm-graph.py --fsoft-src ../vendor/fsoft-codewiki

# 3. 图结构等价与修复收益（C1-C5）
python tools/fsoft-engine/probe-graph-patch.py --repo . --out /tmp/graph-patch

# 4. 调用点级 relationship 比对
python tools/fsoft-engine/probe-graph-callsites.py <被测仓库> --json

# 5. 分析器语义回归 + 变异验证
python tools/fsoft-engine/test-vendored-analyzers.py --json
python tools/fsoft-engine/verify-vendored-analyzers.py

# 6. 性能：单仓耗时 / 并行收益 / 扫描增长指数
python tools/fsoft-engine/probe-graph-timing.py --fsoft-src ../vendor/fsoft-codewiki \
    --repo <被测仓库> --per-language
python tools/fsoft-engine/probe-graph-parallel.py --fsoft-src ../vendor/fsoft-codewiki \
    --repo <被测仓库> --workers 1,2,4,8
python tools/fsoft-engine/probe-graph-scan-scaling.py --lang rust --json
python tools/fsoft-engine/probe-graph-scan-scaling.py --fsoft-src ../.probe-fsoft/src --lang js
```

## 与其他模块的关系

- **构建与环境底座**：[构建、打包与环境配置](build-packaging-and-configuration.md) 提供 `setup-env.sh`、`constraints.txt` / `locked-requirements.txt` 与 `中文 空格 fixture`；本模块复用其双环境对照与默认 fixture。
- **源码分析面唯一定义**：`lib/engine/python/source_surface.py`（见 [FSoft Python 运行时：源码分析](fsoft-engine-python-runtime-source-analysis.md)）提供 `source_exclude_patterns`，使探针与真实引擎入口共享同一套排除规则，同时避免 `entry.py` 的 stdout 守卫干扰。
- **引擎入口与协议**：`lib/engine/python/entry.py`（见 [FSoft Python 运行时入口与通道守卫](fsoft-engine-python-runtime-entry-and-channel-guard.md)）说明协议帧与 stdout 守卫；`probe-no-llm-graph.py` 绕开协议入口直接调 `handle_analyze_repo`，实现纯引擎侧验收。
- **运行时生命周期与环境诊断**：[原生运行时生命周期与环境进程](native-runtime-lifecycle-and-snapshot-state-env-and-process.md) 中的 `doctor` 与环境锁负责运行期依赖闭合；本模块负责引擎源码本身的正确性与性能验证，二者互不替代。
- **宿主侧调度**：[扩展编排 API 与 Worker](extension-orchestration-api-and-worker.md) 触发真实编译任务；探针不经过插件与模型，可在编译之外独立执行。

## 常见排错提示

| 现象 | 原因与处理 |
|------|------------|
| 退出码 3 且报「两份源码内容相同」 | `--fsoft-src` 与 `--baseline-src` 指到了同一处；检查是否误把 `vendor` 与上游快照写成同一路径 |
| 退出码 3 且报「构建没有输出 JSON」 | 子进程 import 了会劫持 `sys.stdout` 的模块（典型是 `entry.py`）；排除清单应来自 `source_surface.py` |
| `verify-vendored-analyzers.py` 报「锚点失效」 | vendor 分析器源码已更新，`MUTATIONS` 中的原文片段不再匹配；需按新源码更新锚点后重跑 |
| `probe-graph-scan-scaling.py` 报「用例没有触发热点」 | 用例构造或分析器实现已变化，此时打印的 `k` 无意义；不要把它解读为「该语言线性、无问题」 |
| `probe-graph-parallel.py` 的 `results_match: true` | 仅代表函数数一致；不可作为并行产物正确性依据，须另跑回归与调用点比对 |
| `probe-graph-scan-scaling.py` 跨轮 `k` 无法比较 | 确认使用同一用例构造与同一份源码（默认 vendor = 修复后，`.probe-fsoft/src` = 修复前） |
