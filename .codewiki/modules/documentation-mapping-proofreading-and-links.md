---
title: 文档映射、校对与链接
type: module
source_files:
  - lib/engine/mapping.js
  - lib/engine/proofread.js
  - lib/engine/techdocs.js
  - lib/engine/wiki-links.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Production_and_FSoft_Engine_Runtime/FSoft_Engine_JS_Runtime/Documentation_Mapping,_Proofreading,_and_Links.md
---
# 文档映射、校对与链接

本模块位于 FSoft Engine JS 运行时的「产物翻译与产物修复」环节，负责把上游 FSoft 原生 Python 引擎产出的 `docs` 树安全转换为插件可落地的 wiki 写集，并在落地前修复模型编造的跨页死链、回读 TechDocs 站点产物、统一跨页链接扫描规则。

模块由四个文件组成，职责边界清晰：

| 文件 | 核心导出 | 定位 |
| --- | --- | --- |
| `lib/engine/mapping.js` | `mapFsoftOutput`、`findMissingModuleDocs`、`staleDocPages`、`moduleDocRelPath`、`moduleSlug` | 阶段 0：FSoft 产物 → CodeWiki.md / `.codewiki/` 的**唯一格式翻译层** |
| `lib/engine/wiki-links.js` | `scanPageLinks`、`isExternalTarget` | 跨页链接的**统一扫描规则**，供三处消费方共用 |
| `lib/engine/proofread.js` | `proofreadPages`、`deadLinkSources`、`listPageNames`、`missingLinksOf`、`buildProofreadPrompt`、`parseProofreadReply` | 基于质量门缺陷的**死链正文校对**（改正文，不改判据） |
| `lib/engine/techdocs.js` | `captureSite`、`TECHDOCS_DIR` | 把仓库外的 mkdocs 站点回读为统一写集项 |

这里的设计立场贯穿全模块：**不臆造证据、不静默丢弃、不覆盖冲突、不在终态豁免判据**。这些约束直接服务于增量编译的正确性——`source_files` 是增量归属与基线推进的唯一依据，编造它会让未消化的变化被静默基线化。

---

## 一、架构与组件关系

```mermaid
flowchart TB
  subgraph Py["FSoft 原生引擎产物（仓库外临时目录）"]
    P1["overview.md"]
    P2["模块页 {Name}.md"]
    P3["module_tree.json"]
    P4["metadata.json"]
    P5["update_record.json"]
    P6["TechDocs 站点目录（mkdocs.yml + docs/）"]
  end

  subgraph Mod["本模块：Documentation_Mapping,_Proofreading,_and_Links"]
    M["mapping.js<br/>mapFsoftOutput / findMissingModuleDocs / staleDocPages"]
    W["wiki-links.js<br/>scanPageLinks / isExternalTarget"]
    R["proofread.js<br/>proofreadPages / deadLinkSources / missingLinksOf"]
    T["techdocs.js<br/>captureSite"]
  end

  subgraph Gate["质量门与产物校验（兄弟模块）"]
    V["output.js<br/>validateOutput / pageAliases"]
    G["quality-gate.js<br/>gateNativeOutput"]
    C["article-contract.js<br/>stripCode / checkRendered"]
  end

  subgraph Land["落地与编排（兄弟模块）"]
    A["apply-plan.js<br/>applyNativeOutput"]
    N["native-run.js / client.js<br/>engine client 与编排"]
  end

  subgraph Out["仓库内最终结果"]
    O1["CodeWiki.md（入口）"]
    O2[".codewiki/modules/*.md"]
    O3[".codewiki/_meta.yaml"]
    O4[".codewiki/temp/update-record.json"]
    O5[".codewiki/_techdocs/"]
  end

  P1 --> M
  P2 --> M
  P3 --> M
  P4 --> M
  P5 --> M
  P6 --> T

  M -->|"entry / articles / unmapped / meta / updateRecord / warnings"| V
  V -->|"problems（dead-link 等）"| G
  C -->|"stripCode"| W
  W -->|"LINK_RE 扫描结果"| V
  W -->|"LINK_RE 扫描结果"| R
  W -->|"isExternalTarget"| R
  G -->|"defects / problems"| R
  R -->|"校对后的 docs 正文"| G
  G -->|"rendered / report"| A
  T -->|"extraFiles（utf8 文本）"| A
  M -->|"findMissingModuleDocs / staleDocPages 事实"| N

  A --> O1
  A --> O2
  A --> O3
  A --> O4
  A --> O5
```

