---
title: FSoft 原生引擎 JSON-lines 薄入口（entry.py）
type: module
source_files:
  - lib/engine/python/entry.py
tags: []
generated_by: fsoft-native
fsoft_page: CodeWiki_Generation_Engine_Pipeline/engine_4/engine_4_entry_protocol.md
---
# FSoft 原生引擎 JSON-lines 薄入口（entry.py）

`lib/engine/python/entry.py` 是 Node 侧与 vendored FSoft 引擎（`CLIDocumentationGenerator`）之间的**协议边界**，对应流水线中的阶段 2。它不是编译器实现：依赖图、聚类、文章写作与增量 diff 全部由 FSoft 自身完成；本模块只负责把一行 JSON 请求翻译成一次 FSoft 调用，并把 FSoft 的五段进度、终态与异常翻译成跨语言契约（`EngineResult` / `EngineProgress`），同时守住两条红线：**不读本机凭证库**、**不让 FSoft 的打印污染协议流**。

本页属于 [CodeWiki_Generation_Engine_Pipeline](codewiki-generation-engine-pipeline.md) 的 `engine_4` 分组，与同组的 [engine_4_runtime_patches](engine-4-runtime-patches.md)（熔断 `channel_breaker.py`、叶子守卫 `leaf_progress_guard.py` 与增量适配器 `fsoft_runtime.py`）、[engine_4_output_validation](engine-4-output-validation.md)（产物校验、校对与进程树）共同构成原生引擎运行层。上游的进程/协议适配见 [engine](engine.md) 的 `lib/engine/client.js::runEngine` 与 `lib/engine/contract.js`；模型通道注入见 [engine_2](engine-2.md) 的 `lib/engine/llm-bridge.js`；运行期的状态采集见 [engine_3](engine-3.md) 及 [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform](workspace-search-quality-and-vendored-fsoft-platform.md)。

## 核心组件

| 组件 | 职责 |
| --- | --- |
| `_popen_init_utf8` | 给 `subprocess.Popen.__init__` 打全局 UTF-8 补丁，兜住 FSoft 内部 `text=True` 子进程在 Windows cp936 下的解码崩溃 |
| `_ProtocolOnly` | `sys.stdout` 替身守卫：协议写出走保存的真实 stdout，其余 `write` / `flush` 改道 stderr |
| `main` | 进程主循环：发 `hello`、读一行请求 JSON、分派 `handle_request`、发 `result`，恒定以 0 退出 |
| `emit` / `emit_hello` / `emit_progress` / `emit_result` | 唯一的协议写出通道，由 `_EMIT_LOCK` 保证心跳线程与主线程整行串行 |
| `attach_detail_tap` / `release_detail_tap` / `detail_suffix` | 旁路日志探针，从 `codewiki.src.be` 日志抽取当前模块名/解析文件数/叶子计数，补进进度帧；进入与退出时都用 `_reset_detail()` 归零 `_DETAIL` |
| `bridge_progress` | 替换 `adapter.progress_tracker` 的三个阶段方法并挂心跳线程，把 FSoft 五段进度翻成契约阶段枚举 |
| `action_doctor` / `action_generate` / `handle_request` | 四种 action 的分派与执行，异常归一成 `EngineResult`；`handle_request` 在 payload 带 `docsDir` 时用 `_acquire_docs_dir_lock` / `_release_docs_dir_lock` 给产物目录加进程级排他锁（拿不到锁即返回 `engine-timeout` 失败），确保同一 docs 目录不会被两轮编译并发写入 |
| `_classify_exception` / `_salvage` / `_done_result` / `failure` / `_cancelled_result` | 终态构造与异常分类：按异常**类型**映射契约错误码，已写产物降 `partial` |

## 架构与协议边界

