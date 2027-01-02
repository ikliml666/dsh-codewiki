# engine_apply_plan：阶段 3 原生产物落地器

`lib/engine/apply-plan.js` 是 CodeWiki 原生编译流水线的**落地层**（阶段 3）。它位于质量门裁决（`gateNativeOutput` 给出 `report`）之后、产物真正进入仓库之前，负责把「这批页可以入库」的裁决变成「入库这件事真的成立了」的事实：原子写盘 → `cw index` → 基线推进（`cw meta update`）→ 自动提交（`git`）。

为什么必须独立成层：裁决说可以写，与写入真正成立之间隔着四道各自会失败的关口——写盘（路径越界/权限/磁盘满）、索引（索引建不起来就是坏库）、基线（推进失败等于记账错误）、自动提交（未入库则别人拉不到）。0.14.0 的教训正是把「写成几篇」当成「成立」，于是一篇成功、19 篇失败也报告 `done`。本模块以三条硬不变量作为唯一验收标准，并通过依赖注入避免加载宿主主入口 `index.js`（加载它会连带拉起宿主服务与 webServer，使单测变成「为了测写盘函数而启动整个插件」）。

## 三条硬不变量

| 编号 | 不变量 | 含义与失败处置 |
| --- | --- | --- |
| 1 | **写集封闭** | 只允许写 `.codewiki/` 整棵子树与仓库根 `CodeWiki.md`（`APPLY_WRITE_ROOTS`）。绝对路径、盘符、`..` 上跳、白名单外路径一律**整批拒写**，而不是跳过坏条目——写集不完整时部分写入等于制造一份没人在意的半成品。删除集与裁剪根共用同一把尺子（`checkTargetPath`）。 |
| 2 | **索引/基线失败即回滚** | 文章写盘之后 `cw index`、`_index.md` 链接规范化、索引缺页校验或 `cw meta update` 任一失败，磁盘必须回到应用前（旧内容原样写回、新建文件删除、`_index.md` 与 `_meta.yaml` 恢复 pre-image）。否则库里会留下「文章在、索引没有」或「文章在、基线已推进」的脏结构，脏库永远不会自愈。 |
| 3 | **提交失败不回滚** | 自动提交是「产物入库」的最后一步，它失败时文章本身是好的、有用的（与索引/基线相反）。因此只记 `commit-failed` 阻塞并如实返回，绝不因提交失败删除有价值的文章；同时「未提交」在任何分支下都不允许报 `done`。 |

## 架构与依赖

```mermaid
flowchart TB
  subgraph upstream["上游：引擎与裁决"]
    NATIVE["runNativeJob<br/>原生引擎执行器"]
    GATE["gateNativeOutput<br/>质量门裁决"]
    REPORT["report<br/>writable / outcome / rendered / canAdvanceBaseline"]
    NATIVE --> GATE --> REPORT
  end

  subgraph apply["阶段 3：lib/engine/apply-plan.js"]
    ENTRY["applyNativeOutput<br/>事务主入口"]
    VALID["checkWriteTargets / checkDeleteTargets<br/>checkTargetPath 同源校验"]
    SCAN["存量治理发现器<br/>findOrphanPages / findStaleModulePages<br/>findSupersededLegacyPages / findDeprecatedConceptPages<br/>auditExistingArticles / healExistingArticles"]
    SNAP["capturePre / restorePre<br/>pre-image 与回滚"]
    IO["writeAll / pruneTargets / deleteTargets<br/>sameContent / findStaleLanded"]
    CW["cw init / index / meta update<br/>normalizeIndexLinksIn / findArticlesMissingFromIndex"]
    GIT["commitWikiArtifacts / verifyCommitScope<br/>defaultVerifyCommit"]
    BLOCK["toApplyBlockers<br/>契约词表映射"]
    ENTRY --> VALID
    ENTRY --> SCAN
    ENTRY --> SNAP
    ENTRY --> IO
    ENTRY --> CW
    ENTRY --> GIT
    ENTRY --> BLOCK
  end

  subgraph shared["共享基础库"]
    MAPPING["mapping.js<br/>WIKI_DIR / WIKI_ENTRY / WIKI_META_REL<br/>WIKI_MODULES_REL / moduleSlug"]
    CONTRACT["contract.js<br/>BLOCKER_KINDS"]
    AC["article-contract.js<br/>parseFrontmatter / inspectArticle / NATIVE_ARTICLE_OPTS"]
    AR["article-repair.js<br/>repairArticle"]
    GP["git-paths.js<br/>decodeGitPaths / withQuotepathOff / toPosix<br/>addWikiPaths"]
  end

  subgraph hosts["宿主注入 deps 与外部命令"]
    HOST["index.js 注入<br/>runCw / autoCommitWiki / jobId"]
    STUB["测试注入桩<br/>runCw / commit / normalizeIndexLinks / verifyCommit"]
    CWCLI["cw 二进制<br/>DSH_CODEWIKI_CW"]
    GITCLI["git CLI"]
  end

  REPORT --> ENTRY
  HOST -.->|"applyDeps"| ENTRY
  STUB -.-> ENTRY
  ENTRY --> CWCLI
  ENTRY --> GITCLI
  VALID --> MAPPING
  SCAN --> MAPPING
  SCAN --> AC
  SCAN --> AR
  GIT --> GP
  CW --> MAPPING
  BLOCK --> CONTRACT
```

