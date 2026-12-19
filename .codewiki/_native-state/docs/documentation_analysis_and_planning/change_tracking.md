# 变更采集（change_tracking）

变更采集模块是增量编译的「眼睛」：它把一次编译需要看见的**全部**改动——已提交、已暂存、工作区未暂存、未跟踪——合并成一个规范化、可序列化的 `ChangeSet`，并把「采不全」的情形显式暴露为降级信号（`state` + `fallback='full'`），让调用方退回全量编译，而不是把「看不见」当成「没变化」。

它由两个文件组成：

- `lib/change-set.js`：四路采集、路径安全归一、分类去重、降级判定，导出 `collectChangeSet`（模块树中记作 `collect`）。
- `lib/git-paths.js`：git 路径输出的两层落差（分隔符、`core.quotepath` 八进制转义）的唯一收口实现，导出 `decodeGitPath`、`decodeGitPaths`、`toPosix`、`withQuotepathOff`、`GIT_QUOTEPATH_OFF`。

---

## 1. 为什么需要这个模块

在融合之前，增量判定只跑 `git diff <last_compiled_commit>..HEAD`。这条命令对三类改动**完全隐形**：

1. 改完代码还没提交（工作区修改）；
2. 只 `git add` 到暂存区、没有提交；
3. 新建文件还没被 git 跟踪。

后果不是「少更新几篇文章」，而是**记账错误**：「改完代码就编译」会把尚未消化的变化当成已消化（基线被前移），文章与源码脱节却一路绿到底，而且下一轮从新基线算变化集，那批改动永久失明。

因此本模块的职责被刻意收窄为一件事：**把四路改动收成一个可信的 `ChangeSet`，并让「不可信」也成为一种可判读的输出**。它不做内容级 diff（不解析 hunk、不算哈希）、不判断哪篇文章过期、不推进基线——那些分别属于增量决议（见 [engine_planning](engine_planning.md) 与 [engine_runtime_state](../engine_runtime_and_platform_foundation/engine_runtime/engine_runtime_state.md)）与落地器（见 [engine_planning_apply](engine_planning/engine_planning_apply.md)）。

---

## 2. 架构与组件关系

```mermaid
flowchart TD
  subgraph CS["lib/change-set.js"]
    C1["collectChangeSet"]
    C2["parseNameStatus"]
    C3["normChangePath"]
    C4["isWikiProduct"]
  end
  subgraph GP["lib/git-paths.js"]
    G1["decodeGitPath"]
    G2["decodeGitPaths"]
    G3["toPosix"]
    G4["withQuotepathOff / GIT_QUOTEPATH_OFF"]
  end
  GIT["git 子进程（execFileSync）"]
  CALLER["调用方：runNativeJob / index.js runStaleUpdate"]

  CALLER --> C1
  C1 --> C2
  C2 --> G1
  C1 --> G2
  C1 --> C3
  C1 --> C4
  C1 --> GIT
  G4 -.->|"可选：-c core.quotepath=false"| GIT
  G3 -.->|"唯一的分隔符归一实现"| OTHER["apply-plan / manifest / mapping / native-state / output / quality-gate"]
```

两个文件的依赖方向是单向的：`change-set.js` 依赖 `git-paths.js`，反向不成立。`git-paths.js` 不依赖任何项目内模块，只依赖 Node 内建能力（`Buffer`），因此可以被任意模块安全引用。

| 关注点 | 承担者 | 说明 |
| --- | --- | --- |
| 调用哪几条 git 命令、如何解释退出码 | `collectChangeSet` | 唯一产生降级语义的地方 |
| `--name-status` 文本 → 结构化条目 | `parseNameStatus` | 处理 `R`/`C` 两列路径、`D` 删除 |
| 路径是否越界、是否指向 wiki 自身产物 | `normChangePath`、`isWikiProduct` | 安全边界 |
| 字节级路径转义还原 | `decodeGitPath` | 中文路径能被 `startsWith('.codewiki/')` 正确命中 |
| 分隔符归一 | `toPosix` | 全仓唯一实现，避免六处各写一份 |

---

## 3. 核心数据结构：ChangeSet

