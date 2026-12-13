# 引擎运行时执行（Engine Runtime Execution）

`engine_runtime_execution` 是 dsh-codewiki 原生引擎通道（native engine channel）里**「把一次编译真正跑起来」**的那一层。它位于 Node 插件进程与上游 FSoft Python 引擎之间，负责：启动受管子进程、按 JSON-lines 协议通信、把引擎输出归一成可机读的契约结果、解析与校验产物、并把「环境校验 → 增量决议 → 引擎 → 质量门 → 落地器」串成一条**终态不可被洗白**的裁决链。

本页描述整体架构与各子模块的职责边界；逐文件的实现细节见各子模块文档。

---

## 1. 模块定位与职责边界

### 1.1 它解决的问题

上游 FSoft-AI4Code/CodeWiki 是一个 Python 引擎（见 [engine_python_runtime](../engine_python_runtime.md)），它自己会聚类、做图 diff、写文章。插件侧真正需要关心的只有三件事：

1. **跨语言边界**：怎么把一次编译请求交给 Python，又怎么把它的输出变成一个上层能据以做决策的对象；
2. **裁决**：引擎说 `done` 到底算不算交付完成？（历史缺陷正是「引擎说 done 就 done，产物没入库也报完成」）
3. **失败可机读**：超时、卡死、取消、崩溃、协议破坏，都必须变成带错误码的失败对象，而不是一个模糊异常。

本模块刻意**不做**的事（写下来是为了防止它长成第二个引擎）：

- 不实现聚类、图 diff、文章写作——那是引擎的活；
- 不读凭证、不连模型——模型通道由 [engine_llm_bridges](../engine_llm_bridges.md) 单独提供；
- 不决定「能不能落盘」——质量门与落地器属于 [engine_planning](../../documentation_analysis_and_planning/engine_planning.md)；
- 不管理跨轮状态——`engine-lock.json`、`native-state`、工作区快照属于 [engine_runtime_state](engine_runtime_state.md)。

### 1.2 在整体系统中的位置

```mermaid
flowchart TB
    subgraph UI["用户界面与任务编排"]
        JS["JobService / index.js<br/>任务 tick 与调度"]
    end

    subgraph EXEC["engine_runtime_execution（本模块）"]
        NR["native-run.js<br/>runNativeJob 裁决链"]
        CL["client.js<br/>runEngine 进程与协议"]
        PT["process-tree.js<br/>进程树终止"]
        OUT["output.js<br/>产物解析与校验"]
    end

    subgraph STATE["engine_runtime_state"]
        MAN["manifest.js<br/>doctor / engine-lock"]
        NS["native-state.js<br/>受管状态与增量凭据"]
        SNAP["workspace-snapshot.js<br/>工作区快照 commit"]
    end

    subgraph BRIDGE["engine_llm_bridges"]
        LB["llm-bridge.js<br/>本地 OpenAI 兼容桥"]
    end

    subgraph PLAN["documentation_analysis_and_planning"]
        CT["contract.js<br/>结果契约"]
        GATE["quality-gate.js<br/>质量门"]
        APPLY["apply-plan.js<br/>落地器"]
        CS["change-set.js<br/>四路变化集"]
    end

    PY["engine_python_runtime<br/>entry.py 子进程"]

    JS --> NR
    NR --> CL
    CL --> PT
    NR --> OUT
    OUT --> GATE
    NR --> MAN
    NR --> NS
    NR --> SNAP
    NR --> CS
    NR --> LB
    NR --> GATE
    NR --> APPLY
    CL -->|"JSON-lines over stdin/stdout"| PY
    LB -->|"HTTP 127.0.0.1"| PY
    CT --> CL
    CT --> NR
```

### 1.3 四个核心文件与三个子模块

