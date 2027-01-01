---
title: 执行输出与进程存活性支持
type: module
source_files:
  - lib/engine/output.js
  - lib/engine/process-tree.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Generation_and_Quality_Pipeline/engine_javascript_orchestration_and_quality/Engine_Execution_Orchestration/Execution_Output_and_Process_Liveness_Support.md
---
# 执行输出与进程存活性支持

## 简介与目的

本模块为原生引擎执行编排提供两项彼此独立、但同为「严格裁决链」地基的支持能力，由两个文件组成：

- `lib\engine\output.js`（迁移阶段 2）：把 FSoft Python 引擎产出的 `docs` 目录读成**结构化事实**，交给 `mapping.js` 的四条冻结映射规则，最后把「产物自身是否自洽」判成可机读的 `problems` 列表。核心入口为 `collectOutput`、`buildWritePlan`、`validateOutput`、`pageAliases`、`overviewStaleLinks`、`bodyLength`、`relativeLinks`。
- `lib\engine\process-tree.js`（阶段 1C 第 3 条 / 阶段 2 `client.js` 的地基）：只做「终止一棵受管子进程树」与「探测 pid 存活性」两件事，核心入口为 `isAlive`、`terminateProcessTree`。

两者刻意都保持窄边界：

1. `output.js` 只做三件事——**读**（坏文件变成 `problem` 而不是异常）、**映射**（不重复实现任何 `mapping.js` 规则）、**校验**（自洽性判成可机读类别，不靠 `message` 文本匹配）。它绝不重新聚类、不做图 diff、不改写文章正文、不臆造 `source_files`，也不因「产物看起来差不多」就把 `problem` 降级成 `warning`：缺页就是缺页，上层据此判 `partial`；静默吞掉缺失会让 wiki 少一篇而无人知晓。
2. `process-tree.js` 不做进程启动、不碰协议、不碰 stdout。因为 FSoft 的 Python 进程会派生 `flake8`、`find`、甚至 fork `claude`/`codex`，只杀直接子进程的 pid 会让孙进程变成孤儿继续烧 token——在 DSH 里表现为「任务已取消，但机器上还挂着一个 python」。终止语义收在一处小而可测的模块里，任何取消 bug 都会在此暴露，而不是散落在业务代码中。

与阶段 3 的分界：`output.js` 只判**产物自身是否自洽**（页在不在、正文空不空、链接指向的东西在不在计划内）；frontmatter、锚点、写集冲突这类**目标格式**的闸门属于 [契约校验、质量门与校对](contract-validation-quality-gate-and-proofreading.md)。进程树终止则被 [引擎调用与原生执行器 · Node-Python 客户端](engine-invocation-and-native-runner-node-python-client.md) 的 `runEngine` 在超时、静默、取消、结果宽限四种分支中调用。

## 架构与依赖

```mermaid
flowchart TD
  subgraph Orchestrator["原生编译编排"]
    RN["native-run.js<br/>runNativeJob 严格裁决链"]
  end

  subgraph Client["引擎调用边界"]
    CL["client.js<br/>runEngine / killTree"]
  end

  subgraph ThisModule["本模块"]
    OUT["output.js<br/>collectOutput / buildWritePlan / validateOutput"]
    ALIAS["output.js<br/>pageAliases / overviewStaleLinks / relativeLinks"]
    PT["process-tree.js<br/>isAlive / terminateProcessTree"]
  end

  subgraph Deps["映射与契约依赖"]
    MAP["mapping.js<br/>mapFsoftOutput / moduleSlug / WIKI_ENTRY"]
    AC["article-contract.js<br/>stripCode"]
    GP["git-paths.js<br/>toPosix"]
    CON["contract.js<br/>engineResult / engineError"]
  end

  subgraph Consumers["下游消费者"]
    GATE["quality-gate.js<br/>gateNativeOutput"]
    PROOF["proofread.js<br/>deadLinkSources / proofreadPages"]
    APPLY["apply-plan.js<br/>applyNativeOutput"]
  end

  RN -->|"水合后预检、缺页/陈链检测"| OUT
  RN -->|"output.js 别名与陈链"| ALIAS
  RN -->|"拉起引擎"| CL
  CL -->|"超时/静默/取消/结果宽限"| PT
  CL -->|"EngineResult / EngineProgress"| CON
  OUT -->|"读：递归 .md + 四个 JSON"| DOCS["docs/ 引擎产物目录"]
  OUT -->|"映射，不重复规则"| MAP
  OUT -->|"过滤代码示例中的链接语法"| AC
  OUT -->|"路径规范化"| GP
  ALIAS -->|"moduleSlug"| MAP
  PT -->|"POSIX: process.kill(-pid)"| OS["操作系统进程组"]
  PT -->|"Windows: taskkill /T /F"| OS
  OUT -->|"collected + mapped + problems"| GATE
  ALIAS -->|"pageMap / 陈链"| GATE
  OUT -->|"dead-link 来源"| PROOF
  GATE -->|"writable / rendered / blockers"| APPLY
```

