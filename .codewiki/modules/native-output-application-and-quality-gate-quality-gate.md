---
title: 原生输出采用门与质量裁决（quality-gate）
type: module
source_files:
  - lib/engine/quality-gate.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Production_and_FSoft_Engine_Runtime/FSoft_Engine_JS_Runtime/Native_Output_Application_and_Quality_Gate/Native_Output_Application_and_Quality_Gate_quality_gate.md
---
# 原生输出采用门与质量裁决（quality-gate）

本模块实现引擎流水线的**阶段 3：原生产物的采用门（quality gate）**，位于 `lib/engine/quality-gate.js`。它处在「引擎把 `docs` 树交回来之后、写进 `.codewiki/` 与 `CodeWiki.md` 之前」，负责把一批 FSoft 原生产物合成一个可机读的裁决，回答三个问题：**产物能否被 wiki 采用**、**哪些页可以写盘**、**本轮能否推进编译基线**。

阶段 2 的 `output.js` 只判「产物自身是否自洽」（页在不在、正文空不空、链接指的东西在不在计划内）；本模块额外叠加「目标格式契约」与「基线可推进性」两道判据，并把所有问题严格分成 `defect` / `degradation` / `stale` 三类，让运维能准确定位「谁来修、修什么」，而不是把引擎缺陷、能力降级与 wiki 陈旧状态混成一个 `blockers` 数组。

## 1. 模块定位与上下游关系

```mermaid
flowchart TB
  subgraph P2["阶段 2：产物自洽（output.js）"]
    A1["validateOutput<br/>收集 docs 页与映射计划"]
    A2["buildWritePlan<br/>mapping.js"]
  end
  subgraph P3["阶段 3：采用门（本模块 quality-gate.js）"]
    B1["gateNativeOutput<br/>主入口与裁决合成"]
    B2["渲染层<br/>renderArticle / rewritePageLinks / yamlScalar"]
    B3["契约层<br/>inspectArticle / checkRendered"]
    B4["基线层<br/>readCommittedBaseline / assessBaseline"]
    B5["适配层<br/>toContractBlockers / toQualityIssues"]
  end
  subgraph P4["阶段 4：落地与记账"]
    C1["applyNativeOutput<br/>apply-plan.js"]
    C2["toContractBlockers → contract.js<br/>update-record / judgeOutcome"]
  end
  subgraph DEPS["共享底层工具"]
    D1["article-contract.js<br/>inspectArticle / fencesBalanced / stripCode / NATIVE_ARTICLE_OPTS"]
    D2["article-repair.js<br/>repairFences"]
    D3["wiki-links.js<br/>scanPageLinks / isExternalTarget"]
    D4["git-paths.js<br/>toPosix"]
    D5["git CLI<br/>rev-parse / show / status / diff"]
  end

  A1 --> B1
  A2 --> A1
  B1 --> B2 --> B3
  B1 --> B4
  B1 --> B5
  B5 --> C2
  B1 -- "GateReport（writable / rendered / baselineEligible）" --> C1
  B2 -.-> D1
  B2 -.-> D3
  B2 -.-> D4
  B3 -.-> D1
  B3 -.-> D2
  B4 -.-> D4
  B4 -.-> D5
  C1 -.-> D5
```

运行与打包上下文：`lib/engine/quality-gate.js` 随 `lib` 目录一起发布（见 `package.json` 的 `files`），包要求 `node >=24.9.0`；基线裁决依赖外部 `git` CLI，落地侧依赖 `cw` 可执行文件（由 `apply-plan.js` 通过 `deps.cwBinary` 或 `process.env.DSH_CODEWIKI_CW` 解析，默认 `cw`），而本模块的 `readCommittedBaseline` / `assessBaseline` 只做只读 git 查询，不直接调用 `cw`。

相关模块文档（避免重复展开）：

