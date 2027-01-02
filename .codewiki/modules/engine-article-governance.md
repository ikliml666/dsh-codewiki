---
title: 文章治理（engine_article_governance）
type: module
source_files:
  - lib/article-contract.js
  - lib/article-repair.js
  - lib/compiled-wiki.js
  - lib/auto-update-guard.js
  - lib/dirty-workspace-cleaner.js
tags: []
generated_by: fsoft-native
fsoft_page: CodeWiki_Generation_Engine_Pipeline/engine/engine_article_governance.md
---
# 文章治理（engine_article_governance）

本模块是 `@ikliml666/dsh-codewiki`（见 `package.json`，Node `>=24.9.0`，ESM `"type": "module"`）编译流水线中的**文章契约与存量治理层**。它回答三个问题：一篇 Markdown 是否合法到可以入库、库里的存量坏页应该「留 / 修 / 删」、以及一个仓库是否已经拥有编译过的 Wiki。

三个源文件各司其职：

- `lib/article-contract.js`：纯函数文章契约闸门，统一判定「最低文章结构」并返回分级问题清单；
- `lib/article-repair.js`：纯函数存量修复器，把格式坏了但内容还在的页修回合规，仅对提示/思考原文泄漏判删；
- `lib/compiled-wiki.js`：编译 Wiki 存在性与可见路径判定，供宿主调度与首次编译确认使用。

本模块自身不负责写盘、索引或事务回滚；这些职责由 [engine_apply_plan](engine-apply-plan.md) 承担，质量裁决由 [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md](engine-5.md) 中的 `lib/engine/quality-gate.js` 承担。

## 核心组件一览

| 文件 | 导出 / 组件 | 职责 |
| --- | --- | --- |
| `lib/article-contract.js` | `TYPE_BY_DIR`、`ROOT_TYPES`、`REQUIRED_SECTIONS`、`REQUIRED_FIELDS`、`NATIVE_ARTICLE_OPTS`、`SEVERITY` | 文章类型、章节与问题分级的统一常量 |
| `lib/article-contract.js` | `parseFrontmatter`、`parseYamlLite`、`extractSections`、`fencesBalanced`、`collectWikiLinks`、`stripCode`、`hasDuplicateFrontmatter`、`inspectArticle` | 纯函数解析与契约检查主入口 `inspectArticle` |
| `lib/article-repair.js` | `assemble`、`repairFences`、`repairArticle`、`repairArticleInner` | 存量页「keep / repair / drop」判定与就地修补 |
| `lib/compiled-wiki.js` | `isVisibleWikiPath`、`hasCompiledWiki` | 判定 `.codewiki/` 下是否存在可见文章 |

## 架构与依赖关系

```mermaid
flowchart TB
  subgraph GOV["engine_article_governance（本模块）"]
    AC["lib/article-contract.js<br/>inspectArticle / parseFrontmatter / stripCode"]
    AR["lib/article-repair.js<br/>repairArticle / repairArticleInner / repairFences / assemble"]
    CW["lib/compiled-wiki.js<br/>isVisibleWikiPath / hasCompiledWiki"]
  end

  subgraph OTHER["相邻模块"]
    WL["lib/engine/wiki-links.js<br/>scanPageLinks"]
    QG["lib/engine/quality-gate.js<br/>gateNativeOutput / checkRendered"]
    AP["lib/engine/apply-plan.js<br/>auditExistingArticles / healExistingArticles / applyNativeOutput"]
    IDX["index.js<br/>apply 自动调度与首次编译确认"]
    OUT["lib/engine/output.js<br/>validateOutput / pageAliases"]
  end

  AC -->|"import scanPageLinks"| WL
  AR -->|"import TYPE_BY_DIR, parseFrontmatter, stripCode<br/>+ YAML.parse（parseRealFmObject）"| AC
  AP -->|"inspectArticle + NATIVE_ARTICLE_OPTS"| AC
  AP -->|"repairArticle"| AR
  QG -->|"inspectArticle + NATIVE_ARTICLE_OPTS"| AC
  QG -->|"repairFences"| AR
  IDX -->|"hasCompiledWiki"| CW
  OUT -->|"source-missing / dead-link 单独判"| QG
```

依赖要点：

