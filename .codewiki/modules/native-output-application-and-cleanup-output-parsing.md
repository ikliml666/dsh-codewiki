---
title: 原生产物应用与清理：输出解析与自洽性校验
type: module
source_files:
  - lib/engine/output.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_production_workflow/Engine_orchestration_and_quality_control/native_output_validation_and_quality/native_output_application_and_cleanup/native_output_application_and_cleanup_output_parsing.md
---
# 原生产物应用与清理：输出解析与自洽性校验

## 简介

本模块对应 `lib/engine/output.js`，处于文档生产流水线的**阶段 2（FSoft 产物解析层）**：把上游原生引擎写入的 `docs` 目录读成结构化事实，委托阶段 0 冻结的映射规则生成写集计划，并以**可机读的 `problems` 列表**判定「产物自身是否自洽」。

它是原生产物进入 wiki 前的第一道闸门：不做任何写盘、不做修复、不抛异常，坏输入一律降级为 `problems` 交给上层裁决。设计上刻意保持薄层，以免演化成「第二个引擎」：

1. **读**：递归扫描 `docs`，产出页清单与四个 JSON（`metadata.json`、`module_tree.json`、`first_module_tree.json`、`update_record.json`）；
2. **映射**：完全委托 `mapping.js`，本层不重复实现任何归属或 `source_files` 规则；
3. **校验**：判定「能不能算成功」，输出稳定类别的 `problems`，由上层按 `kind` 分派。

明确不做的事：不重新聚类、不做图 diff、不改写文章正文；不臆造 `source_files`；不因为「产物看起来差不多」就把 problem 降级成 warning——缺页就是缺页，上层据此判 `partial`，静默吞掉缺失会让 wiki 少一篇而无人察觉。

与阶段 3 的分界：本层只判「产物自身是否自洽」（页在不在、正文空不空、链接指向的东西在不在计划内）；frontmatter、锚点、写集冲突这类**目标格式**的闸门属于 [engine_result_contract_and_quality_gate.md](engine-result-contract-and-quality-gate.md)，落地与存量修复属于 [native_output_application_and_cleanup.md](native-output-application-and-cleanup.md) 与 [native_output_application_and_cleanup_cleanup_and_healing.md](native-output-application-and-cleanup-cleanup-and-healing.md)。

## 架构与职责边界

```mermaid
flowchart LR
  subgraph S0["阶段 0：规则冻结"]
    M["mapping.js<br/>mapFsoftOutput / moduleSlug"]
  end
  subgraph S1["阶段 1：原生引擎执行"]
    E["FSoft 引擎<br/>写入 docs 目录"]
  end
  subgraph S2["阶段 2：本模块 lib/engine/output.js"]
    C["collectOutput<br/>只读扫描 + 四个 JSON"]
    B["buildWritePlan<br/>组装映射入参"]
    V["validateOutput<br/>自洽性校验"]
    A["pageAliases / overviewStaleLinks<br/>命名别名与过期链接"]
    H["bodyLength / relativeLinks<br/>正文与链接提取"]
  end
  subgraph S3["阶段 3：质量门与落地"]
    G["quality-gate.js<br/>gateNativeOutput"]
    P["apply-plan.js<br/>applyNativeOutput"]
  end
  subgraph U["基础工具"]
    SC["article-contract.js<br/>stripCode"]
    GP["git-paths.js<br/>toPosix"]
  end
  E --> C --> B --> V
  B --> M
  M --> V
  B --> H
  V --> A
  V --> H
  A --> GP
  H --> SC
  V --> G --> P
```

模块边界不变量：

- **只读、不抛**：`collectOutput` 与 `validateOutput` 对坏文件、缺目录一律返回 `problems`；仅 `push()` 遇到未登记的 `kind` 时主动抛错，防止新类别被静默忽略。
- **一次读**：`validateOutput` 把 `collected` 原样带出，供阶段 3 读取 `metadata.generation_info.commit_id`，避免重复读目录造成两次快照之间的判据漂移。
- **规则单一来源**：映射规则（入口识别、slug 规范化、冲突消解、`source_files` 证据、`unattributed` 降级）全部来自 `mapping.js`；本模块只消费其 `entry / articles / unmapped / warnings / meta / updateRecord`。

## 核心数据结构与 API

