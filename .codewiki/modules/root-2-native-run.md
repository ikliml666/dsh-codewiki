---
title: root_2_native_run：原生引擎一次完整编译的裁决编排
type: module
source_files:
  - lib/engine/native-run.js
tags: []
generated_by: fsoft-native
fsoft_page: root_2/root_2_native_run.md
---
# root_2_native_run：原生引擎一次完整编译的裁决编排

`root_2_native_run` 对应 `lib/engine/native-run.js`。它不负责写文章、不负责建索引、也不直接启动 Python 解释器；它把一次原生编译的**裁决链**固定成一条直线，并保证每一步的结论都不能被下一步洗白。

一句话概括它的职责：把环境校验、增量决议、模型桥、引擎执行、质量门、校对、落地器串成一条可审计的流水线，最终用「最弱一环」合成严格终态。

> 相关模块的细节请见：[root_2 总览](root-2.md)、[root_2_contract](root-2-contract.md)、[root_2_llm_bridge](root-2-llm-bridge.md)、[root_2_manifest](root-2-manifest.md)、[root_2_mapping](root-2-mapping.md)。

---

## 1. 模块定位与核心不变量

### 1.1 为什么单独成层

上层 `index.js` 的 JobService 已经很大；如果把 `doctor`、锁校验、模型桥、`runEngine`、质量门、`apply` 全部塞进 tick，终态由谁裁决会再次含糊。历史缺陷正是「引擎说 `done` 就 `done`，产物没入库也报完成」。本模块把裁决链固定为：

`env(doctor + engine-lock) → 增量决议 → 水合 docs → 引擎(full|update) → 校对 → validate(质量门) → index/baseline/commit(落地器)`

### 1.2 硬不变量

| 编号 | 不变量 | 含义 |
| --- | --- | --- |
| 1 | 锁不一致或依赖不闭合直接 `failed`，不跑引擎 | 环境不可信时跑出来的产物不可信，也会让用户看到一堆无意义失败 |
| 2 | 引擎 `done` 不能替代质量门 | 门说 `partial`，终态就是 `partial` |
| 3 | 落地器说 `partial`/`failed`，终态不许是 `done` | 产物没入库就是没交付 |
| 4 | `failed`/`cancelled`/`partial` 一律不推进基线 | 未完整消化的变化留到下一轮 |
| 5 | 取消是终态，但取消不得覆盖已发生的事实 | 落地事务已完成且 `applied === true` 时按真实结果收尾，只把「取消来晚了」写进 `notes` |
| 6 | 合成终态只取最弱值 | `cancelled < failed < partial < done` |
| 7 | 所有出口都经 `settle()` | `engineResult()` 的硬约束在这里生效：`done` 不带 `blockers`，`partial` 必须有 `blockers`，`failed` 必须有 `error` |
| 8 | 只有完整消化的轮次才改写受管状态 | `persistState` 为真需同时满足引擎 `done`、质量门 `canAdvanceBaseline`、非漂移、非 idle；其余轮次让 `_native-state` 与已提交基线保持逐字节一致，只交付已写文章 |

### 1.3 导出的标识符

| 标识符 | 作用 |
| --- | --- |
| `runNativeJob` | 主入口，异步执行一次完整原生编译并返回严格终态 |
| `DEFAULT_ENGINE_ENTRY` | 默认引擎入口，指向同目录 `python/entry.py` |
| `DEFAULT_UPDATE_OPTIONS` | 增量默认参数，当前为 `Object.freeze({ rung: '3' })`，显式锁定组件级增量语义 |
| `DEFAULT_ENGINE_TIMEOUT_MS` | 默认引擎超时 `180 * 60 * 1000`，即 3 小时 |
| `noop` | 内部空函数，仅作为 `onProgress` / `onLog` 的默认回调，避免可选回调判空；不是业务路径 |

`DEFAULT_ENGINE_TIMEOUT_MS` 不是预期耗时，而是上限：真机曾出现 articles 66 分钟、crosscut 10 分钟、review 68.9 分钟、queued 29.2 分钟，合计约 174 分钟，所以旧 45 分钟预算会让中等仓库在文章刚开头就被砍掉。

---

## 2. 架构与依赖

### 2.1 组件架构

