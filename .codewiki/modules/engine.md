---
title: CodeWiki 生成引擎流水线核心：契约、变更、协议与落地
type: module
source_files:
  - lib/article-contract.js
  - lib/article-repair.js
  - lib/change-set.js
  - lib/compiled-wiki.js
  - lib/engine/apply-plan.js
  - lib/engine/client.js
tags: []
generated_by: fsoft-native
fsoft_page: CodeWiki_Generation_Engine_Pipeline/engine.md
---
# CodeWiki 生成引擎流水线核心：契约、变更、协议与落地

本页是 `CodeWiki_Generation_Engine_Pipeline` 中 `engine` 子模块的文档，覆盖编译流水线中「前置变更采集 → 文章契约与修复 → Node ↔ Python 引擎协议 → 原生产物原子落地」这四个关键环节。它位于宿主插件（[Extension_UI,_Command_Controller,_and_Host_Integration](extension-ui-command-controller-and-host-integration.md)）与上游 FSoft 引擎平台（[Workspace_Search,_Quality,_and_Vendored_FSoft_Platform](workspace-search-quality-and-vendored-fsoft-platform.md)）之间，负责把「引擎吐出的一堆 Markdown」变成「可靠、可回滚、可推进基线的 wiki 仓库状态」。

同属流水线的其他部分见 [engine_2.md](engine-2.md)（结果契约、LLM 桥、环境锁、页面映射）、[engine_3.md](engine-3.md)（原生运行编排、状态、OpenAI 协议适配）、[engine_4.md](engine-4.md)（产物收集、进程树、校对、Python 入口）以及 [engine_5.md](engine-5.md)（质量门、工作区快照、搜索与索引）。总览见 [CodeWiki_Generation_Engine_Pipeline.md](codewiki-generation-engine-pipeline.md)。

## 设计主线

整个模块围绕三条硬不变量组织，全部源自真机事故复盘：

1. **变化不能丢**：`lib/change-set.js` 将 committed / staged / unstaged / untracked 四路改动收成一个规范化、可序列化的 `ChangeSet`；采集不全时显式给出 `state` 与 `fallback='full'`，绝不假装 clean。
2. **坏文章不能静默入库**：`lib/article-contract.js` 把「文章最低结构」收成纯函数闸口，由质量门（`quality-gate.js`）与落地器（`apply-plan.js`）共用同一套口径；`lib/article-repair.js` 负责「格式坏了但内容还在」的存量页修复，只有内容本身是模型输出泄漏时才判删。
3. **入库必须成立且原子**：`lib/engine/client.js` 以 JSON-lines 协议与 `result` 消息作为语义权威；`lib/engine/apply-plan.js` 以预快照 + 回滚保证「写集封闭、索引/基线失败即回滚、提交失败不回滚产物」。

## 架构总览

```mermaid
flowchart TB
  subgraph Host["宿主插件 index.js"]
    H1["变更采集与工作区快照"]
    H2["质量门 gateNativeOutput"]
    H3["阶段 4 编排 native-run"]
  end

  subgraph Core["本模块 engine"]
    CS["lib/change-set.js<br/>collectChangeSet"]
    CW["lib/compiled-wiki.js<br/>hasCompiledWiki"]
    AC["lib/article-contract.js<br/>inspectArticle / parseFrontmatter"]
    AR["lib/article-repair.js<br/>repairArticle / repairFences"]
    CL["lib/engine/client.js<br/>runEngine / createProtocolReader"]
    AP["lib/engine/apply-plan.js<br/>applyNativeOutput"]
  end

  subgraph EngineSide["引擎与产物侧"]
    PY["Python 引擎 entry.py"]
    GW["质量门 quality-gate.js"]
    OUT["产物 output.js / mapping.js"]
    CWCLI["cw index / cw meta update"]
    GIT["git commit"]
  end

  H1 --> CS
  CS --> H2
  CW --> H1
  H3 --> CL
  CL <-->|"JSON-lines 协议"| PY
  PY --> OUT
  OUT --> GW
  GW -->|"复用契约判据"| AC
  H2 -->|"report"| AP
  AP -->|"契约与存量体检"| AC
  AP -->|"修复存量坏页"| AR
  AP -->|"写盘 + 裁剪 + 删除"| CWCLI
  AP --> GIT
```

### 流水线阶段与数据形态

