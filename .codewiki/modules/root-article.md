---
title: root_article 模块：文章契约闸门与存量文章修复
type: module
source_files:
  - lib/article-contract.js
  - lib/article-repair.js
tags: []
generated_by: fsoft-native
fsoft_page: root/root_article.md
---
# root_article 模块：文章契约闸门与存量文章修复

## 简介

`root_article` 模块负责 CodeWiki 文章在“写入前/体检时”的结构合规判定，以及存量文章的修复或判删。它包含两个核心文件：

- `lib/article-contract.js`：纯函数式文章契约。解析 frontmatter、章节、代码围栏、wiki 链接、`source_files`，返回带严重级别的 `issues[]`。
- `lib/article-repair.js`：存量文章修复器。把“格式坏了但内容还在”的历史页修回合规，把混进模型提示/思考原文的污染页判删。

本模块本身不读写文件系统，也不决定落盘；真正的门禁和落盘由 [root_apply_plan 模块](root-apply-plan.md)（质量门与落地器）与 [root_engine_client 模块](root-engine-client.md) 串联。模块版本与发布文件范围见 `package.json`。

## 1. 模块定位与边界

```mermaid
flowchart LR
  A["引擎产物docs与存量wiki"] --> B["root_article 模块"]
  B --> C["契约判定inspectArticle"]
  B --> D["存量修复repairArticle与repairFences"]
  C --> E["质量门quality-gate"]
  D --> F["落地器apply-plan"]
  E --> G["裁决report outcome与writable"]
  F --> H["写盘 索引 基线 提交"]
  C --> I["存量体检auditExistingArticles"]
  I --> F
```

关键边界：

- 契约层只判结构，不碰磁盘：存在性判定通过调用方传入的 `fsImpl` 或 `cwd` 完成，契约函数自身保持可单测。
- 修复层也保持纯函数：`repairArticle(text, rel)` 与 `repairFences(text)` 返回动作与文本，由落地器决定是否写回。
- 严重级别是行为分界：`error` 拒写，`warning` 不拒写但会让终态降级为 `partial` 并阻止基线推进。

## 2. 组件关系

```mermaid
classDiagram
  class ArticleContract {
    +TYPE_BY_DIR
    +ROOT_TYPES
    +REQUIRED_SECTIONS
    +REQUIRED_FIELDS
    +NATIVE_ARTICLE_OPTS
    +SEVERITY
    +parseFrontmatter(content)
    +parseYamlLite(raw)
    +extractSections(body)
    +fencesBalanced(body)
    +collectWikiLinks(body)
    +stripCode(text)
    +hasDuplicateFrontmatter(body)
    +inspectArticle(content, opts)
    +blank(line)
  }
  class ArticleRepair {
    +repairFences(text)
    +repairArticle(text, rel)
    -assemble(fmText, body)
    -fillFields(...)
    -dirTypeOf(rel)
    -looksLikeLeak(text)
  }
  class QualityGate {
    +gateNativeOutput(...)
    +checkRendered(...)
    +renderArticle(...)
  }
  class ApplyPlan {
    +applyNativeOutput(...)
    +auditExistingArticles(...)
    +healExistingArticles(...)
  }
  ArticleRepair --> ArticleContract : parseFrontmatter, stripCode, TYPE_BY_DIR
  QualityGate --> ArticleContract : inspectArticle, parseFrontmatter, NATIVE_ARTICLE_OPTS
  ApplyPlan --> ArticleContract : inspectArticle, parseFrontmatter
  ApplyPlan --> ArticleRepair : repairArticle
```

## 3. 文章契约：`lib/article-contract.js`

### 3.1 核心数据与配置

- `TYPE_BY_DIR`：目录到文章类型的映射。`modules→module`、`concepts→concept`、`learnings→learning`、`decisions→decision`、`patterns→pattern`、`queries→query`。`learnings/decisions` 虽不再新产，但读取侧仍必须认历史残留页。
- `ROOT_TYPES`：根目录下特殊文章的类型。`_architecture.md→architecture`、`_index.md→index`、`_patterns.md→pattern`。
- `REQUIRED_SECTIONS`：按类型的必需章节。`module/architecture` 必须有 `Overview` 和 `Key Components`；其他类型只要求 `Overview`；`index` 无必需章节。
- `REQUIRED_FIELDS`：`title`、`type`、`source_files`。此外 `tags` 被强制要求存在，但允许为空列表。
- `NATIVE_ARTICLE_OPTS`：原生引擎通道（FSoft）的固定检查口径。它关闭技术章节名校验、允许空 `source_files`、关闭文件系统存在性判定，避免用 agentic 通道的 `Overview/Key Components` 去误判原生正文。
- `SEVERITY`：缺陷到严重级别的映射。关键 `error` 包括重复 frontmatter、围栏未闭合、缺字段、坏 source、死链、正文为空、必需章节为空；`warning` 包括缺必需章节与非必需章节为空。

