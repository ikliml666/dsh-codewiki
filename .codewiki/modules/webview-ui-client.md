---
title: Webview_UI_Client 客户端半侧
type: module
source_files:
  - client.js
tags: []
generated_by: fsoft-native
fsoft_page: Webview_UI_Client.md
---
# Webview_UI_Client 客户端半侧

`Webview_UI_Client` 对应仓库中的 `client.js`，是 `@ikliml666/dsh-codewiki` 插件的**浏览器半侧**（webview / 前端）。它通过 `window.__ModuleLoader__.load({ id: '@ikliml666/dsh-codewiki', factory(require) {...} })` 注册，模块 `id` 必须与 `package.json` 的 `name` 一致——宿主 `client-modules` 会按 `nearestPackage` 的 `name` 校验注册者。在 Build_Packaging_and_Configuration.md 中，`package.json` 的 `dsh.client.platform` 为 `web`，`exports["./client"]` 指向 `./client.js`，构建打包时随插件一同分发。

客户端半侧本身不执行编译、不读写任务文件，只负责两件事：

1. **设置表单**：挂载到「插件」页 `plugins.item`（`id = codewiki`，与 `cordis.patch.yml` 的 profile patch 条目一致），通过 `configForms` 命名空间 `'codewiki'` 读写配置，支持热生效与自动保存。
2. **侧边栏面板**：挂载到 `main` slot 与 `sidebar.panellist`，提供「总览 / 任务 / 设置」三个页签，展示编译任务进度、引擎阶段与日志、仓库 wiki 状态与自动更新调度，并提供取消、确认编译、手动更新、排除仓库等交互。

所有业务数据来自宿主半侧注册的回环 HTTP 端点（`GET /api/codewiki/jobs`、`GET /api/codewiki/repos`、`GET /api/codewiki/models`、`GET /api/codewiki/model-efforts`、`GET /api/codewiki/logs`、`POST /api/codewiki/control`），宿主实现见 [Extension_Entry_and_Lifecycle.md](extension-entry-and-lifecycle.md) 的 `installWebServer`。

---

## 1. 架构与挂载点

```mermaid
flowchart TB
  subgraph Host["宿主半侧 index.js（Node 进程）"]
    CFG["Config service 命名空间 codewiki"]
    WS["webServer 回环路由<br/>GET /jobs /repos /models /model-efforts /logs<br/>POST /control"]
    SVC["createJobService<br/>任务队列与引擎通道"]
    SCHED["autoScan 自动更新调度"]
    LLM["宿主 llm 服务<br/>模型目录与推理"]
  end

  subgraph Loader["浏览器 __ModuleLoader__"]
    MOD["client.js 模块<br/>id = @ikliml666/dsh-codewiki"]
  end

  subgraph Slots["宿主槽位 slots"]
    PI["plugins.item<br/>id = codewiki / order = 30"]
    MAIN["main<br/>key = codewiki"]
    PANEL["sidebar.panellist<br/>id = codewiki / order = 52"]
  end

  subgraph UI["client.js 组件"]
    CARD["CodewikiCard<br/>设置表单 / 摘要"]
    PANELUI["CodewikiPanel<br/>三页签面板"]
    REPOS["ReposTab<br/>仓库总览"]
    ICON["PanelIcon<br/>摊开的书图标"]
  end

  MOD -->|"apply(ctx)"| PI
  MOD -->|"apply(ctx)"| MAIN
  MOD -->|"apply(ctx)"| PANEL
  PI --> CARD
  MAIN --> PANELUI
  PANEL --> ICON
  PANELUI --> REPOS
  PANELUI --> CARD

  CARD <-->|"configForms.get(codewiki)<br/>getSnapshot / subscribe / mutate"| CFG
  CARD -->|"apiGet / apiPost"| WS
  PANELUI -->|"apiGet /jobs · apiPost /control"| WS
  REPOS -->|"apiGet /repos · apiPost /control"| WS
  WS --> SVC
  WS --> SCHED
  WS --> LLM
  SVC --> SCHED
```

### 1.1 注入与生命周期

`apply(ctx)` 声明 `inject: ['slots', 'locale', 'configForms']`，启动时按顺序完成：

