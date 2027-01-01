---
title: 文档质量、映射与站点回读引擎
type: module
source_files:
  - lib/engine/mapping.js
  - lib/engine/proofread.js
  - lib/engine/quality-gate.js
  - lib/engine/techdocs.js
  - lib/engine/wiki-links.js
tags: []
generated_by: fsoft-native
fsoft_page: Wiki_generation_and_quality_engine/Engine_documentation_quality_and_mapping.md
---
# 文档质量、映射与站点回读引擎

本模块是 FSoft 原生引擎产物进入仓库 `.codewiki/` 之前的**翻译、校对与采用裁决层**，外加可选的 TechDocs 站点回读。它位于「引擎写出 docs 树」之后、「落地器写盘与提交」之前，负责回答三个问题：这批产物**怎么映射**成 cw 的 wiki 结构、**链接是否自洽**、以及**能不能被采用并推进编译基线**。

模块由 5 个文件构成：

| 文件 | 核心导出 | 职责定位 |
| --- | --- | --- |
| `lib/engine/mapping.js` | `mapFsoftOutput`、`findMissingModuleDocs`、`staleDocPages`、`moduleDocRelPath`、`moduleSlug` | 阶段 0：FSoft 产物 → cw 写集描述的窄格式翻译 |
| `lib/engine/wiki-links.js` | `scanPageLinks`、`isExternalTarget` | 跨页链接的唯一扫描规则，供门、校对、契约层共用 |
| `lib/engine/proofread.js` | `proofreadPages`、`deadLinkSources`、`missingLinksOf`、`buildProofreadPrompt`、`parseProofreadReply` | 针对「正文链到不存在页面」的单轮模型校对 |
| `lib/engine/quality-gate.js` | `gateNativeOutput`、`assessBaseline`、`readCommittedBaseline`、`uncommittedSourceChanges`、`renderArticle`、`rewritePageLinks`、`yamlScalar`、`toContractBlockers`、`toQualityIssues` | 阶段 3：采用门（产物自洽 + 目标格式契约 + 基线可推进性） |
| `lib/engine/techdocs.js` | `captureSite`、`TECHDOCS_DIR` | 把仓库外的 mkdocs 站点回读为落地器的 `extraFiles` 写集项 |

相关配置见 [构建、补丁、清单与环境配置](build-patch-manifest-and-environment-configuration.md)（`package.json`、`cordis.patch.yml` 中的 `techdocs`、`nativeEngine` 等键，`tools/fsoft-engine/setup-env.sh` 的闭合依赖环境）。

---

## 1. 设计立场与硬不变量

原生引擎产出的是一棵 `docs` 树（`overview.md` + 模块页 + `module_tree.json` + `metadata.json` + `update_record.json`），而 cw 要的是仓库内 `.codewiki/` 的五类文章与顶层 `CodeWiki.md` 入口。两边不是同一个模型，本模块刻意把「格式翻译」的边界收窄到可以完整读一遍，并钉死以下不变量：

1. **不臆造 `source_files`**。`source_files` 只能来自真实组件→文件证据（`componentFiles` / `module_tree.components`），拿不到就是空数组 + warning，绝不按目录名猜。0.14.0 之后的增量闸门靠 `source_files` 判定归属，编造它会让未消化的变化被静默基线化。
2. **不静默丢弃**。任何没被映射的页都进 `unmapped`，带可机读原因，由上层决定 `partial`。滑掉的页等于 wiki 少一篇而无人知晓。
3. **不覆盖**。slug 冲突（`A_B` 与 `A-B` 都规范化为 `a-b`）时两页都进 `unmapped`，不许后到的赢。
4. **不改技术内容**。映射只搬路径与类型，正文一字不动；规范化（链接重写、围栏修复、frontmatter 合成）在质量门侧按明确规则完成，且 `fsoft_page` 保留逐字回溯来源。
5. **校对修正文，不修判据**。校对后的正文必须重新过一遍质量门，改不掉仍判 `partial`；绝不在渲染期或终态里豁免缺页/死链。
6. **分类而非放宽**。质量门把问题机读地分成 `defect` / `degradation` / `stale` 三类，改变的是「谁来修、修什么」的定位；终态仍然严格——**只有三类皆空才是 `done`**。

---

## 2. 架构总览

