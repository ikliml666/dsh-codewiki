---
title: Python 原生分析运行时（engine_python_analysis_runtime）
type: module
source_files:
  - lib/engine/python/channel_breaker.py
  - lib/engine/python/entry.py
  - lib/engine/python/fsoft_runtime.py
  - lib/engine/python/search_index.py
  - lib/engine/python/source_surface.py
  - lib/engine/python/stage_map.py
  - lib/engine/python/tree_coverage.py
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_Source_Analysis_and_Search_Foundation/engine_python_analysis_runtime.md
---
# Python 原生分析运行时（engine_python_analysis_runtime）

## 简介与职责

`engine_python_analysis_runtime` 是插件与上游 FSoft（`codewiki`）Python 引擎之间的**进程内运行时适配层**，位于 `lib/engine/python/`。它不实现依赖图构建、聚类、文章写作或增量 diff 算法——这些全部由 FSoft 的 `CLIDocumentationGenerator` 完成；本模块负责把这些能力安全地嵌入 DSH 插件的作业体系：

1. **JSON-lines 协议入口**：把 stdin 上的一行请求映射为 `doctor` / `generate` / `update` / `cancel` 四类动作，把进度与结果以结构化 JSON 行推给 Node 侧，并把异常统一翻译成 `EngineResult` 契约终态（`done` / `partial` / `failed` / `cancelled`）。
2. **协议流与编码隔离**：在导入任何 `codewiki` 模块之前接管 `sys.stdout`，阻止上游横幅与 `print` 污染协议流；在 Windows 上把 stdin/stdout/stderr 与子进程 text 模式统一钉成 UTF-8。
3. **模型通道熔断**：在所有 agent 模型调用的公共出口（`Model.request` 与同步 `call_llm`）做进程级空产出压力计数与熔断，防止 200 空响应、桥侧熔断和 429 限流在逐叶子重试中放大成额度黑洞。
4. **增量适配与断点续跑**：跨任务持久化冻结计划、进度日志与页面快照，撞 `request_limit` 时指数扩容重试，并补齐 `module_tree` 中未归属文件的叶子归属。
5. **源码分析面与进度口径**：唯一定义「什么算本仓库源码」的排除清单，提供独立只读检索分析入口，并把 FSoft 五段进度映射为引擎八段契约。

运行时由 `cordis.patch.yml` 中的 `nativeEngine`（默认 `true`）、`nativeEnginePython`、`nativeEngineEntry`、`nativeEngineTimeoutMs` 等配置项驱动；环境需 Python 3.10+ 与闭合依赖的 venv，可用 `tools/fsoft-engine/setup-env.sh` 按 `locked-requirements.txt` 快照构建。`package.json` 将 `lib` 打包进插件发布物，并排除 `lib/**/__pycache__`。

## 架构概览

```mermaid
flowchart TB
  subgraph Node["Node 侧（插件宿主与编排）"]
    CLIENT["lib/engine/client.js<br/>runEngine / validateEngineResult"]
    BRIDGE["lib/engine/llm-bridge.js<br/>loopback 模型桥"]
    ANALYZER["lib/search/analyzer.js<br/>analyzeWorkspace"]
  end

  subgraph Runtime["engine_python_analysis_runtime（本模块）"]
    ENTRY["entry.py<br/>JSON-lines 薄入口与协议守卫"]
    STAGE["stage_map.py<br/>五段→八段进度映射"]
    BREAKER["channel_breaker.py<br/>进程级空产出熔断"]
    RUNTIME["fsoft_runtime.py<br/>冻结计划 / 断点续跑 / 预算扩容"]
    COVER["tree_coverage.py<br/>未归属文件补挂"]
    SURFACE["source_surface.py<br/>源码排除清单"]
    SEARCHIDX["search_index.py<br/>独立只读检索分析"]
  end

  subgraph FSoft["上游 FSoft codewiki（vendor 锁版本）"]
    GEN["CLIDocumentationGenerator"]
    UPDATER["IncrementalUpdater / LeafAgentRunner"]
    MODEL["create_fallback_models / call_llm"]
  end

  CLIENT -->|stdin 一行 JSON| ENTRY
  ENTRY -->|hello / progress / result JSON 行| CLIENT
  ENTRY -->|monkeypatch 安装| BREAKER
  ENTRY -->|monkeypatch 安装| RUNTIME
  ENTRY -->|进度映射与百分比| STAGE
  ENTRY -->|构造 config / 调用 generate| GEN
  ENTRY -->|排除规则| SURFACE
  BREAKER -->|包裹 Model.request / call_llm| MODEL
  RUNTIME -->|包装 run / run_module_agent| UPDATER
  RUNTIME -->|补挂未归属文件| COVER
  SEARCHIDX -->|排除规则| SURFACE
  SEARCHIDX -->|只读分析| FSoft
  ANALYZER -->|spawn --repo，stdout 单一 JSON| SEARCHIDX
  MODEL -.->|HTTP loopback| BRIDGE
```

