---
title: 质量门、校对与结果契约
type: module
source_files:
  - lib/engine/contract.js
  - lib/engine/proofread.js
  - lib/engine/quality-gate.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Engine_Execution,_Native_Runtime,_and_Validation/Engine_JavaScript_Runtime_Planning_and_Quality_Pipeline/Quality_Gate_Proofreading_and_Result_Contract.md
---
# 质量门、校对与结果契约

本页覆盖 `lib/engine/contract.js`、`lib/engine/quality-gate.js`、`lib/engine/proofread.js` 三个文件。它们位于原生引擎产出 `docs` 树之后、内容写入 `.codewiki/` 与 `CodeWiki.md` 之前，共同构成整条编译链路的**裁决、修复与终态契约层**：

1. **`contract.js`**：固定跨进程数据契约（`EngineResult` / `EngineProgress` / `EngineError`），让 JobService 终态判定、面板、cw 基线、自动提交与降级提醒对「引擎到底成功了没有」只有唯一解释。
2. **`quality-gate.js`**：原生产物的**采用门**。把「产物自洽」「目标格式契约」「基线可推进性」合成一份可机读裁决 `GateReport`，并把问题严格分为 `defect` / `degradation` / `stale` 三类。
3. **`proofread.js`**：语义校对。只针对质量门报出的死链源页，通过模型把编造的跨页链接改成真实页名或降级为纯文字；**修正文不放宽判据**，改后必须重判一次门。

三者处于 [Engine JavaScript 运行时、规划与质量流水线](engine-javascript-runtime-planning-and-quality-pipeline.md) 的中段：上游是 [引擎客户端生命周期与工作区快照](engine-client-lifecycle-and-workspace-snapshot.md) 与 [LLM 与原生运行时桥](llm-and-native-runtime-bridges.md)，下游是 [计划应用与 Wiki 文档维护](plan-application-and-wiki-documentation-maintenance.md)。编排它们的是 `lib/engine/native-run.js`（见 [LLM 与原生运行时桥](llm-and-native-runtime-bridges.md) 的阶段编排说明）；引擎子进程内部实现见 [Python 引擎运行时](python-engine-runtime.md)。本包为 `@ikliml666/dsh-codewiki` 0.22.1（ESM，Node >= 24.9.0，见 构建、打包与配置）。

---

## 1. 设计动机与核心不变量

### 1.1 为什么需要这一层

0.14.0 曾出现「1 篇成功 + 19 篇失败也报 `done`」的缺陷：迁移后 Node 不再自己计算依赖图、聚类与增量，一切来自 Python 引擎的一次返回；如果这条边界含糊，每个消费方都会各自猜「引擎到底成功了没有」。

但把一切塞进一个 `blockers` 数组同样有害：**引擎会被归咎于不是它的问题**，或者**wiki 的陈旧状态被当成产品缺陷**，运维会在错的地方排查。因此本层确立三条硬不变量：

- **终态不变量（`contract.js`）**：`done` = 完整成功且**不许**带 `blockers`；`partial` = 部分完成且**必须**至少一条 `blockers`；`failed` **必须**带 `error`；`cancelled` 可带 `blockers` 说明已写部分。构造时抛错，反序列化校验时逐条报 `errors`。
- **采用门不变量（`quality-gate.js`）**：`defect` / `degradation` / `stale` 三类问题**全空才是 `done`**；分类只改变「谁来修、修什么」，绝不放宽闸门。基线许可 `baselineEligible` 仅来源于 `outcome === 'done'`。
- **校对不变量（`proofread.js`）**：校对只修正文里的失效跨页链接，仍要重新过一遍质量门；改不掉就照旧判 `partial`，绝不在渲染期或终态里豁免缺页/死链。

### 1.2 与其他层的职责分工

| 层 | 文件 | 回答的问题 |
| --- | --- | --- |
| 进程协议 | `client.js` | 引擎进程是否正常结束、协议帧是否完整（见 [引擎客户端生命周期与工作区快照](engine-client-lifecycle-and-workspace-snapshot.md)） |
| 产物自洽（阶段 2） | `output.js::validateOutput` | 页在不在、正文空不空、链接目标在不在计划内、`source_files` 是否真实存在 |
| 采用门（阶段 3） | `quality-gate.js::gateNativeOutput` | 这批产物能不能被 wiki 采用、基线能不能推进 |
| 语义校对 | `proofread.js::proofreadPages` | 模型编造的页名能不能只看「本页 + 页名清单」修对 |
| 数据契约 | `contract.js` | 一次 generate/update 的结果如何表示、校验与解释 |
| 落盘事务（阶段 3） | `apply-plan.js::applyNativeOutput` | 如何按裁决原子写盘、建索引、推基线、提交（见 [计划应用与 Wiki 文档维护](plan-application-and-wiki-documentation-maintenance.md)） |

`quality-gate.js` 复用 `output.js::validateOutput` 的判定而不重写；渲染后再走 [共享基础、制品状态与工作区服务](shared-foundation-artifact-state-and-workspace-services.md) 中的 `lib/article-contract.js::inspectArticle`，且通过 `NATIVE_ARTICLE_OPTS` 与 `apply-plan.js` 的存量体检共用同一套检查口径。跨页链接扫描规则来自 `lib/engine/wiki-links.js::scanPageLinks` 与 `isExternalTarget`，门、渲染改写器与校对三处同源。

