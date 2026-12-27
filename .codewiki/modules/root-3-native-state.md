---
title: 原生引擎跨轮受管状态（native-state）
type: module
source_files:
  - lib/engine/native-state.js
tags: []
generated_by: fsoft-native
fsoft_page: root_3/root_3_native_state.md
---
# 原生引擎跨轮受管状态（native-state）

`root_3_native_state` 对应 `lib/engine/native-state.js`，是 FSoft 原生引擎**组件级增量**能够跨编译轮次成立的持久化底座。它把引擎上一轮留下的「模块树、依赖图、元数据、文章、增量凭据」从临时产物目录搬运到仓库内受版本管理的目录，并在下一轮把它们水合回引擎工作目录；同时负责组装 `state.json` 凭据、判定增量是否可用、以及合并跨轮「未消化变化」。

本模块是 `root_3` 分组的一部分，同组还包含 LLM 桥接（[root_3_openai_bridge.md](root-3-openai-bridge.md)）、产物收集（[root_3_output.md](root-3-output.md)）与运行时控制（[root_3_runtime_control.md](root-3-runtime-control.md)）。

---

## 1. 为什么需要这一层

FSoft 的组件级增量（rung 3）不是「再跑一遍全量、然后挑几篇改」，而是要读上一轮留下的四样东西才能算出「改了什么」：

1. `module_tree.json` —— 上一轮的模块树；`_update_options()` 里 `exists()` 为假就直接返回 `None`，整个增量退化成全量；
2. `temp/dependency_graphs/<repo>_dependency_graph.json` —— 上一轮的依赖图；`snapshot_old_graph()` 把它复制成 `*.prev.json` 再做图 diff；
3. `metadata.json` —— 上一轮生成信息；`generation_info.commit_id` 是 updater 的 `old_commit`，也是质量门的 `artifactCommit`；
4. 上一轮的文章 —— updater 是**原地 patch**，页面不在就要走 `missing_page` 重建，等于白退全量。

这些文件本位于引擎的 docs 输出目录，而该目录是**每轮一个新 job id 的临时目录**，轮与轮之间什么都不留。若不持久化它们，第二轮必然退全量——这正是「每轮都在全量、又慢又贵，却一路绿到底」的根源。

本模块通过把受管状态落进仓库内的 `.codewiki/_native-state/`，让「增量」跨轮成立，并让「图 / 模块树 / metadata / update_record 与文章同事务」成为结构保证而非约定。

---

## 2. 架构与组件关系

```mermaid
flowchart TD
    subgraph NativeRun["原生执行器（root_2/root_2_native_run）"]
        NOR["runNativeJob"]
    end
    subgraph State["native-state.js（本模块）"]
        IUE["isUpdateEligible"]
        HYD["hydrateDocsDir"]
        ARC["archiveDocsTree"]
        CAP["captureDocsDir"]
        MUC["mergeUnconsumed"]
        BSP["buildStatePayload"]
        SFI["stateFileItem / stateFingerprint"]
        RD["readState / readStateText"]
        DOC["stateDocFiles / isStateDocPath / graphFileName / stateDocsDir"]
    end
    subgraph Engine["引擎通道（root / root_3）"]
        ENG["runEngine（client.js）"]
        QG["gateNativeOutput（root_5）"]
    end
    subgraph Apply["落地事务（root / apply-plan.js）"]
        AP["applyNativeOutput"]
    end
    DISK[("仓库 .codewiki/_native-state/docs + state.json")]
    TMP[("临时 docsDir（每轮新 job id）")]
    RAW[("仓库外 rawTreeRoot 留档")]
    CS["collectChangeSet（root / change-set.js）"]
    META[(".codewiki/_meta.yaml:last_compiled_commit")]

    NOR --> IUE
    IUE --> RD
    IUE --> DOC
    IUE -.决定 full/update.-> NOR
    NOR --> HYD
    DISK -->|复制水合| HYD
    HYD --> TMP
    NOR --> ARC
    TMP -->|原始整树留档| ARC
    ARC --> RAW
    NOR --> ENG
    ENG --> TMP
    TMP --> QG
    QG --> AP
    CS --> MUC
    MUC --> BSP
    TMP --> CAP
    CAP --> BSP
    RD --> BSP
    BSP --> SFI
    SFI -->|extraFiles| AP
    AP -->|同事务提交| DISK
    AP -->|推进| META
```