### 3.2 主入口 `inspectArticle(content, opts)`

`inspectArticle` 返回 `issues[]`，空数组表示通过。主要流程：

```mermaid
flowchart TD
  A["inspectArticle(content, opts)"] --> B["空内容检查"]
  B --> C["parseFrontmatter"]
  C -->|无字段| D["frontmatter-missing 或 frontmatter-unclosed"]
  C -->|有字段| E["必填字段检查"]
  E --> F["type 与目录匹配"]
  F --> G["source_files 格式和存在性检查"]
  G --> H["正文检查：空正文 重复头 围栏"]
  H --> I["章节检查：重复 缺失 空章节"]
  I --> J["allowedLinks 死链检查"]
  J --> K["返回 issues"]
```

#### 3.2.1 参数语义

| 参数 | 作用 |
| --- | --- |
| `content` | 文章全文 |
| `cwd` | 仓库根，用于 `fsImpl.exists` 判定 |
| `articlePath` | 文章在 wiki 中的相对路径，用于目录推断类型与链接基准目录 |
| `expectedType` | 调用方期望类型，覆盖目录推断 |
| `readableSources` | 本次实际读取/提供给模型的文件清单，`source_files` 必须是其子集 |
| `allowedLinks` | 允许的 wiki 链接目标集合，`null` 表示不检查 |
| `fsImpl` | 可选文件系统适配，提供 `exists(relPath)`，可提供 `isDirectory(relPath)` |
| `requiredSections` | 覆盖默认章节要求；`[]` 表示只查结构完整 |
| `allowEmptySourceFiles` | 允许 `source_files: []`，用于原生 whole-repository 模式 |

#### 3.2.2 判据细节

- frontmatter 只认文首第一个 `---` 块；缺开头或闭合分别报 `frontmatter-missing` / `frontmatter-unclosed`。
- `parseYamlLite` 支持本仓库用到的极简 YAML：`key: value`、`key:` 后跟 `- item` 列表、`[a, b]` 行内列表。双引号标量优先用 `JSON.parse` 正确还原转义，单引号处理 `''` 转义。
- `source_files` 必须是仓库相对文件路径：拒绝绝对路径、盘符路径、`../`、尾斜杠目录。存在性由调用方提供 `fsImpl` 时判定，目录判定由 `isDirectory` 可选提供。
- `readableSources` 用于防止文章把未读取文件写成证据，违规报 `source-not-evidence`。
- 正文检查剥掉代码后再收集链接和重复 frontmatter，避免文章在讲解链接语法或 frontmatter 契约时被自己的规则误判。
- `extractSections` 只识别围栏外的 `## 标题`；`fencesBalanced` 统计 ` ``` ` / `~~~` 围栏是否成对。
- 死链检查将 `[[target]]` 与 markdown 链接目标与 `allowedLinks` 比较，候选包含原目标、加 `.md`、相对文章目录解析后的路径。

### 3.3 辅助解析函数

| 函数 | 作用 |
| --- | --- |
| `parseFrontmatter(content)` | 返回 `{ fields, body, endLine, closed, raw }`，`endLine` 是结束行号（1-based） |
| `parseYamlLite(raw)` | 极简 YAML 解析，返回字段对象 |
| `extractSections(body)` | 返回 `[{ title, content, line }]` |
| `fencesBalanced(body)` | 返回 `{ balanced, count }` |
| `collectWikiLinks(body)` | 收集 `[[wiki]]` 与非外链 markdown 链接目标 |
| `stripCode(text)` | 把围栏块与行内代码替换成等长空格，保持偏移稳定 |
| `hasDuplicateFrontmatter(body)` | 检测正文里是否又贴了一份 frontmatter |
| `blank(line)` | 返回与输入等长的空格串，供 `stripCode` 等长替换使用 |

## 4. 存量文章修复：`lib/article-repair.js`

### 4.1 目标与判删标准

存量页被契约判坏后，本模块首先尝试修复，而不是直接删除。它处理四类纯格式缺陷：

- 缺 frontmatter；
- 前言污染（如“以下是基于当前源码重写的文章。”或整篇被 ```markdown 围栏包住）；
- frontmatter 未闭合；
- `type` 与目录不匹配。

