---
title: 引擎执行客户端与进程生命周期
type: module
source_files:
  - lib/engine/client.js
  - lib/engine/native-run.js
  - lib/engine/process-tree.js
tags: []
generated_by: fsoft-native
fsoft_page: Wiki_generation_and_quality_engine/Engine_orchestration_and_execution/Engine_execution_client_and_process_lifecycle.md
---
# 引擎执行客户端与进程生命周期

本模块是 Node ↔ Python 跨语言边界的**执行客户端与进程生命周期层**，由三个文件组成：

- `lib\engine\client.js`（`runEngine`、`createProtocolReader`、`ENGINE_PROTOCOL_VERSION`）：进程启动、JSON-lines 协议解析、超时/静默/取消/崩溃的归一化裁决；
- `lib\engine\native-run.js`（`runNativeJob`、`DEFAULT_ENGINE_ENTRY`、`DEFAULT_UPDATE_OPTIONS`、`DEFAULT_ENGINE_TIMEOUT_MS`）：一次「完整编译」的生产编排，把环境、增量决议、引擎、质量门、落地器串成一条不可洗白的裁决链；
- `lib\engine\process-tree.js`（`isAlive`、`terminateProcessTree`）：受管子进程树的跨平台终止地基。

它位于 `Wiki_generation_and_quality_engine/Engine_orchestration_and_execution.md` 所描述的执行层内，是「唯一跨语言边界」：只负责起进程、写一行请求 JSON、读回 JSON-lines，并把引擎消息翻译成 `contract.js` 的 `EngineResult` / `EngineProgress` / `EngineError`。它**不**实现聚类/图 diff/文章写作（Python 引擎的活），**不**读凭证或连模型（模型通道由 `Engine_LLM_and_OpenAI_bridges.md` 的 `llm-bridge.js` 提供），**不**写 `.codewiki`（产物落盘与孤儿页判定在 `Engine_plan_application_and_output_selection.md` 的 `output.js` / `apply-plan.js`）。

## 架构总览

```mermaid
flowchart TB
  subgraph Host["Node 宿主（DSH 插件）"]
    N["runNativeJob<br/>native-run.js"]
    D["doctor<br/>manifest.js"]
    G["gateNativeOutput<br/>quality-gate.js"]
    A["applyNativeOutput<br/>apply-plan.js"]
    B["startLlmBridge<br/>llm-bridge.js"]
  end
  subgraph Client["执行客户端（本模块）"]
    R["runEngine<br/>client.js"]
    P["createProtocolReader<br/>client.js"]
    T["terminateProcessTree / isAlive<br/>process-tree.js"]
  end
  subgraph Py["Python 引擎侧"]
    E["entry.py::main<br/>hello / progress / error / result"]
    C["FSoft 编译核心<br/>graph / cluster / articles"]
  end
  N -->|"doctor 探测"| R
  N -->|"generate / update"| R
  N --> D
  N --> B
  B -.->|"占位 key + 本地 /v1 端口"| E
  R -->|"spawn + stdin 一行 JSON"| E
  E -->|"stdout JSON-lines"| P
  P -->|"EngineProgress / EngineResult"| R
  R -->|"killTree"| T
  T -->|"taskkill /T /F 或 SIGTERM→SIGKILL 进程组"| E
  R -->|"EngineResult"| N
  N --> G
  G --> A
```

协议与契约分层：

- `ENGINE_PROTOCOL_VERSION = 1` 管「行怎么长」（hello / progress / error / result、requestId 关联）；
- `ENGINE_CONTRACT_VERSION` 管「结果字段」（outcome、blockers、counts、updateOutcome，见 `Engine_result_contract_validation.md` 对 `contract.js` 的说明）；
- 两者独立演进，协议违规被记入 `protocolViolations` 而不改变语义结果。

## 核心子模块

### 1. 进程启动与协议客户端（client.js + process-tree.js）

`runEngine` 通过 `spawnPlan` 规范化 `{command, args, env, cwd}`，以 `detached: process.platform !== 'win32'` 起独立进程组，向 stdin 写一行 `{requestId, action, ...payload}` 并关闭 stdin（引擎读到 EOF 开始工作）。`createProtocolReader` 是纯逻辑的增量 JSON-lines 读取器，可按字节喂入以模拟任意管道切分，多字节 UTF-8 跨 chunk 不会切坏，单行超过 `DEFAULT_MAX_LINE_BYTES`（4 MiB）记 `line-too-long` 并跳过。

`Promise.race` 同时监听六类终止源：`exited`、`timeout`（默认 600000ms，调用方 `runNativeJob` 传 180 分钟）、`silence`（默认 10 分钟，可由 `DSH_CODEWIKI_ENGINE_SILENCE_MS` 覆盖）、`abort`（`AbortSignal`）、`spawnError`、`resultGrace`（收到 `result` 后给进程 2000ms 自行收场，超时即杀树并按已收到的 `result` 收尾）。超时与静默按最新进度帧的 `writtenCount` 区分 `partial`（已写文章，保住成果与基线推进可能）与 `failed`；取消是终态，之后到达的 `result` 被记为 `late-result` 并丢弃。

