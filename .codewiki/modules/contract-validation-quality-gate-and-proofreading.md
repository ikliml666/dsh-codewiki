---
title: 契约校验、质量门与校对（`Contract_Validation,_Quality_Gate,_and_Proofreading`）
type: module
source_files:
  - lib/engine/contract.js
  - lib/engine/proofread.js
  - lib/engine/quality-gate.js
  - lib/engine/techdocs.js
  - lib/engine/wiki-links.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Generation_and_Quality_Pipeline/engine_javascript_orchestration_and_quality/Contract_Validation,_Quality_Gate,_and_Proofreading.md
---
# 契约校验、质量门与校对（`Contract_Validation,_Quality_Gate,_and_Proofreading`）

## 简介与目的

本模块是 `dsh-codewiki` 原生编译流水线的**契约边界、采用裁决与正文修复层**，由五个 JavaScript 文件构成：

- `lib\engine\contract.js`：Node 与 Python 引擎之间的跨进程数据契约（阶段 0，`ENGINE_CONTRACT_VERSION = 3`），定义 `EngineResult`、`EngineProgress`、`EngineError` 的形状与硬不变量，并提供 `engineResult` / `engineProgress` / `engineError` / `normalizeBlocker` / `validateEngineResult`。
- `lib\engine\quality-gate.js`：原生产物的**采用门**（阶段 3，`GATE_VERSION = 1`），在 `docs` 树交回之后、写入 `.codewiki/` 与 `CodeWiki.md` 之前，把产物自洽性、目标格式契约与基线可推进性合成一个可机读裁决 `gateNativeOutput`；同时提供 `toQualityIssues` 等转换入口。
- `lib\engine\proofread.js`：**语义校对**，只对质量门报出的「死链源页」发起单轮模型改写，修正正文中的跨页链接而不放宽判据（`proofreadPages`、`deadLinkSources`、`missingLinksOf`）。
- `lib\engine\wiki-links.js`：跨页链接扫描的唯一规则来源（`scanPageLinks`、`isExternalTarget`），由质量门渲染器、校对器与文章契约共用。
- `lib\engine\techdocs.js`：把上游生成的仓库外 TechDocs 站点回读为写集项（`captureSite`），与文章共用一次回滚与一个提交。

本模块存在的核心动因来自 0.14.0 的事故：「1 篇成功 + 19 篇失败也报 done」。因此这里把三件事固定下来：**跨进程结果的语义不许含糊**、**三类问题（产品缺陷 / 能力降级 / wiki 陈旧）必须分开定位**、**校对只修正文不改判据**。本模块不启动引擎进程、不聚类、不写 `.codewiki/`、不直连模型；它只做纯数据校验、纯读判据与受控正文改写。

上游裁决链与执行编排见 [引擎执行编排](engine-execution-orchestration.md)，下游落地事务见 [Wiki 计划应用、覆盖与文档状态](wiki-plan-application-coverage-and-document-state.md)。

## 架构与依赖关系

```mermaid
flowchart TB
  subgraph ThisModule["本模块：契约、质量门与校对"]
    CON["contract.js<br/>ENGINE_STAGES / BLOCKER_KINDS / ENGINE_ERROR_CODES<br/>engineResult / engineProgress / engineError<br/>validateEngineResult"]
    WL["wiki-links.js<br/>scanPageLinks / isExternalTarget"]
    GATE["quality-gate.js<br/>gateNativeOutput / assessBaseline / renderArticle<br/>rewritePageLinks / toQualityIssues"]
    PROOF["proofread.js<br/>deadLinkSources / missingLinksOf<br/>proofreadPages"]
    TECH["techdocs.js<br/>captureSite / TECHDOCS_DIR"]
  end

  subgraph Upstream["上游协作者"]
    RN["native-run.js<br/>严格裁决链"]
    CL["client.js<br/>runEngine"]
    LLM["llm-bridge.js<br/>宿主模型通道"]
  end

  subgraph Deps["判据与工具依赖"]
    OUT["output.js<br/>validateOutput / pageAliases / bodyLength"]
    MAP["mapping.js<br/>WIKI_ENTRY / WIKI_META_REL / mapFsoftOutput"]
    AC["article-contract.js<br/>inspectArticle / parseFrontmatter / stripCode"]
    AR["article-repair.js<br/>repairFences"]
    GP["git-paths.js<br/>toPosix"]
    SNAP["workspace-snapshot.js<br/>createWorkspaceSnapshot"]
  end

  subgraph Downstream["下游消费者"]
    APPLY["apply-plan.js<br/>applyNativeOutput"]
    UI["Extension_Host_Interface_and_Job_Control<br/>面板与任务终态"]
  end

  RN -->|"构造进度帧与终态"| CON
  CL -->|"EngineResult / EngineProgress"| CON
  RN -->|"阶段 2.6 第一次裁决"| GATE
  RN -->|"死链源页"| PROOF
  RN -->|"chat(prompt, signal)"| LLM
  RN -->|"阶段 3.8 站点读回"| TECH
  GATE -->|"rendered / writable / canAdvanceBaseline / blockers"| APPLY
  GATE -->|"dead-link 源页"| PROOF
  PROOF -->|"改写 docs 正文"| DOCS["docsDir 引擎产物"]
  TECH -->|"extraFiles 写集项"| APPLY
  GATE -->|"读 docs 与 git 基线"| DOCS

  GATE --> OUT
  GATE --> MAP
  GATE --> AC
  GATE --> AR
  GATE --> WL
  GATE --> GP
  GATE --> SNAP
  PROOF --> WL
  PROOF --> AC
  PROOF --> GP
  CON --> UI
```

