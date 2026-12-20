---
title: 图探针与性能验收工具（root_6_graph_probes）
type: module
source_files:
  - tools/fsoft-engine/probe-graph-callsites.py
  - tools/fsoft-engine/probe-graph-parallel.py
  - tools/fsoft-engine/probe-graph-patch.py
  - tools/fsoft-engine/probe-graph-scan-scaling.py
  - tools/fsoft-engine/probe-graph-timing.py
  - tools/fsoft-engine/probe-no-llm-graph.py
tags: []
generated_by: fsoft-native
fsoft_page: root_6/root_6_graph_probes.md
---
# 图探针与性能验收工具（root_6_graph_probes）

## 简介

`root_6_graph_probes` 收录了 `tools/fsoft-engine/` 下的六个 Python 探针脚本。它们围绕**依赖图（dependency graph）构建阶段**提供一组离线、可复现的验收与测量手段：既验证 FSoft 引擎源码改动（"修复前 / 修复后"）是否改变产物、是否真正带来性能收益，也定位真实仓库上"谁慢"、各语言的扫描增长指数，以及无模型链路在中文/空格路径下能否跑通。

这些探针的共同特征是：**不调用任何模型、不依赖 DSH 插件运行时、可直接对任意 FSoft 源码树重跑**。它们是开发/验收工具，并未随 npm 包发布——`package.json` 的 `files` 清单只收录了 `tools/fsoft-engine/setup-env.sh`、`constraints.txt`、`locked-requirements.txt`，而没有收录这些探针。

## 1. 模块定位与设计背景

### 1.1 为什么需要独立的探针

插件的主编译链路（见 [引擎客户端](root-engine-client.md)、[入口与运行时](root-4-entry.md)）是"图 + 模型"混合的，且受 DSH 调度、工作区注册、article 契约闸门等多层影响。一旦要判断"图阶段本身"的正确性或性能，在主链路上量会被无关因素污染。因此本模块把图阶段单独拆出来：

- **正确性问题**：组件级 `dependsOn` 比对看不到"callee 被悄悄换成同一组件内另一个类节点"这类变化（如 `B.poke` 被解析成 `A.poke`），必须下沉到 `relationship` 级逐条比 `(caller, callee, call_line)` —— 这正是 `probe-graph-callsites.py` 的来历。
- **性能问题**：修复后逐文件分析占剩余时间的 57%–81%，且原本是串行 `for` 循环；需要分别量"整体收益"（`probe-graph-patch.py`）、"谁慢"（`probe-graph-timing.py`）、"能否并行"（`probe-graph-parallel.py`）、"为什么慢/增长指数"（`probe-graph-scan-scaling.py`）。
- **链路分阶段验收**：无 LLM 的原生图是整条迁移里唯一完全无模型的一环，先跑通它才能在后续阶段把"模型链路故障"和"图/artifact 链路故障"分开定位 —— 这是 `probe-no-llm-graph.py` 的目标。

### 1.2 两份源码树

多个探针采用"同一仓库跑两遍、对比两份源码"的范式：

| 角色 | 默认路径 | 含义 |
| --- | --- | --- |
| 被测 / 修复后 | `vendor/fsoft-codewiki` | 仓库内 vendor 的 FSoft 源码，含本仓库的修复（见其 `FORK.md`） |
| 基线 / 修复前 | `.probe-fsoft/src` | 逐字节一致的上游快照 |

由于修复已经落进源码而非运行期补丁，"修复前 / 修复后"由 `--fsoft-src` 与 `--baseline-src` 指向哪份源码决定。所有探针都要求源码根下存在 `codewiki/` 包，否则以环境问题退出（见第 7 节退出码）。

### 1.3 进程隔离的必要性

`codewiki` 一旦被 `import` 就进入 `sys.modules`，同一进程内再改 `sys.path` 也不会换实现。历次探针都踩过这个坑：早期只在第二次采集前插入插件目录，补丁层删除后两次收集实际是同一份源码——"0 差异"必然成立，等于什么都没验。因此凡需双源码对比的探针都采用 **"父进程编排 + 子进程自采集"** 模式：

