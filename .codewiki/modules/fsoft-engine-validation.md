---
title: fsoft_engine_validation 模块
type: module
source_files:
  - tools/fsoft-engine/fixtures/中文 空格 fixture/scripts/run.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/core/engine.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/handler.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/task.ts
  - tools/fsoft-engine/test-vendored-analyzers.py
  - tools/fsoft-engine/verify-vendored-analyzers.py
tags: []
generated_by: fsoft-native
fsoft_page: engine_validation_and_diagnostics/fsoft_engine_validation.md
---
# fsoft_engine_validation 模块

`fsoft_engine_validation` 是 `tools/fsoft-engine/` 下的**分析器语义回归层**：它由两份可执行脚本和一份被测小仓库（fixture）组成，回答一个非常具体的问题——**仓库内 vendored 的 FSoft 分析器（`vendor/fsoft-codewiki`）在性能优化之后，产物是否仍然与上游快照（`.probe-fsoft/src`）逐项相同**。

它和同级的探针脚本（[fsoft_engine_probes](fsoft-engine-probes.md)）分工明确：探针在**真实仓库**上比整张依赖图与耗时；本模块在**合成的最小用例**上比单个分析器函数的产出，并把「测试本身有没有区分力」也变成可执行的检查。

本模块不参与插件运行时，只服务于仓库内的开发与验收流程；页面中的组件 id 形如 `tools/fsoft-engine/test-vendored-analyzers.py::main`。

---

## 1. 模块定位

| 关注点 | 本模块 | 同级探针（[fsoft_engine_probes](fsoft-engine-probes.md)） |
| --- | --- | --- |
| 比对粒度 | 单个 `analyze_*_file` 的返回值（组件 + relationship） | 整张依赖图（组件级 / relationship 级） |
| 输入 | 脚本内合成的 14 段最小源码 | 真实仓库 + `fixtures/中文 空格 fixture` |
| 能证明什么 | 缓存键语义未被优化改坏；断言有区分力 | 修复不改变真实产物；性能收益与热点 |
| 是否需要模型 | 否 | 否 |
| 运行时长量级 | 秒级 | 分钟级 |

两者互补且都**不需要模型或凭证**：`codewiki` 的 tree-sitter 静态分析是整条迁移链路里唯一完全无模型的一环，所以它先被单独验收，才能在后续阶段把「模型链路故障」与「图/artifact 链路故障」分开定位。

---

## 2. 组件构成

| 文件 | 组件 | 职责 |
| --- | --- | --- |
| `tools/fsoft-engine/test-vendored-analyzers.py` | `main` | 在两份源码树（各起一个子进程）上跑全部用例，逐项比对产物，输出 JSON/表格并给出退出码 |
| `tools/fsoft-engine/verify-vendored-analyzers.py` | `main` | 对 vendor 源码做 6 处定点变异，要求测试**变红**；任何一条变异仍然全绿则自身失败 |
| `tools/fsoft-engine/fixtures/中文 空格 fixture/scripts/run.py` | `main` | fixture 的 artifact 类入口脚本（验证 artifact 节点被采集） |
| `tools/fsoft-engine/fixtures/中文 空格 fixture/src/core/engine.py` | `Engine` | fixture 的「被依赖方」：`run()` 执行任务、`calls` 暴露计数、`build_engine()` 为工厂函数 |
| `tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/handler.py` | `Handler` | fixture 的「依赖方」：持有 `Engine`，把请求转交给引擎，形成 `web → core` 依赖边 |
| `tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/task.ts` | `TaskQueue` / `TaskQueue.push` | fixture 的 TypeScript 侧：让语言集合包含 typescript，验证 TS/JS 分析器在中文空格路径下仍能出节点 |

三份源码（`test-vendored-analyzers.py`、`verify-vendored-analyzers.py`、fixture）都不在 `package.json` 的 `files` 白名单内（该白名单只包含 `tools/fsoft-engine/setup-env.sh`、`constraints.txt`、`locked-requirements.txt`），因此**不随 npm 包发布**。

---

## 3. 架构与依赖关系

