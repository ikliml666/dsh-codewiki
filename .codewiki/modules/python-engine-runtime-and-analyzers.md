---
title: Python 引擎运行时与分析器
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
fsoft_page: Native_workspace_analysis,_search,_and_validation_toolchain/Python_engine_runtime_and_analyzers.md
---
# Python 引擎运行时与分析器

本模块是 `dsh-codewiki` 原生 FSoft 引擎通道的 **Python 侧薄运行时**。它不实现依赖图、聚类、文章写作或增量 diff 算法——这些全部由仓库内 vendor 的 `codewiki`（`CLIDocumentationGenerator`）完成；本模块负责的是把 Node 侧的 JSON-lines 协议请求转换为一次 FSoft 调用，守住协议流与凭证边界，将 FSoft 的五段进度翻译为引擎八段契约，并在长任务、模型故障与增量续跑的现实条件下保证结果可交付、可诊断、可恢复。

模块同时提供一个**独立的只读检索分析入口**（`search_index.py`），供工作区索引构建使用，不进入 Wiki 生成管线。

## 与系统其他部分的关系

- 上游调用方：`lib/engine/client.js::runEngine` 以一行 JSON（`{requestId, action, ...payload}`）通过 stdin 启动 `entry.py`，按 `contractVersion` 解析 `progress` / `result` 帧；`lib/engine/llm-bridge.js::startLlmBridge` 在 `127.0.0.1` 上提供 OpenAI 兼容的模型通道，密钥只以进程环境变量注入。
- 模型通道熔断契约：`lib/engine/llm-bridge.js` 与 `channel_breaker.py` 共享 `empty_response_breaker` 错误码与 `emptyStreakLimit` 阈值，两侧采用同一套「空产出 +1 / 有产出 -1」衰减语义。
- 检索索引：`lib/search/analyzer.js::analyzeWorkspace` 以 `--repo <path>` 调用 `search_index.py`，读取单行 JSON 结果（`schemaVersion` / `components` / `calls` / `coverage`）。详见 [Workspace_search_indexing_and_ranking](workspace-search-indexing-and-ranking.md)。
- 引擎编排与质量门：结果契约与阶段枚举由 `lib/engine/contract.js` 定义，执行编排见 [Engine_orchestration_and_quality_control](engine-orchestration-and-quality-control.md)。
- 图探针与 vendor 分析器验证工具见 [FSoft_engine_graph_probes_and_analyzer_validation_tools](fsoft-engine-graph-probes-and-analyzer-validation-tools.md)。
- 运行环境准备由 `tools/fsoft-engine/setup-env.sh` 完成：按 `locked-requirements.txt` 以 `--no-deps` 落盘冻结环境、editable 安装 vendor 引擎、`pip check` 验证依赖闭合、预下载 tree-sitter grammar 并做 import 冒烟；`cordis.patch.yml` 中 `nativeEngine` / `nativeEnginePython` / `nativeEngineEntry` / `nativeEngineTimeoutMs` 决定解释器与入口。详见 [Build,_packaging_and_configuration](build-packaging-and-configuration.md)。

## 架构总览

