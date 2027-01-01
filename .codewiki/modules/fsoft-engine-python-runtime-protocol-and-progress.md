---
title: FSoft 引擎 Python 运行时：协议与进度
type: module
source_files:
  - lib/engine/python/channel_breaker.py
  - lib/engine/python/entry.py
  - lib/engine/python/stage_map.py
tags: []
generated_by: fsoft-native
fsoft_page: Wiki_generation_and_quality_engine/Fsoft_Engine_Python_runtime/Fsoft_Engine_Python_runtime_protocol_and_progress.md
---
# FSoft 引擎 Python 运行时：协议与进度

本模块是 Node 侧编排层与上游 FSoft（CodeWiki）Python 引擎之间的**进程边界实现**。它不实现依赖图、聚类或文章写作算法，只负责把一行 JSON 请求翻译成一次 FSoft 调用，把引擎的五段进度翻译成引擎八段契约，并把成功、失败、取消与熔断翻成可机读的 `EngineResult`。同时，它在进程内安装模型通道熔断器，防止上游「HTTP 200 空产出」或「429 限流」在多个叶子之间被反复放大成额度黑洞。

父模块概览见 [Fsoft_Engine_Python_runtime](fsoft-engine-python-runtime.md)；增量适配与源码面、搜索索引分别见 [Fsoft_Engine_Python_runtime_incremental_adapters](fsoft-engine-python-runtime-incremental-adapters.md) 与 [Fsoft_Engine_Python_runtime_source_surface_and_search](fsoft-engine-python-runtime-source-surface-and-search.md)。

## 1. 核心组件与职责

| 文件 | 核心符号 | 职责 |
| --- | --- | --- |
| `lib\engine\python\entry.py` | `main`、`handle_request`、`_ProtocolOnly`、`_popen_init_utf8`、`emit`、`emit_progress`、`emit_result`、`bridge_progress`、`action_doctor`、`action_generate`、`_salvage`、`_classify_exception` | JSON-lines 薄入口：协议流守卫、UTF-8 边界、请求分发、进度桥接、心跳、详情探针、终态裁决 |
| `lib\engine\python\channel_breaker.py` | `ChannelBreaker`、`ChannelBreakerTripped`、`install`、`_produced`、`_disable_openai_sdk_retries`、`_is_rate_limit_error` | 进程级跨叶子空产出压力计数与熔断；替换模型工厂与裸 `call_llm` 绑定，关闭 SDK 重试 |
| `lib\engine\python\stage_map.py` | `ENGINE_STAGES`、`FSOFT_STAGE_NAMES`、`FSOFT_STAGE_WEIGHTS`、`FSOFT_TO_ENGINE`、`map_stage`、`percent_of`、`articles_percent`、`is_incremental` | FSoft 五段进度与引擎八段契约之间唯一的纯函数映射表，含百分比计算与增量轮识别 |

### 设计边界

- **不是算法实现**：`action_generate` 明确不判断改了什么、该写哪些文章，这些都交给 `CLIDocumentationGenerator`；入口只准备 config、跑 adapter、翻终态。
- **不读本机凭证库**：绕开 `ConfigManager`（它会读 `~/.codewiki/config.json` 或系统 keyring），模型通道只从进程环境变量注入，密钥只活在进程环境里。
- **协议流与日志流严格分离**：任何 FSoft 的 `print` / `click.secho` 都不允许污染 stdout 的 JSON 行。
- **进程退出码只表达进程层结果**：协议破坏也以退出码 `0` + `failed result` 表达，让 Node 侧拿到结构化失败原因（与 `lib/engine/client.js` 的约定一致）。

## 2. 总体架构与组件关系

```mermaid
flowchart TB
  subgraph NodeSide["Node 侧编排"]
    NR["native-run.js 编译编排"]
    CL["client.js runEngine 与协议读取"]
    BR["llm-bridge.js loopback 模型桥"]
  end
  subgraph PySide["Python 入口进程"]
    EN["entry.py main 与 handle_request"]
    GUARD["_ProtocolOnly 与 emit 协议守卫"]
    UTF8["stdin/stdout/stderr 与 Popen UTF-8 钉死"]
    MAP["stage_map.py 纯函数映射"]
    PB["bridge_progress 进度桥接"]
    TAP["_DetailHandler 旁路详情探针"]
    HB["心跳线程 codewiki-heartbeat"]
    CB["channel_breaker.py 进程级熔断"]
    FS["FSoft CLIDocumentationGenerator"]
  end

  NR -->|"spawnPlan 启动解释器并写一行 JSON"| CL
  CL -->|"stdin 一行 JSON 请求"| EN
  EN --> UTF8
  EN --> GUARD
  EN -->|"install_channel_breaker emptyStreakLimit"| CB
  EN -->|"构造 config 并调用 generate"| FS
  CB -->|"patch create_fallback_models 与 call_llm"| FS
  FS -->|"start_stage/update_stage/complete_stage"| PB
  PB --> MAP
  PB --> TAP
  PB --> HB
  PB -->|"emit_progress 协议行"| GUARD
  EN -->|"emit_result 协议行"| GUARD
  GUARD -->|"真 stdout 句柄 输出 JSON 行"| CL
  FS -->|"openai SDK 请求 /v1/chat/completions"| BR
  CL -->|"onProgress 同步 bridge.setStage"| BR
  BR -->|"400 empty_response_breaker 或 429"| CB
```

