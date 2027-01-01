---
title: 引擎结果契约与质量闸门
type: module
source_files:
  - lib/engine/contract.js
  - lib/engine/quality-gate.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_production_workflow/Engine_orchestration_and_quality_control/native_output_validation_and_quality/engine_result_contract_and_quality_gate.md
---
# 引擎结果契约与质量闸门

本模块是 FSoft 原生引擎与插件侧消费链之间的**可信边界**，由两个纯逻辑层组成：

- `lib/engine/contract.js`：跨进程契约（阶段 0），定义 `EngineResult`、`EngineProgress`、`EngineError` 三种数据结构及其版本化校验，把「引擎到底成功了没有」固定为可机读的事实，避免 JobService 终态判定、面板、cw 基线、自动提交、降级提醒各自猜测。
- `lib/engine/quality-gate.js`：原生产物的**采用门**（阶段 3），位于引擎交回 docs 树之后、写入 `.codewiki/` 与 `CodeWiki.md` 之前，把「产物自洽」「目标格式契约」「基线可推进性」合成一个可机读的裁决 `GateReport`。

设计动机来自 0.14.0 的事故：「1 篇成功 + 19 篇失败也报 done」。此后契约与闸门共同保证：**只有三类问题（defect / degradation / stale）全空才是 `done`**；同时三类问题必须分开上报，避免把能力降级或 wiki 陈旧归咎于引擎产品缺陷。

包版本见 [package.json](build-packaging-and-configuration.md)（`0.22.1`，Node `>=24.9.0`）；Python 环境锁定见 [setup-env.sh](build-packaging-and-configuration.md)。

---

## 1. 架构与组件关系

```mermaid
flowchart TD
  A["Python 原生引擎<br/>entry.py / 进度帧 / result 帧"] --> B["client.js runEngine<br/>协议读取与进程管理"]
  B --> C["contract.js<br/>engineResult / engineProgress / engineError"]
  C --> D["validateEngineResult<br/>反序列化边界校验"]
  D --> E["output.js validateOutput<br/>产物自洽"]
  E --> F["quality-gate.js gateNativeOutput<br/>采用门"]
  F --> G["article-contract.js inspectArticle<br/>与 article-repair.js repairFences"]
  F --> H["wiki-links.js scanPageLinks<br/>与 isExternalTarget"]
  F --> I["git 只读判定<br/>readCommittedBaseline / uncommittedSourceChanges"]
  F --> J["apply-plan.js applyNativeOutput<br/>落盘与基线推进"]
  F --> K["toContractBlockers / toQualityIssues"]
  K --> L["update-record.js judgeOutcome<br/>终态与持久化"]
  C --> L
  D --> M["JobService / Web 面板"]
  C --> M
```

分层职责：

| 层次 | 文件 | 职责 | 边界约束 |
| --- | --- | --- | --- |
| 跨进程契约 | `lib/engine/contract.js` | 版本、枚举、构造、归一、反序列化校验 | 纯数据，不碰文件、进程、模型 |
| 产物自洽 | `lib/engine/output.js` | 页存在性、正文非空、死链、`source_files` 存在性 | 独立模块，详见 [native_output_application_and_cleanup_output_parsing.md](native-output-application-and-cleanup-output-parsing.md) |
| 采用门 | `lib/engine/quality-gate.js` | 渲染、格式契约、基线裁决、终态合成、问题翻译 | 组合前两层，不做落盘 |
| 落地执行 | `lib/engine/apply-plan.js` | 写盘、索引、基线、提交、回滚 | 只消费 `GateReport` 的结论，详见 [native_output_application_and_cleanup.md](native-output-application-and-cleanup.md) |

---

## 2. 引擎结果契约（`lib/engine/contract.js`）

### 2.1 版本与枚举

`ENGINE_CONTRACT_VERSION = 3`。阶段枚举与结果枚举是契约的一部分：改动 `ENGINE_STAGES` 必须升版本，否则「同一份结果按哪个版本解释」失去意义。3（0.17.38）补登 `'proofread'` 正是修复 0.17.32「校对格子不亮」的根因——进度帧的 `stage` 不在表内会在构造时抛错，被调用方 `catch` 吞掉后，面板上该步骤永远不亮。

