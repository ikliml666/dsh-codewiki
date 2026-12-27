---
title: root_apply_plan：原生产物落地器
type: module
source_files:
  - lib/engine/apply-plan.js
  - lib/compiled-wiki.js
tags: []
generated_by: fsoft-native
fsoft_page: root/root_apply_plan.md
---
# root_apply_plan：原生产物落地器

## 简介

`root_apply_plan` 是 CodeWiki 编译链的**阶段 3：落地层**，核心实现位于 `lib\engine\apply-plan.js`。它接收质量门给出的采用裁决（`report`）以及引擎产出的 `docs` 目录，把被允许入库的产物真正写入仓库：写文章与入口页、重建 `cw` 索引、推进基线，并将产物自动提交到 git。

它解决的是“裁决说可以入库”和“入库这件事真的成立”之间的差距：质量门只判断产物质量，落地层负责让磁盘状态、索引状态、基线状态和 git 提交状态达成一致。上游质量门和产物契约详见 [root_5.md](root-5.md)，模块树与路径常量详见 [root_2.md](root-2.md)，入口编排与生产依赖注入详见 [index.js.md](index-js.md)。

本模块的核心入口是 `applyNativeOutput`。它围绕三条硬不变量设计：

1. **写集封闭**：只允许写 `.codewiki/` 子树和仓库根 `CodeWiki.md`；绝对路径、盘符、`..` 上跳、白名单外路径一律整批拒写。
2. **索引/基线失败即回滚**：写盘后如果 `cw index`、`_index.md` 链接规范化、索引收录校验或 `cw meta update` 失败，磁盘必须回到应用前状态。
3. **提交失败不回滚**：自动提交是“产物入库”的最后一步；提交失败时文章、索引和基线已经生效，不能删掉有价值的内容，只能如实记为阻塞。

## 在系统中的位置

```mermaid
flowchart TB
    subgraph UP["上游"]
        A1["index.js 插件主入口"]
        A2["quality-gate.js 采用裁决"]
        A3["change-set 与 engine client"]
    end

    subgraph ME["root_apply_plan"]
        B1["applyNativeOutput"]
        B2["写集与删除集校验"]
        B3["pre-image 快照与回滚"]
        B4["写盘、裁剪、删除"]
        B5["cw index 与收录校验"]
        B6["基线推进"]
        B7["自动提交与范围校验"]
    end

    subgraph OUT["仓库与工具"]
        C1["文件系统: .codewiki 与 CodeWiki.md"]
        C2["cw CLI"]
        C3["git 仓库"]
        C4["ApplyResult 结果对象"]
    end

    A3 --> A2
    A2 --> B1
    A1 --> B1
    B1 --> B2
    B2 --> B3
    B3 --> B4
    B4 --> B5
    B5 --> B6
    B6 --> B7
    B4 --> C1
    B5 --> C2
    B6 --> C2
    B7 --> C3
    B1 --> C4
```

与外部模块的协作关系如下：

| 协作对象 | 作用 | 参考文档 |
| --- | --- | --- |
| `index.js` | 生产环境注入异步 `runCw`、`autoCommitWiki` 与任务标识；加载插件服务 | [index.js.md](index-js.md) |
| `lib\engine\quality-gate.js` | 产生 `report.rendered`、`report.entry`、`report.writable`、`report.canAdvanceBaseline` | [root_5.md](root-5.md) |
| `lib\engine\change-set.js` | 参与判断本轮是否 `noChanges` | [root_change_set.md](root-change-set.md) |
| `lib\engine\client.js` 与引擎通道 | 产出待裁决的原生 docs 目录 | [root_engine_client.md](root-engine-client.md) |
| `lib\engine\mapping.js` | 提供 `WIKI_DIR`、`WIKI_ENTRY`、`WIKI_META_REL`、`WIKI_MODULES_REL`、`moduleSlug` | [root_2.md](root-2.md) |
| `lib\engine\contract.js` | 提供 `BLOCKER_KINDS`，约束终态阻塞类别 | [root_2.md](root-2.md) |
| `lib\article-contract.js` | 解析 frontmatter、检查存量文章契约 | [root_article.md](root-article.md) |
| `lib\article-repair.js` | 修复或判定存量坏页是否应删除 | [root_article.md](root-article.md) |
| `lib\git-paths.js` | 用 `decodeGitPaths`、`withQuotepathOff`、`toPosix` 处理中文路径和跨平台路径 | [root_5.md](root-5.md) |

