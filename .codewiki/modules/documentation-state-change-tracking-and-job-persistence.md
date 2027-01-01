---
title: 文档状态、变更跟踪与作业持久化
type: module
source_files:
  - lib/article-contract.js
  - lib/article-repair.js
  - lib/auto-update-guard.js
  - lib/change-set.js
  - lib/compiled-wiki.js
  - lib/git-paths.js
  - lib/job-logs.js
  - lib/job-store.js
  - lib/update-record.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_production_workflow/Documentation_state,_change_tracking,_and_job_persistence.md
---
# 文档状态、变更跟踪与作业持久化

## 模块定位与目的

本模块是 `@ikliml666/dsh-codewiki`（见 [构建、打包与配置](build-packaging-and-configuration.md) 中的 `package.json`）的**状态与一致性底座**。它不驱动引擎、不渲染文章，而是为整条文档生产流水线提供「什么变了、什么才算合格、作业现场是否可信、本轮能否推进编译基线」这四个问题的 authoritative 答案：

1. **变更采集与路径归一**：把 committed / staged / unstaged / untracked 四路 Git 改动合成规范化、可序列化的 `ChangeSet`，并铲平 `core.quotepath` 八进制转义与 Windows 反斜杠差异。
2. **文章契约与存量修复**：以纯函数判定一篇 Wiki 文章是否达到最低结构门槛，并对「格式坏了但内容还在」的存量页先修后删。
3. **作业持久化与跨实例协调**：`jobs.json` 原子读写、损坏检测与隔离、跨进程 tick 锁、所有权/心跳判定、原生通道重放快照，以及仓库外的 NDJSON 引擎事件黑匣子。
4. **终态裁决与调度防循环**：把 `ChangeSet`、计划与逐篇结果收成版本化更新记录，判定 `done / partial / failed / cancelled`，并用配置指纹与编译基线防止自动更新陷入「顽固 partial」死循环。

### 关键设计原则

| 原则 | 体现 |
| --- | --- |
| 纯函数优先 | `inspectArticle`、`repairArticle`、`collectChangeSet`、`judgeOutcome`、`evaluateAutoUpdatePause`、`planNativeReplay` 均不直接依赖文件系统或进程状态，可离线单测 |
| fail-closed | `loadForIdempotency` 只在 `ok` / `missing` 上给出 `safe: true`；损坏或不可读时拒绝断言「无活动任务」，避免同一仓库被重复提交 |
| 不污染工作区 | `jobs.json`、NDJSON 日志、原生通道 `update-record.json` 与原始产物全部落在仓库外；Git 变更分类显式忽略 `.codewiki/` 与 `CodeWiki.md` |
| 基线只在「全部变化已消化」时推进 | `partial` 与 `cancelled` 均不得推进 `_meta.yaml:last_compiled_commit`，下一轮仍能看到未消化变化 |
| 取消是终态 | 任何所有权接管、原生重放、终态合并都不得把 `cancelled` 复活 |

## 架构总览

```mermaid
flowchart TB
  subgraph Entry["入口与编排层（外部模块）"]
    EXT["Extension_entry_point_and_job_controls<br/>index.js::apply / cancel / list"]
    UI["Web_client_panel<br/>client.js"]
    ENG["Engine_orchestration_and_quality_control<br/>native-run / apply-plan / quality-gate"]
  end

  subgraph StateChange["变更采集与路径层"]
    GP["lib/git-paths.js<br/>decodeGitPath / toPosix / withQuotepathOff"]
    CS["lib/change-set.js<br/>collectChangeSet / parseNameStatus"]
    CW["lib/compiled-wiki.js<br/>hasCompiledWiki / isVisibleWikiPath"]
  end

  subgraph ArticleQuality["文章契约与修复层"]
    AC["lib/article-contract.js<br/>inspectArticle / parseFrontmatter"]
    AR["lib/article-repair.js<br/>repairArticle / repairFences"]
  end

  subgraph JobPersistence["作业持久化与日志层"]
    JS["lib/job-store.js<br/>createJobsStore / planForeignJob / planNativeReplay"]
    JL["lib/job-logs.js<br/>appendLog / readLogTail / logStats"]
  end

  subgraph Outcome["终态裁决与调度守卫层"]
    UR["lib/update-record.js<br/>judgeOutcome / buildUpdateRecord"]
    AG["lib/auto-update-guard.js<br/>evaluateAutoUpdatePause / configFingerprintOf"]
  end

  subgraph Disk["仓库外持久化现场"]
    JOBS["jobs.json + .lock + .corrupt 隔离标记"]
    NDJSON["NDJSON 引擎事件日志"]
    RECORD["临时记账目录 update-record.json"]
  end

  EXT --> CS
  EXT --> JS
  UI --> JL
  UI --> JS
  CS --> GP
  CS --> CW
  ENG --> AC
  ENG --> AR
  ENG --> JL
  JS --> JOBS
  JL --> NDJSON
  UR --> RECORD
  AG --> JS
  EXT --> UR
  EXT --> AG
```

### 子模块划分

本模块按职责拆为四个子模块，各子模块的组件清单、函数契约与边界条件详见对应文档：

- [文章契约闸门与存量修复](documentation-state-change-tracking-and-job-persistence-article-contract-and-repair.md)
- [变更采集、编译 Wiki 判定与 Git 路径归一](documentation-state-change-tracking-and-job-persistence-change-tracking-and-git-paths.md)
- [作业持久化、跨实例协调与引擎日志](documentation-state-change-tracking-and-job-persistence-job-persistence-and-logs.md)
- [更新记录、终态裁决与自动更新守卫](documentation-state-change-tracking-and-job-persistence-update-record-and-guard.md)

### 子模块与核心组件速查

