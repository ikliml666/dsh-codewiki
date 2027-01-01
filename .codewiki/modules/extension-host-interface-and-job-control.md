---
title: Extension_Host_Interface_and_Job_Control
type: module
source_files:
  - client.js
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
fsoft_page: Extension_Host_Interface_and_Job_Control.md
---
`Extension_Host_Interface_and_Job_Control` 连接浏览器侧界面与 DSH 宿主作业控制，形成 `dsh-codewiki` 的扩展交互闭环。浏览器侧 `client.js`（`package.json` 的 `exports["./client"]`）通过 `window.__ModuleLoader__.load({ id: '@ikliml666/dsh-codewiki' })` 注入 `slots`、`locale`、`configForms`，挂载设置页 `CodewikiCard` 与侧边栏 `CodewikiPanel`；宿主侧以 Cordis 服务 id `codewiki` 注册工具、作业机、自动更新调度与仅回环 HTTP 接口。浏览器侧自身不执行编译，所有任务状态与控制动作经宿主端点流转。

## 模块用途

- **配置与面板入口**：`CodewikiCard` 在 `codewiki` 命名空间读写模型、增量策略、运行并发、调度排除与原生引擎配置；`CodewikiPanel` 提供「总览 / 任务 / 设置」页签、阶段进度、取消与首次编译确认、引擎日志和活动流。
- **宿主作业编排**：`index.js apply(ctx, config)` 编排宿主注入的 `llm`、`tools`、`webServer`、`workspaceRegistry`、`userQuestions`、`configEditor`，注册 `cw`、`codewiki_generate`、`codewiki_update`、`codewiki_progress`，并通过 `createJobService` 与 10s tick 推进作业。
- **变更守卫与持久化**：通过 `collectChangeSet`、`decodeGitPath`、`judgeOutcome`、`evaluateAutoUpdatePause` 提供事实采集、终态裁决与暂停守卫；通过 `jobs.json` 原子现场、跨进程 tick 锁与一任务一文件的 NDJSON 日志支撑重放、取消与观测。
- **本机 HTTP 契约**：宿主 `installWebServer` 注册 `/api/codewiki/jobs`、`/api/codewiki/repos`、`/api/codewiki/control`、`/api/codewiki/models`、`/api/codewiki/model-efforts`、`/api/codewiki/logs`，以 `kind: 'exact'`、`auth: 'anonymous'` 暴露，并通过 `guard` 拒绝非回环请求（403 `loopback only`）。

## 架构

图 1：模块分层与主要数据流

```mermaid
flowchart LR
  subgraph Client["浏览器侧 client.js"]
    UI["设置页与侧边栏面板<br/>CodewikiCard / CodewikiPanel"]
  end

  subgraph Host["DSH 宿主服务"]
    Slots["slots / locale / configForms"]
    Web["webServer 仅回环端点"]
    Inject["llm / tools / workspaceRegistry / userQuestions"]
  end

  subgraph Control["extension_entry_and_job_control"]
    Apply["index.js apply"]
    Service["createJobService / JobService"]
    Guard["更新守卫与变更检测"]
    Persist["作业持久化与日志"]
  end

  subgraph Native["原生引擎与产物链路"]
    Runner["runNativeJob"]
    Land["质量门 / 落地器 / autoCommit"]
  end

  subgraph Disk["仓库外持久化"]
    Jobs["作业现场<br/>dsh-codewiki-jobs.json"]
    Logs["NDJSON 引擎日志"]
  end

  Slots --> UI
  UI -->|"轮询与提交控制"| Web
  Web --> Apply
  Apply --> Service
  Service --> Guard
  Guard -->|"变更集与暂停判定"| Service
  Service --> Persist
  Persist --> Jobs
  Persist --> Logs
  Service --> Runner
  Runner --> Land
  Inject --> Apply
```

图 2：面板轮询、任务提交与引擎推进链路

```mermaid
sequenceDiagram
  participant U as 用户
  participant P as 浏览器侧面板 client.js
  participant W as 宿主 webServer
  participant J as JobService
  participant G as 更新守卫
  participant N as 原生引擎

  U->>P: 打开总览或任务页签
  P->>W: GET /api/codewiki/repos 或 GET /api/codewiki/jobs
  W->>J: service.list({panel: true}) 或 cw status
  J-->>W: 仓库状态与 jobSummary
  W-->>P: JSON 快照
  U->>P: 提交编译或确认首次编译
  P->>W: POST /api/codewiki/control {action:'confirm', cwd} 或 {action:'compile', cwd}
  W->>J: generateDef.execute({cwd, scope, confirmed: true}) 或 service.cancel(jobId)
  J->>G: collectChangeSet 与 evaluateAutoUpdatePause
  G-->>J: 变更集与 paused 判定
  J->>N: tickNative 或 startNativeRun
  N-->>J: onProgress 与 onLog 事件
```

## 核心组件文档

| 文档 | 覆盖范围 |
| --- | --- |
| [客户端设置页与侧边栏面板](ui-codewiki-panel.md) | `client.js` 的宿主挂载、词典与样式注入、`CodewikiCard` 自动保存、模型目录级联、`CodewikiPanel` 总览与任务可视化、HTTP 端点契约。 |
| [扩展入口与任务控制](extension-entry-and-job-control.md) | 宿主入口、工具注册、任务提交与推进、自动更新调度、本机面板接口、变更守卫与持久化总览。 |
| [扩展入口与任务编排](extension-entry-and-job-orchestration.md) | `index.js` 入口与任务机，负责配置归一化、判态与提交、10s tick、原生引擎通道、`autoCommitWiki`、`autoScan` 与系统提示装配。 |
| [更新守卫与变更检测](update-guard-and-change-detection.md) | `collectChangeSet`、`decodeGitPath`、`judgeOutcome`、`evaluateAutoUpdatePause` 等变更事实、路径归一、终态裁决与暂停守卫。 |
| [作业持久化与日志](job-persistence-and-logging.md) | `jobs.json` 原子写入、损坏隔离、tick 锁、内存与磁盘合并、所有权与原生重放裁决，以及 NDJSON 事件日志。 |