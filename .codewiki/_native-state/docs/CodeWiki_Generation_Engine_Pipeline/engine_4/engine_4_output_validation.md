# 产物校验、链接校对与受管进程树终止（engine_4_output_validation）

本模块属于 [CodeWiki 生成引擎流水线](../../CodeWiki_Generation_Engine_Pipeline.md) 的「阶段 2：产物解析与自洽校验」层，位于 [engine_4](../engine_4.md) 之下。它把 FSoft 原生引擎写出的 `docs` 目录读成可机读的结构化事实，按冻结的映射规则生成 cw 写集计划，并以稳定的问题类别判定产物是否自洽；同时提供两项配套能力：对幻觉死链正文进行语义校对，以及可靠终止引擎派生的整棵子进程树。

模块刻意保持「薄」：不重新聚类、不做图 diff、不改写文章事实、不臆造 `source_files`，也不把问题降级成警告。它只负责把「产物自身是否成立」钉死成可测试、可分派的结论，然后把裁决交给阶段 3 的质量门与落地器。

## 模块定位与阶段边界

| 阶段 | 职责 | 代表模块 | 与本模块的关系 |
| --- | --- | --- | --- |
| 阶段 0/1 | 映射规则冻结、协议与引擎启动 | [engine.md](../engine.md)、[engine_2.md](../engine_2.md)、[engine_4_entry_protocol.md](engine_4_entry_protocol.md) | 提供 `mapFsoftOutput`、`moduleSlug`、`WIKI_ENTRY`、`stripCode` |
| 阶段 1C/2 | 产物读取、映射、自洽校验、校对、进程树终止 | **本模块** | 产出 `problems` 列表与写集计划 |
| 阶段 3 | 目标格式闸门、渲染、基线、写盘 | [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md](../../Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md)、[engine.md](../engine.md) | `gateNativeOutput` 消费 `validateOutput` 的 `collected`/`mapped`/`problems` |
| 编排 | 编译裁决链、增量决议、受管状态 | [engine_3/engine_3_native_run.md](../engine_3/engine_3_native_run.md) | 按 `validate → proofread → gate → apply` 顺序调用 |

与阶段 3 的分界线：本模块只判「产物自身是否自洽」（页在不在、正文空不空、链接指向的东西在不在计划内）。frontmatter、锚点、代码围栏、写集冲突这类**目标格式**的闸门属于阶段 3 的 `quality-gate.js` 与 `article-contract.js`。

## 核心组件总览

| 文件 | 关键导出 | 核心作用 |
| --- | --- | --- |
| `lib\engine\output.js` | `OUTPUT_PROBLEM_KINDS`、`collectOutput`、`bodyLength`、`relativeLinks`、`buildWritePlan`、`pageAliases`（含内部 `add`）、`overviewStaleLinks`、`validateOutput` | 读取 docs 目录、委托映射、输出可机读的 `problems` |
| `lib\engine\process-tree.js` | `isAlive`、`terminateProcessTree` | 探测 pid 存活并按平台终止整棵受管子进程树 |
| `lib\engine\proofread.js` | `DEFAULT_MAX_PAGES`、`DEFAULT_CONCURRENCY`、`deadLinkSources`、`listPageNames`、`buildProofreadPrompt`、`parseProofreadReply`、`proofreadPages`、`missingLinksOf` | 用模型把「链到不存在页面」的正文链接改对或降级 |

其中模块树标记的 `lib\engine\output.js::add` 是 `pageAliases` 内部的候选别名登记函数：`add(alias, page)` 在别名与真实页同名时以真实页为准，否则把 `alias → page` 收进候选集合；最终只有**唯一命中**的别名才会进入返回的 `Map`，歧义别名一律丢弃，避免把「链接断了」静默改写成「连接到另一篇」。

## 架构与依赖关系