- `lib/article-repair.js` 单向依赖 `lib/article-contract.js`（复用 `TYPE_BY_DIR`、`parseFrontmatter`、`stripCode`）与第三方 `yaml`（`parseRealFmObject` 用它严格解析 frontmatter 块），不存在循环依赖。
- `lib/article-contract.js` 仅引入 `node:path` 与 `./engine/wiki-links.js` 的 `scanPageLinks`，**不接触文件系统**，因此可直接单测；真正的落盘闸门由 `index.js` / `apply-plan.js` 调用它完成。
- `lib/compiled-wiki.js` 是唯一读盘的组件，使用 `node:fs` 迭代 `.codewiki/`。

相关页面：

- 上游产物收集、映射与问题登记：[CodeWiki_Generation_Engine_Pipeline](codewiki-generation-engine-pipeline.md)、[engine_4](engine-4.md)
- 质量门与 Wiki 链接工具：[Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md](engine-5.md)
- 落地与存量体检调度：[engine_apply_plan](engine-apply-plan.md)
- 变更集采集：[engine_change_tracking](engine-change-tracking.md)
- 宿主入口与自动调度：[Extension_UI,_Command_Controller,_and_Host_Integration](extension-ui-command-controller-and-host-integration.md)

## 一、文章契约闸门（lib/article-contract.js）

### 背景与统一判据

旧闸门 `validateArticleEnvelope` 只检查 frontmatter 有无开头与闭合，导致多类坏文章入库：正文里重复贴一份 frontmatter、必需章节只有标题没有正文、`source_files` 指向不存在的文件或目录、正文 `[[链接]]` 指向已删除文章、代码围栏未闭合使后半篇全部被当成代码块。

本模块把判据集中为「**文章类型 → 必需章节**」与一组结构化检查，并让「刚渲染出来的页」（`quality-gate.js::checkRendered`）与「库里的存量页」（`apply-plan.js::auditExistingArticles`）共用同一套口径，避免出现「门说 `defects=0`、存量体检却判这篇坏了」的自相矛盾终态。

### 类型与章节常量

| 常量 | 内容 |
| --- | --- |
| `TYPE_BY_DIR` | `modules→module`、`concepts→concept`、`learnings→learning`、`decisions→decision`、`patterns→pattern`、`queries→query`。`learnings` / `decisions` 自 0.17.49 起不再新产，但读取侧仍需兼容历史残留页 |
| `ROOT_TYPES` | `_architecture.md→architecture`、`_index.md→index`、`_patterns.md→pattern` |
| `REQUIRED_SECTIONS` | `module`、`architecture` 需要 `Overview` + `Key Components`；`concept`、`learning`、`decision`、`pattern`、`query` 只需要 `Overview`；`index` 无要求 |
| `REQUIRED_FIELDS` | `title`、`type`、`source_files`，另加必填但允许空列表的 `tags` |
| `NATIVE_ARTICLE_OPTS` | 原生 FSoft 通道的固定口径：`cwd: null`、`readableSources: null`、`fsImpl: null`、`requiredSections: []`、`allowEmptySourceFiles: true` |

`NATIVE_ARTICLE_OPTS` 的三个设计约束：

1. `requiredSections: []` —— 原生正文的章节名由上游 prompt 决定（如 `## 1. Purpose`、`## Introduction and Purpose`），不能用 agentic 通道的 `Overview` / `Key Components` 去判；否则会产出大量不可修复的 warning（计划硬约束是「不改技术内容」），使闸门退化为噪声。原生通道自己另判非空章节数。
2. `allowEmptySourceFiles: true` —— whole-repository 模式下 `module_tree.json` 就是 `{}`，空 `source_files` 是诚实记录；由上层降级成 `no-source-evidence` 阻止基线推进，而不是在契约层拒写。
3. `fsImpl: null` —— 源文件存在性由 `lib/engine/output.js::validateOutput` 的 `source-missing` 单独判，避免同一条缺陷翻倍上报。

### 问题严重级与闸门行为

`SEVERITY` 不只是措辞差异，而是**是否拒写**的分界：

| 级别 | 类别 | 行为 |
| --- | --- | --- |
| `error`（拒写） | `empty`、`frontmatter-missing`、`frontmatter-unclosed`、`missing-field`、`type-mismatch`、`bad-source`、`missing-source`、`source-not-evidence`、`empty-body`、`duplicate-frontmatter`、`duplicate-section`、`unclosed-fence`、`dead-link`、`empty-section` | 结构已破坏，落盘即污染 wiki，`quality-gate` 记 `article-contract` defect，正常轮 `action='skip'` |
| `warning`（降级） | `missing-section`、`empty-section-optional` | 内容不达标但结构完整，不拒写，但终态降为 `partial` 并阻止基线前移（不允许「装绿」） |

