---
title: root_6_analyzer_tests 模块文档
type: module
source_files:
  - package.json
  - tools/fsoft-engine/setup-env.sh
  - tools/fsoft-engine/fixtures/中文 空格 fixture/scripts/run.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/core/engine.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/handler.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/task.ts
  - tools/fsoft-engine/test-vendored-analyzers.py
  - tools/fsoft-engine/verify-vendored-analyzers.py
tags: []
generated_by: fsoft-native
fsoft_page: root_6/root_6_analyzer_tests.md
---
# root_6_analyzer_tests 模块文档

## 简介

`root_6_analyzer_tests` 是 dsh-codewiki 插件中面向 **FSoft 原生引擎（阶段 1A）** 的验证工具集。它负责两件事：

1. **环境自举**：用 `setup-env.sh` 在插件仓库之外创建一个可信、可复现、自包含的 Python venv，用来运行 vendored（仓库内已修复）的 `codewiki` 引擎与上游快照。
2. **源码级回归验证**：用 `test-vendored-analyzers.py` 把「原先写在运行期补丁层」的性能优化在**源码化**之后的行为，逐项与**未优化的上游快照**比对，确保优化没有改变分析语义；再用 `verify-vendored-analyzers.py` 对 vendor 源码做定点变异，证明这些断言确实有区分力、不是恒真断言。

本模块不涉及运行时的 wiki 生成逻辑（那部分见 [root](root.md) 与 [root_4_runtime](root-4-runtime.md)），而是作为「上游 → vendor 源码化」过程中的质量闸门存在。它与同目录下的图级探针 [root_6_graph_probes](root-6-graph-probes.md) 是互补关系：本模块用**最小源码用例**逐项比对分析器产物，图级探针则在**真实仓库**上比对整张依赖图。

---

## 1. 模块定位与职责

| 职责 | 承载组件 | 说明 |
| --- | --- | --- |
| 包元数据与发布清单 | `package.json::package.json` | 声明包名 `@ikliml666/dsh-codewiki` v0.21.0；通过 `files` 字段把环境脚本与锁文件打进发布包 |
| 可信运行环境构建 | `tools/fsoft-engine/setup-env.sh::setup-env.sh` | 在独立目录建 venv，按冻结快照 `--no-deps` 落盘、editable 装引擎、`pip check`、预下载 grammar、import 冒烟 |
| 中文空格路径夹具 | `tools\fsoft-engine\fixtures\中文 空格 fixture\...` | 提供跨语言（Python/TypeScript）最小样例，验证「中文 + 空格」路径下也能正确建节点与依赖边 |
| 行为回归 | `tools\fsoft-engine\test-vendored-analyzers.py::main` | 14 条用例，在两份源码各自的子进程中跑出 `components` 与 `edges`，父进程逐项比对 |
| 变异验证 | `tools\fsoft-engine\verify-vendored-analyzers.py::main` | 6 条定点变异，改坏 vendor 源码后回归测试必须变红，否则判定断言无效 |

### 设计动因（来自源码注释）

- 性能修复原先位于运行期补丁层，配套 `test-graph-runtime.py` 用 48 项断言 + 13 条变异验证补丁。补丁层退役后该测试被删除，但其中约一半断言其实测的是「优化后分析器与本该等价的语义」。本模块把这些语义覆盖以「与上游快照逐项比对」的形式拿回来。
- **不写死期望值**：上游快照是「未优化的同一个算法」，它自身跑出的产物就是用例的正确答案；若两边不同，必是优化改坏了语义。这避免了「先相信自己对每个用例产物判断正确」的陷阱（源码注释记录了曾把 Ruby 误判为「线性、无此问题」的教训）。
- **必须跨进程**：`codewiki` 一旦进入 `sys.modules`，同一进程内改 `sys.path` 不会切换实现；因此两份源码各起一个解释器，父进程再比对产物。

---

## 2. 组件构成

```
root_6_analyzer_tests/
├── package.json                                   # 包清单（发布 files 含环境脚本与锁文件）
└── tools/fsoft-engine/
    ├── setup-env.sh                               # 阶段 1A 环境自举脚本
    ├── test-vendored-analyzers.py                 # 行为回归（14 条用例，双进程比对）
    ├── verify-vendored-analyzers.py               # 变异验证（6 条变异）
    └── fixtures/中文 空格 fixture/
        ├── scripts/run.py                         # Python 入口脚本（artifact 类）
        ├── src/core/engine.py                     # 核心引擎 Engine / build_engine
        ├── src/web/handler.py                     # Web 层 Handler（依赖 core.engine）
        └── src/web/task.ts                        # TypeScript TaskQueue / push / normalize
```

