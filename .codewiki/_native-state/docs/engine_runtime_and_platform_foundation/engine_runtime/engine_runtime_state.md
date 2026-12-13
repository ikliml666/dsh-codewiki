# 引擎运行时状态管理

本模块负责**跨轮持久化的一切"账"**：外部引擎（上游 FSoft Python 引擎）到底是哪个版本、环境闭不闭合、上一轮留下了哪些受管产物、工作区里那些还没提交的改动对应哪个 commit。它不启动进程、不调用模型、不写文章——它只回答三个问题：**"现在跑的是哪个引擎？"**、**"下一轮还能不能做增量？"**、**"本轮产物对应代码的哪个状态？"**。

三个核心文件构成三条独立但共享同一套落盘事务的支柱：

| 文件 | 支柱 | 回答的问题 |
| --- | --- | --- |
| `lib/engine/manifest.js` | 环境指纹与引擎锁 | 跑的是哪个引擎、哪个 Python、哪份上游源码；环境有没有漂 |
| `lib/engine/native-state.js` | 跨轮受管状态 | 上一轮的模块树 / 依赖图 / 元数据 / 文章在哪；能不能做组件级增量 |
| `lib/engine/workspace-snapshot.js` | 工作区快照 | 未提交改动对应哪个 commit；产物的"消费基线"指向谁 |

进程管理、协议解析、超时/静默/取消属于 [engine_runtime_execution.md](engine_runtime_execution.md)；模型通道属于 [engine_llm_bridges.md](../engine_llm_bridges.md)；本模块只提供**证据与凭据**，由 `lib/engine/native-run.js` 编排。

---

## 模块定位与边界

```mermaid
flowchart TB
  subgraph ORCH["编排层（不属于本模块）"]
    NR["lib/engine/native-run.js<br/>一轮编译的主流程"]
    AP["lib/engine/apply-plan.js<br/>落地器：写集 + pre-image + 回滚 + 提交"]
  end

  subgraph STATE["engine_runtime_state（本模块）"]
    MF["lib/engine/manifest.js<br/>doctor / writeLock"]
    NS["lib/engine/native-state.js<br/>stateDocFiles 等"]
    WS["lib/engine/workspace-snapshot.js<br/>createWorkspaceSnapshot"]
  end

  subgraph EXT["外部事实来源"]
    PY["Python venv + 上游 FSoft 源码"]
    GIT["git 仓库（HEAD / index / objects）"]
    DISK[".codewiki/_native-state/<br/>.codewiki/engine-lock.json"]
  end

  NR -->|"探测环境事实"| MF
  NR -->|"水合 / 采集 / 决策"| NS
  NR -->|"造临时 commit"| WS
  MF --> PY
  WS --> GIT
  NS --> DISK
  MF -.->|"锁正文进写集"| AP
  NS -.->|"state 文件进写集 extraFiles"| AP
```

**本模块刻意不做的事**（这些边界是设计的一部分，不是遗漏）：

- 不 `spawn` 进程：`manifest.js` 接收调用方传入的 `probe()` 函数而不是自己启动 Python，因此该层是纯的、可单测的。
- 不安装依赖、不修环境、不联网：`doctor` 是**只读诊断**，修复是 `tools/fsoft-engine/setup-env.sh` 的职责（见 [build_and_config.md](../build_and_config.md)）。
- 不直接写仓库文件：`writeLock` 虽然存在，但生产路径不使用它——锁正文由 `buildLockBody` 生成后作为**写集项**交给落地器，与文章同事务落盘。
- 不决定全量还是增量：只提供 `isUpdateEligible` 的判定事实，决议在 `native-run.js` 里做。

---

## 支柱一：环境指纹与引擎锁（`lib/engine/manifest.js`）

### 为什么需要它

FSoft 是**外部**引擎，版本与依赖都不由本仓库控制。没有清单的话，同一份 wiki 在不同机器、不同 pip 状态下会产出不同结果，而错误会表现为"模型不听话"而不是"环境漂了"——这是最难查的一类问题。

### 常量与约定

| 名称 | 值 | 含义 |
| --- | --- | --- |
| `MANIFEST_VERSION` | `1` | 清单格式版本，参与指纹计算 |
| `ENGINE_LOCK_REL` | `.codewiki/engine-lock.json` | 锁文件相对仓库根的路径 |
| `UPSTREAM_COMMIT` | `7fcf9354f70a5468bc739d849055f8cbab9d46aa` | 上游 FSoft 源码的**显式**锁定 commit |