构建和发布背景见 `package.json`：包名 `@ikliml666/dsh-codewiki`，版本 `0.21.0`，`type: module`，主入口 `index.js`；运行环境要求 Node `>=24.9.0`、dsh `>=0.2.0-rc.0`。发布文件包含 `bin/cw.exe` 与 `bin/cw`，而本模块的默认 `cw` 通道使用 `deps.cwBinary ?? process.env.DSH_CODEWIKI_CW ?? 'cw'` 选择可执行文件。

## 依赖边界与注入

`lib\engine\apply-plan.js` 刻意**不 import `index.js`**：插件主入口会连带加载宿主服务与 webServer，单测一个写盘函数不应启动整个插件。因此生产所需的外部能力通过 `deps` 注入。

```mermaid
flowchart LR
    A["applyNativeOutput"] --> B["deps.runCw"]
    A --> C["deps.commit"]
    A --> D["deps.normalizeIndexLinks"]
    A --> E["deps.verifyCommit"]
    A --> F["deps.cwBinary"]
    A --> G["deps.jobId"]

    B --> B1["生产: index.js 的 runCw"]
    B --> B2["默认: defaultRunCw"]
    C --> C1["生产: autoCommitWiki"]
    C --> C2["默认: commitWikiArtifacts"]
    D --> D1["默认: normalizeIndexLinksIn"]
    E --> E1["默认: verifyCommitScope"]
```

| `deps` 字段 | 签名/语义 | 未注入时的行为 |
| --- | --- | --- |
| `runCw` | `(binary, cwd, args, timeoutMs) => { exitCode, stdout, stderr, timedOut }` | 使用模块内 `defaultRunCw`，通过 `spawnSync` 同步执行 |
| `commit` | `(cwd, { jobId }) => commitResult` | 使用 `commitWikiArtifacts`，直接提交 wiki 产物 |
| `normalizeIndexLinks` | `(repoRoot) => boolean` | 使用 `normalizeIndexLinksIn` 规范化 `_index.md` 链接头 |
| `verifyCommit` | `(repoRoot, sha) => scopeResult` | 使用 `verifyCommitScope` 反查实际提交文件清单 |
| `cwBinary` | `cw` 可执行文件路径 | 读取 `process.env.DSH_CODEWIKI_CW`，否则为 `'cw'` |
| `jobId` | 写入提交信息 | 默认 `null` |
| `gitCommitMessage` | JSDoc 中列出，但当前实现未读取 | 无影响 |

`defaultRunCw` 是模块内默认实现，不是导出 API。它与生产注入的异步 `runCw` 保持相同返回语义；生产版本支持 `AbortSignal` 与超时强杀，见 [index.js.md](index-js.md)。

## 核心常量与契约

| 常量 | 值 | 含义 |
| --- | --- | --- |
| `APPLY_VERSION` | `1` | 落地结果版本号 |
| `APPLY_WRITE_ROOTS` | `Object.freeze([WIKI_DIR, WIKI_ENTRY])` | 写集与删除集共用的白名单根：`.codewiki/` 与 `CodeWiki.md` |
| `APPLY_STAGES` | `['write', 'index', 'baseline', 'commit']` | 面板步骤条与日志阶段顺序 |
| `APPLY_PROBLEM_KINDS` | `empty-target`、`absolute-target`、`escaping-target`、`out-of-scope`、`duplicate-target`、`bad-content` | 写集/删除集路径校验问题类别 |
| `APPLY_RESULT_KINDS` | `write-failed`、`index-failed`、`baseline-failed`、`commit-failed`、`commit-scope`、`not-writable`、`wiki-missing`、`gate-partial` | 落地结果问题类别 |

`APPLY_RESULT_KINDS` 通过 `toApplyBlockers` 映射到契约阻塞类别：

