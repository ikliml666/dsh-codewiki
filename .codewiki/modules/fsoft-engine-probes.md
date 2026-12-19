---
title: fsoft_engine_probes 模块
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
fsoft_page: engine_validation_and_diagnostics/fsoft_engine_probes.md
---
# fsoft_engine_probes 模块

`fsoft_engine_probes` 是 `tools/fsoft-engine/` 下的**六个独立命令行探针脚本**，它们不参与插件运行时，只在开发/验收阶段对仓库内 vendored 的 FSoft Python 引擎（`vendor/fsoft-codewiki`）的**依赖图构建阶段**（graph 段）做两件事：

1. **正确性验收**：证明修复后的源码与上游快照（`.probe-fsoft/src`）在真实仓库上产出**完全相同**的依赖图。
2. **性能测量**：量化修复带来的收益、定位剩余耗时热点，并回答「能不能用多线程」这类工程问题。

每个脚本都是自包含的（`python <脚本> ...`），只依赖一份 FSoft 源码树与一个被测仓库，**不需要模型、不需要凭证、不经过 DSH 插件**。所有脚本统一把结果以一份 JSON 打到 stdout，并用退出码表达判定结论，便于人读也便于串进脚本。

本页只描述探针层；它们守护的引擎侧实现见 [engine_runtime](engine-runtime.md)，同级的 fixture 与变异验证见 [fsoft_engine_validation](fsoft-engine-validation.md)，父模块概览见 [engine_validation_and_diagnostics](engine-validation-and-diagnostics.md)。

---

## 1. 在系统中的位置

探针处在「验收层」，位于引擎源码与 CI/人工验收之间：它们读的是 `vendor/fsoft-codewiki` 与 `.probe-fsoft/src` 两份源码树，产出的是 JSON 报告与退出码，**不写回任何引擎状态**。

```mermaid
flowchart TD
    subgraph DEV["开发期资产（不入 npm 包）"]
        P1["probe-no-llm-graph.py<br/>阶段 1A 端到端"]
        P2["probe-graph-patch.py<br/>C1-C5 正确性 + 收益"]
        P3["probe-graph-callsites.py<br/>relationship 级比对"]
        P4["probe-graph-timing.py<br/>单次耗时"]
        P5["probe-graph-parallel.py<br/>线程 / 进程 / 串行"]
        P6["probe-graph-scan-scaling.py<br/>增长指数 k"]
    end

    subgraph SRC["两份被比对的源码树"]
        V["vendor/fsoft-codewiki<br/>含记忆化修复"]
        B[".probe-fsoft/src<br/>上游逐字节快照"]
    end

    subgraph DEPS["探针共享依赖"]
        SS["lib/engine/python/source_surface.py<br/>source_exclude_patterns"]
        FIX["fixtures/中文 空格 fixture"]
        CW["codewiki 包<br/>DependencyGraphBuilder / analyzers"]
    end

    P1 --> V
    P1 --> FIX
    P2 --> V
    P2 --> B
    P3 --> V
    P3 --> B
    P4 --> V
    P5 --> V
    P6 --> V
    P6 --> B
    P2 --> SS
    P3 --> SS
    P1 --> CW
    P2 --> CW
    P3 --> CW
    P4 --> CW
    P5 --> CW
    P6 --> CW
```

`package.json` 的 `files` 字段只把 `tools/fsoft-engine/setup-env.sh`、`constraints.txt`、`locked-requirements.txt` 打进发布包，**探针脚本本身不随包发布**——它们只服务于仓库内的开发与验收流程（见 `package.json` 第 31–47 行）。运行探针所需的环境由 `tools/fsoft-engine/setup-env.sh` 在仓库之外建立（见 [build_and_config](build-and-config.md)）。

---

## 2. 六个探针的分工

| 脚本 | 回答的问题 | 判据 | 需要模型 | 退出码 |
| --- | --- | --- | --- | --- |
| `probe-no-llm-graph.py` | 无 LLM 的原生图链路在**中文/空格路径**下能否跑通 | R1–R5 | 否 | 0 / 2 / 3 |
| `probe-graph-patch.py` | 修复是否**改变**了依赖图？顺带量收益 | C1–C5 | 否 | 0 / 2 / 3 |
| `probe-graph-callsites.py` | 修复是否**悄悄换掉了某个 callee** | 边集完全相同 | 否 | 0 / 1 / 3 |
| `probe-graph-timing.py` | 某个仓库的 graph 段**到底慢在哪** | 无判据，只出读数 | 否 | 0 / 3 |
| `probe-graph-parallel.py` | 逐文件分析能否靠**多线程/多进程**加速 | 无判据，只出读数 | 否 | 0 |
| `probe-graph-scan-scaling.py` | 各语言分析器是否**按调用点重复计算** | 增长指数 k | 否 | 0 / 1 / 3 |