```mermaid
flowchart TB
  subgraph Node["Node 侧（宿主 / 插件）"]
    NR["native-run.js<br/>准备 payload、水合 docsDir、启动桥"]
    CL["client.js::runEngine<br/>启动子进程、写一行请求、读 JSON-lines"]
    BR["llm-bridge.js<br/>127.0.0.1 loopback OpenAI 兼容桥"]
    CT["contract.js<br/>ENGINE_CONTRACT_VERSION=3"]
  end

  subgraph Entry["entry.py（本模块）"]
    GUARD["导入前接管 stdout / stdin / stderr<br/>_ProtocolOnly + _popen_init_utf8"]
    MAIN["main() → handle_request()"]
    DOCTOR["action_doctor"]
    GEN["action_generate"]
    BRIDGE["bridge_progress<br/>进度桥 + 心跳线程 + 细节探针"]
    RESULT["终态构造<br/>_done_result / _salvage / failure"]
    EMIT["emit() + _EMIT_LOCK<br/>真 stdout 协议行"]
  end

  subgraph FSoft["vendored FSoft（CLIDocumentationGenerator）"]
    ADAPTER["adapter.generate()<br/>graph / cluster / articles"]
    RUNTIME["channel_breaker + leaf_progress_guard<br/>+ fsoft_runtime"]
  end

  NR --> CL
  NR --> BR
  CL -->|"stdin: 一行 JSON 请求"| MAIN
  MAIN --> GUARD
  MAIN --> DOCTOR
  MAIN --> GEN
  GEN --> RUNTIME
  GEN --> ADAPTER
  BRIDGE -.->|"替换 progress_tracker<br/>包装 generate"| ADAPTER
  BRIDGE --> EMIT
  ADAPTER -->|"模型请求（环境变量注入）"| BR
  DOCTOR --> RESULT
  GEN --> RESULT
  RESULT --> EMIT
  EMIT -->|"stdout: hello / progress / result"| CL
  CL --> CT
```

### 两条红线与导入顺序

1. **stdout 一开始就被接管**：FSoft 大量使用 `print` / `click.secho` / `print_banner` 写人类文案，而 click 8.5 的 `_default_text_stdout` 会缓存 text stdout 包装器，事后替换 `sys.stdout` 拦不住已缓存的引用。因此入口在**导入任何 codewiki 模块之前**就把 `sys.stdout` 设为 `_ProtocolOnly`：普通 `write` 与 `flush` 全部改道 stderr，仅 `emit()` 使用保存下来的 `_REAL_STDOUT` 写协议行。`isatty()` 返回 `False`，`fileno()` 借 stderr 的句柄避免库抛错，`encoding` 报 `utf-8`。连 `flush` 也必须重定向，否则 FSoft 进度条的 flush 会把半行日志挤进协议流中间。
2. **不使用 ConfigManager**：`ConfigManager` 会读 `~/.codewiki/config.json` 或系统 keyring。入口直接由 `_model_config()` 从环境变量 `CODEWIKI_BASE_URL` / `CODEWIKI_API_KEY` / `CODEWIKI_MAIN_MODEL` / `CODEWIKI_CLUSTER_MODEL` 组装 config dict 交给 adapter，密钥只活在进程环境中；错误文案只提环境变量名，绝不打印值。

### Windows 中文路径的三层 UTF-8 兜底

```mermaid
flowchart LR
  A["stdin / stdout / stderr<br/>reconfigure(utf-8)"] --> B["stdout/stderr errors=replace<br/>stdin strict"]
  B --> C["_popen_init_utf8<br/>text 子进程默认 utf-8"]
  C --> D["FSoft 的 git rev-parse<br/>中文路径不炸 UnicodeDecodeError"]
```

