---
title: 跨轮受管状态与凭据
type: module
source_files:
  - lib/engine/native-state.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Generation_and_Quality_Pipeline/engine_javascript_orchestration_and_quality/Wiki_Plan_Application,_Coverage,_and_Document_State/Wiki_Plan_Application,_Coverage,_and_Document_State_native_state.md
---
# 跨轮受管状态与凭据

## 简介与目的

本模块是 [Wiki_Plan_Application,_Coverage,_and_Document_State](wiki-plan-application-coverage-and-document-state.md) 的子模块，核心文件为 `lib\engine\native-state.js`，承担**阶段 5：原生引擎的跨轮受管状态**（统一增量的持久化底座）。它是「每轮全量重编、又慢又贵却一路绿灯」这一故障的结构性解法。

FSoft 的组件级增量（rung 3）并不是「再跑一遍全量、然后挑几篇改」，它必须读取上一轮留下的四种东西才能算出「改了什么」：

| 上一轮产物 | 消费方与作用 | 缺失后果 |
| --- | --- | --- |
| `module_tree.json` | `_update_options()` 以 `exists()` 判定，是增量入口 | 返回 `None`，整个增量退化为全量 |
| `temp/dependency_graphs/<repo>_dependency_graph.json` | `snapshot_old_graph()` 复制成 `*.prev.json` 后交给 updater 做图 diff | 无旧图可比，只能全量重建 |
| `metadata.json` | `generation_info.commit_id` 是 updater 的 `old_commit`，也是质量门的 `artifactCommit` | 增量起点与基线证据同时失效 |
| 上一轮的文章 | updater 是**原地 patch**，页面不在就走 `missing_page` 重建 | 等于白退全量 |

这些文件由引擎直接写进 `docsDir`，而 `docsDir` 是**每轮一个新 job id 的临时工作区**：后续的 gate、受管状态采集、落地器都在它上面就地加工（裁剪过期状态、删孤儿页、按映射改写），轮与轮之间本来什么都不留。因此若不把上述输入持久化，第二轮的 `_update_options()` 必然返回 `None`。

### 状态目录为什么以 `_` 开头

`cw index`（`vendor/codewiki/src/main.rs:236-256`）会 `WalkDir` 递归整个 `.codewiki/`，收录所有 `.md`，且**只**跳过仓库相对路径以 `_` 开头的项。若把状态放在 `.codewiki/temp/native-state/`（首段是 `temp`，不以 `_` 开头），持久化的原始文章会被索引收成**第二份**文章——同一页在索引里出现两条链接。故状态目录固定为 `.codewiki/_native-state/`：整棵子树首段就是 `_native-state`，`cw index` 自然跳过；落地器的「索引必须收录本次写的 `.md`」校验也带同样的过滤（`apply-plan.js` 的 `findArticlesMissingFromIndex` 中 `seg.startsWith('_')`）。与之配套的 `archiveDocsTree` 留档目录则必须在**仓库外**，理由相同（见下文）。

### 三条不变量

1. **只有「完整成功」才推进基线**：仅当本轮完整成功，才允许把本轮采集到的状态写成下一轮的基线（`consume`）；`partial` / `failed` / `cancelled` 一律不推进，否则未消化的变化会被当成已消化。
2. **状态不完整就显式 full**：缺图 / 缺 `module_tree.json` / 版本不符 / 基线不可达 / 上一轮留下强制全量凭据时，必须给出显式 `full` 并在 `state.json` 留下 `fallbackReason`，绝不假装 clean。
3. **水合是复制而不是移动**：源状态目录在仓库里（受 git 管理），`docsDir` 在临时目录（引擎的写盘目标）；任何一侧被写坏都不影响另一侧。状态文件与文章走**同一个** pre-image、同一次回滚、同一个自动提交（`apply-plan.js` 的 `extraFiles`），因此「图 / 模块树 / metadata / update_record 与文章同事务」不是约定而是结构。

版本与运行环境：本模块随 `@ikliml666/dsh-codewiki` 0.22.1 发布（`package.json`，`node >=24.9.0`，`dsh >=0.2.0-rc.0 <0.5.0-0`）；原生引擎开关 `nativeEngine`、解释器 `nativeEnginePython` 与超时 `nativeEngineTimeoutMs` 见 `cordis.patch.yml`，离线闭合依赖环境的建立见 `tools/fsoft-engine/setup-env.sh`。

