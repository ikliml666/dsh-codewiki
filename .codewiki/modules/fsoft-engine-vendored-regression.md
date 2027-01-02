---
title: Vendored FSoft 回归验证套件（fsoft-engine_vendored_regression）
type: module
source_files:
  - tools/fsoft-engine/fixtures/中文 空格 fixture/scripts/run.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/core/engine.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/handler.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/task.ts
  - tools/fsoft-engine/probe-no-llm-graph.py
  - tools/fsoft-engine/test-vendored-analyzers.py
  - tools/fsoft-engine/verify-vendored-analyzers.py
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine/fsoft-engine_vendored_regression.md
---
# Vendored FSoft 回归验证套件（fsoft-engine_vendored_regression）

本模块是 FSoft 原生引擎「源码化（vendor）」之后的**离线回归验证套件**，属于 [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform](workspace-search-quality-and-vendored-fsoft-platform.md) 下 [fsoft-engine](fsoft-engine.md) 的一个子模块。它不依赖模型、不需要 API Key，也不触碰 DSH 插件本体，全部围绕 `vendor/fsoft-codewiki` 与上游快照（默认 `.probe-fsoft/src`）两份 `codewiki/` 源码树展开。

套件回答三个不同层次的问题：

1. **链路能否跑通**（阶段 1A）：`probe-no-llm-graph.py` 用内置中文/空格路径 fixture 验证无 LLM 的原生依赖图 `handle_analyze_repo` 全链路可用，且 artifact 节点、依赖边、workspace 文件齐全。
2. **优化后的分析器语义是否等价**（行为回归）：`test-vendored-analyzers.py` 以未优化的上游快照为参照，逐项比对 14 条最小用例产生的组件与调用关系。
3. **回归断言本身有没有区分力**（元验证）：`verify-vendored-analyzers.py` 对 vendor 源码做 6 处定点变异，确认每一处都会让测试变红。

所有脚本都遵循「结果以 JSON 输出到 stdout + 退出码表达结论」的约定，便于人工排查与自动化流水线消费。

## 组件清单与职责

| 文件 | 核心组件 | 职责 |
|------|---------|------|
| `tools/fsoft-engine/probe-no-llm-graph.py` | `main` | 阶段 1A 无模型验收探针，检查 R1–R5 五条判据 |
| `tools/fsoft-engine/test-vendored-analyzers.py` | `main`、`_run_all_cases`、`_run_in_subprocess` | 以参照源码为基准逐项比对 vendor 分析器行为 |
| `tools/fsoft-engine/verify-vendored-analyzers.py` | `main`、`MUTATIONS` | 变异验证：改坏 vendor 源码后测试必须变红 |
| `tools/fsoft-engine/fixtures/中文 空格 fixture/scripts/run.py` | `main` | Python artifact 入口，验证 artifact 节点是否被采集 |
| `tools/fsoft-engine/fixtures/中文 空格 fixture/src/core/engine.py` | `Engine`、`build_engine` | 被 web 层依赖的核心引擎，制造 `web -> core` 依赖边 |
| `tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/handler.py` | `Handler` | 依赖 `core.engine` 的薄壳，制造跨层依赖 |
| `tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/task.ts` | `TaskQueue`、`TaskQueue.push`、`normalize`、`TaskInput` | TypeScript fixture，验证 TS/JS 分析器在中文空格路径下出节点 |

## 架构与组件关系

```mermaid
flowchart TB
  subgraph ENV["前置环境（见 fsoft-engine_update_record_and_packaging）"]
    SETUP["tools/fsoft-engine/setup-env.sh"]
    LOCK["locked-requirements.txt / constraints.txt"]
    VENDOR["vendor/fsoft-codewiki（含性能修复）"]
    BASE[".probe-fsoft/src（上游快照）"]
    SETUP --> VENDOR
    SETUP --> BASE
    LOCK -.->|约束| SETUP
  end

  subgraph SUITE["fsoft-engine_vendored_regression"]
    FIXTURE["fixtures/中文 空格 fixture<br/>Python + TypeScript 小仓库"]
    P1A["probe-no-llm-graph.py<br/>阶段 1A 无模型验收"]
    REG["test-vendored-analyzers.py<br/>14 条行为回归用例"]
    MUT["verify-vendored-analyzers.py<br/>6 条定点变异"]
    MUT -->|"修改后调用 --json"| REG
    P1A -->|"默认 --fixture"| FIXTURE
    REG -->|"--baseline-src / --fsoft-src"| VENDOR
    REG -->|"参照"| BASE
    MUT -->|"锚点替换"| VENDOR
  end

  subgraph ENGINE["FSoft codewiki 引擎入口"]
    HAR["codewiki.mcp.tools.analysis<br/>handle_analyze_repo"]
    BUILDER["codewiki.src.be.dependency_analyzer<br/>DependencyGraphBuilder"]
    ANA["analyzers/{java,kotlin,csharp,cpp,<br/>scala,ruby,rust,javascript,typescript}.py"]
    HAR --> BUILDER
    BUILDER --> ANA
  end

  P1A -->|"sys.path 注入"| HAR
  P1A -->|"直接构建依赖图"| BUILDER
  REG -->|"子进程 __import__"| ANA
```

