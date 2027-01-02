---
title: CodeWiki 客户端 UI 与宿主集成（client.js）
type: module
source_files:
  - client.js
tags: []
generated_by: fsoft-native
fsoft_page: Extension_UI,_Command_Controller,_and_Host_Integration/client.js.md
---
# CodeWiki 客户端 UI 与宿主集成（client.js）

`client.js` 是 `@ikliml666/dsh-codewiki` 插件运行在浏览器半侧的模块，通过 `window.__ModuleLoader__.load` 注册（模块 id 与 `package.json` 的 `name` 一致：`@ikliml666/dsh-codewiki`），负责把插件的设置表单与编译任务面板注入 DSH 宿主界面。它不直接执行编译，而是经 `configForms` 读写配置、经回环 HTTP 端点读取宿主半侧 `index.js` 暴露的任务与仓库总览数据，并触发取消、编译、确认与排除等操作。

宿主半侧的服务注册、任务队列、自动调度与六个 HTTP 端点的实现见 [index.js.md](index-js.md)，bundle patch 的配置装配方式见 [cordis.patch.yml.md](cordis-patch-yml.md)，编译引擎与阶段契约见 [CodeWiki_Generation_Engine_Pipeline.md](codewiki-generation-engine-pipeline.md)。

## 核心职责

| 职责 | 实现 | 依赖 |
| --- | --- | --- |
| 插件设置表单 | `CodewikiCard`、`zh`、`en`、自动保存逻辑 | `configForms`、`/api/codewiki/models`、`/api/codewiki/model-efforts` |
| 侧边栏任务面板 | `CodewikiPanel`、`Skeleton`、`Spark`、`byUpdated`、`byCreated` | `/api/codewiki/jobs`、`/api/codewiki/control` |
| 仓库总览与调度操作 | `ReposTab` | `/api/codewiki/repos`、`/api/codewiki/control`、`configForms` |
| 面板入口图标 | `PanelIcon` | `sidebar.panellist` slot |
| 插槽与词典注册 | `mount`、`apply` | `slots`、`locale`、`configForms` |

## 整体架构

```mermaid
flowchart LR
  subgraph Browser["浏览器半侧 client.js"]
    Loader["window.__ModuleLoader__.load"]
    Apply["apply(ctx)"]
    Docs["词典 zh / en 与样式表"]
    Card["CodewikiCard 设置卡片"]
    Panel["CodewikiPanel 任务面板"]
    Repos["ReposTab 仓库总览"]
    Icon["PanelIcon"]
    Helper["Skeleton / Spark / byUpdated / byCreated / line / toOption / mount"]
  end

  subgraph Host["DSH 宿主"]
    Slots["slots"]
    Locale["locale"]
    Forms["configForms 命名空间 codewiki"]
    Web["webServer 回环路由"]
  end

  subgraph Backend["宿主半侧 index.js"]
    Svc["JobService 任务队列与 jobSummary"]
    Sched["autoScan 自动调度"]
    Config["liveConfig / Config schema"]
    Llm["llm 模型目录"]
  end

  Loader --> Apply
  Apply --> Docs
  Apply --> Card
  Apply --> Panel
  Apply --> Icon
  Apply --> Helper
  Panel --> Repos
  Apply --> Slots
  Apply --> Locale
  Apply --> Forms
  Card --> Forms
  Repos --> Forms
  Card --> Web
  Panel --> Web
  Repos --> Web
  Web --> Svc
  Web --> Sched
  Web --> Config
  Web --> Llm
```

两个挂载点由文件头注释明确约定：

1. `plugins.item`（`id = codewiki`）：与 profile patch 条目和 `configForms` 命名空间一致，渲染设置表单 `CodewikiCard`。
2. `main` + `sidebar.panellist`（`key = id = codewiki`）：侧边栏面板 `CodewikiPanel`，面板入口图标为 `PanelIcon`，`PANEL_ORDER = 52`（排在 `dsh-hindsight-on-demand` 的 50 之后）。

## 注册与生命周期

`apply(ctx)` 声明 `inject: ['slots', 'locale', 'configForms']`，注册词典后按宿主能力条件挂载设置项：

```mermaid
flowchart TD
  A["apply(ctx)"] --> B["locale.register('codewiki', { zh, en })"]
  B --> C["form = configForms.get('codewiki')"]
  C --> D{"configForms.whileServed 可用?"}
  D -->|是| E["effect: whileServed(['codewiki'], mount)"]
  D -->|否| F["直接 mount()"]
  E --> G["mount: slots.inject('plugins.item', CodewikiCard)"]
  F --> G
  G --> H["effect: slots.inject('main', CodewikiPanel)"]
  H --> I["effect: slots.inject('sidebar.panellist', PanelIcon)"]
  I --> J["返回 disposer 数组，卸载时逐个清理"]
```

