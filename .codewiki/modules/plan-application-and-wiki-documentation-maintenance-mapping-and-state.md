---
title: FSoft 产物映射、跨轮受管状态与站点回读
type: module
source_files:
  - lib/engine/mapping.js
  - lib/engine/native-state.js
  - lib/engine/techdocs.js
  - lib/engine/wiki-links.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Engine_Execution,_Native_Runtime,_and_Validation/Engine_JavaScript_Runtime_Planning_and_Quality_Pipeline/Plan_Application_and_Wiki_Documentation_Maintenance/Plan_Application_and_Wiki_Documentation_Maintenance_mapping_and_state.md
---
# FSoft 产物映射、跨轮受管状态与站点回读

本模块是 `dsh-codewiki` 原生引擎通道的**格式翻译与持久化底座**，覆盖四个文件：`lib/engine/mapping.js`、`lib/engine/native-state.js`、`lib/engine/techdocs.js`、`lib/engine/wiki-links.js`。

上游 FSoft 原生引擎（见 Python_Engine_Runtime）产出的是一棵写在临时 `docsDir` 里的原始 docs 树（`overview.md`、模块页、`module_tree.json`、`metadata.json`、`update_record.json`、`temp/dependency_graphs/`），而插件最终要交付的是仓库内 `.codewiki/` 下的文章与顶层 `CodeWiki.md` 入口。两者不是同一个模型，本模块承担三者职责：

1. **窄边界格式翻译**：`mapping.js` 把 FSoft 产物映射为 cw 写集描述，同时提供模块树完整性检查（缺页 / 陈页）能力；
2. **跨轮受管状态**：`native-state.js` 把引擎做组件级增量所依赖的状态持久化到 `.codewiki/_native-state/`，并在每轮之间完成水合、采集、凭据构造与未消费变化合并；
3. **附加产物回读与正文链接语法**：`techdocs.js` 把仓库外生成的 mkdocs 站点读成写集项；`wiki-links.js` 提供跨页链接的唯一扫描规则。

本模块不做写盘、不 `spawn`、不改技术正文；落地事务由 [Plan_Application_and_Wiki_Documentation_Maintenance_wiki_hygiene](plan-application-and-wiki-documentation-maintenance-wiki-hygiene.md) 中的 `apply-plan.js` 统一执行，质量裁决见 [Quality_Gate_Proofreading_and_Result_Contract](quality-gate-proofreading-and-result-contract.md)，整轮编排见 LLM_and_Native_Runtime_Bridges 与 [Engine_Client_Lifecycle_and_Workspace_Snapshot](engine-client-lifecycle-and-workspace-snapshot.md)。

## 1. 架构与组件关系

```mermaid
flowchart TB
  subgraph UP["上游：Python 原生引擎（临时 docsDir）"]
    E["entry.py / FSoft 引擎<br/>generate 或 update"]
    D["docs 树<br/>overview.md + 模块页<br/>module_tree.json + metadata.json<br/>update_record.json<br/>temp/dependency_graphs"]
    SITE["仓库外 mkdocs 站点<br/>mkdocs.yml + docs/"]
    E --> D
    E --> SITE
  end

  subgraph THIS["本模块：映射与状态层"]
    M["mapping.js<br/>mapFsoftOutput<br/>moduleDocRelPath<br/>findMissingModuleDocs<br/>staleDocPages"]
    N["native-state.js<br/>hydrateDocsDir / captureDocsDir<br/>isUpdateEligible / mergeUnconsumed<br/>buildStatePayload / archiveDocsTree"]
    T["techdocs.js<br/>captureSite"]
    W["wiki-links.js<br/>scanPageLinks / isExternalTarget"]
  end

  subgraph PIPE["消费方：裁决与落地链"]
    NR["native-run.js<br/>增量决议 / 状态采集 / 交接"]
    G["quality-gate.js<br/>gateNativeOutput"]
    A["apply-plan.js<br/>applyNativeOutput"]
  end

  subgraph REPO["仓库内受管产物"]
    WIKI["CodeWiki.md + .codewiki/modules/*.md"]
    NS[".codewiki/_native-state/<br/>state.json + docs/"]
    TD[".codewiki/_techdocs/"]
    IDX[".codewiki/_index.md + _meta.yaml"]
  end

  D --> M
  D --> N
  D --> W
  SITE --> T
  M --> G
  W --> G
  G --> NR
  NR --> N
  N --> A
  T --> A
  M -.->|缺页/陈页预检| NR
  A --> WIKI
  A --> NS
  A --> TD
  A --> IDX
  NS -.->|下一轮水合| N
```

### 1.1 文件职责一览

