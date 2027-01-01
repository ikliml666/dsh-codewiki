---
title: 更新守卫与变更检测
type: module
source_files:
  - lib/auto-update-guard.js
  - lib/change-set.js
  - lib/compiled-wiki.js
  - lib/git-paths.js
  - lib/update-record.js
tags: []
generated_by: fsoft-native
fsoft_page: Extension_Host_Interface_and_Job_Control/extension_entry_and_job_control/Update_Guard_and_Change_Detection.md
---
# 更新守卫与变更检测

本模块是 `@ikliml666/dsh-codewiki`（版本 `0.22.1`，见 `package.json`）增量编译链路的「事实层」：负责把一次编译可见的所有源码改动完整采集为规范化的 `ChangeSet`、解开 git 的路径转义并判定 Wiki 产物存在性、把编译结果裁决为可机读的终态与更新记录，并在自动更新反复出现 `partial` 时触发防死循环暂停守卫。

它本身不调度任务、不写文章、不执行 `cw` 命令；这些职责分别属于 [Extension_Entry_and_Job_Orchestration](extension-entry-and-job-orchestration.md) 与 [Documentation_Generation_and_Quality_Pipeline](documentation-generation-and-quality-pipeline.md)。本模块提供的纯函数与轻 IO 助手被两端共同消费，是「变更不能丢、基线不能虚推、死循环必须可跳出」三条不变量的实现基础。

## 1. 模块组成与职责

| 文件 | 核心导出 | 职责 |
| --- | --- | --- |
| `lib\change-set.js` | `collectChangeSet`、`parseNameStatus`、`normChangePath`、`isWikiProduct`、`CHANGE_SET_VERSION` | 把 committed / staged / unstaged / untracked 四路改动收成一个规范化、可序列化的 `ChangeSet`，并显式暴露采集失败与基线缺失 |
| `lib\git-paths.js` | `decodeGitPath`、`decodeGitPaths`、`toPosix`、`withQuotepathOff`、`GIT_QUOTEPATH_OFF` | 抹平 git `core.quotepath` 八进制转义与 Windows 反斜杠两条落差，收口全仓唯一的 POSIX 路径归一实现 |
| `lib\compiled-wiki.js` | `hasCompiledWiki`、`isVisibleWikiPath` | 判定 `.codewiki/` 下是否存在可见编译文章（与搜索对 Wiki 文章的判据共用） |
| `lib\update-record.js` | `isTerminalStage`、`judgeOutcome`、`buildUpdateRecord`、`saveUpdateRecord`、`recordPath`、`describeOutcome`、`TERMINAL`、`UPDATE_RECORD_VERSION`、`UPDATE_RECORD_REL` | 判定终态（`done` / `partial` / `failed` / `cancelled`）、列出全部 blocker、明确能否推进编译基线，并落盘可复盘 JSON |
| `lib\auto-update-guard.js` | `configFingerprintOf`、`evaluateAutoUpdatePause`、`DEFAULT_PARTIAL_PAUSE_STREAK` | 基于连续 `partial` 轮数、编译基线与配置指纹，判定是否暂停仓库的自动增量提交 |

### 1.1 与相邻模块的分工

- 入口、工具注册、自动扫描心跳、作业阶段机见 [Extension_Entry_and_Job_Orchestration](extension-entry-and-job-orchestration.md)；本模块只被其 `autoScan` / `submit` / `saveRecord` 调用。
- 作业文件的多实例合并、`normKey` 幂等键、引擎日志 NDJSON 落盘见 [Job_Persistence_and_Logging](job-persistence-and-logging.md)；守卫消费的是 `service.listRaw()` 产出的精简作业视图，而非完整 job 对象。
- 面板如何展示 `outcome`、`blockers`、`autoPausedRepos` 与 `describeOutcome` 文案见 [ui_codewiki_panel](ui-codewiki-panel.md)。
- 原生引擎侧如何消费 `ChangeSet` 造工作区快照、如何由质量门与落地器裁决 `canAdvanceBaseline`，见 [Manifest,_Locking,_and_Workspace_Snapshots](manifest-locking-and-workspace-snapshots.md)、[Contract_Validation,_Quality_Gate,_and_Proofreading](contract-validation-quality-gate-and-proofreading.md) 与 [Wiki_Plan_Application,_Coverage,_and_Document_State](wiki-plan-application-coverage-and-document-state.md)。