### 与上下游模块的衔接

- Node 侧进程启动、请求平铺、静默检测、超时与进程树终止由 `lib/engine/client.js::runEngine` 负责，见 [Engine_execution_client_and_process_lifecycle_protocol_client](engine-execution-client-and-process-lifecycle-protocol-client.md)。
- 请求字段（`emptyStreakLimit`、`requestLimit`、`language`、`commitId`、`updateOptions`、`resume`、`techdocsDir`）由 `lib/engine/native-run.js` 组装；默认 `emptyStreakLimit = 3`，桥侧与引擎侧同源同值。
- 终态语义由 `lib/engine/contract.js` 的 `ENGINE_CONTRACT_VERSION = 3` 与 `engineResult` / `validateEngineResult` 校验，见 [Engine_result_contract_validation](engine-result-contract-validation.md)。
- 模型桥的空产出衰减计数与熔断码 `empty_response_breaker` 定义在 `lib/engine/llm-bridge.js`，见 [Engine_LLM_and_OpenAI_bridges](engine-llm-and-openai-bridges.md)。

## 3. JSON-lines 协议契约

### 3.1 常量与生命周期

`entry.py` 顶部定义 `PROTOCOL_VERSION = 1`、`CONTRACT_VERSION = 3`、`ACTIONS = ("doctor", "generate", "update", "cancel")`。`CONTRACT_VERSION` 单独抽常量，是因为此前 5 处字面量 `1` 分散在 `emit_progress`、`failure`、`doctor`、`_done_result`、`_cancelled_result` 中，升版本时漏改会出现「同一进程报两个契约版本」，而 `validateEngineResult` 只在测试里跑、真机无人拦。

进程启动后 `main()` 首先 `emit_hello()`：

```json
{"type": "hello", "protocolVersion": 1, "engine": "fsoft-native"}
```

随后从 `sys.stdin.readline()` 读一行 JSON；读不到内容或 JSON 非法时，均以 `emit_result("", failure("engine-protocol", ...))` 返回可机读失败并退出 `0`。一行请求对应一次 `handle_request(msg)` 与一条 `result` 消息。心跳线程与主线程并发写协议行，全部经 `emit()` 在 `_EMIT_LOCK` 下整行落盘并 `flush`，避免半行 JSON 导致 Node 侧丢帧。

### 3.2 请求形状与动作分发

`handle_request` 要求 `msg` 是 JSON 对象且带非空 `requestId`，否则返回 `engine-protocol` 失败。入参同时兼容两种形状：**顶层平铺优先**，其次才是显式 `payload` 对象：

```python
nested = msg.get("payload") if isinstance(msg.get("payload"), dict) else {}
flat = {k: v for k, v in msg.items() if k not in ("requestId", "action", "payload")}
payload = {**nested, **flat}
```

之所以必须认平铺形状，是因为 `client.js` 按 `{requestId, action, ...payload}` 发送；此前只读 `msg["payload"]` 导致 `docsDir` 丢失、回退写 `repo/.codewiki`，在增量轮里长出 `_native-state/docs/_native-state/docs/...` 自嵌套，并让 `commitId` 悄悄退化成 HEAD。假引擎测试按平铺读，因此这类不一致在假引擎下不可见。

| action | 行为 | 返回 |
| --- | --- | --- |
| `doctor` | `_engine_version()` + `_pip_check(timeout=120)`，发 `env` 5% / 100% 进度帧 | `EngineResult`：`checks` 含 `import` / `python` / `pip`；缺 `codewiki` → `engine-missing`，`pip check` 失败 → `engine-deps`，否则 `done` |
| `generate` | `action_generate(..., is_update=False)` | `EngineResult` |
| `update` | `action_generate(..., is_update=True)` | `EngineResult`，含引擎自报 `updateOutcome` |
| `cancel` | 立即应答，不做实际工作（真正的取消由 `lib/engine/process-tree.js` 杀进程树） | `{"cancelled": true}`，**不是** `EngineResult` |

未登记的 action 返回 `failure("engine-protocol", ...)`。

### 3.3 协议输出消息

`emit_progress` 输出：

```json
{
  "type": "progress",
  "requestId": "...",
  "contractVersion": 3,
  "stage": "articles",
  "percent": 62,
  "message": "...",
  "writtenCount": 12,
  "failedCount": 0,
  "totalCount": 42,
  "pagesWritten": 12,
  "detail": "正在写 lib/engine/client.js"
}
```

`emit_result` 输出 `{"type": "result", "requestId": request_id, "result": result}`。`failure(code, message, stage, request_id, usage)` 构造 `outcome = "failed"` 的终态，错误消息截断到 4000 字符且**绝不拼凭证内容**；`usage` 默认全 0，但熔断等中途终止必须显式传真实账本用量，否则面板与成本核算会误以为「这一轮没花钱」。

### 3.4 模型通道环境变量

