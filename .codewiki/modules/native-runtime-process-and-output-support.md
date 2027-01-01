---
title: 原生运行时进程与产物支撑
type: module
source_files:
  - lib/engine/native-run.js
  - lib/engine/output.js
  - lib/engine/process-tree.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Engine_Execution,_Native_Runtime,_and_Validation/Engine_JavaScript_Runtime_Planning_and_Quality_Pipeline/LLM_and_Native_Runtime_Bridges/Native_Runtime_Process_and_Output_Support.md
---
# 原生运行时进程与产物支撑

本页是 `LLM_and_Native_Runtime_Bridges` 分支的叶子模块，负责把「一次原生编译」从环境校验一直裁决到落盘，并在两侧提供产物解析与子进程树终止两项基础支撑。模块由三个 JavaScript 文件组成：

- `lib\engine\native-run.js`：导出 `runNativeJob`，是生产通道上一次完整编译的**裁决链编排器**（同时导出 `DEFAULT_ENGINE_ENTRY`、`DEFAULT_UPDATE_OPTIONS`、`DEFAULT_ENGINE_TIMEOUT_MS` 等契约常量）。
- `lib\engine\output.js`：FSoft 产物目录的读取、写集计划构造与自洽性校验（`OUTPUT_PROBLEM_KINDS`、`collectOutput`、`buildWritePlan`、`validateOutput`、`pageAliases`、`overviewStaleLinks` 等）。
- `lib\engine\process-tree.js`：受管子进程树的存活性判定与递归终止（`isAlive`、`terminateProcessTree`）。

设计动机来自 0.14.0 修掉的一类缺陷：过去 `JobService`（`index.js`）把 doctor、锁校验、模型桥、`runEngine`、质量门与落地器全塞在一个 tick 中，「终态到底由谁裁决」含糊，导致引擎说 `done` 就 `done`、产物没入库也报完成。本模块将裁决链固定为一条直线，每一步的结论都不能被下一步洗白。

## 架构总览

```mermaid
flowchart TD
  A["调用方 index.js / JobService"] --> B["runNativeJob<br/>lib/engine/native-run.js"]
  B --> C["环境校验 doctor + engine-lock<br/>manifest.js"]
  B --> D["增量决议<br/>change-set.js + native-state.js + quality-gate.js"]
  B --> E["工作区快照<br/>workspace-snapshot.js"]
  B --> F["startLlmBridge<br/>llm-bridge.js"]
  B --> G["runEngine<br/>client.js"]
  G --> H["terminateProcessTree<br/>process-tree.js"]
  B --> I["gateNativeOutput<br/>quality-gate.js"]
  I --> J["validateOutput / pageAliases / overviewStaleLinks<br/>output.js"]
  B --> K["proofreadPages<br/>proofread.js"]
  B --> L["applyNativeOutput<br/>apply-plan.js"]
  B --> M["captureSite<br/>techdocs.js"]
  B --> N["engineResult<br/>contract.js"]
```

裁决链严格按顺序执行，任何早退都经过统一出口 `settle()`，经 `engineResult()` 归一化后返回：

```mermaid
flowchart LR
  ENV["env<br/>doctor + 锁"] --> INC["增量决议<br/>change-set + 受管状态"]
  INC --> HYD["水合 docs<br/>native-state"]
  HYD --> SNAP["工作区快照"]
  SNAP --> BR["模型桥启动"]
  BR --> ENG["引擎 generate / update"]
  ENG --> ARC["原始树留档"]
  ARC --> GATE["质量门 + 语义校对"]
  GATE --> CAP["受管状态采集 + 锁/站点进写集"]
  CAP --> APPLY["落地器<br/>写盘 → index → 基线 → 提交"]
  APPLY --> VERDICT["最弱终态裁决"]
```

### 硬不变量

终态强弱由 `RANK = { cancelled: 0, failed: 1, partial: 2, done: 3 }` 与 `weakest(a, b)` 定义，合成终态只能取最弱的一环，绝不允许被后续步骤提升：