- 父模块与兄弟模块：[原生输出应用与质量门](native-output-application-and-quality-gate.md)、[落地器 apply-plan](native-output-application-and-quality-gate-apply-plan.md)
- 阶段 2 产物校验与结果契约：[引擎入口、结果契约与输出](engine-entrypoint-result-contract-and-output.md)
- 文章契约与修复：[文章与 Wiki 文档流水线](article-and-wiki-document-pipeline.md)
- 基线、快照与引擎状态：[原生运行时生命周期与快照状态](native-runtime-lifecycle-and-snapshot-state.md)
- 映射、校对与链接：[文档映射、校对与链接](documentation-mapping-proofreading-and-links.md)
- Python 原生引擎侧：[FSoft 引擎 Python 运行时](fsoft-engine-python-runtime.md)

## 2. 核心设计：三类问题必须分开

0.14.0 的教训是「1 篇成功 + 19 篇失败也报 done」；但反过来把一切都塞进单个 `blockers` 数组同样有害——引擎会被归咎于不是它的问题，或者 wiki 的陈旧状态被当成产品缺陷。因此 `GATE_VERSION = 1` 的报告同时给出三个机读数组，消费者按 `kind` 分派：

| 类别 | 含义 | 典型处置 | 是否阻塞 `done` | 是否阻塞基线推进 |
| --- | --- | --- | --- | --- |
| `defect` | 产品缺陷：本次引擎产物自身的问题（缺入口/缺页/空正文/死链/坏 frontmatter/产物 commit 不是 HEAD） | 修引擎或重跑；本轮不算完整成功 | 是 | 是（通过 `outcome !== 'done'`） |
| `degradation` | 能力降级：产物可用但证据不足（whole-repository 模式 `module_tree` 为空、`source_files` 为空、章节结构缺口） | 可以入库，但增量 ownership 不可信 | 是 | 是 |
| `stale` | wiki 状态陈旧：不是本次产物的错（基线落后 HEAD、基线仅在工作区未提交、首次编译） | 如实报告；仅 `baseline-uncommitted` 会阻止推进 | 仅 `baseline-uncommitted` | 仅 `baseline-uncommitted` |

**终态仍然严格：只有三类皆空才是 `done`。** 分类改变的是定位与归因，而不是放宽闸门。特别是「基线未入库」必须阻止推进：把工作区的未提交状态固化成已提交基线是不可逆的记账错误。

### 2.1 稳定可机读的类别常量

新增类别只允许追加，消费者按 `kind` 分派：

`GATE_DEFECT_KINDS`（13 项）：

| kind | 说明 |
| --- | --- |
| `missing-docs-dir` | 引擎根本没产出 docs（不可能采用） |
| `missing-metadata` | 缺 `metadata.json`，无法确定产物对应哪个 commit |
| `missing-module-tree` | 缺 `module_tree.json` |
| `bad-json` | JSON 存在但不可解析 |
| `entry-missing` | 没有 `overview.md` → 没有 `CodeWiki.md` 入口，整批不可入库 |
| `empty-body` | 页除标题外没有正文（写进 wiki 就是空壳） |
| `article-missing` | 模块树里有模块但没有对应页 |
| `unmapped-page` | 页在 docs 里但映射不到 wiki 的任何位置 |
| `source-missing` | `source_files` 指向仓库里不存在的文件 |
| `dead-link` | 正文相对链接指向计划外的页 |
| `article-contract` | 渲染后的文章未过 `article-contract.js` 的 error 级判据 |
| `commit-mismatch` | 产物对应的 commit 不是当前 HEAD（对不上代码） |
| `uncommitted-input` | 工作区有未提交的源码改动 → 产物反映的不是任何 commit |

`GATE_DEGRADATION_KINDS`（4 项）：`empty-module-tree`（whole-repository 模式归属证据整体缺失）、`no-source-evidence`（该页 `source_files` 为空，未臆造但增量归属不可用）、`missing-section`（原生通道缺要求章节，warning 级）、`empty-section-optional`（章节存在但空，warning 级）。原生通道的章节要求与空 `source_files` 口径统一由 `article-contract.js` 的 `NATIVE_ARTICLE_OPTS` 定义，本模块与落地器的存量体检共用该唯一定义。