### 进程与数据流要点

- 入口与上游共享同一 Python 进程：通过替换 `sys.modules` 中所有的 `create_fallback_models` 与 `call_llm` 绑定、以及 `IncrementalUpdater.run`、`LeafAgentRunner.run`、`PydanticAIBackend.run_module_agent` 方法实现旁路观测与熔断，不修改 vendor 源码（`vendor/fsoft-codewiki`，见其 `FORK.md`）。
- 模型密钥只通过进程环境变量 `CODEWIKI_BASE_URL` / `CODEWIKI_API_KEY` / `CODEWIKI_MAIN_MODEL` / `CODEWIKI_CLUSTER_MODEL` 注入，入口刻意绕开 `ConfigManager`，不读本机凭证库。
- `docsDir` 排他锁（`.engine.lock` + `.pid`）保证同一产物目录同一时刻只有一个引擎进程写入；确认是残留 `entry.py` 进程后可终止其进程树并接管。

## 协议生命周期

```mermaid
sequenceDiagram
  participant N as Node runEngine
  participant E as entry.py
  participant B as channel_breaker.py
  participant F as FSoft CLIDocumentationGenerator
  participant L as llm-bridge.js

  N->>E: stdin: {"requestId","action","..."}（平铺 payload）
  E-->>N: hello（protocolVersion=1）
  E->>E: 替换 sys.stdout = _ProtocolOnly，钉 UTF-8
  E->>B: install(emptyStreakLimit)（创建 adapter 之前）
  E->>F: 构造 adapter + bridge_progress + 心跳线程
  loop FSoft 阶段 1..5 / 心跳 10s
    F-->>E: start_stage / update_stage / complete_stage
    E-->>N: progress（contractVersion=3, stage, percent, writtenCount, detail）
  end
  F->>B: GuardedModel.request / guarded_call_llm
  B->>L: 上游模型请求（loopback）
  alt 空产出压力达阈值 / 桥侧熔断 / 429 限流
    B-->>E: 抛 ChannelBreakerTripped（BaseException）
    E-->>N: result(outcome=partial, error.code=engine-model, usage=账本真实值)
  else 正常完成
    F-->>E: job
    E-->>N: result(done / partial, updateOutcome, stateFiles, usage)
  end
```

协议版本固定为 `PROTOCOL_VERSION = 1`，结果契约版本 `CONTRACT_VERSION = 3`（与 `lib/engine/contract.js` 的 `ENGINE_CONTRACT_VERSION` 同步）；进程退出码只表达进程层结果，语义以最后一条 `result` 行为准。

## 子模块说明