### 2.1 在系统中的位置

- **上游**：由原生执行器 `runNativeJob`（见 [root_2/root_2_native_run.md](root-2-native-run.md)，经 `index.js::createJobService` 调度，见 [index.js.md](index-js.md)）在每轮编译的不同阶段调用。
- **输入**：`lib/git-paths.js::toPosix`（见 [root_5.md](root-5.md)）做路径归一化；`lib/change-set.js::collect`（见 [root.md](root.md)）提供四路变化集。
- **输出**：最终以 `extraFiles` 形式交给出库落地器 `applyNativeOutput`（见 [root.md](root.md)），与文章共用同一份 pre-image、同一次回滚、同一个自动提交。
- **旁支**：引擎原始整树留档写到仓库外临时目录，作为「事实来源」证据（设计文档 L20）。

---

## 3. 目录布局与状态文件

### 3.1 状态目录为什么以 `_` 开头

`cw index`（`vendor/codewiki/src/main.rs:236-256`）会 `WalkDir` 递归整个 `.codewiki/`，收录所有 `.md` 且**只**跳过仓库相对路径以 `_` 开头的项。若把状态放在 `.codewiki/temp/native-state/`（首段 `temp` 不以 `_` 开头），持久化的原始文章会被 `cw index` 收成**第二份**文章——同一页在索引里出现两条链接。

因此状态目录必须是 `.codewiki/_native-state/`：整棵子树首段就是 `_native-state`，`cw index` 自然跳过；落地器的「索引必须收录本次写的 `.md`」校验也带同样的过滤（`apply-plan.js` 的 `findArticlesMissingFromIndex` 里 `seg.startsWith('_')`）。

### 3.2 布局与常量

| 常量 | 值 | 含义 |
| --- | --- | --- |
| `NATIVE_STATE_VERSION` | `1` | `state.json` 结构版本，不匹配即退全量 |
| `NATIVE_STATE_DIR` | `.codewiki/_native-state` | 仓库相对、POSIX 的受管状态目录 |
| `NATIVE_STATE_FILE` | `state.json` | 增量凭据文件 |
| `STATE_REQUIRED_DOCS` | `['module_tree.json', 'metadata.json']` | 引擎增量硬依赖，缺任一退全量 |
| `STATE_TEMP_FILES` | `['temp/reference_index.json', 'temp/artifact_index.json']` | 需跨轮保留的单个 `temp/` 文件 |
| `STATE_TEMP_DIRS` | `['temp/dependency_graphs']` | 需跨轮保留的 `temp/` 目录 |

状态文档复制到 `<stateDir>/docs`（由 `stateDocsDir()` 给出），布局与引擎 docs 目录一致：

```text
.codewiki/_native-state/
├── state.json                         # 增量凭据（版本、范围、变化、未消费账）
└── docs/
    ├── module_tree.json               # 硬依赖
    ├── metadata.json                  # 硬依赖
    ├── <...>.md                       # 上一轮文章（updater 原地 patch 目标）
    ├── temp/
    │   ├── reference_index.json
    │   ├── artifact_index.json
    │   └── dependency_graphs/
    │       └── <repo>_dependency_graph.json
    └── <其他子目录中的状态文件>
```

### 3.3 三条不变量

1. **只有「完整成功」才允许把本轮采集到的状态写成下一轮基线（consume）**；partial / failed / cancelled 一律不推进，否则未消化的变化会被当成已消化。
2. **状态不完整（缺图 / 缺 module_tree / 版本不符 / 基线不可达）→ 显式 full**，并在 `state.json` 里留下 `fallbackReason`；绝不假装 clean。
3. **水合是复制而不是移动**：源状态目录在仓库里（受 git 管理），docsDir 在临时目录（引擎写盘目标）。任一侧被写坏都不影响另一侧。

---

## 4. 核心 API 参考

### 4.1 判定与读取

