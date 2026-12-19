---
title: 引擎运行时与平台基础（engine_runtime_and_platform_foundation）
type: module
source_files:
  - cordis.patch.yml
  - package.json
  - tools/fsoft-engine/setup-env.sh
  - lib/engine/client.js
  - lib/engine/manifest.js
  - lib/engine/native-run.js
  - lib/engine/native-state.js
  - lib/engine/output.js
  - lib/engine/process-tree.js
  - lib/engine/workspace-snapshot.js
  - lib/engine/llm-bridge.js
  - lib/engine/openai-bridge.js
  - lib/engine/python/channel_breaker.py
  - lib/engine/python/entry.py
  - lib/engine/python/fsoft_runtime.py
  - lib/engine/python/full_parallel_runtime.py
  - lib/engine/python/history_compaction.py
  - lib/engine/python/source_surface.py
  - lib/engine/python/stage_map.py
  - lib/engine/python/tree_coverage.py
tags: []
generated_by: fsoft-native
fsoft_page: engine_runtime_and_platform_foundation.md
---
# 引擎运行时与平台基础（engine_runtime_and_platform_foundation）

本模块是 dsh-codewiki 插件与上游 FSoft Python 引擎之间的**地基**：它既描述插件如何被打包、装载、配置、配套环境如何构建（平台基础），也描述一次编译请求如何真正跑起来、跨轮如何保存证据与凭据（运行时）。它不实现聚类、图 diff 与文章写作（属引擎与 [engine_planning](engine-planning.md)），也不决定产物能否落盘（属质量门与落地器）。

| 子模块 | 定位 | 回答的问题 |
| --- | --- | --- |
| [build_and_config](build-and-config.md) | 平台基础 | 插件怎么被装上、配置怎么注入、venv 环境怎么被可信复现？ |
| [engine_runtime](engine-runtime.md) | 运行时总纲 | 这次编译算不算交付完成？跑的是哪个引擎？下一轮还能不能增量？ |
| [engine_python_runtime](engine-python-runtime.md) | 子进程侧 | `entry.py` 的协议、心跳、并行运行时与通道熔断如何工作？ |
| engine_llm_bridges | 模型通道 | 引擎如何通过本地 OpenAI 兼容桥访问宿主模型？ |

## 模块架构

模块可以分成四层：**平台基础**（打包、装载、配置、环境）、**运行时编排**（执行裁决链）、**状态凭据**（环境指纹、受管状态、工作区快照）、**子进程与通道**（Python 入口与模型桥）。四层之间只通过明确的契约耦合：配置只从 `Config` schema 与 `liveConfig()` 一处归一化，子进程只通过 JSON-lines 协议与 HTTP loopback 与宿主通信。

```mermaid
flowchart TB
  subgraph PLAT["平台基础"]
    BC["build_and_config<br/>package.json / cordis.patch.yml<br/>tools/fsoft-engine/setup-env.sh"]
  end

  subgraph RT["engine_runtime 运行时层"]
    EX["engine_runtime_execution<br/>native-run.js / client.js<br/>process-tree.js / output.js"]
    ST["engine_runtime_state<br/>manifest.js / native-state.js<br/>workspace-snapshot.js"]
  end

  subgraph CHILD["子进程与模型通道"]
    PY["engine_python_runtime<br/>entry.py 协议 / 并行适配 / 模型守卫"]
    LB["engine_llm_bridges<br/>本地 OpenAI 兼容桥"]
  end

  UI["用户界面与任务编排<br/>JobService / index.js"] --> EX
  BC -->|"Config schema + liveConfig"| EX
  BC -->|"venv 解释器 / 入口 / 超时"| PY
  EX --> ST
  EX -->|"spawn + 一行 JSON 请求"| PY
  PY -->|"hello / progress / result 帧"| EX
  LB -->|"HTTP 127.0.0.1 兼容接口"| PY
  ST -->|"锁正文与 state 作为写集项"| AP["engine_planning 落地器"]
  EX --> AP
  EX -->|"语义校对 / 质量门输入"| AP
```

## 运行期的两条主线

`engine_runtime` 内部由两条互相配合的主线构成，正好对应两个子模块：

- **执行线**（[engine_runtime_execution](engine-runtime-execution.md)）：环境校验 → 增量决议 → 水合 → 工作区快照 → 模型桥 → 引擎子进程 → 质量门 → 落地器，最后由 `weakest()` 取最弱终态（`cancelled < failed < partial < done`）。每一步的结论都不会被下一步覆盖：引擎报 `done` 不能替代质量门判断，落地器说 `partial` / `failed` 时终态不许是 `done`。
- **状态线**（[engine_runtime_state](engine-runtime-state.md)）：`manifest.js` 的环境指纹与 `engine-lock.json`、`native-state.js` 的受管状态与未消费凭据、`workspace-snapshot.js` 的临时 commit。三者都不单独写盘，而是作为**写集项**交给落地器，与文章共享同一份 pre-image、同一次回滚、同一个自动提交。

平台基础层则决定这条链路的**输入**：`nativeEngine` 是编译开关、`nativeEnginePython` 是解释器选择（刻意不做「找一个能用的 Python」的启发式）、`nativeEngineTimeoutMs` 的 0 值表示「用默认 180 分钟」；`setup-env.sh` 按冻结快照落盘并用 `pip check` 反向验收，`doctor` 只做只读诊断、报告事实而不自动修环境。

## 核心组件文档

- [build_and_config](build-and-config.md) —— 包清单与装载契约、`cordis.patch.yml` 的 insert 与同 id 覆盖语义、30 个配置键全景、`setup-env.sh` 的三步流水与锁指纹规则。
- [engine_runtime](engine-runtime.md) —— 运行时层总览：执行与状态两条主线、`runNativeJob` 裁决链、失败模式速查。
  - [engine_runtime_execution](engine-runtime-execution.md) —— 协议层、编排层、产物层的职责边界与失败语义。
  - [engine_runtime_state](engine-runtime-state.md) —— 跨轮持久化的三条支柱与关键不变量。
- [engine_python_runtime](engine-python-runtime.md) —— 子进程侧的入口协议、心跳、并行适配与模型守卫。
- engine_llm_bridges —— 引擎访问宿主模型的本地兼容桥，占位 key 契约与空产出熔断的消费侧。

## 相关模块

- [plugin_entry](plugin-entry.md) —— `apply()` 是本模块配置的读取方与运行期入口。
- [engine_planning](engine-planning.md) —— 结果契约、质量门与落地器，消费执行层产物并承担写集事务。
- [change_tracking](change-tracking.md) —— 四路变化集采集，为增量决议提供输入。
- [engine_validation_and_diagnostics](engine-validation-and-diagnostics.md) —— `tools/fsoft-engine/` 下的探针与校验脚本，用于量测环境与配置调整的实际效果。