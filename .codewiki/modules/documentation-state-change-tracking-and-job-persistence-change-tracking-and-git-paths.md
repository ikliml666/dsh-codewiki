---
title: 变更采集、编译 Wiki 判定与 Git 路径归一
type: module
source_files:
  - lib/change-set.js
  - lib/compiled-wiki.js
  - lib/git-paths.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_production_workflow/Documentation_state,_change_tracking,_and_job_persistence/Documentation_state,_change_tracking,_and_job_persistence_change_tracking_and_git_paths.md
---
# 变更采集、编译 Wiki 判定与 Git 路径归一

## 简介

本模块是 `@ikliml666/dsh-codewiki`（见 [构建、打包与配置](build-packaging-and-configuration.md) 中的 `package.json`）增量编译的**输入事实层**，由三个各司其职的文件组成：

- `lib/git-paths.js`：铲平 Git 路径输出与 JS 路径语义之间的两层落差——`core.quotepath` 的八进制字节转义，以及 Windows 反斜杠分隔符；提供 POSIX 分隔符归一化的**唯一实现**。
- `lib/change-set.js`：将 committed / staged / unstaged / untracked **四路改动**合成为一个规范化、可序列化的 `ChangeSet`，把「采不全」显式暴露为 `state` + `fallback='full'`，让调用方退回全量编译，绝不假装 clean。
- `lib/compiled-wiki.js`：判定仓库里是否存在「真正编译好的 Wiki」（`.codewiki/` 下是否有对外可见的正式文章），供会话系统提示等运行时场景使用。

三者共同修复一类被审计确认的核心缺陷：历史上 `cw status` 只执行 `git diff <last_compiled_commit>..HEAD`，导致「改完代码未提交」「只 `git add` 未提交」「新建未跟踪文件」三类改动完全隐形；「改完代码就编译」会把未消化的变化当成已消化并前移基线，文章与源码脱节却一路报绿。本模块让**变化不能丢**成为可验证的结构性不变量。

本模块属于 [Documentation_state,_change_tracking,_and_job_persistence](documentation-state-change-tracking-and-job-persistence.md) 的子模块；平级子模块还有 [文章契约与修复](documentation-state-change-tracking-and-job-persistence-article-contract-and-repair.md)、[更新记录与自动更新守卫](documentation-state-change-tracking-and-job-persistence-update-record-and-guard.md)、[作业持久化与日志](documentation-state-change-tracking-and-job-persistence-job-persistence-and-logs.md)。

## 架构与组件关系

```mermaid
flowchart TB
  subgraph Git["Git 现场"]
    HEAD["HEAD 与基线图"]
    DIFF["committed / staged / unstaged diff -M"]
    LS["ls-files --others --exclude-standard"]
    WORKTREE["工作区 .codewiki/ 目录"]
  end

  subgraph Core["本模块"]
    GP["lib/git-paths.js<br/>GIT_QUOTEPATH_OFF / withQuotepathOff<br/>toPosix / decodeGitPath / decodeGitPaths"]
    CS["lib/change-set.js<br/>collectChangeSet / parseNameStatus<br/>normChangePath / isWikiProduct"]
    CW["lib/compiled-wiki.js<br/>isVisibleWikiPath / hasCompiledWiki"]
    GP -->|"decodeGitPath / decodeGitPaths"| CS
  end

  subgraph Callers["上游与下游消费者"]
    IDX["index.js JobService / generateToolDefinition<br/>parseStatus / hasUncommittedSource / autoCommitWiki"]
    NR["lib/engine/native-run.js<br/>1.5 增量决议 / 1.9 工作区快照"]
    NS["lib/engine/native-state.js<br/>mergeUnconsumed / isUpdateEligible"]
    WS["lib/engine/workspace-snapshot.js<br/>createWorkspaceSnapshot"]
    QG["lib/engine/quality-gate.js<br/>uncommittedSourceChanges / sameSourceTree"]
    UR["lib/update-record.js<br/>buildUpdateRecord"]
    PROMPT["index.js installUpdateReminder<br/>会话系统提示"]
    AP["lib/engine/apply-plan.js<br/>isArticleProductPath"]
  end

  HEAD --> CS
  DIFF --> CS
  LS --> CS
  WORKTREE --> CW

  CS -->|"ChangeSet"| IDX
  CS -->|"ChangeSet"| NR
  CS -->|"ChangeSet"| NS
  CS -->|"ok + staged/unstaged/untracked"| WS
  CS -->|"sourceChanges / ignored"| UR
  IDX -->|"withQuotepathOff"| GP
  QG -->|"toPosix / -c core.quotepath=false"| GP
  AP -->|"toPosix"| GP
  NS -->|"toPosix"| GP
  CW -->|"可见文章判据一致"| AP
  CW --> PROMPT
```