## 在整体流水线中的位置

```mermaid
flowchart LR
  CS["change-set.js::collect<br/>四路变化集"] --> MU["mergeUnconsumed<br/>并入上一轮未消费路径"]
  STATE[".codewiki/_native-state<br/>state.json + docs 副本"] -->|"readState / isUpdateEligible"| DEC["增量或全量决议"]
  MU --> DEC
  STATE -->|"hydrateDocsDir：复制到临时 docsDir"| ENG["FSoft Python 引擎<br/>原生组件级增量"]
  DEC -->|"eligible → update"| ENG
  DEC -->|"ineligible → full + fallbackReason"| ENG
  ENG -->|"module_tree / 依赖图 / metadata / 文章"| RAW["archiveDocsTree<br/>仓库外原始树留档"]
  ENG -->|"docsDir"| GATE["质量门 gateNativeOutput"]
  GATE -->|"report"| APPLY["applyNativeOutput<br/>extraFiles 同事务落地"]
  APPLY -->|"captureDocsDir + buildStatePayload"| CAP["下一轮状态写集"]
  CAP --> STATE
  RAW -.->|"证据，非产物"| NOTE["审计 note"]
```

上游变化集由 [Update_Guard_and_Change_Detection](update-guard-and-change-detection.md) 提供；引擎进程调用与运行器见 [Engine_Execution_Orchestration](engine-execution-orchestration.md)；裁决与质量门见 [Contract_Validation,_Quality_Gate,_and_Proofreading](contract-validation-quality-gate-and-proofreading.md)；写集事务与 `extraFiles` / `pruneRoots` 见父页 [Wiki_Plan_Application,_Coverage,_and_Document_State](wiki-plan-application-coverage-and-document-state.md) 的「落地事务与自动提交」一节；产物到写集的格式翻译见 [Wiki_Plan_Application,_Coverage,_and_Document_State_mapping_coverage](wiki-plan-application-coverage-and-document-state-mapping-coverage.md)；存量页清理见 [Wiki_Plan_Application,_Coverage,_and_Document_State_legacy_cleanup](wiki-plan-application-coverage-and-document-state-legacy-cleanup.md)；Python 侧 `module_tree.json`、依赖图与 `metadata.json` 的生成见 [Workspace_Source_Analysis_and_Search_Foundation](workspace-source-analysis-and-search-foundation.md) 与 [engine_python_analysis_runtime](engine-python-analysis-runtime.md)。

## 架构与依赖关系

```mermaid
flowchart TB
  subgraph NS["lib/engine/native-state.js"]
    direction TB
    C1["常量<br/>NATIVE_STATE_VERSION = 1<br/>NATIVE_STATE_DIR = .codewiki/_native-state<br/>NATIVE_STATE_FILE = state.json<br/>STATE_REQUIRED_DOCS / STATE_TEMP_FILES / STATE_TEMP_DIRS"]
    ARCH["archiveDocsTree<br/>仓库外原始树留档"]
    NAME["graphFileName<br/>Unicode 对齐 sanitize_repo_name"]
    HYD["hydrateDocsDir + hasFrozenLeafPlan<br/>跑引擎前水合 / 续跑现场判定"]
    CAP["captureDocsDir + isStateDocPath + stateDocFiles<br/>状态路径判据与写集采集"]
    READ["readState + readStateText + isUpdateEligible<br/>凭据反序列化与增量资格"]
    PAY["buildStatePayload + stateFileItem + stateFingerprint<br/>凭据组装与免重写指纹"]
    MERGE["mergeUnconsumed<br/>跨轮未消化变化合并"]
    UTIL["absOf + stateDocsDir + listFiles<br/>内部路径与递归遍历工具"]
  end

  GITPATHS["lib/git-paths.js::toPosix"]
  CS["lib/change-set.js::collect"]
  APPLY["lib/engine/apply-plan.js<br/>applyNativeOutput(extraFiles, pruneRoots)"]
  QG["lib/engine/quality-gate.js<br/>gateNativeOutput / artifactCommit"]
  WS["lib/engine/workspace-snapshot.js<br/>createWorkspaceSnapshot"]

  GITPATHS -->|"POSIX 路径归一"| C1
  GITPATHS -->|"POSIX 路径归一"| NAME
  GITPATHS -->|"POSIX 路径归一"| CAP
  GITPATHS -->|"POSIX 路径归一"| MERGE
  UTIL --> ARCH
  UTIL --> HYD
  UTIL --> CAP
  UTIL --> READ
  C1 --> CAP
  C1 --> READ
  C1 --> PAY
  NAME --> READ
  HYD -->|"复制到临时 docsDir"| APPLY
  CAP -->|"{rel, content} 写集"| APPLY
  PAY -->|"state.json 写集项"| APPLY
  CS -->|"四路变化集"| MERGE
  MERGE -->|"unconsumed / effectiveChanges"| PAY
  WS -->|"快照 commit 与 consumedInput"| PAY
  QG -->|"artifactCommit / 本轮结局"| READ
```