`missing-section` 与 `empty-section` 必须分开：「压根没写这一章」是旧通道常见形态（warning），「写了标题却空着」是明确的坏文章（error）。

### 解析与扫描函数

- `parseFrontmatter(content)`：只认文首第一个 `---` 块（会剥离 BOM、兼容 `\r\n`），返回 `{ fields, body, endLine, closed, raw }`；未闭合时 `fields: null`。闭合标记必须**顶格**（`^---\s*$`）：块标量或正文里缩进的「  ---」属于内容，不能截断 frontmatter。
- `parseYamlLite(raw)`：无依赖极简 YAML，支持 `key: value`、行内 `[a, b]` 与 `key:` 后跟 `- item` 列表；`unquote` 对双引号标量优先 `JSON.parse` 以正确还原转义序列（如 `"C:\\src\\a.py"`），失败回退切引号以兼容 YAML 专有的 `\e`；单引号标量按 YAML 规则将 `''` 还原为 `'`。
- `extractSections(body)`：扫描围栏外的 `## 标题`，返回 `[{ title, content, line }]`；围栏内的 `##` 不算章节。
- `fencesBalanced(body)`：统计 `` ``` `` / `~~~` 围栏标记数量是否为偶数，返回 `{ balanced, count }`。
- `collectWikiLinks(body)`：先经 `stripCode` 去掉代码块与行内代码，再收集 `[[target]]` 与 `scanPageLinks(text)` 命中的 Markdown 链接（排除 `scheme:` 外链）。跳过代码是硬要求：文章在讲解链接语法时写的 `[[target]]`、`](xxx.md)` 是字面量，否则文档解释契约反而被契约判 `dead-link`。
- `stripCode(text)`：把围栏块与行内代码替换为**等长空格**占位。等长是硬契约——`rewritePageLinks` 依赖匹配偏移回原文替换，长度变化会错位。
- `hasDuplicateFrontmatter(body)`：跳过代码围栏后，寻找 40 行内闭合、且内部含 `title:` / `type:` / `source_files:` 的第二对 `---`。跳过围栏同样必要：文章用 YAML 围栏演示契约时，围栏内的 `---` 只是示例。

`isRepoRelativeFile(p)`（内部函数）只判字符串形态：拒绝绝对路径、Windows 盘符、`../` 逃逸与尾斜杠目录；**不按扩展名判文件**，因为 `Dockerfile`、`Makefile`、`LICENSE` 都是合法文件名。

### `inspectArticle(content, opts)` 检查流程

```mermaid
flowchart TD
  S["inspectArticle(content, opts)"] --> E0{"全文非空？"}
  E0 -->|否| R0["empty"]
  E0 -->|是| FM["parseFrontmatter"]
  FM --> E1{"fields 存在？"}
  E1 -->|否| R1["frontmatter-missing 或 frontmatter-unclosed"]
  E1 -->|是| F1["必填字段 title, type, source_files, tags"]
  F1 --> F2["type 与 articlePath 目录/ROOT_TYPES 匹配"]
  F2 --> F3["source_files：格式 + readableSources 子集 + fsImpl.exists/isDirectory"]
  F3 --> B1["body 非空 / 重复 frontmatter / 围栏平衡"]
  B1 --> B2["extractSections：重复章节 / 必需章节非空 / 非必需章节非空"]
  B2 --> B3["allowedLinks 存在时：collectWikiLinks 逐条命中候选路径"]
  B3 --> OUT["返回 issues[]，空数组 = 通过"]
