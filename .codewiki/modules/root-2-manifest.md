---
title: 引擎清单与漂移诊断（root_2_manifest）
type: module
source_files:
  - lib/engine/manifest.js
tags: []
generated_by: fsoft-native
fsoft_page: root_2/root_2_manifest.md
---
# 引擎清单与漂移诊断（root_2_manifest）

## 简介

`root_2_manifest` 对应源码 `lib/engine/manifest.js`，是 CodeWiki 引擎通道的「阶段 2：引擎清单（manifest）」。它回答一个看似简单却极易被忽视的问题：**当前这次编译跑的是哪个引擎、哪个环境、哪份上游源码**。

FSoft 是一个**外部引擎**，它的版本与依赖都不由本仓库控制。没有清单时，同一份 wiki 在不同机器、不同 pip 状态下会产出不同结果，而错误往往表现为「模型不听话」，而不是「环境漂了」——这是最难排查的一类问题。本模块通过「指纹 → 比对 → 落盘」三件事，把环境因素变成可机读、可审计、可比对的事实。

本模块只做三件事，且不越界：

1. **指纹**：读引擎版本 + 依赖闭合状态，算一个稳定 hash；
2. **比对**：把当前指纹与落盘的 lock 对比，不一致就明确指出是哪一项不一致；
3. **落盘**：把指纹写到 `.codewiki/engine-lock.json`，供下次比对与审计。

明确**不做**的事：不装依赖、不修环境、不联网。`doctor` 是**只读诊断**，它只报告事实，由上层决定要不要重新 setup（修复环境是阶段 1A 的 `tools/fsoft-engine/setup-env.sh` 的职责，见 [root_6.md](root-6.md)）。

## 核心问题与职责边界

### 为什么需要显式锁定上游 commit

引擎的 `doctor` / `generate` 都会自报一个 `engine.commit`，但那个值取自 `_git_commit(repo_path)`——它是**被编译仓库的 HEAD**，不是 FSoft 源码自己的 commit。把它当上游锁会导致：

- 「换了上游源码」这件事永远进不了指纹；
- 「本仓库提交了一次」反而像是换了引擎。

因此本模块严格区分两个概念，二者必须分开记录：

| 概念 | 来源 | 用途 |
| --- | --- | --- |
| `upstreamCommit` | 本仓库声明的常量 `UPSTREAM_COMMIT` | 审计与漂移判据的**唯一来源**；参与指纹计算 |
| `engine.commit` | 引擎自报的运行现场 | 仅作**证据**，不参与判定 |

升级上游必须走「改 `UPSTREAM_COMMIT` 常量 + 跑契约测试」，而不是「pip install 到最新版然后祈祷」。源码注释记录了该常量从 `a1b9f4a` → `9c50ecb` → `7fcf9354f70a5468bc739d849055f8cbab9d46aa` 的演进理由（新增 Lean 4 解析器、聚类响应缓存、语言与布局元数据等），并要求两处源码锚点在 `install_full_runtime` / `install_incremental_runtime` 上实测命中。

### 哪些因素进入指纹

指纹只吃**决定产物内容**的因素：引擎版本、Python 版本、上游源码 commit。

- 为什么上游 commit 必须进指纹：`codewiki 2.0.0` 这个版本号在源码从 git 直接安装时**根本不跟着变**（版本是 pyproject 里写死的）。上游换了 commit 而版本号不动，若指纹只看版本就会报 match，于是「换了引擎」被静默当成「环境没变」，产物差异再被误诊成模型不听话。
- 为什么 `pipCheckOk` 不进指纹：依赖闭合是「能不能跑」的闸门，不是「产物会是什么」的输入；把它算进指纹会让每次修依赖都像换了引擎。

## 架构与在系统位置

本模块是纯函数式的一层：`probe` 由调用方注入（进程管理留在 `client.js`，见 [client.js.md](client-js.md)），文件系统操作集中在 lock 的读写，整体可单测。