| 落地问题类别 | 契约阻塞类别 |
| --- | --- |
| `write-failed` | `quality-gate` |
| `index-failed` | `index-failed` |
| `baseline-failed` | `baseline-failed` |
| `commit-failed` | `commit-failed` |
| `commit-scope` | `commit-failed` |
| `not-writable` | `quality-gate` |
| `wiki-missing` | `index-failed` |
| `gate-partial` | `quality-gate` |

未登记类别会直接抛错，避免面板与终态判定同时失明；契约类别列表由 `BLOCKER_KINDS` 约束，详见 [root_2.md](root-2.md)。

## 主流程

```mermaid
flowchart TD
    A["开始 applyNativeOutput"] --> B{"repoRoot 有效?"}
    B -- "否" --> Z["not-writable 失败"]
    B -- "是" --> C["存量体检与 drop 页并入删除集"]
    C --> D{"roundKind"}

    D -- "idle" --> D1["无变化短路"]
    D -- "normalize" --> D2["重写 stale 落地页，不推进基线"]
    D -- "delete-only" --> D3["只删除残骸并重建索引，不推进基线"]
    D -- "normal" --> E{"report.writable 为 true?"}

    D2 --> E
    D3 --> E
    E -- "否" --> Z
    E -- "是" --> F["收集文章、入口、extraFiles 与修复页"]
    F --> G{"写集校验通过?"}
    G -- "否" --> Z
    G -- "是" --> H{"dryRun?"}
    H -- "是" --> H1["返回预览结果，不写盘、不索引、不提交"]
    H -- "否" --> I["capturePre 快照"]

    I --> J{"_meta.yaml 存在?"}
    J -- "否且 .codewiki 不存在" --> J1["cw init"]
    J -- "否且 .codewiki 存在" --> Z
    J1 --> K{"init 成功?"}
    K -- "否" --> R["回滚 pre-image"]
    K -- "是" --> L["写盘、裁剪过期状态、删除目标页"]

    J -- "是" --> L
    L --> M{"写盘成功?"}
    M -- "否" --> R
    M -- "是" --> N["cw index"]
    N --> O{"index 成功?"}
    O -- "否" --> R
    O -- "是" --> P["规范化 _index.md 链接头"]
    P --> Q{"规范化与收录校验成功?"}
    Q -- "否" --> R
    Q -- "是" --> S{"是否推进基线?"}

    S -- "是" --> T["cw meta update"]
    T --> U{"基线成功?"}
    U -- "否" --> R
    U -- "是" --> V["自动提交"]
    S -- "否" --> V

    V --> W{"提交成立或无需提交?"}
    W -- "否" --> X["记 commit-failed，不回滚"]
    W -- "是" --> Y["合成 ApplyResult"]
    R --> Z
    X --> Y
```

### 1. 轮次判定：`roundKind`

`applyNativeOutput` 用四个互斥取值替代散落的布尔组合：

| `roundKind` | 触发条件 | 写文章 | 推进基线 | 说明 |
| --- | --- | --- | --- | --- |
| `normal` | 非 `noChanges` | 是 | 取决于裁决与 `advanceBaseline` | 正常消化变化 |
| `normalize` | `noChanges` 且存在 `staleLanded` | 是 | 否 | 渲染规则改进后重写旧落地页，消除死链 |
| `delete-only` | `noChanges` 且 `deleteFiles` 非空 | 否 | 否 | 只清残骸，再重建索引 |
| `idle` | `noChanges` 且无事可做 | 否 | 否 | 短路；非预览返回 `applied=true` 但带 skipped 信息 |

```mermaid
stateDiagram-v2
    [*] --> normal: 有变化
    [*] --> normalize: 无变化但有 staleLanded
    [*] --> delete_only: 无变化但有 deleteFiles
    [*] --> idle: 无变化且无待办
    normal --> 写文章与索引
    normalize --> 重写旧规则页
    delete_only --> 删除残骸与索引
    idle --> 跳过全部落盘动作
```

