# dsh-codewiki 仓库概览

## 用途

`dsh-codewiki` 是面向 DeepSeek Harness（DSH）的 CodeWiki 扩展与原生生成平台，包名为 `@ikliml666/dsh-codewiki`。它以 `git CLI` 的 committed / staged / unstaged / untracked 变化证据为输入，编排宿主模型桥、Python 薄入口与 vendored FSoft 引擎，把生成结果映射到 `CodeWiki.md` 与 `.codewiki/`，并通过契约、质量门、写集封闭、`restorePre` 回滚与终态裁决避免脏库和误报 `done`。同时，它提供扩展设置、命令控制、任务调度、面板 UI、工作区检索与 `codewiki_search` / `codewiki_read`。

## 端到端架构

图 1：宿主装载、原生生成流水线与工作区底座的端到端架构。

```mermaid
flowchart TB
  subgraph HOST["宿主与集成层"]
    PATCH["cordis.patch.yml<br/>声明 id: codewiki 与 @ikliml666/dsh-codewiki"]
    IDX["index.js<br/>Config、命令控制器、createJobService 与 installWebServer"]
    UI["client.js<br/>CodewikiCard、CodewikiPanel、ReposTab 与 PanelIcon"]
  end

  subgraph PIPELINE["CodeWiki_Generation_Engine_Pipeline"]
    CS["engine_change_tracking<br/>四路源码变更采集与降级信号"]
    NR["engine_3_native_run<br/>runNativeJob 与终态裁决"]
    BR["llm-bridge.js<br/>127.0.0.1 loopback 模型桥"]
    PC["engine_protocol_client<br/>JSON-lines 协议客户端"]
    EP["engine_4_entry_protocol<br/>entry.py 协议流"]
    PYENG["vendored FSoft<br/>CLIDocumentationGenerator"]
    OV["engine_4_output_validation<br/>产物校验"]
    MP["mapping.js<br/>FSoft docs 到写集描述"]
    AG["engine_article_governance<br/>文章契约与围栏修复"]
    AP["engine_apply_plan<br/>写集封闭、回滚与原子落地"]
  end

  subgraph BASE["Workspace_Search,_Quality,_and_Vendored_FSoft_Platform"]
    E5["engine_5<br/>增量续跑、运行护栏、质量门与持久化"]
    SEARCH["search<br/>分析、排序、分页、引用与上下文信号"]
    FSOFT["fsoft-engine<br/>可信 venv、离线回归、图探针与运行期检索"]
  end

  GIT["git CLI<br/>committed / staged / unstaged / untracked"]
  LLM["宿主 llm.stream 与真实凭证"]
  FS["仓库文件系统与 CLI<br/>CodeWiki.md / .codewiki/ / cw / git"]
  AGENT["DSH 代理"]

  PATCH --> IDX
  PATCH --> UI
  UI -->|"configForms.mutate 与回环端点"| IDX
  IDX -->|"createJobService 注入 llm、config、signal"| NR
  GIT -->|"变化证据"| CS
  CS -->|"ChangeSet 与降级信号"| NR
  NR -->|"startLlmBridge"| BR
  BR -->|"GenerateOptions 子集"| LLM
  NR -->|"runEngine 发送单行 JSON 请求"| PC
  PC -->|"stdin 一行 JSON 请求"| EP
  EP -->|"action_generate / action_update"| PYENG
  PYENG -->|"POST /v1/chat/completions"| BR
  EP -->|"hello / progress / result"| PC
  NR -->|"validateOutput / proofreadPages"| OV
  NR -->|"mapFsoftOutput"| MP
  NR -->|"inspectArticle / repairFences"| AG
  OV -->|"problems 与写集计划"| E5
  MP -->|"写集描述"| E5
  AG -->|"文章契约"| E5
  E5 -->|"质量门裁决"| AP
  AP -->|"原子写盘 / cw index / 基线 / 提交"| FS
  IDX -->|"搜索工具与系统提示"| SEARCH
  FSOFT -->|"codewiki_search / codewiki_read"| AGENT
  SEARCH -->|"排序、分页与引用"| FSOFT
  FS -->|"工作区结构分析"| SEARCH
```

