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

本模块是 `@ikliml666/dsh-codewiki` 插件与 DeepSeek Harness（DSH）宿主之间的完整集成层，由三部分组成：宿主半侧入口 `index.js`、浏览器半侧界面 `client.js`，以及随包分发的装载清单 `cordis.patch.yml`。它不实现文档生成算法本身，而是负责把插件能力接入宿主服务图与界面插槽：定义配置 schema 与废弃键诊断、向 `tools` 服务注册 `cw`、`codewiki_generate`、`codewiki_update`、`codewiki_progress` 四个命令控制器工具、运行常驻编译任务机 `createJobService`、暴露六个仅回环可访问的面板 HTTP 端点、注入会话系统提示与检索工具、执行自动调度与产物自动提交；浏览器侧则经 `configForms` 读写配置、经回环 HTTP 端点读写任务与仓库总览数据，并把设置表单与侧边栏任务面板注入 DSH 宿主界面。真正的编译执行、阶段契约与终态裁决委托给 `CodeWiki_Generation_Engine_Pipeline`，检索与质量门底座由 `Workspace_Search,_Quality,_and_Vendored_FSoft_Platform` 提供。

## 架构总览

```mermaid
flowchart TB
  subgraph HOST["DSH 宿主 / cordis 服务"]
    CTX["cordis ctx"]
    LLM["llm 模型目录"]
    TOOLS["tools 注册表"]
    WEB["webServer 回环路由"]
    WR["workspaceRegistry"]
    CE["configEditor / userQuestions"]
    SP["systemPrompt"]
    SLOTS["slots / locale / configForms"]
  end

  subgraph PATCH["cordis.patch.yml"]
    INS["insert id=codewiki<br/>name=@ikliml666/dsh-codewiki"]
  end

  subgraph HOSTSIDE["宿主半侧 index.js"]
    CFG["Config schema / liveConfig / retiredConfigKeys"]
    CTRL["命令控制器<br/>cw / generate / update / progress"]
    SVC["createJobService 任务机"]
    HTTP["installWebServer 六个端点"]
    SCAN["autoScan 自动调度"]
    COMMIT["autoCommitWiki 产物提交"]
    REMIND["installSearchTools / installUpdateReminder"]
  end

  subgraph BROWSER["浏览器半侧 client.js"]
    CARD["CodewikiCard 设置表单"]
    PANEL["CodewikiPanel 侧边栏面板"]
    REPOS["ReposTab 仓库总览"]
  end

  subgraph ENGINE["下游模块"]
    RUN["runNativeJob 裁决链 / Python 引擎"]
    LIB["job-store / 检索 / 质量门"]
  end

  INS -->|"启动装载"| CFG
  CFG --> CTRL
  CFG --> SVC
  CFG --> HTTP
  CFG --> SCAN
  CFG --> COMMIT
  CFG --> REMIND
  CTX --> CFG
  LLM --> CTRL
  TOOLS --> CTRL
  WEB --> HTTP
  WR --> HTTP
  CE --> CTRL
  SP --> REMIND
  SLOTS --> CARD
  SLOTS --> PANEL
  PANEL --> REPOS
  CARD -->|"configForms.mutate 热生效"| CFG
  CARD -->|"GET /api/codewiki/models"| HTTP
  PANEL -->|"GET /api/codewiki/jobs 2s 轮询"| HTTP
  REPOS -->|"GET /api/codewiki/repos / POST control"| HTTP
  HTTP --> SVC
  HTTP --> SCAN
  CTRL --> SVC
  SVC --> RUN
  SVC --> COMMIT
  SCAN --> CTRL
  RUN --> LIB
  REMIND --> LIB
```

数据流围绕一条闭环展开：`cordis.patch.yml` 的 `insert` 条目以 `id: codewiki` 与裸 npm 包名让宿主在启动时装载 `index.js`，并触发浏览器侧 `client.js` 的激活扫描；`Config` 中的字段全部为 `volatile`，因此面板表单的 `form.mutate(ops, revision)` 与 profile 的同 id 覆盖条目都能热生效；任务机按 10s 节拍推进，面板仅在「任务」页激活时以 2s 轮询 `jobSummary`，总览页以 10s 轮询仓库快照并配合服务端 SWR 缓存与单飞刷新。

## 核心组件文档

| 文档 | 覆盖范围 |
| --- | --- |
| [index.js.md](index-js.md) | 宿主半侧：`Config` 与 `liveConfig`、`apply` 生命周期、四个命令控制器工具、`createJobService` 任务机与多实例安全、`autoCommitWiki` 与系统提示注入、`installWebServer` 六个回环端点、`autoScan` 自动调度与 `pendingConfirm`、关键设计约束 |
| [client.js.md](client-js.md) | 浏览器半侧：`apply(ctx)` 插槽注册与生命周期、`CodewikiCard` 七分区设置表单与防抖自动保存、模型目录与思考档位联动、`CodewikiPanel` 任务分组与阶段分段带算法、`ReposTab` 仓库总览与调度操作、样式主题约定 |
| [cordis.patch.yml.md](cordis-patch-yml.md) | 装载协议：bundle patch 的 `insert` 语义、bundle 依赖与 `file:///` 两种安装方式、`id` 一致性与裸包名约束、`codewiki` 命名空间设置项默认值与整对象覆盖规则 |

## 与其他模块的关联

- [CodeWiki_Generation_Engine_Pipeline.md](codewiki-generation-engine-pipeline.md)：原生引擎八段契约、`runNativeJob` 裁决链、LLM 桥与质量门结果，是任务机 `nativeStage` / `nativeStageTimings` / `nativePercent` 与面板阶段进度口径的数据来源。
- [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform.md](workspace-search-quality-and-vendored-fsoft-platform.md)：`job-store` 持久化与孤儿接管语义、NDJSON 引擎日志、检索工具与更新记录，以及 vendored FSoft Python 环境的构造与校验脚本。