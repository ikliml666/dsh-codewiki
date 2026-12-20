---
title: lib/engine/output.js 产物解析与校验模块
type: module
source_files:
  - lib/engine/output.js
tags: []
generated_by: fsoft-native
fsoft_page: root_3/root_3_output.md
---
# lib/engine/output.js 产物解析与校验模块

## 简介

`root_3_output` 模块对应源码 `lib/engine/output.js`，是 CodeWiki 编译流水线中的**阶段 2：FSoft 产物 → cw 写集的解析、校验与转换**。它位于原生 FSoft 引擎（阶段 1，产出 `docs/` 目录）与落地器/质量门（阶段 3）之间，承担一个刻意收窄的职责：把引擎产出的原始 `docs/` 目录读成结构化事实，委托 `mapping.js` 完成映射，最后把「产物自身是否自洽」判成机器可读的 `problems` 列表。

这个模块本身**不写盘、不抛异常、不修复任何东西**：坏输入一律降级为 `problem` 记录，由上层（质量门）决定缺陷/降级分流与终态裁决。文件头注释把「绝不在这里做的事」写成了迁移安全边界：不重新聚类、不做图 diff、不改写正文、不臆造 `source_files`、不把 problem 静默降级成 warning。

## 核心职责与设计边界

该模块把工作严格限制在三个可独立测试的动作上：

1. **读**：把 `docs/` 目录读成结构化事实（页面清单 + 四个 JSON），坏文件变成 `problem` 而不是异常。
2. **映射**：交给 [`mapping.js`](root-2-mapping.md)（阶段 0 已冻结的四条硬规则），本模块不重复实现任何映射规则。
3. **校验**：把「能不能算成功」判成可机读的 `problems` 列表，上层按 `kind` 分派，而非靠 `message` 文本匹配。

与阶段 3 的分界：**本层只判产物自身是否自洽**（页在不在、正文空不空、链接指向的东西在不在计划内）。frontmatter、锚点、写集冲突这类**目标格式**的闸门由 [`quality-gate.js`](root-5.md) 与 [`apply-plan.js`](root.md) 负责。

## 架构与依赖

### 模块依赖图

```mermaid
flowchart TB
    OUT["lib/engine/output.js<br/>root_3_output"]
    MAP["lib/engine/mapping.js<br/>root_2_mapping"]
    AC["lib/article-contract.js<br/>root"]
    GP["lib/git-paths.js<br/>root_5"]
    GATE["lib/engine/quality-gate.js<br/>root_5"]
    APPLY["lib/engine/apply-plan.js<br/>root"]
    STATE["lib/engine/native-state.js<br/>root_3_native_state"]
    ENGINE["lib/engine/client.js<br/>root"]

    ENGINE -->|"阶段 1 产出 docs/"| OUT
    OUT -->|"mapFsoftOutput / moduleSlug / WIKI_ENTRY"| MAP
    OUT -->|"stripCode"| AC
    OUT -->|"toPosix"| GP
    GATE -->|"validateOutput"| OUT
    GATE -->|"pageAliases"| OUT
    GATE -->|"bodyLength"| OUT
    APPLY -->|"消费 report.rendered"| GATE
    STATE -->|"docs/ 状态文件清单"| GATE
```

### 在系统流水线中的位置

```mermaid
flowchart LR
    A["阶段 1<br/>FSoft 引擎<br/>写出 docs/"] --> B["阶段 2<br/>output.js<br/>解析 + 校验"]
    B --> C["阶段 3<br/>quality-gate.js<br/>渲染 + 契约闸门"]
    C --> D["apply-plan.js<br/>原子写盘 + 索引 + 基线"]
    D --> E[".codewiki/<br/>文章与状态"]
    B -.->|"映射委托"| M["mapping.js"]
    C -.->|"读产物"| B
```

- **上游**：[`client.js`](root.md) 的 `runEngine` 驱动原生引擎，产物落在 `docs/` 目录；[`native-state.js`](root-3-native-state.md) 的 `stateDocFiles` 描述了需要持久化的 `docs/` 状态文件清单。
- **下游**：[`quality-gate.js`](root-5.md) 的 `gateNativeOutput` 直接调用 `validateOutput`、`pageAliases`、`bodyLength`，把 `problems` 分流为 `defects`（阻塞写盘）与 `degradations`（能力降级），最终交给 [`apply-plan.js`](root.md) 的 `applyNativeOutput` 落地。