`UPSTREAM_COMMIT` 必须是**显式常量**而不是运行时探测值。引擎的 `doctor` / `generate` 自报的 `engine.commit` 取自 `_git_commit(repo_path)`，那是**被编译仓库的 HEAD**，不是 FSoft 源码自己的 commit。两者混淆会导致"换了上游源码"永远不进指纹，而"本仓库提交了一次"反而像换了引擎。

两个概念必须分开记：

- `upstreamCommit` —— 本仓库声明的上游源码锁（审计与漂移判据的唯一来源）；
- `engine.commit` —— 引擎自报的运行现场（只作证据，不参与判定）。

升级上游的唯一合法路径是「改这个常量 + 跑契约测试」，而不是 `pip install` 到最新版。

### 指纹与比对

```mermaid
flowchart TD
  A["probe() 返回 version / pythonVersion / pipCheck"] --> B["probeEnvironment<br/>组装 facts"]
  B --> C["fingerprintOf<br/>sha256 取前 16 位"]
  C --> D["readLock 读 .codewiki/engine-lock.json"]
  D --> E{"lock 存在？"}
  E -- "否" --> F{"pipCheckOk === true？"}
  F -- "否" --> G["unhealthy"]
  F -- "是" --> H["absent"]
  E -- "是" --> I["逐字段比对<br/>version / pythonVersion / upstreamCommit"]
  I --> J{"pipCheckOk === true？"}
  J -- "否" --> G
  J -- "是" --> K{"diffs 非空？"}
  K -- "是" --> L["drift"]
  K -- "否" --> M["match"]
```

指纹只吃**决定产物内容**的因素：引擎版本 + Python 版本 + 上游源码 commit。

```text
manifest:<MANIFEST_VERSION>
version:<version>
python:<pythonVersion>
upstream:<normalizeUpstreamCommit(upstreamCommit)>
        ↓ sha256, 取前 16 位十六进制
```

`pipCheckOk` **不参与指纹**：依赖闭合是"能不能跑"的闸门，不是"产物会是什么"的输入；把它算进指纹会让每次修依赖都像换了引擎。但它**参与状态判定**——指纹一致而依赖不闭合时返回 `unhealthy` 而非 `match`。

### 四种比对状态

| status | 触发条件 | 调用方的处置（`native-run.js`） |
| --- | --- | --- |
| `absent` | 没有锁文件，且依赖闭合 | 放行，本轮把锁正文并入写集（`buildLockBody`） |
| `match` | 全部字段一致且依赖闭合 | 放行 |
| `drift` | 任一字段不一致 | **硬失败** `engine-deps`；唯一例外见下 |
| `unhealthy` | `pip check` 未通过（无论有无锁） | **硬失败** `engine-deps`，不重试、不装包、不"先跑起来再说" |
| `probe-failed` | `probe()` 抛错 | **硬失败** `engine-missing` |

**`upstreamCommit` 单独漂移是唯一的放行例外**：该字段由 `UPSTREAM_COMMIT` 常量给出，插件一升级它就必然不同，这不代表运行现场变了。`native-run.js` 判 `driftFields.length === 1 && driftFields[0] === 'upstreamCommit'` 时放行，并在本轮重写锁；`version` / `pythonVersion` 反映真实环境，仍按硬失败处理。

`compareLock` 里有一个容易回归的细节：**"没有 lock"不等于"环境健康"**。曾经的实现先返回 `absent` 再判 pip check，于是"依赖不闭合"这条事实被整个吞掉，调用方看到 `absent` 只会以为"首次运行"，照跑不误。

### doctor 的返回形状

`doctor()` **不抛异常**（`probe` 抛错会变成 `ok: false` + `status: 'probe-failed'`），返回：

```js
{
  ok,                 // status 为 match / absent 时为 true
  status,             // absent | match | drift | unhealthy | probe-failed
  current,            // 探测到的 facts（含 fingerprint），probe 失败时为 null
  diffs,              // [{ field, locked, current }]，可机读
  advice,             // 人读建议；上游 commit 非法时追加一条 note
}
```

`advice` 的每一档都对应一个具体动作，例如 `drift` 会提示"确认后重写 lock"，而 `unhealthy` 会直接指向 `tools/fsoft-engine/setup-env.sh`。

### 落锁时机：为什么锁正文必须进写集

`writeLock` 会原子写盘（临时文件 + `rename`），但**生产路径不使用它**。原因写在 `buildLockBody` 的注释里：若在 apply 之后直接写盘，`engine-lock.json` 就落在提交之外，下一轮会被当成"有未提交改动"再提交一次——**无变化的一轮也会凭空产生一个 commit**。

