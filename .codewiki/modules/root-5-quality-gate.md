---
title: 质量门模块（root_5_quality_gate）
type: module
source_files:
  - lib/engine/quality-gate.js
  - lib/engine/techdocs.js
  - lib/engine/wiki-links.js
tags: []
generated_by: fsoft-native
fsoft_page: root_5/root_5_quality_gate.md
---
# 质量门模块（root_5_quality_gate）

## 简介

本模块是仓库级代码 wiki 编译流水线中的**采用门（quality gate）**，位于「引擎已把 `docs` 树交回」之后、「产物写入 `.codewiki/` 与 `CodeWiki.md` 之前」的阶段 3。它把三类彼此独立的判断合成为一份可机读的裁决（`GateReport`），回答的问题是：**这批引擎产物能不能被 wiki 采用**。

模块包含三个源文件，职责边界清晰：

| 文件 | 核心导出 | 职责 |
| --- | --- | --- |
| `lib/engine/quality-gate.js` | `gateNativeOutput`、`toQualityIssues`、`assessBaseline`、`readCommittedBaseline`、`renderArticle`、`rewritePageLinks`、`yamlScalar` 等 | 采用门主体：产物自洽 → 格式契约 → 基线可推进性，三合一裁决 |
| `lib/engine/techdocs.js` | `captureSite`、`TECHDOCS_DIR` | 把仓库外的 TechDocs（mkdocs）站点回读为落地器的写集项 |
| `lib/engine/wiki-links.js` | `scanPageLinks`、`isExternalTarget` | 跨页 `.md` 链接的**唯一扫描规则**，供门、校对、契约层共用 |

设计上最重要的约定是**三类问题必须分开**：`defect`（产品缺陷）、`degradation`（能力降级）、`stale`（wiki 状态陈旧）。分类器改变的是「谁来修、修什么」的定位，而不是放宽闸门——终态依然严格：**只有三类问题的阻塞项全空才是 `done`**。

> 相关模块：产物自洽校验见 [root_3_output](root-3-output.md)，文章格式契约见 [root_article](root-article.md)，落地执行见 [root_apply_plan](root-apply-plan.md)，原生运行与快照见 [root_2_native_run](root-2-native-run.md) 与 [root_5_runtime_support](root-5-runtime-support.md)。

## 一、架构与组件关系

### 1.1 在流水线中的位置

```mermaid
flowchart TB
    subgraph UP["上游阶段"]
        A["引擎 runEngine<br/>root/root_engine_client.md"] --> B["阶段 2：validateOutput<br/>root_3/root_3_output.md"]
        B --> C["映射：docs 页 → wiki 文章<br/>root_2/root_2_mapping.md"]
        B --> D["文章契约 inspectArticle<br/>root/root_article.md"]
    end

    subgraph MOD["本模块 root_5_quality_gate"]
        G["quality-gate.js<br/>gateNativeOutput / assessBaseline"]
        W["wiki-links.js<br/>scanPageLinks / isExternalTarget"]
        T["techdocs.js<br/>captureSite"]
        G -.共用扫描规则.-> W
    end

    subgraph DOWN["下游阶段"]
        P["applyNativeOutput 落地器<br/>root/root_apply_plan.md"]
        U["update-record / contract<br/>root_2/root_2_contract.md"]
        M["cw index / cw meta update"]
    end

    C --> G
    D --> G
    B --> G
    G -->|"GateReport: rendered / writable / baselineEligible"| P
    G -->|"toContractBlockers / toQualityIssues"| U
    T -->|"extraFiles 站点写集"| P
    P --> M
```

### 1.2 内部组件与依赖

```mermaid
flowchart LR
    QG["gateNativeOutput<br/>主入口"]
    AB["assessBaseline<br/>基线裁决"]
    RB["readCommittedBaseline<br/>读已提交基线"]
    USC["uncommittedSourceChanges<br/>工作区脏检查"]
    RA["renderArticle<br/>渲染完整文章"]
    RW["rewritePageLinks<br/>跨页链接重写"]
    YS["yamlScalar / titleOf<br/>frontmatter 合成"]
    CK["checkRendered<br/>渲染后检查"]
    CI["inspectArticle<br/>article-contract"]
    RG["repairFences<br/>围栏修复"]
    TQ["toQualityIssues<br/>→ update-record"]
    TC["toContractBlockers<br/>→ contract.js"]
    CS["captureSite<br/>TechDocs 回读"]
    SP["scanPageLinks<br/>链接扫描"]

    QG --> AB
    AB --> RB
    AB --> USC
    QG --> RA
    RA --> RW
    RA --> YS
    QG --> CK
    CK --> CI
    QG --> RG
    QG --> TQ
    QG --> TC
    RW --> SP
    CK --> SP
    CS -->|"独立：extraFiles"| QG
```

