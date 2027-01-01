---
title: CodeWiki 客户端半侧：设置页与侧边栏面板
type: module
source_files:
  - client.js
tags: []
generated_by: fsoft-native
fsoft_page: Extension_Host_Interface_and_Job_Control/ui_codewiki_panel.md
---
# CodeWiki 客户端半侧：设置页与侧边栏面板

本模块对应 `client.js`（`package.json` 的 `exports["./client"]`），是 `@ikliml666/dsh-codewiki` 在浏览器侧的唯一实现，标识为 `window.__ModuleLoader__.load({ id: '@ikliml666/dsh-codewiki' })`。它通过宿主 `ModuleLoader` 注入 `slots`、`locale`、`configForms` 三项服务，承担两类交互界面：

1. **「插件」页设置表单**（`CodewikiCard`）：以 `codewiki` 命名空间热读写配置，含模型目录级联选择、增量策略参数、运行并发开关、调度排除与原生引擎配置，改动 0.5 秒后自动保存。
2. **侧边栏编译任务面板**（`CodewikiPanel`）：「总览 / 任务 / 设置」三个页签，展示仓库 wiki 状态与自动调度、编译任务进度分段带、取消与首次编译确认、引擎日志与活动流。

本模块自身不执行编译，所有任务数据与控制动作均通过仅回环（loopback）的宿主 HTTP 端点获取；宿主服务注册、作业编排与端点实现见 [扩展入口与作业控制](extension-host-interface-and-job-control.md) 及 [Extension_Entry_and_Job_Orchestration](extension-entry-and-job-orchestration.md)。

## 模块标识与常量

`client.js` 顶部定义的一组固定标识符同时约束宿主侧与面板侧，任何改动都必须两侧同步：

| 常量 | 值 | 用途 |
| --- | --- | --- |
| `NS` | `'codewiki'` | `configForms` 命名空间，同时等于 `cordis.patch.yml` 中 profile 条目 `id` 与 `plugins.item` 的 `id` |
| `KEY` | `'codewiki'` | 侧边栏面板 key；`sidebar.panellist` 的 `id` 必须与之相同 |
| `PANEL_ORDER` | `52` | 侧边栏排序，位于 `dsh-hindsight-on-demand`（50）之后 |
| `JOBS_PATH` | `/api/codewiki/jobs` | 任务列表轮询（2s） |
| `REPOS_PATH` | `/api/codewiki/repos` | 仓库总览与调度状态轮询（10s） |
| `CONTROL_PATH` | `/api/codewiki/control` | 取消、编译提交、首次编译确认、刷新缓存 |
| `MODELS_PATH` | `/api/codewiki/models` | 模型提供商与模型目录 |
| `EFFORTS_PATH` | `/api/codewiki/model-efforts` | 指定 provider/model 的思考程度档位 |
| `POLL_MS` / `REPOS_POLL_MS` | `2000` / `10000` | 任务页与总览页轮询间隔 |
| `ACTIVE_STAGES` | `['queued','prepare','articles','validate','index','commit']` | 面板六步粗粒度阶段条 |
| `PREPARE_STAGES` | `['env','graph','cluster']` | `prepare` 期间展开的三个引擎子阶段 |
| `GENERIC_EFFORTS` | `['off','low','medium','high','xhigh','max']` | 目录未声明档位时的通用思考档位 |

`package.json` 中 `dsh.client.platform = "web"`、`dsh.bundle.patch = "./cordis.patch.yml"`；`cordis.patch.yml` 的 bundle patch 安装方式使用裸包名 `@ikliml666/dsh-codewiki`，与客户端激活扫描的 `nearestPackage` 名称校验一致。`NS` 命名空间的值由 `index.js` 的 `Config` schema 提供默认值，profile 中以同 `id` 整对象覆盖。

## 架构与宿主集成

