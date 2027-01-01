---
title: 引擎计划应用与输出选择
type: module
source_files:
  - lib/engine/apply-plan.js
  - lib/engine/output.js
tags: []
generated_by: fsoft-native
fsoft_page: Wiki_generation_and_quality_engine/Engine_orchestration_and_execution/Engine_plan_application_and_output_selection.md
---
# 引擎计划应用与输出选择

## 1. 模块定位与目的

本模块是 `@ikliml666/dsh-codewiki` 编译流水线中承上启下的两段，对应 `package.json` 所描述的「增量编译 + 文章契约闸门之后才落盘」的安全边界：

- **阶段 2（产物解析与写集计划）**：`lib\engine\output.js` 把 FSoft 引擎产出的 `docs` 目录读成结构化事实，交给 `mapping.js` 做映射，再以可机读的 `problems` 校验产物自洽性。它只回答「产物自身是否自洽」，绝不重新聚类、改写正文或臆造 `source_files`。
- **阶段 3（落地器）**：`lib\engine\apply-plan.js` 在质量门 `gateNativeOutput` 给出采用裁决（`report`）之后，把产物真正写进仓库：`写盘 → cw index → cw meta update（基线）→ 自动提交`，并在每一步失败时按三条硬不变量决定回滚与否。

模块存在的核心理由（源自 0.14.0 的教训）：「裁决说这批页可以入库」与「入库这件事真的成立了」是两回事。写盘、索引、基线、提交四步各自都可能失败；把「写成几篇」当成「成立」，曾导致 1 篇成功 + 19 篇失败仍报 `done`。本模块把「产物真的生效」变成可断言、可回滚的事实。

## 2. 在整体系统中的位置

```mermaid
flowchart LR
  subgraph P1["阶段 0/1：执行与生成"]
    E["FSoft 引擎进程<br/>lib/engine/client.js runEngine"]
    D["docs 目录<br/>overview.md + 模块页 + 四个 JSON"]
  end
  subgraph P2["阶段 2：本模块 output.js"]
    O["collectOutput / buildWritePlan / validateOutput"]
  end
  subgraph P3["阶段 2.5：质量门"]
    G["gateNativeOutput<br/>lib/engine/quality-gate.js"]
  end
  subgraph P4["阶段 3：本模块 apply-plan.js"]
    A["applyNativeOutput"]
  end
  subgraph P5["仓库产物"]
    W[".codewiki/ 与根 CodeWiki.md"]
    I["_index.md 与 _meta.yaml"]
    C["git commit"]
  end
  E --> D --> O --> G --> A
  A --> W --> I --> C
```

相关模块文档（不重复其细节）：

- 执行客户端与进程生命周期：[Engine_execution_client_and_process_lifecycle.md](engine-execution-client-and-process-lifecycle.md)
- 结果契约与 blocker 词表：[Engine_result_contract_validation.md](engine-result-contract-validation.md)
- 引擎清单、原生状态与工作区快照：[Engine_manifest,_native_state,_and_workspace_snapshots.md](engine-manifest-native-state-and-workspace-snapshots.md)
- 质量门、文章契约与映射规则：[Engine_documentation_quality_and_mapping.md](engine-documentation-quality-and-mapping.md)
- FSoft Python 运行时：[Fsoft_Engine_Python_runtime.md](fsoft-engine-python-runtime.md)
- 共享的文章契约、路径解码与作业状态工具：[Wiki_article,_change-set_and_job_state_helpers.md](wiki-article-change-set-and-job-state-helpers.md)
- 构建、补丁与环境配置：[Build,_patch,_manifest_and_environment_configuration.md](build-patch-manifest-and-environment-configuration.md)

## 3. 架构总览与三条硬不变量

`lib\engine\apply-plan.js` 是整条流水线的唯一验收标准，围绕三条不变量设计：

| 不变量 | 含义 | 失败时的处置 |
| --- | --- | --- |
| 1. 写集封闭 | 只允许写 `.codewiki/` 整棵子树与仓库根 `CodeWiki.md`（`APPLY_WRITE_ROOTS`）；绝对路径、盘符、`..` 上跳、白名单外路径一律**整批拒写**，不是跳过单条 | 写集不完整时拒绝一切写入，避免产生没人在意的半成品 |
| 2. 索引/基线失败即回滚 | 文章写盘后 `cw index` 或 `cw meta update` 失败，磁盘必须回到应用前：旧文章内容原样写回、新建文件删除、`_index.md` 与 `_meta.yaml` 恢复 pre-image | 整体回滚，杜绝「文章在、索引没有」或「基线已推进」的脏库 |
| 3. 提交失败不回滚 | 自动提交是产物入库的最后一步；它失败时文章本身是好的、有用的 | 只记 `commit-failed` 阻塞并如实返回，绝不删掉有价值的文章 |

