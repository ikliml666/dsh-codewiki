---
title: documentation_analysis_and_planning 模块总览
type: module
source_files:
  - lib/article-contract.js
  - lib/article-repair.js
  - lib/change-set.js
  - lib/git-paths.js
  - lib/engine/apply-plan.js
  - lib/engine/contract.js
  - lib/engine/mapping.js
  - lib/engine/proofread.js
  - lib/engine/quality-gate.js
  - lib/engine/techdocs.js
  - lib/engine/wiki-links.js
tags: []
generated_by: fsoft-native
fsoft_page: documentation_analysis_and_planning.md
---
# documentation_analysis_and_planning 模块总览

`documentation_analysis_and_planning` 是 CodeWiki 编译流水线中位于**引擎产出**与**仓库写入**之间的分析与规划层。它不负责生成文章，而是回答以下关键问题：

- 哪些文章需要重写，变化集如何计算；
- 引擎交回的 `docs` 树是否可信、能否被 wiki 采用；
- 文章是否满足契约，存量坏页能否修复；
- 跨页死链如何修正；
- 最终按什么顺序写盘、更新索引、推进基线并提交。

模块的核心目标是消除“1 篇成功 + 19 篇失败也报 done”这类**假绿**：未完成不能说成完成，失败不能改写成成功。

## 模块组成

模块由三个协作面组成：

1. **文章契约与修复**：判定文章是否合格，并把“格式坏了但内容还在”的存量页修回合规。
2. **变化跟踪**：计算变化集、处理 git 路径，决定哪些文章需要重写。
3. **引擎产物规划与落地**：固定跨进程契约、映射产物、执行质量门、校对死链，并完成最终落地。

`engine_planning` 内部又按职责分为纯函数层、裁决层和执行层：纯函数层不碰磁盘与进程；裁决层只读并产出判定；执行层是唯一写盘通道。

```mermaid
flowchart TB
    subgraph DAP["documentation_analysis_and_planning"]
        AP["article_processing<br/>文章契约闸门与存量修复"]
        CT["change_tracking<br/>变化集与 git 路径处理"]
        subgraph EP["engine_planning"]
            EC["engine_planning_contract<br/>跨进程契约与产物映射"]
            QG["engine_planning_quality_gate<br/>采用门与基线评估"]
            PR["engine_planning_proofread<br/>跨页死链校对"]
            EA["engine_planning_apply<br/>落地器与站点回读"]
        end
    end
    SRC["FSoft 引擎产物 docs 树"] --> EC
    SRC --> CT
    EC --> QG
    CT --> QG
    AP --> QG
    QG --> PR
    PR --> QG
    QG --> EA
    AP --> EA
    EA --> OUT[".codewiki/ 与 CodeWiki.md"]
```

## 关键数据流

引擎产出先经过契约与映射固定形状，再由采用门判定 `defect`、`degradation`、`stale` 三类问题。只有裁决为可落地时才进入落地器；校对层只处理“跨页链接目标不存在”这类可修复问题，修完仍要重新过门，不会在终态里豁免 `partial`。

落地器执行 `写盘 → cw index → 基线 → 自动提交`，并遵守三条硬不变量：写集封闭、索引或基线失败即回滚、提交失败不回滚但如实上报 `commit-failed`。

```mermaid
flowchart LR
    A["引擎产物 docs 树"] --> B["契约与映射<br/>固定数据形状"]
    B --> C["采用门<br/>defect / degradation / stale"]
    C -->|"writable"| D["校对<br/>修复死链后重新过门"]
    D --> C
    C -->|"可落地"| E["落地器<br/>写盘、cw index、基线、提交"]
    C -->|"failed"| F["不落盘<br/>如实上报 failed"]
    E --> G[".codewiki/ 与 CodeWiki.md"]
    H["article_processing<br/>inspectArticle / repairArticle"] -.-> C
    H -.-> E
    I["change_tracking<br/>变化集与 git 路径"] -.-> C
    I -.-> E
```

## 核心组件文档

- [article_processing](article-processing.md)：文章契约闸门与存量修复。`inspectArticle` 负责解析 frontmatter、扫描结构、判定必需章节与死链；`repairArticle` 与 `repairFences` 负责把可修复的格式问题修回合规。只有正文本身是模型输出泄漏时才判删。
- change_tracking：变化集与 git 路径处理，决定哪些文章需要重写，并为落地器的提交范围校验提供路径解码能力。
- [engine_planning](engine-planning.md)：原生产物的裁决、校对与落地总览，覆盖契约、映射、质量门、校对和落地器。
  - [engine_planning_contract](engine-planning-contract.md)：固定 `EngineResult`、进度、错误码与阶段枚举，并负责 FSoft 产物到 wiki 写集的映射。
  - [engine_planning_quality_gate](engine-planning-quality-gate.md)：采用门与基线评估，把产物自洽性、目标格式契约和基线可推进性合成可机读裁决。
  - [engine_planning_proofread](engine-planning-proofread.md)：跨页死链校对与链接判据，修复后仍要求重新过门。
  - [engine_planning_apply](engine-planning-apply.md)：唯一写盘通道，执行写盘、索引、基线与提交，并处理站点回读产物。

## 设计要点

- **判据同源**：文章契约、质量门、校对和存量体检共用同一套链接扫描规则与 `NATIVE_ARTICLE_OPTS`，避免“门说 `defects=0`、存量体检说这篇坏了”同时出现在一个终态里。
- **错误与警告是行为分界**：`error` 级问题落盘即污染 wiki，必须拒写；`warning` 级问题不拒写，但会让本轮终态降为 `partial` 并阻止基线推进。
- **修复优先于删除，但泄漏页必须删**：格式缺陷可以修；正文本身是提示回显或模型思考原文的页不可修。
- **不洗白 `partial`**：`writable=true` 但裁决为 `partial` 时照写，但终态继续报 `partial`、基线不推进。
- **拒绝必须可见**：非法裁剪根、未登记的问题类别、未登记的 blocker kind 一律抛错或进入终态，不允许静默跳过。