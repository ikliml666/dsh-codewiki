---
title: 原生产物采用门、跨页链接、TechDocs 回读与工作区快照
type: module
source_files:
  - lib/engine/quality-gate.js
  - lib/engine/techdocs.js
  - lib/engine/wiki-links.js
  - lib/engine/workspace-snapshot.js
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5/engine_5_quality_gate.md
---
# 原生产物采用门、跨页链接、TechDocs 回读与工作区快照

## 简介与定位

本页是 `engine_5_quality_gate` 模块的文档，对应 `@ikliml666/dsh-codewiki`（见 `package.json`）中原生 FSoft 引擎通道的**采用门（quality gate）及其配套提交对齐设施**。它位于「引擎把 docs 树交回来之后」与「写进 `.codewiki/` 与 `CodeWiki.md` 之前」之间，回答的唯一问题是：**这批产物能不能被 wiki 采用、基线能不能推进、责任该归谁**。

模块由四个文件组成：

| 文件 | 核心导出 | 职责 |
| --- | --- | --- |
| `lib/engine/quality-gate.js` | `gateNativeOutput`、`assessBaseline`、`readCommittedBaseline`、`uncommittedSourceChanges`、`renderArticle`、`rewritePageLinks`、`yamlScalar`、`titleOf`、`toContractBlockers`、`toQualityIssues` | 采用裁决：产物自洽 + 目标格式契约 + 基线可推进性，输出机读 `GateReport` |
| `lib/engine/wiki-links.js` | `scanPageLinks`、`isExternalTarget` | 跨页 `.md` 链接的唯一扫描规则，供质量门、文章契约、校对共用 |
| `lib/engine/techdocs.js` | `captureSite`、`TECHDOCS_DIR` | 把仓库外生成的 mkdocs 站点回读为写集项，纳入同一次回滚与提交 |
| `lib/engine/workspace-snapshot.js` | `createWorkspaceSnapshot`、`snapshotExists`、`shortSha` | 用独立 index 合成含工作区改动的临时 commit（不挂 ref），让引擎的 `commit_id` 记账有真实对象 |

本模块是 [engine_5.md](engine-5.md) 的四个子模块之一：Python 运行时适配见 [engine_5_python_runtime.md](engine-5-python-runtime.md)，git 路径/作业日志/幂等存储见 [engine_5_job_state.md](engine-5-job-state.md)，本地工作区检索见 [engine_5_workspace_search.md](engine-5-workspace-search.md)。上游的产物收集与映射（`lib/engine/output.js`、`lib/engine/mapping.js`）、文章契约与围栏修复（`lib/article-contract.js`、`lib/article-repair.js`）见 [CodeWiki_Generation_Engine_Pipeline/engine.md](engine.md) 与 [engine_article_governance.md](engine-article-governance.md)；落地器 `applyNativeOutput` 见 [engine_apply_plan.md](engine-apply-plan.md)；结果契约与 blocker 枚举见 [engine_2.md](engine-2.md)；宿主作业服务与面板集成见 [Extension_UI,_Command_Controller,_and_Host_Integration.md](extension-ui-command-controller-and-host-integration.md)。

## 架构与依赖关系