## 2. 架构与依赖关系

```mermaid
flowchart TD
  subgraph Host["宿主入口 index.js"]
    AS["autoScan 60s 心跳"]
    SUB["svc.submit 任务提交"]
    SR["saveRecord 更新记录落盘"]
    BL["readCompiledBaseline 读取 _meta.yaml last_compiled_commit"]
  end

  subgraph ThisModule["本模块：更新守卫与变更检测"]
    CG["lib\\change-set.js collectChangeSet"]
    GP["lib\\git-paths.js decodeGitPath / toPosix"]
    CW["lib\\compiled-wiki.js hasCompiledWiki"]
    UR["lib\\update-record.js judgeOutcome / buildUpdateRecord"]
    AG["lib\\auto-update-guard.js evaluateAutoUpdatePause / configFingerprintOf"]
  end

  subgraph Downstream["下游消费方"]
    WS["workspace-snapshot.js createWorkspaceSnapshot"]
    QG["quality-gate.js gateNativeOutput"]
    AP["apply-plan.js applyNativeOutput"]
    JLOG["Job_Persistence_and_Logging listRaw / appendLog"]
    UI["ui_codewiki_panel 终态与暂停展示"]
  end

  GP -->|路径解码与 POSIX 归一| CG
  CG -->|四路 ChangeSet| AS
  CG -->|四路 ChangeSet| SUB
  CG -->|未提交改动计数| WS
  CG -->|sourceChanges 摘要| UR
  CW -->|有可见 Wiki| AS
  BL -->|curBaseCommit| AG
  JLOG -->|listRaw 精简作业列表| AG
  SUB -->|configFingerprint 写入 job| AG
  AG -->|paused / reason| AS
  UR -->|outcome / blockers / canAdvanceBaseline| SR
  SR -->|update-record.json 摘要| UI
  QG -->|baselineEligible| AP
  AP -->|baselineAdvanced / apply outcome| UR
```

依赖方向严格单向：`git-paths.js` 是纯路径工具，被 `change-set.js` 直接导入（`decodeGitPath`、`decodeGitPaths`）；`change-set.js`、`compiled-wiki.js`、`update-record.js`、`auto-update-guard.js` 之间互不导入，均由 `index.js` 与原生引擎流水线按需组装。`auto-update-guard.js` 与 `update-record.js` 的核心判定均为纯函数，便于离线单测。

## 3. 变更采集：四路合一与失败显式化

### 3.1 背景与设计动机

`cw status` 只执行 `git diff <last_compiled_commit>..HEAD`，因此三类改动对它完全隐形：

1. 已修改代码但尚未提交（工作区修改）；
2. 只 `git add` 到暂存区未提交；
3. 新建但尚未被 git 跟踪的文件。

结果是「改完代码就编译」可能把未消化的变化误判为已消化并前移基线，文章与源码脱节却一路绿灯。`collectChangeSet(cwd, baseCommit, opts)` 的职责只有一件事：把 committed / staged / unstaged / untracked 四路改动收成一个规范化、可序列化的 `ChangeSet`，并把「采不全」的情形明确暴露为 `ok:false` + `state` + `fallback:'full'`，让调用方退回全量编译，绝不假装 clean。

### 3.2 采集流程

```mermaid
flowchart TD
  S0["collectChangeSet(cwd, baseCommit, opts)"] --> S1["git rev-parse HEAD"]
  S1 -->|抛错| S1A["git rev-parse --is-inside-work-tree"]
  S1A -->|非 true| E1["state=no-git, ok=false, fallback=full"]
  S1A -->|true| E2["state=git-error, ok=false, fallback=full"]
  S1 -->|输出为空| E2
  S1 -->|成功得到 headCommit| S2{"baseCommit 是否为空"}
  S2 -->|否| S3["git cat-file -e base^{commit}"]
  S3 -->|失败| E3["state=unreachable-base, ok=false, fallback=full"]
  S3 -->|成功| S4
  S2 -->|是 missingBase| S4["四路采集，committed 置空"]
  S4 --> S4A["committed: git diff --name-status -M base..HEAD"]
  S4 --> S4B["staged: git diff --name-status -M --cached HEAD"]
  S4 --> S4C["unstaged: git diff --name-status -M"]
  S4 --> S4D["untracked: git ls-files --others --exclude-standard"]
  S4A --> P["parseNameStatus + decodeGitPath + normChangePath"]
  S4B --> P
  S4C --> P
  S4D --> P
  P -->|任一命令抛错| E2
  P -->|全部成功| S5["分类去重：allSet / deletedSet / renamed / untracked"]
  S5 --> S6["all 含改名两端；删了又新建同名文件则从 deleted 移除"]
  S6 --> S7["sourceChanges = all 排除 isWikiProduct；ignored = 其余"]
  S7 --> R["ok=true, state=ok 或 missing-base, fallback=full 或 null"]
```