因此 `native-run.js` 走的是 `buildLockBody(doc.current)` → 追加进 `stateFiles` → 交给 `applyNativeOutput` 的 `extraFiles`，与文章共享同一份 pre-image、同一次回滚、同一个自动提交。

同时**不能在 doctor 阶段写**：那会让 `.codewiki/` 目录早于 `cw init` 存在，落地器会把"有 `.codewiki` 却没有 `_meta.yaml`"判成人工破坏的半截库并拒绝自动初始化，首次编译必然在最后一步整批失败并回滚所有文章。

```mermaid
sequenceDiagram
  participant NR as native-run.js
  participant M as manifest.js
  participant AP as apply-plan.js
  NR->>M: doctor(probe, repoRoot, engineRoot)
  M-->>NR: status = absent
  Note over NR: 只报状态，不写盘
  NR->>M: buildLockBody(doc.current)
  M-->>NR: JSON 文本
  NR->>AP: extraFiles += { rel: ENGINE_LOCK_REL, content }
  AP->>AP: 与文章同 pre-image 写盘 + cw index + 基线 + 提交
```

---

## 支柱二：跨轮受管状态（`lib/engine/native-state.js`）

### 为什么必须有这一层

FSoft 的组件级增量（rung 3）不是"再跑一遍全量、然后挑几篇改"，它要读上一轮留下的四样东西才能算出"改了什么"：

1. `module_tree.json` —— `_update_options()` 里 `exists()` 为假就直接返回 `None`，**整个增量退化成全量**；
2. `temp/dependency_graphs/<repo>_dependency_graph.json` —— `snapshot_old_graph()` 把它复制成 `*.prev.json` 再交给 updater 做图 diff；
3. `metadata.json` —— `generation_info.commit_id` 是 updater 的 `old_commit`，也是质量门的 `artifactCommit`；
4. 上一轮的文章 —— updater 是**原地 patch**，页面不在就要走 `missing_page` 重建，等于白退全量。

这些文件都在引擎的 docs 输出目录里，而那个目录是**临时目录**（每轮一个新 job id）。不持久化它们，第二轮的 `_update_options()` 必然返回 `None`——那正是"每轮都在全量、又慢又贵，却一路绿到底"的根源。

### 目录布局

| 常量 | 值 | 说明 |
| --- | --- | --- |
| `NATIVE_STATE_VERSION` | `1` | `state.json` 格式版本 |
| `NATIVE_STATE_DIR` | `.codewiki/_native-state` | 受管状态根目录（仓库相对，POSIX） |
| `NATIVE_STATE_FILE` | `state.json` | 下一轮凭据 |
| `STATE_REQUIRED_DOCS` | `module_tree.json`、`metadata.json` | 引擎增量**硬依赖**，缺任一只能退全量 |
| `STATE_TEMP_FILES` | `temp/reference_index.json`、`temp/artifact_index.json` | 需跨轮保留的 temp 文件白名单 |
| `STATE_TEMP_DIRS` | `temp/dependency_graphs` | 需跨轮保留的 temp 目录白名单 |

```text
.codewiki/_native-state/
├── state.json                      # 下一轮凭据（buildStatePayload 生成）
└── docs/                           # 引擎产物的镜像副本
    ├── module_tree.json            # 硬依赖
    ├── metadata.json               # 硬依赖
    ├── overview.md                 # 文章（原地 patch 目标）
    ├── <module>/*.md
    └── temp/
        ├── reference_index.json
        ├── artifact_index.json
        └── dependency_graphs/
            └── <sanitize(repo)>_dependency_graph.json
```

### 状态目录为什么以 `_` 开头

`cw index`（`vendor/codewiki/src/main.rs:236-256`）会 `WalkDir` 递归整个 `.codewiki/`，收录所有 `.md` 且**只**跳过仓库相对路径以 `_` 开头的项。把状态放在 `.codewiki/temp/native-state/`（首段是 `temp`）会让持久化的原始文章被收成**第二份**文章——同一页在索引里出现两条链接。

所以状态目录必须是 `.codewiki/_native-state/`：整棵子树首段就是 `_native-state`，`cw index` 自然跳过；落地器的"索引必须收录本次写的 `.md`"校验也带同样的过滤（`apply-plan.js` 的 `findArticlesMissingFromIndex` 里 `seg.startsWith('_')`）。

同样的理由解释了 `archiveDocsTree` 的留档目录**绝不能在仓库内**：`.codewiki/temp/fsoft-raw/` 会把原始文章变成索引里的第二份副本。

### 核心 API

