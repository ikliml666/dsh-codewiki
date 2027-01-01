---
title: 产物自洽校验与受管进程树终止
type: module
source_files:
  - lib/engine/output.js
  - lib/engine/process-tree.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Engine_Execution,_Native_Runtime,_and_Validation/Engine_JavaScript_Runtime_Planning_and_Quality_Pipeline/LLM_and_Native_Runtime_Bridges/Native_Runtime_Process_and_Output_Support/Native_Runtime_Process_and_Output_Support_output_validation_and_process_tree.md
---
# 产物自洽校验与受管进程树终止

本模块是原生运行时桥接层的两块「地基」：

- `lib/engine/output.js`：阶段 2，把 FSoft 引擎写出的 `docs` 目录读成结构化事实，交给 [映射规则](plan-application-and-wiki-documentation-maintenance-mapping-and-state.md) 生成写集计划，再以**可机读的 `problems` 列表**判定产物自身是否自洽。它不抛异常、不修补内容、也不替上层决定终态。
- `lib/engine/process-tree.js`：受管子进程树的存在性探测与递归终止。FSoft 的 Python 进程会继续派生子进程（flake8、find，某些后端还会 fork claude/codex），只杀直接子进程会留下烧 token 的孤儿进程；该模块把跨平台「整棵树杀干净」收敛为单一可测的职责。

两者共同服务于 [原生任务编排](native-runtime-process-and-output-support-native-job-orchestration.md) 与 [引擎客户端生命周期](engine-client-lifecycle-and-workspace-snapshot.md)：前者保证「写进 wiki 的东西是可信的」，后者保证「取消/超时之后机器上不再有残留进程」。关于 `output.js` 的问题如何被分流为 `defect` / `degradation` 以及如何合成 `done` / `partial` / `failed`，见 [质量门、校对与结果契约](quality-gate-proofreading-and-result-contract.md)。

## 一、职责边界与设计不变量

`output.js` 文件头明确写下「只做三件事」以及「绝不做的事」，这是迁移期的安全边界：

| 类别 | 内容 |
| --- | --- |
| 只做 1：读 | 把 `docs` 目录读成结构化事实（页清单 + 四个 JSON）；坏文件变成 `problem` 而不是异常 |
| 只做 2：映射 | 委托 `mapping.js` 的阶段 0 四条硬规则，本层不重复实现任何映射规则 |
| 只做 3：校验 | 把「能不能算成功」判成可机读的 `problems` 列表，上层按 `kind` 分派而非匹配 `message` 文本 |
| 绝不做 | 不重新聚类、不做图 diff、不改写文章正文（FSoft 已经算完） |
| 绝不做 | 不臆造 `source_files`（沿用 `mapping.js` 的证据规则） |
| 绝不做 | 不因「产物看起来差不多」把 `problem` 降级成 `warning`：缺页就是缺页，上层据此判 `partial`；静默吞掉会让 wiki 少一篇而无人知晓 |

阶段边界：**阶段 2 只判「产物自身是否自洽」**（页在不在、正文空不空、链接指向的东西在不在计划内）；frontmatter、锚点、写集冲突这类**目标格式**的闸门属于阶段 3 的 `quality-gate.js`。

`process-tree.js` 同样刻意收窄：只做「终止」，不做进程启动、不碰协议、不碰 stdout。任何取消语义的 bug 都应在这个小模块里暴露，而不是散落在业务逻辑中。

## 二、架构与组件关系

