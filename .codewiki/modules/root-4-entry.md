---
title: FSoft 原生引擎 Python 薄入口（entry.py）
type: module
source_files:
  - lib/engine/python/entry.py
tags: []
generated_by: fsoft-native
fsoft_page: root_4/root_4_entry.md
---
# FSoft 原生引擎 Python 薄入口（entry.py）

`root_4_entry` 承载 `lib/engine/python/entry.py`，是 DSH CodeWiki 插件与上游 FSoft（`FSoft-AI4Code/CodeWiki`）Python 引擎之间唯一的 **JSON-lines 进程边界**。它明确声明「这不是算法实现」：依赖图、模块聚类、文章写作与增量 diff 全部由 FSoft 的 `CLIDocumentationGenerator` 完成；本模块只负责三件事——把 stdin 的一行 JSON 翻译成一次 FSoft 调用、把 FSoft 的五段进度翻译成引擎八段契约并推给 Node、把成功/失败/取消翻译成与 [`contract.js`](root-2-contract.md) 同语义的 `EngineResult`。

它同时守住两条不可逾越的红线：**不读本机凭证库**（模型通道由 Node 侧的 loopback 桥经进程环境变量注入，见 [`llm-bridge.js`](root-2-llm-bridge.md)）与 **不让 FSoft 的 `print` 污染协议流**（在导入任何 `codewiki` 模块之前就接管 `sys.stdout`）。进程退出码只表达进程层结果，语义一律以最后一条 `result` 行为准，这与 [`client.js::runEngine`](root-engine-client.md) 的约定一致。

> 相关子模块：运行时安装器见 [`root_4_runtime`](root-4-runtime.md)，阶段映射/日志旁路/源码面等支撑见 [`root_4_support`](root-4-support.md)，父视图见 [`root_4`](root-4.md)。

## 一、架构定位

entry.py 是一个被 Node 侧 [`native-run.js`](root-2-native-run.md) 通过 [`client.js::runEngine`](root-engine-client.md) 拉起的**短命子进程**：读一行请求、跑一次编译、推若干进度帧、回一条终态、退出 0。

```mermaid
flowchart TB
    subgraph Node["Node 宿主（cordis 插件）"]
        NR["native-run.js<br/>决议 generate/update、水合状态、建桥"]
        CL["client.js::runEngine<br/>进程 + JSON-lines 协议"]
        BR["llm-bridge.js<br/>loopback 模型通道"]
        CT["contract.js<br/>EngineResult / 八段契约"]
    end

    subgraph Py["Python 子进程（本模块）"]
        EP["entry.py::main<br/>协议入口"]
        G["_ProtocolOnly<br/>stdout 守卫"]
        U["_popen_init_utf8<br/>UTF-8 补丁"]
        BRG["bridge_progress<br/>五段→八段 + 心跳 + 细节探针"]
        ACT["action_doctor / action_generate"]
    end

    subgraph Ext["外部依赖"]
        FS["CLIDocumentationGenerator<br/>FSoft 引擎（算法实现）"]
        SM["stage_map.py<br/>阶段映射"]
        CB["channel_breaker.py<br/>模型熔断"]
        SS["source_surface.py<br/>源码排除规则"]
        RT["full_parallel_runtime / fsoft_runtime<br/>并行安装器"]
    end

    NR --> CL
    BR -. "进程环境变量注入" .-> EP
    CL -->|"spawn + 一行请求 JSON"| EP
    EP --> G
    EP --> U
    EP --> ACT
    ACT --> BRG
    BRG --> SM
    ACT --> CB
    ACT --> SS
    ACT --> RT
    ACT --> FS
    BRG -->|"progress / result JSON 行"| CL
    CL --> CT
```

### 模块不变量

| 不变量 | 实现位置 | 说明 |
| --- | --- | --- |
| stdout 只有协议行 | `_ProtocolOnly` + `emit()` | 所有普通写改道 stderr，协议走保留的真 stdout 句柄 |
| 契约版本唯一 | `CONTRACT_VERSION = 3` | 此前 5 处字面量易漏改，现集中常量；须与 `ENGINE_CONTRACT_VERSION` 同步 |
| 凭证不落盘 | `_model_config()` | 只读进程环境变量，绕开 `ConfigManager` / keyring |
| 任何路径都回 result | `main()` / `handle_request()` | 非法 JSON、缺字段、未知 action 都回可机读 failed |
| 进度是旁路观测 | `bridge_progress()` | 异常一律吞掉，观测失败绝不弄崩编译 |

## 二、核心组件