```mermaid
flowchart TB
  subgraph Upstream["上游输入"]
    FSOUT["FSoft 原生引擎输出的 docs 目录"]
    CFG["componentFiles 与 repoRoot"]
  end

  subgraph ThisModule["engine_4_output_validation"]
    COLLECT["output.js::collectOutput"]
    PLAN["output.js::buildWritePlan"]
    VALIDATE["output.js::validateOutput"]
    ALIAS["output.js::pageAliases 与 add"]
    LINKS["output.js::relativeLinks"]
    DEAD["proofread.js::deadLinkSources"]
    PROOF["proofread.js::proofreadPages"]
    TREE["process-tree.js::isAlive 与 terminateProcessTree"]
  end

  subgraph Deps["共享依赖"]
    MAP["mapping.js::mapFsoftOutput / moduleSlug / WIKI_ENTRY"]
    CONTRACT["article-contract.js::stripCode"]
    GITPATHS["git-paths.js::toPosix"]
    WIKILINKS["wiki-links.js::scanPageLinks / isExternalTarget"]
  end

  subgraph Downstream["下游消费者"]
    GATE["quality-gate.js::gateNativeOutput"]
    NATIVE["native-run.js::runNativeJob"]
    CLIENT["client.js::runEngine"]
  end

  FSOUT --> COLLECT --> PLAN --> VALIDATE
  COLLECT --> VALIDATE
  CFG --> PLAN
  CFG --> VALIDATE
  PLAN --> MAP
  ALIAS --> VALIDATE
  ALIAS --> GATE
  LINKS --> VALIDATE
  LINKS --> DEAD
  MAP --> PLAN
  MAP --> ALIAS
  CONTRACT --> LINKS
  GITPATHS --> ALIAS
  GITPATHS --> DEAD
  WIKILINKS --> PROOF
  VALIDATE --> GATE
  VALIDATE --> NATIVE
  GATE --> DEAD --> PROOF
  PROOF --> GATE
  TREE --> CLIENT
  CLIENT --> NATIVE
```

跨模块引用说明：

- 映射规则（四条硬规则、`source_files` 证据、`WIKI_ENTRY`、`moduleSlug`）集中在 [engine_2.md](../engine_2.md) 覆盖的 `mapping.js`，本模块不重复实现；契约结果结构见 [engine_2.md](../engine_2.md) 的 `contract.js`。
- `stripCode` 来自 [engine.md](../engine.md) 覆盖的 `article-contract.js`；`applyNativeOutput` 的写盘/回滚语义也在 [engine.md](../engine.md)。
- `gateNativeOutput`、`toQualityIssues`、`isWikiOnly`、`scanPageLinks`、`isExternalTarget`、`toPosix` 见 [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md](../../Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md)。
- `runEngine` 的引擎协议与静默/超时检测见 [engine.md](../engine.md) 与 [engine_4_entry_protocol.md](engine_4_entry_protocol.md)；Python 侧补丁见 [engine_4_runtime_patches.md](engine_4_runtime_patches.md)。
- 宿主侧任务取消入口（`index.js::cancel`、`onAbort`）见 [Extension_UI,_Command_Controller,_and_Host_Integration/index.js.md](../../Extension_UI,_Command_Controller,_and_Host_Integration/index.js.md)：`cancel(jobId)` 本身不直接杀进程，而是把任务标成 `cancelRequested`、记一条「将在本轮收尾」的日志，并对该任务的执行器调用 `AbortController.abort()`（排队中且还没有执行器的任务立即判 `cancelled` 落盘）。

## 产物读取与校验流程

### 入口与结构化事实采集

`collectOutput({ docsDir })` 只读、不抛：坏输入统一变成 `problems`。它返回 `{ docsDir, exists, pages, json, problems }`，其中 `json` 固定含四个字段：

| 字段 | 文件 | 必需性 | 用途 |
| --- | --- | --- | --- |
| `metadata` | `metadata.json` | 必需 | `generation_info.commit_id` 与布局判定的事实来源 |
| `moduleTree` | `module_tree.json` | 必需 | 模块归属与 `source_files` 证据 |
| `firstModuleTree` | `first_module_tree.json` | 可选 | 仅在增量场景有意义，存在但坏 JSON 仍报 `bad-json` |
| `updateRecord` | `update_record.json` | 可选 | 全量首轮本来就没有，存在但坏 JSON 仍报 `bad-json` |

