---
title: 工作区清单与文档状态
type: module
source_files:
  - lib/engine/manifest.js
  - lib/engine/mapping.js
  - lib/engine/native-state.js
  - lib/engine/techdocs.js
  - lib/engine/workspace-snapshot.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_production_workflow/Engine_orchestration_and_quality_control/workspace_manifest_and_documentation_state.md
---
# 工作区清单与文档状态

本模块是原生 FSoft 引擎生产通道的**环境凭据、映射翻译、跨轮状态与磁盘快照底座**，覆盖编译生命周期的五个关键横切关注点：`lib/engine/manifest.js`（引擎清单与锁定）、`lib/engine/mapping.js`（FSoft 产物到 `.codewiki/` 的映射与完整性判定）、`lib/engine/native-state.js`（跨轮受管状态持久化）、`lib/engine/techdocs.js`（TechDocs 站点回读）、`lib/engine/workspace-snapshot.js`（未提交工作区改动的临时提交快照）。

它本身不启动引擎进程、不做质量裁决、也不直接写盘落地：这些职责分别由 [引擎执行与桥接](engine-execution-and-bridges.md) 与 [原生输出校验与质量](native-output-validation-and-quality.md) 承担。本模块提供**纯函数与文件级 I/O 工具**，由 `lib/engine/native-run.js::runNativeJob` 按固定顺序编排，并把自身产出作为写集项（`extraFiles` / `deleteFiles`）交给 `applyNativeOutput`，从而与文章共享同一份 pre-image、同一次回滚、同一个自动提交。

## 1. 模块定位与边界

FSoft 是**外部引擎**：版本与依赖不由本仓库控制，产物由一套跨轮状态（模块树、依赖图、元数据、旧文章）与工作区源码共同决定。没有清单与状态凭据时，同一份 wiki 在不同机器、不同 pip 状态或不同上游源码 commit 下会产出不同结果，而错误往往表现为「模型不听话」而不是「环境漂了」或「增量状态缺了」。本模块把这类隐性事实全部显式化、可机读化：

| 关注点 | 文件 | 回答的问题 | 主要消费者 |
| --- | --- | --- | --- |
| 环境清单与锁 | `lib/engine/manifest.js` | 现在跑的是哪个引擎、哪个 Python、哪份上游源码、依赖是否闭合 | `runNativeJob` 的 `env` 阶段、失败诊断 |
| 产物映射与缺页 | `lib/engine/mapping.js` | FSoft 的 docs 树如何翻成 `.codewiki/` 写集，模块树里哪些页没产出、哪些页已过期 | 质量门 `gateNativeOutput`、`runNativeJob` 增量决议 |
| 跨轮受管状态 | `lib/engine/native-state.js` | 下一轮能不能做组件级增量，需要水合哪些文件，未消费的变化如何记账 | `runNativeJob` 的增量决议、水合、状态采集 |
| TechDocs 回读 | `lib/engine/techdocs.js` | 引擎在仓库外导出的 mkdocs 站点如何并进写集 | `runNativeJob` 的 3.8 段 |
| 工作区快照 | `lib/engine/workspace-snapshot.js` | 未提交改动如何形成一个真实 commit 供引擎记账 | `runNativeJob` 的 1.9 段、质量门基线裁决 |

> 历史沿革与阶段划分见上层页面 [文档生产工作流](documentation-production-workflow.md) 与 [引擎编排与质量控制](engine-orchestration-and-quality-control.md)。

## 2. 架构总览

