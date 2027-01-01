---
title: CodeWiki 客户端 UI 面板
type: module
source_files:
  - client.js
tags: []
generated_by: fsoft-native
fsoft_page: Codewiki_UI_panel.md
---
# CodeWiki 客户端 UI 面板

`client.js` 是 `@ikliml666/dsh-codewiki` 插件的**浏览器半侧**（文件头标注 v0.4.1，包版本与挂载配置见 `package.json` 与 `cordis.patch.yml`）。它通过 `window.__ModuleLoader__.load({ id: '@ikliml666/dsh-codewiki', factory(require) })` 向宿主前端注册模块，依赖 `react` 与 `@deepseek-ai/dsh-client-ui-primitives`（`Switch`、`Button`、`Input`、`Tag`、`MarkdownText`、`SegmentedTabs`），提供两类界面：

1. **「插件」页设置卡片**（`CodewikiCard`）：经 `configForms` 读写宿主 Config 服务的 `codewiki` 命名空间，配置热生效，无需重启。
2. **侧边栏面板**（`CodewikiPanel` / `PanelIcon`）：展示编译任务进度、仓库状态总览与自动更新调度，并可取消任务、触发编译、确认首次编译、排除/取消排除仓库。

所有任务与仓库数据均来自宿主半侧注册的回环 HTTP 端点，设置读写经宿主 `configForms`；模块本身不直接访问文件系统或启动引擎。宿主半侧的命令入口、作业服务与 webServer 端点见 [Extension_command_and_job_entrypoints.md](extension-command-and-job-entrypoints.md)，引擎阶段与原生通道细节见 [Wiki_generation_and_quality_engine.md](wiki-generation-and-quality-engine.md)。

## 1. 架构与挂载点

模块 `inject: ['slots', 'locale', 'configForms']`，在 `apply(ctx)` 中完成三件事：注册中英文词典、挂载插件页设置项、挂载侧边栏面板。

| 挂载点 | 注册标识 | 组件 | 说明 |
| --- | --- | --- | --- |
| `plugins.item` | `id: NS`（`'codewiki'`），`order: 30` | `CodewikiCard` | 与 `cordis.patch.yml` 的 `id: codewiki` 一致；通过 `configForms.whileServed([NS], mount)` 仅在宿主服务该命名空间时出现（老宿主无 `whileServed` 时直接挂载） |
| `main` | `key: KEY`（`'codewiki'`） | `CodewikiPanel` | 侧边栏面板内容区 |
| `sidebar.panellist` | `id: KEY`，`order: PANEL_ORDER = 52` | `PanelIcon` | 面板入口图标（摊开的书 SVG），排在 `dsh-hindsight-on-demand`（50）之后；`id` 必须与 `main` 的 `key` 一致 |

`ctx.locale.register(NS, { zh: zh(), en: en() })` 注册词典，`tBound = ctx.locale.bind(NS)` 用于全部文案。注意词典值必须是字符串——若值为函数，`t()` 会回退返回键名。

```mermaid
flowchart TB
  subgraph Host["宿主半侧（Node / cordis）"]
    CFG["configForms<br/>命名空间 codewiki"]
    WS["webServer<br/>回环 HTTP 端点"]
    LOC["locale 服务"]
    SLOTS["slots 插槽系统"]
    SVC["createJobService<br/>作业队列与自动调度"]
    ENG["原生 FSoft 引擎<br/>lib/engine/python/entry.py"]
  end
  subgraph Client["client.js（浏览器半侧）"]
    APP["apply(ctx)<br/>window.__ModuleLoader__.load"]
    DICT["zh() / en() 词典"]
    CARD["CodewikiCard<br/>plugins.item"]
    PANEL["CodewikiPanel<br/>main"]
    ICON["PanelIcon<br/>sidebar.panellist"]
    TABO["ReposTab<br/>总览"]
    TABT["任务标签<br/>jobCard / stageSegments"]
    TABS["设置标签<br/>CodewikiCard"]
    API["apiGet / apiPost"]
    CSS["注入 style[data-plugin]"]
  end
  APP --> DICT
  DICT --> LOC
  APP --> CARD
  APP --> PANEL
  APP --> ICON
  SLOTS --> CARD
  SLOTS --> PANEL
  SLOTS --> ICON
  PANEL --> TABO
  PANEL --> TABT
  PANEL --> TABS
  TABS --> CARD
  CARD -->|form.getSnapshot / subscribe / mutate| CFG
  CARD -->|apiGet| API
  TABO -->|GET repos / POST control| API
  TABT -->|GET jobs / POST control| API
  API --> WS
  WS --> SVC --> ENG
  CFG -.->|热生效配置| SVC
  APP --> CSS
```

