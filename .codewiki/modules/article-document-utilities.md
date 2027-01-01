---
title: 文章文档工具（article_document_utilities）
type: module
source_files:
  - lib/article-contract.js
  - lib/article-repair.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Generation_and_Quality_Pipeline/article_document_utilities.md
---
# 文章文档工具（article_document_utilities）

`article_document_utilities` 是 `Documentation_Generation_and_Quality_Pipeline` 下的纯函数层，负责两件事：**判定一篇 wiki 文章是否结构合规**（`lib/article-contract.js`）与**把格式坏了但内容仍在的存量页修回合规**（`lib/article-repair.js`）。两个模块都不碰文件系统，单测友好；真正的落盘、索引、基线推进由调用方完成。

它是一条形如「生成 → 校验 → 修复 → 落盘」流水线中的校验与修复中枢：上游质量门用 `inspectArticle` 判刚渲染出来的页，落地器用 `repairArticle` / `repairFences` 处理库里已有的坏页，两者共用同一套契约口径，避免「门说合格、存量体检说坏」的自相矛盾。

## 核心职责一览

| 文件 | 主要导出 | 职责 |
| --- | --- | --- |
| `lib\article-contract.js` | `inspectArticle`、`parseFrontmatter`、`parseYamlLite`、`extractSections`、`fencesBalanced`、`collectWikiLinks`、`stripCode`、`hasDuplicateFrontmatter`，以及 `TYPE_BY_DIR`、`ROOT_TYPES`、`REQUIRED_SECTIONS`、`REQUIRED_FIELDS`、`SEVERITY`、`NATIVE_ARTICLE_OPTS` | 文章最小结构契约：frontmatter、必填字段、类型/目录匹配、证据来源、正文围栏、章节、内部链接；返回带 `severity` 的 `issues[]` |
| `lib\article-repair.js` | `repairArticle`、`repairFences`（内部辅助 `assemble`、`fillFields`、`unwrapNestedFm`、`looksLikeLeak` 等） | 存量页「留 / 修 / 删」三分类与就地修复；仅当文首混入模型输出指纹时判删 |

## 架构与组件关系

```mermaid
flowchart LR
  subgraph UP["上游调用方"]
    QG["lib/engine/quality-gate.js<br/>checkRendered / gateNativeOutput"]
    AP["lib/engine/apply-plan.js<br/>healExistingArticles / applyNativeOutput"]
    WL["lib/engine/wiki-links.js<br/>scanPageLinks"]
  end

  subgraph THIS["article_document_utilities（纯函数层）"]
    AC["lib/article-contract.js<br/>inspectArticle"]
    PARSE["parseFrontmatter<br/>parseYamlLite / unquote"]
    BODY["extractSections<br/>fencesBalanced<br/>hasDuplicateFrontmatter"]
    LINKS["collectWikiLinks<br/>stripCode"]
    AR["lib/article-repair.js<br/>repairArticle<br/>repairFences"]
    ASS["assemble<br/>fillFields / unwrapNestedFm"]
  end

  subgraph CFG["配置常量"]
    TYPES["TYPE_BY_DIR / ROOT_TYPES<br/>REQUIRED_SECTIONS / REQUIRED_FIELDS"]
    SEV["SEVERITY<br/>NATIVE_ARTICLE_OPTS"]
  end

  QG -->|"渲染后文章 + allowedLinks"| AC
  QG -->|"围栏不成对时先修"| AR
  AP -->|"存量页体检"| AR
  AP -->|"落盘裁决"| QG
  AC --> PARSE
  AC --> BODY
  AC --> LINKS
  AC --> TYPES
  AC --> SEV
  AR --> PARSE
  AR --> LINKS
  AR --> ASS
  AR --> TYPES
  LINKS -->|"scanPageLinks"| WL
```

与流水线其余部分的边界：

