---
title: Python 引擎运行时与分析器：协议入口与阶段映射
type: module
source_files:
  - lib/engine/python/entry.py
  - lib/engine/python/stage_map.py
tags: []
generated_by: fsoft-native
fsoft_page: Native_workspace_analysis,_search,_and_validation_toolchain/Python_engine_runtime_and_analyzers/Python_engine_runtime_and_analyzers_protocol_entry.md
---
# Python 引擎运行时与分析器：协议入口与阶段映射

本模块是 FSoft 原生引擎与 Node 宿主之间的**跨进程协议边界**，由两个文件构成：

- `lib/engine/python/entry.py`：JSON-lines 薄入口（阶段 2）。它**不是算法实现**——依赖图、聚类、文章写作与增量 diff 全部由 FSoft 的 `CLIDocumentationGenerator` 完成；入口仅负责把一行 stdin JSON 翻译成一次 FSoft 调用（doctor / generate / update / cancel），把 FSoft 的五段进度翻译成引擎八段契约并以 JSON 行推向 Node，把成功/失败/取消翻译成与 `lib/engine/contract.js` 同语义的 `EngineResult`，并守住「不读本机凭证库」「不让 FSoft 的打印污染协议流」两条红线。
- `lib/engine/python/stage_map.py`：纯函数阶段映射表，是 Node 与 Python 唯一共享的**枚举口径**，把 FSoft `ProgressTracker` 的五段映射到 `ENGINE_STAGES` 的八段，并把进度上限压在 90%。

相关能力按职责分散在同级页面：模型通道熔断见 [模型通道与熔断](python-engine-runtime-and-analyzers-model-channel-breaker.md)，增量断点与文件归属见 [增量检查点与产物归属](python-engine-runtime-and-analyzers-incremental-checkpoint.md)，排除规则与搜索索引见 [源码分析面与搜索](python-engine-runtime-and-analyzers-source-surface-and-search.md)。运行时总览见 [Python 引擎运行时与分析器](python-engine-runtime-and-analyzers.md)，上层编排见 [引擎执行与桥接](engine-execution-and-bridges.md)。

## 1. 模块架构与组件关系

```mermaid
flowchart TB
  subgraph Node["Node 宿主侧"]
    NR["native-run.js<br/>runNativeJob 编排与终态裁决"]
    CL["client.js<br/>runEngine 协议读写与超时"]
    BR["llm-bridge.js<br/>loopback OpenAI 桥"]
    CT["contract.js<br/>ENGINE_STAGES 与 EngineResult"]
  end

  subgraph Entry["entry.py 协议入口"]
    GUARD["协议流守卫<br/>_ProtocolOnly / UTF-8 / Popen 补丁"]
    MAIN["main / handle_request<br/>协议解析与 action 分派"]
    DOC["action_doctor<br/>_engine_version / _pip_check"]
    GEN["action_generate<br/>config 组装与 adapter 调用"]
    BRIDGE["bridge_progress<br/>阶段 / 百分比 / writtenCount"]
    TAP["_DetailHandler 细节探针<br/>_heartbeat 心跳线程"]
    RESULT["结果构造<br/>_done_result / failure / _salvage<br/>_classify_exception / _cancelled_result"]
    LOCK["_acquire_docs_dir_lock<br/>产物目录排他锁"]
    CFG["_model_config<br/>进程环境变量"]
  end

  subgraph StageMap["stage_map.py 纯函数映射"]
    SM["ENGINE_STAGES / FSOFT_TO_ENGINE<br/>map_stage / percent_of / articles_percent<br/>is_incremental"]
  end

  subgraph FSoft["FSoft vendor 引擎"]
    AD["CLIDocumentationGenerator"]
    TR["ProgressTracker 五段"]
    CB["channel_breaker.install"]
    FR["fsoft_runtime.install_incremental_adapters"]
    SS["source_surface.source_exclude_patterns"]
  end

  NR --> CL
  NR --> BR
  NR --> CT
  CL -->|"一行请求 JSON 到 stdin"| MAIN
  MAIN --> GUARD
  MAIN --> DOC
  MAIN --> GEN
  MAIN --> LOCK
  BR <-->|"CODEWIKI_BASE_URL 等环境变量"| CFG
  GEN --> CFG
  GEN --> CB
  GEN --> FR
  GEN --> SS
  GEN --> AD
  BRIDGE --> SM
  BRIDGE --> TAP
  AD --> TR
  TR -->|"start / update / complete_stage"| BRIDGE
  BRIDGE -->|"progress JSON 行"| CL
  GEN --> RESULT
  RESULT -->|"result JSON 行"| CL
```

### 关键不变量