| 文件 | 核心导出 | 一句话职责 | 子模块文档 |
| --- | --- | --- | --- |
| `lib/engine/client.js` | `runEngine`、`createProtocolReader`、`ENGINE_PROTOCOL_VERSION` | Node ↔ Python 的薄适配层：起进程、写请求、读 JSON-lines、归一失败 | [engine_runtime_execution_client](engine_runtime_execution/engine_runtime_execution_client.md) |
| `lib/engine/process-tree.js` | `isAlive`、`terminateProcessTree` | 按平台终止整棵受管子进程树，避免孙进程变孤儿 | [engine_runtime_execution_client](engine_runtime_execution/engine_runtime_execution_client.md) |
| `lib/engine/native-run.js` | `runNativeJob`、`DEFAULT_ENGINE_TIMEOUT_MS`、`DEFAULT_UPDATE_OPTIONS` | 一次完整原生编译的编排与终态裁决 | [engine_runtime_execution_native_run](engine_runtime_execution/engine_runtime_execution_native_run.md) |
| `lib/engine/output.js` | `collectOutput`、`validateOutput`、`buildWritePlan`、`pageAliases`、`overviewStaleLinks` | 把 docs 目录读成结构化事实并判定自洽性 | [engine_runtime_execution_output](engine_runtime_execution/engine_runtime_execution_output.md) |

---

## 2. 架构总览

### 2.1 三层次结构

执行层被拆成**协议层 / 编排层 / 产物层**，三层的失败语义互不覆盖：

```mermaid
flowchart LR
    subgraph L1["协议层 client.js + process-tree.js"]
        direction TB
        A1["spawn 受管进程"]
        A2["增量 JSON-lines 解析"]
        A3["超时 / 静默 / 取消 / 崩溃归一"]
    end
    subgraph L2["编排层 native-run.js"]
        direction TB
        B1["环境与锁校验"]
        B2["增量决议与水合"]
        B3["模型桥 + 引擎调用"]
        B4["质量门 + 落地器"]
        B5["最弱终态合成"]
    end
    subgraph L3["产物层 output.js"]
        direction TB
        C1["递归收集 markdown 页"]
        C2["读四个 JSON（metadata/module_tree/...）"]
        C3["problems 列表（可机读 kind）"]
    end

    L1 --> L2
    L3 --> L2
    L2 -->|"EngineResult"| EXT["上层 JobService"]
```

**关键设计取舍**：`client.js` 不知道「质量门」是什么，`output.js` 不知道「进程」是什么，`native-run.js` 是唯一知道全局顺序的地方。这样任何一层的行为都可以被单独测试（`client.js` 的协议读取器甚至是纯逻辑，能被逐字节喂入模拟管道任意切分）。

### 2.2 一次编译的裁决链

`runNativeJob` 把整条链固定成一条直线，每一步的结论都**不能被下一步洗白**：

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

### 2.3 终态合成：最弱的一环说了算

```mermaid
flowchart LR
    EO["引擎 outcome"] --> W1["weakest()"]
    GO["质量门 outcome"] --> W1
    W1 --> W2["weakest()"]
    AO["落地器 outcome"] --> W2
    W2 --> R{"有 blockers？"}
    R -->|"是且 done"| P["降级为 partial"]
    R -->|"否"| F["保持"]
```

终态强弱序为 `cancelled(0) < failed(1) < partial(2) < done(3)`，由 `RANK` 与 `weakest()` 实现。三条硬不变量：

1. **引擎 `done` 不能替代质量门**：门说 `partial`，终态就是 `partial`。
2. **落地器说 `partial`/`failed`，终态不许是 `done`**：产物没入库就是没交付。
3. **`failed`/`cancelled`/`partial` 一律不推进基线**：未完整消化的变化必须留到下一轮。

---

## 3. 子模块导读

### 3.1 协议与进程层（client + process-tree）

详细文档：[engine_runtime_execution_client](engine_runtime_execution/engine_runtime_execution_client.md)

`runEngine` 是迁移里**唯一的跨语言边界**。它的核心不是 `spawn`，而是六条协议不变量（对应 `test-engine-client.mjs` 的断言）：

1. stdout **只**是 JSON-lines；非 JSON 行记 `not-json` 违规，但**不丢弃**已收结果；
2. 每条消息必须带匹配的 `requestId`；不匹配记 `unknown-request`，绝不参与本次结果；
3. 没有 `result` 消息 = 协议破坏，即使退出码是 0 也判失败；
4. 退出码只表达**进程层**结果，语义以 `result` 为准；语义 `done` + 非 0 退出码保留 `done` 并记 `nonzero-exit`；
5. 取消后到达的 `result` 记 `late-result` 并丢弃——取消是终态；
6. 重复 `result` 先到的赢。

围绕这些不变量，实现里有几个「用事故换来的」机制：

