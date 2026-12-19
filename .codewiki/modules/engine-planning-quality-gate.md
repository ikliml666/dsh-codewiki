---
title: 引擎采用门（engine_planning_quality_gate）
type: module
source_files:
  - lib/engine/quality-gate.js
tags: []
generated_by: fsoft-native
fsoft_page: documentation_analysis_and_planning/engine_planning/engine_planning_quality_gate.md
---
# 引擎采用门（engine_planning_quality_gate）

`lib/engine/quality-gate.js` 是原生引擎通道（FSoft Python）的**阶段 3：采用门**。它位于「引擎把 docs 树交回来之后」与「产物写进 `.codewiki/` 和 `CodeWiki.md` 之前」，回答的唯一问题是：**这批产物能不能被 wiki 采用，以及如果不能，是谁的责任、该修什么。**

它不重新判定产物是否自洽（那是阶段 2 `output.js` 的职责），也不写盘（那是落地器 `apply-plan.js` 的职责）。它做的是把三件事合成一份**可机读的裁决报告**（`GateReport`）：产物自洽、目标格式契约、基线可推进性。

---

## 1. 在裁决链中的位置

`native-run.js` 把一次编译固定成一条直线：`env → graph/cluster/articles（引擎）→ validate（本模块）→ index/baseline/commit（落地器）`。质量门是这条直线上唯一允许「否决引擎自报 done」的环节。

```mermaid
flowchart LR
  ENG["引擎产物 docsDir"] --> OUT["output.js validateOutput<br/>阶段 2 产物自洽"]
  OUT --> GATE["quality-gate.js gateNativeOutput<br/>阶段 3 采用门"]
  GATE -->|"outcome = done"| APPLY["apply-plan.js 落地器<br/>write / index / baseline / commit"]
  GATE -->|"outcome = partial"| FILTER["落地器只写 defects=0 的页<br/>基线不推进"]
  GATE -->|"outcome = failed"| STOP["整批不可入库"]
  GATE -.->|"defects 里的 dead-link 源页"| PROOF["proofread.js 语义校对"]
  PROOF -.->|"改写后重判门"| GATE
```

关键接线约束（由 `native-run.js` 强制）：

- 引擎自报 `done` **不能**替代质量门：门说 `partial`，终态就是 `partial`。
- 校对层只针对门报出的 `dead-link` 源页运行，改完**重新判门**；它是「修正文」而不是「放宽判据」。
- 落地器拿到 `baselineEligible` 之外还要受 `advanceBaseline` 一票否决（引擎 `partial` 或状态不完整时不许推进基线）。

相关页面：[engine_planning_contract](engine-planning-contract.md)、[engine_planning_apply](engine-planning-apply.md)、[engine_planning_proofread](engine-planning-proofread.md)。

---

## 2. 三类问题的分类学（本模块存在的核心理由）

0.14.0 的教训是「1 篇成功 + 19 篇失败也报 done」。但反向的过度修正——把所有问题塞进一个 `blockers` 数组——同样有害：**引擎会被归咎于不是它的问题**，或者**wiki 的陈旧状态被当成产品缺陷**，运维会在错的地方找原因。因此分类是机读的、稳定的、只允许追加的。

```mermaid
flowchart TD
  P["一批原生产物"] --> D["defect 产品缺陷<br/>本次产物自身的问题"]
  P --> G["degradation 能力降级<br/>产物可用但证据不足"]
  P --> S["stale wiki 陈旧<br/>不是本次产物的错"]
  D --> D1["处置：不算完整成功<br/>outcome 降为 partial / failed"]
  G --> G1["处置：可以入库<br/>但增量归属不可信，基线不得推进"]
  S --> S1["处置：如实报告<br/>仅 baseline-uncommitted 阻止推进"]
  D1 --> T{"三类皆空?"}
  G1 --> T
  S1 --> T
  T -->|是| DONE["outcome = done<br/>baselineEligible = true"]
  T -->|否| PART["outcome = partial<br/>baselineEligible = false"]
```

### 2.1 `defect`（`GATE_DEFECT_KINDS`）

本次引擎产物自身的问题。处置：不让它算完整成功。

