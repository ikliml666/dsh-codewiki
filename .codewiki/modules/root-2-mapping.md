---
title: root_2_mapping 模块文档
type: module
source_files:
  - lib/engine/mapping.js
tags: []
generated_by: fsoft-native
fsoft_page: root_2/root_2_mapping.md
---
# root_2_mapping 模块文档

`root_2_mapping` 对应源文件 `lib/engine/mapping.js`，是 FSoft 原生引擎产物到 CodeWiki 写集之间的**阶段 0 格式翻译层**。它把 FSoft 产出的一棵 `docs` 树（`overview.md` + 模块页 + `module_tree.json` + `metadata.json` + `update_record.json`）翻译成 cw 所需的仓库内文章结构（顶层 `CodeWiki.md` 入口 + `.codewiki/` 下的五类文章）。本模块的核心组件是 `findMissingModuleDocs`，用于在增量轮决议时判断模块树中的模块是否都有对应页面。

该模块被设计为**纯函数集合**：不读写文件、不 spawn 进程，只做路径与类型的搬运和判定，因此可以被质量门、落地器、调度层安全地反复调用。正文内容一字不改，规范化（链接重写等）由引擎侧完成。

## 1. 模块定位与迁移安全边界

这是整个迁移中唯一一处「格式翻译」，其边界必须窄到能被完整读一遍。文件头明确了四条硬规则，理解它们是理解本模块所有设计取舍的前提：

| 规则 | 内容 | 动机 |
| --- | --- | --- |
| 1. 不臆造 `source_files` | 只能来自真实组件→文件证据（`componentFiles` / `module_tree.components`），拿不到就空数组 + warning，绝不按目录名猜 | 增量闸门靠 `source_files` 判定归属，编造会让未消化的变化被静默基线化 |
| 2. 不静默丢弃 | 任何没被映射的页都进 `unmapped`，带可机读原因，由上层决定 `partial` | 滑掉的页等于 wiki 少一篇而没人知道 |
| 3. 不覆盖 | slug 冲突时两页都进 `unmapped`，不许后到的赢 | 静默覆盖会丢内容且无法回溯 |
| 4. 不改技术内容 | 只搬路径与类型，正文一字不动；FSoft 原始树另存 | 规范化在引擎侧完成 |

此外，从组件 id 派生的路径还要经过 `fileExists` 校验：`module_tree` 是引擎增量合并的产物，被删除的文件不会从旧树里消失，组件 id 可能长期指向已不存在的文件。照单全收会让 `source_files` 带上死路径，导致每轮 `source-missing`、终态恒 `partial`、基线永不推进。`componentFiles` 的显式映射不受此限——那是调用方给的证据，指错了由 `validateOutput` 如实报出。

## 2. 架构概览

下图展示 `mapping.js` 在原生通道流水线中的位置。它处于引擎产出之后、质量门与落地器之前，承担「把产物方言翻译成 cw 写集」的窄接口职责。

```mermaid
flowchart LR
    A["FSoft 原生引擎<br/>docs 树产物"] --> B["lib/engine/mapping.js<br/>阶段 0 格式翻译"]
    B --> C["cw 写集描述<br/>CodeWiki.md + .codewiki/"]
    C --> D["质量门 quality-gate.js<br/>裁决 writable / outcome"]
    D --> E["落地器 apply-plan.js<br/>写盘 / 索引 / 基线"]
    B -.->|"ENGINE_CONTRACT_VERSION"| F["contract.js"]
    B -.->|"toPosix"| G["git-paths.js"]
```

从产物到写集的映射关系如下：

| FSoft 产物 | cw 目标 | 说明 |
| --- | --- | --- |
| `overview.md` | `CodeWiki.md`（入口页，非「文章」） | 只允许一个入口 |
| 模块页 `{Name}.md` | `.codewiki/modules/<slug>.md`（`type=module`） | 经 `moduleSlug` 归一化文件名 |
| `module_tree.json` | 仅作 `source_files` 证据来源，不落盘 | `.codewiki` 无此类型 |
| `metadata.json` | `.codewiki/_meta.yaml` 的 `last_compiled_commit` / `layout` | 取 `generation_info` |
| `update_record.json` | `.codewiki/temp/update-record.json`（原样搬运） | 增量凭据 |
| artifact 页 | 明确 `pageKind=artifact` 的模块页 | 不冒充业务模块 |
| 父模块页 | `pageKind=parent`（有 children），仍 `type=module` | 层级信息保留 |

## 3. 常量与词汇表

模块导出以下常量，供自身逻辑与上层调用方共用，避免各处硬编码路径字符串。页面布局词汇与上游 `config.py` 对齐（`0.17.12` 起）。