关键实现细节：

- `-M` 打开改名检测，避免改名被拆成「删一个 + 加一个」导致下游 planner 看不出「同一份内容换了位置」；`all` 同时收录改名的 `from` 与 `path`，因为旧路径从「被谁引用」角度同样是变化。
- `deletedSet` 与 `untracked` 求差：同一路径删了又重建时当前存在，不应让 planner 为仍在的文件安排 delete action。
- 每条 `git diff --name-status` 与 `git ls-files` 输出都经过 `decodeGitPath`：git 默认 `core.quotepath=true`，会把非 ASCII 路径写成 `"a/\344\270\255.md"` 这样的八进制字节转义；不还原将导致 `.codewiki/` 下的中文名产物无法被 `isWikiProduct` 匹配，从而被误算成源码变更。
- `normChangePath` 把反斜杠统一为 POSIX 分隔符并 trim，去掉前导 `./`；绝对路径（`/` 或盘符 `^[A-Za-z]:`）以及 `../`、`/../`、`..` 越界路径一律判为不安全直接丢弃。
- `isWikiProduct` 只排除 `.codewiki` 与 `.codewiki/` 前缀，因为该目录每次编译都会被重写；README / CHANGELOG / `CodeWiki.md` 这类被文章 `source_files` 引用的文档仍是合法源码。
- `defaultExecFile` 使用 `execFileSync`，`maxBuffer` 为 16 MiB；`opts.execFile` 依赖注入使离线单测可以传入假执行器。
- `missing-base` 不是采集失败：返回 `ok:true`、`state:'missing-base'`、`fallback:'full'`，但仍照常采集工作区四路改动，供 `createWorkspaceSnapshot` 与质量门使用，避免「首次编译脏工作区既造不出快照、又报 uncommitted-input → partial → 基线永不推进」的死循环。是否走全量由调用方依据 `baseCommit` 决定。
- 采集异常统一降级为 `ok:false`、`fallback:'full'`，`state` 区分 `no-git`（非 git 目录）、`git-error`（git 命令出错）、`unreachable-base`（编译基线被 rebase / GC 掉），`reason` 截断至 200 字符。`index.js::runStaleUpdate` 见到 `!changeSet.ok` 时返回 `{ needFull:true, reason }` 退回全量。

### 3.3 ChangeSet 结构与版本

`CHANGE_SET_VERSION = 1`。成功返回的字段：`version`、`ok`、`state`、`fallback`、`reason`、`baseCommit`、`headCommit`、`committed`、`staged`、`unstaged`、`untracked`、`deleted`、`renamed`、`all`、`sourceChanges`、`ignored`。其中 `committed` / `staged` / `unstaged` / `untracked` / `deleted` / `renamed` 已过滤掉 Wiki 自身产物；`all` 保留全部路径（含 `ignored`）以支撑「未映射变更」判定。

在 `index.js` 中，`svc.submit` 把 `changeSet` 精简存入 job（含 `version/state/baseCommit/headCommit` 与四路列表），`autoScan` / `runStaleUpdate` 则逐字段输出变更摘要 note；原生引擎侧 `createWorkspaceSnapshot` 依据 `staged + unstaged + untracked` 条数判断是否需要为未提交改动造一棵不挂 ref 的临时快照 commit。

## 4. git 路径解码与 Wiki 可见性判据

### 4.1 `lib\git-paths.js` 的两层落差

1. `core.quotepath`（默认 `true`）把非 ASCII 路径写成八进制字节转义 + 双引号包裹的字符串；任何按字面量比较路径的代码（白名单、`startsWith('.codewiki/')`）都会失配。
2. 转义按**字节**进行，所以不能逐字符还原，必须把字节重新拼成 `Buffer` 再按 UTF-8 解码（一个中文字符对应三个 `\NNN`）。

