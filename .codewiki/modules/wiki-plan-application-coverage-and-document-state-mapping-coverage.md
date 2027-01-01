---
title: 产物映射与模块覆盖
type: module
source_files:
  - lib/engine/mapping.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Generation_and_Quality_Pipeline/engine_javascript_orchestration_and_quality/Wiki_Plan_Application,_Coverage,_and_Document_State/Wiki_Plan_Application,_Coverage,_and_Document_State_mapping_coverage.md
---
# 产物映射与模块覆盖

## 简介与目的

本模块是 [Wiki_Plan_Application,_Coverage,_and_Document_State](wiki-plan-application-coverage-and-document-state.md) 的子模块，核心文件为 `lib\engine\mapping.js`，承担 **阶段 0 的「格式翻译」边界**：把上游 FSoft 原生 Python 引擎产出的一棵 `docs` 树翻译成 `dsh-codewiki` 仓库内 `.codewiki/` 的写集描述与顶层 `CodeWiki.md` 入口。

这是整个迁移里唯一一处格式翻译，源码注释明确要求「边界必须窄得能被完整读一遍」：两边不是同一个模型——

| FSoft 原生产物 | cw 侧目标 | 处理口径 |
| --- | --- | --- |
| `overview.md` | `CodeWiki.md`（入口页，不是「文章」） | 只允许一个，重复的入口页进 `unmapped` |
| 模块页 `{Name}.md` | `.codewiki/modules/<slug>.md`（`type=module`） | 按 `moduleSlug` 生成 kebab-case 文件名 |
| `module_tree.json` | **不落盘**，仅作 `source_files` 的证据来源 | `.codewiki/` 无此文章类型，但证据必须用于归属 |
| `metadata.json` | `.codewiki/_meta.yaml` 的 `last_compiled_commit` / `layout` / `language` | 取自 `generation_info` |
| `update_record.json` | `.codewiki/temp/update-record.json` | 原样搬运，仅做路径 POSIX 归一 |
| FSoft artifact 页 | `pageKind=artifact` 的模块页 | 明确标记，不冒充业务模块 |
| FSoft 父模块页 | `pageKind=parent`（有 `children`），仍 `type=module` | 与叶子页区分但不改类型 |

除映射函数 `mapFsoftOutput` 之外，本模块还导出覆盖检查函数 `findMissingModuleDocs`、`staleDocPages`，以及被下游共享的布局常量与命名工具 `moduleSlug`、`moduleDocRelPath`、`WIKI_ENTRY`、`WIKI_DIR`、`WIKI_META_REL`、`WIKI_UPDATE_RECORD_REL`、`WIKI_MODULES_REL`、`LAYOUT_HIERARCHICAL`、`LAYOUT_FLAT`、`OVERVIEW_FILENAME`、`OVERVIEW_STEM`。

版本与发布信息见仓库根 `package.json`（`@ikliml666/dsh-codewiki` 0.22.1，`node >=24.9.0`，`dsh >=0.2.0-rc.0 <0.5.0-0`）；原生引擎与配置入口见 `cordis.patch.yml`。

## 在整体流水线中的位置

```mermaid
flowchart LR
  PY["FSoft Python 引擎<br/>docs 树 + module_tree.json<br/>metadata.json / update_record.json"]
  MAP["阶段 0 映射<br/>lib/engine/mapping.js<br/>mapFsoftOutput / findMissingModuleDocs"]
  OUT["output.js<br/>buildWritePlan / validateOutput"]
  GATE["质量门<br/>gateNativeOutput"]
  APPLY["阶段 3 落地器<br/>applyNativeOutput"]
  WIKI[".codewiki/ 与 CodeWiki.md"]
  PY -->|"pages / moduleTree / componentFiles / metadata"| MAP
  MAP -->|"写集描述 entry / articles / unmapped / meta / updateRecord"| OUT
  OUT -->|"mapped + problems"| GATE
  GATE -->|"report: rendered / entry / writable"| APPLY
  MAP -->|"WIKI_DIR / WIKI_MODULES_REL / moduleSlug"| APPLY
  APPLY --> WIKI
```

