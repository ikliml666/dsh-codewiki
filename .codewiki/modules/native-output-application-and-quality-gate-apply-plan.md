---
title: 原生输出落地器（`apply-plan.js` 阶段 3）
type: module
source_files:
  - lib/engine/apply-plan.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Production_and_FSoft_Engine_Runtime/FSoft_Engine_JS_Runtime/Native_Output_Application_and_Quality_Gate/Native_Output_Application_and_Quality_Gate_apply_plan.md
---
# 原生输出落地器（`apply-plan.js` 阶段 3）

## 简介与模块定位

`lib/engine/apply-plan.js` 是 FSoft 原生引擎产物进入仓库前的**落地器**。它位于质量门 `gateNativeOutput` 给出采用裁决（`report`）之后、产物真正写入 git 仓库之前，负责把一次编译裁决原子地转换为「写盘 → `cw index` → `cw meta update` 基线 → 自动提交」四个可失败步骤，并给出可机读的落地结果 `ApplyResult`。

之所以必须单独成层，是因为「这批页可以入库」与「入库这件事真的成立了」是两回事：写盘可能越界或权限不足、`cw index` 可能建不出索引、`cw meta update` 可能推进不了基线、自动提交可能未成立。0.14.0 的教训正是把「写成几篇」当成「成立」，于是 1 篇成功 + 19 篇失败仍报 `done`。

本页聚焦 `apply-plan.js`。采用裁决的形成与文章契约细节见 [原生输出质量门](native-output-application-and-quality-gate-quality-gate.md) 与 [文章与 Wiki 文档流水线](article-and-wiki-document-pipeline.md)；引擎入口、结果契约与输出收集见 [引擎入口、结果契约与输出](engine-entrypoint-result-contract-and-output.md)；`cw` 运行时与快照状态见 [原生运行时生命周期与快照状态](native-runtime-lifecycle-and-snapshot-state.md)；FSoft Python 侧见 [FSoft 引擎 Python 运行时](fsoft-engine-python-runtime.md)。

## 三条硬不变量（本模块唯一验收标准）

1. **写集封闭**：只允许写 `.codewiki/` 整棵子树与仓库根 `CodeWiki.md`（`APPLY_WRITE_ROOTS`）。绝对路径、盘符、`..` 上跳、白名单外路径一律**整批拒写**，而不是跳过坏条目——写集不完整时部分写入只会制造一份没人在意的半成品。
2. **索引/基线失败即回滚**：文章写盘之后 `cw index`、`_index.md` 链接规范化、`cw meta update` 任一步失败，磁盘必须回到应用前的样子（旧内容原样写回、新建文件删除、`_index.md` 与 `_meta.yaml` 恢复 pre-image，必要时连本次新建的 `.codewiki/` 目录一起删掉）。否则会留下「文章在、索引没有」或「文章在、基线已推进」的脏库，而脏库永远不会自愈。
3. **提交失败不回滚**：自动提交是产物入库的最后一步，它失败时文章本身是好的、有用的（与索引/基线相反——那两步失败表示产物还没被库接受）。因此只记 `commit-failed` 阻塞并如实返回，绝不因为提交失败删掉有价值的文章；并且「未提交」在任何分支下都不许是 `done`。

此外还有两条贯穿实现的原则：

- **写/删/裁剪同一把尺子**：`checkTargetPath` 同时服务于写集、删除集与受管状态裁剪根，避免两侧判据不对称导致「写不许越界但删可以越界」。删错比写错更不可逆。
- **依赖注入而不 import 主入口**：模块**不 import `index.js`**（那里是插件主入口，加载会连带拉起宿主服务与 webServer，单测就变成「为了测一个写盘函数启动整个插件」）。`runCw` / `commit` / `normalizeIndexLinks` / `verifyCommit` / `cwBinary` / `jobId` 均通过 `deps` 注入；生产由 `index.js` 注入自己的异步 `runCw` 与分支合并式 `autoCommitWiki`，测试注入桩。但默认并非「什么都不做」：`runCw` 默认 `defaultRunCw`（`spawnSync`），提交默认 `commitWikiArtifacts`（与 `autoCommitWiki` 同安全边界的直接提交器），以保证阶段 3 独立运行时产物仍能入库。

## 架构与依赖关系

