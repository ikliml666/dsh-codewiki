---
title: 存量覆盖、体检与旧页清理
type: module
source_files:
  - lib/engine/apply-plan.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Generation_and_Quality_Pipeline/engine_javascript_orchestration_and_quality/Wiki_Plan_Application,_Coverage,_and_Document_State/Wiki_Plan_Application,_Coverage,_and_Document_State_legacy_cleanup.md
---
# 存量覆盖、体检与旧页清理

## 简介与目的

本模块是 `lib\engine\apply-plan.js` 中面向**存量 wiki 页面**的覆盖检测与清理层，属于 [Wiki_Plan_Application,_Coverage,_and_Document_State](wiki-plan-application-coverage-and-document-state.md) 的三个子模块之一。质量门（`gateNativeOutput`）只体检**本轮新渲染的产物**，而仓库里早已躺着的旧文章既可能格式损坏，也可能是历次模块聚类重构、目录下线、源码删除之后留下的残骸；这些页仍挂在 `_index.md` 上、仍会被读者点开，且 `cw index` 会递归收录 `.codewiki/` 下所有非 `_` 开头的 `.md`。若不处理，坏页会让基线永久停在旧提交上，残骸会让死链与过时文档无限累积。

本模块因此承担三项职责：

1. **存量体检与修复/删除**：`auditExistingArticles` 用与质量门完全一致的契约口径扫描库内坏页；`healExistingArticles` 调用 `repairArticle` 实现「先修再删」——格式坏但内容还在的就地修复，正文为模型输出泄漏的判 `drop` 进删除集。
2. **旧页覆盖扫描器族**：`findOrphanPages`（源码全部失效）、`findStaleModulePages`（页名不属于当前模块树）、`findSupersededLegacyPages`（源码已被当前树接手的非原生旧页）、`findDeprecatedConceptPages`（`concepts/` 整目录下线）按由窄到宽的判据找出应退场的页面；`isArticleProductPath` 为「哪些文件算正式文章」提供统一判据。
3. **与落地事务的安全集成**：所有体检结论与删除目标都并入 `applyNativeOutput` 的同一份写集/删除集、同一份 pre-image 快照、同一次回滚、同一次 `cw index` 与同一次自动提交，并通过 `checkTargetPath` / `checkDeleteTargets` 的写集封闭边界约束，避免「删错源码」这类不可逆事故。

版本与发布信息见仓库根 `package.json`（`@ikliml666/dsh-codewiki` 0.22.1，`node >=24.9.0`，`dsh >=0.2.0-rc.0 <0.5.0-0`，包内随附 `bin/cw.exe` 与 `bin/cw`）。

## 在整体流水线中的位置

```mermaid
flowchart LR
  A["质量门采用裁决<br/>gateNativeOutput"] -->|"report: rendered / writable / canAdvanceBaseline"| B["applyNativeOutput<br/>阶段 3 落地器"]
  F["仓库存量 .codewiki/<br/>旧文章 / 坏页 / 残骸"] -->|"auditExistingArticles<br/>healExistingArticles"| B
  T["当前模块树 module_tree.json<br/>+ 仓库源码树"] -->|"findStaleModulePages<br/>findSupersededLegacyPages<br/>findOrphanPages"| B
  C["findDeprecatedConceptPages<br/>concepts/ 下线"] -->|"删除集"| B
  B -->|"写集 + 删除集 + pre-image 事务"| D["cw index / cw meta update<br/>git commit"]
  D --> E["更新后的 _index.md<br/>基线 _meta.yaml"]
```

上游裁决由 [Contract_Validation,_Quality_Gate,_and_Proofreading](contract-validation-quality-gate-and-proofreading.md) 提供；模块树与路径常量由 [Wiki_Plan_Application,_Coverage,_and_Document_State_mapping_coverage](wiki-plan-application-coverage-and-document-state-mapping-coverage.md) 定义；跨轮受管状态由 [Wiki_Plan_Application,_Coverage,_and_Document_State_native_state](wiki-plan-application-coverage-and-document-state-native-state.md) 维护；落盘事务、回滚与自动提交的全貌见 Wiki_Plan_Application,_Coverage,_and_Document_State_apply_transaction。

