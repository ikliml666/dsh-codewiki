# dsh-codewiki 仓库总览

`dsh-codewiki` 是一个运行在 **cordis** 宿主上的文档编译插件：它把「为仓库生成/更新一份结构化的中文代码 wiki」这件事，封装成一条可提交、可取消、可跨实例协调、可复盘的编译任务。插件本体（Node.js 侧）负责界面、任务编排、结果裁决与落地；真正做图分析、聚类与文章写作的，是 vendored 在 `vendor/fsoft-codewiki` 下的 **FSoft Python 引擎**，通过 JSON-lines 子进程协议与本地 OpenAI 兼容桥与宿主协作。

仓库的核心主张不是「能生成文章」，而是**不许出现假绿**：引擎报成功不等于交付完成，有产物不等于完整，`partial` 不允许被洗白成 `done`，半成品也不允许推进编译基线。

---

## 1. 端到端架构

整个仓库可以看作四条自上而下的链路：**用户界面与任务编排** → **引擎运行时与平台基础** → **文档分析与规划** → 写盘与提交；外加一条旁路的**引擎验收与诊断**，只在开发与验收阶段使用。

```mermaid
flowchart TB
  subgraph UI["用户界面与任务编排"]
    CL["client.js 设置卡片与侧边栏面板"]
    IDX["index.js apply(ctx, config)"]
    JOB["JobService 状态机与并发闸门"]
  end

  subgraph RUN["引擎运行时与平台基础"]
    EXEC["engine_runtime_execution 裁决链"]
    STATE["engine_runtime_state 受管状态与快照"]
    PY["engine_python_runtime entry.py 协议"]
    LB["engine_llm_bridges 本地模型桥"]
    CFG["build_and_config 打包与配置"]
  end

  subgraph ANA["文档分析与规划"]
    ART["article_processing 文章契约与修复"]
    CHG["change_tracking 变化集与 git 路径"]
    GATE["engine_planning 契约/质量门/校对/落地"]
  end

  subgraph VAL["引擎验收与诊断"]
    TST["fsoft_engine_validation 分析器回归"]
    PRB["fsoft_engine_probes 整图与性能探针"]
  end

  CL -->|"HTTP /api/codewiki/*"| IDX
  IDX --> JOB
  JOB --> EXEC
  EXEC -->|"spawn + JSON-lines"| PY
  LB -->|"HTTP 127.0.0.1"| PY
  EXEC --> STATE
  EXEC --> GATE
  CHG --> GATE
  ART --> GATE
  GATE -->|"写盘、cw index、基线、提交"| OUT[".codewiki/ 与 CodeWiki.md"]
  CFG -.->|"Config schema + liveConfig"| IDX
  CFG -.->|"解释器与入口"| PY
  TST -.-> PY
  PRB -.-> PY
```

三条提交通道（面板 HTTP 控制、会话模型调用工具、后台自动扫描）汇入同一个 `JobService`，因此幂等判定与并发闸门只实现一次；而终态由 `weakest()` 从 `cancelled < failed < partial < done` 中取最弱值，任何下游的降级都不会被上游的「成功」覆盖。

### 一次编译的完整往返

```mermaid
sequenceDiagram
  participant U as 用户
  participant P as CodewikiPanel
  participant S as JobService
  participant E as native-run.js
  participant PY as entry.py
  participant G as 质量门与落地器

  U->>P: 点击编译
  P->>S: POST /api/codewiki/control (action=compile)
  S-->>P: 返回 jobId，面板转为 2s 轮询
  S->>E: startNativeRun，注入 llm / chat / config
  E->>PY: spawn + 一行 JSON 请求
  PY-->>E: hello / progress / result 帧
  E->>G: 契约映射，采用门与跨页校对
  G-->>E: 裁决 writable / partial / failed
  G->>G: 写盘、cw index、基线、自动提交
  E-->>S: EngineResult，weakest() 取最弱终态
  P->>S: GET /api/codewiki/jobs 读到终态
```

