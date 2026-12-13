---
title: 文章处理：契约闸门与存量修复
type: module
source_files:
  - lib/article-contract.js
  - lib/article-repair.js
tags: []
generated_by: fsoft-native
fsoft_page: documentation_analysis_and_planning/article_processing.md
---
# 文章处理：契约闸门与存量修复

## 简介

`article_processing` 是 CodeWiki 编译流水线中**唯一判定「一篇文章能不能算合格」的地方**，同时也是**唯一能把不合格的文章就地修回合格的地方**。它由两个纯函数模块组成：

| 文件 | 职责 | 核心导出 |
| --- | --- | --- |
| `lib/article-contract.js` | 契约闸门：解析 frontmatter、扫描结构、按文章类型判必需章节、判死链与证据，输出带严重级的 `issues[]` | `inspectArticle`、`parseFrontmatter`、`stripCode`、`NATIVE_ARTICLE_OPTS` |
| `lib/article-repair.js` | 存量修复：把「格式坏了但内容还在」的页修回合规，只有正文本身是模型输出泄漏时才判删 | `repairArticle`、`repairFences` |

两个模块**都不碰文件系统**（`fsImpl` 由调用方注入），因此可以被单元测试逐条钉死；真正的落盘闸门由调用方（`lib/engine/quality-gate.js`、`lib/engine/apply-plan.js`）执行。二者的关系是「判据」与「处方」：契约说哪里不合格，修复按同一套目录/类型规则把可修的部分修好。

本模块属于 `documentation_analysis_and_planning` 的规划与裁决层，与其兄弟模块的分工见 [documentation_analysis_and_planning](documentation-analysis-and-planning.md)。

---

## 在流水线中的位置

```mermaid
flowchart TD
    A["FSoft 引擎产物 docs 树"] --> B["output.js 阶段 2：产物自洽校验"]
    B --> C["quality-gate.js 阶段 3：采用裁决"]
    C -->|"渲染后的新页"| D["article-contract.js：inspectArticle"]
    C -->|"围栏不成对"| E["article-repair.js：repairFences"]
    D --> F["GateReport defects / degradations"]
    E --> F
    F --> G["apply-plan.js 阶段 3：落地器"]
    G -->|"库里存量页体检"| H["article-contract.js：inspectArticle（NATIVE_ARTICLE_OPTS）"]
    H --> I["article-repair.js：repairArticle"]
    I -->|"repair"| J["并入写集，同批 cw index"]
    I -->|"drop"| K["并入删除集，同批删除"]
    G --> L["cw index → 基线 → 自动提交"]
```

关键点：**同一套判据必须同时作用于「刚渲染出来的页」与「库里躺着的存量页」**。`article-contract.js` 里的 `NATIVE_ARTICLE_OPTS` 就是为这件事存在的单一事实来源——否则会出现「门说 `defects=0`、存量体检说这篇坏了」这种自相矛盾同时挂在同一个终态里（历史上两处各写一遍时确实漂过一次）。

---

## 组件关系与依赖

```mermaid
flowchart LR
    subgraph AP["article_processing"]
        AC["lib/article-contract.js"]
        AR["lib/article-repair.js"]
    end
    AR -->|"TYPE_BY_DIR, parseFrontmatter, stripCode"| AC
    AC -->|"scanPageLinks"| WL["lib/engine/wiki-links.js"]
    QG["lib/engine/quality-gate.js"] -->|"inspectArticle, fencesBalanced, stripCode, NATIVE_ARTICLE_OPTS"| AC
    QG -->|"repairFences"| AR
    AP2["lib/engine/apply-plan.js"] -->|"parseFrontmatter, inspectArticle, NATIVE_ARTICLE_OPTS"| AC
    AP2 -->|"repairArticle"| AR
    OUT["lib/engine/output.js"] -->|"stripCode"| AC
    MAP["lib/engine/mapping.js"] -->|"WIKI_DIR, moduleSlug, 目录布局"| AP2
```

依赖是**单向**的：`article-contract.js` 只依赖 `lib/engine/wiki-links.js` 的链接扫描规则；`article-repair.js` 只依赖 `article-contract.js`。没有任何 `lib/engine/*` 反向被这两个文件 import，所以它们可以在没有 git、没有仓库、没有引擎进程的情况下被测试。