`collectChangeSet(cwd, baseCommit, opts)` 永远返回一个同形状对象（`CHANGE_SET_VERSION = 1`）：

| 字段 | 类型 | 语义 |
| --- | --- | --- |
| `version` | `number` | 结构版本，当前为 `1` |
| `ok` | `boolean` | 采集是否可信。`false` 时**必然**带 `state`、`reason`、`fallback='full'` |
| `state` | `string` | `ok` / `missing-base` / `no-git` / `git-error` / `unreachable-base`（初始化时为 `unknown`） |
| `fallback` | `'full' \| null` | 降级建议，`ok=false` 时恒为 `'full'` |
| `reason` | `string` | 人读的降级原因（已截断到约 200 字符） |
| `baseCommit` | `string` | 传入的编译基线 commit |
| `headCommit` | `string` | `git rev-parse HEAD` 的结果；`missing-base` 时为空串 |
| `committed` | `Entry[]` | `base..HEAD` 的改动 |
| `staged` | `Entry[]` | 索引相对 `HEAD` 的改动（`--cached`） |
| `unstaged` | `Entry[]` | 工作区相对索引的改动 |
| `untracked` | `string[]` | `ls-files --others --exclude-standard` 的结果 |
| `deleted` | `string[]` | 删除路径（已排序，已做「删了又建」对消） |
| `renamed` | `{from, path, bucket}[]` | 改名条目，保留源路径 |
| `all` | `string[]` | **全部**路径（含 wiki 自身产物），已排序去重 |
| `sourceChanges` | `string[]` | `all` 中排除 wiki 产物的部分——**下游应优先用这个** |
| `ignored` | `string[]` | `all` 中被判定为 wiki 产物的部分，显式列出而非静默丢弃 |

`Entry` 的形状：

```js
{ kind: 'modified' | 'deleted' | 'renamed' | 'copied', path: 'a/b.md', status: 'M', from?: 'old/path.md', bucket?: 'committed' | 'staged' | 'unstaged' }
```

`bucket` 字段是在分类阶段**回填**到条目对象上的，因此调用方不必自己记住条目来自哪一路。

> 注意一处容易踩的契约细节：返回的 `committed` / `staged` / `unstaged` / `untracked` / `deleted` / `renamed` **已经过滤掉 wiki 产物**，而 `all` 没有过滤（它同时包含源码与 `.codewiki/` 路径，并且包含改名条目的源路径）。要「源码视图」请用 `sourceChanges`；要「这一轮 git 里发生过什么」才用 `all`。

---

## 4. 采集流程

```mermaid
sequenceDiagram
  participant Caller as "调用方 (runNativeJob / index.js)"
  participant CS as "collectChangeSet"
  participant Git as "git"
  Caller->>CS: collectChangeSet(cwd, baseCommit, {execFile})
  CS->>CS: 校验 baseCommit 非空
  CS->>Git: rev-parse HEAD
  Git-->>CS: headCommit
  CS->>Git: cat-file -e base^{commit}
  Git-->>CS: 基线可达
  CS->>Git: diff --name-status -M base..HEAD
  CS->>Git: diff --name-status -M --cached HEAD
  CS->>Git: diff --name-status -M
  CS->>Git: ls-files --others --exclude-standard
  CS->>CS: parseNameStatus + decodeGitPath + normChangePath
  CS->>CS: 分类去重（all / sourceChanges / ignored）
  CS-->>Caller: ChangeSet{ ok: true, state: 'ok' }
```

### 4.1 前置校验与降级

```mermaid
flowchart TD
  A["开始"] --> B{"baseCommit 非空?"}
  B -->|否| S1["missing-base / fallback=full"]
  B -->|是| C{"rev-parse HEAD 成功?"}
  C -->|否| D{"--is-inside-work-tree == true?"}
  D -->|否| S2["no-git / fallback=full"]
  D -->|是| S3["git-error / fallback=full"]
  C -->|是| E{"cat-file -e base 成功?"}
  E -->|否| S4["unreachable-base / fallback=full"]
  E -->|是| F["四路采集"]
  F --> G{"任一 git 命令抛错?"}
  G -->|是| S5["git-error / fallback=full"]
  G -->|否| H["分类去重 → ok=true, state=ok"]
```