```mermaid
flowchart LR
  subgraph Browser["浏览器侧 client.js"]
    Loader["window.__ModuleLoader__.load"]
    Apply["apply(ctx)"]
    Dict["zh() / en() 词典"]
    Style["注入 style[data-plugin]"]
    Card["CodewikiCard 设置页"]
    Panel["CodewikiPanel 侧边栏面板"]
    ReposTab["ReposTab 总览页签"]
    PanIcon["PanelIcon 面板图标"]
  end

  subgraph HostSlots["宿主 slots / configForms"]
    SlotPlugin["plugins.item (id=codewiki, order=30)"]
    SlotMain["main (key=codewiki)"]
    SlotList["sidebar.panellist (id=codewiki, order=52)"]
    Form["configForms.get('codewiki')"]
    Locale["locale.register('codewiki', {zh, en})"]
  end

  subgraph HostHTTP["宿主 webServer 仅回环端点"]
    EpJobs["GET /api/codewiki/jobs"]
    EpRepos["GET /api/codewiki/repos"]
    EpModels["GET /api/codewiki/models"]
    EpEfforts["GET /api/codewiki/model-efforts"]
    EpCtrl["POST /api/codewiki/control"]
  end

  subgraph HostCore["宿主半侧 index.js + lib/"]
    JobSvc["createJobService / jobSummary"]
    Scheduler["autoScan 自动更新调度"]
    WebReg["installWebServer"]
    Catalog["llm.listProviders / listModels"]
  end

  Loader --> Apply
  Apply --> Dict --> Locale
  Apply --> Style
  Apply --> SlotPlugin --> Card
  Apply --> SlotMain --> Panel
  Apply --> SlotList --> PanIcon
  Apply --> Form --> Card
  Card --> EpModels & EpEfforts
  Panel --> ReposTab
  Panel --> EpJobs & EpCtrl
  ReposTab --> EpRepos & EpCtrl
  Panel --> Card
  EpJobs & EpRepos & EpCtrl --> WebReg --> JobSvc & Scheduler
  EpModels & EpEfforts --> WebReg --> Catalog
```

### 挂载逻辑

`factory(require)` 通过 `require('react')` 与 `require('@deepseek-ai/dsh-client-ui-primitives')` 取得 `Switch`、`Button`、`Input`、`Tag`、`MarkdownText`、`SegmentedTabs`（其中部分 primitives 在当前视图未直接使用，但保留依赖声明）。模块返回 `{ inject: ['slots','locale','configForms'], apply(ctx) }`：

- **词典注册**：`ctx.effect(() => ctx.locale.register(NS, { zh: zh(), en: en() }), 'dscw: dictionaries')`。词典值全部为字符串（函数会导致 `t()` 回退返回键名），`tBound = ctx.locale.bind(NS)`，键名形如 `stageQueued`、`stateClean`、`legendState_done`。
- **设置页挂载**：`ctx.configForms.get(NS)` 取得表单对象；若宿主提供 `configForms.whileServed([NS], mount)`，仅在该命名空间被宿主 Config 服务期间注入 `plugins.item`（插件未加载/停用时设置项不显形），否则直接 `mount()`。注册的组件是 `CodewikiCard`，`id = NS`、`order = 30`、`label = () => tBound('title')`。
- **面板挂载**：在 `dscw: panel` effect 中同时注入 `main`（`key = KEY`，渲染 `CodewikiPanel`）与 `sidebar.panellist`（`id = KEY`、`order = PANEL_ORDER`，渲染 `PanelIcon` 摊开的书形 SVG）；effect 返回 disposer 数组供卸载时逐一清理。

样式以 `style.dataset.plugin = '@ikliml666/dsh-codewiki'` 注入 `document.head`，加载前先移除同 `data-plugin` 的旧样式表以避免 HMR 重复堆叠；配色全部引用 `var(--dsw-alias-*)` 与 `color-mix(...)`，支持深浅主题与 `prefers-reduced-motion`。

### 核心组件清单

