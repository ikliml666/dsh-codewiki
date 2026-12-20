---
title: root_5 模块总览
type: module
source_files:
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
tags: []
generated_by: fsoft-native
fsoft_page: root_5.md
---
# root_5 模块总览

## 简介

`root_5` 是 dsh-codewiki 插件的**基础设施与质量保障层**，承担两类彼此独立但同样关键的工作：

1. **原生产物的采用裁决与运行时支撑**：在引擎把 `docs` 树交回之后、写进 `.codewiki/` 与 `CodeWiki.md` 之前，决定这批产物能否被 wiki 采用；同时提供工作区快照、git 路径解码、跨页链接扫描、TechDocs 站点回读、任务日志与作业持久化等一批被多个阶段共用的基础能力。
2. **代码与 wiki 搜索子系统**：基于 FSoft 分析器与本地 SQLite 索引，实现代码/维基内容的索引、多模式检索、图排序、分页游标、稳定引用与上下文信号。

本模块自身不直接暴露给 UI；它主要被 `index.js`（任务编排与面板）、`root` 模块（文章契约、变更集、落地计划、引擎客户端）以及 `root_2`/`root_3` 模块（契约校验、LLM 桥接、原生运行控制）调用。模块版本标识见 `package.json`（当前包版本 `0.21.0`）与 `cordis.patch.yml`（插件 id `codewiki` 的装载与配置）。

## 文件组成与职责

| 文件 | 核心组件 | 归属子模块 |
| --- | --- | --- |
| `lib/engine/quality-gate.js` | `gateNativeOutput`、`toQualityIssues`、`readCommittedBaseline`、`assessBaseline`、`renderArticle` 等 | [root_5_quality_gate](root-5-quality-gate.md) |
| `lib/engine/techdocs.js` | `captureSite` | [root_5_quality_gate](root-5-quality-gate.md) |
| `lib/engine/wiki-links.js` | `isExternalTarget`、`scanPageLinks` | [root_5_quality_gate](root-5-quality-gate.md) |
| `lib/engine/workspace-snapshot.js` | `createWorkspaceSnapshot`、`shortSha`、`snapshotExists` | [root_5_runtime_support](root-5-runtime-support.md) |
| `lib/git-paths.js` | `decodeGitPath`、`toPosix`、`withQuotepathOff` | [root_5_runtime_support](root-5-runtime-support.md) |
| `lib/job-logs.js` | `appendLog`、`readLogTail` | [root_5_runtime_support](root-5-runtime-support.md) |
| `lib/job-store.js` | `normKey`、`createJobsStore`、`planNativeReplay` 等 | [root_5_runtime_support](root-5-runtime-support.md) |
| `lib/search/analyzer.js` | `analyzeWorkspace` | [root_5_search](root-5-search.md) |
| `lib/search/cursor.js` | `cursorPage` | [root_5_search](root-5-search.md) |
| `lib/search/rank.js` | `graphPersonalization` | [root_5_search](root-5-search.md) |
| `lib/search/refs.js` | `encodeSearchRef` | [root_5_search](root-5-search.md) |
| `lib/search/signals.js` | `createContextSignals` | [root_5_search](root-5-search.md) |
| `lib/search/store.js` | `WorkspaceIndex` | [root_5_search](root-5-search.md) |

## 架构概览

```mermaid
flowchart TB
    subgraph UI["UI 与编排层"]
        IDX["index.js<br/>任务编排 / 面板"]
    end
    subgraph OTHER["相关模块"]
        RP["root<br/>契约 / 落地计划"]
        R2["root_2<br/>校验 / 桥接"]
        R3["root_3<br/>运行控制"]
    end
    subgraph M5["root_5 基础设施与质量保障层"]
        QG["质量门<br/>quality-gate.js"]
        TD["TechDocs 回读<br/>techdocs.js"]
        WL["链接扫描<br/>wiki-links.js"]
        WS["工作区快照<br/>workspace-snapshot.js"]
        GP["git 路径<br/>git-paths.js"]
        JL["任务日志<br/>job-logs.js"]
        JS["作业持久化<br/>job-store.js"]
        SE["搜索子系统<br/>search/*"]
    end
    IDX --> QG
    IDX --> WS
    IDX --> JL
    IDX --> JS
    IDX --> SE
    RP --> QG
    R2 --> QG
    R3 --> WS
    QG --> WL
    QG --> GP
    QG --> TD
    SE --> WS
    SE --> GP
```

三个子模块的详细设计分别见：

- [root_5_quality_gate](root-5-quality-gate.md)：采用门的三分类裁决、文章渲染与链接重写、TechDocs 回读。
- [root_5_runtime_support](root-5-runtime-support.md)：工作区快照、git 路径归一化、任务日志与跨实例作业持久化。
- [root_5_search](root-5-search.md)：分析器、索引存储、排序、分页、引用与上下文信号。

## 子模块功能概览

### 质量门与采用裁决（root_5_quality_gate）

以 `gateNativeOutput` 为总入口，把三类判定合成为机读裁决：产物自洽（复用 `output.js` 的 `validateOutput`）、目标格式契约（渲染成 wiki 文章后走 `inspectArticle`）、基线可推进性（`assessBaseline` 校验 commit 与 `.codewiki/_meta.yaml`）。问题按 `defect` / `degradation` / `stale` 分开，终态严格遵循「三类皆空才是 done」。`renderArticle` 在不动正文措辞的前提下合成 frontmatter 并重写跨页链接，`scanPageLinks` / `isExternalTarget` 为链接判定提供唯一规则，`captureSite` 把仓库外的 TechDocs 站点读成写集项。详见 [root_5_quality_gate](root-5-quality-gate.md)。

