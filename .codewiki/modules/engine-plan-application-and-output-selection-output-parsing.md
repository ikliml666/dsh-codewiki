---
title: 引擎产物解析与输出自洽校验（output.js）
type: module
source_files:
  - lib/engine/output.js
tags: []
generated_by: fsoft-native
fsoft_page: Wiki_generation_and_quality_engine/Engine_orchestration_and_execution/Engine_plan_application_and_output_selection/Engine_plan_application_and_output_selection_output_parsing.md
---
# 引擎产物解析与输出自洽校验（output.js）

本页描述 `lib/engine/output.js`——Wiki 生成与质量引擎中「阶段 2：FSoft 产物 → cw 写集的解析、校验与转换」层。它把上游 Python 引擎产出的 `docs` 目录读成结构化事实，交给阶段 0 的映射规则生成写集计划，并把「这份产物能不能算成功」判成可机读的 `problems` 列表，供阶段 3 的质量门与落地器消费。

## 1. 定位与职责边界

`lib/engine/output.js` 刻意只做三件事，且每一件都可被单元测试逐条钉死：

1. **读**：把 `docs` 目录读成结构化事实（页清单 + 四个 JSON），坏文件转成 `problem` 而不是抛异常；
2. **映射**：把事实交给 `lib/engine/mapping.js` 的 `mapFsoftOutput`，本层不重复实现任何映射规则；
3. **校验**：把「产物自身是否自洽」判成稳定的 `problems` 列表。

明确的**安全边界**（防止本层长成第二个引擎）：

- 不重新聚类、不做图 diff、不改写文章正文——FSoft 已经算完了；
- 不臆造 `source_files`——沿用 `mapping.js` 的证据规则；
- 不因为「产物看起来差不多」就把 `problem` 降级成 `warning`：缺页就是缺页，上层据此判 `partial`；静默吞掉缺失会让 wiki 少一篇而无人知晓。

与阶段 3 的分界：本层只判「产物自身是否自洽」（页在不在、正文空不空、链接指向的东西在不在计划内）；`frontmatter`、锚点、写集冲突这类**目标格式**闸门属于阶段 3，见 [引擎文档质量与映射](engine-documentation-quality-and-mapping.md)。

## 2. 在流水线中的位置

```mermaid
flowchart LR
  A["FSoft Python 引擎产物<br/>docs 目录"] --> B["阶段 0/2 本模块<br/>lib/engine/output.js"]
  B -->|"collectOutput 结构化事实"| C["mapFsoftOutput<br/>lib/engine/mapping.js"]
  C -->|"entry / articles / unmapped / warnings"| B
  B -->|"validateOutput 返回 ok / problems / collected"| D["阶段 3 质量门<br/>gateNativeOutput"]
  D -->|"rendered / defects / degradations"| E["落地器<br/>applyNativeOutput"]
  D -->|"validateEngineResult"| F["引擎结果契约<br/>lib/engine/contract.js"]
```

上游引擎执行与进程生命周期见 [引擎执行客户端与进程生命周期](engine-execution-client-and-process-lifecycle.md)，结果契约见 [引擎结果契约校验](engine-result-contract-validation.md)，写集落地见 [计划应用与输出选择](engine-plan-application-and-output-selection.md)。

## 3. 文件与依赖

```mermaid
flowchart TD
  O["lib/engine/output.js"]
  O --> M["lib/engine/mapping.js<br/>mapFsoftOutput / moduleSlug / WIKI_ENTRY"]
  O --> AC["lib/article-contract.js<br/>stripCode"]
  O --> GP["lib/git-paths.js<br/>toPosix"]
  O --> FS["node:fs / node:path<br/>只读目录与文件"]
  QG["lib/engine/quality-gate.js<br/>gateNativeOutput"] -->|"validateOutput / pageAliases / bodyLength"| O
  AP["lib/engine/apply-plan.js<br/>applyNativeOutput"] -->|"消费 gate 裁决"| QG
```

