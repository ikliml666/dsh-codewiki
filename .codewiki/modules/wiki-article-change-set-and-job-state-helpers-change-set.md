---
title: 变更集采集与 Git 路径解码
type: module
source_files:
  - lib/change-set.js
  - lib/git-paths.js
tags: []
generated_by: fsoft-native
fsoft_page: Shared_platform_and_wiki_domain_foundation/Wiki_article,_change-set_and_job_state_helpers/Wiki_article,_change-set_and_job_state_helpers_change_set.md
---
# 变更集采集与 Git 路径解码

## 简介

本模块是 dsh-codewiki 编译链路的**输入事实层**，由两个文件组成：

- `lib\change-set.js`：把一次编译需要「看见」的全部改动——`committed` / `staged` / `unstaged` / `untracked` 四路合一——收成一个规范化、可序列化的 `ChangeSet`，并显式暴露「采不全」的情形，让调用方退回全量编译，绝不把异常伪装成干净。
- `lib\git-paths.js`：铲平 git 路径输出与代码内部路径之间的两层落差（`core.quotepath` 八进制字节转义、Windows 反斜杠），并提供全局唯一的 POSIX 路径归一实现 `toPosix`。

本模块位于 [Wiki_article,_change-set_and_job_state_helpers](wiki-article-change-set-and-job-state-helpers.md) 之下，与 [文章契约与修复](wiki-article-change-set-and-job-state-helpers-article-contract.md)（文章侧的路径/契约规范）、[任务状态与幂等](wiki-article-change-set-and-job-state-helpers-job-state.md)（任务状态、日志、更新记录）共同构成共享平台与 wiki 领域基础，见 [Shared_platform_and_wiki_domain_foundation](shared-platform-and-wiki-domain-foundation.md)。

构建与安装配置（bundle patch、配置项如 `nativeEngine`、`autoCommit`）见 `cordis.patch.yml` 与 `package.json`，相关说明见 [Build,_patch,_manifest_and_environment_configuration](build-patch-manifest-and-environment-configuration.md)。

---

## 背景：为什么必须四路合一

审计确认的原有缺陷：`cw status` 只跑 `git diff <last_compiled_commit>..HEAD`，于是三类改动对它完全隐形：

1. 改完代码**还没提交**（工作区修改）；
2. 只 `git add` 到暂存区但没提交；
3. 新建文件尚未被跟踪（untracked）。

结果是「改完代码就编译」会把尚未消化的变化当成已消化（基线被前移），文章与源码脱节却一路绿到底。`lib\change-set.js` 的头部注释把「变更不能丢」列为本次融合要修的第一条。

第二层缺陷在路径编码：git 默认 `core.quotepath=true`，非 ASCII 路径会输出成 `"a/\344\270\255.md"`（八进制字节转义 + 双引号）。任何按字面量比较路径的代码——白名单、`startsWith('.codewiki/')`——都会当场失配；中文名的 wiki 产物会被误判为源码变更，导致增量 planner 每轮都以为产物是新源码。

---

## 架构与组件关系

```mermaid
flowchart LR
  subgraph INPUT["输入源"]
    GIT["git 仓库工作目录 cwd"]
    BASE["上次成功编译的基线 commit<br/>_meta.yaml:last_compiled_commit"]
    EXEC["opts.execFile<br/>默认 execFileSync / 测试可注入"]
  end

  subgraph GP["lib/git-paths.js"]
    QOFF["GIT_QUOTEPATH_OFF<br/>withQuotepathOff"]
    TO["toPosix"]
    DEC["decodeGitPath / decodeGitPaths"]
  end

  subgraph CS["lib/change-set.js"]
    NORM["normChangePath"]
    PARSE["parseNameStatus"]
    ISW["isWikiProduct"]
    EMPTY["emptyChangeSet"]
    COLLECT["collectChangeSet"]
  end

  subgraph OUT["ChangeSet 输出"]
    OK["ok=true<br/>state=ok / missing-base"]
    FALL["ok=false<br/>fallback='full'<br/>state=no-git / git-error / unreachable-base"]
    FIELDS["committed / staged / unstaged / untracked<br/>deleted / renamed / all / sourceChanges / ignored"]
  end

  GIT --> COLLECT
  BASE --> COLLECT
  EXEC --> COLLECT
  GP --> CS
  COLLECT --> PARSE
  PARSE --> NORM
  PARSE --> DEC
  NORM --> ISW
  COLLECT --> EMPTY
  COLLECT --> OK
  COLLECT --> FALL
  OK --> FIELDS
```

