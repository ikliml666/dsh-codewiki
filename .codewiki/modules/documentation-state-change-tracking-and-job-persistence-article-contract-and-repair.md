---
title: 文章契约闸门与存量文章修复
type: module
source_files:
  - lib/article-contract.js
  - lib/article-repair.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_production_workflow/Documentation_state,_change_tracking,_and_job_persistence/Documentation_state,_change_tracking,_and_job_persistence_article_contract_and_repair.md
---
# 文章契约闸门与存量文章修复

## 简介

本模块包含两个纯函数文件，共同构成 wiki 文章的「最小结构防线」与「存量内容挽救层」：

- `lib/article-contract.js`：定义一篇 wiki 文章必须满足的最低结构契约，主入口 `inspectArticle` 返回 `issues[]`（空数组表示通过）。它是历史缺陷 `validateArticleEnvelope`（`index.js:1005`）的替代品——旧闸门只检查 frontmatter 是否有开头与闭合，导致重复贴头、必需章节正文为空、`source_files` 指向不存在的文件或目录、正文 `[[链接]]` 指向已删除文章、代码围栏未闭合等坏文章都能入库。
- `lib/article-repair.js`：对已经躺在磁盘上的存量页做「留 / 修 / 删」三态裁决，主入口 `repairArticle` 返回 `{ action, text, reasons }`，另有 `repairFences` 就地修复不成对的代码围栏、`assemble` 组装标准文章头与正文。

两个文件都不碰文件系统、不依赖外部服务，因此可以单测；真正的落盘闸门由 `index.js`、原生引擎质量门与落地器调用它们完成。二者共同服务于「增量编译不污染 wiki、基线不因纯格式问题永久停滞」这一目标。

相关模块导航：父模块 [Documentation_state,_change_tracking,_and_job_persistence](documentation-state-change-tracking-and-job-persistence.md)、总览 [Documentation_production_workflow](documentation-production-workflow.md)、同层 [更新记录与自动更新守卫](documentation-state-change-tracking-and-job-persistence-update-record-and-guard.md)、[变化集与 Git 路径](documentation-state-change-tracking-and-job-persistence-change-tracking-and-git-paths.md)、[任务持久化与日志](documentation-state-change-tracking-and-job-persistence-job-persistence-and-logs.md)、引擎侧 [引擎结果契约与质量门](engine-result-contract-and-quality-gate.md) 与 [原生输出应用与清理](native-output-application-and-cleanup.md)。

## 架构与职责边界

```mermaid
flowchart TB
    subgraph Core["本模块：纯函数层"]
        AC["lib/article-contract.js<br/>inspectArticle / parseFrontmatter / parseYamlLite<br/>extractSections / fencesBalanced / stripCode<br/>collectWikiLinks / hasDuplicateFrontmatter"]
        AR["lib/article-repair.js<br/>repairArticle / repairFences / assemble<br/>LEAK_MARKERS / fillFields / unwrapNestedFm"]
        AC -->|"TYPE_BY_DIR, parseFrontmatter, stripCode"| AR
    end

    subgraph Callers["调用方：落盘与体检"]
        IDX["index.js<br/>agentic 通道落盘闸门"]
        QG["lib/engine/quality-gate.js<br/>checkRendered / gateNativeOutput"]
        AP["lib/engine/apply-plan.js<br/>auditExistingArticles / healExistingArticles<br/>applyNativeOutput"]
    end

    QG -->|"inspectArticle(content, NATIVE_ARTICLE_OPTS + allowedLinks)"| AC
    AP -->|"repairArticle(text, rel)"| AR
    QG -->|"repairFences(body)"| AR
    IDX -->|"inspectArticle(content, 完整选项)"| AC

    AR -->|"修好的正文进入写集"| AP
    AC -->|"issues[] 按 severity 分流"| QG
    AC -->|"issues[] 判 keep / repair / drop"| IDX
```

职责边界要点：

