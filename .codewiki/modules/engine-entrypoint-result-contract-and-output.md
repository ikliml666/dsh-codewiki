---
title: 引擎入口、结果契约与产物输出
type: module
source_files:
  - lib/engine/client.js
  - lib/engine/contract.js
  - lib/engine/output.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Production_and_FSoft_Engine_Runtime/FSoft_Engine_JS_Runtime/Engine_Entrypoint,_Result_Contract,_and_Output.md
---
# 引擎入口、结果契约与产物输出

本模块是 `@ikliml666/dsh-codewiki` 原生 FSoft 引擎通道在 Node 侧的**三块基础设施**：进程入口与协议适配（`lib/engine/client.js`）、跨进程结果契约（`lib/engine/contract.js`）、引擎产物读取与自洽校验（`lib/engine/output.js`）。迁移后 Node 不再自行计算依赖图、聚类或文章正文，一切语义事实都来自 Python 引擎的一次返回；这三个文件共同保证「引擎到底做成了没有」这件事有唯一、可机读、可校验的答案。

三者按数据流串联：`client.js` 把受管子进程产出的 JSON-lines 翻译成 `contract.js` 定义的 `EngineResult / EngineProgress / EngineError`；`output.js` 把结果指向的 `docs` 目录读成结构化事实并判定产物自洽性，再交给下游的质量门与落地器。

| 组件 | 关键导出 | 职责一句话 |
| --- | --- | --- |
| `lib/engine/client.js` | `runEngine`, `createProtocolReader`, `ENGINE_PROTOCOL_VERSION` | 起停受管子进程，逐行解析协议，把超时/取消/崩溃/协议破坏归一成可机读失败 |
| `lib/engine/contract.js` | `engineResult`, `engineProgress`, `engineError`, `validateEngineResult`, `ENGINE_CONTRACT_VERSION`, `ENGINE_STAGES`, `TERMINAL_OUTCOMES`, `UPDATE_OUTCOMES`, `BLOCKER_KINDS`, `ENGINE_ERROR_CODES` | 固定结果/进度/错误的数据结构与语义硬不变量，纯函数校验 |
| `lib/engine/output.js` | `collectOutput`, `buildWritePlan`, `validateOutput`, `bodyLength`, `relativeLinks`, `pageAliases`, `overviewStaleLinks`, `OUTPUT_PROBLEM_KINDS` | 只读解析引擎 `docs` 目录，委托映射，产出可机读的 `problems` 列表 |

## 总体架构与依赖边界

```mermaid
flowchart TB
  subgraph Orchestration["上层编排（见扩展编排与作业控制）"]
    JOB["index.js / JobService<br/>动作 doctor/generate/update/cancel"]
  end

  subgraph ThisModule["本模块：入口、契约、输出"]
    CLIENT["client.js<br/>runEngine + createProtocolReader<br/>协议版本 1"]
    CONTRACT["contract.js<br/>engineResult / engineProgress / engineError<br/>validateEngineResult · 契约版本 3"]
    OUTPUT["output.js<br/>collectOutput / buildWritePlan / validateOutput"]
  end

  subgraph PeerJS["JS 运行时兄弟模块"]
    BRIDGE["LLM_and_OpenAI_Bridge<br/>模型通道与 HTTP 桥"]
    LIFECYCLE["Native_Runtime_Lifecycle_and_Snapshot_State<br/>进程树终止 / 快照 / 状态"]
    MAPPING["Documentation_Mapping,_Proofreading,_and_Links<br/>mapping.js 四条硬规则"]
    GATE["Native_Output_Application_and_Quality_Gate<br/>quality-gate.js + apply-plan.js"]
  end

  subgraph PyEngine["Python 引擎运行时"]
    ENTRY["python/entry.py<br/>hello / progress / result / error<br/>心跳线程"]
  end

  JOB -->|请求行 JSON + 超时/信号| CLIENT
  CLIENT -->|spawn detached| ENTRY
  ENTRY -->|stdout JSON-lines| CLIENT
  CLIENT -->|构造 progress/result/error| CONTRACT
  CONTRACT -->|EngineResult + protocolViolations| JOB
  CLIENT -->|terminateProcessTree| LIFECYCLE
  ENTRY -->|模型调用| BRIDGE
  JOB -->|docsDir / componentFiles| OUTPUT
  OUTPUT -->|页面清单 + 四个 JSON| MAPPING
  OUTPUT -->|problems / collected / mapped| GATE
  GATE -->|裁决与落盘| JOB
```