模块不 `import index.js`；`runCw`、`commit`、`normalizeIndexLinks`、`verifyCommit` 全部由调用方注入。但「可注入」不等于「默认什么都不做」：默认使用内置 `defaultRunCw` 与 `commitWikiArtifacts`，其安全边界逐条对齐宿主的 `autoCommitWiki`（只 `add` wiki 两个路径、不 amend 不 push、合并冲突与无 HEAD 一律拒绝），差别只在提交形式（内置直接提交，阶段 4 注入分支合并式 `autoCommitWiki`）。详见 [Extension_UI,_Command_Controller,_and_Host_Integration/index.js.md](../../Extension_UI,_Command_Controller,_and_Host_Integration/index.js.md) 中的 `applyDeps` 注入与 `autoCommitWiki`。

## 公开 API 一览

| 导出 | 类别 | 职责 |
| --- | --- | --- |
| `APPLY_VERSION` | 常量 | 落地结果契约版本（当前 `1`） |
| `APPLY_WRITE_ROOTS` | 常量 | 写集/删除集/裁剪根/提交范围共用的白名单：`[WIKI_DIR, WIKI_ENTRY]` |
| `APPLY_STAGES` | 常量 | 落地阶段顺序 `['write', 'index', 'baseline', 'commit']`，面板步骤条与日志据此对齐 |
| `APPLY_PROBLEM_KINDS` | 常量 | 写集校验问题类别（只增不改） |
| `APPLY_RESULT_KINDS` | 常量 | 落地结果问题类别（机读） |
| `applyNativeOutput` | 主入口 | 完整事务：裁决 → 轮次判定 → 写集校验 → 写盘/裁剪/删除 → 索引 → 基线 → 提交，含回滚与终态合成 |
| `checkWriteTargets` | 纯函数 | 写集校验，不碰磁盘；返回 `{ok, targets, problems}` |
| `checkDeleteTargets` | 校验 | 删除集校验，与写集共用 `checkTargetPath`，另拒目录目标 |
| `verifyCommitScope` | 校验 | 反查提交是否只动 wiki 产物范围 |
| `commitWikiArtifacts` | 默认提交器 | 内置小提交器，安全边界对齐 `autoCommitWiki`；暂存经 `git-paths.js` 的 `addWikiPaths` 完成 |
| `toApplyBlockers` | 转换 | 落地问题 → 契约 `BLOCKER_KINDS`，并对未登记类别抛错 |
| `isArticleProductPath` | 判据 | 判断是否为正式文章 `.md`（`.codewiki/` 下、路径各段不以 `_` 开头，且首段不是 `temp`） |
| `auditExistingArticles` | 存量体检 | 扫描未被本轮覆盖的存量坏页，口径对齐 `quality-gate.js` 的 `checkRendered` |
| `healExistingArticles` | 存量修复 | 对坏页「先修再删」，调用 `repairArticle` 返回 `repairs` / `drops` |
| `findOrphanPages` | 发现器 | `source_files` 全部失效的孤儿模块页 |
| `findStaleModulePages` | 发现器 | 页名对不上当前 `module_tree` 的旧模块页 |
| `findSupersededLegacyPages` | 发现器 | 源码已被当前树接手、页名却对不上模块的旧页 |
| `findDeprecatedConceptPages` | 发现器 | 已下线的 `.codewiki/concepts/` 遗留页 |

非导出的内部辅助函数包括 `checkTargetPath`、`capturePre` / `restorePre`、`sameContent` / `findStaleLanded` / `writeAll`、`defaultRunCw`、`defaultVerifyCommit`、`findArticlesMissingFromIndex`、`listFilesUnder`、`findCoveredSource`、`collectPruneTargets` / `pruneEmptyDirs`、`normalizeIndexLinksIn`、`entryBody`。

