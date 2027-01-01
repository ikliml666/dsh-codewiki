---
title: UI Webview 客户端
type: module
source_files:
  - client.js
tags: []
generated_by: fsoft-native
fsoft_page: UI_Webview_Client.md
---
# UI Webview 客户端

`UI_Webview_Client` 是 `@ikliml666/dsh-codewiki` 的**浏览器半侧（客户端）**，仅由单个文件 `client.js` 构成。它通过宿主的 `window.__ModuleLoader__` 以模块 id `@ikliml666/dsh-codewiki` 注册，注入 `slots`、`locale`、`configForms` 三项宿主能力，在 DeepSeek Harness（DSH）界面中提供两个挂载点：插件设置页的设置表单，以及侧边栏的「编译任务」面板（总览 / 任务 / 设置三个页签）。

客户端本身不执行编译、不落盘配置、不直接读任务文件；所有业务数据来自宿主半侧 `index.js` 注册的仅回环 HTTP 端点，所有配置写入经宿主 `configForms` 的 `codewiki` 命名空间热生效。宿主侧端点实现、任务机与调度逻辑见 [扩展编排 API 与 Worker](extension-orchestration-api-and-worker.md)；打包入口与 bundle 注入见 [构建、打包与环境配置](build-packaging-and-configuration.md)。

---

## 1. 模块定位与加载机制

`package.json` 通过 `exports["./client"] = "./client.js"` 暴露客户端入口，并以 `dsh.client.platform: "web"` 声明 Webview 平台。`cordis.patch.yml` 以固定 `id: codewiki` 插入插件配置条目，这与客户端的 `NS = 'codewiki'`（设置命名空间）、`KEY = 'codewiki'`（面板 key）三者严格一致；模块加载 id 则等于 `package.json` 的 `name`（`@ikliml666/dsh-codewiki`），满足 client-modules 按 `nearestPackage` 的 `name` 校验注册者的约束。

```mermaid
flowchart TB
  subgraph Package["打包与注入"]
    Pkg["package.json<br/>exports['./client'] / dsh.client.platform"]
    Patch["cordis.patch.yml<br/>id: codewiki"]
  end

  subgraph Browser["浏览器半侧 client.js"]
    Loader["window.__ModuleLoader__.load<br/>id: @ikliml666/dsh-codewiki"]
    Apply["factory(require) → apply(ctx)<br/>inject: slots / locale / configForms"]
    Style["style[data-plugin]<br/>单次注入 CSS"]
    Locales["zh() / en() 词典"]
    PluginItem["plugins.item<br/>CodewikiCard 设置表单"]
    Main["main (key=codewiki)<br/>CodewikiPanel"]
    PanelList["sidebar.panellist (order=52)<br/>PanelIcon"]
    ReposTab["ReposTab 总览页"]
    Tabs["任务页 / 设置页"]
  end

  subgraph Host["宿主半侧 index.js"]
    CF["configForms 服务 'codewiki'<br/>getSnapshot / subscribe / mutate / whileServed"]
    WS["webServer 6 个回环端点<br/>auth: anonymous + isLoopbackRequest"]
    Svc["createJobService + autoScan"]
    LLM["宿主 llm 服务模型目录"]
  end

  Pkg --> Loader
  Patch -->|"NS=codewiki"| CF
  Loader --> Apply
  Apply --> Style
  Apply --> Locales
  Apply -->|"configForms.whileServed([NS], mount)"| PluginItem
  Apply --> Main
  Apply --> PanelList
  PluginItem --> CF
  Main --> ReposTab
  Main --> Tabs
  ReposTab -->|"GET /api/codewiki/repos<br/>POST /api/codewiki/control"| WS
  Tabs -->|"GET /api/codewiki/jobs<br/>GET /api/codewiki/models<br/>GET /api/codewiki/model-efforts<br/>POST /api/codewiki/control"| WS
  PluginItem -->|"GET /api/codewiki/models<br/>GET /api/codewiki/model-efforts"| WS
  WS --> Svc
  WS --> LLM
  Svc --> CF
```

`apply(ctx)` 的挂载细节：