链接扫描规则的唯一化（`scanPageLinks`）是刻意设计：此前同一件事（「这段正文里有哪些 `.md` 链接」）在 `article-contract.js`、`proofread.js`、`quality-gate.js` 三处各写一个正则并发生分叉，导致「门判它是死链、改写器却认不出这条链接」。该规则的归属见 [engine_planning](engine-planning.md)。

---

## lib/article-contract.js

### 导出常量

| 常量 | 内容 | 作用 |
| --- | --- | --- |
| `TYPE_BY_DIR` | `modules→module`、`concepts→concept`、`learnings→learning`、`decisions→decision`、`patterns→pattern`、`queries→query` | 目录与 `type` 的对应关系。不匹配会让 `cw index` 的分类错乱。`learnings`/`decisions` 本仓库 0.17.49 起不再产出，但读取侧必须继续认（`cw init` 仍建这两个目录，别的仓库有历史残留） |
| `ROOT_TYPES` | `_architecture.md→architecture`、`_index.md→index`、`_patterns.md→pattern` | 根目录下的特殊文章 |
| `REQUIRED_FIELDS` | `title`、`type`、`source_files` | 必填字段。`tags` 另行单独判「字段存在但允许为空列表」 |
| `REQUIRED_SECTIONS` | `module`/`architecture` 要 `Overview` + `Key Components`；其余类型只要 `Overview`；`index` 无要求 | 避免对 learning/pattern 类文章过度要求 |
| `SEVERITY` | 见下表 | **闸门行为的分界**，不是措辞差异 |
| `NATIVE_ARTICLE_OPTS` | `{ cwd:null, readableSources:null, fsImpl:null, requiredSections:[], allowEmptySourceFiles:true }` | 原生（FSoft）通道的固定检查口径，`quality-gate` 与 `apply-plan` 共用 |

`NATIVE_ARTICLE_OPTS` 三个放宽项各有依据：

- `requiredSections: []` —— 原生正文的章节名由上游 prompt 决定（`## 1. Purpose` 等），用本仓库 agentic 通道的 `Overview`/`Key Components` 去判它，产出的全是**不可修复的 warning**（计划硬约束是「不改技术内容」），闸门退化成噪声。
- `allowEmptySourceFiles: true` —— whole-repository 模式下 `module_tree.json` 就是 `{}`，空 `source_files` 是**诚实记录**；由上层降级成 `partial` 阻止基线推进，而不是在这里拒写。
- `fsImpl: null` —— `source_files` 的存在性由 `output.js` 的 `source-missing` 单独判，这里再判只会把同一条缺陷翻倍上报。

### 问题分级

| kind | severity | 含义 |
| --- | --- | --- |
| `empty` | error | 文章内容为空 |
| `frontmatter-missing` | error | 模型输出缺 frontmatter |
| `frontmatter-unclosed` | error | 有 `---` 开头但缺结束 `---` |
| `missing-field` | error | 缺 `title` / `type` / `source_files`，或缺 `tags` 字段本身 |
| `type-mismatch` | error | `type` 与所在目录不符，或该有的 `type` 根本没写 |
| `bad-source` | error | `source_files` 不是仓库相对文件路径（绝对路径、盘符、`..` 上跳、尾斜杠、或指向目录） |
| `missing-source` | error | `source_files` 指向不存在的文件（需 `fsImpl`） |
| `source-not-evidence` | error | `source_files` 不在本次实际读取的证据清单里 |
| `empty-body` | error | frontmatter 之后没有正文 |
| `duplicate-frontmatter` | error | 正文里又出现一份 frontmatter |
| `duplicate-section` | error | 同一 `## 标题` 出现多次 |
| `unclosed-fence` | error | 代码围栏不成对 |
| `dead-link` | error | 内部链接目标不存在（需 `allowedLinks`） |
| `empty-section` | error | **必需**章节存在但正文为空 |
| `missing-section` | warning | 缺必需章节（旧通道的整包装填产出天然是「一段正文」，硬拒会把存量文章全判死） |
| `empty-section-optional` | warning | 非必需章节存在但为空 |