- `ctx.locale.bind('codewiki')` 得到 `tBound`，并通过 `ctx.effect(() => ctx.locale.register('codewiki', { zh: zh(), en: en() }), 'dscw: dictionaries')` 注册中英词典。词典值必须是字符串，若写成函数 `t()` 会回退返回键名。
- `ctx.configForms.get('codewiki')` 取得表单句柄 `form`。仅当宿主服务该命名空间时设置项才出现：`ctx.configForms.whileServed([NS], mount)` 存在时用它包裹 `plugins.item` 注入，否则直接注入。
- `plugins.item` 注册项：`id = NS`、`order = 30`、`label = () => tBound('title')`、`locale = NS`、`inject = () => ({ t: tBound })`，组件为 `CodewikiCard`。
- 侧边栏面板用一次 `ctx.effect` 注入两个槽位，并在清理函数中逐个调用 disposer（容错已卸载的情况）：
  - `main`：`key = KEY`（`'codewiki'`），组件 `CodewikiPanel`。
  - `sidebar.panellist`：`id = KEY`、`order = PANEL_ORDER`（`52`，排在 `dsh-hindsight-on-demand` 的 `50` 之后），`label = () => tBound('title')`，组件 `PanelIcon`。注意 `sidebar.panellist` 的 `id` 必须与 `main` 的 `key` 一致。

### 1.2 依赖的外部库与宿主服务

| 依赖 | 用途 |
| --- | --- |
| `react` | 全部 UI 组件以 `React.createElement`（包装为 `el`）构建，使用 `useState` / `useEffect` / `useMemo` / `useRef` / `Fragment` |
| `@deepseek-ai/dsh-client-ui-primitives` | 解构 `Switch`、`Button`、`Input`、`Tag`、`MarkdownText`、`SegmentedTabs`；当前渲染实际使用 `Switch`、`Button`、`Input`、`Tag` |
| `slots` | 挂载 `plugins.item`、`main`、`sidebar.panellist` |
| `locale` | 注册 `zh` / `en` 词典并绑定命名空间 |
| `configForms` | `getSnapshot()`、`subscribe(pull)`、`mutate(ops, revision)`、`whileServed([NS], mount)` |
| `webServer`（宿主半侧） | 提供回环 HTTP 端点，见 [Extension_Entry_and_Lifecycle.md](extension-entry-and-lifecycle.md) |
| `llm`（宿主半侧） | 为 `/api/codewiki/models` 与 `/api/codewiki/model-efforts` 提供模型目录 |

### 1.3 键常量与阶段口径

`client.js` 顶部定义了一组与宿主半侧严格对齐的常量，是前后端契约的唯一前端参照：

| 常量 | 值 / 内容 | 说明 |
| --- | --- | --- |
| `NS` / `KEY` | `'codewiki'` | 设置命名空间、面板 key、profile patch 条目 id |
| `JOBS_PATH` / `CONTROL_PATH` | `/api/codewiki/jobs` / `/api/codewiki/control` | 轮询任务列表与控制动作 |
| `REPOS_PATH` / `MODELS_PATH` / `EFFORTS_PATH` | `/api/codewiki/repos` / `/api/codewiki/models` / `/api/codewiki/model-efforts` | 总览、模型目录、思考档位 |
| `PANEL_ORDER` / `POLL_MS` / `REPOS_POLL_MS` | `52` / `2000` / `10000` | 面板排序、任务轮询间隔、总览轮询间隔 |
| `ACTIVE_STAGES` | `['queued','prepare','articles','validate','index','commit']` | 步骤条六步：排队 + 五个真实编译阶段；「校对」不单列（它是质量门死链修复动作），细分名仍在活动流可见 |
| `PREPARE_STAGES` / `PREPARE_WEIGHT` | `['env','graph','cluster']` / `{ env: 0.08, graph: 0.62, cluster: 0.30 }` | 仅在 `prepare` 期间展开的三段，段宽来自 `nativeStageTimings`；老任务无数据则退回一格 |
| `ENGINE_PCT` | `env:[0,100]`、`graph:[0,36]`、`cluster:[36,54]`、`articles:[54,81]`、`proofread/validate:[81,92]`、`index:[92,95]` | 引擎自报「整轮百分比」到各阶段区间的映射，界值来自 `lib/engine/python/stage_map.py` 的 `FSOFT_STAGE_WEIGHTS` 与 `native-run.js` 的 Node 收尾帧，见 [Documentation_Engine_Execution,_Native_Runtime,_and_Validation.md](documentation-engine-execution-native-runtime-and-validation.md) |
| `GENERIC_EFFORTS` | `['off','low','medium','high','xhigh','max']` | 模型目录未声明档位时的通用思考档位；选了模型不支持的值由 `llmChat` 兜底剥档重试 |
| `STAGE_HUE` | `queued:210, prepare:196, articles:262, validate:32, index:152, commit:220` | 分段带固定色相，阶段身份与完成度分别由颜色与填充宽度表达 |
| `LEGACY_STAGE` | `plan→prepare, crosscut→articles, review→validate` | 兼容历史落盘任务的旧阶段名，避免 `indexOf` 返回 `-1` 导致步骤条整条熄灭 |

