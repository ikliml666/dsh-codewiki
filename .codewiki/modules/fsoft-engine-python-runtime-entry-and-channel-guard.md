---
title: FSoft Python 引擎入口与模型通道熔断
type: module
source_files:
  - lib/engine/python/channel_breaker.py
  - lib/engine/python/entry.py
  - lib/engine/python/stage_map.py
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Production_and_FSoft_Engine_Runtime/FSoft_Engine_Python_Runtime/FSoft_Engine_Python_Runtime_entry_and_channel_guard.md
---
# FSoft Python 引擎入口与模型通道熔断

本模块是 Node 侧宿主与上游 FSoft（`codewiki`）原生引擎之间的**协议边界与通道护栏**。它不承担依赖图、聚类、文章写作或增量 diff 等算法职责（这些全部由 FSoft 的 `CLIDocumentationGenerator` 完成），而是负责四件事：

1. 把 stdin 上的一行 JSON 请求分发为 `doctor` / `generate` / `update` / `cancel` 四种动作，并把成功/失败/取消翻译成与 `lib/engine/contract.js` 一致的 `EngineResult`；
2. 用 `_ProtocolOnly` 从导入 `codewiki` **之前**接管 `sys.stdout`，保证 FSoft 大量 `print` / `click.secho` 输出只进 stderr，不污染 JSON-lines 协议流；
3. 把 FSoft 的五段 `ProgressTracker` 进度映射为引擎八段契约，并补齐心跳、逐模块细节、真实已写篇数；
4. 在模型调用的公共出口安装进程级空产出熔断器 `ChannelBreaker`，把「上游 200 但无正文、无工具调用」与 429 限流升级为整轮终止信号，阻止跨叶子的额度黑洞。

本模块属于 [FSoft_Engine_Python_Runtime](fsoft-engine-python-runtime.md) 的入口与护栏部分；增量适配见 [FSoft_Engine_Python_Runtime_incremental_adapters](fsoft-engine-python-runtime-incremental-adapters.md)，源码分析面见 [FSoft_Engine_Python_Runtime_source_analysis](fsoft-engine-python-runtime-source-analysis.md)。Node 侧的对应契约、桥与编排分别见 [Engine_Entrypoint,_Result_Contract,_and_Output](engine-entrypoint-result-contract-and-output.md)、[LLM_and_OpenAI_Bridge](llm-and-openai-bridge.md) 与 [Native_Runtime_Lifecycle_and_Snapshot_State_orchestration](native-runtime-lifecycle-and-snapshot-state-orchestration.md)。

---

## 1. 组件总览与职责边界

| 文件 | 核心组件 | 职责 |
| --- | --- | --- |
| `lib\engine\python\entry.py` | `_ProtocolOnly` | `sys.stdout` 替身：普通 `write` / `flush` 改道 stderr，仅协议写出走保存的 `_REAL_STDOUT`；`fileno()` 返回 stderr 句柄、`isatty()` 恒 False、`encoding` 为 `utf-8` |
| `lib\engine\python\entry.py` | `_popen_init_utf8` | 给 `subprocess.Popen.__init__` 打默认编码补丁：未显式指定 `encoding`/`errors` 的 text 模式子进程一律使用 UTF-8 + replace，避免 Windows locale 下 FSoft 内部 `text=True` 读 git 输出失败 |
| `lib\engine\python\entry.py` | `main` / `handle_request` | 协议入口：`emit_hello()`、读一行 stdin、JSON 解析、平铺/嵌套 payload 归一、动作分发、`emit_result`；任何路径都返回进程退出码 0，语义以 `result` 行为准 |
| `lib\engine\python\entry.py` | `bridge_progress` | 替换 `adapter.progress_tracker` 的三个阶段方法并包装 `adapter.generate`，实现进度翻译、写盘指纹清点、细节探针与心跳线程 |
| `lib\engine\python\entry.py` | `action_doctor` / `action_generate` | 环境可信性探测（`codewiki` 导入 + `pip check`）与生成/增量更新编排（组装 config、安装熔断器与增量适配、构造 adapter、异常收口） |
| `lib\engine\python\entry.py` | `_done_result` / `failure` / `_salvage` / `_classify_exception` | 契约终态构造与异常分类；`_salvage` 在已有文章时把崩溃/熔断降级为 `partial` 交付，并补真实用量、增量结局与 `stateFiles` |
| `lib\engine\python\channel_breaker.py` | `ChannelBreaker` | 进程级空产出压力计数（空产出 +1、有产出 -1、下限 0，达阈值置 `tripped` 并抛 `ChannelBreakerTripped`），线程锁保证并发原子性 |
| `lib\engine\python\channel_breaker.py` | `ChannelBreakerTripped` / `install` / `_produced` / `_is_rate_limit_error` / `_disable_openai_sdk_retries` | 熔断信号、补丁安装、产出判定、429 限流判别、关闭 openai SDK 自带重试 |
| `lib\engine\python\stage_map.py` | `articles_percent` / `map_stage` / `percent_of` / `is_incremental` | 纯函数阶段/百分比映射：`ENGINE_STAGES`（9 个枚举）、FSoft 五段权重与 `FSOFT_PROGRESS_CEILING = 90` |

