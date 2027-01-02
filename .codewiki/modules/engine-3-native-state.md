---
title: engine_3_native_state：原生引擎跨轮受管状态
type: module
source_files:
  - lib/engine/native-state.js
tags: []
generated_by: fsoft-native
fsoft_page: CodeWiki_Generation_Engine_Pipeline/engine_3/engine_3_native_state.md
---
# engine_3_native_state：原生引擎跨轮受管状态

## 简介

`engine_3_native_state` 对应 `lib/engine/native-state.js`，是 CodeWiki 编译流水线**阶段 5** 的跨轮受管状态层，也是统一增量（incremental）机制的持久化底座。它的核心职责是把上游 FSoft 原生引擎产物中「下一轮组件级增量必须读取」的那部分文件，从每轮新建的临时 `docsDir` 中提炼、持久化到仓库内的受管目录 `.codewiki/_native-state/`，并在下一轮编译开始前把它**复制**回新的临时 `docsDir`（水合），从而让引擎的 `_update_options()` 与 `snapshot_old_graph()` 能够拿到上一轮的基线。

本模块的核心组件是 `stateDocFiles`，它给出「哪些路径属于受管状态」的仓库相对路径清单，供审计、裁剪与路径归属判定使用；围绕它还有路径筛选、凭据读写、增量资格判定、水合/采集/原始树留档、以及「未消化变化」跨轮合并等一组纯文件系统函数。上层调度见 [engine_3_native_run](engine-3-native-run.md)，同层模型桥见 [engine_3_openai_bridge](engine-3-openai-bridge.md)；整体流水线见 [CodeWiki_Generation_Engine_Pipeline](codewiki-generation-engine-pipeline.md) 与 [engine_3](engine-3.md)。

### 为什么必须有这一层

FSoft 的组件级增量（rung 3）不是「再跑一遍全量、然后挑几篇改」，它必须读上一轮留下的四类东西才能算出「改了什么」：

| 序号 | 上一轮遗留物 | 用途 | 缺失后果 |
| --- | --- | --- | --- |
| 1 | `module_tree.json` | `_update_options()` 检查 `exists()`，为假直接返回 `None` | 整个增量退化为全量 |
| 2 | `temp/dependency_graphs/<repo>_dependency_graph.json` | `snapshot_old_graph()` 复制成 `*.prev.json`，交给 updater 做图 diff | 无法做图 diff，退全量 |
| 3 | `metadata.json` | `generation_info.commit_id` 是 updater 的 `old_commit`，也是质量门的 `artifactCommit` | 增量起点与证据缺失 |
| 4 | 上一轮的文章（`.md`） | updater 是**原地 patch**，页面不在则走 `missing_page` 重建 | 等于白退全量 |

这些文件原本都位于引擎的 docs 输出目录，而该目录是每轮一个新 job id 的临时目录，轮与轮之间默认什么都不留。若不持久化它们，第二轮 `_update_options()` 必然返回 `None`——这正是「每轮都在全量、又慢又贵，却一路绿到底」的根源。

### 状态目录为什么以 `_` 开头

`cw index`（`vendor/codewiki/src/main.rs:236-256`）会 `WalkDir` 递归整个 `.codewiki/`，收录所有 `.md` 且**只**跳过仓库相对路径以 `_` 开头的项。若把状态放在 `.codewiki/temp/native-state/`，首段 `temp` 不以 `_` 开头，持久化的原始文章会被 `cw index` 收成**第二份**文章（同一页在索引里出现两条链接）。因此受管目录固定为 `.codewiki/_native-state/`：首段 `_native-state` 让整棵子树被索引跳过；落地器 `apply-plan.js` 的 `findArticlesMissingFromIndex` 中 `isArticleProductPath` 的 `seg.startsWith('_')` 也使用相同过滤口径。

### 三条不变量

1. **只有完整成功才推进基线**：仅当引擎 `done` + 质量门 `canAdvanceBaseline === true` + 无状态漂移 + 非 idle 轮，才允许把本轮采集的状态写成下一轮基线（consume）；`partial` / `failed` / `cancelled` 一律保留上一轮基线状态。
2. **状态不完整就显式 full**：缺图、缺 `module_tree.json`、版本不符、基线不可达、强制全量凭据存在时，一律显式退全量，并在 `state.json` 留下 `fallbackReason`；绝不假装 clean。
3. **水合是复制而不是移动**：源状态目录在仓库里（受 git 管理），`docsDir` 在临时目录（引擎写盘目标）；任何一侧被写坏都不影响另一侧。

