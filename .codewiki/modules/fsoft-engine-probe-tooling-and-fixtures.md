---
title: FSoft 引擎探针工具与 Fixtures
type: module
source_files:
  - tools/fsoft-engine/setup-env.sh
  - tools/fsoft-engine/fixtures/中文 空格 fixture/scripts/run.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/core/engine.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/handler.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/task.ts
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
fsoft_page: Documentation_Engine_Execution,_Native_Runtime,_and_Validation/FSoft_Engine_Probe_Tooling_and_Fixtures.md
---
# FSoft 引擎探针工具与 Fixtures

本模块收录 `tools/fsoft-engine/` 下的离线验收、性能归因与语义回归工具集，以及配套的中文空格路径 fixture。它们围绕**仓库内 vendored 的 FSoft Python 引擎**（`vendor/fsoft-codewiki`，含本仓的性能与稳定性修复）和**逐字节一致的上游快照**（`.probe-fsoft/src`）工作：不需要 DSH 宿主、不需要模型凭证、不花模型费，即可独立验证「环境能否闭合」「无 LLM 依赖图是否正确」「修复是否等价且带来收益」「断言是否真的有区分力」。

这些工具是引擎迁移与升级的验收闸门，而不是运行时代码。运行时引擎适配、协议入口与质量门见父页 [文档引擎执行、原生运行时与校验](documentation-engine-execution-native-runtime-and-validation.md) 及其子页；本页只描述探针侧的工具链与证据链。

## 目录与组件总览

| 文件 | 核心组件 | 角色 |
| --- | --- | --- |
| `tools/fsoft-engine/setup-env.sh` | `setup-env.sh` | 阶段 1A：在插件仓库之外用冻结快照建独立可信 venv |
| `tools/fsoft-engine/locked-requirements.txt`、`constraints.txt` | — | 已解析完成的完整环境快照与版本约束（随包发布，见 构建、打包与配置） |
| `tools/fsoft-engine/fixtures/中文 空格 fixture/scripts/run.py` | `main` | Python artifact 类入口脚本，验证 artifact 节点采集 |
| `tools/fsoft-engine/fixtures/中文 空格 fixture/src/core/engine.py` | `Engine` | 核心引擎，被 web 层依赖的 Python 模块 |
| `tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/handler.py` | `Handler` | Web 层，依赖 `src/core/engine.py`，用于验证依赖边 |
| `tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/task.ts` | `TaskQueue`、`TaskQueue.push` | TypeScript fixture，验证中文空格路径下 TS/JS 分析器出节点 |
| `tools/fsoft-engine/probe-no-llm-graph.py` | `main` | 阶段 1A 引擎侧验收，判据 R1–R5 |
| `tools/fsoft-engine/probe-graph-patch.py` | `main` | 组件级图等价性与加速比验收，判据 C1–C5 |
| `tools/fsoft-engine/probe-graph-callsites.py` | `main` | relationship 级 `(caller, callee, call_line)` 逐条比对 |
| `tools/fsoft-engine/probe-graph-timing.py` | `main` | 任意仓库的 graph 段耗时归因（按语言 / 最慢文件） |
| `tools/fsoft-engine/probe-graph-parallel.py` | `main` | 逐文件分析的进程 / 线程 / 串行并行收益测量 |
| `tools/fsoft-engine/probe-graph-scan-scaling.py` | `_c` … `_zig`、`main` | 14 种语言扫描增长指数 k 的合成用例复现 |
| `tools/fsoft-engine/test-vendored-analyzers.py` | `main` | 14 条语义回归用例，以上游快照为参照逐项比对 |
| `tools/fsoft-engine/verify-vendored-analyzers.py` | `main` | 6 条定点变异，验证回归断言具备区分力 |

## 架构与依赖关系

