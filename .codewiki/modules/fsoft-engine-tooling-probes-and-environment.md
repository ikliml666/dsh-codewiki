---
title: FSoft 引擎工具链、探针与运行环境
type: module
source_files:
  - tools/fsoft-engine/setup-env.sh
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
fsoft_page: Build,_Deployment,_and_Validation_Toolchain/fsoft_engine_tooling_probes_and_environment.md
---
# FSoft 引擎工具链、探针与运行环境

本模块收录 `tools/fsoft-engine/` 下的**独立 Python 运行环境搭建脚本**与**九支离线验收/性能探针**，服务于 `@ikliml666/dsh-codewiki` 默认原生引擎通道（`vendor/fsoft-codewiki` 中的 FSoft Python 引擎）的部署、正确性与性能验证。它不参与插件运行期主链路，而是维护者与开发者在仓库外建立可信环境、量化图阶段开销、确认优化未改变分析语义的可执行工具集。

整体定位如下：

- **环境层**：`tools/fsoft-engine/setup-env.sh` 绕开上游 `openai` / `pydantic-ai-slim` / `pydantic` 互相冲突的依赖约束，按冻结快照 `--no-deps` 精确落盘一个闭合的 venv，并预下载 tree-sitter grammar；该脚本随包发布（`package.json` 的 `files` 白名单含 `setup-env.sh`、`constraints.txt`、`locked-requirements.txt`），供用户自行准备环境，插件运行期绝不自动 `pip install`。
- **引擎侧验收层**：`probe-no-llm-graph.py` 在中文与空格路径的夹具上验证 `handle_analyze_repo` 的无模型依赖建图与 artifact 采集（R1–R5）。
- **图优化验收层**：`probe-graph-patch.py`（组件级 C1–C5 + 指纹）、`probe-graph-callsites.py`（relationship 级逐条比对）、`test-vendored-analyzers.py`（14 条语义回归用例）与 `verify-vendored-analyzers.py`（6 条定点变异验证）共同证明 `vendor/fsoft-codewiki` 中的记忆化修复既提速又不改变产物。
- **性能测量层**：`probe-graph-scan-scaling.py`（14 种语言的增长指数 k）、`probe-graph-timing.py`（真实仓库按语言拆分耗时）、`probe-graph-parallel.py`（串行 / 线程 / 进程并行收益）回答「慢在哪、能不能并行」。

相关的打包清单、cordis 注入补丁与无模型夹具结构见 [build_deployment_configuration.md](build-deployment-configuration.md)；环境探测结果与引擎锁由 `lib/engine/manifest.js` 负责，详见 [Manifest,_Locking,_and_Workspace_Snapshots.md](manifest-locking-and-workspace-snapshots.md)；Python 侧协议入口与源码排除清单见 [engine_python_analysis_runtime.md](engine-python-analysis-runtime.md)。

## 1. 架构总览

