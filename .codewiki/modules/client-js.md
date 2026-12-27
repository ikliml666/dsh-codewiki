---
title: client.js 浏览器端模块
type: module
source_files:
  - client.js
tags: []
generated_by: fsoft-native
fsoft_page: client.js.md
---
# client.js 浏览器端模块

`client.js` 是 `@ikliml666/dsh-codewiki` 的浏览器半侧。它不执行编译、不访问文件系统，也不直接驱动引擎；它负责把宿主暴露的槽位、配置服务、区域设置与回环 Web API 组合成用户可见的两类界面：插件设置卡片与侧边栏编译任务面板。

模块通过 `window.__ModuleLoader__.load` 注册，`id` 必须等于 `package.json` 的 `name`；安装与 bundle patch 中的 `id: codewiki` 约定见 [cordis.patch.yml.md](cordis-patch-yml.md)，包元信息见 [root_6.md](root-6.md)。宿主半侧的配置服务、任务服务、Web 端点与工具注册由 [index.js.md](index-js.md) 提供，本文只描述浏览器端如何消费这些契约。

## 1. 模块定位

### 1.1 核心职责

- 注册插件设置入口 `plugins.item`，渲染 `CodewikiCard` 的摘要与完整设置页。
- 注册侧边栏面板入口 `sidebar.panellist` 与 `main` 内容区，渲染 `CodewikiPanel`。
- 在面板中展示编译任务进度、阶段耗时、引擎阶段、吞吐、用量、活动流、引擎日志与历史任务。
- 轮询宿主回环 API：`GET /api/codewiki/jobs`（仅「任务」页签激活时）、`GET /api/codewiki/repos`（仅「总览」页签激活时）、`GET /api/codewiki/models`、`GET /api/codewiki/model-efforts`、`POST /api/codewiki/control`。
- 通过 `configForms` 读写命名空间 `codewiki` 的配置，并实现 500ms 防抖自动保存。
- 注入中英文词典与局部样式，处理主题、窄屏、加载骨架、失败态与重复加载。

### 1.2 职责边界

| 关注点 | `client.js` 负责 | 宿主半侧负责 |
| --- | --- | --- |
| 编译执行 | 不执行，只显示任务状态 | [index.js.md](index-js.md) 创建任务服务、提交编译、取消任务 |
| 配置持久化 | 形成 `ops` 并调用 `form.mutate` | Config 服务命名空间 `codewiki` 落盘与热生效 |
| 阶段真值 | 将后端 `stage`、`nativeStage`、`stageTimings` 可视化 | [index.js.md](index-js.md) 的 `jobSummary` 汇总任务状态 |
| 引擎日志 | 显示最近 40 条与完整日志路径 | [root_5.md](root-5.md) 中日志写入相关实现 |
| 原生引擎 | 显示引擎阶段与结果摘要 | [root.md](root.md)、[root_4.md](root-4.md) 中引擎客户端、阶段映射与 Python 运行时 |

## 2. 总体架构

```mermaid
flowchart LR
  L["window.__ModuleLoader__.load"] --> F["factory(require)"]
  F --> I["inject: slots locale configForms"]
  I --> A["apply(ctx)"]
  A --> D["locale.register codewiki"]
  A --> S["样式注入 style[data-plugin]"]
  A --> PC["plugins.item 设置入口"]
  A --> MN["main 面板内容"]
  A --> SP["sidebar.panellist 面板图标"]
  PC --> CC["CodewikiCard"]
  MN --> CP["CodewikiPanel"]
  SP --> PI["PanelIcon"]
  CC --> CF["configForms 命名空间 codewiki"]
  CP --> API["fetch /api/codewiki/*"]
  API --> H["index.js 宿主 Web 服务"]
  H --> JS["任务服务与 jobSummary"]
  H --> W["workspaceRegistry 与配置"]
  JS --> E["原生引擎或 Node 通道"]
```

浏览器端只依赖宿主暴露的注入项与 Web 端点。所有编译状态都来自宿主；面板中的阶段条、百分比与图例是把宿主字段投影成视觉信息，而不是重新计算任务真值。

## 3. 模块注册与生命周期

### 3.1 注册方式

模块顶层调用 `window.__ModuleLoader__.load({ id, factory(require) })`：

