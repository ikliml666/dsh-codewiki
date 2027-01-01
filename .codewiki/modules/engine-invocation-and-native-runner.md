---
title: 引擎调用与原生执行器
type: module
source_files:
  - lib/engine/client.js
  - lib/engine/native-run.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Generation_and_Quality_Pipeline/engine_javascript_orchestration_and_quality/Engine_Execution_Orchestration/Engine_Invocation_and_Native_Runner.md
---
# 引擎调用与原生执行器

## 简介与目的

本模块是 `dsh-codewiki` 插件把「一次仓库级 Wiki 编译」从 Node 宿主交给上游 FSoft Python 引擎的**唯一执行边界**，由两个文件组成：

- `lib\engine\client.js`：阶段 2，Node ↔ Python 的薄适配层（受管子进程 + JSON-lines 协议），把引擎消息归一成 `contract.js` 的 `EngineResult` / `EngineProgress` / `EngineError`；
- `lib\engine\native-run.js`：阶段 4，原生引擎一次「完整编译」的生产编排器 `runNativeJob`，把环境校验、增量决议、模型桥、引擎调用、质量门、落地器串成一条**严格裁决链**。

二者职责故意划得很窄：本模块不实现聚类、图 diff、文章写作（属于 Python 引擎，见 [引擎 Python 分析运行时](engine-python-analysis-runtime.md)），不读凭证或直连模型（由 [LLM 与 OpenAI 桥](llm-and-openai-bridges.md) 提供），也不直接写 `.codewiki`（产物落地由 [Wiki 计划应用、覆盖度与文档状态](wiki-plan-application-coverage-and-document-state.md) 与 [执行输出与进程存活性支持](execution-output-and-process-liveness-support.md) 负责）。这样划分是为了避免这里长成「第二个编译器」，并把「终态到底由谁裁决」固定成可审计的一条直线。

## 架构总览

```mermaid
flowchart TD
  Host["Extension_Host_Interface_and_Job_Control<br/>插件入口与 JobService"] -->|"runNativeJob(options)"| NR["native-run.js<br/>runNativeJob 编排与裁决"]
  NR -->|"1) doctor + engine-lock"| Manifest["manifest.js<br/>doctor / buildLockBody"]
  NR -->|"1.5) 四路变化集 + 受管状态"| CS["../change-set.js + native-state.js"]
  NR -->|"1.9) 未提交改动合成临时 commit"| Snap["workspace-snapshot.js"]
  NR -->|"2) 本地 HTTP 模型通道"| Bridge["llm-bridge.js<br/>startLlmBridge"]
  NR -->|"2/3) 一次编译调用"| Client["client.js<br/>runEngine / createProtocolReader"]
  Manifest -->|"doctor 动作"| Client
  Client -->|"spawn + stdin 一行请求 JSON"| Py["lib/engine/python/entry.py<br/>FSoft Python 引擎"]
  Py -->|"stdout JSON-lines: hello/progress/error/result"| Client
  Client -->|"EngineResult / EngineProgress"| NR
  NR -->|"2.6~2.9) 原始树留档 + 校对"| Support["output.js / proofread.js"]
  NR -->|"质量门"| Gate["quality-gate.js<br/>gateNativeOutput"]
  NR -->|"3.5~3.8) 受管状态/锁/TechDocs 进写集"| State["native-state.js / techdocs.js"]
  NR -->|"4) 写盘→索引→基线→提交"| Apply["apply-plan.js<br/>applyNativeOutput"]
  NR -->|"最弱环节裁决终态"| Host
```

图中的每一跳都对应 `contract.js` 的契约版本 `ENGINE_CONTRACT_VERSION = 3` 与协议版本 `ENGINE_PROTOCOL_VERSION = 1`；协议版本管「行怎么长」，契约版本管「结果字段怎么解释」，两者独立演进。

### 严格裁决链与硬不变量

`runNativeJob` 的核心价值是把裁决顺序固定下来，每一步的结论都不能被下一步洗白：

```mermaid
flowchart LR
  A["env<br/>doctor + engine-lock"] --> B["增量决议<br/>change-set + 受管状态"]
  B --> C["水合 docs<br/>full | update"]
  C --> D["引擎<br/>runEngine"]
  D --> E["validate<br/>质量门 + 死链校对"]
  E --> F["index/baseline/commit<br/>applyNativeOutput"]
  F --> G["终态 = 最弱环节<br/>cancelled < failed < partial < done"]
```

叠加在整条链上的硬不变量：

1. 锁不一致或依赖不闭合 → 直接 `failed`，**不启动引擎**；仅 `upstreamCommit` 漂移（插件升级自身声明）放行并在落地时重写锁。
2. 引擎 `done` **不能**替代质量门：门判 `partial`，终态就是 `partial`；`done` 不允许携带 blockers。
3. 落地器 `apply` 判 `partial/failed` 或产物未真正落盘，终态不许是 `done`。
4. `failed/cancelled/partial` 一律不推进基线；已写出的合格文章可以保留，但未完整消化的变化必须留到下一轮。
5. 取消是终态：取消后不再 gate/apply，也不覆盖已写好的终态；若落地事务已经完成并真实落盘，则按事实收尾，只把「取消来晚了」写进 `notes`。

### 跨进程协议时序

