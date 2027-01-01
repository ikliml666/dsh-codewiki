---
title: 计划应用与 Wiki 文档维护：Wiki 卫生与原子落地
type: module
source_files:
  - lib/engine/apply-plan.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Engine_Execution,_Native_Runtime,_and_Validation/Engine_JavaScript_Runtime_Planning_and_Quality_Pipeline/Plan_Application_and_Wiki_Documentation_Maintenance/Plan_Application_and_Wiki_Documentation_Maintenance_wiki_hygiene.md
---
# 计划应用与 Wiki 文档维护：Wiki 卫生与原子落地

## 1. 模块定位与职责

本模块对应 `lib/engine/apply-plan.js`，是原生文档引擎流水线的**阶段 3：原生产物落地器**。它位于质量门裁决（`gateNativeOutput`，见 [质量门、校对与结果契约](quality-gate-proofreading-and-result-contract.md)）之后、产物真正写入仓库之前，负责把一次「可以入库」的裁决变成「确实成立」的仓库状态。

核心职责分为两条主线：

1. **原子落地**：文章 + 仓库根入口 + 引擎原始状态（模块树、元数据、依赖图、增量凭据）统一写盘 → `cw index` → `cw meta update` 推进基线 → 自动提交，并按不变量决定哪些步骤失败必须回滚。
2. **Wiki 卫生（存量清理）**：扫描并修复/删除库里不属于当前产物与当前模块树的残骸——孤儿页、过时模块页、被新树接手的旧页、下线的 `concepts/` 目录、存量坏页、受管状态目录中过期的文件——保证 `.codewiki/` 始终与源码树保持一致，不会因「只读本次产物」而永久积累死链和过期文档。

设计动机来自 0.14.0 的教训：把「写成几篇」当成「落地成立」，于是 1 篇成功 + 19 篇失败也报 `done`。裁决说「这批页可以入库」与「入库这件事真的成立了」之间隔着写盘、索引、基线、提交四道各会失败关口，本模块把每一道都变成可断言的事实。

## 2. 三条硬不变量与依赖注入

本模块唯一的验收标准是三条硬不变量：

| 编号 | 不变量 | 失败时的行为 |
| --- | --- | --- |
| 1 | **写集封闭**：只允许写 `.codewiki/` 子树与仓库根 `CodeWiki.md`；绝对路径、盘符、`..` 上跳、白名单外路径一律整批拒写 | 不跳过坏条目，而是整批拒写，避免制造「大部分成功」的半成品 |
| 2 | **索引/基线失败即回滚**：`cw index` 或 `cw meta update` 失败后磁盘必须回到应用前样子（旧文章写回、新建文件删除、`_index.md` 与 `_meta.yaml` 恢复 pre-image） | 全量逆序恢复 pre-image，避免「文章在、索引没有」或「文章在、基线已推进」的脏库永久不自愈 |
| 3 | **提交失败不回滚**：自动提交是「产物入库」最后一步，失败时文章本身仍然有效 | 记 `commit-failed` 阻塞并如实返回，终态至少 `partial`，绝不删掉有价值的文章 |

**依赖注入而非 import**：本模块刻意不 import `index.js`（插件主入口会连带拉起宿主服务与 webServer，单测就成了「为了测一个写盘函数启动整个插件」）。`runCw`、`commit`、`normalizeIndexLinks`、`verifyCommit`、`cwBinary`、`jobId` 全部由 `deps` 注入：

- 生产路径由 `index.js` 注入异步 `runCw` 与分支合并式 `autoCommitWiki`。
- 测试路径注入桩；默认自带同步 `defaultRunCw` 与 `commitWikiArtifacts`（安全边界逐条对齐 `autoCommitWiki`），因此「未注入提交器」不会退化成「只落盘不入库却报告 done」。

## 3. 架构与依赖关系