- **质量门与契约校验**：见 [Contract Validation, Quality Gate, and Proofreading](contract-validation-quality-gate-and-proofreading.md)。`gateNativeOutput` 在渲染后调用 `checkRendered`，后者以 `NATIVE_ARTICLE_OPTS` 为基底调用 `inspectArticle`，并额外用 `bodyLength` 兜住「只有标题的空壳页」。
- **落地与存量清理**：见 [Wiki Plan Application, Coverage, and Document State legacy cleanup](wiki-plan-application-coverage-and-document-state-legacy-cleanup.md)。`applyNativeOutput` 在轮次判定前调用 `healExistingArticles`，把 `repairArticle` 的 `repairs` 并入写集、`drops` 并入删除集。
- **引擎执行与编排**：见 [Engine Execution Orchestration](engine-execution-orchestration.md)。本模块只提供判定函数，不发起引擎子进程、不写盘、不提交。

## 契约配置与问题分级

### 目录与类型映射

`TYPE_BY_DIR` 规定目录 → 允许的 `type`：`modules→module`、`concepts→concept`、`learnings→learning`、`decisions→decision`、`patterns→pattern`、`queries→query`。`ROOT_TYPES` 处理根目录特殊文件：`_architecture.md→architecture`、`_index.md→index`、`_patterns.md→pattern`。`learnings/` 与 `decisions/` 自 0.17.49 起已停止产出，但 `cw init` 仍会建目录、其他仓库也有历史残留，所以读取侧继续识别它们。

`REQUIRED_SECTIONS` 仅约束真正不能空的章节：`module` / `architecture` 要求 `Overview` 与 `Key Components`；`concept` / `learning` / `decision` / `pattern` / `query` 要求 `Overview`；`index` 为空。所有类型都需要 `REQUIRED_FIELDS`（`title`、`type`、`source_files`），并且 `tags` 字段必须存在但允许是空列表。

### 分级即闸门行为

`SEVERITY` 的分级不是措辞差异，而是**拒写与降级的分界线**：

| 级别 | 问题类别 | 处置 |
| --- | --- | --- |
| `error` | `empty`、`frontmatter-missing`、`frontmatter-unclosed`、`missing-field`、`type-mismatch`、`bad-source`、`missing-source`、`source-not-evidence`、`empty-body`、`duplicate-frontmatter`、`duplicate-section`、`unclosed-fence`、`dead-link`、`empty-section` | 结构已破坏，落盘即污染 wiki，必须拒写（对应 `action: 'skip'`） |
| `warning` | `missing-section`、`empty-section-optional` | 内容不达标但结构完整，不拒写；使终态降为 `partial` 并阻止基线前移 |

`missing-section` 与 `empty-section` 特意分开：前者是「压根没写这一章」（旧通道常见），后者是「写了标题却空着」（明确的坏文章）。

### 原生引擎通道的固定检查口径

`NATIVE_ARTICLE_OPTS` 是冻结对象，供 `quality-gate` 判「刚渲染出来的页」与 `apply-plan` 判「库里躺着的存量页」共用：

- `requiredSections: []` —— 原生 FSoft 正文的章节名由上游 prompt 决定（`## 1. Purpose`、`## Introduction and Purpose` 等），用 agentic 通道的 `Overview` / `Key Components` 去判只会产出不可修复的 warning（计划硬约束是「不改技术内容」），使闸门退化为噪声；
- `allowEmptySourceFiles: true` —— whole-repository 模式下 `module_tree.json` 就是 `{}`，空 `source_files` 是诚实记录，由上层降级成 `partial` 阻止基线推进，而不是在此拒写；
- `cwd: null`、`readableSources: null`、`fsImpl: null` —— 文件存在性与证据来源由 `output.js` 的 `source-missing` 单独判，避免同一条缺陷翻倍上报。

## `inspectArticle` 主入口与校验流程

`inspectArticle(content, opts = {})` 接收全文与可选选项，返回 `issues[]`（空数组即通过）。选项包括 `cwd`（仓库根）、`articlePath`（wiki 相对路径，用于类型推断与链接基准目录）、`expectedType`、`readableSources`（本次实际读取并提供给模型的文件清单）、`allowedLinks`（允许的链接目标集合，`null` 表示不检查）、`fsImpl`（可带 `exists` / `isDirectory`）、`requiredSections`、`allowEmptySourceFiles`。