### 端点契约

所有端点由宿主半侧 `installWebServer` 以 `auth: 'anonymous'` 注册，并由 `guard` 限制非回环请求返回 403（`loopback only`）。客户端 `apiGet` 带 15 秒 `AbortSignal.timeout`（环境不支持时省略），`apiPost` 发送 JSON。请求失败时解析 `body.error` 或 `HTTP <status>`。

| 端点 | 方法 | 用途 | 消费组件 |
| --- | --- | --- | --- |
| `/api/codewiki/jobs` | GET | `{ now, jobs }`，`jobSummary(j, { panel: true })` 列表，含 `stageTimings`、`nativeStage*`、`nativeLogs`（最近 40 条）、`blockers`（至多 3 条）、`queueAhead` | `CodewikiPanel`（任务标签，2s 轮询） |
| `/api/codewiki/repos` | GET | 仓库总览快照 `{ sig, repos, stale, refreshError, scheduler }`；`repos` 含 `cwd`、`state`、`excluded`、`needsConfirm`、`staleArticles`、`changedFiles`、`articleCount`、`lastJob`；`scheduler` 含 `enabled`、`intervalMin`、`lastScan`、`scanning`、`lastError`、各扫描计数 | `ReposTab`（总览标签，10s 轮询） |
| `/api/codewiki/control` | POST | `{ action: 'cancel', jobId }` / `{ action: 'compile', cwd, scope? }` / `{ action: 'confirm', cwd }` / `{ action: 'refresh' }` | `CodewikiPanel`、`ReposTab` |
| `/api/codewiki/models` | GET | 模型目录 `{ providers: [{ id, name, models: [{ id, name }] }] }`，来自宿主 `llm.listProviders`；失败返 `{ ok: false, error }` | `CodewikiCard` |
| `/api/codewiki/model-efforts` | GET | `?provider=&model=` 返回 `{ efforts: [{ id, name, description }], defaultEffort }`；失败返 `{ ok: false, error }` | `CodewikiCard` 的 `useEfforts` |

> `/api/codewiki/logs` 由宿主提供用于翻看完整 NDJSON 引擎日志，但面板只渲染 `job.nativeLogs` 内存最近 40 条与 `job.logFile` 路径，不在 2s 轮询中读取大文件。

## 2. 设置卡片 `CodewikiCard`

`CodewikiCard` 同时承担两种视图：`view === 'summary'` 时返回一行简介 `t('summary')`；默认渲染完整设置页。

### 2.1 分区导航与字段

顶部分类导航吸顶（`[data-dscw-nav]`），点击 `jumpTo` 平滑滚动到对应分区；滚动监听 `onScroll` 依据 `getBoundingClientRect().top <= 120` 更新 `activeSec`。五个分区：

| 分区 id | 文案键 | 主要字段 |
| --- | --- | --- |
| `model` | `secCompile` | `batchProvider`、`batchModel`、`batchReasoningEffort`、备选模型（`fallbackProvider` / `fallbackModel` / `fallbackReasoningEffort`）、`requestLimit`、`emptyStreakLimit`、`effortByStage`（按环节设档位） |
| `incremental` | `secIncremental` | `updateRung`（`''` / `'3'` / `'3b'` / `'2'` / `'1'` / `'0'`）、`updateTauNb`、`updateTauGrow`、`updateTauFull`、`updateTauTree` |
| `run` | `secRun` | `enabled`、`updateReminder`、`autoCommit`、`workspaceOnly`、`techdocs`、`searchEnabled`、`searchIndexWaitMs`、`serialProjects`、`parallelProjects`（1–4）、`articleLanguage`、`binaryPath` |
| `schedule` | `secSchedule` | `autoUpdate`、`autoUpdateMin`（最小 5）、`excludePaths`（多行文本，换行/分号/逗号分隔） |
| `engine` | `secNative` | `nativeEngine`、`nativeEnginePython`、`nativeEngineEntry`、`nativeEngineTimeoutMs` |

`SAVE_KEYS` 列出所有可自动保存的字段；新增字段必须同时加入该数组与渲染代码，否则改动不会落盘。

### 2.2 模型目录联动

`modelTrio` / `effortField` / `fallbackPair` / `stageControl` 实现目录级联：