**职责边界（刻意保持窄）**：

- `client.js` 不实现聚类、图 diff、文章写作；不读凭证、不连模型（模型通道由 [LLM_and_OpenAI_Bridge.md](llm-and-openai-bridge.md) 提供）；不写 `.codewiki`（产物落盘与基线由 [Native_Output_Application_and_Quality_Gate.md](native-output-application-and-quality-gate.md) 负责）。
- `contract.js` 只做纯数据校验，不碰文件、进程或模型；因纯函数特性可被单元测试逐条钉死。
- `output.js` 只判「产物自身是否自洽」，不重复 `mapping.js` 的映射规则，也不做目标格式闸门（frontmatter、锚点、写集冲突属于阶段 3 的质量门）。

相关模块参考：[FSoft_Engine_JS_Runtime.md](fsoft-engine-js-runtime.md)、[FSoft_Engine_Python_Runtime.md](fsoft-engine-python-runtime.md)、[Extension_Orchestration_API_and_Worker.md](extension-orchestration-api-and-worker.md)、[Article_and_Wiki_Document_Pipeline.md](article-and-wiki-document-pipeline.md)。

---

## 一、进程入口与 JSON-lines 协议（`client.js`）

### 1.1 协议版本与可调参数

`ENGINE_PROTOCOL_VERSION = 1` 与 `ENGINE_CONTRACT_VERSION = 3` **互相独立**：前者管「stdout 每一行怎么长」，后者管「结果对象的字段与语义」。

| 常量 | 默认值 | 说明 |
| --- | --- | --- |
| `DEFAULT_MAX_LINE_BYTES` | `4 * 1024 * 1024`（4 MB） | 单行上限；超限记 `line-too-long` 并跳过，防引擎失控吐超长行吃内存 |
| `DEFAULT_STDERR_TAIL` | `4000` 字符 | `stderrTail` 保留的尾部长度，崩溃时把现场直接带进错误信息 |
| `DEFAULT_SILENCE_MS` | `max(30_000, DSH_CODEWIKI_ENGINE_SILENCE_MS \|\| 600_000)` | 静默判定阈值；`entry.py` 心跳为 60s，默认留 10 倍余量以区分「慢」与「死」 |
| `DEFAULT_RESULT_GRACE_MS` | `2000` ms | `result` 已到后给进程自行退出的窗口；超时即杀并**按已收 result 收尾** |
| `timeoutMs` | `600000` ms（10 分钟） | `runEngine` 自身默认；上层 `nativeEngineTimeoutMs` 配置默认 180 分钟，由调用方显式传入 |
| `graceMs` | `3000` ms | 传给 `terminateProcessTree` 的进程树终止宽限 |

### 1.2 六条协议不变量

`client.js` 文件头把协议不变量显式钉死，与 `test-engine-client.mjs` 的断言对应：

| # | 不变量 | 违规处理 |
| --- | --- | --- |
| 1 | stdout **只**是 JSON-lines | 非 JSON 行记 `not-json`，**不丢弃**已收结果 |
| 2 | 每条消息带匹配的 `requestId` | 不匹配/缺失记 `unknown-request`，绝不参与本次结果 |
| 3 | 没有 `result` 消息 = 协议破坏 | 即使退出码为 0 也判失败 |
| 4 | 退出码只表达**进程层**结果 | 语义以 `result` 为准；`done` + 非零退出保留 `done` 并记 `nonzero-exit`；退出 0 + 语义 `failed` 仍是失败 |
| 5 | 取消是终态 | 取消后到达的 `result` 记 `late-result` 并丢弃 |
| 6 | 重复 `result` 先到者赢 | 后到的记 `duplicate-result`，视为引擎 bug |

### 1.3 增量式读取器 `createProtocolReader`

`createProtocolReader({ requestId, maxLineBytes })` 是纯逻辑状态机，不碰进程，因此可按任意字节切分喂入（模拟管道分包），并保证多字节 UTF-8 跨 chunk 不被切坏。

- `push(chunk)`：按 `0x0a` 换行切帧，逐行交给 `handleLine`；返回本次新解析出的 `progress` 快照供实时回调。缓冲残留超过 `maxLineBytes` 时直接清空并记 `line-too-long`。
- `handleLine(text)` 的分类结果：