| 环境变量 | 常量 | 用途 |
| --- | --- | --- |
| `CODEWIKI_BASE_URL` | `ENV_BASE_URL` | loopback 桥地址（`http://127.0.0.1:<port>/v1`） |
| `CODEWIKI_API_KEY` | `ENV_API_KEY` | 桥的随机占位 key |
| `CODEWIKI_MAIN_MODEL` | `ENV_MAIN_MODEL` | 主模型 id，同时作为 `fallback_model` |
| `CODEWIKI_CLUSTER_MODEL` | `ENV_CLUSTER_MODEL` | 聚类模型 id，缺省回落到 `ENV_MAIN_MODEL` |

`_model_config()` 缺任何必填项都返回 `(None, 原因)`，错误信息只提「环境变量名」不打印值。`fallback_model` 显式设成 `main_model`，避免 FSoft 的 `create_fallback_models` 在 `model_name.lower()` 上因 `None` 抛 `AttributeError`（崩溃在 graph 阶段开头，表现为 `engine-crashed`）。

## 4. 协议流守卫与 UTF-8 边界

### 4.1 为什么 stdin 一开始就被接管

FSoft 大量使用 `print` / `click.secho` / `print_banner` 往 stdout 写人类文案，而 click 会**缓存** text stdout 包装器（click 8.5 的 `_default_text_stdout` 带 cache），「事后替换 `sys.stdout`」拦不住已缓存的引用。因此 `entry.py` 在**导入任何 codewiki 模块之前**把 `sys.stdout` 换成 `_ProtocolOnly`：

- `write(text)` 把普通输出改道 `sys.stderr`；
- `flush()` 也改道 `sys.stderr`，防止 FSoft 进度条把半行日志挤进协议流；
- `isatty()` 返回 `False`，`fileno()` 返回 `sys.stderr.fileno()`，`encoding` 属性返回 `"utf-8"`；
- 真正的协议写出只经 `emit()` 写入模块加载时保存的 `_REAL_STDOUT`。

### 4.2 三层编码陷阱

Windows 下 Python 的 stdin/stdout 默认按 locale（cp936/gbk）编码，而 Node 侧一律 UTF-8，入口在顶层钉死三条流：

1. `_REAL_STDOUT` 与 `sys.stderr`：`reconfigure(encoding="utf-8", errors="replace")`，宁可读得到也不因坏字节中断协议行；
2. `sys.stdin`：`reconfigure(encoding="utf-8")`（strict），非法字节应当场报错而不是被替换成乱码路径后继续——中文路径曾被误解码成「涓?鏂? 绌烘牸」导致「仓库路径不存在」，且 ASCII 路径永远复现不出来；
3. 子进程 text 模式：`_popen_init_utf8` 包装 `subprocess.Popen.__init__`，仅对 `text=True` / `universal_newlines=True` 且未显式指定 `encoding` / `errors` 的调用补 `encoding="utf-8", errors="replace"`。这兜住了 FSoft 内部 `subprocess.run(..., text=True)` 读 `git rev-parse --show-toplevel` 时因中文路径触发 `UnicodeDecodeError` → `Path(None.strip())` → `AttributeError` 的问题；二进制调用保持原样，不会把 `bytes` 改成 `str`。

## 5. 阶段映射与进度桥接

### 5.1 `stage_map.py`：Node 与 Python 唯一共享的枚举口径

`ENGINE_STAGES` 必须与 `lib/engine/contract.js` 的 `ENGINE_STAGES` 完全一致，并由 `test-engine-python-entry.mjs` 反向断言集合一致：

`env` → `graph` → `cluster` → `articles` → `proofread` → `validate` → `index` → `baseline` → `commit`

FSoft `ProgressTracker` 只有五段，权重镜像为 `FSOFT_STAGE_WEIGHTS = {1: 0.40, 2: 0.20, 3: 0.30, 4: 0.05, 5: 0.05}`，阶段名镜像在 `FSOFT_STAGE_NAMES`。映射到契约枚举：

| FSoft 阶段号 | 名称 | 契约阶段 |
| --- | --- | --- |
| 1 | Dependency Analysis | `graph` |
| 2 | Module Clustering | `cluster` |
| 3 | Documentation Generation | `articles` |
| 4 | HTML Generation | `validate` |
| 5 | Finalization | `validate` |

- `map_stage` 对未知阶段返回 `DEFAULT_ENGINE_STAGE = "articles"`：进度上报是旁路，绝不能因版本差异打断编译。
- `percent_of(fsoft_stage, stage_progress)` 按已完成阶段权重之和加当前阶段权重乘进度计算，再乘 `FSOFT_PROGRESS_CEILING = 90` 并夹到 `[0, 100]`。`env` 由 doctor 承担，`index` / `baseline` / `commit` 由 Node 侧后续执行，因此上限刻意压在 90%，避免「引擎说 100% 但 wiki 还没索引/没提交」的假完成。
- `articles_percent(written, total)` 在 `percent_of(3, 0.0)` 与 `percent_of(3, 1.0)` 之间按已写/预期篇数线性插值；因为 FSoft 阶段 3 的所有 `update_stage` 都被 `if self.verbose:` 门控，而入口传 `verbose=False`，阶段内进度恒为 0。
- `is_incremental(description)` 用 `INCREMENTAL_DESCRIPTION_MARKER = "incremental update"` 识别增量轮：FSoft 借 `start_stage(2, "Incremental Update")` 的槽位跑整轮文章写作，按阶段号会误报成 `cluster` 且百分比钉死在 36%；因此按 description 的语义改报 `articles`。

