# dsh-codewiki 仓库概览

`dsh-codewiki` 是 `@ikliml666/dsh-codewiki` 的插件仓库，面向 DSH 宿主提供仓库文档自动生成、更新、检索与任务管理能力。仓库按三层协作：宿主扩展层负责配置表单、命令控制器、常驻任务机与浏览器面板；生成引擎层将 `git` 变更、原生 Python 引擎输出、质量门报告和跨轮受管状态收敛为 `.codewiki/` 写集与 `CodeWiki.md`；工作区与平台支撑层提供采用门、作业状态持久化、检索排序增强和内置 FSoft 平台验证。

## 端到端架构

宿主侧由 `cordis.patch.yml` 声明装载入口，`index.js` 提供 `Config`、`apply(ctx, config)`、`cw / codewiki_generate / codewiki_update / codewiki_progress` 四个工具、`createJobService` 与 `installWebServer` 六个本机回环端点；`client.js` 通过 `configForms`、`CodewikiCard`、`CodewikiPanel`、`ReposTab` 和 `PanelIcon` 注入设置与任务界面。作业进入 `runNativeJob` 后，经 `JSON-lines` 协议与 `entry.py` 协作，并由 `quality-gate.js`、`workspace-snapshot.js` 和 `apply-plan.js` 完成采用裁决与原子落地。

```mermaid
flowchart TB
  subgraph EXT["扩展与宿主集成"]
    PATCH["cordis.patch.yml<br/>声明 id: codewiki 与裸包名 @ikliml666/dsh-codewiki"]
    HOST["dsh / cordis 宿主"]
    CFG["index.js<br/>Config / apply / 命令控制器 / createJobService"]
    WEB["installWebServer<br/>六个本机回环端点"]
    UI["client.js<br/>configForms / CodewikiPanel / ReposTab"]
  end

  subgraph GEN["生成引擎流水线"]
    RUN["engine_3<br/>runNativeJob 裁决链"]
    PROTO["engine<br/>change-set.js / client.js / apply-plan.js"]
    BRIDGE["engine_2 与 engine_4<br/>llm-bridge.js / entry.py"]
  end

  subgraph PLAT["工作区检索、质量与内置 FSoft 平台"]
    GATE["engine_5<br/>quality-gate.js / workspace-snapshot.js"]
    SEARCH["fsoft-engine<br/>WorkspaceIndex / createSearchTools"]
    STATE["engine_5<br/>job-store.js / job-logs.js"]
    ENV["tools/fsoft-engine/setup-env.sh<br/>独立环境引导"]
  end

  NAT["原生 DSH grep / read"]
  OUT["最终产物<br/>.codewiki/ 与 CodeWiki.md"]

  PATCH -->|"服务装载与客户端激活"| HOST
  HOST -->|"应用配置与命令"| CFG
  CFG -->|"注册本机端点"| WEB
  UI -->|"读写配置与轮询控制"| WEB
  WEB -->|"投递作业与查询进度"| CFG
  CFG -->|"启动原生作业"| RUN
  CFG -->|"持久化任务状态"| STATE
  CFG -->|"调用本地检索"| SEARCH
  SEARCH -->|"新鲜度不足时回退"| NAT
  STATE -->|"路径、日志与幂等状态"| GATE
  RUN -->|"调用采用门与基线裁决"| GATE
  GATE -->|"GateReport"| RUN
  RUN -->|"启动协议客户端并按报告落地"| PROTO
  PROTO <-->|"JSON-lines 协议"| BRIDGE
  ENV -->|"复制冻结依赖"| BRIDGE
  PROTO -->|"预快照与原子落地"| OUT
```

图 1：从宿主装载、命令与面板到生成引擎、质量采用门和最终写集的端到端架构。

一次生成或更新作业的主链路如下：`runNativeJob` 组织原生运行，原生输出经 `quality-gate.js` 采用裁决后，再由 `apply-plan.js` 完成写盘、索引与基线推进。

```mermaid
sequenceDiagram
  autonumber
  actor U as "用户"
  participant UI as "client.js 浏览器界面"
  participant H as "index.js 与 createJobService"
  participant R as "native-run.js 裁决链"
  participant E as "entry.py 与 llm-bridge.js"
  participant G as "quality-gate.js"
  participant A as "apply-plan.js"

  U->>UI: 修改配置或点击编译、取消、排除
  UI->>H: 通过 /api/codewiki/control 提交控制
  H->>R: runNativeJob(repoRoot, scope, deps)
  R->>E: 启动原生引擎并转发 /v1/chat/completions
  E-->>R: hello, progress, result(JSON-lines)
  R->>G: gateNativeOutput(docsDir, repoRoot, consumedInputCommit)
  G-->>R: GateReport, outcome, baselineEligible
  R->>A: applyNativeOutput(report, extraFiles)
  A-->>H: 原子写集与终态证据
  H-->>UI: 任务、仓库与日志快照
```