`GATE_STALE_KINDS`（3 项）：`baseline-behind-head`（既有 wiki 基线落后 HEAD，正是本轮编译目的，只报告）、`baseline-uncommitted`（基线只在工作区未提交，不得当作已提交基线推进）、`baseline-absent`（从没有过基线，首次编译）。

## 3. 主流程与数据流

```mermaid
flowchart TD
  S["gateNativeOutput(opts)"] --> V["1. validateOutput<br/>复用 output.js 的产物自洽判定"]
  V --> M["问题分流<br/>empty-module-tree → degradation<br/>其余登记类别 → defect<br/>未知类别 → article-contract defect"]
  M --> E{"2. 入口 overview.md<br/>存在且可读？"}
  E -- 否 --> DF["entry-missing / empty-body / article-contract<br/>writable=false"]
  E -- 是 --> PM["3. 构造 pageMap<br/>原始页名 → 落地 wiki 路径<br/>合并 README.md / overview.md 别名与 pageAliases"]
  PM --> R["4. 逐篇处理 mapped.articles"]
  R --> RF["读正文 → fencesBalanced<br/>不闭合则 repairFences 就地修复"]
  RF --> RE["renderArticle<br/>合成 frontmatter + rewritePageLinks"]
  RE --> CK["checkRendered<br/>inspectArticle(NATIVE_ARTICLE_OPTS) + bodyLength 兜底"]
  CK --> CL{"issue severity"}
  CL -- error --> PD["defect: article-contract<br/>article.action = 'skip'"]
  CL -- warning --> PG["degradation: missing-section / empty-section-optional"]
  PG --> SE{"sourceFiles 为空？"}
  PD --> SE
  SE -- 是 --> NS["degradation: no-source-evidence"]
  SE -- 否 --> AP["article.action = 'write' 或 'skip'<br/>rendered 收录全部页"]
  NS --> AP
  AP --> B["5. assessBaseline<br/>commit 对齐 + 工作区脏改动 + 基线陈旧"]
  B --> F["6. 终态合成<br/>writable / outcome / baselineEligible / blockers"]
  DF --> F
```

### 3.1 主入口 `gateNativeOutput`

签名与参数：

| 参数 | 默认值 | 用途 |
| --- | --- | --- |
| `docsDir` | 必填 | 引擎产出的 docs 目录 |
| `repoRoot` | `null` | 用于 `source_files` 存在性与 git 基线判定 |
| `componentFiles` | `{}` | 组件 id → 仓库相对文件，作为 `source_files` 的唯一证据来源 |
| `overviewName` | `'overview.md'` | 入口页文件名 |
| `baseline` | `null` | `readCommittedBaseline` 的结果；不给则现读 |
| `requireCommittedInput` | `true` | 是否要求产物对应已提交且干净的 HEAD |
| `consumedInputCommit` | `null` | 本轮合成的工作区快照 commit；产物对它的即为「对得上」 |
| `inputCommit` | `null` | 本轮编译开始时的 HEAD；编译期间 HEAD 仅因 wiki 文件前进时用于源码等价判定 |
| `includeContent` | `true` | 是否在返回值 `rendered` 中携带渲染后的正文 |

执行步骤：

1. **产物自洽**：调用 `validateOutput({ docsDir, repoRoot, componentFiles, overviewName })`，一次性拿到 `collected`、`mapped`、`problems`。`collected` 原样带出（含 `metadata.generation_info.commit_id`），避免二次读盘造成判据漂移。
2. **分类映射**：`empty-module-tree` 归为 `degradation`（whole-repository 模式下 FSoft 把 `module_tree.json` 留成 `{}`，页是真的、只是没法归属）；其余已登记问题按 `DEFECT_SET` 归 `defect`；`output.js` 未来新增类别不许静默吞掉，统一报成 `article-contract` 缺陷并附 `未映射的产物问题 <kind>` 迫使此处补全映射。`pushDefect` / `pushDegradation` 会校验类别是否在常量集合中，否则抛错。
3. **入口检查**：`mapped.entry` 必须存在且可读；用 `bodyLength` 判空正文、`fencesBalanced` 判代码围栏闭合。入口坏了则 `entry.ok = false`，`writable = false`，整批不可入库。
4. **跨页链接映射与逐篇渲染/契约检查**（见第 4 节）。
5. **基线裁决**：从 `collected.json.metadata?.generation_info?.commit_id` 取 `treeCommit`，调用 `assessBaseline`，把其 `defects` 并入 `defects`、`stale` 单独留存。
6. **终态合成**：`writable = Boolean(entry && entry.ok)`；`blocking` 汇总 `defects`、`degradations` 与 `stale` 中的 `baseline-uncommitted`；`outcome` 为 `failed`（不可写）→ `partial`（有 blocking）→ `done`（三类皆空）；`baselineEligible = outcome === 'done'`。

