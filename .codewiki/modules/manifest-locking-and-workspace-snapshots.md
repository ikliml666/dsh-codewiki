---
title: 清单、锁定与工作区快照
type: module
source_files:
  - lib/engine/manifest.js
  - lib/engine/workspace-snapshot.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Generation_and_Quality_Pipeline/engine_javascript_orchestration_and_quality/Manifest,_Locking,_and_Workspace_Snapshots.md
---
# 清单、锁定与工作区快照

本模块负责原生引擎通道中「**现在跑的是哪个引擎**」与「**这轮产物对应哪个代码状态**」两项事实的建立、比对与留痕，由两个纯 JS 文件组成：

- `lib/engine/manifest.js`：阶段 2「引擎清单（manifest）」。探测引擎环境与依赖闭合状态，计算稳定指纹，与落盘锁 `.codewiki/engine-lock.json` 比对并给出机读差异与处置建议。
- `lib/engine/workspace-snapshot.js`：把四路变化集中未提交的 staged / unstaged / untracked 三路改动合成一个**不挂任何 ref** 的真实 git commit，供引擎写入 `metadata.generation_info.commit_id`，解决「文章反映工作区、记账却指向 HEAD」的错位。

两者的共同设计原则是：**只读诊断与事实记录，不修环境、不改用户分支、不擅自推进基线**。环境修复属于 `tools/fsoft-engine/setup-env.sh`，基线裁决属于质量门，落地与提交属于落地器。

## 架构与职责边界

```mermaid
flowchart TD
  subgraph Caller["编排层 native-run.js"]
    N1["env 阶段 doctor 校验"]
    N2["1.9 工作区快照"]
    N3["2.6 / 2.9 质量门与校对"]
    N4["3.5 / 3.6 受管状态与引擎锁进写集"]
    N5["4 apply 落地事务"]
  end

  subgraph ThisModule["本模块"]
    M1["manifest.js: probeEnvironment / fingerprintOf"]
    M2["manifest.js: readLock / compareLock"]
    M3["manifest.js: doctor"]
    M4["manifest.js: buildLockBody / writeLock"]
    M5["workspace-snapshot.js: createWorkspaceSnapshot"]
    M6["workspace-snapshot.js: snapshotExists / shortSha"]
  end

  subgraph External["外部事实来源"]
    E1["entry.py action_doctor: version / python / pip check"]
    E2["git: rev-parse / read-tree / add / write-tree / commit-tree / cat-file"]
    E3[".codewiki/engine-lock.json"]
    E4["tools/fsoft-engine/setup-env.sh"]
  end

  N1 --> M3
  M3 --> M1
  M1 --> E1
  M3 --> M2
  M2 --> E3
  M2 -->|status = absent 或 upstreamOnlyDrift| N4
  N4 --> M4
  M4 --> N5
  N2 --> M5
  M5 --> E2
  N2 -->|consumedCommit = snapshot.sha 或 HEAD| N3
  N3 -->|consumedInputCommit| E2
  M6 --> E2
  M3 -->|advice = unhealthy| E4
```

依赖方向：

- `manifest.js` 仅依赖 Node 内置 `node:fs`、`node:path`、`node:crypto` 以及 `../git-paths.js` 的 `toPosix`。probe 函数由调用方注入，因此这一层是纯的、可单测；进程管理留在 [Engine_Invocation_and_Native_Runner](engine-invocation-and-native-runner.md) 描述的 `lib/engine/client.js::runEngine`。
- `workspace-snapshot.js` 仅依赖 `node:child_process`、`node:fs`、`node:os`、`node:path` 与 `../git-paths.js::toPosix`，通过 `execFileSync('git', ...)` 与仓库交互。
- 上游编排入口为 `lib/engine/native-run.js::runNativeJob`，env 阶段调用 `doctor`、1.9 段调用 `createWorkspaceSnapshot`、3.6 段调用 `buildLockBody`。详见 [Engine_Invocation_and_Native_Runner_native_orchestration](engine-invocation-and-native-runner-native-orchestration.md)。

## 引擎清单与指纹

### 常量与事实字段