---

## 2. 架构与组件关系

```mermaid
flowchart TB
  subgraph Orchestrator["编排层：native-run.js（其他模块）"]
    NR["runNativeJob 裁决链"]
    SETTLE["settle 统一出口"]
  end

  subgraph Contract["结果契约：contract.js"]
    VER["ENGINE_CONTRACT_VERSION = 3"]
    STAGES["ENGINE_STAGES / TERMINAL_OUTCOMES / UPDATE_OUTCOMES"]
    KINDS["BLOCKER_KINDS / ENGINE_ERROR_CODES / RETRYABLE_CODES"]
    ER["engineResult / engineError / engineProgress"]
    VAL["validateEngineResult"]
    NB["normalizeBlocker"]
  end

  subgraph Gate["采用门：quality-gate.js"]
    GATE["gateNativeOutput"]
    BASE["readCommittedBaseline / assessBaseline / uncommittedSourceChanges"]
    RENDER["renderArticle / rewritePageLinks / yamlScalar / titleOf"]
    CHECK["checkRendered / assessBaseline 基线裁决"]
    CONV["toContractBlockers / toQualityIssues"]
  end

  subgraph Proof["语义校对：proofread.js"]
    DLS["deadLinkSources"]
    LPN["listPageNames"]
    ML["missingLinksOf"]
    PROMPT["buildProofreadPrompt / parseProofreadReply"]
    PP["proofreadPages"]
  end

  subgraph Deps["共享依赖（其他模块）"]
    OUT["output.js::validateOutput / bodyLength / pageAliases"]
    AC["article-contract.js::inspectArticle / NATIVE_ARTICLE_OPTS / stripCode"]
    AR["article-repair.js::repairFences"]
    WL["wiki-links.js::scanPageLinks / isExternalTarget"]
    MAP["mapping.js::WIKI_ENTRY / WIKI_META_REL"]
    GP["git-paths.js::toPosix"]
  end

  NR --> GATE
  NR --> DLS
  NR --> PP
  NR --> SETTLE
  SETTLE --> ER
  GATE --> OUT
  GATE --> AC
  GATE --> AR
  GATE --> WL
  GATE --> MAP
  GATE --> GP
  GATE --> BASE
  GATE --> RENDER
  GATE --> CHECK
  GATE --> CONV
  CONV --> NB
  CONV --> SETTLE
  DLS --> GP
  PP --> LPN
  PP --> ML
  PP --> PROMPT
  PP --> WL
  PP --> AC
  ML --> GP
  ER --> VER
  ER --> STAGES
  ER --> KINDS
  ER --> NB
  VAL --> VER
  VAL --> STAGES
  VAL --> KINDS
```

### 2.1 关键公开接口一览

| 模块 | 导出 | 作用 |
| --- | --- | --- |
| `contract.js` | `ENGINE_CONTRACT_VERSION`（=3）、`ENGINE_STAGES`、`TERMINAL_OUTCOMES`、`UPDATE_OUTCOMES`、`BLOCKER_KINDS`、`ENGINE_ERROR_CODES` | 版本化枚举，是契约的一部分；顺序即推进顺序，新增类别只允许追加 |
| `contract.js` | `engineResult`、`engineError`、`engineProgress` | 构造并归一结果/错误/进度帧，非法输入抛错 |
| `contract.js` | `validateEngineResult` | 校验来自外部/旧版本/磁盘的结果对象，不抛错，返回 `{ok, errors}` |
| `quality-gate.js` | `GATE_VERSION`（=1）、`GATE_DEFECT_KINDS`、`GATE_DEGRADATION_KINDS`、`GATE_STALE_KINDS` | 问题类别词表，稳定可机读 |
| `quality-gate.js` | `gateNativeOutput` | 主入口，对一批原生产物做采用裁决，返回可序列化的 `GateReport` |
| `quality-gate.js` | `readCommittedBaseline`、`assessBaseline`、`uncommittedSourceChanges` | 已提交基线读取、工作区脏改动检测与基线可推进性裁决 |
| `quality-gate.js` | `yamlScalar`、`titleOf`、`rewritePageLinks`、`renderArticle` | 把映射结果渲染成真正的 wiki 文章文本 |
| `quality-gate.js` | `toContractBlockers`、`toQualityIssues` | 把门结论翻成契约 blocker 与 `update-record` 的 `qualityIssues` |
| `proofread.js` | `DEFAULT_MAX_PAGES`（=6）、`NO_CHANGE` 标记 | 单轮校对页上限与原样返回标记 |
| `proofread.js` | `deadLinkSources`、`listPageNames`、`missingLinksOf`、`buildProofreadPrompt`、`parseProofreadReply`、`proofreadPages` | 死链源页筛选、页名清单、提示词构造与逐页校对 |

---

## 3. 结果契约：`lib/engine/contract.js`

### 3.1 版本与阶段枚举