```mermaid
flowchart TB
  subgraph Host["宿主编排 index.js / createJobService"]
    JOB["startNativeRun / tickNative"]
    SNAP["workspace-snapshot.js<br/>createWorkspaceSnapshot"]
    TD["techdocs.js<br/>captureSite"]
  end

  subgraph Upstream["前置产物层（其余分片）"]
    OUT["output.js<br/>validateOutput / bodyLength / pageAliases"]
    MAP["mapping.js<br/>WIKI_ENTRY / WIKI_META_REL"]
    AC["article-contract.js<br/>inspectArticle / NATIVE_ARTICLE_OPTS<br/>parseFrontmatter / fencesBalanced / stripCode"]
    AR["article-repair.js<br/>repairFences"]
    GP["git-paths.js<br/>toPosix"]
  end

  subgraph Gate["本模块：quality-gate.js"]
    GATE["gateNativeOutput"]
    BASE["readCommittedBaseline / assessBaseline<br/>uncommittedSourceChanges"]
    RENDER["renderArticle / rewritePageLinks<br/>yamlScalar / titleOf / checkRendered"]
    BRIDGE["toContractBlockers / toQualityIssues"]
  end

  subgraph Shared["本模块：链接规则"]
    WL["wiki-links.js<br/>scanPageLinks / isExternalTarget"]
  end

  subgraph Downstream["下游消费"]
    APPLY["apply-plan.js<br/>applyNativeOutput"]
    REC["update-record.js<br/>contract BLOCKER_KINDS"]
  end

  JOB --> SNAP
  JOB --> TD
  JOB --> GATE
  SNAP -->|"consumedInputCommit"| GATE
  TD -->|"extraFiles → .codewiki/_techdocs"| APPLY
  GATE --> OUT
  GATE --> MAP
  GATE --> AC
  GATE --> AR
  GATE --> GP
  GATE --> BASE
  GATE --> RENDER
  GATE --> WL
  RENDER --> AC
  RENDER --> WL
  GATE -->|"GateReport"| APPLY
  GATE --> BRIDGE
  BRIDGE --> REC
```

依赖要点：

- **不重写任何既有判定**：`gateNativeOutput` 直接复用 `validateOutput`、`inspectArticle` 与 `NATIVE_ARTICLE_OPTS`；`checkRendered` 只追加「剥掉自合成 frontmatter 后的 `bodyLength`」这一条兜底判据。
- **跨页链接单一规则**：`rewritePageLinks` 与 `article-contract.js` 的 `collectWikiLinks` 都消费 `wiki-links.js` 的 `scanPageLinks`，`isExternalTarget` 由调用方按需跳过外部协议。
- **与落地器共享渲染产物**：`GateReport.rendered` 提供全部页的 `{source, wikiPath, type, content, defects}`，正常轮只写 `defects === 0` 的页，规范化轮全写（见 [engine_apply_plan.md](engine-apply-plan.md)）。
- **运行环境**：`package.json` 要求 Node `>=24.9.0`，通过 `dsh.bundle.patch` 指向 `cordis.patch.yml`；`techdocs` 导出开关与 `nativeEnginePython` 等配置见 `cordis.patch.yml`。FSoft Python 环境由 `tools/fsoft-engine/setup-env.sh` 在插件仓库外建立（详见 [engine_5.md](engine-5.md)）。

## 质量门 `gateNativeOutput`

### 三层合成

1. **产物自洽**：调用 `validateOutput({ docsDir, repoRoot, componentFiles, overviewName })`，得到 `collected` 与 `mapped`，并把 `validation.problems` 逐条分流到缺陷/降级。未登记的新类别不允许静默吞掉，统一包装成 `article-contract` 缺陷上报。
2. **目标格式契约**：为每篇映射结果读原始正文、按需修复围栏、调用 `renderArticle` 合成 frontmatter 与正文，再经 `checkRendered`（`inspectArticle` + 空正文兜底）判定。
3. **基线可推进性**：调用 `assessBaseline`（透传 `allowLateChanges`），读取 `collected.json.metadata.generation_info.commit_id`，与当前 HEAD 及已提交基线比对。

### 三类问题的机读分级

这是模块存在的核心理由。0.14.0 曾把「1 篇成功 + 19 篇失败」报成 `done`；但把一切塞进同一个 `blockers` 数组同样有害——引擎会被归咎于不是它的问题，wiki 的陈旧状态会被当成产品缺陷。因此 `blockers` 中的每一项都带 `kind` 与 `scope`，分类如下：