> 说明：`setup-env.sh` 运行时还依赖同目录下的 `constraints.txt` 与 `locked-requirements.txt`（冻结快照），二者虽不在本模块的核心组件列表内，但被 `package.json` 的 `files` 一并发布，是脚本能正常工作的前置条件。

---

## 3. 架构与组件关系

```mermaid
flowchart TB
  subgraph Pkg["包清单"]
    PJ["package.json<br/>@ikliml666/dsh-codewiki v0.21.0"]
  end

  subgraph Env["环境自举"]
    SH["setup-env.sh"]
    LOCK["locked-requirements.txt<br/>冻结快照"]
    CON["constraints.txt<br/>约束文件"]
  end

  subgraph Fix["fixtures 中文 空格 fixture"]
    RUN["scripts/run.py :: main"]
    ENG["src/core/engine.py :: Engine"]
    HAND["src/web/handler.py :: Handler"]
    TASK["src/web/task.ts :: TaskQueue.push"]
  end

  subgraph Verify["验证工具"]
    TEST["test-vendored-analyzers.py :: main"]
    VER["verify-vendored-analyzers.py :: main"]
  end

  subgraph Sources["被比较的两份源码"]
    VEND["vendor/fsoft-codewiki<br/>vendored 已修复"]
    BASE[".probe-fsoft/src<br/>上游快照"]
  end

  PJ -->|"files 字段发布"| SH
  SH --> LOCK
  SH --> CON
  SH -->|"提供可导入的 codewiki 环境"| TEST
  TEST -->|"跨进程采集产物"| VEND
  TEST -->|"跨进程采集产物"| BASE
  VER -->|"调用 --json 回归"| TEST
  VER -->|"定点变异后还原"| VEND
  TEST -.->|"夹具亦用于路径/节点自检"| Fix
```

**关系要点：**

- `package.json` 通过 `files` 白名单把 `tools/fsoft-engine/setup-env.sh`、`constraints.txt`、`locked-requirements.txt` 纳入发布产物，使安装方也能复现可信环境。
- `setup-env.sh` 产出的 venv 是回归测试的**运行前提**，但它刻意建在插件仓库之外，不进 git、不碰 DSH 进程自身的 Python。
- `verify-vendored-analyzers.py` 以子进程方式反复调用 `test-vendored-analyzers.py --json`，是测试之上的「元测试」。
- 两个探针脚本与图级探针 [root_6_graph_probes](root-6-graph-probes.md) 共享同一套「两份源码、两个进程、上游为参照」的方法论。

---

## 4. 环境自举流程（setup-env.sh）

`setup-env.sh` 解决的是一个具体的依赖地狱：FSoft 依赖树中 `openai` / `pydantic-ai-slim` / `pydantic` 的版本约束互相打架，直接 `pip install -r freeze.txt` 走正常解析必然 `ResolutionImpossible`。冻结清单本身是一个**已解析完成的完整环境快照**，因此脚本不重解析，直接按快照落盘。

```mermaid
flowchart LR
  A["校验参数<br/>TARGET / FSOFT_SRC / PY"] --> B{"FSOFT_SRC/codewiki 存在?"}
  B -->|"否"| ERR1["报错退出 1"]
  B -->|"是"| C{"locked-requirements.txt 存在?"}
  C -->|"否"| ERR2["报错退出 1"]
  C -->|"是"| D["创建 venv<br/>python -m venv"]
  D --> E["step1: --no-deps -c constraints -r locked<br/>按快照落盘"]
  E --> F["step2: --no-deps -e FSOFT_SRC<br/>editable 装引擎本体"]
  F --> G["step3: pip check<br/>验证依赖闭合"]
  G --> H["step3.5: 预下载 pack grammar"]
  H --> I["step4: import 冒烟<br/>codewiki/openai/pydantic/..."]
  I --> OK["完成：环境在 TARGET"]
```

**关键步骤说明：**

1. **参数**：`bash tools/fsoft-engine/setup-env.sh <目标目录> <FSoft 源码根> [python 可执行文件]`。常见用法：
   - `bash tools/fsoft-engine/setup-env.sh ../.probe-fsoft/venv ../vendor/fsoft-codewiki`（仓库内 vendor 版，含本仓修复）
   - `bash tools/fsoft-engine/setup-env.sh /tmp/venv-upstream ../.probe-fsoft/src`（未修改上游快照，用于量「修复前」）
