---
title: Python 引擎运行时：协议入口、阶段映射与模型通道熔断
type: module
source_files:
  - lib/engine/python/channel_breaker.py
  - lib/engine/python/entry.py
  - lib/engine/python/stage_map.py
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Engine_Execution,_Native_Runtime,_and_Validation/Python_Engine_Runtime/Python_Engine_Runtime_protocol_entry_and_stage_map.md
---
# Python 引擎运行时：协议入口、阶段映射与模型通道熔断

本子模块属于 [Python 引擎运行时](python-engine-runtime.md)，由三个文件组成，承担 Python 进程对 Node 侧的全部接口以及模型通道的稳定性兜底：

- `lib/engine/python/entry.py`：JSON-lines 薄入口。负责协议守卫、UTF-8 边界、动作分发、进度桥接、心跳与终态翻译，是 `lib/engine/client.js::runEngine` 的协议对端。
- `lib/engine/python/stage_map.py`：FSoft 五段进度 → 引擎八段契约的纯函数映射，是 Node 与 Python 唯一共享的阶段枚举口径。
- `lib/engine/python/channel_breaker.py`：插件侧运行时补丁，在模型调用公共出口统计空产出压力并整轮熔断，不修改第三方源码。

源码边界规则已拆到 [源码分析面与独立检索入口](python-engine-runtime-analysis-surface.md)，增量适配见 [增量适配与文件归属补齐](python-engine-runtime-incremental-adapters.md)。

## 1. `entry.py`：协议守卫与编码边界

### 1.1 顶层执行顺序

`entry.py` 的模块顶层按严格顺序做三件事，顺序本身是正确性条件：

1. `from channel_breaker import ChannelBreakerTripped`（顶层仅 import `sys`、`threading`，不拉 pydantic-ai，保证 `doctor` 在依赖装坏时仍能启动并报 `engine-deps`）；
2. 保存 `_REAL_STDOUT = sys.stdout`，建立 `_EMIT_LOCK = threading.Lock()`，将 `_REAL_STDOUT`、`sys.stderr` 设为 `utf-8` + `replace`、`sys.stdin` 设为 `utf-8` strict；
3. 用 `_popen_init_utf8` 替换 `subprocess.Popen.__init__`，最后 `sys.stdout = _ProtocolOnly()`。

这一步必须在导入任何 `codewiki` 模块**之前**完成：click 8.5 的 `_default_text_stdout` 会缓存 text stdout 包装器，事后替换 `sys.stdout` 拦不住 FSoft 的 `print` / `click.secho` / `print_banner`。

### 1.2 核心组件

| 组件 | 职责 |
| --- | --- |
| `_ProtocolOnly` | `sys.stdout` 替身：`write` / `flush` 全部改道 `sys.stderr`（防止进度条 flush 把半行日志挤进协议流）；`isatty()` 返回 `False`，`fileno()` 返回 stderr 句柄，`encoding` 为 `utf-8`。 |
| `_popen_init_utf8` | 包装 `subprocess.Popen.__init__`：仅对 `text=True` / `universal_newlines=True` 且未显式给 `encoding`/`errors` 的调用注入 `encoding="utf-8", errors="replace"`，避免 FSoft 内部 `subprocess.run(..., text=True)` 按 cp936 解码含中文路径的 `git rev-parse` 输出而崩溃。 |
| `emit(obj)` | 所有协议行的唯一出口：`json.dumps(..., ensure_ascii=False)` 后在 `_EMIT_LOCK` 内整行写 `_REAL_STDOUT` 并 flush，保证心跳线程与主线程不交错。 |
| `main()` | `emit_hello()` → 读一行 stdin → 解析 JSON → `handle_request()` → `emit_result()`；任何异常都在内部转成结构化 `failed result`，进程恒以 0 退出。`__main__` 捕获 `KeyboardInterrupt` 后仍尽量发一条 `cancelled` 终态。 |