```mermaid
flowchart TB
  subgraph C["阶段 1 引擎客户端"]
    CL["lib/engine/client.js runEngine"]
    PY["FSoft Python 引擎与派生子进程"]
  end
  subgraph P["受管进程树终止"]
    PT["lib/engine/process-tree.js"]
    IS["isAlive"]
    TT["terminateProcessTree"]
  end
  subgraph O["阶段 2 产物读取与自洽校验"]
    CO["collectOutput"]
    BP["buildWritePlan"]
    VO["validateOutput"]
    PA["pageAliases"]
    RL["relativeLinks"]
    BL["bodyLength"]
    OSL["overviewStaleLinks"]
    KINDS["OUTPUT_PROBLEM_KINDS"]
  end
  subgraph D["基础依赖"]
    MP["lib/engine/mapping.js mapFsoftOutput / moduleSlug / WIKI_ENTRY"]
    AC["lib/article-contract.js stripCode"]
    GP["lib/git-paths.js toPosix"]
  end
  subgraph G["阶段 3 质量门与落地"]
    QG["lib/engine/quality-gate.js gateNativeOutput"]
    AP["lib/engine/apply-plan.js"]
  end
  DOCS["引擎产物 docs 目录"]
  CL -->|"detached 启动"| PY
  CL -->|"取消 超时 静默 结果宽限"| TT
  TT --> IS
  TT --> PY
  PY --> DOCS
  DOCS --> CO
  CO --> BP
  BP --> MP
  CO --> VO
  VO --> BP
  VO --> BL
  VO --> RL
  VO --> PA
  VO --> KINDS
  RL --> AC
  PA --> MP
  VO -->|"collected mapped problems stats"| QG
  OSL --> PA
  OSL --> RL
  QG --> AP
```

关键依赖说明：

- `mapFsoftOutput` / `moduleSlug` / `WIKI_ENTRY` 来自 `lib/engine/mapping.js`，负责入口页与模块页的落地路径、`source_files` 证据规则以及 `unmapped` / `warnings` 事实；详见 [映射与状态](plan-application-and-wiki-documentation-maintenance-mapping-and-state.md)。
- `stripCode` 来自 文章契约与修复，做**等长空白替换**，既排除代码示例中的伪链接，又保证正则匹配偏移与原文一一对应。
- `toPosix` 来自 change-set 与 git-paths，统一 Windows/POSIX 路径分隔符。
- `client.js` 在 POSIX 上以 `detached: process.platform !== 'win32'` 启动引擎，使其自成进程组，从而让 `process.kill(-pid)` 能一次打掉整组；`killTree` 在 timeout / silence / abort / result-grace 四条分支上调用 `terminateProcessTree(child.pid, { graceMs, onLog })`。
- `quality-gate.js` 消费 `validateOutput` 返回的 `collected`、`mapped`、`problems`，把 `empty-module-tree` 单独降级为 `degradation`，其余按 `DEFECT_SET` 映射为 `defect`；新增未登记的 `kind` 会被当成 `article-contract` defect 报出，禁止静默吞掉。

## 三、`lib/engine/output.js` 详解

### 3.1 问题类别清单

`OUTPUT_PROBLEM_KINDS` 是冻结数组，`PROBLEM_SET` 用于 `validateOutput` 内部的登记校验（未登记类别会直接抛错，防止拼写错误悄悄漏报）：

| `kind` | 触发条件 | 含义 |
| --- | --- | --- |
| `missing-docs-dir` | 未提供 `docsDir` 或目录不可读 | 引擎根本没产出可用 `docs` 目录 |
| `missing-metadata` | 缺 `metadata.json` | 无法确定 commit / layout |
| `missing-module-tree` | 缺 `module_tree.json` | 无法确定归属与 `source_files` |
| `empty-module-tree` | `module_tree.json` 为 `{}` 且页数 > 1 | 归属证据整体缺失（whole-repository 模式的正常产物），写集可写但增量归属不可用 |
| `bad-json` | 必需 JSON 不可读/不可解析、可选 JSON 损坏、页面文件不可读 | 引擎写坏了文件，即使文件「可选」也不吞掉 |
| `entry-missing` | `mapped.entry` 为空 | 没有 `overview.md`，即没有 `CodeWiki.md` 入口 |
| `empty-body` | `bodyLength(text) === 0` | 页面除标题外没有正文，写进 wiki 就是空壳 |
| `article-missing` | `mapped.warnings` 命中 `/未产出/` | 模块树里有模块但没产出对应页 |
| `unmapped-page` | `mapped.unmapped` 非空 | 页存在于 `docs` 但映射不到 wiki 任何位置（含 slug 冲突、重复 overview） |
| `source-missing` | 给了 `repoRoot` 且 `sourceFiles` 指向的文件不存在 | 编造的证据会让增量 ownership 静默错位 |
| `dead-link` | 相对 `.md` 链接目标不在本次产出计划内 | 指向 wiki 中不会出现的页 |