```mermaid
flowchart LR
  subgraph Up["上游产物与证据"]
    DOCS["FSoft docs 树<br/>overview.md 与模块页"]
    JSON["module_tree.json / metadata.json<br/>update_record.json"]
    EV["componentFiles 组件证据"]
    SITE["仓库外 TechDocs 站点目录"]
  end
  subgraph Core["本模块"]
    WL["wiki-links.js<br/>scanPageLinks / isExternalTarget"]
    MAP["mapping.js<br/>mapFsoftOutput / findMissingModuleDocs"]
    PR["proofread.js<br/>proofreadPages"]
    GATE["quality-gate.js<br/>gateNativeOutput / renderArticle / assessBaseline"]
    TD["techdocs.js<br/>captureSite"]
  end
  subgraph Deps["共享基础与下游"]
    OUT["output.js<br/>validateOutput / pageAliases"]
    AC["article-contract.js 与 article-repair.js"]
    CHAT["单轮 chat 文本生成"]
    APPLY["apply-plan.js<br/>applyNativeOutput"]
  end
  DOCS --> OUT
  JSON --> OUT
  EV --> MAP
  JSON --> MAP
  OUT --> MAP
  MAP --> GATE
  OUT --> GATE
  AC --> GATE
  WL --> PR
  WL --> GATE
  WL --> AC
  PR --> CHAT
  PR --> DOCS
  GATE --> APPLY
  SITE --> TD
  TD --> APPLY
```

依赖关系说明：

- 阶段 2 的产物自洽校验（`validateOutput`、`bodyLength`、`pageAliases`）属于 [计划应用与输出选择](engine-plan-application-and-output-selection-output-parsing.md)，本模块直接复用，不重写判定。
- 目标格式契约（`inspectArticle`、`parseFrontmatter`、`stripCode`、`fencesBalanced`、`NATIVE_ARTICLE_OPTS`）与围栏修复（`repairFences`）属于 [文章契约子模块](wiki-article-change-set-and-job-state-helpers-article-contract.md)；POSIX 路径归一 `toPosix` 见 [变更集子模块](wiki-article-change-set-and-job-state-helpers-change-set.md)。
- `ENGINE_CONTRACT_VERSION` 与 `BLOCKER_KINDS` 来自 [结果契约校验](engine-result-contract-validation.md)；`toContractBlockers` 把门的问题映射到 `BLOCKER_KINDS`。
- `gateNativeOutput` 的返回值 `report` 与 `captureSite` 的 `files` 最终交给 [计划应用与输出选择](engine-plan-application-and-output-selection.md) 的 `applyNativeOutput`（`report.rendered` / `extraFiles`）；原生调度与工作区快照见 [执行客户端与进程生命周期](engine-execution-client-and-process-lifecycle.md)。

---

## 3. 阶段 0：FSoft 产物映射（`lib/engine/mapping.js`）

### 3.1 映射词汇表

`mapFsoftOutput` 把 FSoft 的 `docs` 树映射成 cw 的写集描述，常量包括 `WIKI_ENTRY = 'CodeWiki.md'`、`WIKI_DIR = '.codewiki'`、`WIKI_META_REL = '.codewiki/_meta.yaml'`、`WIKI_UPDATE_RECORD_REL = '.codewiki/temp/update-record.json'`、`WIKI_MODULES_REL = '.codewiki/modules'`。

| FSoft 产物 | 映射目标 | 说明 |
| --- | --- | --- |
| `overview.md` | `CodeWiki.md`（`entry`，不是「文章」） | 入口只允许一个，重复出现的后到页进 `unmapped` |
| 模块页 `{Name}.md` | `.codewiki/modules/<slug>.md`（`type=module`） | `moduleSlug` 保留 ASCII 字母数字，其余折叠成 `-` 并转小写 |
| `module_tree.json` | 仅作 `source_files` 的证据来源 | 不落盘，`.codewiki` 无此文章类型 |
| `metadata.json` | `meta.{lastCompiledCommit, layout, language}` | 取 `generation_info` 的 `commit_id` / `layout` / `language` |
| `update_record.json` | `.codewiki/temp/update-record.json` | 原样搬运为 `updateRecord`（`outcome`、`pagesWritten`、`pagesRemoved`、`source: 'incremental'`） |
| artifact 页 | `pageKind='artifact'` 的模块页 | 由节点 `artifact` 标记或名称匹配 `/^artifacts?$/i` 判定，不冒充业务模块 |
| 父模块页 | `pageKind='parent'`（有 `children`） | 仍为 `type=module` |

布局词汇表与上游 `config.py` 对齐：`LAYOUT_HIERARCHICAL`（默认，页落在 `<父模块路径>/<模块名>.md`）与 `LAYOUT_FLAT`（页都落在 `docs` 根部）。`moduleDocRelPath(modulePath, layout)` 与上游 `doc_layout.module_doc_relpath()` 同一口径；`normalizeLayout` 在值不是 `flat` 时一律按 `hierarchical` 处理。

### 3.2 `sourceFilesOf` 的证据边界