```mermaid
flowchart TD
    UI["上层调度 / index.js"] --> RN["原生引擎通道 native-run"]
    RN --> CLIENT["client.js :: runEngine<br/>进程管理 / 协议读取"]
    RN --> DOC["root_2_manifest :: doctor<br/>只读诊断入口"]
    DOC --> PE["probeEnvironment<br/>归一化环境事实"]
    PE --> PROBE["注入的 probe 函数<br/>由 client.js 负责 spawn"]
    PE --> FP["fingerprintOf<br/>sha256 前 16 位"]
    DOC --> RL["readLock<br/>读取 .codewiki/engine-lock.json"]
    RL --> CL["compareLock<br/>逐项比对 + 状态裁决"]
    FP --> CL
    CL --> DOC
    DOC --> BL["buildLockBody<br/>构造落盘正文（不写盘）"]
    BL --> APPLY["applyNativeOutput 写集<br/>与文章/状态同批提交"]
    BL --> WL["writeLock<br/>原子写 lock（备用直写路径）"]
    RN --> SETUP["setup-env.sh<br/>阶段 1A 环境修复"]
```

从模块树看，`root_2` 是一组围绕引擎运行时的协作模块，本模块与它们的分工如下：

- [root_2_contract.md](root-2-contract.md)：`validateEngineResult` / `normalizeBlocker` 负责**结果契约**校验，本模块负责**环境契约**；
- [root_2_native_run.md](root-2-native-run.md)：原生运行编排，`buildLockBody` 产出的正文作为其 apply 写集的一项；
- [root_2_llm_bridge.md](root-2-llm-bridge.md)：LLM 桥接与阶段推进；
- [root_2_mapping.md](root-2-mapping.md)：`findMissingModuleDocs` 负责文档覆盖缺失检查；
- 父模块 [root_2.md](root-2.md) 汇总以上组件。

## 常量与数据模型

### 导出常量

| 常量 | 值 | 说明 |
| --- | --- | --- |
| `MANIFEST_VERSION` | `1` | 清单版本号，参与指纹前缀 `manifest:1`，算法变更时递增 |
| `ENGINE_LOCK_REL` | `.codewiki/engine-lock.json` | lock 文件相对仓库根的路径 |
| `UPSTREAM_COMMIT` | `7fcf9354f70a5468bc739d849055f8cbab9d46aa` | 上游锁定的 FSoft 源码 commit（40 位小写十六进制） |

### 环境事实对象（current / facts）

`probeEnvironment` 归一化后的对象字段：

| 字段 | 来源 | 说明 |
| --- | --- | --- |
| `version` | `raw.version` | 引擎自报版本字符串 |
| `pythonVersion` | `raw.pythonVersion` | Python 版本字符串 |
| `upstreamCommit` | 入参经 `normalizeUpstreamCommit` | 非法值归一化为空串 `''`（= 未知） |
| `pipCheckOk` | `raw.pipCheck.ok === true` | 依赖是否闭合 |
| `pipCheckOutput` | `raw.pipCheck.output` | pip check 原始输出（记录用） |
| `engineRoot` | 入参经 `posix()` | 引擎源码根，**仅记录用于审计** |
| `fingerprint` | `fingerprintOf(facts)` | 由前三项算出的稳定 hash |

### lock 文件结构（`buildLockBody`）

```json
{
  "manifestVersion": 1,
  "fingerprint": "<16 位十六进制>",
  "version": "2.0.0",
  "pythonVersion": "3.x.x",
  "upstreamCommit": "7fcf9354f70a5468bc739d849055f8cbab9d46aa",
  "engineRoot": "vendor/fsoft-codewiki",
  "pipCheckOk": true,
  "recordedAt": "<ISO 8601>"
}
```

其中 `upstreamCommit` 是「上次跑的是哪份 FSoft 源码」的**唯一机器可读记录**。不写它，「上游锁了 commit」就只存在于文档里，下一次 doctor 不会参与比对，锁了等于没锁。

## 组件详解

### `normalizeUpstreamCommit(value)`

把任意输入转为规范形：去首尾空白、转小写，仅当匹配 `/^[0-9a-f]{40}$/` 时返回该值，否则返回 `''`。

目的：认不出来就返回空串（= 未知），而不是把半截或大写的串当合法值写进锁——那是「锁了但锁错了」。

