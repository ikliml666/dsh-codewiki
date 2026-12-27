---
title: 运行时控制模块（root_3_runtime_control）
type: module
source_files:
  - lib/engine/process-tree.js
  - lib/engine/proofread.js
  - lib/engine/python/channel_breaker.py
tags: []
generated_by: fsoft-native
fsoft_page: root_3/root_3_runtime_control.md
---
# 运行时控制模块（root_3_runtime_control）

## 简介

`root_3_runtime_control` 是原生引擎运行期的「控制与止损」层。它不参与文章生成本身，而是围绕**进程生命周期、产物链接修复、模型通道健康度**三个维度，保证一次编译在异常条件下仍能被正确收束——要么干净交付，要么如实失败，绝不留下一半状态或一个悄悄烧 token 的孤儿进程。

本模块由三个彼此独立的组件构成，分别位于 Node.js 侧与 Python 侧：

| 核心组件 | 文件 | 职责 |
| --- | --- | --- |
| `isAlive`（及同文件的 `terminateProcessTree`） | `lib/engine/process-tree.js` | 受管子进程树的存活探测与递归终止 |
| `proofreadPages`（及一组辅助函数） | `lib/engine/proofread.js` | 用模型校对正文里指向不存在页面的跨页链接 |
| `ChannelBreaker` | `lib/engine/python/channel_breaker.py` | 模型通道连续空产出的进程级熔断与历史压缩补丁 |

三者的共同立场是：**不在终态里粉饰问题**。进程杀不干净要报错、校对修不掉就照旧判 partial、模型空产出要跨叶子共享地熔断，而不是让「任务已取消」「本页无需改动」这类假象掩盖真实故障。

## 架构概览

```mermaid
flowchart TB
  subgraph MOD["root_3_runtime_control（本模块）"]
    PT["process-tree.js<br/>isAlive / terminateProcessTree"]
    PR["proofread.js<br/>proofreadPages"]
    CB["channel_breaker.py<br/>ChannelBreaker / install"]
  end

  subgraph NODE["Node.js 编排侧"]
    ENG["engine/client.js::runEngine"]
    QG["quality-gate.js::gateNativeOutput"]
    BR["llm-bridge.js::startLlmBridge"]
    IDX["index.js::cancel / apply"]
  end

  subgraph PY["Python 原生引擎侧"]
    ENT["entry.py::main / action_generate"]
    HCP["history_compaction.py::compact_messages"]
    BACK["PydanticAIBackend / Model.request"]
    CLU["cluster_modules::call_llm"]
  end

  ENG -->|"killTree: timeout/silence/abort/result-grace"| PT
  IDX -->|"取消任务 → AbortSignal"| ENG
  QG -->|"dead-link defects/problems"| PR
  PR -->|"校对后正文重新过门"| QG
  BR <-->|"empty_response_breaker / 空产出同语义"| CB
  ENT -->|"顶层导入，捕获 ChannelBreakerTripped"| CB
  CB -->|"install() 时挂载"| HCP
  CB -->|"patch create_fallback_models"| BACK
  CB -->|"patch call_llm（聚类直连）"| CLU
```

本模块横跨两条执行通道：

- **进程控制与校对**在 Node.js 插件进程内运行，服务于原生引擎的宿主编排（见 [client.js.md](client-js.md)、[index.js.md](index-js.md)）。
- **熔断补丁**以 Python 运行时补丁形式注入原生引擎进程（其运行时文件见 [root_4.md](root-4.md)），并在入口脚本 `entry.py` 顶层被导入。

## 组件一：受管子进程树终止（process-tree.js）

### 为什么单独成层

FSoft 的 Python 引擎会派生自己的子进程（`flake8`、`find`，某些后端还会 fork `claude`/`codex`）。只 `kill` 直接子进程的 pid，孙进程会变成孤儿继续运行——在插件里表现为「任务已取消，但机器上还挂着一个 python 在烧 token」。因此本模块只做「终止」一件事：不启动进程、不处理协议、不碰 stdout，保持小而可测，让任何取消语义的 bug 都集中暴露在这里。

### `isAlive(pid)`（核心组件）

存活探测基于 `process.kill(pid, 0)`：该调用不发送任何信号，只做存在性探测。

- 不抛错 → 活着（僵尸进程也算占用）；
- 抛 `ESRCH` → 已退出；
- 抛 `EPERM` → 进程存在但无权限，仍算活着。

对非整数、非正数 pid 直接返回 `false`。它是 `terminateProcessTree` 全流程中反复使用的判定基元。