- `_REAL_STDOUT` 与 `sys.stderr` 用 `encoding="utf-8", errors="replace"`（宁可读得到，不因一个坏字节中断协议行）；`sys.stdin` 用默认 strict（非法字节应当场报错，而不是静默替换成乱码路径）。`reconfigure` 失败（非 `TextIOWrapper`）时忽略。
- `_popen_init_utf8` 只对 `text=True` 或 `universal_newlines=True` 且未显式给 `encoding` / `errors` 的调用补 `encoding="utf-8", errors="replace"`，二进制调用原样放行（否则会把 bytes 改成 str）。这兜住了 vendored FSoft 里 `subprocess.run(..., text=True)` 调 `git rev-parse --show-toplevel` 时按 cp936 解码 UTF-8 路径导致 `result.stdout is None` → `AttributeError` 的崩溃；由于 vendor 锁版本不改内层源码，只能由入口给 `subprocess.Popen.__init__` 打补丁。

## 协议与契约

`PROTOCOL_VERSION = 1`（与 `client.js::ENGINE_PROTOCOL_VERSION` 一致），`CONTRACT_VERSION = 3`（与 `contract.js::ENGINE_CONTRACT_VERSION` 同步，单独抽常量避免 5 处字面量升版本漏改）。`ACTIONS = ("doctor", "generate", "update", "cancel")`。

### 消息形状

| 方向 | type | 关键字段 |
| --- | --- | --- |
| 入站 | 一行 JSON | `requestId`, `action`, 以及**平铺**的 payload（`repoPath`, `docsDir`, `language`, `requestLimit`, `moduleConcurrency`, `updateOptions`, `commitId`, `techdocsDir`, `emptyStreakLimit`, `leafNoProgressLimit`, `staleFixConcurrency`, `overviewRefreshConcurrency`）；兼容显式 `payload` 对象，`{**nested, **flat}` 合并 |
| 出站 | `hello` | `protocolVersion`, `engine="fsoft-native"` |
| 出站 | `progress` | `requestId`, `contractVersion`, `stage`, `percent`, `message`, `writtenCount`, `failedCount`, `totalCount`, `pagesWritten`, `detail` |
| 出站 | `result` | `requestId`, `result`（`EngineResult`；`cancel` 时是 `{"cancelled": true}`） |

`emit()` 用 `json.dumps(obj, ensure_ascii=False)` 写单行到 `_REAL_STDOUT` 并 flush，持 `_EMIT_LOCK` 串行：心跳线程与主线程并发写文本缓冲流，GIL 只保证单次 `write` 不交错，不保证整行不被切进中间。

**退出码只表达进程层结果，语义以最后一条 `result` 行为准**。`main()` 的正常路径与协议破坏路径（空行、非法 JSON、未知 action、缺 `requestId`）都返回 0 + 结构化 `failed` result，使 Node 侧拿到可机读原因而不是一句「exit 1」；`__main__` 兜 `KeyboardInterrupt` 时尽量补发一条 `cancelled` result。

### 与 client.js 的关键配合

- 请求按平铺发送（`client.js` 写 `{ requestId, action, ...(options.payload ?? {}) }`），入口顶层平铺优先；曾有只读 `msg["payload"]` 导致 `docsDir` 丢失、增量轮把水合目录写回产生 `_native-state/docs/_native-state/docs/...` 自嵌套的事故。
- `writtenCount` 是 `client.js` 超时/静默分支判「有进度 → partial」的唯一依据。进度桥因此每帧都带真实改动篇数，阶段切换/完成走 `force=True` 重算，不吃节流缓存。面板显示的篇数另走 `pagesWritten`（见下文 `display_written`），与判定用的 `writtenCount` 解耦；每帧还带 `detail`（`detail_suffix` 去掉前导逗号的措辞）。
- `_HEARTBEAT_SEC = 10.0` 显著小于 `client.js` 的 `silenceMs`（默认 10 分钟），让 Node 侧区分「慢」与「僵死」；心跳只重发当前阶段与当前真实篇数，不推进 percent（不谎报进展）。