---

## 2. 模块关系与依赖图

```mermaid
flowchart LR
  CLIENT["Webview_UI_Client<br/>client.js"] --> EXT["Extension_Entry_and_Lifecycle<br/>index.js"]
  CLIENT --> BUILD["Build_Packaging_and_Configuration<br/>package.json / cordis.patch.yml"]
  EXT --> ENGINE["Documentation_Engine_Execution,_Native_Runtime,_and_Validation"]
  EXT --> SHARED["Shared_Foundation,_Artifact_State,_and_Workspace_Services"]
  CLIENT -.->|"阶段界值 stage_map.py<br/>原生八段契约"| ENGINE
  CLIENT -.->|"状态语义 / 日志与记录字段"| SHARED
```

- 与 [Extension_Entry_and_Lifecycle.md](extension-entry-and-lifecycle.md)：客户端消费其 `installWebServer` 六个端点、读取 `jobSummary` 产出的字段，写入的通配配置由 `liveConfig` 解释；`progressView` 提供 `codewiki_progress` 工具的进度口径。
- 与 [Documentation_Engine_Execution,_Native_Runtime,_and_Validation.md](documentation-engine-execution-native-runtime-and-validation.md)：引擎八段契约（`env / graph / cluster / articles / proofread / validate / index / baseline / commit`）、`nativeStageTimings`、`nativeLogs` 与 `stage_map.py` 的百分比区间决定面板分段带与「引擎阶段」读数。
- 与 Shared_Foundation,_Artifact_State,_and_Workspace_Services.md：`notes`、`blockers`、`autoCommit`、`updateRecord` 等任务摘要字段由共享层与作业存储产生，客户端只做展示。
- 与 Build_Packaging_and_Configuration.md：`package.json` 的 `exports["./client"]`、`dsh.client.platform`、`cordis.patch.yml` 的 profile patch 条目 `id: codewiki` 决定客户端如何被宿主发现并激活。

---

## 3. 渲染与状态组织

### 3.1 词典与样式

- `zh()` 与 `en()` 各自返回一个包含数百个键的扁平字符串词典，涵盖设置项、提示文案、阶段名、状态名、总览统计、图例、错误与空态。词典键通过 `t(...)` 读取，模板插值使用 `.replace('{error}', ...)` / `.replace('{n}', ...)` 等显式替换。
- 样式以单个 `<style data-plugin="@ikliml666/dsh-codewiki">` 注入 `document.head`，注入前检查同名 `dataset.plugin` 节点，避免 HMR / 重复加载时堆叠样式表。全部颜色走宿主 CSS 变量（`--dsw-alias-*`），分段带色相用 `hsl(var(--seg-hue) 58% 52%)`，深浅主题共用；支持 `prefers-reduced-motion` 关闭脉冲与骨架动画。
- 视觉约定：设置页采用响应式多列卡片（`[data-dscw-cards]` 三列 / 1020px 两列 / 660px 一列），开关与标签同行；面板采用等分下划线页签、分段进度带（`[data-dscw-p-segbar]`）、折叠历史区与统一 `▸` 指示器。