| 子模块 | 核心文件 | 职责 |
| --- | --- | --- |
| [协议入口与进程守卫](engine-python-analysis-runtime-protocol-entry.md) | `lib/engine/python/entry.py` | `_ProtocolOnly`、`_popen_init_utf8`、UTF-8 流治理、`main` 主循环、四项 action 分派、进度桥接与心跳、产物指纹与终态构造、docsDir 排他锁 |
| [模型通道熔断器](engine-python-analysis-runtime-channel-breaker.md) | `lib/engine/python/channel_breaker.py` | `ChannelBreaker`、`ChannelBreakerTripped`、`install`：进程级空产出压力衰减计数、跨叶子共享预算、去除同源 fallback、熔断 429 与桥侧 400 |
| [增量断点与文件归属补齐](engine-python-analysis-runtime-incremental-checkpoint.md) | `lib/engine/python/fsoft_runtime.py`、`lib/engine/python/tree_coverage.py` | `_store_lock`、`file_owner`：跨任务冻结计划与叶子进度持久化、基线叠加还原、预算扩容重试、`module_tree` 未归属文件补挂 |
| [源码分析面、阶段映射与检索入口](engine-python-analysis-runtime-surface-and-stage-map.md) | `lib/engine/python/source_surface.py`、`lib/engine/python/stage_map.py`、`lib/engine/python/search_index.py` | `_gitmodules_paths`、`articles_percent`、`main`：wiki/vendor/孤立 gitlink 排除清单、八段契约与权重表、只读检索 JSON 输出 |

## 与其他模块的关系

- **宿主与调度**：[扩展宿主接口与作业控制](extension-host-interface-and-job-control.md) 负责面板、作业进度展示与取消（取消通过 `lib/engine/process-tree.js` 杀进程树实现，本模块 `cancel` 仅返回 `{"cancelled": true}`）。
- **引擎编排与质量门**：[文档生成与质量流水线](documentation-generation-and-quality-pipeline.md) 中的 `lib/engine/client.js` 负责派生本入口、校验 `EngineResult`；`lib/engine/llm-bridge.js` 提供熔断所依赖的 `empty_response_breaker` 错误码与 429 语义；`lib/engine/native-run.js` 恒定下发 `emptyStreakLimit`。
- **检索与索引**：[工作区搜索索引](workspace-search-index.md) 的 `lib/search/analyzer.js` 通过 spawn `search_index.py --repo` 获取 `schemaVersion=1` 的组件/调用图 JSON（5s 超时，超时返回 `INDEX_NOT_READY`），与 Wiki 生成管线完全隔离。
- **构建与验证**：[构建、部署与验证工具链](build-deployment-and-validation-toolchain.md) 提供 `tools/fsoft-engine/setup-env.sh` 的环境搭建与 vendor 分析器探针验证；[构建部署配置](build-deployment-configuration.md) 说明 `package.json` / `cordis.patch.yml` 的打包与配置项。
- **上层总览**：[工作区源码分析与搜索基础](workspace-source-analysis-and-search-foundation.md)。

## 关键契约与不变量

| 契约 | 取值 / 规则 | 来源 |
| --- | --- | --- |
| 请求形状 | `{requestId, action, ...payload}` 平铺优先，兼容 `payload` 嵌套对象 | `entry.py::handle_request` |
| 动作集合 | `doctor`、`generate`、`update`、`cancel` | `entry.py::ACTIONS` |
| 协议 / 契约版本 | `PROTOCOL_VERSION = 1`，`CONTRACT_VERSION = 3` | `entry.py`，与 `lib/engine/contract.js` 同步 |
| 进度阶段 | `env / graph / cluster / articles / proofread / validate / index / baseline / commit`，引擎内部百分比上限 90% | `stage_map.py::ENGINE_STAGES`、`FSOFT_PROGRESS_CEILING` |
| 熔断异常类型 | `ChannelBreakerTripped(BaseException)`，必须穿过上游 `except Exception` 并在 `action_generate` 显式收口 | `channel_breaker.py`、`entry.py::action_generate` |
| 输出语言 | `agent_instructions.language` 由 `payload.language` 透传，空值保持 FSoft 默认 | `entry.py::_model_config` / `action_generate` |
| 模型请求上限 | `payload.requestLimit` 默认 300、硬顶 1000；非正值忽略 | `entry.py::action_generate` |
| 增量结局 | `adapter._last_update_record.outcome`：`incremental` / `no_change` / `full_fallback` / `detector_failure` / `None` | `entry.py::_update_outcome_of` |
| 断点仓库 | `<repo>/.codewiki/temp/dsh-leaf-checkpoint/`，锁文件置于目录外避免 `rmtree` 删除 inode | `fsoft_runtime.py::checkpoint_root` / `_store_lock` |
