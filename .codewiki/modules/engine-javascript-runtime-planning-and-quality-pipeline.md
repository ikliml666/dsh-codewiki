---
title: JavaScript 运行时、规划与质量流水线
type: module
source_files:
  - lib/engine/apply-plan.js
  - lib/engine/client.js
  - lib/engine/contract.js
  - lib/engine/llm-bridge.js
  - lib/engine/manifest.js
  - lib/engine/mapping.js
  - lib/engine/native-run.js
  - lib/engine/native-state.js
  - lib/engine/openai-bridge.js
  - lib/engine/output.js
  - lib/engine/process-tree.js
  - lib/engine/proofread.js
  - lib/engine/quality-gate.js
  - lib/engine/techdocs.js
  - lib/engine/wiki-links.js
  - lib/engine/workspace-snapshot.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Engine_Execution,_Native_Runtime,_and_Validation/Engine_JavaScript_Runtime_Planning_and_Quality_Pipeline.md
---
# JavaScript 运行时、规划与质量流水线

本模块是 FSoft 原生 Python 引擎接入 DSH CodeWiki 后的 JavaScript 运行时编排、质量裁决与交付层。它把扩展入口的任务请求转换为受管子进程调用、本地模型桥、环境锁与工作区快照，再通过结果契约、采用门与语义校对决定是否采用产物，最终将合格内容原子写入 `.codewiki/` 与 `CodeWiki.md`。

模块主要位于 `lib/engine/`，串联入口侧客户端、原生运行时桥接、质量门、计划映射与原子落地，并维护跨轮受管状态与失败回滚边界。

## 架构总览

```mermaid
flowchart TB
  subgraph Entry["扩展入口与任务调度"]
    E0["index.js / JobService 提交任务、取消与日志"]
  end

  subgraph Client["客户端、环境与工作区快照"]
    M0["manifest.js doctor 与 engine-lock.json 比对"]
    W0["workspace-snapshot.js 合成未提交改动快照"]
    C0["client.js runEngine 与 JSON-lines 协议"]
  end

  subgraph Bridge["原生运行时桥接与编排"]
    N0["native-run.js 裁决链与终态合成"]
    B0["llm-bridge.js 本地回环代理"]
    P0["openai-bridge.js 请求与响应纯转换"]
    T0["process-tree.js 进程树终止"]
  end

  subgraph Engine["Python 引擎子进程"]
    Y0["entry.py 与 FSoft 引擎产出 docs 树"]
  end

  subgraph Gate["契约、质量门与校对"]
    K0["contract.js EngineResult、EngineProgress、EngineError"]
    G0["quality-gate.js gateNativeOutput 采用裁决"]
    R0["proofread.js 死链源页语义校对"]
  end

  subgraph Apply["计划应用与 Wiki 文档维护"]
    A0["mapping.js 映射 FSoft 文档树"]
    A1["apply-plan.js 写集封闭、pre-image、cw index、cw meta update、自动提交"]
    A2["native-state.js 跨轮受管状态与 unconsumed 合并"]
    A3["techdocs.js 站点回读与 wiki-links.js 链接扫描"]
  end

  Repo["仓库: .codewiki/ + CodeWiki.md"]

  E0 --> N0
  N0 --> M0
  M0 --> W0
  W0 --> C0
  N0 --> B0
  B0 --> P0
  P0 --> Y0
  C0 --> Y0
  Y0 --> K0
  K0 --> G0
  G0 --> R0
  R0 -->|"有改动则重判"| G0
  Y0 --> A0
  A0 --> G0
  G0 --> A1
  A2 -->|"水合与采集"| N0
  A2 -->|"extraFiles"| A1
  A3 -->|"extraFiles"| A1
  C0 --> T0
  A1 --> Repo
```

架构分为三层：入口与客户端层负责受管启动、协议解析、环境指纹和工作区快照；桥接与裁决层负责本地模型通道、`runNativeJob` 编排、`gateNativeOutput` 采用裁决与 `proofreadPages` 语义校对；落地层负责映射、写集封闭校验、索引与基线推进、自动提交及跨轮状态维护。

## 关键执行时序

