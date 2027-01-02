# 变更采集与增量凭据（engine_change_tracking）

`engine_change_tracking` 是 CodeWiki 生成引擎流水线的**变更感知入口**，核心实现位于 `lib/change-set.js`。它的唯一职责是：把一次编译需要「看见」的全部源码改动——`committed`、`staged`、`unstaged`、`untracked` 四路合一——收成一个规范化、可序列化的 `ChangeSet`，并在采集不可信时显式暴露降级信号（`state` + `fallback='full'`），让上游退回全量编译，绝不把「采不全」伪装成「工作区干净」。

本文聚焦变更采集本身；增量决议、受管状态水合与引擎协议详见 [CodeWiki_Generation_Engine_Pipeline/engine.md](../engine.md)、[CodeWiki_Generation_Engine_Pipeline/engine_3.md](../engine_3.md) 与 [CodeWiki_Generation_Engine_Pipeline/engine/engine_protocol_client.md](engine_protocol_client.md)。

---

## 1. 设计动机与问题背景

旧版 `cw status` 只执行 `git diff <last_compiled_commit>..HEAD`，导致三类改动对它完全隐形：

1. 修改完代码但**尚未提交**（工作区修改）；
2. 仅 `git add` 到暂存区但未提交；
3. 新建文件尚未被跟踪（untracked）。

后果是「改完代码就编译」会把未消化的变化当成已消化、把基线前移，文章与源码逐渐脱节却一路绿灯。本模块正是为修复这一审计缺陷而引入，并确立两条原则：

- **变更不能丢**：四路全部采集，且改名（-M）作为独立语义保留；
- **采不全必须举证**：任何无法确认的情景都返回 `ok=false`（或 `state='missing-base'`）并带 `fallback='full'`，由调用方走全量，而不是返回空变更集。

模块只做只读的 `git` 查询，不修改工作区、暂存区或 ref；通过依赖注入 `opts.execFile` 支持离线单元测试，生产链路默认使用 `node:child_process` 的 `execFileSync`。

---

## 2. 核心 API 与数据结构

### 2.1 导出符号（`lib/change-set.js`）

| 导出 | 类型/签名 | 作用 |
| --- | --- | --- |
| `CHANGE_SET_VERSION` | `1` | `ChangeSet` 结构版本，随结果落盘/进证据字段 |
| `collectChangeSet` | `(cwd, baseCommit, opts = {}) => ChangeSet` | 主入口；`opts.execFile(cmd, args) -> stdout` 抛错代表命令失败 |
| `parseNameStatus` | `(out) => Entry[]` | 解析 `git diff --name-status` 输出，含 R/C 两列路径处理 |
| `normChangePath` | `(p) => string \| null` | 路径归一（POSIX 相对路径）；越界/绝对路径返回 `null` 丢弃 |
| `isWikiProduct` | `(relPath) => boolean` | 判定是否为 `.codewiki` / `.codewiki/` 下的引擎产物，或 `WIKI_ENTRY_NAME`（Wiki 入口文件本身） |

内部辅助：`defaultExecFile(cwd)`（构造带 `encoding:'utf8'`、`maxBuffer: 16MB`、`stdio:['ignore','pipe','pipe']` 的 `execFileSync` 包装）、`emptyChangeSet(baseCommit, overrides)`（失败/降级时的统一空集合构造）、以及局部 `collect(label, args)`（为每路 git 命令附加中文错误标签）。

### 2.2 `ChangeSet` 结构

