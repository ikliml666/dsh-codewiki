---
title: 跨轮受管状态与工作区快照
type: module
source_files:
  - lib/engine/native-state.js
  - lib/engine/workspace-snapshot.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Production_and_FSoft_Engine_Runtime/FSoft_Engine_JS_Runtime/Native_Runtime_Lifecycle_and_Snapshot_State/Native_Runtime_Lifecycle_and_Snapshot_State_state_and_snapshot.md
---
# 跨轮受管状态与工作区快照

本页文档化 `lib/engine/native-state.js` 与 `lib/engine/workspace-snapshot.js` 两个模块：前者是 FSoft 原生引擎**跨轮增量的持久化底座**，后者把**未提交的四路工作区改动**合成一个真实但不挂 ref 的临时 commit，使引擎的记账与产物内容对齐。两者共同解决「增量退化成全量」与「变化悄悄丢失」两类问题，是 [Native_Runtime_Lifecycle_and_Snapshot_State](native-runtime-lifecycle-and-snapshot-state.md) 中 [编排层](native-runtime-lifecycle-and-snapshot-state-orchestration.md) 在 1.5 / 1.9 / 2.9 / 3.5 段直接调用的核心依赖。

环境与进程树见 [Native_Runtime_Lifecycle_and_Snapshot_State_env_and_process](native-runtime-lifecycle-and-snapshot-state-env-and-process.md)，产物的质量裁决与落地事务见 [Native_Output_Application_and_Quality_Gate](native-output-application-and-quality-gate.md)（含 [apply_plan](native-output-application-and-quality-gate-apply-plan.md) 与 [quality_gate](native-output-application-and-quality-gate-quality-gate.md)）。

## 1. 为什么必须有这一层

FSoft 的组件级增量（rung 3）不是「再跑一遍全量、然后挑几篇改」，它要读上一轮留下的**四样东西**才能算出「改了什么」：

| 上一轮产物 | 增量中的用途 | 缺失后果 |
| --- | --- | --- |
| `module_tree.json` | `_update_options()` 用它定位受影响的模块；`exists()` 为假直接返回 `None` | 整个增量退化成全量 |
| `temp/dependency_graphs/<repo>_dependency_graph.json` | `snapshot_old_graph()` 复制成 `*.prev.json` 交给 updater 做图 diff | 退全量 |
| `metadata.json` | `generation_info.commit_id` 是 updater 的 `old_commit`，也是质量门的 `artifactCommit` | 无法对齐基线 |
| 上一轮的文章 `.md` | updater 是**原地 patch**，页面不在就走 `missing_page` 重建 | 等于白退全量 |

这些文件原本都在引擎的 `docsDir` 里，而 `docsDir` 是每轮一个新 job id 的**临时目录**，轮与轮之间什么都不留。若不持久化它们，第二轮的 `_update_options()` 必然返回 `None`——这正是「每轮都在全量、又慢又贵，却一路绿到底」的根源。

第二类是**工作区记账错位**：FSoft 只从 `<old_commit>..<new_commit>` 取 diff，未提交改动不进 `update_record`；它读工作区文件（内容是对的），`metadata.json:generation_info.commit_id` 却只能写 HEAD。于是「文章写的是工作区内容、账却指向 HEAD」，下一轮拿 HEAD 当 `old_commit` 就会把这些改动漏掉。`workspace-snapshot.js` 用一棵含全部工作区改动的真实树解决对齐问题，`native-state.js` 的 `unconsumed` 机制则保证未提交路径在下一次变化集中不被遗忘。

### 1.1 模块职责边界

| 模块 | 负责 | 明确不做 |
| --- | --- | --- |
| `lib/engine/native-state.js` | 受管状态目录的读写、版本与完整性判定、水合/采集、增量凭据组装、`unconsumed` 合并、原始树留档 | 不执行 git、不决定终态、不直接写盘到仓库（产出 `{rel, content}` 写集项交给落地器） |
| `lib/engine/workspace-snapshot.js` | 通过独立 `GIT_INDEX_FILE` 造临时 commit、校验快照存在、缩短 sha | 不写任何 ref、不改 HEAD/真实 index/工作区、不参与基线裁决 |