- 首次挂载 `apiGet(MODELS_PATH)` 拉取 `catalog`；`catalogError` 存在时提供商与模型退回手填 `Input`，不阻断保存。
- 选中 `catalog` 中的提供商后，模型以下拉呈现；换提供商会清空旧模型与旧档位（`setPath(eKey, '')`）。目录外的值作为 `__custom` 选项保留，避免丢失用户手填值。
- `useEfforts(provider, model)` 以 `${provider}\u0000${model}` 为键拉取思考档位；`choicesFrom` 归为 `unset` / `loading` / `error` / `generic` / `catalog` 五种状态。`generic` 状态使用 `GENERIC_EFFORTS = ['off', 'low', 'medium', 'high', 'xhigh', 'max']`，并提示选值不被模型支持时 `llmChat` 会自动剥档重试。
- `stageControl` 将 `effortByStage` 渲染为 2×2 网格（依赖图/聚类、文章写作、语义校对、质量门），`graph` 与 `cluster` 共享键，`proofread` 与 `validate` 在 `effortByStage` 层面按环节覆盖；留空表示使用兜底档。

### 2.3 自动保存机制

```mermaid
sequenceDiagram
  participant U as 用户编辑
  participant C as CodewikiCard
  participant F as configForms
  U->>C: setPath / setDraft
  C->>C: useEffect 比较 JSON.stringify(draft) 与 snapshot.value
  C->>C: scheduleSave（500ms 防抖，timerRef.unref）
  C->>C: flush(): 校验 validateDraft，计算差异 ops
  C->>F: mutate(ops, snap.revision)
  F-->>C: accepted?
  C->>C: setSaveState saved 或 error，保存期间有新草稿则再排一次
  F-->>C: subscribe(pull) 新 revision 覆盖草稿
  C->>C: 卸载前补提交一次 flush()
```

关键策略：

- `validateDraft` 校验 `requestLimit` 为 1–1000 整数、`emptyStreakLimit` 为 0–20 整数（缺省字段放行，避免老配置阻断保存）。
- `savingRef` 串行化提交，避免并发 `mutate` 导致 revision 冲突；`pendingRef` 保留最新草稿，保存期间的新改动会在 `finally` 中重新排期。
- 用 `snap.revision` 做乐观锁；保存条 `[data-dscw-bar]` 显示 `idle / saving / saved / error` 状态与「立即重试」按钮；只读快照显示 `readonlyHint`。

## 3. 侧边栏面板 `CodewikiPanel`

面板顶部为标题与进行中数量徽标，接着是三个等宽下划线标签：`overview`（总览）、`tasks`（任务）、`settings`（设置）。

- `overview` 标签通过 `display: none` 常驻挂载但暂停轮询，避免切回时出现全 0 假空态与闪烁。
- `tasks` 标签激活时每 `POLL_MS = 2000` ms 轮询 `/api/codewiki/jobs`，`inFlight` 防止请求重叠；`jobsRawRef` 做内容去重，空闲期不触发重渲染；有非终态任务时照常刷新。
- `settings` 标签渲染内嵌 `CodewikiCard`。
- `cancel(jobId)` 调用 `/api/codewiki/control`，`copyPath` 用 `navigator.clipboard.writeText` 复制 wiki 路径并在 1.5s 后恢复按钮文案。

### 3.1 总览标签 `ReposTab`

仅在 `active === true` 时轮询 `REPOS_POLL_MS = 10000` ms，使用面板闭包内的 `reposSnapshotCache` / `reposSnapshotAt` 缓存；响应 `stale === true` 且无 `refreshError` 时 800ms 后补拉一次（配合宿主端 SWR 刷新）。`inFlightRef` 单飞，`lastRawRef` 内容去重。

总览渲染顺序：

1. **统计条**（`[data-dscw-p-stats]`）：五格依次为待确认（`overviewPending`）、有变更（`overviewStale`）、编译中（`overviewBusy`）、干净（`overviewClean`）、仓库总数（`overviewTotal`）。已排除仓库不参与任何计数。
2. **调度摘要**（`[data-dscw-p-sched]`）：开关、间隔、上次扫描时间与错误、下次扫描约值（上次扫描 + 间隔）、扫描/提交/跳过/待确认计数。
3. **仓库清单**（按 `rankOf` 待办优先排序）：`needsConfirm=0`、`stale=1`、`uncompiled=2`、`clean=3`、`error=4`、`excluded=5`。每行显示仓库名（`repoName` 取末两段路径）、排除/待确认标签、状态词与操作按钮，并附最新任务摘要与进度条。