### 关键常量

| 常量 | 值 | 含义 |
| --- | --- | --- |
| `PROTOCOL_VERSION` | `1` | `hello` 帧协议版本 |
| `CONTRACT_VERSION` | `3` | 必须与 `lib/engine/contract.js` 的 `ENGINE_CONTRACT_VERSION` 同步，五处共用单一常量 |
| `ACTIONS` | `doctor`, `generate`, `update`, `cancel` | 已登记动作，其余回 `engine-protocol` |
| `ENV_BASE_URL` / `ENV_API_KEY` / `ENV_MAIN_MODEL` / `ENV_CLUSTER_MODEL` | `CODEWIKI_*` | 模型通道只从进程环境变量读取，**绝不读 `ConfigManager` / `~/.codewiki/config.json` / keyring** |
| `_WRITTEN_RECOUNT_SEC` | `2.0` | `writtenCount` 指纹清点节流；阶段切换与完成帧 `force=True` 必算 |
| `_HEARTBEAT_SEC` | `10.0` | 心跳补帧间隔，显著小于 `client.js` 的 `silenceMs`（默认 10 分钟） |
| `BRIDGE_TRIP_CODE` | `empty_response_breaker` | 桥侧熔断在 HTTP 400 响应中回的 `error.code` |
| `_QUOTA_CODES` / `_RATE_LIMIT_CODES` | `ACCOUNT_QUOTA`,`QUOTA` / `RATE_LIMIT`,`429` | 区分「真 429 限流（判停本轮，上层重提接力）」与「额度耗尽（不重提）」 |
| `_PRODUCING_KINDS` | `text`, `tool-call`, `builtin-tool-call` | 跨 pydantic-ai 版本稳定的 `part_kind` 字符串协议字段；空字符串 `text` 不算产出 |

---

## 2. 系统架构与依赖关系

```mermaid
flowchart TB
  subgraph Node["Node 侧宿主（JS Runtime）"]
    NR["native-run.js<br/>runNativeJob 裁决链"]
    BR["llm-bridge.js<br/>startLlmBridge 回环桥"]
    CL["client.js<br/>runEngine 进程管理"]
    CT["contract.js<br/>ENGINE_STAGES / validateEngineResult"]
  end
  subgraph Entry["Python 薄入口（entry.py）"]
    GUARD["导入 codewiki 前装好<br/>_ProtocolOnly + UTF-8 + _popen_init_utf8"]
    MAIN["main / handle_request<br/>JSON-lines 协议分发"]
    DOC["action_doctor"]
    GEN["action_generate<br/>config 组装 / 异常收口"]
    BP["bridge_progress<br/>进度 / 心跳 / 细节探针"]
    SM["stage_map.py<br/>五段映射为八段契约"]
    RES["_done_result / failure / _salvage / _classify_exception"]
  end
  subgraph Guard["模型通道护栏（channel_breaker.py）"]
    INS["install: GuardedModel + guarded_call_llm"]
    BK["ChannelBreaker<br/>进程级衰减计数 + 锁"]
    EXC["ChannelBreakerTripped(BaseException)"]
  end
  subgraph FSoft["上游 FSoft（vendor 锁版本，不改源码）"]
    AD["CLIDocumentationGenerator.generate"]
    PT["ProgressTracker 五段"]
    MF["create_fallback_models / call_llm"]
    US["UsageModel 逐请求记账"]
  end

  NR -->|"spawn + 一行 JSON 请求"| CL
  NR -->|"同一 emptyStreakLimit"| BR
  BR -->|"127.0.0.1 /v1/chat/completions<br/>占位 key / 400 熔断"| MF
  CL -->|"stdin 请求行"| MAIN
  MAIN --> GUARD
  MAIN --> DOC
  MAIN --> GEN
  GEN -->|"建 adapter 之前"| INS
  INS -->|"遍历 sys.modules 打补丁"| MF
  INS --> US
  INS --> BK
  BK --> EXC
  GEN --> AD
  AD --> PT
  AD --> MF
  MF -->|"模型响应"| BK
  PT --> BP
  BP --> SM
  BP -->|"emit_progress 写 _REAL_STDOUT"| CL
  EXC -->|"穿过 except Exception"| GEN
  GEN --> RES
  RES -->|"emit_result 写 _REAL_STDOUT"| CL
  CL --> CT
  CL -->|"EngineResult"| NR
```

### 与相邻模块的分工