```mermaid
flowchart TB
  subgraph Up["上游：裁决与编排"]
    G["quality-gate.js::gateNativeOutput<br/>产出 report"]
    IX["index.js 插件主入口<br/>注入 runCw / autoCommitWiki"]
  end

  subgraph Core["apply-plan.js（本模块）"]
    MAIN["applyNativeOutput<br/>主事务编排"]
    VAL["checkTargetPath / checkWriteTargets<br/>checkDeleteTargets / collectPruneTargets"]
    SNAP["capturePre / restorePre / rollback<br/>pre-image 与回滚"]
    HEAL["auditExistingArticles / healExistingArticles<br/>findStaleLanded / sameContent"]
    SCAN["findOrphanPages / findStaleModulePages<br/>findSupersededLegacyPages / findDeprecatedConceptPages"]
    CW["defaultRunCw / normalizeIndexLinksIn<br/>findArticlesMissingFromIndex"]
    GIT["commitWikiArtifacts / verifyCommitScope<br/>defaultVerifyCommit"]
    MAP["toApplyBlockers / isArticleProductPath"]
  end

  subgraph Dep["静态 import 的底层模块"]
    MAPPING["mapping.js<br/>WIKI_DIR / WIKI_ENTRY / WIKI_META_REL<br/>WIKI_MODULES_REL / moduleSlug"]
    CONTRACT["contract.js<br/>BLOCKER_KINDS"]
    AC["article-contract.js<br/>parseFrontmatter / inspectArticle / NATIVE_ARTICLE_OPTS"]
    AR["article-repair.js<br/>repairArticle"]
    GP["git-paths.js<br/>decodeGitPaths / withQuotepathOff / toPosix"]
  end

  subgraph Ext["外部进程与磁盘"]
    CWBIN["cw 二进制<br/>init / index / meta update"]
    GITBIN["git 二进制<br/>提交与提交范围反查"]
    DISK[".codewiki/ 与 CodeWiki.md"]
  end

  G -->|report| MAIN
  IX -.->|deps 注入| MAIN
  MAIN --> VAL
  MAIN --> SNAP
  MAIN --> HEAL
  MAIN --> SCAN
  MAIN --> CW
  MAIN --> GIT
  MAIN --> MAP
  VAL --> GP
  SNAP --> DISK
  CW --> CWBIN
  GIT --> GITBIN
  HEAL --> DISK
  SCAN --> DISK
  VAL --> MAPPING
  MAP --> CONTRACT
  HEAL --> AC
  HEAL --> AR
  GIT --> GP
```

模块导入清单（均在文件头 `import`）：

| 依赖 | 用途 |
| --- | --- |
| `./mapping.js` | `WIKI_DIR`（`.codewiki`）、`WIKI_ENTRY`（`CodeWiki.md`）、`WIKI_META_REL`（`.codewiki/_meta.yaml`）、`WIKI_MODULES_REL`（`.codewiki/modules`）、`moduleSlug` |
| `./contract.js` | `BLOCKER_KINDS`，用于 `toApplyBlockers` 的枚举校验 |
| `../article-contract.js` | `parseFrontmatter`、`inspectArticle`、`NATIVE_ARTICLE_OPTS` |
| `../article-repair.js` | `repairArticle`，用于存量坏页「先修再删」 |
| `../git-paths.js` | `decodeGitPaths`、`withQuotepathOff`、`toPosix` |
| `node:fs` / `node:path` / `node:child_process` | 文件系统、路径规范化与 `spawnSync` |

关于 `NATIVE_ARTICLE_OPTS` 的由来与共用口径见 [文章与 Wiki 文档流水线](article-and-wiki-document-pipeline.md)。`cw` 的索引/基线命令与原生状态文件约定见 [原生运行时生命周期与快照状态](native-runtime-lifecycle-and-snapshot-state.md)。

## 常量与机读词表

| 常量 | 值 | 说明 |
| --- | --- | --- |
| `APPLY_VERSION` | `1` | `ApplyResult.version`，落地结果版本 |
| `APPLY_WRITE_ROOTS` | `['.codewiki', 'CodeWiki.md']` | 写集、删除集、裁剪根、提交安全边界共用的白名单 |
| `APPLY_STAGES` | `['write', 'index', 'baseline', 'commit']` | 落地阶段推进顺序，面板步骤条与日志按它对齐 |
| `APPLY_PROBLEM_KINDS` | `empty-target`、`absolute-target`、`escaping-target`、`out-of-scope`、`duplicate-target`、`bad-content` | 写集校验原子问题类别，新增只允许追加 |
| `APPLY_RESULT_KINDS` | `write-failed`、`index-failed`、`baseline-failed`、`commit-failed`、`commit-scope`、`not-writable`、`wiki-missing`、`gate-partial` | 落地结果问题类别，由 `pushProblem` 校验登记 |

`APPLY_RESULT_KINDS` 中前三类对应不变量 2 的回滚点；`commit-failed` 与 `commit-scope` 对应不变量 3（不回滚、如实上报）；`gate-partial` 用于把「裁决是 partial 但 `writable=true`」这一事实保留到终态，落地器**不许**把 gate 的 partial 洗成 done。

