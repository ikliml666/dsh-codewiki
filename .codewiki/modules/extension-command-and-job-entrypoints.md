---
title: 扩展命令与作业入口（Extension_command_and_job_entrypoints）
type: module
source_files:
  - index.js
tags: []
generated_by: fsoft-native
fsoft_page: Extension_command_and_job_entrypoints.md
---
# 扩展命令与作业入口（Extension_command_and_job_entrypoints）

本页描述 `dsh-codewiki` 插件的宿主侧入口 `index.js`（`package.json` 的 `main`，以 cordis 插件 id `codewiki` 装载，见 [构建、补丁与清单配置](build-patch-manifest-and-environment-configuration.md)）。它把 Rust CLI `cw` 与上游 FSoft Python 原生引擎接入 DeepSeek Harness：面向会话模型暴露四个工具（`cw`、`codewiki_generate`、`codewiki_update`、`codewiki_progress`），面向本机侧边栏面板暴露回环 HTTP 端点，并在宿主内驱动常驻任务机、自动更新调度器、搜索工具与系统提示注入。

编译裁决本身不在本模块：`index.js` 只负责「起进程 / 收进度 / 按结果判终态」，真正的环境→图→聚类→文章→校验→索引→基线→提交裁决链在 `lib/engine/native-run.js`。相关实现见 [引擎编排与执行](engine-orchestration-and-execution.md) 与 [原生编排](engine-execution-client-and-process-lifecycle-native-orchestration.md)。

---

## 1. 架构总览

```mermaid
flowchart TD
  Host["DeepSeek Harness / cordis 宿主"] --> Apply["apply(ctx, config)"]
  Apply --> Cfg["Config / liveConfig / retiredConfigKeys"]
  Apply --> Inject["ctx.inject: llm, workspaceRegistry, tools, webServer, agents, workingDirectory, userQuestions, configEditor"]
  Apply --> Tools["工具注册: cw, codewiki_generate, codewiki_update, codewiki_progress"]
  Apply --> Svc["createJobService(config) 常驻任务机"]
  Apply --> Scan["autoScan 自动更新调度器"]
  Apply --> Web["installWebServer 回环面板后端"]
  Apply --> Search["installSearchTools 搜索与读取"]
  Apply --> Remind["installUpdateReminder 系统提示注入"]
  Apply --> Helpers["createDialogHelpers 提问卡片与排除清单写入"]

  Tools --> Svc
  Scan --> Tools
  Helpers --> Tools
  Svc --> Native["runNativeJob(lib/engine/native-run.js)"]
  Native --> Bridge["startLlmBridge / nativeEnginePlan"]
  Native --> ApplyPlan["applyNativeOutput / autoCommitWiki"]
  Svc --> Store["JOBS_FILE, REPOS_FILE, NDJSON 日志"]
  Web --> Svc
  Web --> Cw["cw 子进程: status, path, init, index, meta"]
  Tools --> Cw
  Search --> Idx["WorkspaceIndex / createContextSignals / workspaceOf"]
  Remind --> Remote["hasCompiledWiki / commitHintText"]
```

### 插件入口与配置边界