| API | 方向 | 作用 |
| --- | --- | --- |
| `stateDocFiles(stateDir)` | 审计 | 列出受管状态的**必备**路径清单，返回 `[{ rel, docRel }]` |
| `graphFileName(repoRoot)` | 命名 | 按 Python `sanitize_repo_name` 语义生成依赖图文件名 |
| `stateDocsDir(stateDir)` | 布局 | `<stateDir>/docs` |
| `isStateDocPath(rel)` | 判据 | 一份 docs 文件要不要进受管状态 |
| `readState` / `readStateText` | 读 | 反序列化边界，坏数据返回 `ok:false` + `reason` |
| `isUpdateEligible({...})` | 决策 | 能不能走真实增量，以及**为什么不能** |
| `hydrateDocsDir({...})` | 引擎前 | 把状态**复制**进 docsDir（不是移动） |
| `captureDocsDir({...})` | 引擎后 | 把 docsDir 里的状态采成写集项 |
| `buildStatePayload({...})` | 组装 | 生成下一轮的 `state.json` 内容 |
| `stateFileItem(payload)` | 组装 | 包成一条写集项 `{ rel, content }` |
| `stateFingerprint(text)` | 去抖 | 去掉 `updatedAt` / `notes` 后的实质内容指纹 |
| `mergeUnconsumed({...})` | 合并 | 跨轮"未消化变化"的携带与清账（纯函数） |
| `archiveDocsTree({...})` | 留档 | 把整棵原始 docs 树复制到仓库外的证据目录 |

`stateDocFiles` 是最小的一个：它把 `STATE_REQUIRED_DOCS` 与 `STATE_TEMP_DIRS` 展开成"仓库相对路径 + 文档相对路径"的清单，供审计与"哪些路径属于受管状态"的判据使用。它**不读盘**，因此可以在任何阶段安全调用。

### 依赖图文件名必须逐字符对齐

`graphFileName` 用 `\p{L}` / `\p{N}`（Unicode 字母数字）而不是 `[A-Za-z0-9]`：

```js
const safe = base.replace(/[^\p{L}\p{N}]/gu, '_')
return `${safe}_dependency_graph.json`
```

Python 侧 `sanitize_repo_name` 用的是 `c.isalnum()`——那也是 Unicode 语义，中文/日文字符原样保留（实测 `.probe-fsoft/wiki_out_1a/temp/dependency_graphs/` 里就是 `中文_空格_fixture_dependency_graph.json`）。用 ASCII 白名单会把中文仓库名的图判成"缺失"，于是每轮都白退全量。

### 增量资格判定：每个"不能"都要说出来

```mermaid
flowchart TD
  A["isUpdateEligible"] --> B{"readState 成功？"}
  B -- "否" --> C["eligible=false<br/>reason = 磁盘原因"]
  B -- "是" --> D{"module_tree.json 与 metadata.json 都在？"}
  D -- "否" --> E["eligible=false<br/>missing = 缺的文件"]
  D -- "是" --> F{"依赖图 <sanitize(repo)>_dependency_graph.json 在？"}
  F -- "否" --> E
  F -- "是" --> G{"引擎版本变了？"}
  G -- "是" --> H["eligible=false<br/>旧图不再可比"]
  G -- "否" --> I{"记录的 baseCommit<br/>与本次 cw 基线一致？"}
  I -- "否" --> J["eligible=true<br/>但 reason 记下基线不一致"]
  I -- "是" --> K["eligible=true<br/>reason 为空"]
```

"悄悄退全量"会让用户以为增量生效了、实际每轮都在全量重编（又慢又贵），所以**每一个不可增量的原因都必须写进 `fallbackReason`**，并最终出现在 `state.json` 与面板进度里。

注意第 4 步的口径：基线不一致**不是错误**（cw 基线可能被别的任务前移），仍然 `eligible: true`，只是把事实记下来让人看得见。

### 水合与采集：复制而非移动

```mermaid
sequenceDiagram
  participant NR as native-run.js
  participant NS as native-state.js
  participant SD as ".codewiki/_native-state/docs"
  participant DD as "临时 docsDir"
  participant EN as "原生引擎"
  NR->>NS: hydrateDocsDir({ stateDir, repoRoot, docsDir })
  NS->>SD: 递归读文件
  NS->>DD: copyFile（不是 move）
  NS-->>NR: { hydrated, retained, skipped }
  NR->>EN: action = update / generate
  EN->>DD: 就地改写文章、重写图与 metadata
  NR->>NS: captureDocsDir({ docsDir, stateDir })
  NS-->>NR: { files, captured, missing }
```