#### `isUpdateEligible({ stateDir, repoRoot, baseCommit, engineVersion, headCommit })`

判断「能不能走真实增量」，返回 `{eligible, reason, state, missing}`。逐项检查并把每个不可增量原因**说出来**（进 `fallbackReason`），因为「悄悄退全量」会让人误以为增量生效：

1. `readState()` 失败 → 不可增量（首次增量、不可读、损坏、版本不符）；
2. `STATE_REQUIRED_DOCS` 中任一缺失 → 不可增量；
3. 按当前仓库名计算的依赖图缺失 → 不可增量；
4. 上一轮留下了非空的 `forceFullReason` 凭据（增量状态漂移：引擎报 `no_change` 但图内源文件有未消化变化）→ 不可增量，按凭据强制全量重建；全量成功推进基线并重写 `state.json` 后该字段自动清零；
5. 引擎版本从旧值变为新值 → 旧图不可比，不可增量；
6. 持久化基线 `consumedRange.baseCommit` 与本次 cw 基线不同 → **仍可增量**（以 cw 基线为准），但返回 `reason` 说明「未消费变化仍会并入」。

#### `readState(stateDir, repoRoot)`

读 `state.json` 并把反序列化边界上的对象**当作不可信输入检查**：文件不存在（`absent`）、不可读（`unreadable`）、非法 JSON（`corrupt`）、非对象（`corrupt`）、`stateVersion !== NATIVE_STATE_VERSION`（`version`）。返回 `{ok, code, state, reason}`。磁盘残留、旧版本、手改过的 JSON 都走这里，坏掉即由调用方退全量。

#### `readStateText(stateDir, repoRoot)`

读 `state.json` 原始文本，用于「内容未变就不重写」的字节比较；读不到返回 `null`。

### 4.2 水合、采集与留档

#### `hydrateDocsDir({ stateDir, repoRoot, docsDir, overwrite })`

跑引擎**之前**，把受管状态从仓库**复制**进引擎的 docs 目录。返回 `{hydrated, retained, skipped}`。

- 复制而非移动：源在仓库里受 git 管理，是下一轮的权威；目标在临时目录，引擎会在上面就地改写。移动会让「这一轮失败」直接毁掉下一轮的输入。
- `overwrite=false` 时保留目标已存在文件；对目标 `.json` 做一次 `JSON.parse` 探测，坏掉才用源覆盖。

#### `captureDocsDir({ docsDir, stateDir })`

把引擎 docs 目录里的状态**采集**成「下一轮的原始状态」写集，返回 `{files, captured, missing}`，其中 `files` 是 `{rel, content}` 列表（`rel` 相对仓库根），可直接交给落地器当 `extraFiles`。

- 过滤判据是 `isStateDocPath()`——「是不是下一轮增量需要读的输入」，而非「在不在 docs 里」；
- 文本按 utf8 读、utf8 写；含 U+FFFD 的非 utf8 文件跳过并记入 `missing`，避免写回坏数据；
- `STATE_REQUIRED_DOCS` 与 `temp/dependency_graphs/` 缺失会单独报出「下一轮将无法增量」。

#### `isStateDocPath(rel)`

判断一份 docs 文件是否进受管状态：

- 排除 `dsh_leaf_checkpoint.json` 及其 `.` 后缀文件；
- 排除 `*.prev.json`：它们只是引擎当轮 `snapshot_old_graph` 从主图复制的临时副本，跨轮从不读（`graph_store.py` 每次跑都从主图重新生成），入库只让每轮多背一份全量图；
- 所有 `.md`（文章）→ 纳入；
- `temp/` 下只有白名单文件（`reference_index.json`、`artifact_index.json`）与 `temp/dependency_graphs/` 子目录 → 纳入，其余 `temp/` 中间件排除；
- 其他子目录里的文件（hierarchical layout 可能把状态放进子目录）→ 纳入；
- 顶层 `.json`（`module_tree` / `first_module_tree` / `metadata` / `update_record`）→ 纳入。

#### `archiveDocsTree({ docsDir, destDir })`

把引擎产出的**整棵原始 docs 树**完整复制到仓库外独立目录留档（事实来源），返回 `{ok, dir, files, bytes, error?}`。