```mermaid
flowchart TB
  subgraph ORCH["编排层 native-run.js"]
    ID["1.5 增量决议<br/>isUpdateEligible / mergeUnconsumed"]
    HY["水合 docsDir<br/>hydrateDocsDir / hasFrozenLeafPlan"]
    SN["1.9 工作区快照<br/>createWorkspaceSnapshot"]
    AR["2.9 原始树留档<br/>archiveDocsTree"]
    CP["3.5 状态采集<br/>captureDocsDir / buildStatePayload<br/>stateFileItem / stateFingerprint"]
  end

  subgraph THIS["本页范围"]
    NS["native-state.js"]
    WS["workspace-snapshot.js"]
  end

  subgraph EXT["协作模块"]
    CS["change-set.js<br/>collectChangeSet 四路变化集"]
    QG["quality-gate.js<br/>assessBaseline"]
    AP["apply-plan.js<br/>extraFiles / pruneRoots / pre-image / 提交"]
    MF["manifest.js<br/>buildLockBody 引擎锁"]
  end

  subgraph FS["磁盘"]
    ST[".codewiki/_native-state/<br/>state.json + docs/"]
    DD["临时 docsDir<br/>引擎产物工作区"]
    RAW["仓库外原始树留档"]
    OBJ[".git/objects<br/>无 ref 快照 commit"]
  end

  CS --> ID --> NS
  NS -->|"eligible / reason / state"| HY
  ST -->|"复制而非移动"| HY
  HY --> DD
  SN --> WS
  WS -->|"临时 commit sha"| OBJ
  SN -->|"consumedCommit / consumedInputCommit"| QG
  DD --> AR --> NS
  AR --> RAW
  QG --> CP --> NS
  NS -->|"state.json + 受管 docs 写集项<br/>extraFiles"| AP
  MF -->|"引擎锁写集项"| AP
  AP -->|"同 pre-image / 同回滚 / 同提交"| ST
  NS -->|"pruneRoots 裁剪根"| AP
```

## 2. `lib/engine/native-state.js`：跨轮受管状态

### 2.1 目录布局与常量

```javascript
export const NATIVE_STATE_VERSION = 1
export const NATIVE_STATE_DIR = '.codewiki/_native-state'
export const NATIVE_STATE_FILE = 'state.json'
export const STATE_REQUIRED_DOCS = Object.freeze(['module_tree.json', 'metadata.json'])
export const STATE_TEMP_FILES = Object.freeze([
  'temp/reference_index.json',
  'temp/artifact_index.json',
])
export const STATE_TEMP_DIRS = Object.freeze(['temp/dependency_graphs'])
```

**状态目录为什么以 `_` 开头**：`cw index`（`vendor/codewiki/src/main.rs:236-256`）用 `WalkDir` 递归整个 `.codewiki/`，收录所有 `.md` 且**只**跳过仓库相对路径以 `_` 开头的项。若把状态放在 `.codewiki/temp/native-state/`（首段 `temp` 不以 `_` 开头），持久化的原始文章会被收成**第二份**文章，同一页在索引里出现两条链接。因此状态必须放在 `.codewiki/_native-state/`：整棵子树首段就是 `_native-state`，`cw index` 自然跳过；落地器的「索引必须收录本次写的 `.md`」校验（`apply-plan.js` 的 `findArticlesMissingFromIndex`）同样带 `seg.startsWith('_')` 过滤，二者口径一致。

**仓库内布局**（`<stateDir>` 默认 `.codewiki/_native-state`）：

```text
.codewiki/_native-state/
├── state.json                       # 凭据：版本、已消费范围、pendingChanges、unconsumed、强制全量凭据
└── docs/                            # 水合源 / 采集目标的镜像根
    ├── module_tree.json             # 必需
    ├── metadata.json                # 必需
    ├── update_record.json           # 顶层 JSON（可选，生成信息）
    ├── **/*.md                      # 上一轮的全部文章（updater 原地 patch 的目标）
    └── temp/
        ├── reference_index.json     # 白名单
        ├── artifact_index.json      # 白名单
        └── dependency_graphs/
            └── <sanitize(repo)>_dependency_graph.json
```

`stateDocFiles(stateDir = NATIVE_STATE_DIR)` 返回 `{ rel, docRel }[]` 清单（相对仓库根的路径与相对 docsDir 的路径），覆盖 `STATE_REQUIRED_DOCS` 与 `STATE_TEMP_DIRS`，供审计与「哪些路径属于受管状态」的判据；`stateDocsDir(stateDir)` 返回 `<stateDir>/docs` 的绝对路径；内部 `absOf(root, rel)` 通过 `../git-paths.js` 的 `toPosix` 把 POSIX 相对路径拼到仓库根上，保证 Windows 路径分隔符一致。

### 2.2 文件准入：`isStateDocPath(rel)`

判据是「它是不是下一轮增量需要读的输入」，而不是「它在不在 docs 里」：