## 公开 API 总览

| 导出 | 类别 | 职责 |
| --- | --- | --- |
| `applyNativeOutput(o)` | 主流程 | 执行完整落地事务，返回可 JSON 序列化的 `ApplyResult` |
| `defaultRunCw(binary, cwd, args, timeoutMs)` | 默认依赖 | 同步 `spawnSync` 调用 `cw`，返回 `{exitCode, stdout, stderr, timedOut}` |
| `checkWriteTargets(items)` | 纯校验 | 写集路径与内容校验、同路径同内容去重 |
| `checkDeleteTargets(rels, {repoRoot})` | 纯校验 | 删除集白名单校验、目录目标拒绝、不存在目标幂等忽略 |
| `verifyCommitScope(repoRoot, sha, {allowExtra, files})` | 提交验收 | 反查提交实际路径是否只落在白名单内 |
| `commitWikiArtifacts(cwd, {jobId})` | 内置提交器 | 只提交 `.codewiki/` 与 `CodeWiki.md` 的直接提交器 |
| `toApplyBlockers(problems)` | 契约转换 | 落地问题 → `BLOCKER_KINDS`，非法 kind 抛错 |
| `isArticleProductPath(relPath)` | 判定 | 是否为 `.codewiki/` 下非 `_` 段的正式文章 `.md` |
| `auditExistingArticles(repoRoot, skipRels)` | 存量体检 | 扫描非本轮产物中的 error 级坏页 |
| `healExistingArticles(repoRoot, skipRels)` | 存量治理 | 对坏页先修（`repairArticle`）再判删（模型输出泄漏） |
| `findOrphanPages({repoRoot, keepPages, modulesDir})` | 残留扫描 | `source_files` 全部失效的孤儿页 |
| `findStaleModulePages({repoRoot, moduleTree, keepPages, modulesDir})` | 残留扫描 | 页名对不上当前模块树的存量模块页 |
| `findSupersededLegacyPages({repoRoot, moduleTree, keepPages, modulesDir})` | 残留扫描 | 源码已被当前树接手但无 `fsoft_page` 的旧页 |
| `findDeprecatedConceptPages(repoRoot, keepPages)` | 残留扫描 | 已整体下线的 `.codewiki/concepts/` 目录页 |

## 写集、删除集与裁剪的边界校验

### 统一判据 `checkTargetPath`

将原始目标归一为「规范化相对路径」或一条问题，顺序固定为：

1. `toPosix(original).replace(/^\.\//, '')` 后为空 → `empty-target`；
2. `path.isAbsolute(original)`、盘符 `/^[a-zA-Z]:/` 或以 `/` 开头 → `absolute-target`；
3. `path.posix.normalize` 等于 `..`、以 `../` 开头或包含 `/../` → `escaping-target`；
4. 不在 `APPLY_WRITE_ROOTS`（完全相等或以 `${root}/` 开头）→ `out-of-scope`。

`scopeLabel` 只影响文案（「写集」/「删除集」/「裁剪根」），判据完全一致。

### `checkWriteTargets` 与 `checkDeleteTargets`

- 写集额外要求 `content` 为字符串，否则 `bad-content`；同路径重复时内容相同视为无害去重，内容不同记 `duplicate-target`（保留哪一份都是猜）。任何问题都导致整批拒写。
- 删除集不要求 `content`，且当传入 `repoRoot` 时会 `statSync` 拒绝把目录当删除目标（目录语义必须显式列出其中文件，以保住回滚粒度）；目标不存在时幂等忽略。同时禁止写集与删除集包含同一路径（写优先）。

### `collectPruneTargets` 与 `pruneEmptyDirs`

`pruneRoots` 是相对仓库根的受管状态目录清单。**必须删而不是留着不动**：受管状态目录是下一轮引擎的输入，上一轮有、本轮引擎删掉的文章若留在状态里，下一轮水合会把它原样搬回 docs，造成已删页复活、旧依赖图覆盖新图。裁剪根先过 `checkTargetPath`（历史上这里只做字符串前缀匹配，`.codewiki/../src` 前缀命中 `.codewiki/` 却解析成 `<repo>/src`，导致整棵源码目录被当过期状态删掉），非法裁剪根通过 `problems` 上报而非静默跳过。裁剪与删除后调用 `pruneEmptyDirs` 自底向上收掉变空的目录。

## 主流程 `applyNativeOutput`

### 输入与轮次枚举

主入口签名：

```js
applyNativeOutput({
  repoRoot, report, docsDir = null, wikiPath = null,
  advanceBaseline = null, entryMode = 'keep', dryRun = false,
  noChanges = false, extraFiles = [], pruneRoots = [],
  deleteFiles = [], beforeCommit = null, deps = {},
})
```