| 类型 / 情形 | 判定 | 分类返回 |
| --- | --- | --- |
| `hello` | 检查 `protocolVersion !== ENGINE_PROTOCOL_VERSION` → `protocol-version` 违规 | `hello` |
| `requestId !== options.requestId` | `unknown-request` 违规（含缺失 id） | `violation` |
| JSON 解析失败 / 非对象 / 数组 | `not-json` 或 `bad-shape` 违规 | `violation` |
| `progress` | `engineProgress(msg)`，构造失败记 `bad-shape` | `progress` |
| `error` | `engineError(msg.error ?? msg)`，属于**语义失败**，后面仍可能有 `result` | `error` |
| `result` | 取消态 → `late-result`；已有 result → `duplicate-result`；否则 `engineResult(msg.result ?? {})`，失败记 `bad-result` | `result` / `violation` |
| 其它 `type` | `bad-shape`（未登记类型） | `violation` |

- `markCancelled()`：声明取消态，此后 `result` 一律记 `late-result`。
- `end()`：把缓冲区里未换行的半行记为 `not-json`（截断的 JSON 不能当结果），幂等；返回 `{ result, progress, errors, violations, cancelled, endedWithResult, ended }`。

### 1.4 `runEngine` 生命周期与分支决策

`runEngine(options)` 校验 `requestId` 与 `action`（必须是 `doctor|generate|update|cancel`），通过 `spawnPlan` 规范化 `{ command, args, env, cwd }`，以 `stdio: ['pipe','pipe','pipe']` 启动子进程；POSIX 上 `detached: true` 以形成独立进程组（Windows 走 `taskkill /T`）。请求以**一行 JSON + 换行**写入 stdin，随后 `child.stdin.end()`（引擎读到 EOF 才开始工作）。

```mermaid
flowchart TD
  START["runEngine(options)"] --> VALID{"requestId / action 合法?"}
  VALID -->|否| THROW["抛出 Error"]
  VALID -->|是| SPAWN["spawnPlan + spawn(detached on POSIX)"]
  SPAWN -->|spawnPlan 失败 / spawn 异常| FAILMISS["fail('engine-missing')"]
  SPAWN -->|成功| WRITE["写一行请求 JSON 并关闭 stdin"]
  WRITE --> RACE{"Promise.race 首个事件"}
  RACE -->|spawn-error| FAILMISS
  RACE -->|timeout| KILLT["killTree('timeout')<br/>writtenCount > 0 ? partial : failed<br/>error.code = engine-timeout"]
  RACE -->|silence| KILLS["killTree('silence')<br/>writtenCount > 0 ? partial : failed<br/>error.code = engine-timeout"]
  RACE -->|abort| MARK["reader.markCancelled() + killTree('abort')<br/>outcome = cancelled"]
  RACE -->|result-grace| KILLR["killTree('result-grace')<br/>按已收 result 收尾"]
  RACE -->|exit| DRAIN["等待 stdout end（2s 保险）"]
  KILLT --> DRAIN
  KILLS --> DRAIN
  MARK --> DRAIN
  KILLR --> DRAIN
  DRAIN --> HAS{"seen.endedWithResult?"}
  HAS -->|否| NORES["exitCode != 0 → engine-crashed<br/>否则 engine-protocol<br/>message 附 stderr 尾部"]
  HAS -->|是| NONZERO{"未主动终止且 exitCode != 0?"}
  NONZERO -->|是| VIOL["追加 nonzero-exit 违规"]
  NONZERO -->|否| FINISH
  VIOL --> FINISH["finish(seen.result)<br/>附带契约与运行元数据"]
  NORES --> FINISH
  FAILMISS --> FINISH
  KILLT --> FINISH
  KILLS --> FINISH
  MARK --> FINISH
```

关键分支语义：

