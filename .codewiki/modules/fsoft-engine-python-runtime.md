---
title: FSoft_Engine_Python_Runtime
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
fsoft_page: Documentation_Production_and_FSoft_Engine_Runtime/FSoft_Engine_Python_Runtime.md
---
# FSoft_Engine_Python_Runtime

## 简介与职责

`FSoft_Engine_Python_Runtime` 是 FSoft 原生文档引擎（Python 包 `codewiki`）与 DSH 插件宿主（Node.js）之间的**进程内适配层**，位于 `lib/engine/python/`。它**不实现**依赖图构建、模块聚类、文章写作或增量 diff 算法——这些全部由 vendored 的 FSoft 引擎 `CLIDocumentationGenerator` 完成。本模块只解决「如何安全、可观测、可中断、可续跑地驱动 FSoft」这一类边界问题：

1. **协议入口**：`entry.py` 把 stdin 上的一行 JSON 请求（`doctor` / `generate` / `update` / `cancel`）翻译成一次 FSoft 调用，把 stdout 严格独占为 JSON-lines 协议流（`hello` / `progress` / `result`），并把引擎的异常与终态翻译成 `EngineResult` 契约。
2. **进度桥接与观测**：`stage_map.py` 将 FSoft 的 5 段 `ProgressTracker` 映射为 Node 侧 9 段契约（上限 90%）；`entry.py` 通过替换 tracker 方法、旁路 logger handler 与 10 秒心跳线程，把「已写篇数」「正在写哪个模块」「引擎是否僵死」持续推给面板。
3. **模型通道熔断**：`channel_breaker.py` 以运行时补丁的方式在 `Model.request` 与 `call_llm` 出口统计空产出压力，跨叶子共享预算，连续空产出 / 桥侧熔断 / 真 429 限流时抛 `BaseException` 子类 `ChannelBreakerTripped` 穿过引擎的 `except Exception` 吞异常路径，整轮止损。
4. **增量续跑适配**：`fsoft_runtime.py` 冻结首轮增量计划并追加叶子粒度进度，支持在 `resume=True` 时不还原目录、不重放 Step 0–4 的现场续跑；`tree_coverage.py` 把依赖图里未归属的文件补挂到最合适的叶子，避免增量校验永久失败。
5. **源码分析面与独立检索**：`source_surface.py` 是「什么算这个项目的源码」的唯一排除清单定义处；`search_index.py` 提供只读源码、只输出检索 JSON 的独立分析入口，不进入 Wiki 生成管线。

上游编排与契约消费位于 [FSoft_Engine_JS_Runtime](fsoft-engine-js-runtime.md)，环境构建与依赖锁定见 [Build,_Packaging,_and_Configuration](build-packaging-and-configuration.md)，工作区检索消费方见 [Workspace_Search_and_Indexing](workspace-search-and-indexing.md)。

## 架构总览

```mermaid
flowchart TB
  subgraph Node["Node 侧宿主（FSoft_Engine_JS_Runtime）"]
    NR["native-run.js :: runNativeJob<br/>裁决链与增量决议"]
    BR["llm-bridge.js :: startLlmBridge<br/>127.0.0.1 loopback 模型桥"]
    CL["client.js :: runEngine<br/>JSON-lines 协议读写与超时/静默检测"]
    CT["contract.js<br/>ENGINE_STAGES / EngineResult"]
  end

  subgraph Py["FSoft_Engine_Python_Runtime"]
    EP["entry.py :: main / handle_request<br/>协议守卫 + 动作分发 + 终态翻译"]
    SM["stage_map.py<br/>5 段 → 8 段映射与百分比"]
    CB["channel_breaker.py :: ChannelBreaker<br/>模型通道空产出熔断补丁"]
    SS["source_surface.py<br/>源码排除清单"]
    FR["fsoft_runtime.py<br/>冻结计划 + 现场续跑"]
    TC["tree_coverage.py<br/>未归属文件补挂"]
    SI["search_index.py :: main<br/>独立检索分析入口"]
  end

  subgraph FSoft["vendored FSoft 引擎（codewiki）"]
    GEN["CLIDocumentationGenerator<br/>依赖图 / 聚类 / 文章写作 / 增量"]
    UPD["IncrementalUpdater<br/>Step 5-6 叶子执行"]
    LEAF["LeafAgentRunner"]
    MOD["PydanticAIBackend / call_llm"]
  end

  NR -->|"spawn + 一行 JSON payload"| CL
  NR -->|"随机占位 key / 环境变量"| BR
  CL <-->|"stdout: hello/progress/result<br/>stdin: request"| EP
  BR <-->|"HTTP /v1/chat/completions"| MOD
  EP --> SM
  EP --> SS
  EP -->|"install(emptyStreakLimit)"| CB
  EP -->|"update 且 resume"| FR
  EP --> GEN
  CB -.->|"运行时 monkey patch"| MOD
  FR -.->|"wrapped_run / progress tap"| UPD
  FR -.->|"wrapped_init / tapped_run"| LEAF
  FR --> TC
  GEN --> UPD
  UPD --> LEAF
  LEAF --> MOD
  SI --> SS
  SI --> GEN
  CT -.->|"契约版本 3 / 阶段枚举对账"| SM
```