- `mount` 是 `apply` 内部的局部函数，注册 `plugins.item` 时使用 `order: 30`、`label: () => tBound('title')`、`inject: () => ({ t: tBound })`；只有在宿主服务 `codewiki` 命名空间期间才出现（插件未加载或停用时插件页不显形）。
- 词典键均为字符串值；文件头特别提示词典值若为函数，`t()` 会回退返回键名，因此 `zh()`、`en()` 返回的是全量字符串字典。
- 样式表以 `style.dataset.plugin = '@ikliml666/dsh-codewiki'` 注入 `document.head`，并在注入前检查同名 `data-plugin` 节点，避免 HMR 或重复加载时堆叠样式。
- 三个 `ctx.effect` 分别负责词典、插件设置项和侧边栏面板；面板的两个 `slots.inject` disposer 以数组形式在 effect 清理函数中统一释放（对已卸载的 disposer 做静默容错）。

## 核心组件与内部辅助

| 组件 / 辅助 | 类型 | 说明 |
| --- | --- | --- |
| `CodewikiCard` | React 组件 | 设置页完整表单；`view === 'summary'` 时返回 `t('summary')` 一行简介 |
| `CodewikiPanel` | React 组件 | 侧边栏面板，含「总览 / 任务 / 设置」三页签 |
| `ReposTab` | React 组件 | 总览页，展示仓库状态统计、调度信息与仓库清单操作 |
| `PanelIcon` | React 组件 | 摊开的书形 SVG 图标，尺寸默认 16，支持 `props.size` |
| `Skeleton` | 渲染函数 | 加载骨架，`rows` 默认 `[100, 72, 46]`，输出 `[data-dscw-p-skel]` 呼吸条 |
| `Spark` | 渲染函数 | `tps` 微趋势 SVG 折线（30 点滚动窗口），数据不足 2 点返回 `null` |
| `byUpdated` | 比较函数 | 按 `updatedAt ?? createdAt` 降序排列任务，用于「最近一条」与历史排序 |
| `byCreated` | 比较函数 | 按 `createdAt ?? updatedAt` 升序（同值再按 `id`）排列进行中任务，避免心跳刷新 `updatedAt` 导致并行任务上下跳动 |
| `onScroll` | 局部函数 | `CodewikiCard` 内滚动的分区联动：取 `getBoundingClientRect().top <= 120` 的最靠下分区作为 `activeSec` |
| `en` / `zh` | 字典工厂 | 返回英文 / 中文全量文案字典，供 `locale.register` 使用 |
| `mount` | 局部函数 | 在 `apply` 内注册 `plugins.item` 插槽 |
| `line` | 局部函数 | `engineLogBlock` 内单条引擎日志行格式化（时间戳、阶段、类别、详情；HTTP 调用行末尾追加 `e.tools` 说明） |
| `toOption` | 局部函数 | `stageRow` 内阶段档位下拉的选项构造，兼容目录对象 `{ id, name }` 与通用档位裸字符串 |

除上述组件外，文件还包含若干纯函数用于阶段换算与格式化：`withinRange`、`stageOf`、`stageLabel`、`nativeStageName`、`stateLabel`、`kindLabelOf`、`progressBar`、`repoName`、`fmtMs`、`activityRow`、`fmtTok`、`fmtDur`、`fmtAgo`、`fmtClock`、`stepName`、`timingsOf`、`lastTimedStage`、`stageFraction`、`stageRows`、`prepareRows`、`stageWeight`、`hasTimings`、`hasLiveSegments`、`stageSegments`、`expandPrepareRows`、`stageLegend`、`overallPct`、`poolSummary`、`throughputBadge`、`usageLine`、`engineLogBlock`、`validateDraft`、`flush`、`scheduleSave`、`apiGet`、`apiPost`。

`CodewikiCard` 内部的局部辅助还包括表单布局与模型控件相关的一批：`SECTIONS`（分区定义）、`jumpTo`、`sectionShell`、`row`、`switchRow`、`pickControl`、`useEfforts`、`choicesFrom`、`effortHintFor` / `effortHint`、`effortField`、`modelTrio`、`fallbackPair`、`parseRef`（内联的 `provider/model` 解析）、`stageRefOf`（阶段模型引用）、`setStageField`（写 `modelByStage` / `effortByStage`）、`stageRow`（单阶段一行的模型 + 档位控件）；面板侧另有 `nativeSelfPct`、`articlesWrittenNum`、`articlesCountText`、`isWritingArticles`。

