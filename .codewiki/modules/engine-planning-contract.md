---
title: engine_planning_contract：跨进程契约与产物映射
type: module
source_files:
  - lib/engine/contract.js
  - lib/engine/mapping.js
tags: []
generated_by: fsoft-native
fsoft_page: documentation_analysis_and_planning/engine_planning/engine_planning_contract.md
---
# engine_planning_contract：跨进程契约与产物映射

`engine_planning_contract` 是编译链里**两个纯函数层**的集合：一份版本化的跨进程契约（`lib/engine/contract.js`），以及一份把 FSoft 原生引擎产物翻译成 cw 写集描述的映射器（`lib/engine/mapping.js`）。它们都不碰磁盘、不碰进程、不碰模型——正因为如此，才能被用例钉死，也才能被链上每一层共同引用而不引入副作用。

它存在的唯一理由是把「**引擎到底成功了没有**」和「**这一页到底属于谁**」这两个问题从「各处自己猜」变成「一处说了算」。0.14.0 的缺陷类型是「1 篇成功 + 19 篇失败也报 `done`」，此后每一次回归都属于同一族：超时被救回却报成崩溃、引擎自己退全量却被记成增量成功、页没映射进 wiki 却无人知晓、`source_files` 指向已删文件导致基线永久不推进。本模块的每一条硬规则都能对应到其中一次具体事故。

> 本页只讲契约与映射。裁决（质量门）见 [engine_planning_quality_gate.md](engine-planning-quality-gate.md)，落地（写盘/索引/基线/提交）见 [engine_planning_apply.md](engine-planning-apply.md)，死链校对见 [engine_planning_proofread.md](engine-planning-proofread.md)，整体流水线见 [../engine_planning.md](engine-planning.md)。冻结契约的设计文档是仓库内的 `docs/fsoft-native-engine.md`，本页与它保持一致。

---

## 一、模块定位

| 归属 | 文件 | 职责 | 纯函数 |
| --- | --- | --- | --- |
| 契约层 | `lib/engine/contract.js` | 定义 `EngineResult` / `EngineProgress` / `EngineError` 三个跨进程结构，以及阶段枚举、阻塞原因词表、错误码与重试语义、增量结局枚举；提供「构造即校验」与「反序列化再校验」两条入口 | 是 |
| 映射层 | `lib/engine/mapping.js` | 把引擎产出的 docs 树（`overview.md` + 模块页 + `module_tree.json` + `metadata.json` + `update_record.json`）翻译成 cw 的五类文章写集；提供模块页路径推导、缺页判定、陈页清退三个判定函数 | 是 |

两个文件共享同一个版本号常量（`ENGINE_CONTRACT_VERSION`），映射结果的 `contractVersion` 字段直接取它——**产物映射与结果契约是同一代语义**，不允许各写一个版本。

### 在编译链中的位置

```mermaid
flowchart LR
  PY["Python 引擎<br/>generate / update"] -->|"JSON-lines stdout"| CLIENT["client.js runEngine"]
  CONTRACT["contract.js<br/>枚举 + 校验"] -.->|"engineResult / engineError"| CLIENT
  CLIENT -->|"EngineResult"| NATIVE["native-run.js<br/>增量决议 + settle 终态"]
  CONTRACT -.->|"engineProgress / engineResult"| NATIVE
  NATIVE -->|"docsDir"| GATE["quality-gate.js<br/>采用裁决"]
  CONTRACT -.->|"blocker 词表"| GATE
  MAPPING["mapping.js<br/>mapFsoftOutput"] -.->|"写集描述"| GATE
  MAPPING -.->|"findMissingModuleDocs / staleDocPages"| NATIVE
  GATE -->|"report"| APPLY["apply-plan.js<br/>落地事务"]
  MAPPING -.->|"moduleSlug / moduleDocRelPath"| APPLY
  NATIVE -->|"EngineResult 终态"| JOB["index.js jobSummary<br/>面板与 codewiki_progress"]
```

阶段名由契约固定，本模块覆盖其中的**命名与校验**，不负责执行：`env → graph → cluster → articles → proofread → validate → index → baseline → commit`。

---

## 二、契约层：`lib/engine/contract.js`

### 2.1 三个结构，一条边界