### 3.2 返回值 `GateReport`（可 JSON 序列化）

| 字段 | 说明 |
| --- | --- |
| `version` | `GATE_VERSION = 1` |
| `ok` | `outcome === 'done'` |
| `outcome` | `'done' \| 'partial' \| 'failed'` |
| `writable` | 入口是否可用；落地器据此决定是否写盘 |
| `baselineEligible` / `canAdvanceBaseline` | 语义一致的基线许可；后者为兼容老调用方/旧 job 记录 |
| `entry` | `{ source, path: WIKI_ENTRY, ok }` 或 `null` |
| `articles` | 逐篇裁决：`source`、`wikiPath`、`type`、`pageKind`、`moduleName`、`sourceFiles`、`attribution`、`action` (`'write'`/`'skip'`)、`defects`、`degradations`、`repaired` |
| `rendered` | 逐篇渲染结果 `{ source, wikiPath, type, content, defects }`，供落地器写盘与规范化轮使用 |
| `defects` / `degradations` / `stale` | 三类机读问题，条目含 `kind`、`scope`、`detail`，部分含 `source`、`target`、`issue` |
| `blockers` | 阻塞项汇总视图（defects + degradations + 阻塞性 stale） |
| `counts` | `pages`、`articles`、`writable`、`skipped`、`unmapped`、`defects`、`degradations`、`stale` |
| `baseline` | `headCommit`、`artifactCommit`、`source`、本轮吞下的 `consumedInput` |

## 4. 文章渲染与格式契约

```mermaid
flowchart LR
  A["docs 原始正文"] --> B["剥 BOM"]
  B --> C["rewritePageLinks<br/>stripCode 屏蔽代码区<br/>scanPageLinks 扫描<br/>按 sourceDir 解析 → pageMap 命中<br/>未命中 .md 降级为纯文字"]
  C --> D["titleOf 提取 H1"]
  D --> E["yamlScalar 安全序列化<br/>frontmatter: title / type /<br/>source_files / tags / generated_by / fsoft_page"]
  E --> F["checkRendered<br/>inspectArticle(NATIVE_ARTICLE_OPTS)<br/>+ bodyLength 剥头后兜底"]
  F --> G["rendered + articles 裁决"]
```

### 4.1 `pageMap` 的构造与链接重写

引擎产物页名是 `agent_runtime.md`，落地时按 slug 规则改为 `agent-runtime.md`，而正文里的跨页链接仍写原名；不重写就会造成点开 404（真机测得本仓 420 条内部链接有 412 条失效）。因此 `gateNativeOutput` 构造 `pageMap`：