```mermaid
flowchart LR
  A["index.js / JobService"] --> B["runNativeJob"]
  B --> C["contract.js<br/>settle 出口与进度契约"]
  B --> D["manifest.js<br/>doctor 与 engine-lock"]
  B --> E["llm-bridge.js<br/>模型通道与统计"]
  B --> F["client.js runEngine<br/>Python 进程与协议"]
  B --> G["change-set.js<br/>四路变化集"]
  B --> H["native-state.js<br/>受管状态与增量凭据"]
  B --> I["quality-gate.js<br/>产物裁决与基线许可"]
  B --> J["apply-plan.js<br/>写集 索引 基线 提交"]
  B --> K["workspace-snapshot.js<br/>techdocs.js<br/>proofread.js"]
  B --> L["mapping.js<br/>output.js"]
```

依赖文档索引：

| 依赖 | 本模块使用的能力 | 详见 |
| --- | --- | --- |
| `contract.js` | `engineResult` / `engineError` / `engineProgress`，终态与进度帧合法性 | [root_2_contract](root-2-contract.md) |
| `manifest.js` | `doctor`、`buildLockBody`、`ENGINE_LOCK_REL` | [root_2_manifest](root-2-manifest.md) |
| `llm-bridge.js` | `startLlmBridge`，占位 key、按阶段思考档位、空产出熔断统计 | [root_2_llm_bridge](root-2-llm-bridge.md) |
| `mapping.js` | `findMissingModuleDocs`、`staleDocPages`，增量完整性检查 | [root_2_mapping](root-2-mapping.md) |
| `client.js` | `runEngine`，`doctor` / `generate` / `update` 动作、取消与超时兜底 | [root.md](root.md) |
| `change-set.js` / `apply-plan.js` | 四路变化集、落地事务、孤儿页判定 | [root.md](root.md) |
| `native-state.js` / `output.js` / `proofread.js` | 状态水合与采集、`overview` 陈链、语义校对 | [root_3.md](root-3.md) |
| `quality-gate.js` / `workspace-snapshot.js` / `techdocs.js` | 质量门、工作区快照、TechDocs 读回 | [root_5.md](root-5.md) |
| `python/entry.py` 及同目录探针 | 真实引擎进程入口 | [root_4.md](root-4.md) |
| 插件清单与配置注入 | Node/dsh 版本、原生引擎开关、模型与并发设置 | [root_6.md](root-6.md)、[cordis.patch.yml.md](cordis-patch-yml.md) |

`package.json` 声明插件版本 `0.21.0`、`"type": "module"`、Node `>=24.9.0`、dsh `>=0.2.0-rc.0`。原生通道需要本机 Python 3.10+ venv 与闭合依赖，环境脚本见 `tools/fsoft-engine/setup-env.sh`（[root_6.md](root-6.md)）。`cordis.patch.yml` 中 `nativeEngine`、`nativeEnginePython`、`nativeEngineEntry`、`nativeEngineTimeoutMs`、`moduleConcurrency`、`batchProvider`、`batchModel`、`articleLanguage`、`techdocs` 等配置最终汇入 `runNativeJob` 的 `cfg` 与显式参数。

### 2.2 数据形态

```mermaid
flowchart LR
  A["工作区源码与 git 历史"] --> B["collectChangeSet"]
  B --> C["mergeUnconsumed"]
  C --> D["增量决议"]
  D --> E["docsDir 独立产物目录"]
  E --> F["rawTreeRoot 原始树留档"]
  E --> G["gateNativeOutput"]
  G --> H["applyNativeOutput"]
  H --> I[".codewiki 页面 索引 _meta.yaml"]
  H --> J["自动提交"]
```

关键目录语义：

- `docsDir`：引擎产物目录，增量时必须独立，不能水合进仓库里的 `.codewiki/`。
- `rawTreeRoot`：仓库外原始树留档根，保存被加工前的整棵 docs 树；失败只记 `notes`，不影响终态。
- `techdocsDir`：仓库外站点输出目录，读回后写入 `.codewiki/_techdocs/`。
- `stateDir`：受管状态目录，图、模块树、metadata、`update_record`、`state.json` 与文章同事务写、同批回滚、同批提交。

---

## 3. 公共接口

### 3.1 `runNativeJob(options)`