### `terminateProcessTree(pid, options)`（同文件导出）

虽未被列入模块树的核心组件清单，但它是本文件真正的终止入口，被 `runEngine` 的 `killTree` 直接调用。返回 `Promise<{ ok, rootAlive, method }>`，其中 `ok=false` 表示根进程在超时后仍存活，调用方应据此报错而不是假装取消成功。

平台差异处理：

| 平台 | 做法 | 说明 |
| --- | --- | --- |
| Windows | `taskkill /T /F /PID <pid>` | `/T` 递归整棵树，`/F` 强制；不加 `/F` 时 GUI / 无控制台进程常收不到信号。返回后等待 1000ms 回收窗口再判定。 |
| POSIX | 先 `SIGTERM -pid`，宽限 `graceMs`（默认 3000ms）后再 `SIGKILL -pid` | 负 pid 表示整个进程组；子进程须由 `detached: true` 启动才有独立进程组，否则退化为只打自身。 |

`waitForDeath` 以 25ms 为步长轮询 `isAlive`；无效 pid 返回 `noop`，已退出返回 `already-exited`。诊断信息通过 `onLog` 回调上报。

### 与 `runEngine` 的协作

`runEngine` 以 `detached: process.platform !== 'win32'` 启动引擎进程（见 [client.js.md](client-js.md)），并在以下四条路径上调用 `terminateProcessTree`：

```mermaid
flowchart LR
  A["runEngine 等待首个终止事件"] --> B{"first.kind"}
  B -->|timeout| T["killTree('timeout')<br/>有产物→partial，否则 failed"]
  B -->|silence| S["killTree('silence')<br/>心跳停摆判卡死"]
  B -->|abort| C["killTree('abort')<br/>标记取消，终态 cancelled"]
  B -->|result-grace| R["killTree('result-grace')<br/>按已收到 result 收尾"]
  T --> K["terminateProcessTree(child.pid)"]
  S --> K
  C --> K
  R --> K
  K --> Z["ok=false → 记录 '根进程仍存活' 日志"]
```

超时与静默（silence）都按「已写篇数」决定交付口径：有产物就 partial 交付以保住成果与推进基线的可能，一篇没写才 failed。静默检测之所以必要，是因为默认 180 分钟超时兜不住「已经卡死」——僵死的引擎会占满整个调度闸门。

## 组件二：跨页死链校对（proofread.js）

### 立场与边界

原生引擎写作时会照着旧版聚类的记忆**编造页面名**（例如写出模块树里根本不存在的 `client_review_console/status_readouts.md`、漏写 `_ui` 后缀的 `settings_and_logs.md`）。质量门如实判 dead-link，于是这些仓库每轮都停在「部分完成」。

本层的立场必须说清楚：**它修的是正文，不是判据**。校对后的正文仍要重新过一遍质量门（见 [root_5.md](root-5.md) 的 `quality-gate.js`），改不掉就照旧判 partial；绝不在渲染期或终态里豁免缺页/死链。它只处理一类问题——跨页链接目标不存在，因为这是唯一能仅凭「本页原文 + 页名清单」就修对的问题；正文事实错误需要读源码，属于重写范畴。

### 组件与数据流

| 函数 | 作用 |
| --- | --- |
| `deadLinkSources(problems)`（导出） | 从质量门 `defects/problems` 里挑出「正文链到不存在的页」的源页。同时认 `kind==='dead-link'`（引擎原始页之间）与 `kind==='article-contract' && issue==='dead-link'`（落地后的 wiki 链接被统一改名）。 |
| `listPageNames(docsDir)`（导出） | 遍历产物目录，返回所有 `.md` 页的 POSIX 排序路径；跳过 `temp/` 与隐藏目录。 |
| `buildProofreadPrompt(...)`（导出） | 构造提示词，同时给出本页原文、真实页名清单、失效目标——只给一侧模型只能靠猜。 |
| `parseProofreadReply(reply)`（导出） | 解析 `<PAGE>...</PAGE>` 段，识别末尾 `NO_CHANGE` 标记。 |
| `missingLinksOf(text, source, knownSet)`（导出） | 计算该页指向不存在页面的链接目标，两种链接形态都认。 |
| `proofreadPages(...)`（核心组件） | 编排单轮校对，最多 `DEFAULT_MAX_PAGES`（6）篇，每篇一次模型请求。 |