| 常量 | 取值 | 语义 |
| --- | --- | --- |
| `ENGINE_STAGES` | `env` → `graph` → `cluster` → `articles` → `proofread` → `validate` → `index` → `baseline` → `commit` | 顺序即推进顺序；面板步骤条、`job.stage` 映射、取消检查点按此对齐 |
| `TERMINAL_OUTCOMES` | `done` / `partial` / `failed` / `cancelled` | 一次 `generate`/`update` 的终态 |
| `UPDATE_OUTCOMES` | `incremental` / `no_change` / `full_fallback` / `detector_failure` | 阶段 5 引擎自报的增量结局（来自 `update_record.json:outcome`），`null` 表示非 update；后两者意味着引擎没有真正做增量，基线不得照推 |
| `BLOCKER_KINDS` | `article-failed`, `article-missing`, `unmapped-change`, `unmapped-page`, `quality-gate`, `index-failed`, `baseline-failed`, `commit-failed`, `engine-error`, `cancelled`, `incremental-fallback`, `engine-timeout`, `model-channel-tripped` | 机读、稳定，只允许追加不允许改名 |
| `ENGINE_ERROR_CODES` | `engine-missing`, `engine-deps`, `engine-timeout`, `engine-cancelled`, `engine-crashed`, `engine-protocol`, `engine-model`, `engine-output`, `engine-unknown` | `code` 决定重试语义，`message` 只给人看 |
| `RETRYABLE_CODES` | `engine-timeout`, `engine-model`, `engine-unknown` | 只有这些错误值得同输入重试，其余为确定性失败 |

几个容易混淆的 blocker 类别：

- `incremental-fallback`（阶段 5）：缺持久化图/模块树、基线不可达、引擎版本不符、有变化未归属任何文章。产物照写，但基线不推进，下一轮从旧基线重算变化集，不丢不重复消费。
- `engine-timeout`：既是 `ENGINE_ERROR_CODES` 成员，也是 `client.js` 在「超时但已写出文章 → `partial`」时 blocker 的 `kind`；此前未登记会被 `normalizeBlocker` 静默降级成 `engine-error`，让「超时被救回」这一最需要直接重跑的事实从终态与面板消失。
- `model-channel-tripped`：模型通道连续空产出触发 `channel_breaker`，与 `engine-error`（崩溃）分开：崩溃查引擎，熔断查模型可用性/额度。

### 2.2 语义硬不变量

```mermaid
stateDiagram-v2
  [*] --> done: outcome=done 且 blockers 为空
  [*] --> partial: outcome=partial 且 blockers 至少 1 条
  [*] --> failed: outcome=failed 且 error 存在
  [*] --> cancelled: outcome=cancelled 可带 blockers
```

由 `engineResult()`（构造时抛错）与 `validateEngineResult()`（反序列化时返回逐条 `errors`，不抛错）双重保证：

1. `done` = 完整成功，**不许**带 blockers（自相矛盾）。
2. `partial` = 部分完成，**必须**至少带一条 blockers（否则等于伪装成功）。
3. `failed` = 失败，**必须**带 `error`。
4. `cancelled` = 取消，可带 blockers 说明已写成的部分。
5. `updateOutcome` 为 `null`/缺省合法；一旦有值必须是 `UPDATE_OUTCOMES` 之一，否则「引擎退全量」会被洗成增量成功。

### 2.3 构造与归一规则

| 函数 | 关键行为 |
| --- | --- |
| `engineResult(input)` | 校验 `outcome` / blockers / `error` / `updateOutcome`；产出 `contractVersion` 固定为 3；`stage` 只接受 `ENGINE_STAGES` 否则为 `null`；`writtenCount`、`failedCount`、`keptCount`、`removedCount`、`unmappedCount` 及 `artifacts.rawTreeFiles` 经 `num()`（有限且 `>0` 才保留，否则 0）；`usage` 经 `normalizeUsage`（`inputTokens`、`outputTokens`、`cachedTokens`、`requests`）；`checks` 经 `normalizeChecks`（`name` 必须非空字符串且截断 120，`ok` 严格 `=== true`，字符串 `'true'` 不算过，`detail` 截断 2000，非法项丢弃而不抛错）；`engine` 含 `version`/`commit`/`python` 与 `deps.ok`/`deps.summary`（截断 2000）；`artifacts` 含 `docsDir`、`rawTreeDir`、`updateRecord`、`rawTree`、`rawTreeFiles` |
| `engineProgress(input)` | `stage` 必须属于 `ENGINE_STAGES`，否则抛错；`percent` 限幅 `[0, 100]` 并四舍五入；`message`、`writtenCount`、`failedCount`、`totalCount`、`pagesWritten`、`detail`、`usage`、`at` 归一；字段只增不减，旧 job 缺字段按 `0`/`null` 解释 |
| `engineError(input)` | 未登记 `code` 归 `engine-unknown` 并把原值保留在 `rawCode`（截断 200）；`message` 截断 4000；`stage` 只接受登记表；`retryable = RETRYABLE_CODES.has(code)` |
| `normalizeBlocker(b)` | `kind` 不在 `BLOCKER_SET` 则降级 `'engine-error'`；`detail` 截断 2000；可选 `target`、`source` 转字符串 |
| `validateEngineResult(value)` | 非对象/数组返回 `{ok:false, errors:['结果不是对象']}`；逐条检查 `contractVersion`、`outcome` 与 blockers 一致性、5 个计数字段必须非负有限数、`blockers` 为数组且每项 `kind` 已登记、`failed` 必须有 `error`、`updateOutcome` 已登记；返回 `{ok, errors}` |

