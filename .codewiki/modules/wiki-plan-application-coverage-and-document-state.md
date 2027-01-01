---
title: Wiki 计划应用、覆盖与文档状态
type: module
source_files:
  - lib/engine/apply-plan.js
  - lib/engine/mapping.js
  - lib/engine/native-state.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Generation_and_Quality_Pipeline/engine_javascript_orchestration_and_quality/Wiki_Plan_Application,_Coverage,_and_Document_State.md
---
# Wiki 计划应用、覆盖与文档状态

## 简介与目的

本模块是 `dsh-codewiki` 编译流水线的**落地层、覆盖检测层与跨轮状态层**，由三个 JavaScript 文件构成：

- `lib\engine\apply-plan.js`：阶段 3 的原生产物落地器（`applyNativeOutput`），负责把质量门采用裁决（`report`）原子地写入仓库、重建索引、推进基线并自动提交；同时承担存量文章体检、坏页修复/删除与旧产物清理。
- `lib\engine\mapping.js`：阶段 0 的 FSoft 产物 → CodeWiki 写集映射（`mapFsoftOutput` / `findMissingModuleDocs` / `staleDocPages`），并定义 `.codewiki/`、`CodeWiki.md`、`moduleSlug` 等共享路径与命名常量。
- `lib\engine\native-state.js`：阶段 5 的跨轮受管状态持久化底座（`.codewiki/_native-state`），负责原始 docs 树留档、状态水合/采集、`state.json` 凭据与「未消化变化」合并（`mergeUnconsumed`）。

三者的共同职责是回答一个问题：**「裁决说这批页可以入库」与「入库这件事真的成立了」之间的落差如何被消除，并且让下一轮增量有可信的起点」**。模块版本由 `package.json` 所在的 `@ikliml666/dsh-codewiki`（0.22.1）发布，引擎产物落盘目录契约与 `cw` 命令行工具对齐。

## 模块在整体流水线中的位置

```mermaid
flowchart LR
  A["FSoft 原生引擎 / 阶段 0 映射<br/>lib/engine/mapping.js"] --> B["质量门采用裁决<br/>gateNativeOutput"]
  B -->|"report: rendered / entry / canAdvanceBaseline"| C["阶段 3 落地器<br/>applyNativeOutput"]
  S["阶段 5 受管状态<br/>lib/engine/native-state.js"] -->|"hydrateDocsDir：水合到临时 docsDir"| A
  C -->|"extraFiles：状态与文章同事务"| S
  C --> D[".codewiki/ 与 CodeWiki.md<br/>cw index / cw meta update / git commit"]
  D -->|"state.json / _meta.yaml"| S
```

上游裁决由 [Contract_Validation,_Quality_Gate,_and_Proofreading](contract-validation-quality-gate-and-proofreading.md) 提供；引擎进程调用、超时/静默/取消由 [Engine_Execution_Orchestration](engine-execution-orchestration.md) 负责；锁与工作区快照见 [Manifest,_Locking,_and_Workspace_Snapshots](manifest-locking-and-workspace-snapshots.md)；插件入口与自动提交的生产注入方在 [Extension_Host_Interface_and_Job_Control](extension-host-interface-and-job-control.md) 与 [Extension_Entry_and_Job_Orchestration](extension-entry-and-job-orchestration.md)。文章契约与修复器见 [article_document_utilities](article-document-utilities.md)。

## 架构总览

```mermaid
flowchart TB
  subgraph M["Wiki_Plan_Application,_Coverage,_and_Document_State"]
    direction TB
    MAP["mapping.js<br/>WIKI_DIR / WIKI_ENTRY / moduleSlug<br/>mapFsoftOutput / findMissingModuleDocs<br/>staleDocPages"]
    NS["native-state.js<br/>NATIVE_STATE_DIR = .codewiki/_native-state<br/>archiveDocsTree / hydrateDocsDir / captureDocsDir<br/>isUpdateEligible / buildStatePayload / mergeUnconsumed"]
    AP["apply-plan.js<br/>checkWriteTargets / checkDeleteTargets<br/>applyNativeOutput / commitWikiArtifacts<br/>verifyCommitScope / auditExistingArticles<br/>healExistingArticles / 旧页扫描族"]
  end
  MAP -->|"写集常量与 slug 规则"| AP
  MAP -->|"模块树与组件证据"| NS
  NS -->|"extraFiles / pruneRoots"| AP
  AP -->|"APPLY_WRITE_ROOTS / isArticleProductPath"| MAP
```

关键设计约束：