| 子模块文档 | 代码文件 | 核心入口与关键符号 |
| --- | --- | --- |
| [文章契约闸门与存量修复](documentation-state-change-tracking-and-job-persistence-article-contract-and-repair.md) | `lib/article-contract.js`、`lib/article-repair.js` | `inspectArticle`、`parseFrontmatter`、`NATIVE_ARTICLE_OPTS`、`SEVERITY`、`stripCode`；`repairArticle`、`repairFences`、`assemble` |
| [变更采集、编译 Wiki 判定与 Git 路径归一](documentation-state-change-tracking-and-job-persistence-change-tracking-and-git-paths.md) | `lib/change-set.js`、`lib/compiled-wiki.js`、`lib/git-paths.js` | `collectChangeSet`、`parseNameStatus`、`isWikiProduct`、`CHANGE_SET_VERSION`；`hasCompiledWiki`、`isVisibleWikiPath`；`decodeGitPath`、`decodeGitPaths`、`toPosix`、`withQuotepathOff` |
| [作业持久化、跨实例协调与引擎日志](documentation-state-change-tracking-and-job-persistence-job-persistence-and-logs.md) | `lib/job-store.js`、`lib/job-logs.js` | `createJobsStore`、`loadForIdempotency`、`normKey`、`serializeJobs`、`planForeignJob`、`findActiveJob`、`mergeJobLists`、`snapshotNativeRun`、`planNativeReplay`；`appendLog`、`readLogTail`、`logStats` |
| [更新记录、终态裁决与自动更新守卫](documentation-state-change-tracking-and-job-persistence-update-record-and-guard.md) | `lib/update-record.js`、`lib/auto-update-guard.js` | `judgeOutcome`、`buildUpdateRecord`、`saveUpdateRecord`、`isTerminalStage`、`describeOutcome`；`evaluateAutoUpdatePause`、`configFingerprintOf`、`DEFAULT_PARTIAL_PAUSE_STREAK` |

## 核心数据流：一次编译的状态闭环

```mermaid
sequenceDiagram
  participant Trigger as 入口（工具/面板/自动调度）
  participant Guard as auto-update-guard.js
  participant Change as change-set.js + git-paths.js
  participant Job as job-store.js（jobs.json）
  participant Engine as 引擎编排层
  participant Article as article-contract.js / article-repair.js
  participant Log as job-logs.js
  participant Record as update-record.js

  Trigger->>Guard: evaluateAutoUpdatePause(jobs, curBaseCommit, configFp)
  Guard-->>Trigger: paused / streak / reason
  Trigger->>Change: collectChangeSet(cwd, last_compiled_commit)
  Change-->>Trigger: ChangeSet（四路改动 + fallback）
  Trigger->>Job: loadForIdempotency() → findActiveJob()
  Job-->>Trigger: safe 判定 + 活动任务（幂等）
  Trigger->>Job: save(jobs)（原子写 + tick 锁）
  Trigger->>Engine: 启动原生通道（传入 changeSet + snapshotNativeRun）
  Engine->>Article: inspectArticle / repairArticle（落盘闸门）
  Engine->>Log: appendLog(jobId, entry)（NDJSON 黑匣子）
  Engine-->>Trigger: EngineResult（gate / apply / usage / blockers）
  Trigger->>Record: judgeOutcome + buildUpdateRecord
  Record-->>Trigger: outcome、blockers、canAdvanceBaseline
  Trigger->>Job: finishJob + flush（终态落盘）
```

### 关键不变量与决策点

```mermaid
flowchart LR
  A["读取 jobs.json"] --> B{"state ∈ ok / missing?"}
  B -- "否（corrupt / unreadable）" --> X["fail-closed：拒绝幂等判定，停止推进"]
  B -- "是" --> C{"findActiveJob 命中同仓非终态?"}
  C -- "是" --> Y["返回既有 job，不重复提交"]
  C -- "否" --> D["创建 submitting 占位 → 原子写盘"]
  D --> E["执行编译 + 记录事件日志"]
  E --> F{"judgeOutcome blockers 为空?"}
  F -- "是" --> G["done：允许推进编译基线"]
  F -- "否" --> H["partial / failed / cancelled：基线不推进"]
```

## 与其他模块的关系

| 关联模块 | 交互方式 |
| --- | --- |
| [扩展入口与作业控制](extension-entry-point-and-job-controls.md) | `createJobService` 是本模块 `job-store.js`、`change-set.js`、`update-record.js`、`auto-update-guard.js` 的主要消费者：负责 `submit`、`cancel`、`tick`、`flush`、结果收割与阶段计时 |
| [引擎编排与质量控制](engine-orchestration-and-quality-control.md) | 调用 `inspectArticle` / `repairArticle` 作为落盘闸门；`workspace-snapshot.js` 依赖 `change-set.js` 的 `ChangeSet.ok` 与四路改动做工作区记账；`quality-gate.js` 与 `native-state.js` 与 `isVisibleWikiPath` 共用 Wiki 可见路径口径 |
| [原生工作区分析、搜索与校验工具链](native-workspace-analysis-search-and-validation-toolchain.md) | `withQuotepathOff` 消除 Git 八进制转义；`git-paths.js::toPosix` 是路径分隔符归一的唯一实现，供分析器与索引侧复用 |
| [Web 客户端面板](web-client-panel.md) | 读取 `job-store` 的作业摘要、`job-logs.js::readLogTail` / `logStats` 的日志尾部与统计信息，展示进度、阻塞原因与引擎黑匣子 |
| [构建、打包与配置](build-packaging-and-configuration.md) | `package.json` 声明运行入口 `index.js`、Node 版本要求与打包文件清单；日志目录与体积上限由 `DSH_CODEWIKI_LOG_DIR` / `DSH_CODEWIKI_LOG_MAX_BYTES` 配置 |