- `id`：`'@ikliml666/dsh-codewiki'`，与 `package.json` 的 `name` 一致。
- `factory(require)`：加载 `react` 与 `@deepseek-ai/dsh-client-ui-primitives`。
- 返回对象暴露：
  - `inject: ['slots', 'locale', 'configForms']`
  - `apply(ctx)`

### 3.2 `apply(ctx)` 启动流程

1. 通过 `ctx.locale.bind(NS)` 得到 `tBound`。
2. 用 `ctx.effect` 注册词典：`ctx.locale.register(NS, { zh: zh(), en: en() })`。
3. 用 `ctx.configForms.get(NS)` 取得配置表单句柄 `form`。
4. 如果宿主支持 `configForms.whileServed`，只在命名空间 `codewiki` 被服务时挂载 `plugins.item`；否则立即挂载。
5. 注册 `main` 与 `sidebar.panellist` 两个槽位，并用 `ctx.effect` 返回清理函数。
6. 定义所有设置字段、面板组件、格式化函数与渲染辅助函数。
7. 注入一次样式表；通过 `style[data-plugin="@ikliml666/dsh-codewiki"]` 避免重复加载堆叠。

### 3.3 槽位契约

| 槽位 | 注册项 | 渲染组件 | 关键约束 |
| --- | --- | --- | --- |
| `plugins.item` | `id: NS`，`order: 30`，`label: () => tBound('title')` | `CodewikiCard` | `id` 等于配置命名空间 `codewiki` |
| `main` | `key: KEY`，`name: 'main'` | `CodewikiPanel` | `key` 必须等于侧边栏项 `id` |
| `sidebar.panellist` | `id: KEY`，`order: PANEL_ORDER` | `PanelIcon` | `KEY = 'codewiki'`，顺序为 52，位于 `dsh-hindsight-on-demand` 之后 |

### 3.4 关键常量

| 常量 | 值或含义 |
| --- | --- |
| `NS` / `KEY` | `codewiki`，分别作为配置命名空间与面板 key |
| `JOBS_PATH` | `/api/codewiki/jobs`，任务列表数据源 |
| `CONTROL_PATH` | `/api/codewiki/control`，取消、编译、确认、刷新动作入口 |
| `REPOS_PATH` | `/api/codewiki/repos`，仓库总览数据源 |
| `MODELS_PATH` | `/api/codewiki/models`，模型目录 |
| `EFFORTS_PATH` | `/api/codewiki/model-efforts`，模型思考档位 |
| `GENERIC_EFFORTS` | `['off', 'low', 'medium', 'high', 'xhigh', 'max']`，目录未声明档位时的通用选项 |
| `POLL_MS` | `2000`，任务面板轮询周期 |
| `REPOS_POLL_MS` | `10000`，仓库总览轮询周期 |
| `ACTIVE_STAGES` | `['queued', 'prepare', 'articles', 'validate', 'index', 'commit']` |
| `PREPARE_STAGES` | `['env', 'graph', 'cluster']` |
| `STAGE_HUE` | 六个粗粒度阶段的固定色相 |
| `LEGACY_STAGE` | 历史阶段名映射到当前阶段名：`plan`、`crosscut`、`review` |

## 4. 组件结构

### 4.1 组件交互图

```mermaid
flowchart TD
  AP["apply(ctx)"] --> CC["CodewikiCard"]
  AP --> CP["CodewikiPanel"]
  AP --> PI["PanelIcon"]
  CP --> RT["ReposTab"]
  CP --> JC["jobCard(job)"]
  CP --> SK["Skeleton"]
  CC --> MT["modelTrio"]
  CC --> UE["useEfforts"]
  CC --> AS["自动保存 flush"]
  JC --> SS["stageSegments"]
  JC --> SL["stageLegend"]
  JC --> EL["engineLogBlock"]
  JC --> SPK["Spark"]
  MT --> TO["toOption"]
  EL --> LN["line"]
  CP --> BU["byUpdated"]
```

### 4.2 核心组件表