`listMarkdownPages` 递归收集 docs 下所有 `.md` 页（POSIX 相对路径、已排序），跳过隐藏目录和 `temp/` 工作目录；因为 hierarchical 布局会把子模块页放在子目录，只扫根目录会漏掉整棵子树。`readJsonIfExists` 会剥离 UTF-8 BOM；可选文件缺失不报问题，但**任何文件只要存在且不可解析，必定报 `bad-json`**。

### 问题类别词表（`OUTPUT_PROBLEM_KINDS`）

上层按 `kind` 分派，不得依赖 `detail` 文本匹配。`validateOutput` 的 `push` 会对未登记类别直接抛错，防止问题类别悄悄扩散。

| `kind` | 触发条件 | 语义 |
| --- | --- | --- |
| `missing-docs-dir` | 未提供 `docsDir` 或目录不可读 | 引擎没有产出可用目录 |
| `missing-metadata` | 缺 `metadata.json` | 无法确定 commit/layout |
| `missing-module-tree` | 缺 `module_tree.json` | 无法确定归属与 `source_files` |
| `empty-module-tree` | `module_tree.json` 为 `{}` 且页数大于 1 | whole-repository 模式正常产物，但归属证据整体缺失 |
| `bad-json` | JSON 不可解析，或 md 页读取失败 | 引擎写坏了文件 |
| `entry-missing` | 没有 `overview.md` | 没有 `CodeWiki.md` 入口 |
| `empty-body` | 页面除标题外没有正文 | 写进 wiki 就是空壳 |
| `article-missing` | 模块树含某模块但未产出对应页 | 由 `mapping.js` 的 warning 升级而来 |
| `unmapped-page` | 页在 docs 里但映射不到 wiki | 写集会少一篇 |
| `source-missing` | 提供了 `repoRoot` 且 `source_files` 指向文件不存在 | 增量 ownership 会静默错位 |
| `dead-link` | 正文相对链接指向计划外文件 | 产物内部链接失效 |

### `validateOutput` 校验流水线

```mermaid
flowchart TD
  START["validateOutput 入口"] --> BUILD["buildWritePlan 读 docs 并调用 mapFsoftOutput"]
  BUILD --> EXISTS{"collected.exists"}
  EXISTS -->|否| EARLY["返回 ok false 与空 stats"]
  EXISTS -->|是| ENTRY{"mapped.entry 存在"}
  ENTRY -->|否| P1["push entry-missing"]
  ENTRY -->|是| P1
  P1 --> EMPTY{"moduleTree 为空对象且页数大于 1"}
  EMPTY -->|是| P2["push empty-module-tree 证据降级"]
  EMPTY -->|否| P2
  P2 --> SETS["构造 plannedPages landedPages 与 pageAliases"]
  SETS --> BODIES["逐页读正文并计算 bodyLength"]
  BODIES --> BODYEMPTY{"bodyLength 为 0"}
  BODYEMPTY -->|是| P3["push empty-body"]
  BODYEMPTY -->|否| P3
  P3 --> UNMAPPED["遍历 mapped.unmapped 报 unmapped-page"]
  UNMAPPED --> MISSING["遍历 mapped.warnings 中含未产出的项报 article-missing"]
  MISSING --> SRCOK{"提供了 repoRoot"}
  SRCOK -->|是| SRC["逐条校验 sourceFiles 是否存在"]
  SRCOK -->|否| DEAD
  SRC --> DEAD["遍历 bodies 与 relativeLinks 判死链"]
  DEAD --> OK{"problems 为空"}
  OK -->|是| DONE["返回 ok true 与 collected mapped stats"]
  OK -->|否| PARTIAL["返回 ok false 供上层判 partial"]
```

关键判定细节：