上游 Python 侧对 `module_tree.json`、`metadata.json`、`update_record.json` 与阶段进度的产出见 [Workspace_Source_Analysis_and_Search_Foundation](workspace-source-analysis-and-search-foundation.md) 与 [engine_python_analysis_runtime](engine-python-analysis-runtime.md)；产物采集与 `validateOutput` 由 [Engine_Execution_Orchestration](engine-execution-orchestration.md) 侧承载；质量门消费映射结果的方式见 [Contract_Validation,_Quality_Gate,_and_Proofreading](contract-validation-quality-gate-and-proofreading.md)；落地写集与事务见 Wiki_Plan_Application,_Coverage,_and_Document_State_apply_transaction；仓库存量页清理见 [Wiki_Plan_Application,_Coverage,_and_Document_State_legacy_cleanup](wiki-plan-application-coverage-and-document-state-legacy-cleanup.md)；跨轮受管状态见 [Wiki_Plan_Application,_Coverage,_and_Document_State_native_state](wiki-plan-application-coverage-and-document-state-native-state.md)。

## 架构与依赖关系

```mermaid
flowchart TB
  subgraph MAPMOD["lib/engine/mapping.js"]
    direction TB
    CONST["共享常量<br/>WIKI_ENTRY / WIKI_DIR / WIKI_META_REL<br/>WIKI_UPDATE_RECORD_REL / WIKI_MODULES_REL<br/>LAYOUT_HIERARCHICAL / LAYOUT_FLAT"]
    SLUG["moduleSlug<br/>非字母数字折叠为 '-' 并小写"]
    IDX["indexModuleTree<br/>遍历 module_tree.json<br/>记录 modulePath / path / components<br/>hasChildren / artifact / parent"]
    SF["sourceFilesOf + normalizeSourceFiles<br/>只认 componentFiles / :: 前缀证据<br/>可选 fileExists 过滤死路径"]
    USP["uniqueSlugPath<br/>slug 冲突分配 -2 / -3 后缀"]
    MFO["mapFsoftOutput<br/>纯函数：不读写文件、不 spawn"]
    LAY["moduleDocRelPath + normalizeLayout<br/>与上游 doc_layout.module_doc_relpath 同口径"]
    HPM["hasPageForModule + findMissingModuleDocs<br/>模块树 → 页面覆盖检查"]
    SDP["staleDocPages<br/>docs 目录中不属于当前树的旧页"]
  end

  CONTRACT["contract.js<br/>ENGINE_CONTRACT_VERSION"]
  GITPATHS["lib/git-paths.js<br/>toPosix"]
  OUT["output.js<br/>buildWritePlan / validateOutput"]
  GATE["quality-gate.js<br/>gateNativeOutput"]
  APPLY["apply-plan.js<br/>findStaleModulePages / isArticleProductPath"]
  NS["native-state.js<br/>stateDocFiles / 受管状态"]

  CONTRACT -->|"contractVersion"| MFO
  GITPATHS -->|"路径 POSIX 归一"| MFO
  GITPATHS -->|"路径 POSIX 归一"| IDX
  GITPATHS -->|"路径 POSIX 归一"| SDP
  CONST --> SLUG
  CONST --> USP
  CONST --> MFO
  CONST --> APPLY
  CONST --> NS
  SLUG --> USP
  IDX --> MFO
  IDX --> HPM
  IDX --> SDP
  SF --> MFO
  USP --> MFO
  LAY --> HPM
  LAY --> SDP
  MFO --> OUT
  OUT --> GATE
  MFO -->|"articles.sourceFiles / attribution / pageKind"| GATE
  HPM -->|"缺页反馈 → 修复性全量决议"| APPLY
  SDP -->|"旧页清理集合"| APPLY
```

