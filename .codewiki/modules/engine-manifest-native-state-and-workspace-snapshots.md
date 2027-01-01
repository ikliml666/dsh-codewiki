---
title: 引擎清单、原生状态与工作区快照
type: module
source_files:
  - lib/engine/manifest.js
  - lib/engine/native-state.js
  - lib/engine/workspace-snapshot.js
tags: []
generated_by: fsoft-native
fsoft_page: Wiki_generation_and_quality_engine/Engine_orchestration_and_execution/Engine_manifest,_native_state,_and_workspace_snapshots.md
---
# 引擎清单、原生状态与工作区快照

本模块是原生引擎通道的**持久化与可信性底座**，由三个彼此独立、但在同一轮编译中紧密协作的文件组成：

| 文件 | 核心职责 | 回答的问题 |
| --- | --- | --- |
| `lib/engine/manifest.js` | 引擎环境指纹、锁定与只读诊断 | 「现在跑的是哪个引擎、哪个环境，和上次比漂没漂？」 |
| `lib/engine/native-state.js` | 跨轮受管状态的序列化、水合、采集与凭据 | 「下一轮凭什么做组件级增量、变化有没有被消化？」 |
| `lib/engine/workspace-snapshot.js` | 把未提交改动合成一个不挂 ref 的临时 commit | 「文章反映的是工作区内容，记账到底指向哪个提交？」 |

三者共同解决原生通道（FSoft Python 引擎）最隐蔽的一类故障：**环境漂移与状态丢失不会报「环境坏了」，而是表现为「模型不听话」「每轮都在全量」「明明写了文章却漏掉变化」**。本模块把这些事实变成可机读、可比对、可审计的证据，并与产物共享同一份 pre-image、同一次回滚、同一个自动提交。

编排入口与调用顺序见 [原生编排与裁决链](engine-execution-client-and-process-lifecycle-native-orchestration.md)，进程协议见 [协议客户端与进程生命周期](engine-execution-client-and-process-lifecycle-protocol-client.md)，写集落地见 [计划应用与输出选择](engine-plan-application-and-output-selection.md)，结果契约见 [引擎结果契约校验](engine-result-contract-validation.md)。

---

## 1. 架构总览

```mermaid
flowchart TB
  subgraph Caller["编排层 runNativeJob（lib/engine/native-run.js）"]
    R1["1. 环境校验与锁定"]
    R2["1.5 增量决议与变化集合并"]
    R3["1.9 工作区快照"]
    R4["2.9 原始树留档"]
    R5["3.5 受管状态采集"]
    R6["3.6 引擎锁进写集"]
    R7["4. 落地器 applyNativeOutput"]
  end

  subgraph ThisModule["本模块"]
    M["manifest.js<br/>probeEnvironment / fingerprintOf<br/>compareLock / doctor / buildLockBody"]
    S["native-state.js<br/>readState / isUpdateEligible / hydrateDocsDir<br/>captureDocsDir / buildStatePayload / mergeUnconsumed"]
    W["workspace-snapshot.js<br/>createWorkspaceSnapshot<br/>snapshotExists / shortSha"]
  end

  subgraph External["外部依赖"]
    CLI["runEngine doctor / generate / update"]
    GATE["gateNativeOutput（质量门）"]
    APPLY["applyNativeOutput（同事务落地）"]
    GIT["git（独立 GIT_INDEX_FILE）"]
    ENV["setup-env.sh + locked-requirements.txt"]
  end

  subgraph Disk["磁盘与仓库状态"]
    LOCK[".codewiki/engine-lock.json"]
    STATE[".codewiki/_native-state/"]
    DOCS["docsDir（临时目录，引擎写盘目标）"]
    RAW["仓库外原始树留档目录"]
    SNAP[".git/objects 中的无 ref commit"]
  end

  ENV --> CLI
  R1 --> M
  M --> CLI
  M --> LOCK
  R2 --> S
  S --> STATE
  S --> DOCS
  R3 --> W
  W --> GIT
  GIT --> SNAP
  SNAP --> R3
  R4 --> S
  S --> RAW
  R5 --> S
  R6 --> M
  M --> R6
  R5 --> R7
  R6 --> R7
  SNAP --> GATE
  GATE --> R5
  R7 --> APPLY
  APPLY --> LOCK
  APPLY --> STATE
```

设计上的三条主线：

