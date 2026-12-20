---
title: 变更集采集模块
type: module
source_files:
  - lib/change-set.js
tags: []
generated_by: fsoft-native
fsoft_page: root/root_change_set.md
---
# 变更集采集模块

## 简介

`root_change_set` 是 dsh-codewiki 的**变更事实来源**。它只做一件事：把一次编译需要「看见」的全部改动——**committed / staged / unstaged / untracked 四路**——收成一个规范化、可序列化的 `ChangeSet`。

它修复了一个经审计确认的缺陷：Rust CLI `cw status` 只跑 `git diff <last_compiled_commit>..HEAD`，于是三类改动对它完全隐形——改完代码还没提交的工作区修改、只 `git add` 到暂存区没提交的改动、新建但还未跟踪的文件。结果是「改完代码就编译」会把未消化的变化当成已消化（基线被前移），文章与源码脱节却一路绿到底。

本模块的核心原则只有两条：

1. **变更不能丢**：四路合一，改名按 `-M` 检测，删除后重建按「当前存在就不是删除」处理。
2. **采不全必须显式暴露**：任何无法可靠采集的情形都返回 `ok=false` + `state` + `reason` + `fallback='full'`，让调用方退回全量编译，绝不假装 clean。

模块只包含一个源文件 `lib/change-set.js`，对外核心入口是 `collectChangeSet`。该文件在 `package.json` 的 `files` 清单中随 `lib` 目录一起发布；由于 `exports` 只开放 `.` 与 `./client`，本模块是**内部实现**，不暴露给插件消费者。

---

## 1. 模块定位与职责

| 维度 | 说明 |
| --- | --- |
| 职责边界 | 只负责「采集与规范化」，不写盘、不判文章归属、不推进基线 |
| 输入 | `cwd`（仓库工作目录）、`baseCommit`（上次成功编译的基线 commit）、可选 `opts.execFile` |
| 输出 | `ChangeSet` 对象，成功态 `ok=true`，失败态 `ok=false` 且带 `fallback='full'` |
| 依赖注入 | `opts.execFile(cmd, args) -> stdout` 用于离线单测；生产链路用 `execFileSync` |
| 上游调用方 | `index.js` 的 `generateToolDefinition`、原生引擎的 `runNativeJob` |
| 下游消费者 | 文件级归属判定、增量决议、工作区快照、受管状态与落地器 |

