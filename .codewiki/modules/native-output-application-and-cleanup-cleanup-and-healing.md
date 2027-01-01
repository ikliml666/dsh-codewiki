---
title: 原生产物落地中的清理与自愈
type: module
source_files:
  - lib/engine/apply-plan.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_production_workflow/Engine_orchestration_and_quality_control/native_output_validation_and_quality/native_output_application_and_cleanup/native_output_application_and_cleanup_cleanup_and_healing.md
---
# 原生产物落地中的清理与自愈

## 简介

本页描述 `lib/engine/apply-plan.js` 中负责**清理过期产物、清理残留页面、修复或淘汰存量坏页，并在失败时把磁盘恢复到应用前状态**的一组机制。它是阶段 3（原生产物落地器）的后半部分：上游质量门给出采用裁决（`report`）之后，落地器必须先把「写什么、删什么、修什么」算清楚，再在受控事务内完成写盘、`cw index`、`cw meta update` 与自动提交。

核心代码集中在 `lib/engine/apply-plan.js`，包括 `checkTargetPath`、`checkWriteTargets`、`checkDeleteTargets`、`isArticleProductPath`、`capturePre`、`restorePre`、`sameContent`、`findStaleLanded`、`writeAll`、`collectPruneTargets`、`pruneEmptyDirs`、`normalizeIndexLinksIn`、`findArticlesMissingFromIndex`、`auditExistingArticles`、`healExistingArticles`、`findOrphanPages`、`findStaleModulePages`、`findSupersededLegacyPages`、`findDeprecatedConceptPages`、`findCoveredSource`、`verifyCommitScope`、`defaultVerifyCommit`、`commitWikiArtifacts`、`toApplyBlockers` 与入口 `applyNativeOutput`。存量修复的纯函数实现位于 `lib/article-repair.js`（`repairArticle`、`repairFences`、`assemble`），契约判据来自 `lib/article-contract.js`（`parseFrontmatter`、`inspectArticle`、`NATIVE_ARTICLE_OPTS`）。

> 相关页面：落地主流程与写集收集见 [原生产物落地与清理](native-output-application-and-cleanup.md)；引擎产物解析见 [产物解析](native-output-application-and-cleanup-output-parsing.md)；采用裁决与质量门见 [引擎结果契约与质量门](engine-result-contract-and-quality-gate.md)；受管状态与模块树映射见 [工作区清单与文档状态](workspace-manifest-and-documentation-state.md)；编排调用方见 [原生进程执行](native-process-execution.md) 与 [引擎编排与质量控制](engine-orchestration-and-quality-control.md)。

## 为什么必须有独立的清理与自愈层

`cw index` 会递归收录 `.codewiki/` 下所有非 `_` 开头的 `.md`，只看 frontmatter 能否解析，不判断页面是否还对应当前源码。因此仅靠「把本轮新文章写进去」无法让库恢复干净，真机仓里出现过以下永久滞留：

- **存量坏页**：格式损坏（缺 frontmatter、未闭合、type 与目录不符）使基线永久不推进；其中真正内容不可救的只是少数，多数只是格式坏了。旧实现「只记账」导致 5 个仓库里 6 次编译卡住，最长落后 71 个提交。
- **孤儿页**：模块被删后，`source_files` 指向的文件全部失效，但页面仍挂在 `_index.md` 上，读者看到的是描述已删代码的文档。FSoft 在删除模块时可能回 `full_fallback` + `pages_removed: []`，质量门只看本轮产物，根本不知道它该消失。
- **残留页**：聚类重构使模块改名/合并后，旧页的源文件全都还在，只是不再属于当前模块树。真机 `dsh-codewiki` 落地 92 页而树里只有 20 个模块，其余 72 页是历次重构残骸，伴随大量 404 死链。
- **废弃目录**：`concepts/` 是已下线的 Node 通道横切层产物，原生通道从不写它，却一直占据索引。
- **过期受管状态**：受管状态目录是下一轮引擎的输入。上一轮有、本轮删掉的文章若留在状态里，下一轮水合会把它原样搬回 `docs`，出现「已删页复活、旧依赖图覆盖新图」。
- **`no_change` 短路**：源码没变不等于库干净。若无条件短路，残骸永远没机会被清理，渲染规则改进后旧落地页的死链也永远留在库里。