### 与系统其余模块的分工

- **上游引擎与协议**：[Native_Runtime_Lifecycle_and_Snapshot_State_orchestration.md](native-runtime-lifecycle-and-snapshot-state-orchestration.md) 负责启动原生引擎并管理生命周期，本模块只消费其 `docs` 树与状态文件；协议与结果契约见 [Engine_Entrypoint,_Result_Contract,_and_Output.md](engine-entrypoint-result-contract-and-output.md)。
- **产物校验与质量门**：[Native_Output_Application_and_Quality_Gate_quality_gate.md](native-output-application-and-quality-gate-quality-gate.md) 消费本模块 `mapFsoftOutput` 的写集描述，做逐页渲染、链接重写与契约判定；本模块 `proofread.js` 反过来消费质量门报出的死链清单形成闭环。
- **落地器**：[Native_Output_Application_and_Quality_Gate_apply_plan.md](native-output-application-and-quality-gate-apply-plan.md) 的 `applyNativeOutput` 通过 `extraFiles` 接收 `captureSite` 的站点文件，与文章共用同一次 `pre-image`、回滚、索引与提交。
- **状态与快照**：[Native_Runtime_Lifecycle_and_Snapshot_State_state_and_snapshot.md](native-runtime-lifecycle-and-snapshot-state-state-and-snapshot.md) 提供 `stateDocFiles` / `toRel` 等状态文件口径，`mapping.js` 的 `updateRecord` 搬运与之配套。
- **文章契约层**：[Article_and_Wiki_Document_Pipeline.md](article-and-wiki-document-pipeline.md) 提供 `stripCode` 与渲染契约；`wiki-links.js` 与契约层共享同一套链接语法约定。
- **Python 引擎侧**：[FSoft_Engine_Python_Runtime.md](fsoft-engine-python-runtime.md) 负责生成 `module_tree.json`、`metadata.json` 与 TechDocs 站点；本模块只做边界极窄的格式翻译，不进入引擎内部。

---

## 二、映射层：`lib/engine/mapping.js`

### 2.1 模型边界与映射表

FSoft 原生引擎产出的是一棵 `docs` 树，而插件需要的是仓库内 `.codewiki/` 的五类文章和顶层 `CodeWiki.md` 入口，两者不是同一个模型。`mapping.js` 是迁移中**唯一一处格式翻译**，边界窄到可以完整读一遍：

| FSoft 原生产物 | 插件侧目标 | 说明 |
| --- | --- | --- |
| `overview.md` | `CodeWiki.md`（`WIKI_ENTRY`） | 入口页，不是「文章」；只允许一个 |
| 模块页 `{Name}.md` | `.codewiki/modules/<slug>.md`（`WIKI_MODULES_REL`） | `type=module`，按 `moduleSlug` 命名 |
| `module_tree.json` | 只作 `source_files` 的证据来源，**不落盘** | `.codewiki` 无此类型 |
| `metadata.json` | `.codewiki/_meta.yaml` 的 `last_compiled_commit` / `layout` | 取自 `generation_info` |
| `update_record.json` | `.codewiki/temp/update-record.json`（`WIKI_UPDATE_RECORD_REL`） | 原样搬运，标记 `source: 'incremental'` |
| artifact 页 | `pageKind=artifact` 的模块页 | 明确标记，不冒充业务模块 |
| 父模块页 | `pageKind=parent`（有 children） | 仍为 `type=module` |