### 3.2 网络助手

```javascript
async function apiGet(p)   // fetch + accept: application/json，AbortSignal.timeout(15000)
async function apiPost(p, data) // POST JSON，解析 body.error 或 HTTP 状态作为异常
```

两者在 `!res.ok` 时抛 `new Error(body.error || \`HTTP ${res.status}\`)`,供各组件 `catch` 后写入界面错误态。

### 3.3 组件清单

| 组件 / 函数 | 职责 |
| --- | --- |
| `CodewikiCard` | 设置页主表单；`view === 'summary'` 时返回一行 `t('summary')`；含模型目录联动、思考档位联动、自动保存与状态条 |
| `CodewikiPanel` | 侧边栏面板主容器；三页签切换、任务轮询、吞吐采样、进行中与历史任务分组渲染 |
| `ReposTab` | 仓库总览页；`/api/codewiki/repos` 轮询、统计条、调度摘要、仓库清单及排除/确认/更新动作 |
| `PanelIcon` | `sidebar.panellist` 的 16×16 SVG 摊开的书图标，尺寸随 `props.size` 缩放 |
| `Skeleton` | 加载骨架，`rows = [100, 72, 46]` 默认三条不同宽度呼吸条；总览页用 `[44, 76, 96, 96]` |
| `Spark` | 纯 SVG `path` 微趋势线，输入 `values`（面板侧 30 点 tps 滚动窗口），少于 2 个有效点返回 `null` |
| `mount`（`apply` 内） | 在 `configForms.whileServed` 可用/不可用时挂载 `plugins.item` 的闭包函数 |
| `byCreated` / `byUpdated` | 任务排序器：`byCreated` 按 `createdAt`（回退 `updatedAt`）升序再按 `id` 稳定排序，用于进行中任务，避免心跳刷新导致并行任务上下跳动；`byUpdated` 按 `updatedAt` 降序，用于无进行中任务时挑最近一条门面任务 |
| `toOption`（`CodewikiCard` 内） | 把目录档位对象 `{ id, name, description }` 或通用档位裸字符串统一转成 `<option>` 元素 |
| `line`（`engineLogBlock` 内） | 把一条 `nativeLogs` 记录按时间、阶段、类型、detail/method/text/message/reason 拼成单行日志 |
| `nativeStageName` / `stageLabel` / `stateLabel` / `kindLabelOf` / `stepName` | 词典键拼装器，把 `nativeStage`、`stage`、`state`、`kind` 等后端枚举转为 `tBound` 键名 |

---

## 4. 设置表单 CodewikiCard

### 4.1 数据流与目录联动

```mermaid
flowchart TB
  SNAP["form.getSnapshot() / form.subscribe(pull)"] --> DRAFT["draft 草稿<br/>structuredClone(snap.value)"]
  CAT["GET /api/codewiki/models"] --> PROVIDER["provider 下拉<br/>或目录不可用时手填 Input"]
  PROVIDER --> MODEL["model 下拉<br/>无模型列表时手填 Input"]
  MODEL --> EFFORT["useEfforts(provider, model)<br/>GET /api/codewiki/model-efforts"]
  EFFORT --> CHOICES["effortChoices<br/>catalog / generic / loading / unset / error"]
  CHOICES --> MAIN["主思考程度下拉"]
  CHOICES --> STAGE["按环节设档位下拉<br/>graph+cluster / articles / proofread / validate"]
  DRAFT --> AUTO["500ms 防抖自动保存"]
  AUTO --> VAL["validateDraft"]
  VAL --> MUT["form.mutate(ops, snap.revision)"]
```