`indexModuleTree` 递归展开 FSoft 的 `{name: {path, components, children}}`，记录**完整层级** `modulePath`（含自身），避免「模块从上层搬到更深一层」时被误认为页已存在。`sourceFilesOf(components, componentFiles, fileExists)` 只认两类证据：

1. `componentFiles[cid]` 的显式映射（调用方给的证据，指错时由 `validateOutput` 的 `source-missing` 如实报出）；
2. 组件 id 形如 `src/a.py::Class.method` 时取 `::` 前的文件部分——**前提是**传入了 `fileExists` 且路径存在。

第 2 条的 `fileExists` 过滤针对一个具体的真机事故：`module_tree` 是引擎**增量合并**的产物（旧子树不会被删掉），已删除文件的组件 id 可以长期留在树里；照收会让 `source_files` 带死路径，每轮判 `source-missing`、终态恒 `partial`、基线永不推进。无 `::` 且无映射的组件直接跳过（不猜）。结果最后过 `normalizeSourceFiles` 做 POSIX 化、去 `./` 与去重。

### 3.3 映射流程与冲突处理

```mermaid
flowchart TD
  A["pages 列表（POSIX 化）"] --> B{"是否 overviewName"}
  B -->|是| C{"entry 已有?"}
  C -->|是| U["unmapped：入口重复"]
  C -->|否| E["entry = CodeWiki.md"]
  B -->|否| F{"是否 .md 页"}
  F -->|否| U2["unmapped：非 markdown 页"]
  F -->|是| G{"树中按 stem 命中节点"}
  G -->|"无节点且 tree 为空"| H["whole-repository 分支<br/>attribution=unattributed<br/>sourceFiles=空 + warning"]
  G -->|"无节点且 tree 非空"| U3["unmapped：页名不在模块树"]
  G -->|命中| I["moduleSlug 规范化"]
  I -->|"slug 为空"| U4["unmapped：无法规范化"]
  H --> J{"usedSlug 冲突?"}
  I -->|"slug 有效"| J
  J -->|是| U5["两页都进 unmapped<br/>并撤销先到页"]
  J -->|否| K["sourceFilesOf + pageKind 判定<br/>登记 usedSlug 并加入 articles"]
  E --> L["补全 meta / updateRecord / warnings"]
  H --> L
  K --> L
  L --> R["返回带 contractVersion 的可序列化写集描述"]
```

`mapFsoftOutput` 返回的 `articles` 每项包含 `{source, wikiPath, type, pageKind, moduleName, sourceFiles, attribution, warnings}`；`attribution` 为 `attributed` 或 `unattributed`。全局 `warnings` 还记录「模块树含 `{name}` 但未产出 `{name}.md`（该模块文章缺失）」，由 `validateOutput` 升级成 `article-missing` problem。

### 3.4 缺页与残留页：`findMissingModuleDocs` 与 `staleDocPages`

- `hasPageForModule(tree, name, pageSet)` 先按 `moduleDocRelPath(node.modulePath)` 找，再退回根部 `{name}.md`；**不接受其它目录下的同名页**——那是模块搬家后遗留的旧页，算缺页才是修复性全量要处理的事。
- `findMissingModuleDocs({pages, moduleTree, overviewName})` 遍历模块树，跳过 `overview` 入口后返回缺失的模块名列表，供增量轮决议判断是否需要修复性全量。
- `staleDocPages({pages, moduleTree, overviewName})` 返回产物目录里不属于当前模块树的 `.md` 页（模块改名或聚类重建的残骸）。修复性全量必须先把它们清掉，否则新页写完后旧页仍被映射成 `unmapped-page`，质量门每轮继续判 `partial`；`tree.size === 0` 时返回 `[]`（whole-repository 模式没有权威模块名，不能凭名字删页）。只删仓库外的 `docsDir`，已提交的 wiki 页由落地器按写集处理。

---

## 4. 统一链接扫描规则（`lib/engine/wiki-links.js`）

`LINK_RE = /\[([^\]\n]*)\]\(([^)\s]+?\.md)(#[^)\s]*)?\)/g` 捕获完整 `[文字](目标.md#锚点)` 形态，约定目标是**第一个**以 `.md` 结尾的那一段（惰性匹配），锚点 `#...` 单独捕获。

| 导出 | 作用 |
| --- | --- |
| `scanPageLinks(text)` | 返回 `{index, whole, label, target, anchor}[]`；`index`/`whole` 供在**原文**中做原位替换（配合 `stripCode` 等长掩码保证偏移一致） |
| `isExternalTarget(target)` | 判断 `^[a-z][a-z0-9+.-]*:` 的外部协议（`https:`、`mailto:` 等），调用方按需跳过 |

