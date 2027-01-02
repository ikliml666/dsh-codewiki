---
title: engine_4_engine：产物校验层与 Python 原生引擎入口
type: module
source_files:
  - lib/engine/output.js
  - lib/engine/process-tree.js
  - lib/engine/proofread.js
  - lib/engine/python/channel_breaker.py
  - lib/engine/python/context_budget.py
  - lib/engine/python/entry.py
tags: []
generated_by: fsoft-native
fsoft_page: CodeWiki_Generation_Engine_Pipeline/engine_4/engine_4_engine.md
---
# engine_4_engine：产物校验层与 Python 原生引擎入口

## 模块定位

`engine_4_engine` 是原生 FSoft 引擎链路（`engine_4`）中**紧贴引擎产物与引擎进程**的一层，承担两类性质完全不同、但都处在链路末端的工作：

1. **Node 侧（JavaScript）**：把引擎读成事实、给出可机读的校验结论、把死链改掉、把已经不属于受管状态的东西（孤儿进程 / 死链页）清理干净；
2. **Python 侧**：FSoft 原生引擎的 JSON-lines 薄入口，以及跑在引擎进程内部的三个运行时守卫（stdout 协议守卫、模型通道熔断、会话历史预算裁剪）。

它**不产出任何知识**：不聚类、不写文章、不做图 diff。这些工作全部由 vendor 中的 FSoft（`CLIDocumentationGenerator`）完成；本模块只负责「读、判、报、止血」。

上游与下游的分工可以概括为：

| 层 | 归属模块 | 职责 |
| --- | --- | --- |
| 引擎协议驱动、进程启动与取消 | [engine](engine.md)、[engine_protocol_client](engine-protocol-client.md) | 写请求行、读回 JSON-lines、超时与取消 |
| 引擎结果契约、桥与清单 | [engine_2](engine-2.md) | `validateEngineResult`、LLM loopback 桥、lock/manifest |
| 原生运行编排与状态水合 | [engine_3](engine-3.md) | `native-run.js`、`native-state.js`、`openai-bridge.js` |
| **产物校验与 Python 入口** | **本页（`engine_4_engine`）** | `output.js`、`proofread.js`、`process-tree.js`、`python/entry.py`、`channel_breaker.py`、`context_budget.py` |
| FSoft 平台运行时补丁（增量适配、叶子守卫） | [engine_4_engine_2](engine-4-engine-2.md) | `fsoft_runtime.py`、`leaf_progress_guard.py` |
| 质量门、搜索、更新记录、§平台测试 | [engine_5](engine-5.md) | `quality-gate.js`、`workspace-snapshot.js`、`lib/search/*` |

## 架构总览

```mermaid
flowchart TB
    subgraph Node["Node 侧（本模块）"]
        OUT["output.js<br/>collectOutput / validateOutput"]
        PROOF["proofread.js<br/>proofreadPages"]
        PT["process-tree.js<br/>isAlive / terminateProcessTree"]
    end

    subgraph Py["Python 引擎进程内（本模块）"]
        ENTRY["python/entry.py<br/>_ProtocolOnly / _popen_init_utf8 / main"]
        CB["python/channel_breaker.py<br/>ChannelBreaker"]
        CBI["python/context_budget.py<br/>trim_history / history_capabilities"]
    end

    subgraph Ext["外部依赖"]
        MAP["mapping.js<br/>mapFsoftOutput / moduleSlug"]
        WL["wiki-links.js<br/>scanPageLinks"]
        CONTRACT["article-contract.js<br/>stripCode"]
        STAGE["stage_map.py<br/>map_stage / percent_of"]
        FSOFT["vendor FSoft<br/>CLIDocumentationGenerator"]
        BRIDGE["llm-bridge.js<br/>(loopback 模型桥)"]
        CLIENT["lib/engine/client.js<br/>runEngine"]
    end

    CLIENT -->|"JSON 行 {action}"| ENTRY
    ENTRY -->|"progress 行"| CLIENT
    ENTRY -->|"install(limit)"| CB
    ENTRY -->|"history_capabilities()"| CBI
    ENTRY --> FSOFT
    ENTRY --> STAGE
    CB --> BRIDGE
    CBI --> FSOFT

    OUT --> MAP
    OUT --> CONTRACT
    PROOF --> WL
    PROOF --> CONTRACT
    PROOF -->|"chat(prompt, signal)"| BRIDGE
    PT -->|"取消时杀进程树"| ENTRY
    CLIENT --> PT

    OUT -->|"problems / problems.kind"| QG["quality-gate.js<br/>（engine_5）"]
    PROOF -->|"改写 docsDir 内的页"| OUT
```

一个关键事实：**Node 侧与 Python 侧共享同一份「契约口径」**。阶段枚举（`ENGINE_STAGES`）、契约版本（`CONTRACT_VERSION = 3`）与结果形状在两端被显式对账（`stage_map.py` 顶部注释与 `lib/engine/contract.js` 双向断言），本模块是这条对账的 Python 半边。

## 组件清单

| 文件 | 导出 | 角色 |
| --- | --- | --- |
| `lib/engine/output.js` | `OUTPUT_PROBLEM_KINDS`、`collectOutput`、`buildWritePlan`、`validateOutput`、`pageAliases`、`overviewStaleLinks`、`bodyLength`、`relativeLinks` | 产物读取 + 校验，输出可机读的 `problems` |
| `lib/engine/proofread.js` | `proofreadPages`、`deadLinkSources`、`listPageNames`、`missingLinksOf`、`buildProofreadPrompt`、`parseProofreadReply`、`DEFAULT_MAX_PAGES` | 用模型把指向不存在页的跨页链接修对 |
| `lib/engine/process-tree.js` | `isAlive`、`terminateProcessTree` | 受管子进程树的存活判定与整树终止 |
| `lib/engine/python/entry.py` | `main`、`handle_request`、`_ProtocolOnly`、`_popen_init_utf8`、`action_generate`、`action_doctor` | JSON-lines 薄入口，进度桥与终态收敛 |
| `lib/engine/python/channel_breaker.py` | `ChannelBreaker`、`ChannelBreakerTripped`、`install` | 模型通道空产出 / 限流熔断（进程级） |
| `lib/engine/python/context_budget.py` | `trim_history`、`history_capabilities` | 单叶会话历史的外发预算裁剪 |