三条不变量：

1. **只有"完整成功"才允许把本轮采集到的状态写成下一轮的基线**（consume）；`partial` / `failed` / `cancelled` 一律不推进——否则未消化的变化会被当成已消化。
2. **状态不完整 → 显式 full**，并在 `state.json` 里留下 `fallbackReason`；绝不假装 clean。
3. **水合是复制而不是移动**：源在仓库里受 git 管理，是下一轮的权威；目标在临时目录里，引擎会就地改写。移动会让"这一轮失败"直接毁掉下一轮的输入。

`captureDocsDir` 还有两条防御：

- **非 utf8 文本不纳入状态**：读到 U+FFFD 说明原始字节不是合法 utf8，写回去就是坏文件——记进 `missing` 而不是写坏数据。
- **硬依赖缺失单独上报**：`module_tree.json` / `metadata.json` / `dependency_graphs/` 缺失时，即使其他文件都采到了也要在 `missing` 里点名，因为它们缺失时下一轮根本做不了增量。

`isStateDocPath` 的判据是"它是不是下一轮增量需要读的输入"，不是"它在 docs 里"：

```mermaid
flowchart TD
  A["rel（相对 docsDir 的 POSIX 路径）"] --> B{"是 dsh_leaf_checkpoint.json<br/>或其临时文件？"}
  B -- "是" --> X["排除"]
  B -- "否" --> C{"以 .md 结尾？"}
  C -- "是" --> Y["纳入"]
  C -- "否" --> D{"以 temp/ 开头？"}
  D -- "否" --> Y
  D -- "是" --> E{"命中 STATE_TEMP_FILES<br/>或 STATE_TEMP_DIRS？"}
  E -- "是" --> Y
  E -- "否" --> X
```

### `state.json` 的结构与"未消费凭据"

`buildStatePayload` 的关键设计是：**本文件不记录本轮结局**，只记录"本轮开始时的已消费范围"与"本轮看见了哪些变化"。原因是本轮结局（基线是否推进）的权威在 `.codewiki/_meta.yaml`，而 `state.json` 必须在 apply **之前**就落盘（与文章同一份 pre-image）。写成"本轮结局"就得在 apply 之后再改一次文件——那会造出第二个提交，且回滚语义分叉。

于是"未消费凭据"是这样成立的：

- 本轮失败 → `_meta.yaml` 基线未前移（apply 回滚）→ 下一轮 change-set 仍从旧基线算起，`pendingChanges` 里的变化会重新出现（不丢）；
- 本轮成功 → `_meta.yaml` 基线前移 → 下一轮 change-set 起点随之更新，`pendingChanges` 只作为审计记录保留。

| 字段 | 语义 |
| --- | --- |
| `stateVersion` | 与 `NATIVE_STATE_VERSION` 比对，不符即退全量 |
| `consumedRange` | `{ baseCommit, headCommit }`，本轮开始时的已消费范围 |
| `pendingChanges` | 本轮引擎真正看见的变化（四路合一，各数组截断上限 500/2000） |
| `unconsumed` | 已读进产物、但还没进任何 commit 的路径 |
| `engineVersion` | 与 `isUpdateEligible` 的版本比对使用 |
| `scope` / `effectiveScope` | 请求的档位与实际生效的档位（显式记下 full 回退） |
| `updateOutcome` | 引擎自报的 `incremental` / `no_change` / `full` |
| `fallbackReason` | 退全量的**具体**原因 |
| `missingRepair` | 缺页修复凭据，`undefined` = 沿用上一轮，`null` = 明确清除 |
| `notes` | 最近 20 条人类可读说明 |
| `updatedAt` | 时间戳，**不参与** `stateFingerprint` |

`stateFingerprint` 去掉 `updatedAt` 与 `notes` 后比较实质内容：指纹相同就沿用旧文本，否则"无变化的一轮"会因为时间戳变化产生一次真实提交。

### `mergeUnconsumed`：跨轮"丢变化"的解法

FSoft 的组件级增量读的是**工作区实际文件**构建的新图，所以未提交的改动确实会被引擎看见并写进文章；但 cw 基线（`_meta.yaml:last_compiled_commit`）推进的是 HEAD。于是"文章已覆盖未提交改动，基线却停在 HEAD"——下一轮 change-set 从新 HEAD 算起，那些未提交改动就再也算不进变化集里：文章与源码脱节，而系统一路绿到底。

解法是把"已经读进产物、但还没进任何 commit"的路径记进 `unconsumed`，每轮并入变化集，直到它们真的出现在 `git diff base..HEAD` 里才移出。

