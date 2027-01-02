---
title: Extension_UI,_Command_Controller,_and_Host_Integration
type: module
source_files:
  - client.js
  - cordis.patch.yml
  - index.js
tags: []
generated_by: fsoft-native
fsoft_page: Extension_UI,_Command_Controller,_and_Host_Integration.md
---
## 模块用途

`Extension_UI,_Command_Controller,_and_Host_Integration` 是 `@ikliml666/dsh-codewiki` 与 DeepSeek Harness（DSH）宿主之间的集成层，由 [cordis.patch.yml.md](cordis-patch-yml.md)、[index.js.md](index-js.md) 与 [client.js.md](client-js.md) 三份核心文件组成。

它承担三类职责：

- **装载与配置入口**：`cordis.patch.yml` 通过 `- insert:` 声明 `id: codewiki`、`name: "@ikliml666/dsh-codewiki"` 与 `config: {}`，使宿主在启动时合并 bundle patch 并装载插件服务，实际 schema 与默认值由 `index.js` 的 `Config` 定义。
- **命令控制器与宿主服务**：`index.js` 定义 `Config` / `liveConfig`，注册 `cw`、`codewiki_generate`、`codewiki_update`、`codewiki_progress` 四个工具，运行 `createJobService` 与 `autoScan`，提供 `installWebServer` 的六个 `auth: 'anonymous'` 且仅回环可访问的端点，并注入 `installSearchTools` 与 `installUpdateReminder`。
- **浏览器半侧 UI**：`client.js` 通过 `window.__ModuleLoader__.load` 注册，借助 `slots`、`locale`、`configForms` 注入 `CodewikiCard`、`CodewikiPanel`、`ReposTab` 与 `PanelIcon`，经 `/api/codewiki/*` 读取任务、仓库总览与模型目录，并触发取消、编译、确认与排除操作。

模块本身不实现文档生成算法；编译执行与终态裁决委托给 [CodeWiki_Generation_Engine_Pipeline.md](codewiki-generation-engine-pipeline.md) 的 `runNativeJob` 裁决链与 FSoft Python 引擎，检索与质量门底座见 [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform.md](workspace-search-quality-and-vendored-fsoft-platform.md)。

## 架构总览

下图展示从 patch 装载到宿主服务、任务机、本机后端与浏览器 UI 的主要集成关系。

```mermaid
flowchart TB
  subgraph PKG["装载声明 cordis.patch.yml"]
    P1["package.json dsh.bundle.patch"]
    P2["cordis.patch.yml insert id=codewiki"]
    P3["dsh profile 同 id 覆盖条目"]
  end

  subgraph HOST["DSH 宿主与 index.js"]
    A1["index.js apply(ctx, config)"]
    A2["Config / liveConfig / retiredConfigKeys"]
    A3["四个工具 cw codewiki_generate codewiki_update codewiki_progress"]
    A4["createJobService 任务机与 jobSummary"]
    A5["installWebServer 六个本机回环端点"]
    A6["autoScan 自动调度与 installUpdateReminder"]
    A7["installSearchTools 会话检索"]
  end

  subgraph BROWSER["浏览器半侧 client.js"]
    U1["window.__ModuleLoader__.load"]
    U2["configForms 与 slots / locale"]
    U3["CodewikiCard 设置表单"]
    U4["CodewikiPanel / ReposTab / PanelIcon"]
  end

  subgraph DOWN["下游执行与存储"]
    E1["runNativeJob 裁决链与 FSoft Python 引擎"]
    S1["jobs.json repos.json NDJSON 日志与 git 仓库"]
  end

  P1 --> P2
  P3 --> A2
  P2 --> A1
  A1 --> A2
  A1 --> A3
  A1 --> A4
  A1 --> A5
  A1 --> A6
  A1 --> A7
  U1 --> U2
  U2 --> U3
  U2 --> U4
  U3 --> A2
  U3 --> A5
  U4 --> A5
  A5 --> A4
  A5 --> A6
  A4 --> E1
  A4 --> S1
```

运行时，设置修改经 `configForms.mutate(ops, revision)` 热生效，用户操作经 `POST /api/codewiki/control` 进入命令控制器与 `JobService`，面板通过 `/api/codewiki/jobs` 与 `/api/codewiki/repos` 轮询投影结果。

```mermaid
sequenceDiagram
  autonumber
  actor 用户
  participant UI as client.js 浏览器半侧
  participant H as DSH 宿主服务
  participant IDX as index.js 控制器与任务机
  participant ENG as runNativeJob 与 FSoft Python 引擎

  用户->>UI: 修改设置字段
  UI->>H: configForms.mutate(ops, revision)
  H->>IDX: liveConfig 热生效
  用户->>UI: 点击确认编译或取消
  UI->>H: POST /api/codewiki/control
  H->>IDX: generateDef.execute({ cwd, scope, confirmed: true }) 或 service.cancel(jobId)
  IDX->>ENG: startNativeRun 推进阶段并回报进度
  ENG-->>IDX: EngineResult 与阶段回调
  UI->>H: GET /api/codewiki/jobs 与 GET /api/codewiki/repos
  H->>IDX: service.list({ panel: true }) 与仓库总览
  IDX-->>UI: jobSummary 与 repos 快照
```

## 核心组件文档

| 文档 | 说明 |
| --- | --- |
| [cordis.patch.yml.md](cordis-patch-yml.md) | bundle 装载清单与配置入口：说明 `id: codewiki`、裸 npm 包名约束、`config: {}`、bundle 依赖与 `file:///` 直挂安装方式，以及 `codewiki` 配置命名空间。 |
| [index.js.md](index-js.md) | 插件主入口、命令控制器与宿主集成：覆盖 `Config`、`liveConfig`、四个工具、`createJobService`、`installWebServer`、`autoScan`、自动提交与系统提示注入。 |
| [client.js.md](client-js.md) | 浏览器半侧 UI 与宿主集成：覆盖 `CodewikiCard` 自动保存与模型目录联动、`CodewikiPanel` 任务展示、`ReposTab` 仓库总览，以及六个 `/api/codewiki/*` 端点的客户端用途。 |