## 核心 API

### `OUTPUT_PROBLEM_KINDS`（冻结常量）

稳定、可机读的问题类别清单，`Object.freeze` 冻结。`validateOutput` 内部用 `PROBLEM_SET` 校验所有 `push` 的 `kind`，未登记的类别会立刻抛错——防止新增类别时静默漏掉上层映射。

### `collectOutput({ docsDir })`

只读、不抛地把 `docs/` 目录读成结构化事实：

```javascript
{
  docsDir, exists, pages: string[],
  json: { metadata, moduleTree, firstModuleTree, updateRecord },
  problems: object[]
}
```

- 递归收集 `docs/` 下所有 markdown 页（`listMarkdownPages`），**跳过 `temp/` 工作目录与隐藏目录**；hierarchical 布局会把子模块页放进子目录，只扫根目录会漏掉整棵子树。
- 四个 JSON 的读取策略由 `readJsonIfExists` 统一：
  - 必需文件 `metadata.json` / `module_tree.json` 缺失 → 报 `missing-metadata` / `missing-module-tree`；
  - 可选文件 `first_module_tree.json` / `update_record.json`（全量首轮没有 `update_record`）缺失 → 不报；
  - 但**存在却不可解析**永远报 `bad-json`——即使是可选文件，引擎写坏了也不能吞掉。
- BOM 由 `stripBom` 剥离后再 `JSON.parse`。

### `bodyLength(text)`

去掉标题行与空白后剩余的正文字符数，用来判「这页其实只有个标题」。逐行扫描，跳过第一条 `#{1,6} ` 标题行，最后以 `.replace(/\s+/g, '').length` 计数。

### `relativeLinks(text)`

收集页面正文里的相对 markdown 链接目标，跳过外链、锚点与图片 data URI。关键点是先调用 [`article-contract.js`](root.md) 的 `stripCode` 做**等长替换**，把代码块与行内代码中的 markdown 链接语法示例（链接到 `x.md` 的写法）排除——本仓库自己的文章就在讲链接形态，真机 job 曾因此把示例判成死链、整轮从 done 掉成 partial。等长替换保证匹配偏移仍与原文一一对应。

### `buildWritePlan({ docsDir, componentFiles, overviewName, repoRoot })`

建写集计划的入口：先 `collectOutput` 读目录，再把结果交给 [`mapping.js`](root-2-mapping.md) 的 `mapFsoftOutput`。`repoRoot` 给了才传入 `fileExists` 回调，让 mapping 校验组件 id 推导出的路径是否真实存在。返回 `{ collected, mapped }`。

### `pageAliases(pages)`

构造「引擎页名 → 真实页（docs 内相对路径）」的别名表 `Map<string,string>`，处理引擎命名与正文写法之间的三条固定分歧：

1. 模块名带扩展名时页名保留扩展名（`X.ts.md`，正文常写 `X.md`）；
2. 子模块页会加父模块前缀（`<dir>/<dir>_Y.md`，正文常写 `<dir>/Y.md`）；
3. 落地文件名是模块名的 kebab-case（`llama_and_llm_management.md` → `llama-and-llm-management.md`，复用 `moduleSlug`）。

**只在唯一命中时给出别名**：同目录同时有 `X.ts.md` 与 `X.js.md` 时无法判定 `X.md` 指哪篇，猜一个等于把「链接断了」静默改写成「连到另一篇」，比报死链更糟；名字只是相近（如 `client_interface_layer.md` 与 `worktree_client_interface_layer.md`）不构成别名。

### `overviewStaleLinks({ overviewText, pages, moduleTree })`

找出 overview 正文里指向 `docs/` 内不存在页面的链接。上游 `reusable_overview()` 只判空页/未完成的 reading preamble，链接正确性不在判据里；聚类重构后模块改名，旧 overview 的链接会指向已消失的页，引擎却每轮都判它「可复用」而跳过重建。

判据可证伪：每个 `.md` 链接目标都要落在当前页集合里（含 `pageAliases` 认的命名别名）。`whole-repository` 模式下 `module_tree` 为空对象时返回 `[]`——没有权威模块名，判不出对错，不能凭猜测删页。

### `validateOutput({ docsDir, repoRoot, componentFiles, overviewName })`