```js
{
  version: 1,               // CHANGE_SET_VERSION
  ok: true | false,         // 采集本身是否可信
  state: 'ok' | ...,        // 详见 5.2 节降级矩阵
  fallback: null | 'full',  // 非 null 时调用方必须退回全量
  reason: '',               // 降级原因（中文，截断防超长）
  baseCommit: '',           // 上次成功编译的基线（cw _meta.yaml:last_compiled_commit）
  headCommit: '',           // 本轮读到的 HEAD

  committed: [ /* Entry，已过滤 wiki 产物 */ ],
  staged:    [ /* Entry，已过滤 wiki 产物 */ ],
  unstaged:  [ /* Entry，已过滤 wiki 产物 */ ],
  untracked: [ '相对路径', ... ],
  deleted:   [ '相对路径', ... ],        // 去重、排序、已过滤
  renamed:   [ { from, path, bucket }, ... ],
  all:       [ '相对路径', ... ],        // 含改名两端，且**含** wiki 产物路径
  sourceChanges: [ '相对路径', ... ],    // all 去掉 isWikiProduct
  ignored:   [ '相对路径', ... ],        // all 中的 isWikiProduct，排序
}
```

`Entry`（`committed` / `staged` / `unstaged` 的元素）形如：

- 普通修改：`{ kind: 'modified', path, status, bucket }`
- 删除：`{ kind: 'deleted', path, status, bucket }`
- 改名/复制：`{ kind: 'renamed' | 'copied', from, path, status, bucket }`

其中 `bucket` 由分类阶段注入，取值是 `'committed' | 'staged' | 'unstaged'`；`status` 保留 git 原始状态码（如 `M`、`A`、`D`、`R100`、`C085`）。

> 关键细节：`all` 不排除 wiki 产物路径，而其它路径清单（`committed`、`staged`、`unstaged`、`untracked`、`deleted`、`renamed`）与 `sourceChanges` 均排除。因此「是否有未映射变化」应基于 `sourceChanges`，而「完整路径集合」用 `all`。

---

## 3. 架构与模块依赖

```mermaid
flowchart LR
  subgraph CS["engine_change_tracking（lib/change-set.js）"]
    MAIN["collectChangeSet"]
    PARSE["parseNameStatus"]
    NORM["normChangePath"]
    WIKI["isWikiProduct"]
    EMPTY["emptyChangeSet"]
  end

  GIT["git CLI<br/>目标仓库 cwd"] -->|"rev-parse / cat-file / diff / ls-files"| MAIN
  MAIN --> PARSE
  MAIN --> NORM
  MAIN --> WIKI
  MAIN --> EMPTY
  MAIN -->|"ChangeSet"| NR

  GPP["lib/git-paths.js<br/>decodeGitPath / decodeGitPaths"] -->|"八进制转义路径还原"| PARSE
  GPP -->|"untracked 路径解码"| MAIN

  subgraph PIPE["CodeWiki 引擎流水线"]
    NR["lib/engine/native-run.js<br/>1.5 增量决议 / 1.9 工作区快照"]
    NS["lib/engine/native-state.js<br/>mergeUnconsumed / isUpdateEligible"]
    SNAP["lib/engine/workspace-snapshot.js<br/>createWorkspaceSnapshot"]
    GATE["lib/engine/quality-gate.js<br/>gateNativeOutput / assessBaseline"]
    APPLY["lib/engine/apply-plan.js<br/>applyNativeOutput（noChanges 短路）"]
  end

  NS -->|"unconsumed / effectiveChanges"| NR
  NR -->|"changeSet.ok 且 dirty>0"| SNAP
  NR -->|"commitId = 快照或 HEAD"| ENG["Python 原生引擎<br/>generate / update"]
  ENG --> GATE
  GATE --> APPLY
  CS -.->|"路径编码约定"| GATE
```

依赖与相关文档：