### 外部依赖一览

| 依赖 | 具体符号 | 在本模块中的作用 |
| --- | --- | --- |
| `node:fs` / `node:path` | `readFileSync`、`readdirSync`、`writeFileSync`、`existsSync`、`path.posix` | 读渲染源页、列举页名清单、写回校对正文、递归读 TechDocs 站点 |
| `node:child_process` | `execFileSync` | 只读 git 助手：`show HEAD:<rel>`、`rev-parse HEAD`、`status --porcelain`、`diff --name-only`、`merge-base --is-ancestor` |
| `./output.js` | `validateOutput`、`bodyLength`、`pageAliases` | 复用阶段 2 的产物自洽判据，不重写任何判定 |
| `./mapping.js` | `WIKI_ENTRY`、`WIKI_META_REL` | 入口与编译基线路径常量 |
| `../article-contract.js` | `inspectArticle`、`fencesBalanced`、`parseFrontmatter`、`stripCode`、`NATIVE_ARTICLE_OPTS` | 目标格式契约、代码围栏与 frontmatter 检查、等长代码遮蔽 |
| `../article-repair.js` | `repairFences` | 渲染前就地修复未闭合代码围栏 |
| `../git-paths.js` | `toPosix` | 路径分隔符归一 |
| `./wiki-links.js` | `scanPageLinks`、`isExternalTarget` | 门、校对、渲染器共用的唯一链接扫描规则 |

## 跨进程契约：`lib\engine\contract.js`

迁移后 Node 不再自行计算依赖图、聚类或增量，全部事实来自 Python 引擎的一次返回。契约把「引擎到底成功了没有」固定为版本化、可机读的数据，使 JobService 终态判定、面板步骤条、cw 基线、自动提交与降级提醒共用同一套解释。

### 版本与枚举

| 常量 | 取值 | 说明 |
| --- | --- | --- |
| `ENGINE_CONTRACT_VERSION` | `3` | 结果结构版本；3 补登 `'proofread'` 阶段（0.17.32 校对格子不亮的根因）。阶段枚举属于契约，变更必须升版本 |
| `ENGINE_STAGES` | `env`、`graph`、`cluster`、`articles`、`proofread`、`validate`、`index`、`baseline`、`commit` | 顺序即推进顺序；`env` 在最前（解释器 / venv / 依赖锁定），`commit` 在最后；进度帧的 `stage` 只能取本表值，否则构造即抛错 |
| `TERMINAL_OUTCOMES` | `done`、`partial`、`failed`、`cancelled` | 终态四元组 |
| `UPDATE_OUTCOMES` | `incremental`、`no_change`、`full_fallback`、`detector_failure` | 引擎自报的增量结局（源自 `update_record.json:outcome`），非终态，但是基线可否推进的第二证据源；`null` 表示非 update 轮 |
| `BLOCKER_KINDS` | `article-failed`、`article-missing`、`unmapped-change`、`unmapped-page`、`quality-gate`、`index-failed`、`baseline-failed`、`commit-failed`、`engine-error`、`cancelled`、`incremental-fallback`、`engine-timeout`、`model-channel-tripped` | 机读、稳定；新增只允许追加，不允许改名，`normalizeBlocker` 对未登记值降级为 `engine-error` |
| `ENGINE_ERROR_CODES` | `engine-missing`、`engine-deps`、`engine-timeout`、`engine-cancelled`、`engine-crashed`、`engine-protocol`、`engine-model`、`engine-output`、`engine-unknown` | `code` 决定重试语义，`message` 仅供人读；`RETRYABLE_CODES = {engine-timeout, engine-model, engine-unknown}` |

### 构造与校验

```mermaid
flowchart TD
  A["外部输入<br/>引擎 result / 进度帧 / 磁盘残留"] --> B{"来源?"}
  B -->|"协议内构造"| C["engineResult / engineProgress / engineError<br/>非法输入直接抛错"]
  B -->|"反序列化边界"| D["validateEngineResult<br/>不抛错，逐条收集 errors"]
  C --> C1["归一 outcome / stage / blockers / usage / checks<br/>engine / artifacts 字段"]
  C --> C2{"语义硬不变量"}
  C2 -->|"done 带 blockers<br/>partial 无 blockers<br/>failed 无 error<br/>updateOutcome 未登记"| E["抛错：契约破坏必须响"]
  C2 -->|"全部满足"| F["EngineResult / EngineProgress / EngineError"]
  D --> D1["检查 contractVersion / outcome / blockers /<br/>非负计数 / failed.error / updateOutcome"]
  D1 --> G["{ok, errors}"]
```

