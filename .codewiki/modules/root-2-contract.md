---
title: FSoft 原生引擎跨进程契约（root_2_contract）
type: module
source_files:
  - lib/engine/contract.js
tags: []
generated_by: fsoft-native
fsoft_page: root_2/root_2_contract.md
---
# FSoft 原生引擎跨进程契约（root_2_contract）

`root_2_contract` 是 Node 宿主与 FSoft Python 原生引擎之间的数据契约层，核心实现集中在 `lib/engine/contract.js`。迁移后，Node 不再自行计算依赖图、聚类与增量结果，而是消费 Python 引擎一次返回的结果；如果这条边界含糊，JobService 终态判定、面板、cw 基线、自动提交与降级提醒都会各自猜测“引擎到底成功了没有”。本模块把这件事固定为**版本化、可校验、纯数据**的协议。

本模块不启动进程、不读写文件、不调用模型；它只定义枚举、构造器、归一化规则与校验器。进程启动与结果读取见 [root_2_native_run.md](root-2-native-run.md)，模型桥接见 [root_2_llm_bridge.md](root-2-llm-bridge.md)，落地与基线消费见 [root.md](root.md)。

## 1. 模块定位与职责

| 关注点 | 说明 |
|---|---|
| 模块文件 | `lib/engine/contract.js` |
| 核心组件 | `normalizeBlocker`、`validateEngineResult` |
| 同文件公开 API | `ENGINE_CONTRACT_VERSION`、`ENGINE_STAGES`、`TERMINAL_OUTCOMES`、`UPDATE_OUTCOMES`、`BLOCKER_KINDS`、`ENGINE_ERROR_CODES`、`engineResult`、`engineProgress`、`engineError` |
| 契约版本 | `3`；阶段枚举、终态枚举、阻塞原因与错误码均属于契约的一部分 |
| 设计目标 | 让“成功 / 部分成功 / 失败 / 取消”与“增量是否真正发生”成为可机读事实，避免下游各自解释引擎输出 |
| 边界 | 纯函数：不碰文件、不碰进程、不碰模型 |

`package.json` 将 `lib` 目录纳入发布文件，并声明本项目为 ESM 包；因此 `lib/engine/contract.js` 会随包分发给宿主插件使用（见 `package.json`）。

## 2. 核心数据模型

| 概念 | 构造器 | 关键字段 | 语义 |
|---|---|---|---|
| `EngineResult` | `engineResult(input)` | `contractVersion`、`outcome`、`stage`、`blockers`、`error`、`writtenCount`、`failedCount`、`checks`、`updateOutcome`、`usage`、`engine`、`artifacts`、时间戳 | 一次 `generate` 或 `update` 的完整结果 |
| `EngineProgress` | `engineProgress(input)` | `contractVersion`、`stage`、`percent`、`message`、计数、`usage`、`at` | 推进中的阶段快照，由进度帧与面板共用 |
| `EngineError` | `engineError(input)` | `code`、`message`、`stage`、`retryable`、`rawCode` | 可机读失败事实；`code` 决定重试语义，`message` 只给人看 |
| Blocker | `normalizeBlocker(b)` | `kind`、`detail`、可选 `target`、`source` | 阻塞原因；`kind` 必须来自 `BLOCKER_KINDS`，未知值降级为 `engine-error` |
| `updateOutcome` | 由 `engineResult` 校验 | `incremental`、`no_change`、`full_fallback`、`detector_failure` | 引擎自报的增量结局；不是终态，但决定基线是否可信 |

### 2.1 终态硬不变量

构造器和校验器共同保证以下不变量：

- `done` 表示完整成功，**不允许**携带 `blockers`。
- `partial` 表示部分完成，**必须**携带至少一条 `blockers`。
- `failed` 表示失败，**必须**携带 `error`。
- `cancelled` 表示用户取消，可携带 `blockers` 说明已写成的部分。
- `updateOutcome` 只接受登记值；`full_fallback` 与 `detector_failure` 意味着引擎没有真正做增量，基线不得被当作已消化推进。

### 2.2 枚举表

`ENGINE_STAGES` 的顺序即推进顺序：