- **进度推送**：`flushProgress()` 按 `reported.count` 增量调用 `onProgress`。**故意不吞消费者异常**——`native-run.js` 在阶段名不匹配时会当场抛错，若在此吞掉，编程错误会退化成「某一帧悄悄丢了、任务照样报成功」；异常从 `data` 事件冒出后由调用方收成 `engine-crashed`。
- **`stderr`**：累积到 `stderrBuf`（超过 `DEFAULT_STDERR_TAIL * 4` 时截断保留尾部两倍），实时通过 `onLog({ kind: 'stderr', text })` 透出（回调异常被忽略）。
- **`timeout`**：杀进程树并最多等 5s 让 `exit` 落地。取最后一条 `progress` 的 `writtenCount`：**> 0 → `partial`**（带 `engine-timeout` blocker，允许基线推进以打破「永远跑不完 → 基线不动 → 重跑」死循环），否则 `failed('engine-timeout')`。
- **`silence`**：定时轮询 `Date.now() - lastFrameAt >= silenceMs` 且 `child.exitCode === null`。心跳由 `entry.py` 提供，正常引擎不会静默这么久；判据与 `timeout` 一致（已写篇数决定 `partial` / `failed`），但文案明确指出「心跳也停了，判定引擎卡死」。此机制源于 0.16.9 真机事故：僵死引擎曾独占 180 分钟调度闸门。
- **`abort`**：`reader.markCancelled()` 后杀进程树，写入数只取已确认的 `progress`，绝不采用迟到的 `result`，并追加 `engine-cancelled` 违规。
- **`result-grace`**：`result` 到达即启动一次性宽限计时器；超时说明引擎收尾卡住（僵死线程、未关 pipe、未退的事件循环），此时杀进程树但**保留已确定的语义结果**，不把成功改判成超时/卡死。
- **收尾 `finish()`**：幂等，附加 `contractVersion: ENGINE_CONTRACT_VERSION`、`requestId`、`action`、`protocolViolations`、`exitCode`、`exitSignal`、`terminated`、`stderrTail`、`durationMs`、`startedAt`、`finishedAt`。只对「未被主动终止且退出码非零」追加 `nonzero-exit` 违规，避免污染已明确的结果。

进程树终止的具体实现（Windows `taskkill /T /F`、POSIX `SIGTERM → SIGKILL` 进程组）见 [Native_Runtime_Lifecycle_and_Snapshot_State.md](native-runtime-lifecycle-and-snapshot-state.md)；Python 侧的 `hello` / `emit_result` / `_ProtocolOnly` 输出改道见 [FSoft_Engine_Python_Runtime.md](fsoft-engine-python-runtime.md)。

---

## 二、跨进程结果契约（`contract.js`）

契约把三件事固定下来，防止下游（JobService 终态判定、面板、cw 基线、自动提交、降级提醒）各自猜「引擎到底成功了没有」——0.14.0 曾出现「1 篇成功 + 19 篇失败仍报 done」的缺陷。

### 2.1 枚举与版本

- `ENGINE_CONTRACT_VERSION = 3`。阶段枚举是契约的一部分，**改阶段必须升版本**。
- `ENGINE_STAGES`（顺序即推进顺序）：`env` → `graph` → `cluster` → `articles` → `proofread` → `validate` → `index` → `baseline` → `commit`。
  - `env`：Python 解释器/venv/依赖锁定校验（doctor）；
  - `graph`：依赖图构建（无 LLM）；`cluster`：模块聚类（LLM）；`articles`：模块文章写作（agentic 工具循环）；
  - `proofread`：语义校对（只处理质量门报出的死链源页，改完重判一次门；版本 3 补登，修复 0.17.32「校对格子不亮」）；
  - `validate`：文章质量门；`index`：cw index；`baseline`：cw meta update（仅完整成功推进）；`commit`：自动提交 `.codewiki/` 与 `CodeWiki.md`。
- `TERMINAL_OUTCOMES = ['done', 'partial', 'failed', 'cancelled']`。
- `UPDATE_OUTCOMES = ['incremental', 'no_change', 'full_fallback', 'detector_failure']`：来自 `update_record.json:outcome` 的**增量结局**，不是终态，而是决定「基线能否推进」的第二个证据源。`full_fallback` / `detector_failure` 意味着引擎没真正做增量，基线不能照推进；`null` 表示本轮非 update。
- `BLOCKER_KINDS`：`article-failed`、`article-missing`、`unmapped-change`、`unmapped-page`、`quality-gate`、`index-failed`、`baseline-failed`、`commit-failed`、`engine-error`、`cancelled`、`incremental-fallback`、`engine-timeout`、`model-channel-tripped`。新增只允许**追加**，消费者按 `kind` 分派，不得改名。
  - `engine-timeout` 与 `model-channel-tripped` 将「超时被救回」和「模型通道熔断」从泛化的 `engine-error` 中拆出：前者可直接重跑，后者需查模型可用性/额度，处置动作不同。