进程树终止由 `lib/engine/process-tree.js` 承担：`isAlive(pid)` 用 `process.kill(pid, 0)` 做存在性探测（ESRCH 为已退出，EPERM 仍算活着）；`terminateProcessTree(pid, {graceMs=3000, onLog})` 在 Windows 上用 `taskkill /T /F /PID` 递归整棵树，POSIX 上先 `process.kill(-pid, 'SIGTERM')` 打整个进程组（非 detached 时退化为只打 pid），宽限未退再 `SIGKILL`，最后以 `rootAlive` 如实返回 `ok`，绝不假装取消成功。它只做终止，不做启动、不碰协议与 stdout。

详细协议不变量、违规类型、终止分支、进程树终止流程与时序见 [Engine_execution_client_and_process_lifecycle_protocol_client.md](engine-execution-client-and-process-lifecycle-protocol-client.md)。

### 2. 原生编译编排与裁决链（native-run.js）

`runNativeJob` 固定裁决链为一条直线，每一步结论都不能被下一步洗白：

```
env(doctor + engine-lock) → 增量决议(change-set + 受管状态) → 水合 docs → 引擎(full|update)
→ 原始树留档 → 质量门(含死链校对) → 采集受管状态/落锁/TechDocs/孤儿页
→ 落地器 apply → 严格合成终态（最弱一环说了算）
```

默认参数：`DEFAULT_ENGINE_ENTRY` 指向 `lib/engine/python/entry.py`，`DEFAULT_UPDATE_OPTIONS = { rung: '3' }`（显式要求组件级增量，不依赖引擎内部默认值），`DEFAULT_ENGINE_TIMEOUT_MS = 180 * 60 * 1000`（按真机实测 174 分钟留余量）。硬不变量包括：锁不一致/依赖不闭合直接 failed 且不跑引擎；引擎 done 不能替代质量门；落地器 partial/failed 终态不许是 done；failed/cancelled/partial 一律不推进基线；取消不得抹掉已落地的事实。

全部依赖注入（`deps.doctor / runEngine / gate / apply / bridge / probe / collectChangeSet / snapshot / ...`），使测试可换假 `runEngine` 搭配真实 `gate`/`apply` 覆盖接线与裁决。详细编排阶段、增量决议、受管状态与终态合成见 [Engine_execution_client_and_process_lifecycle_native_orchestration.md](engine-execution-client-and-process-lifecycle-native-orchestration.md)。

## 与系统其他部分的关系

| 依赖模块 | 交互点 |
| --- | --- |
| [Engine_LLM_and_OpenAI_bridges.md](engine-llm-and-openai-bridges.md) | `native-run.js` 启动 `startLlmBridge`，在 `onProgress` 中同步 `bridge.setStage(p.stage)`，引擎退出后先取 `stats()` 再 `close()` |
| [Engine_result_contract_validation.md](engine-result-contract-validation.md) | `client.js` 用 `engineResult` / `engineProgress` / `engineError` 归一化；`native-run.js` 用 `engineResult` 硬校验终态并要求 `blockers` 经 `toContractBlockers` 转换 |
| [Engine_manifest,_native_state,_and_workspace_snapshots.md](engine-manifest-native-state-and-workspace-snapshots.md) | `doctor` + `engine-lock` 环境校验、`native-state` 受管状态水合/采集、`createWorkspaceSnapshot` 合成未提交改动临时 commit |
| [Engine_plan_application_and_output_selection.md](engine-plan-application-and-output-selection.md) | `applyNativeOutput` 落地器与 `output.js` 的 `overviewStaleLinks`；孤儿页/残留页/废弃目录判定与清理 |
| [Engine_documentation_quality_and_mapping.md](engine-documentation-quality-and-mapping.md) | `gateNativeOutput` 质量门、`proofreadPages` 死链语义校对、`findMissingModuleDocs` / `staleDocPages` 缺页与陈页判定、`captureSite` TechDocs 读回 |
| [Fsoft_Engine_Python_runtime.md](fsoft-engine-python-runtime.md) | `entry.py::main` 的 hello/请求行/result 协议、`ChannelBreaker` 空产出熔断与桥侧阈值对齐 |
| [Shared_platform_and_wiki_domain_foundation.md](shared-platform-and-wiki-domain-foundation.md) | `setup-env.sh` 建闭合 Python venv、`package.json` 中 `nativeEnginePython` / `nativeEngineTimeoutMs` 等运行配置 |

## 关键运行配置（cordis.patch.yml / package.json）

`cordis.patch.yml` 的 `codewiki` 配置命名空间中，与本模块直接相关的项有：`nativeEnginePython`（venv 解释器绝对路径，留空依次取 `DSH_CODEWIKI_PYTHON` → `python`；不做启发式查找）、`nativeEngineEntry`（默认 `lib/engine/python/entry.py`）、`nativeEngineTimeoutMs`（默认 180 分钟）、`batchProvider` / `batchModel` / `fallback*` 与 `techdocs`。`package.json` 要求 `node >= 24.9.0`、`dsh >= 0.2.0-rc.0 <0.5.0-0`，并以 `cordis.patch.yml` 作为 bundle patch 自动合并。环境准备见 `tools/fsoft-engine/setup-env.sh`（`--no-deps` 安装冻结清单 + editable 安装引擎本体 + `pip check` + 预下载 tree-sitter grammar + import 冒烟），依赖不闭合时 `doctor` 判 `unhealthy`，`native-run.js` 以 `engine-deps` 明确失败。