2. **venv 定位**：优先 `$TARGET/bin/python`，否则回退 `$TARGET/Scripts/python.exe`（Windows）。
3. **step3.5 预下载 grammar**：`tree-sitter-language-pack` 1.x 不把 grammar 打进 wheel，首次使用时才下载；脚本一次下载 `dart`、`go`、`javascript`、`lean`、`typescript`、`vue`、`zig`，使离线机器第一次编译含 `.vue`/`.go`/`.dart` 的仓库时不会在图阶段以 `GrammarUnavailableError` 失败。
4. **失败即停**：`set -euo pipefail`，任一步非零立刻退出。

---

## 5. 夹具（fixtures）

路径 `tools\fsoft-engine\fixtures\中文 空格 fixture` 刻意包含中文字符与空格，用于验证分析器在「非 ASCII + 含空格」路径下仍能正确产出节点与依赖边。`test-vendored-analyzers.py` 的 Python/TypeScript 普通用例覆盖了这两类语言的基本路径；夹具本身则提供了更贴近真实目录结构的多文件样例。

```mermaid
flowchart LR
  R["scripts/run.py :: main"] -->|"import Handler"| H["src/web/handler.py :: Handler"]
  H -->|"sys.path.insert 后 import core.engine"| E["src/core/engine.py :: Engine"]
  H -->|"build_engine('web')"| BF["build_engine"]
  BF --> E
  E -->|"run 返回 name:payload"| H
  T["src/web/task.ts :: TaskQueue.push"] -->|"调用"| N["normalize"]
  N -->|"trim id / payload"| TI["TaskInput"]
```

- `scripts/run.py::main`：Python 入口脚本（artifact 类），构造 `Handler` 并把参数拼成 payload 交给 `handle`，验证 **artifact 节点是否被采集**。
- `src/core/engine.py::Engine`：持有 `name` 与内部计数 `_calls`，`run(payload)` 返回 `f"{name}:{payload}"`，`calls` 属性暴露调用次数；`build_engine(name)` 是供 web 层取引擎的构造函数。
- `src/web/handler.py::Handler`：薄壳，通过 `sys.path.insert` 引入 `core.engine`，用于验证 **web → core 的依赖边是否被建出**。
- `src/web/task.ts::TaskQueue.push`：TS/JS 样例，`push` 先把 `TaskInput` 经 `normalize`（trim `id`/`payload`）后入队，返回队列长度，验证 TS/JS 分析器在中文空格路径下也能出节点。

---

## 6. 核心流程一：行为回归（test-vendored-analyzers.py）

### 6.1 执行时序

```mermaid
sequenceDiagram
  participant U as 用户或 CI
  participant T as test main
  participant SB as 子进程 baseline
  participant SV as 子进程 vendored
  participant FS as 临时目录

  U->>T: python tools/fsoft-engine/test-vendored-analyzers.py
  T->>T: 解析 --fsoft-src / --baseline-src / --json
  T->>T: 校验两侧 codewiki/ 目录存在
  T->>FS: mkdtemp 建 payload.json 与 out.json
  T->>SB: 执行 --self-run(baseline_src)
  SB->>SB: _run_all_cases 跑全部 14 条用例
  SB->>FS: 写入 out.json
  T->>SV: 执行 --self-run(fsoft_src)
  SV->>SV: _run_all_cases 跑全部 14 条用例
  SV->>FS: 写入 out.json
  T->>T: 逐项比对 components 与 edges
  T->>FS: shutil.rmtree 清理临时目录
  T-->>U: 打印结果并返回退出码 0/1/3
```

### 6.2 比对口径

`_run_all_cases` 对每个用例动态 import `codewiki.src.be.dependency_analyzer.analyzers.<module>` 并调用对应入口 `analyze_<lang>_file(filename, source, ".")`，把产物规约为：

- `components`：`sorted((str(n.id), str(n.component_type)))` —— 组件身份与分类。
- `edges`：`sorted((str(r.caller), str(r.callee), int(r.call_line or 0)))` —— 调用关系精确到 `call_line`，用于捕捉「callee 被换成另一个但行号不变」这种最隐蔽的形态。

父进程逐用例比对，`--json` 输出结构化结果，否则输出逐行 `ok`/`FAIL` 清单与差异样本（`only_baseline`/`only_vendored`，各取前 5 条）。

### 6.3 14 条用例