```mermaid
flowchart LR
  subgraph FS["FSoft ProgressTracker 五段"]
    F1["1 Dependency Analysis 0.40"]
    F2["2 Module Clustering 0.20"]
    F3["3 Documentation Generation 0.30"]
    F4["4 HTML Generation 0.05"]
    F5["5 Finalization 0.05"]
  end
  subgraph CT["引擎契约九段 上限 90%"]
    G["graph"]
    C["cluster"]
    A["articles"]
    V["validate"]
    N["Node 侧收尾 index/baseline/commit 留 10%"]
  end
  F1 --> G
  F2 --> C
  F3 --> A
  F4 --> V
  F5 --> V
  A --> N
```

### 5.2 `bridge_progress`：旁路替换而非继承

FSoft 在 `CLIDocumentationGenerator.__init__` 里直接 `ProgressTracker(total_stages=5)` 构造，没有注入点；因此 `bridge_progress` 保存并替换 `tracker.start_stage` / `update_stage` / `complete_stage` 三个方法，旁路观察而不改 FSoft 行为。`on_stage` 回调记录「最后一个真实到达的阶段」，使 done 结果里的 `stage` 是实测值而非写死常量。

关键机制：

- **产物指纹表**：`_doc_fingerprints(docs_dir)` 生成 `{相对路径: (size, mtime_ns)}`，递归 `rglob("*.md")` 并排除 `temp/` 与点开头目录。进场时取 `baseline`，每帧与当前指纹表比对，统计新增、改写、删除三类改动。相比只数篇数，它能抓住增量轮「篇数不变但重写 20 篇」的事实；这是 `client.js` 判「超时但有进度 → partial」的唯一依据。
- **节流**：`_WRITTEN_RECOUNT_SEC = 2.0`。阶段切换与阶段完成走 `force=True` 必算（超时判 partial 的关键帧），普通 `update_stage` 在间隔内复用缓存，避免数百篇文档反复递归遍历啃掉编译预算。
- **预期分母**：`expected_total(written)` 取 `baseline` 中 `.md` 篇数与 `_module_tree_pages()`（遍历 `module_tree.json` 节点数 + 1 篇仓库总览）的较大值，再与 `written` 取大；避免首轮空 docs 目录「第一篇就把百分比推满」。
- **帧百分比**：增量轮与阶段 3 用 `articles_percent`；若详情探针显示 `leaf_active` 且 `leaf_total > 0`（增量并行按批合并，页面要等整批叶子跑完才 copy 回 docsDir），改用 `articles_percent(leaf_done, leaf_total)`。阶段 1 在 `parsed_total > 0` 且 `stage_progress < 1.0` 时用 `percent_of(1, parsed / parsed_total)`；完成帧不走该分支，防止日志停在 0.9 导致百分比倒退。
- **增量显示值**：`display_written` 在增量模式且 `_DETAIL["pages_written"] > 0` 时优先用探针看到的真实页数。
- **细节注入**：`with_detail(message)` 与 `detail` 字段都来自 `detail_suffix()`；阶段切换时若 `is_incremental(description)` 为真则 `mode["incremental"] = True`，进入阶段 3 时复位；`complete_stage` 结束后复位增量模式，避免污染后续阶段。

## 6. 详情探针与心跳

### 6.1 `_DetailHandler`：把「已写 3 篇」补成「正在写 X」

FSoft 以 `verbose=False` 运行时把 `codewiki.src.be` logger 压到 WARNING，逐模块日志全被吞掉；阶段 3 只知道「已写 N 篇」而不知道「正在写哪一篇」，真机上曾卡在单个模块几十分钟无法区分「在推进」与「死了」。

`attach_detail_tap()` 临时把 `codewiki.src.be` 降到 INFO 并挂只读 `_DetailHandler`，同时把已有 handler 的 level 提到 WARNING，让 INFO 只走只读 handler、不灌进 stderr 造成 `client.js` 的 stderr tail 噪音暴涨。`release_detail_tap(tap)` 摘掉 handler 并还原所有 level；探针挂在 `adapter.generate` 的生命周期上，任何异常都被吞掉，观测失败绝不弄崩编译。

`_DETAIL_PATTERNS` 只匹配 ASCII 部分（cp936 控制台下非 ASCII 正则文本可能无法 print），覆盖阶段 1 解析、阶段 2 聚类/超组、阶段 3 逐模块写作与增量叶子串行：

- `DSH leaf progress: <done>/<total> (merged|running) pages=<n>`、`DSH leaf finished pages=<n> leaves=<done>/<total>`（增量叶子进度）；
- `Updating leaf <name> (mode=...)`、`Processing leaf module: <name>`、`Processing parent module: <name>`、`Generating parent documentation for: <name>`；
- `^\s*\[(\d+)/(\d+)\]\s`、`Parsing (\d+) source files`（阶段 1 graph 段唯一真实可计数的进度）；
- `Requesting LLM module clustering for ...`、`Module clustering input for ...`、`Partitioned ...`、`Skipping ...`、`Requesting super-grouping ...`、`Super-grouping consolidated ...`、`Generating repository overview`。