1. **`bodyLength(text)`**：剥离 BOM 后按行切分，跳过第一条 `#`～`######` 标题行，剩余内容去掉全部空白后的字符数。为 0 即判 `empty-body`。
2. **`relativeLinks(text)`**：先用 `stripCode` 对代码块与行内代码做**等长空白替换**，再以 `/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g` 提取目标。跳过纯锚点 `#...` 与带协议头的外链（`http:`、`mailto:`、`data:` 等），反斜杠统一替换为 `/`。等长替换保证匹配偏移与原文一一对应，避免文章里讲解 markdown 链接语法示例（方括号包链接文字、圆括号包目标路径）时被误判成死链。
3. **计划页与落地页双集合**：`plannedPages` 收录 `mapped.entry.source` 与每条 `mapped.articles[].source`；`landedPages` 收录对应 `wikiPath` 的 basename（落地目录是扁平的 `.codewiki/modules/*.md` 与根 `CodeWiki.md`）。只认「本次真的会落地」的页，不认 `collected.pages`——页在产物里却没进映射方案时，链接目标确实不会出现在 wiki 里，就是真死链。
4. **别名判定**：`ROOT_PAGE_ALIASES = new Set(['README.md', 'overview.md'])` 仅豁免根目录下这两个历史入口别名（命中即视为指向 `WIKI_ENTRY`，入口缺页由 `entry-missing` 单独负责）；子目录里的 `README.md` 仍按真实目标校验。`pageAliases` 负责引擎命名与正文写法不一致的三类固定分歧，且别名命中后仍要复查 `plannedPages`/`landedPages`。
5. **跨目录与外链豁免**：解析后以 `../` 开头的链接指向仓库源文件，交给阶段 3 的 source 校验；仅当解析目标以 `.md` 结尾且未命中任何合法集合时才报 `dead-link`。
6. **`collected` 原样带出**：`validateOutput` 的返回值包含 `collected`，让阶段 3 直接读取 `metadata.generation_info.commit_id` 判产物对应哪个 commit，避免二次读目录造成判据漂移。
7. **`overviewStaleLinks`**：独立辅助检查，针对 overview 正文里指向不存在页面的 `.md` 链接；在 `moduleTree` 为空（whole-repository 模式）时返回空数组，因为缺少权威模块名不能凭猜测删页。它解决的是「聚类重构后模块改名，旧 overview 的链接失效却仍被判可复用」的问题。

### `pageAliases` 的三类命名分歧

引擎给页文件命名遵循三条约定，正文跨页链接写的却是模块名，两者不一致时看起来像死链：

1. 模块名带扩展名时页名保留扩展名：`X.ts.md`，正文常写成 `X.md`。
2. 子模块页会加父模块前缀：`<dir>/<dir>_Y.md`，正文常写成 `<dir>/Y.md`。
3. 落地文件名是模块名的 kebab-case：`llama_and_llm_management.md` 落地为 `llama-and-llm-management.md`（由 `moduleSlug` 决定），正文常写下划线原名。

`add(alias, page)` 只登记不与真实页同名的候选；`pageAliases` 最终只保留候选集合大小为 1 的别名。仅名字相近（如 `client_interface_layer.md` 与 `worktree_client_interface_layer.md`）不构成别名，必须如实报死链。

## 语义校对：修正文而非放宽判据

`proofread.js` 只处理一类问题：**跨页链接目标不存在**。这是模型幻觉中唯一可以仅凭「本页原文 + 真实页名清单」就修对的问题；正文事实错误需要读源码重写，不在校对范围。校对后的正文仍须重新过质量门，改不掉就照旧判 `partial`，绝不在渲染期或终态豁免缺页/死链。

`lib\engine\native-run.js` 的编排是：先跑一次门取死链源页 → 校对 → 若有改写则**再次跑门** → 用第二次的门报告驱动落盘。

```mermaid
sequenceDiagram
  participant NATIVE as native-run.js
  participant GATE as quality-gate.js
  participant DEAD as proofread.js::deadLinkSources
  participant PROOF as proofread.js::proofreadPages
  participant CHAT as 单轮文本生成 chat
  participant DISK as docs 目录

  NATIVE->>GATE: gateNativeOutput(docsDir)
  GATE-->>NATIVE: report.defects
  NATIVE->>DEAD: deadLinkSources(report.defects)
  DEAD-->>NATIVE: 源页列表按 POSIX 排序
  NATIVE->>PROOF: proofreadPages(docsDir, sources, chat, maxPages, concurrency, signal)
  PROOF->>DISK: listPageNames 递归列真实页名
  loop 并发出队（至多 concurrency 个 worker）队列内每页且未取消
    PROOF->>DISK: 读取 source 原文
    PROOF->>PROOF: missingLinksOf 找失效链接
    PROOF->>CHAT: buildProofreadPrompt 含原文 清单 失效目标
    CHAT-->>PROOF: PAGE 包裹的回复
    PROOF->>PROOF: parseProofreadReply 与 frontmatter 保护
    PROOF->>PROOF: 再次 missingLinksOf 确认失效数下降
    PROOF->>DISK: writeFileSync 改写正文
  end
  PROOF-->>NATIVE: checked changed failed notes
  NATIVE->>GATE: 若有 changed 则重新判门
```