`ENGINE_CONTRACT_VERSION = 3`。版本 3 补登了 `'proofread'` 阶段：0.17.32 的「校对格子不亮」根因是进度帧用了 `'proofread'` 而 `ENGINE_STAGES` 未登记，`engineProgress` 抛错后被上层 `catch` 吞掉，面板这一步永远不亮。阶段枚举是契约而非实现细节，面板步骤条、`job.stage` 映射、取消检查点都按它对齐，改它必须升版本。

推进顺序即数组顺序：

```mermaid
flowchart LR
  A["env<br/>解释器与 venv 依赖锁定"] --> B["graph<br/>依赖图构建 无 LLM"]
  B --> C["cluster<br/>模块聚类 LLM"]
  C --> D["articles<br/>模块文章写作 LLM"]
  D --> E["proofread<br/>语义校对 LLM"]
  E --> F["validate<br/>文章质量门"]
  F --> G["index<br/>cw index"]
  G --> H["baseline<br/>cw meta update"]
  H --> I["commit<br/>自动提交"]
```

其他枚举：

- `TERMINAL_OUTCOMES`：`done` / `partial` / `failed` / `cancelled`。
- `UPDATE_OUTCOMES`（阶段 5，来自 `update_record.json:outcome`）：`incremental`（真的组件级增量）、`no_change`（图 diff 为空）、`full_fallback`（触发回退，引擎已整份重建）、`detector_failure`（连旧状态都读不到）。`null` 表示非 update 轮。它**不是终态**，而是「基线能不能推进」的第二个证据源：引擎自报 `full_fallback` / `detector_failure` 时即便产物看着完整也不能推进基线，否则本批变化永久丢失。
- `BLOCKER_KINDS`：`article-failed`、`article-missing`、`unmapped-change`、`unmapped-page`、`quality-gate`、`index-failed`、`baseline-failed`、`commit-failed`、`engine-error`、`cancelled`、`incremental-fallback`、`engine-timeout`、`model-channel-tripped`。其中 `engine-timeout` 与 `model-channel-tripped` 必须与泛化的 `engine-error` 分开，因为超时可直接重跑、熔断要查模型可用性/额度，处置动作完全不同。
- `ENGINE_ERROR_CODES`：`engine-missing`、`engine-deps`、`engine-timeout`、`engine-cancelled`、`engine-crashed`、`engine-protocol`、`engine-model`、`engine-output`、`engine-unknown`。可重试集合 `RETRYABLE_CODES = {engine-timeout, engine-model, engine-unknown}`，其余视为确定性失败。

### 3.2 构造函数与归一规则

`engineResult(input)` 严格执行：

1. `outcome` 必须属于 `TERMINAL_OUTCOMES`，否则抛错。
2. `done` + 非空 `blockers` 抛错；`partial` + 空 `blockers` 抛错；`failed` + 无 `error` 抛错。
3. `updateOutcome` 一旦非空必须属于 `UPDATE_OUTCOMES`——写成未登记值必须响，不能当成「不认识 → 忽略」，否则引擎退全量会被洗成增量成功。
4. `blockers` 经 `normalizeBlocker` 归一：`kind` 未登记则降级为 `engine-error`，`detail` 截断至 2000 字符，可选保留 `target` / `source`。
5. 计数字段 `writtenCount` / `failedCount` / `keptCount` / `removedCount` / `unmappedCount` 用 `num()` 归一（非有限或 <=0 归 0）；`usage` 归一 `inputTokens` / `outputTokens` / `cachedTokens` / `requests`。
6. `checks` 经 `normalizeChecks` 归一：`name` 必填字符串（截断 120）、`ok` 必须严格布尔（`item.ok === true`，字符串 `'true'` 不算过）、`detail` 截断 2000；非法项丢弃而不抛错，因为 `checks` 是诊断信息。消费方必须按「空数组 = 该动作没有自检」理解，不能解读为「全部检查失败」。
7. 输出还包含 `stage`（仅登记值，否则 `null`）、`engine`（`version` / `commit` / `python` / `deps.{ok,summary}`）、`artifacts`（`docsDir` / `rawTreeDir` / `updateRecord` / `rawTree` / `rawTreeFiles`）、`startedAt` / `finishedAt`。

`rawTreeDir` 与 `rawTree` 是两个不同概念：前者是引擎自报的原始树指针（FSoft 只给 `module_tree.json` 一个文件），后者是我们在消费之前自己留下的整棵原始 docs 树快照（设计文档 L20 的事实来源）。

`engineError(input)` 把未登记 `code` 归到 `engine-unknown`，`retryable` 由 `RETRYABLE_CODES` 决定，原文保存在 `rawCode`（截断 200）供排障，`message` 截断 4000，`stage` 仅登记值。

`engineProgress(input)` 的 `stage` 必须属于 `ENGINE_STAGES`（否则抛错，不吞异常），`percent` 四舍五入并夹到 `[0, 100]`，另有 `message` / `writtenCount` / `failedCount` / `totalCount` / 可选 `pagesWritten` 与 `detail` / `usage` / `at`。字段只增不减，旧 job 缺字段按 0/null 解释，与面板和 tick 共用。

### 3.3 反序列化边界校验：`validateEngineResult`

