---
title: Web 客户端面板（Web_client_panel）
type: module
source_files:
  - client.js
tags: []
generated_by: fsoft-native
fsoft_page: Web_client_panel.md
---
# Web 客户端面板（Web_client_panel）

`client.js` 是 `@ikliml666/dsh-codewiki` 插件的**浏览器半侧**（源码注释标注 v0.4.1，包版本见 `package.json` 的 `0.22.1`），通过 `window.__ModuleLoader__.load` 注册为 `id: '@ikliml666/dsh-codewiki'` 的客户端模块。它负责在 DSH Web 宿主中提供两处界面：

1. **「插件」页设置表单**：挂载到 `plugins.item`（`id = codewiki`，与 `cordis.patch.yml` 的 profile patch 条目一致），经 `configForms` 读写宿主 Config 服务的 `codewiki` 命名空间，支持自动保存热生效、模型目录级联下拉与思考档位选择。
2. **侧边栏任务面板**：挂载到 `main`（`key = codewiki`）与 `sidebar.panellist`（`id = codewiki`，`order = 52`，排在 `dsh-hindsight-on-demand` 的 50 之后），展示编译任务进度、仓库总览、自动更新调度与取消/编译/确认操作。

面板数据全部来自宿主半侧 `webServer` 注册的匿名、仅回环的 HTTP 端点；编译本身、任务持久化与自动调度由 `index.js` 及引擎侧完成，详见 [扩展入口与任务控制](extension-entry-point-and-job-controls.md)、[文档生产工作流](documentation-production-workflow.md) 与 [原生工作区分析、搜索与校验工具链](native-workspace-analysis-search-and-validation-toolchain.md)。

---

## 1. 模块架构与组件关系

```mermaid
flowchart TB
  subgraph Loader["浏览器模块加载"]
    ML["window.__ModuleLoader__.load<br/>id = @ikliml666/dsh-codewiki"]
    INJ["inject: slots / locale / configForms"]
    ML --> INJ
  end

  subgraph DSHHost["DSH Web 宿主服务"]
    SLOTS["ctx.slots"]
    LOCALE["ctx.locale<br/>命名空间 codewiki"]
    CF["ctx.configForms<br/>命名空间 codewiki"]
    WS["ctx.webServer<br/>仅回环 anonymous 路由"]
  end

  subgraph UI["client.js 组件"]
    CONF["CodewikiCard<br/>设置表单 / 摘要"]
    PANEL["CodewikiPanel<br/>三标签页容器"]
    REPOS["ReposTab<br/>仓库总览 + 调度"]
    ICON["PanelIcon<br/>侧边栏摊开的书图标"]
    SKEL["Skeleton<br/>加载骨架"]
    SPARK["Spark<br/>tps 微趋势线"]
  end

  subgraph Slots["挂载槽"]
    PI["plugins.item<br/>id codewiki, order 30"]
    MAIN["main<br/>key codewiki"]
    PLIST["sidebar.panellist<br/>id codewiki, order 52"]
  end

  INJ --> SLOTS
  INJ --> LOCALE
  INJ --> CF
  LOCALE -->|"zh() / en() 词典注册"| UI
  CF -->|"getSnapshot / subscribe / mutate"| CONF
  WS -->|"GET /api/codewiki/jobs"| PANEL
  WS -->|"GET /api/codewiki/repos"| REPOS
  WS -->|"GET /api/codewiki/models<br/>GET /api/codewiki/model-efforts"| CONF
  PANEL -->|"POST /api/codewiki/control"| WS
  REPOS -->|"POST /api/codewiki/control"| WS

  SLOTS --> PI --> CONF
  SLOTS --> MAIN --> PANEL
  SLOTS --> PLIST --> ICON
  PANEL --> REPOS
  PANEL --> CONF
  PANEL --> SKEL
  PANEL --> SPARK
  REPOS --> SKEL
```

### 1.1 激活与挂载时序