- **Node 侧入口与契约**（[Engine_Entrypoint,_Result_Contract,_and_Output](engine-entrypoint-result-contract-and-output.md)）：`client.js` 负责派生子进程、写请求行、解析 `hello`/`progress`/`result` 帧、静默检测与结果宽限；`contract.js` 校验 `contractVersion`、`outcome`、字段非负与 blocker 枚举。本模块是它在 Python 侧的镜像实现。
- **Node 侧模型桥**（[LLM_and_OpenAI_Bridge](llm-and-openai-bridge.md)）：桥用同样的「衰减计数」语义在 HTTP 层先熔断，以 HTTP 400 + `empty_response_breaker` 通知引擎；本模块的 `channel_breaker.py` 在进程内独立计数并收口，两边由 `native-run.js` 下发**同一个** `emptyStreakLimit`。
- **Node 侧编排**（[Native_Runtime_Lifecycle_and_Snapshot_State_orchestration](native-runtime-lifecycle-and-snapshot-state-orchestration.md)）：`runNativeJob` 负责环境锁、增量决议、水合、质量门与落地器；并通过 `bridge.setStage(p.stage)` 把本模块上报的阶段同步给桥以选择 `reasoningEffort` 档位。
- **增量适配**（[FSoft_Engine_Python_Runtime_incremental_adapters](fsoft-engine-python-runtime-incremental-adapters.md)）：`action_generate` 在 `is_update=True` 时调用 `fsoft_runtime.install_incremental_adapters(resume=...)`，其日志（`DSH leaf progress` / `DSH leaf finished`）被本模块的 `_DETAIL_PATTERNS` 识别为进度细节。
- **源码分析面**（[FSoft_Engine_Python_Runtime_source_analysis](fsoft-engine-python-runtime-source-analysis.md)）：`entry.py` 从 `source_surface.py` re-export `source_exclude_patterns` 等排除规则并写入 `config["agent_instructions"]["exclude_patterns"]`；把规则定义在独立文件是因为 `entry.py` 顶层即劫持 stdout，任何 `from entry import ...` 的探针都会吞掉自己的输出。
- **环境构建**（[Build,_Packaging,_and_Configuration](build-packaging-and-configuration.md)）：`tools/fsoft-engine/setup-env.sh` 按冻结快照 `--no-deps` 安装依赖、`pip check` 闭合验证、预下载 tree-sitter grammar 并做 import 冒烟；`doctor` 动作正是对这套环境的运行时复验。

---

## 3. 协议流与 stdout 守卫

### 3.1 为什么必须在导入 `codewiki` 之前接管 stdout

FSoft 内部大量使用 `print` / `click.secho` / `print_banner` 向 stdout 写人类文案，而 click 8.5 的 `_default_text_stdout` 会**缓存** text stdout 包装器。因此「事后替换 `sys.stdout`」拦不住已缓存的引用。本模块在模块顶层（任何 `codewiki` 导入之前）完成三层守卫：

1. **编码钉死 UTF-8**：`_REAL_STDOUT` 与 `sys.stderr` 用 `reconfigure(encoding="utf-8", errors="replace")`，`sys.stdin` 用默认的 strict（非法字节当场报错，不静默替换成乱码路径）。这样中文错误信息、中文仓库路径（Windows cp936 下曾变成「涓?鏂? 绌烘牸」）都能正确穿越管道。
2. **`_popen_init_utf8`**：FSoft 内部 `subprocess.run(..., text=True)` 在 Windows 上按 locale（gbk）解码 `git rev-parse --show-toplevel` 的 UTF-8 输出会抛 `UnicodeDecodeError`，导致 `Path(None.strip())` 崩溃。补丁只对 `text=True`/`universal_newlines=True` 且未显式给 `encoding`/`errors` 的调用默认补 `encoding="utf-8", errors="replace"`，二进制调用保持原样。
3. **`_ProtocolOnly`**：`write` 与 `flush` 一律改道 `sys.stderr`（进度条的半行 flush 也不会挤进协议流），`fileno()` 返回 stderr 句柄避免库判断终端时抛错。协议行只能通过 `emit()` 拿到保存的 `_REAL_STDOUT` 写出，并用 `_EMIT_LOCK` 串行化整行写入 + flush（心跳线程与主线程并发，GIL 不保证文本缓冲流的一次 write 不拆分）。

### 3.2 协议帧与退出码语义

| 帧 | 字段 | 说明 |
| --- | --- | --- |
| `hello` | `type`, `protocolVersion=1`, `engine="fsoft-native"` | `main()` 第一时间发出 |
| `progress` | `type`, `requestId`, `contractVersion=3`, `stage`, `percent`, `message`, `writtenCount`, `failedCount`, `totalCount`, `pagesWritten`, `detail` | 由 `emit_progress` 发出；`stage` 必须属于 `ENGINE_STAGES`，否则 `native-run.js` 的 `onProgress` 会当场抛错 |
| `result` | `type`, `requestId`, `result: EngineResult` | 唯一语义终态；`cancel` 动作回 `{"cancelled": true}` 而非 `EngineResult` |

进程退出码只表达进程层结果（正常路径恒为 0，即使回 `failed` result；协议破坏也用 0 + failed result 表达，让 Node 侧拿到结构化原因而非一句 `exit 1`）。`__main__` 捕获 `KeyboardInterrupt` 时仍尽量补发一条 `cancelled` result 后 `sys.exit(0)`。

### 3.3 主循环交互