- 留档位置**绝不能在仓库内**（`.codewiki/` 下任何非 `_` 开头目录都会被 `cw index` 收成文章），`destDir` 必须是仓库外临时目录；
- 双向检查源与目标互不嵌套（跨盘时 `path.relative` 返回绝对路径，用 `isAbsolute` 排除）；
- 留档是**证据**不是产物：失败返回 `ok:false + error`，由调用方记 note，绝不能让它让一次编译失败。

#### `graphFileName(repoRoot)`

依赖图文件名，对齐 Python `graph_store.sanitize_repo_name` / `graph_file_path`。用 `/[^\p{L}\p{N}]/gu` 把非 Unicode 字母数字替换为 `_`——Python 的 `c.isalnum()` 会保留中文/日文字符，若用 `[A-Za-z0-9]` 会把中文仓库名的图判成「缺失」而每轮白退全量。

### 4.3 凭据组装与合并

#### `buildStatePayload({...})`

组装 `state.json` 内容（下一轮凭据）。关键设计：**本文件不记录本轮结局**，只记录「本轮开始时的已消费范围」与「本轮看见了哪些变化」。理由是基线推进的权威在 `.codewiki/_meta.yaml`，而 `state.json` 要在 apply 之前落盘（与文章同一份 pre-image）；写成「本轮结局」就必须在 apply 之后再改一次文件，会造出第二个提交且回滚语义分叉。

字段摘要：

| 字段 | 含义 |
| --- | --- |
| `stateVersion` | 固定为 `NATIVE_STATE_VERSION` |
| `repoRoot` | 仓库根路径 |
| `consumedRange` | `{baseCommit, headCommit}`，本轮开始时已消化到的位置（权威是 `_meta.yaml`） |
| `pendingChanges` | 本轮引擎看见的四路变化，含 `committed/staged/unstaged/untracked/deleted/renamed/reason`（带截断上限） |
| `unconsumed` | 「已读进产物、但还没进任何 commit」的路径，下一轮无条件并入变化集 |
| `engineVersion` | 引擎版本，用于版本兼容检查 |
| `scope` / `effectiveScope` | 本轮请求的 scope 与实际生效的 scope（显式记下 full 回退） |
| `updateOutcome` | 引擎自报的增量结局（null = 非 update 轮） |
| `fallbackReason` | 退全量的显式原因 |
| `forceFullReason` | 一次性强制全量指令：**不继承 `prev`**，只有本轮显式判定状态漂移时才写入；下一轮全量成功写状态时不传此参，自动归零 |
| `missingRepair` | 「因产物缺页转过全量」的凭据，避免同一批缺口反复重跑全量；`undefined` 沿用上一轮，`null` 明确清除 |
| `notes` | 最近 20 条审计备注 |
| `updatedAt` | ISO 时间戳 |

#### `stateFileItem(payload, stateDir)`

把 `state.json` 内容作为一条写集项 `{rel, content}` 返回，交给落地器当 `extraFiles`（`content` 为 `JSON.stringify(payload, null, 2)` + 换行）。

#### `stateFingerprint(text)`

计算 `state.json` 的「实质内容」指纹（去掉 `updatedAt` 与 `notes`）。因为 `updatedAt` 每轮都变，若照写，无变化的一轮也会产生一次真实提交；只有实质内容变了才写新时间戳。解析失败时退回原文。

#### `stateDocFiles(stateDir = NATIVE_STATE_DIR)`

返回状态文件的仓库相对路径清单 `{rel, docRel}[]`，供审计与「哪些路径属于受管状态」的判据：包含 `STATE_REQUIRED_DOCS` 与 `STATE_TEMP_DIRS`。这是本模块在模块树中登记的核心组件。

### 4.4 跨轮未消化变化合并

#### `mergeUnconsumed({ changeSet, prevUnconsumed })`

纯函数，返回 `{unconsumed, consumedNow, dropped, effectiveChanges, carried}`。