- **契约层只判对错，不产生修复动作**：`inspectArticle` 返回带 `kind`、`detail`、`severity` 的问题列表，由调用方决定拒写、降级或记入 blocks。
- **修复层只判「留 / 修 / 删」，不写盘**：`repairArticle` 的 `text` 由调用方决定写回还是丢弃；`apply-plan.js` 的 `healExistingArticles` 负责把 `repair` 结果并入写集、把 `drop` 结果并入删除集。
- **两套通道共用一套口径**：`NATIVE_ARTICLE_OPTS` 固化了 FSoft 原生引擎通道的检查口径，使 `quality-gate.js` 判「刚渲染出来的页」与 `apply-plan.js` 判「库里躺着的存量页」保持一致，避免出现「门说 defects=0、存量体检说这篇坏了」同时挂在一个终态里的自相矛盾。

## 依赖与模块关系

```mermaid
flowchart LR
    AC["lib/article-contract.js"] -->|"node:path (posix)"| NODE1["Node.js 标准库"]
    AC -->|"scanPageLinks"| WL["lib/engine/wiki-links.js"]
    AR["lib/article-repair.js"] -->|"node:path (posix)"| NODE1
    AR -->|"TYPE_BY_DIR / parseFrontmatter / stripCode"| AC
    QG["lib/engine/quality-gate.js"] -->|"inspectArticle / NATIVE_ARTICLE_OPTS / parseFrontmatter"| AC
    QG -->|"repairFences"| AR
    AP["lib/engine/apply-plan.js"] -->|"repairArticle"| AR
    OUT["lib/engine/output.js"] -->|"source-missing 单独判存在性"| QG
```

- `lib/engine/wiki-links.js` 的 `scanPageLinks` 负责从剥掉代码后的正文中抽取 Markdown 页面链接（`{ index, whole, label, target, anchor }`），本模块再用 `collectWikiLinks` 合并 `[[...]]` 形式并过滤外链；外链判定口径见 [页面校对与链接完整性](page-proofreading-and-link-integrity.md) 中的 `isExternalTarget`。
- `lib/engine/quality-gate.js` 通过 `renderArticle` 合成标准 frontmatter 后交给 `checkRendered` 调用 `inspectArticle`；`lib/engine/output.js` 单独负责 `source-missing` 等产物自洽判据，因此本模块在 `NATIVE_ARTICLE_OPTS` 中把 `fsImpl` 设为 `null` 以避免重复上报。
- `lib/engine/apply-plan.js` 的 `applyNativeOutput` 在轮次判定前调用 `healExistingArticles`，其 `repairArticle(text, inner)` 接收的是相对 wiki 根的路径（`modules/foo.md`），用于推断 `type` 与标题。
- 打包配置见 [Build,_packaging_and_configuration](build-packaging-and-configuration.md)：`package.json` 声明 `"type": "module"`、`"node": ">=24.9.0"`，`lib` 目录整体随包发布，两个文件均为 ESM 且仅依赖 Node 标准库与仓库内模块，无新增运行时依赖。

## 文章契约详解

### 分类与必需结构常量

| 常量 | 内容 | 说明 |
| --- | --- | --- |
| `TYPE_BY_DIR` | `modules→module`、`concepts→concept`、`learnings→learning`、`decisions→decision`、`patterns→pattern`、`queries→query` | 目录与 `type` 必须匹配，否则 `cw index` 分类错乱；`learnings` / `decisions` 在 0.17.49 起不再产出，但读取侧仍需兼容历史残留页 |
| `ROOT_TYPES` | `_architecture.md→architecture`、`_index.md→index`、`_patterns.md→pattern` | 根目录下的特殊文章 |
| `REQUIRED_SECTIONS` | `module` / `architecture`：`['Overview', 'Key Components']`；`concept` / `learning` / `decision` / `pattern` / `query`：`['Overview']`；`index`：`[]` | 只列真正不能空的章节，避免对 learning / pattern 类过度要求 |
| `REQUIRED_FIELDS` | `['title', 'type', 'source_files']` | `tags` 另判：必填字段但允许为空列表 |
| `NATIVE_ARTICLE_OPTS` | `cwd:null`、`readableSources:null`、`fsImpl:null`、`requiredSections:[]`、`allowEmptySourceFiles:true` | FSoft 原生引擎通道的共用口径，详见下文 |

### 问题分级（`SEVERITY`）

分级是**闸门行为**的分界，而非措辞差异：