```mermaid
sequenceDiagram
  participant Node as client.js
  participant Main as entry.py main
  participant Handle as handle_request
  participant Gen as action_generate
  participant Breaker as channel_breaker.install
  participant Adapter as FSoft adapter

  Main->>Main: emit_hello() / 三条流钉成 UTF-8 / 装 _ProtocolOnly
  Node->>Main: stdin 一行 JSON（requestId, action, 平铺 payload）
  Main->>Main: json.loads(raw)，非法 JSON 回 engine-protocol failed
  Main->>Handle: handle_request(msg)
  Handle->>Handle: 合并 nested payload 与 flat 字段（顶层优先）
  alt action = doctor
    Handle->>Handle: action_doctor: _engine_version + _pip_check
  else action = cancel
    Handle-->>Main: {"cancelled": true}
  else action = generate / update
    Handle->>Gen: action_generate(is_update)
    Gen->>Breaker: install(payload["emptyStreakLimit"])
    Breaker->>Breaker: 关闭 SDK 重试 + 遍历 sys.modules 替换工厂与 call_llm
    opt is_update
      Gen->>Gen: install_incremental_adapters(resume)
    end
    Gen->>Adapter: CLIDocumentationGenerator(...).generate()
    Adapter-->>Main: 阶段事件 -> bridge_progress -> emit_progress
    Main-->>Node: progress JSON 行
    Adapter-->>Gen: job / 异常 / SystemExit
    Gen->>Gen: _done_result / _salvage / _classify_exception
  end
  Handle-->>Main: (requestId, result)
  Main-->>Node: result JSON 行
  Main->>Main: return 0
```

> **平铺 vs 嵌套入参**：契约与 `client.js` 按 `{requestId, action, ...payload}` 平铺发送；`handle_request` 曾经只读 `msg["payload"]`，导致 `docsDir` 丢失（增量轮写回 `_native-state/docs/...` 自嵌套）、`commitId` 丢失（记账退化成 HEAD）。现在两种形状都认且顶层平铺优先。

### 3.4 `doctor` 动作：环境可信性门禁

`action_doctor` 不导入 pydantic-ai 或任何 `codewiki` 内部模型模块，只做 `_engine_version()`（`codewiki.__version__` 或 `importlib.metadata.version("codewiki")`）与 `_pip_check()`（等同 `setup-env.sh` 的 `pip check` 运行时版本），产出 `checks: [import, python, pip]` 与 `engine.deps`：

- `codewiki` 不可导入 → `engine-missing`（`checks.import.ok=False`）；
- `pip check` 非零或无法执行 → `engine-deps`，附输出摘要；
- 全部通过 → `outcome="done", stage="env"`。

这正是 `channel_breaker.py` 把 pydantic-ai 的 import 全部推迟到 `install()` 里的原因：若顶层拉 pydantic-ai，「pydantic 装坏了」会变成入口自身 `ImportError` 崩溃、Node 侧只拿到 `engine-crashed`，`doctor` 的诊断能力就被废掉了。

---

## 4. 进度桥接与阶段映射

### 4.1 `stage_map.py`：Node 与 Python 唯一共享的枚举口径

`ENGINE_STAGES` 共 9 段：`env`、`graph`、`cluster`、`articles`、`proofread`、`validate`、`index`、`baseline`、`commit`，必须与 `lib/engine/contract.js` 完全一致（由 `test-engine-python-entry.mjs` 反向断言集合相等）。FSoft 的 `ProgressTracker` 只有 5 段，权重镜像为 `1:0.40`、`2:0.20`、`3:0.30`、`4:0.05`、`5:0.05`，映射关系：

| FSoft 阶段 | 名称 | 映射引擎阶段 | 权重 |
| --- | --- | --- | --- |
| 1 | Dependency Analysis | `graph` | 0.40 |
| 2 | Module Clustering | `cluster` | 0.20 |
| 3 | Documentation Generation | `articles` | 0.30 |
| 4 | HTML Generation | `validate`（不做 HTML） | 0.05 |
| 5 | Finalization | `validate` | 0.05 |

- `percent_of(stage, stage_progress)`：已完成阶段权重和 + 当前阶段权重 × 阶段内进度，再乘 `FSOFT_PROGRESS_CEILING = 90` 并夹到 `[0, 100]`；剩余 10% 留给 Node 侧的 `proofread` / `index` / `baseline` / `commit`，避免「引擎 100% 但 wiki 还没落库」的假完成。
- `articles_percent(written, total)`：在 `articles` 槽位 `[percent_of(3, 0), percent_of(3, 1)]` 区间内按 `written/total` 线性插值。因为 FSoft 阶段 3 的 `update_stage` 全门控在 `if self.verbose:`，而入口传 `verbose=False`，阶段内进度恒为 0，真实篇数才是唯一进度事实。
- `is_incremental(description)`：增量轮借用 `start_stage(2, "Incremental Update")` 的槽位，阶段号会谎报成 `cluster`；按 description 中的 `"incremental update"` 识别并强制按 `articles` 上报，避免 90 分钟写作被显示成「聚合类模块」且卡在 36%。
- 未知阶段归 `DEFAULT_ENGINE_STAGE = "articles"`，不抛错（进度是旁路观测）。

### 4.2 `bridge_progress`：替换而非继承，且只看真实产物