- `report`：`gateNativeOutput` 的返回值，要求 `writable === true` 才落盘。
- `extraFiles`：引擎原始状态（模块树 / 元数据 / 依赖图 / 增量凭据），相对仓库根。与文章共用同一份 pre-image、同一次回滚、同一个自动提交——这就是「原始图/模块树/metadata/update_record 与文章同事务」的实现方式。
- `entryMode`：`keep`（已有 `CodeWiki.md` 时保留人工入口）、`overwrite`、`skip`。入口正文由 `entryBody` 剥掉产物可能自带的 frontmatter。
- `deps`：`{ runCw, commit, normalizeIndexLinks, verifyCommit, cwBinary, gitCommitMessage, jobId }`。`cwBinary` 默认 `process.env.DSH_CODEWIKI_CW ?? 'cw'`。

轮次由四个互斥取值收口（早先是三个布尔散在五处组合判断，存在非法组合态）：

| `roundKind` | 触发条件 | 写文章 | 写状态/入口 | 删除 | 索引 | 推进基线 |
| --- | --- | --- | --- | --- | --- | --- |
| `normal` | `noChanges === false` | 只写 `defects === 0` 的页 | 是 | 裁剪/删除集 | 是 | 按 `canAdvanceBaseline` |
| `normalize` | `noChanges` 且有落地页与当前渲染规则不一致（`findStaleLanded`） | 写全部页（含缺陷页） | 是 | 裁剪/删除集 | 是 | 否 |
| `delete-only` | `noChanges` 且 `deleteFiles` 非空 | 否 | 否 | 是 | 是 | 否 |
| `idle` | 无变化也无事可做 | 否 | 否 | 否 | 跳过 | 跳过 |

无变化短路并非无条件：有残留页要清、或有落地页因渲染规则改进而过期时都必须例外处理；同时 `idle` 轮仍受 `dryRun` 约束（预览不落盘，`applied` 恒 `false`），且仍受 `report.writable === true` 约束。存量体检安排在轮次判定**之前**：判 `drop` 的页并入 `deleteFiles`，因此「库里只剩泄漏页」的仓库会从 `idle` 变为 `delete-only`，不会永远停在 `idle` 只记账不删页。

### 完整流程

```mermaid
flowchart TD
  A["applyNativeOutput 入口<br/>初始化 base / problems / notes"] --> B{"repoRoot 存在?"}
  B -- 否 --> Z1["not-writable<br/>outcome=failed"]
  B -- 是 --> C["staleLanded = findStaleLanded<br/>heal = healExistingArticles<br/>drop 页并入 deleteFiles"]
  C --> D{"roundKind"}
  D -- idle --> I1["notes 记录体检结论<br/>applied=!dryRun<br/>outcome=done"]
  D -- normalize / delete-only / normal --> E{"report.writable === true?"}
  E -- 否 --> Z2["not-writable<br/>outcome=failed"]
  E -- 是 --> F["gate outcome != done 时<br/>记 gate-partial 但不拒写"]
  F --> G["收集写集 items<br/>rendered 文章 + extraFiles + CodeWiki.md + heal.repairs"]
  G --> H{"checkWriteTargets 通过?"}
  H -- 否 --> Z3["write-failed 汇总<br/>整批拒写"]
  H -- 是 --> P{"dryRun?"}
  P -- 是 --> I2["applied=false 预览<br/>written 为空"]
  P -- 否 --> Q["collectPruneTargets + checkDeleteTargets<br/>构造 watch 清单并 capturePre"]
  Q --> R{".codewiki/_meta.yaml 存在?"}
  R -- "不存在且 .codewiki/ 已存在" --> Z4["wiki-missing<br/>拒绝自动初始化"]
  R -- "不存在且 .codewiki/ 不存在" --> S["runCw cw init<br/>失败则 rollback"]
  R -- "存在" --> T["writeAll 写盘<br/>再执行裁剪与删除 + pruneEmptyDirs"]
  S --> T
  T -- 抛错 --> RB["rollback 恢复 pre-image<br/>write-failed"]
  T -- 成功 --> U["runCw cw index<br/>+ normalizeIndexLinksIn"]
  U -- exitCode 非 0 或规范化抛错 --> RB2["rollback<br/>index-failed"]
  U -- 成功 --> V["findArticlesMissingFromIndex<br/>比对 targets 而非 written"]
  V -- 有缺页 --> RB3["rollback<br/>index-failed 缺页"]
  V -- 无缺页 --> W{"roundKind === normal<br/>且应推进基线?"}
  W -- 是 --> X["runCw cw meta update<br/>失败则 rollback / baseline-failed"]
  W -- 否 --> Y["doCommit 自动提交<br/>失败不回滚"]
  X --> Y
  Y --> M{"commit.committed?"}
  M -- 是 --> N["verifyCommitScope 反查提交范围<br/>越界记 commit-scope"]
  M -- noChanges --> O["仅记 note"]
  M -- 其他失败 --> L["commit-failed 阻塞<br/>保留产物"]
  N --> END["done() 汇总 blockers<br/>有 blocker 则 partial"]
  O --> END
  L --> END
```