| 导出 | 值 / 含义 |
| --- | --- |
| `MANIFEST_VERSION` | `1`，清单格式版本，参与指纹哈希前缀 |
| `ENGINE_LOCK_REL` | `.codewiki/engine-lock.json`，锁文件相对仓库根的路径 |
| `UPSTREAM_COMMIT` | `bfa95b6b201a12164e8713d4a802639a1c9a6dbe`，本仓库显式声明并锁定的 FSoft 上游源码 commit |

`probeEnvironment({ probe, engineRoot, upstreamCommit = UPSTREAM_COMMIT })` 调用注入的 `probe()`（返回 `{version, pythonVersion, pipCheck:{ok, output}}`），归一为以下事实对象并附上 `fingerprint`：

| 字段 | 来源 | 是否进指纹 | 说明 |
| --- | --- | --- | --- |
| `version` | `probe().version` | 是 | 引擎自报版本（如 `codewiki 2.0.0`） |
| `pythonVersion` | `probe().pythonVersion` | 是 | venv 的 Python 版本 |
| `upstreamCommit` | 显式常量或 `cfg.upstreamCommit`，经 `normalizeUpstreamCommit` 校验 | 是 | 上游源码锁的**唯一判定来源** |
| `pipCheckOk` | `probe().pipCheck.ok === true` | 否 | 依赖闭合闸门，决定 `unhealthy` |
| `pipCheckOutput` | `probe().pipCheck.output` | 否 | 诊断证据，随失败信息上报 |
| `engineRoot` | 参数 `engineRoot`，经 `toPosix` 归一 | 否 | 仅落盘用于审计 |
| `fingerprint` | `fingerprintOf(facts)` | — | `sha256` 前 16 位十六进制 |

`normalizeUpstreamCommit(value)` 要求规范形为 **40 位小写十六进制**，否则返回 `''`（未知），避免把半截或大写串写进锁造成「锁了但锁错了」。

### 为什么必须锁定上游 commit

FSoft 是外部引擎，版本与依赖不在本仓库控制之下。`codewiki 2.0.0` 这个版本号由上游 `pyproject` 写死，从 git 源码安装时**不随源码变化**；因此只看 `version` 会把「上游换了算法」误判为「环境没变」，产物差异随后被误诊为「模型不听话」。

同时必须区分两个概念：

- `upstreamCommit`：本仓库声明的上游源码锁，来自 `UPSTREAM_COMMIT` 常量（升级上游须改常量并跑契约测试），是漂移判据的唯一来源。
- `engine.commit`：引擎自报的运行现场，取自 `_git_commit(repo_path)`，实际是**被编译仓库的 HEAD**，并非 FSoft 源码 commit，只作证据、不参与判定。

`fingerprintOf(facts)` 只吃 `manifestVersion`、`version`、`pythonVersion`、`upstreamCommit`；`pipCheckOk` 故意不进指纹，因为依赖闭合回答的是「能不能跑」，不是「产物会是什么」，把它算进指纹会让每次修依赖都像换了引擎。

### 比对状态矩阵

`readLock({ repoRoot })` 读取锁文件；文件不存在、BOM 或 JSON 损坏一律返回 `null`（首次运行本就没有锁，不是错误）。`compareLock({ current, lock })` 返回 `{ status, diffs, current, locked }`，`diffs` 项形如 `{ field, locked, current }`，`field` 可能是 `version`、`pythonVersion`、`upstreamCommit`、`fingerprint`（仅当各项一致但指纹不同，说明指纹算法变了）。

| `status` | 触发条件 | `doctor().ok` | 上层处置 |
| --- | --- | --- | --- |
| `absent` | 无锁且 `pipCheckOk === true` | `true` | 首次运行，锁随本轮产物一并写入 |
| `match` | 指纹与各项字段一致且依赖闭合 | `true` | 环境与上次一致 |
| `drift` | `version` / `pythonVersion` / `upstreamCommit` 有变化且依赖闭合 | `false` | 一般按 `engine-deps` 硬失败；**仅 `upstreamCommit` 单字段漂移**时由 `native-run.js` 放行并重写锁 |
| `unhealthy` | `pipCheckOk !== true`，无论有无锁 | `false` | 按 `engine-deps` 硬失败，提示用 `tools/fsoft-engine/setup-env.sh` 修复 |
| `probe-failed` | `probe()` 抛错（解释器缺失 / 入口崩溃） | `false` | 按 `engine-missing` 硬失败，不降级到旧实现 |

