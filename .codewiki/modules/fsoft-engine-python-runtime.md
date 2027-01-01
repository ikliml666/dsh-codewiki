---
title: FSoft 原生引擎 Python 运行时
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
fsoft_page: Wiki_generation_and_quality_engine/Fsoft_Engine_Python_runtime.md
---
# FSoft 原生引擎 Python 运行时

`Fsoft_Engine_Python_runtime` 是 DSH CodeWiki 插件驱动上游 FSoft（`codewiki`）原生引擎的 **Python 运行时层**，位于 `lib/engine/python/`。它不实现依赖图、聚类或文章写作算法（这些全部由 `CLIDocumentationGenerator` 完成），而是提供一个稳定、可观测、可中止的进程边界：把 Node 侧一行 JSON 请求翻译成一次 FSoft 调用，把 FSoft 的五段进度翻译成引擎八段契约，把成功/失败/取消翻译成统一结果，并在长跑、空产出与崩溃场景下保护额度与已有产物。

纪律是这套运行时的核心：

- **不读本机凭证库**：跳过 `ConfigManager`，模型通道完全由 Node 侧 loopback 桥经进程环境变量注入（`CODEWIKI_BASE_URL` / `CODEWIKI_API_KEY` / `CODEWIKI_MAIN_MODEL` / `CODEWIKI_CLUSTER_MODEL`）。
- **不让 FSoft 的 stdout 污染协议流**：在导入任何 `codewiki` 模块之前接管 `sys.stdout`。
- **不修改 vendor 源码**：所有适配均为进程内 monkeypatch 或旁路观测，FSoft 本体以 editable 方式安装在独立 venv 中（见 `tools/fsoft-engine/setup-env.sh`，以及 [构建、补丁、清单与环境配置](build-patch-manifest-and-environment-configuration.md)）。

## 架构总览

```mermaid
flowchart TB
  Node["Node 侧调度与协议层<br/>lib/engine/client.js / native-run.js"]
  Bridge["loopback LLM 桥<br/>lib/engine/llm-bridge.js"]
  Env["进程环境变量<br/>CODEWIKI_*"]
  Entry["薄入口 entry.py<br/>JSON-lines 协议 / 结果契约"]
  Stage["stage_map.py<br/>五段进度 → 八段契约"]
  Surface["source_surface.py<br/>源码排除清单"]
  Breaker["channel_breaker.py<br/>进程级空产出熔断"]
  Runtime["fsoft_runtime.py<br/>增量计划冻结与断点续跑"]
  Coverage["tree_coverage.py<br/>module_tree 未归属文件补齐"]
  FSoft["FSoft codewiki<br/>CLIDocumentationGenerator / IncrementalUpdater"]
  Search["search_index.py<br/>独立检索分析入口"]
  SearchConsumer["Workspace 检索侧<br/>只读源码，输出 JSON"]

  Node -->|"stdin 一行 JSON"| Entry
  Node -.->|"spawnPlan / 环境变量"| Env
  Bridge --> Env
  Entry -->|"进度与结果 JSON 行"| Node
  Entry --> Stage
  Entry --> Surface
  Entry --> Breaker
  Entry -->|"config dict + adapter"| FSoft
  Breaker -.->|"patch create_fallback_models / call_llm"| FSoft
  FSoft -.->|"HTTP /v1/chat/completions"| Bridge
  Runtime -->|"patch IncrementalUpdater.run / LeafAgentRunner.run"| FSoft
  Runtime --> Coverage
  Entry -.->|"is_update 时安装"| Runtime
  Surface --> Search
  Search --> SearchConsumer
```

### 与上下层模块的接口