- `lib/git-paths.js::decodeGitPath` / `decodeGitPaths`：还原 `core.quotepath=true` 下的八进制转义路径，见 [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md](../../Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md)。
- `lib/engine/native-run.js`、`lib/engine/native-state.js`：增量决议、未消费账本合并、工作区快照触发，见 [CodeWiki_Generation_Engine_Pipeline/engine_3.md](../engine_3.md)。
- `lib/engine/workspace-snapshot.js`、`lib/engine/quality-gate.js`：未提交改动的临时 commit 合成与产物对齐门禁，见 [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md](../../Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md)。
- `lib/engine/apply-plan.js`：消费 `noChanges` 裁决决定是否短路落地，见 [CodeWiki_Generation_Engine_Pipeline/engine/engine_apply_plan.md](engine_apply_plan.md)。
- `lib/engine/contract.js`：引擎结果契约校验，保证 `outcome` / `blockers` 与降级语义一致，见 [CodeWiki_Generation_Engine_Pipeline/engine_2.md](../engine_2.md)。
- `lib/engine/client.js`：引擎协议客户端，见 [CodeWiki_Generation_Engine_Pipeline/engine/engine_protocol_client.md](engine_protocol_client.md)。
- 宿主调度与命令入口（自动调度、面板、工具注册）见 [Extension_UI,_Command_Controller,_and_Host_Integration/index.js.md](../../Extension_UI,_Command_Controller,_and_Host_Integration/index.js.md)；插件包清单与运行环境声明见 [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine.md](../../Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine.md) 中的 `package.json`（ESM、`node >=24.9.0`、随包发布 `lib`）。

---

## 4. 采集流程与数据流

### 4.1 主流程

```mermaid
flowchart TD
  A["collectChangeSet(cwd, baseCommit, opts)"] --> B["base = trim(baseCommit)<br/>run = opts.execFile ?? defaultExecFile(cwd)"]
  B --> C{"git rev-parse HEAD 成功？"}
  C -->|"失败"| D{"git rev-parse --is-inside-work-tree<br/>== true？"}
  D -->|"否"| E["emptyChangeSet<br/>ok=false, state=no-git, fallback=full"]
  D -->|"是"| F["emptyChangeSet<br/>ok=false, state=git-error, fallback=full"]
  C -->|"成功但无输出"| F
  C -->|"成功"| G["headCommit 就绪"]
  G --> H{"base 非空？"}
  H -->|"否：missingBase=true"| J["跳过基线可达性检查<br/>committed = []"]
  H -->|"是"| I{"git cat-file -e 校验基线 commit 对象<br/>成功？"}
  I -->|"失败"| K["emptyChangeSet<br/>ok=false, state=unreachable-base, fallback=full"]
  I -->|"成功"| L["四路采集"]
  J --> L

  L --> M["committed: git diff --name-status -M base..headCommit"]
  L --> N["staged: git diff --name-status -M --cached HEAD"]
  L --> O["unstaged: git diff --name-status -M"]
  L --> P["untracked: git ls-files --others --exclude-standard"]

  M --> Q{"四路任意命令抛错？"}
  N --> Q
  O --> Q
  P --> Q
  Q -->|"是"| R["emptyChangeSet<br/>ok=false, state=git-error, fallback=full"]
  Q -->|"否"| S["分类 + 去重 + 产物过滤"]
  S --> T["返回 ChangeSet<br/>state = missingBase ? missing-base : ok<br/>fallback = missingBase ? full : null"]
```

### 4.2 执行的 git 命令清单

| 阶段 | 命令 | 说明 |
| --- | --- | --- |
| HEAD 有效性 | `git rev-parse HEAD` | 失败时追加 `git rev-parse --is-inside-work-tree` 区分「非 git 目录」与「git 命令出错」 |
| 基线可达性 | `git cat-file -e <base>^{commit}` | 仅在 `base` 非空时执行；基线被 rebase/GC 掉则不可计算增量 |
| committed | `git diff --name-status -M <base>..<headCommit>` | `missingBase` 时跳过，直接置空 |
| staged | `git diff --name-status -M --cached HEAD` | 暂存区相对 HEAD 的变化 |
| unstaged | `git diff --name-status -M` | 工作区相对暂存区的变化 |
| untracked | `git ls-files --others --exclude-standard` | 遵守 `.gitignore`，经 `decodeGitPaths` + `normChangePath` 处理 |

`-M` 开启改名检测：否则一次改名会被拆成「删一个 + 加一个」，下游 planner 就看不出「同一份内容换了位置」。`--name-status` 输出经 `parseNameStatus` 解析；每路命令的错误信息截断到 200 字符并冠以 `${label} 采集失败：` 前缀。

