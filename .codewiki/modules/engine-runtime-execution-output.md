---
title: engine_runtime_execution_output — 引擎产物解析与自洽校验层
type: module
source_files:
  - lib/engine/output.js
tags: []
generated_by: fsoft-native
fsoft_page: engine_runtime_and_platform_foundation/engine_runtime/engine_runtime_execution/engine_runtime_execution_output.md
---
# engine_runtime_execution_output — 引擎产物解析与自洽校验层

本模块是 `lib/engine/output.js` 的文档。它在整条原生编译链里承担**阶段 2**：把 FSoft 引擎写出的 `docs` 目录读成结构化事实、交给映射层生成 cw 写集计划、并把「这批产物自身是否自洽」判成一份**可机读**的 `problems` 列表。

它的立场极其克制——只做「读 / 映射 / 校验」三件事，绝不重新聚类、不做图 diff、不改写文章正文、不臆造 `source_files`、不把缺陷降级成 warning。这一层是迁移的安全边界，写下来正是为了防止它长成第二个引擎。

> 相关页面：上游执行编排见 [engine_runtime_execution.md](engine-runtime-execution.md)；进程与协议见 [engine_runtime_execution_client.md](engine-runtime-execution-client.md)；跨轮受管状态见 [engine_runtime_state.md](engine-runtime-state.md)；消费本层结论的质量门见 [engine_planning_quality_gate.md](engine-planning-quality-gate.md)。

## 模块定位

| 维度 | 内容 |
| --- | --- |
| 源文件 | `lib/engine/output.js` |
| 流水线阶段 | 阶段 2（引擎产物 → 写集），位于引擎退出之后、质量门之前 |
| 输入 | 引擎产出的 `docsDir`、组件→文件证据 `componentFiles`、可选的 `repoRoot` |
| 输出 | `collected`（页清单 + 四个 JSON + problems）、`mapped`（写集计划）、`problems`（问题列表）、`stats` |
| 判定口径 | 只判「产物自身是否自洽」：页在不在、正文空不空、链接目标在不在计划内 |
| 明确不做 | frontmatter / 锚点 / 写集冲突这类**目标格式**闸门（属于阶段 3） |

## 在编译流水线中的位置

```mermaid
flowchart LR
  ENV["env：doctor + engine-lock"] --> ENGINE["引擎 generate/update<br/>写出 docs 树"]
  ENGINE --> OUT["output.js<br/>阶段 2：读 + 映射 + 校验"]
  OUT --> GATE["quality-gate.js<br/>阶段 3：采用门"]
  GATE --> APPLY["apply-plan.js<br/>落地器：写盘/索引/基线/提交"]
  OUT -.->|"problems / collected / mapped"| GATE
  OUT -.->|"overviewStaleLinks"| NATIVERUN["native-run.js<br/>增量决议"]
  OUT -.->|"dead-link 源页"| PROOF["proofread.js<br/>语义校对"]
```

阶段 2 与阶段 3 的分界是刻意的：本层只回答「引擎有没有把东西写坏」，阶段 3 才回答「这批产物能不能被 wiki 采用」。因此 `gateNativeOutput` 会直接复用 `validateOutput`，**不重写任何一条判定**，只把 `problems` 按 defect / degradation 分流（`empty-module-tree` 归降级、其余归缺陷）。

## 组件与依赖关系

```mermaid
graph TD
  subgraph OUT["lib/engine/output.js"]
    CO["collectOutput"]
    BWP["buildWritePlan"]
    VO["validateOutput"]
    PA["pageAliases（核心 add）"]
    OSL["overviewStaleLinks"]
    BL["bodyLength"]
    RL["relativeLinks"]
    KINDS["OUTPUT_PROBLEM_KINDS"]
  end
  MAP["mapping.js<br/>mapFsoftOutput / moduleSlug / WIKI_ENTRY"]
  AC["article-contract.js<br/>stripCode"]
  GP["git-paths.js<br/>toPosix"]
  FS["node:fs / node:path"]

  CO --> FS
  BWP --> CO
  BWP --> MAP
  VO --> BWP
  VO --> PA
  VO --> BL
  VO --> RL
  VO --> FS
  RL --> AC
  OSL --> RL
  OSL --> PA
  PA --> MAP
  CO --> GP
  VO --> KINDS
```

依赖全部是「只读工具」：`mapping.js` 提供唯一一处格式翻译与四条冻结硬规则，`stripCode` 提供等长替换的代码剥离，`toPosix` 统一路径分隔符。本层不引入任何执行/网络/进程能力，因此可以被单元测试逐条钉死。

## 导出 API 一览

