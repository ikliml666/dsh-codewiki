---
title: engine_planning：原生产物的裁决、校对与落地
type: module
source_files:
  - lib/engine/apply-plan.js
  - lib/engine/contract.js
  - lib/engine/mapping.js
  - lib/engine/proofread.js
  - lib/engine/quality-gate.js
  - lib/engine/techdocs.js
  - lib/engine/wiki-links.js
tags: []
generated_by: fsoft-native
fsoft_page: documentation_analysis_and_planning/engine_planning.md
---
# engine_planning：原生产物的裁决、校对与落地

## 1. 模块定位与目的

`engine_planning` 是 CodeWiki 编译器在拿到上游 FSoft 原生引擎（Python）产出的 `docs` 树之后、
把产物**真正写进仓库**之前的全部决策与执行层。它回答四个问题：

1. **这次产出到底成功了没有？** —— 用版本化的跨进程契约（`contract.js`）把「引擎说了什么」
   固定成可校验的数据结构，禁止消费方各自猜测成功与否。
2. **这批产物能不能被 wiki 采用？** —— 用采用门（`quality-gate.js`）把「产物自洽」「目标格式
   契约」「基线可推进性」三件事合成一个可机读裁决，并把问题分成
   `defect` / `degradation` / `stale` 三类，让运维知道该修哪里。
3. **跨页链接错了怎么办？** —— 用校对层（`proofread.js`）把指向不存在页面的链接当场改掉或降级
   成纯文字；判据本身不放宽，改完仍要重新过门。
4. **写进去这件事真的成立了吗？** —— 用落地器（`apply-plan.js`）执行
   `写盘 → cw index → 基线 → 自动提交`，任何一步失败按硬不变量回滚或如实上报。

模块的历史动机在源码里被反复引用：0.14.0 的缺陷类型是「1 篇成功 + 19 篇失败也报 done」。
本模块的全部设计都是在消灭这一类**假绿**（把未完成说成完成、把失败改写成成功）。

> 本页只做总览。各子模块的判据细节见 `engine_planning/` 目录下的子页；
> 引擎进程与运行时见 [engine_runtime](engine-runtime.md)；
> 文章契约与修复器见 [article_processing](article-processing.md)；
> 变化集与 git 路径见 change_tracking。

## 2. 在整条编译流水线中的位置

```mermaid
flowchart LR
    ENV["环境自检 doctor<br/>engine_runtime"] --> GRAPH["依赖图与聚类<br/>engine_python_runtime"]
    GRAPH --> WRITE["文章写作 articles<br/>engine_python_runtime"]
    WRITE --> DOCS["引擎产物 docs 树<br/>overview.md + 模块页 + json"]
    DOCS --> PROOF["校对 proofread<br/>修死链"]
    PROOF --> GATE["采用门 quality-gate<br/>defect / degradation / stale"]
    GATE -->|"writable"| APPLY["落地器 apply-plan<br/>write → index → baseline → commit"]
    GATE -->|"failed"| STOP["不落盘<br/>如实报 failed"]
    APPLY --> WIKI[".codewiki/ + CodeWiki.md"]
    CONTRACT["契约 contract.js<br/>EngineResult / 进度 / 错误码"] -.-> GATE
    CONTRACT -.-> APPLY
    MAPPING["映射 mapping.js<br/>FSoft 页 → wiki 写集"] -.-> GATE
    LINKS["链接规则 wiki-links.js"] -.-> PROOF
    LINKS -.-> GATE
    TECH["站点回读 techdocs.js"] -.-> APPLY
```

流水线上的阶段名由契约固定（`ENGINE_STAGES`）：
`env → graph → cluster → articles → proofread → validate → index → baseline → commit`。
本模块覆盖其中 `proofread`（校对）、`validate`（质量门）、`index` / `baseline` / `commit`
（落地器的后三步）以及 `env` 结果的契约化表达。

## 3. 架构总览

