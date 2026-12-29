# 更新记录、终态裁决与原生引擎打包环境

本模块汇聚 `@ikliml666/dsh-codewiki` 的三类"可复盘 / 可分发 / 可运行"基础设施：

- **可机读更新记录与终态裁决**（`lib/update-record.js`）：把一次编译的 `ChangeSet`、`UpdatePlan` 与逐篇结果收敛为版本化 JSON，判定 `done` / `partial` / `failed` / `cancelled`，并明确回答"能不能推进编译基线"。它修的是"编译结束只留 `writtenCount`/`failedCount` 两个数字，1 篇成功 19 篇失败也报「完成」"这一审计缺陷。
- **插件分发清单**（`package.json`）：声明 npm 包元信息、`files` 白名单、运行引擎要求与 cordis 加载方式，决定哪些脚本与冻结依赖清单随包发布。
- **原生引擎环境构建脚本**（`tools/fsoft-engine/setup-env.sh`）：在仓库外的独立 venv 中按冻结快照精确复现 FSoft Python 引擎环境，避免依赖解析冲突，并提供离线可用的 tree-sitter grammar。

三者共同服务于"编译结果诚实、环境可信、产物可复现"这一系统目标。编译管线本身见 [CodeWiki_Generation_Engine_Pipeline.md](../../CodeWiki_Generation_Engine_Pipeline.md)，宿主服务与界面见 [Extension_UI,_Command_Controller,_and_Host_Integration.md](../../Extension_UI,_Command_Controller,_and_Host_Integration.md)。

## 1. 架构与组件关系

```mermaid
flowchart TB
  subgraph Host["宿主与调度"]
    IDX["index.js - apply / createJobService / saveRecord / finishJob"]
    PNL["client.js - CodewikiPanel"]
    PATCH["cordis.patch.yml"]
  end

  subgraph ThisModule["本模块"]
    UR["lib/update-record.js - 更新记录与终态裁决"]
    PKG["package.json - 分发清单"]
    SETUP["tools/fsoft-engine/setup-env.sh - 环境构建"]
  end

  subgraph Upstream["编译管线与状态"]
    CS["lib/change-set.js - collect"]
    QG["lib/engine/quality-gate.js - gateNativeOutput"]
    NR["lib/engine/native-run.js - runNativeJob"]
    MAN["lib/engine/manifest.js - doctor / writeLock"]
    LOCKED["tools/fsoft-engine/locked-requirements.txt + constraints.txt"]
  end

  PATCH --> IDX
  PKG --> IDX
  PKG --> PNL
  PKG --> SETUP
  PKG --> LOCKED
  CS --> IDX
  IDX --> UR
  UR --> REC["temp/update-record.json 或仓库外 nativeRecordDir"]
  UR --> IDX
  IDX --> PNL
  SETUP --> VENV["独立 venv - codewiki / openai / pydantic 等"]
  VENV --> MAN
  MAN --> NR
  NR --> QG
  QG --> IDX
  IDX --> NR
```

### 1.1 模块边界

| 关注点 | 本模块职责 | 其他模块职责 |
| --- | --- | --- |
| 终态语义与更新记录 | `lib/update-record.js` 的纯函数与两个 IO 助手 | 宿主 `index.js` 何时调用、如何挂到 `job`；见 [Extension_UI,_Command_Controller,_and_Host_Integration/index.js.md](../../Extension_UI,_Command_Controller,_and_Host_Integration/index.js.md) |
| 变更采集与增量计划 | 只消费 `ChangeSet` / `plan` 的摘要字段 | `lib/change-set.js` 的 `collect`，见 [CodeWiki_Generation_Engine_Pipeline/engine/engine_change_tracking.md](../../CodeWiki_Generation_Engine_Pipeline/engine/engine_change_tracking.md) |
| 产物质量闸门 | 把 `qualityIssues` 归为 `quality` blocker | `lib/engine/quality-gate.js` 的 `gateNativeOutput`，见 [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5/engine_5_quality_gate.md](../engine_5/engine_5_quality_gate.md) |
| 引擎依赖闭合 | 提供构建闭合 venv 的脚本 | `lib/engine/manifest.js` 的 `doctor` / `writeLock` 校验并写 `.codewiki/engine-lock.json`，见 [CodeWiki_Generation_Engine_Pipeline/engine_2.md](../../CodeWiki_Generation_Engine_Pipeline/engine_2.md) |
| 面板展示 | `describeOutcome` 提供三态文案 | `client.js` 的 `CodewikiPanel` 渲染 `outcome`、`blockers`、`blockerCount`，见 [Extension_UI,_Command_Controller,_and_Host_Integration/client.js.md](../../Extension_UI,_Command_Controller,_and_Host_Integration/client.js.md) |