## 架构与组件关系

```mermaid
flowchart TB
  subgraph CLEAN["存量覆盖、体检与旧页清理（apply-plan.js）"]
    direction TB
    subgraph L1["识别层：只读扫描"]
      AU["auditExistingArticles<br/>NATIVE_ARTICLE_OPTS + inspectArticle"]
      IS["isArticleProductPath<br/>正式文章判据"]
      OR["findOrphanPages<br/>source_files 全部失效"]
      ST["findStaleModulePages<br/>页名不在当前模块树"]
      SU["findSupersededLegacyPages<br/>源码已被当前树接手"]
      CO["findDeprecatedConceptPages<br/>concepts/ 整目录"]
      LU["listFilesUnder<br/>递归枚举仓库相对 POSIX 路径"]
    end
    subgraph L2["处置层：修复与删除决策"]
      HE["healExistingArticles<br/>repairArticle → repair / drop"]
    end
    subgraph L3["集成层：事务边界"]
      AP["applyNativeOutput<br/>roundKind / deleteFiles / pruneRoots"]
      CT["checkTargetPath / checkDeleteTargets<br/>checkWriteTargets"]
      PI["capturePre / restorePre / rollback"]
      BK["toApplyBlockers<br/>APPLY_RESULT_KINDS → BLOCKER_KINDS"]
    end
  end

  LU --> AU
  LU --> OR
  LU --> ST
  LU --> SU
  LU --> CO
  AU --> HE
  HE -->|"repairs → items<br/>drops → deleteFiles"| AP
  OR -->|"调用方可选清理输入"| AP
  ST -->|"调用方可选清理输入"| AP
  SU -->|"调用方可选清理输入"| AP
  CO -->|"调用方可选清理输入"| AP
  CT --> AP
  AP --> PI
  AP --> BK
  IS -->|"索引收录 / 提交文章计数"| AP
```

### 外部依赖

| 依赖 | 用途 | 来源模块 |
| --- | --- | --- |
| `inspectArticle`、`parseFrontmatter`、`NATIVE_ARTICLE_OPTS` | 存量页契约体检、frontmatter 解析、孤儿页 `source_files` 提取 | [article_document_utilities](article-document-utilities.md) |
| `repairArticle` | 「先修再删」的第三方处置器，返回 `repair` / `drop` / `keep` | [article_document_utilities](article-document-utilities.md) |
| `WIKI_DIR`、`WIKI_ENTRY`、`WIKI_META_REL`、`WIKI_MODULES_REL`、`moduleSlug` | 写集白名单与模块名 → slug 规则 | [Wiki_Plan_Application,_Coverage,_and_Document_State_mapping_coverage](wiki-plan-application-coverage-and-document-state-mapping-coverage.md) |
| `BLOCKER_KINDS` | 落地问题到契约阻塞词表的映射校验 | [Contract_Validation,_Quality_Gate,_and_Proofreading](contract-validation-quality-gate-and-proofreading.md) |
| `decodeGitPaths`、`withQuotepathOff`、`toPosix` | 中文路径的 git 输出解码与 POSIX 归一 | [Extension_Host_Interface_and_Job_Control](extension-host-interface-and-job-control.md) |
| `spawnSync`、`fs`、`path` | `defaultRunCw`、`defaultVerifyCommit`、`commitWikiArtifacts` 与文件读写 | Node.js 内置 |

`apply-plan.js` **不 import `index.js`**（插件主入口会连带拉起宿主服务与 webServer），所有外部命令通道通过 `deps` 注入：`runCw`、`commit`、`normalizeIndexLinks`、`verifyCommit`、`cwBinary`、`jobId`、`gitCommitMessage`。默认 `cwBinary` 为 `process.env.DSH_CODEWIKI_CW ?? 'cw'`，`defaultRunCw(binary, cwd, args, timeoutMs = 120000)` 以同步 `spawnSync` 返回 `{exitCode, stdout, stderr, timedOut}`，与生产注入的异步 `runCw` 签名一致。

