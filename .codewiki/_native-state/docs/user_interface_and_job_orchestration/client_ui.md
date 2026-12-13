# 客户端界面（client_ui）

`client_ui` 是 dsh-codewiki 的浏览器半侧，全部实现集中在单文件 `client.js` 中。它向 DeepSeek Harness 前端注册两个界面位置——「插件」页的设置卡片与侧边栏的 CodeWiki 面板（后者占 `main` 与 `sidebar.panellist` 两处 slot）——并通过宿主暴露的 6 个回环 HTTP 端点读取编译任务状态、模型目录与仓库总览，再把用户在界面上的动作（取消、编译、确认、排除）回送宿主。

本页只描述**渲染层**：组件结构、进度计算口径、自动保存策略与端点契约。任务的推进、排队、取消语义在 [job_management](job_management.md) 中说明；端点背后的注册与工具入口在 [plugin_entry](plugin_entry.md) 中说明。

---

## 1. 模块定位

| 维度 | 内容 |
| --- | --- |
| 文件 | `client.js`（单文件，约 1900 行，含内联样式与中英词典） |
| 加载方式 | `window.__ModuleLoader__.load({ id: '@ikliml666/dsh-codewiki', factory })` |
| 模块 id 约束 | 必须等于 `package.json` 的 `name`——宿主 client-modules 按 `nearestPackage` 的 name 校验注册者 |
| 宿主能力声明 | `inject: ['slots', 'locale', 'configForms']` |
| 对外导出 | `apply(ctx)`；`package.json` 的 `exports["./client"]` 指向本文件，`dsh.client.platform = "web"` |
| 运行环境 | 浏览器；所有数据经 `fetch` 走 `/api/codewiki/*` 回环端点 |

`client.js` 不使用任何打包期依赖：`react` 与 `@deepseek-ai/dsh-client-ui-primitives`（`Switch`、`Button`、`Input`、`Tag`、`MarkdownText`、`SegmentedTabs`）都经 `factory(require)` 由宿主注入。这与 [build_and_config](../engine_runtime_and_platform_foundation/build_and_config.md) 中描述的 bundle 装载形态一致——插件包本身只声明 `@deepseek-ai/schemastery` 一个运行时依赖。

---

## 2. 架构与注册关系

```mermaid
flowchart TB
  subgraph Browser["浏览器（client.js）"]
    Loader["window.__ModuleLoader__.load"]
    Apply["apply(ctx)"]
    Card["CodewikiCard（设置表单）"]
    Panel["CodewikiPanel（侧边栏面板）"]
    Repos["ReposTab（总览）"]
    Icon["PanelIcon（面板图标）"]
    Dict["zh() / en() 词典"]
    Style["内联 style 标签"]
  end

  subgraph Host["宿主前端能力"]
    Slots["slots 服务"]
    Locale["locale 服务"]
    Forms["configForms 服务"]
    Prims["dsh-client-ui-primitives"]
  end

  subgraph Backend["宿主半侧 HTTP 端点（回环）"]
    E1["GET /api/codewiki/jobs"]
    E2["GET /api/codewiki/repos"]
    E3["GET /api/codewiki/models"]
    E4["GET /api/codewiki/model-efforts"]
    E5["POST /api/codewiki/control"]
    E6["GET /api/codewiki/logs"]
  end

  Loader --> Apply
  Apply -->|"slots.register plugins.item"| Card
  Apply -->|"slots.register main"| Panel
  Apply -->|"slots.register sidebar.panellist"| Icon
  Apply -->|"locale.register NS=codewiki"| Dict
  Apply --> Style
  Apply -->|"configForms.get('codewiki')"| Forms
  Card --> Prims
  Panel --> Prims
  Panel --> Repos
  Card -->|"getSnapshot / subscribe / mutate"| Forms
  Repos -->|"mutate excludePaths"| Forms
  Card --> E3
  Card --> E4
  Panel --> E1
  Panel --> E5
  Repos --> E2
  Repos --> E5
  Panel -.->|"仅展示 nativeLogs 最近 40 条与文件路径"| E6
  Apply --> Slots
  Apply --> Locale
```

### 2.1 三个挂载点