error 级 = 落盘即污染 wiki，必须拒写；warning 级 = 内容不达标但结构完整，不拒写但会让本轮终态降为 `partial` 并阻止基线前移（「装绿」是不允许的）。`missing-section` 与 `empty-section` 必须分开：「压根没写这一章」与「写了标题却空着」是两种缺陷。

### 解析层

**`parseFrontmatter(content)`** → `{ fields, body, endLine, closed, raw }`

只认文首第一个 `---` 块；剥 BOM；找不到闭合标记时返回 `fields: null`（正是这个行为让「未闭合 frontmatter」在修复层表现为「整篇都没有 frontmatter」）。

**`parseYamlLite(raw)`** → 字段对象

极简 YAML，不引依赖。支持 `key: value`、`key: [a, b]`、`key:` 后跟 `- item` 列表、`#` 注释行。双引号标量优先走 `JSON.parse`（YAML 1.2 是 JSON 超集），失败才回退到「切引号」——存量文章里可能有 YAML 专有转义（`\e`）JSON 不认，不能因此判坏；单引号标量按 YAML 规则把 `''` 还原成一个 `'`。

### 结构扫描层

| 函数 | 语义 | 关键约束 |
| --- | --- | --- |
| `extractSections(body)` | 收集围栏外的 `## 标题` 及其正文与行号 | 围栏内的 `##` 不算章节 |
| `fencesBalanced(body)` | 统计以 ` ``` `/`~~~` 开头的行，偶数即成对 | 返回 `{ balanced, count }` |
| `stripCode(text)` | 把围栏块与行内代码替换成**等长**空格占位 | 等长是硬契约：`rewritePageLinks` 用匹配偏移回原文替换，长度一变就错位 |
| `hasDuplicateFrontmatter(body)` | 围栏外的 `---` 在 40 行内配成对且中间出现 `title:`/`type:`/`source_files:` 即判重复贴头 | 必须跳过围栏：文章里用 ` ```yaml ` 演示 frontmatter 契约是常见写法 |
| `collectWikiLinks(body)` | 先 `stripCode`，再收集 `[[target]]` / `[[target\|alias]]` 与 `scanPageLinks` 的 `.md` 链接，跳过带协议的 URL | 不剥代码就会得到「文档在解释契约、却被契约判违规」的荒谬结论 |

### 主入口：`inspectArticle(content, opts)`

```mermaid
flowchart TD
    S["inspectArticle(content, opts)"] --> T{"内容为空？"}
    T -->|"是"| T1["push empty → 返回"]
    T -->|"否"| U["parseFrontmatter"]
    U --> V{"fields 存在？"}
    V -->|"否"| V1["push frontmatter-unclosed 或 frontmatter-missing → 返回"]
    V -->|"是"| W["必填字段 + tags 存在性"]
    W --> X["type 与目录/期望类型匹配"]
    X --> Y["source_files：格式 → 证据来源 → 存在性与目录"]
    Y --> Z["正文：空正文 / 重复贴头 / 围栏平衡"]
    Z --> AA["章节：重复 / 必需章节缺失或为空 / 可选章节为空"]
    AA --> AB{"allowedLinks 是数组？"}
    AB -->|"是"| AC["死链判定：t / t.md / baseDir 拼接四种候选"]
    AB -->|"否"| AD["跳过链接检查"]
    AC --> AE["返回 issues[]"]
    AD --> AE
```

入参语义：

- `cwd` + `fsImpl.exists/isDirectory` —— 开启 `source_files` 存在性与目录判定；不提供就只做格式判定。
- `articlePath` —— 文章在 wiki 里的相对路径（`modules/x.md`），用于目录推断 `type` 与链接解析基准目录。
- `expectedType` —— 覆盖目录推断。
- `readableSources` —— 本次实际读取/提供给模型的文件清单，`source_files` 必须是它的子集（防止「编造证据」）。
- `allowedLinks` —— 允许的链接目标集合；`null` 表示不检查。

`isRepoRelativeFile` 的一个刻意选择：**不用「有无扩展名」判目录**，只看显式尾斜杠。`Dockerfile` / `Makefile` / `LICENSE` 是合法文件名，按扩展名判会把它们全判成 `bad-source`；不带尾斜杠的目录（`src/util`）在格式上完全合法，只能靠 `fsImpl.isDirectory` 兜住。