唯一判删依据是正文开头混进模型输出/提示/思考原文。`LEAK_MARKERS` 只匹配文首块，且先用 `stripCode` 去代码，避免正文中间引用日志时误删整篇。

### 4.2 主入口 `repairArticle(text, rel)`

返回 `{ action: 'keep'|'repair'|'drop', text, reasons }`。

```mermaid
flowchart TD
  A["repairArticle(text, rel)"] --> B["空文本判 drop"]
  B --> C["剥掉外层 markdown 围栏"]
  C --> D["parseFrontmatter"]
  D -->|有 fm| E["展开嵌套 frontmatter 补齐字段 修正 type"]
  D -->|无 fm| F["定位 --- 起点或首个标题"]
  F --> G["可剥前言后重入 repairArticle"]
  G --> H["污染判定 looksLikeLeak"]
  H -->|命中| I["drop：内容不可救"]
  H -->|未命中| J["未闭合 frontmatter：补结束标记并组装"]
  J --> K["纯正文：按目录补 frontmatter"]
  E --> L["assemble 后返回 repair 或 keep"]
```

关键规则：

- 有合法 frontmatter 时：展开嵌套 `frontmatter:` 块、补齐缺失必填字段、按目录修正 `type`；正文不动。
- 无 frontmatter 时：先剥外层 markdown 围栏；若 `---` 在围栏内部，向前找围栏起点，避免修完反而围栏不配对。
- 单句前言优先于污染判定：如果剥掉前言后能得到合法 frontmatter，则递归修复，不因“以下是……”这类可剥话术直接判删。
- `assemble(fmText, body)` 统一输出 `---\n{fm}\n---\n\n{body}\n`。
- 纯正文按一级/二级标题或文件名推 `title`，按目录推 `type`，补 `source_files: []` 与 `tags: []`。

### 4.3 围栏修复 `repairFences(text)`

`repairFences` 只处理代码围栏不成对的正文结构问题：

1. 若两个相邻围栏行之间只有空行，删除后一个多余关闭标记；
2. 否则在文末补一行 ` ``` `，保证不删除任何内容。

它返回 `{ changed, body, reasons }`。质量门在渲染前调用它：围栏奇数只说明模型多打/少打标记，正文本身可能完好；若整页跳过，会导致 `outcome=partial`、`baselineEligible=false`，下一轮从同一旧基线重算变化集，造成重复重写。

## 5. 与其他模块的集成

### 5.1 与质量门的契约判定

质量门 `gateNativeOutput` 使用 `NATIVE_ARTICLE_OPTS` 调用 `inspectArticle`：

- `checkRendered` 在渲染后文章上调用 `inspectArticle`，并额外用剥掉 frontmatter 后的正文判空壳页。
- `renderArticle` 生成 frontmatter，但“正文一字不动”，只做 BOM 剥离与跨页链接重写。
- `error` 级问题进入 `defects`，`warning` 级问题进入 `degradations`。
- 页面 `action` 为 `write` 或 `skip`，`rendered` 仍收集全部页供落地器规范化。

集成细节见 [root_apply_plan 模块](root-apply-plan.md)。

### 5.2 与落地器的存量体检

落地器 `applyNativeOutput` 在轮次判定前执行存量体检：

```mermaid
sequenceDiagram
  participant L as 落地器applyNativeOutput
  participant A as auditExistingArticles
  participant C as inspectArticle
  participant R as repairArticle
  participant P as 写盘与索引
  L->>A: 扫描 .codewiki 下所有 .md
  A->>C: 用 NATIVE_ARTICLE_OPTS 判 error
  C-->>A: issues
  A-->>L: 坏页列表
  L->>R: 对坏页逐篇 repairArticle
  R-->>L: repairs 与 drops
  L->>L: drops 并入 deleteFiles 决定轮次
  L->>P: repairs 并入 items 与文章同批写盘
  P-->>L: 索引 基线 提交结果