### 七步事务语义

1. **裁决检查**：`report.writable !== true` 直接 `not-writable` 失败，一个字都不写。`report.outcome !== 'done'` 但 `writable === true` 时（能力降级、存量未重编译、部分页 skip 等合法「能写一部分」状态）照写，同时记 `gate-partial`，保证终态不洗白为 `done`。
2. **写集收集**：正常轮按 `r.defects` 过滤（`Number(r.defects) > 0` 跳过），规范化轮全写；`extraFiles` 与文章同批；入口页缺失则 `not-writable` 失败，入口不可读或除 frontmatter 外无正文则 `write-failed`；`heal.repairs` 与文章同批写入，确保修好的页进入同一次 `cw index`。`writeAll` 使用 `sameContent`（忽略 CRLF/LF 差异）跳过内容等价的文件，避免 mtime 抖动与假提交。
3. **pre-image 与初始化**：`watch` 覆盖写集、裁剪目标、删除目标、`.codewiki/_index.md`、`.codewiki/_meta.yaml`。`capturePre` 区分 `ENOENT`/`EISDIR` 与 `EBUSY`/`EPERM`——「读不到」不能记成「不存在」，否则回滚会 `unlinkSync` 删掉真实存在的文件。若 `_meta.yaml` 不存在：`.codewiki/` 也不存在时先 `cw init`（`cw meta update` 要读 `_meta.yaml`，新仓库首次编译若跳过 init 必然基线失败并整批回滚）；若 `.codewiki/` 存在却缺 `_meta.yaml`，判为人工破坏的半截状态，记 `wiki-missing` 拒绝自动初始化。
4. **写盘、裁剪、删除**：先 `writeAll`，再按序执行过期状态裁剪、孤儿页删除与空目录清理；任何抛错触发 `rollback()`。若整个 `.codewiki/` 是本次才出现的，回滚时连目录一起 `rmSync`，避免留下「有 wiki 但没文章」的空壳。
5. **索引与缺页校验**：`cw index` 返回非 0 → 回滚；`normalizeIndexLinksIn` 把 `_index.md` 中 `[[link|title]]` 链接头的 `\` 规范成 `/`，读失败除 `ENOENT` 外抛错、写失败按索引失败同等回滚（同一篇文章两种路径写法等于索引不可信）。随后 `findArticlesMissingFromIndex` 比对**本轮 `targets`**（不是 `written`）与 `_index.md` 的 `[[target|title]]` 链接头：`cw index` 对 frontmatter 解析失败的页是静默 `continue` 且仍返回 exit 0，所以只查退出码会漏掉「缺页静默成功」；链接头只取 `[[` 后到 `|`/`]` 之间的部分，以兼容标题中含 `]` 的情况，并跳过 `_` 开头的文件和目录段。
6. **基线推进**：只有 `roundKind === 'normal'` 且 `canAdvanceBaseline === true`（或显式 `advanceBaseline: true`）时执行 `cw meta update`；失败连文章一起回滚，避免「文章比基线新」导致下一轮重复消费。`delete-only` 与 `normalize` 两轮不推进基线——它们都没有消费新的源码变化。
7. **自动提交与作用域反查**：默认走 `commitWikiArtifacts`，生产可注入 `autoCommitWiki`。提交成立后调用 `deps.verifyCommit` 或 `verifyCommitScope` 反查实际提交路径；`commit-failed` 与 `commit-scope` 都不回滚产物，但终态至少 `partial`。最终 `committedOrNothingToDo = committed === true || noChanges === true`；若既未提交又非空改动兜底补 `commit-failed`，杜绝「未提交却 done」。

### 事务与回滚时序

```mermaid
sequenceDiagram
  participant Caller as 上层调用方 index.js
  participant Apply as applyNativeOutput
  participant FS as 仓库磁盘
  participant CW as cw 二进制
  participant Git as git 二进制

  Caller->>Apply: applyNativeOutput(report, extraFiles, deps)
  Apply->>FS: capturePre(写集 + 裁剪/删除目标 + _index.md + _meta.yaml)
  opt _meta.yaml 不存在且 .codewiki/ 不存在
    Apply->>CW: cw init
    CW-->>Apply: exitCode
  end
  Apply->>FS: writeAll(targets) / 裁剪 / 删除 / pruneEmptyDirs
  Apply->>CW: cw index
  CW-->>Apply: exitCode
  Apply->>FS: normalizeIndexLinksIn + findArticlesMissingFromIndex(root, targets)
  alt 索引失败 / 规范化失败 / 缺页
    Apply->>FS: restorePre(逆序恢复 + 必要时删 .codewiki/)
    Apply-->>Caller: outcome=failed, rolledBack=true, index-failed
  else 索引通过
    opt 应推进基线
      Apply->>CW: cw meta update
      alt 基线失败
        Apply->>FS: restorePre 全量回滚
        Apply-->>Caller: outcome=failed, rolledBack=true, baseline-failed
      end
    end
    Apply->>Git: commitWikiArtifacts 或注入的 autoCommitWiki
    Git-->>Apply: committed / sha / files / noChanges / reason
    opt 提交成立
      Apply->>Git: git show --name-only --first-parent sha
      Git-->>Apply: 实际路径清单
      Apply->>Apply: verifyCommitScope 判定 commit-scope
    end
    Apply-->>Caller: ApplyResult(done 或 partial, blockers)
  end