清理与自愈层的职责就是把上述对象纳入**与写盘同一份 pre-image、同一次回滚、同一次自动提交**的事务，而不是事后再 `rm` 或只写一条阻塞。

## 架构与依赖

```mermaid
flowchart TB
  subgraph Orchestrator["编排入口"]
    NR["lib/engine/native-run.js<br/>runNativeJob<br/>3.7 段收集 deleteFiles"]
    IDX["index.js<br/>applyDeps 注入 runCw 与 autoCommitWiki"]
  end

  subgraph ApplyPlan["lib/engine/apply-plan.js"]
    ENTRY["applyNativeOutput"]
    GUARD["写集与删除集封闭<br/>checkTargetPath / checkWriteTargets<br/>checkDeleteTargets / isArticleProductPath"]
    HEAL["存量体检与自愈<br/>auditExistingArticles<br/>healExistingArticles"]
    SCAN["残留页扫描<br/>findOrphanPages<br/>findStaleModulePages<br/>findSupersededLegacyPages<br/>findDeprecatedConceptPages"]
    TX["快照与事务<br/>capturePre / restorePre<br/>writeAll / sameContent<br/>collectPruneTargets / pruneEmptyDirs"]
    IDXCHK["索引与基线校验<br/>defaultRunCw / normalizeIndexLinksIn<br/>findArticlesMissingFromIndex"]
    COMMIT["提交与边界<br/>commitWikiArtifacts<br/>verifyCommitScope<br/>defaultVerifyCommit"]
    BLOCK["问题映射<br/>toApplyBlockers"]
  end

  subgraph Shared["共享纯函数"]
    AR["lib/article-repair.js<br/>repairArticle / repairFences / assemble"]
    AC["lib/article-contract.js<br/>parseFrontmatter / inspectArticle / NATIVE_ARTICLE_OPTS"]
    MAP["lib/engine/mapping.js<br/>WIKI_DIR / WIKI_ENTRY / WIKI_META_REL<br/>WIKI_MODULES_REL / moduleSlug"]
    CON["lib/engine/contract.js<br/>BLOCKER_KINDS"]
    GP["lib/git-paths.js<br/>decodeGitPaths / withQuotepathOff / toPosix"]
  end

  subgraph External["外部命令与磁盘"]
    CW["cw CLI<br/>init / index / meta update"]
    GIT["git<br/>add / commit / show"]
    DISK[".codewiki/ 与 CodeWiki.md"]
  end

  NR --> SCAN
  NR --> ENTRY
  IDX --> ENTRY
  ENTRY --> GUARD
  ENTRY --> HEAL
  ENTRY --> TX
  ENTRY --> IDXCHK
  ENTRY --> COMMIT
  ENTRY --> BLOCK
  HEAL --> AR
  HEAL --> AC
  SCAN --> AC
  GUARD --> MAP
  TX --> GP
  COMMIT --> GP
  BLOCK --> CON
  ENTRY --> DISK
  IDXCHK --> CW
  COMMIT --> GIT
```

### 核心导出与职责

| 导出 | 所在文件 | 职责 |
| --- | --- | --- |
| `checkWriteTargets` / `checkDeleteTargets` | `lib/engine/apply-plan.js` | 写集与删除集共用 `checkTargetPath` 的白名单校验，整批拒写/拒删 |
| `isArticleProductPath` | `lib/engine/apply-plan.js` | 判断是否为正式文章 `.md`（排除 `_` 开头文件、状态与图文件） |
| `auditExistingArticles` | `lib/engine/apply-plan.js` | 用 `NATIVE_ARTICLE_OPTS` 体检存量文章，只取 `error` 级 |
| `healExistingArticles` | `lib/engine/apply-plan.js` | 对坏页调用 `repairArticle`，分流 `repair` 与 `drop` |
| `findOrphanPages` | `lib/engine/apply-plan.js` | 找出 `source_files` 全部失效的孤儿模块页 |
| `findStaleModulePages` | `lib/engine/apply-plan.js` | 找出页名不属于当前模块树的残留页 |
| `findSupersededLegacyPages` | `lib/engine/apply-plan.js` | 找出源码已被当前树接手的旧版模块页 |
| `findDeprecatedConceptPages` | `lib/engine/apply-plan.js` | 整目录清理废弃的 `.codewiki/concepts` |
| `verifyCommitScope` / `commitWikiArtifacts` | `lib/engine/apply-plan.js` | 默认内置提交器与提交内容越界反查 |
| `toApplyBlockers` | `lib/engine/apply-plan.js` | 落地问题映射到契约 `BLOCKER_KINDS` |
| `applyNativeOutput` | `lib/engine/apply-plan.js` | 汇总写集/删除集/修复集，执行事务并返回 `ApplyResult` |