---

## 一、`output.js`：把产物读成事实，并判它是否自洽

### 设计边界（文件头注释即契约）

这一层刻意只做三件事：**读**（docs 目录 → 页清单 + 四个 JSON）、**映射**（交给 `mapping.js`，规则不重复实现）、**校验**（把「能不能算成功」判成 `problems` 列表）。明确禁止的事：不重新聚类、不做图 diff、不改写正文、不臆造 `source_files`、不把 problem 降级成 warning。

与质量门的分界：这里只判**产物自身是否自洽**（页在不在、正文空不空、链接目标在不在计划内）；frontmatter、锚点、写集冲突这类**目标格式**闸门属于 `quality-gate.js`（见 [engine_5_quality_gate](engine-5-quality-gate.md)）。

### 问题类别是稳定枚举

`OUTPUT_PROBLEM_KINDS` 是冻结的字符串数组，上层按 `kind` 分派，**不允许靠 message 文本匹配**：

| kind | 含义 |
| --- | --- |
| `missing-docs-dir` | 引擎没产出 docs 目录（或未提供 `docsDir`） |
| `missing-metadata` | 缺 `metadata.json`（无法确定 commit / layout） |
| `missing-module-tree` | 缺 `module_tree.json`（无法确定归属与 `source_files`） |
| `empty-module-tree` | `module_tree.json` 为空对象，归属证据整体缺失 |
| `bad-json` | JSON 存在但不可解析（或页不可读） |
| `entry-missing` | 没有 `overview.md`，即没有 `CodeWiki.md` 入口 |
| `empty-body` | 页面除标题外没有正文 |
| `article-missing` | 模块树里有模块，但没产出对应页 |
| `unmapped-page` | 页在 docs 里但映射不到 wiki 的任何位置 |
| `source-missing` | `source_files` 指向的文件在仓库里不存在 |
| `dead-link` | 正文里的相对链接指向计划外的文件 |

`validateOutput` 内部通过 `push()` 强制检查登记表：拼错一个 kind 会**当场抛错**，避免出现「上层永远分派不到的新类别」。

### 读取：`collectOutput`

- 页 = docs 下**递归**收集的 `*.md`（POSIX 相对路径、已排序）。必须递归：hierarchical 布局把子模块页放在子目录里，只扫根目录会漏掉整棵子树。
- 跳过 `temp/`（依赖图、引用索引、artifact 索引等工作文件）与隐藏目录。
- 四个 JSON：`metadata.json`、`module_tree.json`（必需）、`first_module_tree.json`、`update_record.json`（可选）。**可选文件缺失不报，存在但坏了永远报**——引擎写坏东西不能被「文件可选」吞掉。
- 读盘失败 / JSON 解析失败一律变成 `problems`，函数**从不抛异常**。

### 校验：`validateOutput` 的六道检查

顺序与判据（全部基于「可证伪的事实」）：

1. **入口存在**：无 `overview.md` → `entry-missing`。
1b. **空模块树**：`module_tree.json` 为 `{}` 且页数 > 1 → `empty-module-tree`（whole-repository 模式的正常产物，但增量 ownership 不可用，必须让上层看见，仍不算完整成功）。
2. **正文非空**：`bodyLength(text) === 0` → `empty-body`。
3. **未映射页**：`mapped.unmapped` 逐条 → `unmapped-page`。
4. **模块树里没有产出页**：`mapped.warnings` 中匹配「未产出」的升级为 `article-missing`。
5. **`source_files` 真实性**：给了 `repoRoot` 时逐个 `fs.existsSync` → `source-missing`。
6. **死链**：只看指向 docs 内的相对链接（`../` 开头交给阶段 3 的 source 校验；外链不查）。

死链判定是这里面最讲究的一处，它承认三种合法写法：

- **引擎原始页名**（正文原样写法，渲染期由 `rewritePageLinks` 改名）；
- **落地页名**（扁平落地后按 basename 认）；
- **根页别名** `README.md` / `overview.md` → 指向 `WIKI_ENTRY`（`CodeWiki.md`），且只豁免根目录下的这两个名字，`sub/README.md` 仍按真实目标校验。

此外 `pageAliases(collected.pages)` 会把三类「命名错位」解析成真实页（见下节）。

**返回值** `{ ok, problems, mapped, collected, stats }`。`collected` 被原样带出，目的是让上层（质量门）不必二次读盘去取 `metadata.generation_info.commit_id`——两次读之间目录可能被改，判据会漂移。

### `pageAliases`：三条命名约定的别名表

引擎给页命名用三条固定约定，而正文里的跨页链接写的是「模块名」：

1. 模块名带扩展名时页名保留扩展名（`X.ts.md`），正文常写 `X.md`；
2. 子模块页会加父模块前缀（`<dir>/<dir>_Y.md`），正文常写 `<dir>/Y.md`；
3. 落地文件名是模块名的 kebab-case（`moduleSlug`），正文常写下划线原名。

只在**唯一命中**时给出别名：同一目录里同时存在 `X.ts.md` 与 `X.js.md` 时无法判定 `X.md` 指谁，宁可报死链也不静默连到另一篇。名字只是「相近」（`client_interface_layer.md` vs `worktree_client_interface_layer.md`）**不构成别名**。

### `overviewStaleLinks`：可复用的 overview 也可能已经过期

上游只判「空页 / 未完成的 reading preamble」，不检查链接正确性，于是聚类重构后模块改名、旧 overview 仍被判「可复用」而跳过重建。这里给出可证伪判据：每个 `.md` 链接目标都必须落在当前页集合（含 `pageAliases`）里；`module_tree.json` 为空（whole-repository 模式）时直接返回空数组——没有权威模块名就判不出对错，不能凭猜测删页。

