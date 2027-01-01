---
title: 原生产物落地与清理（native_output_application_and_cleanup）
type: module
source_files:
  - lib/engine/apply-plan.js
  - lib/engine/output.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_production_workflow/Engine_orchestration_and_quality_control/native_output_validation_and_quality/native_output_application_and_cleanup.md
---
# 原生产物落地与清理（native_output_application_and_cleanup）

## 简介与定位

本模块负责 FSoft 原生编译流水线的**产物解析校验（阶段 2）**与**原子落地及清理（阶段 3）**，代码位于 `lib/engine/output.js` 与 `lib/engine/apply-plan.js`。

它在整条流水线中的位置是：[质量门 `gateNativeOutput`](engine-result-contract-and-quality-gate.md) 给出采用裁决（`report`）之后、产物真正进入仓库之前。之所以必须单独成层，是因为「裁决说这批页可以入库」和「入库这件事真的成立了」是两回事——中间还有写盘、`cw index`、`cw meta update`、自动提交四步，每一步都可能失败；历史上把「写成几篇」当成「成立」，导致 1 篇成功、19 篇失败仍上报 `done`。

核心职责：

- **读与映射**：把引擎 `docs` 目录读成结构化事实（页清单 + 四个 JSON），交由 `lib/engine/mapping.js` 按冻结的四条硬规则映射成写集计划，再校验产物自身是否自洽（见 [产物映射与文档状态](workspace-manifest-and-documentation-state.md)）。
- **原子落地**：`applyNativeOutput` 依次执行写盘 → `cw index` → 基线推进 → 自动提交，并遵守三条硬不变量（见下文）。
- **存量清理与自愈**：扫描并处置残留/孤儿/废弃页面与坏页，裁剪过期受管状态，避免已删页复活、死链与基线永久卡死。

本模块与相邻模块的边界：

| 阶段 | 模块/文件 | 职责 | 文档 |
| --- | --- | --- | --- |
| 0 | `lib/engine/mapping.js` 等 | 模块树索引与页名映射规则 | [workspace_manifest_and_documentation_state.md](workspace-manifest-and-documentation-state.md) |
| 1 | `lib/engine/client.js` 等 | 引擎进程执行与桥接 | [engine_execution_and_bridges.md](engine-execution-and-bridges.md) |
| 2 | `lib/engine/output.js` | 产物读取、写集计划、自洽校验 | 本页及子模块 |
| 2.5 | `lib/engine/contract.js`、`lib/engine/quality-gate.js` | 结果契约与采用裁决 | [engine_result_contract_and_quality_gate.md](engine-result-contract-and-quality-gate.md) |
| 2.6 | `lib/engine/proofread.js`、`lib/engine/wiki-links.js` | 页面校对与链接完整性 | [page_proofreading_and_link_integrity.md](page-proofreading-and-link-integrity.md) |
| 3 | `lib/engine/apply-plan.js` | 原子落地、回滚、清理 | 本页及子模块 |

## 三条硬不变量

`apply-plan.js` 唯一的验收标准：

1. **写集封闭**：只允许写 `.codewiki/` 整棵子树与仓库根 `CodeWiki.md`（`APPLY_WRITE_ROOTS = Object.freeze([WIKI_DIR, WIKI_ENTRY])`）。绝对路径、盘符、`..` 上跳、白名单外路径一律**整批拒写**，而不是跳过坏条目——写集不完整时的部分写入等于制造一份没人关注的半成品。删除集与裁剪根复用同一把尺子 `checkTargetPath`，杜绝「写不许越界但删可以越界」的不对称缺陷。
2. **索引/基线失败即回滚**：文章写盘后 `cw index` 或 `cw meta update` 失败，磁盘必须回到应用前的样子（旧内容原样写回、新建文件删掉、`_index.md` 与 `_meta.yaml` 恢复 pre-image，必要时删除本次新建的 `.codewiki/` 空壳目录）。否则库里会留下「文章在、索引没有」或「文章在、基线已推进」的脏结构，下次编译会在脏库上误判「已消化」，而脏库永远不会自愈。
3. **提交失败不回滚**：自动提交是「产物入库」的最后一步，它失败时文章本身是好的、有用的（与索引/基线相反）。因此只记 `commit-failed` 阻塞并如实返回，绝不因提交失败删掉有价值的文章；同时「未提交」在任何分支下都不允许上报为 `done`。