| kind | 含义 |
| --- | --- |
| `missing-docs-dir` | 引擎根本没产出 docs（不可能采用） |
| `missing-metadata` | 缺 `metadata.json`，无法确定产物对应哪个 commit |
| `missing-module-tree` | 缺 `module_tree.json` |
| `bad-json` | JSON 存在但不可解析 |
| `entry-missing` | 没有 `overview.md`，即没有 `CodeWiki.md` 入口，整批不可入库 |
| `empty-body` | 页除标题外没有正文（写进 wiki 就是空壳） |
| `article-missing` | 模块树里有模块但没有对应页 |
| `unmapped-page` | 页在 docs 里但映射不到 wiki 的任何位置 |
| `source-missing` | `source_files` 指向仓库里不存在的文件 |
| `dead-link` | 正文相对链接指向计划外的页 |
| `article-contract` | 渲染后的文章未过 `article-contract` 的 error 级判据 |
| `commit-mismatch` | 产物对应的 commit 不是当前 HEAD（对不上代码） |
| `uncommitted-input` | 工作区有未提交源码改动，且产物不是照合成快照写的 |

### 2.2 `degradation`（`GATE_DEGRADATION_KINDS`）

产物可用，但证据不足。处置：可以入库，但**增量 ownership 不可信，因此不得推进基线**。与 `defect` 的差别是：页是真的、内容是真的，只是没法归属。

| kind | 含义 |
| --- | --- |
| `empty-module-tree` | whole-repository 模式下 `module_tree.json` 就是 `{}`，归属证据整体缺失 |
| `no-source-evidence` | 该页 `source_files` 为空（未臆造，但增量归属不可用） |
| `missing-section` | 原生通道要求的章节缺失（warning 级） |
| `empty-section-optional` | 章节存在但空（warning 级） |

### 2.3 `stale`（`GATE_STALE_KINDS`）

wiki 状态陈旧，不归咎引擎。

| kind | 含义 | 是否阻止推进 |
| --- | --- | --- |
| `baseline-absent` | 从没有过基线（首次编译） | 否 |
| `baseline-behind-head` | 既有 wiki 的编译基线落后 HEAD（本轮正是为消化它） | 否 |
| `baseline-uncommitted` | 基线只在工作区未提交，或与工作区不一致 | **是** |

只有 `baseline-uncommitted` 阻止推进：把未提交状态固化成「已消化」是不可逆的记账错误。`baseline-behind-head` 若也计入阻塞，每次增量都会落 `partial`，等于把诚实终态退化成永远不完整。

---

## 3. 架构与组件依赖

本模块是**纯组合层**：不重新实现任何判定规则，只把已有判定按阶段串起来。

```mermaid
flowchart TD
  QG["lib/engine/quality-gate.js"]
  QG --> OUT["lib/engine/output.js<br/>validateOutput / bodyLength / pageAliases"]
  QG --> MAP["lib/engine/mapping.js<br/>WIKI_ENTRY / WIKI_META_REL"]
  QG --> AC["lib/article-contract.js<br/>inspectArticle / parseFrontmatter / stripCode<br/>fencesBalanced / NATIVE_ARTICLE_OPTS"]
  QG --> AR["lib/article-repair.js<br/>repairFences"]
  QG --> WL["lib/engine/wiki-links.js<br/>scanPageLinks / isExternalTarget"]
  QG --> GP["lib/git-paths.js<br/>toPosix"]
  QG --> GIT["git CLI（只读）<br/>show / rev-parse / status"]
  NBR["lib/engine/native-run.js"] -->|"调用 gateNativeOutput"| QG
  QG -->|"GateReport"| NBR
  NBR -->|"toContractBlockers"| CT["lib/engine/contract.js<br/>BLOCKER_KINDS"]
  NBR -->|"toQualityIssues"| UR["lib/update-record.js<br/>judgeOutcome"]
  NBR -->|"report.rendered"| AP["lib/engine/apply-plan.js"]
```

几个刻意的「不做什么」：

- **不重写 `validateOutput` 的任何判定**：阶段 2 的 `problems` 只做分流，不改判据。
- **不改技术内容**：渲染只做「剥 BOM + 跨页链接改写」，正文措辞与结构一字不动。
- **不写盘**：`gateNativeOutput` 是只读的，可以安全地跑两次（`native-run.js` 在校对前后各跑一次）。
- **不 import `index.js`**：门不拉起宿主服务，便于单测。

---

## 4. 主流程 `gateNativeOutput`