### 调用方口径：`renderArticle` 与 `checkRendered`

原生通道的两处调用细节值得注意，因为它们决定了契约能否如预期工作：

- `quality-gate.js` 的 `renderArticle` 合成的 frontmatter **结束标记后不插空行**。`parseFrontmatter` 会把空行算进 `body`，一旦插了空行，「正文一字不动」就变成「正文 = 原文，但前面多一个换行」，而逐字比对是「wiki 里这篇 = 引擎产出的那篇」唯一可验证的形式。frontmatter 紧接正文是合法 markdown，`serde_yaml` 的 `parse_frontmatter` 也按行切。
- 同一处的 `checkRendered` 在契约层之外**另补一条 `empty-body` 判据**：先剥掉我们**自己合成**的 frontmatter，再用 `bodyLength` 算正文长度。原因是 `bodyLength` 只跳过第一个标题行，直接喂全文会把 8 行 frontmatter 当正文，于是 `# Web` 这种只有标题的空壳页 `bodyLength` 反而 ≈ 100；而 `inspectArticle` 的 `empty-body` 判的是 `body.trim()`，H1 在就非空——两条路都会放过空壳页。这是本模块判据的已知盲区，由调用方兜住，改动 `inspectArticle` 时必须同步检查这里。

---

## lib/article-repair.js

### 为什么需要这一层

存量体检只用 `inspectArticle` 判对错时，处置只有两种：留着不管（基线被永久否决）或删掉。真机五个仓库的统计说明两者都不对——61 篇被判坏的页里真正内容有问题的只有 11 篇，其余是四类**纯格式**缺陷：

| 缺陷 | 真机篇数 | 表现 |
| --- | --- | --- |
| 缺 frontmatter | 20 | 手写的 `# 标题` 正文，从没人往里写 YAML 头 |
| 前言污染 | 8 | 正文前粘一句「以下是基于当前源码重写的文章。」或整篇被包进 ` ```markdown ` 围栏 |
| frontmatter 未闭合 | 9 | 有 `title/type/source_files/tags`，只是少了结尾 `---` |
| type 与目录不符 | 9 | `learnings/` 下的页写成 `type: module` |

删掉等于用格式问题销毁内容，留着等于让基线永远推不动。所以**先修，修不动才删**。判删的唯一依据是「正文里混进了模型的思考/提示原文」——那种页描述的是一段不存在的对话，修掉开头也改变不了内容本身是错的。

### `repairFences(text)`

围栏奇数只说明模型多打/少打了一行标记，正文本身是好的。判死的代价远大于缺陷本身：整页 `action='skip'` → 本轮 `outcome=partial` → `baselineEligible=false` → 基线不推进 → 下一轮从同一旧基线重算变化集，同一批文件全部重写。

修复按强度依次尝试，每步重新校验奇偶：

1. 两个围栏行之间只有空行 → 后一个是多余的关闭标记，删它（真机命中的就是这一条）；
2. 否则在全文末尾补一行关闭标记——必然让奇偶重新平衡，且不删任何内容。

返回 `{ changed, body, reasons }`；两步都改不动时原样返回 `changed=false`。

### `repairArticle(text, rel)` 决策树

```mermaid
flowchart TD
    A["repairArticle(text, rel)"] --> B{"原文为空？"}
    B -->|"是"| B1["drop：正文为空"]
    B -->|"否"| C["剥外层 markdown 围栏（闭合走 FENCE_WRAP，未闭合只剥首行）"]
    C --> D{"parseFrontmatter 拿到 fields？"}
    D -->|"是"| E["展开嵌套 frontmatter: 块 → fillFields 补必填字段"]
    E --> F{"type 与目录不符？"}
    F -->|"是"| F1["repair：type 改成目录要求的值"]
    F -->|"否"| F2{"reasons 为空？"}
    F2 -->|"是"| F3["keep：不用动"]
    F2 -->|"否"| F4["repair：assemble 重新拼装"]
    D -->|"否"| G["定位正文起点：第一个 --- 或首个标题，必要时回退到围栏起点"]
    G --> H{"有前言且其后是合法 frontmatter？"}
    H -->|"是"| H1["剥掉前言 → 递归 repairArticle"]
    H -->|"否"| I{"文首 24 行（剥代码后）命中泄漏指纹？"}
    I -->|"是"| I1["drop：内容不可救"]
    I -->|"否"| J{"首行是 frontmatter 起始？"}
    J -->|"是"| J1["按首个标题切分 → fillFields → 补结束 --- → repair"]
    J -->|"否"| K{"目录能推出 type？"}
    K -->|"是"| K1["补一份 frontmatter → repair"]
    K -->|"否"| K2["keep：不认识的目录不猜"]