设计要点：`checks` 只有 `doctor` 动作会填，其它动作恒为空数组，消费方必须按「空 = 该项动作没有自检」解释，不能当成「全部检查失败」。`artifacts.rawTreeDir`（引擎自报原始树指针）与 `artifacts.rawTree`（消费前由插件留下的整棵原始 docs 树快照）是两个不同概念。

---

## 3. 原生产物采用门（`lib/engine/quality-gate.js`）

`GATE_VERSION = 1`。它把三件事合成一份可机读裁决：

1. **产物自洽**：直接复用 `output.js` 的 `validateOutput`，不重写任何判定。
2. **目标格式契约**：把映射结果渲染成真正的 wiki 文章（frontmatter + 正文），再走 `article-contract.js` 的 `inspectArticle`（frontmatter 唯一闭合 / 围栏 / 死链 / `source_files` 证据 / 类型与位置匹配）。
3. **基线可推进性**：产物对应的 commit 必须是已提交的 HEAD 或本轮合成的工作区快照，且 `.codewiki/_meta.yaml` 的基线本身已入库。

### 3.1 三类问题的机读分类

这是本模块存在的核心理由：分类改变「谁来修、修什么」，但不放宽闸门。

| 类别 | 含义 | 处置 |
| --- | --- | --- |
| `defect`（`GATE_DEFECT_KINDS`，13 种） | 产品缺陷：本次引擎产物自身的问题，含 `missing-docs-dir`、`missing-metadata`、`missing-module-tree`、`bad-json`、`entry-missing`、`empty-body`、`article-missing`、`unmapped-page`、`source-missing`、`dead-link`、`article-contract`、`commit-mismatch`、`uncommitted-input` | 不许算完整成功 |
| `degradation`（`GATE_DEGRADATION_KINDS`，4 种） | 能力降级：产物可用但证据不足，含 `empty-module-tree`、`no-source-evidence`、`missing-section`、`empty-section-optional` | 可以入库，但增量 ownership 不可信，**不得推进基线** |
| `stale`（`GATE_STALE_KINDS`，3 种） | wiki 状态陈旧：不是本次产物之错，含 `baseline-behind-head`、`baseline-uncommitted`、`baseline-absent` | 如实报告；只有 `baseline-uncommitted` 阻止推进（把未提交状态固化成已提交基线是不可逆记账错误） |

`blockers` 由 `defects` + `degradations` + `stale` 中的 `baseline-uncommitted` 组成；`outcome` 严格为：`!writable → failed`，否则 `blocking.length → partial`，否则 `done`；`baselineEligible = (outcome === 'done')`（兼容字段 `canAdvanceBaseline` 与其语义完全一致）。0.16.1 曾允许 `partial` 推进基线以打破死循环，但与落地器冲突且会把「没消化完」记成已消化；正确解法是让首次编译的空骨架能走成 `done`。

### 3.2 `gateNativeOutput` 主流程