1. 锁不一致 / 依赖不闭合 → 直接 `failed`，**不跑引擎**；仅 `upstreamCommit` 单项漂移视为插件自身升级，放行并在落地时重写锁。
2. 引擎 `done` **不能**替代质量门：`gate` 说 `partial`，终态就是 `partial`；gate 的阻塞原因一律通过 `toContractBlockers` 进入终态。
3. 落地器（`apply`）说 `partial/failed`，终态不许是 `done`：产物没入库就是没交付；`writtenCount` 只认落地器实际写入的正式文章 `.md`，不采用引擎自报值。
4. `failed/cancelled/partial` 一律不推进基线；`baselineEligible`（质量门许可）、`baselineAdvanced`（落地器事实）、`deliveryComplete`（外层判定）三个事实分开记录，不互相冒充。
5. 取消是终态：引擎取消后不再 gate/apply；落盘期间取消若 `applyRes.applied === true`，按真实落地结果收尾并记 note「取消来晚了」，避免把已提交的一轮伪报为未落地。
6. `done` 不许携带 blockers、`partial` 必须带 blockers、`failed` 必须带 error——由 `contract.js` 的 `engineResult()` 强制，违反即抛错（接线 bug 必须响）。

## 核心功能

### 一次原生编译的裁决链（`native-run.js`）

`runNativeJob` 接受 `repoRoot`、`scope`（`full|stale|auto`）、`kind`、`signal`、`timeoutMs`、`docsDir`、`language`、`requestLimit`、`emptyStreakLimit`、`resume`、`rawTreeRoot`、`techdocsDir` 以及 `deps` 依赖注入。全部外部依赖均可注入，真实实现缺省取自 `client.js`、`manifest.js`、`quality-gate.js`、`apply-plan.js`、`llm-bridge.js`、`change-set.js`、`workspace-snapshot.js`、`mapping.js`、`proofread.js`、`techdocs.js` 与 `output.js`，使测试可以「假 `runEngine` + 真实 gate/apply」同时覆盖接线与裁决。

- **环境校验**：调用 `doctor()` 探测引擎版本、Python 版本、pip check 与上游 commit 锁定（`probe-failed` / `unhealthy` / `drift` 均硬失败）。首次运行不在此写 `.codewiki/engine-lock.json`，而是把它作为写集项随产物同事务提交，避免 `.codewiki/` 早于 `cw init` 存在而被落地器判成半截库。
- **增量决议**：由证据而非 `kind` 字面量决定 `full` 或 `update`。依据包括四路变化集（`committed/staged/unstaged/untracked`）、`native-state.js` 的 `unconsumed` 携带、已提交基线可达性、独立 `docsDir` 水合、`isUpdateEligible` 的版本与受管状态完整性。显式 `rung=0` 记为 `rungLegacyFull`，不挂 `incremental-fallback` blocker。
- **产物完整性预检**：水合后扫描 `module_tree.json`，使用 `staleDocPages` 清理陈页、`findMissingModuleDocs` 判缺页、`overviewStaleLinks` 判 overview 陈链；同一基线上的同一批缺口只尝试一次全量修复，之后收敛跳过重复全量但缺口仍如实计入终态。`module_tree.json` 为非法 JSON（`SyntaxError`）时硬失败，其他读取错误只记「未执行」note。
- **工作区快照**：把未提交改动合成为不挂 ref 的临时 commit，使引擎记账 `commitId` 与它实际读到的工作区内容对齐，避免下一轮把未提交改动当作已消化；快照失败只降级用 HEAD 并记 note。
- **模型桥生命周期**：桥在引擎启动前建立、在引擎退出后的 `finally` 中 `stats()` + `close()`（先关桥会让仍在读流的引擎拿到 502）。进度帧同步调用 `bridge.setStage(p.stage)` 以按阶段选择 reasoning effort；桥的空产出、熔断、429 限流统计进入 `notes` 与结果字段。
- **原始树留档**：在消费 docs 树之前用 `archiveDocsTree` 留一份完整快照于仓库外，与引擎自报的 `artifacts.rawTreeDir`（仅指向 `module_tree.json`）区分，作为「产物差异来自引擎还是落地加工」的事实来源。
- **语义校对**：先跑一次质量门取 `deadLinkSources`，仅对有死链的源页调用 `proofreadPages` 修正正文而非放宽判据；若改写了正文则重新判门。
- **受管状态同事务采集**：在 gate 之后、apply 之前把图/模块树/metadata/update_record/state.json 采成 `extraFiles`，与文章共享 pre-image、同批回滚、同批提交；`idleRound`、漂移轮或未过门轮保留基线状态不动。`findGraphComponentDrift` 按组件指纹（body_hash、signature、depends_on）识别 `no_change` 漂移，并留下 `forceFullReason` 凭据打破「污染图 → no_change → 污染图」死循环。
- **写集组装与严格终态**：引擎锁（`buildLockBody`）、TechDocs 站点（`captureSite`）与四类待清理页（孤儿页、残留页、被当前模块树接手的旧页、`concepts/` 废弃目录页）全部通过 `extraFiles` / `deleteFiles` 进入落地器事务；终态取 `weakest(engineOutcome, gateOutcome, applyOutcome)`，并补上状态不完整、增量降级等 blockers。