1. **依赖注入而非 import 插件主入口**：`apply-plan.js` 不导入 `index.js`（加载主入口会连带拉起宿主服务与 webServer），`runCw`、`commit`、`normalizeIndexLinks`、`verifyCommit` 均可注入；生产环境由 `index.js` 注入异步 `runCw` 与分支合并式 `autoCommitWiki`，测试使用同步桩 `defaultRunCw` 与内置 `commitWikiArtifacts`。
2. **内置同语义默认提交器**：`commitWikiArtifacts` 的安全边界逐条对齐 `autoCommitWiki`（仅 `git add -- .codewiki CodeWiki.md`、不 amend、不 push、拒绝无 HEAD / 合并 / 变基 / 未解决冲突 / `.gitignore` 忽略 / 无 `user.name` 或 `user.email`、使用 `--no-verify`、`git add` 时排除 checkpoint 文件），避免「没有注入就不提交、却仍报 done」。
3. **共享路径与前缀规则**：`WIKI_DIR = '.codewiki'`、`WIKI_ENTRY = 'CodeWiki.md'`、`WIKI_META_REL = '.codewiki/_meta.yaml'`、`WIKI_MODULES_REL = '.codewiki/modules'`、`APPLY_WRITE_ROOTS = ['.codewiki', 'CodeWiki.md']`；`cw index`（`vendor/codewiki/src/main.rs`）递归收录 `.codewiki/` 下所有非 `_` 开头路径的 `.md`，因此受管状态放在 `.codewiki/_native-state/`（首段以 `_` 开头），避免被索引成第二份文章。

## 子模块概览

### 落地事务与自动提交（`lib\engine\apply-plan.js`，在本页直接说明）

`applyNativeOutput` 是阶段 3 的原子落地入口，所在文件不 import `index.js`，所有外部命令通道通过 `deps` 注入（生产由 `index.js` 注入异步 `runCw` 与分支合并式 `autoCommitWiki`，测试注入桩）。默认通道为同步 `spawnSync` 的 `defaultRunCw(binary, cwd, args, timeoutMs = 120000)`，返回 `{exitCode, stdout, stderr, timedOut}`；`cwBinary` 默认取 `process.env.DSH_CODEWIKI_CW ?? 'cw'`。

**写集与删除集的同一把尺子**：`checkTargetPath(original, {scopeLabel})` 把路径归一为 POSIX、去掉前导 `./`，依次拒绝空路径（`empty-target`）、绝对路径或盘符（`absolute-target`）、`..` 上跳（`escaping-target`）、`APPLY_WRITE_ROOTS` 之外（`out-of-scope`）。`checkWriteTargets(items)` 额外拒绝 `content` 非字符串（`bad-content`）与同路径不同内容的重复投递（`duplicate-target`；内容相同视为重复投递并去重）；写集不完整时**整批拒写**，不做「跳过坏页」。删除集走 `checkDeleteTargets(rels, {repoRoot})`，与写集共用 `checkTargetPath`，另拒绝目录作为删除目标（回滚粒度必须是单文件）、对不存在目标幂等跳过；受管状态裁剪根 `collectPruneTargets` 同样调用 `checkTargetPath`，非法根以 `[prune-${p.kind}]` 明确上报而非静默跳过。

**pre-image 快照与逆序回滚**：`capturePre(repoRoot, rels)` 读取 `targets` + `pruneTargets` + `deleteTargets` + `.codewiki/_index.md` + `.codewiki/_meta.yaml` 的内容，并严格区分 `ENOENT`（原本不存在）与 `EBUSY`/`EPERM`（读不到，抛错以免回滚时误删真实文件）；`restorePre(snapshot)` 逆序恢复，原有内容写回、本轮新建文件 `unlinkSync` 删除。若 `.codewiki/` 是本轮新建，回滚时连目录一并移除，不留 `cw init` 的空壳。`writeAll` 用行尾无关的 `sameContent` 判断文件是否内容等价，未变则跳过重写，避免 mtime 抖动与空写触发假提交。