| 文件 | 核心导出 | 职责 | 写盘 / 副作用 |
| --- | --- | --- | --- |
| `lib/engine/mapping.js` | `mapFsoftOutput`、`moduleDocRelPath`、`findMissingModuleDocs`、`staleDocPages`、`moduleSlug`、布局与路径常量 | FSoft docs 树 → cw 写集描述；模块树缺页与陈页判定 | 纯函数，无 IO |
| `lib/engine/native-state.js` | `archiveDocsTree`、`graphFileName`、`isStateDocPath`、`stateDocFiles`、`readState`、`readStateText`、`isUpdateEligible`、`hydrateDocsDir`、`readCheckpointPages`、`captureDocsDir`、`buildStatePayload`、`stateFileItem`、`stateFingerprint`、`mergeUnconsumed` | 跨轮增量状态持久化、水合、采集与凭据 | 文件复制 / 读取 / 删除（受管状态与临时目录） |
| `lib/engine/techdocs.js` | `captureSite`、`TECHDOCS_DIR` | 仓库外 mkdocs 站点 → 写集项 | 只读 |
| `lib/engine/wiki-links.js` | `scanPageLinks`、`isExternalTarget` | 跨页 `.md` 链接的统一扫描语法 | 纯函数 |

### 1.2 与系统其它部分的关系

- **入口与调度**：`index.js` 直接导入 `native-state.js` 的 `mergeUnconsumed`、`readState`、`NATIVE_STATE_DIR`、`STATE_REQUIRED_DOCS`、`graphFileName`、`stateDocsDir`；调度与工具注册见 Extension_Entry_and_Lifecycle。
- **构建与打包**：`package.json`（version `0.22.1`，`"type": "module"`，`node >=24.9.0`）把整个 `lib` 目录纳入发布文件，打包 patch 见 `cordis.patch.yml`，详见 Build_Packaging_and_Configuration。
- **共享基础**：`mapping.js` 与 `native-state.js` 均依赖 `lib/git-paths.js` 的 `toPosix` 做路径归一；`mapping.js` 依赖 `lib/engine/contract.js` 的 `ENGINE_CONTRACT_VERSION` 给写集打版本戳。其它共享能力见 [Shared_Foundation,_Artifact_State,_and_Workspace_Services](shared-foundation-artifact-state-and-workspace-services.md)。
- **状态判定的消费者**：`native-run.js` 在增量决议段调用 `isUpdateEligible`、`mergeUnconsumed`、`hydrateDocsDir`、`readCheckpointPages`，在门之后调用 `captureDocsDir`、`buildStatePayload`、`stateFileItem`、`stateFingerprint`，并把结果作为 `extraFiles` / `pruneRoots` 交给 `apply-plan.js`。

## 2. 产物映射层：`lib/engine/mapping.js`

### 2.1 模型差异与映射表

FSoft 原生引擎的 docs 树与 cw 的 `.codewiki/` 模型不同，`mapFsoftOutput` 是整个迁移中**唯一一处格式翻译**：

| FSoft 产物 | cw 落地形态 | 说明 |
| --- | --- | --- |
| `overview.md` | `CodeWiki.md`（`WIKI_ENTRY`） | 入口页，不是「文章」；只允许一个 |
| 模块页 `{Name}.md` | `.codewiki/modules/<slug>.md`（`type=module`） | 正文一字不动，只搬路径与类型 |
| `module_tree.json` | 不落盘 | 仅作为 `source_files` 的证据来源 |
| `metadata.json` | `.codewiki/_meta.yaml` 的 `last_compiled_commit` / `layout` | 取 `generation_info.commit_id` / `layout` / `language` |
| `update_record.json` | `.codewiki/temp/update-record.json` | 原样搬运为 `updateRecord` 描述 |
| artifact 页 | `pageKind=artifact` 的模块页 | `node.artifact` 为真或名字匹配 `/^artifacts?$/i`，不冒充业务模块 |
| 父模块页 | `pageKind=parent`（有 children） | 仍然 `type=module` |

关键常量：`WIKI_ENTRY='CodeWiki.md'`、`WIKI_DIR='.codewiki'`、`WIKI_META_REL='.codewiki/_meta.yaml'`、`WIKI_UPDATE_RECORD_REL='.codewiki/temp/update-record.json'`、`WIKI_MODULES_REL='.codewiki/modules'`、`LAYOUT_HIERARCHICAL='hierarchical'`、`LAYOUT_FLAT='flat'`、`OVERVIEW_FILENAME='overview.md'`、`OVERVIEW_STEM='overview'`。

### 2.2 四条硬规则（迁移安全边界）