用户动作：`confirmCompile(cwd)` 与 `compile(cwd)` 经 `/api/codewiki/control` 提交（按下按钮即视为确认，宿主以 `confirmed: true` 调用生成工具）；`toggleExclude(r)` 直接修改 `form.mutate([{ op: 'set', path: ['excludePaths'], value }], snap.revision)`，与设置卡共用持久化链路，成功后 `POST { action: 'refresh' }` 令服务端总览缓存失效并立即重拉。

```mermaid
flowchart LR
  subgraph ReposTab["ReposTab 数据与渲染"]
    PULL["pull()<br/>GET /api/codewiki/repos"]
    CACHE["reposSnapshotCache<br/>10s 轮询与 800ms stale 补拉"]
    STATS["统计条 + 调度摘要"]
    LIST["rankOf 排序仓库清单"]
    ACT["confirm / compile / toggleExclude"]
    PULL --> CACHE
    CACHE --> STATS
    CACHE --> LIST
  end
  ACT -->|POST control| CTRL["/api/codewiki/control"]
  ACT -->|form.mutate excludePaths| CFG["configForms"]
  CTRL -->|refresh 失效缓存| PULL
  CFG -->|热生效排除清单| SVC["宿主调度器"]
```

### 3.2 任务标签与进度模型

任务的粗粒度阶段由 `ACTIVE_STAGES = ['queued', 'prepare', 'articles', 'validate', 'index', 'commit']` 定义：`queued` 单列最前，后五步对应真实编译动作（准备→写作→校验→索引→提交）。「校对」不再单列，它属于质量门死链检查的修复动作，细分名仍在引擎阶段（`NATIVE_STAGE_KEYS.proofread`）与活动流中可见。历史任务阶段名经 `LEGACY_STAGE = { plan: 'prepare', crosscut: 'articles', review: 'validate' }` 归一化，`stageOf(job)` 统一处理。

**两套阶段口径的对齐**：

- 面板六步：`job.stage`，由宿主 `NATIVE_STAGE_TO_PANEL` 从引擎八段映射而来；客户端 `NATIVE_TO_STEP` 使用同一张表把 `nativePercent` 挂到对应步骤上。
- 引擎八段：`job.nativeStage`（`env` / `graph` / `cluster` / `articles` / `proofread` / `validate` / `index` / `baseline` / `commit`），通过 `nativeStageName` 单独显示一行 `nativeStageLabel`，不与步骤条混用。

**准备阶段细分**：`prepare` 实际包含探测环境（秒级）、解析代码图（真机 3–4 分钟）、模块聚类（全量轮十几分钟）。仅在当前处于 `prepare` 且 `nativeStage` 命中 `PREPARE_STAGES = ['env', 'graph', 'cluster']` 时展开；`prepareRows` 用 `nativeStageTimings` 的真实耗时定宽，缺数据时按 `PREPARE_WEIGHT = { env: 0.08, graph: 0.62, cluster: 0.30 }` 补齐，保证段宽不跳变；老任务无该字段时退回一格。

**百分比区间**：`ENGINE_PCT` 将引擎自报的「整轮百分比」按阶段归一化（`withinRange`），界值来自 `lib/engine/python/stage_map.py` 的 `FSOFT_STAGE_WEIGHTS={1:0.40, 2:0.20}` × `FSOFT_PROGRESS_CEILING=90`，并与 `native-run.js` 的 Node 收尾帧对齐：`graph 0..36`、`cluster 36..54`、`articles 54..81`、`validate 81..92`、`index 92..95`；`env` 帧直接报自身 0–100。`nativeSelfPct` 输出该阶段自己的 0–100 读数。

**总进度与分段带**：

- `STAGE_WEIGHTS = { queued: 0, prepare: 0.24, articles: 0.46, validate: 0.21, index: 0.05, commit: 0.04 }`，`stageFraction` 按当前阶段完成度加权求和，`overallPct` 封顶 99，`done` / `partial` 才为 100（`partial` 表示活干完但完整性未成立，由终态标签与阻塞原因解释）。
- `stageWeight` 按状态切换口径：进行中用进度权重，终态用 `stageTimings` 真实耗时；`queued` 不进分段带，单独在用时行报「排队」与「执行」。
- `stageSegments` 只画已经在跑或跑过的阶段，未执行部分留一段透明 spacer 稳定总宽；段色用 `STAGE_HUE`（青→蓝→紫→琥珀→绿）与 `PREPARE_HUE`（196 左右各偏 12°），填充宽度 `--seg-done` 表示完成度，最小宽度 3px；失败段标红。
- `stageLegend` 与分段带同色：进行中显示百分比（写文章时显示 `articlesWrittenNum` 篇数），终态显示各阶段耗时，未执行阶段不列。
- `poolSummary`：多个任务并发时给出平均进度（排除排队任务）与最慢仓库，排队数单独报。