常量定义：`WIKI_ENTRY = 'CodeWiki.md'`、`WIKI_DIR = '.codewiki'`、`WIKI_META_REL = '.codewiki/_meta.yaml'`、`WIKI_UPDATE_RECORD_REL = '.codewiki/temp/update-record.json'`、`WIKI_MODULES_REL = '.codewiki/modules'`；布局常量 `LAYOUT_HIERARCHICAL = 'hierarchical'`、`LAYOUT_FLAT = 'flat'`、`OVERVIEW_FILENAME = 'overview.md'`、`OVERVIEW_STEM = 'overview'`。

### 2.2 四条硬规则（迁移安全边界）

1. **不臆造 `source_files`**：只认真实组件→文件证据（`componentFiles` / `module_tree.components`），拿不到就是空数组 + warning，绝不按目录名猜。0.14.0 的闸门正是靠 `source_files` 判定增量归属，编造它会让未消化的变化被静默基线化。
2. **不静默丢弃**：任何没被映射的页都进入 `unmapped`，附可机读的 `reason`，由上层决定 `partial`。
3. **不覆盖**：slug 冲突（如 `A_B` 与 `A-B` 都 → `a-b.md`）时两页都进 `unmapped`，不许后到的赢。
4. **不改技术内容**：这里只搬路径与类型，正文一字不动；FSoft 原始树另存，规范化（链接重写）在引擎侧完成。

### 2.3 `mapFsoftOutput` 入参与出参

纯函数：不读写文件、不 spawn。

**入参**

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `pages` | `string[]` | 引擎产出的页相对路径列表（POSIX，相对 `docs` 根） |
| `moduleTree` | `object` | `module_tree.json` 内容，可为空对象 |
| `componentFiles` | `Record<string,string>` | `{组件id: 仓库相对文件}`，`source_files` 的**唯一证据来源** |
| `metadata` | `object` | `metadata.json` 内容，`generation_info` 提供 `commit_id` / `layout` / `language` |
| `updateRecord` | `object \| null` | 可选，`update_record.json` 内容 |
| `overviewName` | `string` | 可选，默认 `overview.md` |
| `fileExists` | `(rel:string)=>boolean \| null` | 可选；提供时丢弃组件 id 指向已删除文件的路径 |

**出参**（可 JSON 序列化，带 `contractVersion: ENGINE_CONTRACT_VERSION`）

- `entry`：`{ path: 'CodeWiki.md', source }` 或 `null`。
- `articles`：`[{ source, wikiPath, type, pageKind, moduleName, sourceFiles, warnings, attribution? }]`，其中 `attribution` 为 `'attributed'` 或 `'unattributed'`；`pageKind` 为 `'leaf' | 'parent' | 'artifact'`。
- `unmapped`：`[{ source, reason }]`。
- `meta`：`{ lastCompiledCommit, layout, language }`。
- `updateRecord`：`{ path, outcome, pagesWritten, pagesRemoved, source }` 或 `null`。
- `warnings`：全局告警（含模块树存在但未产出对应页的事实）。

### 2.4 关键内部机制

**`moduleSlug(name)`**：模块名 → 惯用 kebab-case 文件名，保留 ASCII 字母数字，其它字符折叠成 `-`，去两端连字符并转小写；与现有文章命名（如 `core-application.md`）一致。无法规范化出 slug 的页进 `unmapped`，原因 `模块名无法规范化为文件名`。

**`indexModuleTree(moduleTree)`**：FSoft 的 `module_tree` 形如 `{name: {path, components, children}}`，顶层键即模块名。索引时记录**完整层级 `modulePath = [...parentChain, name]`**，而非仅名字。这一点至关重要：上游 `doc_layout.module_doc_relpath()` 对 hierarchical 布局取 `path[:-1]` 作目录、`path[-1]` 作文件名；只记名字会让「模块从上层搬到更深一层」看起来像「页已存在」，从而漏掉真实缺页。