退出码 `3` 在所有脚本里统一表示**环境问题**（源码树不存在、没有 `codewiki/` 包、采集子进程失败、两份源码相同等），与「判据未通过」严格区分：`2` 表示被测代码有问题，`3` 表示这次测量本身不成立。

---

## 3. 三条贯穿全部探针的设计约束

这三点不是风格偏好，每一条都对应一次真实的失效（脚本 docstring 里有完整记录）。

### 3.1 两份源码树必须在**两个独立进程**里跑

`codewiki` 一旦被 `import` 就进入 `sys.modules`，同一进程内再改 `sys.path` 也不会切换实现。早期版本靠「运行期打补丁」规避了这一点；补丁层退役后，两次采集实际落在同一份源码上，于是「0 差异」必然成立——**等于什么都没验**。

现在 `probe-graph-patch.py` 与 `probe-graph-callsites.py` 都通过 `--self-build` / `--self-collect` 子进程模式各起一个解释器：

```mermaid
sequenceDiagram
    participant M as 父进程 main
    participant S1 as 子进程 A（--baseline-src）
    participant S2 as 子进程 B（--fsoft-src）
    participant D as 比对逻辑

    M->>M: 校验两份源码下都有 codewiki/ 包
    M->>S1: subprocess.run(python 脚本 --self-build payload)
    S1->>S1: sys.path.insert(0, baseline_src)
    S1->>S1: build_dependency_graph()
    S1-->>M: 末行 JSON（snapshot / fingerprint / seconds）
    M->>S2: subprocess.run(python 脚本 --self-build payload)
    S2->>S2: sys.path.insert(0, fsoft_src)
    S2->>S2: build_dependency_graph()
    S2-->>M: 末行 JSON
    M->>D: _sources_differ(baseline, fsoft) 防呆
    D-->>M: C1-C5 / 边集 / speedup
    M->>M: print JSON，按判定返回 0 / 1 / 2 / 3
```

子进程结果通过 stdout **最后一行 JSON** 回传（`next(ln for ln in reversed(...) if ln.startswith("{"))`），因为 `entry.py` 在模块顶层劫持 `sys.stdout`，日志可能混进 stdout。子进程统一设 `timeout=3600`，超时/非零退出都按环境问题上报。

### 3.2 「两份源码相同」必须先判死

两个比对脚本都带一个 `_sources_differ()` 防呆，比较 `analyzers/{javascript,typescript,rust}.py` 与 `ast_parser.py` 的字节内容；完全相同就直接退出 `3`（patch 脚本里降级为 `C5_sources_differ` 判据并加注释）。理由同上：同源比对得到的「无差异」不是证据。

### 3.3 排除清单必须与真实入口同源

`probe-graph-patch.py` 与 `probe-graph-callsites.py` 都通过 `lib/engine/python/source_surface.py` 的 `source_exclude_patterns(repo)` 取排除模式（`vendor/`、`.codewiki/` 产物、`.gitmodules` 里**未登记**的孤立 gitlink）。不传这套清单，vendor 里的第三方源码会被当成项目源码分析——本仓实测组件数从 595 膨胀到 2188，耗时与图结构都不是线上看到的那个。

注意这里**刻意从 `source_surface` 取而不是从 `entry` 取**：`entry.py` 在模块顶层劫持 `sys.stdout`，`import` 它会把探针自己的 `print` 一起吞掉（输出全进 stderr）。

---

## 4. 各探针详解

### 4.1 `probe-no-llm-graph.py` — 阶段 1A 端到端验收

FSoft 的 `handle_analyze_repo` 走 tree-sitter 静态分析，是整条迁移里**唯一完全无模型**的一环，所以先让它跑通，才能在后续阶段把「模型链路故障」与「图/artifact 链路故障」分开定位。

它对 `--fixture`（默认 `tools/fsoft-engine/fixtures/中文 空格 fixture`）调用真实的 `handle_analyze_repo`，然后核对五条判据：