图 2：一次生成或更新作业的运行时主链路，终态从严且只有采用门允许时推进基线。

关键设计约束包括：`lib/change-set.js` 合并 committed、staged、unstaged、untracked 四路改动，避免漏采；文章契约、质量门与 `apply-plan.js` 共用口径，阻止坏文章静默入库；`runNativeJob` 按 `cancelled < failed < partial < done` 合成最弱终态，`failed`、`cancelled`、`partial` 均不推进基线；`llm-bridge.js` 仅绑定 `127.0.0.1` 随机端口并使用占位 `key`，不读凭证文件、不转发 `Authorization`。

## 构建、测试、打包与运行

仓库工件包括 `package.json`、`cordis.patch.yml` 与 `tools/fsoft-engine/setup-env.sh`。本页不重复这些文件的逐项内容，按用途引用对应模块文档：

- 安装与装载：`cordis.patch.yml` 插入 `id: codewiki` 与裸包名 `@ikliml666/dsh-codewiki`，用于 DSH / cordis 装载与 client 半边激活；配置覆盖规则、bundle 与 `file:///` 装法见 [cordis.patch.yml.md](Extension_UI,_Command_Controller,_and_Host_Integration/cordis.patch.yml.md)。
- 运行入口：`index.js` 通过 `Config`、`apply(ctx, config)`、四个工具、`createJobService`、`installWebServer`、`autoScan` 与 `autoCommitWiki` 驱动作业；界面侧由 `client.js` 的 `configForms` 与 `/api/codewiki/*` 端点联动，见 [index.js.md](Extension_UI,_Command_Controller,_and_Host_Integration/index.js.md) 与 [client.js.md](Extension_UI,_Command_Controller,_and_Host_Integration/client.js.md)。
- 原生环境与打包：`tools/fsoft-engine/setup-env.sh` 在插件仓库外以 `--no-deps -c constraints.txt -r locked-requirements.txt` 精确复制冻结依赖；`package.json`、更新终态与打包引导见 [fsoft-engine/fsoft-engine_update_record_and_packaging.md](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine/fsoft-engine_update_record_and_packaging.md)。
- 验证与回归：vendored FSoft 探针、无模型图验收、中文空格 fixture、语义回归、变异验证以及图段正确性与性能探针见 [fsoft-engine/fsoft-engine_vendored_regression.md](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine/fsoft-engine_vendored_regression.md) 与 [fsoft-engine/fsoft-engine_graph_probes.md](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine/fsoft-engine_graph_probes.md)。

## 核心模块文档索引

| 顶层模块 | 文档 | 职责摘要 |
| --- | --- | --- |
| `Extension_UI,_Command_Controller,_and_Host_Integration` | [宿主集成概览](Extension_UI,_Command_Controller,_and_Host_Integration.md) | `cordis.patch.yml` 装载声明、`index.js` 命令与任务机、`client.js` 设置与面板 |
| `CodeWiki_Generation_Engine_Pipeline` | [生成引擎概览](CodeWiki_Generation_Engine_Pipeline.md) | `runNativeJob` 裁决链、四路变更采集、`JSON-lines` 协议、原子落地 |
| `Workspace_Search,_Quality,_and_Vendored_FSoft_Platform` | [支撑平台概览](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform.md) | `engine_5` 采用门与作业状态、`fsoft-engine` 本地检索与 vendored 回归 |

| 分片 | 子模块文档 |
| --- | --- |
| 宿主 | [cordis.patch.yml.md](Extension_UI,_Command_Controller,_and_Host_Integration/cordis.patch.yml.md)、[index.js.md](Extension_UI,_Command_Controller,_and_Host_Integration/index.js.md)、[client.js.md](Extension_UI,_Command_Controller,_and_Host_Integration/client.js.md) |
| 生成引擎 | [engine.md](CodeWiki_Generation_Engine_Pipeline/engine.md)、[engine_2.md](CodeWiki_Generation_Engine_Pipeline/engine_2.md)、[engine_3.md](CodeWiki_Generation_Engine_Pipeline/engine_3.md)、[engine_4.md](CodeWiki_Generation_Engine_Pipeline/engine_4.md) |
| 支撑平台 | [engine_5.md](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md)、[fsoft-engine.md](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine.md)、[engine_5/engine_5_quality_gate.md](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5/engine_5_quality_gate.md)、[engine_5/engine_5_workspace_search.md](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5/engine_5_workspace_search.md)、[fsoft-engine/fsoft-engine_search.md](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine/fsoft-engine_search.md)、[fsoft-engine/fsoft-engine_update_record_and_packaging.md](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine/fsoft-engine_update_record_and_packaging.md) |