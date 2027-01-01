---
title: 原生运行时生命周期与快照状态
type: module
source_files:
  - lib/engine/manifest.js
  - lib/engine/native-run.js
  - lib/engine/native-state.js
  - lib/engine/process-tree.js
  - lib/engine/workspace-snapshot.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Production_and_FSoft_Engine_Runtime/FSoft_Engine_JS_Runtime/Native_Runtime_Lifecycle_and_Snapshot_State.md
---
# 原生运行时生命周期与快照状态

本模块是 `@ikliml666/dsh-codewiki` 插件 **FSoft 原生引擎通道**的中枢，负责把「一次 wiki 编译」约束成一条不可被后续步骤洗白的裁决链，并为跨轮组件级增量提供受管状态、环境锁定和工作区快照。它位于 `lib/engine/` 下，由 5 个文件组成：

- `lib/engine/manifest.js`：引擎环境指纹、只读诊断 `doctor` 与 `.codewiki/engine-lock.json` 锁的读写
- `lib/engine/native-run.js`：一次完整编译的编排器 `runNativeJob`（裁决链的固定直线）
- `lib/engine/native-state.js`：跨轮受管状态（`.codewiki/_native-state/`）的校验、水合、采集与未消费账合并
- `lib/engine/workspace-snapshot.js`：把未提交改动合成不挂 ref 的临时 commit
- `lib/engine/process-tree.js`：受管子进程树的存活探测与递归终止

## 为什么需要这一层

FSoft 是**外部** Python 引擎，版本、依赖和源码 commit 都不由本仓库控制。若直接把「引擎说 done」当成任务完成，会出现三类最难排查的缺陷：

1. **环境漂移被误诊为模型不听话**：`codewiki 2.0.0` 这个版本号在从 git 安装时不随源码变化；上游源码换了 commit 而版本号不动，产物差异会被当成「模型不稳定」。
2. **产物未入库却报完成**：过去「引擎说 done 就 done」，导致质量门拦下的死链、空正文或落地器回滚被终态掩盖。
3. **增量悄悄退全量或悄悄丢变化**：组件级增量硬依赖上一轮的 `module_tree.json`、依赖图、`metadata.json` 与文章，而引擎的 docs 输出目录是每轮新建的临时目录；未提交改动被引擎读到，但 cw 基线只能推进到 HEAD，于是「文章写了、账没记上」。

本模块用「显式证据 + 最弱环节裁决」把这些问题变成可机读、可审计的事实。

## 架构总览

```mermaid
flowchart TD
    A["index.js / JobService<br/>提交编译任务"] --> B["runNativeJob<br/>native-run.js"]
    B --> C["env: doctor + engine-lock<br/>manifest.js"]
    C -->|"probe-failed / drift / unhealthy"| X["直接 failed<br/>不跑引擎"]
    C -->|"match / absent / upstreamOnlyDrift"| D["增量决议<br/>change-set + native-state.js"]
    D --> E["水合 docsDir / 冻结计划续跑"]
    E --> F["工作区快照<br/>workspace-snapshot.js"]
    F --> G["startLlmBridge + runEngine<br/>client.js / llm-bridge.js"]
    G --> H["原始树留档<br/>archiveDocsTree"]
    H --> I["语义校对 + 质量门<br/>proofread.js / quality-gate.js"]
    I --> J["采集受管状态 + 引擎锁 + TechDocs<br/>同批写集"]
    J --> K["applyNativeOutput<br/>写盘 → index → 基线 → 提交"]
    K --> L["严格合成终态<br/>weakest(engine, gate, apply)"]
    G -. "signal / timeout" .-> P["terminateProcessTree<br/>process-tree.js"]
```

### 依赖与协作关系

```mermaid
flowchart LR
    subgraph M["Native_Runtime_Lifecycle_and_Snapshot_State"]
        NR["native-run.js<br/>runNativeJob"]
        MF["manifest.js<br/>doctor / writeLock"]
        NS["native-state.js<br/>跨轮受管状态"]
        WS["workspace-snapshot.js<br/>createWorkspaceSnapshot"]
        PT["process-tree.js<br/>isAlive / terminateProcessTree"]
    end
    CS["change-set.js<br/>collectChangeSet"] --> NR
    QG["quality-gate.js<br/>gateNativeOutput"] --> NR
    AP["apply-plan.js<br/>applyNativeOutput"] --> NR
    CL["client.js<br/>runEngine"] --> NR
    BR["llm-bridge.js<br/>startLlmBridge"] --> NR
    MP["mapping.js / proofread.js<br/>output.js"] --> NR
    NR --> MF
    NR --> NS
    NR --> WS
    CL --> PT
    MF --> GP["../git-paths.js<br/>toPosix"]
    NS --> GP
    WS --> GP
```