它要消灭的「第二类丢变化」：FSoft 组件级增量读的是工作区实际文件构建的新图，未提交改动确实会被引擎看见并写进文章；但 cw 基线推进的是 HEAD。于是「文章已覆盖未提交改动、基线却停在 HEAD」——下一轮从新 HEAD 算变化集时，那些未提交改动就再也算不进去，文章与源码脱节却一路绿到底。

合并规则：

- `pendingNow` = 本轮 `staged ∪ unstaged ∪ untracked`（还没进 commit，一律算未消费）；
- `committedNow` = 本轮 `committed` 的 `path` 与 `from`（旧账只有出现在 committed 才算被提交消化）；
- `seenNow` = 四路全部路径；不在其中的旧账是**死条目**（文件被删且从未提交，或被 `.gitignore` 忽略），丢弃，否则 `idleRound` 永远不成立、永久白跑；
- `consumedNow` / `stillUnconsumed` / `dropped` 由上轮每条旧账与上述集合比对得出；
- `unconsumed = stillUnconsumed ∪ pendingNow`（去重排序）；
- `effectiveChanges = changeSet.sourceChanges ∪ unconsumed`，引擎与门按它判断「消化了什么」；
- `carried` = 本轮继续携带的旧账条数。

---

## 5. 关键流程

### 5.1 跨轮状态生命周期

```mermaid
sequenceDiagram
    participant NR as runNativeJob
    participant ST as native-state.js
    participant DSK as 仓库受管状态
    participant TMP as 临时 docsDir
    participant ENG as runEngine
    participant QG as gateNativeOutput
    participant AP as applyNativeOutput

    NR->>ST: isUpdateEligible(baseCommit, engineVersion)
    ST->>DSK: readState(state.json) + 检查 docs 完整性
    ST-->>NR: eligible + reason（full/update 决议）
    NR->>ST: hydrateDocsDir(docsDir)
    ST->>DSK: 复制 <stateDir>/docs
    ST->>TMP: 逐文件还原相对布局
    NR->>ST: archiveDocsTree(destDir=仓库外)
    ST->>TMP: 复制整棵原始树
    ST-->>NR: ok + files/bytes（失败只记 note）
    NR->>ENG: runEngine(action=update/generate)
    ENG->>TMP: 引擎就地写产物
    TMP->>QG: 采集并裁决产物
    NR->>ST: captureDocsDir(docsDir)
    ST->>TMP: 按 isStateDocPath 过滤、utf8 读取
    ST-->>NR: files[{rel, content}] + missing
    NR->>ST: mergeUnconsumed(changeSet, prevUnconsumed)
    ST-->>NR: unconsumed + effectiveChanges
    NR->>ST: buildStatePayload + stateFileItem
    ST-->>NR: state.json 写集项
    NR->>AP: applyNativeOutput(extraFiles=状态写集)
    AP->>DSK: 与文章同 pre-image/回滚/提交
    AP->>DSK: 成功才推进基线，失败不 consume
```

### 5.2 增量资格判定流程

```mermaid
flowchart TD
    A["isUpdateEligible"] --> B{"readState 成功?"}
    B -->|否| R1["eligible=false<br/>reason=absent/unreadable/corrupt/version"]
    B -->|是| C{"STATE_REQUIRED_DOCS 齐全?"}
    C -->|否| R2["eligible=false<br/>缺 module_tree/metadata"]
    C -->|是| D{"当前仓库名依赖图存在?"}
    D -->|否| R3["eligible=false<br/>缺 dependency_graph"]
    D -->|是| FF{"state.forceFullReason 非空?"}
    FF -->|是| R3B["eligible=false<br/>按凭据强制全量重建"]
    FF -->|否| E{"引擎版本一致?"}
    E -->|否| R4["eligible=false<br/>旧图不可比"]
    E -->|是| F{"consumedRange.baseCommit == 本次基线?"}
    F -->|否| R5["eligible=true<br/>reason=以 cw 基线为准"]
    F -->|是| R6["eligible=true<br/>reason=空"]
```

### 5.3 未消费变化合并流程

