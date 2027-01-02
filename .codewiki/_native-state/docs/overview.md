# dsh-codewiki 仓库概览

`dsh-codewiki` 是面向 DeepSeek Harness（DSH）的 CodeWiki 文档生成插件，以 npm 包 `@ikliml666/dsh-codewiki` 的形式分发。它把「在会话里让模型生成/更新仓库文档」这件需求，落成一条可观测、可取消、可回滚的跨语言编译通道：Node 宿主侧提供装载清单、命令控制器、任务机、回环 HTTP 后端与浏览器 UI；宿主再通过受管状态与本地 loopback 模型桥，驱动内置的 FSoft Python 引擎完成依赖图、聚类与文章生成，最后经质量门与原子落地器写入 `.codewiki/` 与 `CodeWiki.md`。

插件本身**不实现文档生成算法**：渲染与规划由 vendored FSoft 引擎承担，页面治理、写集封闭与落盘索引由引擎侧实现，工作区检索工具、任务持久化与质量裁决由平台侧提供。贯穿全仓库的设计取向是**让终态如实**——引擎自报成功不等于产物可用，产物可用不等于已入库，已入库不等于可以推进基线；任何降级、超时、协议破坏或部分完成都必须显式落入 `blockers`，而不是被合并成模糊的 `done`。

## 端到端架构

```mermaid
flowchart TB
  subgraph USER["用户与 DSH 宿主"]
    CHAT["会话中的模型工具调用"]
    BROWSER["浏览器宿主页面"]
    LOADER["cordis bundle 装载器"]
  end

  subgraph EXT["Extension_UI,_Command_Controller,_and_Host_Integration"]
    PATCH["cordis.patch.yml 装载清单"]
    HOST["index.js 宿主入口与命令控制器"]
    CLIENT["client.js 设置卡片与任务面板"]
  end

  subgraph PIPE["CodeWiki_Generation_Engine_Pipeline"]
    RUN["engine_3 runNativeJob 编排与受管状态"]
    BRIDGE["engine_2 llm-bridge loopback 模型桥"]
    CLI["engine 协议客户端与四路变更采集"]
    PY["engine_4 Python entry.py 与运行时补丁"]
    MAP["engine_2 FSoft docs 到写集映射"]
    GOV["engine 文章治理与质量门"]
    APPLY["engine apply-plan 原子落地"]
  end

  subgraph PLAT["Workspace_Search,_Quality,_and_Vendored_FSoft_Platform"]
    FORT["engine_5_engine 运行保障与采用门"]
    SEARCH["engine_5 search 检索支撑层"]
    FSOFT["fsoft-engine 内置平台、探针与回归套件"]
  end

  subgraph OUT["外部依赖与产物"]
    LLM["宿主 llm.stream 与真实凭证"]
    GIT["git 工作区与 cw CLI"]
    WIKI[".codewiki/ 与 CodeWiki.md"]
  end

  LOADER --> PATCH
  PATCH -->|"insert id=codewiki"| HOST
  BROWSER --> CLIENT
  CLIENT <-->|"六个回环 HTTP 端点"| HOST
  CHAT -->|"cw、codewiki_generate、codewiki_update、codewiki_progress"| HOST
  HOST -->|"submit 与 findActive"| RUN
  HOST -->|"job-store 持久化与孤儿接管"| FORT
  HOST -->|"installSearchTools"| SEARCH
  RUN --> BRIDGE
  RUN --> CLI
  CLI <-->|"JSON-lines 进程协议"| PY
  PY -->|"OpenAI 兼容请求"| BRIDGE
  BRIDGE --> LLM
  CLI -->|"committed、staged、unstaged、untracked"| GIT
  PY -->|"docs 树与 metadata"| MAP
  MAP --> GOV
  GOV --> FORT
  FORT -->|"GateReport"| APPLY
  APPLY -->|"写盘、cw index、基线与提交"| GIT
  GIT --> WIKI
  FSOFT -->|"冻结依赖、可信 venv 与运行期检索"| FORT
```

三个文档域的分工是：集成层（`cordis.patch.yml`、`index.js`、`client.js`）负责装载、配置、工具闸门、任务机和界面呈现；引擎流水线负责变更采集、模型桥、Python 引擎执行、产物映射、质量裁决与原子入库；平台层负责运行保障（增量续跑、护栏、作业持久化）、采用门、工作区检索支撑、离线回归与图探针套件。

## 一次编译的主链路