`lib/engine/apply-plan.js` **刻意不 import `index.js`**：加载插件主入口会连带拉起宿主服务与 webServer，使单测变成「为了测一个写盘函数启动整个插件」。因此 `runCw`、`commit`、`normalizeIndexLinks`、`verifyCommit` 全部由 `deps` 注入；但默认自带同语义实现（`defaultRunCw`、`commitWikiArtifacts`），避免「注入缺省时不提交却报 done」。生产路径由 `index.js` 的 `applyDeps` 注入 `runCw` 与 `autoCommitWiki`（分支合并式），见 [引擎执行客户端](engine-execution-client.md)。

## 三条硬不变量与清理专属约束

文件头规定了本模块唯一的验收标准：

1. **写集封闭**：只允许写 `.codewiki/` 子树与仓库根 `CodeWiki.md`（`APPLY_WRITE_ROOTS = Object.freeze([WIKI_DIR, WIKI_ENTRY])`）。绝对路径、盘符、`..` 上跳、白名单外路径一律**整批拒写**，不是跳过坏条目——写集不完整时部分写入等于制造没人负责的半成品。
2. **索引/基线失败即回滚**：文章写盘后 `cw index` 或 `cw meta update` 失败，磁盘必须回到应用前（旧文章原样写回、新建文件删掉、`_index.md` 与 `_meta.yaml` 恢复 pre-image）。否则库里会留下「文章在、索引无」或「文章在、基线已推进」的脏结构，而脏库永远不会自愈。
3. **提交失败不回滚**：自动提交失败时文章本身是好的、有用的，与索引/基线相反，因此只记 `commit-failed` 阻塞并如实返回（`outcome` 至少 `partial`），绝不因提交失败删掉产物。

清理动作额外叠加三条约束：

- **写集与删除集同一把尺子**：`checkTargetPath` 同时服务写集、删除集与裁剪根，保证不会出现「写不许越界但删可以越界」的不对称。删除错比写错更不可逆。
- **删除纳入同一事务**：`pruneTargets` 与 `deleteTargets` 都在 `watch` 列表里被 `capturePre` 快照，索引/基线失败时随文章一起恢复，成功时随文章一起进同一个 commit。
- **先修再删**：存量坏页先经 `repairArticle` 修复，只有明确判 `drop`（正文是模型输出泄漏）时才进删除集；删除内容仍保留在 git 历史中。

## 边界校验：写集、删除集与裁剪根

```mermaid
flowchart TD
  A["原始路径 original"] --> B["toPosix 并去除 ./ 前缀"]
  B --> C{"rel 为空?"}
  C -- 是 --> P1["empty-target"]
  C -- 否 --> D{"绝对路径 / 盘符 / 以 / 开头?"}
  D -- 是 --> P2["absolute-target"]
  D -- 否 --> E["path.posix.normalize(rel)"]
  E --> F{"上跳 .. ?"}
  F -- 是 --> P3["escaping-target"]
  F -- 否 --> G{"命中 APPLY_WRITE_ROOTS?"}
  G -- 否 --> P4["out-of-scope"]
  G -- 是 --> OK["返回规范化 norm"]

  OK --> W["写集: 检查 content 为字符串<br/>重复且内容不同 → duplicate-target<br/>相同则去重"]
  OK --> DEL["删除集: 目录不许当删除目标<br/>不存在则幂等忽略"]
  OK --> PRUNE["裁剪根: 规范化后枚举文件<br/>不在 keepRels 中的进删除集"]
```