## 主流程：`applyNativeOutput`

```mermaid
flowchart TD
  START["applyNativeOutput<br/>repoRoot / report / docsDir / deps"] --> NOCH{"noChanges?"}
  NOCH -->|"否"| NORMAL["roundKind = normal"]
  NOCH -->|"是"| STALE["findStaleLanded<br/>与当前渲染规则比对"]
  STALE -->|"有偏离"| NORM["roundKind = normalize"]
  STALE -->|"无偏离"| DEL{"deleteFiles 非空?"}
  DEL -->|"是"| DELONLY["roundKind = delete-only"]
  DEL -->|"否"| IDLE["roundKind = idle"]

  IDLE --> IDLECHK{"report.writable === true<br/>且非 dryRun?"}
  IDLECHK -->|"否"| FAILNW["not-writable → failed"]
  IDLECHK -->|"是"| IDLEDONE["无动作短路 done<br/>applied = !dryRun"]

  NORMAL --> HEAL["healExistingArticles<br/>先修再删，drop 并入 deleteFiles"]
  NORM --> HEAL
  DELONLY --> HEAL
  HEAL --> WRITABLE{"report.writable === true?"}
  WRITABLE -->|"否"| FAILNW
  WRITABLE -->|"是"| GATEP{"report.outcome === done?"}
  GATEP -->|"否"| PARTIALNOTE["记 gate-partial<br/>照写但不许洗成 done"]
  GATEP -->|"是"| COLLECT
  PARTIALNOTE --> COLLECT

  COLLECT["收集写集<br/>rendered 文章 + extraFiles + 入口 CodeWiki.md + heal.repairs"] --> CHECKW["checkWriteTargets"]
  CHECKW -->|"不通过"| FAILW["整批拒写<br/>write-failed → failed"]
  CHECKW -->|"通过"| DRY{"dryRun?"}
  DRY -->|"是"| DRYDONE["applied=false<br/>只返回预览结果"]
  DRY -->|"否"| PREP["collectPruneTargets + checkDeleteTargets<br/>capturePre 快照<br/>写集 + 裁剪 + 删除 + _index.md + _meta.yaml"]

  PREP --> META{"_meta.yaml 存在?"}
  META -->|"存在"| WRITE
  META -->|"不存在且 .codewiki 存在"| FAILMISS["wiki-missing → failed<br/>拒绝猜测初始化"]
  META -->|"不存在且无 .codewiki"| INIT["cw init"]
  INIT -->|"失败"| RB1["rollback + wiki-missing → failed"]
  INIT -->|"成功"| WRITE

  WRITE["writeAll 写盘<br/>内容等价跳过<br/>裁剪过期状态 + 删除孤儿页 + 收空目录"] -->|"异常"| RB2["rollback + write-failed → failed"]
  WRITE --> IDX["cw index"]
  IDX -->|"exit != 0"| RB3["rollback + index-failed → failed"]
  IDX --> LINKS["normalizeIndexLinksIn<br/>把链接头的反斜杠规范成 /"]
  LINKS -->|"异常"| RB4["rollback + index-failed → failed"]
  LINKS --> MISSING["findArticlesMissingFromIndex<br/>以 targets 全写集比对索引"]
  MISSING -->|"有缺页"| RB5["rollback + index-failed → failed"]
  MISSING --> BASE{"roundKind === normal<br/>且允许推进基线?"}

  BASE -->|"否"| COMMIT
  BASE -->|"是"| METAUPD["cw meta update"]
  METAUPD -->|"exit != 0"| RB6["rollback + baseline-failed → failed"]
  METAUPD -->|"成功"| BASESHA{"baselineCommit 是 40 位 sha?"}
  BASESHA -->|"否"| COMMIT
  BASESHA -->|"是"| REWRITE["改写 _meta.yaml 的<br/>last_compiled_commit"]
  REWRITE -->|"写失败"| RB7["rollback + baseline-failed → failed"]
  REWRITE -->|"成功"| COMMIT

  COMMIT["doCommit<br/>默认 commitWikiArtifacts<br/>生产注入 autoCommitWiki"] --> SCOPE["verifyCommitScope<br/>git show --first-parent 反查路径"]
  SCOPE -->|"混进 wiki 外路径"| CSCOPE["记 commit-scope<br/>不回滚"]
  SCOPE -->|"范围干净"| FINAL
  COMMIT -->|"提交失败"| CFAIL["记 commit-failed<br/>不回滚"]
  COMMIT -->|"noChanges"| CNO["记 note，不宣称已入库"]
  CSCOPE --> FINAL
  CFAIL --> FINAL
  CNO --> FINAL
  FINAL["done：<br/>problems 为空且 committed 或 noChanges<br/>否则 partial<br/>blockers = toApplyBlockers(problems)"]
```