- 词典注册：`ctx.effect(() => ctx.locale.register(NS, { zh: zh(), en: en() }), 'dscw: dictionaries')`，`tBound = ctx.locale.bind(NS)`；词典值必须是字符串，若为函数 `t()` 会回退返回键名。
- 插件页入口：`mount()` 通过 `ctx.slots.inject('plugins.item', ...)` 注册 `id: NS`、`order: 30`、`locale: NS` 的 `CodewikiCard`，注入 `t: tBound`。若宿主提供 `configForms.whileServed`，则仅在配置服务就绪期间挂载（插件未加载/停用时插件页不显形）；否则直接挂载。
- 侧边栏面板：`ctx.effect` 中成对注册 `main`（`key: KEY` → `CodewikiPanel`）与 `sidebar.panellist`（`id: KEY`、`order: PANEL_ORDER = 52`，排在 `dsh-hindsight-on-demand` 的 50 之后，图标为 `PanelIcon`），返回 disposer 数组供卸载清理。
- 样式：构造 `style.dataset.plugin = '@ikliml666/dsh-codewiki'` 并追加到 `document.head`，重复加载/HMR 时通过 `querySelector` 去重。

---

## 2. 核心组件与职责

| 组件 / 函数 | 层级 | 职责 |
| --- | --- | --- |
| `apply` | 工厂返回对象 | 注册词典、样式、两个挂载点，绑定 `slots` / `locale` / `configForms` |
| `mount` | `apply` 内部 | 注册 `plugins.item` 设置卡片，可包裹在 `configForms.whileServed` 中 |
| `CodewikiCard` | 设置页 | 五个分组的完整配置表单、模型目录级联下拉、自动保存状态条；`view='summary'` 时返回一行简介 |
| `CodewikiPanel` | 侧边栏主视图 | 三页签容器、`/api/codewiki/jobs` 2s 轮询、吞吐采样、任务卡与历史分组、取消与路径复制 |
| `ReposTab` | 总览页签 | 仓库总览统计、调度摘要、仓库清单操作（确认编译 / 更新 / 排除）、`/api/codewiki/repos` 10s 轮询 |
| `PanelIcon` | 侧边栏入口 | 16×16 SVG 摊开的书图标，支持 `props.size` |
| `Skeleton` | 共用 | 三行不同宽度的呼吸骨架条（`rows = [100, 72, 46]`），替代「…」加载态 |
| `Spark` | 任务卡 | 纯 SVG 折线微趋势图，绘制 `tps` 滚动窗口（最多 30 点） |
| `byCreated` / `byUpdated` | 任务排序 | `byCreated` 按创建时间升序，稳定进行中多任务的顺序；`byUpdated` 按更新时间降序选最新历史门面 |
| `toOption` | `CodewikiCard` 内部 | 把目录档位对象 `{id, name}` 或通用档位字符串统一为 `<option>` |
| `line` | `engineLogBlock` 内部 | 把一条 `nativeLogs` 记录拼成 `HH:MM:SS [phase] kind detail` 单行文本 |
| `zh` / `en` | 词典构造 | 返回中英文字符串词典，覆盖设置、阶段、终态、图例、提示与错误全部文案 |

---

## 3. 设置表单 `CodewikiCard`

### 3.1 配置分组与字段

设置页采用多列卡片布局（`[data-dscw-cards]` 三列，1020px 退两列、660px 退一列），五个分组各成一张卡：