```mermaid
sequenceDiagram
  participant Node as client.js::runEngine
  participant Py as entry.py::main
  participant F as FSoft adapter
  participant Br as llm-bridge.js
  Node->>Py: stdin 一行 JSON + EOF
  Py-->>Node: hello(protocolVersion=1)
  Py->>Py: _model_config() 读环境变量
  Py-->>Node: progress(env, 100, "环境与模型通道就绪")
  Py->>F: install_channel_breaker + install_leaf_progress_guard / install_incremental_adapters
  Py->>F: CLIDocumentationGenerator(...).generate()
  F->>Br: POST /v1/chat/completions（占位 key）
  Br-->>F: SSE / completion
  loop 阶段 1..5 / 心跳 10s
    F->>Py: start_stage / update_stage / complete_stage
    Py-->>Node: progress(stage, percent, message, writtenCount, totalCount, pagesWritten, detail)
  end
  F-->>Py: job / UpdateRecord
  Py->>Py: validate_generated_docs + _failed_calls_of + _usage_of
  Py-->>Node: result(EngineResult, outcome=done/partial/failed/cancelled)
  Node->>Node: resultGrace 后按 result 收尾
```

## 请求分派与动作语义

```mermaid
flowchart TD
  S["main(): emit_hello + readline + json.loads"] --> V{"requestId 与 action 合法？"}
  V -->|"否"| PF["failure(engine-protocol)"]
  V -->|"doctor"| D["action_doctor<br/>_engine_version + _pip_check"]
  V -->|"cancel"| C["返回 {cancelled: True}"]
  V -->|"generate / update"| L{"handle_request：docsDir 排他锁"}
  L -->|"拿不到"| PF3["failure(engine-timeout)"]
  L -->|"拿到"| G["action_generate(is_update)"]
  G --> P{"repoPath 存在？模型通道齐备？"}
  P -->|"否"| PF2["failure(engine-missing / engine-model)"]
  P -->|"是"| RUN["构造 config → 安装运行期 patch → 建 adapter → bridge_progress → generate()"]
  RUN --> X{"异常类型"}
  X -->|"ChannelBreakerTripped"| SV["_salvage(engine-model, usage=_usage_of_ledger, kind=model-channel-tripped)"]
  X -->|"_LeafProgressTripped"| SV2["_salvage(engine-model, leaf no-progress guard tripped)"]
  X -->|"SystemExit(0)"| DN["_done_result"]
  X -->|"IncompleteGenerationError<br/>RuntimeError(Documentation failed for modules:)"| PART["_done_result + outcome=partial + article-missing blockers"]
  X -->|"APIError / ConfigurationError / RepositoryError / KeyboardInterrupt"| CL["_classify_exception → _salvage / failure / _cancelled_result"]
  X -->|"其他 Exception"| CR["_salvage(engine-crashed)"]
  RUN --> OK["正常返回：validate_generated_docs + _failed_calls_of + _usage_of"]
  OK --> ALIGN["done/partial 且有 commitId 时 _align_artifact_commit"]
  D --> RES["emit_result"]
  C --> RES
  PF --> RES
  PF2 --> RES
  PF3 --> RES
  SV --> RES
  SV2 --> RES
  DN --> RES
  PART --> RES
  CL --> RES
  CR --> RES
  ALIGN --> RES
```

- **`doctor`**：`_engine_version()` 读 `codewiki.__version__` 或 `importlib.metadata.version("codewiki")`；`_pip_check(timeout=120)` 跑 `python -m pip check` 提前发现半装的 venv（避免生成中途缺包白烧模型调用）。返回 `checks`（import / python / pip）与 `engine.deps`，失败码为 `engine-missing` / `engine-deps`。
- **`cancel`**：控制面动作，立刻返回 `{"cancelled": True}` 而非 `EngineResult`；真正的取消由 Node 侧 `lib/engine/process-tree.js` 杀进程树完成（见 [engine_4_output_validation](engine-4-output-validation.md)）。
- **`generate` / `update`**：入口不判断改了什么、该写哪些文章，只组装 config → 跑 adapter → 把异常翻译为契约终态。全量轮不再安装模块级并行（`full_parallel_runtime` 已退役），叶子按上游串行执行；`update` 额外用 `fsoft_runtime.install_incremental_adapters(resume=True, repo_path=...)` 挂上文件归属补齐与断点续跑，全新一轮绝不读取或跳过旧断点。