| 不变量 | 落点 | 理由 |
| --- | --- | --- |
| `stdout` 在导入任何 `codewiki` 模块之前被接管 | `_ProtocolOnly` 赋值位于模块顶层 import 之前 | `click` 会缓存 text stdout 包装器（8.5 `_default_text_stdout`），事后替换 `sys.stdout` 拦不住已缓存引用 |
| 所有协议行只经 `emit()` 写出 | `_EMIT_LOCK` 串行化整行写入并 `flush` | 心跳线程与主线程并发写，半行 JSON 会让 Node 解析器丢帧 |
| 契约版本集中于 `CONTRACT_VERSION = 3` | `emit_progress` / `failure` / `action_doctor` / `_done_result` / `_cancelled_result` | 与 `lib/engine/contract.js` 的 `ENGINE_CONTRACT_VERSION` 同步，避免同一进程报两个版本 |
| 进程退出码只表达进程层结果 | `main()` 正常返回 0，协议破坏用 `0` 退出 + `failed` result | 语义以最后一条 `result` 行为准，让 Node 拿到结构化失败原因而非一句 `exit 1` |
| 阶段枚举双向对账 | `stage_map.ENGINE_STAGES` 与 `ENGINE_STAGES` | 测试 `test-engine-python-entry.mjs` 反向断言两边集合一致，防「面板显示在写作，实际已在校验」 |
| 引擎内部进度上限 90% | `FSOFT_PROGRESS_CEILING = 90` | 剩余 10% 留给 Node 侧 `validate` / `index` / `baseline` / `commit` 收尾，避免假完成 |

## 2. 协议流守卫与编码边界

### 2.1 `_ProtocolOnly` 与真 stdout 句柄

入口在模块最顶部保存 `_REAL_STDOUT = sys.stdout` 并建立 `_EMIT_LOCK = threading.Lock()`，随后将 `sys.stdout` 替换为 `_ProtocolOnly()`：

- `write(text)` / `flush()` 一律改道 `sys.stderr`，连进度条的 `flush` 也不放行，避免半行日志挤进协议流中间；
- `isatty()` 返回 `False`，`fileno()` 返回 `sys.stderr.fileno()`（供检查终端的库使用而不抛错），`encoding` 属性固定为 `"utf-8"`；
- 只有 `emit(obj)` 使用保存的 `_REAL_STDOUT`，按 `json.dumps(obj, ensure_ascii=False)` 写一行并立即 `flush`。

这一层是「不让 FSoft 的 `print` / `click.secho` / `print_banner` 污染协议流」的第一道也是唯一可靠的屏障。

### 2.2 UTF-8 三线钉死与 `_popen_init_utf8`

Windows 下 Python 的 stdin/stdout 默认按 locale 编码（cp936），而 Node 侧一律按 UTF-8 收发协议行。入口因此在导入 `codewiki` 之前完成三处修正：

1. `_REAL_STDOUT` 与 `sys.stderr`：`reconfigure(encoding="utf-8", errors="replace")`，宁可读得到也不因单个坏字节中断协议行；
2. `sys.stdin`：`reconfigure(encoding="utf-8")`，保持默认 `strict`，非法字节应当场报错而非静默替换成乱码路径；
3. `subprocess.Popen.__init__ = _popen_init_utf8`：对 `text=True` / `universal_newlines=True` 且未显式指定 `encoding` / `errors` 的子进程调用补上 `encoding="utf-8", errors="replace"`。

第三条针对 FSoft 内部（如 `dependency_analyzer/analysis/repo_analyzer.py:51`）用 `subprocess.run(..., text=True)` 读 `git rev-parse --show-toplevel` 的场景：中文路径下 git 返回 UTF-8 字节而 Windows 按 gbk 解码，会引发 `UnicodeDecodeError` 并最终变成 `Path(None.strip())` 的 `AttributeError`。入口不改 vendor 源码，而在最外层给 `Popen` 打默认编码补丁；二进制调用保持原样。

stdin 这一半不能依赖外部 `PYTHONUTF8` / `PYTHONIOENCODING`：那种兜底只在 `nativeEnginePlan` 派生的进程里成立，测试或诊断脚本直接调用入口时仍会踩坑。入口自钉三条流才算边界自洽。

### 2.3 协议帧格式

| 类型 | 函数 | 字段 |
| --- | --- | --- |
| `hello` | `emit_hello()` | `type`, `protocolVersion` (`1`), `engine` (`"fsoft-native"`) |
| `progress` | `emit_progress()` | `type`, `requestId`, `contractVersion` (`3`), `stage`, `percent`, `message`, `writtenCount`, `failedCount`, `totalCount`, `pagesWritten`, `detail` |
| `result` | `emit_result()` | `type`, `requestId`, `result`（`EngineResult` 或 `{"cancelled": true}`） |

## 3. 阶段映射与百分比计算（`stage_map.py`）

`stage_map.py` 无副作用、无 I/O，是进度口径的唯一事实来源。