### `probeEnvironment({ probe, engineRoot, upstreamCommit })`

只读地探测引擎环境。要求入参 `probe` 是函数（否则抛 `probeEnvironment: 需要 probe 函数`），调用 `await probe()` 拿到 `{ version, pythonVersion, pipCheck: { ok, output } }` 后归一化为 `facts`，再附上 `fingerprint`。

关键设计：调用方传 `probe` 而不是在这里 spawn——这一层保持纯粹、可单测，进程管理留在 `client.js`。`upstreamCommit` 缺省用 `UPSTREAM_COMMIT`。

### `fingerprintOf(facts)`

按固定顺序把 `manifest:${MANIFEST_VERSION}`、`version:${version}`、`python:${pythonVersion}`、`upstream:${normalizeUpstreamCommit(...)}` 逐行喂进 `sha256`，取摘要前 16 位。顺序与格式稳定，保证同一组事实永远得到同一指纹。

### `readLock({ repoRoot })`

读取 `.codewiki/engine-lock.json`。不存在或损坏都返回 `null`——这不是错误，因为首次运行本来就没有 lock。解析时会剥掉开头的 BOM（`^\uFEFF`），并要求解析结果是对象。

### `compareLock({ current, lock })`

比对当前指纹与 lock，返回**可机读的差异项**（不是抛错，也不是布尔）：`{ status, diffs, current, locked }`。要求 `current` 存在，否则抛 `compareLock: 需要 current 指纹`。

比对字段依次为：

1. `version`；
2. `pythonVersion`；
3. `upstreamCommit`（单独一条，规范化后比较，保留原始值用于展示）；
4. `fingerprint`（若前三项正确却指纹不同，说明指纹算法变了，记一条 `fingerprint` 差异）。

`pipCheckOk` 不产生 diff 项，而是决定最终状态：

- **无 lock 时**：不再无条件返回 `absent`。若 `pipCheckOk !== true`，直接返回 `unhealthy`——过去在比对任何字段前就 `return 'absent'`，把「能跑但依赖不闭合」这条事实整个吞掉，调用方以为首次运行照跑不误。
- **有 lock 时**：先记齐 diffs，再按 `pipCheckOk` → `unhealthy`、`diffs.length` → `drift`、否则 `match` 裁决。

状态语义见下表：

| status | 触发条件 | 含义 |
| --- | --- | --- |
| `absent` | 无 lock 且依赖闭合 | 首次运行，需要写一份 |
| `match` | 有 lock，无差异，依赖闭合 | 环境与上次一致 |
| `drift` | 有差异且依赖闭合 | 版本 / Python / 上游 commit 变了，产物可能不同 |
| `unhealthy` | `pipCheckOk !== true` | 能跑但依赖不闭合，产物不可信 |
| `probe-failed`（由 `doctor` 产生） | probe 抛错 | 引擎不可用 |

### `buildLockBody(current)`

构造 lock 的落盘正文，**不写盘**。要求 `current.fingerprint` 存在，否则抛 `buildLockBody: 需要带 fingerprint 的 current`。

单独拆出来的原因：落锁时机**必须与产物同批**。`native-run` 把这份正文当成 apply 写集里的一项，与文章/状态共享同一份 pre-image——写入与提交都跟着产物走，失败一起回滚。若仍由 `writeLock` 在 apply 之后直接写盘，那份文件就落在提交之外，下一轮会被当成「有未提交改动」再提交一次，于是无变化的一轮也会凭空产生一个 commit。

### `writeLock({ repoRoot, current })`

备用直写路径：要求 `repoRoot`，递归创建 `.codewiki/`，把 `buildLockBody(current)` 写入 `${file}.${process.pid}.tmp` 后 `renameSync` 到目标文件——先写临时文件再 rename 的**原子写**，避免半截文件。返回 `ENGINE_LOCK_REL`。

### `doctor({ probe, repoRoot, engineRoot, upstreamCommit })`