### 2.1 `_ProtocolOnly`——协议流守卫

FSoft 大量使用 `print` / `click.secho` / `print_banner` 写 stdout，而 click 8.5 会**缓存** text stdout 包装器，事后替换 `sys.stdout` 拦不住已缓存的引用。因此本模块在导入 `codewiki` 之前就把 `sys.stdout` 换成 `_ProtocolOnly`：

- `write()`：所有文本改道 `sys.stderr`（变成日志），返回 `len(text)` 保持调用方语义；
- `flush()`：转发到 stderr，避免进度条 `flush` 把半行日志挤进协议流；
- `isatty()` 恒 `False`、`fileno()` 返回 stderr 句柄、`encoding` 恒 `"utf-8"`，避免库探测终端时抛错。

协议写出走 `emit()`：用 `_EMIT_LOCK` 串行化整行写入真句柄 `_REAL_STDOUT`（心跳线程与主线程并发写，GIL 只保单次 `write` 不交错，文本缓冲流仍可能被拆写），保证半行 JSON 不会污染解析。

### 2.2 `_popen_init_utf8`——子进程文本编码补丁

Windows 下 Python 的 text 模式子进程默认按 locale（cp936/gbk）解码。FSoft 内部用 `subprocess.run(..., text=True)` 读 `git rev-parse --show-toplevel`，中文路径下 git 返回 UTF-8 字节，reader 线程抛 `UnicodeDecodeError` → `result.stdout=None` → 上游 `Path(None.strip())` 崩溃。本模块给 `subprocess.Popen.__init__` 打补丁：仅在 `text=True`/`universal_newlines=True` 且未显式给 `encoding`/`errors` 时，强制 `encoding="utf-8", errors="replace"`，二进制调用原样保留。

入口自身也把 stdin/stdout/stderr 三条流钉成 UTF-8：stdout/stderr 用 `errors="replace"`（宁可读得到），stdin 用严格模式（非法字节当场报错而非静默变乱码路径）。这一层由入口自己做，不依赖外部 `PYTHONUTF8`/`PYTHONIOENCODING`，因为直接调入口的测试与诊断脚本不会有 nativeEnginePlan 派生的环境变量。

### 2.3 `main()`——协议主循环

```mermaid
flowchart TB
    A["main(): emit_hello"] --> B["sys.stdin.readline()"]
    B -->|"空行"| C["emit_result('', failure engine-protocol)<br/>return 0"]
    B -->|"有内容"| D["json.loads(raw)"]
    D -->|"非法 JSON"| C
    D -->|"合法对象"| E["handle_request(msg)"]
    E --> F["校验 requestId / action 白名单"]
    F --> G{"action 分支"}
    G -->|doctor| H["action_doctor"]
    G -->|cancel| I["返回 {cancelled: true}"]
    G -->|update| J["action_generate is_update=True"]
    G -->|generate| K["action_generate is_update=False"]
    H --> L["emit_result(request_id, result)"]
    I --> L
    J --> L
    K --> L
    L --> M["return 0"]
    C --> M
    M -->|"KeyboardInterrupt"| N["尽力回 cancelled result，sys.exit(0)"]
```

`handle_request()` 的入参形状兼容两种写法：契约与 `client.js` 按 `{requestId, action, ...payload}` **平铺**发送（顶层优先），同时兼容嵌套 `payload` 对象。曾经只读 `msg["payload"]` 导致 `docsDir` 丢失、增量轮把状态目录写成 `_native-state/docs/_native-state/docs/...` 自嵌套——这个坑在假引擎测试里看不出来（假引擎按平铺读）。

`cancel` 动作返回 `{cancelled: true}` 而**非** `EngineResult`：取消是控制面动作，不是一次编译结果；真正的取消由 Node 侧杀进程树完成，入口侧只处理「已受理未开跑」的场景。

## 三、协议契约

### 3.1 出站消息

| type | 字段 | 时机 |
| --- | --- | --- |
| `hello` | `protocolVersion=1`, `engine="fsoft-native"` | 进程启动即发 |
| `progress` | `requestId`, `contractVersion=3`, `stage`, `percent`, `message`, `writtenCount`, `failedCount`, `totalCount` | 每次阶段开始/更新/完成，及心跳帧 |
| `result` | `requestId`, `result`: `EngineResult` | 唯一终态，每个请求恰好一条 |

### 3.2 `EngineResult` 终态语义