- `checkWriteTargets` 的问题类别登记在 `APPLY_PROBLEM_KINDS`：`empty-target`、`absolute-target`、`escaping-target`、`out-of-scope`、`duplicate-target`、`bad-content`。它们不作为独立落地结果类别，而是统一记 `write-failed` 并在 `detail` 前缀保留原子类别。
- `checkDeleteTargets` 在 `repoRoot` 存在时还会用 `fs.statSync` 拒绝目录目标（避免 `unlinkSync` 抛 EPERM/EISDIR，也避免丢掉回滚粒度）；目标不存在时幂等跳过。
- 写集与删除集的交集按**写优先**处理（`deleteTargets = deleteCheck.targets.filter((rel) => !keepRels.has(rel))`），并在 `notes` 里说明忽略了几条，避免「写一遍再删掉」的自相矛盾。
- `collectPruneTargets` 对非法裁剪根通过 `problems` 显式上报，绝不静默 `continue`；历史缺陷是只用字符串前缀匹配 `.codewiki/`，使 `.codewiki/../src` 绕过白名单并删掉整棵源码目录。
- `isArticleProductPath` 是「正式文章」判据：`rel` 以 `.codewiki/` 开头、以 `.md` 结尾，且相对 `.codewiki/` 的路径段没有以 `_` 开头的段。它同时用于 `findArticlesMissingFromIndex` 的预期集合与 `commitWikiArtifacts` 的文章计数。

## pre-image 快照、回滚与事务阶段

`APPLY_STAGES = ['write', 'index', 'baseline', 'commit']`，`APPLY_VERSION = 1`。`watch` 列表汇总本次写集、裁剪目标、删除目标、`.codewiki/_index.md` 与 `.codewiki/_meta.yaml`。

- `capturePre` 逐项读取 UTF-8 文本并记录 `{rel, abs, exists, content}`。**`ENOENT` 与 `EISDIR` 必须与 `EBUSY`/`EPERM` 区分**：读权限错误若记成 `exists=false`，回滚时 `restorePre` 会 `unlinkSync` 删掉一份真实存在的文件；`EISDIR` 例外——目录在恢复时操作会失败上报，不会静默删数据。
- `restorePre` **逆序**恢复（后写的先撤），`exists=true` 时重建父目录并原样写回，`exists=false` 时删除新建文件（`ENOENT` 视为已删）。恢复失败逐条记入 `failed`，并在 `notes` 中可见。
- `rollback` 先恢复 pre-image；若 `.codewiki/` 在应用前不存在，还会 `fs.rmSync(wikiAbs, { recursive: true, force: true })` 删掉 `cw init` 建出的空壳目录。
- `sameContent` 忽略 `\r\n` 与 `\n` 差异。该口径**同时**用于 `findStaleLanded` 与 `writeAll`：历史上只在比对侧归一、写入侧仍逐字节比较，导致单篇真 stale 触发规范化时把整批仅行尾不同的页一起翻成 LF，制造无意义 diff。
- `writeAll` 跳过内容等价的文件，避免无变化轮产生 mtime 抖动与假提交；`findStaleLanded` 读盘失败（`ENOENT`）按「偏离」处理，把首次编译或缺失落地页纳入写集。

| 阶段 | 失败点 | 是否回滚 | 结果类别 |
| --- | --- | --- | --- |
| 写前 | 写集/删除集越界、裁决 `writable=false`、`.codewiki/` 存在但缺 `_meta.yaml` | 不触碰磁盘 | `write-failed` / `not-writable` / `wiki-missing` |
| `cw init` | 首次建库失败 | 回滚 | `wiki-missing` |
| `write` | 写盘/裁剪/删除异常 | 回滚 | `write-failed` |
| `index` | `cw index` 非零、链接规范化异常、索引缺页 | 回滚 | `index-failed` |
| `baseline` | `cw meta update` 非零 | 回滚 | `baseline-failed` |
| `commit` | 提交未成立或提交范围越界 | **不回滚** | `commit-failed` / `commit-scope` |

提交成立但混入 wiki 外路径时（`verifyCommitScope` 返回 `unexpected`），文章与提交都真实存在，因此不回滚，只记 `commit-scope`（映射为 `commit-failed`）阻塞并如实报出。终态兜底保证「未提交且不是无改动可提交」绝不留下干净的 `done`。

## 轮次判定：`roundKind` 与 `noChanges` 短路例外

`applyNativeOutput` 把早先散在五处的三个布尔（`noChanges`、`deleteOnly`、`normalizeOnly`）收成一个互斥枚举 `roundKind`，每个分支只读一次：