| 类别 | 含义 | 处置 |
| --- | --- | --- |
| `defect`（`scope: product`） | 本次引擎产物自身的问题：缺入口/缺页/空正文/死链/`source_files` 指向不存在的文件/frontmatter 坏/围栏未闭合/产物 commit 对不上 HEAD | 不算完整成功；有缺陷的页 `action: 'skip'` |
| `degradation`（`scope: product`） | 产物可用但证据不足：`whole-repository` 模式 `module_tree` 为空、单页 `source_files` 为空、warning 级章节缺口 | 可入库，但增量 ownership 不可信，不得推进基线 |
| `stale`（`scope: wiki`） | 既有 wiki 陈旧，不是本次产物的错：基线落后 HEAD、基线只在工作区未提交、从未编译过 | 如实报告；仅 `baseline-uncommitted` 阻止基线推进（`allowLateChanges` 时除外） |

**终态严格不变**：`blockers` 由全部 `defects`、全部 `degradations` 与 `stale` 中仅 `baseline-uncommitted` 组成；`writable` 要求入口页存在且通过检查，`outcome` 为 `failed`（不可写）→ `partial`（有 blocking）→ `done`（blocking 为空）。`baseline-behind-head`、`baseline-absent` 只报告、不阻断。因此 `baselineEligible`（兼容字段 `canAdvanceBaseline`）与 `outcome === 'done'` 完全等价。0.16.1 曾允许 `partial` 推进基线以打破重复消费死循环，但那与落地器「partial 不推基线」矛盾；正确的解法是让首次编译的空骨架（`isEmptyBaseline`）不算「未入库基线」。唯一的例外是 `allowLateChanges = true`（本轮基线推进到已提交的起点 `inputCommit`）：此时 `stale` 中的 `baseline-uncommitted` 也不进入 `blockers`，因为放行推进正好消除脏基线。

### 问题类别常量

- `GATE_VERSION = 1`
- `GATE_DEFECT_KINDS`：`missing-docs-dir`、`missing-metadata`、`missing-module-tree`、`bad-json`、`entry-missing`、`empty-body`、`article-missing`、`unmapped-page`、`source-missing`、`dead-link`、`article-contract`、`commit-mismatch`、`uncommitted-input`
- `GATE_DEGRADATION_KINDS`：`empty-module-tree`、`no-source-evidence`、`missing-section`、`empty-section-optional`
- `GATE_STALE_KINDS`：`baseline-behind-head`、`baseline-uncommitted`、`baseline-absent`

`pushDefect` / `pushDegradation` 会校验类别是否登记，未登记即抛错，保证消费者按 `kind` 分派时不会遇到野值。

### 入口页与逐篇渲染流程

```mermaid
flowchart TD
  A["gateNativeOutput 输入"] --> B["validateOutput<br/>output.js"]
  B --> C{"validation.problems"}
  C -->|"empty-module-tree"| D["degradation"]
  C -->|"其余已登记 defect"| E["defect"]
  C -->|"未登记类别"| F["article-contract defect"]
  B --> G["构造 pageMap<br/>源页→落地路径 + README.md/overview.md→CodeWiki.md + pageAliases"]
  G --> H["入口页 overview.md<br/>bodyLength / fencesBalanced"]
  B --> I["逐篇循环"]
  I --> J["读 docsDir 源页"]
  J --> K{"fencesBalanced?"}
  K -->|"不闭合"| L["repairFences<br/>记录 repaired 原因"]
  K -->|"闭合"| M["原正文"]
  L --> N["renderArticle<br/>rewritePageLinks + 合成 frontmatter"]
  M --> N
  N --> O["checkRendered<br/>inspectArticle + bodyLength 兜底"]
  O --> P{"severity"}
  P -->|"error"| Q["article-contract defect<br/>action=skip"]
  P -->|"warning"| R["degradation"]
  O --> S["sourceFiles 为空?"]
  S -->|"是"| T["no-source-evidence degradation"]
  S -->|"否"| U["action=write"]
  H --> V["assessBaseline"]
  Q --> V
  R --> V
  T --> V
  U --> V
  V --> W["合成 outcome / writable / baselineEligible / blockers / counts"]
```

入口页判定：`mapped.entry` 必须存在且可读，除标题外有正文（`bodyLength > 0`），代码围栏闭合；否则 `writable = false`、`outcome = 'failed'`。

**`pageMap` 的四个来源**（这是跨页链接能落地的关键）：