三条主线彼此独立但共享同一套环境约定：`--fsoft-src` 指向含修复的 vendor 源码，`--baseline-src` 指向逐字节一致的上游快照；所有脚本启动前都先检查 `codewiki/` 包是否存在，缺失即以退出码 3 报环境问题。环境准备由 [fsoft-engine_update_record_and_packaging](fsoft-engine-update-record-and-packaging.md) 中的 `tools/fsoft-engine/setup-env.sh` 负责（以 `--no-deps -c constraints.txt -r locked-requirements.txt` 精确复制已解析的快照，再 `pip check` 与 import 冒烟）。

## 一、阶段 1A 无模型验收探针：`probe-no-llm-graph.py`

### 定位与动机

在整条迁移链路中，FSoft 的 `handle_analyze_repo` 走 tree-sitter 静态分析，是**唯一完全无模型的一环**。先把它单独跑通，才能在阶段 1B/1C 中把「模型链路故障」与「图/artifact 链路故障」分开定位。因此该探针不碰 DSH 插件、不需要任何模型或凭证，纯引擎侧验收。

### 用法

```sh
python probe-no-llm-graph.py --fsoft-src <FSoft 仓库根，含 codewiki/ 包> \
                             --fixture <被测小仓库> --out <工作目录>
```

| 参数 | 默认值 | 说明 |
|------|--------|------|
| `--fsoft-src` | 必填 | FSoft 源码根（其下应有 `codewiki/`；也接受直接指向 `codewiki/` 的父目录） |
| `--fixture` | `HERE / "fixtures" / "中文 空格 fixture"` | 被测小仓库路径 |
| `--out` | `HERE / "out-1a"` | 工作/输出目录，会自动创建 |

### 执行与判据流程

```mermaid
flowchart TD
  A["解析参数并校验 codewiki/ 与 fixture 目录"] -->|缺失| E3["输出 error JSON，退出码 3"]
  A -->|通过| B["sys.path.insert(0, fsoft_src)<br/>out.mkdir(parents=True)"]
  B --> C["SessionStore() + handle_analyze_repo<br/>repo_path=fixture, output_dir=out, use_gitignore=False"]
  C --> D["json.loads(raw) 得 payload"]
  D --> R1{"R1: 无 error 且<br/>session_id / files 非空?"}
  R1 -->|否| E2["输出 payload_head 与 checks，退出码 2"]
  R1 -->|是| R2["R2: stats total_components>0,<br/>total_leaf_nodes>0,<br/>languages 含 python 与 typescript"]
  R2 --> R4["R4: files 中 component_index /<br/>leaf_nodes / summary 存在且可 JSON 解析"]
  R4 --> BLD["构造 Config(use_gitignore=False, 占位 llm 参数)<br/>DependencyGraphBuilder(cfg).build_dependency_graph()"]
  BLD --> R3["R3: 组件 dependsOn / depends_on 中<br/>存在 handler 指向 engine 的依赖边"]
  R3 --> R5["R5: component id 中含 run.py<br/>artifact 节点存在"]
  R2 --> OK["ok = all(checks.values())"]
  R4 --> OK
  R5 --> OK
  R3 --> OK
  OK -->|全真| E0["输出完整 JSON，退出码 0"]
  OK -->|有假| E2
  C -->|异常| EX["记录 traceback，退出码 3"]
  BLD -->|异常| EX
```

五条判据的具体含义：