```mermaid
flowchart TB
    subgraph Pkg["随包发布的环境资产（package.json files）"]
        CFG["tools/fsoft-engine/constraints.txt<br/>locked-requirements.txt"]
        SETUP["tools/fsoft-engine/setup-env.sh"]
        FIX["tools/fsoft-engine/fixtures/中文 空格 fixture"]
    end

    subgraph Sources["两份 FSoft 源码树（对比基准）"]
        VENDOR["vendor/fsoft-codewiki<br/>含记忆化修复（修复后）"]
        BASE[".probe-fsoft/src<br/>逐字节一致的上游快照（修复前）"]
    end

    subgraph Env["独立 venv（插件仓库之外）"]
        VPY["venv python<br/>codewiki / openai / pydantic / tree_sitter<br/>litellm / tiktoken + 7 份 pack grammar"]
    end

    subgraph Probes["tools/fsoft-engine 探针集"]
        NOLLM["probe-no-llm-graph.py<br/>R1–R5 无模型建图验收"]
        PATCH["probe-graph-patch.py<br/>C1–C5 + 指纹 + 加速比"]
        CALLSITE["probe-graph-callsites.py<br/>(caller, callee, call_line) 逐条比"]
        TEST["test-vendored-analyzers.py<br/>14 条缓存键语义回归"]
        VERIFY["verify-vendored-analyzers.py<br/>6 条定点变异验证"]
        SCALING["probe-graph-scan-scaling.py<br/>14 语言增长指数 k"]
        TIMING["probe-graph-timing.py<br/>真实仓库耗时与按语言拆分"]
        PARALLEL["probe-graph-parallel.py<br/>串行 / 线程 / 进程"]
    end

    subgraph External["共享依赖来源"]
        SURF["lib/engine/python/source_surface.py<br/>source_exclude_patterns"]
        DOC["docs/graph-scan-hotspots.md<br/>实测数字与复现说明"]
    end

    CFG --> SETUP
    SETUP -->|"--no-deps -c -r / -e"| VPY
    VENDOR --> SETUP
    BASE --> SETUP
    VPY --> NOLLM
    VPY --> PATCH
    VPY --> CALLSITE
    VPY --> TEST
    VPY --> SCALING
    VPY --> TIMING
    VPY --> PARALLEL

    FIX --> NOLLM
    VENDOR -->|"--fsoft-src（默认）"| PATCH
    BASE -->|"--baseline-src（默认）"| PATCH
    VENDOR --> CALLSITE
    BASE --> CALLSITE
    VENDOR --> TEST
    BASE -->|"--baseline-src（参照）"| TEST
    VERIFY -->|"定点改坏再还原"| VENDOR
    VERIFY -->|"调用 --json"| TEST
    VENDOR --> SCALING
    BASE --> SCALING
    VENDOR --> TIMING
    BASE --> TIMING
    VENDOR --> PARALLEL

    SURF -->|"排除清单"| PATCH
    SURF -->|"排除清单"| CALLSITE
    DOC -.->|"复现命令与口径"| SCALING
    DOC -.-> PATCH
    DOC -.-> CALLSITE
    DOC -.-> TEST
    DOC -.-> PARALLEL
```

### 设计原则

1. **两份真实源码，而非运行期补丁层**：早先用 `--patch` 在运行时 monkeypatch 切换「修复前/修复后」，出现过「补丁没装上」与「历史读数无法复现」两类失效。现在所有前后对比都由 `--fsoft-src`（默认 `vendor/fsoft-codewiki`）与 `--baseline-src`（默认 `.probe-fsoft/src`）指向两份真实源码树决定；补丁层已退役。
2. **两侧必须跑在独立解释器里**：`codewiki` 一旦被 import 即进入 `sys.modules`，同一进程内再修改 `sys.path` 不会换实现。因此 `probe-graph-patch.py`、`probe-graph-callsites.py`、`test-vendored-analyzers.py` 都通过 `--self-build` / `--self-collect` / `--self-run` 自调用子进程，父进程只做比对，并用 `_sources_differ()` 防呆（两份源码相同则退出码 3）。
3. **不碰宿主环境、不调模型**：脚本只在插件仓库外建 venv；探针不导入 DSH 插件、不需要任何模型或凭证（图构建使用的 `llm_base_url="not-needed"` / `llm_api_key="not-needed"` / `main_model="unused"` 均为占位值），因此故障可明确归因于引擎/图链路而非模型链路。
4. **失败要把现场带出去**：环境变量异常、源码锚点漂移、用例未触发热点一律输出 JSON 错误（含异常类型与 traceback）并以非零退出码结束，绝不静默给出「0 差异」或「线性」这类看似通过的结论。

## 2. 运行环境搭建：`setup-env.sh`

`tools/fsoft-engine/setup-env.sh` 负责阶段 1A 的可信环境构建：

```sh
bash tools/fsoft-engine/setup-env.sh <目标目录> <FSoft 源码根> [python 可执行文件]
# 装仓库内 vendor 的修复版
bash tools/fsoft-engine/setup-env.sh ../.probe-fsoft/venv ../vendor/fsoft-codewiki
# 对照：装未修改的上游快照，仅用于量「修复前」
bash tools/fsoft-engine/setup-env.sh /tmp/venv-upstream ../.probe-fsoft/src
```

脚本以 `set -euo pipefail` 运行，任一步非零立即退出：

