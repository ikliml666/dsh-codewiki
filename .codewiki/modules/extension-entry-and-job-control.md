---
title: 扩展入口与任务控制概览
type: module
source_files:
  - index.js
  - lib/auto-update-guard.js
  - lib/change-set.js
  - lib/compiled-wiki.js
  - lib/git-paths.js
  - lib/job-logs.js
  - lib/job-store.js
  - lib/update-record.js
tags: []
generated_by: fsoft-native
fsoft_page: Extension_Host_Interface_and_Job_Control/extension_entry_and_job_control.md
---
# 扩展入口与任务控制概览

## 模块定位

`extension_entry_and_job_control` 是 `dsh-codewiki` 的宿主入口与任务控制层，以 Cordis 服务 id `codewiki` 挂载到 DeepSeek Harness（DSH）宿主。它把宿主注入的 `llm`、`tools`、`webServer`、`workspaceRegistry`、`userQuestions`、`configEditor` 等能力编排为可提交、可取消、可观测的文档编译作业，承担配置归一化、工具注册、判态与任务提交、10s tick 推进原生引擎、产物自动提交、本机面板 HTTP 接口、自动更新调度与系统提示注入等职责。

工具层注册 `cw`、`codewiki_generate`、`codewiki_update`、`codewiki_progress`；其中生成与更新工具止于判态与提交，进度工具只读汇总任务视图。

## 架构总览

架构上由三层组成：`Extension_Entry_and_Job_Orchestration` 负责入口与运行编排，`Update_Guard_and_Change_Detection` 提供变更事实、终态裁决与暂停守卫，`Job_Persistence_and_Logging` 维护仓库外作业现场与 NDJSON 日志。

图 1：模块分层与主数据流

```mermaid
flowchart TB
  subgraph HOST["DSH 宿主（Cordis）"]
    LLM["llm 服务<br/>provider/model 凭证解析"]
    TOOLS["tools 注册表"]
    WEB["webServer 路由"]
    WS["workspaceRegistry<br/>工作区清单"]
    UQ["userQuestions / configEditor<br/>确认卡片与配置持久化"]
    AGENTS["agents / workingDirectory / systemPrompt"]
  end

  subgraph ENTRY["extension_entry_and_job_control"]
    APPLY["index.js apply(ctx, config)"]
    ORCH["Extension_Entry_and_Job_Orchestration<br/>工具层 / 任务机 / HTTP / autoScan"]
    GUARD["Update_Guard_and_Change_Detection<br/>ChangeSet / 路径解码 / 终态与暂停守卫"]
    PERSIST["Job_Persistence_and_Logging<br/>jobs.json / tick 锁 / NDJSON 日志"]
  end

  subgraph ENGINE["上游原生引擎"]
    RUN["runNativeJob<br/>lib/engine/native-run.js"]
    PY["lib/engine/python/entry.py"]
    LAND["质量门 + 落地器 + autoCommit"]
  end

  subgraph DISK["仓库外持久化"]
    JOBS["dsh-codewiki-jobs.json"]
    LOGS["NDJSON 引擎日志"]
    RECORDS["native-records / native-raw"]
  end

  PANEL["本机面板 client.js"]

  APPLY --> ORCH
  ORCH --> GUARD
  GUARD -->|"变更集、终态与暂停判定"| ORCH
  ORCH --> PERSIST
  PERSIST -->|"原子现场、锁与重放裁决"| ORCH
  ORCH --> RUN
  RUN --> PY
  RUN --> LAND
  PERSIST --> JOBS
  PERSIST --> LOGS
  ORCH --> RECORDS
  PANEL -->|"GET /api/codewiki/jobs 与 POST /api/codewiki/control"| ORCH
  LLM --> ORCH
  TOOLS --> ORCH
  WEB --> ORCH
  WS --> ORCH
  UQ --> ORCH
  AGENTS --> ORCH
```

主链路从 `apply(ctx, config)` 开始，经 `submit` 前置闸门进入任务机；`tick` 以 10s 节拍合并磁盘现场、检查所有权与取消标记，并通过 `tickNative` / `startNativeRun` 调用 `runNativeJob`。引擎进度与事件映射到面板阶段条，同时写入仓库外日志与更新记录；面板经由本机回环 HTTP 端点轮询状态并提交取消、编译或确认动作。

图 2：提交、推进与面板控制链路

```mermaid
sequenceDiagram
  participant H as DSH 宿主
  participant E as index.js apply
  participant J as JobService
  participant G as 更新守卫
  participant S as 作业持久化与日志
  participant N as 原生引擎
  participant P as 面板 HTTP

  H->>E: apply(ctx, config) 注入 llm / tools / webServer
  E->>J: createJobService(config) 启动 10s tick
  H->>E: codewiki_generate 或 autoScan 触发提交
  E->>G: collectChangeSet 与 evaluateAutoUpdatePause
  G-->>E: ChangeSet 与 paused 判定
  E->>J: submit 写入 submitting 占位并落盘
  J->>S: mergeFromDisk 与 acquireTickLock
  J->>N: tickNative 调用 runNativeJob
  N-->>J: onProgress 与 onLog 事件
  J->>S: appendLog 写 NDJSON 并 flush jobs.json
  P->>J: GET /api/codewiki/jobs 与 POST /api/codewiki/control
```

## 核心组件文档

| 核心组件文档 | 覆盖范围 |
| --- | --- |
| [扩展入口与任务编排](extension-entry-and-job-orchestration.md) | `index.js` 插件入口与任务机，负责配置归一化、工具注册、判态与提交、10s tick、原生引擎通道、本机面板 HTTP 接口、`autoCommitWiki`、`autoScan` 与系统提示装配。 |
| [更新守卫与变更检测](update-guard-and-change-detection.md) | 以 `collectChangeSet`、`decodeGitPath`、`judgeOutcome`、`evaluateAutoUpdatePause` 等实现事实采集、路径归一、终态裁决与顽固 `partial` 暂停守卫。 |
| [作业持久化与日志](job-persistence-and-logging.md) | `lib/job-store.js` 与 `lib/job-logs.js`，负责 `jobs.json` 原子写入、损坏隔离、跨进程 tick 锁、内存/磁盘合并、所有权与原生重放裁决，以及一任务一文件的 NDJSON 事件日志。 |