```mermaid
flowchart TD
    subgraph MOD["fsoft_engine_validation（本模块）"]
        T["test-vendored-analyzers.py<br/>等价性回归"]
        V["verify-vendored-analyzers.py<br/>变异验证"]
        F["fixtures/中文 空格 fixture<br/>被测小仓库"]
    end

    subgraph SRC["两份被比对的源码树"]
        VENDOR["vendor/fsoft-codewiki<br/>含记忆化修复"]
        BASE[".probe-fsoft/src<br/>上游逐字节快照"]
    end

    subgraph ANALYZERS["codewiki 分析器（被调用方）"]
        A1["analyzers/java.py"]
        A2["analyzers/scala.py"]
        A3["analyzers/cpp.py"]
        A4["analyzers/javascript.py"]
        A5["analyzers/typescript.py"]
        A6["analyzers/rust.py"]
        A7["kotlin / csharp / ruby"]
    end

    subgraph PROBE["同级探针"]
        P1["probe-no-llm-graph.py"]
        P2["probe-graph-patch.py"]
        P3["probe-graph-callsites.py"]
    end

    V -->|"定点改坏后跑"| T
    T -->|"子进程 A"| BASE
    T -->|"子进程 B"| VENDOR
    V -->|"读改写再还原"| VENDOR
    BASE --> ANALYZERS
    VENDOR --> ANALYZERS
    P1 -->|"--fixture 默认值"| F
    P2 -.->|"组件级正确性"| ANALYZERS
    P3 -.->|"relationship 级正确性"| ANALYZERS
```

要点：

- **本模块不 import 探针**，探针也不 import 本模块；两者通过「同一份源码树 + 同一套语义预期」形成上下两层防线。
- `verify-vendored-analyzers.py` 是**元层**：它不验引擎，而是验 `test-vendored-analyzers.py` 有没有区分力。
- fixture 是唯一被外部（`probe-no-llm-graph.py` 的 `--fixture` 默认值）直接引用的资产，见 [fsoft_engine_probes](fsoft-engine-probes.md) 第 4.1 节。

---

## 4. fixture：中文/空格路径下的被测小仓库

### 4.1 目录结构

```
tools/fsoft-engine/fixtures/中文 空格 fixture/
├── scripts/
│   └── run.py            # artifact 类入口（python）
└── src/
    ├── core/
    │   └── engine.py     # 被依赖的核心模块（python）
    └── web/
        ├── handler.py    # 依赖 core 的薄壳（python）
        └── task.ts       # TypeScript 侧样本
```

### 4.2 调用与依赖关系

```mermaid
flowchart LR
    RUN["scripts/run.py<br/>main()"] -->|"import Handler"| H["src/web/handler.py<br/>Handler"]
    H -->|"build_engine('web')"| E["src/core/engine.py<br/>Engine"]
    H -->|"engine.run(payload)"| E
    T["src/web/task.ts<br/>TaskQueue.push"] -->|"normalize(input)"| N["task.ts<br/>normalize()"]
```

这个四文件结构不是随手写的，每个文件对应一条判据：

| 文件 | 服务的判据 |
| --- | --- |
| `scripts/run.py` | artifact 节点被采集（探针 `R5_artifact_node`） |
| `src/web/handler.py` + `src/core/engine.py` | `web → core` 方向的依赖边（探针 `R3_dependency_edge`） |
| `src/web/task.ts` | 语言集合含 `typescript`（探针 `R2_nodes_and_languages`），并验证 TS/JS 分析器 |
| 整棵目录名（含中文与空格） | 路径编码、tree-sitter 文件名处理、JSON 序列化都不因非 ASCII/空格出错 |

### 4.3 各文件语义