| 判据 | 含义 |
| --- | --- |
| `R1_analyze_returned` | 返回非 error JSON，含 `session_id` 与 `files` |
| `R2_nodes_and_languages` | 组件数 > 0、叶子数 > 0，语言集合含 python 与 typescript |
| `R3_dependency_edge` | 存在 `web/handler` → `core/engine` 方向的依赖边 |
| `R4_workspace_files` | `component_index.json` / `leaf_nodes.json` / `summary.json` 真实存在且可解析 |
| `R5_artifact_node` | artifact 节点被采集到（`scripts/run.py`） |

`R3` 的检查方式值得注意：它不信任 `payload`，而是**再直接调一次 `DependencyGraphBuilder`** 拿 `dependsOn`，并在边表里找 `handler` 组件是否声明了对 `engine` 的依赖；失败时还有一条「退一步用 handler 组件是否声明 core 依赖」的兜底。fixture 的三层结构（`scripts/run.py` → `src/web/handler.py` → `src/core/engine.py`，外加 `src/web/task.ts`）就是为这五条判据设计的，细节见 [fsoft_engine_validation](fsoft-engine-validation.md)。

### 4.2 `probe-graph-patch.py` — 正确性与收益的主验收

对同一个仓库跑两遍图构建（baseline / patched），逐项比对，最后打印耗时。判据**全部必须为真**：

| 判据 | 内容 |
| --- | --- |
| `C1_component_set` | 组件集合完全相同（数量 + 每一个 id） |
| `C2_dependencies` | 每个组件的 `dependsOn` 集合完全相同 |
| `C3_component_metadata` | 每个组件的 `component_type` / `relative_path` 完全相同 |
| `C4_leaf_nodes` | 叶子节点集合完全相同 |
| `C5_sources_differ` | 两份源码确实是不同的代码（否则耗时差异无意义） |

输出还包含一个**内容指纹**：对 `{components, leaf_nodes}` 做 `sort_keys` 序列化后取 sha256 前 16 位。指纹只覆盖参与比对的字段、顺序无关，便于人眼核对两次运行是不是同一张图。差异定位结果（`missing_in_patched` / `dep_extra` / `dep_mismatches` / `meta_mismatches` / `leaf_only_*`）各截断到 20 条。

`C1–C4` 与指纹都只到**组件级**。这正是 `probe-graph-callsites.py` 存在的理由。

### 4.3 `probe-graph-callsites.py` — 下沉到 relationship 级

组件级比对有个盲区：若某个 callee 被悄悄换成另一个、而两者归属同一组件，组件级看不出任何差别——「类节点不在缓存键里」正是这个形态：`B.poke` 被解析成 `A.poke`，**不报错、不改结构、不改边数**。

它不重新调分析器，而是给 `DependencyParser._build_components_from_analysis` 套一层记录器，截获真实入口传进去的 `call_graph_result["relationships"]`，因此仍是一次正常的 `build_dependency_graph`，只是顺手留了一份中间产物：

```mermaid
flowchart LR
    A["DependencyGraphBuilder.build_dependency_graph()"] --> B["DependencyParser._build_components_from_analysis"]
    B --> C{"探针替换的 record()"}
    C -->|"先抓一份"| D["captured['relationships']"]
    C -->|"再调原实现"| E["组件图照常构建"]
    D --> F["归一化为 (caller, callee, call_line)"]
    F --> G["与另一侧做集合差"]
```

每条 relationship 归一化成 `(caller, callee, call_line)` 三元组（同时兼容 dict 与对象两种形态），两侧做集合差，打印前 5 条样本。截获失败（上游改了方法签名）会抛 `RuntimeError` 并按环境问题退出。

### 4.4 `probe-graph-timing.py` — 单次耗时与热点定位

只量一次构建，回答「谁慢」而不是「改了多少」。带 `--per-language` 时包一层 `CallGraphAnalyzer._analyze_code_file` 逐文件计时，汇总出 `by_language`（按耗时降序）、`slowest_files`（前 `--top` 个）与 `parse_seconds_total`。

两个细节：

- 包装层挂在全局测量路径上，所以 `--per-language` 下的 `seconds` **含每文件一次 `perf_counter` 调用的开销**（微秒量级，可忽略但非零）；要纯净的全局耗时不要带这个开关。
- 结果里带 `engine_source`：源码路径含 `vendor` 记为 `vendor`，否则记为 `upstream`，用来防止把「修复前读数」误标成「修复后」。