### 问题类别词表 `OUTPUT_PROBLEM_KINDS`

稳定、可机读，上层按 `kind` 分派，禁止按 `message` 文本匹配：

| kind | 含义 | 触发点 |
| --- | --- | --- |
| `missing-docs-dir` | 未提供或不可读 `docsDir` | `collectOutput` |
| `missing-metadata` | 缺 `metadata.json` | `readJsonIfExists`（必需文件） |
| `missing-module-tree` | 缺 `module_tree.json` | `readJsonIfExists`（必需文件） |
| `empty-module-tree` | `module_tree.json` 为 `{}`，归属证据整体缺失 | `validateOutput` |
| `bad-json` | 文件存在但不可解析，或 md 页不可读 | `readJsonIfExists`、`validateOutput` |
| `entry-missing` | 没有 `overview.md`，即没有 `CodeWiki.md` 入口 | `validateOutput` |
| `empty-body` | 页面除首个标题外没有正文 | `bodyLength(text) === 0` |
| `article-missing` | 模块树里有模块但未产出对应页 | `mapped.warnings` 中 `/未产出/` |
| `unmapped-page` | 页在 `docs` 里但映射不到 wiki 任何位置 | `mapped.unmapped` |
| `source-missing` | `source_files` 指向的文件在仓库中不存在 | 给定 `repoRoot` 时的存在性检查 |
| `dead-link` | 正文相对链接指向计划外的 `.md` 文件 | 链接解析判定 |

辅助常量：`ROOT_PAGE_ALIASES = new Set(['README.md', 'overview.md'])`，仅用于「链接是否指向根页」的判定，不改变产出文件名；`TEMP_DIR = 'temp'`，扫描时跳过。

### `collectOutput({ docsDir })`

产出 `{ docsDir, exists, pages, json, problems }`。只读、不抛：

- `pages`：`docs` 下递归收集的 Markdown 页（POSIX 相对路径，已排序），跳过隐藏目录与 `temp/`（工作目录：依赖图、引用索引、artifact 索引）。递归是必须的——hierarchical 布局把子模块页放在子目录里（`doc_layout.py:module_doc_relpath`），只扫根目录会漏掉整棵子树。
- `json`：`{ metadata, moduleTree, firstModuleTree, updateRecord }`。`metadata.json`、`module_tree.json` 为必需；`first_module_tree.json`（仅增量有意义）与 `update_record.json`（全量首轮没有）为可选。可选文件缺失不报错，但**存在且损坏永远报 `bad-json`**——引擎写坏了东西不能因为「可选」而吞掉。
- `stripBom`：解析 JSON 前剥离 UTF-8 BOM。

### `bodyLength(text)`

去掉 UTF-8 BOM，按行切分，跳过首个标题行（`/^#{1,6}\s/`），再去掉所有空白后的字符数。为 0 表示「这页其实只有个标题」，写进 wiki 就是空壳。

### `relativeLinks(text)`

用 `/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g` 提取 Markdown 链接目标：跳过 `#` 锚点与带 scheme 的外链（`http:`、`mailto:`、`data:` 等），反斜杠归一为 `/`。

关键点：先用 `stripCode`（`lib/article-contract.js`）做**等长替换**，把围栏代码块与行内代码里的字符替换为空格，使匹配偏移与原文一一对应。因为仓库自己的文章就在讲链接形态，代码块里的 `[文字](x.md)` 是语法示例而非引用；真机 `job-mw32wsci-h` 曾因此把示例判成死链，整轮从 `done` 掉成 `partial`。

### `buildWritePlan({ docsDir, componentFiles, overviewName, repoRoot })`

`collectOutput` + `mapFsoftOutput` 的组合，返回 `{ collected, mapped }`。`repoRoot` 给定才把 `fileExists: (rel) => fs.existsSync(path.join(repoRoot, rel))` 传给映射层，用于校验组件 id 推导出的 `source_files` 路径是否真实存在；不给则不做存在性校验。

### `pageAliases(pages)`

构造「引擎页名的正文写法 → 真实页（docs 内相对路径）」别名表，覆盖三条固定命名分歧：