1. 遍历 `mapped.articles`：`posix(a.source) → posix(a.wikiPath)`，并加入入口 `entry.source → WIKI_ENTRY`。
2. 把 `README.md`、`overview.md` 两个别名统一指向 `WIKI_ENTRY`（对应上游 FSoft 对根页的命名）。
3. 合并 `pageAliases(collected.pages)` 的别名表（模块名带扩展名、子模块页加父前缀两种固定分歧；真机 `dsh-git-worktree` 一轮 29 条 dead-link 中 19 条属于此类）。
4. `allowedLinks` 取 `pageMap.values()` 与 `WIKI_ENTRY` 的并集，供契约层的链接检查使用。
5. `rewritePageLinks(text, pageMap, articleWikiPath, sourcePath, { dropUnresolved })` 只改「路径」不动正文措辞：
   - 用 `stripCode` 做等长掩码，行内代码与围栏块中的示例链接不改；
   - 用 `scanPageLinks` 与 `isExternalTarget` 扫描并排除外链、非 `.md` 源码引用；
   - 链接的解析基准是**引擎源页所在目录** `sourceDir`，而非落地目录（层级布局下正文写 `x_sibling.md` / `../parent.md`，落地后被拍平到 `.codewiki/modules/` 单层，按落地目录解析会一条都命不中，真机 `Wxxy-CampusLogin` 25 条即因此失效）；
   - 先按 `sourceDir` 解析再退回「原样名字」，兼容扁平布局；
   - 命中时只替换 `](href)` 部分，同目录写文件名、跨目录补 `./`，保留 anchor；
   - `pageMap` 为空时整篇原样返回，保证「没有映射时正文一字不动」；
   - `dropUnresolved = true` 时把引擎编造的、不在 `pageMap` 中的 `.md` 链接降级为纯文字（保留链接文字）；「引擎编造页名」这一事实仍由 `output.js` 的 `dead-link` 如实上报，不在渲染期静默吞掉。

### 4.2 `renderArticle` 与 `yamlScalar`

`renderArticle({ article, body, pageMap })` 把映射出的文章渲染为完整 wiki 文本，三条硬约束：

1. **正文一字不动**：只做剥 BOM 与链接路径规范化，不删 H1、不补章节、不改措辞，保证「wiki 里这篇 = 引擎产出的那篇」可逐字复核。
2. **frontmatter 只填有证据的字段**：`title` 来自 `titleOf`（H1 文本，否则模块名）；`type` 来自映射；`source_files` 原样来自映射（空则显式写 `source_files: []`，不按目录名猜）；`tags: []`；`generated_by: fsoft-native`；`fsoft_page` 记录引擎源文件以便回溯。
3. **结束 `---` 后不插空行**：`parseFrontmatter` 会把空行算进 body，插空行会让逐字比对永远失败。

`yamlScalar(value)` 负责 YAML 标量安全序列化：真实 FSoft 页标题包含 `# Core Engine (src/core/engine.py)`、`Support: batch & stream`、Windows 反斜杠路径等，裸 plain scalar 会被 `serde_yaml`（`cw` 的 `parse_frontmatter`）解析成嵌套映射或截断注释，导致整篇被 `cw index` 静默跳过。因此仅在确实不安全时加双引号（`JSON.stringify` 是合法 YAML 1.2 双引号标量），触发条件包括首尾空格、控制字符、换行、反斜杠、`: `、结尾 `:`、` #`、开头 `#`、首字符属于 `YAML_UNSAFE_HEAD`、命中 `YAML_RESERVED`（`true`/`false`/`yes`/`no`/`on`/`off`/`null`/`~`/空串）或 `YAML_NUMBER`。安全形态保持裸值以与既有文章观感一致。

### 4.3 `checkRendered` 与围栏修复