### 1.3 外部依赖一览

| 依赖 | 来源模块 | 用途 |
| --- | --- | --- |
| `validateOutput`、`bodyLength`、`pageAliases` | [root_3_output](root-3-output.md) | 产物自洽判据（页在不在、正文空不空、死链、别名） |
| `inspectArticle`、`fencesBalanced`、`parseFrontmatter`、`stripCode`、`NATIVE_ARTICLE_OPTS` | [root_article](root-article.md) | 目标格式契约（frontmatter、围栏、source_files、类型位置） |
| `repairFences` | [root_article](root-article.md) | 正文围栏就地修复 |
| `WIKI_ENTRY`、`WIKI_META_REL` | [root_2_mapping](root-2-mapping.md) | 入口页与基线文件路径常量 |
| `toPosix` | [root_5_runtime_support](root-5-runtime-support.md) | 路径归一化为 POSIX |
| `createWorkspaceSnapshot` | [root_5_runtime_support](root-5-runtime-support.md) | 提供 `consumedInputCommit`（工作区快照） |
| `BLOCKER_KINDS` / `normalizeBlocker` | [root_2_contract](root-2-contract.md) | `toContractBlockers` 的目标词表 |
| Node 内建 `fs` / `path` / `child_process.execFileSync` | — | 文件读取与只读 git 查询 |

## 二、问题分类体系

这是本模块存在的**核心理由**：0.14.0 曾出现「1 篇成功 + 19 篇失败也报 done」，但把所有问题塞进一个 `blockers` 数组同样有害——引擎会被归咎于不是它的问题，或 wiki 的陈旧状态被当成产品缺陷。因此分类是**机读**的，三类问题的 `kind` 分别登记在冻结数组中，新增只允许追加（消费者按 `kind` 分派）。

| 类别 | 含义 | 处置 | 代表 `kind` |
| --- | --- | --- | --- |
| `defect` | 产品缺陷：本次引擎产物自身的问题（缺入口/缺页/空正文/死链/`source_files` 指向不存在文件/frontmatter 坏/围栏未闭合/commit 不是 HEAD） | 不让其算完整成功（`outcome` 非 `done`） | `missing-docs-dir`、`missing-metadata`、`entry-missing`、`empty-body`、`article-missing`、`unmapped-page`、`source-missing`、`dead-link`、`article-contract`、`commit-mismatch`、`uncommitted-input` |
| `degradation` | 能力降级：产物可用但证据不足（whole-repository 模式 `module_tree` 为空、页无归属、缺章节/空章节） | 可以入库，但增量 ownership 不可信，因此**不得推进基线** | `empty-module-tree`、`no-source-evidence`、`missing-section`、`empty-section-optional` |
| `stale` | wiki 状态陈旧：不是本次产物的错（基线落后 HEAD、基线只在工作区未提交、首次编译） | 如实报告；仅 `baseline-uncommitted` 阻止推进 | `baseline-behind-head`、`baseline-uncommitted`、`baseline-absent` |

> 关键区别：`degradation` 的页是真的、内容是真的，只是没法归属；`defect` 是产物本身坏了。终态严格性不因分类而放宽——`blocking`（defect + degradation + 阻塞型 stale）非空即为 `partial`。

版本常量 `GATE_VERSION = 1`，写入 `GateReport.version`，供消费者识别裁决格式。

## 三、主入口：`gateNativeOutput` 全流程

### 3.1 总体流程