```mermaid
flowchart TB
  subgraph ENV["环境准备层"]
    SH["setup-env.sh"]
    LOCK["locked-requirements.txt / constraints.txt"]
    VENV["独立 venv（仓库外）"]
  end
  subgraph FIX["Fixture 层"]
    F1["中文 空格 fixture"]
    F2["scripts/run.py"]
    F3["src/core/engine.py + src/web/handler.py"]
    F4["src/web/task.ts"]
  end
  subgraph PROBE["验收与性能探针层"]
    P0["probe-no-llm-graph.py"]
    P1["probe-graph-patch.py"]
    P2["probe-graph-callsites.py"]
    P3["probe-graph-timing.py"]
    P4["probe-graph-parallel.py"]
    P5["probe-graph-scan-scaling.py"]
  end
  subgraph REG["语义回归与变异验证层"]
    T1["test-vendored-analyzers.py"]
    T2["verify-vendored-analyzers.py"]
  end
  subgraph SRC["两份真实源码树"]
    VENDOR["vendor/fsoft-codewiki（修复后）"]
    UPSTREAM[".probe-fsoft/src（上游快照）"]
  end
  subgraph PLUGIN["插件侧共享依赖"]
    SS["lib/engine/python/source_surface.py"]
    DOC["lib/engine/manifest.js doctor"]
    ENTRY["lib/engine/python/entry.py"]
  end

  SH --> LOCK
  SH --> VENV
  VENV --> P0
  VENV --> P1
  VENV --> P2
  VENV --> P3
  VENV --> P4
  VENV --> P5
  VENV --> T1
  VENV --> T2
  F1 --> F2
  F1 --> F3
  F1 --> F4
  P0 --> F1
  P0 --> ENTRY
  P1 --> SS
  P2 --> SS
  P1 --> VENDOR
  P1 --> UPSTREAM
  P2 --> VENDOR
  P2 --> UPSTREAM
  P3 --> VENDOR
  P3 --> UPSTREAM
  P4 --> VENDOR
  P5 --> VENDOR
  P5 --> UPSTREAM
  T1 --> VENDOR
  T1 --> UPSTREAM
  T2 --> T1
  T2 --> VENDOR
  DOC --> SH
```

与系统其他部分的衔接：

- **构建与打包**：`package.json` 的 `files` 只随包发布 `setup-env.sh`、`constraints.txt` 与 `locked-requirements.txt`；探针脚本、fixture 与 vendor 源码属于开发/验收资产，不进 npm 包。详见 构建、打包与配置。
- **运行时环境门禁**：`lib/engine/manifest.js` 的 `doctor` 在 `unhealthy` 时明确提示「先用 `tools/fsoft-engine/setup-env.sh` 修复环境」，并用 `probeEnvironment` 计算含上游 commit 的指纹写入 `engine-lock.json`。详见 引擎客户端生命周期与工作区快照。
- **源码面排除清单**：`probe-graph-patch.py` 与 `probe-graph-callsites.py` 复用 `lib/engine/python/source_surface.py` 的 `source_exclude_patterns(repo)`，保证探针分析的源码面与真实 `RepoAnalyzer` 一致。详见 [Python 引擎运行时——分析面](python-engine-runtime-analysis-surface.md)。
- **非 ASCII 路径进出子进程**：`probe-no-llm-graph.py` 的中文空格 fixture 覆盖 `lib/engine/python/entry.py::_popen_init_utf8` 所修补的子进程 UTF-8 兜底路径。详见 [Python 引擎运行时——协议、入口与阶段映射](python-engine-runtime-protocol-entry-and-stage-map.md)。

## 环境准备：`setup-env.sh`

上游 FSoft 的依赖树里 `openai` / `pydantic-ai-slim` / `pydantic` 的版本约束互相冲突，用 `pip install -r freeze.txt` 走正常解析必然 `ResolutionImpossible`。`locked-requirements.txt` 本身是一份**已解析完成的完整环境快照**，因此脚本不重解析，直接按快照落盘：