| 取值 | 条件 | 行为 |
| --- | --- | --- |
| `normal` | `noChanges=false` | 写文章（`defects === 0`）、写 `extraFiles`、写修复页、写入口；按 `advanceBaseline` 推进基线 |
| `normalize` | `noChanges=true` 且 `findStaleLanded` 非空 | 全写渲染页（含缺陷页，职责是与当前渲染规则对齐）、**不推进基线** |
| `delete-only` | `noChanges=true`、无 staleLanded、`deleteFiles` 非空 | 不写文章、不写受管状态、不推进基线；只删 + `cw index` + 提交 |
| `idle` | 其余 | 整轮短路；`applied: !dryRun`，索引/基线/提交记为 skipped/noChanges |

`healExistingArticles` 必须在轮次判定**之前**执行：判 `drop` 的页要并入 `deleteFiles`，而删除集决定轮次（是否从 `idle` 升为 `delete-only`）；若放在轮次之后，库里只剩泄漏页的仓库会永远停在 `idle`。本轮产物里的页（`report.rendered` 的 `wikiPath`）与待删页不参与修复，避免给孤儿页补 frontmatter 后它因「写集优先」被摘出删除集。

## 存量坏页体检与自愈

### 体检口径

`auditExistingArticles(repoRoot, skipRels)` 遍历 `.codewiki/` 下所有 `.md`，跳过 `_` 开头相对路径（与 `cw index` 的 `rel_str.starts_with('_')` 逐字一致，判的是相对 `.codewiki/` 的完整路径前缀，因此 `modules/_draft.md` 这类页仍会被收录），再跳过 `skipRels` 中本轮已裁决过的页，避免同一缺陷在门与体检里重复记账。

判据通过 `inspectArticle(content, { ...NATIVE_ARTICLE_OPTS, articlePath: inner })` 与质量门 `checkRendered` 完全对齐（`lib/article-contract.js`）：

- `requiredSections: []`：原生页正文由上游 prompt 决定，不按 Overview / Key Components 判；
- `allowEmptySourceFiles: true`：whole-repository 模式空 `source_files` 是诚实记录；
- `fsImpl: null`：源文件存在性交由 `output.js` 的 `source-missing` 单独判，避免整库误报；
- 只取 `severity === 'error'` 的问题，warning 不列，以免历史文章把所有编译拖成 `partial`。

### 先修再删

`healExistingArticles(repoRoot, skipRels)` 对每个坏页调用 `repairArticle(text, inner)`（`inner` 为相对 wiki 根的路径如 `modules/foo.md`，供它按首段推 `type` 与标题）：

```mermaid
flowchart TD
  A["auditExistingArticles 检出坏页"] --> B["repairArticle(text, inner)"]
  B --> C{"action"}
  C -- "keep" --> K["不动"]
  C -- "repair" --> R["并入 items 写集<br/>与文章同批写盘、同批 cw index、同批提交<br/>notes 记录修好的页与原因"]
  C -- "drop" --> D["rel 并入 deleteFiles<br/>notes 点名原文见 git 历史"]
```

`lib/article-repair.js` 覆盖四类纯格式缺陷，并把「正文是模型输出泄漏」作为唯一判删依据：

- 缺 frontmatter：按目录补 `title` / `type` / `source_files` / `tags`；
- 前言污染：剥掉 `以下是基于当前源码重写的文章。` 等单句前言或外层 `markdown` 围栏（含未闭合围栏）；
- frontmatter 未闭合 / `--- frontmatter` 手误 / 嵌套 `frontmatter:` 块：定位首个标题补齐结束标记并展开；
- `type` 与目录不符：按 `TYPE_BY_DIR` 修正；
- 模型输出泄漏：`LEAK_MARKERS` 命中文首块（剥代码后判，避免正文引用日志被误判），判 `drop`；正文为空亦判 `drop`。

修复器是纯函数，不碰文件系统；落地器负责写回、回滚与记账。修复页与文章走同一批 `cw index`，否则修好的正文会以「索引里没有它」的形态留在库中。存量坏页不再是基线否决项：能修的已修好并入库，修不动的已删除，轮次结束后库里不再有它们。

## 四类残留页扫描

由 `lib/engine/native-run.js` 的 3.7 段调用，结果汇总为 `deleteFiles` 传入 `applyNativeOutput`；`keepPages` 取本轮 `report.articles`、`report.rendered` 与 `report.entry.path`，写集里的页一律不算删除目标。