- `ENGINE_STAGES`（9 项，与 `lib/engine/contract.js:26-40` 完全一致）：`env`、`graph`、`cluster`、`articles`、`proofread`、`validate`、`index`、`baseline`、`commit`。其中 FSoft 只覆盖前四段：`env` 由 doctor 动作承担，`index` / `baseline` / `commit` 及 `proofread` 由 Node 侧执行。
- `FSOFT_STAGE_NAMES` / `FSOFT_STAGE_WEIGHTS` 镜像 FSoft `ProgressTracker`：1 Dependency Analysis (0.40)、2 Module Clustering (0.20)、3 Documentation Generation (0.30)、4 HTML Generation (0.05)、5 Finalization (0.05)。
- `FSOFT_TO_ENGINE`：`1→graph`、`2→cluster`、`3→articles`、`4→validate`、`5→validate`。4/5 都落在 `validate`，因为 HTML 导出不做、finalization 属于收口；未知阶段经 `map_stage()` 归入 `DEFAULT_ENGINE_STAGE = "articles"`（旁路观测绝不因版本差异打断编译）。
- `percent_of(fsoft_stage, stage_progress)`：与 FSoft `get_overall_progress` 同构（已完成阶段权重之和 + 当前阶段权重 × 阶段内进度），乘 `FSOFT_PROGRESS_CEILING = 90` 并夹到 `[0, 100]`。独立实现使测试与日志回放无需持有 tracker 实例。
- `articles_percent(written, total)`：在 `percent_of(3, 0.0)` 与 `percent_of(3, 1.0)` 之间按 `written/total` 插值，并夹紧非法输入。因为 FSoft 阶段 3 的 `update_stage` 全被 `if self.verbose:` 门控，真实篇数是该长跑阶段唯一的进度事实。
- `is_incremental(description)`：识别 `INCREMENTAL_DESCRIPTION_MARKER = "incremental update"`。FSoft 的 `_run_incremental_update` 借用 `start_stage(2, "Incremental Update")` 的槽位跑整轮文章写作；照阶段号 2 映射会谎报成 `cluster` 并钉死在 36%，因此增量轮按 description 归到 `INCREMENTAL_ENGINE_STAGE = "articles"`。

```mermaid
flowchart LR
  S1["FSoft 阶段 1<br/>Dependency Analysis 0.40"] --> E1["graph"]
  S2["FSoft 阶段 2<br/>Module Clustering 0.20"] --> E2["cluster"]
  S3["FSoft 阶段 3<br/>Documentation Generation 0.30"] --> E3["articles"]
  S4["FSoft 阶段 4<br/>HTML Generation 0.05"] --> E4["validate"]
  S5["FSoft 阶段 5<br/>Finalization 0.05"] --> E4
  INC["description 含<br/>Incremental Update"] -->|"槽位 2 语义覆盖"| E3
  E1 --> CEIL["整体百分数上限 90%"]
  E2 --> CEIL
  E3 --> CEIL
  E4 --> CEIL
  CEIL --> NODE["Node 侧收尾 10%<br/>proofread / validate / index / baseline / commit"]
```

## 4. 主循环与请求分派

`main()` 的流程固定为：

1. `emit_hello()`；
2. `sys.stdin.readline()`，空行或仅空白 → `emit_result("", failure("engine-protocol", "没有收到请求行"))` 并返回 0；
3. `json.loads(raw)` 失败 → 回可机读的 `engine-protocol` failed 结果，仍返回 0；
4. `handle_request(msg)` 得到 `(request_id, result)`，`emit_result()` 后返回 0；
5. `__main__` 的外层 `try/except KeyboardInterrupt` 尽量补发一条 `_cancelled_result("")`，让 Node 拿到语义终态而非只有退出码。

`handle_request(msg)` 的要点：

- 非 dict 或缺 `requestId` → `engine-protocol` failed；`action` 不在 `ACTIONS = ("doctor", "generate", "update", "cancel")` → `engine-protocol` failed。
- **入参形状兼容**：契约与 `client.js` 按 `{requestId, action, ...payload}` **平铺**发送。`handle_request` 把除 `requestId`/`action`/`payload` 之外的顶层字段组成 `flat`，再以 `{**nested, **flat}` 合并（顶层优先）。此前只读 `msg["payload"]` 会导致 `docsDir` 丢失并写出 `_native-state/docs/_native-state/docs/...` 自嵌套、`commitId` 丢失而退化成用 HEAD 记账；假引擎按平铺读，因此这类不一致在假引擎测试中不可见。
- `doctor` → `action_doctor`；`cancel` 直接返回 `{"cancelled": True}`（控制面动作，不是 `EngineResult`；实际取消由 Node 侧 `lib/engine/process-tree.js` 杀进程树完成）。
- `generate` / `update`：若给了 `docsDir`，先 `_acquire_docs_dir_lock()` 获取排他锁，再在 `try/finally` 中执行 `action_generate(..., is_update=(action == "update"))`；若 `outcome` 为 `done`/`partial` 且给了 `commitId`，调用 `_align_artifact_commit()` 修正 `metadata.json` 的 `generation_info.commit_id`；最后释放锁。