- **快照订阅**：`form.getSnapshot()` 返回 `status`（`loading` / `unavailable` / `ready`）、`value`、`revision`、`writable`。只有 `status === 'ready'` 且 `revision` 变化时，才用 `structuredClone(snap.value)` 覆盖 `draft` 并清空错误——保存成功后的回收读不会打断用户正在编辑的值。
- **模型目录**：挂载时拉取 `MODELS_PATH`。`data.ok === false` 或请求失败时设 `catalogError`，provider 与 model 降级为手填 `Input`，不阻断保存。已配置但目录里不存在的 provider/model 会保留为 `__custom` `<option>`，避免静默丢失配置。切换 provider 时自动清空旧 model 与旧档位（并预选新 provider 的第一个模型）。
- **思考档位**：`useEfforts(provider, model)` 对 `${provider}\u0000${model}` 组合做二次拉取，结果含 `efforts`（`{id,name,description}`）、`defaultEffort`、`error`、`loading`。`effortChoices` 汇总状态：`catalog`（目录声明档位，只列目录档）、`generic`（未声明档位，列 `GENERIC_EFFORTS`）、`loading` / `unset` / `error`（只显示提示）。「思考程度」与「按环节设档位」共用同一份选项，避免两处下拉分叉。
- **按环节设档位**：四组映射 `[['graph','cluster'], 'effortByStageGraph']`、`[['articles'], 'effortByStageArticles']`、`[['proofread'], 'effortByStageProofread']`、`[['validate'], 'effortByStageValidate']`。`graph` 与 `cluster` 合并为一组，因为 `graph` 不调 LLM、真正吃档位的是 `cluster`；同组阶段一起写/一起删，避免同格内两个 key 分叉。
- `SAVE_KEYS` 列出 30 个可自动保存字段；新增字段必须同时加入 `SAVE_KEYS` 与渲染，否则改动不会落盘。

### 4.2 自动保存机制

```mermaid
flowchart LR
  EDIT["setPath / setDraft"] --> EFF["useEffect 比较<br/>JSON.stringify(draft) vs snapshot.value"]
  EFF -->|"不同"| PEND["pendingRef.current = draft<br/>scheduleSave()"]
  PEND --> TIMER["500ms 防抖<br/>timerRef.unref?.()"]
  TIMER --> FLUSH["flush()"]
  FLUSH --> CHK{"savingRef 或<br/>snapshot 不可写?"}
  CHK -->|"是"| WAIT["跳过 / 等待"]
  CHK -->|"否"| VAL{"validateDraft"}
  VAL -->|"不通过"| ERR["setError + saveState=error"]
  VAL -->|"通过"| OPS["按 SAVE_KEYS 生成<br/>{op:'set', path:[key], value} 差异集"]
  OPS --> MUT["await form.mutate(ops, snap.revision)"]
  MUT --> OK["accepted ? saved : error"]
  OK --> RESCH["finally: savingRef=false<br/>若 pendingRef 已换则再 scheduleSave"]
```

- `validateDraft` 校验 `requestLimit` 为 1–1000 整数；`emptyStreakLimit` 为 0–20 整数（0 = 关闭，字段缺省时放行，避免老配置拦住所有保存）。
- `form.mutate(ops, snap.revision)` 带版本号，冲突时返回 `false`，底部状态行显示保存冲突提示；校验失败或出错时展示「立即重试」按钮。
- 组件卸载时 `clearTimeout(timerRef)` 并 `void flush()` 补提交一次未落盘草稿，防止切换面板/折叠时丢失刚改的值。
- 状态条 `[data-dscw-bar]` 粘底，用圆点颜色区分 `idle / saving / saved / error`；`readonlyHint` 在 `!snapshot.writable` 时显示。

### 4.3 表单分区

| 分组 | 字段 | 语义 |
| --- | --- | --- |
| 运行 | `enabled`、`updateReminder`、`autoCommit`、`workspaceOnly`、`techdocs`、`searchEnabled`、`searchIndexWaitMs` | 行为开关与本地索引等待毫秒 |
| 并发与语言 | `serialProjects`、`parallelProjects`、`articleLanguage`、`binaryPath` | 关闭单项目串行后并行上限生效（1–4） |
| 原生引擎 | `nativeEngine`、`nativeEnginePython`、`nativeEngineEntry`、`nativeEngineTimeoutMs` | 依赖本机 Python 3.10+ 闭合环境，环境不闭合以 `engine-deps` 明确失败，不静默切换通道；超时默认 180 分钟并按 `partial` 保留已写文章 |
| 增量策略（原生通道） | `updateRung`、`updateTauNb`、`updateTauGrow`、`updateTauFull`、`updateTauTree` | 留空使用上游默认值（`rung 3`、`0.5 / 0.33 / 0.5 / 0.3`），不把上游默认焊死在插件侧 |
| 编译模型 | `batchProvider`、`batchModel`、`batchReasoningEffort`、`effortByStage`、`requestLimit`、`emptyStreakLimit` | 唯一模型通道，凭证由宿主按 provider 解析 |
| 调度与排除 | `autoUpdate`、`autoUpdateMin`、`excludePaths` | 自动更新开关、扫描间隔（最小 5 分钟）、排除目录清单（换行/分号/逗号分隔） |

