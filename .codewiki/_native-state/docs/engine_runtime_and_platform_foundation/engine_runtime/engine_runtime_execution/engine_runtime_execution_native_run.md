# 原生引擎执行编排（native-run）

`lib/engine/native-run.js` 是原生（FSoft Python 引擎）通道的**唯一裁决层**：它把一次完整编译固定成一条直线式的裁决链，并保证链上每一步的结论都不会被下一步"洗白"。模块对外只暴露一个入口 `runNativeJob()`，以及三个常量（`DEFAULT_ENGINE_ENTRY`、`DEFAULT_UPDATE_OPTIONS`、`DEFAULT_ENGINE_TIMEOUT_MS`）；模块树中登记的 `noop` 是 `onProgress` / `onLog` 的默认空实现，使调用方可以完全不传回调而保持签名稳定。

它的存在理由写在文件头注释里：`index.js` 的 JobService 已有数千行，若把 doctor、锁校验、模型桥、`runEngine`、质量门、落地器全部塞进 tick，则"终态到底由谁裁决"会再次含糊——而 0.14.0 花一整轮修掉的缺陷正是这一类（引擎说 done 就 done，产物没入库也报完成）。

---

## 1. 在系统中的位置

`native-run.js` 位于「任务编排」与「引擎/门/落地器」之间：上层只提交任务与接收终态，下层各能力模块各自只管一件事，裁决只在 `runNativeJob()` 里发生。

```mermaid
flowchart TB
  subgraph L1["任务编排层"]
    IDX["index.js JobService<br/>startNativeRun / tickNative"]
  end

  subgraph L2["本模块：裁决层"]
    NR["native-run.js<br/>runNativeJob()"]
  end

  subgraph L3["能力模块"]
    MAN["manifest.js<br/>doctor / buildLockBody"]
    CLI["client.js<br/>runEngine（进程协议）"]
    BR["llm-bridge.js<br/>startLlmBridge"]
    GATE["quality-gate.js<br/>gateNativeOutput"]
    APL["apply-plan.js<br/>applyNativeOutput"]
    ST["native-state.js<br/>受管状态"]
    CS["change-set.js<br/>四路变化集"]
    SNAP["workspace-snapshot.js<br/>工作区快照"]
    PROOF["proofread.js<br/>语义校对"]
    MAP["mapping.js / output.js<br/>缺页与陈链"]
  end

  IDX -->|"注入 deps 与回调"| NR
  NR --> MAN
  NR --> CLI
  NR --> BR
  NR --> GATE
  NR --> APL
  NR --> ST
  NR --> CS
  NR --> SNAP
  NR --> PROOF
  NR --> MAP
  NR -->|"EngineResult + 现场证据"| IDX
```

上层如何消费结果（进度映射、用量落账、`judged` 记录、取消的终态语义）见 [插件入口](../../../user_interface_and_job_orchestration/plugin_entry.md) 与 [任务管理](../../../user_interface_and_job_orchestration/job_management.md)；本页只描述裁决本身。

---

## 2. 裁决链：一条直线，六道闸门

```mermaid
flowchart LR
  A["1 环境与锁<br/>env"] --> B["1.5 增量决议<br/>full / update"]
  B --> C["1.9 工作区快照<br/>临时 commit"]
  C --> D["2 模型桥 + 引擎<br/>graph / cluster / articles"]
  D --> E["2.9 原始树留档"]
  E --> F["2.6 语义校对 + 质量门<br/>validate"]
  F --> G["3.5 受管状态采集<br/>3.6 落锁 / 3.8 TechDocs / 3.7 清理"]
  G --> H["4 落地器<br/>write → index → baseline → commit"]
  H --> I["5 合成终态<br/>取最弱一环"]
```

每一步的产出都以"现场证据"形式随结果返回（`incremental` / `gate` / `apply` / `engineLock` / `notes`），因此失败时也能回答"这一轮本来打算做什么、卡在哪一步"。