| 组件 / 函数 | 类型 | 职责 |
| --- | --- | --- |
| `CodewikiCard` | React 组件 | 设置页完整表单与 `view='summary'` 一行简介；配置订阅/草稿/自动保存；模型目录与档位联动 |
| `CodewikiPanel` | React 组件 | 侧边栏面板容器：页签切换、任务轮询、进行中任务与历史分组、取消与复制路径 |
| `ReposTab` | React 组件 | 总览页签：统计条、调度摘要、仓库清单与排除/确认/手动编译动作 |
| `PanelIcon` | React 组件 | 侧边栏条目的 16px 书形图标，支持 `props.size` |
| `Skeleton` | React 组件 | 加载骨架屏（默认 `[100, 72, 46]` 三行呼吸条；总览用 `[44, 76, 96, 96]`） |
| `Spark` | React 组件 | 纯 SVG `polyline` 微趋势线，绘制面板侧滚动窗口内的 `tps` 采样 |
| `byCreated` / `byUpdated` | 比较函数 | 按创建时间升序（进行中任务排序，避免心跳刷新导致卡片跳动）/ 按更新时间降序（历史最新一条） |
| `onScroll` | 事件处理 | 设置页分区导航的滚动高亮：取 `getBoundingClientRect().top <= 120` 的最近分区 |
| `toOption` | 渲染辅助 | 按环节档位下拉将目录对象或字符串转换为 `<option>` 标签 |
| `en` / `zh` | 词典工厂 | 返回中/英文界面词条，保持键集合一致 |
| `line` | 渲染辅助 | `engineLogBlock` 内的单条引擎日志行格式化：拼接 `fmtClock(e.at)`、`[phase]`、`kind` 与 `detail / method+path+status+ms / text / message / reason`（文本截断 200 字），输出 `data-dscw-p-logline` 节点 |

面板闭包内还定义了大量纯函数，构成进度计算与可视化的核心：`stageOf`（`LEGACY_STAGE` 映射 `plan→prepare`、`crosscut→articles`、`review→validate`）、`nativeStageName`、`stateLabel`、`kindLabelOf`、`stageRows`、`stageFraction`、`stageWeight`、`stageSegments`、`stageLegend`、`prepareRows`、`overallPct`、`poolSummary`、`throughputBadge`、`usageLine`、`engineLogBlock`、`activityRow`、`jobCard`、`fmtMs`、`fmtTok`、`fmtDur`、`fmtAgo`、`fmtClock`、`repoName`、`legendHintOf`、`expandPrepareRows`、`el`、`apiGet`、`apiPost`。

## 客户端与宿主 HTTP 契约

`apiGet(p)` 使用 `AbortSignal.timeout(15000)`（若环境支持）与 `accept: application/json`，非 2xx 抛 `body.error || HTTP <status>`；`apiPost(p, data)` 发送 JSON，用于所有写操作。所有端点由宿主 `installWebServer` 注册为 `kind: 'exact'`、`auth: 'anonymous'`，并通过 `guard` 拒绝非回环请求（403 `loopback only`）——面板取数走裸 HTTP 路由 + 浏览器 `fetch`，不携带宿主认证凭据，因此必须显式声明 anonymous。

| 端点 | 方法与参数 | 客户端消费方 | 宿主行为 |
| --- | --- | --- | --- |
| `/api/codewiki/jobs` | GET | `CodewikiPanel` 任务页签，2s 轮询 | `service.list({ panel: true })`；按 `workspaceOnly` 过滤终态任务、过滤失效编译目标、为 `queued` 任务注入 `queueAhead` / `queueAheadCount` |
| `/api/codewiki/repos` | GET | `ReposTab`，10s 轮询；`stale: true` 时 800ms 后补拉 | 有界并发 8 跑 `cw status` + SWR 30s 缓存 + 单飞刷新；合并 `lastJob`、`scheduler` 实时态与 `needsConfirm` |
| `/api/codewiki/control` | POST `{action:'cancel', jobId}` | `CodewikiPanel.cancel` | `service.cancel(jobId)`，设置 `cancelRequested`、中止子进程并落盘 |
| `/api/codewiki/control` | POST `{action:'compile', cwd, scope?}` | `ReposTab.compile` | 清总览缓存，调用 `generateDef.execute({...args, confirmed: true})` |
| `/api/codewiki/control` | POST `{action:'confirm', cwd}` | `ReposTab.confirmCompile` | 从 `schedState.pendingConfirm` 摘除并提交首次编译（带 `confirmed: true`） |
| `/api/codewiki/control` | POST `{action:'refresh'}` | `ReposTab.toggleExclude` | `reposCache = null`，令下次总览强制重算 |
| `/api/codewiki/models` | GET | `CodewikiCard` 挂载时一次 | `listModelCatalog`，缓存 30s；失败返回 `{ok:false, error, providers:[]}`，设置页降级手填 |
| `/api/codewiki/model-efforts` | GET `?provider=&model=` | `useEfforts` hook（主/备模型各一份） | `resolveModelEfforts`，缓存 60s；返回 `efforts` 与 `defaultEffort` |
| `/api/codewiki/logs` | GET `?jobId=&limit=` | 面板仅显示 `job.nativeLogs` 最近 40 条并提示 `logFile` | 按需翻仓库外完整 NDJSON（面板轮询不下载大文件） |