1. **不臆造 `source_files`**：只能来自真实组件→文件证据（`componentFiles` 或 `module_tree.components` 中 `::` 前的路径），拿不到就是空数组 + warning。0.14.0 的质量门靠 `source_files` 判定增量归属，编造它会让未消化的变化被静默基线化。
2. **不静默丢弃**：任何未映射的页都进 `unmapped`，带可机读 `reason`，由上层决定是否为 `partial`。
3. **不覆盖**：slug 冲突（`A_B` 与 `A-B` 都 → `a-b.md`）时**两页**都进 `unmapped`，先占用的那篇也从 `articles` 中移除，不允许后到的赢。
4. **不改技术内容**：只搬路径与类型，正文一字不动；FSoft 原始树另存（见 §3.3），链接规范化在引擎侧（`quality-gate.js`）完成。

### 2.3 `mapFsoftOutput` 决策流程

```mermaid
flowchart TD
  S["开始：pages / moduleTree / componentFiles<br/>metadata / updateRecord / overviewName / fileExists"] --> I["indexModuleTree(moduleTree)<br/>按 name 建索引，记录完整 modulePath"]
  I --> L["逐页遍历 pages（先 toPosix）"]
  L --> Q0{"page === overviewName?"}
  Q0 -- "是" --> Q1{"entry 已存在?"}
  Q1 -- "是" --> U1["unmapped：overview 页重复"]
  Q1 -- "否" --> E1["entry = {path: CodeWiki.md, source: page}"]
  Q0 -- "否" --> Q2{"以 .md 结尾?"}
  Q2 -- "否" --> U2["unmapped：非 markdown 页"]
  Q2 -- "是" --> Q3["stem = basename 去 .md<br/>node = tree.get(stem)"]
  Q3 --> Q4{"!node 且 tree 为空?"}
  Q4 -- "是" --> WHOLE["whole-repository 模式<br/>article: attribution=unattributed<br/>sourceFiles=[] + warning"]
  Q4 -- "否" --> Q5{"!node?"}
  Q5 -- "是" --> U3["unmapped：页名不在模块树中"]
  Q5 -- "否" --> ATTR["article: attribution=attributed<br/>pageKind = artifact / parent / leaf"]
  WHOLE --> SLUG["slug = moduleSlug(stem)<br/>wikiPath = .codewiki/modules/slug.md"]
  ATTR --> SLUG
  SLUG --> Q6{"slug 为空?"}
  Q6 -- "是" --> U4["unmapped：模块名无法规范化"]
  Q6 -- "否" --> Q7{"usedSlug 已占用?"}
  Q7 -- "是" --> U5["unmapped：两页都记冲突原因<br/>并移除先前已占用的 article"]
  Q7 -- "否" --> PUSH["写入 articles，登记 usedSlug"]
  E1 --> NXT["继续下一页"]
  U1 --> NXT
  U2 --> NXT
  U3 --> NXT
  U4 --> NXT
  U5 --> NXT
  PUSH --> NXT
  WHOLE -.->|不查 sourceFilesOf| PUSH
  ATTR -.->|sourceFilesOf 证据| PUSH
  NXT --> MISS["扫描 tree 中未产出页的模块 → warnings"]
  MISS --> REC["组装 updateRecord（若提供）"]
  REC --> OUT["返回 {contractVersion, entry, articles,<br/>unmapped, meta, updateRecord, warnings}"]
```

#### 证据与死路径防护

`sourceFilesOf(components, componentFiles, fileExists)` 的取值优先级：

1. `componentFiles[cid]` 存在 → 直接用调用方给出的仓库相对路径（显式证据，不受 `fileExists` 限制；指错由 `validateOutput` 的 `source-missing` 如实报出）；
2. 否则若 `cid` 含 `::` → 取 `::` 前的路径，并**在提供 `fileExists` 时**过滤掉已删除文件。`module_tree.json` 是引擎增量合并的产物，删掉的文件不会从旧树消失，组件 id 可能长期指向死路径；照收会让 `source_files` 每轮触发 `source-missing`、终态恒 `partial`、基线永不推进；
3. 既无映射又无 `::` → 不是文件级组件，跳过（不猜）。

结果统一经 `normalizeSourceFiles` 做 `toPosix`、去 `./`、去重。

#### whole-repository 模式

`documentation_generator.py` 在 whole-repository 模式下让 `module_tree.json` 保持 `{}`，但 agent 仍会写自己的页。此时「页名不在模块树里」**不等于孤儿页**：`mapFsoftOutput` 仍把页放进写集，但标记 `attribution='unattributed'`、`sourceFiles=[]` 并附 warning「模块树为空，无法确定该页的归属与 source_files（未臆造，按空处理）」。硬给 `source_files` 会伪造增量 ownership，丢掉页则会让 wiki 少一篇。

### 2.4 模块树完整性与布局口径