```mermaid
flowchart LR
  subgraph IN["输入"]
    P["prevUnconsumed<br/>上一轮携带"]
    CS["changeSet<br/>committed / staged /<br/>unstaged / untracked /<br/>deleted / renamed"]
  end
  subgraph CLS["三分类"]
    C1["consumedNow<br/>出现在 committed 里"]
    C2["stillUnconsumed<br/>git 仍看得见，但未提交"]
    C3["dropped<br/>git 完全看不见了"]
  end
  P --> C1
  P --> C2
  P --> C3
  CS --> C2
  C2 --> OUT["unconsumed<br/>= stillUnconsumed ∪ pendingNow"]
  OUT --> EC["effectiveChanges<br/>= sourceChanges ∪ unconsumed"]
```

`dropped` 这一类是踩出来的：只有 `committed` 才算消化的规则会让"文件已被删掉、又从未提交过"的条目**被永久携带**。真机上 `dsh-subagent-auto-router` 积了 37 条 `.dsh-ops/panel/*.json`（目录早被清掉），`dsh-git-worktree` 积了 6 条 `.diag-tmp/*`，结果那两个仓库工作区明明干净，每轮仍判"有变化"跑完整一轮。

判据是"git 看不见"，因此被 `.gitignore` 忽略的文件也会被丢——这是有意的：用户把它们写进 `.gitignore` 就是声明"这不是仓库内容"，它们永远进不了 commit，携带它们等于保证 idle 轮永不成立。

### 原始树留档

`archiveDocsTree` 把引擎产出的**整棵原始 docs 树**复制到仓库外的独立目录。引擎是把产物直接写进 docsDir 的，而 docsDir 是"本轮的临时工作区"——后续的 gate / 采集受管状态 / 落地器都在它上面动手。也就是说**原始产物被就地消费**，一旦落地器做了什么无法从 `.codewiki/` 反推的加工，就没有任何地方能回答"引擎到底给了什么"。

失败语义：留档是**证据**不是产物，拷不动就返回 `ok: false` + `error`，由调用方记 note——绝不能因为它让一次编译失败。目标与源互不嵌套（两个方向都查），跨盘时用 `path.isAbsolute` 排除误判。

---

## 支柱三：工作区快照（`lib/engine/workspace-snapshot.js`）

### 为什么需要它

FSoft 只从 `<old_commit>..<new_commit>` 取 diff，未提交改动不进它的 `update_record`。插件侧的 `lib/change-set.js` 能采到 committed / staged / unstaged / untracked 四路（见 [change_tracking.md](../../documentation_analysis_and_planning/change_tracking.md)），但采到之后只是**记账**，引擎并没有一个"本轮消费到哪"的对象可以对齐——它读的是工作区文件（内容是对的），可 `metadata.json` 的 `commit_id` 只能写 HEAD。两个后果：

1. 工作区脏时，产物与 HEAD 之间的对应关系是假的：文章写的是工作区的内容，记账却指向 HEAD，下一轮增量拿这个 commit 当 `old_commit` 就会漏掉这些改动；
2. 质量门只能报一句"工作区有 N 个未提交源码改动"——如实，但无法回答"那产物到底对应哪个状态"。

本模块解掉第 1 条。第 2 条交给质量门自己表述（它仍然判 partial，因为快照不是仓库历史里的提交，不能当前移的基线——那是对的）。

### 实现：独立 index + git plumbing

```mermaid
flowchart TD
  A["createWorkspaceSnapshot"] --> B{"有 staged / unstaged / untracked？"}
  B -- "否" --> X["ok=false：无需快照"]
  B -- "是" --> C["git rev-parse HEAD"]
  C --> D["mkdtemp 建临时目录<br/>GIT_INDEX_FILE 指向 tmp/index"]
  D --> E["git read-tree HEAD"]
  E --> F["git add -A -- ."]
  F --> G["git write-tree"]
  G --> H["git commit-tree tree -p HEAD<br/>-m 工作区快照"]
  H --> I{"sha 是 40 位十六进制？"}
  I -- "否" --> X
  I -- "是" --> J["git diff --name-only -M<br/>统计变更文件数"]
  J --> K["ok=true<br/>返回 sha / parent / files"]
  K --> L["finally: 删临时 index 目录"]
  X --> L
```

关键点：

