---
title: Wiki 文章契约、存量修复与编译产物存在性判定
type: module
source_files:
  - lib/article-contract.js
  - lib/article-repair.js
  - lib/compiled-wiki.js
tags: []
generated_by: fsoft-native
fsoft_page: Shared_platform_and_wiki_domain_foundation/Wiki_article,_change-set_and_job_state_helpers/Wiki_article,_change-set_and_job_state_helpers_article_contract.md
---
# Wiki 文章契约、存量修复与编译产物存在性判定

本模块提供 wiki 文章入库前的**最低结构契约**、存量坏页的**留/修/删裁决**以及「仓库是否已有编译 wiki」的存在性判定。三个文件共同构成 `.codewiki/` 文章库的入口与出口守卫：

- `lib/article-contract.js`：纯函数文章契约闸门，判定一篇 Markdown 文章是否满足入库最低结构，返回分级后的 `issues[]`。
- `lib/article-repair.js`：纯函数存量文章修复器，把「格式坏了但内容还在」的页修回合规，仅对正文混入模型提示/思考原文的页判删。
- `lib\compiled-wiki.js`：基于文件系统的可见文章扫描，供上层判断仓库是否已有编译产物。

三者均属于 [Wiki 文章、变更集与任务状态辅助层](wiki-article-change-set-and-job-state-helpers.md)，与 [变更集辅助](wiki-article-change-set-and-job-state-helpers-change-set.md)、[任务状态辅助](wiki-article-change-set-and-job-state-helpers-job-state.md) 平级；整体位于 [共享平台与 Wiki 领域基础](shared-platform-and-wiki-domain-foundation.md) 之下。

## 1. 模块定位与解决的问题

历史上 `index.js` 中的 `validateArticleEnvelope` 只检查「frontmatter 有没有开头、有没有闭合」，导致多类结构已破坏的文章直接进入 wiki：

1. 正文中间又贴了一份 frontmatter 与整段正文（如 `concepts/wiki-generation-flow.md` 自第 64 行起重复）；
2. 必需章节存在但正文为空（只有标题）；
3. `source_files` 列出不存在的文件或目录；
4. 正文 `[[链接]]` 指向早已删除的文章；
5. 代码围栏未闭合，导致后续整篇被当成代码块。

本模块把判据集中到一处，并明确区分「**纯函数判定**」与「**落盘裁决**」：`lib/article-contract.js` 不碰文件系统、可单测；真正决定是否写盘由 [引擎产物落地与选择](engine-plan-application-and-output-selection.md) 与 [文档质量与映射](engine-documentation-quality-and-mapping.md) 完成。契约判据在「刚渲染出来的页」与「库里躺着的存量页」两处共用，避免闸门口径漂移。

包级上下文见 [构建、补丁、清单与环境配置](build-patch-manifest-and-environment-configuration.md) 与仓库 `package.json`：插件 `@ikliml666/dsh-codewiki` 将整个仓库编译为 `.codewiki/` 下的交叉链接 Markdown 文章，默认驱动上游 FSoft Python 原生引擎，并保留最小内置 Node 通道；契约闸门是「任何内容到达磁盘之前」的统一门槛。

## 2. 架构与依赖关系

```mermaid
flowchart TB
  subgraph Origin["上游产物与调用方"]
    QG["lib/engine/quality-gate.js<br/>gateNativeOutput / checkRendered / renderArticle"]
    AP["lib/engine/apply-plan.js<br/>applyNativeOutput / healExistingArticles"]
    IDX["index.js<br/>自动调度首次编译判态"]
    SRCH["lib/search/*<br/>搜索侧可见文章判据"]
  end

  subgraph Contract["本模块：文章契约 (lib/article-contract.js)"]
    AC["inspectArticle<br/>主入口"]
    PARSER["parseFrontmatter / parseYamlLite / unquote"]
    SEC["extractSections / fencesBalanced"]
    LINKS["collectWikiLinks / stripCode"]
    DUP["hasDuplicateFrontmatter"]
    CONST["TYPE_BY_DIR / ROOT_TYPES<br/>REQUIRED_SECTIONS / REQUIRED_FIELDS<br/>SEVERITY / NATIVE_ARTICLE_OPTS"]
  end

  subgraph Repair["本模块：存量修复 (lib/article-repair.js)"]
    RA["repairArticle<br/>keep / repair / drop"]
    RF["repairFences<br/>围栏就地修复"]
    HELP["LEAK_MARKERS / FENCE_WRAP<br/>unwrapNestedFm / fillFields / assemble"]
  end

  subgraph Exist["本模块：编译产物判定 (lib/compiled-wiki.js)"]
    HCW["hasCompiledWiki"]
    IVP["isVisibleWikiPath"]
  end

  ext["lib/engine/wiki-links.js<br/>scanPageLinks / isExternalTarget"]

  QG -->|"渲染后逐篇校验<br/>NATIVE_ARTICLE_OPTS"| AC
  QG -->|"围栏先就地修复"| RF
  AP -->|"存量体检"| RA
  RA -->|"复用解析/去代码/类型表"| CONST
  RA -->|"parseFrontmatter / stripCode"| PARSER
  RA -->|"缝合结果"| HELP
  AC --> PARSER & SEC & LINKS & DUP & CONST
  LINKS --> ext
  IDX --> HCW
  HCW --> IVP
  SRCH -.->|共用可见路径口径| IVP

  CONST -.->|统一口径| QG
  CONST -.->|存量体检判据| AP
```