状态文件与文章共享同一个 pre-image、同一次回滚、同一个自动提交（落地器的 `extraFiles`）与同一套裁剪（`pruneRoots`），因此「图 / 模块树 / metadata / update_record 与文章同事务」是结构保证，而非约定。

---

## 架构与组件关系

```mermaid
flowchart TB
    subgraph Host["宿主与调度层"]
        IDX["index.js<br/>apply / worker / readJsonFile"]
        CS["lib/change-set.js<br/>collectChangeSet 四路变化集"]
        SNAP["lib/engine/workspace-snapshot.js<br/>createWorkspaceSnapshot"]
    end

    subgraph E3["engine_3 核心"]
        RUN["lib/engine/native-run.js<br/>增量决议 / 状态采集 / 落地编排"]
        NS["lib/engine/native-state.js<br/>本模块：跨轮受管状态"]
        BR["lib/engine/openai-bridge.js<br/>模型桥"]
    end

    subgraph Pipeline["质量与落地层"]
        CLIENT["lib/engine/client.js<br/>runEngine 协议客户端"]
        PY["lib/engine/python/entry.py<br/>FSoft 引擎入口"]
        GATE["lib/engine/quality-gate.js<br/>gateNativeOutput"]
        APPLY["lib/engine/apply-plan.js<br/>applyNativeOutput"]
        MAP["lib/engine/mapping.js<br/>findMissingModuleDocs"]
        MAN["lib/engine/manifest.js<br/>doctor / writeLock"]
    end

    subgraph Storage["存储"]
        REPO[".codewiki/_native-state/<br/>state.json + docs/"]
        TMP["临时 docsDir<br/>每轮独立 job id"]
        ARCHIVE["仓库外 rawTreeRoot<br/>原始树留档"]
        CW[".codewiki/_meta.yaml<br/>_index.md / 文章"]
    end

    IDX --> RUN
    CS --> RUN
    RUN --> NS
    RUN --> BR
    RUN --> CLIENT
    CLIENT --> PY
    PY --> TMP
    RUN --> SNAP
    RUN --> GATE
    GATE --> TMP
    RUN --> MAP
    RUN --> MAN
    NS -->|"readState / isUpdateEligible / mergeUnconsumed"| RUN
    REPO -->|"hydrateDocsDir 复制到"| TMP
    NS -->|"archiveDocsTree"| ARCHIVE
    NS -->|"captureDocsDir / stateFileItem"| APPLY
    TMP --> GATE
    GATE --> APPLY
    APPLY -->|"extraFiles + pruneRoots 同事务"| REPO
    APPLY --> CW
```

**依赖方向说明**：`native-state.js` 自身只依赖 Node 内置 `node:fs`、`node:path` 以及 `lib/git-paths.js` 的 `toPosix`（用于统一路径分隔符），不反向依赖引擎或落地器；所有跨模块编排都由 `native-run.js` 驱动。

---

## 目录布局与关键常量

```text
<repoRoot>/
└── .codewiki/
    ├── _meta.yaml                         # cw 基线权威：last_compiled_commit
    ├── _index.md                          # cw index 生成的文章索引
    ├── _native-state/                     # NATIVE_STATE_DIR（首段以 _ 开头，索引跳过）
    │   ├── state.json                     # NATIVE_STATE_FILE：跨轮凭据
    │   └── docs/                          # stateDocsDir(stateDir)：docs 原始副本
    │       ├── module_tree.json           # STATE_REQUIRED_DOCS
    │       ├── metadata.json              # STATE_REQUIRED_DOCS
    │       ├── first_module_tree.json     # 顶层 .json，保留
    │       ├── update_record.json         # 顶层 .json，保留
    │       ├── overview.md / *.md         # 上一轮文章（updater 原地 patch 目标）
    │       └── temp/
    │           ├── reference_index.json   # STATE_TEMP_FILES
    │           ├── artifact_index.json    # STATE_TEMP_FILES
    │           └── dependency_graphs/     # STATE_TEMP_DIRS
    │               └── <safe_repo>_dependency_graph.json
    ├── engine-lock.json                   # 引擎环境锁（同事务写入）
    └── <落地文章>.md
```