依赖面很窄：只 `import fs from 'node:fs'`、`import path from 'node:path'` 以及 `../git-paths.js` 的 `toPosix`。模块是**纯文件系统层的状态协议**，不 spawn 引擎、不调用 git、不依赖宿主服务，便于独立测试与重放。

### 常量与目录布局

| 常量 | 值 | 作用 |
| --- | --- | --- |
| `NATIVE_STATE_VERSION` | `1` | `state.json` 的 `stateVersion`，磁盘版本不符即判不可用 |
| `NATIVE_STATE_DIR` | `.codewiki/_native-state` | 受管状态目录（相对仓库根，POSIX）；首段 `_` 使 `cw index` 跳过 |
| `NATIVE_STATE_FILE` | `state.json` | 跨轮凭据文件 |
| `STATE_REQUIRED_DOCS` | `['module_tree.json', 'metadata.json']` | 引擎做组件级增量硬依赖的文档，缺任一个只能退全量 |
| `STATE_TEMP_FILES` | `['temp/reference_index.json', 'temp/artifact_index.json']` | 需要跨轮保留的 `temp/` 白名单文件 |
| `STATE_TEMP_DIRS` | `['temp/dependency_graphs']` | 需要跨轮保留的 `temp/` 目录 |

```text
.codewiki/_native-state/
├── state.json                       # 跨轮凭据（版本、已消费范围、pendingChanges、unconsumed…）
└── docs/                            # 状态副本根（stateDocsDir），由 captureDocsDir 采集
    ├── module_tree.json             # 硬依赖
    ├── metadata.json                # 硬依赖（generation_info.commit_id）
    ├── update_record.json           # 顶层 .json
    ├── <文章>.md                     # 所有 .md（updater 原地 patch 的目标）
    └── temp/
        ├── reference_index.json     # 白名单文件
        ├── artifact_index.json      # 白名单文件
        └── dependency_graphs/
            └── <sanitize(repo)>_dependency_graph.json   # 硬依赖（图 diff）
```

`temp/` 其余中间件**不入库**：它们每轮都会重算，入库只会让提交变大，且下次水合会把过期中间件当成有效输入。

### `state.json` 字段契约（`buildStatePayload`）

| 字段 | 含义与来源 |
| --- | --- |
| `stateVersion` | 固定为 `NATIVE_STATE_VERSION` |
| `repoRoot` | 仓库根字符串 |
| `consumedRange` | `{baseCommit, headCommit}`，本轮开始时已消化到哪儿；权威在 `.codewiki/_meta.yaml:last_compiled_commit`，此处留审计副本 |
| `pendingChanges` | 本轮引擎看见的四路变化（四路合一），含 `state` / `baseCommit` / `headCommit` / `committed` / `staged` / `unstaged` / `untracked` / `deleted` / `renamed` / `reason`，路径归一为 POSIX 并分别截断 2000 / 500 条 |
| `unconsumed` | 已读进产物、但还没进任何 commit 的路径；下一轮无条件并入变化集，直到它们出现在 `git diff base..HEAD` 里才移出（上限 2000） |
| `engineVersion` | 记录引擎版本，用于 `isUpdateEligible` 的可比性校验 |
| `scope` / `effectiveScope` | 本轮请求的 scope 与实际生效的 scope（显式记下 full 回退） |
| `updateOutcome` | 更新结局记录；缺省继承 `previous.updateOutcome` |
| `fallbackReason` | 未走增量的显式原因 |
| `forceFullReason` | 一次性强制全量指令；**不继承** `prev`，全量成功且不传此参时自动归零 |
| `missingRepair` | 「因产物缺页而转过全量」的凭据。`undefined` = 沿用上一轮，`null` = 明确清除（缺口已补齐），对象 = 记录本轮尝试；避免同一批缺口一轮又一轮重跑全量 |
| `notes` | 审计备注，只保留最近 20 条 |
| `updatedAt` | 生成时刻 ISO 字符串；仅在实质内容变化时才写出新时间戳 |