| 导出 | 类型 | 作用 |
| --- | --- | --- |
| `OUTPUT_PROBLEM_KINDS` | 冻结数组 | 全部问题类别词表，消费方按 `kind` 分派，禁止匹配 `message` 文本 |
| `collectOutput({ docsDir })` | 函数 | 递归收集 `.md` 页清单 + 读四个 JSON，坏文件变 problem 而不抛异常 |
| `bodyLength(text)` | 函数 | 去掉标题行与空白后的正文字符数，用于识别「只有标题的空壳页」 |
| `relativeLinks(text)` | 函数 | 提取正文里的相对 markdown 链接目标（跳过外链/锚点/data URI） |
| `buildWritePlan({ docsDir, componentFiles, overviewName, repoRoot })` | 函数 | `collectOutput` + `mapFsoftOutput`，产出 `{ collected, mapped }` |
| `pageAliases(pages)` | 函数 | 引擎页名 ↔ 正文写法不一致时的别名表（唯一命中才生效） |
| `overviewStaleLinks({ overviewText, pages, moduleTree })` | 函数 | overview 里指向「已不存在页面」的链接清单 |
| `validateOutput({ docsDir, repoRoot, componentFiles, overviewName })` | 函数 | 六类判据合并成 `{ ok, problems, mapped, collected, stats }`，不抛、不修 |

## 数据流：从 docs 目录到写集计划

```mermaid
sequenceDiagram
  participant N as native-run
  participant O as output.js
  participant M as mapping.js
  participant G as quality-gate
  participant P as proofread

  N->>O: validateOutput({docsDir, repoRoot})
  O->>O: collectOutput：listMarkdownPages 递归收页
  O->>O: readJsonIfExists × 4（metadata/module_tree/first_module_tree/update_record）
  O->>M: mapFsoftOutput({pages, moduleTree, componentFiles, metadata, updateRecord, fileExists})
  M-->>O: {entry, articles, unmapped, meta, updateRecord, warnings}
  O->>O: 六类判据逐条判定，push problem
  O-->>G: {ok, problems, mapped, collected, stats}
  G->>G: problems → defect / degradation 分流
  G-->>P: defects 里的 dead-link 源页
  P->>P: 改写失效链接后重新判门
```

## 关键机制

### 目录读取与页清单收集

`collectOutput` 是**只读且不抛**的入口：任何读取失败都转成 problem。页清单由 `listMarkdownPages` 递归收集，并刻意跳过两类目录：

- `temp/`：引擎的工作文件（依赖图、引用索引、artifact 索引），不是文章；
- 以 `.` 开头的隐藏目录。

递归是必需的——`hierarchical` 布局会把子模块页放进子目录（`<父模块路径>/<模块名>.md`），只扫根目录会漏掉整棵子树。路径统一转 POSIX 并排序，保证判定结果稳定可复现。

四个 JSON 的读取口径不同：

| 文件 | 必需性 | 缺失时 | 解析失败时 |
| --- | --- | --- | --- |
| `metadata.json` | 必需 | `missing-metadata` | `bad-json` |
| `module_tree.json` | 必需 | `missing-module-tree` | `bad-json` |
| `first_module_tree.json` | 可选（仅增量有意义） | 静默忽略 | `bad-json` |
| `update_record.json` | 可选（全量首轮本来就没有） | 静默忽略 | `bad-json` |

「存在但坏了」永远要报——引擎写坏了东西，不能因为「文件可选」就吞掉。

### 问题类别词表

`OUTPUT_PROBLEM_KINDS` 是稳定、可机读的词表；`validateOutput` 内部对未登记类别直接 `throw`，因此新增类别必须同时登记词表，否则立刻暴露接线错误。

| kind | 含义 | 上层处置（阶段 3） |
| --- | --- | --- |
| `missing-docs-dir` | 引擎没产出 docs 目录 / 目录不可读 | defect |
| `missing-metadata` | 缺 `metadata.json`，无法确定 commit / layout | defect |
| `missing-module-tree` | 缺 `module_tree.json`，无法确定归属与 `source_files` | defect |
| `empty-module-tree` | `module_tree.json` 是 `{}`，归属证据整体缺失 | **degradation**（页照写，基线不得推进） |
| `bad-json` | JSON 存在但不可解析（也用于「页不可读」） | defect |
| `entry-missing` | 没有 `overview.md`，即没有 `CodeWiki.md` 入口 | defect（整批不可入库） |
| `empty-body` | 页面除标题外没有正文 | defect |
| `article-missing` | 模块树里有模块，但没有对应页 | defect |
| `unmapped-page` | 页在 docs 里，但映射不到 wiki 的任何位置 | defect |
| `source-missing` | `source_files` 指向的文件在仓库里不存在 | defect |
| `dead-link` | 正文相对链接指向计划外的页面 | defect |

`empty-module-tree` 是唯一被设计为降级的类别：whole-repository 模式下 FSoft 本来就把模块树留成 `{}`，页是真的、内容是真的，只是无法归属，因此「可入库但增量 ownership 不可信」。