### 事务输入

`applyNativeOutput` 是可 JSON 序列化的 `ApplyResult` 工厂，关键参数：

- `repoRoot`：仓库根绝对路径；缺失直接 `not-writable` 失败。
- `report`：`gateNativeOutput` 的返回值，消费 `writable`、`outcome`、`rendered`、`entry.source`、`canAdvanceBaseline`。
- `docsDir`：引擎产物目录，用于读取入口页正文；原生通道中位于系统临时目录（见宿主 `startNativeRun`）。
- `entryMode`：`'keep' | 'overwrite' | 'skip'`，默认 `keep`（仓库根已有 `CodeWiki.md` 时保留人工入口）。
- `extraFiles`：附加写集（模块树/元数据/依赖图/增量凭据等引擎原始状态），相对仓库根；与文章共用同一份 pre-image、同一次回滚、同一个自动提交，这就是「原始图与文章同事务」的实现方式。
- `pruneRoots`：受管状态目录；写盘后删掉「上一轮有、本轮写集没有」的文件，避免下一轮水合把已删页/旧图复活。纳入 pre-image，可回滚。
- `deleteFiles`：显式删除集，同样纳入 pre-image；与写集冲突时写优先。
- `noChanges`：引擎与四路变化集均无变化时的短路开关。
- `advanceBaseline`：覆盖 `report.canAdvanceBaseline`（测试/预览用）。
- `baselineCommit`：本轮已消费的起点提交（40 位 sha）。给出时在 `cw meta update` 之后改写 `_meta.yaml` 的 `last_compiled_commit`，避免编译中途 HEAD 前进导致新一轮提交被静默标记为「已消化」。写回失败同样回滚并记 `baseline-failed`。
- `deps`：`{ runCw, commit, normalizeIndexLinks, verifyCommit, cwBinary, gitCommitMessage, jobId }`。
- `beforeCommit`：提交前回调占位参数。

## 轮次状态机

早先用 `noChanges / deleteOnly / normalizeOnly` 三个布尔散在五处组合判断，既易出错又存在非法组合；现在收成四个互斥的 `roundKind`，每个分支只读一次：

```mermaid
stateDiagram-v2
  [*] --> normal: noChanges = false，有变化，照常写文章并按需推进基线
  [*] --> normalize: noChanges = true 且 findStaleLanded 非空，重写偏离当前渲染规则的落地页，不推进基线
  [*] --> deleteOnly: noChanges = true 且 deleteFiles 非空，只删除 + 索引，不写文章、不推进基线
  [*] --> idle: noChanges = true 且无事可做，整轮短路，不碰索引与提交

  note right of normalize
    noChanges 只说明源码自基线以来没变
    不代表库内文章符合当前渲染规则
  end note
  note right of deleteOnly
    源码无变化不等于库里没有残骸
    残骸只有落地器能原子删除
  end note
```

`normalize` 与 `delete-only` 两轮刻意**不推进基线**：它们不消费任何源码变化，推进基线等于凭空记一笔「已消化」。`idle` 轮同样受 `dryRun` 约束（`applied = !dryRun`），预览不会被误报为「已应用」。

存量体检（`healExistingArticles`）被前移到轮次判定之前：`drop` 的页并入 `deleteFiles` 并因此把 `idle` 提升为 `delete-only`；可修的页在写盘阶段与文章同批写入。若先判轮次，库里只剩泄漏页的仓库会永远停在 `idle`，一页都删不掉。

## 写集封闭与路径校验

`checkTargetPath(original, { scopeLabel })` 是写集、删除集、裁剪根共用的**同一把尺子**，把目标判成规范化相对路径或一条带 `kind` 的问题：

```mermaid
flowchart LR
  RAW["原始路径 original"] --> P1{"toPosix 去 ./ 后为空?"}
  P1 -->|"是"| E1["empty-target"]
  P1 -->|"否"| P2{"绝对路径 / 盘符 / 以 / 开头?"}
  P2 -->|"是"| E2["absolute-target"]
  P2 -->|"否"| P3["path.posix.normalize"]
  P3 --> P4{"等于 .. 或含 ../?"}
  P4 -->|"是"| E3["escaping-target"]
  P4 -->|"否"| P5{"命中 APPLY_WRITE_ROOTS<br/>.codewiki/ 或 CodeWiki.md?"}
  P5 -->|"否"| E4["out-of-scope"]
  P5 -->|"是"| OK["ok: true, norm"]
```