关键设计：`state.json` **不记录本轮结局**——本轮基线是否推进的权威在 `.codewiki/_meta.yaml`，而 `state.json` 要在 apply 之前就与文章落进同一份 pre-image 与同一个提交。写成「本轮结局」就必须在 apply 之后再改一次文件，会造出第二个提交并让回滚语义分叉。于是「未消费凭据」这样成立：本轮失败 → `_meta.yaml` 基线未前移 → 下一轮 `change-set` 仍从旧基线算起，`pendingChanges` 里的变化重新出现（不丢）；本轮成功 → `_meta.yaml` 基线前移 → `pendingChanges` 只作审计记录保留。

## 核心功能一：原始 docs 树留档 `archiveDocsTree`

把引擎产出的**整棵原始 docs 树**完整复制到独立目录留档（事实来源）。引擎把产物直接写进临时 `docsDir`，而 gate、状态采集、落地器都在它上面就地消费；一旦落地器做了无法从 `.codewiki/` 反推的加工，就没有任何地方能回答「引擎到底给了什么」。设计文档 L20 要求的「保留 FSoft 输出原始树作为事实来源」指的就是这一份。

```mermaid
flowchart TD
  A["archiveDocsTree({docsDir, destDir})"] --> B{"docsDir 与 destDir 都非空 ?"}
  B -->|否| ERR["ok:false + 错误原因"]
  B -->|是| C{"双向嵌套检查 nested(src,dst) / nested(dst,src) ?"}
  C -->|嵌套| ERR
  C -->|不嵌套| D["listFiles(src) 递归收集"]
  D -->|读取失败或为空| ERR
  D -->|有文件| E["mkdirSync(dst) + 逐文件 copyFileSync"]
  E --> F["统计 files / bytes<br/>单文件失败记入 failed"]
  F --> G{"files === 0 ?"}
  G -->|是| ERR
  G -->|否| H["ok:true, dir=posix(dst), files, bytes<br/>部分失败附带 error 说明"]
```

要点：

- **留档位置绝不能在仓库内**：`.codewiki/` 下任何非 `_` 开头的目录都会被 `cw index` 递归收集成文章；留到 `.codewiki/temp/fsoft-raw/` 会把原始文章变成索引里的第二份副本，即 S6 要避免的「原始树干扰库」。调用方传入的 `destDir` 必须是仓库外的临时目录。
- **防嵌套**：`nested(a, b)` 用 `path.relative` 判定，两个方向都查；嵌进去会把刚拷好的文件当源继续拷，反方向（源在目标内）会让下一次留档读到上一轮的旧副本。跨盘时 `path.relative` 返回绝对路径，用 `path.isAbsolute` 排除在「嵌套」之外。
- **失败语义**：留档是**证据**不是产物；拷不动就不拷（`ok:false + error`），由调用方记 note，绝不能因为它让一次编译失败。单文件失败但仍有成功文件时返回 `ok:true` 并附带精简后的 `error`。

## 核心功能二：状态水合、采集与路径判据

### `hydrateDocsDir` — 跑引擎前的水合

把 `<stateDir>/docs` 的整棵副本**复制**进引擎的 `docsDir`（`overwrite = true` 默认）。复制而不是移动：源在仓库里受 git 管理，是下一轮的权威；目标在临时目录里，引擎会在上面就地改写。移动会让「本轮失败」直接毁掉下一轮的输入。

- `overwrite = false` 且目标已存在时：`.json` 文件先试 `JSON.parse`，解析失败则用源覆盖（视为坏文件修复），否则记入 `retained`；非 `.json` 记入 `retained`。
- 单文件拷贝失败记入 `skipped`（带错误码），不中断其余文件。
- 返回 `{hydrated, retained, skipped}`（相对 `docs` 的 POSIX 路径列表）。