- `mapFsoftOutput`、`moduleSlug`、`WIKI_ENTRY` 来自阶段 0 映射层，四条硬规则见 [引擎文档质量与映射](engine-documentation-quality-and-mapping.md)；
- `stripCode` 来自 [文章契约与文章修复](wiki-article-change-set-and-job-state-helpers-article-contract.md)，以**等长空白替换**屏蔽代码围栏与行内代码，保持匹配偏移与原文一一对应；
- `toPosix` 来自 [变更集与路径编解码](wiki-article-change-set-and-job-state-helpers-change-set.md)，统一 Windows/POSIX 路径分隔符。

包与运行环境：`package.json` 声明 `"type": "module"`、`engines.node >= 24.9.0`；原生引擎通道由 `cordis.patch.yml` 的 `nativeEngine`、`nativeEnginePython`、`nativeEngineTimeoutMs` 配置项控制，环境准备脚本为 `tools/fsoft-engine/setup-env.sh`。详见 [构建、补丁、清单与环境配置](build-patch-manifest-and-environment-configuration.md)。

## 4. 导出接口一览

| 导出 | 签名/返回值 | 作用 |
| --- | --- | --- |
| `OUTPUT_PROBLEM_KINDS` | 冻结数组（11 类） | 稳定、可机读的问题类别词表，上层按 `kind` 分派，不靠 `message` 文本匹配 |
| `collectOutput` | `({ docsDir }) → { docsDir, exists, pages, json, problems }` | 只读地收集页清单与四个 JSON；坏输入变成 `problems` |
| `bodyLength` | `(text) → number` | 去掉 BOM、首个标题行与空白后的正文字符数，用于判「只有标题的空壳页」 |
| `relativeLinks` | `(text) → string[]` | 收集正文里的相对 markdown 链接目标，跳过外链、锚点与代码 |
| `buildWritePlan` | `({ docsDir, componentFiles, overviewName, repoRoot }) → { collected, mapped }` | 读 `docs` → 调 `mapFsoftOutput`，生成写集计划 |
| `pageAliases` | `(pages) → Map<string,string>` | 引擎页名别名表：正文写法 → `docs` 内真实页（仅唯一命中） |
| `overviewStaleLinks` | `({ overviewText, pages, moduleTree }) → string[]` | 找出 overview 正文里指向当前页集合之外页面的 `.md` 链接 |
| `validateOutput` | `({ docsDir, repoRoot, componentFiles, overviewName }) → { ok, problems, mapped, collected, stats }` | 产物自洽性总校验；**不抛**（除内部未登记类别），不修任何东西 |

`validateOutput` 的 `stats` 结构为 `{ pages, articles, unmapped, problems }`；`docsDir` 缺失时返回 `emptyStats()`（全 0）。除 `collected` 与 `mapped` 外，`validateOutput` 原样带出 `collected`，使阶段 3 质量门可直接读取 `metadata.generation_info.commit_id` 判定产物对应哪个 commit，避免「一次读」变成「两次读」导致判据漂移。

## 5. 核心流程

### 5.1 产物读取：`collectOutput`

```mermaid
flowchart TD
  S["collectOutput({ docsDir })"] --> D{"docsDir 非空且<br/>可 readdirSync?"}
  D -->|"否"| E["push missing-docs-dir<br/>exists=false, 返回"]
  D -->|"是"| R["exists=true<br/>listMarkdownPages 递归收集 .md"]
  R --> J1["metadata.json<br/>必需"]
  R --> J2["module_tree.json<br/>必需"]
  R --> J3["first_module_tree.json<br/>可选"]
  R --> J4["update_record.json<br/>可选"]
  J1 --> P["readJsonIfExists<br/>stripBom + JSON.parse"]
  J2 --> P
  J3 --> P
  J4 --> P
  P --> F["返回 pages / json / problems"]
```

关键细节：