- `ENGINE_ERROR_CODES`：`engine-missing`、`engine-deps`、`engine-timeout`、`engine-cancelled`、`engine-crashed`、`engine-protocol`、`engine-model`、`engine-output`、`engine-unknown`。其中 `RETRYABLE_CODES = { engine-timeout, engine-model, engine-unknown }`，其余视为确定性失败。

### 2.2 构造函数与硬不变量

| 构造 | 归一化规则 | 非法输入行为 |
| --- | --- | --- |
| `engineResult(input)` | `outcome` 枚举；`blockers` 经 `normalizeBlocker`（未登记 `kind` 降级为 `engine-error`，`detail` 截断 2000）；计数经 `num`（非正数归 0）；`checks` 经 `normalizeChecks`（`name` 为字符串且 `ok === true` 才算过）；`usage` 经 `normalizeUsage`；`stage` 未登记归 `null`；`updateOutcome` 未登记则拒绝 | **抛错**，契约破坏必须响 |
| `engineProgress(input)` | `stage` 必须属于 `ENGINE_STAGES`；`percent` 夹到 `[0,100]` 取整；附带 `writtenCount/failedCount/totalCount/pagesWritten/detail/usage/at` | 抛错（阶段名写错立即暴露） |
| `engineError(input)` | `code` 未登记归 `engine-unknown` 并在 `rawCode` 保留原文；`message` 截断 4000；自动计算 `retryable` | 不抛，做降级归一 |

`engineResult` 的语义硬不变量（由 `engineResult` 与 `validateEngineResult` 双重保证）：

1. `done` = 完整成功，**不许**带 `blockers`；
2. `partial` = 部分完成，**必须**带至少一条 `blockers`；
3. `failed` **必须**带 `error`；
4. `cancelled` 可带 `blockers` 说明已写成的部分；
5. `updateOutcome` 一旦给出就必须是登记过的枚举值，防止「引擎退全量」被洗成增量成功。

返回对象中的其他重要字段：`checks`（仅 doctor 填写；空数组表示「该动作没有自检」，不能理解为「全部检查失败」）、`engine`（`version/commit/python` 与 `deps.ok/summary` 依赖闭合证据）、`artifacts`（`docsDir`、引擎自报的 `rawTreeDir`、`updateRecord`、消费前保留的整棵原始树快照 `rawTree` 与 `rawTreeFiles`）。

### 2.3 反序列化边界校验 `validateEngineResult`

面向「可能来自外部/旧版本/磁盘」的结果对象，**不抛错**，返回 `{ ok, errors }` 逐条列出问题：

```mermaid
flowchart LR
  IN["外部结果对象"] --> V1["必须是非数组对象"]
  V1 --> V2["contractVersion === 3"]
  V2 --> V3["outcome 合法且<br/>done/partial 阻塞一致性"]
  V3 --> V4["五项计数为非负有限数<br/>written/failed/kept/removed/unmapped"]
  V4 --> V5["blockers 为数组且每项 kind 已登记"]
  V5 --> V6["failed 必须有 error 对象<br/>updateOutcome 必须已登记或 null"]
  V6 --> OUT["{ ok, errors[] }"]
```

注意分工：`engineResult` 用于**构造**并做严格归一，`validateEngineResult` 用于**消费边界**逐条检查（不检查 `stage`/`error.code` 枚举，也不做字段补全）。`normalizeBlocker` 同时被两者共享，是 blocker 归一化的唯一入口。

---

## 三、产物读取与自洽校验（`output.js`）

### 3.1 只读采集与映射委托

`collectOutput({ docsDir })` 返回 `{ docsDir, exists, pages, json, problems }`，**只读、不抛**，坏输入一律变成 `problems`：

- `pages`：`docs` 下所有 `.md` 页，**递归**收集（`hierarchical` 布局把子模块页放在子目录里），跳过隐藏目录与 `temp/`（工作目录：依赖图/引用索引/artifact 索引），按 POSIX 相对路径排序。
- `json` 四个文件：`metadata.json`、`module_tree.json`（必需，缺失分别记 `missing-metadata`、`missing-module-tree`）；`first_module_tree.json`、`update_record.json`（可选，首轮全量没有 `update_record`；存在但解析失败一律记 `bad-json`，绝不因「可选」而吞掉坏文件）。`readJsonIfExists` 还会剥离 BOM。