1. **事实先于判定**：引擎版本、Python 版本、上游源码 commit、`pip check`、受管状态文件、未消费路径全部先落成结构化事实，再由纯函数裁决，绝不靠猜。
2. **写盘与产物同事务**：`engine-lock.json` 与 `.codewiki/_native-state/` 都不是在落地之后单独写盘，而是作为 `extraFiles` 进入 `applyNativeOutput` 的写集，共享 pre-image、索引/基线失败时的回滚、以及同一个自动提交。
3. **失败必须可见**：任何不能直接增量、不能落锁、不能造快照的原因，都通过 `fallbackReason` / `forceFullReason` / `notes` / `blockers` 显式上报，绝不允许「悄悄退全量」或「一路绿到底」。

---

## 2. 引擎清单与环境锁（`lib/engine/manifest.js`）

### 2.1 为什么必须锁定上游源码 commit

FSoft 是**外部**引擎，版本与依赖都不由本仓库控制。若不落盘清单，同一份 wiki 在不同机器或不同 pip 状态下会产出不同结果，而错误会表现为「模型不听话」而非「环境漂了」。

关键点在于区分两个概念：

- `UPSTREAM_COMMIT`（当前为 `bfa95b6b201a12164e8713d4a802639a1c9a6dbe`）：本仓库**显式声明**的上游源码锁，是审计与漂移判据的唯一来源；升级上游必须走「改这个常量 + 跑契约测试」。
- `engine.commit`：引擎 doctor/generate 自报的运行现场，取自 `_git_commit(repo_path)`，即**被编译仓库的 HEAD**，不是 FSoft 源码自己的 commit；它只作证据，不参与指纹判定。

`codewiki 2.0.0` 是 pyproject 里写死的版本号，从 git 直接安装时不会随源码 commit 变化。若指纹只看版本，上游换 commit 也会被当成「环境没变」，产物差异便被误诊成模型问题。因此 `fingerprintOf` 只吃决定产物内容的三项：

```
sha256(
  "manifest:1\n" +
  "version:<version>\n" +
  "python:<pythonVersion>\n" +
  "upstream:<normalizeUpstreamCommit(upstreamCommit)>\n"
).slice(0, 16)
```

`normalizeUpstreamCommit` 要求严格 40 位小写十六进制，否则返回 `''`（未知），避免把半截或大写串写进锁造成「锁了但锁错了」。`pipCheckOk` **不参与指纹**：依赖闭合是「能不能跑」的闸门，不是「产物会是什么」的输入；把它算进指纹会让每次修依赖都像换了引擎。

### 2.2 主要 API

| 导出 | 签名 / 返回 | 语义 |
| --- | --- | --- |
| `MANIFEST_VERSION` | `1` | 清单格式版本，写进指纹前缀与 lock |
| `ENGINE_LOCK_REL` | `.codewiki/engine-lock.json` | 锁文件相对仓库根路径 |
| `UPSTREAM_COMMIT` | 40 位十六进制字符串 | 上游源码锁常量 |
| `normalizeUpstreamCommit(value)` | `string` | 规范化，非法返回 `''` |
| `probeEnvironment({ probe, engineRoot, upstreamCommit })` | `facts + fingerprint` | 纯函数：调用注入的 `probe()` 收集只读事实，不做进程管理；`engineRoot` 仅以 POSIX 形式记录用于审计 |
| `fingerprintOf(facts)` | 16 位十六进制 | 上述三项的稳定指纹 |
| `readLock({ repoRoot })` | `object \| null` | 不存在或解析失败返回 `null`（首次运行不是错误），支持去除 BOM |
| `compareLock({ current, lock })` | `{ status, diffs, current, locked }` | 返回可机读差异项，不抛错、不返回布尔 |
| `buildLockBody(current)` | `string` | 构造 lock 正文但不写盘，供 `native-run` 作为 `extraFiles` 与产物同批落盘 |
| `writeLock({ repoRoot, current })` | `ENGINE_LOCK_REL` | 原子写：`pid.tmp` → `rename`，避免半截文件 |
| `doctor({ probe, repoRoot, engineRoot, upstreamCommit })` | `{ ok, status, current, diffs, advice }` | 一次调用判「在不在、闭不闭合、漂没漂」，不抛错 |

### 2.3 `doctor` 与 `compareLock` 的判定流