---

## 5. 侧边栏面板 CodewikiPanel

面板通过 `data-dscw-p-tabs` 在「总览 / 任务 / 设置」间切换。总览页常驻挂载、非激活时仅隐藏 DOM 并暂停轮询，避免切回时出现全 0 假空态与闪烁；`settings` 页注入一份 `CodewikiCard`；任务页按需轮询 `/api/codewiki/jobs`。

### 5.1 轮询与吞吐采样

```mermaid
flowchart TB
  TAB{"tab"}
  TAB -->|"overview"| REPOS["ReposTab active=true<br/>10s 轮询 /api/codewiki/repos"]
  TAB -->|"tasks"| POLL["2s 轮询 /api/codewiki/jobs<br/>inFlight 防重叠"]
  TAB -->|"settings"| CARD["CodewikiCard"]

  POLL --> ARR["jobs 数组"]
  ARR --> SPARK["tps > 0 → sparkRef<br/>30 点滚动窗口"]
  ARR --> RATE["batchProgress.completed 差分<br/>EWMA rate = 0.6*old + 0.4*inst"]
  ARR --> DIFF{"JSON.stringify(arr) 变化<br/>或存在活动任务?"}
  DIFF -->|"是"| SET["setJobs(arr)"]
  DIFF -->|"否"| SKIP["不重渲染整棵任务树"]
```

- `apiGet` 的 15 秒超时与 `inFlight` 锁保证服务卡顿时请求不重叠。
- `throughputBadge` 在实时通道显示 `tok/s` + `Spark`；批量通道显示完成速率（篇/分，EWMA 平滑）+ ETA，尚无完成样本时显示自 `batchSubmittedAt` 起算的执行时长。
- `usageLine` 区分输入（提交时估算）与输出（响应实测），显示请求数及批量/实时分层；`overTier2` 超单请求预算数以警告色提示。

### 5.2 进度计算与分段带

```mermaid
flowchart TB
  STAGEOF["stageOf(job)<br/>LEGACY_STAGE 归一化"] --> ROWS["stageRows(job)<br/>六步 done / running / failedStep / frac"]
  ROWS --> FRAC["stageFraction<br/>优先 nativePercent 经 withinRange 归一化<br/>退化 taskList 完成率"]
  ROWS --> WEIGHT["stageWeight<br/>进行中 → STAGE_WEIGHTS<br/>终态 → stageTimings 真实耗时"]
  ROWS --> PREP["prepareRows<br/>仅 prepare 期间按 nativeStageTimings<br/>展开 env / graph / cluster"]
  PREP --> SEG["stageSegments<br/>段宽=权重 · 色相=STAGE_HUE / PREPARE_HUE<br/>未执行阶段留透明 spacer"]
  WEIGHT --> SEG
  SEG --> LEGEND["stageLegend<br/>进行中读百分比 · 终态读耗时"]
  FRAC --> PCT["overallPct<br/>Σ STAGE_WEIGHTS × frac<br/>封顶 99，done/partial 为 100"]
```