| 入口/函数 | 职责 |
| --- | --- |
| `name = 'dsh-codewiki'` / `Config` | schemastery 声明全部 `volatile()` 配置项；覆盖条目来自 `cordis.patch.yml` 的同 id `codewiki` 段 |
| `val(x)` | 兼容 schemastery 响应式对象（`x.get()`）与普通对象，供 `liveConfig` 与提示注入实时求值 |
| `retiredConfigKeys(raw)` / `warnRetiredConfigKeys` | 启动时比对 `raw` 与 `Config.dict` 键集，对升级后删除/改名的死键发出警告，避免「设置静默回落到默认」 |
| `liveConfig(config)` | 将配置投影为内部运行参数：模型、思考档位、并发上限 `parallelLimit`、原生引擎开关、增量阈值等 |
| `updateOptionsOf(cfg)` | 校验 `updateRung`（`0/1/2/3/3b`）与 `tau_nb/tau_grow/tau_full/tau_tree`，仅在提交入口执行一次；空值透传为上游默认 |
| `rateLimitRetryWaitMs(rateLimitRetryAfterMs, rateLimitMessage)` | 429 冷却计算：优先桥透出的 `retryAfterMs`，其次解析「最早可于 `<ISO>` 再试」，兜底 60s、上限 30 分钟 |
| `decideRateLimitRelay({...})` | 纯函数判定 429 接力：`none`（非 429 / 已取消 / 渠道级拒绝）、`relay`（立即重提）、`wait`（冷却后重提） |
| `nativeChannelFor(cfg, {kind, scope})` | 仅当 `nativeEngine === true` 且 `scope ∈ {full, stale, auto}` 时返回 `{python, entry, timeoutMs, scope}`，否则 `null` |
| `resolveNativePython(cfg)` | 解释器解析顺序：`nativeEnginePython` → `DSH_CODEWIKI_PYTHON` → `python`（不做启发式查找） |
| `nativeEnginePlan(channel, {bridge, model, clusterModel})` | 构造引擎子进程环境：`PYTHONIOENCODING=utf-8`、`PYTHONUTF8=1`、`CODEWIKI_NO_KEYRING=1`，以及 `CODEWIKI_BASE_URL` / `CODEWIKI_API_KEY`（随机占位 key）/ `CODEWIKI_MAIN_MODEL` / `CODEWIKI_CLUSTER_MODEL` |

`WIKI_PATHS = ['.codewiki', 'CodeWiki.md']` 是自动提交、忽略检测与待提交提醒共用的唯一 pathspec 定义，绝不扩展为 `-A`。相关底层辅助见 [共享平台与 Wiki 领域基础](shared-platform-and-wiki-domain-foundation.md) 与 [Wiki 文章、变更集与作业状态助手](wiki-article-change-set-and-job-state-helpers.md)。

---

## 2. `cw` CLI 薄封装

`cwToolDefinition(cfg)` 暴露 `cw` 工具，仅允许 `CW_SUBCOMMANDS = ['init', 'status', 'index', 'meta', 'path', 'projects', 'setup', 'uninstall']`。