```mermaid
flowchart TD
  A["doctor 调用 probeEnvironment"] --> B{"probe 抛错？"}
  B -->|是| P["status=probe-failed<br/>ok=false<br/>advice：检查 Python 路径与 FSoft 源码根"]
  B -->|否| C["readLock 读 .codewiki/engine-lock.json"]
  C --> D{"lock 存在？"}
  D -->|否| E{"pipCheckOk === true？"}
  E -->|否| U["status=unhealthy<br/>diffs=[]（不吞依赖事实）"]
  E -->|是| F["status=absent<br/>ok=true<br/>首次运行，确认后写锁"]
  D -->|是| G["逐字段比对 version / pythonVersion / upstreamCommit / fingerprint"]
  G --> H{"pipCheckOk === true？"}
  H -->|否| U
  H -->|是| I{"diffs 非空？"}
  I -->|是| J["status=drift<br/>ok=false<br/>列出每一条差异项"]
  I -->|否| K["status=match<br/>ok=true<br/>环境与上次一致"]
  U --> L["advice：用 setup-env.sh 修复环境"]
```

`compareLock` 对「没有 lock」也先检查 `pipCheckOk`：早期实现在任何字段比对之前就返回 `absent`，导致首次运行且依赖不闭合时这条事实被整个吞掉，上层误以为是正常首次运行而照跑。

差异项字段包括 `version`、`pythonVersion`、`upstreamCommit`、`fingerprint`。`upstreamCommit` 单独作为一条 diff 上报，即使版本号未变也能明确指出「真正变的是那份源码」；如果所有字段一致但指纹不同，则补一条 `fingerprint` 差异，说明指纹算法本身变了。

### 2.4 lock 写入时机与编排层放行规则

`doctor` 是**只读诊断**，不装依赖、不修环境、不联网；环境修复由 `tools/fsoft-engine/setup-env.sh` 负责（见 [构建、补丁与环境配置](build-patch-manifest-and-environment-configuration.md)）。

编排层 `runNativeJob` 对 `doctor` 结果的处置：

| `status` | 编排层行为 |
| --- | --- |
| `probe-failed` | `failed` / `engine-missing`，不降级到旧实现 |
| `unhealthy` | `failed` / `engine-deps`，绝不自动绕过 `pip check` |
| `drift` 且仅 `upstreamCommit` 一项 | 视为插件自身升级声明，放行并在本轮落地时重写锁 |
| `drift` 且含 `version` / `pythonVersion` 等 | `failed` / `engine-deps`，提示删除 `.codewiki/engine-lock.json` 后重跑 |
| `absent` / `match` | 放行；首次运行或上游声明升级时，本轮用 `buildLockBody(doc.current)` 加入写集 |

**为什么不在 doctor 阶段直接调用 `writeLock`**：那样会让 `.codewiki/` 在 `cw init` 之前就存在，而落地器把「`.codewiki` 存在却缺 `_meta.yaml`」判成人工破坏的半截库（`wiki-missing`），首次编译会在最后一步整批失败并回滚所有文章。同时若在 apply 之后才直接写盘，锁文件落在提交之外，下一轮会被当成未跟踪脏文件并凭空产生一次提交。因此本模块同时提供 `writeLock`（原子写，供独立调用/审计工具）与 `buildLockBody`（供编排层纳入同事务写集）。

---

## 3. 跨轮受管状态（`lib/engine/native-state.js`）

### 3.1 为什么需要持久化

FSoft 的组件级增量不是「再跑一遍全量、然后挑几篇改」，它硬依赖上一轮留下的四类东西：

1. `module_tree.json` —— `_update_options()` 里 `exists()` 为假就直接返回 `None`，整个增量退化成全量；
2. `temp/dependency_graphs/<repo>_dependency_graph.json` —— `snapshot_old_graph()` 复制成 `*.prev.json` 后交给 updater 做图 diff；
3. `metadata.json` —— `generation_info.commit_id` 是 updater 的 `old_commit`，也是质量门的 `artifactCommit`；
4. 上一轮的文章 —— updater 是**原地 patch**，页面不在就要走 `missing_page` 重建。

这些文件原本都在引擎每轮新建的临时 `docsDir` 里，轮与轮之间什么都不留。持久化它们正是「组件级增量」成立的前提。

### 3.2 目录布局与 `_` 前缀约束

