# 用户界面与任务编排（user_interface_and_job_orchestration）概览

`user_interface_and_job_orchestration` 是 dsh-codewiki 插件中「人能看到、能操作」的那一层：它同时覆盖**浏览器侧界面**与**宿主侧入口**，把「用户点击一次编译」变成一条可持久化、可跨实例协调、可取消、可复盘的编译任务。

本模块只做装配与编排，不做编译的实质工作。文章生成、质量门、落地器在下层的 `engine_runtime` 与 `engine_planning` 中实现；本模块负责决定**何时提交、谁先跑、跑哪条通道、终态怎么判、界面怎么显示**。

---

## 1. 模块职责

| 职责 | 落点 |
| --- | --- |
| 渲染设置表单、侧边栏面板、仓库总览 | `client.js`（单文件，见 [client_ui](user_interface_and_job_orchestration/client_ui.md)） |
| 向 cordis 注册插件、工具、HTTP 端点、系统提示 | `index.js` 的 `apply(ctx, config)`（见 [plugin_entry](user_interface_and_job_orchestration/plugin_entry.md)） |
| 任务状态机、并发闸门、取消语义、节拍推进 | `JobService`（`submit` / `tick` / `cancel` / `list`） |
| 任务现场持久化、跨实例合并、日志与更新记录 | [job_management](user_interface_and_job_orchestration/job_management.md) |
| 自动调度与自动提交 | `autoScan` / `autoCommitWiki` |

两侧共用同一份任务投影 `jobSummary`：面板、`codewiki_progress` 工具与 `GET /api/codewiki/jobs` 都读它，因此「界面上看到的阶段」与「工具报的阶段」不会出现两种说法。

---

## 2. 模块架构

```mermaid
flowchart TB
  subgraph Browser["浏览器：client.js"]
    Card["CodewikiCard 设置卡片"]
    Panel["CodewikiPanel 侧边栏面板"]
    Repos["ReposTab 仓库总览"]
  end

  subgraph Host["宿主：index.js"]
    Apply["apply(ctx, config)"]
    Routes["installWebServer：/api/codewiki/*"]
    Tools["工具门面：cw / codewiki_generate / codewiki_update / codewiki_progress"]
    Svc["JobService：submit / tick / cancel / list"]
    Scan["autoScan 自动调度"]
    Commit["autoCommitWiki / commitHintText"]
  end

  subgraph Lower["下层模块"]
    NR["engine_runtime：native-run.js 裁决链"]
    JS["job_management：job-store / job-logs / update-record"]
    CS["change_tracking：change-set / git-paths"]
    NSTATE["engine_runtime_state：受管状态"]
  end

  Apply --> Tools
  Apply --> Routes
  Apply --> Scan
  Card -->|"GET models / model-efforts"| Routes
  Panel -->|"GET jobs + POST control"| Routes
  Repos -->|"GET repos + POST control"| Routes
  Routes --> Svc
  Tools --> Svc
  Scan --> Tools
  Svc --> NR
  Svc --> JS
  Svc --> CS
  NR --> NSTATE
  Svc --> Commit
```

三条通道并列进入同一个 `JobService`：用户在面板上点按钮（HTTP）、会话模型调用工具（tools）、后台定时扫描（autoScan）。三者的提交路径完全一致，因此幂等判定与并发闸门只需要实现一次。

### 一次编译的完整往返

```mermaid
sequenceDiagram
  participant U as 用户
  participant P as CodewikiPanel
  participant R as /api/codewiki/control
  participant S as JobService
  participant E as native-run.js

  U->>P: 点击编译或确认
  P->>R: POST { action: compile, cwd }
  R->>S: submit(kind, cwd, scope)
  S->>S: 闸门校验 + 幂等判定，落 submitting 占位
  S-->>P: 返回 jobId，面板改为 2s 轮询
  loop 每 10s 一次 tick
    S->>E: startNativeRun，注入 llm / chat / config
    E-->>S: onProgress：nativeStage / nativePercent
  end
  E-->>S: EngineResult：gate / apply / outcome
  S->>S: finishJob + saveRecord
  P->>R: GET /api/codewiki/jobs 读到终态
```