| 阶段 | 含义 |
|---|---|
| `env` | 解释器、venv、依赖锁定校验，对应 doctor |
| `graph` | 依赖图构建，无 LLM |
| `cluster` | 模块聚类，使用 LLM |
| `articles` | 模块文章写作，使用 LLM agentic 工具循环 |
| `proofread` | 语义校对，只处理质量门报出的死链源页，改完重判质量门 |
| `validate` | 文章质量门，检查 frontmatter、锚点、死链、`source_files` |
| `index` | cw index |
| `baseline` | cw meta update，只有完整成功才推进 |
| `commit` | 自动提交 `.codewiki/` 与 `CodeWiki.md` |

`proofread` 在契约版本 `3` 中补登记；进度帧的 `stage` 不在表中会在构造时抛错，若调用方吞掉异常，面板这一步将永远不亮。

`TERMINAL_OUTCOMES`：

| 值 | 含义 |
|---|---|
| `done` | 完整成功 |
| `partial` | 部分完成，带阻塞原因 |
| `failed` | 失败，带错误事实 |
| `cancelled` | 用户取消 |

`UPDATE_OUTCOMES`：

| 值 | 含义 | 对基线的影响 |
|---|---|---|
| `incremental` | 真的做了组件级更新 | 可作为基线推进的证据之一 |
| `no_change` | 图 diff 为空，源码未变 | 不重写页面；由落地器决定是否空转 |
| `full_fallback` | 本想增量，但阈值或可比性触发回退，引擎已整份重建 | 不能按增量成功推进基线 |
| `detector_failure` | 连旧状态都读不到，回退全量 | 不能按增量成功推进基线 |

`BLOCKER_KINDS`：

| 类别 | 含义 |
|---|---|
| `article-failed` | 计划内必需文章没写成或校验不过 |
| `article-missing` | 计划内必需文章缺失 |
| `unmapped-change` | 有变更没能归属到任何文章 |
| `unmapped-page` | 引擎产出了无法映射进 wiki 的页 |
| `quality-gate` | 质量闸门拦下 |
| `index-failed` | cw index 失败 |
| `baseline-failed` | cw meta update 失败 |
| `commit-failed` | 自动提交失败，产物未入库 |
| `engine-error` | 引擎自身错误，例如进程崩溃或协议破坏 |
| `cancelled` | 用户取消 |
| `incremental-fallback` | 增量不可用而降级；产物照写，基线不推进 |
| `engine-timeout` | 单阶段超时；超时但已写出文章时整轮判为 `partial` |
| `model-channel-tripped` | 模型通道连续空产出触发熔断，需查模型可用性或额度 |

`ENGINE_ERROR_CODES`：

| 错误码 | 含义 | 是否可重试 |
|---|---|---|
| `engine-missing` | 解释器、入口或 venv 不存在 | 否 |
| `engine-deps` | 依赖锁定不一致 | 否 |
| `engine-timeout` | 单阶段超时 | 是 |
| `engine-cancelled` | 取消，不是失败 | 否 |
| `engine-crashed` | 非零退出或进程树异常 | 否 |
| `engine-protocol` | stdout 协议破坏，例如非法 JSON 或缺字段 | 否 |
| `engine-model` | 模型通道失败，例如上游报错、限流、鉴权失败 | 是 |
| `engine-output` | 产物缺失或不可解析 | 否 |
| `engine-unknown` | 未登记错误码 | 是 |

只有 `engine-timeout`、`engine-model`、`engine-unknown` 在 `RETRYABLE_CODES` 中；其余错误码被视为确定性失败，避免无意义重试。

## 3. 架构与组件关系