1. `mapped.articles` 的 `a.source → a.wikiPath`；
2. 入口页 `mapped.entry.source → WIKI_ENTRY`（即 `CodeWiki.md`）；
3. 根页别名 `README.md` 与 `overview.md` 统一指向 `WIKI_ENTRY`；
4. `pageAliases(collected.pages)` 合并引擎命名与正文写法的分歧（模块名带扩展名、子模块页加父前缀），避免同一批链接在 `output.js` 被当死链而在渲染期被放过。

`allowedLinks` 取 `pageMap.values()` 与 `WIKI_ENTRY` 的并集，交给 `inspectArticle` 判落地后的死链。

### `GateReport` 结构

```text
{
  version, ok, outcome: 'done' | 'partial' | 'failed',
  writable, baselineEligible, canAdvanceBaseline,  // 兼容别名
  entry: { source, path: 'CodeWiki.md', ok } | null,
  articles: [{ source, wikiPath, type, pageKind, moduleName,
               sourceFiles, attribution, action: 'write'|'skip',
               defects, degradations, repaired }],
  rendered: [{ source, wikiPath, type, content, defects }],  // includeContent=true 时
  defects, degradations, stale, blockers,
  counts: { pages, articles, writable, skipped, unmapped,
            defects, degradations, stale },
  baseline: { headCommit, artifactCommit, source, consumedInput, lateChanges }
}
```

`rendered` 收录**全部页**（含 `defects > 0` 的页），而不是只收可写页：渲染规则演进后，若落地器看不见旧落地页，这些页在 `no_change` 轮会一直以旧样式留在库中，死链永远修不掉；写不写由落地器按轮次决定。

### 下游桥接

- `toContractBlockers(report)`：把 `blockers` 映射到 `contract.js` 的 `BLOCKER_KINDS`（如 `entry-missing`/`article-missing` → `article-missing`，`unmapped-page` → `unmapped-page`，`missing-docs-dir`/`bad-json` → `engine-error`，`baseline-uncommitted` → `baseline-failed`）；一一对应不了的一律归 `quality-gate`，并在 `detail` 前缀保留原 `[kind/scope]`，宁可粗也不能漏。
- `toQualityIssues(report)`：把 `degradations`、`defects` 及 `baseline-uncommitted` 翻成 `update-record` 的 `qualityIssues`，作为 `judgeOutcome` 的输入。必须有这一条，因为 `judgeOutcome` 只按「计划内文章写成没有」判 `done`，会把「可写但 `source_files` 为空」的成功页放过去并推进基线；`stale` 中只有 `baseline-uncommitted` 进入，其余陈旧正是本轮要消化的对象。

## 基线裁决与工作区一致性

```mermaid
flowchart TD
  A["readCommittedBaseline<br/>git show HEAD:.codewiki/_meta.yaml"] --> B{"HEAD 中有该文件?"}
  B -->|"是"| C["source=git-head<br/>parseMetaCommit → commit<br/>对比工作区文件判 dirty"]
  B -->|"否，工作区有"| D["source=worktree-only<br/>ok=false, dirty=true<br/>baseline-uncommitted"]
  B -->|"两者都无"| E["source=absent<br/>baseline-absent"]
  C --> F{"commit 为 null 且 worktreeCommit 为 null?"}
  F -->|"是（空骨架）"| G["isEmptyBaseline → baseline-absent<br/>允许首次编译推进"]
  F -->|"否"| H{"ok 且非 dirty?"}
  H -->|"否"| I["baseline-uncommitted<br/>阻止推进"]
  H -->|"是"| J{"base.commit === HEAD?"}
  J -->|"是"| K["基线对齐"]
  J -->|"否"| L["baseline-behind-head<br/>仅报告"]
```

关键助手：