### 2.1 环境与锁（env）：不一致就不跑引擎

调用 `manifest.doctor()` 做只读诊断，把结论折算成四种状态：

| `lockStatus` | 含义 | 处置 |
| --- | --- | --- |
| `probe-failed`（或探测期 `probeError`） | 解释器缺失 / 入口崩溃 | `failed` + `engine-missing`，**不降级去跑旧实现** |
| `drift`（非仅 `upstreamCommit`） | 引擎或 Python 版本与锁不一致 | `failed` + `engine-deps`，提示删锁后重跑 |
| `drift`（仅 `upstreamCommit`） | 插件自身升级了声明的上游源码锁 | 放行，本轮落地时重写锁 |
| `unhealthy` | `pip check` 未通过 | `failed` + `engine-deps`，不重试、不装包 |
| `absent` | 首次运行 | 记 note，锁**不在此时写盘**（见 3.6） |

仅 `upstreamCommit` 漂移被单独放行的理由：该字段是**声明**（`manifest.js` 的 `UPSTREAM_COMMIT` 常量），代码一升级它必然变化，而 `version` / `pythonVersion` 才反映真实运行现场。

首次运行不在此处落锁的原因同样关键：提前创建 `.codewiki/engine-lock.json` 会让 `.codewiki/` 目录早于 `cw init` 存在，落地器会把它判成"人工破坏的半截库"（`wiki-missing`），导致首次编译在最后一步整批失败并回滚全部文章。落锁因此被推迟到写集里（3.6）。

### 2.2 增量决议（1.5）：由证据而不是字面量决定

```mermaid
flowchart TD
  S["scope / kind"] --> F{"显式全量？<br/>scope=full 或 kind=full"}
  F -->|是| FULL["resolution = full"]
  F -->|否| W{"auto / stale？"}
  W -->|否| FULL2["resolution = full<br/>fallbackReason = 语义不符"]
  W -->|是| R0{"updateOptions.rung = 0？"}
  R0 -->|是| LEGACY["rungLegacyFull = true<br/>显式档位，不挂 fallback blocker"]
  R0 -->|否| CS{"changeSet.ok？"}
  CS -->|否| FB1["fallbackReason = 变化集不可信"]
  CS -->|是| BC{"有已提交基线？"}
  BC -->|否| FB2["fallbackReason = 无基线"]
  BC -->|是| DD{"调用方给了独立 docsDir？"}
  DD -->|否| FB3["fallbackReason = 无法水合"]
  DD -->|是| EL{"isUpdateEligible？"}
  EL -->|否| FB4["fallbackReason = 缺图/缺树/版本不符"]
  EL -->|是| HY{"hydrateDocsDir 有产出？"}
  HY -->|否| FB5["fallbackReason = 受管状态为空"]
  HY -->|是| CHK{"缺页 / overview 陈链？"}
  CHK -->|"有且与上轮相同"| SKIP["不重复全量，记 note<br/>终态仍如实 partial"]
  CHK -->|有且与上轮不同| FULL3["转全量修复"]
  CHK -->|无| UPD["resolution = update"]
```

决议要回答三个问题，每个都用可查事实：

1. **变化是什么**：`change-set.js` 的四路（committed / staged / unstaged / untracked）加上 `native-state` 里上一轮未消费的 `unconsumed`；`mergeUnconsumed` 会丢弃"已不存在且从未提交"的旧账，避免永久携带。
2. **能不能增量**：`nativeState.isUpdateEligible()` 校验受管状态齐全（图 / 模块树 / metadata / update_record）、引擎版本兼容、基线可达。任一不成立即显式 `full` 并记录 `incremental-fallback` 的依据。
3. **消费是否成立**：只有引擎自报 `update_record.outcome=incremental`（或 `no_change`）且 gate/apply 全部 done 才推进基线；`full_fallback`、`detector_failure` 或 gate 判 partial 一律不推进。

两个易被误解的细节：