硬不变量（由 `engineResult` 与 `validateEngineResult` 双重保证）：

- `done` = 完整成功，**不许**携带 blockers（带了就是自相矛盾）；
- `partial` = 部分完成，**必须**携带至少一条 blockers（否则等于伪装成功）；
- `failed` = 失败，**必须**携带 `error`；
- `cancelled` = 取消，可携带 blockers 说明已写成的部分；
- `updateOutcome` 一旦给出就必须是登记过的枚举，否则「引擎其实退了全量」会被洗成增量成功。

`normalizeBlocker` 把未知 `kind` 归为 `engine-error`，`detail` 截断至 2000 字符，可选保留 `target` / `source`。`engineError` 对未登记 `code` 归为 `engine-unknown` 并保留原文在 `rawCode`（截断至 200 字符）便于排障；`retryable` 由 `RETRYABLE_CODES` 决定。`normalizeChecks` 仅接受 `ok === true` 的布尔值（字符串 `'true'` 不算过），非法项丢弃而非让整个 doctor 失败；`detail` 截断至 2000 字符以免把 pip 全量输出灌进终态。

`EngineResult` 的关键语义字段：

| 字段 | 含义 |
| --- | --- |
| `stage` | 引擎侧最后一个到达的阶段，面板据此解释「停在哪一步」 |
| `writtenCount` / `failedCount` | 写入与失败计数；`keptCount` / `removedCount` / `unmappedCount` 为增量统计 |
| `updateOutcome` | 增量结局；`full_fallback` / `detector_failure` 表示引擎并未真正做增量，基线不得照推 |
| `checks` | 仅 doctor 填充的逐项自检明细；其他动作恒为空数组，须按「没有自检」理解 |
| `usage` | `inputTokens`、`outputTokens`、`cachedTokens`、`requests`，非正数归一为 0 |
| `engine` | `version`、`commit`、`python`、`deps.ok` / `deps.summary`（环境是否可信的证据） |
| `artifacts` | `docsDir`、`rawTreeDir`（引擎自报的原始树指针）、`updateRecord`、`rawTree`（消费前整棵原始 docs 树快照）、`rawTreeFiles` |

`engineProgress` 接受 `stage`、`percent`（夹逼到 `[0, 100]` 并四舍五入）、`message`、`writtenCount`、`failedCount`、`totalCount`、`pagesWritten`、`detail`、`usage`、`at`；字段只增不减，旧 job 缺字段按 `0` / `null` 解释。

## 共享链接扫描规则：`lib\engine\wiki-links.js`

三处消费方（质量门 `rewritePageLinks`、校对 `missingLinksOf`、`article-contract` 内部链接）共用同一份规则，避免历史上 `[^)\s]+?\.md` 与 `[^)\s]+\.md` 分叉造成「门判死链、改写器却认不出」的不一致。

- `LINK_RE = /\[([^\]\n]*)\]\(([^)\s]+?\.md)(#[^)\s]*)?\)/g`：目标是**第一个** `.md` 结尾的那一段（惰性），`#锚点` 单独捕获。
- `scanPageLinks(text)` 返回 `{ index, whole, label, target, anchor }[]`；`index` / `whole` 支持在原文中做原位替换（调用方先用 `stripCode` 做等长遮蔽，保证偏移一致）。
- `isExternalTarget(target)` 用 `/^[a-z][a-z0-9+.-]*:/i` 判定外部协议（`https:`、`mailto:` 等），这类链接不参与页面内解析。
- 调用方需自行先剥代码语境：本函数只管语法，不管语境。

## 采用门：`lib\engine\quality-gate.js`

### 三类问题的机读分流

`gateNativeOutput` 的位置在引擎交回 `docs` 树之后、写盘之前。它把三件事合成一个裁决：

1. **产物自洽**：复用 `output.js::validateOutput`，不重写任何判定；
2. **目标格式契约**：把映射结果渲染成真正的 wiki 文章（frontmatter + 正文），再走 `article-contract.js::inspectArticle`；
3. **基线可推进性**：产物对应的 commit 必须是已提交的 HEAD（或本轮合成的工作区快照 / 源码等价 HEAD），且 `.codewiki/_meta.yaml` 的基线本身已入库。

三类问题必须分开，否则「引擎会被归咎于不是它的问题」或「wiki 的陈旧状态被当成产品缺陷」：

| 类别 | 语义 | 处置 | 类别清单 |
| --- | --- | --- | --- |
| `defect` | 产品缺陷：本次引擎产物自身的问题 | 不让其算完整成功，逐页 `action='skip'` | `missing-docs-dir`、`missing-metadata`、`missing-module-tree`、`bad-json`、`entry-missing`、`empty-body`、`article-missing`、`unmapped-page`、`source-missing`、`dead-link`、`article-contract`、`commit-mismatch`、`uncommitted-input` |
| `degradation` | 能力降级：产物可用但证据不足（页是真的、内容是真的，只是没法归属） | 可以入库，但增量 ownership 不可信，**不得推进基线** | `empty-module-tree`、`no-source-evidence`、`missing-section`、`empty-section-optional` |
| `stale` | wiki 状态陈旧：不是本次产物的错 | 如实报告；只有 `baseline-uncommitted` 会阻止推进 | `baseline-behind-head`、`baseline-uncommitted`、`baseline-absent` |

