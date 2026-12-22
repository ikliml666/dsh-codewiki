---
title: root_6：运行时搜索工具、更新裁决与 FSoft 引擎工具链
type: module
source_files:
  - lib/search/tools.js
  - lib/update-record.js
  - package.json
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
fsoft_page: root_6.md
---
# root_6：运行时搜索工具、更新裁决与 FSoft 引擎工具链

## 简介与职责

`root_6` 是一个**混合职责模块**，把三类彼此独立但都属于 `@ikliml666/dsh-codewiki` 插件外围的能力收敛在一起：

1. **运行时搜索/读取工具**（`lib/search/tools.js`）：向 DSH 宿主暴露 `codewiki_search` 与 `codewiki_read` 两个工具，负责索引新鲜度校验、已编译 wiki 检测（`lib/compiled-wiki.js` 的 `hasCompiledWiki`）与默认 `both` 语料、原生 grep 回退、引用（ref）生成、结果个性化与游标分页。
2. **更新裁决记录**（`lib/update-record.js`）：把一次编译的变更集、更新计划与逐篇结果收成可机读的版本化记录，判定 `done / partial / failed / cancelled` 终态，并明确回答「能不能推进编译基线」。
3. **FSoft 原生引擎工具链**（`tools/fsoft-engine/`）：独立于 DSH 的环境 provisioning、测试 fixture，以及一组用于验证依赖图性能修复正确性/收益、分析器语义等价性的探针与回归测试。

此外，`package.json` 定义了插件身份、依赖与打包清单，是整个模块的元数据入口。

> 本模块不重复描述搜索内核、引擎契约与 Python 引擎内部实现。相关内容请见 [root_5 搜索内核](root-5.md)、[root_2 引擎契约与桥接](root-2.md)、[root_4 Python 引擎](root-4.md) 与 [root 文章/契约/落地器](root.md)。

---

## 架构总览

```mermaid
flowchart TB
    subgraph R["插件运行时（由 index.js 装配）"]
        ST["lib/search/tools.js<br/>codewiki_search / codewiki_read"]
        UR["lib/update-record.js<br/>终态裁决 / 基线许可"]
    end
    subgraph T["FSoft 引擎工具链 tools/fsoft-engine"]
        ENV["setup-env.sh + fixtures"]
        PROBE["graph 探针（6 个脚本）"]
        TEST["分析器回归测试（2 个脚本）"]
    end
    PKG["package.json<br/>插件清单与入口"]

    ST -->|"索引 / 引用 / 排序 / 游标"| S5["root_5 搜索内核"]
    ST -->|"已编译 wiki 检测"| CW["lib/compiled-wiki.js"]
    ST -->|"工具注册"| IDX["index.js.md"]
    UR -->|"终态语义 / blocker 契约"| R2["root_2 契约与引擎"]
    ENV -->|"构造可信 venv"| R4["root_4 Python 引擎"]
    PROBE -->|"图正确性与性能读数"| R4
    TEST -->|"vendor 分析器语义等价"| R4
    PKG -->|"exports / bundle patch"| CP["cordis.patch.yml.md"]
```

三条主线之间**没有运行时代码依赖**：搜索工具是 DSH 会话期常驻能力，更新裁决服务于编译任务结算，工具链是离线开发/验收资产。把它们放在一起是基于「插件外围支撑」的归类，而非调用关系。

---

## 子模块概览

以下四个子模块页面完整覆盖本模块的全部代码与工具资产；点击链接查看各组件的详细职责、流程图与不变量。

| 子模块 | 覆盖文件 | 主题 | 文档 |
| --- | --- | --- | --- |
| 运行时工具 | `lib/search/tools.js`、`lib/compiled-wiki.js`、`lib/update-record.js` | 搜索/读取工具、已编译 wiki 检测、终态裁决 | [root_6_runtime_tools.md](root-6-runtime-tools.md) |
| 引擎环境 | `tools/fsoft-engine/setup-env.sh`、fixtures 仓库 | 隔离 venv、中文空格路径 fixture | root_6_engine_env.md |
| 图探针 | `probe-graph-*.py`、`probe-no-llm-graph.py` | 依赖图正确性、性能与调用点比对 | [root_6_graph_probes.md](root-6-graph-probes.md) |
| 分析器回归 | `test-vendored-analyzers.py`、`verify-vendored-analyzers.py` | vendor 分析器语义等价与变异验证 | [root_6_analyzer_tests.md](root-6-analyzer-tests.md) |