```mermaid
sequenceDiagram
  participant L as window.__ModuleLoader__
  participant C as client.js factory(require)
  participant X as apply(ctx)
  participant LC as ctx.locale
  participant CF as ctx.configForms
  participant S as ctx.slots

  L->>C: load({ id, factory })
  C->>C: require react / @deepseek-ai/dsh-client-ui-primitives
  C->>C: 注入样式 style[data-plugin="@ikliml666/dsh-codewiki"]
  C-->>X: return { inject: [...], apply }
  X->>LC: effect: register(NS, { zh: zh(), en: en() })
  X->>CF: form = configForms.get(NS)
  alt configForms.whileServed 存在
    X->>CF: whileServed([NS], mount)
    CF-->>S: 服务就绪后 mount() 注册 plugins.item
  else 老宿主无 whileServed
    X->>S: 直接 mount() 注册 plugins.item
  end
  X->>S: effect: inject main(key=codewiki, CodewikiPanel)
  X->>S: effect: inject sidebar.panellist(id=codewiki, PanelIcon)
  S-->>X: 卸载时依次调用 disposers
```

注册细节：

- `NS = 'codewiki'` 同时是 profile patch 条目 id 与 Config 命名空间；`KEY = 'codewiki'` 是面板 key，`sidebar.panellist` 的 id 必须与它一致。
- `id` 必须等于 `package.json` 的 `name`（`@ikliml666/dsh-codewiki`），宿主 `client-modules` 按 `nearestPackage` 的 `name` 校验注册者；`package.json` 的 `dsh.client.platform = "web"` 与 `exports["./client"] = "./client.js"` 使浏览器半侧可被发现，详见 [构建、打包与配置](build-packaging-and-configuration.md)。
- 词典值必须是字符串；若写成函数，`t()` 会回退返回键名，因此 `zh()` / `en()` 都返回纯字符串字典。
- 样式表通过 `style.dataset.plugin` 去重，HMR/重复加载时先移除旧节点再 append，避免堆叠重复 CSS。
- UI 基础控件来自 `@deepseek-ai/dsh-client-ui-primitives`：`Switch`、`Button`、`Input`、`Tag`、`MarkdownText`、`SegmentedTabs`。

---

## 2. 宿主 HTTP 端点契约

所有端点由 `index.js` 的 `installWebServer` 注册（`kind: 'exact'`、`auth: 'anonymous'`），并由 `guard` 检查 `isLoopbackRequest`：非回环请求一律 `403 {"error":"loopback only"}`。显式声明 `anonymous` 是必要的：宿主对省略 `auth` 的路由默认按需要认证处理，而浏览器 `fetch` 没有那条认证通道的凭据，会造成全部面板请求 401。

| 端点 | 方法 | 客户端调用方 | 频率 / 触发 | 返回要点 |
| --- | --- | --- | --- | --- |
| `/api/codewiki/jobs` | GET | `CodewikiPanel` | 仅 `tab === 'tasks'` 时每 `POLL_MS = 2000` ms | `{ now, jobs }`；含 `queueAhead`、`stageTimings`、`nativeStage`、`nativePercent`、`nativeLogs`（最近 40 条）、`usage`、`blockers`、`autoCommit` |
| `/api/codewiki/repos` | GET | `ReposTab` | 仅总览激活时每 `REPOS_POLL_MS = 10000` ms | `{ repos, scheduler, stale, refreshError, sig }`；SWR 缓存，30 s 新鲜期，`stale: true` 时 800 ms 后补拉 |
| `/api/codewiki/control` | POST | `CodewikiPanel` / `ReposTab` | 用户动作 | `action`: `cancel` / `compile` / `confirm` / `refresh` |
| `/api/codewiki/models` | GET | `CodewikiCard` | 挂载时一次 | `{ providers }` 或 `{ ok: false, error, providers: [] }`；与宿主模型设置同源，30 s 缓存 |
| `/api/codewiki/model-efforts` | GET | `useEfforts(provider, model)` | 选中 provider/model 变化 | `{ efforts, defaultEffort }` 或 `{ ok: false, error, efforts: [] }`；60 s 缓存 |
| `/api/codewiki/logs` | GET | 引导查看完整日志 | `job.logFile` 提示 | 客户端不轮询该端点，避免 2 s 拉取下载 MB 级 NDJSON |