| 常量 | 值 | 含义 |
| --- | --- | --- |
| `WIKI_ENTRY` | `CodeWiki.md` | 仓库根入口页路径 |
| `WIKI_DIR` | `.codewiki` | wiki 目录 |
| `WIKI_META_REL` | `.codewiki/_meta.yaml` | 元数据文件 |
| `WIKI_UPDATE_RECORD_REL` | `.codewiki/temp/update-record.json` | 增量记录搬运目标 |
| `WIKI_MODULES_REL` | `.codewiki/modules` | 模块页目录 |
| `LAYOUT_HIERARCHICAL` | `hierarchical` | 页落在 `<父模块路径>/<模块名>.md`（上游默认） |
| `LAYOUT_FLAT` | `flat` | 页都落在 docs 根部 `<模块名>.md` |
| `OVERVIEW_FILENAME` | `overview.md` | 入口页文件名 |
| `OVERVIEW_STEM` | `overview` | 入口页去扩展名后的名字 |

## 4. 核心组件：`findMissingModuleDocs`

这是本模块登记的核心组件，服务于**增量轮决议**：在决定是否需要对缺页模块做修复性全量时，判断模块树中的模块是否都有对应页面。

### 4.1 签名与职责

```javascript
findMissingModuleDocs({ pages = [], moduleTree = {}, overviewName = OVERVIEW_FILENAME } = {})
```

- **入参**
  - `pages`：引擎产出的页相对路径列表（POSIX，相对 docs 根）。
  - `moduleTree`：FSoft `module_tree.json` 内容（可为空对象）。
  - `overviewName`：入口页文件名，默认 `overview.md`。
- **出参**：缺失页面的模块名数组 `string[]`。本函数只报事实，不决定是否修复。

### 4.2 判定流程

```mermaid
flowchart TD
    A["findMissingModuleDocs 入参"] --> B["pages 归一为 POSIX 集合 pageSet"]
    B --> C["indexModuleTree 建 name 索引"]
    C --> D["遍历 tree 中每个 name"]
    D --> E{"name 等于 overview<br/>且 pageSet 含 overviewName?"}
    E -->|是| H["跳过该 name"]
    E -->|否| F{"hasPageForModule?"}
    F -->|是| H
    F -->|否| G["missing.push(name)"]
    H --> I{"还有 name?"}
    G --> I
    I -->|是| D
    I -->|否| J["返回 missing 数组"]
```

### 4.3 匹配语义：`hasPageForModule` 与 `moduleDocRelPath`

页面是否存在的判定复用 `moduleDocRelPath` 的同一口径，与上游 `doc_layout.module_doc_relpath()` 一致：

1. 先按层级路径 `primary = moduleDocRelPath(node.modulePath)` 查找；`hierarchical` 下是 `<父路径...>/<模块名>.md`，`flat` 下是 `<模块名>.md`。
2. 再按根部同名文件 `${name}.md` 兜底（与上游 `find_doc()` 一样）。
3. **不接受其它目录下的同名页**——那通常是模块搬家后遗留的旧页，算缺页才是修复性全量要处理的事；放宽它会把 `partial` 伪装成 `done`。

`modulePath` 记录的是**完整层级链**（含模块自身）。这一点至关重要：只记名字会让「同一模块从上层搬到更深一层」看起来像「页已存在」，从而漏掉真实缺页。若 `modulePath` 为空，`moduleDocRelPath` 返回 `OVERVIEW_FILENAME`。

对 `overview` 模块做特殊处理：当 `name === OVERVIEW_STEM` 且 `pageSet` 含 `overviewName` 时直接跳过，避免把入口页误报为缺失模块页。

### 4.4 使用场景与关联

`findMissingModuleDocs` 与同类判定函数共同构成「缺口检测」工具集，供上层在增量轮中决定是否需要修复：

- 本模块的 `staleDocPages` 负责找出产物目录里不属于当前模块树的旧页（修复性全量前必须清理）。
- 落地器 `apply-plan.js` 中的 `findOrphanPages`、`findStaleModulePages`、`findSupersededLegacyPages`、`findDeprecatedConceptPages` 负责在仓库内识别需要删除的残留页，详见 [root.md](root.md)。
- 质量门 `gateNativeOutput` 把 `article-missing` 一类问题沉淀为 defect，详见 [root_5.md](root-5.md)。

## 5. 主映射函数 `mapFsoftOutput`

```javascript
mapFsoftOutput({
  pages = [], moduleTree = {}, componentFiles = {}, metadata = {},
  updateRecord = null, overviewName = 'overview.md', fileExists = null,
} = {})
```