| 用例名 | 分析器模块 | 入口函数 | 关注语义 |
| --- | --- | --- | --- |
| `java-field-init` | java | `analyze_java_file` | 字段初始化表达式里的调用，类节点必须在缓存键里 |
| `java-calls` | java | `analyze_java_file` | Java 基本调用路径 |
| `kotlin-calls` | kotlin | `analyze_kotlin_file` | Kotlin 基本调用路径 |
| `csharp-calls` | csharp | `analyze_csharp_file` | C# 基本调用路径 |
| `cpp-nested` | cpp | `analyze_cpp_file` | 嵌套块同名变量，最内层块做键 |
| `cpp-calls` | cpp | `analyze_cpp_file` | C++ 基本调用路径 |
| `scala-position` | scala | `analyze_scala_file` | 同名 val 声明前后的位置桶 |
| `scala-calls` | scala | `analyze_scala_file` | Scala 基本调用路径 |
| `ruby-calls` | ruby | `analyze_ruby_file` | Ruby 基本调用路径 |
| `rust-struct` | rust | `analyze_rust_file` | 同名字段不同 owner，缓存键须含 owner |
| `js-redeclared` | javascript | `analyze_javascript_file_treesitter` | 同 scope 重复声明的 LIFO/first-wins 顺序 |
| `js-calls` | javascript | `analyze_javascript_file_treesitter` | JS 基本调用路径 |
| `ts-new-over-annotation` | typescript | `analyze_typescript_file_treesitter` | `new` 表达式优先于类型标注 |
| `ts-calls` | typescript | `analyze_typescript_file_treesitter` | TS 基本调用路径 |

### 6.4 失败判定

- 某一侧没有产物 → 该用例根本没跑到（如入口改名），视为失败，避免「空真」。
- 参照侧 `components` 与 `edges` 都为空 → 用例对上游本身无产出，比对无意义，视为失败。
- `components` 或 `edges` 不一致 → 记为「组件不同」或「调用关系不同」并附差异样本。

---

## 7. 核心流程二：变异验证（verify-vendored-analyzers.py）

新写的断言全绿并不代表有区分力（源码注释记录过四条曾「全绿」的恒真断言）。该脚本把「断言会变红」变成可执行事实：对 vendor 源码做一处定点变异 → 跑回归测试 → 期望**非零退出**；任何一条变异跑出绿色，脚本自身以非零码结束。

```mermaid
flowchart LR
  A["main 解析 --fsoft-src"] --> B{"analyzers 目录存在?"}
  B -->|"否"| E3["返回 3"]
  B -->|"是"| C["遍历 MUTATIONS 6 条"]
  C --> D["备份 path.read_bytes"]
  D --> F{"原文锚点存在?"}
  F -->|"否"| G["记 锚点失效"]
  F -->|"是"| H["写入变异文本 replace 一次"]
  H --> I["跑 test --json 子进程"]
  I --> J{"退出码"}
  J -->|"0 全绿"| K["记 仍然全绿 测试无效"]
  J -->|"3"| L["记 环境问题"]
  J -->|"其他"| M["记 变红 OK"]
  K --> N["finally: path.write_bytes 还原"]
  L --> N
  M --> N
  G --> N
  N --> O{"全部变红?"}
  O -->|"是"| P["返回 0"]
  O -->|"否"| Q["列出缺乏区分力的变异 返回 1"]
```

### 7.1 6 条变异

| 变异说明 | 文件 | 原文 → 变异 | 模拟的 bug |
| --- | --- | --- | --- |
| Java 缓存键里丢掉类节点 | `java.py` | `scope_key(nearest_node(node, ("class_declaration",))),` → `None,` | 同名字段跨类复用错误答案 |
| Scala 缓存键里丢掉声明位置桶 | `scala.py` | `(*scope, position),` → `(*scope, 0),` | 声明前/后同名 val 解析错误 |
| C++ 缓存键改用最外层 translation_unit | `cpp.py` | `node, ("compound_statement", "field_declaration_list", "translation_unit")` → `node, ("translation_unit",)` | 嵌套块同名变量解析到外层 |
| JS 重复声明改成后写覆盖 | `javascript.py` | `if name not in table:` → `if True:` | 去掉 first-wins 守卫，重复声明解析到另一个类 |
| TS 让类型标注优先于 new 表达式 | `typescript.py` | `new_expr = self._find_child_by_type(current, "new_expression")` → `new_expr = None` | `s: Store = new Fresh()` 被解析成 `Store` |
| Rust 缓存键丢掉 owner | `rust.py` | `key = (owner, field_name)` → `key = field_name` | 不同结构体同名字段复用错误答案 |

### 7.2 安全性保证

- 每条变异都在 `try/finally` 中，`finally` 无条件用备份字节 `path.write_bytes(backup)` 还原源码，包括中途异常的情形。
- 子进程 `cwd` 固定为 `REPO_ROOT`，`timeout=1800` 秒。
- 变异锚点找不到时记录「锚点失效」而非静默跳过，提示源码已变化、该变异需要更新。