```
.codewiki/
├─ engine-lock.json                      # manifest.js 的环境锁
├─ _meta.yaml                            # cw 基线（权威在 .codewiki/_meta.yaml:last_compiled_commit）
└─ _native-state/                        # NATIVE_STATE_DIR，首段以 _ 开头
   ├─ state.json                         # NATIVE_STATE_FILE，跨轮凭据
   └─ docs/                              # 引擎 docs 树的受管子集
      ├─ module_tree.json                # STATE_REQUIRED_DOCS
      ├─ metadata.json                   # STATE_REQUIRED_DOCS
      ├─ update_record.json 等顶层 .json
      ├─ *.md                            # 全部文章（updater 原地 patch 的目标）
      └─ temp/
         ├─ reference_index.json         # STATE_TEMP_FILES
         ├─ artifact_index.json          # STATE_TEMP_FILES
         └─ dependency_graphs/           # STATE_TEMP_DIRS
            └─ <sanitized_repo>_dependency_graph.json
```

状态目录**必须**以 `_` 开头：`cw index` 会递归 WalkDir 整个 `.codewiki/`，且只跳过仓库相对路径以 `_` 开头的项。若放在 `.codewiki/temp/native-state/`，持久化的原始文章会被收成索引里的第二份副本。`apply-plan.js` 的 `findArticlesMissingFromIndex` 也带同样的 `seg.startsWith('_')` 过滤。

`stateDocFiles(stateDir)` 返回受管状态的仓库相对路径清单（默认包含 `module_tree.json`、`metadata.json` 与 `temp/dependency_graphs` 目录），供审计与「哪些路径属于受管状态」的判据使用。

### 3.3 关键常量与过滤规则

| 导出 | 值 / 规则 |
| --- | --- |
| `NATIVE_STATE_VERSION` | `1`，`readState` 反序列化边界上强制校验 |
| `NATIVE_STATE_DIR` | `.codewiki/_native-state` |
| `NATIVE_STATE_FILE` | `state.json` |
| `STATE_REQUIRED_DOCS` | `['module_tree.json', 'metadata.json']`，硬依赖 |
| `STATE_TEMP_FILES` | `['temp/reference_index.json', 'temp/artifact_index.json']` |
| `STATE_TEMP_DIRS` | `['temp/dependency_graphs']` |
| `graphFileName(repoRoot)` | `base.replace(/[^\p{L}\p{N}]/gu, '_') + '_dependency_graph.json'` |
| `isStateDocPath(rel)` | 所有 `.md`、顶层 `.json`、`temp/` 白名单、其他子目录文件；排除 `dsh_leaf_*` 中间文件与 `*.prev.json` |

`graphFileName` 必须用 Unicode 属性 `\p{L}`/`\p{N}` 而非 `[A-Za-z0-9]` 对齐 Python 侧 `graph_store.sanitize_repo_name` 的 `c.isalnum()`。中文仓库名的依赖图文件名形如 `中文_空格_fixture_dependency_graph.json`，用 ASCII 正则会把它误判成「缺图」，导致每轮白退全量。`*.prev.json` 只是当轮 `snapshot_old_graph` 的临时副本，跨轮从不读它，入库只会让每轮多背一份全量图。

### 3.4 三条不变量与一轮内的状态流转

1. **只有「完整成功」才推进基线**：只有引擎 `done` + 质量门 `canAdvanceBaseline` + 非 `no_change` 漂移 + 非 idle 轮，才允许采集并写入下一轮的受管状态；`partial` / `failed` / `cancelled` 一律不推进，否则未消化的变化会被当成已消化。
2. **状态不完整必须显式 full**：缺图、缺 `module_tree.json`、版本不符、`forceFullReason` 存在或基线不可达，都给出 `fallbackReason`，绝不假装 clean。
3. **水合是复制而不是移动**：源状态目录受 git 管理，是下一轮权威；`docsDir` 在临时目录，引擎在其上就地改写。任一侧写坏都不影响另一侧。

