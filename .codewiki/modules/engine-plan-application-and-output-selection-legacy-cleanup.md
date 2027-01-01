---
title: 遗留页清理与方案落地事务（Engine_plan_application_and_output_selection_legacy_cleanup）
type: module
source_files:
  - lib/engine/apply-plan.js
tags: []
generated_by: fsoft-native
fsoft_page: Wiki_generation_and_quality_engine/Engine_orchestration_and_execution/Engine_plan_application_and_output_selection/Engine_plan_application_and_output_selection_legacy_cleanup.md
---
# 遗留页清理与方案落地事务（Engine_plan_application_and_output_selection_legacy_cleanup）

## 简介

本模块对应 `lib/engine/apply-plan.js` 中的**阶段 3 落地器**：它位于质量门 `gateNativeOutput` 给出采用裁决（`report`）之后、产物真正进入仓库之前，负责把裁决落地为「写盘 → `cw index` → 基线 → 自动提交」的原子事务，并承担本系统最核心的历史包袱治理职责——**扫描并清理遗留/过时/孤儿 wiki 页面与过期状态文件**。

之所以必须单独成层，是因为「裁决说这批页可以入库」与「入库这件事真的成立了」是两回事：中间还有写盘（路径越界/权限/磁盘满）、`cw index`（索引建不起来就是坏库）、`cw meta update`（基线推进即宣布「这些变化已消化」）、自动提交（产物没入库，别人拉下来看不到）四步，每一步都可能失败。0.14.0 的教训正是把「写成几篇」当成「成立」，于是 1 篇成功 + 19 篇失败也报 `done`。

本页重点覆盖**遗留页清理家族、删除集/裁剪集边界、以及它们如何与落地事务共享同一份 pre-image 和回滚**；写集/产物解析部分参见同级的 [输出解析与写集校验](engine-plan-application-and-output-selection-output-parsing.md)，上游裁决参见 [文档质量门与映射](engine-documentation-quality-and-mapping.md)。

---

## 1. 模块定位与系统关系

### 1.1 在编译流水线中的位置

```mermaid
flowchart TB
  Gate["quality-gate.js · gateNativeOutput 采用裁决 report"] --> Apply["apply-plan.js · applyNativeOutput 阶段 3 落地器"]
  subgraph Cleanup["遗留页清理与存量体检（本模块核心）"]
    Orphan["findOrphanPages · 孤儿页"]
    StaleMod["findStaleModulePages · 过期模块页"]
    Superseded["findSupersededLegacyPages · 被接手的旧页"]
    Concepts["findDeprecatedConceptPages · 废弃 concepts 目录"]
    Audit["auditExistingArticles / healExistingArticles · 存量坏页"]
  end
  Apply --> Cleanup
  Apply --> Guard["checkWriteTargets / checkDeleteTargets / collectPruneTargets · 统一路径判据"]
  Guard --> TX["pre-image 与原子事务"]
  Cleanup -->|"deleteFiles / repairs"| TX
  Cleanup -->|"pruneRoots 裁剪"| TX
  TX --> Disk["仓库磁盘 .codewiki 与 CodeWiki.md"]
  TX --> Cw["cw CLI · init / index / meta update"]
  TX --> Git["commitWikiArtifacts 与 verifyCommitScope"]
  Git --> Repo["git 仓库产物入库"]
  TX --> Result["ApplyResult · outcome / problems / blockers / notes"]
  Result --> Panel["Codewiki 面板与任务终态"]
```

### 1.2 与相邻模块的依赖