| 参数 | 类型 / 默认值 | 说明 |
| --- | --- | --- |
| `repoRoot` | `string`，必填 | 仓库根绝对路径；缺失抛错 |
| `scope` | `'full' \| 'stale' \| 'auto'`，默认 `'full'` | 请求语义；是否真正增量由证据决定，不由字面量决定 |
| `kind` | `string`，默认 `null` | 任务 kind，`'full'` 会强制全量 |
| `requestId` | `string`，默认时间戳 | 协议 requestId，缺省生成 `native-<base36>` |
| `signal` | `AbortSignal`，默认 `null` | 取消信号，最终由引擎侧终止受管进程树 |
| `timeoutMs` | `number`，默认 3 小时 | 引擎单次超时；探测上限 120 秒，模型桥上限 10 分钟 |
| `requireCommittedInput` | `boolean`，默认 `true` | 传给质量门的已提交输入要求 |
| `docsDir` | `string`，默认 `null` | 引擎产物目录；增量必需 |
| `language` | `string`，默认 `''` | 文章语言，非空时进入引擎 payload |
| `rawTreeRoot` | `string`，默认 `null` | 原始树留档根 |
| `techdocsDir` | `string`，默认 `null` | TechDocs 站点输出目录 |
| `moduleConcurrency` | `number`，默认 `1` | 同层模块并行度，`1` 为严格串行，进入 payload 与增量 `extra` |
| `requestLimit` | `number`，默认 `0` | 单模块写作 LLM 请求上限，仅 `>0` 时下发 |
| `emptyStreakLimit` | `number`，默认 `3` | 连续空产出熔断阈值，桥与引擎取同一个值 |
| `historyCompactionKeep` | `number`，默认 `3` | 历史压缩保留最近整篇文件读次数，`-1` 关闭 |
| `resume` | `boolean`，默认 `false` | 恢复模式；水合恒 `overwrite: true`，它只透传给引擎增量 `extra.resume` 并影响「水合为空但已有 `module_tree.json`」的放行判断 |
| `deps` | `object`，默认 `{}` | 依赖注入，见下表 |
| `onProgress` | `function`，默认 `noop` | 接收契约进度帧 |
| `onLog` | `function`，默认 `noop` | 接收日志帧，`phase` 区分 `doctor` / `bridge` / `engine` |

`deps` 常用注入点：

| 键 | 缺省真实实现 | 用途 |
| --- | --- | --- |
| `doctor` | `realDoctor` | 环境探测与锁定比对 |
| `probe` | 内部闭包 | 用 `runEngine` 的 `doctor` 动作取引擎指纹 |
| `runEngine` / `engineFor` | `realRunEngine` / `null` | 启动引擎或按请求构造引擎描述 |
| `bridge` | `realBridge` | 建立模型桥 |
| `gate` | `realGate` | 质量门 |
| `apply` / `applyDeps` | `realApply` / `{}` | 落地器及其内部依赖 |
| `collectChangeSet` | `realCollectChangeSet` | 四路变化集 |
| `snapshot` | `realSnapshot`，`false` 可关闭 | 工作区快照 |
| `chat` / `proofreadPages` | `null` / `realProofreadPages` | 语义校对 |
| `captureSite` | `realCaptureSite` | TechDocs 站点读回 |
| `findOrphanPages` 等 | `apply-plan.js` 真实函数 | 孤儿页与残留页判定 |
| `config` | `{}` | `engine`、`engineRoot`、`upstreamCommit`、`batchProvider`、`batchModel` 等 |
| `updateOptions` | `{}` | 覆盖 `DEFAULT_UPDATE_OPTIONS` 的引擎增量参数 |
| `stateDir` / `rawTreeRoot` | 模块默认 | 状态目录与留档根 |

全部依赖可注入，因此测试可以用假的 `runEngine` 搭配真实 gate/apply，既覆盖接线又覆盖裁决。

### 3.2 返回值

返回值以 `EngineResult` 为基础并追加现场证据，主要由 `settle()` 统一构造：