- `src/core/engine.py::Engine`：最小状态机——`run(payload)` 累加 `_calls` 并返回 `"{name}:{payload}"`，`calls` 为只读属性；同文件的 `build_engine(name="default")` 是工厂函数，供 web 层取实例。保留内部状态是刻意的：这样分析器必须真正区分「实例方法调用」与「模块级函数调用」。
- `src/web/handler.py::Handler`：在导入前执行 `sys.path.insert(0, str(Path(__file__).resolve().parents[1]))`，再 `from core.engine import Engine, build_engine`。这行 `sys.path` 调整让 fixture 在**不被当作包**的情况下也能 import，从而真实地产生一条跨目录依赖边。
- `scripts/run.py::main`：`Handler()` → `handler.handle(" ".join(argv[1:]) or "ping")` → 打印结果并返回 `0`；`raise SystemExit(main(sys.argv))` 作为入口。它是「被采集的 artifact 文件」，因此内容必须可执行且确实 import 了 web 层。
- `src/web/task.ts`：`TaskInput` 接口 + `normalize()` 函数 + `TaskQueue` 类（`push` 内部调用 `this.items.push(normalize(input))` 并返回长度），覆盖「类方法 → 自由函数」的调用形态。

> 一个已知的细节：`task.ts` 首行是三引号字符串而非合法的 TS 注释。tree-sitter 的容错解析仍能出节点，因此这条路径顺带也验证了「分析器在语法不完全合法的文件上不崩」。如果将来要求 fixture 严格合法，这行应改成 `//` 注释。

---

## 5. `test-vendored-analyzers.py`：以参照快照为准的等价性回归

### 5.1 为什么以「上游快照」为参照，而不是写死期望值

写死期望值的前提是「作者对每个用例的产物判断一定正确」——而项目历史上已经证明这种自信会出错（曾把 Ruby 判成「线性、无此问题」，实际是用例没触发热点）。上游快照是「未优化的同一个算法」，在它自身上跑出来的产物就是这份用例的**正确答案**。两边不同，一定是优化改坏了语义。

这份文件同时承担了「补丁层退役后的覆盖回收」职责：原先挂在运行期补丁上的 48 项断言里有近一半测的是**语义**而非补丁（Java 同名字段初始化表达式、Scala 位置桶、C++ 嵌套块同名变量、JS 同 scope 重复声明的 LIFO、TS `new` 优先于类型标注），这些语义在 vendor 源码里同样必须成立，删掉就等于在源码化过程中丢覆盖。

### 5.2 两个进程模型

```mermaid
sequenceDiagram
    participant M as 父进程 main
    participant SA as 子进程 A（--baseline-src）
    participant SB as 子进程 B（--fsoft-src）
    participant C as 比对逻辑

    M->>M: 校验两份源码下都有 codewiki/ 包
    M->>SA: subprocess.run(python 本脚本 --self-run payload out)
    SA->>SA: sys.path.insert(0, baseline_src)
    SA->>SA: 依次跑 14 条用例
    SA-->>M: out.json（components / edges）
    M->>SB: subprocess.run(python 本脚本 --self-run payload out)
    SB->>SB: sys.path.insert(0, fsoft_src)
    SB->>SB: 依次跑 14 条用例
    SB-->>M: out.json（components / edges）
    M->>C: 逐条用例比对
    C-->>M: failures / ok
    M->>M: 打印表格或 JSON，返回 0 / 1 / 3
```

**必须换进程**：`codewiki` 一旦进入 `sys.modules`，同一进程内再改 `sys.path` 也不会切换实现。历史教训是「只在第二次采集前往 `sys.path` 插插件目录」，补丁层删除后两次采集其实落在同一份源码上，于是「0 差异」必然成立——等于什么都没验。

子进程自调用模式由 `--self-run <payload.json> <out.json>` 触发：父进程把 `{"fsoft_src": ...}` 写进临时目录，子进程把结果写回 `out.json`。临时目录用 `tempfile.mkdtemp()` 而不是 `mkstemp()`，因为 Windows 上 `mkstemp` 返回的 fd 一直开着，再去写该路径会报 `WinError 32`（另一个程序正在使用此文件）。子进程统一 `timeout=1800`，非零退出直接抛 `RuntimeError` 并带出 stderr 尾部 1500 字符。

### 5.3 比对维度

每条用例的产物被归一化成两个可排序集合：

| 字段 | 内容 | 为什么这样取 |
| --- | --- | --- |
| `components` | `sorted((str(node.id), str(node.component_type)))` | 只比 id + 类型：这两项决定节点身份与分类 |
| `edges` | `sorted((str(caller), str(callee), int(call_line or 0)))` | 比到 `call_line`：callee 被换成另一个但行号不变，正是最隐蔽的形态 |