降级原因被刻意分成四类，因为它们指向完全不同的处置动作：

| `state` | 触发条件 | 为什么不能算 clean |
| --- | --- | --- |
| `missing-base` | `baseCommit` 为空（`.codewiki/_meta.yaml` 里没有 `last_compiled_commit`） | 没有增量起点，diff 无从谈起 |
| `no-git` | `rev-parse HEAD` 失败，且 `--is-inside-work-tree` 不是 `true` | 目录不是 git 仓库，任何基于 diff 的推理都无效 |
| `git-error` | `rev-parse HEAD` 失败但确实是 git 仓库；或任一采集命令失败 | 命令出错 ≠ 没有变化，把错误当 clean 会丢变化 |
| `unreachable-base` | 基线 commit 已被 rebase / GC 掉（`cat-file -e` 失败） | 基线不在历史里，`diff base..HEAD` 会失败或给出误导结果，只能全量重编 |

`no-git` 与 `git-error` 的区分不是吹毛求疵：前者要提示用户「这不是仓库」，后者要提示「仓库在但命令出错」，两者的排障路径不同，因此需要多问一句 `rev-parse --is-inside-work-tree`。

### 4.2 四路采集的具体命令

| 路径桶 | 命令 | 覆盖的改动 |
| --- | --- | --- |
| `committed` | `git diff --name-status -M <base>..<HEAD>` | 已提交但尚未被编译消费的变化 |
| `staged` | `git diff --name-status -M --cached HEAD` | `git add` 过但未提交 |
| `unstaged` | `git diff --name-status -M` | 工作区修改（相对索引） |
| `untracked` | `git ls-files --others --exclude-standard` | 新建未跟踪文件（已遵循 `.gitignore`） |

三条 diff 命令都带 `-M`：不开改名检测，一次改名会被拆成「删一个 + 加一个」，下游就看不出一份内容只是换了位置——而「改名」与「删除+新增」对增量 planner 的含义完全不同（前者可以把旧文章的归属迁过去，后者会触发孤儿页判定）。

### 4.3 分类与去重规则

- `all` 收集所有 diff 条目的 `path`、改名条目的 `from`，以及全部 `untracked`。
- **同一路径既删除又重建**：`deletedSet` 中的路径若同时出现在 `untracked` 里，则从删除集剔除。否则 planner 会为一篇仍然存在的文件安排删除动作。
- `sourceChanges = all.filter(p => !isWikiProduct(p))`；`ignored = all.filter(isWikiProduct)`。
- 各桶在返回前统一过滤 wiki 产物，并按需排序（`deleted`、`ignored`、`all` 有序，其余保持 git 输出顺序）。

`.codewiki/`（含目录本身 `.codewiki`）被整体排除在「源码变更」之外：它每次编译都会被重写，算成源码变更会让增量永远处于 dirty 状态、「未映射变更」永远无法清零。注意 `README.md` / `CHANGELOG.md` / `CodeWiki.md` 这类被文章 `source_files` 引用的文档**仍是合法源码**，不在排除之列。

### 4.4 路径安全边界