1. 模块名带扩展名时页名保留扩展名（`X.ts.md`），正文常写成 `X.md`；
2. 子模块页会加父模块前缀（`<dir>/<dir>_Y.md`），正文常写成 `<dir>/Y.md`；
3. 落地文件名是模块名的 kebab-case（`moduleSlug`），如 `llama_and_llm_management.md` → `llama-and-llm-management.md`，正文常写下划线原名。

三条规则都通过 `add(alias, page)` 登记：别名与真实页同名时以真实页为准；**只在唯一命中时才采用别名**——同目录同时有 `X.ts.md` 与 `X.js.md` 时无法确定 `X.md` 指哪篇，猜一个会把「链接断了」静默改写成「连到另一篇」，比报死链更糟。名字只是相近（如 `client_interface_layer.md` 与 `worktree_client_interface_layer.md`）不构成别名，必须如实报死链。

### `overviewStaleLinks({ overviewText, pages, moduleTree })`

检测 `overview` 正文里指向 `docs` 内不存在页面的 `.md` 链接，用于识别「上游 `reusable_overview()` 误判可复用」的场景：上游只判空页 / 未完成的 reading preamble，链接正确性不在判据里；聚类重构后模块改名，旧 overview 的链接会指向已消失的页，引擎却每轮判它可复用而跳过重建。判据可证伪：每个 `.md` 链接目标都要落在当前页集合内（含 `pageAliases` 认可的别名）。`moduleTree` 为空（whole-repository 模式）时没有权威模块名，返回 `[]`，不凭猜测删页。

### `validateOutput({ docsDir, repoRoot, componentFiles, overviewName })`

返回 `{ ok, problems, mapped, collected, stats }`，不抛、不修任何东西。`stats = { pages, articles, unmapped, problems }`；`ok = problems.length === 0`。`docs` 目录不存在时直接返回 `emptyStats()`。

## 数据流程

```mermaid
flowchart TD
  A["validateOutput 入参<br/>docsDir, repoRoot, componentFiles, overviewName"] --> B["buildWritePlan"]
  B --> C["collectOutput<br/>readdirSync 递归"]
  C --> C1["pages 排序列表<br/>跳过 temp 与隐藏目录"]
  C --> C2["readJsonIfExists × 4<br/>metadata / moduleTree 必需<br/>firstModuleTree / updateRecord 可选"]
  C1 --> D["mapFsoftOutput<br/>mapping.js"]
  C2 --> D
  D --> D1["entry / articles / unmapped<br/>warnings / meta / updateRecord"]
  C --> E{"collected.exists?"}
  E -- 否 --> Z["返回 ok=false<br/>emptyStats"]
  E -- 是 --> F["收集 collected.problems"]
  F --> G["1. entry 缺失 → entry-missing"]
  G --> H["1b. 空 module_tree 且页数>1<br/>→ empty-module-tree"]
  H --> I["2. 逐页读正文<br/>不可读→bad-json<br/>bodyLength=0→empty-body"]
  I --> J["3. mapped.unmapped → unmapped-page"]
  J --> K["4. warnings 含 未产出 → article-missing"]
  K --> L{"给定 repoRoot?"}
  L -- 是 --> M["5. 逐篇校验 sourceFiles<br/>不存在→source-missing"]
  L -- 否 --> N
  M --> N["6. 死链判定<br/>relativeLinks + 计划页/落地页/别名/根页别名"]
  N --> O["返回 ok / problems / mapped / collected / stats"]
```

## 校验规则详解

### 入口与空模块树

- **入口**：没有 `overview.md` 就没有 `CodeWiki.md`，等于本次产出不可用，记 `entry-missing`。
- **空模块树**：`module_tree.json` 为 `{}` 且 `collected.pages.length > 1` 时记 `empty-module-tree`。在 whole-repository 模式下这是 FSoft 的正常行为，但它意味着**归属证据整体缺失**——写集里的页没有 `source_files`，增量 `ownership` 无从判定。这不是致命错（页是真的，照写），也不能算「完整成功」，必须让上层看见。阶段 3 把它分流为 `degradation` 而非 `defect`：页照写，但基线不得推进，见 [engine_result_contract_and_quality_gate.md](engine-result-contract-and-quality-gate.md)。

### 链接命中判定

只查「指向 docs 内相对路径」的链接，不查 `http` 外链；链接到仓库源文件（`../src/x.py`）不在 docs 内，交给阶段 3 的 `source` 校验。