```

`opts` 契约：

| 参数 | 作用 |
| --- | --- |
| `content` | 文章全文（必填） |
| `cwd` | 仓库根；配合 `fsImpl` 判 `source_files` 存在性 |
| `articlePath` | 相对 wiki 根路径（如 `modules/x.md`），用于类型推断与相对链接解析 |
| `expectedType` | 覆盖目录推断的期望类型 |
| `readableSources` | 本次实际读取/提供给模型的文件清单，`source_files` 必须是其子集 |
| `allowedLinks` | 允许的链接目标集合；`null` 表示不检查死链 |
| `fsImpl` | 可选 `{ exists(relPath), isDirectory?(relPath) }` 文件系统适配 |
| `requiredSections` | 覆盖默认章节要求；传 `[]` 表示只查结构完整性（原生通道用） |
| `allowEmptySourceFiles` | 仅对 `source_files` 放行空列表；其余必填字段照拒 |

死链候选取四种形态：`t`、`${t}.md`、相对 `articlePath` 目录的 `normalize(join(baseDir, t))` 及 `${t}.md`；`allowedLinks` 中的反斜杠统一归一为 `/`。

## 二、存量文章修复（lib/article-repair.js）

### 为什么先修再删

真机五个仓库的存量体检中，61 篇被 `inspectArticle` 判坏的页里真正内容有问题的只有 11 篇，其余是四类**纯格式缺陷**：

1. 缺 frontmatter（手写 `# 标题` 正文，从未写 YAML 头）；
2. 前言污染（正文前粘了「以下是基于当前源码重写的文章。」，或整篇包进 markdown 围栏）；
3. frontmatter 未闭合（有字段但少了结束 `---`，导致 `parseFrontmatter` 连正文都读不出）；
4. `type` 与目录不符（如 `learnings/` 下写成 `type: module`），以及嵌套的 `frontmatter:` 块、空章节、代码围栏奇偶错误。

删掉这些页等于因格式问题销毁内容，留着则让基线永久推不动。因此 `repairArticle` 先修，修不动才删；**判删的唯一依据是正文里混进了模型的思考/提示原文**（提示回显描述的是一段不存在的施工对话，修掉开头也改变不了内容本身是错的）。

### `LEAK_MARKERS` 判删指纹

只检查文首前 24 行且经 `stripCode` 剥离代码后的文本：正文中引用日志或对话是正常写法，只有正文前的元话语才算泄漏。涵盖英文提示语（`I will now ...`、`Here is the ...`、`The user wants to ...`、`TASK AS OF THIS BLOCK`、`### Compression of Compressed Context`）、中文元话语（`以下是基于…`、`根据你提供的…`、`我注意到你提供`、`你的任务要求`、`压缩对话范围` / `压缩上下文` / `压缩 mN`）以及作者角色提示（`你是 CodeWiki 文章作者`）。其中压缩块标题与 TASK 行是两个独立来源，缺一条都会漏掉整批泄漏页。

### `repairArticle(text, rel)` 决策流程

```mermaid
flowchart TD
  A["repairArticle(text, rel)<br/>→ repairArticleInner(text, rel)"] --> B{"原文非空？"}
  B -->|否| DROP1["drop：正文为空"]
  B -->|是| C["剥外层 markdown 围栏<br/>含未闭合围栏的开头行"]
  C --> D{"frontmatter 闭合且 YAML 解析后<br/>仍有 title/type？"}
  D -->|是| D1["unwrapNestedFm 展开嵌套块<br/>fillFields 补必填字段<br/>按 rel 首段目录纠正 type"]
  D1 --> D2{"有改动？"}
  D2 -->|是| REP1["repair：assemble(fm, body)"]
  D2 -->|否| KEEP1["keep：src"]
  D -->|否| D3{"有闭合 fm 块但 YAML 解析不了？"}
  D3 -->|是| D4["丢弃坏 fm 壳，只留正文"]
  D3 -->|否| E0["定位 fmStart（真正的 frontmatter 起点）"]
  D4 --> E0
  E0 --> E["并回溯代码围栏起点 bodyStart"]
  E --> F{"bodyStart > 0、前言是短前言<br/>且切口后存在合法 frontmatter？"}
  F -->|是| F1["剥掉前言后递归 repairArticle"]
  F1 --> REP2["repair：拼接剥前言结果"]
  F -->|否| G{"文首 24 行命中 LEAK_MARKERS？"}
  G -->|是| DROP2["drop：文首混进模型输出"]
  G -->|否| H{"首行是 --- 或 --- frontmatter<br/>且首个标题位于其后？"}
  H -->|是| H1["补结束 ---、展开嵌套块、fillFields<br/>解析后仍需通过 hasAnchor"]
  H1 --> REP3["repair：assemble(fmText, body)"]
  H -->|否| I["按目录补一份 frontmatter"]
  I --> REP4["repair：assemble(fillFields('', body), body)"]
```