```mermaid
flowchart TD
  S["输入 value（外部 / 旧版本 / 磁盘）"] --> T{"是普通对象?"}
  T -- 否 --> E0["返回 ok:false, errors:['结果不是对象']"]
  T -- 是 --> V1["contractVersion === 3?"]
  V1 -- 否 --> P1["push contractVersion 错误"]
  V1 -- 是 --> V2["outcome ∈ TERMINAL_OUTCOMES?"]
  V2 -- 否 --> P2["push outcome 非法"]
  V2 -- 是 --> V3{"done 带 blockers<br/>或 partial 无 blockers?"}
  V3 -- 是 --> P3["push 自相矛盾错误"]
  V3 -- 否 --> V4["计数字段为非负有限数?"]
  V4 -- 否 --> P4["push 字段错误"]
  V4 -- 是 --> V5["blockers 是数组且 kind 已登记?"]
  V5 -- 否 --> P5["push blockers 错误"]
  V5 -- 是 --> V6["failed 必须带 error 对象?"]
  V6 -- 否 --> P6["push 缺 error"]
  V6 -- 是 --> V7["updateOutcome 为空或已登记?"]
  V7 -- 否 --> P7["push updateOutcome 未登记"]
  V7 -- 是 --> R{"errors.length === 0?"}
  R -- 是 --> OK["ok:true"]
  R -- 否 --> NG["ok:false, errors[]"]
```

校验只做纯数据检查，不碰文件、进程与模型；不抛错而返回逐条 `errors`，供磁盘残留与版本不匹配的反序列化边界使用。

---

## 4. 采用门：`lib/engine/quality-gate.js`

### 4.1 三类问题的语义划分

这是本模块存在的核心理由。三类问题的处置方式不同：

| 类别 | 词表常量 | 含义 | 处置 |
| --- | --- | --- | --- |
| `defect` | `GATE_DEFECT_KINDS` | **产品缺陷**：本次引擎产物自身的问题（`missing-docs-dir`、`missing-metadata`、`missing-module-tree`、`bad-json`、`entry-missing`、`empty-body`、`article-missing`、`unmapped-page`、`source-missing`、`dead-link`、`article-contract`、`commit-mismatch`、`uncommitted-input`） | 不让本轮算完整成功 |
| `degradation` | `GATE_DEGRADATION_KINDS` | **能力降级**：产物可用但证据不足（`empty-module-tree`、`no-source-evidence`、`missing-section`、`empty-section-optional`） | 可入库，但增量 ownership 不可信，**不得推进基线** |
| `stale` | `GATE_STALE_KINDS` | **wiki 状态陈旧**：不是本次产物的错（`baseline-behind-head`、`baseline-uncommitted`、`baseline-absent`） | 如实报告；只有 `baseline-uncommitted` 阻止推进 |

例如 `empty-module-tree` 在 `output.js` 中是 `problem`，但 whole-repository 模式下 FSoft 本来就把 `module_tree.json` 留成 `{}`，页和正文都是真的，只是没有归属证据，因此门把它映射成 `degradation`。相反，`baseline-behind-head` 正是本轮编译要消化的对象，只进 `stale` 报告，不进 `blocking`。

`GateReport.blocking` 由三类组成：`defects` + `degradations` + `stale` 中 `kind === 'baseline-uncommitted'` 的项。终态严格为：`!writable → failed`；`blocking.length > 0 → partial`；三者皆空 → `done`。`writable = Boolean(entry && entry.ok)`，即入口页可读才算可入库；`baselineEligible` 与兼容字段 `canAdvanceBaseline` 均等于 `outcome === 'done'`。0.16.1 曾允许 `partial` 推进基线以打破死循环，但那把「没消化完」记成已消化，且与落地器「partial 不推基线」矛盾；正确解法是让**首次编译**能走成 `done`（空骨架不算未入库基线）。

### 4.2 主流程：`gateNativeOutput`

```mermaid
flowchart TD
  IN["gateNativeOutput 入参<br/>docsDir / repoRoot / componentFiles / baseline / consumedInputCommit / inputCommit"]
  V["1. validateOutput 产物自洽<br/>复用 output.js 的 problems / collected / mapped"]
  CLS["2. 问题分流<br/>empty-module-tree → degradation<br/>其余 → defect，未登记类别兜底 article-contract"]
  ENT["3. 入口校验<br/>overview.md 可读 / bodyLength / fencesBalanced"]
  PM["4. 构造 pageMap<br/>原始页名 → 落地 wiki 路径<br/>README.md / overview.md → CodeWiki.md<br/>合入 pageAliases"]
  REN["5. 逐篇渲染<br/>repairFences → renderArticle → checkRendered"]
  ISS["6. 逐篇问题分级<br/>severity=error → defect article-contract<br/>warning → degradation<br/>空 source_files → degradation no-source-evidence"]
  ART["7. 组装 articles 与 rendered<br/>action = write / skip，defects 计数进入 rendered"]
  BASE["8. assessBaseline 基线裁决<br/>metadata.generation_info.commit_id 对照 HEAD 与快照"]
  FIN["9. 合成终态<br/>writable / outcome / baselineEligible / blocking / counts"]
  IN --> V --> CLS --> ENT --> PM --> REN --> ISS --> ART --> BASE --> FIN
```