- **独立 index 文件**（`GIT_INDEX_FILE`）与用户的真实 index 完全隔离，所以 `add -A` 不会把用户已 staged 的东西顺手提交、也不会清掉他的暂存区。
- **不写任何 ref**：用户的分支、HEAD、工作区、真实 index 一个字节都不动。
- 得到的 sha 是**真实可达 commit**（对象在 `.git/objects` 里，可被 `rev-parse` / `cat-file` 校验），引擎写进 `metadata.generation_info.commit_id` 后，下一轮能拿它做 `old_commit`。
- 它不挂在任何 ref 上，因此**不能**作为已提交基线推进（gc 后自然消失）。
- `add -A -- .` 用 `-- .` 限定在当前目录，避免未来有人把 CWD 设到子目录时快照漏掉别的路径。

### 失败语义

造不出快照**不算失败**：调用方退回"用 HEAD 记账"的旧行为并记 note。快照是**对齐精度**的改进，不是编译成立的前提；把"git 太旧 / 对象只读"升级成编译失败是本末倒置。

`snapshotExists` 只是给测试与排障用的探针（`git cat-file -t` 等于 `commit`），**不参与裁决**；`shortSha` 把 40 位 sha 截成 12 位用于日志与 note。

`native-run.js` 里对应两个不同的变量，不能混用：

- `baseCommit` —— **增量起点**（cw 基线，来自 `_meta.yaml`）；
- `consumedCommit` —— **本轮产物对应的内容状态**（有快照用快照 sha，否则用 HEAD）。

---

## 一轮编译中的状态生命周期

```mermaid
sequenceDiagram
  participant NR as native-run.js
  participant MF as manifest.js
  participant CS as change-set.js
  participant NS as native-state.js
  participant WS as workspace-snapshot.js
  participant EN as 原生引擎
  participant AP as apply-plan.js

  NR->>MF: doctor(probe, repoRoot, engineRoot)
  MF-->>NR: status / diffs / advice
  alt status 为 probe-failed 或 drift（非仅 upstream）或 unhealthy
    NR-->>NR: 硬失败 engine-deps / engine-missing
  end
  NR->>CS: collect(repoRoot, baseCommit)
  CS-->>NR: 四路变化 + headCommit
  NR->>NS: readState / mergeUnconsumed
  NS-->>NR: unconsumed / effectiveChanges
  NR->>NS: isUpdateEligible
  NS-->>NR: eligible + reason
  NR->>NS: hydrateDocsDir（仅增量）
  NS-->>NR: hydrated / retained / skipped
  NR->>WS: createWorkspaceSnapshot（工作区脏时）
  WS-->>NR: sha / parent / files
  NR->>EN: runEngine(action = update 或 generate)
  EN-->>NR: result + artifacts.docsDir
  NR->>NS: archiveDocsTree（原始树留档，仓库外）
  NR->>NS: captureDocsDir
  NS-->>NR: files / captured / missing
  NR->>NS: buildStatePayload + stateFileItem
  NS-->>NR: state.json 写集项
  NR->>MF: buildLockBody（absent 或仅 upstream 漂移时）
  MF-->>NR: engine-lock.json 写集项
  NR->>AP: applyNativeOutput(extraFiles, deleteFiles, ...)
  AP-->>NR: written / baseline / commit
```

这条链上三个模块各自只回答一个问题，而**所有落盘动作都集中在 `applyNativeOutput` 一处**：状态文件与文章走同一个 pre-image、同一次回滚、同一个自动提交。因此"图 / 模块树 / metadata / update_record 与文章同事务"不是约定，是结构。落地器的写集、回滚与提交语义见 [engine_planning_apply.md](../../documentation_analysis_and_planning/engine_planning/engine_planning_apply.md)。

### 无变化轮的特殊处置

`native-run.js` 在引擎报 `no_change` 且变化集为空且 `unconsumed` 为空时判为 `idleRound`，此时**不重写受管状态**：引擎在 `no_change` 时仍会把 `metadata` / `graph` / `update_record` 里的 `commit_id` 刷成本轮 HEAD，若照采就是"每次无变化都产生一次纯记账提交"。判据取三者同时成立——只要还有一项未消化的账（哪怕是未提交的源码改动），本轮就必须照常采集，因为那份状态是下一轮唯一能把它算进变化集的凭据。

`idleRound` 同时会跳过 TechDocs 站点读回与引擎锁写入。

---

## 关键不变量汇总