```mermaid
sequenceDiagram
  participant U as 用户
  participant P as CodewikiPanel / ReposTab
  participant H as 宿主 webServer
  participant S as createJobService
  participant E as 原生引擎 / 批量通道

  U->>P: 打开侧边栏（默认总览）
  P->>H: GET /api/codewiki/repos
  H-->>P: {repos, scheduler, stale, refreshError}
  U->>P: 切到「任务」页签
  P->>H: GET /api/codewiki/jobs（每 2s）
  H->>S: service.list({panel: true})
  S-->>H: jobSummary[]（含 nativeStage、stageTimings、notes、nativeLogs）
  H-->>P: {now, jobs}
  P->>P: 差分 JSON，采样 tps 与 EWMA 速率，仅在内容变化时重渲染
  U->>P: 点击「取消」
  P->>H: POST /api/codewiki/control {action:'cancel', jobId}
  H->>S: service.cancel(jobId)
  S->>E: nativeAborters.get(jobId).abort() / 排队任务立即 cancelled
  H-->>P: {ok: true}
  U->>P: 总览页点「确认编译」或「更新」
  P->>H: POST /api/codewiki/control {action:'confirm'|'compile', cwd}
  H->>S: generateDef.execute({cwd, scope, confirmed: true})
  S->>E: 提交新任务
  H-->>P: {ok, jobId, submitted}
```

## `CodewikiCard`：设置表单与自动保存

### 配置快照、草稿与 `SAVE_KEYS`

组件通过 `form.getSnapshot()` / `form.subscribe(pull)` 订阅宿主配置：仅在 `snap.status === 'ready'` 且 `snap.revision` 变化时，用 `structuredClone(snap.value)` 覆盖本地 `draft` 并清空错误，避免宿主保存成功后的回收读把用户正在编辑的草稿冲掉。`view === 'summary'` 时直接返回 `t('summary')`。

`SAVE_KEYS` 列出全部可自动保存的字段（新增字段必须同时进入该数组与渲染逻辑，否则改动不会落盘）：

- 模型：`batchProvider`、`batchModel`、`batchReasoningEffort`、`fallbackProvider`、`fallbackModel`、`fallbackReasoningEffort`、`effortByStage`、`requestLimit`、`emptyStreakLimit`
- 增量：`updateRung`、`updateTauNb`、`updateTauGrow`、`updateTauFull`、`updateTauTree`
- 运行：`enabled`、`binaryPath`、`searchEnabled`、`searchIndexWaitMs`、`serialProjects`、`parallelProjects`、`articleLanguage`、`updateReminder`、`autoCommit`、`workspaceOnly`、`techdocs`
- 调度：`excludePaths`、`autoUpdate`、`autoUpdateMin`
- 原生引擎：`nativeEngine`、`nativeEnginePython`、`nativeEngineEntry`、`nativeEngineTimeoutMs`

### 自动保存状态机

```mermaid
stateDiagram-v2
  [*] --> idle: 草稿 == snapshot.value
  idle --> saving: 500ms 防抖后 flush() 且存在 SAVE_KEYS 差异
  saving --> saved: form.mutate(ops, snap.revision) 返回 accepted
  saving --> error: 返回 false 或抛异常 / 校验不过
  saved --> idle: 后续草稿与落盘值一致
  error --> saving: 点击「立即重试」或保存期间新改动重排
  saving --> saving: 保存期间改动新草稿，pendingRef 换新并再排一次
```

- 保存策略串行：`savingRef` 为 true 时不并发 `mutate`；`pendingRef` 始终保留最新草稿；`flush()` 仅对 `JSON.stringify(d?.[key]) !== JSON.stringify(base[key])` 的键生成 `{op:'set', path:[key], value}` 操作，并携带 `snap.revision` 做乐观并发控制（冲突时面板提示 `conflict` / `autoSaveFailed`）。
- 校验：`requestLimit` 必须为 1–1000 整数；`emptyStreakLimit` 缺省视为 3（兼容老配置），已填写时须为 0–20 整数，否则不提交并在吸底状态条常显错误。
- `scheduleSave()` 的定时器调用 `.unref?.()`，避免 Node 测试环境被定时器吊住；卸载时清理定时器并额外 `void flush()` 补提交一次未落盘草稿。
- `snapshot.writable === false` 时显示 `readonlyHint`，保存条不尝试写入。