## 设置表单（CodewikiCard）

### 字段分组与自动保存

表单改为「顶部分区导航 + 七个分区」的纵向结构（`[data-dscw-nav]` 导航条 + `[data-dscw-sec]` 分区），不再一次铺开多张卡片；导航项由 `SECTIONS` 定义，点击调用 `jumpTo(id)` 滚动到对应分区，滚动时由 `onScroll` 反推高亮当前分区（`top <= 120` 的最靠下一个分区）：

1. **编译模型**（`secCompile`，id `model`）：`batchProvider`、`batchModel`、`batchReasoningEffort`，以及默认收起、标题行带启用摘要的备选模型折叠区（`fallbackProvider`、`fallbackModel`、`fallbackReasoningEffort`）。
2. **阶段模型与档位**（`secStages`，id `stages`）：`modelByStage` 与 `effortByStage`，由 `stageRow` 渲染「模块聚类 / 文章写作 / 语义校对」三行（每行一个模型下拉 + 一个档位下拉），下方按需显示主模型与各阶段模型的档位状态提示，并附「只列会调用模型的阶段」与阶段模型说明。
3. **请求与并发**（`secLimits`，id `limits`）：`requestLimit`、`emptyStreakLimit`、`leafNoProgressLimit`，以及三个 1–8 的并发项 `staleFixConcurrency`、`overviewRefreshConcurrency`、`proofreadConcurrency`。
4. **增量策略**（`secIncremental`，id `incremental`）：`updateRung`，以及归入 `tauGroupTitle` 分组的四个阈值 `updateTauNb`、`updateTauGrow`、`updateTauFull`、`updateTauTree`（留空即用上游默认值，标签右侧角标显示默认值）。
5. **运行**（`secRun`，id `run`）：`enabled`、`updateReminder`、`autoCommit`、`workspaceOnly`、`techdocs`、`searchEnabled`、`searchIndexWaitMs`、`serialProjects`、`parallelProjects`、`articleLanguage`、`binaryPath`。
6. **调度与排除**（`secSchedule`，id `schedule`）：`mainBranchOnly`、`dirtyWorkspaceTask`、`autoUpdate`、`autoUpdateMin`、`excludePaths`。
7. **原生引擎**（`secNative`，id `engine`）：`nativeEngine`、`nativeEnginePython`、`nativeEngineEntry`、`nativeEngineTimeoutMs`。

分区与行布局由局部辅助 `sectionShell(id, title, subtitle, children)`（把分区节点登记到 `secRefs` 供滚动联动）、`row(title, hint, control, opts)` 与 `switchRow(...)` 构造；`pickControl` 从 `modelTrio` / `effortField` / `fallbackPair` 的节点里剥出纯控件，标签与提示统一交给 `row` 渲染。

相比早期版本，`maxConcurrency`、`moduleConcurrency`、`historyCompactionKeep` 三项已从表单与 `SAVE_KEYS` 移除；并发改由 `serialProjects` 与 `parallelProjects`（1–4）表达，新增 `leafNoProgressLimit`（无净进展熔断，0 = 关闭）、`staleFixConcurrency`（写完叶子后陈旧引用修复的按页并发，1–8，默认 2）、`overviewRefreshConcurrency`（增量收尾 Step 6.2b 按层刷新父总览的并发，1–8，默认 2）、`proofreadConcurrency`（质量门报出死链后按页语义校对的并发，1–8，默认 2）、`mainBranchOnly`（仅编译主分支）与 `dirtyWorkspaceTask`（脏工作区定时清理，关闭时立即暂停已建任务）。

所有可持久化字段集中在 `SAVE_KEYS` 白名单中；新增设置项必须同时加入 `SAVE_KEYS` 与渲染代码，否则改动不会落盘。`form.getSnapshot()` 与 `form.subscribe(pull)` 订阅宿主配置快照，仅当 `snapshot.status === 'ready'` 且 `revision` 变化时才用 `structuredClone(snap.value)` 覆盖草稿，避免保存回收读打断用户正在编辑的内容。