**职责边界**：本模块只读 Git 与 `.codewiki/` 文件系统，不写盘、不调用模型、不裁决终态。`collectChangeSet` 通过 `opts.execFile` 依赖注入执行器：生产链路默认用 `execFileSync`，离线单测可注入假执行器，因此四路采集与所有失败分支都能在无仓库环境下测试。

## 核心组件详解

### 1. `lib/git-paths.js`：Git 路径归一

Git 的路径输出与上层路径语义存在两层落差：

1. **`core.quotepath`（默认 `true`）**：非 ASCII 路径在 `--name-only` / `--name-status` 输出中被写成 `"a/\344\270\255.md"`（八进制字节转义 + 双引号包裹）。任何按字面量比较路径的代码（如 `startsWith('.codewiki/')`）都会当场失配。
2. **转义按字节进行**：一个中文字符对应三个 `\NNN`，因此不能逐字符还原，必须先把转义序列拼成 `Buffer` 再按 UTF-8 解码。

本模块用两条独立成立的手段同时铲平这两层落差：

| 导出 | 语义 |
| --- | --- |
| `GIT_QUOTEPATH_OFF` | `['-c', 'core.quotepath=false']`，新发起的 Git 调用前置参数（必须紧跟 `git`、子命令之前），首选，省一次解码 |
| `withQuotepathOff(args)` | 给参数表前置 `GIT_QUOTEPATH_OFF`，若已是关闭状态则不重复添加；`index.js::autoCommitWiki`、`hasUncommittedSource` 等直接构造 Git 命令处使用 |
| `toPosix(p)` | 只把 `\` 换成 `/` 的 POSIX 分隔符归一**唯一实现**；不 `trim`、不去 `./`、不做 `path.posix.normalize`（保留 `.`/`..` 语义，让「上跳」由调用方显式判为不安全）。历史上该表达式在六个模块各抄一份，任何一处漏改都会让同一路径在两份报告里判不等 |
| `decodeGitPath(p)` | 解开「双引号包裹的转义串」：三位八进制 `\NNN` 与 `SIMPLE_ESCAPES`（`a/b/t/n/v/f/r/"` + `\`）按字节收集后 `Buffer.from(bytes).toString('utf8')`；非引号包裹串原样返回（幂等）；不认识的转义保守地保留反斜杠本体，宁可让上层看见陌生字面量也不吐半个路径；代理对跳过低半区 |
| `decodeGitPaths(list)` | 对清单逐项解码、丢弃空行、保持顺序 |

> 为什么两件都要：只加参数挡不住已经写进历史记录的清单（旧记录、外部传入的列表、调用方自己没带参数的 Git 调用）；只解码则每次都多绕一层，且 `--name-status` 的 `R100` 行按 tab 切分时引号包裹的路径仍可能带内嵌转义。

### 2. `lib/change-set.js`：四路变更合一

`CHANGE_SET_VERSION = 1`，核心入口为 `collectChangeSet(cwd, baseCommit, opts = {})`。

#### 产物路径判定与安全归一