`staleLanded` 由 `findStaleLanded` 计算：逐篇比较磁盘内容和本轮渲染内容，忽略 CRLF/LF 差异；读不到文件视为首次编译，按待写处理。没有 `staleLanded` 时，`noChanges` 轮不会因为历史文章格式坏掉而自动修复；这类修复会记入 `notes`，留到下一轮写盘时合并进同一事务。

### 2. 收集写集与校验

写集来源包括：

- `report.rendered` 中允许写的文章。`normal` 轮只写 `defects === 0` 的页；`normalize` 轮写全部渲染页，因为这一轮的目标就是让库与当前渲染规则对齐。
- `extraFiles`：引擎原始状态，例如模块树、元数据、依赖图、增量凭据；与文章共用同一份 pre-image、同一次回滚、同一次提交。
- 仓库根入口 `CodeWiki.md`：由 `report.entry.source` 指向的入口页正文生成；`entryMode` 支持 `keep`、`skip`、`overwrite`。
- 存量体检中可修复的页：由 `healExistingArticles` 调用 `repairArticle` 得到，与文章同批写入，保证修复后的正文进入同一次 `cw index`。

`checkWriteTargets` 是纯函数，负责规范化路径、检查内容类型、去重并拒绝整个非法写集。同一路径内容相同视为重复投递并去重；内容不同则记为 `duplicate-target`。删除集由 `checkDeleteTargets` 使用同一把尺子 `checkTargetPath` 校验，但额外禁止目录作为删除目标，并忽略不存在的路径以支持幂等删除。写集与删除集冲突时写优先，并记入 `notes`。

### 3. pre-image、裁剪与回滚

落盘前会对以下路径拍摄 pre-image：

- 本轮写集 `targets`
- 受管状态裁剪目标 `pruneTargets`
- 显式删除目标 `deleteTargets`
- `.codewiki/_index.md`
- `.codewiki/_meta.yaml`

`restorePre` 逆序恢复：存在过的文件写回原内容，本次新建的文件删除。若整个 `.codewiki/` 是本次才出现的，回滚会连同目录一起删除，避免留下“有 wiki 但没有文章”的空壳。恢复失败的条目会进入 `notes`，不会静默吞掉。

`collectPruneTargets` 会裁剪 `pruneRoots` 下本轮写集没有出现的文件，维持“受管状态目录 == 上一轮引擎最终产物”的等价关系。裁剪根也走 `checkTargetPath`，防止类似 `.codewiki/../src` 的字符串前缀绕过白名单。

### 4. `cw init`、索引与收录校验

如果 `_meta.yaml` 不存在：

- `.codewiki/` 也不存在：运行 `cw init` 创建库骨架；失败则回滚。
- `.codewiki/` 存在但缺 `_meta.yaml`：记为 `wiki-missing`，拒绝猜修复，提示运行 `cw init` 或删除目录后重试。

索引阶段执行 `cw index`，并做三道后续检查：