**`sourceFilesOf(components, componentFiles, fileExists)`**：
- `componentFiles[key]` 命中则直接采用调用方给的显式映射（不受 `fileExists` 限制，指错由 `validateOutput` 的 `source-missing` 如实报出）。
- 否则若组件 id 含 `::`（形如 `src/a.py::Class.method`），取 `::` 前的文件部分；若提供 `fileExists`，还要检验该文件在仓库中仍存在。
- `module_tree` 是引擎**增量合并**的产物（旧子树留着已删除文件的组件 id），不做存在性过滤会让 `source_files` 带死路径 → 每轮判 `source-missing` → 终态恒 `partial` → 基线永不推进。
- 既无映射也无 `::` 则跳过（不是文件级组件，不猜）。结果经 `normalizeSourceFiles` 统一 POSIX、去 `./`、去重。

**whole-repository 模式**：上游 `documentation_generator.py` 在该模式下让 `module_tree.json` 保持 `{}`，而 agent 仍会写自己的页。此时「页名不在模块树里」不等于孤儿页：`mapFsoftOutput` 将其映射为 `pageKind='leaf'`、`sourceFiles=[]`、`attribution='unattributed'`，并附告警「模块树为空，无法确定该页的归属与 source_files（未臆造，按空处理）」。后续质量门把这类页记为 `empty-module-tree` degradation 与 `no-source-evidence`，**页照写但基线不得推进**。

**重复与冲突处理**：
- `overviewName` 页只允许一个，重复出现时后到的进 `unmapped`（`overview 页重复（入口只能一个）`）。
- 非 `.md` 页进 `unmapped`（`非 markdown 页，不属于文章`）。
- slug 冲突时，两页都进 `unmapped`，先前已放入 `articles` 的那一篇也被回退移除，保证任何一页都不会静默覆盖另一页。

**缺页事实检查**：遍历模块树，对未产出对应 `{name}.md`（含 hierarchical 子目录按 basename 复核）的模块加入 `warnings`；`validateOutput` 会把匹配 `/未产出/` 的告警升级为 `article-missing` problem。`findMissingModuleDocs` 则提供同一事实的结构化版本，返回缺失模块名数组，用于增量轮决议是否需要修复性全量。

### 2.5 布局与陈旧页清理

**`moduleDocRelPath(modulePath, layout)`**：与上游 `doc_layout.module_doc_relpath()` 同口径——`hierarchical`（默认）为 `<父路径...>/<模块名>.md`，`flat` 为 `<模块名>.md`；空路径返回 `overview.md`。`normalizeLayout` 只把精确等于 `flat` 的值视为扁平布局，其余一律按上游默认 `hierarchical` 处理。

**`hasPageForModule(tree, name, pageSet)`**：先看 `moduleDocRelPath` 主路径，再看根部 `${name}.md`；**不接受其它目录下的同名页**——那是模块搬家后的遗留旧页，算缺页才是修复性全量要处理的事。

**`staleDocPages({ pages, moduleTree, overviewName })`**：找出产物目录里不属于当前模块树的页（模块改名、聚类重建后留下的旧页）。`tree.size === 0` 时返回 `[]`（whole-repository 模式没有权威模块名，不能凭名字删页）。修复性全量必须先把它们清掉，否则引擎写完全部新页后，旧页仍被映射成 `unmapped-page`，质量门每轮照旧判 `partial`。**只删仓库外的临时 `docsDir`**，已提交的 wiki 页由落地器按写集处理。