### 关键设计边界

- **stdout 一开始就被接管**：`entry.py` 在 `import codewiki` **之前**把 `sys.stdout` 替换为 `_ProtocolOnly` 守卫对象，所有普通 `write` / `flush` 改道 `stderr`，只有 `emit()` 能写入保存下来的 `_REAL_STDOUT`。原因是 FSoft 内部大量 `print` / `click.secho` / `print_banner`，且 click 8.5 会缓存 text stdout 包装器，事后替换拦不住已缓存的引用。
- **不读本机凭证库**：刻意绕开 `ConfigManager`（会读 `~/.codewiki/config.json` 或系统 keyring），模型通道完全来自 Node 注入的进程环境变量 `CODEWIKI_BASE_URL`、`CODEWIKI_API_KEY`、`CODEWIKI_MAIN_MODEL`、`CODEWIKI_CLUSTER_MODEL`；密钥只活在进程环境里，错误信息也只提「环境变量」而不打印值。
- **退出码只表达进程层**：`main()` 恒返回 0，协议破坏也以 `failed result` 行表达，语义以最后一条 `result` 为准（与 `client.js` 的 `runEngine` 约定一致）。`KeyboardInterrupt` 仍尽量补发一条 `cancelled` 终态。
- **UTF-8 三道防线**：`entry.py` 顶层把 stdin/stdout/stderr 钉成 UTF-8（stdout/stderr 用 `errors="replace"`，stdin 保持 `strict`），并给 `subprocess.Popen.__init__` 打默认编码补丁（`_popen_init_utf8`），解决 Windows 下 cp936/gbk 导致中文路径请求乱码与 FSoft 内部 `text=True` 读 `git rev-parse` 崩溃的问题。
- **依赖延迟导入以保住 doctor**：`channel_breaker.py` 顶层只 `import sys` / `threading`，`ChannelBreakerTripped` 在 `entry.py` 顶层引入供 `except` 子句解析，而 pydantic-ai / openai / codewiki 的导入全部推迟到 `install()` 内。这样 pydantic 装坏时 `doctor` 动作仍能报出可机读的 `engine-deps`，而不是入口直接 `ImportError` 崩溃。

## 跨进程协议与数据流

```mermaid
sequenceDiagram
  participant NR as native-run.js
  participant CL as client.js
  participant EP as entry.py
  participant CB as channel_breaker.py
  participant GEN as CLIDocumentationGenerator
  participant BR as llm-bridge.js

  NR->>CL: runEngine(action, payload, emptyStreakLimit, requestLimit, language, resume)
  CL->>EP: stdin 一行 JSON + EOF
  EP-->>CL: hello (protocolVersion=1, engine=fsoft-native)
  EP->>CB: install(emptyStreakLimit)，必须在 adapter 实例化前
  EP->>GEN: CLIDocumentationGenerator(...)，bridge_progress 替换 tracker
  loop FSoft 五段进度 / 10s 心跳
    GEN-->>EP: start/update/complete_stage
    EP-->>CL: progress (contractVersion=3, stage, percent, writtenCount, detail)
    CL-->>NR: onProgress(p) → bridge.setStage(p.stage)
  end
  GEN->>BR: 模型请求（经 GuardedModel / guarded_call_llm）
  alt 连续空产出 / 桥侧 400 empty_response_breaker / 真 429
    CB-->>EP: raise ChannelBreakerTripped (BaseException)
    EP-->>CL: result(partial, engine-model, usage=_usage_of_ledger)
  else 正常结束 / SystemExit(0) / 普通异常
    GEN-->>EP: job 或异常
    EP-->>CL: result(done|partial|failed|cancelled, artifacts, updateOutcome)
  end
  CL-->>NR: EngineResult + protocolViolations + stderrTail
```

请求体支持**平铺**（`{requestId, action, ...payload}`，契约与 `client.js` 的标准形状）与嵌套 `payload` 两种形状，顶层平铺优先；`handle_request()` 将二者合并后分发给 `action_doctor` 或 `action_generate(is_update=(action == "update"))`。`cancel` 是控制面动作，不返回 `EngineResult`，立即应答 `{"cancelled": true}`；真正的取消由 Node 侧 `process-tree.js` 杀进程树完成。

## 子模块概览