### 模型目录级联与按环节档位

五个吸顶分区（`model` 编译模型、`incremental` 增量策略、`run` 运行与并发、`schedule` 调度与排除、`engine` 原生引擎）由 `SECTIONS` 定义，`onScroll` 用 `capture: true` 监听滚动更新 `activeSec`，`jumpTo` 调用 `scrollIntoView({behavior:'smooth', block:'start'})`。

- `modelTrio` / `effortField` 实现「提供商 → 模型 → 思考程度」联动：切换提供商自动清空旧模型与旧档位并填入该提供商首个模型；目录不可用时降级为手填输入框；目录中没有的既有 id 以 `__custom` 选项保留，防止保存时丢值。
- `useEfforts(provider, model)` 为普通档与备选档各拉取一次 `/api/codewiki/model-efforts`，以 `provider\0model` 作缓存键；`choicesFrom` 判定状态 `unset / loading / error / generic / catalog`，`effortHintFor` 统一生成提示文案。`generic` 状态展示 `GENERIC_EFFORTS` 通用档位，若模型不支持，请求侧由 `llmChat` 兜底剥档重试。
- 备选模型通过 `fallbackPair` 的单一下拉（值编码为 `JSON.stringify([provider, model])`，按 `optgroup` 分组，首项为 `fallbackProviderOff`）与备选档位组成两栏；`effortByStage` 为 2×2 卡片网格，覆盖 `graph/cluster`、`articles`、`proofread`、`validate` 四组，键名相同的阶段共用一项，留空回落到全局档位。

## `CodewikiPanel`：总览、任务与侧边栏交互

```mermaid
flowchart TD
  Start["CodewikiPanel 挂载"] --> Tabs["渲染页签：总览 / 任务 / 设置"]
  Tabs -->|总览| R0["ReposTab 常驻挂载（非激活仅隐藏 DOM）"]
  R0 --> R1["只在 active 时 10s 轮询 /repos"]
  R1 --> R2["统计条：pending / stale / busy / clean / total"]
  R2 --> R3["调度摘要：开关、间隔、上次/下次扫描、扫描统计"]
  R3 --> R4["待办优先排序 + 五档左侧强调色"]
  R4 --> R5["动作：确认编译 / 更新 / 排除或取消排除"]
  Tabs -->|任务| J1["2s 轮询 /jobs，inFlight 防重叠"]
  J1 --> J2["差分 JSON + tps 滚动窗口 + EWMA 速率"]
  J2 --> J3{"存在进行中任务？"}
  J3 -->|是| J4["进行中区：按 byCreated 排序，全部展开，>1 显示 poolSummary"]
  J3 -->|否| J5["仅展开 byUpdated 最新一条作门面"]
  J4 & J5 --> J6["历史任务 details：按 cwd 折叠分组"]
  J6 --> J7["jobCard：分段带 / 图例 / 元信息 / 活动流 / 引擎日志 / 逐篇清单"]
  Tabs -->|设置| S1["渲染 CodewikiCard（不经 plugins.item）"]
```

### `ReposTab` 总览页签

- **缓存与轮询**：`reposSnapshotCache` / `reposSnapshotAt` 挂在 `CodewikiPanel` 闭包中，切换页签不丢数据，重挂载可先渲染上次真实快照；`pull()` 以 `inFlightRef` 单飞，JSON 字符串相同则不 `setData`，`stale: true && !refreshError` 时 800ms 后补拉一次。
- **统计与排序**：`summary` 统计忽略已排除仓库（`pending` 待确认、`stale` 有变更、`busy` 编译中、`clean` 最新、`total` 仓库总数）；`rankOf` 按 `needsConfirm(0) → stale(1) → 其他(2) → clean(3) → error(4) → excluded(5)` 实现待办优先，`data-rank` 驱动左侧强调条。
- **调度信息**：显示 `schedTitle`、`schedEvery`、上次扫描时间与错误；下次扫描按 `lastScan + intervalMin * 60000` 估算，并展示 `scanned / submitted / skipped (outside workspace) / pending` 统计。
- **动作链路**：
  - `toggleExclude` 直接通过 `form.mutate([{op:'set', path:['excludePaths'], value: next.join('\n')}], snap.revision)` 修改配置（与设置页同链路），成功后再 `POST {action:'refresh'}` 并立即重拉；路径比较统一去尾斜杠并转小写。
  - `confirmCompile` / `compile` 分别发送 `{action:'confirm', cwd}` 与 `{action:'compile', cwd}`，设 `busyCwd` 防重复点击。首次编译确认只在 `needsConfirm`（后端按「无任务历史 + 无 wiki」交集判定）时出现，并配 `confirmHint` 说明自动调度不会替用户做首次编译决定。