- **变化集为空不是跳过引擎的理由**。FSoft 的"有没有变"由图 diff 决定，重命名与跨文件重构能让路径集非空而图不变，反之亦然。`change-set` 只用于判断"增量可不可信"，"变没变"留给引擎的 `update_record`。
- **`rung=0` 是用户显式选择的全量档位**，与"增量不可用而降级"不同，因此用 `rungLegacyFull` 把它从 `degradedToFull` 中摘出，避免每轮都挂一条降级 blocker。

水合后还有一道完整性修复：若模块树里有从未写过页面的模块（`findMissingModuleDocs`），或 `overview.md` 含指向已消失页面的链接（`overviewStaleLinks`），即使源码无变化也必须转全量——否则增量轮永远跳过这些模块，质量门每轮都报缺页，形成永久 partial。陈页（`staleDocPages`）会先从临时产物目录清退，再重新收集页面判定缺页。同一批缺口在**同一基线**上重复出现时（`missingRepair` 凭据比对），本轮不再重复全量，只如实计入终态并提示用 `scope=full` 强制重试。

`module_tree.json` 损坏（`SyntaxError`）会直接 `failed`（`engine-output`，stage=`graph`）——拿一棵解析不出来的树判缺页，判定必然不可信，而这一轮决议正建立在它上面。其它环境类错误（目录被挪走等）只记 note，文案写"未执行"而不是"失败"，因为"检查失败"与"没做检查"是两件事。

### 2.3 工作区快照（1.9）：让内容与账本对齐

FSoft 只从 `<old_commit>..<new_commit>` 取 diff，未提交改动不进它的 `update_record`。`workspace-snapshot.js` 用独立 `GIT_INDEX_FILE` 走 `read-tree → add -A → write-tree → commit-tree` 造一个含全部未提交改动的临时 commit（**不写任何 ref**），本轮 `commitId` 指向它，于是"文章写的是工作区内容"与"账本指向同一个状态"成立。

造不出快照**不算失败**：退回用 `HEAD` 记账并记 note。快照是记账精度的改进，不是编译成立的前提。相应地：

- `baseCommit` 是**增量起点**（cw 基线），`consumedCommit` 是**本轮产物对应的内容状态**，两者刻意分成两个变量，不混用。
- 快照不挂 ref，因此**不能**作为已提交基线推进；质量门照旧可能因"工作区有未提交改动"判 partial。

### 2.4 模型桥与引擎（2）：桥先起、后关

桥（`startLlmBridge`）在引擎启动前建立，失败即 `failed` + `engine-model`（stage=`cluster`）。桥的关闭放在 `finally` 中，因为先关桥会让仍在读流的引擎拿到 502；关闭前先取 `stats()`，其中 `emptyResponses`（上游 200 但既无正文也无工具调用）与 `tripped`（连续空产出熔断）会作为**插件侧独立证据**写进 notes——不参与裁决，但解释了"为什么这轮看起来 done 却一篇文章没写"。

下发给引擎的关键参数：

| 参数 | 来源 | 说明 |
| --- | --- | --- |
| `action` | 决议结果 | `update` 走组件级增量，`generate` 从零建图；**两者不可互换** |
| `language` | 调用方 | 不传则引擎静默按英文写，插件设置形同虚设 |
| `moduleConcurrency` | 插件设置 | 同层模块并行度，1 = 上游原始串行 |
| `requestLimit` | 插件设置 | 单模块写作请求上限，`>0` 才下发 |
| `emptyStreakLimit` | 插件设置 | 与桥取**同一个值**，否则出现"桥已全部拒绝、引擎仍认为通道健康"的窗口 |
| `historyCompactionKeep` | 插件设置 | 早期整篇文件读替换为占位符，实测占输入 token 的 65.7% |
| `updateOptions` | `DEFAULT_UPDATE_OPTIONS` + 注入 | 显式 `rung:'3'`，防止上游改默认值时增量语义静默漂移 |
| `commitId` | `consumedCommit` | 落进 `metadata.generation_info.commit_id`，即下一轮的 `old_commit` |
| `techdocsDir` | 调用方 | 仓库外目录，绕过落地器的写集封闭与回滚 |

