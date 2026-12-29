---
title: engine_4_runtime_patches：模型通道熔断与增量叶子并行补丁
type: module
source_files:
  - lib/engine/python/channel_breaker.py
  - lib/engine/python/fsoft_runtime.py
tags: []
generated_by: fsoft-native
fsoft_page: CodeWiki_Generation_Engine_Pipeline/engine_4/engine_4_runtime_patches.md
---
# engine_4_runtime_patches：模型通道熔断与增量叶子并行补丁

`engine_4_runtime_patches` 是 `CodeWiki_Generation_Engine_Pipeline` 第四段中的**插件侧运行时补丁层**，包含两个 Python 模块：

- `lib/engine/python/channel_breaker.py`：在模型调用出口做进程级「空产出压力」熔断，并顺带挂载历史压缩；让上游模型返回 200 却无正文、无工具调用的故障成为**整轮契约终态**，而不是被逐叶子重试烧成额度黑洞。
- `lib/engine/python/fsoft_runtime.py`：只替换 FSoft `IncrementalUpdater._run` 的 Step 5，把「所有叶子共用一个 `docsDir` 串行执行」改造成「每叶子独立工作副本并行执行 + 按原顺序合并真实页面变化 + 冲突时串行重跑」，并提供叶子级断点续跑。

两者的共同定位是**不改第三方源码**：补丁由 `lib/engine/python/entry.py::action_generate` 在构造 `CLIDocumentationGenerator` **之前**安装，直接对运行中的 Python 进程打 monkey patch；一旦上游源码锚点或函数导出方式改变，安装即显式失败，绝不静默退回未受保护的算法。运行环境由 `tools/fsoft-engine/setup-env.sh` 在独立 venv 中按冻结快照安装并以 editable 方式挂载 FSoft 引擎，打包范围见 `package.json`，宿主配置入口见 `cordis.patch.yml`。

> 协议入口、进度桥接与异常到契约终态的翻译见 [engine_4_entry_protocol.md](engine-4-entry-protocol.md)；产物读取、死链校对与进程树终止见 [engine_4_output_validation.md](engine-4-output-validation.md)；本模块在流水线中的位置见 [engine_4.md](engine-4.md)。

## 架构总览与安装时序

```mermaid
flowchart TB
  subgraph NodeCfg["Node 侧配置与通道"]
    IDX["index.js::Config<br/>emptyStreakLimit / historyCompactionKeep / moduleConcurrency"]
    NR["lib/engine/native-run.js::runNativeJob<br/>同源下发阈值与并发度"]
    BR["lib/engine/llm-bridge.js::startLlmBridge<br/>空产出衰减计数与 400 empty_response_breaker"]
  end

  subgraph Entry["Python 薄入口"]
    ACT["lib/engine/python/entry.py::action_generate"]
    TRIP["ChannelBreakerTripped<br/>BaseException 子类"]
    SAL["_salvage<br/>partial + model-channel-tripped"]
  end

  subgraph Patch["engine_4_runtime_patches"]
    CB["channel_breaker.py<br/>ChannelBreaker / install / GuardedModel / guarded_call_llm"]
    HC["history_compaction.py::compact_messages"]
    FS["fsoft_runtime.py<br/>install_incremental_runtime / run_leaf_agents / run_leaf_order"]
    TCP["tree_coverage.py::adopt_unowned_files"]
    FPR["full_parallel_runtime.py::write_tree_exclusive"]
  end

  subgraph FSoft["vendored FSoft 引擎"]
    GEN["CLIDocumentationGenerator"]
    INC["IncrementalUpdater._run<br/>Step 5 被源码锚点替换"]
    LEAF["LeafAgentRunner<br/>每叶子独立工作副本"]
    CL["llm_services.create_fallback_models / call_llm"]
  end

  IDX --> NR
  NR -->|"一行 JSON 请求"| ACT
  NR -->|"占位 key 回环代理"| BR
  ACT -->|"① 构造 adapter 前 install()"| CB
  ACT -->|"② is_update 时 install_incremental_runtime()"| FS
  ACT -->|"③ adapter.generate()"| GEN
  CB -->|"衰减计数 + 历史压缩"| HC
  CB -->|"遍历 sys.modules 替换两处工厂函数"| CL
  CB -->|"桥侧熔断码升级为本进程熔断"| TRIP
  TRIP -->|"穿过引擎 except Exception"| ACT
  ACT --> SAL
  FS -->|"Step 5 替换"| INC
  INC --> LEAF
  FS --> TCP
  FS --> FPR
  LEAF --> CL
  CL -->|"模型请求"| BR
  BR -->|"400 empty_response_breaker"| CB
  GEN -->|"模型请求"| BR
```

