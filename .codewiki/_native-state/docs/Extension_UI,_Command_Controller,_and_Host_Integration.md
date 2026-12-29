# Extension_UI,_Command_Controller,_and_Host_Integration 模块概览

## 模块定位

`Extension_UI,_Command_Controller,_and_Host_Integration` 是 `@ikliml666/dsh-codewiki` 与 DSH 宿主之间的集成边界：通过 `cordis.patch.yml` 声明服务装载与配置入口，通过 `index.js` 提供 `Config` schema、命令控制器、常驻任务机、本机面板后端、会话提示与自动调度，通过 `client.js` 将设置表单、侧边栏任务面板与仓库总览注入浏览器界面。本模块不实现文档生成算法，编译执行与终态裁决委托给 [CodeWiki_Generation_Engine_Pipeline.md](CodeWiki_Generation_Engine_Pipeline.md)，检索、质量门、持久化与工作区能力见 [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform.md](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform.md)。

## 模块结构与核心组件文档

| 文件 | 角色 | 文档 |
| --- | --- | --- |
| `cordis.patch.yml` | 声明式 bundle patch，插入 `id: codewiki` 与裸包名 `@ikliml666/dsh-codewiki`，记录安装方式与配置命名空间 | [cordis.patch.yml.md](Extension_UI,_Command_Controller,_and_Host_Integration/cordis.patch.yml.md) |
| `index.js` | 插件主入口，负责 `Config`、`apply(ctx, config)`、四个工具、`createJobService`、`installWebServer`、`autoScan`、`autoCommitWiki` 与会话集成 | [index.js.md](Extension_UI,_Command_Controller,_and_Host_Integration/index.js.md) |
| `client.js` | 浏览器半侧 UI，提供 `CodewikiCard`、`CodewikiPanel`、`ReposTab`、`PanelIcon`，通过 `configForms` 与本机端点驱动配置和数据展示 | [client.js.md](Extension_UI,_Command_Controller,_and_Host_Integration/client.js.md) |

## 架构总览

```mermaid
flowchart LR
  PATCH["cordis.patch.yml<br/>insert id: codewiki 与裸包名"]
  HOST["dsh / cordis 宿主"]
  CFG["index.js 配置与生命周期<br/>Config / apply"]
  TOOLS["命令控制器<br/>cw / codewiki_generate / codewiki_update / codewiki_progress"]
  SVC["createJobService 与 autoScan"]
  HTTP["installWebServer 六个回环端点"]
  SEARCH["会话集成<br/>搜索工具与系统提示"]
  UI["client.js 浏览器半侧<br/>CodewikiCard / CodewikiPanel / ReposTab / PanelIcon"]
  FORMS["configForms 命名空间 codewiki"]
  ENGINE["CodeWiki_Generation_Engine_Pipeline<br/>runNativeJob 与原生引擎"]
  STORE["持久化与日志"]

  PATCH -->|"服务装载与客户端激活"| HOST
  HOST --> CFG
  CFG --> TOOLS
  CFG --> SVC
  CFG --> HTTP
  CFG --> SEARCH
  CFG --> STORE
  UI -->|"读取与自动保存配置"| FORMS
  FORMS -->|"热生效"| CFG
  UI -->|"/api/codewiki/* 轮询与控制"| HTTP
  HTTP --> SVC
  TOOLS --> SVC
  SVC -->|"启动原生编译"| ENGINE
  SVC --> STORE
```

装载层要求 `name` 使用裸 npm 包名 `@ikliml666/dsh-codewiki`，以便 client 半边激活扫描装载 `client.js`。`index.js` 中的 `installWebServer` 注册 `/api/codewiki/jobs`、`/api/codewiki/repos`、`/api/codewiki/models`、`/api/codewiki/model-efforts`、`/api/codewiki/logs`、`/api/codewiki/control` 六个端点，声明 `auth: 'anonymous'` 并通过 `isLoopbackRequest` 守卫仅允许本机访问。

## 运行时数据流

```mermaid
sequenceDiagram
  autonumber
  actor U as 用户
  participant UI as client.js 界面
  participant F as configForms
  participant W as installWebServer 回环路由
  participant S as JobService 与 autoScan
  participant T as 四个宿主工具

  U->>UI: 修改设置或点击总览操作
  UI->>F: getSnapshot() 与 500ms 防抖后 mutate(ops, revision)
  F-->>UI: accepted 与新 revision
  U->>UI: 打开任务页与总览页
  UI->>W: GET /api/codewiki/repos
  W->>S: 读取仓库状态与调度统计
  S-->>W: repos 快照
  W-->>UI: repos 快照
  UI->>W: GET /api/codewiki/jobs
  W->>S: list({ panel: true })
  S-->>W: jobSummary 与 queueAhead
  W-->>UI: jobs 数组
  U->>UI: 点击取消、编译确认或排除
  UI->>W: POST /api/codewiki/control
  W->>S: cancel、compile、confirm、refresh
  T->>S: submit 或 findActive
  S-->>T: jobId 或进度
```

浏览器侧 `CodewikiCard` 以 `SAVE_KEYS` 白名单驱动自动保存，并与 `/api/codewiki/models`、`/api/codewiki/model-efforts` 联动模型目录与思考档位。`CodewikiPanel` 仅在任务页激活时轮询任务，总览页通过 `ReposTab` 展示仓库状态并触发确认、编译与排除操作；宿主侧由 `createJobService` 统一推进任务、收割结果并处理自动提交。

## 核心参考

- [cordis.patch.yml.md](Extension_UI,_Command_Controller,_and_Host_Integration/cordis.patch.yml.md)：装载协议、`id: codewiki` 一致性、bundle 与 `file:///` 装法、配置覆盖规则。
- [index.js.md](Extension_UI,_Command_Controller,_and_Host_Integration/index.js.md)：配置体系、命令控制器、任务机、HTTP 后端、`autoScan`、系统提示与自动提交。
- [client.js.md](Extension_UI,_Command_Controller,_and_Host_Integration/client.js.md)：设置表单、侧边栏面板、仓库总览、阶段可视化、模型目录联动与样式约定。