- `checkWriteTargets` 额外判 `content` 必须是字符串（`bad-content`），同一路径重复投递时内容相同去重、内容不同报 `duplicate-target`；任何问题都导致**整批拒写**。
- `checkDeleteTargets` 不要求 `content`，在给出 `repoRoot` 时还拒绝目录本身作为删除目标（避免 `unlinkSync` 的 `EISDIR`/`EPERM`，要求调用方显式列出文件以保留回滚粒度）；目标不存在时幂等跳过。
- `collectPruneTargets` 必须用同一 `checkTargetPath` 校验裁剪根。曾仅做字符串前缀比对，`.codewiki/../src` 的前缀匹配放行后经 `path.join` 解析为 `<repo>/src`，导致整棵源码目录被当成过期状态删除——删除通道绕过写集边界是最昂贵的走样。非法裁剪根必须记入 `problems`，不允许静默跳过。

## pre-image 快照与回滚

`capturePre(repoRoot, rels)` 为写集、裁剪目标、删除目标、`_index.md`、`_meta.yaml` 统一留影。`readFileSync` 的失败必须与「不存在」严格区分：只有 `ENOENT`（及 `EISDIR`）记为 `exists=false`，`EBUSY`/`EPERM` 等其他错误直接抛出，否则回滚时 `restorePre` 会 `unlinkSync` 删掉真实存在的文件。

`restorePre` 逆序恢复（`exists=true` 写回原文，否则删除本次新建文件），逐项收集 `restored` / `failed`。若整个 `.codewiki/` 是本次才出现的，回滚还会 `fs.rmSync` 删掉空壳目录，避免留下「有 wiki 但没有文章」的假象。

与宿主/外部命令的交互时序如下：

```mermaid
sequenceDiagram
  participant CALLER as index.js / runNativeJob
  participant APPLY as applyNativeOutput
  participant FS as 仓库文件系统
  participant CW as cw CLI
  participant GIT as git CLI

  CALLER->>APPLY: applyNativeOutput(report, extraFiles, deps)
  APPLY->>FS: capturePre(写集 + 裁剪 + 删除 + _index.md + _meta.yaml)
  opt _meta.yaml 不存在且无 .codewiki
    APPLY->>CW: cw init
    CW-->>APPLY: exitCode
  end
  APPLY->>FS: writeAll + 裁剪 + 删除 + 收空目录
  APPLY->>CW: cw index
  alt index 失败 / 规范化失败 / 索引缺页
    APPLY->>FS: restorePre（逆序）+ 必要时删 .codewiki/
    APPLY-->>CALLER: failed，rolledBack=true，index-failed
  else index 成功且收录完整
    APPLY->>FS: normalizeIndexLinksIn(_index.md)
    opt roundKind=normal 且允许推进
      APPLY->>CW: cw meta update
      opt meta update 成功且 baselineCommit 为 40 位 sha
        APPLY->>FS: 改写 _meta.yaml 的 last_compiled_commit
      end
      alt meta update 失败
        APPLY->>FS: restorePre
        APPLY-->>CALLER: failed，rolledBack=true，baseline-failed
      end
    end
    APPLY->>GIT: doCommit（commitWikiArtifacts / autoCommitWiki）
    GIT-->>APPLY: committed, sha, files
    opt 提交成立
      APPLY->>GIT: git show --name-only --pretty=format: --first-parent sha
      GIT-->>APPLY: 实际提交文件清单
      APPLY->>APPLY: verifyCommitScope（失败记 commit-scope，不回滚）
    end
    APPLY-->>CALLER: ApplyResult（done / partial，blockers 按契约词表）
  end
```

## 索引验收：退出码不等于收录

`cw index` 的退出码只能说明索引文件写成功，不能说明文章被收录。Rust 侧逐篇 `frontmatter::parse`，解析失败就 `continue` 且仍返回 0；例如 `title: 核心: 引擎` 被 `serde_yaml` 当成嵌套映射，结果索引只剩占位文案而退出码为 0。落地器因此设了三道闸：