```mermaid
flowchart TD
  A["用户修改 draft"] --> B["effect 比较 JSON.stringify(draft) 与 snapshot.value"]
  B -->|不同| C["pendingRef.current = draft，scheduleSave()"]
  C --> D["500ms 防抖后 flush()"]
  D --> E{"snapshot ready 且 writable?"}
  E -->|否| Z["跳过提交"]
  E -->|是| F["validateDraft(draft)"]
  F -->|不合法| G["setError + data-state=error，底部常显校验文案与重试按钮"]
  F -->|合法| H["按 SAVE_KEYS 计算差异 ops"]
  H -->|无差异| Z
  H -->|有差异| I["form.mutate(ops, snap.revision)"]
  I -->|accepted| J["setSaveState('saved')，清除错误"]
  I -->|冲突或异常| K["setSaveState('error')，提示冲突/保存失败"]
  J --> L["savingRef.current = false"]
  K --> L
  L --> M{"保存期间 pendingRef 已换新草稿?"}
  M -->|是| C
  M -->|否| N["等待下一次改动"]
```

- 串行提交：`savingRef` 保证上一次 `mutate` 回读完成前不并发提交；保存期间的新修改由 `pendingRef` 保留并触发新一轮排期。
- 卸载前 `flush()` 补提交，避免切页签或折叠面板时丢失刚改的值；防抖定时器在卸载时清理并调用 `unref?.()` 以兼容 Node 测试环境。
- 校验规则：
  - `requestLimit`：1–1000 的整数（`invalidRequestLimit`）。
  - `emptyStreakLimit`：0–20 的整数，0 表示关闭；缺字段不拦截老配置（`invalidEmptyStreakLimit`）。
  - `leafNoProgressLimit`：0–30 的整数，0 表示关闭；缺字段不拦截（`invalidLeafNoProgressLimit`）。
  - `staleFixConcurrency`、`overviewRefreshConcurrency`、`proofreadConcurrency`：各为 1–8 的整数，缺省按默认 2；缺字段不拦截（`invalidStaleFixConcurrency` / `invalidOverviewRefreshConcurrency` / `invalidProofreadConcurrency`）。
  - `modelByStage`：每个非空值必须是 `provider/model` 形式，由内联的 `parseRef` 判定，格式非法在保存前拦住（`invalidStageModel`）。
- 状态条 `[data-dscw-bar]` 粘底，用 `idle / saving / saved / error` 四种状态与「改动会自动保存 / 保存中… / 已保存 / 保存失败，稍后会重试」文案；仅出错或校验失败时显示「立即重试」按钮；只读快照追加 `readonlyHint`。

### 模型目录联动

`CodewikiCard` 挂载时拉取 `GET /api/codewiki/models` 获取 `{ providers }`；失败时 `catalogError` 有值，提供商与模型输入框降级为手填形态，不阻断保存。选中 `provider` 与 `model` 后，`useEfforts` 二次请求 `GET /api/codewiki/model-efforts?provider=...&model=...` 获取 `{ efforts, defaultEffort }`。

```mermaid
flowchart LR
  A["GET /api/codewiki/models"] --> B{"catalogError?"}
  B -->|是| C["提供商/模型手填 Input"]
  B -->|否| D["provider 下拉 + 目录内 model 下拉"]
  D --> E["切换 provider 清空 model 与 effort，并填入该 provider 首个模型"]
  D --> F["目录外已配置值保留 __custom 选项，避免静默丢失"]
  D --> G["useEfforts(provider, model)"]
  C --> G
  G --> H["GET /api/codewiki/model-efforts"]
  H --> I{"efforts 状态"}
  I -->|catalog| J["只列目录声明档位"]
  I -->|generic| K["目录未声明：列出 GENERIC_EFFORTS"]
  I -->|loading / unset / error| L["显示对应提示，等待或保持模型默认档"]
  J --> M["batchReasoningEffort 与各阶段行共用 choicesFrom"]
  K --> M
```

