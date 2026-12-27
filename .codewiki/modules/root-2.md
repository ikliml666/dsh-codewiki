---
title: root_2 模块：FSoft 原生引擎桥接与编排层
type: module
source_files:
  - lib/engine/contract.js
  - lib/engine/llm-bridge.js
  - lib/engine/manifest.js
  - lib/engine/mapping.js
  - lib/engine/native-run.js
tags: []
generated_by: fsoft-native
fsoft_page: root_2.md
---
# root_2 模块：FSoft 原生引擎桥接与编排层

## 模块定位与职责

`root_2` 是 dsh-codewiki 插件中**连接宿主（Node）与外部 FSoft 原生引擎（Python）的核心中间层**。它回答四个问题：

1. **契约**：引擎的一次 `generate`/`update` 结果到底算成功、部分成功还是失败？用什么数据结构表达「阶段、阻塞原因、错误、重试语义」？（`lib/engine/contract.js`）
2. **环境**：现在跑的是哪个引擎、哪份上游源码、依赖是否闭合、和上次比有没有漂？（`lib/engine/manifest.js`）
3. **模型通道**：如何让外部引擎使用宿主的大模型凭证，而不把凭证交出去？（`lib/engine/llm-bridge.js`）
4. **产物映射与编排**：FSoft 产出的 docs 树如何翻译成 CodeWiki 的写集，以及一次完整编译的裁决链如何固定成一条不可被洗白的直线？（`lib/engine/mapping.js` + `lib/engine/native-run.js`）

迁移到原生引擎后，Node 侧**不再自己算依赖图/聚类/增量**，一切都来自 Python 引擎的一次返回。这条边界一旦含糊，每个消费方（终态判定、面板、cw 基线、自动提交、降级提醒）都会各自猜「引擎到底成功了没有」——本模块的设计目标就是把这些猜测收敛成**唯一、可校验、可机读**的裁决。

> 相关但不属于本模块的组件（质量门、落地器、原始 FSoft Python 引擎、搜索索引等）请见 [root.md](root.md)、[root_3.md](root-3.md)、[root_4.md](root-4.md)、[root_5.md](root-5.md)、[root_6.md](root-6.md)，本文只做引用不重复展开。

## 架构总览

```mermaid
flowchart TB
    subgraph HOST["宿主层（其他模块 / 宿主服务）"]
        JS["JobService index.js"]
        LLM["宿主 llm 服务 llm.stream"]
        CFG["插件配置 config"]
    end

    subgraph R2["root_2 原生引擎桥接与编排"]
        NR["native-run.js runNativeJob 编排器"]
        CT["contract.js 数据契约与校验"]
        MF["manifest.js 环境指纹与锁定"]
        LB["llm-bridge.js loopback 模型桥"]
        MP["mapping.js FSoft 产物映射"]
    end

    subgraph DOWN["下游与外部引擎"]
        PY["FSoft Python 引擎 entry.py（root_4）"]
        GATE["质量门 quality-gate.js（root_5）"]
        APPLY["落地器 apply-plan.js（root）"]
        STATE["受管状态 native-state.js（root_3）"]
    end

    CFG --> NR
    JS --> NR
    NR --> MF
    NR --> LB
    NR --> PY
    NR --> GATE
    NR --> APPLY
    NR --> STATE
    NR --> MP
    NR --> CT
    LB --> LLM
    LB --> PY
    PY --> LB
```

### 组件关系说明

| 组件 | 角色 | 依赖（本模块内 / 跨模块） |
| --- | --- | --- |
| `contract.js` | 数据契约基石：版本化结果、进度帧、可机读错误、校验器 | 被 `native-run.js`、`mapping.js` 使用 |
| `manifest.js` | 只读环境诊断：指纹、比对、锁定 | 依赖 `git-paths.js`（root_5）；被 `native-run.js` 使用 |
| `llm-bridge.js` | 凭证隔离的 loopback 模型桥 | 依赖 `openai-bridge.js`（root_3）；被 `native-run.js` 使用 |
| `mapping.js` | FSoft docs 树 → CodeWiki 写集的纯函数翻译 | 依赖 `contract.js`、`git-paths.js`（root_5）；被 `native-run.js`/质量门使用 |
| `native-run.js` | 顶层编排：把整条裁决链固定成一条直线 | 汇聚上述全部组件，并跨模块调用引擎、质量门、落地器、受管状态 |