```mermaid
sequenceDiagram
  participant N as native-run.js
  participant C as client.js (runEngine)
  participant P as entry.py (Python 引擎)
  participant B as llm-bridge.js
  N->>C: runEngine({requestId, action: doctor|generate|update, payload})
  C->>P: spawn(detached) + stdin 写一行 JSON 并关闭 stdin
  P-->>C: stdout: hello (protocolVersion=1)
  loop 编译全过程
    P-->>C: stdout: progress (stage, percent, writtenCount...)
    C-->>N: onProgress(p) → 同步 bridge.setStage(p.stage)
    P->>B: HTTP /v1/chat/completions (占位 key)
    B-->>P: 流式转发宿主 llm.stream
  end
  P-->>C: stdout: result (EngineResult) 或 error
  C-->>N: EngineResult + protocolViolations + stderrTail
  Note over C: result 到达后给 resultGraceMs(默认 2000ms) 自行收场，超时杀进程树并按 result 收尾
  N->>B: stats() 后 close()（先关桥会让读流的引擎拿到 502）
```

## 子模块概览

| 子模块 | 核心文件与入口 | 职责摘要 |
| --- | --- | --- |
| [引擎调用与原生执行器 · Node-Python 客户端](engine-invocation-and-native-runner-node-python-client.md) | `lib\engine\client.js`：`createProtocolReader`、`runEngine`、`ENGINE_PROTOCOL_VERSION` | 受管子进程、增量式 JSON-lines 解析、6 条协议不变量、超时/静默/取消/崩溃/结果宽限的可机读失败 |
| [引擎调用与原生执行器 · 原生编译编排](engine-invocation-and-native-runner-native-orchestration.md) | `lib\engine\native-run.js`：`runNativeJob`、`noop`、`DEFAULT_ENGINE_ENTRY`、`DEFAULT_UPDATE_OPTIONS`、`DEFAULT_ENGINE_TIMEOUT_MS` | 完整编译裁决链、增量决议与水合、工作区快照、校对与受管状态采集、孤儿页清理、严格终态合成 |

上述两份子模块文档分别详述 [Node ↔ Python 协议适配](engine-invocation-and-native-runner-node-python-client.md) 与 [原生编译编排和终态裁决](engine-invocation-and-native-runner-native-orchestration.md)；阅读顺序建议先协议适配、后编排裁决，二者通过 `runEngine` 的 `EngineResult` / `EngineProgress` 契约衔接。

## 关键运行参数与环境依赖

- 默认入口 `DEFAULT_ENGINE_ENTRY = lib/engine/python/entry.py`；默认单次超时 `DEFAULT_ENGINE_TIMEOUT_MS = 180 * 60 * 1000`（基于真机一次完整编译约 174 分钟的实测，留出余量；超时后有已写文章则走 `partial` 抢救路径）。
- 增量参数 `DEFAULT_UPDATE_OPTIONS = { rung: '3' }` 显式要求组件级图 diff 增量，避免依赖上游内部默认值；`rung=0` 视为用户显式全量，不挂 `incremental-fallback`。
- 静默检测默认 10 分钟（`DSH_CODEWIKI_ENGINE_SILENCE_MS` 可覆盖），显著大于 `entry.py` 的 60 秒心跳，用于识别进程尚存但已空转卡死的引擎；`resultGraceMs` 默认 2000ms。
- `package.json` 声明 Node `>=24.9.0`、ESM (`"type": "module"`)，打包包含 `lib` 与 `tools/fsoft-engine/setup-env.sh`；`cordis.patch.yml` 中的 `nativeEngine`、`nativeEnginePython`、`nativeEngineEntry`、`nativeEngineTimeoutMs`、`articleLanguage`、`requestLimit`、`techdocs` 等配置项决定本模块的输入。
- Python 环境须由 `tools/fsoft-engine/setup-env.sh` 在独立目录安装冻结快照并通过 `pip check` 与 import 冒烟；详见 [fsoft 引擎工具链探针与环境](fsoft-engine-tooling-probes-and-environment.md) 与 [构建、部署与配置](build-deployment-configuration.md)。

## 与其他模块的关系

- 上游调用方：[扩展宿主接口与任务控制](extension-host-interface-and-job-control.md)，特别是 [扩展入口与任务编排](extension-entry-and-job-control.md)；本模块依赖其 `collectChangeSet` 与取消信号。
- 同父模块：[引擎执行编排](engine-execution-orchestration.md)、[执行输出与进程存活性支持](execution-output-and-process-liveness-support.md)（进程树终止 `terminateProcessTree`、输出别名与陈链检测）。
- 契约与质量：[契约校验、质量门与校对](contract-validation-quality-gate-and-proofreading.md) 提供 `engineResult`、`engineProgress`、`engineError`、`validateEngineResult`、`gateNativeOutput`、`toContractBlockers`、`proofreadPages`。
- 模型与环境：[LLM 与 OpenAI 桥](llm-and-openai-bridges.md) 提供占位 key 的本地模型通道；[清单、锁定与工作区快照](manifest-locking-and-workspace-snapshots.md) 提供 `doctor`、`buildLockBody` 与 `createWorkspaceSnapshot`。
- 产物与应用：[Wiki 计划应用、覆盖度与文档状态](wiki-plan-application-coverage-and-document-state.md) 提供 `applyNativeOutput`、孤儿页/残留页扫描与 `stateDocFiles`。