几个关键细节：

- **围栏修复**：正文围栏不成对时先用 `article-repair.js::repairFences` 就地修复（相邻多余标记则删、否则文末补 `` ``` ``），修复记录写入 `articles[].repaired`，只进 notes 不进 blockers。不修的代价是整页 `action='skip'` → 本轮 `partial`、基线不推进、下一轮从同一旧基线重算并整批重写。
- **`rendered` 收录全部页**：早期只收 `defects === 0` 的页，导致落地器看不见「有缺陷的旧落地页」，渲染规则改进后库里继续是旧样子（`no_change` 轮短路回去，真机 dsh-hindsight-on-demand 的 363 条死链多数挂在缺陷页上）。现在 `rendered` 收全部页并带 `defects` 计数：正常轮落地器只写 `defects===0`，规范化轮全写。
- **逐篇 `checkRendered`**：复用 `inspectArticle(content, {...NATIVE_ARTICLE_OPTS, cwd, articlePath, expectedType, allowedLinks})`，再补一条空正文兜底——必须剥掉自己合成的 frontmatter 再算 `bodyLength`，否则 8 行 frontmatter 会被当成正文，放过只有 H1 的空壳页。
- **类别守卫**：`pushDefect` / `pushDegradation` 对未登记类别直接抛错；`output.js` 未来新增问题时兜底成 `article-contract` defect，逼这里补映射，不许静默吞掉。

### 4.3 基线裁决：`readCommittedBaseline` 与 `assessBaseline`

```mermaid
flowchart TD
  A["readCommittedBaseline"] --> B["git show HEAD:.codewiki/_meta.yaml"]
  B -->|存在| C["source=git-head, commit=last_compiled_commit<br/>null / ~ / 空归一为 null"]
  B -->|不存在| D{"工作区 _meta.yaml 存在?"}
  D -- 是 --> E["source=worktree-only, ok=false, dirty=true<br/>从未入库，不能作已提交基线"]
  D -- 否 --> F["source=absent（首次编译）"]
  C --> G{"工作区 commit ≠ HEAD commit?"}
  G -- 是 --> H["dirty=true"]
  G -- 否 --> I["dirty=false"]

  J["assessBaseline"] --> K{"requireCommittedInput?"}
  K -- 否 --> L["直接 ok:true, writable:true"]
  K -- 是 --> M["git rev-parse HEAD"]
  M --> N{"artifactCommit 对齐 HEAD / consumedInputCommit<br/>或同源码树等价?"}
  N -- 否 --> O["defect: missing-metadata 或 commit-mismatch"]
  N -- 是 --> P["uncommittedSourceChanges 排除 .codewiki/ 与 CodeWiki.md"]
  P --> Q{"有非 wiki 未提交源码改动?"}
  Q -- 是且 art === consumed --> R["consumedInput = {commit, paths}<br/>视为已权威吞下，非缺陷"]
  Q -- 是但不对齐 --> S["defect: uncommitted-input"]
  Q -- 否 --> T["无缺陷"]
  O --> U["基线陈旧分类：absent / 空骨架 → baseline-absent<br/>worktree-only 或 dirty → baseline-uncommitted<br/>commit ≠ HEAD → baseline-behind-head"]
  R --> U
  S --> U
  T --> U
  U --> W["ok = defects 空 且 无 baseline-uncommitted"]
```

要点：

- `readCommittedBaseline` 读**已提交的 HEAD** 而非工作区文件。插件自动提交是异步的，中间存在「已写入、未提交」窗口；把这份 `_meta.yaml` 当基线等于把未提交产物宣布成已消化，而 git 里没有记录，下一轮 base 会指向不存在的状态。
- `isEmptyBaseline`：若 `_meta.yaml` 无 `last_compiled_commit` 且工作区/HEAD 的 `worktreeCommit` 都为 null，判为「本轮初始化的空骨架」→ `baseline-absent`。否则首次编译会被 `worktree-only` 永远卡住。
- `uncommittedSourceChanges` 用 `git -c core.quotepath=false status --porcelain --untracked-files=all`，过滤 `.codewiki/` 与 `CodeWiki.md`（正是本轮要写的东西），其余任何未提交改动意味着引擎读到的源码不在任何 commit 里。
- `sameSourceTree`：编译期间若只提交了 wiki 文件使 HEAD 前进，`artifactCommit === inputCommit` 且两者 diff 全为 wiki 路径时视为源码等价，不报 `commit-mismatch`。
- `consumedInputCommit` 是 `native-run.js` 用 `workspace-snapshot.js` 合成的工作区快照 commit：产物 commit 等于它说明那批未提交改动已经写进文章，记成 `consumedInput` 而非缺陷；基线仍由 cw 记成 HEAD，未提交改动的连续性靠 `native-state` 的 `unconsumed` 携带。

### 4.4 文章渲染与跨页链接重写

`renderArticle({article, body, pageMap})` 三条硬约束：

1. **正文一字不动**：只剥 BOM，并把指向不存在页面的链接降级为纯文字、把指向引擎原始页名的链接改写成落地 wiki 路径（`rewritePageLinks`），措辞与结构不动。frontmatter 结束标记后**不插空行**，否则 `parseFrontmatter` 会把空行算进 body，逐字复核永远对不上。
2. **frontmatter 只填有证据的字段**：`title`（从正文 H1 提取，提不到用模块名）、`type`（映射给定）、`source_files`（原样来自映射，空则显式写 `source_files: []`）、`tags: []`、`generated_by: fsoft-native`、`fsoft_page`（回溯到 FSoft 原始树文件）。
3. **可回溯**：`fsoft_page` 保证「wiki 里的这篇 ≠ 引擎产出的那篇」永远可以逐字比对。

`yamlScalar` 是安全序列化关键：`cw` 用 `serde_yaml` 解析 frontmatter，真实 FSoft 标题含 `: `（如 `# Core Engine (src/core/engine.py)`）、` #`、反斜杠 Windows 路径等，裸 plain scalar 会被解析成嵌套映射或注释导致 `parse_frontmatter` 判坏头、`cw index` 静默缺页。仅在不安全时（`YAML_UNSAFE_HEAD`、保留字 `true/null/~`、数字形态、首尾空格、控制字符、反斜杠、`: `、` #` 等）用 `JSON.stringify` 加双引号——JSON 字符串字面量是合法 YAML 1.2 双引号标量。