| 字段组 | 字段 | 说明 |
| --- | --- | --- |
| 契约核心 | `outcome` / `stage` / `blockers` / `error` | 经 `engineResult()` 归一化，非法组合直接抛错 |
| 计数 | `writtenCount` / `failedCount` / `keptCount` / `removedCount` / `unmappedCount` | `writtenCount` 只数落地器实际写入的正式文章 `.md`（按 `isArticleProductPath` 过滤，不含 `_native-state` 底稿/图/json/入口）；后三项取引擎自报 |
| 增量 | `updateOutcome` / `incremental` | 增量结局与决议现场，失败分支也带 |
| 现场 | `engine` / `usage` / `engineLock` / `gate` / `apply` | 版本、依赖、token、锁状态、门与落地器结论 |
| 基线 | `baselineEligible` / `baselineAdvanced` / `canAdvanceBaseline` | 许可来自本轮裁决（`advanceBaselineOk`），事实来自落地器；兼容字段取落地事实 |
| 产物 | `artifacts` | `docsDir`、`rawTreeDir`、`updateRecord`、`rawTree`、`rawTreeFiles`、`techdocsDir`、`techdocsFiles` |
| 审计 | `notes` / `requestId` / `startedAt` / `finishedAt` | 排障用事实流水 |

---

## 4. 主流程

### 4.1 顺序视图

```mermaid
sequenceDiagram
  participant U as 调用方
  participant R as runNativeJob
  participant M as doctor 与锁
  participant I as 增量决议
  participant S as 工作区快照
  participant B as 模型桥
  participant E as 引擎进程
  participant G as 质量门与校对
  participant A as 落地器

  U->>R: runNativeJob(options)
  R->>R: 提交前取消检查
  R->>M: env doctor 与 engine-lock 校验
  M-->>R: status 与 diffs
  R->>I: 读基线 四路变化集 受管状态
  I-->>R: resolution 与 inc 现场
  R->>S: 未提交改动合成临时 commit
  R->>B: startLlmBridge
  R->>E: runEngine generate 或 update
  E-->>R: EngineResult 与进度帧
  R->>B: setStage 并在 finally 关闭
  R->>G: 原始树留档 校对 gate
  G-->>R: report 与 defects
  R->>A: applyNativeOutput 写集与删除集
  A-->>R: applied 与 baseline
  R-->>U: settle 严格终态
```

### 4.2 阶段 1：环境与锁

1. 进度帧 `env` 3%，文案「校验引擎环境与依赖锁定」。进度帧不包 `try/catch`：契约外阶段名是编程错误，必须当场抛。
2. 默认 `probe` 调用 `runEngine` 的 `doctor` 动作，requestId 为 `${rid}-doctor`，超时 `min(timeoutMs, 120000)`；探测失败文本只存进 `probeError`，不污染 manifest facts。
3. `doctor` 状态处置：

| 状态 | 行为 |
| --- | --- |
| `probe-failed` 或 `probeError` | `failed`，`engine-missing`，stage `env`，不跑引擎 |
| `drift` 且仅 `upstreamCommit` 漂移 | 放行，记 note，本轮落地时重写锁 |
| `drift` 且含版本 / Python / 其他字段 | `failed`，`engine-deps`，提示删除 `.codewiki/engine-lock.json` 后重跑 |
| `unhealthy` | `failed`，`engine-deps`，pip check 不绕过、不自动装包 |
| `absent` | 放行，但锁不在此时写盘 |

首次不写锁的原因：`.codewiki/` 若早于 `cw init` 存在，落地器会把「有目录无 `_meta.yaml`」判成人工破坏的半截库并拒绝自动初始化。

4. 环境校验后再检查一次 `signal.aborted`；已取消则直接返回 `cancelled`。

### 4.3 阶段 1.5：增量决议

增量由证据决定，回答三个问题：

| 问题 | 证据 |
| --- | --- |
| 变化是什么 | committed / staged / unstaged / untracked 四路，加上一轮 `unconsumed` |
| 能不能增量 | 受管状态齐全、版本兼容、基线可达、独立 `docsDir` |
| 消费成立吗 | 引擎 `updateOutcome=incremental` 或 `no_change`，且 gate/apply 全部 `done`、受管状态已随同事务写入（`persistState`）、非受管状态漂移（`noChangeDrift`）才推进基线 |

```mermaid
flowchart TD
  A["wantsIncremental?"] -->|否| B["resolution=full"]
  A -->|是| C{"rung=0?"}
  C -->|是| B
  C -->|否| D{"changeSet.ok?"}
  D -->|否| E["full 并记 fallbackReason"]
  D -->|是| F{"baseCommit 存在?"}
  F -->|否| E
  F -->|是| G{"给了独立 docsDir?"}
  G -->|否| E
  G -->|是| H{"isUpdateEligible?"}
  H -->|否| E
  H -->|是| I["resolution=update"]
  I --> J["hydrateDocsDir"]
  J --> K{"水合到文件?"}
  K -->|否| E
  K -->|是| L{"清陈页后缺页或 overview 陈链?"}
  L -->|否| I
  L -->|是| B
```