- `normalizeCwd(input)`：仅 Windows 平台把 MSYS 盘符 `/e/...` 归一化为 `E:/...`，POSIX 原样保留。
- `resolveBinary(cfg)`：`binaryPath` 优先，其次 `where cw` / `which cw` 探测 PATH，找不到回退插件自带 `bin/cw(.exe)`；PATH 优先是为了避免捆绑二进制落后于源码造成行为分叉。
- `runCw(binary, cwd, args, timeoutMs = 120000, signal)`：异步 `spawn`，统一处理超时 `SIGKILL` 与 `AbortSignal`（内部监听函数 `onAbort`），返回 `{exitCode, stdout, stderr, timedOut}`；`error` 事件也 resolve 而非 reject，调用方按 `exitCode`/`timedOut` 判断。
- `normalizeArticlePath(p)`：把 `\` 归一化为 `/`（纵深防御，兼容旧二进制）。
- `parseStatus(stdout)`：解析 `cw status` 的三态输出并追加 `wikiChanges`：
  - `missing`（`No wiki found`）、`uncompiled`（`Wiki has not been compiled yet.`）、`clean`（`Wiki is up to date.`）；
  - 其余按 `/^\s+[M!]\s+(.+)$/gm` 提取 `M <file>` 为 changed、`! <article>` 为 stale；
  - 过滤 `.codewiki/` 产物变更（基线写在产物提交之前，故 `git diff` 恒含整批产物），仅剩产物变更时报告 `clean`。
- `countWikiArticles(wikiPath)`：递归统计对外可见正式 `.md`，跳过 `_` 开头目录（如 `_index.md`、`_native-state/`）。
- `readJsonFile(p)`：安全 JSON 读取工具，解析失败返回 `null`，供容错路径使用。
- `mapLimit(items, limit, fn)` 内部以 `worker` 协程抢占 `next` 下标实现有界并发，供面板仓库总览复用；`runCw` 内部 `onAbort` 监听 `signal` 并在 `close` / `error` 时解绑，避免监听泄漏。

输出经 `render` 折叠为一段文本，头部形如 `cw <command>（exit <code>）`。

---

## 3. 提交入口：判态、确认与范围决议

```mermaid
flowchart TD
  Start["codewiki_generate / codewiki_update"] --> Enabled["enabled 与 svc 校验"]
  Enabled --> Excl{"命中 excludePaths?"}
  Excl -->|是| Unexcl{"unexclude=true?"}
  Unexcl -->|否| Excluded["返回 state=excluded 中性终态"]
  Unexcl -->|是| Card1["askUser(unexcludeQuestion)"]
  Card1 -->|取消排除并编译| Remove["editExcludePaths 移除命中项"]
  Card1 -->|仅取消排除 或 保持排除| Done1["返回 unexcluded / excluded"]
  Remove --> Worktree
  Excl -->|否| Worktree{"detectLinkedWorktree?"}
  Worktree -->|是| WtErr["抛错或 auto 路径返回 state=worktree"]
  Worktree -->|否| Src{"hasCompilableSources?"}
  Src -->|否| SrcErr["抛错或 auto 路径返回 state=no-source"]
  Src -->|是| Status["runCw status + parseStatus + wikiPathFor"]
  Status --> Active{"svc.findActive(cwd)?"}
  Active -->|是| Reuse["返回已有活动任务"]
  Active -->|否| First{"missing/uncompiled 且未确认?"}
  First -->|是| Card2["askUser(firstCompileQuestion)"]
  Card2 -->|确认| Full["effectiveScope=full"]
  Card2 -->|不编译| AddExcl["editExcludePaths 加入排除清单"]
  Card2 -->|不可用/跳过| Abort["不提交，提示面板确认"]
  First -->|否| Native{"nativeChannelFor 且非 full?"}
  Full --> SubmitFull["svc.submit(kind=full)"]
  Native -->|是| Idle{"idleNativeReason?"}
  Idle -->|无变化| Skip["跳过本轮"]
  Idle -->|有变化| SubmitNative["svc.submit(kind=stale)"]
  Native -->|否| Clean{"clean 且非 full?"}
  Clean -->|是| UpToDate["报告 Wiki is up to date"]
  Clean -->|否| SubmitFull