1. `normalizeIndexLinksIn`：把 `_index.md` 中 `[[link|title]]` 的链接头 `\` 规范为 `/`（Windows 上 `cw index` 可能写出反斜杠）。只动链接头、不碰标题与正文；`ENOENT` 返回 `false`，其余读写错误**抛出并按索引失败回滚**，不吞掉错误继续往下走。
2. `findArticlesMissingFromIndex`：以**本轮全写集 `targets`**（而非实际重写的 `written`——内容等价的页会被 `writeAll` 归入 `unchanged`，但它们可能此前就缺索引）比对索引链接。提取 `[[` 到 `|`（或 `]`、行尾）的路径段，规避标题里出现 `]` 导致的整条漏匹配；跳过 `_` 开头文件及非 `isArticleProductPath` 的项。缺页即整批回滚。
3. `auditExistingArticles` / `healExistingArticles`：`cw index` 会递归收录 `.codewiki/` 下所有非 `_` 开头的 `.md`，包括历史坏页。体检自身则额外跳过 `.codewiki/temp/`（断点快照、依赖图等工作目录，不是 wiki 文章产物）。体检口径逐字对齐 `quality-gate.js` 的 `checkRendered`（`NATIVE_ARTICLE_OPTS`：`requiredSections: []`、`allowEmptySourceFiles: true`、`fsImpl: null`），只取 `error` 级；跳过本轮裁决页与删除页避免重复记账。判 `drop`（正文是模型输出泄漏）的页进删除集，其余交 `repairArticle` 先修再写（详情见 [engine_article_governance.md](engine_article_governance.md)）。

内容等价比对 `sameContent` 忽略 CRLF/LF，同时用于 `findStaleLanded` 与 `writeAll`。早年只在比对侧归一、写入侧仍逐字节比较，导致单篇真 stale 触发规范化时把整批仅行尾不同的页一起翻成 LF，制造无意义 diff 与 mtime 抖动。

## 存量页面发现与清理决策

`.codewiki/modules/` 被定义为引擎专属产物目录、不承载人工内容；`concepts/`、`learnings/`、`decisions/` 不在此自动清理范围内（删手写内容是数据损失）。四类发现器按「保守 → 宽」覆盖不同代际的残骸：

```mermaid
flowchart TD
  ROOT["扫描 .codewiki/modules/ 下 .md<br/>排除 keepPages 本轮写集"] --> Q1{"moduleTree 为空<br/>整仓模式?"}
  Q1 -->|"是"| SKIP["findStaleModulePages / findSupersededLegacyPages<br/>返回空数组"]
  Q1 -->|"否"| Q2["findOrphanPages<br/>source_files 非空且全部文件已不存在"]
  Q2 --> O1["孤儿页：代码被删"]
  Q2 --> Q3["findStaleModulePages<br/>页名 slug 不在当前树，或嵌套目录"]
  Q3 --> O2["旧模块页：聚类重构改名/合并"]
  Q3 --> Q4["findSupersededLegacyPages<br/>无 fsoft_page + type=module<br/>且任一 source_file 已被当前树认领"]
  Q4 --> O3["被接手的旧页：描述性 title 等"]
  ROOT --> CONCEPTS["findDeprecatedConceptPages<br/>.codewiki/concepts/ 整体下线"]
  O1 --> U["合并进 deleteFiles<br/>checkDeleteTargets 白名单校验<br/>进入 pre-image 与同一事务"]
  O2 --> U
  O3 --> U
  CONCEPTS --> U