| 结构 | 语义 | 谁来造 | 谁消费 |
| --- | --- | --- | --- |
| `EngineResult` | 一次 `generate` / `update` 的**完整结果**（版本化、可校验） | `client.js`（协议收尾 / 超时 / 静默 / 取消）、`native-run.js`（`settle` 统一出口） | JobService 终态判定、面板、基线许可、自动提交、降级提醒 |
| `EngineProgress` | 推进中的**阶段/计数快照** | `native-run.js` 的 `progress()` 与引擎心跳帧 | 面板步骤条、`tick` 进度、桥的阶段选择 |
| `EngineError` | 可机读的**失败事实** | 任一失败分支 | 重试决策（`retryable`）、终态文案、排障 |

契约破坏必须响：`engineResult` / `engineProgress` 对非法输入**抛错**，只有 `validateEngineResult` 返回逐条 `errors`——因为它的输入来自磁盘、旧版本 job 记录，属于「不可信但必须检查」的反序列化边界。

### 2.2 终态硬不变量

```mermaid
flowchart TD
  IN["输入 outcome"] --> D{"done ?"}
  D -->|"是"| D1{"blockers 非空 ?"}
  D1 -->|"是"| X1["抛错：done 不许带 blockers"]
  D1 -->|"否"| OK["返回 EngineResult"]
  D -->|"否"| P{"partial ?"}
  P -->|"是"| P1{"blockers 为空 ?"}
  P1 -->|"是"| X2["抛错：partial 必须带 blockers"]
  P1 -->|"否"| OK
  P -->|"否"| F{"failed ?"}
  F -->|"是"| F1{"有 error ?"}
  F1 -->|"否"| X3["抛错：failed 必须带 error"]
  F1 -->|"是"| OK
  F -->|"否"| C["cancelled<br/>可带 blockers 说明已写成的部分"] --> OK
```

| outcome | 必须 | 禁止 | 事故来源 |
| --- | --- | --- | --- |
| `done` | 无 blockers | 带 blockers 一律抛错 | 「部分成功也说完整成功」 |
| `partial` | 至少一条 blockers | 没有 blockers 一律抛错 | 「把失败伪装成部分成功」 |
| `failed` | `error` 对象 | — | 失败没有可机读原因 |
| `cancelled` | — | — | 取消是终态，但已写成的部分要能说清 |

`engineResult` 的其余字段全部走**归一化而非抛错**：计数类走 `num()`（非有限或 ≤0 一律记 0），字符串类截断，`checks` 里非法项丢弃（诊断信息不能因其格式让整个 doctor 失败）。这一区分是刻意的：**语义矛盾抛错，数据瑕疵归一**。

### 2.3 阶段枚举 `ENGINE_STAGES`

顺序即推进顺序，`env` 在最前（解释器/venv/依赖锁定），`commit` 在最后（自动提交 `.codewiki/` 与 `CodeWiki.md`）：

| 阶段 | 含义 |
| --- | --- |
| `env` | 解释器与依赖锁定校验（doctor） |
| `graph` | 依赖图构建（无 LLM） |
| `cluster` | 模块聚类（LLM） |
| `articles` | 模块文章写作（LLM，agentic 工具循环） |
| `proofread` | 语义校对：只处理质量门报出的死链源页，改完重判一次门 |
| `validate` | 文章质量门（frontmatter / 锚点 / 死链 / `source_files`） |
| `index` | `cw index` |
| `baseline` | `cw meta update`（只有完整成功才推进） |
| `commit` | 自动提交 `.codewiki/` 与 `CodeWiki.md` |

**阶段枚举是契约，不是实现细节**：面板步骤条、`job.stage` 映射、取消检查点都按它对齐；进度帧的 `stage` 只能取本表的值，`engineProgress` 会对表外值当场抛错。`proofread` 是版本 3 补登的成员——0.17.32 的「校对格子不亮」根因正是帧里用了 `'proofread'` 而表里没有它，构造时抛错、调用方的 `catch` 一吞，那一格就永远不亮。改这张表就要升 `ENGINE_CONTRACT_VERSION`，否则「同一份结果按哪个版本解释」失去意义。

### 2.4 阻塞原因词表 `BLOCKER_KINDS`