这个探针是判断「某语言值不值得修」的唯一依据来源，例如在最大的多语言仓库上按语言拆分后，TypeScript 占 32%、Rust 占 26%、Kotlin 仅 3.7%。

### 4.5 `probe-graph-parallel.py` — 并行收益的实测（含「不行」的结论）

只测 JS / TS / Rust 三种语言，因为它们的 `analyze_*_file` 是**纯函数**（只返回 functions/relationships，不读写分析器实例的跨文件状态），可安全并行；Python / Dart / Go / Lean 有跨文件状态（`_python_project_modules` / `_dart_directives` / `_go_visible` / `_reset_lean_state`），不在测量范围。

流程是「先串行跑一遍做基线，再对每个 workers 取值分别跑线程池与进程池」，输出每次的 `seconds`、`speedup_vs_serial`、`functions_found`。

**这是性能探针，不是正确性探针**：`_parse_one` 把读文件与分析异常都吞成「0 条函数」（为了量完整个仓库而不是在第一个坏文件上崩掉），所以结果里的 `results_match` 只能说明两边**解析出的函数数一致**，不能作为产物正确的证据。正确性由 `probe-graph-patch.py` 与 `probe-graph-callsites.py` 负责。

文件集来自上游自己的 `AnalysisService._analyze_structure` + `call_graph_analyzer.extract_code_files`，保证与真实构建完全一致（`file_tree` 是目录树 dict，不是 code_files 列表）。

### 4.6 `probe-graph-scan-scaling.py` — 增长指数 k

复现 `docs/graph-scan-hotspots.md` 里每个「本机实测」数字的脚本：对每种语言合成一份「一个对象 + N 个调用点」的源码，按 `N = 100 / 400 / 1600` 跑该语言的公开入口，用 `log(t1600/t100) / log(16)` 反推 `O(n^k)` 的指数。

用指数而不是「1600 档是 400 档的几倍」，因为前者尺度无关：同一判据对任何档位都成立。判读阈值：`k ≤ 1.0` 线性；`k > 1.2` 超线性（存在按调用点重做的重复工作）。

**最关键的一步是「热点命中」自检**：脚本先给目标热点方法包一层计数器，用 100 档用例跑一次；命中 0 次就报错退出，而不是给出一个 k。理由是文档首次发布时 Ruby 被判成「线性、无此问题」（k=1.18）——用例写的是实例变量 `@w`，而上游只在 `receiver.type == "identifier"`（局部变量）时才调 `_receiver_class`，热点方法一次都没被调用，量到的是一条无关的浅曲线；改成局部变量 `w` 后 k=1.86。**没有这一步，探针无法区分「这门语言真的没这个问题」与「我的用例没打中它」。**

`LANGS` 表第三项为 `None` 的五种语言（Go / Dart / Zig / PHP / C）表示实测线性、没有「按调用点重做」的热点方法：它们的曲线量的是整份文件的解析成本，`k < 1` 本身才是「没有超线性项」的证据。

```mermaid
flowchart TD
    S["选择语言（--lang 或全部）"] --> L{"LANGS 里有热点方法？"}
    L -->|"有"| H["包计数器跑 100 档用例"]
    H --> Z{"hits == 0 ?"}
    Z -->|"是"| E1["记 error：用例没打中热点<br/>不输出 k"]
    Z -->|"否"| R["按 100/400/1600 三档计时"]
    L -->|"None"| R
    R --> K["growth = t1600/t100<br/>k = log(growth)/log(16)"]
    K --> O["表格或 --json"]
    E1 --> O
    O --> F{"有语言报错？"}
    F -->|"是（非 --json）"| X["退出码 1：缺省不是线性"]
    F -->|"否"| OK["退出码 0"]
```

一个易踩的细节：`--json` 分支在汇总失败语言**之前**就 `return 0`，所以 JSON 模式下「有语言没量出来」不体现在退出码上——脚本化调用时需要自己检查 `results[*].error`。

`--no-patch` 开关是补丁层退役后的历史残留，现在只承担防呆职责：若 `--fsoft-src` 指向 `vendor`（已含修复）却要求「修复前」读数，脚本直接报错退出 `3`，并提示改用 `.probe-fsoft/src`。