## 5. doctor：环境可信性

`action_doctor()` 在烧任何模型 token 之前回答「解释器里到底有没有一套可信的引擎」，是 `manifest.doctor` 与 `runNativeJob` 阶段 1 门禁的运行时依据：

1. `_engine_version()`：先 `import codewiki` 读 `__version__`，再退回 `importlib.metadata.version("codewiki")`；
2. 无版本 → `failure("engine-missing", ...)`，`checks` 含 `import: false`、`python: true`；
3. `_pip_check(timeout=120)`：跑 `sys.executable -m pip check`（UTF-8 解码，输出摘要截断到 2000 字符），探测异常如实上报而不吞掉；
4. 不闭合 → `failure("engine-deps", check_out, "env", request_id)`，`engine.deps` 一并标 `ok: false`；
5. 全部通过 → `outcome: "done"`、`stage: "env"`，`checks` 与 `engine.deps` 均 `ok: true`。

这一步与 `tools/fsoft-engine/setup-env.sh` 的验收链对应：该脚本按 `locked-requirements.txt` 以 `--no-deps -c constraints.txt` 落盘冻结快照（避免正常解析必然的 `ResolutionImpossible`），editable 安装 `codewiki` 本体，再 `pip check`、预下载 `tree_sitter_language_pack` grammar、import 冒烟。详见 [构建、打包与配置](build-packaging-and-configuration.md)。

## 6. 模型通道配置与熔断接入

`_model_config()` 从进程环境变量读取通道配置，`ENV_BASE_URL = "CODEWIKI_BASE_URL"`、`ENV_API_KEY = "CODEWIKI_API_KEY"`、`ENV_MAIN_MODEL = "CODEWIKI_MAIN_MODEL"`、`ENV_CLUSTER_MODEL = "CODEWIKI_CLUSTER_MODEL"`；缺任一项返回 `(None, 原因)`，错误文案只提「环境变量」不打印值，避免凭证落进 job 日志。返回 dict 中 `fallback_model` 显式等于 `main_model`、`provider = "openai-compatible"`、`cluster_model` 缺省回落到 `main_model`。

**为什么不用 `ConfigManager`**：它会读 `~/.codewiki/config.json` 或系统 keyring；迁移后密钥只存在于进程环境变量由 Node 侧 loopback 桥注入，不允许落盘。因此直接构造 config dict 交给 adapter。

`action_generate` 在创建 `CLIDocumentationGenerator` **之前**调用 `channel_breaker.install(payload["emptyStreakLimit"])`：backend 的 `create_fallback_models` 在 `PydanticAIBackend.__init__` 中就被调用，晚于此处的 patch 对已建模型对象无效。`payload["emptyStreakLimit"]` 用下标取值，缺了就当场 `KeyError`，保证桥与引擎阈值同源同值。熔断触发时抛出的 `ChannelBreakerTripped` 是 `BaseException` 子类，可穿过 FSoft 内部把异常吞成 no-op 的 `except Exception`，并由入口的 `except ChannelBreakerTripped` 显式收口，经 `_salvage()` 以 `engine-model` / `model-channel-tripped` 交付。详见 [模型通道与熔断](python-engine-runtime-and-analyzers-model-channel-breaker.md) 与 [LLM 与 OpenAI 桥接](llm-and-openai-bridges.md)。

## 7. 进度桥接、细节探针与心跳

`bridge_progress(adapter, request_id, on_stage=None, docs_dir=None)` 用**方法替换**而非继承的方式接管 `adapter.progress_tracker` 的 `start_stage` / `update_stage` / `complete_stage`（FSoft 在 `__init__` 内直接构造 `ProgressTracker(total_stages=5)`，无注入点）。它先保存原方法并旁路调用，保证不改变 FSoft 行为。

```mermaid
flowchart TB
  subgraph Inputs["观测输入"]
    TR["ProgressTracker<br/>start / update / complete"]
    LOG["logging.getLogger<br/>codewiki.src.be"]
    FS["docsDir 文件系统<br/>_doc_fingerprints"]
    HB["_heartbeat 线程<br/>每 10s"]
  end

  TR --> BP["bridge_progress 闭包"]
  LOG --> TAP["_DetailHandler<br/>只读旁路解析"]
  TAP --> DETAIL["_DETAIL 字典<br/>module / phase / parsed / leaf_* / cluster_done"]
  DETAIL --> BP
  FS --> WN["written_now<br/>指纹表差分与 2s 节流"]
  WN --> BP
  BP --> FP["frame_percent<br/>阶段 1 解析计数<br/>阶段 2 聚类饱和曲线<br/>阶段 3 / 增量 articles_percent"]
  FP --> EM["emit_progress"]
  HB -->|"重发当前阶段与真实篇数"| EM
  EM -->|"_REAL_STDOUT + _EMIT_LOCK"| NODE["Node client.js 协议读取器"]
```