逐篇读入正文后，若 `fencesBalanced(body)` 不平衡，先调用 `repairFences(body)` 就地修复（删掉多余关闭标记或文末补 ```` ``` ````），并把 `repaired` 原因记入 `articles` 供上层写入 `update-record` 的 note——修复记录不算缺陷、不进 blockers。不修的代价是整页 `action = 'skip'`，本轮 outcome 变 `partial`、基线不推进，下一轮从同一旧基线重算变化集，同一批文件全部重写一遍。

随后 `renderArticle` 产出 `content`，`checkRendered` 调用 `inspectArticle(content, { ...NATIVE_ARTICLE_OPTS, cwd: repoRoot, articlePath: posix(a.wikiPath), expectedType: a.type, allowedLinks })`，并追加一条兜底判据：先 `parseFrontmatter` 剥掉本模块合成的 frontmatter，再用 `bodyLength(pageBody) === 0` 判空正文。必须剥头的原因是 `bodyLength` 只跳过首行标题，直接喂全文会把 8 行 frontmatter 当成正文，而 `inspectArticle` 的 `empty-body` 判 `body.trim()`（有 H1 即非空），两条已有路径都会放过只有标题的空壳页。

`inspectArticle` 的 `severity === 'error'` 映射为 `defect: article-contract` 且该页 `action = 'skip'`；warning 级映射为 `degradation`（`missing-section` / `empty-section-optional`）。此外 `sourceFiles` 为空时追加 `no-source-evidence` 降级：页照写，但增量归属不可用。

`rendered` **收全部页**（含 `defects > 0` 的页），而非只收可写页。早先只收 `action === 'write'` 的页，导致落地器永远看不见「有缺陷的旧落地页」：渲染规则改进后这些页在库里继续是旧样子，`no_change` 轮又短路回去（真机 `dsh-hindsight-on-demand` 的 363 条死链多数挂在缺陷页上）。写不写由落地器按轮次决定：正常轮只写 `defects === 0` 的页，规范化轮全写。

## 5. 基线裁决：提交对齐与工作区快照

基线判定的核心问题是：产物对应的 commit 是否与当前源码对齐、既有 wiki 基线是否位于已提交历史中。

```mermaid
flowchart TD
  A["assessBaseline"] --> B{"requireCommittedInput?"}
  B -- false --> Z["ok=true / writable=true<br/>无缺陷无陈旧"]
  B -- true --> C["git rev-parse HEAD<br/>readCommittedBaseline（若未传）"]
  C --> D{"art 存在且为 40 位 sha？"}
  D -- 否 --> D1["defect: missing-metadata<br/>或 commit-mismatch"]
  D -- 是 --> E{"art === HEAD<br/>或 art === consumedInputCommit<br/>或 headSourceEquivalent？"}
  E -- 否 --> E1["defect: commit-mismatch"]
  F["uncommittedSourceChanges<br/>git status --porcelain<br/>排除 .codewiki/ 与 CodeWiki.md"] --> G{"有非 wiki 脏改动？"}
  G -- 是 --> H{"consumed 存在且 art === consumed？"}
  H -- 是 --> H1["consumedInput = { commit, paths }<br/>不作为缺陷"]
  H -- 否 --> H2["defect: uncommitted-input"]
  G -- 否 --> I{"git status 失败？"}
  I -- 是 --> I1["defect: commit-mismatch"]
  D1 --> S["基线陈旧分类"]
  E1 --> S
  E -- 是 --> F
  H1 --> S
  H2 --> S
  I1 --> S
  I -- 否 --> S
  S --> T{"base.source / base.ok / base.dirty"}
  T -- absent 或 isEmptyBaseline --> T1["stale: baseline-absent"]
  T -- "!ok 或 != git-head 或 dirty" --> T2["stale: baseline-uncommitted<br/>阻塞推进"]
  T -- "base.commit !== headCommit" --> T3["stale: baseline-behind-head"]
  T -- 其余 --> T4["无陈旧"]
  T1 --> U["ok = defects 为空且无 baseline-uncommitted<br/>writable = true"]
  T2 --> U
  T3 --> U
  T4 --> U
