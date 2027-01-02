---
title: 扩展 UI、命令控制器与宿主集成模块概览
type: module
source_files:
  - client.js
  - cordis.patch.yml
  - index.js
tags: []
generated_by: fsoft-native
fsoft_page: Extension_UI,_Command_Controller,_and_Host_Integration.md
---
# 扩展 UI、命令控制器与宿主集成模块概览

## 模块定位

本模块是 `@ikliml666/dsh-codewiki` 插件与 DeepSeek Harness（DSH）宿主之间的集成层，负责把 CodeWiki 编译能力"装配"进宿主：声明式装载插件、定义配置 schema、注册模型可调用工具、维护常驻编译任务机、暴露仅本机可访问的面板后端，并在浏览器半侧提供设置表单与侧边栏任务面板。

插件本身不实现文档生成算法；编译裁决与执行委托给 `CodeWiki_Generation_Engine_Pipeline`，检索、质量门、任务持久化与 vendored FSoft 平台能力委托给 `Workspace_Search,_Quality,_and_Vendored_FSoft_Platform`。本模块只关心「如何被宿主装载、如何被调用、如何被操作与观测」。

模块由三个文件构成：

| 文件 | 半边 | 职责 |
| --- | --- | --- |
| [cordis.patch.yml](cordis-patch-yml.md) | 宿主装载 | bundle patch 清单，以 `insert id: codewiki` 注册插件服务，并约定 `codewiki` 配置命名空间 |
| [index.js](index-js.md) | 宿主半侧（Node） | 插件主入口：`Config` schema、`apply(ctx, config)`、四个工具、`createJobService` 任务机、六个回环 HTTP 端点、`autoScan` 自动调度、自动提交与系统提示注入 |
| [client.js](client-js.md) | 浏览器半侧（Web） | 经 `window.__ModuleLoader__.load` 注册，向宿主注入设置卡片 `CodewikiCard`、侧边栏面板 `CodewikiPanel` 与仓库总览 `ReposTab` |

## 架构总览

三层结构：`cordis.patch.yml` 决定插件如何被宿主发现与装载；`index.js` 把宿主服务（`tools`、`webServer`、`llm`、`workspaceRegistry`、`configEditor`、`userQuestions`、`schedule`、`systemPrompt`）与插件能力桥接；`client.js` 通过 `configForms` 与 `/api/codewiki/*` 与本机后端交互。

```mermaid
flowchart TB
  subgraph PKG["插件包 @ikliml666/dsh-codewiki"]
    PATCH["cordis.patch.yml 装载清单"]
    HOST["index.js 宿主半侧与命令控制器"]
    UI["client.js 浏览器半侧 UI"]
  end

  subgraph DSH["DSH 宿主服务"]
    CTX["cordis 服务图 / Config"]
    TOOLS["tools 注册表"]
    WEB["webServer 回环路由"]
    FORMS["configForms 命名空间 codewiki"]
    SLOTS["slots / locale"]
    LLM["llm 模型服务"]
    MISC["workspaceRegistry / configEditor / userQuestions / schedule / systemPrompt"]
  end

  subgraph DOWN["下游模块"]
    ENGINE["CodeWiki_Generation_Engine_Pipeline<br/>runNativeJob 与 Python 引擎"]
    SEARCH["Workspace_Search<br/>检索工具 / 质量门 / job-store"]
    STORE["jobs.json 与 NDJSON 引擎日志"]
  end

  PATCH -->|"insert id=codewiki"| CTX
  CTX --> HOST
  UI -->|"window.__ModuleLoader__.load"| SLOTS
  UI <-->|"读写配置快照"| FORMS
  UI -->|"GET / POST /api/codewiki/*"| WEB
  WEB --> HOST
  HOST -->|"注册 cw / generate / update / progress"| TOOLS
  TOOLS -->|"模型调用"| HOST
  HOST --> LLM
  HOST --> MISC
  HOST -->|"任务提交与进度收割"| ENGINE
  HOST -->|"搜索工具与任务持久化"| SEARCH
  HOST --> STORE
```

### 组件分工