注意「没有 lock」不等于「环境健康」：无锁时若 `pipCheckOk !== true`，`compareLock` 必须先返回 `unhealthy` 而不是 `absent`，否则首次运行的依赖损坏会被整个吞掉。

`doctor({ probe, repoRoot, engineRoot, upstreamCommit })` 一次调用串起 `probeEnvironment → readLock → compareLock`，返回 `{ ok, status, current, diffs, advice }`，**不抛错**（probe 异常转成 `ok:false, status:'probe-failed'`）。当 `upstreamCommit` 不合法时，`advice` 会追加「上游 commit 未声明或格式不合法（需 40 位十六进制）：本轮不构成有效锁定」。

```mermaid
flowchart TD
  A["doctor 调用"] --> B{"probe() 成功?"}
  B -->|否| F["ok:false, status:probe-failed"]
  B -->|是| C["probeEnvironment 归一事实并算 fingerprint"]
  C --> D["readLock 读 .codewiki/engine-lock.json"]
  D --> E["compareLock 逐字段比对"]
  E --> G{"pipCheckOk === true?"}
  G -->|否| H["status:unhealthy, advice 指向 setup-env.sh"]
  G -->|是| I{"lock 存在?"}
  I -->|否| J["status:absent, ok:true"]
  I -->|是| K{"diffs 非空?"}
  K -->|是| L["status:drift, ok:false, 附 diffs"]
  K -->|否| M["status:match, ok:true"]
```

## 锁的落盘时机与事务一致性

`buildLockBody(current)` 使用 `JSON.stringify(..., null, 2)` 生成锁正文，字段包括 `manifestVersion`、`fingerprint`、`version`、`pythonVersion`、`upstreamCommit`、`engineRoot`、`pipCheckOk`、`recordedAt`。`writeLock({ repoRoot, current })` 负责直接写盘：先建 `.codewiki/` 目录，写 `${file}.${process.pid}.tmp`，再 `renameSync` 原子替换，返回 `ENGINE_LOCK_REL`。

**生产路径不使用 `writeLock`**，而是由 `native-run.js` 3.6 段调用 `buildLockBody(doc.current)`，将 `{ rel: ENGINE_LOCK_REL, content }` 追加到 `applyNativeOutput` 的 `extraFiles` 写集。原因有两条：

1. **避免提交外脏文件**：若在 `apply` 之后直接 `writeLock`，锁文件游离于产物提交之外，成为下一轮变化集里的 `?? .codewiki/engine-lock.json`，无变化轮也会因此凭空产生一次提交。
2. **避免破坏首次初始化**：不能在 doctor 阶段写锁——那会让 `.codewiki/` 早于 `cw init` 存在，落地器将「目录存在但没有 `_meta.yaml`」判为人工破坏的半截库（`wiki-missing`）并拒绝自动初始化、回滚全部文章。

因此落锁只发生在 **真正要落地** 且 `lockStatus === 'absent' || upstreamOnlyDrift`、非 `idleRound` 的轮次；它与文章共享 pre-image，索引或基线失败时一并回滚，提交时一并进入同一个 commit。

```mermaid
sequenceDiagram
  participant NR as native-run.js
  participant DR as manifest.js doctor
  participant AP as apply-plan.js applyNativeOutput
  participant FS as 仓库工作区与 git

  NR->>DR: doctor(probe, repoRoot, engineRoot, upstreamCommit)
  DR->>DR: probeEnvironment -> fingerprintOf
  DR->>FS: readLock(.codewiki/engine-lock.json)
  DR-->>NR: status / diffs / current / advice
  alt probe-failed 或 unhealthy 或非 upstreamOnly 的 drift
    NR-->>NR: settle failed(engine-missing / engine-deps) 不跑引擎
  else absent 或 match 或 upstreamOnlyDrift
    NR->>NR: 引擎编译 -> quality-gate -> 采集 extraFiles
    opt absent 或 upstreamOnlyDrift 且非 idleRound
      NR->>NR: buildLockBody(doc.current) 加入 extraFiles
    end
    NR->>AP: applyNativeOutput(extraFiles, ...)
    AP->>FS: capturePre 写集与索引与基线与锁
    AP->>FS: 写文章与状态与 engine-lock.json
    AP->>FS: cw index -> cw meta update
    AP->>FS: commitWikiArtifacts 同批提交
    AP-->>NR: outcome / baselineAdvanced / commit
  end
```