```mermaid
flowchart LR
    A["参数校验<br/>TARGET / FSOFT_SRC / PY"] --> B["检查 FSOFT_SRC/codewiki<br/>与 locked-requirements.txt"]
    B --> C["python -m venv TARGET<br/>定位 bin/python 或 Scripts/python.exe"]
    C --> D["step1: pip install --no-deps<br/>-c constraints.txt -r locked-requirements.txt"]
    D --> E["step2: pip install --no-deps -e FSOFT_SRC<br/>editable 安装 codewiki 本体"]
    E --> F["step3: pip check<br/>反向验证依赖闭合"]
    F --> G["step3.5: tree_sitter_language_pack.download<br/>dart/go/javascript/lean/typescript/vue/zig"]
    G --> H["step4: import 冒烟<br/>codewiki / openai / pydantic / tree_sitter<br/>litellm / tiktoken"]
    H --> I["完成：环境在 TARGET"]
```

关键取舍：

- **为什么不能正常解析**：FSoft 的依赖树里 `openai` / `pydantic-ai-slim` / `pydantic` 版本约束互相打架，实测 `pip install -r freeze.txt` 必然 `ResolutionImpossible`（`pydantic-ai-slim==2.61.0` 与其 extras 变体冲突）。冻结清单是**已解析完成的完整环境快照**，故用 `--no-deps` 精确复制，再由 `pip check` 兜底验证闭合，`constraints.txt` 防止未钉死的间接依赖被升级跑偏。
- **为什么还要显式 `-e`**：`pip freeze` 中 editable 安装的 `codewiki` 自身不会出现，只体现为依赖清单，所以必须把 `FSOFT_SRC` 显式 editable 装一次，才能让 `import codewiki` 指向被测源码树。
- **为什么要预下载 grammar**：`tree-sitter-language-pack` 1.x 不把 grammar 打进 wheel，首次使用时才下载到 `cache_dir()`；Dart / Go / Lean / Vue / Zig 均经它取 parser。离线机器第一次编译此类仓库会在图阶段抛 `GrammarUnavailableError`，而那一步没有网络保证，因此在建环境时一次下全（纯 JS/TS/Python 等走各自的 `tree-sitter-*` 包，不受影响）。
- **边界**：只在插件仓库**之外**建 venv，不把 venv 提交进 git，也不碰 DSH 进程的 Python。插件运行期按 `nativeEnginePython` → `DSH_CODEWIKI_PYTHON` → `python` 解析解释器，环境不闭合时由 `doctor` 以 `engine-deps` 明确失败（详见 [Manifest,_Locking,_and_Workspace_Snapshots.md](manifest-locking-and-workspace-snapshots.md)）。

## 3. 探针分工与退出码约定

| 脚本 | 类型 | 核心判据 / 输出 | 退出码 |
| --- | --- | --- | --- |
| `probe-no-llm-graph.py` | 引擎侧功能验收 | R1–R5：返回、节点/语言、依赖边、workspace 文件、artifact | 0 全过 / 2 判据未过 / 3 环境异常 |
| `probe-graph-patch.py` | 组件级正确性 + 收益 | C1 组件集合、C2 dependsOn、C3 元数据、C4 叶子、C5 源码不同；指纹与 `speedup` | 0 全过 / 2 判据未过 / 3 异常 |
| `probe-graph-callsites.py` | 调用点级正确性 | 组件集 + 逐条 `(caller, callee, call_line)` 集合相等；输出差异样本 | 0 无差异 / 1 有差异 / 3 环境或两份源码相同 |
| `test-vendored-analyzers.py` | 语义回归 | 14 条用例在两份源码上的 `(id, component_type)` 与 `(caller, callee, call_line)` 逐项相同 | 0 全过 / 1 有差异 / 3 环境异常 |
| `verify-vendored-analyzers.py` | 测试有效性验证 | 6 条定点变异必须使 `test-vendored-analyzers.py --json` 变红；`finally` 还原源码 | 0 全部变红 / 1 有变异全绿或锚点失效 / 3 环境异常 |
| `probe-graph-scan-scaling.py` | 复杂度测量 | 14 语言 × N=100/400/1600 的毫秒数与 `log(t1600/t100)/log(16)` 指数 k，并验证热点命中 | 0 全部跑完 / 1 有用例没量出来 / 3 环境异常 |
| `probe-graph-timing.py` | 真实仓库耗时 | 总耗时、组件/叶子数、`engine_source`；`--per-language` 追加按语言汇总与最慢文件 | 0 成功 / 3 异常 |
| `probe-graph-parallel.py` | 并行收益测量 | 串行 vs 线程 / 进程 × workers 的耗时、加速比与 `functions_found` | 0 成功（性能探针，不做正确性判据） |