### 7.1 writtenCount 的事实来源

`_doc_fingerprints(docs_dir)` 返回 `{相对路径: (size, mtime_ns)}`，递归 `*.md` 并排除点开头目录与 `temp/` 首段。`written_now(force=False)` 比对进场 `baseline` 指纹表与当前指纹表，统计新增、改写与删除的篇数（被删文章也算本轮动过账），并按 `_WRITTEN_RECOUNT_SEC = 2.0` 节流；阶段切换与阶段完成传 `force=True` 必算，因为它们是 Node 侧「超时但有进度 → partial」判定的关键帧。

只比篇数净差会把「增量轮原地重写 20 篇」记成零进展；只看绝对篇数又会把「水合了上一轮文章但一篇没写」记成几十篇。指纹差分同时解决两者。`expected_total(written)` 取 `baseline` 中 `.md` 数与 `_module_tree_pages()`（递归 `module_tree.json` 节点数 + 1 篇总览）的较大者，避免全量首轮第一篇落盘就把百分比推满。

### 7.2 分阶段百分比修复

- **阶段 1（graph）**：`update_stage` 全在 `if self.verbose:` 里，`stage_progress` 恒为 0；`frame_percent` 改用 `_DETAIL["parsed"] / _DETAIL["parsed_total"]`（来自 `[12/36]` 逐文件日志），完成帧（`stage_progress >= 1.0`）仍走 `percent_of` 以免最后一条 0.9 日志让百分比倒退。
- **阶段 2（cluster）**：同样被 verbose 门控；按已完成的聚类 LLM 调用数 `_DETAIL["cluster_done"]` 走单调饱和曲线 `p = 0.06 if done_calls <= 0 else min(0.95, 1.0 - 0.78 ** done_calls)`，再经 `percent_of(2, p)`。
- **阶段 3 / 增量轮**：优先用 `_DETAIL["leaf_active"]` 时的 `articles_percent(leaf_done, leaf_total)`（增量并行按批合并，整批叶子跑完前 `written_now` 一直为 0），否则 `articles_percent(written, expected_total(written))`。

### 7.3 `_DetailHandler` 细节探针与生命周期

FSoft 以 `verbose=False` 运行时把 `codewiki.src.be` logger 压到 WARNING，逐模块日志全被吞掉。`_DetailHandler` 是只读旁路 handler，从 `_DETAIL_PATTERNS` 中的 ASCII 正则抽取当前模块/子树名与计数（`DSH leaf progress` / `DSH leaf finished` / `Updating leaf ... (mode=` / `[N/M]` / `Parsing N source files` / `Processing leaf|parent module` / `Generating repository overview` / 聚类与 super-group 消息），任何异常都被吞掉，观测失败绝不能弄崩编译。

`attach_detail_tap()` 把 `codewiki.src.be` 降到 INFO 的同时把已有 handler 提到 WARNING，使 INFO 只走自家的只读 handler，避免噪音灌进 stderr 被 `client.js` 收走。`release_detail_tap()` 还原所有 level 并 `_reset_detail()`。探针存活期严格等于一次 `adapter.generate()`：在 `generate_with_heartbeat()` 的 `finally` 中摘除。

`detail_suffix()` 按阶段给出不同措辞（「已完成 x/y 个模块，正在写 Z」「已解析 x/y 个源文件」「正在聚类 Z」「正在做子系统归并」「正在生成仓库总览」），模块名超过 `_DETAIL_MAX_LEN = 80` 截断；`detail` 字段与拼进 `message` 的文本分别供面板展示与日志去重使用。

### 7.4 心跳

`_HEARTBEAT_SEC = 10.0`（显著小于 `lib/engine/client.js` 的默认 `silenceMs` 10 分钟），由 `codewiki-heartbeat` daemon 线程每 10s 重发**当前**阶段与**当前**真实篇数，不推进 percent、不谎报进展。它挂在 `adapter.generate` 上而非调用方，保证 `stop` 一定在 `try/finally` 里执行、任务结束不留泄漏；`stage == 0` 时跳过（映射表只按 1..5 映射）。若 adapter 没有 `generate` 方法（只验阶段映射的探针），只装进度桥不装心跳。