```mermaid
flowchart TD
  A["main(): emit_hello"] --> B{"stdin 有非空行?"}
  B -->|否| C["emit_result('', engine-protocol failed)"]
  B -->|是| D{"json.loads 成功?"}
  D -->|否| E["emit_result('', 非法 JSON failed)"]
  D -->|是| F["handle_request(msg)"]
  F --> G{"action"}
  G -->|doctor| H["action_doctor"]
  G -->|cancel| I["返回 {cancelled: true}"]
  G -->|generate / update| J["action_generate"]
  J --> K{"outcome in done/partial<br/>且 commitId 非空?"}
  K -->|是| L["_align_artifact_commit"]
  K -->|否| M["跳过"]
  H --> N["emit_result(requestId, result)"]
  I --> N
  L --> N
  M --> N
  C --> Z["return 0"]
  E --> Z
  N --> Z
```

### 1.3 请求解析与动作语义

`handle_request()` 校验 `requestId` 与 `action in ("doctor", "generate", "update", "cancel")`。入参同时兼容顶层平铺 `{requestId, action, ...payload}`（与 `client.js` 发送格式一致，优先）与嵌套 `payload` 对象，合并策略为 `{**nested, **flat}`——此前只读 `msg["payload"]` 导致 `docsDir`、`commitId`、`updateOptions` 丢失，在增量轮产生 `_native-state/docs/_native-state/docs/...` 自嵌套。

- `action_doctor()`：先 `_engine_version()`（优先 `codewiki.__version__`，退回 `importlib.metadata.version("codewiki")`），再 `_pip_check(timeout=120)` 执行 `python -m pip check`；返回带 `checks`（`import` / `python` / `pip`）的 `EngineResult`，依赖缺失分别对应 `engine-missing` 与 `engine-deps`。
- `action_generate()`：准备 config → 安装熔断与增量适配 → 构造 `CLIDocumentationGenerator` → `bridge_progress()` → `adapter.generate()` → 校验缺页与失败调用 → 组装终态。

### 1.4 `action_generate` 的配置组装与执行顺序

模型通道来自 `_model_config()`，读取 `CODEWIKI_BASE_URL` / `CODEWIKI_API_KEY` / `CODEWIKI_MAIN_MODEL` / `CODEWIKI_CLUSTER_MODEL`，`fallback_model` 显式设为 `main_model`，`provider = "openai-compatible"`；缺任何必填项即返回 `engine-model` 失败，错误信息只列环境变量名。

关键 config 项及执行顺序：

1. `request_limit`：来自 `payload["requestLimit"]`， clamp 到 `[1, 1000]`，缺省 `100`（若未下发）。上游 `doc_guard.run_until_doc_written` 的提醒会各自吃满一份请求预算。
2. `agent_instructions.exclude_patterns = source_exclude_patterns(repo_path)`，`language` 仅在非空时写入（默认中文由 Node 侧下发）。
3. `update_options` 仅在显式 dict 时透传；`commit_id` 取 `payload["commitId"]`，否则 `_git_commit(repo_path)`。
4. **在创建 adapter 之前**调用 `install_channel_breaker(payload["emptyStreakLimit"])`——`PydanticAIBackend.__init__` 就会调用 `create_fallback_models`，晚于此处的 patch 对已建模型无效。
5. `is_update=True` 时调用 `install_incremental_adapters(resume=payload.get("resume") is True)`。
6. 构造 `CLIDocumentationGenerator(repo_path, output_dir, config, verbose=False, generate_html=False, commit_id=..., techdocs_dir=...)`，调用 `bridge_progress()`，再 `adapter.generate()`。

### 1.5 进度桥接、心跳与细节探针

`bridge_progress(adapter, request_id, on_stage, docs_dir)` 替换 `adapter.progress_tracker` 的 `start_stage` / `update_stage` / `complete_stage`：