`buildWritePlan({ docsDir, componentFiles, overviewName = 'overview.md', repoRoot })` 先 `collectOutput`，再把页面清单、模块树、组件文件证据、`metadata`、`updateRecord` 交给 `mapping.js` 的 `mapFsoftOutput`（四条硬规则见 [Documentation_Mapping,_Proofreading,_and_Links.md](documentation-mapping-proofreading-and-links.md)）。`repoRoot` 给了才额外校验组件 id 推导出的源文件路径是否存在。

### 3.2 辅助判据

- `bodyLength(text)`：跳过首个标题行与空白后的正文字符数，为 0 即「只有标题的空壳页」。
- `relativeLinks(text)`：正则收集 markdown 相对链接，跳过锚点、带 scheme 的外链（`http:`、`mailto:`、`data:` 等）与图片 data URI；先用 `../article-contract.js` 的 `stripCode` 做**等长替换**剔除代码块，避免文章里讲解语法的 `[文字](x.md)` 被误判死链（真机 `job-mw32wsci-h` 曾因此整轮从 `done` 掉成 `partial`）。
- `pageAliases(pages)`：处理引擎页名与正文写法的三条固定分歧（模块名带扩展名 `X.ts.md` ↔ `X.md`、子模块页 `<dir>/<dir>_Y.md` ↔ `<dir>/Y.md`、kebab-case 落地名 ↔ 下划线原名）。**只在唯一命中时**给别名；同目录多个候选或仅名字相近都不猜。
- `overviewStaleLinks({ overviewText, pages, moduleTree })`：检查 overview 正文中指向当前页集合（含别名）之外 `.md` 的陈旧链接；`moduleTree` 为空（whole-repository 模式）时返回 `[]`，不凭猜测删页。
- `ROOT_PAGE_ALIASES = { 'README.md', 'overview.md' }`：上游入口页历史别名，映射到本仓库的 `WIKI_ENTRY`（`CodeWiki.md`）；只豁免根目录下这两个名字，子目录 `sub/README.md` 仍按真实目标校验。

### 3.3 `validateOutput` 的 11 类问题

`OUTPUT_PROBLEM_KINDS` 稳定、可机读，上层按 `kind` 分派而非匹配文案；`validateOutput` 返回 `{ ok, problems, mapped, collected, stats }`，**不抛也不修任何东西**，`ok = problems.length === 0`。

| `kind` | 触发条件 |
| --- | --- |
| `missing-docs-dir` | 未提供 `docsDir` 或目录不可读 |
| `missing-metadata` | 缺 `metadata.json`（无法确定 commit/layout） |
| `missing-module-tree` | 缺 `module_tree.json`（无法确定归属与 `source_files`） |
| `empty-module-tree` | `module_tree.json` 为 `{}` 且页数 > 1：归属证据整体缺失，增量归属不可用 |
| `bad-json` | JSON 存在但不可解析，或页面文件不可读 |
| `entry-missing` | 没有 `overview.md`，即没有 `CodeWiki.md` 入口 |
| `empty-body` | 页面除标题外没有正文 |
| `article-missing` | 模块树里有模块但没产出对应页（由 `mapped.warnings` 中「未产出」升级） |
| `unmapped-page` | 页在 `docs` 里却映射不到 wiki 的任何位置 |
| `source-missing` | `source_files` 指向的文件在 `repoRoot` 中不存在（给了 `repoRoot` 才检查） |
| `dead-link` | 正文里指向 `docs` 内相对 `.md` 路径，但目标既不在计划页也不在落地页里 |

校验按固定顺序执行：

1. 入口存在性（`mapped.entry`）与 `empty-module-tree` 降级事实；
2. 逐页读正文，判 `empty-body`，并构建 `plannedPages`（引擎原始页名）、`landedPages`（落地 basename）与 `aliases = pageAliases(collected.pages)`；
3. `mapped.unmapped` → `unmapped-page`；`mapped.warnings` 的「未产出」→ `article-missing`；
4. `source_files` 存在性（当 `repoRoot` 给定时）；
5. 死链判定：相对链接解析到 `docs` 内路径后，命中以下条件之一即不算死链——根页别名、`pageAliases` 解析结果在计划页/落地页中、`plannedPages.has(resolved)`、`landedPages.has(resolvedName)`；`../` 开头的源码链接交给阶段 3 的 source 校验。