```mermaid
flowchart TB
    S0["输入：docsDir / repoRoot / componentFiles / baseline / consumedInputCommit"] --> S1
    S1["1. validateOutput 产物自洽<br/>复用 output.js，不重写判据"] --> S2
    S2{"validation.problems<br/>按 kind 分流"}
    S2 -->|"empty-module-tree"| DG["→ degradation"]
    S2 -->|"article-missing / unmapped-page / 其他 defect"| DF["→ defect"]
    S2 -->|"未登记的新 kind"| DF2["兜底 → article-contract defect<br/>逼上游补映射"]

    DG --> S3
    DF --> S3
    DF2 --> S3
    S3["2. 入口检查：overview.md 可读 / 非空 / 围栏闭合"] --> S4
    S4["3. 构造 pageMap<br/>源页名 → 落地 wiki 路径"] --> S5
    S5["4. 逐篇 renderArticle + checkRendered"] --> S6
    S6["5. assessBaseline 基线裁决"] --> S7
    S7["6. 合成终态 outcome"] --> OUT["GateReport"]
```

### 3.2 分流规则（步骤 1）

`validateOutput` 返回的 `problems` 被逐一映射到三类：

- `empty-module-tree` → `degradation`：whole-repository 模式下 FSoft 本来就把 `module_tree` 留成 `{}`，页照写但增量归属不可用。
- `article-missing`、`unmapped-page` → `defect`。
- 其余已登记的 `defect kind` → `defect`，并保留 `source`、`target`。
- **未来 `output.js` 新增类别时不许静默吞掉**：兜底成 `article-contract` 类 defect，detail 里写明「未映射的产物问题」，迫使本模块补映射。

### 3.3 入口检查（步骤 2）

入口页（`overview.md`）必须满足：可读取、`bodyLength > 0`、代码围栏闭合。任一不满足即记 `entry-missing` / `empty-body` / `article-contract`，并令 `entry.ok = false`。`writable` 最终取决于 `entry && entry.ok`——**没有入口就没有 `CodeWiki.md`，整批不可入库**。

### 3.4 `pageMap` 构造（步骤 3）

跨页链接必须按**落地后**的页名重写：引擎原文写 `agent_runtime.md`，落地时被 slug 成 `agent-runtime.md`；不重写就是「每一条跨页链接点开 404」（真机测得本仓 420 条内部链接有 412 条失效）。映射来源有四个：

1. `mapped.articles`：`a.source → a.wikiPath`。
2. 入口页：`.source → .wikiPath`。
3. 根页别名 `README.md`、`overview.md` → `WIKI_ENTRY`（`CodeWiki.md`）。
4. `pageAliases(collected.pages)`：模块名带扩展名、子模块页加父前缀等固定分歧的别名表。

`allowedLinks = [...new Set([...pageMap.values(), WIKI_ENTRY])]` 作为契约层链接校验的允许目标集合。

### 3.5 逐篇渲染与检查（步骤 4）

```mermaid
flowchart TB
    A["读取 a.source 源文件"] --> B{"可读?"}
    B -->|"否"| E1["defect: empty-body<br/>action=skip"]
    B -->|"是"| C{"fencesBalanced?"}
    C -->|"否"| D["repairFences 修复<br/>记录 repaired"]
    C -->|"是"| R
    D --> R["renderArticle"]
    R --> K["checkRendered → inspectArticle<br/>NATIVE_ARTICLE_OPTS + allowedLinks"]
    K --> L{"逐 issue.severity"}
    L -->|"error"| P1["defect: article-contract"]
    L -->|"warning"| P2["degradation: missing-section / empty-section-optional"]
    K --> M{"sourceFiles 为空?"}
    M -->|"是"| P3["degradation: no-source-evidence"]
    P1 --> N["articles.push<br/>action = skip / write"]
    P2 --> N
    P3 --> N
    N --> O["rendered.push<br/>含 defect 计数，写不写由落地器决定"]
```

渲染与检查的硬约束：

- **正文一字不动**：只做两类规范化——剥 BOM、把跨页链接改成落地路径；不删 H1、不改标题、不补章节。frontmatter 与正文重复 H1 是观感问题，由消费方决定。
- **frontmatter 只填有证据的字段**：`source_files` 原样来自映射（空就是空，显式写 `source_files: []`），`type` 由映射给，`tags: []`，`generated_by: fsoft-native`，`fsoft_page` 记录原始页来源以便逐字回溯。
- **可回溯**：`fsoft_page` + 紧接正文的 `---`（不插空行，保证 `parseFrontmatter` 后正文与原文逐字一致）。
- **空壳兜底**：`checkRendered` 用 `bodyLength(parseFrontmatter(content).body) === 0` 兜住「只有 H1 的空壳页」——`inspectArticle` 的 `empty-body` 判的是 `body.trim()`，H1 在就非空，两条路都放过空壳，这里补上第三条。

