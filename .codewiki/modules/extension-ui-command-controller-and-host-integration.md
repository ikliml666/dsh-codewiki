---
title: Extension_UI,_Command_Controller,_and_Host_Integration 模块概览
type: module
source_files:
  - client.js
  - cordis.patch.yml
  - index.js
tags: []
generated_by: fsoft-native
fsoft_page: Extension_UI,_Command_Controller,_and_Host_Integration.md
---
# Extension_UI,_Command_Controller,_and_Host_Integration 模块概览

## 模块目的

`@ikliml666/dsh-codewiki` 的扩展 UI、命令控制器与宿主集成层负责把插件装配进 DeepSeek Harness（DSH），并提供从配置、命令调用、任务调度到面板展示的闭环。它由 `cordis.patch.yml`、`index.js`、`client.js` 三个核心文件组成：前者声明宿主装载入口，中间文件承担命令控制器与宿主集成，后者提供浏览器半侧的设置表单与侧边栏面板。

本模块不实现文档生成算法；编译裁决与执行委托给 `CodeWiki_Generation_Engine_Pipeline`，检索、质量门与持久化底座依托 `Workspace_Search,_Quality,_and_Vendored_FSoft_Platform`。

## 架构总览

图 1：装载、配置、命令控制与界面交互的整体架构。

```mermaid
flowchart LR
  subgraph SG1["宿主装载层"]
    A["装载清单 cordis.patch.yml insert id: codewiki"]
    B["dsh 宿主与 cordis 服务图"]
    C["浏览器半侧激活扫描"]
  end

  subgraph SG2["宿主半侧 index.js"]
    D["配置体系 Config / liveConfig / warnRetiredConfigKeys"]
    E["命令控制器 cw / codewiki_generate / codewiki_update / codewiki_progress"]
    F["任务机 createJobService 与 autoScan"]
    G["本机后端 installWebServer 六个回环端点"]
    H["宿主集成 autoCommitWiki / 搜索工具 / 系统提示"]
  end

  subgraph SG3["浏览器半侧 client.js"]
    I["设置表单 CodewikiCard"]
    J["侧边栏 CodewikiPanel / ReposTab / PanelIcon"]
    K["宿主能力 slots / locale / configForms"]
  end

  subgraph SG4["下游能力"]
    L["编译引擎 CodeWiki_Generation_Engine_Pipeline 与 runNativeJob"]
    M["工作区底座 Workspace_Search,_Quality,_and_Vendored_FSoft_Platform"]
    N["外部进程 cw CLI / git / Python 引擎"]
  end

  A --> B
  B --> D
  B --> C
  C --> I
  C --> J
  I --> K
  J --> K
  I -->|"configForms.mutate"| D
  I -->|"GET /api/codewiki/models 与 model-efforts"| G
  J -->|"GET /api/codewiki/jobs 与 /api/codewiki/repos"| G
  J -->|"POST /api/codewiki/control"| G
  D --> E
  D --> F
  D --> G
  E --> F
  G --> F
  F --> L
  F --> N
  H --> M
```

图 2：从宿主启动到面板渲染与任务推进的主要链路。

```mermaid
sequenceDiagram
  autonumber
  actor U as 用户
  participant P as cordis.patch.yml
  participant H as dsh 宿主
  participant I as index.js
  participant C as client.js
  participant R as runNativeJob

  U->>H: 启动 dsh
  H->>P: 合并随包装载清单
  P-->>H: insert id: codewiki, name: @ikliml666/dsh-codewiki
  H->>I: 装载 Config 与 apply(ctx, config)
  I-->>H: 注册四个工具、任务机、六个回环端点与自动调度
  H->>C: 激活浏览器半侧 client.js
  U->>C: 编辑设置或打开侧边栏面板
  C->>I: GET /api/codewiki/models、/api/codewiki/repos、/api/codewiki/jobs 或 POST /api/codewiki/control
  I->>R: 启动原生编译并接收进度帧
  R-->>I: EngineResult 与阶段进度
  I-->>C: jobSummary 与 repos 快照
```

## 核心组件文档

| 核心文件 | 作用 | 文档 |
| --- | --- | --- |
| `cordis.patch.yml` | 随包装载清单与配置入口；声明 `id: codewiki` 和裸包名 `@ikliml666/dsh-codewiki`，使宿主启动时装载 `index.js` 并激活浏览器半侧 `client.js`。 | [cordis.patch.yml.md](cordis-patch-yml.md) |
| `index.js` | 插件主入口、命令控制器与宿主集成；定义 `Config`，注册 `cw`、`codewiki_generate`、`codewiki_update`、`codewiki_progress`，实现 `createJobService`、`installWebServer`、`autoScan`、自动提交、搜索工具与系统提示集成。 | [index.js.md](index-js.md) |
| `client.js` | 浏览器半侧 UI；通过 `window.__ModuleLoader__.load` 注册，使用 `slots`、`locale`、`configForms` 注入 `CodewikiCard`、`CodewikiPanel`、`ReposTab`、`PanelIcon`，并轮询或提交回环端点。 | [client.js.md](client-js.md) |