**关键设计**：只认「本次真的会落地」的页（计划页/落地页），不再额外放行「原始 `docs` 里存在但没被映射进落地方案」的页，否则真死链会被放过；`collected` 原样带出，使阶段 3 质量门能直接读 `metadata.generation_info.commit_id` 判断产物对应哪个 commit，避免重复读目录造成判据漂移。

```mermaid
flowchart LR
  DOCS["docs 目录<br/>md 页 + 四个 JSON"] --> COLLECT["collectOutput<br/>pages / json / problems"]
  COLLECT --> PLAN["buildWritePlan"]
  PLAN --> MAP["mapping.js<br/>mapFsoftOutput"]
  PLAN --> VALIDATE["validateOutput"]
  MAP --> VALIDATE
  VALIDATE --> RESULT["{ ok, problems, mapped,<br/>collected, stats }"]
  RESULT --> GATE["quality-gate.js<br/>gateNativeOutput（阶段 3）"]
  RESULT --> APPLY["apply-plan.js<br/>applyNativeOutput（落盘）"]
```

`quality-gate.js` 会把 `empty-module-tree` 映射为 **degradation**（页照写、基线不推进），把 `article-missing`/`unmapped-page` 映射为 **defect**，其余已登记 `problem` 按缺陷处理；若 `output.js` 未来新增类别而未在门里补映射，会强制报 `article-contract` 缺陷，绝不静默吞掉。详见 [Native_Output_Application_and_Quality_Gate_quality_gate.md](native-output-application-and-quality-gate-quality-gate.md) 与 [Native_Output_Application_and_Quality_Gate_apply_plan.md](native-output-application-and-quality-gate-apply-plan.md)。

---

## 四、端到端时序：一次 `generate` / `update`

```mermaid
sequenceDiagram
  autonumber
  participant Orch as 编排层 index.js
  participant Client as client.js runEngine
  participant Reader as createProtocolReader
  participant Py as python/entry.py
  participant Contract as contract.js
  participant Output as output.js
  participant Gate as quality-gate / apply-plan

  Orch->>Client: runEngine({ engine, requestId, action, payload, signal, onProgress })
  Client->>Py: spawn(detached) + 写一行请求 JSON + 关 stdin
  Py-->>Client: hello { protocolVersion: 1 }
  Client->>Reader: push(chunk)
  loop 长阶段心跳与进度
    Py-->>Client: progress { requestId, stage, percent, writtenCount }
    Client->>Reader: push(chunk)
    Reader->>Contract: engineProgress(msg)
    Reader-->>Orch: flushProgress() → onProgress(快照)
  end
  Py-->>Client: result { requestId, result: { outcome, blockers, ... } }
  Client->>Reader: push(chunk)
  Reader->>Contract: engineResult(msg.result)
  Client->>Client: armResultGrace()（2s 宽限）
  Py-->>Client: exit
  Client->>Reader: end()（检查半行、汇总 violations）
  Client-->>Orch: EngineResult + protocolViolations + stderrTail + durationMs
  Orch->>Output: validateOutput({ docsDir: artifacts.docsDir, repoRoot, componentFiles })
  Output-->>Orch: { ok, problems, mapped, collected, stats }
  Orch->>Gate: gateNativeOutput(...)
  Gate-->>Orch: { outcome, writable, baselineEligible, rendered, blockers }
  Orch->>Gate: applyNativeOutput(report, ...)
  Gate-->>Orch: { applied, outcome, index, baseline, commit }
```

异常时序的共同终点都是 `finish()` 产出的 `EngineResult`：`spawn-error` → `engine-missing`；`timeout`/`silence` → 杀树后按 `writtenCount` 判 `partial`（`engine-timeout` blocker）或 `failed`；`abort` → `cancelled`；无 `result` → `engine-crashed`（非零退出）或 `engine-protocol`（退出码 0 但协议破坏），并附 `stderr` 尾部供排障。

---

## 五、配置、环境与可观测性