## 2. `lib/update-record.js`：更新记录与终态裁决

### 2.1 公开契约

| 常量 / 函数 | 作用 |
| --- | --- |
| `UPDATE_RECORD_VERSION = 1` | 记录格式版本，写入 `record.version`，便于后续演进 |
| `UPDATE_RECORD_REL = 'temp/update-record.json'` | 记录相对于 wiki 根的固定路径 |
| `TERMINAL` / `isTerminalStage(stage)` | 终态集合 `done` / `partial` / `failed` / `cancelled`；`isTerminalStage` 用 `TERMINAL.has(String(stage ?? ''))` 安全判态 |
| `judgeOutcome({ plan, results, options })` | 从逐篇结果与计划推导 `{ outcome, blockers, canAdvanceBaseline, writtenCount, failedCount }` |
| `buildUpdateRecord({...})` | 把 `ChangeSet`、`plan`、`results`、质量问题和终态拼成可序列化 JSON |
| `recordPath(wikiPath)` | `path.join(wikiPath, ...UPDATE_RECORD_REL.split('/'))`，跨平台拼接路径 |
| `saveUpdateRecord(wikiPath, record, fsImpl = fs)` | 递归建目录后以 UTF-8 写 JSON，返回 `{ ok, path }` 或 `{ ok: false, reason }`；`fsImpl` 可注入便于单测 |
| `describeOutcome(outcome, blockers = [])` | 面板 / 工具文案，使 `done` / `partial` / `failed` 一眼可分 |

`isTerminalStage` 虽小，却是调度器避免重复推进、取消标记过滤与终态落盘的公共判据（例如 `index.js` 的 `syncCancelFlags` 与 `client.js` 的任务轮询活动判定）。

### 2.2 `judgeOutcome` 的六类阻塞与终态判定

输入 `results` 为 `[{ name, ok, error?, stopReason? }]`；`options` 支持 `expectedNames`、`qualityIssues`、`indexOk`、`cancelled`、`extraBlockers`。`plan` 可为 `null`（full 编译没有增量计划，此时用 `options.expectedNames` 判缺页）。

```mermaid
flowchart TD
  S["judgeOutcome 入口"] --> C{"options.cancelled?"}
  C -->|是| CC["outcome=cancelled, canAdvanceBaseline=false"]
  C -->|否| R["拆分 results 为 okNames / failed"]
  R --> B1["1 缺页：plan.actions 的 write / requiredNames / expectedNames"]
  R --> B2["2 逐篇失败：article-failed"]
  R --> B3["3 未归属：unmappedSourceChanges 与 missingSources"]
  R --> B4["4 质量闸门：qualityIssues"]
  R --> B5["5 索引：indexOk === false"]
  R --> B6["6 调用方硬阻塞：extraBlockers"]
  B1 --> J{"blockers / failed / missing 均为空?"}
  B2 --> J
  B3 --> J
  B4 --> J
  B5 --> J
  B6 --> J
  J -->|是| D["done"]
  J -->|否| N{"writtenCount === 0 且有失败或缺页或阻塞?"}
  N -->|是| F["failed"]
  N -->|否| P["partial"]
  D --> ADV["canAdvanceBaseline=true"]
  P --> ADVP["仅当 writtenCount>0 且 blockers.length===0 才可推进"]
  F --> ADVF["canAdvanceBaseline=false"]
```

阻塞种类明细：