### `relativeLinks`：链接采集的防误报

先 `stripCode(text)` 做等长替换，再跑 markdown 链接正则。理由来自真机事故：本仓库自己的文章就在讲链接形态，代码块里的 `[文字](x.md)` 会被当成真实链接判成死链，整轮从 `done` 掉成 `partial`。`stripCode` 的等长替换保证匹配偏移仍与原文一一对应。

---

## 二、`proofread.js`：修正文，不修判据

### 定位

模型写文章时会照着旧版聚类的记忆**编造页面名**（真机里出现过 `client_review_console/status_readouts.md`、漏写后缀的 `settings_and_logs.md`），质量门如实判 `dead-link`，于是仓库每轮都停在「部分完成」。本层把这类链接**当场改掉**，但立场必须清楚：

> **它修的是正文，不是判据。** 校对后的正文仍要重新过一遍质量门，改不掉就照旧判 `partial`；绝不在渲染期或终态里豁免缺页 / 死链。

只管一类问题：跨页链接目标不存在。这是模型幻觉里唯一能「只看本页 + 页名清单」就修对的形态。正文事实错误需要读源码，属于重写文章，不在校对范围。

### 关键函数

```mermaid
flowchart LR
    A["deadLinkSources(problems)"] --> B["listPageNames(docsDir)"]
    B --> C["missingLinksOf(text, source, knownSet)"]
    C --> D["buildProofreadPrompt(...)"]
    D --> E["chat(prompt, signal)"]
    E --> F["parseProofreadReply(reply)"]
    F --> G{"失效链接数是否减少?"}
    G -->|"是"| H["写回 docsDir 内的页"]
    G -->|"否"| I["保留原文 + notes 记录"]
```

- **`deadLinkSources(problems)`**：从质量门 `defects/problems` 里挑出源页。必须同时认两种来源——`output.js` 判出的 `kind === 'dead-link'`，以及 `article-contract` 判出、被质量门统一改名成 `kind: 'article-contract'` 但真实类别留在 `issue` 字段的 `dead-link`。只认前者会漏掉契约层对 `[[...]]` 与落地 slug 的兜底。
- **`missingLinksOf(text, source, knownSet)`**：同时识别 `[文字](x.md)`（`scanPageLinks`）与 `[[x]]` / `[[x|文字]]` 两种形态，判据与质量门同源；不带 `.md` 的目标按 `.md` 补一次再判（wiki 词条约定省略后缀）。
- **`buildProofreadPrompt`**：刻意给足两侧事实（本页原文、真实页名清单、门报出的失效目标）。只给一侧，模型只能靠猜——那正是它当初写错的方式。要求 4 条：只改链接、能映射就改成清单里的相对路径、映射不到就降级成纯文字、无需改动则原样输出并在末尾写 `NO_CHANGE`。
- **`parseProofreadReply`**：取 `<PAGE>...</PAGE>` 段，识别末尾 `NO_CHANGE`。

### 两道硬后果与两个保守回退

- 单轮最多处理 `DEFAULT_MAX_PAGES = 6` 篇（每篇一次模型请求），再多就变成整轮重跑。
- 写回前有两道拒绝：**frontmatter 丢了就不写**（「正文一字不动」这条硬约束在校对这里本就该破例，但 frontmatter 不能丢）；**失效链接数没减少就不写**。两种情形都只在 `notes` 里留痕，问题如实交给质量门。
- 异常一律进 `failed`（`{source, error}`），不抛出：校对是自愈旁路，不能让已经写好的产物因为校对崩掉。

---

## 三、`process-tree.js`：取消必须真的杀掉整棵树

FSoft 的 Python 进程自己会派生子进程（flake8、find、以及某些后端会 fork claude/codex）。只 kill 直接子进程的 pid，孙进程会变成孤儿继续跑——表现为「任务已取消，但机器上还挂着一个 python 在烧 token」。

### `isAlive(pid)`

用 `process.kill(pid, 0)` 做存在性探测：不抛错 = 活着（僵尸也算占用）；`ESRCH` = 已退出；`EPERM` = 存在但无权限，**仍算活着**。非法 pid（非正整数）直接返回 `false`。

### `terminateProcessTree(pid, options)`

平台分支：

| 平台 | 手段 | 说明 |
| --- | --- | --- |
| Windows | `taskkill /T /F /PID` | `/T` 递归整棵树，`/F` 强制（无控制台进程不响应普通关闭） |
| POSIX | `process.kill(-pid, 'SIGTERM')` → 超时后 `SIGKILL` | 负 pid 打整个进程组；子进程若不是 `detached: true` 起的则退化成只打自己 |

`graceMs` 默认 3000；轮询步长 25ms。返回 `{ ok, rootAlive, method }`：`ok = false` 表示超时后根进程仍活着，**调用方必须据此报错，而不是假装取消成功**。

这个模块只做「终止」一件事，不做启动、不做协议、不碰 stdout——保证任何取消语义的 bug 都暴露在这里，而不是散落在业务里。它由 `lib/engine/client.js`（[engine_protocol_client](engine-protocol-client.md)）在取消路径上调用。

---

## 四、`python/entry.py`：JSON-lines 薄入口

### 职责边界

**这不是算法实现。** 依赖图、聚类、文章写作、增量 diff 全部由 FSoft 完成（`CLIDocumentationGenerator`）。`entry.py` 只做四件事：

1. stdin 的一行 JSON → 一次 FSoft 调用（`doctor` / `generate` / `update` / `cancel`）；
2. FSoft 的五段进度 → 引擎八段契约（`stage_map.py`），以 JSON 行推给 Node；
3. 成功 / 失败 / 取消 → `EngineResult`（与 `lib/engine/contract.js` 同一份语义）；
4. 守住两条红线：**不读本机凭证库**、**不让 FSoft 的打印污染协议流**。

### 为什么 `sys.stdout` 一开始就被接管