安装顺序是硬约束，见 [engine_4_entry_protocol.md](engine-4-entry-protocol.md)：

1. `entry.py` 顶层仅导入 `ChannelBreakerTripped`（`channel_breaker.py` 顶层只 `import sys`、`threading`），不把 `pydantic-ai` 拉进入口，保证 `doctor` 动作能诊断「依赖缺失/损坏」而不是入口自己 `ImportError` 崩溃。
2. `action_generate` 先调用 `install_channel_breaker(payload["emptyStreakLimit"], payload.get("historyCompactionKeep", 3))`。必须在任何 `PydanticAIBackend` 实例化之前完成，因为模型对象在 `PydanticAIBackend.__init__` 里就由 `create_fallback_models` 建好，晚于此刻的 patch 对已建对象无效。
3. 全量轮安装 `full_parallel_runtime.install_full_runtime()`；增量轮（`is_update=True`）再安装 `fsoft_runtime.install_incremental_runtime()`。
4. 之后才创建 `CLIDocumentationGenerator` 并调用 `adapter.generate()`。

## 第一部分：模型通道空产出熔断（`channel_breaker.py`）

### 问题背景与两个放大器

上游模型有时返回 HTTP 200，却只有 `usage` 与 `finish`，既无正文也无工具调用。`pydantic-ai` 把它视为「这一轮模型没说话」，按 `max_output_retries`（默认 3）原地重试，每次都携带全量 `message_history`。真机 `job-mw80h05t-2` 中，#107–#158 是同一叶子连续 52 次请求且 `inputTokens` 恒为 74,817；#159–#185 是 27 次三空响应分散在多个叶子上。

两个放大器把单轮故障放大成额度黑洞：

1. `max_output_retries` 是 **per-run** 的：同一上游故障轮到每个叶子，各自烧满一份重试预算，跨叶子不共享。
2. 引擎里大量 `except Exception` 把叶子失败记成 error 后继续下一个叶子（`updater/orchestrator.py:425-427`、上游 `leaf_agent.py:140-145`、`full_parallel_runtime.py` 的 `_run_module`、`fsoft_runtime.py` 中 `isolated` 的异常捕获），而 `orchestrator.py:432-438` 的 Step 6.1 还会对缺页再跑一次 generate。同一故障因此被逐叶子重复燃烧。

### 为什么选 `Model.request` 作为唯一计数出口

补丁选择在所有 agent 调用的公共出口——`Model.request`——计数空产出，而不是在桥或 agent 循环里做：

- **跨叶子共享**：进程内所有 `PydanticAIBackend` 共用同一个 `ChannelBreaker` 实例，突破 pydantic per-run 重试预算的限制。
- **更早止血**：停在第 N 次，而不是等 pydantic 重试到上限（N+1 次）再失败。
- **零后续成本**：熔断后每个后续调用在入口即抛，一个 token 都不发给上游。
- **账本不丢**：`GuardedModel` 包在 `UsageModel` 外层而非替换它，逐请求用量记账继续生效，熔断后 `_salvage` 可从账本补出真实花费。

此外，聚类与 super-grouping 走裸 `call_llm`（同步 OpenAI 直连），不经过 `GuardedModel`，所以 `install()` 同时遍历 `sys.modules` 替换 `llm_services.call_llm` 的所有绑定，形成第二条受保护通道。