```

各发现器的判据边界：

- `findOrphanPages`：`source_files` 为空视为「没有归属证据」而非孤儿证据，跳过；只要还有一个源文件存在就不算孤儿（部分失效由质量门的 `source-missing` 报）；frontmatter 坏掉的页不动。
- `findStaleModulePages`：从 `moduleTree` 收集 `liveSlugs`（经 `moduleSlug` 归一）与 `coveringSet`（组件 `相对路径::符号` 取路径部分）。页名对得上当前树任一模块且位于 flat 目录时豁免；嵌套目录页即便 basename 与 live 模块撞名也算残留。判据刻意只保留「不是本轮写的就删」，不再逐条证明「它像旧页」——真机上先后漏过描述性 title、平铺根目录下的旧页、部分幸存 `source_files` 三批。
- `findSupersededLegacyPages`：取「任一 source_file 命中覆盖集」而非「全部」，因为模块拆分/合并后旧页常留几个新树不收录的附属文件。命中说明「这篇页描述的代码已归别人」，能覆盖描述性 title 且平铺的旧页。删除前在 `notes` 里点名每个被删页与接手它的源码路径，便于从 git 历史找回人工补过的内容。
- `findDeprecatedConceptPages`：扫描 `.codewiki/concepts`，整体清理，不做逐页判断。

`healExistingArticles` 的处置顺序必须是「先修再删」：修复器保证改写后可过同一套契约，只有明确判 `drop` 时才真删。存量坏页不再是基线推进的否决项——能修的已并进写集、修不动的已进删除集，轮次结束后库里不再有它们。

## 自动提交与安全边界

`commitWikiArtifacts(cwd, { jobId })` 是阶段 3 自带的提交器，安全边界逐条对齐宿主的 `autoCommitWiki`。paths 恒为完整 `APPLY_WRITE_ROOTS`（供 `ls-files`/`status` 判断仓库里是否存在已跟踪条目），`existingPaths` 才表示磁盘上实际存在的目录，用于 `.gitignore` 检测与「无产物」判定：

```mermaid
flowchart TD
  S["commitWikiArtifacts"] --> C1["paths = APPLY_WRITE_ROOTS<br/>existingPaths 仅取磁盘上存在的"]
  C1 -->|"为空且无已跟踪条目"| NC["noChanges: true"]
  C1 --> C2["rev-parse --is-inside-work-tree / HEAD"]
  C2 --> C3["拒绝 MERGE_HEAD / CHERRY_PICK_HEAD<br/>拒绝 rebase-merge / rebase-apply 目录"]
  C3 --> C4["拒绝 ls-files -u 未解决冲突"]
  C4 --> C5["显式检测 .gitignore 忽略<br/>避免误报无改动并静默丢产物"]
  C5 --> C6["status --porcelain 无改动?"]
  C6 -->|"是"| NC
  C6 -->|"否"| C7["检查 user.name / user.email"]
  C7 --> C8["addWikiPaths(run, paths)<br/>ls-files -co 分批 git add<br/>删除项另走 git add -u"]
  C8 --> C9["decodeGitPaths 读暂存清单<br/>按 isArticleProductPath 计文章数"]
  C9 --> C10["git commit --no-verify -m<br/>docs(wiki): 更新 CodeWiki 编译产物（...）"]
  C10 -->|"成功"| OK["committed: true, sha, message, files"]
  C10 -->|"失败"| ERR["committed: false, reason"]