辅助常量 `ROOT_PAGE_ALIASES = new Set(['README.md', 'overview.md'])` 只用于「链接是否指向根页」的判定，**不改变产出文件名**；上游把入口页写成 `README.md` / `overview.md`，本仓库入口固定为 `WIKI_ENTRY`（`CodeWiki.md`）。

### 3.2 读取层：`collectOutput`

`collectOutput({ docsDir })` 只读、不抛，把坏输入转成 `problems`，返回：

```js
{ docsDir, exists, pages, json: { metadata, moduleTree, firstModuleTree, updateRecord }, problems }
```

细节：

- 若 `docsDir` 为空或 `fs.readdirSync` 失败，记 `missing-docs-dir` 并立即返回（`exists: false`、`pages: []`）。
- `listMarkdownPages` **递归**收集所有 `.md` 文件， POSIX 相对路径且已排序；跳过隐藏目录与 `temp/`（`TEMP_DIR`，工作目录：依赖图、引用索引、artifact 索引）。递归是必需的：hierarchical 布局把子模块页放在子目录里，只扫根目录会漏掉整棵子树。
- `readJsonIfExists` 先用 `stripBom` 去 BOM，再 `JSON.parse`：
  - `metadata.json`、`module_tree.json` 为必需，缺失分别报 `missing-metadata` / `missing-module-tree`；
  - `first_module_tree.json`、`update_record.json` 为可选（全量首轮没有 `update_record`，`first_module_tree` 只在增量里有意义），缺失不报；
  - 但只要文件**存在且损坏**，一律报 `bad-json`，不因「可选」而吞掉。

### 3.3 文本与链接工具