```

## 内置提交器与提交范围反查

### `commitWikiArtifacts`

与 `index.js::autoCommitWiki` 安全边界逐条对齐、但实现更小（直接提交、不建主题分支；分支合并式由阶段 4 注入 `autoCommitWiki` 承担）：

- 只对磁盘上存在的 `APPLY_WRITE_ROOTS` 操作，避免 `git add` 对不存在路径 fatal。
- 所有 git 调用统一加 `-c core.quotepath=false`（`withQuotepathOff`），保证中文模块名的路径清单不被八进制转义；读回清单再兜一层 `decodeGitPaths`。
- `errText` 优先抽取 `^(error|fatal):` 行，避免 `git add` 因 Windows ACL 报 exit 128 时真正的错误被 CRLF 警告挤掉。
- 拒绝条件：非 git 仓库、无 HEAD、`MERGE_HEAD`/`CHERRY_PICK_HEAD`、`.git/rebase-merge` 或 `.git/rebase-apply` 存在（不用 `REBASE_HEAD`，它在 rebase 结束后不会删除）、目标路径有未解决冲突、路径被 `.gitignore` 忽略、缺少 `user.name`/`user.email`。
- 检查 `status --porcelain` 与 `diff --cached --name-only`（均为 pathspec 限定），按 `isArticleProductPath` 统计正式文章数生成 `docs(wiki): 更新 CodeWiki 编译产物（...）` 提交消息；`git commit --no-verify` 不跑仓库钩子，返回 `{committed, sha, message, files}`。不 amend、不 push。

### `verifyCommitScope` 与 `defaultVerifyCommit`

命令带了 pathspec 与提交里真的只有这两个路径是两件事（仓库钩子、并发暂存、`.gitignore` 变化都可能跑偏）。`verifyCommitScope` 用 `git show --name-only --pretty=format: --first-parent sha` 反查实际提交内容：

- `--first-parent` 是必须的：自动提交采用「主题分支提交 → merge 回原分支」，若编译期间用户在原分支有提交会合成真 merge commit，而 `git show --name-only` 默认不输出相对父提交的 diff，空清单会把越界检查洗白成 ok。
- 解码后的路径逐条按 `APPLY_WRITE_ROOTS` + `allowExtra` 判定，越界路径进 `unexpected` 并生成 `commit-scope` 阻塞与 `reason`。
- `files` 参数可直接传入已取到的清单以省一次 git 调用。

## 存量治理与残留页扫描

落地层负责的不只是本轮写集，还包括「库里躺着的」坏页与残骸。原因是 `cw index` 会递归收录 `.codewiki/` 下所有非 `_` 开头的 `.md`，而 gate 只体检本轮 `mapped.articles`。

```mermaid
flowchart TD
  S["存量模块页与文章"] --> A["auditExistingArticles<br/>用 NATIVE_ARTICLE_OPTS + inspectArticle<br/>只取 error 级，跳过本轮裁决页"]
  A --> H["healExistingArticles → repairArticle"]
  H -- action=repair --> R["并入写集同批写入<br/>同一次 cw index"]
  H -- action=drop --> D["并入 deleteFiles<br/>模型输出泄漏，原文留 git 历史"]
  S --> O["findOrphanPages<br/>source_files 非空且全部失效<br/>跳过 keepPages"]
  S --> M["findStaleModulePages<br/>moduleTree 非空 + 页名不在 liveSlugs<br/>或嵌套目录里的页"]
  S --> L["findSupersededLegacyPages<br/>无 fsoft_page + type=module<br/>且至少一个 source_file 被当前树认领"]
  S --> C["findDeprecatedConceptPages<br/>.codewiki/concepts/ 整体下线"]
  O --> DEL["删除集：checkDeleteTargets<br/>纳入 pre-image 与同一自动提交"]
  M --> DEL
  L --> DEL
  C --> DEL