| 路径形态 | 是否进受管状态 | 理由 |
| --- | --- | --- |
| `*.md` | ✅ | 文章是 updater 原地 patch 的目标 |
| 顶层 `*.json`（`module_tree.json`、`metadata.json`、`first_module_tree.json`、`update_record.json` 等） | ✅ | 增量硬依赖与生成信息 |
| `temp/reference_index.json`、`temp/artifact_index.json` | ✅ | `STATE_TEMP_FILES` 白名单 |
| `temp/dependency_graphs/**` | ✅ | `STATE_TEMP_DIRS`，依赖图主文件 |
| `dsh_leaf_checkpoint.json*`、`dsh_leaf_plan.json*`、`dsh_leaf_progress.jsonl*` | ❌ | 引擎当轮续跑中间件，跨轮不读 |
| `*.prev.json` | ❌ | 只是 `snapshot_old_graph()` 从主图复制的临时副本，`graph_store.py` 每轮从主图重新生成，入库只让每轮多背一份全量图 |
| `temp/` 下其余中间件 | ❌ | 每轮都会重算，存进来会让下一轮水合把过期中间件当有效输入 |
| 其他子目录文件 | ✅ | hierarchical layout 可能把状态放进子目录 |

### 2.3 依赖图命名对齐：`graphFileName(repoRoot)`

```javascript
const base = path.basename(path.resolve(String(repoRoot ?? '.')))
const safe = base.replace(/[^\p{L}\p{N}]/gu, '_')
return `${safe}_dependency_graph.json`
```

引擎只会读 `<sanitize(仓库名)>_dependency_graph.json`，而 Python 侧 `graph_store.sanitize_repo_name` 用的是 Unicode 的 `c.isalnum()`——中文、日文字符原样保留（实测 `中文_空格_fixture_dependency_graph.json`）。因此 JS 侧必须用 `\p{L}` / `\p{N}` 而非 `[A-Za-z0-9]`；否则中文仓库名的图会被误判「缺失」，导致每轮白退全量。

### 2.4 凭据读取与增量资格判定

`readState(stateDir, repoRoot)` 是反序列化边界，**不信任磁盘残留、旧版本或手改过的 JSON**：

| `code` | 条件 | 返回 |
| --- | --- | --- |
| `absent` | `ENOENT` | `{ ok:false, code:'absent', state:null, reason:'还没有持久化状态（首次增量）' }` |
| `unreadable` | 其他读错误 | `{ ok:false, code:'unreadable', state:null, reason }` |
| `corrupt` | `JSON.parse` 失败或解析结果不是对象/是数组 | `{ ok:false, code:'corrupt', state:null, reason }` |
| `version` | `Number(parsed.stateVersion) !== NATIVE_STATE_VERSION` | `{ ok:false, code:'version', state:null, reason }` |
| `ok` | 通过检查 | `{ ok:true, code:'ok', state:parsed, reason:'' }` |

`readStateText(stateDir, repoRoot)` 返回 `state.json` 原始文本（不存在返回 `null`），供 `stateFingerprint` 做「内容未变就不重写」的字节比较。

`isUpdateEligible({ stateDir, repoRoot, baseCommit, engineVersion, headCommit })` 把每一个不可增量或需要提醒的原因**说出来**（进入 `reason` / `fallbackReason`），绝不「悄悄退全量」：

```mermaid
flowchart TD
  A["isUpdateEligible"] --> B["readState<br/>absent / unreadable / corrupt / version?"]
  B -->|"!ok"| F0["eligible:false<br/>reason = read.reason"]
  B -->|"ok"| C["检查 STATE_REQUIRED_DOCS<br/>与 temp/dependency_graphs/graphFileName"]
  C -->|"有缺失"| F1["eligible:false<br/>missing 列表 + reason"]
  C -->|"齐全"| D{"forceFullReason 非空?"}
  D -->|"是"| F2["eligible:false<br/>按凭据强制全量重建"]
  D -->|"否"| E{"recordedEngine !== engineVersion?"}
  E -->|"是"| F3["eligible:false<br/>旧图不再可比"]
  E -->|"否"| G{"consumedRange.baseCommit !== baseCommit?"}
  G -->|"是"| W["eligible:true<br/>reason: 以 cw 基线为准，未消费变化仍会并入"]
  G -->|"否"| OK["eligible:true, reason:''"]
```

注意几种语义区分：

- **基线不一致不是错误**：`recordedBase !== baseCommit` 时仍 `eligible: true`，只是留下可见理由（cw 基线可能被别的任务前移，以 cw 基线为准）。
- **强制全量凭据一次性**：`forceFullReason` 来自上一轮发现「引擎报 `no_change` 但图内源文件有未消化变化」的状态漂移；全量成功推进基线并重写 `state.json`（不传该参）后自动归零，不继承 `prev`。
- **引擎版本不同则不可比**：旧图/旧树是另一个版本的产物，diff 不可信。

### 2.5 水合、续跑现场与原始树留档