`lib\git-paths.js` 是 `lib\change-set.js` 的唯一直接依赖（`import { decodeGitPath, decodeGitPaths } from './git-paths.js'`）；`execFileSync` 来自 Node 内置 `node:child_process`，通过依赖注入使离线单测可以不调用真实 git。

---

## 核心组件详解

### 1. `lib\git-paths.js`

#### `GIT_QUOTEPATH_OFF` 与 `withQuotepathOff(args)`

`GIT_QUOTEPATH_OFF = ['-c', 'core.quotepath=false']`，是**让新发起的 git 调用不再转义**的前置参数，必须紧跟 `git` 之后、子命令之前。`withQuotepathOff(args)` 给它做幂等前置：若参数表已经以 `['-c', 'core.quotepath=false']` 开头则原样返回，否则拼在前面。

#### `toPosix(p)`——路径归一的唯一实现

仅做 `String(p ?? '').replace(/\\/g, '/')`：把反斜杠统一为 POSIX 分隔符。**不** trim、**不**去 `./`、**不**做 `path.posix.normalize`（那会改变 `.`/`..` 语义，而「上跳」是安全判据，必须由调用方显式判定后再动）。

收口原因：同样的归一代码曾在 `apply-plan` / `manifest` / `mapping` / `native-state` / `output` / `quality-gate` 六个模块里各抄一份，Windows 反斜杠处理一旦有一处漏改，同一条路径在两份报告里就不相等。归一语义只有一种，就该只有一处实现。

#### `decodeGitPath(p)` 与 `decodeGitPaths(list)`

解开 git 的引号包裹八进制转义串，**幂等**：非「双引号包裹的转义串」原样返回；解不开的也保守地原样返回——宁可让上层看见一个陌生的字面量，也不要吐出半个路径。

解码按**字节**进行而不是逐字符：中文字符是三个 `\NNN` 字节，必须把字节重新拼成 `Buffer` 再按 UTF-8 解码。实现要点：

- 仅当 `s.length >= 2` 且以 `"` 开头、以 `"` 结尾时才尝试解码；
- `\NNN`（三位 0-7 八进制）→ 对应字节，并跳过这 3 个字符；
- 简单转义表 `SIMPLE_ESCAPES`：`a`→0x07、`b`→0x08、`t`→0x09、`n`→0x0a、`v`→0x0b、`f`→0x0c、`r`→0x0d、`"`→0x22、`\\`→0x5c；
- 不认识的转义保留反斜杠本体（0x5c），不猜；
- ASCII 字符（`< 0x80`）直接入字节数组，非 ASCII 字符按 UTF-8 展开成多个字节；码点 `> 0xffff` 的代理对额外 `i += 1` 跳过低半区；
- 最终 `Buffer.from(bytes).toString('utf8')`。

`decodeGitPaths(list)` 对路径清单整体解码，保持顺序并丢弃空行。

**为什么两层都要**：`GIT_QUOTEPATH_OFF` 挡住新调用（首选，省一次解码），`decodeGitPath` 兜住已经被转义的输入（历史记录、外部清单、未带参数的调用方 git 调用）；而且 `--name-status` 的 `R100` 行按 tab 切分时引号包裹的路径仍可能带内嵌转义。

### 2. `lib\change-set.js`

#### 常量与路径判定

| 导出 | 作用 |
| --- | --- |
| `CHANGE_SET_VERSION` | `1`，写入 `ChangeSet.version`，用于序列化兼容 |
| `isWikiProduct(relPath)` | 先做反斜杠归一，再判断 `p === '.codewiki'` 或 `p.startsWith('.codewiki/')` |
| `normChangePath(p)` | 反斜杠归一 + `trim`；丢弃空串、绝对路径（`/` 开头或 `^[A-Za-z]:`）、越界路径（`../`、`/../`、等于 `..`），去掉前导 `./`；不安全路径直接返回 `null` |
| `parseNameStatus(out)` | 解析 `git diff --name-status` 输出；`R`/`C` 两列路径（from→to），`D` 记 `deleted`，其余记 `modified`；每条路径先 `decodeGitPath` 再 `normChangePath` |

`isWikiProduct` 排除的是**每次编译都会被重写的 wiki 自身产物目录**。README / CHANGELOG / CodeWiki.md 这类被文章 `source_files` 引用的文档仍是合法源码，不在排除之列。把产物算成「源码变更」会让增量永远处于 dirty 状态，也会让「未映射变更」永远无法清零。

`parseNameStatus` 返回的条目形如：
- 重命名：`{ kind: 'renamed', from, path: to, status: code }`
- 复制：`{ kind: 'copied', from, path: to, status: code }`
- 删除：`{ kind: 'deleted', path, status: code }`
- 修改：`{ kind: 'modified', path, status: code }`