- **递归收集页**：`listMarkdownPages` 递归遍历 `docs` 目录，匹配 `/\.md$/i` 并返回排序后的 POSIX 相对路径。`hierarchical` 布局把子模块页放在子目录（`doc_layout.py:module_doc_relpath → posixpath.join(*path[:-1], name.md)`），只扫根目录会漏掉整棵子树。
- **排除工作目录**：跳过隐藏目录（以 `.` 开头）与 `temp/`（`TEMP_DIR = 'temp'`，存放依赖图、引用索引、artifact 索引），这些不是 wiki 页。
- **JSON 读取策略**：`readJsonIfExists` 先去 BOM（`stripBom`）再 `JSON.parse`。必需文件缺失按传入 `kind` 报 `missing-metadata` 或 `missing-module-tree`；可选文件缺失（全量首轮无 `update_record`、`first_module_tree` 只在增量里有意义）不算问题；但**存在且不可解析的 JSON 永远报 `bad-json`**，即便文件是可选的，也不能因为「可选」而吞掉引擎写坏的东西。其他读取错误（如 `EACCES`）无论可选与否都报传入 `kind`。

### 5.2 写集计划：`buildWritePlan`

`buildWritePlan` 是「纯函数之外只多一次目录读」的组合层：调用 `collectOutput({ docsDir })` 后，把 `pages`、`moduleTree`、`metadata`、`updateRecord` 与 `componentFiles`、`overviewName` 一起传给 `mapFsoftOutput`。当且仅当提供 `repoRoot` 时，才构造 `fileExists: (rel) => fs.existsSync(path.join(repoRoot, rel))` 交给映射层，用于校验从组件 id 推导出的路径是否仍然存在。

映射层产出的 `entry`（`overview.md → CodeWiki.md`）、`articles`（`.codewiki/modules/<slug>.md`）、`unmapped`（带可机读原因）、`meta` 与 `warnings` 被 `validateOutput` 直接消费；本层不重新定义映射规则。

### 5.3 正文与链接工具

- `bodyLength(text)`：去 BOM 后按行切分，跳过首个匹配 `/^#{1,6}\s/` 的标题行，其余内容去掉所有空白后计数。为 0 即判定「除标题外没有正文」，报 `empty-body`，避免空壳页写进 wiki。
- `relativeLinks(text)`：先用 `stripCode` 等长屏蔽代码块与行内代码，再用 `/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g` 提取目标；跳过以 `#` 开头的锚点和匹配 `/^[a-z][a-z0-9+.-]*:/i` 的协议外链（`http:`、`mailto:`、`data:` 等），并把反斜杠替换为 `/`。屏蔽代码的原因是仓库文章本身在讲解链接形态：真机任务 `job-mw32wsci-h` 曾因代码块里的 `[文字](x.md)` 示例被误判为死链，整轮从 `done` 掉成 `partial`。

### 5.4 页面别名：`pageAliases`

引擎为页面文件命名的三条固定约定，与正文里跨页链接书写的「模块名」不一致，直接按字面判会造成大量假死链。别名表按以下三条规则生成（均作用在 `docs` 内相对路径上）：

| 约定 | 真实页示例 | 正文常写别名 |
| --- | --- | --- |
| 模块名带扩展名，页名保留扩展名 | `X.ts.md` | `X.md` |
| 子模块页加父模块前缀 | `<dir>/<dir>_Y.md` | `<dir>/Y.md` |
| 落地文件名是 kebab-case（`moduleSlug`） | `llama-and-llm-management.md` | `llama_and_llm_management.md` |

安全约束：

- 真实页名优先：若别名与真实页同名，不生成候选；
- **只在唯一命中时给出别名**：同一目录同时存在 `X.ts.md` 与 `X.js.md` 时无法确定 `X.md` 指向哪篇，猜一个会把「链接断了」静默改写成「连接到另一篇」，比报死链更糟；
- 仅「名字相近」不构成别名（如 `client_interface_layer.md` 与 `worktree_client_interface_layer.md`），那是上游真的写了不存在的页，必须如实报出。

### 5.5 overview 陈旧链接诊断：`overviewStaleLinks`

上游 `reusable_overview()` 只判断「空页 / 未完成的 reading preamble」，不检查链接正确性；聚类重构后模块改名，旧 overview 的链接会指向已消失的页，引擎却每轮都判它「可复用」而跳过重建。真机 `dsh-git-worktree` 的 overview 曾含 6 条指向树外模块的链接，Git 历史证明那些页上一版聚类真实存在过，此后再未重建。

`overviewStaleLinks` 给出可证伪判据：若 `moduleTree` 为空（`whole-repository` 模式无权威模块名，不能凭猜测删页），返回 `[]`；否则对每个 `.md` 链接目标去掉 `./` 并 POSIX 规范化，跳过 `../`，凡不落在 `pages` 集合与 `pageAliases` 别名表内的目标均列入返回数组。