```mermaid
flowchart TB
    subgraph PURE["纯函数层（不碰磁盘/进程）"]
        CONTRACT["contract.js<br/>engineResult / engineProgress / engineError<br/>validateEngineResult / normalizeBlocker"]
        MAPPING["mapping.js<br/>mapFsoftOutput / moduleDocRelPath<br/>findMissingModuleDocs / staleDocPages"]
        LINKS["wiki-links.js<br/>scanPageLinks / isExternalTarget"]
    end
    subgraph JUDGE["裁决层（只读 + 判定）"]
        GATE["quality-gate.js<br/>gateNativeOutput / assessBaseline<br/>toContractBlockers / toQualityIssues"]
        PROOF["proofread.js<br/>proofreadPages / missingLinksOf<br/>buildProofreadPrompt / parseProofreadReply"]
    end
    subgraph EXEC["执行层（唯一写盘通道）"]
        APPLY["apply-plan.js<br/>applyNativeOutput<br/>commitWikiArtifacts / verifyCommitScope"]
        TECH["techdocs.js<br/>captureSite"]
    end
    OUTPUT["output.js<br/>validateOutput<br/>buildWritePlan"] --> GATE
    CONTRACT --> GATE
    MAPPING --> OUTPUT
    MAPPING --> GATE
    MAPPING --> APPLY
    LINKS --> GATE
    LINKS --> PROOF
    GATE -->|"GateReport"| APPLY
    TECH -->|"extraFiles"| APPLY
    APPLY -->|"ApplyResult"| TERM["终态判定与面板<br/>user_interface_and_job_orchestration"]
```

三层划分的意图很明确：

| 层 | 文件 | 是否写盘 | 失败后果 |
| --- | --- | --- | --- |
| 纯函数层 | `contract.js`、`mapping.js`、`wiki-links.js` | 否 | 抛错（契约破坏必须响） |
| 裁决层 | `quality-gate.js`、`proofread.js` | 校对层会改 `docsDir` 里的页（仓库外临时产物），门不写盘 | 产出 `partial` 裁决，不落盘 |
| 执行层 | `apply-plan.js`、`techdocs.js` | 是，唯一写盘通道 | 按不变量回滚或报 `commit-failed` |

## 4. 子模块一览

### 4.1 [engine_planning_contract](engine-planning-contract.md)：契约与产物映射

固定跨进程的数据形状与语义不变量：`done` 不许带 blockers、`partial` 必须带 blockers、
`failed` 必须带 error；阶段枚举是契约而非实现细节（漏登记一个阶段名会让面板格子永远不亮）。
同组还包含 `mapping.js` 的产物映射：把 FSoft 的 `docs` 树翻成 cw 的写集描述，硬规则是
**不臆造 `source_files`、不静默丢弃、不覆盖同名页、不改技术内容**。

关键导出：`ENGINE_CONTRACT_VERSION`、`ENGINE_STAGES`、`BLOCKER_KINDS`、`ENGINE_ERROR_CODES`、
`UPDATE_OUTCOMES`、`engineResult`、`engineProgress`、`engineError`、`validateEngineResult`、
`normalizeBlocker`、`mapFsoftOutput`、`findMissingModuleDocs`。

### 4.2 [engine_planning_quality_gate](engine-planning-quality-gate.md)：采用门

把「这批产物能不能入库」判成一个 `GateReport`：复用 `output.js` 的自洽性检查，再渲染成真正的
wiki 文章过 `article-contract`，最后判定基线可推进性（产物对应的 commit 必须是已提交 HEAD、
`_meta.yaml` 的基线必须已入库）。三类问题分流到 `defects` / `degradations` / `stale`，
**只有三类皆空才是 `done`**。

关键导出：`gateNativeOutput`、`assessBaseline`、`readCommittedBaseline`、
`uncommittedSourceChanges`、`renderArticle`、`rewritePageLinks`、`yamlScalar`、
`toContractBlockers`、`toQualityIssues`。

### 4.3 [engine_planning_proofread](engine-planning-proofread.md)：校对与链接判据

模型写作时会照着旧版聚类的记忆编造页面名，质量门如实判死链，于是这些仓库每轮都停在
`partial`。校对层只处理「跨页链接目标不存在」这一类可只看本页就修对的问题：改成真实页名，
或把链接降级成纯文字；改不掉就照旧判 `partial`，绝不在终态里豁免。

同组包含 `wiki-links.js`：一份扫描规则，被门、校对、文章契约三处共用，避免「门判它是死链、
改写器却认不出这条链接」的分叉。

### 4.4 [engine_planning_apply](engine-planning-apply.md)：落地器与站点回读

落地器把 `GateReport` 变成仓库里的文件，三条硬不变量是本模块唯一的验收标准：

1. **写集封闭**：只允许写 `.codewiki/` 之下与仓库根 `CodeWiki.md`；绝对路径、盘符、`..` 上跳、
   白名单外路径**整批拒写**（不是跳过该条）。