```mermaid
flowchart TB
  subgraph Node["Node 侧（lib/engine）"]
    Client["client.js::runEngine<br/>JSON-lines 协议读写"]
    Bridge["llm-bridge.js::startLlmBridge<br/>OpenAI 兼容 loopback 桥"]
    Plan["native-run.js<br/>环境/水量/基线编排"]
  end

  subgraph Python["Python 引擎运行时（lib/engine/python）"]
    Entry["entry.py::main / handle_request<br/>协议守卫 + 动作分发"]
    StageMap["stage_map.py<br/>五段→八段映射"]
    Surface["source_surface.py<br/>源码分析面排除清单"]
    Breaker["channel_breaker.py::ChannelBreaker<br/>模型通道空产出熔断"]
    Runtime["fsoft_runtime.py<br/>增量适配与跨任务断点"]
    Coverage["tree_coverage.py::adopt_unowned_files<br/>未归属文件补挂"]
    SearchIdx["search_index.py::main<br/>独立只读检索分析"]
  end

  subgraph FSoft["vendor/fsoft-codewiki（第三方引擎）"]
    Adapter["CLIDocumentationGenerator / ProgressTracker"]
    Updater["IncrementalUpdater / LeafAgentRunner"]
    Analysis["AnalysisService<br/>结构 + 调用图"]
  end

  Client -->|"stdin: 一行 JSON<br/>stdout: progress/result"| Entry
  Plan -->|"CODEWIKI_BASE_URL / API_KEY / MAIN_MODEL"| Bridge
  Bridge -->|"/v1/chat/completions"| Breaker
  Entry -->|"doctor / generate / update / cancel"| Adapter
  Entry --> StageMap
  Entry --> Surface
  Entry --> Breaker
  Entry --> Runtime
  Runtime --> Coverage
  Adapter --> Updater
  Adapter --> Analysis
  SearchIdx --> Surface
  SearchIdx --> Analysis
  SearchIdx -->|"stdout: 检索 JSON"| Node
```

## 协议与数据流

```mermaid
sequenceDiagram
  participant N as Node client.js
  participant B as llm-bridge.js
  participant E as entry.py
  participant K as channel_breaker.py
  participant F as CLIDocumentationGenerator

  N->>E: stdin 一行 JSON {requestId, action, ...payload}
  E-->>N: hello {protocolVersion, engine: fsoft-native}
  E->>E: 顶层替换 sys.stdout 为 _ProtocolOnly；UTF-8 钉死三条流与 Popen
  E->>K: install(payload["emptyStreakLimit"])（先于建 adapter）
  K->>K: 关闭 openai SDK 重试；替换 create_fallback_models / call_llm
  E->>F: 构造 config 并调用 adapter.generate()
  loop 五段进度 + 10s 心跳
    F->>E: start/update/complete_stage 或日志细节探针
    E-->>N: progress {contractVersion:3, stage, percent, writtenCount, detail}
  end
  F->>K: 模型请求（UsageModel → GuardedModel）
  K->>B: HTTP /v1/chat/completions
  B-->>K: 200（产出/空产出）或 400 empty_response_breaker / 429
  K-->>F: 正常响应或抛 ChannelBreakerTripped（BaseException）
  E-->>N: result {contractVersion:3, outcome, blockers, usage, artifacts, updateOutcome}
```

## 核心职责分工

| 文件 | 关键组件 | 职责 |
| --- | --- | --- |
| `lib/engine/python/entry.py` | `_ProtocolOnly`、`_popen_init_utf8`、`main`、`handle_request`、`action_generate`、`action_doctor`、`bridge_progress` | JSON-lines 协议入口、stdout 守卫、UTF-8 边界、五段→八段进度桥接、10s 心跳与细节探针、产物目录排他锁、异常分类与契约终态 |
| `lib/engine/python/channel_breaker.py` | `ChannelBreaker`、`ChannelBreakerTripped`、`install` | 进程级空产出压力计数、跨叶子熔断、禁用同源 fallback 与 SDK 重试、拦截桥侧 400 熔断与 429 限流 |
| `lib/engine/python/stage_map.py` | `articles_percent`、`map_stage`、`percent_of` | Node 与 Python 共享的阶段/百分比枚举口径（纯函数），进度上限 90% |
| `lib/engine/python/fsoft_runtime.py` | `_store_lock`、`install_incremental_adapters`、`_run_leaf_once` | 冻结执行计划与逐叶进度断点、跨任务续跑、失败叶子回滚与断点保留 |
| `lib/engine/python/tree_coverage.py` | `file_owner`、`adopt_unowned_files` | module_tree 未收录文件的叶子归属补挂，避免每轮增量在覆盖校验处失败 |
| `lib/engine/python/source_surface.py` | `_gitmodules_paths`、`source_exclude_patterns` | 源码分析面排除清单（wiki 产物、vendor 目录、孤立 gitlink）的唯一定义处 |
| `lib/engine/python/search_index.py` | `main`、`analyze` | 只读调用图分析入口，输出检索 JSON，不进入 Wiki 生成管线 |