- 父进程用 `subprocess.run([sys.executable, <本脚本>, --self-xxx, payload], ...)` 启动独立解释器；
- 子进程在入口处先 `sys.path.insert(0, <指定源码根>)`，再执行单次构建/采集，把结果以 JSON 打印到 stdout；
- 父进程从 stdout 倒序取第一条以 `{` 开头的行解析结果。

此外，`probe-graph-patch.py` 与 `probe-graph-callsites.py` 都内置 `_sources_differ()` 防呆：比较 `javascript.py`、`typescript.py`、`rust.py`、`ast_parser.py` 四个关键分析器文件的字节内容，两份源码若相同则直接判定比对无意义（退出码 3）。

## 2. 组件总览

| 脚本（`tools/fsoft-engine/`） | 核心函数 | 职责 | 对比方式 |
| --- | --- | --- | --- |
| `probe-graph-patch.py` | `main` | 验收图性能修复的正确性与收益（C1–C5 + 指纹 + 耗时） | 双进程、双源码 |
| `probe-graph-callsites.py` | `main` | 调用点级逐条比对 `(caller, callee, call_line)` | 双进程、双源码 |
| `probe-graph-timing.py` | `main` | 在真实仓库上量图段耗时，可按语言汇总慢文件 | 单进程、可指定源码 |
| `probe-graph-parallel.py` | `main` | 量逐文件分析串行 vs 线程 vs 进程的并行收益 | 单进程、多执行器 |
| `probe-graph-scan-scaling.py` | `main` 及 14 个语言工厂 `_js`/`_ts`/… | 按语言反推扫描增长指数 k | 单进程、合成用例 |
| `probe-no-llm-graph.py` | `main` | 阶段 1A：无 LLM 原生图在中文/空格路径下跑通（R1–R5） | 单进程、fixture |

## 3. 架构与依赖关系

### 3.1 总体架构

```mermaid
flowchart TB
    subgraph SRC["外部输入"]
        FSOFT["vendor/fsoft-codewiki<br/>修复后源码"]
        BASE[".probe-fsoft/src<br/>上游快照"]
        REPO["被测仓库"]
        FIX["fixtures/中文 空格 fixture"]
    end

    subgraph SHARED["共享基础设施"]
        EXCL["source_surface.source_exclude_patterns<br/>排除清单"]
        ENV["setup-env.sh<br/>冻结环境 + grammar 预下载"]
        PLACE["占位 Config<br/>not-needed / unused"]
    end

    subgraph PROBES["本模块六个探针"]
        PATCH["probe-graph-patch.py<br/>C1-C5 正确性 + 收益"]
        CALL["probe-graph-callsites.py<br/>relationship 级比对"]
        TIMING["probe-graph-timing.py<br/>谁慢"]
        PAR["probe-graph-parallel.py<br/>串行/线程/进程"]
        SCALING["probe-graph-scan-scaling.py<br/>增长指数 k"]
        NOLLM["probe-no-llm-graph.py<br/>阶段 1A 验收"]
    end

    subgraph OUT["结构化输出"]
        JSON["stdout JSON"]
        CODE["退出码 0/1/2/3"]
    end

    FSOFT --> PATCH
    BASE --> PATCH
    FSOFT --> CALL
    BASE --> CALL
    FSOFT --> TIMING
    FSOFT --> PAR
    FSOFT --> SCALING
    FSOFT --> NOLLM
    REPO --> PATCH
    REPO --> CALL
    REPO --> TIMING
    REPO --> PAR
    FIX --> NOLLM
    EXCL --> PATCH
    EXCL --> CALL
    ENV --> FSOFT
    ENV --> BASE
    PLACE --> PATCH
    PLACE --> CALL
    PLACE --> TIMING
    PLACE --> NOLLM
    PROBES --> JSON
    PROBES --> CODE
```