```bash
bash tools/fsoft-engine/setup-env.sh <目标目录> <FSoft 源码根> [python 可执行文件]
# 正常：装仓库内 vendor 的那份（含本仓修复）
bash tools/fsoft-engine/setup-env.sh ../.probe-fsoft/venv ../vendor/fsoft-codewiki
# 对照：装未修改的上游快照，只用于量「修复前」
bash tools/fsoft-engine/setup-env.sh /tmp/venv-upstream ../.probe-fsoft/src
```

执行阶段（任何一步非零立即因 `set -euo pipefail` 退出）：

| 阶段 | 动作 | 理由 |
| --- | --- | --- |
| 前置检查 | 校验 `$FSOFT_SRC/codewiki` 存在、`$HERE/locked-requirements.txt` 存在、打印 `$PY` 版本 | 早失败，避免建出半截环境 |
| venv | 若 `$TARGET` 不存在则 `$PY -m venv "$TARGET"`；自动识别 `bin/python` 或 `Scripts/python.exe` | 兼容 POSIX 与 Windows |
| step1 | `pip install --no-deps -c constraints.txt -r locked-requirements.txt` | 精确复制已验证环境，绕开必然的解析冲突；约束文件防止未钉死的间接依赖被升级跑偏 |
| step2 | `pip install --no-deps -e "$FSOFT_SRC"` | `pip freeze` 不含 editable 安装的 `codewiki` 本体，必须显式把引擎源码装进环境 |
| step3 | `pip check` | 反向验证 `--no-deps` 装出的环境依赖闭合 |
| step3.5 | `tree_sitter_language_pack.download(["dart", "go", "javascript", "lean", "typescript", "vue", "zig"])` | pack 1.x 不把 grammar 打进 wheel，首次使用才下载；离线机器第一次编译含 `.vue`/`.go`/`.dart` 的仓库会在图阶段以 `GrammarUnavailableError` 失败，故一次下全使环境自包含 |
| step4 | import 冒烟：`codewiki`、`openai`、`pydantic`、`tree_sitter`、`litellm`、`tiktoken` | 保证关键模块可导入 |

脚本只在插件仓库**之外**建环境，不把 venv 提交进 git，也不触碰 DSH 进程自身的 Python。升级上游时须按 `vendor/fsoft-codewiki/FORK.md` 的流程复核 `locked-requirements.txt` 中补充的三条依赖（`coding-agent-wrapper`、`typer`、`shellingham`）并重建 venv。

## Fixture：`中文 空格 fixture`

路径 `tools/fsoft-engine/fixtures/中文 空格 fixture/` 刻意同时包含**中文字符与空格**，用来在开发机（尤其是 Windows）上暴露路径编码、引号与 subprocess 传参问题。四个文件构成一条最小可验证依赖链：

```mermaid
flowchart LR
  RUN["scripts/run.py main"] --> H["src/web/handler.py Handler"]
  H -->|"from core.engine import Engine, build_engine"| E["src/core/engine.py Engine"]
  TS["src/web/task.ts TaskQueue.push"] -->|"normalize(input)"| TS
```

- `src/core/engine.py`：`Engine` 持有 `name` 与 `_calls`，`run(payload)` 返回 `f"{name}:{payload}"`；`build_engine(name="default")` 供 web 层构造。
- `src/web/handler.py`：`Handler` 用 `sys.path.insert(0, parents[1])` 把 `src/` 放进搜索路径后 `from core.engine import Engine, build_engine`，`__init__` 构造 `build_engine("web")`，`handle(payload)` 转交 `self.engine.run(payload)`。它验证 Python 跨目录依赖边能否建出。
- `scripts/run.py`：`main(argv)` 调用 `Handler().handle(...)` 并打印结果，作为 artifact 类入口脚本验证 artifact 节点是否被采集。
- `src/web/task.ts`：`TaskInput`、`normalize`、`TaskQueue` 与 `TaskQueue.push` 验证 TS/JS 分析器在中文空格路径下也能产出节点。

## 阶段 1A 无 LLM 验收：`probe-no-llm-graph.py`