- **writtenCount 事实来源**：`_doc_fingerprints(docs_dir)` 递归扫描 `*.md`（排除 `temp/` 与点目录），以 `(size, mtime_ns)` 作为指纹与进场基线比对，统计新增、改写与删除的本轮真实改动页数；`_WRITTEN_RECOUNT_SEC = 2.0` 节流，阶段切换/完成帧 `force=True`。
- **百分比**：阶段 1 用 `_DETAIL["parsed"] / parsed_total` 换算（FSoft 的 `update_stage` 全门控在 `if self.verbose:`，`stage_progress` 恒 0）；阶段 3 与增量轮用 `articles_percent(written, expected_total)`，增量并行有叶子计数时用 `articles_percent(leaf_done, leaf_total)`。
- **增量槽位纠偏**：`is_incremental(description)` 识别 FSoft 借用 `start_stage(2, "Incremental Update")` 的情形，把阶段名强制报为 `articles`。
- **细节探针**：`_DetailHandler` + `_DETAIL_PATTERNS` 从 `codewiki.src.be` logger 中只读提取「DSH leaf progress」「已解析 N/M 个源文件」「Processing leaf module」「Module clustering input」「Generating repository overview」等，经 `detail_suffix()` 生成「，正在写 X」「，正在聚类 X」等文案；`attach_detail_tap()` 临时降 logger 至 INFO 并把已有 handler 提到 WARNING，`release_detail_tap()` 在 `generate` 的 `finally` 还原。
- **心跳**：`generate_with_heartbeat()` 包装 `adapter.generate`，启动 daemon 线程每 `_HEARTBEAT_SEC = 10.0` 秒重发当前阶段与真实篇数（不推进 percent），显著小于 `client.js` 的 `silenceMs`（默认 10 分钟）。

### 1.6 终态构造与异常分类

| 函数 | 语义 |
| --- | --- |
| `failure(code, message, stage, request_id, usage)` | 构造 `failed` 终态，`message` 截断 4000 字符且绝不拼凭证；熔断等中途终止必须传入真实 `usage`。 |
| `_done_result()` | 构造 `done` 终态，含 `update_outcome` 与 `artifacts.stateFiles`（`_state_files()` 仅列磁盘真实存在的顶层 `*.json`、`temp/reference_index.json`、`temp/artifact_index.json`、`temp/dependency_graphs/*`）。 |
| `_classify_exception()` | `IncompleteGenerationError` / `IncompleteDocumentationError` 与 `RuntimeError("Documentation failed for modules: ...")` → `partial`；`APIError` 子类 / `ConfigurationError` → `engine-model`；`RepositoryError` → `engine-missing`；`KeyboardInterrupt` → `cancelled`；其余 `engine-crashed`。 |
| `_salvage()` | 已写出任意文章（`_count_docs() > 0`）即降 `partial` 交付并附 blocker 与 usage，打破 `native-run.js` 对 `failed` 直接短路导致下一轮退回全量的死循环；零产出仍判 `failed`。 |
| `_cancelled_result()` | 构造 `cancelled` 终态。 |

正常结束时还会通过 `_failed_calls_of()` 读取 `adapter._last_update_record.calls`，把 `leaf_agent` / `missing_pages` 的失败调用经 `_failed_blockers()` 转成 `article-failed` blockers——上游这些异常常被 `except Exception` 吞成 `no-op`，不改 outcome 会把「模型连续空返回」误报成 `done`。`_usage_of(job)`、`_usage_of_ledger(adapter)`、`_update_outcome_of(adapter)`、`_counts_of(adapter)` 分别从 `job.statistics.usage_totals`、adapter 账本与 `UpdateRecord` 读取真实用量与增量计数。`_align_artifact_commit()` 在 `done`/`partial` 且 `commitId` 非空时修正 `metadata.json::generation_info.commit_id`。

## 2. `stage_map.py`：五段 → 八段映射

### 2.1 枚举口径