### 3.2 代码依赖图

下图展示各探针实际 `import` 的引擎接口与共享模块。所有 `codewiki.*` 导入来自 `--fsoft-src` 指定的源码树；`source_surface` 来自插件自身的 `lib/engine/python/`。

```mermaid
flowchart LR
    subgraph PLUGIN["插件自带模块"]
        SS["source_surface.py<br/>source_exclude_patterns"]
    end

    subgraph ENGINE["codewiki（来自 --fsoft-src）"]
        CFG["Config"]
        BUILDER["DependencyGraphBuilder"]
        PARSER["DependencyParser<br/>_build_components_from_analysis"]
        ASVC["AnalysisService<br/>_analyze_structure"]
        CGA["CallGraphAnalyzer<br/>_analyze_code_file"]
        SESS["mcp.session.SessionStore"]
        ANA["mcp.tools.analysis<br/>handle_analyze_repo"]
        AN["analyzers.*<br/>analyze_*_file"]
    end

    SS --> PATCH["probe-graph-patch.py"]
    SS --> CALL["probe-graph-callsites.py"]
    BUILDER --> PATCH
    CFG --> PATCH
    BUILDER --> CALL
    CFG --> CALL
    PARSER --> CALL
    BUILDER --> TIMING["probe-graph-timing.py"]
    CFG --> TIMING
    CGA --> TIMING
    ASVC --> PAR["probe-graph-parallel.py"]
    AN --> PAR
    AN --> SCALING["probe-graph-scan-scaling.py"]
    SESS --> NOLLM["probe-no-llm-graph.py"]
    ANA --> NOLLM
    BUILDER --> NOLLM
    CFG --> NOLLM
```

`source_surface.py` 属于支持模块 `root_4/root_4_support.md`；`setup-env.sh` 与 fixture、分析器测试脚本属于 `root_6/root_6_analyzer_tests.md`；`handle_analyze_repo` 所在引擎入口见 `root_4/root_4_entry.md`。

## 4. 共享基础设施

### 4.1 排除清单

`probe-graph-patch.py` 与 `probe-graph-callsites.py` 必须复现真实入口的源码排除清单（排除 `vendor/`、`.codewiki/`、孤立 gitlink）。两者都从 `source_surface.source_exclude_patterns` 取，而非从 `entry` 取——因为 `entry` 在模块顶层劫持 `sys.stdout`，导入它会把探针自己的 `print` 一起吞掉。实测若不传这份清单，`vendor` 里的第三方源码会被当成项目源码分析，组件数从 595 膨胀到 2188，耗时与图结构都失真。实现细节见 `root_4/root_4_support.md`。

`probe-graph-timing.py` 与 `probe-no-llm-graph.py` 则通过 `Config(..., use_gitignore=True/False)` 控制排除，不直接注入 `exclude_patterns`。

### 4.2 子进程自采集模式

```mermaid
sequenceDiagram
    participant U as 用户/CI
    participant P as 父进程探针 main
    participant S1 as 子进程 baseline
    participant S2 as 子进程 patched
    U->>P: 启动探针（repo + 两份源码）
    P->>P: 校验 codewiki/ 存在、仓库存在
    P->>P: _sources_differ 防呆检查
    P->>S1: --self-build/--self-collect + payload(baseline)
    S1->>S1: sys.path.insert(0, baseline)
    S1->>S1: 构建依赖图并打印 JSON
    P->>S2: --self-build/--self-collect + payload(patched)
    S2->>S2: sys.path.insert(0, patched)
    S2->>S2: 构建/采集并打印 JSON
    P->>P: 倒序取首行 JSON 解析
    P->>P: 逐项比对 + 计时 + 生成结果
    P->>U: stdout JSON + 退出码
```