终态仍然严格：**只有三类皆空（且 `writable === true`）才是 `done`**。分类改变的是「谁来修、修什么」的定位，不是放宽闸门。`output.js` 的 `empty-module-tree` 被显式重映射为 `degradation`（whole-repository 模式下 FSoft 本就把 `module_tree.json` 留成 `{}`）；未来 `output.js` 新增类别若未映射，一律按 `article-contract` defect 报出，逼迫补齐映射而不静默吞掉。

### 基线裁决与 git 只读助手

```mermaid
flowchart TD
  A["readCommittedBaseline<br/>git show HEAD:.codewiki/_meta.yaml"] --> B{"HEAD 有 _meta.yaml?"}
  B -->|"是且 last_compiled_commit 有效"| C["source=git-head, ok=true<br/>与工作区不一致则 dirty=true"]
  B -->|"否，工作区有"| D["source=worktree-only<br/>ok=false, dirty=true<br/>基线从未入库，不得推进"]
  B -->|"两者皆无"| E["source=absent（首次编译）"]
  C --> F["assessBaseline"]
  D --> F
  E --> F
  F --> G{"requireCommittedInput?"}
  G -->|"false"| H["直接 ok:true, writable:true"]
  G -->|"true"| I["git rev-parse HEAD + uncommittedSourceChanges"]
  I --> J{"artifactCommit 是否对齐 HEAD / 快照 / 源码等价?"}
  J -->|"否"| K["commit-mismatch 或 uncommitted-input defect"]
  J -->|"是"| L{"工作区有非 wiki 未提交改动?"}
  L -->|"有且 art === consumedInputCommit"| M["consumedInput = {commit, paths}<br/>不算缺陷，记入证据"]
  L -->|"有但对不上快照"| K
  L -->|"无"| N["通过"]
  N --> O["基线陈旧分类<br/>baseline-absent / baseline-behind-head / baseline-uncommitted"]
  K --> P["ok=false，缩小基线许可"]
  O --> Q{"含 baseline-uncommitted?"}
  Q -->|"是"| R["阻塞推进：不得把未提交状态记成已消化"]
  Q -->|"否"| S["ok=true"]
```

关键实现细节：

- `readCommittedBaseline({ repoRoot, relPath = WIKI_META_REL })` 读的是**已提交的** `HEAD:.codewiki/_meta.yaml`，而不是工作区文件。插件自动提交是异步的，中间存在「已写入、未提交」窗口；把它当基线等于把未提交产物宣布成「已消化」，下次编译的 base 会指向 git 里不存在的状态。`parseMetaCommit` 会把 `last_compiled_commit: null` / `~` / 空串归一为 `null`。
- `uncommittedSourceChanges({ repoRoot })` 用 `git -c core.quotepath=false status --porcelain --untracked-files=all` 检查工作区，并排除受管写集 `WIKI_PATHS = ['.codewiki/', 'CodeWiki.md']`（它们正是本轮要写的东西）。
- `assessBaseline` 处理三种「产物 commit 不等于 HEAD 但合法」的情形：产物对应本轮合成的工作区快照 `consumedInputCommit`；产物对应编译起点 `inputCommit` 且当前 HEAD 仅因 wiki 文件前进（`sameSourceTree` 用 `git diff --name-only` 逐路径验证）；以及空骨架基线（`isEmptyBaseline`，`cw init` 初值 `last_compiled_commit: null`，没有历史进度可吞，首次编译应能推进基线）。
- 三类陈旧里只有 `baseline-uncommitted` 会阻止推进：`baseline-behind-head` 正是本轮编译要消化的对象，混入阻塞会让每次增量都落 `partial`。
- `gateNativeOutput` 返回的 `baselineEligible`（兼容字段 `canAdvanceBaseline`）**唯一的来源是 `outcome === 'done'`**。0.16.1 曾允许 `partial` 也推进基线以打破死循环，但那会把「没消化完」记成「已消化」；正确解法是让首次编译能走成 `done`（空骨架豁免）。

### 文章渲染与链接重写

```mermaid
flowchart LR
  A["映射结果 article<br/>wikiPath / type / moduleName / sourceFiles / source"] --> B["renderArticle"]
  C["FSoft 原文 body"] --> B
  D["pageMap：原始页名 → 落地 wiki 路径<br/>+ README.md / overview.md → CodeWiki.md<br/>+ pageAliases 别名"] --> B
  B --> B1["rewritePageLinks<br/>按引擎源目录解析相对链接<br/>未命中的 .md 链接降级为纯文字"]
  B1 --> B2["titleOf + yamlScalar 合成 frontmatter<br/>title / type / source_files / tags / generated_by / fsoft_page"]
  B2 --> E["checkRendered<br/>inspectArticle + bodyLength 空壳兜底"]
  E --> F["articles[].action = write / skip"]
  E --> G["rendered[] 渲染正文（含 defects 计数）"]
```

