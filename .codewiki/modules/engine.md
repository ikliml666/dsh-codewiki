---
title: engine：原生编译流水线的核心引擎层
type: module
source_files:
  - lib/article-contract.js
  - lib/article-repair.js
  - lib/change-set.js
  - lib/compiled-wiki.js
  - lib/engine/apply-plan.js
  - lib/engine/client.js
tags: []
generated_by: fsoft-native
fsoft_page: CodeWiki_Generation_Engine_Pipeline/engine.md
---
# engine：原生编译流水线的核心引擎层

`engine` 模块是 CodeWiki 原生编译流水线（`@ikliml666/dsh-codewiki`，ESM，Node `>=24.9.0`）中承上启下的**引擎层**。它不负责 UI 与命令调度，而是把「源码到底变了什么」「Python 引擎算出了什么」「产物是否够格入库」「入库如何原子成立」这四件事分别做成四个可独立测试、可依赖注入的组件，并以机读契约相连，使任何失败都能被如实陈述，而不是被伪装成「成功」。

## 一、模块定位与设计原则

`engine` 模块处于编译编排器（`native-run.js`）与外部世界（git、Python 引擎、`cw` 二进制、仓库文件系统）之间，向下承担四层职责：

| 层次 | 关注的问题 | 失败时的正确姿势 |
| --- | --- | --- |
| 变更感知 | 未提交、未跟踪的改动是否会遗漏 | 采集不全必须返回 `fallback='full'`，绝不把失败当成空变更 |
| 跨语言协议 | 引擎子进程的卡死、崩溃、协议破坏如何判定 | 全部转成可机读的 `EngineResult`，不抛模糊异常 |
| 文章治理 | 一篇 Markdown 是否合法、存量坏页是留、修还是删 | 先修再删，只有模型输出泄漏才判删 |
| 原子落地 | 写盘、索引、基线、提交四道关口如何保持一致 | 写集封闭、索引或基线失败即回滚、提交失败绝不回滚 |

四条原则共同构成一条硬线：**「裁决说可以入库」与「入库真的成立」必须分开记账**。落地结果只有在 `problems` 为空且提交成立（或无变化）时才允许报 `done`，否则一律 `partial` 并附契约化的 `blockers`。

## 二、架构总览

```mermaid
flowchart TB
  subgraph UP["上游与外部输入"]
    GIT["git CLI<br/>目标仓库工作区"]
    CFG["cordis.patch.yml<br/>nativeEnginePython / nativeEngineTimeoutMs"]
    HOST["native-run.js<br/>编译编排与增量决议"]
  end

  subgraph ENG["engine 模块"]
    CT["engine_change_tracking<br/>lib/change-set.js"]
    PC["engine_protocol_client<br/>lib/engine/client.js"]
    AG["engine_article_governance<br/>article-contract.js / article-repair.js / compiled-wiki.js"]
    AP["engine_apply_plan<br/>lib/engine/apply-plan.js"]
  end

  subgraph EXT["外部进程与裁决"]
    PY["Python 原生引擎<br/>entry.py + FSoft"]
    QG["quality-gate.js<br/>质量门裁决"]
    CWC["cw CLI 与 git CLI"]
    FS[".codewiki/ 与 CodeWiki.md"]
  end

  GIT -->|"四路变更查询"| CT
  HOST -->|"collectChangeSet"| CT
  CT -->|"ChangeSet（ok / state / fallback）"| HOST
  CFG -.->|"解释器、入口、超时"| PC
  HOST -->|"runEngine"| PC
  PC -->|"stdin 单行 JSON 请求"| PY
  PY -->|"stdout JSON-lines 帧"| PC
  PC -->|"EngineResult 契约"| HOST
  HOST -->|"rendered 产物与基线"| QG
  QG -->|"inspectArticle / repairFences"| AG
  QG -->|"report 裁决"| AP
  AP -->|"auditExistingArticles / repairArticle"| AG
  AP -->|"写盘、索引、基线、提交"| CWC
  CWC --> FS
```

四个子模块互相不耦合：变更采集只读 git；协议客户端只管一条进程管道；治理层是纯函数（只有 `compiled-wiki.js` 读盘）；落地器通过 `deps` 注入 `runCw`、`commit`、`normalizeIndexLinks`、`verifyCommit`，因此绝不 `import index.js`，单测不必启动整个宿主服务。