FSoft 的 `handle_analyze_repo` 走 tree-sitter 静态分析，是整条迁移里唯一完全无模型的一环。先把它跑通，才能在后续阶段把「模型链路」与「图/artifact 链路」的故障分开定位。

```bash
python tools/fsoft-engine/probe-no-llm-graph.py \
    --fsoft-src <FSoft 源码根，含 codewiki/ 包> \
    --fixture <被测小仓库> --out <工作目录>
```

默认 `--fixture` 即上面的 `中文 空格 fixture`，`--out` 默认 `tools/fsoft-engine/out-1a`。流程与判据：

```mermaid
flowchart TD
  A["校验 --fsoft-src/codewiki 与 --fixture 存在"] --> B["sys.path.insert(0, src_root)"]
  B --> C["SessionStore + handle_analyze_repo(fixture, out)"]
  C --> D{"R1: 非 error JSON，含 session_id / files"}
  D -->|否| X["输出 JSON 并返回 2"]
  D -->|是| E["R2: stats 组件数>0、叶子>0、语言含 python 与 typescript"]
  E --> F["R4: component_index.json / leaf_nodes.json / summary.json 存在且可解析"]
  F --> G["DependencyGraphBuilder(cfg).build_dependency_graph()"]
  G --> H["R3: 存在 core.engine -> web.handler 方向依赖（web 依赖 core）"]
  H --> I["R5: artifact 节点含 run.py"]
  I --> J["ok = 全部判据为真；返回 0 或 2"]
```

注意 `probe-no-llm-graph.py` 构造 `Config` 时 `use_gitignore=False` 且 `llm_*` 全为占位值（图构建不碰模型，填真值只会让误配置变得隐蔽）。异常情况输出 `traceback` 并返回 3。退出码：`0` 全过、`2` 有判据未过、`3` 环境问题。

## 图段正确性与性能探针族

这一族探针共享三条工程约定：

1. **两份源码必须跑在两个独立进程里**。`codewiki` 一旦进入 `sys.modules`，同一进程里改 `sys.path` 也不会换实现。早先图省事只在第二次采集前插插件目录，补丁层删除后两次 collect 实际是同一份源码，「0 差异」必然成立却什么都没验。现在每个探针通过 `--self-build` / `--self-collect` / `--self-run` 子进程模式各起一个解释器，并显式检查两份源码确实不同。
2. **源码面与真实入口一致**。组件级比对通过 `source_surface.source_exclude_patterns(repo)` 取排除清单（`.codewiki`、`vendor/`、`CodeWiki.md`、孤立 gitlink 等），而不是从 `entry.py` 导入——`entry.py` 在模块顶层劫持 `sys.stdout`，import 它会吞掉探针自己的 `print`。不传排除清单会让 `vendor/` 里的第三方源码被当成项目源码，本仓实测组件数从 595 膨胀到 2188，耗时与图结构都失真。
3. **防呆与诚实失败**。两份源码相同即报环境错误；截图/曲线量不到目标热点就报错而不是给出误导性的低指数；探针输出统一为 JSON，便于机器消费。

### `probe-graph-patch.py`：组件级等价与收益

对同一仓库分别用 `--baseline-src`（默认 `.probe-fsoft/src`）与 `--fsoft-src`（默认 `vendor/fsoft-codewiki`）各建一次依赖图，逐项比对并打印耗时。判据全部为真才算通过，否则退出码 2：

| 判据 | 内容 |
| --- | --- |
| C1 | 组件集合完全相同（数量 + 每个 id） |
| C2 | 每个组件的 `dependsOn` 集合完全相同 |
| C3 | 每个组件的 `component_type` / `relative_path` 完全相同 |
| C4 | 叶子节点集合完全相同 |
| C5 | 两份源码确实不同（关键分析器文件逐字节比较，防呆） |