| 级别 | `kind` | 含义与处置 |
| --- | --- | --- |
| `error` | `empty`、`frontmatter-missing`、`frontmatter-unclosed`、`missing-field`、`type-mismatch`、`bad-source`、`missing-source`、`source-not-evidence`、`empty-body`、`duplicate-frontmatter`、`duplicate-section`、`unclosed-fence`、`dead-link`、`empty-section` | 结构已破坏，落盘即污染 wiki，必须拒写；在原生质量门中记入 `defects`，对应页 `action='skip'` |
| `warning` | `missing-section`、`empty-section-optional` | 内容不达标但结构完整，不拒写；在原生质量门中记入 `degradations`，使终态降为 `partial` 并阻止基线前移，不允许「装绿」 |

`missing-section` 与 `empty-section` 必须分开：「压根没写这一章」在旧通道常见（warning），「写了标题却空着」是明确的坏文章（error）。

### 解析与扫描原语

```mermaid
flowchart LR
    RAW["content 全文"] --> FM["parseFrontmatter<br/>去 BOM，只认文首第一个 --- 块"]
    FM -->|"{ fields, body, endLine, closed, raw }"| YL["parseYamlLite<br/>key: value / key: 后跟 - item"]
    YL --> UQ["unquote<br/>双引号先 JSON.parse，失败回退切引号<br/>单引号还原 ''"]
    FM -->|"body"| SEC["extractSections<br/>跳过围栏内的 ## 标题"]
    FM -->|"body"| FEN["fencesBalanced<br/>统计 ``` / ~~~ 奇偶"]
    FM -->|"body"| DUP["hasDuplicateFrontmatter<br/>跳过围栏，配对 --- 后查 title/type/source_files"]
    FM -->|"body"| SC["stripCode<br/>围栏块与行内代码替换成等长空格"]
    SC -->|"等长文本"| LNK["collectWikiLinks<br/>[[target]] + scanPageLinks，排除外链"]