| 组件或函数 | 类型 | 作用 |
| --- | --- | --- |
| `CodewikiCard` | React 组件 | 设置页卡片；`view === 'summary'` 时返回一行简介，否则渲染完整表单 |
| `CodewikiPanel` | React 组件 | 侧边栏主面板；包含总览、任务、设置三个页签 |
| `ReposTab` | React 组件 | 总览页签（接受 `active` 属性）；展示仓库状态、调度信息、确认、编译与排除操作 |
| `PanelIcon` | React 组件 | 侧边栏面板图标，绘制摊开的书形 SVG |
| `Skeleton` | React 组件 | 加载骨架；`rows` 属性指定各条宽度，默认三行 100、72、46 |
| `Spark` | React 组件 | 根据 `tps` 滚动窗口绘制 SVG 微趋势线 |
| `byUpdated` | 比较函数 | 按 `updatedAt` 或 `createdAt` 倒序排序任务 |
| `zh` / `en` | 词典函数 | 返回所有界面文案；值必须是字符串 |
| `mount` | 内部函数 | 在 `configForms.whileServed` 可用时挂载插件设置项 |
| `line` | 内部函数 | 将一条 `nativeLogs` 记录格式化为引擎日志行 |
| `toOption` | 内部函数 | 将目录档位或通用档位转换为 `option` 元素 |

### 4.3 外部 UI 原语

模块从 `@deepseek-ai/dsh-client-ui-primitives` 引入 `Switch`、`Button`、`Input`、`Tag`、`MarkdownText`、`SegmentedTabs`。当前核心代码实际使用 `Switch`、`Button`、`Input`、`Tag`；`MarkdownText` 与 `SegmentedTabs` 被引入但未见渲染调用，可视为预留或历史导入。

## 5. 依赖关系与契约

### 5.1 依赖方向

```mermaid
flowchart LR
  C["client.js"] --> R["react"]
  C --> U["dsh-client-ui-primitives"]
  C --> SL["宿主 slots"]
  C --> LC["宿主 locale"]
  C --> CF["宿主 configForms"]
  C --> FT["浏览器 fetch"]
  FT --> EP["/api/codewiki 回环端点"]
  EP --> H["index.js 宿主服务"]
  H --> ST["任务服务与工作区注册表"]
  H --> EN["编译引擎与搜索工具"]
```

### 5.2 Web API 契约

| 方法与路径 | 调用方 | 载荷或返回 | 用途 |
| --- | --- | --- | --- |
| `GET /api/codewiki/models` | `CodewikiCard` | `{ providers: [{ id, name, models: [{ id, name }] }] }` | 初始化模型提供商与模型下拉 |
| `GET /api/codewiki/model-efforts?provider=...&model=...` | `useEfforts` | `{ efforts: [{ id, name, description }], defaultEffort }` | 获取当前模型的思考档位 |
| `GET /api/codewiki/jobs` | `CodewikiPanel` | `{ jobs: jobSummary[] }` | 仅在「任务」页签激活时轮询；结构由 [index.js.md](index-js.md) 的 `jobSummary` 定义 |
| `GET /api/codewiki/repos` | `ReposTab` | `{ repos: [...], scheduler: {...}, stale?, refreshError? }` | 仅在「总览」页签激活时轮询；仓库总览与自动调度状态 |
| `POST /api/codewiki/control` | 面板动作 | `{ action: 'cancel' | 'compile' | 'confirm' | 'refresh', jobId?, cwd? }` | 取消任务、手动编译、首次确认、刷新总览缓存 |

`apiGet` 与 `apiPost` 统一解析 JSON；响应失败时优先抛出响应体 `error`，否则抛出 `HTTP ${status}`。`apiGet` 还通过 `AbortSignal.timeout(15000)` 为请求设置 15 秒超时（运行时不支持 `AbortSignal.timeout` 时省略该参数），避免宿主卡顿时轮询永久悬挂。所有端点来自宿主 Web 服务，源码注释明确为仅回环使用。

### 5.3 配置契约

`CodewikiCard` 的 `SAVE_KEYS` 决定哪些字段会落盘：

```text
enabled, binaryPath, maxConcurrency, moduleConcurrency, searchEnabled, searchIndexWaitMs,
serialProjects, parallelProjects, articleLanguage, updateReminder, autoCommit,
workspaceOnly, techdocs, batchProvider, batchModel, batchReasoningEffort, effortByStage,
excludePaths, autoUpdate, autoUpdateMin, requestLimit, emptyStreakLimit, historyCompactionKeep,
nativeEngine, nativeEnginePython, nativeEngineEntry, nativeEngineTimeoutMs,
updateRung, updateTauNb, updateTauGrow, updateTauFull, updateTauTree
```