```

### 三个工具入口

| 工具 | 定义函数 | 语义 |
| --- | --- | --- |
| `codewiki_generate` | `generateToolDefinition(cfg, svc, helpers)` | 参数 `cwd`、`scope ∈ {auto, full, stale}`、`language`、`unexclude`（内部直调另接受 `auto`、`confirmed`）；提交制，调用即返回 |
| `codewiki_update` | `updateToolDefinition(cfg, generateDef)` | 固定 `scope='auto'` 的快捷入口，复用 `generateDef.execute`，改写输出错误文案与「本步收尾、不要轮询」提示 |
| `codewiki_progress` | `progressToolDefinition(cfg, svc)` | 只读查询，按 `jobId` 或 `cwd` 过滤；`progressView(job)` 依 `taskList` 计算完成百分比，输出与面板同源的 `jobSummary` |

`renderExcludeOutcome(value)` 对排除/取消排除终态给出中性展示，`render` 仅在用户本次实际表态时附带 notes。

### 提交前闸门详解

1. **排除清单**：`splitExcludeList` / `excludedItem` / `isExcluded` / `matchingExcludeItems` / `addExcludeItem` / `removeExcludeItems` 统一使用路径归一化覆盖判定（Windows 大小写不敏感），`excludeItemCovers` 同时命中精确项与父目录项。`editExcludePaths` 经宿主 `configEditor` 热生效持久化。
2. **首次编译确认**：`firstCompileQuestion(cwd)` 与 `unexcludeQuestion(cwd, hits)` 走 `ctx.userQuestions` 原生卡片。放行仅认用户卡片选择或面板 `confirmed`（schema 不暴露，模型无法伪造）；`scope=full` 不绕过首次确认。
3. **linked worktree 检测**：`detectLinkedWorktree(cwd)` 通过 `git rev-parse --git-dir --git-common-dir` 比较 resolve 后路径（submodule 两者相同不误判）；`isWorktreeCwd` 带 60s 缓存并提供 `cachedOnly` 选项以免阻塞 2s 轮询 HTTP 热路径。
4. **空壳目录检测**：`scanRepoFiles` 按 `SCAN_SKIP_DIRS`、`SCAN_SKIP_EXT`、`SCAN_MAX_FILE_BYTES = 256KB`、`SCAN_MAX_FILES = 2000` 扫描；`hasCompilableSources` 对「有源码」缓存 10 分钟、对「无源码」仅缓存 1 分钟（`DSH_CODEWIKI_SOURCE_PROBE_EMPTY_TTL_MS`），`clearSourceProbeCache` 在手动路径先清缓存；异步版 `isDeadCompileTargetAsync` 用 `scanRepoFilesAsync` + `execFileAsync` 供面板总览并发调用。
5. **幂等与范围修正**：`svc.findActive(cwd)` 命中即复用（并借 `reassignSession` 记账会话）；`scope=stale` 遇 `missing/uncompiled` 自动升全量；`nativeChannelFor` 接管 `stale/auto` 后由 `idleNativeReason` 检查 `readCompiledBaseline`、`collectChangeSet`、`readState`、`STATE_REQUIRED_DOCS` 与 `mergeUnconsumed`，判无变化则跳过任务。
6. **原生通道语义**：清理 `clean` 短路也不能跳过——`cw status` 只看 committed，看不到工作区未提交改动与受管状态缺失，必须交给 `runNativeJob` 决议 `update / full / no_change`。相关变更集与受管状态实现见 [Wiki 文章、变更集与作业状态助手之作业状态](wiki-article-change-set-and-job-state-helpers-job-state.md)。

---

## 4. 常驻任务机 `createJobService(config)`

### 持久化与多实例一致性

| 项目 | 说明 |
| --- | --- |
| `JOBS_FILE` | `DSH_CODEWIKI_JOBS_FILE` 或 `os.tmpdir()/dsh-codewiki-jobs.json`，`MAX_JOBS_KEPT = 30`；由 `createJobsStore` 原子写 + 跨进程 tick 锁管理，详见 [作业状态助手](wiki-article-change-set-and-job-state-helpers-job-state.md) |
| `reposFileFor(jobsFile, explicit)` | 已知仓库清单路径：`DSH_CODEWIKI_REPOS_FILE` 最优先，否则把 `JOBS_FILE` 基名中的 `-jobs` 替换为 `-repos`；跟随文件名而非仅跟随目录，防止测试隔离污染真实宿主清单 |
| `loadJobs` / `saveJobs` | 使用 `loadForIdempotency` 的 fail-closed 语义：损坏现场直接抛错拒绝把坏文件当空任务，避免重复编译 |
| `loadKnownRepos` / `rememberRepo` / `forgetRepo` | 独立于 job 历史的持久化工作区登记；反登记只改插件自己的清单，不碰用户目录 |
| `instanceId` / `heartbeat` / `lastSeenAt` | 每实例唯一标识与心跳；`syncCancelFlags` 每轮拾取其它实例的取消请求；`planForeignJob` + `adoptOrphan` 处理孤儿接管（`ORPHAN_TAKEOVER_MS`，默认 5 分钟），`FOREIGN_ACTION.VOID` 作废已消失实例的排队项 |
| `mergeFromDisk` / `flush` / `dirtyIds` | 基于 `mergeJobLists` 合并磁盘与内存，终态不复活、取消标记不可逆；只有状态变更过才整写 `JOBS_FILE`，避免空闲旧实例覆盖新实例现场；幽灵任务按磁盘缺席回收 |
| `store.acquireTickLock` / `releaseTickLock` | 60s 陈旧锁接管，释放时校验 token 归属；`tick()` 串行化并在 `finally` 释放，`tickBody()` 异常只记日志不冒泡为 unhandledRejection |

启动清理：移除 `os.tmpdir()` 下的终态沙箱残留、worktree 与空壳目录的历史任务，并同步清理 `REPOS_FILE`。

### 作业状态与原生执行

`submit({kind, cwd, wikiPath, scope, language, prebuiltTasks, auto, sessionId, changeSet, relayOf, relayCount})` 先过排除清单、worktree、空壳与幂等闸门，落一条 `submitting` 占位并校验唯一模型通道（`batchProvider`/`batchModel`/`llmRef.stream`、思考档位 `effortError`、备选模型成对且不同于主模型、`updateOptionsOf`），随后按 `parallelLimit` 决定 `articles` 或 `queued`，立即 `flush()` 并 `void tick()`。

```mermaid
sequenceDiagram
  participant Model as 会话工具 codewiki_generate
  participant Svc as createJobService
  participant Store as JOBS_FILE / jobsStore
  participant Native as runNativeJob
  participant Bridge as llm-bridge + FSoft 引擎
  participant Apply as applyNativeOutput / autoCommitWiki

  Model->>Svc: submit(full/stale, cwd, scope)
  Svc->>Store: findActiveJob / 保存 submitting 占位
  Svc->>Store: 校验模型通道后写 articles 或 queued
  Svc->>Native: tickNative -> startNativeRun
  Native->>Bridge: doctor -> 增量决议 -> startLlmBridge -> runEngine
  Bridge-->>Native: onProgress / onLog / EngineResult
  Native->>Apply: 质量门 -> 校对 -> 受管状态 -> 落地与自动提交
  Apply-->>Native: gate / apply / commit 事实
  Native-->>Svc: nativeResults.set(job.id, res)
  Svc->>Svc: tickNative 收割 -> finishJob / saveRecord / afterRateLimitOutcome
  Svc->>Store: flush 写入 done/partial/failed/cancelled
