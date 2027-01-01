---
title: 页面校对与链接完整性
type: module
source_files:
  - lib/engine/proofread.js
  - lib/engine/wiki-links.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_production_workflow/Engine_orchestration_and_quality_control/native_output_validation_and_quality/page_proofreading_and_link_integrity.md
---
# 页面校对与链接完整性

本模块负责原生引擎产物中**跨页死链**的识别、统一扫描与语义校对，由两个文件组成：

- `lib/engine/wiki-links.js`：正文跨页链接的**唯一扫描规则**（`scanPageLinks`、`isExternalTarget`），供质量门、文章契约、渲染期链接重写与校对四处共用。
- `lib/engine/proofread.js`：在质量门判完之后、落盘之前，按质量门报出的死链源页调用一次单轮模型，把指向不存在页面的链接改成真实页名或降级为纯文字（`deadLinkSources`、`listPageNames`、`buildProofreadPrompt`、`parseProofreadReply`、`missingLinksOf`、`proofreadPages`）。

核心立场必须说清楚：**校对修的是正文，不是判据**。它只处理「链接目标不存在」这一种模型幻觉，且改写后的正文必须重新过一遍质量门；改不掉就照旧判 `partial`，绝不在渲染期或终态里豁免缺页与死链。包版本与运行环境见 [package.json](build-packaging-and-configuration.md)（`0.22.1`，Node `>=24.9.0`）。

---

## 1. 为什么需要这一层

原生引擎写作时，模型会照着旧版聚类的记忆**编造页面名**。真机证据：

- `dsh-git-worktree` 中凭空出现的 `client_review_console/status_readouts.md`；
- `hindsight` 中漏写 `_ui` 后缀的 `settings_and_logs.md`；
- `job-mw0mnr7q-4` 中的 `settings-panel/catalog-ui`。

模块树里根本没有这些页，质量门如实判 `dead-link`，于是这些仓库每轮都停在「部分完成」——判据没错，是产物真的错了。

校对的范围被严格限定：**只看本页原文 + 真实页名清单就能修对的问题**。正文事实错误需要读源码，属于重写文章，不在校对范围；死链之外的契约缺陷（frontmatter、围栏、空正文、`source_files` 证据）也不由校对处理，而是由 [engine_result_contract_and_quality_gate.md](engine-result-contract-and-quality-gate.md) 与文章契约负责。

---

## 2. 架构与组件关系

```mermaid
flowchart TD
  E["Python 原生引擎<br/>docs 目录与正文"] --> G["quality-gate.js gateNativeOutput<br/>首轮质量门"]
  G --> D["deadLinkSources<br/>从 defects/problems 挑死链源页"]
  D --> P["proofreadPages<br/>单轮校对编排"]
  L["listPageNames<br/>docs 内真实页清单"] --> P
  B["buildProofreadPrompt<br/>本页原文 + 真实清单 + 失效目标"] --> C["chat 单轮文本生成"]
  P --> B
  C --> R["parseProofreadReply<br/>取 PAGE 段与 NO_CHANGE 标记"]
  R --> M["missingLinksOf<br/>改写前后失效链接比对"]
  M --> W["写回 docs 源文件"]
  W --> G2["quality-gate.js<br/>二次判门"]
  G2 --> A["apply-plan.js applyNativeOutput<br/>渲染期重写链接与落盘"]
  U["wiki-links.js<br/>scanPageLinks / isExternalTarget"] --> G
  U --> M
  U --> H["quality-gate.js rewritePageLinks<br/>与 article-contract.js collectWikiLinks"]
```

分层职责：

| 文件 | 导出 | 职责 | 边界约束 |
| --- | --- | --- | --- |
| `lib/engine/wiki-links.js` | `scanPageLinks`、`isExternalTarget` | 定义正文 `.md` 链接的语法形态与外链判定 | 只管语法，不管语境，调用方先 `stripCode` |
| `lib/engine/proofread.js` | `DEFAULT_MAX_PAGES`、`deadLinkSources`、`listPageNames`、`buildProofreadPrompt`、`parseProofreadReply`、`missingLinksOf`、`proofreadPages` | 从门报出的死链源页出发做受控正文改写 | 每篇一次模型请求，改写后必须严格变好，不改判据 |