| 对端 | 契约/职责 | 参见 |
| --- | --- | --- |
| `lib/engine/client.js` | 以 `{requestId, action, ...payload}` 平铺写 stdin，读取 `hello` / `progress` / `result` 帧；负责超时、静默、取消与结果宽限 | [引擎执行客户端与进程生命周期](engine-execution-client-and-process-lifecycle.md) |
| `lib/engine/contract.js` | `ENGINE_CONTRACT_VERSION = 3`、八段 `ENGINE_STAGES`、`EngineResult` 校验与 blocker 枚举 | [引擎结果契约校验](engine-result-contract-validation.md) |
| `lib/engine/llm-bridge.js` | loopback OpenAI 兼容桥；空产出熔断阈值 `emptyStreakLimit` 与 Python 侧同源同值，熔断回 `400` + `empty_response_breaker` | [引擎 LLM 与 OpenAI 桥](engine-llm-and-openai-bridges.md) |
| `lib/engine/process-tree.js` | 取消时杀整棵进程树；入口的 `cancel` 只作控制面应答 | [引擎执行客户端与进程生命周期](engine-execution-client-and-process-lifecycle.md) |
| `lib/engine/apply-plan.js` / `quality-gate.js` | 消费 `EngineResult` 的 `outcome`、`updateOutcome`、`blockers`、`artifacts.stateFiles` 与用量 | [引擎计划应用与输出选择](engine-plan-application-and-output-selection.md)、[引擎文档质量与映射](engine-documentation-quality-and-mapping.md) |
| `lib/search/*` | `search_index.py` 提供构建期只读源码分析 JSON，不进入 Wiki 生成管线 | [工作区检索与排序](search-indexing-and-ranking.md) |

## 请求—响应协议时序

```mermaid
sequenceDiagram
  participant N as Node runEngine
  participant B as loopback LLM 桥
  participant E as entry.py
  participant C as channel_breaker
  participant F as FSoft CLIDocumentationGenerator

  N->>E: spawn + stdin {"requestId","action": "generate|update|doctor|cancel", ...payload}
  E-->>N: {"type":"hello","protocolVersion":1,"engine":"fsoft-native"}
  alt action = doctor
    E->>E: _engine_version() + pip check
    E-->>N: progress(env) + result(EngineResult)
  else action = cancel
    E-->>N: result({"cancelled": true})
  else generate / update
    E->>C: install(payload["emptyStreakLimit"])
    E->>F: 构造 config dict 与 adapter（安装增量适配）
    E->>F: bridge_progress + adapter.generate()
    loop FSoft 五段进度
      F-->>E: start_stage / update_stage / complete_stage
      E->>E: stage_map + _doc_fingerprints + detail_suffix
      E-->>N: progress(八段契约, writtenCount, percent, detail)
    end
    F->>B: 模型请求（经 GuardedModel / guarded_call_llm）
    B-->>F: 200 产出 / 200 空产出 / 400 empty_response_breaker / 429
    F-->>C: GuardedModel.request 或 guarded_call_llm
    C-->>E: ChannelBreakerTripped(BaseException) 或正常返回
    E-->>N: result(EngineResult: done / partial / failed / cancelled)
  end
```

## 子模块概览

本模块按职责拆分为三个子模块，详细实现见各自文档：

### [入口协议、进度映射与模型通道熔断](fsoft-engine-python-runtime-protocol-and-progress.md)

- `entry.py`：JSON-lines 薄入口，`_ProtocolOnly` stdout 守卫与 `_popen_init_utf8` UTF-8 补丁；`doctor` / `generate` / `update` / `cancel` 四个动作；`bridge_progress` 把 FSoft 五段进度、心跳线程、日志细节探针（`_DetailHandler`）与产物指纹表（`_doc_fingerprints`）合成八段契约帧；异常分类与 `_salvage` 部分交付。
- `stage_map.py`：FSoft 五段 → 引擎八段的纯函数映射、权重与 90% 上限、`articles_percent` 按已写篇数算写作进度、增量轮旁路识别。
- `channel_breaker.py`：进程级空产出压力计数（`ChannelBreaker.note` 采用衰减而非清零语义）、`ChannelBreakerTripped(BaseException)` 契约、`GuardedModel` 与 `guarded_call_llm` 双通道补丁、同源 fallback 拆除与 429 立即判停。

### [增量执行计划冻结与依赖图覆盖补齐](fsoft-engine-python-runtime-incremental-adapters.md)