```

- **项目闸门**：`serialProjects`（默认 true → `parallelLimit = 1`）或 `parallelProjects`（1–4，默认 2）限制同时推进的仓库数；`occupancyHeld` 防止停更超过接管阈值的外部 owner 持续占位；`activeIds` 决定哪些 `queued` 任务本轮唤醒。
- **原生通道启动**：`startNativeRun(job, channel)` 在仓库外临时目录创建 `docsDir`（避免 `.codewiki/` 提前出现触发落地器 `wiki-missing`）与可选 `techdocsDir`，注入 `deps.llm`、`deps.chat`（语义校对）、`deps.engineFor`（`nativeEnginePlan`）、`deps.applyDeps`（复用 `runCw` 与 `autoCommitWiki`，且**故意不传 `ac.signal`**，保证落地事务不可中断），设置 `rawTreeRoot = nativeRawTreeDir()`、`language`、`requestLimit`、`emptyStreakLimit` 与 `resume`。
- **进度映射**：`NATIVE_STAGE_TO_PANEL` 将引擎九段（`env/graph/cluster/articles/proofread/validate/index/baseline/commit`）映射到面板阶段（`prepare/articles/validate/index/commit`），细分阶段另存 `job.nativeStage` 与 `job.nativeStageTimings`；`recordNativeLog` 同时保留内存最近 40 条（经 `nativeLogBrief` 裁剪）与仓库外 NDJSON（`appendLog`），并从 `bridge` 事件采样 `tpsSamples`。
- **收割**：`tickNative` 消费 `nativeResults`，映射 `usage`、`blockers`、`autoCommit`、`baselineEligible`/`baselineAdvanced`、`job.articles`（以质量门 `gate.articles` 的 `action === 'write'` 为准）、裁剪后的 `nativeResultBrief`，调用 `saveRecord(job, judged, {outDir: nativeRecordDir()})` 把更新记录写到仓库外以免污染工作区，最后 `finishJob` 与 `flush`。`res.error` 搬运到 `job.error` 保证失败原因可见。
- **终态语义**：`done`（完整成功）、`partial`（部分完成且不得推进基线）、`failed`、`cancelled`（`cancel` / `fail` / `finishJob` 分别落账，`cancel` 到达时若引擎结果已落地或执行器已结束则按真实结果收尾）。
- **429 接力**：`afterRateLimitOutcome` 依据 `decideRateLimitRelay` 立即 `launchRelayJob` 或将带 `at` 的参数放入 `rateLimitRelay.pending`，由 `kickDeferredRelays` 在 tick 中重提；渠道级拒绝 `rateLimitChannelRejection` 停止接力并给出更换模型提示。
- **`jobSummary(job, {panel})`**：面板与 `codewiki_progress` 共用的投影结构，包含 `outcome`、`blockers`（panel 截断至 3 条）、`canAdvanceBaseline`、`baselineEligible`、`baselineAdvanced`、`deliveryComplete`、`updateRecord`、`autoCommit`、`channel`、`nativeStage`、`nativePercent`、`nativeLogs`、`tps`/`avgTtftMs` 等；终态任务的 panel 模式不展开 `taskList`。`autoCommitState(job)` 将 `autoCommit` 折叠为 `committed / no-changes / pending`。

### 取消行为

`cancel(jobId)` 设置 `cancelRequested`；排队且无执行器的任务立即落 `cancelled`，运行中的原生任务由 `nativeAborters` 的 `AbortController` 终止引擎进程树。若取消到达时已结果落地或已进入落地阶段，终态按真实结果裁决，绝不把已提交、已推进基线的编译改写成「产物未落地」。

---

## 5. 本机面板后端 `installWebServer(ctx, service, extra)`

所有端点在 `ctx.inject(['webServer'])` 中注册，显式 `auth: 'anonymous'`，由 `guard` 实施 `isLoopbackRequest` 校验（仅 `127.0.0.1`、`::1`、`::ffff:127.0.0.1`，其余 403）。`workspaceFilterPaths(registry, config)` 在 `workspaceOnly` 开启时读取 `workspaceRegistry.list()` 与 `environments.mainDirectory()`，提供工作区路径过滤；注册表异常时降级不过滤，有工作区但全部无法解析主目录时返回 `[]` 暂停自动编译。

| 端点 | 处理 |
| --- | --- |
| `GET /api/codewiki/jobs` | `service.list({panel: true})` → 工作区过滤（终态过滤、非终态保留）+ `isDeadCompileTarget(cwd, {cachedOnly:true})`；为 `queued` 任务补 `queueAhead` / `queueAheadCount` |
| `GET /api/codewiki/repos` | 仓库总览：签名 `computeReposSig`（工作区 + 已知仓库 + 活动任务 + `schedState.excludeVersion`）+ SWR 30s 缓存 + 单飞 `refreshRepos` + 启动 800ms 预热；并发上限 8 的 `mapLimit` 跑 `isDeadCompileTargetAsync` 与 `cw status`（8s），实时合并调度状态与 `pendingConfirm`/`needsConfirm` |
| `GET /api/codewiki/logs?jobId=&limit=` | 返回 `logStats`、`readLogTail`（仓库外 NDJSON，默认 200 条）与任务阶段/通道/日志错误 |
| `GET /api/codewiki/models` | `listModelCatalog(llm)`：宿主 `listProviders` + 各 `listModels`，30s 缓存；单 provider 失败保留条目并附 `error` |
| `GET /api/codewiki/model-efforts?provider=&model=` | `resolveModelEfforts(llm, provider, model)`（优先 `resolveModelInfo`，兜底 `resolveModel`），60s 缓存；`effortError` 用于提交前拦下不受支持的思考档位 |
| `POST /api/codewiki/control` | `readBodyJson`（1MB 上限）分发 `cancel`、`refresh`、`compile`、`confirm`；`confirm` 从 `schedState.pendingConfirm` 摘除并用 `normPathKey` 比对后调用带 `confirmed:true` 的编译入口 |

`pickOverviewJob(jobs)` 决定仓库总览展示哪条任务：活动任务优先，其次按 `updatedAt / finishedAt / createdAt` 取最新，避免「刚拉起来的五个仓库却显示三小时前的失败」。面板 UI 本身见 [Codewiki UI 面板](codewiki-ui-panel.md)。

---

## 6. 产物自动提交与维护提醒

`autoCommitWiki(cwd, {jobId})` 把「等编译完成 → 提交 `.codewiki/`」从会话模型收回到插件侧。

```mermaid
flowchart TD
  A["autoCommitWiki(cwd, jobId)"] --> B["WIKI_PATHS 过滤磁盘存在项"]
  B -->|空| NoChanges["committed:false, noChanges:true"]
  B --> C["git rev-parse 检查工作树与 HEAD"]
  C --> D{"MERGE_HEAD / CHERRY_PICK_HEAD / rebase-merge / rebase-apply?"}
  D -->|进行中| Reject["拒绝提交，返回 reason"]
  D -->|否| E{"ls-files -u 冲突 / check-ignore / status --porcelain"}
  E --> F{"user.name 与 user.email 已配置?"}
  F -->|否| Reject
  F -->|是| G{"branch --show-current 非空?"}
  G -->|否, detached HEAD| Direct["降级 mode:direct 直接提交"]
  G -->|是| Topic["switch -c codewiki/wiki-<jobId>（冲突追加 -2..-20）"]
  Topic --> Commit["add -- paths, 统计正式文章数, commit --no-verify -m docs(wiki)..."]
  Commit --> SwitchBack["finally: 切回原分支"]
  SwitchBack --> Merge["merge --no-ff --no-verify --no-edit topic"]
  Merge -->|失败| Abort["merge --abort, 保留主题分支"]
  Merge -->|成功| Del["branch -d topic, mode:branch"]
  Direct --> Commit