## 工作区快照

### 问题背景

FSoft 只从 `<old_commit>..<new_commit>` 取 diff，未提交改动不进它的 `update_record`。插件侧 `lib/change-set.js` 虽能采集 committed / staged / unstaged / untracked 四路，但在 `state.json` 中只能记为 `unconsumed`：引擎实际读的是工作区文件（内容正确），`metadata.json` 的 `generation_info.commit_id` 却只能写 HEAD。由此产生两个后果：

1. 产物与 HEAD 的对应关系是假的：下一轮把 HEAD 当 `old_commit` 会漏掉这些改动。
2. 质量门只能报「工作区有 N 个未提交源码改动」，无法回答产物到底对应哪个状态。

`createWorkspaceSnapshot({ repoRoot, changeSet })` 解掉第 1 条；快照不是仓库历史中的提交、不挂 ref，不能充当已提交基线的推进目标，所以基线语义仍由质量门与落地器把关，见 [Contract_Validation,_Quality_Gate,_and_Proofreading](contract-validation-quality-gate-and-proofreading.md)。

### 实现机制

快照使用**独立 index 文件**（环境变量 `GIT_INDEX_FILE` 指向系统临时目录下的 `index`），依次执行：

1. `git rev-parse HEAD` 取 `parent`；
2. `git read-tree <parent>` 用独立 index 复现 HEAD 树；
3. `git add -A -- .` 把新增、删除、改名与所有工作区改动纳入独立 index（`-- .` 限定当前目录，避免 CWD 在子目录时漏路径）；
4. `git write-tree` 得到树对象；
5. `git -c user.name=dsh-codewiki -c user.email=dsh-codewiki@localhost commit-tree <tree> -p <parent> -m ...` 生成真实 commit，校验返回值为 40 位小写十六进制；
6. `git diff --name-only -M <parent>..<sha>` 统计变更文件数（仅作人读证据，统计失败不影响快照成立）；
7. `finally` 清理临时 index 目录，tree 与 commit 对象已落在 `.git/objects` 中。

```mermaid
flowchart TD
  S["createWorkspaceSnapshot(repoRoot, changeSet)"] --> C{"changeSet 给定且 staged+unstaged+untracked 全为 0?"}
  C -->|是| NO["ok:false, 无需快照, HEAD 即准确对应"]
  C -->|否| P["git rev-parse HEAD 取 parent"]
  P --> T["mkdtemp 独立 GIT_INDEX_FILE"]
  T --> R["git read-tree parent"]
  R --> A["git add -A -- ."]
  A --> W["git write-tree 得 tree"]
  W --> K["git commit-tree tree -p parent 不写 ref"]
  K --> V{"sha 为 40 位十六进制?"}
  V -->|否| FAIL["ok:false + error"]
  V -->|是| D["git diff --name-only -M parent..sha 统计 files"]
  D --> OK["ok:true, sha, parent, files, skipped"]
  OK --> CL["finally 删除临时 index 目录"]
  FAIL --> CL
```

关键不变量：