| `kind` | 触发条件 | 语义 |
| --- | --- | --- |
| `cancelled` | `options.cancelled` | 立即短路，基线不推进 |
| `missing-article` | `plan.actions` 中 `action === 'write'` 未出现在成功或失败集；`plan.requiredNames` 缺失；或无 `plan` 时 `options.expectedNames` 缺失 | 计划要求产出但既没成功也没失败记录，与"明确失败"分开记账以便不同处置 |
| `article-failed` | `results` 中 `ok !== true` | `error` / `stopReason` 截断到 300 字符 |
| `unmapped-changes` | `plan.unmappedSourceChanges` 非空，或 `plan.unmappedChanges` 过滤掉 `.md` 后非空 | 源码变化没有任何文章归属；旧实现正是这里静默放行并推进基线。非源码文件（`README` / `CodeWiki.md` / `CHANGELOG`）的未引用是常态，故过滤 `.md` 以防正常增量永远 `partial` |
| `missing-sources` | `plan.missingSources.length > 0` | 文章缺 `source_files` 证据 |
| `quality` | `options.qualityIssues` | 逐篇质量问题，detail 截断 300 字符 |
| `index` | `options.indexOk === false` | 索引重建或入口文件校验未通过 |
| `extra` 或调用方指定 `kind` | `options.extraBlockers` | 如 git base 不可达导致的 full 退化、执行器整体失败；字符串自动包成 `{ kind: 'extra', detail }` |

终态规则：`done` 要求所有阻塞、失败、缺页均为空；`failed` 要求 0 篇成功且存在失败 / 缺页 / 阻塞；其余为 `partial`。

### 2.3 `canAdvanceBaseline` 的严格性与三通道差异

`judgeOutcome` 的基线判据写成显式形式 `outcome === 'done' || (outcome === 'partial' && writtenCount > 0 && blockers.length === 0)`。文件注释记录了 `.tmp-cab-probe` 探针（2026-10-30）的实测结论：六种降级来源每一种都会压入 blocker，因此 `partial` 分支**当前不可达**，实际等价于 `outcome === 'done'`。

之所以保持严格并显式展开，是因为同一系统里三条通道的基线语义并不相同：

- 本函数服务的 blocker 含"未归属变更""缺页"这类**没消化完**语义；一旦放宽，下一轮这些变化不再触发文章更新，wiki 会静默落后于代码。
- `lib/engine/native-run.js` 与 `lib/engine/quality-gate.js` 采用"有成果且无硬缺陷"口径（0.16.1 为打破全量死循环放宽），由 `gateNativeOutput` 的 `baselineEligible` 与落地器的 `advanceBaseline` 显式裁决，见 [CodeWiki_Generation_Engine_Pipeline/engine_3/engine_3_native_run.md](../../CodeWiki_Generation_Engine_Pipeline/engine_3/engine_3_native_run.md) 与 [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md](../engine_5.md)。
- 因此"看起来矛盾"的三处实现实为通道差异；显式写全判据是为了将来若放宽 blocker 规则，`partial` 分支能自动按新语义生效，而非靠 `done` 别名悄悄失效。

### 2.4 `buildUpdateRecord` 的记录结构

`buildUpdateRecord` 在未显式传 `outcome` 时调用 `judgeOutcome({ plan, results, options: { qualityIssues } })`，产出字段：

```mermaid
flowchart LR
  IN["输入 ChangeSet + UpdatePlan + results + qualityIssues + notes"] --> BR["buildUpdateRecord"]
  BR --> META["version / jobId / scope / startedAt / finishedAt / baseCommit / headCommit / wikiPath"]
  BR --> CS["changeSet：state, ok, fallback, reason, 7 类 counts, sourceChanges, ignored"]
  BR --> PL["plan：version, fileLevel, needsFull, fullReason, summary, counts, 三类 components, actions 逐条含 reason, unmappedChanges, routedTo, missingSources, warnings"]
  BR --> RS["results：name, ok, stopReason, error(≤300)"]
  BR --> JD["outcome / blockers / canAdvanceBaseline / writtenCount / failedCount / qualityIssues / notes(末尾 20 条)"]
```

关键设计约束：