### 文件职责一览

| 文件 | 关键导出/内部函数 | 是否碰文件系统 | 主要使用者 |
| --- | --- | --- | --- |
| `lib/article-contract.js` | `TYPE_BY_DIR`、`ROOT_TYPES`、`REQUIRED_SECTIONS`、`REQUIRED_FIELDS`、`NATIVE_ARTICLE_OPTS`、`SEVERITY`、`parseFrontmatter`、`parseYamlLite`、`extractSections`、`fencesBalanced`、`collectWikiLinks`、`stripCode`、`hasDuplicateFrontmatter`、`inspectArticle` | 否（可选注入 `fsImpl`） | `quality-gate.js`、`apply-plan.js`、`article-repair.js` |
| `lib/article-repair.js` | `assemble`、`repairFences`、`repairArticle`（及内部 `LEAK_MARKERS`、`unwrapNestedFm`、`fillFields` 等） | 否 | `apply-plan.js` 的存量体检 `healExistingArticles` |
| `lib\compiled-wiki.js` | `isVisibleWikiPath`、`hasCompiledWiki` | 是（`fs.readdirSync`） | `index.js` 自动调度、状态判态 |

## 3. 文章契约闸门 (`lib/article-contract.js`)

### 3.1 类型、章节与字段的静态配置

**目录 → type 映射** (`TYPE_BY_DIR`)：

| 目录 | type |
| --- | --- |
| `modules` | `module` |
| `concepts` | `concept` |
| `learnings` | `learning` |
| `decisions` | `decision` |
| `patterns` | `pattern` |
| `queries` | `query` |

根目录特殊文章 `ROOT_TYPES`：`_architecture.md` → `architecture`、`_index.md` → `index`、`_patterns.md` → `pattern`。

`learnings/` 与 `decisions/` 自仓库 0.17.49 起不再产出（手工维护通道下线），但 `cw init` 仍创建这两个目录、其他仓库也可能有历史残留页，因此读取侧继续识别，避免存量页被误判。type 与目录不匹配会使 `cw index` 的分类错乱，故由 `inspectArticle` 报 `type-mismatch`。

**必需章节** (`REQUIRED_SECTIONS`，存在且非空)：

| type | 必需章节 |
| --- | --- |
| `module`、`architecture` | `Overview`、`Key Components` |
| `concept`、`learning`、`decision`、`pattern`、`query` | `Overview` |
| `index` | `[]` |

只列「真正不能为空」的章节；**所有类型都必须有 frontmatter 正文**，章节要求按类型配置以避免对 learning/pattern 类文章过度要求。

**必填字段** (`REQUIRED_FIELDS`)：`title`、`type`、`source_files`；此外 `tags` 也是必填字段但允许为空列表（必须显式写 `tags: []`）。与之相对，`source_files: []` 默认非法——文章没有代码依据意味着缺乏证据，必须拒写。

### 3.2 问题分级与闸门行为

`SEVERITY` 的分级是**行为分界**而非措辞差异：`error` 表示结构已破坏、落盘即污染 wiki，必须拒写；`warning` 表示内容不达标但结构完整，不拒写但会让本轮编译终态降为 `partial` 并阻止基线前移（不允许「装绿」）。