| 依赖模块 | 依赖内容 | 说明 |
| --- | --- | --- |
| [输出解析与写集校验](engine-plan-application-and-output-selection-output-parsing.md) | `output.js` 的产物收集、`checkWriteTargets`、`sameContent`/`findStaleLanded` 的前置口径 | 本模块复用同一套写集白名单尺子处理删除与裁剪 |
| [文档质量门与映射](engine-documentation-quality-and-mapping.md) | `gateNativeOutput` 产出的 `report`（`writable`、`outcome`、`canAdvanceBaseline`、`rendered`、`entry`）；`mapping.js` 的 `WIKI_DIR`、`WIKI_ENTRY`、`WIKI_META_REL`、`WIKI_MODULES_REL`、`moduleSlug` | 存量体检 `auditExistingArticles` 的判据逐字对齐 `quality-gate.js` 的 `checkRendered` |
| [结果契约校验](engine-result-contract-validation.md) | `BLOCKER_KINDS`；`toApplyBlockers` 将落地问题映射为契约阻塞 | 保证面板与终态判定共用同一套词表 |
| [执行客户端与进程生命周期](engine-execution-client-and-process-lifecycle.md) | 阶段 4 注入的异步 `runCw`、`autoCommitWiki`、`verifyCommit` 与 `jobId` | 生产路径通过 `deps` 注入；本模块不自行 import 插件入口 |
| [清单、原生状态与工作区快照](engine-manifest-native-state-and-workspace-snapshots.md) | `_meta.yaml` 基线、受管状态目录 | 裁剪目标必须与上一轮引擎输入保持等价 |
| [Wiki 文章、变更集与作业状态辅助](wiki-article-change-set-and-job-state-helpers.md) | `article-contract.js` 的 `parseFrontmatter`、`inspectArticle`、`NATIVE_ARTICLE_OPTS`；[`article-repair.js` 辅助](wiki-article-change-set-and-job-state-helpers-article-contract.md) 的 `repairArticle`；[`git-paths.js` 辅助](wiki-article-change-set-and-job-state-helpers-change-set.md) 的 `decodeGitPaths`、`withQuotepathOff`、`toPosix` | 存量体检与中文路径安全的基础设施 |
| [构建、补丁与环境配置](build-patch-manifest-and-environment-configuration.md) | `package.json`、`cordis.patch.yml`、`tools/fsoft-engine/setup-env.sh` | 定义 `autoCommit` 默认开启、`binaryPath`/`DSH_CODEWIKI_CW` 通道及原生引擎环境 |

### 1.3 依赖注入而非 import

`apply-plan.js` **不 import `index.js`**：后者是插件主入口，加载它会连带拉起宿主服务与 webServer，单测会退化成「为了测一个写盘函数启动整个插件」。因此 `deps` 支持注入：

- `runCw(binary, cwd, args, timeoutMs)`：默认使用 `defaultRunCw`，以 `spawnSync` 同步执行，返回 `{ exitCode, stdout, stderr, timedOut }`；生产由阶段 4 注入异步实现。
- `commit(cwd, { jobId })`：默认使用内置 `commitWikiArtifacts`（同安全边界），生产可替换为分支合并式的 `autoCommitWiki`。
- `verifyCommit(root, sha)`、`normalizeIndexLinks(root)`、`cwBinary`、`jobId`。

`cw` 可执行文件按 `deps.cwBinary ?? process.env.DSH_CODEWIKI_CW ?? 'cw'` 解析，与 `cordis.patch.yml` 的 `binaryPath` 配置项对齐；自动提交默认开启（`autoCommit: true`），因此落地器默认必须自带提交器，而不是「没有注入就不提交」。

---

## 2. 三条硬不变量与统一路径尺子

| # | 不变量 | 失败时的行为 | 设计理由 |
| --- | --- | --- | --- |
| 1 | **写集封闭** | 写集/删除集/裁剪根出现绝对路径、盘符、`..` 上跳、白名单外路径、冲突重复目标时，**整批拒写**（不是跳过坏条目） | 路径由引擎 page 名映射而来，直接信任等于把「能写仓库任意文件」写进契约；写集不完整时部分写入只会制造没人关注的半成品 |
| 2 | **索引/基线失败即回滚** | 文章写盘后 `cw index`、`_index.md` 链接规范化、索引收录核验或 `cw meta update` 失败，磁盘回到应用前（旧内容原样写回、新建文件删除、`_index.md` 与 `_meta.yaml` 恢复 pre-image） | 避免留下「文章在、索引没有」或「文章在、基线已推进」的脏库，脏库下次编译会误判「已消化」且永不自愈 |
| 3 | **提交失败不回滚** | 自动提交失败只记 `commit-failed` 阻塞并如实返回，文章/索引/基线的成果保留 | 与索引/基线相反，提交失败时产物本身是好的、有用的，绝不因为提交失败删掉有价值的文章 |

### 2.1 `checkTargetPath` 统一判据

写集、删除集、裁剪根三者共用同一个纯函数 `checkTargetPath(original, { scopeLabel })`，避免「写不许越界但删可以越界」的不对称缺陷（删错比写错更不可逆）：