```mermaid
flowchart TD
  S0["mapFsoftOutput 入参"] --> S1["pages 归一 POSIX"]
  S1 --> S2{"page === overviewName?"}
  S2 -->|是| S3{"entry 已占用?"}
  S3 -->|是| U1["unmapped: 入口重复"]
  S3 -->|否| S4["entry = CodeWiki.md"]
  S2 -->|否| S5{"以 .md 结尾?"}
  S5 -->|否| U2["unmapped: 非 markdown"]
  S5 -->|是| S6["stem = basename 去扩展名"]
  S6 --> S7["tree = indexModuleTree(moduleTree)"]
  S7 --> S8{"tree.get(stem) 存在?"}
  S8 -->|"否 且 tree 为空"| S9["unattributed 文章<br/>sourceFiles=[] + warning"]
  S8 -->|"否 且 tree 非空"| U3["unmapped: 页名不在模块树"]
  S8 -->|是| S10["sourceFilesOf 证据提取"]
  S9 --> S11
  S10 --> S11["moduleSlug 规范化"]
  S11 --> S12{"slug 有效?"}
  S12 -->|否| U4["unmapped: 无法规范化"]
  S12 -->|是| S13{"usedSlug 冲突?"}
  S13 -->|是| U5["两页均进 unmapped<br/>回退先前 articles 项"]
  S13 -->|否| S14["articles.push<br/>type=module, pageKind, sourceFiles"]
  S4 --> S15["扫模块树缺页 warnings"]
  S9 --> S15
  S14 --> S15
  S15 --> S16["整理 updateRecord 与 meta"]
  S16 --> S17["返回可序列化写集描述"]
```

---

## 三、链接扫描层：`lib/engine/wiki-links.js`

跨页链接扫描原来在三处各写一个正则并在演进中分叉（`article-contract.js`、`proofread.js`、`quality-gate.js`），直接后果是 `[^)\s]+?\.md` 与 `[^)\s]+\.md` 谁对谁错无法说清：贪婪版会把 `x.md.y.md` 整段当目标，惰性版取第一个 `.md`。判据不一致意味着「质量门判它是死链、改写器却认不出这条链接」。本文件提供唯一规则：

```javascript
const LINK_RE = /\[([^\]\n]*)\]\(([^)\s]+?\.md)(#[^)\s]*)?\)/g
```

- **`scanPageLinks(text)`**：扫出全部 `{ index, whole, label, target, anchor }`。`index` / `whole` 用于在**原文**里原位替换——调用方先经 `stripCode` 得到等长文本（代码块与行内代码按等长空格替换），偏移依然一一对应。本函数只管语法，不管语境；是否忽略代码块由调用方决定。
- **`isExternalTarget(target)`**：`/^[a-z][a-z0-9+.-]*:/i` 判定 `https:`、`mailto:` 等外部协议，这类链接不参与页面内解析。

约定：目标是**第一个** `.md` 结尾的那一段（惰性匹配），锚点 `#...` 单独捕获。

---

## 四、校对层：`lib/engine/proofread.js`

### 4.1 立场与范围

原生引擎写作时，模型会照着旧版聚类的记忆**编造页面名**，而模块树里根本没有那些页；质量门如实判 `dead-link`，于是仓库每轮停在「部分完成」。本层的立场必须说清楚：**它修的是正文，不是判据**。校对后的正文仍要重新过一遍质量门，改不掉就照旧判 `partial`；绝不在渲染期或终态里豁免缺页/死链。

只管一类问题：跨页链接目标不存在。这是模型幻觉中唯一可以「只看本页 + 页名清单」就修对的问题；正文事实错误需要读源码，属于重写文章，不在校对范围。

### 4.2 消费方与流程

