---
title: engine_planning_apply — 原生产物落地器与 TechDocs 站点回读
type: module
source_files:
  - lib/engine/apply-plan.js
  - lib/engine/techdocs.js
tags: []
generated_by: fsoft-native
fsoft_page: documentation_analysis_and_planning/engine_planning/engine_planning_apply.md
---
# engine_planning_apply — 原生产物落地器与 TechDocs 站点回读

本模块是 dsh-codewiki 编译链的**最后一段**：质量门（quality gate）已经对一批原生产物给出「可以入库」的裁决之后，由它把这份裁决真正变成仓库里的事实——写盘、建索引、推进基线、自动提交。它同时负责一件事：把引擎在仓库外生成的 TechDocs 站点读成写集项，让站点与文章共享同一次回滚与同一个提交。

它解决的核心问题是**「裁决成立」与「入库成立」不是一回事**。裁决说「这批页可以入库」，中间还有四步各会失败：写盘（路径越界 / 权限 / 磁盘满）、`cw index`（索引建不起来就是坏库）、`cw meta update`（基线推进 = 宣布「这些变化已消化」）、自动提交（产物没入库，别人拉下来看不到）。把「写成几篇」当成「成立」，就会复现 0.14.0 的缺陷：1 篇成功 + 19 篇失败也报 `done`。

---

## 一、在编译链中的位置

落地器位于 `native-run.js` 固定的裁决链末端。上游每一步的结论都不能被它洗白，它自己的结论也不能被上游洗白。

```mermaid
flowchart LR
  ENV["env<br/>doctor + engine-lock"] --> ENG["graph / cluster / articles<br/>Python 引擎产出 docs 树"]
  ENG --> GATE["validate<br/>gateNativeOutput 采用裁决"]
  GATE --> APPLY["index / baseline / commit<br/>applyNativeOutput 落地器"]
  SITE["引擎在仓库外生成 mkdocs 站点"] -.->|"captureSite 读回"| APPLY
  APPLY --> RESULT["ApplyResult<br/>applied / outcome / written / baseline / commit"]
  RESULT --> FINAL["native-run.js 合成终态<br/>最弱的一环说了算"]
```

`native-run.js` 调用落地器时传入的关键参数（见 `lib/engine/native-run.js` 第 4 段）：

| 参数 | 含义 |
| --- | --- |
| `report` | `gateNativeOutput` 的返回值，落地器**只认它的结论**，不重复判定 |
| `docsDir` | 引擎产出的 docs 目录（读入口页 `overview.md` 正文用） |
| `extraFiles` | 受管状态、引擎锁、TechDocs 站点页——与文章同事务 |
| `deleteFiles` | 孤儿页 / 残留页 / 被接管的旧页（`modules/` 下证据失效的存量页） |
| `pruneRoots` | 受管状态目录，本轮没产出的文件要删掉（增量输入必须与上一轮产物等价） |
| `noChanges` | 无变化轮标志，触发「无变化短路」的四分支判定 |
| `advanceBaseline` | 由调用方显式否决（`stateIncomplete` 或引擎非 `done` 时传 `false`） |

上游阶段本身的文档见 [engine_planning_quality_gate.md](engine-planning-quality-gate.md)（采用裁决）与 [engine_planning_contract.md](engine-planning-contract.md)（跨进程契约与阻塞原因词表）。

---

## 二、核心不变量

落地器唯一的验收标准是三条硬不变量，整个实现围绕它们组织：

```mermaid
flowchart TD
  W["1. 写集封闭<br/>只允许 .codewiki/ 与根 CodeWiki.md"] --> W1["绝对路径 / 盘符 / .. 上跳 / 白名单外<br/>→ 整批拒写，不是跳过该条"]
  I["2. 索引与基线失败即回滚<br/>磁盘必须回到应用前"] --> I1["旧文章内容原样写回<br/>新建文件删除<br/>_index.md 与 _meta.yaml 恢复 pre-image"]
  C["3. 提交失败不回滚<br/>只记 commit-failed 并如实返回"] --> C1["文章本身是好的、有用的<br/>绝不因提交失败删掉有价值的内容"]
```

三条的分界线在于**失败说明了什么**：

- 写盘 / 索引 / 基线失败说明「这批产物还没被库接受」，留在磁盘上就是脏库，而脏库永远不会自愈；
- 提交失败说明「产物没进 git」，但文章与索引/基线都是成立的，删掉它是纯粹的损失。

由此派生一条容易被忽略的推论：**「未提交」在任何分支下都不许是 `done`**。提交没成立（且不是「无改动可提交」）时，终态至少是 `partial`，函数末尾还有一道兜底：即使前面的分支漏了记录，也会补一条 `commit-failed`。

---

## 三、内部结构与依赖

```mermaid
flowchart TD
  AP["lib/engine/apply-plan.js"]
  TD["lib/engine/techdocs.js"]

  AP -->|"WIKI_DIR / WIKI_ENTRY / WIKI_META_REL / WIKI_MODULES_REL / moduleSlug"| MAP["lib/engine/mapping.js"]
  AP -->|"BLOCKER_KINDS"| CON["lib/engine/contract.js"]
  AP -->|"parseFrontmatter / inspectArticle / NATIVE_ARTICLE_OPTS"| AC["lib/article-contract.js"]
  AP -->|"repairArticle"| AR["lib/article-repair.js"]
  AP -->|"toPosix / withQuotepathOff / decodeGitPaths"| GP["lib/git-paths.js"]
  TD --> NODE["node:fs / node:path"]
```