引擎进度直接透出并同步给桥（`bridge.setStage`，桥按阶段选 `reasoningEffort`）。进度帧的构造**不包 try/catch**：`engineProgress` 会校验 stage 必须属于契约枚举，传了契约外阶段名属于必须当场响的编程错误（曾因吞异常导致面板"校对"格永不点亮而测试全绿）。

### 2.5 原始树留档（2.9）：事实来源先留一份

后续每一步都在**同一棵 docs 树**上动手（采集状态会读它、落地器会改写它、裁剪会删它）。因此在质量门之前，把整棵 docs 树拷到仓库外的 `rawTreeRoot/<requestId>/`。引擎自报的 `artifacts.rawTreeDir` 只指向 `module_tree.json` 一个文件，不足以回答"这一轮的差异是引擎给的还是落地时加工的"，两者刻意分成 `artifacts.rawTreeDir` 与 `artifacts.rawTree` 两个字段。

留档失败只记 note，绝不让一次编译失败——它是证据，不是交付物。

### 2.6 语义校对与质量门（2.6 / validate）

先跑一次门只为拿到"哪几篇有失效跨页链接"（门是纯读 docsDir 的，跑两次无副作用）。`deadLinkSources` 同时识别 `dead-link` 与 `article-contract`/`issue=dead-link` 两种形态。只有门报了死链才烧模型预算做校对——校对是修死链的动作，不是每轮例行检查。

校对**修正文而不是放宽判据**：改写后必须重新判门，改不掉就照旧判 partial；校对异常只记 note，门会如实上报死链。细节见 [校对与链接检查](../../../documentation_analysis_and_planning/engine_planning/engine_planning_proofread.md)。

质量门的裁决与 blocker 转换见 [质量门](../../../documentation_analysis_and_planning/engine_planning/engine_planning_quality_gate.md)；本模块只做三件事：把 `report` 用于后续判定、用 `toContractBlockers` 把门的阻塞原因**一律**翻成契约 kind（不论真实实现还是注入实现）、在取消时立刻返回。

### 2.7 受管状态采集（3.5）：与文章同批写、同批回滚

采集点是"gate 之后、apply 之前"：此时引擎已写完 docsDir，而 apply 还没动仓库。采集结果作为落地器的 `extraFiles`，于是图 / 模块树 / metadata / update_record / `state.json` 与文章共享同一份 pre-image——索引或基线失败时一起回滚，提交时进同一个 commit。

三个判定值得单独说明：

- **无变化轮（`idleRound`）不重写受管状态**：判据是"引擎报 `no_change` + 变化集空 + 无跨轮未消费路径"三者同时成立。只要还有一项未消化的账，本轮就必须照常采集——那份状态是下一轮唯一能把它算进变化集的凭据。
- **`stateIncomplete`**：缺图 / 树 / metadata 时，不裁旧状态、不宣称完整交付、终态不得为 done（并推一条 `quality-gate` blocker）。
- **指纹相同不重写**：`state.json` 的 `updatedAt` 每轮都变，照写会让无变化轮也产生一次纯记账提交，因此按 `stateFingerprint` 比对后沿用旧文本。

引擎自报的 `artifacts.stateFiles` 会与实际采集结果交叉核对，不一致即记 note，而不是悄悄当成"已持久化"。

### 2.8 落锁 / TechDocs / 清理（3.6 / 3.8 / 3.7）