一个反直觉但重要的设计：`rendered` 收集**全部页**的渲染结果（含 `defects > 0` 的页），而非只收可写页。因为落地器需要在「规范化轮」重写库里的旧落地页，让库与当前渲染规则对齐；写不写由落地器按轮次决定，门只如实计数。

### 3.6 终态合成（步骤 6）

```mermaid
flowchart TB
    A["blocking = defects + degradations + baseline-uncommitted"] --> B{"writable = entry.ok?"}
    B -->|"false"| F["outcome = failed"]
    B -->|"true"| C{"blocking.length > 0?"}
    C -->|"是"| P["outcome = partial"]
    C -->|"否"| D["outcome = done"]
    D --> E["baselineEligible = true<br/>canAdvanceBaseline = true"]
    P --> PE["baselineEligible = false"]
    F --> PE
```

基线许可（`baselineEligible`）**只有一种来源：本轮三类问题全空（`outcome === 'done'`）**。0.16.1 曾允许 `partial` 推进以打破「永远 partial ⇒ 基线永不推进 ⇒ 下一轮重复消费」的死循环，但那条例外把「没消化完」直接记成已消化，且与落地器的「partial 不推基线」互相矛盾。正确解法是让**首次编译**能走成 `done`（空骨架不算未入库基线），而不是让 `partial` 偷偷推进。

## 四、基线裁决：`assessBaseline`

### 4.1 为什么只读「已提交」的基线

`readCommittedBaseline` 读的是 `git show HEAD:.codewiki/_meta.yaml`，**不是工作区文件**。原因：工作区的 `_meta.yaml` 可能是上一轮编译刚写、还没提交的内容（插件侧自动提交是异步的，中间存在「已写入、未提交」窗口）。把它当基线等于把未提交产物宣布成「已消化」，而 git 里根本没有记录——下次编译的 base 会指向不存在的状态，变化要么重复消费要么永久失明。

该函数解析 `last_compiled_commit:`，并把 YAML null 字面量（`null`、`~`、空串）归一为 `null`，避免把字符串 `"null"` 当成真实 commit。返回结构包含 `source`（`git-head` / `worktree-only` / `absent`）、`commit`、`worktreeCommit`、`dirty`、`reason`。

### 4.2 裁决流程

```mermaid
flowchart TB
    A["assessBaseline 输入<br/>artifactCommit / baseline / requireCommittedInput / consumedInputCommit"] --> B{"requireCommittedInput?"}
    B -->|"false"| OK["ok=true, writable=true<br/>跳过全部判定"]
    B -->|"true"| C{"repoRoot / HEAD 可用?"}
    C -->|"否"| D["defect: commit-mismatch"]
    C -->|"是"| E{"artifactCommit 存在且为 40 位 SHA?"}
    E -->|"否"| F["defect: missing-metadata / commit-mismatch"]
    E -->|"是"| G{"art === HEAD 或 art === consumed?"}
    G -->|"否"| H["defect: commit-mismatch"]
    G -->|"是"| I["uncommittedSourceChanges 脏检查"]
    I --> J{"工作区有非 wiki 改动?"}
    J -->|"否"| K
    J -->|"是"| L{"art === consumed?"}
    L -->|"是"| M["consumedInput = {commit, paths}<br/>不记缺陷"]
    L -->|"否"| N["defect: uncommitted-input"]
    K --> O["基线陈旧判定"]
    M --> O
    O --> P{"基线来源"}
    P -->|"absent / 空骨架"| Q["stale: baseline-absent<br/>不阻塞"]
    P -->|"未入库/脏"| R["stale: baseline-uncommitted<br/>阻塞"]
    P -->|"落后 HEAD"| S["stale: baseline-behind-head<br/>不阻塞"]
    Q --> T["ok = defects 空 且 无阻塞型 stale"]
    R --> T
    S --> T
    D --> T
    F --> T
    H --> T
    N --> T
```

### 4.3 关键语义