写集与删除集共用同一把尺子 `checkTargetPath`（归一化、上跳判定、白名单），避免「写不许越界但删可以越界」这类不对称缺陷；受管状态目录的裁剪根 `collectPruneTargets` 也复用同一判据。

```mermaid
flowchart TD
  R["report = gateNativeOutput()"] --> W{"report.writable === true?"}
  W -->|否| NF["not-writable → failed，零写入"]
  W -->|是| K{"gateOutcome !== done?"}
  K -->|是| GP["记 gate-partial，照写但不算消化完"]
  K -->|否| C1["收集写集：文章 + 入口 + extraFiles + 修复页"]
  GP --> C1
  C1 --> CK{"checkWriteTargets 通过?"}
  CK -->|否| REJ["整批拒写 → failed"]
  CK -->|是| DRY{"dryRun?"}
  DRY -->|是| PREV["只返回预览，applied=false"]
  DRY -->|否| PRE["capturePre：写集 + 裁剪 + 删除 + _index.md + _meta.yaml"]
  PRE --> INIT{"_meta.yaml 存在?"}
  INIT -->|否| CIW["cw init 建库骨架"]
  INIT -->|是| WR["写盘 + 裁剪过期状态 + 删除孤儿页"]
  CIW --> WR
  WR --> IX["cw index + 链接规范化 + 索引收录校验"]
  IX -->|失败| RB["restorePre 逆序回滚 → index-failed"]
  IX -->|成功| BL{"shouldAdvance?"}
  BL -->|是| MU["cw meta update"]
  BL -->|否| SK["跳过基线推进"]
  MU -->|失败| RB2["restorePre 逆序回滚 → baseline-failed"]
  MU -->|成功| CM["自动提交 commitWikiArtifacts / 注入的 commit"]
  SK --> CM
  CM --> VS["verifyCommitScope 反查提交路径"]
  VS -->|越界| CS["commit-scope 阻塞，不回滚"]
  VS -->|失败| CF["commit-failed 阻塞，不回滚"]
  VS -->|通过| DONE["outcome = done / partial"]
```

### 关键常量与词表

- `APPLY_VERSION = 1`；`APPLY_STAGES = ['write', 'index', 'baseline', 'commit']`（面板步骤条与日志按此顺序对齐）。
- `APPLY_PROBLEM_KINDS`：`empty-target`、`absolute-target`、`escaping-target`、`out-of-scope`、`duplicate-target`、`bad-content`（写集校验，统一记为 `write-failed` 并把原子类别保留在 detail 前缀里）。
- `APPLY_RESULT_KINDS`：`write-failed`、`index-failed`、`baseline-failed`、`commit-failed`、`commit-scope`、`not-writable`、`wiki-missing`、`gate-partial`。经 `toApplyBlockers` 映射到契约 `BLOCKER_KINDS`（`quality-gate` / `index-failed` / `baseline-failed` / `commit-failed`），未登记的 kind 会直接抛错。
- `OUTPUT_PROBLEM_KINDS`（`output.js`）：`missing-docs-dir`、`missing-metadata`、`missing-module-tree`、`empty-module-tree`、`bad-json`、`entry-missing`、`empty-body`、`article-missing`、`unmapped-page`、`source-missing`、`dead-link`。

### 依赖注入边界

`apply-plan.js` **不 import `index.js`**（插件主入口会连带拉起宿主服务与 webServer，单测会变成「为了测一个写盘函数启动整个插件」）。`deps` 支持注入 `runCw`、`commit`、`normalizeIndexLinks`、`verifyCommit`、`cwBinary`、`jobId`；生产由 `index.js` 注入异步 `runCw` 与分支合并式的 `autoCommitWiki`，测试注入桩。默认通道自带同语义实现：`defaultRunCw`（同步 `spawnSync`，默认 120000ms）与 `commitWikiArtifacts`（安全边界逐条对齐 `autoCommitWiki`）。