- `STAGE_WEIGHTS = { queued:0, prepare:0.24, articles:0.46, validate:0.21, index:0.05, commit:0.04 }`。
- `NATIVE_TO_STEP` 与宿主 `NATIVE_STAGE_TO_PANEL` 保持同一张表：`env/graph/cluster → prepare`、`articles → articles`、`proofread/validate → validate`、`index/baseline → index`、`commit → commit`。`proofread` 归入 `validate`，因为它是质量门死链检查的修复动作。
- `nativeSelfPct(job)` 用 `ENGINE_PCT` 把引擎自报的整轮百分比归一到当前阶段区间，避免 `graph` 跑完只显示 36% 的错觉；`nativeStageName` 用 `NATIVE_STAGE_KEYS` 把八段契约映射为独立文案（与六步同名的 `articles/index/commit` 复用步骤条标签），在卡片上另起「引擎阶段」一项，不与六步步骤条混用。
- 分段带只绘制已跑过/正在跑/失败的阶段；每个子段设 `min-width: 3px`，保证毫秒级阶段（如「校验 24ms」）仍可见；排队不进带子（在等别人，不是编译干了什么），排队时长单独在用时行展示。
- `elapsedSplit` 把已用时拆成「排队 / 执行」，避免数小时排队被误读为编译耗时；`partial` 与 `done` 一样所有阶段跑过，步骤条不停在失败格，但终态标签与首个阻塞原因会说明为何未算完整成功。

### 5.3 任务卡片与时间线

进行中任务全部展开（并发上限 3 是常态），无进行中时仅保留最近更新的一条作为门面，其余进「历史任务」折叠区；历史区按 `cwd` 分组折叠（同一仓库几十轮平铺会挤掉其他仓库），组内按 `byUpdated` 排序、最新在前。多任务并发时标题区显示 `poolSummary`（平均进度 + 最慢仓库 + 排队数）。

单张任务卡 `jobCard` 的结构：

1. **头部行**：`kind` 标签（`全量 / 增量 / 续查`）、目录名（进行中卡片才显示）、`stageLabel` 状态、吞吐徽标、取消按钮（`cancelRequested` 时禁用并显示「取消中…」）。
2. **进度行**：总百分比 + 分段带（无分段信息时退回纯色 `[data-dscw-p-bar]`）+ 当前阶段实时计时与引擎阶段说明。
3. **图例行**：每阶段一个色块 + 阶段名 + 进行中百分比 / 终态耗时。
4. **次要点信息行**：已写篇数、失败数、引擎阶段与质量门/落地结果、批次进度、已用时拆分、自动提交结果（成功显示短 sha；无改动/失败各一句，原因放 `title`）、`partial` 阻塞原因提示、用量行与最新一条备注。
5. **排队可见性**：`queueAhead` 展示正在跑的与排在前面的仓库名（由 `/api/codewiki/jobs` 注入）。
6. **折叠区**：活动流（`activityNotes` 排除已在上方常显的最新一条，用 `ACTIVITY_TONES` 正则判断绿/黄/红语气并提取括号中的阶段标签）、引擎日志（`engineLogBlock`，最多 40 条，UTC ISO 经 `fmtClock` 转本地时分秒，附完整日志路径）、逐篇清单（`taskList`）、wiki 路径与复制按钮。

### 5.4 总览页 ReposTab

```mermaid
sequenceDiagram
  participant U as 用户
  participant R as ReposTab
  participant A as GET /api/codewiki/repos
  participant C as POST /api/codewiki/control

  U->>R: 打开总览页签
  R->>A: apiGet(REPOS_PATH)
  A-->>R: repos / scheduler / stale / refreshError
  alt stale=true 且无 refreshError
    R->>A: 800ms 后补拉一次
  end
  loop 每 10s 且 active
    R->>A: 轮询（内容 JSON 相同则不 setState）
  end
  U->>R: 点击「更新 / 确认编译 / 排除」
  alt 排除或取消排除
    R->>C: form.mutate(excludePaths) 后 action=refresh
  else 手动编译
    R->>C: action=compile, cwd
  else 首次编译确认
    R->>C: action=confirm, cwd
  end
  C-->>R: {ok, ...}
  R->>A: 重新拉取总览
```

- 快照缓存 `reposSnapshotCache` / `reposSnapshotAt` 挂在面板闭包内，切页签不丢数据；`inFlightRef` 单飞，仅在 `JSON.stringify` 变化时 `setData`。
- `summary` 统计条五格：`待确认 / 有变更 / 编译中 / 干净 / 仓库`，已排除仓库不参与计数。`rankOf` 实施待办优先排序（待确认 0 → 有变更 1 → 其他 2 → 干净 3 → 出错 4 → 已排除 5）。
- 调度摘要展示开关、间隔、上次扫描、下次扫描（约值）、扫描数/提交数/工作区外跳过数/待确认数，以及提示「自动调度不会替你做首次编译决定」的 `confirmHint`。
- `toggleExclude` 直接改 `form.mutate` 的 `excludePaths`（与设置卡同链路，经宿主 `configForms` 持久化并热生效），成功后 `action: 'refresh'` 让服务端总览缓存失效并立即重拉。