```mermaid
flowchart TD
  S["gateNativeOutput 入参<br/>docsDir / repoRoot / componentFiles"] --> V["1 output.js validateOutput<br/>problems → defect 或 degradation"]
  V --> U{"未登记的 p.kind?"}
  U -->|是| FU["强报 article-contract 迫使补映射"]
  U -->|否| E["2 入口 overview 校验<br/>可读 / bodyLength / fencesBalanced"]
  E --> M["3 构造 pageMap<br/>原始页名 + README.md/overview.md 别名 + pageAliases"]
  M --> R["4 逐篇渲染与检查<br/>renderArticle → checkRendered"]
  R --> B["5 assessBaseline<br/>git HEAD / metadata commit / 工作区状态"]
  B --> O["6 终态合成<br/>writable / outcome / baselineEligible / blockers"]
  O --> T["toContractBlockers / toQualityIssues"]
```

步骤要点：

- **产物自洽分流**：`empty-module-tree` 是 `output.js` 的 `problem`，但在 whole-repository 模式下属于「证据缺失」而非「产物坏了」，映射为 `degradation`；`article-missing` 与 `unmapped-page` 直接为 `defect`；未来 `output.js` 新增类别不许静默吞掉，按 `article-contract` defect 上报迫使补齐映射。写入端的 `pushDefect` / `pushDegradation` 也会检查类别登记，未登记即抛错。
- **入口**：`overview.md` 缺失或不可读、除标题外无正文、围栏未闭合，均记 `defect` 且 `entry.ok = false`；`writable = Boolean(entry && entry.ok)`，整批不可入库。
- **逐篇检查**：先用 `repairFences` 就地修复不成对的代码围栏（修复记录写入 `articles[].repaired`，不进 blockers），再 `renderArticle` 合成 frontmatter，然后 `checkRendered` 调 `inspectArticle`（带 `NATIVE_ARTICLE_OPTS` 与 `allowedLinks`）并补一条「剥头后 `bodyLength(pageBody) === 0`」的空壳兜底。错误级进 `pageDefects`，文章 `action='skip'`；warning 级进 `pageDegradations`。空 `source_files` 记 `no-source-evidence` 降级。
- **`rendered` 收集全部页**（含 `defects > 0` 的页）：落地器正常轮只写 `defects === 0` 的页，规范化轮全写，以让库与当前渲染规则对齐；早先只收可写页导致旧落地页永远保持旧样子与死链。

### 3.3 渲染规则与不变量

| 函数 | 行为与硬约束 |
| --- | --- |
| `yamlScalar(value)` | `cw` 用 serde_yaml 解析 frontmatter；仅在不安全时加双引号（`JSON.stringify` 即合法 YAML 双引号标量）。触发条件：首尾空格、控制字符、换行、`\`、`: `、尾随 `:`、` #`、起始 `#`、`YAML_UNSAFE_HEAD`、`YAML_RESERVED`（含 `true`/`false`/`yes`/`no`/`on`/`off`/`null`/`~`/空串）、`YAML_NUMBER`。避免像 `title: 核心: 引擎` 那样被解析成嵌套映射而被静默跳过索引 |
| `titleOf(bodyText, fallback)` | 提取首个 `# ` H1 文本，取不到回退 `moduleName`/`source`/`untitled` |
| `rewritePageLinks(text, pageMap, articleWikiPath, sourcePath, {dropUnresolved})` | 用 `stripCode` 屏蔽行内代码与围栏块，调用 `wiki-links.js` 的 `scanPageLinks` 扫描（与门、校对、article-contract 共用同一份规则），跳过 `isExternalTarget` 外链；先按**引擎源目录**解析相对路径再退回原样名字，命中 `pageMap` 后只替换 `](href)` 部分、保留链接文字；未命中的 `.md` 链接在 `dropUnresolved=true` 时降级为纯文字。倒序应用编辑以免偏移互相干扰 |
| `renderArticle({article, body, pageMap})` | 剥 BOM + 重写跨页链接，其余**正文一字不动**（不删 H1、不改措辞、不补章节）；frontmatter 只填有证据的字段：`title`、`type`、`source_files`（空则显式 `source_files: []`）、`tags: []`、`generated_by: fsoft-native`、可选 `fsoft_page` 用于逐字回溯；结束 `---` 后**不插空行**，保证正文逐字可比 |

`pageMap` 的来源：映射后的 `source → wikiPath`、入口页、`README.md`/`overview.md` → `CodeWiki.md`，以及 `output.js` 的 `pageAliases(collected.pages)`。这解决了引擎页名 `agent_runtime.md` 落地为 `agent-runtime.md` 后跨页链接大面积 404 的问题。

### 3.4 基线裁决