```

| 函数 | 判据与保守性设计 |
| --- | --- |
| `auditExistingArticles` | 与 quality-gate 的 `checkRendered` 逐字对齐：`NATIVE_ARTICLE_OPTS`（`requiredSections: []`、`allowEmptySourceFiles: true`、`fsImpl: null`），只取 `error` 级；`skipRels` 排除本轮已判过的页避免同一缺陷翻倍。扫描跳过相对 `.codewiki/` 完整路径以 `_` 开头的页（与 `cw index` 一致），因此 `modules/_draft.md` 这类页仍会被扫到。 |
| `healExistingArticles` | 顺序必须「先修再删」：`repairArticle` 保证改写后可过同一套契约，只有明确判 `drop`（正文为空或文首混进模型输出）才真删。存量坏页此前只记账导致基线永久不推进（真机五仓中六仓卡住、最长落后 71 个提交）。 |
| `findOrphanPages` | 默认扫 `.codewiki/modules`，`source_files` 为空跳过（whole-repository 模式没有归属证据，不等于全部失效）；只要仍有一个文件存在就不是孤儿；frontmatter 坏掉的人工页不动。 |
| `findStaleModulePages` | 聚类重构后旧页的 `source_files` 可能全都还在，只是不再归属任何模块。当 `moduleTree` 非空时，非 `keepPages` 且（页名不在当前树所有 `moduleSlug` 中，或落在嵌套目录）即视为残留；`modules/` 是引擎专属产物目录，不承载人工内容。`moduleTree = {}`（整仓模式）无权威模块名，返回 `[]`。 |
| `findSupersededLegacyPages` | 最宽的一条判据：页名不在 liveSlugs + 没有 `fsoft_page` + `type === 'module'` + 至少一个 `source_file` 出现在当前树 `components` 的源文件集合中（取「任一命中」而非「全部」，以容忍模块拆分/合并）。覆盖描述性 title、平铺在 `modules/` 根下的旧页；每个被删页在 notes 中带上 `coveredSource` 证据以便事后从 git 历史捞回人工补内容。 |
| `findDeprecatedConceptPages` | `.codewiki/concepts/` 整体清理（Node 通道遗留的横切概念页，与模块页大面积重复）。`learnings/` 与 `decisions/` 不在自动清理范围——删手写内容是数据损失。 |
| `findStaleLanded` / `sameContent` | 用行尾归一的等价比较找出与当前渲染结果偏离的落地页（读取失败按 `ENOENT` 视为偏离），支撑 `normalize` 轮：渲染规则改进（页名别名、跨页链接改写）后，同一份源页会渲染出不同正文，旧落地页不重写就永远是错的。 |

`isArticleProductPath(relPath)` 是「正式文章」的统一判据：位于 `.codewiki/` 下、以 `.md` 结尾，且相对 `.codewiki/` 的每一段都不以 `_` 开头；用于提交文章计数与索引缺页校验。

## 结果与阻塞契约

### `toApplyBlockers` 映射表

| `APPLY_RESULT_KINDS` | `BLOCKER_KINDS` |
| --- | --- |
| `write-failed` / `not-writable` / `gate-partial` | `quality-gate` |
| `index-failed` / `wiki-missing` | `index-failed` |
| `baseline-failed` | `baseline-failed` |
| `commit-failed` / `commit-scope` | `commit-failed` |
| 未登记类别 | `quality-gate` |

`detail` 统一加 `[${p.kind}]` 前缀并截断到 2000 字符，可选带 `target`。映射结果必须通过 `BLOCKER_KINDS.includes(kind)` 校验，否则直接抛错——契约测试会枚举全表，写错的 kind 会让面板与终态判定同时失明。`BLOCKER_KINDS` 的定义见 [引擎入口、结果契约与输出](engine-entrypoint-result-contract-and-output.md)。

### `ApplyResult` 关键字段

```js
{
  version: APPLY_VERSION, startedAt, finishedAt, repoRoot,
  applied, outcome, ok, dryRun,
  written, unchangedFiles, pruned, deleted, entry,
  index, baseline, commit,
  rolledBack, problems, blockers, notes,
  baselineAdvanced,   // baseline.advanced === true（落地事实）
  canAdvanceBaseline, // applied === true && baselineAdvanced（兼容字段）
}
```

`done()` 汇总时：先由 `toApplyBlockers(problems)` 生成 `blockers`；若 `outcome === 'done'` 但存在 `blockers`，强制降为 `partial`；`ok = (outcome === 'done')`；`baselineAdvanced` 只反映 `cw meta update` 是否真的成功，而不是许可。注意 `baselineAdvanced` 与 gate 的 `canAdvanceBaseline` 语义不同：前者是「已推进」的落地事实，后者是「可以推进」的裁决许可。

## 上下游协作与数据流

```mermaid
flowchart LR
  subgraph Python["FSoft Python 引擎"]
    PY["entry.py / fsoft_runtime.py<br/>生成 docs 树"]
  end
  subgraph JS["JS 引擎运行时"]
    CLI["client.js::runEngine<br/>读取 EngineResult"]
    GATE["quality-gate.js::gateNativeOutput<br/>rendered / writable / canAdvanceBaseline"]
    APPLY["apply-plan.js::applyNativeOutput<br/>本模块"]
  end
  subgraph Host["扩展编排与 UI"]
    IDX["index.js 注入 runCw / autoCommitWiki"]
    UI["client.js Webview 面板<br/>按 APPLY_STAGES 展示"]
  end

  PY --> CLI --> GATE -->|report| APPLY
  IDX -.->|deps| APPLY
  APPLY -->|ApplyResult / blockers| IDX --> UI
  APPLY --> FS2[".codewiki/ + CodeWiki.md<br/>+ git 提交"]