```mermaid
stateDiagram-v2
  [*] --> ReadState: 读 state.json（readState）
  ReadState --> EligibleCheck: stateVersion === 1 且对象合法
  ReadState --> ForceFull: 缺失 / 损坏 / 版本不符
  EligibleCheck --> ForceFull: 缺 module_tree / metadata / 依赖图<br/>或 forceFullReason 非空<br/>或 engineVersion 变化
  EligibleCheck --> Hydrate: isUpdateEligible().eligible === true
  ForceFull --> Generate: action=generate 全量编译
  Hydrate --> HydrateDocs: hydrateDocsDir 复制到 docsDir
  HydrateDocs --> Generate: 水合为空 / 异常 / 缺页转全量
  HydrateDocs --> Update: action=update 组件级增量
  Generate --> Archive: archiveDocsTree 原始树留档
  Update --> Archive
  Archive --> Gate: gateNativeOutput 质量门
  Gate --> Capture: done 且可推进基线
  Gate --> KeepOld: partial / 失败 / drift / idle
  Capture --> Persist: captureDocsDir + buildStatePayload
  Persist --> ForceFull: forceFullReason 写入 state.json<br/>下一轮强制全量
  Persist --> Commit: 与文章同 pre-image 同提交
  KeepOld --> Commit: 仅交付文章<br/>_native-state 与基线保持一致
  Commit --> [*]
```

### 3.5 核心 API 分组

**只读与判据**

- `readState(stateDir, repoRoot)`：返回 `{ ok, code, state, reason }`。`code` 区分 `absent`、`unreadable`、`corrupt`、`version`，坏掉时不抛错，由调用方退全量。
- `readStateText(stateDir, repoRoot)`：取原始文本，用于字节比较。
- `isUpdateEligible({ stateDir, repoRoot, baseCommit, engineVersion, headCommit })`：返回 `{ eligible, reason, state, missing }`。注意 `consumedRange.baseCommit` 与本次 `baseCommit` 不一致时仍返回 `eligible: true`，但给出可见 reason（cw 基线可能被别的任务前移，以 cw 基线为准）。
- `hasFrozenLeafPlan(docsDir)`：检测 `dsh_leaf_plan.json`（`version === 5`）与 `${docsDir}.dsh-leaf-base` 是否同时存在，用于现场续跑（resume）时保留中断现场而不做标准水合。
- `stateFingerprint(text)`：去掉 `updatedAt` 与 `notes` 后的稳定指纹；`updatedAt` 每轮都变，若照写会让无变化的一轮也产生一次真实提交。

**跨轮搬运**

- `hydrateDocsDir({ stateDir, repoRoot, docsDir, overwrite })`：把 `<stateDir>/docs` 逐文件复制到 `docsDir`，返回 `{ hydrated, retained, skipped }`。`overwrite=false` 时仅在目标 `.json` 解析失败才覆盖。
- `captureDocsDir({ docsDir, stateDir })`：按 `isStateDocPath` 采集引擎产物为 `{ rel, content }[]`（`rel` 相对仓库根），可直接交给落地器 `extraFiles`。文本按 utf8 往返，含 U+FFFD 的非 utf8 内容直接跳过并记进 `missing`；`STATE_REQUIRED_DOCS` 或 `temp/dependency_graphs/` 缺失必须单独报出。
- `archiveDocsTree({ docsDir, destDir })`：把**整棵原始 docs 树**完整复制到仓库外留档，返回 `{ ok, dir, files, bytes, error? }`。源与目标双向检查嵌套（跨盘时用 `path.isAbsolute` 排除 `..` 开头的绝对路径）；留档是证据不是产物，失败只记 note，绝不让编译失败。留档位置绝不能在 `.codewiki/` 下，否则 `cw index` 会把原始文章收成第二份副本。

**凭据构造与未消费账本**

- `buildStatePayload(...)`：构造 `state.json`，只记录「本轮开始时的已消费范围」（`consumedRange`）与「本轮看见了哪些变化」（`pendingChanges`），**不记录本轮结局**——结局权威在 `_meta.yaml`，而 `state.json` 要在 apply 之前落盘，写成结局就必须在 apply 后再改一次文件，既造出第二个提交又让回滚语义分叉。
  - `pendingChanges` 包含 `state`、`baseCommit`、`headCommit`、`committed`、`staged`、`unstaged`、`untracked`、`deleted`、`renamed`、`reason`，各列表有上限（如 `committed` 最多 2000 条）。
  - `unconsumed`：已读进产物但还没进任何 commit 的路径，下一轮无条件并入变化集，直到出现在 `git diff base..HEAD` 中才移出。
  - `forceFullReason`：一次性强制全量指令，**不继承 `previous`**；全量成功写状态时不传，自动归零。
  - `missingRepair`：`undefined` 沿用上一轮，`null` 明确清除；用于避免同一棵树上的同一批缺页一轮又一轮重跑全量。