```

- `auditExistingArticles` 与质量门共用同一套 `inspectArticle` 口径，避免“门说 defects=0、体检说这篇坏了”的自相矛盾。
- `healExistingArticles` 把修复结果分为 `repairs` 与 `drops`。判删页进入删除集， Repair 页进入本轮写集。
- 本轮要写的页不参与修复，避免把即将被覆盖的页也写进修复集。
- 无变化轮中，若有可修页但无删除页，落地器保持 `idle`，修复留到下一轮写盘时一起做，避免每次状态查询都跑 `cw index` 制造无意义提交。

### 5.3 与 wiki 链接扫描

`collectWikiLinks` 借助 `scanPageLinks` 收集 markdown 链接，同时单独识别 `[[target]]`。`stripCode` 是等长替换，保证链接扫描的偏移语义稳定。链接扫描与重写细节见 [root 模块](root.md) 与 [root_5 模块](root-5.md)。

## 6. 数据流与状态流

```mermaid
flowchart LR
  subgraph 生成阶段
    E["引擎原始文档"] --> Q["quality-gate：renderArticle"]
    Q --> C["root_article.inspectArticle"]
    C --> D["defects 与 degradations"]
    D --> O["report outcome 与 writable"]
  end
  subgraph 落地阶段
    W["wiki 存量页"] --> AU["auditExistingArticles"]
    AU --> C2["root_article.inspectArticle"]
    C2 --> RE["repairArticle 与 repairFences"]
    RE --> RP["repairs 写集与 drops 删除集"]
    RP --> AP["applyNativeOutput"]
    O --> AP
    AP --> FS["写盘 索引 基线 提交"]
  end
```

状态语义：

- `error` → 缺陷 → `action=skip` → 终态 `partial`，基线不推进。
- `warning` → 降级 → 终态 `partial`，基线不推进，但页可写。
- `repair` → 修复后文本进入写集；与文章同批 `cw index`。
- `drop` → 删除集；删除与索引同事务，失败时回滚。
- `keep` → 不动。

## 7. 设计决策与不变量

1. **纯函数可测**：契约与修复均不直接访问文件系统，便于单测与复用。
2. **严重级别即行为**：`error` 与 `warning` 不只是措辞，而是拒写/降级的分界。
3. **代码不是正文**：凡是解释链接语法、frontmatter 示例的代码块，必须先按等长占位剥离，再参与语义扫描。
4. **原生通道与 agentic 通道分离**：原生正文由上游 prompt 决定，不能用本仓库章节名误判。
5. **先修后删**：存量格式坏页优先修复；只有模型提示/思考原文泄漏才判删。
6. **前言可剥不等于内容污染**：可剥前言优先递归修复，避免把“以下是基于当前源码重写的文章。”这类页误删。
7. **修复必须进索引**：修复后的文章与文章同批写盘、`cw index`，避免“正文修好了但索引没有它”。
8. **围栏修复优先于跳过**：成对性异常就地修，避免整页 skip 造成的重复编译。

## 8. 依赖与引用

- [root_apply_plan 模块](root-apply-plan.md)：质量门、落地器、存量体检、基线推进与回滚。
- [root_engine_client 模块](root-engine-client.md)：引擎调用与产物生成流程。
- [root_change_set 模块](root-change-set.md)：变化集采集与增量判定。
- [root 模块](root.md)：仓库级入口与共享组件。
- [root_5 模块](root-5.md)：`wiki-links.js`、`quality-gate.js` 等链接与质量门配套模块。
- `package.json`：模块版本、发布文件范围与 Node 版本要求。

## 9. 使用示例

### 9.1 判一篇新文章

```js
import { inspectArticle } from './lib/article-contract.js'

const issues = inspectArticle(content, {
  cwd: repoRoot,
  articlePath: 'modules/example.md',
  expectedType: 'module',
  readableSources: ['src/example.ts'],
  allowedLinks: ['modules/example.md', 'CodeWiki.md'],
})
// issues.length === 0 表示通过
```

### 9.2 修复存量页

```js
import { repairArticle, repairFences } from './lib/article-repair.js'

const verdict = repairArticle(text, 'modules/example.md')
// verdict.action: 'keep' | 'repair' | 'drop'
// verdict.text 是修复后的文本，交由落地器写回

const fixed = repairFences(body)
// fixed.changed 为 true 时，用 fixed.body 替换正文并重新校验围栏
```