**索引验收与基线推进**：写盘后先确保 `_meta.yaml` 存在（不存在且 `.codewiki/` 不存在时跑 `cw init`，目录在而 `_meta.yaml` 缺失则记 `wiki-missing` 拒绝自动初始化），再执行 `cw index`、`normalizeIndexLinksIn`（把 `_index.md` 中 `[[link|title]]` 链接头的 `\` 规范成 `/`）以及 `findArticlesMissingFromIndex(root, targets)`。后者以**本轮写集**而非 `written` 为基准，按 `isArticleProductPath` 取期望文章，只取 `[[` 到 `|`/`]` 的路径段比对，专门拦截 `cw index` 对 frontmatter 解析失败文章「静默 `continue` 但返回 exit 0」的缺页静默成功。基线 `cw meta update` 仅在 `normal` 轮且 `report.canAdvanceBaseline === true` 时推进；这两步任一失败均触发完整回滚。`delete-only` / `normalize` 轮不推进基线。

**提交与反查**：`commitWikiArtifacts(cwd, {jobId})` 的安全边界逐条对齐 `autoCommitWiki`——仅对磁盘存在的 `APPLY_WRITE_ROOTS` 操作，拒绝非 git 仓库、无 HEAD、`MERGE_HEAD` / `CHERRY_PICK_HEAD`、`rebase-merge` / `rebase-apply`、未解决冲突、`.gitignore` 忽略、未配置 `user.name`/`user.email`；`git add -- <paths> :(exclude).codewiki/temp/dsh-leaf-checkpoint :(exclude).codewiki/temp/dsh-leaf-checkpoint.lock` 后用 `git commit --no-verify -m "docs(wiki): 更新 CodeWiki 编译产物（...）" -- <paths>` 提交，文章数按 `files.filter(isArticleProductPath).length` 统计。提交成立后 `verifyCommitScope` 用 `withQuotepathOff` + `git show --name-only --pretty=format: --first-parent <sha>` 反查实际路径（`--first-parent` 是 merge commit 下输出非空清单的关键），越界记 `commit-scope`。提交失败不回滚产物，只记 `commit-failed` 阻塞，终态至少 `partial`。`toApplyBlockers` 把 `APPLY_RESULT_KINDS` 映射为契约 `BLOCKER_KINDS`：`write-failed` / `not-writable` / `gate-partial` → `quality-gate`；`index-failed` / `wiki-missing` → `index-failed`；`baseline-failed` → `baseline-failed`；`commit-failed` / `commit-scope` → `commit-failed`，未登记类别直接抛错。

**结果结构**：`ApplyResult` 包含 `version`（`APPLY_VERSION = 1`）、`applied`、`outcome`（`done` / `partial` / `failed`）、`written`、`unchangedFiles`、`pruned`、`deleted`、`entry`、`index`、`baseline`、`commit`、`rolledBack`、`problems`、`blockers`、`notes`、`baselineAdvanced`、`canAdvanceBaseline`、`startedAt` / `finishedAt`；`APPLY_STAGES = ['write', 'index', 'baseline', 'commit']` 与面板步骤条对齐。

### [存量覆盖、体检与旧页清理](wiki-plan-application-coverage-and-document-state-legacy-cleanup.md)

面向「库里躺着的」存量页面：`auditExistingArticles` / `healExistingArticles` 按 `NATIVE_ARTICLE_OPTS` 体检并「先修再删」、`findOrphanPages`（`source_files` 全部失效）、`findStaleModulePages`（页名不在当前模块树）、`findSupersededLegacyPages`（源码已被当前树接手的旧页）、`findDeprecatedConceptPages`（`concepts/` 整目录下线）以及 `isArticleProductPath`。

### [产物映射与模块覆盖](wiki-plan-application-coverage-and-document-state-mapping-coverage.md)

`lib\engine\mapping.js` 的格式翻译边界：`mapFsoftOutput` 把 FSoft `docs` 树映射为 `entry` / `articles` / `unmapped` / `meta` / `updateRecord`（不臆造 `source_files`、不静默丢弃、slug 冲突分配 `-2` 后缀）；`findMissingModuleDocs` 与 `staleDocPages` 负责模块树覆盖检查；`moduleSlug` 与布局常量 `LAYOUT_HIERARCHICAL` / `LAYOUT_FLAT` 为下游提供统一命名。

### [跨轮受管状态与凭据](wiki-plan-application-coverage-and-document-state-native-state.md)

`lib\engine\native-state.js` 的增量持久化：`archiveDocsTree` 仓库外原始树留档、`hydrateDocsDir` / `captureDocsDir` 复制式水合与采集、`isStateDocPath` / `stateDocFiles` 状态路径清单、`graphFileName` 对齐 Python `sanitize_repo_name`、`state.json` 的 `readState` / `isUpdateEligible` / `buildStatePayload` / `stateFingerprint`，以及 `mergeUnconsumed` 解决「未提交改动被产物覆盖但基线停在 HEAD」的丢变化问题。

## 三条硬不变量与失败语义

| 不变量 | 判据与实现 | 失败处置 |
| --- | --- | --- |
| 写集封闭 | 写集、删除集、裁剪根统一走 `checkTargetPath`：拒绝空路径、绝对路径/盘符、`..` 上跳、白名单外路径；内容非字符串与同路径不同内容亦拒 | **整批拒写**（不逐条跳过），返回 `write-failed` 阻塞 |
| 索引/基线失败即回滚 | `cw init` / `cw index` / 索引链接规范化 / 缺页校验 / `cw meta update` 任一步失败 | `rollback()` 逆序恢复 pre-image（文章、`_index.md`、`_meta.yaml`、裁剪/删除文件），若 `.codewiki/` 为本轮新建则连目录删除；记 `index-failed` 或 `baseline-failed` |
| 提交失败不回滚 | `doCommit` 失败但文章、索引与基线已经成立 | 仅记 `commit-failed` 阻塞并如实返回 `partial`，绝不删掉有价值的产物；提交成立后以 `verifyCommitScope` 反查路径范围，越界记 `commit-scope` |

```mermaid
flowchart TD
  A["report.writable === true ?"] -->|否| Z["failed / not-writable<br/>一个字都不写"]
  A -->|是| B["roundKind 判定<br/>normal / normalize / delete-only / idle"]
  B -->|idle| I["短路：跳过写盘、索引、基线、提交<br/>applied = !dryRun"]
  B -->|normal / normalize / delete-only| C["收集写集 + extraFiles<br/>checkWriteTargets / checkDeleteTargets"]
  C --> D["capturePre：写集 + 裁剪 + 删除 + _index.md + _meta.yaml"]
  D --> E["写盘 / 裁剪 pruneRoots / 删除 deleteTargets"]
  E --> F["cw init（若缺 _meta.yaml）<br/>cw index + 链接规范化 + 缺页校验"]
  F -->|失败| RB["rollback() 恢复 pre-image<br/>index-failed"]
  F -->|成功| G["cw meta update<br/>仅 normal 且 canAdvanceBaseline"]
  G -->|失败| RB2["rollback()<br/>baseline-failed"]
  G -->|成功| H["doCommit + verifyCommitScope"]
  H -->|失败| P["不回滚，记 commit-failed / commit-scope<br/>outcome = partial"]
  H -->|成功| OK["outcome = done"]
```

轮次语义要点：

- `normal`：引擎与四路变化集有变化，写 `defects === 0` 的文章、写 `extraFiles`、按 `report.canAdvanceBaseline` 推进基线。
- `normalize`：无源码变化但落地页与当前渲染规则不一致（`findStaleLanded` 用行尾无关的 `sameContent` 比对），全写渲染结果（含 `defects > 0` 的旧规则页），**不推进基线**。
- `delete-only`：无源码变化但有残留页（含存量体检判 `drop` 的模型输出泄漏页），只删 + 索引，**不写文章、不推进基线**。
- `idle`：无事可做，短路；但仍检查 `report.writable`，且 `dryRun` 下 `applied` 必须为 `false`。

`gateOutcome !== 'done'` 但 `writable === true` 时照写，同时记 `gate-partial` 阻塞，终态不得洗成 `done`；`dryRun` 的 `outcome` 仅表示「裁决可采纳」，`applied: false` 与 `dryRun: true` 是调用方必须检查的字段。

## 与其他模块的关系

| 关联模块 | 交互内容 |
| --- | --- |
| [Contract_Validation,_Quality_Gate,_and_Proofreading](contract-validation-quality-gate-and-proofreading.md) | `gateNativeOutput` 产生 `report`（`rendered`、`entry`、`writable`、`canAdvanceBaseline`）；`BLOCKER_KINDS` 词表由 `toApplyBlockers` 复用；落地器 `auditExistingArticles` 与质量门 `checkRendered` 共享 `NATIVE_ARTICLE_OPTS` 口径 |
| [article_document_utilities](article-document-utilities.md) | `parseFrontmatter`、`inspectArticle`、`repairArticle` 用于存量体检、坏页修复、孤儿页 `source_files` 解析与入口 frontmatter 剥离 |
| [Engine_Execution_Orchestration](engine-execution-orchestration.md) | `runEngine` 与原生运行器决定是否需要本轮落地；`output.js` 的 `source-missing` 与 `collect` 提供四路变化集 |
| [Manifest,_Locking,_and_Workspace_Snapshots](manifest-locking-and-workspace-snapshots.md) | `writeLock` 保护落盘与基线推进的互斥；`createWorkspaceSnapshot` 为基线判定提供快照提交 |
| [Workspace_Source_Analysis_and_Search_Foundation](workspace-source-analysis-and-search-foundation.md) | Python `entry.py` / `tree_coverage.py` / `stage_map.py` 产出 `module_tree.json`、依赖图与树覆盖，是受管状态水合与 `findMissingModuleDocs` 的输入 |
| [Extension_Host_Interface_and_Job_Control](extension-host-interface-and-job-control.md) | 面板进度阶段与 `APPLY_STAGES = ['write', 'index', 'baseline', 'commit']` 对齐；`autoCommitWiki` 与 `runCw` 作为生产依赖注入 |
| [Job_Persistence_and_Logging](job-persistence-and-logging.md) | `ApplyResult` 的 `problems` / `blockers` / `notes` 持久化进任务记录与日志 |