- `stateFileItem(payload, stateDir)`：把 payload 包装成落地器写集项 `{ rel, content }`。
- `mergeUnconsumed({ changeSet, prevUnconsumed })`：纯函数，返回 `{ unconsumed, consumedNow, dropped, effectiveChanges, carried }`。
  - `staged` / `unstaged` / `untracked` 一律算「本轮未消费」；
  - 上一轮携带的路径只有出现在 `committed`（含 renamed 的 `from`）才算 `consumedNow`；
  - 本轮 git 可见集合（`committed` ∪ `pendingNow` ∪ `deleted` ∪ `renamed`）之外的旧账记为 `dropped`，避免已被删除且从未提交的路径被永久携带；被 `.gitignore` 忽略的文件也会被有意丢弃，因为它们永远进不了 commit，保留等于让 idle 轮永不成立；
  - `effectiveChanges = sourceChanges ∪ unconsumed`（去重、排序），引擎与质量门都按它判断「消化了什么」。

`mergeUnconsumed` 解决的是第二类丢变化：FSoft 读工作区实际文件构建新图，未提交改动确实写进了文章，但 `_meta.yaml` 基线推进的是 HEAD；下一轮从新 HEAD 算变化集时，这些未提交改动就再也算不进来了。

---

## 4. 工作区快照（`lib/engine/workspace-snapshot.js`）

### 4.1 问题与解法

FSoft 只从 `<old_commit>..<new_commit>` 取 diff，未提交改动不进它的 `update_record`。插件侧的 `lib/change-set.js` 虽能采到四路改动，但引擎写进 `metadata.json:generation_info.commit_id` 的只能是 HEAD。于是出现两个后果：

1. 工作区脏时，产物与 HEAD 的对应关系是假的：文章写的是工作区内容，记账却指向 HEAD，下一轮拿它当 `old_commit` 就会漏掉这些改动；
2. 质量门只能报「工作区有 N 个未提交源码改动」，无法回答产物到底对应哪个状态。

本模块解掉第 1 条：用独立 index 文件（`GIT_INDEX_FILE`）走 `read-tree → add -A → write-tree → commit-tree`，得到一个含全部工作区改动的真实 commit，parent 指向 HEAD，**不写任何 ref**。

- 用户的分支、HEAD、工作区、真实 index 一个字节都不动；
- 得到的 sha 在 `.git/objects` 里真实可达，可被 `rev-parse` 校验，引擎写进 `commit_id` 后下一轮可拿它做 `old_commit`；
- 它不挂在任何 ref 上，因此**不能**作为已提交基线推进（gc 后自然消失）——质量门仍判 `partial`，这是正确的。

### 4.2 Git 管道流程

```mermaid
sequenceDiagram
  participant N as runNativeJob
  participant W as createWorkspaceSnapshot
  participant G as git（GIT_INDEX_FILE 隔离）
  participant O as .git/objects

  N->>W: createWorkspaceSnapshot({ repoRoot, changeSet })
  W->>W: 统计 staged / unstaged / untracked 条数
  alt 无未提交改动
    W-->>N: ok=false（无需快照）
  else 有未提交改动
    W->>G: rev-parse HEAD
    G-->>W: parent sha
    W->>W: mkdtemp 临时目录，设 GIT_INDEX_FILE
    W->>G: read-tree parent
    W->>G: add -A -- .
    W->>G: write-tree
    G->>O: 写 tree 对象
    G-->>W: tree sha
    W->>G: commit-tree tree -p parent（临时 user.name/email）
    G->>O: 写 commit 对象（不更新任何 ref）
    G-->>W: 40 位 sha
    W->>G: diff --name-only -M parent..sha（统计 files）
    W->>W: finally 删除临时 index 目录
    W-->>N: ok=true, sha, parent, files
  end
```

### 4.3 API 与失败语义

| 导出 | 返回 | 说明 |
| --- | --- | --- |
| `createWorkspaceSnapshot({ repoRoot, changeSet })` | `{ ok, sha, parent, files, skipped, error? }` | `changeSet` 只用于判「有没有未提交改动」；`add -A -- .` 限定当前目录，避免 CWD 变化时漏路径；commit 信息明确说明不挂 ref、不可作为已提交基线 |
| `snapshotExists({ repoRoot, sha })` | `boolean` | `git cat-file -t <sha>` 是否为 `commit`；供测试与排障，不参与裁决 |
| `shortSha(sha)` | `string` | 取前 12 位用于日志与 note |