- **R1 `R1_analyze_returned`**：返回非 `error` JSON，且含 `session_id` 与 `files`。不满足时立即带 `payload_head`（前 2000 字符）提前返回，便于定位入口层错误。
- **R2 `R2_nodes_and_languages`**：`stats.total_components > 0`、`stats.total_leaf_nodes > 0`，且 `stats.languages` 中同时含 `python` 与 `typescript`。
- **R3 `R3_dependency_edge`**：直接调用 `DependencyGraphBuilder(cfg).build_dependency_graph()` 取组件（含 `dependsOn` / `depends_on`），检查存在「`handler` 组件依赖含 `engine` 的目标」的边。结果中会附带 `edge_sample`（前 20 条）与 `edge_count`。
- **R4 `R4_workspace_files`**：`payload.files` 里的 `component_index`、`leaf_nodes`、`summary` 三个路径真实存在且 `json.loads` 可解析；结果写入 `workspace_files`（含每条的 `path`、`exists`、`items`）。
- **R5 `R5_artifact_node`**：组件 id 中存在含 `run.py` 的 artifact 节点；结果写入 `artifact_ids`（前 10 条）。

`Config` 中的 `llm_base_url="not-needed"`、`llm_api_key="not-needed"`、`main_model="unused"`、`cluster_model="unused"` 仅用于占位，证实该链路无模型调用。

### 内置 fixture：中文与空格路径

`fixtures/中文 空格 fixture/` 是整个套件刻意构造的**非 ASCII + 含空格路径**样本，同时承担依赖图与 artifact 两种验证职责：

```mermaid
flowchart LR
  RUN["scripts/run.py::main<br/>artifact 类入口"] -->|"from src.web.handler import Handler"| HDL["src/web/handler.py::Handler"]
  HDL -->|"sys.path.insert(0, parents[1])<br/>from core.engine import Engine, build_engine"| ENG["src/core/engine.py::Engine / build_engine"]
  TS["src/web/task.ts::TaskQueue / push<br/>normalize / TaskInput"] -.->|"TS/JS 分析器"| GRAPH["依赖图"]
  ENG -.->|"web 依赖 core"| GRAPH
  RUN -.->|"artifact 节点"| GRAPH
```

- `src/core/engine.py`：`Engine` 持有 `name` 与 `_calls`，`run(payload)` 递增计数并返回 `f"{name}:{payload}"`，`calls` 属性暴露调用次数；`build_engine(name="default")` 为 web 层提供构造入口。
- `src/web/handler.py`：`Handler.__init__` 通过 `sys.path.insert(0, str(Path(__file__).resolve().parents[1]))` 把 fixture 根加入搜索路径，再 `from core.engine import Engine, build_engine`，`handle(payload)` 转交 `self.engine.run(payload)`。这是 R3 期望的「web 依赖 core」边的来源。
- `scripts/run.py`：`main(argv)` 创建 `Handler()` 并打印 `handler.handle(" ".join(argv[1:]) or "ping")`，作为 artifact 节点供 R5 采集。
- `src/web/task.ts`：`TaskInput` 接口、`normalize(input)`（对 `id` 与 `payload` 做 `trim()`）与 `TaskQueue.push(input)`（归一化后入队并返回队列长度），供 R2 的 `typescript` 语言集合判据使用。

该 fixture 与 [本地检索的结构索引](workspace-search-quality-and-vendored-fsoft-platform.md) 及 Python 运行时环境（见 [engine_5_python_runtime](engine-5-python-runtime.md)）所处理的「非 ASCII 仓库路径经子进程进出」要求一致（README 中要求 Windows 上非 ASCII 仓库路径必须正确进出子进程，入口 stdin 钉 UTF-8）。

## 二、Vendored 分析器行为回归：`test-vendored-analyzers.py`

### 为什么以上游快照为参照

性能修复原先写在运行期补丁层，配套的 `test-graph-runtime.py` 用 48 项断言 + 13 条变异验证补丁。补丁层退役后那套测试一并删除，但其中约一半断言测的并不是补丁本身，而是**优化后的分析器本应满足的语义**（例如 Java 类节点必须在缓存键中、Scala 位置桶、C++ 最内层块、JS 重复声明顺序、TS `new` 表达式优先级）。本文件把这些语义以「与上游快照逐项比对」的形式恢复。

不写死期望值的原因：上游快照是「未优化的同一个算法」，其自身产出的结果就是该用例的正确答案；若两边不同，即可判定优化改坏了语义，无需维护者对每条用例的产物正确性作主观判断。

### 进程隔离模型