组件契约：

- **`deadLinkSources(problems)`**：同时认两种来源——`kind === 'dead-link'`（output.js 判原始页之间的引用），以及 `kind === 'article-contract' && issue === 'dead-link'`（质量门把落地后契约层的死链统一改名后的形态）。只认前者会漏掉 `[[...]]` 与落地 slug 的检查路径。
- **`listPageNames(docsDir)`**：与 `collectOutput` 的页枚举口径一致，递归收集 `.md`，跳过隐藏目录与 `temp/`。
- **`buildProofreadPrompt`**：同时给出本页原文、真实页名清单、门报出的失效目标；要求只改链接、不改叙述/标题/代码块/表格/锚点/frontmatter；失效目标有对应真实页则改成相对路径，否则降级为纯文字（保留措辞去掉 `[]()`）；无需改动时输出 `NO_CHANGE`。返回格式为 `<PAGE>` 包裹的完整正文。
- **`parseProofreadReply(reply)`**：提取 `<PAGE>...</PAGE>` 段并识别末尾 `NO_CHANGE`；返回 `{ ok, unchanged, text }`。
- **`proofreadPages`**：默认 `DEFAULT_MAX_PAGES = 6`，并发度由 `concurrency`（默认 `DEFAULT_CONCURRENCY`）控制，非正整数直接抛 `RangeError`（否则 worker 数为 0 会静默不校对任何页）；启动 `min(concurrency, queue.length)` 个 `worker` 并发出队，每页只写自己的文件，全部结束后按 `queue` 顺序合并结果，输出顺序与串行一致。每篇一次模型请求；只处理 `knownSet` 中存在且 `missingLinksOf` 非空的页。安全性闸门有两道：若原文有 frontmatter 而结果缺 frontmatter，保留原文；若校对后失效链接数没有**严格减少**（`after.length >= missing.length`），保留原文。返回结果 `{ checked, changed, failed, notes }`。
- **`missingLinksOf(text, source, knownSet)`**：与质量门同源的判据，同时识别标准 markdown 链接（方括号包文字、圆括号包目标，经 `scanPageLinks` 提取）与 `[[x]]` / `[[x|文字]]` 两种语法；使用 `stripCode` 忽略代码里的示例；`isExternalTarget` 排除协议外链；对省略 `.md` 的 wiki 词条目标补 `.md` 再判；任一候选写法命中 `knownSet` 即算有效；忽略指向 `../` 的仓外目标。

## 受管进程树终止

FSoft 的 Python 进程会派生子进程（flake8、find，以及某些后端 fork 的 claude/codex）。只 kill 直接子进程的 pid 会留下孤儿进程继续消耗 token，在宿主表现为「任务已取消，但机器上还挂着 python」。本层只做终止一件事，不做启动、不碰协议与 stdout。

`isAlive(pid)` 用 `process.kill(pid, 0)` 做存在性探测：不抛错视为存活（含僵尸，仍算占用）；`ESRCH` 视为已退出；`EPERM` 视为存在但无权限，仍算存活；非正整数直接返回 `false`。

```mermaid
flowchart TD
  A["terminateProcessTree(pid, options)"] --> B{"pid 为正整数"}
  B -->|否| NOOP["返回 ok true, method noop"]
  B -->|是| C{"isAlive(pid)"}
  C -->|否| EXITED["返回 ok true, method already-exited"]
  C -->|是| WIN{"Windows"}
  WIN -->|是| TK["taskkill /T /F /PID pid"]
  TK --> W1["waitForDeath 1000ms"]
  W1 --> WRES["返回 ok 与 method taskkill"]
  WIN -->|否| TERM["process.kill(-pid, SIGTERM) 失败则退化 kill(pid)"]
  TERM --> WAIT["waitForDeath graceMs 默认 3000ms"]
  WAIT --> DIED{"根进程已退出"}
  DIED -->|是| SRES["返回 ok true, method sigterm"]
  DIED -->|否| KILL["process.kill(-pid, SIGKILL) 失败则退化 kill(pid)"]
  KILL --> W2["waitForDeath 1000ms"]
  W2 --> KRES["返回 ok 与 method sigkill"]
```