```mermaid
flowchart LR
  R["LINK_RE / scanPageLinks<br/>isExternalTarget"]
  R --> A["article-contract.js<br/>collectWikiLinks：契约层死链判定"]
  R --> B["proofread.js<br/>missingLinksOf：找失效目标"]
  R --> C["quality-gate.js<br/>rewritePageLinks：落地路径原位替换"]
```

共用这份规则是为了消除历史上三处正则分叉（`[^)\s]+?\.md` 与 `[^)\s]+\.md` 对 `x.md.y.md` 的解析不同）导致的「门判死链、改写器却认不出」问题。`[[x]]` / `[[x|文字]]` 形式的 wiki 索引语法不在 `LINK_RE` 中，由 `article-contract.js` 与 `proofread.js` 各自按 `\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]` 追加识别，两边判据保持同源。

---

## 5. 死链校对（`lib/engine/proofread.js`）

原生引擎写作时会按旧版聚类记忆**编造页面名**（例如 `client_review_console/status_readouts.md`、漏写 `_ui` 后缀的 `settings_and_logs.md`），而模块树里并无这些页，质量门如实判 `dead-link` 使仓库每轮停在 `partial`。校对层只处理这一类问题——它可以用「本页 + 真实页名清单 + 门报出的失效目标」唯一确定地修对；正文事实错误需要读源码，属于重写文章，不在范围。

### 5.1 输入筛选与提示词

- `deadLinkSources(problems)` 从质量门的问题列表挑出源页，同时认两种来源：`kind === 'dead-link'`（`output.js` 判原始页之间的引用）与 `kind === 'article-contract' && issue === 'dead-link'`（落地后文章被契约层改名后的类别）。只认前者会漏掉契约层兜底的路径。
- `listPageNames(docsDir)` 递归收集 `docsDir` 下的 `.md` 相对 POSIX 路径并排序，跳过隐藏目录与 `temp/`。
- `buildProofreadPrompt({pageName, pageText, knownPages, missingTargets})` 把两侧事实都给模型（真实页清单 + 失效目标 + 原文），要求：只改链接、命中清单则改成相对路径、找不到则降级为纯文字、无需改动则单独一行输出 `NO_CHANGE`，整体包在 `<PAGE>...</PAGE>` 中。
- `parseProofreadReply(reply)` 取 `<PAGE>` 段并识别末尾 `NO_CHANGE`。

### 5.2 校对流程与安全阀

```mermaid
flowchart TD
  S["deadLinkSources(problems)"] --> Q["来源去重 POSIX 化<br/>slice(0, maxPages) 默认 6"]
  Q --> K["listPageNames(docsDir) 建立 knownSet"]
  K --> LOOP["逐页：读原文并调用 missingLinksOf"]
  LOOP -->|"无失效链接"| SKIP["跳过"]
  LOOP -->|"有失效链接"| P["buildProofreadPrompt + chat(prompt, signal)"]
  P --> PARSE["parseProofreadReply"]
  PARSE -->|"NO_CHANGE 或解析失败"| SKIP
  PARSE --> F1{"原文有 frontmatter<br/>但结果缺 frontmatter?"}
  F1 -->|是| NOTE1["保留原文 + note"]
  F1 -->|否| F2{"校对后失效链接数<br/>严格减少?"}
  F2 -->|否| NOTE2["保留原文 + note"]
  F2 -->|是| W["fs.writeFileSync 写回<br/>记录 changed 与 notes"]
```

`missingLinksOf(text, source, knownSet)` 先用 `stripCode` 剥掉代码区，再用 `scanPageLinks` 处理 `[文字](x.md)`、用正则处理 `[[x]]`；`[[x]]` 无后缀时按 `[target, target+'.md']` 两种候选判定，任一命中已知页即视为有效，解析结果以 `../` 开头的外溢目标忽略，其余归一成 `.md` 结尾后去重排序。`DEFAULT_MAX_PAGES = 6` 限制单轮模型请求数。

安全阀保证校对不会把文章改坏：若模型吃掉或改坏 frontmatter、或失效链接数没有**严格减少**，则保留原文并记 note；`signal.aborted` 时立即停止循环，单页读失败或 `chat` 异常进 `failed`。校对写回的是 `docsDir` 中的原始页，后续仍需重新过质量门。

---

## 6. 采用门（`lib/engine/quality-gate.js`）

`gateNativeOutput` 位于「引擎交回 docs 树」与「写进 `.codewiki/` 与 `CodeWiki.md`」之间，把三件事合成一个可机读裁决：`GATE_VERSION = 1`。

### 6.1 三类问题的语义