此外对参与比对的字段计算顺序无关的内容指纹 `fingerprint`（SHA-256 前 16 位），并给出 `speedup = baseline.seconds / patched.seconds`。输出含 `checks`、`dep_mismatches`、`meta_mismatches`、`leaf_only_baseline`、`leaf_only_patched` 等现场，退出码 `0` 全过、`2` 判据未过、`3` 异常。

### `probe-graph-callsites.py`：调用点级比对

`probe-graph-patch.py` 的 C1–C4 只覆盖组件级 `dependsOn`。若某个 callee 被悄悄换成另一个、而两者归属同一组件，组件级比对看不出来——「类节点不在缓存键里」正是这种形态：`B.poke` 被解析成 `A.poke`，不报错、不改结构、不改边数。因此本探针下沉到 relationship 级，逐条比较 `(caller, callee, call_line)`。

实现方式是给 `DependencyParser._build_components_from_analysis` 套一层记录器，截获真实入口传入的 `call_graph_result["relationships"]`，因此仍是一次正常的 `build_dependency_graph`，只是把中间产物留了一份。比对 `components` 集合与 `edges` 集合，输出 `only_in_baseline` / `only_in_patched` 数量与 5 条样本。退出码 `0` 边集完全相同、`1` 有差异、`3` 环境问题或两份源码相同。

### `probe-graph-timing.py`：耗时归因

在任意仓库上单独测量 graph 段耗时，与 `probe-graph-patch.py` 的分工是「那个前后对比，这个量谁慢」。包装 `CallGraphAnalyzer._analyze_code_file` 实现 `--per-language`，按语言汇总解析耗时并列出 `--top`（默认 15）个最慢文件；注意该开关会带来每文件一次 `perf_counter` 的微秒级开销，量纯净全局耗时不要带它。输出 `engine_source`（`vendor` / `upstream`）、`seconds`、`components`、`leaf_nodes`、`by_language`、`slowest_files`、`parse_seconds_total`；退出码 `0` 成功、`3` 异常。

### `probe-graph-parallel.py`：并行收益测量

测逐文件分析在串行、线程池、进程池下的耗时与加速比（`--workers` 默认 `1,2,4,8`）。只测 JS/TS/Rust：`analyze_javascript_file_treesitter`、`analyze_typescript_file_treesitter`、`analyze_rust_file` 是纯函数，不读写分析器实例的跨文件状态；Python/Dart/Go/Lean 有 `_python_project_modules` / `_dart_directives` / `_go_visible` / `_reset_lean_state` 等跨文件状态，不在并行范围。文件集复用 `AnalysisService._analyze_structure` 与 `extract_code_files`，与真实构建一致。

**这是性能探针而非正确性探针**：`_parse_one` 把读文件与分析异常都吞成 0 条函数，以便跑完整个仓库；结果里的 `results_match` 只能说明两边解析出的函数数一致，不能作为产物正确的证据。正确性由 `probe-graph-patch.py` 与 `probe-graph-callsites.py` 负责。

### `probe-graph-scan-scaling.py`：14 种语言增长指数复现

复现 `docs/graph-scan-hotspots.md` 的实测数字：为每种语言合成「一个对象 + N 个调用点」的源码（`_js`、`_ts`、`_rust`、`_java`、`_kotlin`、`_csharp`、`_cpp`、`_scala`、`_ruby`、`_go`、`_dart`、`_zig`、`_php`、`_c`），按 `SIZES = (100, 400, 1600)` 跑公开入口，用 `log(t1600/t100)/log(16)` 反推增长指数 k。判读：`k <= 1.0` 线性；`k > 1.2` 超线性（存在按调用点重做的重复工作）。

`LANGS` 表把每种语言映射到 `(用例工厂, (模块名, 入口函数名), (分析器类名, 热点方法名) 或 None)`。第三项用于**热点命中防呆**：先包一层计数器跑一次 N=100 的用例，若热点方法调用次数为 0 就报错，而不是给一条与热点无关的浅曲线。Ruby 曾因此被误判：用实例变量 `@w` 时上游 `ruby.py` 只在 `receiver.type == "identifier"`（局部变量）时调 `_receiver_class`，热点 0 次命中、k≈1.18；改为局部变量 `w` 后 k≈1.86。Go/Dart/Zig/PHP/C 实测线性、无「按调用点重做」的热点方法，故第三项为 `None`，曲线量的是整份文件解析成本。

