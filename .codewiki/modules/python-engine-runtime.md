---
title: Python 引擎运行时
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
fsoft_page: Documentation_Engine_Execution,_Native_Runtime,_and_Validation/Python_Engine_Runtime.md
---
# Python 引擎运行时

## 模块定位与用途

`Python_Engine_Runtime` 是 DSH CodeWiki 插件中**原生 FSoft 引擎的 Python 侧运行时层**，位于 Node 调度层与上游 `codewiki`（FSoft-AI4Code/CodeWiki）引擎之间。它承担的职责被严格限定为「薄入口 + 运行时补丁 + 适配层」，**不实现任何文档生成算法**：依赖图、模块聚类、文章写作、增量 diff 全部由 vendor 的 FSoft 引擎完成。

核心职责包括：

1. **协议入口**：把 Node 侧经 stdin 传入的一行 JSON 请求翻译成一次 FSoft 调用（`doctor` / `generate` / `update` / `cancel`），并把进度帧、终态结果以 JSON-lines 写回真 stdout（`lib/engine/python/entry.py`）。
2. **契约翻译**：把 FSoft 的五段进度映射为 `lib/engine/contract.js` 定义的八段阶段契约，把异常、熔断、取消统一翻译成 `EngineResult` 的 `done` / `partial` / `failed` / `cancelled` 终态。
3. **模型通道熔断与补丁**：在 `Model.request` 等公共出口统计空产出、关闭同源 fallback 与 SDK 重试，防止上游 200 空响应或 429 限流在跨叶子循环里被反复重试放成额度黑洞（`lib/engine/python/channel_breaker.py`）。
4. **增量运行时适配**：为 `LeafAgentRunner` 补齐历史未归属文件的叶子覆盖、支持基于断点的串行增量续跑（`lib/engine/python/fsoft_runtime.py`、`lib/engine/python/tree_coverage.py`）。
5. **源码分析面与独立检索**：统一定义「什么算本仓库源码」的排除清单，并提供一个只读源码、输出检索 JSON 的独立分析入口（`lib/engine/python/source_surface.py`、`lib/engine/python/search_index.py`）。

与相邻模块的关系：

- 上游（Node 侧）调用链、子进程管理、桥接层与结果契约见 引擎 JavaScript 运行时、规划与质量管线；本页只描述 Python 进程内部以及与 Node 的接口约定，不重复说明 `runEngine`、`validateEngineResult`、`startLlmBridge` 的实现。
- 探针脚本与含中文空格路径的测试夹具见 [FSoft 引擎探针工具与夹具](fsoft-engine-probe-tooling-and-fixtures.md)；环境搭建脚本 `tools/fsoft-engine/setup-env.sh` 归属于 [FSoft 引擎探针工具与夹具](fsoft-engine-probe-tooling-and-fixtures.md)，本页仅引用其对本运行时的前置条件。
- 工作区检索消费方（`lib/search/analyzer.js`、`WorkspaceIndex` 等）见 共享基础、产物状态与工作区服务。
- 打包清单 `package.json` 与插件配置 `cordis.patch.yml` 见 构建、打包与配置。

## 架构总览