1. `toPosix(original).replace(/^\.\//, '')` 后为空 → `empty-target`。
2. `path.isAbsolute(original)` 或 `/^[a-zA-Z]:/` 或以 `/` 开头 → `absolute-target`。
3. `path.posix.normalize` 结果为 `..`、以 `../` 开头或含 `/../` → `escaping-target`。
4. 不在 `APPLY_WRITE_ROOTS`（即 `.codewiki/` 子树与仓库根 `CodeWiki.md`）内 → `out-of-scope`。

删除集另外两条专属约束：目录本身不许当删除目标（要求调用方显式列出文件，保留回滚粒度）；与写集交集时「写优先」，忽略删除并记 note。裁剪根非法时必须把问题计入终态，不允许静默跳过。

### 2.2 关键常量

| 常量 | 值/内容 | 用途 |
| --- | --- | --- |
| `APPLY_VERSION` | `1` | 落地结果版本 |
| `APPLY_WRITE_ROOTS` | `[WIKI_DIR, WIKI_ENTRY]`（`.codewiki`、`.codewiki/...` 与 `CodeWiki.md`） | 写/删/裁剪共同白名单，也是内置提交器的 pathspec |
| `APPLY_STAGES` | `['write', 'index', 'baseline', 'commit']` | 面板步骤条与日志推进顺序 |
| `APPLY_PROBLEM_KINDS` | `empty-target`、`absolute-target`、`escaping-target`、`out-of-scope`、`duplicate-target`、`bad-content` | 写集/删除集原子问题类别，统一以 `[<kind>]` 前缀写入 `write-failed` detail |
| `APPLY_RESULT_KINDS` | `write-failed`、`index-failed`、`baseline-failed`、`commit-failed`、`commit-scope`、`not-writable`、`wiki-missing`、`gate-partial` | 落地结果问题类别，`pushProblem` 会校验必须在表内 |

---

## 3. 遗留页清理家族（本模块核心）

原生通道只产出 `.codewiki/modules/<slug>.md` 与仓库根 `CodeWiki.md`；`modules/` 是引擎专属产物目录，不承载人工维护内容。历次聚类重构、通道切换与代码删除在库中留下了多批残骸，它们仍挂在 `_index.md` 上、正文含大量死链。本模块用四类探测器 + 存量体检分别覆盖不同成因的残留。

### 3.1 四类残留页探测器对照

| 导出函数 | 触发成因 | 判据（刻意保守或刻意反向） | 扫描范围 | 返回值 |
| --- | --- | --- | --- | --- |
| `findOrphanPages({ repoRoot, keepPages, modulesDir })` | 模块代码被删，`source_files` 全部失效 | `source_files` **非空**且其中**每一个**在仓库都不存在；空 `source_files` 表示 whole-repository 模式「没有归属证据」而非孤儿；任一文件存在即跳过；frontmatter 坏掉的页不动 | 默认 `.codewiki/modules`，跳过 `keepPages` | `{ rel, sourceFiles, missing }[]`，按 `rel` 排序 |
| `findStaleModulePages({ repoRoot, moduleTree, keepPages, modulesDir })` | 聚类重构导致模块改名/合并，旧页源文件仍存在但不再归属任何模块 | 遍历 `moduleTree` 收集所有 `moduleSlug(name)` 作为 `liveSlugs`；**页名 slug 不在当前树里、或落在嵌套子目录**，即判残留；`moduleTree = {}`（整仓模式）直接返回 `[]`，避免凭名字删光全部正文 | 默认 `WIKI_MODULES_REL`（`.codewiki/modules`），跳过 `keepPages` | `{ rel, moduleName, legacy: true }[]`，排序 |
| `findSupersededLegacyPages({ repoRoot, moduleTree, keepPages, modulesDir })` | 描述性 title、平铺在 `modules/` 根下的旧页，其源码已被当前树新模块接手 | 页名不在 `liveSlugs` + 无 `fsoft_page` + `type === 'module'` + `source_files` **至少一个**命中当前树 `components` 认领的源文件集合（`findCoveredSource` 取「任一命中」而非「全部」）；整仓模式返回 `[]` | 默认 `WIKI_MODULES_REL`，跳过 `keepPages` | `{ rel, moduleName, coveredSource }[]`，排序 |
| `findDeprecatedConceptPages(repoRoot, keepPages)` | Node 通道遗留的横切「概念」蒸馏层，内容与模块页大面积重复且指向已删的 lib 模块 | `.codewiki/concepts/` 下所有 `.md` 整目录清理，不做逐页判断；`learnings/` 与 `decisions/` 不在范围（删手写内容是数据损失） | `.codewiki/concepts` | `{ rel, moduleName, legacy: true }[]`，排序 |