### [FSoft_Engine_Python_Runtime_entry_and_channel_guard](fsoft-engine-python-runtime-entry-and-channel-guard.md)

协议入口、进度桥接与模型通道熔断。`entry.py` 负责协议守卫、doctor 环境可信性检查、模型配置组装、进度/心跳/detail 探针以及全部终态分类与抢救（`_salvage`）；`stage_map.py` 提供纯函数的五段→八段映射、权重与百分比计算；`channel_breaker.py` 以进程级衰减计数实现跨叶子共享的空产出熔断，并关闭 openai SDK 自身重试、去除同源 `FallbackModel`、`guarded_call_llm` 覆盖聚类直连通道。详见该子模块文档。

### [FSoft_Engine_Python_Runtime_incremental_adapters](fsoft-engine-python-runtime-incremental-adapters.md)

增量更新适配层。`fsoft_runtime.py` 通过包装 `IncrementalUpdater.run` 与 `LeafAgentRunner.run` 冻结首轮执行计划（`dsh_leaf_plan.json`）、追加叶子进度（`dsh_leaf_progress.jsonl`）、基线页快照与残留半成品清理，实现 `resume=True` 时的现场直跑；`tree_coverage.py` 按「同文件 → 同目录 → 邻居多数 → 目录最近邻」规则把依赖图中未被叶子认领的文件补挂到已有叶子。详见该子模块文档。

### [FSoft_Engine_Python_Runtime_source_analysis](fsoft-engine-python-runtime-source-analysis.md)

源码分析面与独立检索。`source_surface.py` 是排除清单（wiki 产物、vendor 目录、孤立 gitlink）的唯一定义处，避免 `from entry import` 时连带触发 stdout 协议守卫；`search_index.py` 是只读的独立检索分析入口，输出调用图 JSON 供工作区索引消费，不参与 Wiki 生成。详见该子模块文档。

## 与系统其他部分的关系

| 协作对象 | 方向 | 说明 |
| --- | --- | --- |
| [FSoft_Engine_JS_Runtime](fsoft-engine-js-runtime.md) | Node → Python | `native-run.js` 决定 `generate`/`update`、水合 `docsDir`、下发 `emptyStreakLimit` / `requestLimit` / `language` / `commitId` / `resume` / `techdocsDir`，并对返回产物做质量门与落地 |
| [LLM_and_OpenAI_Bridge](llm-and-openai-bridge.md) | Python → Node | 通过 loopback HTTP `/v1/chat/completions` 提供模型通道；桥侧熔断码 `empty_response_breaker` 与 `channel_breaker.py::BRIDGE_TRIP_CODE` 同源 |
| [Native_Output_Application_and_Quality_Gate](native-output-application-and-quality-gate.md) | Python → Node | `entry.py` 产出的 `artifacts.stateFiles`、`updateOutcome`、`keptCount/removedCount/unmappedCount` 决定基线能否推进与写集如何落地 |
| [Build,_Packaging,_and_Configuration](build-packaging-and-configuration.md) | 构建 → Python | `tools/fsoft-engine/setup-env.sh` 以 `--no-deps` + 冻结清单安装独立 venv，`pip check` + import 冒烟保证 `doctor` 所检查的依赖闭合 |
| [Workspace_Search_and_Indexing](workspace-search-and-indexing.md) | Python → 工作区检索 | `search_index.py` 产出的 `components` / `calls` / `coverage` JSON 供工作区索引与搜索排序使用 |

## 协议与契约要点速查

- `PROTOCOL_VERSION = 1`，`CONTRACT_VERSION = 3`（与 `lib/engine/contract.js::ENGINE_CONTRACT_VERSION` 同步）；`ACTIONS = ("doctor", "generate", "update", "cancel")`。
- 进度帧字段：`type`, `requestId`, `contractVersion`, `stage`（必须取自 9 段枚举）, `percent`（0–90）, `message`, `writtenCount`, `failedCount`, `totalCount`, `pagesWritten`, `detail`。
- `EngineResult` 终态：`done` / `partial` / `failed` / `cancelled`。`done` 不得带 blockers，`partial` 必须带 blockers，`failed` 必须带 error。
- 心跳 `_HEARTBEAT_SEC = 10.0` 秒，显著小于 `client.js` 的 `silenceMs`；`writtenCount` 按 `(size, mtime_ns)` 指纹差清点，普通帧按 `_WRITTEN_RECOUNT_SEC = 2.0` 秒节流，阶段切换/完成强制重算。
- 熔断语义采用**衰减**而非「有产出即清零」：空产出 +1、有产出 -1（下限 0），避免健康流量把故障叶子的空产出计数冲回 0；阈值由 Node 侧 `emptyStreakLimit` 统一下发，0 表示关闭。
