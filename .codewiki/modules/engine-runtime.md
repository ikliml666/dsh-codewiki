---
title: 引擎运行时（Engine Runtime）
type: module
source_files:
  - lib/engine/client.js
  - lib/engine/manifest.js
  - lib/engine/native-run.js
  - lib/engine/native-state.js
  - lib/engine/output.js
  - lib/engine/process-tree.js
  - lib/engine/workspace-snapshot.js
tags: []
generated_by: fsoft-native
fsoft_page: engine_runtime_and_platform_foundation/engine_runtime.md
---
# 引擎运行时（Engine Runtime）

`engine_runtime` 是 dsh-codewiki 插件与上游 FSoft Python 引擎之间的**运行时层**。它负责把一次编译请求真正跑起来，并为「跨轮能不能做增量、产物对应代码的哪个状态」保存证据与凭据。它不实现聚类、图 diff 或文章写作（那是引擎的活），不读凭证、不连模型（那是 engine_llm_bridges 的职责），也不决定「能不能落盘」（质量门与落地器属于 [engine_planning](engine-planning.md)）。

模块由两条互相配合的主线组成，正好对应两个子模块：

| 主线 | 子模块 | 回答的问题 |
| --- | --- | --- |
| **执行**：起进程、说协议、判终态 | [engine_runtime_execution](engine-runtime-execution.md) | 这次编译到底算不算交付完成？失败能不能机读？ |
| **状态**：环境指纹、受管状态、工作区快照 | [engine_runtime_state](engine-runtime-state.md) | 跑的是哪个引擎？下一轮还能不能增量？本轮产物对应哪个 commit？ |

---

## 1. 架构总览

执行层被拆成**协议层 / 编排层 / 产物层**，三层的失败语义互不覆盖；状态层则作为「证据与凭据」被编排层调用，自身不启动进程、不写仓库文件（状态文件作为写集项交给落地器同事务落盘）。

```mermaid
flowchart TB
    subgraph UI["用户界面与任务编排"]
        JS["JobService / index.js<br/>任务调度与进度面板"]
    end

    subgraph RT["engine_runtime（本模块）"]
        subgraph EXEC["engine_runtime_execution"]
            NR["native-run.js<br/>runNativeJob 裁决链"]
            CL["client.js<br/>runEngine 进程与协议"]
            PT["process-tree.js<br/>进程树终止"]
            OUT["output.js<br/>产物解析与校验"]
        end
        subgraph STATE["engine_runtime_state"]
            MF["manifest.js<br/>doctor / engine-lock"]
            NS["native-state.js<br/>受管状态与增量凭据"]
            WS["workspace-snapshot.js<br/>工作区快照"]
        end
    end

    subgraph EXT["相邻模块"]
        PY["engine_python_runtime<br/>entry.py 子进程"]
        LB["engine_llm_bridges<br/>本地 OpenAI 兼容桥"]
        PLAN["engine_planning<br/>contract / quality-gate / apply-plan"]
        CS["change_tracking<br/>change-set.js 四路变化"]
    end

    JS --> NR
    NR --> CL
    CL --> PT
    NR --> OUT
    NR --> MF
    NR --> NS
    NR --> WS
    NR --> LB
    OUT --> PLAN
    NR --> PLAN
    CS --> NS
    CL -->|"JSON-lines over stdin/stdout"| PY
    LB -->|"HTTP 127.0.0.1"| PY
```

**关键设计取舍**：`client.js` 不知道「质量门」是什么，`output.js` 不知道「进程」是什么，`manifest.js` / `native-state.js` / `workspace-snapshot.js` 只依赖 Node 内置模块与 `lib/git-paths.js`。`native-run.js` 是唯一知道全局顺序的地方，因此每一层都可以被单独测试。

---

## 2. 一次编译的裁决链

`runNativeJob` 把整条链固定成一条直线，每一步的结论都**不能被下一步洗白**：环境校验 → 增量决议 → 水合 → 工作区快照 → 模型桥 → 引擎 → 质量门 → 落地器，最后由 `weakest()` 取最弱终态。

```mermaid
flowchart TD
    S["开始"] --> ENV["1) env：doctor + engine-lock 校验"]
    ENV -->|"probe-failed / drift / unhealthy"| F1["failed（不跑引擎）"]
    ENV -->|"match / absent / 仅 upstreamCommit 漂移"| INC["1.5) 增量决议<br/>change-set + 受管状态 + 基线可达性"]
    INC --> HYD["水合 docs（仅 update 决议）"]
    HYD --> SNAP["1.9) 工作区快照<br/>未提交改动合成临时 commit"]
    SNAP --> BR["2) 模型桥 startLlmBridge"]
    BR --> ENG["引擎：generate（全量）或 update（增量）"]
    ENG -->|"cancelled"| F2["cancelled"]
    ENG -->|"failed"| F3["failed"]
    ENG --> RAW["2.9) 原始树留档"]
    RAW --> PF["2.6) 语义校对（仅门报死链时）"]
    PF --> GATE["质量门 gateNativeOutput"]
    GATE --> CAP["3.5) 采集受管状态<br/>3.6) 首次落锁<br/>3.8) TechDocs 站点"]
    CAP --> ORPH["3.7) 孤儿页 / 残留页 / 废弃目录扫描"]
    ORPH --> APPLY["4) 落地器：写盘 → index → 基线 → 提交"]
    APPLY --> SYN["5) 严格合成终态：取最弱"]
    SYN --> E["EngineResult"]
```