- 用户的分支、HEAD、工作区与真实 index **一个字节都不动**，已 staged 的内容不会被顺手提交或清空。
- 返回的 sha 是真实可达 commit 对象，可被 `git cat-file -t` 校验；但因不挂任何 ref，`gc` 后自然消失，**不得**作为已提交基线推进。
- 失败一律返回 `{ ok:false, sha:'', parent:'', files:0, skipped:[], error }`，调用方退回「用 HEAD 记账」并记 note，绝不因造不出快照让一次编译失败。
- `native-run.js` 1.9 段只在 `changeSet?.ok && dirty > 0` 且 `deps.snapshot !== false` 时调用它；`consumedCommit` 取 `snapshot.ok ? snapshot.sha : changeSet.headCommit`，与增量起点 `baseCommit` 分开命名。
- 该 sha 通过 `payload.commitId` 传给引擎，落入 `metadata.generation_info.commit_id`；质量门 `assessBaseline` 收到 `consumedInputCommit: snapshot.sha` 后，若产物 `artifactCommit === consumed` 且工作区确有未提交源码改动，则记为 `baseline.consumedInput`（commit + 路径清单）而非 `uncommitted-input` 缺陷，并在结果 notes 中可见「本轮把 N 个未提交源码改动一并写进产物」。
- 连续性仍由 `native-state.js` 的 `unconsumed` 携带，基线本身只认已提交的 `_meta.yaml`。

### 跨轮数据流

```mermaid
flowchart LR
  W["工作区四路改动 staged / unstaged / untracked"] --> CS["change-set.js collect"]
  CS --> SNAP["createWorkspaceSnapshot"]
  SNAP -->|sha 不挂 ref| CC["consumedCommit"]
  CS -->|headCommit| CC
  CC -->|无快照时回退 HEAD| P["runEngine payload.commitId"]
  P --> META["metadata.generation_info.commit_id"]
  META --> G["quality-gate assessBaseline"]
  G -->|art === consumed| CI["baseline.consumedInput 证据"]
  G -->|art !== consumed 且工作区脏| DEF["uncommitted-input 缺陷"]
  CI --> NOTE["notes 记录吞下哪些未提交改动"]
  CS --> UNC["state.json unconsumed"]
  UNC --> NEXT["下一轮增量决议与变化集对齐"]
```

辅助函数：

- `snapshotExists({ repoRoot, sha })`：校验 `sha` 为 40 位小写十六进制后执行 `git cat-file -t <sha>`，结果为 `commit` 才返回 `true`。供测试与排障使用，**不参与裁决**。
- `shortSha(sha)`：经 `toPosix` 归一后取前 12 位，供日志与 note 展示（例如 `native-run.js` 的快照 note）。

## API 速查

`lib/engine/manifest.js`

| 导出 | 签名 | 作用 |
| --- | --- | --- |
| `MANIFEST_VERSION` | 常量 `1` | 清单格式版本 |
| `ENGINE_LOCK_REL` | 常量 `.codewiki/engine-lock.json` | 锁文件相对路径 |
| `UPSTREAM_COMMIT` | 常量 `bfa95b6b...` | 上游源码锁 |
| `normalizeUpstreamCommit` | `(value) => string` | 40 位小写十六进制归一，非法返回 `''` |
| `probeEnvironment` | `async ({probe, engineRoot, upstreamCommit}) => facts` | 只读探测并计算指纹，缺 `probe` 抛错 |
| `fingerprintOf` | `(facts) => string` | `sha256` 前 16 位，输入为版本、Python 版本、上游 commit |
| `readLock` | `({repoRoot}) => object \| null` | 读锁，缺失或损坏返回 `null` |
| `compareLock` | `({current, lock}) => {status, diffs, current, locked}` | 机读差异比对，缺 `current` 抛错 |
| `buildLockBody` | `(current) => string` | 构造锁正文不写盘，缺 `fingerprint` 抛错 |
| `writeLock` | `({repoRoot, current}) => string` | 临时文件 + rename 原子写盘，缺 `repoRoot` 抛错 |
| `doctor` | `async ({probe, repoRoot, engineRoot, upstreamCommit}) => result` | 一次给出 `ok, status, current, diffs, advice`，不抛 |

`lib/engine/workspace-snapshot.js`

| 导出 | 签名 | 作用 |
| --- | --- | --- |
| `createWorkspaceSnapshot` | `({repoRoot, changeSet}) => {ok, sha, parent, files, skipped, error}` | 用独立 index 制造不挂 ref 的工作区快照 |
| `snapshotExists` | `({repoRoot, sha}) => boolean` | `git cat-file -t` 校验对象类型为 `commit` |
| `shortSha` | `(sha) => string` | 取 sha 前 12 位用于展示 |