- `isWikiProduct(relPath)`：把 `\` 归一成 `/` 后判定是否为 Wiki 自身产物——`.codewiki`、`.codewiki/` 前缀或根目录 `CodeWiki.md`。这些文件每次编译都可能被重写/提交，计入源码变更会让增量永远 dirty。注意 `README`、`CHANGELOG` **不是**插件产物，仍算合法源码输入。判据与 `index.js::parseStatus`、`quality-gate.js::WIKI_PATHS` 一致。
- `normChangePath(p)`：转 POSIX 分隔符并 `trim`；空串、绝对路径（`/` 开头或盘符 `^[A-Za-z]:`）、以及 `../`、`/../`、`..` 上跳路径一律返回 `null`，由调用方丢弃——越界路径不该出现在变更集里。
- `parseNameStatus(out)`：解析 `git diff --name-status` 输出；`R*`/`C*` 两列路径（from→to）分别过 `decodeGitPath` + `normChangePath`，产出 `{kind:'renamed'|'copied', from, path, status}`；`D*` 记 `deleted`，其余记 `modified`。每条路径都先解码，确保中文名的 `.codewiki/` 产物不会因 quotepath 转义混入 `sourceChanges`。

#### `collectChangeSet` 的四阶段流程

```mermaid
flowchart TD
  A["collectChangeSet(cwd, baseCommit, opts)"] --> B["git rev-parse HEAD"]
  B -->|"抛错"| B1{"git rev-parse<br/>--is-inside-work-tree = true?"}
  B1 -->|"否"| E1["state=no-git<br/>fallback=full, ok=false"]
  B1 -->|"是"| E2["state=git-error<br/>fallback=full, ok=false"]
  B -->|"输出为空"| E2
  B -->|"得到 headCommit"| C{"baseCommit 为空?"}
  C -->|"是 missingBase"| D["跳过 committed 与基线可达性检查<br/>state=missing-base, fallback=full, ok=true"]
  C -->|"否"| C1["git cat-file -e base^{commit}"]
  C1 -->|"抛错：rebase/GC 掉基线"| E3["state=unreachable-base<br/>fallback=full, ok=false"]
  C1 -->|"基线可达"| F
  D --> F["四路采集 -M 打开改名检测"]
  F --> F1["committed: diff --name-status -M base..HEAD"]
  F --> F2["staged: diff --name-status -M --cached HEAD"]
  F --> F3["unstaged: diff --name-status -M"]
  F --> F4["untracked: ls-files --others --exclude-standard<br/>+ decodeGitPaths + normChangePath"]
  F1 & F2 & F3 & F4 -->|"任一执行失败"| E4["state=git-error<br/>fallback=full, ok=false"]
  F1 & F2 & F3 & F4 -->|"全部成功"| G["分类与去重"]
  G --> G1["allSet 收各 bucket 的 path<br/>改名把 from 与 path 都加入 all"]
  G1 --> G2["deletedSet 剔除同时出现在<br/>untracked 中的路径"]
  G2 --> G3["sourceChanges = all 中非 wiki 产物<br/>ignored = all 中 wiki 产物"]
  G3 --> H["返回 ChangeSet"]