```mermaid
flowchart TB
  subgraph Orchestrator["编排层 runNativeJob (lib/engine/native-run.js)"]
    ENV["1 env: doctor + 锁校验"]
    DEC["1.5 增量决议"]
    SNAP["1.9 工作区快照"]
    ENG["2 runEngine + 模型桥"]
    AUD["2.6 原始树留档 + 质量门"]
    COL["3.5 采集受管状态与锁"]
    TD["3.8 TechDocs 回读"]
    DEL["3.7 孤儿页判定"]
    APPLY["4 applyNativeOutput"]
    ENV --> DEC --> SNAP --> ENG --> AUD --> COL --> TD --> DEL --> APPLY
  end

  subgraph Module["本模块"]
    MAN["manifest.js<br/>doctor / probeEnvironment / compareLock<br/>buildLockBody / writeLock"]
    MAP["mapping.js<br/>findMissingModuleDocs / staleDocPages<br/>mapFsoftOutput"]
    NAT["native-state.js<br/>stateDocFiles / isUpdateEligible<br/>hydrateDocsDir / captureDocsDir / mergeUnconsumed"]
    TECH["techdocs.js<br/>captureSite"]
    WS["workspace-snapshot.js<br/>createWorkspaceSnapshot"]
  end

  subgraph Disk["磁盘与 Git"]
    LOCK[".codewiki/engine-lock.json"]
    STATE[".codewiki/_native-state/"]
    SITE[".codewiki/_techdocs/"]
    ARTS[".codewiki/modules / _index.md / _meta.yaml"]
    DOCS["仓库外临时 docsDir"]
    GIT["独立 GIT_INDEX_FILE<br/>commit-tree 无 ref"]
  end

  ENV --> MAN
  DEC --> NAT
  DEC --> MAP
  DEC --> NAT
  SNAP --> WS
  ENG --> DOCS
  AUD --> MAP
  AUD --> NAT
  COL --> MAN
  COL --> NAT
  TD --> TECH
  APPLY --> ARTS
  WS --> GIT
  MAN --> LOCK
  NAT --> STATE
  TECH --> SITE
  NAT -.水合复制.-> DOCS
  DOCS -.采集写集.-> NAT
```

### 2.1 与相邻模块的依赖

```mermaid
flowchart LR
  CS["change-set.js::collect"] -->|四路变化集| NATIVE["native-run.js::runNativeJob"]
  GP["git-paths.js::toPosix"] --> MAN["manifest.js"]
  GP --> MAP["mapping.js"]
  GP --> NAT["native-state.js"]
  GP --> WS["workspace-snapshot.js"]
  CONTRACT["contract.js::ENGINE_CONTRACT_VERSION"] --> MAP
  MAN --> NATIVE
  MAP --> NATIVE
  NAT --> NATIVE
  TECH --> NATIVE
  WS --> NATIVE
  NATIVE --> GATE["quality-gate.js::gateNativeOutput"]
  NATIVE --> APPLY["apply-plan.js::applyNativeOutput"]
  CLIENT["client.js::runEngine"] -->|doctor 动作探测| MAN
  SETUP["tools/fsoft-engine/setup-env.sh"] -.修复环境建议.-> MAN
```

- `toPosix` 来自 [文档状态、变更追踪与任务持久化 · git 路径](documentation-state-change-tracking-and-job-persistence-change-tracking-and-git-paths.md)，统一所有落盘与比对路径分隔符。
- `ENGINE_CONTRACT_VERSION` 来自 [引擎结果契约与质量门](engine-result-contract-and-quality-gate.md)，`mapFsoftOutput` 把它写进映射结果。
- 四路变化集 `collectChangeSet` 来自 [变更追踪与 git 路径](documentation-state-change-tracking-and-job-persistence-change-tracking-and-git-paths.md)。
- 进程调用与协议帧参见 [引擎执行客户端](engine-execution-client.md)。
- 落地事务与写集约束参见 [原生输出应用与清理](native-output-application-and-cleanup.md)。

## 3. 引擎清单与环境指纹（`lib/engine/manifest.js`）

### 3.1 设计动机与常量

FSoft 源码从 git 直接安装时，其 `version` 在 `pyproject` 中写死为 `2.0.0`，上游前进多个 commit 也不会变；引擎自报的 `engine.commit` 实际取自**被编译仓库的 HEAD**，不是 FSoft 源码自身的 commit。因此本模块把两个概念彻底分开：

- `UPSTREAM_COMMIT = 'bfa95b6b201a12164e8713d4a802639a1c9a6dbe'`：本仓库显式声明的上游源码锁，是审计与漂移判据的唯一来源。升级上游必须「改这个常量 + 跑契约测试」，而不是 `pip install` 到最新版。
- `engine.commit`：引擎自报的运行现场，只作证据，不参与判定。

其他常量：`MANIFEST_VERSION = 1`、`ENGINE_LOCK_REL = '.codewiki/engine-lock.json'`。`normalizeUpstreamCommit(value)` 只接受 40 位小写十六进制，其余返回 `''`（未知），避免「锁了但锁错了」。

### 3.2 指纹计算

`probeEnvironment({ probe, engineRoot, upstreamCommit })` 接收调用方注入的只读 `probe` 函数（由 `runNativeJob` 通过 `client.js::runEngine` 的 `doctor` 动作实现），整理出 `{version, pythonVersion, upstreamCommit, pipCheckOk, pipCheckOutput, engineRoot}`，再由 `fingerprintOf(facts)` 计算 `sha256` 前 16 位：

```
manifest:${MANIFEST_VERSION} + version:${version} + python:${pythonVersion} + upstream:${normalizeUpstreamCommit(upstreamCommit)}
```