依赖边界非常窄：`lib\engine\mapping.js` 只 import `./contract.js` 的 `ENGINE_CONTRACT_VERSION` 与 `../git-paths.js` 的 `toPosix`（把 `\` 替换为 `/`）。`mapFsoftOutput` 是**纯函数**：不读写文件、不 spawn 进程，所有外部事实（页面列表、模块树、组件证据、元数据、文件是否存在）都由入参注入，便于测试与重放。

## 共享常量与命名口径

| 常量 | 值 | 说明 |
| --- | --- | --- |
| `WIKI_ENTRY` | `'CodeWiki.md'` | 仓库根入口页，非文章类型 |
| `WIKI_DIR` | `'.codewiki'` | cw 文章与受管状态根目录 |
| `WIKI_META_REL` | `'.codewiki/_meta.yaml'` | 引擎基线元数据 |
| `WIKI_UPDATE_RECORD_REL` | `'.codewiki/temp/update-record.json'` | 增量更新记录搬运目标 |
| `WIKI_MODULES_REL` | `'.codewiki/modules'` | 模块文章落地目录（flat） |
| `LAYOUT_HIERARCHICAL` | `'hierarchical'` | 上游 `DEFAULT_LAYOUT`，页落在 `<父路径...>/<模块名>.md` |
| `LAYOUT_FLAT` | `'flat'` | 页都落在 `docs` 根部 `<模块名>.md` |
| `OVERVIEW_FILENAME` | `'overview.md'` | 入口页默认文件名 |
| `OVERVIEW_STEM` | `'overview'` | 入口页去掉扩展名后的名字 |

布局词汇表与上游 `config.py` 对齐（0.17.12 起）：`metadata.layout` 缺省时按上游默认值 `hierarchical` 处理，`normalizeLayout` 仅对精确等于 `"flat"` 的值返回 `LAYOUT_FLAT`，其余一律 `LAYOUT_HIERARCHICAL`。

`moduleSlug(name)` 将模块名转为 cw 惯用的 kebab-case 文件名：`String(name ?? '').trim().replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase()`，即 ASCII 字母数字保留，其它字符折叠成 `-`，去掉首尾 `-` 并小写（与 `core-application.md`、`git-and-ops-artifacts.md` 等现有文章命名一致）。返回空串时对应页进 `unmapped`，理由为「模块名无法规范化为文件名」。

`moduleDocRelPath(modulePath, layout = LAYOUT_HIERARCHICAL)` 与上游 `doc_layout.module_doc_relpath()` 同一口径：空 `modulePath` 返回 `overview.md`；`flat` 返回 `<最后一段>.md`；`hierarchical` 返回 `[...modulePath.slice(0, -1), `${最后一段}.md`].join('/')`。注意 `modulePath` 是**完整层级（含自身）**，而不是父路径链——这一点是覆盖检查的关键（见下文「模块搬家」事故）。

## 核心功能一：`mapFsoftOutput` 格式翻译

### 入参

```javascript
mapFsoftOutput({
  pages = [],          // 引擎产出的页相对路径列表（POSIX，相对 docs 根）
  moduleTree = {},     // FSoft module_tree.json 内容
  componentFiles = {}, // {组件id: 仓库相对文件}，source_files 的唯一证据来源
  metadata = {},       // FSoft metadata.json 内容
  updateRecord = null, // 可选：FSoft update_record.json 内容
  overviewName = 'overview.md',
  fileExists = null,   // 可选：仓库相对路径 → 是否存在
})
```

`pages` 先经 `posix` 归一；`metadata.generation_info` 仅在为对象时读取，提取 `commit_id`、`layout`、`language`。

### 出参（可 JSON 序列化，带 `contractVersion: ENGINE_CONTRACT_VERSION`）

| 字段 | 结构 | 用途 |
| --- | --- | --- |
| `entry` | `{path: 'CodeWiki.md', source}` 或 `null` | 入口页唯一映射；重复 `overview` 进 `unmapped` |
| `articles` | `[{source, wikiPath, type, pageKind, moduleName, sourceFiles, warnings, attribution?}]` | 模块文章写集；`type` 恒 `'module'`，`pageKind` 为 `'parent'` / `'artifact'` / `'leaf'` |
| `unmapped` | `[{source, reason}]` | 所有未映射页及可机读原因，供上层决定 `partial` |
| `meta` | `{lastCompiledCommit, layout, language}` | 对应 `.codewiki/_meta.yaml` 的引擎侧事实 |
| `updateRecord` | `{path, outcome, pagesWritten, pagesRemoved, source: 'incremental'}` 或 `null` | 搬运到 `.codewiki/temp/update-record.json` |
| `warnings` | `string[]` | 全局告警，包括「模块树含 X 但未产出 X.md」 |

### 映射决策流程

```mermaid
flowchart TD
  START["遍历 pageList 中的每一页 page"] --> OV{"page === overviewName ?"}
  OV -->|是| DUP{"entry 已有值 ?"}
  DUP -->|否| SETENTRY["entry = {path: CodeWiki.md, source: page}"]
  DUP -->|是| UM1["unmapped: overview 页重复（入口只能一个）"]
  OV -->|否| MD{"文件名以 .md 结尾 ?"}
  MD -->|否| UM2["unmapped: 非 markdown 页，不属于文章"]
  MD -->|是| TREE{"tree.get(stem) 命中 ?"}
  TREE -->|"未命中且 tree.size === 0"| WHOLE["whole-repository 模式分支"]
  WHOLE --> SLUGEMPTY{"moduleSlug(stem) 非空 ?"}
  SLUGEMPTY -->|否| UM3["unmapped: 模块名无法规范化为文件名"]
  SLUGEMPTY -->|是| UNATTR["articles: sourceFiles=[]<br/>attribution='unattributed'<br/>warning: 无法确定归属与 source_files"]
  TREE -->|未命中且树非空| UM4["unmapped: 页名在模块树中不存在"]
  TREE -->|命中| SLUG{"moduleSlug(stem) 非空 ?"}
  SLUG -->|否| UM5["unmapped: 模块名无法规范化为文件名"]
  SLUG -->|是| UNIQ["uniqueSlugPath(slug, usedSlug)"]
  UNIQ --> SF["sourceFilesOf(node.components, componentFiles, fileExists)"]
  SF --> KIND["pageKind = artifact ? 'artifact'<br/>: hasChildren ? 'parent' : 'leaf'"]
  KIND --> WARN["冲突警告 / 无证据警告 / 无组件警告"]
  WARN --> ART["articles: attribution='attributed'"]
  SETENTRY --> NEXTPAGE["检查 warnings：模块树里有但没产出页的模块"]
  UNATTR --> NEXTPAGE
  ART --> NEXTPAGE
  NEXTPAGE --> REC["构造 meta / updateRecord<br/>返回带 contractVersion 的结果"]