`normChangePath` 做两件事：把 `\` 归一为 `/`、去掉前导 `./`；同时**直接丢弃**不安全路径：

- 以 `/` 开头的绝对路径；
- 以盘符开头的路径（`/^[A-Za-z]:/`）；
- `..`、以 `../` 开头、或包含 `/../` 的跳出路径。

这些路径不该出现在变更集里——它们一旦进入写集，落地器就可能写到仓库外。丢弃而不是报错，是为了让单条脏输出不至于让整轮采集失败；代价是这类路径在 `ChangeSet` 里不可见，因此它是「安全优先」的取舍。

---

## 5. git 路径解码：`decodeGitPath`

`git-paths.js` 处理两层落差，且**两层都能独立成立**：

1. **`core.quotepath`（默认 true）**：非 ASCII 路径在 `--name-only` / `--name-status` 输出里被写成 `"a/\344\270\255.md"`——八进制字节转义 + 双引号包裹。任何按字面量比较路径的代码（白名单、`startsWith('.codewiki/')`）都会当场失配，于是中文名的 wiki 产物会被当成源码变更塞进 `sourceChanges`，增量 planner 每轮都以为产物是新源码。
2. **转义按字节做**：解开转义不能逐字符还原，必须把字节重新拼成 `Buffer` 再按 UTF-8 解码——一个中文字符是三个 `\NNN`。

对应两个手段：

| 手段 | 作用 | 幂等性 |
| --- | --- | --- |
| `GIT_QUOTEPATH_OFF = ['-c', 'core.quotepath=false']` + `withQuotepathOff(args)` | 让新发起的 git 调用**不再转义**，省一次解码 | 已是关闭状态则不重复前置 |
| `decodeGitPath(p)` | 兜住「已经被转义」的输入：旧记录、外部传入的清单、调用方自己没带参数的 git 调用 | 非「双引号包裹的转义串」原样返回 |

只加参数挡不住已经写进历史记录的清单；只解码则每次都要多绕一层，且 `--name-status` 的 `R100` 行按 tab 切分时，引号包裹的路径仍可能带内嵌转义。所以两者都要。

`decodeGitPath` 的解码规则（保守优先）：

- 只处理「长度 ≥ 2 且首尾都是 `"`」的串，其余原样返回；
- `\NNN`（三位八进制）→ 一个字节；不足三位或含非八进制字符则不认；
- 简单转义表 `\a \b \t \n \v \f \r \" \\` → 对应字节；
- **不认识的转义保留反斜杠本体，不猜**——宁可让上层看见一个陌生的字面量，也不要吐出半个路径；
- 非 ASCII 字符先编码成 UTF-8 字节再入队；代理对（`codePointAt(0) > 0xffff`）跳过低半区，避免重复编码。

`decodeGitPaths(list)` 是整表版本：保持顺序、丢弃空串。

`toPosix(p)` 只做 `\` → `/` 替换，**不 trim、不去 `./`、不做 `path.posix.normalize`**。原因是归一语义只有一种就该只有一处实现（此前同一行代码在 apply-plan / manifest / mapping / native-state / output / quality-gate 六个模块里各抄一份，任何一处漏改就会让同一条路径在两份报告里判不等）；而 `normalize` 会改变 `.` / `..` 的语义，而「上跳」是安全判据，必须由调用方显式判定后再动。

---

## 6. 与下游的集成

```mermaid
flowchart LR
  CS["ChangeSet"] --> MU["mergeUnconsumed (native-state)"]
  PREV["state.json 的 unconsumed"] --> MU
  MU --> EC["effectiveChanges"]
  EC --> RES{"增量决议"}
  RES -->|"可增量"| UPD["action=update（水合上一轮状态）"]
  RES -->|"不可增量"| FULL["action=generate（全量）"]
  CS --> SNAP["createWorkspaceSnapshot"]
  SNAP --> CC["consumedCommit → payload.commitId"]
  CS --> LOG["notes：四路计数"]