机读、稳定、被终态判定与面板文案共用；**新增只许追加、不许改名**（消费者按 `kind` 分派）。

| kind | 含义 | 为何单列 |
| --- | --- | --- |
| `article-failed` | 计划内必需文章没写成 / 校验不过 | — |
| `article-missing` | 计划内必需文章缺失 | — |
| `unmapped-change` | 有变更没能归属到任何文章 | — |
| `unmapped-page` | 引擎产出了无法映射进 wiki 的页 | 滑掉的页等于 wiki 少一篇而无人知晓 |
| `quality-gate` | 质量闸门拦下 | 兜底类别，含 `native-state` 等子场景 |
| `index-failed` | `cw index` 失败 | 索引建不起来就是坏库 |
| `baseline-failed` | `cw meta update` 失败 | — |
| `commit-failed` | 自动提交失败 | 不算引擎失败，但产物未入库 |
| `engine-error` | 引擎自身错误（崩溃 / 协议破坏） | `normalizeBlocker` 的兜底落点 |
| `cancelled` | 用户取消 | — |
| `incremental-fallback` | 增量不可用而降级 | 不是失败：产物照写、基线不推进，下一轮仍从旧基线重算 |
| `engine-timeout` | 单阶段超时 | 同时是错误码；「超时但已写出文章」判 partial 时唯一能用的 kind |
| `model-channel-tripped` | 模型通道连续空产出达阈值，本轮被主动中止 | 与崩溃分开：崩溃查引擎，熔断查模型可用性/额度 |

`engine-timeout` 与 `model-channel-tripped` 的登记都有具体代价：前者未登记时 `normalizeBlocker` 静默降级成 `engine-error`，「这轮是超时被救回」的事实从终态与面板里消失，只剩一句泛泛的引擎错误；后者混进 `engine-error` 会让人去修错地方。

`normalizeBlocker` 的行为很窄：`kind` 不在词表内 → `engine-error`；`detail` 截断 2000 字符；`target` / `source` 只在存在时保留。**它不抛错**——blocker 来自各层拼接，一个未登记的 kind 不该让整轮结果构造失败，但降级后的语义损失由词表纪律来防。

### 2.5 错误码与重试语义 `ENGINE_ERROR_CODES`

| code | 含义 | 可重试 |
| --- | --- | --- |
| `engine-missing` | 解释器 / 入口 / venv 不存在 | 否 |
| `engine-deps` | 依赖锁定不一致（`pip check` / manifest 不符） | 否 |
| `engine-timeout` | 单阶段超时 | **是** |
| `engine-cancelled` | 取消（不是失败） | 否 |
| `engine-crashed` | 非零退出 / 进程树异常 | 否 |
| `engine-protocol` | stdout 协议破坏（非法 JSON / 缺字段 / 无 result） | 否 |
| `engine-model` | 模型通道失败（上游报错 / 限流 / 鉴权） | **是** |
| `engine-output` | 产物缺失或不可解析 | 否 |
| `engine-unknown` | 未登记 | **是** |

重试集合刻意只有三个：其余视为确定性失败，重试只是浪费一整轮模型预算。未登记的 code 归到 `engine-unknown`，原文保留在 `rawCode`（截断 200 字符）里供排障——**不改 code 本身的机读语义**，只多留一条人读线索。

### 2.6 增量结局 `UPDATE_OUTCOMES`

`update_record.json:outcome` 的原样枚举，回答「这一轮到底是组件级增量、无变化、还是引擎自己退了全量」。它**不是终态**，而是「基线能不能推进」的第二个证据源：

| 值 | 含义 | 对基线的影响 |
| --- | --- | --- |
| `incremental` | 真的做了组件级更新（图 diff 命中，只重写受影响模块） | 可推进（仍受质量门裁决约束） |
| `no_change` | 图 diff 为空，源码没变、文档已最新 | 可推进（且通常走「无变化短路」） |
| `full_fallback` | 想增量但阈值 / 可比性触发回退，引擎已整份重建 | **不许按增量记账** |
| `detector_failure` | 连旧状态都读不到 → 回退全量 | 同上，且属于「我们水合过却读不到 = 我们的错」 |