`hasFrozenLeafPlan(docsDir)` 用于判断续跑现场：只有 `dsh_leaf_plan.json` 存在、`${docsDir}.dsh-leaf-base` 存在且 `plan.version === 5`、`plan` 为对象时才认定 `docsDir` 是本轮中断现场而非残留目录；否则回退标准基线水合。JSON 语法错误返回 `false`，其它异常照抛。

### `captureDocsDir` — 引擎跑完后的状态采集

遍历 `docsDir`，按 `isStateDocPath(docRel)` 过滤，把入选文件读成 `{rel, content}` 列表（`rel` 相对**仓库根**，形如 `.codewiki/_native-state/docs/<docRel>`），可直接作为 `applyNativeOutput` 的 `extraFiles`——状态文件与文章因此共用同一份 pre-image、同一次回滚、同一个提交。

- 文本按 utf8 读、utf8 写（JSON / markdown 逐字节往返成立）。若内容含 U+FFFD，说明原始字节不是合法 utf8，写回去就是坏文件，直接跳过并记入 `missing`。
- 读失败也记入 `missing`，不中断采集。
- 硬依赖缺失单独报出：`STATE_REQUIRED_DOCS` 逐个检查，另检查 `temp/dependency_graphs/` 下是否至少有一个文件；缺失时追加「引擎没有产出，下一轮将无法增量」，使结果可见。

### `isStateDocPath` — 入选判据

判据是「它是不是下一轮增量需要读的输入」，而不是「它在不在 `docs` 里」：

| 路径形态 | 是否入选 | 说明 |
| --- | --- | --- |
| `dsh_leaf_checkpoint.json` / `dsh_leaf_plan.json` / `dsh_leaf_progress.jsonl` 及其 `.` 后缀变体 | 否 | 续跑现场临时件 |
| 以 `.prev.json` 结尾 | 否 | `snapshot_old_graph()` 当轮从主图复制的临时副本，跨轮从不读；入库只让每轮多背一份全量图 |
| 以 `.md` 结尾 | 是 | 文章：updater 原地 patch 的目标 |
| `temp/reference_index.json`、`temp/artifact_index.json` | 是 | `STATE_TEMP_FILES` 白名单 |
| `temp/dependency_graphs/...` | 是 | `STATE_TEMP_DIRS` 白名单 |
| `temp/` 下其余文件 | 否 | 每轮重算的中间件 |
| 其它顶层 `.json` 与其他子目录文件 | 是 | `module_tree` / `first_module_tree` / `metadata` / `update_record`；hierarchical 布局可能把状态放进子目录 |

### `stateDocFiles` — 审计清单

`stateDocFiles(stateDir = NATIVE_STATE_DIR)` 返回 `{rel, docRel}[]`，汇总 `STATE_REQUIRED_DOCS` 与 `STATE_TEMP_DIRS` 对应的仓库相对路径清单，供审计与「哪些路径属于受管状态」的判据使用。`stateDocsDir(stateDir)` 返回 `<stateDir>/docs` 绝对路径。内部 `listFiles(dir)` 递归收集相对 POSIX 路径并排序，目录不存在时返回 `[]`。

## 核心功能三：依赖图文件名对齐 `graphFileName`

```javascript
graphFileName(repoRoot) → `<sanitize(path.basename(path.resolve(repoRoot)))>_dependency_graph.json`
```

引擎只会读 `<sanitize(仓库名)>_dependency_graph.json`，而 Python 的 `graph_store.sanitize_repo_name` 用 `c.isalnum()`——那是 **Unicode** 字母数字，中文 / 日文字符会原样保留（实测 `.probe-fsoft/wiki_out_1a/temp/dependency_graphs/` 里就是 `中文_空格_fixture_dependency_graph.json`）。因此这里必须用 `/[^\p{L}\p{N}]/gu` 而不是 `[A-Za-z0-9]`：后者会把中文仓库名的图判成「缺失」，于是每轮都白退全量。

## 核心功能四：凭据读取与增量资格判定