## 环境与构建依赖

- `tools/fsoft-engine/setup-env.sh` 是 `doctor` 报 `unhealthy` 时的唯一修复路径：它用 `locked-requirements.txt` 与 `constraints.txt` 以 `--no-deps` 精确复制已验证的 Python 环境，再以 editable 安装 FSoft 引擎本体，随后跑 `pip check`、预下载 `tree-sitter-language-pack` grammar（`dart / go / javascript / lean / typescript / vue / zig`）与 import 冒烟。该脚本只在插件仓库之外建 venv，不碰 DSH 进程的 Python。
- `cordis.patch.yml` 定义 `nativeEngine`、`nativeEnginePython`、`nativeEngineEntry`、`nativeEngineTimeoutMs` 等配置项，明确「环境不闭合时以 `engine-deps` 明确失败」，并指向 `setup-env.sh`。
- `package.json` 将 `tools/fsoft-engine/setup-env.sh`、`constraints.txt`、`locked-requirements.txt` 纳入发布 `files`，要求 `node >= 24.9.0`；`nativeEngine` 通道需要本机 Python 3.10+ 与闭合依赖环境。

参见 [fsoft_engine_tooling_probes_and_environment](fsoft-engine-tooling-probes-and-environment.md) 与 [build_deployment_configuration](build-deployment-configuration.md)。

## 排障与审计

首次落盘的 `.codewiki/engine-lock.json` 形如：

```json
{
  "manifestVersion": 1,
  "fingerprint": "<sha256 前 16 位>",
  "version": "2.0.0",
  "pythonVersion": "3.12.x",
  "upstreamCommit": "bfa95b6b201a12164e8713d4a802639a1c9a6dbe",
  "engineRoot": "<toPosix 归一后的引擎源码根>",
  "pipCheckOk": true,
  "recordedAt": "<ISO 时间戳>"
}
```

常见处置：

| 现象 | 判定 | 处置 |
| --- | --- | --- |
| `probe-failed` / `engine-missing` | 解释器或入口脚本不可用 | 检查 `nativeEnginePython` 与 `nativeEngineEntry` |
| `unhealthy` / `engine-deps`（pip check 失败） | 依赖不闭合 | 运行 `bash tools/fsoft-engine/setup-env.sh <目标目录> <FSoft 源码根> [python]`，不自动绕过 |
| `drift` 且 diffs 仅 `upstreamCommit` | 插件自身升级了上游声明 | 放行并在本轮落地时重写锁 |
| `drift` 且 diffs 包含 `version` 或 `pythonVersion` | 真实运行环境变化 | 确认后删除本仓库 `.codewiki/engine-lock.json` 重跑，锁会在本轮落地时重写 |
| 产物已覆盖未提交改动但基线未推进 | 快照不是已提交基线 | 查看 `baseline.consumedInput` 与 `state.json` 的 `unconsumed`，由下一轮 committed diff 消化 |

## 相关文档

- [engine_javascript_orchestration_and_quality](engine-javascript-orchestration-and-quality.md) 与本模块所属流水线总览：[Documentation_Generation_and_Quality_Pipeline](documentation-generation-and-quality-pipeline.md)
- 编排与调用链：[Engine_Execution_Orchestration](engine-execution-orchestration.md)、[Engine_Invocation_and_Native_Runner_native_orchestration](engine-invocation-and-native-runner-native-orchestration.md)
- 质量门与基线裁决：[Contract_Validation,_Quality_Gate,_and_Proofreading](contract-validation-quality-gate-and-proofreading.md)
- 落地事务、受管状态与覆盖度：[Wiki_Plan_Application,_Coverage,_and_Document_State](wiki-plan-application-coverage-and-document-state.md)
- 模型桥：[LLM_and_OpenAI_Bridges](llm-and-openai-bridges.md)
- 变更集采集与源码路径归一：[Update_Guard_and_Change_Detection](update-guard-and-change-detection.md)、[engine_python_analysis_runtime](engine-python-analysis-runtime.md)
