# dsh-codewiki 适配说明（0.3.0-rc.1）

> 状态：已实施（2026-12-13，分支 `feat/adapt-0.3.0`）。初稿基于 0.3.0 源码静态比对写成；
> 下面「与初稿的差异」逐条标出实测结论，末节列出本机未能覆盖的验证项。
> 核对基准：`E:\software\deepseek-harness`（`@deepseek-ai/dsh-root 0.3.0-rc.1`，HEAD `4a2fe02`
> "Merge origin/master (dsh-v0.3.0-rc.1)"），运行其已构建产物（`apps/cli/lib/bin.js` + `apps/web/dist`）。

## 结论

0.3.0 上插件可用，**只有一处真破坏**：六个 `/api/codewiki/*` 路由被新的默认鉴权策略挡住（401）。
初稿判断的「工具定义已合规、客户端服务与槽位保留、ctx 服务仍在」全部实测成立。

## 与初稿的差异

| 初稿判断 | 实测结果 |
| --- | --- |
| 工具定义已带 `output.schema + render`，满足 0.3.0 校验 | 成立。0.3.0 的 `assertToolDefinition` 是内部函数、不对插件导出，因此按其判据逐条核对（`output.render` 为函数、`execute` 为 async、`timeoutMs` 正数、非保留名）并用它导出的 `assertSupportedJsonSchema` 校验四个输出 schema，全部通过（初稿漏提 schema 现在必须落在受支持的 JSON Schema 子集内——插件原本就在子集内，无需改） |
| `ctx.agents` 若调 `agentLoop` 需改 | 成立且无需改：插件只用 `ctx.inject(['agents'])` + `agents.list()`，`list()`/`get()` 在 0.3.0 的 `AgentRegistry` 里保留（`packages/core/agent/src/index.ts:648,656`） |
| `ctx.llm` 只调稳定面则无需改 | 成立：`listProviders`/`listModels`/`resolveModelInfo`/`stream` 均在，`GenerateOptions` 字段未变；0.3.0 进程内实测 `/api/codewiki/models` 返回真实 provider 列表 |
| 客户端 `configForms`/`plugins.item`/`locale` 均保留 | 成立：`ConfigForms`(`ui-settings/src/client/config-form.ts:236`)、`plugins.item`(`ui-plugin-manager/src/client/config-ledger.ts:52`)、`locale` 的 `bind`/`register` 均在，官方插件用的注册形状与插件一致 |
| 建议把 `@deepseek-ai/dsh-client-ui-*` 根导入改为 `/client` | **不需要**：0.3.0 的模块系统把 `<包>/client` 与裸包名归一（`packages/client/modules/src/client/manifest.ts` 的 `stripClientSuffix`），两种写法解析到同一模块表条目；实测根导入正常 |
| （初稿未提）路由鉴权 | **新增真破坏**：`WebRoute.auth` 省略即按 `'required'` 处理（`packages/host/webserver/src/index.ts` 的 `authPolicy`: `auth ?? 'required'`），请求先过 `webserver/authorize` 找 Peer，面板的裸 `fetch` 拿不到 → 六个端点全 401。已修 |

## 已改

`index.js`：六个 `ws.register` 显式声明 `auth: 'anonymous'`，并加一段注释说明原因与旧宿主的兼容性。
访问边界不变——带非回环 `Host` 头的请求仍是 `403`（实测），0.3.0 的 `connection` 还会先做 Host/Origin 栅栏。

## 实测证据（0.3.0-rc.1 真机）

用 `--profile cw030 --from-default-profile web` 起独立 profile，`dsh plugin add` 装入本插件后启动：

- 修复前：`GET /api/codewiki/jobs` 恒为 `401 unauthorized`（带不带 URL 上的 web token 都一样），
  同一进程的 `/api/codewiki/models`（走宿主 llm 服务）同样 401，说明拦在路由层而不是业务层。
- 修复后六个端点逐个实测：`jobs` `200`（真实任务列表）、`repos` `200`（0.69 s）、`logs?jobId=…` `200`、
  `models` `200`（同时证明 `ctx.llm` 注入正常）、`model-efforts?provider=…` `200`、
  `POST /control {"action":"refresh"}` `200 {"ok":true}`。
- 边界对照：同一请求带非回环 `Host` 头（`Host: example.com`）→ `403`，证明 `anonymous` 只放行路由层，
  回环判定仍在 handler 里生效。
- 无头 Chrome 打开 0.3.0 页面：侧栏出现 CodeWiki 条目，面板渲染「编译任务」总览（0 待确认 /
  0 有变更 / 0 编译中 / 5 干净 / 5 仓库）、自动更新调度与五个仓库卡片，控制台零错误。
- 工具定义校验：用它导出的 `assertSupportedJsonSchema` 逐个校验输出 schema，并按 `assertToolDefinition`
  的判据逐条核对 `cw`/`codewiki_generate`/`codewiki_update`/`codewiki_progress`，四条全通过；
  0.3.0 启动日志里没有插件的「工具注册失败」记录。

## 未覆盖

- **`plugins.item` 设置卡片**：本机 0.3.0 客户端是本地构建（`0.3.0-rc.1-4a2fe02-dirty`），
  `@deepseek-ai/dsh-client-ui-plugin-manager` 激活失败——
  `require("@deepseek-ai/dsh-plugin-manager/grammar") missed the module table`——插件管理页整页起不来，
  没有可见入口可测。属于该构建产物的外部依赖漂移，与本插件无关（插件自己的客户端条目在 boot graph 里、
  侧栏面板正常）。卡片注册参数与 0.3.0 官方插件页传入的 `{ view: 'summary' | 'page', form }` 一致。
- **0.2.2 端到端回归**：桌面 0.2.2 宿主的 CLI 在 Electron 外缺原生插件（`require_builtin.node`）无法独立起服务，
  而当前会话宿主不能重启。0.2.2 侧结论来自源码：它的 `WebRoute` 只有 `kind`/`path`/`handler`，
  `register()` 只按 kind/path 入表，没有「路由鉴权策略」这个概念，所以多一个 `auth` 键无副作用。
- **真实编译任务**：在 0.3.0 上跑一次全量 `codewiki_generate` 需要消耗模型额度与数分钟，未在本次适配中执行；
  工具执行通道已由注册校验与端点实测间接覆盖。