这一层直接解决「阶段 3 零进度帧 → Node 静默超时判僵死 → 调度闸门 `parallelLimit = 1` 被长期占死」的真机事故，让 Node 能区分「慢」（心跳在、篇数偶尔涨）与「僵死」（心跳在、篇数长期不涨）；10s 频率配合 `index.js` 的 `nativeLogSig` 按「阶段|百分比|篇数」去重，不会制造日志噪音。

## 8. `action_generate` 执行链与终态裁决

### 8.1 Config 组装

入口不判断改了什么、该写哪些文章，只准备 config → 跑 adapter → 把异常翻成契约终态：

| 配置项 | 来源 / 说明 |
| --- | --- |
| `repoPath` / `docsDir` | `payload` 平铺传入，分别默认 `os.getcwd()`、`repo_path / ".codewiki"`；`repo_path` 非目录 → `engine-missing` |
| `update` | `bool(is_update)` |
| `max_tokens` / `max_token_per_module` / `max_token_per_leaf_module` / `max_depth` | `32768` / `36369` / `16000` / `2` |
| `request_limit` | `payload.requestLimit` 夹到 `[1, 1000]`，缺失或非法取 `300`（上游默认 100 会让 `doc_guard.run_until_doc_written` 的提醒重试撞上限，把整轮从 done 掉成 partial） |
| `agent_retries` / `use_gitignore` / `prompt_caching` | `1` / `True` / `True` |
| `agent_instructions.exclude_patterns` | `source_exclude_patterns(repo_path)`，排掉 wiki 产物、vendor 与孤立 gitlink，避免引擎把自家账本当源码导致每轮假增量；定义见 [源码分析面与搜索](python-engine-runtime-and-analyzers-source-surface-and-search.md) |
| `agent_instructions.language` | `payload.language` 非空才写入，上游从 `agent_instructions.language` 读取并归一；必须在组装 config 前取出，否则 `UnboundLocalError` |
| `update_options` | 增量轮由调用方显式给出（如 `rung: "3"`），缺省保持 FSoft 默认 |
| `commit_id` | `payload.commitId` 或 `_git_commit(repo_path)`，最终写入 `metadata.json` 的 `generation_info.commit_id` 作为下一轮 `old_commit`；组件级增量比的是依赖图，此参数只负责记账 |
| `techdocs_dir` | `payload.techdocsDir` 指向仓库外临时位置，避免上游直接往仓库写站点绕过写集封闭与回滚 |

### 8.2 适配器安装与调用

在 `try` 块中依次：导入 `CLIDocumentationGenerator` → `install_channel_breaker(payload["emptyStreakLimit"])` → 若 `is_update` 则 `install_incremental_adapters(resume=True, repo_path=...)`（增量串行叶子、跨任务断点复用；全量轮绝不读旧断点，见 [增量检查点与产物归属](python-engine-runtime-and-analyzers-incremental-checkpoint.md)）→ 构造 adapter → `bridge_progress(..., on_stage=lambda s: reached.__setitem__("stage", s), docs_dir=docs_dir)` → `job = adapter.generate()`。

> 注：graph 段重计算修复已落入仓库内 vendor 的 FSoft 源码（`vendor/fsoft-codewiki/FORK.md`），editable 安装直接使用；此前运行期 `graph_runtime.install()` 补丁层已退役，避免两层缓存叠加。

### 8.3 异常分类与抢救

```mermaid
flowchart TB
  G["adapter.generate()"] --> OK["正常返回"]
  G --> CB["ChannelBreakerTripped<br/>BaseException"]
  G --> SE["SystemExit"]
  G --> EX["Exception"]

  CB --> S1["_salvage<br/>engine-model / model-channel-tripped<br/>usage=_usage_of_ledger(adapter)<br/>updateOutcome=_update_outcome_of(adapter)"]
  SE -->|"code == 0"| S2["_done_result<br/>无变更正常终态"]
  SE -->|"code != 0"| F1["failure engine-crashed"]
  EX --> CL["_classify_exception 按异常类型分类"]

  CL -->|"IncompleteGenerationError /<br/>IncompleteDocumentationError"| P1["partial + article-missing blockers"]
  CL -->|"RuntimeError<br/>Documentation failed for modules:"| P2["partial + 点名失败模块"]
  CL -->|"APIError 子类 / ConfigurationError"| S3["_salvage engine-model"]
  CL -->|"RepositoryError"| F2["failure engine-missing stage=graph"]
  CL -->|"KeyboardInterrupt"| CAN["_cancelled_result"]
  CL -->|"其他"| S4["_salvage engine-crashed + traceback 尾部"]

  OK --> V["validate_generated_docs<br/>_failed_calls_of + _counts_of + _update_outcome_of"]
  V --> D["_done_result + _usage_of(job)"]
  D -->|"存在 blockers"| P3["outcome=partial<br/>failedCount=len(missing)+len(failed)"]
  V -->|"无 blockers"| DONE["outcome=done"]

  S1 & S3 & S4 & P1 & P2 & P3 --> PART["partial 交付<br/>已写页面照常保留"]
  PART --> SAL["written <= 0 时<br/>_salvage 降级为 failure"]
```

