---
title: Python 引擎入口与阶段协议
type: module
source_files:
  - lib/engine/python/entry.py
  - lib/engine/python/stage_map.py
tags: []
generated_by: fsoft-native
fsoft_page: engine_runtime_and_platform_foundation/engine_python_runtime/engine_python_runtime_entry_protocol.md
---
# Python 引擎入口与阶段协议

## 简介与目的

本模块是 FSoft 原生引擎（`codewiki` / `CLIDocumentationGenerator`）与 Node 侧引擎运行时之间的**薄入口与协议边界**，由两个 Python 文件组成：

- `lib/engine/python/entry.py`：JSON-lines 协议入口。它把 stdin 上的一行请求翻译成一次 FSoft 调用（`doctor` / `generate` / `update` / `cancel`），把五段 FSoft 进度翻译成引擎八段契约并以 JSON 行推给 Node，把成功/失败/取消翻译成 `EngineResult`，并守住两条红线——不读本机凭证库、不让 FSoft 的打印污染协议流。
- `lib/engine/python/stage_map.py`：纯函数的阶段映射表。它是 Node 与 Python 唯一共享的**枚举口径**，把 FSoft 的 5 段进度映射为契约的 8/9 段阶段名，并计算整体百分比。

**关键定位：本模块不是算法实现。** 依赖图、聚类、文章写作、增量 diff 全部由 FSoft 自己完成；本模块只负责协议、观测、环境注入和结果归一。它属于 [`engine_python_runtime`](engine-python-runtime.md) 的一部分，与同层的模型护栏、并行适配器、源码面模块并列：

- [模型通道护栏与历史压缩](engine-python-runtime-model-guard.md)（`channel_breaker.py`、`history_compaction.py`）——本入口在 `action_generate` 里通过 `install_channel_breaker` 接入。
- [并行运行时适配器](engine-python-runtime-parallel-adapters.md)（`fsoft_runtime.py`、`full_parallel_runtime.py`、`tree_coverage.py`）——本入口在 `action_generate` 里安装全量/增量并行适配器。
- [源码分析面](engine-python-runtime-source-surface.md)（`source_surface.py`）——排除规则在此入口 re-export，供探针复用。

上游调用方是 Node 侧 [`engine_runtime`](engine-runtime.md) 的 `lib/engine/client.js::runEngine`（生成/消费协议行）与 [`engine_llm_bridges`](engine-llm-bridges.md) 的 `lib/engine/llm-bridge.js::startLlmBridge`（注入循环回环模型通道）。结果契约的校验语义在 [`documentation_analysis_and_planning`](documentation-analysis-and-planning.md) 的 `lib/engine/contract.js::validateEngineResult` 中定义；本入口的 `CONTRACT_VERSION = 3` 必须与那里的 `ENGINE_CONTRACT_VERSION` 同步。

> **本文档结构**：由于两个核心文件的规模低于子模块拆分的门槛，本页直接完整覆盖 `lib/engine/python/entry.py`（`_ProtocolOnly`、`_popen_init_utf8`、`main`）与 `lib/engine/python/stage_map.py`（`articles_percent`），未生成独立的子模块页面。两者之间及与同层模块、上下游模块的交叉引用均在本页内给出。

## 架构概览

```mermaid
flowchart TD
    N["Node 侧 runEngine（client.js）"] -->|"stdin: 一行 JSON 请求"| E["entry.py::main"]
    B["Node 侧 llm-bridge.js（loopback 模型通道）"] -->|"环境变量 CODEWIKI_*"| E
    E --> H["handle_request：动作分发"]
    H --> D["action_doctor：环境可信性"]
    H --> G["action_generate：生成/增量更新"]
    H --> C["action cancel：立即回 cancelled"]
    G --> CFG["_model_config / config 组装"]
    CFG --> CB["channel_breaker.install 熔断护栏"]
    CB --> PA["full_parallel_runtime / fsoft_runtime 并行适配器"]
    PA --> AD["CLIDocumentationGenerator.generate"]
    AD --> PB["bridge_progress：进度桥接"]
    PB --> SM["stage_map.py：阶段映射与百分比"]
    PB --> OUT["emit_progress：协议进度帧"]
    AD --> RES["终态归一：done / partial / failed / cancelled"]
    RES --> EM["emit_result：协议结果帧"]
    D --> EM
    C --> EM
    OUT --> N
    EM --> N
```

### 协议不变量（与 `lib/engine/client.js` 的约定）