双管齐下：

- `GIT_QUOTEPATH_OFF = ['-c', 'core.quotepath=false']` 与 `withQuotepathOff(args)`：新发起的 git 调用不再转义（幂等，已是关闭状态则不重复加）；
- `decodeGitPath(p)` / `decodeGitPaths(list)`：兜住已被转义的输入（历史记录、外部清单、未带参数的 git 调用），对非双引号包裹串原样返回（幂等）。

解码规则：识别三位八进制 `\NNN`；简单转义 `a/b/t/n/v/f/r/"/\\`；不认识的转义保守保留反斜杠本体，不猜；ASCII 码点直接入字节缓冲，非 ASCII 字符按 UTF-8 字节展开，代理对跳过低半区；最后 `Buffer.from(bytes).toString('utf8')`。解不开时宁可让上层看见陌生字面量，也不吐出半个路径。

`toPosix(p)` 是全仓**唯一**的路径分隔符归一实现（只替换 `\\` 为 `/`，不 trim、不去 `./`、不做 `path.posix.normalize`）：此前同类代码在 apply-plan / manifest / mapping / native-state / output / quality-gate 等六处各抄一份，任一处漏改都会导致「文件名看起来一样却判不等」。「上跳」语义必须由调用方显式判定。

### 4.2 `lib\compiled-wiki.js` 可见文章判据

- `isVisibleWikiPath(relativePath)`：`relativePath === 'CodeWiki.md'` 为真；否则首段为 `.codewiki`、末段以 `.md` 结尾，且 `.codewiki` 之后所有路径段均不以 `_` 开头（`HIDDEN_PREFIX = '_'`）。这与搜索对 Wiki 文章的判据共用。
- `hasCompiledWiki(cwd)`：用显式栈从 `path.join(cwd, '.codewiki')` 迭代遍历，跳过 `_` 开头的条目；`ENOENT` / `ENOTDIR` 视为目录不存在继续，其它读盘错误**向上抛出**，避免把权限或 IO 故障误判成「未编译」。仅有 `.codewiki` 空目录或单独存在 `CodeWiki.md` 均不算有编译 Wiki。
- `index.js::autoScan` 用「没有任务历史 + `hasCompiledWiki` 为假」的交集识别真正需要用户首次确认编译的仓库；只靠任务历史会被 `MAX_JOBS_KEPT` 截断误导，只靠 `cw status` 会把 Wiki 被删但已表过态的仓库重复询问。

## 5. 终态裁决与更新记录

### 5.1 `judgeOutcome` 的六类阻塞与终态语义

`TERMINAL = new Set(['done', 'partial', 'failed', 'cancelled'])`，`isTerminalStage(stage)` 供调用方判断作业是否收尾。

`judgeOutcome({ plan = null, results = [], options = {} })` 按以下顺序累积 `blockers`：

| 类别 `kind` | 来源 | 含义 |
| --- | --- | --- |
| `cancelled` | `options.cancelled` | 任务被取消，直接短路返回，`canAdvanceBaseline:false` |
| `missing-article` | `plan.requiredNames`、`plan.actions` 中 `action==='write'`、无 plan 时的 `options.expectedNames` | 计划内必需文章既无成功也无失败记录；缺页与失败分开记以便不同处置 |
| `article-failed` | `results` 中 `ok !== true` | 逐篇落盘失败，`error` 取 `error ?? stopReason ?? '未知原因'` 并截断至 300 字符 |
| `unmapped-changes` / `missing-sources` | `plan.unmappedSourceChanges` 或 `plan.unmappedChanges` 过滤掉 `.md`；`plan.missingSources` | 源码变更没有任何文章归属、文章缺少 `source_files`。只用源码变更判未归属，非源码文档（README / `CodeWiki.md` / CHANGELOG）无归属是常态 |
| `quality` | `options.qualityIssues` | 质量闸门未通过 |
| `index` | `options.indexOk === false` | 索引重建或入口文件校验未通过 |
| `extra` 或自定义 | `options.extraBlockers` | 调用方补充的硬阻塞（如 git base 不可达导致的 full 退化、执行器整体失败） |