```

`uniqueSlugPath(slug, usedSlug)` 是防覆盖机制：基础路径为 `.codewiki/modules/<slug>.md`，若已被占用则依次尝试 `<slug>-2.md`、`<slug>-3.md`……直到空闲，返回 `{wikiPath, conflictWith}`。这样 `A_B` 与 `A-B` 都折叠为 `a-b` 时，两篇都保留，后到的页改名为 `a-b-2.md` 并在该页 `warnings` 中记录冲突来源。

### `source_files` 证据规则（迁移安全边界的核心）

`sourceFilesOf(components, componentFiles, fileExists)` 是「不臆造 `source_files`」硬规则的实现：

1. 对每个组件 id `cid`（形如 `src/a.py::Class.method`）：
   - 优先查 `componentFiles[String(cid)]`，命中则使用该显式映射；
   - 否则若 `key.includes('::')`，取 `::` 之前的文件部分 `rel`；此时若传入了 `fileExists` 且 `!fileExists(posix(rel))`，**跳过该路径**；
   - 既无映射也无 `::` 则跳过，不猜。
2. `normalizeSourceFiles` 对结果做 POSIX 归一、去除前导 `./`、去重并过滤空串。

为什么要加 `fileExists`：`module_tree.json` 是引擎**增量合并**的产物（`cluster_modules.py` 把新子树并进旧树），删掉的文件不会从旧树里消失，组件 id 于是可以长期指向已不存在的文件。若照收，`source_files` 会带上死路径 → 每轮质量门判 `source-missing` → 终态恒 `partial` → 基线永不推进（源码注释记录：真机上本仓库因此卡了 9 个提交）。`componentFiles` 的显式映射不受 `fileExists` 限制：那是调用方给的证据，指错了由 `validateOutput` 的 `source-missing` 如实报出。

对应的 `pageWarnings` 与 `attribution`：

- 模块树非空且命中模块节点：`attribution = 'attributed'`；
  - `node.components.length && !sourceFiles.length` → 「组件的 source_files 无真实映射证据（未臆造，按空处理）」；
  - `!node.components.length` → 「模块无组件，source_files 为空」。
- `tree.size === 0`（whole-repository 模式）：`attribution = 'unattributed'`，`sourceFiles = []`，warning「模块树为空，无法确定该页的归属与 source_files（未臆造，按空处理）」。

> 0.14.0 的质量闸门正是靠 `source_files` 判定增量归属；编造它会让未消化的变化被静默基线化，而丢掉页则等于 wiki 少一篇却没人知道。因此这里选择「空数组 + warning + `unattributed`」，把判定权交给上层的 `validateOutput` / `gateNativeOutput`（转换为 `empty-module-tree` degradation 与 `no-source-evidence` degradation，阻止基线推进）。

### 模块树索引与覆盖告警

`indexModuleTree(moduleTree)` 递归遍历 `{name: {path, components, children}}` 结构，按**名字**建 `Map`，记录：

- `modulePath = [...parentChain, name]`（完整层级，含自己）；
- `path = posix(node.path ?? '')`；
- `components`、`hasChildren`；
- `artifact = Boolean(node.artifact) || /^artifacts?$/i.test(name)`；
- `parent`（父链最后一段或 `null`）。

按名字索引是必要的：FSoft 页名 `{Name}.md` 与顶层键同名，而 `page.split('/').pop()` 取出 basename（hierarchical 布局下页在子目录中）后与 `tree.get(stem)` 匹配。

映射结束前，对模块树里所有模块名检查是否有对应页：先按 `${name}.md` 精确匹配，再按 `pageList` 中任一页的 basename 匹配；若为 `overviewName` 且 `name === 'overview'`（且 `entry` 成立）则跳过。未命中的模块往全局 `warnings` 追加「模块树含 ${name}，但未产出 ${expected}（该模块文章缺失）」。这些 warning 被 `output.js::validateOutput` 以 `/未产出/` 识别，升级为 `article-missing` problem，再由 `gateNativeOutput` 映射为 `article-missing` defect，最终阻止基线推进——映射层只报事实，不自行决定轮次。

### `updateRecord` 搬运

仅当 `updateRecord` 为对象时生成 `record`：`path` 固定为 `WIKI_UPDATE_RECORD_REL`，`outcome = String(updateRecord.outcome ?? '')`，`pages_written` 与 `pages_removed` 逐项 `posix` 归一后分别改名为 `pagesWritten` / `pagesRemoved`，并标注 `source: 'incremental'`。

## 核心功能二：模块覆盖检查

### `findMissingModuleDocs({pages, moduleTree, overviewName})`

用于增量轮决议时判断是否需要修复性全量，返回模块树中**缺少对应 docs 页**的模块名数组。判定链为：

```mermaid
flowchart TD
  A["pageSet = new Set(pages.map(posix))<br/>tree = indexModuleTree(moduleTree)"] --> B["遍历 tree 的每个 name"]
  B --> C{"name === 'overview'<br/>且 pageSet.has(overviewName) ?"}
  C -->|是| SKIP["跳过"]
  C -->|否| D["hasPageForModule(tree, name, pageSet)"]
  D --> E["primary = moduleDocRelPath(node?.modulePath ?? [name])"]
  E --> F{"pageSet.has(primary) ?"}
  F -->|是| SKIP
  F -->|否| G{"pageSet.has(name + '.md') ?"}
  G -->|是| SKIP
  G -->|否| MISS["missing.push(name)"]