```

### 6.1 原生通道的增量决议

`runNativeJob` 读取已提交的编译基线后调用采集（`deps.collectChangeSet ?? realCollectChangeSet`），并把结果作为**证据**参与决议：

- `!changeSet.ok` → 直接判全量，`fallbackReason = 变化集不可信（state）`，终态里可能出现 `incremental-fallback` blocker；
- 采集成功 → 再叠加「受管状态是否完整」「引擎版本是否一致」「基线是否可达」等条件（由 `isUpdateEligible` 判定），任何一项不满足即退回全量；
- 决议现场（`changes` / `changeCount` / `unconsumed` / `consumedNow` / `dropped` / `changeSetState`）随结果与 `state.json` 一起输出，失败时也能看出「这一轮本来打算增量、卡在哪一步」。

### 6.2 跨轮未消费账目：`mergeUnconsumed`

采集只管「这一轮 git 看得见什么」，跨轮携带由 `native-state.mergeUnconsumed` 完成，规则是：

- `staged` / `unstaged` / `untracked` 一律算「尚未消费」，进 `unconsumed`；
- 上一轮携带的条目，只有本轮出现在 `committed` 里才算被消化（进 `consumedNow`）；
- 上一轮携带、但本轮**四路都看不见**的条目是「死条目」：文件已被删掉又从未提交，按「只有 committed 才算消化」会被永久携带。它们进 `dropped`，并记一条 note；
- `effectiveChanges = sourceChanges ∪ unconsumed`，这是引擎与质量门判断「消化了什么」的共同基准。

这条规则解释了为什么 `ChangeSet` 必须区分「四路」而不是直接给一个 `all`：携带语义依赖「哪一路」。

### 6.3 工作区快照

`createWorkspaceSnapshot` 只读 `staged` / `unstaged` / `untracked` 三个桶的长度：三者全为 0 时不造快照（HEAD 本身就是准确的对应关系，多造一个内容相同的 commit 只会让 metadata 指向一个没人认识的 sha）；有脏改动时用独立 `GIT_INDEX_FILE` 造一棵真实树并 `commit-tree`，不写任何 ref。这样引擎读到的内容与本轮记账的 `commitId` 才对得上。

### 6.4 文件级归属判定

`index.js` 的 `runStaleUpdate` 在原生通道关闭时仍走旧路径：它用 `collectChangeSet` + 每篇文章的 `source_files` 做「文件级归属」，只有每个源码变更都被某篇文章认领（或它是一次改名的源路径），才允许 `cw meta update` 推进基线；否则拒绝并报告未归属清单。采集失败（`!ok`）时直接返回 `{ needFull: true }`，把决定权交给全量编译。

---

## 7. 设计不变量

1. **绝不假装 clean。** 任何采不到、看不懂的情形都返回 `ok=false` 且 `fallback='full'`，调用方据此退回全量。把「采不到」当成「没变化」是本模块存在之前最严重的缺陷形态。
2. **降级必须可判读。** `state` 区分原因，`reason` 给人看，二者与 `fallback` 同时出现；没有「只给 ok=false 不说为什么」的分支。
3. **路径先归一、再比较。** 所有来自 git 的路径都要过 `decodeGitPath` → `normChangePath`，否则中文路径与 Windows 反斜杠会让同一份文件在两处判不等。
4. **不越界。** 绝对路径、盘符路径、`..` 跳出路径一律丢弃，不进入变更集。
5. **只做 name-status，不做内容分析。** 内容级判断（符号、依赖、归属）由引擎与质量门负责；本模块保持薄，才能被离线单测覆盖。
6. **可注入的执行器。** `opts.execFile(cmd, args) -> stdout` 是唯一的副作用出口，真实链路用 `execFileSync`（`cwd` 固定、`maxBuffer` 16MB、`stdio` 静默 stdin），测试给假执行器即可完全离线。

---

## 8. 运行环境与打包

- 包为 ESM（`package.json` 中 `"type": "module"`），本模块使用 `import { execFileSync } from 'node:child_process'` 与 `node:buffer` 的 `Buffer`，无第三方依赖。
- 要求 Node `>= 24.9.0`（见 `package.json` 的 `engines` 字段），`lib` 目录整体随包发布（`files` 含 `lib`，排除 `lib/**/__pycache__`），因此这两个文件是运行时产物的一部分，不是构建期脚本。
- 与 Python 引擎通道无关：本模块只依赖宿主环境里的 `git` 可执行文件，缺失时表现为 `git-error` / `no-git` 降级，而不是崩溃。

---

## 9. 相关文档

- 上层模块：[documentation_analysis_and_planning](../documentation_analysis_and_planning.md)
- 兄弟模块：[article_processing](article_processing.md)（文章契约与修复）、[engine_planning](engine_planning.md)（增量决议、质量门、落地计划）
- 增量决议与受管状态：[engine_runtime_state](../engine_runtime_and_platform_foundation/engine_runtime/engine_runtime_state.md)
- 落地器（写盘 / 索引 / 基线 / 提交与回滚）：[engine_planning_apply](engine_planning/engine_planning_apply.md)
- 引擎调用与协议读取：[engine_runtime_execution_client](../engine_runtime_and_platform_foundation/engine_runtime/engine_runtime_execution/engine_runtime_execution_client.md)
- 任务编排与编译入口（`runStaleUpdate` 的宿主侧）：[plugin_entry](../user_interface_and_job_orchestration/plugin_entry.md)、job_management