## 存量体检：审计与「先修再删」

### `auditExistingArticles(repoRoot, skipRels = [])`

遍历 `.codewiki/` 下所有文件（`listFilesUnder`），只处理 `.md` 且相对 `.codewiki/` 的完整路径不以 `_` 开头（与 `cw index` 的 `rel_str.starts_with('_')` 规则逐字一致，因此 `modules/_draft.md` 这类会被索引收录的页不会被漏掉）；跳过 `skipRels`（本轮裁决已判过的页，避免同一缺陷翻倍上报）。随后以 `inspectArticle(content, { ...NATIVE_ARTICLE_OPTS, articlePath: inner })` 体检，仅收集 `severity === 'error'` 的问题，返回 `{rel, detail}` 列表（`detail` 最多拼接前 2 条 `[kind] detail`）。

判据口径必须与质量门的 `checkRendered` 完全一致，原因有三：

| `NATIVE_ARTICLE_OPTS` 字段 | 取值 | 理由 |
| --- | --- | --- |
| `requiredSections` | `[]` | 原生通道正文由上游 prompt 决定（`## 1. Purpose` 等），按本仓库 agentic 通道的 `Overview` / `Key Components` 判会产生不可修复的 warning，使闸门退化成噪声 |
| `allowEmptySourceFiles` | `true` | whole-repository 模式下 `module_tree.json` 为 `{}`，空 `source_files` 是诚实记录，由上层降级为 `partial` 阻止基线推进，而不是在契约层拒写 |
| `fsImpl` / `cwd` / `readableSources` | `null` | `source_files` 存在性由 `output.js` 的 `source-missing` 单独判定，此处重复判定会把同一条缺陷翻倍，导致终态恒 `partial`、基线永不推进 |

只取 `error` 级而忽略 `warning`（缺非必需章节），否则历史文章会把每一轮编译都拖成 `partial`。

### `healExistingArticles(repoRoot, skipRels = [])`

对 `auditExistingArticles` 命中的每一页读取正文，计算 `inner = toPosix(rel).slice(WIKI_DIR.length + 1)`（例如 `modules/foo.md`），调用 `repairArticle(text, inner)`——修复器依赖首段目录推断 `type` 并检查文首是否混进模型输出。按 `verdict.action` 三分派：

- `repair` → 收集 `{rel, text, reasons}`，正文并入写集，修复记录进 `notes`；
- `drop` → 收集 `{rel, detail}`，转成删除目标进 `deleteFiles`；
- `keep` → 不动。

「先修再删」的顺序不可颠倒：绝大多数存量坏页只是格式问题（缺 frontmatter、少一个结束 `---`、`type` 与目录不符、正文前粘了一句模型前言），修复器和 `fillFields` 保证改写后可过同一套契约；只有正文本身是提示/思考原文泄漏、无可救时才真删，删掉的内容仍保留在 git 历史中。早先 `existing-bad-article` 只记账，导致**基线永久不推进**——下一轮从同一旧基线重算变化集，真机五个仓库中六个卡在此状态，最长落后 71 个提交。

在 `applyNativeOutput` 中，体检在 `roundKind` 判定**之前**执行，`healSkip` 包含本轮 `report.rendered` 的 `wikiPath` 与调用方传入的 `deleteFiles`；判 `drop` 的页追加进 `deleteFiles` 并因此可能把轮次从 `idle` 推成 `delete-only`（否则库里只剩泄漏页时永远停在 `idle`，一页都不删）。本轮待删页不参与修复，否则给孤儿页补 frontmatter 会让它重新成为合法页、从删除集中被摘出去。

## 旧页覆盖扫描器族

四个扫描器均以仓库根为基准，默认只扫描引擎专属产物目录，并支持 `keepPages`（本轮写集，写优先）豁免；返回值按 `rel.localeCompare` 排序，便于稳定报告与去重。

### 判据对照表