```

`hasPageForModule` 与上游 `find_doc()` 同口径：**先看层级路径，再看根部同名文件**，但**不接受其它目录下的同名页**。注释给出了真机事故 `dsh-git-worktree`：模块从上层搬到更深一层后，如果只记名字而不记完整 `modulePath`，旧位置上的同名页会让「页已存在」成立，从而把真实缺页漏掉；严格按 `moduleDocRelPath` 判断才能发现它并触发修复性全量，而不是把 `partial` 伪装成 `done`。

### `staleDocPages({pages, moduleTree, overviewName})`

返回产物目录里**不属于当前模块树**的页面（模块名改过、聚类重建后留下的旧页），修复性全量必须先清掉它们：

- `tree.size === 0` 时直接返回 `[]`：whole-repository 模式没有权威模块名，不能凭名字删页；
- 构造 `expected` 集合：`overviewName` + 每个模块的 `moduleDocRelPath(node?.modulePath ?? [name])` + `${name}.md`；
- 遍历 `pageList`，过滤非 `.md` 与命中 `expected` 的页，其余输出。

**只删 `docsDir`（仓库外的临时产物目录）**，已提交的 wiki 页由落地器按写集处理。这一函数解决的真机故障是「缺页修好了但还是 partial」：引擎写完全部新页后，旧页仍在 `docsDir` 里被映射成 `unmapped-page`，质量门每轮照判 `partial`。

## 下游消费与数据契约

```mermaid
sequenceDiagram
  participant PY as FSoft Python 引擎
  participant OUT as output.js::buildWritePlan
  participant MAP as mapping.js
  participant VAL as output.js::validateOutput
  participant GATE as quality-gate.js::gateNativeOutput
  participant APPLY as apply-plan.js::applyNativeOutput

  PY->>OUT: docs 目录（pages / moduleTree / metadata / updateRecord）
  OUT->>MAP: mapFsoftOutput(pages, moduleTree, componentFiles, metadata, updateRecord, fileExists)
  MAP-->>OUT: {contractVersion, entry, articles, unmapped, meta, updateRecord, warnings}
  OUT->>VAL: validateOutput → mapped + problems
  Note over VAL: unmapped → unmapped-page<br/>warnings 含「未产出」 → article-missing<br/>检查 source_files 存在性 → source-missing
  VAL-->>GATE: {collected, mapped, problems}
  Note over GATE: 构造 pageMap（source → wikiPath）<br/>重写跨页链接、渲染文章契约
  GATE-->>APPLY: report.rendered / entry / writable / canAdvanceBaseline
  APPLY->>MAP: WIKI_ENTRY / WIKI_DIR / WIKI_MODULES_REL / moduleSlug
  Note over APPLY: 写 .codewiki/modules/<slug>.md + CodeWiki.md<br/>cw index / cw meta update / git commit