`emptyChangeSet(baseCommit, overrides)` 生成全字段空的失败骨架（`version: 1, ok: false, state: 'unknown', fallback: null, reason: '', baseCommit, headCommit: ''` 及四个路径桶与派生列表），供所有降级分支覆盖。

#### `collectChangeSet(cwd, baseCommit, opts = {})`

签名与依赖注入：
- `cwd`：仓库工作目录，也是默认执行器 `defaultExecFile(cwd)` 的 `cwd`；
- `baseCommit`：上次成功编译的基线 commit（cw 的 `_meta.yaml:last_compiled_commit`）；
- `opts.execFile(cmd, args) -> stdout`：真实链路用 `execFileSync`（`encoding: 'utf8'`, `stdio: ['ignore','pipe','pipe']`, `maxBuffer: 16 * 1024 * 1024`），测试给假执行器；抛错表示该命令失败。

采集流程：

```mermaid
flowchart TD
  A["开始 collectChangeSet(cwd, baseCommit, opts)"] --> B["git rev-parse HEAD"]
  B -->|抛错| C{"git rev-parse --is-inside-work-tree == true?"}
  C -->|否| C1["state='no-git', fallback='full', ok=false"]
  C -->|是| C2["state='git-error', fallback='full', ok=false"]
  B -->|空输出| C3["state='git-error', fallback='full', ok=false"]
  B -->|得到 headCommit| D{"baseCommit 为空?"}
  D -->|是| E["missingBase=true<br/>跳过基线可达性与 committed diff"]
  D -->|否| F["git cat-file -e base^{commit}"]
  F -->|抛错| F1["state='unreachable-base', fallback='full', ok=false"]
  F -->|通过| G["四路采集"]
  E --> G
  G --> G1["committed: git diff --name-status -M base..head"]
  G --> G2["staged: git diff --name-status -M --cached HEAD"]
  G --> G3["unstaged: git diff --name-status -M"]
  G --> G4["untracked: git ls-files --others --exclude-standard"]
  G1 & G2 & G3 & G4 --> H{"任一命令抛错?"}
  H -->|是| H1["state='git-error', fallback='full', ok=false"]
  H -->|否| I["分类去重: all / deleted / renamed"]
  I --> J["过滤 .codewiki/: sourceChanges 与 ignored"]
  J --> K["ok=true<br/>state=missing-base 或 ok"]
```

**步骤 1：HEAD 与仓库有效性。** 先 `git rev-parse HEAD`；失败时再问 `git rev-parse --is-inside-work-tree`，以区分「非 git 目录」（`state='no-git'`）与「git 仓库但命令出错」（`state='git-error'`）——两者的降级原因不同。错误信息截断到 200 字符。

**步骤 2：基线可达性。** 存在 `baseCommit` 时用 `git cat-file -e <base>^{commit}` 验证；基线被 rebase / GC 掉时返回 `state='unreachable-base'`、`fallback='full'`、`ok=false`，并给出 `base.slice(0, 7)` 的短 sha 与「建议全量重编」，绝不把不可达当成干净。

**无基线（首次编译）的特殊处理**：`missingBase = !base` 不是采集失败。此时 `committed = []`，跳过基线可达性检查，但**工作区四路采集必须照常返回**，返回 `ok: true, state: 'missing-base', fallback: 'full'`。原因见代码注释：否则首次脏工作区既造不出工作区快照（`native-run` 1.9 段依赖 `changeSet.ok`），又让质量门看见脏文件却拿不到产物对齐证据，首轮必报 `uncommitted-input → partial`，陷入「基线永不推进」的死循环。是否走全量由调用方结合 `baseCommit` 判断。

**步骤 3：四路采集。** 三路 `diff --name-status` 都带 `-M` 打开改名检测，否则改名会被拆成「删一个 + 加一个」，下游 planner 就看不出「同一份内容换了位置」。untracked 用 `git ls-files --others --exclude-standard` 列出，经 `decodeGitPaths` 解码与 `normChangePath` 归一、过滤空值。