### 外部依赖一览

| 依赖 | 具体符号 | 在本模块中的作用 |
| --- | --- | --- |
| `node:fs` / `node:path` | `readdirSync`、`readFileSync`、`existsSync`、`resolve`、`path.posix` | 递归读取 `docs` 页面与 JSON、检查 `source_files` 是否存在、解析相对链接 |
| `node:child_process` | `spawn` | 仅在 Windows 分支调用 `taskkill /T /F /PID`；不用于启动被引擎 |
| `./mapping.js` | `mapFsoftOutput`、`moduleSlug`、`WIKI_ENTRY` | 唯一映射规则来源；别名与根页判定复用 `moduleSlug` 与 `WIKI_ENTRY` |
| `../article-contract.js` | `stripCode` | `relativeLinks` 用等长替换抹掉代码块中的 `[文字](x.md)` 语法示例 |
| `../git-paths.js` | `toPosix` | 统一路径分隔符为 POSIX，保证别名表与链接目标按同一字符串比较 |
| `./process-tree.js` | `isAlive`、`terminateProcessTree` | 被 `client.js` 的 `killTree` 调用，承担整树终止与存活确认 |

## 输出事实采集层：`collectOutput` 与 `buildWritePlan`

`collectOutput({ docsDir })` 只读、不抛，把任何坏输入转成 `problems`：

- 未提供 `docsDir` 或目录不可读 → `missing-docs-dir`，返回 `exists: false`、`pages: []`；
- 页面清单 `pages` 由 `listMarkdownPages` **递归**收集 `docs` 下所有 `.md`，跳过隐藏目录与 `temp/`（工作文件：依赖图、引用索引、artifact 索引）。hierarchical 布局会把子模块页放在子目录里，只扫根目录会漏掉整棵子树；
- 四个 JSON 通过 `readJsonIfExists` 读取：

| 文件 | 必需性 | 缺失时的处理 | 损坏时的处理 |
| --- | --- | --- | --- |
| `metadata.json` | 必需 | `missing-metadata` | `bad-json` |
| `module_tree.json` | 必需 | `missing-module-tree` | `bad-json` |
| `first_module_tree.json` | 可选（仅增量有意义） | 不报 | `bad-json` |
| `update_record.json` | 可选（全量首轮没有） | 不报 | `bad-json` |

读取时先 `stripBom` 去 UTF-8 BOM；**只要文件存在但不可解析，即使声明为可选也必须报 `bad-json`**——引擎写坏了东西不能因「可选」而被吞掉。

`buildWritePlan({ docsDir, componentFiles, overviewName, repoRoot })` 是「读 + 映射」的组合：把 `collected.pages`、`moduleTree`、`metadata`、`updateRecord` 交给 `mapFsoftOutput`，仅在传入 `repoRoot` 时额外提供 `fileExists` 回调作为 `source_files` 的仓库存在性证据。映射规则本身（入口识别、kebab-case slug、冲突消解、`source_files` 证据与 `unattributed` 降级）完全在 [映射覆盖度与原生状态](wiki-plan-application-coverage-and-document-state-mapping-coverage.md) 中定义，本模块不重复实现。

### 正文与链接的辅助判据