```mermaid
flowchart LR
  S1["四路 git 变更<br/>ChangeSet"] --> S2["工作区/快照输入"]
  S2 --> S3["Python 引擎生成<br/>docs/*.md + module_tree.json"]
  S3 --> S4["质量门 report<br/>rendered + defects + degradations"]
  S4 -->|"writable=true"| S5["applyNativeOutput"]
  S5 --> W["写盘：文章 + 入口 + 原始状态"]
  W --> I["cw index + 链接规范化 + 收录校验"]
  I --> B["cw meta update 基线推进"]
  B --> C["自动提交 + 提交范围反查"]
```

## 子模块与核心组件

### [engine_article_governance.md](engine-article-governance.md) — 文章契约、修复与已编译判定

- `lib/article-contract.js`：纯函数文章契约闸口。提供 `parseFrontmatter`、`parseYamlLite`、`extractSections`、`fencesBalanced`、`collectWikiLinks`、`stripCode`、`hasDuplicateFrontmatter`、`inspectArticle`，以及 `TYPE_BY_DIR`、`ROOT_TYPES`、`REQUIRED_SECTIONS`、`REQUIRED_FIELDS`、`SEVERITY`、`NATIVE_ARTICLE_OPTS` 等共享常量；辅助函数 `blank` 为 `stripCode` 生成等长空白占位。区分 `error`（拒写）与 `warning`（不拒写但阻止基线前移）两级严重度。
- `lib/article-repair.js`：存量页修复器。`repairArticle` 逐层处理外层 markdown 围栏、前言污染、未闭合 frontmatter、嵌套 `frontmatter:` 块、缺失必填字段与 `type` 与目录不符；`repairFences` 就地修代码围栏奇偶；`assemble` 负责拼回 `---\n<fm>\n---\n\n<body>\n`。文首命中 `LEAK_MARKERS`（模型提示/思考原文）时判 `drop`。
- `lib/compiled-wiki.js`：`hasCompiledWiki` 迭代遍历 `.codewiki/`，跳过 `_` 开头的隐藏项，以存在可见 `.md` 文章作为「已有编译 wiki」的判据；`isVisibleWikiPath` 与搜索侧口径共享。`CodeWiki.md` 单独存在不算已编译。

### [engine_change_tracking.md](engine-change-tracking.md) — 四路变更集采集

- `lib/change-set.js`：`collectChangeSet` 通过注入的 `execFile` 依次执行 `git rev-parse HEAD`、`cat-file -e`、`diff --name-status -M`（committed / staged / unstaged）与 `ls-files --others --exclude-standard`，经 `parseNameStatus`、`normChangePath`、`decodeGitPath` 归一后输出 `ChangeSet`。`isWikiProduct` 过滤 `.codewiki/` 产物；`CHANGE_SET_VERSION` 标识格式版本。

### [engine_protocol_client.md](engine-protocol-client.md) — Node ↔ Python 协议适配层

- `lib/engine/client.js`：`createProtocolReader` 按字节缓冲解析 JSON-lines，严格校验 `hello` / `progress` / `error` / `result` 与 `requestId`；`runEngine` 管理子进程生命周期、进度回调、超时、静默（心跳）检测、取消与结果宽限终止，最终归一成 `contract.js` 的 `EngineResult`。

### [engine_apply_plan.md](engine-apply-plan.md) — 原生产物原子落地器

- `lib/engine/apply-plan.js`：`applyNativeOutput` 是阶段 3 的核心入口，负责写集校验、pre-image 快照、写盘/裁剪/删除、`cw index`、链接规范化、索引收录校验、基线推进与自动提交。配套导出 `defaultRunCw`、`commitWikiArtifacts`、`verifyCommitScope`、`checkWriteTargets`、`checkDeleteTargets`、`toApplyBlockers`、`auditExistingArticles`、`healExistingArticles`、`findOrphanPages`、`findStaleModulePages`、`findSupersededLegacyPages`、`findDeprecatedConceptPages`、`isArticleProductPath`。

## 关键跨模块协作