## 三、核心组件

| 子模块 | 核心文件 | 职责 | 关键不变量 |
| --- | --- | --- | --- |
| [engine_change_tracking](engine-change-tracking.md) | `lib/change-set.js` | 把 `committed`、`staged`、`unstaged`、`untracked` 四路变更收成规范化 `ChangeSet`，并用 `state` + `fallback` 显式举证降级 | 四路完备、`-M` 改名保真、路径安全归一、wiki 产物与源码分离 |
| [engine_protocol_client](engine-protocol-client.md) | `lib/engine/client.js` | 启动受管子进程，写一行 JSON 请求、读 JSON-lines 帧，归一为 `EngineResult` / `EngineProgress` / `EngineError` | 无 `result` 即协议破坏、`requestId` 唯一关联、取消是终态、重复结果先到先赢 |
| [engine_article_governance](engine-article-governance.md) | `lib/article-contract.js`、`lib/article-repair.js`、`lib/compiled-wiki.js` | 文章契约闸门（`inspectArticle`）、存量修复（`repairArticle` / `repairFences`）、已编译 Wiki 存在性判定 | 渲染页与存量页共用同一口径；`error` 拒写、`warning` 降级并阻止基线前移 |
| [engine_apply_plan](engine-apply-plan.md) | `lib/engine/apply-plan.js` | 落地事务主入口：轮次判定 → 写集校验 → 写盘/裁剪/删除 → `cw index` → 基线 → 自动提交 | 写集封闭、索引或基线失败即回滚、提交失败不回滚、未提交不许报 `done` |

## 四、一次编译的组件协作时序

```mermaid
sequenceDiagram
  participant NR as native-run.js
  participant CS as change-set.js
  participant CL as client.js
  participant PY as Python 引擎
  participant QG as quality-gate.js
  participant AP as apply-plan.js
  participant RC as .codewiki 与 git/cw

  NR->>CS: collectChangeSet(cwd, baseCommit)
  CS-->>NR: ChangeSet(ok, state, fallback, 四路明细)
  NR->>CL: runEngine(action=generate/update, payload)
  CL->>PY: stdin 单行 JSON 请求
  PY-->>CL: hello / progress / result JSON-lines
  CL-->>NR: EngineResult(contractVersion, protocolViolations)
  NR->>QG: gateNativeOutput(rendered, baseline)
  QG->>QG: repairFences + inspectArticle(NATIVE_ARTICLE_OPTS)
  QG-->>AP: report(writable, outcome, rendered)
  AP->>AP: auditExistingArticles / healExistingArticles
  AP->>RC: 写盘 + cw index + meta update + git 提交
  AP-->>NR: ApplyResult(done / partial, blockers)
```

其中变更采集还会向编排器提供 `missing-base` 仍 `ok:true` 的四路明细，用于合成工作区快照；落地器则会把「交付」与「提交成立」分别记录，任何一步失败都通过 `toApplyBlockers` 映射到统一契约词表。

## 五、跨模块边界

- **上游编排**：`native-run.js` 负责增量决议、受管状态水合与工作区快照合成，`engine` 模块只提供证据与执行原语，不替它做决策。
- **质量门**：`lib/engine/quality-gate.js` 调用治理层的 `inspectArticle` / `repairFences` 生成 `report`，落地器只消费 `report`，不重复判定产物质量。
- **契约词表**：`lib/engine/contract.js` 定义 `BLOCKER_KINDS`、`EngineResult` 等跨进程、跨阶段词汇，落地器对未登记类别直接抛错，防止契约漂移。
- **宿主注入**：生产环境由 `index.js` 注入 `runCw`、`autoCommitWiki`、`jobId`；测试注入桩即可覆盖回滚与提交失败路径。

## 六、延伸阅读

- 落地事务与存量清理决策：[engine_apply_plan](engine-apply-plan.md)
- 文章契约、修复与已编译判定：[engine_article_governance](engine-article-governance.md)
- 四路变更采集与降级矩阵：[engine_change_tracking](engine-change-tracking.md)
- 进程生命周期、静默判死与协议不变量：[engine_protocol_client](engine-protocol-client.md)
- 相邻模块（`native-run.js`、`quality-gate.js`、`contract.js`、宿主 `index.js`）的说明见同级模块页面 `engine_2`、`engine_3`、`engine_4`、`engine_5` 与宿主集成页面。