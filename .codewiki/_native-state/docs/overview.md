# dsh-codewiki 仓库概览

`dsh-codewiki` 是一个以 DeepSeek Harness（DSH）插件形态交付的工程文档生成与维护系统（包名 `@ikliml666/dsh-codewiki`）。它接收目标仓库的源码与文档变更，驱动一个随仓库引入的 FSoft Python 静态分析引擎完成编译，再经文章治理、质量门校验与原子落地，把结果写为仓库内的 `CodeWiki.md` 与 `.codewiki/` 产物，并同时提供工作区检索、引用读取、终态记录与浏览器侧面板。

整个仓库被划分为三层职责：**插件与宿主集成层**（配置 schema、四个命令控制器工具、任务机、回环 HTTP 端点、浏览器表单与侧边栏面板）、**原生编译流水线层**（变更采集 → 跨进程编译 → 产物校验 → 原子落地）以及**横向支撑平台层**（原生运行护栏、产物采用门、检索索引、可信 Python 环境与 vendored 引擎验证）。贯穿三层的主线是一组严格不变量：任何失败必须如实陈述为 `partial` 并附带契约化 `blockers`，不得把部分完成伪装成成功；质量门优先于引擎自身结论；只有质量门可入库且落地提交成立时才允许报告 `done`。

## 端到端架构

下图展示从宿主装载、命令触发、跨进程编译到产物落盘与后续检索的完整依赖关系。

```mermaid
flowchart TB
  subgraph HOST["DSH 宿主与浏览器界面"]
    PATCH["cordis.patch.yml<br/>insert id=codewiki 装载清单"]
    IDX["index.js 宿主半侧<br/>Config / 命令控制器 / JobService / HTTP 端点"]
    CLIENTJS["client.js 浏览器半侧<br/>CodewikiCard / CodewikiPanel / ReposTab"]
  end

  subgraph PIPE["CodeWiki_Generation_Engine_Pipeline 原生编译流水线"]
    RUN["engine_3_native_run<br/>native-run.js 编排与终态裁决"]
    STATE["engine_3_native_state<br/>跨轮受管状态"]
    CHANGE["engine_change_tracking<br/>四路变更集"]
    BOUND["engine_2<br/>contract / manifest / mapping 跨进程边界"]
    BRIDGE["engine_2 与 engine_3<br/>llm-bridge / openai-bridge"]
    PROTO["engine_protocol_client<br/>进程协议读数"]
    NATIVE["engine_4 原生引擎运行层<br/>entry.py / channel_breaker / output 校验"]
    GOV["engine_article_governance<br/>文章契约与修复"]
    APPLY["engine_apply_plan<br/>写盘 / 索引 / 基线 / 自动提交"]
  end

  subgraph WORK["Workspace_Search,_Quality,_and_Vendored_FSoft_Platform 支撑平台"]
    E5["engine_5_engine<br/>运行护栏与产物采用门 quality-gate.js"]
    SEARCH["search<br/>分析 / 排序 / 分页 / 哈希引用"]
    FSOFT["fsoft-engine<br/>vendored Python 引擎 / 可信环境 / 本地搜索 / 更新记录"]
  end

  OUT[".codewiki/ 与 CodeWiki.md 工作区产物"]

  PATCH -->|"启动装载"| IDX
  PATCH --> CLIENTJS
  CLIENTJS -->|"configForms 热生效与回环 HTTP 轮询"| IDX
  IDX -->|"runNativeJob 触发"| RUN
  IDX -->|"codewiki_search / codewiki_read"| SEARCH
  RUN --> CHANGE
  RUN --> STATE
  RUN --> BOUND
  RUN --> BRIDGE
  RUN --> PROTO
  PROTO -->|"stdin 单行 JSON"| NATIVE
  NATIVE -->|"POST /v1/chat/completions"| BRIDGE
  NATIVE -->|"stdout progress 与 result 帧"| PROTO
  NATIVE --> FSOFT
  FSOFT --> E5
  E5 -->|"GateReport / defects / baselineEligible"| RUN
  RUN --> GOV
  GOV --> APPLY
  STATE --> APPLY
  APPLY --> OUT
  SEARCH --> FSOFT
```

一次完整编译的主链路可以概括为：`index.js` 中的任务机调用 `runNativeJob`，先执行环境诊断（`doctor`）、引擎锁校验、受管状态读取与增量资格判定，再启动本机回环模型桥并把编译请求以 JSON-lines 协议送入 Python 入口；Python 引擎在运行过程中通过桥接的 OpenAI 兼容端点访问模型通道，异常时由通道熔断器中止；产物回到 Node 侧后先经输出事实采集与自洽校验，再交质量门与文章治理判定，最后由落地器在单一写集内完成写盘、索引、基线更新与自动提交。

```mermaid
sequenceDiagram
  participant J as index.js JobService
  participant N as native-run.js
  participant S as native-state.js
  participant P as entry.py
  participant B as llm-bridge.js
  participant G as quality-gate.js
  participant A as apply-plan.js

  J->>N: runNativeJob 启动
  N->>N: doctor 与 engine-lock 校验
  N->>S: readState、isUpdateEligible、hydrateDocsDir
  N->>B: startLlmBridge 生成 127.0.0.1 回环端点
  N->>P: 单行 JSON 请求，携带变更集与动作
  P->>B: 请求模型通道，携带一次性占位 key
  B-->>P: OpenAI 兼容响应
  P-->>N: progress 与 result JSON-lines 帧
  N->>G: gateNativeOutput 与文章契约检查
  G-->>N: report、defects 与 baselineEligible
  N->>S: captureDocsDir 生成新一轮状态
  N->>A: applyNativeOutput 提交写集
  A-->>N: applied、baseline、commit
  N-->>J: weakest 合成终态与判断依据
```