一条刻意的设计约束：**本模块不 `import index.js`**。`index.js` 是插件主入口，加载它会连带拉起宿主服务与 webServer，单测里就成了「为了测一个写盘函数启动整个插件」。因此：

- `runCw` / `commit` / `normalizeIndexLinks` / `verifyCommit` 全部由调用方通过 `deps` 注入，生产由 `index.js` 注入自己的 `runCw` 与 `autoCommitWiki`（分支合并式），测试注入桩；
- 但「可注入」不等于「默认什么都不做」——默认必须自带一个**同语义**的提交器（`commitWikiArtifacts`），否则落地器自己跑起来产物只落盘不入库，而报告看起来仍是 `done`。

---

## 四、导出清单

### 常量

| 名称 | 说明 |
| --- | --- |
| `APPLY_VERSION` | 落地结果版本号，当前 `1` |
| `APPLY_WRITE_ROOTS` | 写集白名单：`.codewiki` 整棵子树 + 仓库根 `CodeWiki.md` |
| `APPLY_STAGES` | `write` → `index` → `baseline` → `commit`，面板步骤条与日志按它对齐 |
| `APPLY_PROBLEM_KINDS` | 写集校验问题类别：`empty-target` / `absolute-target` / `escaping-target` / `out-of-scope` / `duplicate-target` / `bad-content` |
| `APPLY_RESULT_KINDS` | 落地结果问题类别：`write-failed` / `index-failed` / `baseline-failed` / `commit-failed` / `commit-scope` / `not-writable` / `wiki-missing` / `gate-partial` |

### 主入口

| 函数 | 职责 |
| --- | --- |
| `applyNativeOutput(options)` | 把一次采用裁决落地：写盘 → `cw index` → 基线 → 自动提交，失败按不变量回滚 |

### 存量页扫描与清理

| 函数 | 判据 | 触发原因 |
| --- | --- | --- |
| `findOrphanPages({repoRoot, keepPages, modulesDir})` | `source_files` 非空，且其中**每一个**在仓库里都已不存在 | 模块被删除 |
| `findStaleModulePages({repoRoot, moduleTree, keepPages, modulesDir})` | 页名（slug）对不上当前模块树里任何模块，或页落在子目录里（原生页永远是 flat） | 聚类重构导致模块改名/合并 |
| `findSupersededLegacyPages({repoRoot, moduleTree, keepPages, modulesDir})` | 页名不在当前树 + 无 `fsoft_page` + `type=module` + 至少一个 `source_files` 已被当前树某模块认领 | 模块拆分/合并，旧页描述的代码已归别人 |
| `findDeprecatedConceptPages(repoRoot, keepPages)` | `.codewiki/concepts/` 下全部页 | `concepts/` 是已下线的 Node 通道横切层产物 |

### 存量文章体检与修复

| 函数 | 职责 |
| --- | --- |
| `auditExistingArticles(repoRoot, skipRels)` | 体检库里躺着的、不是本轮写出来的坏页，只取 `error` 级 |
| `healExistingArticles(repoRoot, skipRels)` | 能修的修（`repairArticle`），修不动的删（正文是模型输出泄漏） |

### 校验与提交

| 函数 | 职责 |
| --- | --- |
| `checkWriteTargets(items)` | 写集校验（纯函数，不碰磁盘），返回 `{ok, targets, problems}` |
| `checkDeleteTargets(rels, {repoRoot})` | 删除集校验，与写集共用同一把尺子 `checkTargetPath` |
| `toApplyBlockers(problems)` | 落地问题 → 契约 `BLOCKER_KINDS`（面板与终态判定共用一套词表） |
| `commitWikiArtifacts(cwd, {jobId, writtenCount})` | 阶段 3 自带的小提交器，安全边界逐条对齐 `autoCommitWiki` |
| `verifyCommitScope(repoRoot, sha, {allowExtra, files})` | 反查实际提交内容，把「只动 wiki」从约定变成可断言的事实 |
| `defaultRunCw(binary, cwd, args, timeoutMs)` | 默认 `cw` 通道：同步 `spawnSync`，返回 `{exitCode, stdout, stderr, timedOut}` |

`techdocs.js` 只导出 `TECHDOCS_DIR`（`.codewiki/_techdocs`）与 `captureSite`。

---

## 五、主流程：`applyNativeOutput`

### 5.1 执行时序

```mermaid
sequenceDiagram
  autonumber
  participant NR as "native-run.js"
  participant AP as "applyNativeOutput"
  participant FS as "文件系统"
  participant CW as "cw CLI"
  participant GIT as "git"

  NR->>AP: report, docsDir, extraFiles, deleteFiles, pruneRoots
  AP->>FS: healExistingArticles 体检存量页（先修再删）
  AP->>AP: 判定 roundKind = normal / normalize / delete-only / idle
  alt roundKind = idle
    AP-->>NR: 短路返回 done, applied 取决于 dryRun
  end
  AP->>AP: 检查 report.writable, 收集写集 items
  AP->>AP: checkWriteTargets 整批校验
  alt dryRun = true
    AP-->>NR: applied false, dryRun true（预览不等于完成）
  end
  AP->>FS: capturePre 记录 pre-image（写集 + 索引 + 基线 + 裁剪/删除目标）
  AP->>CW: cw init（.codewiki 不存在且缺 _meta.yaml 时）
  AP->>FS: writeAll 写文章与附加状态（内容等价则跳过重写）
  AP->>FS: 裁剪 pruneTargets，删除 deleteTargets，收掉空目录
  AP->>CW: cw index
  AP->>FS: normalizeIndexLinksIn 规范化 _index.md 链接
  AP->>FS: findArticlesMissingFromIndex 比对写集是否真被收录
  AP->>CW: cw meta update（仅 normal 轮且裁决允许）
  AP->>GIT: commitWikiArtifacts 自动提交
  AP->>GIT: verifyCommitScope 反查提交内容
  AP-->>NR: ApplyResult（可 JSON 序列化）
```