`apiGet` 与 `apiPost` 统一封装 `fetch`：请求头带 `accept: application/json`（POST 另带 `content-type`），响应非 2xx 时读 `body.error` 或 `HTTP ${res.status}` 抛错；`apiGet` 通过 `AbortSignal.timeout(15000)` 限时（环境不支持时降级为无超时）。

```mermaid
flowchart LR
  subgraph Browser["浏览器 client.js"]
    T1["总览 tab"]
    T2["任务 tab"]
    T3["设置 tab / 插件页"]
    C1["POST control<br/>cancel / compile / confirm / refresh"]
  end
  subgraph Host["宿主 webServer 仅回环"]
    E1["GET /jobs"]
    E2["GET /repos"]
    E3["GET /models"]
    E4["GET /model-efforts"]
    E5["POST /control"]
  end
  subgraph Core["宿主 index.js 服务"]
    JS["createJobService<br/>任务队列与状态"]
    SC["autoScan 调度器"]
    CAT["listModelCatalog / resolveModelEfforts"]
    GEN["generateDef.execute"]
  end

  T2 -->|"2000ms"| E1 --> JS
  T1 -->|"10000ms"| E2 --> SC
  T3 --> E3 --> CAT
  T3 --> E4 --> CAT
  C1 --> E5
  E5 -->|"cancel"| JS
  E5 -->|"refresh / compile / confirm"| GEN
  E5 -->|"refresh"| SC
```

---

## 3. 设置表单 `CodewikiCard`

`CodewikiCard` 同时承担两种视图：`props.view === 'summary'` 时返回一行 `t('summary')` 简介；否则渲染完整设置页。所有字段通过 `form = ctx.configForms.get(NS)` 读写，宿主服务该命名空间期间才挂载插件页条目（配合 `configForms.whileServed`）。

### 3.1 五个分区与导航

`SECTIONS` 定义顶部分类导航（吸顶毛玻璃），一次聚焦一个分区，避免多张长卡片同时铺开；`onScroll` 以 `capture: true` 监听 window 滚动，用 `getBoundingClientRect().top <= 120` 取最接近的分段 id 更新 `activeSec`，点击导航项通过 `jumpTo` 调用 `scrollIntoView({ behavior: 'smooth', block: 'start' })`。

| 分区 id | 标题键 | 主要内容 |
| --- | --- | --- |
| `model` | `secCompile` | 主模型三字段、备选模型、单模块请求上限、空产出熔断、按环节设档位 |
| `incremental` | `secIncremental` | `updateRung`（0/1/2/3/3b）与 `tau_nb` / `tau_grow` / `tau_full` / `tau_tree` |
| `run` | `secRun` | 插件启用、提醒、自动提交、工作区过滤、TechDocs、本地索引、并发与语言、cw 路径 |
| `schedule` | `secSchedule` | `mainBranchOnly`、`autoUpdate`、`autoUpdateMin`、`excludePaths` |
| `engine` | `secNative` | `nativeEngine`、Python 解释器、入口脚本、单次编译超时 |

### 3.2 模型目录联动与思考档位

- `MODEL_CATALOG` 拉取后写入 `catalog` / `catalogError`；目录不可用时退回手填 `provider` / `model` 输入框，不阻断保存。
- `modelTrio` 生成「提供商 / 模型 / 思考程度」三字段：切换提供商会清空模型与旧档位并预选首个模型；`fallbackPair` 把备选模型做成按提供商分组的 `<optgroup>` 下拉，首项为「不启用备选模型」。
- `useEfforts(provider, model)` 是带 `for` 键（ `${p}\u0000${m}` ）的 hook，按 provider/model 二次拉取 `EFFORTS_PATH`，避免旧响应污染新选择；`choicesFrom` 将状态归为 `unset` / `loading` / `error` / `generic` / `catalog`。
- `effortField` 对目录未提供档位的模型使用 `GENERIC_EFFORTS = ['off', 'low', 'medium', 'high', 'xhigh', 'max']`；选了模型不支持的值由宿主 `llmChat` 兜底剥档重试，不会失败。
- `toOption` / `stageControl`：把目录档位对象（或字符串）映射为 `<option>`，按环节输出 2×2 网格（依赖图/聚类、文章写作、语义校对、质量门），留空表示用上面的兜底档。