| 扫描器 | 判据 | 覆盖场景 | 保守性设计 |
| --- | --- | --- | --- |
| `findOrphanPages` | `source_files` 非空且**每一个**在仓库里都不存在 | 模块被删、FSoft 未报告 `pages_removed` | 空 `source_files` 是「无归属证据」不是孤儿；只要一个文件存在就不删；坏 frontmatter 页不动 |
| `findStaleModulePages` | 当前模块树非空；页名 slug 不在 `liveSlugs` 中，或落在子目录（原生页永远 flat）；`keepPages` 除外 | 聚类改名/合并后遗留的旧模块页 | 整仓模式（`module_tree={}`）返回 `[]`，避免凭名字删光正文；slug 命中 live 模块即豁免 |
| `findSupersededLegacyPages` | 页名不在 `liveSlugs`、无 `fsoft_page`、`type: module`、至少一个 `source_files` 被当前树 `components` 认领 | 描述性 title、平铺在 `modules/` 根下、源码部分幸存的老页 | 取「任一命中」而非「全部覆盖」（`findCoveredSource`）；只扫 `modulesDir`，不碰 `concepts` 与手工页目录 |
| `findDeprecatedConceptPages` | `.codewiki/concepts` 下所有非 `keepPages` 的 `.md` | 已下线的 Node 通道横切层产物 | 整目录清理、不做逐页判断；`learnings/` 与 `decisions/` 不在范围 |

`findStaleModulePages` 与 `findSupersededLegacyPages` 都从 `moduleTree` 递归收集 `liveSlugs = moduleSlug(name)` 与 `coveringSet`（组件形如 `相对路径::符号`，取 `::` 前的路径并归一为 `/`）。`findSupersededLegacyPages` 返回的 `coveredSource` 是「这篇被谁接手了」的证据，`native-run.js` 会在 `notes` 中逐条点名 `${o.rel}（→ ${o.coveredSource}）` 并说明原文见 git 历史——自动删除是用户明确要求的，但人工补过的迁移警告等只保留在 git 历史里。

三类扫描器均按 `rel` 排序，保证行为可复现；`native-run.js` 的扫描异常只记 note、不拖垮编译，但也不会静默堆积。

## 受管状态裁剪与空目录清理

`collectPruneTargets(repoRoot, pruneRoots, keepRels, problems)` 枚举各受管根下「本次写集里没有」的文件，返回排序后的仓库相对路径。裁剪根必须过 `checkTargetPath`，否则视为调用方认知错误并上报 `write-failed`（`[prune-${p.kind}]`）。

- **为什么必须删**：受管状态目录是下一轮引擎的输入。必须维持「状态目录 == 上一轮引擎最终产物」的等价关系，否则下一轮水合会把已删文章与旧图搬回 `docs`，增量 diff 读到一个从未存在过的世界。
- **顺序**：写盘之后才执行裁剪与删除，使「新模块树/图/文章都到位」先于「删掉上一轮多余状态」，避免下一轮读到「新图 + 旧文章」组合。
- **调用方约束**：`native-run.js` 仅在 `persistState` 为真时传 `.codewiki/_native-state/docs` 作为裁剪根，仅在 `siteCapture.captured.length` 非空时传 `_techdocs`；`partial`/`idle`/漂移轮不写状态，若按写集裁剪会把基线状态整批删空。
- **空目录**：`pruneEmptyDirs` 自底向上删掉因裁剪而变空的目录；目录本身不进 pre-image，回滚时 `restorePre` 会按文件路径重建父目录。被删除页所在模块目录也做同样收尾。

## 索引、基线与提交的一致性

清理之后必须重建索引与记账，否则删除页仍留在 `_index.md`，或基线推进到未成立的编译上：