## 核心模块文档

| 模块文档 | 覆盖范围 |
| --- | --- |
| [CodeWiki_Generation_Engine_Pipeline](CodeWiki_Generation_Engine_Pipeline.md) | 原生编译流水线核心：`engine`（变更证据、进程协议读数、文章治理、原子落地）、`engine_2`（跨进程契约、环境指纹与锁、产物映射、LLM 桥）、`engine_3`（`native-run` 编排与终态裁决、跨轮受管状态、OpenAI 桥）、`engine_4`（Python 入口协议、通道熔断、输出校验与进程树终止） |
| [Extension_UI,_Command_Controller,_and_Host_Integration](Extension_UI,_Command_Controller,_and_Host_Integration.md) | 插件与宿主集成：`index.js` 宿主半侧（配置 schema、`cw` / `codewiki_generate` / `codewiki_update` / `codewiki_progress` 四个命令控制器、`createJobService`、六个回环 HTTP 端点、自动调度与自动提交）、`client.js` 浏览器半侧（设置表单、侧边栏任务面板、仓库总览）、`cordis.patch.yml` 装载协议 |
| [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform.md) | 横向支撑平台：`engine_5`（运行护栏、产物采用门与质量门、站点回读、作业持久化、检索分析/排序/分页/哈希引用）、`fsoft-engine`（可信环境构建、图探针与 vendored 回归验证、本地搜索与引用读取、更新记录与打包清单） |

各模块下的细粒度组件（如 [engine_change_tracking](CodeWiki_Generation_Engine_Pipeline/engine/engine_change_tracking.md)、[engine_protocol_client](CodeWiki_Generation_Engine_Pipeline/engine/engine_protocol_client.md)、[engine_article_governance](CodeWiki_Generation_Engine_Pipeline/engine/engine_article_governance.md)、[engine_apply_plan](CodeWiki_Generation_Engine_Pipeline/engine/engine_apply_plan.md)、[engine_3_native_run](CodeWiki_Generation_Engine_Pipeline/engine_3/engine_3_native_run.md)、[engine_3_native_state](CodeWiki_Generation_Engine_Pipeline/engine_3/engine_3_native_state.md)、[engine_3_openai_bridge](CodeWiki_Generation_Engine_Pipeline/engine_3/engine_3_openai_bridge.md)、[engine_4_entry_protocol](CodeWiki_Generation_Engine_Pipeline/engine_4/engine_4_entry_protocol.md)、[engine_4_runtime_patches](CodeWiki_Generation_Engine_Pipeline/engine_4/engine_4_runtime_patches.md)、[engine_4_output_validation](CodeWiki_Generation_Engine_Pipeline/engine_4/engine_4_output_validation.md)、[engine_5_engine](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5/engine_5_engine.md)、[search](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5/search.md)、[fsoft-engine_graph_probes](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine/fsoft-engine_graph_probes.md)、[fsoft-engine_vendored_regression](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine/fsoft-engine_vendored_regression.md)、[fsoft-engine_search](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine/fsoft-engine_search.md)、[fsoft-engine_update_record_and_packaging](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine/fsoft-engine_update_record_and_packaging.md)）在全仓库文档树中均有独立页面。

## 构建、运行与分发

本仓库为 Node ESM 插件包，随包分发一个 vendored 的 Python 静态分析引擎与配套环境构造脚本，没有独立的编译产物阶段：装载即运行。

- **运行环境与依赖清单**：`package.json` 声明运行环境约束、依赖白名单与随包脚本，是插件被宿主装载时的权威清单，详见 [fsoft-engine_update_record_and_packaging](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine/fsoft-engine_update_record_and_packaging.md)。
- **装载与部署方式**：宿主通过 `cordis.patch.yml` 的 `insert` 条目（`id: codewiki`，使用裸 npm 包名）装载插件，支持 bundle 依赖与 `file:///` 两种安装方式；`Config` 字段全部为 `volatile`，因此面板修改可热生效。详见 [cordis.patch.yml.md](Extension_UI,_Command_Controller,_and_Host_Integration/cordis.patch.yml.md) 与 [index.js.md](Extension_UI,_Command_Controller,_and_Host_Integration/index.js.md)。
- **Python 引擎环境构造**：`tools/fsoft-engine/setup-env.sh` 在仓库外构造冻结依赖的 venv 并预下载 tree-sitter grammar，保证原生引擎与验证脚本使用同一套可复现环境。详见 [fsoft-engine](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine.md)。
- **验证与回归**：等价性与性能由图探针脚本验证（[fsoft-engine_graph_probes](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine/fsoft-engine_graph_probes.md)），行为回归与变异元验证由 `test-vendored-analyzers.py`、`verify-vendored-analyzers.py` 承担（[fsoft-engine_vendored_regression](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine/fsoft-engine_vendored_regression.md)）；验证始终以独立子进程切换源码树，避免模块缓存导致空真结论。
- **产物分发形态**：生成的文档以 `CodeWiki.md` 与 `.codewiki/` 形式落地在目标仓库内，更新记录记录终态（`done` / `partial` / `failed` / `cancelled`）与是否可推进编译基线，详见 [fsoft-engine_update_record_and_packaging](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine/fsoft-engine_update_record_and_packaging.md)。