渲染的三条硬约束：

1. **正文一字不动**：不删 H1、不改标题、不补章节；只做两类规范化——剥 BOM 与跨页链接路径改写（计划明文）。
2. **frontmatter 只填有证据的字段**：`source_files` 原样来自映射（空就是空，显式写 `source_files: []`），绝不按目录名猜；`fsoft_page` 记录正文来自 FSoft 原始树的哪个文件，保证可逐字回溯。
3. **结束标记 `---` 后不插空行**：否则 `parseFrontmatter` 会把空行算进 body，让「正文一字不动」永远对不上。

`yamlScalar` 只在确实不安全时加双引号（用 `JSON.stringify` 生成合法 YAML 1.2 双引号标量）：首尾空格、控制字符、换行、`\`、`: ` / 结尾 `:`、` #` / 开头 `#`、`YAML_UNSAFE_HEAD`、`YAML_RESERVED`（`true`/`false`/`yes`/`no`/`on`/`off`/`null`/`~`/`''`）与 `YAML_NUMBER`。真实 FSoft 标题含 `# Core Engine (src/core/engine.py)`、`Support: batch & stream` 与 Windows 路径，裸值会被 `serde_yaml` 误解析，导致 `cw index` 静默漏收整篇。

`rewritePageLinks` 的关键点：

- 链接的解析基准是**引擎源页所在目录**（`sourcePath`），不是落地目录：层级布局下正文写 `x_sibling.md` 或 `../parent.md`，而落地时被拍平到 `.codewiki/modules/`，按落地目录解析会全部命不中。
- 先查 `pageMap.get(resolved)` 再退回 `pageMap.get(stripped)`，兼容扁平布局的根级同名写法；`dropUnresolved: true` 时把指向不存在页面的 `.md` 链接降级为纯文字（保留链接文字，去掉 `[]()` 语法），但「引擎编造页名」这一事实仍由 `output.js` 的 `dead-link` 如实上报。
- 只在 `stripCode` 后的非代码区域扫描，避免把文档中的语法示例改成真实路径；仅替换 `](href)` 段，保留 `[文字]` 与锚点。
- `pageMap` 合并 `README.md` / `overview.md` → `CodeWiki.md` 以及 `pageAliases(collected.pages)`，使引擎命名分歧（模块名带扩展名、子模块页加父前缀、kebab-case slug）不被误判为死链。

`checkRendered` 先走 `inspectArticle`（`NATIVE_ARTICLE_OPTS`、`allowedLinks` 为落地路径 + `CodeWiki.md`），再剥去合成 frontmatter 用 `bodyLength(pageBody) === 0` 兜住「只有 H1 的空壳页」（`inspectArticle` 的 `empty-body` 判 `body.trim()`，H1 在就非空）。

### 主入口与转换函数

`gateNativeOutput` 返回可 JSON 序列化的 `GateReport`：

| 字段 | 说明 |
| --- | --- |
| `version` / `ok` / `outcome` / `writable` / `baselineEligible` / `canAdvanceBaseline` | `outcome` ∈ `done` / `partial` / `failed`；`writable = Boolean(entry && entry.ok)`，入口不可读则整批 `failed` |
| `entry` | `{ source, path: WIKI_ENTRY, ok }` |
| `articles` | 逐篇 `{ source, wikiPath, type, pageKind, moduleName, sourceFiles, attribution, action, defects, degradations, repaired }` |
| `rendered` | 全部页的渲染结果 `{ source, wikiPath, type, content, defects }`（含缺陷页，供落地器的规范化轮与存量体检对齐渲染规则）；`includeContent: false` 可关闭 |
| `defects` / `degradations` / `stale` / `blockers` | 三类机读问题及合并后的阻塞列表（仅 `baseline-uncommitted` 一条陈旧进入 `blockers`） |
| `counts` | `pages`、`articles`、`writable`、`skipped`、`unmapped`、`defects`、`degradations`、`stale` |
| `baseline` | `headCommit`、`artifactCommit`、`source`、`consumedInput`（本轮吞下的未提交快照 commit 与路径清单） |

缺陷页先经 `repairFences` 就地修复未闭合代码围栏再渲染；修复记录写入 `articles[].repaired`，不计为缺陷、不进 blockers，避免整页 `skip` 导致下一轮从同一旧基线重复消费。

转换函数：

- `toContractBlockers(report)`：把 `report.blockers` 翻成 `contract.js` 的 `BLOCKER_KINDS`。一一对应不了的一律归 `quality-gate`（宁可粗也不能漏），原 `kind` 与 `scope` 保留在 `detail` 前缀里（如 `[dead-link/product] ...`）；`entry-missing` → `article-missing`、`unmapped-page` → `unmapped-page`、`missing-docs-dir` / `bad-json` → `engine-error`、`baseline-uncommitted` → `baseline-failed`。
- `toQualityIssues(report)`：把 gate 的 `degradations` + `defects` + 阻塞性 `stale`（仅 `baseline-uncommitted`）翻成 `update-record` 的 `qualityIssues`（`{ name, issue }[]`），作为 `judgeOutcome` 的输入之一。必须有这一条，否则 `judgeOutcome` 只按「计划内文章写成了没有」判 `done`，会把「可写但 `source_files` 为空」的证据降级洗成完整成功并推进基线。
- `isWikiOnly(path)` 辅助判定路径是否属于 `.codewiki/` 或 `CodeWiki.md` 受管写集。