### 5.2 轮次判定：四个互斥取值

早先这里是三个布尔（`noChanges` / `deleteOnly` / `normalizeOnly`）散在五处组合判断，每加一种例外都得改五处，且组合本身存在非法态（两者同真时行为取决于书写顺序）。收成枚举后，每个分支只读一次这个值。

```mermaid
flowchart TD
  START["进入 applyNativeOutput"] --> NC{"noChanges ?"}
  NC -->|"false"| NORMAL["normal<br/>有变化：写文章 + 推进基线"]
  NC -->|"true"| SL{"有落地页与当前渲染规则不一致 ?"}
  SL -->|"是"| NORMZ["normalize<br/>只重写待规范化页，不推进基线"]
  SL -->|"否"| DEL{"deleteFiles 非空 ?"}
  DEL -->|"是"| DELETEONLY["delete-only<br/>只删 + 索引，一件都不写"]
  DEL -->|"否"| IDLE["idle<br/>整轮短路"]
```

四类的行为差异必须精确，它们各自对应一类真实的卡死场景：

- **`normal`**：常规轮。只写 `defects === 0` 的页——有缺陷的页由门如实上报，不许把坏内容落进库里。
- **`normalize`**：引擎报 `no_change` 只说明源码自基线以来没变，不说明库里的文章符合当前渲染规则。渲染规则（页名别名、跨页链接改写）改进后，旧落地页不重写就永远错下去，而死链只存在于库里、不在源页里，下一轮 `no_change` 又会短路回去。这一类**全写**（坏页同样是旧规则的产物），但不推进基线——引擎确实没消化任何新变化。
- **`delete-only`**：源码没有变化不等于库里没有残骸，而残骸只有落地器能删（要能回滚、要与索引同事务、要进同一个 commit）。真机五仓验证里四个仓库全是 `no_change` 轮，残留页一个都没清掉，正因为早先这里无条件短路。
- **`idle`**：真无事可做。短路但**不跳过体检**——否则库里躺着的坏文章永远不会被发现，终态还报 `done`，就是假绿。格式坏了但内容还在的那批留给下一轮写盘时一并修（修完必须重跑 `cw index`，而 idle 轮刻意不碰索引，否则每次状态查询都会制造一次无意义的 wiki 提交）。

### 5.3 写集收集

`normal` / `normalize` 轮的写集由四类项组成，它们共享同一份 pre-image、同一次回滚、同一个自动提交：

| 来源 | 说明 |
| --- | --- |
| `report.rendered` | 文章正文（已由 quality-gate 渲染成完整 wiki 文章） |
| `extraFiles` | 引擎原始状态（模块树 / 元数据 / 依赖图 / 增量凭据 / `engine-lock.json`）+ TechDocs 站点页 |
| `CodeWiki.md` | 仓库根入口，正文从 `docsDir/overview.md` 读取并剥掉 frontmatter |
| `heal.repairs` | 存量体检里修好的页——必须进同一次 `cw index`，否则修好的正文会以「索引里没有它」的形态留在库中 |

入口页有三处细节值得记住：

1. **没有入口页就整批拒绝**：`report.entry.source` 为空时记 `not-writable` 并返回 `failed`，拒绝生成「只有文章的 wiki」。
2. **`entryMode` 控制覆盖策略**：`keep`（默认）在仓库根已有 `CodeWiki.md` 时保留人工入口；`skip` 完全不写；`overwrite` 用产物覆盖。
3. **剥 frontmatter**：`CodeWiki.md` 是仓库级入口，不参与 `cw index`（索引只扫 `.codewiki/` 下的 md），带一层 frontmatter 只是噪音，还会让「手写入口」与「产物入口」看起来不是同一类文件。

### 5.4 写集与删除集共用同一把尺子

`checkTargetPath` 是写集与删除集**唯一**的路径判据，两处原本各自抄了四段同形 `if`（空 / 绝对路径 / `..` 上跳 / 白名单），差别只在文案里的「写集」「删除集」两个词。同形复制最危险的后果不是重复，而是**不对称**——某一侧补了一条判据、另一侧没补，于是「写不许越界但删可以越界」这种缺陷靠肉眼看不出来。删错比写错更不可逆，所以两侧必须共用判据。

```mermaid
flowchart TD
  P["目标路径"] --> E{"空 ?"}
  E -->|"是"| P1["empty-target"]
  E -->|"否"| A{"绝对路径 / 盘符 / 前导 / ?"}
  A -->|"是"| P2["absolute-target"]
  A -->|"否"| N["path.posix.normalize"]
  N --> U{".. 上跳 ?"}
  U -->|"是"| P3["escaping-target"]
  U -->|"否"| S{"在 .codewiki/ 或 CodeWiki.md 之下 ?"}
  S -->|"否"| P4["out-of-scope"]
  S -->|"是"| OK["规范化相对路径"]
```

写集的额外判据（`checkWriteTargets`）：

- `content` 必须是字符串，否则 `bad-content`；
- 同一路径写两次：内容相同是重复投递（无害，去重即可）；内容**不同**才是真问题，记 `duplicate-target`——保留哪一份都是猜。