### 4.3 路径解析与归一化

```mermaid
flowchart LR
  RAW["git --name-status 原始行"] --> SPLIT["按 TAB 切分：status / path（R,C 含 from,to）"]
  SPLIT --> DEC["decodeGitPath<br/>还原八进制字节转义路径"]
  DEC --> NORM["normChangePath<br/>反斜杠转正斜杠 / trim / 去 ./<br/>拒绝绝对路径与 .. 越界"]
  NORM -->|"null：不安全路径"| DROP["丢弃"]
  NORM -->|"合法相对路径"| ENTRY["Entry：modified / deleted / renamed / copied"]
  ENTRY --> WIKI{"isWikiProduct<br/>.codewiki / .codewiki/ 前缀或 WIKI_ENTRY_NAME？"}
  WIKI -->|"是"| IGN["ignored（仅在 all/ignored 留痕）"]
  WIKI -->|"否"| SRC["sourceChanges 与四路明细"]
```

- `decodeGitPath` 处理 git `core.quotepath=true` 生成的双引号包裹八进制字节序列（如 `"a/\344\270\255.md"`），也处理简单转义与 UTF-8 多字节/代理对；对未关闭 `quotepath` 的输出是幂等的。若不还原，中文名的 `.codewiki/` 产物无法被 `isWikiProduct` 命中，会被误当作源码变更塞进 `sourceChanges`，令增量轮每轮都以为产物是新源码。
- `normChangePath` 把 Windows 反斜杠统一为 `/`；拒绝以 `/` 或 `[A-Za-z]:` 开头的绝对路径，以及 `../`、`/../`、`..` 这类越界路径，直接返回 `null`。
- `isWikiProduct` 排除 `.codewiki`、`.codewiki/` 前缀以及 `WIKI_ENTRY_NAME`（Wiki 入口文件本身）；`README.md`、`CHANGELOG.md`、`CodeWiki.md` 这类被文章 `source_files` 引用的文档仍是合法源码。产物目录与入口文件每次编译都会被重写，若计入源码变更会导致增量永远 dirty、「未映射变更」永远无法清零。

### 4.4 合并、分类与去重

1. 遍历 `{ committed, staged, unstaged }` 三个 `Entry` 桶：把 `e.path` 加入 `allSet`；`deleted` 加入 `deletedSet`；`renamed` 额外把 `e.from` 加入 `allSet` 并记入 `renamed[]`（携带 `bucket`）；给每个 `Entry` 写上 `bucket`。
2. `untracked` 的路径全部加入 `allSet`。
3. **删后重建修正**：对 `deletedSet` 中同时出现在 `untracked` 的路径移除删除标记——文件当前仍然存在，否则 planner 会为一篇还在的文件安排 `delete` action。
4. `all = [...allSet].sort()`；`sourceChanges = all.filter(!isWikiProduct)`；`ignored = all.filter(isWikiProduct).sort()`；四路明细与 `deleted` 按条目路径过滤，`renamed` 按目标 `path` 过滤（其中 `deleted` 另做排序）。

---

## 5. 与引擎流水线的协作

### 5.1 增量决议、未消费账本与快照对齐