`parse_args` / `main` 在检测到 `--self-build`（patch）或 `--self-collect`（callsites）时进入内部模式，解析 JSON payload 后只跑单次构建并 `SystemExit(0)`，不进入正常参数解析。

### 4.3 环境准备

`setup-env.sh`（`tools/fsoft-engine/setup-env.sh`）为探针提供可信的 FSoft 原生引擎运行环境。由于 FSoft 依赖树中 `openai` / `pydantic-ai-slim` / `pydantic` 版本约束互相打架，`pip install -r freeze.txt` 正常解析必然 `ResolutionImpossible`；脚本改为把冻结清单当作已解析的快照，用 `--no-deps` 全量落盘，再 `pip check` 验证依赖闭合，并预下载 `tree-sitter-language-pack` 的 grammar（dart/go/lean/vue/zig 等），最后做 import 冒烟。脚本只在插件仓库之外建 venv，不碰 DSH 进程的 Python。更完整的环境说明见 `root_6/root_6_analyzer_tests.md`。

### 4.4 占位 Config

所有构建依赖图的探针都传入同一组占位模型配置：`llm_base_url="not-needed"`、`llm_api_key="not-needed"`、`main_model="unused"`、`cluster_model="unused"`。图构建完全不碰模型；注释明确说明"填真值只会让误配置变得隐蔽"。

## 5. 各探针详解

### 5.1 `probe-graph-patch.py` — 修复正确性与收益

同一仓库在图源码上构建两遍（baseline 与 patched），逐项比对并打印耗时。判据全部为真才通过，否则退出码 2：

| 判据 | 内容 |
| --- | --- |
| C1 | 组件集合完全相同（数量 + 每个 id） |
| C2 | 每个组件的 `dependsOn` 集合完全相同 |
| C3 | 每个组件的 `component_type` / `relative_path` 完全相同 |
| C4 | 叶子节点集合完全相同 |
| C5 | 两份源码确实是不同的代码（比较四键分析器字节，防呆） |

`_build()` 返回可比对的快照：每个组件的 `depends_on`、`component_type`、`relative_path`，以及排序后的 `leaf_nodes`。内容指纹 `fingerprint` 是这些字段与叶子集合按 `sort_keys=True` 序列化的 SHA-256 前 16 位，顺序无关，便于人眼核对。结果还包含 `speedup = baseline.seconds / patched.seconds`。异常时输出带 `traceback` 的 JSON 并以 3 退出。

```
python tools/fsoft-engine/probe-graph-patch.py --repo . --out /tmp/graph-patch
```

### 5.2 `probe-graph-callsites.py` — 调用点级比对

`probe-graph-patch.py` 的 C1–C4 与内容指纹只覆盖组件级 `dependsOn`。若 callee 被换成同一组件内的另一个类节点，只要不报错、不改结构、不改边数，组件级比对就看不见。本探针下沉到 relationship 级：给 `DependencyParser._build_components_from_analysis` 套一层记录器，截获真实入口传入的 `call_graph_result["relationships"]`，再执行正常的 `build_dependency_graph`。因此这是一次正常构建，只是顺手留下中间产物。

每条 relationship 归一化为 `(caller, callee, call_line)` 三元组。结果与 patch 探针类似：两份源码各起子进程采集，比对组件集合与关系集合，输出 `relationship_sets_equal`、`only_in_baseline` / `only_in_patched` 计数及各 5 条样本。退出码 0=边集完全相同，1=有差异，3=环境问题或两份源码相同。

```
python tools/fsoft-engine/probe-graph-callsites.py <被测仓库>
python tools/fsoft-engine/probe-graph-callsites.py <被测仓库> \
    --fsoft-src vendor/fsoft-codewiki --baseline-src .probe-fsoft/src
```

### 5.3 `probe-graph-timing.py` — 谁慢