```

安全边界：只 `git add -- .codewiki CodeWiki.md` 的固定 pathspec；`withQuotepathOff` + `decodeGitPaths` 保证中文页名读回准确（见 [变更集与 Git 路径](wiki-article-change-set-and-job-state-helpers-change-set.md)）；不 amend、不 push、不改历史、不碰用户其它改动；失败一律降级为提醒，不做半个提交。

`commitHintText(cwd, jobs)` 以 60s TTL 缓存比对最近成功编译的 `finishedAt` 与 `WIKI_PATHS` 最后一次 git 提交时间，只在 `autoCommitState(latest) === 'pending'` 时返回「产物待提交」一次性提醒；`reminderText(cwd)` 生成会话收尾时的 CodeWiki 维护指引。二者由 `installUpdateReminder(ctx, config)` 注入两个系统提示 section：`codewiki:compiled-wiki-first`（persona 之后最高优先级，依赖 `hasCompiledWiki`）与 `codewiki:update-reminder`（`TOOL_REPORT` 之后，检查 `CodeWiki.md` 与 `commitHintText`）。

---

## 7. 搜索工具与会话交互助手

`installSearchTools(ctx, config)` 在 `searchEnabled` 开启时按需导入 `./lib/search/tools.js` 的 `createSearchTools` 与 `./lib/search/signals.js` 的 `createContextSignals`，注册 `codewiki_search` / `codewiki_read`：

- `workspaceOf(exec)` 从 `workingDirectory.get(session)` 或 `session.header.cwd` 解析工作区，缺失时抛 `WORKSPACE_UNAVAILABLE`；
- 通过 `WeakSet` 防重复装配、`ctx.on('fs/observed')` 记录 `read` 观察信号以驱动排序个性化、`ctx.on('agent/created')` 新会话补装；
- `ctx.effect` 清理时 `Promise.allSettled` 释放 runtime 与注册项并关闭 `WorkspaceIndex`。

详见 [搜索索引与排序](search-indexing-and-ranking.md) 与 [查询工具](search-indexing-and-ranking-query-tools.md)。

`createDialogHelpers(ctx, schedState)` 提供 `askUser`（`userQuestions.ask`）、`editExcludePaths`（`configEditor.edit` 持久化 `excludePaths` 并返回 `added/removed`）与 `onExcludeChanged`（从 `pendingConfirm` 摘除并递增 `excludeVersion` 使面板缓存失效）。

---

## 8. 插件装配 `apply(ctx, config)` 与自动调度

```mermaid
flowchart LR
  A["apply(ctx, config)"] --> B["warnRetiredConfigKeys"]
  A --> C["inject llm / workspaceRegistry"]
  A --> D["createDialogHelpers"]
  A --> E["createJobService + service.start + ctx.effect(dispose=service.stop)"]
  A --> F["generateToolDefinition / updateToolDefinition / progressToolDefinition"]
  A --> G["ctx.inject tools.register 四个工具"]
  A --> H["installWebServer(compile 带 confirmed:true)"]
  A --> I["installSearchTools"]
  A --> J["installUpdateReminder"]
  K["autoScan 60s 心跳"] --> L["合并 loadKnownRepos 与 service.list cwd"]
  L --> M["过滤工作区 / 排除 / worktree / 空壳"]
  M --> N{"无任务历史 且 cw status 为 missing/uncompiled?"}
  N -->|是| O["登记 pendingConfirm 等用户确认"]
  N -->|否| P["generateDef.execute(scope=auto, auto=true, confirmed=true)"]
  P --> Q["记账 lastScanSubmitted / Busy / Noop / Skipped / Pending"]