**写集不完整时整批拒写**，不是逐条跳过。一份残缺的写集落盘之后，报告会显得「大部分成功」，而缺的那几篇没人知道缺——这比整批拒写危险得多。

删除集另有两条判据（`checkDeleteTargets`）：

- 目录本身不许当删除目标（`unlink` 会抛 `EPERM`/`EISDIR`），「删一个目录」的语义必须由调用方显式列出文件，否则回滚粒度就丢了；
- 本轮写集里的页同时进删除集属于自相矛盾（写一遍再删掉），直接忽略并记 note（写优先）。

### 5.5 pre-image 与回滚

回滚的对象不只是「本次写的文件」：`cw index` 会重写 `_index.md`、`cw meta update` 会重写 `_meta.yaml`，这两份也是要恢复的——它们才是「库是否干净」的判据。因此 `watch` 清单 = 写集 + 裁剪目标 + 删除目标 + `_index.md` + `_meta.yaml`。

```mermaid
flowchart TD
  W["watch 清单"] --> CP["capturePre 逐项读盘"]
  CP --> EX{"读到了 ?"}
  EX -->|"是"| KEEP["exists true, content 记下"]
  EX -->|"ENOENT / EISDIR"| NEW["exists false（本次新建）"]
  EX -->|"EBUSY / EPERM 等"| THROW["抛出，整轮在写盘前崩掉"]
  KEEP --> RB["restorePre 逆序恢复"]
  NEW --> RB
  RB --> R1["exists true：mkdir + 写回原内容"]
  RB --> R2["exists false：unlink，ENOENT 视为已达成"]
  RB --> R3["单文件失败记入 failed，不中断其余恢复"]
```

两个容易踩的细节：

- **「读不到」必须与「不存在」分开**：`EBUSY`/`EPERM` 若记成 `exists=false`，回滚时 `restorePre` 会 `unlinkSync` 删掉一份真实存在的文件。`EISDIR` 例外——那是目录，`restorePre` 对目录的操作会失败并上报，不会静默删数据；抛错反而让整轮在写盘前崩掉。
- **逆序恢复**：后写的先撤，语义上更接近「撤销这次事务」。
- **`.codewiki/` 是本次才出现时，回滚连目录一起删**，否则会留下一个 `cw init` 建的空壳目录，看着像「有 wiki 但没有文章」。

### 5.6 内容等价比对：行尾不参与比较

`sameContent` 把 CRLF 归一成 LF 再比较，这个口径必须**同时**用在两处：

- `findStaleLanded`——判断哪些落地页真的需要按新渲染规则重写；
- `writeAll`——判断某个文件是否内容未变、可以跳过重写。

早先只在比对侧做了归一，写入侧仍是逐字节比较，于是单篇真 stale 触发规范化时，会把整批仅行尾不同的页一起翻成 LF，制造一批无意义的 diff。反过来，跳过重写也是硬要求：无变化的一轮不该产生 mtime 抖动，更不该让「产物无改动」的自动提交因为一次空写而变成一次真实提交。

### 5.7 索引阶段：退出码 0 不等于文章被收录

`cw index` 的退出码只表示「索引文件写成功了」，不表示「文章被收录」。vendor 侧实现是逐篇 `frontmatter::parse`，**解析失败就 `continue`**，最后照样写索引并返回 0。于是 frontmatter 写坏的文章会静默缺席，而落地器拿到 exit 0 会判 `done`——这就是「缺页静默成功」。

因此索引阶段有三道闸：

```mermaid
flowchart TD
  I1["cw index"] --> C1{"exitCode 0 ?"}
  C1 -->|"否"| F1["index-failed + 全量回滚"]
  C1 -->|"是"| N1["normalizeIndexLinksIn<br/>把索引链接头的反斜杠规范成斜杠"]
  N1 --> C2{"规范化抛错 ?"}
  C2 -->|"是"| F2["index-failed + 全量回滚<br/>不做半个索引"]
  C2 -->|"否"| C3{"findArticlesMissingFromIndex 为空 ?"}
  C3 -->|"否"| F3["index-failed + 全量回滚<br/>索引与文章不一致的库不允许落地"]
  C3 -->|"是"| PASS["索引阶段通过"]
```

- **链接规范化不是可选美化**：`cw index` 在 Windows 上写出的链接可能是 `[[modules\a|x]]`，而 stale 判定、链接校验、下一次增量比较用的都是 `/` 形式——同一篇文章两种写法，等于索引不可信。这一步失败按索引失败同等处置。
- **比对基准是本轮写集（`targets`），不是实际落盘的（`written`）**：`writeAll` 会把与磁盘仅行尾不同或完全相同的项归入 `unchanged` 而不重写，若拿 `written` 比，这些页恰好逃过校验——而「此前 frontmatter 已坏、所以在索引里缺席」正是它们最常见的状态，于是缺页换个入口复现。
- **比对口径按路径**：索引里的链接是「相对 `.codewiki/` 的路径去掉 `.md`」，与 title 无关。解析时只取 `[[` 之后到 `|`（或 `]`、行尾）的那一段——不能拿整条链接去正则匹配，`cw` 写的 title 是原文照搬，标题里出现 `]`（`数组下标 [i] 详解`）时任何「title 部分不含 `]`」的模式都会整条漏掉，于是一篇合法文章被判缺页、整批回滚，且标题不改就每次重试都失败。
- **跳过 `_` 开头的文件**：那是 `cw` 自己排除的（`rel_str.starts_with('_')`），不算缺页。判的是相对 `.codewiki/` 的**完整路径前缀**，不是每一段——多跳一层会把 `modules/_draft.md` 这类真会被收进索引的页漏掉。