详细的调用链与相关模块见 [第 8 节](#8-在系统中的应用) 与 [相关文档](#11-相关文档)。

---

## 2. 核心组件与 API

| 导出 | 类型 | 作用 |
| --- | --- | --- |
| `CHANGE_SET_VERSION` | 常量 `1` | 变更集结构版本号，随结果返回，便于序列化后的兼容性判断 |
| `collectChangeSet(cwd, baseCommit, opts)` | 主函数 | 四路采集并规范化，返回 `ChangeSet` |
| `isWikiProduct(relPath)` | 工具函数 | 判断路径是否属于 wiki 自身产物目录（`.codewiki/`） |
| `normChangePath(p)` | 工具函数 | 路径归一：反斜杠转 `/`、去掉 `./`、拒绝绝对路径与 `../` 越界 |
| `parseNameStatus(out)` | 工具函数 | 解析 `git diff --name-status` 输出，含 `R`/`C` 双路径与引号路径解码 |

### 2.1 内部 `collect` 闭包

`collectChangeSet` 内部定义了一个 `collect(label, args)` 闭包，统一执行四路 git 命令，并把异常包装成 `${label} 采集失败：...`。这是模块树中标注的 `collect` 组件；它不单独导出，只服务于主函数。

```javascript
const collect = (label, args) => {
  try { return parseNameStatus(git(args)) } catch (err) {
    throw new Error(`${label} 采集失败：${String(err?.message ?? err).slice(0, 200)}`)
  }
}
```

---

## 3. ChangeSet 数据结构

### 3.1 字段一览

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `version` | number | 固定为 `CHANGE_SET_VERSION`（1） |
| `ok` | boolean | 采集是否成功；`false` 时**必须**带 `state` 与 `fallback='full'` |
| `state` | string | 采集状态枚举，见下表 |
| `fallback` | `null \| 'full'` | `full` 表示调用方必须退回全量编译 |
| `reason` | string | 失败原因，截断到 120–200 字符，供面板与日志展示 |
| `baseCommit` | string | 传入的编译基线 commit |
| `headCommit` | string | 当前 HEAD；仅在 HEAD 解析成功后填充 |
| `committed` | array | 基线到 HEAD 之间的改动条目 |
| `staged` | array | 暂存区改动条目（`git diff --cached HEAD`） |
| `unstaged` | array | 工作区未暂存改动条目（`git diff`） |
| `untracked` | array | 未跟踪文件路径列表（`git ls-files --others --exclude-standard`） |
| `deleted` | array | 删除路径列表（已排除「删了又重建」的路径） |
| `renamed` | array | 改名条目，形如 `{ from, path, bucket }` |
| `all` | array | 四路路径的完整去重并排序集合，**含 wiki 产物路径** |
| `sourceChanges` | array | `all` 中排除 wiki 产物后的源码变更 |
| `ignored` | array | `all` 中属于 wiki 产物的路径，已排序 |

每个 `committed`/`staged`/`unstaged` 条目形如：

```javascript
{ kind: 'renamed' | 'copied' | 'deleted' | 'modified', from?, path, status, bucket }
```

其中 `from` 只在 `R`/`C` 时出现，`bucket` 是 `committed`/`staged`/`unstaged` 之一。`copied` 条目目前不参与 `renamed` 汇总，只按 `path` 计入 `all`。

### 3.2 `state` 枚举

| state | 触发条件 | 语义 |
| --- | --- | --- |
| `ok` | 四路采集全部成功 | 变更集可信，可以据此做增量决议 |
| `missing-base` | `baseCommit` 为空 | 没有编译基线，无法计算增量 |
| `no-git` | `git rev-parse HEAD` 失败且 `--is-inside-work-tree` 不为 `true` | 不是 git 仓库或无法读取 HEAD |
| `git-error` | HEAD 解析失败、无输出，或四路采集中任一命令失败 | git 命令执行错误 |
| `unreachable-base` | `git cat-file -e <base>^{commit}` 失败 | 基线被 rebase/GC 掉，diff 无从谈起 |

除 `ok` 外，所有状态均返回 `fallback='full'`。`emptyChangeSet()` 统一构造失败态骨架，保证字段完整、可序列化。

---

## 4. 架构与依赖关系

```mermaid
flowchart TB
    subgraph Callers["调用方"]
        A1["index.js<br/>generateToolDefinition"]
        A2["native-run.js<br/>runNativeJob"]
    end
    subgraph Module["root_change_set"]
        B1["collectChangeSet<br/>主入口"]
        B2["collect 闭包<br/>四路命令执行"]
        B3["parseNameStatus"]
        B4["normChangePath<br/>isWikiProduct"]
    end
    subgraph Deps["底层依赖"]
        C1["node:child_process<br/>execFileSync"]
        C2["git-paths.js<br/>decodeGitPath / decodeGitPaths"]
    end
    subgraph Consumers["下游消费者"]
        D1["index.js<br/>attributeChanges 文件级归属"]
        D2["native-state<br/>mergeUnconsumed / isUpdateEligible"]
        D3["workspace-snapshot<br/>createWorkspaceSnapshot"]
        D4["native-run<br/>state payload / inc 证据"]
    end
    A1 --> B1
    A2 --> B1
    B1 --> B2
    B2 --> B3
    B3 --> B4
    B1 --> C1
    B3 --> C2
    B2 --> C2
    B1 --> D1
    B1 --> D2
    B1 --> D3
    B1 --> D4
```

### 依赖说明

- **`node:child_process`**：默认执行器 `defaultExecFile(cwd)` 用 `execFileSync` 调用 git，固定 `encoding: 'utf8'`、`stdio: ['ignore','pipe','pipe']`、`maxBuffer: 16MB`。测试时通过 `opts.execFile` 注入假执行器，无需真实 git。
- **`lib/git-paths.js`**（见 [../root_5.md](root-5.md)）：`decodeGitPath` / `decodeGitPaths` 还原 git 默认的八进制字节转义路径（如 `"a/\344\270\255.md"`）。本模块**不**设置 `core.quotepath=false`，而是统一在解析侧解码；调用方已关 quotepath 时解码是幂等的，两边不冲突。
- **`cw status` 的补位**：`index.js` 的 `parseStatus` 用同样的 `.codewiki/` 判据过滤 wiki 变更，与本模块的 `isWikiProduct` 口径一致；但 `cw status` 只看 committed，四路采集由本模块独立完成。

---

## 5. 采集流程（Process Flow）

```mermaid
flowchart TD
    S["开始 collectChangeSet(cwd, baseCommit)"] --> V1{"baseCommit 非空?"}
    V1 -->|否| E1["state=missing-base<br/>fallback=full"]
    V1 -->|是| H1["git rev-parse HEAD"]
    H1 --> H2{"成功?"}
    H2 -->|否| H3{"--is-inside-work-tree?"}
    H3 -->|否| E2["state=no-git<br/>fallback=full"]
    H3 -->|是| E3["state=git-error<br/>fallback=full"]
    H2 -->|是| H4{"headCommit 非空?"}
    H4 -->|否| E3
    H4 -->|是| B1["git cat-file -e base^{commit}"]
    B1 --> B2{"基线可达?"}
    B2 -->|否| E4["state=unreachable-base<br/>fallback=full"]
    B2 -->|是| C1["四路采集"]
    C1 --> C2["committed: diff base..HEAD"]
    C1 --> C3["staged: diff --cached HEAD"]
    C1 --> C4["unstaged: diff"]
    C1 --> C5["untracked: ls-files --others"]
    C2 --> P1["parseNameStatus + decodeGitPath"]
    C3 --> P1
    C4 --> P1
    C5 --> P1
    P1 --> P2["分类去重 + 过滤 .codewiki/"]
    P2 --> OK["state=ok, ok=true<br/>返回 ChangeSet"]
    E1 --> R["调用方退回全量编译"]
    E2 --> R
    E3 --> R
    E4 --> R
```

### 5.1 四路合一的分类规则

1. **改名检测**：四路 diff 都带 `-M`，否则改名会被拆成「删一个 + 加一个」，下游 planner 看不出「同一份内容换了位置」。
2. **`all` 集合**：每个条目的 `path` 都加入；改名条目的 `from` 也加入——旧路径从「被谁引用」角度同样是变化。
3. **删除集合**：`kind === 'deleted'` 的路径进入 `deletedSet`。
4. **删后重建**：若某路径既在 `deletedSet` 又在 `untracked` 中，则从 `deletedSet` 移除。当前存在就不是删除，否则 planner 会为一篇还在的文件安排 delete action。
5. **wiki 产物过滤**：`isWikiProduct` 识别 `.codewiki` 与 `.codewiki/` 前缀。README/CHANGELOG/CodeWiki.md 这类被文章 `source_files` 引用的文档仍是合法源码，不在此列。逐桶数组与 `deleted`/`renamed` 都过滤产物；`all` 保留完整集合，`sourceChanges` 与 `ignored` 是其互补划分。
6. **排序**：`all`、`deleted`、`ignored` 均排序，保证序列化结果稳定可比对。

### 5.2 路径安全

`normChangePath` 将反斜杠归一为 `/`、去掉开头的 `./`，并拒绝绝对路径（`/` 开头或 `^[A-Za-z]:`）、`../` 与 `..` 越界路径。不安全路径直接丢弃，不进入变更集。

---

## 6. 数据流转（Data Flow）

```mermaid
sequenceDiagram
    participant Caller as 调用方
    participant CS as collectChangeSet
    participant Git as git CLI
    participant GP as git-paths.js
    participant Consumer as 下游消费者
    Caller->>CS: collectChangeSet(cwd, baseCommit)
    CS->>Git: git rev-parse HEAD
    Git-->>CS: headCommit
    CS->>Git: git cat-file -e base^{commit}
    Git-->>CS: 基线可达性
    CS->>Git: git diff --name-status -M base..HEAD
    CS->>Git: git diff --name-status -M --cached HEAD
    CS->>Git: git diff --name-status -M
    CS->>Git: git ls-files --others --exclude-standard
    Git-->>CS: 四路原始输出
    CS->>GP: decodeGitPath / decodeGitPaths
    GP-->>CS: 还原后的 POSIX 路径
    CS->>CS: 分类去重并过滤 .codewiki/
    CS-->>Caller: ChangeSet(ok, state, fallback, all, sourceChanges...)
    Caller->>Consumer: 变更集用于增量决议 / 文件级归属 / 工作区快照
```

数据流的终点不是磁盘，而是**决议**：`ChangeSet` 决定「这一轮能不能增量、有没有未消化变化、基线该不该推进」。真正的写盘与基线推进由落地器 `applyNativeOutput` 负责（见 [root_apply_plan.md](root-apply-plan.md)）。

---

## 7. 关键设计决策与边界条件

| 决策 | 原因 |
| --- | --- |
| 四路合一而非只看 committed | `cw status` 的 `git diff base..HEAD` 会漏掉工作区、暂存区与未跟踪文件，导致基线前移、变化永久丢失 |
| 采不全就 `fallback='full'` | 「采不到」与「没变化」含义相反；把失败当 clean 会制造假绿 |
| 基线可达性单独校验 | rebase/GC 掉基线后 diff 无从谈起，必须全量，不能当干净 |
| 区分 `no-git` 与 `git-error` | 两者降级原因不同，面板需要给出不同的修复建议 |
| `-M` 改名检测 | 保留「同一份内容换了位置」的语义，供下游 `renamed` 归属判定 |
| 删除后重建纠偏 | 避免为仍存在的文件安排 delete action |
| `decodeGitPath` 而非关 quotepath | 对已关 quotepath 的调用方幂等；避免中文产物名匹配不上 `.codewiki/` 而被反复当成新源码 |
| 路径越界直接丢弃 | 绝对路径与 `../` 不该出现在变更集里 |
| 依赖注入 `execFile` | 支持离线单测，生产用同步执行器，测试给假执行器 |

---

## 8. 在系统中的应用

本模块有两条独立消费路径，二者共享同一份 `ChangeSet` 语义，但不互相调用。

```mermaid
flowchart LR
    subgraph Legacy["旧文件级增量路径 index.js"]
        L1["readCompiledBaseline"] --> L2["collectChangeSet"]
        L2 --> L3["attributeChanges"]
        L3 --> L4["提交 stale 任务 / 拒绝推进基线"]
    end
    subgraph Native["原生引擎增量路径 native-run.js"]
        N1["readCommittedBaseline"] --> N2["collectChangeSet"]
        N2 --> N3["mergeUnconsumed"]
        N3 --> N4["isUpdateEligible"]
        N4 --> N5["update / generate 决议"]
        N5 --> N6["createWorkspaceSnapshot"]
        N6 --> N7["buildStatePayload"]
    end
```

### 8.1 旧文件级增量路径（`index.js`）

在 `generateToolDefinition` 的 `runStaleUpdate` 及「stale 但无过期文章」分支中：

- 用 `readCompiledBaseline(wikiPath)` 从 `.codewiki/_meta.yaml` 读基线；
- 调 `collectChangeSet(cwd, baseline)`，`!changeSet.ok` 时直接要求全量重编；
- `attributeChanges` 用 `changeSet.all` 与 `changeSet.renamed` 对照文章 `source_files`，算出 `touched`（需更新的文章）与 `unmapped`（无人认领的变更）；
- 有 `unmapped` 时**拒绝刷新基线**，除非所有源码变更都有文章认领。

注意：当原生通道开启时，`cw status` 报 `clean` 也不短路——因为 clean 只看 committed，未提交变化与受管状态缺失都看不见，交给原生引擎决议（见 [../root_2.md](root-2.md)）。

### 8.2 原生引擎增量路径（`native-run.js`）

在 `runNativeJob` 的「1.5 增量决议」段：

- 通过 `deps.collectChangeSet ?? realCollectChangeSet` 调用本模块，注入点便于测试；
- `changeSet.ok` 为假、`baseCommit` 为空、`docsDir` 缺失或 `isUpdateEligible` 不通过时，显式回退全量并记录 `fallbackReason`；
- `mergeUnconsumed({ changeSet, prevUnconsumed })` 合并上一轮未消费路径，产出 `effectiveChanges`；
- `changeSet.staged/unstaged/untracked` 的数量决定是否调用 `createWorkspaceSnapshot` —— 把未提交改动合成一个不挂 ref 的临时 commit，使引擎账本 `commitId` 指向它，避免「内容来自工作区、账却指向 HEAD」的错位；
- `changeSet` 的各路数组写入 `buildStatePayload` 的 `pendingChanges`，`headCommit`/`state`/`ok` 写入 `inc` 证据，随终态一起返回供面板与排障使用。

### 8.3 与落地器的关系

本模块不直接决定写盘。`applyNativeOutput` 依据决议结果拿到 `noChanges` 与 `advanceBaseline` 许可，才执行写文章、索引、基线与提交；无变化轮只删残骸或只重写规范化页，均不推进基线。细节见 [root_apply_plan.md](root-apply-plan.md)。

---

## 9. 失败与降级语义

```mermaid
flowchart TD
    COL["采集中"] -->|"四路全部成功"| OK["ok"]
    COL -->|"baseCommit 为空"| MB["missing-base"]
    COL -->|"非 git 仓库"| NG["no-git"]
    COL -->|"git 命令失败"| GE["git-error"]
    COL -->|"基线不可达"| UB["unreachable-base"]
    MB --> FB["全量回退 fallback=full"]
    NG --> FB
    GE --> FB
    UB --> FB
    OK --> DEC["增量决议"]
    FB --> FULL["全量编译"]
```

调用方契约：

- `ok=false` 时**一定**带 `state` 与 `reason`，且 `fallback='full'`；
- 不允许把「采不到」当成「没变化」；
- `headCommit` 只在 HEAD 解析成功后填充，失败态可能为空，消费者需容缺。

---

## 10. 测试与可观测性

- **离线单测**：通过 `opts.execFile(cmd, args)` 注入假执行器，返回预设 stdout 或抛错，即可覆盖四路采集、改名/删除/重建、引号路径解码、wiki 产物过滤与全部失败态，无需真实 git 仓库。
- **可观测字段**：`state`/`reason`/`fallback` 直接进 `native-run.js` 的 `notes` 与 `inc.changeSetState`/`inc.changeSetOk`，最终出现在 `jobSummary` 的 `nativeResult`/`notes`/`updatePlan` 中（见 [../index.js.md](index-js.md)）。
- **日志口径**：`index.js` 的 notes 会打印 `committed/staged/unstaged/untracked/deleted/renamed` 六路计数与基线前 8 位，便于比对采集结果与预期。

---

## 11. 相关文档

- [index.js.md](index-js.md) —— 插件入口、工具定义、判态与任务提交，`collectChangeSet` 的旧路径调用方
- [root.md](root.md) —— 根模块总览，含本模块与文章契约、落地器的并列关系
- [root_apply_plan.md](root-apply-plan.md) —— `applyNativeOutput`，变更集决议后的写盘、索引、基线与提交
- [root_engine_client.md](root-engine-client.md) —— `runEngine`，原生引擎协议客户端
- [../root_2.md](root-2.md) —— 含 `native-run.js` 的原生引擎流水线，本模块在增量决议段的调用方
- [../root_5.md](root-5.md) —— 含 `lib/git-paths.js` 的解码实现与 `workspace-snapshot.js` 的工作区快照