```mermaid
sequenceDiagram
  participant NR as native-run.js
  participant CS as change-set.js
  participant GIT as git CLI
  participant NS as native-state.js
  participant SNAP as workspace-snapshot.js
  participant ENG as Python 原生引擎

  NR->>CS: collectChangeSet(root, baseCommit)
  CS->>GIT: rev-parse / cat-file / diff -M / ls-files
  GIT-->>CS: 四路路径清单
  CS-->>NR: ChangeSet（ok, state, fallback, 四路明细）

  NR->>NS: mergeUnconsumed({changeSet, prevUnconsumed})
  NS-->>NR: unconsumed / consumedNow / dropped / effectiveChanges
  Note over NR: 若 !changeSet.ok 或缺 baseCommit<br/>或被管状态不完整/版本漂移 → resolution=FULL
  NR->>NS: isUpdateEligible(stateDir, root, baseCommit, engineVersion, headCommit)

  opt changeSet.ok 且 staged+unstaged+untracked > 0
    NR->>SNAP: createWorkspaceSnapshot({repoRoot, changeSet})
    SNAP-->>NR: 临时 commit sha（不挂 ref）
  end
  Note over NR: consumedCommit = 快照 sha ?? changeSet.headCommit
  NR->>ENG: runEngine(action=update/generate, commitId=consumedCommit)
  ENG-->>NR: result + metadata.generation_info.commit_id
```

关键协作点：

- **增量决议（native-run.js 1.5 段）**：`changeSetImpl = deps.collectChangeSet ?? realCollectChangeSet`，基线来自 `readCommittedBaseline`；若 `collectChangeSet` 抛异常，native-run 兜底构造 `{ ok:false, state:'git-error', fallback:'full', ... }`。`!changeSet?.ok` 或 `!baseCommit` 直接把 `fallbackReason` 置为全量原因，`resolution` 取 `FULL`；否则在 `isUpdateEligible` 通过且能水合受管状态时走 `UPDATE`（action=`update`），否则 `FULL`（action=`generate`）。`state`、`ok`、`headCommit`、有效变化与未消费清单均写入 `inc` 证据字段。
- **只有 committed 才算消化（native-state.js `mergeUnconsumed`）**：`staged` / `unstaged` / `untracked` 一律进入 `pendingNow` 并作为 `unconsumed` 携带到下一轮；上一轮 `prevUnconsumed` 只有在当前 `committed` 中出现才算 `consumedNow`，在 `deleted`/`renamed`/`pendingNow` 中可见但仍未提交则继续携带，git 完全看不见的旧账（如被删除的临时目录）作为死条目 `dropped`。`effectiveChanges = sourceChanges ∪ unconsumed`（去重排序），供引擎与质量门判断「消化了什么」。
- **工作区快照（native-run.js 1.9 段）**：FSoft 只从 `<old_commit>..<new_commit>` 取 diff，但读的是工作区文件；若 `commitId` 记 HEAD，未提交部分就会在下一轮被当成已消化。因此当 `changeSet?.ok && dirty > 0`（`staged + unstaged + untracked`）时，`createWorkspaceSnapshot` 用独立 `GIT_INDEX_FILE` 合成一个不挂任何 ref 的临时 commit，并把 `consumedCommit`（快照 sha，否则 `changeSet.headCommit`）作为 `commitId` 下发给引擎。**这就是 `missing-base` 仍必须返回 `ok:true` 并照常采集四路改动的原因**：否则首次编译的脏工作区既造不出快照，又会让质量门看见脏文件却拿不到产物对齐证据，陷入 `uncommitted-input → partial → 基线永不推进` 的死循环。
- **质量门与落地器**：`gateNativeOutput` 通过 `assessBaseline` 核对 `requireCommittedInput`、`consumedInputCommit`、`inputCommit` 与 `baseline.consumedInput`，决定 `outcome`、`blockers` 和 `baselineEligible`；`applyNativeOutput` 则依据「引擎与四路变化集均无变化」的 `noChanges` 裁决决定 `idle` 短路（存在残留页或待规范化落地页时有例外）。详见 [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md](../../Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md) 与 [CodeWiki_Generation_Engine_Pipeline/engine/engine_apply_plan.md](engine_apply_plan.md)。

### 5.2 `state` / `ok` / `fallback` 降级矩阵