所有 JSON 均输出至 stdout（`ensure_ascii=False`），便于重定向与机器解析。

## 4. 无模型建图验收：`probe-no-llm-graph.py`

该脚本是阶段 1A 的引擎侧验收，不碰 DSH 插件、不需要模型或凭证：FSoft 的 `handle_analyze_repo` 走 tree-sitter 静态分析，是迁移中唯一完全无模型的一环，先跑通它才能把后续「模型链路」与「图/artifact 链路」故障分开定位。

```sh
python tools/fsoft-engine/probe-no-llm-graph.py \
  --fsoft-src <FSoft 仓库根，含 codewiki/> \
  --fixture "tools/fsoft-engine/fixtures/中文 空格 fixture" \
  --out <工作目录>
```

默认 `--fixture` 即仓库内的 `中文 空格 fixture`（结构见 [build_deployment_configuration.md](build-deployment-configuration.md)），默认 `--out` 为 `tools/fsoft-engine/out-1a`。流程为：

```mermaid
sequenceDiagram
    actor Dev as 维护者
    participant P as probe-no-llm-graph.py
    participant E as codewiki.mcp.tools.analysis
    participant B as DependencyGraphBuilder
    participant F as 中文 空格 fixture

    Dev->>P: --fsoft-src / --fixture / --out
    P->>P: sys.path.insert(0, src_root); out.mkdir
    P->>E: handle_analyze_repo(repo_path, output_dir, use_gitignore=False, SessionStore())
    E->>F: tree-sitter 扫描 Python / TS / artifact
    F-->>E: 组件、叶子节点、依赖边
    E-->>P: JSON 字符串（session_id / files / stats）
    P->>P: R1 判 error / session_id / files；失败立即返回 2
    P->>P: R2 组件数>0、叶子>0、语言含 python 与 typescript
    P->>P: R4 component_index / leaf_nodes / summary 存在且可 JSON 解析
    P->>B: Config(...use_gitignore=False).build_dependency_graph()
    B-->>P: components（dependsOn）/ leaf_nodes
    P->>P: R3 存在 core.engine → web.handler 方向边；R5 存在 run.py artifact 节点
    P-->>Dev: 全部 checks 的 JSON + 退出码 0 / 2 / 3
```

其中 R3 先从组件的 `dependsOn`（兼容 `depends_on` 属性名）中寻找含 `engine` 的依赖且组件 id 含 `handler`；若未命中，再退一步用 `dependsOn` 直接判断，并额外输出 `edge_sample` 与 `edge_count` 供人工核对。

## 5. 图修复正确性验收

### 5.1 组件级对比：`probe-graph-patch.py`

```sh
python tools/fsoft-engine/probe-graph-patch.py --repo . --out /tmp/graph-patch
```

对同一仓库在两份源码树上各构建一次依赖图（`--self-build` 子进程），产出快照 `{cid: {depends_on, component_type, relative_path}}`、`leaf_nodes` 与 SHA-256 前 16 位的内容指纹，随后逐项判定：

| 判据 | 内容 | 失败时的附加诊断 |
| --- | --- | --- |
| C1 `component_set` | 组件 id 集合完全相同 | `missing_in_patched` / `extra_in_patched`（前 20） |
| C2 `dependencies` | 每个组件 `dependsOn` 集合相同 | `dep_mismatches`（前 20） |
| C3 `component_metadata` | `component_type` / `relative_path` 相同 | `meta_mismatches`（前 20） |
| C4 `leaf_nodes` | 叶子节点集合相同 | `leaf_only_baseline` / `leaf_only_patched`（前 20） |
| C5 `sources_differ` | 两份源码的关键分析器文件字节不同 | `note` 提示耗时应近似相等 |