```mermaid
flowchart TD
  A["inspectArticle(content, opts)"] --> B{"正文非空？"}
  B -->|否| E1["empty (error) 返回"]
  B -->|是| C["parseFrontmatter：只认文首第一个 --- 块"]
  C --> D{"有闭合 fields？"}
  D -->|否| E2["frontmatter-unclosed / frontmatter-missing 返回"]
  D -->|是| F["必填字段 title / type / source_files / tags"]
  F --> G["type 与目录匹配：TYPE_BY_DIR / ROOT_TYPES / expectedType"]
  G --> H["source_files：格式 + readableSources 子集 + fsImpl.exists/isDirectory"]
  H --> I["正文：empty-body / duplicate-frontmatter / fencesBalanced"]
  I --> J["extractSections：重复章节 / 必需章节 / 空章节"]
  J --> K{"allowedLinks 是数组？"}
  K -->|是| L["collectWikiLinks → 候选路径匹配 allowedLinks"]
  K -->|否| M["返回 issues[]"]
  L --> M
```

关键判据说明：

1. **frontmatter 解析**：`parseFrontmatter` 去掉 BOM，只认文首第一行 `---` 与随后第一个闭合 `---`。`parseYamlLite` 是极小 YAML 子集，支持 `key: value`、行内 `[a, b]` 与 `key:` 后跟 `- item` 列表；`unquote` 对双引号标量优先 `JSON.parse` 以还原转义序列（如 `"C:\\src\\a.py"`），失败时回退切引号以兼容存量 YAML 专有转义；单引号标量把 `''` 还原为 `'`。
2. **来源路径格式**：`isRepoRelativeFile` 要求仓库相对文件路径——拒绝绝对路径、盘符路径、`../` 越界与尾斜杠（目录的显式写法）；**不按扩展名判文件**，因为 `Dockerfile`、`Makefile`、`LICENSE` 都是合法文件名。存在性仅在提供 `fsImpl.exists` 与 `cwd` 时判定，目录判定仅在额外提供 `fsImpl.isDirectory` 时进行。
3. **证据子集**：给出 `readableSources` 时，`source_files` 必须是它的子集，否则报 `source-not-evidence`，防止文章捏造未读过的代码依据。
4. **代码感知的正文扫描**：`extractSections` 与 `hasDuplicateFrontmatter` 都会跳过代码围栏；`stripCode` 把围栏块与行内代码替换为**等长空格**（等长是硬契约，`rewritePageLinks` 依赖原始偏移回替换），`collectWikiLinks` 在 `stripCode` 之后收集 `[[目标]]` 与 `scanPageLinks` 识别的 Markdown 链接，并过滤带协议头的外链。这样文章中讲解 `[[target]]` 语法或演示 frontmatter 示例时不会被误判成死链或重复贴头。
5. **重复 frontmatter**：`hasDuplicateFrontmatter` 在围栏外扫描 `---` 对（间距 ≤ 40 行且中间含 `title:` / `type:` / `source_files:` 字段），用于识别「从第 64 行起又贴了一份 frontmatter 与整段正文」这类污染。
6. **死链判定**：对每个链接目标构造四种候选（原样、追加 `.md`、相对 `articlePath` 目录归一化、前者再追加 `.md`），只要一个命中 `allowedLinks` 即通过。

### 数据流向

```mermaid
flowchart LR
  RAW["引擎渲染产物 / 磁盘存量页"] --> FM["parseFrontmatter → fields + body"]
  FM --> CHK["inspectArticle 逐项校验"]
  CHK --> ISS["issues[]（kind, detail, severity）"]
  ISS --> QG2["quality-gate：error→defect<br/>warning→degradation"]
  QG2 --> DEC["outcome: done / partial / failed<br/>writable + baselineEligible"]
  DEC --> APPLY["applyNativeOutput：normal / normalize / delete-only / idle"]
  APPLY --> REP["healExistingArticles → repairArticle"]
  REP -->|repair| W["并入写集 → cw index → 基线"]
  REP -->|drop| D["并入删除集 → 只删不修"]
```

## 存量文章修复

存量体检发现的问题大多不是内容问题。真机五个仓库的统计中，61 篇被判坏的页里只有 11 篇内容有实质问题，其余是四类纯格式缺陷：缺 frontmatter（20）、前言污染（8）、frontmatter 未闭合（9）、`type` 与目录不符（9）。删掉等于用格式问题销毁内容，留着则让基线永远推不动，因此 `lib\article-repair.js` 提供「先修、修不动才删」的中间层。