核心校验函数，返回 `{ ok, problems, mapped, collected, stats }`，**不抛、不修**。内部调用 `buildWritePlan`，`problems` 由 `collected.problems` 加上六类校验结果组成。`collected` 原样带出，让上层直接读到 `metadata.generation_info.commit_id` 判定产物对应哪个 commit，避免「一次读」变「两次读」导致判据漂移。

## 数据流

```mermaid
flowchart TB
    D["docs/ 目录"] --> C["collectOutput"]
    C -->|"pages[]"| M["mapFsoftOutput"]
    C -->|"metadata / moduleTree / updateRecord"| M
    M -->|"entry / articles / unmapped / warnings / meta"| V["validateOutput"]
    C -->|"collected.problems"| V
    V --> P1["1 入口检查"]
    V --> P2["1b 空模块树检查"]
    V --> P3["2 正文与链接检查"]
    V --> P4["3 未映射页检查"]
    V --> P5["4 缺失文章检查"]
    V --> P6["5 source_files 存在性"]
    V --> P7["6 死链检查"]
    P1 --> R["{ok, problems, mapped,<br/>collected, stats}"]
    P2 --> R
    P3 --> R
    P4 --> R
    P5 --> R
    P6 --> R
    P7 --> R
```

## 校验流程详解

### 1. 入口检查

没有 `overview.md` 就没有 `CodeWiki.md`，等于这次产出不能用 → 报 `entry-missing`。如果 `collected.exists` 为 false（目录不可读），直接返回 `emptyStats()`。

### 1b. 空模块树检查