| 挂载点 | 注册参数 | 组件 | 作用 |
| --- | --- | --- | --- |
| `plugins.item` | `id: 'codewiki'`（与 profile patch 条目 id 一致）、`order: 30`、`locale: NS` | `CodewikiCard` | 插件列表中的设置卡片；`view='summary'` 返回一行简介，否则渲染完整表单 |
| `main` | `key: 'codewiki'` | `CodewikiPanel` | 侧边栏面板主体（总览 / 任务 / 设置三个页签） |
| `sidebar.panellist` | `id: 'codewiki'`（必须等于 `main` 的 key）、`order: 52` | `PanelIcon` | 侧边栏入口图标（摊开的书），排在 dsh-hindsight-on-demand（50）之后 |

`plugins.item` 的注册被包在 `configForms.whileServed([NS], mount)` 中：只有在宿主真正为该命名空间提供配置服务期间，设置卡片才显形；插件未加载或停用时插件页不出现该条目。旧宿主没有 `whileServed` 时退化为立即 `mount()`。

面板两个挂载点共用同一个 `ctx.effect`，其清理函数会逐个调用 disposer，避免热更新后残留重复注册。

---

## 3. 组件清单

| 组件 | 类型 | 职责 |
| --- | --- | --- |
| `CodewikiCard` | React 组件 | 设置表单：草稿态、校验、500ms 防抖自动保存、模型目录级联下拉、按环节思考档位 |
| `CodewikiPanel` | React 组件 | 侧边栏面板：2s 轮询 jobs、进行中/历史分区、任务卡、页签切换 |
| `ReposTab` | React 组件 | 总览页签：10s 轮询 repos、统计条、调度摘要、仓库清单与排除/确认/编译动作 |
| `PanelIcon` | React 组件 | 16×16 描边 SVG 书本图标，颜色继承 `currentColor` |
| `Skeleton` | React 组件 | 三行不同宽度的呼吸条，替代裸「…」加载态 |
| `Spark` | React 组件 | 纯 SVG polyline 微趋势线（tps 滚动窗口，默认 30 点） |
| `mount` | 闭包函数 | `plugins.item` 的注册入口（受 `whileServed` 控制） |
| `zh` / `en` | 词典工厂 | 返回中/英词条对象，注册到 `locale` 服务 |
| `byUpdated` | 比较器 | 按 `updatedAt ?? createdAt` 倒序排序任务 |
| `line` | 内部渲染函数 | `engineLogBlock` 内把一条日志事件拼成一行文本 |
| `toOption` | 内部渲染函数 | 把目录档位（对象）或通用档位（字符串）统一渲染为 `<option>` |

---

## 4. 设置表单：CodewikiCard

### 4.1 数据流

```mermaid
flowchart LR
  Snap["form.getSnapshot()"] --> Draft["draft（structuredClone）"]
  Sub["form.subscribe(pull)"] --> Snap
  User["用户改动"] --> Draft
  Draft -->|"JSON 比较发现差异"| Pending["pendingRef"]
  Pending -->|"500ms 防抖"| Flush["flush()"]
  Flush -->|"validateDraft"| Ok{"校验通过？"}
  Ok -->|"否"| ErrState["saveState=error + 错误文案"]
  Ok -->|"是"| Ops["按 SAVE_KEYS 生成 set 操作"]
  Ops -->|"form.mutate(ops, revision)"| Accepted{"accepted？"}
  Accepted -->|"是"| Saved["saveState=saved"]
  Accepted -->|"否/抛错"| ErrState
  Saved -->|"宿主回读 revision 变化"| Snap
```

- **草稿覆盖条件**：只有 `snapshot.status === 'ready'` 且 `revision` 变化时才用宿主值覆盖草稿，避免每次轮询回读把用户正在输入的内容冲掉。
- **只读保护**：`snapshot.writable` 为假时 `flush()` 直接返回，状态行额外显示「当前配置只读，改动不会落盘」。
- **保存条**：底部 `position: sticky`，只报状态（idle / saving / saved / error），没有「保存」按钮；只有校验失败时出现「立即重试」。
- **卸载补偿**：组件卸载时执行一次 `void flush()`，面板切走或折叠不会丢掉刚改的值。

### 4.2 可保存字段（SAVE_KEYS）

新增字段必须同时进 `SAVE_KEYS` 与渲染树，否则改动不会落盘——这是本组件唯一的隐式契约。清单包含：