- `bodyLength(text)`：去 BOM、按行切分，跳过**第一个**标题行（`/^#{1,6}\s/`），其余拼接后去除全部空白并返回字符数。用于判定「只有标题的空壳页」。
- `relativeLinks(text)`：先用 `stripCode` 把围栏代码与成对行内代码等长置空（避免本仓库文章中 `[文字](x.md)` 这类语法示例被当成真链接——真机 `job-mw32wsci-h` 曾因此把整轮从 `done` 误判成 `partial`），再用 `/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g` 抽取目标；跳过 `#` 锚点与带 scheme 的链接（`http:`、`mailto:`、`data:` 等，含 data URI 图片），把 `\` 规范成 `/` 后返回。
- `pageAliases(pages)`：构造「引擎页名 → 真实页」的别名表，覆盖三条固定命名分歧：
  1. 模块名带扩展名时保留扩展名：`X.ts.md`，正文常写 `X.md` → 去掉最后一个点后的扩展名；
  2. 子模块页带父目录前缀：`<dir>/<dir>_Y.md`，正文常写 `<dir>/Y.md` → 去掉 `${parent}_` 前缀；
  3. 落地名是 kebab-case：`llama_and_llm_management.md` 经 `moduleSlug` 落成 `llama-and-llm-management.md` → 由 `moduleSlug(stem)` 反推下划线原名。
  
  **只在唯一命中时**建立别名：真实页同名时以真实页为准；同一目录同时存在 `X.ts.md` 与 `X.js.md` 则不猜；仅名字相近（如 `client_interface_layer.md` 与 `worktree_client_interface_layer.md`）不构成别名。猜错会把「链接断了」静默改写成「连到了另一篇」，比报死链更糟。
- `overviewStaleLinks({ overviewText, pages, moduleTree })`：检测 overview 正文里指向 `docs` 内不存在页面的 `.md` 链接。模块树为空（whole-repository 模式没有权威模块名）时直接返回 `[]`，不凭猜测删页。背景：上游 `reusable_overview()` 只判「空页 / 未完成的 reading preamble」，不检查链接；聚类重构后模块改名，旧 overview 会被每轮判为可复用而跳过重建（真机 `dsh-git-worktree` 的 overview 有 6 条指向树外模块的链接，Git 史证明那些页在上一版聚类里真实存在过）。

### 3.4 写集计划：`buildWritePlan`

```js
buildWritePlan({ docsDir, componentFiles = {}, overviewName = 'overview.md', repoRoot = null })
```

先 `collectOutput`，再把 `pages`、`moduleTree ?? {}`、`componentFiles`、`metadata ?? {}`、`updateRecord`、`overviewName` 交给 `mapFsoftOutput`。仅当提供 `repoRoot` 时传入 `fileExists: (rel) => fs.existsSync(path.join(repoRoot, rel))`，用于校验组件 id 推导出的 `source_files` 是否真实存在。除一次目录读之外是纯函数；返回 `{ collected, mapped }`。

### 3.5 自洽校验：`validateOutput`

```js
validateOutput({ docsDir, repoRoot, componentFiles = {}, overviewName = 'overview.md' })
```

返回 `{ ok, problems, mapped, collected, stats }`，**不抛，也不修任何东西**。`stats` 为 `{ pages, articles, unmapped, problems }`；`!collected.exists` 时直接返回 `ok: false` 与 `emptyStats()`。

```mermaid
flowchart TD
  A["validateOutput 入参"] --> B["buildWritePlan"]
  B --> C["collectOutput 递归读页与四个 JSON"]
  C --> D{"docs 目录可读?"}
  D -->|否| E["missing-docs-dir 返回 ok=false 与空统计"]
  D -->|是| F["mapFsoftOutput 产出 entry articles unmapped warnings"]
  F --> G["problems 初始化为 collected.problems"]
  G --> H{"mapped.entry 存在?"}
  H -->|否| I["entry-missing"]
  H -->|是| J{"moduleTree 为空且页数大于 1?"}
  J -->|是| K["empty-module-tree"]
  J -->|否| L["构建 plannedPages landedPages 与 pageAliases"]
  I --> L
  K --> L
  L --> M["逐页读取正文"]
  M --> N{"文件可读?"}
  N -->|否| O["bad-json 记录不可读"]
  N -->|是| P{"bodyLength 等于 0?"}
  P -->|是| Q["empty-body"]
  P -->|否| R["加入 bodies 供死链检查"]
  O --> S["mapped.unmapped 转 unmapped-page"]
  Q --> S
  R --> S
  S --> T["mapped.warnings 中 未产出 转 article-missing"]
  T --> U{"给定 repoRoot?"}
  U -->|是| V["逐条校验 sourceFiles 是否存在 否则 source-missing"]
  U -->|否| W["跳过源文件存在性检查"]
  V --> X["逐页 relativeLinks 判死链"]
  W --> X
  X --> Y["汇总 ok = problems.length === 0 并返回 collected 与 stats"]