`module_tree.json` 为 `{}` 且页面多于 1 篇时，报 `empty-module-tree`。这是 `whole-repository` 模式的正常产物，但意味着**归属证据整体缺失**——写集里的页没有 `source_files`，增量 ownership 无从判定。它不是致命错（页是真的，照写），但也不能算「完整成功」。质量门会把它映射成 `degradation`（见[与质量门的关系](#与质量门的关系)）。

### 2. 正文与链接检查

逐页读取正文，正文长度为 0 → 报 `empty-body`。链接命中判定只认「本次真的会落地」的页：

- `plannedPages`：入口与文章的**原始页名**；
- `landedPages`：入口与文章的**落地页名**（按 basename 认，因为 `.codewiki/modules/*.md` 是扁平目录）；
- `aliases`：`pageAliases` 认出的命名别名——命中后仍需按计划页/落地页再判一次，否则会把「别名指向一篇没进落地方案的页」放过，而那正是真死链。

### 3. 未映射页检查

`mapped.unmapped` 里的每一项都报 `unmapped-page`——映射不到就是 wiki 少一篇，必须报。

### 4. 缺失文章检查

映射结果 `warnings` 里匹配「未产出」的项升级为 `article-missing`。mapping 只报事实，这里升级成阻塞级 problem。

### 5. `source_files` 存在性检查

给了 `repoRoot` 时，逐篇校验 `sourceFiles` 指向的文件是否真实存在，不存在则报 `source-missing`——编造会让增量 ownership 静默错位。

### 6. 死链检查

只查「指向 `docs/` 内相对路径」的链接（解析后不以 `../` 开头），外链与指向仓库源文件的链接不归本层管。命中判定为：

```mermaid
flowchart TB
    L["relativeLinks 提取的链接"] --> N["path.posix.normalize<br/>按页所在目录解析"]
    N --> UP{"以 ../ 开头?"}
    UP -->|"是"| SKIP1["跳过：交给阶段 3"]
    UP -->|"否"| ROOT{"命中根页别名<br/>README.md / overview.md?"}
    ROOT -->|"是"| HIT["命中入口"]
    ROOT -->|"否"| ALIASES{"命中 pageAliases<br/>且指向计划页?"}
    ALIASES -->|"是"| HIT
    ALIASES -->|"否"| PLANNED{"命中 plannedPages<br/>或 landedPages?"}
    PLANNED -->|"是"| HIT
    PLANNED -->|"否"| DEAD["报 dead-link"]
```

根页别名 `ROOT_PAGE_ALIASES = {'README.md', 'overview.md'}` 只豁免**根目录**下的这两个名字（`sub/README.md` 仍按真实目标校验）；入口缺页由单独的 `entry-missing` 负责，不在这里重复报死链。`hit` 为 false 且目标以 `.md` 结尾才报 `dead-link`。

## 问题类别速查表

| `kind` | 含义 | 主要触发点 |
| --- | --- | --- |
| `missing-docs-dir` | 引擎没产出 `docs/` 目录 | `collectOutput` 未提供或不可读 `docsDir` |
| `missing-metadata` | 缺 `metadata.json`（无法确定 commit/layout） | `collectOutput` 必需 JSON 缺失 |
| `missing-module-tree` | 缺 `module_tree.json`（无法确定归属与 `source_files`） | `collectOutput` 必需 JSON 缺失 |
| `empty-module-tree` | `module_tree.json` 是 `{}`，归属证据缺失 | `validateOutput` 步骤 1b |
| `bad-json` | JSON 存在但不可解析（或页面不可读） | `readJsonIfExists` / 正文读取 |
| `entry-missing` | 没有 `overview.md`，即没有 `CodeWiki.md` 入口 | `validateOutput` 步骤 1 |
| `empty-body` | 页面除标题外没有正文 | `validateOutput` 步骤 2 |
| `article-missing` | 模块树里有模块，但没有对应页 | `validateOutput` 步骤 4 |
| `unmapped-page` | 页在 `docs/` 里，但映射不到 wiki 的任何位置 | `validateOutput` 步骤 3 |
| `source-missing` | `source_files` 指向的文件在仓库里不存在 | `validateOutput` 步骤 5 |
| `dead-link` | 正文里的相对链接指向计划外的文件 | `validateOutput` 步骤 6 |

## 与质量门的关系

[`quality-gate.js`](root-5.md) 的 `gateNativeOutput` 是 `validateOutput` 的直接消费者，其分流规则是理解本模块输出语义的关键：

```mermaid
sequenceDiagram
    participant G as quality-gate
    participant O as output.js
    participant M as mapping.js

    G->>O: validateOutput(docsDir, repoRoot, ...)
    O->>O: collectOutput 读目录
    O->>M: mapFsoftOutput 建写集
    M-->>O: entry / articles / unmapped / warnings
    O->>O: 六类校验汇总 problems
    O-->>G: {ok, problems, mapped, collected, stats}
    G->>G: empty-module-tree → degradation
    G->>G: 其余 problem → defect
    G->>O: pageAliases(pages) / bodyLength(text)
    O-->>G: 别名表 / 正文字符数
    G->>G: 渲染 + 契约 → outcome 裁决
```

- `empty-module-tree` 被映射成 `degradation`：页照写，但增量归属不可用，基线不得推进。
- `article-missing` / `unmapped-page` 显式映射成 `defect`；其余已登记类别按 `DEFECT_SET` 映射。
- 未来 `output.js` 新增类别时，质量门把它当成 `article-contract` defect 报出来，逼迫补映射——不会静默吞掉。

`toQualityIssues` 则把质量门的 `degradations` / `defects` / `stale` 转成 UI 可显示的 `[kind] detail` 文本。

## 关键实现约束与不变量

- **只读、不抛**：`collectOutput` / `validateOutput` 面对坏输入一律返回 `problem`，不向调用方抛异常；唯一会抛的是内部 `push` 遇到未登记 `kind`，属于编程错误。
- **映射规则单一来源**：四条硬规则（入口识别、slug 规范化、`source_files` 证据、缺页判定）全部在 [`mapping.js`](root-2-mapping.md)，本模块仅调用 `mapFsoftOutput` / `moduleSlug` / `WIKI_ENTRY`。
- **代码不参与链接判定**：`stripCode` 等长替换是死链误报防护的核心，偏移一致性不可破坏。
- **别名唯一性**：模棱两可的别名宁可报死链，不可猜测指向。
- **一次读原则**：`collected` 原样带出，避免上层二次读目录造成快照漂移。
- **诚实降级**：缺页就是缺页，不因「产物看起来差不多」而降级；静默吞掉缺失会让 wiki 少一篇而无人知晓。

## 相关模块

- [`root_2/root_2_mapping.md`](root-2-mapping.md) — 阶段 0 冻结的四条映射规则（`mapFsoftOutput` / `moduleSlug` / `findMissingModuleDocs`）。
- [`root_5.md`](root-5.md) — `quality-gate.js` 质量门与 `git-paths.js` 路径规范化。
- [`root.md`](root.md) — `article-contract.js` 的 `stripCode` 与 `apply-plan.js` 的 `applyNativeOutput`。
- [`root_3_native_state.md`](root-3-native-state.md) — `stateDocFiles` 描述的 `docs/` 状态文件清单。
- [`root.md`](root.md) — `client.js` 的 `runEngine` 如何驱动原生引擎产出 `docs/`。