`null` 表示这轮不是 `update`（全量编译没有增量结局可言），是合法取值。一旦给了值就必须是登记过的枚举——**否则引擎升级后改名会被当成「不认识 → 忽略」，等于把「其实退了全量」洗成增量成功**，下一轮起点被抬到「其实没消化」的位置，这批变化永久丢失。`engineResult` 对非法值抛错，`validateEngineResult` 记一条 error。

### 2.7 `EngineProgress` 与 `EngineError`

`EngineProgress` 是 tick 与面板共用的快照，字段只增不减（旧 job 缺字段按 0 / null 解释）：`stage`（必须在表内，否则抛错）、`percent`（夹到 0–100 取整）、`message`、`writtenCount` / `failedCount` / `totalCount`、`usage`、`at`。

`EngineError` 是失败的最小事实：`code`（归一）、`message`（截断 4000）、`stage`（表外值记 `null`）、`retryable`（由 code 推出，不由调用方给）、`rawCode`。

`usage` 统一走 `normalizeUsage`：`inputTokens` / `outputTokens` / `cachedTokens` / `requests` 四项，非法值记 0，便于面板直接相加做 TPS 与成本展示。

### 2.8 反序列化校验 `validateEngineResult`

它**不抛错**，返回 `{ ok, errors }`。输入可能是磁盘上的旧 job 记录、别的实例写的快照、或上一个版本的产物——这类对象必须被检查而不是被信任。检查项与 `engineResult` 的抛错项一一对应，另外补了计数非负、`blockers` 必须是数组、逐项 `kind` 必须已登记、`updateOutcome` 已登记四条。

```mermaid
flowchart LR
  SRC["磁盘 / 旧版本 job 记录 / 外部传入"] --> V["validateEngineResult"]
  V --> OK["ok true<br/>errors []"]
  V --> BAD["ok false<br/>errors 逐条人读"]
  BAD --> JOB["JobService 标记不可信<br/>不据此推进基线"]
  LIVE["本进程内构造"] --> ER["engineResult<br/>语义矛盾直接抛"]
  ER --> OUT["EngineResult"]
```

两个入口的分工是**构造即校验、消费再校验**：造的时候有 bug 就要立刻炸（接线错误），读的时候有瑕疵只能上报（不能因为一条旧记录让整个面板挂掉）。

---

## 三、映射层：`lib/engine/mapping.js`

### 3.1 格式翻译的唯一一处

FSoft 产出是一棵 docs 树，cw 要的是 `.codewiki/` 的文章加顶层 `CodeWiki.md`。两边不是同一个模型，映射是链里**唯一一处格式翻译**，因此边界必须窄到能被完整读一遍：

| FSoft 产物 | 落到 | 类型 |
| --- | --- | --- |
| `overview.md` | `CodeWiki.md` | 入口页，**不是文章** |
| 模块页 `{Name}.md` | `.codewiki/modules/<kebab-slug>.md` | `type: module` |
| `module_tree.json` | 不落盘，只作 `source_files` 的证据来源 | — |
| `metadata.json` | `.codewiki/_meta.yaml` 的 `last_compiled_commit` / `layout` / `language` | — |
| `update_record.json` | `.codewiki/temp/update-record.json`（原样搬运） | — |
| artifact 页 | 同上模块页，`pageKind: artifact` | 不冒充业务模块 |
| 父模块页（有 children） | 同上模块页，`pageKind: parent` | 不平铺成叶页 |
| TechDocs 站点（开启时） | `.codewiki/_techdocs/` | 不是文章，由 `techdocs.js` 回读 |

### 3.2 四条硬规则

1. **不臆造 `source_files`**。只认真实证据：`componentFiles` 显式映射，或组件 id `path::Symbol` 的 `::` 前部分。纯符号名且无映射 → 空数组 + `attribution: unattributed` + warning。理由：`source_files` 是增量归属的唯一依据，编造它会让未消化的变化被静默基线化。
2. **不静默丢弃**。任何未映射的页都进 `unmapped` 并带可机读原因（非 markdown / 页名不在模块树 / 无法规范化 / 文件名冲突），由上层决定 `partial`。滑掉的页等于 wiki 少一篇而没人知道。
3. **不覆盖**。slug 冲突（`A_B.md` 与 `A-B.md` 都 → `a-b.md`）时**两页都进 `unmapped`**，不许后到的赢——静默覆盖会丢内容且无法回溯。
4. **不改技术内容**。映射只搬路径与类型，正文一字不动；FSoft 原始树另存为事实来源，规范化（链接重写）在引擎侧完成。