终态判定：

- 所有 blocker、失败与缺页均为空 → `done`；
- `writtenCount === 0` 且存在失败 / 缺页 / 阻塞 → `failed`；
- 其余（写成了一部分但完整性不成立）→ `partial`。

```mermaid
flowchart TD
  J0["judgeOutcome(plan, results, options)"] --> J1{"options.cancelled"}
  J1 -->|是| JC["outcome=cancelled, canAdvanceBaseline=false"]
  J1 -->|否| J2["汇总 okNames / failed，检查计划缺页与 expectedNames"]
  J2 --> J3["检查 unmappedSourceChanges 与 missingSources"]
  J3 --> J4["汇总 qualityIssues / indexOk / extraBlockers"]
  J4 --> J5{"blockers / failed / missing 全空"}
  J5 -->|是| JD["outcome=done, canAdvanceBaseline=true"]
  J5 -->|否| J6{"writtenCount===0 且有失败或缺页或阻塞"}
  J6 -->|是| JF["outcome=failed, canAdvanceBaseline=false"]
  J6 -->|否| JP["outcome=partial, canAdvanceBaseline=false（partial 分支当前不可达）"]
```

**基线推进的刻意严格性**：代码写为 `outcome === 'done' || (outcome === 'partial' && writtenCount > 0 && blockers.length === 0)`。源码注释明确记录：由于 `partial` 必然至少带一条 blocker（六类降级来源都会 push blocker），`partial` 分支当前不可达，因此与旧的 `outcome === 'done'` 行为一致。保留显式形式是为了区分「done-only」与「有成果且无硬缺陷」两种语义：与 [Contract_Validation,_Quality_Gate,_and_Proofreading](contract-validation-quality-gate-and-proofreading.md) 及 [Wiki_Plan_Application,_Coverage,_and_Document_State](wiki-plan-application-coverage-and-document-state.md) 中 0.16.1 为打破全量死循环放宽的口径不同，本函数的 blocker 含「未归属变更」「缺页」等「没消化完」语义，一旦放宽就会把未消化变化记成已消化，使 Wiki 静默落后于代码。

### 5.2 记录组装、落盘与对外文案

`buildUpdateRecord` 把 `ChangeSet + UpdatePlan + 逐篇结果` 收成 `UPDATE_RECORD_VERSION = 1` 的可序列化 JSON：

- `changeSet` 只留 `state/ok/fallback/reason`、各路计数、`sourceChanges` 与 `ignored`；
- `plan` 留 `version/fileLevel/needsFull/fullReason/summary/counts`、变更组件分类、每个 action 的名称/动作/**原因**/来源/影响/newFiles/staleIssues，以及 `unmappedChanges`、`routedTo`、`missingSources`、`warnings`；
- `results` 留 `name/ok/stopReason/error`，`qualityIssues` 截断至 300 字符，`notes` 仅保留最后 20 条；
- 顶层给出 `outcome`、`blockers`、`canAdvanceBaseline`、`writtenCount`、`failedCount`、`wikiPath`、`startedAt`、`finishedAt`。

`recordPath(wikiPath)` 生成 `path.join(wikiPath, ...'temp/update-record.json'.split('/'))`，`saveUpdateRecord` 递归建目录后写 JSON（末尾补换行），失败返回 `{ ok:false, reason }`。

`describeOutcome(outcome, blockers)` 提供面板/工具文案：`done` → 「完成（所有变化已消化）」；`partial` → 「部分完成（N 项未满足：首条 blocker 摘要）」；`cancelled` → 「已取消」；`failed` → 「失败（首条 blocker 或『无可用成果』）」。

集成注意（`index.js::createJobService` 的 `saveRecord`）：job 文件只保存路径与摘要，**不塞整张图**，以免 `%TEMP%/dsh-codewiki-jobs.json` 无限膨胀。原生通道中提交发生在落地器内部，若此刻再写 `job.wikiPath`（即 `.codewiki/temp/update-record.json`），必然晚于提交并留下未跟踪文件；因此走 `{ outDir: nativeRecordDir() }` 例外通道，把记录写到仓库外 `outDir/jobId`，job 里的 `updateRecord.path` 记实际路径，可复盘性不丢且工作区保持干净。

## 6. 自动更新顽固 partial 防死循环守卫