```mermaid
flowchart LR
  subgraph Upstream["上游裁决与契约"]
    G["quality-gate.js<br/>gateNativeOutput"]
    K["contract.js<br/>BLOCKER_KINDS"]
    M["mapping.js<br/>WIKI_DIR / WIKI_ENTRY / WIKI_META_REL / WIKI_MODULES_REL / moduleSlug"]
  end

  subgraph Foundation["共享基础库"]
    AC["article-contract.js<br/>parseFrontmatter / inspectArticle / NATIVE_ARTICLE_OPTS"]
    AR["article-repair.js<br/>repairArticle"]
    GP["git-paths.js<br/>decodeGitPaths / withQuotepathOff / toPosix"]
  end

  subgraph Main["lib/engine/apply-plan.js"]
    IN["applyNativeOutput<br/>事务编排"]
    VAL["checkTargetPath / checkWriteTargets<br/>checkDeleteTargets / collectPruneTargets"]
    HYG["Wiki 卫生扫描<br/>auditExistingArticles / healExistingArticles<br/>findOrphanPages / findStaleModulePages<br/>findSupersededLegacyPages / findDeprecatedConceptPages"]
    SNAP["capturePre / restorePre<br/>writeAll / pruneEmptyDirs"]
    IDX["findArticlesMissingFromIndex<br/>normalizeIndexLinksIn / entryBody"]
    GIT["commitWikiArtifacts / defaultVerifyCommit<br/>verifyCommitScope / defaultRunCw"]
    BLK["toApplyBlockers<br/>isArticleProductPath"]
  end

  subgraph External["外部命令与产出"]
    CW["cw init / cw index / cw meta update"]
    GITCMD["git add / commit / show / status"]
    DISK[".codewiki/ 与 CodeWiki.md"]
  end

  G -->|"report: rendered / entry / writable / canAdvanceBaseline"| IN
  K -->|"阻塞词表校验"| BLK
  M -->|"路径常量与模块 slug"| VAL
  M -->|"模块树 slug"| HYG
  AC --> HYG
  AC --> IDX
  AC --> GIT
  AR -->|"repair / drop"| HYG
  GP --> VAL
  GP --> GIT

  IN --> VAL
  IN --> HYG
  IN --> SNAP
  IN --> IDX
  IN --> GIT
  IN --> BLK
  SNAP --> DISK
  IDX --> CW
  GIT --> GITCMD
  IN -->|"deps.runCw / deps.commit 注入"| CW
```

相关模块分工见 [计划应用与 Wiki 文档维护](plan-application-and-wiki-documentation-maintenance.md)（映射与状态）、[质量门、校对与结果契约](quality-gate-proofreading-and-result-contract.md)（裁决与缺陷词表）、[引擎客户端生命周期与工作区快照](engine-client-lifecycle-and-workspace-snapshot.md)（`runCw` 与快照）、顶层库、产物、作业与路径助手（`article-contract` / `article-repair` / `git-paths`）。

## 4. 常量与机读词表

| 常量 | 值 / 内容 | 说明 |
| --- | --- | --- |
| `APPLY_VERSION` | `1` | 落地结果结构版本 |
| `APPLY_WRITE_ROOTS` | `[WIKI_DIR, WIKI_ENTRY]`（`.codewiki/`、`CodeWiki.md`） | 写集、删除集、裁剪根、提交范围共用的写集白名单 |
| `APPLY_STAGES` | `['write', 'index', 'baseline', 'commit']` | 落地阶段顺序，面板步骤条与日志按它对齐 |
| `APPLY_PROBLEM_KINDS` | `empty-target`、`absolute-target`、`escaping-target`、`out-of-scope`、`duplicate-target`、`bad-content` | 写集校验的原子问题类别，保留在 `write-failed` 的 detail 前缀里 |
| `APPLY_RESULT_KINDS` | `write-failed`、`index-failed`、`baseline-failed`、`commit-failed`、`commit-scope`、`not-writable`、`wiki-missing`、`gate-partial` | 落地结果问题类别，校验后进入 `problems` |

`toApplyBlockers(problems)` 将落地问题映射到契约 `BLOCKER_KINDS`，并在映射结果不在枚举内时抛错（契约测试会枚举全表，写错的 `kind` 会让面板与终态判定同时失明）：

| 落地问题类别 | 契约 blocker kind |
| --- | --- |
| `write-failed` | `quality-gate` |
| `index-failed` | `index-failed` |
| `baseline-failed` | `baseline-failed` |
| `commit-failed` | `commit-failed` |
| `commit-scope` | `commit-failed` |
| `not-writable` | `quality-gate` |
| `wiki-missing` | `index-failed` |
| `gate-partial` | `quality-gate` |

`done(patch)` 统一收口结果：`blockers = toApplyBlockers(problems)`，若 `outcome === 'done'` 但存在 blocker 则降级为 `partial`；`ok = outcome === 'done'`；`baselineAdvanced` 取自 `baseline?.advanced === true`（落地事实，不是许可），兼容字段 `canAdvanceBaseline = applied === true && baselineAdvanced`；最后补 `finishedAt`。

## 5. 写集封闭：同一把尺子

`checkTargetPath(original, { scopeLabel })` 是写集、删除集、裁剪根共用的纯函数判据，保证两侧判据永不对称走样（「写不许越界但删可以越界」靠肉眼极难发现，而删错比写错更不可逆）：

