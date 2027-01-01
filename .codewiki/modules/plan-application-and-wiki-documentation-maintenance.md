---
title: 计划应用与 Wiki 文档维护
type: module
source_files:
  - lib/engine/apply-plan.js
  - lib/engine/mapping.js
  - lib/engine/native-state.js
  - lib/engine/techdocs.js
  - lib/engine/wiki-links.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Engine_Execution,_Native_Runtime,_and_Validation/Engine_JavaScript_Runtime_Planning_and_Quality_Pipeline/Plan_Application_and_Wiki_Documentation_Maintenance.md
---
# 计划应用与 Wiki 文档维护

本模块负责把 FSoft 原生引擎产出的 `docs` 树**翻译、持久化并最终原子落地**到仓库的 `.codewiki/` 与 `CodeWiki.md`，同时负责存量 wiki 文档的健康维护（孤儿页、残留模块页、旧概念页、坏页修复）。它是整条编译链路中「裁决 → 交付」之间的最后一公里：质量门只回答「这批产物能不能入库」，而本模块保证「入库这件事真的成立，且失败时磁盘能回到应用前」。

模块对应 `package.json`（`@ikliml666/dsh-codewiki` 0.22.1，Node >= 24.9.0，ESM）中的 `lib/engine/` 目录，是插件的阶段 0（映射）、阶段 3（落地器）与阶段 5（跨轮受管状态）的 JavaScript 实现。

## 模块边界与职责

| 文件 | 阶段 | 职责 |
| --- | --- | --- |
| `lib/engine/mapping.js` | 阶段 0 | 把 FSoft 的 `docs` 树（`overview.md`、模块页、`module_tree.json`、`metadata.json`、`update_record.json`）映射成 cw 的写集描述；不臆造 `source_files`、不静默丢弃、不覆盖冲突 slug |
| `lib/engine/apply-plan.js` | 阶段 3 | 采用裁决的原子落地器：写集封闭校验 → pre-image 快照 → 写盘/裁剪/删除 → `cw index` → `cw meta update` → 自动提交；并扫描存量页、修复坏页 |
| `lib/engine/native-state.js` | 阶段 5 | 跨轮受管状态 `.codewiki/_native-state/` 的水合、采集、资格判定与 `unconsumed` 未消化变化合并 |
| `lib/engine/techdocs.js` | 阶段 3 辅助 | 把仓库外临时生成的 mkdocs 站点回读为写集项，与文章共用同一次回滚与提交 |
| `lib/engine/wiki-links.js` | 共用 | 提供唯一的跨页 `.md` 链接扫描规则与外链判定，供文章契约、校对与质量门共用 |

## 架构总览

```mermaid
flowchart TB
  subgraph Upstream["上游：引擎与质量门（其他模块）"]
    E["FSoft 原生引擎 / docs 树"] --> G["gateNativeOutput 采用裁决 report"]
  end

  subgraph M0["阶段 0：映射 (mapping.js)"]
    M["mapFsoftOutput / findMissingModuleDocs / staleDocPages"]
  end

  subgraph M5["阶段 5：受管状态 (native-state.js)"]
    H["hydrateDocsDir 水合上一轮状态"] --> C["captureDocsDir / buildStatePayload 采集下一轮状态"]
  end

  subgraph M3["阶段 3：原子落地 (apply-plan.js)"]
    A["applyNativeOutput"] --> W["写集封闭校验 checkWriteTargets / checkDeleteTargets"]
    W --> P["pre-image 快照 + 写盘 / 裁剪 / 删除"]
    P --> I["cw index + 索引规范化 + 缺页校验"]
    I --> B["cw meta update 基线推进"]
    B --> K["commitWikiArtifacts 自动提交 + 提交范围反查"]
  end

  subgraph Aux["辅助产物"]
    T["captureSite: .codewiki/_techdocs/"]
    L["scanPageLinks / isExternalTarget"]
  end

  E --> M
  M --> G
  H --> E
  G --> A
  C -->|extraFiles| A
  T -->|extraFiles| A
  A -->|写集| Repo[("仓库: .codewiki/ + CodeWiki.md")]
  L -.-> G
  L -.->|契约与校对| Contract["article-contract.js / proofread.js"]
```