### 衰减计数语义与产出判定

`ChannelBreaker` 是进程级压力计数器，由 `threading.Lock` 保证计数与熔断检查-置位的原子性（`cluster_modules` 用 `ThreadPoolExecutor` 并发跑多批次 `call_llm`）：

- `note(produced=True)`：`streak = max(0, streak - 1)`；
- `note(produced=False)`：`empty_total += 1`，`streak += 1`，更新 `max_streak`；若 `limit > 0` 且 `streak >= limit`，置 `tripped=True` 并抛 `ChannelBreakerTripped`；
- `trip(reason)`：桥侧先熔断时直接置位并抛同一异常；
- `note_compaction(blocks)`：累计历史压缩替换块数，供面板展示节省效果；
- 计数维持 `call_total`、`empty_total`、`max_streak` 等现场证据。

**为什么不是「有产出即清零」**：并行写作（`moduleConcurrency > 1`）时一个叶子坏掉、其他叶子正常写，健康流量会不断把故障计数冲回 0，熔断永不触发——实测 A 连空 6 次、B 正常 6 次交替时 `max_streak` 只有 2。衰减语义下，空产出与正常产出 1:1 交替时计数原地踏步，故障占比过半就持续上涨直至熔断；通道真恢复（持续有产出）时照样归零，不会误判已好转的上游。

产出判定由 `_produced(response)` 完成：扫描 `response.parts` 的 `part.part_kind` 是否属于 `_PRODUCING_KINDS = {"text", "tool-call", "builtin-tool-call"}`，其中 `text` 且 `content` 为空串的 `TextPart` 不算产出；只吃 `reasoning` 的响应算空产出（它既不能让引擎写文章，又已经计费）。用字符串 `part_kind` 而非 `isinstance`，是因为 part 类在 `pydantic-ai` 各版本间会改名/搬家，而 `part_kind` 是跨版本稳定的协议字段。

### `ChannelBreakerTripped` 为什么必须继承 `BaseException`

引擎中吞异常的路径写的都是 `except Exception`：若不特殊处理，熔断异常会被解释成「这页无需改动」，整轮照样报 `done`，空产出故障被彻底掩盖。继承 `BaseException` 使它能穿过这些捕获点直达 `entry.py::action_generate` 的 `except ChannelBreakerTripped`，由 `_salvage` 翻成契约终态 `partial` + blocker kind `model-channel-tripped`（登记在 `lib/engine/contract.js` 的 `BLOCKER_KINDS`），并保留已写文章与真实 usage。若一篇都没写出，`_salvage` 仍退回 `failed`。

### `install()` 的补丁面与快速失败护栏

`install(empty_streak_limit, compaction_keep=3)` 返回本轮唯一的 `breaker`，执行两类替换：

1. **`GuardedModel(WrapperModel)` + `create_fallback_models` 工厂**：
   - `limit = int(empty_streak_limit)` 无缺省值：`native-run.js` 恒下发该值（关闭熔断时为 0，缺省为 3），传不进来就是协议对不上，直接让 `int(None)` 抛错。
   - 工厂**不再包 `FallbackModel`**：上游 `FallbackModel(main, fallback, fallback_on=(ModelAPIError, UnexpectedModelBehavior))`，而本插件恒设 `fallback_model == main_model`，主模型重试到上限抛 `UnexpectedModelBehavior` 会切回同一个模型、同一条桥、同一个上游再烧一遍，零容错纯双倍成本。
   - 若 `config.fallback_model != config.main_model` 则直接 `raise RuntimeError`，拒绝启动（非同源 fallback 必须也被熔断层包住，属于另一份设计）。
   - `GuardedModel.request` 顺序为：熔断位检查 → 历史压缩 → `self.wrapped.request(...)` → `ModelHTTPError` 检查 → `_produced(response)` 记账。历史压缩调用 `history_compaction.compact_messages(messages, compaction_keep)`，只改本次请求的消息列表，不改 agent 持有的 `message_history`；`compaction_keep < 0` 关闭压缩。