| 函数 | 判据 | 返回 | 适用场景 |
| --- | --- | --- | --- |
| `isArticleProductPath(relPath)` | 位于 `.codewiki/` 下、以 `.md` 结尾、相对 `.codewiki/` 的每个路径段均不以 `_` 开头 | `boolean` | `findArticlesMissingFromIndex` 的期望集合、`commitWikiArtifacts` 的文章计数 |
| `findOrphanPages({repoRoot, keepPages, modulesDir})` | frontmatter 的 `source_files` 非空，且其中**每一个**文件在仓库里都已不存在 | `{rel, sourceFiles, missing}[]` | 模块被整体删除、引擎却回 `full_fallback` + `pages_removed: []` |
| `findStaleModulePages({repoRoot, moduleTree, keepPages, modulesDir})` | `moduleTree` 非空；页名（basename）不在当前树 `liveSlugs` 中，或页落在 `.codewiki/modules/` 的子目录里（原生页永远 flat） | `{rel, moduleName, legacy: true}[]` | 聚类重构后模块改名/合并，旧页源文件仍存在但不再归属任何模块 |
| `findSupersededLegacyPages({repoRoot, moduleTree, keepPages, modulesDir})` | `moduleTree` 非空；无 `fsoft_page`、`type === 'module'`、页名不在 `liveSlugs`，且 `source_files` 中**至少一个**被当前树 `components` 认领 | `{rel, moduleName, coveredSource}[]` | 非原生通道遗留的描述性命名旧页，其代码已被当前模块接手 |
| `findDeprecatedConceptPages(repoRoot, keepPages)` | `.codewiki/concepts/` 下所有 `.md`（写优先） | `{rel, moduleName, legacy: true}[]` | `concepts/` 整目录下线；`learnings/` 与 `decisions/` 不在范围内 |

### 关键判据的设计细节

**`isArticleProductPath`** 的「路径段不以 `_` 开头」与 `cw index` 的排除规则同源：`.codewiki/_index.md`、`_meta.yaml`、`_native-state/` 不算文章，而 `.codewiki/modules/_draft.md` 会被 `cw index` 收录，因此也算正式文章。它被用于两处关键计数：`findArticlesMissingFromIndex` 的期望文章集合与 `commitWikiArtifacts` 中 `files.filter(isArticleProductPath).length` 的提交信息文章数（避免把 `state.json`、图文件混算成文章）。

**`findOrphanPages`** 刻意保守：`source_files` 为空表示「whole-repository 模式没有归属证据」，与「全部失效」含义相反，直接跳过；只要还有一个文件存在就不是孤儿（部分失效由质量门的 `source-missing` 报告）；frontmatter 缺失或损坏的页不动，因为那可能是人工写的页，删了找不回来。

**`findStaleModulePages`** 的 `moduleTree` 为空对象（整仓模式）时直接返回 `[]`——此时没有权威模块名，凭名字删页会删掉全部正文。它从树中收集两套集合：`liveSlugs`（对所有模块名调用 `moduleSlug`，即非字母数字折叠为 `-` 并小写）与 `coveringSet`（所有 `components` 项形如 `相对路径::符号`，取 `::` 前并归一为 `/` 分隔的源码路径）。判据采用「**不是本轮写的就删**」而非逐条证明「它像旧页」：真机曾先后漏过三批——描述性 title（`apply_plan（阶段 3 落地器）`）、平铺在 `modules/` 根下的 11 篇（Wxxy-CampusHub）、`source_files` 部分幸存。`modules/` 是引擎专属产物目录，不承载人工维护内容，因此页名对不上当前树的一律进删除集；嵌套目录页即便 basename 撞上 live slug 也不豁免。

**`findSupersededLegacyPages`** 是三类旧页里最宽的一条判据，依赖辅助函数 `findCoveredSource(sourceFiles, coveringSet)`：取「任一命中」而非「全部覆盖」，因为模块拆分/合并后旧页常残留 NOTICES、LICENSE、live 测试等新树不收录的附属文件，要求全部覆盖永远不成立。源码被认领说明「这篇页描述的代码已经归别人了」，命中时返回 `coveredSource` 作为证据，删除前在 `notes` 中点名并对齐 git 历史，便于事后捞回人工补过的迁移警告或交叉链接。`concepts/` 与已下线的手工页目录不在扫描范围。