```mermaid
sequenceDiagram
  participant Caller as 编排层 native-run.js
  participant Gate as quality-gate.js
  participant D as deadLinkSources
  participant PR as proofreadPages
  participant FS as docsDir 文件系统
  participant Chat as chat(prompt, signal)

  Caller->>Gate: gateNativeOutput(docsDir)
  Gate-->>Caller: defects / problems
  Caller->>D: deadLinkSources(problems)
  D-->>Caller: 去重排序的源页清单
  Caller->>PR: proofreadPages({docsDir, sources, chat, maxPages, signal})
  PR->>FS: listPageNames(docsDir) 递归收集 .md
  FS-->>PR: knownPages（跳过隐藏目录与 temp/）
  loop queue 中每篇（最多 maxPages=6）
    PR->>FS: 读取 source 原文
    PR->>PR: missingLinksOf(text, source, knownSet)
    alt 无失效链接
      PR->>PR: 跳过该页
    else 有失效链接
      PR->>PR: buildProofreadPrompt（原文 + 真实页名清单 + 失效目标）
      PR->>Chat: chat(prompt, signal)
      Chat-->>PR: <PAGE>...</PAGE> 回复
      PR->>PR: parseProofreadReply（取 <PAGE> 段、识别 NO_CHANGE）
      alt 缺 frontmatter 或失效链接未减少
        PR->>PR: 保留原文并记 notes
      else 有效改写
        PR->>FS: writeFileSync(source, parsed.text)
      end
    end
  end
  PR-->>Caller: {checked, changed, failed, notes}
  Caller->>Gate: 重新执行质量门
```

### 4.3 接口说明

- **`deadLinkSources(problems)`**：从质量门的 `defects`/`problems` 中挑出源页。必须认两个来源：
  - `output.js` 判引擎原始页之间的引用 → `kind === 'dead-link'`；
  - 落地后 wiki 页的 `article-contract` 问题被 `quality-gate.js` 统一改名为 `kind === 'article-contract'` 且真实类别留在 `issue === 'dead-link'`。
  只认前者会漏掉后者，而契约层是唯一检查 `[[...]]` 与落地 slug 的地方。

- **`listPageNames(docsDir)`**：递归列出 `docsDir` 内所有 `.md` 路径（POSIX、已排序），跳过以 `.` 开头的隐藏目录和 `temp/`（引擎工作目录，不是页）。这份清单同时用于模型选真实页名与本地判据。

- **`buildProofreadPrompt({ pageName, pageText, knownPages, missingTargets })`**：刻意给足两侧事实——本页原文、真实页名清单、门报出的失效目标；只给一侧，模型只能靠猜（那正是它当初写错的方式）。要求只改链接、不改叙述/标题/代码块/表格/锚点文字/frontmatter；有对应真实页则改成清单里的相对路径，找不到则降级为纯文字（保留措辞、去掉 `[]()`）；无需改动时原样输出并在末尾单独一行写 `NO_CHANGE`。

- **`parseProofreadReply(reply)`**：提取 `<PAGE>...</PAGE>` 段；末尾 `NO_CHANGE` 表示无需改动并被剥离；返回 `{ ok, unchanged, text }`。

- **`proofreadPages({ docsDir, sources, chat, maxPages = DEFAULT_MAX_PAGES, signal })`**：`chat` 是单轮文本生成 `(prompt, signal) => Promise<string>`，每篇一次模型请求；`DEFAULT_MAX_PAGES = 6`，足以覆盖「一批页同时引用同一个被合并掉的模块」的真机形态，再多就变成整轮重跑。返回 `{ checked, changed, failed, notes }`。安全护栏：
  - `signal.aborted` 立即停止；
  - 原文有 frontmatter 而校对结果缺失 → 保留原文并记 note；
  - 校对后失效链接数 `after >= missing.length` → 保留原文并记 note；
  - 仅当确实减少失效链接才 `writeFileSync`。

- **`missingLinksOf(text, source, knownSet)`**：本页正文里指向 docs 内不存在页面的链接目标（POSIX 解析后去重）。与质量门同源，同时认两种形态：`[文字](x.md)`（经 `scanPageLinks`）与 `[[x]]` / `[[x|文字]]`（wiki 索引语法，词条层同样当引用，目标不带 `.md` 时补 `.md` 再判）。先经 `stripCode` 等长剥码、`isExternalTarget` 排除外部协议；任一写法命中已知页即视为有效；解析结果以 `../` 开头的（指向 docs 外源码）不计入。