2. **`guarded_call_llm` 替换 `llm_services.call_llm`**：
   - 熔断后入口即 `breaker.trip(...)`；捕获到 `code == "empty_response_breaker"`（`BRIDGE_TRIP_CODE`）时升级为本进程熔断，兼容 `exc.code`、`exc.body["code"]`、`exc.body["error"]["code"]` 三种 openai SDK 异常形态。
   - 正常返回时按 `bool(text and str(text).strip())` 记账（`limit > 0` 才计，避免关闭熔断时多余操作）。

两处替换都**遍历 `sys.modules`** 查找持有原函数对象的模块并统一改写，因为 `from X import f` 在导入时就复制了引用（`pydantic_ai_backend.py:30`、`agent_tools/generate_sub_module_documentations.py:10` 都这么导）；只改定义处会漏掉调用点。若任一替换 `patched` 列表为空，立即 `raise RuntimeError`，拒绝静默继续。

### 与 Node 侧桥的协同熔断

`lib/engine/llm-bridge.js::startLlmBridge` 用同样的衰减语义计数空产出（正常任务最大游程 1，故障任务连续 27 次，阈值 3 无过渡带），并先于引擎熔断。桥在拒绝时返回 HTTP **400** 且 `error.code = "empty_response_breaker"`（定义在 `BRIDGE_TRIP_CODE`）：

- openai SDK 的 `_should_retry` 只对 408/409/429/≥500 返回 True，400 是它唯一不重试的 4xx；
- 503 落入 ≥500 会被 SDK 重试，又被 pydantic-ai 归成 `ModelUnavailableError` 命中 `fallback_on`，形成三重放大。

桥先到阈值时，`GuardedModel.request` 捕获 `ModelHTTPError` 检查 `provider_error_code == BRIDGE_TRIP_CODE`，或 `guarded_call_llm` 检查异常码，统一调用 `breaker.trip(...)` 升级为本进程熔断。`native-run.js::runNativeJob` 的 `emptyStreakLimit` 与 `historyCompactionKeep` 被同源下发给桥与 Python 入口，防止两侧阈值漂移造成「引擎认为通道健康、桥已全部拒绝」的窗口。

```mermaid
sequenceDiagram
  participant NR as native-run.js::runNativeJob
  participant BR as llm-bridge.js
  participant EN as entry.py::action_generate
  participant CB as channel_breaker.py
  participant FS as FSoft agent / call_llm

  NR->>BR: startLlmBridge(emptyStreakLimit)
  NR->>EN: 请求包含 emptyStreakLimit / historyCompactionKeep
  EN->>CB: install(emptyStreakLimit, historyCompactionKeep)
  CB->>CB: 遍历 sys.modules 替换 create_fallback_models / call_llm
  EN->>FS: adapter.generate()
  loop 每次模型调用
    FS->>BR: /v1/chat/completions（占位 key）
    BR-->>FS: 200（有正文/工具调用）或 200（空产出）
    FS->>CB: GuardedModel.request / guarded_call_llm
    CB->>CB: 衰减 note(produced) 与 compact_messages
  end
  alt 桥侧先达阈值
    BR-->>FS: 400 empty_response_breaker
    FS->>CB: ModelHTTPError / SDK 异常
    CB->>CB: trip() 升级为本进程熔断
  else 引擎侧先达阈值
    CB->>CB: note(False) 中 streak >= limit
  end
  CB-->>EN: ChannelBreakerTripped(BaseException)
  EN->>EN: except ChannelBreakerTripped → _salvage()
  EN-->>NR: result(partial, model-channel-tripped, 真实 usage)
```

## 第二部分：增量 Step 5 隔离并行与叶子级断点（`fsoft_runtime.py`）

### 设计目标与安装机制

上游把所有叶子放在同一个 `docsDir` 里串行执行。`fsoft_runtime.py` 给每个叶子独立的工作副本，并行完成模型调用，再按原顺序合并真实页面变化；同一页被多个叶子修改时，后序叶子在**已经合并的现场**串行重跑。这既保留串行语义，也不必把保守写集里共同出现的 `overview` 当成全局串行锁。

