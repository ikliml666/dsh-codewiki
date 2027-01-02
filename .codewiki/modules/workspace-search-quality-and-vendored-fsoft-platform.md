---
title: Workspace_Search,_Quality,_and_Vendored_FSoft_Platform 模块总览
type: module
source_files:
  - lib/engine/python/search_index.py
  - lib/engine/python/source_surface.py
  - lib/engine/python/stage_map.py
  - lib/engine/python/tree_coverage.py
  - lib/engine/quality-gate.js
  - lib/engine/techdocs.js
  - lib/engine/wiki-links.js
  - lib/engine/workspace-snapshot.js
  - lib/git-paths.js
  - lib/job-logs.js
  - lib/job-store.js
  - lib/search/analyzer.js
  - lib/search/cursor.js
  - lib/search/rank.js
  - lib/search/refs.js
  - lib/search/signals.js
  - lib/search/store.js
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
fsoft_page: Workspace_Search,_Quality,_and_Vendored_FSoft_Platform.md
---
# Workspace_Search,_Quality,_and_Vendored_FSoft_Platform 模块总览

## 模块定位与目的

`Workspace_Search,_Quality,_and_Vendored_FSoft_Platform` 是 `@ikliml666/dsh-codewiki` 插件中承上启下的一组模块，它同时覆盖**「结果如何被判定可信」**与**「结果如何被检索消费」**两条链路。它处在「引擎把分析结果交回来」与「结果落进 `.codewiki/` 并提交」之间，并由两个互补的分片构成：

| 分片 | 关注点 | 文档 |
| --- | --- | --- |
| `engine_5` | 运行期底座：跨进程作业状态与事件日志、Git 路径归一化、Python 侧纯规则层、原生产物采用门（质量门）、工作区结构与检索排序组件 | [engine_5.md](engine-5.md) |
| `fsoft-engine` | FSoft 原生 Python 引擎的支撑设施：仓库外闭合 venv 环境、vendored 回归与变异验证、依赖图探针套件、更新记录与打包清单、SQLite/FTS5 本地检索索引与 `codewiki_search` / `codewiki_read` 工具 | [fsoft-engine.md](fsoft-engine.md) |

两条主线共享同一份可信的引擎来源：`vendor/fsoft-codewiki`（含性能修复的源码）与逐字节一致的上游快照 `.probe-fsoft/src`，并由 `tools/fsoft-engine/setup-env.sh` 构造的可复现 venv 承载。整体体现了四条设计取向：

- **环境不靠猜**：依赖快照以 `--no-deps -c constraints.txt -r locked-requirements.txt` 精确复制，再用 `pip check` 反向验证闭合，环境不闭合时以 `engine-deps` 显式失败，不做解释器启发式搜索。
- **结果不虚报**：更新记录只把「所有变化已消化」判为 `done`，存在失败、缺页、未归属变更或质量问题时降级为 `partial` / `failed` 且不推进基线；检索侧也绝不把过时或截断的索引结果伪装为完整结果。
- **优化不换语义**：性能改动必须同时通过行为回归（14 条用例）与定点变异验证（6 条变异必须变红），并由双源码树的等价性探针兜底。
- **失败时保守（fail-closed），观测路径降级**：作业现场损坏时拒绝断言「无活动任务」，基线读不出来时拒绝判定基线已推进；而 gitlink 探测、树补挂、结构分析超时等优化路径一律降级为空结果或回退路径。

## 架构总览

```mermaid
flowchart TB
  subgraph Host["宿主编排层（Extension_UI,_Command_Controller,_and_Host_Integration）"]
    SVC["index.js: createJobService / tickNative"]
    TOOLS["lib/search/tools.js: codewiki_search / codewiki_read"]
    STORE["lib/search/store.js: WorkspaceIndex"]
  end

  subgraph E5["engine_5 检索、质量门与运行时底座"]
    JOB["job-store.js / job-logs.js / git-paths.js"]
    PYRUN["source_surface.py / stage_map.py / tree_coverage.py / search_index.py"]
    GATE["quality-gate.js / wiki-links.js / techdocs.js / workspace-snapshot.js"]
    WSRCH["analyzer.js / rank.js / cursor.js / refs.js / signals.js"]
  end

  subgraph FS["fsoft-engine 环境可信度、语义等价与检索"]
    ENV["setup-env.sh + locked-requirements.txt: 仓库外闭合 venv"]
    REG["vendored 回归 14 条 + 定点变异 6 条"]
    PROBE["graph 探针: 等价性 C1-C5 与扫描增长指数 k"]
    SEARCH["WorkspaceIndex 多模式检索 + 内容哈希引用协议"]
  end

  subgraph SRC["双源码树"]
    VENDOR["vendor/fsoft-codewiki"]
    BASE[".probe-fsoft/src 上游参照"]
  end

  subgraph Down["下游消费"]
    APPLY["apply-plan.js: applyNativeOutput"]
    REC["update-record.js / contract.js"]
    PIPE["CodeWiki 编译流水线"]
  end

  SVC --> JOB
  SVC --> GATE
  SVC --> PYRUN
  GATE -->|"GateReport"| APPLY
  GATE --> REC
  PYRUN -->|"analyze 输出检索 JSON"| WSRCH
  WSRCH --> TOOLS
  TOOLS --> STORE
  ENV -->|"仓库外 venv + 7 种 grammar"| VENDOR
  ENV --> BASE
  VENDOR --> REG
  BASE --> REG
  REG -->|"阶段 1A 语义基线"| PROBE
  VENDOR --> PROBE
  VENDOR -->|"结构产物 components / calls"| SEARCH
  SEARCH --> STORE
  VENDOR --> PIPE
```