任务一旦提交就立即返回，编译在后台推进——这是「长任务」与「工具调用」之间的关键解耦。

---

## 3. 任务状态机

```mermaid
stateDiagram-v2
    [*] --> submitting
    submitting --> queued: 并发池已满
    submitting --> articles: 直接推进
    submitting --> failed: 模型或配置校验失败
    queued --> articles: 轮到本项目
    articles --> validate: 写作完成
    validate --> index
    index --> commit
    commit --> done
    articles --> partial: 有产物但完整性不成立
    validate --> partial
    articles --> failed: 无可交付成果
    articles --> cancelled: 用户取消
    done --> [*]
    partial --> [*]
    failed --> [*]
    cancelled --> [*]
```

需要区分两层阶段概念：

- **面板粗粒度阶段**（`queued / prepare / articles / validate / index / commit`）决定侧边栏步骤条；
- **引擎自报的八段阶段**（`env / graph / cluster / articles / proofread / validate / index / baseline / commit`）另存 `nativeStage`，并按段累计 `nativeStageTimings`。

四个终态中只有 `done` 允许推进编译基线，`partial` / `failed` / `cancelled` 一律不得——半成品入库会让下一轮的变更判定整体失真。

---

## 4. 核心子模块

| 子模块 | 实现 | 内容 |
| --- | --- | --- |
| [client_ui](user_interface_and_job_orchestration/client_ui.md) | `client.js` | 三个挂载点（设置卡片、侧边栏面板、入口图标）、进度计算口径、模型目录级联、2s/10s 轮询、中英词典与主题化样式 |
| [plugin_entry](user_interface_and_job_orchestration/plugin_entry.md) | `index.js` | 插件装配、`Config` / `liveConfig`、四个工具、`JobService`、6 个回环端点、原生通道三段执行、自动提交与自动调度 |
| [job_management](user_interface_and_job_orchestration/job_management.md) | `lib/job-store.js` 等 | 任务现场持久化、跨实例合并与心跳、孤儿任务接管、引擎日志落盘、可机读更新记录 |

---

## 5. 两侧的契约

界面与宿主之间只有一条契约：**6 个回环端点 + 一份 `jobSummary` 投影**。

| 端点 | 方法 | 消费方 | 周期 |
| --- | --- | --- | --- |
| `/api/codewiki/jobs` | GET | 侧边栏面板 | 2s |
| `/api/codewiki/repos` | GET | 仓库总览 | 10s（服务端 30s 缓存） |
| `/api/codewiki/models` | GET | 设置卡片 | 挂载时一次 |
| `/api/codewiki/model-efforts` | GET | 设置卡片 | 选型变化时 |
| `/api/codewiki/control` | POST | 面板与总览 | 按需（`cancel` / `compile` / `confirm` / `refresh`） |
| `/api/codewiki/logs` | GET | 客户端未调用 | — |

端点声明 `auth: 'anonymous'` 并配显式回环守卫（非回环请求 403）。`jobSummary` 会裁剪 `nativeResult`（只留 `outcome / stage / gate.outcome / apply.outcome`）并把 `nativeLogs` 截到最近 40 条——2s 轮询下，未裁剪的原始结构会让接口膨胀十几倍。

---

## 6. 与其他模块的关系

- 原生引擎裁决链与进程管理：[engine_runtime](engine_runtime_and_platform_foundation/engine_runtime.md)
- 跨轮受管状态与 workspace 快照：[engine_runtime_state](engine_runtime_and_platform_foundation/engine_runtime/engine_runtime_state.md)
- 模型目录与思考档位的宿主来源：[engine_llm_bridges](engine_runtime_and_platform_foundation/engine_llm_bridges.md)
- 变更采集与 git 路径处理：[change_tracking](documentation_analysis_and_planning/change_tracking.md)
- 质量门、落地器与结果映射：[engine_planning](documentation_analysis_and_planning/engine_planning.md)
- `package.json` 与 `cordis.patch.yml` 的安装与配置形态：[build_and_config](engine_runtime_and_platform_foundation/build_and_config.md)