- `plannedPages`：`mapped.entry.source` 与所有 `mapped.articles[].source`（引擎原始页名，渲染期会被 `rewritePageLinks` 改成落地名）。
- `landedPages`：`mapped.entry.wikiPath` 与所有 `mapped.articles[].wikiPath` 的 **basename**；落地目录是扁平的（`.codewiki/modules/*.md` 与根 `CodeWiki.md`）。
- `aliases`：`pageAliases(collected.pages)`；命中别名后仍要按 `plannedPages` / `landedPages` 判定该别名对应的真实页是否真的会落地，否则会把「别名指向一篇没进落地方案的页」放过，而那正是真死链。
- `rootAlias`：根目录下的 `README.md` / `overview.md` 豁免为 `WIKI_ENTRY`（`CodeWiki.md`），天然存在，入口缺页由 `entry-missing` 单独负责，不重复报 `dead-link`。只豁免根目录，子目录里的 `sub/README.md` 仍按真实目标校验。
- 特殊兜底：`if (!hit && !collected.json.metadata && !/\.md$/i.test(resolved)) continue`——元数据缺失时不对非 `.md` 目标报死链；最终只对 `.md` 目标记 `dead-link`（`{ source, target }`）。

```mermaid
flowchart TD
  S["relativeLinks 提取目标 target"] --> R["基于当前页目录 posix.normalize/join<br/>去掉开头的 ./"]
  R --> UP{"以 ../ 开头?"}
  UP -- 是 --> OK["跳过<br/>交给阶段 3 source 校验"]
  UP -- 否 --> RA{"根目录 README.md 或 overview.md?"}
  RA -- 是 --> HIT["命中<br/>对应 CodeWiki.md"]
  RA -- 否 --> AL{"pageAliases 命中<br/>且真实页在计划/落地集合中?"}
  AL -- 是 --> HIT
  AL -- 否 --> PP{"plannedPages 命中?"}
  PP -- 是 --> HIT
  PP -- 否 --> LP{"landedPages 命中 basename?"}
  LP -- 是 --> HIT
  LP -- 否 --> G{"目标以 .md 结尾?"}
  G -- 否 --> SKIP["忽略<br/>非文档链接"]
  G -- 是 --> DL["push dead-link<br/>source + target"]
```

关键防回归点：

- 不再把 `collected.pages`（原始 docs 里存在的所有页名）当作合法命中。否则「页在产物里、但没被映射进落地方案」会被当成命中放过，而那正是真死链：页面不会出现在 wiki 里。
- 落地目录扁平，所以 `landedPages` 按 basename 比对，而不是完整路径。

### 事实升级：`unmapped` 与 `warnings`

`mapping.js` 把「未映射页」记录在 `mapped.unmapped`（含 `reason`）、把「模块树含某模块但未产出页」记录在 `mapped.warnings`（文案含「未产出」）。本层将二者分别升级为 `unmapped-page` 与 `article-missing` problem；根页在正文里的历史别名只影响链接判定，不改变产出文件名。

### `source_files` 存在性

仅在给定 `repoRoot` 时，对 `mapped.articles` 的每条 `sourceFiles` 做 `fs.existsSync(path.resolve(repoRoot, rel))`。编造的路径会让增量 `ownership` 静默错位，因此不存在即记 `source-missing`（附 `source`、`target`）。本层只验证映射层给出的证据在磁盘上存在，**不推导、不补全**证据。

## 组件交互

```mermaid
sequenceDiagram
  participant Caller as quality-gate.js / 测试
  participant Out as output.js
  participant FS as node:fs
  participant Map as mapping.js
  participant AC as article-contract.js
  participant GP as git-paths.js

  Caller->>Out: validateOutput(docsDir, repoRoot, componentFiles, overviewName)
  Out->>Out: buildWritePlan
  Out->>FS: readdirSync(docsDir, withFileTypes) 递归
  FS-->>Out: pages 列表
  Out->>FS: readFileSync × 4 JSON
  FS-->>Out: raw JSON 文本 / ENOENT
  Out->>Out: stripBom + JSON.parse<br/>坏文件转 problems
  Out->>Map: mapFsoftOutput(pages, moduleTree, componentFiles,<br/>metadata, updateRecord, overviewName, fileExists)
  Map-->>Out: entry / articles / unmapped / warnings / meta
  Out->>GP: toPosix (pageAliases / 路径归一)
  GP-->>Out: POSIX 路径
  Out->>FS: readFileSync 逐页正文
  FS-->>Out: text 或读取错误
  Out->>AC: stripCode(text)
  AC-->>Out: 等长空格替换后的文本
  Out->>Out: bodyLength + relativeLinks + 别名/根页豁免 + 死链判定
  Out-->>Caller: ok / problems / mapped / collected / stats
```