```

返回值：`{ action: 'keep' | 'repair' | 'drop', text, reasons }`。`rel` 必须传**相对 wiki 根**的路径（`modules/foo.md`），修复器要靠首段目录推 `type`。

### 泄漏指纹（`LEAK_MARKERS`）

只判**文首第一个块**（frontmatter 之前或正文头 24 行，且已 `stripCode`）：正文中间出现 "I will now" 可能是在引用日志，不该据此删整篇。指纹覆盖四类：

- 英文元话语：`I will now update…`、`Here is the updated…`、`Sure,`、`The article has been updated`；
- 中文元话语：`以下是(基于|更新|重写)`、`基于提供的源码`、`我注意到你提供`、`你的任务要求`、`根据你提供的(指令|源码)`；
- 生成器内部标记：`压缩对话范围：m01175–m01238`、`压缩 m\d+`、`m\d{5} – m\d{5}`、`TASK AS OF THIS BLOCK`、`你是 CodeWiki 文章作者`；
- 压缩/思考原文开头：`### Compression of Compressed Context`、`The user wants to`。

最后一类特别关键：这类页没有自己的 frontmatter，中间靠 ` ```markdown ` 围栏夹着一段 frontmatter。如果修复器不把它们判成泄漏，就会「把围栏前的内容当前言剥掉、把围栏内容当正文留下来」，产出一篇看着像文章、实际是别人写给我的施工说明的页——**比直接删更糟**。

### 内部辅助

| 函数 | 作用 |
| --- | --- |
| `assemble(fmText, body)` | 用统一格式重新拼装 `---\n<fm>\n---\n\n<body>\n`，保证修复后的页在行尾/空行上一致 |
| `fillFields(fmText, { rel, body })` | 补缺失的必填字段（`title` 从一级标题或文件名推、`type` 从目录推、`source_files` 与 `tags` 补空列表），**已有字段一律不覆盖** |
| `unwrapNestedFm(fmLines)` | 把 `frontmatter:\n  type: x` 展开成顶层字段（真机见过这种多套一层的写法） |
| `firstHeadingLine(lines)` | 找第一行 `# `/`## ` 标题，用于定位未闭合 frontmatter 的结束位置 |
| `headingOf` / `titleFromRel` | 从正文一级标题或文件名推文章标题 |
| `dirTypeOf(rel)` | 目录 → 文章类型，直接复用 `article-contract.js` 的 `TYPE_BY_DIR` |

`firstHeadingLine` 的判据细节：frontmatter 区里只会有 `key: value`、`- item` 或缩进行，一旦遇到其它非标题正文行就说明 frontmatter 已经结束——这是「未闭合 frontmatter」能被切出来的唯一依据。

---

## 两条消费路径的数据流

```mermaid
sequenceDiagram
    participant ENG as "FSoft 引擎"
    participant OUT as "output.js"
    participant QG as "quality-gate.js"
    participant AC as "article-contract.js"
    participant AR as "article-repair.js"
    participant AP as "apply-plan.js"
    participant CW as "cw CLI"

    ENG->>OUT: docs 树（overview + 模块页 + 四个 JSON）
    OUT->>QG: collected + mapped + problems
    QG->>AR: repairFences(body)（围栏不成对时先修）
    AR-->>QG: {changed, body, reasons}
    QG->>AC: inspectArticle(content, NATIVE_ARTICLE_OPTS + allowedLinks)
    AC-->>QG: issues[]（error → defect，warning → degradation）
    QG-->>AP: GateReport（writable / outcome / rendered / entry）
    AP->>AC: inspectArticle(存量页, NATIVE_ARTICLE_OPTS)
    AC-->>AP: issues[]（只取 error 级）
    AP->>AR: repairArticle(text, innerRel)
    AR-->>AP: keep / repair / drop
    AP->>CW: 写盘（含修复页）→ cw index → cw meta update → 自动提交
```