快照失败一律 `ok: false + error`：编排层退回「用 HEAD 记账」的旧行为并记 note，**绝不因为造不出快照就让一次编译失败**。快照是对齐精度的改进，不是编译成立的前提。成功时编排层把 `snapshot.sha` 作为 `commitId` 下发给引擎，并在 `report.baseline.consumedInput` 中记录被吞下的路径清单。

---

## 5. 端到端数据流与事务一致性

以下时序展示三个模块在 `runNativeJob` 一轮中的精确协作位置：

```mermaid
sequenceDiagram
  participant U as 上层调度 / index.js
  participant N as runNativeJob
  participant M as manifest.js
  participant S as native-state.js
  participant W as workspace-snapshot.js
  participant E as FSoft 引擎（client.js）
  participant G as gateNativeOutput
  participant A as applyNativeOutput

  U->>N: runNativeJob({ repoRoot, scope, docsDir, rawTreeRoot })
  N->>M: doctor({ probe: runEngine action=doctor })
  M-->>N: { status, current, diffs, advice }
  alt drift / unhealthy / probe-failed
    N-->>U: failed（engine-deps / engine-missing）
  end
  N->>S: readState + mergeUnconsumed + isUpdateEligible
  S-->>N: eligible / fallbackReason / effectiveChanges
  alt 增量
    N->>S: hydrateDocsDir（复制受管状态进 docsDir）
  else 全量
    N->>N: action=generate
  end
  N->>W: createWorkspaceSnapshot({ repoRoot, changeSet })
  W-->>N: sha 或 ok=false
  N->>E: runEngine(action, payload 含 commitId=snapshot.sha)
  E-->>N: 产物写入 docsDir + 引擎结果
  N->>S: archiveDocsTree（仓库外留档原始树）
  N->>G: gateNativeOutput({ consumedInputCommit: snapshot.sha })
  G-->>N: report（outcome / writable / rendered）
  N->>S: captureDocsDir + buildStatePayload + stateFileItem
  N->>M: buildLockBody（absent 或 upstream-only drift 时）
  N->>A: extraFiles = stateFiles + lockBody，extra deleteFiles / pruneRoots
  A->>A: capturePre → 写盘/裁剪/删除 → cw index → cw meta update → 自动提交
  A-->>N: apply 结果（written / baseline / commit）
  N-->>U: settle（outcome / engineLock / incremental / notes）
```

同事务保证的关键在于 `extraFiles`：

- `captureDocsDir` 产出的文章、模块树、依赖图、metadata、`state.json` 与 `buildLockBody` 产出的 `engine-lock.json` 一起进入 `applyNativeOutput` 的写集；
- 落地器对写集、裁剪目标、删除目标、索引与基线统一 `capturePre`，任一步失败整体回滚；
- 因此「图/模块树/metadata/引擎锁/凭据与文章同事务」不是约定，而是结构。

编排层还在 `pruneRoots` 上做了约束：只有 `persistState === true` 才允许按写集裁剪 `_native-state/docs`；`partial` / idle / 漂移轮不写状态，若照常裁剪会把基线状态整批删空。

---

## 6. 依赖关系与跨模块引用

| 依赖对象 | 关系 | 参考文档 |
| --- | --- | --- |
| `lib/engine/native-run.js` | 唯一编排调用方：按阶段 1 / 1.5 / 1.9 / 2.9 / 3.5 / 3.6 调用本模块 | [原生编排与裁决链](engine-execution-client-and-process-lifecycle-native-orchestration.md) |
| `lib/engine/client.js` | 提供 `runEngine`，其 `doctor` 动作提供 `probeEnvironment` 的事实来源 | [协议客户端与进程生命周期](engine-execution-client-and-process-lifecycle-protocol-client.md) |
| `lib/engine/apply-plan.js` | 消费 `extraFiles` / `pruneRoots` / `deleteFiles`，处理 `_index.md`、`cw index`、`cw meta update` 与自动提交 | [计划应用与输出选择](engine-plan-application-and-output-selection.md) |
| `lib/engine/quality-gate.js` | 消费快照 sha 作为 `consumedInputCommit`，从 `metadata.json` 取 `artifactCommit` | [文档质量、映射与审校](engine-documentation-quality-and-mapping.md) |
| `lib/engine/contract.js` | 引擎结果与 blocker 契约；`stateIncomplete` 等以 `quality-gate` blocker 上报 | [引擎结果契约校验](engine-result-contract-validation.md) |
| `lib/change-set.js`、`lib/git-paths.js` | 四路变化集采集、路径规范化（`toPosix`） | [Wiki 文章、变更集与作业状态助手](wiki-article-change-set-and-job-state-helpers.md) |
| `tools/fsoft-engine/setup-env.sh` | `unhealthy` 建议的环境修复入口；按 `locked-requirements.txt` 以 `--no-deps` 落盘并 `pip check`、预下载 grammar | [构建、补丁与环境配置](build-patch-manifest-and-environment-configuration.md) |
| `lib/engine/python/*` | 上游协议入口、依赖图与模块树的文件名约定 | [FSoft 引擎 Python 运行时](fsoft-engine-python-runtime.md) |
| `package.json` / `cordis.patch.yml` | 插件版本与配置项：`nativeEnginePython`、`nativeEngineEntry`、`nativeEngineTimeoutMs` 等 | [共享平台与 Wiki 领域基础](shared-platform-and-wiki-domain-foundation.md) |