### `repairArticle(text, rel)` 决策流程

`rel` 是相对 wiki 根的路径（`modules/foo.md`），用于推断目录对应的 `type` 与标题。返回 `{ action: 'keep' | 'repair' | 'drop', text, reasons }`。

```mermaid
flowchart TD
  S["repairArticle(text, rel)"] --> T0{"原文非空？"}
  T0 -->|否| DROP0["drop：正文为空"]
  T0 -->|是| T1["剥外层 ```markdown 围栏（含未闭合情形）"]
  T1 --> T2{"parseFrontmatter 有 fields？"}
  T2 -->|是| T3["unwrapNestedFm 展开嵌套块<br/>fillFields 补齐必填字段<br/>按目录修正 type"]
  T3 --> T4{"有改动？"}
  T4 -->|是| REP1["repair：assemble(fm, body)"]
  T4 -->|否| KEEP1["keep"]
  T2 -->|否| T5["定位 --- 起点或首个标题<br/>处理代码围栏内的 ---"]
  T5 --> T6{"--- 前有可剥前言且后续 frontmatter 合法？"}
  T6 -->|是| T7["递归 repairArticle(candidate, rel)"]
  T7 --> REP2["repair：剥前言 + 递归结果"]
  T6 -->|否| T8{"stripCode(文首 24 行) 命中 LEAK_MARKERS？"}
  T8 -->|是| DROP1["drop：文首混进模型输出，内容不可救"]
  T8 -->|否| T9{"以 --- 开头且能找到首个标题？"}
  T9 -->|是| T10["补结束标记 --- + fillFields"]
  T10 --> REP3["repair：assemble"]
  T9 -->|否| T11["纯正文：按目录补一份 frontmatter"]
  T11 --> REP4["repair"]
```

四类可修情形与判删口径：

| 情形 | 判定特征 | 修复动作 |
| --- | --- | --- |
| 前言污染 | `---` 或首个标题之前粘了「以下是基于当前源码重写的文章。」或整篇被包进 ` ```markdown ` | 剥掉前言/外层围栏，对剩余内容递归修复；该判定优先于污染判定，避免误删 |
| frontmatter 未闭合 | 首行 `---`（或 `--- frontmatter`），有字段但缺结束标记 | 用 `firstHeadingLine` 定位正文起点，补齐字段与结束 `---` |
| 缺 frontmatter | 手写 `# 标题` 正文 | 按 `dirTypeOf(rel)` 与标题/文件名生成 frontmatter（`title`、`type`、`source_files: []`、`tags: []`） |
| `type` 不符 / 字段缺失 | 有 frontmatter 但 `type` 与目录冲突，或缺必填字段 | 修正 `type` 为目录期望值，补齐缺失字段；已有字段一律不覆盖 |
| 内容污染（判删） | 文首 24 行剥掉代码后命中 `LEAK_MARKERS` | `drop`：模型提示/思考原文泄漏，修开头也改变不了内容描述的是不存在的对话 |

`LEAK_MARKERS` 覆盖中英文模型元话语（`I will now (update|rewrite|create|generate)`、`Here is the ...`、`以下是(基于|更新|重写)`、`TASK AS OF THIS BLOCK`、`压缩对话范围`、`### Compression of Compressed Context`、`The user wants to`、`我注意到你提供`、`你的任务要求` 等）。只检查文首块，正文中引用日志或讲解对话不会被误杀；`stripCode` 保证围栏里的示例文本不参与判定。

`assemble(fmText, body)` 是内部组装函数，统一产出 `---\n<fm>\n---\n\n<body>\n` 的形态，保证修复结果与契约的 `parseFrontmatter` 兼容。

### `repairFences(text)` 围栏就地修复

代码围栏不成对时并不判死：奇偶错误只说明模型多打/少打了一行标记，正文通常完好；判死会导致整页 `skip` → `partial` → `baselineEligible=false` → 下一轮从同一旧基线重算变化集、同一批文件全部重写。修复按强度依次尝试，每步重新校验奇偶：