新增设置项必须同时进入 `SAVE_KEYS` 与渲染逻辑，否则界面可改但不会保存。配置默认值与宿主消费方式见 [index.js.md](index-js.md)，安装 patch 中的示例见 [cordis.patch.yml.md](cordis-patch-yml.md)。

### 5.4 任务数据契约

面板消费的主要任务字段如下；字段生成逻辑不在此模块中重复定义，详见 [index.js.md](index-js.md) 的 `jobSummary`。

| 字段 | 用途 |
| --- | --- |
| `id`、`cwd`、`kind`、`stage` | 任务标识、归属仓库、编译类型与粗粒度阶段 |
| `stageTimings`、`stageStartedAt`、`createdAt`、`finishedAt` | 阶段耗时、当前阶段计时、排队与执行时长拆分 |
| `taskList`、`articles`、`writtenCount`、`failedCount` | 文章级进度与计数 |
| `nativeStage`、`nativePercent`、`nativeStageTimings`、`nativeResult` | 原生引擎八段阶段与结果摘要 |
| `notes`、`blockers`、`blockerCount`、`error` | 活动流、完整性阻塞原因与计数、失败信息 |
| `usage`、`tps`、`batchProgress`、`batchSubmittedAt` | 用量、实时吞吐、批量进度与 ETA |
| `queueAhead` | 排队时展示前方等待任务 |
| `nativeLogs`、`logFile`、`logError` | 引擎日志摘要、完整日志路径、读取错误 |
| `autoCommit` | 自动提交结果与失败原因 |
| `wikiPath` | 产物路径与复制按钮 |

原生引擎阶段与质量门结果的语义见 [root_4.md](root-4.md) 与 [root_2.md](root-2.md)；校对阶段的具体实现见 [root_3.md](root-3.md)。

## 6. `CodewikiCard`：设置表单

### 6.1 状态来源

`CodewikiCard` 维护四类状态：

- `snapshot`：`form.getSnapshot()` 返回的当前配置快照。
- `draft`：用户正在编辑的草稿；只有快照 `status === 'ready'` 且 `revision` 改变时才用 `structuredClone` 覆盖。
- `error`：校验失败或保存失败的常显错误。
- `catalog` / `catalogError`：模型目录与加载错误。

摘要视图直接返回 `t('summary')`。完整页面在快照仍为 `loading`、`unavailable` 或草稿尚未初始化时显示 `loadingLabel`。

### 6.2 字段分组

| 分组 | 主要内容 |
| --- | --- |
| 运行 | 启用插件、wiki 维护提醒、自动提交、只显示工作区任务、导出 TechDocs、本地索引搜索、结构索引等待 |
| 并发与语言 | 默认档并发上限、模块并行度、单项目串行、并行项目上限、文章语言、`cw` 可执行路径 |
| 原生引擎 | 使用原生引擎、Python 解释器、入口脚本、单次编译超时 |
| 增量策略 | `updateRung` 与 `tau_nb`、`tau_grow`、`tau_full`、`tau_tree` 四个阈值 |
| 编译模型 | 提供商、模型、思考程度、按环节设档位、请求上限、空产出熔断、历史压缩 |
| 调度与排除 | 自动更新、扫描间隔、排除清单 |

### 6.3 模型目录联动

`useEfforts(provider, model)` 是内部 hook：

1. 对 `provider` 与 `model` 做字符串裁剪。
2. 两者任一为空时清空状态。
3. 以 `${provider}\u0000${model}` 作为状态键，模型变化即重置旧档位。
4. 请求 `${EFFORTS_PATH}?provider=...&model=...`。
5. 返回 `{ for, efforts, defaultEffort, error, loading }`。

`effortChoices` 将状态归约为五种情况：

| 状态 | 含义 | 界面行为 |
| --- | --- | --- |
| `unset` | 未选提供商 | 显示“模型未声明可选思考档位”提示 |
| `loading` | 档位读取中 | 显示加载提示 |
| `error` | 读取失败 | 显示带错误插值的提示，建议使用模型默认 |
| `generic` | 目录未声明档位 | 列出 `GENERIC_EFFORTS`，允许手填或选择 |
| `catalog` | 目录声明了档位 | 只列目录档位，避免混入模型不支持的值 |

`modelTrio` 负责一组三字段渲染：