| 常量 | 值 | 说明 |
| --- | --- | --- |
| `NATIVE_STATE_VERSION` | `1` | `state.json` 的 `stateVersion`，`readState` 严格比对，不符即降级全量 |
| `NATIVE_STATE_DIR` | `.codewiki/_native-state` | 仓库相对、POSIX 风格的受管状态目录 |
| `NATIVE_STATE_FILE` | `state.json` | 跨轮凭据文件名 |
| `STATE_REQUIRED_DOCS` | `['module_tree.json', 'metadata.json']` | 引擎增量硬依赖，缺任何一个只能退全量 |
| `STATE_TEMP_FILES` | `['temp/reference_index.json', 'temp/artifact_index.json']` | `temp/` 下需要跨轮保留的白名单文件 |
| `STATE_TEMP_DIRS` | `['temp/dependency_graphs']` | `temp/` 下需要跨轮保留的目录 |

`absOf(root, rel)` 把 POSIX 相对路径按 `/` 拆段后与 `root` 拼接，`path.join(root, ...posix(rel).split('/'))`，在 Windows 与 POSIX 上得到一致的绝对路径。

---

## 核心组件：`stateDocFiles`

```javascript
stateDocFiles(stateDir = NATIVE_STATE_DIR)
```

返回「受管状态文件的仓库相对路径清单」，元素形态为 `{ rel, docRel }`：

- `rel`：相对仓库根的路径，形如 `.codewiki/_native-state/docs/module_tree.json`；
- `docRel`：相对 `<stateDir>/docs` 的路径，形如 `module_tree.json`。

清单由两部分拼成：

1. `STATE_REQUIRED_DOCS` 中的每一项（`module_tree.json`、`metadata.json`）；
2. `STATE_TEMP_DIRS` 中的每一个目录（`temp/dependency_graphs`）。

**定位与用途**：它是「哪些路径属于受管状态」的规范化审计清单。与逐文件过滤函数 `isStateDocPath` 的分工是：

- `stateDocFiles` 给出**必须存在、用于资格与完整性判定的关键条目**（路径清单，不含文章 `.md` 与 `temp/` 白名单文件）；
- `isStateDocPath` 是**单个 docs 文件是否纳入采集**的判据（面向 `captureDocsDir` 遍历整棵 `docsDir` 的场景）。

实际增量资格判定 `isUpdateEligible` 硬检查的是 `STATE_REQUIRED_DOCS` + `temp/dependency_graphs/<graphFileName(root)>`，而 `stateDocFiles` 对应这些硬依赖在仓库内的落点；两者共享同一套常量，避免路径漂移。

---

## API 参考

### 路径与清单

| 函数 | 签名 | 说明 |
| --- | --- | --- |
| `stateDocsDir` | `(stateDir)` | 返回 `path.join(stateDir, 'docs')`，即 `<stateDir>/docs` 副本根 |
| `graphFileName` | `(repoRoot)` | 依赖图文件名，逐字符对齐 `graph_store.sanitize_repo_name` / `graph_file_path` |
| `isStateDocPath` | `(rel)` | 判断一份 docs 文件是否进入受管状态 |
| `stateDocFiles` | `(stateDir = NATIVE_STATE_DIR)` | 见上节，返回 `{rel, docRel}[]` |
| `listFiles`（内部） | `(dir)` | 递归收集文件，返回相对 `dir` 的 POSIX 路径数组并排序；目录不存在返回 `[]` |

**`graphFileName` 的关键细节**：引擎只读 `<sanitize(仓库名)>_dependency_graph.json`。Python 的 `sanitize_repo_name` 使用 `c.isalnum()`（Unicode 字母数字），中文/日文字符会原样保留（实测 `.probe-fsoft/wiki_out_1a/temp/dependency_graphs/中文_空格_fixture_dependency_graph.json`）。因此实现用 `/[^\p{L}\p{N}]/gu` 替换非 Unicode 字母数字为 `_`，而不是 `[A-Za-z0-9]`；否则中文仓库名的依赖图会被误判「缺失」，导致每轮白退全量。

**`isStateDocPath(rel)` 的筛选规则**（判据是「下一轮增量是否需要读它」，而不是「它是否在 docs 里」）：

1. 排除叶子编排侧的运行期残留：`dsh_leaf_checkpoint.json`（叶子断点）、`dsh_leaf_plan.json`（叶子计划）、`dsh_leaf_progress.jsonl`（叶子进度），以及它们带 `.` 后缀变体的文件（如 `dsh_leaf_checkpoint.json.bak`），这些都不跨轮；
2. 排除所有 `*.prev.json`（`snapshot_old_graph()` 当轮从主图复制的临时副本，跨轮从不读，入库只会让每轮多背一份全量图）；
3. 所有 `.md` 收录（文章：updater 原地 patch 的目标）；
4. `temp/` 下仅收录 `STATE_TEMP_FILES` 白名单与 `STATE_TEMP_DIRS` 前缀；
5. 顶层 `.json`（`module_tree.json`、`first_module_tree.json`、`metadata.json`、`update_record.json`）与其他子目录文件收录。