终态强弱序为 `cancelled < failed < partial < done`，由 `RANK` 与 `weakest()` 实现。三条硬不变量：引擎的 `done` 不能替代质量门的判断；落地器说 `partial` / `failed`，终态就不许是 `done`（产物没入库就是没交付）；`failed` / `cancelled` / `partial` 一律不推进基线。

### 请求与响应的协议视角

```mermaid
sequenceDiagram
    participant NR as native-run.runNativeJob
    participant CL as client.runEngine
    participant RD as createProtocolReader
    participant PY as entry.py

    NR->>CL: engine 描述 + requestId + action + payload
    CL->>PY: spawn(detached) 并写一行 JSON + 换行
    CL->>PY: stdin.end()（EOF 即开始干活）
    PY-->>CL: hello（protocolVersion 校验）
    loop 引擎执行中
        PY-->>RD: progress 帧（含心跳）
        RD-->>NR: onProgress 增量推送
    end
    PY-->>RD: result 帧
    RD-->>CL: hasResult = true
    CL->>CL: 启动 resultGrace 计时器并收尾 stdout
    CL-->>NR: EngineResult（含 protocolViolations / stderrTail / durationMs）
```

---

## 3. 状态支柱与落盘事务

状态层的三个文件构成三条独立支柱，共享同一套落盘事务：锁正文与 `state.json` 都作为**写集项**交给落地器，与文章共享同一份 pre-image、同一次回滚、同一个自动提交。

```mermaid
flowchart LR
    subgraph ST["engine_runtime_state"]
        MF["manifest.js<br/>环境指纹 / engine-lock"]
        NS["native-state.js<br/>受管状态 / unconsumed"]
        WS["workspace-snapshot.js<br/>临时 commit"]
    end
    PY["Python venv + 上游 FSoft 源码"] --> MF
    GIT["git HEAD / index / objects"] --> WS
    DISK[".codewiki/_native-state/<br/>.codewiki/engine-lock.json"] --> NS
    MF -.->|"buildLockBody 进写集"| AP["apply-plan.js<br/>写集 + pre-image + 回滚 + 提交"]
    NS -.->|"state 文件进 extraFiles"| AP
    AP --> COMMIT["同一次提交"]
```

这样设计解决了两类历史缺陷：在 doctor 阶段或 apply 之后单独写锁，会让 `.codewiki/` 早于 `cw init` 存在、或留下未跟踪脏文件，导致首次编译整批回滚、无变化的一轮凭空产生一个 commit。此外，`idleRound`（引擎报 `no_change` + 变化集空 + 无跨轮未消费路径）会整体短路，不写文章、不写受管状态、不推进基线、不提交。

---

## 4. 失败模式速查

| 失败模式 | 检出位置 | 终态 |
| --- | --- | --- |
| 解释器 / 入口不存在（`ENOENT`） | `client.js` spawn-error | `failed` / `engine-missing` |
| 依赖不闭合、版本漂移 | `manifest.doctor` | `failed` / `engine-deps` |
| 超过 `timeoutMs`（默认 180 分钟）或无协议帧（默认 10 分钟） | `client.js` timeout / silence | 有产物 → `partial`；无 → `failed` |
| 用户取消 | `AbortSignal` | `cancelled`（迟到 result 记 `late-result` 丢弃） |
| 崩溃 / 正常退出但无 `result` | `client.js` | `failed` / `engine-crashed` 或 `engine-protocol` |
| 产物缺页 / 死链 / 空正文 | `output.js` → 质量门 | `partial` |
| 索引失败 / 基线失败 | `apply-plan.js` | `failed`（整体回滚） |

---

## 5. 核心组件文档

- [engine_runtime_execution](engine-runtime-execution.md) —— 执行通道总览：协议层、编排层、产物层的职责边界与失败语义。
  - [engine_runtime_execution_client](engine-runtime-execution-client.md) —— `client.js` 的六条协议不变量、静默检测、结果宽限与 partial 抢救；`process-tree.js` 的跨平台进程树终止。
  - [engine_runtime_execution_native_run](engine-runtime-execution-native-run.md) —— `runNativeJob` 的增量决议、环境硬门、同事务写入与终态合成。
  - [engine_runtime_execution_output](engine-runtime-execution-output.md) —— `collectOutput` / `validateOutput` / `buildWritePlan`，以及可机读的 `OUTPUT_PROBLEM_KINDS` 词表、`pageAliases` 与 `overviewStaleLinks`。
- [engine_runtime_state](engine-runtime-state.md) —— 跨轮持久化的全部「账」：`manifest.js` 的环境指纹与引擎锁、`native-state.js` 的受管状态与未消费凭据、`workspace-snapshot.js` 的工作区快照，以及 13 条关键不变量。

---

## 6. 相关模块

- [engine_python_runtime](engine-python-runtime.md) —— 子进程侧的 `entry.py` 协议、心跳、并行运行时与通道熔断
- engine_llm_bridges —— 引擎访问宿主模型的本地 OpenAI 兼容通道
- [engine_planning](engine-planning.md) —— `contract.js` 结果契约、`quality-gate.js` 质量门、`apply-plan.js` 落地器
- [change_tracking](change-tracking.md) —— `change-set.js` 的四路变化集采集
- [build_and_config](build-and-config.md) —— `nativeEnginePython`、`nativeEngineTimeoutMs`、`moduleConcurrency` 等执行层配置项的来源
- [engine_validation_and_diagnostics](engine-validation-and-diagnostics.md) —— `tools/fsoft-engine/` 下的探针与校验脚本