指纹**只吃决定产物内容的因素**。`pipCheckOk` 不进指纹：依赖闭合是「能不能跑」的闸门，不是「产物会是什么」的输入；把它算进指纹会让每次修依赖都像换了引擎。`engineRoot` 仅作审计记录。

### 3.3 比对状态机

`readLock({ repoRoot })` 读取 lock 文件，不存在或 JSON 损坏都返回 `null`（首次运行合法）。`compareLock({ current, lock })` 逐字段比对 `version`、`pythonVersion`、`upstreamCommit`（以及兜底 `fingerprint`），返回可机读差异数组与四种状态之一：

```mermaid
stateDiagram-v2
  [*] --> ProbeFailed : probe 抛错
  [*] --> Absent : 无 lock 且 pipCheckOk
  [*] --> Unhealthy : 无 lock 但 pip check 失败
  Absent --> Match : 写锁且字段一致
  Absent --> Drift : version / pythonVersion / upstreamCommit 变化
  Absent --> Unhealthy : pip check 失败
  Unhealthy --> Match : setup-env.sh 修复后一致
  Drift --> Match : 确认变化并重写 lock
```

- `absent`：首次运行，需要写一份 lock。`compareLock` 在读任何字段之前先检查 `pipCheckOk`，避免「没有 lock = 首次运行」把依赖不闭合的事实整个吞掉。
- `match`：完全一致。
- `drift`：`version` / `pythonVersion` / `upstreamCommit` 中至少一项变化，产物可能不同，必须让上层知道。
- `unhealthy`：指纹一致但 `pipCheckOk !== true`，能跑但不可信；建议执行 `tools/fsoft-engine/setup-env.sh` 修复环境。

`doctor({ probe, repoRoot, engineRoot, upstreamCommit })` 一次调用聚合「探测 + 比对 + 建议」，**不抛异常**（`probe` 抛错变成 `ok:false, status:'probe-failed'`），返回 `{ok, status, current, diffs, advice}`。`ok` 仅在 `match` 或 `absent` 时为 `true`。当 `upstreamCommit` 非法时额外附上 `上游 commit 未声明或格式不合法` 的说明。

### 3.4 落锁时机与事务性

`buildLockBody(current)` 单独构造落盘正文（`manifestVersion`、`fingerprint`、`version`、`pythonVersion`、`upstreamCommit`、`engineRoot`、`pipCheckOk`、`recordedAt`），不写盘。`writeLock({ repoRoot, current })` 则以 `${file}.${process.pid}.tmp` 临时文件 + `renameSync` 原子写入并返回 `ENGINE_LOCK_REL`。

**关键设计**：生产通道不在 `doctor` 阶段调 `writeLock`，原因有二：

1. 写 `.codewiki/engine-lock.json` 会让 `.codewiki/` 在 `cw init` 之前就存在，而落地器把「`.codewiki` 存在却缺 `_meta.yaml`」判成 `wiki-missing` 人工破坏并拒绝自动初始化，首次编译会因此在最后一步整批失败并回滚所有文章。
2. 若在 `apply` 之后写盘，lock 落在提交之外，成为工作区未跟踪改动，下一轮变化集永远不干净；无变化的一轮还会凭空多出一个提交。

因此 `runNativeJob` 在 `absent` 或「仅 `upstreamCommit` 漂移」（插件自身升级声明，放行）时，把 `buildLockBody(doc.current)` 作为 `extraFiles` 的一项并入写集，与文章共享 pre-image、同批回滚、同批提交。`doctor` 本身是**只读诊断**，不装依赖、不修环境、不联网。环境修复由 `tools/fsoft-engine/setup-env.sh` 完成：按 `locked-requirements.txt` 以 `--no-deps` 落盘冻结快照、editable 安装引擎本体、`pip check` 验收、预下载 `tree-sitter-language-pack` grammar、import 冒烟；详见 [构建、打包与配置](build-packaging-and-configuration.md) 与 [配置说明](extension-entry-point-and-job-controls.md)。

## 4. FSoft 产物映射与文档完整性（`lib/engine/mapping.js`）

### 4.1 两边模型与常量