```

关键衔接点：

1. **`pageMap` 与链接重写**：`gateNativeOutput` 用 `mapped.articles` 的 `source → wikiPath` 构造映射表（`entry.source → CodeWiki.md`，并补 `README.md` / `overview.md` 别名与 `pageAliases`），把正文里的 `agent_runtime.md` 等引擎原名改写成落地后的 `agent-runtime.md`。映射层 `moduleSlug` 的命名口径因此直接决定跨页链接是否 404（真机曾测出 420 条内部链接中 412 条失效）。
2. **`unmapped` 不得静默丢弃**：`validateOutput` 逐条把 `mapped.unmapped` 转成 `unmapped-page` problem；`gateNativeOutput` 映射为 `unmapped-page` defect，使终态为 `partial`。
3. **空归属降级**：`validateOutput` 在 `module_tree.json` 为空且页数 > 1 时产 `empty-module-tree`，`gateNativeOutput` 刻意将其转为 **degradation**（而非 defect）：页照写，但增量归属不可用、`baselineEligible = false`；同时 `no-source-evidence` degradation 逐页记录空 `source_files`。
4. **原始树不改正文**：本模块只搬路径与类型，正文一字不动；FSoft 原始树另存由 [Wiki_Plan_Application,_Coverage,_and_Document_State_native_state](wiki-plan-application-coverage-and-document-state-native-state.md) 负责，链接规范化（`organize_docs`）在引擎侧完成。

## 四条硬规则与失败语义

| 硬规则 | 实现机制 | 违反后果（真机证据） |
| --- | --- | --- |
| 不臆造 `source_files` | `sourceFilesOf` 只认 `componentFiles` / `::` 前缀，并经 `fileExists` 过滤死路径；无证据则 `[]` + warning + `unattributed` | 编造会让 0.14.0 增量闸门把未消化变化静默基线化；收下死路径会让 `source-missing` 恒真、基线卡住（本仓库曾卡 9 个提交） |
| 不静默丢弃 | 所有未映射页带可机读 `reason` 进 `unmapped`；全局 `warnings` 报告缺页模块 | 滑掉的页等于 wiki 少一篇而无人知晓；`validateOutput` 会升级成 `unmapped-page` / `article-missing` |
| 不覆盖也不丢页 | `uniqueSlugPath` 分配 `-2`、`-3`… 后缀并记录 `conflictWith` | `A_B` 与 `A-B` 同折叠为 `a-b`，静默覆盖会丢文，双双进 `unmapped` 会误触发 `unmapped-page` partial |
| 不改技术内容 | 纯函数只输出路径/类型/证据描述，不触碰正文 | 规范化与链接重写在引擎侧完成，翻译边界保持可完整审阅 |

## 与相邻子模块的分工

| 子模块 | 关注对象 | 与本模块的边界 |
| --- | --- | --- |
| [Wiki_Plan_Application,_Coverage,_and_Document_State_legacy_cleanup](wiki-plan-application-coverage-and-document-state-legacy-cleanup.md) | 已落地的 `.codewiki/` 存量文章 | 本模块处理**引擎刚产出的临时 `docs` 树**；`findStaleModulePages` 复用 `moduleSlug`，`isArticleProductPath` 复用 `WIKI_DIR` 但不复写映射逻辑 |
| [Wiki_Plan_Application,_Coverage,_and_Document_State_native_state](wiki-plan-application-coverage-and-document-state-native-state.md) | `.codewiki/_native-state` 跨轮凭据与原始树 | 提供水合后的 `docs` 目录与 `componentFiles` 证据给本模块；消费 `meta.lastCompiledCommit` / `meta.layout` |
| [Wiki_Plan_Application,_Coverage,_and_Document_State](wiki-plan-application-coverage-and-document-state.md) | 父页「落地事务与自动提交」一节：原子写盘、索引、基线、提交 | 按 `WIKI_ENTRY` / `WIKI_MODULES_REL` 落盘 `articles` 与 `entry`，搬运 `updateRecord` 到 `WIKI_UPDATE_RECORD_REL` |

## 关键流程：整仓模式与增量模式的映射差异

```mermaid
sequenceDiagram
  participant C as 上层调用方
  participant M as mapFsoftOutput
  participant V as validateOutput / gateNativeOutput

  alt 增量模式（module_tree.json 非空）
    C->>M: pages + moduleTree + componentFiles + fileExists
    M->>M: indexModuleTree，按 basename 命中节点
    M->>M: sourceFilesOf → 真实 source_files
    M-->>V: articles(attribution='attributed', pageKind=parent/artifact/leaf)
    V->>V: 检查 source_files 存在性与模块缺页
  else 整仓模式（module_tree.json = {}）
    C->>M: pages + {} + componentFiles
    M->>M: tree.size === 0 → 保留每一页但不臆造归属
    M-->>V: articles(attribution='unattributed', sourceFiles=[])
    V->>V: empty-module-tree → degradation<br/>no-source-evidence → degradation<br/>baselineEligible=false（页照写、基线不推）
  end
  Note over M,V: 两条路径都遵守"不丢页、不造证据"，
  差异只体现在 attribution / sourceFiles 与后续基线许可
```