关键细节：

- `FM_OPEN = /^---(\s+frontmatter)?\s*$/i`：兼容 `--- frontmatter` 这类带手误尾词的分隔符。
- `unwrapNestedFm`：将 `frontmatter:\n  type: x\n  ...` 展开成顶层字段，缩进两格的行去缩进后保留。
- `fillFields`：按正文一级标题或文件名（`android-settings-ia-reorg.md → android settings ia reorg`）补 `title`，按目录补 `type`，并补 `source_files: []`、`tags: []`；已有字段一律不覆盖。
- `firstHeadingLine`：为未闭合 frontmatter 定位正文起点——未闭合头后面必跟正文标题，两者间只隔空行。
- `fenceOpeningAt`：切分 `---` 前若落在代码围栏内部，必须回溯到围栏起点，否则修完的正文会缺少配对的围栏开头。
- `assemble(fmText, body)`：拼回 `---\n<fm>\n---\n\n<body>\n`，是 `repair` 结果的统一输出格式。
- `dirTypeOf(rel)` 无对应类型时返回 `keep`（不为未知目录臆造 frontmatter）。
- `repairArticleInner(text, rel)`：修复流程本体（上图的全部判定都发生在这里）。
- `repairArticle(text, rel)`：外层收尾。取 `repairArticleInner` 的结果，若结果以顶格 `---` 起头，就再解析一次其 frontmatter 块；YAML 解析不出对象或对象缺少 `title` / `type`（`hasAnchor`）时，按情形三把纯正文重建成一份闭合 frontmatter（`body` 为空则只交出正文）；`drop` 与无需重建的结果原样返回，`reasons` 追加 `原 frontmatter 非合法 YAML，…`。
- `parseRealFmObject(fmText)`：用 `yaml` 的 `YAML.parse(..., { strict: true, uniqueKeys: false })` 严格解析 frontmatter 块，解析失败或结果不是普通对象时返回 `null`。
- `hasAnchor(obj)`：`title` 或 `type` 至少有一个、且两者都不是对象（数组）才算是可用 frontmatter；没有锚点的块一律当坏壳丢弃。
- `isRealFrontmatterAt(lines, idx)`：某行 `---` 之后必须存在**顶格**闭合的 `---`、块内是非空 YAML 对象且通过 `hasAnchor`，才算真正的 frontmatter 起点；正文中间的 `---` 分隔线不会被当成起点而切掉前半篇。
- 前言判定收窄为「短前言」：`fmStart` 之前非空行 ≤ 10 行且不含任何 `#` 标题才允许剥；切口后的 `---` 也必须通过 `isRealFrontmatterAt`。
- 情形二补未闭合 frontmatter 时，`fillFields` 的结果需经 `hasAnchor(parseRealFmObject(...))` 校验；不通过则落到情形三（纯正文重建），不产出坏 fm。
- 外层与 `inspectArticle` 都把闭合 `---` 认作**顶格**行（`^---\s*$`）：块标量里缩进的 `  ---` 属于内容；frontmatter 块闭合但 YAML 本身坏了时，修复器一律丢弃坏壳、用纯正文重建，正文不受损失。

### `repairFences(text)` 就地修围栏

代码围栏奇数只说明模型多打或少打一行标记，正文本身是好的；判死的代价是整页 `skip → outcome=partial → baselineEligible=false →` 下一轮从同一旧基线重算变化集并重写出同一批文件。真机 `.codewiki/modules/android-frontend-monitoring-network.md` 就因 11 个标记中第 145 行孤立而废掉 157 行正文。

修复按顺序尝试，每步重新校验奇偶，返回 `{ changed, body, reasons }`：

1. 两个围栏行之间只有空行 → 后者是多余的关闭标记，删除它；
2. 兜底 → 在文末补一行围栏结束标记，必然恢复奇偶且不删任何内容。

两条都无效时原样返回 `changed: false`。`quality-gate.js::gateNativeOutput` 在渲染前调用它；修复记录写入 `articles[].repaired`，只作说明、不计入缺陷或 blockers。

## 三、编译 Wiki 存在性判定（lib/compiled-wiki.js）

`isVisibleWikiPath(relativePath)` 与搜索侧对 Wiki 文章的判据一致：