**步骤 4：分类与去重。**
- `allSet` 收集 `committed`/`staged`/`unstaged` 每条的 `path`，对 `renamed` **额外加入 `e.from`**——旧路径从「被谁引用」角度同样是变化；再加上全部 `untracked`。排序后得到 `all`。
- `deletedSet` 收集 `kind === 'deleted'` 的路径；`renamed` 额外记录 `{ from, path, bucket }`，同时给每条 `e` 打上 `bucket` 字段（`committed` / `staged` / `unstaged`）。
- **删后重建修正**：同一路径既在 `deletedSet` 又在 `untracked` 时，从 `deletedSet` 中移除——当前存在就不是删除，否则 planner 会为一篇还在的文件安排 delete action。
- `sourceChanges = all.filter((p) => !isWikiProduct(p))`，`ignored = all.filter(isWikiProduct).sort()`。
- 四个明细桶与 `deleted`、`renamed` 均过滤掉 `isWikiProduct`，因此 `ChangeSet` 中可见的明细只含源码路径；`all` 与 `ignored` 保留全部（含 wiki 产物）以保证账目完整。

---

## ChangeSet 数据契约

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `version` | number | 固定为 `CHANGE_SET_VERSION` (`1`) |
| `ok` | boolean | 采集本身是否成功；失败必带 `state` 与 `reason`，且 `fallback='full'` |
| `state` | string | `ok` / `missing-base` / `no-git` / `git-error` / `unreachable-base` |
| `fallback` | string \| null | `'full'` 表示调用方应退回全量编译；正常有基线时为 `null` |
| `reason` | string | 降级或缺失基线的中文说明；正常时为空串 |
| `baseCommit` | string | 传入的基线 commit（已 trim） |
| `headCommit` | string | `git rev-parse HEAD` 结果；HEAD 读取失败时为空 |
| `committed` | Entry[] | `base..HEAD` 的改动条目，已排除 wiki 产物 |
| `staged` | Entry[] | `--cached HEAD` 的改动条目，已排除 wiki 产物 |
| `unstaged` | Entry[] | 工作区未暂存改动条目，已排除 wiki 产物 |
| `untracked` | string[] | 未跟踪文件路径，已排除 wiki 产物 |
| `deleted` | string[] | 去重并修正后的删除路径（排序） |
| `renamed` | `{from, path, bucket}`[] | 改名条目（含所属桶），已排除 wiki 产物 |
| `all` | string[] | 四路并集（含改名两端、含 wiki 产物，排序） |
| `sourceChanges` | string[] | `all` 中非 `.codewiki/` 的部分 |
| `ignored` | string[] | `all` 中属于 `.codewiki/` 的部分（排序） |

`Entry` 形态：`{ kind: 'modified'|'deleted'|'renamed'|'copied', path, status, bucket? }`；`renamed`/`copied` 额外含 `from`。

### 状态与降级矩阵

| `state` | `ok` | `fallback` | 触发条件 | 调用方预期 |
| --- | --- | --- | --- | --- |
| `ok` | `true` | `null` | 基线可达且四路采集成功 | 可做增量规划 |
| `missing-base` | `true` | `'full'` | 无 `baseCommit`（首次编译） | 全量编译，但仍使用四路工作区数据做快照与质量门证据 |
| `no-git` | `false` | `'full'` | 非 git 仓库或无法读取 HEAD 且 `--is-inside-work-tree !== 'true'` | 退回全量，明确报原因 |
| `git-error` | `false` | `'full'` | `rev-parse HEAD` 无输出 / 失败 / 四路任一命令抛错 | 退回全量，不假装 clean |
| `unreachable-base` | `false` | `'full'` | `cat-file -e <base>^{commit}` 失败 | 建议全量重编 |

---

## 数据流与下游消费

`ChangeSet` 是编译主流程的公共输入，被以下环节消费：

```mermaid
flowchart TD
  CS["collectChangeSet<br/>四路变更集"] --> SNAP["createWorkspaceSnapshot<br/>workspace-snapshot.js"]
  CS --> GATE["gateNativeOutput / assessBaseline<br/>quality-gate.js"]
  CS --> PLAN["增量 planner / applyNativeOutput<br/>apply-plan.js"]
  SNAP -->|"未提交改动的临时消费基线<br/>staged+unstaged+untracked 计数"| GATE
  GATE -->|"OUTCOME done / partial / failed<br/>writable, baselineEligible"| APPLY["落地器<br/>写文章 + cw index + cw meta update + 自动提交"]
  APPLY -->|"last_compiled_commit 推进"| CS
```