```mermaid
flowchart TD
  A["quality-gate 报 defects/problems"] --> B["deadLinkSources(problems)"]
  B --> C["proofreadPages(docsDir, sources, chat, signal)"]
  C --> D["listPageNames(docsDir) → knownSet"]
  D --> E["按页: missingLinksOf(text, source, knownSet)"]
  E -->|"无失效链接"| F["跳过该页"]
  E -->|"有失效链接"| G["buildProofreadPrompt"]
  G --> H["chat(prompt, signal) 单轮生成"]
  H --> I["parseProofreadReply"]
  I --> J{"校验"}
  J -->|"缺 frontmatter"| K["保留原文 + notes"]
  J -->|"失效链接未减少"| K
  J -->|"通过"| L["fs.writeFileSync 写回"]
  L --> M["返回 checked/changed/failed/notes"]
  M --> N["重新过质量门"]
```

### 链接识别的同源约束

`missingLinksOf` 先用 `stripCode`（见 [root.md](root.md) 的 `article-contract.js`）抹掉代码块与行内代码，再用 `scanPageLinks`（见 [root_5.md](root-5.md) 的 `wiki-links.js`）识别两种形态：

- 形如 `[文字](...)`、目标以 `.md` 结尾的相对链接 —— 引擎自己写的相对链接；
- `[[x]]` / `[[x|文字]]` —— wiki 索引语法，词条层同样当引用。

`isExternalTarget` 过滤带 scheme 的外部链接；不带 `.md` 的目标按补后缀再判，任一写法命中已知页即视为有效；`../` 开头的越界目标不纳入。这条判据与质量门同源，避免因「门因 `[[x]]` 判死链、校对却看不见」而白跑一轮。

### 落盘前的硬约束

校对结果写回前必须通过三道检查，任何一道不过都保留原文并把问题留给质量门如实上报：

1. 原文有 frontmatter 时，校对结果不能丢掉 frontmatter；
2. 校对后失效链接数必须**严格少于**校对前；
3. 全程遵守 `AbortSignal`——`signal.aborted` 时立即停止，模型调用异常记入 `failed`。

## 组件三：模型通道空产出熔断（channel_breaker.py）

### 要解决的问题

上游模型返回 200、却只给 `usage` + `finish`（无正文、无工具调用）时，pydantic-ai 会按 `max_output_retries`（默认 3）带全量 `message_history` 原地重试。真机数据里曾出现同一叶子连续 52 次请求、`inputTokens` 恒为 74,817，以及 27 次三空响应分散在多个叶子上。两个放大器让它成为额度黑洞：

- `max_output_retries` 是 **per-run** 的，同一故障轮到每个叶子各烧满一份预算，跨叶子不共享；
- 引擎里到处是 `except Exception`（`updater/orchestrator.py`、`leaf_agent.py`、`full_parallel_runtime.py`、`fsoft_runtime.py` 的 `isolated`），一个叶子失败只记一条 error 就继续下一个，同一故障被逐叶子重烧。

### 核心类 `ChannelBreaker`

```mermaid
flowchart TD
  A["Model.request 出口"] --> B{"breaker.tripped?"}
  B -->|是| C["入口即抛 ChannelBreakerTripped<br/>不发任何请求"]
  B -->|否| D["compact_messages 历史压缩<br/>注记 compacted_blocks"]
  D --> E["wrapped.request(...)"]
  E -->|"ModelHTTPError<br/>provider_error_code == BRIDGE_TRIP_CODE"| F["breaker.trip()<br/>升级为进程级熔断"]
  E --> G["_produced(response)"]
  G --> H["breaker.note(produced)"]
  H --> I{"produced?"}
  I -->|是| J["streak 衰减 max(0, streak-1)"]
  I -->|否| K["empty_total++ / streak++<br/>更新 max_streak"]
  K --> L{"streak >= limit?"}
  L -->|是| F
```

聚类与 super-grouping 不走 `GuardedModel`，而是走 `cluster_modules` 里的裸 `call_llm`（同步 OpenAI 直连）；`install()` 用 `guarded_call_llm` 包裹它，在入口做同样的熔断检查、在异常里识别桥侧熔断码、并在返回后按文本是否非空调用 `breaker.note(...)`（详见下方 `install()`）。

关键设计点：