`codewiki` 一旦进入 `sys.modules`，同一进程里改 `sys.path` 不会换实现。因此父进程通过 `--self-run` 模式为两份源码各起一个独立解释器（子进程内 `sys.path.insert(0, fsoft_src)` 后跑完全部用例），把产物写入临时 JSON 再交回父进程比对。

```mermaid
sequenceDiagram
  autonumber
  actor U as 维护者
  participant P as test-vendored-analyzers.py 父进程
  participant SB as 子进程（baseline_src）
  participant SV as 子进程（fsoft_src）
  participant A as analyzers.* 模块

  U->>P: python test-vendored-analyzers.py [--json]
  P->>P: 校验两侧 codewiki/ 存在，否则退出码 3
  P->>SB: --self-run payload.json(out.json)
  SB->>A: 逐个 __import__ 并调用 analyze_*_file
  A-->>SB: nodes, rels
  SB-->>P: out.json = {case: {components, edges}}
  P->>SV: --self-run payload.json(out.json)
  SV->>A: 逐个 __import__ 并调用 analyze_*_file
  A-->>SV: nodes, rels
  SV-->>P: out.json = {case: {components, edges}}
  P->>P: 逐条 CASES 比对 components 与 edges
  P-->>U: 文本逐行 ok/FAIL 或 JSON，退出码 0/1/3
```

子进程临时目录用 `tempfile.mkdtemp` 而非 `mkstemp`：Windows 上 `mkstemp` 返回的文件描述符一直打开，再写该路径会触发 `WinError 32`。子进程超时上限 1800 秒，`finally` 中 `shutil.rmtree(ignore_errors=True)` 清理。

### 14 条用例与比对维度

`_run_all_cases(fsoft_src)` 依次执行 `CASES` 中的 `(用例名, 分析器模块, 入口函数, 文件名, 源码)`，每条产出：

- `components`：`sorted((str(n.id), str(n.component_type)) for n in nodes)`——节点身份与分类。
- `edges`：`sorted((str(r.caller), str(r.callee), int(r.call_line or 0)) for r in rels)`——调用关系精确到 `call_line`。callee 被静默换成同组件内另一个类但行号不变时，只有这一维度能抓到。

| 用例名 | 模块 / 入口 | 针对的缓存键语义 |
|--------|------------|-----------------|
| `java-field-init` | `java.analyze_java_file` | 两个类各有同名字段 `w`，字段初始化表达式中的调用点；类节点必须进缓存键，否则 `B.poke` 被换成 `A.poke` |
| `java-calls` | `java.analyze_java_file` | Java 基本调用路径 |
| `kotlin-calls` | `kotlin.analyze_kotlin_file` | Kotlin 基本调用路径 |
| `csharp-calls` | `csharp.analyze_csharp_file` | C# 基本调用路径 |
| `cpp-nested` | `cpp.analyze_cpp_file` | 嵌套块同名变量，逐层祖先链搜索须命中最内层块；缓存键用最内层 `compound_statement` |
| `cpp-calls` | `cpp.analyze_cpp_file` | C++ 基本调用路径 |
| `scala-position` | `scala.analyze_scala_file` | 同一方法内 `val w` 声明前后分别解析到 `FieldType` / `LocalType`；缓存键须含声明位置桶 |
| `scala-calls` | `scala.analyze_scala_file` | Scala 基本调用路径 |
| `ruby-calls` | `ruby.analyze_ruby_file` | Ruby 基本调用路径（防止把 Ruby 误判为「线性、无热点」） |
| `rust-struct` | `rust.analyze_rust_file` | 两个结构体同名字段 `inner` 类型不同；缓存键须含 owner，否则 `Widget2.poke` 被换成 `Widget1.poke` |
| `js-redeclared` | `javascript.analyze_javascript_file_treesitter` | 同一 scope 重复声明 `x`，上游 first-wins 语义决定命中 `First` |
| `js-calls` | `javascript.analyze_javascript_file_treesitter` | JavaScript 基本调用路径 |
| `ts-new-over-annotation` | `typescript.analyze_typescript_file_treesitter` | `const s: Store = new Fresh()` 中 `new` 表达式优先于类型标注 |
| `ts-calls` | `typescript.analyze_typescript_file_treesitter` | TypeScript 基本调用路径 |

### 防空真校验与退出码

父进程对每条用例做三重检查，避免「一致」成为空真：