这是本模块的主入口，返回可 JSON 序列化、带 `contractVersion` 的写集描述。

### 5.1 出参结构

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `contractVersion` | `string` | 来自 `ENGINE_CONTRACT_VERSION` |
| `entry` | `{path, source}` 或 `null` | 入口页 `CodeWiki.md` |
| `articles` | `Article[]` | 文章描述数组 |
| `unmapped` | `{source, reason}[]` | 未映射页及可机读原因 |
| `meta` | `{lastCompiledCommit, layout, language}` | 取 `metadata.generation_info` |
| `updateRecord` | `{path, outcome, pagesWritten, pagesRemoved, source}` 或 `null` | 增量记录，`source='incremental'` |
| `warnings` | `string[]` | 全局告警，含缺页模块提示 |

其中每个 `Article` 含 `source`、`wikiPath`、`type`（恒为 `module`）、`pageKind`（`leaf` / `artifact` / `parent`）、`moduleName`、`sourceFiles`、`attribution`（`attributed` / `unattributed`）与 `warnings`。

### 5.2 页面分类决策

```mermaid
flowchart TD
    A["遍历 pageList"] --> B{"page 等于 overviewName?"}
    B -->|是| C{"已有 entry?"}
    C -->|否| D["设 entry = CodeWiki.md"]
    C -->|是| E["unmapped: 入口重复"]
    B -->|否| F{"是 .md 页?"}
    F -->|否| G["unmapped: 非 markdown"]
    F -->|是| H["stem = 去扩展名文件名"]
    H --> I{"tree 有该 stem?"}
    I -->|否，且树为空| J["whole-repository 模式<br/>attribution=unattributed<br/>sourceFiles 留空 + warning"]
    I -->|否，树非空| K["unmapped: 树中不存在"]
    I -->|是| L["取 sourceFilesOf 证据"]
    J --> M{"slug 有效且未冲突?"}
    L --> M
    M -->|否| N["unmapped: slug 无效或冲突<br/>冲突时两页都移出"]
    M -->|是| O["push Article<br/>pageKind 按 artifact/children 定"]
```

关键分支说明：

- **入口重复**：第二个同名 overview 页进 `unmapped`，原因「入口只能一个」。
- **模块树为空（`whole-repository` 模式）**：上游 `documentation_generator.py` 原文说明该模式下 `module_tree.json` 保持 `{}`，而 agent 仍写了自己的页。此时「页名不在树里」不等于孤儿页：页是真产物，必须进写集，但没有任何归属证据 → `sourceFiles` 留空、`attribution='unattributed'`、带 warning。硬给 `source_files` 会伪造增量 ownership；丢掉页则 wiki 少一篇。
- **slug 冲突**：`A_B` 与 `A-B` 都会规范化为 `a-b`。冲突时新页与已占用的旧页都进 `unmapped`，旧页从 `articles` 中移除，绝不允许后到的覆盖先到的。
- **缺页模块**：模块树里有、但引擎没产出页的模块不直接否决，而是写入全局 `warnings`（「模块树含 X，但未产出 X.md」），由上层决定 `partial`。

### 5.3 `pageKind` 判定

- `node.artifact === true` 或模块名匹配 `/^artifacts?$/i` → `pageKind='artifact'`（不冒充业务模块）。
- `node.hasChildren === true` → `pageKind='parent'`（仍 `type=module`）。
- 其余 → `pageKind='leaf'`。

## 6. 其它导出 API

| 函数 | 职责 |
| --- | --- |
| `moduleSlug(name)` | 模块名 → cw 惯用 kebab-case 文件名：保留 ASCII 字母数字，其余折叠为 `-`，去首尾 `-`，转小写。与现有文章命名一致 |
| `moduleDocRelPath(modulePath, layout)` | 页在 docs 里的应有相对路径；与上游 `doc_layout.module_doc_relpath()` 同口径，缺省 `hierarchical` |
| `staleDocPages({pages, moduleTree, overviewName})` | 找出产物目录里不属于当前模块树的页面（模块改名、聚类重建后的旧页），供修复性全量清理；整仓模式（`tree.size === 0`）返回空数组，因为无权威模块名可凭 |

`staleDocPages` 的必要性：修复性全量必须先把旧页清掉，否则引擎写完全部新页后，旧页仍在 `docsDir` 里被映射成 `unmapped-page`，质量门每轮照样判 `partial`。它只针对 `docsDir`（仓库外临时产物目录），已提交的 wiki 页由落地器按写集处理。

## 7. `source_files` 证据链