## 语义校对：`lib\engine\proofread.js`

### 立场与适用范围

模型写作时会照旧版聚类记忆**编造页面名**（如 `client_review_console/status_readouts.md`、漏写 `_ui` 后缀的 `settings_and_logs.md`），质量门如实判 `dead-link`，于是仓库每轮停在 `partial`。校对层的立场必须说清楚：**它修的是正文，不是判据**；校对后的正文仍要重新过一遍质量门，改不掉就照旧判 `partial`，绝不在渲染期或终态里豁免缺页/死链。

只管一类问题——跨页链接目标不存在。这是唯一可以只看本页与页名清单就修对的问题；正文事实错误需要读源码，属于重写文章而非校对。单轮最多处理 `DEFAULT_MAX_PAGES = 6` 篇（每篇一次模型请求）。

### 校对流程

```mermaid
sequenceDiagram
  participant RN as native-run.js
  participant GT as quality-gate.js
  participant PF as proofread.js
  participant FS as docsDir 文件系统
  participant LLM as chat(prompt, signal)

  RN->>GT: gateNativeOutput 第一次裁决
  GT-->>RN: report.defects / report.blockers
  RN->>PF: deadLinkSources(report.defects ?? report.problems)
  PF-->>RN: 去重排序的死链源页列表
  alt sources 非空且未取消
    RN->>PF: proofreadPages({docsDir, sources, chat, signal})
    PF->>FS: listPageNames(docsDir) 递归收集 .md 清单
    PF->>PF: 按 maxPages 截断并过滤非已知页
    loop 每个 source
      PF->>FS: readFileSync(source)
      PF->>PF: missingLinksOf(text, source, knownSet)
      alt 无失效链接
        PF->>PF: 跳过（不消耗模型请求）
      else 有失效链接
        PF->>LLM: buildProofreadPrompt（原文 + 真实页名清单 + 失效目标）
        LLM-->>PF: PAGE 标签包裹的正文或 NO_CHANGE
        PF->>PF: parseProofreadReply + frontmatter 保护 + 失效数必须减少
        alt 通过校验
          PF->>FS: writeFileSync(source, parsed.text)
        else 未通过
          PF->>PF: 保留原文，记 notes
        end
      end
    end
    PF-->>RN: {checked, changed, failed, notes}
    RN->>GT: 若有 changed，重跑 gateNativeOutput
    GT-->>RN: 新裁决（改不掉仍 partial）
  end
```

### 核心函数

| 函数 | 职责与关键判据 |
| --- | --- |
| `deadLinkSources(problems)` | 从质量门问题里挑出死链源页，同时认 `kind === 'dead-link'`（`output.js` 对引擎原始页的判定）与 `kind === 'article-contract' && issue === 'dead-link'`（落地后契约层判定，由 `quality-gate.js` 统一改名）。只认前者会漏掉契约层兜底的那条路径 |
| `listPageNames(docsDir)` | 递归收集 `docs` 内所有 `.md` 相对路径并排序，跳过隐藏目录与 `temp/` |
| `missingLinksOf(text, source, knownSet)` | 用 `stripCode` 遮蔽后，同时扫 `[文字](x.md)`（`scanPageLinks`）与 `[[x]]` / `[[x|文字]]`（wiki 索引语法，`[[...]]` 中 `#` 锚点之前的部分）；不带 `.md` 的补 `.md` 再判；按源页目录解析相对路径；跳过 `isExternalTarget` 与 `../` 越界目标 |
| `buildProofreadPrompt({ pageName, pageText, knownPages, missingTargets })` | 给足两侧事实：本页原文、真实页名清单、门报出的失效目标。要求只改链接、不改叙述/标题/代码块/表格结构/行号锚点/frontmatter；清单里有对应页就改相对路径，找不到就降级为纯文字；无需改动则末尾单独一行写 `NO_CHANGE` |
| `parseProofreadReply(reply)` | 取 `<PAGE>...</PAGE>` 段；末尾 `NO_CHANGE` 视为 `unchanged`，去掉标记后 `trimEnd()` |
| `proofreadPages({ docsDir, sources, chat, maxPages, signal })` | 逐页执行；`signal.aborted` 即中止；模型异常记 `failed`；若校对结果缺 frontmatter（原文有）或 `after.length >= missing.length`（失效链接未减少），保留原文并记 `notes`；仅通过校验才写回并把页名加入 `changed` |

## TechDocs 站点回读：`lib\engine\techdocs.js`