- `indexModuleTree(moduleTree)` 递归记录每个模块的**完整层级** `modulePath = [...parentChain, name]`（含自己），以及 `path`、`components`、`hasChildren`、`artifact`、`parent`。只记名字会让「模块从上层搬到更深一层」看起来像「页已存在」，从而漏报真实缺页。
- `moduleDocRelPath(modulePath, layout)` 与上游 `doc_layout.module_doc_relpath()` 同口径：`hierarchical`（默认，含 `layout` 非 `flat` 的一切值）返回 `<父路径...>/<模块名>.md`；`flat` 返回 `<模块名>.md`；空 `modulePath` 返回 `overview.md`。
- `findMissingModuleDocs({pages, moduleTree, overviewName})` 检查树中每个模块是否都有页：`hasPageForModule` 先看层级主路径、再看根部 `<name>.md`，**不接受其它目录下的同名页**（那是模块搬家后的旧页，算缺页才是修复性全量要处理的事）。`overview` 在 `overviewName` 存在时豁免。
- `staleDocPages({pages, moduleTree, overviewName})` 找出产物目录中不属于当前模块树的 `.md` 页；树为空时返回 `[]`（整仓模式没有权威模块名，不能凭名字删页）。修复性全量前先清掉这些陈页，否则它们会被映射成 `unmapped-page` 让质量门每轮判 `partial`。该函数只作用于仓库外的临时 `docsDir`，已提交 wiki 页由落地器按写集处理。

`mapFsoftOutput` 自身在返回前也会对「树里有、但引擎未产出页」的模块追加全局 `warnings`（按 `expected = ${name}.md` 与 basename 双重比对），并统一 `updateRecord` 的 `pages_written` / `pages_removed` 路径。

## 3. 跨轮受管状态：`lib/engine/native-state.js`

### 3.1 为什么需要持久化

FSoft 的组件级增量（rung 3）不是「全量重跑后挑几篇改」，它硬依赖上一轮留下的四类输入：

1. `module_tree.json` —— `_update_options()` 里 `exists()` 为假就直接返回 `None`，增量退化为全量；
2. `temp/dependency_graphs/<repo>_dependency_graph.json` —— `snapshot_old_graph()` 复制成 `*.prev.json` 再交给 updater 做图 diff；
3. `metadata.json` —— `generation_info.commit_id` 是 updater 的 `old_commit`，也是质量门的 `artifactCommit`；
4. 上一轮的文章 —— updater 是**原地 patch**，页不在就走 `missing_page` 重建。

引擎的 `docsDir` 是每轮一个新 job id 的临时目录，轮与轮之间不留任何东西。若不做持久化，第二轮必然 `_update_options() → None`，表现为「每轮都在全量、又慢又贵，却一路绿到底」。

### 3.2 状态目录、常量与索引隔离

```mermaid
flowchart LR
  subgraph CW["cw index 的 WalkDir 扫描"]
    SCAN[".codewiki/ 递归收录 .md<br/>只跳过首段以 _ 开头的路径"]
  end
  subgraph KEEP["首段以 _ 开头：跳过索引"]
    NS[".codewiki/_native-state/<br/>state.json + docs/"]
    TD[".codewiki/_techdocs/<br/>mkdocs.yml + docs/"]
  end
  subgraph IDX["会被索引收录"]
    MOD[".codewiki/modules/*.md"]
    ENT["CodeWiki.md"]
    TMP[".codewiki/temp/update-record.json"]
  end
  SCAN --> KEEP
  SCAN --> IDX
  KEEP -.->|不作为第二份文章| NS
  KEEP -.->|不作为第二份文章| TD
```

- `NATIVE_STATE_VERSION = 1`、`NATIVE_STATE_DIR = '.codewiki/_native-state'`、`NATIVE_STATE_FILE = 'state.json'`。
- 状态目录**必须以 `_` 开头**：`cw index`（`vendor/codewiki/src/main.rs:236-256`）递归整个 `.codewiki/`，仅跳过仓库相对路径以 `_` 开头的项。若放在 `.codewiki/temp/native-state/`，持久化的原始文章会被索引成第二份副本；落地器的 `findArticlesMissingFromIndex` 也带 `seg.startsWith('_')` 过滤。
- `STATE_REQUIRED_DOCS = ['module_tree.json', 'metadata.json']`：引擎增量硬依赖。
- `STATE_TEMP_FILES = ['temp/reference_index.json', 'temp/artifact_index.json']`、`STATE_TEMP_DIRS = ['temp/dependency_graphs']`：需要跨轮保留的 `temp/` 白名单，其余中间件每轮重算，不入库以免提交膨胀与过期输入污染。
- `stateDocFiles(stateDir = NATIVE_STATE_DIR)` 返回供审计与「哪些路径属于受管状态」判定的 `{rel, docRel}[]`（两份必需文档 + `temp/dependency_graphs` 目录）。
- `stateDocsDir(stateDir)` 返回 `<stateDir>/docs`，即 docs 副本根。
- `graphFileName(repoRoot)` 对齐 Python `graph_store.sanitize_repo_name`：取 `path.basename` 后用 `/[^\p{L}\p{N}]/gu` 替换为 `_` 并加 `_dependency_graph.json`。必须使用 Unicode 字母数字类，否则中文仓库名（如 `中文_空格_fixture`）的图会被误判缺失、每轮白退全量。
- `isStateDocPath(rel)` 决定一份 docs 文件是否进受管状态：排除 `dsh_leaf_checkpoint.json*` 与 `*.prev.json`（每轮从主图重新生成）；收录所有 `.md`、顶层 `.json`、`temp/` 白名单与其它子目录文件。