### 5.8 基线阶段：只有 normal 轮且裁决允许才推进

```mermaid
flowchart TD
  B0["shouldAdvance ?"] --> B1{"roundKind = normal ?"}
  B1 -->|"否"| BNO["不推进<br/>reason = no-changes"]
  B1 -->|"是"| B2{"advanceBaseline 显式给定 ?"}
  B2 -->|"null"| B3["取 report.canAdvanceBaseline"]
  B2 -->|"false"| BNO2["不推进<br/>reason = caller"]
  B2 -->|"true"| B4["cw meta update"]
  B3 -->|"true"| B4
  B3 -->|"false"| BNO3["不推进<br/>reason = gate"]
  B4 --> BOK{"exitCode 0 ?"}
  BOK -->|"是"| BADV["advanced true"]
  BOK -->|"否"| BFAIL["baseline-failed + 连文章一起回滚"]
```

为什么基线失败要连文章一起回滚：索引成功说明库结构没问题，失败的是「记账」。此时把文章留下、基线不动，库里就会出现「文章比基线新」的状态——下一轮编译会把它当成变化重新消化一次（重复消费）。整体回滚是唯一干净的选择：要么这批算数，要么一步都没动。

`delete-only` 与 `normalize` 两轮都不推进基线：删残骸与重写旧规则留下的落地页都不涉及任何源码变化的消费，推进基线等于凭空记一笔「这些变化已消化」。

### 5.9 提交阶段：内置提交器与提交范围反查

`commitWikiArtifacts` 的安全边界逐条**照抄** `index.js` 的 `autoCommitWiki`，一条都不放宽——这份代码在生产会被 `autoCommitWiki`（分支合并式）替换，两边的判据必须能对齐，否则「阶段 3 能提交、阶段 4 不能」会变成没人能解释的行为差异。

```mermaid
flowchart TD
  C0["commitWikiArtifacts"] --> C1{"APPLY_WRITE_ROOTS 中有存在的路径 ?"}
  C1 -->|"否"| S1["committed false, noChanges true"]
  C1 -->|"是"| C2{"是 git 工作树 ?"}
  C2 -->|"否"| S2["不是 git 仓库"]
  C2 -->|"是"| C3{"有 HEAD ?"}
  C3 -->|"否"| S3["仓库还没有首次提交"]
  C3 -->|"是"| C4{"MERGE_HEAD / REBASE_HEAD / CHERRY_PICK_HEAD ?"}
  C4 -->|"是"| S4["正在合并/变基中，拒绝"]
  C4 -->|"否"| C5{"目标路径有未解决冲突 ?"}
  C5 -->|"是"| S5["拒绝"]
  C5 -->|"否"| C6{"被 .gitignore 忽略 ?"}
  C6 -->|"是"| S6["拒绝（否则会误报无改动并静默丢产物）"]
  C6 -->|"否"| C7{"status --porcelain 有改动 ?"}
  C7 -->|"否"| S7["committed false, noChanges true"]
  C7 -->|"是"| C8{"配置了 user.name / user.email ?"}
  C8 -->|"否"| S8["拒绝"]
  C8 -->|"是"| C9["git add -- 两个 pathspec"]
  C9 --> C10{"diff --cached 非空 ?"}
  C10 -->|"否"| S9["无内容可提交"]
  C10 -->|"是"| C11["git commit --no-verify -m 消息 -- 两个 pathspec"]
  C11 --> OK["committed true + sha + files"]
```

几处实践细节：

- **只对磁盘上存在的路径操作**：固定 pathspec 在文件不存在时会让 `git add` 直接 `fatal`。
- **`--no-verify`**：不跑仓库钩子——自动提交不该被 husky/lint-staged 卡住或改写。
- **错误文本优先取 `error:`/`fatal:` 行**：git 把大量无关警告写进 stderr（CRLF/LF 转换提示），直接截前 200 字会把真正的错误挤到看不见的地方。
- **`withQuotepathOff` + `decodeGitPaths` 两层都要**：少了前者，中文模块名的合法产物会被提交范围校验判成「混进 wiki 之外的路径」，整轮编译被拉成 `partial`——真实中文仓库必然踩到，纯 ASCII 的测试数据永远碰不到。

提交成立之后，`verifyCommitScope` 用 `git show --name-only --first-parent` 反查实际提交内容：`git add` 带了 pathspec，与「提交里真的只有这两个路径」是两件事（仓库钩子、并发暂存、`.gitignore` 变化都可能让它跑偏）。`--first-parent` 是必需的——自动提交走「主题分支提交 → merge 回原分支」，编译期间用户在原分支有过提交时会合成真 merge commit，而 `git show --name-only` 对 merge commit 默认不输出与父提交的 diff，空清单会被当成「没有越界路径」，越界检查被洗白成 ok。

混进别的路径时**不回滚**（文章与提交都真的存在），只记 `commit-scope` 并如实报出来让人处理。

---

## 六、存量页的三类清理与一类废弃

`.codewiki/modules/` 是引擎的专属产物目录，不承载人工维护内容。库里的模块页只要页名对不上当前树，就是上一版聚类或上一代通道的残骸。三类判据覆盖三种不同的「页该消失」的原因：