## 核心裁决链

`runNativeJob` 把一次原生编译固定为一条直线，每一步的结论都不能被下一步洗白：

```mermaid
flowchart LR
    E1["1. env<br/>doctor + 锁"] --> E2["1.5 增量决议<br/>full | update"]
    E2 --> E3["1.9 工作区快照<br/>consumedCommit"]
    E3 --> E4["2. 引擎<br/>generate | update"]
    E4 --> E5["2.6/2.9 留档 + 校对 + 质量门"]
    E5 --> E6["3.5-3.8 采集状态/锁/站点"]
    E6 --> E7["4. 落地器<br/>写集/回滚/提交"]
    E7 --> E8["5. 终态<br/>最弱环节说了算"]
```

关键不变量（与 `contract.js`、`quality-gate.js`、`apply-plan.js` 的不变量叠加）：

1. 锁不一致、探测失败或 `pip check` 不闭合 → 直接 `failed`，**不启动引擎**；仅 `upstreamCommit` 单项漂移视为插件自身升级声明，放行并在本轮重写锁。
2. 引擎 `done` 不能替代质量门：质量门说 `partial`，终态就是 `partial`。
3. 落地器 `partial/failed` 或回滚，终态不许是 `done`；`writtenCount` 只认落地器实际写入数，不取引擎自报值。
4. `failed/cancelled/partial` 一律不推进基线、不改写受管状态；合格文章可以交付，但未完整消化的变化留到下一轮。
5. 取消是终态，但落地事务已完成时按真实结果收尾，只把「取消来晚了」记入 `notes`；确实回滚时才报 `cancelled`。
6. `done` 不许携带 `blockers`；若三者都 `done` 但仍有阻塞原因，宁可降级为 `partial`。
7. 终态强弱由 `RANK = { cancelled: 0, failed: 1, partial: 2, done: 3 }` 与 `weakest` 合成，只允许单调变弱，绝不允许被后续步骤提升。

### 增量决议的证据链

「本轮是全量还是增量」由可查事实决定，而不是由调用方的 `kind` 字面量决定：

| 检查项 | 证据来源 | 不成立时的后果 |
| --- | --- | --- |
| 变化是什么 | `collectChangeSet` 四路（committed/staged/unstaged/untracked）+ `mergeUnconsumed` 携带账 | 变化集不可信 → 显式 `full` |
| 基线是否可达 | `readCommittedBaseline`（`.codewiki/_meta.yaml` 的 `HEAD` 版本） | 无已提交基线 → `full` |
| 受管状态是否齐全 | `isUpdateEligible`（`module_tree.json`、`metadata.json`、`temp/dependency_graphs/<repo>_dependency_graph.json`、版本兼容、`forceFullReason`） | 显式 `full` 并记 `fallbackReason` |
| 独立产物目录 | 调用方传入的 `docsDir` | 无水合隔离目录 → `full` |
| 完整性预检 | 陈页清退 `staleDocPages`、缺页 `findMissingModuleDocs`、overview 陈链 `overviewStaleLinks`、缺页修复凭据 `missingRepair` | 同一棵树同批缺口只尝试一次全量修复，之后如实报 `partial` |
| 消费是否成立 | `update_record.outcome=incremental` 且 `gate`/`apply` 全 `done` 且非 `no_change` 漂移 | 不推进基线，下一轮仍从旧基线算起 |

变化集为空**不是**跳过引擎的理由：FSoft 的「有没有变」由**图 diff**裁决，不由 git 路径集合裁决；插件只用它决定「增量可不可信」。

## 子模块概览

本模块已拆分为三份子文档，均位于 `Documentation_Production_and_FSoft_Engine_Runtime/FSoft_Engine_JS_Runtime/Native_Runtime_Lifecycle_and_Snapshot_State/` 目录下，彼此交叉引用并回链本页：