| FSoft 产物 | cw 落点 | 说明 |
| --- | --- | --- |
| `overview.md` | `CodeWiki.md`（`WIKI_ENTRY`） | 入口页，不是文章 |
| 模块页 `{Name}.md` | `.codewiki/modules/<slug>.md`（`WIKI_MODULES_REL`） | `type=module`，`pageKind` 为 `leaf` / `parent` / `artifact` |
| `module_tree.json` | 不落盘 | 仅作 `source_files` 证据来源 |
| `metadata.json` | `.codewiki/_meta.yaml`（`WIKI_META_REL`） | `last_compiled_commit` / `layout` / `language` |
| `update_record.json` | `.codewiki/temp/update-record.json`（`WIKI_UPDATE_RECORD_REL`） | 原样搬运 |

布局词汇表与上游 `config.py` 对齐：`LAYOUT_HIERARCHICAL = 'hierarchical'`（上游默认，页落在 `<父路径...>/<模块名>.md`）、`LAYOUT_FLAT = 'flat'`（页都落在 docs 根部）；`OVERVIEW_FILENAME = 'overview.md'`、`OVERVIEW_STEM = 'overview'`。

### 4.2 四条硬规则

1. **不臆造 `source_files`**：只认真实组件→文件证据（`componentFiles` 显式映射或组件 id `::` 前的文件部分），并用 `fileExists` 过滤 `module_tree.json` 增量合并残留的死路径；拿不到就是空数组 + warning。
2. **不静默丢弃**：任何未映射页都进 `unmapped` 并带可机读原因，由上层决定 `partial`。
3. **不覆盖也不丢页**：`moduleSlug(name)` 把非 ASCII 字符折叠成 `-`，冲突时 `uniqueSlugPath` 分配 `<slug>-2` 等唯一后缀并记 warning，两篇都保留。
4. **不改技术内容**：只搬路径与类型，正文一字不动；原始 docs 树另存留档，规范化在引擎侧完成。

`indexModuleTree(moduleTree)` 递归展开 `module_tree.json`，为顶层键记录**完整层级** `modulePath`、组件列表、是否有子节点、`artifact` 标记与父模块名。保留完整层级是关键：只看模块名会让「模块从上层搬到更深一层」误判为「页已存在」，漏掉真实缺页。

### 4.3 `mapFsoftOutput` 与 `findMissingModuleDocs`

`mapFsoftOutput({ pages, moduleTree, componentFiles, metadata, updateRecord, overviewName, fileExists })` 是纯函数，返回带 `contractVersion` 的可序列化写集描述：`entry`、`articles`、`unmapped`、`meta`、`updateRecord`、`warnings`。whole-repository 模式下 `module_tree.json` 为 `{}`，此时页虽不在树里仍是真产物，进 `articles` 但标 `attribution: 'unattributed'`、空 `sourceFiles` 并附 warning；树非空而页名不在树里则进 `unmapped`。树里有模块但没产出页时给全局 warning，由上层裁决 `partial`。

`moduleDocRelPath(modulePath, layout)` 与上游 `doc_layout.module_doc_relpath()` 同口径。`findMissingModuleDocs({ pages, moduleTree, overviewName })` 遍历树中每个模块，用 `hasPageForModule` 先查层级路径 `<父路径...>/<模块名>.md`、再查根部 `<模块名>.md`，**不接受其它目录下的同名页**（模块搬家后的旧页应算缺页，由修复性全量处理）。返回缺失模块名数组，供 `runNativeJob` 增量决议在「水合后检查模块树与页面完整性」时触发全量修复；`overview` 在 `overviewName` 存在时被跳过。

`staleDocPages({ pages, moduleTree, overviewName })` 找出产物目录里不属于当前模块树的过期页（模块改名、聚类重建的残留）。树为空时返回 `[]`（whole-repository 模式无权威模块名，不能凭名字删页）。`runNativeJob` 只用它删除**仓库外的临时 docsDir** 中的陈页，已提交的 wiki 页由落地器按写集与孤儿判定处理。

## 5. 跨轮受管状态（`lib/engine/native-state.js`）

### 5.1 为什么需要持久化

FSoft 的组件级增量（rung 3）不是「重跑全量再挑几篇改」，它硬依赖上一轮留下的四样东西：

1. `module_tree.json`：缺失会让 `_update_options()` 直接返回 `None`，增量退化为全量；
2. `temp/dependency_graphs/<repo>_dependency_graph.json`：`snapshot_old_graph()` 复制成 `*.prev.json` 后做图 diff；
3. `metadata.json`：`generation_info.commit_id` 是 updater 的 `old_commit`，也是质量门的 `artifactCommit`；
4. 上一轮的文章：updater 原地 patch，页面不在就走 `missing_page` 重建。