```mermaid
flowchart TD
    subgraph PY["Python 侧"]
        E["FSoft 原生引擎<br/>产出 progress 与 result"]
    end

    subgraph CONTRACT["契约层 root_2_contract"]
        C["lib/engine/contract.js"]
        C1["枚举与版本<br/>ENGINE_STAGES / TERMINAL_OUTCOMES / UPDATE_OUTCOMES"]
        C2["构造器<br/>engineResult / engineProgress / engineError"]
        C3["normalizeBlocker"]
        C4["validateEngineResult"]
    end

    subgraph NODE["Node 宿主消费方"]
        N["root_2_native_run<br/>读取协议帧并构造终态"]
        J["index.js<br/>JobService 终态与进度"]
        P["client.js<br/>面板展示"]
        A["root<br/>apply-plan 落地"]
        Q["root_5<br/>quality-gate 质量门"]
        U["root_6<br/>update-record 阶段判定"]
        L["root_2_llm_bridge<br/>模型错误与熔断"]
        M["root_2_manifest<br/>环境 doctor 与锁定"]
        MP["root_2_mapping<br/>缺失模块文档映射"]
    end

    E -->|"stdout 协议帧"| N
    N -->|"progress 帧"| C2
    N -->|"result 帧"| C2
    C2 --> C3
    C --> C1
    C --> C4
    C2 -->|"EngineResult / EngineProgress"| J
    J -->|"jobSummary / progressView"| P
    J -->|"gate report 与 updateOutcome"| Q
    Q -->|"writable / baselineEligible"| A
    A -->|"baseline 与 commit 结果"| U
    C1 -->|"stage 与 retryable"| L
    C1 -->|"checks / engine 字段"| M
    C1 -->|"blocker kind"| MP
    C4 -->|"反序列化边界校验"| J
```

契约层处于“引擎协议”和“任务终态”之间：上游负责产出事实，契约负责把事实规范化；下游负责把事实转成 UI、落地、基线与提交行为。

## 4. 核心组件说明

### 4.1 `normalizeBlocker`

`normalizeBlocker` 是内部纯函数，被 `engineResult` 用于归一化每一条阻塞原因。

处理规则：

1. `kind` 必须属于 `BLOCKER_KINDS`；否则降级为 `engine-error`。
2. `detail` 转成字符串并截断到 2000 字符，避免把大段日志灌进终态。
3. `target` 与 `source` 仅在存在时保留，并转成字符串。
4. 未知类别不清空详情，因此排障证据仍在；但机读语义统一落到 `engine-error`。

该设计的关键价值是：未知 `kind` 不能伪造新的语义，也不能让整个结果构造失败。对于新增阻塞类别，契约要求先在 `BLOCKER_KINDS` 中登记，而不是让生产者私自发明字符串。

### 4.2 `validateEngineResult`

`validateEngineResult(value)` 用于检查来自外部、旧版本或磁盘的结果对象。它**不抛错**，返回 `{ ok, errors }`，适合放在反序列化边界。

校验项包括：

| 校验项 | 规则 |
|---|---|
| 对象形状 | 必须是非数组对象，否则返回 `结果不是对象` |
| `contractVersion` | 必须等于 `ENGINE_CONTRACT_VERSION`，即 `3` |
| `outcome` | 必须属于 `TERMINAL_OUTCOMES` |
| `done` 不变量 | `done` 不得携带非空 `blockers` |
| `partial` 不变量 | `partial` 必须有非空 `blockers` 数组 |
| 计数字段 | `writtenCount`、`failedCount`、`keptCount`、`removedCount`、`unmappedCount` 若存在，必须是非负有限数 |
| `blockers` 形状 | 若存在必须是数组，元素必须是对象，`kind` 必须登记 |
| `failed` 不变量 | `failed` 必须有对象形式的 `error` |
| `updateOutcome` | 允许 `null` 或缺省；一旦有值必须属于 `UPDATE_OUTCOMES` |

注意：构造器 `engineResult` 对非法输入抛错；校验器 `validateEngineResult` 对存量数据逐条报错。前者用于“生产端立刻失败”，后者用于“消费端不信任外部数据”。

### 4.3 `engineResult`

`engineResult(input)` 构造完整的 `EngineResult`。它会：