`commitWikiArtifacts` 的边界：只 `git add -- .codewiki CodeWiki.md` 中磁盘存在的路径；拒绝非 git 仓库、无 HEAD、`MERGE_HEAD` / `CHERRY_PICK_HEAD`、`rebase-merge` / `rebase-apply` 进行中、未解决冲突、被 `.gitignore` 忽略、缺 `user.name`/`user.email`；`--no-verify` 跳过仓库钩子；不 amend 不 push；`errText` 优先提取 `error:`/`fatal:` 行以免被 CRLF 警告淹没；路径清单经 `withQuotepathOff` + `decodeGitPaths` 解码；文章数按 `isArticleProductPath` 统计正式文章 `.md`。`verifyCommitScope` 以 `git show --name-only --pretty=format: --first-parent <sha>` 反查提交内容，把 pathspec 安全边界变成可断言事实（`--first-parent` 用于 merge commit 场景，避免空清单把越界检查洗白）。

## 4. 子模块概览与交叉引用

本模块拆分为两份详细子模块文档，其余落地事务内容直接在本页第 5–7 节说明：

- [引擎产物解析与输出自洽校验（output.js）](engine-plan-application-and-output-selection-output-parsing.md)：对应 `lib\engine\output.js` 的 `add` 所在文件，详述 `collectOutput`、`buildWritePlan`、`bodyLength`、`relativeLinks`、`pageAliases`、`overviewStaleLinks`、`validateOutput` 与 `OUTPUT_PROBLEM_KINDS` 的读取、映射和死链判定规则。
- [遗留页清理与方案落地事务（Engine_plan_application_and_output_selection_legacy_cleanup）](engine-plan-application-and-output-selection-legacy-cleanup.md)：对应 `lib\engine\apply-plan.js`，详述 `findDeprecatedConceptPages`、`findOrphanPages`、`findStaleModulePages`、`findSupersededLegacyPages` 四类残骸探测器、`auditExistingArticles` / `healExistingArticles` 存量体检，以及 `applyNativeOutput`、`checkWriteTargets` / `checkDeleteTargets` / `collectPruneTargets`、`capturePre` / `restorePre`、`defaultRunCw`、`commitWikiArtifacts`、`verifyCommitScope`、`toApplyBlockers`、`isArticleProductPath` 与 `findArticlesMissingFromIndex` 组成的事务编排与回滚矩阵。

与本页的关系：本页给出阶段 2/3 的定位、架构总览、不变量、轮次枚举与跨模块协作；产物自洽性细节见第一份子页，遗留清理与完整事务细节见第二份子页。

## 5. 关键流程与数据流

### 5.1 轮次枚举与无变化短路

`applyNativeOutput` 把一轮的生命周期收成四个互斥取值，每个分支只读一次 `roundKind`：

| roundKind | 触发条件 | 行为 |
| --- | --- | --- |
| `normal` | `noChanges=false` | 写文章（仅 `defects===0`）、推进基线 |
| `normalize` | 无变化，但 `findStaleLanded` 找到与当前渲染规则不一致的落地页 | 全写 `rendered` 页（含缺陷页），与索引同事务提交，不推进基线 |
| `delete-only` | 无变化，只剩 `deleteFiles` 待清理 | 一件都不写，只删 + 索引，不推进基线 |
| `idle` | 无变化也无事可做 | 整轮短路，不写文章、不跑 cw、不提交 |

两个短路例外是真实事故驱动的：源码无变化 ≠ 库里没有残骸（`delete-only`），源码无变化 ≠ 落地页符合最新渲染规则（`normalize`）。存量体检 `healExistingArticles` 特意放在轮次判定**之前**：判 `drop` 的页要进删除集，而删除集决定轮次，否则库里只剩泄漏页的仓库会永远停在 `idle`。`idle` 轮依然受 `dryRun` 约束（`applied: !dryRun`），且不会跳过体检结论的记录。

### 5.2 索引收录与存量体检

`cw index` 退出码 0 只表示「索引文件写成功」，不表示「文章被收录」：`vendor/codewiki/src/main.rs:236-256` 逐篇 `frontmatter::parse`，解析失败就静默 `continue`。因此：

1. `findArticlesMissingFromIndex` 以**本轮写集 `targets`**（而非实际重写的 `written`）为基准，只解析 `_index.md` 中 `[[` 到 `|`/`]` 之间的链接头（标题里可能含 `]`），跳过 `_` 开头文件；缺页即按 `index-failed` 整体回滚。
2. `auditExistingArticles` 扫描 `.codewiki/` 下所有非 `_` 开头的存量 `.md`，与 `quality-gate.js` 的 `checkRendered` 用同一套口径（`requiredSections: []`、`allowEmptySourceFiles`、`fsImpl: null`），只取 `error` 级，跳过本轮裁决与删除集里已出现过的页。
3. `healExistingArticles` 调用 `lib\article-repair.js` 的 `repairArticle`：能修的（`repair`）并入写集与文章同批写入、同批索引；修不动的（`drop`，正文是模型输出泄漏）并入删除集，原文保留在 git 历史里。