- `bodyLength(text)`：去 BOM、跳过首个 `#`–`######` 标题行，再去掉所有空白后统计字符数；为 `0` 表示「这页其实只有个标题」，判 `empty-body`。
- `relativeLinks(text)`：用 `/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g` 提取 markdown 链接目标，跳过 `#锚点` 与带 scheme 的 `http:` / `mailto:` / `data:` 等外链，并把 `\` 规范为 `/`。关键点是先调用 `stripCode` 做**等长替换**：本仓库自己的文章会讲解 `[文字](x.md)` 这类链接形态，真机 `job-mw32wsci-h` 曾因此把语法示例判成死链、整轮从 `done` 掉成 `partial`。

## 页名别名与 overview 陈链

### `pageAliases(pages)`：识别上游命名的三条固定分歧

引擎给页文件命名与正文跨页链接写法之间存在三条固定约定，`pageAliases` 为它们生成「正文写法 → 真实页（docs 内相对路径）」的 `Map`：

1. 模块名带扩展名时页名保留扩展名：`X.ts.md`，正文常写成 `X.md`；
2. 子模块页会加父模块前缀：`<dir>/<dir>_Y.md`，正文常写成 `<dir>/Y.md`；
3. 落地文件名是模块名的 kebab-case：`llama_and_llm_management.md` 落地为 `llama-and-llm-management.md`（复用 `moduleSlug`），正文常写下划线原名。

安全约束：**只在唯一命中时给出别名**。同一目录里同时存在 `X.ts.md` 与 `X.js.md` 时无法判定 `X.md` 指哪一篇，猜一个会把「链接断了」静默改写成「连接到另一篇」，比报死链更糟；名字只是相近（如 `client_interface_layer.md` 与 `worktree_client_interface_layer.md`）也不构成别名——那是上游真的写了不存在的页，必须如实报出。若别名与真实页同名，以真实页为准。

### `overviewStaleLinks({ overviewText, pages, moduleTree })`：入口页陈链预检

上游 `reusable_overview()` 只判「空页 / 未完成的 reading preamble」，链接正确性不在判据里；聚类重构后模块改名，旧 `overview` 的链接会指向已消失的页，引擎却每轮都判它「可复用」而跳过重建（真机 `dsh-git-worktree` 的 overview 有 6 条指向树外模块的链接，Git 史证明那些页在上一版聚类里真实存在过，此后再没被重建）。

判据可证伪：每个 `.md` 链接目标都要落在当前页集合里（含 `pageAliases` 认的命名别名）。whole-repository 模式下 `module_tree.json` 为 `{}`，没有权威模块名，判不出对错，直接返回 `[]`，不能凭猜测删页。该结果由 `native-run.js` 在阶段 1.5 水合预检中使用：配合 `findMissingModuleDocs` 决定转全量修复还是保留 `missingRepair` 凭据避免重复全量。

## 产物自洽性校验：`validateOutput`

`validateOutput({ docsDir, repoRoot, componentFiles, overviewName })` 组合 `buildWritePlan`，返回 `{ ok, problems, mapped, collected, stats }`，**不抛异常、也不修任何东西**。`push` 会校验 `kind` 是否登记在 `OUTPUT_PROBLEM_KINDS` 中，未登记直接抛错，防止新增类别被静默吞掉。

### 十一类可机读问题

上层按 `kind` 分派，绝不靠 `message` 文本匹配。根页的历史别名集合 `ROOT_PAGE_ALIASES = {'README.md', 'overview.md'}` 只用于「链接是否指向根页」的判定，不改变产出文件名（本仓库入口为 `WIKI_ENTRY = CodeWiki.md`）。

| `kind` | 触发条件 | 语义与上层影响 |
| --- | --- | --- |
| `missing-docs-dir` | 未提供 `docsDir` 或目录不可读 | 产出不可用 |
| `missing-metadata` | 缺 `metadata.json` | 无法确定 commit / layout |
| `missing-module-tree` | 缺 `module_tree.json` | 无法确定归属与 `source_files` |
| `empty-module-tree` | `module_tree.json` 为 `{}` 且页多于 1 | whole-repository 模式的正常产物，但归属证据缺失；质量门将其映射为 `degradation`（页照写、基线不推进） |
| `bad-json` | JSON 存在但不可解析，或页面文件不可读 | 引擎写坏了东西，不能降级 |
| `entry-missing` | 没有 `overview.md`，即没有 `CodeWiki.md` 入口 | 整批不可用 |
| `empty-body` | 页面除标题外没有正文 | 写进 wiki 就是空壳 |
| `article-missing` | `module_tree.json` 里有模块但没产出对应页 | `mapping.js` 的 warning 在此升级为 problem |
| `unmapped-page` | 页在 `docs` 里但映射不到 wiki 任何位置 | wiki 少一篇 |
| `source-missing` | `source_files` 指向的文件在仓库里不存在（仅在给 `repoRoot` 时检查） | 编造证据会让增量 ownership 静默错位 |
| `dead-link` | 正文里的相对 `.md` 链接指向计划外文件 | 链接到不会落地的页面 |

### 校验顺序与死链判定的关键细节

```mermaid
flowchart TD
  A["buildWritePlan<br/>collectOutput + mapFsoftOutput"] --> B{"collected.exists?"}
  B -->|否| Z["返回 ok:false + collected.problems + emptyStats"]
  B -->|是| C["1) mapped.entry 为空 → entry-missing"]
  C --> D["1b) module_tree 为 {} 且 pages>1 → empty-module-tree"]
  D --> E["2) 逐页读正文 → 不可读 bad-json / bodyLength=0 → empty-body"]
  E --> F["3) mapped.unmapped → unmapped-page"]
  F --> G["4) mapped.warnings 含'未产出' → article-missing"]
  G --> H["5) 给了 repoRoot：逐条校验 sourceFiles 存在 → source-missing"]
  H --> I["6) 逐页 relativeLinks → 解析目标 → 命中判定"]
  I --> J{"命中 rootAlias / aliasHit /<br/>plannedPages / landedPages?"}
  J -->|是| K["通过"]
  J -->|否| L{"目标是 .md?"}
  L -->|是| M["dead-link"]
  L -->|否| N["metadata 缺失时忽略非 .md 目标"]
  M --> O["返回 ok / problems / mapped / collected / stats"]
  K --> O
  N --> O