- **工作区快照**：`createWorkspaceSnapshot({ repoRoot, changeSet })` 只统计 `changeSet.staged` / `unstaged` / `untracked` 的条目数（`dirtyCount`）；为 0 时不造快照，避免 metadata 指向一个内容相同、无人认识的 sha。有未提交改动时用独立 `GIT_INDEX_FILE` 调用 `read-tree` / `add -A -- .` / `write-tree` / `commit-tree` 生成不挂 ref 的临时提交，供只认 committed diff 的原生引擎记账。`changeSet.ok` 是快照能否成立的前置条件之一，这正是 `missing-base` 必须返回 `ok: true` 的原因。
- **质量门与基线裁决**：`gateNativeOutput` 通过 `requireCommittedInput` / `consumedInputCommit` / `inputCommit` 与 `assessBaseline` 判定未提交输入、基线是否过期，并把 `consumedInput` 计入 `baseline`，使「脏工作区也能推基线」在任务记录里可见。
- **落地器**：`applyNativeOutput` 中的「无变化短路」依赖引擎与**四路变化集**均无变化，且区分 `normal` / `normalize` / `delete-only` / `idle` 四种轮次；基线仅在 `roundKind === 'normal'` 且裁决允许时通过 `cw meta update` 推进。
- **任务层与入口**：命令与任务入口见 [Extension_command_and_job_entrypoints](extension-command-and-job-entrypoints.md)；引擎执行客户端见 [Engine_execution_client_and_process_lifecycle](engine-execution-client-and-process-lifecycle.md)，计划应用与输出选择见 [Engine_plan_application_and_output_selection](engine-plan-application-and-output-selection.md)，引擎质量门见 [Engine_documentation_quality_and_mapping](engine-documentation-quality-and-mapping.md)。
- **其他路径归一消费方**：`toPosix` 作为唯一归一实现，被 `apply-plan` / `manifest` / `mapping` / `native-state` / `output` / `quality-gate` 等模块复用，相关文档见 [Engine_manifest,_native_state,_and_workspace_snapshots](engine-manifest-native-state-and-workspace-snapshots.md) 与 [Engine_documentation_quality_and_mapping](engine-documentation-quality-and-mapping.md)。wiki 产物目录判定亦与 `lib\compiled-wiki.js::hasCompiledWiki`、[文章契约与修复](wiki-article-change-set-and-job-state-helpers-article-contract.md) 中的 `isWikiOnly` 语义相呼应。

---

## 调用示例与依赖注入

```javascript
import { collectChangeSet, parseNameStatus, normChangePath, isWikiProduct } from './lib/change-set.js'
import { decodeGitPath, decodeGitPaths, toPosix, withQuotepathOff, GIT_QUOTEPATH_OFF } from './lib/git-paths.js'

// 离线单测：注入假执行器，避免触碰真实 git
const fakeExec = (cmd, args) => {
  if (args[0] === 'rev-parse' && args[1] === 'HEAD') return 'a'.repeat(40) + '\n'
  if (args[0] === 'cat-file') return ''
  if (args[0] === 'diff') return 'M\tlib/a.js\nR100\t"a/\344\270\255.md"\t"B/\344\270\255.md"\n'
  return ''
}
const changeSet = collectChangeSet('/tmp/repo', 'b'.repeat(40), { execFile: fakeExec })
// changeSet.ok === true; changeSet.state === 'ok'; parseNameStatus 还原中文改名路径
```

`defaultExecFile(cwd)` 使用 `execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 })`；所有 git 调用都通过 `git(args)` 包装，输出统一 `String(... ?? '')`。注意本模块当前采集时未前置 `withQuotepathOff`，而是统一依赖 `decodeGitPath` / `decodeGitPaths` 兜底解码——这样对旧记录与外部传入清单同样成立；若调用方自行发起 git 调用，可用 `withQuotepathOff(args)` 减少一次解码。

---

## 关键设计不变量

1. **变更不能丢**：四路并集构成一次编译要「看见」的全部改动；任何采集失败都以 `ok=false` + `fallback='full'` 显式暴露，绝不返回空集冒充 clean。
2. **产物不算源码**：`.codewiki` 与 `.codewiki/` 前缀路径进入 `ignored`，不进四路明细与 `sourceChanges`，避免增量永远 dirty、未映射变更永远非零。
3. **路径比较基于同一规范**：非 ASCII 路径先按字节解码再按 UTF-8 还原，Windows 反斜杠统一为 `/`；越界路径一律丢弃，不做 `path.posix.normalize` 式的隐式折叠。
4. **改名两端都算变化**：`-M` 打开改名检测，`all` 同时包含 `from` 与 `path`，使下游可识别「同一份内容换了位置」。
5. **删除与重建不矛盾**：`deleted` 中与 `untracked` 重合的路径会被剔除，防止为现存文件安排删除动作。
6. **首次编译半降级但不失明**：`missing-base` 保持 `ok=true` 并照常给出工作区四路数据，配合临时工作区快照与质量门，打破「首轮 partial ⇒ 基线永不推进」的死循环。