- **每个 action 都要有 `reason`**：这是"可复盘"的最低要求；`staleIssues` 仅保留 `kind` 和 `detail`。
- **不塞整图**：`changeSet` 只存各类计数与路径清单，`plan` 只存摘要与 action 列表；job 文件里只留路径与摘要，避免整张图与任务快照把 `jobs.json` 撑爆（实测曾达 518KB）。
- **异常隔离**：`saveUpdateRecord` 捕获 IO 异常并返回 `{ ok: false, reason }`（截断 200 字符），不抛给调用方；`index.js` 的 `saveRecord` 对记录生成异常也只记 note。

### 2.5 记录落盘的两条通道

```mermaid
sequenceDiagram
  participant H as index.js - createJobService
  participant U as lib/update-record.js
  participant D as 磁盘
  participant P as client.js - CodewikiPanel

  H->>H: 编译结束，构造 judged = {outcome, blockers, canAdvanceBaseline}
  H->>U: buildUpdateRecord(jobId, scope, changeSet, updatePlan, articles, judged, ...)
  U->>U: judgeOutcome 或采用传入的 outcome
  U-->>H: record JSON
  alt 旧通道（含 job.wikiPath）
    H->>U: saveUpdateRecord(job.wikiPath, record)
    U->>D: mkdirSync + writeFileSync 到 <wikiPath>/temp/update-record.json
  else 原生通道（outDir = nativeRecordDir()）
    H->>U: saveUpdateRecord(path.join(outDir, job.id), record)
    U->>D: 写到仓库外的记账目录
  end
  U-->>H: {ok, path} 或 {ok:false, reason}
  H->>H: job.updateRecord = {path, outcome, blockers, canAdvanceBaseline}
  H->>P: jobSummary 暴露 updateRecord / outcome / blockers / blockerCount
  Note over H,D: 原生通道提交发生在落地器内部，<br/>若写回 .codewiki/temp/ 会留下未跟踪脏文件
```

原生通道使用 `outDir` 例外通道的原因：提交已在 `applyNativeOutput` 内完成，此时再往 `.codewiki/temp/` 写盘必然晚于提交，每轮之后工作区都会残留 `?? .codewiki/temp/update-record.json`，破坏"无变化轮零副作用"。路径随 `job.updateRecord.path` 出去，可复盘性不丢而工作区保持干净。

`describeOutcome` 的三态文案（面板 `finishJob` 的 `note` 直接使用）：

| `outcome` | 文案 |
| --- | --- |
| `done` | `完成（所有变化已消化）` |
| `partial` | `部分完成（N 项未满足：首个 blocker 的 detail 或 kind，截断 120 字符）` |
| `cancelled` | `已取消` |
| `failed` | `失败（首个 blocker 的 detail 或 kind，截断 160 字符；无则「无可用成果」）` |

## 3. `package.json`：分发与运行契约

`package.json` 定义包名 `@ikliml666/dsh-codewiki`、版本 `0.22.1`、`type: "module"`、`main: "index.js"`、`exports`（`.` → `./index.js`，`./client` → `./client.js`），MIT 许可，发布到公开 npm。

### 3.1 运行与宿主要求

| 字段 | 值 | 含义 |
| --- | --- | --- |
| `engines.node` | `>=24.9.0` | Node 运行时下限 |
| `engines.dsh` | `>=0.2.0-rc.0 <0.5.0-0` | DeepSeek Harness 宿主版本区间 |
| `dependencies` | `@deepseek-ai/schemastery: ^3.18.4`、`@vscode/ripgrep: ^1.18.0` | 配置 schema 与仓库搜索的仅有两个 npm 依赖 |
| `dsh.client.platform` | `"web"` | 启用 web 面板半边（配合 `./client` 导出） |
| `dsh.bundle.patch` | `"./cordis.patch.yml"` | 随包自动合并到 profile 的 cordis 补丁；安装方式与配置键见 [Extension_UI,_Command_Controller,_and_Host_Integration/cordis.patch.yml.md](../../Extension_UI,_Command_Controller,_and_Host_Integration/cordis.patch.yml.md) |