- **3.6 落锁**：`ENGINE_LOCK_REL` 作为 `extraFiles` 的一项进入写集，与产物同事务写入并提交；无变化轮与提前返回的分支都不会碰它。
- **3.8 TechDocs**：上游导出是直接写盘，目标目录在仓库外，所以站点内容必须在这里读成写集项（`TECHDOCS_DIR`）。失败只记 note——站点是附加产物。
- **3.7 清理**：四类判据覆盖不同原因的消失页，且**全部走落地器的 `deleteFiles`**（不在此处 `rm`），以便与文章同批删、同批回滚、同批提交：

| 判据 | 触发原因 | 函数 |
| --- | --- | --- |
| 孤儿页 | 模块被删，`source_files` 指向的文件全没了 | `findOrphanPages` |
| 残留页 | 聚类重构让模块改名/合并，页名已对不上当前树 | `findStaleModulePages` |
| 旧模块页 | 源码已被当前模块树接手，页名对不上任何模块 | `findSupersededLegacyPages` |
| 废弃目录页 | `concepts/` 是已下线的横切层产物 | `findDeprecatedConceptPages` |

本轮产物里的页一律进 `keepPages`，不算孤儿。残留页判据读的是**本轮产物**的 `module_tree.json`：`ENOENT` 视为"整仓模式没有树"而跳过（凭名字猜会删掉全部正文），JSON 损坏则必须抛。

### 2.9 落地器（4）与终态合成（5）

```mermaid
flowchart TD
  E["engineOutcome"] --> W{"weakest()"}
  G["gateOutcome"] --> W
  A["applyOutcome"] --> W
  W --> R["finalOutcome"]
  R --> C1{"done 却带 blockers？"}
  C1 -->|是| P1["降级为 partial"]
  C1 -->|否| C2{"partial 却没 blockers？"}
  C2 -->|是| P2["补一条 quality-gate blocker"]
  C2 -->|否| K["保留"]
```

终态合成用固定的强弱序 `RANK = { cancelled: 0, failed: 1, partial: 2, done: 3 }`，只允许取最弱者，绝不允许被后续步骤提升。三条硬规则：

1. **引擎 done 不能替代质量门**：gate 说 partial，终态就是 partial。
2. **落地器说 partial/failed，终态不许是 done**：产物没入库就是没交付。`writtenCount` 只认落地器的实际写入数（0 就是 0），不用引擎自报值兜底——否则整批回滚的一轮在账上仍显示"写入了 N 篇"。
3. **取消是终态，但不得抹掉已发生的事实**：落地器不接 `signal`，走到第 5 段说明落地事务已跑完并给出结论。若 `applyRes.applied === true`，按真实结果收尾，只把"取消来晚了"记进 notes；真正没落地（回滚或失败）时取消才是该报的事实。

基线相关有三个**分开记录**的事实，互不冒充：

| 字段 | 语义 | 来源 |
| --- | --- | --- |
| `baselineEligible` | 质量门许可（这一轮变化都消化完了） | `report.baselineEligible && !stateIncomplete` |
| `baselineAdvanced` | 落地器事实（`cw meta update` 真的成功） | `applyRes.baseline.advanced` |
| `canAdvanceBaseline` | 兼容字段，语义取落地事实 | 同上 |

推进基线的一票否决条件（`advanceBaseline: (stateIncomplete || engineOutcome !== 'done') ? false : null`）覆盖了"引擎 partial + 门 done"这一最危险的组合：门的 `baselineEligible` 只看产物质量，它不知道引擎有一批叶子失败了；若此时基线照常前移，下一轮从新基线算变化集，那批没写完的变化会永久失明。

`incremental-fallback` blocker 只在**产物已经不完整时**才加：产物完整（gate/apply 都 done）时它只进 notes，因为全量重建确实覆盖了当前全部源码、变化是消化掉的；强行降 partial 会让"每轮 full_fallback"的仓库永远绿不了、基线永远不推进，那才是真正的重复消费。

---

## 3. 参数与依赖注入