### 产物读取与自洽性校验（`output.js`）

这一层严格限定为三件事：把 docs 目录读成结构化事实（坏文件变成 `problems` 而非异常）、把映射交给 `mapping.js`、把「能不能算成功」判成可机读的 `problems` 列表。它不重新聚类、不做图 diff、不改写文章正文，也不把 problem 降级成 warning。

- `collectOutput` 递归收集 `docs` 下的 `.md` 页（跳过 `temp/` 与隐藏目录），读取 `metadata.json`、`module_tree.json`（必需）以及 `first_module_tree.json`、`update_record.json`（可选）。
- `validateOutput` 校验入口存在性、空 `module_tree` 降级、正文非空（`bodyLength`）、未映射页、模块树缺页、`source_files` 真实性以及相对链接死链。链接识别先经 `stripCode` 等长剔除代码块中的语法示例，再结合 `ROOT_PAGE_ALIASES`（`README.md` / `overview.md` → `CodeWiki.md`）与 `pageAliases`（扩展名、父目录前缀、kebab-case slug 三类命名约定，仅唯一命中时成立）判定命中。
- `overviewStaleLinks` 与 `buildWritePlan` 供 `native-run.js` 在完成映射前后复用，避免重复读取目录导致判据漂移。

### 受管子进程树终止（`process-tree.js`）

FSoft Python 进程会派生子进程（flake8、find，某些后端会 fork claude/codex），只 kill 直接子进程会留下继续烧 token 的孤儿进程。本模块只做「终止」一件事：

- `isAlive(pid)` 通过 `process.kill(pid, 0)` 做存在性探测，`ESRCH` 视为已退出、`EPERM` 仍算活着。
- `terminateProcessTree(pid, { graceMs = 3000, onLog })` 在 Windows 走 `taskkill /T /F` 递归强杀；POSIX 对 `detached: true` 起的独立进程组先 `process.kill(-pid, 'SIGTERM')`，`graceMs` 宽限后升级 `SIGKILL`，非独立组退化为只打自身 pid。返回 `{ ok, rootAlive, method }`，`ok=false` 表示根进程仍存活，调用方应据此报错而非假装取消成功。

## 子模块概览

- [Native_Runtime_Process_and_Output_Support_native_job_orchestration](native-runtime-process-and-output-support-native-job-orchestration.md)：详述 `runNativeJob` 的完整裁决链、增量决议、受管状态采集、锁与站点写集、终态合成与关键不变量。
- Native_Runtime_Process_and_Output_Support_output_validation_and_process_tree：详述 `output.js` 的产物读取、`validateOutput` 校验规则、页名别名与 `overviewStaleLinks`，以及 `process-tree.js` 的进程树终止策略。


## 与上下游模块的关系