决议细节：

- `rung=0` 是用户显式选择的旧档位，不是失败降级，因此不挂 `incremental-fallback` blocker。
- `changeSet` 不可信、基线不可达、无独立 `docsDir`、受管状态缺失或版本不符，都写 `fallbackReason` 并显式全量。
- 水合恒用 `overwrite: true`：受管状态（图/树/metadata/`.md` 底稿）必须全部来自仓库基线快照；`overwrite: false` 会保留临时 `docsDir` 里中断轮已污染的新图（`resume=true` 时必踩），而叶子断点文件 `dsh_leaf_checkpoint.json` 不在受管状态集合里，不会被覆盖或删除。若一个文件都没水合且 `resume` 下也没有 `module_tree.json`，退全量。
- 水合后清理不属于当前模块树的陈页，再用 `findMissingModuleDocs` 与 `overviewStaleLinks` 判缺页和陈链。
- 缺页 / 陈链修复有收敛凭据 `missingRepair`：同一基线、同一缺口、无新有效变化时不再重复全量，但终态仍如实报 `partial`。
- `module_tree.json` 在完整性检查中若为非法 JSON，直接 `failed`，stage `graph`，code `engine-output`。

结果写入 `inc`，包含 `resolution`、`baseCommit`、`headCommit`、`effectiveChanges`、`unconsumed`、`hydrated`、`fallbackReason` 等，所有分支都随结果返回。

### 4.4 阶段 1.9：工作区快照

FSoft 只从 `<old_commit>..<new_commit>` 取 diff，但引擎读的是工作区文件。若未提交改动不合成 commit，就会出现「文章反映工作区、账却指向 HEAD」，下一轮把改动当已消化。

- 当 staged / unstaged / untracked 合计大于 0 时调用 `createWorkspaceSnapshot`。
- 快照使用独立 `GIT_INDEX_FILE`，`commit-tree` 不挂任何 ref；成功得到 `sha` 后作为 `consumedCommit` 传给引擎的 `commitId`。
- 快照失败只记 note，退回 HEAD 记账；未提交路径仍由 `state.json` 的 `unconsumed` 携带。
- `baseCommit` 是增量起点，`consumedCommit` 是本轮产物对应的内容状态，两者不能混用。

### 4.5 阶段 2：模型桥与引擎

1. `startLlmBridge` 启动本地桥：占位 key 每次随机、只经进程环境传递、不进日志；桥按 `setStage` 选择 reasoning 档位。
2. 建立失败 → `failed`，stage `cluster`，code `engine-model`。
3. 动作选择：`resolution === 'update'` 用 `update`，否则用 `generate`。两者不能互换：空目录上 `update` 会退化成更慢的全量重建，旧状态上 `generate` 会让下一轮可比性变成假象。
4. payload 携带 `repoPath`、`docsDir`、`language`、`moduleConcurrency`、`requestLimit`、`emptyStreakLimit`、`historyCompactionKeep`、`updateOptions`、`commitId`、`techdocsDir`。
5. `onProgress` 直接透出引擎契约帧，并同步 `bridge.setStage`；不吞异常。
6. `finally` 中先取 `bridge.stats()`，再 `await bridge.close()`；先关桥会让还在读流的引擎拿到 502。
7. 引擎 `cancelled` 或 `failed` 直接短路；无产物目录则 `failed`，stage `validate`，code `engine-output`。

引擎进程与协议细节见 [root.md](root.md)，桥细节见 [root_2_llm_bridge](root-2-llm-bridge.md)。

### 4.6 阶段 2.9 与 2.6：原始树留档与语义校对

```mermaid
flowchart LR
  A["引擎产物 docsDir"] --> B["archiveDocsTree 到 rawTreeRoot"]
  A --> C["首次 gate"]
  C --> D{"dead-link 源页?"}
  D -->|有| E["proofreadPages"]
  E --> F{"正文被改写?"}
  F -->|是| G["再次 gate"]
  F -->|否| H["采用当前 report"]
  G --> H
  D -->|无| H
```