```bash
python tools/fsoft-engine/probe-graph-scan-scaling.py                 # 修复后（默认 vendor）
python tools/fsoft-engine/probe-graph-scan-scaling.py --fsoft-src .probe-fsoft/src  # 修复前
python tools/fsoft-engine/probe-graph-scan-scaling.py --lang rust --json
```

`--no-patch` 在指向 `vendor` 时会直接报错提醒改指 `.probe-fsoft/src`——修复已在源码里，不存在运行期补丁开关。跨语言、跨轮对比必须使用同一种用例构造与同一份源码，否则 k 没有可比性。退出码 `0` 全部跑完、`1` 有语言未量出来、`3` 环境问题。

## 语义回归与变异验证

### `test-vendored-analyzers.py`：以上游为参照的 14 条用例

运行期补丁层退役后，`test-graph-runtime.py` 的断言被一并删掉，但其中一半其实在测「优化后分析器的语义等价性」。本文件把这些语义拿回来，改成与上游快照**逐项比对产物**（组件 `(id, component_type)` 与调用关系 `(caller, callee, call_line)`）：

| 用例 | 验证的缓存键语义 |
| --- | --- |
| `java-field-init` | Java 字段初始化表达式不在任何方法内，类节点必须进缓存键（否则 `B.poke` 被换成 `A.poke`） |
| `scala-position` | 同方法内同名 `val` 声明前后的调用解析出不同类型，位置桶必须进缓存键 |
| `cpp-nested` | 嵌套块同名变量，须以最内层 block 为键，先命中内层 |
| `js-redeclared` | 同一 scope 重复声明的 LIFO 顺序，命中后出现/先出现的正确一方 |
| `ts-new-over-annotation` | `s: Store = new Fresh()` 中 `new` 表达式优先于类型标注 |
| `rust-struct` | 两个结构体同名字段 `inner`，缓存键须含 owner |
| `java-calls`、`kotlin-calls`、`csharp-calls`、`cpp-calls`、`scala-calls`、`ruby-calls`、`js-calls`、`ts-calls` | 各语言常规调用路径 |

为什么以上游为参照而不是写死期望值：上游快照是「未优化的同一个算法」，在它自身上跑出的产物就是正确答案；写死期望值要求先相信自己对每条用例产物的判断，而此前已有把 Ruby 误判为「线性、无此问题」的教训。双方在独立子进程中跑全部用例（Windows 上用 `mkdtemp` 而非 `mkstemp` 传文件，避免 fd 未关闭导致 `WinError 32`），父进程比对。缺产物或参照侧产物为空都判失败，防止「空真」通过。退出码 `0` 全部一致、`1` 有差异、`3` 环境问题。

### `verify-vendored-analyzers.py`：6 条定点变异

「断言全绿」不代表它有区分力——上一轮曾抓到四条恒真断言。本脚本对 `vendor/fsoft-codewiki/codewiki/src/be/dependency_analyzer/analyzers/` 做定点变异，跑 `test-vendored-analyzers.py --json`，期望**非零退出**；任何一条变异跑出绿色，脚本自己以非零码结束。`finally` 块保证无论中途成败都把源码逐字节还原。

| 变异 | 模拟的 bug |
| --- | --- |
| `java.py`：缓存键丢掉类节点 | 字段初始化表达式里 `B.poke` 静默换成 `A.poke` |
| `scala.py`：位置桶改固定 `0` | 同名声明前后调用复用错误答案 |
| `cpp.py`：改用最外层 `translation_unit` | 嵌套块同名变量丢失内层作用域 |
| `javascript.py`：去掉 `if name not in table:` 守卫 | 重复声明变成后写覆盖，解析到另一个类 |
| `typescript.py`：把 `new_expr` 置 `None` | 类型标注压过 `new` 表达式 |
| `rust.py`：`key = (owner, field_name)` 改为 `key = field_name` | 不同结构体的同名字段互相污染 |

