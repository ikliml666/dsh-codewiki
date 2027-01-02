---
title: engine_5 模块总览：工作区检索、质量门与运行时底座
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
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md
---
# engine_5 模块总览：工作区检索、质量门与运行时底座

## 模块定位与目的

`engine_5` 是插件 `@ikliml666/dsh-codewiki` 中围绕**本地检索、产物质量门与作业运行时底座**的一组核心组件，它处在「引擎把结果交回来」与「结果落进 `.codewiki/` 并提交」之间，同时为 `codewiki_search` / `codewiki_read` 工具链提供索引、排序与可验证的读取引用。整体可划分为四个彼此独立、边界清晰的分片：

| 分片 | 文档 | 核心职责 |
| --- | --- | --- |
| `engine_5_job_state` | [engine_5_job_state.md](engine-5-job-state.md) | 跨进程作业状态持久化（`lib/job-store.js`）、每任务 NDJSON 事件日志（`lib/job-logs.js`）、Git 路径解码与归一化唯一实现（`lib/git-paths.js`） |
| `engine_5_python_runtime` | [engine_5_python_runtime.md](engine-5-python-runtime.md) | Python 侧纯规则层：源码面排除清单（`source_surface.py`）、五段→九段进度映射（`stage_map.py`）、叶子归属补齐（`tree_coverage.py`）、独立检索分析进程入口（`search_index.py`） |
| `engine_5_quality_gate` | [engine_5_quality_gate.md](engine-5-quality-gate.md) | 原生产物采用门 `gateNativeOutput`（缺陷/降级/陈旧三类分级）、基线裁决、跨页链接重写、TechDocs 站点回读与工作区快照 commit 合成 |
| `engine_5_workspace_search` | [engine_5_workspace_search.md](engine-5-workspace-search.md) | 结构分析进程桥（`analyzer.js`）、图个性化与 RRF 融合（`rank.js`）、游标分页（`cursor.js`）、内容寻址引用（`refs.js`）、读取上下文信号（`signals.js`） |

四者共同体现三条设计取向：

- **唯一实现集中，并用测试保持两侧一致**：`toPosix` 是路径分隔符归一化的唯一定义，`scanPageLinks` 是跨页链接扫描的唯一定义，`ENGINE_STAGES` 与 Python 侧 `stage_map.py` 通过测试双向核对一致，避免两侧实现不一致造成难以察觉的偏差。
- **失败时保守处理（fail-closed），探测型能力失败时降级**：作业现场损坏时拒绝断言「无活动任务」，基线读不出来时拒绝判定基线已推进；而 gitlink 探测、树补挂、结构分析超时等观测与优化路径一律降级为空结果或回退路径，绝不因此打断编译。
- **写入仓库外、产物可复盘**：作业状态与 NDJSON 日志落在系统临时目录，TechDocs 站点与引擎 docs 树也在仓库外生成，再统一通过落地器进入写集，避免脏工作区与绕过回滚的第二次写入路径。

## 架构总览

```mermaid
flowchart TB
  subgraph Host["宿主编排层（Extension_UI,_Command_Controller,_and_Host_Integration）"]
    SVC["index.js<br/>createJobService / tick / tickNative"]
    TOOLS["lib/search/tools.js<br/>codewiki_search / codewiki_read"]
    STORE["lib/search/store.js<br/>WorkspaceIndex（SQLite FTS5）"]
  end

  subgraph JobState["engine_5_job_state"]
    JS["job-store.js<br/>createJobsStore / planNativeReplay / mergeJobLists"]
    JL["job-logs.js<br/>appendLog / readLogTail / logStats"]
    GP["git-paths.js<br/>decodeGitPath / toPosix / withQuotepathOff"]
  end

  subgraph PyRuntime["engine_5_python_runtime"]
    SS["source_surface.py<br/>source_exclude_patterns"]
    SM["stage_map.py<br/>map_stage / percent_of / articles_percent"]
    TC["tree_coverage.py<br/>adopt_unowned_files"]
    SI["search_index.py<br/>analyze（只输出检索 JSON）"]
  end

  subgraph Gate["engine_5_quality_gate"]
    QG["quality-gate.js<br/>gateNativeOutput / assessBaseline / renderArticle"]
    WL["wiki-links.js<br/>scanPageLinks"]
    TD["techdocs.js<br/>captureSite"]
    WS["workspace-snapshot.js<br/>createWorkspaceSnapshot"]
  end

  subgraph Search["engine_5_workspace_search"]
    AN["analyzer.js<br/>analyzeWorkspace"]
    RK["rank.js<br/>graphPersonalization / rrfFuse / personalizeHits"]
    CU["cursor.js<br/>cursorPage / requestedHitCount"]
    RF["refs.js<br/>refForCurrentFile / resolveSearchRef"]
    SG["signals.js<br/>createContextSignals"]
  end

  subgraph Downstream["下游消费"]
    APPLY["apply-plan.js<br/>applyNativeOutput"]
    REC["update-record.js / contract.js"]
  end

  SVC --> JS
  SVC --> JL
  SVC --> WS
  SVC --> TD
  SVC --> QG
  SVC --> SI
  JS --> GP
  QG --> GP
  QG --> WL
  QG -->|"GateReport"| APPLY
  QG --> REC
  TD -->|"extraFiles"| APPLY
  SI --> SS
  TC --> SS
  TOOLS --> AN
  TOOLS --> RK
  TOOLS --> CU
  TOOLS --> RF
  TOOLS --> SG
  TOOLS --> STORE
  AN --> SI
  AN --> STORE
  RF --> STORE
  SG -.-> RK
  SG -.-> CU
```