```

### 5.1 `readCommittedBaseline`

读的是**已提交**的基线：`git show HEAD:.codewiki/_meta.yaml`，而不是工作区文件。原因：插件自动提交是异步的，存在「已写入、未提交」窗口；把工作区 `_meta.yaml` 当基线等于把一堆未提交的产物宣布成「已消化」，而 git 里没有它们的记录，下次编译的 base 会指向不存在的状态，变化要么重复消费要么永久失明。

共用解析器 `parseMetaCommit` 用 `/^last_compiled_commit:\s*(\S+)\s*$/m` 提取并去掉引号，把 `''`、`'null'`、`'~'` 归一为 `null`（`cw init` 写的是 `last_compiled_commit: null`，不归一会产生字面量 `"null"` 被当成真实基线 commit）。默认 `relPath = WIKI_META_REL`。

返回结构 `{ ok, source, commit, worktreeCommit, dirty, reason }`，`source` 取 `'git-head'` / `'worktree-only'` / `'absent'`：

- `git-head`：HEAD 中有该文件；`ok = Boolean(head)`；若工作区 commit 与 HEAD 不同则 `dirty = true`。
- `worktree-only`：工作区有、HEAD 没有 → `ok = false`、`commit = null`、`dirty = true`，不能当作已提交基线。
- `absent`：两者皆无（首次编译）。

`isEmptyBaseline(base)` 识别「空骨架」：`commit` 与 `worktreeCommit` 均为空且 `source` 为 `worktree-only` 或 `git-head`。这种文件没有任何历史进度可吞，推进它不会把未提交状态记成已消化；首次编译因此能走成 `done`（否则空骨架会被 `worktree-only` 判成未入库基线，永远推进不了）。

### 5.2 `uncommittedSourceChanges` 与 `sameSourceTree`

`uncommittedSourceChanges({ repoRoot })` 执行 `git -c core.quotepath=false status --porcelain --untracked-files=all`，解析 porcelain v1 的 `XY<space>path`（重命名取 `orig -> new` 的 `new` 一侧），排除 `WIKI_PATHS = ['.codewiki/', 'CodeWiki.md']` 自身产物。剩余任何改动都意味着引擎读到的源码不在任何 commit 里。

`sameSourceTree(root, artifactCommit, headCommit)` 在编译期间 HEAD 仅因 wiki 文件前进时判定源码等价：执行 `git diff --name-only --no-renames`，若变更路径全部落在 `WIKI_PATHS` 内则返回 `true`。配合 `headSourceEquivalent`（`input` 为 40 位 sha、`art === input`、`art !== headCommit`、`sameSourceTree` 为真）允许推进基线。

**脏工作区与合成快照**：`native-run` 在 1.9 段把工作区改动合成临时 commit（`consumedInputCommit`）。当 `art === consumed` 时，那些未提交改动**已经进了这批文章**（快照 `read-tree` 后 `add -A`，树内容即工作区），此时记为 `consumedInput = { commit, paths }` 而非 `uncommitted-input` 缺陷；快照不挂 ref 仍要紧——基线由 `cw` 记成 HEAD 而非快照 sha，未提交改动的连续性靠 `native-state` 的 `unconsumed` 携带。反过来，若产物对不上快照（如 `art` 是 HEAD 或别的东西）才真的没覆盖，照旧拦基线。上层据此在任务记录里落一条 note，让「脏工作区也能推基线」可见。

### 5.3 陈旧分类与阻塞范围

`assessBaseline` 只对 `stale` 中 `kind === 'baseline-uncommitted'` 的条目阻止推进，其余陈旧（`baseline-behind-head`、`baseline-absent`）正是本轮编译要消化或首次编译的正常状态，混入阻塞会让每次增量都落 `partial`，把诚实终态退化成永远不完整。最终返回 `{ ok, headCommit, artifactCommit, defects, stale, writable: true, consumedInput }`；`ok = defects.length === 0 && blockingStale.length === 0`。注意 `ok` 只反映基线可推进性，与 `writable`（入口可用）分开；`requireCommittedInput = false` 时直接短路返回 `ok: true`。

## 6. 上层适配：与落地器及 update-record 的接线

```mermaid
sequenceDiagram
  participant E as 引擎入口 client.js
  participant G as gateNativeOutput
  participant A as applyNativeOutput
  participant C as contract.js / update-record

  E->>G: gateNativeOutput({ docsDir, repoRoot, componentFiles, ... })
  G->>G: validateOutput → 分流 → 渲染 → 契约 → assessBaseline
  G-->>E: GateReport
  E->>A: applyNativeOutput({ report, ... })
  Note over A: writable=false 拒写<br/>gateOutcome !== done 记 gate-partial 且不推基线<br/>正常轮只写 defects===0 的 rendered 页<br/>规范化轮全写
  E->>C: toContractBlockers(report) → normalizeBlocker
  E->>C: toQualityIssues(report) → judgeOutcome