引擎的 `docsDir` 是每轮新建的仓库外临时目录，轮间不留任何东西。因此本模块把这批状态以**复制**方式保存在仓库内的 `.codewiki/_native-state/`，再通过水合复制进当轮 `docsDir`——水合是复制而不是移动，任一侧写坏都不影响另一侧。

### 5.2 目录约定与状态文件清单

`NATIVE_STATE_DIR = '.codewiki/_native-state'`、`NATIVE_STATE_FILE = 'state.json'`、`NATIVE_STATE_VERSION = 1`、`stateDocsDir(stateDir)` 返回 `<stateDir>/docs`。

**目录必须以 `_` 开头**：`cw index` 会 `WalkDir` 递归整个 `.codewiki/`，只跳过仓库相对路径以 `_` 开头的项。放在 `.codewiki/temp/native-state/`（首段 `temp`）会让持久化的原始文章被索引收成第二份文章；落地器校验「索引必须收录本次写的 .md」也带同样的 `seg.startsWith('_')` 过滤。

主要常量与判据：

- `STATE_REQUIRED_DOCS = ['module_tree.json', 'metadata.json']`：引擎增量硬依赖。
- `STATE_TEMP_FILES = ['temp/reference_index.json', 'temp/artifact_index.json']`、`STATE_TEMP_DIRS = ['temp/dependency_graphs']`：需要跨轮保留的 `temp/` 白名单，其余中间件的入库只会让提交变大并让过期中间件被当成有效输入。
- `stateDocFiles(stateDir = NATIVE_STATE_DIR)` 返回 `{rel, docRel}[]` 清单，供审计与「哪些路径属于受管状态」的判据：两个必需文档 + `temp/dependency_graphs` 目录。
- `isStateDocPath(rel)` 判断一份 docs 文件是否进入受管状态：所有 `.md`、顶层 `.json`、`temp/` 白名单、其他子目录文件均纳入；排除 `dsh_leaf_checkpoint.*` / `dsh_leaf_plan.*` / `dsh_leaf_progress.jsonl*` 与 `*.prev.json`（当轮 `snapshot_old_graph` 的临时副本，跨轮从不读）。
- `graphFileName(repoRoot)` 对齐 Python 侧 `graph_store.sanitize_repo_name`：`c.isalnum()` 是 Unicode 字母数字，因此用 `\p{L}` / `\p{N}` 而非 `[A-Za-z0-9]`，否则中文仓库名的图会被误判缺失、每轮白退全量。

### 5.3 三条不变量

1. 只有「完整成功」才允许把本轮状态写成下一轮基线（`consume`）；`partial` / `failed` / `cancelled` 一律不推进，否则未消化的变化会被当成已消化。
2. 状态不完整（缺图、缺 `module_tree`、版本不符、基线不可达）→ 显式 `full`，并在 `state.json` 留下 `fallbackReason`；绝不假装 clean。
3. 水合是**复制**，源状态受 git 管理，目标 `docsDir` 在临时目录；状态文件与文章走同一个 pre-image、同一次回滚、同一个自动提交（通过 `apply-plan.js` 的 `extraFiles`）。

### 5.4 生命周期流程

```mermaid
flowchart TD
  A["readState(stateDir, repoRoot)<br/>校验存在性 / JSON / stateVersion"] --> B{"isUpdateEligible"}
  B -->|eligible| C["hydrateDocsDir 复制到 docsDir"]
  B -->|ineligible| F["显式 full 并记录 reason / fallbackReason"]
  C --> D{"hasFrozenLeafPlan<br/>且 resume?"}
  D -->|是| E["保留中断现场，直接续跑"]
  D -->|否| G["staleDocPages 清陈页<br/>findMissingModuleDocs 查缺页"]
  G --> H{"缺页或 overview 陈链?"}
  H -->|同基线同缺口已试过| I["不重复全量<br/>累计 missingRepair.attempts"]
  H -->|首次出现| F
  H -->|否| J["UPDATE 动作"]
  E --> J
  F --> K["GENERATE 动作"]
  J --> L["引擎产出 docsDir"]
  K --> L
  L --> M{"engine done 且<br/>gate canAdvanceBaseline<br/>且非漂移非 idle?"}
  M -->|是| N["captureDocsDir + buildStatePayload<br/>进 extraFiles 与文章同事务"]
  M -->|否| O["保留基线状态，不裁剪<br/>必要时写 forceFullReason"]
```