`enabled`、`binaryPath`、`maxConcurrency`、`moduleConcurrency`、`serialProjects`、`parallelProjects`、`articleLanguage`、`updateReminder`、`autoCommit`、`workspaceOnly`、`techdocs`、`batchProvider`、`batchModel`、`batchReasoningEffort`、`effortByStage`、`excludePaths`、`autoUpdate`、`autoUpdateMin`、`requestLimit`、`emptyStreakLimit`、`historyCompactionKeep`、`nativeEngine`、`nativeEnginePython`、`nativeEngineEntry`、`nativeEngineTimeoutMs`、`updateRung`、`updateTauNb`、`updateTauGrow`、`updateTauFull`、`updateTauTree`。

字段语义与默认值的权威来源是宿主半侧 `index.js` 的 Config schema 与 `cordis.patch.yml` 注释，本页不复述。

### 4.3 校验规则

| 字段 | 规则 | 提示词 |
| --- | --- | --- |
| `maxConcurrency` | 整数 1–8（非有限值放行） | `invalidConcurrency` |
| `requestLimit` | 整数 1–1000 | `invalidRequestLimit` |
| `emptyStreakLimit` | 整数 0–20；缺省/空串不拦 | `invalidEmptyStreakLimit` |
| `historyCompactionKeep` | 整数 -1 或 0–20；缺省/空串不拦 | `invalidHistoryCompactionKeep` |

可选字段采用「缺省不拦」策略：老配置从未写过这些键时，不能让一个空值拦住全部保存。

### 4.4 模型目录级联

`modelTrio` 生成「提供商 / 模型 / 思考程度」三行，联动规则：

1. 换提供商 → 清空模型（取新目录首个模型）并清空思考档位，避免残留上一家的模型 id 被误存。
2. 目录不可用（`catalogError` 有值）→ 提供商与模型都退化为自由输入，思考档位退回通用档位表，保存不被阻断。
3. 已配置但目录里不存在的 provider / model / effort → 保留为 `<option>`，避免静默丢失配置。
4. 模型未声明可选档位 → 使用 `GENERIC_EFFORTS = ['off','low','medium','high','xhigh','max']` 手动指定；选中模型不支持的值由宿主 `llmChat` 兜底剥档重试，不会失败。
5. 档位数据来自 `GET /api/codewiki/model-efforts?provider=&model=`，按 `provider\0model` 缓存，请求进行中保留上一次结果以免下拉闪空。

「按环节设档位」`effortByStage` 是一张「阶段数组 → 档位」的映射，四个下拉分别写 `['graph','cluster']`、`['articles']`、`['proofread']`、`['validate']`。一组阶段一起写、一起删，避免同格内两个 key 分叉成不同档位；整组留空时配置里就是空对象，回落到 `batchReasoningEffort` 兜底。`graph` 不调 LLM，真正吃档位的是 `cluster`，因此两阶段合并到一格。

### 4.5 版式

分类卡片使用 CSS `columns` 三列（≤1020px 两列、≤660px 一列），每个分组一张 `[data-dscw-sec]` 卡片并 `break-inside: avoid`。开关类字段用 `[data-dscw-toggle]` 让标签与控件同行，普通字段用单列网格——卡片最窄 340px，再切出 132px 标签列会把输入框压到 200px 以下。

---

## 5. 侧边栏面板：CodewikiPanel

### 5.1 轮询与采样

```mermaid
sequenceDiagram
  participant UI as CodewikiPanel
  participant Srv as 宿主 /api/codewiki/jobs
  participant Ctl as 宿主 /api/codewiki/control

  loop 每 2000ms
    UI->>Srv: apiGet(JOBS_PATH)
    Srv-->>UI: { now, jobs: [...] }
    UI->>UI: 采样 tps 进 sparkRef（每任务保留 30 点）
    UI->>UI: 采样 batchProgress 差分算 EWMA 速率
  end
  Note over UI,Srv: inFlight 标志防止服务卡顿时请求重叠
  UI->>Ctl: POST { action: cancel, jobId }
  Ctl-->>UI: { ok }
  Note over UI: 卸载后 mountedRef 为 false，不再 setState
```

`pull` 使用 `inFlight` 互斥，上一次未回包就不重叠拉取；组件卸载后通过 `alive` / `mountedRef` 拦截迟到回包。任务数据自身带 `tps`（服务端按 tpsSamples 聚合），面板只负责滚动窗口与批量完成速率的客户端 EWMA（0.6 / 0.4 加权）。

### 5.2 页签与分区