- 校验 `outcome` 是否在 `TERMINAL_OUTCOMES` 中；
- 用 `normalizeBlocker` 归一化 `blockers`；
- 执行 `done`、`partial`、`failed` 的不变量检查；
- 校验 `updateOutcome` 是否登记；
- 用 `num` 归一化计数，负数、非有限数、非正数统一归零；
- 用 `normalizeChecks` 保留 doctor 自检明细；
- 用 `normalizeUsage` 归一化 token 与请求计数；
- 构造 `engine.version`、`engine.commit`、`engine.python`、`engine.deps`；
- 构造 `artifacts.docsDir`、`artifacts.rawTreeDir`、`artifacts.updateRecord`、`artifacts.rawTree`、`artifacts.rawTreeFiles`。

`checks` 为空表示“这项动作没有自检”，不能解释为“全部检查失败”；只有 doctor 会填充该字段。

### 4.4 `engineProgress`

`engineProgress(input)` 构造推进快照。其 `stage` 必须属于 `ENGINE_STAGES`，否则抛错；`percent` 会被四舍五入并裁剪到 `0..100`；缺失的时间字段按 `null` 解释，缺失计数按 `0` 解释。

字段只增不减，旧 job 缺字段时按 `0` 或 `null` 解释，便于面板与 tick 共用。

### 4.5 `engineError`

`engineError(input)` 构造可机读错误。未登记 `code` 会归到 `engine-unknown`，同时把原始值保存到 `rawCode`，便于排障但不污染机读语义。`message` 截断到 4000 字符；`stage` 只有登记过才保留；`retryable` 由 `RETRYABLE_CODES` 决定。

## 5. 数据流与时序

```mermaid
sequenceDiagram
    participant E as Python FSoft 引擎
    participant N as native-run.js
    participant C as contract.js
    participant J as index.js JobService
    participant D as 磁盘或旧结果
    participant P as client.js 面板
    participant A as apply-plan.js

    E->>N: stdout progress frame
    N->>C: engineProgress(frame)
    C-->>N: EngineProgress snapshot
    N-->>J: onProgress(snapshot)
    E->>N: stdout result frame
    N->>C: engineResult(result)
    C->>C: normalizeBlocker 逐条归一化
    C-->>N: EngineResult
    N-->>J: 写入 job.outcome, blockers, error
    J->>D: 读取历史 job 结果
    D-->>J: 结果对象
    J->>C: validateEngineResult(result)
    C-->>J: ok 与 errors
    J->>P: jobSummary(job) 与 progressView(job)
    J->>A: gate report 与 updateOutcome
    A-->>J: 落地 outcome 与 baselineAdvanced
```

这一时序强调两个边界：

- 实时协议帧进入 `engineProgress` 与 `engineResult`，构造期发现契约破坏立即抛错。
- 磁盘或旧版本结果进入 `validateEngineResult`，以错误列表形式暴露不兼容，而不是让旧数据悄悄参与终态判定。

## 6. 终态判定流程

```mermaid
flowchart TD
    S["收到 EngineResult 输入"] --> O{"outcome 是否登记"}
    O -->|否| X["构造抛错或校验报错"]
    O -->|done| D{"blockers 是否为空"}
    D -->|否| X
    D -->|是| DO["完整成功事实成立"]
    O -->|partial| P{"blockers 至少一条"}
    P -->|否| X
    P -->|是| PO["部分完成事实成立"]
    O -->|failed| F{"error 是否存在"}
    F -->|否| X
    F -->|是| FO["失败事实成立"]
    O -->|cancelled| CO["取消事实成立 blockers 可选"]
    DO --> U{"updateOutcome 是否登记或非 null"}
    PO --> U
    FO --> U
    CO --> U
    U -->|否| X
    U -->|是| OK["通过契约校验"]
```

`done / partial / failed / cancelled` 描述“这一轮任务终态”；`updateOutcome` 描述“这一轮增量是否真实发生”。两者不能互相替代。例如 `full_fallback` 可能产出看似完整的文件，但语义上并不是增量成功。

## 7. 与相邻模块的关系

