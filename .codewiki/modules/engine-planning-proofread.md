---
title: 语义校对：跨页死链的定点修复
type: module
source_files:
  - lib/engine/proofread.js
  - lib/engine/wiki-links.js
tags: []
generated_by: fsoft-native
fsoft_page: documentation_analysis_and_planning/engine_planning/engine_planning_proofread.md
---
# 语义校对：跨页死链的定点修复

## 简介

`engine_planning_proofread` 是原生引擎（FSoft Python）编译流水线中**唯一会修改文章正文**的一步。它位于「引擎交回 docs 树」与「质量门给出采用裁决」之间：先跑一次质量门拿到死链清单，再把**指向不存在页面**的跨页链接就地改对，然后让正文重新过一遍门。

这一层的立场是整段代码的立论基础，必须先说清楚：

> **它修的是正文，不是判据。** 校对后的正文仍要重新过一遍质量门；改不掉就照旧判 `partial`。绝不在渲染期或终态里豁免缺页/死链。

它只处理一类问题：跨页链接目标不存在。这是模型幻觉里唯一可以「只看本页 + 页名清单」就修对的问题（改成真实页名，或把链接降级成纯文字）。正文事实错误需要读源码，那属于重写文章，不在校对范围内。

模块由两个文件构成：

| 文件 | 角色 |
| --- | --- |
| `lib/engine/proofread.js` | 校对主体：源页挑选、提示词构造、回复解析、写回与护栏 |
| `lib/engine/wiki-links.js` | 跨页链接的**唯一**扫描规则（`scanPageLinks` / `isExternalTarget`），被三处消费方共用 |

## 模块定位与边界

上游引擎写作时，模型会照着旧版聚类的记忆**编造页面名**（真机 `dsh-git-worktree` 里出现 `client_review_console/status_readouts.md`，hindsight 里漏写 `_ui` 后缀的 `settings_and_logs.md`），而模块树里根本没有那些页。质量门如实判 `dead-link`，于是这些仓库每轮都停在「部分完成」——判据没错，是产物真的错。校对层的作用就是把这类**可机械判定、可安全修复**的产物错误在入库前消掉，而不是放宽闸门。

```mermaid
flowchart LR
  A["引擎产出 docs 树"] --> B["质量门 gateNativeOutput"]
  B -->|"defects 里含 dead-link"| C["deadLinkSources 挑出源页"]
  C --> D["proofreadPages 定点改写"]
  D -->|"changed 非空"| E["重新跑质量门"]
  D -->|"无改动 / 全部失败"| E
  E --> F["落地器 applyNativeOutput"]
  B -.->|"无死链"| F
```

边界很明确：

- **不新增判据**：校对用的页名清单（`listPageNames`）与质量门判死链的依据同源，两边必须得出同一结论。
- **不改判据强度**：校对失败、异常、超页数上限，都只记 `notes`，终态继续由质量门决定。
- **不动技术内容**：只允许改链接目标或把链接降级成纯文字，叙述、标题、代码块、表格结构、frontmatter 一律不许动。

## 组件结构

```mermaid
flowchart TD
  subgraph PR["lib/engine/proofread.js"]
    P1["proofreadPages<br/>主编排"]
    P2["deadLinkSources<br/>从门结论挑源页"]
    P3["listPageNames<br/>真实页名清单"]
    P4["buildProofreadPrompt<br/>提示词构造"]
    P5["parseProofreadReply<br/>回复解析"]
    P6["missingLinksOf<br/>本页失效链接"]
    P7["DEFAULT_MAX_PAGES = 6"]
  end
  subgraph WL["lib/engine/wiki-links.js"]
    W1["scanPageLinks"]
    W2["isExternalTarget"]
  end
  subgraph DEP["外部依赖"]
    D1["lib/article-contract.js<br/>stripCode"]
    D2["lib/git-paths.js<br/>toPosix"]
    D3["node:fs / node:path"]
  end
  P1 --> P2
  P1 --> P3
  P1 --> P4
  P1 --> P5
  P1 --> P6
  P6 --> W1
  P6 --> W2
  P6 --> D1
  P1 --> D2
  P1 --> D3
  P6 --> D2
```

### 为什么 `wiki-links.js` 要独立成文件

同一件事（「这段正文里有哪些 `.md` 链接」）原来在 `article-contract.js`、`proofread.js`、`quality-gate.js` 三处各写一个正则，并在演进中分叉：贪婪版 `[^)\s]+\.md` 会把 `x.md.y.md` 整段当目标，惰性版 `[^)\s]+?\.md` 只取第一个 `.md`。判据不一致的直接后果是「门判它是死链、改写器却认不出这条链接」，两边结论对不上。