```mermaid
flowchart TD
  SCAN["扫描 .codewiki/modules/ 下全部 .md"] --> K{"在本轮写集 keepPages 里 ?"}
  K -->|"是"| SKIP["跳过（写优先）"]
  K -->|"否"| T1{"页名 = 当前树某模块的 slug<br/>且不在子目录 ?"}
  T1 -->|"是"| ALIVE["保留（模块还在，写坏了归文章契约管）"]
  T1 -->|"否"| O1["findStaleModulePages<br/>→ 删除集"]
  SCAN2["同一批页"] --> ORP{"source_files 非空且全部失效 ?"}
  ORP -->|"是"| O2["findOrphanPages<br/>→ 删除集"]
  SCAN2 --> SUP{"无 fsoft_page + type=module<br/>+ 有 source_file 已被当前树认领 ?"}
  SUP -->|"是"| O3["findSupersededLegacyPages<br/>→ 删除集"]
```

判据刻意保守，宁可漏删不可误删的部分：

- `findOrphanPages` 里 **`source_files` 为空 = 没有归属证据，不是孤儿证据**，跳过；只要还有**一个**文件存在就不是孤儿（部分失效由 gate 的 `source-missing` 报）；frontmatter 缺失/坏掉的页不动（可能是人工写的页，删了就找不回来）。
- `findSupersededLegacyPages` 取「任一命中」而不是「全部」：模块拆分/合并后，旧页往往留着几个新树不收录的附属文件（NOTICE、LICENSE、live 测试），要求全部覆盖等于要求新树一字不差地重现旧划分——那不成立，就永远扫不到这类页。
- 整仓模式（`module_tree = {}`）下 `findStaleModulePages` 与 `findSupersededLegacyPages` 一律返回 `[]`：没有权威模块名，判不出对错，凭名字删页会删掉全部正文。

`findDeprecatedConceptPages` 不看模块树，整目录清理 `.codewiki/concepts/`：原生通道只产 `modules/` 与根 `CodeWiki.md`，从不写 `concepts/`，那里的页全部是 Node 通道遗留（横切层：从模块页全文再蒸馏一遍「概念」），内容与模块页大面积重复。`learnings/` 与 `decisions/` **不在**自动清理范围内——删别人的手写内容是数据损失，需人工决定。

三类清理都**走落地器的 `deleteFiles`**，不在 `native-run.js` 里直接 `rm`：索引/基线失败时要能一起回滚，提交时才会把它记进同一个 commit（否则工作区多一条 delete 脏改动）。删除前每个被删页都在 notes 里点名，被接管的旧页还带上接手它的源码路径，事后可以按路径从 git 历史里捞回。

---

## 七、存量文章体检：先修再删

`existing-bad-article` 原本只进 problems，代价是**基线永久不推进**——下一轮 change-set 从同一个旧基线算起，同一批文件被反复判成未消化。真机五个仓库里六个都卡在这个状态，其中最长的落后 71 个提交。而这些页绝大多数只是格式坏了：缺 frontmatter、frontmatter 少一个 `---`、type 写错目录、正文前粘了一句模型前言。

```mermaid
flowchart LR
  A["auditExistingArticles<br/>inspectArticle + NATIVE_ARTICLE_OPTS<br/>只取 error 级"] --> B["healExistingArticles"]
  B --> C{"repairArticle 判定 ?"}
  C -->|"repair"| D["并进写集 items<br/>同一次 cw index"]
  C -->|"drop"| E["并进 deleteFiles<br/>正文是模型输出泄漏"]
```

判定口径必须**逐字对齐** quality-gate 的 `checkRendered`，两处各写一遍时已经漂过一次，会出现「门说 defects=0、存量体检说这篇坏了」同时挂在一个终态里。共用口径由 `article-contract.js` 的 `NATIVE_ARTICLE_OPTS` 提供：

| 选项 | 取值 | 理由 |
| --- | --- | --- |
| `requiredSections` | `[]` | 原生页正文由上游 prompt 决定，不按章节名判 |
| `allowEmptySourceFiles` | `true` | whole-repository 模式的空 `source_files` 是诚实记录 |
| `fsImpl` | `null` | source 存在性由 `output.js` 的 `source-missing` 单独判，这里再判一遍会把同一条缺陷翻倍上报 |

只取 `error` 级：`warning`（缺非必需章节）不列，否则历史文章把所有编译都拖成 `partial`。

**处置顺序必须是「先修再删」**：修复器保证改写后可过同一套契约，只有它明确判 `drop`（正文本身是模型输出泄漏）时才真删。删掉的内容仍在 git 历史里。

还有一个顺序上的硬要求：**存量体检必须放在轮次判定之前**。判 `drop` 的页要进删除集，而删除集决定轮次（`idle` → `delete-only`）。放在轮次之后的话，库里只剩泄漏页的仓库会永远停在 `idle`，每次都只记一笔阻塞、一页都不删。另外本轮要删的页不参与修复——给 orphan 页补 frontmatter 只会让它重新成为合法页、从删除集里被摘出去（写优先），残骸就永远清不掉。

---

## 八、受管状态裁剪

受管状态目录是**下一轮引擎的输入**。上一轮有、本轮引擎删掉了的文章若留在状态里，下一轮水合会把它原样搬回 docs——已删的页复活、已合并的页重新出现、旧依赖图覆盖新图。增量的正确性依赖「状态目录 == 上一轮引擎的最终产物」，这份等价关系只能靠裁剪维持。

裁剪目标 = `pruneRoots` 下「本次写集里没有」的文件，并且：