| 类别 | 含义 | 处置 |
| --- | --- | --- |
| `defect` | 产品缺陷：本次产物自身的问题（缺入口/缺页/空正文/死链/`source_files` 指向不存在的文件/frontmatter 坏/围栏未闭合/产物 commit 不是 HEAD） | 不让算完整成功 |
| `degradation` | 能力降级：产物可用但证据不足（whole-repository 模式 `module_tree` 为空 → 无归属与 `source_files`；有页映射不进 wiki） | 可入库，但**增量归属不可信，不得推进基线** |
| `stale` | wiki 状态陈旧：不是本次产物的错（既有基线落后 HEAD、基线仅在工作区未提交、首次编译无基线） | 如实报告；仅 `baseline-uncommitted` 阻止推进 |

稳定、可机读的类别常量：`GATE_DEFECT_KINDS`（`missing-docs-dir`、`missing-metadata`、`missing-module-tree`、`bad-json`、`entry-missing`、`empty-body`、`article-missing`、`unmapped-page`、`source-missing`、`dead-link`、`article-contract`、`commit-mismatch`、`uncommitted-input`）、`GATE_DEGRADATION_KINDS`（`empty-module-tree`、`no-source-evidence`、`missing-section`、`empty-section-optional`）、`GATE_STALE_KINDS`（`baseline-behind-head`、`baseline-uncommitted`、`baseline-absent`）。`pushDefect` / `pushDegradation` 对未登记类别直接抛错；`output.js` 新增未知问题时统一归 `article-contract` defect，不静默吞掉。

### 6.2 `gateNativeOutput` 六个步骤

```mermaid
flowchart TD
  A["1. validateOutput 产物自洽<br/>复用 output.js"] --> B["问题分流<br/>empty-module-tree → degradation<br/>其余 → defect"]
  B --> C["2. 入口检查<br/>entry-missing / empty-body / fencesBalanced"]
  C --> D["3. 构造 pageMap<br/>renderArticle + checkRendered"]
  D --> E["4. 空 source_files → no-source-evidence<br/>组装 articles 与 rendered"]
  E --> F["5. assessBaseline 基线裁决"]
  F --> G["6. 终态合成<br/>writable / outcome / baselineEligible"]
  G --> H{"entry 可用?"}
  H -->|否| FAIL["outcome = failed"]
  H -->|是| I{"defect / degradation<br/>/ 阻塞 stale 皆空?"}
  I -->|否| PART["outcome = partial<br/>baselineEligible = false"]
  I -->|是| DONE["outcome = done<br/>baselineEligible = true"]
```

**第 1 步**：直接调用 `validateOutput({docsDir, repoRoot, componentFiles, overviewName})`，取 `collected` 与 `mapped`。`empty-module-tree` 从 problem 映射为 `degradation`（页是真的，只是增量归属不可用）；`article-missing`、`unmapped-page` 及所有已登记 `DEFECT_SET` 类别成为 `defect`。

**第 2 步**：入口 `overview.md` 不存在则 `entry = null`；不可读记 `entry-missing`；`bodyLength(entryContent) === 0` 记 `empty-body`；`fencesBalanced` 不闭合记 `article-contract`。

**第 3 步（跨页链接重写）**：`pageMap` 把引擎原始页名映射到落地 wiki 路径，根页统一指向 `CodeWiki.md`，并额外合并：

- 别名 `README.md`、`overview.md` → `CodeWiki.md`（上游把入口叫 `README.md` / `overview.md`）；
- `pageAliases(collected.pages)` 的别名（模块名带扩展名、子模块页加父前缀）合并到 `pageMap`，避免这些链接被原样保留成死链；
- `allowedLinks = [...new Set([...pageMap.values(), WIKI_ENTRY])]` 供契约层校验只读「允许的目标集合」。

`rewritePageLinks(text, pageMap, articleWikiPath, sourcePath, {dropUnresolved})` 是原位替换的关键：

- 链接的**解析基准**是引擎源页所在目录 `sourcePath`（层级布局下正文写 `x_sibling.md` 或 `../parent.md`，落地时拍平到 `.codewiki/modules/`），再退回原样名字以支持 `LAYOUT_FLAT`；
- 用 `stripCode` 掩码只扫描非代码区域，避免改写语法示例；
- 命中的链接只替换 `](href)` 一段，保留 `[文字]` 与 `#锚点`，正文措辞一字不动；
- `dropUnresolved = true` 时把编造的 `.md` 链接降级成纯文字（保留链接文字），而「引擎编造页名」这一事实仍由 `output.js` 的 `dead-link` 如实上报。