```

### 6.1 `toContractBlockers(report)`

把 `report.blockers` 翻成 `contract.js` 的 `BLOCKER_KINDS`，一一对应不了的一律归 `'quality-gate'`（宁可粗也不能漏），并把原 `kind` 与 `scope` 保留在 `detail` 前缀 `[${b.kind}/${b.scope}] ${b.detail}`（截断 2000 字）中，同时保留 `source`、`target`。映射表：

| gate kind | contract kind |
| --- | --- |
| `entry-missing` / `article-missing` | `article-missing` |
| `unmapped-page` | `unmapped-page` |
| `missing-docs-dir` / `bad-json` | `engine-error` |
| `baseline-uncommitted` | `baseline-failed` |
| `empty-body` / `dead-link` / `source-missing` / `article-contract` / `commit-mismatch` / `uncommitted-input` / `empty-module-tree` / `no-source-evidence` | `quality-gate` |
| 其他（含缺失映射的新类别） | `quality-gate` |

### 6.2 `toQualityIssues(report)`

把 gate 结论翻成 `update-record` 的 `qualityIssues`（`judgeOutcome` 的输入之一），输出 `[{ name, issue }]`：

- 遍历 `degradations`，再遍历 `defects`，格式为 `[${kind}] ${detail}`（截断 300 字），`name = target ?? null`。
- 遍历 `stale`，**只收 `baseline-uncommitted`**。

存在理由：`judgeOutcome` 只按「计划内文章写成了没有」判 done，一篇「可写但 `source_files` 为空」的页在它眼里是成功，会把 outcome 判成 done 并推进基线；而空 `source_files` 是增量归属不可用的证据降级，推进基线等于把归属不明的产物记成已消化。gate 已把它算作 blocking，阶段 4 接线必须显式喂给 `judgeOutcome`，两条判定路径不能一个严一个松。[落地器](native-output-application-and-quality-gate-apply-plan.md) 同样读 `report.writable`、`report.outcome`、`report.rendered` 与 `canAdvanceBaseline`，实现 `normal` / `normalize` / `delete-only` / `idle` 四轮次与事务回滚。

## 7. 关键不变量与历史教训

| 主题 | 不变量 / 教训 |
| --- | --- |
| 终态严格性 | 只有 `defect`、`degradation`、`stale` 三类皆空才是 `done`；0.14.0 曾出现「1 篇成功 + 19 篇失败也报 done」 |
| 禁用 partial 推基线 | 0.16.1 曾允许 `partial` 许可推进以打破「永远 partial ⇒ 基线永不推进 ⇒ 重复消费」死循环，但那把「没消化完」记成了已消化，且与落地器「partial 不推基线」矛盾。正确解法是让**首次编译**走成 `done`（空骨架不算未入库基线），而不是让 partial 偷偷推进 |
| 归因分离 | 引擎缺陷、能力降级、wiki 陈旧分开报告，避免运维在错的地方找原因 |
| 不可变基线记账 | 基线只认 `git show HEAD:.codewiki/_meta.yaml`；「基线未入库」是唯一阻塞推进的 stale 类别 |
| 正文逐字可复核 | `renderArticle` 不改正文措辞与结构，frontmatter 只填有证据的字段，结束标记后不插空行 |
| 扫描规则单一来源 | 跨页链接扫描统一走 `wiki-links.js` 的 `scanPageLinks`，门、校对、`article-contract` 共用，避免「门判死链、改写器认不出」 |
| YAML 安全由合成侧保证 | `cw` 用 `serde_yaml` 解析 frontmatter，合成头由 `yamlScalar` 保证合法，不把不可修的格式失败甩给模型 |
| 渲染结果全量传递 | `rendered` 收录全部页（含缺陷页），让落地器在规范化轮能修复旧规则留下的落地页 |

`GATE_VERSION = 1` 与三类 `*_KINDS` 常量共同构成对外契约：新增类别只允许追加，消费者按 `kind` 分派；`pushDefect` / `pushDegradation` 对未登记类别直接抛错，防止静默吞掉新问题。