```mermaid
flowchart TB
  JOB["jobSummary(job, panel=true)"] --> SO["stageOf(job)<br/>LEGACY_STAGE 归一"]
  JOB --> NS["nativeStage / nativePercent<br/>nativeStageTimings"]
  SO --> FRAC["stageFraction + STAGE_WEIGHTS<br/>→ overallPct"]
  NS --> RANGE["withinRange(ENGINE_PCT)"]
  RANGE --> FRAC
  NS --> PREP["prepareRows<br/>env / graph / cluster"]
  JOB --> TIM["stageTimings + LEGACY_STAGE"]
  TIM --> WEIGHT["stageWeight<br/>进行中=权重 / 终态=耗时"]
  FRAC --> SEG["stageSegments<br/>分段主进度条"]
  PREP --> SEG
  WEIGHT --> SEG
  SEG --> LEG["stageLegend<br/>色块+百分比或耗时"]
```

### 3.3 任务分组、排序与卡片

`jobs` 按 `cwd` 分组（保持首次出现顺序，组内最新在前）。`byCreated` 按创建时间升序（进行中任务按此排序，避免 `updatedAt` 心跳导致并行任务上下跳动），`byUpdated` 按更新时间降序（无进行中任务时取最近一条作门面）。进行中任务全部展开并显示 `cwd`；其余进入 `[data-dscw-p-history]` 折叠区，再按仓库折叠（`[data-dscw-p-repofold]`）。

`jobCard(job, showCwd)` 结构：

1. 顶行：类型标签（`kindFull` / `kindStale` / `kindResume`）、仓库名（仅 `showCwd`）、终态/进行中状态、吞吐徽标（`throughputBadge`）、取消按钮（`cancelRequested` 时禁用并显示「取消中…」）。
2. 进度行：大号百分比 + `stageSegments`（或老任务纯色 `progressBar`） + `headMeta`（当前阶段实时计时、引擎阶段与自报百分比或已写篇数）。
3. 图例行：`stageLegend`。
4. 次要信息行 `[data-dscw-p-subline]`：已写篇数、失败数、引擎阶段/质量门/落地结果、批次进度、排队/执行拆分的已用时与总耗时、自动提交结果、部分完成的未消化阻塞项（详情放 `title`）、`usageLine`（输入/输出 token、请求数、超单请求预算告警）以及最新一条备注 `lastNote`。
5. 折叠/辅助区：排队可见性 `queueAhead`（`queueAheadLabel`）、活动流 `[data-dscw-p-activity]`（排除已常显的最新一条，计数写 `(n-1)/n`；`activityRow` 用正则归约绿/黄/红语气并解析阶段标签）、引擎日志 `[data-dscw-p-engine-log]`（`engineLogBlock` 渲染 `nativeLogs` 与 `logFile`）、错误行、`taskList` 逐篇清单、wiki 路径与复制按钮。

面板侧采样：`sparkRef` 保存每个任务最近 30 个 `tps` 样本供 `Spark` 微趋势线（SVG polyline）绘制；`batchRateRef` 用 EWMA（`rate = 0.6 * prev + 0.4 * inst`）计算批量通道篇/分速率与 ETA。`activityRow` 的状态词与 `ACTIVITY_TONES` 正则仅做可证伪的轻量归约，命中不了即按普通条目渲染。

### 3.4 辅助组件与格式化

| 组件/函数 | 职责 |
| --- | --- |
| `Skeleton` | 三行不同宽度的呼吸条（`[data-dscw-p-skel]`），替代光秃秃的「…」 |
| `Spark` | 基于 30 点 `tps` 窗口的 SVG 趋势线，样本少于 2 个返回 `null` |
| `PanelIcon` | 侧边栏入口图标（摊开的书） |
| `fmtMs` | 亚秒显示 `Nms`，否则 `mm:ss` 或 `h:mm:ss` |
| `fmtTok` / `fmtDur` / `fmtAgo` / `fmtClock` | token 缩写（k/M）、分钟/小时时长、相对时间、UTC ISO → 本地时钟 |
| `repoName` / `el` | 末两段路径显示；`React.createElement` 简写 |