## 核心裁决链（数据与控制流）

`runNativeJob` 是本模块唯一的生产入口，它把所有步骤串成一条**后一步不能洗白前一步结论**的直线：

```mermaid
flowchart LR
    A["env 环境与锁<br/>doctor + engine-lock"] --> B["增量决议<br/>change-set + 受管状态"]
    B --> C["水合 docs<br/>hydrateDocsDir"]
    C --> D["引擎<br/>generate / update"]
    D --> E["原始树留档<br/>archiveDocsTree"]
    E --> F["校对 + 质量门<br/>proofread + gate"]
    F --> G["采集受管状态 + 落锁 + 站点"]
    G --> H["落地器<br/>写盘 → index → 基线 → 提交"]
    H --> I["严格合成终态<br/>最弱一环说了算"]
```

**六条硬不变量**（与 `contract.js`、`quality-gate.js`、`apply-plan.js` 的不变量叠加）：

1. 锁不一致 / 依赖不闭合 → 直接 `failed`，**不跑引擎**（跑出来的产物不可信）。
2. 引擎 `done` **不能**替代质量门：门说 `partial`，终态就是 `partial`。
3. 落地器说 `partial`/`failed`，终态不许是 `done`：产物没入库就是没交付。
4. `failed`/`cancelled`/`partial` 一律**不推进基线**：未完整消化的变化必须留到下一轮。
5. 取消是终态：取消后不再 gate/apply，也不覆盖已写好的终态。
6. 终态强弱取「最弱一环」：`RANK = {cancelled:0, failed:1, partial:2, done:3}`，合成结果只允许下降、不许上升。

### 增量决议

决议排在 `env` 之后、引擎之前，由**证据**而非调用方的 `kind` 字面量决定：

- **变化是什么**：四路变化集（committed/staged/unstaged/untracked）+ 上轮未消费的 `unconsumed` 携带；
- **能不能增量**：受管状态是否齐全（图/模块树/metadata/update_record）、版本是否兼容、基线是否可达；任一不成立 → 显式 `full`，并记 `incremental-fallback`；
- **消费成立吗**：只有「引擎真的做了组件级增量（`updateOutcome=incremental`）且 gate/apply 全部 done」才推进基线；`full_fallback`/`detector_failure`/产物 partial 一律不推进，下一轮仍从旧基线算起，变化不会丢。
- **受管状态何时改写**：只有引擎 `done` + 门 `canAdvanceBaseline` + 非漂移 + 非 idle 轮才改写 `_native-state` 并允许裁剪；partial/失败/未过门轮保持基线状态逐字节不变，仅交付已写文章。
- **存量污染自愈**：非 idle 的增量轮引擎却报 `no_change`，而受管旧图与本轮新图在有效变化文件的组件上确有差异时，判定漂移：不写受管图，只留下轮强制全量的 `forceFullReason` 凭据，基线不推进。

「变化集为空」不是跳过引擎的理由——FSoft 的「有没有变」由**图 diff** 决定，不是由 git 路径集合决定。

## 子模块概览

本模块按关注点拆分为五个子模块，各自有独立文档：

- **数据契约与校验**：`lib/engine/contract.js` —— 详见子模块文档（见下方链接）。
- **环境指纹与锁定**：`lib/engine/manifest.js` —— 详见子模块文档（见下方链接）。
- **loopback 模型桥**：`lib/engine/llm-bridge.js` —— 详见子模块文档（见下方链接）。
- **FSoft 产物映射**：`lib/engine/mapping.js` —— 详见子模块文档（见下方链接）。
- **原生编译编排**：`lib/engine/native-run.js` —— 详见子模块文档（见下方链接）。

### 子模块文档链接