任务提交后立即返回，编译在后台按 10s 节拍推进，界面按 2s 轮询读取裁剪后的 `jobSummary` 投影——这是「长任务」与「工具调用」之间的关键解耦，也解释了为什么端点必须裁剪 `nativeResult` 与 `nativeLogs`。

---

## 2. 核心模块文档

| 模块 | 定位 | 主要内容 |
| --- | --- | --- |
| [用户界面与任务编排](user_interface_and_job_orchestration.md) | 人能看见、能操作的那一层 | 浏览器侧三个挂载点、宿主侧 `apply()` 装配、`JobService` 任务状态机与并发闸门、6 个回环端点与 `jobSummary` 契约、任务现场持久化与孤儿接管 |
| [文档分析与规划](documentation_analysis_and_planning.md) | 引擎产出与仓库写入之间的裁决层 | 文章契约与存量修复、变化集与 git 路径处理、`EngineResult` 跨进程契约、采用门与基线评估、跨页死链校对、唯一写盘通道与站点回读 |
| [引擎运行时与平台基础](engine_runtime_and_platform_foundation.md) | 插件与 Python 引擎之间的地基 | 打包与装载契约、30 个配置键、`setup-env.sh` 环境复现、`runNativeJob` 裁决链、受管状态与工作区快照、`entry.py` 子进程协议、本地模型桥 |
| [引擎验收与诊断](engine_validation_and_diagnostics.md) | 开发期验收，不随包发布 | 单分析器语义回归与变异验证、真实仓库整图比对、耗时与并行收益探针、分层退出码 |

几个值得先记住的边界：**编排层不编译，运行时层不写盘，写盘只发生在落地器**。状态线（环境指纹、`engine-lock.json`、未消费凭据、临时 commit）不单独写盘，而是作为写集项与文章共享同一份 pre-image、同一次回滚、同一个自动提交。

---

## 3. 构建、运行与验证

仓库的构建与运行形态由三个制品固定：`package.json` 声明包清单与装载契约，`cordis.patch.yml` 以 insert 与同 id 覆盖语义注入插件与配置，`tools/fsoft-engine/setup-env.sh` 按冻结快照重建隔离的 Python venv 并用 `pip check` 反向验收。运行时行为由配置开关决定，例如 `nativeEngine` 控制是否走原生引擎、`nativeEnginePython` 显式指定解释器（刻意不做「找一个能用的 Python」的启发式）、`nativeEngineTimeoutMs` 的 0 值表示沿用默认的 180 分钟。

验收分两层：先用 [引擎验收与诊断](engine_validation_and_diagnostics.md) 中的分析器回归与探针脚本确认 vendored 引擎在优化后仍与上游快照逐项一致，再进入插件侧的端到端编译。探针不参与运行时，退出码分层（`0` 通过 / `1` 有差异 / `2` 判据未过 / `3` 环境问题），避免把「环境坏了」读成「代码没问题」。

打包范围、配置键全景、环境构建的三步流水与锁指纹规则，统一见 [build_and_config](engine_runtime_and_platform_foundation/build_and_config.md)，此处不再重复。

---

## 4. 贯穿全局的设计约束

- **判据同源**：文章契约、质量门、校对与存量体检共用同一套链接扫描规则与选项，避免同一终态里「门说零缺陷、体检说这篇坏了」并存。
- **错误与警告是行为分界**：`error` 级问题落盘即污染 wiki，必须拒写；`warning` 级不拒写，但终态降为 `partial` 且不推进基线。
- **修复优先于删除，泄漏页必须删**：格式缺陷可修，正文本身是提示回显或模型思考原文的页不可修。
- **拒绝必须可见**：非法裁剪根、未登记的问题类别与 blocker kind 一律抛错或进入终态，不允许静默跳过。
- **跨进程证据必须在独立进程中产生**：`codewiki` 一旦进入 `sys.modules`，同进程改 `sys.path` 不会切换实现，同源比对得到的「0 差异」不能作为证据。