- **静默检测**（`silenceMs`，默认 10 分钟，可由 `DSH_CODEWIKI_ENGINE_SILENCE_MS` 覆盖）：只靠 `timeoutMs` 兜不住「已经卡死」——僵死的引擎会把 180 分钟全占满，同时把并发闸门锁死。判据是「多久没收到任何协议帧」，必须显著大于 `entry.py` 的心跳间隔（60s）。
- **结果宽限**（`resultGraceMs`，默认 2000ms）：`result` 已到就别再等进程自己退。否则「结果已确定成功、进程卡在收尾」的一轮会被改判成卡死/超时，明明产物早写完了却按 `partial` 交付、基线不推进。
- **partial 抢救**：超时与静默两条分支都按**已写篇数**决定口径——有产物则 `partial` 交付（保住已写文章与推进基线的可能），一篇没写才 `failed`。

`process-tree.js` 只做一件事：终止整棵进程树。Windows 走 `taskkill /T /F`，POSIX 用 `detached: true` 的独立进程组配合 `kill(-pid)`，先 `SIGTERM` 再 `SIGKILL`；`isAlive` 用 `process.kill(pid, 0)` 做存在性探测（`ESRCH` 视为已退出，`EPERM` 仍算活着）。

### 3.2 编译编排层（native-run）

详细文档：[engine_runtime_execution_native_run](engine_runtime_execution/engine_runtime_execution_native_run.md)

`runNativeJob` 是生产通道的入口。它有三块值得单独理解的逻辑：

**（a）增量决议由证据决定，而不是由调用方的 `kind` 字面量决定。** 决议要回答三个问题，每个都用可查的事实：

| 问题 | 证据来源 | 不成立时 |
| --- | --- | --- |
| 变化是什么？ | `change-set.js` 的四路（committed/staged/unstaged/untracked）+ 上轮 `unconsumed` 携带 | `changeSet.ok === false` → 显式全量并记 `incremental-fallback` |
| 能不能增量？ | `native-state.isUpdateEligible`：受管状态齐全、引擎版本兼容、基线可达 | 任一不成立 → 显式 `full` |
| 消费成立吗？ | 引擎 `updateOutcome === 'incremental'` 且 gate/apply 全部 `done` | `full_fallback` / `detector_failure` / gate `partial` → **不推进基线** |

注意「变化集为空」**不是**跳过引擎的理由：FSoft 的「有没有变」是**图 diff**说的，不是 git 路径集合说的。

**（b）环境与锁的硬门。** `probe-failed`、`unhealthy`、以及除「仅 `upstreamCommit` 漂移」之外的 `drift` 一律直接 `failed`，**不跑引擎**——跑出来的产物不可信，而且「先跑再发现环境漂了」会让用户看到一堆无意义的失败文章。`upstreamCommit` 单独豁免：那是插件自己升级了引擎声明，不代表运行现场变了。

**（c）同事务写入。** 受管状态、首次的 `engine-lock.json`、TechDocs 站点页、孤儿页删除集，全部作为落地器的 `extraFiles` / `deleteFiles` 传入。这样它们与文章共享同一份 pre-image：索引/基线失败时一起回滚，提交时进同一个 commit。这解决了两个历史缺陷：

- 首次运行在 doctor 阶段写 `.codewiki/engine-lock.json` 会让目录早于 `cw init` 存在，落地器判成人工破坏的半截库 → 首次编译在最后一步整批失败并回滚所有文章；
- 落地后直接写锁会留下未跟踪脏文件，下一轮的变化集永远不干净。

另外 `idleRound`（引擎报 `no_change` + 变化集空 + 无跨轮未消费路径）会整体短路：不写文章、不写受管状态、不推进基线、不提交。否则每次状态查询都会制造一次纯记账的 wiki 提交。

### 3.3 产物解析层（output）

详细文档：[engine_runtime_execution_output](engine_runtime_execution/engine_runtime_execution_output.md)

`output.js` 只做三件事，且三件都必须能被测试逐条钉死：**读**（docs 目录 → 页清单 + 四个 JSON，坏文件变成 problem 而不是异常）、**映射**（交给 `mapping.js` 的四条硬规则，这里不重复实现）、**校验**（把「能不能算成功」判成可机读的 `problems` 列表）。

`OUTPUT_PROBLEM_KINDS` 是一个稳定、可机读的问题词表（`missing-docs-dir`、`missing-metadata`、`empty-module-tree`、`dead-link`、`source-missing` 等 11 类），上层按 `kind` 分派，**不要靠 message 文本匹配**。

其中两个判据值得单独说明，因为它们都源自真机误报：