- **顺序必须在写盘之后**：写集落盘后（新的模块树/图/文章都到位），此时删掉「上一轮有、本轮没有」的状态文件才安全。顺序反了会让下一轮水合读到「新图 + 旧文章」这种从未存在过的组合。
- **删除同样纳入 pre-image**：否则「索引失败回滚」只恢复文章、不恢复被删的状态文件，磁盘就停在半个状态上。
- **裁剪根必须过 `checkTargetPath`**：曾经这里只做字符串前缀比，`.codewiki/../src` 的前缀是 `.codewiki/`，白名单放行，`path.join` 之后解析成 `<repo>/src`，于是整棵源码目录被当成「本轮没写到的多余状态文件」删掉。删除通道绕过了写集边界，是最贵的一种走样。
- **拒绝必须可见**：调用方给了非法裁剪根，说明它对世界的认知已经错了；静默 `continue` 会让「本来该裁剪的目录没裁」与「裁了但没报」长得一样。
- **删空的目录要收掉**（自底向上）：目录不进 pre-image，回滚时 `restorePre` 会按文件路径重建父目录。

调用方（`native-run.js`）在 `idleRound` 或 `stateIncomplete` 时传空 `pruneRoots`：无变化轮不写状态，裁剪会按「写集里没有它们」把上一轮的图/树/文章副本整批删掉，等于用一次空写把增量输入清空。

---

## 九、TechDocs 站点回读

上游那一步是 `Path.write_text` 直接写盘（`techdocs_generator.py:406`），不经过落地器。让它往 `.codewiki/` 里写就等于开出第二条写盘通道：`partial`/`failed` 轮会留下一份半成品站点，而它与文章不在同一份 pre-image 里，回滚也收不走。所以目标目录由 `entry.py` 指到仓库外的临时位置，`captureSite` 把它读成写集项，再交给 `applyNativeOutput` 的 `extraFiles`。

```mermaid
flowchart LR
  S["仓库外临时站点目录<br/>mkdocs.yml + docs/"] --> W["walkFiles 递归收集"]
  W --> R["readFileSync utf8"]
  R --> U{"含 U+FFFD ?"}
  U -->|"是"| SK["skipped<br/>非 utf8 文本，不纳入写集"]
  U -->|"否"| F["files: rel 前缀 .codewiki/_techdocs/"]
  F --> EX["applyNativeOutput.extraFiles"]
```

设计要点：

- **落在 `.codewiki/_techdocs/`**：`cw index` 会 `WalkDir` 递归整个 `.codewiki/`，只跳过相对路径以 `_` 开头的项。`_techdocs` 首段是 `_`，站点的 `.md` 因此不进索引，也不会被 `findArticlesMissingFromIndex` 判成「写集里的 `.md` 没被收录」。
- **只收 utf8 文本**：上游会连带复制 docs 里的图片（`ASSET_EXTENSIONS`），而 `extraFiles` 要求 `content` 是字符串，塞二进制等于写坏文件。图片因此被跳过并记进 `skipped`——本插件的引擎产物实测不含图片（引擎只写 `.md`/`.json`），这条分支只在上游将来往 docs 里放素材时才会命中，届时需要另开二进制通道而不是硬塞。
- **站点是引擎原始产物的可浏览版本**（来自 `docsDir`，与 `_native-state/docs` 同源），不是 `.codewiki/modules/` 里那批加工后的模块页——后者过了质量门、链接改成了 wiki 小写 slug，不是 mkdocs 站的形态。两者各有用途，不要指望它们逐字相同。
- **`_techdocs/` 只在本轮真的读到站点时才裁**：站点页由模块树生成，模块合并/删除后旧页会永远留在仓库里（没有任何东西会去删它）；反过来，导出失败或上游没产出时裁它，就变成「一次失败的附加产物把上一轮整个站点删光」。
- 站点是附加产物，读回失败只记 note，不拖垮一次已经写出合格文章的编译。

---

## 十、结果结构与阻塞原因映射

`ApplyResult` 的关键字段：

| 字段 | 含义 |
| --- | --- |
| `applied` | 是否真的落地（`dryRun` 与回滚路径恒为 `false`） |
| `outcome` | `done` / `partial` / `failed` |
| `written` / `unchangedFiles` | 实际写入与因内容等价而跳过的文件 |
| `pruned` / `deleted` | 裁剪的过期状态文件、删除的存量页 |
| `entry` | `{rel, action}`，`action` ∈ `write` / `overwrite` / `keep` / `skip` |
| `index` | `{ok, exitCode, normalized, skipped?, missing?}` |
| `baseline` | `{advanced, ok, reason?, exitCode?}` |
| `commit` | `{committed, sha?, message?, noChanges?, reason?, files?, scope?}` |
| `rolledBack` | 本次是否发生了回滚 |
| `baselineAdvanced` / `canAdvanceBaseline` | 落地**事实**（`cw meta update` 成功），不是许可；后者是兼容字段 |
| `problems` / `blockers` / `notes` | 机读问题、契约阻塞原因、人类可读的处置痕迹 |
| `dryRun` | 仅预览时出现 |

`outcome` 的收口规则：`problems` 为空才是 `done`；`done` 带 `blockers` 会降级成 `partial`。这条规则是「宁可降级也不掩盖」的落地形式。

落地问题 → 契约 `BLOCKER_KINDS` 的映射（`toApplyBlockers`）：

| 落地 `kind` | 契约 `kind` | 语义 |
| --- | --- | --- |
| `write-failed` | `quality-gate` | 写盘或写集校验失败 |
| `index-failed` | `index-failed` | `cw index` 失败或索引缺页 |
| `baseline-failed` | `baseline-failed` | `cw meta update` 失败 |
| `commit-failed` | `commit-failed` | 自动提交未成立 |
| `commit-scope` | `commit-failed` | 提交成立但混进 wiki 之外的路径 |
| `not-writable` | `quality-gate` | 裁决本身不允许入库 |
| `wiki-missing` | `index-failed` | wiki 未初始化或半截状态 |
| `gate-partial` | `quality-gate` | 裁决是 `partial` 但 `writable=true`，照写但不算消化完 |