> **判据演进的教训**：`findStaleModulePages` 不再逐条证明「它像旧页」，而是反过来「不是本轮写的就删」。真机上先后漏过三批：描述性 title（`apply_plan（阶段 3 落地器）`）、平铺在 `modules/` 根下的 11 篇（Wxxy-CampusHub）、`source_files` 部分幸存（只有全部失效才算孤儿）。每多一条可证特征，就多一类旧页能绕过它。`findSupersededLegacyPages` 是三类旧页里最宽的一条，用来兜住描述性 title 平铺页；自动删除由用户明确要求，被删页中的人工补写内容仅存于 git 历史，因此每个删除目标都在 `notes` 中点名，并附带 `coveredSource` 以便事后按路径捞回。

### 3.2 清理判据决策流程

```mermaid
flowchart TD
  Start["遍历 .codewiki/modules 下的 .md 页"] --> Keep{"在 keepPages 写集里?"}
  Keep -->|"是"| Skip["保留 · 写优先"]
  Keep -->|"否"| Field{"能否解析 frontmatter?"}
  Field -->|"否"| NoTouch["不动 · 可能是人工页"]
  Field -->|"是"| Q1{"moduleTree 非空?"}
  Q1 -->|"否 整仓模式"| NoTouch
  Q1 -->|"是"| Q2{"source_files 非空且全部不存在?"}
  Q2 -->|"是"| Orphan["findOrphanPages → 孤儿页删除集"]
  Q2 -->|"否"| Q3{"有 fsoft_page?"}
  Q3 -->|"有 · 原生页"| Stale["findStaleModulePages · slug 不在 liveSlugs 或嵌套目录 → 删除集"]
  Q3 -->|"无"| Q4{"type=module 且 source_files 任一命中当前树?"}
  Q4 -->|"是"| Superseded["findSupersededLegacyPages → 删除集 + coveredSource"]
  Q4 -->|"否"| Audit["进入存量体检 auditExistingArticles"]
  Concepts[".codewiki/concepts 整目录"] --> Deprecated["findDeprecatedConceptPages → 删除集"]
  Audit --> Repair["repairArticle → action=repair 并进写集"]
  Audit --> Drop["repairArticle → action=drop 并进删除集"]
```

### 3.3 存量坏页体检与第三方修复

`auditExistingArticles(repoRoot, skipRels)` 扫描 `.codewiki/` 下所有非 `_` 开头（与 `cw index` 的 `rel_str.starts_with('_')` 逐字一致，判的是相对 `.codewiki/` 的完整前缀）的 `.md`，按 `inspectArticle(content, { ...NATIVE_ARTICLE_OPTS, articlePath: inner })` 只取 `error` 级问题；跳过 `skipRels`（本轮裁决已判过的页 + 本轮删除目标），避免同一缺陷在 gate 与体检里重复记账或出现「gate 说 defects=0、存量体检说坏」的自相矛盾。其口径与 `quality-gate.js` 的 `checkRendered` 一致：`requiredSections: []`、`allowEmptySourceFiles: true`、`fsImpl: null`（source 存在性由 `source-missing` 单独判）。

`healExistingArticles(repoRoot, skipRels)` 把体检结果交给 `repairArticle(text, inner)`（`inner` 为相对 wiki 根的路径，用于按目录推 `type`），按「**先修再删**」处置：

- `action === 'repair'`：剥外层 markdown 围栏、展开嵌套 `frontmatter:`、补 `---` 与必填字段、纠正 `type`、剥 frontmatter 前的模型前言 → 与文章同批写盘，进同一次 `cw index`。
- `action === 'drop'`：正文为空或文首混进模型输出（提示/思考原文），改写没有意义 → 并入 `deleteFiles`，原文保留在 git 历史，`notes` 中点名。

之所以不再「只记账」：存量坏页原本只进 `problems`，导致**基线永久不推进**，下一轮从同一旧基线重算变化集。真机五个仓库里六个卡在此状态，最长落后 71 个提交；而其中绝大多数只是格式坏了。体检放在轮次判定之前，使判 `drop` 的页能改变轮次（`idle → delete-only`）。

### 3.4 删除集校验与受管状态裁剪