上游 PR #155 用 `Path.write_text` 直接写 mkdocs 站点，不经过落地器。若让它写进 `.codewiki/`，就会开出第二条写盘通道：partial/failed 轮可能留下半成品站点，且它不与文章在同一份 pre-image 里、回滚收不走。因此 `native-run.js` 把 `techdocsDir` 指到仓库外临时位置，再由 `captureSite` 读成写集项交给 `apply-plan` 的 `extraFiles`，与文章共用一次回滚、一个提交。

- `TECHDOCS_DIR = '.codewiki/_techdocs'`：首段以 `_` 开头，`cw index` 的 `WalkDir` 会跳过相对路径以 `_` 开头的项，因此站点 `.md` 不进索引，也不会被 `findArticlesMissingFromIndex` 判成「写集里的 .md 没被收录」。
- `captureSite({ siteDir, destDir = TECHDOCS_DIR })`：递归收集 `siteDir` 下所有文件，逐个以 utf8 读取；含 U+FFFD（非 utf8 文本，如图片、字体、压缩资源）或读取失败的文件跳过并记入 `skipped`（落地器 `extraFiles` 的 `content` 必须是字符串，塞二进制等于写坏文件）。返回 `{ files: [{ rel, content }], captured, skipped }`。
- 站点是**引擎原始产物**的可浏览版本（来自 `docsDir`，与 `_native-state/docs` 同源），不是 `.codewiki/modules/` 里过了质量门、链接改成 wiki 小写 slug 的加工页；两者各有用途，不要求逐字相同。
- 读回失败只记 `notes`，不拖垮编译；无变化轮跳过读回以免制造纯改动提交。

## 端到端数据流

```mermaid
sequenceDiagram
  participant RN as native-run.js
  participant PY as entry.py 引擎
  participant CON as contract.js
  participant OUT as output.js
  participant GATE as quality-gate.js
  participant PF as proofread.js
  participant TECH as techdocs.js
  participant AP as apply-plan.js

  RN->>PY: runEngine({action: generate|update})
  PY-->>RN: stdout progress / result JSON-lines
  RN->>CON: engineProgress / engineResult / engineError
  CON-->>RN: 契约化进度帧与终态
  RN->>OUT: validateOutput({docsDir, repoRoot, componentFiles})
  OUT-->>RN: {collected, mapped, problems}
  RN->>GATE: gateNativeOutput 第一次裁决
  GATE->>OUT: 复用 validateOutput / pageAliases / bodyLength
  GATE->>GATE: renderArticle + checkRendered + assessBaseline
  GATE-->>RN: GateReport（defects / degradations / stale / blockers）
  RN->>PF: deadLinkSources → proofreadPages（仅死链源页）
  PF-->>RN: {checked, changed, failed, notes}
  opt 有改写
    RN->>GATE: gateNativeOutput 重新裁决
    GATE-->>RN: 新 GateReport
  end
  RN->>GATE: toContractBlockers / toQualityIssues
  RN->>TECH: captureSite({siteDir, destDir: TECHDOCS_DIR})
  TECH-->>RN: 写集项 extraFiles
  RN->>AP: applyNativeOutput({report, extraFiles, ...})
  AP-->>RN: ApplyResult（最弱环节裁决终态）
```

## 关键不变量与失败语义

| 不变量 | 判据与实现 | 失败处置 |
| --- | --- | --- |
| 契约语义不矛盾 | `engineResult` 强制 `done` 无 blockers、`partial` 有 blockers、`failed` 有 error、`updateOutcome` 已登记；`validateEngineResult` 在反序列化边界逐条复核 | 构造期抛错 / 校验返回 `{ok:false, errors}`，绝不静默归一 |
| 阶段枚举即契约 | `ENGINE_STAGES` 补登 `'proofread'`；`engineProgress` 对未登记 stage 抛错，`native-run.js` 不吞异常 | 编程错误当场响，避免面板「校对格子不亮」 |
| 三类问题分开 | `defect`（产物错）、`degradation`（证据不足）、`stale`（wiki 陈旧）机读分派；只有三类皆空才 `done` | 分类决定「谁来修」，不放宽闸门 |
| 基线只认已提交 | `readCommittedBaseline` 读 `HEAD:.codewiki/_meta.yaml`；`baseline-uncommitted` 阻塞推进；`baselineEligible = outcome === 'done'` | 未提交状态不得固化成已提交基线；空骨架豁免首次编译 |
| 校对不改判据 | 只改跨页链接；缺 frontmatter 或失效链接未减少即保留原文；改完必须重跑门 | 改不掉照旧 `partial`，绝不豁免死链 |
| 链接规则同源 | `scanPageLinks` / `isExternalTarget` 由门、校对、渲染器共用，`stripCode` 等长遮蔽 | 门与改写器的结论不会分叉 |
| 站点回读受写集约束 | 只收 utf8 文本，落在 `.codewiki/_techdocs/`，经 `extraFiles` 与文章同事务 | 二进制素材跳过并记 `skipped`；读回失败只记 note |

## 参数与运行依赖