FSoft 大量使用 `print` / `click.secho` / `print_banner` 往 stdout 写人类文案，而 click 会**缓存** text stdout 包装器——事后替换 `sys.stdout` 拦不住已经缓存的引用。因此入口在**导入任何 codewiki 模块之前**就把 `sys.stdout` 换成 `_ProtocolOnly`：

- 普通 `write` 全部改道 stderr（变日志），`flush` 同样转发（进度条的 flush 若打到真 stdout 会把半行日志挤进协议流中间）；
- `isatty()` 恒 `False`，`fileno()` 返回 stderr 的句柄（有些库拿它判终端），`encoding` 报 `utf-8`；
- 协议行经由保存下来的真实句柄 `_REAL_STDOUT` 写出，由 `emit()` 统一加 `_EMIT_LOCK` **整行串行**：心跳线程与主线程并发写同一个缓冲流，一次 `write` 可能被拆成多次底层写入，半行 JSON 会让 Node 侧解析器丢帧。

### UTF-8 三连修：`_popen_init_utf8`

Windows 下 Python 的 stdin/stdout 默认按 locale（cp936）编解码，而 Node 一律 UTF-8。三层都要钉住：

1. `sys.stdout` / `sys.stderr` 用 `reconfigure(encoding="utf-8", errors="replace")`——宁可读得到，不要因为一个坏字节中断协议行；
2. `sys.stdin` 用 `encoding="utf-8"` **默认 strict**——中文路径的请求行被误解码会让 `repoPath` 变成乱码串，入口随后报「仓库路径不存在」，而这种 bug 只在非 ASCII 路径上复现；请求行有非法字节应当当场报错，而不是被替换成乱码后继续往下走；
3. **子进程的 text 模式**：FSoft 内部用 `subprocess.run(..., text=True)` 读 `git rev-parse --show-toplevel`，Windows 上按 gbk 解码含中文的仓库路径 → `result.stdout` 变 `None` → `Path(None.strip())` 抛 `AttributeError`，整轮以「引擎内部错误」失败。由于 FSoft 是锁版本的 vendor 代码，`_popen_init_utf8` 给 `subprocess.Popen.__init__` 打默认补丁：**只补 text 模式且调用方未显式给 `encoding`/`errors` 的情形**，二进制调用保持原样。

### 不使用 `ConfigManager`

`ConfigManager` 会读 `~/.codewiki/config.json` 或系统 keyring。迁移后模型通道由 Node 侧 loopback 桥注入（`lib/engine/llm-bridge.js`），密钥只存在于进程环境变量里。`_model_config()` 只从环境变量读 `CODEWIKI_BASE_URL` / `CODEWIKI_API_KEY` / `CODEWIKI_MAIN_MODEL` / `CODEWIKI_CLUSTER_MODEL`，缺任何一项就返回 `(None, 原因)`，并且**错误信息里只报变量名、绝不打印变量值**。

`fallback_model` 必须显式给成 `main_model`：FSoft 的 `create_fallback_models` 会在 `None` 上做 `model_name.lower()` 直接崩，而崩点在图分析阶段开头，表现为 `engine-crashed` 而不是可理解的模型错误。

### 请求解析：平铺优先，兼容嵌套

`handle_request` 的入参形状必须两种都认：契约与 `client.js` 按 `{requestId, action, ...payload}` **平铺**发送，外部调用方可能仍在用嵌套 `payload` 对象，因此 `payload = {...nested, ...flat}`。

这里记着一处历史事故：曾经只读 `msg["payload"]`，导致真引擎的 `repoPath` / `docsDir` / `commitId` / `updateOptions` 全部读不到——`docsDir` 丢失会让增量轮把水合过的状态目录再写回 `<repo>/.codewiki`，长出 `_native-state/docs/_native-state/docs/...` 自嵌套、产生重复页与死链；而假引擎按平铺读，所以这类不一致在假引擎测试里永远看不出来。

`cancel` 动作按契约返回 `{cancelled: true}`——**不是** `EngineResult`，cancel 是控制面动作。真正的取消由 Node 侧直接杀进程树（`process-tree.js`）。

### 进度桥：`bridge_progress`

FSoft 在 `CLIDocumentationGenerator.__init__` 里直接 `ProgressTracker(total_stages=5)` 构造，没有注入点。这里用**旁路替换**三个方法（`start_stage` / `update_stage` / `complete_stage`）而不是继承：只是观察，不改 FSoft 行为，也不容易随上游漂移。

几个非显然的设计点：

- **`writtenCount` 必须是本轮真实改动篇数**。判「超时但有进度 → partial」的唯一依据就是最后一条 progress 的 `writtenCount`；此前恒为 0，导致「已写 20 篇后超时」被当成「一篇没写」判 failed，partial 自救在真机上从未生效。实现用**指纹表差集**（`_doc_fingerprints`：`{相对路径: (size, mtime_ns)}`）：只比篇数净差会把「原地重写 20 篇」的增量轮记成零进展；拿 docs 绝对篇数又会让「一篇没写」的一轮报出几十篇（增量轮进场时 docsDir 已被上一轮文章水合过）。
- **重算节流 `_WRITTEN_RECOUNT_SEC = 2.0`**：FSoft 进度条一秒可能调好几次 `update_stage`，每次对数百篇递归遍历会啃掉编译预算。阶段切换 / 阶段完成必须 `force=True` 重算（那是超时判 partial 的关键帧）。
- **增量轮的阶段谎报**：FSoft 的 `_run_incremental_update` 复用 `start_stage(2, "Incremental Update")`，阶段号会把它谎报成 `cluster`。因此按 description（`is_incremental`）认语义，整轮按 `articles` 报，百分比走 `articles_percent`。
- **`verbose=False` 造成的进度黑洞**：阶段 1 与阶段 3 的所有 `update_stage` 都被 `if self.verbose:` 门控，`stage_progress` 恒为 0。因此：阶段 1 的百分比从逐文件日志（`_DETAIL["parsed"] / parsed_total`）推算；阶段 2 用已完成聚类调用数走单调饱和曲线 `1 - 0.78^n`（并发子模块不断派生新任务也不会回退）；阶段 3 用「已写 / 预期篇数」，预期分母由 `max(baseline 篇数, module_tree 节点数 + 1)` 兜底，避免第一篇落盘就把百分比推满。