### config 组装要点

| 字段 | 来源与语义 |
| --- | --- |
| `base_url` / `api_key` / `main_model` / `cluster_model` / `fallback_model` / `provider="openai-compatible"` | `_model_config()` 读环境变量；`fallback_model` 必须显式等于 `main_model`，否则 FSoft `create_fallback_models` 在 `model_name.lower()` 上必崩；缺失时返回 `engine-model` |
| `update`, `max_tokens=32768`, `max_token_per_module=36369`, `max_token_per_leaf_module=16000`, `max_depth=2`, `min_modules_for_super_grouping=10`, `agent_retries=1`, `use_gitignore=True`, `prompt_caching=True` | 固定参数；`max_tokens` 保持 32768 不能压小（聚类 JSON 与仓库总览需要足够输出预算），叶子输出量改由 prompts 约束 |
| `request_limit` | `payload.requestLimit`，默认 120（上限 1000），非正值同样回落到 120；单叶只写自己那一篇页，120 次模型请求绰绰有余，不留让模型在一篇页上反复整篇重读的宽裕预算 |
| `module_concurrency` | 已移除：叶子按上游串行执行，不再安装模块级并行运行时 |
| `agent_instructions.exclude_patterns` | `source_surface.source_exclude_patterns(repo_path)`，排除 wiki 产物、孤立 gitlink 与非源码噪声；只作用于依赖分析文件树，不影响 git 变化集与输出 |
| `agent_instructions.language` | `payload.language` 非空才写入，透传上游 `normalize_language`（默认中文由插件设置下发） |
| `update_options` | `payload.updateOptions`（如 `rung`），缺省保持 FSoft 默认（rung 3 + metadata.commit_id） |
| `commit_id` | `payload.commitId` 或 `_git_commit(repo_path)`；写进 `metadata.json` 供下一轮增量作 `old_commit`，仅用于记账 |

adapter 构造后由 `bridge_progress()` 接管进度；`techdocsDir` 指向仓库外临时目录，避免上游直接写盘绕过落地器的写集封闭与回滚。

`action_generate` 在建 adapter 之前把四个阈值参数转成进程环境：`emptyStreakLimit` / `leafNoProgressLimit` 交给两个 `install_*` 守卫，`staleFixConcurrency` 写进 `CODEWIKI_STALE_FIX_CONCURRENCY`（供 `stale_scan` 的陈旧引用修复并发页数读取），`overviewRefreshConcurrency` 写进 `CODEWIKI_OVERVIEW_REFRESH_CONCURRENCY`（供 orchestrator 的父总览刷新 Step 6.2b 按层并发出队，同层总览互不依赖）。四个都直接下标取键，缺键当场 `KeyError` 暴露上下游协议不一致，不做静默默认。

## 进度桥接：五段 → 契约阶段枚举

`bridge_progress(adapter, request_id, on_stage, docs_dir)` 替换 `adapter.progress_tracker` 的 `start_stage` / `update_stage` / `complete_stage`，先调原方法再发协议帧（旁路观察，不改 FSoft 行为）。`on_stage` 记录「最后一个真实到达的阶段」，使终态 `stage` 是实测值而非写死常量。入口 docstring 所称「八段契约」是历史叫法；当前 `contract.js::ENGINE_STAGES` 共登记 9 个阶段（`env`、`graph`、`cluster`、`articles`、`proofread`、`validate`、`index`、`baseline`、`commit`），其中 `proofread` 及之后的阶段由 Node 侧后续流水线推进，入口只产生 `env` / `graph` / `cluster` / `articles`。