---

## 五、TechDocs 站点回读：`lib/engine/techdocs.js`

### 5.1 为什么需要回读

上游 PR #155（`a1b9f4a`）生成的 mkdocs 站点由 `codewiki/cli/techdocs_generator.py:406` 用 `Path.write_text` 直接写盘，不经过插件落地器。让它直接往 `.codewiki/` 写等于开出第二条写盘通道：`partial`/`failed` 轮会留下半成品站点，且它与文章不在同一份 `pre-image` 里，回滚也收不走。因此由 `entry.py` 将站点目标目录指到仓库外的临时位置，再由 `captureSite` 读成写集项交给 `apply-plan` 的 `extraFiles`，与文章**共用一次回滚、一个提交**。

`TECHDOCS_DIR = '.codewiki/_techdocs'`。首段以 `_` 开头是因为 `cw index` 会递归 WalkDir 整个 `.codewiki/`，只跳过相对路径以 `_` 开头的项；这样站点的 `.md` 不会进索引，也不会被 `findArticlesMissingFromIndex` 判成「写集里的 `.md` 没被收录」。

站点是**引擎原始产物**的可浏览版本（与 `_native-state/docs` 同源），不是 `.codewiki/modules/` 里那批加工后的模块页——后者过了质量门、链接改成 wiki 小写 slug，不是 mkdocs 站的形态，两者不要指望逐字相同。

### 5.2 `captureSite` 行为

`captureSite({ siteDir, destDir = TECHDOCS_DIR })` 递归收集 `siteDir`（仓库外，含 `mkdocs.yml` 与 `docs/`）下的文件，返回 `{ files, captured, skipped }`：

- `files`：`[{ rel: '<destDir>/<rel>', content }]`，按相对路径排序；`applyNativeOutput` 要求 `extraFiles` 的 `content` 为字符串。
- 只收合法 UTF-8 文本：`readFileSync(..., 'utf8')` 失败或包含替换字符 `U+FFFD`（图片、字体、压缩资源）的文件被跳过并记入 `skipped`，以免把二进制写坏。本插件引擎产物实测不含图片，这条分支仅在上游将来向 `docs` 放素材时命中，届时需另开二进制通道。
- 站点目录不存在时返回空 `files`，并在 `skipped` 中记 `（站点目录不存在）`。

开关：`cordis.patch.yml` 中的 `techdocs` 配置项控制是否导出 Backstage TechDocs 站点到 `.codewiki/_techdocs/`，默认关闭。

---

## 六、端到端数据流

```mermaid
flowchart LR
  A["原生引擎完成<br/>docs 树 + TechDocs 站点"] --> B["mapFsoftOutput<br/>格式翻译"]
  B --> B1["entry / articles / unmapped / meta / updateRecord"]
  B1 --> C["validateOutput + gateNativeOutput<br/>死链、归属、基线裁决"]
  C -->|"存在 dead-link 缺陷"| D["deadLinkSources → proofreadPages<br/>模型校对正文"]
  D -->|"改写后的 docs 正文"| C
  B --> B2["findMissingModuleDocs / staleDocPages<br/>修复性全量事实"]
  B2 --> E["native-run 编排决议"]
  A --> F["captureSite<br/>站点回读为 extraFiles"]
  C --> G["rendered / report"]
  G --> H["applyNativeOutput<br/>pre-image → 写盘 → 裁剪/删除<br/>→ cw index → 基线 → 提交"]
  F -->|"extraFiles"| H
  E --> H
  H --> I["CodeWiki.md + .codewiki/<br/>共用一次回滚与提交"]
```

典型闭环：引擎写出 `client_review_console/status_readouts.md` 这类不存在的页面名 → `validateOutput` 报 `dead-link` → `quality-gate` 转为 `article-contract(issue=dead-link)` 或保留 `dead-link` → `deadLinkSources` 提取源页 → `proofreadPages` 用真实页名清单与失效目标提示模型改写或降级为纯文字 → 重跑质量门 → 若仍有失效链接则如实报 `partial`，绝不豁免。