### 3.3 数据流

```mermaid
flowchart LR
  subgraph IN["输入"]
    P["pages<br/>docs 相对路径列表"]
    T["moduleTree<br/>module_tree.json"]
    CF["componentFiles<br/>组件 id → 仓库文件"]
    MD["metadata<br/>generation_info"]
    UR["updateRecord"]
    FE["fileExists<br/>仓库相对路径 → 是否存在"]
  end
  P --> M["mapFsoftOutput"]
  T --> M
  CF --> M
  MD --> M
  UR --> M
  FE --> M
  M --> E["entry<br/>CodeWiki.md 或 null"]
  M --> A["articles<br/>wikiPath / type / pageKind / sourceFiles / attribution / warnings"]
  M --> U["unmapped<br/>source + reason"]
  M --> W["warnings<br/>模块树含 X 但未产出 X.md"]
  M --> META["meta<br/>lastCompiledCommit / layout / language"]
  M --> REC["updateRecord<br/>outcome / pagesWritten / pagesRemoved"]
```

### 3.4 `source_files` 的证据链

`sourceFilesOf` 只做三件事：显式映射优先；否则从组件 id 的 `::` 前取路径；两者都没有就跳过（**不猜目录名**）。

从组件 id 推出的路径还要过一遍可选的 `fileExists`：`module_tree.json` 是引擎**增量合并**的产物（把新子树并进旧树），删掉的文件不会从旧树里消失，组件 id 于是可以长期指着已不存在的文件。照收就是让 `source_files` 带上死路径 → 每轮判 `source-missing` → 终态恒 `partial` → 基线永不推进（真机上本仓库因此卡了 9 个提交）。`componentFiles` 的显式映射不受此限：那是调用方给的证据，指错了由 `validateOutput` 的 `source-missing` 如实报出来。

### 3.5 文件名与布局

`moduleSlug` 把模块名折叠成 cw 惯用的 kebab-case（ASCII 保留，其它字符折叠成 `-`，去首尾 `-`，小写），例如 `Core Application` → `core-application`。

`moduleDocRelPath(modulePath, layout)` 与上游 `doc_layout.module_doc_relpath()` 同一口径：

| layout | 页的相对路径 |
| --- | --- |
| `hierarchical`（默认，缺省按上游默认值处理） | `<父路径...>/<模块名>.md` |
| `flat` | `<模块名>.md` |
| 空路径 | `overview.md` |

模块树索引里保留的是**完整层级** `modulePath`（含自己），不是单个名字。只记名字会让「同一模块从上层搬到更深一层」看起来「页已存在」，把真实缺页漏掉——真机 `dsh-git-worktree` 就栽在这里。

`whole-repository` 模式下 `module_tree.json` 就是 `{}`，而 agent 仍然写了自己的页。此时「页名不在模块树里」**不等于孤儿页**：页是真产物，必须进写集，但没有任何归属证据 → `source_files` 留空、`attribution: unattributed`、带 warning。硬给 `source_files` 才是错的（伪造增量 ownership），丢掉页更错（wiki 少一篇）。

### 3.6 `findMissingModuleDocs`：缺页判定

```mermaid
flowchart TD
  TREE["indexModuleTree<br/>逐层展开 children"] --> LOOP{"遍历树内每个模块名"}
  LOOP --> OV{"name = overview<br/>且 docs 有 overviewName ?"}
  OV -->|"是"| SKIP["跳过（入口页单独判）"]
  OV -->|"否"| HP["hasPageForModule"]
  HP --> P1{"pageSet 有<br/>moduleDocRelPath(modulePath) ?"}
  P1 -->|"是"| HAS["已有页"]
  P1 -->|"否"| P2{"pageSet 有<br/>name.md ?"}
  P2 -->|"是"| HAS
  P2 -->|"否"| MISS["push 到 missing"]
```

判据与上游 `find_doc()` 一样先看层级路径、再看根部同名文件，但**不接受其它目录下的同名页**——那是模块搬家后遗留的旧页，算缺页才是修复性全量要处理的事。放宽它等于把 `partial` 伪装成 `done`。