1. `toPosix(original).replace(/^\.\//, '')`，空串 → `empty-target`。
2. `path.isAbsolute` / `/^[a-zA-Z]:/` / 以 `/` 开头 → `absolute-target`。
3. `path.posix.normalize` 后等于 `..`、以 `../` 开头或包含 `/../` → `escaping-target`。
4. `APPLY_WRITE_ROOTS.some(root => norm === root || norm.startsWith(root + '/'))` 为假 → `out-of-scope`。
5. 通过则返回 `{ ok: true, norm }`。

```mermaid
flowchart TD
  S["原始路径 original"] --> A["toPosix 并去掉 ./ 前缀"]
  A --> B{"为空?"}
  B -->|是| P1["empty-target"]
  B -->|否| C{"绝对路径或盘符?"}
  C -->|是| P2["absolute-target"]
  C -->|否| D["path.posix.normalize"]
  D --> E{"上跳 .. ?"}
  E -->|是| P3["escaping-target"]
  E -->|否| F{"命中 APPLY_WRITE_ROOTS?"}
  F -->|否| P4["out-of-scope"]
  F -->|是| OK["规范化相对路径 norm"]

  subgraph SubW["checkWriteTargets"]
    W1["content 非字符串 → bad-content"] --> W2["重复 norm 且内容不同 → duplicate-target"]
    W2 --> W3["重复且内容相同 → 去重"]
  end
  subgraph SubDel["checkDeleteTargets"]
    D1["目标是目录 → out-of-scope"] --> D2["目标不存在 → 幂等忽略"]
  end
  OK --> SubW
  OK --> SubDel
```

- `checkWriteTargets(items)`：逐条校验路径、检查 `content` 为字符串、按规范化路径去重（内容相同视为无害重复投递，内容不同报 `duplicate-target`）。任一问题即 `ok: false`，**整批拒写**而不是跳过坏路径。
- `checkDeleteTargets(rels, { repoRoot })`：共用 `checkTargetPath` 但语义为删除，不要求 content；`repoRoot` 存在时用 `statSync` 拒绝目录目标（不允许隐式递归删目录，否则回滚粒度丢失）、不存在的文件幂等忽略；结果再与写集做差，写优先。
- `collectPruneTargets(repoRoot, pruneRoots, keepRels, problems)`：裁剪根同样先过 `checkTargetPath`，再列出该根下不在 `keepRels` 的文件。历史缺陷是仅做字符串前缀比对，`.codewiki/../src` 前缀命中 `.codewiki/` 而 `path.join` 解析到 `<repo>/src`，曾导致整棵源码目录被当成过期状态删除。非法裁剪根必须把问题写入 `problems`，不允许静默 `continue`。

## 6. 落地主流程 `applyNativeOutput`

### 6.1 参数与依赖

`applyNativeOutput({ repoRoot, report, docsDir, wikiPath, advanceBaseline, entryMode, dryRun, noChanges, extraFiles, pruneRoots, deleteFiles, beforeCommit, deps })` 接收 `gateNativeOutput` 的 `report` 及：

- `extraFiles`：引擎原始状态（模块树/元数据/依赖图/增量凭据，相对仓库根），与文章共用同一份 pre-image、同一次回滚、同一个自动提交；内容与磁盘等价的项跳过重写。
- `pruneRoots`：受管状态目录，写盘后删除其中「本次写集里没有」的文件。理由是受管状态是下一轮引擎的输入，必须保持「状态目录 == 上一轮引擎最终产物」，否则已删的页/图会在下一轮水合时复活。
- `entryMode`：`'keep'`（默认，保留人工入口）、`'overwrite'`、`'skip'`。
- `deps`：`{ runCw, commit, normalizeIndexLinks, verifyCommit, cwBinary, gitCommitMessage, jobId }`。`cwBinary` 默认 `process.env.DSH_CODEWIKI_CW ?? 'cw'`；打包清单见 构建、打包与配置（`package.json` 的 `files` 包含 `bin/cw.exe` 与 `bin/cw`）。

### 6.2 轮次枚举 `roundKind`

三个布尔标志散在五处组合判断既易产生非法态，又每加一种例外就要改五处。本模块将其收成四个互斥取值：

