---
title: root 模块：Wiki 编译核心引擎
type: module
source_files:
  - lib/article-contract.js
  - lib/article-repair.js
  - lib/change-set.js
  - lib/engine/apply-plan.js
  - lib/engine/client.js
  - lib/compiled-wiki.js
tags: []
generated_by: fsoft-native
fsoft_page: root.md
---
# root 模块：Wiki 编译核心引擎

## 模块定位与用途

`root` 模块是 `@ikliml666/dsh-codewiki` 插件的**核心编译层**，承载一次「代码仓库 → `.codewiki/` 交叉链接维基」编译过程中最关键的四个环节：文章契约闸门、存量文章修复、增量变更采集、原生产物落地。它同时提供 Node 侧调用 Python 原生引擎（FSoft CodeWiki）的跨语言适配层。

依据 `package.json` 的描述，本插件是「Repository-level code-wiki compiler」，默认通道驱动 FSoft 原生 Python 引擎（需要独立的 Python 3.10+ 虚拟环境，见 `tools/fsoft-engine/setup-env.sh`），并为无法运行该引擎的宿主保留最小内置 Node 通道。本模块的代码处于这条流水线中段，承接上游的变更信号与引擎结果，向下游产出经过契约校验、可原子回滚的 wiki 产物。

本模块包含的代码文件及其职责：

| 文件 | 职责 | 详细文档 |
| --- | --- | --- |
| `lib/article-contract.js` | 纯函数文章契约闸门，判定一篇 wiki 文章是否满足最低结构 | 见「文章契约与修复」子模块 |
| `lib/article-repair.js` | 存量文章修复器，把「格式坏了但内容还在」的页修回合规 | 见「文章契约与修复」子模块 |
| `lib/change-set.js` | 把 committed/staged/unstaged/untracked 四路改动收成规范化变更集 | 见「变更采集」子模块 |
| `lib/engine/client.js` | Node ↔ Python 进程与协议适配层，唯一的跨语言边界 | 见「引擎适配层」子模块 |
| `lib/engine/apply-plan.js` | 阶段 3 落地器：原子写盘 → `cw index` → 基线 → 自动提交 | 见「产物落地」子模块 |

## 架构总览

一次编译的数据流自上而下穿过本模块与相邻模块。本模块负责其中的「变更采集」「引擎调用」「契约/修复」「产物落地」四段，其余段落由其他页面记录：

```mermaid
flowchart TD
    A["源码仓库"] --> B["四路变更采集<br/>change-set.js"]
    B --> C["引擎调用<br/>engine/client.js"]
    C --> D["结果契约校验<br/>contract.js · root_2.md"]
    D --> E["质量门裁决<br/>quality-gate.js · root_5.md"]
    E --> F["原子落地<br/>apply-plan.js"]
    F --> G["写入 .codewiki/ 与 CodeWiki.md"]
    F --> H["文章契约闸门<br/>article-contract.js / article-repair.js"]
    H --> F
```

其中引擎调用通过 JSON-lines 协议与 Python 原生引擎交互，Python 侧各组件（入口、运行时、分析器、图构建等）见 `root_3.md`、`root_4.md`；契约校验、结果归一、质量门、映射与链接工具分别见 `root_2.md`、`root_5.md`。

### 模块内部组件依赖

```mermaid
flowchart TD
    APPLY["apply-plan.js"] --> AC["article-contract.js"]
    APPLY --> AR["article-repair.js"]
    AR --> AC
    APPLY --> MAP["mapping.js"]
    APPLY --> CONTRACT["contract.js"]
    APPLY --> GP["git-paths.js"]
    CLIENT["engine/client.js"] --> CONTRACT
    CLIENT --> PT["process-tree.js"]
    CS["change-set.js"] --> GP
    AC --> WL["wiki-links.js"]
```

依赖设计上有两个显著特点：

- **纯函数与副作用分离**：`article-contract.js` 与 `article-repair.js` 均不碰文件系统，可被单测；真正的落盘闸门由 `apply-plan.js` 调用它们完成。
- **依赖注入**：`apply-plan.js` 不 import 插件主入口 `index.js`（避免单测时连带拉起宿主服务），`runCw` / `commit` / `normalizeIndexLinks` 等全部可由调用方注入；`change-set.js` 的 `execFile` 同样可注入以便离线单测。

## 主要功能与子模块

### 文章契约与修复

`article-contract.js` 提供统一的文章结构判据：`parseFrontmatter` / `parseYamlLite` 解析文首 YAML 元数据，`extractSections` 抽取 `##` 章节，`fencesBalanced` 检查代码围栏闭合，`collectWikiLinks` / `stripCode` 在跳过代码块后收集内部链接，`inspectArticle` 作为主入口汇总问题列表。分级 `SEVERITY` 区分「结构破坏必须拒写（error）」与「内容不达标但结构完整、降为 partial（warning）」。`NATIVE_ARTICLE_OPTS` 为原生引擎通道提供放宽的章节与证据口径。