### 5.6 自洽性总校验：`validateOutput`

```mermaid
flowchart TD
  A["validateOutput 入参"] --> B["buildWritePlan<br/>collectOutput + mapFsoftOutput"]
  B --> C{"collected.exists?"}
  C -->|"否"| Z["返回 ok=false / emptyStats"]
  C -->|"是"| D["1. 无 mapped.entry → entry-missing"]
  D --> E["1b. moduleTree={} 且 pages>1<br/>→ empty-module-tree"]
  E --> F["构造 plannedPages 与 landedPages<br/>+ aliases = pageAliases(collected.pages)"]
  F --> G["2. 逐页读正文：bodyLength=0 → empty-body<br/>读失败 → bad-json"]
  G --> H["3. mapped.unmapped → unmapped-page"]
  H --> I["4. mapped.warnings 含'未产出'<br/>→ article-missing"]
  I --> J["5. 给了 repoRoot 时<br/>source_files 不存在 → source-missing"]
  J --> K["6. 逐页 relativeLinks 判死链<br/>→ dead-link"]
  K --> L["ok = problems.length === 0<br/>返回 problems / mapped / collected / stats"]
```

各步骤要点：

1. **入口**：没有 `overview` 就没有 `CodeWiki.md`，等于这次产出不能用，报 `entry-missing`。
1b. **空模块树**：`whole-repository` 模式下 `module_tree.json` 为 `{}` 是引擎正常行为，但意味着**归属证据整体缺失**（写集里的页没有 `source_files`，增量 ownership 无从判定）。它不是致命错（页是真的，照写），也不能算「完整成功」，因此报 `empty-module-tree` 让上层看见。
2. **文章正文**：逐页读取正文；`bodyLength(text) === 0` 报 `empty-body`（附 `{ source }`）；文件不可读报 `bad-json`。
3. **未映射页**：`mapped.unmapped` 每项升级为 `unmapped-page`，附 `reason` 与 `{ source }`；映射不到就是 wiki 少一篇。
4. **模块树缺页**：`mapping.js` 在 `warnings` 中记录「模块树含 X，但未产出 X.md」，本层将匹配 `/未产出/` 的警告升级为 `article-missing` problem。
5. **`source_files` 存在性**：仅在提供 `repoRoot` 时执行，逐个 `path.resolve(repoRoot, rel)` 检查；编造路径会让增量 ownership 静默错位，因此报 `source-missing`（附 `{ source, target }`）。
6. **死链**：详见下一节。

`push(kind, detail, extra)` 会校验 `kind ∈ OUTPUT_PROBLEM_KINDS`，未登记的内部类别会抛错；这是编程错误保护，正常坏输入路径不抛异常。

## 6. 问题类别（`OUTPUT_PROBLEM_KINDS`）

| `kind` | 触发条件 | 语义 |
| --- | --- | --- |
| `missing-docs-dir` | 未给 `docsDir` 或目录不可读 | 引擎没产出 `docs` 目录 |
| `missing-metadata` | 缺 `metadata.json` | 无法确定 commit / layout |
| `missing-module-tree` | 缺 `module_tree.json` | 无法确定归属与 `source_files` |
| `empty-module-tree` | `module_tree.json` 为 `{}` 且页数 > 1 | 归属证据缺失，写集只能算 unattributed |
| `bad-json` | JSON 存在但不可解析，或页面文件不可读 | 引擎写坏了文件 |
| `entry-missing` | `docs` 下没有 `overviewName`（默认 `overview.md`） | 没有 `CodeWiki.md` 入口 |
| `empty-body` | 页面除首个标题外无正文 | 空壳页 |
| `article-missing` | 模块树里有模块但没产出对应页 | 模块文章缺失 |
| `unmapped-page` | 页在 `docs` 里但映射不到 wiki 任何位置 | wiki 少一篇（含 slug 冲突、重复入口等） |
| `source-missing` | `source_files` 指向的文件在仓库里不存在 | 增量 ownership 会错位 |
| `dead-link` | 正文相对链接指向计划外文件 | 链接目标不会出现在本次产出里 |