1. **stdout 只承载协议行**：`hello` / `progress` / `result` 三类 JSON 行。所有协议写出必须经 `emit()`，由全局 `_EMIT_LOCK` 串行化整行写入，避免心跳线程与主线程交错写出半行 JSON。
2. **语义以 `result` 行为准**：进程退出码只表达进程层结果。协议破坏也用 `0` 退出 + `failed result` 表达，让 Node 侧拿到结构化失败原因而不是一句 `exit 1`。
3. **阶段名来自契约枚举**：进度帧的 `stage` 与结果帧的 `stage` 都必须是 `stage_map.ENGINE_STAGES` 中的名字，与 `contract.js` 的 `ENGINE_STAGES` 双向对账。
4. **契约版本单一来源**：`PROTOCOL_VERSION = 1`、`CONTRACT_VERSION = 3` 是常量，避免了过去 5 处字面量 `1` 分散导致「同一进程报两个契约版本」。

## 核心组件与职责

### `lib/engine/python/entry.py`

| 组件 | 职责 |
| --- | --- |
| `_ProtocolOnly` | `sys.stdout` 的替身：普通 `write` / `flush` 全部改道 stderr（变成日志），协议行走保存下来的真实 stdout 句柄 `_REAL_STDOUT`。`isatty()` 返回 `False`，`fileno()` 返回 stderr 句柄，`encoding` 为 `utf-8`。 |
| `_popen_init_utf8` | 给 `subprocess.Popen.__init__` 打补丁：对未显式指定 `encoding` / `errors` 的 text 模式子进程调用默认使用 UTF-8，避免 Windows 下 `text=True` 按 locale（gbk）解码含中文的 git 路径导致 `UnicodeDecodeError`。 |
| `main` | 入口主循环。先 `emit_hello`，读取一行 stdin；非法/空行返回 `engine-protocol` 失败；合法请求交给 `handle_request`，最后 `emit_result` 并 `return 0`。`KeyboardInterrupt` 时尽力回一条 `cancelled`。 |

除三个核心组件外，文件还包含大量支撑函数，是理解入口行为的重要部分：

- **协议写出**：`emit`、`emit_hello`、`emit_progress`、`emit_result`、`failure`。
- **细节探针**：`attach_detail_tap` / `release_detail_tap` / `detail_suffix` 与 `_DETAIL_PATTERNS`，临时把 `codewiki.src.be` 降到 INFO 并挂只读 handler，从日志里抽取「正在写 X / 正在聚类 X / 已解析 N/M 个源文件」等细节，拼进进度帧 `message`。
- **环境探测**：`action_doctor`、`_engine_version`、`_pip_check`，检查 `codewiki` 可导入与 `pip check` 依赖闭合，返回 `checks` 列表。
- **模型通道**：`_model_config` 从进程环境变量 `CODEWIKI_BASE_URL` / `CODEWIKI_API_KEY` / `CODEWIKI_MAIN_MODEL` / `CODEWIKI_CLUSTER_MODEL` 读取配置，错误信息只说「环境变量」不打印值；显式读取环境变量而非 `ConfigManager`，避免触碰 `~/.codewiki/config.json` 或系统 keyring。
- **进度桥接**：`bridge_progress` 替换 `adapter.progress_tracker` 的 `start_stage` / `update_stage` / `complete_stage`，记录真实篇数、识别增量轮、补心跳线程。
- **结果归一**：`_done_result`、`failure`、`_cancelled_result`、`_classify_exception`、`_salvage`、`_usage_of` / `_usage_of_ledger`、`_failed_calls_of` / `_failed_blockers`、`_counts_of`、`_state_files`、`_doc_fingerprints` 等。

### `lib/engine/python/stage_map.py`（纯函数）

| 组件 | 职责 |
| --- | --- |
| `articles_percent` | 按「已写篇数 / 预期篇数」计算 `articles` 槽位内的百分比。用于 FSoft 阶段 3 与增量轮的进度计算——这两段的 `stage_progress` 恒为 0（上游 `update_stage` 被 `if self.verbose:` 门控，入口传 `verbose=False`），真实篇数是唯一进度事实。 |

文件还定义了映射表与辅助函数：