`failure()`、`_done_result()`、`_cancelled_result()` 构造三种终态，字段口径统一：`contractVersion`, `outcome`（`done`/`partial`/`failed`/`cancelled`）, `stage`, `blockers`, `error`, `writtenCount`, `failedCount`, `keptCount`, `removedCount`, `unmappedCount`, `usage`, `engine`, `artifacts`, `startedAt`, `finishedAt`，另有 `checks`（doctor）、`updateOutcome`（增量结局）。

`artifacts.stateFiles` 只列磁盘上**真实存在**的跨轮状态文件（顶层 `*.json`、`temp/dependency_graphs/*`、`temp/reference_index.json`、`temp/artifact_index.json`），不按白名单编造——白名单写错会把「引擎其实没产出依赖图」误记成「已持久化」，下一轮拿空图跑导致永远 `no_change`。

## 四、请求处理流程

### 4.1 `action_doctor`——环境可信性

探测引擎版本（`codewiki.__version__` 或 `importlib.metadata`）、Python 版本与 `pip check`。这是「装到一半的 venv 会让 FSoft 在生成中途才崩、白烧一轮模型调用」门禁的运行时版本。任一失败回 `failed`（错误码 `engine-missing` / `engine-deps`）并附 `checks` 明细。

### 4.2 `action_generate`——生成/增量更新

本函数**不判断**改了什么、该写哪些文章（那是 FSoft 的 diff 与 agentic 循环），只做：准备 config → 跑 adapter → 把异常翻成契约终态。

```mermaid
flowchart TB
    A["解析 repoPath / docsDir"] --> B{"repoPath 是目录?"}
    B -->|否| F1["failure engine-missing"]
    B -->|是| C["_model_config 读环境变量"]
    C -->|缺项| F2["failure engine-model"]
    C -->|就绪| D["组装 config<br/>token 预算/并行度/语言/排除规则"]
    D --> E["安装 channel_breaker / full_parallel_runtime<br/>增量再装 fsoft_runtime"]
    E --> G["构造 CLIDocumentationGenerator<br/>bridge_progress + generate 心跳包装"]
    G --> H{"generate 结果"}
    H -->|ChannelBreakerTripped| S["_salvage 熔断终态 + 账本用量"]
    H -->|SystemExit 0| DONE["_done_result（无变更正常终态）"]
    H -->|SystemExit 非 0| F3["failure engine-crashed"]
    H -->|其他 Exception| X["_classify_exception 分类"]
    H -->|正常返回| V["校验缺页 + 读增量结局/计数/用量"]
    V --> R{"有 blockers?"}
    R -->|是| P["outcome=partial"]
    R -->|否| OK["outcome=done"]
    S --> OUT["emit_result"]
    F1 --> OUT
    F2 --> OUT
    F3 --> OUT
    DONE --> OUT
    X --> OUT
    P --> OUT
    OK --> OUT
```

关键 config 下发项及其由来：

| 配置项 | 值/来源 | 由来 |
| --- | --- | --- |
| `fallback_model` | 恒等于 `main_model` | 缺省 None 会让 `create_fallback_models` 在 `model_name.lower()` 崩溃 |
| `request_limit` | payload，缺省 100、硬顶 1000 | `doc_guard` 的 2 次续发各吃一份预算，上游默认 100 会把大模块撞成 partial |
| `module_concurrency` | payload，1..8，默认 1 | 上游严格串行导致 180 分钟预算只写 18 篇；按拓扑层并行 |
| `agent_instructions.exclude_patterns` | `source_exclude_patterns(repo_path)` | 把 `.codewiki/`、`CodeWiki.md`、孤立 gitlink 排除出源码分析面，避免每轮假变化 |
| `agent_instructions.language` | payload `language` | 上游从此处读文章语言；不传会静默按英文写 |
| `update_options` / `commit_id` | payload 显式给出 | rung 决定增量算法；commit_id 落进 `metadata.json` 作下轮 old_commit |

## 五、进度桥接（`bridge_progress`）

FSoft 的 `ProgressTracker` 只有五段，而引擎契约有八段（见 [`stage_map.py`](root-4-support.md)）。`bridge_progress` 通过**替换** `tracker.start_stage/update_stage/complete_stage` 三个方法（FSoft 在 `__init__` 里直接构造 tracker，无注入点），把事件转成协议行；不改 FSoft 行为，比 fork tracker 类更不易随上游漂移。