| 函数 | 作用与不变量 |
| --- | --- |
| `git(repoRoot, args, { timeout = 15000 })` | 只读 `execFileSync`，失败返回 `null`，`maxBuffer` 8 MB |
| `parseMetaCommit(text)` | 从 `_meta.yaml` 提取 `last_compiled_commit`，把 YAML 的 `null`、`~`、空串归为 `null`（否则字面量 `"null"` 会被当成真实基线） |
| `readCommittedBaseline({ repoRoot, relPath = WIKI_META_REL })` | **只读 `git show HEAD:.codewiki/_meta.yaml`**，绝不读工作区文件作基线；插件自动提交存在「已写入、未提交」窗口，把它当基线会把未提交产物宣布成「已消化」 |
| `uncommittedSourceChanges({ repoRoot })` | `git status --porcelain --untracked-files=all` 排除 `.codewiki/` 与 `CodeWiki.md`（`WIKI_PATHS`），其余改动均视为未提交源码；重命名取 ` -> ` 右侧 |
| `isEmptyBaseline(base)` | `last_compiled_commit` 缺失的空骨架（`cw init` 初值 `null`），无历史进度可吞，不算未入库基线 |
| `sameSourceTree(root, artifactCommit, headCommit)` | `git diff --name-only` 判两 commit 的差异是否只含 `WIKI_PATHS`，用于编译期间插件自动提交导致 HEAD 仅因 wiki 文件前进的场景 |
| `assessBaseline(o)` | 综合产物 `commit_id`、HEAD、快照 commit、基线，返回 `{ ok, headCommit, artifactCommit, defects, stale, writable, consumedInput, lateChanges }` |

`assessBaseline` 的几条例外与证据口径：

- **聚合工作区快照**：若 `artifactCommit === consumedInputCommit`（由 `workspace-snapshot.js` 造出的含工作区改动快照），脏工作区不再是 `uncommitted-input` 缺陷，而是记入 `consumedInput = { commit, paths }`，在任务记录里可见「这轮吞了哪些未提交改动」。快照不挂 ref，基线仍由 `cw` 记成 HEAD，未提交改动的连续性靠 `native-state` 的 `unconsumed` 携带。
- **HEAD 仅因 wiki 前进**：`inputCommit` 为编译起始 HEAD、与 `artifactCommit` 相同且 `sameSourceTree` 为真时，视为源码等价，不报 `commit-mismatch`。
- **`requireCommittedInput = false`**：直接返回 `ok: true, writable: true`，跳过所有缺陷与陈旧检查。
- **`allowLateChanges = true`（编译期间又有新提交/脏文件）**：基线只推进到已提交的起点 `inputCommit`，把「迟到变化」记入 `lateChanges` 而不拦基线。两种判据：① 产物 commit 属于本轮（等于 `inputCommit`/快照 commit，或与 HEAD 源码等价）且是 HEAD 的祖先，或产物正是挂在本轮起点之上的无 ref 快照 commit → 记 `{ kind: 'head-advanced' }`，新增提交留待下一轮增量消化；② 工作区仍有未提交源码改动但产物已覆盖本轮起点 → 记 `{ kind: 'worktree-dirty' }`，未提交路径由 `state.json` 的 `unconsumed` 与下轮 `mergeUnconsumed` 保留，结束时新冒出的脏文件也会作为下一轮 `changeSet` 的 `unstaged`/`untracked` 被完整捕获。既非本轮起点、也不在同一祖先链上的产物 commit 仍报 `commit-mismatch`，`detail` 区分「HEAD 前进」与「分支切换」两种情形。`gateNativeOutput` 把 `baselineReport.lateChanges` 原样透传到 `GateReport.baseline.lateChanges`（默认 `[]`），供上层落 note。
- **阻塞项**：`defects` 与 `stale` 中仅 `baseline-uncommitted` 会阻止推进（把工作区未提交状态固化成已提交基线是不可逆的记账错误）；`allowLateChanges = true` 时该条目也不再阻塞（推进到已提交起点能消除脏基线）。

## 文章渲染与跨页链接重写

### `yamlScalar(value)`