关键实现点：`_build()` 从 `lib/engine/python/source_surface.py` 取 `source_exclude_patterns(repo)` 传给 `agent_instructions.exclude_patterns`，与真实入口保持同一套排除清单（排除 `.codewiki/`、`vendor/`、孤立 gitlink；不传则本仓组件数会从 595 膨胀到 2188）。刻意**不 import `entry.py`**，因为它在模块顶层劫持 `sys.stdout`，会吞掉探针自己的 JSON 输出。`_sources_differ()` 比较 JS/TS/Rust/ast_parser 四个关键文件的字节内容。最后输出 `baseline`/`patched` 的 `seconds`、`components`、`leaves`、`fingerprint` 与 `speedup`。

### 5.2 调用点级对比：`probe-graph-callsites.py`

```sh
python tools/fsoft-engine/probe-graph-callsites.py <被测仓库>
python tools/fsoft-engine/probe-graph-callsites.py <被测仓库> \
  --fsoft-src vendor/fsoft-codewiki --baseline-src .probe-fsoft/src
```

C1–C4 与内容指纹只覆盖组件级 `dependsOn`。若某个 callee 被悄悄换成同组件的另一个 callee，组件级比对完全看不出来——缓存键漏掉类节点时 `B.poke` 被解析成 `A.poke`，不报错、不改结构、不改边数。本探针不重新调分析器，而是给 `DependencyParser._build_components_from_analysis` 套记录器，截获真实入口传入的 `call_graph_result["relationships"]`，按 `(caller, callee, call_line)` 归一化后逐条比对，输出 `relationship_sets_equal`、`only_in_baseline`、`only_in_patched` 与两边各 5 条样本，以及 `component_sets_equal`。

历史上该探针曾因在同一进程内切 `sys.path` 而**恒绿**（`codewiki` 已进 `sys.modules`，两侧跑同一份源码）。现改为 `--self-collect` 子进程隔离，并在 `main()` 里用 `_sources_differ()` 确认两份源码不同，相同即退出码 3。防呆已验：两侧都指向 `vendor/fsoft-codewiki` 时报「两份源码内容相同」；在最小 Java 样例上故意去掉类节点后报 `only_in_baseline=1 / only_in_patched=1`，精确指出 `Holder2 → B.poke` 被换成 `Holder2 → A.poke`。

### 5.3 缓存键语义回归与变异验证

`test-vendored-analyzers.py` 把补丁层退役时删掉的语义断言以**上游快照为参照**恢复：不写死期望值（过往误判 Ruby「线性无此问题」正源于对用例产物的过度自信），而是同一批用例在两份源码各起一个子进程（避免 `sys.modules` 缓存），父进程逐项比较 `components`（`id` + `component_type`）与 `edges`（`caller` / `callee` / `call_line`）。14 条用例覆盖 9 种语言，包含 6 条专门踩缓存键语义与解析优先级的最小构造：

| 用例 | 覆盖的语义 |
| --- | --- |
| `java-field-init` | 两个类各有同名字段 `w`，调用点在字段初始化表达式里（`method_node is None`）；类节点必须在键里，否则 `B.poke` 串成 `A.poke` |
| `scala-position` | 同一方法内 `w` 声明前命中类字段 `FieldType`、声明后命中局部 `LocalType`；位置桶必须进键 |
| `cpp-nested` | 外层与内层嵌套块同名变量，逐层祖先链搜索先命中内层；最内层块做键 |
| `js-redeclared` | 同一 scope 重复声明 `x`，遵循上游的 LIFO / first-wins 顺序 |
| `ts-new-over-annotation` | `const s: Store = new Fresh()` 中 `new` 表达式优先于类型标注，须解析为 `Fresh` |
| `rust-struct` | 两个结构体同名字段 `inner` 指向不同类型，缓存键必须保留 owner |

另 8 条 `*-calls` 普通用例覆盖 Java / Kotlin / C# / C++ / Scala / Ruby / JS / TS 的基本重复调用路径（共 14 条）。父进程还检查两侧均产出该用例且参照侧产物非空，避免「用例没跑到」或「空产物」造成空真通过。

`verify-vendored-analyzers.py` 对上述断言做**变异验证**：断言全绿不代表有区分力，因此逐条对 `vendor/fsoft-codewiki/codewiki/src/be/dependency_analyzer/analyzers/` 下的源码做定点替换，再跑 `test-vendored-analyzers.py --json`，期望退出码非零；任何一条跑出绿色或锚点失效，脚本自己以退出码 1 结束。6 条变异分别是：