```

校验顺序中的关键判定：

1. **入口**：`!mapped.entry` → `entry-missing`。
2. **空模块树**：`treeObj` 是对象且键数为 0、且 `collected.pages.length > 1` → `empty-module-tree`。不是致命错误（页是真的，照写），但上层必须看见证据缺失。
3. **计划内页集合**：`plannedPages` 收录 `mapped.entry.source` 和所有 `mapped.articles[].source`（引擎原始页名）；`landedPages` 收录它们落地后的 `wikiPath` 的 basename（落地目录是扁平的，`.codewiki/modules/*.md` 与根 `CodeWiki.md`）。**只认「本次真的会落地」的页**，不再额外把 `collected.pages` 当命中——否则「产物里有、但没被映射进落地方案」会被放过，那恰恰是真死链。
4. **逐页正文**：读取失败记 `bad-json`（detail 为 `${rel} 不可读`）；`bodyLength(text) === 0` 记 `empty-body` 并带 `source`。
5. **映射事实升级**：`mapped.unmapped` 每条转 `unmapped-page`；`mapped.warnings` 中匹配 `/未产出/` 的每条转 `article-missing`。
6. **`source_files` 存在性**：仅在提供 `repoRoot` 时执行，用 `path.resolve(repoRoot, rel)` 检查每条 `a.sourceFiles`，不存在则记 `source-missing`（附 `source` 与 `target`）。
7. **死链判定**（见下图）：仅针对指向 `docs` 内相对路径的 `.md` 链接；`../` 开头的链接视为指向仓库源文件，交给阶段 3 的 source 校验；http 外链完全不查。

```mermaid
flowchart TD
  L["relativeLinks 提取相对链接"] --> R["按源页所在目录 path.posix.normalize 解析"]
  R --> S{"以 ../ 开头?"}
  S -->|是| SK1["跳过 交阶段 3 的 source 校验"]
  S -->|否| A{"命中 ROOT_PAGE_ALIASES<br/>README.md 或 overview.md?"}
  A -->|是| HIT["视为指向 WIKI_ENTRY"]
  A -->|否| B{"pageAliases 唯一命中<br/>且命中页在 plannedPages 或 landedPages?"}
  B -->|是| HIT
  B -->|否| C{"resolved 在 plannedPages<br/>或 basename 在 landedPages?"}
  C -->|是| HIT
  C -->|否| D{"非 .md 且缺 metadata.json?"}
  D -->|是| SK2["跳过 非 markdown 链接宽限"]
  D -->|否| DL["dead-link 带 source 与 target"]
```

死链规则的两条重要历史修正：

- **根页别名**：只有根目录的 `README.md` / `overview.md` 被豁免，子目录里的 `sub/README.md` 仍按真实目标校验。别名只在「这个目标真的会有一页」时才生效（命中别名后仍要按 `plannedPages` / `landedPages` 再判一次）；入口缺页由 `entry-missing` 单独负责，不重复报死链。背景：真机 `job-mvzbcw87-0` 与 `testing_fixtures.md` 引用 `./README.md` 曾造成 `partial` 误判。
- **命名别名**：引擎页名与正文写法的分歧通过 `pageAliases` 解析到真实页再判，避免把同一页的不同写法误报为死链（真机 `dsh-git-worktree` 一轮 29 条 `dead-link` 中 19 条属于此类，阶段 3 的 `renderArticle` 也复用同一张别名表构造 `pageMap`）。

`collected` 被原样带出返回：阶段 3 质量门需要读 `metadata.generation_info.commit_id` 判断产物对应哪个 commit，让它重读目录会把「一次读」变成「两次读」，两次之间目录可能被改，判据就会漂移。新增字段不改变既有语义。

## 四、`lib/engine/process-tree.js` 详解

### 4.1 `isAlive(pid)`

`process.kill(pid, 0)` 不发送信号，只做存在性探测：

- `pid` 不是正整数 → `false`；
- 不抛错 → 活着（或僵尸，仍需视为占用）；
- 抛 `ESRCH` → 已退出；
- 抛 `EPERM` → 存在但无权限，仍算活着。

### 4.2 `terminateProcessTree(pid, options)`

```js
terminateProcessTree(pid, { graceMs = 3000, onLog } = {})
  → Promise<{ ok: boolean, rootAlive: boolean, method: string }>
```

`ok = false` 表示根进程在超时后仍活着，调用方应据此报错而不是假装取消成功。`method` 的可能值：`noop`、`already-exited`、`taskkill`、`sigterm`、`sigkill`。

平台差异：

- **Windows**：没有进程组信号，使用 `taskkill /T /F /PID <pid>`（`/T` 递归整棵树，`/F` 强制；不加 `/F` 时 GUI 进程常收不到、无控制台进程不响应），随后 `waitForDeath(pid, 1000)` 给一个极短回收窗口再判定。
- **POSIX**：先 `process.kill(-pid, 'SIGTERM')` 打整个进程组；若子进程不是 `detached` 起的、没有独立进程组而抛错，退化为 `process.kill(pid, 'SIGTERM')`。随后 `waitForDeath(pid, graceMs)`（每 25ms 轮询 `isAlive`）。若宽限内未退，再以同样方式发 `SIGKILL -pid`（失败退化打自己），再 `waitForDeath(pid, 1000)`。

内部 `run(command, args)` 用 `spawn(command, args, { windowsHide: true, stdio: 'ignore' })` 执行 `taskkill`，并统一把启动异常 / `error` 事件归一为 `{ code: -1, error }`，保证 Promise 必然 resolve。

```mermaid
flowchart TD
  S["terminateProcessTree pid graceMs onLog"] --> V{"pid 是正整数?"}
  V -->|否| N["noop ok=true rootAlive=false"]
  V -->|是| AL{"isAlive pid ?"}
  AL -->|否| AE["already-exited ok=true rootAlive=false"]
  AL -->|是| W{"Windows?"}
  W -->|是| TK["taskkill /T /F /PID pid"]
  TK --> WD["waitForDeath 1000ms"]
  WD --> WR["ok=!isAlive pid method=taskkill"]
  W -->|否| ST["SIGTERM -pid 失败退化 SIGTERM pid"]
  ST --> WT["waitForDeath graceMs 默认 3000ms 每 25ms 轮询"]
  WT --> SD{"根进程已退出?"}
  SD -->|是| SR["ok=true rootAlive=false method=sigterm"]
  SD -->|否| SK["SIGKILL -pid 失败退化 SIGKILL pid"]
  SK --> WK["waitForDeath 1000ms"]
  WK --> KR["ok=!isAlive pid method=sigkill"]
```

### 4.3 与 `client.js` 的交互时序

`runEngine` 用 `Promise.race([exited, timeout, silence, abort, spawnError, resultGrace])` 决定收尾方式；除正常 `exit` 与 `spawn-error` 外，其余需要终止进程树的分支都走 `killTree(reason)`（幂等：`terminated` 标志保证只执行一次）。特别注意 `result-grace` 分支：协议不变量「语义以 result 为准」，引擎发出 `result(done)` 后若卡在收尾线程或未关闭的 pipe，短暂宽限后主动杀树并按已收到的 result 收尾，避免把确定成功的编译改判成超时。

```mermaid
sequenceDiagram
  participant U as 上层取消或调度器
  participant C as lib/engine/client.js
  participant T as lib/engine/process-tree.js
  participant P as FSoft 引擎进程树
  U->>C: cancel signal / timeout / silence / result-grace
  C->>T: terminateProcessTree(child.pid, graceMs, onLog)
  T->>T: isAlive(pid) 探测 process.kill(pid, 0)
  alt Windows
    T->>P: taskkill /T /F /PID pid
  else POSIX
    T->>P: SIGTERM -pid
    T->>T: waitForDeath(pid, graceMs)
    opt 宽限内未退出
      T->>P: SIGKILL -pid
      T->>T: waitForDeath(pid, 1000)
    end
  end
  T-->>C: 返回 ok rootAlive method
  opt ok=false 根进程仍存活
    C->>C: onLog 记录 根进程仍存活
    C-->>U: 仍按已定口径返回 engineResult
  end
```

静默检测是终止层的重要调用者：默认超时较长（180 分钟）时，僵死引擎会把调度闸门锁死（真机 `job-mvubmj6v-1`，PID 30284 的 CPU 52 分钟只涨 14 秒，`_poll` 空转，产物恒定 3 篇）。`client.js` 以「多久没收到任何协议帧」判卡死（正常引擎由 `entry.py` 心跳线程定期补帧），触发 `killTree('silence')`；按已写篇数把结果定为 `partial`（有产物）或 `failed`（无产物）。

## 五、上下游契约与使用方式

```js
// 阶段 2：只读校验，不抛异常、不修改文件
import { validateOutput, collectOutput, buildWritePlan, pageAliases, overviewStaleLinks } from './lib/engine/output.js'
import { isAlive, terminateProcessTree } from './lib/engine/process-tree.js'

const result = validateOutput({ docsDir, repoRoot, componentFiles, overviewName: 'overview.md' })
// result.ok === (result.problems.length === 0)
// result.problems[].kind ∈ OUTPUT_PROBLEM_KINDS，上层按 kind 分派

const stop = await terminateProcessTree(child.pid, { graceMs: 3000, onLog })
if (!stop.ok) { /* 根进程仍存活：按失败处理，不要报告取消成功 */ }
```

| 上游 | 提供给本模块的输入 | 本模块返回 |
| --- | --- | --- |
| `client.js` | `detached` 启动的 `child.pid`、`graceMs`、`onLog` | `{ ok, rootAlive, method }`，驱动 `terminated` / 日志与结果口径 |
| FSoft 引擎 | `docs/` 下的 markdown 页与 `metadata.json`、`module_tree.json`、`first_module_tree.json`、`update_record.json` | —（只读） |
| `mapping.js` | `mapFsoftOutput` / `moduleSlug` / `WIKI_ENTRY` | `entry`、`articles`、`unmapped`、`warnings`、`meta`、`updateRecord` |

| 下游 | 消费方式 |
| --- | --- |
| `quality-gate.js` | `validateOutput` 的 `collected`、`mapped`、`problems`、`stats`；`empty-module-tree` 转 `degradation`，其余按 `DEFECT_SET` 转 `defect`，未登记 `kind` 兜底报 `article-contract`；`pageAliases` 亦被阶段 3 复用构造 `pageMap` |
| `apply-plan.js` | 经质量门的 `rendered` / `articles` 决定写入或跳过，详见 [计划应用与 wiki 维护](plan-application-and-wiki-documentation-maintenance.md) |
| `contract.js` | 终态 `engineResult` 的 `outcome` / `blockers` 契约校验，详见 [质量门、校对与结果契约](quality-gate-proofreading-and-result-contract.md) |

## 六、验证要点与已知边界

本模块的设计由多条真机事故钉死，测试与维护时应保持这些不变量：

1. **坏输入不抛异常**：缺失目录、缺失/损坏 JSON、不可读页面全部落成 `problems`，`validateOutput` 自身只在出现未登记 `kind` 时抛错。
2. **错杀与误报同等危险**：`pageAliases` 只在唯一命中时生效；根页别名只豁免根目录两个名字；链接命中只认计划页/落地页而非 `collected.pages`。任一条放松都会把真死链洗白。
3. **证据不可伪造**：`source_files` 沿用 `mapping.js` 的证据规则；`empty-module-tree` 保留为 problem 交由质量门降级为 degradation，但基线不得推进。
4. **取消必须可验证**：`terminateProcessTree` 的 `ok=false` 不能被上层忽略；`isAlive` 在 `EPERM` 下仍视为存活；POSIX 进程组失败时必须有单 pid 退化路径。
5. **一次读取**：返回 `collected` 避免阶段 3 二次读盘造成判据漂移。

边界与限制：

- `relativeLinks` 的正则不解析 Markdown AST；带空格未编码的目标、参考式链接、图片相对路径等形态不在其覆盖内。它跳过的是 `#` 锚点与带 scheme 的目标，而非所有 `![...]` 语法。
- `dead-link` 只检查 `.md` 相对链接；`../` 开头的仓库源文件链接与非 `.md` 目标（在 `metadata` 存在时）留待阶段 3 处理；http/外链完全不在本层职责内。
- `overviewStaleLinks` 在 `module_tree.json` 为空时返回空数组，属于刻意的保守策略（无权威模块名时不猜删页），因此 whole-repository 模式下 overview 陈旧链接不会被该工具发现。
- `process-tree.js` 的 POSIX 进程组语义依赖 `client.js` 以 `detached: true` 启动；对非 detached 的外来子进程只能终止根 pid，无法保证孙进程被回收。