- 目录不可用时，提供商与模型退化为手填 `Input`。
- 切换提供商时清空旧模型与旧思考档位，避免残留配置。
- 已配置但目录里不存在的 provider/model 会保留为额外 `option`，防止静默丢失配置。
- `toOption` 同时支持目录对象 `{ id, name, description }` 与通用字符串档位。

### 6.4 自动保存流程

自动保存不提供显式“保存”按钮。字段改动后 500ms 提交，保存条只报告状态；校验失败时提供“立即重试”。

```mermaid
sequenceDiagram
  participant U as 用户
  participant C as CodewikiCard
  participant T as 定时器
  participant F as form
  U->>C: 修改字段
  C->>C: setPath 更新 draft
  C->>F: getSnapshot 读取当前快照
  C->>C: JSON 比较 draft 与 snapshot.value
  C->>T: scheduleSave 500ms
  T->>C: flush()
  C->>C: validateDraft(draft)
  C->>F: mutate(ops, revision)
  F-->>C: accepted 或冲突
  C->>C: 更新 saveState 与 error
```

保存策略：

- `pendingRef` 始终保留最新草稿；`savingRef` 保证串行提交。
- `flush` 只提交与 `snapshot.value` 不同的 `SAVE_KEYS` 字段。
- 保存期间用户继续编辑时，`finally` 中重新 `scheduleSave`。
- 快照只读时不提交，并显示 `readonlyHint`。
- 组件卸载前再次调用 `flush`，避免面板切走或折叠时丢草稿。
- `timerRef.current?.unref?.()` 避免 Node 测试环境被定时器挂住。

### 6.5 校验规则

| 字段 | 规则 |
| --- | --- |
| `maxConcurrency` | 必须为 1–8 的整数 |
| `requestLimit` | 必须为 1–1000 的整数 |
| `emptyStreakLimit` | 可空；非空时必须为 0–20 的整数 |
| `historyCompactionKeep` | 可空；非空时必须为 `-1` 或 0–20 的整数 |

保存状态为 `idle`、`saving`、`saved`、`error` 四态，状态点颜色由 `[data-dscw-bar][data-state]` 控制。

## 7. `CodewikiPanel`：编译任务面板

### 7.1 轮询与状态更新

仅当页签为「任务」（`tab === 'tasks'`）时才拉取任务：切入任务页立即拉取一次，随后每 `POLL_MS = 2000` 毫秒轮询；切到总览或设置页时清理定时器并停止轮询（effect 依赖 `[tab]`）。`inFlight` 防止服务卡顿时请求重叠；`alive` 与 `mountedRef` 防止卸载后更新状态。

每次轮询会做两类面板侧采样：

- `sparkRef`：`jobId -> number[]`，保存最近 30 个 `tps` 样本。
- `batchRateRef`：`jobId -> { at, completed, rate }`，用 EWMA 计算批量完成速率并推导 ETA。

拉取结果先以 `JSON.stringify` 与 `jobsRawRef` 比较：内容未变且不存在进行中阶段的任务时不调用 `setJobs`，避免空闲期每 2 秒因新数组引用强制重渲染整棵任务树；有进行中任务时仍照常更新。

```mermaid
sequenceDiagram
  participant P as CodewikiPanel
  participant A as GET /api/codewiki/jobs
  participant H as index.js 宿主服务
  P->>A: apiGet(JOBS_PATH)
  A->>H: 读取任务列表
  H-->>A: jobSummary 数组
  A-->>P: JSON 响应
  P->>P: 采样 tps 与 batchProgress
  P->>P: 分组排序并生成任务卡
```

### 7.2 页签结构

| 页签 | 内容 |
| --- | --- |
| 总览 | 常驻挂载 `ReposTab`（非激活时仅隐藏 DOM 并暂停轮询），显示仓库状态与调度器信息 |
| 任务 | 渲染进行中任务、历史任务、骨架或空状态 |
| 设置 | 在 `[data-dscw-p-settings]` 内渲染 `CodewikiCard` |

任务页的布局逻辑：

- `isActive(job)` 判断阶段是否属于 `ACTIVE_STAGES`。
- 所有进行中任务都展开，并调用 `byUpdated` 按更新时间倒序。
- 没有进行中任务时，只保留最近更新的一条作为门面，其余进入历史任务。
- 历史任务按 `cwd` 分组，每个仓库一个可折叠区，组内最新在前。
- `Skeleton` 在首轮数据未到达时显示。
- 渲染构建期异常会直接显示 `Panel error`，避免整块白屏。