在任意仓库上单独量图段耗时，不依赖 DSH、不需要模型。与 `probe-graph-patch.py` 的分工是"那个前后对比，这个量谁慢"。耗时差异全部来自 `--fsoft-src` 指向哪份源码：`vendor` 那份含记忆化修复，`.probe-fsoft/src` 是上游快照；结果里 `engine_source` 字段按路径中是否含 `vendor` 标注为 `vendor` 或 `upstream`。

`--per-language` 通过临时包一层 `CallGraphAnalyzer._analyze_code_file` 记录每个文件的耗时，按语言汇总 `by_language`、列出最慢的 `top`（默认 15）个文件，并给 `parse_seconds_total`。注释提醒：该包装挂在全局测量路径上，会因每次 `perf_counter` 引入微秒级开销；量纯净全局耗时不要带这个开关。

```
python tools/fsoft-engine/probe-graph-timing.py \
    --fsoft-src ../vendor/fsoft-codewiki \
    --repo "../Wxxy-CampusLogin" --out /tmp/gt --per-language
```

### 5.4 `probe-graph-parallel.py` — 并行收益

量"逐文件分析"的进程 vs 线程 vs 串行收益。只测 JS/TS/Rust：它们的 `analyze_*_file` 是纯函数，不读写分析器实例的跨文件状态，可安全并行；Python/Dart/Go/Lean 有跨文件状态（`_python_project_modules` / `_dart_directives` / `_go_visible` / `_reset_lean_state`），不在范围内。

脚本复用上游 `AnalysisService._analyze_structure` 与 `call_graph_analyzer.extract_code_files` 保证文件集与真实构建一致（注意 `file_tree` 是目录树 dict，不是 `code_files` 列表）。先跑一遍串行得 `serial_seconds` 与 `total_fns`，再对 `--workers`（默认 `1,2,4,8`）的每个值分别用 `ThreadPoolExecutor` 与 `ProcessPoolExecutor` 跑 `pool.map(_parse_one, ...)`，记录 `seconds`、`speedup_vs_serial`、`functions_found`、`results_match`。

**关键定位**：这是性能探针，不是正确性探针。`_parse_one` 把读文件异常与分析异常都吞成"0 条函数"，因此 `results_match` 只能说明两边解析出的函数数一致，不能作为产物正确的证据；正确性由 `probe-graph-patch.py`（C1–C5 + 指纹）与 `probe-graph-callsites.py`（relationship 级）负责。

```
python tools/fsoft-engine/probe-graph-parallel.py \
    --fsoft-src vendor/fsoft-codewiki --repo <repo> --workers 1,2,4,8
```

### 5.5 `probe-graph-scan-scaling.py` — 增长指数

复现 `docs/graph-scan-hotspots.md` 中"本机实测"数字的脚本。对每种语言合成一份"一个对象 + N 个调用点"的源码，按 `SIZES = (100, 400, 1600)` 跑该语言的公开入口，用 `log(t1600/t100)/log(16)` 反推增长指数 k。判读口径：`k <= 1.0` 线性；`k > 1.2` 超线性（存在按调用点重做的重复工作）。

**用例构造必须统一**：同一门语言，"一个 new + N 次调用"（本脚本做法，贴近真实代码）与"每行各 new 一次再调用"给出的 k 差别很大（JS 分别约 2.08 与 1.70），后者每次 new 让查找在最近声明处命中、探索更浅。跨语言比较必须用同一种构造。

每种语言由 `LANGS` 注册三个元素：源码工厂、`(模块名, 入口函数名)`、以及 `(分析器类名, 热点方法名)` 或 `None`。脚本先给热点方法包一层计数器跑一次，确认用例真的打到热点；若 0 次命中则报错而不是悄悄给 k——Ruby 用实例变量 `@w` 构造时 `_receiver_class` 一次都不会被调用，会误判成"线性、无此问题"，所以 `_ruby()` 特意使用局部变量 `w`。go/dart/zig/php/c 实测线性、无热点方法，第三元素为 `None`，其曲线量的是整份文件解析成本。