`_salvage()` 的核心取舍：原生编译动辄几十上百分钟，失败点通常在阶段 3 中途；整轮判 failed 会让 `native-run.js` 直接 settle 短路，不做原始树留档与受管状态采集，下一轮又退回全量并重撞同一堵墙。因此只要 `_count_docs() > 0` 就降 `partial` 交付并给出 blocker 说明中断阶段与原因；一篇未写仍判 `failed`，不用空产物冒充部分完成。

`_classify_exception()` 按异常**类型**而非消息文本分类（文本随版本变，类型相对稳定）。`IncompleteGenerationError` / `IncompleteDocumentationError` 与 `RuntimeError("Documentation failed for modules: ...")` 都保留已写页面并点名缺失模块；`APIError` 子类走 `_salvage(engine-model)`，`RepositoryError` 直接 `engine-missing`。

结果构造由几个专用函数分担，保证「每条出口都带真实事实」：

- `_done_result()`：`contractVersion=3`、`outcome="done"`、`stage=reached["stage"]`（实测最后到达阶段，非写死常量）、`writtenCount`、`keptCount`/`removedCount`/`unmappedCount`、`updateOutcome`、`usage`、`engine`（版本/commit/python）、`artifacts`（`docsDir`、`rawTreeDir`、`updateRecord`、`stateFiles`）；
- `_usage_of(job)` 读 `job.statistics.usage_totals`；熔断出口因 `BaseException` 走不到 `_finish_usage`，改由 `_usage_of_ledger(adapter)` 读 `adapter._usage_ledger.summary()["totals"]`（账本未挂时为全 0，绝不二次抛错撕掉协议流）；
- `_counts_of(adapter)` 从 `_last_update_record` 取 `verdicts` 中 `no-op` 页数作 `keptCount`、`pages_removed` 去重数作 `removedCount`、`repair.orphans` 长度作 `unmappedCount`；
- `_update_outcome_of(adapter)` 取 `incremental` / `no_change` / `full_fallback` / `detector_failure`，拿不到返回 `None`（表示「引擎没说」而非「没增量」），上层据此决定基线能否推进；
- `_failed_calls_of` / `_failed_blockers`：把 `UpdateRecord.calls` 中 `leaf_agent` 与 `missing_pages` 的 `error` 翻成 `article-failed` blockers，戳破上游把异常吞成 `no-op` 导致「假 done」的情况；
- `_state_files(docs_dir)`：只列磁盘上真实存在的顶层 `*.json`、`temp/reference_index.json`、`temp/artifact_index.json`、`temp/dependency_graphs/*`，供上层交叉校验受管状态采集，白名单猜错会记成「已持久化」而让下一轮拿空图跑；
- `_align_artifact_commit()`：上游异常/覆盖分支可能沿用旧 `metadata.commit_id`，在 `done`/`partial` 且有 `commitId` 时改写成实际输入 commit；失败只记 warning，由质量门裁决。

终态语义与校验见 [引擎结果契约与质量门](engine-result-contract-and-quality-gate.md)，落地与基线推进见 [原生输出应用与清理](native-output-application-and-cleanup.md)。

## 9. docsDir 排他锁与残留进程接管

同一 `docsDir` 同一时刻只允许一个引擎进程写入。`_acquire_docs_dir_lock(docs_dir, timeout_s=20.0, poll_s=0.2)` 的锁路径为 `<docsDir 父目录>/<docsDir 名>.engine.lock`，.pid 伴随文件记录持有者 PID：

- 锁文件**常驻不删除**，否则释放后 `unlink` 与等待方 `open → lock` 之间存在「两个进程各持不同 inode 的同名牌锁」窗口；
- POSIX 用 `fcntl.flock(LOCK_EX | LOCK_NB)`，Windows 用 `msvcrt.locking` 在偏移 `MSVC_LOCK_OFFSET = 4096` 处锁 1 字节；
- 拿不到锁时读 `.pid`，`_pid_alive()`（Windows 用 `OpenProcess` + `GetExitCodeProcess == STILL_ACTIVE`，POSIX 用 `os.kill(pid, 0)`）确认存活，再由 `_command_line_of()` 检查命令行是否含 `entry.py` 且不在 `_ancestor_pids()`（Windows 用 `wmic`，POSIX 沿 `/proc/<pid>/stat` 向上 16 层）中；仅确认是本插件旧引擎进程才 `_kill_pid_tree()`（Windows `taskkill /PID /T /F`，POSIX `os.killpg(..., 9)`，失败退回 `os.kill`）并接管，防 PID 复用误杀无关进程；
- 拿锁失败返回 `failure("engine-timeout", ..., "env")`，`finally` 中 `_release_docs_dir_lock()` 释放。