```

关键实现细节：

- `parseFrontmatter`：只认文首第一个 `---` 块；去掉 UTF-8 BOM；未找到闭合 `---` 时返回 `fields: null`，`inspectArticle` 据此区分 `frontmatter-unclosed` 与 `frontmatter-missing`。
- `parseYamlLite` / `unquote`：极简 YAML，不引依赖。双引号标量优先用 `JSON.parse` 还原转义序列（`"C:\\src\\a.py"` 不应读成双反斜杠）；解析失败回退到「切引号」以兼容存量文章中的 YAML 专有转义；单引号标量按 YAML 规则还原 `''`。
- `extractSections`：输出 `[{ title, content, line }]`，在代码围栏内不识别 `## 标题`。
- `fencesBalanced`：以 `^\s*(```|~~~)` 匹配围栏行并判断数量为偶数。
- `stripCode`：把围栏块与成对行内代码替换为**等长空格占位**。等长是硬契约——`rewritePageLinks` 依赖匹配偏移回原文替换，长度一变就会错位。
- `collectWikiLinks`：`[[target|label]]`、`[[target#anchor]]` 与 Markdown 链接统一收集；跳过代码非常重要，否则讲解链接语法的文章（如 `article_validation`、`plan_application`、`codewiki_vendor_binary`）会被误判为 `dead-link`。
- `hasDuplicateFrontmatter`：跳过围栏（文中用 ` ```yaml ` 演示 frontmatter 契约是常见写法），在围栏外找 40 行内闭合并含 `title:` / `type:` / `source_files:` 的 `---` 对。
- `isRepoRelativeFile`：只看字符串形态——拒绝绝对路径、盘符路径、`../`、尾斜杠；**不能按有无扩展名判文件**，否则 `Dockerfile`、`Makefile`、`LICENSE` 会被误判为 `bad-source`。

### 主入口 `inspectArticle` 的判据流水线

```mermaid
flowchart TB
    A["inspectArticle(content, opts)"] --> B{"正文非空?"}
    B -->|否| Z["empty"]
    B -->|是| C{"parseFrontmatter 有 fields?"}
    C -->|否| C1["frontmatter-unclosed / frontmatter-missing"]
    C -->|是| D["REQUIRED_FIELDS 检查 + tags 字段检查"]
    D --> E["type 与目录/expectedType 匹配"]
    E --> F["source_files 逐项判据"]
    F --> F1["isRepoRelativeFile → bad-source"]
    F --> F2["readableSources 子集 → source-not-evidence"]
    F --> F3["fsImpl.exists / isDirectory → missing-source / bad-source"]
    F --> G["正文检查"]
    G --> G1["empty-body / duplicate-frontmatter / unclosed-fence"]
    G --> H["extractSections 与重复章节"]
    H --> H1["duplicate-section / missing-section(w) / empty-section(e) / empty-section-optional(w)"]
    H --> I{"allowedLinks 为数组?"}
    I -->|是| I1["collectWikiLinks 候选路径比对 → dead-link"]
    I -->|否| J["返回 issues[]"]
    I1 --> J
```

`inspectArticle` 的选项与语义：

| 选项 | 默认值 | 作用 |
| --- | --- | --- |
| `content` | — | 文章全文 |
| `cwd` | `null` | 仓库根，用于 `fsImpl.exists` 判断 `source_files` 存在性 |
| `articlePath` | `null` | 文章在 wiki 里的相对路径，用于 `type` 与目录匹配、死链相对路径解析 |
| `expectedType` | `null` | 调用方期望的 `type`，覆盖目录推断 |
| `readableSources` | `null` | 本次实际读取/提供给模型的文件清单；`source_files` 必须是其子集 |
| `allowedLinks` | `null` | 允许的 wiki 链接目标集合；`null` 表示不检查死链 |
| `fsImpl` | `null` | 提供 `exists(relPath)`、可选 `isDirectory(abs)` 的文件系统适配 |
| `requiredSections` | `null` | 覆盖 `REQUIRED_SECTIONS`；传 `[]` 表示只查结构完整、不查章节名 |
| `allowEmptySourceFiles` | `false` | 仅对 `source_files` 放行空列表；其余必填字段照拒 |

死链判定时，每个链接目标 `t` 会构造四个候选：`t`、`${t}.md`、`path.posix.normalize(join(baseDir, t))`、`path.posix.normalize(join(baseDir, `${t}.md`))`，任一命中 `allowedLinks` 即通过。

### 原生引擎通道的口径（`NATIVE_ARTICLE_OPTS`）

原生通道的正文由上游 prompt 决定，章节名形如 `## Introduction and Purpose` / `## 1. Purpose`，与本仓库 agentic 通道的 `## Overview` / `## Key Components` 不同。因此固定口径为：

- `requiredSections: []`：用本仓库章节表去判原生正文会产生大量不可修复的 warning（计划硬约束是「不改技术内容」），使闸门退化为噪声；原生通道另有非空章节数判定。
- `allowEmptySourceFiles: true`：whole-repository 模式下 `module_tree.json` 就是 `{}`（`documentation_generator.py:241`），空 `source_files` 是诚实记录而非编造。由上层 `quality-gate.js` 降级成 `no-source-evidence` 阻止基线推进，而非在这里拒写。
- `fsImpl: null`：`source_files` 的存在性由 `output.js` 的 `source-missing` 单独判定，避免同一条缺陷翻倍上报。

## 存量文章修复详解

### 背景与判删原则

真机五个仓库的统计显示，61 篇被 `inspectArticle` 判坏的页里只有 11 篇内容真正有问题，其余是四类**纯格式**缺陷：

1. 缺 frontmatter（20 篇）—— 手写 `# 标题` 正文，从没人写 YAML 头；
2. 前言污染（8 篇）—— 正文前粘了一句「以下是基于当前源码重写的文章。」或整篇包进 ` ```markdown ` 围栏；
3. frontmatter 未闭合（9 篇）—— 有 `title/type/source_files/tags`，缺结尾 `---`，导致 `parseFrontmatter` 把整个文件当成无头；
4. `type` 与目录不符（9 篇）—— `learnings/` 下的页写成 `type: module`。

删掉这些页等于用格式问题销毁内容，留着等于让基线永远推不动，因此「先修，修不动才删」。**判删的唯一依据是正文文首混进了模型的思考/提示原文**：`LEAK_MARKERS` 收录 `I will now ...`、`Here is the ...`、`以下是(基于|更新|重写)`、`压缩对话范围`/`压缩上下文`、`TASK AS OF THIS BLOCK`、`### Compression of Compressed Context`、`The user wants to\b`、中文元话语（「我注意到你提供」「你的任务要求」「根据你提供的指令/源码」）等指纹。判定只看文首 24 行且先经 `stripCode` 剥掉代码，避免把正文中的日志引用或压缩块标题示例误判为泄漏。

### `repairArticle` 决策树

```mermaid
flowchart TB
    S["repairArticle(text, rel)"] --> E{"原文非空?"}
    E -->|否| D1["drop: 正文为空"]
    E -->|是| FW["剥外层 markdown 围栏<br/>FENCE_WRAP 或单独剥未闭合开头行"]
    FW --> FM{"parseFrontmatter 有 fields?"}
    FM -->|是| N["展开嵌套 frontmatter: 块<br/>fillFields 补 title/type/source_files/tags<br/>按目录纠正 type"]
    N --> K{"有改动?"}
    K -->|否| K1["keep"]
    K -->|是| R1["repair: assemble(fmText, body)"]

    FM -->|否| LOC["定位 fmStart（--- 起点）与 bodyStart<br/>回溯围栏起点防止切开代码块"]
    LOC --> PRE{"bodyStart > 0 且剥掉前言后有合法 frontmatter?"}
    PRE -->|是| REC["递归 repairArticle(candidate, rel)<br/>剥掉 frontmatter 之前的前言"]
    PRE -->|否| LEAK{"文首 24 行 stripCode 后<br/>命中 LEAK_MARKERS?"}
    LEAK -->|是| D2["drop: 文首混进模型输出"]
    LEAK -->|否| UNC{"FM_OPEN 匹配首行且<br/>firstHeadingLine 找到正文起点?"}
    UNC -->|是| R2["repair: 补结束标记 --- + fillFields"]
    UNC -->|否| PURE["纯正文：按 dirTypeOf(rel) 补 frontmatter<br/>rel 无对应目录类型则 keep"]
```

修复顺序的几个关键不变量：

- **剥前言优先于污染判定**：`以下是基于当前源码重写的文章。` 这类单句前言是可剥的；若先判泄漏，会把 8 篇只粘了一句话的页误判成不可救。
- **`--- frontmatter` 兼容**：`FM_OPEN = /^---(\s+frontmatter)?\s*$/i` 容忍分隔符后误带的尾词，并从 `frontmatter:` 嵌套块展开字段（`unwrapNestedFm`），不因手误把整篇当成无头。
- **围栏起点回溯**：`---` 可能落在 ` ```markdown ` 围栏内部；`fenceOpeningAt` 向前找围栏起点，否则从 `---` 切会把围栏开头留在前言里，修完的文章围栏反而不配对。
- **只补不覆盖**：`fillFields` 对已有字段一律不改，仅补 `title`（优先取正文 H1，其次由文件名推）、`type`（按目录）、`source_files: []`、`tags: []`；组装由 `assemble` 统一输出 `---\n${fm}\n---\n\n${b}\n`。

### `repairFences` 的就地修复

代码围栏不成对只说明模型多打/少打了一行标记，正文本身是好的。判死整页会让本轮 `outcome=partial`、`baselineEligible=false`，下一轮从同一旧基线重算变化集，同一批文件全部重写。因此按强度依次尝试，每步重新校验奇偶：

1. 两个围栏行之间只有空行 → 后者是多余的关闭标记，删掉它（真机命中的就是这一条，如 `.codewiki/modules/android-frontend-monitoring-network.md` 第 145 行孤立的 ` ``` `）；
2. 兜底 → 在全文末尾补一行 ` ``` `，必然恢复奇偶且不删任何内容。

返回 `{ changed, body, reasons }`；`lib/engine/quality-gate.js` 在 `gateNativeOutput` 中先对 `fencesBalanced(body)` 为假的正文调用它，修好后再 `renderArticle`，并把 `reasons` 记录到 `articles[].repaired`（不进缺陷计数与 blockers）。

## 端到端数据流与集成

```mermaid
sequenceDiagram
    participant C as 调用方 index.js / cw 命令
    participant QG as lib/engine/quality-gate.js
    participant AC as lib/article-contract.js
    participant AR as lib/article-repair.js
    participant AP as lib/engine/apply-plan.js
    participant FS as 磁盘 .codewiki

    C->>QG: gateNativeOutput({ docsDir, repoRoot, baseline })
    QG->>AR: repairFences(body) 当围栏不成对
    AR-->>QG: { changed, body, reasons }
    QG->>QG: renderArticle({ article, body, pageMap })
    QG->>AC: checkRendered → inspectArticle(content, NATIVE_ARTICLE_OPTS + allowedLinks)
    AC-->>QG: issues[]
    QG-->>C: { outcome, writable, baselineEligible, rendered, defects, degradations }

    C->>AP: applyNativeOutput({ repoRoot, report, deleteFiles, ... })
    AP->>FS: auditExistingArticles(repoRoot, healSkip)
    AP->>AR: repairArticle(text, inner) 逐篇
    AR-->>AP: { action: keep | repair | drop }
    AP->>AP: drop 并入 deleteFiles，repair 并入写集
    AP->>FS: writeAll + prune + unlink 同事务
    AP->>FS: cw index + 链接规范化 + 缺页校验
    AP->>FS: cw meta update（仅 normal 轮且许可）
    AP-->>C: { applied, outcome, written, deleted, repaired, baseline, commit }
```

与上下游的契约：

- **与质量门**：`checkRendered` 在 `inspectArticle` 之外补一条 `bodyLength(pageBody) === 0` 的 `empty-body` 检查，用于兜住「只有标题的空壳页」——`inspectArticle` 的 `empty-body` 判的是 `body.trim()`，只要存在 H1 就非空。`issues` 按 `severity === 'error'` 分为 `defects`（页 `action='skip'`），其余分为 `degradations`（终态 `partial`、基线不推进）。
- **与落地器**：`applyNativeOutput` 把轮次收成 `normal` / `normalize` / `delete-only` / `idle` 四个互斥枚举。存量体检在轮次判定**之前**执行，因此判 `drop` 的页进入删除集后会把 `idle` 变成 `delete-only`；本轮要删的页同时进入 `healSkip`，不再参与修复，避免给孤儿页补 frontmatter 后从删除集里被摘出去。修好的页与文章同批写入、进同一次 `cw index`，`cw index` 退出码 0 但索引缺页时整体回滚。详细事务与基线语义见 [原生输出应用与清理](native-output-application-and-cleanup.md)。
- **与任务状态/进度**：文章问题与修复结果通过 `blockers`、notes 与任务记录向上传递，见 [更新记录与自动更新守卫](documentation-state-change-tracking-and-job-persistence-update-record-and-guard.md) 与 [任务持久化与日志](documentation-state-change-tracking-and-job-persistence-job-persistence-and-logs.md)。

## 设计不变量与维护提示

1. **等长占位**：`stripCode` 的空格替换必须与原文本等长，否则基于偏移的链接改写会错位。
2. **跳过代码**：`collectWikiLinks` 与 `hasDuplicateFrontmatter` 都必须跳过围栏与行内代码；历史上正是这两处漏判把讲解契约语法的文章拒写或凭空判成 partial。
3. **重复判据合并**：`source_files` 存在性只在 `output.js`（`source-missing`）判一次，契约层 `NATIVE_ARTICLE_OPTS.fsImpl = null`；章节名要求按通道通过 `requiredSections` 覆盖，不写死在契约层。
4. **error/warning 不可混用**：把 `missing-section` 降成 error 会拒死旧通道整包装填的存量文章，把 `empty-section` 升成 warning 会放过明确坏文章。
5. **修复不以销毁内容为代价**：`repairArticle` 只在 `LEAK_MARKERS` 命中文首（或空正文）时返回 `drop`；新增泄漏指纹时务必同时评估是否会误伤正文中的示例与日志。
6. **纯函数边界**：不要在本模块引入 `fs` 或绝对路径写盘；文件系统访问统一由 `index.js`、`quality-gate.js`、`apply-plan.js` 承担，以保持可单测性与回滚事务的一致性。