`cw` 用 `serde_yaml` 解析 frontmatter；真实标题会出现 `# Core Engine (src/core/engine.py)`、`Support: batch & stream`、Windows 反斜杠路径等。裸 plain scalar 含 `: ` 或 ` #` 会被解析成嵌套映射或注释，导致 `cw index` 静默跳过整篇文章。策略是**只在确实不安全时加双引号**：`JSON.stringify` 的 JSON 字符串字面量是合法 YAML 1.2 双引号标量；安全形态保留裸值以与既有文章观感一致。不安全条件包括首尾空格、控制字符、换行、反斜杠、`: ` / 末尾 `:`、` #` / 开头 `#`、`YAML_UNSAFE_HEAD`、`YAML_RESERVED`（`true/false/yes/no/on/off/null/~/''`）及 `YAML_NUMBER`。

### `titleOf(bodyText, fallback)` 与 `renderArticle({ article, body, pageMap })`

- 从正文提取首个 H1 文本作 `title`，提不到回退 `moduleName` / `source` / `untitled`。
- 正文只做两类规范化：剥 BOM、`rewritePageLinks` 改跨页路径；**措辞与结构一字不动**，不删 H1、不补章节。
- frontmatter 只填有证据的字段：`title`、`type`、`source_files`（空则显式写 `source_files: []`，区分「声明为空」与「没声明」）、`tags: []`、`generated_by: fsoft-native`、`fsoft_page`（原始引擎页路径，保证逐字可回溯）。
- 结束 `---` 后**不插空行**：`parseFrontmatter` 会把空行算进 body，破坏「正文一字不动」的可复核性。

### `rewritePageLinks(text, pageMap, articleWikiPath, sourcePath, { dropUnresolved })`

- 以 `stripCode(src)` 生成等长掩码，只在非代码区域扫描 `scanPageLinks`，偏移与原文一致，倒序应用编辑，避免破坏语法示例。
- 跳过 `isExternalTarget(m.target)` 的外部协议链接，非 `.md` 链接（源码引用）原样保留。
- 相对路径先按 **引擎源页目录 `sourcePath`** 解析，再退回原样名字：`sourceDir` 而非落地目录才是正文 `x_sibling.md` / `../parent.md` 的解析基准（落地时页被拍平到 `.codewiki/modules/`）。
- 命中后只替换 `](href)` 段落保留 `[文字]`；按落地目录 `articleWikiPath` 计算相对路径，跨目录补 `./`。
- `dropUnresolved: true` 时，引擎编造的不存在页名降级为纯文字（保留链接文字），写进 wiki 的每条 `.md` 链接都必须是可达目标；「引擎编造页名」的事实仍由 `output.js` 的 `dead-link` 如实上报。
- `pageMap` 为空时整篇原样返回，保证「没有映射时正文一字不动」。

### `checkRendered({ content, article, cwd, fsoftPage, allowedLinks })`

调用 `inspectArticle(content, { ...NATIVE_ARTICLE_OPTS, cwd, articlePath: posix(article.wikiPath), expectedType: article.type, allowedLinks })`，再补一条判据：用 `parseFrontmatter` 剥掉自合成头之后算 `bodyLength(pageBody) === 0` → `empty-body` error。`bodyLength` 只跳过首个标题行、直接喂全文会把 8 行 frontmatter 当成正文；`inspectArticle` 的 `empty-body` 只看 `body.trim()`，H1 在就非空——两者都会放过空壳页，这条兜底正好补住。

`error` → `article-contract` 缺陷且该页 `action: 'skip'`；`warning`（原生通道下的 `missing-section` / `empty-section-optional`）→ `degradation`，不丢掉也不拒写。

## 共享跨页链接扫描 `wiki-links.js`

`LINK_RE = /\[([^\]\n]*)\]\(([^)\s]+?\.md)(#[^)\s]*)?\)/g`，约定目标是**第一个** `.md` 结尾的那一段（惰性），锚点 `#...` 单独捕获。

- `scanPageLinks(text)` 返回 `{ index, whole, label, target, anchor }[]`；调用方若需忽略代码块与行内代码，传入 `stripCode` 后的等长文本，即可在原文中按 `index`/`whole` 原位替换。
- `isExternalTarget(target)` 判定 `/^[a-z][a-z0-9+.-]*:/i`（`https:`、`mailto:` 等），这类不参与页面内解析。