```
python tools/fsoft-engine/probe-graph-scan-scaling.py                    # 修复后（vendor）
python tools/fsoft-engine/probe-graph-scan-scaling.py --fsoft-src .probe-fsoft/src  # 修复前
python tools/fsoft-engine/probe-graph-scan-scaling.py --lang rust --json
```

注意 `--no-patch` 仅是提醒开关：若 `--fsoft-src` 仍指向含 `vendor` 的路径会直接报错，要求改指向 `.probe-fsoft/src`。

### 5.6 `probe-no-llm-graph.py` — 阶段 1A 验收

验证无 LLM 的原生依赖图（`handle_analyze_repo`）在中文/空格路径下跑通。这是引擎侧验收，不碰 DSH 插件、不需要任何模型或凭证。默认 fixture 是 `tools/fsoft-engine/fixtures/中文 空格 fixture`（结构见 `root_6/root_6_analyzer_tests.md`），包含 `src/core/engine.py` 的 `Engine`、`src/web/handler.py` 的 `Handler`、`scripts/run.py` 与 `src/web/task.ts`。

```mermaid
flowchart LR
    A["handle_analyze_repo<br/>SessionStore + fixture"] --> R1["R1 返回非 error JSON<br/>含 session_id / files"]
    A --> R2["R2 组件数>0 叶子>0<br/>语言含 python 与 typescript"]
    A --> R4["R4 三份 workspace JSON<br/>存在且可解析"]
    A --> B["DependencyGraphBuilder<br/>另取 components"]
    B --> R3["R3 存在 core.engine -> web.handler 边"]
    B --> R5["R5 artifact 节点含 scripts/run.py"]
    R1 --> OK["全部为真 → ok=true 退出码 0"]
    R2 --> OK
    R3 --> OK
    R4 --> OK
    R5 --> OK
```

探针直接调用 `handle_analyze_repo({"repo_path": ..., "output_dir": ..., "use_gitignore": False}, SessionStore())`，再据 `payload["files"]` 校验 `component_index.json` / `leaf_nodes.json` / `summary.json`；依赖边则另行调用 `DependencyGraphBuilder().build_dependency_graph()` 取 `dependsOn`，查找 `handler` 组件对 `engine` 的依赖（允许经边表或组件声明两种形态）。

## 6. 数据流与流程

### 6.1 双源码对比的通用数据流

```mermaid
flowchart TB
    A["参数解析与路径 resolve"] --> B{"codewiki/ 存在?"}
    B -- 否 --> E3["退出码 3<br/>环境问题"]
    B -- 是 --> C{"repo 是目录?"}
    C -- 否 --> E3
    C -- 是 --> D{"_sources_differ?"}
    D -- 否 --> E3B["退出码 3<br/>两份源码相同"]
    D -- 是 --> F["子进程跑 baseline"]
    F --> G["子进程跑 patched"]
    G --> H["归一化 + 集合运算"]
    H --> I["逐项判据 C1-C5 或 关系集合"]
    I --> J["JSON 结果 + 耗时/加速比"]
    J --> K{"全部通过?"}
    K -- 是 --> E0["退出码 0"]
    K -- 否 --> E2["退出码 1 或 2"]
```

### 6.2 探针分工与互补关系

```mermaid
flowchart TB
    Q{"要回答什么问题?"}
    Q -- "改动是否改变图产物?" --> P["patch 探针<br/>C1-C5 + 指纹"]
    Q -- "类节点是否被悄悄换掉?" --> C["callsites 探针<br/>relationship 级"]
    Q -- "哪份源码/哪个语言慢?" --> T["timing 探针<br/>按语言慢文件"]
    Q -- "能否并行提速?" --> PA["parallel 探针"]
    Q -- "为什么超线性?" --> S["scan-scaling 探针<br/>增长指数 k"]
    Q -- "无模型链路能跑通吗?" --> N["no-llm 探针<br/>R1-R5"]
    P --> FIX["确认修复无回归"]
    C --> FIX
    T --> DIAG["定位热点与语言"]
    S --> DIAG
    PA --> DIAG
    N --> STAGE["阶段 1A 准入"]
```