## 架构概览

```mermaid
flowchart TD
    A["FSoft 引擎产物 docs/"] --> B["阶段 2：output.js<br/>collectOutput / buildWritePlan / validateOutput"]
    B -->|"mapped + collected + problems"| C["阶段 2.5：gateNativeOutput<br/>采用裁决 report"]
    C -->|"report（writable / rendered / entry）"| D["阶段 3：applyNativeOutput"]
    B -.->|"映射规则"| M["mapping.js<br/>mapFsoftOutput / moduleSlug"]
    C -.->|"契约词表"| K["contract.js<br/>BLOCKER_KINDS"]
    D --> E["checkWriteTargets / checkDeleteTargets<br/>写集与删除集白名单校验"]
    D --> F["清理扫描器<br/>findOrphanPages / findStaleModulePages<br/>findSupersededLegacyPages / findDeprecatedConceptPages"]
    D --> G["healExistingArticles<br/>存量坏页先修再删"]
    E --> H["四阶段事务：write → index → baseline → commit"]
    F --> H
    G --> H
    H --> I["仓库：.codewiki/ 与根 CodeWiki.md"]
    H -.->|"注入 deps"| J["index.js：runCw / autoCommitWiki"]
    H -.->|"回滚"| R["restorePre：恢复 pre-image"]
```

### 依赖注入边界

`apply-plan.js` **不 import `index.js`**（插件主入口，加载它会连带拉起宿主服务与 webServer，单测就变成「为了测一个写盘函数启动整个插件」）。`runCw`、`commit`、`normalizeIndexLinks`、`verifyCommit`、`cwBinary`、`gitCommitMessage`、`jobId` 全部通过 `deps` 注入：生产由 `index.js` 注入异步 `runCw` 与分支合并式 `autoCommitWiki`，测试注入桩。

但「可注入」不等于「默认什么都不做」：默认自带同语义的 `defaultRunCw`（同步 `spawnSync`，返回 `{exitCode, stdout, stderr, timedOut}`，签名与生产注入一致）与 `commitWikiArtifacts` 小提交器，其安全边界逐条对齐 `autoCommitWiki`（只 add `.codewiki` 与 `CodeWiki.md`、不 amend 不 push、合并冲突与无 HEAD 一律拒绝、加 `--no-verify` 避开仓库钩子）。这样阶段 3 独立运行时也不会出现「只落盘不入库却报 done」。

## 落地事务流程

```mermaid
flowchart TD
    S["applyNativeOutput 入口"] --> Q{"noChanges？"}
    Q -->|"否"| N["roundKind = normal"]
    Q -->|"是"| T["findStaleLanded：比对磁盘与当前渲染规则"]
    T -->|"有偏离"| NZ["roundKind = normalize<br/>重写文章，不推基线"]
    T -->|"无偏离"| DQ{"deleteFiles 非空？"}
    DQ -->|"是"| DO["roundKind = delete-only<br/>只删 + 索引，不推基线"]
    DQ -->|"否"| ID["roundKind = idle<br/>短路返回 done"]

    N --> W1
    NZ --> W1
    DO --> W2
    W1["report.writable === true？"] -->|"否"| FAIL1["not-writable → failed"]
    W1 -->|"是"| W2["收集 items：rendered 文章 + extraFiles + 入口 + heal.repairs"]
    W2 --> W3["checkWriteTargets：整批校验"]
    W3 -->|"有问题"| FAIL2["write-failed → 整批拒写"]
    W3 -->|"dryRun"| PREVIEW["返回预览：applied=false"]
    W3 -->|"通过"| PRE["capturePre：写集 + 裁剪 + 删除 + _index.md + _meta.yaml"]
    PRE --> INIT{"_meta.yaml 存在？"}
    INIT -->|"不存在且无 .codewiki"| CW1["cw init"]
    INIT -->|".codewiki 存在但缺 meta"| FAILM["wiki-missing → failed"]
    INIT -->|"存在"| WR
    CW1 -->|"失败"| RB["rollback → restorePre"]
    CW1 -->|"成功"| WR["写盘 writeAll + 裁剪 pruneTargets + 删除 deleteTargets"]
    WR -->|"异常"| RB
    WR --> IX["cw index + normalizeIndexLinksIn"]
    IX -->|"失败"| RB
    IX --> IXC{"findArticlesMissingFromIndex<br/>本轮写集全部收录？"}
    IXC -->|"缺页"| RB
    IXC -->|"齐全"| BL{"roundKind === normal 且<br/>canAdvanceBaseline？"}
    BL -->|"否"| CM
    BL -->|"是"| BU["cw meta update"]
    BU -->|"失败"| RB
    BU -->|"成功"| CM["自动提交 doCommit + verifyCommitScope"]
    CM -->|"不回滚"| END["汇总 outcome 与 blockers"]
    CM -->|"commit-failed / commit-scope"| END
    RB --> ENDRB["rolledBack=true → failed"]
```