### 7.3 任务卡内容

`jobCard(job, showCwd)` 按优先级组织信息：

1. 顶部行：类型 `Tag`、仓库短名、阶段状态、`throughputBadge`、取消按钮。
2. 进度行：总百分比、分段进度带或纯色兜底条、当前阶段与原生阶段说明。
3. 图例：阶段颜色、当前完成百分比或终态耗时。
4. 次要信息行：已写篇数、失败数、引擎阶段、质量门与落地结果、批次进度、排队与执行时长、用量、最新备注。
5. 排队提示：显示 `queueAhead` 中的等待链。
6. 折叠区：活动流、引擎日志、逐篇清单。
7. 底部：错误信息和 wiki 路径复制按钮。

备注只常显最后一条，活动流折叠区排除这一条，避免重复。失败或自动提交原因放进 `title` 悬停提示，避免撑爆一行元数据。

`partial` 终态在次要信息行显示“未消化 N 项”，N 优先取 `blockerCount`，缺省回退 `blockers.length`；前三条阻塞原因放进 `title` 悬停提示。

### 7.4 取消与复制

- `cancel(jobId)` 调用 `POST /api/codewiki/control`，载荷为 `{ action: 'cancel', jobId }`。
- `busyId` 防止重复点击；`cancelRequested === true` 时按钮显示 `cancelRequestedLabel`。
- `copyPath(path)` 使用 `navigator.clipboard.writeText`；权限被拒绝时静默忽略，成功后短暂显示 `copiedLabel`。

## 8. 阶段可视化算法

### 8.1 阶段归一化与计算流程

```mermaid
flowchart TD
  A["job.stage"] --> B["stageOf 使用 LEGACY_STAGE 归一化"]
  B --> C["stageRows 生成六步状态"]
  C --> D["stageFraction 计算阶段完成度"]
  D --> E["overallPct 按 STAGE_WEIGHTS 求总进度"]
  C --> F["stageWeight 计算段宽"]
  F --> G["prepareRows 展开 env graph cluster"]
  G --> H["stageSegments 绘制分段带"]
  H --> I["stageLegend 绘制图例"]
```

### 8.2 粗粒度六步

| 阶段 | 含义 | 权重 |
| --- | --- | --- |
| `queued` | 排队，不进入进度带 | `0` |
| `prepare` | 探测环境、解析代码图、聚类模块 | `0.24` |
| `articles` | 写文章 | `0.46` |
| `validate` | 校验，含质量门与校对修复动作 | `0.21` |
| `index` | 建索引 | `0.05` |
| `commit` | 提交产物 | `0.04` |

`overallPct` 对各阶段完成度加权求和，运行时封顶 99；只有 `done` 或 `partial` 才显示 100。`partial` 被视为所有阶段都跑过，但终态标签与阻塞原因说明为什么不是完整成功。

### 8.3 原生八段到面板五步

`NATIVE_STAGE_KEYS` 负责显示原生阶段名，`NATIVE_TO_STEP` 负责把原生阶段挂到面板步骤：

| 原生阶段 | 面板步骤 |
| --- | --- |
| `env`、`graph`、`cluster` | `prepare` |
| `articles` | `articles` |
| `proofread`、`validate` | `validate` |
| `index`、`baseline` | `index` |
| `commit` | `commit` |

引擎阶段来自原生契约，面板六步是粗粒度视图，两者刻意不混用。引擎契约与阶段推进细节见 [root_4.md](root-4.md)。

### 8.4 准备阶段细分

`prepareRows(job)` 只在当前粗粒度阶段为 `prepare` 且 `nativeStage` 属于 `env`、`graph`、`cluster` 时展开。展开规则：

- 已完成子阶段用 `nativeStageTimings` 的真实耗时定宽。
- 未跑到但用于占位的子阶段按 `PREPARE_WEIGHT` 估算：`env: 0.08`、`graph: 0.62`、`cluster: 0.30`。
- 引擎自报百分比区间由 `ENGINE_PCT` 限定：`env: [0, 100]`、`graph: [0, 36]`、`cluster: [36, 54]`，界值来自 `lib/engine/python/stage_map.py` 的权重与进度上限，见 [root_4.md](root-4.md)。
- `withinRange` 把绝对百分比归一化到子阶段内部的 0–1 完成度。
- 子段色相使用 `PREPARE_HUE`：`env: 184`、`graph: 196`、`cluster: 208`，在保持“同属准备”的同时可区分。