- `readState` 在反序列化边界严格检查对象类型与 `stateVersion`，坏掉时返回 `{ok:false, code:'absent'|'unreadable'|'corrupt'|'version', reason}`。
- `isUpdateEligible({ stateDir, repoRoot, baseCommit, engineVersion, headCommit })` 依次检查：必需文档与依赖图存在性 → `forceFullReason` 一次性强制全量凭据 → 引擎版本兼容 → 基线一致性（不一致仍 `eligible:true`，但返回诊断 reason，以 cw 基线为准）。每个不可增量原因都进 `reason`，由上层写入 `fallbackReason`，避免「悄悄退全量」。
- `hydrateDocsDir({ stateDir, repoRoot, docsDir, overwrite })`：`overwrite=false` 时若目标 JSON 合法则保留，损坏则覆盖；返回 `{hydrated, retained, skipped}`。
- `hasFrozenLeafPlan(docsDir)` 检查 `dsh_leaf_plan.json`（`version === 5` 且带 `plan` 对象）与 `.dsh-leaf-base` 标记，判断是否为可续跑的中断现场。
- `archiveDocsTree({ docsDir, destDir })` 把**引擎原始 docs 树**完整复制到仓库外独立目录留档（事实来源）。目标与源互不嵌套（双向检查，`isAbsolute` 用于排除跨盘路径）；留档失败只返回 `ok:false + error` 记 note，绝不让编译失败。留档位置不能在 `.codewiki/` 内，理由同 5.2。

### 5.5 采集、凭据与未消费变化

- `captureDocsDir({ docsDir, stateDir })` 按 `isStateDocPath` 筛选，按 utf8 读取并跳过含 `U+FFFD` 的非文本，返回 `{rel, content}[]`（`rel` 相对仓库根）与 `captured` / `missing`；硬依赖与 `temp/dependency_graphs/` 缺失会单独进 `missing`，供上层判定 `stateIncomplete`。
- `buildStatePayload(...)` 组装 `state.json`：记录 `consumedRange`（本轮开始时的已消费范围，权威是 `.codewiki/_meta.yaml`）、`pendingChanges`（四路变化）、`unconsumed`、`engineVersion`、`scope` / `effectiveScope`、`updateOutcome`、`fallbackReason`、`forceFullReason`、`missingRepair`、`notes`（截断到 20 条）。**不记录本轮结局**，因为 `state.json` 必须在 `apply` 之前落盘并与文章共享 pre-image，写成「本轮结局」就必须 apply 后再改一次，造成第二个提交与回滚语义分叉。`forceFullReason` 不继承 `previous`——只有本轮显式判定状态漂移时写入，下一轮全量成功时自动归零；`missingRepair` 为 `undefined` 时沿用上一轮，`null` 表示明确清除。
- `stateFileItem(payload, stateDir)` 返回写集项；`stateFingerprint(text)` 去掉 `updatedAt` 与 `notes` 后算实质内容指纹，避免无变化轮因时间戳变化产生真实提交。
- `mergeUnconsumed({ changeSet, prevUnconsumed })` 解决「文章已覆盖未提交改动、基线却停在 HEAD」导致的丢变化：把 `staged` / `unstaged` / `untracked` 并入 `unconsumed`，直到路径出现在 `committed` 才移出（`consumedNow`）；本轮 git 完全看不见的旧账进 `dropped`（永久携带会导致 idleRound 永不成立）；输出 `effectiveChanges = sourceChanges ∪ unconsumed`。

`state.json` 的 `unconsumed` 与 `forceFullReason` / `missingRepair` 共同构成跨轮恢复协议，配合 [变更追踪](documentation-state-change-tracking-and-job-persistence.md) 与 [自动更新守卫](documentation-state-change-tracking-and-job-persistence-update-record-and-guard.md) 中的防死循环策略。

## 6. TechDocs 站点回读（`lib/engine/techdocs.js`）

上游 PR #155 的 `techdocs_generator.py` 用 `Path.write_text` 直接写盘，绕开落地器会让 partial/failed 轮留下半成品站点，且不在同一份 pre-image 里、回滚收不走。因此 `runNativeJob` 通过 `techdocsDir` 把站点输出指到仓库外临时目录，再由 `captureSite({ siteDir, destDir = TECHDOCS_DIR })` 读成写集项交给 `extraFiles`。

`TECHDOCS_DIR = '.codewiki/_techdocs'` 同样以 `_` 开头，使站点的 `.md` 不被 `cw index` 收集，也不会被 `findArticlesMissingFromIndex` 判为「写集里的 .md 没被收录」。

`captureSite` 递归收集文件，只收 utf8 文本；含 `U+FFFD` 的图片、字体等二进制资源跳过并记进 `skipped`（落地器 `extraFiles` 要求 `content` 是字符串，硬塞二进制等于写坏文件）。站点是引擎原始产物（`docsDir` 同源）的可浏览版本，与 `.codewiki/modules/` 中经质量门与链接重写加工后的模块页**不逐字相同**。无变化轮（`idleRound`）跳过回读，避免纯改动的提交。