FSoft 在 `CLIDocumentationGenerator.__init__` 里直接构造 `ProgressTracker(total_stages=5)`，无注入点；`bridge_progress` 只替换 `start_stage` / `update_stage` / `complete_stage` 三个方法（先调原方法保持引擎行为不变），并把 `adapter.generate` 包成心跳与细节探针的生命周期宿主（`try/finally` 保证任务结束即停表、还原 logger）。

```mermaid
flowchart TD
  S["FSoft ProgressTracker 事件"] --> M{"description 含 incremental update?"}
  M -->|"是"| EI["mode.incremental = True<br/>阶段强制报 articles"]
  M -->|"否"| MS["map_stage(stage)"]
  EI --> W["written_now(force)<br/>_doc_fingerprints 差集清点"]
  MS --> W
  W --> TH{"阶段切换/完成<br/>或超过 2s?"}
  TH -->|"是"| FC["重新遍历 docsDir 的 *.md<br/>比对进场基线 (size, mtime_ns)"]
  TH -->|"否"| CC["复用节流缓存 counted.n"]
  FC --> PCT["frame_percent: 阶段1用解析日志<br/>阶段3/增量用 articles_percent 或叶子进度<br/>其余用 percent_of"]
  CC --> PCT
  PCT --> DET["detail_suffix(): 正在写/聚类/归并 X<br/>读取 _DETAIL 旁路探针"]
  DET --> P["emit_progress -> emit() 写真 stdout"]
  HB["心跳线程 codewiki-heartbeat<br/>每 10s"] -->|"stage != 0"| W
  HBT["attach_detail_tap / _DetailHandler<br/>只读 INFO 日志正则"] --> DET
```

关键不变量：

- **`writtenCount` 是可信进度事实**：`client.js` 判「超时/静默但有进度 → `partial`」的唯一依据是最后一条 progress 的 `writtenCount`。`_doc_fingerprints` 以 `{相对路径: (size, mtime_ns)}` 比对进场基线与当前目录，能同时抓住新增、原地改写与删除（增量轮通常不改篇数，只数篇数净差会把它记成零进展）；并排除 `temp/` 与点开头目录里的记账文件。`written_now(force=True)` 用于阶段切换与阶段完成帧（超时判 `partial` 的关键帧），普通 `update_stage` 按 `_WRITTEN_RECOUNT_SEC=2.0` 节流，避免数百篇文章的递归遍历啃掉编译预算。
- **`expected_total`**：取基线 `.md` 篇数与 `module_tree.json` 节点数 + 1（仓库总览）的较大值，再与当前 `written` 取 max；防止全量首轮分母恒等于分子导致第一篇就 100%。
- **心跳 `codewiki-heartbeat`**：每 `_HEARTBEAT_SEC=10.0` 重发当前阶段与当前真实篇数（不推进 percent、不谎报进展），让 Node 侧区分「慢（心跳在、篇数偶尔涨）」与「僵死（心跳在、篇数长期不涨）」，避免长时间占着 `parallelLimit` 调度闸门。`stage=0` 时跳过，避免 `map_stage` 对 0 报错。
- **细节探针 `_DetailHandler`**：FSoft `verbose=False` 把 `codewiki.src.be` logger 压到 WARNING，逐模块日志全被吞；`attach_detail_tap` 临时把该 logger 降到 INFO，同时把已有 handler 提到 WARNING（INFO 只走只读 handler，不灌进 stderr 造成日志噪音），用 ASCII 正则匹配 `_DETAIL_PATTERNS` 抽取 `parse`（`[12/36] ...`）、`leaf-progress`（增量串行 `DSH leaf progress`）、`leaf`/`parent`/`cluster`/`super-group`/`overview` 等阶段信息，`detail_suffix()` 按阶段措辞拼进进度消息（「正在写 X」/「正在聚类 X」/「已解析 N/M 个源文件」/「已完成 a/b 个模块」）。handler 内异常全部吞掉，观测失败不能弄崩编译；`release_detail_tap` 在 `finally` 中还原所有 level。

---

## 5. 模型通道熔断器（`channel_breaker.py`）

### 5.1 要解决的问题

上游返回 HTTP 200 却只给 `usage` + `finish`（无正文、无工具调用）时，pydantic-ai 按 `max_output_retries`（默认 3）原地重试，每次携带全量 `message_history`。两个放大器把它变成额度黑洞：

1. `max_output_retries` 是 **per-run** 的，跨叶子不共享预算；同一上游故障轮到每个叶子都会各烧满一份（真机 `job-mw80h05t-2` 的 #107–#158 同一叶子连续 52 次请求、`inputTokens` 恒为 74,817）。
2. 引擎里大量 `except Exception`（`updater/orchestrator.py:425-427`、上游 `leaf_agent.py:140-145`、`orchestrator.py` 叶子循环）会把叶子失败吞成「这页无需改动」，继续下一个叶子；Step 6.1 还会对缺页再跑一遍 generate。

### 5.2 三个设计要点