### 运行时工具（root_6_runtime_tools）

`lib/search/tools.js` 的 `createSearchTools()` 返回一个对象，包含 `search`（`codewiki_search`）、`read`（`codewiki_read`）、`recordObservation()` 与 `dispose()`。核心行为：

- **工作区解析**：`defaultWorkspaceOf(exec)` 从 `exec.agent.session.header.cwd` 取工作区，缺失即抛 `WORKSPACE_UNAVAILABLE`；搜索时结合 `resolveSearchScope()` 计算作用域，并用 `hasCompiledWiki(workspace)` 检测 `.codewiki/` 下可见 `.md` 文件，存在时 `corpus` 默认 `both`、否则默认 `code`。
- **模式分派**：`auto / exact / regex / symbol / references / semantic` 六类模式；`regex:` 前缀自动切到 regex；`semantic` 明确禁用。
- **原生 grep 回退**：远程 host、regex、短 exact、显式 path/文件作用域，或索引超时/截断/不覆盖 scope 时，走 `nativeSearch()` 调原始 grep 工具，返回 `source: native-grep` 的覆盖标记，绝不把部分结果当完整结果。
- **索引与结构**：`indexFor()` 按 `corpus` 缓存 `WorkspaceIndex` 并 reconcile；`structureFor()` 触发 `analyzeWorkspace()` 生成组件/调用图，且每个调用方只取消自己的等待，避免跨 agent 取消连坐。
- **个性化与引用**：`graphPersonalization` + `personalizeHits` 结合最近读取路径与查询串做图排序；`both` 语料下 wiki 通道使用 `WIKI_FUSION_WEIGHT` 使融合结果中 wiki 命中优先；`computeRef()` 基于文件哈希生成可供 `codewiki_read` 消费的 ref，`codewiki_read` 的 `output.render` 在 `ref` 入口回填 `file_path` / `offset` / `limit`。

`lib/update-record.js` 以纯函数为主：`isTerminalStage()` 判定终态集合；`judgeOutcome()` 把逐篇结果与计划收敛为 `outcome / blockers / canAdvanceBaseline / writtenCount / failedCount`；`buildUpdateRecord()` 组装可序列化记录；`saveUpdateRecord()` 落盘到 `temp/update-record.json`。详尽的 blocker 分类与基线语义见 [root_6_runtime_tools.md](root-6-runtime-tools.md)。

### 引擎环境（root_6_engine_env）

`tools/fsoft-engine/setup-env.sh` 在插件仓库**之外**构造可信的 Python venv：因上游依赖树约束互相冲突，脚本直接以 `--no-deps` 按冻结快照落盘，再用 `pip check` 与 import 冒烟兜底，并预下载 tree-sitter grammar。`fixtures/中文 空格 fixture/` 是一个刻意含中文与空格路径的小仓库，用于验证 artifact 采集、依赖边构建与 TS/JS 分析器在非 ASCII 路径下的行为。详见 root_6_engine_env.md。

### 图探针（root_6_graph_probes）

六个脚本在不消耗模型的前提下验证依赖图：

- `probe-graph-patch.py`：同一仓库在「修复前 / 修复后」两份源码上各跑一次图构建，用 C1–C5 判据（组件集合、依赖、元数据、叶子、源码确不同）做前后对比并给出加速比。
- `probe-graph-callsites.py`：下沉到 relationship 级，逐条比对 `(caller, callee, call_line)`，捕获组件级看不出的 callee 偷换。
- `probe-graph-parallel.py`：量 JS/TS/Rust 逐文件分析在进程/线程/串行下的收益（纯性能探针，非正确性探针）。
- `probe-graph-scan-scaling.py`：按 14 种语言合成「一个对象 + N 调用点」源码，反推扫描增长指数 k，并先确认用例真的打到热点方法。
- `probe-graph-timing.py`：在真实仓库上单独测图段耗时，可按语言汇总最慢文件。
- `probe-no-llm-graph.py`：引擎侧阶段 1A 验收，用 R1–R5 判据验证无 LLM 的 `handle_analyze_repo` 在中文空格路径下跑通。