现在的约定是：目标是**第一个** `.md` 结尾的那一段（惰性），锚点 `#...` 单独捕获，外部协议（`http:`、`mailto:` 等）由调用方按需跳过——它们的判定取决于用途。

```js
const LINK_RE = /\[([^\]\n]*)\]\(([^)\s]+?\.md)(#[^)\s]*)?\)/g
```

`scanPageLinks` 返回 `{ index, whole, label, target, anchor }`。`index` / `whole` 的存在是为了让消费方能在**原文**里原位替换：调用方先用 `stripCode` 剥掉代码块与行内代码，`stripCode` 用等长空格替换，所以偏移与原文一一对应。

## 核心 API

### `proofreadPages({ docsDir, sources, chat, maxPages, signal })`

模块的主入口，签名与返回契约：

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `docsDir` | `string` | 引擎产物目录（校对与页名清单都以它为根） |
| `sources` | `string[]` | 待校对页（docs 内相对路径），通常来自 `deadLinkSources` |
| `chat` | `(prompt, signal) => Promise<string>` | 单轮文本生成；**不是函数时直接返回空结果** |
| `maxPages` | `number` | 默认 `DEFAULT_MAX_PAGES = 6`，每篇一次模型请求 |
| `signal` | `AbortSignal \| null` | 取消信号，每篇开始前检查一次 |

返回：

| 字段 | 含义 |
| --- | --- |
| `checked` | 真正读了正文且确实存在失效链接的页 |
| `changed` | 被写回磁盘的页（`changed` 非空是调用方重跑质量门的唯一依据） |
| `failed` | `{ source, error }`：不可读、或模型调用抛错 |
| `notes` | 人读的过程账（改写几处、剩余几处、为何保留原文） |

`maxPages = 6` 的依据写在源码注释里：真机上「一批页同时引用了同一个被合并掉的模块」的形态，6 篇足够覆盖；再多就变成整轮重跑。

### `deadLinkSources(problems)`

从质量门的 `defects` / `problems` 里挑出「正文链到不存在的页」的源页，返回 POSIX 路径数组（已排序、去重）。

死链在门里有两个来源，必须都认：

```mermaid
flowchart TD
  A["门报出的问题条目"] --> B{"kind === 'dead-link'?"}
  B -->|"是"| D["收下 source"]
  B -->|"否"| C{"kind === 'article-contract'<br/>且 issue === 'dead-link'?"}
  C -->|"是"| D
  C -->|"否"| E["忽略"]
  D --> F["posix 归一 + 去重 + 排序"]
```

- `output.js` 判**引擎原始页之间**的引用 → `kind` 直接是 `dead-link`；
- `article-contract` 判**落地后**的 wiki 页链接 → 在 `gateNativeOutput` 里被统一改名成 `article-contract`，真实类别留在 `issue` 字段。

只认前者会漏掉后者：契约层是唯一检查 `[[...]]` 与落地 slug 的地方，真机上「渲染期把链接降级成纯文字」的那条路径正是靠它兜底。漏掉等于校对永远不接手。

### `listPageNames(docsDir)`

递归列出 docs 内所有 `.md` 页（POSIX 相对路径、已排序），跳过 `temp/` 与隐藏目录——`temp/` 是引擎工作文件目录（依赖图、引用索引、artifact 索引），不是页。这条跳过规则与 `lib/engine/output.js` 的 `listMarkdownPages` 保持一致，否则「校对认为存在的页」与「门认为存在的页」会再次分叉。

### `buildProofreadPrompt({ pageName, pageText, knownPages, missingTargets })`

提示词刻意给足两侧事实：本页原文、真实页名清单、以及门报出的失效目标。只给其中一侧，模型只能靠猜——那正是它当初写错的方式。

提示词的四条要求（与「不动技术内容」的硬约束一一对应）：

1. 只改链接，不改任何叙述、标题、代码块、表格结构、行号锚点文字与 frontmatter；
2. 失效目标的真实页若在清单里（包括后缀差异、父模块前缀差异），改成清单里的相对路径；
3. 清单里找不到对应页时，把该链接降级为纯文字（保留原文措辞，去掉 `[]()` 语法）；
4. 无需改动时原样输出并在末尾单独一行写 `NO_CHANGE`。

输出格式固定为 `<PAGE>…