```

四路采集的具体语义：

| 路 | Git 命令 | 说明 |
| --- | --- | --- |
| `committed` | `git diff --name-status -M <base>..<headCommit>` | `missingBase` 时为空数组，不视为采集失败 |
| `staged` | `git diff --name-status -M --cached HEAD` | 已 `git add` 但未提交 |
| `unstaged` | `git diff --name-status -M` | 工作区未暂存修改 |
| `untracked` | `git ls-files --others --exclude-standard` | 新文件，经 `decodeGitPaths` → `normChangePath` 过滤 |

`-M` 打开改名检测，否则改名会被拆成「删一个 + 加一个」，下游 planner 就看不出「同一份内容换了位置」。分类时为每条 `committed/staged/unstaged` 记录附加 `bucket` 字段，`renamed[]` 收集 `{from, path, bucket}`；`all` 包含改名两端（旧路径从「被谁引用」角度同样是变化）并排序。若同一路径既删又新建同名文件（出现在 `untracked` 中），从 `deletedSet` 中移除，避免 planner 为仍存在的文件安排 delete 动作。

#### `ChangeSet` 结构

```js
{
  version: 1,
  ok: true | false,               // 采集本身是否成功（非 git / git 命令出错为 false）
  state: 'ok' | 'missing-base' | 'no-git' | 'git-error' | 'unreachable-base' | 'unknown',
  fallback: null | 'full',        // ok=false 或 missing-base 时为 'full'
  reason: '',                     // 降级原因（人类可读），失败时必带
  baseCommit: '', headCommit: '',
  committed: [], staged: [], unstaged: [], untracked: [], // 条目或路径，均已剔除 wiki 产物
  deleted: [], renamed: [],       // deleted 为路径数组；renamed 为 {from, path, bucket}
  all: [],                        // 去重排序后的全部路径（含改名两端，含 wiki 产物）
  sourceChanges: [],              // all 中非 wiki 产物
  ignored: [],                    // all 中的 wiki 产物，排序
}
```

`state` / `ok` / `fallback` 矩阵：

| `state` | `ok` | `fallback` | 触发条件与调用方语义 |
| --- | --- | --- | --- |
| `ok` | `true` | `null` | 基线可达且四路采集成功；可用于增量决议 |
| `missing-base` | `true` | `'full'` | 首次编译无基线；**不是采集失败**，仍照常采集工作区四路改动供工作区快照与质量门使用，是否全量由调用方看 `baseCommit` 判断 |
| `no-git` | `false` | `'full'` | `rev-parse HEAD` 失败且 `--is-inside-work-tree !== 'true'`，非 Git 目录 |
| `git-error` | `false` | `'full'` | `rev-parse HEAD` 无输出、或四路任一 Git 命令失败 |
| `unreachable-base` | `false` | `'full'` | 编译基线被 rebase / GC，`cat-file -e <base>^{commit}` 失败，建议全量重编 |
| `unknown` | `false` | `null` | `emptyChangeSet` 的默认初值，仅作为异常兜底模板 |

> `missingBase` 之所以仍返回 `ok: true` 并采集四路改动：首次编译遇到脏工作区时，`native-run.js` 1.9 段需依据 `changeSet.ok` 与 `staged/unstaged/untracked` 数量造工作区快照，质量门也需产物对齐证据；若此时直接返回 `ok: false`，首轮必报 `uncommitted-input → partial`，基线永不推进，形成死循环。

### 3. `lib/compiled-wiki.js`：编译 Wiki 可见性判定

- `isVisibleWikiPath(relativePath)`：与搜索侧对 Wiki 文章的判据共用——`CodeWiki.md` 返回 `true`；其余要求首段为 `.codewiki`、末段以 `.md` 结尾，且 `.codewiki` 之后所有路径段均不以 `_` 开头（`HIDDEN_PREFIX = '_'`）。这与 `lib/engine/apply-plan.js::isArticleProductPath`、`index.js::countWikiArticles` 及 `cw index` 的 `_` 跳过规则同口径，避免把 `_index.md`、`_native-state/` 状态底稿或 `_techdocs/` 算作正式文章。
- `hasCompiledWiki(cwd)`：以迭代栈遍历 `<cwd>/.codewiki`，跳过 `_` 开头的目录与文件，遇到首个 `isVisibleWikiPath` 为真的文件即返回 `true`。**只有 `.codewiki/` 下存在可见文章才算已编译，根目录单独存在 `CodeWiki.md` 不算**；目录不存在（`ENOENT` / `ENOTDIR`）视为未编译，其它读盘错误（权限、IO 故障）向上抛出，避免把故障误判成「未编译」而隐藏问题。

调用点：`index.js::installUpdateReminder` 的 `codewiki:compiled-wiki-first` 系统提示 section——只有确认仓库已有编译好的 Wiki 时，才注入「检索代码时优先使用 `codewiki_search` / `codewiki_read`」的指引。

## 关键数据流与时序

一次编译中，本模块与调度器、原生引擎编排层的协作时序如下：

```mermaid
sequenceDiagram
  participant Trigger as index.js 提交入口 / autoScan
  participant CS as lib/change-set.js
  participant GP as lib/git-paths.js
  participant Job as JobService
  participant NR as lib/engine/native-run.js
  participant NS as lib/engine/native-state.js
  participant WS as lib/engine/workspace-snapshot.js
  participant QG as lib/engine/quality-gate.js

  Trigger->>CS: collectChangeSet(cwd, baseCommit)
  CS->>GP: decodeGitPath / decodeGitPaths
  GP-->>CS: 还原后的真实路径
  CS-->>Trigger: ChangeSet（ok / state / fallback + 四路清单）
  Trigger->>Job: submit({ changeSet 摘要 })
  Job->>NR: runNativeJob({ repoRoot, scope })
  NR->>QG: readCommittedBaseline({ repoRoot })
  QG-->>NR: baseCommit（只认 HEAD 中已提交的 _meta.yaml）
  NR->>CS: collectChangeSet(root, baseCommit)
  CS-->>NR: ChangeSet
  NR->>NS: mergeUnconsumed({ changeSet, prevUnconsumed })
  NS-->>NR: 合并上轮未消费的改动
  Note over NR: 1.5 增量决议：<br/>changeSet.ok + baseCommit + docsDir<br/>+ isUpdateEligible → full | update
  NR->>WS: createWorkspaceSnapshot({ repoRoot, changeSet })
  WS-->>NR: 不挂 ref 的临时 commit（内容与账本对齐）
  NR->>QG: 产物质量门（uncommitted-input 等判据）