单一规则避免了历史上 `article-contract.js`、`proofread.js`、`quality-gate.js` 三处正则分叉导致的「门判死链、改写器却认不出」问题。

## TechDocs 站点回读 `techdocs.js`

上游 PR #155（`a1b9f4a`）在 `codewiki/cli/techdocs_generator.py:406` 用 `Path.write_text` 直接写盘，绕过落地器。为避免开出第二条写盘通道（partial/failed 轮留半成品、与文章不在同一 pre-image、回滚收不走），由 `entry.py` 把目标目录指到仓库外临时位置，再由本模块读成写集项交给 `apply-plan` 的 `extraFiles`，与文章共用一次回滚、一个提交。

- `TECHDOCS_DIR = '.codewiki/_techdocs'`：首段以 `_` 开头，`cw index` 的 `WalkDir` 会跳过以 `_` 开头的相对路径（既不被索引收录，也不会被 `findArticlesMissingFromIndex` 判成「写集里的 `.md` 没被收录」）。
- `captureSite({ siteDir, destDir = TECHDOCS_DIR })`：递归 `walkFiles` 收集文件，只收 UTF-8 文本；`readFileSync` 失败或内容含 U+FFFD 的记录进 `skipped`（图片、字体、压缩资源被跳过，不硬塞进字符串写集）。返回 `{ files: [{ rel, content }], captured, skipped }`。
- 站点是**引擎原始产物**（`docsDir` 同源）的可浏览版本，不是 `.codewiki/modules/` 中过了质量门、链接已改成 wiki 小写 slug 的加工页，两者不必逐字相同。

## 工作区快照 `workspace-snapshot.js`

FSoft 只从 `<old_commit>..<new_commit>` 取 diff，未提交改动不进 `update_record`；而 `lib/change-set.js` 采到的四路改动只做记账（`state.json` 的 `unconsumed`）。于是工作区脏时，文章写的是工作区内容，`metadata.json` 的 `commit_id` 却只能写 HEAD，下一轮增量会漏掉这批改动。

`createWorkspaceSnapshot({ repoRoot, changeSet })` 用**独立 `GIT_INDEX_FILE`**（`os.tmpdir()` 下的临时目录）走 `read-tree parent → add -A -- . → write-tree → commit-tree tree -p parent`，得到一个含全部工作区改动的真实 commit 对象，**不写任何 ref**：

- 用户的分支、HEAD、工作区与真实 index 一个字节都不动；
- sha 真实可达，可被 `rev-parse` 校验，引擎写进 `metadata.generation_info.commit_id` 后下一轮可作 `old_commit`；
- 不挂 ref，不能作为已提交基线推进，`gc` 后自然消失。

`changeSet` 中 `staged`/`unstaged`/`untracked` 全空时不造快照（`ok: false` + 原因）；任何失败一律 `ok: false` + `error`，调用方退回「用 HEAD 记账」并记 note，绝不因造不出快照让编译失败。`snapshotExists({ repoRoot, sha })` 用 `cat-file -t` 校验对象类型为 `commit`（排障/测试用，不参与裁决）；`shortSha(sha)` 取前 12 字符供日志与 note 使用。

## 完整时序与数据流

```mermaid
sequenceDiagram
  participant H as index.js / createJobService
  participant S as workspace-snapshot.js
  participant P as Python 引擎（仓库外 docsDir）
  participant T as techdocs.js
  participant G as quality-gate.js
  participant A as apply-plan.js

  H->>S: createWorkspaceSnapshot(repoRoot, changeSet)
  S-->>H: 临时 commit sha（不挂 ref）
  H->>P: 启动 entry.py，传入 commitId=快照或 HEAD
  P-->>H: EngineResult + docsDir + metadata.json
  H->>T: captureSite(siteDir)
  T-->>H: extraFiles（.codewiki/_techdocs/...）
  H->>G: gateNativeOutput(docsDir, repoRoot, consumedInputCommit, inputCommit, allowLateChanges)
  G->>G: validateOutput → pageMap → renderArticle → checkRendered → assessBaseline
  G-->>H: GateReport（outcome / rendered / blockers / baselineEligible）
  H->>H: toContractBlockers / toQualityIssues → update-record
  H->>A: applyNativeOutput(report, extraFiles, deleteFiles)
```