- **装载与配置**：`cordis.patch.yml` 仅保留 `config: {}`，默认值统一由 `index.js` 的 `Config` 提供；`apply` 启动时调用 `warnRetiredConfigKeys` 对升级遗留的废弃键告警。`id: codewiki` 在 `insert` 条目、profile 覆盖条目、设置表单与工具路由之间保持一致。
- **命令控制器**：`index.js` 向 `tools` 注册四个工具——`cw`（Rust CLI 薄封装）、`codewiki_generate` 与 `codewiki_update`（提交制编译，含排除清单、首次编译确认、worktree/主分支/空壳闸门）、`codewiki_progress`（只读进度视图）。`cwd` 统一经 `normalizeCwd` 归一化。
- **任务机**：`createJobService` 以 10s 节拍推进任务状态，承担项目闸门（`serialProjects` / `parallelProjects`）、原生执行器启停与收割、取消传播、429 限流接力、多实例合并与孤儿接管；`jobSummary` 是面板与 `codewiki_progress` 共用的视图投影。
- **本机后端**：`installWebServer` 注册六个 `auth: 'anonymous'` 且由回环 guard 守卫的端点：`/api/codewiki/jobs`、`/api/codewiki/repos`、`/api/codewiki/logs`、`/api/codewiki/models`、`/api/codewiki/model-efforts`、`/api/codewiki/control`。
- **自动调度与产物入库**：`autoScan` 定时遍历已知仓库，遵守 `workspaceOnly`、`excludePaths`、`mainBranchOnly`、空壳判定与 `partial` 暂停判据；`autoCommitWiki` 把 `.codewiki/` 与 `CodeWiki.md` 的提交责任从会话模型收归插件；`syncDirtyCleaners` 同步脏工作区清理定时任务。
- **浏览器 UI**：`client.js` 注册两个插槽——`plugins.item`（`CodewikiCard` 设置表单，500ms 防抖自动保存并经 `SAVE_KEYS` 生成差异 ops）与 `main` + `sidebar.panellist`（`CodewikiPanel` 三页签：总览 `ReposTab`、任务列表、设置）；任务页 2s 轮询、总览页 10s 轮询，阶段分段带与吞吐徽标均基于宿主返回的 `jobSummary` 计算。

### 典型交互时序

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户
  participant UI as client.js 面板与设置卡片
  participant W as index.js webServer 路由
  participant S as JobService
  participant E as runNativeJob 与 Python 引擎

  U->>UI: 修改设置或点击确认编译、取消、排除
  UI->>W: POST /api/codewiki/control compile 或 confirm 或 cancel 或 refresh
  W->>S: submit 或 cancel 或清理总览缓存
  S->>E: startNativeRun 启动原生执行器
  E-->>S: onProgress 阶段、百分比、篇数与 EngineResult
  S->>S: 收割终态、自动提交、写入仓库外更新记录

  loop 任务页激活时每 2000ms
    UI->>W: GET /api/codewiki/jobs
    W->>S: list({ panel: true })
    S-->>UI: jobSummary 数组与 queueAhead
  end

  loop 总览页每 10000ms
    UI->>W: GET /api/codewiki/repos
    W-->>UI: 仓库状态、lastJob 与调度统计（可能 stale=true）
  end

  UI->>W: GET /api/codewiki/models 与 /api/codewiki/model-efforts
  W-->>UI: 模型目录与可选思考程度档位
```

## 关键集成约定

- **原生引擎唯一通道**：`nativeEngine` 关闭或不支持的 `scope` 会直接失败，不会静默回退到旧实现；引擎进程子环境中只放入占位 key，真实凭证不经子进程或日志。
- **配置热生效**：`Config` 字段均为 `volatile()`，可经 `cordis.patch.yml` 覆盖条目或 `CodewikiCard` 的 `configForms.mutate` 即时生效；修改 `cordis.patch.yml` 本身需重启宿主。
- **首次编译不代用户决策**：自动调度对无任务历史且无 wiki 的仓库只登记 `pendingConfirm`；用户通过面板「确认编译」或「排除」表态后才继续。
- **取消不吞产物**：取消只终止引擎进程树，已启动的 apply 事务照常完成，终态按真实 `EngineResult` 收割；半成品绝不推进基线。
- **安全边界**：HTTP 端点仅允许回环地址，非回环写 `403`；`workspaceOnly` 过滤在面板、总览与自动调度之间共用同一清单。

## 核心组件文档

本模块的详细文档：

- [cordis.patch.yml](cordis-patch-yml.md)：bundle 装载清单、两种安装方式（bundle 依赖与 `file:///` 直挂）、`id: codewiki` 与裸包名约束、配置覆盖与废弃键诊断。
- [index.js](index-js.md)：`Config` schema、四个工具与闸门逻辑、`createJobService` 任务机、六个 HTTP 端点、自动调度、自动提交与系统提示注入。
- [client.js](client-js.md)：插槽挂载与生命周期、`CodewikiCard` 设置表单与模型目录联动、`CodewikiPanel` 任务分组与阶段进度算法、`ReposTab` 仓库总览、样式主题约定。

相关模块文档：

- [CodeWiki_Generation_Engine_Pipeline.md](codewiki-generation-engine-pipeline.md)：`runNativeJob` 裁决链、变更集采集、LLM 桥、质量门、落地器与原生引擎八段契约，是 `nativeStage` / `nativePercent` 与终态结果的数据来源。
- [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform.md](workspace-search-quality-and-vendored-fsoft-platform.md)：检索工具、任务持久化（`job-store`、`job-logs`）、更新记录、质量门与 vendored FSoft 平台能力。