**`hydrateDocsDir({ stateDir, repoRoot, docsDir, overwrite = true })`**：在跑引擎**之前**，把仓库内的 `<stateDir>/docs` **复制**进临时 `docsDir`，返回 `{ hydrated, retained, skipped }`。复制而非移动是硬约束：源在仓库里受 git 管理、是下一轮的权威，目标在临时目录里被引擎就地改写；移动会让「本轮失败」直接毁掉下一轮的输入。`overwrite === false` 且目标文件已存在时，仅当目标是**非法 JSON** 才用源覆盖（并记入 `hydrated`），合法的记入 `retained`。源目录不存在直接返回三个空数组。单文件失败不中断，记入 `skipped`（`相对路径（errno）`）。

**`hasFrozenLeafPlan(docsDir)`**：检查 `docsDir/dsh_leaf_plan.json` 是否为 `version === 5` 且带对象 `plan`。有则说明 `docsDir` 是本轮中断现场而非残留目录，编排层据此保留现场续跑、跳过水合与清页；文件不存在返回 `false`，JSON 语法错误返回 `false`，其他异常照抛（不吞编程/IO 错误）。没有冻结计划时回退标准基线水合。

```mermaid
flowchart LR
  S["仓库内 .codewiki/_native-state/docs<br/>git 管理的权威基线"] -->|"hydrateDocsDir 复制"| D["临时 docsDir<br/>引擎就地改写"]
  D -->|"captureDocsDir 采集"| C["写集 extraFiles<br/>rel: .codewiki/_native-state/docs/..."]
  C -->|"apply-plan 同事务"| S
  D -->|"archiveDocsTree 留档<br/>仓库外 temp destDir"| R["原始树事实来源"]
```

**`archiveDocsTree({ docsDir, destDir })`**：把引擎产出的**整棵原始 docs 树**逐文件还原到仓库外的 `destDir`（事实来源，满足设计文档 L20「保留 FSoft 输出原始树」）。后续 gate / 状态采集 / 落地器裁剪与改写都在 `docsDir` 上就地消费原始产物，没有这份留档就无法回答「引擎到底给了什么」。关键约束与语义：

- `destDir` **绝不能放在仓库内**：`.codewiki/` 下任何非 `_` 开头的目录都会被 `cw index` 收成第二份文章；原始树留档必须去仓库外。
- **双向防嵌套**：`nested(src, dst) || nested(dst, src)` 直接返回 `ok:false` 并报错——嵌进去会把刚拷好的文件当源继续拷，反方向会让下一次留档读到上一轮旧副本；跨盘时 `path.relative` 返回绝对路径，用 `path.isAbsolute` 排除误判。
- **失败是证据不是产物**：缺参、目录重叠、源目录读不到/为空、建目录失败、全部文件拷贝失败都返回 `{ ok:false, dir:'', files:0, bytes:0, error }`；部分文件失败返回 `ok:true` 且带 `error` 摘要。调用方只记 note，**绝不让留档让一次编译失败**；统计 `bytes` 失败不影响留档成立。

### 2.6 状态采集与写集生成

**`captureDocsDir({ docsDir, stateDir = NATIVE_STATE_DIR })`** 返回 `{ files, captured, missing }`，其中 `files` 是 `{ rel, content }[]`（`rel` 相对**仓库根**，形如 `.codewiki/_native-state/docs/<docRel>`）:

1. 遍历 `listFiles(docsDir)`（递归、排序、POSIX 相对路径），用 `isStateDocPath(docRel)` 过滤。
2. 按 utf8 读取；发现 U+FFFD 说明原始字节不是合法 utf8，跳过并记入 `missing`，**不写入坏数据**。
3. 采集完单独校验硬依赖：凡 `STATE_REQUIRED_DOCS` 不在 `captured` 里，或 `captured` 中没有 `temp/dependency_graphs/` 下的文件，都追加进 `missing`（「引擎没有产出，下一轮将无法增量」）。

**`buildStatePayload({...})`** 组装 `state.json` 内容，字段与语义：

| 字段 | 语义 |
| --- | --- |
| `stateVersion` | `NATIVE_STATE_VERSION` |
| `repoRoot` | 仓库根审计记录 |
| `consumedRange` | `{ baseCommit, headCommit }`，本轮开始时「已消化到哪儿」的副本；权威是 `.codewiki/_meta.yaml:last_compiled_commit` |
| `pendingChanges` | 本轮引擎真正看见的四路变化（四路合一），路径经 `toPosix` 规整并限长（`committed` ≤2000，其余 ≤500，`reason` ≤1000） |
| `unconsumed` | 「已读进产物、但还没进任何 commit」的路径清单（≤2000），缺参时继承 `prev.unconsumed` |
| `engineVersion` | 引擎版本；缺省继承 `prev.engineVersion`，`isUpdateEligible` 用它判版本兼容 |
| `scope` / `effectiveScope` | 本轮请求的 scope 与实际生效的 scope（显式记下 `full` 回退） |
| `updateOutcome` | 引擎增量结局；`null` 表示沿用 prev，非 null 转字符串 |
| `fallbackReason` | 显式全量原因 |
| `forceFullReason` | 一次性强制全量指令；**不继承 prev**，仅本轮显式判定状态漂移时写入，下一轮成功写状态时不传即归零 |
| `missingRepair` | 「因产物缺页转过全量」的收敛凭据；`undefined` 沿用 prev，`null` 明确清除（缺口已补齐），避免同一批缺口反复全量修复却一直 partial |
| `notes` | 最近 20 条审计说明 |
| `updatedAt` | `at ?? new Date().toISOString()` |