```mermaid
sequenceDiagram
    participant A as CLIDocumentationGenerator
    participant T as ProgressTracker(被替换)
    participant B as bridge_progress
    participant E as emit_progress
    participant N as Node client.js

    A->>T: start_stage(stage, description)
    T->>B: start_stage 包装
    B->>B: is_incremental(description) 判定增量轮
    B->>B: written_now(force=True) 清点指纹
    B->>E: 阶段起始帧
    E->>N: progress JSON 行
    A->>T: update_stage(progress, message)
    T->>B: update_stage 包装
    B->>B: written_now(节流 2s)
    B->>B: detail_suffix 拼当前模块名
    B->>E: 更新帧
    E->>N: progress JSON 行
    A->>T: complete_stage(message)
    T->>B: complete_stage 包装
    B->>B: written_now(force=True 关键帧)
    B->>E: 完成帧
    E->>N: progress JSON 行
    Note over B,N: 心跳线程每 10s 重发当前阶段与真实篇数
```

### 5.1 关键设计

- **`writtenCount` 事实来源**：用 `_doc_fingerprints()` 按路径比对 `(size, mtime_ns)`，统计「本轮真实改动篇数」（新增/改写/删除），而非绝对篇数或净差。这是 `client.js` 判「超时但有进度 → partial」的唯一依据；此前不传 written 导致「已写 20 篇后超时」被误判 failed。
- **节流**：阶段切换/完成 `force=True` 必算，普通 update 每 `_WRITTEN_RECOUNT_SEC = 2.0` 才算一次，避免数百篇目录的递归遍历啃掉编译预算。
- **百分比**：增量轮与阶段 3 用 `articles_percent(written, total)`（因 `stage_progress` 被 `if self.verbose` 门控恒为 0）；阶段 1 用逐文件日志计数的 `parsed/parsed_total`；其余走 `percent_of(stage, progress)`（上限 90%，留 10% 给 Node 收尾）。
- **增量轮识别**：FSoft 借用 `start_stage(2, "Incremental Update")` 槽位跑整轮写作，按 `description` 而非阶段号认，统一报 `articles`。
- **心跳（`_HEARTBEAT_SEC = 10.0`）**：阶段 3 所有 `update_stage` 都在 verbose 门控里，真机 40 分钟一帧不发，面板与「进程已死」无法区分、还占着调度闸门。心跳挂在 `adapter.generate` 上（`try/finally` 保证任务结束即停），只重发当前阶段与真实篇数，不推进 percent。取值需显著小于 `client.js` 的 `silenceMs`（默认 10 分钟），且 Node 按 `阶段|百分比|篇数` 去重，重复帧不产生日志噪音。
- **细节探针（`_DetailHandler` / `attach_detail_tap` / `release_detail_tap`）**：只读旁路把 `codewiki.src.be` 降到 INFO，从日志正则抽「正在写/正在聚类/已解析 N/M 个源文件」拼进 message。同时把已有 handler 提到 WARNING，避免 INFO 灌进 stderr 变成噪音；探针存活期严格等于一次 generate，`finally` 里还原所有 level。观测异常一律吞掉。

## 六、错误分类与部分交付

`_classify_exception` 按异常**类型**（而非易变的文本）分类：

| 异常 | 终态 | 错误码 / 说明 |
| --- | --- | --- |
| `IncompleteGenerationError` / `IncompleteDocumentationError` | partial | `article-missing` blockers，点名缺页 |
| `RuntimeError("Documentation failed for modules: ...")` | partial | 上游显式失败；已写页照常交付 |
| `*APIError` / `ConfigurationError` | partial（经 `_salvage`） | `engine-model` |
| `RepositoryError` | failed | `engine-missing`，stage `graph` |
| `KeyboardInterrupt` | cancelled | `_cancelled_result` |
| `ChannelBreakerTripped` | partial（经 `_salvage`） | `engine-model`，读 adapter 账本补用量 |
| 其他 | partial（经 `_salvage`） | `engine-crashed`，附 traceback 尾部 |

`_salvage` 是核心的**部分交付**语义：原生引擎一轮动辄几十到上百分钟，失败点常在阶段 3 中途。整轮判 failed 会让 `native-run.js` 短路、不做原始树留档与状态采集，下一轮又退回全量重撞同一堵墙。因此只要已写出文章（`written > 0`）就降 `partial` 交付，打破循环；一篇都没写才是 `failed`。

熔断是 `BaseException` 子类，专门穿过 FSoft 内部那些 `except Exception` 吞异常的位置，必须在 `except ChannelBreakerTripped` 显式收口；此时 `job.statistics` 走不到，`_usage_of_ledger` 直接读 adapter 账本补真实用量，避免终态显示「没花钱」。