- `checkDeleteTargets(rels, { repoRoot })`：与 `checkWriteTargets` 共用 `checkTargetPath`，但不要求 `content` 为字符串；目录目标报 `out-of-scope`；不存在的目标幂等跳过；去重。
- `isArticleProductPath(relPath)`：判定「正式文章」——必须位于 `WIKI_DIR/` 下、以 `.md` 结尾且路径段不以 `_` 开头。同时用于 `commitWikiArtifacts` 的提交信息文章计数，以及 `findArticlesMissingFromIndex` 的索引收录校验基准。
- `collectPruneTargets(repoRoot, pruneRoots, keepRels, problems)`：对受管状态目录逐根调用 `checkTargetPath`（防止 `.codewiki/../src` 经前缀匹配后越界删源码），列出其中不在本轮写集的文件；`pruneEmptyDirs` 自底向上清理空目录。裁剪必要性：受管状态目录是**下一轮引擎的输入**，上一轮有、本轮删掉的文章若留在状态里，下一轮水合会把它原样搬回 `docs`，造成已删页/已合并页复活、旧依赖图覆盖新图。

### 3.5 清理来源如何汇入事务

```mermaid
flowchart LR
  subgraph Sources["四类删除来源"]
    D1["调用方传入 deleteFiles"]
    D2["findOrphanPages 等探测器"]
    D3["healExistingArticles · drop"]
    D4["pruneRoots 过期状态裁剪"]
  end
  Sources --> Merge["checkDeleteTargets 与 collectPruneTargets"]
  Merge --> Pre["capturePre · 写集 + 裁剪 + 删除 + _index.md + _meta.yaml"]
  Pre --> Write["writeAll + 裁剪 + 删除 + pruneEmptyDirs"]
  Write --> Idx["cw index + 规范化 + 收录核验"]
  Idx --> Base["cw meta update"]
  Base --> Commit["doCommit + verifyCommitScope"]
  Pre -.->|"任一索引/基线失败"| Roll["rollback · restorePre 逆序恢复"]
  Roll -.->|"若 .codewiki 本轮新建"| RmDir["rmSync .codewiki"]
```

---

## 4. `applyNativeOutput` 事务编排

### 4.1 轮次枚举 `roundKind`

早先是三个布尔散在五处组合判断，存在非法态（同真时行为取决于书写顺序）；现收成四个互斥取值，每个分支只读一次：

| `roundKind` | 条件 | 行为 | 基线 |
| --- | --- | --- | --- |
| `normal` | `noChanges = false` | 写文章（仅 `defects === 0`）、`extraFiles`、`CodeWiki.md`、修复页；执行裁剪与删除；索引与提交 | 按 `advanceBaseline` 覆盖值或 `report.canAdvanceBaseline` 推进 |
| `normalize` | `noChanges = true` 且 `findStaleLanded` 非空 | 全写本轮 `rendered`（含缺陷页，职责是与当前渲染规则对齐）+ 修复页；索引与提交；不写新状态 | **不推进** |
| `delete-only` | `noChanges = true` 且 `deleteFiles` 非空 | 一件都不写，只删 + 索引 + 提交 | **不推进** |
| `idle` | 无变化也无事可做 | 短路跳过写盘/索引/基线/提交，仅记 note | 不推进 |

```mermaid
stateDiagram-v2
  [*] --> normal : noChanges 为 false
  [*] --> normalize : noChanges 为真且存在待规范化落地页
  [*] --> delete_only : noChanges 为真且 deleteFiles 非空
  [*] --> idle : 无变化也无残留
  idle --> idle : writable 为 true 时 outcome=done · applied 受 dryRun 约束
  normal --> index_ok : 写集校验通过且 cw index 成功
  normalize --> index_ok : 写集校验通过且 cw index 成功
  delete_only --> index_ok : cw index 成功
  index_ok --> committed : 基线成功且自动提交成立
  committed --> done : problems 为空
  committed --> partial : 存在阻塞
  index_ok --> rolled_back : cw index 或收录核验或基线失败
```

> `findStaleLanded` 用 `sameContent`（行尾 CRLF/LF 不参与比较，兼容 `git core.autocrlf`）比对磁盘落地页与本次 `rendered`；该口径必须与 `writeAll` 一致，否则单篇真 stale 会把整批仅行尾不同的页一起翻成 LF，制造无意义 diff。

### 4.2 事务主时序