| 参数 / 常量 | 默认值 | 说明 |
| --- | --- | --- |
| `ENGINE_CONTRACT_VERSION` / `GATE_VERSION` | `3` / `1` | 结果结构与门禁报告版本 |
| `docsDir` | 必填 | 引擎产出的原始 `docs` 目录；`gateNativeOutput`、`proofreadPages`、`captureSite` 的核心输入 |
| `repoRoot` | `null` | 给出时执行 `source-missing` 检查与 git 基线裁决 |
| `componentFiles` | `{}` | 组件 id → 仓库相对文件，`source_files` 的唯一证据 |
| `overviewName` | `'overview.md'` | 入口页在 `docs` 中的名字，映射到 `WIKI_ENTRY`（`CodeWiki.md`） |
| `baseline` | `null` | `readCommittedBaseline` 的结果，不给则现读 |
| `requireCommittedInput` | `true` | 是否要求产物对应干净的已提交 HEAD |
| `consumedInputCommit` / `inputCommit` | `null` | 本轮工作区快照 commit / 编译起点 HEAD，用于源码等价与吞下未提交改动的判定 |
| `includeContent` | `true` | 是否在 `GateReport.rendered` 中带渲染正文 |
| `DEFAULT_MAX_PAGES` | `6` | 单轮校对最多处理的页数 |
| `NO_CHANGE` | `'NO_CHANGE'` | 模型回复标记「本页无需改动」 |
| `TECHDOCS_DIR` | `'.codewiki/_techdocs'` | TechDocs 站点落地目录（首段 `_`，不进 `cw index`） |

插件构建与部署侧：`package.json` 声明 `@ikliml666/dsh-codewiki` 版本 `0.22.1`、ESM（`"type": "module"`）、Node `>=24.9.0`，随包发布 `lib` 与 `tools/fsoft-engine/setup-env.sh`；`cordis.patch.yml` 中的 `nativeEngine`、`nativeEnginePython`、`nativeEngineEntry`、`nativeEngineTimeoutMs`、`techdocs` 决定被引擎命令、超时与站点导出开关。环境不闭合时由 `doctor` 以 `engine-deps` 明确失败，不降级到旧 Node 通道；环境脚本见 [fsoft 引擎工具链探针与环境](fsoft-engine-tooling-probes-and-environment.md)，配置说明见 [构建、部署与配置](build-deployment-configuration.md)。

## 与其他模块的关系

| 关联模块 | 交互内容 |
| --- | --- |
| [引擎执行编排](engine-execution-orchestration.md) | 规定 `engine → gate → apply` 的严格裁决链；`runEngine` 产出契约化 `EngineResult` / `EngineProgress`，`terminateProcessTree` 保证超时/静默/取消时整树终止 |
| [引擎调用与原生执行器 · 原生编译编排](engine-invocation-and-native-runner-native-orchestration.md) | 阶段 2.6 / 2.9 调用 `gateNativeOutput`、`deadLinkSources`、`proofreadPages`、`captureSite`；阶段 5 用 `settle` + `engineResult` 强制终态契约，按 `weakest` 取最弱环节 |
| [引擎调用与原生执行器 · Node-Python 客户端](engine-invocation-and-native-runner-node-python-client.md) | `runEngine` 构造 `engineResult` / `engineError` / `engineProgress`；超时与静默且 `writtenCount > 0` 时按 `partial` 交付并给 `engine-timeout` blocker |
| [执行输出与进程存活性支持](execution-output-and-process-liveness-support.md) | `validateOutput` 的 11 类 `problems`、`pageAliases`、`bodyLength` 是质量门分流与 `pageMap` 的直接输入 |
| [LLM 与 OpenAI 桥](llm-and-openai-bridges.md) | 为校对提供 `chat(prompt, signal)` 单轮文本生成；`engine-model` / `model-channel-tripped` 与桥的限流、熔断统计共享语义 |
| [清单、锁定与工作区快照](manifest-locking-and-workspace-snapshots.md) | `createWorkspaceSnapshot` 提供 `consumedInputCommit`，使 `assessBaseline` 能区分「产物吞下未提交改动」与「变化丢失」 |
| [Wiki 计划应用、覆盖与文档状态](wiki-plan-application-coverage-and-document-state.md) | `applyNativeOutput` 消费 `report.writable`、`rendered`、`canAdvanceBaseline`、`blockers`，并把 `toContractBlockers` 的词表与 `APPLY_STAGES` 对齐 |
| [文章文档工具](article-document-utilities.md) | `inspectArticle`、`parseFrontmatter`、`fencesBalanced`、`stripCode`、`NATIVE_ARTICLE_OPTS` 与 `repairFences` 提供目标格式契约与就地修复 |
| [扩展宿主接口与任务控制](extension-host-interface-and-job-control.md) | `ENGINE_STAGES`（含 `proofread`）与 `BLOCKER_KINDS` 驱动面板步骤条、进度百分比与终态文案 |
| [引擎 Python 分析运行时](engine-python-analysis-runtime.md) | `entry.py` 产出 `docs` 树、`metadata.json`、`module_tree.json`、`update_record.json` 与阶段心跳，是契约与质量门的原始数据来源 |