- **`consumedInputCommit`（工作区快照）**：当本轮已把工作区改动合成临时 commit（见 [root_5_runtime_support](root-5-runtime-support.md) 的 `createWorkspaceSnapshot`），产物对应的就是那棵含工作区内容的树。它当然不等于 HEAD，但这不是「对不上代码」而是「对上了比 HEAD 更完整的代码」——记成 `consumedInput` 而非缺陷。快照不挂 ref，基线仍由 cw 记成 HEAD；未提交改动的连续性靠 `native-state` 的 `unconsumed` 携带。
- **脏工作区**：`uncommittedSourceChanges` 忽略 `.codewiki/` 与 `CodeWiki.md`（正是本轮要写的），其余任何改动都意味着引擎读到的源码不在任何 commit 里。若产物 commit 等于快照，说明那些改动已经进了文章；若对不上（art 是 HEAD 或别的东西），才记 `uncommitted-input`。
- **空骨架例外**：`cw init` 初值 `last_compiled_commit: null` 的 `_meta.yaml` 没有任何历史进度，推进它不会把未提交状态记成已消化。两种来源（worktree-only、git-head）都归为 `baseline-absent`，否则首次编译永远推进不了基线。
- **阻塞型 stale 仅一条**：只有 `baseline-uncommitted` 会阻止推进；`baseline-behind-head` 正是本轮要消化的对象，`baseline-absent` 是首次编译，都不阻塞。

## 五、文章渲染细节

### 5.1 `yamlScalar`：安全 YAML 标量

`cw` 用 serde_yaml 解析 frontmatter。真实 FSoft 页标题里会出现 `# Core Engine (src/core/engine.py)`、`Support: batch & stream`、Windows 路径等字符：plain scalar 一旦含 `: `（冒号+空格）或 ` #`，会被解析成嵌套映射或截断成注释，`parse_frontmatter` 判坏头、整篇文章被判不合法。

`yamlScalar` 只在**确实不安全**时加双引号：首尾空格、控制字符、换行、反斜杠（一律引号化以避免 plain scalar 不转义的歧义）、`: ` / 行尾 `:` / ` #` / 行首 `#`、危险首字符、YAML 保留字（true/null 等）、数字形态。安全形态保持裸值以与既有文章观感一致。转义直接用 `JSON.stringify`（YAML 1.2 是 JSON 超集，JSON 双引号字符串是合法 YAML 双引号标量）。

### 5.2 `rewritePageLinks`：链接重写

```mermaid
flowchart TB
    A["输入 text / pageMap / articleWikiPath / sourcePath"] --> B{"pageMap 是 Map 且非空?"}
    B -->|"否"| Z["原样返回 text"]
    B -->|"是"| C["stripCode 等长掩码<br/>只改非代码区域"]
    C --> D["scanPageLinks 扫描<br/>wiki-links.js 同一规则"]
    D --> E["isExternalTarget 跳过外链"]
    E --> F["按 sourceDir 解析相对路径<br/>再退回原样名字"]
    F --> G{"pageMap 命中?"}
    G -->|"否"| H["dropUnresolved 时降级为纯文字<br/>保留链接文字"]
    G -->|"是"| I["算落地相对路径<br/>跨目录补 ./"]
    I --> J["只替换 ](href) 段<br/>锚点原样保留"]
    H --> K["倒序应用编辑偏移"]
    J --> K
    K --> L["返回改写后正文"]
```

- **解析基准是引擎源页目录**（`sourceDir`），不是落地目录：层级布局下正文写 `x_sibling.md` 或 `../parent.md`，而落地时页被拍平到 `.codewiki/modules/` 单层；按落地目录解析会让 `pageMap` 一条都命不中。
- `stripCode` 做等长替换，偏移与原文一致；只在非代码区域改写（行内代码与围栏块是语法示例，改成真实路径反而破坏语义）。
- 未命中的 `.md` 链接降级成纯文字，避免写进 wiki 就是 404；但「引擎编造页名」这件事仍由 `output.js` 的 `dead-link` 如实上报，不在渲染期静默吞掉。
- 只替换 `](href)` 段，`[文字]` 与锚点原样保留，正文措辞一字不动。

### 5.3 `wiki-links.js`：共用扫描规则

```mermaid
flowchart LR
    A["正文文本"] --> B["scanPageLinks<br/>LINK_RE 惰性匹配"]
    B --> C["结果: index / whole / label / target / anchor"]
    C --> D1["quality-gate 改写器<br/>原位替换"]
    C --> D2["article-contract 死链校验"]
    C --> D3["proofread 校对"]
    C --> E["isExternalTarget<br/>http: / mailto: 等跳过"]
```