| # | 不变量 | 违反后的症状 |
| --- | --- | --- |
| 1 | `upstreamCommit` 只来自显式常量，不从引擎自报"学到" | 换了上游源码而指纹不变，产物差异被误诊成"模型不听话" |
| 2 | `pipCheckOk` 参与状态判定但不参与指纹 | 修一次依赖就像换了一次引擎；或依赖不闭合被静默放过 |
| 3 | 锁正文进写集，不在 apply 之后单独写盘 | 无变化的一轮凭空产生一个 commit |
| 4 | 锁不在 doctor 阶段写 | `.codewiki/` 早于 `cw init` 存在，首次编译整批回滚 |
| 5 | 状态目录首段以 `_` 开头 | `cw index` 把状态副本收成第二份文章，同一页两条链接 |
| 6 | 水合是复制而非移动 | 本轮失败即毁掉下一轮的输入 |
| 7 | 只有完整成功才采集状态并推进基线 | 未消化的变化被当成已消化（丢变化） |
| 8 | 状态不完整 → 显式 full + `fallbackReason` | 假装 clean，下一轮白退全量且无人知道 |
| 9 | 依赖图文件名按 Unicode 字母数字 sanitize | 中文仓库名每轮都判"缺图"，永久全量 |
| 10 | `unconsumed` 的旧账按"git 看得见"清退 | 工作区干净的仓库每轮仍判"有变化"，永久白跑 |
| 11 | `state.json` 的 `updatedAt` 不参与指纹 | 无变化轮产生纯记账提交 |
| 12 | 快照不写 ref、失败不致命 | 污染用户分支；或把 git 版本问题升级成编译失败 |
| 13 | 原始树留档在仓库外 | 原始文章被索引收成第二份副本 |

---

## 失败语义与诊断线索

| 现象 | 首先看哪里 |
| --- | --- |
| `engine-deps` + `version` / `pythonVersion` 差异 | `.codewiki/engine-lock.json` 与 `doctor` 的 `diffs`；接受变化则删锁重跑 |
| `engine-deps` + pip check 未通过 | `doc.current.pipCheckOutput`；修复走 `tools/fsoft-engine/setup-env.sh` |
| `engine-missing` + `probe-failed` | `nativeEnginePython` 配置与 FSoft 源码根（见 [build_and_config.md](../build_and_config.md)） |
| 每轮都在全量 | `state.json` 的 `fallbackReason`；`inc.stateMissing`；`isUpdateEligible` 的 `missing` |
| 工作区干净却每轮"有变化" | `state.json` 的 `unconsumed`（旧账未被清退） |
| 缺页反复修复仍补不上 | `state.json` 的 `missingRepair`（同一棵树上的同一批缺口只试一次全量） |
| 产物与源码对不上 | `inc.workspaceSnapshot` 与 `inc.consumedCommit` |

面板侧的进度与日志呈现见 [client_ui.md](../../user_interface_and_job_orchestration/client_ui.md)；任务编排与取消链路见 [plugin_entry.md](../../user_interface_and_job_orchestration/plugin_entry.md)。

---

## 依赖关系

```mermaid
flowchart LR
  subgraph THIS["engine_runtime_state"]
    MF["manifest.js"]
    NS["native-state.js"]
    WS["workspace-snapshot.js"]
  end
  GP["lib/git-paths.js<br/>toPosix / decodeGitPath"]
  MF --> GP
  NS --> GP
  WS --> GP
  NODE["node:fs / node:path /<br/>node:crypto / node:child_process"]
  MF --> NODE
  NS --> NODE
  WS --> NODE
  UP["lib/change-set.js<br/>collect（四路变化）"]
  UP -.->|"unconsumed 合并输入"| NS
```

三个文件都只依赖 Node 内置模块与 `lib/git-paths.js` 的 `toPosix`（路径归一化的**唯一实现**，见 [change_tracking.md](../../documentation_analysis_and_planning/change_tracking.md)），没有循环依赖，也没有对 `lib/engine/client.js` 的反向依赖——这正是它们可以独立单测的原因。

---

## 相关页面

- [engine_runtime.md](../engine_runtime.md) —— 引擎运行时总览
- [engine_runtime_execution.md](engine_runtime_execution.md) —— 进程启动、协议解析、超时/静默/取消
- [engine_llm_bridges.md](../engine_llm_bridges.md) —— 模型通道与占位 key
- [engine_python_runtime.md](../engine_python_runtime.md) —— 引擎侧 Python 运行时（心跳、阶段映射、并行适配）
- [build_and_config.md](../build_and_config.md) —— `package.json` / `cordis.patch.yml` / `setup-env.sh`
- [engine_planning_apply.md](../../documentation_analysis_and_planning/engine_planning/engine_planning_apply.md) —— 落地器的写集、pre-image、回滚与提交
- [change_tracking.md](../../documentation_analysis_and_planning/change_tracking.md) —— 四路变化采集与 git 路径解码
