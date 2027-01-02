---
title: engine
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
## 用途

`engine` 模块围绕 CodeWiki 原生编译流水线提供四类核心能力：四路源码变更采集、Node ↔ Python 引擎协议适配、文章契约与存量治理、以及原生产物的原子落地。它把「源码变化证据」转换为「可入库且可追溯的 Wiki 产物」，并通过显式降级、写集封闭、回滚和终态契约避免脏库与误报 `done`。

## 架构

图 1：核心架构与数据流。

```mermaid
flowchart TB
  subgraph ENGINE["engine 模块"]
    CS["engine_change_tracking<br/>lib/change-set.js<br/>collectChangeSet 四路采集"]
    PC["engine_protocol_client<br/>lib/engine/client.js<br/>createProtocolReader / runEngine"]
    AG["engine_article_governance<br/>lib/article-contract.js / lib/article-repair.js / lib/compiled-wiki.js<br/>inspectArticle / repairArticle / hasCompiledWiki"]
    AP["engine_apply_plan<br/>lib/engine/apply-plan.js<br/>applyNativeOutput 原子落地"]
  end

  GIT["git CLI<br/>committed / staged / unstaged / untracked"]
  ORCH["原生运行编排<br/>native-run.js"]
  PY["Python 引擎进程<br/>lib/engine/python/entry.py<br/>JSON-lines hello / progress / error / result"]
  GATE["质量门裁决<br/>gateNativeOutput"]
  FS["仓库文件系统与 CLI<br/>git / cw / .codewiki/ / CodeWiki.md"]

  GIT --> CS
  CS -->|"ChangeSet 与降级信号"| ORCH
  ORCH --> PC
  PC <-->|"stdin 请求行 / stdout JSON-lines"| PY
  PC -->|"EngineResult"| ORCH
  ORCH -->|"EngineResult 与变化证据"| GATE
  AG -->|"inspectArticle / repairFences"| GATE
  GATE -->|"report"| AP
  AG -->|"auditExistingArticles / healExistingArticles"| AP
  AP -->|"原子写盘 / 索引 / 基线 / 提交"| FS
```

图 2：从变更采集到原子落地的关键时序。

```mermaid
sequenceDiagram
  participant CS as "engine_change_tracking：变更采集"
  participant NR as "native-run.js：原生运行编排"
  participant PC as "engine_protocol_client：协议客户端"
  participant PY as "entry.py：Python 引擎"
  participant GATE as "gateNativeOutput：质量门"
  participant AG as "engine_article_governance：文章治理"
  participant AP as "engine_apply_plan：原子落地"
  participant FS as "仓库文件系统与 CLI"

  CS->>NR: collectChangeSet 返回 ChangeSet
  NR->>PC: runEngine 发送单行 JSON 请求
  PC->>PY: stdin 写入 requestId / action / payload
  PY-->>PC: stdout JSON-lines hello / progress / error / result
  PC-->>NR: 归一化 EngineResult
  NR->>GATE: 提交 EngineResult 与变化证据
  GATE->>AG: inspectArticle 与 repairFences 口径校验
  GATE-->>AP: report rendered / defects / baselineEligible
  AP->>AG: auditExistingArticles 与 healExistingArticles
  AG-->>AP: repairs / drops
  AP->>FS: capturePre 后 writeAll 写盘并裁剪删除
  AP->>FS: cw index 与链接规范化
  alt 写集越界或索引基线失败
    AP->>FS: restorePre 回滚并恢复 pre-image
  else 通过写集校验且索引完整
    AP->>FS: 按轮次执行 cw meta update，然后 doCommit
  end
```

关键约束包括：`collectChangeSet` 在采集不可信时返回 `ok=false` 或 `state='missing-base'` 并带 `fallback='full'`；`runEngine` 将超时、静默、取消、崩溃和协议破坏归一为 `EngineResult`，且取消是不可逆终态；`engine_article_governance` 以「先修再删」治理存量页，仅对模型输出泄漏判 `drop`；`applyNativeOutput` 仅允许写入 `APPLY_WRITE_ROOTS`，索引或基线失败必须 `restorePre`，提交失败不回滚且不宣称 `done`。

## 核心组件文档

| 文档 | 核心实现 | 职责 |
| --- | --- | --- |
| [`engine_change_tracking`：变更采集与增量凭据](engine-change-tracking.md) | `lib/change-set.js` | 汇总 `committed`、`staged`、`unstaged`、`untracked` 四路变更，过滤 `.codewiki/` 与 `WIKI_ENTRY_NAME`，并提供可证伪的降级信号。 |
| [`engine_protocol_client`：Node ↔ Python 引擎协议客户端](engine-protocol-client.md) | `lib/engine/client.js` | 启动 `lib/engine/python/entry.py`，通过 JSON-lines 协议读取 `hello`、`progress`、`error`、`result`，并归一为契约结果。 |
| [`engine_article_governance`：文章契约与存量治理](engine-article-governance.md) | `lib/article-contract.js`、`lib/article-repair.js`、`lib/compiled-wiki.js` | 统一文章契约检查、存量页 `keep / repair / drop` 判定、围栏修复与已编译 Wiki 存在性判定。 |
| [`engine_apply_plan`：原生产物落地器](engine-apply-plan.md) | `lib/engine/apply-plan.js` | 执行写集封闭校验、pre-image 快照与回滚、写盘裁剪删除、`cw index` 收录验收、基线推进与自动提交。 |