`ENGINE_STAGES` 必须与 `lib/engine/contract.js` 的 `ENGINE_STAGES` 完全一致（由 `test-engine-python-entry.mjs` 反向断言）：`env`、`graph`、`cluster`、`articles`、`proofread`、`validate`、`index`、`baseline`、`commit`。FSoft 的 `ProgressTracker` 只有五段：

| FSoft 阶段 | 名称 | 权重 | → 引擎阶段 |
| --- | --- | --- | --- |
| 1 | Dependency Analysis | 0.40 | `graph` |
| 2 | Module Clustering | 0.20 | `cluster` |
| 3 | Documentation Generation | 0.30 | `articles` |
| 4 | HTML Generation | 0.05 | `validate` |
| 5 | Finalization | 0.05 | `validate` |

未知阶段归到 `DEFAULT_ENGINE_STAGE = "articles"`（旁路观测绝不能因版本差异打断编译）。FSoft 只覆盖前四段：`env` 由 `doctor` 承担，`index`/`baseline`/`commit` 由 Node 侧完成，因此 `FSOFT_PROGRESS_CEILING = 90`，留 10% 给收尾，避免「引擎 100% 但 wiki 尚未索引/提交」的假完成。

### 2.2 纯函数

- `map_stage(fsoft_stage)`：阶段号查表，未知返回默认值。
- `percent_of(fsoft_stage, stage_progress)`：与 FSoft `ProgressTracker.get_overall_progress` 同构（前序权重之和 + 当前权重 × 阶段内进度），乘以 90 并夹到 `[0, 100]`；自己计算而非调 tracker 方法，保证无实例时（测试、日志回放）也可用。
- `articles_percent(written, total)`：在 `articles` 槽位区间 `[percent_of(3, 0), percent_of(3, 1)]` 内按 `written / total` 线性插值。
- `is_incremental(description)`：检查 `INCREMENTAL_DESCRIPTION_MARKER = "incremental update"`，识别增量轮误占阶段 2 槽位的问题。

## 3. `channel_breaker.py`：模型通道空产出熔断

### 3.1 问题与切入点

上游模型返回 200 却只含 `usage + finish`（无正文、无工具调用）时，pydantic-ai 按 per-run 的 `max_output_retries`（默认 3）原地重试并携带全量 message_history；引擎内多处 `except Exception` 又把叶子失败吞成 no-op，使同一故障被逐叶子重烧。真机 `job-mw80h05t-2` 的 #107–#158 同一叶子连续 52 次、inputTokens 恒为 74,817。

补丁选在**所有 agent 调用的公共出口** `Model.request`（以及裸 `call_llm`）计数，理由：进程内所有 `PydanticAIBackend` 共用同一个 breaker，实现跨叶子预算共享；停在**第 N 次**而非等 pydantic 重试到上限；熔断后入口即抛，不再向上游发请求。

`ChannelBreakerTripped` 刻意继承 `BaseException` 而非 `Exception`，以穿过引擎里的 `except Exception`，最终由 `entry.py::action_generate` 的专属 `except ChannelBreakerTripped` 收口为 `_salvage(..., "engine-model", ..., kind="model-channel-tripped")` 并补上 `_usage_of_ledger(adapter)` 的真实用量。

### 3.2 `ChannelBreaker` 的衰减语义

`ChannelBreaker(limit)` 维护进程级唯一计数：`streak`（空产出 +1、有产出 -1 且下限 0）、`max_streak`、`tripped`、`empty_total`、`call_total`，由 `threading.Lock` 保证并发安全（`cluster_modules` 用 ThreadPoolExecutor 并发调用 `call_llm`）。

不是「有产出即清零」：多个叶子共享通道时健康流量会不断把故障叶子的计数冲回 0（实测交替时 `max_streak` 只有 2）。衰减语义下 1:1 交替计数原地踏步、故障过半则持续上涨直至熔断，而通道真正恢复时照样归零。`note(produced)` 在 `streak >= limit` 时置位并抛 `ChannelBreakerTripped`；`trip(reason)` 供桥侧先熔断时直接升级为本进程熔断。