| 分组 | 字段 | 交互形态 |
| --- | --- | --- |
| 运行（`secRun`） | `enabled`、`updateReminder`、`autoCommit`、`workspaceOnly`、`techdocs`、`searchEnabled`、`searchIndexWaitMs` | 六个 `Switch` 开关 + 结构索引等待毫秒输入框 |
| 并发与语言（`secScale`） | `serialProjects`、`parallelProjects`、`articleLanguage`、`binaryPath` | 串行开关（开启时禁用并行上限）、1–4 并行数、语言与 `cw` 路径输入 |
| 原生引擎（`secNative`） | `nativeEngine`、`nativeEnginePython`、`nativeEngineEntry`、`nativeEngineTimeoutMs` | 开关 + 解释器路径、入口脚本、超时（0 = 默认 180 分钟） |
| 增量策略（`secIncremental`） | `updateRung`、`updateTauNb`、`updateTauGrow`、`updateTauFull`、`updateTauTree` | `rung` 下拉（空 = 上游默认 3）+ 四个 0–1 阈值，留空不写配置 |
| 编译模型（`secCompile`） | `batchProvider`、`batchModel`、`batchReasoningEffort`、`effortByStage`、`requestLimit`、`emptyStreakLimit` | 目录联动三件套 + 按环节档位 + 请求上限（1–1000）与空产出熔断（0–20） |
| 调度与排除（`secSchedule`） | `autoUpdate`、`autoUpdateMin`、`excludePaths` | 自动更新开关、扫描间隔（最小 5 分钟）、排除路径多行文本框 |

`SAVE_KEYS` 是自动保存的白名单：新增设置字段必须同时加入 `SAVE_KEYS` 与渲染代码，否则改动不会落盘。

### 3.2 模型目录联动与思考档位

编译模型三字段的级联数据源全部来自宿主 `llm` 服务，经两个端点获取：

```mermaid
sequenceDiagram
  participant Card as CodewikiCard
  participant Models as GET /api/codewiki/models
  participant Efforts as GET /api/codewiki/model-efforts
  participant Form as configForms

  Card->>Form: getSnapshot() + subscribe(pull)
  Card->>Models: apiGet(15000ms timeout)
  Models-->>Card: providers[{id, name, models[{id, name}]}]
  Card->>Card: selectedProvider / modelTrio()
  Note over Card: 换 provider 清空 model 与 effort<br/>目录缺失时回退手填 Input
  Card->>Efforts: ?provider=&model=
  Efforts-->>Card: {efforts[{id, name, description}], defaultEffort}
  Card->>Card: useEfforts() → effortChoices
  Note over Card: catalog: 仅列目录档位<br/>generic: 目录未声明时列 GENERIC_EFFORTS<br/>loading/error/unset: 仅显示提示
  Card->>Form: mutate(ops, snap.revision) 500ms 防抖
```

关键约束：

- `catalogError` 非空时，provider 与 model 都退化为手填 `Input`，不阻断保存；已配置但目录中已消失的 provider/model 会保留一个 `__custom` 选项，避免静默丢失配置。
- `useEfforts` 以 `${provider}\u0000${model}` 为缓存键，带 `alive` 标志防止竞态回写。
- `effortChoices.status` 可为 `unset`、`loading`、`error`、`generic`、`catalog`；主「思考程度」与「按环节设档位」共用同一份目录结果。`effortByStage` 把 `['graph','cluster']`、`['articles']`、`['proofread']`、`['validate']` 四组映射到下拉，同组阶段一起写入或一起删除，避免组内键分叉；选中模型不支持的通用档位时由宿主 `llmChat` 兜底剥档重试。

### 3.3 自动保存机制

设置页没有「保存 / 放弃更改」按钮，改动停手 500ms 后自动提交（状态条粘贴在底部，显示 `autoSaveIdle` / `autoSaving` / `autoSaved` / `autoSaveFailed`，出错时出现「立即重试」按钮）。

```mermaid
flowchart TD
  A["setPath / setDraft 改动草稿"] --> B["useEffect: JSON.stringify(draft) !== snapshot.value"]
  B --> C["pendingRef.current = draft<br/>scheduleSave(): 500ms 防抖"]
  C --> D["flush(): savingRef 串行锁"]
  D --> E{"snapshot.status==='ready' && writable?"}
  E -->|否| Z["直接返回"]
  E -->|是| F["validateDraft(d)"]
  F -->|"requestLimit 非 1–1000 整数<br/>或 emptyStreakLimit 非 0–20 整数"| G["setError + saveState='error'<br/>底部常显错误与重试按钮"]
  F -->|通过| H["diff SAVE_KEYS 生成 {op:'set', path:[key], value} 操作数组"]
  H --> I{"ops 为空?"}
  I -->|是| Z
  I -->|否| J["form.mutate(ops, snap.revision)"]
  J -->|"accepted=true"| K["setSaveState('saved') + 清除错误"]
  J -->|"accepted=false / throw"| L["setSaveState('error')"]
  K --> M["finally: savingRef=false<br/>若 pendingRef 已换新草稿 → scheduleSave()"]
  L --> M
  N["组件卸载"] -->|"void flush()"| D
```