---

## 8. 退出码与诊断

| 退出码 | test-vendored-analyzers.py | verify-vendored-analyzers.py |
| --- | --- | --- |
| `0` | 全部用例两边产物逐项相同 | 每条变异都让测试变红，断言有区分力 |
| `1` | 有用例差异（打印 FAIL 与样本） | 有变异跑出绿，断言缺乏区分力 |
| `3` | 源码缺 `codewiki/` 或跑用例时环境问题 | 分析器目录不存在或变异过程环境问题 |

---

## 9. 与整体系统的集成

```mermaid
flowchart TB
  subgraph Up["上游"]
    UP["FSoft-AI4Code/CodeWiki<br/>上游快照 .probe-fsoft/src"]
  end

  subgraph This["本模块：源码化质量闸门"]
    ENV["setup-env.sh"]
    TEST["test-vendored-analyzers.py"]
    VER["verify-vendored-analyzers.py"]
  end

  subgraph Runtime["运行时引擎（见其他模块）"]
    VEND["vendor/fsoft-codewiki<br/>含性能优化的 vendored 源码"]
    ENTRY["lib/engine/python/entry.py<br/>入口 root_4_entry"]
    RT["lib/engine/python/fsoft_runtime.py<br/>运行期 root_4_runtime"]
    PROBE["图级探针 root_6_graph_probes"]
  end

  UP -->|"对照参照"| TEST
  ENV -->|"可信 venv"| TEST
  VEND -->|"被测源码"| TEST
  VER -->|"变异/还原"| VEND
  VER -->|"调用 --json"| TEST
  VEND --> ENTRY
  ENTRY --> RT
  VEND --> PROBE
  TEST -.->|"守住源码化语义等价"| RT
```

- 本模块验证的 `vendor/fsoft-codewiki` 正是运行时引擎入口 [root_4_entry](root-4-entry.md) 与运行期 [root_4_runtime](root-4-runtime.md) 所驱动的那份源码；回归测试保证「性能优化源码化」不改变调用点解析语义。
- 与图级探针 [root_6_graph_probes](root-6-graph-probes.md) 构成两级防线：本模块测**最小用例的分析器产物**，图级探针测**真实仓库的依赖图**；两者都遵循「两份源码、两个进程、上游为参照」。
- 包级清单与发布边界见 package.json；`setup-env.sh` 的脚本元数据见 setup-env.sh。
- 运行期工具与搜索工具（如 `defaultWorkspaceOf`、`isTerminalStage`）属于 [root_6_runtime_tools](root-6-runtime-tools.md)，与本模块的验证职责正交。

---

## 10. 命令参考

```bash
# 1. 构建可信环境（vendor 版）
bash tools/fsoft-engine/setup-env.sh ../.probe-fsoft/venv ../vendor/fsoft-codewiki

# 1b. 构建上游对照环境
bash tools/fsoft-engine/setup-env.sh /tmp/venv-upstream ../.probe-fsoft/src

# 2. 行为回归：默认 vendor vs 上游快照
python tools/fsoft-engine/test-vendored-analyzers.py
python tools/fsoft-engine/test-vendored-analyzers.py --json

# 2b. 显式指定两份源码
python tools/fsoft-engine/test-vendored-analyzers.py \
  --fsoft-src vendor/fsoft-codewiki \
  --baseline-src .probe-fsoft/src

# 3. 变异验证：证明回归断言有区分力
python tools/fsoft-engine/verify-vendored-analyzers.py
python tools/fsoft-engine/verify-vendored-analyzers.py --fsoft-src vendor/fsoft-codewiki
```

> 环境要求：Python 3.10+（引擎默认通道要求本地 venv 装闭源依赖快照，见 package.json 的描述）；Node `>=24.9.0`、DSH `>=0.2.0-rc.0` 见 `package.json` 的 `engines`。

---

## 11. 相关模块

- package.json —— 包清单与发布边界
- setup-env.sh —— 环境自举脚本元数据
- [root_6_graph_probes](root-6-graph-probes.md) —— 真实仓库上的图级/调用点级探针
- [root_6_runtime_tools](root-6-runtime-tools.md) —— 运行期搜索与状态工具
- [root_4_entry](root-4-entry.md) —— FSoft 引擎 Python 入口
- [root_4_runtime](root-4-runtime.md) —— 运行期并行运行时
- [root](root.md) —— 文章契约、变更集与应用计划