```mermaid
flowchart TB
  subgraph FS["FSoft 五段（ProgressTracker）"]
    F1["1 解析代码图"]
    F2["2 模块聚类"]
    F3["3 文档生成"]
    F4["4 质量/校验"]
    F5["5 交付"]
  end
  subgraph MP["stage_map.map_stage / percent_of"]
    M1["graph"]
    M2["cluster → incremental 轮改写为 articles"]
    M3["articles"]
  end
  subgraph Detail["_DetailHandler 旁路日志探针"]
    H1["解析计数 [done/total]"]
    H2["leaf / parent / cluster / overview / super-group<br/>leaf-progress、leaf-finished、cluster-done 计数"]
  end
  subgraph EC["契约阶段枚举（contract.js::ENGINE_STAGES）"]
    E1["env / graph / cluster / articles / proofread / validate / index / baseline / commit"]
  end
  F1 --> M1
  F2 --> M2
  F3 --> M3
  F4 --> E1
  F5 --> E1
  M1 --> E1
  M2 --> E1
  M3 --> E1
  H1 -->|"阶段 1 百分比"| M1
  H2 -->|"detail_suffix 拼进 message"| E1
```

### 产物指纹与 writtenCount

`_doc_fingerprints(docs_dir)` 建立 `{相对路径: (size, mtime_ns)}` 基线（递归 `*.md`，跳过点开头目录与 `temp/`）。`written_now(force=False)` 按 `_WRITTEN_RECOUNT_SEC = 2.0` 节流重算，上报的是**本轮真实改动篇数**——相对基线指纹变化（新增、改写、删除）的篇数，而非 docs 目录绝对篇数或净差。这样既不会把增量轮进场时已水合的上一轮文章算成新写，也不会把「原地重写 20 篇」记成零进展。`expected_total(written)` 取「基线 `.md` 篇数」与「`module_tree.json` 节点数 + 1（仓库总览）」的较大值，再与 `written` 取大，保证百分比单调不倒退；模块树兜底用于首轮 docs 目录原本为空、baseline 为 0 的场景（否则分母恒等于分子，第一篇落盘就把百分比推满）。

`display_written(written)` 决定每帧上报的 `pagesWritten`：增量轮且 `_leaf_progress_ready()` 时用已完成叶子数 `_DETAIL["leaf_done"]`（`written` 是相对基线改动的路径数，会在第一帧就饱和）；其余情况用叶子日志回填的 `_DETAIL["pages_written"]`，没有则退回 `written`。心跳帧的「引擎仍在运行（已写 N 篇）」同样走这个口径。

`frame_percent` 的处理：
- 增量轮与阶段 3 优先用叶子计数 `stage_map.articles_percent(_DETAIL["leaf_done"], _DETAIL["leaf_total"])`：增量按批合并，页面文件要等一整批叶子跑完才 copy 回 `docsDir`，只看 `written_now` 会长时间停在 0；无叶子计数时仍用 `stage_map.articles_percent(written, expected_total)`（这一段 FSoft 的 `update_stage` 全门控在 `if self.verbose:`，stage_progress 恒为 0）；
- 全量轮阶段 2 用已完成聚类 LLM 调用数 `_DETAIL["cluster_done"]` 走单调饱和曲线 `min(0.95, 1 - 0.78**n)`（尚无调用时先给 6%），避免面板一直停在「聚类模块 0%」；完成帧（`stage_progress=1.0`）仍走 `percent_of(2, 1.0)`；
- 阶段 1 若有 `_DETAIL["parsed_total"]`，用逐文件解析日志的 `done / total` 计算 `percent_of(1, ...)`；完成帧（`stage_progress=1.0`）不走此路，避免上游最后一条日志常停在 0.9 造成百分比倒退；
- 其余阶段用 `percent_of(stage, stage_progress)`。