- 用 JSON 全量比较而非 `dirty` 标记，避免自动保存 effect 落后一帧导致漏存。
- `scheduleSave` 对定时器调用 `unref?.()`，避免 Node 测试环境被定时器吊住。
- 卸载前补提交一次 `flush()`，防止切换/折叠面板时丢失未落盘草稿。
- 保存冲突（`form.mutate` 返回 false）与只读配置（`snapshot.writable === false`）分别在状态条上给出提示。

---

## 4. 侧边栏面板 `CodewikiPanel`

### 4.1 三页签与按需轮询

面板顶部是「总览 / 任务 / 设置」三个等宽页签（`[data-dscw-p-tabs]`，当前项以 2px 品牌色下划线标识）。三个页签的数据拉取严格隔离，避免无关后台轮询：

| 页签 | 渲染组件 | 轮询端点与周期 | 说明 |
| --- | --- | --- | --- |
| 总览 | `ReposTab`（常驻挂载，非激活时 `display:none` + 暂停轮询） | `GET /api/codewiki/repos`，10s | 切走再切回不销毁组件，避免全 0 假空态与闪烁 |
| 任务 | `CodewikiPanel` 内任务区 | `GET /api/codewiki/jobs`，2s | 仅在 `tab === 'tasks'` 时注册 `setInterval` |
| 设置 | `CodewikiCard` | 目录端点按需拉取 | 复用设置卡片，无任务轮询 |

`apiGet` 在支持 `AbortSignal.timeout` 时附加 15s 超时；`apiPost` 用于所有控制动作，不含超时。

### 4.2 数据流与命令交互

```mermaid
sequenceDiagram
  participant U as 用户
  participant P as CodewikiPanel / ReposTab
  participant J as GET /api/codewiki/jobs
  participant R as GET /api/codewiki/repos
  participant C as POST /api/codewiki/control
  participant S as index.js JobService / autoScan

  U->>P: 打开「任务」页签
  loop 每 2000ms（inFlight 防重叠）
    P->>J: fetch
    J-->>P: {now, jobs: jobSummary[]}
    P->>P: 采样 tps → Spark 30 点窗口<br/>batchProgress 差分 → EWMA 速率与 ETA
    P->>P: JSON 未变且无活动任务则跳过 setJobs
  end
  U->>P: 点击「取消」
  P->>C: {action:'cancel', jobId}
  C->>S: service.cancel(jobId)
  C-->>P: {ok}
  U->>P: 打开「总览」页签
  loop 每 10000ms（激活时）
    P->>R: fetch
    R-->>P: {repos, scheduler, stale, refreshError}
    Note over P: stale=true 且无 refreshError 时<br/>800ms 后补拉一次
  end
  U->>P: 点击「确认编译 / 更新 / 排除」
  P->>C: {action:'confirm'|'compile'|'refresh', cwd?}
  Note over P,C: exclude 先经 configForms.mutate 写 excludePaths<br/>再 POST refresh 使服务端缓存失效
  C->>S: compile({cwd, scope:'auto', confirmed:true})
  C-->>P: {ok, ...result}
  P->>R: 立即 pull() 刷新总览
```

### 4.3 进度与阶段可视化

面板阶段条与引擎八段契约是**两套粒度**，客户端明确分开表达：