一次调用把「引擎在不在、环境闭不闭合、和上次比有没有漂」全判出来。返回 `{ ok, status, current, diffs, advice }`，**不抛异常**——probe 抛错会被收成 `ok:false` 且 `status:'probe-failed'`。

流程：

1. `probeEnvironment` 探测；失败则返回 `{ ok:false, status:'probe-failed', current:null, diffs:[], advice:引擎探测失败… }`；
2. `readLock` 读取落盘 lock；
3. `compareLock` 裁决状态与差异；
4. 按 status 取建议文案，并追加上游 commit 非法提示（当 `normalizeUpstreamCommit(upstreamCommit)` 为空时）；
5. `ok = (status === 'match' || status === 'absent')`。

`advice` 文案映射：

| status | advice |
| --- | --- |
| `absent` | 首次运行：确认后写入 engine-lock.json |
| `match` | 环境与上次一致 |
| `drift` | 引擎版本 / Python 版本 / 上游源码 commit 变化，产物可能不同；确认后重写 lock |
| `unhealthy` | 依赖不闭合（pip check 失败）：先用 tools/fsoft-engine/setup-env.sh 修复环境 |
| `probe-failed` | 引擎不可用：检查 Python 路径与 FSoft 源码根 |

附加提示：上游 commit 未声明或格式不合法（需 40 位十六进制）：本轮不构成有效锁定。

## 依赖关系

```mermaid
flowchart LR
    subgraph 内部依赖
        M["manifest.js"] -->|"posix 路径归一化"| GP["../git-paths.js :: toPosix"]
    end
    subgraph 注入依赖
        M -->|"注入 probe"| PROBE["client.js 负责 spawn / 协议读取"]
    end
    subgraph 文件系统
        M -->|"读写"| LOCK[".codewiki/engine-lock.json"]
    end
    subgraph 协作模块
        M -->|"buildLockBody 供写集消费"| NR["root_2_native_run"]
        M -->|"doctor 供调度调用"| IDX["index.js"]
        M -.->|"unhealthy 时修复环境"| SETUP["setup-env.sh<br/>root_6"]
    end
```

- `toPosix` 来自 `lib/git-paths.js`（见 [root_5.md](root-5.md)），把 Windows 反斜杠归一化成 `/`，保证 `engineRoot` 等路径在不同平台写法一致。
- `setup-env.sh`（[root_6.md](root-6.md)）用 `--no-deps` 安装冻结快照、`pip check` 反向验证、预下载 tree-sitter grammar、import 冒烟——正是 `doctor` 报 `unhealthy` 时建议运行的修复脚本。
- `validateEngineResult`（[root_2_contract.md](root-2-contract.md)）校验**引擎结果契约**，与本模块的**环境契约**互补，二者共同构成引擎通道的信任链。

## 数据流

```mermaid
flowchart TD
    A["probe() 原始输出<br/>version / pythonVersion / pipCheck"] --> B["probeEnvironment 归一化"]
    U["UPSTREAM_COMMIT 常量"] --> B
    ER["engineRoot 入参"] -->|posix| B
    B --> F["facts（含 pipCheckOk / pipCheckOutput / engineRoot）"]
    F --> H["fingerprintOf：sha256 前 16 位"]
    F --> C["compareLock 输入 current"]
    H --> C
    L["readLock：engine-lock.json"] --> C
    C --> S["status + diffs + current + locked"]
    S --> D["doctor：ok / advice"]
    F --> BL["buildLockBody 正文"]
    BL --> W["apply 写集 或 writeLock 原子写"]
    W --> L
```

指纹的输入与输出边界清晰：`pipCheckOk` / `pipCheckOutput` / `engineRoot` 是事实与证据，但**不进入指纹**；只有 `version` / `pythonVersion` / `upstreamCommit` 决定 `fingerprint`。

## 组件交互（时序）

