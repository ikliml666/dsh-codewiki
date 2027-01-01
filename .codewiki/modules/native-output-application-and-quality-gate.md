---
title: 原生输出采用门与落地器
type: module
source_files:
  - lib/engine/apply-plan.js
  - lib/engine/quality-gate.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Production_and_FSoft_Engine_Runtime/FSoft_Engine_JS_Runtime/Native_Output_Application_and_Quality_Gate.md
---
# 原生输出采用门与落地器

## 简介与定位

本模块是 FSoft 原生编译链的**阶段 3**，位于 Python 引擎交回 `docs` 树之后、产物真正写入仓库 `.codewiki/` 与根 `CodeWiki.md` 之前。它由两个文件组成，职责严格分离：

- `lib/engine/quality-gate.js`（**采用门**）：把「产物自洽」「目标格式契约」「基线可推进性」合成一份可机读的 `GateReport` 裁决，回答「这批产物能不能被 wiki 采用」。
- `lib/engine/apply-plan.js`（**落地器**）：在裁决给出 `writable=true` 之后，把写集原子地落盘、重建索引、推进基线并自动提交，回答「入库这件事是否真的成立」。

这一层独立存在的原因来自 0.14.0 的教训：此前把「写成几篇」当成「编译成立」，于是 1 篇成功 + 19 篇失败也报 `done`；后来把「裁决通过」当成「已交付」，又出现了写盘、`cw index`、`cw meta update`、自动提交四步各自失败而报告仍显示成功的缺陷。**裁决说可以入库，与入库真的成立，是两件事**；本模块把两者分别固化为可机读的裁决与落地结果。

本模块是 [FSoft_Engine_JS_Runtime](fsoft-engine-js-runtime.md) 的子模块。它依赖的公共常量、契约与工具分散在若干兄弟模块，本文只描述组合关系，不重复其实现细节：

| 依赖 | 来源模块 | 本模块使用的部分 |
| --- | --- | --- |
| `validateOutput`、`bodyLength`、`pageAliases` | [Engine_Entrypoint,_Result_Contract,_and_Output](engine-entrypoint-result-contract-and-output.md) | 产物自洽校验、空正文判定、页名别名表 |
| `BLOCKER_KINDS` | [Engine_Entrypoint,_Result_Contract,_and_Output](engine-entrypoint-result-contract-and-output.md) | 落地问题 → 契约阻塞原因的统一词表 |
| `WIKI_DIR`、`WIKI_ENTRY`、`WIKI_META_REL`、`WIKI_MODULES_REL`、`moduleSlug` | [Documentation_Mapping,_Proofreading,_and_Links](documentation-mapping-proofreading-and-links.md) | 写集白名单、模块树 slug 集合、状态路径 |
| `scanPageLinks`、`isExternalTarget` | [Documentation_Mapping,_Proofreading,_and_Links](documentation-mapping-proofreading-and-links.md) | 跨页链接重写与死链判定的统一扫描口径 |
| `inspectArticle`、`parseFrontmatter`、`fencesBalanced`、`stripCode`、`NATIVE_ARTICLE_OPTS` | [Article_and_Wiki_Document_Pipeline](article-and-wiki-document-pipeline.md) | 渲染后文章契约、存量文章体检、入口 frontmatter 剥离 |
| `repairArticle`、`repairFences` | [Article_and_Wiki_Document_Pipeline](article-and-wiki-document-pipeline.md) | 存量坏页「先修再删」、正文围栏就地修复 |
| `decodeGitPaths`、`withQuotepathOff`、`toPosix` | [Job_Persistence,_Logging,_and_Update_Stage_Support](job-persistence-logging-and-update-stage-support.md) | 中文路径提交校验、路径归一 |
| 工作区快照提交、增量凭据与受管状态目录 | [Native_Runtime_Lifecycle_and_Snapshot_State](native-runtime-lifecycle-and-snapshot-state.md) | `consumedInputCommit`、`inputCommit`、`extraFiles`、`pruneRoots` |
| `autoCommit`、`binaryPath`、`cw` 可执行文件 | [Build,_Packaging,_and_Configuration](build-packaging-and-configuration.md) | 阶段 4 注入的提交器与 `cw` 通道，`cordis.patch.yml`、`package.json` |

## 架构总览