### 6.1 为什么用编译基线而非 git HEAD

`partial` 轮也会 `git commit` wiki 产物，导致 git HEAD 每轮前移；用 HEAD 比对守卫永远不会触发。因此暂停判定只比对编译基线 `baseCommit`（`_meta.yaml` 的 `last_compiled_commit`）与配置指纹。

### 6.2 配置指纹

`configFingerprintOf(c)` 将影响编译能力的四个键序列化为 JSON 数组字符串：

```javascript
JSON.stringify([
  String(c?.batchProvider ?? ''),
  String(c?.batchModel ?? ''),
  String(c?.requestLimit ?? ''),
  String(c?.updateRung ?? ''),
])
```

`svc.submit` 在任务创建时把 `configFingerprint: configFingerprintOf(liveConfig(config))` 写入 job，`service.listRaw()` 把 `{ cwd, stage, createdAt, finishedAt, changeSet, configFingerprint }` 交给守卫。因此用户调整编译模型或请求上限后，下一轮扫描能立即识别配置变化并自动恢复。

### 6.3 判定流程

```mermaid
flowchart TD
  A0["evaluateAutoUpdatePause(cwd, jobs, curBaseCommit, configFp, maxStreak=3)"] --> A1["按 cwd 过滤并按 createdAt 或 finishedAt 升序排序"]
  A1 --> A2["从最新向前数连续 partial；跳过 queued/articles/prepare/running/submitting/空；遇其它终态 break"]
  A2 --> A3{"streak >= maxStreak"}
  A3 -->|否| N0["paused=false, streak, reason=''"]
  A3 -->|是| A4["定位 lastPartial 最新 partial 与 oldestPartial 连续段最早 partial"]
  A4 --> A5{"curBase 与 latestBase 均非空且不相等"}
  A5 -->|是| N1["paused=false：编译基线已变化，自动恢复增量编译"]
  A5 -->|否| A6["扫描 oldestPartial 之后是否存在非 partial 且非进行中的终态"]
  A6 -->|是| N2["paused=false：中间已有新的非 partial 终态任务"]
  A6 -->|否| A7{"configFp 非空且不等于 lastPartial.configFingerprint"}
  A7 -->|是| N3["paused=false：编译模型或请求上限配置已变化"]
  A7 -->|否| N4["paused=true，附长 reason 说明恢复条件"]
```

`latestBase` 取 `lastPartial?.changeSet?.baseCommit || oldestPartial?.changeSet?.baseCommit`，`curBase` 由 `index.js::autoScan` 通过 `readCompiledBaseline(path.join(cwd, '.codewiki'))` 读取。判定顺序确保三类「已取得进展」的信号都能优先解除暂停：基线推进、中间出现其它终态、配置变化。

### 6.4 宿主接入与可观测性

`index.js::apply` 的 60s 心跳 `autoScan`（受 `autoUpdate`、`autoUpdateMin`、`DSH_CODEWIKI_AUTO_SCAN_MS` 控制）合并持久仓库清单与 job 历史作为扫描对象，依次过滤工作区注册表（`workspaceOnly`）、`excludePaths`、worktree、空壳目录、首次确认（`pendingConfirm`），然后调用守卫：

- `paused === true`：`schedState.lastScanSkipped++`，在 `schedState.autoPausedRepos[normPathKey(cwd)]` 记录 `{ cwd, reason, streak, at }`，并通过 `noteAutoScanOnce` 每仓库每小时最多输出一条 `console.info('[codewiki] 自动更新暂停 ...')`，跳过该仓库本轮提交；
- `paused === false`：删除 `autoPausedRepos` 中对应条目，以 `{ cwd, scope:'auto', auto:true, confirmed:true }` 调用 `generateDef.execute`；靠 `svc.findActive` / `normKey`（见 [Job_Persistence_and_Logging](job-persistence-and-logging.md)）实现幂等，结果按 `submitted` / `busy` / `noop` 三个口径计数。

恢复条件（写进 `reason` 文案）：推进编译基线、提交新代码触发基线推进、调整编译模型/请求上限，或在面板手动点编译。

## 7. 端到端数据流与组件交互