| `ok` | `state` | `fallback` | 触发条件 | 上游行为 |
| --- | --- | --- | --- | --- |
| `true` | `ok` | `null` | HEAD 与基线均可达，四路采集成功 | 可按 `sourceChanges` / `unconsumed` 做增量决议 |
| `true` | `missing-base` | `'full'` | `baseCommit` 为空（首次编译），但仍完成工作区四路采集 | 不能算增量；四路明细供快照合成与质量门记账 |
| `false` | `no-git` | `'full'` | `rev-parse HEAD` 失败且 `--is-inside-work-tree` 不为 `true` | 采集不可信，退回全量 |
| `false` | `git-error` | `'full'` | `rev-parse HEAD` 无输出、在工作树内仍失败，或任一采集命令抛错 | 退回全量并携带 `reason` |
| `false` | `unreachable-base` | `'full'` | `git cat-file -e <base>^{commit}` 失败（rebase/GC） | 退回全量，提示建议全量重编 |

任何 `ok=false` 的返回都由 `emptyChangeSet` 构造：四路明细、路径清单全为空数组，`headCommit` 除 `unreachable-base` 外为空，`reason` 说明具体原因。`fallback='full'` 是**必须遵守的信号**，绝不把空集合解释为「没有变化」。

### 5.3 核心不变量

1. **四路完备**：`committed`、`staged`、`unstaged`、`untracked` 全部进入 `all`；只有 `missingBase` 才跳过 committed diff。
2. **可证伪降级**：采集失败或基线不可达时 `ok=false`；无基线时虽 `ok=true`，但 `state='missing-base'` 且 `fallback='full'`，不会被误判为可增量。
3. **路径安全**：所有路径经 `decodeGitPath` + `normChangePath`，绝对路径与 `..` 越界一律丢弃；反斜杠统一为 `/`。
4. **产物与源码分离**：`.codewiki/` 与 `WIKI_ENTRY_NAME` 只留在 `all` / `ignored`，不污染 `sourceChanges` 与四路明细。
5. **改名保真**：`-M` 开启改名检测，`all` 同时包含 `from` 与 `path`，`renamed[]` 保留来源、目标与所属 bucket。
6. **只增不误删**：同一路径既出现在 `deleted` 又在 `untracked` 中时，不标记为删除。

---

## 6. 测试与运维要点

- **离线单测**：`collectChangeSet(cwd, baseCommit, { execFile })` 允许注入假执行器，按 `['git', args]` 返回 stdout 或抛错，即可覆盖四路输出、R/C 改名行、八进制中文路径、基线不可达、非 git 目录等场景而无需真实 git 仓库。
- **运行环境**：生产实现依赖本机 `git` CLI 与 Node ESM（`package.json` 声明 `node >=24.9.0`）；`execFileSync` 的 `maxBuffer` 为 16 MiB，超大体量 diff 会抛错并降级为 `git-error` + `fallback='full'`。
- **跨平台路径**：Windows 下 git 可能输出反斜杠或带引号的八进制字节路径，两条归一化措施共同保证 `.codewiki/` 过滤与下游路径比对一致。
- **与 Python 引擎的边界**：本模块不解析 `cw status`，也不依赖 FSoft Python 环境（`tools/fsoft-engine/setup-env.sh` 仅用于引擎环境准备）；它是纯 Node + git 的前置证据层。

---

## 7. 相关文档

- 父模块：[CodeWiki_Generation_Engine_Pipeline/engine.md](../engine.md)、[CodeWiki_Generation_Engine_Pipeline.md](../../CodeWiki_Generation_Engine_Pipeline.md)
- 同层模块：[engine_article_governance.md](engine_article_governance.md)、[engine_apply_plan.md](engine_apply_plan.md)、[engine_protocol_client.md](engine_protocol_client.md)
- 引擎契约与桥接：[CodeWiki_Generation_Engine_Pipeline/engine_2.md](../engine_2.md)
- 原生运行与受管状态：[CodeWiki_Generation_Engine_Pipeline/engine_3.md](../engine_3.md)
- 工作区快照、质量门与路径解码：[Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md](../../Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md)
- 宿主集成与自动调度：[Extension_UI,_Command_Controller,_and_Host_Integration.md](../../Extension_UI,_Command_Controller,_and_Host_Integration.md)