| 类别 | 级别 | 触发条件 |
| --- | --- | --- |
| `empty` | error | 文章内容为空 |
| `frontmatter-missing` | error | 文首无 `---` 块 |
| `frontmatter-unclosed` | error | 有起始 `---` 但无闭合 `---` |
| `missing-field` | error | 缺 `title`/`type`/`source_files`（或 `tags` 字段） |
| `type-mismatch` | error | `type` 与目录推断值不符（或位置要求 `type` 却缺失） |
| `bad-source` | error | `source_files` 非仓库相对文件路径，或指向目录 |
| `missing-source` | error | 注入 `fsImpl` 与 `cwd` 时，文件不存在 |
| `source-not-evidence` | error | `source_files` 不是本次读取证据 `readableSources` 的子集 |
| `empty-body` | error | frontmatter 之后没有正文 |
| `duplicate-frontmatter` | error | 正文中又出现一份 frontmatter（疑似重复贴头） |
| `duplicate-section` | error | 同名 `##` 章节重复出现 |
| `unclosed-fence` | error | 代码围栏标记数为奇数 |
| `dead-link` | error | `[[链接]]` 或 Markdown 链接目标不在 `allowedLinks` 中 |
| `empty-section` | error | 必需章节写了标题但内容为空 |
| `missing-section` | warning | 根本没写必需章节 |
| `empty-section-optional` | warning | 非必需章节写了标题但内容为空 |

`missing-section` 与 `empty-section` 刻意分离：「压根没写这一章」在旧通道常见（warning），「写了标题却空着」是明确的坏文章（error）。

### 3.3 双引擎通道的统一口径：`NATIVE_ARTICLE_OPTS`

原生引擎（FSoft）通道与 agentic 通道曾各自硬编码检查口径，导致「门报告 `defects=0`，存量体检却说这篇坏了」这类自相矛盾同时挂在一个终态里。现将原生通道的固定检查口径冻结导出，由 [质量闸门](engine-documentation-quality-and-mapping.md) 与 [落地器](engine-plan-application-and-output-selection.md) 共用：

```js
export const NATIVE_ARTICLE_OPTS = Object.freeze({
  cwd: null,
  readableSources: null,
  fsImpl: null,
  requiredSections: Object.freeze([]),
  allowEmptySourceFiles: true,
})
```

三项关键取舍：

- `requiredSections: []`：原生正文章节名由上游 prompt 决定（`## 1. Purpose`、`## Introduction and Purpose` …），用 `Overview`/`Key Components` 判会产生大量不可修复 warning（落地计划硬约束「不改技术内容」），使闸门退化为噪声；原生通道另判非空章节数。
- `allowEmptySourceFiles: true`：whole-repository 模式下 `module_tree.json` 就是 `{}`（`documentation_generator.py:241`），空 `source_files` 是诚实记录而非编造；由上层降级为 `partial`/`no-source-evidence` 阻止基线推进，而不是在此拒写。
- `fsImpl: null`：`source_files` 的存在性由 `output.js` 的 `source-missing` 单独判，避免同一缺陷翻倍上报。

`inspectArticle` 同时暴露 `requiredSections` 与 `allowEmptySourceFiles` 两个可覆盖参数，默认仍为 `REQUIRED_SECTIONS` 与 `false`，既有通道行为不变。

### 3.4 解析与扫描子系统

| 函数 | 行为要点 |
| --- | --- |
| `parseFrontmatter(content)` | 去除文首 BOM（`\uFEFF`），只认**文首第一个** `---` 块；返回 `{ fields, body, endLine, closed, raw }`。 |
| `parseYamlLite(raw)` | 极简 YAML：支持 `key: value`、`key:` 后跟 `- item` 列表、`[a, b]` 内联列表、`#` 注释；不引第三方依赖。 |
| `unquote(s)` | 双引号标量优先 `JSON.parse`（YAML 1.2 是 JSON 超集）以正确还原 `"C:\\src\\a.py"` 等转义；失败时回退切引号以兼容 `\e` 等 YAML 专有转义。单引号标量将 `''` 还原为 `'`。 |
| `extractSections(body)` | 按 `## 标题` 切章节，跳过围栏内的标题；返回 `[{ title, content, line }]`，`content` 已 trim。 |
| `fencesBalanced(body)` | 统计 `\s*(```\|~~~)` 围栏行数，返回 `{ balanced, count }`。 |
| `stripCode(text)` | 把围栏块与行内代码替换为**等长空格占位**；等长是硬契约，因为 `rewritePageLinks` 用匹配偏移回原文替换，长度变化会错位。 |
| `collectWikiLinks(body)` | 先 `stripCode` 再收集 `[[target]]`（去 `\|`/`#` 后缀）与 `scanPageLinks` 得到的 Markdown 链接；跳过 `^[a-z]+:` 形式的外部链接。 |
| `hasDuplicateFrontmatter(body)` | 在**围栏之外**寻找相距不超过 40 行、且中间含 `title:`/`type:`/`source_files:` 的成对 `---`，判定为重复贴头。 |