三个页签：`overview`（默认）→ `ReposTab`、`tasks` → 任务列表、`settings` → 内嵌 `CodewikiCard` 完整表单。

任务页签的取舍规则：

- **进行中全部展开**（并发上限内同时跑多个是常态），按 `byUpdated` 倒序。
- **无进行中时**只留最近更新的一个任务当门面，其余收进「历史任务」折叠区。
- 历史区再按仓库（`cwd`）二次折叠：同一仓库几十轮平铺会把别的仓库挤出视野。
- 首轮数据未到达（`jobs === null`）显示 `Skeleton`；请求失败显示错误文本。

### 5.3 任务卡结构

```mermaid
flowchart TB
  Card["jobCard"] --> Head["首行：kind 标签 · 仓库名 · 阶段 · 吞吐徽标 · 取消按钮"]
  Card --> Prog["进度行：大号百分比 · 分段带/纯色条 · 当前阶段与实时计时"]
  Card --> Legend["图例：每阶段色块 + 读数"]
  Card --> Sub["次要行：已写/失败篇数 · 用量 · 最新一条备注"]
  Card --> Queue["排队行：在等谁（queueAhead）"]
  Card --> Act["折叠：活动流（排除最新一条）"]
  Card --> Log["折叠：引擎日志（最近 40 条）"]
  Card --> Err["错误行：job.error"]
  Card --> Tasks["折叠：逐篇清单（仅进行中）"]
  Card --> Wiki["wiki 路径 + 复制按钮"]
```

首行右侧的吞吐徽标有三种形态：实时通道显示 `tok/s` + `Spark`；批量通道有完成速率样本时显示 `篇/分 · 剩余 ≈ N min`；尚无样本时显示从 `batchSubmittedAt` 起算的执行时长。

次要行把「已写 N/M 篇」「失败 N」「批次完成数」「已用时（排队 X · 执行 Y）」「总量」「自动提交结果」「未消化阻塞项」压成一条流水线。自动提交失败原因与阻塞项详情（可能是几十字的中文句子或 git stderr 摘录）放进 `title` 悬停，不塞进行内——否则一行 meta 会被原因撑爆。

用时拆成「排队 / 执行」两段：排队时长来自 `stageTimings.queued`（正在排队时实时计算），执行 = 总时长 − 排队。这样两小时排队不会被读成「编译跑了两小时」。

---

## 6. 进度与阶段模型

这是本模块最核心也最容易出错的逻辑：服务端与客户端必须用同一张映射表，否则「当前在哪一步」会出现两种说法。

### 6.1 阶段常量

| 常量 | 内容 | 说明 |
| --- | --- | --- |
| `ACTIVE_STAGES` | `queued, prepare, articles, validate, index, commit` | 面板步骤条；`queued` 单列最前，第 0 格点亮表示排队 |
| `LEGACY_STAGE` | `plan→prepare, crosscut→articles, review→validate` | 已落盘历史任务里的旧阶段名；不映射会让 `indexOf` 得 -1，步骤条在失败/取消时整条熄灭 |
| `NATIVE_STAGE_KEYS` | `env/graph/cluster/articles/proofread/validate/index/baseline/commit` | 原生引擎八段契约的展示名；与面板同名阶段直接复用步骤条标签 |
| `NATIVE_TO_STEP` | `env/graph/cluster→prepare`，`proofread/validate→validate`，`baseline→index` | 引擎阶段 → 面板步骤 |
| `STAGE_WEIGHTS` | `prepare 0.24 / articles 0.46 / validate 0.21 / index 0.05 / commit 0.04`（合计 1） | 总进度按定权线性推进；漏一步或比例错，百分比会在相邻两步之间凭空跳点 |
| `PREPARE_STAGES` | `env, graph, cluster` | 只在 `prepare` 期间展开 |
| `PREPARE_WEIGHT` | `env 0.08 / graph 0.62 / cluster 0.30` | 无真实耗时时用于定宽的预估值 |
| `ENGINE_PCT` | `env [0,100] / graph [0,36] / cluster [36,54]` | 引擎自报 percent 是「整轮」百分比，三段的读数区间不同，必须归一化 |
| `STAGE_HUE` | `queued 210 / prepare 196 / articles 262 / validate 32 / index 152 / commit 220` | 阶段身份色相，明度饱和度固定 58% / 52%，两套主题通用 |
| `PREPARE_HUE` | `env 184 / graph 196 / cluster 208` | 准备段三等分，从 196 往两侧各偏 12° |