| 协作对象 | 交互内容 | 文档链接 |
| --- | --- | --- |
| 模型桥 | `startLlmBridge` 建立本地 OpenAI 兼容代理，进度帧驱动 `setStage`，退出后读取 `stats()` 与 `close()` | [LLM_Bridge_Integration](llm-bridge-integration.md) |
| 引擎客户端与快照 | `runEngine` 负责协议帧、超时/静默检测与进程树终止调度；`createWorkspaceSnapshot` 合成临时 commit | [Engine_Client_Lifecycle_and_Workspace_Snapshot](engine-client-lifecycle-and-workspace-snapshot.md) |
| 质量门与契约 | `gateNativeOutput` / `toContractBlockers` / `readCommittedBaseline` 与 `engineResult` / `validateEngineResult` 定义终态合法性 | [Quality_Gate_Proofreading_and_Result_Contract](quality-gate-proofreading-and-result-contract.md) |
| 计划落地与 wiki 维护 | `applyNativeOutput` 执行写盘、索引、基线推进与自动提交；`findOrphanPages` 等四类扫描提供 `deleteFiles` | [Plan_Application_and_Wiki_Documentation_Maintenance](plan-application-and-wiki-documentation-maintenance.md) |
| Python 引擎运行时 | `DEFAULT_ENGINE_ENTRY` 指向 `lib/engine/python/entry.py`，实现 doctor/generate/update/cancel 动作与心跳 | Python_Engine_Runtime |
| 共享基础服务 | `collectChangeSet`、`stripCode`、`toPosix`、`staleDocPages` 等由基础层提供 | [Shared_Foundation,_Artifact_State,_and_Workspace_Services](shared-foundation-artifact-state-and-workspace-services.md) |
| 父模块总览 | JavaScript 运行时规划与质量流水线的整体分层 | Engine_JavaScript_Runtime_Planning_and_Quality_Pipeline |

## 运行前提与配置来源

- `package.json` 声明插件为 ESM（`type: module`）、Node `>=24.9.0`，并打包 `lib` 与 `tools/fsoft-engine/setup-env.sh`；原生引擎依赖独立的本地 Python 3.10+ venv 与闭合依赖。
- `cordis.patch.yml` 描述 `codewiki` 配置项：`nativeEngine`（默认 `true`）、`nativeEnginePython`（留空依次回落 `DSH_CODEWIKI_PYTHON` → `python`，不做启发式搜索）、`nativeEngineEntry`、`nativeEngineTimeoutMs`（默认 180 分钟）、`articleLanguage`、`techdocs` 等。`DEFAULT_ENGINE_TIMEOUT_MS = 180 * 60 * 1000` 源于真机实测约 174 分钟的分阶段耗时；`DEFAULT_UPDATE_OPTIONS = { rung: '3' }` 显式锁定组件级增量档位，避免上游默认变更导致增量语义静默漂移。
- `tools/fsoft-engine/setup-env.sh` 按冻结快照以 `--no-deps` 安装并 `pip check` 反向验证依赖闭合，预下载 tree-sitter-language-pack grammar 并做 import 冒烟；native-run 的 `unhealthy` 分支直接引用该脚本作为修复建议。相关探针与 fixture 见 FSoft_Engine_Probe_Tooling_and_Fixtures，打包配置见 Build_Packaging_and_Configuration。

## 时序示例：取消与进程树回收

```mermaid
sequenceDiagram
  participant U as 调用方
  participant N as runNativeJob
  participant C as runEngine
  participant P as process-tree
  participant E as Python 引擎树
  U->>N: runNativeJob(signal)
  N->>N: doctor + 增量决议 + 桥启动
  N->>C: runEngine(action, payload, signal)
  C->>E: spawn detached: true 并写入请求行
  U->>C: signal abort
  C->>P: terminateProcessTree(child.pid)
  P->>E: POSIX SIGTERM -pid 或 Windows taskkill /T /F
  P-->>C: ok / rootAlive / method
  C-->>N: outcome=cancelled
  N->>N: settle(cancelled, blockers=cancelled)
  N-->>U: EngineResult + 增量现场证据
```

## 结果现场字段

除 `contract.js` 归一化的标准字段外，`settle()` 会在所有分支输出以下诊断证据，供面板与排障共用：`baselineEligible`、`baselineAdvanced`、`canAdvanceBaseline`（兼容字段，取落地事实）、`artifacts`（含 `rawTree` / `rawTreeFiles` / `techdocsDir` / `techdocsFiles`）、`incremental`（决议、变化集、水合、快照、未消费账）、`gate`（逐篇 `articles` 明细与 counts）、`apply`（`written` / `deleted` / `pruned` / `index` / `baseline` / `commit`）、`engineLock`、`rateLimited` 相关 429 证据、`notes`（空产出、熔断、陈页清理、环境降级等事实）。