### 状态凭据读写

| 函数 | 签名 | 返回 | 说明 |
| --- | --- | --- | --- |
| `readState` | `(stateDir, repoRoot)` | `{ok, code, state, reason}` | 严格反序列化 `state.json`，校验对象形态与 `stateVersion === NATIVE_STATE_VERSION` |
| `readStateText` | `(stateDir, repoRoot)` | `string \| null` | 读原始文本，供「内容未变就不重写」的字节比较 |
| `isUpdateEligible` | `({stateDir, repoRoot, baseCommit, engineVersion, headCommit})` | `{eligible, reason, state, missing}` | 判断本轮能否走真实组件级增量 |
| `buildStatePayload` | `(options)` | `object` | 组装下一轮 `state.json` 的内容 |
| `stateFileItem` | `(payload, stateDir = NATIVE_STATE_DIR)` | `{rel, content}` | 把 payload 序列化为落地器的写集项（`JSON.stringify(payload, null, 2) + '\n'`） |
| `stateFingerprint` | `(text)` | `string` | 去掉 `updatedAt` 与 `notes` 后的稳定指纹，避免无变化轮制造无意义提交 |

`readState` 在反序列化边界上**检查而非信任**磁盘内容，失败码如下：

| `code` | 触发条件 | `reason` 方向 |
| --- | --- | --- |
| `absent` | `ENOENT` | 还没有持久化状态（首次增量） |
| `unreadable` | 其它读盘错误 | `state.json` 不可读 |
| `corrupt` | 非法 JSON / 非对象 / 数组 | `state.json` 不是合法 JSON 或不是对象 |
| `version` | `Number(parsed.stateVersion) !== NATIVE_STATE_VERSION` | 磁盘版本与本层不兼容 |

`buildStatePayload` 的关键设计：**本文件不记录本轮结局**，只记录「本轮开始时的已消费范围」与「本轮看见了哪些变化」。原因是本轮基线是否推进的权威在 `.codewiki/_meta.yaml`，而 `state.json` 必须在 apply 之前就落盘且与文章共用同一份 pre-image；若写成「本轮结局」，就得在 apply 之后再改一次文件，造出第二个提交并让回滚语义分叉。于是「未消费凭据」成立的方式是：

- 本轮失败 → `_meta.yaml` 基线未前移 → 下一轮 change-set 仍从旧基线算起，`pendingChanges` 里的变化重新出现（不丢）；
- 本轮成功 → `_meta.yaml` 基线前移 → 下一轮 change-set 起点随之更新，`pendingChanges` 仅作审计记录。

字段要点：

| 字段 | 含义 |
| --- | --- |
| `stateVersion` | 固定为 `NATIVE_STATE_VERSION`（1） |
| `repoRoot` | 仓库根路径快照 |
| `consumedRange` | `{baseCommit, headCommit}`，`_meta.yaml:last_compiled_commit` 的副本，供审计与基线不一致诊断 |
| `pendingChanges` | 四路合一的本轮变化（`committed` 截断 2000，其余 500，`reason` 1000），全路径经 `toPosix` 规范化 |
| `unconsumed` | 已读进产物但尚未进入任何 commit 的路径（最多 2000），下一轮无条件并入变化集 |
| `engineVersion` | 引擎版本，用于版本兼容判定 |
| `scope` / `effectiveScope` | 本轮请求的 scope 与实际生效的 scope（显式记录 full 回退） |
| `updateOutcome` | 引擎更新结局；`null` 表示沿用上一轮 |
| `fallbackReason` | 显式全量回退原因 |
| `forceFullReason` | 一次性强制全量指令；**不继承 `previous`**，下一轮不传即自动归零 |
| `missingRepair` | 「因产物缺页转过全量」的凭据；`undefined` = 沿用上一轮，`null` = 明确清除（缺口已补齐） |
| `notes` | 最近 20 条说明 |
| `updatedAt` | ISO 时间戳；`stateFingerprint` 会剔除它以避免无变化轮重写 |