退出码 `0` 每条变异都让测试变红、`1` 有变异仍全绿或锚点失效、`3` 分析器目录不存在。锚点漂移会明确报「锚点没找到，这条变异无效（源码已变）」，而不是静默跳过。

## 探针执行与双源码比对时序

```mermaid
sequenceDiagram
  participant U as 维护者 / 升级流程
  participant M as 探针主进程
  participant B as 子进程 baseline
  participant P as 子进程 patched
  participant S as source_surface.py
  participant V as vendor/fsoft-codewiki
  participant O as .probe-fsoft/src

  U->>M: 运行 probe-graph-patch.py / callsites.py / test-vendored-analyzers.py
  M->>M: 检查两份源码树均含 codewiki/
  M->>M: 比对关键分析器文件字节（防呆 C5）
  M->>S: source_exclude_patterns(repo)
  S-->>M: 排除清单
  M->>B: --self-build / --self-collect / --self-run + baseline_src
  B->>O: sys.path.insert(0, baseline_src)
  O-->>B: 组件、边或用例产物
  B-->>M: JSON 快照
  M->>P: --self-build / --self-collect / --self-run + fsoft_src
  P->>V: sys.path.insert(0, fsoft_src)
  V-->>P: 组件、边或用例产物
  P-->>M: JSON 快照
  M->>M: 比对集合 / 字段 / 指纹 / 耗时，输出 JSON 与退出码
  M-->>U: 0 通过，1/2 有差异，3 环境问题
```

## CLI 与退出码速查

| 命令 | 通过 | 差异 / 判据未过 | 环境 / 异常 |
| --- | --- | --- | --- |
| `setup-env.sh <目标目录> <FSoft 源码根> [python]` | 0（`pip check` 与 import 冒烟通过） | — | 非零即停 |
| `probe-no-llm-graph.py --fsoft-src ...` | 0（R1–R5 全过） | 2 | 3 |
| `probe-graph-patch.py --repo ...` | 0（C1–C5 全过） | 2 | 3 |
| `probe-graph-callsites.py <被测仓库>` | 0（组件与 relationship 集合一致） | 1 | 3 |
| `probe-graph-timing.py --fsoft-src ... --repo ...` | 0 | — | 3 |
| `probe-graph-parallel.py --fsoft-src ... --repo ...` | 0（仅性能数据） | — | 单项异常记入 `runs[].error` |
| `probe-graph-scan-scaling.py [--lang ...] [--json]` | 0 | 1（有语言未量出） | 3 |
| `test-vendored-analyzers.py [--json]` | 0（14 条用例一致） | 1 | 3 |
| `verify-vendored-analyzers.py [--fsoft-src ...]` | 0（6 条变异全部变红） | 1 | 3 |

## 与上游升级流程的关系

当同步上游 FSoft commit 时，验收顺序为：重建 venv（`setup-env.sh`）→ 无 LLM 图验收（`probe-no-llm-graph.py` R1–R5）→ 组件级等价（`probe-graph-patch.py` C1–C5）→ 调用点级等价（`probe-graph-callsites.py`）→ 语义回归（`test-vendored-analyzers.py` 与 `verify-vendored-analyzers.py`）→ 性能曲线（`probe-graph-scan-scaling.py`、`probe-graph-timing.py`）→ 真实编译全量 / committed stale / 无变化轮。所有探针都不调用模型，可以在提交前快速反复执行；`vendor/fsoft-codewiki/FORK.md` 记录了对应的魔改点与同步方法，运行时引擎链路则见 [Python 引擎运行时](python-engine-runtime.md) 与 LLM 与原生运行时桥。