- `ACTIVE_STAGES = ['queued','prepare','articles','validate','index','commit']`：排队单列最前；「校对」不再单列，它是质量门死链检查的修复动作，与「校验」同属 `validate` 一格。
- `LEGACY_STAGE = { plan: 'prepare', crosscut: 'articles', review: 'validate' }`：历史任务旧阶段名归一，避免 `indexOf` 得 `-1` 导致步骤条整条熄灭。
- `NATIVE_TO_STEP`：把引擎 `env/graph/cluster → prepare`、`articles → articles`、`proofread/validate → validate`、`index/baseline → index`、`commit → commit` 对齐到面板步骤；`NATIVE_STAGE_KEYS` 把引擎阶段名译成文案，其中与面板同名的阶段复用步骤条标签。
- `ENGINE_PCT` 与 `withinRange` / `nativeSelfPct`：引擎自报 `nativePercent` 是「整轮」百分比，而 prepare 覆盖 FSoft 阶段 1+2，故按 `stage_map.py` 的权重与 `FSOFT_PROGRESS_CEILING=90` 归一化到各段区间（`env 0..100`、`graph 0..36`、`cluster 36..54`、`articles 54..81`、`validate/proofread 81..92`、`index 92..95`）；不在表内的阶段按 0–100 钳制。
- `STAGE_WEIGHTS = { queued:0, prepare:0.24, articles:0.46, validate:0.21, index:0.05, commit:0.04 }` 与 `stageFraction` / `overallPct`：总进度按权重线性推进，阶段内优先取 `nativePercent`，退回 `taskList` 完成率；封顶 99，`done` / `partial` 才显示 100。

分段带 `stageSegments` 是进度条本体，段宽口径随任务状态切换：

| 状态 | 段宽含义 | 说明 |
| --- | --- | --- |
| 进行中（`running`） | `STAGE_WEIGHTS` 进度权重 | 未执行阶段不占宽度也不上色，留透明 spacer 保持总宽稳定 |
| 终态 | `stageTimings` 真实耗时 | 一眼看出时间花在哪一步；`queued` 不进带子，避免把真实阶段压成细线 |
| 老任务无 `stageTimings` | 退回纯色 `[data-dscw-p-bar]` | `hasTimings` / `hasLiveSegments` 判定，不画全 0 空白带 |

色相表 `STAGE_HUE`（queued 210 → prepare 196 → articles 262 → validate 32 → index 152 → commit 220）与 `PREPARE_HUE`（env 184 / graph 196 / cluster 208）用固定色相区分阶段身份，填充宽度表达完成度，两个通道互不抢占；每段最小宽度 3px，使毫秒级阶段仍可见。图例 `stageLegend` 与带子同色，进行中读百分比（写文章时读已写篇数），终态读耗时。准备段细分 `prepareRows` 只在当前处于 `prepare` 且命中 `env/graph/cluster` 时展开，段宽取 `nativeStageTimings` 真实耗时，缺失时按 `PREPARE_WEIGHT = { env:0.08, graph:0.62, cluster:0.30 }` 预估补齐。

吞吐与辅助信息：

- `throughputBadge`：实时通道显示 `tok/s` + `Spark` 折线；批量通道有完成速率时显示篇/分 EWMA 与 ETA，否则显示自 `batchSubmittedAt` 起的执行时长。
- `usageLine`：输入为估算、输出为实测，按 `fmtTok` 缩写为 `k`/`M`，并标注 `overTier2` 超单请求预算的条数。
- `activityRow`：对 `job.notes` 做轻量正则归约，按 `ACTIVITY_TONES` 标绿/黄/红语气，提取 `(articles)` 等阶段标签；最新一条常显于 `data-dscw-p-subline`，其余进「活动流」折叠区。
- `engineLogBlock`：渲染最近 40 条 `nativeLogs`，用 `fmtClock` 把 UTC ISO 转成本地时钟，附 `logFile` 路径与 `logError`；面板不读取可能上 MB 的完整 NDJSON。
- `elapsedSplit` / `fmtMs`：把已用时拆为「排队 / 执行」，亚秒显示 `ms` 而非 `00:00`；`autoCommit` 三态与 `partial` 阻塞原因放在悬停 `title` 中避免撑爆 meta 行。

### 4.4 任务排序、取消与历史折叠

`isActive(job)` 以 `ACTIVE_STAGES.includes(stageOf(job))` 判定活动任务：