### 阶段细节探针：`_DetailHandler` + `attach_detail_tap`

`verbose=False` 会把 `codewiki.src.be` 的 logger 压到 WARNING，逐模块日志（`Processing leaf module: X`）全被吞掉，阶段 3 于是只能报「已写 N 篇」，不知道在写哪一篇。这里**不改 FSoft 源码**，而是：

- 临时把 `codewiki.src.be` 降到 INFO，挂一个只读 `_DetailHandler`，用一组正则在日志文本里抽当前模块名 / 解析文件数 / 叶子进度 / 聚类阶段；
- **同时把已有 handler 的 level 提到 WARNING**，否则 INFO 会灌进 stderr 被 Node 侧当成 stderr tail，噪音暴涨；
- 正则只吃 ASCII 部分（cp936 控制台下 print 非 ASCII 会抛 `UnicodeEncodeError`）；
- handler 里任何异常都被吞掉——**观测失败绝不能弄崩编译**；
- 探针存活期严格等于一次编译：挂在 `adapter.generate` 的 `try/finally` 里 `attach_detail_tap` / `release_detail_tap`。

`detail_suffix()` 把细节措辞按阶段分开（「正在写 X」vs「正在聚类 X」），混用会让人以为阶段 2 已在产出文章。

### 心跳：区分「慢」与「僵死」

阶段 3 一帧进度都不发，可持续 40 分钟以上；Node 侧看不到 stdout，`job.updatedAt` 冻结，面板上它和「进程已挂」长得一模一样，而调度闸门（`parallelLimit` 默认 1）还被它占着。因此 `generate_with_heartbeat()` 起一个 daemon 线程，每 `_HEARTBEAT_SEC = 10.0` 秒重发**当前**阶段与**当前**真实篇数：

- 心跳**不推进 percent**（不谎报进展），只让 Node 区分「慢」（心跳在、篇数偶尔涨）与「僵死」（心跳在、篇数长期不涨）；
- 间隔必须显著小于 `client.js` 的 `silenceMs`（默认 10 分钟），否则心跳自己会被判成卡死；取 10s 还因为阶段 1 的逐文件推进只有心跳能带到面板；
- `stage === 0` 时不发帧（`map_stage` 只映射 1..5）；
- 线程挂在 `adapter.generate` 上而不是调用方，保证 stop 一定在 `finally` 里执行，不会出现「任务已结束、心跳还在污染 stdout」的泄漏；`adapter.generate` 不存在时只装进度桥、不装心跳。

### `action_generate`：config 组装与两条红线

准备 config → 跑 adapter → 把异常翻成契约终态。**这里不判断改了什么、该写哪些文章**——那是 FSoft 的 diff 与 agentic 循环。

非默认配置项与其理由：

| 配置 | 值 | 理由 |
| --- | --- | --- |
| `max_tokens` | 32768 | 聚类 JSON 与总览需要足够输出预算 |
| `max_token_per_module` / `max_token_per_leaf_module` | 36369 / 16000 | 叶子输出量靠 prompts 约束「只写本叶页 + 小步局部替换」控制 |
| `min_modules_for_super_grouping` | 10 | 顶层模块少于 ~11 个时独立的串行 super-grouping 基本被丢弃 |
| `max_depth` | 2 | 控制模块树深度 |
| `request_limit` | payload `requestLimit`（硬顶 1000），缺省 120 | 上游默认 100 与 `doc_guard.run_until_doc_written` 的续发提醒相乘，大模块会撞上限并翻成 `article-missing`，整轮从 done 掉成 partial |
| `agent_retries` | 1 | |
| `use_gitignore` | true | |
| `prompt_caching` | true | |
| `agent_instructions.exclude_patterns` | `source_exclude_patterns(repo_path)` | 见下 |
| `agent_instructions.language` | payload `language`（空值不写） | 上游从 `agent_instructions.language` 读并归一；此前整条链路都没带下来，README 承诺的「默认中文」完全落空 |

**`exclude_patterns` 的意义**：引擎按「旧图 vs 新图」判增量，而 `.codewiki/` 与 `CodeWiki.md` 是每轮都会改写的产物。不排掉它们就永远有「变化」——真实引擎在源码零改动的一轮里也会自报 `outcome=incremental`，图 diff 恒命中 `.codewiki/_meta.yaml`，于是每轮都产出一笔纯记账提交，还白花一次 routing 模型调用。排除只作用于**依赖分析的文件树**（`RepoAnalyzer` 的 `user_exclude_patterns`），不影响 git 变化集采集、`cw index`/基线与 docsDir 输出。孤立 gitlink（被提交但 checkout 不出来的嵌套仓库）必须一起排：它是 tracked 的，`use_gitignore` 拦不住。

增量参数 `updateOptions` 与 `commitId` 由调用方显式给出、引擎不猜；`commitId` 落进 `metadata.json` 的 `generation_info.commit_id`，也就是**下一轮**增量看到的 old commit。`_align_artifact_commit` 在结果出口纠正上游某些分支沿用的旧 `commit_id`。

### 装填运行时守卫（必须在建 adapter 之前）

顺序很重要，原因都写在注释里：

```python
install_channel_breaker(payload["emptyStreakLimit"])       # 模型通道熔断
install_leaf_progress_guard(payload["leafNoProgressLimit"]) # 叶子无净进展守卫（engine_4_engine_2）
install_incremental_adapters(resume=True, ...)             # 仅增量轮
```