**`findDeprecatedConceptPages`** 不逐页判断：`concepts/` 是 Node 通道遗留的横切层（从模块页全文再蒸馏「概念」），内容与模块页大面积重复、`source_files` 指的还是已删除的 `lib` 模块；原生通道只产 `modules/` 与根 `CodeWiki.md`，从不写 `concepts/`，所以整目录清理。删 `learnings/` 或 `decisions/` 属于数据损失，需人工决定。

**`listFilesUnder(repoRoot, relRoot)`** 是四个扫描器与 `auditExistingArticles` 共用的递归枚举器，返回相对**仓库根**的 POSIX 路径；目录不存在或读取失败时返回 `[]`，保证首次编译（`.codewiki/` 尚不存在）不会崩。

## 数据流：从扫描到删除集

```mermaid
flowchart TD
  A["仓库 .codewiki/ 存量文件"] --> AU["auditExistingArticles<br/>NATIVE_ARTICLE_OPTS / error 级"]
  A --> OR["findOrphanPages"]
  A --> ST["findStaleModulePages"]
  A --> SU["findSupersededLegacyPages"]
  A --> CO["findDeprecatedConceptPages"]
  AU --> HE["healExistingArticles → repairArticle"]
  HE -->|"action=repair"| IT["写集 items（含文章与 extraFiles）"]
  HE -->|"action=drop"| DL["deleteFiles"]
  OR -->|"调用方决策"| DL
  ST -->|"调用方决策"| DL
  SU -->|"调用方决策"| DL
  CO -->|"调用方决策"| DL
  IT --> CW["checkWriteTargets<br/>APPLY_WRITE_ROOTS"]
  DL --> CD["checkDeleteTargets<br/>checkTargetPath + 非目录判定"]
  CW -->|"targets / keepRels"| PRE["capturePre：targets + prune + delete<br/>+ _index.md + _meta.yaml"]
  CD -->|"deleteTargets（排除 keepRels）"| PRE
  PRE --> WR["writeAll + 裁剪 pruneRoots + unlink deleteTargets<br/>+ pruneEmptyDirs"]
  WR --> IDX["cw index + normalizeIndexLinksIn<br/>+ findArticlesMissingFromIndex(root, targets)"]
  IDX -->|"失败"| RB["rollback() 逆序 restorePre<br/>index-failed / 回滚删除"]
  IDX -->|"成功"| BL["cw meta update（仅 normal 轮）"]
  BL -->|"失败"| RB2["rollback()<br/>baseline-failed"]
  BL -->|"成功"| CM["doCommit + verifyCommitScope<br/>commit-failed 不回滚"]
```

## 与 `applyNativeOutput` 的事务集成

`applyNativeOutput` 是阶段 3 的落地入口（完整事务语义见 Wiki_Plan_Application,_Coverage,_and_Document_State_apply_transaction），本模块的扫描结果以三种方式进入它：

1. **体检结果**：`heal.repairs` 与 `report.rendered`（正常轮仅 `defects === 0`，规范化轮全写）、`extraFiles` 一起进入 `items`；`heal.drops` 追加到 `deleteFiles`。
2. **调用方删除集**：`deleteFiles`、`pruneRoots` 由上层根据 `findOrphanPages` 等扫描器的结论传入；`pruneRoots` 下的「本轮写集里没有」的文件由 `collectPruneTargets` 裁剪，以维持「受管状态目录 == 上一轮引擎最终产物」的等价关系（否则下一轮水合会把已删页复活）。裁剪根同样走 `checkTargetPath`，非法根通过 `[prune-${p.kind}]` 明确上报。
3. **统一边界与回滚**：写集用 `checkWriteTargets`，删除集用 `checkDeleteTargets`（与写集共用 `checkTargetPath`，额外拒绝目录作为删除目标，并要求回滚粒度为单文件）；`deleteTargets = deleteCheck.targets.filter(rel => !keepRels.has(rel))`，写优先。`watch` 列表覆盖 `targets` + `pruneTargets` + `deleteTargets` + `.codewiki/_index.md` + `.codewiki/_meta.yaml`，`capturePre` 区分 `ENOENT` 与 `EBUSY`/`EPERM`（避免把读不到的真实文件在回滚时误删），`restorePre` 逆序恢复、新建文件 `unlinkSync` 删除；若 `.codewiki/` 为本轮新建，回滚时连目录一起移除。