- 所有活动任务全部展开，按 `byCreated` 升序排序（`updatedAt` 每帧刷新会让并行任务上下跳动，故不用它排序）。
- 无活动任务时，按 `byUpdated` 取最近一条作为门面，其余进「历史任务」折叠区；历史区按 `cwd` 再分一层 `<details data-dscw-p-repofold>`，同一仓库的几十轮不会把别的仓库挤出视野。
- `cancel(job.id)` 发送 `{ action: 'cancel', jobId }`，`cancelRequested === true` 时按钮禁用并显示 `cancelRequestedLabel`；取消语义由宿主 Worker 裁决，见 [扩展编排 API 与 Worker](extension-orchestration-api-and-worker.md)。
- `copyPath` 通过 `navigator.clipboard.writeText` 复制 `job.wikiPath`，成功后显示「已复制」1.5s，权限拒绝时静默。
- 多个活动任务时显示并发池概览 `poolSummary`：平均进度、最慢仓库名与排队数，排队任务不计入平均。
- 渲染过程包在 `try/catch` 中，构建期异常直接显示为 `Panel error: <stack>`，避免整块白屏。

---

## 5. 总览页 `ReposTab`

`ReposTab` 的数据是宿主 `/api/codewiki/repos` 返回的仓库状态快照（服务端以有界并发 8 跑 `cw status` + 30s SWR 缓存 + 单飞刷新构建）。快照缓存在面板闭包 `reposSnapshotCache` / `reposSnapshotAt` 中，切页签不丢数据，组件重挂载也能先渲染上次真实快照。

### 5.1 统计与调度摘要

- 统计条五格：`overviewPending`（待确认）、`overviewStale`（有变更）、`overviewBusy`（编译中）、`overviewClean`（干净）、`overviewTotal`（仓库总数）。已排除的仓不参与任何一格计数。
- 调度区显示 `scheduler.enabled`、`intervalMin`、`scanning`、上次扫描时间与统计（扫描 / 提交 / 工作区外跳过 / 待确认），并按 `lastScan + intervalMin * 60000` 估算下次扫描时间。
- 清单按 `rankOf` 待办优先排序：待确认（0）→ 有变更（1）→ 未初始化/未编译（2）→ 干净（3）→ 出错（4）→ 已排除（5），同档内有 `lastJob` 者优先；每行左侧用色条强调前几档。

### 5.2 仓库操作

| 操作 | 触发条件 | 客户端动作 |
| --- | --- | --- |
| 确认编译 `confirmCompile` | `needsConfirm && !excluded`（从未编译过 wiki，自动调度不替用户决定） | `POST /api/codewiki/control` `{action:'confirm', cwd}` |
| 更新 `compile` | `state === 'stale' && !needsConfirm` | `POST /api/codewiki/control` `{action:'compile', cwd}` |
| 排除 / 取消排除 `toggleExclude` | 每行常驻按钮 | 读 `form.getSnapshot()`，按 `/[\n;，,]+/` 拆分 `excludePaths`，归一化路径比较后增删，`form.mutate` 提交；成功后 `POST {action:'refresh'}` 并立即 `pull()` |

首次确认后才走普通编译路径，不会二次弹确认；手动编译按钮本身就是用户确认。`pull()` 以 `inFlightRef` 防重叠，仅当 `JSON.stringify(next)` 与 `lastRawRef` 不同才 `setData`，避免空闲期每 10s 重渲染整棵列表；服务端返回 `stale === true` 且无 `refreshError` 时安排 800ms 后补拉。加载失败时展示 `overviewLoadError` 与「重试」按钮，刷新失败但已有旧数据时展示 `overviewRefreshError` 并保留旧结果。

---

## 6. 宿主端点契约

六个路由均由宿主 `index.js::installWebServer` 注册为 `kind: 'exact'`、`auth: 'anonymous'`，并统一经 `isLoopbackRequest` 守卫（非回环写请求返回 403）；客户端只调用其中五个：