包描述明确两种引擎通道：默认驱动上游 `FSoft-AI4Code/CodeWiki` Python 引擎（需要本机 Python 3.10+ 与闭合依赖环境），并保留最小内置 Node 通道供无法运行 Python 的宿主使用。

### 3.2 `files` 白名单与脚本分发

`files` 明确列出随包发布的内容：`index.js`、`client.js`、`cordis.patch.yml`、`lib`（排除 `lib/**/__pycache__`）、`bin/cw.exe`、`bin/cw`、`docs`、`tools/fsoft-engine/setup-env.sh`、`tools/fsoft-engine/constraints.txt`、`tools/fsoft-engine/locked-requirements.txt`、`LICENSE`、`README.md`、`CHANGELOG.md`、`CodeWiki.md`。

```mermaid
flowchart LR
  PKG["package.json files 白名单"] --> RUN["运行时：index.js / client.js / lib / bin / cordis.patch.yml"]
  PKG --> ENV["环境搭建：setup-env.sh + constraints.txt + locked-requirements.txt"]
  PKG --> DOC["文档与元数据：docs / README.md / CHANGELOG.md / CodeWiki.md / LICENSE"]
  ENV -.->|冻结快照安装| VENV["仓库外 venv"]
  PROBE["tools/fsoft-engine/probe-*.py / fixtures / test-*.py"] -.->|不在 files 中，仅仓库内回归使用| DEV["开发验证"]
```

注意 `tools/fsoft-engine/` 下的探针脚本、fixtures 与 vendored 验证脚本**不在** `files` 白名单内，它们属于仓库内回归测试资产，见 [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine/fsoft-engine_vendored_regression.md](fsoft-engine_vendored_regression.md) 与 [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine/fsoft-engine_graph_probes.md](fsoft-engine_graph_probes.md)。而 `setup-env.sh` 与两份冻结清单随包发布，是用户修复 `engine-deps` 的官方入口（`manifest.js` 的 `doctor` 在 `unhealthy` 时的 `advice` 直接指向它）。

## 4. `tools/fsoft-engine/setup-env.sh`：可信原生引擎环境

### 4.1 问题背景

FSoft 依赖树中 `openai` / `pydantic-ai-slim` / `pydantic` 的版本约束互相冲突，用 `pip install -r freeze.txt` 走正常依赖解析必然 `ResolutionImpossible`（实测：`Cannot install ... pydantic-ai-slim==2.61.0 and pydantic-ai-slim[anthropic,cli,evals,google,logfire,mcp,openai,web]==2.61.0 because these package versions have conflicting dependencies`）。

冻结清单 `locked-requirements.txt` 本身是一个**已解析完成的完整环境快照**，因此脚本采用"不重解析、按快照落盘 + 反向验证"的策略；`constraints.txt` 防止清单里未钉死的间接依赖被 pip 升级跑偏。

### 4.2 用法与参数

```bash
bash tools/fsoft-engine/setup-env.sh <目标目录> <FSoft 源码根> [python 可执行文件]
```

- `TARGET`：venv 目标目录，默认解释器 `PY="${3:-python}"`；若目录不存在则 `"$PY" -m venv "$TARGET"` 创建。自动适配 `$TARGET/bin/python`（POSIX）与 `$TARGET/Scripts/python.exe`（Windows）。
- `FSOFT_SRC`：FSoft 源码根，必须包含 `codewiki/` 包，否则 `[1A]` 阶段报错退出。
- 正常用法（装仓库内 vendor 的那份，含本仓库修复）：`bash tools/fsoft-engine/setup-env.sh ../.probe-fsoft/venv ../vendor/fsoft-codewiki`
- 对照用法（装未修改的上游快照，只用于量"修复前"）：`bash tools/fsoft-engine/setup-env.sh /tmp/venv-upstream ../.probe-fsoft/src`
- 脚本只在插件仓库**之外**建环境，不把 venv 提进 git，也不碰 DSH 进程的 Python。

### 4.3 执行流程