### 3.3 自动保存机制

界面刻意不设「保存 / 放弃更改」按钮，改为 500 ms 防抖自动保存，减少「忘了按」「按错了」两类失误。`SAVE_KEYS` 列出全部可保存字段（新增字段必须同时进 `SAVE_KEYS` 与渲染，否则改了不会落盘）。

```mermaid
sequenceDiagram
  participant U as 用户编辑
  participant D as draft / setPath
  participant T as scheduleSave 500ms
  participant F as flush
  participant CF as form.mutate
  participant B as 底部状态条

  U->>D: onChange → setPath(key, value)
  D->>T: useEffect 比较 JSON(draft) 与 JSON(snapshot.value)
  T->>F: setTimeout 500ms → flush()
  F->>CF: validateDraft(d) 通过<br/>按 SAVE_KEYS 生成 { op: set, path: [key], value } 差异
  CF-->>F: accepted / 冲突
  alt accepted
    F->>B: saveState = saved
  else 冲突或异常
    F->>B: saveState = error + 错误信息 + 「立即重试」按钮
  end
  Note over F,CF: savingRef 串行提交<br/>保存期间的新草稿用新排期送出<br/>卸载前补提交一次 flush()
```

关键约束：

- `validateDraft` 校验 `requestLimit` 为 1–1000 整数、`emptyStreakLimit` 为 0–20 整数（缺省视为默认 3，不拦住老配置）。
- `form.mutate(ops, snap.revision)` 带 revision 做乐观并发；仅 `snap.status === 'ready' && snap.writable` 时可写，只读时状态条显示 `readonlyHint`。
- `form.subscribe(pull)` 仅在 `snap.revision` 变化时用 `structuredClone(snap.value)` 覆盖草稿，避免保存回读打断用户正在编辑的输入。

---

## 4. 侧边栏面板 `CodewikiPanel`

`CodewikiPanel` 是三标签页容器，默认落在 `overview`（总览），另两个为 `tasks`（任务）与 `settings`（设置，内嵌 `CodewikiCard`）。标题行显示 `panelTitle` 与活动任务数 `Tag`。

### 4.1 轮询策略与客户端采样

- **任务 tab 专属轮询**：仅 `tab === 'tasks'` 时启动 `POLL_MS = 2000` ms 的 `/jobs` 轮询，`inFlight` 防止上次未回包时重叠请求；比较 `JSON.stringify(arr)`，内容未变且无活动任务时不 `setJobs`，避免空闲期重渲染整棵任务树。
- **总览常驻挂载**：总览页在非激活时仅以 `display: none` 隐藏并暂停轮询，因此切去「任务」再切回来不会销毁组件造成数据清零与全 0 假空态闪烁。
- **设置 tab 不拉任务**：三个标签页不再共享常驻 2 s 全量轮询。
- `sparkRef`（`jobId -> number[]`，最多 30 点）采样 `j.tps` 供 `Spark` 绘制 SVG 微趋势线；`batchRateRef`（`jobId -> { at, completed, rate }`）以 EWMA（`rate * 0.6 + inst * 0.4`）计算批量完成速率（篇/分）与 ETA。
- `cancel(jobId)` 向 `CONTROL_PATH` 提交 `{ action: 'cancel', jobId }`；`copyPath` 用 `navigator.clipboard.writeText` 复制 `wikiPath`，权限拒绝时静默。
- 渲染异常由最外层 try/catch 捕获并显形为 `Panel error: ...`，避免白屏无从排查。

### 4.2 任务列表组织

`isActive` 以 `ACTIVE_STAGES` 判定活动任务；排序器 `byCreated` 按 `createdAt` 升序（活动任务不会因各自 10 s 心跳刷新而上下换位），`byUpdated` 按 `updatedAt` 降序（历史门面取最近更新的一条）。