1. `normalizeIndexLinksIn` 把 `_index.md` 中 `[[link|title]]` 链接头的 `\` 规范成 `/`；读写失败按索引失败处理并回滚。
2. `findArticlesMissingFromIndex` 以本轮 `targets` 为基准，先用 `isArticleProductPath` 过滤出正式文章，再检查每篇是否真的进入 `_index.md`。这里不用 `written`，因为内容未变的页会被跳过重写，但它们仍必须被索引校验。
3. 通过 `healExistingArticles` 修好的页已经并入写集；判 `drop` 的页已经进入删除集；这里只落账，不重复读盘。

索引文件解析只取链接头到 `|` 或 `]` 之前的目标路径，避开标题中出现 `]` 的情况；以下划线开头的路径按 `cw` 规则跳过。索引缺页说明 `cw index` 退出码虽然为 0，但 frontmatter 解析失败导致文章静默缺席，因此整批回滚。

### 5. 基线与提交

只有 `roundKind === 'normal'` 时才可能推进基线：

- 未显式传入 `advanceBaseline` 时使用 `report.canAdvanceBaseline === true`。
- `delete-only` 与 `normalize` 不推进基线，因为它们没有消费新的源码变化。
- `cw meta update` 失败会回滚文章与索引；成功才设置 `baselineAdvanced = true`。

提交阶段优先使用注入的 `commit`，否则使用内置 `commitWikiArtifacts`。提交成功后，通过 `verifyCommitScope` 或注入的 `verifyCommit` 反查实际提交文件，确认没有混入 wiki 之外的路径；越界记为 `commit-scope`，但不回滚。提交失败记为 `commit-failed`，终态至少为 `partial`。`noChanges` 只记 note，不把“无需提交”误写成“提交成功”。内置 `commitWikiArtifacts` 按暂存文件里的正式文章数（用 `isArticleProductPath` 过滤 `files`）生成提交信息，没有文章时记为“更新 wiki 状态”；变基检测以 `rebase-merge` / `rebase-apply` 目录为准，因为 `.git/REBASE_HEAD` 在 rebase 结束后不会被 git 删除。

## 核心组件

| 组件 | 类型 | 职责 |
| --- | --- | --- |
| `applyNativeOutput` | 导出函数 | 落地事务总入口；编排轮次判定、写集校验、快照、写盘、索引、基线、提交与结果合成 |
| `defaultRunCw` | 模块内默认函数 | `spawnSync` 同步执行 `cw`，返回约定格式的 `{ exitCode, stdout, stderr, timedOut }` |
| `findDeprecatedConceptPages` | 导出函数 | 扫描 `.codewiki/concepts` 下的全部 `.md`，返回待清理的旧概念页 |
| `findOrphanPages` | 导出函数 | 找出 `source_files` 非空且全部已不存在的存量模块页 |
| `findStaleModulePages` | 导出函数 | 找出不属于当前模块树的存量模块页 |
| `findSupersededLegacyPages` | 导出函数 | 找出源码已被当前模块树接手、但页名和元数据仍属于旧划分的页 |
| `isArticleProductPath` | 导出函数 | 判定路径是否为正式文章产物：位于 `.codewiki/` 下、以 `.md` 结尾且路径段不以 `_` 开头；供索引收录校验与提交信息文章计数共用 |

其他导出工具函数：

| 函数 | 用途 |
| --- | --- |
| `checkWriteTargets` | 校验并规范化写集 |
| `checkDeleteTargets` | 校验并规范化删除集，排除目录 |
| `verifyCommitScope` | 用 `git show --name-only` 验证提交范围 |
| `commitWikiArtifacts` | 内置直接提交器，只提交 wiki 两个根路径；提交信息按暂存的正式文章数（`isArticleProductPath`）生成 |
| `toApplyBlockers` | 把落地问题映射为契约阻塞 |
| `auditExistingArticles` | 用原生文章契约体检存量页，只取 `error` 级问题 |
| `healExistingArticles` | 调用 `repairArticle`，分为 `repairs` 与 `drops` |

### `applyNativeOutput`

```js
await applyNativeOutput({
  repoRoot,
  report,
  docsDir,
  wikiPath = null,
  advanceBaseline = null,
  entryMode = 'keep',
  dryRun = false,
  noChanges = false,
  extraFiles = [],
  pruneRoots = [],
  deleteFiles = [],
  beforeCommit = null,
  deps = {},
})
```

关键参数说明：

| 参数 | 说明 |
| --- | --- |
| `repoRoot` | 仓库根绝对路径；缺失时直接 `not-writable` |
| `report` | `gateNativeOutput` 的返回值，必须提供 `writable`、`rendered` 和 `entry` |
| `docsDir` | 引擎 docs 目录，用于读取入口页正文 |
| `wikiPath` | JSDoc 中列出，默认 `<repoRoot>/.codewiki`；当前实现使用 `WIKI_DIR` 常量 |
| `advanceBaseline` | 覆盖 `report.canAdvanceBaseline`，用于测试与预览 |
| `entryMode` | 已有根入口时的处置：`keep`、`overwrite`、`skip` |
| `dryRun` | 只计算写集与判定，不写盘、不跑 `cw`、不提交 |
| `noChanges` | 由上层变化集判定；决定 `roundKind` |
| `extraFiles` | 与文章同事务落地的引擎状态文件 |
| `pruneRoots` | 受管状态目录；本轮未写到的文件会删除 |
| `deleteFiles` | 显式删除目标；通常由本模块的扫描函数计算得到 |
| `beforeCommit` | JSDoc 中列出；当前实现未在主流程中调用 |
| `deps` | 外部能力注入，见“依赖边界与注入” |

### `defaultRunCw`

`defaultRunCw(binary, cwd, args, timeoutMs = 120000)` 使用 `spawnSync`，设置 `windowsHide: true`，把 `status ?? -1` 归一为 `exitCode`，并识别 `ETIMEDOUT`。它只作为未注入 `deps.runCw` 时的安全默认；生产路径推荐注入 [index.js.md](index-js.md) 中的异步 `runCw`。

### 存量清理扫描器

`applyNativeOutput` 本身不调用这些扫描器；调用方先根据当前模块树和仓库状态计算 `deleteFiles`，再交给落地校验与事务执行。

| 扫描器 | 判据 | 返回重点 | 保守性 |
| --- | --- | --- | --- |
| `findOrphanPages` | `source_files` 非空且每个文件在仓库中都不存在 | `rel`、`sourceFiles`、`missing` | 只要一个源文件还存在就不判孤儿 |
| `findStaleModulePages` | 模块树非空；页名不匹配当前模块 slug；嵌套目录页一律视为旧产物 | `rel`、`moduleName`、`legacy: true` | 整仓模式 `module_tree={}` 直接返回空 |
| `findSupersededLegacyPages` | 页名不匹配当前模块；无 `fsoft_page`；`type === 'module'`；至少一个 `source_files` 被当前树认领 | `rel`、`moduleName`、`coveredSource` | 任一命中即可，避免要求新树完全重现旧划分 |
| `findDeprecatedConceptPages` | `.codewiki/concepts` 下所有 `.md`，排除本轮写集 | `rel`、`moduleName`、`legacy: true` | 不扫描 `learnings/` 与 `decisions/` |

`findStaleModulePages` 的范围最宽：`modules/` 被视为引擎专属产物目录，不承载人工维护内容；页名对不上当前模块树的存量页都会进入删除集。被删除页会通过 `notes` 点名，且原文仍保留在 git 历史中。

## 数据模型

```mermaid
flowchart LR
    A["引擎 docs 目录"] --> B["gateNativeOutput"]
    B --> C["report: rendered, entry, writable, canAdvanceBaseline"]
    C --> D["applyNativeOutput"]
    E["extraFiles"] --> D
    F["pruneRoots 与 deleteFiles"] --> D
    D --> G["仓库文件: .codewiki 与 CodeWiki.md"]
    D --> H["索引与基线: _index.md 与 _meta.yaml"]
    D --> I["git 提交"]
    D --> J["ApplyResult"]
    J --> K["面板与任务终态"]