```mermaid
flowchart TD
  A["isUpdateEligible({stateDir, repoRoot, baseCommit, engineVersion, headCommit})"] --> B["readState：读 state.json"]
  B -->|ENOENT| X1["eligible:false<br/>code:absent"]
  B -->|其他读错| X2["eligible:false<br/>code:unreadable"]
  B -->|JSON 非法或非对象| X3["eligible:false<br/>code:corrupt"]
  B -->|stateVersion !== 1| X4["eligible:false<br/>code:version"]
  B -->|ok| C["检查 STATE_REQUIRED_DOCS 与当前仓库名的依赖图"]
  C -->|有缺失| X5["eligible:false<br/>reason 列出缺失项"]
  C -->|齐备| D{"forceFullReason 非空 ?"}
  D -->|是| X6["eligible:false<br/>上一轮状态漂移，强制全量"]
  D -->|否| E{"engineVersion 与记录不同 ?"}
  E -->|是| X7["eligible:false<br/>旧图不再可比"]
  E -->|否| F{"consumedRange.baseCommit 与本次 baseCommit 不同 ?"}
  F -->|是| Y1["eligible:true<br/>reason 记下基线差异，以 cw 基线为准"]
  F -->|否| Y2["eligible:true, reason 空"]
```

`readState` 是反序列化边界：磁盘残留、旧版本、手改过的 JSON 都走这里，对象**必须被检查而不是被信任**，坏掉时返回 `{ok:false, code, state:null, reason}`，`code` 为 `absent` / `unreadable` / `corrupt` / `version` 之一。`readStateText` 返回原始文本（读不到为 `null`），供「内容未变就不重写」的字节比较使用。

`isUpdateEligible` 返回 `{eligible, reason, state, missing}`。每个不可增量的原因都要**说出来**并进入 `fallbackReason`，因为「悄悄退全量」会让用户以为增量生效了、实际每轮都在全量重编（又慢又贵）。判定顺序：

1. 硬依赖：`module_tree.json`、`metadata.json`、`temp/dependency_graphs/<graphFileName(root)>` 存在性；
2. 上一轮发现的增量状态漂移：引擎报 `no_change` 但图内源文件有未消化变化时会显式留下 `forceFullReason`，这是强制全量凭据；
3. 版本兼容：`recordedEngine !== engineVersion` 时旧图/旧树是另一个版本的产物，diff 不可信；
4. 基线一致性：`consumedRange.baseCommit` 与本次 cw 基线不一致**不是错误**（cw 基线可能被别的任务前移），仍返回 `eligible: true`，但把差异写进 `reason` 让人看得见（按 cw 基线为准，未消费变化仍会并入）。

## 核心功能五：凭据组装、写集项与去重指纹

`buildStatePayload` 按上文字段契约组装 `state.json` 对象；`stateFileItem(payload, stateDir = NATIVE_STATE_DIR)` 把它包装成 `{rel: '<stateDir>/state.json', content: JSON.stringify(payload, null, 2) + '\n'}` 交给落地器。`asPaths` 兼容字符串路径与 `{path}` 对象，`pendingChanges.renamed` 归一成 `from -> path` 字符串。

`stateFingerprint(text)` 计算 `state.json` 的**实质内容**指纹：解析后剔除 `updatedAt` 与 `notes` 再 `JSON.stringify`（解析失败退回原文）。`updatedAt` 每轮都变，若照写，无变化的一轮也会产生一次真实提交；只有实质内容变了才写新时间戳，这正是「无变化路径不错误重写 / 提交」的保证之一。

## 核心功能六：跨轮未消化变化合并 `mergeUnconsumed`

这是本模块解决的第二类丢变化问题。FSoft 的组件级增量读的是**工作区实际文件**构建的新图，所以未提交改动确实会被引擎看见并写进文章；但 cw 基线（`_meta.yaml:last_compiled_commit`）推进的是 HEAD。于是「文章已覆盖未提交改动，基线却停在 HEAD」——下一轮 `change-set` 从新 HEAD 算起，那些未提交改动就再也算不进变化集：文章与源码脱节，而系统一路绿到底。