### 3.3 三条不变量与状态生命周期

1. **只有「完整成功」才推进基线**：`consume` 仅在引擎 `done` + 质量门 `canAdvanceBaseline` + 非漂移 + 非 idle 轮发生；`partial` / `failed` / `cancelled` 一律不改写 `_native-state`，否则未消化变化会被当成已消化。
2. **状态不完整 → 显式 full 并留凭据**：缺图 / 缺 `module_tree.json` / 版本不符 / 基线不可达时通过 `isUpdateEligible` 给出 `fallbackReason`，或由 `forceFullReason` 强制全量；绝不假装 clean。
3. **水合是复制而不是移动**：源状态目录受 git 管理，目标 `docsDir` 在临时目录；任何一侧写坏都不影响另一侧。状态文件与文章走同一份 pre-image、同一次回滚、同一个自动提交（`apply-plan.js` 的 `extraFiles`）。

```mermaid
flowchart TD
  subgraph PREV["上一轮（已提交基线）"]
    P1[".codewiki/_native-state/state.json"]
    P2["docs/module_tree.json + metadata.json<br/>docs/*.md + temp/dependency_graphs/*.json"]
    P1 --> P2
  end

  subgraph NOW["本轮：native-run.js 编排"]
    R1["readState + isUpdateEligible<br/>判定能否走 update"]
    R2["hydrateDocsDir（复制）<br/>水合进临时 docsDir"]
    R3["readCheckpointPages<br/>resume 时保留已完成叶子页"]
    R4["引擎 generate / update<br/>产出新 docs 树"]
    R5["archiveDocsTree<br/>原始树留档到仓库外"]
    R6["captureDocsDir<br/>采集白名单为写集项"]
    R7["buildStatePayload + stateFileItem<br/>构造 state.json（指纹去重）"]
    R8["mergeUnconsumed<br/>合并未提交变化旧账"]
    R1 --> R2 --> R3 --> R4 --> R5 --> R6 --> R7
    R8 --> R1
  end

  subgraph APPLY["apply-plan.js 同事务落地"]
    A1["extraFiles：状态 + 站点 + 引擎锁"]
    A2["写盘 → cw index → cw meta update → 自动提交"]
    A3["失败：restorePre 回滚（含状态）"]
    A1 --> A2
    A2 -- "失败" --> A3
  end

  subgraph NEXT["下一轮"]
    N1["从仓库状态再次水合"]
  end

  P2 -->|"复制"| R2
  R7 --> A1
  R6 --> A1
  A2 -->|"仅完整成功才推进"| P1
  A2 -->|"仅完整成功才推进"| P2
  P2 -->|"下一轮起点"| N1
```

### 3.4 关键函数语义

#### `archiveDocsTree({docsDir, destDir})`

把引擎产出的**整棵原始 docs 树**完整复制到仓库外留档（事实来源）。设计文档 L20 要求保留 FSoft 输出原始树，因为后续 gate / 状态采集 / 落地器都在同一棵 `docsDir` 上就地消费与改写；留档目录绝不能放进 `.codewiki/`（会被 `cw index` 收成第二份文章）。

- 用 `nested(a, b)` 双向检查源与目标互不嵌套（跨盘时 `path.relative` 返回绝对路径，用 `isAbsolute` 排除），避免无限复制或读到上一轮旧副本；
- 逐文件 `mkdirSync` + `copyFileSync`，统计 `files` / `bytes`，单文件失败收集进 `error`；
- 留档是**证据**不是产物：失败返回 `{ok:false, error}`，由调用方记 note，绝不让一次编译失败。

#### `readState` / `readStateText` / `isUpdateEligible`

`readState(stateDir, repoRoot)` 是反序列化边界，绝不信任磁盘残留、旧版本或手改 JSON，返回 `{ok, code, state, reason}`，`code` 为 `absent` / `unreadable` / `corrupt` / `version` / `ok`。`readStateText` 返回原始文本供「内容未变就不重写」比较。