| `roundKind` | 触发条件 | 行为 |
| --- | --- | --- |
| `normal` | `noChanges === false` | 写文章 + 状态 + 入口，跑索引，按裁决/参数决定是否推进基线，自动提交 |
| `normalize` | `noChanges` 且 `findStaleLanded` 发现落地页与当前渲染规则不一致 | 全写渲染页（含 `defects > 0` 的旧规则产物），跑索引与提交，**不推进基线** |
| `delete-only` | `noChanges` 且无 stale 落地页，但 `deleteFiles` 非空 | 一件都不写，只删残骸 + 跑索引与提交，**不推进基线** |
| `idle` | 无变化也无事可做 | 整轮短路，跳过写盘、索引、基线与提交，`applied: !dryRun` |

`findStaleLanded(repoRoot, rendered)` 用 `sameContent`（行尾归一后逐字节比较）比对磁盘落地页与本次渲染结果；读不到（首次编译）按偏离处理。渲染规则（页名别名、跨页链接改写）改进后，同一份源页会渲染出不同正文，旧规则写下的落地页不重写就永远是错的（真机 `dsh-hindsight-on-demand` 的 363 条跨页链接曾因此一直指向改名前的旧页名）。`sameContent` 同时用于 `findStaleLanded` 与 `writeAll`，避免写入侧只比对 CRLF/LF 差异而制造无意义 diff。

### 6.3 主流程步骤

```mermaid
flowchart TD
  A["收集本轮写集与存量体检<br/>healExistingArticles"] --> B["dropRels 并入 deleteFiles"]
  B --> C{"计算 roundKind"}
  C -->|idle| IDLE["校验 writable<br/>短路返回 done<br/>applied = !dryRun"]
  C -->|normal / normalize / delete-only| D{"report.writable === true?"}
  D -->|否| NF["not-writable → failed"]
  D -->|是| E{"gate outcome !== done?"}
  E -->|是| EP["记 gate-partial<br/>照写但不算消化完"]
  E -->|否| F["收集 items: rendered + extraFiles + 入口 + heal.repairs"]
  EP --> F
  F --> G["checkWriteTargets"]
  G -->|失败| WF["整批拒写 → write-failed"]
  G -->|通过| H{"dryRun?"}
  H -->|是| DR["applied = false<br/>返回预览结果"]
  H -->|否| I["校验 pruneRoots 与 deleteFiles<br/>组装 watch 列表"]
  I --> J["capturePre 快照<br/>写集 + 裁剪 + 删除 + _index.md + _meta.yaml"]
  J --> K{"_meta.yaml 存在?"}
  K -->|否且 .codewiki 不存在| L["cw init"]
  K -->|否且 .codewiki 存在| WM["wiki-missing → failed<br/>拒绝猜修"]
  L -->|失败| RB1["rollback → wiki-missing"]
  L -->|成功| M["writeAll + 裁剪 + 删除 + pruneEmptyDirs"]
  K -->|是| M
  M -->|写盘异常| RB2["rollback → write-failed"]
  M --> N["runCw index"]
  N -->|exit != 0| RB3["rollback → index-failed"]
  N --> O["normalizeIndexLinksIn"]
  O -->|异常| RB4["rollback → index-failed"]
  O --> P["findArticlesMissingFromIndex 以 targets 为基准"]
  P -->|有缺页| RB5["rollback → index-failed"]
  P --> Q{"roundKind === normal<br/>且允许推进基线?"}
  Q -->|否| R["跳过基线推进<br/>记 note"]
  Q -->|是| S["runCw meta update"]
  S -->|exit != 0| RB6["rollback → baseline-failed"]
  S -->|成功| T["doCommit 自动提交"]
  R --> T
  T -->|committed| U["verifyCommitScope 反查范围"]
  T -->|noChanges| V["记 note"]
  T -->|其他失败| W["commit-failed<br/>不回滚产物"]
  U -->|范围越界| W2["commit-scope<br/>不回滚产物"]
  U -->|范围正常| X["合成终态 done / partial"]
  V --> X
  W --> X
  W2 --> X
```

关键细节：