## 7. 工作区快照（`lib/engine/workspace-snapshot.js`）

### 7.1 问题与做法

FSoft 只从 `<old_commit>..<new_commit>` 取 diff，未提交改动不进 `update_record`。虽然引擎实际读取工作区文件（内容是对的），但 `metadata.json` 的 `commit_id` 只能写 HEAD，于是产物与 HEAD 的对应关系是假的：下一轮拿 HEAD 当 `old_commit` 会漏掉这些改动。

`createWorkspaceSnapshot({ repoRoot, changeSet })` 用**独立 index 文件**（`GIT_INDEX_FILE`）执行 `read-tree <parent>` → `add -A -- .` → `write-tree` → `commit-tree`，生成一棵包含全部工作区改动、parent 指向 HEAD 的真实 commit，**不写任何 ref**：

- 用户的分支、HEAD、工作区与真实 index 一个字节都不动；
- 得到的 sha 是 `.git/objects` 里真实可达的 commit，可被 `rev-parse` / `cat-file` 校验，可作为 `metadata.generation_info.commit_id` 供下一轮做 `old_commit`；
- 不挂任何 ref，因此**不能**作为已提交基线推进（gc 后自然消失，质量门仍判 `partial`）。

`dirtyCount` 统计 `staged + unstaged + untracked`，为 0 时直接返回 `ok:false` 不造快照。`snapshotExists({ repoRoot, sha })` 用 `git cat-file -t` 校验对象类型为 `commit`，供测试与排障；`shortSha(sha)` 截取前 12 位用于日志与 note。

### 7.2 失败语义与流程

```mermaid
flowchart TD
  A["createWorkspaceSnapshot(repoRoot, changeSet)"] --> B{"dirtyCount === 0?"}
  B -->|是| Z["不造快照 ok:false"]
  B -->|否| C["git rev-parse HEAD"]
  C --> D["mkdtemp + GIT_INDEX_FILE"]
  D --> E["read-tree parent"]
  E --> F["add -A -- ."]
  F --> G["write-tree"]
  G --> H["commit-tree -p parent<br/>user.name=dsh-codewiki"]
  H --> I{"40 位 sha?"}
  I -->|是| J["diff --name-only 统计文件数<br/>返回 ok:true"]
  I -->|否| K["fail + error"]
  J --> L["finally 清理临时 index 目录"]
  K --> L
```

快照失败一律 `ok:false + error`：`runNativeJob` 退回「用 HEAD 记账」并记 note，绝不因为造不出快照让一次编译失败——快照改进的是对齐精度，不是编译成立的前提。`consumedCommit` 取 `snapshot.ok ? snapshot.sha : changeSet.headCommit`，并与 `baseCommit`（增量起点）分开命名，两者不可混用。质量门经 `consumedInputCommit` 收到快照 sha，据此放行正常的基线裁决；`report.baseline.consumedInput` 会把吞下的未提交路径写进任务 note。

## 8. 一次编译中的端到端时序

```mermaid
sequenceDiagram
  participant RN as runNativeJob
  participant MAN as manifest.js
  participant NAT as native-state.js
  participant MAP as mapping.js
  participant WS as workspace-snapshot.js
  participant ENG as runEngine + 质量门
  participant TECH as techdocs.js
  participant APPLY as applyNativeOutput

  RN->>MAN: doctor({probe, repoRoot, upstreamCommit})
  MAN-->>RN: {ok, status, current, diffs, advice}
  Note over RN,MAN: probe-failed / 非 upstreamCommit 单项 drift / unhealthy → 直接 failed 不跑引擎
  RN->>NAT: readState + isUpdateEligible
  NAT-->>RN: {eligible, reason, missing}
  RN->>MAP: findMissingModuleDocs + staleDocPages
  MAP-->>RN: missing / stale 页名
  RN->>NAT: hydrateDocsDir（UPDATE 且非续跑）
  RN->>WS: createWorkspaceSnapshot（工作区脏时）
  WS-->>RN: {ok, sha, parent, files}
  RN->>ENG: runEngine(generate|update, commitId=consumedCommit)
  ENG-->>RN: result + docsDir
  RN->>NAT: archiveDocsTree 原始树留档
  RN->>MAP: mapFsoftOutput / gateNativeOutput
  RN->>NAT: captureDocsDir + buildStatePayload（完整成功才推进）
  RN->>TECH: captureSite（开启 techdocs 且非 idle）
  TECH-->>RN: extraFiles
  RN->>APPLY: applyNativeOutput(extraFiles, deleteFiles, pruneRoots)
  APPLY-->>RN: {outcome, written, baseline, commit}
```