- **挂点选在 `Model.request`**：这是所有 agent 调用的公共出口，计数跨进程内全部 `PydanticAIBackend` 共享；在第 N 次即停，早于 pydantic 的 N+1 次失败；熔断后每次入口直接抛，不再发一个 token。
- **`ChannelBreakerTripped` 继承 `BaseException` 而非 `Exception`**：这样它才能穿过引擎中那些把普通异常吞成 no-op 的 `except Exception`，一直到 `entry.py` 的 `action_generate` 显式收口并翻成契约终态（`partial`/`failed`）。
- **衰减语义而非「有产出即清零」**：空产出 +1、有产出 -1（下限 0），到 `limit` 置位并抛。多环节共享通道时，若用清零语义，健康叶子的正常输出会不断把故障计数冲回 0（实测 A 连空 6 次、B 正常 6 次交替时 `max_streak` 仅 2）；衰减语义下 1:1 交替计数持平、故障占比过半即持续上涨，通道真恢复时仍会归零。`threading.Lock` 保证 `cluster_modules` 的 `ThreadPoolExecutor` 并发批次下计数与检查-置位原子。

### 5.3 `install(empty_streak_limit)` 安装了什么

`empty_streak_limit` 由 `native-run.js` 从同一配置下发（0 = 关闭），无缺省值：`int(None)` 当场抛，避免与桥阈值漂移。`install` 必须在**任何 `PydanticAIBackend` 实例化之前**（`create_fallback_models` 在 `PydanticAIBackend.__init__` 里构建模型对象），并依次做：

1. `_disable_openai_sdk_retries()`：包装 `openai.OpenAI` / `openai.AsyncOpenAI.__init__`，默认 `max_retries=0`（调用方显式传值则不改），与「429 不等待、由上层重提任务接力」一致。
2. 定义 `GuardedModel(WrapperModel)`：包在 `UsageModel` **外层**而非替换它，保证逐请求 token 记账照旧生效；只覆盖非流式 `request`（引擎全部走 `agent.run()`，无事件流消费者）。
3. 替换 `create_fallback_models` 的 `factory`：断言 `config.fallback_model == config.main_model`（不同源则 `RuntimeError` 拒绝启动，因为非同源 fallback 的熔断语义未定义且必须一并包住），返回 `GuardedModel(UsageModel(create_main_model(config), config.main_model))`。**不再包 `FallbackModel`**——本插件主/备同源，命中 `fallback_on` 只会把同一个上游再烧一遍。
4. 遍历 `sys.modules` 替换所有持有原函数对象的模块绑定（`pydantic_ai_backend.py:30`、`agent_tools/generate_sub_module_documentations.py:10` 等都用 `from X import f` 复制了引用）；找不到任何绑定或任何 `call_llm` 绑定即 `RuntimeError` 拒绝静默继续。
5. 补丁裸 `call_llm`（聚类与 super-grouping 的同步 OpenAI 直连通道）：桥侧 400 熔断或真 429 在此升级为 `breaker.trip`，否则会被包成 `engine-model` 并发批次继续撞桥；空字符串/纯空白返回也计入 `breaker.note`。

### 5.4 熔断判定流

```mermaid
flowchart TD
  A["GuardedModel.request 或 guarded_call_llm"] --> T{"breaker.tripped?"}
  T -->|"是"| TRIP["trip(): 置位并抛 ChannelBreakerTripped"]
  T -->|"否"| CALL["调用包装对象 / original_call_llm"]
  CALL --> E{"是否抛异常?"}
  E -->|"ModelHTTPError<br/>provider_error_code = empty_response_breaker"| TRIP
  E -->|"_is_rate_limit_error:<br/>status 429 或 RATE_LIMIT/429<br/>且非 ACCOUNT_QUOTA/QUOTA"| TRIP
  E -->|"直连通道 code 命中熔断/限流"| TRIP
  E -->|"其它异常"| RERAISE["原样抛出, 不计空产出"]
  E -->|"无异常"| P{"有产出?"}
  P -->|"GuardedModel: _produced<br/>存在 text(非空)/tool-call/builtin-tool-call"| DEC["streak = max(0, streak - 1)"]
  P -->|"仅 reasoning/usage/finish<br/>或空 text"| INC["call_total++, empty_total++, streak++<br/>更新 max_streak"]
  P -->|"guarded_call_llm: text.strip() 非空"| DEC
  P -->|"guarded_call_llm: 空/空白文本"| INC
  INC --> LIM{"limit > 0 且 streak >= limit?"}
  LIM -->|"是"| TRIP
  LIM -->|"否"| OK["返回 response / text"]
  DEC --> OK
```

HTTP 状态选 **400 而非 503**：openai SDK 的 `_should_retry` 只对 408/409/429/≥500 返回 True，而 ≥500 会被 pydantic-ai 归成 `ModelUnavailableError` 命中 `fallback_on` 造成三重放大；400 是唯一既不重试也不进 fallback 分类的 4xx。桥与引擎两侧的超限响应通过 `BRIDGE_TRIP_CODE` 对齐（详见 [LLM_and_OpenAI_Bridge](llm-and-openai-bridge.md)）。429 时 `QUOTA` / `ACCOUNT_QUOTA` 被 `_QUOTA_CODES` 排除：额度耗尽时上层重提只会白撞上游。