- 留档目录由调用方给，放在仓库外；留档失败只进 `notes`。`artifacts.rawTreeDir` 是引擎自报指针，`artifacts.rawTree` 是消费前整棵树的快照，两者语义不同。
- 校对只针对门报出的死链源页，不逐页复查。没有注入 `chat` 时 `proofreadPages` 不会改动正文。
- 校对异常不坏终态，门会如实上报死链；若正文被改写则重新跑一次门，最终采用第二次 `report`。
- 进度帧：`proofread` 88%，`validate` 92%。

### 4.7 阶段 3.x：写集组装

```mermaid
flowchart TD
  A["gate report"] --> N{"noChangeDrift?"}
  N -->|是| P["只写 state.json 的 forceFullReason 凭据"]
  N -->|否| B{"idleRound?"}
  B -->|是| C["沿用旧状态 不落锁 不导出站点 apply noChanges"]
  B -->|否| Q{"engineOutcome=done 且 canAdvanceBaseline?"}
  Q -->|否| R["保留基线受管状态 只交付已写文章 不推进基线"]
  Q -->|是| D["captureDocsDir 与 buildStatePayload"]
  D --> E{"stateCapture.missing?"}
  E -->|有| F["stateIncomplete=true 不裁剪 不推进基线"]
  E -->|无| G["stateFiles 进写集"]
  G --> H{"首次落锁或仅上游 commit 漂移?"}
  H -->|是| I["engine-lock.json 进写集"]
  H -->|否| J["跳过锁"]
  I --> K["TechDocs 站点读回 若开启"]
  J --> K
  K --> L["孤儿页 残留页 旧页 废弃目录页进 deleteFiles"]
  L --> M["applyNativeOutput 同事务写 索引 基线 提交"]
  P --> H
  R --> H
  F --> H
```

- `idleRound` 需同时满足：`resolution=update`、`updateOutcome=no_change`、有效变化为空、未消费账为空。该轮不重写受管状态、不落锁、不导出站点。
- `noChangeDrift`（防线 2，存量污染自愈）：非 idle 的 update 轮里引擎报 `no_change`，但 `findGraphComponentDrift` 比较受管旧图与本轮新图后，发现有效变化文件上的组件确有差异（增删 / `body_hash` / signature / 依赖边）——说明水合的旧图不是基线源码的图。此时只向 `state.json` 写一条 `forceFullReason` 凭据（随 apply 同 pre-image、同回滚、同提交），不碰 `_native-state/docs/`，下一轮 `isUpdateEligible` 读到它即强制全量；终态挂 `incremental-fallback` blocker。只改顶层 import / 注释 / 格式的 Python 文件组件 hash 不变，不算漂移。
- `persistState` 是本轮唯一允许改写与裁剪 `_native-state` 的条件：需同时满足引擎 `done`、质量门 `canAdvanceBaseline`、非漂移、非 idle。partial / 失败 / 未过门轮一律让 `_native-state` 与已提交基线逐字节一致，只交付已写文章（`apply` 写 `report.rendered`），下一轮仍从旧基线图做 diff。
- `state.json` 用指纹比对；实质未变时沿用旧文本，避免 `updatedAt` 制造纯记账提交。
- 受管状态缺失时保留上一轮状态、不裁剪、不推进基线，并成为 blocker 级缺陷。
- `engine-lock.json` 与文章共享 pre-image、回滚与提交；不在 apply 之后直接写盘。
- TechDocs 站点读回失败只记 note；只有真的读到文件时才裁剪旧 `_techdocs/`。
- 孤儿页判定覆盖四类：源文件全失效、模块树改名合并后的残留页、源码已被新树接手的旧页、已下线的 `concepts/`。本轮产物里的页都在 `keepPages` 中豁免。
- 产物里 `module_tree.json` 缺失属于整仓模式，跳过残留页判定；JSON 损坏在孤儿扫描段只记 note，不拖垮编译。

### 4.8 阶段 4 与 5：落地与终态裁决

`applyNativeOutput` 参数要点：

| 参数 | 取值 |
| --- | --- |
| `advanceBaseline` | 显式布尔 `advanceBaselineOk`：`persistState && !noChangeDrift && !stateIncomplete && engineOutcome === 'done' && report?.canAdvanceBaseline === true`；不再传 `null`，避免 apply-plan 回退到 `report.canAdvanceBaseline` |
| `entryMode` | 恒为 `'keep'`：入口 `CodeWiki.md` 由人工维护，交由 apply 侧保护或按需生成时不覆盖 |
| `noChanges` | `idleRound` |
| `extraFiles` | `stateFiles`，含受管状态、锁、TechDocs 文件 |
| `deleteFiles` | 孤儿页与残留页 |
| `pruneRoots` | 仅当 `persistState` 为真时含 `stateDir/docs`，读到站点时再加 `TECHDOCS_DIR` |