```mermaid
flowchart TD
  A["validateOutput({docsDir, repoRoot, componentFiles, overviewName})"] --> B["problems 分流<br/>defect / degradation"]
  B --> C["入口页检查<br/>可读性 / bodyLength / fencesBalanced"]
  C --> D["构造 pageMap<br/>原始页名 → 落地 wiki 路径"]
  D --> E["逐篇：围栏修复 → renderArticle → checkRendered"]
  E --> F["空 source_files → no-source-evidence 降级"]
  F --> G["assessBaseline<br/>commit 对齐 + 基线陈旧"]
  G --> H["合成 outcome<br/>failed / partial / done"]
  H --> I["baselineEligible = outcome === done"]
```

### 4.1 输入参数

| 参数 | 默认值 | 作用 |
| --- | --- | --- |
| `docsDir` | 必填 | 引擎产出的 docs 目录 |
| `repoRoot` | `null` | `source_files` 存在性校验与 git 基线判定的根 |
| `componentFiles` | `{}` | 组件 id → 仓库相对文件，`source_files` 的唯一证据来源 |
| `overviewName` | `'overview.md'` | 入口页文件名 |
| `baseline` | `null` | `readCommittedBaseline` 的结果；不给则现读（避免两次读之间目录被改） |
| `requireCommittedInput` | `true` | 是否要求产物对应已提交且干净的 HEAD |
| `consumedInputCommit` | `null` | 本轮合成的工作区快照 commit（产物对它的即为「对得上」） |
| `includeContent` | `true` | 是否在返回值里带渲染后的正文 |

### 4.2 问题分流规则

`output.js` 的 `problems` 会被逐条映射。三处特殊处理值得注意：

- `empty-module-tree` 在 `output.js` 里是 `problem`，但它的性质是**证据缺失**而非产物损坏 → 记 `degradation`，页照写、基线不推。
- `article-missing` / `unmapped-page` 直接记 `defect`。
- **未登记的新类别不许静默吞掉**：`output.js` 未来新增的 kind 一律记 `article-contract` defect，逼这里补映射。

`pushDefect` / `pushDegradation` 在写入前校验 kind 必须在对应集合里，未登记即抛错——这是分类表「只允许追加」的运行时保证。

### 4.3 入口页检查

入口页（`overview.md` → `CodeWiki.md`）是整批产物的可入库前提：

1. 读不出来 → `entry-missing`；
2. `bodyLength` 为 0 → `empty-body`；
3. 围栏不成对 → `article-contract`。

只要入口不可用，`writable = false`，`outcome` 直接为 `failed`。

### 4.4 `pageMap`：跨页链接改写的基础

引擎产出的页名（如 `agent_runtime.md`）在落地时会被 slug 成 `agent-runtime.md`（见 `mapping.js` 的 `moduleSlug`）。不改写的话，wiki 里每一条跨页链接点开都是 404——真机实测本仓 420 条内部链接有 412 条失效。

`pageMap` 的构造顺序：

```mermaid
flowchart LR
  A["mapped.articles<br/>source → wikiPath"] --> M["pageMap"]
  B["entry 页 source → wikiPath"] --> M
  C["别名 README.md / overview.md<br/>→ CodeWiki.md"] --> M
  D["pageAliases(collected.pages)<br/>模块名带扩展名 / 子模块页加父前缀"] --> M
  M --> L["allowedLinks<br/>= 落地路径 ∪ CodeWiki.md"]
```

`allowedLinks` 是契约层唯一需要的「允许目标集合」——它让 `inspectArticle` 认得 slug 之后的真实文件名，而不是引擎的原始页名。

### 4.5 逐篇渲染与契约

对每一篇映射出的文章：

1. **围栏修复**：`fencesBalanced` 不成对时先走 `repairFences`（`article-repair.js`）。不修的代价是整页 `action='skip'` → 本轮 `partial` → 基线不推进 → 下一轮从同一旧基线重算变化集，同一批文件全部重写一遍。
2. **`renderArticle`**：合成 frontmatter + 原文。
3. **`checkRendered`**：走 `inspectArticle`（`NATIVE_ARTICLE_OPTS` 口径）+ 两条原生通道专属判据。