| 子模块 | 源文件 | 文档 |
| --- | --- | --- |
| 数据契约与校验 | `lib/engine/contract.js` | [root_2/root_2_contract.md](root-2-contract.md) |
| 环境指纹与锁定 | `lib/engine/manifest.js` | [root_2/root_2_manifest.md](root-2-manifest.md) |
| loopback 模型桥 | `lib/engine/llm-bridge.js` | [root_2/root_2_llm_bridge.md](root-2-llm-bridge.md) |
| FSoft 产物映射 | `lib/engine/mapping.js` | [root_2/root_2_mapping.md](root-2-mapping.md) |
| 原生编译编排 | `lib/engine/native-run.js` | [root_2/root_2_native_run.md](root-2-native-run.md) |

## 关键设计不变量（跨子模块）

### 契约层面

- `done` = 完整成功，**不许**带 blockers；`partial` = 部分完成，**必须**带至少一条 blockers；`failed` 必须带 error；`cancelled` 可带 blockers 说明已写成的部分。
- `engineResult` 对非法输入**抛错**而非静默归一；`validateEngineResult` 用于反序列化边界（磁盘残留、旧版本），**不抛错**只返回逐条 errors。
- 阶段枚举 `ENGINE_STAGES` 是契约的一部分，改它就得升 `ENGINE_CONTRACT_VERSION`（当前为 `3`）。进度帧的 `stage` 只能取枚举值，否则构造时抛错——这正是 0.17.32「校对格子不亮」的根因（`proofread` 当时漏登记）。

### 凭证层面

- 桥**不读**任何凭证文件、**不接收**真实 api_key、**不转发** Authorization 头；引擎侧只拿到 `http://127.0.0.1:<随机端口>/v1` 和一个占位 key。
- 绑定 `127.0.0.1` + 随机端口 + 占位 key 校验三者缺一不可；日志只记 method/path/状态/耗时/请求 id，绝不记 Authorization。
- 连续空产出熔断：桥与引擎侧取**同一个阈值**，桥用 400 + `error.code='empty_response_breaker'` 拒绝（这是 openai SDK 唯一既不自动重试、也不进 fallback 分类的拒绝码）。

### 环境层面

- 上游源码 commit 是**显式声明常量** `UPSTREAM_COMMIT`（当前 `7fcf9354...`），不是探测结果——引擎自报的 `engine.commit` 记的是被编译仓库的 HEAD，两者必须分开。
- 指纹只吃决定产物内容的因素：引擎版本 + Python 版本 + 上游源码 commit；`pip check` 只是「能不能跑」的闸门，不进指纹。
- 首次落锁不能写进 `.codewiki/`（会让落地器判成半截库），必须作为写集的一项与产物同事务写入并提交。

### 产物映射层面

- **不臆造 source_files**：只认组件→文件证据，拿不到就是空数组 + warning。
- **不静默丢弃**：任何未被映射的页都进 `unmapped`，带可机读原因。
- **不覆盖**：slug 冲突时两页都进 `unmapped`，不许后到的赢。
- **不改技术内容**：只搬路径与类型，正文一字不动；原始树另存作为事实来源。

## 构建与运行环境

本模块依赖 FSoft 原生引擎的 Python venv 环境。环境由 `tools/fsoft-engine/setup-env.sh` 在**插件仓库之外**创建：按冻结快照 `locked-requirements.txt` 用 `--no-deps` 精确落盘（规避 pydantic/openai 版本约束互相打架导致的 `ResolutionImpossible`），再 `pip check` 反向验证依赖闭合、编辑安装引擎本体、预下载 tree-sitter grammar，最后 import 冒烟。插件包清单见 package.json（归属 root_6）。Node 版本要求 `>=24.9.0`，详见 `package.json`。

## 与其他模块的边界

- **引擎进程与协议**：[root.md](root.md)（`runEngine`、`apply-plan.js` 落地器）
- **OpenAI 协议转换、受管状态、校对、输出**：[root_3.md](root-3.md)（`openai-bridge.js`、`native-state.js`、`proofread.js`、`output.js`）
- **FSoft Python 引擎本体**：[root_4.md](root-4.md)（`entry.py` 及各 runtime）
- **质量门、TechDocs、工作区快照、搜索**：[root_5.md](root-5.md)（`quality-gate.js`、`techdocs.js`、`workspace-snapshot.js`）
- **插件入口、更新记录、fixtures**：[root_6.md](root-6.md)（`index.js` 的上层调用、`update-record.js`、`package.json`）