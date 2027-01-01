---
title: User-Facing_Extension_and_Workspace_Intelligence_Layer
type: module
source_files:
  - index.js
  - lib/git-paths.js
  - lib/job-logs.js
  - lib/job-store.js
  - lib/update-record.js
  - lib/search/analyzer.js
  - lib/search/cursor.js
  - lib/search/rank.js
  - lib/search/refs.js
  - lib/search/signals.js
  - lib/search/store.js
  - lib/search/tools.js
tags: []
generated_by: fsoft-native
fsoft_page: User-Facing_Extension_and_Workspace_Intelligence_Layer.md
---
## 模块用途

`User-Facing_Extension_and_Workspace_Intelligence_Layer` 是插件面向用户与 Agent 的扩展编排和工作区智能层，承接两类能力：

| 子模块 | 定位 | 关键能力 |
| --- | --- | --- |
| [Extension_Orchestration_and_Job_Control](extension-orchestration-and-job-control.md) | 扩展编排与后台任务控制 | 通过 cordis 服务 `codewiki` 暴露 `cw`、`codewiki_generate`、`codewiki_update`、`codewiki_progress`，提交并推进 CodeWiki 编译任务，管理原生引擎通道、回环面板端点、自动更新提醒、检索挂载与产物自动提交。 |
| [Workspace_Search_and_Indexing](workspace-search-and-indexing.md) | 工作区搜索与索引 | 将本地源码与已编译 CodeWiki 文档统一到带新鲜度校验的本地索引中，向 Agent 暴露 `codewiki_search` 与 `codewiki_read`，并提供引用校验、Wiki 优先融合、个性化重排与原生 `grep` 回退。 |

## 架构总览

```mermaid
flowchart TB
  subgraph H["DSH 宿主与 cordis 运行时"]
    H1["ctx.inject: llm / tools / webServer / workspaceRegistry / configEditor"]
    H2["会话模型与 CodeWiki 面板"]
  end

  subgraph E["Extension_Orchestration_and_Job_Control"]
    E1["index.js::apply 与 Config"]
    E2["模型工具 cw / codewiki_generate / codewiki_update / codewiki_progress"]
    E3["createJobService 提交 心跳 并发闸门 取消 队列"]
    E4["startNativeRun / tickNative / runNativeJob"]
    E5["installWebServer / autoScan / installUpdateReminder / installSearchTools / autoCommitWiki"]
    E6["lib/job-store.js / lib/job-logs.js / lib/update-record.js / lib/git-paths.js"]
  end

  subgraph W["Workspace_Search_and_Indexing"]
    W1["createSearchTools: codewiki_search / codewiki_read"]
    W2["WorkspaceIndex: rg --files / SQLite FTS5 / watcher"]
    W3["analyzeWorkspace: search_index.py 组件与调用图"]
    W4["rank.js / refs.js / cursor.js / signals.js"]
  end

  subgraph D["产物与外部现场"]
    D1["FSoft Python 引擎子进程"]
    D2["jobs.json 与仓库外 NDJSON 日志"]
    D3[".codewiki 与 CodeWiki.md"]
    D4["本地源码与已编译 Wiki 语料"]
  end

  H1 --> E1
  H2 --> E2
  H2 --> E5
  E1 --> E2
  E1 --> E3
  E1 --> E5
  E2 --> E3
  E3 --> E4
  E3 --> E6
  E5 --> E3
  E5 --> W1
  E4 --> D1
  D1 --> D3
  E6 --> D2
  W1 --> W2
  W1 --> W3
  W1 --> W4
  W2 --> D4
  W3 --> D4
  W4 --> D4
```

图 1：总体架构与上下游依赖。

## 关键运行链路

编译链路采用提交制：工具调用只提交任务并立即返回，后台 `createJobService` 以 `10s` 节拍推进任务机，启动并收割原生引擎长任务。`nativeEngine` 是编译开关而非通道切换开关。

```mermaid
sequenceDiagram
  participant M as 会话模型与面板
  participant T as codewiki_generate
  participant S as createJobService
  participant D as jobs.json
  participant N as runNativeJob
  participant G as 质量门与落地器
  participant W as .codewiki 与 git

  M->>T: 提交 cwd 与 scope
  T->>S: submit(kind, cwd, wikiPath, scope, language)
  S->>D: 原子写 submitting 占位
  S-->>T: 返回 jobId 与 stage
  T-->>M: 立即返回 不等待
  loop 每 10s tick
    S->>D: acquireTickLock + mergeFromDisk + heartbeat
    S->>N: startNativeRun(docsDir 在仓库外)
    N->>S: onProgress / onLog 回调
    N->>G: env → 增量决议 → 引擎 → gate → apply
    G->>W: 写文章 建索引 刷新基线 autoCommitWiki
    G-->>S: EngineResult
  end
  S->>D: 收割 usage blockers gate/apply 并 finishJob
```

图 2：编译任务端到端生命周期。

任务终态遵守严格约束：`done` 只表示完整成功；`partial` 可入库合格文章但绝不推进编译基线；`failed` 与 `cancelled` 均为终态，取消不能被迟到结果复活；真实凭证只由宿主 `llm` 服务解析，`jobs.json` 严禁出现凭证字段与函数值。

检索链路以新鲜度优先：当出现索引等待超时、大文件截断（`MAX_FILE_BYTES = 16 * 1024 * 1024`）、范围未被索引覆盖或文件在返回前已变化时，回退原生 `grep`、返回降级状态或抛出 `STALE_SEARCH_RESULT` / `INVALID_SEARCH_REF`。存在已编译 CodeWiki 时默认语料为 `both`，通过 `WIKI_FUSION_WEIGHT = 5` 让 Wiki 首位命中优先。每个命中携带 base64url 编码的 `ref`，读取时复核路径、行窗口与内容 SHA-256，并记录读取行为作为上下文信号。

## 核心组件文档

| 文档 | 说明 |
| --- | --- |
| [Extension_Orchestration_and_Job_Control](extension-orchestration-and-job-control.md) | 插件编排、模型工具、`createJobService`、原生引擎通道、面板端点、自动更新与持久化支持的总览。 |
| [Extension_Orchestration_API_and_Worker](extension-orchestration-api-and-worker.md) | `index.js` 的 cordis `apply`、配置系统、四个模型工具、后台 Worker、原生通道与自动化挂载。 |
| [Job_Persistence,_Logging,_and_Update_Stage_Support](job-persistence-logging-and-update-stage-support.md) | `lib/job-store.js`、`lib/job-logs.js`、`lib/update-record.js`、`lib/git-paths.js` 的原子写、跨实例锁、NDJSON 日志、终态裁决与 git 路径解码。 |
| [Workspace_Search_and_Indexing](workspace-search-and-indexing.md) | 工作区智能检索层的架构、新鲜度约束、Wiki 优先融合、引用协议与工具闭环。 |
| [Workspace_Search_and_Indexing_index_store](workspace-search-and-indexing-index-store.md) | `lib/search/store.js`、`lib/search/analyzer.js` 的 SQLite 索引、文件枚举、watcher 与 Python 结构分析。 |
| [Workspace_Search_and_Indexing_search_tools](workspace-search-and-indexing-search-tools.md) | `lib/search/tools.js` 的 `codewiki_search` / `codewiki_read` 门面、回退路由与资源回收。 |
| [Workspace_Search_and_Indexing_ranking_and_refs](workspace-search-and-indexing-ranking-and-refs.md) | `lib/search/rank.js`、`lib/search/refs.js`、`lib/search/cursor.js`、`lib/search/signals.js` 的个性化重排、RRF 融合、引用校验、游标分页与上下文信号。 |