- 有进行中任务时：全部展开并按 `byCreated` 排序；多于一个时显示 `poolSummary`（平均进度 + 最慢仓库 + 排队数，排队不计入平均）。
- 无进行中任务时：只显示最近更新的一条作门面，其余进入「历史任务」折叠区。
- 历史区按 `cwd` 分组为 `data-dscw-p-repofold`，每个仓库一个默认收起的折叠，避免同一仓库几十轮把别的仓库挤出视野。
- `jobCard(job, showCwd)` 渲染：类型标签、目录名、阶段状态与取消按钮、进度大数字 + 分段带、图例、次要信息行（已写篇数、失败数、引擎阶段、吞吐、用量、最新一条备注）、排队「在等谁」、活动流折叠、引擎日志折叠、逐篇清单折叠、wiki 路径与复制按钮、错误行。

### 4.3 阶段模型与进度计算

面板阶段条是**粗粒度六步**，与引擎八段契约刻意区分：

```text
ACTIVE_STAGES = ['queued', 'prepare', 'articles', 'validate', 'index', 'commit']
PREPARE_STAGES = ['env', 'graph', 'cluster']
PREPARE_WEIGHT = { env: 0.08, graph: 0.62, cluster: 0.30 }
STAGE_WEIGHTS = { queued: 0, prepare: 0.24, articles: 0.46, validate: 0.21, index: 0.05, commit: 0.04 }
STAGE_HUE = { queued: 210, prepare: 196, articles: 262, validate: 32, index: 152, commit: 220 }
PREPARE_HUE = { env: 184, graph: 196, cluster: 208 }
```

映射与兼容规则：

- `LEGACY_STAGE = { plan: 'prepare', crosscut: 'articles', review: 'validate' }`，`stageOf(job)` 把历史任务旧阶段名映射回六步，避免失败/取消时步骤条整条熄灭。
- `NATIVE_STAGE_KEYS` 把引擎八段（`env`/`graph`/`cluster`/`articles`/`proofread`/`validate`/`index`/`baseline`/`commit`）翻译为词典键；`NATIVE_TO_STEP` 把 `proofread` 与 `validate` 一并归到 `validate`（校对是质量门死链检查的修复动作，不单列一步），`baseline` 归到 `index`。
- `ENGINE_PCT` 按 `lib/engine/python/stage_map.py` 的 `FSOFT_STAGE_WEIGHTS={1:0.40, 2:0.20}` × `FSOFT_PROGRESS_CEILING=90` 与 `native-run.js` 的 Node 收尾帧对齐：`graph: [0, 36]`、`cluster: [36, 54]`、`articles: [54, 81]`、`proofread/validate: [81, 92]`、`index: [92, 95]`；`withinRange(stage, pct)` 归一化到 0..1，`nativeSelfPct(job)` 给出阶段内读数。
- `stageFraction` 优先使用引擎自报 `nativePercent`（经 `withinRange` 归一化），退而用 `taskList` 的 `done` 占比；`stageRows` 标记每个阶段的 `done` / `running` / `failedStep` 与耗时；`overallPct` 按 `STAGE_WEIGHTS` 加权求和并封顶 99，仅 `done` / `partial` 显示 100。
- `partial` 表示所有阶段都跑完但完整性未成立：步骤条不标红，由终态标签与 `blockers` 说明原因；只有 `failed` / `cancelled` 才在 `lastTimedStage` 标红/黄。

```mermaid
flowchart TD
  J["job 数据<br/>stage / nativeStage / nativePercent<br/>stageTimings / nativeStageTimings / taskList"]
  J --> S1["stageOf(job)<br/>LEGACY_STAGE 兼容"]
  S1 --> S2["stageFraction<br/>withinRange(ENGINE_PCT) 或 taskList 完成率"]
  S2 --> S3["stageRows<br/>done / running / failedStep / dur"]
  J --> P1["prepareRows<br/>仅 prepare 期间展开 env/graph/cluster"]
  S3 --> PCT["overallPct<br/>STAGE_WEIGHTS 加权, 封顶 99"]
  S3 --> SW["stageWeight<br/>进行中=进度权重 · 终态=真实耗时"]
  P1 --> SW
  SW --> SEG["stageSegments<br/>分段带主进度条 + 透明 spacer"]
  S3 --> LEG["stageLegend<br/>进行中读百分比 · 终态读耗时"]
  P1 --> LEG
  SW --> TH["throughputBadge / poolSummary / usageLine"]
  J --> EL["engineLogBlock / activityRow / jobCard"]
```