### 3.1 `runNativeJob(options)` 主要参数

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `repoRoot` | 必填 | 仓库根（绝对路径）；缺失直接抛错 |
| `scope` | `'full'` | `full` / `stale` / `auto` |
| `kind` | `null` | 任务 kind，参与增量语义判定 |
| `requestId` | 时间戳生成 | 协议 requestId |
| `signal` | `null` | 取消信号，仅终止引擎阶段 |
| `timeoutMs` | `DEFAULT_ENGINE_TIMEOUT_MS`（180 分钟） | 单次引擎上限；超时由引擎侧进程树终止兜底 |
| `requireCommittedInput` | `true` | 传给质量门，决定 `uncommitted-input` 是否算 defect |
| `docsDir` | `null` | 引擎产物目录；增量必须给**独立**目录 |
| `language` | `''` | 文章书写语言 |
| `moduleConcurrency` | `1` | 同层模块并行度 |
| `requestLimit` | `0` | 单模块请求上限，`>0` 才下发 |
| `emptyStreakLimit` | `3` | 连续空产出熔断阈值，`0` 关闭 |
| `historyCompactionKeep` | `3` | 保留最近几次整篇文件读，`-1` 关闭 |
| `resume` | `false` | 续跑上一轮产物目录 |
| `rawTreeRoot` | `null` | 原始树留档根（仓库外） |
| `techdocsDir` | `null` | TechDocs 站点目录（仓库外），`null` = 不导出 |
| `onProgress` / `onLog` | `noop` | 进度帧 / 日志事件回调 |

180 分钟默认值的依据是实测：本仓库唯一一次真正跑完的编译分段耗时 articles 66.0min + crosscut 10.0min + review 68.9min + queued 29.2min ≈ 174 分钟。按早期估算的 45 分钟给预算，任何中等规模仓库都会在阶段 3 刚开头被砍掉——那不是编译失败，是预算低于物理耗时。它仍是**上限**而非预期耗时，超时后靠 `client.js` 的 partial 抢救路径把已写出的文章救回来。

### 3.2 依赖注入（`deps`）

全部外部能力均可注入，测试因此能"假 `runEngine` + 真 gate/apply"地覆盖接线与裁决两侧：

| 键 | 默认实现 |
| --- | --- |
| `doctor` | `manifest.doctor` |
| `runEngine` | `client.runEngine` |
| `gate` | `quality-gate.gateNativeOutput` |
| `apply` | `apply-plan.applyNativeOutput` |
| `bridge` | `llm-bridge.startLlmBridge` |
| `probe` | 内建的 doctor 动作探测 |
| `engineFor` / `config` | 引擎启动计划与配置覆盖 |
| `collectChangeSet` | `lib/change-set.js` |
| `stateDir` / `snapshot` / `updateOptions` | 受管状态目录 / 工作区快照 / 增量档位 |
| `chat` / `proofreadPages` / `proofreadMaxPages` | 校对通道与上限 |
| `captureSite` | `techdocs.captureSite` |
| `findOrphanPages` / `findStaleModulePages` / `findSupersededLegacyPages` / `findDeprecatedConceptPages` | `apply-plan.js` 对应函数 |
| `applyDeps` | 落地器注入（`runCw` / `commit` / `jobId`） |

### 3.3 返回值结构

返回值为 `EngineResult` 的严格形态（由 `contract.js` 的 `engineResult` 归一化并校验），附加现场证据：

```mermaid
flowchart LR
  R["runNativeJob 返回值"] --> A["裁决字段<br/>outcome / stage / blockers / error"]
  R --> B["计数<br/>written / failed / kept / removed / unmapped"]
  R --> C["基线三事实<br/>baselineEligible / baselineAdvanced / canAdvanceBaseline"]
  R --> D["现场证据<br/>engine / gate / apply / engineLock / artifacts"]
  R --> E["增量现场<br/>resolution / changeSet / hydrated / updateOutcome"]
  R --> F["notes（人读）"]
```