```mermaid
flowchart TB
    subgraph Node["Node 侧（见 Engine_JavaScript_Runtime_Planning_and_Quality_Pipeline）"]
        NATIVERUN["native-run.js<br/>派生进程与任务编排"]
        CLIENT["client.js::runEngine<br/>JSON-lines 协议收发"]
        BRIDGE["llm-bridge.js<br/>127.0.0.1 OpenAI 兼容桥"]
        CONTRACT["contract.js<br/>阶段枚举与结果校验"]
    end

    subgraph Py["Python_Engine_Runtime（本模块）"]
        ENTRY["entry.py::main<br/>协议守卫 + 动作分发"]
        STAGEMAP["stage_map.py<br/>五段→八段映射"]
        BREAKER["channel_breaker.py<br/>通道熔断补丁"]
        RUNTIME["fsoft_runtime.py<br/>增量适配与断点"]
        COVERAGE["tree_coverage.py<br/>文件归属补齐"]
        SURFACE["source_surface.py<br/>源码排除清单"]
        SEARCHIDX["search_index.py<br/>独立检索分析"]
    end

    subgraph FSoft["vendor/fsoft-codewiki（上游引擎）"]
        ADAPTER["CLIDocumentationGenerator"]
        LEAF["LeafAgentRunner / IncrementalUpdater"]
        ANALYSIS["AnalysisService"]
        MODEL["PydanticAIBackend / UsageModel / call_llm"]
    end

    NATIVERUN --> CLIENT
    NATIVERUN --> BRIDGE
    CLIENT -->|"stdin 一行 JSON"| ENTRY
    ENTRY -->|"stdout progress/result JSON 行"| CLIENT
    CLIENT --> CONTRACT
    ENTRY --> STAGEMAP
    ENTRY --> BREAKER
    ENTRY --> RUNTIME
    RUNTIME --> COVERAGE
    ENTRY --> SURFACE
    SEARCHIDX --> SURFACE
    ENTRY --> ADAPTER
    ADAPTER --> LEAF
    ADAPTER --> ANALYSIS
    LEAF --> MODEL
    MODEL -->|"HTTP /v1/chat/completions"| BRIDGE
    BREAKER -.->|"monkey-patch create_fallback_models / call_llm"| MODEL
    RUNTIME -.->|"包装 __init__ / run"| LEAF
```

### 两条关键红线

1. **协议流不可污染**：`entry.py` 在导入任何 `codewiki` 模块**之前**把 `sys.stdout` 替换为 `_ProtocolOnly`，普通 `write` / `flush` 全部改道 stderr，仅 `emit()` 通过保存的 `_REAL_STDOUT` 写协议行。原因是 click 会缓存 text stdout 包装器，事后替换拦不住 FSoft 的 `print` / `click.secho` / 横幅输出。心跳线程与主线程并发写，由 `_EMIT_LOCK` 保证整行串行。
2. **不读本机凭证库**：入口绕开 FSoft 的 `ConfigManager`（会读 `~/.codewiki/config.json` 与 keyring），只从进程环境变量 `CODEWIKI_BASE_URL`、`CODEWIKI_API_KEY`、`CODEWIKI_MAIN_MODEL`、`CODEWIKI_CLUSTER_MODEL` 组装 config dict；模型通道密钥由 Node 侧 loopback 桥注入，只活在进程环境里，任何错误文案都只提「环境变量名」而不打印值。

### 编码与跨平台边界

Windows 默认 locale（cp936）会导致两类隐蔽故障，入口在顶层主动钉死 UTF-8：

- `_REAL_STDOUT`、`sys.stderr` 用 `reconfigure(encoding="utf-8", errors="replace")`，`sys.stdin` 用 `reconfigure(encoding="utf-8")`（strict，非法字节当场报错而非变乱码路径）。
- `_popen_init_utf8` 给 `subprocess.Popen.__init__` 打默认编码补丁：对未显式指定 `encoding`/`errors` 的 text 模式子进程默认 UTF-8 + `replace`，解决 FSoft 内部 `subprocess.run(..., text=True)` 读取含中文路径的 `git rev-parse` 输出时抛 `UnicodeDecodeError` 的问题。

## 协议与生命周期

`PROTOCOL_VERSION = 1`、`CONTRACT_VERSION = 3`（必须与 `lib/engine/contract.js` 的 `ENGINE_CONTRACT_VERSION` 同步）。进程退出码只表达进程层结果，语义以最后一条 `result` 行为准；协议破坏也以 0 退出 + `failed result` 表达。