| 相邻模块 | 文档 | 与本模块的关系 |
|---|---|---|
| `root_2_native_run` | [root_2_native_run.md](root-2-native-run.md) | 读取引擎 stdout 协议帧，调用契约构造器生成进度和终态；阶段名未登记时不应吞异常 |
| `root_2_llm_bridge` | [root_2_llm_bridge.md](root-2-llm-bridge.md) | 贡献 `engine-model`、`model-channel-tripped` 等事实来源 |
| `root_2_manifest` | [root_2_manifest.md](root-2-manifest.md) | `doctor` 填充 `checks` 与 `engine.deps` 证据，写锁与版本漂移影响环境判定 |
| `root_2_mapping` | [root_2_mapping.md](root-2-mapping.md) | 处理未映射页面与缺失模块文档，对应 `unmapped-page`、`unmapped-change` 等 blocker |
| `index.js` | [index.js.md](index-js.md) | `jobSummary`、`progressView` 把契约字段暴露给面板与进度端点 |
| `client.js` | [client.js.md](client-js.md) | 面板依据 `outcome`、`blockers`、`nativeStage` 展示终态与阶段 |
| `root` | [root.md](root.md) | `runEngine` 与 `applyNativeOutput` 分别消费协议结果和裁决后的落地结果 |
| `root_5` | [root_5.md](root-5.md) | `gateNativeOutput` 产出质量门裁决，决定 `writable` 与 `baselineEligible` |
| `root_6` | [root_6.md](root-6.md) | `isTerminalStage` 等阶段判定逻辑与契约阶段顺序对齐 |

## 8. 使用示例

```js
import {
  engineResult,
  engineProgress,
  engineError,
  validateEngineResult,
} from './lib/engine/contract.js'

const result = engineResult({
  outcome: 'partial',
  stage: 'articles',
  writtenCount: 1,
  failedCount: 3,
  blockers: [{ kind: 'article-failed', detail: '3 篇文章校验失败' }],
  error: engineError({ code: 'engine-timeout', message: '阶段超时' }),
})

const checked = validateEngineResult(result)
if (!checked.ok) throw new Error(checked.errors.join('；'))

const frame = engineProgress({
  stage: 'proofread',
  percent: 42.6,
  writtenCount: 1,
  failedCount: 0,
  totalCount: 4,
})
```

常见误用：

```js
engineResult({ outcome: 'done', blockers: [{ kind: 'quality-gate' }] })
// 抛错：done 不允许携带 blockers

engineResult({ outcome: 'partial' })
// 抛错：partial 必须携带 blockers

engineProgress({ stage: 'unknown-stage' })
// 抛错：stage 未登记

engineResult({ outcome: 'done', updateOutcome: 'fallback' })
// 抛错：updateOutcome 未登记，不能把未知增量结局洗成成功
```

## 9. 演进与维护约束

1. **版本必须随契约语义变化而升级。** `ENGINE_CONTRACT_VERSION` 当前为 `3`；新增阶段、改变终态含义或调整核心枚举时，应同步升版本并更新消费方。
2. **阶段枚举不是实现细节。** 面板步骤条、job stage 映射、取消检查点都按 `ENGINE_STAGES` 对齐；漏登记会导致进度帧构造失败或被吞异常后“格子不亮”。
3. **阻塞原因只允许追加。** `BLOCKER_KINDS` 的消费者按 `kind` 分派，新增可以追加，不能改名。
4. **未知错误码不能冒充确定语义。** 未登记错误码归为 `engine-unknown` 并保留 `rawCode`；只有登记在 `RETRYABLE_CODES` 中的错误码才可重试。
5. **不要把空 `checks` 解释成自检全败。** 它只表示当前动作没有自检明细。
6. **不要把增量降级洗成增量成功。** `full_fallback` 与 `detector_failure` 必须保持原值，供基线与降级提醒消费。
7. **反序列化边界必须调用 `validateEngineResult`。** 磁盘残留、旧 job 和外部结果都不可信；校验器返回错误列表而不是抛错，适合批量诊断。

## 10. 总结

`root_2_contract` 是整个原生引擎通道的“语义锚点”。它通过版本化结果、阶段枚举、阻塞类别、错误码和增量结局，把“引擎到底做成了什么”固定下来；再通过严格的构造期抛错与反序列化校验，防止 `1 篇成功 + 19 篇失败` 被误报成 `done`，也防止 `full_fallback` 被误当作真实增量成功。下游模块应复用这些定义，而不是各自猜测或重新解释引擎返回。