两个「跳过代码」规则源于真机误判：文章里写 `` `[[target]]` `` 或 `](xxx.md)` 常是在讲解链接语法（真机 `article_validation`、`plan_application`、`codewiki_vendor_binary` 三篇因此被误判 `dead-link` 拒写）；用 ```` ```yaml ```` 演示 frontmatter 契约时围栏里的 `---` 与 `title:` 是示例而非文档自身的头（真机 `codewiki_vendor_binary.md` 因此被误判重复贴头、整轮编译凭空 `partial`）。

`isRepoRelativeFile(p)` 只看字符串形态、不碰磁盘：拒绝绝对路径、`../` 越界与尾斜杠；**不按扩展名判文件**，因为 `Dockerfile`、`Makefile`、`LICENSE` 都是合法文件名。目录判定需调用方注入 `fsImpl.isDirectory`。

### 3.5 `inspectArticle` 判定流程

```mermaid
flowchart TD
  A["inspectArticle(content, opts)"] --> B{"text.trim() 非空?"}
  B -- 否 --> E1["empty (error)"]
  B -- 是 --> C["parseFrontmatter<br/>只认文首第一个 --- 块"]
  C --> D{"fields 解析成功?"}
  D -- 否 --> E2{"trimStart 以 --- 开头?"}
  E2 -- 是 --> E3["frontmatter-unclosed"]
  E2 -- 否 --> E4["frontmatter-missing"]
  D -- 是 --> F["必填字段 title/type/source_files + tags<br/>allowEmptySourceFiles 仅放行 source_files"]
  F --> G["type 与目录/expectedType 比对"]
  G --> H["source_files 格式 + readableSources 证据 + fsImpl 存在性/目录"]
  H --> I["正文空? 重复 frontmatter? 围栏成对?"]
  I --> J["extractSections<br/>重复章节 / 必需章节 / 空章节"]
  J --> K{"传入 allowedLinks?"}
  K -- 是 --> L["collectWikiLinks<br/>候选目标匹配 allowedLinks"]
  K -- 否 --> M["返回 issues[]"]
  L --> M
  E1 --> M
  E3 --> M
  E4 --> M
```

候选死链判定：对每个链接目标 `t`，依次尝试 `t`、`${t}.md`、`path.posix.normalize(join(baseDir, t))`、`path.posix.normalize(join(baseDir, `${t}.md`))`（`baseDir` 为 `articlePath` 的目录名，无则 `.`），任一命中 `allowedLinks` 即视为有效。

`inspectArticle` 的参数契约：

| 参数 | 用途 |
| --- | --- |
| `content` | 文章全文 |
| `cwd` | 仓库根，供 `fsImpl` 判 `source_files` 存在性（可选） |
| `articlePath` | wiki 内相对路径（`modules/x.md`），用于推断 type 与链接基准目录 |
| `expectedType` | 调用方期望的 type，覆盖目录推断 |
| `readableSources` | 本次实际读取/提供给模型的文件清单，`source_files` 须为其子集 |
| `allowedLinks` | 允许的 wiki 链接目标集合；`null` 表示不检查死链 |
| `fsImpl` | `{ exists(relPath), isDirectory?(absPath) }` 文件系统适配 |
| `requiredSections` | 章节要求覆盖；`[]` 表示只查结构完整不查章节名 |
| `allowEmptySourceFiles` | 是否放行空 `source_files` |

### 3.6 在质量闸门与落地器中的协作

[quality-gate.js](engine-documentation-quality-and-mapping.md) 的 `renderArticle` 先给原生正文合成 frontmatter（`title`、`type`、`source_files`、`tags: []`、`generated_by: fsoft-native`、`fsoft_page`），并将跨页链接按落地后的 `pageMap` 重写（无法解析的链接降级为纯文字）；随后 `checkRendered` 以 `{ ...NATIVE_ARTICLE_OPTS, articlePath, expectedType, allowedLinks }` 调用 `inspectArticle`，并追加「剥掉 frontmatter 后除标题外无正文」的 `empty-body` 检查以兜住空壳页。`gateNativeOutput` 将 `error` 记为 `defect`（对应页 `action: 'skip'`），将 `warning` 记为 `degradation`。

[apply-plan.js](engine-plan-application-and-output-selection.md) 的 `applyNativeOutput` 只认闸门结论 `report.writable`：正常轮仅写 `defects === 0` 的页；`report.outcome !== 'done'` 时虽可照写可用部分，仍记 `gate-partial` 并阻止基线推进。

## 4. 存量文章修复 (`lib/article-repair.js`)

存量体检若只用 `inspectArticle` 判对错，处置只有「留着不管（基线被永久否决）」或「删掉」两种，而真机五仓库统计显示 61 篇坏页中真正内容有问题的仅 11 篇，其余为四类**纯格式**缺陷：

| 格式缺陷 | 真机数量 | 修复方式 |
| --- | --- | --- |
| 缺 frontmatter（手写 `# 标题` 正文） | 20 | 按目录推 type、从标题或文件名推 title，补 `source_files: []`、`tags: []` |
| 前言污染（粘一句「以下是基于当前源码重写的文章。」或整篇包进 `markdown` 代码围栏） | 8 | 剥掉前言/外层围栏后递归修复 |
| frontmatter 未闭合 | 9 | 用首个正文标题定位边界，补结束 `---` 与必填字段 |
| type 与目录不符（如 `learnings/` 下写 `type: module`） | 9 | 改为目录对应的 `dirTypeOf(rel)` |