`detail_suffix()` 按阶段措辞分开：增量叶子「已完成 a/b 个模块，正在写 X」、解析「已解析 a/b 个源文件」、聚类「正在聚类 X」、归并「正在归并 X / 正在做子系统归并」、总览「正在生成仓库总览」。模块名超过 `_DETAIL_MAX_LEN = 80` 时截断。

### 6.2 心跳线程

`_HEARTBEAT_SEC = 10.0`。0.16.9 真机事故中，FSoft 阶段 3 全程无 `update_stage` 帧，持续 40 分钟以上，Node 侧 `job.updatedAt` 冻结，进度停在 `percent_of(3, 0.0)` = 54%，面板上跟「进程已挂」一模一样并占着调度闸门。

`generate_with_heartbeat()` 在 `adapter.generate` 外包一层，启动 daemon 线程 `codewiki-heartbeat` 并 `attach_detail_tap()`，在 `try/finally` 中置 `state["on"] = False` 并 `release_detail_tap(tap)`，保证任务结束即停表、不给后续请求留下被降级过的 logger。心跳只按固定间隔重发**当前**阶段与**当前**真实篇数（消息形如 `引擎仍在运行（已写 N 篇）`），不推进 percent、不谎报进展；`stage = 0` 时跳过。`10s` 显著小于 `lib/engine/client.js` 的 `silenceMs`（默认 10 分钟），而 Node 侧按「阶段|百分比|篇数」去重，因此加密心跳不产生日志噪音。

若 adapter 没有 `generate` 方法，只装进度桥不装心跳：少一层观测，不能少一层功能。

```mermaid
sequenceDiagram
  participant NR as native-run.js
  participant CL as client.js
  participant EN as entry.py
  participant FS as FSoft adapter
  participant BR as llm-bridge.js
  participant UP as 上游模型
  NR->>CL: runEngine(requestId, action, payload)
  CL->>EN: spawn 解释器并写 stdin 一行 JSON
  EN->>EN: 顶层钉死 UTF-8 并安装 _ProtocolOnly
  EN->>EN: emit_hello 与 install_channel_breaker
  EN->>FS: CLIDocumentationGenerator.generate()
  FS->>BR: POST /v1/chat/completions
  BR->>UP: llm.stream 请求
  UP-->>BR: 200 chunks 或 429
  BR-->>FS: 响应或 400 empty_response_breaker
  FS-->>EN: start_stage 与 update_stage 回调
  EN-->>CL: progress 帧含 stage percent writtenCount detail
  CL-->>NR: onProgress(p) 并同步 bridge.setStage(p.stage)
  EN-->>CL: 心跳线程每 10s 补发当前阶段帧
  FS-->>EN: generate 返回或抛出异常
  EN-->>CL: result 帧含 EngineResult
  CL-->>NR: finish 返回结构化终态
```

## 7. 模型通道熔断（`channel_breaker.py`）

### 7.1 问题与放大器

上游模型返回 200、却只给 usage + finish（无正文、无工具调用）时，pydantic-ai 把它当「这一轮模型没说话」，按 `max_output_retries`（默认 3）原地重试并每次携带全量 `message_history`。真机 `job-mw80h05t-2` 的 #107–#158 是同一叶子连续 52 次请求、inputTokens 恒为 74,817；#159–#185 是 27 次三空响应分散在多个叶子上。两个放大器使它变成额度黑洞：

1. `max_output_retries` 是 **per-run** 的，跨叶子不共享，同一故障每个叶子各烧满一份预算；
2. 引擎里到处是 `except Exception`（`updater/orchestrator.py:425-427`、上游 `leaf_agent.py:140-145`、orchestrator 叶子循环），一个叶子失败只记一条 error 就继续下一个；`orchestrator.py:432-438` 的 Step 6.1 还会对缺页再跑一遍 generate。

### 7.2 熔断位置与异常类型

熔断装在**所有 agent 调用的公共出口** `Model.request` 上（经 `GuardedModel(WrapperModel)` 包在 `UsageModel` 外层，逐请求记账照旧生效）：计数跨叶子共享（进程内所有 `PydanticAIBackend` 共用同一个 breaker），停在第 N 次而不是 pydantic 重试上限 N+1 次，熔断后入口即抛、一分钱不花。

`ChannelBreakerTripped` 刻意继承 **`BaseException`** 而不是 `Exception`：上面那些 `except Exception` 会把普通异常吞成「这页无需改动」，整轮照样报 done；只有非 Exception 才能穿过它们到达 `entry.py::action_generate` 翻成契约终态。

`_produced(response)` 按跨版本稳定的 `part_kind` 字符串判断（`_PRODUCING_KINDS = {"text", "tool-call", "builtin-tool-call"}`），空字符串 `TextPart` 不算产出；只吃 reasoning 的响应算空产出，因为既不能写文章也已计费。

### 7.3 衰减语义与状态机

`ChannelBreaker` 是进程级唯一实例，字段有 `limit`、`streak`、`max_streak`、`tripped`、`empty_total`、`call_total` 与 `threading.Lock`（`cluster_modules` 用 `ThreadPoolExecutor` 并发跑多批次 `call_llm`，计数与熔断检查-置位必须原子）。