```mermaid
flowchart TD
  A["engineOutcome"] --> W["weakest"]
  B["gateOutcome"] --> W
  C["applyOutcome"] --> W
  W --> D["finalOutcome"]
  D --> E{"cancel 且未 applied?"}
  E -->|是| F["cancelled stage index"]
  E -->|否| G{"stateIncomplete?"}
  G -->|是| H["gateOutcome 降为 partial"]
  G -->|否| I["保留 gateOutcome"]
  H --> J["汇总 blockers"]
  I --> J
  J --> K{"finalOutcome=done 且有 blockers?"}
  K -->|是| L["降为 partial"]
  K -->|否| M{"partial 但无 blockers?"}
  M -->|是| N["补 quality-gate blocker"]
  M -->|否| O["settle 统一出口"]
  L --> O
  N --> O
```

补充规则：

- `blockers` 来源包括引擎自报、门转换 `toContractBlockers(report)`、落地器 `applyBlockersOf`、受管状态不完整、受管状态漂移（`noChangeDrift`）、增量降级。
- `incremental-fallback` blocker 只在终态非 `done` 时添加；若全量产物完整，说明变化确实被覆盖，不强行降 `partial`。`noChangeDrift` 的 `incremental-fallback` blocker 则无条件加入。
- 模型桥空产出与熔断结果只进 `notes`，是独立可观测证据，不参与裁决。
- `writtenCount` 只数 `applyRes.written` 中经 `isArticleProductPath` 判定的正式文章 `.md`（不含 `_native-state` 底稿/图/json/入口），不用引擎自报数洗白回滚结果。
- 最终 `stage`：`applyRes.baseline.advanced === true` 时为 `commit`，否则为 `index`。

---

## 5. 取消、失败与终态语义

| 场景 | 行为 |
| --- | --- |
| 提交前取消 | `cancelled`，stage 空，blocker `cancelled` |
| 环境校验后取消 | `cancelled`，stage 空 |
| 引擎报告取消 | `cancelled`，保留引擎 stage 与已写数 |
| 质量门后、落地前取消 | `cancelled`，stage `validate`，带 gate 摘要 |
| 落地期间取消且未 applied | `cancelled`，stage `index`，带 gate/apply 摘要 |
| 落地期间取消但已 applied | 按真实 gate/apply 结果收尾，只把取消来晚写进 `notes` |
| 环境不一致 | `failed`，stage `env`，code `engine-missing` 或 `engine-deps`，不跑引擎 |
| 引擎崩溃 | `failed`，stage 取引擎结果 |
| 门异常 | `failed`，stage `validate`，code `engine-output` |
| 落地器异常 | `failed`，stage `index`，code `engine-output` |
| 部分成功 | `partial`，必须有 blockers，基线不推进 |

进度阶段来自契约：本模块主动发出 `env`、`graph`、`proofread`、`validate`、`index`、`baseline`、`commit`，引擎阶段帧原样透传。`engineProgress` 会校验阶段名；历史上 `proofread` 曾因不在契约中而被静默丢弃，因此这里明确不吞异常。

---

## 6. 增量语义与基线推进

### 6.1 未消费账

`mergeUnconsumed` 的规则被本模块直接采用：

- staged / unstaged / untracked 路径进入 `unconsumed`。
- 上一轮携带项只有在本轮 `committed` 中出现才算消费成立。
- git 已看不见且从未提交的旧账会被丢弃，避免永久白跑。
- `effectiveChanges = sourceChanges ∪ unconsumed`，去重排序后用于决议与结果审计。

### 6.2 基线许可与事实分离

| 字段 | 来源 | 含义 |
| --- | --- | --- |
| `baselineEligible` | `advanceBaselineOk`（`persistState && !noChangeDrift && !stateIncomplete && engineOutcome === 'done' && report?.canAdvanceBaseline === true`） | 本轮裁决的推进许可：完整消化且受管状态已随同事务写入 |
| `baselineAdvanced` | `applyRes.baseline.advanced` | 落地器事实「cw meta update 真的成功」 |
| `canAdvanceBaseline` | 同 `baselineAdvanced` | 老调用方兼容字段 |