`article-repair.js` 以 `repairArticle` 为主入口，对存量页给出 `keep` / `repair` / `drop` 三态裁决：优先剥离前言、补 frontmatter、修围栏、纠正 type，仅当文首混入模型输出（`LEAK_MARKERS`）才判删。`repairFences` 就地修复不成对的代码围栏，`assemble` 负责重新拼装 frontmatter 与正文。

详见 [文章契约与修复](root-article.md)。

### 变更采集

`change-set.js` 的 `collectChangeSet` 把 committed、staged、unstaged、untracked 四路改动收成规范化、可序列化的 `ChangeSet`，并过滤 `.codewiki/` 产物目录（`isWikiProduct`）、归一化路径（`normChangePath`）、解码 git 八进制转义路径（`parseNameStatus` 配合 `decodeGitPath`）。当基线缺失、非 git 仓库、基线不可达或采集失败时，明确返回 `ok=false` + `state` + `fallback='full'`，强制调用方退回全量编译，绝不把「采不全」伪装成「没变化」。

详见 [变更采集](root-change-set.md)。

### 引擎适配层

`engine/client.js` 的 `runEngine` 启动受管 Python 子进程，写入一行请求 JSON、读回 JSON-lines，并把消息翻译成 `contract.js` 的 `EngineResult` / `EngineProgress` / `EngineError`。`createProtocolReader` 逐字节增量解析，维护 `requestId` 关联、进度、错误与协议违规。它统一处理超时、静默卡死、取消、崩溃、协议破坏与「result 已到但进程不退」的结果宽限，失败时给出可机读错误码而非模糊异常。

详见 [引擎适配层](root-engine-client.md)。

### 产物落地

`engine/apply-plan.js` 的 `applyNativeOutput` 是整条链路的最后一跃，遵守三条硬不变量：**写集封闭**（只允许写 `.codewiki/` 与根 `CodeWiki.md`）、**索引/基线失败即回滚**、**提交失败不回滚**。它用 `roundKind`（normal / normalize / delete-only / idle）枚举四种轮次，配合 pre-image 快照实现原子事务，并内置默认提交器 `commitWikiArtifacts` 与提交范围反查 `verifyCommitScope`。`checkWriteTargets` / `checkDeleteTargets` 共用 `checkTargetPath` 这把「同一把尺子」，保证写与删的边界判据对称。此外提供一组存量页扫描函数：`findOrphanPages`、`findStaleModulePages`、`findSupersededLegacyPages`、`findDeprecatedConceptPages`、`auditExistingArticles` / `healExistingArticles`，用于清理和修复历史残留页。

落地的失败按类别映射到契约的 `BLOCKER_KINDS`（`toApplyBlockers`），保证面板与终态判定使用同一套词表。

```mermaid
flowchart TD
    S["开始落地"] --> W["写集校验<br/>checkWriteTargets"]
    W -->|"存在违规"| RJ["整批拒写"]
    W -->|"校验通过"| PRE["pre-image 快照"]
    PRE --> WR["写盘 + 裁剪 + 删除"]
    WR --> IDX["cw index + 缺页校验"]
    IDX -->|"失败"| RB["回滚至应用前"]
    IDX -->|"成功"| BASE["cw meta update 基线推进"]
    BASE -->|"失败"| RB
    BASE -->|"成功"| CMT["自动提交 + 范围反查"]
    CMT --> END["生成 ApplyResult 终态"]
```

详见 [产物落地](root-apply-plan.md)。

## 子模块文档索引

| 子模块页面 | 对应的核心组件 | 内容概要 |
| --- | --- | --- |
| [文章契约与修复](root-article.md) | `article-contract.js::blank`、`article-repair.js::assemble` | 文章结构判据、问题分级、存量页修复与判删 |
| [变更采集](root-change-set.md) | `change-set.js::collect` | 四路变更归一、产物过滤、降级策略 |
| [引擎适配层](root-engine-client.md) | `engine/client.js::runEngine` | 进程管理、JSON-lines 协议、超时/取消/崩溃处理 |
| [产物落地](root-apply-plan.md) | `engine/apply-plan.js` 的 `applyNativeOutput`、`defaultRunCw` 及存量页扫描函数 | 原子写盘、索引/基线/提交、回滚与残留页治理 |

## 与其他模块的关系

- 结果契约、字段归一与 blocker 词表由 `root_2.md` 记录（`lib/engine/contract.js`）。
- 质量门裁决、映射、链接与搜索索引等由 `root_5.md` 记录（`lib/engine/quality-gate.js`、`lib/engine/mapping.js`、`lib/engine/wiki-links.js` 等）。
- Python 原生引擎的入口、运行时与分析器由 `root_3.md`、`root_4.md` 记录。
- 插件主入口、命令注册与面板由 `index.js.md`、`client.js.md` 记录。
- 打包清单为 `package.json`，环境准备脚本为 `tools/fsoft-engine/setup-env.sh`（见 `root_6.md`）。