1. **`cw init` 保护**：若 `.codewiki/_meta.yaml` 不存在且 `.codewiki/` 也不存在，先跑 `cw init`（失败则回滚并记 `wiki-missing`）；若 `.codewiki/` 存在但缺 `_meta.yaml`，判为人工破坏的半截状态，拒绝自动初始化。引擎产物与锁文件必须放在仓库外临时目录，否则先建出 `.codewiki/` 会命中这条分支。
2. **`cw index` + 链接规范化**：`normalizeIndexLinksIn` 把 `_index.md` 中 `[[link|title]]` 链接头的 `\` 规范成 `/`，只动链接头不碰标题与正文；`ENOENT` 返回 `false`，其余读写错误抛出并按 `index-failed` 整体回滚。
3. **索引收录反查**：`findArticlesMissingFromIndex` 比对的目标是 `targets`（本轮写集）而非 `written`。`writeAll` 会把内容等价项归入 `unchanged`，若拿 `written` 比，这些页恰好逃过校验——而「此前 frontmatter 已坏、所以在索引里缺席」正是它们最常见的状态。解析时只取 `[[` 之后到 `|`（或 `]`、行尾）的路径段，避免标题里出现 `]` 导致整条漏匹配；跳过 `_` 开头文件。
4. **基线推进**：只有 `roundKind === 'normal'` 且 `advanceBaseline` 允许时才跑 `cw meta update`；`delete-only` 与 `normalize` 轮都不推进，因为删残骸与重写旧规则落地页都不涉及源码变化的消费。失败则整体回滚。
5. **提交与范围反查**：`commitWikiArtifacts` 的安全边界逐条对齐 `autoCommitWiki`——只 `git add -- .codewiki CodeWiki.md`、无 `HEAD` 拒绝、合并/变基/未解决冲突拒绝、被 `.gitignore` 忽略拒绝、`--no-verify` 不跑仓库钩子、按 `isArticleProductPath` 计文章数。`defaultVerifyCommit` 使用 `git show --name-only --pretty=format: --first-parent <sha>` 并配合 `withQuotepathOff` 与 `decodeGitPaths` 解码中文路径；`--first-parent` 是必需的，因为自动提交走「主题分支 → 合并回原分支」，merge commit 下不加该参数输出为空，越界检查会被洗白成 ok。

## 问题与终态映射

`APPLY_RESULT_KINDS` 登记落地问题类别：`write-failed`、`index-failed`、`baseline-failed`、`commit-failed`、`commit-scope`、`not-writable`、`wiki-missing`、`gate-partial`。`toApplyBlockers` 通过 `TO_CONTRACT_KIND` 映射到契约 `BLOCKER_KINDS` 并校验登记：

| 落地类别 | 契约 `kind` |
| --- | --- |
| `write-failed` / `not-writable` / `gate-partial` | `quality-gate` |
| `index-failed` / `wiki-missing` | `index-failed` |
| `baseline-failed` | `baseline-failed` |
| `commit-failed` / `commit-scope` | `commit-failed` |

`done` 与 `blockers` 互斥：`done()` 在 `outcome === 'done'` 且 `blockers.length > 0` 时强制降为 `partial`；`ok` 等价于 `outcome === 'done'`。`baselineAdvanced` 是 `cw meta update` 真的成功的事实，`canAdvanceBaseline` 兼容字段取 `applied === true && baselineAdvanced`。

裁决为 `partial` 但 `writable=true` 时（能力降级、存量未重编译等），落地器照写可用部分，但记 `gate-partial` 并把终态保持为 `partial`，绝不把「没消化完」洗成 `done`。这与 [引擎结果契约与质量门](engine-result-contract-and-quality-gate.md) 的 `baselineEligible` 语义一致。

## 完整交互流程

```mermaid
sequenceDiagram
  participant NR as native-run.js
  participant AP as applyNativeOutput
  participant FS as 磁盘 .codewiki
  participant REP as article-repair.js
  participant CW as cw CLI
  participant GIT as git

  NR->>AP: 传 report, extraFiles, deleteFiles, pruneRoots, advanceBaseline
  AP->>FS: auditExistingArticles 扫描存量 error 级坏页
  FS-->>AP: 坏页清单
  AP->>REP: healExistingArticles → repairArticle
  REP-->>AP: repairs 与 drops
  AP->>AP: drops 并入 deleteFiles，决定 roundKind
  alt roundKind = idle
    AP-->>NR: 短路 done，applied = !dryRun
  else 需要落地
    AP->>AP: checkWriteTargets / checkDeleteTargets / collectPruneTargets
    AP->>FS: capturePre（写集 + 裁剪 + 删除 + _index.md + _meta.yaml）
    opt _meta.yaml 不存在
      AP->>CW: cw init
    end
    AP->>FS: writeAll + 裁剪 + 删除 + pruneEmptyDirs
    AP->>CW: cw index
    AP->>FS: normalizeIndexLinksIn 与 findArticlesMissingFromIndex
    alt 索引失败或缺页
      AP->>FS: restorePre 逆序恢复
      AP-->>NR: index-failed, rolledBack=true
    else 索引成立
      opt roundKind = normal 且允许推进
        AP->>CW: cw meta update
        alt 基线失败
          AP->>FS: restorePre 逆序恢复
          AP-->>NR: baseline-failed, rolledBack=true
        end
      end
      AP->>GIT: doCommit（默认 commitWikiArtifacts 或注入 autoCommitWiki）
      AP->>GIT: verifyCommitScope（git show --first-parent）
      AP-->>NR: ApplyResult（applied, outcome, written, pruned, deleted, blockers, notes）
    end
  end