- `GENERIC_EFFORTS = ['off', 'low', 'medium', 'high', 'xhigh', 'max']`；当模型目录未声明 efforts 时供手动指定，若模型不支持所选值，由宿主 `llmChat` 兜底剥档重试，不会失败。
- 阶段模型与档位由 `stageRow(stage, labelKey, ref, effortsState)` 渲染，只列真正调用模型的三个阶段：`cluster` / `articles` / `proofread`（依赖图、质量门、索引与提交不调用模型）。每行两个下拉：模型下拉的首项为「跟随主模型（…）」，其余按提供商 `optgroup` 列出目录模型，目录外已配置值保留 `__custom` 选项；档位下拉留空时，跟随主模型时显示全局兜底档（`effortByStageFallback` + 主模型 `defaultEffort`），配了独立模型时显示「模型默认档」。
- 阶段模型引用由 `stageRefOf(stage)`（内联的 `parseRef`，与 `lib/engine/stage-models.js` 的 `parseModelRef` 同口径）从 `modelByStage[stage]` 解析，三个阶段各有一套 `useEfforts` 状态（跟随主模型时复用主模型状态）；`setStageField` 写入或删除 `modelByStage` / `effortByStage` 的对应键。`toOption` 统一目录对象与通用档位字符串的显示格式。
- 思考档位控件抽成 `effortField({ pKey, eKey, st, showLabel })`，思考状态判定由 `choicesFrom(provider, state)` 返回 `unset / loading / error / generic / catalog`，提示文案由 `effortHintFor(status, st)` 生成；主模型、备选模型与三个独立阶段模型各有一套 `useEfforts` 状态，阶段行跟随主模型时复用主模型状态。
- 备选模型用 `fallbackPair()`，整块装在默认收起的折叠区里：折叠按钮 `[data-dscw-foldbtn]` 显示 `fallbackSummaryOn`（已启用 · `provider/model`）或 `fallbackSummaryOff`（未启用）摘要，展开后才出现两个下拉。模型下拉把 `fallbackProvider` + `fallbackModel` 打包成 JSON 值并按提供商 `optgroup` 分组，首项为「不启用备选模型」；旁边是 `fallbackReasoningEffort` 下拉（复用 `effortField`）。清空或在目录外保留已配置组合，避免静默丢配置；备选模型是通道级兜底，阶段模型不可用时整轮切到备选。

## 侧边栏面板（CodewikiPanel）

面板顶部显示标题与进行中任务数（`runningCount`），下方是三个等宽下划线页签：`tabOverview`（总览）、`tabTasks`（任务）、`tabSettings`（设置）。总览页常驻挂载、非激活时仅以 `display: none` 隐藏并暂停轮询，避免切回时出现短暂全 0 假空态；设置页直接内嵌 `CodewikiCard`；仅在「任务」页激活时轮询 `GET /api/codewiki/jobs`（`POLL_MS = 2000`）。

```mermaid
flowchart TD
  A["CodewikiPanel 挂载"] --> B["tab 状态"]
  B -->|overview| C["ReposTab active=true，轮询 /api/codewiki/repos（10000ms）"]
  B -->|settings| D["内联 CodewikiCard"]
  B -->|tasks| E["轮询 /api/codewiki/jobs（2000ms，inFlight 防重叠）"]
  E --> F["采样 tps 到 sparkRef（30 点），batchProgress 差分算 EWMA 速率到 batchRateRef"]
  F --> G{"JSON.stringify(arr) 与上次相同且无活动任务?"}
  G -->|是| H["不 setJobs，避免空闲期重渲染"]
  G -->|否| I["setJobs(arr) + setErr(null)"]
  I --> J["按 cwd 分组并排序"]
  J --> K["actives 进行中卡片 + shown 最近一条 + rest 历史折叠"]
  K --> L["jobCard 渲染阶段分段带 / 图例 / 用量 / 活动流 / 引擎日志"]
```

### 任务分组与展示

- `isActive(job)` 判断 `ACTIVE_STAGES.includes(stageOf(job))`；`stageOf` 通过 `LEGACY_STAGE`（`plan → prepare`、`crosscut → articles`、`review → validate`）兼容历史阶段名。
- 按 `cwd` 分组保持首次出现顺序，组内按 `byUpdated` 降序；进行中任务全部展开并各自显示仓库名（`showCwd = true`），它们按 `byCreated` 升序排列（`updatedAt` 会被心跳与进度刷新，用它排序会让并行任务互相换位跳动）；无进行中时仅展示最近更新的一条，其余进入「历史任务」折叠区，并按仓库再次折叠（`[data-dscw-p-repofold]`）。
- `jobCard` 顶部展示 `kind` 标签、仓库名、阶段标签（进行中带 `data-running` 脉动）、`throughputBadge` 与「取消」按钮（`cancelRequested` 时显示「取消中…」并禁用）。
- 进度行由三部分组成：大号百分比、阶段分段带（或纯色进度条兜底）、当前阶段与实时计时（`headMeta`）。`isWritingArticles(job)`（原生通道处于 `articles` 阶段）时，头部与阶段说明给的是已写篇数（`articlesCountText`），而不是百分比。
- 次要信息合并为 `[data-dscw-p-subline]`：已写篇数、失败数、引擎阶段与质量门/落地结果、排队/执行拆分用时、自动提交结果、`usageLine`、最新一条备注（仅最新一条常显，其余进活动流折叠）。
- `partial` 终态把首个阻塞原因挂到卡片 `title` 悬停显示，避免撑爆 meta 行；`autoCommit.reason` 同样放进 `title`。
- 排队任务若带 `queueAhead`（由宿主 `/api/codewiki/jobs` 注入），显示「在等：…」。
- 可折叠区包括：`activity`（去掉最新一条后的历史备注，按 `ACTIVITY_TONES` 正则判定 `error / warn / ok / plain` 语气并解析阶段标签）、`engine-log`（最近 40 条 `nativeLogs`，附带完整日志路径，避免 2s 轮询下载 MB 级 NDJSON）、`tasklist`（逐篇清单）、`wikiPath` 复制按钮。