### 细节探针与心跳

`_DetailHandler` 挂在 `codewiki.src.be` logger 上，用 `_DETAIL_PATTERNS` 匹配 ASCII 日志文本（避开 cp936 控制台 emoji 打印的 `UnicodeEncodeError`），覆盖阶段 1 的 `[done/total]` 解析计数、阶段 2 的聚类子树、阶段 3 的 leaf/parent/overview、super-group；所有异常被吞掉，观测失败绝不能弄崩编译。`attach_detail_tap()` 在挂只读 handler 的同时把已有 handler 提到 WARNING，防止 INFO 灌进 stderr 污染 `client.js` 的 stderr tail；`release_detail_tap()` 在 `finally` 中还原，保证不给后续请求留下被降级过的 logger；两者进场时都调用 `_reset_detail()` 把控件的状态整体归零。`detail_suffix()` 按阶段措辞（「已解析 N/M 个源文件」「正在聚类 X」「正在写 X」「正在生成仓库总览」），模块名超 `_DETAIL_MAX_LEN = 80` 截断；叶子计数就绪且不在解析阶段时，改用「已完成 N/M 个模块（，正在写 X）」措辞，同时去掉前导逗号写进进度帧的 `detail` 字段。

叶子与聚类计数有两个专门处理：`cluster-done` 日志用**本地自增** `_DETAIL["cluster_done"]` 而非读引擎全局计数（全局计数跨轮累加，而 `_reset_detail()` 每轮清零，第二轮首条日志就会把进度顶到 95%）；`leaf-finished` / `leaf-progress` 日志更新 `leaf_done`、`leaf_total`、`pages_written` 并置 `leaf_active=True`、`phase="leaf"`，其中 `leaf-finished` 的计数只增不减（`max`），`leaf-progress` 按当前值覆盖；阶段 3 开始时（`mode["incremental"] = False`）把 `leaf_active` 复位，避免上一轮的叶子计数继续被当成活跃进度。

心跳线程每 `_HEARTBEAT_SEC = 10.0` 秒重发当前阶段与当前真实篇数（`stage=0` 时跳过，避免 `map_stage` 报错），挂在 `adapter.generate` 上由 `generate_with_heartbeat` 包装，保证 `try/finally` 停表；没有 `generate` 的调用方只装进度桥不装心跳。

## 终态构造与异常分类

| 出口 | 条件 | 语义 |
| --- | --- | --- |
| `done` | 正常返回且无 blockers | 完整成功，`stage` 为实测到达阶段，附 `usage`、`updateOutcome`、`counts`、`artifacts.stateFiles` |
| `partial` | `validate_generated_docs` 报缺页、`_failed_calls_of` 有失败调用、`IncompleteGenerationError` / `RuntimeError("Documentation failed for modules:")`、`_salvage` 时已写文章 > 0、`client.js` 超时/静默且 `writtenCount > 0` | 带至少一条 blockers，交付已写产物，允许基线推进打破死循环 |
| `failed` | `engine-protocol` / `engine-missing` / `engine-model` / `engine-deps` / `engine-crashed` / 一篇未写的 `_salvage` | 必须带 `error`；`client.js` 对 failed 直接 settle 短路，不采集受管状态 |
| `cancelled` | `KeyboardInterrupt` 或 Node 侧 abort | 取消是终态，迟到 `result` 记 `late-result` 并丢弃 |