有产出时 `streak = max(0, streak - 1)` 而**不是清零**：多环节共享通道时健康流量会不断把故障叶子的空产出计数冲回 0，实测 A 连空 6 次、B 正常 6 次交替时 `max_streak` 只有 2，熔断永不触发。衰减语义下 1:1 交替时计数原地踏步、故障占比过半就持续上涨；通道真恢复（持续有产出）时照样归零。

```mermaid
flowchart LR
  S0["streak = 0 正常"]
  S1["空产出 streak 加 1 empty_total 加 1"]
  S2["有产出 streak = max(0, streak - 1)"]
  T["tripped = True 抛 ChannelBreakerTripped"]
  R["entry.py _salvage 降 partial 并补真实用量"]
  S0 -->|"空产出"| S1
  S1 -->|"有产出"| S2
  S2 -->|"持续有产出"| S0
  S2 -->|"空产出"| S1
  S1 -->|"limit 大于 0 且 streak >= limit"| T
  T --> R
```

`trip(reason)` 供桥侧先熔断时调用，置位并抛 `ChannelBreakerTripped`；`note(produced)` 在熔断那一刻同样抛出。

### 7.4 `install(empty_streak_limit)` 的补丁面

`entry.py` 顶层导入 `ChannelBreakerTripped`（except 子句不参与延迟导入），但 `channel_breaker.py` 顶层只 import `sys` / `threading`，所有 pydantic-ai 导入都放在 `install()` 里。这样 `doctor` 在「pydantic 装坏了」的环境里仍能正常诊断，而不是入口自己 ImportError 崩溃、Node 侧只拿到 `engine-crashed`。

`install()` 在**任何 `PydanticAIBackend` 实例化之前**调用（模型对象在 `PydanticAIBackend.__init__` 中由 `create_fallback_models` 建好，晚于此处的 patch 对已建对象无效），依次执行：

1. `_disable_openai_sdk_retries()`：包装 `openai.OpenAI` / `openai.AsyncOpenAI.__init__`，默认 `max_retries=0`（调用方显式传值则不动），关闭 SDK 对 429 的 sleep 退避重试；
2. `limit = int(empty_streak_limit)`：由 Node 侧下发，与桥同源同值，`0` 表示关闭熔断；不设缺省值，缺了就让 `int(None)` 当场抛，而不是悄悄采用与桥不同的阈值；
3. `GuardedModel.request`：入口先看 `breaker.tripped`；捕获 `ModelHTTPError` 时，若 `provider_error_code == BRIDGE_TRIP_CODE`（`"empty_response_breaker"`）则 `breaker.trip(...)` 升级为本进程熔断；若 `_is_rate_limit_error(status_code, code)` 成立则整轮判停；正常返回时 `breaker.note(_produced(response))`。`_QUOTA_CODES = {"ACCOUNT_QUOTA", "QUOTA"}` 被排除在限流判停之外——它也映射为 HTTP 429，但重提只会白撞上游；
4. `factory(config)` 替换 `create_fallback_models`：**不再包 `FallbackModel`**。插件恒把 `fallback_model` 设为 `main_model`，上游 `FallbackModel(main, fallback, fallback_on=(ModelAPIError, UnexpectedModelBehavior))` 命中后只是切到同一模型、同一桥、同一上游再烧一遍，零容错纯双倍成本。若 `config.fallback_model != config.main_model` 直接 `raise RuntimeError` 拒绝启动，而不是写一条永不执行的分支；
5. 遍历 `sys.modules` 替换所有持有原函数对象的模块绑定（`from X import f` 在导入时就复制了引用，`pydantic_ai_backend.py:30` 与 `agent_tools/generate_sub_module_documentations.py:10` 都这么导），一处没找到就 `raise RuntimeError` 拒绝静默继续；
6. 导入 `cluster_modules` 与 `pydantic_ai_backend` 确保绑定加载，再遍历 `sys.modules` 把 `call_llm` 换成 `guarded_call_llm`：聚类与 super-grouping 走裸同步 OpenAI 直连，不经过 `GuardedModel`。`guarded_call_llm` 检查 `breaker.tripped`、解析 `exc.code` / `exc.body["code"]` / `exc.body["error"]["code"]` 识别桥侧熔断码与 429，并对非空文本调用 `breaker.note(...)`；否则聚类连续拿到 200 空内容只会静默退化成目录兜底模块而不计熔断。

**HTTP 400 的选择**：`BRIDGE_TRIP_CODE` 由桥以 HTTP 400 返回，而不是 503。openai SDK 的 `_should_retry` 只对 408/409/429/>=500 返回 True；503 落进 >=500 会被 SDK 重试，又被 pydantic-ai 归成 `ModelUnavailableError` 命中 `fallback_on`，形成三重放大。400 是唯一既不重试、也不进 fallback 分类的 4xx。

## 8. 一次生成请求的完整流程与终态裁决

### 8.1 `action_generate` 的 config 组装