```mermaid
sequenceDiagram
    participant Node as client.js::runEngine
    participant Entry as entry.py::main
    participant Bridge as llm-bridge.js
    participant Engine as FSoft CLIDocumentationGenerator

    Node->>Entry: stdin: {requestId, action, ...payload}
    Entry->>Node: stdout: hello {protocolVersion, engine: "fsoft-native"}
    Note over Entry: _model_config 组装配置<br/>install_channel_breaker(payload["emptyStreakLimit"])<br/>install_incremental_adapters(resume)
    Entry->>Entry: 包装 adapter.progress_tracker 与 adapter.generate
    Entry->>Node: stdout: progress {contractVersion:3, stage, percent, writtenCount, ...}
    loop 每 _HEARTBEAT_SEC=10s 与阶段回调
        Engine->>Entry: start_stage / update_stage / complete_stage
        Entry->>Node: stdout: progress（心跳线程补帧）
    end
    Engine->>Bridge: /v1/chat/completions（经 GuardedModel）
    Bridge-->>Engine: 200 / 400 empty_response_breaker / 429
    Entry->>Node: stdout: result {contractVersion:3, outcome, usage, artifacts, ...}
    Note over Node: 按 result 收尾；resultGrace 后未退出则杀进程树
```

### 请求形状与动作

`handle_request()` 同时接受顶层平铺字段 `{requestId, action, ...payload}`（与 `client.js` 一致，优先）与嵌套 `payload` 对象（兼容旧调用方）：

| action | 行为 | 返回 |
| --- | --- | --- |
| `doctor` | 探测 `codewiki` 版本、Python 版本，并执行 `pip check` 验证依赖闭合 | `EngineResult`（`checks` 含 `import` / `python` / `pip`） |
| `generate` | 以 `is_update=False` 执行 `action_generate` | `EngineResult` |
| `update` | 以 `is_update=True` 执行 `action_generate`，并挂载增量适配层 | `EngineResult`（含 `updateOutcome`） |
| `cancel` | 控制面动作：实际取消由 Node 侧杀进程树完成 | `{"cancelled": true}`（不是 `EngineResult`） |

未登记的 action、缺 `requestId`、非法 JSON、空请求行均返回 `engine-protocol` 错误码的 `failed result`。

### 进度事实来源与细节探针

- `bridge_progress()` 替换 `adapter.progress_tracker` 的 `start_stage` / `update_stage` / `complete_stage`，把 FSoft 五段进度转成八段契约帧。百分比由 `stage_map.percent_of()` / `articles_percent()` 计算，引擎内部上限为 90%，剩余 10% 留给 Node 侧索引与提交。
- `writtenCount` 由 `_doc_fingerprints()` 递归比对本轮进场指纹表与当前 `{相对路径: (size, mtime_ns)}` 得出，能同时捕获新增、原地改写与删除，且按 `_WRITTEN_RECOUNT_SEC = 2.0` 节流（阶段切换与完成帧 `force=True` 必算）。这是 `client.js` 判「超时/静默但有进度 → partial」的唯一依据。
- `_DetailHandler` 以只读旁路 handler 临时把 `codewiki.src.be` logger 降到 INFO（同时压高已有 handler 级别避免 stderr 噪音），从逐模块日志正则提取「正在写 X」「已解析 N/M 个源文件」「正在聚类 X」等细节，经 `detail_suffix()` 拼进进度帧；`release_detail_tap()` 在 `generate` 的 `finally` 中还原。
- `_heartbeat()` 每 `_HEARTBEAT_SEC = 10.0` 秒重发当前阶段与当前真实篇数，显著小于 `client.js` 的 `silenceMs`（默认 10 分钟），让面板区分「慢」与「僵死」。

### 结果终态与救援策略

`_classify_exception()` 按异常**类型**（而非消息文本）分类：`IncompleteGenerationError` / `IncompleteDocumentationError` 与 `RuntimeError("Documentation failed for modules: ...")` → `partial`；`APIError` / `ConfigurationError` → `engine-model`；`RepositoryError` → `engine-missing`；`KeyboardInterrupt` → `cancelled`；其余 → `engine-crashed`。