**第 4 步（渲染与逐篇检查）**：`renderArticle` 合成 YAML frontmatter（`title`、`type`、`source_files`、`tags: []`、`generated_by: fsoft-native`、`fsoft_page`），结束 `---` 后**不插空行**以保证正文逐字可比。其中 `yamlScalar` 对不安全值用 `JSON.stringify` 加双引号（YAML 1.2 是 JSON 超集），覆盖首尾空格、控制字符、换行、反斜杠、`: `、结尾 `:`、` #`、`#` 开头、`YAML_UNSAFE_HEAD`、`YAML_RESERVED`（`true/false/yes/no/on/off/null/~/''`）与 `YAML_NUMBER`——避免 `cw` 的 `serde_yaml` 把标题里的 `: ` 或 `#` 解析成嵌套映射或注释，导致整篇文章在索引中静默缺失。`titleOf` 从正文 H1 提取标题，提取不到退回 `moduleName` / `source` / `untitled`。

渲染前若 `fencesBalanced(body)` 不闭合，先调用 `repairFences` 修复并记录 `repaired` 原因（不修会导致整页 `action='skip'`、本轮 `partial`、下一轮从同一旧基线重算）。`checkRendered` 复用 `inspectArticle(content, {...NATIVE_ARTICLE_OPTS, cwd, articlePath: article.wikiPath, expectedType: article.type, allowedLinks})`，再补两条原生通道判据：剥掉合成 frontmatter 后用 `bodyLength(pageBody) === 0` 兜住空壳页。`inspectArticle` 的 `error` 级问题转 `article-contract` defect（页 `action='skip'`），`warning` 级转 `degradation`；空 `source_files` 另记 `no-source-evidence`。

`rendered` 收集**全部页**（含 `defects > 0` 的页）的渲染结果，由落地器按轮次决定「正常轮只写 `defects === 0` 的页、规范化轮全写」，使库里带缺陷的旧落地页也能随渲染规则更新而重写。

**第 5 步（基线裁决）**：取 `collected.json.metadata?.generation_info?.commit_id` 作为 `artifactCommit` 交给 `assessBaseline`。

**第 6 步（终态）**：`writable = Boolean(entry && entry.ok)`；`blocking` = 全部 `defects` + 全部 `degradations` + 仅 `baseline-uncommitted` 的 `stale`；`!writable → failed`，`blocking.length → partial`，否则 `done`。`baselineEligible`（及兼容字段 `canAdvanceBaseline`）**仅当 `outcome === 'done'` 为真**——0.16.1 曾允许 `partial` 推进基线以打破死循环，但那把「没消化完」记成了「已消化」，正确解法是让首次编译的空骨架能走成 `done`。

### 6.3 基线裁决与 `isWikiOnly`

基线读取规则强调**只读已提交状态**：`readCommittedBaseline({repoRoot, relPath = WIKI_META_REL})` 通过 `git show HEAD:.codewiki/_meta.yaml` 取基线的 `last_compiled_commit`，`parseMetaCommit` 把 `null` / `~` / 空串归一为 `null`；工作区文件只用于比较 `dirty`。若工作区有、HEAD 没有，则标记 `source: 'worktree-only'`、`ok: false`、`dirty: true`，理由是「把未提交的产物宣布成已消化，下次编译的 base 会指向 git 里不存在的状态」。

`uncommittedSourceChanges({repoRoot})` 用 `git -c core.quotepath=false status --porcelain --untracked-files=all` 列出非 wiki 的未提交改动，过滤 `.codewiki/` 与 `CodeWiki.md`（`WIKI_PATHS`）。`isWikiOnly` 是 `sameSourceTree` 内部的局部判定：`WIKI_PATHS.some((w) => p === w.replace(/\/$/, '') || p.startsWith(w))`，用于判断 `artifactCommit` 与 `headCommit` 之间是否只有 wiki 文件变化（编译期间插件自动提交导致的 HEAD 前进不应算源码不对齐）。

```mermaid
flowchart TD
  A["assessBaseline"] --> B{"requireCommittedInput = false?"}
  B -->|是| OK["ok = true 且 writable = true"]
  B -->|否| C["读 HEAD / readCommittedBaseline"]
  C --> D{"art 与 HEAD 或 consumedInputCommit 相等<br/>或 headSourceEquivalent?"}
  D -->|否| E["defect: commit-mismatch / missing-metadata"]
  D -->|是| F{"工作区有非 wiki 未提交改动?"}
  F -->|"有且 art === consumed"| G["consumedInput = 快照 commit + 路径清单<br/>视为权威吞下变化"]
  F -->|有但不等于快照| H["defect: uncommitted-input"]
  F -->|无| I["干净"]
  E --> J["基线自身 stale 分类"]
  G --> J
  H --> J
  I --> J
  J --> K{"stale 含 baseline-uncommitted?"}
  K -->|是| BL["阻塞：ok = false"]
  K -->|否| L["ok = defects 为空且无阻塞 stale"]
```