**判删的唯一依据**是正文前混进模型的思考/提示原文：这类页的内容本身描述的是一段不存在的对话，修掉开头也改变不了内容污染。`LEAK_MARKERS` 覆盖英文（"I will now update/rewrite/create/generate"、"Here is the updated/rewritten/complete"、"Sure, ..."、 "The user wants to"、"TASK AS OF THIS BLOCK"、"### Compression of Compressed Context"）与中文（"以下是基于/更新/重写"、"基于/根据提供的?源码"、"压缩 m\d+"、"压缩对话范围/范围/上下文"、"你是 CodeWiki 文章作者"、"我注意到你提供"、"你的任务要求"、"根据你提供的指令/源码"、"为了(准确|正确)?(重写|更新|生成)这?篇"）指纹，并只判**文首第一个块**且先经 `stripCode` 去代码——正文中间出现 "I will now" 可能是在引用日志，不应据此删整篇。

### 4.1 `repairFences(text)`：围栏就地修复

围栏奇数只说明模型多打或少打了一行标记，正文本身是好的；判死整页会导致 `outcome=partial`、`baselineEligible=false`，下一轮从同一旧基线重算变化集、同一批文件全部重写。按强度依次尝试：

1. 相邻两个围栏行之间只有空行 → 后者是多余的关闭标记，删之（真机 `.codewiki/modules/android-frontend-monitoring-network.md` 的 11 个标记、第 145 行孤立的 ```` ``` ```` 即命中此条）；
2. 否则在全文末尾补 ```` ``` ```` 结束标记：必然重新平衡且不删任何内容。

返回 `{ changed, body, reasons }`；已平衡时直接 `{ changed: false, body: raw, reasons: [] }`。`quality-gate.js` 在渲染前先调用它修复围栏，并把修好的 `reasons` 记录在 `articles[].repaired` 中（不进缺陷计数也不进 blockers）。

### 4.2 `repairArticle(text, rel)` 决策流程