### 阶段进度算法与分段可视化

面板阶段条固定六步 `ACTIVE_STAGES = ['queued', 'prepare', 'articles', 'validate', 'index', 'commit']`；`prepare` 内部可展开 `PREPARE_STAGES = ['env', 'graph', 'cluster']`。

| 阶段 | `STAGE_WEIGHTS`（进行中） | `STAGE_HUE` | 说明 |
| --- | --- | --- | --- |
| `queued` | 0 | 210 | 不占分段带宽，排队时长单独报 |
| `prepare` | 0.24 | 196 | 探测环境 + 解析代码图 + 聚类模块 |
| `articles` | 0.46 | 262 | 写文章 |
| `validate` | 0.21 | 32 | 校验与语义校对（校对归入本步） |
| `index` | 0.05 | 152 | 建索引、推进基线 |
| `commit` | 0.04 | 220 | 提交产物 |

- `NATIVE_TO_STEP` 将引擎八段契约映射到五步：`env/graph/cluster → prepare`、`articles → articles`、`proofread/validate → validate`、`index/baseline → index`、`commit → commit`。面板阶段条是粗粒度六步，引擎自报的 `nativeStage` 另起一项显示为「引擎阶段」，两者不混用。
- `stageFraction` 决定每阶段完成度（0..1）：已过为 1、未到为 0；当前阶段优先取 `nativePercent`，`prepare` / `articles` / `validate` / `index` 分别用 `withinRange(…, nativePercent)` 归一化到自身区间，否则回退 `taskList` 完成率。`overallPct` 按权重求和并封顶 99，`done` / `partial` 才报 100。引擎阶段自身的百分比统一由 `nativeSelfPct(job)` 归一化（无区间的阶段直接取整）。
- `ENGINE_PCT` 归一化区间来自 `lib/engine/python/stage_map.py` 的 `FSOFT_STAGE_WEIGHTS={1:0.40, 2:0.20} × FSOFT_PROGRESS_CEILING=90`：`env [0,100]`、`graph [0,36]`、`cluster [36,54]`、`articles [54,81]`、`proofread/validate [81,92]`、`index [92,95]`。不归一化会让 `graph` 跑完只显示 36%，刚进 `articles` 就直接显示 54%。
- `prepareRows` 仅在 `stageOf(job) === 'prepare'` 且 `nativeStage ∈ PREPARE_STAGES` 时展开；已跑完子段用 `nativeStageTimings` 的真实耗时定宽，未跑到的用 `PREPARE_WEIGHT = { env: 0.08, graph: 0.62, cluster: 0.30 }` 按预估补齐，避免段宽跳变。子段色相 `PREPARE_HUE = { env: 184, graph: 196, cluster: 208 }`。
- 分段带宽度的口径随状态切换：进行中用 `STAGE_WEIGHTS` 进度权重，终态用 `timingsOf(job)` 的真实耗时，因此终态一眼可见「时间花在哪一步」；`queued` 不进带子。未执行的阶段既不占宽也不上色，剩余权重由透明 spacer 占位以保持总宽稳定。每段设 `min-width: 3px`，保证毫秒级阶段仍可见。
- `stageLegend` 与分段带同色同口径：只列已达阶段，进行中读百分比（`articles` 段且正在写文章时改读已写篇数 `articlesWrittenNum`）、终态读耗时，当前阶段加粗，失败段标红。
- `poolSummary` 在多个任务同时运行时给出平均进度与最慢仓库名，排队任务不计入平均并单独报排队数。

### 吞吐、用量与格式化