```mermaid
sequenceDiagram
  participant Host as "index.js（宿主）"
  participant CS as "change-set.js"
  participant Client as "client.js"
  participant PY as "entry.py（Python 引擎）"
  participant Gate as "quality-gate.js"
  participant Apply as "apply-plan.js"
  participant CW as "cw CLI"

  Host->>CS: collectChangeSet(cwd, baseCommit)
  CS-->>Host: ChangeSet（四路改动 / fallback=full）
  Host->>Client: runEngine(action=generate/update)
  Client->>PY: spawn + 单行请求 JSON
  PY-->>Client: hello / progress / result（JSON-lines）
  Client-->>Host: EngineResult + protocolViolations
  Host->>Gate: gateNativeOutput(docsDir, ...)
  Gate->>Gate: renderArticle + inspectArticle（共用契约）
  Gate-->>Host: report（writable / rendered / blockers）
  Host->>Apply: applyNativeOutput(report, extraFiles, pruneRoots)
  Apply->>Apply: checkWriteTargets + capturePre
  Apply->>Apply: writeAll / prune / delete / healExistingArticles
  Apply->>CW: cw index
  Apply->>Apply: 规范化 _index.md + 校验收录
  Apply->>CW: cw meta update（仅 normal 轮）
  Apply->>Apply: commitWikiArtifacts + verifyCommitScope
  Apply-->>Host: ApplyResult（outcome / blockers / rolledBack）
```

- **与质量门的双闸门一致性**：`lib/article-contract.js` 的 `NATIVE_ARTICLE_OPTS` 由 `quality-gate.js` 的 `checkRendered` 与 `apply-plan.js` 的 `auditExistingArticles` 共同使用，`requiredSections: []`、`allowEmptySourceFiles: true`、`fsImpl: null`，避免「门说 defects=0、存量体检说坏」互相矛盾。
- **与结果契约的衔接**：`client.js` 产生的 `EngineResult` 由 [engine_2.md](engine-2.md) 的 `contract.js::validateEngineResult` / `normalizeBlocker` 校验，阻塞类型枚举也与 `apply-plan.js::toApplyBlockers` 共用 `BLOCKER_KINDS`。
- **与进程树与输出映射的衔接**：`client.js` 通过 [engine_4.md](engine-4.md) 的 `process-tree.js::terminateProcessTree` 整树终止引擎；`apply-plan.js` 引用 [engine_2.md](engine-2.md) 的 `mapping.js`（`WIKI_DIR`、`WIKI_ENTRY`、`WIKI_META_REL`、`WIKI_MODULES_REL`、`moduleSlug`）与 [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md](engine-5.md) 的 `git-paths.js`（`decodeGitPaths`、`withQuotepathOff`、`toPosix`）保证中文路径可审计。
- **运行时环境**：`package.json` 声明 `node >= 24.9.0`、`type: module`，依赖 `@deepseek-ai/schemastery` 与 `@vscode/ripgrep`；FSoft Python 引擎环境由 `tools/fsoft-engine/setup-env.sh` 准备，引擎版本锁定见 [engine_2.md](engine-2.md) 的 `manifest.js::doctor`。

## 落地轮次与失败语义速查

`applyNativeOutput` 将一次调用归为四种互斥轮次：

| 轮次 | 触发条件 | 写文章 | 推进基线 | 备注 |
| --- | --- | --- | --- | --- |
| `normal` | 有变化 | 是（仅 `defects === 0`） | 依 `report.canAdvanceBaseline` | 完整消费变化 |
| `normalize` | 无变化但有落地页与当前渲染规则不一致 | 是（全部页） | 否 | 修复旧规则死链 |
| `delete-only` | 无变化但有待删残骸/泄漏页 | 否 | 否 | 只删 + `cw index` |
| `idle` | 无变化也无事可做 | 否 | 否 | 短路，受 `dryRun` 约束 |

失败处置按不变量区分：写盘、`cw index`、索引规范化、索引收录校验或 `cw meta update` 失败时调用 `rollback()` 恢复 pre-image（含 `_index.md`、`_meta.yaml` 与被裁剪/删除的文件）；自动提交失败**不回滚**，只记 `commit-failed` 阻塞并将终态降为 `partial`。

## 子模块文档索引

| 页面 | 覆盖文件 | 核心职责 |
| --- | --- | --- |
| [engine_article_governance.md](engine-article-governance.md) | `lib/article-contract.js`、`lib/article-repair.js`、`lib/compiled-wiki.js` | 文章契约闸口、存量页修复、已编译 wiki 判定 |
| [engine_change_tracking.md](engine-change-tracking.md) | `lib/change-set.js` | 四路 git 变更采集与 `ChangeSet` 规范化 |
| [engine_protocol_client.md](engine-protocol-client.md) | `lib/engine/client.js` | JSON-lines 协议读取、子进程管理与结果归一 |
| [engine_apply_plan.md](engine-apply-plan.md) | `lib/engine/apply-plan.js` | 写集校验、原子落地、索引/基线/提交与残骸清理 |