`ENGINE_PCT` 的界值来源是 `lib/engine/python/stage_map.py` 的 `FSOFT_STAGE_WEIGHTS={1:0.40, 2:0.20}` × `FSOFT_PROGRESS_CEILING=90`。不归一化的话，`graph` 跑完只显示 36%，看上去永远没跑完。

### 6.2 进度计算流程

```mermaid
flowchart TB
  Job["job"] --> StageOf["stageOf：LEGACY_STAGE 归一化"]
  StageOf --> Idx{"ACTIVE_STAGES.indexOf"}
  Idx -->|"-1 终态"| Term["terminal = true"]
  Idx -->|"≥ 0 进行中"| Cur["curIdx"]
  Term --> Pct100{"stage 是 done/partial？"}
  Pct100 -->|"是"| Full["overallPct = 100"]
  Pct100 -->|"否"| Null["overallPct = null（失败/取消不报百分比）"]
  Cur --> Sum["各阶段 STAGE_WEIGHTS × stageFraction 求和，封顶 99"]
  Sum --> Render["渲染分段带 + 图例"]
  Term -->|"有 stageTimings"| RenderDone["终态按真实耗时定宽渲染"]
```

`stageFraction(job, stage, idx, curIdx, terminal)` 是「每个阶段自己的完成度」的唯一来源：终态恒为 1；已跑过的阶段为 1；未到的为 0；当前阶段优先用 `nativePercent`（同一段内最细的读数，`prepare` 走 `withinRange('cluster', pct)`），退而用 `taskList` 的完成率，都没有则 0。

`overallPct` 对 `partial` 返回 100——活干完了，由终态标签「部分完成」+ 阻塞原因说明为什么不算完整成功；对 `failed` / `cancelled` 返回 `null`，此时进度行不报数字，但只要还有耗时数据就照画分段带，因为「时间花在哪一步」恰恰是失败任务最该看的。

### 6.3 分段带的两种口径

`stageWeight(job, stage, running)` 是两条带子唯一的分歧点：

- **进行中**：段宽 = 该阶段在总进度中的权重（与总进度条同口径）。
- **终态**：段宽 = 该阶段真实耗时占比（此时进度恒为 100%，没有信息量）。

两者共用同一份 `stageTimings`，因此不存在「两套数字对不上」。`queued` 一律不进带子——排队是等别人，不是编译干了什么，真机上常比整个编译还长，画进去会把真正的阶段全压成细线；排队时长在用时行里单独报。

其他约束：

- 未执行的阶段既不占宽度也不上色，权重留成一段透明 spacer，保证总宽不随阶段推进跳动。
- 每个分段 `min-width: 3px`：不给小段保底宽度，「校验 24ms」这类阶段会缩成亚像素直接消失，而它们恰恰是「这几步都不慢」的证据。
- 老任务（无 `stageTimings`）终态不画空带（`hasTimings` 判定），进行中按 `hasLiveSegments` 判定，都没有则退回纯色 `[data-dscw-p-bar]`。

### 6.4 图例与并发池

图例与分段带同色相，把颜色和阶段绑定起来；进行中读百分比，终态读耗时。`prepare` 展开时图例也拆成三行子标签，色块与带子里那三段一致。

并发池摘要（`poolSummary`）只在同时运行多个任务时出现：平均进度 + 最慢任务的仓库名 + 排队数。排队任务不计入平均——它们进度恒为 0，会把「最慢」永远指向还没开始的仓库。

### 6.5 活动流的轻量归约

`notes` 是各写入点自由拼的文本，`activityRow` 只做可证伪的轻量归约：按关键字正则命中 `error` / `warn` / `ok` 语气，并从「（articles）」「(articles)」「stage articles」三种写法里抽出阶段标签；命中不了就按普通条目原样渲染，不猜。

---

## 7. 总览页签：ReposTab

```mermaid
sequenceDiagram
  participant R as ReposTab
  participant Repos as GET /api/codewiki/repos
  participant Ctl as POST /api/codewiki/control
  participant Forms as configForms

  R->>Repos: 首帧拉取，随后每 10000ms
  Repos-->>R: { repos[], scheduler }
  R->>R: 计算统计条（待确认/有变更/编译中/干净/总数）并排序
  R->>Forms: toggleExclude → mutate excludePaths
  R->>Ctl: { action: refresh }（让服务端总览缓存失效）
  R->>Repos: 立即重拉
  R->>Ctl: { action: confirm, cwd } 或 { action: compile, cwd }
```