- `ENGINE_STAGES`：`env` / `graph` / `cluster` / `articles` / `proofread` / `validate` / `index` / `baseline` / `commit`，与 `contract.js` 完全一致。
- `FSOFT_STAGE_NAMES` / `FSOFT_STAGE_WEIGHTS`：FSoft 五段的镜像，权重为 0.40 / 0.20 / 0.30 / 0.05 / 0.05。
- `FSOFT_TO_ENGINE`：1→graph、2→cluster、3→articles、4/5→validate。
- `map_stage`：FSoft 阶段号 → 引擎阶段名，未知阶段归到 `articles`（不抛错，旁路观测不能打断编译）。
- `percent_of`：FSoft (阶段号, 阶段内进度) → 整体百分数 0..90，剩余 10% 留给 Node 侧收尾（index / baseline / commit）。
- `is_incremental`：按 `description` 中的 `incremental update` 标记识别增量轮（增量轮复用阶段号 2 但语义是写文章）。

## 功能流程详解

### 1. 协议流守卫与编码自洽

**为什么 stdout 一开始就被接管**：FSoft 大量使用 `print` / `click.secho` / `print_banner` 往 stdout 写人类文案，而 click 会缓存 text stdout 包装器（click 8.5 的 `_default_text_stdout` 带 cache），「事后替换 `sys.stdout`」拦不住已缓存的引用。因此入口在导入任何 `codewiki` 模块之前就把 `sys.stdout` 换成 `_ProtocolOnly` 守卫：普通写改道 stderr，协议行通过保存的 `_REAL_STDOUT` 写出。连 `flush` 也改道，避免进度条 flush 把半行日志挤进协议流。

**编码三流水位**：入口启动时把 `stdout` / `stderr` 钉成 UTF-8（`errors="replace"`），把 `stdin` 钉成 UTF-8（`strict`）。stdout/stderr 保证中文错误信息不乱码，stdin 保证含中文路径的请求行不被按 cp936 误解码（否则 `repoPath` 变成乱码串，入口误报「仓库路径不存在」）。`_popen_init_utf8` 进一步兜住 FSoft 内部 `subprocess.run(..., text=True)` 的子进程 text 解码，避免 `git rev-parse` 返回中文路径时 reader 线程抛 `UnicodeDecodeError`。

### 2. 请求分发（`handle_request`）

- 请求必须是 JSON 对象且带非空 `requestId`，否则返回 `engine-protocol` 失败。
- `action` 必须是 `doctor` / `generate` / `update` / `cancel` 之一。
- 入参形状兼容两种：契约与 `client.js` 按 `{requestId, action, ...payload}` **平铺**发送；同时兼容显式 `msg.payload` 对象（顶层平铺优先）。历史上只读 `msg["payload"]` 曾导致 `repoPath` / `docsDir` / `commitId` / `updateOptions` 全部丢失，触发 `_native-state/docs/_native-state/docs/...` 自嵌套等严重问题。
- `cancel` 立即回 `{"cancelled": True}`（控制面动作，不是编译结果），实际取消由 Node 侧杀进程树完成。

### 3. `doctor` 动作

`action_doctor` 发出 `env` 阶段的进度帧，检查：

1. `codewiki` 是否可导入（`_engine_version` 先读 `__version__`，再回退 `importlib.metadata.version`）；
2. Python 版本；
3. `python -m pip check` 依赖闭合（超时 120s）。

缺引擎返回 `engine-missing`，依赖未闭合返回 `engine-deps`，否则返回 `done` 并带 `checks` 与 `engine.deps` 明细。这与构建脚本 [`tools/fsoft-engine/setup-env.sh`](build-and-config.md) 的验收步骤同源：脚本用 `--no-deps` 安装冻结快照、editable 安装 FSoft 本体、`pip check` 验证闭合、预下载 tree-sitter grammar、import 冒烟，为本入口提供可信的解释器环境。

### 4. `generate` / `update` 动作

`action_generate` 不判断「改了什么、该写哪些文章」——那是 FSoft 的 diff 与 agentic 循环。它只做：准备 config → 跑 adapter → 把异常翻成契约终态。

主要步骤：

1. 解析 `repoPath` / `docsDir`，校验仓库目录存在；
2. `_model_config` 读取环境变量模型通道，缺项返回 `engine-model` 失败；发出「环境与模型通道就绪」进度帧；
3. 组装 config：token 预算、`max_depth`、`request_limit`（插件下发，默认 300，硬顶 1000）、`module_concurrency`（默认 1，上限 8）、`agent_instructions.exclude_patterns`（来自 `source_surface`，排除 `.codewiki/` / `CodeWiki.md` / 孤立 gitlink 等，避免把账本当源码）、`agent_instructions.language`（文章语言）、`update_options`、`commit_id`；
4. 延迟导入 `codewiki.cli.adapters.doc_generator.CLIDocumentationGenerator`，在**建 adapter 之前**安装 `install_channel_breaker`（`emptyStreakLimit` 下标取值、`historyCompactionKeep` 用 `get` 兼容新旧 Node 热重载窗口）；
5. 安装全量并行 `install_full_runtime` 或增量并行 `install_incremental_runtime`（见[并行适配器](engine-python-runtime-parallel-adapters.md)）；
6. 构造 adapter（含 `techdocs_dir` 仓库外临时目录），调用 `bridge_progress` 挂进度桥，执行 `adapter.generate()`；
7. 校验产物 `validate_generated_docs`，汇总 `blockers`（缺页 `article-missing`、失败调用 `article-failed`），组装 `EngineResult`。