`readCommittedBaseline({repoRoot, relPath = WIKI_META_REL})` 读**已提交**的 `git show HEAD:.codewiki/_meta.yaml` 并与工作区文件对比：`parseMetaCommit` 解析 `last_compiled_commit`，把 `null`/`~`/空串归一为 `null`；返回 `{ok, source, commit, worktreeCommit, dirty, reason}`，`source` 为 `git-head` / `worktree-only` / `absent`。不能用工作区文件当基线：自动提交是异步的，存在「已写入、未提交」窗口，把它记成已消化会让下一轮 `base` 指向 git 中不存在的状态。

`uncommittedSourceChanges({repoRoot})` 用 `git -c core.quotepath=false status --porcelain --untracked-files=all` 检测非 wiki 的未提交源码改动（忽略 `.codewiki/` 与 `CodeWiki.md`，处理重命名 `orig -> new`）。

`assessBaseline({repoRoot, artifactCommit, baseline, requireCommittedInput, consumedInputCommit, inputCommit})` 的判定链：

1. `requireCommittedInput=false` 时直接放行（返回 `ok:true`）。
2. `artifactCommit` 取 `collected.json.metadata.generation_info.commit_id`；缺则 `missing-metadata`，非 40 位 sha 或不等于 `headCommit` / `consumedInputCommit` 且不满足 `headSourceEquivalent` 则 `commit-mismatch`（区分「编译期间 HEAD 前进」与「分支切换」）。
3. `headSourceEquivalent`：`art === inputCommit` 且当前 HEAD 与 `inputCommit` 的非 wiki 源码树一致（`sameSourceTree` 用 `git diff --name-only --no-renames` 判断），即 HEAD 仅因 wiki 文件提交前进，仍可推进基线。
4. 脏工作区：若 `consumed && art === consumed`（产物基于本轮合成的工作区快照，即 native-run 的 1.9 段），记 `consumedInput = {commit, paths}` 而非缺陷；否则 `uncommitted-input` 缺陷。基线仍由 `cw` 记成 HEAD，未提交改动的连续性靠 `native-state` 的 `unconsumed` 携带。
5. 基线陈旧分类：`absent` 或 `isEmptyBaseline`（`cw init` 的 `last_compiled_commit: null` 空骨架）→ `baseline-absent`；`!ok`/`source !== 'git-head'`/`dirty` → `baseline-uncommitted`；`base.commit !== headCommit` → `baseline-behind-head`。只有 `baseline-uncommitted` 阻塞 `ok`。

---

## 4. 与其他模块的桥接

### 4.1 `toContractBlockers(report)`

把 `GateReport.blockers` 翻成 `contract.js` 的 `BLOCKER_KINDS`；一一对应不了的一律归 `quality-gate`（宁可粗也不能漏），原 `kind`/`scope` 保留在 `detail` 前缀 `[kind/scope]`，并透传 `source`、`target`：

| 闸门 kind | 契约 kind |
| --- | --- |
| `entry-missing`, `article-missing` | `article-missing` |
| `unmapped-page` | `unmapped-page` |
| `baseline-uncommitted` | `baseline-failed` |
| `missing-docs-dir`, `bad-json` | `engine-error` |
| 其余全部（含 `empty-body`, `dead-link`, `source-missing`, `article-contract`, `commit-mismatch`, `uncommitted-input`, `empty-module-tree`, `no-source-evidence`） | `quality-gate` |

### 4.2 `toQualityIssues(report)`

把 `degradations` + `defects` + 仅 `baseline-uncommitted` 的 `stale` 翻成 `update-record.js` 的 `qualityIssues`（`{name, issue}`，截断 300）。必须显式喂给 `judgeOutcome`，因为 `judgeOutcome` 只按「计划内文章写成了没有」判 `done`：一篇可写但 `source_files` 为空的页在它眼里就是成功，会推基线；而空 `source_files` 正是「增量归属不可用」的证据降级。`baseline-behind-head` 不得混入，否则每次增量都落 `partial`。

详见 [Documentation_state,_change_tracking,_and_job_persistence_update_record_and_guard.md](documentation-state-change-tracking-and-job-persistence-update-record-and-guard.md) 与 [Documentation_state,_change_tracking,_and_job_persistence_article_contract_and_repair.md](documentation-state-change-tracking-and-job-persistence-article-contract-and-repair.md)。

---

## 5. 端到端数据流