调用点在 `native-run.js` 的增量决议段（1.5）：水合上一轮状态后，若模块树里存在从未写过页面的模块，**即使源码没有变化（`no_change`），也必须转全量修复**。否则增量轮会永远跳过这些模块，质量门每轮都报缺页，形成永久 `partial`。决议还带收敛逻辑：同一棵基线、同一批缺口、上一轮已试过全量修复仍补不上时不再重复全量（缺口照旧如实计入终态，仍为 `partial`），需要强制重试时用 `scope=full`。

### 3.7 `staleDocPages`：陈页清退

缺页修好了却还是 `partial`，原因常常在另一侧：产物目录里还留着**不属于当前模块树**的页面（模块改名、聚类重建后的旧页）。引擎写完全部新页后，旧页仍在 `docsDir` 里被映射成 `unmapped-page`，质量门每轮照样判 `partial`。

`staleDocPages` 给出「应删清单」：期望集合 = `overviewName` + 每个模块的 `moduleDocRelPath` + 每个模块的 `<name>.md`，清单外的 `.md` 全部返回。两条边界：

- **整仓模式（树为空）返回 `[]`**：没有权威模块名，凭名字删页会删掉全部正文。
- **只删 `docsDir`**（仓库外的临时产物目录）。已提交的 wiki 页由落地器按写集与孤儿判定处理，见 [engine_planning_apply.md](engine-planning-apply.md) 的「存量页三类清理」。

清退与缺页判定**必须按顺序**：先清退、再重新收集页面、最后判缺页。顺序反了，刚被删掉的副本会被算作「已有页面」而漏补。

---

## 四、组件交互

### 4.1 一次编译里两个层的调用时序

```mermaid
sequenceDiagram
  participant PY as "Python 引擎"
  participant CL as "client.js"
  participant NR as "native-run.js"
  participant MP as "mapping.js"
  participant GT as "quality-gate.js"
  participant AP as "apply-plan.js"
  participant JS as "JobService / 面板"

  PY->>CL: progress 帧 stage/percent/counts
  CL->>NR: onProgress(engineProgress(...))
  NR->>NR: 校验 stage 在 ENGINE_STAGES 内
  PY->>CL: result 帧
  CL->>CL: finish(engineResult(...))
  CL->>NR: EngineResult
  NR->>MP: staleDocPages(pages, moduleTree)
  MP-->>NR: 应删旧页清单
  NR->>MP: findMissingModuleDocs(pages, moduleTree)
  MP-->>NR: 缺页模块名清单
  NR->>NR: 缺口存在则转全量修复
  NR->>GT: gateNativeOutput(docsDir)
  GT->>MP: mapFsoftOutput(pages, moduleTree, componentFiles, metadata)
  MP-->>GT: entry / articles / unmapped / warnings
  GT-->>NR: report outcome + blockers + rendered
  NR->>AP: applyNativeOutput(report, extraFiles, deleteFiles)
  AP-->>NR: applied / baseline / commit
  NR->>NR: settle(engineResult(...)) 最弱的一环说了算
  NR->>JS: jobSummary 里的 outcome / blockers / baseline 三事实
```

### 4.2 契约字段如何被消费

| 字段 | 消费方 | 用途 |
| --- | --- | --- |
| `outcome` | JobService、面板、`apply` 的 `advanceBaseline` | 只有 `done` 才允许推进基线 |
| `blockers[].kind` | 面板、`toContractBlockers` | 分派修复动作（重跑 / 修环境 / 查模型 / 删残页） |
| `error.code` / `error.retryable` | JobService、面板重试按钮 | 决定「直接重跑」还是「先修环境」 |
| `updateOutcome` | 增量决议与基线判定 | `full_fallback` / `detector_failure` 一律不算消化 |
| `stage` | 面板步骤条 | 「停在哪一步」 |
| `checks` | 面板 doctor 视图 | 「哪个检查、过没过、证据是什么」 |
| `engine.deps.ok/summary` | 面板、`engine-lock` 比对 | 成功时也带证据，而不是只说一句 done |
| `artifacts.*` | 落地器、排障 | 文章写在哪、`update_record` 在哪、原始树留档在哪 |