### 5.5 控制动作契约

| 动作 | 请求体 | 触发位置 |
| --- | --- | --- |
| 取消任务 | `{ "action": "cancel", "jobId": "..." }` | 任务卡取消按钮 |
| 手动增量编译 | `{ "action": "compile", "cwd": "..." }` | 总览页「更新」按钮 |
| 首次编译确认 | `{ "action": "confirm", "cwd": "..." }` | 总览页「确认编译」按钮 |
| 总览缓存失效 | `{ "action": "refresh" }` | 排除/取消排除仓库成功后 |

服务端实现与回环鉴权（`auth: 'anonymous'` + 非回环 403）见 [Extension_Entry_and_Lifecycle.md](extension-entry-and-lifecycle.md)。

---

## 6. 端到端交互时序

```mermaid
sequenceDiagram
  participant B as 浏览器 Webview_UI_Client
  participant H as 宿主 webServer / configForms
  participant J as createJobService
  participant E as 原生引擎通道

  B->>H: locale.register(codewiki, zh/en) + slots.inject
  B->>H: configForms.get(codewiki).getSnapshot() + subscribe
  B->>H: GET /api/codewiki/models + /model-efforts
  H-->>B: providers / efforts（失败则手填）
  B->>H: form.mutate(ops, revision)（500ms 防抖）
  H-->>B: accepted / conflict

  loop 任务页每 2s
    B->>H: GET /api/codewiki/jobs
    H->>J: service.list({panel:true})
    J-->>H: jobSummary[]（含 nativeStage / nativeLogs / queueAhead）
    H-->>B: {now, jobs}
    B->>B: 分段带 + 图例 + 吞吐 spark 重绘
  end

  B->>H: POST /api/codewiki/control {action:cancel, jobId}
  H->>J: service.cancel(jobId)
  J->>E: AbortController.abort() 终止引擎进程树
  B->>H: POST /api/codewiki/control {action:compile|confirm, cwd}
  H->>J: generateDef.execute({cwd, scope:auto, confirmed:true})
  J->>E: runNativeJob(...)
  E-->>J: onProgress / onLog / EngineResult
```

---

## 7. 维护要点

1. **字段与键一致性**：`NS`、`KEY`、profile patch 的 `id: codewiki`、宿主 `configForms` 命名空间必须完全一致；`sidebar.panellist` 的 `id` 必须等于 `main` 的 `key`。
2. **新增设置项**：同步更新 `zh()`、`en()`、`SAVE_KEYS` 与表单渲染，并在宿主 `liveConfig` 中透出，否则会出现「界面可改但不落盘/落盘不生效」。
3. **阶段口径同步**：`ACTIVE_STAGES`、`NATIVE_TO_STEP`、`ENGINE_PCT`、`STAGE_WEIGHTS` 与宿主 `NATIVE_STAGE_TO_PANEL` 及 Python 侧 `stage_map.py` 的权重/上限是一组互相约束的常量，修改任一侧都要核对另一端。
4. **词典值类型**：所有词典条目必须是字符串；函数值会导致 `t()` 回退返回键名。
5. **轮询节制**：任务页只在 `tab === 'tasks'` 轮询 `/jobs`，总览页只在激活时轮询 `/repos`，且均以 JSON 内容差异决定是否 `setState`；引擎日志仅渲染内存最近 40 条，完整 NDJSON 按需经 `/api/codewiki/logs` 获取，避免 2s 轮询下载大文件。
6. **异常显形**：面板渲染构建期异常以 `Panel error: <stack>` 直接显示，设置加载失败显示 `overviewLoadError` + 重试按钮，避免整块白屏无从排查；剪贴板权限拒绝时静默处理。