`source_files` 是本模块最敏感的输出，由两个内部函数共同保证「宁缺勿造」：

- `normalizeSourceFiles(list)`：经 `toPosix` 归一、去掉 `./` 前缀、去重、过滤空值。
- `sourceFilesOf(components, componentFiles, fileExists)`：
  - 优先取 `componentFiles[组件id]` 的显式映射；
  - 否则对形如 `src/a.py::Class.method` 的组件 id，取 `::` 前的文件部分，并用 `fileExists` 过滤死路径；
  - 无 `::` 且无映射的组件直接跳过，不猜。

当模块声明了组件但无真实映射证据时，页面附带 warning「组件的 source_files 无真实映射证据（未臆造，按空处理）」；模块无组件时则记「模块无组件，source_files 为空」。这些空 `source_files` 会被质量门识别为 `no-source-evidence` 降级，详见 [root_5.md](root-5.md)。

## 8. 依赖关系

```mermaid
flowchart TB
    M["lib/engine/mapping.js"]
    M -->|"ENGINE_CONTRACT_VERSION"| C["lib/engine/contract.js<br/>契约版本与校验"]
    M -->|"toPosix"| P["lib/git-paths.js<br/>路径归一化"]
    Q["lib/engine/quality-gate.js"] -->|"mapFsoftOutput 结果"| M
    A["lib/engine/apply-plan.js"] -->|"moduleSlug 等"| M
    S["引擎调度层 index.js"] -->|"findMissingModuleDocs / mapFsoftOutput"| M
```

- **契约版本**：`contractVersion` 取自 `ENGINE_CONTRACT_VERSION`，与结果校验 `validateEngineResult` 使用同一常量，确保写集与引擎结果契约一致。契约细节见 [root_2/root_2_contract.md](root-2-contract.md)。
- **路径归一化**：`toPosix` 把所有反斜杠统一为正斜杠，屏蔽平台差异；`git-paths.js` 的其它能力（`decodeGitPath`）见 [root_5.md](root-5.md)。
- **下游消费**：质量门与落地器如何消费映射结果，见 [root_5.md](root-5.md) 与 [root.md](root.md)。

本模块本身不验证环境锁（引擎版本 / Python 版本 / 上游 commit），环境体检由 [root_2/root_2_manifest.md](root-2-manifest.md) 负责；也不涉及 LLM 桥接与原生执行通道，分别见 [root_2/root_2_llm_bridge.md](root-2-llm-bridge.md) 与 [root_2/root_2_native_run.md](root-2-native-run.md)。

## 9. 组件交互时序

下图描述增量轮中调度层、映射模块、质量门与落地器的典型协作顺序：

```mermaid
sequenceDiagram
    participant S as 引擎调度层
    participant M as mapping.js
    participant G as quality-gate.js
    participant A as apply-plan.js

    S->>M: mapFsoftOutput(pages, moduleTree, componentFiles, metadata)
    M-->>S: 写集描述 entry / articles / unmapped / meta / warnings
    S->>M: findMissingModuleDocs(pages, moduleTree)
    M-->>S: missing 模块名数组
    S->>M: staleDocPages(pages, moduleTree)
    M-->>S: 待清理旧页数组
    S->>G: gateNativeOutput 裁决写集
    G-->>S: outcome / writable / baselineEligible
    S->>A: applyNativeOutput 写盘 / 索引 / 基线
    A-->>S: 落地结果 applied / outcome / blockers
```

映射结果的质量直接决定终态：`unmapped` 数量进入质量门的 `counts.unmapped`，`warnings` 中「模块文章缺失」会转化为 `article-missing` defect，二者都可能把 `outcome` 从 `done` 拉到 `partial`，进而使基线不推进。因此本模块「不静默丢弃、不臆造证据」的边界，是整条流水线避免假绿的关键。

## 10. 设计不变量速查

- 纯函数：不读写文件、不 spawn，可安全重复调用。
- 入口唯一：第二个 overview 页进 `unmapped`。
- 证据唯一：无组件→文件证据则 `source_files` 为空，不按目录名猜。
- 死路径过滤：组件 id 派生路径必须过 `fileExists`（显式 `componentFiles` 映射除外）。
- 冲突双退：slug 冲突时两页都进 `unmapped`，不覆盖。
- 层级完整：用完整 `modulePath` 判页是否存在，拒绝其它目录的同名页。
- 整仓模式：`module_tree={}` 时保留所有 agent 页，标 `unattributed`，不删页、不造证据。
- 事实上报：缺页与未映射都只报事实（warning / `unmapped`），`partial` 由上层裁决。