- `CodeWiki.md` 恒为可见；
- `.codewiki/` 下以 `.md` 结尾、且第 2 段起每一段都不以 `_` 开头的路径可见。

`hasCompiledWiki(cwd)` 从 `<cwd>/.codewiki` 深度优先迭代：跳过 `_` 开头的目录/文件，遇到第一个可见文章即返回 `true`；目录不存在（`ENOENT` / `ENOTDIR`）视为「未编译」返回 `false`，**其他读盘错误向上抛**，避免把权限或 I/O 故障误判成「未编译」。

这一判据与 [engine_apply_plan](engine-apply-plan.md) 的 `isArticleProductPath`、`auditExistingArticles` 以及 `cw index` 的忽略规则（相对 `.codewiki/` 路径以 `_` 开头即跳过）保持对齐；注意判的是**完整路径前缀**而非每一段，因此 `.codewiki/modules/_draft.md` 会被 `cw index` 收录，不属于隐藏页。`hasCompiledWiki` 在 `index.js::apply` 的自动调度中参与「首次编译确认」：仅当仓库「没有编译历史 + 没有已编译 Wiki」时登记到 `pendingConfirm` 等待用户确认，不由调度器擅自替用户决定是否生成 Wiki。

## 四、端到端治理数据流

```mermaid
sequenceDiagram
  participant E as "原生引擎 / output.js"
  participant Q as "quality-gate.js"
  participant C as "article-contract.js"
  participant R as "article-repair.js"
  participant A as "apply-plan.js"
  participant D as "磁盘 .codewiki/ 与 cw"

  E->>Q: validateOutput 产物（source-missing / dead-link / pageAliases）
  Q->>R: repairFences（围栏不成对时）
  Q->>C: checkRendered → inspectArticle(NATIVE_ARTICLE_OPTS + allowedLinks)
  C-->>Q: issues[]（error → defect / warning → degradation）
  Q->>A: rendered[] + defects + degradations + baselineEligible
  A->>C: auditExistingArticles → inspectArticle(NATIVE_ARTICLE_OPTS, articlePath)
  C-->>A: 存量 error 清单
  A->>R: healExistingArticles → repairArticle(text, inner)
  R-->>A: repairs[] / drops[]
  A->>A: drops 并入 deleteFiles，roundKind 判定
  A->>D: 写 repairs + 合格页 + 删孤儿/泄漏页（同事务）
  A->>D: cw index + 链接规范化 + findArticlesMissingFromIndex
  A->>D: cw meta update（仅 normal 轮）
```

### 轮次枚举与治理耦合

`applyNativeOutput` 把 `noChanges`、待删页、待规范化落地页收成四个互斥值：

| `roundKind` | 触发条件 | 治理行为 |
| --- | --- | --- |
| `normal` | 有源码/引擎变化 | 只写 `defects === 0` 的渲染页 + 存量 `repairs`，可推进基线 |
| `normalize` | 无变化，但 `findStaleLanded` 发现落地页与当前渲染规则不一致 | 全写渲染页（含缺陷页，缺陷照报）+ 存量 `repairs`，**不推进基线** |
| `delete-only` | 无变化，但有残留页或 `heal.drops` | 一件都不写，只删 + 索引，**不推进基线** |
| `idle` | 无变化也无事可做 | 短路；记录可修页数，留待下一轮写盘时并入同一次 `cw index` |

存量体检刻意放在轮次判定之前：判 `drop` 的泄漏页会进入 `deleteFiles`，从而把只剩泄漏页的仓库从 `idle` 推到 `delete-only`，否则基线永远推不动、一页都删不掉。本轮要删的页（`deleteFiles` 与本轮 `rendered`）不参与修复，避免给待删孤儿页补 frontmatter 后把它从删除集里摘出去。`idle` 轮不修可修页，是因为修完必须重跑 `cw index`，而 `idle` 轮刻意不碰索引（避免每次状态查询都制造 Wiki 提交）。

### 严重级到终态的映射

```mermaid
flowchart LR
  I["inspectArticle issues[]"] -->|"severity=error"| DEF["quality-gate defects<br/>article-contract / empty-body"]
  I -->|"severity=warning"| DEG["quality-gate degradations<br/>missing-section 等"]
  DEF --> O{"entry.ok 且 blocking 为空？"}
  DEG --> O
  O -->|"否"| P["outcome=partial 或 failed<br/>baselineEligible=false"]
  O -->|"是"| D["outcome=done<br/>baselineEligible=true"]
```