### 端到端编译与落地流程

```mermaid
sequenceDiagram
  participant Caller as index.js 编排层
  participant State as native-state.js
  participant Engine as FSoft 引擎
  participant Gate as quality-gate.js
  participant Apply as apply-plan.js
  participant Cw as cw 二进制
  participant Git as git

  Caller->>State: hydrateDocsDir（复制上一轮受管状态）
  State-->>Caller: docsDir 就绪
  Caller->>Engine: runEngine(generate/update)
  Engine-->>Caller: docs 树 + result
  Caller->>State: captureDocsDir + buildStatePayload
  Caller->>Gate: gateNativeOutput(docsDir, report)
  Gate-->>Caller: rendered / writable / canAdvanceBaseline
  Caller->>Apply: applyNativeOutput(report, extraFiles, pruneRoots, deleteFiles)
  Apply->>Apply: checkWriteTargets / checkDeleteTargets（写集封闭）
  Apply->>Apply: capturePre（写集 + 裁剪 + 删除 + _index.md + _meta.yaml）
  Apply->>Git: cw init（若缺少 _meta.yaml）
  Apply->>Apply: writeAll / prune / delete / heal existing
  Apply->>Cw: cw index
  Apply->>Apply: normalizeIndexLinksIn + findArticlesMissingFromIndex
  Apply->>Cw: cw meta update（仅 normal 轮且可推进）
  Apply->>Git: commitWikiArtifacts + verifyCommitScope
  Apply-->>Caller: ApplyResult（outcome / blockers / rolledBack）
```

## 落地器的三条硬不变量

`apply-plan.js` 的全部验收标准围绕三条不变量展开，它们解释了为什么「裁决说可以入库」与「入库真的成立」必须分成两层：

1. **写集封闭**：只允许写 `.codewiki/` 整棵子树与仓库根 `CodeWiki.md`（`APPLY_WRITE_ROOTS`）。绝对路径、盘符、`..` 上跳、白名单外路径、重复且内容不同的目标一律**整批拒写**，而不是跳过坏条目——残缺写集落盘会伪装成「大部分成功」。
2. **索引/基线失败即回滚**：文章写盘后 `cw index` 或 `cw meta update` 失败，磁盘必须回到应用前的样子（旧内容写回、新建文件删除、`_index.md` 与 `_meta.yaml` 恢复 pre-image，必要时连整个 `.codewiki/` 一起删掉）。索引规范化失败按索引失败同等处置，缺页（`cw index` 退出码 0 但 frontmatter 解析失败导致文章静默缺席）同样触发回滚。
3. **提交失败不回滚**：自动提交是「产物入库」的最后一步，失败时文章本身是好的，只记 `commit-failed` 阻塞并如实返回，终态至少 `partial`；提交成立后还要用 `git show --name-only --first-parent` 反查实际路径，防止钩子或并发暂存把源码混进提交。

依赖关系采用**注入而非 import**：`runCw` / `commit` / `normalizeIndexLinks` / `verifyCommit` 均可由调用方注入（生产由 `index.js` 注入异步 `runCw` 与分支合并式 `autoCommitWiki`，测试注入桩）；但默认自带同语义的同步 `defaultRunCw` 与 `commitWikiArtifacts`，避免「阶段 3 单独跑起来只落盘不入库却报 done」。

## 轮次判定与存量自愈

`applyNativeOutput` 把一轮的状态收成四个互斥取值（`roundKind`），替代早先散在多处的布尔组合：

```mermaid
flowchart LR
  Start["进入 applyNativeOutput"] --> Heal["healExistingArticles 存量体检（先修再删）"]
  Heal --> Q{"noChanges?"}
  Q -->|否| N["normal：写文章 + 状态 + 推进基线"]
  Q -->|是| S{"findStaleLanded 有偏离页?"}
  S -->|是| Z["normalize：重写落地页，不推进基线"]
  S -->|否| D{"deleteFiles 非空?"}
  D -->|是| DL["delete-only：只删残骸 + 索引，不推进基线"]
  D -->|否| ID["idle：整轮短路，不写不索引不提交"]
```