### 页名别名：`pageAliases` 与核心 `add`

引擎给页文件命名的约定与正文里写链接的习惯存在三处固定分歧，不认别名时链接看起来像死链，其实是同一页：

1. **模块名带扩展名**：页名 `X.ts.md`，正文常写 `X.md`；
2. **子模块页加父前缀**：页名 `<dir>/<dir>_Y.md`，正文常写 `<dir>/Y.md`；
3. **落地名是 kebab-case**：`llama_and_llm_management.md` 落地成 `llama-and-llm-management.md`（`moduleSlug`），正文常写下划线原名。

核心逻辑就在内部的 `add(alias, page)`：

```mermaid
flowchart TD
  A["候选别名 alias + 真实页 page"] --> B{"real.has(alias)？"}
  B -->|"是"| SKIP["直接返回：以真实页为准，不覆盖"]
  B -->|"否"| C["candidates[alias].add(page)"]
  C --> D{"该别名命中几个真实页？"}
  D -->|"恰好 1 个"| OUT1["进别名表：alias → page"]
  D -->|"≥ 2 个"| OUT2["丢弃该别名"]
```

`add` 的两个条件缺一不可：**别名不得与真实页同名**（真实页优先，无需覆盖），**命中必须唯一**。唯一性是硬要求——同一目录里同时有 `X.ts.md` 与 `X.js.md` 时无法判定 `X.md` 指哪一篇，猜一个会把「链接断了」静默改写成「连接到另一篇」，比如实报死链更糟。

反过来，名字只是相近（如 `client_interface_layer.md` 与 `worktree_client_interface_layer.md`）不构成别名：那是上游真的写了不存在的页，必须如实报出来。

### 链接解析：`relativeLinks` 与死链判定

`relativeLinks` 只收「相对目标」：跳过 `#锚点`、跳过带 scheme 的外链（`http:` / `mailto:` / `data:` 等），并把反斜杠统一成 `/`。

它先对全文调用 `stripCode` 做**等长替换**再匹配，所以代码块与行内代码里的 `[文字](x.md)` 不会被当成引用，而匹配偏移仍与原文一一对应。这条不是洁癖：本仓库自己的文章就在讲链接形态，真机 job-mw32wsci-h 因此把语法示例判成死链、整轮从 `done` 掉成 `partial`。

死链判定在 `validateOutput` 的第 6 条判据里，判定顺序即「豁免顺序」：

```mermaid
flowchart TD
  S["页面里的相对链接 target"] --> R["resolve：按所在目录 join + normalize"]
  R --> E{"resolved 为空？"}
  E -->|"是"| OK["跳过"]
  E -->|"否"| UP{"以 ../ 开头？"}
  UP -->|"是"| OK2["跳过：指向仓库源文件，交给阶段 3 的 source 校验"]
  UP -->|"否"| ROOT{"是根目录 README.md / overview.md？"}
  ROOT -->|"是"| OK3["命中：别名到 WIKI_ENTRY（CodeWiki.md）"]
  ROOT -->|"否"| ALIAS{"别名表命中，且该页真的会落地？"}
  ALIAS -->|"是"| OK4["命中"]
  ALIAS -->|"否"| PLAN{"在计划页集合或落地页集合里？"}
  PLAN -->|"是"| OK5["命中"]
  PLAN -->|"否"| MD{"以 .md 结尾？"}
  MD -->|"是"| DEAD["push dead-link"]
  MD -->|"否"| OK6["跳过"]
```

两个容易踩错的细节：

- **命中集合只认「本次真的会落地」的页**。这里曾经额外认 `collected.pages`（原始 docs 里存在的页名），于是「页在产物里、但没被映射进落地方案」被当成命中放过——那正是真死链：页面不会出现在 wiki 里。
- **别名命中后仍要按计划页/落地页判一次**，否则「别名指向一篇没进落地方案的页」也会被放过。根页别名（`README.md` / `overview.md` → `CodeWiki.md`）是例外：它天然存在，入口缺页由单独的 `entry-missing` 负责，不该再报一次死链（真机 `testing_fixtures.md` 引用 `./README.md` 就是这样被误判的）；且只豁免**根目录**下这两个名字，`sub/README.md` 仍按真实目标校验。

落地目录是扁平的（`.codewiki/modules/*.md` 与根 `CodeWiki.md`），所以落地名按 `basename` 认。

### overview 陈链检测：`overviewStaleLinks`

上游的 `reusable_overview()` 只判「空页 / 未完成的 reading preamble」，**链接正确性不在判据里**。聚类重构后模块改名，旧 overview 的链接会指向已经消失的页，而引擎每轮都判它「可复用」而跳过重建——真机 dsh-git-worktree 的 overview 有 6 条指向树外模块的链接，Git 史证明那些页在上一版聚类里真实存在过。