---

## 6. `action_generate`：配置组装、运行与结果契约

### 6.1 入参与配置

`action_generate(request_id, payload, is_update=False)` 先解析 `repoPath`（缺省 cwd）与 `docsDir`（缺省 `<repoPath>/.codewiki`），仓库路径不存在则 `engine-missing(stage=env)`；`_model_config()` 从四个 `CODEWIKI_*` 环境变量构造 `provider="openai-compatible"` 的模型通道，`fallback_model` 恒等于 `main_model`，`cluster_model` 缺省回落 `main_model`，缺项回 `engine-model(stage=cluster)` 且错误信息**只说变量名、不打印值**。

随后组装 FSoft `config`：`update=is_update`、`max_tokens=32768`、`max_token_per_module=36369`、`max_token_per_leaf_module=16000`、`max_depth=2`、`agent_retries=3`、`use_gitignore=True`、`prompt_caching=True`、`request_limit`（1..1000 夹取，非正值回落 100；避免上游默认 100 与 `doc_guard.run_until_doc_written` 多次独立 `agent.run` 叠加导致大模块撞上限）、`agent_instructions.exclude_patterns = source_exclude_patterns(repo_path)` 与可选的 `language`（写入文章语言，空值不设置以保持上游默认）、可选 `update_options`、`commit_id`（优先 `payload.commitId`，否则 `_git_commit(repo_path)` 取 HEAD）、`techdocs_dir`（指向仓库外临时目录，由 Node 侧读成写集的一部分，绕过落地器写集封闭）。

> **排除 wiki 产物**：`source_exclude_patterns` 把 `.codewiki/`、`CodeWiki.md` 与孤立 gitlink 排除出依赖分析的文件树（不影响 git 变化集采集与 docsDir 输出），否则每轮都会因账本自身变化触发假增量并白花一次 routing 调用。

执行顺序：发 `env 100` 进度 → `install_channel_breaker(payload["emptyStreakLimit"])`（下标读取，缺键当场 `KeyError`）→ 若 `is_update` 则 `install_incremental_adapters(resume=payload.get("resume") is True)` → 构造 `CLIDocumentationGenerator(verbose=False, generate_html=False, ...)` → `bridge_progress(...)` → `adapter.generate()`。

### 6.2 终态分类与抢救

```mermaid
flowchart TD
  OUT["action_generate 出口"] --> CB{"ChannelBreakerTripped?"}
  CB -->|"是"| SB["_salvage: engine-model<br/>blocker kind=model-channel-tripped<br/>usage=_usage_of_ledger(adapter)"]
  CB -->|"否"| SE{"SystemExit?"}
  SE -->|"code = 0"| D0["_done_result<br/>（无变更路径视为正常终态）"]
  SE -->|"code != 0"| F1["failure: engine-crashed"]
  SE -->|"否"| EX{"其它 Exception?"}
  EX -->|"IncompleteGenerationError /<br/>IncompleteDocumentationError"| PM["partial: article-missing<br/>按 missing_modules 点名"]
  EX -->|"RuntimeError:<br/>Documentation failed for modules:"| PM2["partial: article-missing<br/>解析失败模块列表"]
  EX -->|"*APIError / ConfigurationError"| SM["_salvage: engine-model"]
  EX -->|"RepositoryError"| F2["failure: engine-missing, stage=graph"]
  EX -->|"KeyboardInterrupt"| C0["_cancelled_result"]
  EX -->|"其余"| SC["_salvage: engine-crashed<br/>附 traceback 尾部"]

  SB --> WR{"_count_docs(docsDir) > 0?"}
  SM --> WR
  SC --> WR
  WR -->|"是"| PART["partial: 交付已写文章<br/>error + blocker + usage"]
  WR -->|"否"| FAIL["failure: 整轮失败"]
```

关键机制：