`isUpdateEligible({stateDir, repoRoot, baseCommit, engineVersion, headCommit})` 逐个检查：

1. `STATE_REQUIRED_DOCS` + `temp/dependency_graphs/${graphFileName(root)}` 是否存在 → 缺任一即 `eligible:false`，`missing` 列出，理由进 `fallbackReason`；
2. `state.forceFullReason` 非空 → 上一轮已发现受管状态漂移，显式强制全量；
3. `engineVersion` 与 `state.engineVersion` 不同 → 旧图/旧树不可比，退全量；
4. `state.consumedRange.baseCommit` 与本轮 cw 基线不同 → **仍 `eligible:true`**，但附带理由「以 cw 基线为准，未消费变化仍会并入」（cw 基线可能被别的任务前移，这是可观测信息而非错误）。

#### `hydrateDocsDir` 与 `readCheckpointPages`

`hydrateDocsDir({stateDir, repoRoot, docsDir, overwrite=true, keepPages=null, removedPages=null})` 把 `<repoRoot>/<stateDir>/docs` 复制到 `docsDir`，返回 `{hydrated, retained, skipped}`：

- `keepSet` 非空表示**续跑**：`removedSet` 中的 `.md` 先删掉，`overwrite=false` 时保留已完成的叶子页并覆盖非 `.md` 基线文件；循环末尾还会删除 `docsDir` 中既不在 `keepSet` 也不在基线 `.md` 集合里的残页；
- `keepSet` 为空且 `overwrite=false` 时，对已存在的 `.json` 做合法性检查，坏 JSON 用基线覆盖。

`readCheckpointPages(docsDir, stateDocsAbs = null)` 读 `dsh_leaf_checkpoint.json`（`version === 4`），从 `completed[*].delta.pages_written` / `pages_removed` 的 stem 映射到相对路径，返回 `{keepPages, removedPages}`（写过的优先，从 `removed` 中剔除）。缺文件、JSON 语法损坏或版本不符返回空集合；非 `SyntaxError` 的 IO 异常上抛。

#### `captureDocsDir` 与 `buildStatePayload` 家族

`captureDocsDir({docsDir, stateDir})` 按 `isStateDocPath` 过滤后以 utf8 读取，包含 U+FFFD（非 utf8 文本）的文件跳过，产出 `{files: [{rel: '<stateDir>/docs/<docRel>', content}], captured, missing}`。对 `STATE_REQUIRED_DOCS` 与 `temp/dependency_graphs/` 的缺失会单独记入 `missing`，因为下一轮将无法增量。

`buildStatePayload` 组装 `state.json`：记录 `stateVersion`、`repoRoot`、`consumedRange`（`baseCommit` / `headCommit`，权威副本是 `.codewiki/_meta.yaml`）、`pendingChanges`（四路变化裁剪后，含 `committed` / `staged` / `unstaged` / `untracked` / `deleted` / `renamed` / `reason` 及上限）、`unconsumed`、`engineVersion`、`scope` / `effectiveScope`、`updateOutcome`、`fallbackReason`、`forceFullReason`、`missingRepair`、`notes`、`updatedAt`。

关键设计：`state.json` **不记录本轮结局**，只记录「本轮开始时已消费范围」与「本轮看见的变化」，因为它要在 apply 之前随文章落盘（同一份 pre-image）。本轮失败 → `_meta.yaml` 基线未前移 → 下一轮变化集仍从旧基线算起；本轮成功 → 基线前移 → `pendingChanges` 仅留作审计。`forceFullReason` 不继承上一轮，全量成功时不传即自动归零；`missingRepair` 则 `undefined` 沿用、`null` 清除，用于避免同一批缺页反复触发全量修复。

`stateFileItem(payload, stateDir)` 返回带缩进与尾换行的 `{rel, content}`。`stateFingerprint(text)` 去掉 `updatedAt` 与 `notes` 后取稳定指纹，避免无变化的轮次因时间戳变动产生无意义提交。

### 3.5 `mergeUnconsumed`：跨轮未消费变化合并

```mermaid
flowchart TD
  CS["changeSet：四路变化 + sourceChanges"] --> P["pendingNow<br/>staged ∪ unstaged ∪ untracked"]
  CS --> C["committedNow<br/>committed 的 path 与 from"]
  CS --> SN["seenNow<br/>committedNow ∪ pendingNow<br/>∪ deleted ∪ renamed"]
  PREV["prevUnconsumed（上一轮 state.json）"] --> LOOP{"逐条判定"}
  C --> LOOP
  SN --> LOOP
  LOOP -- "在 committedNow 中" --> CON["consumedNow：消费成立"]
  LOOP -- "仅在 seenNow 中" --> STILL["stillUnconsumed：继续携带"]
  LOOP -- "git 看不见" --> DROP["dropped：死条目丢弃"]
  STILL --> U["unconsumed = 去重排序<br/>(stillUnconsumed ∪ pendingNow)"]
  P --> U
  U --> EFF["effectiveChanges = 去重排序<br/>(sourceChanges ∪ unconsumed)"]
  CON --> OUT["返回 {unconsumed, consumedNow,<br/>dropped, effectiveChanges, carried}"]
  DROP --> OUT
  EFF --> OUT
```