判据是可证伪的：overview 里每个 `.md` 链接目标都必须落在当前页集合里（含 `pageAliases` 认的命名别名），否则进返回值。两个前置豁免：

- `moduleTree` 为空（whole-repository 模式）时直接返回空数组——没有权威模块名，判不出对错，不能凭猜测删页；
- 解析后以 `../` 开头的目标不判（不在 docs 内）。

消费方是增量决议：命中陈链时删掉 overview 并**转全量重建**，因为留着它，全量与增量都会因「可复用」而跳过重建。

### 正文长度：`bodyLength`

去掉首个标题行后，把剩余内容压掉所有空白再计字符数。判据是 `=== 0` 即「只有标题的空壳页」——这类页写进 wiki 就是空壳，必须报 `empty-body`。

## 与其他阶段的边界

```mermaid
graph LR
  subgraph S2["阶段 2（本模块）"]
    P1["页在不在"]
    P2["正文空不空"]
    P3["链接目标在不在计划内"]
    P4["source_files 指向的文件是否存在"]
  end
  subgraph S3["阶段 3（quality-gate）"]
    Q1["frontmatter 唯一闭合"]
    Q2["代码围栏成对"]
    Q3["落地后跨页链接重写与校验"]
    Q4["写集冲突 / 类型与位置匹配"]
    Q5["基线可推进性"]
  end
  S2 -->|"problems + mapped + collected"| S3
```

明确「不在这里做」的事，是防止本层膨胀成第二个引擎的安全边界：

- 不重新聚类、不做图 diff、不改写文章正文——FSoft 已经算完了；
- 不臆造 `source_files`（沿用 `mapping.js` 的证据规则，`componentFiles` 显式映射不受存在性过滤，组件 id 推导出的路径才过 `fileExists`）；
- 不因为「产物看起来差不多」就把 problem 降级成 warning——缺页就是缺页，上层据此判 `partial`；静默吞掉会让 wiki 少一篇而没人知道；
- 不修任何东西：`validateOutput` 只返回判定，修复在 `proofread.js`（正文链接）与 `apply-plan.js`（存量体检）里做。

## 下游消费者

| 消费者 | 使用的导出 | 用途 |
| --- | --- | --- |
| `quality-gate.js::gateNativeOutput` | `validateOutput`、`bodyLength`、`pageAliases` | 产物自洽复用本层判定；别名表并入 `pageMap` 做落地链接重写 |
| `native-run.js::runNativeJob` | `overviewStaleLinks` | 增量决议时检测 overview 陈链，命中则删页并转全量 |
| `proofread.js::deadLinkSources` | （间接）`dead-link` / `article-contract` 问题 | 挑出有失效链接的源页做语义校对 |
| `mapping.js::findMissingModuleDocs` | （对偶）缺页判定 | 与本层 `article-missing` 同口径，用于增量前的水合检查 |

`collected` 被原样带出给阶段 3，理由是可追溯性：质量门要读 `metadata.generation_info.commit_id` 判「产物对应哪个 commit」，让它自己再读一遍 docs 目录等于把「一次读」变成「两次读」，两次之间目录可能被改，判据就漂移了。

## 运行环境与配置

本模块是纯 ESM 的 Node 侧代码，无额外依赖：

- `package.json` 声明 `"type": "module"`、`"engines": { "node": ">=24.9.0", "dsh": ">=0.2.0-rc.0" }`，本层只用到 `node:fs` / `node:path`；
- 运行期唯一相关的配置来自插件设置 `nativeEngine`（开启原生通道）与 `articleLanguage`，但本层不读配置——语言与路径都由 `native-run.js` 通过 `docsDir` / `payload` 传入；
- 构建、打包与安装脚本见 [build_and_config.md](build-and-config.md)。

## 扩展与维护指南

新增一条问题类别时按此顺序改，缺一步就会在运行期炸掉或静默失效：

1. 在 `OUTPUT_PROBLEM_KINDS` 追加 `kind`（只允许追加，消费者按 `kind` 分派）；
2. 在 `validateOutput` 里用内部 `push(kind, detail, extra)` 上报——未登记类别会立刻 `throw`；
3. 在 `quality-gate.js` 的 `GATE_DEFECT_KINDS` / `GATE_DEGRADATION_KINDS` 里补映射，否则会被兜底记成 `article-contract` 的「未映射的产物问题」并逼这里补齐；
4. 若涉及判定口径变化，同步更新 `proofread.js` 与 `apply-plan.js` 的对应分支。

改动本层前请先确认三件事没有被动摇：**只读不抛**（坏输入变 problem）、**不静默丢弃**（滑掉的页 = wiki 少一篇而无人知道）、**不降级**（缺陷不许变成 warning）。