- 熔断器必须在**任何 `PydanticAIBackend` 实例化之前**安装：模型对象在 `__init__` 里就由 `create_fallback_models` 建好，晚于此处的 patch 对已建对象无效。
- 两个阈值都用**下标**（`payload[...]`）取：协议两侧必须同源同值，缺了就该当场 `KeyError`，而不是悄悄用另一个值。
- graph 段的重计算修复**已落进仓库内 vendor 的 FSoft 源码**，运行期补丁退役（源码版 1.27s vs 补丁版 1.36s，产物指纹一致），避免叠成两层缓存。
- `techdocs_dir` 放到**仓库外**的临时位置，由 Node 侧读成写集的一部分再落进 `.codewiki/_techdocs/`——上游这一步直接写盘，让它往仓库里写会绕过落地器的写集封闭与回滚。

### 终态收敛：四类异常，各有出口

```mermaid
flowchart TD
    G["adapter.generate()"] -->|"正常返回"| DONE["_done_result<br/>outcome=done"]
    G -->|"ChannelBreakerTripped (BaseException)"| SALV1["_salvage(kind=model-channel-tripped)<br/>usage 从账本读"]
    G -->|"LeafProgressTripped (BaseException)"| SALV2["_salvage(kind=article-failed)"]
    G -->|"SystemExit(0)"| DONE2["_done_result<br/>无变更即正常终态"]
    G -->|"SystemExit(非0)"| FAIL["failure(engine-crashed)"]
    G -->|"Exception"| CLS["_classify_exception"]
    CLS -->|"IncompleteGenerationError / IncompleteDocumentationError"| PART1["partial + article-missing"]
    CLS -->|"RuntimeError('Documentation failed for modules: ...')"| PART2["partial + article-missing / article-failed"]
    CLS -->|"*APIError / ConfigurationError"| SALV3["_salvage(engine-model)"]
    CLS -->|"RepositoryError"| FAIL2["failure(engine-missing)"]
    CLS -->|"KeyboardInterrupt"| CANC["_cancelled_result"]
    CLS -->|"其他"| SALV4["_salvage(engine-crashed)"]
    DONE --> FIN["收尾：missing / _failed_calls_of<br/>→ blockers → partial 或 done"]
```

要点：

- **`_salvage` 的 partial 自救**：一条任务动辄跑几十上百分钟，失败点通常在阶段 3 中途。整轮判 failed 的代价不只是「这次白跑」——`native-run.js` 对 failed 直接 settle 短路，不做原始树留档、不采集受管状态，下一轮增量因为没有持久化状态又退回全量，再跑一遍、再撞同一堵墙。因此**已写文章就降 partial 交付**；一篇都没写出来时仍是 failed（空产物冒充「部分完成」会让基线与面板失真）。
- **熔断出口必须补真实用量**：`adapter.generate()` 的用量只在正常返回或 `except Exception` 分支写进 `job.statistics`，而熔断是 `BaseException`，两条路都不经过。因此 `_usage_of_ledger(adapter)` 直接读 `adapter._usage_ledger`；账本为 `None`（后端初始化阶段就熔断）时返全 0，**绝不在 `except` 块里二次抛出**撕掉协议流。
- **`_failed_calls_of` 的可见性**：上游把 agent 异常吞进 `record.calls` 并给每页记 `verdict="no-op"`，与「这页确实不用改」长得一模一样。插件把这些 `error` 非空的 `leaf_agent` / `missing_pages` 调用翻成 `article-failed` blockers，避免把「模型连续三轮没吐内容」读成「整轮无需改动」。
- **`updateOutcome` 不能猜**：`incremental` / `no_change` / `full_fallback` / `detector_failure` / `None` 是「基线能不能推进」的唯一证据。`_last_update_record` 只在真的进了增量分支时才有值，取不到返回 `None` 而不是编一个 `full`——失去 `full_fallback` 语义会让基线悄悄前移。
- **计数不许恒 0**：`keptCount`（`verdict == 'no-op'` 的页数）、`removedCount`（`pages_removed` 去重）、`unmappedCount`（`repair.orphans` 长度）都取自引擎 `UpdateRecord` 的原生字段。
- **`artifacts.stateFiles` 只报磁盘上真实存在的跨轮状态文件**（顶层 `*.json`、`temp/reference_index.json`、`temp/artifact_index.json`、`temp/dependency_graphs/*`）。不让上层按白名单猜：白名单写错会把「引擎其实没产出依赖图」误记成「已持久化」，下一轮拿着空图跑，图 diff 恒为空，于是永远 `no_change`。
- **`doctor` 是环境可信性门禁**：`import codewiki` + `pip check`，在生成**之前**问清楚，避免装到一半的 venv 让 FSoft 在生成中途崩掉、一整轮模型调用白烧。`engine-missing` / `engine-deps` 两个错误码。

### 并发保护：`_acquire_docs_dir_lock`

同一 `docsDir` 同一时刻只允许一个引擎进程写。锁文件常驻不删除（否则释放后 `unlink` 与等待方 `open→lock` 之间存在「两个进程各持不同 inode 的同名牌锁」窗口）。抢不到时读 `<lock>.pid`：只有确认命令行含 `entry.py`（防 PID 复用误杀无关进程）、且不是自己的祖先进程时，才用 `_kill_pid_tree` 终止旧进程并接管；超时（默认 20s）则回 `failure("engine-timeout")`。Windows 用 `msvcrt.locking`（偏移 4096 避开常见零字节锁冲突），POSIX 用 `fcntl.flock`。

### 退出码

进程退出码只表达**进程层**结果，语义以最后那条 `result` 行为准。协议破坏（空 stdin、非法 JSON、未知 action）用 **0 退出 + failed result** 表达，让 Node 拿到结构化的失败原因而不是一句「exit 1」。`KeyboardInterrupt` 落到 `__main__` 时仍尽量补一条 `cancelled` result。

---

## 五、`channel_breaker.py`：模型通道空产出熔断

### 要解决的问题