`rewritePageLinks` 使用与门/校对同源的 `scanPageLinks`，仅在 `stripCode` 等非代码区域改写，且解析基准是**引擎源页所在目录**而非落地目录（层级布局下正文写同目录兄弟 `x_sibling.md` 或 `../parent.md`，落地时页被拍平到 `.codewiki/modules/`）。`pageMap` 由 `mapped.articles`、`entry`、`README.md`/`overview.md` 别名与 `pageAliases(collected.pages)` 合成；未命中的 `.md` 链接在 `dropUnresolved: true` 时降级为纯文字（保留链接文字），但「引擎编造页名」这一事实仍由 `output.js` 的 `dead-link` 如实上报，不在渲染期静默吞掉。

### 4.5 结论转译：`toContractBlockers` 与 `toQualityIssues`

- `toContractBlockers(report)` 把 `report.blockers` 翻成 `BLOCKER_KINDS`：一一对应不了的一律归 `quality-gate`（宁可粗也不能漏），并把原类别保留在 `detail` 前缀 `[kind/scope] ...` 中，附 `source` / `target`。`native-run.js` 在终态合成时无条件调用它，把真实 gate 拦下的死链/空正文带进终态。
- `toQualityIssues(report)` 把 `degradations` + `defects` + 仅 `baseline-uncommitted` 的 `stale` 翻成 `{name, issue}` 数组，喂给 `update-record` 的 `judgeOutcome`。之所以必须显式喂入：`judgeOutcome` 只按「计划内文章写成了没有」判 `done`，一篇可写但 `source_files` 为空的页在它眼里是成功，会误判 `done` 并推进基线；两条判定路径不能一个严一个松。而 `baseline-behind-head` 不能混进去，否则每次增量都落 `partial`。

`native-run.js` 的终态合成把引擎、门、落地三者取最弱者，且 `done` 不许带 blockers、`partial` 必须带 blockers，最终经 `engineResult()` 校验；随后 `client.js` / JobService 可用 `validateEngineResult` 在反序列化边界复核。

---

## 5. 语义校对：`lib/engine/proofread.js`

### 5.1 定位与边界

原生引擎写作时，模型会照着旧版聚类的记忆**编造页面名**（真机 `dsh-git-worktree` 里的 `client_review_console/status_readouts.md`、hindsight 里漏写 `_ui` 后缀的 `settings_and_logs.md`），模块树里根本没有这些页；质量门如实判 `dead-link`，于是这些仓库每轮停在 `partial`——判据没错，是产物真的错。

校对的立场：**修的是正文，不是判据**。它只处理「跨页链接目标不存在」这一类问题，因为这是模型幻觉中唯一可以**只看本页 + 页名清单**就修对的问题（改成真实页名，或把链接降级成纯文字）。正文事实错误需要读源码，属于重写文章，不在校对范围。

### 5.2 执行流程

```mermaid
sequenceDiagram
  participant NR as native-run.js
  participant G as gateNativeOutput
  participant D as deadLinkSources
  participant P as proofreadPages
  participant M as chat 模型单轮文本生成
  participant F as docsDir 文件系统

  NR->>G: 第 1 次 runGate
  G-->>NR: GateReport（含 defects）
  NR->>D: deadLinkSources(report.defects ?? report.problems)
  D-->>NR: 去重排序的死链源页
  alt 有源页且未取消
    NR->>P: proofreadPages({docsDir, sources, chat, maxPages, signal})
    P->>F: listPageNames 递归收集 .md（跳过 temp/ 与隐藏目录）
    P->>P: 过滤已知页并截断至 maxPages（默认 6）
    loop 每篇 source
      P->>F: readFileSync(source)
      P->>P: missingLinksOf（stripCode 后扫 [x](x.md) 与 [[x]]）
      alt 无失效链接
        P->>P: 跳过
      else 有失效链接
        P->>M: buildProofreadPrompt（本页原文 + 真实页名清单 + 失效目标）
        M-->>P: PAGE 包裹的完整正文，或末尾 NO_CHANGE
        P->>P: parseProofreadReply + frontmatter 保留检查 + 失效数必须减少
        alt 通过所有检查
          P->>F: writeFileSync(source, parsed.text)
        else 不通过
          P->>P: notes 记录并保留原文
        end
      end
    end
    P-->>NR: {checked, changed, failed, notes}
  end
  alt proof.changed.length > 0
    NR->>G: 第 2 次 runGate（重判门）
    G-->>NR: 新 GateReport
  end
```