### 轮次枚举与关键判定

`roundKind` 把早先散在五处的三个布尔组合收成四个互斥取值，每个分支只读一次：

| 取值 | 条件 | 行为 |
| --- | --- | --- |
| `normal` | `noChanges=false` | 写文章、写状态、推进基线、提交 |
| `normalize` | 无变化但 `findStaleLanded` 非空 | 全写渲染页（含缺陷页）对齐当前渲染规则，不推基线 |
| `delete-only` | 无变化但有待删残留页 | 一件不写，只删 + 索引，不推基线 |
| `idle` | 无变化也无事可做 | 整轮短路，不做写盘/索引/基线/提交 |

关键辅助判据：

- `sameContent(a, b)` 归一化 CRLF/LF 后比对内容，同时用于 `findStaleLanded` 与 `writeAll`，避免仅行尾不同的页面制造无意义 diff 与假提交。
- `findArticlesMissingFromIndex(repoRoot, targets)` 以**本轮写集 `targets`**（而非 `written`）为基准，解析 `_index.md` 中 `[[link|title]]` 的链接头（不受 title 中的 `]` 干扰），防止 `cw index` 因 frontmatter 解析失败静默跳过文章（exitCode 仍为 0）造成「缺页静默成功」。
- `verifyCommitScope` 用 `git show --name-only --pretty=format: --first-parent` 反查实际提交路径，并配合 `decodeGitPaths` 与 `-c core.quotepath=false`，保证中文路径与 merge commit 场景下白名单检查不被洗白。
- `toApplyBlockers` 将落地问题类别映射到契约的 `BLOCKER_KINDS`（`write-failed`/`not-writable`/`gate-partial` → `quality-gate`，`index-failed`/`wiki-missing` → `index-failed`，`baseline-failed` → `baseline-failed`，`commit-failed`/`commit-scope` → `commit-failed`），并对未登记类别抛错，避免面板与终态判定同时失明。

### 失败与终态语义

- `gateOutcome !== 'done'` 但 `writable=true`：照写可用页，记 `gate-partial`，落地器**不许**把 gate 的 partial 洗成 `done`。
- 提交成立但混入 wiki 外路径：记 `commit-scope`，不回滚。
- `noChanges` 成立：不算失败，但也不宣称「已入库」。
- `done()` 统一合成 `blockers`、`ok`、`baselineAdvanced`（`baseline?.advanced === true` 的落地事实）、`canAdvanceBaseline`（`applied && baselineAdvanced` 的兼容字段）与 `finishedAt`。

## 清理与存量自愈