```mermaid
flowchart TD
  A["校验参数与 FSOFT_SRC/codewiki 存在、LOCKED 存在"] --> B["打印 python 版本，必要时创建 venv 并定位 VPY"]
  B --> C["step1: pip install --no-deps -c constraints.txt -r locked-requirements.txt"]
  C --> D["step2: pip install --no-deps -e FSOFT_SRC 安装引擎本体"]
  D --> E["step3: pip check 反向验证依赖闭合"]
  E --> F["step3.5: tree_sitter_language_pack.download 预下载 7 种 grammar"]
  F --> G["step4: import 冒烟 codewiki / openai / pydantic / tree_sitter / litellm / tiktoken"]
  G --> H["完成：环境在 TARGET"]
```

各步骤要点：

1. **step1 冻结快照落盘**：`--no-deps` 避免重新解析导致的 `ResolutionImpossible`，等价于精确复制已验证的环境组合。
2. **step2 editable 安装引擎本体**：`pip freeze` 不会包含 editable 安装的 `codewiki` 自己（只体现为依赖清单），所以必须显式 `-e "$FSOFT_SRC"` 安装一次源码，否则环境里没有引擎可执行代码。
3. **step3 `pip check`**：`--no-deps` 装出来的环境靠这一步兜底，验证依赖闭合；这与 `manifest.js` 的 `doctor` / `engine-lock.json` 中 `pipCheck` 判定一致。
4. **step3.5 预下载 grammar**：`tree-sitter-language-pack` 1.x 不把 grammar 打进 wheel，首次使用时才下载到 `cache_dir()`；`Dart` / `Go` / `Lean` / `Vue` / `Zig` 的分析都经它取 parser（纯 JS/TS/Python 等走各自的 `tree-sitter-*` 包）。一次下全 `["dart", "go", "javascript", "lean", "typescript", "vue", "zig"]`，否则离线机器首次编译含 `.vue` / `.go` / `.dart` 的仓库会在图阶段以 `GrammarUnavailableError` 失败，而那一步没有网络保证。
5. **step4 import 冒烟**：`set -euo pipefail` 保证任何一步非零立刻退出，不会留一个"看起来装好了"的半截环境。

### 4.4 与宿主配置的衔接

`cordis.patch.yml` 中 `nativeEnginePython` 留空时按 `DSH_CODEWIKI_PYTHON` → `python` 的顺序取值，刻意不做"找一个能用的解释器"的启发式（猜错会把环境不闭合伪装成引擎坏了）。`nativeEngine` 默认 `true`，环境不闭合时以 `engine-deps` 明确失败；用户按 `doctor` 的 `advice` 运行本脚本修复后，`.codewiki/engine-lock.json` 在后续成功轮与产物同事务写入并提交（见 [CodeWiki_Generation_Engine_Pipeline/engine_2.md](../../CodeWiki_Generation_Engine_Pipeline/engine_2.md) 的 `doctor` / `writeLock` 与 `native-run.js` 的 3.6 段落锁逻辑）。

## 5. 端到端数据流

```mermaid
flowchart LR
  subgraph Build["环境准备（一次性）"]
    S1["setup-env.sh"] --> S2["仓库外 venv"]
    S2 --> S3["manifest.js doctor / engine-lock.json"]
  end
  subgraph Compile["单次编译"]
    C1["ChangeSet + UpdatePlan + 逐篇 results"] --> C2["judgeOutcome → outcome / blockers / canAdvanceBaseline"]
    C2 --> C3["buildUpdateRecord → 版本化 JSON"]
    C3 --> C4["saveUpdateRecord → temp/update-record.json 或 nativeRecordDir"]
    C2 --> C5["finishJob → job.outcome / job.blockers"]
    C5 --> C6["jobSummary → CodewikiPanel 三态与阻塞原因"]
  end
  S3 --> C1
  C4 --> C7["事后复盘：为什么没重写、哪些变更无人管"]
```

## 6. 设计不变量与排障要点