---

## 5. 典型使用流程

```mermaid
flowchart LR
    A["setup-env.sh<br/>建 .probe-fsoft/venv"] --> B["probe-no-llm-graph.py<br/>无模型链路先跑通"]
    B --> C["probe-graph-patch.py<br/>C1-C5 正确性 + 收益"]
    C --> D["probe-graph-callsites.py<br/>relationship 级兜底"]
    D --> E["probe-graph-timing.py<br/>定位剩余热点"]
    E --> F["probe-graph-parallel.py<br/>评估并行可行性"]
    E --> G["probe-graph-scan-scaling.py<br/>量化重复计算 k"]
```

命令示例（均在插件仓库根执行，解释器用 `.probe-fsoft/venv` 里那个）：

```bash
# 1A：无 LLM 原生图在中文/空格路径下跑通
python tools/fsoft-engine/probe-no-llm-graph.py \
    --fsoft-src vendor/fsoft-codewiki --out /tmp/out-1a

# 正确性主验收（默认已指向 vendor 与 .probe-fsoft/src）
python tools/fsoft-engine/probe-graph-patch.py --repo . --out /tmp/graph-patch

# relationship 级比对
python tools/fsoft-engine/probe-graph-callsites.py <被测仓库>

# 单次耗时 / 按语言拆分
python tools/fsoft-engine/probe-graph-timing.py \
    --fsoft-src vendor/fsoft-codewiki --repo <被测仓库> --per-language

# 并行收益
python tools/fsoft-engine/probe-graph-parallel.py \
    --fsoft-src vendor/fsoft-codewiki --repo <被测仓库> --workers 1,2,4,8

# 全语言增长指数（修复后 / 修复前各跑一次）
python tools/fsoft-engine/probe-graph-scan-scaling.py
python tools/fsoft-engine/probe-graph-scan-scaling.py --fsoft-src .probe-fsoft/src
```

---

## 6. 结果 JSON 的共同形状

六个探针都遵守同一套约定，便于统一解析：

| 字段 | 说明 |
| --- | --- |
| `ok` | 布尔总判定（`probe-graph-timing` / `probe-graph-parallel` 无判据，恒为真或省略） |
| `checks` | 具名判据字典（`R1_*` / `C1_*` …），便于定位是哪一条挂了 |
| `error` / `traceback` | 环境问题时的现场（统一 `except Exception` 捕获后带出，绝不静默失败） |
| 样本字段 | 差异列表统一截断到 5 / 20 条，避免刷屏 |
| `seconds` | 耗时读数，`round(..., 2)` 或 `3` |

「带现场而不是静默失败」是刻意选择：探针本身失败时最怕的是把「环境坏了」读成「代码没问题」，所以所有异常路径都先 `print` JSON 再返回 `3`。

---

## 7. 新增探针时的检查清单

1. **判据先行**：先写下「什么情况下这次测量不成立」，再写测量代码；没有防呆的比对脚本等于没验。
2. **两份源码就两个进程**：任何跨源码树的对比都必须走子进程模式（`--self-build` / `--self-collect` 这类自调用），不要靠 `sys.path` 切换。
3. **排除清单从 `source_surface` 取**，不要 `import entry`（会劫持 `sys.stdout`）。
4. **热点必须有命中自检**：断言用例真的打到了目标方法/分支，否则「无差异 / 线性」无法与「用例没生效」区分。
5. **退出码分层**：`0` 通过、`1` 有差异、`2` 判据未过、`3` 环境问题，不要混用。
6. **性能探针不要冒充正确性探针**：吞异常换来的「跑完了」只能用于计时，`results_match` 之类的字段要在文档里写明它不构成正确性证据。

---

## 相关文档

- 父模块：[engine_validation_and_diagnostics](engine-validation-and-diagnostics.md)
- 同级：fixture 与变异验证（`test-vendored-analyzers.py` / `verify-vendored-analyzers.py`）见 [fsoft_engine_validation](fsoft-engine-validation.md)
- 被测引擎运行时：[engine_runtime](engine-runtime.md)、[engine_python_runtime](engine-python-runtime.md)
- 探针运行环境搭建：[build_and_config](build-and-config.md)
- 实测数据与方法：仓库内 `docs/graph-scan-hotspots.md`（全语言 k 值与用例构造说明）