上游返回 200 却只给 usage + finish（无正文、无工具调用）时，pydantic-ai 会当成「这一轮模型没说话」并按 `max_output_retries`（默认 3）**原地重试**，每次重试都带全量 message_history。真机记录里出现同一叶子连续 52 次请求、inputTokens 恒为 74,817。两个放大器让它变成额度黑洞：

1. `max_output_retries` 是 **per-run** 的，不跨叶子共享，同一上游故障轮到每个叶子各烧满一份；
2. 引擎里到处是 `except Exception`，一个叶子失败只记一条 error 就继续下一个，`Step 6.1` 还会对缺页再跑一遍 generate。

### 做法：在 `Model.request` 数空产出

选这个位置而不是桥或 agent 循环，理由是计数在这里才**跨叶子共享**（进程内所有 `PydanticAIBackend` 共用同一个 breaker）、停在**第 N 次**而不是等重试到上限（N+1 次）才失败、熔断后每个后续调用在入口即抛、一分钱不花。

```mermaid
flowchart LR
    A["GuardedModel.request"] --> B{"breaker.tripped?"}
    B -->|"是"| T["note(False) → 抛 ChannelBreakerTripped"]
    B -->|"否"| C["self.wrapped.request(...)"]
    C -->|"ModelHTTPError code=empty_response_breaker"| T2["breaker.trip(桥侧判定)"]
    C -->|"429 且非 QUOTA"| T3["breaker.trip(限流)"]
    C -->|"正常 response"| D["note(_produced(response))"]
    D -->|"空产出 +1"| E{"streak >= limit?"}
    E -->|"是"| T
    E -->|"否"| F["正常返回"]
```

### 关键设计细节

- **`ChannelBreakerTripped` 继承 `BaseException`**：这是刻意的。上面那些 `except Exception` 会把普通异常吞成「这页无需改动」，整轮照样报 done；只有非 `Exception` 才能穿过它们到达 `entry.py` 的 `action_generate`，由那里翻成契约终态。
- **衰减而非清零**：空产出 +1、有产出 -1（下限 0）。若「有产出即清零」，多叶子共享通道时健康流量会把故障叶子的计数不断冲回 0，实测 A 连空 6 次、B 正常 6 次交替时 `max_streak` 只有 2，熔断永不触发。衰减语义下空产出与正常产出 1:1 交替时计数原地踏步，故障占比过半就持续上涨；通道真恢复时计数照样归零。
- **`_produced(response)`**：只吃 reasoning 的响应算空（它既不能让引擎写文章，又已经计过费，正是要熔断的那种）；空字符串的 `TextPart` 也算空。用 `part_kind` 字符串判而不用 `isinstance`，因为 part 类在 pydantic-ai 各版本间会改名 / 搬家。
- **桥侧熔断回 `error.code = empty_response_breaker`，HTTP 400 而不是 503**：openai SDK 的 `_should_retry` 只对 408/409/429/>=500 返回 True，400 是它唯一不重试的 4xx；503 会落进 `>=500` 被 SDK 重试，又被 pydantic 归成 `ModelUnavailableError` 命中 `fallback_on` ——三重放大。
- **429 也判停（`_is_rate_limit_error`）**：非 429 的可恢复错误由桥内重试，429 由上层重新提交接力。`ACCOUNT_QUOTA` / `QUOTA` 虽然也映射成 429，但重提只会白撞上游，因此不算。
- **`_disable_openai_sdk_retries()`**：openai SDK 默认 `max_retries=2`，收到 429 会自行 sleep 退避重试。包一层构造默认值把 `max_retries` 设为 0，显式传了就尊重调用方。
- **不再包 `FallbackModel`**：上游是 `FallbackModel(main, fallback, ...)` 而本插件恒把 `fallback_model` 设成 `main_model`，主模型重试到上限后命中 `fallback_on`，于是切到**同一个模型、同一条桥、同一个上游**再烧一遍，纯双倍成本。`factory()` 因此断言 `config.fallback_model == config.main_model`，不等就直接 `RuntimeError` ——非同源 fallback 的熔断语义未定义，写成崩溃比写成永远不执行的分支诚实。
- **`GuardedModel(UsageModel(create_main_model(config)))`**：包在 `UsageModel` 外层而不是替换它，逐请求记账必须照旧生效。只覆盖非流式路径（引擎全部走 `agent.run()`，没有事件流消费者）。
- **按值遍历 `sys.modules` 替换引用**：`from X import f` 在导入时就复制了引用，只改定义处拦不住调用点。这里把所有持有同一函数对象的模块一起换掉；**一个都没换到就 `RuntimeError`**，拒绝静默继续。
- **`call_llm` 也要包**：聚类与 super-grouping 走裸 `call_llm`（同步 OpenAI 直连），不经过 `GuardedModel`；不包的话桥侧 400 熔断会被当成普通 `BadRequestError` 包成 `engine-model`（并发批次继续撞桥），聚类连续拿到 200 空内容也只会静默退化成目录兜底模块。
- **pydantic 的 import 全在 `install()` 里**：本模块被 `entry.py` **顶层**导入（except 子句需要稳定的异常类型），而 `entry.py` 的 doctor 专门用来诊断「依赖缺失 / 损坏」的环境。顶层拉 pydantic-ai 会让「pydantic 装坏了」变成入口自己 `ImportError` 崩溃、Node 侧只拿到 `engine-crashed`，正好废掉 doctor 的意义。

---

## 六、`context_budget.py`：会话历史的外发预算

长跑的叶子 agent 在单个会话里会积累大量工具参数与工具返回。这个模块只改**外发历史**，不动磁盘上的文件内容，也不让模型丢掉当前工作锚点。

### 四条原则

1. 跨会话不混用（每个叶子 / 子模块代理各自 `agent.run`，提醒轮也走这里裁剪）；
2. **原位替换，不删整条消息**：保留 `ToolCallPart` 与 `ToolReturnPart` 的 `tool_call_id` 配对，避免 OpenAI 兼容上游报 tool_call 配对错误；
3. 旧大工具参数先瘦身：`str_replace` 的 `file_text` / `new_str` / `content` 在写入成功后不再需要逐字留在上下文里，只保留最近窗口（`keep_recent`）内的完整参数；
4. 旧大工具返回再瘦身：`view` / `read_code_components` 的旧输出超出窗口后替换为带**行数 / 字符数**的占位说明，提示模型按行段或组件重读，降低重读概率。