`repo_path` 默认 `os.getcwd()`，`docs_dir` 默认 `repo_path / ".codewiki"`；仓库路径不存在返回 `engine-missing`。`_model_config()` 失败返回 `engine-model`。随后发 `emit_progress(request_id, "env", 100, "环境与模型通道就绪")` 并组装 config：

- 固定参数：`update=is_update`、`max_tokens=32768`、`max_token_per_module=36369`、`max_token_per_leaf_module=16000`、`max_depth=2`、`agent_retries=3`、`use_gitignore=True`、`prompt_caching=True`；
- `request_limit`：优先取 `payload["requestLimit"]` 并夹到 `[1, 1000]`，缺省 `100`；上游默认 100 与 `doc_guard.run_until_doc_written` 的续发提醒叠加会撞上限、把整轮从 done 掉成 partial，因此 `native-run.js` 默认下发 300；
- `agent_instructions.exclude_patterns = source_exclude_patterns(repo_path)`（来自 `source_surface.py`，见 [Fsoft_Engine_Python_runtime_incremental_adapters](fsoft-engine-python-runtime-incremental-adapters.md)），把 `.codewiki/`、`CodeWiki.md` 与孤立 gitlink 排除出依赖分析文件树，避免账本自变化导致每轮都产出一笔纯记账提交并白花 routing 调用；
- `agent_instructions.language`：上游从 `agent_instructions.language` 读取并经 `normalize_language` 归一；空值不写入，保持上游默认行为；
- `update_options`：仅在 `payload["updateOptions"]` 为非空 dict 时透传（默认 `rung: '3'` 组件级增量）；
- `commit_id`：取 `payload["commitId"]`，否则 `_git_commit(repo_path)`（读 `HEAD`，15s 超时）；
- `techdocs_dir`：由 `payload["techdocsDir"]` 指向仓库外临时位置，避免上游直接写盘绕过落地器的写集封闭与回滚。

随后按序安装补丁：`install_channel_breaker(payload["emptyStreakLimit"])`（用下标取值，缺了当场 KeyError）→ 增量轮 `install_incremental_adapters(resume=payload.get("resume") is True)` → 构造 `CLIDocumentationGenerator` → `bridge_progress` → `job = adapter.generate()`。graph 段重计算修复已落进仓库内 vendor 的 FSoft 源码，运行期补丁已退役。

### 8.2 终态分类流程

```mermaid
flowchart TD
  START["adapter.generate 结束"] --> KIND{"结果形态"}
  KIND -->|"ChannelBreakerTripped"| TRIP["_salvage engine-model 加 _usage_of_ledger 与 kind=model-channel-tripped"]
  KIND -->|"SystemExit 0"| OK["_done_result"]
  KIND -->|"SystemExit 非 0"| CRASH["failure engine-crashed"]
  KIND -->|"IncompleteGenerationError 或 IncompleteDocumentationError"| PART["partial 加 article-missing blockers"]
  KIND -->|"RuntimeError Documentation failed for modules"| PART
  KIND -->|"APIError 子类或 ConfigurationError"| SALV["_salvage engine-model"]
  KIND -->|"RepositoryError"| MISS["failure engine-missing stage=graph"]
  KIND -->|"KeyboardInterrupt"| CAN["_cancelled_result"]
  KIND -->|"其他 Exception"| SALVC["_salvage engine-crashed 含 traceback 尾部"]
  KIND -->|"正常返回"| VAL["validate_generated_docs 加 _failed_blockers"]
  VAL --> DONE["_done_result 与 usage"]
  VAL -->|"有 blockers"| PART2["outcome 改 partial 并计 failedCount"]
```

`_classify_exception` 依据异常**类型**而不是消息文本分类（文本随版本变，类型相对稳定）。其中 `RuntimeError("Documentation failed for modules: <path>: <err>; ...")` 由上订单模块失败显式抛出，语义是「计划内文章没写成」而非进程崩溃，已写页面照常以 partial 交付并点名缺哪些模块。

`_failed_calls_of(adapter)` 读取 `adapter._last_update_record.calls` 中 `kind` 为 `leaf_agent` / `missing_pages` 且 `error` 非空的记录，按 `(kind, target)` 去重，再经 `_failed_blockers` 翻成 `article-failed` blockers。这补上了上游把 agent 异常吞成 `verdict="no-op"` + `"no verdict returned by agent"` 的可见性缺口——真机 `job-mw0cn6cv-4` 的 24 条 no-op 中有 2 条正是这样来的，整轮报 done 且 blockers 为空。

### 8.3 抢救与结果字段

`_salvage` 在崩溃/模型失败时若 `_count_docs(docs_dir) > 0` 就把整轮降为 `partial` 交付并携带 `error` 与一条说明中断阶段的 blocker；一篇都没写才是 `failed`。理由：原生引擎一次任务动辄几十上百分钟（真机全量约 174 分钟），若整轮 failed，`native-run.js` 直接 settle 短路、不做原始树留档与受管状态采集，下一轮增量没有持久化状态又退回全量，反复撞同一堵墙。

结果字段的取值来源必须真实：