### 5.3 关键函数与防线

- **`deadLinkSources(problems)`**：死链在门里有两个来源，必须都认——`output.js` 判引擎原始页之间引用时 `kind` 直接是 `dead-link`；`article-contract` 判落地后 wiki 页链接时被 `quality-gate` 统一改名成 `article-contract`，真实类别留在 `issue` 字段。因此判据为 `p.kind === 'dead-link' || (p.kind === 'article-contract' && p.issue === 'dead-link')`。只认前者会漏掉后者，而后者正是真机上「渲染期降级成纯文字」的兜底路径。返回 POSIX 化、去重、排序的源页清单。
- **`listPageNames(docsDir)`**：递归列出 `docsDir` 内所有 `.md`（POSIX 排序），跳过 `.` 开头目录与 `temp/`（引擎工作文件目录，不是页）。清单为空时校对直接返回空结果。
- **`missingLinksOf(text, source, knownSet)`**：用 `stripCode` 屏蔽代码块与行内代码后，同时扫描两种形态——`[文字](x.md)` 经 `scanPageLinks`，以及 `[[x]]` / `[[x|文字]]` / `[[x#锚点]]` 经正则。后者是 wiki 索引语法，契约层照样当引用；只认前者会出现「门因 `[[x]]` 判死链、校对却跳过」的哑口。外链由 `isExternalTarget` 排除；目标解析按源页所在目录，不带 `.md` 的补 `.md` 再判，任一写法命中已知页即有效；逃出 docs 的 `../` 目标不列入。
- **`buildProofreadPrompt`**：给足两侧事实——本页原文、真实页名清单、门报出的失效目标。要求只改链接，不改叙述/标题/代码块/表格结构/行号锚点文字与 frontmatter；清单里有对应页则改成相对路径，找不到则降级为纯文字；无需改动则原样输出并在末尾单独一行写 `NO_CHANGE`。严格按 `<PAGE>...</PAGE>` 格式返回，不解释。
- **`parseProofreadReply`**：取 `<PAGE>` 段，检测末尾 `NO_CHANGE` 并剥除；无 `<PAGE>` 段或空内容返回 `ok:false`。
- **`proofreadPages`**：`maxPages = DEFAULT_MAX_PAGES = 6`（每篇一次模型请求；真机「一批页同时引用了同一个被合并掉的模块」的形态 6 篇已覆盖，再多就变成整轮重跑）。逐页防线：
  1. `signal?.aborted` 即停；
  2. 文件不可读记入 `failed`；
  3. `chat` 非函数或 `knownPages` 为空直接返回空结果；
  4. 模型异常记入 `failed`，不中断其余页；
  5. **frontmatter 保护**：原文有 `---\n` 开头而校对结果丢了，则记 note 并保留原文；
  6. **单调改进**：`after.length >= missing.length` 则记 note 并保留原文——只有失效链接数严格减少才写盘。

校对异常在 `native-run.js` 中不改变本轮终态（只记 note，由门如实上报死链）；只有 `proof.changed.length > 0` 才重跑一次门，门是纯读 `docsDir` 的，跑两次没有副作用。

---

## 6. 端到端时序：编排层如何把三者串起来

```mermaid
sequenceDiagram
  participant EX as 扩展入口 / JobService
  participant CL as client.js::runEngine
  participant PY as Python 引擎 entry.py
  participant NR as native-run.js::runNativeJob
  participant PR as proofread.js
  participant GQ as quality-gate.js
  participant CT as contract.js
  participant AP as apply-plan.js

  EX->>NR: runNativeJob（含 chat、signal、docsDir）
  NR->>CL: action=doctor / generate / update
  CL->>PY: 一行请求 JSON + EOF
  PY-->>CL: progress 帧 + result 帧
  CL->>CT: engineResult / engineError / engineProgress
  CL-->>NR: EngineResult（含 updateOutcome、artifacts.docsDir）
  NR->>NR: 原始树留档 archiveDocsTree
  NR->>GQ: 第 1 次 gateNativeOutput
  GQ-->>NR: GateReport（defects / degradations / stale / rendered）
  NR->>PR: deadLinkSources → proofreadPages
  PR-->>NR: {changed, notes, failed}
  opt proof.changed 非空
    NR->>GQ: 第 2 次 gateNativeOutput
  end
  NR->>NR: 采集跨轮受管状态与 extraFiles
  NR->>AP: applyNativeOutput(report, extraFiles, deleteFiles)
  AP-->>NR: ApplyResult（written / index / baseline / commit）
  NR->>CT: toContractBlockers(report) + weakest 三方可信度
  NR->>CT: engineResult(settle(...))
  CT-->>NR: 规范化 EngineResult（done 无 blockers 等不变量）
  NR-->>EX: 终态 + gate/apply/incremental 现场证据
```