### 轮次枚举与体检的关系

`roundKind` 是四个互斥取值，决定体检结果与写/删/基线的组合方式：

| `roundKind` | 条件 | 写文章 | 删残骸 | 推进基线 |
| --- | --- | --- | --- | --- |
| `normal` | `noChanges === false` | 写 `defects === 0` 的页 + `extraFiles` + `heal.repairs` | 是 | 按 `report.canAdvanceBaseline` |
| `normalize` | 无变化，但 `findStaleLanded`（`sameContent` 行尾无关比对）发现落地页与当前渲染规则不一致 | 全写渲染结果（含 `defects > 0` 的旧规则页）+ 修复页 | 是 | 否 |
| `delete-only` | 无变化、无待规范化页，但 `deleteFiles` 非空（含体检判 `drop` 的泄漏页） | 否 | 是 | 否 |
| `idle` | 无变化也无事可做 | 否 | 否 | 否（仍校验 `report.writable`，`dryRun` 时 `applied === false`） |

`report.writable !== true` 时一个字都不写并返回 `not-writable`；`gateOutcome !== 'done'` 但 `writable === true` 时照写、记 `gate-partial` 阻塞，不许把 partial 洗成 `done`。

### 关键常量与错误词表

| 常量 | 值 / 内容 | 作用 |
| --- | --- | --- |
| `APPLY_VERSION` | `1` | `ApplyResult.version` |
| `APPLY_WRITE_ROOTS` | `Object.freeze([WIKI_DIR, WIKI_ENTRY])` = `['.codewiki', 'CodeWiki.md']` | 写集、删除集、裁剪根、提交范围共用的白名单 |
| `APPLY_STAGES` | `['write', 'index', 'baseline', 'commit']` | 面板步骤条与日志顺序 |
| `APPLY_PROBLEM_KINDS` | `empty-target`、`absolute-target`、`escaping-target`、`out-of-scope`、`duplicate-target`、`bad-content` | 写集校验原子类别，统一以 `write-failed` 前缀 `[kind]` 进 problems |
| `APPLY_RESULT_KINDS` | `write-failed`、`index-failed`、`baseline-failed`、`commit-failed`、`commit-scope`、`not-writable`、`wiki-missing`、`gate-partial` | 落地结果问题类别 |
| `TO_CONTRACT_KIND` | 上述类别 → `quality-gate` / `index-failed` / `baseline-failed` / `commit-failed` | `toApplyBlockers` 映射为 `BLOCKER_KINDS`，未登记即抛错 |

### 索引与提交阶段对清理的验收

存量页被删除或修复后，索引与提交两步会反向校验清理是否真的成立：