- `throughputBadge`：实时通道显示 `tok/s` + `Spark` 折线；批量通道若有 `batchProgress` 与 EWMA 速率则显示「篇/分」与 ETA，否则显示自 `batchSubmittedAt` 起算的执行时长。
- `usageLine`：输入为提交时估算、输出为响应实测，分列 `batchChannel` / `realtimeChannel` 请求数，并用警告色显示 `overTier2`（超单请求预算数）。
- `fmtMs` 对亚秒返回 `ms` 而非 `00:00`；`fmtClock` 将后端 UTC ISO 日志时间戳按本地时区显示，避免误判为几小时无动静。

## 仓库总览（ReposTab）

`ReposTab` 从 `GET /api/codewiki/repos` 拉取仓库快照，默认 10 秒轮询（`REPOS_POLL_MS`）；返回 `stale === true` 且无 `refreshError` 时 800ms 后补拉一次，配合服务端 SWR 缓存。快照缓存在面板闭包 `reposSnapshotCache` / `reposSnapshotAt` 中，切页签不丢数据。

```mermaid
flowchart TD
  A["pull() 10s 轮询 /api/codewiki/repos"] --> B["JSON 内容未变则不 setState"]
  B --> C["统计条：待确认 / 有变更 / 编译中 / 干净 / 仓库总数"]
  C --> D["按 rankOf 待办优先排序"]
  D --> E["调度摘要：开关、间隔、上次扫描、下次扫描与统计"]
  E --> F["仓库行操作"]
  F --> G["confirmCompile → POST /control { action: 'confirm', cwd }"]
  F --> H["compile → POST /control { action: 'compile', cwd }"]
  F --> I["toggleExclude → form.mutate(['excludePaths']) + POST /control { action: 'refresh' }"]
```

- 统计条五格中已排除仓库不参与任何计数；`rankOf` 把待确认（0）、有变更（1）排前，出错（4）、已排除（5）沉底，并对 `rank=0/1/4` 加左侧强调线。
- 调度摘要由后端实时合并 `schedState`：扫描开关、间隔、上次扫描时间、扫描中状态、下次扫描估算及 `scanned / submitted / noopScanLabel（无变化跳过） / busyScanLabel（已有任务） / skipped (outside workspace) / pending` 统计（后三类仅在计数非零时追加）；刷新失败时在列表上方显示 `overviewRefreshError`，首次加载失败则显示带「重试」按钮的错误态。
- `toggleExclude` 与设置卡共用 `configForms` 保存链路，按大小写不敏感的路径规范化比对 `excludePaths`（支持换行、分号、逗号分隔），`form.mutate` 成功后调用 `action: 'refresh'` 让服务端总览缓存失效并立即重拉。
- `confirmCompile` 处理首次编译确认：后端 `pendingConfirm` 对「无任务历史 + 无 wiki」的仓库只登记不提交，用户点击「确认编译」后才走普通编译路径（带 `confirmed: true`）。「排除」与「确认」是用户对首次编译的两种表态。
- 每行仓库展示状态标签、文章数、变更文件数、最近一次任务的 `kind / stage / auto / lastCompile`、进行中任务的批次进度与 tps，以及进度条。当最新任务已对齐（`status=clean`）却仍有排队中的增量任务时，改为显示 `cleanQueuedHint`（源码无新变化 · 放行时将自动核对跳过），避免并列出「最新」与「增量 · 排队中 · 自动」的矛盾信息。

## 组件交互与数据流

以下时序图把配置读写、任务轮询与用户操作串在一起，展示浏览器半侧与宿主半侧之间的调用关系：

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户
  participant C as CodewikiCard
  participant P as CodewikiPanel / ReposTab
  participant F as configForms
  participant W as webServer 回环路由
  participant S as JobService / autoScan

  U->>C: 修改设置字段
  C->>F: getSnapshot() 与 subscribe(pull)
  C->>F: 500ms 防抖后 mutate(ops, revision)
  F-->>C: 返回 accepted 与新 revision
  C->>F: pull 触发草稿同步

  U->>P: 打开侧边栏面板
  P->>W: GET /api/codewiki/repos
  W->>S: 读取仓库状态与 scheduler 统计
  S-->>W: repos 快照
  W-->>P: repos 快照（可能 stale=true）

  U->>P: 切到任务页签
  loop 每 2000ms（仅任务页激活时）
    P->>W: GET /api/codewiki/jobs
    W->>S: service.list({ panel: true })
    S-->>W: jobSummary 数组与 queueAhead
    W-->>P: jobs 数组
    P->>P: 采样 tps 与 EWMA 速率，按 cwd 分组渲染
  end

  U->>P: 点击取消
  P->>W: POST /api/codewiki/control cancel { jobId }
  W->>S: service.cancel(jobId)
  S-->>W: ok / 404

  U->>P: 点击确认编译或更新
  P->>W: POST /api/codewiki/control confirm 或 compile { cwd }
  W->>S: generateDef.execute({ cwd, scope, confirmed: true })
  S-->>W: 提交结果
  W-->>P: ok 与 jobId

  U->>P: 点击排除或取消排除
  P->>F: mutate([{ op: 'set', path: ['excludePaths'] }], revision)
  P->>W: POST /api/codewiki/control refresh
  W->>S: 清空 reposCache
  P->>W: 立即再次 GET /api/codewiki/repos