---

## 3. 统一链接扫描规则（`lib/engine/wiki-links.js`）

### 3.1 为什么必须共用一份规则

同一件事（「这段正文里有哪些 `.md` 链接」）原来在三处各写一个正则并在演进中分叉：`article-contract.js` 与 `proofread.js` 只捕获目标，`quality-gate.js` 的 `rewritePageLinks` 还要捕获链接文字与锚点以便原位替换。分叉的直接后果是 `[^)\s]+?\.md` 与 `[^)\s]+\.md` 谁对谁错没人说得清：贪婪版会把 `x.md.y.md` 整段当目标，惰性版取第一个 `.md`。判据不一致意味着「门判它是死链、改写器却认不出这条链接」，两边结论对不上。

### 3.2 实现细节

```js
const LINK_RE = /\[([^\]\n]*)\]\(([^)\s]+?\.md)(#[^)\s]*)?\)/g
```

约定：目标是**第一个** `.md` 结尾的那一段（惰性），锚点 `#...` 单独捕获，外部协议由调用方按需跳过。

| 导出 | 行为 |
| --- | --- |
| `scanPageLinks(text)` | 返回 `{index, whole, label, target, anchor}[]`。`index` 与 `whole` 供调用方在**原文**里原位替换——`stripCode` 做等长空白替换，长度不变时偏移一致 |
| `isExternalTarget(target)` | `/^[a-z][a-z0-9+.-]*:/i` 判定 `https:`、`mailto:` 等外部协议，这类不参与页面内解析 |

三处消费方（与各自用途）：

1. `article-contract.js` 的 `collectWikiLinks`：先 `stripCode` 再扫描，跳过代码里的语法示例，同时收集 `[[...]]`，用 `allowedLinks` 判 `dead-link`。
2. `quality-gate.js` 的 `rewritePageLinks`：先 `stripCode` 取偏移，跳过 `isExternalTarget`，查 `pageMap` 后只替换 `](href)` 部分，保留链接文字；未命中且 `dropUnresolved=true` 时降级为纯文字。
3. `proofread.js` 的 `missingLinksOf`：先 `stripCode` 再扫描，跳过 `isExternalTarget`，与本模块的 `[[...]]` 规则共同判定失效目标。

---

## 4. 校对流程（`lib/engine/proofread.js`）

### 4.1 入口与调度约束

`proofreadPages({ docsDir, sources, chat, maxPages = DEFAULT_MAX_PAGES, signal = null })`：

- `DEFAULT_MAX_PAGES = 6`：单轮最多校对 6 篇，每篇一次模型请求。默认值已能覆盖真机上「一批页同时引用同一个被合并掉的模块」的形态，再多就接近整轮重跑。
- `chat` 不是函数，或 `listPageNames(docsDir)` 为空时直接返回空结果 `{checked: [], changed: [], failed: [], notes: []}`。
- `sources` 经 `posix()` 归一、去重、只保留真实存在于 `knownSet` 的页，再截取前 `maxPages` 篇；循环内每次检查 `signal?.aborted` 后提前退出。
- 读文件失败记入 `failed`（`不可读：<code>`），`chat` 异常记入 `failed`（错误文本截断 300 字符），都不会中断其它页。

### 4.2 死链源页的两种来源

`deadLinkSources(problems)` 从质量门的 `defects`/`problems` 里挑出正文链到不存在页面的源页，必须同时认两种形态：

| 来源 | 判据位置 | 问题形态 |
| --- | --- | --- |
| 引擎原始页之间的引用 | `output.js` 的 `validateOutput` → `relativeLinks` | `p.kind === 'dead-link'` |
| 落地后 wiki 页的链接 | `article-contract.js` 的 `inspectArticle` → `collectWikiLinks`，由 `quality-gate.js` 统一改名 | `p.kind === 'article-contract' && p.issue === 'dead-link'` |