```mermaid
flowchart LR
    A["docs 树"] --> B["validateOutput<br/>产物自洽"]
    B --> C["renderArticle<br/>frontmatter + 链接重写"]
    C --> D["inspectArticle<br/>格式契约"]
    D --> E["assessBaseline<br/>基线裁决"]
    E --> F{"三类问题皆空?"}
    F -->|是| G["done<br/>baselineEligible"]
    F -->|否| H["partial / failed"]
```

### 运行时支撑（root_5_runtime_support）

`createWorkspaceSnapshot` 用独立 `GIT_INDEX_FILE` 把未提交的四路改动合成一个不挂 ref 的临时 commit，让只认 committed diff 的引擎能正确记账；`decodeGitPath` / `toPosix` 统一 git 的八进制转义路径与平台分隔符；`appendLog` 把引擎事件以 NDJSON 落到仓库外，保证进程退出后仍可追查；`job-store` 的 `createJobsStore` 以原子写、跨进程锁、损坏检测和重放裁决保障多实例共享 `jobs.json` 时的现场一致。详见 [root_5_runtime_support](root-5-runtime-support.md)。

```mermaid
flowchart LR
    A["工作区四路改动"] --> B["createWorkspaceSnapshot"]
    B --> C["临时 commit<br/>不挂 ref"]
    C --> D["引擎 metadata<br/>commit_id"]
    E["jobs.json"] --> F["createJobsStore<br/>原子写 / tick 锁"]
    F --> G["幂等 / 所有权 / 重放"]
    H["引擎事件"] --> I["appendLog<br/>仓库外 NDJSON"]
```

### 搜索子系统（root_5_search）

`analyzeWorkspace` 调用 `search_index.py` 产出组件与调用图；`WorkspaceIndex` 将其与文件内容一起存入 SQLite（FTS5 trigram + unicode61），提供 symbol / reference / exact / lexical 四种检索；`graphPersonalization` 基于调用图做个性化排序，`rrfFuse` 融合多路结果；`cursorPage` 提供带查询签名与修订号校验的稳定分页；`encodeSearchRef` / `resolveSearchRef` 用内容 hash 保证打开引用时文件未变；`createContextSignals` 用 WeakMap 记录按 agent 隔离的最近访问路径。详见 [root_5_search](root-5-search.md)。

```mermaid
flowchart LR
    A["analyzeWorkspace<br/>search_index.py"] --> B["WorkspaceIndex<br/>SQLite + FTS5"]
    B --> C["symbol / reference<br/>exact / lexical"]
    C --> D["rrfFuse +<br/>graphPersonalization"]
    D --> E["cursorPage<br/>稳定分页"]
    E --> F["encodeSearchRef<br/>内容 hash 校验"]
    G["createContextSignals"] --> D
```

## 与其他模块的协作关系

- **root（契约与落地计划）**：质量门复用 `root` 的 `article-contract.js`（`inspectArticle`、`parseFrontmatter`、`stripCode`）与 `article-repair.js`（`repairFences`），并依赖 `output.js` 的 `validateOutput`、`pageAliases` 与 `mapping.js` 的 `WIKI_ENTRY`、`WIKI_META_REL`；`toQualityIssues` 的输出喂给 `update-record` 的 `judgeOutcome`。相关文档见 [root.md](root.md)。
- **root_2（校验与桥接）**：`toContractBlockers` 把质量门 blocker 翻成 `contract.js` 的 `BLOCKER_KINDS`，供契约层统一上报。相关文档见 [root_2.md](root-2.md)。
- **root_3（运行控制）**：`workspace-snapshot` 与 `search/analyzer` 都依赖 `process-tree.js` 的 `terminateProcessTree` 做进程树终止；工作区快照与 `native-run` 的「1.9 段」快照消费约定对齐。相关文档见 [root_3.md](root-3.md)。
- **root_6（工具与更新记录）**：`toQualityIssues` 的结果进入阶段 4 的 `update-record`；`native-state` 的 `unconsumed` 记账与工作区快照共同支撑脏工作区下的增量连续性。相关文档见 [root_6.md](root-6.md)。
- **index.js / client.js**：任务编排入口与面板分别消费作业持久化、日志与搜索能力；配置默认值见 `package.json` 与 `cordis.patch.yml`。相关文档见 [index.js.md](index-js.md) 与 [client.js.md](client-js.md)。

## 设计要点

- **分类而非一刀切**：质量门把产品缺陷、能力降级、wiki 陈旧分开，使运维能准确定位「谁该修、修什么」，同时不放宽闸门。
- **唯一实现原则**：链接扫描规则、路径归一化、JSON 解析与作业读写都收敛到单一模块，避免多处实现分叉导致判定不一致。
- **观测可持久化**：日志写到仓库外避免脏工作区；作业状态原子写并在损坏时 fail-closed，防止同一仓库被重复执行。
- **可追溯性**：搜索引用带内容 hash、文章 frontmatter 带 `fsoft_page`，任何落地结果与源产物都能逐字复核。

上述要点的具体实现与边界条件见各子模块文档：[root_5_quality_gate](root-5-quality-gate.md)、[root_5_runtime_support](root-5-runtime-support.md)、[root_5_search](root-5-search.md)。