要点：

- **统计条五格**：只报「要处理的」与「在跑的」。已排除的仓库不参与任何一格计数，否则「干净」会把人工排除的仓也算成已完成。出错与已排除不进汇总格——它们是清单里的个别行，摆进汇总会让人以为有整批问题。
- **待办优先排序**（`rankOf`）：待确认 0 → 有变更 1 → 其他 2 → 干净 3 → 出错 4 → 已排除 5；同档内「有 lastJob」优先。左侧 2px 色轨按 rank 着色。
- **调度摘要块**：开关状态、扫描间隔、上次扫描时间与结果（扫描 / 提交 / 工作区外跳过 / 待确认四项分列），开启时按「上次扫描 + 间隔」推算下次扫描并显示约值。
- **首次编译确认**：`needsConfirm` 为真的仓库显示「确认编译」按钮并附一句解释——自动调度不会替用户决定「这个仓库要不要有 wiki」；不想要就点排除，之后不再扫到它。确认后不再二次校验，语义等于用户手动点编译。
- **排除开关**：直接改 `excludePaths`（与设置卡同一 `form.mutate` 链路，经宿主 configForms 持久化并热生效），规范化比较时去尾部分隔符并转小写，成功后先 `refresh` 再重拉。
- **错误兜底**：`ReposTab` 内部有 try/catch，渲染构建期异常显示为 `Repos error: ...`，不让整块白屏。

---

## 8. 端点契约

客户端依赖的 6 个端点全部由宿主半侧注册，`auth: 'anonymous'` + 显式回环守卫（非回环写 403）。注册细节见 [plugin_entry](plugin_entry.md)。

| 端点 | 方法 | 客户端调用点 | 轮询周期 | 用途 |
| --- | --- | --- | --- | --- |
| `/api/codewiki/jobs` | GET | `CodewikiPanel` | 2s | 任务列表（`jobSummary` 裁剪后的字段集，含 `queueAhead`） |
| `/api/codewiki/repos` | GET | `ReposTab` | 10s | 仓库总览 + 调度器状态（服务端 30s 缓存，`needsConfirm` 实时求值） |
| `/api/codewiki/models` | GET | `CodewikiCard` | 挂载时一次 | provider/model 目录（服务端 30s 缓存） |
| `/api/codewiki/model-efforts` | GET | `CodewikiCard` | 选型变化时 | 单模型的思考档位与默认档（服务端 60s 缓存） |
| `/api/codewiki/control` | POST | `CodewikiPanel` / `ReposTab` | 按需 | `cancel` / `refresh` / `compile` / `confirm` |
| `/api/codewiki/logs` | GET | **客户端未调用** | — | 完整 NDJSON 日志；面板只展示 `nativeLogs` 最近 40 条与 `logFile` 路径，避免把 2s 轮询变成大文件下载 |

`apiGet` / `apiPost` 统一解析 JSON 并在非 2xx 时抛出 `body.error || HTTP <status>`；调用点各自捕获并把消息落到行内错误区，不弹全局提示。

面板实际渲染的字段集合是 `jobSummary` 的输出子集：`id / cwd / kind / scope / auto / stage / batchId / writtenCount / failedCount / cancelRequested / articles / taskList / batchProgress / batchSubmittedAt / stageStartedAt / stageTimings / usage / notes(最近 8) / outcome / blockers(前 20) / autoCommit / channel / nativeStage / nativeStageTimings / nativePercent / nativeResult(已裁剪) / nativeLogs(最近 40) / logFile / logError / error / createdAt / updatedAt / finishedAt / tps`。字段裁剪的动机与代价在 [job_management](job_management.md) 中说明。

---

## 9. 国际化

`ctx.locale.register(NS, { zh: zh(), en: en() })` 注册两套词典，键名完全对齐（约 200 个键）。两条硬性约束：

1. **词典值必须是字符串**。若某个值是函数，`t()` 会回退返回键名——表现为界面上出现 `secRun` 这类原始键。
2. **占位符由调用方替换**，不用模板引擎：`poolAllQueued` 用 `.replace('{n}', ...)`，`catalogUnavailable` / `batchReasoningEffortError` 用 `.replace('{error}', ...)`。