只认前者会漏掉后者：契约层是唯一检查 `[[...]]` 与落地 slug 的地方，真机上「渲染期把链接降级成纯文字」的那条路径正是靠它兜底，漏掉等于校对永远不接手。返回的 `source` 经 `toPosix` 归一并排序去重。

### 4.3 真实页名清单

`listPageNames(docsDir)` 递归遍历 `docsDir`，收集所有 `*.md`（大小写不敏感）相对路径并排序：

- 跳过以 `.` 开头的隐藏目录与 `temp` 目录（`temp/` 是引擎工作文件目录，存放依赖图、引用索引等，不是页）；
- 清单交给模型作为**唯一**可选的链接目标来源。

### 4.4 失效目标判定（`missingLinksOf`）

`missingLinksOf(text, source, knownSet)` 用**与质量门同源的页名清单**判定该页所有指向不存在页面的链接目标，返回 POSIX 格式、去重排序的列表：

1. 以 `source` 所在目录为解析基准 `base`，先用 `stripCode` 屏蔽围栏块与行内代码；
2. 对 `scanPageLinks(stripped)` 的每个结果调 `add(m.target, false)`：跳过 `isExternalTarget`，按 `base` 做 `path.posix.normalize`；
3. 对 `[[x]]` / `[[x|文字]]` / `[[x#锚点]]` 用 `/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g` 捕获目标并调 `add(target, true)`，因为是 wiki 词条约定，额外尝试补 `.md`；
4. `add` 中任一候选写法命中 `knownSet` 即视为有效（`core` 与 `core.md` 指的是同一篇）；
5. 解析结果以 `../` 开头（指向 docs 之外）直接忽略；输出统一补 `.md` 后缀。

两种链接形态必须都认：质量门既通过 `output.js` 判 `[文字](x.md)`，又通过 `article-contract.js` 判 `[[x]]`。只认前者会出现哑口——门因 `[[x]]` 判了死链，校对却因 `missingLinksOf` 为空而直接跳过源页，白跑一次门。

### 4.5 提示词与回复解析

`buildProofreadPrompt({ pageName, pageText, knownPages, missingTargets })` 刻意给足两侧事实：本页原文、真实页名清单、以及门报出的失效目标。只给其中一侧，模型只能靠猜，那正是它当初写错的方式。四条要求：

1. 只改链接，不改叙述、标题、代码块、表格结构、行号锚点文字与 frontmatter；
2. 失效目标的真实页若在清单里（包括后缀差异、父模块前缀差异），改成清单里的相对路径；
3. 清单里找不到对应页时，把链接降级为纯文字（保留原文措辞，去掉 `[]()` 语法）；
4. 若没有任何需要改的链接，原样输出内容并在末尾单独一行写 `NO_CHANGE`。

返回格式为 `<PAGE>` + 完整正文（含原有 frontmatter）+ `</PAGE>`，不要解释。`parseProofreadReply(reply)` 用 `/<PAGE>\r?\n?([\s\S]*?)\r?\n?<\/PAGE>/` 取段落，识别末尾独立一行的 `NO_CHANGE`，返回 `{ok, unchanged, text}`。

### 4.6 写回前的两道防线

即便模型返回了解析成功且非 `NO_CHANGE` 的正文，`proofreadPages` 仍做两道校验：

1. **frontmatter 不丢**：原文以 `---\r?\n` 开头而校对结果不是，记 note `${source}：校对结果缺 frontmatter，保留原文` 并跳过。正文一字不动是一般硬约束，但校对本来就要动正文，所以这里只保住 frontmatter。
2. **必须严格变好**：计算 `after = missingLinksOf(parsed.text, source, knownSet)`，若 `after.length >= missing.length`，记 note `${source}：校对后仍有 ${after.length} 处失效链接，保留原文` 并跳过。只有失效链接数真正下降才 `fs.writeFileSync`，并把页名记入 `result.changed`、附上改写与剩余数量说明。

---

## 5. 在编排链中的位置与时序

校对由 `lib/engine/native-run.js` 的 2.6 段驱动，处于「引擎交回 docs 树」之后、「落地器写盘」之前：