约定：目标是**第一个** `.md` 结尾的那一段（惰性），锚点 `#...` 单独捕获，外部协议由调用方按需跳过。共用一份规则的原因：三处原本各写一个正则并已分叉（`[^)\s]+?\.md` 与 `[^)\s]+\.md` 谁对谁错没人说得清），判据不一致意味着「门判它是死链、改写器却认不出这条链接」。

## 六、TechDocs 站点回读：`captureSite`

上游 PR #155（`a1b9f4a`）生成的 mkdocs 站点由 `Path.write_text` 直接写盘（不经落地器）。若让它往 `.codewiki/` 里写就等于开出第二条写盘通道：partial/failed 轮会留下半成品站点，且它与文章不在同一份 pre-image 里，回滚也收不走。因此目标目录由 `entry.py` 指到仓库外临时位置，本模块把它读成写集项，经 `apply-plan` 的 `extraFiles` 与文章共用一次回滚、一个提交。

```mermaid
flowchart TB
    A["siteDir（仓库外，含 mkdocs.yml 与 docs/）"] --> B{"目录存在?"}
    B -->|"否"| E0["skipped: 站点目录不存在"]
    B -->|"是"| C["walkFiles 递归收集<br/>相对路径 POSIX 排序"]
    C --> D["逐文件 fs.readFileSync utf8"]
    D --> F{"含 U+FFFD?"}
    F -->|"是"| E1["skipped: 非 utf8 文本<br/>图片/字体/压缩资源"]
    F -->|"否"| G["files.push {rel: destDir/rel, content}"]
    G --> H["返回 files / captured / skipped"]
```

- 目标目录 `.codewiki/_techdocs`（常量 `TECHDOCS_DIR`）：`cw index` 会递归 WalkDir 整个 `.codewiki/`，只跳过相对路径以 `_` 开头的项，因此站点的 `.md` 不进索引，也不会被 `findArticlesMissingFromIndex` 判成「写集里的 .md 没被收录」。
- 只收 utf8 文本：落地器的 `extraFiles` 要求 `content` 是字符串，塞二进制等于写坏文件；上游若往 docs 放素材，需另开二进制通道而非硬塞。
- 站点是**引擎原始产物**的可浏览版本（来自 `docsDir`，与 `_native-state/docs` 同源），不是 `.codewiki/modules/` 里过了质量门的加工页——两者各有用途，不指望逐字相同。

## 七、输出契约与下游对接

### 7.1 `GateReport` 关键字段

| 字段 | 含义 |
| --- | --- |
| `version` | `GATE_VERSION`，裁决格式版本 |
| `ok` / `outcome` | `outcome ∈ {done, partial, failed}`；`ok` 仅 `done` 为真 |
| `writable` | 入口是否可用；`false` 时落地器一个字都不写 |
| `baselineEligible` / `canAdvanceBaseline` | 是否允许推进基线；仅 `outcome === 'done'` 为真（兼容字段语义一致） |
| `entry` | `{source, path: WIKI_ENTRY, ok}` 入口信息 |
| `articles` | 每篇的 `{source, wikiPath, type, action: write/skip, defects, degradations, repaired, sourceFiles, attribution, ...}` |
| `rendered` | 全部页的渲染正文（含 `defects` 计数），供落地器写集与规范化轮使用 |
| `defects` / `degradations` / `stale` | 三类问题明细，均带 `kind`、`scope`、`detail` |
| `blockers` | 阻塞项合并视图（defect + degradation + 阻塞型 stale） |
| `counts` | `pages / articles / writable / skipped / unmapped / defects / degradations / stale` |
| `baseline` | `headCommit / artifactCommit / source / consumedInput` |

### 7.2 `toContractBlockers` 与 `toQualityIssues`