### 分片内部结构

```mermaid
flowchart LR
  subgraph A["engine_5"]
    A1["engine_5_job_state"] --> A2["engine_5_quality_gate"]
    A3["engine_5_python_runtime"] --> A4["engine_5_workspace_search"]
  end

  subgraph B["fsoft-engine"]
    B1["vendored_regression"] --> B2["graph_probes"]
    B3["update_record_and_packaging"]
    B4["search"]
  end

  A4 -->|"同一套结构产物与引用协议"| B4
```

## 两大分片的协作要点

- **质量门是产物的唯一判定点**：`gateNativeOutput` 复用上游 `validateOutput` / `inspectArticle`，按 `defect` / `degradation` / `stale` 三类分级输出 `GateReport`，再桥接到结果契约与更新记录；`baselineEligible` 与 `outcome === 'done'` 严格等价，`partial` 轮不推进基线。`wiki-links.js` 提供跨页链接的单一扫描规则，`workspace-snapshot.js` 用独立 index 合成不挂 ref 的临时 commit，使工作区脏改动也能进入 `commit_id` 记账。
- **作业底座向下支撑全链**：`job-store.js` 负责原子写入、跨实例 tick 锁、所有权/孤儿接管与 `planNativeReplay` 重放裁决；`job-logs.js` 把事件流写入仓库外的 NDJSON 日志；`git-paths.js` 的 `toPosix` 是路径分隔符归一化的唯一定义，被变更集、落地器与质量门多处消费。
- **Python 运行时是唯一的外部进程边界**：`source_surface.py` 独立于会劫持 stdout 的 `entry.py`，可被检索分析入口安全导入；`stage_map.py` 把 FSoft 五段进度映射到契约九段，并把进度上限压在 90%；`search_index.py` 不进入 Wiki 生成管线，只读源码并输出检索 JSON。
- **检索组件不注册工具、不持有索引**：`analyzer.js`、`rank.js`（图个性化与 RRF 融合）、`cursor.js`（查询指纹 + `revision` 保护的游标分页）、`refs.js`（`contentHash` 与工作区边界双重校验）、`signals.js` 只提供能力，由 `lib/search/tools.js` 编排调用；索引本身由 `WorkspaceIndex` 按「工作区 + 语料」隔离维护，超时、截断、范围未覆盖、短查询或 regex 时回退原生 `grep` 并显式标注 `indexStatus` 与 `coverage`。
- **验证闭环由三层构成**：闭合 venv → 无模型依赖图链路验收 → 行为回归与定点变异 → 组件级/调用点级等价性探针 → 扫描增长指数 `k`、耗时归因与并行可行性探针，最终把优化方向收敛到「按语义确定缓存键、消除按调用点重复计算」。

## 核心组件文档

- [engine_5.md](engine-5.md) — `engine_5` 总览：作业状态与日志底座、Python 运行时规则层、原生产物采用门、工作区检索与排序封装的完整协作说明。
- [fsoft-engine.md](fsoft-engine.md) — `fsoft-engine` 总览：闭合 venv 与依赖冻结快照、vendored 回归与变异验证、图探针套件、更新记录与终态裁决、本地工作区搜索与引用读取。

### 延伸阅读

- `engine_5` 内部四个分片：`engine_5_job_state`、`engine_5_python_runtime`、`engine_5_quality_gate`、`engine_5_workspace_search`，详见 [engine_5.md](engine-5.md) 的子模块文档索引。
- `fsoft-engine` 内部四个分片：`fsoft-engine_vendored_regression`、`fsoft-engine_graph_probes`、`fsoft-engine_update_record_and_packaging`、`fsoft-engine_search`，详见 [fsoft-engine.md](fsoft-engine.md) 的子模块文档索引。
- 上下游模块：`CodeWiki_Generation_Engine_Pipeline` 中的变更追踪、产物治理与落地器组件。

## 运行环境与约束

- Node `>=24.9.0`、`dsh >=0.2.0-rc.0 <0.5.0-0`；插件配置命名空间 `codewiki`，解释器由 `nativeEnginePython` / `DSH_CODEWIKI_PYTHON` 决定，作业文件与日志目录由 `DSH_CODEWIKI_JOBS_FILE`、`DSH_CODEWIKI_LOG_DIR` 决定。
- Python 侧全部运行在 `tools/fsoft-engine/setup-env.sh` 建立的仓库外 venv 中，预下载 7 种 tree-sitter grammar 并做 import 冒烟；所有 Python 脚本遵循「JSON 输出到 `stdout` + 退出码表达结论」的约定，不调用模型、不需要 API Key。
- 进程隔离：`codewiki` 一旦导入就缓存进 `sys.modules`，因此双源码树对比一律通过独立子进程（`--self-build`、`--self-collect`、`--self-run`）执行单次采集，再由父进程汇总判定。
- 分发边界：`package.json` 的 `files` 白名单只随包发布 `setup-env.sh` 与两份冻结依赖清单；`tools/fsoft-engine/` 下的探针、fixture 与回归脚本属于仓库内验证资产，不随 npm 包发布。