```

工程细节与真实故障教训：

- **quotepath**：所有读路径的 git 调用统一经 `withQuotepathOff`（`-c core.quotepath=false`），再用 `decodeGitPaths` 逐项解码；两者缺一不可，否则中文模块名的合法产物会被判「混进 wiki 之外路径」，整轮被拉成 `partial`（纯 ASCII 测试数据碰不到）。
- **错误提取**：`errText` 优先取 `^(error|fatal):` 行（外加 git 的 `The following paths are ignored ...` 行）再退回原文，截断 600 字，避免 `git add` 因 Windows ACL 失败时 error 被 CRLF 警告挤出前几百字。
- **暂存走 `addWikiPaths`**：`git add` 不再直接对固定 pathspec 执行，而是交给 `git-paths.js` 的 `addWikiPaths(run, paths)`：先 `ls-files -co --exclude-standard -z` 取未忽略的文件、每 50 个一批 `git add --`，已跟踪但工作区已删的条目另走 `git add -u --`（两类混在一次 `git add --` 里会让 `add -u` 报 pathspec 不匹配）；失败信息原样带回 `reason`。
- **提交范围反查**：`verifyCommitScope` 通过 `defaultVerifyCommit` 执行 `git show --name-only --pretty=format: --first-parent <sha>` 反查实际提交文件并比对 `APPLY_WRITE_ROOTS`（+ `allowExtra`）。`--first-parent` 是必须的：自动提交走「主题分支 → merge 回原分支」，编译期间原分支有提交时合成真 merge commit，`git show --name-only` 默认对 merge commit 输出为空，越界检查会被洗白成 ok。提交成立但越界时记 `commit-scope`（映射为 `commit-failed`），**不回滚**。
- **默认不缺提交器**：不注入 `commit` 时默认走 `commitWikiArtifacts`，而不是「不提交还能报 done」；生产注入的分支合并式 `autoCommitWiki` 保留任务边界。
- **事务不可中断**：宿主 `startNativeRun` 的 `applyDeps` 故意不传 `AbortController.signal` 给落地器——取消只终止引擎阶段，一旦进入 `applyNativeOutput` 就会跑完，否则取消会 kill 掉 `cw meta update` 触发回滚，吞掉整轮成果。

## 问题类别与契约映射

写集校验类别 `APPLY_PROBLEM_KINDS`：`empty-target`、`absolute-target`、`escaping-target`、`out-of-scope`、`duplicate-target`、`bad-content`；落地结果类别 `APPLY_RESULT_KINDS`：

| `APPLY_RESULT_KINDS` | 契约 `BLOCKER_KINDS`（`TO_CONTRACT_KIND`） | 语义 |
| --- | --- | --- |
| `write-failed` | `quality-gate` | 写集问题统一记此类，原子类别保留在 detail 前缀 `[<kind>]` |
| `index-failed` | `index-failed` | `cw index` 失败、规范化失败、索引缺页、`wiki-missing` |
| `baseline-failed` | `baseline-failed` | `cw meta update` 失败，整批回滚 |
| `commit-failed` | `commit-failed` | 自动提交未成立，不回滚 |
| `commit-scope` | `commit-failed` | 提交成立但混入 wiki 外路径，不回滚 |
| `not-writable` | `quality-gate` | 裁决 `writable=false`，或 `idle` 短路缺少有效裁决 |
| `wiki-missing` | `index-failed` | `.codewiki/` 半截状态或 `cw init` 失败 |
| `gate-partial` | `quality-gate` | 裁决是 `partial` 但 `writable=true`，照写但不许洗成 `done` |

`toApplyBlockers` 把每个问题映射到契约枚举并把原子类别拼进 `detail`（截断至 2000 字，保留 `target`）；若映射出的 `kind` 不在 `BLOCKER_KINDS` 中则直接抛错，防止面板与终态判定同时失明。终态合成规则：`done()` 汇总 `problems` 生成 `blockers`，若 `outcome === 'done'` 但存在 `blockers` 则降级为 `partial`；`ok` 等于 `outcome === 'done'`；`baselineAdvanced` 取 `baseline?.advanced === true`（落地事实而非许可），兼容字段 `canAdvanceBaseline = applied && baselineAdvanced`。`ApplyResult` 还包含 `version`、`startedAt` / `finishedAt`、`repoRoot`、`applied`、`outcome`、`written`、`unchangedFiles`、`pruned`、`deleted`、`entry`、`index`、`baseline`、`commit`、`rolledBack`、`notes`、`dryRun`。

## 与流水线其他模块的关系

| 关联页面 | 关系 |
| --- | --- |
| [engine_article_governance.md](engine_article_governance.md) | 提供 `article-contract.js`（`parseFrontmatter`、`inspectArticle`、`NATIVE_ARTICLE_OPTS`）与 `article-repair.js`（`repairArticle`、`assemble`），供落地器体检、修复与入口剥头使用 |
| [engine_change_tracking.md](engine_change_tracking.md) | 提供四路变更集，`noChanges` 与其结果共同决定 `roundKind` |
| [engine_protocol_client.md](engine_protocol_client.md) | `runEngine` 负责引擎协议与进程树生命周期；落地器在其结果之后运行 |
| [engine_2.md](../engine_2.md) | `contract.js` 提供 `BLOCKER_KINDS`；`mapping.js` 提供 `WIKI_DIR` / `WIKI_ENTRY` / `WIKI_META_REL` / `WIKI_MODULES_REL` / `moduleSlug` |
| [engine_4.md](../engine_4.md) | `native-run.js` 编排八段原生流水线并调用 `applyNativeOutput`；`output.js`、`proofread.js` 在落地之前准备产物 |
| [engine_5.md](../../Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md) | `quality-gate.js` 给出 `report`，`git-paths.js` 提供 `decodeGitPaths` / `withQuotepathOff` / `toPosix` / `addWikiPaths` |
| [Extension_UI,_Command_Controller,_and_Host_Integration/index.js.md](../../Extension_UI,_Command_Controller,_and_Host_Integration/index.js.md) | 插件主入口：`apply()` 装配服务，`startNativeRun` 注入 `runCw` 与 `autoCommitWiki`，`progressView` 与面板消费落地阶段/终态 |

运行环境要求见 [package.json 与 setup-env.sh 所在页面](../../Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine.md)（Node `>=24.9.0`、`"type": "module"`、随包分发 `bin/cw` / `bin/cw.exe`，以及原生引擎 Python 环境）。`cw` 二进制默认取 `deps.cwBinary`，其次环境变量 `DSH_CODEWIKI_CW`，最后 `'cw'`；`cw init` / `cw index` / `cw meta update` 均带 120s 超时。