```mermaid
flowchart TD
  A["mergeUnconsumed({changeSet, prevUnconsumed})"] --> B["pendingNow = staged ∪ unstaged ∪ untracked"]
  A --> C["committedNow = committed.path ∪ committed.from"]
  C --> D["seenNow = committedNow ∪ pendingNow ∪ deleted ∪ renamed(from/path)"]
  B --> E["遍历 prevUnconsumed"]
  D --> E
  E --> F{"在 committedNow 中 ?"}
  F -->|是| G["consumedNow：消费成立，移出"]
  F -->|否| H{"在 seenNow 中 ?"}
  H -->|是| I["stillUnconsumed：继续携带"]
  H -->|否| J["dropped：git 已看不见的死条目"]
  G --> K["unconsumed = stillUnconsumed ∪ pendingNow<br/>去重排序"]
  I --> K
  K --> L["effectiveChanges = sourceChanges ∪ unconsumed<br/>去重排序"]
```

关键判据：

- **只有 `committed` 才算消费成立**：`staged` / `unstaged` / `untracked` 一律算未消费；上一轮携带的路径只有本轮出现在 `committed`（含重命名前的 `from`）中才移出。
- **死条目清理**：本轮 git 能看见的全部路径（`seenNow`，含 `deleted` 与 `renamed` 双端）都不在其中的旧账是死条目（真机上 `dsh-subagent-auto-router` 积了 37 条 `.dsh-ops/panel/*.json`、`dsh-git-worktree` 积了 6 条 `.diag-tmp/*`，工作区明明干净却每轮仍判「有变化」跑完整一轮）。判据是「git 看不见」，所以被 `.gitignore` 忽略的文件也会被丢——这是有意的：用户已声明「这不是仓库内容」，它们永远进不了 commit，携带它们等于保证 idleRound 永不成立（永久白跑），丢掉不会少编译任何东西。
- **返回值**：`{unconsumed, consumedNow, dropped, effectiveChanges, carried}`。`effectiveChanges` 供引擎与质量门判断「消化了什么」，`unconsumed` 写进下一轮 `state.json`。

## 端到端跨轮流程

```mermaid
sequenceDiagram
  participant CALL as 上层编译调度
  participant NS as native-state.js
  participant CS as change-set.js
  participant FS as 仓库与临时 docsDir
  participant ENG as FSoft 原生引擎
  participant AP as apply-plan.js

  Note over CALL,AP: 第 N 轮开始前
  CALL->>CS: collect() 四路变化集
  CS-->>CALL: committed / staged / unstaged / untracked / deleted / renamed
  CALL->>NS: mergeUnconsumed(changeSet, prev.state.unconsumed)
  NS-->>CALL: unconsumed / consumedNow / dropped / effectiveChanges
  CALL->>NS: isUpdateEligible(stateDir, repoRoot, baseCommit, engineVersion)
  NS->>FS: readState(state.json) + 检查必需文档与依赖图
  NS-->>CALL: eligible + reason（ineligible → full + fallbackReason）
  CALL->>NS: hydrateDocsDir(stateDir, repoRoot, docsDir)
  NS->>FS: 复制 .codewiki/_native-state/docs 到临时 docsDir
  NS-->>CALL: hydrated / retained / skipped
  CALL->>ENG: 以 update 或 full 运行，docsDir 就地写盘
  ENG-->>CALL: docs 树（文章 + module_tree + metadata + 图）
  CALL->>NS: archiveDocsTree(docsDir, 仓库外 destDir)
  NS-->>CALL: ok / files / bytes / error（失败只记 note）
  CALL->>NS: captureDocsDir(docsDir) + buildStatePayload(...)
  NS-->>CALL: extraFiles（docs 副本）与 state.json 写集项
  CALL->>AP: applyNativeOutput(report, {extraFiles, pruneRoots})
  AP->>FS: 文章 + 状态同 pre-image 写盘 / cw index / cw meta update / git commit
  Note over FS: 仅完整成功才推进基线并消费未消化变化<br/>partial / failed / cancelled 保持旧基线
```

状态采集与文章落地是**同事务**：`captureDocsDir` 产出的 `{rel, content}` 与 `stateFileItem` 一起作为 `extraFiles` 交给 `applyNativeOutput`。`pruneRoots` 负责裁掉「上一轮有、本轮没有」的过期状态文件；裁剪在写盘之后执行，确保新的模块树 / 图 / 文章先到位，避免下一轮水合读到「新图 + 旧文章」这种从未存在过的组合。裁剪与删除同样进入 pre-image 与回滚（见 Wiki_Plan_Application,_Coverage,_and_Document_State_apply_transaction）。