- **正常返回后仍要查「静默失败」**：`validate_generated_docs()` 给出计划内缺页（`article-missing`）；`_failed_calls_of(adapter)` 读 `_last_update_record.calls` 中 `kind` 为 `leaf_agent` / `missing_pages` 且 `error` 非空的记录，翻成 `article-failed` blockers。这补上了上游把 agent 异常记成 `verdict="no-op"` 导致「模型连续空返回也报 done」的盲区。任一 blocker 非空即把 `done` 降为 `partial`。
- **`_salvage` 的抢救语义**：原生全量编译可达 174 分钟，失败多在阶段 3 中途；整轮 `failed` 会让 `native-run.js` 短路，不留存原始树与受管状态，下一轮又退回全量。因此已有文章（`_count_docs > 0`）时一律降 `partial` 交付，零篇才 `failed`。`kind="model-channel-tripped"` 明确区分熔断与崩溃，避免修错方向。
- **用量必须来自真实账本**：正常出口用 `_usage_of(job)`（`job.statistics.usage_totals`）；熔断是 `BaseException`，走不到 `generate()` 的 `_finish_usage`，所以 `_salvage` 显式传 `_usage_of_ledger(adapter)`（读 `adapter._usage_ledger.summary()["totals"]`，None 时回全 0 且绝不再抛二次异常撕掉协议流）。
- **契约事实字段**：`_done_result` 带 `engine`（version / commit / python）、`artifacts`（docsDir / rawTreeDir / updateRecord / `stateFiles`）、`updateOutcome`（由 `_update_outcome_of(adapter)` 从 `UpdateRecord.outcome` 读取，取不到返回 `None` 而非编造 `full`）、以及 `_counts_of(adapter)` 给出的 `keptCount`（`verdict == "no-op"` 页数）、`removedCount`（`pages_removed` 去重）、`unmappedCount`（`repair.orphans` 长度）。`_state_files` 只列磁盘真实存在的顶层 `*.json`、`temp/reference_index.json`、`temp/artifact_index.json`、`temp/dependency_graphs/*`，供上层交叉校验受管状态采集结果。
- **`cancel` 控制面语义**：真正的取消由 Node 侧直接杀进程树；入口侧 `cancel` 仅用于「已受理未开跑」，回 `{"cancelled": True}` 而非 `EngineResult`。
- **`_align_artifact_commit`**：`handle_request` 在 `outcome in ("done", "partial")` 且传了 `commitId` 时，把 `metadata.json.generation_info.commit_id` 改写成实际输入 commit（上游异常/覆盖分支可能沿用旧值）；失败只 warning，交由质量门裁决，不能在 `main()` 里抛异常把已写正文变成 `engine-crashed`。

| 错误码 | 触发条件 | `stage` |
| --- | --- | --- |
| `engine-protocol` | 非对象请求行、缺 `requestId`、非法 JSON、无请求行、未登记 action | `null` |
| `engine-missing` | 仓库路径不存在；`doctor` 无法导入 `codewiki`；`RepositoryError` | `env` / `graph` |
| `engine-deps` | `doctor` 的 `pip check` 不闭合 | `env` |
| `engine-model` | 缺模型通道环境变量；`*APIError` / `ConfigurationError`；熔断（经 `_salvage`） | `cluster` / 到达阶段 |
| `engine-crashed` | `SystemExit(code != 0)`；其它未分类异常（经 `_salvage`） | 到达阶段 |
| `partial`（无 `error` 或带中断 `error`） | 计划内缺页、失败调用记录、`ChannelBreakerTripped`、崩溃抢救 | 到达阶段 |

---

## 7. 关键不变量与排障要点

| 不变量 | 原因与历史事故 |
| --- | --- |
| stdout 守卫必须在任何 `codewiki` 导入前安装 | click 缓存 text stdout 包装器，事后替换拦不住 FSoft 的 `print` |
| pydantic-ai 不在 `channel_breaker.py` 顶层导入 | 保证 `doctor` 能在依赖损坏时正常诊断而非入口自崩 |
| 熔断信号是 `BaseException` | 穿过引擎里 `except Exception` 吞错成 no-op 的位置 |
| 熔断阈值必须由调用方下标下发且与桥同源 | 两侧不同值会出现「桥已全部拒绝、引擎仍认为健康」的伪上游故障窗口 |
| `GuardedModel` 包在 `UsageModel` 外层 | 已花 token 仍进账本；熔断与崩溃出口都必须带真实 `usage` |
| 进度 `writtenCount` 必须基于 (size, mtime_ns) 指纹差 | 增量轮通常不改篇数；`client.js` 只凭它裁决超时后 `partial` |
| 心跳间隔远小于 `silenceMs` | 长阶段无进度帧会被误判僵死并长期占用调度闸门（0.16.9 事故） |
| `CONTRACT_VERSION` 单点常量 | 避免同一进程报两个契约版本（此前 5 处字面量散落） |
| `updateOutcome` / `stateFiles` 只报实测值 | 猜错会让 `full_fallback` 被当成增量成功、基线悄悄前移，或拿空图跑后续增量 |
| 协议行整行串行写 + 转义 UTF-8 | 心跳与主线程并发；中文路径/错误信息在 Windows locale 下曾导致乱码与误判 |
| `stage_map.ENGINE_STAGES` 与 `contract.js` 双向对账 | 任一侧漂移会造成「面板显示在写作、实际已在校验」 |

**常见排障入口**：

1. 收到 `engine-deps` / `engine-missing`：先按 [Build,_Packaging,_and_Configuration](build-packaging-and-configuration.md) 用 `tools/fsoft-engine/setup-env.sh` 重建独立 venv，再跑 `doctor` 动作看 `checks`。
2. 收到 `model-channel-tripped` 或桥侧 `empty-breaker`：检查模型通道与额度；`_QUOTA_CODES` 排除的额度耗尽不会重提，真 429 会由上层重提任务接力。
3. 进度停在 54% 但心跳仍在：读 `detail` 字段（「正在写 X」/「已解析 N/M 个源文件」/「已完成 a/b 个模块」）区分慢与僵死；心跳中断则由 `client.js` 的静默检测收尾。
4. 终态 `partial` 且 `blockers` 为空以外的 `article-failed`：查看 `UpdateRecord.calls` 中的 `error`，对应 `_failed_blockers` 的生成逻辑。