## 分片协作要点

- **作业底座向下支撑全链**：`createJobService` 通过 `job-store.js` 完成原子写入、跨实例 tick 锁、所有权/孤儿接管、`snapshotNativeRun` 与 `planNativeReplay` 重放裁决；`job-logs.js` 把事件流写入仓库外的 NDJSON，内存仅保留最近 40 条用于即时展示；`git-paths.js` 被 `change-set.js`、`apply-plan.js`、`quality-gate.js` 等多处消费，解决 `core.quotepath` 与分隔符两层落差。
- **质量门是产物的唯一判定点**：`gateNativeOutput` 复用上游 `validateOutput` / `inspectArticle`，按 `defect` / `degradation` / `stale` 三类分级输出 `GateReport`，再由 `toContractBlockers` / `toQualityIssues` 桥接到结果契约与更新记录；`baselineEligible` 与 `outcome === 'done'` 严格等价，`partial` 轮不推进基线。`wiki-links.js` 提供跨页链接的单一扫描规则，`workspace-snapshot.js` 用独立 index 合成不挂 ref 的临时 commit，使工作区脏改动也能进入 `commit_id` 记账。
- **Python 运行时提供共享规则与唯一的外部进程边界**：`source_surface.py` 独立于 `entry.py`（后者会劫持 stdout），因此可被检索分析入口安全导入；`stage_map.py` 把 FSoft 五段进度映射到契约九段，并把进度上限压在 90%；`tree_coverage.py` 为未入树的文件补挂归属；`search_index.py` 是唯一不进入 Wiki 生成管线的入口，只读源码并输出检索 JSON。
- **检索组件不注册工具、不持有索引**：它们只做分析进程桥接、排序融合、分页游标与内容寻址引用，由 `tools.js` 编排调用。`refs.js` 通过 `contentHash` 与工作区边界双重校验，保证过时行号不会被当作当前内容返回；分页游标以查询指纹与 `revision` 保护，索引或读取历史变化即令旧游标失效。

## 运行环境与约束

- Node `>=24.9.0`、`dsh >=0.2.0-rc.0 <0.5.0-0`；插件配置命名空间 `codewiki`，解释器由 `nativeEnginePython` / `DSH_CODEWIKI_PYTHON` 决定，写入位置与日志目录由 `DSH_CODEWIKI_JOBS_FILE`、`DSH_CODEWIKI_LOG_DIR` 决定。
- Python 侧全部运行在 `tools/fsoft-engine/setup-env.sh` 建立的独立 venv 中（冻结清单以 `--no-deps` 保存到文件、`pip check` 验证依赖闭合、预下载 tree-sitter grammar），详见 [fsoft-engine.md](fsoft-engine.md)。
- 上下游文档：[engine_apply_plan.md](engine-apply-plan.md)、[engine_change_tracking.md](engine-change-tracking.md)、[engine_article_governance.md](engine-article-governance.md)、[engine_2.md](engine-2.md)、[engine_4_engine.md](engine-4-engine.md)。

## 子模块文档索引

- [engine_5_job_state.md](engine-5-job-state.md) — 作业状态持久化、事件日志与 Git 路径归一化底座。
- [engine_5_python_runtime.md](engine-5-python-runtime.md) — Python 运行时规则层与独立检索分析入口。
- [engine_5_quality_gate.md](engine-5-quality-gate.md) — 原生产物采用门、基线裁决、链接重写、TechDocs 回读与工作区快照。
- [engine_5_workspace_search.md](engine-5-workspace-search.md) — 结构分析桥、排序融合、游标分页、搜索引用与上下文信号。