`kind` 必须落在契约枚举里：契约测试会枚举全表，写错的 `kind` 会让面板与终态判定同时失明。`pushProblem` 与 `toApplyBlockers` 都在越界时直接抛错。

一个容易被误读的语义：**`gate-partial` 不是缺陷，是诚实记录**。裁决是 `partial` 但 `writable=true` 恰恰是「能写一部分」的合法状态（能力降级、存量未重编译、部分页 skip），落地器照写，但**不许**把这个 `partial` 洗成 `done`——写进去的是「没消化完的那部分里能用的那部分」，终态必须继续报 `partial`，基线不推进。

---

## 十一、失败路径速查

| 触发条件 | 处置 | 是否回滚 |
| --- | --- | --- |
| `repoRoot` 缺失 | `not-writable` → `failed` | 否（未动盘） |
| `idle` 轮但 `report.writable !== true` | `not-writable` → `failed` | 否 |
| `report.writable !== true` | `not-writable` → `failed`，一个字都不写 | 否 |
| 写集校验失败（越界 / 重复 / 坏内容） | 整批拒写 | 否（未动盘） |
| 入口页不可读或只有 frontmatter | `write-failed` → `failed` | 否（写盘前） |
| 产物里没有入口页 | `not-writable` → `failed` | 否 |
| `.codewiki/` 存在但缺 `_meta.yaml` | `wiki-missing` → `failed`，拒绝自动初始化 | 否（不猜、不手写配置、不搬目录） |
| `cw init` 非零退出 | `wiki-missing` → `failed` | 是 |
| 写盘抛错（权限 / 磁盘满） | `write-failed` → `failed` | 是 |
| `cw index` 非零退出 | `index-failed` → `failed` | 是 |
| `_index.md` 链接规范化抛错 | `index-failed` → `failed` | 是 |
| 索引退出 0 但缺页 | `index-failed` → `failed` | 是 |
| `cw meta update` 非零退出 | `baseline-failed` → `failed` | 是 |
| 自动提交未成立 | `commit-failed` → 至少 `partial` | **否** |
| 提交混进 wiki 之外的路径 | `commit-scope` → `partial` | **否** |
| 裁决为 `partial` 但 `writable=true` | `gate-partial` → `partial`，照常落盘 | 不适用 |

---

## 十二、与其他模块的关系

| 相关页面 | 关系 |
| --- | --- |
| [engine_planning.md](engine-planning.md) | 父模块：引擎规划阶段的整体视图 |
| [engine_planning_quality_gate.md](engine-planning-quality-gate.md) | 上游：产出 `report`，落地器只认它的 `writable` / `outcome` / `rendered` / `entry` / `canAdvanceBaseline` |
| [engine_planning_contract.md](engine-planning-contract.md) | 阻塞原因与阶段枚举的权威定义，`toApplyBlockers` 的目标词表 |
| [engine_planning_proofread.md](engine-planning-proofread.md) | 同阶段的语义校对，落地器不参与，但它改写后的产物由本模块落盘 |
| [engine_runtime_state.md](engine-runtime-state.md) | 受管状态（`_native-state/docs`、`state.json`、`engine-lock.json`）的采集与 `extraFiles` / `pruneRoots` 来源 |
| [engine_runtime_execution.md](engine-runtime-execution.md) | `runCw` 的异步实现在此，通过 `deps.runCw` 注入；默认通道是同步 `spawnSync` |
| [plugin_entry.md](plugin-entry.md) | 生产接线：`autoCommitWiki`（分支合并式）、`runCw`、终态判定的调用方 |
| job_management.md | 面板与 `codewiki_progress` 消费 `apply` 的 `written` / `deleted` / `pruned` / `commit` 字段 |
| [article_processing.md](article-processing.md) | `inspectArticle` / `NATIVE_ARTICLE_OPTS` 与 `repairArticle` 的判据来源 |
| change_tracking.md | `toPosix` / `withQuotepathOff` / `decodeGitPaths` 的唯一实现，提交范围校验依赖它处理中文路径 |

---

## 十三、测试与排障建议

本模块的依赖注入点就是测试注入点，无需启动宿主服务：

- `deps.runCw` —— 换成桩即可模拟 `init` / `index` / `meta update` 的任意退出码；
- `deps.commit` —— 换成桩即可覆盖 `committed` / `noChanges` / `reason` 三种返回；
- `deps.verifyCommit` —— 直接返回清单，省掉一次真实 git 调用；
- `deps.normalizeIndexLinks` —— 用于构造「规范化抛错必须整体回滚」的场景；
- `deps.cwBinary` —— 默认取 `process.env.DSH_CODEWIKI_CW`，再回落到 `cw`。

排障时优先看 `notes`：它按阶段顺序记录了每一次判定与处置（写了几篇、跳过几篇、裁掉几个、删了哪几页、基线为什么没推进、提交为什么没成立），比 `problems` 更接近现场。`problems` 只保留「需要动作」的事实，`blockers` 是它们面向面板与终态判定的投影。

`beforeCommit` 与 `wikiPath` 是保留参数，当前实现分别由 `deps.commit` 与 `mapping.js` 的 `WIKI_DIR` 决定——不要指望传入它们会改变行为。