## 7. 退出码约定汇总

所有探针把结果以 JSON 打印到 stdout，`--json` 通常只影响排版（是否缩进/是否只输出 JSON）。约定：

| 脚本 | 0 | 1 | 2 | 3 |
| --- | --- | --- | --- | --- |
| `probe-graph-patch.py` | 全过 | — | 判据未过 | 异常/源码缺失 |
| `probe-graph-callsites.py` | 边集完全相同 | 有差异 | — | 环境问题或源码相同 |
| `probe-graph-timing.py` | 测量成功 | — | — | 环境/测量异常 |
| `probe-graph-parallel.py` | 正常完成 | — | — | （参数错误由 argparse 处理） |
| `probe-graph-scan-scaling.py` | 全部跑完 | 有语言没量出来 | — | 环境问题 |
| `probe-no-llm-graph.py` | 全过 | — | 判据未过 | 异常 |

`probe-graph-parallel.py` 内部把每个执行器的异常收进 `runs[].error`，不因此改变退出码；`probe-graph-scan-scaling.py` 的失败语言在表格中打印"错误：…"，并明确"这些行的缺省不是线性"。

## 8. 与其他模块的关系

- **`root_6/root_6_analyzer_tests.md`**：同属 `root_6` 的兄弟模块。该模块的 `test-vendored-analyzers.py` 也采用"双源码 + 子进程"范式做分析器级用例对比，`verify-vendored-analyzers.py` 通过源码变异验证测试区分力；本模块的探针在更宏观的"整图"层面补齐正确性与性能验收。`setup-env.sh` 与 fixture 归在该模块。
- **`root_4/root_4_support.md`**：提供 `source_surface.py`（排除清单、`_gitmodules_paths`），被 patch 与 callsites 探针直接复用。
- **`root_4/root_4_entry.md`**：FSoft 引擎入口与 Python 支持模块，是 `handle_analyze_repo` 与 `call_graph_analyzer.py` 所在处；注释中提到的 `call_graph_analyzer.py:123` 串行循环即在此。
- **`root_4/root_4_runtime.md`**：`fsoft_runtime.py` / `full_parallel_runtime.py` 涉及共享树 IO 与叶代理运行，是图阶段耗时占比的上游背景。
- **`root/root_engine_client.md`**：主编译链路的引擎客户端。探针刻意绕开它的模型/协议层，只针对图阶段；在无模型验收场景中与 `probe-no-llm-graph.py` 形成互补。
- **`root_6/root_6_runtime_tools.md`**：提供 `defaultWorkspaceOf` / `onAbort` / `isTerminalStage` 等运行时工具，探针不直接依赖它们，但共享"可取消 / 终态"的语义语境。

## 9. 使用建议

1. **先备环境**：用 `setup-env.sh` 在仓库外建 venv，装好 vendor 或上游快照源码；两份源码必须确实不同，否则对比无意义。
2. **正确性优先**：跑 `probe-graph-patch.py` 确认 C1–C5 与指纹一致；若担心类节点替换，再跑 `probe-graph-callsites.py` 到 relationship 级。
3. **性能归因**：用 `probe-graph-timing.py --per-language` 找到慢语言与慢文件，用 `probe-graph-scan-scaling.py` 判断是否超线性（`k > 1.2`），用 `probe-graph-parallel.py` 判断是否值得并行。
4. **阶段准入**：在迁移早期先跑 `probe-no-llm-graph.py`，确保中文/空格路径下无模型图链路可跑通，再进入模型链路验收。
5. **注意口径**：跨轮比较必须固定"构造方式 + 源码指向 + 仓库"；`parallel` 的 `results_match` 不能当正确性证据；`scan-scaling` 某语言报错时不要解读为"线性"。