`settle()` 是唯一出口，所有分支（含取消、环境校验失败等早退）都经过它，因此 `outcome` 必然合法且带上现场证据。注意 `settle` 定义在 `let result` 声明之前：早退分支调用它时 `result` 还在 TDZ，所以 `keptCount` / `removedCount` / `unmappedCount` 只认调用方显式给的值，绝不回读 `result`。

`engineResult` 的硬不变量在此生效并会抛错（那是接线 bug，必须响）：`done` 不许带 blockers、`partial` 必须带 blockers、`failed` 必须有 `error`、`updateOutcome` 必须是登记枚举。

---

## 4. 关键不变量

```mermaid
flowchart TB
  I1["1 锁不一致 / 依赖不闭合 → 直接 failed，不跑引擎"]
  I2["2 引擎 done 不能替代质量门"]
  I3["3 落地器 partial/failed → 终态不许 done"]
  I4["4 failed/cancelled/partial 一律不推进基线"]
  I5["5 取消是终态，但不覆盖已落地的真实结果"]
  I6["6 受管状态不完整 → 不裁旧状态、不推基线、终态不为 done"]
  I7["7 写集封闭：落锁 / 状态 / TechDocs / 删除都走落地器"]
```

第 1 条的理由是"跑出来的产物不可信"，且"先跑再发现环境漂了"会让用户看到一堆无意义的失败文章。第 4 条的推论是：未完整消化的变化必须留到下一轮，已写出的合格文章可以保留，但不能据此把整批变化记为已消费——这正是 `state.json` 的 `unconsumed` 存在的原因。

第 7 条把"写入仓库"这件事全部收敛到落地器：锁、受管状态、TechDocs 站点、孤儿页删除都作为 `extraFiles` / `deleteFiles` 进同一个事务，从而共享 pre-image、回滚与提交。细节见 [落地与计划](../../../documentation_analysis_and_planning/engine_planning/engine_planning_apply.md)。

---

## 5. 端到端时序

```mermaid
sequenceDiagram
  participant IDX as "JobService(index.js)"
  participant NR as "native-run"
  participant MAN as "manifest"
  participant CS as "change-set / native-state"
  participant BR as "llm-bridge"
  participant CLI as "client(runEngine)"
  participant GT as "quality-gate"
  participant AP as "apply-plan"

  IDX->>NR: runNativeJob(repoRoot, scope, deps, onProgress, onLog)
  NR->>MAN: doctor(probe)
  MAN-->>NR: status + diffs
  alt 锁不一致或依赖不闭合
    NR-->>IDX: failed(engine-deps / engine-missing)
  end
  NR->>CS: collectChangeSet + readState + mergeUnconsumed
  CS-->>NR: changeSet + unconsumed
  NR->>CS: isUpdateEligible + hydrateDocsDir
  CS-->>NR: eligible + 水合清单
  NR->>NR: createWorkspaceSnapshot（未提交改动）
  NR->>BR: startLlmBridge(llm, provider, model)
  BR-->>NR: url + placeholderKey + stats/close
  NR->>CLI: runEngine(action=update|generate, payload)
  CLI-->>NR: 进度帧 + result
  NR->>BR: stats() 后 close()
  NR->>GT: gateNativeOutput(docsDir, consumedInputCommit)
  GT-->>NR: report（defects / degradations / baselineEligible）
  NR->>NR: proofread 死链源页 → 重新判门
  NR->>NR: captureDocsDir + stateFileItem + 落锁 + TechDocs 读回
  NR->>AP: applyNativeOutput(report, extraFiles, deleteFiles, pruneRoots)
  AP-->>NR: applied / rolledBack / baseline / commit
  NR-->>IDX: settle(最弱终态 + 现场证据)
```

---

## 6. 与配置的关系

本模块的行为受插件配置项驱动，键名与默认值定义在 `cordis.patch.yml` 与 `index.js` 的 Config schema 中（本页只列与本模块直接相关的项，完整说明见 [构建与配置](../../build_and_config.md)）：