- **计数位置**：选在所有 agent 调用的公共出口 `Model.request`，计数才跨叶子共享（进程内所有 `PydanticAIBackend` 共用同一个 breaker）；聚类直连通道在 `call_llm` 出口另行计入同一个 breaker。
- **线程安全**：`cluster_modules` 用 `ThreadPoolExecutor` 并发跑多批次 `call_llm`，`note` / `trip` / `note_compaction` 都在 `self._lock`（`threading.Lock`）内更新计数与 `tripped`；`note` 在锁内只记录 `tripped` 与熔断原因，出锁后才抛 `ChannelBreakerTripped`，计数与熔断检查-置位对并发批次原子可见。
- **衰减语义**：空产出 +1、有产出 -1（下限 0），而不是「有产出即清零」。并行写作时一个叶子坏掉、其他叶子正常，清零语义会让健康流量不断把计数冲回 0；衰减语义下 1:1 交替计数持平，故障占比过半才持续上涨，通道真恢复时照样归零。
- **早停**：停在第 N 次而非等 pydantic 重试到上限（N+1 次），熔断后每个后续调用在入口即抛，一分钱不花。
- **异常类型**：`ChannelBreakerTripped` 继承 `BaseException` 而非 `Exception`，才能穿过那些吞掉普通异常的 `except Exception`，到达 `entry.py` 的 `action_generate` 翻成契约终态。
- **产出判定**：`_producing_kinds` 为 `text` / `tool-call` / `builtin-tool-call`；只吃 reasoning 的响应算空；空字符串 `TextPart` 不算产出。用字符串 `part_kind` 而非 `isinstance` 以兼容 pydantic-ai 各版本的类改名。

### `install(empty_streak_limit, compaction_keep=3)`

- `empty_streak_limit` 由 Node 侧（原生运行时）下发，与桥同源同值，`0` 关闭熔断；不设缺省回退值——传不进来就让 `int(None)` 当场抛，暴露协议错配。
- 所有 pydantic 导入都放在 `install()` 内：本模块被 `entry.py` **顶层**导入，而 `entry.py` 的 doctor 动作专门诊断依赖缺失/损坏；顶层拉 pydantic 会让「装坏了」变成入口 ImportError，废掉 doctor 的意义。必须在任何 `PydanticAIBackend` 实例化**之前**调用。
- `GuardedModel(WrapperModel)` 包在 `UsageModel` 外层而非替换它：逐请求 token 记账必须照旧生效；只覆盖非流式路径（引擎全走 `agent.run()`）。
- **不再包 FallbackModel**：插件恒把 `fallback_model` 设成 `main_model`，原实现会在主模型耗尽重试后切到同一模型同一条桥再烧一遍；若配置出现非同源 fallback 则直接 `RuntimeError` 拒绝启动，而非留一条永不执行的分支。
- 通过遍历 `sys.modules` 替换所有 `create_fallback_models` 绑定（因为 `from X import f` 会在导入时复制引用）；找不到任何绑定就抛错拒绝静默继续。
- **同时接管聚类直连通道**：`cluster_modules` 与 super-grouping 走裸 `call_llm`（同步 OpenAI 直连），不经过 `GuardedModel`。`install()` 同样遍历 `sys.modules` 把所有 `call_llm` 绑定替换为 `guarded_call_llm`：入口先查 `breaker.tripped`，已熔断则直接 `breaker.trip(...)` 抛 `ChannelBreakerTripped`；`ChannelBreakerTripped` 直接透传，其余异常按 `exc.code`、`body["code"]` 或 `body["error"]["code"]` 识别 `BRIDGE_TRIP_CODE`（均无 code 时回退检查 `BRIDGE_TRIP_CODE in str(exc)`）并调用 `breaker.trip(...)`；返回后按文本是否非空调用 `breaker.note(...)`（`limit > 0` 时）。找不到任何绑定同样抛 `RuntimeError` 拒绝静默继续。

### 与 Node 侧桥的协同

`BRIDGE_TRIP_CODE = "empty_response_breaker"` 与 `llm-bridge.js::startLlmBridge` 使用同一个 `error.code`（见 [root_2/root_2_llm_bridge.md](root-2-llm-bridge.md)）。两侧采用**完全相同的衰减计数语义**与「上游 200 无正文无工具调用即空产出」的判据，阈值同源同值。桥比引擎更早观察到连续空返回，先在 HTTP 层熔断并返回 400（openai SDK 唯一不重试、也不进 fallback 分类的状态码）；引擎侧 `GuardedModel` 与聚类直连的 `guarded_call_llm` 都会捕获该错误码后升级为本进程熔断，避免被当成普通 `APIError` 逐叶子继续撞。熔断后桥挡下的请求记入 `rejectedAfterBreak`，不进 `emptyResponses`，也不在面板上生成请求记录。

## 依赖关系