1. 两个围栏行之间只有空行 → 后者是多余的关闭标记，删除它；
2. 兜底 → 在文末补一行 ` ``` `，必然恢复奇偶且不删任何内容。

两条都改不动时原样返回 `{ changed: false, body, reasons: [] }`。`quality-gate` 在渲染前对 `fencesBalanced(body).balanced === false` 的正文调用它，记录 `repaired` 原因；`applyNativeOutput` 对存量页同样受益于这一修复策略。

## 与落地器和质量门的协作时序

```mermaid
sequenceDiagram
  participant AP as "applyNativeOutput"
  participant QG as "gateNativeOutput / checkRendered"
  participant AC as "inspectArticle"
  participant AR as "repairArticle / repairFences"
  participant CW as "cw index / cw meta update"

  AP->>QG: 采用裁决 report（rendered, writable）
  QG->>AR: 围栏不成对时 repairFences(body)
  AR-->>QG: 修好的 body + reasons
  QG->>AC: checkRendered → inspectArticle(content, NATIVE_ARTICLE_OPTS + allowedLinks)
  AC-->>QG: issues[]（error / warning）
  QG-->>AP: rendered（带 defects）、blockers、outcome、baselineEligible
  AP->>AR: healExistingArticles → repairArticle(text, innerRel)
  AR-->>AP: repairs / drops
  AP->>AP: drops 并入 deleteFiles，决定 roundKind
  AP->>CW: 写盘（含 repairs）→ cw index → 校验索引收录 → meta update
```

`applyNativeOutput` 的四种轮次与本模块的关系：

- `normal`：有变化，正常轮只写 `defects === 0` 的页；`heal.repairs` 与文章同批写入并参与同一次 `cw index`，修好的页不会以「索引里没有它」的形态留在库中；
- `normalize`：无变化但有落地页与当前渲染规则不一致，重写全部页（含坏页），不推进基线；
- `delete-only`：无变化但只剩残留页要清，判 `drop` 的页在此进删除集，一件都不写；
- `idle`：无事可做，短路；可修但未修的页留到下一轮写盘时并进去，以免每次状态查询都跑一次 `cw index` 制造无意义的 wiki 提交。

本轮要删除的页不参与修复：给孤儿页补 frontmatter 只会让它重新成为合法页、从删除集里被摘出去，残骸就永远清不掉。

## 设计不变量与工程权衡

1. **纯函数、无 I/O**：两个模块只依赖 `node:path` 与 `./engine/wiki-links.js` 的 `scanPageLinks`，文件系统能力通过 `fsImpl`、`readableSources`、`allowedLinks` 由调用方注入，便于单测与跨通道复用。
2. **共用一套口径**：`NATIVE_ARTICLE_OPTS` 与 `REQUIRED_SECTIONS` 等常量集中定义，质量门与存量体检不会出现相互矛盾的判定；同时允许调用方通过 `requiredSections` / `allowEmptySourceFiles` 覆盖以适配不同通道。
3. **代码感知优先**：`stripCode` 等长替换、围栏跳过、文首 24 行检测，都是为了区分「文档在讲语法/引用示例」与「文档本身坏了」，避免把解释契约的文章判成违约。
4. **修优于删，但污染必须删**：只有文首模型输出泄漏才判 `drop`；其余格式缺陷一律就地修复，内容与结构分离处理。
5. **不制造批量返工**：围栏修复、未闭合 frontmatter 修复的动机不只是单页质量，而是避免 `partial` 阻断基线推进所引发的整批重复消费。

## 相关文档

- [Contract Validation, Quality Gate, and Proofreading](contract-validation-quality-gate-and-proofreading.md) —— `checkRendered`、`gateNativeOutput`、`proofreadPages` 如何消费本模块的契约判定
- [Wiki Plan Application, Coverage, and Document State legacy cleanup](wiki-plan-application-coverage-and-document-state-legacy-cleanup.md) —— `applyNativeOutput` 与 `healExistingArticles` 的落盘、回滚与轮次决策
- [Engine Execution Orchestration](engine-execution-orchestration.md) —— 引擎调用链与产物生成
- [Extension Host Interface and Job Control](extension-host-interface-and-job-control.md) —— 宿主侧任务入口与进度展示
- 包配置与版本约束见 `package.json`（`@ikliml666/dsh-codewiki` 0.22.1，`node >=24.9.0`，ESM `"type": "module"`）。