`NATIVE_ARTICLE_OPTS` 由 `article-contract.js` 单点定义，`quality-gate`（判刚渲染的页）与 `apply-plan`（判库里存量页）共用同一套口径——否则会出现「门说 defects=0、存量体检说这篇坏了」的自相矛盾同时挂在一个终态里。

`checkRendered` 补的那条判据很关键：判「有没有正文」必须先**剥掉自己合成的 frontmatter** 再算 `bodyLength`。直接喂全文会把 8 行 frontmatter 当成正文，于是 `# Web` 这种只有标题的空壳页 `bodyLength` 反而 ≈ 100，永远判不出空。

问题按 `severity` 分流：`error` → `defect`（`article-contract`），`warning` → `degradation`（`missing-section` 或 `empty-section-optional`）。

### 4.6 `renderArticle`：格式翻译，不改正文

三条硬约束（都在测试里钉死）：

1. **正文一字不动**。不删 H1、不改标题、不补章节。H1 与 frontmatter `title` 重复是纯观感问题，由消费方决定。
2. **frontmatter 只填有证据的字段**。`source_files` 原样来自映射（空就写 `source_files: []`，绝不按目录名猜）；`type` 由映射给；`tags` 为空列表。
3. **可回溯**。`fsoft_page` 记住这篇正文来自 FSoft 原始树的哪个文件，于是「wiki 里的这篇 ≠ 引擎产出的那篇」永远可以逐字比对。

一个易被忽略的细节：frontmatter 结束标记 `---` 后**不插空行**。`parseFrontmatter` 会把空行算进 body，那样「正文一字不动」就变成「正文 = 原文 + 一个前导换行」，逐字比对永远对不上。

`yamlScalar` 负责 YAML 标量的安全序列化。必须做：`cw` 用 serde_yaml 解析 frontmatter，真实页标题里会出现 `# Core Engine (src/core/engine.py)`、`Support: batch & stream`、带反斜杠的 Windows 路径。plain scalar 一旦含 `: ` 或 ` #`，serde_yaml 会解析成嵌套映射或截断成注释，整篇文章被判不合法——而这是**我们合成的头**，没有理由让它成为唯一不可修的一类失败。做法是只在确实不安全时用 `JSON.stringify`（JSON 字符串字面量是合法 YAML 双引号标量）。

### 4.7 `rewritePageLinks`：路径改写，不动措辞

```mermaid
sequenceDiagram
  participant R as renderArticle
  participant W as rewritePageLinks
  participant S as scanPageLinks
  participant PM as pageMap
  R->>W: text, pageMap, wikiPath, sourcePath
  W->>W: stripCode 等长遮蔽（保留偏移）
  W->>S: 扫描非代码区域的 .md 链接
  S-->>W: index / whole / label / target / anchor
  W->>PM: 按源页目录解析后查表
  PM-->>W: 落地 wiki 相对路径
  W->>W: 倒序应用替换，只改链接目标的括号段
  W-->>R: 改写后的正文
```

三个设计要点：

- **解析基准是引擎源页所在目录**，不是落地目录。层级布局下正文写 `x_sibling.md` 与 `../parent.md`，落地时页被拍平到 `.codewiki/modules/` 单层；按落地目录解析，`pageMap` 一条都命不中。
- **只在非代码区域改写**。正文里演示链接写法用的是行内代码或围栏块，那是语法示例。
- **扫描规则来自 `wiki-links.js`**，与门、校对、`article-contract` 共用同一份。分叉的后果是「门判它是死链、改写器却认不出这条链接」，两边结论对不上却没人发现。

未命中的 `.md` 链接在 `renderArticle` 里以 `dropUnresolved: true` 降级成纯文字（保留链接文字）。引擎编造页名这件事本身仍由 `output.js` 的 `dead-link` 如实上报，不在渲染期静默丢弃。

### 4.8 基线裁决 `assessBaseline`

```mermaid
flowchart TD
  S["assessBaseline"] --> RC{"requireCommittedInput?"}
  RC -->|false| OK["ok = true，不判 commit"]
  RC -->|true| H{"git rev-parse HEAD 成功?"}
  H -->|否| D1["defect: commit-mismatch"]
  H -->|是| ART{"artifactCommit 存在且为 40 位 sha?"}
  ART -->|否| D2["defect: missing-metadata / commit-mismatch"]
  ART -->|是| EQ{"art == HEAD 或 art == consumed 快照?"}
  EQ -->|否| D3["defect: commit-mismatch"]
  EQ -->|是| DIRTY{"工作区有非 wiki 未提交改动?"}
  DIRTY -->|是且 art == consumed| CI["consumedInput 记账（不是缺陷）"]
  DIRTY -->|是且不一致| D4["defect: uncommitted-input"]
  DIRTY -->|否| BASE["基线陈旧分类 → stale"]
  BASE --> BLK["仅 baseline-uncommitted 阻塞"]
```