```

死链判定的四条防误报规则均来自真机事故，缺一不可：

1. **只认「本次真的会落地」的页**：`plannedPages` 取 `mapped.entry.source` 与所有 `mapped.articles[].source`（引擎原始页名，渲染期会被 `rewritePageLinks` 改成落地名）；`landedPages` 取对应 `wikiPath` 的 basename（落地目录是扁平的 `.codewiki/modules/*.md` 与根 `CodeWiki.md`）。**不认 `collected.pages`**——「页在产物里、但没被映射进落地方案」正是真死链。
2. **别名命中后仍要按计划页/落地页判一次**：`aliasHit = aliases.get(resolved)` 存在，且该真实页属于 `plannedPages` 或 `landedPages`，否则会把「别名指向一篇没进落地方案的页」放过。
3. **根页别名只豁免根目录**：根目录下的 `README.md` / `overview.md` 指向 `CodeWiki.md`，天然存在（入口缺页由 `entry-missing` 单独负责，不重复报死链；真机 `job-mvzbcw87-0` 与 `testing_fixtures.md` 曾因这两点误报 `partial`）。子目录里的 `sub/README.md` 仍按真实目标校验。
4. **作用域限定**：只查指向 `docs` 内相对路径的 `.md` 链接；`../src/x.py` 这类仓库源文件链接交给阶段 3 的 source 校验，外链不查（网络不是本层的责任）。

`collected` 被原样带出返回：上层质量门需要读 `metadata.generation_info.commit_id` 判断产物对应哪个 commit，若让它再读一遍 `docs` 目录，就把「一次读」变成「两次读」，两次之间目录可能被改，判据随之漂移。

## 进程存活性与整树终止

### `isAlive(pid)`：信号 0 探测

`process.kill(pid, 0)` 不发送信号、只做存在性探测：不抛错 → 活着（或僵尸，仍需视为占用）；抛 `ESRCH` → 已退出；抛 `EPERM` → 存在但无权限（仍算活着）。非正整数 pid 直接返回 `false`。`waitForDeath(pid, timeoutMs)` 以 25ms 步长轮询 `isAlive` 直到超时，供终止流程确认根进程确实消失。

### `terminateProcessTree(pid, options)`：跨平台终止

```mermaid
flowchart TD
  A["terminateProcessTree(pid, options)"] --> B{"pid 是正整数?"}
  B -->|否| R0["noop: ok=true, rootAlive=false, method='noop'"]
  B -->|是| C{"isAlive(pid)?"}
  C -->|否| R1["already-exited: ok=true, rootAlive=false"]
  C -->|是| D{"IS_WINDOWS?"}
  D -->|是| W1["taskkill /T /F /PID pid<br/>windowsHide=true, stdio=ignore"]
  W1 --> W2["waitForDeath(pid, 1000)"]
  W2 --> R2["ok=!rootAlive, method='taskkill'"]
  D -->|否| P1["process.kill(-pid, 'SIGTERM')<br/>失败则退化 process.kill(pid, 'SIGTERM')"]
  P1 --> P2{"waitForDeath(pid, graceMs)?"}
  P2 -->|是| R3["ok=true, rootAlive=false, method='sigterm'"]
  P2 -->|否| P3["process.kill(-pid, 'SIGKILL')<br/>失败则退化 process.kill(pid, 'SIGKILL')"]
  P3 --> P4["waitForDeath(pid, 1000)"]
  P4 --> R4["ok=!rootAlive, method='sigkill'"]
```

平台差异与设计理由：

| 平台 | 机制 | 说明 |
| --- | --- | --- |
| Windows | `taskkill /T /F /PID <pid>` | 没有进程组信号；`/T` 递归整棵树，`/F` 强制——不加 `/F` 时 GUI 进程常收不到、无控制台进程也不响应。命令返回后给 1000ms 回收窗口再判定 |
| POSIX | `detached: true` 起独立进程组 + `process.kill(-pid, 'SIGTERM')` → `SIGKILL` | 负 pid 一次性打整组；先温和收尾，宽限 `graceMs`（默认 3000ms）未退再强杀，强杀后再等 1000ms。若子进程非 detached 启动、没有独立进程组，则捕获异常退化为只打自身 pid |

返回契约 `{ ok, rootAlive, method }`：`ok = false` 表示根进程在超时后仍存活，`client.js` 的 `killTree` 会据此记录 `onLog({ kind: 'terminate', error: '根进程仍存活', result: r })`，调用方应当报错而不是假装取消成功。`method` 取值：`noop`、`already-exited`、`taskkill`、`sigterm`、`sigkill`。`onLog` 回调异常在 `client.js` 侧被忽略，保证日志噪声不影响主流程。

## 数据流与组件交互时序

```mermaid
sequenceDiagram
  participant RN as native-run.js
  participant CL as client.js runEngine
  participant PT as process-tree.js
  participant PY as entry.py 引擎子进程
  participant OUT as output.js
  participant GT as quality-gate.js

  RN->>CL: runEngine({requestId, action, payload, signal, timeoutMs, silenceMs})
  CL->>PY: spawn(command, args, detached) + stdin 一行请求 JSON
  loop 协议帧流
    PY-->>CL: stdout progress / stderr
    CL-->>RN: onProgress(p) / onLog({kind:'stderr'})
  end
  alt timeout / silence / abort / resultGrace 触发
    CL->>PT: terminateProcessTree(child.pid, {graceMs, onLog})
    PT->>PT: isAlive(pid) 与 waitForDeath 轮询
    PT->>PY: taskkill /T /F 或 SIGTERM -pid → SIGKILL -pid
    PT-->>CL: {ok, rootAlive, method}
    CL-->>RN: EngineResult(partial|failed|cancelled|按 result 收尾)
  else 正常退出
    PY-->>CL: stdout result (EngineResult)
    CL-->>RN: EngineResult + protocolViolations
  end
  RN->>OUT: validateOutput({docsDir, repoRoot, componentFiles, overviewName})
  OUT->>OUT: collectOutput 读页面与四个 JSON
  OUT->>OUT: buildWritePlan → mapFsoftOutput
  OUT->>OUT: pageAliases / bodyLength / relativeLinks / 死链与 source 校验
  OUT-->>RN: {ok, problems, mapped, collected, stats}
  RN->>GT: gateNativeOutput 复用 collected/mapped 与 pageAliases
  GT-->>RN: {outcome, writable, defects, degradations, blockers}
```

## 在严格裁决链中的位置

- **进程终止是终态可信的前提**：`runEngine` 在 `timeout`、`silence`、`abort`、`result-grace` 四条分支都调用 `terminateProcessTree`。超时与静默（`writtenCount > 0`）按 `partial` 抢救已写文章；取消是终态，`reader.markCancelled()` 后丢弃迟到 `result`；结果宽限则在 `result` 已到而进程卡在收尾时杀树并按已收到的 `result` 收尾，避免把确定成功的编译误判为卡死。若 `isAlive` 报告根进程仍存活，`ok=false` 会进入日志，供上层识别「取消未彻底完成」。
- **产物校验是引擎与质量门之间的事实层**：`output.js` 的 `problems` 不等于终态。`gateNativeOutput` 把它们分流为 `defect`（`article-missing`、`unmapped-page`、`dead-link`、`source-missing`、`empty-body`、`entry-missing`、`bad-json` 等）与 `degradation`（`empty-module-tree` 属「证据缺失」而非「产物坏了」：页照写，但增量归属不可用、基线不得推进）；未来 `output.js` 新增类别若未映射，质量门会当成 `article-contract` defect 报出，逼迫补齐映射。终态由 `native-run.js` 按 `weakest(engine, gate, apply)` 取最弱环节裁决，详见 [原生编译编排与裁决链](engine-invocation-and-native-runner-native-orchestration.md)。
- **与「无变化短路」「规范化轮」的配合**：`overviewStaleLinks` 与 `pageAliases` 既服务于阶段 1.5 的水合预检，也被质量门用于 `pageMap` 重写跨页链接，进而影响落地器 `findStaleLanded` 对「落地页与当前渲染规则不一致」的判定；若链接别名表缺失，规范化轮就无从发现旧落地页中的死链。

## 关键参数与运行依赖

| 参数 / 常量 | 默认值 | 说明 |
| --- | --- | --- |
| `docsDir` | 必填 | 引擎产出的 `docs` 目录；`collectOutput` 与 `validateOutput` 的核心输入 |
| `overviewName` | `'overview.md'` | 入口页在 `docs` 中的名字；映射到 `WIKI_ENTRY`（`CodeWiki.md`） |
| `componentFiles` | `{}` | 组件 id → 仓库相对文件，是 `source_files` 的证据来源 |
| `repoRoot` | `null` | 仅在给出时执行 `source-missing` 校验与 `fileExists` 证据过滤 |
| `ROOT_PAGE_ALIASES` | `README.md`、`overview.md` | 仅根目录生效的根页别名，豁免死链判定 |
| `TEMP_DIR` | `'temp'` | `docs/temp/` 为工作目录，递归收集页面时跳过 |
| `graceMs` | `3000` | POSIX `SIGTERM` 后等待的宽限；由 `client.js` 传入，可被 `options.graceMs` 覆盖 |
| `IS_WINDOWS` | `process.platform === 'win32'` | 决定 `taskkill /T /F` 与进程组信号两条终止路径 |

构建与部署侧：`package.json` 声明 Node `>=24.9.0`、ESM (`"type": "module"`)，随包发布 `lib` 与 `tools/fsoft-engine/setup-env.sh`；`cordis.patch.yml` 中的 `nativeEngine`、`nativeEnginePython`、`nativeEngineEntry`、`nativeEngineTimeoutMs` 决定被引擎命令与超时输入，而 `DSH_CODEWIKI_ENGINE_SILENCE_MS` 控制 `client.js` 的静默检测阈值。Python 依赖环境需由 `tools/fsoft-engine/setup-env.sh` 以冻结快照安装并通过 `pip check` 与 import 冒烟，详见 [构建、部署与配置](build-deployment-configuration.md) 与 [fsoft 引擎工具链探针与环境](fsoft-engine-tooling-probes-and-environment.md)。

## 与其他模块的关系

- 父模块与同父兄弟：[引擎执行编排](engine-invocation-and-native-runner.md)、[引擎调用与原生执行器 · Node-Python 客户端](engine-invocation-and-native-runner-node-python-client.md)（调用 `terminateProcessTree` 的 `killTree` 分支）、[引擎调用与原生执行器 · 原生编译编排](engine-invocation-and-native-runner-native-orchestration.md)（调用 `validateOutput` 与 `overviewStaleLinks`）。
- 映射与覆盖度：[Wiki 计划应用、覆盖度与文档状态](wiki-plan-application-coverage-and-document-state.md) 及其 [映射覆盖度与原生状态](wiki-plan-application-coverage-and-document-state-mapping-coverage.md) 提供 `mapFsoftOutput`、`moduleSlug`、`findMissingModuleDocs` 等规则，本模块只消费不重写。
- 契约与质量：[契约校验、质量门与校对](contract-validation-quality-gate-and-proofreading.md) 消费 `validateOutput` 的 `problems` / `collected` / `mapped` 与 `pageAliases`，并负责 frontmatter、代码围栏、目标格式等阶段 3 闸门；[文章文档工具](article-document-utilities.md) 的 `stripCode` 是 `relativeLinks` 过滤代码示例的直接依赖。
- 协议对端：[引擎 Python 分析运行时](engine-python-analysis-runtime.md) 描述 `entry.py` 的 `docs` 目录产出（`metadata.json`、`module_tree.json`、`first_module_tree.json`、`update_record.json`）、心跳与 `_ProtocolOnly` 输出守卫。
- 宿主调用链：[扩展宿主接口与任务控制](extension-host-interface-and-job-control.md) 与 [扩展入口与任务编排](extension-entry-and-job-orchestration.md) 的取消请求通过 `AbortSignal` 传到 `runEngine`，再经本模块的 `terminateProcessTree` 落实为整机进程树终止。