### 任务页：进度模型与分段可视化

`jobSummary`（宿主侧）同时提供粗粒度 `stage` 与引擎八段 `nativeStage`，面板明确区分两者，避免把细粒度引擎阶段直接塞进六步步骤条造成错位。

**阶段映射表**

| 引擎 `nativeStage` | 面板 `NATIVE_TO_STEP` | 面板 `ACTIVE_STAGES` |
| --- | --- | --- |
| `env` / `graph` / `cluster` | `prepare` | 准备 |
| `articles` | `articles` | 文章 |
| `proofread` / `validate` | `validate` | 校验（校对是质量门死链检查的修复动作，不单列一步） |
| `index` / `baseline` | `index` | 索引 |
| `commit` | `commit` | 提交 |

**进度区间与权重**

`ENGINE_PCT` 给出引擎自报整轮百分比在各阶段的映射区间：`env [0,100]`、`graph [0,36]`、`cluster [36,54]`、`articles [54,81]`、`proofread/validate [81,92]`、`index [92,95]`（界值对齐 `lib/engine/python/stage_map.py` 的 `FSOFT_STAGE_WEIGHTS` × `FSOFT_PROGRESS_CEILING=90` 与 `native-run.js` 的 Node 收尾帧）。`withinRange` 归一化后，`nativeSelfPct` 给出阶段自报百分比。

`STAGE_WEIGHTS = { queued:0, prepare:0.24, articles:0.46, validate:0.21, index:0.05, commit:0.04 }` 用于总进度加权：`stageFraction` 对已完成阶段返回 1、未开始返回 0、当前阶段优先用 `nativePercent` 归一化读数，否则退回 `taskList` 完成率；`overallPct` 封顶 99，`done` / `partial` 才显示 100（`partial` 表示活干完了但完整性未成立，原因由终态标签与 `blockers` 说明）。`LEGACY_STAGE` 兼容历史任务的 `plan/crosscut/review` 阶段名，`timingsOf` 同样做键名归一化。

**分段带（`stageSegments`）**

- 段宽口径随状态切换：**进行中**按 `STAGE_WEIGHTS` 进度权重，**终态**按 `stageTimings` 的真实耗时；`queued` 不计入带子（排队时长单独在用时行报），未执行阶段以透明 `__ahead` spacer 占位避免带子总宽跳动。`hasTimings` / `hasLiveSegments` 决定是否退回旧版纯色 `data-dscw-p-bar`。
- 色相固定为 `STAGE_HUE = { queued:210, prepare:196, articles:262, validate:32, index:152, commit:220 }`；`prepare` 正在进行且命中 `PREPARE_STAGES` 时由 `prepareRows` 展开为 `env(184) / graph(196) / cluster(208)` 三段，段宽来自 `nativeStageTimings` 真实耗时（未跑到的按 `PREPARE_WEIGHT = {env:0.08, graph:0.62, cluster:0.30}` 预估补齐），图例由 `expandPrepareRows` 同步拆分。
- 每段 `min-width: 3px`，保证几百毫秒的短阶段也可见；颜色表达「阶段身份」、填充宽度 `var(--seg-done)` 表达「完成度」或「耗时占比」，失败段标红。

**任务卡信息架构（`jobCard`）**