```mermaid
sequenceDiagram
  participant Caller as 调用方 index.js
  participant Apply as applyNativeOutput
  participant Scan as 清理探测器与修复器
  participant Disk as 仓库磁盘
  participant Cw as cw CLI
  participant Git as commitWikiArtifacts

  Caller->>Apply: applyNativeOutput(report, deleteFiles, pruneRoots, deps)
  Apply->>Scan: healExistingArticles 排除 report.rendered 与 deleteFiles
  Scan-->>Apply: repairs 与 drops
  Apply->>Apply: drops 并入 deleteFiles · 计算 roundKind
  alt roundKind = idle
    Apply-->>Caller: outcome=done · applied=!dryRun
  end
  Apply->>Apply: checkWriteTargets / checkDeleteTargets / collectPruneTargets
  Apply->>Disk: capturePre 写集 + 裁剪 + 删除 + _index.md + _meta.yaml
  alt 缺 _meta.yaml 且 .codewiki 不存在
    Apply->>Cw: cw init
  else .codewiki 存在但缺 _meta.yaml
    Apply-->>Caller: wiki-missing 失败
  end
  Apply->>Disk: writeAll + 裁剪过期状态 + 删除残留页 + pruneEmptyDirs
  Apply->>Cw: cw index
  alt 退出码非零
    Apply->>Disk: rollback · restorePre
    Apply-->>Caller: index-failed · outcome=failed
  end
  Apply->>Disk: normalizeIndexLinksIn · _index.md 链接头反斜杠规范为斜杠
  Apply->>Disk: findArticlesMissingFromIndex 以 targets 为基准
  alt 索引缺页或规范化异常
    Apply->>Disk: rollback · restorePre
    Apply-->>Caller: index-failed · outcome=failed
  end
  alt shouldAdvance 为真
    Apply->>Cw: cw meta update
    alt 退出码非零
      Apply->>Disk: rollback · restorePre
      Apply-->>Caller: baseline-failed · outcome=failed
    end
  end
  Apply->>Git: doCommit(root, { jobId })
  Git-->>Apply: committed / noChanges / reason + files
  Apply->>Git: verifyCommitScope 反查提交路径
  Apply-->>Caller: ApplyResult · outcome / blockers / notes
```

### 4.3 各阶段要点

1. **写集收集**：`report.rendered`（正常轮仅 `defects === 0`，规范化轮全写）+ `extraFiles`（模块树/元数据/依赖图/增量凭据，与文章同事务）+ `CodeWiki.md`（入口取 `report.entry.source`，由 `entryBody` 剥掉 frontmatter；`entryMode` 为 `keep`/`skip`/`overwrite`）+ `heal.repairs`。`dryRun` 只算写集与判定，`applied` 恒为 `false`。
2. **pre-image 与回滚**：`capturePre` 严格区分 `ENOENT`（不存在）与 `EBUSY`/`EPERM`（读不到但存在），避免回滚时误删真实文件；`restorePre` 逆序恢复，把失败项收进 `rb.failed` 并写入 `notes`。若整个 `.codewiki/` 是本轮才出现，回滚时连目录一并删掉，不留 `cw init` 空壳。
3. **`cw init`**：`cw meta update` 要读 `.codewiki/_meta.yaml`，新仓库必须先初始化；若 `.codewiki/` 存在却缺 `_meta.yaml` 则判人工破坏的半截状态，报 `wiki-missing` 拒绝自动初始化。
4. **写盘顺序**：`writeAll`（内容等价则跳过重写，避免 mtime 抖动与假提交）→ 裁剪过期状态 → 删除残留页 → `pruneEmptyDirs`。顺序不可颠倒，否则下一轮水合会读到「新图 + 旧文章」这种从未存在过的组合。
5. **索引三道闸**：`cw index` 退出码、`_index.md` 链接头规范化（Windows 分支可能写 `[[modules\a|x]]`，失败同样按 `index-failed` 整体回滚）、`findArticlesMissingFromIndex`。第三道闸针对 `cw index` 的静默跳过行为（frontmatter 解析失败 `continue`，退出码仍为 0）；比对基准必须是**本轮写集 `targets`** 而非 `written`，否则仅行尾/内容未变的坏 frontmatter 页会逃过校验。解析 `_index.md` 时只截取 `[[` 到 `|`/`]` 之间的路径段，避免标题里含 `]`（如 `数组下标 [i] 详解`）导致整条漏匹配。
6. **基线**：仅 `roundKind === 'normal'` 且 `shouldAdvance` 为真时执行 `cw meta update`；`delete-only` 与 `normalize` 不推进基线（没有消费任何源码变化）；失败则整体回滚，避免「文章比基线新」引发下一轮重复消费。
7. **自动提交与范围反查**：`commitWikiArtifacts` 的安全边界逐条对齐 `autoCommitWiki`——只 `git add -- .codewiki CodeWiki.md`、不 amend 不 push、`--no-verify`；前置检查包含工作树、HEAD、`MERGE_HEAD`/`CHERRY_PICK_HEAD`、`rebase-merge`/`rebase-apply` 目录、`ls-files -u` 未解决冲突、`check-ignore` 忽略检测、`status --porcelain`、git 用户名与邮箱。所有 git 读路径用 `withQuotepathOff`（`-c core.quotepath=false`）并兜 `decodeGitPaths`，保证中文页名不被误判为越界；错误文本优先提取 `error:`/`fatal:` 行，避免 CRLF 警告淹没真实错误。提交成立后 `verifyCommitScope` 用 `git show --name-only --pretty=format: --first-parent <sha>` 反查实际路径（`-c core.quotepath=false` 与 `--first-parent` 两个都必需：后者保证 merge commit 下输出不为空），混入 wiki 外路径记 `commit-scope` 且不回滚。