1. Java 缓存键丢掉类节点（`scope_key(nearest_node(node, ("class_declaration",)))` → `None`）
2. Scala 缓存键丢掉声明位置桶（`(*scope, position)` → `(*scope, 0)`）
3. C++ 缓存键改用最外层 `translation_unit`
4. JS 去掉 first-wins 守卫（`if name not in table:` → `if True:`）
5. TS 跳过 `new_expression` 分支（`new_expr = ...` → `new_expr = None`）
6. Rust 缓存键丢掉 owner（`key = (owner, field_name)` → `key = field_name`）

每条都在 `try/finally` 中用原始字节还原，中途失败也会还原。测试与变异两层覆盖边界不同：真实仓库证明「修复没有破坏现有解析」，合成用例与最小样例专门覆盖「类节点串味」这类真实仓库暂未触发的碰撞。

## 6. 性能测量三件套

### 6.1 复杂度增长指数：`probe-graph-scan-scaling.py`

复现 `docs/graph-scan-hotspots.md` 的全部数字：为 14 种语言合成「一个对象 + N 个调用点」（N = 100 / 400 / 1600）的最小源码，跑各语言公开入口，用 `log(t1600/t100)/log(16)` 反推 O(n^k) 的 k；`k <= 1.0` 视为线性，`k > 1.2` 视为存在按调用点重做的超线性热点。

```sh
python tools/fsoft-engine/probe-graph-scan-scaling.py                      # 默认 vendor（修复后）
python tools/fsoft-engine/probe-graph-scan-scaling.py --fsoft-src .probe-fsoft/src  # 上游快照（修复前）
python tools/fsoft-engine/probe-graph-scan-scaling.py --lang rust --json
```

防呆机制有三层：

- **热点命中验证**：对 9 门有热点的语言（js / ts / rust / java / kotlin / csharp / cpp / scala / ruby），先用 100 档用例包一层计数器，确认目标热点方法（如 `TreeSitterJSAnalyzer._find_new_initializer`、`TreeSitterRubyAnalyzer._receiver_class`）调用次数 > 0；命中 0 次直接报错，不给 k。Ruby 曾因用例写成实例变量 `@w` 未触发 `_receiver_class` 而被误判为线性（k=1.18），改用局部变量 `w` 后为 1.86。
- **用例同构**：统一使用「一个 `new` + N 次调用」，避免每行各 `new` 一次导致查找更浅、k 偏低（JS 2.08 vs 1.70）而失去跨语言可比性。
- **修复前/后开关**：`--no-patch` 若与含 `vendor` 的路径同用会直接拒绝并退出 3，提示改指向 `.probe-fsoft/src`，避免把两份源码搞混；`--fsoft-src` 必须含 `codewiki/` 包。

### 6.2 真实仓库耗时：`probe-graph-timing.py`

```sh
python tools/fsoft-engine/probe-graph-timing.py \
  --fsoft-src ../vendor/fsoft-codewiki --repo "../Wxxy-CampusLogin" \
  --out /tmp/gt --per-language --top 15
```

单独测量某仓库的 graph 段总耗时，用来回答「谁慢」；与 `probe-graph-patch.py` 的「前后对比」分工不同。`--per-language` 通过包装 `CallGraphAnalyzer._analyze_code_file` 采集单文件耗时，输出 `by_language`（按总耗时降序）、`slowest_files`（最慢 N 个）、`parse_seconds_total` 与 `engine_source`（`vendor` / `upstream`）。注意开启该开关时 `seconds` 含每文件一次 `perf_counter` 的微秒级开销；要量纯净全局耗时不要带这个开关。`Config` 同样使用占位模型参数，不碰模型。

### 6.3 并行收益：`probe-graph-parallel.py`

```sh
python tools/fsoft-engine/probe-graph-parallel.py \
  --fsoft-src ../vendor/fsoft-codewiki --repo <被测仓库> --workers 1,2,4,8
```