---

## 七、关键不变量与排障

| 不变量 | 实现位置 | 违反后果 |
| --- | --- | --- |
| `source_files` 只来自真实组件→文件证据 | `sourceFilesOf` | 增量归属错位，未消化变化被静默基线化 |
| 组件 id 推路径需过 `fileExists` | `sourceFilesOf` | 陈旧模块树的死路径导致每轮 `source-missing`、基线永不推进 |
| slug 冲突两页都进 `unmapped` | `mapFsoftOutput` | 静默覆盖丢内容且无法回溯 |
| 未映射页带可机读 `reason` | `mapFsoftOutput` | wiki 少一篇而无人知晓 |
| 校对只改链接、不豁免判据 | `proofreadPages` | 死链被掩盖，终态假绿 |
| 校对结果不得丢 frontmatter、不得减少失效链接失败 | `proofreadPages` | 索引静默跳过该页或白改正文 |
| 链接扫描规则单一来源 | `scanPageLinks` | 门判死链而改写器认不出 |
| 站点只收 UTF-8 文本 | `captureSite` | 二进制被写坏，回滚语义不一致 |
| `_techdocs` 首段为 `_` | `TECHDOCS_DIR` | 站点 `.md` 进索引并触发 `findArticlesMissingFromIndex` |

**常见问题与定位**

- **终态恒 `partial`、`source-missing`**：检查 `componentFiles` 是否覆盖所有组件 id，以及 `fileExists` 是否过滤了 `module_tree` 增量合并遗留的已删文件；`validateOutput` 的 `source-missing` 会给出具体路径。
- **修好缺页却仍 `partial`**：多半是产物目录里还留着旧聚类页，被映射为 `unmapped-page`；用 `staleDocPages` 在修复性全量前清理 `docsDir`。
- **模块搬家后仍判缺页**：`findMissingModuleDocs` 的 `hasPageForModule` 不接受异目录同名页，这是有意设计，需让引擎按完整 `modulePath` 输出页。
- **校对没接手某死链**：确认 `deadLinkSources` 同时识别 `article-contract` + `issue=dead-link`，以及 `missingLinksOf` 是否覆盖 `[[...]]` 语法；注意 `maxPages` 上限 6 与 `signal.aborted`。
- **站点文件缺失**：确认 `techdocs` 配置开启、`entry.py` 指向仓库外临时目录、`siteDir` 存在且文件为合法 UTF-8；`captureSite` 的 `skipped` 会列出跳过原因。

---

## 八、环境与打包依据

- `package.json`：`@ikliml666/dsh-codewiki` v0.22.1，ESM（`type: module`），Node `>=24.9.0`，随包发布 `lib` 与 `cordis.patch.yml`；`files` 列表包含 `lib`，本模块四个文件均在发布范围内。
- `cordis.patch.yml`：插件 id `codewiki`，`nativeEngine: true` 默认走上游 FSoft Python 引擎；`techdocs` 默认关闭，开启后导出到 `.codewiki/_techdocs/`；`nativeEnginePython` 留空则用 `DSH_CODEWIKI_PYTHON` 环境变量或 `python`，不做解释器启发式探测。构建与配置详见 [Build,_Packaging,_and_Configuration.md](build-packaging-and-configuration.md)。
- `tools/fsoft-engine/setup-env.sh`：在插件仓库**之外**建立闭合的 Python venv（按冻结快照 `--no-deps` 安装、`pip check` 验闭合、预下载 tree-sitter grammar、import 冒烟），保证上游引擎产出的 `docs` 树与 TechDocs 站点可复现；详见 [Engine_Probe_and_Analyzer_Verification_Tools.md](engine-probe-and-analyzer-verification-tools.md)。