```mermaid
flowchart TD
    A["FSoft 引擎交回 docs 树"] --> B["quality-gate.js: gateNativeOutput"]
    B --> B1["validateOutput: 产物自洽"]
    B --> B2["renderArticle + rewritePageLinks: 合成 frontmatter 并改写跨页链接"]
    B --> B3["inspectArticle: 目标格式契约"]
    B --> B4["assessBaseline: 已提交基线与 HEAD 对齐"]
    B1 & B2 & B3 & B4 --> C["GateReport: outcome / writable / baselineEligible / rendered"]
    C --> D["apply-plan.js: applyNativeOutput"]
    D --> E["写集与删除集校验: checkWriteTargets / checkDeleteTargets"]
    E --> F["capturePre: pre-image 快照"]
    F --> G["阶段 write: 写盘 + 裁剪受管状态 + 删除残骸"]
    G --> H["阶段 index: cw index + 链接规范化 + 收录校验"]
    H --> I["阶段 baseline: 仅在消化完所有变化时 cw meta update"]
    I --> J["阶段 commit: commitWikiArtifacts 或注入的 autoCommitWiki"]
    J --> K["verifyCommitScope: 反查提交路径范围"]
    K --> L["ApplyResult: applied / outcome / blockers / notes"]
    H -- "失败" --> R["rollback: restorePre 恢复旧内容并删除新建文件"]
    I -- "失败" --> R
    J -- "失败" --> M["记 commit-failed 阻塞, 不回滚产物"]
    K -- "越界" --> M
```

### 阶段对齐

`apply-plan.js` 的 `APPLY_STAGES = ['write', 'index', 'baseline', 'commit']` 是面板步骤条与日志的推进顺序，与 [Engine_Entrypoint,_Result_Contract,_and_Output](engine-entrypoint-result-contract-and-output.md) 中 `ENGINE_STAGES` 尾部的 `validate → index → baseline → commit` 一一对应。`gateNativeOutput` 产出裁决后，`applyNativeOutput` 按这四个阶段推进，并在 `ApplyResult` 中分别给出 `written`、`index`、`baseline`、`commit` 的事实字段。

## 采用门的三类问题与终态语义

`quality-gate.js` 的核心设计是把机读问题分成三类，避免「引擎被归咎于不是它的问题」或「wiki 陈旧状态被当成产品缺陷」：

- **defect（`GATE_DEFECT_KINDS`）**：本次引擎产物自身的问题，如 `missing-docs-dir`、`entry-missing`、`empty-body`、`article-missing`、`unmapped-page`、`source-missing`、`dead-link`、`article-contract`、`commit-mismatch`、`uncommitted-input`。处置：不算完整成功。
- **degradation（`GATE_DEGRADATION_KINDS`）**：产物可用但证据不足，如 `empty-module-tree`（whole-repository 模式 `module_tree={}`）、`no-source-evidence`（`source_files` 为空）、`missing-section` / `empty-section-optional`。处置：可以入库，但增量 ownership 不可信，因此**不得推进基线**。
- **stale（`GATE_STALE_KINDS`）**：既有 wiki 状态陈旧，不是本次产物的错，如 `baseline-behind-head`、`baseline-absent`、`baseline-uncommitted`。处置：如实报告；只有 `baseline-uncommitted` 阻止推进（把未提交状态固化成已提交基线是不可逆的记账错误）。

终态严格：**只有三类皆空且入口可读才算 `done`**；`writable` 由 `entry && entry.ok` 决定，`baselineEligible`（兼容字段 `canAdvanceBaseline`）只在 `outcome === 'done'` 时为真。`toQualityIssues` 把 gate 的结论转成 `update-record` 的 `qualityIssues`，保证阶段 4 的 `judgeOutcome` 路径不会因为「可写但 `source_files` 为空」而把证据降级洗成 `done`。

## 落地器的三条硬不变量

`apply-plan.js` 把「裁决说可以入库」变成「入库真的成立」，验收标准是三条不可退让的不变量：

1. **写集封闭**：只允许写 `.codewiki/` 整棵子树与仓库根 `CodeWiki.md`（`APPLY_WRITE_ROOTS`）。绝对路径、盘符、`..` 上跳、白名单外路径、重复且内容冲突的目标一律**整批拒写**，而不是跳过坏条目；写集不完整时部分写入等于制造一份没人关注的半成品。写集与删除集共用同一把尺子 `checkTargetPath`，避免「写不许越界但删可以越界」。
2. **索引/基线失败即回滚**：文章写盘后，`cw index`、`_index.md` 链接规范化、索引收录校验（`findArticlesMissingFromIndex`）或 `cw meta update` 任一失败，必须按 pre-image 恢复磁盘原状（旧内容写回、新建文件删除、`_index.md` 与 `_meta.yaml` 恢复，必要时移除本次新建的 `.codewiki/` 目录）。否则会留下「文章在、索引没有」或「文章在、基线已推进」的脏库，而脏库永远不会自愈。
3. **提交失败不回滚**：自动提交是「产物入库」的最后一步，失败时文章本身是好的，只记 `commit-failed` 阻塞并如实返回；与索引/基线相反，绝不因为提交失败删除有价值的文章。