## 关键设计约束与事故复盘

| 主题 | 约束 | 来源/依据 |
| --- | --- | --- |
| 三类分级 | `defect` / `degradation` / `stale` 分开，只有三类皆空才是 `done` 且可推进基线；0.14.0 曾把 1 成功 + 19 失败报成 `done` | `lib/engine/quality-gate.js` |
| 基线真实性 | 只读 `git show HEAD:.codewiki/_meta.yaml`；工作区未提交基线不得当作已提交基线推进 | `lib/engine/quality-gate.js` |
| 链接改写 | 真机测得 420 条内部链接有 412 条失效（引擎页名 `agent_runtime.md` → slug `agent-runtime.md`），必须按落地页名原位重写 | `rewritePageLinks` |
| 解析基准 | 相对链接按引擎源目录解析而非落地目录；扁平布局下真机 Wxxy-CampusLogin 曾因此 25 条全成死链 | `rewritePageLinks` |
| 别名合并 | 真机 dsh-git-worktree 29 条 dead-link 中 19 条属于 `pageAliases` 分歧；`README.md`/`overview.md` 统一指向 `CodeWiki.md` | `pageMap` 构造 |
| frontmatter 安全 | `serde_yaml` 对裸值 `: ` / ` #` 静默跳过整篇；仅在确实不安全时 `JSON.stringify` 引号化 | `yamlScalar` |
| 围栏修复 | 先 `repairFences` 再渲染，避免整页 `action='skip'` → `partial` → 基线不推进 → 下一轮从同一旧基线重复消费 | `gateNativeOutput` 逐篇循环 |
| 空壳兜底 | 剥掉自合成 frontmatter 再算 `bodyLength`，补住 `bodyLength` 与 `inspectArticle` 对空壳页的双重遗漏 | `checkRendered` |
| rendered 全集 | 渲染结果收全部页而非仅可写页，让规范化轮能对齐库里旧规则的落地页 | `gateNativeOutput` |
| 站点单通道 | TechDocs 站点先出仓库再 `captureSite` 成 `extraFiles`，与文章共用回滚和提交 | `lib/engine/techdocs.js` |
| 快照隔离 | 独立 `GIT_INDEX_FILE` + 不挂 ref，既让 `commit_id` 指向真实树，又不能伪造成已提交基线 | `lib/engine/workspace-snapshot.js` |
| 迟到变化 | 编译期间 HEAD 前进或工作区又变脏时，`allowLateChanges` 让基线推进到已提交起点并把变化记入 `lateChanges`，留待下一轮增量消化，而不是整轮卡住 | `assessBaseline` |

## 相关文档

- 父模块总览：[engine_5.md](engine-5.md)；平台总览：[Workspace_Search,_Quality,_and_Vendored_FSoft_Platform.md](workspace-search-quality-and-vendored-fsoft-platform.md)
- 同分片：[engine_5_python_runtime.md](engine-5-python-runtime.md)、[engine_5_job_state.md](engine-5-job-state.md)、[engine_5_workspace_search.md](engine-5-workspace-search.md)、[fsoft-engine.md](fsoft-engine.md)
- 流水线衔接：[CodeWiki_Generation_Engine_Pipeline/engine.md](engine.md)、[engine_article_governance.md](engine-article-governance.md)、[engine_apply_plan.md](engine-apply-plan.md)、[engine_2.md](engine-2.md)、[engine_3.md](engine-3.md)、[engine_4.md](engine-4.md)
- 宿主集成：[Extension_UI,_Command_Controller,_and_Host_Integration.md](extension-ui-command-controller-and-host-integration.md)