- `_usage_of(job)` 读 `job.statistics.usage_totals`（`input_tokens` / `output_tokens` / `cache_read_tokens` / `requests`），每条出口都要调用；`_usage_of_ledger(adapter)` 专供 `BaseException` 熔断出口，直接读 `adapter._usage_ledger.summary()["totals"]`，账本为 `None` 时返回全 0（后端尚未初始化，确实未发请求）；
- `_update_outcome_of(adapter)` 读 `_last_update_record.outcome`（`incremental` / `no_change` / `full_fallback` / `detector_failure`），拿不到返回 `None` 而不是编造 `'full'`；`_salvage` 传了 `adapter` 就必须读，否则熔断轮恒报 `None` 会让基线处置失真；
- `_counts_of(adapter)` 从 `record.verdicts` 中 `verdict == "no-op"` 的数量得 `keptCount`、`record.pages_removed` 去重得 `removedCount`、`record.repair["orphans"]` 长度得 `unmappedCount`；
- `_state_files(docs_dir)` 只报磁盘上真实存在的跨轮状态文件：顶层 `*.json`、`temp/reference_index.json`、`temp/artifact_index.json`、`temp/dependency_graphs/*`，不按白名单编造、不列 `*.md` 文章；上层据此交叉校验自己的采集结果，对不上就记 missing；
- `artifacts` 含 `docsDir`、`rawTreeDir`（`module_tree.json`）、`updateRecord`（`update_record.json`）与 `stateFiles`；`updateOutcome` 与 `artifacts` 并列，描述「这次编译是什么性质」；
- `_count_docs` 必须递归 `rglob("*.md")` 并排除 `temp/` 与点开头目录，否则 hierarchical 布局的子树页会被漏计；
- `handle_request` 在 `done` / `partial` 且带 `commitId` 时调 `_align_artifact_commit`，把 `metadata.json` 的 `generation_info.commit_id` 修正为本轮实际输入 commit（上游异常/覆盖分支可能沿用旧值），失败只记 warning 交由质量门裁决。

## 9. 依赖、运行环境与配置

| 依赖/配置 | 位置 | 说明 |
| --- | --- | --- |
| `nativeEngine` / `nativeEnginePython` / `nativeEngineEntry` / `nativeEngineTimeoutMs` | `cordis.patch.yml` | 默认走 FSoft 原生引擎；解释器路径留空则用 `DSH_CODEWIKI_PYTHON` → `python`，不做启发式猜测；入口默认 `lib/engine/python/entry.py`；超时默认 180 分钟 |
| `emptyStreakLimit` | `lib/engine/native-run.js`（默认 3）→ `llm-bridge.js` 与 `entry.py` | 桥与引擎同源同值；`0` 关闭熔断 |
| `articleLanguage` / `requestLimit` | `cordis.patch.yml` 与 `index.js` Config → `native-run.js` → `entry.py` | 文章语言默认中文；单模块写作请求上限默认 300 |
| `tools/fsoft-engine/setup-env.sh` | `package.json` 的 `files` 随包发布 | 在独立 venv 里按 `locked-requirements.txt --no-deps` 与 `constraints.txt` 落盘、editable 安装 FSoft 本体、`pip check` 反向验证、预下载 tree-sitter-language-pack grammar、import 冒烟，为 `doctor` 的可信性提供基础 |
| `codewiki`（FSoft 引擎） | 独立 venv，`nativeEnginePython` 指定 | `entry.py` 只在 `doctor` 与 `action_generate` 内延迟导入；`channel_breaker.install()` 在其任何 backend 实例化前打补丁 |

构建/安装配置见 [Build,_patch,_manifest_and_environment_configuration](build-patch-manifest-and-environment-configuration.md)。`package.json` 声明 Node `>=24.9.0`、插件版本 `0.22.1`，`lib` 整目录随包发布但排除 `__pycache__`。

## 10. 关键不变量与排障要点

1. **协议流纯净**：`sys.stdout` 在导入任何 codewiki 模块前被 `_ProtocolOnly` 接管；所有协议行经 `emit()` 持锁整行写出；任何观测/日志异常都不得弄崩编译。
2. **契约版本单一**：`CONTRACT_VERSION = 3` 与 `lib/engine/contract.js::ENGINE_CONTRACT_VERSION` 同步；`ENGINE_STAGES` 与 `stage_map.py::ENGINE_STAGES` 由测试双向对账。
3. **进度即事实**：`writtenCount` 按产物指纹表实测、阶段切换/完成强制重算；心跳只补帧不推进 percent；`docsDir` 丢失会导致自嵌套与记账错乱，因此平铺入参必须优先识别。
4. **熔断穿透 `except Exception`**：`ChannelBreakerTripped` 必须继承 `BaseException`；熔断出口必须走 `_salvage` 并补真实账本用量与 `updateOutcome`；`BRIDGE_TRIP_CODE` 用 HTTP 400 且 429（排除配额耗尽）立即整轮判停。
5. **失败显式化**：partial 必须带 blockers，failed 必须带 error 且不可冒充部分完成；`article-failed`、`article-missing`、`model-channel-tripped` 等 blocker 让面板与上层知道该重跑谁、该查模型通道还是查引擎。
6. **doctor 的自检价值**：所有 pydantic-ai 导入延迟到 `install()`，使「依赖未闭合」能由 `engine-deps` 明确报出而不是入口崩溃；`checks` 只有在 doctor 动作下才有内容，空数组表示「该动作没有自检」。