1. 两侧都必须有产物（缺一条意味着入口改名或用例未跑到，记 `某一侧没有产物（用例没跑到）`）。
2. 参照侧 `components` 与 `edges` 不能同时为空（否则该用例对上游本身无产出，比对无意义）。
3. 分别比对 `components`、`edges`，差异时输出 `only_baseline` 与 `only_vendored` 各前 5 项。

CLI 参数：`--fsoft-src`（默认 `REPO_ROOT / "vendor" / "fsoft-codewiki"`）、`--baseline-src`（默认 `REPO_ROOT / ".probe-fsoft" / "src"`）、`--json`（只输出 JSON）。文本模式下逐用例打印 `ok` / `FAIL` 并汇总 `N 项失败 / 14 条用例`。

退出码：`0` 全部一致；`1` 有差异或防空真判据失败；`3` 环境问题（目录缺失或子进程异常）。

## 三、变异验证：`verify-vendored-analyzers.py`

### 目的

「断言全绿」不代表断言有区分力。该脚本把「断言会变红」变成可执行事实：对 vendor 源码做一处定点变异 → 运行 `test-vendored-analyzers.py --json` → 期望**非零退出**；任何一条变异仍然全绿，脚本自己以非零码结束。每条变异都对应一种真实失败形态：

| 说明 | 目标文件 | 原文锚点 | 变异后 | 模拟的 bug |
|------|---------|---------|--------|-----------|
| Java 缓存键里丢掉类节点 | `java.py` | `scope_key(nearest_node(node, ("class_declaration",))),` | `None,` | 不同类的同名字段初始化表达式互相污染 |
| Scala 缓存键里丢掉声明位置桶 | `scala.py` | `(*scope, position),` | `(*scope, 0),` | 声明前后的同名 `val` 解析错对象 |
| C++ 缓存键改用最外层 `translation_unit` | `cpp.py` | `node, ("compound_statement", "field_declaration_list", "translation_unit")` | `node, ("translation_unit",)` | 嵌套块同名变量解析到外层 |
| JS 重复声明改成后写覆盖（去掉 first-wins 守卫） | `javascript.py` | `if name not in table:` | `if True:` | 重复声明解析到后出现的类 |
| TS 让类型标注优先于 `new` 表达式 | `typescript.py` | `new_expr = self._find_child_by_type(current, "new_expression")` | `new_expr = None` | 把 `new Fresh()` 误判为 `Store` |
| Rust 缓存键丢掉 owner | `rust.py` | `key = (owner, field_name)` | `key = field_name` | 不同结构体的同名字段互相污染 |

### 执行与还原

```mermaid
flowchart TD
  A["校验 analyzers 目录存在，否则退出码 3"] --> B["遍历 MUTATIONS"]
  B --> C["backup = path.read_bytes()"]
  C --> D{"原文锚点存在?"}
  D -->|否| ANCHOR["记录 锚点失效，跳过该条"]
  D -->|是| MUT["替换第一处原文并写回源码"]
  MUT --> RUN["subprocess 运行 test-vendored-analyzers.py --json<br/>cwd=REPO_ROOT, timeout=1800"]
  RUN -->|returncode 0| GREEN["记录 仍然全绿（测试无效）"]
  RUN -->|returncode 3| ENV["记录 环境问题"]
  RUN -->|其他非零| RED["记录 变红 OK"]
  ANCHOR --> FIN["finally: path.write_bytes(backup) 还原"]
  GREEN --> FIN
  ENV --> FIN
  RED --> FIN
  FIN -->|还有变异| B
  FIN -->|结束| CHECK{"所有结果均为 变红?"}
  CHECK -->|是| OK["退出码 0：这些断言有区分力"]
  CHECK -->|否| BAD["列出未变红条目，退出码 1"]
```

`finally` 中按原始字节 `path.write_bytes(backup)` 还原，保证中途失败或锚点失效时源码也能恢复。日志标记：`[v] ... 变红 OK`、`[X] ... 仍然全绿（测试无效）`、`[?] ... 环境问题`、`[!] ... 锚点没找到，这条变异无效（源码已变）`。

CLI 仅一个可选参数 `--fsoft-src`（默认 `REPO_ROOT / "vendor" / "fsoft-codewiki"`）。退出码：`0` 全部变异有效；`1` 有变异跑出绿色或锚点失效；`3` 分析器目录不存在。

## 四、与系统其他部分的关系