- `error` 使文章 `action='skip'`（正常轮不写盘），并进入 `blockers` 与 `toQualityIssues`；
- `warning` 不拒写，但进入 `degradations`、`blockers`，令 `outcome='partial'`、`baselineEligible=false`；
- `writable=true` 的 `partial` 允许照写「能用的那部分」，但落地器**不许**把终态洗成 `done`、也不推进基线；
- `cw index` 退出码为 0 仍可能静默跳过 frontmatter 不被 `serde_yaml` 接受的文章，`apply-plan.js::findArticlesMissingFromIndex` 按本轮全部写集（而非仅实际重写的 `written`）逐一比对 `_index.md`，缺页即整批回滚——这也是 `renderArticle` 严格用 `yamlScalar` 转义字段值、且结束 `---` 后不插空行的原因。

## 五、设计不变量与维护约定

1. **纯函数边界**：`article-contract.js` 与 `article-repair.js` 不碰文件系统，所有磁盘能力通过 `cwd`、`fsImpl`、`allowedLinks` 等参数注入；只有 `compiled-wiki.js` 读盘。新增判据应保持这一边界以便单测。
2. **单一口径**：`quality-gate.js::checkRendered` 与 `apply-plan.js::auditExistingArticles` 都必须带 `NATIVE_ARTICLE_OPTS` 调用 `inspectArticle`；两处各写一套判据已经漂移过一次。
3. **代码不是语义**：链接收集、重复 frontmatter 检测、泄漏指纹判定均需跳过围栏/行内代码；`stripCode` 的等长占位契约不可破坏。
4. **先修后删**：只有 `LEAK_MARKERS` 命中的文首模型输出原文才判 `drop`；四类格式缺陷一律修。新增泄漏形态时只扩 `LEAK_MARKERS`，不要扩大判删范围。frontmatter 是否可用由 `parseRealFmObject` + `hasAnchor` 判定——YAML 坏掉或缺少 `title` / `type` 的 fm 壳一律丢弃、用纯正文重建，删页从来不是坏 YAML 的处置手段。
5. **改正文必重建索引**：任何写盘（含 `repairs`）都须与 `cw index` 同事务，索引失败或索引缺页整体回滚；`idle` 轮因此不落修复结果。
6. **路径可见性一致**：`_architecture.md` 等以 `_` 开头的文件属于受管状态/隐藏页，不参与文章体检与索引收录；`isVisibleWikiPath` 与 `cw index` 规则变更需同步。

## 与其他模块的关联

| 模块页面 | 关系 |
| --- | --- |
| [engine_apply_plan](engine-apply-plan.md) | 调用 `inspectArticle`、`repairArticle`，编排 `auditExistingArticles` / `healExistingArticles`、轮次判定、写盘与回滚 |
| [engine_change_tracking](engine-change-tracking.md) | 四路变化集决定 `noChanges` 与 `deleteFiles`，间接决定治理轮次 |
| [engine_protocol_client](engine-protocol-client.md) | 引擎协议客户端，产出供质量门裁决的原始结果 |
| [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md](engine-5.md) | 提供 `quality-gate.js`、`wiki-links.js`（`scanPageLinks` / `rewritePageLinks` / `isExternalTarget`）与搜索侧可见路径判据 |
| [CodeWiki_Generation_Engine_Pipeline](codewiki-generation-engine-pipeline.md) | 整体编译流水线、`output.js` 的 `source-missing` / `dead-link` / `pageAliases` 判据 |
| [Extension_UI,_Command_Controller,_and_Host_Integration](extension-ui-command-controller-and-host-integration.md) | 宿主 `index.js` 使用 `hasCompiledWiki` 参与首次编译确认与自动调度 |

运行环境由 `package.json` 声明（Node `>=24.9.0`、`dsh >=0.2.0-rc.0 <0.5.0-0`，运行时仅依赖 `@deepseek-ai/schemastery`、`@vscode/ripgrep` 与 `yaml`——`lib/article-repair.js` 的 `parseRealFmObject` 用它严格解析 frontmatter）；插件加载与 `nativeEngine` 等配置见 `cordis.patch.yml`，原生引擎环境脚本见 `tools/fsoft-engine/setup-env.sh`。