### 5.4 14 条用例

每条用例都是「会踩到某条缓存键语义」的最小源码，入口函数直接取自分析器模块：

| 用例名 | 分析器模块 | 入口函数 | 覆盖的语义 |
| --- | --- | --- | --- |
| `java-field-init` | `java` | `analyze_java_file` | 两个类各有同名字段 `w`，调用点在**字段初始化表达式**里；缓存键丢了类节点会让 `B.poke` 被静默换成 `A.poke` |
| `java-calls` | `java` | `analyze_java_file` | 基本调用路径 |
| `kotlin-calls` | `kotlin` | `analyze_kotlin_file` | 基本调用路径 |
| `csharp-calls` | `csharp` | `analyze_csharp_file` | 基本调用路径 |
| `cpp-nested` | `cpp` | `analyze_cpp_file` | 外层/内层块各声明同名变量指向不同类型，须解析到最内层块 |
| `cpp-calls` | `cpp` | `analyze_cpp_file` | 基本调用路径 |
| `scala-position` | `scala` | `analyze_scala_file` | 同一方法内同名 `val` 声明前后的调用（位置桶）；只按 `(方法, 变量名)` 缓存会复用第一个答案 |
| `scala-calls` | `scala` | `analyze_scala_file` | 基本调用路径 |
| `ruby-calls` | `ruby` | `analyze_ruby_file` | 基本调用路径（注意：必须用**局部变量**才能打到 `_receiver_class`） |
| `rust-struct` | `rust` | `analyze_rust_file` | 两个结构体有同名字段 `inner` 但类型不同；缓存键只留字段名会串味 |
| `js-redeclared` | `javascript` | `analyze_javascript_file_treesitter` | 同 scope 重复声明 `x`；上游是「先放进的生效」（first-wins） |
| `js-calls` | `javascript` | `analyze_javascript_file_treesitter` | 基本调用路径 |
| `ts-new-over-annotation` | `typescript` | `analyze_typescript_file_treesitter` | `const s: Store = new Fresh()` 必须解析成 `Fresh`（`new` 优先于类型标注） |
| `ts-calls` | `typescript` | `analyze_typescript_file_treesitter` | 基本调用路径 |

### 5.5 判定与失败形态

```mermaid
flowchart TD
    A["读取两侧产物"] --> B{"某一侧缺该用例？"}
    B -->|"是"| E1["failure：用例没跑到（入口改名？）"]
    B -->|"否"| C{"参照侧 components 与 edges 都为空？"}
    C -->|"是"| E2["failure：比对没有意义"]
    C -->|"否"| D{"components 相同？"}
    D -->|"否"| E3["failure：组件不同<br/>only_baseline / only_vendored 各截 5 条"]
    D -->|"是"| F{"edges 相同？"}
    F -->|"否"| E4["failure：调用关系不同"]
    F -->|"是"| OK["该用例通过"]
    E1 --> R["汇总：ok = failures 为空"]
    E2 --> R
    E3 --> R
    E4 --> R
    OK --> R
```

四种失败形态各自防一种「假绿」：

1. **某一侧没有产物** —— 用例根本没跑到（例如入口函数被改名），会让「一致」变成空真。
2. **参照侧产物为空** —— 该用例对上游本身就没有产出，比对同样没有意义。
3. **组件不同** —— 节点身份/分类被优化改动。
4. **调用关系不同** —— callee 被悄悄替换（最常见也最隐蔽）。

### 5.6 用法与退出码

```bash
# 默认：vendor 源码 vs .probe-fsoft/src
python tools/fsoft-engine/test-vendored-analyzers.py

# 只输出 JSON（供脚本消费）
python tools/fsoft-engine/test-vendored-analyzers.py --json

# 显式指定两份源码
python tools/fsoft-engine/test-vendored-analyzers.py \
    --fsoft-src vendor/fsoft-codewiki --baseline-src .probe-fsoft/src
```