```mermaid
sequenceDiagram
    participant Caller as 上层调度
    participant Doc as doctor
    participant PE as probeEnvironment
    participant Probe as 注入的 probe
    participant RL as readLock
    participant CL as compareLock
    participant BL as buildLockBody

    Caller->>Doc: doctor({ probe, repoRoot, engineRoot })
    Doc->>PE: probeEnvironment({ probe, engineRoot })
    PE->>Probe: await probe()
    Probe-->>PE: version / pythonVersion / pipCheck
    PE-->>Doc: current（含 fingerprint）
    Note over PE,Doc: probe 抛错则直接返回 ok:false / probe-failed
    Doc->>RL: readLock({ repoRoot })
    RL-->>Doc: lock 对象或 null
    Doc->>CL: compareLock({ current, lock })
    CL-->>Doc: status / diffs
    Doc-->>Caller: { ok, status, current, diffs, advice }
    Note over Caller,BL: 需要落锁时
    Caller->>BL: buildLockBody(current)
    BL-->>Caller: lock 正文，交给 apply 写集同批提交
```

## doctor 决策流程

```mermaid
flowchart TD
    S0["doctor 入口"] --> S1{"probe 成功?"}
    S1 -->|否| PF["ok:false<br/>status: probe-failed"]
    S1 -->|是| S2["probeEnvironment 得 current"]
    S2 --> S3{"readLock 有 lock?"}
    S3 -->|无| S4{"pipCheckOk?"}
    S4 -->|否| UN["status: unhealthy"]
    S4 -->|是| AB["status: absent"]
    S3 -->|有| S5["逐项比对 version / pythonVersion / upstreamCommit / fingerprint"]
    S5 --> S6{"pipCheckOk?"}
    S6 -->|否| UN
    S6 -->|是| S7{"diffs 非空?"}
    S7 -->|是| DR["status: drift"]
    S7 -->|否| MA["status: match"]
    AB --> OK["ok:true"]
    MA --> OK
    UN --> NOK["ok:false"]
    DR --> NOK
    PF --> NOK
```

注意 `ok` 只有在 `match` 与 `absent` 时为 `true`：`drift` 与 `unhealthy` 都代表环境不可信，需由上层确认后重写 lock 或修复环境，不能静默放行。

## 落锁时机：与产物同批提交

这是本模块最容易被误用的一点，值得单独强调：

- **推荐路径**：调用 `buildLockBody(current)` 拿到正文，把它作为 `applyNativeOutput` 写集里的一项（见 [root_2_native_run.md](root-2-native-run.md) 及 `apply-plan.js`）。它与文章、受管状态共享同一份 pre-image，写盘、索引、基线、提交同事务；失败一起回滚。这样无变化的轮次不会因为 lock 文件在提交之外而产生一个「什么都没变却凭空多出」的 commit。
- **备用路径**：`writeLock` 直接原子写盘，适用于不在 apply 事务内的独立诊断/工具场景；但它不参与回滚与同批提交，调用方需自行承担上述 commit 噪声风险。

## 设计要点与注意事项

1. **只读诊断**：`doctor` 绝不修改环境或联网；它报告事实，修复交给 `setup-env.sh`。
2. **不吞掉 unhealthy**：无论有无 lock，`pipCheckOk !== true` 都必须浮出为 `unhealthy`，不能当成首次运行放行。
3. **上游 commit 独立成条 diff**：即使版本号不变，`upstreamCommit` 变化也要单独报告，避免「版本一样啊」的误判。
4. **规范化而非猜测**：非法的上游 commit 一律归一化为 `''`，并在 advice 中提示「本轮不构成有效锁定」。
5. **原子写**：`writeLock` 用临时文件 + rename，杜绝半截 lock 文件。
6. **纯函数可测**：`probe` 注入使指纹与比对逻辑不依赖进程管理，便于单测覆盖各种漂移组合。

## 参考

- 父模块与兄弟模块：[root_2.md](root-2.md)、[root_2_contract.md](root-2-contract.md)、[root_2_native_run.md](root-2-native-run.md)、[root_2_llm_bridge.md](root-2-llm-bridge.md)、[root_2_mapping.md](root-2-mapping.md)
- 进程管理与引擎调用：[client.js.md](client-js.md)、[root.md](root.md)
- 路径归一化 `toPosix` 所在模块：[root_5.md](root-5.md)
- 环境修复脚本 `tools/fsoft-engine/setup-env.sh`：[root_6.md](root-6.md)