```mermaid
sequenceDiagram
  participant U as 用户与会话模型
  participant H as index.js 命令控制器
  participant J as createJobService 任务机
  participant R as engine_3 runNativeJob
  participant P as engine_4 Python 引擎
  participant B as engine_2 llm-bridge
  participant G as 采用门 quality-gate.js
  participant A as engine apply-plan 落地器

  U->>H: 调用 cw 或 codewiki_generate
  H->>J: 项目闸门通过后 submit 入队
  J->>R: 启动一次编译
  R->>R: 采集四路变更并水合受管状态
  R->>P: 交付 JSON 请求并进入八段进度帧
  P->>B: 发出 OpenAI 兼容的模型请求
  B->>B: 校验端点与方法后转发宿主 llm.stream
  B-->>P: 返回 chunk、状态与用量摘要
  P-->>R: 产出 docs 树、metadata 与 module_tree
  R->>G: 映射写集并渲染校验页面
  G-->>R: GateReport 含 defects、degradations、stale
  R->>A: 仅在基线可推进时落地写盘、索引与提交
  A-->>J: 落地结果与最弱合成终态
  J-->>U: 进度视图、llm 摘要与诚实终态
```

链路中的关键约束：变更采集必须覆盖 `committed`、`staged`、`unstaged`、`untracked` 四路，采集不完整时显式降级为全量而不是当作空变更；模型请求经只监听 `127.0.0.1` 随机端口、使用随机占位 key 的本机回环桥转发，真实凭证始终留在宿主 provider 内部；只有引擎完成、质量门许可且状态无漂移时，本轮受管状态才能成为下一轮基线，否则未消化变化经 `unconsumed` 带到下一轮。

## 核心模块文档

| 模块文档 | 说明 | 关键关注点 |
| --- | --- | --- |
| [CodeWiki_Generation_Engine_Pipeline](CodeWiki_Generation_Engine_Pipeline.md) | 原生编译流水线的引擎侧实现 | 版本化跨进程契约、loopback 模型桥、`runNativeJob` 编排与受管状态、Python 入口与运行时补丁、文章治理与 `apply-plan` 事务 |
| [Extension_UI,_Command_Controller,_and_Host_Integration](Extension_UI,_Command_Controller,_and_Host_Integration.md) | 插件与 DSH 宿主的集成层 | `cordis.patch.yml` 装载声明、四个模型可调用工具与闸门、`createJobService` 任务机、六个回环端点、`autoScan` 与自动提交、`client.js` 设置卡片与任务面板 |
| [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform.md) | 工作区检索、质量裁决与内置 FSoft 平台 | Python 增量续跑与运行护栏、采用门收敛规则、Git 路径与作业持久化、RRF 融合与游标分页、`codewiki_search` / `codewiki_read`、离线回归与图性能探针 |

按职责进一步细分的入口文档：

- 引擎流水线：[engine](CodeWiki_Generation_Engine_Pipeline/engine.md)、[engine_2](CodeWiki_Generation_Engine_Pipeline/engine_2.md)、[engine_3](CodeWiki_Generation_Engine_Pipeline/engine_3.md)、[engine_4](CodeWiki_Generation_Engine_Pipeline/engine_4.md)。
- 集成层与界面：[index.js](Extension_UI,_Command_Controller,_and_Host_Integration/index.js.md)、[client.js](Extension_UI,_Command_Controller,_and_Host_Integration/client.js.md)、[cordis.patch.yml](Extension_UI,_Command_Controller,_and_Host_Integration/cordis.patch.yml.md)。
- 平台与检索：[engine_5](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md)、[engine_5_engine](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5/engine_5_engine.md)、[search](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5/search.md)、[fsoft-engine](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine.md)。

## 构建、测试与部署

仓库的打包与依赖环境由少量声明式产物驱动：`package.json` 声明 npm 发布清单，`cordis.patch.yml` 描述宿主装载条目，`tools/fsoft-engine/setup-env.sh` 负责构建带锁定依赖的可信 Python venv。运行形态上，插件以 bundle patch 方式被宿主发现并装载；`file:///` 本地装载时需按清单规则对齐配置整对象替换语义。验收不依赖模型调用，以离线回归套件和图探针确认依赖图链路的语义等价性与性能收益。

- npm 发布清单、版本化更新记录与终态裁决、可信 venv 构建见 [fsoft-engine_update_record_and_packaging](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine/fsoft-engine_update_record_and_packaging.md)。
- 离线语义等价回归与定点变异验证见 [fsoft-engine_vendored_regression](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine/fsoft-engine_vendored_regression.md)。
- 图正确性与性能探针套件见 [fsoft-engine_graph_probes](Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine/fsoft-engine_graph_probes.md)。
- 插件安装方式与配置替换规则见 [cordis.patch.yml](Extension_UI,_Command_Controller,_and_Host_Integration/cordis.patch.yml.md)。