`isEmptyBaseline(base)` 识别「空骨架」（`commit` 与 `worktreeCommit` 均为空且来源为 `worktree-only` 或 `git-head`），归为 `baseline-absent` 而非 `baseline-uncommitted`，使首次编译可以推进基线。`consumedInputCommit`（native-run 合成的工作区快照 commit）与 `inputCommit`（编译开始时的 HEAD）让脏工作区下的产物不被误判为 `commit-mismatch` / `uncommitted-input`，但快照 commit 与路径清单仍写入 `baseline.consumedInput`，由上层落 note 保持可追溯。

### 6.4 输出转译：`toContractBlockers` 与 `toQualityIssues`

- `toContractBlockers(report)` 把 `blockers` 映射为 [结果契约](engine-result-contract-validation.md) 的 `BLOCKER_KINDS`，一对一不了的一律归 `quality-gate`，并在 `detail` 前缀保留原始 `[kind/scope]`（如 `entry-missing` → `article-missing`、`unmapped-page` → `unmapped-page`、`baseline-uncommitted` → `baseline-failed`、`missing-docs-dir`/`bad-json` → `engine-error`）。
- `toQualityIssues(report)` 把 `degradations`、`defects` 与仅 `baseline-uncommitted` 的 `stale` 转成 `{name, issue}` 列表喂给 `update-record` 的 `qualityIssues`。之所以必须显式接线，是因为阶段 4 的 `judgeOutcome` 只按「计划内文章写成了没有」判 `done`，会把「可写但 `source_files` 为空」的成功页误判为可推进基线；两条判定路径不能一严一松。基线落后 HEAD 不属于阻塞，不混进去，否则每次增量都落 `partial`。

---

## 7. TechDocs 站点回读（`lib/engine/techdocs.js`）

上游 PR #155 的 `techdocs_generator.py` 用 `Path.write_text` 直接写 mkdocs 站点（绕过落地器），会导致 `partial` / `failed` 轮留下半成品站点，且它不在文章同一份 pre-image 里，回滚收不走。因此 `entry.py` 把目标目录指到仓库外临时位置，由 `captureSite` 读成写集项，再经 `applyNativeOutput` 的 `extraFiles` 与文章共用一次回滚和一个提交（配置项 `techdocs` 见 `cordis.patch.yml`，默认关）。

```mermaid
sequenceDiagram
  participant E as entry.py
  participant T as techdocs.js captureSite
  participant A as apply-plan.js applyNativeOutput
  participant G as git
  E->>E: 生成 mkdocs 站点到仓库外 siteDir
  T->>T: walkFiles(siteDir) 递归排序
  T->>T: 逐文件 readFileSync utf8 并排除含 U+FFFD 的二进制
  T-->>A: files = [{rel: .codewiki/_techdocs/<rel>, content}], captured, skipped
  A->>A: 文章 rendered + extraFiles 并入 items
  A->>A: capturePre 记录 pre-image 供回滚
  A->>A: 写盘并运行 cw index
  A->>G: cw meta update 与自动提交
```

`TECHDOCS_DIR = '.codewiki/_techdocs'`：首段以 `_` 开头，因为 `cw index` 递归遍历 `.codewiki/` 时只跳过相对路径以 `_` 开头的项，这样站点的 `.md` 不会进入索引，也不会被 `findArticlesMissingFromIndex` 判成「写集里的 `.md` 没被收录」。

`captureSite({siteDir, destDir = TECHDOCS_DIR})` 只收 utf8 文本：用 `content.includes('\uFFFD')` 检测非 utf8 字节（图片、字体、压缩资源），跳过的文件记入 `skipped`，避免落地器 `extraFiles` 收到二进制而写坏文件；站点目录不存在时返回空 `files` 与提示。站点是引擎原始产物 `docsDir` 的可浏览版本，**不是** `.codewiki/modules/` 里过质量门、链接改成小写 slug 的加工页，两者不逐字相同。

---

## 8. 端到端组件交互