**要解决的问题**：FSoft 读工作区实际文件建新图，未提交改动确实写进文章；但 cw 基线推进的是 `HEAD`。下一轮 change-set 从新 `HEAD` 算起，那些未提交改动就再也算不进变化集，文章与源码脱节而系统一路绿。`unconsumed` 把「已读进产物、但还没进任何 commit」的路径每轮并入变化集，直到出现在 `git diff base..HEAD` 的 `committed` 中才移出。

**死条目清理**：`seenNow` 包含四路全部路径；上一轮携带但本轮 git 完全看不见的路径进 `dropped`（例如文件已删且从未提交，或被 `.gitignore` 忽略）。后者是有意丢弃：用户已声明「不是仓库内容」，它们永远进不了 `committed`，继续携带会让 `idleRound` 永不成立、永久白跑整轮。

## 4. TechDocs 站点回读：`lib/engine/techdocs.js`

上游 PR #155（`a1b9f4a`，`codewiki/cli/techdocs_generator.py:406`）用 `Path.write_text` 直接写盘生成 mkdocs 站点，不经过落地器。若让它写进 `.codewiki/`，就开出第二条写盘通道：partial/failed 轮会留下半成品站点，且与文章不在同一份 pre-image 里、回滚收不走。

因此 `native-run.js` 把 `techdocsDir` 指到仓库外临时目录，再由 `captureSite({siteDir, destDir = TECHDOCS_DIR})` 读成写集项，作为 `apply-plan.js` 的 `extraFiles` 与文章共用一次回滚、一个提交。落点 `TECHDOCS_DIR = '.codewiki/_techdocs'` 的首段以 `_` 开头，站点 `.md` 不进 `cw index`，也不会触发 `findArticlesMissingFromIndex`。

`captureSite` 用 `walkFiles` 递归收集并排序，逐文件以 utf8 读取；含 U+FFFD 的文件（图片、字体、压缩资源等二进制）跳过并记入 `skipped`，因为落地器的 `extraFiles` 要求 `content` 是字符串。返回 `{files, captured, skipped}`；站点目录不存在时 `skipped` 为 `['（站点目录不存在）']`。

> **注意**：站点是引擎原始产物（`docsDir`，与 `_native-state/docs` 同源）的可浏览版本，不是 `.codewiki/modules/` 里经过质量门与 wiki slug 链接改写的加工页；两者各有用途，不要求逐字相同。

## 5. 跨页链接扫描规则：`lib/engine/wiki-links.js`

同一件事（「正文里有哪些 `.md` 链接」）过去在三处各写一个正则并发生分叉：`lib/article-contract.js` 只捕获目标、`lib/proofread.js` 捕获目标、`lib/engine/quality-gate.js` 还需捕获链接文字与锚点以便原位替换。分叉导致 `[^)\s]+?\.md` 与 `[^)\s]+\.md` 谁对谁错无法判定：贪婪版会把 `x.md.y.md` 整段当目标，惰性版取第一个 `.md`，于是「门判死链、改写器却认不出这条链接」。

`wiki-links.js` 统一为一份扫描规则：

```javascript
const LINK_RE = /\[([^\]\n]*)\]\(([^)\s]+?\.md)(#[^)\s]*)?\)/g
```

- `scanPageLinks(text)` 返回 `{index, whole, label, target, anchor}[]`。目标是**第一个**以 `.md` 结尾的惰性片段，锚点 `#...` 单独捕获；`index` / `whole` 用于在原文中原位替换（`stripCode` 保证长度不变时偏移一致）。本函数只管语法、不管语境，需忽略代码块与行内代码时由调用方先剥。
- `isExternalTarget(target)` 用 `/^[a-z][a-z0-9+.-]*:/i` 判定 `https:`、`mailto:` 等外部协议；这类链接不参与页面内解析，是否跳过由调用方按用途决定。

## 6. 端到端数据流与组件交互