| 不变量 | 依据与后果 |
| --- | --- |
| 终态诚实性：1 篇成功 19 篇失败必须是 `partial`，不能报 `done` | `judgeOutcome` 把缺页、逐篇失败、未归属变更逐条进 `blockers`；`describeOutcome` 与面板 `jobCard` 显示 `blockerCount` 与首个原因 |
| 基线只代表"所有变化已消化" | `canAdvanceBaseline` 在 `update-record.js` 中保持严格；`partial` 轮不得推进基线，否则未消化变化下一轮不再触发更新 |
| `job` 文件只存路径与摘要，不塞整图 | `buildUpdateRecord` 聚合摘要，`saveRecord` 只把 `{ path, outcome, blockers, canAdvanceBaseline }` 挂到 `job.updateRecord` |
| 记录落盘不影响交付 | `saveUpdateRecord` 捕获 IO 异常；`saveRecord` 的生成异常仅记 note，不让一次编译因记账失败 |
| 原生通道记录必须写到仓库外 | 落地器内部已提交，写回 `.codewiki/temp/` 会留下未跟踪文件，破坏无变化轮零副作用 |
| 环境不闭合必须显式失败，不降级不绕过 | `setup-env.sh` 用冻结快照 + `pip check`；`doctor` 以 `engine-deps` 失败并指引该脚本；不做解释器启发式搜索 |
| venv 与 grammar 缓存自包含 | 脚本在仓库外建 venv 并预下载 7 种 grammar，保证离线机器首次编译不因 `GrammarUnavailableError` 失败 |

常见排障路径：

- `outcome` 是 `partial` 但 `writtenCount > 0`：查看 `job.updateRecord` 指向的 JSON 中的 `blockers`，按 `kind` 区分缺页、失败、未归属变更、质量问题或索引问题；不要通过放宽基线判据"修绿"。
- `engine-deps` / `engine-missing`：检查 `nativeEnginePython` 与 `DSH_CODEWIKI_PYTHON` 是否指向 `setup-env.sh` 建出的 venv，重跑脚本后核对 `pip check` 与 import 冒烟输出。
- 离线编译 `.vue` / `.go` / `.dart` 报 `GrammarUnavailableError`：确认已执行 step3.5，且 `tree_sitter_language_pack.cache_dir()` 含对应 grammar。
- 工作区出现 `?? .codewiki/temp/update-record.json`：说明原生通道没有走 `outDir` 例外路径，检查 `index.js` 的 `saveRecord` 调用是否传入 `{ outDir: nativeRecordDir() }`。

## 7. 相关模块索引

- [Extension_UI,_Command_Controller,_and_Host_Integration.md](../../Extension_UI,_Command_Controller,_and_Host_Integration.md) — 宿主插件入口、面板与命令控制器
- [Extension_UI,_Command_Controller,_and_Host_Integration/index.js.md](../../Extension_UI,_Command_Controller,_and_Host_Integration/index.js.md) — `apply`、`finishJob`、`saveRecord`、`jobSummary` 与 `progressView`
- [Extension_UI,_Command_Controller,_and_Host_Integration/cordis.patch.yml.md](../../Extension_UI,_Command_Controller,_and_Host_Integration/cordis.patch.yml.md) — bundle 安装方式与 `nativeEnginePython` 等配置项
- [CodeWiki_Generation_Engine_Pipeline/engine/engine_change_tracking.md](../../CodeWiki_Generation_Engine_Pipeline/engine/engine_change_tracking.md) — `ChangeSet` 采集
- [CodeWiki_Generation_Engine_Pipeline/engine_2.md](../../CodeWiki_Generation_Engine_Pipeline/engine_2.md) — `doctor`、`writeLock`、契约与 LLM 桥
- [CodeWiki_Generation_Engine_Pipeline/engine_3/engine_3_native_run.md](../../CodeWiki_Generation_Engine_Pipeline/engine_3/engine_3_native_run.md) — 原生引擎执行器与基线裁决
- [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5/engine_5_quality_gate.md](../engine_5/engine_5_quality_gate.md) — `gateNativeOutput`、`baselineEligible`
- [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine.md](../fsoft-engine.md) — 搜索索引、工具与 vendored 平台总览
- [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine/fsoft-engine_vendored_regression.md](fsoft-engine_vendored_regression.md) — vendored 分析器回归与 fixtures
- [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine/fsoft-engine_graph_probes.md](fsoft-engine_graph_probes.md) — 图探针脚本集