依赖注入是刻意设计：`applyNativeOutput` 不 import 插件主入口 `index.js`（避免单测为测一个写盘函数拉起宿主服务与 webServer），`runCw` / `commit` / `normalizeIndexLinks` / `verifyCommit` 均可通过 `deps` 注入；但默认自带同语义的 `defaultRunCw` 与 `commitWikiArtifacts`，避免「没注入就不提交」把未入库产物报成 `done`。`commitWikiArtifacts` 的安全边界逐条对齐 `autoCommitWiki`：只 `git add -- .codewiki CodeWiki.md`、`--no-verify`、不 amend 不 push、无 HEAD / 合并或变基进行中 / 未解决冲突 / 被 `.gitignore` 忽略 / 未配置 `user.name` 或 `user.email` 一律拒绝；提交成立后由 `verifyCommitScope` 用 `git show --name-only --pretty=format: --first-parent <sha>` 反查路径范围（配合 `-c core.quotepath=false` 与 `decodeGitPaths` 处理中文路径，用 `--first-parent` 覆盖 merge commit）。

## 存量治理与无变化轮

落地层还承担「清理库里残骸」的职责，因为 `gateNativeOutput` 只体检本轮产物：

- `healExistingArticles` / `auditExistingArticles`：按与 `checkRendered` 一致的 `NATIVE_ARTICLE_OPTS` 口径扫描存量文章，能修的经 `repairArticle` 修复后并进写集，正文是模型输出泄漏的判 `drop` 并进删除集；修好才能修掉「基线永久不推进」的死循环。
- `findOrphanPages`：`source_files` 非空且全部失效的模块页（保守判据，空 `source_files` 不算孤儿）。
- `findStaleModulePages`：扫描 `.codewiki/modules/` 下页名对不上当前 `module_tree.json` 中任何模块 slug 的原生页（模块是 flat 布局，嵌套页也算残留；空树/整仓模式不适用）。
- `findSupersededLegacyPages`：无 `fsoft_page`、`type=module`，且 `source_files` 至少一个已被当前树认领的旧页，覆盖聚类改名/合并后的残骸。
- `findDeprecatedConceptPages`：整体清理 Node 通道遗留的 `.codewiki/concepts/` 目录（`learnings/` 与 `decisions/` 手工目录不在清理范围）。

无变化轮收成四态互斥枚举 `roundKind`：`normal`（有变化，写文章并推基线）、`normalize`（无变化但有落地页与当前渲染规则不符，重写这些页但不推基线）、`delete-only`（无变化但有待删残骸，只删+索引，不推基线）、`idle`（无变化也无事可做，整轮短路且 `dryRun` 仍返回 `applied=false`）。`noChanges=true` 时不会无条件短路——残骸清理与渲染规则规范化都只有落地器能在同事务中完成。

## 子模块概览与文档导航

| 子模块文档 | 核心组件 | 职责 |
| --- | --- | --- |
| [采用门：产物渲染、契约校验与基线裁决](native-output-application-and-quality-gate-quality-gate.md) | `gateNativeOutput`、`isWikiOnly`、`toQualityIssues` | `defect`/`degradation`/`stale` 三类问题分流、`renderArticle` 与跨页链接重写、已提交基线裁决、`toContractBlockers` / `toQualityIssues` 适配 |
| [落地器：写集封闭、原子回滚与自动提交](native-output-application-and-quality-gate-apply-plan.md) | `applyNativeOutput`、`defaultRunCw`、`isArticleProductPath`、`findOrphanPages`、`findStaleModulePages`、`findSupersededLegacyPages`、`findDeprecatedConceptPages` | 写集/删除集白名单、pre-image 与回滚、四阶段事务、内置提交器与作用域反查、存量治理与无变化轮 |

两者的数据流为 `gateNativeOutput` 产出 `GateReport`（含 `rendered`、`writable`、`baselineEligible`）→ `applyNativeOutput` 依此决定写集、轮次与是否推进基线，并通过 `toQualityIssues` / `toApplyBlockers` 将两类问题统一汇入 `BLOCKER_KINDS` 契约词表。

## 配置与运行环境

`cordis.patch.yml` 中与本阶段相关的配置项包括 `autoCommit`（默认开，编译完成后自动提交 wiki 产物）、`binaryPath`（`cw` 可执行文件路径，留空时优先 `PATH`、再回退插件自带 `bin/cw.exe`）、`nativeEngine`（默认 `true`，交给 FSoft Python 引擎）以及 `nativeEnginePython` / `nativeEngineEntry` / `nativeEngineTimeoutMs`。`apply-plan.js` 的 `cwBinary` 默认取 `deps.cwBinary ?? process.env.DSH_CODEWIKI_CW ?? 'cw'`，`runCw` 默认以 `spawnSync`（120000ms 超时）同步执行，阶段 4 由插件注入异步 `runCw`。

打包清单见 `package.json`：`main` 为 `index.js`，`files` 包含 `lib`、`bin/cw.exe`、`bin/cw`、`docs` 与 `tools/fsoft-engine/setup-env.sh`，`engines.node` 要求 `>=24.9.0`，`dsh` 要求 `>=0.2.0-rc.0 <0.5.0-0`。依赖可通过 bundle patch 合并到 profile，配置覆盖方式见 `cordis.patch.yml` 头部注释。