### 4.4 回滚矩阵

| 失败点 | 是否回滚 | 记录的问题类别 | 说明 |
| --- | --- | --- | --- |
| 写集校验失败 | 未写盘（无需回滚） | `write-failed`（带 `[<APPLY_PROBLEM_KINDS>]` 前缀） | 整批拒写 |
| `cw init` 失败 | 是 | `wiki-missing` | 含 `.codewiki` 空壳清理 |
| 写盘/裁剪/删除异常 | 是 | `write-failed` | 恢复写集、裁剪与删除目标 |
| `cw index` 失败 | 是 | `index-failed` | 恢复 `_index.md` 与全部改动 |
| `_index.md` 链接规范化异常 | 是 | `index-failed` | 不做半个索引 |
| 索引收录缺页 | 是 | `index-failed` | 附 `index.missing` 清单 |
| `cw meta update` 失败 | 是 | `baseline-failed` | 基线绝不推进到未成立的编译上 |
| 自动提交失败 | **否** | `commit-failed` | 不变量 3，产物保留 |
| 提交混入越界路径 | **否** | `commit-scope` | 如实报出，供人工处理 |
| 裁决 `writable !== true` | 未写盘 | `not-writable` | 一个字都不写 |
| 裁决 `outcome !== 'done'` 但可写 | 否（照写） | `gate-partial` | 终态保持 `partial`，不许洗成 `done` |

---

## 5. 结果契约与终态判定

`done()` 统一合成 `ApplyResult`：`blockers = toApplyBlockers(problems)`；若 `outcome === 'done'` 但 `blockers.length > 0` 则降级为 `partial`；`ok = (outcome === 'done')`；`baselineAdvanced = baseline?.advanced === true`；`canAdvanceBaseline = applied === true && baselineAdvanced`（兼容老调用方字段）。

`toApplyBlockers` 按 `TO_CONTRACT_KIND` 映射到 `BLOCKER_KINDS`，并且会校验 kind 已登记，否则抛错（契约测试枚举全表，写错 kind 会让面板与终态判定同时失明）：

| `APPLY_RESULT_KINDS` | 契约 `BLOCKER_KINDS` | 语义 |
| --- | --- | --- |
| `write-failed` | `quality-gate` | 写集/删除/裁剪非法或磁盘写失败 |
| `index-failed` | `index-failed` | `cw index`、规范化、收录核验或初始化失败 |
| `baseline-failed` | `baseline-failed` | `cw meta update` 失败 |
| `commit-failed` | `commit-failed` | 自动提交未成立 |
| `commit-scope` | `commit-failed` | 提交成立但混入 wiki 外路径 |
| `not-writable` | `quality-gate` | 裁决不允许入库 |
| `wiki-missing` | `index-failed` | 缺 `_meta.yaml` 或 `cw init` 失败 |
| `gate-partial` | `quality-gate` | 裁决 partial 但 writable=true，照写不算消化完 |

终态兜底：提交未成立（且不是 `noChanges`）时绝不留下干净的 `done`，强制补 `commit-failed`。

---

## 6. 导出 API 速查