### 两轮裁剪

| 轮次 | 触发 | 动作 |
| --- | --- | --- |
| 第一轮 | 位置早于 `cutoff = max(1, n - keep_recent)` | 工具返回 > `max_return_chars` 换成占位摘要；工具参数 > `max_args_chars` 走 `_compress_str_replace_args` |
| 第二轮 | 估算总 token > `max_tokens` | 保护首条消息（任务说明）与末尾 `max(2, keep_recent)` 条，从最老的非首条开始，按 `tighter_chars = (4000, 1500, 500)` 逐档压到 `target_tokens`；非编辑类参数超过阈值时降级为 `<N chars omitted>` |

`trim_history` 返回**新列表**；`_replace_in_part` 用 `dataclasses.replace` 复制 part，替换失败时保留原 part（裁剪是优化，不是功能）。

### 参数与环境变量

可覆盖（便于压测与回滚）：`DSH_CW_KEEP_RECENT_MSGS`（10）、`DSH_CW_TOOL_RETURN_KEEP_CHARS`（12000）、`DSH_CW_TOOL_ARGS_KEEP_CHARS`（8000）、`DSH_CW_MAX_HISTORY_TOKENS`（90000）、`DSH_CW_TARGET_HISTORY_TOKENS`（55000）。token 估算固定 `CHARS_PER_TOKEN = 3.0`（中文为主的上下文下的保守取值）。

### `history_capabilities()`

返回 `[ProcessHistory(trim_history)]` —— pydantic-ai 的 `ProcessHistory` capability 挂点；`ImportError` 时**只警告并返回空列表**，让裁剪优雅降级而不是让编译挂掉。

---

## 七、跨层交互时序

一次典型的取消 / 超时路径把本模块的四个部分串起来：

```mermaid
sequenceDiagram
    participant U as 宿主/UI
    participant CL as client.js
    participant EN as entry.py
    participant FS as FSoft 引擎
    participant CB as ChannelBreaker
    participant PT as process-tree.js
    participant PR as proofread.js
    participant OU as output.js

    CL->>EN: {"requestId","action":"generate", ...payload}
    EN->>EN: emit_hello(), 装 _ProtocolOnly 与 UTF-8
    EN->>CB: install(payload["emptyStreakLimit"])
    EN->>FS: CLIDocumentationGenerator(...).generate()
    FS-->>EN: progress_tracker 调用（被 bridge_progress 旁路替换）
    EN-->>CL: {"type":"progress", stage, percent, writtenCount}
    EN-->>CL: 心跳 progress（每 10 秒，不推进 percent）
    CB-->>EN: ChannelBreakerTripped（连续空产出 / 429）
    EN-->>CL: result(outcome=partial, blockers, usage)
    CL->>PT: terminateProcessTree(pid)（用户取消时）
    PT-->>CL: {ok, rootAlive, method}
    CL->>OU: validateOutput({docsDir, repoRoot})
    OU-->>CL: problems[{kind:"dead-link", source, target}]
    CL->>PR: proofreadPages({docsDir, sources, chat})
    PR-->>OU: 改写后的页（下一轮校验重新判）
```

## 八、可维护性约定（后续改动应当遵守）

- **`problems` 的 `kind` 是公共 API**：新增类别必须先登记进 `OUTPUT_PROBLEM_KINDS`，`validateOutput` 会用 `push()` 强制检查；上层一律按 `kind` 分派，不匹配文案。
- **判据禁止静默放宽**：缺页、死链都不允许从 problem 降级成 warning；要豁免必须先给出可证伪的判据（如根页别名只豁免根目录的 `README.md` / `overview.md`）。
- **协议流是单写入点**：任何新输出都必须经 `emit()`；任何 FSoft 的打印都只能到 stderr。
- **阈值必须两侧同值**：`emptyStreakLimit` / `leafNoProgressLimit` / `CONTRACT_VERSION` / `ENGINE_STAGES` 都由 Node 侧下发或与 `lib/engine/contract.js` 双向对账，缺项应显式失败而不是回退到本地默认值。
- **观测层永不致命**：`_DetailHandler`、心跳、`_doc_fingerprints`、`_count_docs`、`_align_artifact_commit` 的异常都被吞掉并留日志——但它们掩盖的产物问题必须由校验层如实上报，不能反过来让观测层替判据兜底。
- **`BaseException` 是熔断与守卫的传声通道**：新增的「必须穿透 `except Exception`」信号应同样继承 `BaseException`，并在 `entry.py` 中显式收口（否则会撕掉协议流）。

## 相关文档

- 模块树与上层编排：[engine_4](engine-4.md)、[engine_4_engine_2](engine-4-engine-2.md)（`fsoft_runtime.py`、`leaf_progress_guard.py`）
- 引擎协议与契约：[engine](engine.md)（含 [engine_protocol_client](engine-protocol-client.md)、[engine_apply_plan](engine-apply-plan.md)、[engine_article_governance](engine-article-governance.md)）、[engine_2](engine-2.md)
- 原生运行与桥：[engine_3](engine-3.md)（[engine_3_native_run](engine-3-native-run.md)、[engine_3_native_state](engine-3-native-state.md)、[engine_3_openai_bridge](engine-3-openai-bridge.md)）
- 质量门与搜索（下游消费 `problems`）：[engine_5](engine-5.md)、[engine_5_quality_gate](engine-5-quality-gate.md)、[engine_5_python_runtime](engine-5-python-runtime.md)
- 宿主集成与打包：[Extension_UI,_Command_Controller,_and_Host_Integration](extension-ui-command-controller-and-host-integration.md)、[package.json 与打包](fsoft-engine-update-record-and-packaging.md)