- `_classify_exception` 按异常**类型**（而非消息文本）分类：`IncompleteGenerationError` / `IncompleteDocumentationError` → `partial` + `article-missing`；`RuntimeError("Documentation failed for modules:")` → 解析模块名并给 `partial`；`*APIError` / `ConfigurationError` → `_salvage(engine-model)`；`RepositoryError` → `failure(engine-missing, stage="graph")`；`KeyboardInterrupt` → `_cancelled_result`；其余 → `_salvage(engine-crashed)` 附 traceback 尾部。
- `ChannelBreakerTripped` 是 `BaseException` 子类（专门穿过 FSoft 内部吞 `Exception` 的位置），必须由 `except ChannelBreakerTripped` 显式收口，否则会撕掉协议流；`_salvage` 传 `usage=_usage_of_ledger(adapter)` 与 `adapter=adapter`（从 `_usage_ledger.summary()` 补真实用量与 `updateOutcome`），blocker `kind="model-channel-tripped"` 与崩溃区分处置动作。
- 叶子无净进展守卫抛出的 `LeafProgressTripped`（阈值由 `payload["leafNoProgressLimit"]` 下发，见 [engine_4_runtime_patches](engine-4-runtime-patches.md) 的 `leaf_progress_guard.py`）正常出口在 `fsoft_runtime` 里按叶转成 `partial`；`action_generate` 仍在进程边界显式捕获它并 `_salvage(..., "engine-model", kind="article-failed")`，作为遗漏路径的安全网，避免撕掉协议流。
- `_usage_of(job)` 从 `job.statistics.usage_totals` 读 `input_tokens` / `output_tokens` / `cache_read_tokens` / `requests`，每条出口都调用；`_usage_of_ledger` 在账本尚未挂载时返回全 0，绝不在熔断块里二次抛异常。
- `_counts_of(adapter)` 从 `adapter._last_update_record` 读 `keptCount`（`verdict == "no-op"`）、`removedCount`（`pages_removed` 去重）、`unmappedCount`（`repair.orphans` 长度），全量路径无 record 时返回全 0。
- `_state_files(docs_dir)` 只报磁盘上真实存在的跨轮状态文件（顶层 `*.json`、`temp/reference_index.json`、`temp/artifact_index.json`、`temp/dependency_graphs/*`），供上层交叉校验，避免白名单写错导致下一轮增量拿着空图跑。
- `_align_artifact_commit(docs_dir, commit_id)` 在 `done` / `partial` 且有 `commitId` 时修正 `metadata.json` 的 `generation_info.commit_id`（上游异常/覆盖分支可能沿用旧值），失败只记 warning 交由质量门裁决。

## 依赖与相关文档

- [engine_4_runtime_patches](engine-4-runtime-patches.md)：`channel_breaker.py` 与 `leaf_progress_guard.py`（两个 `install` 都必须在建 adapter 前调用，入口分别按 `payload["emptyStreakLimit"]` 与 `payload["leafNoProgressLimit"]` 下发）与 `fsoft_runtime.py`（增量轮的文件归属补齐与断点续跑适配器）。
- [engine_4_output_validation](engine-4-output-validation.md)：`proofread.js`、`output.js`、`process-tree.js`（取消时的进程树终止）。
- [engine_3_native_run](engine-3-native-run.md) 与 [engine_3_native_state](engine-3-native-state.md)：native-run 的受管状态采集（全量并行运行时 `full_parallel_runtime.install_full_runtime` 已退役，入口不再安装）。
- [engine_2](engine-2.md)：`llm-bridge.js`（模型通道注入与桥侧熔断）、`contract.js`（`ENGINE_CONTRACT_VERSION=3`、`validateEngineResult`）。
- [engine](engine.md)：`client.js::runEngine` 的协议不变量、超时/静默/resultGrace 判定与 `apply-plan.js`。
- [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform](workspace-search-quality-and-vendored-fsoft-platform.md)：`source_surface.py`、`stage_map.py`、`quality-gate.js`、`workspace-snapshot.js` 与 `tools/fsoft-engine/setup-env.sh`（依赖锁定环境）。
- 打包清单 `package.json` 将 `lib` 与 `tools/fsoft-engine/setup-env.sh` 纳入发布文件，要求 Node `>=24.9.0`、Python `3.10+` venv 且依赖闭合（由 `action_doctor` 的 `pip check` 在运行时验证）。