```mermaid
flowchart LR
    A[".codewiki/modules/ 存量页"] --> B{"source_files 全部失效？"}
    B -->|"是"| C["findOrphanPages<br/>孤儿页 → 删除集"]
    B -->|"否"| D{"页名不在当前 moduleTree？"}
    D -->|"是，原生页"| E["findStaleModulePages<br/>残留模块页 → 删除集"]
    D -->|"是，旧通道页且源文件已被认领"| F["findSupersededLegacyPages<br/>被接手的旧页 → 删除集"]
    D -->|"否"| G["保留"]
    H[".codewiki/concepts/"] --> I["findDeprecatedConceptPages<br/>整目录下线 → 删除集"]
    J["存量坏页"] --> K["auditExistingArticles + healExistingArticles"]
    K -->|"repair"| L["先修：并入本轮写集"]
    K -->|"drop"| M["后删：模型输出泄漏页 → 删除集"]
    N["pruneRoots 受管状态目录"] --> O["collectPruneTargets<br/>本轮未产出的状态文件 → 裁剪集"]
```

清理由落地层统一驱动的原因：`cw index` 会递归收录 `.codewiki/` 下所有非 `_` 开头的 `.md`，而质量门只体检**本轮产物**里的页；删除模块时 FSoft 可能返回 `full_fallback` + `pages_removed: []`，存量残骸与坏页只有靠落地器核对仓库现状才能发现。所有删除、裁剪与修复都纳入同一个 pre-image 与同一次回滚事务，并与文章进入同一个自动提交。

删除集与写集冲突时**写优先**，并在 `notes` 中记录忽略数量；每个被删页在 `notes` 中点名，人工补过的内容仍可从 git 历史恢复。`learnings/` 与 `decisions/` 不在自动清理范围内。

## 子模块概览

- **产物读取、写集计划与自洽校验（`output.js`）**：只读、不抛，坏输入变成机读 `problems`；`collectOutput` 递归收集 `docs` 下 markdown 与四个 JSON，`buildWritePlan` 委托 `mapping.js` 映射，`validateOutput` 检查入口、空正文、未映射页、模块树缺页、`source_files` 存在性与死链，并提供 `pageAliases` / `overviewStaleLinks` 处理引擎命名分歧与 overview 陈旧链接。详见 [native_output_application_and_cleanup_output_parsing.md](native-output-application-and-cleanup-output-parsing.md)。
- **四阶段落地事务、清理与存量自愈（`apply-plan.js`）**：`applyNativeOutput` 主流程、`defaultRunCw`、`commitWikiArtifacts`、`verifyCommitScope`、`checkWriteTargets`、`isArticleProductPath`、四类残留页扫描器（`findOrphanPages`、`findStaleModulePages`、`findSupersededLegacyPages`、`findDeprecatedConceptPages`）及 `auditExistingArticles` / `healExistingArticles` / `checkDeleteTargets` / `collectPruneTargets`，负责写集封闭、pre-image 快照与回滚、索引收录校验、基线推进、自动提交与孤儿/残骸/坏页处置。详见 [native_output_application_and_cleanup_cleanup_and_healing.md](native-output-application-and-cleanup-cleanup-and-healing.md)。

## 与其他模块的关联

- 采用裁决、缺陷/降级分类与 `BLOCKER_KINDS` 词表：[engine_result_contract_and_quality_gate.md](engine-result-contract-and-quality-gate.md)
- 页面校对与链接完整性：[page_proofreading_and_link_integrity.md](page-proofreading-and-link-integrity.md)
- 引擎执行、`runCw` 与 `autoCommitWiki` 的来源：[engine_execution_and_bridges.md](engine-execution-and-bridges.md)
- 上游总览：[native_output_validation_and_quality.md](native-output-validation-and-quality.md)、[Engine_orchestration_and_quality_control.md](engine-orchestration-and-quality-control.md)
- 文章契约、修复器与 git 路径解码：[Documentation_state,_change_tracking,_and_job_persistence_article_contract_and_repair.md](documentation-state-change-tracking-and-job-persistence-article-contract-and-repair.md)、[Documentation_state,_change_tracking,_and_job_persistence_change_tracking_and_git_paths.md](documentation-state-change-tracking-and-job-persistence-change-tracking-and-git-paths.md)