**关键设计**：`state.json` **不记录本轮结局**，只记录「本轮开始时的已消费范围」与「本轮看见了哪些变化」。本轮结局的权威在 `.codewiki/_meta.yaml`，而 `state.json` 要在 apply 之前就落盘（与文章共享同一份 pre-image）。写成「本轮结局」就必须在 apply 之后再改一次文件，造出第二个提交且回滚语义分叉。未消费凭据因此成立：

- 本轮失败 → `_meta.yaml` 基线未前移（apply 回滚）→ 下一轮 change-set 仍从旧基线算起，`pendingChanges` 里的变化会重新出现（不丢）。
- 本轮成功 → `_meta.yaml` 基线前移 → 下一轮 change-set 起点随之更新；`pendingChanges` 仅作审计记录。

**`stateFileItem(payload, stateDir = NATIVE_STATE_DIR)`** 把 payload 序列化为带尾换行的写集项 `{ rel: '<stateDir>/state.json', content }`。

**`stateFingerprint(text)`** 去掉 `updatedAt` 与 `notes` 后对剩余对象做 `JSON.stringify`（解析失败退回原文，`null` 返回 `''`）。因为 `updatedAt` 每轮都变，照写会让无变化的一轮也产生真实提交；只有实质内容变了才写新时间戳。编排层据此在 `stateFingerprint(prevText) === stateFingerprint(item.content)` 时复用旧文本。

### 2.7 `mergeUnconsumed`：跨轮未消化变化的合并（纯函数）

问题背景：FSoft 读**工作区实际文件**构建新图，未提交改动确实会被引擎看见并写进文章；但 cw 基线（`_meta.yaml:last_compiled_commit`）推进的是 HEAD。于是「文章已覆盖未提交改动，基线却停在 HEAD」——下一轮 change-set 从新 HEAD 算起，那些未提交改动再也算不进变化集：文章与源码脱节而系统一路绿到底。

`mergeUnconsumed({ changeSet, prevUnconsumed })` 的求解步骤：

1. `pendingNow` = `staged ∪ unstaged ∪ untracked` 的路径：四路中「还没进 commit」的部分一律算未消费（`committed` 里的路径本轮已进 commit，无需携带）。
2. `committedNow` = `committed` 中所有 `path` 与 `from`（改名两端）。
3. `seenNow` = `committedNow ∪ pendingNow ∪ deleted ∪ renamed(path/from)`：本轮 git 能看见的全部路径。
4. 遍历 `prevUnconsumed`（兼容字符串路径与 `{path, from}` 对象）：出现在 `committedNow` → `consumedNow`；仍在 `seenNow` → `stillUnconsumed`；否则 → `dropped`。
   - **死条目清理的依据**：文件被删且从未提交过，永远进不了 `committed`，按纯「只有 committed 才算消化」会被永久携带。真机上曾积了 37 条 `.dsh-ops/panel/*.json`、6 条 `.diag-tmp/*`，导致工作区明明干净却每轮都判「有变化」跑完整一轮。判据是「git 看不见」，因此被 `.gitignore` 忽略的文件也会被有意丢弃——用户已声明它不是仓库内容，携带它等于保证 `idleRound` 永不成立。
5. `unconsumed = uniqueSorted(stillUnconsumed ∪ pendingNow)`；`effectiveChanges = uniqueSorted(changeSet.sourceChanges ∪ unconsumed)`。

返回 `{ unconsumed, consumedNow, dropped, effectiveChanges, carried }`，其中 `carried = stillUnconsumed.length`。「移出 `unconsumed` 的那一刻」就是未提交变化真正被提交消费（出现在 `git diff base..HEAD`）的时刻。

```mermaid
flowchart TD
  A["collectChangeSet 四路<br/>committed / staged / unstaged / untracked"] --> P["pendingNow = staged ∪ unstaged ∪ untracked"]
  A --> C["committedNow = committed 的 path 与 from"]
  A --> S["seenNow = committed ∪ pending ∪ deleted ∪ renamed"]
  U["prevUnconsumed（上一轮 state.json）"] --> D{"逐条判定"}
  C --> D
  S --> D
  D -->|"在 committedNow"| DC["consumedNow<br/>消费成立，移出"]
  D -->|"仅在 seenNow"| DU["stillUnconsumed<br/>继续携带"]
  D -->|"git 看不见"| DD["dropped<br/>死条目清理"]
  DU --> M["unconsumed = stillUnconsumed ∪ pendingNow"]
  P --> M
  A --> E["sourceChanges"]
  M --> EC["effectiveChanges = sourceChanges ∪ unconsumed<br/>引擎与质量门据此判断消化了什么"]
```