```

### 下游如何消费 `ChangeSet`

- **增量决议（`lib/engine/native-run.js` 1.5 段）**：`wantsIncremental` 时若 `!changeSet?.ok` 或 `!baseCommit`，立即回退 `RESOLUTION.FULL` 并记 `fallbackReason`（`变化集不可信（<state>）`）。注意「变化集为空」**不是**跳过引擎的理由：FSoft 的「有没有变」由图 diff 决定，本模块仅决定「增量可不可信」。
- **未消费改动携带（`lib/engine/native-state.js`）**：`mergeUnconsumed` 将 `ChangeSet` 与上一轮 `state.json` 的 `unconsumed` 合并；未提交改动会被引擎真实读到（引擎读工作区文件），但 `cw` 基线只能推进到已提交状态，因此在 `git diff base..HEAD` 出现前持续留在变化集里，不会被「基线前移」洗掉。详见 [工作区清单与文档状态](workspace-manifest-and-documentation-state.md)。
- **工作区快照（`lib/engine/workspace-snapshot.js`）**：`createWorkspaceSnapshot` 统计 `changeSet.staged / unstaged / untracked` 条数，`native-run.js` 1.9 段仅在 `changeSet.ok && dirty > 0` 时用独立 `GIT_INDEX_FILE` 合成不挂 ref 的临时 commit，让 `commitId` 指向真实的树，避免「文章反映工作区、账却指向 HEAD」。
- **更新记录与终态（`lib/update-record.js`、`index.js`）**：`buildUpdateRecord` 接收 `changeSet` 记账；`index.js::attributeChanges` 用 `changeSet.all` 与 `changeSet.renamed[].from` 对照文章 `source_files` 判定是否有未归属变化；`job.changeSet` 摘要随任务落盘供复盘。详见 [更新记录与自动更新守卫](documentation-state-change-tracking-and-job-persistence-update-record-and-guard.md)。
- **质量门与自动提交（`lib/engine/quality-gate.js`、`index.js`）**：`uncommittedSourceChanges` 与 `sameSourceTree` 使用 `-c core.quotepath=false` + `toPosix`；`hasUncommittedSource` 与 `autoCommitWiki` 使用 `withQuotepathOff`，后者在统计提交说明中的文章数时用 `decodeGitPaths` 还原中文路径并按 `_` 前缀排除状态页。产物写集与路径安全见 [原生输出应用与清理](native-output-application-and-cleanup.md)。

## 关键不变量

| 不变量 | 保障机制 |
| --- | --- |
| 变更不能丢 | 四路合一覆盖 committed / staged / unstaged / untracked；`-M` 保留改名关系；`all` 含改名两端 |
| 绝不假装 clean | 采集失败一律 `ok:false` + `state` + `reason` + `fallback='full'`；基线不可达判 `unreachable-base` |
| 产物不污染增量 | `isWikiProduct` 从各 bucket、`deleted`、`renamed` 中剔除 `.codewiki/` 与 `CodeWiki.md`，在 `ignored` 中留痕 |
| 路径安全 | `normChangePath` 丢弃绝对路径与 `..` 上跳；`toPosix` 不做路径折叠，语义由调用方显式判定 |
| 非 ASCII 路径不失真 | 前置 `GIT_QUOTEPATH_OFF` + `decodeGitPath` 字节级解码兜底，两者幂等兼容 |
| 故障不静默伪装成空 | `hasCompiledWiki` 仅吞 `ENOENT`/`ENOTDIR`，其余 IO/权限错误上抛；`collectChangeSet` 的 `git-error` 带截断错误信息 |
| 测试可离线 | `collectChangeSet(cwd, baseCommit, { execFile })` 依赖注入执行器 |

## 与其他模块的关系

| 关联模块 | 交互方式 |
| --- | --- |
| [Documentation_state,_change_tracking,_and_job_persistence](documentation-state-change-tracking-and-job-persistence.md) | 父模块，本页是其「变更采集与路径层」的完整展开；同层还有 [文章契约与修复](documentation-state-change-tracking-and-job-persistence-article-contract-and-repair.md)、[更新记录与自动更新守卫](documentation-state-change-tracking-and-job-persistence-update-record-and-guard.md)、[作业持久化与日志](documentation-state-change-tracking-and-job-persistence-job-persistence-and-logs.md) |
| [Extension_entry_point_and_job_controls](extension-entry-point-and-job-controls.md) | `index.js` 的 `JobService` / `codewiki_generate` / `autoScan` / `autoCommitWiki` 是本模块最主要消费者：提交任务时记录 `changeSet` 摘要、自动提交时用 `withQuotepathOff` 与 `decodeGitPaths` |
| [Engine_orchestration_and_quality_control](engine-orchestration-and-quality-control.md) | `native-run.js` 用 `ChangeSet` 做增量决议与快照触发；`native-state.js`、`apply-plan.js`、`mapping.js`、`quality-gate.js` 复用 `toPosix` 与「跳过 `_` 段」的可见文章口径；引擎执行细节见 [engine_execution_client](engine-execution-client.md) 与 [engine_result_contract_and_quality_gate](engine-result-contract-and-quality-gate.md) |
| [Native_workspace_analysis,_search,_and_validation_toolchain](native-workspace-analysis-search-and-validation-toolchain.md) | 搜索侧 Wiki 可见路径判据与 `isVisibleWikiPath` 共用；`git-paths.js::toPosix` 为路径归一唯一实现供索引与分析侧复用 |
| [Web_client_panel](web-client-panel.md) | 通过任务摘要中的变更与阻塞信息展示变更消化状态 |
| [Build,_packaging_and_configuration](build-packaging-and-configuration.md) | `package.json` 声明 `"type": "module"` 与打包文件清单 `lib`，本模块三个 `.js` 文件随包发布；Node 版本要求 `>=24.9.0` |