| 路径 | 方法 | 客户端用途 | 请求 / 响应要点 |
| --- | --- | --- | --- |
| `/api/codewiki/jobs` | GET | 任务页轮询（2s） | 返回 `{now, jobs: jobSummary[]}`，含阶段、计时、原生观测、最近 40 条日志与 `queueAhead` |
| `/api/codewiki/repos` | GET | 总览页轮询（10s） | 返回 `{repos, scheduler, stale, refreshError}`，含每仓状态、`lastJob`、`needsConfirm` |
| `/api/codewiki/models` | GET | 设置页模型目录 | 返回 `{providers, ok?, error?}`，30s 服务端缓存；失败时客户端降级手填 |
| `/api/codewiki/model-efforts` | GET | 思考档位下拉 | 查询参数 `provider`、`model`，返回 `{efforts, defaultEffort, ok?, error?}`，60s 缓存 |
| `/api/codewiki/control` | POST | 取消、编译、确认、刷新 | `{action:'cancel', jobId}` / `{action:'compile', cwd}` / `{action:'confirm', cwd}` / `{action:'refresh'}` |
| `/api/codewiki/logs` | GET | 仅宿主提供 | 客户端当前只渲染 `job.nativeLogs` 内存尾部，未直连该完整日志翻页端点 |

---

## 7. 国际化与样式约定

`zh()` / `en()` 返回结构完全对齐的纯字符串词典，覆盖设置分组与字段说明、运行/编译阶段、原生引擎九段、终态、图例、调度、空态、错误与排队提示。所有文案经 `tBound(key)` 读取；`.replace('{error}', ...)`、`.replace('{n}', ...)` 处理少量插值。`stageLabel`、`stateLabel`、`kindLabelOf`、`stepName` 通过首字母大写拼键动态取词。

样式全部使用宿主 `--dsw-alias-*` 设计变量以适配浅色/深色主题，关键约定：

- 设置卡片采用 CSS `columns` 多列 + `break-inside: avoid-column`，窄屏逐级退化为两列/一列；开关行标签与控件同行。
- 侧边栏面板骨架屏 `dscw-shimmer`、活动指示与实时徽标 `dscw-pulse` 均在 `@media (prefers-reduced-motion: reduce)` 下关闭动画。
- 可折叠行统一用 `::before` 画 `▸` 指示器并在 `[open]` 时旋转 90°，不依赖浏览器原生 marker。
- 等宽数字 `font-variant-numeric: tabular-nums` 用于进度、耗时、吞吐、统计与图例，保证刷新时不抖动。

---

## 8. 与其他模块的关系

- [扩展编排 API 与 Worker](extension-orchestration-api-and-worker.md)：提供本模块消费的全部 HTTP 端点、`jobSummary` 数据契约、原生引擎阶段映射与自动更新调度状态；`configForms` 的 `codewiki` 命名空间由该侧 Config schema 定义。
- [任务持久化、日志与更新阶段支持](job-persistence-logging-and-update-stage-support.md)：定义任务现场文件、NDJSON 引擎日志与 `isTerminalStage`，间接决定面板可见的任务列表与日志尾部。
- [FSoft_Engine_JS_Runtime](fsoft-engine-js-runtime.md) 与 [FSoft_Engine_Python_Runtime](fsoft-engine-python-runtime.md)：产生 `nativeStage`、`nativePercent`、`nativeStageTimings`、`nativeLogs` 与 `nativeResult`，是进度条细分、引擎日志与质量门/落地结果的来源；`ENGINE_PCT` 的区间界值与 [FSoft_Engine_Python_Runtime：入口与通道守卫](fsoft-engine-python-runtime-entry-and-channel-guard.md) 中的 `stage_map.py` 权重对齐。
- [Workspace_Search_and_Indexing](workspace-search-and-indexing.md)：`searchEnabled`、`searchIndexWaitMs` 开关在本设置页编辑，实际检索索引由该模块实现。
- [构建、打包与环境配置](build-packaging-and-configuration.md)：`package.json` 的 `exports["./client"]`、`dsh.client.platform: "web"` 与 `cordis.patch.yml` 的 `id: codewiki` 是客户端加载与命名一致性的前提。