- `fsoft_runtime.py`：`install_incremental_adapters` 包装 `IncrementalUpdater.run` 与 `LeafAgentRunner.run`，把首轮 `_plan` 冻结到 `dsh_leaf_plan.json`、按叶子追加 `dsh_leaf_progress.jsonl`，并在 `resume=True` 时校验图哈希、按精确相对路径恢复现场、回放账本 delta 后直接续跑剩余叶子。
- `tree_coverage.py`：`adopt_unowned_files` 与 `file_owner` 按「同文件 → 同目录 → 邻居多数 → 目录最近邻」把历史未归属文件补挂到已有叶子，消除每轮增量的 `Invalid module file coverage` 自愈失败。

### [源码分析面与独立检索入口](fsoft-engine-python-runtime-source-surface-and-search.md)

- `source_surface.py`：`WIKI_PRODUCT_PATTERNS` / `VENDOR_PATTERNS` 与 `dangling_gitlink_patterns`（`_gitmodules_paths`）唯一定义处，避免 import `entry.py` 导致 stdout 守卫劫持探针输出。
- `search_index.py`：独立只读分析入口，复用 `source_exclude_patterns`，经 `AnalysisService` 输出 `schemaVersion: 1` 的 components / calls / coverage JSON。

## 子模块文档索引

| 子模块文档 | 覆盖的组件 |
| --- | --- |
| [Fsoft_Engine_Python_runtime_protocol_and_progress.md](fsoft-engine-python-runtime-protocol-and-progress.md) | `entry.py`（`_ProtocolOnly`、`_popen_init_utf8`、`main`）、`stage_map.py`（`articles_percent`）、`channel_breaker.py`（`ChannelBreaker`） |
| [Fsoft_Engine_Python_runtime_incremental_adapters.md](fsoft-engine-python-runtime-incremental-adapters.md) | `fsoft_runtime.py`（`_list_md_files`、`install_incremental_adapters`）、`tree_coverage.py`（`file_owner`、`adopt_unowned_files`） |
| [Fsoft_Engine_Python_runtime_source_surface_and_search.md](fsoft-engine-python-runtime-source-surface-and-search.md) | `source_surface.py`（`_gitmodules_paths`、`source_exclude_patterns`）、`search_index.py`（`main`、`analyze`） |

## 环境依赖与运行约束

`tools/fsoft-engine/setup-env.sh` 在插件仓库**之外**建立独立 venv：按 `locked-requirements.txt` 以 `--no-deps` 直接落盘冻结快照（避免 openai / pydantic-ai-slim / pydantic 版本约束冲突导致的 `ResolutionImpossible`），editable 安装 FSoft 源码，随后执行 `pip check`、预下载 `tree_sitter_language_pack` 语法（dart/go/javascript/lean/typescript/vue/zig）与 import 冒烟。`entry.py` 的 `doctor` 动作在执行期间再做同样的 `pip check` 与版本探测，把环境残缺以结构化 `engine-missing` / `engine-deps` 返回，而不是让生成中途崩溃。

关键不变量：

1. `CONTRACT_VERSION = 3` 必须与 `lib/engine/contract.js` 的 `ENGINE_CONTRACT_VERSION` 同步；`PROTOCOL_VERSION = 1`。
2. `emptyStreakLimit` 由 Node 侧通过 payload 下标下发，熔断阈值两侧必须同源同值（0 表示关闭熔断），缺失时直接 `KeyError` 而不使用默认值。
3. 进度帧的 `writtenCount` 是超时/静默判 `partial` 的唯一依据，因此采用 `(size, mtime_ns)` 指纹差而不是篇数差，并按 `_WRITTEN_RECOUNT_SEC` 节流、阶段切换/完成强制重算。
4. 心跳 `_HEARTBEAT_SEC = 10s` 必须显著小于 `client.js` 的 `silenceMs`（默认 10 分钟）；心跳不推进百分比，只重发当前阶段与真实篇数，用于区分「慢」与「僵死」。
5. 熔断信号 `ChannelBreakerTripped` 继承 `BaseException`，穿过 FSoft 内部的 `except Exception` 后由 `action_generate` 显式收口为 `partial`/`failed`，并从账本补齐真实用量。