## 设计红线与不变量

1. **协议流不可污染**：`entry.py` 在导入任何 `codewiki` 模块之前替换 `sys.stdout` 为 `_ProtocolOnly`，普通 `write` / `flush` 改道 stderr，仅 `emit()` 使用保存的真实 stdout 句柄；`_EMIT_LOCK` 保证心跳线程与主线程整行串行写出。
2. **不读本机凭证库**：`_model_config()` 只从 `CODEWIKI_BASE_URL` / `CODEWIKI_API_KEY` / `CODEWIKI_MAIN_MODEL`（及可选 `CODEWIKI_CLUSTER_MODEL`）读取模型通道，绕开 `ConfigManager`，错误信息绝不回显密钥值。
3. **UTF-8 边界自洽**：顶层把 stdin/stdout/stderr `reconfigure` 为 UTF-8（stdin 用 strict，流用 replace），并给 `subprocess.Popen.__init__` 打 `_popen_init_utf8` 补丁，使 FSoft 内部 `text=True` 子进程调用在 Windows 上不会因 cp936 解码中文路径崩溃。
4. **契约版本单一来源**：`CONTRACT_VERSION = 3` 必须与 `lib/engine/contract.js::ENGINE_CONTRACT_VERSION` 同步；`PROTOCOL_VERSION = 1` 与 `ENGINE_STAGES` 分别由 `stage_map.py` 镜像并与 Node 侧测试双向对账。
5. **结果语义以 `result` 行为准**：进程退出码只表达进程层状态；协议破坏也以 0 退出 + `failed` result 表达，让 Node 侧拿到结构化原因。熔断信号 `ChannelBreakerTripped` 继承 `BaseException`，穿过引擎中的 `except Exception` 后在 `action_generate` 显式收口为 `partial`（已写文章照常交付）或 `failed`（零产出）。
6. **进度必须反映真实产物**：`writtenCount` 由 `_doc_fingerprints()` 按 `(size, mtime_ns)` 比对进场指纹表计算，能识别新增、改写与删除；阶段切换与完成帧强制重算，普通帧按 `_WRITTEN_RECOUNT_SEC = 2.0` 节流。这是 Node 侧区分「超时但有进展 → partial」与「零进展 → failed」的唯一依据。
7. **排他写入**：`_acquire_docs_dir_lock()` 在 `docsDir` 同级使用常驻锁文件（`.engine.lock` + `.pid`）与 OS 文件锁，确认是残留的 `entry.py` 进程树才终止接管，避免 PID 复用误杀。

## 子模块索引

下列四份子模块文档按「协议入口与阶段映射 → 模型通道熔断 → 增量断点与树覆盖 → 源码分析面与检索入口」划分，覆盖本模块全部 7 个 Python 文件；以下链接均为 `generate_sub_module_documentation` 实际生成的最终页面名：

- [Python_engine_runtime_and_analyzers_protocol_entry](python-engine-runtime-and-analyzers-protocol-entry.md)：`entry.py` 协议守卫、动作分发、进度桥接与异常终态，以及 `stage_map.py` 的阶段/百分比口径
- [Python_engine_runtime_and_analyzers_model_channel_breaker](python-engine-runtime-and-analyzers-model-channel-breaker.md)：`channel_breaker.py` 的进程级空产出压力熔断与上游错误拦截
- [Python_engine_runtime_and_analyzers_incremental_checkpoint](python-engine-runtime-and-analyzers-incremental-checkpoint.md)：`fsoft_runtime.py` 的跨任务冻结计划/逐叶断点与 `tree_coverage.py` 的未归属文件补挂
- [Python_engine_runtime_and_analyzers_source_surface_and_search](python-engine-runtime-and-analyzers-source-surface-and-search.md)：`source_surface.py` 的排除清单与 `search_index.py` 的只读检索分析入口