### 8.5 分段带宽度的双重口径

`stageWeight(job, stage, running)` 是分段带的核心：

- 进行中：使用 `STAGE_WEIGHTS`，段宽表示“这一步占总进度的多少”。
- 终态：使用 `stageTimings` 的真实耗时，段宽表示“时间花在哪一步”。
- `queued` 不进入分段带，只在用时行中单独显示。
- 未执行阶段不画实段，只累加为透明 spacer，保持总宽度不随阶段推进跳动。
- 老任务没有 `stageTimings` 时退回纯色进度条，避免画一条全 0 空白带。

### 8.6 吞吐、用量与日志

- `throughputBadge`：
  - 实时通道显示 `tok/s`，并渲染 `Spark`。
  - 批量通道使用 `batchProgress` 与 EWMA 速率显示篇/分与 ETA。
  - 批次尚无完成样本时显示从 `batchSubmittedAt` 起算的执行时长。
- `usageLine`：输入 token 为提交时估算，输出 token 为响应实测；`overTier2` 用警告色标出超单请求预算数。
- `engineLogBlock`：只渲染内存最近 40 条 `nativeLogs`，完整 NDJSON 由后端端点按需提供；客户端仅显示 `logFile` 路径。日志实现见 [root_5.md](root-5.md)。

## 9. `ReposTab`：仓库总览

### 9.1 数据拉取与状态

`ReposTab` 接受 `active` 属性，由 `CodewikiPanel` 常驻挂载：非激活时仅隐藏 DOM，effect 提前返回且不轮询；激活时若尚无数据或本地快照已过期，立即拉取 `GET /api/codewiki/repos`，随后每 `REPOS_POLL_MS = 10000` 毫秒轮询。`inFlightRef` 防止重叠，`mountedRef` 与 `activeRef` 防止卸载或失活后更新。

- 模块级快照缓存：`reposSnapshotCache` 与 `reposSnapshotAt` 在页签切换间保留上次数据，初始 `data` 直接取自缓存，避免切回总览时先闪空态。
- 内容去重：每次响应与 `lastRawRef` 做 `JSON.stringify` 比较，未变化不调用 `setData`，但仍刷新 `reposSnapshotAt`。
- 过期跟进：响应中 `stale === true` 且没有 `refreshError` 时，`tickPull` 会在 800ms 后补拉一次，直到数据不再过期或组件失活。
- 错误与重试：`refreshError` 显示为“最新仓库状态刷新失败，当前显示上次结果”横幅；首次加载失败（无缓存数据）显示 `overviewLoadError` 与 `retryLabel` 重试按钮，点击后递增 `reloadTick` 重新拉取。
- 加载态：尚无数据且无错误时显示 `loadingLabel` 与 `Skeleton`（`rows: [44, 76, 96, 96]`）。

### 9.2 统计与排序

统计条回答五个问题：

| 统计格 | 含义 |
| --- | --- |
| 待确认 | `needsConfirm` 且未排除的仓库数 |
| 有变更 | `state === 'stale'` 的仓库数 |
| 编译中 | 最后一个任务尚未进入终态的仓库数 |
| 干净 | `state === 'clean'` 的仓库数 |
| 仓库 | 总仓库数 |

已排除仓库不参与统计。排序使用 `rankOf`：待确认优先，其次有变更，再是未编译与编译中，干净沉底，出错靠后，排除项最后。

### 9.3 调度器展示

调度区块显示：

- 自动更新开/关与扫描间隔。
- 正在扫描状态。
- 上次扫描时间与错误。
- 下次扫描的估算时间与剩余时长。
- 上次扫描的扫描数、提交数、跳过数、待确认数。

### 9.4 用户动作

```mermaid
sequenceDiagram
  participant U as 用户
  participant R as ReposTab
  participant F as form
  participant C as POST /api/codewiki/control
  participant G as GET /api/codewiki/repos
  U->>R: 点击排除或取消排除
  R->>F: mutate excludePaths
  R->>C: action refresh
  R->>G: 立即重拉总览
  U->>R: 点击确认首次编译
  R->>C: action confirm 与 cwd
  U->>R: 点击更新有变更仓库
  R->>C: action compile 与 cwd
```