- **存量体检置于轮次判定之前**：`auditExistingArticles` 用与 `quality-gate.js` 逐字对齐的口径（`requiredSections: []`、`allowEmptySourceFiles`、`fsImpl: null`）只取 error 级问题；`repairArticle` 判 `repair` 的页并入写集同批修复，判 `drop` 的模型输出泄漏页并入删除集，因此「只剩泄漏页」的仓库不会永远停在 idle。
- **受管状态裁剪**：`pruneRoots` 下本次写集没有的文件会被删除，保证「受管状态 == 上一轮引擎最终产物」，否则下一轮水合会把已删页、已合并页、旧依赖图复活；裁剪与显式删除同样纳入 pre-image 与同一次回滚。
- **跨轮未消化变化**：`native-state.js` 的 `mergeUnconsumed` 把 staged/unstaged/untracked 路径记入 `state.json` 的 `unconsumed`，每轮并入变化集，直到它们真的出现在 `git diff base..HEAD` 里才算消费成立。

## 子模块概览

- [Wiki 卫生与原子落地](plan-application-and-wiki-documentation-maintenance-wiki-hygiene.md)：完整覆盖 `lib/engine/apply-plan.js`——`applyNativeOutput` 的事务编排、写集/删除集封闭校验与 `checkTargetPath`、pre-image 快照与回滚、轮次枚举与存量坏页自愈、`cw init` / `cw index` / `cw meta update`、内置 `commitWikiArtifacts` 与 `verifyCommitScope`、`toApplyBlockers` 词表映射，以及孤儿页、残留模块页、被接手旧页与废弃 `concepts/` 目录的清理判据和 `isArticleProductPath` 正式文章判据。
- [FSoft 产物映射、跨轮受管状态与站点回读](plan-application-and-wiki-documentation-maintenance-mapping-and-state.md)：`lib/engine/mapping.js` 的 `mapFsoftOutput` / `findMissingModuleDocs` / `staleDocPages`、`lib/engine/native-state.js` 的 `.codewiki/_native-state/` 持久化底座与 `mergeUnconsumed`、`lib/engine/techdocs.js` 的 `captureSite`，以及 `lib/engine/wiki-links.js` 的共用链接扫描规则。

## 与其他模块的关系

| 关联模块 | 交互内容 |
| --- | --- |
| [质量门、校对与结果契约](quality-gate-proofreading-and-result-contract.md) | 上游 `gateNativeOutput` 给出 `report.rendered` / `writable` / `canAdvanceBaseline`；`BLOCKER_KINDS` 由 `toApplyBlockers` 复用；`auditExistingArticles` 与质量门共用 `inspectArticle` 口径 |
| [引擎客户端生命周期与工作区快照](engine-client-lifecycle-and-workspace-snapshot.md) | `runEngine` 的 result 决定本轮是否进入落地；`cw` 基线由 `cw meta update` 推进 |
| [LLM 与原生运行时桥接](native-runtime-process-and-output-support.md) | 原生引擎执行与进程树管理，产出 `docsDir` 供本模块消费 |
| JavaScript 运行时、规划与质量流水线 | 父模块，串联阶段 0 → 质量门 → 阶段 3 → 阶段 5 |
| Python 引擎运行时 | `entry.py` 与 `fsoft_runtime.py` 生成 `docs` 树与 `module_tree.json`；`entry.py` 将 TechDocs 站点指向仓库外临时目录 |
| [共享基础、产物状态与工作区服务](shared-foundation-artifact-state-and-workspace-services.md) | `lib/article-contract.js`、`lib/article-repair.js`、`lib/git-paths.js`、`lib/change-set.js`、`lib/update-record.js` 提供契约、修复、Git 路径解码与变化集 |
| 顶层库、产物、任务与路径辅助 | `inspectArticle`、`repairArticle`、`decodeGitPaths`、`withQuotepathOff`、`toPosix` 的具体实现 |
| 扩展入口与生命周期 | `index.js` 注入 `runCw` 与分支合并式 `autoCommitWiki`，并编排各阶段调用 |
| 构建打包与配置 | `package.json` 定义 ESM 入口、`bin/cw` 与打包文件清单，`cordis.patch.yml` 定义宿主补丁 |