## 10. 与其他模块的协作数据流

```mermaid
sequenceDiagram
  participant NR as native-run.js
  participant CL as client.js
  participant BR as llm-bridge.js
  participant EP as entry.py
  participant FS as FSoft adapter

  NR->>BR: startLlmBridge 启动 loopback
  BR-->>NR: url, placeholderKey, setStage, stats
  NR->>CL: runEngine action=generate/update + 平铺 payload
  CL->>EP: stdin 一行 JSON + EOF
  Note over EP: UTF-8 钉死与 _ProtocolOnly 在 import codewiki 前就位
  EP-->>CL: hello
  EP->>EP: _acquire_docs_dir_lock + _model_config + config 组装
  EP->>FS: install_channel_breaker / install_incremental_adapters
  EP->>FS: CLIDocumentationGenerator(...).generate()
  FS->>EP: start_stage / update_stage / complete_stage
  Note over EP: bridge_progress 统计 writtenCount<br/>_DetailHandler 抽模块名<br/>心跳线程每 10s 补帧
  EP-->>CL: progress 行
  CL-->>NR: onProgress 同步 bridge.setStage
  FS->>BR: OpenAI 兼容请求（环境变量注入占位 key）
  BR-->>FS: 转发宿主 llm.stream
  FS-->>EP: job 与 _last_update_record
  EP->>EP: validate_generated_docs / 分类异常 / _salvage
  EP-->>CL: result 行（EngineResult）
  CL-->>NR: 终态 + protocolViolations + stderrTail
  NR->>NR: gate → apply → 裁决链
  NR->>BR: bridge.stats 与 bridge.close
```

## 11. 故障防护清单

| 事故形态 | 根因 | 入口侧防护 |
| --- | --- | --- |
| FSoft 打印污染协议流 | `click` 缓存 text stdout 包装器 | 导入前替换 `sys.stdout` 为 `_ProtocolOnly`，仅 `emit` 走 `_REAL_STDOUT` |
| 中文路径请求被误解码 | Windows stdin/stdout 按 cp936 | 三条流钉 UTF-8，stdin 保持 strict |
| git 子进程 text 模式解码崩溃 | FSoft 内部 `subprocess.run(text=True)` 按 locale | `_popen_init_utf8` 给未指定编码的 text 调用补 UTF-8 |
| 凭证落盘或进日志 | `ConfigManager` 读配置库/keyring | 只从进程环境变量读 `_model_config`，错误文案不含值 |
| 进度帧 0% 长时间不动 / 静默判僵死 | FSoft verbose=False 门控 `update_stage` | 分阶段百分比修复 + `_DetailHandler` + 10s 心跳 + `writtenCount` |
| 超时后被误判 failed | 进度帧未带 `writtenCount` | 指纹差分每帧上报真实改动篇数，阶段切换/完成强制重算 |
| 增量轮原地重写被记成零进展 | 只比篇数净差 | `(size, mtime_ns)` 指纹表差分，计入新增/改写/删除 |
| 面板停在「聚类模块 36%」 | 增量轮借用 `start_stage(2)` 槽位 | `is_incremental(description)` 按语义覆盖为 `articles` |
| 模型空产出烧完整轮预算 | 同源 fallback 与 per-run 重试 | `install_channel_breaker` + `ChannelBreakerTripped` 整轮中止 |
| 崩溃后下一轮又退回全量重跑 | failed 直接 settle 不采集状态 | `_salvage()` 在有产物时降 partial 交付并补真实 usage |
| 同一 docsDir 并发写 / 残留进程占锁 | 无排他或误杀复用 PID | 常驻锁文件 + PID 存活与 `entry.py` 命令行双重验证后接管 |
| `docsDir` / `commitId` 丢失 | 只读嵌套 `payload` | 顶层平铺优先的合并策略 |
| 同一进程报两个契约版本 | 5 处字面量 `1` 散落 | 集中于 `CONTRACT_VERSION = 3` |

## 12. 上层入口与延伸阅读

- 进程启动计划、结果宽限、静默与超时裁决：[引擎执行客户端](engine-execution-client.md)、[原生进程执行](native-process-execution.md)。
- 环境 doctor、锁定清单与受管状态：[工作区清单与文档状态](workspace-manifest-and-documentation-state.md)。
- 构建环境快照与 grammar 预下载：[构建、打包与配置](build-packaging-and-configuration.md)（涉及 `tools/fsoft-engine/setup-env.sh`、`package.json`）。
- 本模块其余部分：[Python 引擎运行时与分析器](python-engine-runtime-and-analyzers.md)、[原生工作区分析、搜索与验证工具链](native-workspace-analysis-search-and-validation-toolchain.md)。