- `cw init`：若 `.codewiki/_meta.yaml` 不存在且 `.codewiki/` 也不存在，先跑 `cw init`；若目录在而 `_meta.yaml` 缺失（人工破坏的半截状态），记 `wiki-missing` 拒绝自动初始化。
- `normalizeIndexLinksIn`：把 `_index.md` 中 `[[link|title]]` 链接头的 `\` 规范成 `/`；`ENOENT` 视为无索引可规范化，其余读写错误按 `index-failed` 整体回滚。
- `findArticlesMissingFromIndex(root, targets)`：以**本轮写集**而非 `written` 为基准，按 `isArticleProductPath` 取期望文章，比对 `_index.md` 中的 `[[目标|标题]]` 的路径段（只取 `[[` 到 `|` 或 `]`，避免标题里的 `]` 造成误判）。`cw index` 对 frontmatter 解析失败的文章会静默 `continue` 却仍返回 exit 0，这道比对消灭「缺页静默成功」。
- `commitWikiArtifacts` / `verifyCommitScope`：默认提交器只 `git add -- .codewiki CodeWiki.md :(exclude).codewiki/temp/dsh-leaf-checkpoint ...`、使用 `--no-verify`，拒绝无 HEAD、`MERGE_HEAD` / `CHERRY_PICK_HEAD` / `rebase-merge` / `rebase-apply`、未解决冲突、`.gitignore` 忽略目标、缺少 `user.name`/`user.email`；`defaultVerifyCommit` 用 `withQuotepathOff` 与 `git show --name-only --pretty=format: --first-parent <sha>` 反查实际提交路径，防止中文路径被误判与 merge commit 下空清单洗白越界检查。

## 关键流程：一次无源码变化却清理了残骸的轮次

```mermaid
sequenceDiagram
  participant O as 上层调用方（index.js）
  participant A as applyNativeOutput
  participant H as healExistingArticles / repairArticle
  participant S as 旧页扫描器族
  participant G as git / cw / 文件系统
  O->>A: applyNativeOutput(report, noChanges=true, deleteFiles, pruneRoots)
  A->>H: healExistingArticles(root, healSkip)
  H->>G: 读 .codewiki/**/*.md 并 inspectArticle
  G-->>H: error 级坏页清单
  H->>H: repairArticle → repair / drop
  H-->>A: repairs + drops
  A->>A: drops 并入 deleteFiles，计算 roundKind
  Note over A: roundKind = delete-only（或 normalize）
  A->>S: （调用方按扫描器结论提供 deleteFiles / pruneRoots）
  A->>A: checkWriteTargets + checkDeleteTargets + collectPruneTargets
  A->>G: capturePre（含 _index.md 与 _meta.yaml）
  A->>G: 写 repairs / 裁剪 pruneTargets / unlink deleteTargets / pruneEmptyDirs
  A->>G: cw index + normalizeIndexLinksIn + findArticlesMissingFromIndex
  alt 索引失败或缺页
    G-->>A: 失败
    A->>G: rollback() 恢复 pre-image（含被删页）
    A-->>O: outcome=failed, blockers=[index-failed]
  else 索引成立
    A->>A: 不推进基线（delete-only / normalize）
    A->>G: doCommit + verifyCommitScope
    G-->>A: sha / noChanges / 失败
    A->>A: toApplyBlockers(problems)
    A-->>O: ApplyResult（written / pruned / deleted / notes / blockers）
  end