- **无变化短路的两类例外**（`noChanges` 时）：一是 `deleteFiles` 非空（源码没变不等于库里没有残骸，只有落地器能带回滚、与索引同事务地删）；二是 `staleLanded` 非空（引擎报 `no_change` 只说明源码自基线未变，不说明库里的文章符合当前渲染规则）。`roundKind` 因此不能无条件短路，否则真机五仓验证里四个 `no_change` 轮一个残留页都清不掉。
- **存量体检在轮次判定之前**：判 `drop` 的页要进删除集，而删除集决定轮次（`idle` → `delete-only`）；若放在轮次之后，库里只剩泄漏页的仓库会永远停在 `idle`（真机 `Wxxy-CampusLogin` 曾因此 58 篇修好、3 篇泄漏页留着、基线推不动）。`healSkip` 同时包含本轮 `rendered` 页与 `deleteFiles`，避免给待删孤儿页补 frontmatter 使其被「写优先」摘出删除集。
- **`cw init` 前置**：`cw meta update` 要读 `.codewiki/_meta.yaml`；若不存在且 `.codewiki/` 也不存在则先跑 `cw init`，否则（有目录却缺 `_meta.yaml`）视为人工破坏的半截状态，报 `wiki-missing` 拒绝自动初始化。若整个 `.codewiki/` 是本次新建，`rollback()` 会连目录一起删掉，避免留下空壳目录。
- **写盘顺序**：`writeAll` 先落新文章与状态，再执行 `pruneTargets` 与 `deleteTargets`，最后 `pruneEmptyDirs`。顺序反了会让下一轮水合读到「新图 + 旧文章」这种从未存在过的组合。内容等价（行尾不计）的文件不重写，避免 mtime 抖动与空写触发假提交。
- **索引三道校验**：`cw index` 退出码为 0 → `_index.md` 链接头 `\` 规范成 `/`（失败按索引失败同等回滚，不允许吞错）→ `findArticlesMissingFromIndex(root, targets)` 检查文章是否真的被收录。
  - `cw index` 逐篇 `frontmatter::parse`，解析失败就静默 `continue` 且仍返回 0（例如 `title: 核心: 引擎` 被 serde_yaml 当成嵌套映射，索引只剩 `_No articles yet._`）。
  - 比对基准是**写集 `targets`** 而不是实际重写的 `written`，否则与磁盘仅行尾不同或完全相同的项会逃过校验，而「此前 frontmatter 已坏、所以索引里缺席」正是它们最常见的状态。
  - 只取 `[[` 到 `|` 或 `]` 之间的路径段；不能拿整条链接匹配，因为标题里可能出现 `]`（如 `数组下标 [i] 详解`），会造成合法文章被判缺页并整批回滚。
- **基线推进**：仅 `roundKind === 'normal'` 且 `report.canAdvanceBaseline === true`（或显式 `advanceBaseline === true`）时执行 `cw meta update`。失败即连文章一起回滚，避免「文章比基线新」导致下一轮重复消费。`delete-only` 与 `normalize` 两轮都不涉及源码变化消费，绝不推进基线。
- **终态兜底**：`committedOrNothingToDo = commitRes.committed === true || commitRes.noChanges === true`；若两者皆假且无 problems，兜底补 `commit-failed`，保证「未提交」永远不是 `done`。

### 6.4 主流程时序

```mermaid
sequenceDiagram
  participant Caller as "index.js / 调用方"
  participant Apply as "applyNativeOutput"
  participant Disk as "磁盘 .codewiki 与 CodeWiki.md"
  participant Cw as "cw 二进制"
  participant Git as "git"

  Caller->>Apply: "applyNativeOutput(report, extraFiles, pruneRoots, deps)"
  Apply->>Apply: "healExistingArticles 与 roundKind 判定"
  Apply->>Disk: "capturePre 读取现有文件内容"
  opt "_meta.yaml 不存在"
    Apply->>Cw: "cw init"
    Cw-->>Apply: "exitCode"
  end
  Apply->>Disk: "writeAll 写文章与状态"
  Apply->>Disk: "裁剪 pruneRoots 与删除 deleteTargets"
  Apply->>Cw: "cw index"
  Cw-->>Apply: "exitCode"
  Apply->>Disk: "normalizeIndexLinksIn 与 findArticlesMissingFromIndex"
  alt "索引失败或缺页"
    Apply->>Disk: "restorePre 逆序恢复"
    Apply-->>Caller: "outcome failed, rolledBack true"
  else "索引成立"
    opt "允许推进基线"
      Apply->>Cw: "cw meta update"
      Cw-->>Apply: "exitCode"
    end
    alt "基线失败"
      Apply->>Disk: "restorePre 逆序恢复"
      Apply-->>Caller: "outcome failed, rolledBack true"
    else "基线成立或跳过"
      Apply->>Git: "doCommit（默认 commitWikiArtifacts）"
      Git-->>Apply: "committed / sha / files"
      opt "提交成立"
        Apply->>Git: "verifyCommitScope → git show --first-parent"
      end
      Apply-->>Caller: "ApplyResult（done / partial，blockers）"
    end
  end