| 子模块 | 核心职责 | 文档 |
| --- | --- | --- |
| 编译编排与裁决链 | `runNativeJob` 的完整流程、增量决议、校对与落锁、严格终态合成 | [Native_Runtime_Lifecycle_and_Snapshot_State_orchestration](native-runtime-lifecycle-and-snapshot-state-orchestration.md) |
| 环境指纹与锁诊断 | `probeEnvironment`、`fingerprintOf`、`readLock`、`compareLock`、`buildLockBody`、`writeLock`、`doctor` 与 `isAlive` / `terminateProcessTree` | [Native_Runtime_Lifecycle_and_Snapshot_State_env_and_process](native-runtime-lifecycle-and-snapshot-state-env-and-process.md) |
| 跨轮状态与工作区快照 | `NATIVE_STATE_DIR` 水合/采集/合并未消费账、原始树留档、临时 commit 快照 | [Native_Runtime_Lifecycle_and_Snapshot_State_state_and_snapshot](native-runtime-lifecycle-and-snapshot-state-state-and-snapshot.md) |

回到上层：[FSoft_Engine_JS_Runtime](fsoft-engine-js-runtime.md) · [Documentation_Production_and_FSoft_Engine_Runtime](documentation-production-and-fsoft-engine-runtime.md)

## 与其他模块的协作

- [Engine_Entrypoint,_Result_Contract,_and_Output](engine-entrypoint-result-contract-and-output.md)：`runEngine` 负责进程启动、协议帧与取消/超时/静默检测；`engineResult` / `engineProgress` 提供本模块 `settle` 与进度帧的硬契约校验。
- [LLM_and_OpenAI_Bridge](llm-and-openai-bridge.md)：`startLlmBridge` 在引擎启动前建立、退出后关闭；其 `stats()`（空产出、熔断、429 限流）由本模块写入终态与 `notes`。
- [Native_Output_Application_and_Quality_Gate](native-output-application-and-quality-gate.md)：`gateNativeOutput` 提供产物裁决与基线许可，`applyNativeOutput` 以同一份 `pre-image` 写入文章、`extraFiles`（受管状态/引擎锁/TechDocs 站点）与 `deleteFiles`（孤儿页/残留页），失败整体回滚。
- [Documentation_Mapping,_Proofreading,_and_Links](documentation-mapping-proofreading-and-links.md)：`findMissingModuleDocs`、`staleDocPages`、`overviewStaleLinks`、`proofreadPages` 为增量完整性预检与死链修复提供判据。
- [FSoft_Engine_Python_Runtime](fsoft-engine-python-runtime.md)：`entry.py` 与 Python 侧运行时执行 `doctor` / `generate` / `update` 动作，产出 `module_tree.json`、依赖图、`metadata.json`、`update_record` 与文章。
- [Article_and_Wiki_Document_Pipeline](article-and-wiki-document-pipeline.md)：`collectChangeSet` 与 wiki 产物路径判据决定四路变化集与基线起点。
- [Build,_Packaging,_and_Configuration](build-packaging-and-configuration.md)：`tools/fsoft-engine/setup-env.sh` 在仓库外建立冻结依赖的独立 venv 并执行 `pip check`；`doctor` 报 `unhealthy` 时上层据此提示修复环境，`package.json` 声明了插件入口与打包范围。

## 环境与锁定策略

`manifest.js` 的 `UPSTREAM_COMMIT`（当前为 `bfa95b6b201a12164e8713d4a802639a1c9a6dbe`）是**显式常量**而非运行时探测结果：引擎自报的 `engine.commit` 取自被编译仓库的 HEAD，只作证据，不参与判定。指纹 `fingerprintOf` 只吃决定产物内容的三项——`version`、`pythonVersion`、`upstreamCommit`；`pip check` 不进指纹，但作为「能不能跑」的闸门单独判 `unhealthy`。

锁文件 `.codewiki/engine-lock.json` 绝不在 `doctor` 阶段直接写盘：那会让 `.codewiki/` 早于 `cw init` 存在，被落地器判成人工破坏的半截库。正确时机是把它作为 `extraFiles` 的一项，与文章共享同一份 `pre-image`、同一次回滚、同一个自动提交（见 `buildLockBody` 与 `runNativeJob` 3.6 段）。