```

## 运维与排障要点

| 症状 | 常见原因 | 处理 |
| --- | --- | --- |
| 中文页名被判 `commit-scope` | `git` 默认 `quotepath=true` 输出八进制转义 | 保持 `withQuotepathOff` + `decodeGitPaths` + `--first-parent` |
| `cw index` 退出 0 却报索引缺页并回滚 | frontmatter 的 `title` 写成裸值含冒号，`serde_yaml` 解析失败被 `cw index` 静默跳过 | 修正 frontmatter 引用；`findArticlesMissingFromIndex` 比对 `targets` 兜底 |
| 基线永久不推进，notes 报 `existing-bad-article` | 存量格式坏页只记不修 | `healExistingArticles` 先修再删；判 `drop` 的页进删除集并按 notes 从 git 历史捞回 |
| `no_change` 轮残骸不清理、死链不变 | 无条件短路 | `roundKind` 的 `delete-only` / `normalize` 例外；`findStaleLanded` 用行尾等价口径 |
| 首次编译在最后一步 `wiki-missing` 整批回滚 | `.codewiki/` 在 `cw init` 前已被提前建出（例如把原始产物写进仓库） | 保证 `docsDir` / `rawTreeRoot` / `techdocsDir` 与 `engine-lock.json` 不早于事务落地 |
| 产物写进工作区却永远进不了 git | 仓库存在残留 `.git/REBASE_HEAD`、合并进行中、`.gitignore` 忽略 `.codewiki/`、无 `user.name`/`user.email` | 按 `commitWikiArtifacts` 的拒绝原因逐项处理；`commit-failed` 不回滚产物，可由会话模型补提交 |
| 仅行尾不同的无意义 diff | CRLF/LF 比较口径不一致 | `sameContent` 同时用于 `findStaleLanded` 与 `writeAll` |
| 预览返回「已应用」 | `dryRun` 下 `idle` 分支曾无条件 `applied: true` | `idle` 同样受 `dryRun` 约束，`applied: !dryRun` |

`dryRun: true` 时只计算写集与判定，不写盘、不跑 `cw`、不提交，且 `applied` 恒为 `false`；`outcome` 仅表示「裁决可采纳」，不代表已交付。`entryMode` 支持 `keep`（默认，保留人工入口 `CodeWiki.md`）、`overwrite`、`skip`。默认 `cw` 二进制取 `deps.cwBinary ?? process.env.DSH_CODEWIKI_CW ?? 'cw'`，插件打包时随 `bin/cw` 与 `bin/cw.exe` 一起分发（见 `package.json`）。

## 相关文档

- [原生产物落地与清理](native-output-application-and-cleanup.md) — 写集收集、入口页处理、`applyNativeOutput` 主流程
- [产物解析](native-output-application-and-cleanup-output-parsing.md) — `lib/engine/output.js` 的采集与校验
- [引擎结果契约与质量门](engine-result-contract-and-quality-gate.md) — `BLOCKER_KINDS`、`gateNativeOutput`、`isWikiOnly`
- [页面校对与链接完整性](page-proofreading-and-link-integrity.md) — 死链源页修复与 `isExternalTarget`
- [工作区清单与文档状态](workspace-manifest-and-documentation-state.md) — `WIKI_DIR`、`WIKI_META_REL`、`WIKI_MODULES_REL`、受管状态
- [状态、变更跟踪与作业持久化](documentation-state-change-tracking-and-job-persistence.md) — 变更集、基线、作业记录
- [文章契约与修复](documentation-state-change-tracking-and-job-persistence-article-contract-and-repair.md) — `NATIVE_ARTICLE_OPTS`、`repairArticle` 的详细判据