`install_incremental_runtime()` 只替换 `IncrementalUpdater._run` 的 Step 5，其余增量主流程仍执行上游原文：

- 幂等护栏：若 `IncrementalUpdater._run.__dsh_runtime__` 为真直接返回。
- 源码锚点：`_STEP5_START = "    # ---- Step 5: sequential leaf agents\n"`，`_STEP5_END = "    # ---- Step 6.1: generate any page still missing"`；用 `textwrap.dedent(inspect.getsource(current))` 取源码并定位。找不到锚点即 `raise RuntimeError("FSoft IncrementalUpdater Step 5 源码锚点不匹配，拒绝安装运行时适配")`，不会静默退回另一套算法。
- 替换体仅两行核心逻辑：`self._dsh_graph_diff = diff` 与 `await _dsh_run_leaf_agents(self, reports, new_tree, new_graph, leaf_nodes, ref_index)`；在 `vars(__import__(IncrementalUpdater.__module__, fromlist=["*"]))` 的命名空间里注入 `_dsh_run_leaf_agents = run_leaf_agents` 后 `exec(compile(...))`，把新 `_run` 标上 `__dsh_runtime__ = True` 并回写。

### `run_leaf_agents` 的入口编排

`run_leaf_agents(updater, reports, new_tree, new_graph, leaf_nodes, ref_index)` 是安装后的 Step 5 入口，也是公开 seam：

1. `active_set(reports)` + `order_active(active, new_tree, new_graph)` 计算活跃叶子顺序。
2. 整仓模式（`updater.whole_repo`）且活跃单元多于 1 时，把顺序折叠成单个 overview 运行（优先 `(P.OVERVIEW_STEM,)`），并在 `record.detector_notes` 记下折叠说明。
3. 调用 `adopt_tree_coverage(updater, new_tree, new_graph)` 补齐未归属文件（见下文）。
4. `await run_leaf_order(...)` 执行排序后的叶子。

### `run_leaf_order`：隔离并行、冲突判定与串行重跑

`run_leaf_order` 是适配器与测试共用的公开 seam，核心流程如下：

**准备阶段**：`T.leaf_dependents(new_tree, new_graph)` 求叶子依赖，`inverse(ref_index or {})` 建反向引用索引，写 `rec.active`（每叶子的 `leaf/page/mode/order`）供账本与面板使用。`_signature` 以 `ADAPTER_VERSION`、`updater.record.revision`、去除 `resume` 后的 options、`new_tree`、`new_graph`、`order` 经 `_canonical` 归一后做 SHA-256，作为断点签名；`_load_completed` 仅在 `opts.extra["resume"]` 为真时读取 `dsh_leaf_checkpoint.json`。并发度 `limit = max(1, min(int(opts.extra.get("moduleConcurrency", 1)), 8))`。每个任务预先算出 `roles = updater._write_roles(...)` 与 `component_ids`（整仓模式下取全部 `leaf_nodes` 中存在于 `new_graph` 的组件），并写 `report.leaf_path`。

**隔离执行 `isolated(task)`**：

- 在 `os.path.dirname(updater.docs_dir)` 下的临时目录 `dsh-codewiki-leaves-*` 中，为索引 `index` 建工作副本 `shutil.copytree`，忽略 `CHECKPOINT_FILENAME` 及其 `.*` 临时文件；记录 `workspace_baseline = P.page_hashes(workspace)`。
- 复制 `updater.config` 并把 `config.docs_dir` 指向该工作副本；新建独立 `UpdateRecord(options=rec.options, revision=rec.revision)` 与深拷贝 `task_tree`。
- 构造 `LeafAgentRunner(config, updater.backend, workspace, new_graph, task_tree, getattr(updater, "_dsh_graph_diff", None), updater.opts, task_record)`；整仓模式用 `_WholeRepoReport(report, P.OVERVIEW_STEM)` 包装目标。
- `except Exception` 只把失败记进 `task_record.errors` 与日志（注意 `ChannelBreakerTripped` 是 `BaseException`，不会被吞掉，会向上穿透到 `entry.py` 收口）。
- 返回 `task_record`、真实页面变化 `changes = _page_changes(workspace_baseline, workspace)` 以及 `task_tree != new_tree`（模块树是否被叶子改写）。