2. **索引/基线失败即回滚**：`cw index` 或 `cw meta update` 失败时磁盘必须回到应用前（文章、
   `_index.md`、`_meta.yaml` 全部按 pre-image 恢复）。
3. **提交失败不回滚**：文章本身是好的，只记 `commit-failed` 并如实返回。

同组包含 `techdocs.js` 的 `captureSite`：把仓库外的 mkdocs 站点读成写集项，交给
`applyNativeOutput` 的 `extraFiles`，与文章共用一次回滚、一个提交。

## 5. 关键数据流：从裁决到入库

```mermaid
sequenceDiagram
    participant O as "output.js<br/>validateOutput"
    participant G as "quality-gate.js"
    participant P as "proofread.js"
    participant A as "apply-plan.js"
    participant CW as "cw CLI"
    participant GIT as "git"
    O->>G: collected + mapped（页清单/映射/unmapped）
    G->>G: renderArticle + inspectArticle 逐篇判
    G->>G: assessBaseline（HEAD 与已提交基线）
    G-->>P: defects 里的 dead-link 源页
    P->>P: missingLinksOf + 模型改写正文
    P-->>G: 改好的页（需重新过门）
    G-->>A: GateReport（writable / outcome / rendered）
    A->>A: checkWriteTargets（写集白名单）
    A->>A: capturePre（文章 + _index.md + _meta.yaml + 裁剪/删除集）
    A->>A: writeAll（内容等价则跳过重写）
    A->>CW: cw init（缺 _meta.yaml 时）
    A->>CW: cw index
    A->>A: findArticlesMissingFromIndex（退出码 0 也要真收录）
    A->>CW: cw meta update（仅 normal 轮且 gate 判可推进）
    A->>GIT: commitWikiArtifacts（只 add wiki 两路径）
    A->>GIT: verifyCommitScope（反查实际提交内容）
    A-->>A: ApplyResult（outcome / written / rolledBack / blockers）
```

## 6. 与其它模块的边界

| 相邻模块 | 边界 |
| --- | --- |
| [engine_runtime](engine-runtime.md) | 负责起进程、抓产物、留工作区快照；本模块只消费它交回的 `docs` 树与 `docsDir`。落地器默认的 `runCw`/`commit` 可被运行时注入（生产由 `index.js` 注入自己的 `runCw` 与 `autoCommitWiki`）。 |
| engine_python_runtime | 引擎侧（Python）负责聚类、写作、`organize_docs` 的链接重写；本模块**不改技术内容**，只搬路径与类型。 |
| [engine_validation_and_diagnostics](engine-validation-and-diagnostics.md) | 探针与夹具用于验证引擎侧行为；本模块的门与校对是运行期判据，两者不重叠。 |
| [article_processing](article-processing.md) | 提供 `inspectArticle`（文章契约）、`repairArticle`（存量坏页修复）、`repairFences`（围栏修复）。质量门与落地器的存量体检共用同一套口径，避免「门说 defects=0、存量体检说这篇坏了」同时出现在一个终态里。 |
| change_tracking | 提供 `toPosix` / `withQuotepathOff` / `decodeGitPaths`。中文页名在默认 `core.quotepath` 下会被输出成八进制转义，落地器的提交范围校验必须依赖这套解码。 |
| [user_interface_and_job_orchestration](user-interface-and-job-orchestration.md) | 消费 `EngineResult` / `EngineProgress` 渲染步骤条与终态；`BLOCKER_KINDS` 是面板文案与终态判定的共用词表。 |

## 7. 设计原则速查

- **可注入不等于可以什么都不做**：落地器的 `runCw`/`commit` 可被注入，但默认必须自带同语义的
  内置提交器，否则「产物只落盘不入库、报告仍是 done」。
- **判据同源**：写集与删除集共用 `checkTargetPath`；门、校对、契约共用 `scanPageLinks`；
  质量门与存量体检共用 `NATIVE_ARTICLE_OPTS`。同形复制最危险的后果不是重复，而是**不对称**。
- **不洗白 partial**：`writable=true` 但裁决是 `partial` 时照写，但落地器会补一条 `gate-partial`，
  终态继续报 `partial`、基线不推进。
- **无变化不等于库是干净的**：`noChanges` 短路有例外——待规范化的落地页要重写、残留页要删，
  否则死链只存在于库里、下一轮又被短路回去。
- **拒绝必须可见**：非法裁剪根、未登记的问题类别、未登记的 blocker kind 一律抛错或进终态，
  不允许静默 `continue`。