`stateFingerprint(text)` 在 `JSON.parse` 成功时剔除 `updatedAt` 与 `notes` 后 `JSON.stringify(rest)`，解析失败时退回原文。`native-run.js` 用它比较上一轮 `state.json` 文本与新生成的 `stateFileItem().content`：指纹相同则原样复用 `prevText`，使无实质变化的轮次不产生真实提交。

### 水合、采集与留档

| 函数 | 签名 | 返回 | 说明 |
| --- | --- | --- | --- |
| `hydrateDocsDir` | `({stateDir, repoRoot, docsDir, overwrite = true})` | `{hydrated, retained, skipped}` | 跑引擎之前把 `<stateDir>/docs` **复制**进临时 `docsDir` |
| `captureDocsDir` | `({docsDir, stateDir = NATIVE_STATE_DIR})` | `{files, captured, missing}` | 引擎产出后采集状态写集，项形态 `{rel, content}`，`rel` 相对仓库根 |
| `archiveDocsTree` | `({docsDir, destDir})` | `{ok, dir, files, bytes, error?}` | 把引擎产出的整棵原始 docs 树复制到仓库外留档（事实来源） |

**`hydrateDocsDir` 要点**：

- 恒用 `copyFileSync`，绝不移动；源在仓库内受 git 管理，是下一轮权威，目标在临时目录由引擎就地改写。
- `overwrite = false` 时，若目标已存在：`.json` 解析失败（说明是污染/半截文件）则用源覆盖并记入 `hydrated`，否则记入 `retained`；`native-run.js` 实际恒传 `overwrite: true`，以保证水合底稿全部来自仓库基线快照，避免中断轮残留的新图污染下一轮。
- 单文件失败不中断，记入 `skipped`（`rel（errno）`）。

**`captureDocsDir` 要点**：

- 遍历 `listFiles(docsDir)`，用 `isStateDocPath` 过滤，逐文件以 `utf8` 读入；
- 检测到 U+FFFD（非合法 utf8）则跳过并记入 `missing`，避免写回坏数据；
- 输出 `files` 中的 `rel` 为 `${stateDir}/docs/${docRel}`，可直接作为 `applyNativeOutput` 的 `extraFiles`，与文章共用 pre-image、回滚与提交；
- 硬依赖缺失单独报错：逐一检查 `STATE_REQUIRED_DOCS` 与 `temp/dependency_graphs/`，确保「下一轮将无法增量」在结果里可见。

**`archiveDocsTree` 要点**：

- 留档的是**引擎原始输出整棵树**（设计文档 L20 要求的事实来源），目标目录必须由调用方给在仓库外（`native-run.js` 从 `rawTreeRoot` 按 `requestId` 分目录，并配 TTL 清理）；放进 `.codewiki/` 会被 `cw index` 收成第二份文章，放进仓库还会污染 git 状态。
- 双向嵌套检查：`nested(src, dst) || nested(dst, src)` 拒绝源与目标重叠；跨盘时 `path.relative` 返回绝对路径，用 `!path.isAbsolute(r)` 排除误判。
- 失败语义：留档是**证据**不是产物。缺参、目录重叠、源目录为空、源不可读、建目录失败或全部文件复制失败都返回 `ok:false` + `error`；部分文件失败返回 `ok:true` 并在 `error` 中摘要；调用方只记 note，绝不让一次编译因留档失败。

### 跨轮未消化变化合并：`mergeUnconsumed`

```javascript
mergeUnconsumed({ changeSet, prevUnconsumed = [] })
  → { unconsumed, consumedNow, dropped, effectiveChanges, carried }
```

**要解决的问题**：FSoft 组件级增量读取的是工作区实际文件构建的新图，未提交改动确实会被引擎看见并写进文章；但 cw 基线（`_meta.yaml:last_compiled_commit`）推进的是 HEAD。于是出现「文章已覆盖未提交改动，基线却停在 HEAD」——下一轮 change-set 从新 HEAD 算起，这些未提交改动再也算不进变化集，文章与源码脱节而系统一路绿到底。这是第二类「丢变化」。

**解法**：把「已经读进产物、但还没进任何 commit」的路径记入 `state.json` 的 `unconsumed`，每轮无条件并入变化集，直到它们真的出现在 `git diff base..HEAD`（`committed`）里才移出——移出那一刻即「消费成立」。

处理步骤：