```

### 6.5 回滚策略与不变量落点

```mermaid
flowchart LR
  subgraph Fail["失败点"]
    F1["写盘异常"]
    F2["cw init 失败"]
    F3["cw index 失败"]
    F4["索引链接规范化失败"]
    F5["索引缺页"]
    F6["cw meta update 失败"]
    F7["自动提交失败"]
    F8["提交范围越界"]
  end
  subgraph Action["处置"]
    RB["rollback: restorePre 逆序恢复<br/>必要时删除新建的 .codewiki 目录"]
    NR["不回滚: 文章与索引/基线已生效"]
  end
  F1 --> RB
  F2 --> RB
  F3 --> RB
  F4 --> RB
  F5 --> RB
  F6 --> RB
  F7 --> NR
  F8 --> NR
```

`capturePre` 严格区分「读不到（`ENOENT`）」与「存在但不可读（`EBUSY`/`EPERM`）」，后者必须抛出，否则回滚时 `restorePre` 会把真实存在的文件 `unlinkSync` 删掉；`EISDIR` 例外（目录交由后续失败上报，不静默删数据）。`restorePre` 按 pre-image 逆序恢复，已有文件写回原内容，本次新建的文件删除，并汇总恢复失败的条目写入 `notes`。

## 7. Wiki 卫生：存量清理机制

质量门只体检**本次产物**里的页，而删除模块时 FSoft 可能返回 `full_fallback` + `pages_removed: []`，不会告诉我们哪篇该消失；聚类重构又会改名/合并模块，使旧页的 `source_files` 指向的文件全都还在。因此存量清理必须由落地层基于磁盘与当前模块树完成。

| 扫描器 | 判定口径 | 处置 |
| --- | --- | --- |
| `auditExistingArticles(repoRoot, skipRels)` | 遍历 `.codewiki/` 下所有非 `_` 开头的 `.md`（判的是相对 `.codewiki/` 的完整前缀），用 `inspectArticle(content, { ...NATIVE_ARTICLE_OPTS, articlePath: inner })`，只取 `error` 级。口径逐字对齐 `quality-gate.js` 的 `checkRendered`：`requiredSections: []`、`allowEmptySourceFiles`、不重复判 `source_files` 存在性 | 返回 `{rel, detail}`，供 `healExistingArticles` 处置 |
| `healExistingArticles(repoRoot, skipRels)` | 对每篇坏页调用 `repairArticle(text, inner)`（`inner` 为相对 wiki 根路径，供修复器推 `type`） | `action === 'repair'` → 并入写集与文章同批写盘、同批 `cw index`；`action === 'drop'`（正文是模型输出泄漏）→ 并入 `deleteFiles` |
| `findOrphanPages({ repoRoot, keepPages, modulesDir })` | 默认扫 `.codewiki/modules/*.md`；`source_files` 非空且**每一个**在仓库里都已不存在；frontmatter 缺失/坏掉的页不动（可能是人工页）；`keepPages` 排除 | 进 `deleteFiles`，判据刻意保守，宁可漏删不可误删 |
| `findStaleModulePages({ repoRoot, moduleTree, keepPages, modulesDir })` | `moduleTree` 为空（整仓模式）返回 `[]`；从树里递归收集 `moduleSlug(name)` 作为 `liveSlugs`；嵌套子目录里的页一律算残留（原生页永远 flat）；非嵌套且 `slug` 命中 `liveSlugs` 的页豁免；其余全部进删除集 | 进 `deleteFiles`，不再逐条证明「它像旧页」，而是「不是本轮写的就删」 |
| `findSupersededLegacyPages({ repoRoot, moduleTree, keepPages, modulesDir })` | `moduleTree` 非空；`slug` 不在 `liveSlugs`；无 `fsoft_page`；`type === 'module'`；`source_files` 至少一个被当前树 `components`（`相对路径::符号` 取 `::` 前路径）认领 | 进 `deleteFiles`，并在 `notes` 中点名被删页与 `coveredSource` 便于从 git 历史找回 |
| `findDeprecatedConceptPages(repoRoot, keepPages)` | `.codewiki/concepts/` 下全部 `.md`（写优先） | 整目录清理，不做逐页判断；`learnings/` 与 `decisions/` 不在自动清理范围 |
| `collectPruneTargets` | 受管状态目录 `pruneRoots` 下不在本次写集 `keepRels` 的文件 | 纳入 pre-image 后删除，保证「状态目录 == 上一轮引擎最终产物」 |

```mermaid
flowchart TD
  Start["存量模块页 rel"] --> Keep{"在 keepPages 中?"}
  Keep -->|是| Safe["保留：写优先"]
  Keep -->|否| FM["parseFrontmatter"]
  FM --> Live{"moduleTree 非空<br/>且 slug 命中 liveSlugs<br/>且非嵌套?"}
  Live -->|是| Safe
  Live -->|否| FSO{"有 fsoft_page?"}
  FSO -->|是| Native["findStaleModulePages<br/>→ 旧原生残骸，删除"]
  FSO -->|否| Src{"source_files 非空?"}
  Src -->|否| Manual["可能是人工页，不自动删"]
  Src -->|是| AllMissing{"全部文件都已不存在?"}
  AllMissing -->|是| Orphan["findOrphanPages → 孤儿页，删除"]
  AllMissing -->|否| Covered{"至少一个被当前树认领<br/>且 type === module?"}
  Covered -->|是| Superseded["findSupersededLegacyPages<br/>→ 已被接手的旧页，删除"]
  Covered -->|否| Other["不在自动删除范围"]

  subgraph Heal["存量坏页处置"]
    H1["auditExistingArticles 只取 error"] --> H2["repairArticle"]
    H2 -->|repair| H3["并入写集，同批 cw index"]
    H2 -->|drop| H4["并入 deleteFiles，原文见 git 历史"]
  end
```

卫生清理的几个关键设计理由：

- **为什么 `findStaleModulePages` 不再逐条证明「像旧页」**：真机上先后漏过三批——描述性 title（`apply_plan（阶段 3 落地器）`）、平铺在 `modules/` 根下（Wxxy-CampusHub 11 篇）、`source_files` 部分幸存（只有全部失效才算孤儿）。每多一条可证特征，就多一类旧页能绕过它。真机 `dsh-codewiki` 曾落地 92 页而树里只有 20 个模块，其余 72 页是历次重构的残骸，仍挂在 `_index.md` 上且正文链接大量 404。
- **为什么 `findCoveredSource` 取「任一命中」而不是「全部」**：模块拆分/合并后旧页往往留着几个新树不收录的附属文件（NOTICE、LICENSE、live 测试），要求全部覆盖等于要求新树一字不差重现旧划分，永远扫不到。
- **为什么存量坏页不再「只记账」**：`existing-bad-article` 原只进 `problems`，代价是基线永久不推进，真机五个仓库里六个都卡在此状态（最长落后 71 个提交）。处置顺序必须是「先修再删」：修复器保证改写后可过同一套契约，只有它明确判 `drop` 时才真删。
- **为什么写集优先**：本轮产物要写的页不进删除集、也不参与存量修复（`healSkip`），避免「写一遍再删掉」的自相矛盾，也避免给待删页补 frontmatter 让它从删除集里被摘出去。
- **为什么人工内容不在扫描范围**：`concepts/` 是 Node 通道遗留（从模块页全文再蒸馏「概念」，与模块页大面积重复且 `source_files` 指向已删的 `lib` 模块），用户明确要求不兼容旧产物；`learnings/` 与 `decisions/` 则属人工维护内容，自动删除是数据损失，需人工决定。

## 8. 提交器安全边界与范围反查

`commitWikiArtifacts(cwd, { jobId })` 是阶段 3 自带的小提交器，安全边界逐条对齐 `index.js` 的 `autoCommitWiki`（阶段 4 会注入分支合并式版本）：

1. 所有 git 调用统一经 `withQuotepathOff`（`-c core.quotepath=false`），路径清单再经 `decodeGitPaths` 兜底解码，保证中文模块名的合法产物不会被误判为「混进 wiki 之外的路径」。
2. 只对磁盘上存在的 `APPLY_WRITE_ROOTS` 操作（不存在的固定 pathspec 会让 `git add` 直接 fatal）。
3. 依次拒绝：非 git 仓库、无 HEAD、存在 `MERGE_HEAD`/`CHERRY_PICK_HEAD`、存在 `rebase-merge`/`rebase-apply` 目录（不能只看 `.git/REBASE_HEAD`，它在 rebase 结束后不会被删除）、目标路径有未解决冲突、目标被 `.gitignore` 忽略、已暂存无内容、未配置 `user.name`/`user.email`。
4. `git add -- .codewiki CodeWiki.md` 限定 pathspec，`git commit --no-verify -m message -- paths` 跳过仓库钩子（husky/lint-staged）；`errText` 优先提取 `^(error|fatal):` 行，避免 CRLF 警告把真正的 ACL 错误挤出 200 字截断窗口。
5. 提交信息中的文章数按 `isArticleProductPath`（`.codewiki/` 前缀 + `.md` 后缀 + 路径各段不以 `_` 开头）统计实际暂存的正式文章，避免把 `_index.md`、`_native-state/`、json/yaml 状态与入口混算成文章数。

`verifyCommitScope(repoRoot, sha, { allowExtra, files })` 把「命令带了 pathspec」升级为「提交里真的只有这两个路径」的可断言事实：

- `defaultVerifyCommit` 执行 `git show --name-only --pretty=format: --first-parent sha`。`--first-parent` 必需：自动提交走「主题分支提交 → merge 回原分支」，编译期间用户在原分支有提交时会合成真 merge commit，而 `git show --name-only` 对 merge commit 默认不输出与父提交的 diff，空清单会把越界检查洗白成 `ok`。
- 若 `files` 已由提交器返回则直接复用，省一次 `git` 调用；`allowExtra` 可追加允许路径。
- 越界记 `commit-scope`（契约 `commit-failed`），按不变量 3 不回滚产物，如实上报。

`defaultRunCw(binary, cwd, args, timeoutMs = 120000)` 使用 `spawnSync(..., { windowsHide: true })`，返回 `{ exitCode, stdout, stderr, timedOut }`，与 `index.js` 注入的异步 `runCw` 签名一致。

## 9. 典型失败场景与不变量保障

| 场景 | 根因 | 本模块处置 |
| --- | --- | --- |
| 写集含绝对路径 / `..` / 仓库源码路径 | 引擎 page 名映射不可信 | `checkWriteTargets` 整批拒写，`write-failed` 带 `[absolute-target]` 等原子类别 |
| `.codewiki/../src` 被当裁剪根 | 前缀字符串比较绕过白名单 | `collectPruneTargets` 复用 `checkTargetPath`，拒绝并上报 `prune-*` |
| `cw index` 返回 0 但索引缺页 | frontmatter 被 serde_yaml 静默跳过 | `findArticlesMissingFromIndex` 按 `targets` 比对，整批回滚，记 `index-failed` |
| Windows 上 `_index.md` 链接含 `\` | cw 写出 `\` 分隔符 | `normalizeIndexLinksIn` 规范链接头，失败按 `index-failed` 回滚 |
| `cw meta update` 失败 | 基线记账失败 | 连文章一起回滚，避免重复消费 |
| 自动提交失败 | 无 HEAD / 合并中 / 被 `.gitignore` 忽略 / 无 git 身份 | 记 `commit-failed`，终态至少 `partial`，**不回滚产物** |
| 中文页名被 git 转义 | `core.quotepath` 默认开启 | `withQuotepathOff` + `decodeGitPaths` 双层处理 |
| merge commit 下提交范围检查为空清单 | `git show --name-only` 默认行为 | 加 `--first-parent` 反查实际改动 |
| 存量坏页导致基线永不推进 | 旧门只记账不处置 | 先修再删，`repair` 并入写集、`drop` 并入删除集；基线由本轮消化情况决定 |
| `no_change` 轮残骸不清、死链不改 | 短路无条件生效 | `delete-only` 与 `normalize` 两个例外轮次，均不推进基线 |

## 10. 与相邻模块的协作

- **上游**：`quality-gate.js` 提供 `report`（`rendered`、`entry`、`writable`、`canAdvanceBaseline`、`outcome`）；`contract.js` 的 `BLOCKER_KINDS` 校验 `toApplyBlockers` 输出，详见 [质量门、校对与结果契约](quality-gate-proofreading-and-result-contract.md)。
- **同级**：`mapping.js` 提供路径常量与 `moduleSlug`，`native-state.js` 与 `techdocs.js` 负责状态/站点产物，详见 [计划应用与 Wiki 文档维护：映射与状态](plan-application-and-wiki-documentation-maintenance-mapping-and-state.md)。
- **下游 / 宿主**：`index.js` 注入异步 `runCw` 与分支合并式 `autoCommitWiki`，并通过 `extraFiles` 把引擎原始状态送入同一事务；`index.js` 的生命周期与 `cw` 配置见 [引擎客户端生命周期与工作区快照](engine-client-lifecycle-and-workspace-snapshot.md)。
- **共享库**：`article-contract.js` 的 `parseFrontmatter` / `inspectArticle` / `NATIVE_ARTICLE_OPTS`、`article-repair.js` 的 `repairArticle`、`git-paths.js` 的 `decodeGitPaths` / `withQuotepathOff` / `toPosix`，详见 顶层库、产物、作业与路径助手 及其子页。
- **运行时与构建**：`cw` 二进制由 `package.json` 的 `files` 随包分发（`bin/cw.exe`、`bin/cw`），可通过 `deps.cwBinary` 或环境变量 `DSH_CODEWIKI_CW` 覆盖；Python 原生引擎与探针工具见 [Python 引擎运行时](python-engine-runtime.md) 与 FSoft 引擎探针工具与夹具。