### 2.8 三条不变量

1. **只有「完整成功」才能 consume**：`persistState` 要求 `engineOutcome === 'done' && report.canAdvanceBaseline === true && !noChangeDrift && !idleRound` 且 `captureDocsDir` 无 `missing`；`partial` / `failed` / `cancelled` 一律不推进，否则未消化的变化会被当成已消化。
2. **状态不完整就显式 full**：缺图 / 缺 `module_tree.json` / 版本不符 / 基线不可达 → `isUpdateEligible` 返回 `false` 并在 `fallbackReason`（及 `state.json`）留下原因，绝不假装 clean。
3. **水合是复制而不是移动**：源状态目录在仓库里（受 git 管理），`docsDir` 在临时目录；任何一侧被写坏都不影响另一侧。

更进一步，**状态文件与文章走同一个 pre-image、同一次回滚、同一个自动提交**（`apply-plan.js` 的 `extraFiles`，配合 `pruneRoots` 裁剪过期状态文件），因此「图 / 模块树 / metadata / `update_record` / `state.json` / 引擎锁与文章同事务」不是约定，而是结构。

## 3. `lib/engine/workspace-snapshot.js`：工作区快照

### 3.1 设计原理

用**独立 index 文件**（`GIT_INDEX_FILE`）走 `read-tree → add -A → write-tree → commit-tree`，得到一个含全部工作区改动的树对象，parent 指向 HEAD，**不写任何 ref**：

- 用户的分支、HEAD、工作区、真实 index 一个字节都不动；
- 得到的 sha 是真实可达 commit（对象落在 `.git/objects`，可被 `git cat-file` 校验），引擎写进 `metadata.json:generation_info.commit_id` 后，下一轮能拿它做 `old_commit`；
- 它不挂在任何 ref 上，因此**不能**作为已提交基线推进（gc 后自然消失）。

质量门 `assessBaseline` 接收 `consumedInputCommit: snapshot.sha` 与 `inputCommit: changeSet.headCommit` 后，若 `artifactCommit === consumed` 就把脏工作区记为 `consumedInput` 而非 `uncommitted-input` 缺陷；但这只解掉「产物对应哪个状态」的对齐，**快照不是仓库历史里的提交**，`cw` 的基线仍记成 HEAD，未提交改动的连续性靠 `native-state` 的 `unconsumed` 携带。详见 [quality_gate](native-output-application-and-quality-gate-quality-gate.md)。

### 3.2 `createWorkspaceSnapshot({ repoRoot, changeSet })`

返回 `{ ok, sha, parent, files, skipped, error }`。失败语义：一律 `ok:false + error`，调用方退回「用 HEAD 记账」的旧行为并记 note，**绝不因为造不出快照就让一次编译失败**。

| 步骤 | 实现 | 失败/边界处理 |
| --- | --- | --- |
| 0. 参数与脏判断 | `path.resolve(repoRoot)`；统计 `staged + unstaged + untracked` 条数 | 缺 `repoRoot` → `fail('需要 repoRoot')`；`changeSet` 存在且三项全 0 → `ok:false, error:'工作区没有未提交改动，无需快照'`（HEAD 本身即准确对应关系，不造多余 commit） |
| 1. 读 HEAD | `gitWith(root, {}, ['rev-parse', 'HEAD'])` | 失败或空输出 → `fail('读 HEAD 失败 / 没有输出')` |
| 2. 隔离 index | `fs.mkdtempSync(os.tmpdir()/cw-snapshot-)`，`GIT_INDEX_FILE` 指向其中 `index` | `finally` 中 `fs.rmSync(tmpDir, { recursive:true, force:true })`；清不掉不影响结果 |
| 3. 建树 | `read-tree <parent>` → `add -A -- .` → `write-tree` | `-A` 覆盖新增/删除/改名；`-- .` 限定防止 CWD 设在子目录时漏掉其他路径；`write-tree` 空输出 → `fail` |
| 4. 造 commit | `commit-tree <tree> -p <parent> -m '...'`（临时 `-c user.name=dsh-codewiki -c user.email=dsh-codewiki@localhost`，不写 ref） | 返回必须是 `/^[0-9a-f]{40}$/`，否则 `fail` |
| 5. 统计文件数 | `git diff --name-only -M <parent>..<sha>` 行数 | 仅供人读的证据，统计失败不影响快照成立；`skipped` 恒为 `[]` |

