---
title: Wiki 文章、变更集与作业状态辅助模块
type: module
source_files:
  - lib/article-contract.js
  - lib/article-repair.js
  - lib/change-set.js
  - lib/compiled-wiki.js
  - lib/git-paths.js
  - lib/job-logs.js
  - lib/job-store.js
  - lib/update-record.js
tags: []
generated_by: fsoft-native
fsoft_page: Shared_platform_and_wiki_domain_foundation/Wiki_article,_change-set_and_job_state_helpers.md
---
# Wiki 文章、变更集与作业状态辅助模块

本模块是 `@ikliml666/dsh-codewiki`（版本 `0.22.1`，见 `package.json`）的**共享基础工具层**，位于 `lib/` 目录，不直接对外暴露命令或 UI，而是被引擎编排、质量闸门、落地器与作业服务共同依赖。它解决三类横切问题：

1. **文章结构契约与修复**：定义什么是一篇合法 Wiki 文章，并在不碰磁盘的前提下检查、修复存量页（`lib/article-contract.js`、`lib/article-repair.js`、`lib/compiled-wiki.js`）。
2. **增量变更采集与 Git 路径归一**：把 committed / staged / unstaged / untracked 四路改动收成规范化 `ChangeSet`，并铲平 git 非 ASCII 路径转义与跨平台分隔符差异（`lib/change-set.js`、`lib/git-paths.js`）。
3. **作业持久化、事件日志与更新记录**：提供跨进程安全的 `jobs.json` 读写、崩溃恢复/幂等裁决、NDJSON 引擎日志与版本化编译记录（`lib/job-store.js`、`lib/job-logs.js`、`lib/update-record.js`）。

这些辅助函数几乎都设计为**纯函数或依赖注入**（如 `execFile`、`fsImpl`、`exists`），便于离线单测；磁盘副作用被收口到少数明确入口，并保证「不假装干净」「不丢变更」「不复活取消任务」等核心不变量。

## 架构总览

```mermaid
flowchart TB
  subgraph Helpers["Wiki_article,_change-set_and_job_state_helpers"]
    direction LR
    AC["文章契约与修复<br/>article-contract.js<br/>article-repair.js<br/>compiled-wiki.js"]
    CS["变更采集与路径归一<br/>change-set.js<br/>git-paths.js"]
    JS["作业状态与记录<br/>job-store.js<br/>job-logs.js<br/>update-record.js"]
  end

  subgraph Consumers["上层消费者"]
    direction LR
    QG["质量闸门<br/>quality-gate.js"]
    AP["落地器<br/>apply-plan.js"]
    SW["作业服务<br/>index.js::createJobService"]
    OUT["产物校验<br/>output.js"]
    SEARCH["搜索侧<br/>analyzer.js"]
  end

  AC --> QG
  AC --> AP
  CS --> SW
  CS --> AP
  JS --> SW
  AC --> OUT
  AC --> SEARCH
```

三条辅助链路各自独立，但在一次编译中按「采集 → 校验/修复 → 落地 → 记账」顺序协同：

```mermaid
flowchart LR
  A["git 仓库"] --> B["collectChangeSet<br/>四路变更"]
  B --> C["ChangeSet<br/>sourceChanges / ignored / fallback"]
  C --> D["引擎与质量闸门<br/>hasCompiledWiki + inspectArticle"]
  D --> E["repairArticle / repairFences<br/>存量页修复或判删"]
  E --> F["applyNativeOutput<br/>写盘 / 索引 / 基线 / 提交"]
  F --> G["buildUpdateRecord<br/>judgeOutcome"]
  G --> H["jobs.json + NDJSON 日志"]
```

## 子模块概览

三份子模块文档分别为：[文章契约、存量修复与编译产物判定](wiki-article-change-set-and-job-state-helpers-article-contract.md)、[四路变更采集与 Git 路径解码](wiki-article-change-set-and-job-state-helpers-change-set.md)、[作业持久化、事件日志与更新记录](wiki-article-change-set-and-job-state-helpers-job-state.md)。

### [文章契约、存量修复与编译产物判定](wiki-article-change-set-and-job-state-helpers-article-contract.md)

对应 `lib/article-contract.js`、`lib/article-repair.js`、`lib/compiled-wiki.js`。提供 `parseFrontmatter`、`parseYamlLite`、`extractSections`、`stripCode`、`collectWikiLinks`、`inspectArticle`、`NATIVE_ARTICLE_OPTS` 等纯函数，构成文章入库前的最低结构闸门；`repairFences`、`repairArticle` 负责把「格式坏但内容还在」的存量页修回合规，仅在文首混入模型提示/思考原文时判 `drop`；`isVisibleWikiPath`、`hasCompiledWiki` 判定仓库是否已有可见编译 Wiki。

### [四路变更采集与 Git 路径解码](wiki-article-change-set-and-job-state-helpers-change-set.md)