只测 JS / TS / Rust 三门语言：它们的 `analyze_*_file` 是纯函数（返回 functions / relationships，无跨文件实例状态），可安全并行；Python / Dart / Go / Lean 存在 `_python_project_modules` / `_dart_directives` / `_go_visible` / `_reset_lean_state` 等跨文件状态，不在此列。文件集复用上游 `AnalysisService._analyze_structure` + `call_graph_analyzer.extract_code_files`，保证与真实构建完全一致。对每种 worker 数分别跑 `ThreadPoolExecutor` 与 `ProcessPoolExecutor`，输出 `seconds`、`speedup_vs_serial`、`functions_found` 与 `results_match`。

这是**性能探针，不是正确性探针**：`_parse_one` 把读文件与分析异常都吞成 0 条函数，`results_match` 只能说明两侧解析出的函数数一致，不能作为产物正确的证据；正确性由 `probe-graph-patch.py`、`probe-graph-callsites.py` 与 `test-vendored-analyzers.py` 负责。

## 7. 典型验收流程

```mermaid
flowchart TD
    S0["准备两份源码<br/>vendor/fsoft-codewiki 与 .probe-fsoft/src"] --> S1["bash setup-env.sh TARGET FSOFT_SRC"]
    S1 --> S2["probe-no-llm-graph.py --fsoft-src<br/>中文空格夹具 R1–R5"]
    S2 -->|"0 全过"| S3["probe-graph-patch.py<br/>C1–C5 + 指纹 + speedup"]
    S3 -->|"0 全过"| S4["probe-graph-callsites.py 被测仓库<br/>relationship 级 0 差异"]
    S4 -->|"0 无差异"| S5["test-vendored-analyzers.py<br/>14 条语义回归"]
    S5 -->|"0 全过"| S6["verify-vendored-analyzers.py<br/>6 条变异必须全红"]
    S6 -->|"0 全部变红"| S7["性能测量<br/>scaling / timing / parallel"]
    S2 -->|"2 / 3"| ERR["按 JSON 判据与 traceback 定位故障"]
    S3 -->|"2 / 3"| ERR
    S4 -->|"1 / 3"| ERR
    S5 -->|"1 / 3"| ERR
    S6 -->|"1 / 3"| ERR
```

参考实测口径（详见 `docs/graph-scan-hotspots.md`）：

- 九处超线性热点修复后全部压到 `k <= 1.12`；Go / Dart / Zig / PHP / C 量的是整文件解析成本（`k < 1`），未标热点方法。
- 组件级 C1–C5 全 true 且指纹相同：`dsh-codewiki` 65.04 s → 1.10 s（59.1×）、`Wxxy-CampusLogin` 22.37 s → 5.13 s（4.36×）、`bing_app_reader` 11.58 s → 1.05 s（11.0×）；`Wxxy-CampusHub` 仅 1.14× 是因其组件少、调用链浅，加速比在 0.9–1.2 区间须重复测量再下结论。
- `probe-graph-parallel.py` 在 `Wxxy-CampusLogin` 上测得线程 0.94–1.00×（GIL 限制）、进程 0.14–0.35×（Windows `spawn` 启动与重复加载 tree-sitter 语法包的固定成本），因此并行路线已被实测排除；后续优化方向是「别重复解析」（增量缓存）。

## 8. 与其他模块的关系

| 关联模块 | 关系 |
| --- | --- |
| [build_deployment_configuration.md](build-deployment-configuration.md) | `package.json` 将 `setup-env.sh` + 两份锁定清单纳入发布白名单；`中文 空格 fixture` 是 `probe-no-llm-graph.py` 的默认验收对象 |
| [Extension_Host_Interface_and_Job_Control.md](extension-host-interface-and-job-control.md) | `cordis.patch.yml` 的 `nativeEngine*` 配置决定运行期使用哪个 venv 解释器，与探针的独立 venv 严格隔离 |
| [Manifest,_Locking,_and_Workspace_Snapshots.md](manifest-locking-and-workspace-snapshots.md) | `lib/engine/manifest.js::doctor` 校验 python 版本、`codewiki` 可导入与 `pip check` 闭合，指纹写入 `.codewiki/engine-lock.json`；环境修复指向本模块的 `setup-env.sh` |
| [engine_python_analysis_runtime.md](engine-python-analysis-runtime.md) | `source_surface.py::source_exclude_patterns` 供 `probe-graph-patch.py` 与 `probe-graph-callsites.py` 复用，保证探针排除面与真实入口一致；`entry.py` 因劫持 `sys.stdout` 而被探针刻意避开 |