```mermaid
flowchart TD
  A["repairArticle(text, rel)"] --> B{"原文非空?"}
  B -- 否 --> DROP1["drop: 正文为空"]
  B -- 是 --> C["剥外层 markdown 代码围栏<br/>含未闭合外层围栏"]
  C --> D["parseFrontmatter(src)"]
  D -->|"fields 存在"| E["展开嵌套 frontmatter: 块<br/>fillFields 补必填字段<br/>比对 dirTypeOf(rel) 与 type"]
  E --> F{"type 需纠正或字段/嵌套有变?"}
  F -- 是 --> R1["repair: assemble 缝合"]
  F -- 否 --> K1["keep: 原文不动"]
  D -->|"fields 不存在"| G["定位 fmStart / bodyStart<br/>防 --- 落在围栏内"]
  G --> H{"bodyStart > 0 且<br/>切出部分有合法 frontmatter?"}
  H -- 是 --> H2["剥前言后递归 repairArticle<br/>非 drop 则返回 repair"]
  H -- 否 --> I["head = stripCode(前 24 行)<br/>looksLikeLeak(head)?"]
  I -- 是 --> DROP2["drop: 文首混进模型输出"]
  I -- 否 --> J{"首行匹配 FM_OPEN<br/>且找到正文标题?"}
  J -- 是 --> R2["repair: 补结束标记 + fillFields + assemble"]
  J -- 否 --> L{"纯正文且 dirTypeOf(rel) 可知?"}
  L -- 是 --> R3["repair: 补一份 frontmatter"]
  L -- 否 --> K2["keep: 无法推断类型，原样保留"]
```

辅助机制：

- `FM_OPEN = /^---(\s+frontmatter)?\s*$/i` 兼容真机手误 `--- frontmatter` 分隔符；
- `firstHeadingLine(lines)` 用首个 `#`/`##` 标题定位未闭合 frontmatter 的结束边界，遇到既非 YAML 键值又非列表项的行时判定 frontmatter 已结束；
- `unwrapNestedFm(fmLines)` 将 `frontmatter:\n  type: x` 缩进块展开为顶层字段；
- `fillFields(fmText, { rel, body })` 只补齐缺失字段、不覆盖已有值，标题取正文 H1 `headingOf(body)` 或文件名 `titleFromRel(rel)`，类型取 `dirTypeOf(rel)`；
- `fenceOpeningAt(idx)` 在 `---` 位于代码围栏内部时往前找围栏起点，避免从 `---` 切导致围栏不配对；
- `assemble(fmText, body)` 统一缝合为 `---\n<fm>\n---\n\n<body>\n`。

返回 `{ action: 'keep' | 'repair' | 'drop', text, reasons }`，`text` 在 `repair` 时为修好的正文，在 `keep`/`drop` 时为原文。函数不碰文件系统，写回或丢弃由调用方决定。

### 4.3 在落地器中的集成

`applyNativeOutput` 在轮次判定**之前**运行 `healExistingArticles(root, healSkip)`：

- `healSkip` 排除本轮已渲染的页与 `deleteFiles` 中的路径，避免给待删孤儿页补 frontmatter 使其重新成为合法页并从删除集被摘除（「写集优先」）；
- `heal.drops` 并入 `deleteFiles`，使「库里只剩泄漏页」的仓库能从 `idle` 转为 `delete-only` 真正删掉残骸（真机 `Wxxy-CampusLogin` 58 篇修好、3 篇泄漏页一直压住基线）；
- `heal.repairs` 与文章同批写入 `items`，确保修好的正文进入同一次 `cw index`；
- `idle` 轮刻意不修格式页（修完必须重跑 `cw index`，而 idle 轮不碰索引以免每次状态查询制造无意义提交），仅记 note 留给下一轮写盘时并进去。

## 5. 编译 Wiki 存在性判定 (`lib\compiled-wiki.js`)

**可见路径判据** `isVisibleWikiPath(relativePath)`：与搜索侧对 Wiki 文章的判据共用——`CodeWiki.md` 直接为真；否则路径首段须为 `.codewiki`、末段为 `.md`，且 `.codewiki` 下**所有路径段均不以 `_` 开头**（隐藏文件/目录如 `_meta.yaml`、`_index.md`、`_state/`、`_techdocs/` 被排除）。

`hasCompiledWiki(cwd)` 以迭代栈（避免递归深度限制）扫描 `<cwd>/.codewiki`，跳过 `_` 开头条目，只要发现任一 `isVisibleWikiPath` 为真的文件即返回 `true`：

- `cwd` 为空返回 `false`；
- `ENOENT` / `ENOTDIR`（目录不存在或不是目录）视为「未编译」继续循环并最终返回 `false`；
- **其他读盘错误向上抛**，避免把权限/IO 故障误判成「未编译」；
- 仅存在 `CodeWiki.md` 不算有编译 wiki——判据以 `.codewiki` 下存在可见文章为准。

该判据与 [扩展命令与任务入口](extension-command-and-job-entrypoints.md) 中的首次编译确认、`index.js` 自动调度的「没任务历史 + 没 wiki」交集判据配合：只有两者同时成立才需要用户在面板点「确认编译」，避免历史被 `MAX_JOBS_KEPT` 截断或 wiki 目录被删后重复打扰用户。