### 3.5 关键局部函数速查

| 标识 | 所在作用域 | 职责 |
| --- | --- | --- |
| `zh()` / `en()` | 模块工厂 | 中英文词典，覆盖设置、阶段、总览、任务与状态全部文案 |
| `mount` | `apply(ctx)` | 注册 `plugins.item` 设置卡片，交由 `configForms.whileServed([NS], mount)` 触发 |
| `line` | `engineLogBlock` | 将一条 `nativeLogs` 条目格式化为「时间 `[phase]` kind detail/method/text/reason」 |
| `toOption` | `stageControl` | 将档位项（字符串或 `{ id, name }`）渲染为 `<option>` |
| `byCreated` / `byUpdated` | `CodewikiPanel` | 创建时间升序（进行中任务稳定排序）与更新时间降序（历史门面选择） |

### 3.6 状态流转（面板视角）

```mermaid
stateDiagram-v2
  [*] --> queued: 提交排队（单项目串行或并行上限已满）
  queued --> prepare: 引擎 env/graph/cluster
  prepare --> articles: 引擎 articles
  articles --> validate: proofread + validate 质量门
  validate --> index: index + baseline
  index --> commit: 落地与自动提交
  commit --> done: 完整成功
  commit --> partial: 部分完成（有未消化变化）
  queued --> cancelled: 取消
  prepare --> cancelled: 取消
  articles --> cancelled: 取消
  validate --> failed: 引擎或质量门失败
  articles --> failed: 引擎失败
  done --> [*]
  partial --> [*]
  failed --> [*]
  cancelled --> [*]
```

## 4. 样式与主题

模块在 `apply` 时向 `document.head` 注入 `<style data-plugin="@ikliml666/dsh-codewiki">`，并在 HMR/重复加载时先移除同名旧样式表。所有选择器以 `[data-dscw-...]` 为前缀，使用宿主设计令牌 `--dsw-alias-*`（品牌色、边框、标签、语义状态色、字体等），通过 `--cw-accent`、`--cw-line`、`--cw-line-strong` 派生；分段带使用固定的 `--seg-hue`（58% 饱和度 / 52% 明度）以在深浅两套主题下保持阶段可分辨。

- 设置页 `[data-dscw-page]`：吸顶毛玻璃分类导航、发丝线分区卡片、左标签右控件行网格、吸底自动保存状态条；`@media (max-width: 760px)` / `480px` 降级为单列。
- 面板 `[data-dscw-p-page]`：下划线标签条、五格统计条、待办优先的仓库行左侧强调色轨、分段带与图例、活动流竖向连线、可折叠详情。
- 尊重 `prefers-reduced-motion: reduce`（禁用淡入、呼吸与 shimmer 动画）。

## 5. 与其他模块的关系

| 关联模块 | 依赖内容 |
| --- | --- |
| [Extension_command_and_job_entrypoints.md](extension-command-and-job-entrypoints.md) | `index.js` 的 `installWebServer`（六个回环端点与 `guard`）、`createJobService`（`jobSummary`、`NATIVE_STAGE_TO_PANEL` 映射、阶段计时与日志）、`apply` 中的 `autoScan` / `pendingConfirm` 与手动编译确认语义 |
| [Wiki_generation_and_quality_engine.md](wiki-generation-and-quality-engine.md) | 原生引擎八段契约、`lib/engine/python/stage_map.py` 的权重与 `FSOFT_PROGRESS_CEILING=90`（决定 `ENGINE_PCT`）、`native-run.js` 收尾帧、质量门 `gate` / `apply` 结果 |
| [Shared_platform_and_wiki_domain_foundation.md](shared-platform-and-wiki-domain-foundation.md) | 构建与安装包配置（`package.json` 的 `exports.'./client'`、`cordis.patch.yml` 的 `id: codewiki` 与 `tools/fsoft-engine/setup-env.sh` 原生引擎环境）、`lib/job-logs.js` 日志落盘 |
| [Workspace_intelligence_and_analyzer_validation.md](workspace-intelligence-and-analyzer-validation.md) | 本地索引搜索与 `searchEnabled` / `searchIndexWaitMs` 开关对应的宿主能力 |