三个基线事实在链上**分开记、互不冒充**（定义见 `native-run.js` 的 `settle`）：`baselineEligible` 是质量门许可，`baselineAdvanced` 是落地器事实（`cw meta update` 真的成功），`deliveryComplete` 由外层按 `stage` + `blockers` 判。任何一处用「产物数量」去猜许可，都会让门与落地器各说各话。

---

## 五、版本与升级规则

```mermaid
flowchart TD
  CHANGE["要改契约：阶段枚举 / blocker 词表 / 错误码 / 增量结局 / 结果字段"] --> Q{"是追加还是改语义 ?"}
  Q -->|"追加枚举值"| OK["允许：只追加、不改名<br/>消费方按 kind/code 分派"]
  Q -->|"改语义 / 删值 / 改字段含义"| V["升 ENGINE_CONTRACT_VERSION"]
  V --> S1["同步 lib/engine/python/entry.py 的 CONTRACT_VERSION"]
  V --> S2["同步 docs/fsoft-native-engine.md"]
  V --> S3["校验旧 job 记录会被 validateEngineResult 拒为版本不符"]
  OK --> S4["同步 docs/fsoft-native-engine.md 的枚举表"]
```

版本号是「同一份结果按哪个版本解释」的唯一凭据：`validateEngineResult` 第一条检查就是 `contractVersion` 必须等于当前值，不符即报错。因此磁盘上的旧记录不会以错误语义被解读——它会被明确标成不可信。

---

## 六、失败模式与设计取舍

| 失败模式 | 曾经的后果 | 本模块的对策 |
| --- | --- | --- |
| 部分文章失败仍报 `done` | 用户以为编译成功，实际 wiki 缺页 | `partial` 必须带 blockers，`done` 不许带 |
| 超时但有产物被记成崩溃 | 「直接重跑就能过」的轮次被当成环境故障 | `engine-timeout` 进 blocker 词表，`retryable` 为真 |
| 引擎自己退全量被记成增量成功 | 基线前移、这批变化永久丢失 | `UPDATE_OUTCOMES` 严格枚举，非法值抛错 |
| `source_files` 编造 | 未消化的变化被静默基线化 | 只认组件证据，拿不到就空数组 + warning |
| 页没映射进 wiki 无人知晓 | wiki 少一篇而报告正常 | 一律进 `unmapped` 带原因，上层判 `partial` |
| slug 冲突后者覆盖前者 | 内容丢失且无法回溯 | 两页都进 `unmapped`，不覆盖 |
| 模块搬家后旧页被当成「页已存在」 | 真实缺页永远补不上 | `modulePath` 记完整层级，只认层级路径与根部同名 |
| 陈页留在产物目录 | 缺页修好了却每轮仍 `partial` | `staleDocPages` 清退后重新收集再判缺页 |
| 旧树里的死组件路径 | 每轮 `source-missing`，基线永不推进 | `fileExists` 过滤组件 id 推出的路径 |
| 进度帧阶段名写错 | 面板某一格永不点亮，测试全绿 | `engineProgress` 对表外 stage 抛错，不吞 |

取舍上有一条共同原则：**宁可显式失败，也不要静默降级**。`normalizeBlocker` 的降级是唯一例外，且被词表纪律（只追加、不改名）与文档同步要求约束住。

---

## 七、相关模块

- 契约在进程边界的生产者：[engine_runtime](engine-runtime.md)（`client.js` 的协议收尾、超时/静默/取消判定）与 [engine_runtime/engine_runtime_execution](engine-runtime-execution.md)
- 引擎侧的同一份版本号：`lib/engine/python/entry.py` 的 `CONTRACT_VERSION`，见 engine_python_runtime
- 契约终态在任务层的落账：[plugin_entry](plugin-entry.md)（`jobSummary` 暴露 `outcome` / `blockers` / 三个基线事实）与 [client_ui](client-ui.md)（面板步骤条）
- 使用映射结果的裁决层：[engine_planning_quality_gate.md](engine-planning-quality-gate.md)
- 使用 `moduleSlug` 做存量页判定的落地层：[engine_planning_apply.md](engine-planning-apply.md)
- 变化集与基线来源：../change_tracking.md