```mermaid
sequenceDiagram
  participant R as native-run.js
  participant G as quality-gate.js
  participant P as proofread.js
  participant C as chat / 模型通道
  participant A as apply-plan.js

  R->>G: 首轮 gateNativeOutput(docsDir, repoRoot)
  G-->>R: GateReport(defects, outcome, writable, rendered)
  R->>P: deadLinkSources(report.defects ?? report.problems)
  P-->>R: 死链源页列表
  alt 有死链源页且未取消
    R->>R: progress("proofread", 88, 语义校对)
    R->>P: proofreadPages(docsDir, sources, chat, maxPages, signal)
    P->>C: 逐页发送 buildProofreadPrompt
    C-->>P: <PAGE> 正文 </PAGE> 或 NO_CHANGE
    P-->>R: {checked, changed, failed, notes}
    alt proof.changed 非空
      R->>G: 二次 gateNativeOutput
      G-->>R: 更新后的 GateReport
    end
  end
  R->>A: applyNativeOutput(report, ...)
```

关键接线事实：

- 门是纯读 `docsDir` 的，跑两次没有副作用；先跑一次只为拿到「哪几篇有失效链接」，门没报错就不烧模型预算逐页复查。
- 校对只针对门报出的死链源页，是修死链的一步，不是每轮都要走一遍的例行检查。
- `proofreadPages` 与 `chat` 都可经 `deps` 注入（测试可替换）；校对异常只记 note，不影响本轮终态，由门如实上报死链。
- 进度帧阶段名为 `'proofread'`（88%），该阶段已在 `contract.js` 的 `ENGINE_STAGES` 中登记（`ENGINE_CONTRACT_VERSION = 3`）。0.17.32 曾因漏登记导致 `engineProgress` 抛错被吞、面板「校对」格永不点亮，详见 [engine_result_contract_and_quality_gate.md](engine-result-contract-and-quality-gate.md)。
- `report` 的可变与 `proof.notes`、`proof.failed` 一并进入 `notes`，改写篇数与页名在终态里可见；若校对后仍有死链，`report.outcome` 仍为 `partial`，`baselineEligible` 仍为 `false`，基线不推进。

---

## 6. 与渲染期链接降级的关系

校对与渲染期降级解决的是**不同层面**的同一类事实，必须区分：

| 环节 | 作用对象 | 行为 | 死链事实是否上报 |
| --- | --- | --- | --- |
| `proofread.js` 校对 | `docsDir` 中的引擎原始页 | 用模型按真实页名清单改写正文，或降级为纯文字 | 改写后重跑门，改不掉照旧报 |
| `quality-gate.js` 的 `rewritePageLinks` | 渲染出的 wiki 文章 | 按 `pageMap` 把原始页名改成落地 slug 路径，未命中且 `dropUnresolved=true` 时降级成纯文字 | 是，`output.js` 的 `dead-link` 如实保留 |
| `article-contract.js` 的 `inspectArticle` | 渲染后的文章全文 | 按 `allowedLinks` 检查 `[[...]]` 与 `[文字](x.md)`，报 `dead-link` 错误级契约问题 → `article-contract` defect | 是，并成为 `action='skip'` 的依据 |

`pageMap` 的来源包括映射后的 `source → wikiPath`、入口页、根页别名 `README.md`/`overview.md` → `CodeWiki.md` 以及 `output.js` 的 `pageAliases`。它解决了引擎页名 `agent_runtime.md` 落地为 `agent-runtime.md` 后跨页链接大面积 404 的问题（真机测得 420 条内部链接有 412 条失效）。渲染期降级保证**落进 wiki 的每一条链接都点得开**，而校对保证**引擎原始产物的正文也指向真实页名**；两者都不放宽质量门。落地器随后消费 `report.rendered` 与 `writable`，详见 [native_output_application_and_cleanup.md](native-output-application-and-cleanup.md)。

---

## 7. 端到端数据流