### 5. 进度桥接（`bridge_progress`）

这是本模块最复杂的部分，解决「FSoft 五段进度在 `verbose=False` 下几乎无帧」的可观测性问题：

- **阶段替换**：替换 tracker 的 `start_stage` / `update_stage` / `complete_stage`（FSoft 在 `__init__` 里直接构造 `ProgressTracker(total_stages=5)`，无注入点；替换三个方法比 fork tracker 类更不易随上游漂移）。
- **真实篇数**：`written_now()` 用 `_doc_fingerprints(docs_dir)` 递归清点 `{相对路径: (size, mtime_ns)}`，按基线快照比对，计算**本轮真实改动篇数**（新增/改写/删除都算）。按路径比对指纹而不是只数篇数，是因为增量轮通常不改篇数（重写已有文章），只比净差会把真实改动记成零进展；2 秒节流避免数百篇目录遍历拖慢编译，阶段切换/完成走 `force=True` 必算（超时判 partial 的关键帧）。
- **增量轮识别**：`is_incremental(description)` 为真时后续帧按 `articles` 报，避免阶段号 2 把 90 分钟写文章显示成「聚类」并钉在 36%。
- **百分比**：阶段 3 与增量轮用 `articles_percent(written, expected_total)`；阶段 1 用日志里解析的 `已解析 N/M` 计算；其余用 `percent_of(stage, stage_progress)`。
- **细节探针**：`attach_detail_tap` 降 logger 并挂 `_DetailHandler`，`detail_suffix()` 把「正在写 X / 正在聚类 X / 已解析 N/M / 正在生成仓库总览 / 正在做子系统归并」拼进 `message`。
- **心跳线程**：`_heartbeat` 每 10 秒重发当前阶段与真实篇数（不推进 percent，不谎报进展），挂在 `adapter.generate` 上以保证 `try/finally` 内停表。它让 Node 侧能区分「慢」（心跳在、篇数偶涨）与「僵死」（心跳在、篇数长期不涨）——这正是 `runEngine` 静默检测（默认 10 分钟）能生效的前提。心跳间隔必须显著小于 `client.js` 的 `silenceMs`。
- **宽容设计**：adapter 没有 `generate` 方法时只装桥不装心跳（探针场景不因缺少观测层而失去功能）；handler 与观测异常一律吞掉，绝不弄崩编译。

### 6. 终态归一与异常分类

| 场景 | 处理 |
| --- | --- |
| 正常完成 | `_done_result`：填 `writtenCount`、`keptCount` / `removedCount` / `unmappedCount`（来自引擎 `UpdateRecord`）、`usage`（`job.statistics`）、`engine`、`artifacts.stateFiles`（磁盘真实存在的跨轮状态文件）、`updateOutcome`。 |
| 缺页/模块失败异常 | `_classify_exception` 识别 `IncompleteGenerationError` / `IncompleteDocumentationError` / `RuntimeError("Documentation failed for modules: ...")`，产出 `partial` + `article-missing` blockers，已写文章照常交付。 |
| 模型/上游失败 | `APIError` / `ConfigurationError` → `_salvage` 降 `partial`；`RepositoryError` → `engine-missing` failed；未知名异常 → `engine-crashed` `_salvage`。 |
| 熔断 | `ChannelBreakerTripped` 是 `BaseException` 子类（穿过引擎里的 `except Exception`），显式收口为整轮终态；用 `_usage_of_ledger` 补真实用量（否则熔断轮显示 0 花费），可带 `adapter` 读 `updateOutcome`。 |
| `SystemExit(0)` | FSoft「无变更」路径，`sys.exit(0)` 视为正常终态 → `done`。 |
| 有文章但中断 | `_salvage` 降 `partial` 而非 `failed`，打破「failed → 短路 → 下轮无状态 → 再全量 → 再撞墙」的循环；一篇没写才 failed。 |
| 用户取消 | `_cancelled_result` 返回 `cancelled`（`KeyboardInterrupt` 也尽量回一条）。 |