```

上游编排与任务控制见 [扩展编排 API 与 Worker](extension-orchestration-api-and-worker.md)，面板展示见 [UI Webview 客户端](ui-webview-client.md)。

## 运行、环境与验证注意

- `package.json` 声明 `type: module`、`engines.node >= 24.9.0`，并将 `lib`、`bin/cw(.exe)`、`cordis.patch.yml` 纳入发布文件；`cw` 可执行文件路径由配置 `binaryPath` 决定，落地器默认可用环境变量 `DSH_CODEWIKI_CW` 覆盖，否则取 PATH 中的 `cw`。
- `cordis.patch.yml` 中 `autoCommit` 默认开、`nativeEngine` 默认 true；Python 环境由 `tools/fsoft-engine/setup-env.sh` 以冻结依赖快照（`locked-requirements.txt` + `constraints.txt`）构建，见 [构建、打包与配置](build-packaging-and-configuration.md)。
- 依赖注入设计使本模块可脱离插件宿主单测：注入 `runCw` 与 `commit` 桩即可覆盖写集越界、索引失败回滚、基线失败回滚、提交失败不回滚、`dryRun`、`noChanges` 与四类轮次等场景，无需启动 webServer。
- 跨平台要点：Windows 下 `core.quotepath` 会使中文路径输出八进制转义，`cw index` 可能写出 `\` 分隔的 `_index.md` 链接，git 的 CRLF/LF 转换会影响内容比对——这些分别由 `withQuotepathOff` + `decodeGitPaths`、`normalizeIndexLinksIn`、`sameContent` 处理。

## 关键设计教训速查

| 现象 | 根因 | 本模块的处置 |
| --- | --- | --- |
| 1 篇成功 + 19 篇失败仍报 `done` | 把「写成几篇」当成「成立」 | 三条硬不变量 + `toApplyBlockers` 强制 `partial` |
| 写集不完整造成半成品 | 逐条跳过坏路径 | `checkWriteTargets` 整批拒写 |
| 删除通道绕过写集边界 | 裁剪根只做字符串前缀匹配 | `collectPruneTargets` 复用 `checkTargetPath` |
| 索引 exit 0 却缺页 | `cw index` 对 frontmatter 解析失败静默 `continue` | `findArticlesMissingFromIndex(root, targets)` |
| merge commit 下提交范围检查失效 | `git show --name-only` 默认不输出 merge diff | `--first-parent` |
| 中文页名被判越界 | `core.quotepath` 默认八进制转义 | `-c core.quotepath=false` + `decodeGitPaths` |
| 基线永久不推进 | 存量坏页只记账、泄漏页未删 | `healExistingArticles` 先修再删，drop 并入删除集 |
| 已删页在下一轮复活 | 受管状态目录残留 | `pruneRoots` 裁剪纳入同一事务与 pre-image |
| 渲染规则改进后死链不消失 | `no_change` 无条件短路 | `findStaleLanded` 触发 `normalize` 轮（不推基线） |
| 残骸在 `no_change` 轮清不掉 | 无变化短路跳过删除 | `deleteFiles` 触发 `delete-only` 轮（只删+索引） |