`gitWith(cwd, env, args)` 是内部同步执行器：`execFileSync('git', args, { cwd, encoding:'utf8', stdio:['ignore','pipe','pipe'], maxBuffer: 64MB, env: { ...process.env, ...env } })`，返回去空字符串。

**`snapshotExists({ repoRoot, sha })`**：校验 `sha` 为 40 位十六进制后用 `git cat-file -t <sha>` 判断是否为 `commit`，仅供测试与排障，不参与裁决。

**`shortSha = (sha) => toPosix(String(sha ?? '')).slice(0, 12)`**：日志/note 中显示前缀，经 `toPosix` 规整。

```mermaid
sequenceDiagram
  participant NR as "native-run.js"
  participant CS as "change-set.js"
  participant WS as "workspace-snapshot.js"
  participant GIT as "git（独立 GIT_INDEX_FILE）"
  participant QG as "quality-gate.js"
  participant AP as "apply-plan.js"

  NR->>CS: "collectChangeSet(root, baseCommit)"
  CS-->>NR: "committed / staged / unstaged / untracked"
  NR->>WS: "createWorkspaceSnapshot({ repoRoot, changeSet })"
  opt "staged + unstaged + untracked === 0"
    WS-->>NR: "ok:false（无需快照）"
  end
  WS->>GIT: "rev-parse HEAD → parent"
  WS->>GIT: "read-tree parent → add -A -- . → write-tree"
  GIT-->>WS: "tree sha"
  WS->>GIT: "commit-tree tree -p parent（不写 ref）"
  GIT-->>WS: "40 位 commit sha"
  WS-->>NR: "{ ok:true, sha, parent, files }"
  NR->>NR: "consumedCommit = snapshot.ok ? snapshot.sha : changeSet.headCommit"
  NR->>QG: "gateNativeOutput(consumedInputCommit, inputCommit)"
  QG-->>NR: "consumedInput / 无 uncommitted-input 缺陷"
  NR->>AP: "applyNativeOutput(advanceBaseline, extraFiles)"
  AP-->>NR: "基线推进到 HEAD，与文章同事务提交"
```

## 4. 端到端状态流转与失败语义

```mermaid
flowchart TD
  S["一轮编译开始"] --> E1["readState + isUpdateEligible<br/>（版本 / 必需文档 / 图 / forceFullReason）"]
  E1 -->|"eligible 且非显式 full"| H["hydrateDocsDir<br/>复制 _native-state/docs → 临时 docsDir"]
  E1 -->|"not eligible"| FU["resolution = full<br/>fallbackReason 留痕"]
  H -->|"水合为空"| FU
  H --> U["action = update<br/>引擎按 rung 3 增量"]
  FU --> G["action = generate<br/>全量编译"]
  U --> SN["createWorkspaceSnapshot<br/>→ consumedCommit"]
  G --> SN
  SN --> EN["引擎产出 docsDir<br/>→ archiveDocsTree 仓库外留档<br/>→ gateNativeOutput"]
  EN --> CAP["captureDocsDir + buildStatePayload<br/>+ stateFileItem / stateFingerprint"]
  CAP --> P{"完整成功?<br/>done && canAdvanceBaseline<br/>&& !noChangeDrift && !idleRound<br/>&& capture 无 missing"}
  P -->|"是"| AP1["extraFiles 并入 apply<br/>基线推进 + state.json 与文章同事务提交"]
  P -->|"否"| AP2["不 consume：不写 state.json / 不裁剪<br/>仅交付合格文章，基线不推进"]
  AP1 --> NEXT["下一轮：<br/>meta 基线前移 + unconsumed 按 committed 消账"]
  AP2 --> NEXT2["下一轮：<br/>从旧基线重算，未消化变化全部重现"]
```

**关键失败口径**：

| 情形 | 处置 |
| --- | --- |
| 状态缺失 / 损坏 / 版本不符 / 缺必需文档或图 / `forceFullReason` | `isUpdateEligible` 返回 `false`，`fallbackReason` 进入 `inc` 与 `state.json`，显式全量 |
| `state.json` 指纹相同（仅 `updatedAt` / `notes` 变化） | 复用旧文本，避免无变化轮产生真实提交 |
| `noChangeDrift`（引擎报 `no_change` 但图内源文件有组件差异） | 只持久化 `forceFullReason`，**不碰被污染的 `_native-state/docs/`**；下一轮强制全量重建 |
| `captureDocsDir` 有 `missing`（含非 utf8 文件、硬依赖缺失） | `stateIncomplete` → 保留上一轮状态、不裁剪、不推进基线，终态降级 `partial` 并追加 `quality-gate` blocker |
| `partial` / `failed` / `cancelled` 轮 | `_native-state` 与已提交基线 commit 保持逐字节一致，未消化变化留到下一轮 |
| 工作区快照造不出 | `ok:false + error`，退回 HEAD 记账并记 note，编译照常进行；质量门在缺少 `consumedInputCommit` 时仍按 HEAD 判 `uncommitted-input` |
| 原始树留档失败 | 仅记 note，不让编译失败（留档是证据不是产物） |