```mermaid
sequenceDiagram
  participant T as autoScan / codewiki_generate
  participant CS as change-set.js
  participant GP as git-paths.js
  participant CW as compiled-wiki.js
  participant SV as JobService (index.js)
  participant AG as auto-update-guard.js
  participant EN as 原生引擎流水线 (gate/apply)
  participant UR as update-record.js

  T->>CW: hasCompiledWiki(cwd)
  CW-->>T: 是否存在可见文章
  T->>AG: evaluateAutoUpdatePause(cwd, listRaw(), curBaseCommit, configFingerprintOf(c))
  AG-->>T: paused / streak / reason
  alt paused
    T->>T: 记录 autoPausedRepos 并跳过本轮
  else 允许提交
    T->>CS: collectChangeSet(cwd, readCompiledBaseline(wikiPath))
    CS->>GP: decodeGitPath / decodeGitPaths
    GP-->>CS: UTF-8 POSIX 路径
    CS-->>T: ChangeSet (ok, state, fallback, 四路改动)
    T->>SV: submit({ ..., changeSet })
    SV->>SV: configFingerprint = configFingerprintOf(liveConfig(config))
    SV->>EN: runNativeJob（快照→引擎→gate→apply）
    EN-->>SV: outcome / blockers / baselineAdvanced
    SV->>UR: judgeOutcome / buildUpdateRecord
    SV->>UR: saveUpdateRecord(outDir 或 wikiPath, record)
    UR-->>SV: { ok, path }
    SV-->>T: finishJob(stage, blockers)，仅完整成功才推进基线
  end
```

一次编译中「变更」与「基线」的闭环关系：

1. `readCompiledBaseline(wikiPath)` 从 `.codewiki/_meta.yaml` 取 `last_compiled_commit` 作为 `baseCommit`；
2. `collectChangeSet` 以该基线采集四路改动并剔除 `.codewiki/` 自身产物，产出 `sourceChanges`；
3. `createWorkspaceSnapshot` 依据 `staged/unstaged/untracked` 造不挂 ref 的临时快照 commit，让只认 committed diff 的引擎看见未提交改动；
4. 质量门与落地器以 `blockers` 是否为空裁决 `canAdvanceBaseline`，`applyNativeOutput` 仅在 `roundKind === 'normal'` 且裁决允许时执行 `cw meta update`；
5. `judgeOutcome` 再次以「所有变化已被消化」为准独立裁决，写入 `update-record.json`，并把 `{ path, outcome, blockers, canAdvanceBaseline }` 摘要挂到 job；
6. 若终态为 `partial` 且基线未推进，下一轮 `autoScan` 会看到同一个 `baseCommit`；连续 3 轮后 `evaluateAutoUpdatePause` 暂停该仓库，直到基线/配置变化或用户手动编译。

## 8. 配置、运行环境与不变量

- 包形态：`package.json` 声明 `"type": "module"`、`node >= 24.9.0`、`dsh >=0.2.0-rc.0 <0.5.0-0`，通过 `cordis.patch.yml` 自动合并到宿主 profile（id 固定为 `codewiki`）。与守卫指纹直接相关的配置项在 `cordis.patch.yml` 中说明：`batchProvider`、`batchModel`、`requestLimit`、`updateRung`（`updateOptionsOf` 的增量档位）。环境准备脚本见 `tools/fsoft-engine/setup-env.sh`。
- 自动扫描周期默认 60s，可用环境变量 `DSH_CODEWIKI_AUTO_SCAN_MS` 调整；暂停连续轮数阈值为 `DEFAULT_PARTIAL_PAUSE_STREAK = 3`，调用方可传 `maxStreak` 覆盖。
- 路径安全不变量：`normChangePath` 丢弃绝对路径与 `..` 上跳路径；`toPosix` 只换分隔符，不做会改变 `.`/`..` 语义的规范化。
- 采集诚实不变量：`ok:false` 必带 `state`、`reason` 与 `fallback:'full'`；`missing-base` 仍采集工作区四路改动，绝不因无基线而返回空变更集。
- 终态诚实不变量：`partial` 可交付已写成的文章但不推进基线；`failed` 表示 0 篇成果且有失败/缺页/阻塞；`describeOutcome` 必须让三态一眼可分。
- 守卫语义不变量：暂停只看编译基线 `baseCommit` 与配置指纹，不看 git HEAD；基线变化、中间出现其它终态、配置变化三者任一成立即自动恢复。