注意 `quality-gate` 只把**渲染后的新页**交给契约层，`apply-plan` 的存量体检（`auditExistingArticles` → `healExistingArticles`）只把**库里已有的页**交给同一套判据；两者共用 `NATIVE_ARTICLE_OPTS` 就是为了让结论不会互相矛盾。落地器的写集/删除集/回滚语义属于 [engine_planning](engine-planning.md) 的职责，本文档不重复。

一个容易踩的耦合点：`auditExistingArticles` 与 `cw index` 的跳过规则必须逐字一致——判的是相对 `.codewiki/` 的**完整路径前缀**是否以 `_` 开头（`main.rs` 的 `rel_str.starts_with('_')`），而不是每一段。多跳一层会把 `modules/_draft.md` 这类真会被收进索引的页漏掉。

---

## 设计不变量

这些不变量来自真机事故，改动本模块时必须保持：

1. **纯函数，不碰文件系统。** 两个文件都只接受字符串与注入的 `fsImpl`，这是它们能被单测覆盖的前提。
2. **同一判据只有一处定义。** 章节要求、空 `source_files` 口径、链接扫描规则、目录→类型映射都必须是单一来源；历史上「两处各写一遍」已经漂过一次（门说 `defects=0`、存量体检说这篇坏了）。
3. **error 与 warning 的分界是行为分界。** 新增 kind 必须显式登记 `SEVERITY`；`quality-gate` 的 `GATE_DEGRADATION_KINDS` 只认 `missing-section` 与 `empty-section-optional` 两类 warning，其它 warning 会被记成 `missing-section`。
4. **`stripCode` 必须等长。** 它输出的占位长度一变，`rewritePageLinks` 的偏移替换就会错位。
5. **扫描正文语义前必须先剥代码。** 围栏里的 `---`、`title:`、`[[链接]]`、`](x.md)` 是**示例**，不是文档自己的头或引用。漏掉这一步会同时制造「重复贴头」误判与「死链」误判。
6. **修复优先于删除，但泄漏页必须删。** 格式缺陷可修；内容本身是提示回显的页不可修。
7. **不认识的目录不猜。** `repairArticle` 在目录推不出 `type` 时返回 `keep`，不编造 frontmatter。

---

## 维护指引

- **新增文章类型或目录**：只改 `article-contract.js` 的 `TYPE_BY_DIR` / `ROOT_TYPES` / `REQUIRED_SECTIONS`。`article-repair.js` 通过 `dirTypeOf` 自动跟随，无需改。
- **新增缺陷 kind**：在 `SEVERITY` 里登记，并确认 `quality-gate.js` 的 `GATE_DEFECT_KINDS` / `GATE_DEGRADATION_KINDS` 能承接；未登记的 warning 会被降级成 `missing-section`。
- **新增泄漏指纹**：加到 `LEAK_MARKERS`，必须锚定行首（`^`）并带 `m` 标志，且只作用于文首块——放宽成全文匹配会把正常引用判成泄漏。
- **原生通道口径变化**：改 `NATIVE_ARTICLE_OPTS` 一处即可，`quality-gate` 与 `apply-plan` 同时生效。绝不在一侧单独放宽。
- **打包**：两个文件位于 `lib/` 之下，`package.json` 的 `files` 字段已包含 `lib`（并排除 `lib/**/__pycache__`），版本 0.20.6 的 `"type": "module"` 要求它们保持 ESM `import`/`export` 写法。

---

## 相关文档

- [documentation_analysis_and_planning](documentation-analysis-and-planning.md) —— 上层模块总览
- change_tracking —— 变化集与 git 路径处理（决定哪些文章需要重写）
- [engine_planning](engine-planning.md) —— 质量门、映射与落地器（本模块的两大调用方，以及 `scanPageLinks` 的归属）
- [engine_runtime_and_platform_foundation](engine-runtime-and-platform-foundation.md) —— 引擎运行时与产物来源
- [user_interface_and_job_orchestration](user-interface-and-job-orchestration.md) —— 终态、blockers 与进度如何在面板上呈现
- [engine_validation_and_diagnostics](engine-validation-and-diagnostics.md) —— 产物校验与诊断工具