```mermaid
flowchart TB
  subgraph 本模块
    PT["process-tree.js"]
    PR["proofread.js"]
    CB["channel_breaker.py"]
  end

  CP["node:child_process::spawn"] --> PT
  PT -->|"terminateProcessTree 被 killTree 调用"| CLIENT["client.js::runEngine"]
  PR -->|"toPosix"| GP["git-paths.js（root_5）"]
  PR -->|"stripCode"| AC["article-contract.js（root）"]
  PR -->|"isExternalTarget / scanPageLinks"| WL["wiki-links.js（root_5）"]
  QG["quality-gate.js（root_5）"] -->|"死链问题作为 sources"| PR
  CB -->|"顶层导入 / 捕获异常"| ENT["python/entry.py（root_4）"]
  CB -->|"compact_messages"| HC["history_compaction.py（root_4）"]
  CB -->|"WrapperModel / ModelHTTPError"| PA["pydantic-ai"]
  CB -->|"UsageModel / create_main_model"| LS["codewiki.src.be.llm_services"]
  CB -->|"patch call_llm（聚类直连）"| CM["cluster_modules"]
  BR["llm-bridge.js（root_2）"] -.->|"同一熔断契约 / 阈值"| CB
```

外部依赖清单：

- **Node 内置**：`node:child_process`（`spawn`）、`node:fs`、`node:path`。
- **Node 仓内**：`git-paths.js`、`article-contract.js`、`wiki-links.js`（分别见 [root_5.md](root-5.md)、[root.md](root.md)）。
- **Python 上游**：`pydantic_ai.exceptions.ModelHTTPError`、`pydantic_ai.models.wrapper.WrapperModel`、`codewiki.src.be.llm_services`（`create_main_model` / `create_fallback_models` / `call_llm`）、`codewiki.src.be.cluster_modules`、`codewiki.src.be.api_usage.UsageModel`、`history_compaction.compact_messages`。
- **环境**：原生引擎需要本机 Python 3.10+ 与闭合依赖；环境由 `tools/fsoft-engine/setup-env.sh` 通过冻结快照 `--no-deps` 安装 + `pip check` 验收建立（见 [root_6.md](root-6.md)）。熔断补丁对医生说「依赖装坏了」的情形刻意不在顶层导入 pydantic，以保证 `manifest.js::doctor` 能正常诊断。

## 配置与运行条件

以下配置项通过 [cordis.patch.yml.md](cordis-patch-yml.md) 中 `codewiki` 命名空间的 config 注入，与本模块行为相关：

| 配置项 | 与本模块的关系 |
| --- | --- |
| `nativeEngine` | 是否走 FSoft Python 引擎（决定熔断补丁是否被加载）。 |
| `nativeEnginePython` / `nativeEngineEntry` | 决定引擎进程如何被 `runEngine` 启动，进而决定进程树终止的对象。 |
| `nativeEngineTimeoutMs` | `runEngine` 的超时上限，超时路径调用 `terminateProcessTree`。 |
| `moduleConcurrency` | 并行写作度；越高越凸显熔断「跨叶子共享计数」的必要性。 |
| `batchProvider` / `batchModel` / `batchReasoningEffort` | 经桥下发到模型通道，与熔断阈值、空产出判定共同作用于同一条上游。 |

熔断阈值由原生运行时随请求下发，桥侧以 `emptyStreakLimit` 同源配置；两侧均缺省取相同默认值。环境不闭合时以 `engine-deps` 明确失败，环境修复脚本见 `tools/fsoft-engine/setup-env.sh`。

## 终态语义小结

```mermaid
sequenceDiagram
  participant U as 用户/调度器
  participant I as index.js::cancel
  participant E as client.js::runEngine
  participant P as process-tree.js
  participant G as quality-gate
  participant R as proofread.js

  U->>I: 请求取消 jobId
  I->>I: 置 cancelRequested，flush
  I->>E: AbortSignal abort
  E->>P: terminateProcessTree(pid)
  P-->>E: {ok, rootAlive, method}
  alt rootAlive=true
    E->>E: onLog 根进程仍存活（如实报错）
  else 已终止
    E->>U: outcome=cancelled
  end
  Note over G,R: 另一条链路：校对只改正文，改后重过门
  G->>R: deadLinkSources(problems)
  R->>R: 单轮校对并写回
  R->>G: 重新裁决，未修好仍 partial
```

三个组件共同守住同一条底线：**控制层只负责让事实成立并如实上报，不负责把失败伪装成成功**。进程没杀干净、链接没修好、模型通道已熔断——这些状态都必须抵达终态与面板，而不是停在「已取消」「无需改动」「已完成」的假象里。