**按批合并（每批 `limit` 个任务）**：用 `asyncio.gather` 并发跑批内未完成的任务，再**严格按 `batch` 原顺序**逐个合并，维护 `claimed` 已认领页面集合：

- 若 `key in completed`（断点恢复）：仅把该叶子记录的 `pages_written` / `pages_removed` 并入 `claimed`，跳过执行。
- 若 `conflict = bool(changes & claimed) or tree_changed` 为真：丢弃隔离分支的页面结果，但把 `calls` 与 `detector_notes`（追加 `isolated attempt discarded: page conflict or module-tree mutation; rerunning serially`）合并进主 `rec`，保证模型调用仍计入本轮账本；随后在主 `updater.docs_dir` 上用 `LeafAgentRunner` **串行重跑**该叶子，把增量记录与写集并入 `completed[key]`。
- 若无冲突：`_apply_page` 逐页把工作副本中变化的页面复制/删除到主 `updater.docs_dir`，`_merge_delta(rec, _delta(task_record))` 合并 `_RECORD_LISTS`（`calls`、`verdicts`、`pages_written`、`pages_removed`、`write_set_violations`、`detector_notes`、`errors`）与 `write_sets`，写入 `completed[key]`。
- 每处理完一个叶子即 `write_checkpoint(updater.docs_dir, signature, completed)`；全部结束后 `clear_checkpoint`，`finally` 中 `shutil.rmtree(workspaces, ignore_errors=True)` 清理临时目录。

```mermaid
flowchart TD
  START["run_leaf_agents"] --> ACT["active_set + order_active"]
  ACT --> WR["whole_repo 且 len(order)>1 → 折叠为单个 overview"]
  ACT --> COV["adopt_tree_coverage"]
  WR --> COV
  COV --> PREP["run_leaf_order：算 roles / component_ids / signature"]
  PREP --> LOAD["_load_completed（resume 时读 dsh_leaf_checkpoint.json）"]
  LOAD --> BATCH["按 limit 分批"]
  BATCH --> GATH["asyncio.gather 并发跑批内 pending 的 isolated()"]
  GATH --> LOOP["按原顺序逐任务合并"]
  LOOP --> DONE{"key 已在 completed?"}
  DONE -->|"是"| CLAIM["claimed 并入已写/已删页 → 跳过"]
  DONE -->|"否"| CONF{"changes 与 claimed 相交<br/>或 tree_changed?"}
  CONF -->|"是：冲突"| DISC["保留 calls/detector_notes<br/>丢弃页面结果"]
  DISC --> SER["在主 docsDir 串行重跑 LeafAgentRunner"]
  SER --> CKPT["completed[key] + write_checkpoint"]
  CONF -->|"否"| APPLY["_apply_page 合并真实页面变化 + _merge_delta"]
  APPLY --> CKPT
  CLAIM --> CKPT
  CKPT --> MORE{"还有批次?"}
  MORE -->|"是"| BATCH
  MORE -->|"否"| CLEAR["clear_checkpoint + 清理 workspaces"]
```

### 叶子级断点与签名失配恢复

`checkpoint_path(docs_dir)` 指向 `docs_dir / "dsh_leaf_checkpoint.json"`，`ADAPTER_VERSION = 2`。`write_checkpoint` 写 `{version, signature, completed}`：使用 `os.getpid()` 与 `time.time_ns()` 命名的 `.tmp` 临时文件，`flush()` + `os.fsync()` 后 `os.replace()` 原子替换，避免中断留下半截 JSON。

`_load_completed(updater, signature)` 的恢复语义：