`_done_result` 的 `artifacts.stateFiles` 只报磁盘真实存在的文件：顶层 `*.json`（module_tree / metadata / update_record 等）、`temp/dependency_graphs/` 全部、`temp/reference_index.json`、`temp/artifact_index.json`。上层拿它交叉校验自己的采集结果，避免白名单写错把「引擎其实没产出依赖图」误记成「已持久化」，导致下一轮增量拿空图跑、永远 `no_change`。

### 7. 与 Node 侧的生命周期协同

```mermaid
sequenceDiagram
    participant N as Node runEngine(client.js)
    participant E as entry.py
    participant B as llm-bridge.js
    participant F as FSoft adapter
    N->>E: 写入一行 JSON 请求并关闭 stdin
    E->>E: emit_hello + 编码/stdout 守卫已就位
    E->>E: _model_config 读取 CODEWIKI_* 环境变量
    B->>F: loopback 提供 /v1/chat/completions（模型通道）
    E->>F: 组装 config + 装护栏/并行适配器 + generate()
    loop 每个 FSoft 阶段与心跳
        F->>E: start/update/complete_stage 事件
        E->>N: emit_progress（阶段名、百分比、writtenCount、细节）
        E->>N: 心跳帧（10s，篇数不涨即僵死信号）
    end
    F-->>E: 成功 / 异常 / 熔断 / SystemExit
    E->>N: emit_result（done / partial / failed / cancelled）
    N->>N: validateEngineResult 校验契约，静默/超时判 partial
```

Node 侧 `runEngine` 的静默检测与超时分支都以最后一条 progress 的 `writtenCount` 作为判 partial 的依据；本入口每帧都带真实篇数（历史事故：进度帧恒为 0 导致「已写 20 篇后超时」被误判 failed）。结果帧由 `validateEngineResult` 校验 `contractVersion`、`outcome`、`blockers`、计数字段、`updateOutcome` 枚举等。

## 构建与部署依赖

- 运行环境由 [`build_and_config`](build-and-config.md) 的 `tools/fsoft-engine/setup-env.sh` 在插件仓库外创建独立 venv：`--no-deps` 安装 `locked-requirements.txt` 冻结快照、`pip check` 验证闭合、editable 安装 FSoft 源码、预下载 tree-sitter grammar、import 冒烟。入口的 `action_doctor` 运行时复核同一套「可导入 + pip check」门禁。
- `package.json` 将 `lib`、`tools/fsoft-engine/setup-env.sh`、`constraints.txt`、`locked-requirements.txt` 列入发布文件，要求 Node >= 24.9.0；默认通道驱动 FSoft 引擎，需要本地 Python 3.10+ venv 且依赖闭合。
- 入口不读本机凭证库；模型通道由 Node 侧 loopback 桥注入，密钥只活在进程环境变量 `CODEWIKI_*` 中，不落盘、不进日志。

## 与其他模块的关系

```mermaid
graph LR
    EP["engine_python_runtime_entry_protocol（本模块）"]
    MG["engine_python_runtime_model_guard"]
    PA["engine_python_runtime_parallel_adapters"]
    SS["engine_python_runtime_source_surface"]
    RT["engine_runtime"]
    LL["engine_llm_bridges"]
    DA["documentation_analysis_and_planning"]
    BC["build_and_config"]
    EP -->|"install_channel_breaker"| MG
    EP -->|"install_full_runtime / install_incremental_runtime"| PA
    EP -->|"re-export exclude patterns"| SS
    RT -->|"runEngine 驱动协议"| EP
    LL -->|"CODEWIKI_* 环境变量注入"| EP
    EP -->|"EngineResult 契约"| DA
    BC -->|"setup-env.sh 提供 venv"| EP
```

- [engine_runtime](engine-runtime.md) / [engine_runtime_execution](engine-runtime-execution.md)：`runEngine` 是本入口的直接调用方，负责协议行读写、静默/超时/取消判定。
- [engine_llm_bridges](engine-llm-bridges.md)：`startLlmBridge` 提供 OpenAI 兼容的 loopback 模型通道；入口的熔断语义与其 `emptyStreak` 衰减计数同源（空产出 +1、有产出 -1）。
- [documentation_analysis_and_planning](documentation-analysis-and-planning.md)：`contract.js` 定义 `ENGINE_STAGES` 与 `validateEngineResult`，`apply-plan.js` 等消费 `EngineResult` 与 `updateOutcome`。
- [build_and_config](build-and-config.md)：提供可信的 Python 环境与依赖锁定。