## 7. 死链判定的精确规则

死链检查只针对「指向 `docs` 内相对路径」的链接，不查 `http` 外链（网络不是本层责任），也不查指向仓库源码的 `../src/x.py`（交给阶段 3 的 `source` 校验）。

判定前先构造三个集合：

- `plannedPages`：`mapped.entry.source` 与所有 `mapped.articles[].source`（引擎原始页名）；
- `landedPages`：上述项的 `wikiPath` 的 basename（落地目录是扁平的 `.codewiki/modules/*.md` 与根 `CodeWiki.md`）；
- `aliases = pageAliases(collected.pages)`。

对每篇正文的每个 `relativeLinks` 目标：以该页所在目录为基准 POSIX `normalize` + `join`，去掉前导 `./`；跳过空串与 `../` 开头的目标；然后按以下顺序判命中：

```mermaid
flowchart TD
  L["relativeLinks 目标"] --> N["按页所在目录 POSIX 规范化"]
  N --> S{"以 ../ 开头?"}
  S -->|"是"| SKIP["跳过：交给阶段 3 source 校验"]
  S -->|"否"| RA{"根页别名<br/>README.md / overview.md?"}
  RA -->|"是"| HIT1["命中 WIKI_ENTRY = CodeWiki.md"]
  RA -->|"否"| AL["aliases.get(resolved)"]
  AL --> AH{"别名存在且<br/>命中 plannedPages 或 landedPages?"}
  AH -->|"是"| HIT2["命中"]
  AH -->|"否"| PH{"plannedPages 有<br/>resolved?"}
  PH -->|"是"| HIT3["命中"]
  PH -->|"否"| LH{"landedPages 有<br/>basename(resolved)?"}
  LH -->|"是"| HIT4["命中"]
  LH -->|"否"| MD{"目标以 .md 结尾?"}
  MD -->|"否"| IGN["不计入死链"]
  MD -->|"是"| DL["push dead-link"]
```

几个经真机校准的关键约束：

- **只认「本次真的会落地」的页**：历史实现曾额外认 `collected.pages`，于是「页在产物里、但没被映射进落地方案」被当成命中放过——那正是真死链，因为该页不会出现在 wiki 里。
- **根页别名只豁免根目录**：`ROOT_PAGE_ALIASES = { 'README.md', 'overview.md' }`。上游把入口页叫 `README.md` / `overview.md`，本仓库叫 `CodeWiki.md`；文章里写 `[x](./README.md)` 指的是同一根页，不是死链（真机 `job-mvzbcw87-0` 曾因此误报判 `partial`，`testing_fixtures.md` 引用同属父模块的 `./README.md` 也曾被误判）。只认根目录下这两个名字，子目录的 `sub/README.md` 仍按真实目标校验。
- **别名命中仍要复核计划**：别名解析到真实页后必须再判 `plannedPages` 或 `landedPages`，否则会把「别名指向一篇没进落地方案的页」放过，而那正是真死链。
- **入口缺页单独记账**：根页别名天然指向 wiki 入口，入口不存在由 `entry-missing` 负责，不重复报 `dead-link`。

## 8. 与上下游的交互

```mermaid
sequenceDiagram
  participant E as FSoft Python 引擎
  participant O as output.js
  participant M as mapping.js
  participant Q as quality-gate.js
  participant A as apply-plan.js

  E->>O: 产出 docs/（overview.md、模块页、四个 JSON）
  O->>O: collectOutput(listMarkdownPages + readJsonIfExists)
  O->>M: mapFsoftOutput(pages, moduleTree, metadata, updateRecord, componentFiles, fileExists)
  M-->>O: entry / articles / unmapped / meta / warnings
  O->>O: validateOutput → problems(11 kinds), collected, stats
  O-->>Q: ok / problems / mapped / collected
  Q->>O: pageAliases(collected.pages) 合入 pageMap
  Q->>Q: defects / degradations / renderArticle / assessBaseline
  Q-->>A: writable / outcome / rendered / baselineEligible
  A->>A: 写盘 / cw index / 基线 / 提交（或回滚）
```

### 阶段 3 如何消费本层结论