```

`applyNativeOutput` 返回可 JSON 序列化的 `ApplyResult`：

| 字段 | 说明 |
| --- | --- |
| `version` | `APPLY_VERSION` |
| `startedAt` / `finishedAt` | ISO 时间戳 |
| `repoRoot` | 解析后的仓库根 |
| `outcome` | `done`、`partial` 或 `failed` |
| `ok` | 等价于 `outcome === 'done'` |
| `applied` | 是否视为已应用；`dryRun` 恒为 `false` |
| `written` / `unchangedFiles` | 实际写入与因内容等价跳过的文件 |
| `pruned` / `deleted` | 裁剪的过期状态文件与删除的页 |
| `entry` | 入口页处置：`keep`、`skip`、`write`、`overwrite` |
| `index` | `cw index` 结果、是否规范化、是否缺页、是否回滚 |
| `baseline` | 基线推进结果 |
| `commit` | 提交结果、sha、消息、文件清单与范围校验 |
| `rolledBack` | 是否发生过 pre-image 回滚 |
| `problems` | `APPLY_RESULT_KINDS` 中的问题列表 |
| `blockers` | 映射到契约词表的阻塞列表 |
| `notes` | 人类可读的过程记录 |
| `baselineAdvanced` | 基线是否真的由 `cw meta update` 推进 |
| `canAdvanceBaseline` | 兼容字段；`applied && baselineAdvanced` |
| `dryRun` | 仅预览时出现 |

若 `outcome === 'done'` 但 `blockers` 非空，会强制降级为 `partial`，防止把“文件到位了”洗成“变化已完全消化”。

## 组件交互

```mermaid
sequenceDiagram
    participant P as index.js
    participant G as quality-gate.js
    participant A as apply-plan.js
    participant F as 文件系统
    participant C as cw CLI
    participant R as git

    P->>G: gateNativeOutput(docsDir, repoRoot, baseline)
    G-->>P: report(rendered, entry, writable, canAdvanceBaseline)
    P->>A: applyNativeOutput(repoRoot, report, docsDir, deps)
    A->>F: 存量体检与 stale 判定
    A->>F: checkWriteTargets 与 checkDeleteTargets
    A->>F: capturePre(targets, pruneTargets, deleteTargets, _index.md, _meta.yaml)
    A->>C: cw init, 仅当 wiki 不存在
    A->>F: writeAll 写文章、入口、extraFiles 与修复页
    A->>F: 裁剪 pruneRoots 并删除 deleteTargets
    A->>C: cw index
    C-->>A: exitCode
    A->>F: 规范化 _index.md 链接头
    A->>F: 检查本轮文章是否都进入索引
    A->>C: cw meta update, 仅 normal 轮且允许推进
    C-->>A: exitCode
    A->>R: commitWikiArtifacts 或注入的 commit
    R-->>A: committed, sha, files
    A->>R: verifyCommitScope 或注入的 verifyCommit
    A-->>P: ApplyResult(outcome, blockers, notes)