- **`pageAliases`**：引擎页名与正文写法存在三条固定分歧（模块名带扩展名 → `X.ts.md` vs `X.md`；子模块页加父前缀；落地名是 kebab-case）。别名只在**唯一**命中时给出——同目录同时有 `X.ts.md` 与 `X.js.md` 时猜一个会把「链接断了」静默改写成「连到另一篇」，比报死链更糟。
- **`overviewStaleLinks`**：上游 `reusable_overview()` 只判「空页/未完成 preamble」，不判链接正确性。聚类重构后模块改名，旧 overview 的链接指向已消失的页，引擎却每轮都判它可复用而跳过重建。这一判据在增量决议里被用来把 `no_change` 强制转成全量修复。

---

## 4. 关键数据流

### 4.1 请求与响应（协议视角）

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
        RD-->>NR: onProgress 增量推送（不吞异常）
        NR->>NR: bridge.setStage(stage)
    end
    PY-->>RD: result 帧
    RD-->>CL: hasResult = true
    CL->>CL: 启动 resultGrace 计时器
    CL->>CL: 等 stdout end，reader.end() 收尾
    CL-->>NR: EngineResult（含 protocolViolations / stderrTail / durationMs）
```

### 4.2 增量决议的事实来源

```mermaid
flowchart LR
    CS["change-set.js<br/>committed / staged /<br/>unstaged / untracked"] --> MU["nativeState.mergeUnconsumed"]
    PS["state.json<br/>上轮 unconsumed"] --> MU
    MU --> EC["effectiveChanges"]
    MU --> DROP["dropped（死条目）"]
    MU --> CARRY["carried"]
    BASE["readCommittedBaseline<br/>_meta.yaml @ HEAD"] --> ELIG["isUpdateEligible"]
    ST["受管状态目录<br/>module_tree / metadata /<br/>dependency_graphs"] --> ELIG
    EC --> DEC{"决议"}
    ELIG --> DEC
    DEC -->|"update"| HYD["hydrateDocsDir"]
    DEC -->|"full"| FULL["action=generate"]