```mermaid
flowchart TD
    A["mergeUnconsumed(changeSet, prevUnconsumed)"] --> B["pendingNow = staged ∪ unstaged ∪ untracked"]
    A --> C["committedNow = committed 的 path 与 from"]
    A --> D["seenNow = 四路全部路径"]
    B --> E["遍历 prevUnconsumed"]
    C --> E
    D --> E
    E --> F{"p 在 committedNow?"}
    F -->|是| G["consumedNow"]
    F -->|否| H{"p 在 seenNow?"}
    H -->|是| I["stillUnconsumed（carried）"]
    H -->|否| J["dropped（死条目）"]
    G --> K["unconsumed = stillUnconsumed ∪ pendingNow"]
    I --> K
    B --> K
    K --> L["effectiveChanges = sourceChanges ∪ unconsumed"]
```

---

## 6. 设计要点与边界情况

- **不推进基线的两类无变化轮**：落地器 `applyNativeOutput` 把轮次收成 `normal / normalize / delete-only / idle` 四态；只有 `normal` 轮推进基线，其余轮不动 `state.json` 的 consume 语义。这与本模块「只有完整成功才 consume」的不变量一致。
- **`forceFullReason` 凭据**：上一轮判定增量状态漂移时写入的一次性强制全量指令；它**不继承 `prev`**，下一轮全量成功写状态时自然归零，因此不会把强制全量永久固化。
- **`missingRepair` 凭据**：没有它，产物缺页补不上时会一轮又一轮重跑全量（每轮几十分钟仍是 partial）；有了它，同一棵树的同一批缺口只尝试一次全量修复，之后如实报 partial 并写进 notes。
- **指纹去重**：`stateFingerprint` 去掉时间戳与 notes，避免无变化轮因 `updatedAt` 变化而错误重写、产生无意义提交。
- **非 utf8 防护**：`captureDocsDir` 用 U+FFFD 探测避免把二进制/坏编码文件写进受管状态。
- **Unicode 仓库名对齐**：`graphFileName` 用 `\p{L}\p{N}` 而非 `[A-Za-z0-9]`，避免中文仓库名被误判缺图。
- **原生通道 rawTree 留档**：`archiveDocsTree` 只是证据；执行器清临时 docsDir 时不清 rawTreeRoot 留档，job 结果里带 `artifacts.rawTree` 指向它（见 [index.js.md](index-js.md)）。

---

## 7. 依赖与相关模块

| 依赖 | 用途 | 文档 |
| --- | --- | --- |
| `lib/git-paths.js::toPosix` | 路径归一化为 POSIX | [root_5.md](root-5.md) |
| `lib/change-set.js::collect` | 四路变化集（committed/staged/unstaged/untracked/deleted/renamed） | [root.md](root.md) |
| `lib/engine/apply-plan.js::applyNativeOutput` | 把状态写集与文章同事务落地、回滚、提交 | [root.md](root.md) |
| `lib/engine/client.js::runEngine` | 启动引擎、解析协议、裁决 EngineResult | [root.md](root.md) |
| `lib/engine/quality-gate.js::gateNativeOutput` | 产物质量门，提供 `artifactCommit` 与 rendered 清单 | [root_5.md](root-5.md) |
| 原生执行器 `runNativeJob` / `createJobService` | 在编译各阶段编排本模块调用 | [root_2/root_2_native_run.md](root-2-native-run.md)、[index.js.md](index-js.md) |
| `lib/engine/contract.js::validateEngineResult` | 校验引擎 `updateOutcome` 等字段合法性 | [root_2/root_2_contract.md](root-2-contract.md) |
| `lib/engine/manifest.js::doctor` / `writeLock` | 引擎版本锁定，供 `engineVersion` 比较 | [root_2/root_2_manifest.md](root-2-manifest.md) |
| `lib/engine/mapping.js::findMissingModuleDocs` | 依据 module_tree 找缺页（触发 `missingRepair`） | [root_2/root_2_mapping.md](root-2-mapping.md) |
| `lib/engine/output.js::add` | 别名到页面的映射收集 | [root_3_output.md](root-3-output.md) |

> 说明：本模块聚焦于「状态持久化与增量凭据」，引擎探测/锁定、产物收集与质量门、落地事务等主题的细则不在此重复，请按上表跳转到对应模块文档。