| 退出码 | 含义 |
| --- | --- |
| `0` | 全部用例两边产物逐项相同 |
| `1` | 存在差异（打印失败用例与样本） |
| `3` | 环境问题（源码树下没有 `codewiki/` 包、子进程失败、超时） |

`3` 与 `1` 严格区分：`1` 表示**被测代码**有问题，`3` 表示**这次测量本身不成立**。把环境坏了读成「代码没问题」是这类脚本最危险的失效，所以所有异常路径都先打印 JSON 再返回 `3`。

---

## 6. `verify-vendored-analyzers.py`：变异验证

### 6.1 为什么需要

刚写好的断言全绿，不代表它有区分力。项目里抓到过四条恒真断言（`<= 3` 少了下界、`installed_before_install` 是无条件赋值），它们都曾经「全绿」。本脚本把「断言会变红」变成可执行的事实：对 vendor 源码做一处定点变异 → 跑测试 → **期望非零退出**。任何一条变异跑出绿色，脚本自己以非零码结束。

### 6.2 流程

```mermaid
flowchart TD
    S["遍历 MUTATIONS（6 条）"] --> B["path.read_bytes() 备份原文"]
    B --> C{"原文锚点存在？"}
    C -->|"否"| X1["记「锚点失效」<br/>源码已变，变异无效"]
    C -->|"是"| W["write_text(replace(..., 1)) 写入变异"]
    W --> T["subprocess.run(python test-vendored-analyzers.py --json)"]
    T --> J{"退出码"}
    J -->|"0"| X2["记「仍然全绿」——测试无效"]
    J -->|"3"| X3["记「环境问题」"]
    J -->|"其他"| OK["记「变红」"]
    W --> F["finally: write_bytes(backup) 无条件还原"]
    F --> N{"还有变异？"}
    N -->|"是"| S
    N -->|"否"| SUM{"全部为「变红」？"}
    SUM -->|"是"| R0["退出 0"]
    SUM -->|"否"| R1["退出 1：列出缺乏区分力的断言"]
```

**还原一定发生**：`finally` 块里 `path.write_bytes(backup)` 保证包括中途异常在内的任何路径都会把源码写回原样。这是脚本能安全地对着 `vendor/` 真实源码动手的前提。

### 6.3 六条变异

每条变异对应一条**真实的失败形态**，不是随便改坏一行：

| # | 说明 | 文件 | 变异内容 | 模拟的 bug |
| --- | --- | --- | --- | --- |
| 1 | Java 缓存键里丢掉类节点 | `java.py` | `scope_key(nearest_node(node, ("class_declaration",))),` → `None,` | 同名实例字段跨类串味（`B.poke` 变 `A.poke`） |
| 2 | Scala 缓存键里丢掉声明位置桶 | `scala.py` | `(*scope, position),` → `(*scope, 0),` | 声明前后的同名 `val` 复用同一答案 |
| 3 | C++ 缓存键改用最外层 `translation_unit` | `cpp.py` | `("compound_statement", "field_declaration_list", "translation_unit")` → `("translation_unit",)` | 内层块同名变量解析成外层类型 |
| 4 | JS 重复声明改成后写覆盖 | `javascript.py` | `if name not in table:` → `if True:` | 去掉 first-wins 守卫，重复声明解析到另一个类 |
| 5 | TS 让类型标注优先于 `new` 表达式 | `typescript.py` | `new_expr = self._find_child_by_type(current, "new_expression")` → `new_expr = None` | `s: Store = new Fresh()` 解析成 `Store` |
| 6 | Rust 缓存键丢掉 owner | `rust.py` | `key = (owner, field_name)` → `key = field_name` | 两个结构体的同名字段互相串味 |

锚点路径固定为 `codewiki/src/be/dependency_analyzer/analyzers`（常量 `ANALYZERS_REL`），可用 `--fsoft-src` 改指向其他源码根。

### 6.4 用法与退出码

```bash
python tools/fsoft-engine/verify-vendored-analyzers.py
python tools/fsoft-engine/verify-vendored-analyzers.py --fsoft-src vendor/fsoft-codewiki
```