详见 [root_6_graph_probes.md](root-6-graph-probes.md)。这些脚本服务的是 [root_4 Python 引擎](root-4.md) 中的依赖图与源码表面逻辑。

### 分析器回归（root_6_analyzer_tests）

`test-vendored-analyzers.py` 以未优化的上游快照为参照，对 14 条最小用例逐项比对 vendor 分析器的组件与调用关系产物（尤其覆盖缓存键语义：Java 类节点、Scala 位置桶、C++ 最内层块、JS 重复声明 LIFO、TS new 表达式优先）。`verify-vendored-analyzers.py` 对 vendor 源码做 6 处定点变异，断言测试必然变红，从而证明这些断言有区分力。详见 [root_6_analyzer_tests.md](root-6-analyzer-tests.md)。

---

## 插件清单（package.json）

`package.json` 是插件的身份与打包清单，关键事实：

- 包名 `@ikliml666/dsh-codewiki`，版本 `0.22.0`，`type: module`，主入口 `index.js`，导出 `.` 与 `./client`。
- 运行时依赖仅 `@deepseek-ai/schemastery` 与 `@vscode/ripgrep`；引擎侧 Python 依赖不在 npm 依赖树内，由 setup-env.sh 单独 provisioning。
- `engines` 要求 `node >= 24.9.0`、`dsh >= 0.2.0-rc.0`。
- `files` 明确把 `tools/fsoft-engine/setup-env.sh`、约束与锁文件纳入发布，但**不**把 fixture、探针脚本或 `bin/cw` 之外的工具脚本打进包——这些是开发/验收资产。
- `dsh.bundle.patch` 指向 `./cordis.patch.yml`，安装与配置方式见 [cordis.patch.yml.md](cordis-patch-yml.md)；客户端装配见 [client.js.md](client-js.md)。

---

## 与其他模块的关系

```mermaid
flowchart LR
    subgraph S["搜索链路"]
        TS["root_6 搜索工具"]
        SK["root_5 索引/引用/排序"]
        TS --> SK
    end
    subgraph C["编译链路"]
        UR["root_6 更新裁决"]
        CT["root_2 契约/引擎编排"]
        AP["root 落地器/文章"]
        UR --> CT --> AP
    end
    subgraph E["引擎工具链"]
        TL["root_6 探针与测试"]
        PY["root_3/root_4 Python 引擎"]
        TL --> PY
    end
    IDX["index.js.md 装配"] --> TS
    IDX --> UR
    IDX --> CT
```

- **搜索工具**是 [root_5](root-5.md) 搜索内核（`WorkspaceIndex`、`refs`、`rank`、`signals`、`cursor`、`analyzer`）的宿主侧封装；本页只谈工具层策略，不重复索引实现。
- **更新裁决**的终态集合 `TERMINAL` 同时被 [index.js.md](index-js.md) 的任务调度与 [root_2 引擎契约](root-2.md) 使用；三态语义与 blocker 归一化在两处保持一致。
- **引擎工具链**验证的是 [root_4](root-4.md) 中的依赖图/源码表面与 [root_3](root-3.md) 中的运行时控制；探针输出的 JSON 是开发期验收证据，不进入编译主流程。

---

## 设计不变量速查

- 搜索工具在索引不可信（超时/截断/不覆盖 scope）时必须**显式回退**并标记覆盖来源，禁止把部分结果伪装成完整结果。
- 终态语义：`done` 表示所有变化已消化；`partial` 有可交付成果但存在 blocker，**基线不得前移**；`failed` 无可用成果。
- 所有图探针都强制「两份源码跑在两个进程里」（`codewiki` 一旦进 `sys.modules`，同进程改 `sys.path` 不会换实现），并用防呆判据拒绝「同一份源码跑两遍」的假通过。
- 回归测试以上游快照为参照而非写死期望值，并用变异验证确保断言具有区分力。