| 来源 | 键 / 环境变量 | 影响 |
| --- | --- | --- |
| `cordis.patch.yml` | `nativeEngine`（默认 `true`） | 是否走上游 FSoft Python 引擎通道 |
| `cordis.patch.yml` | `nativeEnginePython` | venv 解释器绝对路径；留空取 `DSH_CODEWIKI_PYTHON`，再回落 `python`；不做启发式查找（猜错会把环境不闭合伪装成引擎坏） |
| `cordis.patch.yml` | `nativeEngineEntry` | 入口脚本，默认 `lib/engine/python/entry.py` |
| `cordis.patch.yml` | `nativeEngineTimeoutMs` | 单次引擎调用上限，默认 180 分钟；环境不闭合时以 `engine-deps` 明确失败 |
| 环境变量 | `DSH_CODEWIKI_ENGINE_SILENCE_MS` | 覆盖静默检测阈值（测试用），下限 30s |
| 环境变量 | `DSH_CODEWIKI_CW` | 落地器 `cw` 可执行文件路径，见 [Native_Output_Application_and_Quality_Gate.md](native-output-application-and-quality-gate.md) |

打包与运行环境见 `package.json`（`engines.node >= 24.9.0`、`engines.dsh >=0.2.0-rc.0 <0.5.0-0`，`"type": "module"`）与 `cordis.patch.yml` 的 bundle patch 说明；Python 环境安装脚本为 `tools/fsoft-engine/setup-env.sh`，详见 [Build,_Packaging,_and_Configuration.md](build-packaging-and-configuration.md)。

可观测性字段由 `finish()` 统一附加：`protocolViolations`（逐条 `{ kind, detail }`，含 `not-json`、`bad-shape`、`unknown-request`、`protocol-version`、`line-too-long`、`late-result`、`duplicate-result`、`bad-result`、`engine-timeout`、`engine-cancelled`、`nonzero-exit`）、`stderrTail`、`exitCode`/`exitSignal`、`terminated`、`durationMs`、`startedAt`/`finishedAt`；进度回调与 `onLog` 提供实时阶段与进程树终止日志。

### 失败码速查

| `error.code` | 典型触发 | `retryable` |
| --- | --- | --- |
| `engine-missing` | `spawnPlan` 无 `command`、`spawn` 抛错（ENOENT）、`spawn-error` | 否 |
| `engine-crashed` | 进程非零退出且无 `result` | 否 |
| `engine-protocol` | 进程退出码 0 但没有 `result` 消息 | 否 |
| `engine-timeout` | `timeout` 或 `silence` 触发（已写文章时整轮改判 `partial`） | **是** |
| `engine-cancelled` | `AbortSignal` 取消，终态 `cancelled` | 否 |
| `engine-model` | 模型通道失败/熔断（常伴 `model-channel-tripped` blocker） | **是** |
| `engine-deps` / `engine-output` | 依赖锁定不一致 / 产物缺失或不可解析 | 否 |
| `engine-unknown` | 未登记的引擎 code（原文保留在 `rawCode`） | **是** |

---

## 六、与其他模块的关联关系

| 目标模块 | 关系 |
| --- | --- |
| [FSoft_Engine_Python_Runtime.md](fsoft-engine-python-runtime.md) | `entry.py` 是 `client.js` 的协议对端：`hello`、心跳、`emit_result`、`_ProtocolOnly` |
| [LLM_and_OpenAI_Bridge.md](llm-and-openai-bridge.md) | 引擎进程内的模型调用通道；`engine-model` / `model-channel-tripped` 的语义来源 |
| [Native_Runtime_Lifecycle_and_Snapshot_State.md](native-runtime-lifecycle-and-snapshot-state.md) | 提供 `terminateProcessTree`、工作区快照与受管状态；`runEngine` 通过它整组杀进程 |
| [Documentation_Mapping,_Proofreading,_and_Links.md](documentation-mapping-proofreading-and-links.md) | `output.js` 将映射委托给 `mapping.js` 的 `mapFsoftOutput`，不重复规则 |
| [Native_Output_Application_and_Quality_Gate.md](native-output-application-and-quality-gate.md) | 消费 `validateOutput` 的 `problems/collected/mapped` 与 `EngineResult`，做质量门与落盘 |
| [Extension_Orchestration_API_and_Worker.md](extension-orchestration-api-and-worker.md) | 调用 `runEngine` 并依据 `EngineResult` 决定作业终态、进度展示与取消 |
| [Build,_Packaging,_and_Configuration.md](build-packaging-and-configuration.md) | 配置默认值、`setup-env.sh` 与打包清单 |