```

## 失败语义与硬不变量

1. **写集/删除集封闭**：`checkTargetPath` 对空路径、绝对路径与盘符、`..` 上跳、白名单外路径一律拒；写集还拒 `content` 非字符串与同路径不同内容的重复投递，删除集拒绝目录目标。写集不完整时**整批拒写**，不做「跳过坏页」式部分落地；写与删共用同一把尺子，杜绝「写不许越界但删可以越界」的不对称。
2. **索引/基线失败即回滚**：写盘之后的 `cw init`、`cw index`、索引链接规范化、`findArticlesMissingFromIndex`、`cw meta update` 任一步失败，`rollback()` 逆序恢复 pre-image——包括本次修复/写入的文章、被裁剪的状态文件、被删除的存量页、`_index.md` 与 `_meta.yaml`。否则库里会留下「文章在索引没有」或「文章在基线已推进」的脏结构，且不会自愈。
3. **提交失败不回滚**：自动提交是入库最后一步，失败时文章与索引本身有效，只记 `commit-failed` 阻塞并如实返回 `partial`，绝不删掉有价值的产物；提交成立但 `verifyCommitScope` 发现 wiki 外路径时记 `commit-scope`。「未提交」在任何分支下都不许是 `done`。

## 真机教训与演进动因

| 现场 | 暴露的问题 | 本模块对应的机制 |
| --- | --- | --- |
| 0.14.0「1 篇成功 + 19 篇失败也报 done」 | 把「写成几篇」当成「入库成立」 | `applyNativeOutput` 四阶段逐项验收 + `toApplyBlockers` |
| 五个仓库六个卡在 `existing-bad-article`，最长落后 71 个提交 | 坏页只记账导致基线永不推进 | `healExistingArticles` 先修再删，`drop` 并入删除集 |
| `dsh-hindsight-on-demand` 42 篇全可写却 `written=0`，363 条死链 | 渲染规则改进后旧落地页未被重写，`noChanges` 无条件短路 | `findStaleLanded` + `sameContent` + `normalize` 轮 |
| `dsh-codewiki` 落地 92 页、树里 20 个模块，72 页残骸（128/129/508 条死链） | 聚类重构导致模块改名/合并，旧页源文件仍存在 | `findStaleModulePages`「不是本轮写的就删」 |
| Wxxy-CampusHub 11 篇描述性命名旧页 | 窄判据（title、flat、source_files 全失效）全不命中 | `findSupersededLegacyPages`「任一源码被接手」 |
| Wxxy-CampusLogin 58 篇修好、3 篇模型输出泄漏页 | 体检放在轮次之后则永远停在 `idle` | 体检前置，判 `drop` 进 `deleteFiles` 推动 `delete-only` |
| 中文模块名仓库误报 `commit-scope`、merge commit 下越界检查被洗白 | `git` 默认 quotepath 转义；`git show` 对 merge commit 默认空输出 | `decodeGitPaths` + `withQuotepathOff` + `--first-parent` |
| `.codewiki/../src` 绕过裁剪前缀检查 | 字符串前缀比对把整棵源码目录当过期状态删掉 | `collectPruneTargets` 复用 `checkTargetPath` |

## 与其他模块的关系

| 关联模块 | 交互内容 |
| --- | --- |
| [Wiki_Plan_Application,_Coverage,_and_Document_State](wiki-plan-application-coverage-and-document-state.md) | 父模块总览：三文件分层、三条硬不变量、四态轮次，以及「落地事务与自动提交」一节（`applyNativeOutput` 完整落地事务、`defaultRunCw`、自动提交与阻塞映射） |
| [Wiki_Plan_Application,_Coverage,_and_Document_State_mapping_coverage](wiki-plan-application-coverage-and-document-state-mapping-coverage.md) | `WIKI_DIR` / `WIKI_MODULES_REL` / `moduleSlug` 常量与模块树覆盖检查 |
| [Wiki_Plan_Application,_Coverage,_and_Document_State_native_state](wiki-plan-application-coverage-and-document-state-native-state.md) | 受管状态目录的 `pruneRoots` 来源与 `extraFiles` 同事务提交 |
| [Contract_Validation,_Quality_Gate,_and_Proofreading](contract-validation-quality-gate-and-proofreading.md) | `gateNativeOutput` 的 `report`；`BLOCKER_KINDS` 与 `checkRendered` 口径对齐 |
| [article_document_utilities](article-document-utilities.md) | `inspectArticle` / `NATIVE_ARTICLE_OPTS` / `parseFrontmatter` / `repairArticle` |
| [Engine_Execution_Orchestration](engine-execution-orchestration.md) | `runEngine` 与变化集决定是否进入落地；`source-missing` 与体检互补 |
| [Manifest,_Locking,_and_Workspace_Snapshots](manifest-locking-and-workspace-snapshots.md) | `writeLock` 保证落盘、裁剪与基线推进的互斥；快照提交参与基线判定 |
| [Workspace_Source_Analysis_and_Search_Foundation](workspace-source-analysis-and-search-foundation.md) | Python 分析运行时产出 `module_tree.json` 与依赖图，是旧页扫描器的权威输入 |
| [Extension_Host_Interface_and_Job_Control](extension-host-interface-and-job-control.md) | 生产环境注入异步 `runCw` 与 `autoCommitWiki`；面板按 `APPLY_STAGES` 与 `blockers` 展示进度 |