## 与上游、下游模块的协作

- **上游映射规则**：`mapping.js` 的四条硬规则（`entry` 唯一性、`moduleSlug` kebab-case、`uniqueSlugPath` 冲突消解、`sourceFilesOf` 证据规则）在阶段 0 已冻结，本模块仅转发参数并消费结果；`WIKI_ENTRY` 常量用于根页别名与 `plannedPages`/`landedPages` 判定。
- **上游文本工具**：`lib/article-contract.js::stripCode` 保证链接提取不被代码示例污染；`lib/git-paths.js::toPosix` 统一 POSIX 路径，避免 Windows 分隔符导致别名与链接比对失败。
- **下游质量门**：`gateNativeOutput` 调用 `validateOutput`，把 `problems` 逐条映射为 `defects` / `degradations`（`empty-module-tree` → `degradation`，未知新类别兜底为 `article-contract` defect，不许静默吞掉），并复用本模块的 `bodyLength`、`pageAliases`、`relativeLinks`、`stripCode` 语义完成渲染与契约校验。详见 [engine_result_contract_and_quality_gate.md](engine-result-contract-and-quality-gate.md)。
- **下游落地器**：`applyNativeOutput` 消费质量门输出的 `rendered` 与 `writable`，负责写盘、索引、基线、提交与回滚；本模块自身的 `problems` 不直接驱动写盘。详见 [native_output_application_and_cleanup.md](native-output-application-and-cleanup.md) 与 [native_output_application_and_cleanup_cleanup_and_healing.md](native-output-application-and-cleanup-cleanup-and-healing.md)。
- **页面级链接与校对**：锚点、frontmatter、跨页链接改写等目标格式检查属于 [page_proofreading_and_link_integrity.md](page-proofreading-and-link-integrity.md)。
- **执行与桥接**：原生引擎如何产出 `docs` 目录见 [engine_execution_and_bridges.md](engine-execution-and-bridges.md)；整个编排层总览见 [Engine_orchestration_and_quality_control.md](engine-orchestration-and-quality-control.md)；产物质量总览见 [native_output_validation_and_quality.md](native-output-validation-and-quality.md)。

## 真机案例与防回归依据

模块中的注释记录了多起真机故障，是这些判据存在的原因：

| 案例 | 现象 | 对应防回归机制 |
| --- | --- | --- |
| `job-mw32wsci-h` | 正文代码块里的 `[文字](x.md)` 被判死链，整轮从 `done` 掉成 `partial` | `relativeLinks` 先 `stripCode` 等长替换 |
| `dsh-git-worktree` | overview 有 6 条指向树外模块的链接；另外 29 条 `dead-link` 中 19 条源于命名分歧 | `overviewStaleLinks` + `pageAliases` 三条命名规则 |
| `job-mvzbcw87-0`、`testing_fixtures.md` | 根目录 `./README.md` 被当成死链 | `ROOT_PAGE_ALIASES` 仅豁免根目录两个名字 |
| hierarchical 布局 | 只扫 `docs` 根目录会漏掉子目录整棵子树 | `listMarkdownPages` 递归 + 跳过 `temp/` |

## 不变量与维护约束

1. 新增问题类别必须同步登记到 `OUTPUT_PROBLEM_KINDS` 并在 `validateOutput` 的 `push()` 中受检；阶段 3 对未映射类别会兜底报 defect，逼迫补齐分流。
2. `collectOutput` 与 `validateOutput` 保持只读、不抛；坏文件只进 `problems`，可选文件损坏也必须报 `bad-json`。
3. 不把 problem 降级为 warning，不臆造 `source_files`，不重写文章正文——这些规则属于 `mapping.js` 与阶段 3。
4. 链接命中只认「本次真的会落地」的页；根页别名与命名别名都必须在命中后复验落地存在性。