1. 从 `changeSet.staged` / `unstaged` / `untracked` 构造 `pendingNow`（这三路尚未进 commit，一律算未消费）；
2. 从 `changeSet.committed` 构造 `committedNow`（含改名两端 `path` 与 `from`）；
3. 构造 `seenNow = committedNow ∪ pendingNow ∪ deleted ∪ renamed 两端`，即本轮 git 能看见的全部路径；
4. 遍历 `prevUnconsumed`：
   - 命中 `committedNow` → `consumedNow`（消费成立，移出）；
   - 命中 `seenNow` → `stillUnconsumed`（继续携带）；
   - 都不命中 → `dropped`（死条目，丢弃）。
5. `unconsumed = sort(unique(stillUnconsumed ∪ pendingNow))`；
6. `effectiveChanges = sort(unique(changeSet.sourceChanges ∪ unconsumed))`，供引擎与质量门判断「消化了什么」。

**为什么要丢弃死条目**：按「只有 committed 才算消化」的规则，文件被删且删除从未提交时，路径永远进不了 `committed`，会被永久携带。真机上 `dsh-subagent-auto-router` 积了 37 条 `.dsh-ops/panel/*.json`（目录早被清掉），`dsh-git-worktree` 积了 6 条 `.diag-tmp/*`，导致工作区明明干净却每轮判「有变化」跑完整一轮。判据是「git 看不见」，因此被 `.gitignore` 忽略的文件也会被有意丢弃：用户写进 `.gitignore` 即声明「这不是仓库内容」，它们永远进不了 commit，携带它们等于保证 idle 轮永不成立。

---

## 数据流与生命周期

```mermaid
flowchart LR
    A["上一轮 state.json<br/>+ _native-state/docs"] --> B["readState<br/>mergeUnconsumed"]
    C["collectChangeSet<br/>四路变化"] --> B
    B --> D{"isUpdateEligible<br/>资格判定"}
    D -->|"eligible"| E["hydrateDocsDir<br/>复制进临时 docsDir"]
    D -->|"ineligible"| F["显式 full<br/>记录 fallbackReason"]
    E --> G["runEngine action=update"]
    F --> H["runEngine action=generate"]
    G --> I["gateNativeOutput<br/>质量门"]
    H --> I
    I --> J{"done 且<br/>canAdvanceBaseline"}
    J -->|"是，且非漂移非 idle"| K["captureDocsDir<br/>buildStatePayload<br/>stateFileItem"]
    J -->|"否 / idle / 漂移"| L["保留上一轮受管状态<br/>漂移时仅写 forceFullReason"]
    K --> M["applyNativeOutput<br/>extraFiles + pruneRoots"]
    L --> M
    M --> N[".codewiki/_native-state<br/>与文章同事务提交"]
    N --> A
```

原始树留档是旁路证据流，发生在引擎写完 `docsDir` 之后、质量门与采集就地加工之前：

```mermaid
flowchart LR
    E["引擎产物 docsDir"] --> A["archiveDocsTree<br/>destDir = rawTreeRoot/requestId"]
    A --> B["仓库外原始树留档<br/>事实来源"]
    E --> C["captureDocsDir<br/>采集受管状态"]
    E --> D["gateNativeOutput<br/>按映射改写/渲染"]
    C --> F["applyNativeOutput.extraFiles"]
    D --> F
    F --> G["同 pre-image / 同回滚 / 同提交"]
```

### 增量资格判定流程（`isUpdateEligible`）

每个不可增量的原因都要显式说出来并进入 `fallbackReason`，因为「悄悄退全量」会让用户以为增量生效、实际每轮都在全量重编。

```mermaid
flowchart TD
    S["开始 isUpdateEligible"] --> R{"readState 成功?"}
    R -->|"否"| R1["eligible:false<br/>原因: absent / unreadable / corrupt / version"]
    R -->|"是"| M1{"STATE_REQUIRED_DOCS<br/>都存在?"}
    M1 -->|"否"| M2["eligible:false, missing 列出<br/>缺 module_tree.json / metadata.json"]
    M1 -->|"是"| G1{"temp/dependency_graphs/<br/>graphFileName 存在?"}
    G1 -->|"否"| G2["eligible:false, missing 列出依赖图"]
    G1 -->|"是"| F1{"forceFullReason 非空?"}
    F1 -->|"是"| F2["eligible:false<br/>上轮状态漂移，强制全量"]
    F1 -->|"否"| V1{"engineVersion<br/>与记录一致?"}
    V1 -->|"否"| V2["eligible:false<br/>引擎版本变化，旧图不可比"]
    V1 -->|"是"| B1{"recorded.consumedRange.baseCommit<br/>== 本次 baseCommit?"}
    B1 -->|"相同"| OK["eligible:true, reason:''<br/>走组件级增量"]
    B1 -->|"不同"| OK2["eligible:true<br/>带基线不一致说明<br/>以 cw 基线为准"]
```