## 失败语义一览

| 场景 | 判据 | 处置 |
| --- | --- | --- |
| `state.json` 不存在 / 不可读 / 非法 JSON / 非对象 / 版本不符 | `readState` 的 `code` | `eligible:false` + 具体 `reason`，显式 full |
| 缺 `module_tree.json` / `metadata.json` / 当前仓库名的依赖图 | `STATE_REQUIRED_DOCS` + `graphFileName` | 列出 `missing`，显式 full |
| 上一轮状态漂移 | `forceFullReason` 非空 | 强制 full，全量成功写状态时该字段自动归零 |
| 引擎版本变化 | `recordedEngine !== engineVersion` | 显式 full，旧图不可比 |
| 基线不一致 | `consumedRange.baseCommit !== baseCommit` | 仍 `eligible:true`，在 `reason` 中可见，以 cw 基线为准 |
| 留档目录与产物目录嵌套 | `nested` 双向判定 | 拒绝（`ok:false`），只记 note，不影响编译 |
| 原始树留档部分或全部失败 | `archiveDocsTree` 的 `ok` / `error` | 证据不是产物，绝不因此让编译失败 |
| 非 utf8 文本或读失败 | U+FFFD / `readFileSync` 抛错 | 跳过该文件并记入 `missing`，不写坏数据 |
| 内容实质未变 | `stateFingerprint` 相同 | 不重写 `state.json`，避免无变化轮产生虚假提交 |
| 本轮 partial / failed / cancelled | 权威在 `.codewiki/_meta.yaml` 基线未前移 | 不推进受管状态基线；`pendingChanges` / `unconsumed` 使未消化变化下一轮重新出现 |

## 与相邻模块的关系

| 关联模块 | 交互内容 |
| --- | --- |
| Wiki_Plan_Application,_Coverage,_and_Document_State_apply_transaction | `captureDocsDir` + `buildStatePayload` 产出 `extraFiles`；与文章共用 pre-image、回滚、索引与自动提交；`pruneRoots` 裁剪过期状态；`findArticlesMissingFromIndex` 的 `seg.startsWith('_')` 与状态目录 `_` 前缀配套 |
| [Wiki_Plan_Application,_Coverage,_and_Document_State_mapping_coverage](wiki-plan-application-coverage-and-document-state-mapping-coverage.md) | 水合后的 `docs` 目录与 `module_tree.json` / `metadata.json` 是 `mapFsoftOutput`、`findMissingModuleDocs` 的输入；`STATE_REQUIRED_DOCS` 与 `hasPageForModule` 共同决定是否需要修复性全量 |
| [Wiki_Plan_Application,_Coverage,_and_Document_State_legacy_cleanup](wiki-plan-application-coverage-and-document-state-legacy-cleanup.md) | 受管状态目录首段 `_` 使其天然豁免于存量文章体检与 `isArticleProductPath` 判定 |
| [Contract_Validation,_Quality_Gate,_and_Proofreading](contract-validation-quality-gate-and-proofreading.md) | `gateNativeOutput` 的 `baseline.artifactCommit`（来自 `metadata.json::generation_info.commit_id`）与 `consumedInput` 决定基线推进，进而决定受管状态是否被消费 |
| [Engine_Execution_Orchestration](engine-execution-orchestration.md) | `runEngine` 决定本轮是 `update` 还是 `full`，并驱动引擎在已水合的 `docsDir` 上就地写盘 |
| [Manifest,_Locking,_and_Workspace_Snapshots](manifest-locking-and-workspace-snapshots.md) | `writeLock` 保证水合→引擎→采集→落地的互斥；`createWorkspaceSnapshot` 的临时快照 commit 与 `unconsumed` 配合处理未提交改动 |
| [Update_Guard_and_Change_Detection](update-guard-and-change-detection.md) | `lib\change-set.js::collect` 的四路变化集是 `mergeUnconsumed` 与 `pendingChanges` 的输入 |
| [Workspace_Source_Analysis_and_Search_Foundation](workspace-source-analysis-and-search-foundation.md) | Python `graph_store.sanitize_repo_name` 与 `graph_file_path` 决定依赖图文件名，`graphFileName` 逐字符对齐；`entry.py` 产出受管状态所需文件 |