```mermaid
sequenceDiagram
  participant Caller as index.js 编排层
  participant Run as native-run.js
  participant Client as client.js
  participant Engine as entry.py / FSoft
  participant Bridge as llm-bridge.js
  participant Gate as quality-gate.js
  participant Proof as proofread.js
  participant Apply as apply-plan.js
  participant Repo as 仓库产物

  Caller->>Run: runNativeJob(signal, docsDir)
  Run->>Run: doctor 环境锁与增量决议
  Run->>Bridge: startLlmBridge 获取本地通道
  Run->>Client: runEngine(action=generate/update)
  Client->>Engine: spawn entry.py 并写入一行请求 JSON
  Engine->>Bridge: OpenAI 请求进入本地回环代理
  Bridge-->>Engine: 宿主 llm.stream 响应
  Engine-->>Client: progress 帧与 result 帧
  Client-->>Run: EngineResult 与协议违规
  Run->>Gate: gateNativeOutput(docsDir, report)
  Gate-->>Run: GateReport 与 rendered
  Run->>Proof: deadLinkSources 与 proofreadPages
  Proof-->>Run: changed, failed, notes
  opt proof.changed 非空
    Run->>Gate: 重判 gateNativeOutput
    Gate-->>Run: 新 GateReport
  end
  Run->>Apply: applyNativeOutput(report, extraFiles, deleteFiles)
  Apply->>Repo: 写集封闭校验与 pre-image 快照
  Apply->>Repo: 写盘、裁剪、删除、cw index、cw meta update、自动提交
  Apply-->>Run: ApplyResult
  Run-->>Caller: weakest 合成终态与现场证据
```

`runNativeJob` 以 `RANK` 与 `weakest()` 取引擎、质量门和落地器三方中的最弱终态；引擎的 `done` 不能替代采用裁决，产物未入库不得报 `done`。语义校对只修正文里的失效跨页链接，修正后仍须重新经过质量门。

## 核心不变量与边界

- **结果契约**：`done` 不许带 `blockers`，`partial` 必须带 `blockers`，`failed` 必须带 `error`；质量门的 `defect`、`degradation`、`stale` 三类问题全空才是 `done`，`baselineEligible` 仅由 `outcome === 'done'` 给出。
- **协议与凭证隔离**：引擎 stdout 只承载 JSON-lines，缺失 `result` 即使退出码为 0 也判协议破坏，取消后的迟到结果记 `late-result` 并丢弃；`llm-bridge.js` 只向引擎暴露 `127.0.0.1` 随机端口与占位 key，真实凭证保留在宿主 provider 内部。
- **环境与工作区对齐**：`manifest.js` 通过 `.codewiki/engine-lock.json` 比对 `version`、`pythonVersion`、`upstreamCommit` 与 `fingerprint`，`pipCheckOk` 不参与指纹但不闭合时判 `unhealthy`；`workspace-snapshot.js` 用独立 `GIT_INDEX_FILE` 合成无 ref 临时 commit，使 `metadata.generation_info.commit_id` 对齐未提交源码状态，且 `consumedCommit` 与 `baseCommit` 分离。
- **原子落地**：写集封闭只允许写 `.codewiki/` 与仓库根 `CodeWiki.md`（`APPLY_WRITE_ROOTS`）；`cw index`、`cw meta update`、索引规范化或静默缺页失败即回滚；提交失败不回滚，只记 `commit-failed`，并用 `git show --name-only --first-parent` 反查实际提交范围。

## 核心组件文档

| 文档 | 核心文件 / 组件 | 职责 |
| --- | --- | --- |
| [计划应用与 Wiki 文档维护](plan-application-and-wiki-documentation-maintenance.md) | `lib/engine/mapping.js`、`lib/engine/apply-plan.js`、`lib/engine/native-state.js`、`lib/engine/techdocs.js`、`lib/engine/wiki-links.js` | 阶段 0 映射、阶段 3 原子落地、阶段 5 跨轮受管状态、站点回读、链接扫描与存量 wiki 自愈。 |
| [引擎客户端生命周期与工作区快照](engine-client-lifecycle-and-workspace-snapshot.md) | `lib/engine/client.js`、`lib/engine/manifest.js`、`lib/engine/workspace-snapshot.js` | 受管子进程、JSON-lines 协议解析、环境指纹与锁比对、未提交改动快照。 |
| [质量门、校对与结果契约](quality-gate-proofreading-and-result-contract.md) | `lib/engine/contract.js`、`lib/engine/quality-gate.js`、`lib/engine/proofread.js` | 结果契约、采用裁决、文章渲染与跨页链接重写、死链源页语义校对。 |
| [LLM 与原生运行时桥接](llm-and-native-runtime-bridges.md) | `lib/engine/llm-bridge.js`、`lib/engine/openai-bridge.js`、`lib\engine\native-run.js`、`lib\engine\output.js`、`lib\engine\process-tree.js` | 本地模型代理、凭证隔离、裁决链编排、产物校验与进程树终止。 |