| 退出码 | 含义 |
| --- | --- |
| `0` | 6 条变异全部让测试变红——这些断言有区分力 |
| `1` | 有变异跑出了绿（或锚点失效），这些断言缺乏区分力 |
| `3` | 环境问题（分析器目录不存在） |

注意：变异脚本**不**做「源码还原后测试是否恢复全绿」的检查，它信任 `finally` 里的字节级还原。若要更强保证，可在末尾追加一次基线运行。

---

## 7. 典型使用流程

```mermaid
flowchart LR
    A["setup-env.sh<br/>建 .probe-fsoft/venv"] --> B["probe-no-llm-graph.py<br/>无模型链路先跑通"]
    B --> C["test-vendored-analyzers.py<br/>分析器语义等价"]
    C --> D["verify-vendored-analyzers.py<br/>断言有区分力"]
    D --> E["probe-graph-patch.py<br/>真实仓库 C1-C5"]
    E --> F["probe-graph-callsites.py<br/>relationship 级兜底"]
    F --> G["probe-graph-timing.py<br/>剩余热点"]
```

顺序上的理由：先用最小用例锁住「单函数语义」，再去真实仓库上比整图。这样当整图比对出现差异时，可以立刻用本模块排除「分析器本身改坏了」，把问题定位到图构建层。

```bash
# 全部命令在插件仓库根执行，解释器用 .probe-fsoft/venv 里那个

# 1) 分析器语义等价（vendor vs 上游快照）
python tools/fsoft-engine/test-vendored-analyzers.py

# 2) 断言区分力（改坏 vendor 源码 6 次，每次都必须变红）
python tools/fsoft-engine/verify-vendored-analyzers.py

# 3) 之后接探针层
python tools/fsoft-engine/probe-no-llm-graph.py --fsoft-src vendor/fsoft-codewiki
```

运行环境由 `tools/fsoft-engine/setup-env.sh` 在插件仓库**之外**建立（它按冻结清单 `--no-deps` 全量安装、`pip check` 反向验证、再做 import 冒烟），详见 [build_and_config](build-and-config.md)。

---

## 8. 设计约束与易踩坑

1. **两份源码就两个进程**：任何跨源码树比对都必须走子进程自调用（`--self-run`），不要靠同进程改 `sys.path`。否则「0 差异」可能只是同一份代码跑了两遍。
2. **必须有「用例没跑到」的检查**：缺产物、参照侧为空、热点命中 0 次，都必须报错而不是当成通过——这是本模块和探针共同的第一原则。
3. **退出码分层**：`0` 通过、`1` 有差异、`3` 环境问题，不混用。
4. **临时文件用 `mkdtemp`**：Windows 上 `mkstemp` 的 fd 未关闭会导致写入失败（`WinError 32`）。
5. **Ruby 用例必须用局部变量**：上游只在 `receiver.type == "identifier"` 时才走 `_receiver_class`，用实例变量 `@w` 会让热点一次都不被调用，量到一条无关曲线。
6. **变异脚本的锚点是硬编码字符串**：上游源码一旦重排，锚点会失效；脚本会把这种情况记为「锚点失效」并以退出码 `1` 报告，不会静默跳过。
7. **本模块不检查图构建层**：它只比对 `analyze_*_file` 的返回值，不覆盖 `DependencyGraphBuilder`、并行、缓存与产物落盘——那部分由 [fsoft_engine_probes](fsoft-engine-probes.md) 负责。

---

## 相关文档

- 父模块概览：[engine_validation_and_diagnostics](engine-validation-and-diagnostics.md)
- 同级探针（真实仓库 / 性能 / 增长指数）：[fsoft_engine_probes](fsoft-engine-probes.md)
- 被测的 Python 运行时与分析器宿主：[engine_python_runtime](engine-python-runtime.md)、[engine_runtime](engine-runtime.md)
- 运行环境搭建与打包范围：[build_and_config](build-and-config.md)
- 实测数据与方法（全语言 k 值、用例构造说明）：仓库内 `docs/graph-scan-hotspots.md`
- vendored 源码的改动记录：`vendor/fsoft-codewiki/FORK.md`