分段带的设计要点：段宽含义随状态切换——进行中按进度权重，终态按 `stageTimings` 真实耗时；`queued` 权重为 0（排队不进带子，时长在用时行单独报）；未执行阶段不占宽度也不上色，留作透明 spacer 以避免总宽随阶段推进跳变；每段最小宽度 3 px，保证「校验 24ms」这类短阶段仍可见。色相固定（青→蓝→紫→琥珀→绿），明度/饱和度锁在 CSS 的 `58% / 52%`，深浅两套主题下都可分辨，已跑/未跑用同色低透明度区分。

辅助展示组件与函数：

- `Skeleton`：三行不同宽度的呼吸条（`[100, 72, 46]`，总览加载用 `[44, 76, 96, 96]`），替代光秃秃的「…」。
- `Spark`：纯 SVG path 微趋势线，输入 30 点 `tps` 采样。
- `activityRow`：对自由文本备注做可证伪的轻量归约，按关键字判 `error` / `warn` / `ok` / `plain` 语气，并抽取 `(stage)` / `stage xxx` 阶段标签。
- `fmtMs`（亚秒显示 `ms` 而非 `00:00`）、`fmtTok`、`fmtDur`、`fmtAgo`、`fmtClock`（UTC ISO 转本地时钟，避免误读时差）、`repoName`（取路径末两段）、`elapsedSplit`（拆分排队与执行时长）、`legendHintOf`。

---

## 5. 仓库总览 `ReposTab`

`ReposTab({ active })` 仅在总览激活时轮询 `/api/codewiki/repos`（10 s），客户端缓存 `reposSnapshotCache` / `reposSnapshotAt` 挂在面板闭包里以跨 tab 保留；`inFlightRef` 单飞，响应 JSON 未变则跳过 `setData`；服务端返回 `stale: true` 且无 `refreshError` 时 800 ms 后补拉一次。

| 功能 | 实现 | 宿主端点 / 配置链路 |
| --- | --- | --- |
| 统计条 | 五格：待确认 / 有变更 / 编译中 / 干净 / 仓库总数；排除仓不计入任何格 | `/repos` 的 `repos` |
| 调度摘要 | 开关、间隔、上次/下次扫描、扫描计数（scanned/submitted/noop/busy/skipped/pending）、上次错误 | `/repos` 的 `scheduler` |
| 待办优先排序 | `rankOf`：`needsConfirm=0`、`stale=1`、未初始化/未编译=2、`clean=3`、`error=4`、`excluded=5`，同级按有无 `lastJob` | 客户端排序 |
| 首次编译确认 | `confirmCompile(cwd)` 仅在 `needsConfirm` 时出现，消除自动调度替用户决定「是否首次生成 wiki」的问题 | `POST /control` `{ action: 'confirm', cwd }` |
| 手动更新 | `compile(cwd)` 在 `state === 'stale'` 且非 `needsConfirm` 时显示 | `POST /control` `{ action: 'compile', cwd }` |
| 排除/取消排除 | `toggleExclude(r)` 规范化路径后改写 `excludePaths` | `form.mutate` → `POST /control` `{ action: 'refresh' }` → 重拉 |

列表行展示仓库名、排除/待确认标签、状态、操作按钮、变更篇数与文件数、文章数、最近任务类型/阶段/自动标记/上次编译时间、批次进度与 tps，以及活动任务条。特殊处理：`cw status = clean` 但仍有排队增量任务时显示 `cleanQueuedHint`（排队任务放行前会自动核对跳过），避免「明明最新还更新」的误解。

```mermaid
flowchart TD
  A["ReposTab active"] --> B["GET /api/codewiki/repos"]
  B --> C{"stale = true?"}
  C -->|"是"| D["800ms 后补拉"]
  C -->|"否"| E["更新 reposSnapshotCache"]
  D --> B
  E --> F["统计条 + 调度摘要"]
  E --> G["rankOf 待办优先排序"]
  G --> H["仓库行"]
  H --> I["confirm / compile 按钮"]
  H --> J["exclude 按钮"]
  I --> K["POST /control"]
  J --> L["form.mutate excludePaths"]
  L --> M["POST /control refresh"]
  M --> B
```