```mermaid
sequenceDiagram
  participant NR as native-run.js
  participant NS as native-state.js
  participant ENG as Python 引擎
  participant MAP as mapping.js
  participant GATE as quality-gate.js
  participant WL as wiki-links.js
  participant TD as techdocs.js
  participant AP as apply-plan.js

  NR->>NS: readState + isUpdateEligible
  NS-->>NR: eligible / fallbackReason
  NR->>NS: mergeUnconsumed(changeSet, prevUnconsumed)
  NS-->>NR: effectiveChanges / unconsumed
  opt 组件级增量
    NR->>MAP: findMissingModuleDocs + staleDocPages
    MAP-->>NR: missing / stale（决定是否转全量修复）
    NR->>NS: hydrateDocsDir（复制受管状态到 docsDir）
    opt resume
      NR->>NS: readCheckpointPages
    end
  end
  NR->>ENG: runEngine(action = update / generate)
  ENG-->>NR: docsDir + update_record + 站点目录
  NR->>NS: archiveDocsTree（原始树留档，仓库外）
  NR->>GATE: gateNativeOutput(docsDir)
  GATE->>MAP: mapFsoftOutput / validateOutput
  MAP-->>GATE: entry / articles / unmapped / meta
  GATE->>WL: scanPageLinks + isExternalTarget
  WL-->>GATE: 链接清单（用于重写与死链判定）
  GATE-->>NR: report（outcome / rendered / canAdvanceBaseline）
  NR->>NS: captureDocsDir + buildStatePayload + stateFileItem
  NS-->>NR: extraFiles（受管状态写集）
  opt 导出 TechDocs
    NR->>TD: captureSite(siteDir, TECHDOCS_DIR)
    TD-->>NR: 站点写集项
  end
  NR->>AP: applyNativeOutput(report, extraFiles, deleteFiles, pruneRoots)
  AP-->>NR: applied / baselineAdvanced / commit
  Note over NR,AP: 完整成功才提交并推进基线；失败时 pre-image 恢复文章与状态
```

### 6.1 各环节的不变量汇总

| 环节 | 不变量 | 违反后果（已观察到的故障） |
| --- | --- | --- |
| `mapFsoftOutput` | 不臆造 `source_files` | 未消化变化被静默基线化；死路径导致每轮 `source-missing`、终态恒 `partial` |
| `mapFsoftOutput` | slug 冲突两页都进 `unmapped` | 后到覆盖先到，丢内容且无法回溯 |
| `findMissingModuleDocs` | 不接受异目录同名页 | 模块搬家后把旧页算作已有页，漏掉真实缺页 |
| `staleDocPages` | 树为空时返回 `[]` | 凭名字删页会清空整仓模式全部正文 |
| `native-state.js` | 状态目录首段 `_` | 被 `cw index` 收成第二份文章，索引出现重复链接 |
| `graphFileName` | Unicode `\p{L}\p{N}` 对齐 Python `isalnum()` | 中文仓库名图被误判缺失，每轮白退全量 |
| `isStateDocPath` | 排除 `*.prev.json` 与断点文件 | 每轮多背一份全量图，提交膨胀 |
| `hydrateDocsDir` | 复制而非移动 | 本轮失败直接毁掉下一轮输入 |
| `captureDocsDir` / `captureSite` | 跳过含 U+FFFD 的非 utf8 内容 | 二进制被 utf8 解码写成坏文件 |
| `mergeUnconsumed` | 只有 `committed` 才算消费成立 | 未提交改动写进文章后从变化集消失；死条目永久白跑 |
| `stateFingerprint` | 指纹忽略 `updatedAt` / `notes` | 无变化轮产生无意义提交 |
| `wiki-links.js` | 目标为第一个 `.md` 的惰性匹配 | 门判死链与改写器结论不一致 |

## 7. 页面索引

- 上级模块：[Plan_Application_and_Wiki_Documentation_Maintenance](plan-application-and-wiki-documentation-maintenance.md)、Engine_JavaScript_Runtime_Planning_and_Quality_Pipeline、Documentation_Engine_Execution,_Native_Runtime,_and_Validation
- 同级模块：[Plan_Application_and_Wiki_Documentation_Maintenance_wiki_hygiene](plan-application-and-wiki-documentation-maintenance-wiki-hygiene.md)（`apply-plan.js` 落地器、孤儿页与残留页清理）
- 裁决与契约：[Quality_Gate_Proofreading_and_Result_Contract](quality-gate-proofreading-and-result-contract.md)
- 引擎编排与快照：[Engine_Client_Lifecycle_and_Workspace_Snapshot](engine-client-lifecycle-and-workspace-snapshot.md)、LLM_and_Native_Runtime_Bridges
- Python 引擎侧：Python_Engine_Runtime
- 共享路径与文章契约：[Shared_Foundation,_Artifact_State,_and_Workspace_Services](shared-foundation-artifact-state-and-workspace-services.md)
- 打包配置：Build_Packaging_and_Configuration