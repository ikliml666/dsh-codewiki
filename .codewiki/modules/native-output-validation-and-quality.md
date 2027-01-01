---
title: 原生产物校验与质量保障（native_output_validation_and_quality）
type: module
source_files:
  - lib/engine/apply-plan.js
  - lib/engine/contract.js
  - lib/engine/output.js
  - lib/engine/proofread.js
  - lib/engine/quality-gate.js
  - lib/engine/wiki-links.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_production_workflow/Engine_orchestration_and_quality_control/native_output_validation_and_quality.md
---
# 原生产物校验与质量保障（native_output_validation_and_quality）

## 用途

`native_output_validation_and_quality` 负责 FSoft 原生引擎输出的可信消费链：把跨进程结果契约、产物自洽校验、采用质量门、页面校对与链接完整性、原子落地与清理串成一条可机读链路。

它位于引擎交回 `docsDir` 之后、`.codewiki/` 与根 `CodeWiki.md` 入库之前，并延伸到落地事务与终态判定。核心目标是区分「引擎宣称成功」「产物可被采用」「真正落盘并入库成立」三件事，避免 `1 篇成功 + 19 篇失败` 仍上报 `done`。

关键不变量包括：

- 只有 `defect`、`degradation`、`stale` 三类问题均为空才判 `done`；`partial` 必须带 blockers，`failed` 必须有 `error`。
- 写集封闭：只允许写 `.codewiki/` 与根 `CodeWiki.md`；绝对路径、盘符、`..` 上跳与白名单外路径整批拒写。
- 索引或基线失败即回滚；提交失败不回滚，且未提交不得上报 `done`。
- 校对只修正文死链，不放宽质量门；改写后必须重跑 `gateNativeOutput`。

## 架构

下图展示从引擎结果到仓库落地的总体链路：

```mermaid
flowchart TD
  A["Python 原生引擎<br/>docs 目录与 result 帧"] --> B["client.js runEngine<br/>协议读取与进程管理"]
  B --> C["contract.js<br/>engineResult / engineProgress / engineError"]
  C --> D["validateEngineResult<br/>反序列化边界校验"]
  D --> E["output.js<br/>collectOutput / buildWritePlan / validateOutput"]
  E --> F1["quality-gate.js<br/>首轮 gateNativeOutput"]
  F1 -->|"首轮死链源页"| G["proofread.js<br/>deadLinkSources / proofreadPages"]
  G --> J["chat 单轮文本生成"]
  J --> G
  G -->|"改写后重跑"| F2["quality-gate.js<br/>二次 gateNativeOutput"]
  F1 -->|"无需校对或失败"| H["apply-plan.js<br/>applyNativeOutput"]
  F2 -->|"最终 GateReport"| H
  H --> I[".codewiki/ 与根 CodeWiki.md"]
  E -.->|"统一链接扫描"| L["wiki-links.js<br/>scanPageLinks / isExternalTarget"]
  F1 -.->|"统一链接扫描"| L
  F2 -.->|"统一链接扫描"| L
  G -.->|"统一链接扫描"| L
  H -.->|"落地 blocker 映射"| C
  H -.->|"终态与持久化"| U["update-record / JobService"]
```

校对与落地的时序如下：

```mermaid
sequenceDiagram
  participant R as native-run.js 编排
  participant G as quality-gate.js 质量门
  participant P as proofread.js 校对
  participant C as chat 单轮模型通道
  participant A as apply-plan.js 落地

  R->>G: gateNativeOutput(docsDir, repoRoot, componentFiles)
  G-->>R: GateReport(defects, outcome, writable, rendered)
  R->>P: deadLinkSources(report.defects ?? report.problems)
  P-->>R: 死链源页列表
  alt 有死链源页且未取消
    R->>P: proofreadPages(docsDir, sources, chat, maxPages, signal)
    P->>C: buildProofreadPrompt
    C-->>P: PAGE 段或 NO_CHANGE
    P-->>R: checked, changed, failed, notes
    alt proof.changed 非空
      R->>G: 二次 gateNativeOutput
      G-->>R: 更新后的 GateReport
    end
  end
  R->>A: applyNativeOutput(report)
  A-->>R: applied, outcome, baselineAdvanced, commit
```

## 核心组件文档

| 核心组件 | 关键文件 | 职责 | 文档 |
| --- | --- | --- | --- |
| 原生产物落地与清理 | `lib/engine/output.js`、`lib/engine/apply-plan.js` | 产物读取、写集计划、自洽校验；原子落地与回滚；清理与存量自愈 | [native_output_application_and_cleanup.md](native-output-application-and-cleanup.md) |
| 引擎结果契约与质量闸门 | `lib/engine/contract.js`、`lib/engine/quality-gate.js` | 跨进程结果契约与终态不变量；采用裁决、`GateReport`、`BLOCKER_KINDS` 与基线可推进性 | [engine_result_contract_and_quality_gate.md](engine-result-contract-and-quality-gate.md) |
| 页面校对与链接完整性 | `lib/engine/wiki-links.js`、`lib/engine/proofread.js` | 统一链接扫描规则；针对死链源页的单轮正文校对；写回前严格改进校验 | [page_proofreading_and_link_integrity.md](page-proofreading-and-link-integrity.md) |