`_produced(response)` 遍历 `response.parts`，仅 `part_kind in {"text", "tool-call", "builtin-tool-call"}` 算产出，且空字符串 `TextPart` 不算——只吃 reasoning 的响应算空。用字符串比较而非 `isinstance`，规避 part 类在 pydantic-ai 版本间改名。

### 3.3 `install(empty_streak_limit)` 的补丁范围

`empty_streak_limit` 由 Node 侧与桥同源下发，`int(None)` 当场抛错，不以缺省值掩盖协议不匹配；`limit = 0` 关闭空产出熔断。补丁内容：

1. `_disable_openai_sdk_retries()`：包装 `openai.OpenAI` / `AsyncOpenAI.__init__`，默认 `kwargs.setdefault("max_retries", 0)`（显式传值不覆盖），避免 SDK 对 429 自行退避重试。
2. `GuardedModel(WrapperModel)`：包在 `UsageModel` 外层而非替换它，保证逐请求 token 记账照旧生效；`request()` 在熔断后入口即抛，捕获 `ModelHTTPError` 时把 `provider_error_code == BRIDGE_TRIP_CODE ("empty_response_breaker")` 或 `_is_rate_limit_error(status_code, code)`（429 / `RATE_LIMIT` / `429`，排除 `ACCOUNT_QUOTA` / `QUOTA`）升级为整轮熔断，最后 `breaker.note(_produced(response))`。
3. `factory(config)`：替换 `create_fallback_models`，**不再包 `FallbackModel`**（本插件 `fallback_model == main_model`，同源 fallback 只是把同一条上游再烧一遍）；若两者不同则 `RuntimeError` 拒绝启动。
4. 遍历 `sys.modules` 把所有持有原函数对象的模块引用一并替换（因为 `pydantic_ai_backend.py` 与 `agent_tools/generate_sub_module_documentations.py` 用 `from X import f` 复制了引用）；找不到任何绑定即 `RuntimeError`，拒绝静默继续。
5. `guarded_call_llm`：覆盖 `cluster_modules` / super-grouping 的同步直连 `call_llm`，同样检查熔断位、桥侧 `empty_response_breaker` 与 429，兼容 `exc.code` 与 `exc.body["error"]["code"]` 两种形态，避免并发批次继续撞桥或聚类空内容静默退化成目录兜底。

桥侧熔断选择 HTTP 400 而非 503：openai SDK `_should_retry` 只对 408/409/429/≥500 重试，400 是唯一既不重试、又不被 pydantic 归为 `ModelUnavailableError` 命中 `fallback_on` 的 4xx（详见 `lib/engine/llm-bridge.js::startLlmBridge`）。

```mermaid
flowchart TD
  A["install(emptyStreakLimit)"] --> B["_disable_openai_sdk_retries"]
  B --> C["创建进程唯一 ChannelBreaker"]
  C --> D["替换 sys.modules 中所有<br/>create_fallback_models 绑定"]
  D --> E["替换所有 call_llm 绑定"]
  F["agent.run → GuardedModel.request"] --> G{"breaker.tripped?"}
  G -->|是| H["breaker.note(False)<br/>抛 ChannelBreakerTripped"]
  G -->|否| I["await wrapped.request"]
  I -->|"ModelHTTPError: empty_response_breaker / 429"| J["breaker.trip → ChannelBreakerTripped"]
  I -->|成功| K["breaker.note(_produced(response))"]
  K -->|"streak >= limit"| H
  K -->|未达阈值| L["返回 response，UsageModel 记账"]
  M["cluster_modules → guarded_call_llm"] --> N{"tripped / 桥熔断 / 429?"}
  N -->|是| J
  N -->|否| O["breaker.note(bool(text.strip()))"]
```