`gateNativeOutput`（`lib/engine/quality-gate.js`）把 `validateOutput` 的 `problems` 分流为 `defect` 与 `degradation`：

- `empty-module-tree` → `degradation`：性质是「证据缺失」而非「产物坏了」，页照写、但增量归属不可用，基线不得推进；
- `article-missing`、`unmapped-page` 及 `DEFECT_SET` 内的类别 → `defect`；
- 未来本层新增但未登记到质量门类别集合的 `kind` → 强制映射为 `article-contract` defect 并注明「未映射的产物问题」，禁止静默吞掉。

质量门还复用本层的 `pageAliases` 与 `bodyLength`：把别名合进 `pageMap`，使 `renderArticle` 把引擎原始页名重写为落地页名（否则真机本仓 420 条内部链接有 412 条失效），并把 `README.md` / `overview.md` 与别名统一指向 `CodeWiki.md` / 真实落地页。

`applyNativeOutput`（`lib/engine/apply-plan.js`）不直接读 `output.js`，只认质量门裁决：`report.writable !== true` 时一个字都不写；`outcome=partial` 但 `writable=true` 时照写可用部分，但把 `gate-partial` 记进 `problems`，终态保持 `partial` 且不推进基线。详见 [计划应用与输出选择](engine-plan-application-and-output-selection.md) 与 [遗留清理与残骸判定](engine-plan-application-and-output-selection-legacy-cleanup.md)。

## 9. 设计不变量与真机案例

| 不变量 | 依据 / 真机案例 |
| --- | --- |
| 只读、坏输入转 `problems`、不抛异常 | `collectOutput` 与 `validateOutput` 的契约；内部 `push` 只对未登记 `kind` 抛错 |
| 不臆造 `source_files` | `mapping.js` 硬规则 1；`sourceFilesOf` 只认 `componentFiles` 与含 `::` 的组件 id，并经 `fileExists` 过滤增量合并遗留的死路径 |
| 不静默丢弃、不降级问题 | `missing` 就是 `missing`，`partial` 由上层如实呈现；缺页静默吞掉会让 wiki 少一篇 |
| 不重做聚类、不改正文 | FSoft 已完成规范化（`organize_docs` 的链接重写），本层只搬路径与类型 |
| 代码中的链接示例不是引用 | `stripCode` 等长替换；真机 `job-mw32wsci-h` 的 `[文字](x.md)` 误报 |
| 根页别名仅限根目录 | 真机 `job-mvzbcw87-0` 与 `testing_fixtures.md` 的 `./README.md` 误报 |
| 别名必须唯一命中且复核计划页 | `dsh-git-worktree` 一轮 29 条 `dead-link` 中 19 条源于页名三条命名约定分歧 |
| overview 链接正确性需独立诊断 | `dsh-git-worktree` 的 6 条陈旧链接导致旧 overview 被误判「可复用」 |
| `collected` 原样透传，避免二次读盘 | 阶段 3 需读 `metadata.generation_info.commit_id`；两次读之间目录可能改变，判据会漂移 |

## 10. 相关文档

- [计划应用与输出选择](engine-plan-application-and-output-selection.md)——父模块：写集计划与落地裁决总览
- [遗留清理与残骸判定](engine-plan-application-and-output-selection-legacy-cleanup.md)——兄弟模块：存量页体检、孤儿页与删除集
- [引擎文档质量与映射](engine-documentation-quality-and-mapping.md)——阶段 0 映射四条硬规则与阶段 3 质量门
- [引擎结果契约校验](engine-result-contract-validation.md)——`ENGINE_CONTRACT_VERSION`、`outcome` 与 `blockers` 校验
- [引擎执行客户端与进程生命周期](engine-execution-client-and-process-lifecycle.md)——`runEngine` 与原生引擎调用
- [引擎编排与执行](engine-orchestration-and-execution.md)——上层编排视图
- [文章契约与文章修复](wiki-article-change-set-and-job-state-helpers-article-contract.md)——`stripCode`、`NATIVE_ARTICLE_OPTS` 与文章契约
- [变更集与路径编解码](wiki-article-change-set-and-job-state-helpers-change-set.md)——`toPosix` 路径规范化