图 2：从宿主启动到编译落地与检索读取的主要链路。

```mermaid
sequenceDiagram
  actor U as "用户"
  participant P as "cordis.patch.yml"
  participant H as "dsh 宿主"
  participant I as "index.js"
  participant C as "client.js"
  participant J as "JobService 与 runNativeJob"
  participant E as "entry.py 与 FSoft 引擎"
  participant G as "质量门、文章治理与 applyNativeOutput"
  participant FS as "仓库文件系统与 CLI"
  participant S as "codewiki_search 与 codewiki_read"

  U->>H: 启动 dsh
  H->>P: 合并随包装载清单
  P-->>H: insert id: codewiki
  H->>I: 装载 Config 与 apply(ctx, config)
  I-->>H: 注册命令、任务机、六个回环端点与自动调度
  H->>C: 激活浏览器半侧 client.js
  U->>C: 编辑设置或打开侧边栏面板
  C->>I: GET /api/codewiki/models、/api/codewiki/repos、/api/codewiki/jobs 或 POST /api/codewiki/control
  I->>J: runNativeJob 注入 llm config signal
  J->>E: 通过 JSON-lines 协议启动原生编译
  E-->>J: hello progress result
  J->>G: validateOutput、mapFsoftOutput、inspectArticle 与 GateReport
  G->>FS: capturePre 后原子写盘或 restorePre 回滚
  G->>FS: cw index 与 cw meta update 后 doCommit
  U->>S: 在 DSH 代理中检索与读取
  S-->>U: 返回分页命中、安全 ref 与读取窗口
```

## 核心模块文档

| 顶层模块文档 | 覆盖范围 |
| --- | --- |
| [CodeWiki_Generation_Engine_Pipeline.md](CodeWiki_Generation_Engine_Pipeline.md) | 原生生成引擎流水线：变更采集、跨进程契约、模型桥、单次编译编排、Python 入口、产物校验与原子落地。 |
| [Extension_UI,_Command_Controller,_and_Host_Integration.md](Extension_UI,_Command_Controller,_and_Host_Integration.md) | 扩展 UI、命令控制器与宿主集成：`cordis.patch.yml`、`index.js`、`client.js` 的装载、配置、命令、任务机、回环端点与面板。 |
| [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform.md](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform.md) | 工作区检索、质量门与内置 FSoft 平台：`engine_5` 的运行保障、采用门与检索支撑，以及 `fsoft-engine` 的可信环境、离线回归、图探针和运行期检索。 |

## 构建、测试、打包与运行

项目运行时由 `cordis.patch.yml` 声明随包装载入口，DSH 宿主启动 `@ikliml666/dsh-codewiki` 后装载 `index.js` 并激活 `client.js`；`index.js` 注册 `cw`、`codewiki_generate`、`codewiki_update`、`codewiki_progress`、`createJobService` 与回环端点，进而调用 `runNativeJob` 驱动原生编译。构建、打包、发布清单、可信环境与测试验证的具体步骤由以下模块文档覆盖：

| 关注点 | 对应文档 |
| --- | --- |
| 随包装载与配置入口 `cordis.patch.yml` | [cordis.patch.yml.md](Extension_UI,_Command_Controller,_and_Host_Integration/cordis.patch.yml.md) |
| 宿主运行入口、命令控制器与回环端点 `index.js` | [index.js.md](Extension_UI,_Command_Controller,_and_Host_Integration/index.js.md) |
| 浏览器半侧设置与面板 `client.js` | [client.js.md](Extension_UI,_Command_Controller,_and_Host_Integration/client.js.md) |
| 打包清单 `package.json`、原生引擎环境脚本 `tools/fsoft-engine/setup-env.sh` 与更新记录 | [更新记录、终态裁决与原生引擎打包环境](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine/fsoft-engine_update_record_and_packaging.md) |
| 离线回归与无模型验证 | [内置 FSoft 回归验证套件](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine/fsoft-engine_vendored_regression.md) 与 [图性能与正确性探针套件](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine/fsoft-engine_graph_probes.md) |