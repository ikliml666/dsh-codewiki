---
title: Extension_UI,_Command_Controller,_and_Host_Integration 概览
type: module
source_files:
  - client.js
  - cordis.patch.yml
  - index.js
tags: []
generated_by: fsoft-native
fsoft_page: Extension_UI,_Command_Controller,_and_Host_Integration.md
---
# Extension_UI,_Command_Controller,_and_Host_Integration 概览

## 模块定位

`Extension_UI,_Command_Controller,_and_Host_Integration` 是 `@ikliml666/dsh-codewiki` 插件与 DeepSeek Harness（DSH）宿主之间的**集成层**，包含三个文件，覆盖插件全生命周期的「装载 → 服务编排 → 界面呈现」三端：

- **`cordis.patch.yml`**：随包分发的 cordis bundle patch 清单，以 `insert` 条目声明 `id: codewiki`、`name: "@ikliml666/dsh-codewiki"`，是宿主发现并装载插件的唯一声明式入口，同时以注释记录配置命名空间与安装方式。
- **`index.js`**：宿主半侧主入口，负责配置 schema、四个模型可调用工具（命令控制器）、常驻编译任务机、本机回环 HTTP 后端、自动扫描调度、产物自动提交与会话系统提示。
- **`client.js`**：浏览器半侧的 UI 模块，注入设置表单与侧边栏面板，经 `configForms` 读写配置、经回环端点读取任务与仓库数据。

本模块**不实现文档生成算法**：编译执行与终态裁决委托给 [CodeWiki_Generation_Engine_Pipeline.md](codewiki-generation-engine-pipeline.md)，检索工具、质量门、任务持久化与 vendored 平台能力来自 [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform.md](workspace-search-quality-and-vendored-fsoft-platform.md)。

## 整体架构

```mermaid
flowchart TB
  subgraph PKG["npm 包 @ikliml666/dsh-codewiki"]
    PATCH["cordis.patch.yml 装载清单"]
    HOST["index.js 宿主半侧"]
    CLIENT["client.js 浏览器半侧"]
  end

  subgraph DSH["DSH 宿主"]
    LOADER["bundle 装载器与 cordis 服务图"]
    SERVICES["tools / webServer / llm / workspaceRegistry / configForms / slots / locale"]
    BROWSER["浏览器宿主页面"]
  end

  subgraph DOWNSTREAM["下游模块"]
    PIPELINE["CodeWiki_Generation_Engine_Pipeline runNativeJob 与原生引擎"]
    PLATFORM["Workspace_Search 检索 质量门 任务存储"]
  end

  PATCH -->|"insert id=codewiki"| LOADER
  LOADER --> HOST
  HOST --> SERVICES
  SERVICES -->|"工具注册 路由挂载 系统提示注入"| HOST
  HOST -->|"起进程 收进度 判终态"| PIPELINE
  HOST -->|"installSearchTools 与 job-store"| PLATFORM

  BROWSER --> CLIENT
  CLIENT -->|"slots / locale / configForms"| SERVICES
  CLIENT <-->|"/api/codewiki/jobs, repos, models, model-efforts, control"| HOST
```

## 宿主编排职责（`index.js`）

```mermaid
flowchart LR
  CFG["Config / liveConfig<br/>废弃键诊断"]
  TOOLS["cw / codewiki_generate<br/>codewiki_update / codewiki_progress"]
  SVC["createJobService<br/>任务机与项目闸门"]
  HTTP["installWebServer<br/>六个回环端点"]
  SCHED["autoScan 自动调度<br/>脏工作区清理同步"]
  COMMIT["autoCommitWiki<br/>系统提示与检索工具"]

  CFG --> TOOLS
  CFG --> SVC
  CFG --> HTTP
  CFG --> SCHED
  TOOLS -->|"submit / findActive"| SVC
  SVC -->|"jobSummary / progressView"| HTTP
  SVC -->|"runNativeJob"| COMMIT
  SCHED -->|"generateDef.execute"| TOOLS
  HTTP -->|"control cancel / compile / confirm / refresh"| SVC
```

要点包括：原生引擎为唯一编译通道；模型通道仅用宿主已注册 provider/model；`workspaceOnly`、`excludePaths`、`mainBranchOnly`、首次编译确认与顽固 `partial` 暂停等闸门在工具入口、任务机与自动调度三处保持一致；取消只终止引擎进程，落地事务照常完成，半成品绝不推进基线。

## 浏览器侧界面（`client.js`）

`client.js` 通过 `window.__ModuleLoader__.load` 注册，声明 `inject: ['slots', 'locale', 'configForms']`，并挂载两处界面：

1. `plugins.item`（`id = codewiki`）渲染设置卡片 `CodewikiCard`，含顶部分区导航、五项配置分区、500ms 防抖自动保存、`SAVE_KEYS` 白名单校验与模型目录联动。
2. `main` + `sidebar.panellist` 渲染侧边栏面板 `CodewikiPanel`，含「总览 / 任务 / 设置」三页签，任务页 2s 轮询 `/api/codewiki/jobs`，总览页 10s 轮询 `/api/codewiki/repos`，并实现六步阶段分段带、吞吐徽标与引擎日志折叠区。

样式完全基于宿主 `--dsw-alias-*` 变量，深浅主题无需额外适配。

## 组件文档参考

| 组件 | 文档 | 核心内容 |
| --- | --- | --- |
| 宿主入口与命令控制器 | [index.js.md](index-js.md) | `Config` schema、四个工具闸门、`createJobService` 任务机、六个 HTTP 端点、`autoScan` 调度、`autoCommitWiki` 与系统提示 |
| 浏览器 UI 与宿主集成 | [client.js.md](client-js.md) | `CodewikiCard` 设置表单与自动保存、`CodewikiPanel` 任务面板、`ReposTab` 仓库总览、阶段进度算法与宿主 API 契约 |
| bundle 装载清单 | [cordis.patch.yml.md](cordis-patch-yml.md) | `insert` 条目语义、`id` 与裸包名约束、bundle 依赖与 `file:///` 两种安装方式、配置整对象替换规则 |
| 编译引擎与阶段契约 | [CodeWiki_Generation_Engine_Pipeline.md](codewiki-generation-engine-pipeline.md) | `runNativeJob` 裁决链、原生引擎八段进度帧、LLM 桥、质量门与落地器，是 `nativeStage` / `nativePercent` 等数据来源 |
| 检索、持久化与平台底座 | [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform.md](workspace-search-quality-and-vendored-fsoft-platform.md) | `job-store` 持久化与孤儿接管、NDJSON 日志、`codewiki_search` / `codewiki_read` 工具、更新记录与 vendored FSoft 环境脚本 |