`_salvage()` 在崩溃、模型失败或 `ChannelBreakerTripped` 时，若 `_count_docs()` 发现已写出文章，则降 `partial` 交付已写产物并附 blocker 与真实 `usage`，避免 `native-run.js` 对 `failed` 直接短路、不做状态留档导致下一轮退回全量的死循环；一篇未写才判 `failed`。正常结束时还会把 `adapter.validate_generated_docs()` 的缺页以及 `_last_update_record.calls` 里的 `leaf_agent` / `missing_pages` 失败调用转成 `article-missing` / `article-failed` blockers，并以 `partial` 暴露。

`_done_result()` 汇总 `writtenCount`、`keptCount`、`removedCount`、`unmappedCount`、`updateOutcome` 与 `artifacts.stateFiles`（`_state_files()` 只报磁盘上真实存在的跨轮状态文件，供上层交叉校验），`_align_artifact_commit()` 则修正上游覆盖分支遗留的 `metadata.json::generation_info.commit_id`。

## 子模块总览

| 子模块文档 | 覆盖文件 | 核心关注点 |
| --- | --- | --- |
| [协议入口、进度映射与模型通道熔断](python-engine-runtime-protocol-entry-and-stage-map.md) | `lib/engine/python/entry.py`、`stage_map.py`、`channel_breaker.py` | JSON-lines 协议守卫、五段→八段映射、心跳与细节探针、异常终态分类、空产出衰减熔断与 SDK 补丁 |
| [增量适配与文件归属补齐](python-engine-runtime-incremental-adapters.md) | `lib/engine/python/fsoft_runtime.py`、`tree_coverage.py` | `LeafAgentRunner` 包装、断点读写与回放、`module_tree` 未归属文件补挂规则 |
| [源码分析面与独立检索入口](python-engine-runtime-analysis-surface.md) | `lib/engine/python/source_surface.py`、`search_index.py` | 排除清单（wiki 产物 / vendor / 孤立 gitlink）、只读检索 JSON 输出 |

上述三个子模块文档由子代理生成或直接编写后，均以本页为中心互相交叉引用；`entry.py` 与 `source_surface.py` 的职责边界、以及与 Node 侧 `runEngine` / `startLlmBridge` / `analyzeWorkspace` 的契约对接见各子模块页面。

## 环境依赖与部署约束

Python 侧依赖由 `tools/fsoft-engine/setup-env.sh` 在插件仓库**之外**的独立 venv 中建立：按 `tools/fsoft-engine/locked-requirements.txt` 以 `--no-deps` + `-c constraints.txt` 精确落盘（避免 openai / pydantic-ai-slim 版本约束冲突导致的 `ResolutionImpossible`），再 editable 安装 FSoft 源码、`pip check` 验证闭合、预下载 `tree_sitter_language_pack` grammar（dart / go / javascript / lean / typescript / vue / zig）、最后做 import 冒烟。`package.json` 将该脚本与约束/冻结清单列入发布文件。

`cordis.patch.yml` 与 `index.js` 的 Config 提供 `nativeEngine`（默认 `true`）、`nativeEnginePython`（留空读 `DSH_CODEWIKI_PYTHON` 再退回 `python`，不做启发式查找）、`nativeEngineEntry`（默认 `lib/engine/python/entry.py`）、`nativeEngineTimeoutMs`（默认 180 分钟）。环境不闭合时由 `doctor` 动作以 `engine-deps` 明确失败，而不是在生成中途崩掉。

```mermaid
flowchart LR
    SETUP["setup-env.sh"] --> LOCK["locked-requirements.txt<br/>+ constraints.txt"]
    SETUP --> VENV["独立 venv<br/>--no-deps 精确落盘"]
    VENV --> CHECK["pip check + grammar 预下载<br/>+ import 冒烟"]
    CHECK --> ENTRY["entry.py<br/>doctor / generate / update"]
    ENTRY -->|"依赖缺失"| FAIL["engine-deps / engine-missing"]
    ENTRY -->|"依赖闭合"| RUN["FSoft 原生编译"]
```