基线不一致**不是错误**（cw 基线可能被别的任务前移），因此返回 `eligible: true` 但附带可读的 `reason`，记录到 notes 让人看得见；未消费变化仍由 `mergeUnconsumed` 并入。

---

## 状态写入的触发条件（与 `native-run.js` 的契约）

`native-run.js` 在 3.5 段「gate 之后、apply 之前」统一决定本轮如何处置受管状态；`persistState` 是唯一允许改写 `.codewiki/_native-state` 并裁剪它的条件：

| 分支 | 条件 | 写集内容 | `pruneRoots` |
| --- | --- | --- | --- |
| 状态漂移 `noChangeDrift` | 引擎报 `no_change` 但 `findGraphComponentDrift` 发现图内源文件有未消化组件变化 | 仅一条带 `forceFullReason` 的 `state.json`，不碰 `docs/` | 不含状态目录 |
| 无变化轮 `idleRound` | `resolution=update` + `updateOutcome=no_change` + `effectiveChanges` 空 + `unconsumed` 空 | 空，沿用上一轮状态 | 不含状态目录 |
| 完整成功 | 引擎 `done` + `report.canAdvanceBaseline === true` + `captureDocsDir` 无 `missing` | `captureDocsDir().files` + `stateFileItem(buildStatePayload(...))`（指纹相同则复用旧文本）+ 可能的 `engine-lock.json` / TechDocs 站点 | 含 `<stateDir>/docs` |
| 未完整消化 / 采集异常 | `partial` / `failed` / `stateIncomplete` | 保留基线状态，仅交付已写文章 | 不含状态目录 |

`advanceBaselineOk = persistState && !noChangeDrift && !stateIncomplete && engineOutcome === 'done' && report.canAdvanceBaseline === true`，显式作为 `applyNativeOutput({ advanceBaseline })` 的布尔参数；传 `null` 会让 apply 回退到 `report.canAdvanceBaseline`，在 `no_change` 轮（引擎已把 `metadata.commit_id` 刷成 HEAD）误判可推。

**状态漂移防线**：当引擎报 `no_change` 但依赖图内源文件确有组件增删 / `body_hash` / `signature` / 依赖边差异时，说明水合的旧图不是基线源码的图。此时只持久化 `forceFullReason` 凭据（同样随 apply 同 pre-image、同回滚、同提交），下一轮 `isUpdateEligible` 读到它即强制全量重建，打破「污染图 → no_change → 污染图」死循环；全量成功推进基线并重写 `state.json` 后该字段自动归零（因为 `buildStatePayload` 不继承 `prev.forceFullReason`）。

**缺页修复凭据 `missingRepair`**：当水合后 `findMissingModuleDocs` 发现模块树中有从未写过页面的模块，或 `overview.md` 存在指向已消失页面的陈链时，`native-run.js` 转全量修复并记录 `{baseCommit, modules, overviewLinks, attempts, at}`。判据用「已提交的编译基线」而非 HEAD（partial 轮仍可能产生 wiki 提交使 HEAD 前进）。若下一轮同一基线、同一批缺口且 `effectiveChanges` 为空，则不再重复几十分钟的全量，仍如实报 partial 并递增 `attempts`；`buildStatePayload` 对它采用 `undefined = 沿用上一轮`、`null = 明确清除` 的三态语义。

---

## 与相邻模块的关系