平台与契约要点：

- Windows 没有进程组信号，使用 `taskkill /T /F /PID`（`/T` 递归整棵树，`/F` 强制，避免 GUI/无控制台进程不响应）；`run()` 以 `windowsHide: true` 与 `stdio: 'ignore'` 启动，返回 `{ code, error }`。
- POSIX 依赖 `spawn` 时使用 `detached: true` 建立独立进程组（见 [engine.md](../engine.md) 的 `runEngine`），`process.kill(-pid)` 可一次性打整组；若子进程没有独立进程组，捕获异常并退化为只打自身 pid。
- `waitForDeath` 以 25ms 步长轮询 `isAlive` 直到超时；SIGTERM 宽限默认 `graceMs = 3000`。
- 返回值 `{ ok, rootAlive, method }` 中 `ok = false` 表示根进程在超时后仍存活，调用方（`runEngine` 的 `killTree`）会记录 `根进程仍存活` 诊断，而不是假装取消成功。
- 运行环境要求见根目录 `package.json`：ESM（`"type": "module"`），Node `>=24.9.0`。

## 判定不变量与真机依据

这些规则多数来自真机事故的复盘，改动时须保持可证伪性：

1. **缺页不降级**：不因为「产物看起来差不多」把 problem 降级成 warning；缺页就是缺页，上层据此判 `partial`。静默吞掉缺失会让 wiki 少一篇而无人知晓。
2. **代码不是链接**：`stripCode` 等长替换防止文章里讲解 `[文字](x.md)` 语法示例时被判死链（真机 `job-mw32wsci-h` 曾因此从 `done` 掉成 `partial`）。
3. **根页别名不重复报**：`./README.md` / `./overview.md` 指向 `CodeWiki.md` 入口，入口缺失由 `entry-missing` 负责，不在死链检查里再报一次（真机 `job-mvzbcw87-0`、`testing_fixtures.md`）。
4. **别名歧义不猜**：同目录同时存在 `X.ts.md` 与 `X.js.md` 时不生成 `X.md` 别名；猜一个等于把断链静默改写成错链。
5. **校对不修判据**：`proofreadPages` 只写回「失效链接数严格下降且保留 frontmatter」的结果，其余保留原文，由质量门如实上报；`concurrency` 非正整数时直接抛 `RangeError`，不允许静默跳过全部页。
6. **终止必须整树**：`terminateProcessTree` 负责孙进程回收，`ok=false` 时由调用方显式报错。
7. **只读与不抛**：`collectOutput`、`validateOutput` 均不抛异常（未登记的问题类别除外），坏文件一律转成 `problems`；唯一会写盘的是 `proofreadPages` 对失效链接的正文修订。

## 与其他模块文档的衔接

- 阶段 3 如何把本模块的 `problems` 分流成 `defects` / `degradations`、`empty-module-tree` 为何映射为降级而非缺陷、渲染期如何复用 `pageAliases`：见 [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md](../../Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md) 与 [engine.md](../engine.md)。
- `runEngine` 如何在超时/静默/取消/结果宽限时调用 `terminateProcessTree`：见 [engine.md](../engine.md) 与 [engine_4_entry_protocol.md](engine_4_entry_protocol.md)。
- `runNativeJob` 如何把校对插入 `gate → proofread → gate → apply` 裁决链：见 [engine_3/engine_3_native_run.md](../engine_3/engine_3_native_run.md)；`validateEngineResult` 的结果契约见 [engine_2.md](../engine_2.md)。
- 宿主侧配置、取消请求与工具注册：见 [Extension_UI,_Command_Controller,_and_Host_Integration.md](../../Extension_UI,_Command_Controller,_and_Host_Integration.md) 及其 [index.js 子页](../../Extension_UI,_Command_Controller,_and_Host_Integration/index.js.md)。