`toggleExclude` 会读取当前配置快照，按换行、分号、中文逗号或英文逗号拆分 `excludePaths`，用规范化路径比较后增删条目。保存成功后调用 `action: 'refresh'`，让服务端总览缓存失效并立即重拉。

首次编译确认只在后端判定仓库“从未编译且没有 wiki”时出现；手动编译按钮本身就是用户主动动作，因此确认后走普通编译路径，不会再次要求确认。

## 10. 词典与样式

### 10.1 词典

`zh()` 与 `en()` 返回同名键的完整文案表，覆盖设置、阶段、状态、空状态、用量、调度、日志、按钮提示等。源码注释明确要求词典值必须是字符串；若值为函数，`t()` 会回退返回键名。

动态文案通过拼接键生成，例如：

- `stage${Stage}`：`stageQueued`、`stagePrepare`、`stageArticles` 等。
- `step${Step}`：`stepPrepare`、`stepArticles` 等。
- `state${State}`：`stateClean`、`stateStale`、`stateMissing` 等。
- `kind${Kind}`：`kindFull`、`kindStale`、`kindResume`。

因此新增阶段或状态时，必须同步补齐两套词典中的对应键。

### 10.2 样式策略

注入的样式以 `data-dscw-*` 属性为作用域，重点包括：

- 设置卡片三列自适应，1020px 退为两列，660px 退为一列。
- 自动保存条 `position: sticky`，状态点使用 pulse 动画；`prefers-reduced-motion` 下关闭动画。
- 骨架屏使用 shimmer 渐变；空状态提供标题与解释。
- 任务卡左侧使用状态色轨，进行中只加淡品牌色背景。
- 分段带用固定色相表达阶段身份，填充宽度表达完成度；失败段覆盖为错误色。
- 折叠指示器统一用 `::before` 绘制三角，展开时旋转 90 度。
- 会话、阶段与请求层级使用缩进、竖线和点线区分，避免多层卡片堆叠。
- 样式表只注入一次，避免 HMR 或重复加载造成堆积。

## 11. 健壮性设计

| 场景 | 处理方式 |
| --- | --- |
| 服务卡顿 | 任务与仓库轮询使用 `inFlight` / `inFlightRef` 防重叠；`apiGet` 带 15 秒 `AbortSignal.timeout` 超时 |
| 页签切换 | 任务轮询仅在「任务」页签、仓库轮询仅在「总览」页签激活时运行；总览组件常驻挂载并保留快照 |
| 总览刷新失败 | 保留上次快照并显示刷新失败横幅；首次加载失败显示错误与重试按钮 |
| 组件卸载 | `alive` 与 `mountedRef` 阻止迟到响应更新状态 |
| JSON 解析失败 | `apiGet` / `apiPost` 回退空对象并抛出 HTTP 或 `error` |
| 渲染异常 | `CodewikiPanel` 捕获并显示 `Panel error`；`ReposTab` 显示 `Repos error` |
| 配置只读 | 禁止提交并显示 `readonlyHint` |
| 保存冲突 | `form.mutate` 未接受时进入 `error` 状态并允许重试 |
| 模型目录不可用 | 设置项退化为手填 provider/model，不阻断保存 |
| 旧任务阶段名 | `LEGACY_STAGE` 将 `plan`、`crosscut`、`review` 映射回当前阶段 |
| 老任务无耗时 | 终态退回纯色进度条，不画空白分段带 |
| 自定义档位丢失 | 目录外当前值保留为额外 `option` |
| 重复样式加载 | 根据 `style[data-plugin]` 去重 |

## 12. 相关文档

- [index.js.md](index-js.md)：宿主半侧、任务服务、Web 端点、`jobSummary`、工具注册与自动调度。
- [cordis.patch.yml.md](cordis-patch-yml.md)：bundle patch、安装方式、`id: codewiki` 约定与配置示例。
- [root_6.md](root-6.md)：`package.json` 元信息、`exports`、平台声明与包文件清单。
- [root.md](root.md)：引擎客户端与编译计划相关实现。
- [root_2.md](root-2.md)：引擎结果契约与校验。
- [root_3.md](root-3.md)：校对相关实现。
- [root_4.md](root-4.md)：FSoft Python 运行时与 `stage_map.py` 阶段权重。
- [root_5.md](root-5.md)：质量门、TechDocs、日志与搜索索引等宿主能力。