**`readCommittedBaseline` 只认已提交的基线**：它读 `git show HEAD:.codewiki/_meta.yaml`，而不是工作区文件。工作区的 `_meta.yaml` 随时可能是上一轮编译刚写、还没提交的内容（自动提交是插件侧异步做的），把它当基线等于把一堆未提交的产物宣布成「已消化」，而 git 里根本没有它们的记录。

`parseMetaCommit` 还会把 `cw init` 写入的 `last_compiled_commit: null`（YAML null）归一成 `null`，否则会得到一个字面量字符串 `"null"` 被当成真实基线 commit。

**空骨架例外**：`isEmptyBaseline` 认「还没有 `last_compiled_commit`」的 `_meta.yaml`（无论 worktree-only 还是 git-head）为首次编译。没有这一条，首次编译永远推进不了基线，而 apply 事实上又推进并提交了它。

**脏工作区与快照**：若本轮已把工作区改动合成临时 commit（`native-run.js` 的快照段），产物对应的就是那棵**含工作区内容**的树。它不等于 HEAD，但这不是「对不上代码」，而是「对上了比 HEAD 更完整的代码」。此时记 `consumedInput`（快照 commit + 路径清单）而不是缺陷；上层据此落一条 note，让「脏工作区也能推基线」这件事在任务记录里可见。

**`uncommittedSourceChanges`** 用 `git status --porcelain --untracked-files=all` 判定，并排除 wiki 自身产物（`.codewiki/`、`CodeWiki.md`）——那正是本轮要写的东西。

### 4.9 终态合成

```mermaid
flowchart TD
  W{"writable = entry 存在且 ok?"}
  W -->|否| F["outcome = failed"]
  W -->|是| B{"blockers 非空?<br/>defects + degradations + baseline-uncommitted"}
  B -->|是| P["outcome = partial"]
  B -->|否| D["outcome = done"]
  F --> E["baselineEligible = false"]
  P --> E
  D --> G["baselineEligible = true"]
```

终态仍然严格：**只有三类皆空才是 done**。分类改变的是「谁来修、修什么」的定位，不是放宽闸门。

历史注记：0.16.1 曾允许 `partial` 也推进基线，用来打破「永远 partial ⇒ 基线永不推进 ⇒ 下一轮重复消费」的死循环；但那条例外把「没消化完」直接记成已消化，且与落地器的「partial 不推基线」互相矛盾。正确解法是让**首次编译**能走成 `done`（空骨架不算未入库基线）。

---

## 5. 返回值 `GateReport`

```mermaid
classDiagram
  class GateReport {
    version
    ok
    outcome
    writable
    baselineEligible
    canAdvanceBaseline
    entry
    articles
    rendered
    defects
    degradations
    stale
    blockers
    counts
    baseline
  }
  class ArticleEntry {
    source
    wikiPath
    type
    pageKind
    moduleName
    sourceFiles
    attribution
    action
    defects
    degradations
    repaired
  }
  GateReport --> ArticleEntry
```

| 字段 | 说明 |
| --- | --- |
| `version` | `GATE_VERSION`（当前 1） |
| `ok` | `outcome === 'done'` 的便捷布尔 |
| `outcome` | `done` / `partial` / `failed` |
| `writable` | 入口页可用，整批可入库 |
| `baselineEligible` | 基线是否可推进；**只有** `outcome === done` 为真 |
| `canAdvanceBaseline` | 兼容字段，语义与 `baselineEligible` 完全一致（旧 job 记录只认这个名字） |
| `entry` | `{ source, path, ok }` |
| `articles` | 逐页结论；`action` 为 `write` 或 `skip` |
| `rendered` | `{ source, wikiPath, type, content, defects }`，仅在 `includeContent` 时填充 |
| `defects` / `degradations` / `stale` | 三类问题清单 |
| `blockers` | 合并视图：defects + degradations + 阻塞性 stale |
| `counts` | `pages` / `articles` / `writable` / `skipped` / `unmapped` / `defects` / `degradations` / `stale` |
| `baseline` | `{ headCommit, artifactCommit, source, consumedInput }` |