阶段名与状态名走约定式拼接：`stageLabel(stage)` 取 `stage + Capitalize(stage)`，`stateLabel(st)` 取 `state + Capitalize(st)`，`kindLabelOf` 取 `kind + Capitalize(kind)`，步骤名走 `step + Capitalize(stage)`。新增阶段必须同时补上词典键，否则会显示原始键名。

`plugins.item` 注册时带 `locale: NS`，`main` / `panellist` 通过 `label: () => tBound('title')` 取标题，两处都指向同一份词典。

---

## 10. 样式与主题

样式以一段内联 `<style data-plugin="@ikliml666/dsh-codewiki">` 注入，注入前检查同名标签是否已存在，避免 HMR / 重复加载堆叠。约定：

- 全部颜色取自宿主 design token（`--dsw-alias-label-primary`、`--dsw-alias-border-l3`、`--dsw-alias-brand-primary`、`--dsw-alias-state-success-primary` 等），通过 `color-mix()` 做透明度混合，因此深/浅两套主题都不需要额外覆盖。
- 阶段色相是唯一不来自主题的颜色：五个阶段必须彼此可分辨，全用 `brand-primary` 会退化成一条纯色。明度锁在 52%，由 `hsl(var(--seg-hue) 58% 52%)` 计算。
- 所有动效都有 `@media (prefers-reduced-motion: reduce)` 兜底（呼吸点、骨架 shimmer）。
- 可折叠行统一用 `summary::before` 画 ▸ 三角并在 `[open]` 时旋转 90°：原生 marker 在不同字号下行高对不齐，而设了 `list-style: none` 后又连三角都没了，读者无从判断「这行能点开」。

DOM 钩子统一使用 `data-dscw-*` 前缀（页面 `[data-dscw-page]`、面板 `[data-dscw-p-page]`），与样式表一一对应，便于在浏览器里直接定位。

---

## 11. 失败与降级策略

| 场景 | 表现 |
| --- | --- |
| `configForms` 快照 `loading` / `unavailable` 或草稿未就绪 | 设置页只显示「加载中…」，不渲染半成品表单 |
| 配置只读 | 自动保存静默跳过，状态行提示「改动不会落盘」 |
| 保存冲突（`mutate` 返回 `accepted === false`） | `saveState = error`，显示保存失败并给出「立即重试」 |
| 模型目录不可用 | 提供商/模型退化为手填，思考档位退化为通用档位，保存链路不受影响 |
| 思考档位读取失败 | 提示「先用模型默认档」，下拉保留已配置值 |
| jobs 端点失败 | 任务页签显示错误文本，保留上一轮已渲染的数据 |
| 首轮 jobs 未返回 | 显示 `Skeleton`，不显示空状态（空状态只在确认 `jobs` 为空数组后出现） |
| 服务端 30s/60s 缓存未失效 | `refresh` 动作主动清空 `reposCache`，避免排除/编译后仍看到陈旧总览 |
| 渲染期异常 | `CodewikiPanel` / `ReposTab` 各自 catch，输出 `Panel error:` / `Repos error:` 与栈，避免整块白屏无从排查 |

---

## 12. 与其他模块的关系

- 端点实现、`jobSummary` 字段裁剪、`queueAhead` 注入与调度器状态：见 [plugin_entry](plugin_entry.md)。
- 任务阶段机、串行闸门、取消语义、`stageTimings` 的产生：见 [job_management](job_management.md)。
- 原生引擎上报的八段阶段与百分比（`nativeStage` / `nativePercent` / `nativeStageTimings`）：见 [engine_runtime](../engine_runtime_and_platform_foundation/engine_runtime.md) 与 [engine_python_runtime](../engine_runtime_and_platform_foundation/engine_python_runtime.md)。
- 思考档位与模型目录的宿主来源（`llm.listProviders` / `llm.listModels` / `resolveModelInfo`）：见 [engine_llm_bridges](../engine_runtime_and_platform_foundation/engine_llm_bridges.md)。
- 质量门与落地结果（`nativeResult.gate.outcome` / `apply.outcome` 在任务卡上的展示）：见 [engine_planning](../documentation_analysis_and_planning/engine_planning.md)。
- 包导出与 bundle 装载形态：见 [build_and_config](../engine_runtime_and_platform_foundation/build_and_config.md)。
- 上层模块概览：[user_interface_and_job_orchestration](../user_interface_and_job_orchestration.md)。