- `toContractBlockers(report)`：把 `blockers` 翻成 [root_2_contract](root-2-contract.md) 的 `BLOCKER_KINDS`。一一对应不了的一律归 `quality-gate`（宁可粗也不能漏），并保留原 `kind` 在 `detail` 前缀里；`detail` 截断 2000 字符。
- `toQualityIssues(report)`：翻成 `update-record` 的 `qualityIssues`（`judgeOutcome` 的输入之一）。**必须显式喂入**的原因：`judgeOutcome` 只按「计划内文章写成没有」判 done，一篇「可写但 `source_files` 为空」的页在它眼里就是成功，于是可能判 `done` 并推进基线——而空 `source_files` 正是「增量归属不可用」的证据降级。此函数把 `degradations` 与 `defects` 全部转成 issue，但 `stale` 只收 `baseline-uncommitted`（`baseline-behind-head` 正是本轮要消化的对象，混进去会让每次增量都落 `partial`）。`issue` 截断 300 字符。

### 7.3 与落地器的协作不变量

```mermaid
sequenceDiagram
    participant G as gateNativeOutput
    participant A as applyNativeOutput<br/>root_apply_plan.md
    participant C as cw (index / meta)
    participant U as update-record

    G->>A: GateReport（rendered / writable / outcome / baselineEligible）
    A->>A: 检查 writable，false 则拒写
    A->>A: 正常轮只写 defects===0 的页<br/>规范化轮全写；gate-partial 照写但不洗成 done
    A->>C: cw index + 索引缺页校验
    C-->>A: 成功 / 失败（失败则整体回滚）
    A->>C: cw meta update（仅 baselineEligible 且 normal 轮）
    C-->>A: 基线推进结果
    A->>U: outcome=partial 时不推进基线
    G->>U: toQualityIssues → judgeOutcome 输入
```

落地器「写不写」与门「判不作废」是两个独立决定：`gateOutcome !== 'done'` 但 `writable === true` 时记 `gate-partial` 并照写，但终态继续报 `partial`、基线不推进——否则下一轮会以为这些变化已消化。

## 八、运维与排障指引

| 现象 | 常见 `kind` | 定位方向 |
| --- | --- | --- |
| 整批不可入库 | `entry-missing`、`missing-docs-dir` | 检查引擎是否产出 `docs/` 与 `overview.md`；入口页空壳或围栏未闭合 |
| 链接点开 404 | `dead-link` | 检查 `pageMap` 别名覆盖；引擎是否编造了树中不存在的页名 |
| 样式/结构被库拒绝 | `article-contract`、`type-mismatch`、`frontmatter-unclosed` | 检查 `yamlScalar` 是否对特殊标题加引号；`type` 与落地位置是否匹配 |
| 增量归属不可用 | `no-source-evidence`、`empty-module-tree` | whole-repository 模式属预期降级；检查 `module_tree.json` 与组件文件映射 |
| 基线推不动 | `baseline-uncommitted`、`commit-mismatch`、`uncommitted-input` | 检查 `_meta.yaml` 是否已提交、产物 commit 是否等于 HEAD 或本轮快照、工作区是否脏 |
| 首次编译卡在 partial | `baseline-absent` 误判 | 确认空骨架（`last_compiled_commit: null`）走的是 `baseline-absent` 例外，而非 `baseline-uncommitted` |
| 索引缺页 | `cw index` 静默跳过 | frontmatter 未被 serde_yaml 接受；`yamlScalar` 的相关知识见上文 |

排障时优先看 `GateReport.counts` 与 `blockers[].kind/scope/detail`；`scope` 取值 `product`（产物问题）或 `wiki`（基线陈旧），可快速区分「谁来修」。产物 commit 与 HEAD 的对应关系见 `baseline.headCommit` / `baseline.artifactCommit` / `baseline.consumedInput`。

## 九、参考链接

- 父模块：[root_5](root-5.md)
- 同组模块：[root_5_runtime_support](root-5-runtime-support.md)（快照/路径/日志/存储）、[root_5_search](root-5-search.md)（搜索索引）
- 产物自洽：[root_3_output](root-3-output.md)、[root_3_native_state](root-3-native-state.md)
- 格式契约：[root_article](root-article.md)、[root_change_set](root-change-set.md)
- 映射与落地：[root_2_mapping](root-2-mapping.md)、[root_apply_plan](root-apply-plan.md)
- 引擎运行与协议：[root_engine_client](root-engine-client.md)、[root_2_contract](root-2-contract.md)、[root_2_native_run](root-2-native-run.md)
- 宿主入口与打包：[index.js](index-js.md)、[package.json](root-6.md)、[cordis.patch.yml](cordis-patch-yml.md)