- `resume` 未开或断点文件不存在：返回 `{}`，全量执行叶子。
- `version` 或 `signature` 匹配：按 `int(key)` 排序，用 `_merge_delta` 把每个已完成叶子的记录逐条追加进 `updater.record`，返回 `completed`；日志记「从增量断点恢复 N 个已完成叶子」。
- **签名失配**：必须提供 `opts.extra["resumeBaselineDocsDir"]` 且为已存在目录，否则 `raise RuntimeError("增量断点签名已变化，且没有可恢复的受管基线，拒绝混用旧现场")`；匹配时先保留断点文件字节，删除 `updater.docs_dir`，从受管基线 `copytree` 恢复现场后写回断点文件，记警告日志并返回 `{}` 重跑全部叶子。基线路径由 `native-run.js` 在 `resume` 时经 `nativeState.stateDocsDir(...)` 下发。

### `adopt_tree_coverage`：补挂未归属文件

上游 Step 2 的 repair 只处理本轮 `diff.added`，历史遗留文件不会自己回到 `module_tree.json`；而上游 Step 6.1 每次都要按全量组件校验叶子归属，因此缺失归属会让覆盖校验永远失败。`adopt_tree_coverage` 把组件按上游规则补挂到最近的已有叶子，不改变任何已写页面；`whole_repo` 模式直接跳过。

关键实现约束：必须以**磁盘最新树**（而非 Step 4 的 `new_tree` 快照）为基准，因为盘上可能已有本仓库历史轮次写下的更多节点；补挂结果要用 `full_parallel_runtime.write_tree_exclusive` 在 `_TREE_LOCK` 内做「读 → 改 → 覆盖写」，不能走 `save_json` 的 `_merge_tree` 合并语义——旧值是新值的真子集时，合并会被叶子判据当成「两个分支分给不同组件」而抛错。补挂委托 `tree_coverage.adopt_unowned_files`，失败只记 `detector_notes` 与警告日志，不让整轮增量崩掉；成功则记「补齐 N 个未归属文件到已有叶子」。

```mermaid
sequenceDiagram
  participant EN as entry.py::action_generate
  participant FS as fsoft_runtime.py
  participant UP as IncrementalUpdater._run
  participant LR as LeafAgentRunner
  participant CK as dsh_leaf_checkpoint.json
  participant BR as channel_breaker.py

  EN->>FS: install_incremental_runtime()
  FS->>UP: 源码锚点定位 Step 5 → exec 替换 _run
  EN->>UP: adapter.generate() 内调用 _run
  UP->>FS: run_leaf_agents(...)
  FS->>FS: adopt_tree_coverage（write_tree_exclusive）
  FS->>CK: _load_completed（校验 version + signature）
  loop 每批 limit 个叶子
    FS->>LR: isolated() 在独立 workspace 并行 run()
    alt 通道熔断
      LR->>BR: 模型请求命中熔断
      BR-->>EN: ChannelBreakerTripped（穿透 isolated 的 except Exception）
    end
    FS->>FS: 按原序判定冲突与合并页面
    FS->>CK: write_checkpoint(signature, completed)
  end
  FS->>CK: clear_checkpoint
  FS-->>UP: Step 5 完成，继续上游 Step 6.1
```

## 配置、依赖与失败护栏

### 相关配置项

| 配置键 | 来源与默认值 | 在本模块中的作用 |
| --- | --- | --- |
| `emptyStreakLimit` | `index.js::Config` 默认 `3`（0–20，0 = 关闭）；`runNativeJob` 同值下发桥与 Python | `ChannelBreaker.limit`，熔断阈值；下标取值，缺失即协议错误 |
| `historyCompactionKeep` | `index.js::Config` 默认 `3`（-1 = 关闭）；入口用 `payload.get(..., 3)` 兼容热重载窗口 | 传给 `compact_messages`，保留最近 N 次整篇文件读 |
| `moduleConcurrency` | `index.js::Config` 默认 `0`（跟随 `maxConcurrency`，1–8） | `run_leaf_order` 的批大小 `max(1, min(..., 8))` |
| `updateOptions.extra.resume` | `native-run.js` 增量决议下发 | 启用断点恢复与 `_load_completed` |
| `updateOptions.extra.resumeBaselineDocsDir` | `native-run.js` 在 `resume` 时由 `nativeState.stateDocsDir(...)` 下发 | 断点签名失配时的受管基线恢复源 |
| `updateOptions.extra.moduleConcurrency` | `native-run.js` 下发 | `IncrementalUpdater` 侧的并发设置来源 |
| `nativeEnginePython` / `nativeEngineEntry` | `cordis.patch.yml` 注释与 `index.js::Config` | 决定执行这些补丁的 venv 解释器与入口脚本 |