```mermaid
sequenceDiagram
  participant NR as native-run.js / entry.py
  participant OUT as output.js validateOutput
  participant MAP as mapping.js
  participant PR as proofread.js
  participant WL as wiki-links.js
  participant GATE as quality-gate.js
  participant AC as article-contract.js
  participant TD as techdocs.js
  participant APPLY as apply-plan.js
  NR->>OUT: docs 树 + metadata + module_tree
  OUT->>MAP: buildWritePlan 的 collected 与 mapped
  MAP-->>GATE: articles / entry / unmapped / meta
  OUT-->>GATE: problems / collected / pageAliases
  GATE->>WL: rewritePageLinks 扫描跨页链接
  GATE->>AC: inspectArticle(allowedLinks, NATIVE_ARTICLE_OPTS)
  GATE->>AC: bodyLength / parseFrontmatter / fencesBalanced
  AC-->>GATE: issues
  GATE-->>PR: defects 与 degradations（含 dead-link）
  PR->>WL: missingLinksOf 使用 scanPageLinks
  PR->>PR: chat 校对并写回失效链接较少的页
  PR-->>GATE: 校对后的 docs 树
  GATE->>GATE: 重新 gateNativeOutput + assessBaseline
  GATE-->>APPLY: report{rendered, entry, outcome, baselineEligible}
  opt techdocs 开启
    NR->>TD: 仓库外 siteDir
    TD-->>APPLY: extraFiles
  end
  APPLY->>APPLY: 写盘 + cw index + cw meta update + 自动提交
```

---

## 9. 关键不变量与真机故障模式索引

| 不变量 / 现象 | 保护机制 | 所在文件 |
| --- | --- | --- |
| `source_files` 不可臆造，删文件不能让基线卡死 | `sourceFilesOf` 仅认 `componentFiles` 或经 `fileExists` 校验的 `::` 前路径 | `mapping.js` |
| slug 冲突不许静默覆盖 | `usedSlug` 检测，两页都进 `unmapped` 并撤销先到页 | `mapping.js` |
| 模块搬家不能被当成「页已存在」 | `indexModuleTree` 记录完整 `modulePath`，`hasPageForModule` 只认主路径与根部同名 | `mapping.js` |
| 修复性全量不被旧页 `unmapped-page` 拖成 `partial` | `staleDocPages` 找残留页，`tree.size === 0` 时不动 | `mapping.js` |
| 门判死链与改写器判据分叉 | 共用 `scanPageLinks` / `isExternalTarget`，`proofread.js` 认 `dead-link` 与 `article-contract` 两种来源 | `wiki-links.js`、`proofread.js`、`quality-gate.js` |
| 420 条内部链接 412 条失效 | `rewritePageLinks` 按源目录解析 + `pageMap` 合并别名 + `dropUnresolved` 降级纯文字 | `quality-gate.js` |
| 模型标题里的 `: ` / `#` 使 `serde_yaml` 解析失败、`cw index` 静默漏页 | `yamlScalar` 按需双引号化，frontmatter 后不插空行 | `quality-gate.js` |
| 未提交状态被记成已提交基线 | `readCommittedBaseline` 只读 `git show HEAD:...`，`baseline-uncommitted` 阻塞推进 | `quality-gate.js` |
| 脏工作区产物被误报 `commit-mismatch` / `uncommitted-input` | `consumedInputCommit` + `sameSourceTree`（`isWikiOnly`）与 `baseline.consumedInput` 记账 | `quality-gate.js` |
| `partial` 偷推基线，或空壳页 / 围栏坏页污染库 | `baselineEligible = outcome === 'done'`、`repairFences`、`checkRendered` 剥头后 `bodyLength` | `quality-gate.js` |
| 站点绕过回滚与同一提交 | `captureSite` → `extraFiles` 进入 `applyNativeOutput` 单一事务 | `techdocs.js` |

---

## 10. 与其他模块文档的链接

- [Shared_platform_and_wiki_domain_foundation](shared-platform-and-wiki-domain-foundation.md)：构建、补丁与环境；文章契约；变更集与任务状态。
- [Wiki_generation_and_quality_engine](wiki-generation-and-quality-engine.md)：引擎总览与同级子模块。
  - [引擎编排与执行](engine-orchestration-and-execution.md) → [计划应用与输出选择](engine-plan-application-and-output-selection.md)、[输出解析](engine-plan-application-and-output-selection-output-parsing.md)、[结果契约校验](engine-result-contract-validation.md)、[执行客户端与进程生命周期](engine-execution-client-and-process-lifecycle.md)、[清单、原生状态与工作区快照](engine-manifest-native-state-and-workspace-snapshots.md)。
  - [LLM 与 OpenAI 桥接](engine-llm-and-openai-bridges.md)：校对 `chat` 与原生通道的模型接入。
  - [FSoft 引擎 Python 运行时](fsoft-engine-python-runtime.md)：`entry.py` 与 `techdocs` 站点输出目录的配置来源。
- [Extension_command_and_job_entrypoints](extension-command-and-job-entrypoints.md)：`index.js` 中的 `apply`、`techdocs` 配置与任务入口。