### 5.3 内容等价与回滚细节

`sameContent` 忽略 CRLF/LF 差异，同时用于 `findStaleLanded`（判断哪些页真需要按新渲染规则重写）与 `writeAll`（内容等价则跳过重写，避免 mtime 抖动与空写触发假提交）。`capturePre` 严格区分「读不到」与「不存在」（`ENOENT`/`EISDIR` 之外抛错），避免回滚时把 `EBUSY`/`EPERM` 的真实文件误删；`restorePre` 逆序恢复，恢复失败逐条记入 notes。若整个 `.codewiki/` 是本次才出现的，回滚还会删掉空壳目录。

### 5.4 残骸识别的四类判据

| 函数 | 判据 | 保守性 |
| --- | --- | --- |
| `findOrphanPages` | `source_files` 非空且**每一个**在仓库里都已不存在 | 空 `source_files` 是「无归属证据」而非「全部失效」，跳过；任一文件存在即非孤儿 |
| `findStaleModulePages` | 当前 `module_tree` 非空；页名 slug 不在 live 模块集合中，或虽同名但位于嵌套目录（原生页永远 flat） | 整仓模式（`module_tree={}`）返回 `[]`，避免凭名字删光正文 |
| `findSupersededLegacyPages` | 页名不在当前树 + 无 `fsoft_page` + `type: module` + 至少一个 `source_files` 已被当前树模块认领（`findCoveredSource` 取「任一命中」） | 覆盖描述性 title、平铺在 `modules/` 根下的旧页；每个被删页在 notes 里点名并附接手源码路径 |
| `findDeprecatedConceptPages` | `.codewiki/concepts/` 整目录清理（原生通道只产 `modules/` 与根入口） | `learnings/` 与 `decisions/` 不在自动清理范围，避免删人工内容 |

## 6. 时序图：一次完整落地

```mermaid
sequenceDiagram
  participant G as quality-gate.js
  participant A as apply-plan.js
  participant FS as 仓库文件系统
  participant CW as cw 二进制
  participant GT as git

  G->>A: applyNativeOutput(repoRoot, report, extraFiles, pruneRoots, deleteFiles)
  A->>A: healExistingArticles / roundKind 判定
  A->>A: checkWriteTargets + checkDeleteTargets + collectPruneTargets
  A->>FS: capturePre(写集 + 裁剪 + 删除 + _index.md + _meta.yaml)
  A->>CW: cw init（仅 _meta.yaml 缺失且 .codewiki 不存在）
  A->>FS: writeAll + 裁剪过期状态 + 删除孤儿页
  A->>CW: cw index
  A->>FS: normalizeIndexLinksIn + findArticlesMissingFromIndex
  alt 索引或收录失败
    A->>FS: restorePre 逆序回滚
    A-->>G: outcome=failed, index-failed, rolledBack=true
  else 索引通过
    opt roundKind = normal 且 shouldAdvance
      A->>CW: cw meta update
      alt 基线失败
        A->>FS: restorePre 逆序回滚
        A-->>G: outcome=failed, baseline-failed, rolledBack=true
      end
    end
    A->>GT: commitWikiArtifacts / 注入 commit
    A->>GT: verifyCommitScope（git show --first-parent）
    A-->>G: ApplyResult（blockers 由 toApplyBlockers 映射）
  end
```

## 7. 与相邻模块的协作

- `output.js` 的 `buildWritePlan` 调用 `lib\engine\mapping.js::mapFsoftOutput` 完成四条硬映射规则，本模块不重复实现映射；映射细节见 [Engine_documentation_quality_and_mapping.md](engine-documentation-quality-and-mapping.md)。
- `gateNativeOutput`（同上游页面）消费 `validateOutput` 的 `collected` 与 `mapped`，读取 `metadata.generation_info.commit_id` 判产物对应哪个 commit，并生成 `rendered`（含 `defects` 计数），供 `applyNativeOutput` 按轮次选用。
- `toApplyBlockers` 保证落地问题落在 `lib\engine\contract.js::BLOCKER_KINDS` 枚举内，供面板与终态判定消费；契约细节见 [Engine_result_contract_validation.md](engine-result-contract-validation.md)。
- 路径解码 `decodeGitPaths`、`withQuotepathOff`、`toPosix`，文章契约 `parseFrontmatter` / `inspectArticle` / `NATIVE_ARTICLE_OPTS`，以及修复器 `repairArticle` 来自 [Wiki_article,_change-set_and_job_state_helpers.md](wiki-article-change-set-and-job-state-helpers.md)。