### 8.1 写盘目录与索引隔离

| 路径 | 归属 | 是否进 `cw index` | 说明 |
| --- | --- | --- | --- |
| `CodeWiki.md` | 入口页 | 是（入口） | `entryMode` 默认 `keep` 保护人工入口 |
| `.codewiki/modules/*.md` | 正式文章 | 是 | 经质量门渲染与链接重写 |
| `.codewiki/_index.md` | 索引 | 否 | `cw index` 生成 |
| `.codewiki/_meta.yaml` | 基线 | 否 | `last_compiled_commit` 权威 |
| `.codewiki/engine-lock.json` | 引擎锁 | 否（非 `.md`） | 与产物同事务写入 |
| `.codewiki/_native-state/` | 受管状态 | 否（`_` 前缀） | `docs/` 内保存原始文章与图、树、metadata |
| `.codewiki/_techdocs/` | TechDocs 站点 | 否（`_` 前缀） | mkdocs 站点的文本写集 |
| 仓库外临时 `docsDir` / `rawTreeRoot` / `techdocsDir` | 当轮工作区与留档 | 不适用 | 每轮 job 隔离、TTL 清理 |

## 9. 排障与常见故障判据

| 现象 | 判据来源 | 处置 |
| --- | --- | --- |
| `engine-missing` / `probe-failed` | `doctor.status === 'probe-failed'` 或 `probeError` | 检查 `nativeEnginePython`、`nativeEngineEntry` 与 FSoft 源码根，不降级到旧实现 |
| `engine-deps` 且 `status=unhealthy` | `pipCheckOk !== true` | 运行 `tools/fsoft-engine/setup-env.sh`，不自动绕过 `pip check` |
| `engine-deps` 且 `status=drift` | `diffs` 含 `version` / `pythonVersion` 等真实环境变化 | 确认后删除 `.codewiki/engine-lock.json` 重跑，锁随产物重写 |
| 仅 `upstreamCommit` 漂移 | `driftFields === ['upstreamCommit']` | 插件升级声明，放行并在本轮重写锁 |
| 每轮都退全量 | `isUpdateEligible.reason` / `inc.fallbackReason` | 检查 `_native-state/docs` 的 `module_tree.json`、`metadata.json`、按 `graphFileName` 命名的依赖图与引擎版本 |
| 中文仓库名每轮白退全量 | `graphFileName` | 确认使用 `\p{L}\p{N}` 口径对齐 Python `sanitize_repo_name` |
| `no_change` 却仍有未消化变化 | `forceFullReason` blocker | 状态漂移凭据触发下一轮强制全量，成功后自动清零 |
| 缺页修复反复全量 | `missingRepair` | 同一基线、同一批缺口只尝试一次全量修复，随后如实报 `partial` |
| 索引出现重复文章 | 状态目录首段 | 状态必须在 `_` 开头的目录（`_native-state` / `_techdocs`） |
| 无变化轮产生空提交 | `writeLock` / `stateFingerprint` | 锁与 `state.json` 均进写集比较实质内容，不单独写盘、不重写时间戳 |

## 10. 相关文档

- 上层：[引擎编排与质量控制](engine-orchestration-and-quality-control.md)、[文档生产工作流](documentation-production-workflow.md)
- 编排与进程：[引擎执行与桥接](engine-execution-and-bridges.md)、[引擎执行客户端](engine-execution-client.md)、[原生进程执行](native-process-execution.md)
- 输出校验与落地：[原生输出校验与质量](native-output-validation-and-quality.md)、[引擎结果契约与质量门](engine-result-contract-and-quality-gate.md)、[原生输出应用与清理](native-output-application-and-cleanup.md)、[页面校对与链接完整性](page-proofreading-and-link-integrity.md)
- 状态与变更追踪：[文档状态、变更追踪与任务持久化](documentation-state-change-tracking-and-job-persistence.md)、[更新记录与守卫](documentation-state-change-tracking-and-job-persistence-update-record-and-guard.md)、[任务持久化与日志](documentation-state-change-tracking-and-job-persistence-job-persistence-and-logs.md)
- 构建与配置：[构建、打包与配置](build-packaging-and-configuration.md)、[扩展入口与任务控制](extension-entry-point-and-job-controls.md)