```mermaid
flowchart LR
  A["引擎原始页<br/>编造的页名"] --> B["output.js validateOutput<br/>relativeLinks + plannedPages"]
  A --> C["article-contract.js collectWikiLinks<br/>allowedLinks"]
  B -->|"dead-link"| D["deadLinkSources"]
  C -->|"article-contract + issue=dead-link"| D
  D --> E["proofreadPages<br/>按页名清单校对"]
  E -->|"成功写回 docs"| F["二次 gateNativeOutput"]
  E -->|"NO_CHANGE / 无改善 / 失败"| G["保留原文<br/>死链照旧上报"]
  F --> H["gate outcome / writable<br/>baselineEligible"]
  G --> H
  H --> I["applyNativeOutput<br/>rewritePageLinks + 落盘"]
```

---

## 8. 不变量与排障速查

| 现象 | 根因与检查点 |
| --- | --- |
| 门报了死链但校对没接手 | 检查 `deadLinkSources` 是否同时认 `article-contract` + `issue === 'dead-link'`；或 `missingLinksOf` 是否漏扫 `[[x]]` 形态 |
| 校对把正文改坏了 | 检查 `buildProofreadPrompt` 的第 1 条要求与 `proofreadPages` 的 frontmatter 防线、`after.length >= missing.length` 严格改进判据 |
| 校对后仍停在 `partial` | 这是预期行为：校对只修正文，不放宽判据。剩余死链由 `gateNativeOutput` 如实记为 `defect`，`baselineEligible = false` |
| 链接扫描结论与门/改写器不一致 | 三处必须共用 `wiki-links.js` 的 `scanPageLinks` 与 `isExternalTarget`，且调用方都先经等长 `stripCode` |
| 真机上 `x.md.y.md` 被整段当目标 | 使用惰性正则 `[^)\s]+?\.md`（取第一个 `.md`），不要用贪婪版 |
| 面板「校对」格不亮 | 检查 `contract.js` 的 `ENGINE_STAGES` 是否登记 `'proofread'`，以及进度帧消费者是否吞了异常 |
| 每轮重复烧模型预算 | `proofreadPages` 默认 `maxPages = 6`，且只在 `deadLinkSources` 非空时调用；`NO_CHANGE` 标记可省一次 diff |

---

## 9. 与相邻模块的关系

| 模块页面 | 关系 |
| --- | --- |
| [native_output_validation_and_quality.md](native-output-validation-and-quality.md) | 父模块，汇总产物解析、采用门、校对与链接完整性 |
| [engine_result_contract_and_quality_gate.md](engine-result-contract-and-quality-gate.md) | 上游与下游：提供 `dead-link` / `article-contract` 缺陷清单，并消费校对后的正文重新判门；共享 `wiki-links.js` |
| [native_output_application_and_cleanup.md](native-output-application-and-cleanup.md) | 下游：消费经校对与二次判门后的 `GateReport` 执行写盘、索引与回滚 |
| [native_output_application_and_cleanup/native_output_application_and_cleanup_output_parsing.md](native-output-application-and-cleanup-output-parsing.md) | 死链的第一处来源（`validateOutput` / `relativeLinks` / `pageAliases`） |
| [native_output_application_and_cleanup/native_output_application_and_cleanup_cleanup_and_healing.md](native-output-application-and-cleanup-cleanup-and-healing.md) | 写盘前的存量体检与孤儿页清理，与校对同属落到库前的收尾链 |
| [Documentation_state,_change_tracking,_and_job_persistence/Documentation_state,_change_tracking,_and_job_persistence_article_contract_and_repair.md](documentation-state-change-tracking-and-job-persistence-article-contract-and-repair.md) | 提供 `stripCode`、`collectWikiLinks`、`inspectArticle` 等文章契约判据 |
| [engine_execution_and_bridges/engine_execution_client.md](engine-execution-client.md) | 引擎进程与协议结果来源，决定 `docsDir` 与 gate 的输入 |
| [engine_execution_and_bridges/llm_and_openai_bridges.md](llm-and-openai-bridges.md) | 校对使用的单轮 `chat` 模型通道来自同一桥接体系 |
| [Engine_orchestration_and_quality_control.md](engine-orchestration-and-quality-control.md) | 编排层总览，含 `runNativeJob` 的 2.6 校对段与 `ENGINE_STAGES` |
| [Documentation_production_workflow.md](documentation-production-workflow.md) | 流程总览 |