```

## 宿主 API 契约

所有端点由宿主半侧 `index.js` 的 `installWebServer` 注册，声明 `auth: 'anonymous'` 且由 `isLoopbackRequest` 守卫（非回环写 `403 loopback only`）；客户端用原生 `fetch`，`apiGet` 带 15 秒 `AbortSignal.timeout`（环境不支持时省略），`apiPost` 发送 `application/json`。

| 端点 | 方法 | 客户端用途 |
| --- | --- | --- |
| `/api/codewiki/jobs` | GET | 任务页 2s 轮询，取 `jobSummary` 数组、阶段耗时、原生阶段、日志尾与 `queueAhead` |
| `/api/codewiki/repos` | GET | 总览页 10s 轮询，取仓库状态、`lastJob` 与 `scheduler` 实时统计 |
| `/api/codewiki/models` | GET | 设置页模型目录 `{ providers }`，失败时降级手填 |
| `/api/codewiki/model-efforts` | GET | 选中 `provider/model` 后取 `{ efforts, defaultEffort }` |
| `/api/codewiki/logs` | GET | 完整引擎日志端点（客户端当前通过 `job.logFile` 展示完整日志路径，未自动拉取该端点） |
| `/api/codewiki/control` | POST | `cancel { jobId }`、`compile { cwd, scope? }`、`confirm { cwd }`、`refresh` |

## 样式与主题

注入的 `<style data-plugin="@ikliml666/dsh-codewiki">` 完全基于宿主的 `--dsw-alias-*` CSS 变量（如 `--dsw-alias-label-primary`、`--dsw-alias-border-l3`、`--dsw-alias-bg-layer-1`），深浅主题无需额外适配。关键设计约定：

- 设置页改为「顶部分区导航 + 分区内逐行字段」布局（`[data-dscw-nav]` 粘顶导航、`[data-dscw-row]` 左标签右控件）；开关类字段用 `switchRow`（`[data-dscw-switchrow]`）与控件同行；原生 `<select>` 用 `[data-dscw-select]`、文本框用 `[data-dscw-input]` 统一外观与焦点态。
- 分段带用固定色相 `hsl(var(--seg-hue) 58% 52%)` 区分阶段身份，用 `--seg-done` 填充宽度表达完成度，两个视觉通道互不干扰；失败段改用 `--dsw-alias-state-error-primary`。
- 折叠指示器统一用 `summary::before` 的 ▸ 三角，展开旋转 90°；设置页的备选模型折叠使用按钮形式（`[data-dscw-foldbtn]` + `[data-dscw-foldarrow]` 的 ▸ / ▾ 箭头与 `aria-expanded`）；骨架屏 `dscw-shimmer`、脉动 `dscw-pulse` 均遵守 `prefers-reduced-motion: reduce`。
- 设置页与面板页签分别以 `[data-dscw-*]` 与 `[data-dscw-p-*]` 前缀命名空间隔离，避免与宿主样式冲突。

## 与其他模块的关联

- [index.js.md](index-js.md)：宿主半侧配置 schema、任务服务、自动扫描与六个 HTTP 端点的实现；客户端的 `SAVE_KEYS`、`ACTIVE_STAGES`、阶段权重与 `ENGINE_PCT` 均与宿主及引擎侧口径对齐。
- [cordis.patch.yml.md](cordis-patch-yml.md)：bundle patch 与 `id: codewiki` 条目，决定了插件页与 `configForms` 命名空间。
- [CodeWiki_Generation_Engine_Pipeline.md](codewiki-generation-engine-pipeline.md)：原生引擎八段契约、阶段映射（`stage_map.py`）、进度帧与质量门结果，是 `nativeStage` / `nativeStageTimings` / `nativePercent` 与质量门、落地 outcome 的数据来源。
- [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform.md](workspace-search-quality-and-vendored-fsoft-platform.md)：搜索工具、工作区快照与质量门底座，与设置页的 `searchEnabled`、`searchIndexWaitMs`、`techdocs` 等开关对应。
