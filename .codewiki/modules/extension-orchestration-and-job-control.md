---
title: 扩展编排与任务控制概览
type: module
source_files:
  - index.js
  - lib/git-paths.js
  - lib/job-logs.js
  - lib/job-store.js
  - lib/update-record.js
tags: []
generated_by: fsoft-native
fsoft_page: User-Facing_Extension_and_Workspace_Intelligence_Layer/Extension_Orchestration_and_Job_Control.md
---
# 扩展编排与任务控制概览

`Extension_Orchestration_and_Job_Control` 是 `dsh-codewiki` 插件的扩展编排与后台任务控制层。插件以 `name = 'dsh-codewiki'`、cordis 服务 id `codewiki` 装载，把仓库级 CodeWiki 编译能力封装为模型工具、系统提示、定时自动更新调度以及仅监听回环地址的面板 HTTP 服务。

本模块采用提交制：工具调用只提交任务并立即返回，模型不等待、不轮询；后台 `createJobService` 以 10s 节拍推进任务机，启动并收割原生引擎长任务。`nativeEngine` 是编译开关而非通道切换开关，关闭后不编译，没有旧流水线兜底。

| 职责 | 说明 |
| --- | --- |
| 插件入口与配置 | `index.js` 通过 `apply(ctx, config)` 声明 `Config`、注入宿主服务并注册生命周期清理；配置支持热生效与启动诊断。 |
| 模型工具与闸门 | 暴露 `cw`、`codewiki_generate`、`codewiki_update`、`codewiki_progress`，执行排除清单、linked worktree、空壳目录、首次编译确认等闸门。 |
| 任务 Worker | `createJobService` 管理提交、心跳、并发闸门、取消、队列、429 限流接力、终态收割与 `jobSummary`。 |
| 原生引擎通道 | `nativeChannelFor`、`startNativeRun`、`tickNative` 调用 `runNativeJob`，将引擎九段进度映射到面板阶段，并消费 `EngineResult`。 |
| 面板后端与自动化 | `installWebServer` 提供 6 个回环端点；`autoScan`、`installUpdateReminder`、`installSearchTools` 与 `autoCommitWiki` 负责自动更新提醒、检索挂载与产物提交。 |
| 持久化与复盘 | 依赖 `lib/job-store.js`、`lib/job-logs.js`、`lib/update-record.js`、`lib/git-paths.js` 保障原子写、跨实例协调、NDJSON 日志、终态裁决与 git 路径解码。 |

设计约束贯穿全模块：`done` 只表示完整成功；`partial` 可入库合格文章但绝不推进编译基线；`failed` 与 `cancelled` 均为终态，取消不能被迟到结果复活；真实凭证只由宿主 `llm` 服务解析，`jobs.json` 严禁出现凭证字段与函数值。

```mermaid
flowchart TB
  subgraph HOST["DeepSeek Harness cordis 宿主"]
    CTX["ctx.inject: llm / tools / webServer / workspaceRegistry / userQuestions / configEditor / workingDirectory / agents / systemPrompt"]
    AG["会话与会话代理"]
    PN["CodeWiki 面板"]
  end

  subgraph ORCH["index.js 编排层"]
    AP["apply(ctx, config)"]
    CF["Config / liveConfig / updateOptionsOf"]
    TL["模型工具 cw / codewiki_generate / codewiki_update / codewiki_progress"]
    SV["createJobService submit / tick / cancel / list"]
    NA["原生通道 startNativeRun / tickNative"]
    AU["autoScan 定时调度"]
    WS["installWebServer 6 个回环端点"]
    HK["installUpdateReminder / installSearchTools / autoCommitWiki"]
  end

  subgraph SUPPORT["持久化、日志与终态支持"]
    JS["lib/job-store.js 原子读写 / tick 锁 / 跨实例协调"]
    JL["lib/job-logs.js NDJSON 事件日志"]
    UR["lib/update-record.js TERMINAL / buildUpdateRecord"]
    GP["lib/git-paths.js withQuotepathOff / decodeGitPaths"]
  end

  subgraph ENGINE["原生引擎与磁盘现场"]
    NR["lib/engine/native-run.js runNativeJob"]
    PY["FSoft Python 引擎子进程"]
    DS["%TEMP%/dsh-codewiki-jobs.json 与仓库外日志"]
    WK[".codewiki/ 与 CodeWiki.md"]
  end

  CTX --> AP
  AG --> TL
  PN --> WS
  AP --> CF
  AP --> SV
  AP --> TL
  AP --> AU
  AP --> WS
  AP --> HK
  TL --> SV
  AU --> TL
  WS --> SV
  SV --> NA
  SV --> JS
  SV --> JL
  SV --> UR
  SV --> GP
  NA --> NR
  NR --> PY
  PY --> WK
  JS --> DS
  JL --> DS
  UR --> DS
  HK --> WK
```

图 1：模块架构与上下游依赖。

```mermaid
sequenceDiagram
  participant M as 会话模型或面板
  participant T as codewiki_generate
  participant Q as userQuestions
  participant S as createJobService
  participant D as jobs.json
  participant N as runNativeJob
  participant G as 质量门与落地器
  participant W as .codewiki 与 git

  M->>T: 提交 cwd 与 scope
  T->>T: 排除清单 / worktree / 空壳闸门
  T->>Q: 首次编译时弹确认卡片
  Q-->>T: 用户确认或加入排除
  T->>S: submit(kind, cwd, wikiPath, scope, language)
  S->>D: 原子写 submitting 占位
  S-->>T: 返回 jobId 与 stage
  T-->>M: 立即返回 不等待
  loop 每 10s tick
    S->>D: acquireTickLock + mergeFromDisk + heartbeat
    S->>N: startNativeRun(docsDir 在仓库外)
    N->>S: onProgress / onLog 回调
    S->>D: flush 阶段与日志摘要
    N->>G: env → 增量决议 → 引擎 → gate → apply
    G->>W: 写文章 建索引 刷新基线 autoCommitWiki
    G-->>S: EngineResult
  end
  S->>D: 收割 usage blockers gate/apply 并 finishJob
  M->>T: 可选 codewiki_progress
  T->>S: svc.list 与 progressView
  S-->>M: 阶段 百分比 篇数 吞吐 错误
```

图 2：编译任务端到端生命周期。

## 核心组件文档

| 文档 | 说明 |
| --- | --- |
| [扩展编排接口与后台任务控制](extension-orchestration-api-and-worker.md) | `index.js` 的 cordis `apply`、配置系统、四个模型工具、`createJobService`、原生通道、本机面板端点、自动提交、提醒与 `autoScan`。 |
| [作业持久化、日志与更新阶段支持](job-persistence-logging-and-update-stage-support.md) | `lib/job-store.js`、`lib/job-logs.js`、`lib/update-record.js`、`lib/git-paths.js` 的原子写、跨实例锁、NDJSON 日志、终态裁决与 git 路径解码。 |