---
title: 引擎控制子模块总览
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
# 引擎控制子模块总览

`engine` 子模块是 CodeWiki 生成流水线中紧跟“可信执行”环节的控制层：向上为宿主编排提供可机读的变更证据、引擎执行结果、文章治理判据与落地结果，向下把跨进程通信、工作区变化、存量文章质量问题以及写盘/索引/基线/提交的不确定性收敛为可验证的边界。其核心目标是避免“采不全却当作没有变化”“引擎已死却当作仍在写作”“文章格式坏了却继续入库”“索引或基线失败后留下脏库”等静默错误。

本模块包含四个核心文档对应的职责：

| 组件文档 | 核心职责 | 在流水线中的位置 |
| --- | --- | --- |
| [engine_change_tracking](engine-change-tracking.md) | 通过只读 `git` 采集 `committed`、`staged`、`unstaged`、`untracked` 四路变化，生成 `ChangeSet`；采集不可信时显式返回 `ok=false` 或 `fallback='full'`，绝不把失败伪装成工作区干净 | 变更感知与增量决议输入 |
| [engine_protocol_client](engine-protocol-client.md) | 作为 Node 与 Python 引擎之间的 JSON-lines 协议客户端，处理进度、结果、错误、超时、静默判断、取消与进程树清理，并将结果归一为 `EngineResult` | 跨语言执行边界 |
| [engine_article_governance](engine-article-governance.md) | 提供文章契约检查、存量文章修复与删除判定、编译 Wiki 存在性检测；质量门与落地器共用同一套判定标准 | 入库前质量治理 |
| [engine_apply_plan](engine-apply-plan.md) | 将质量门裁决转成真实写盘、索引、基线推进与自动提交事务，包含写集封闭、pre-image 快照、回滚、存量坏页发现与清理 | 最终落地阶段 |

## 架构总览

```mermaid
flowchart TB
  subgraph HOST["宿主与编排层"]
    H["index.js / native-run.js"]
  end

  subgraph MOD["engine 子模块"]
    CS["engine_change_tracking<br/>collectChangeSet / ChangeSet"]
    PC["engine_protocol_client<br/>runEngine / createProtocolReader"]
    AG["engine_article_governance<br/>inspectArticle / repairArticle / hasCompiledWiki"]
    AP["engine_apply_plan<br/>applyNativeOutput"]
  end

  subgraph NEIGHBOR["相邻流水线组件与外部依赖"]
    QG["quality-gate.js"]
    PY["Python 引擎 entry.py"]
    GIT["git CLI"]
    CW["cw CLI"]
    DISC["仓库 .codewiki/ 与 CodeWiki.md"]
  end

  H -->|"增量决议"| CS
  CS -->|"ChangeSet"| H
  CS -->|"只读 git 查询"| GIT
  H -->|"执行请求"| PC
  PC <-->|"stdin 请求 / stdout JSON-lines"| PY
  H -->|"产物与执行结果"| QG
  QG -->|"契约检查与围栏修复"| AG
  QG -->|"report"| AP
  AP -->|"存量体检与先修再删"| AG
  AP -->|"原子写盘与删除"| DISC
  AP -->|"cw index / cw meta update"| CW
  AP -->|"自动提交与范围校验"| GIT
  AG -->|"hasCompiledWiki"| DISC
```

核心依赖与协作关系如下：

- `engine_change_tracking` 只做只读查询，并把 `.codewiki` 与根目录 `CodeWiki.md` 从源码变化中剔除，避免引擎每次产出都被误判为新源码变化。其 `fallback='full'` 是必须遵守的降级信号，调用方不能将空变更集解释为“没有变化”。
- `engine_protocol_client` 位于 Node 与 Python 引擎之间，遵守“无 `result` 即协议失败”“取消是终态”“重复 `result` 先到先赢”等协议不变量；超时、静默判断和 `AbortSignal` 最终都会归并为可机读的失败结果或部分结果。
- `engine_article_governance` 为质量门的渲染页检查与落地器的存量体检提供同一套文章契约判据；其修复策略是“先修再删”，只有正文混入模型提示或思考原文时才判定删除。
- `engine_apply_plan` 只接受质量门给出的可写报告，并在一个事务中完成写集校验、写盘或裁剪、`cw index`、`_index.md` 链接规范化、索引缺页检查、`cw meta update` 与自动提交。索引或基线失败必须整体回滚；提交失败不回滚已有价值文章，但也绝不允许报告 `done`。

## 端到端数据流

```mermaid
sequenceDiagram
  participant H as 宿主编排
  participant CS as engine_change_tracking
  participant G as git CLI
  participant PC as engine_protocol_client
  participant PY as Python 引擎
  participant Q as quality-gate.js
  participant AG as engine_article_governance
  participant AP as engine_apply_plan
  participant FS as 仓库与 cw

  H->>CS: collectChangeSet(cwd, baseCommit)
  CS->>G: 采集四路变化
  G-->>CS: 路径清单
  CS-->>H: ChangeSet(ok, state, fallback, sourceChanges)
  H->>PC: runEngine(action, payload)
  PC->>PY: 写入单行 JSON 请求
  PY-->>PC: hello / progress / result
  PC-->>H: EngineResult
  H->>Q: gateNativeOutput(...)
  Q->>AG: inspectArticle 与 repairFences
  AG-->>Q: issues 与修复结果
  Q-->>H: rendered / defects / writable
  H->>AP: applyNativeOutput(report, extraFiles)
  AP->>AG: auditExistingArticles 与 healExistingArticles
  AG-->>AP: repairs 与 drops
  AP->>FS: 写盘 / cw index / cw meta update / git commit
  FS-->>AP: 成功或失败
  AP-->>H: ApplyResult(blockers, rolledBack, committed)
```

## 关键设计原则

1. **证据优先于乐观假设**：变更采集失败、基线不可达或引擎无结果都必须是显式失败或降级，不能被包装成成功。
2. **治理判据统一**：新渲染页与存量页共用文章契约；格式损坏可修复，正文泄漏才删除。
3. **事务性落地**：写集、删除集、裁剪根与元数据共用白名单、pre-image 与回滚机制；写盘、索引或基线任一失败都恢复到应用前状态。
4. **终态真实**：存在未提交、协议违规、索引缺页或基线推进失败时，不得报告完整的 `done`。

## 核心组件文档

- [engine_change_tracking](engine-change-tracking.md)：变更四路采集、路径归一、降级矩阵与增量决议协作。
- [engine_protocol_client](engine-protocol-client.md)：Node 与 Python 引擎协议、`createProtocolReader`、`runEngine` 生命周期与终态裁决。
- [engine_article_governance](engine-article-governance.md)：文章契约、`inspectArticle`、`repairArticle`、`repairFences` 与 `hasCompiledWiki`。
- [engine_apply_plan](engine-apply-plan.md)：`applyNativeOutput` 事务主流程、写集封闭、存量发现器、回滚与提交校验。