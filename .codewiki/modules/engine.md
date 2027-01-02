---
title: engine 模块概览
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
# engine 模块概览

`engine` 模块是 `CodeWiki_Generation_Engine_Pipeline` 下围绕原生编译链路组织的四个核心子模块，覆盖从源码变更感知、Node 与 Python 引擎协议交互、文章契约与存量治理，到产物原子落地的完整尾段。它把「变化是否被完整看见」「引擎结果是否可信」「文章是否合法」「产物是否真正入库」拆成可验证的边界；采集不可信时显式给出 `fallback='full'`，协议异常归一为可机读的 `EngineResult`，落地失败按写集、索引、基线、提交四道关口分别处置。

## 架构总览

图 1：engine 模块架构与相邻编排

```mermaid
flowchart TB
  subgraph MOD["engine 模块"]
    CT["变更采集与增量凭据<br/>lib/change-set.js<br/>collectChangeSet"]
    PC["引擎协议客户端<br/>lib/engine/client.js<br/>createProtocolReader / runEngine"]
    AG["文章治理<br/>lib/article-contract.js / lib/article-repair.js / lib/compiled-wiki.js"]
    AP["原生产物落地器<br/>lib/engine/apply-plan.js<br/>applyNativeOutput"]
  end

  subgraph ADJ["相邻编排与外部系统"]
    NR["原生运行编排<br/>lib/engine/native-run.js"]
    QG["质量门裁决<br/>lib/engine/quality-gate.js"]
    PY["Python 引擎进程<br/>lib/engine/python/entry.py"]
    GIT["git CLI<br/>仓库变更与提交范围"]
    FS["仓库文件系统<br/>.codewiki/ 与 CodeWiki.md"]
  end

  GIT -->|"四路查询"| CT
  CT -->|"ChangeSet 与 state / fallback 信号"| NR
  NR -->|"runEngine"| PC
  PC <-->|"JSON-lines 协议帧"| PY
  PC -->|"EngineResult 与进度"| NR
  NR -->|"引擎产物与证据"| QG
  AG -->|"契约检查与 repairFences"| QG
  QG -->|"report"| AP
  AG -->|"契约检查与 repairArticle"| AP
  AP -->|"写盘与索引"| FS
  AP -->|"cw meta update"| FS
  AP -->|"提交与范围反查"| GIT
```

## 端到端流程

图 2：从变更采集到原子落地的端到端数据流

```mermaid
sequenceDiagram
  participant GIT as git CLI
  participant CT as 变更采集 lib/change-set.js
  participant NR as 原生运行编排 lib/engine/native-run.js
  participant PC as 协议客户端 lib/engine/client.js
  participant PY as Python 引擎进程 lib/engine/python/entry.py
  participant QG as 质量门 lib/engine/quality-gate.js
  participant AG as 文章治理 lib/article-contract.js 与 lib/article-repair.js
  participant AP as 落地器 lib/engine/apply-plan.js
  participant FS as 仓库文件系统

  GIT->>CT: 四路 git 查询
  CT-->>NR: ChangeSet 与 state / fallback 信号
  NR->>PC: runEngine(engine, requestId, action, payload)
  PC->>PY: stdin 单行 JSON 请求
  PY-->>PC: stdout JSON-lines hello progress error result
  PC-->>NR: EngineResult 与 protocolViolations
  NR->>QG: 提交产物与证据
  QG->>AG: inspectArticle 与 repairFences
  AG-->>QG: issues 与修复结果
  QG-->>AP: report
  AP->>AG: auditExistingArticles 与 healExistingArticles
  AG-->>AP: repairs 与 drops
  AP->>FS: capturePre 快照与 writeAll
  AP->>FS: cw index 与链接规范化
  AP->>FS: cw meta update
  AP->>GIT: commitWikiArtifacts 或 autoCommitWiki
```

## 核心组件文档

| 组件文档 | 职责 | 关键入口 |
| --- | --- | --- |
| [变更采集与增量凭据](engine-change-tracking.md) | 采集 `committed`、`staged`、`unstaged`、`untracked` 四路改动；路径归一与 Wiki 产物过滤；不可信时显式降级 | `collectChangeSet`、`parseNameStatus`、`normChangePath`、`isWikiProduct` |
| [引擎协议客户端](engine-protocol-client.md) | 启动受管 Python 子进程，以 JSON-lines 传递请求、进度与结果，并将超时、静默、取消、崩溃归一为可机读结果 | `createProtocolReader`、`runEngine` |
| [文章治理](engine-article-governance.md) | 统一文章契约检查，修复格式坏页，仅对模型输出泄漏判删，并提供编译 Wiki 存在性判定 | `inspectArticle`、`repairArticle`、`repairFences`、`hasCompiledWiki` |
| [原生产物落地器](engine-apply-plan.md) | 以写集封闭、回滚和提交范围校验为硬约束，完成写盘、索引、基线推进与自动提交 | `applyNativeOutput`、`checkWriteTargets`、`checkDeleteTargets`、`toApplyBlockers` |

## 关键约束

- `engine_change_tracking` 的四路采集不可信时返回 `ok=false` 或 `state='missing-base'` 并带 `fallback='full'`；不得把空变更集解释为「没有变化」。
- `engine_protocol_client` 以 `requestId` 关联协议帧，遵守 stdout 仅承载 JSON-lines、没有 `result` 即协议破坏、取消为终态等不变量。
- `engine_article_governance` 让新渲染页与存量页共用文章契约口径，按「保留 / 修复 / 删除」治理存量内容。
- `engine_apply_plan` 以 `APPLY_WRITE_ROOTS` 限定写集，仅允许 `.codewiki/` 子树与 `CodeWiki.md`。索引或基线失败整批回滚；提交失败不回滚，但不得报告 `done`。