| 导出 | 类型 | 作用 |
| --- | --- | --- |
| `applyNativeOutput(opts)` | `async function` | 阶段 3 主入口，编排完整落地事务并返回可 JSON 序列化的 `ApplyResult` |
| `defaultRunCw(binary, cwd, args, timeoutMs = 120000)` | `function` | 同步 `spawnSync` 的默认 cw 通道，`windowsHide: true` |
| `checkWriteTargets(items)` / `checkDeleteTargets(rels, opts)` | `function` | 写集与删除集的统一白名单校验 |
| `verifyCommitScope(repoRoot, sha, opts)` | `function` | 反查提交实际路径是否只动 wiki 产物 |
| `commitWikiArtifacts(cwd, opts)` | `function` | 内置小提交器，与 `autoCommitWiki` 同安全边界 |
| `toApplyBlockers(problems)` | `function` | 落地问题 → 契约 `BLOCKER_KINDS` |
| `isArticleProductPath(relPath)` | `function` | 正式文章判据（`.codewiki/` 下非 `_` 开头的 `.md`） |
| `auditExistingArticles(repoRoot, skipRels)` | `function` | 存量坏页体检（只取 error 级） |
| `healExistingArticles(repoRoot, skipRels)` | `function` | 存量坏页先修再删，返回 `{ repairs, drops }` |
| `findOrphanPages(opts)` | `function` | `source_files` 全部失效的孤儿页 |
| `findStaleModulePages(opts)` | `function` | 不属于当前模块树的过期模块页 |
| `findSupersededLegacyPages(opts)` | `function` | 源码已被当前树接手的旧原生页 |
| `findDeprecatedConceptPages(repoRoot, keepPages)` | `function` | 废弃 `.codewiki/concepts/` 目录整目录清理 |

`applyNativeOutput` 的参数中，`repoRoot`、`report` 必填；`docsDir` 用于读入口页正文；`advanceBaseline`、`entryMode`（默认 `keep`）、`dryRun`、`noChanges`、`extraFiles`、`pruneRoots`、`deleteFiles`、`deps` 控制事务行为；签名保留 `beforeCommit` 参数，当前实现未使用。

---

## 7. 真机问题与设计取舍

- **中文路径与 merge commit**：不加 `-c core.quotepath=false` 或不解码八进制转义，中文模块名合法产物会被判「混入 wiki 外路径」；`git show --name-only` 不加 `--first-parent` 时 merge commit 输出为空，越界检查被洗白成 `ok`。
- **缺页静默成功**：`cw index` 对 frontmatter 解析失败的文章静默 `continue`（例如 `title: 核心: 引擎` 被 serde_yaml 解析成嵌套映射），退出码仍 0；因此必须有索引收录核验。
- **无变化轮不是干净轮**：真机五仓验证里四个仓库全是 `no_change` 轮，若无条件短路则残留页一个都清不掉，且渲染规则改进后的死链（如 `dsh-hindsight-on-demand` 的 363 条跨页链接）永远留在库里。这正是 `normalize`、`delete-only` 两个例外的来源。
- **不兼容旧产物是有意的**：`modules/` 仅承载引擎产物；判据每多一条可证特征就多一类旧页能绕过，故对非本轮写的模块页采取反向判据。`concepts/` 整体下线，`learnings/`、`decisions/` 不动。
- **基线死循环的正确解法**：不是允许 `partial` 偷偷推进基线，而是让首次编译能走成 `done`（空骨架不算未入库基线），并由存量修复/删除消掉阻塞项。

---

## 8. 相关文档

- [方案应用与输出选择（父模块）](engine-plan-application-and-output-selection.md)
- [输出解析与写集校验](engine-plan-application-and-output-selection-output-parsing.md)
- [引擎编排与执行](engine-orchestration-and-execution.md)
- [执行客户端与进程生命周期](engine-execution-client-and-process-lifecycle.md)
- [结果契约校验](engine-result-contract-validation.md)
- [清单、原生状态与工作区快照](engine-manifest-native-state-and-workspace-snapshots.md)
- [文档质量门与映射](engine-documentation-quality-and-mapping.md)
- [Wiki 生成与质量引擎](wiki-generation-and-quality-engine.md)
- [FSoft 引擎 Python 运行时](fsoft-engine-python-runtime.md)
- [共享平台与 Wiki 领域基础](shared-platform-and-wiki-domain-foundation.md)
- [Wiki 文章、变更集与作业状态辅助](wiki-article-change-set-and-job-state-helpers.md)
- [构建、补丁与环境配置](build-patch-manifest-and-environment-configuration.md)
- [命令与作业入口](extension-command-and-job-entrypoints.md)
- [Codewiki 界面面板](codewiki-ui-panel.md)