| 相关页面 | 关系 |
| --- | --- |
| [engine_3_native_run](engine-3-native-run.md) | 直接调用方：1.5 段做 `readState` / `mergeUnconsumed` / `isUpdateEligible` / `hydrateDocsDir`，2.9 段调 `archiveDocsTree`，3.5 段调 `captureDocsDir` / `buildStatePayload` / `stateFingerprint` / `stateFileItem` / `readStateText`，并把写集交给 apply |
| [engine_3_openai_bridge](engine-3-openai-bridge.md) | 同属 engine_3；桥的状态不进入受管状态，仅引擎产物进入 |
| [engine_3](engine-3.md) / [CodeWiki_Generation_Engine_Pipeline](codewiki-generation-engine-pipeline.md) | 所属阶段与整体流水线 |
| [engine](engine.md) | `lib/change-set.js::collectChangeSet`（四路变化集）、`lib/engine/client.js::runEngine`（协议客户端）、`lib/engine/apply-plan.js::applyNativeOutput`（同事务落地）、`lib/engine/mapping.js::findMissingModuleDocs`（水合后完整性检查） |
| [engine_2](engine-2.md) | `lib/engine/contract.js::validateEngineResult`（`updateOutcome` 枚举）、`lib/engine/manifest.js::doctor`（`engineVersion` 来源）、`lib/engine/llm-bridge.js` |
| [engine_4](engine-4.md) | `lib/engine/quality-gate.js::gateNativeOutput`（`artifactCommit` 取 `metadata.json` 的 `generation_info.commit_id`，`canAdvanceBaseline` 决定 `persistState`） |
| [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform](workspace-search-quality-and-vendored-fsoft-platform.md) | `lib/engine/workspace-snapshot.js::createWorkspaceSnapshot`（未提交改动合成临时 commit，`consumedCommit` 写进 `metadata.json`）、`lib/git-paths.js::toPosix`（本模块唯一外部导入）、`lib/engine/quality-gate.js` |
| [Extension_UI,_Command_Controller,_and_Host_Integration](extension-ui-command-controller-and-host-integration.md) | `index.js` 的 `apply` 注入服务与工具、`worker` 并发编排、`readJsonFile` / `reposFileFor` 管理作业仓库清单 |

### 与 `cw` 基线及索引的一致性

- 基线权威是 `.codewiki/_meta.yaml:last_compiled_commit`；`state.json.consumedRange` 是审计副本，两者不一致时 `isUpdateEligible` 仍允许增量但给出 `reason`，且 `mergeUnconsumed` 保证未消费路径不丢。
- `state.json` 与 `_native-state/docs/**` 都位于 `_` 开头子树，`cw index` 与 `apply-plan.js::isArticleProductPath` 均以「首段以 `_` 开头」跳过，避免受管状态被当文章收录或参与「索引必须收录本次写 .md」校验。
- `applyNativeOutput` 的 `pruneRoots` 仅在 `persistState === true` 时包含 `<stateDir>/docs`，按本轮写集裁剪「上一轮有、本轮没有」的过期状态文件；裁剪发生在写盘之后、索引之前，与写集共享 pre-image 与回滚，顺序反了会让下一轮水合读到「新图 + 旧文章」这种从未存在过的组合。

---

## 打包与运行配置

本模块随 `package.json` 的 `"files"` 字段中的 `"lib"` 目录整体发布（`"type": "module"`，Node `>=24.9.0`），无独立构建步骤。`cordis.patch.yml` 中与状态语义相关的配置项：

- `nativeEngine: true`（默认）：编译交给上游 FSoft Python 引擎，本层状态才生效；
- `nativeEnginePython`：venv 解释器绝对路径，留空走环境变量 `DSH_CODEWIKI_PYTHON` 或 `python`；
- `nativeEngineEntry`：入口脚本路径，默认 `lib/engine/python/entry.py`；
- `nativeEngineTimeoutMs`：单次引擎调用上限，默认 180 分钟；
- `autoCommit: true`（默认）：产物与受管状态随同一个自动提交入库。

环境不闭合时以 `engine-deps` 明确失败，环境安装脚本为 `tools/fsoft-engine/setup-env.sh`。留档目录由调用方传入仓库外路径（`native-run.js` 的 `rawTreeRoot`），不随包分发。

---

## 诊断速查

| 现象 | 检查点 |
| --- | --- |
| 每轮都退全量 | `state.json` 是否存在且 `stateVersion === 1`；`isUpdateEligible` 的 `missing` 与 `reason`；`temp/dependency_graphs/<graphFileName>` 是否按 Unicode 规则命名 |
| 中文仓库名永远无法增量 | `graphFileName` 必须用 `\p{L}` / `\p{N}`，不能用 `[A-Za-z0-9]` |
| 索引出现重复文章 | 受管目录首段是否以 `_` 开头；是否误把原始树留档放进 `.codewiki/` |
| 文章比源码新却一路绿 | `state.json.unconsumed` 是否正确携带 staged / unstaged / untracked 路径，并在进入 `committed` 后移出 |
| 工作区干净仍每轮跑全轮 | `mergeUnconsumed` 的 `dropped` 是否清除了「git 看不见」的死条目 |
| 引擎报 `no_change` 却基线不动 | `state.json.forceFullReason` 是否记录了状态漂移；下一轮是否按凭据强制全量 |
| 无变化轮仍产生提交 | `stateFingerprint` 是否剔除了 `updatedAt` / `notes`；`idleRound` 是否跳过了状态重写与基线推进 |