## 5. 与编排层、质量门和落地器的集成

编排层 `native-run.js` 的调用顺序（详见 [Native_Runtime_Lifecycle_and_Snapshot_State_orchestration](native-runtime-lifecycle-and-snapshot-state-orchestration.md)）：

1. **1.5 增量决议**：`readState` → `collectChangeSet` → `mergeUnconsumed` → `isUpdateEligible`，产出 `resolution` 与 `inc` 证据；`deps.stateDir` 默认 `NATIVE_STATE_DIR`。
2. **水合 / 续跑**：`hydrateDocsDir` 把受管状态复制进独立 `docsDir`；`resume` 时先查 `hasFrozenLeafPlan(docsDir)`。水合结果为空退全量。
3. **1.9 工作区快照**：`deps.snapshot` 默认 `createWorkspaceSnapshot`，传 `false` 可关闭；结果记为 `inc.workspaceSnapshot` / `inc.consumedCommit`，并作为 `consumedCommit` 下发到引擎 payload 的 `commitId`（落进 `metadata.json:generation_info.commit_id`）。
4. **2.9 原始树留档**：`deps.rawTreeRoot` 配置时调用 `archiveDocsTree({ docsDir: outDocsDir, destDir })`，失败仅记 note。
5. **2.6 质量门**：`consumedInputCommit: snapshot.sha`（仅快照成立时传）、`inputCommit: changeSet.headCommit`；`report.baseline.consumedInput.paths` 非空时落 note 说明本轮吞下的未提交改动。
6. **3.5 状态采集**：`captureDocsDir` → `buildStatePayload` → `stateFileItem` → `stateFingerprint` 去重；与 [manifest.js 的 `buildLockBody`](native-runtime-lifecycle-and-snapshot-state-env-and-process.md)、[TechDocs 站点文件](fsoft-engine-js-runtime.md) 等一并作为 `extraFiles`，`pruneRoots` 传 `stateDir` 让落地器裁剪本轮未产出的过期状态文件。
7. **4. 落地器**：`applyNativeOutput` 以文章 + `extraFiles` 为同一份写集，共享 pre-image、索引失败/基线失败时整体回滚、自动提交时进同一个 commit；`noChanges` 的 `idle` 轮一件都不写。见 [apply_plan](native-output-application-and-quality-gate-apply-plan.md)。

## 6. 配置、运行依赖与排障

- `package.json` 声明 `node >=24.9.0`、ESM（`"type": "module"`）与 `dsh >=0.2.0-rc.0 <0.5.0-0`；`native-state.js` 依赖 Node 24 的 Unicode 属性正则 `\p{L}` / `\p{N}` 与 `node:fs` / `node:path`，`workspace-snapshot.js` 依赖系统 `git`（包括 `commit-tree`、`GIT_INDEX_FILE` 支持）。打包与配置见 [Build,_Packaging,_and_Configuration](build-packaging-and-configuration.md)。
- 引擎侧的 `docsDir` 目录与 `_update_options()` rung 3 增量见 [FSoft_Engine_Python_Runtime](fsoft-engine-python-runtime.md)；`cw index` 对 `_` 开头路径的跳过规则由 [Build,_Packaging,_and_Configuration](build-packaging-and-configuration.md) 中的 `bin/cw` 提供，是状态目录命名不可更改的外部约束。
- **排障清单**：
  - 每轮都是 `generate` / 全量 → 看 `inc.fallbackReason` 与 `state.json` 的 `missing` / `forceFullReason` / `engineVersion`；中文仓库名重点核对 `graphFileName` 产出的图文件名与 `.codewiki/_native-state/docs/temp/dependency_graphs/` 实际文件是否一致。
  - 索引里同一页出现两条链接 → 检查受管状态或原始树留档是否落到了 `.codewiki/` 下非 `_` 开头的目录。
  - 工作区脏却报 `uncommitted-input` / 基线不推进 → 检查 `createWorkspaceSnapshot` 的 `error` 与 `gate` 的 `consumedInputCommit` 是否等于 `metadata.generation_info.commit_id`。
  - 文章与源码脱节 → 查 `state.json` 的 `unconsumed` 是否按预期携带、是否被 `dropped`（git 看不见或被 `.gitignore` 忽略），以及 `effectiveChanges` 是否包含了这些路径。
  - 永远推不动基线 / 反复全量修缺页 → 检查 `missingRepair` 收敛凭据与 `stateFingerprint` 去重是否生效。