---

## 6. 国际化、样式与核心组件索引

### 6.1 词典与主题

`zh()` 与 `en()` 返回同键名的两套完整字符串词典，经 `ctx.locale.register(NS, { zh: zh(), en: en() })` 注册，`tBound = ctx.locale.bind(NS)`。动态键由固定前缀拼接：`stage${Stage}`、`step${Step}`、`kind${Kind}`、`state${State}`、`legendState_${state}`，以及 `t(`${eKey}Hint`)`、`t(`${pKey}Hint`)`、`t(`${mKey}Hint`)`；带 `{error}` / `{n}` 占位符的文案用 `.replace(...)` 插值。

样式全部由内联 `<style data-plugin="@ikliml666/dsh-codewiki">` 注入，使用宿主设计令牌（`--dsw-alias-brand-primary`、`--dsw-alias-border-l3`、`--dsw-alias-bg-layer-1/2`、`--dsw-alias-state-*` 等）与 `color-mix()` 适配深浅主题；`prefers-reduced-motion` 下关闭动画；响应式断点 760 px / 480 px。

### 6.2 核心组件与辅助函数清单

| 标识符 | 类型 | 职责 |
| --- | --- | --- |
| `CodewikiCard` | React 组件 | 插件设置页表单（`view='summary'` 返回简介）与侧边栏设置 tab；模型目录联动、自动保存 |
| `CodewikiPanel` | React 组件 | 侧边栏三标签页容器；`/jobs` 轮询、取消、任务分组与 `jobCard` 渲染 |
| `PanelIcon` | React 组件 | `sidebar.panellist` 的摊开书 SVG 图标，接受 `size` 属性（默认 16） |
| `ReposTab` | React 组件 | 仓库总览与自动更新调度信息；`/repos` 轮询、确认/编译/排除 |
| `Skeleton` | React 组件 | 加载骨架屏 |
| `Spark` | React 组件 | tps 滚动窗口的 SVG 微趋势线 |
| `zh` / `en` | 函数 | 返回中/英文词典对象（值必须为字符串） |
| `mount` | 函数（`apply` 内） | 注册 `plugins.item` 槽位，受 `configForms.whileServed` 门控 |
| `onScroll` | 函数（`CodewikiCard` 内） | 捕获式滚动监听，更新设置页 `activeSec` |
| `toOption` | 函数（`stageControl` 内） | 将引擎档位对象/字符串转换为 `<option>` 元素 |
| `line` | 函数（`engineLogBlock` 内） | 格式化单条引擎日志（时间、phase、kind、detail/method/tools/text） |
| `byCreated` / `byUpdated` | 比较器 | 活动任务按创建时间升序、历史门面按更新时间降序 |

---

## 7. 与其他模块的关系

- [扩展入口与任务控制](extension-entry-point-and-job-controls.md)：`index.js` 的 `apply`、`installWebServer`、任务服务、自动调度与工具注册，是面板全部数据与动作的提供方。
- [文档生产工作流](documentation-production-workflow.md)：编译计划落地、质量门、契约校验与任务状态字段（`stageTimings`、`nativeResult`、`blockers`、`autoCommit`）的来源。
- [Engine 编排与质量控制](engine-orchestration-and-quality-control.md)：`nativePercent` / `nativeStage` / `nativeLogs` 与阶段推进帧的产生逻辑。
- [Python 引擎运行时与分析器](python-engine-runtime-and-analyzers.md)：`stage_map.py` 的 `percent_of` / `FSOFT_STAGE_WEIGHTS` 与面板 `ENGINE_PCT` 区间口径一致。
- [构建、打包与配置](build-packaging-and-configuration.md)：`package.json` 的 `exports["./client"]`、`dsh.client.platform` 与 `cordis.patch.yml` 的 `id: codewiki` 决定了本模块的注册与 Config 命名空间。