`tools/fsoft-engine/setup-env.sh` 用 `--no-deps` 安装冻结快照、`pip check` 验证闭合、editable 安装 FSoft 源码并做 import 冒烟；这些补丁依赖的 `pydantic_ai`、`codewiki.src.be.llm_services`、`codewiki.src.be.updater` 与 `history_compaction` / `full_parallel_runtime` / `tree_coverage` 都在该闭合环境里就位。

### 设计红线

1. **入口顶层零重依赖**：`channel_breaker.py` 顶层只 `import sys`、`threading`；`pydantic-ai` 与 `codewiki` 导入全在 `install()` 内，保护 `doctor` 的依赖诊断能力。
2. **同源阈值、同源熔断**：桥与引擎的 `emptyStreakLimit` 由 `native-run.js` 一处下发；桥返回 400 + `empty_response_breaker`，两侧互相识别而不是各算各的。
3. **熔断异常必须穿透**：`ChannelBreakerTripped` 继承 `BaseException`，只允许 `entry.py::action_generate` 收口；`isolated()` 的 `except Exception` 不得捕获它。
4. **补丁未生效即拒绝启动**：`create_fallback_models`、`call_llm` 任一绑定找不到，或 `IncrementalUpdater._run` 的 Step 5 源码锚点不匹配，均立即抛错，不静默降级。
5. **写集封闭与顺序语义**：隔离分支只在无页面冲突且未改模块树时合并页面；冲突分支丢弃页面结果但保留调用账本，并在已合并现场串行重跑。
6. **断点不混用旧现场**：签名失配且无受管基线时拒绝启动，避免用旧 `docsDir` 与旧断点拼出错误增量。

## 与其他模块的关系

- 父模块总览：[engine_4.md](engine-4.md)（薄入口、产物校验与运行时补丁的整体分层）。
- 协议入口与终态翻译：[engine_4_entry_protocol.md](engine-4-entry-protocol.md)（`entry.py::action_generate` 调用本模块两个 `install`，并捕获 `ChannelBreakerTripped` 走 `_salvage`）。
- 产物层：[engine_4_output_validation.md](engine-4-output-validation.md)（`proofread.js` 的语义校对在引擎返回之后执行，熔断轮同样要过质量门与死链校对）。
- 跨进程契约与模型桥：[engine_2.md](engine-2.md)（`contract.js` 的 `BLOCKER_KINDS` 含 `model-channel-tripped`，`llm-bridge.js` 提供 400 `empty_response_breaker` 与同语义衰减计数）。
- 原生调度与受管状态：[engine_3.md](engine-3.md)（`native-run.js::runNativeJob` 统一下发阈值、并发度与 `resumeBaselineDocsDir`；`native-state.js` 提供受管基线）。
- 上游协议与落地：[engine.md](engine.md)（`runEngine` 协议读写与超时/静默裁决、`apply-plan.js` 产物落地）。
- 共享 Python 运行时与分析平台：[Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md](engine-5.md)（`history_compaction.py::compact_messages`、`full_parallel_runtime.py::write_tree_exclusive`、`tree_coverage.py::adopt_unowned_files`、`quality-gate.js`）。
- 宿主扩展 UI 与命令控制：[Extension_UI,_Command_Controller,_and_Host_Integration.md](extension-ui-command-controller-and-host-integration.md)（消费进度与 blocker 文案、提供取消信号来源）。