- 头部：`kind` 标签、进行中任务的归属目录（`showCwd`）、阶段状态（`data-state` 着色与脉冲动画）、吞吐徽标 `throughputBadge` 与取消按钮（`cancelRequested === true` 时禁用并显示「取消中…」）。
- 吞吐：`tps > 0` 时显示 `tok/s` + `Spark`（30 点滚动窗口，`sparkRef` 由 2s 差分采样得到）；批量通道用 `batchRateRef` 的 EWMA（`rate = prev.rate * 0.6 + inst * 0.4`）计算「篇/分」与 ETA，尚无完成样本时显示执行时长。
- 进度行：`overallPct` 大数字 + 分段带（或纯色条）+ `headMeta`（当前阶段实时计时、`nativeStage` 与 `nativeSelfPct`，写文章时显示 `已写 N 篇`）。
- `meta` 元信息行：已写/总数、失败数、原生引擎阶段与质量门 `gate.outcome` / `apply.outcome`、批次数、已用时拆分（排队 / 执行，来自 `elapsedSplit`）、自动提交结果（短 sha / 无改动 / 未提交，失败原因放 `title`）、`partial` 阻塞计数（前三条原因放 `title`）；再拼上 `usageLine`（输入估算、输出实测、请求数及 `overTier2` 告警）与最新一条 `notes`。
- 折叠区：`activityNotes`（排除已常显的最新一条）经 `activityRow` 做可证伪的关键词语气归类（error/warn/ok/plain）与阶段标签提取；`engineLogBlock` 展示最近 40 条 `nativeLogs`（`fmtClock` 将 UTC ISO 转本地时钟）及 `logFile` / `logError`；`taskList` 逐篇清单；`wikiPath` 与复制按钮。

**轮询与渲染优化**

- 仅 `tab === 'tasks'` 时启动 `/jobs` 轮询（总览用 `/repos`，设置页不拉任务）；`inFlight` 防止请求重叠；原始 JSON 字符串未变且不存在活动任务时不 `setJobs`，避免空闲期每 2s 全树重渲染。
- `mountedRef` 防止卸载后迟到响应调用 `setState`；页面渲染包裹 `try/catch`，异常直接以 `Panel error:` 显形而非白屏。

## 国际化与文案组织

`zh()` 与 `en()` 返回同键集合的纯字符串词典，覆盖五个设置分区、模型目录各类加载/失败提示、自动保存状态、总览统计与调度、阶段/状态/类型标签、图例、吞吐与用量、空态与错误态。词典注释中保留了大量产品决策说明（如「阶段分组」「循环分组」「token 两套口径」「进行中与完成时两套说法」），用于解释当前文案为何如此措辞。所有动态文案插值采用 `.replace('{error}', ...)` / `.replace('{n}', ...)`，键名中的 `{n}` 等占位符与宿主端保持一致。

## 与系统其他模块的关系

- **宿主注册与作业服务**：[Extension_Host_Interface_and_Job_Control](extension-host-interface-and-job-control.md)、[Extension_Entry_and_Job_Orchestration](extension-entry-and-job-orchestration.md) 负责 `apply`、`installWebServer`、`createJobService`、`autoScan` 与 `jobSummary`；本模块的端点契约与其一一对应。
- **自动更新判定与配置指纹**：[Update_Guard_and_Change_Detection](update-guard-and-change-detection.md) 提供 `configFingerprintOf`、`collect`、`hasCompiledWiki` 等，决定总览页看到的 `needsConfirm`、暂停原因与仓库状态。
- **作业持久化与日志**：[Job_Persistence_and_Logging](job-persistence-and-logging.md) 提供 `appendLog`、`loadForIdempotency`、`normKey`，支撑 `/api/codewiki/logs`、`autoCommit`、`lastJob` 等面板字段。
- **原生引擎阶段与进度口径**：[Engine_Invocation_and_Native_Runner](engine-invocation-and-native-runner.md) 与 [Manifest,_Locking,_and_Workspace_Snapshots](manifest-locking-and-workspace-snapshots.md) 说明 `nativeStage` 八段契约与 `FSOFT_STAGE_WEIGHTS`，是 `ENGINE_PCT`、`PREPARE_STAGES` 与 `NATIVE_TO_STEP` 的口径来源。
- **构建与打包**：[build_deployment_configuration](build-deployment-configuration.md) 说明 `package.json` 的 `exports["./client"]` 与 `cordis.patch.yml` 的 bundle patch 合并方式；本模块依赖的 `dsh-client-ui-primitives` 由宿主提供，不在本包 `dependencies` 中。