`rendered` 收**全部**页的渲染结果（含带缺陷的页），这一点是刻意的：早先只收 `action === 'write'` 的页，落地器因此永远看不见「有缺陷的旧落地页」，渲染规则改了之后这些页在库里继续是旧样子，`no_change` 轮又短路回去。写不写由落地器按轮次决定——正常轮只写 `defects === 0` 的页，规范化轮全写。

---

## 6. 与下游的两条转换出口

门的结论有两条下游路径，**两条不能一个严一个松**。

```mermaid
flowchart LR
  R["GateReport"] --> C["toContractBlockers<br/>→ BLOCKER_KINDS"]
  R --> Q["toQualityIssues<br/>→ judgeOutcome 的 qualityIssues"]
  C --> CT["contract.js<br/>validateEngineResult"]
  Q --> UR["update-record.js<br/>judgeOutcome"]
```

### 6.1 `toContractBlockers`

把 `report.blockers` 翻成 `contract.js` 的 `BLOCKER_KINDS`。一一对应不了的一律归 `quality-gate`（宁可粗也不能漏），并保留原 kind 在 `detail` 里（形如 `[dead-link/product] ...`）。

### 6.2 `toQualityIssues`

**为什么必须有这一条**：`judgeOutcome` 只按「计划内文章写成了没有」判 `done`——一篇**可写但 `source_files` 为空**的页在它眼里就是「成功」，于是 outcome 被判成 `done` 并推进基线。而空 `source_files` 正是「增量归属不可用」的证据降级，推进基线等于把一份归属不明的产物记成「已消化」。门已经把它算成 blocking，但阶段 4 接线走的是 `judgeOutcome` 那条路，所以必须显式喂进去。

转换规则：`degradations` 全收、`defects` 全收、`stale` **只收 `baseline-uncommitted`**（其余陈旧正是本轮要消化的对象，混进去会让每次增量都落 `partial`）。

---

## 7. 运行环境与外部依赖

- 纯 Node ESM 模块，无第三方依赖；仅用 `node:fs`、`node:path`、`node:child_process`。运行环境要求见 `package.json` 的 `engines.node`（`>=24.9.0`）。
- git 调用一律**只读**（`show` / `rev-parse` / `status`），带 15s 超时与 `stdio: ['ignore','pipe','ignore']`，失败返回 `null` 而不是抛异常——门不允许因为 git 不可用而崩溃，只允许如实报 `commit-mismatch`。
- `maxBuffer` 为 8 MB，避免大仓库 `git status` 输出被截断。

---

## 8. 不变量清单

1. **三类分类只允许追加**，kind 名称不可改名；未登记 kind 在写入时抛错。
2. **`baselineEligible` 只有一种来源**：`outcome === done`。不接受调用方硬开。
3. **正文一字不动**：渲染只剥 BOM、改链接路径、合成 frontmatter。
4. **frontmatter 只填有证据的字段**：`source_files` 空就是空，绝不按目录名猜。
5. **未提交状态不得被记成已消化**：`baseline-uncommitted` 是唯一会阻塞推进的 stale。
6. **门是纯读的**：可重复调用，不改磁盘。
7. **`output.js` 的判定不在此处重写**：分流只做归类，不做判据。
8. **未映射问题不许静默吞掉**：未知 problem kind 一律升级为 defect。

---

## 9. 相关模块

- 上级：[engine_planning](engine-planning.md)
- 兄弟：[engine_planning_contract](engine-planning-contract.md)（产物契约与 `BLOCKER_KINDS`）、[engine_planning_apply](engine-planning-apply.md)（落地器）、[engine_planning_proofread](engine-planning-proofread.md)（语义校对）
- 上游产物解析：[article_processing](article-processing.md)（`article-contract.js` / `article-repair.js`）
- 运行时与执行链：[engine_runtime](engine-runtime.md)（`native-run.js` 的裁决直线）
- 终态与任务记录：[job_management](job-management.md)（`judgeOutcome` / `update-record.js`）
- 变化集与基线：[change_tracking](change-tracking.md)