```

`autoScan` 默认每 60s（`DSH_CODEWIKI_AUTO_SCAN_MS`）执行一次，受 `autoUpdate` 与 `autoUpdateMin`（最小 5 分钟）约束。首次编译判据取「无编译任务历史 ∩ `cw status` 为 `missing/uncompiled`」，避免自动调度替用户决定是否为仓库建 wiki；判态失败只记 `schedState.lastError` 并跳过本仓。`service.start()` 以 `TICK_MS`（默认 10s，`DSH_CODEWIKI_TICK_MS`）驱动 `tick()`，`stop()` 立即置 `stopped = true` 使飞行中的 tick 与 flush 让路，防止复活已终态任务。

---

## 9. 模块协作与延伸阅读

| 相关模块 | 本模块的依赖点 |
| --- | --- |
| [构建、补丁与清单配置](build-patch-manifest-and-environment-configuration.md) | `package.json` 入口与依赖、`cordis.patch.yml` 的 `codewiki` 配置覆盖与安装方式、`tools/fsoft-engine/setup-env.sh` 引擎环境 |
| [Wiki 文章、变更集与作业状态助手](wiki-article-change-set-and-job-state-helpers.md) | `hasCompiledWiki`、`collectChangeSet`、`decodeGitPaths`、`appendLog`、`createJobsStore` / `mergeJobLists` / `heartbeat`、`isTerminalStage` |
| [引擎编排与执行](engine-orchestration-and-execution.md) | `runNativeJob` 裁决链、`nativeChannelFor` 通道选择、`workspace-snapshot`、`contract` |
| [原生编排](engine-execution-client-and-process-lifecycle-native-orchestration.md) | 引擎子进程执行与 `noop` 默认回调 |
| [引擎 LLM 与 OpenAI 桥](engine-llm-and-openai-bridges.md) | `startLlmBridge` 的占位 key、429 限流证据、空产出熔断与 `setStage` |
| [引擎方案应用与输出选择](engine-plan-application-and-output-selection.md) | `applyNativeOutput` 的预写快照、索引/基线失败回滚与 `autoCommitWiki` 注入 |
| [引擎文档质量与映射](engine-documentation-quality-and-mapping.md) | 质量门、`proofreadPages`、`findMissingModuleDocs`、`captureSite` |
| [搜索索引与排序](search-indexing-and-ranking.md) | `WorkspaceIndex`、`createContextSignals`、`workspaceOf`、`onAbort` |
| [Codewiki UI 面板](codewiki-ui-panel.md) | 消费 `/api/codewiki/jobs`、`/repos`、`/logs`、`/models`、`/model-efforts`、`/control` |