这三者不互相冒充。过去用产物数量猜基线许可，或用 gate 的许可字段填兼容字段，都会造成「门说可推、落地没推、账上却显示已推」的错位。

### 6.3 不推进基线的条件

以下任一成立即不推进：`persistState` 为假（引擎非 `done`、门 `canAdvanceBaseline` 不为真、`stateIncomplete`、`noChangeDrift`、`idleRound`）、落地器 `partial`/`failed`、`delete-only`/`normalize` 轮次。未完整消化的变化保留在 `unconsumed` 中，下一轮仍从旧基线算起；`noChangeDrift` 时另在 `state.json` 写入 `forceFullReason`，下一轮 `isUpdateEligible` 据此强制全量重建，全量成功推进基线时该字段自动清零。

---

## 7. 配置、构建与可观测性

| 配置项 | 本模块对应行为 |
| --- | --- |
| `nativeEngineEntry` | 默认 `DEFAULT_ENGINE_ENTRY`，即同目录 `python/entry.py` |
| `nativeEngineTimeoutMs` | 默认 `DEFAULT_ENGINE_TIMEOUT_MS`；探测与桥分别取更短上限 |
| `nativeEnginePython` / `nativeEngine` | 进入 `cfg.engine`，由 doctor 探测，环境不闭合直接失败 |
| `moduleConcurrency` | 默认 `1`；透传 payload 与增量 `extra.moduleConcurrency` |
| `maxConcurrency` | 由上层按插件设置换算后下发模块并发 |
| `batchProvider` / `batchModel` / `batchReasoningEffort` | 传给模型桥 |
| `effortByStage` | 桥按进度阶段选择思考档位 |
| `articleLanguage` | 作为 `language` 进入引擎 payload |
| `techdocs` | 决定 `techdocsDir` 是否启用 |

配置来源见 `cordis.patch.yml`（[cordis.patch.yml.md](cordis-patch-yml.md)），插件清单见 `package.json`（[root_6.md](root-6.md)）。

排障时重点看 `notes`、`incremental`、`gate`、`apply`：

| note 模式 | 含义 |
| --- | --- |
| `增量不可用，改走全量：...` | `fallbackReason` 落地，可查证据不足原因 |
| `丢弃 N 条已不存在且从未提交的旧账` | 清理死 unconsumed 条目 |
| `受管状态不完整：保留上一轮状态，不裁剪，不推进基线（缺失 ...）` | 下一轮无法增量，终态不得 `done` |
| `引擎报 no_change 但依赖图内 N 个源文件有未消化变化...` | 受管状态漂移：只留 `forceFullReason` 凭据，不写受管状态，下一轮强制全量重建 |
| `本轮未完整消化（引擎 ...／质量门 ...）...` | 保留基线受管状态，只交付已写文章，基线不推进 |
| `无变化轮：沿用上一轮受管状态（...）` | idle 轮不重写图/树/metadata/update_record/state.json |
| `工作区未提交改动已合成临时 commit ...` | 快照成功，commitId 指向它 |
| `模型通道空产出 N/M 次` | 上游 200 但无正文无工具调用 |
| `模型通道已熔断` | 桥拒绝后续请求，需检查模型或额度 |
| `首次运行的引擎锁已随产物入库` | `engine-lock.json` 进入同一提交 |
| `引擎锁未写入` | 本轮未落地，下次成功编译再落锁 |

---

## 8. 与其他模块边界

- 本模块**不**解释 Python 协议、不管理进程树：见 [root.md](root.md)。
- 本模块**不**定义 blocker kind 与终态词表：见 [root_2_contract](root-2-contract.md)。
- 本模块**不**实现模型桥：见 [root_2_llm_bridge](root-2-llm-bridge.md)。
- 本模块**不**实现 doctor 与锁正文：见 [root_2_manifest](root-2-manifest.md)。
- 本模块**不**实现缺页 / 陈页算法：见 [root_2_mapping](root-2-mapping.md)。
- 本模块**不**实现文章契约校验与落地事务：见 [root_5.md](root-5.md) 与 [root.md](root.md)。
- 本模块是这些能力的**编排者与唯一终态裁决者**。