| 配置键 | 影响 |
| --- | --- |
| `nativeEngineTimeoutMs` | `timeoutMs`（默认 180 分钟） |
| `moduleConcurrency` | 同层模块并行度，`0` 跟随 `maxConcurrency` |
| `requestLimit` | 单模块写作请求上限 |
| `emptyStreakLimit` / `historyCompactionKeep` | 熔断阈值与历史压缩保留次数 |
| `articleLanguage` | `language` 参数，缺省则引擎按英文写 |
| `techdocs` | 是否导出站点到 `.codewiki/_techdocs/` |
| `autoCommit` | 由落地器的 `commit` 注入实现决定 |
| `nativeEnginePython` / `nativeEngineEntry` | 引擎解释器与入口（`DEFAULT_ENGINE_ENTRY` 为默认） |

引擎环境本身由 `tools/fsoft-engine/setup-env.sh` 准备（venv + 闭合依赖 + 上游源码锁），本模块只做**只读诊断**：不装依赖、不修环境、不联网。

---

## 7. 常见失败与排障

| 终态 / blocker | 现场证据 | 排查方向 |
| --- | --- | --- |
| `failed` + `engine-missing` | `engineLock.status = probe-failed` | 解释器路径、venv 是否可用、入口脚本是否被删 |
| `failed` + `engine-deps` | `engineLock.diffs` | `pip check` 未闭合或版本漂移；按提示删 `.codewiki/engine-lock.json` 后重跑 |
| `failed` + `engine-model` | stage=`cluster` | 模型通道无法建立：provider/model 配置、桥绑定失败 |
| `failed` + `engine-crashed` | `notes` 含 stderr 摘要 | 引擎异常退出；看 `notes` 与任务日志 |
| `failed` + `engine-output`（stage=`graph`） | `notes` | `module_tree.json` 损坏（不是合法 JSON） |
| `partial` + `quality-gate` | `gate.defects` / `gate.degradations` | 缺页、空正文、死链、契约不合规 |
| `partial` + `incremental-fallback` | `incremental.fallbackReason` | 增量不可用却仍按全量交付；缺图/缺树/版本不符/无基线 |
| `partial` + `[native-state]` | `gate.stateMissing` | 受管状态不完整，下一轮无法增量 |
| `cancelled` | `apply.rolledBack` | 落地事务未完成；已落地的轮次不会报 cancelled |

`notes` 是按时间顺序累积的人读证据链，包含：增量决议依据、水合与清退清单、快照成立与否、原始树留档、校对改写与失败、未提交改动的消费、状态采集交叉核对、模型通道空产出与熔断、孤儿/残留/旧模块页清理。排查时**先看 `notes` 再看 `outcome`**——终态只有四个值，而 `notes` 记录了为什么。

---

## 8. 相关页面

- 父模块与同级：[引擎执行](../engine_runtime_execution.md)、[引擎客户端与进程树](engine_runtime_execution_client.md)、[产物输出与映射](engine_runtime_execution_output.md)
- 上游/下游依赖：[引擎运行时状态](../engine_runtime_state.md)、[模型桥](../../engine_llm_bridges.md)、[Python 运行时](../../engine_python_runtime.md)
- 裁决的消费方：[插件入口](../../../user_interface_and_job_orchestration/plugin_entry.md)、[任务管理](../../../user_interface_and_job_orchestration/job_management.md)、[侧边栏界面](../../../user_interface_and_job_orchestration/client_ui.md)
- 裁决链上的其它环节：[质量门](../../../documentation_analysis_and_planning/engine_planning/engine_planning_quality_gate.md)、[落地与计划](../../../documentation_analysis_and_planning/engine_planning/engine_planning_apply.md)、[校对与链接检查](../../../documentation_analysis_and_planning/engine_planning/engine_planning_proofread.md)、[契约与映射](../../../documentation_analysis_and_planning/engine_planning/engine_planning_contract.md)、[变化集采集](../../../documentation_analysis_and_planning/change_tracking.md)