```mermaid
flowchart LR
  subgraph DEV["维护/发布期（本模块）"]
    REG["test-vendored-analyzers.py"]
    MUT["verify-vendored-analyzers.py"]
    P1A["probe-no-llm-graph.py"]
    FIX["中文 空格 fixture"]
  end

  subgraph PROBES["真实仓库性能与等价性探针"]
    GP["probe-graph-patch.py / probe-graph-callsites.py<br/>probe-graph-timing.py / probe-graph-scan-scaling.py"]
  end

  subgraph RUNTIME["运行期（插件与引擎）"]
    ENV["setup-env.sh + locked-requirements.txt"]
    IDX["lib/search/analyzer.js::analyzeWorkspace<br/>结构索引 / codewiki_search"]
    CW["CodeWiki 生成流水线<br/>DependencyGraphBuilder -> 文章"]
  end

  P1A -->|"阶段 1A 门禁"| GP
  REG -->|"单元级语义基线"| GP
  MUT -->|"保障断言有效"| REG
  FIX -->|"中文/空格路径样本"| IDX
  ENV -->|"提供可信 codewiki 环境"| P1A
  ENV -->|"提供可信 codewiki 环境"| GP
  ENV -->|"提供可信 codewiki 环境"| CW
```

- **与图探针的关系**：[fsoft-engine_graph_probes](fsoft-engine-graph-probes.md) 在真实仓库上做组件集合、依赖、叶子节点、调用点级（`caller, callee, call_line`）与性能扩展性比对；本模块提供的是最小用例级行为回归与「测试有效性」保障。两者共同守护「vendor 源码优化后语义不变」。特别是 `probe-graph-callsites.py` 的动机（callee 在同组件内被静默替换）与 `test-vendored-analyzers.py` 的 `edges` 精确到 `call_line` 的比对是同一类问题的两种尺度。
- **与环境准备的关系**：[fsoft-engine_update_record_and_packaging](fsoft-engine-update-record-and-packaging.md) 说明 `tools/fsoft-engine/setup-env.sh`、`package.json` 与 `lib/update-record.js`；该脚本用 `locked-requirements.txt` + `constraints.txt` 以 `--no-deps` 方式构造不重解析的可信环境，并预下载 `tree_sitter_language_pack` grammar，是本模块所有 Python 脚本能离线运行的前提。注意 `package.json` 的 `files` 只打包 `setup-env.sh` 与依赖清单，本模块探针与 fixture 属仓库内验证资产、不随 npm 包发布。
- **与运行期检索/编译的关系**：[fsoft-engine_search](fsoft-engine-search.md) 与 [workspace search 子模块](engine-5-workspace-search.md) 依赖上游 FSoft 结构分析产出 `schemaVersion/components/calls`；`lib/search/analyzer.js` 的 `analyzeWorkspace` 在非 ASCII 路径下经 `PYTHONIOENCODING=utf-8` / `PYTHONUTF8=1` 启动子进程。本模块用中文空格 fixture 提前验证这类路径与依赖图链路，避免运行期才暴露分析器语义或路径问题。编译流水线整体见 [CodeWiki_Generation_Engine_Pipeline](codewiki-generation-engine-pipeline.md)。

## 典型使用顺序

```sh
# 0. 准备可信的 venv（在插件仓库之外，见 fsoft-engine_update_record_and_packaging）
bash tools/fsoft-engine/setup-env.sh ../.probe-fsoft/venv ../vendor/fsoft-codewiki

# 1. 阶段 1A：无模型依赖图验收（默认用中文空格 fixture）
"$VENV/bin/python" tools/fsoft-engine/probe-no-llm-graph.py \
  --fsoft-src vendor/fsoft-codewiki --out /tmp/out-1a

# 2. 分析器行为回归：vendor vs 上游快照
"$VENV/bin/python" tools/fsoft-engine/test-vendored-analyzers.py --json

# 3. 元验证：确认回归断言对每处已知变异都会变红
"$VENV/bin/python" tools/fsoft-engine/verify-vendored-analyzers.py
```

建议顺序是先 1 后 2 再 3：`probe-no-llm-graph.py` 保证引擎入口与依赖图基础设施可用；`test-vendored-analyzers.py` 保证单点分析器语义等价；`verify-vendored-analyzers.py` 保证前者的断言不会因为锚点漂移或实现改动而退化成恒真。任何脚本返回退出码 3 都应先按环境/路径问题处理，而不是解读为语义回归。