```

`mergeUnconsumed` 里有一个容易被忽略但很关键的口径：**只有进了 `committed` 才算被消化**，其余继续携带。但「git 完全看不见」的旧账会被丢弃（`dropped`）——文件早被删掉又从未提交，按原规则会被永久携带，导致工作区明明干净却每轮都判「有变化」白跑整轮（真机上有仓库积了 37 条这种死条目）。

### 4.3 终态对象的形状

`runNativeJob` 的统一出口是 `settle(patch)`，它做两件事：先经 `contract.js` 的 `engineResult` 做硬不变量校验（`done` 不许带 blockers、`partial` 必须带 blockers、`failed` 必须有 error，构造不合法会**抛错**——那是接线 bug，必须响），再附加三类现场证据：

| 字段组 | 内容 | 消费者 |
| --- | --- | --- |
| `baselineEligible` / `baselineAdvanced` / `canAdvanceBaseline` | 质量门许可 / 落地器事实 / 兼容字段 | JobService 落账、面板 |
| `gate` / `apply` | 逐篇明细、写/删/裁剪清单、索引与提交结果 | 面板「已写/失败」、审计 |
| `incremental` | 决议、变化集、水合、受管状态、`updateOutcome`、工作区快照 | 排障与测试 |

三个基线事实**分开记、各有来源**，不许互相冒充——曾经写成「`outcome==='partial'` 且产物数量 > 0 就当可推进」，那是拿产物数量猜基线许可，与门和落地器的判断各说各话。

---

## 5. 失败模式与对应处置

| 失败模式 | 检出位置 | 终态 | 是否推进基线 |
| --- | --- | --- | --- |
| 解释器/入口不存在（`ENOENT`） | `client.js` spawn-error | `failed` / `engine-missing` | 否 |
| 依赖不闭合（pip check 失败） | `manifest.doctor` → `unhealthy` | `failed` / `engine-deps` | 否 |
| 引擎/Python 版本与锁不一致 | `manifest.doctor` → `drift` | `failed` / `engine-deps` | 否 |
| 引擎超过 `timeoutMs`（默认 180 分钟） | `client.js` timeout | 有产物 → `partial`；无 → `failed` | 否 |
| 长时间无任何协议帧（默认 10 分钟） | `client.js` silence | 同上，错误文案为「判定引擎卡死」 | 否 |
| 用户取消 | `AbortSignal` | `cancelled`（迟到 result 记 `late-result` 丢弃） | 否 |
| 进程崩溃且无 `result` | `client.js` | `failed` / `engine-crashed`（stderr 尾部进 message） | 否 |
| 正常退出但无 `result` | `client.js` | `failed` / `engine-protocol` | 否 |
| 产物缺页/死链/空正文 | `output.js` → `quality-gate.js` | `partial` | 否 |
| 受管状态不完整 | `native-run.js` 3.5 段 | 强制 `partial` + `quality-gate` blocker | 否 |
| 索引失败 / 基线失败 | `apply-plan.js` | `failed`（整体回滚） | 否 |
| 自动提交未成立 | `apply-plan.js` | 至少 `partial`（不回滚产物） | 已推进的不回退 |

---

## 6. 相关模块

- [engine_runtime](../engine_runtime.md) —— 上层运行时概览（执行 + 状态两部分）
- [engine_runtime_state](engine_runtime_state.md) —— `manifest.js`（doctor / engine-lock）、`native-state.js`（受管状态与增量凭据）、`workspace-snapshot.js`（工作区快照 commit）
- [engine_llm_bridges](../engine_llm_bridges.md) —— `llm-bridge.js` / `openai-bridge.js`：引擎访问宿主模型的本地 OpenAI 兼容通道，含空产出熔断与按阶段 `reasoningEffort`
- [engine_python_runtime](../engine_python_runtime.md) —— 子进程侧的 `entry.py` 协议、心跳、并行运行时与通道熔断
- [engine_planning](../../documentation_analysis_and_planning/engine_planning.md) —— `contract.js`（结果契约与 blocker 词表）、`quality-gate.js`（质量门）、`apply-plan.js`（落地器）、`proofread.js`（语义校对）、`techdocs.js`（站点导出）、`mapping.js`（产物到写集的四条硬规则）
- [change_tracking](../../documentation_analysis_and_planning/change_tracking.md) —— `change-set.js` 的四路变化集采集
- [user_interface_and_job_orchestration](../../user_interface_and_job_orchestration.md) —— `JobService` 如何按 `onProgress` / 终态驱动面板
- [build_and_config](../build_and_config.md) —— `package.json`、`cordis.patch.yml` 与 `tools/fsoft-engine/setup-env.sh`：`nativeEnginePython`、`nativeEngineTimeoutMs`、`moduleConcurrency` 等执行层配置项的来源
- [engine_validation_and_diagnostics](../../engine_validation_and_diagnostics.md) —— `tools/fsoft-engine/` 下的探针与校验脚本

---

## 7. 配置项（与执行层直接相关）

以下配置项定义在仓库根的 `cordis.patch.yml` 的 `codewiki` 命名空间，由 `index.js` 的 `Config` schema 提供默认值，并沿 `runNativeJob` 的入参向下传递（详见 [build_and_config](../build_and_config.md)）：

| 配置项 | 影响 | 传递路径 |
| --- | --- | --- |
| `nativeEngine` | 是否走原生通道 | `JobService` 分支 |
| `nativeEnginePython` | venv 解释器绝对路径（留空 → `DSH_CODEWIKI_PYTHON` → `python`） | `engineFor()` → `client.runEngine` |
| `nativeEngineEntry` | 入口脚本（默认 `lib/engine/python/entry.py`） | 同上 |
| `nativeEngineTimeoutMs` | 单次引擎调用上限（默认 180 分钟，见 `DEFAULT_ENGINE_TIMEOUT_MS`） | `runNativeJob.timeoutMs` → `runEngine.timeoutMs` |
| `moduleConcurrency` | 同层模块并行度（1–8，0 = 跟随 `maxConcurrency`） | payload → 引擎；增量时另进 `updateOptions.extra` |
| `batchProvider` / `batchModel` / `batchReasoningEffort` | 模型桥的目标 provider/模型/思考档位 | `startLlmBridge` |
| `techdocs` | 是否导出 Backstage TechDocs 站点到 `.codewiki/_techdocs/` | `techdocsDir` → 引擎 + `captureSite` |
| `autoCommit` | 落地器是否自动提交 | `apply-plan.js` |

运行时可覆盖的环境变量：`DSH_CODEWIKI_ENGINE_SILENCE_MS`（静默阈值）、`DSH_CODEWIKI_CW`（cw 可执行文件）。