引擎记账的失败调用由 `_failed_calls_of()` 从 `UpdateRecord.calls` 读（`leaf_agent`/`missing_pages` 的 error），经 `_failed_blockers()` 翻成 `article-failed` blockers——堵住上游把「模型连吐三次空」吞成 `no-op`、整轮误报 done 的漏洞。`_counts_of()` 读 `verdicts`/`pages_removed`/`repair.orphans` 给出真实 `keptCount`/`removedCount`/`unmappedCount`。

## 七、依赖与跨模块关系

```mermaid
flowchart LR
    EP["entry.py（本模块）"]
    SM["stage_map.py"]
    CB["channel_breaker.py"]
    SS["source_surface.py"]
    RT["root_4_runtime<br/>并行安装器"]
    SUP["root_4_support<br/>支撑模块"]
    CT["contract.js<br/>EngineResult 语义"]
    BR["llm-bridge.js<br/>模型通道注入"]
    CL["client.js<br/>协议解析"]
    NR["native-run.js<br/>请求构造"]

    NR -->|"payload + env"| CL
    BR -->|"CODEWIKI_* 环境变量"| EP
    EP --> SM
    EP --> CB
    EP --> SS
    EP --> RT
    EP --> SUP
    EP -->|"progress / result"| CL
    CL --> CT
```

| 依赖 | 用途 | 文档 |
| --- | --- | --- |
| `stage_map.py` | 五段→八段映射、`articles_percent`、`percent_of` | [`root_4_support`](root-4-support.md) |
| `channel_breaker.py` | `ChannelBreakerTripped`、`install` 熔断 | [`root_3`](root-3.md) |
| `source_surface.py` | 源码排除规则（本文件 re-export 兼容旧 import） | [`root_4_support`](root-4-support.md) |
| `fsoft_runtime.py` / `full_parallel_runtime.py` | 增量/全量并行安装器 | [`root_4_runtime`](root-4-runtime.md) |
| `history_compaction.py` | 历史压缩（由 payload `historyCompactionKeep` 下发） | [`root_4_support`](root-4-support.md) |
| `contract.js` | `EngineResult` 契约语义 | [`root_2_contract`](root-2-contract.md) |
| `llm-bridge.js` | 经 `CODEWIKI_BASE_URL/API_KEY/MAIN_MODEL/CLUSTER_MODEL` 注入模型通道 | [`root_2_llm_bridge`](root-2-llm-bridge.md) |
| `client.js::runEngine` | 进程管理、JSON-lines 解析、超时/取消/崩溃判定 | [`root_engine_client`](root-engine-client.md) |
| `native-run.js` | 构造 `generate`/`update` 请求与 payload | [`root_2_native_run`](root-2-native-run.md) |

## 八、构建与部署约束

- 插件包名 `@ikliml666/dsh-codewiki`，`type: module`，要求 `node >= 24.9.0`、`dsh >= 0.2.0-rc.0`；发布文件包含整个 `lib/` 与 `tools/fsoft-engine/setup-env.sh`（见 [`package.json`](root-6.md)）。
- FSoft 引擎需要本地 Python 3.10+ venv 且依赖闭合；`tools/fsoft-engine/setup-env.sh` 负责建 venv/装锁定依赖，entry.py 的 `action_doctor` 在运行时用 `pip check` 复核闭合性，避免半装 venv 中途崩掉。
- `config["update_options"]`、`request_limit`、`module_concurrency`、`emptyStreakLimit`、`historyCompactionKeep` 由 [`native-run.js`](root-2-native-run.md) 依据插件设置下发；入口只消费，不在引擎里猜语义。

## 九、排障要点

| 现象 | 检查点 |
| --- | --- |
| 面板显示「停在校验」但实际未到 | `bridge_progress` 的 `on_stage` 回调是否记录到真实阶段；done 结果 `stage` 应为实测值 |
| 进度条 40 分钟不动 | 心跳帧是否在发；`client.js` 的 `silenceMs` 是否远大于 `_HEARTBEAT_SEC` |
| 超时后误判 failed 而非 partial | 最后一条 progress 的 `writtenCount` 是否由 `_doc_fingerprints` 真实清点并 `force=True` 上报 |
| 中文路径报「仓库路径不存在」 | `_popen_init_utf8` 是否生效；stdin/stdout/stderr 是否钉成 UTF-8 |
| 协议流混入非 JSON 行 | `_ProtocolOnly` 是否在导入 codewiki 前装好；`emit()` 是否用 `_EMIT_LOCK` |
| 终态用量恒为 0 | 各出口是否调用 `_usage_of`；熔断出口是否用 `_usage_of_ledger` 读账本 |