## 6. 组件交互时序

```mermaid
sequenceDiagram
  participant Native as FSoft 原生引擎产物
  participant Gate as quality-gate.js
  participant Contract as article-contract.js
  participant Repair as article-repair.js
  participant Apply as apply-plan.js
  participant Fs as .codewiki 与 cw 工具

  Native->>Gate: gateNativeOutput(docsDir, mapped, baseline)
  Gate->>Repair: repairFences(body)（围栏不成对时）
  Repair-->>Gate: { changed, body, reasons }
  Gate->>Gate: renderArticle：合成 frontmatter、重写跨页链接
  Gate->>Contract: checkRendered → inspectArticle(content, NATIVE_ARTICLE_OPTS + allowedLinks)
  Contract-->>Gate: issues[]（error=defect, warning=degradation）
  Gate-->>Apply: report { outcome, writable, rendered, canAdvanceBaseline }

  Apply->>Repair: healExistingArticles(root, healSkip) → repairArticle(text, rel)
  Repair-->>Apply: keep / repair / drop + reasons
  Apply->>Apply: drops 并入 deleteFiles，决定 roundKind
  Apply->>Fs: 写集落盘（含 repairs）、裁剪/删除、cw index、索引缺页校验
  Apply->>Fs: cw meta update（仅 normal 轮且 canAdvanceBaseline）
  Apply->>Fs: 自动提交 wiki 产物
```

## 7. 设计不变式与取舍

1. **纯函数与 IO 分离**：契约与修复都不直接读盘；文件系统能力以 `cwd`/`fsImpl` 或原文字符串注入，保证可单测且不依赖调用时的磁盘快照。
2. **跳过代码再扫描**：`stripCode` 等长占位同时服务于链接收集、前言污染判定与重复 frontmatter 判定，避免「讲解语法的文档被自己的契约判违规」。
3. **error 拒写、warning 降级**：结构破坏必须拒写；缺章节/空可选章节不拒写但使终态 `partial`、基线不推进，「装绿」不被允许。
4. **双通道同口径**：`NATIVE_ARTICLE_OPTS` 集中定义原生通道例外，防止渲染期与存量体检两套判据互相打架。
5. **先修后删**：只有正文混入模型提示/思考原文的页才判删；格式问题通过补齐/剥前言/纠正类型修复，避免用格式问题销毁内容。
6. **写集优先**：待删路径不参与修复，写集与删除集冲突时忽略删除并记 note，杜绝「写一遍再删掉」。
7. **故障不静默**：`hasCompiledWiki` 对非 `ENOENT`/`ENOTDIR` 的读盘错误向上抛；`applyNativeOutput` 对索引缺页、索引链接规范化失败、基线推进失败整体回滚，绝不「吞掉错误继续往下走」。

## 8. 相关文档

- [Wiki 文章、变更集与任务状态辅助层](wiki-article-change-set-and-job-state-helpers.md) —— 本模块的父页面与同层组件总览。
- [Wiki 文章、变更集与任务状态辅助层：变更集](wiki-article-change-set-and-job-state-helpers-change-set.md) —— `lib/change-set.js`、`lib/git-paths.js`。
- [Wiki 文章、变更集与任务状态辅助层：任务状态](wiki-article-change-set-and-job-state-helpers-job-state.md) —— `lib/job-logs.js`、`lib/job-store.js`、`lib/update-record.js`。
- [共享平台与 Wiki 领域基础](shared-platform-and-wiki-domain-foundation.md) —— 领域基础总览。
- [构建、补丁、清单与环境配置](build-patch-manifest-and-environment-configuration.md) —— `package.json`、`cordis.patch.yml`、原生引擎环境脚本。
- [文档质量与映射](engine-documentation-quality-and-mapping.md) —— `quality-gate.js`、`proofread.js`、`mapping.js`、`techdocs.js`、`wiki-links.js`。
- [引擎计划应用与输出选择](engine-plan-application-and-output-selection.md) —— `apply-plan.js`、`output.js`。
- [引擎结果契约校验](engine-result-contract-validation.md) —— 引擎结果 `contractVersion`/`outcome`/`blockers` 校验。
- [扩展命令与任务入口](extension-command-and-job-entrypoints.md) —— `index.js` 命令与任务入口、首次编译确认。