对应 `lib/change-set.js`、`lib/git-paths.js`。`collectChangeSet` 统一采集 committed / staged / unstaged / untracked 并过滤 `.codewiki/` 产物，采集失败时显式返回 `ok:false` 与 `fallback:'full'`；`decodeGitPath`/`decodeGitPaths` 按字节还原 git 的八进制转义，`toPosix`/`withQuotepathOff` 收口跨平台路径归一与 `core.quotepath=false` 前置参数。

### [作业持久化、事件日志与更新记录](wiki-article-change-set-and-job-state-helpers-job-state.md)

对应 `lib/job-store.js`、`lib/job-logs.js`、`lib/update-record.js`。`createJobsStore` 提供原子写、损坏隔离、跨进程 tick 锁及 `loadForIdempotency` 的 fail-closed 幂等前置闸门；`planForeignJob`、`planNativeReplay`、`mergeJobLists` 处理多实例所有权与重启重放；`appendLog` 把引擎事件落成仓库外 NDJSON；`judgeOutcome`、`buildUpdateRecord`、`describeOutcome` 汇总 `done / partial / failed / cancelled` 终态与基线推进许可。

## 与其他模块的关系

| 依赖方向 | 相关模块页面 | 说明 |
| --- | --- | --- |
| 上游打包与环境 | [构建、补丁、清单与环境配置](build-patch-manifest-and-environment-configuration.md) | `package.json` 声明包入口与依赖，`cordis.patch.yml` 配置 `codewiki` 服务项，`tools/fsoft-engine/setup-env.sh` 准备原生引擎 Python 环境 |
| 引擎编排 | [引擎编排与执行](engine-orchestration-and-execution.md) 及 [引擎方案应用与输出选择](engine-plan-application-and-output-selection.md) | `apply-plan.js` 调用 `repairArticle` 做存量体检，`output.js` 与 `quality-gate.js` 复用 `NATIVE_ARTICLE_OPTS` 及链接扫描规则 |
| 质量与映射 | [引擎文档质量与映射](engine-documentation-quality-and-mapping.md) | `quality-gate.js` 共用 `NATIVE_ARTICLE_OPTS`、`inspectArticle` 与 `repairFences`，保证「刚渲染的页」与「库里存量页」同一判据 |
| 命令与作业入口 | [扩展命令与作业入口点](extension-command-and-job-entrypoints.md) | `index.js::createJobService` 消费 `createJobsStore`、`appendLog`、`findActiveJob`、`planNativeReplay`、`saveUpdateRecord` 等 |
| 搜索与工作区智能 | [搜索索引与排序](search-indexing-and-ranking.md) | `isVisibleWikiPath` 与搜索侧对 Wiki 文章的可见性口径一致（`.codewiki` 下路径段不以 `_` 开头，或 `CodeWiki.md`） |
| 父模块总览 | [共享平台与 Wiki 领域基础](shared-platform-and-wiki-domain-foundation.md) | 与本模块同属基础层，另含构建/环境配置子模块 |

## 关键不变量与运行依赖

- **文章契约不碰文件系统**：`inspectArticle` 只做结构判定；`source_files` 是否存在、是否是目录由调用方通过 `fsImpl.exists` / `fsImpl.isDirectory` 注入，`cwd` 为仓库根。
- **双通道共用检查口径**：`NATIVE_ARTICLE_OPTS` 规定 `requiredSections: []`、`allowEmptySourceFiles: true`、`fsImpl: null`，原生引擎通道的 `quality-gate.js::checkRendered` 与 `apply-plan.js` 存量体检共用，避免「门说 defects=0、存量体检说坏文章」的自相矛盾。
- **变更绝不假装 clean**：`collectChangeSet` 在 `no-git`、`git-error`、`unreachable-base` 时返回 `ok:false, fallback:'full'`；无基线（`missing-base`）时仍照常采集工作区四路改动，供快照记账与质量门使用，是否全量由调用方按 `baseCommit` 决定。
- **fail-closed 幂等**：`loadForIdempotency` 只在 `state === 'ok' | 'missing'` 时给出 `safe: true`；`corrupt` / `unreadable` 时禁止断言「该仓库没有活动任务」，损坏文件被改名隔离并留下 `.corrupt` 标记，直到一次成功写入才清除。
- **取消是终态**：`planNativeReplay` 与 `mergeJobLists` 均优先处理 `cancelRequested` 与终态 `stage`，任何重放裁决都不得复活已取消任务。
- **凭证与函数值不落盘**：`serializeJobs` 拒绝键名匹配 `api[-_]?key|secret|passw|authorization|private[-_]?key|(^|[-_])token$` 的字段，并对函数值抛错，避免 `JSON.stringify` 静默丢弃执行期依赖。
- **外部目录隔离**：`job-logs.js` 默认写入 `DSH_CODEWIKI_LOG_DIR` 或 `os.tmpdir()/dsh-codewiki-logs`，单文件上限 `DSH_CODEWIKI_LOG_MAX_BYTES`（默认 2MB，超限丢前半保留现场）；`update-record.js` 的 `UPDATE_RECORD_REL = 'temp/update-record.json'` 在原生通道下由 `index.js::saveRecord` 改写到仓库外记账目录，以免每轮编译后留下未跟踪文件。
