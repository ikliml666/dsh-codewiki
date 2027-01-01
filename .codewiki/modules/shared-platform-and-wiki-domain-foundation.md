---
title: Shared_platform_and_wiki_domain_foundation
type: module
source_files:
  - cordis.patch.yml
  - package.json
  - tools/fsoft-engine/setup-env.sh
  - tools/fsoft-engine/fixtures/中文 空格 fixture/scripts/run.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/core/engine.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/handler.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/task.ts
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
fsoft_page: Shared_platform_and_wiki_domain_foundation.md
---
`Shared_platform_and_wiki_domain_foundation` 是 `@ikliml666/dsh-codewiki` 的共享底座，覆盖「交付与运行环境」和「Wiki 领域辅助」两条主线。它不直接实现 Wiki 编译算法，而是保证包如何被 dsh 装载、插件配置如何生效、原生 FSoft Python 引擎环境如何被构建和诊断，以及文章契约、变更采集、作业状态在上下游之间保持一致。

## 模块定位

- **交付、Patch、清单与环境配置**：以 `package.json`、`cordis.patch.yml`、`tools/fsoft-engine/setup-env.sh`、`tools/fsoft-engine/constraints.txt`、`tools/fsoft-engine/locked-requirements.txt` 为核心，声明 `@ikliml666/dsh-codewiki@0.22.1`、宿主集成、`codewiki` 配置命名空间与闭合 venv 构建流程；同时提供中文空格路径 fixture 与无模型图验收基础。
- **Wiki 文章、变更集与作业状态辅助**：位于 `lib/`，围绕文章结构契约与存量修复、四路 Git 变更采集与路径归一、跨进程作业持久化与事件日志提供纯函数或依赖注入式工具，供引擎编排、质量闸门、落地器、作业服务和搜索侧复用。

## 架构视图

```mermaid
flowchart TB
  A["Shared_platform_and_wiki_domain_foundation"]
  subgraph B["构建、Patch、清单与环境配置"]
    direction LR
    B1["包与宿主集成<br/>package.json / cordis.patch.yml"]
    B2["原生引擎环境<br/>tools/fsoft-engine/setup-env.sh<br/>constraints.txt / locked-requirements.txt"]
    B3["清单与漂移诊断<br/>lib/engine/manifest.js"]
    B4["中文空格验收 fixture<br/>tools/fsoft-engine/fixtures/中文 空格 fixture/"]
  end
  subgraph C["Wiki 文章、变更集与作业状态辅助"]
    direction LR
    C1["文章契约与修复<br/>lib/article-contract.js / article-repair.js / compiled-wiki.js"]
    C2["变更采集与路径归一<br/>lib/change-set.js / git-paths.js"]
    C3["作业状态与记录<br/>lib/job-store.js / job-logs.js / update-record.js"]
  end
  A --> B1
  A --> C1
  B1 --> D["dsh 配置与服务入口<br/>index.js / client.js"]
  B2 --> E["独立 venv<br/>lib/engine/python/entry.py"]
  B3 --> E
  B4 --> E
  C1 --> F["引擎编排、质量闸门、落地器与作业服务"]
  C2 --> F
  C3 --> F
  D --> F
  E --> F
```

```mermaid
flowchart LR
  G["git 仓库"] --> H["collectChangeSet<br/>committed / staged / unstaged / untracked"]
  H --> I["ChangeSet<br/>sourceChanges / ignored / fallback"]
  I --> J["引擎与质量闸门<br/>hasCompiledWiki + inspectArticle"]
  J --> K["repairArticle / repairFences<br/>存量页修复或判删"]
  K --> L["applyNativeOutput<br/>写盘 / 索引 / 基线 / 提交"]
  L --> M["buildUpdateRecord / judgeOutcome"]
  M --> N["jobs.json + NDJSON 日志"]
```

## 核心组件文档

| 文档 | 覆盖内容 |
|---|---|
| [构建、Patch、清单与环境配置](build-patch-manifest-and-environment-configuration.md) | `package.json`、`cordis.patch.yml`、`setup-env.sh`、冻结依赖清单、运行时环境变量、`.codewiki/engine-lock.json` 漂移判据与中文空格 fixture |
| [Wiki 文章、变更集与作业状态辅助](wiki-article-change-set-and-job-state-helpers.md) | `lib/` 下的文章契约与修复、四路变更采集、Git 路径解码、作业存储、事件日志与更新记录 |

辅助链路进一步拆分为：

- [文章契约、存量修复与编译产物判定](wiki-article-change-set-and-job-state-helpers-article-contract.md)
- [四路变更采集与 Git 路径解码](wiki-article-change-set-and-job-state-helpers-change-set.md)
- [作业持久化、事件日志与更新记录](wiki-article-change-set-and-job-state-helpers-job-state.md)