`package.json` 将 `tools/fsoft-engine/setup-env.sh`、`constraints.txt`、`locked-requirements.txt` 一并打包，`cordis.patch.yml` 则声明原生引擎需本机 Python 3.10+ 与闭合依赖环境、环境不闭合时以 `engine-deps` 明确失败。

---

## 7. 排障与不变量速查

| 现象 | 根因 | 证据字段 / 判据 | 处置 |
| --- | --- | --- | --- |
| 「模型突然不听话」、产物格式变化 | 引擎版本、Python 版本或上游源码 commit 漂移 | `engineLock.diffs`、`engine-lock.json` | 核对 `UPSTREAM_COMMIT` 与 `setup-env.sh`，确认后删锁重跑 |
| 首次运行依赖不闭合却照跑 | `compareLock` 在 `absent` 前吞掉 `pipCheckOk` | `doctor.status=unhealthy` | 按 advice 跑 `tools/fsoft-engine/setup-env.sh` |
| 每轮都在全量、又慢又贵 | 缺 `module_tree.json` / `metadata.json` / 依赖图、版本不符或 `forceFullReason` | `incremental.fallbackReason`、`stateMissing`、state.json | 检查 `_native-state/docs` 与 `graphFileName` 命中情况 |
| 中文仓库名每轮白退全量 | `graphFileName` 用 ASCII 正则误判图缺失 | `isUpdateEligible().missing` | 使用 `\p{L}`/`\p{N}` 对齐 Python `isalnum()` |
| 工程明明干净却一直判「有变化」 | `unconsumed` 里积了已删除且从未提交的死条目 | `incremental.dropped`、`notes` | `mergeUnconsumed` 按 git 可见集合丢弃死账 |
| 文章写了工作区内容，下轮漏变化 | 未提交改动未进快照，`metadata.commit_id` 指向 HEAD | `inc.workspaceSnapshot`、`report.baseline.consumedInput` | 检查 `createWorkspaceSnapshot` 的 error note 与 git 对象权限 |
| 索引里出现同一页两条链接 | 受管状态或原始树留档落在 `_` 非开头的 `.codewiki/` 子目录 | `cw index` 收录结果 | 固定使用 `.codewiki/_native-state/` 与仓库外留档目录 |
| 无变化的一轮仍产生提交 | `state.json` 的 `updatedAt` 每轮重写，或锁在 apply 之后直接写盘 | `apply.commit`、写集内容 | `stateFingerprint` 比较实质内容；锁经 `buildLockBody` 进写集 |
| 引擎报 `no_change` 但图内有未消化变化 | 受管旧图被污染 | `forceFullReason`、`blockers[].kind=incremental-fallback` | `isUpdateEligible` 强制下一轮全量重建，成功后字段自动清零 |

关键不变量汇总：

- 只有完整成功（`engine=done` + `gate.canAdvanceBaseline` + 状态完整 + 非漂移 + 非 idle）才采集并推进受管状态与基线。
- 状态目录首段必须以 `_` 开头；原始树留档必须在仓库外且与 `docsDir` 不嵌套。
- 水合是复制不是移动；`engine-lock.json` 与 `state.json` 必须和文章共享 pre-image、回滚与提交。
- 快照是真实可达但不挂 ref 的 commit，只用于对齐记账，**不得**当作已提交基线前移。