`native-run.js` 的 `settle` 是统一出口，所有分支（取消、环境校验失败、引擎失败、成功）都必须经过它，由 `engineResult()` 执行硬不变量。`gate` 的 `outcome`、`writable`、`canAdvanceBaseline`、`baselineEligible`、`counts` 与 `articles` 逐篇明细都随终态输出，面板据此展示「已写/失败」，而不是拿引擎自报计数去猜。同时 `baselineEligible`（门许可）、`baselineAdvanced`（落地器事实）、`deliveryComplete`（外层按 stage+blockers 判）三个事实分开记、不互相冒充。

---

## 7. 与其他模块的集成清单

| 对方模块 | 依赖方向 | 具体接线 |
| --- | --- | --- |
| [引擎客户端生命周期与工作区快照](engine-client-lifecycle-and-workspace-snapshot.md) | `client.js` → `contract.js` | `runEngine` 用 `engineResult` / `engineError` / `engineProgress` 构造结果；`flushProgress` 不吞 `onProgress` 异常；`ENGINE_CONTRACT_VERSION` 随结果透出 |
| [LLM 与原生运行时桥](llm-and-native-runtime-bridges.md) | `native-run.js` 编排三者 | 校对帧 `progress('proofread', 88, ...)` 触发 `bridge.setStage`，桥按阶段选 `reasoningEffort`；`proofreadPages` 的 `chat` 由宿主注入 |
| [计划应用与 Wiki 文档维护](plan-application-and-wiki-documentation-maintenance.md) | `quality-gate.js` → `apply-plan.js` | `applyNativeOutput` 只认 `report.writable`，按 `rendered[].defects` 决定写或跳过，按 `canAdvanceBaseline` 决定是否 `cw meta update`；`pageAliases`、`scanPageLinks` 与之共用 |
| [共享基础、制品状态与工作区服务](shared-foundation-artifact-state-and-workspace-services.md) | 门/校对 → 顶层库 | `article-contract.js` 提供 `inspectArticle`、`NATIVE_ARTICLE_OPTS`、`parseFrontmatter`、`fencesBalanced`、`stripCode`；`article-repair.js` 提供 `repairFences`；`git-paths.js::toPosix` 统一路径 |
| [Python 引擎运行时](python-engine-runtime.md) | 数据源 | `metadata.generation_info.commit_id`、`module_tree.json`、`update_record.json:outcome` 与 `docs/*.md` 是本层所有判据的事实来源 |
| 扩展入口与生命周期 | 消费终态 | JobService 按 `outcome` / `stage` / `blockers` / `error.retryable` 判终态、重试与面板文案 |

---

## 8. 常见故障与排障对照

| 现象 | 根因线索 | 对应机制 |
| --- | --- | --- |
| 面板「校对」格不亮 | 进度帧 `stage='proofread'` 未登记在 `ENGINE_STAGES`，`engineProgress` 抛错被吞 | `ENGINE_CONTRACT_VERSION = 3` 已补登；`flushProgress` 与 `progress()` 明确不吞异常 |
| 引擎 `done` 但终态 `partial` | `toContractBlockers(report)` 把门拦下的死链/空正文/降级带进了终态 | 严格「三类皆空才 done」；看 `report.blockers` 与 `gate.articles[].defects` |
| 每轮都停在 `partial` 且报死链 | 模型编造页面名 | `deadLinkSources` → `proofreadPages` 最多修 6 篇；改不掉仍判 `partial`，需修源正文或模块聚类 |
| 产物完整但基线始终不推进 | `degradation`（空 `source_files` / `empty-module-tree`）、`baseline-uncommitted` 或 `updateOutcome=full_fallback` | `baselineEligible = outcome === 'done'`，且 `toQualityIssues` 把降级显式喂给 `judgeOutcome` |
| `cw index` 静默缺页 | frontmatter 的 `title` 含 `: `、` #` 或反斜杠被 `serde_yaml` 误解析 | `yamlScalar` 仅在必要时用 `JSON.stringify` 引号化 |
| 跨页链接大面积 404 | 引擎原名与落地 slug 不一致，或层级目录被拍平 | `rewritePageLinks` 按源页目录解析 + `pageMap` + `pageAliases` |
| `commit-mismatch` / `uncommitted-input` 误报 | 工作区有未提交改动、或编译期间自动提交推进了 HEAD | `assessBaseline` 认 `consumedInputCommit` 快照与 `sameSourceTree` 源码等价，并把吞下的改动记入 `baseline.consumedInput` |
| 超时或通道熔断被当成泛化引擎错误 | `blockers[].kind` 未登记导致降级 | `BLOCKER_KINDS` 已登记 `engine-timeout` 与 `model-channel-tripped`，与 `engine-error` 区分重试与排障动作 |