```mermaid
sequenceDiagram
  participant P as Python 引擎
  participant C as client.js runEngine
  participant K as contract.js
  participant G as quality-gate.js
  participant A as apply-plan.js
  participant U as update-record / JobService

  P->>C: 进度帧 progress(stage, percent)
  C->>K: engineProgress 校验 stage 枚举
  K-->>C: EngineProgress
  C->>U: onProgress 更新面板快照
  P->>C: result 帧(EngineResult JSON)
  C->>K: validateEngineResult 边界校验
  K-->>C: ok / errors
  C->>G: gateNativeOutput(docsDir, repoRoot, componentFiles)
  G->>G: validateOutput → renderArticle → inspectArticle → assessBaseline
  G-->>C: GateReport(writable, outcome, baselineEligible, rendered, blockers)
  C->>A: applyNativeOutput(report)
  A-->>C: 落地结果(applied, outcome, baselineAdvanced, commit)
  C->>U: toContractBlockers + toQualityIssues → 终态持久化
```

`client.js` 的超时、静默、取消分支也一律经 `engineResult()` / `engineError()` 构造终态：超时或静默且 `writtenCount > 0` 时产 `partial` + `engine-timeout` blocker，否则 `failed`；取消产 `cancelled` + `cancelled` blocker；无 result 帧按 `engine-crashed` 或 `engine-protocol` 判失败。进度帧消费者异常不吞，避免「某一帧悄悄丢了、任务照样报成功」。详见 [engine_execution_client.md](engine-execution-client.md)。

---

## 6. 与相邻模块的关系

| 模块页面 | 关系 |
| --- | --- |
| [native_output_validation_and_quality.md](native-output-validation-and-quality.md) | 父模块，汇总产物解析、采用门、校对与链接完整性 |
| [native_output_application_and_cleanup.md](native-output-application-and-cleanup.md) | 下游：消费 `GateReport.rendered`、`writable`、`canAdvanceBaseline` 执行写盘、索引、裁剪与回滚 |
| [native_output_application_and_cleanup_output_parsing.md](native-output-application-and-cleanup-output-parsing.md) | 上游：`validateOutput`、`bodyLength`、`pageAliases` 提供产物自洽判据 |
| [native_output_application_and_cleanup_cleanup_and_healing.md](native-output-application-and-cleanup-cleanup-and-healing.md) | 与闸门共享 `NATIVE_ARTICLE_OPTS` 的章节与空 `source_files` 口径 |
| [page_proofreading_and_link_integrity.md](page-proofreading-and-link-integrity.md) | 共享 `wiki-links.js` 链接扫描规则；语义校对只处理质量门报出的死链源页 |
| [engine_execution_client.md](engine-execution-client.md) | 上游：进程启动、协议读取、超时/静默/取消终态均使用本契约 |
| [Engine_orchestration_and_quality_control.md](engine-orchestration-and-quality-control.md) | 编排层总览，含 manifest、映射与 workspace 快照 |
| [Documentation_production_workflow.md](documentation-production-workflow.md) | 流程总览 |

---

## 7. 不变量与排障速查

| 现象 | 根因与检查点 |
| --- | --- |
| 面板某阶段格子不亮 | `ENGINE_STAGES` 漏登记该 `stage`（如 0.17.32 的 `proofread`）；`engineProgress` 抛错被吞。需升 `ENGINE_CONTRACT_VERSION` |
| 1 篇成功 + 19 篇失败却报 `done` | 检查 `validateEngineResult` 的 `partial` 必须有 blockers 与 `gateNativeOutput` 的三类皆空判据 |
| 产物完整但下一轮变化重复消费 | 检查 `updateOutcome` 是否为 `full_fallback`/`detector_failure`，以及 `baselineEligible` 是否误放行 `partial` |
| 跨页链接大面积 404 | 检查 `pageMap` 是否含 `pageAliases` 与根页别名；`rewritePageLinks` 是否按引擎源目录解析 |
| `cw index` 退出码 0 却缺页 | frontmatter 的 `title` 等标量未过 `yamlScalar` 安全引号化，serde_yaml 静默跳过该文 |
| 首次编译基线永远推不动 | 检查 `isEmptyBaseline` 是否把 `cw init` 的空骨架误判成 `baseline-uncommitted` |
| 脏工作区编译被误判 `uncommitted-input` | 检查 `consumedInputCommit` 是否传入且等于 `metadata.generation_info.commit_id` |