```

## 失败语义

| 场景 | 处理 | 终态影响 |
| --- | --- | --- |
| 写集越界、空路径、绝对路径、`..` 上跳、坏内容、冲突重复 | 整批拒写 | `failed` |
| `_meta.yaml` 缺失且 `.codewiki/` 存在 | 拒绝自动初始化 | `failed` + `wiki-missing` |
| `cw init` 失败 | 回滚 | `failed` |
| 写盘、裁剪或删除失败 | 回滚全部 pre-image | `failed` |
| `cw index` 失败 | 回滚 | `failed` |
| `_index.md` 链接规范化失败 | 回滚 | `failed` |
| 索引缺页 | 回滚 | `failed` |
| `cw meta update` 失败 | 回滚 | `failed` |
| 提交失败 | 不回滚产物 | `partial` + `commit-failed` |
| 提交混入 wiki 外路径 | 不回滚产物 | `partial` + `commit-scope` |
| 裁决为 `partial` 但 `writable=true` | 照写但不算消化完 | `partial` + `gate-partial` |
| `report.writable=false` | 一字不写 | `failed` |
| `dryRun` | 不写盘、不索引、不提交 | `applied=false`，预览结果 |

## 使用示例

```js
import { applyNativeOutput, findOrphanPages, findStaleModulePages } from './lib/engine/apply-plan.js'

const deleteFiles = [
  ...findOrphanPages({ repoRoot, keepPages }).map((p) => p.rel),
  ...findStaleModulePages({ repoRoot, moduleTree, keepPages }).map((p) => p.rel),
]

const result = await applyNativeOutput({
  repoRoot,
  report,
  docsDir,
  extraFiles,
  pruneRoots,
  deleteFiles,
  deps: {
    runCw,
    commit: autoCommitWiki,
    jobId,
  },
})

if (!result.ok) {
  // 按 result.blockers 更新面板或任务终态
}
```

生产环境中请从 [index.js.md](index-js.md) 注入 `runCw` 与 `autoCommitWiki`，以保留异步取消、分支合并式提交和插件统一的日志语义；测试环境可以使用本模块的默认实现或桩函数。

## 相关文档

- 插件入口与生产依赖注入：[index.js.md](index-js.md)
- 质量门与产物契约：[root_5.md](root-5.md)
- 模块树、路径常量与阻塞契约：[root_2.md](root-2.md)
- 文章契约、解析与修复：[root_article.md](root-article.md)
- 变化集判定：[root_change_set.md](root-change-set.md)
- 引擎客户端：[root_engine_client.md](root-engine-client.md)
- 包级概览：[root.md](root.md)
