---
title: root_4：FSoft 原生引擎的 Python 适配层
type: module
source_files:
  - lib/engine/python/entry.py
  - lib/engine/python/fsoft_runtime.py
  - lib/engine/python/full_parallel_runtime.py
  - lib/engine/python/history_compaction.py
  - lib/engine/python/search_index.py
  - lib/engine/python/source_surface.py
  - lib/engine/python/stage_map.py
  - lib/engine/python/tree_coverage.py
tags: []
generated_by: fsoft-native
fsoft_page: root_4.md
---
# root_4：FSoft 原生引擎的 Python 适配层

## 1. 模块定位与职责

`root_4` 是 dsh-codewiki 插件调用 **FSoft 原生引擎**（`CLIDocumentationGenerator`，详见 [根目录模块](root.md) 与 [引擎客户端](root-engine-client.md)）时所用的 **Python 侧适配层**，全部代码位于 `lib/engine/python/`。它处在 Node 侧（`root_2` 的契约定义、生命周期与 LLM 桥）与 vendored FSoft 引擎之间，承担四类职责：

1. **协议入口**：`entry.py` 把 stdin 上的单行 JSON 请求翻译成一次 FSoft 调用（doctor / generate / update / cancel），把进度与终态以 JSON 行推回 Node；
2. **进度与契约对齐**：`stage_map.py` 把 FSoft 的五段进度映射为引擎八段契约（与 [契约模块](root-2-contract.md) 中的 `ENGINE_STAGES` 口径一致），`entry.py` 再叠加详情探针与心跳，保证长跑阶段可观测；
3. **运行时改造**：`full_parallel_runtime.py` 与 `fsoft_runtime.py` 以「源码锚点匹配后再替换」的方式给全量生成和增量更新注入受控并行；`history_compaction.py` 压缩 agentic 循环的历史；`tree_coverage.py` 补齐模块树的文件归属；
4. **辅助分析面**：`source_surface.py` 统一定义「什么算源码」的排除清单，`search_index.py` 提供独立的检索分析入口（与 [检索模块](root-5.md) 的 Node 侧 analyzers 分工不同）。

红线（在 `entry.py` 中落实）：**不读本机凭证库**（密钥只从进程环境变量注入，由 [LLM 桥](root-2-llm-bridge.md) 提供）、**不让 FSoft 的打印污染协议流**（导入任何 codewiki 模块之前接管 stdout）。

> 说明：熔断异常类型 `ChannelBreakerTripped` 定义在本模块目录的 `channel_breaker.py`（见 `root_3` 中已登记的 `channel_breaker.py::ChannelBreaker`）；`entry.py` 在顶层导入它，因为 `except` 子句不参与延迟导入。

## 2. 架构总览

```mermaid
flowchart TB
    subgraph NODE["Node 侧（本模块之外）"]
        CLIENT["lib/engine/client.js::runEngine<br/>见 root/root_engine_client.md"]
        CONTRACT["lib/engine/contract.js<br/>见 root_2/root_2_contract.md"]
        BRIDGE["lib/engine/llm-bridge.js<br/>见 root_2/root_2_llm_bridge.md"]
    end

    subgraph PY["lib/engine/python/（本模块）"]
        ENTRY["entry.py<br/>main / handle_request<br/>协议守卫 / 进度桥 / 结果终态"]
        STAGE["stage_map.py<br/>五段 → 八段映射"]
        SRC["source_surface.py<br/>源码排除清单"]
        HIST["history_compaction.py<br/>历史压缩"]
        FULL["full_parallel_runtime.py<br/>全量并行运行时"]
        INC["fsoft_runtime.py<br/>增量并行与断点"]
        COVER["tree_coverage.py<br/>文件归属补齐"]
        SEARCH["search_index.py<br/>独立检索分析"]
        BREAKER["channel_breaker.py<br/>空产出熔断（root_3）"]
    end

    subgraph FSOFT["vendored FSoft 引擎（外部）"]
        GEN["CLIDocumentationGenerator"]
        UPD["IncrementalUpdater"]
        BACKEND["pydantic-ai backend"]
    end

    CLIENT -->|"stdin 一行 JSON"| ENTRY
    ENTRY -->|"stdout 协议行<br/>hello / progress / result"| CLIENT
    BRIDGE -->|"CODEWIKI_* 环境变量"| ENTRY
    ENTRY --> CONTRACT
    ENTRY --> STAGE
    ENTRY --> SRC
    ENTRY --> BREAKER
    ENTRY --> FULL
    ENTRY --> INC
    ENTRY --> GEN
    FULL --> GEN
    INC --> UPD
    INC --> COVER
    FULL --> BACKEND
    HIST -.->|"注入消息历史"| BACKEND
    SEARCH -.->|"独立进程，不进生成管线"| SRC
```

### 2.1 关键设计原则

- **薄入口**：`entry.py` 自称「不是算法实现」——依赖图、聚类、文章写作、增量 diff 全部由 FSoft 完成；入口只做协议转换、进度翻译、终态翻译与两条红线守卫。
- **旁路观察**：进度桥、详情探针、心跳都以「替换方法 / 加只读 handler / 挂线程」的方式实现，不改 FSoft 源码行为；观测失败一律吞掉，绝不能弄崩编译。
- **显式失败优于静默兜底**：源码锚点不匹配时运行时安装直接抛错；没有受管基线时断点不混用旧现场；分类异常按类型而非消息文本；读不到增量结局返回 `None` 而不是编造 `full`。
- **协议破坏以结构化失败表达**：协议层问题返回 `outcome=failed` + `error.code`，进程仍以 0 退出，让 Node 侧拿到可机读原因（与 `client.js` 的约定一致）。

## 3. 子模块总览

本模块按职责拆分为以下子模块，详细文档见对应页面：

| 子模块 | 核心组件 | 详细文档 |
|---|---|---|
| 协议入口与结果终态 | `entry.py::_ProtocolOnly`、`_popen_init_utf8`、`main` 及 `handle_request`、`action_generate`、`action_doctor` | [root_4_entry](root-4-entry.md) |
| 全量与增量并行运行时 | `full_parallel_runtime.py::_install_shared_tree_io`、`fsoft_runtime.py::run_leaf_agents` | [root_4_runtime](root-4-runtime.md) |
| 源码面、进度映射、历史压缩、文件归属与独立检索 | `source_surface.py::_gitmodules_paths`、`history_compaction.py::_is_full_read`、`search_index.py::main`、`tree_coverage.py::file_owner`、`stage_map.py::articles_percent` | [root_4_support](root-4-support.md) |

> 进度桥（`entry.py::bridge_progress`）的文档随 `stage_map.py` 一起并入 [root_4_support](root-4-support.md)；下表与第 7 节均按工具最终提交的文件名校准。

### 3.1 进度映射要点（内嵌摘要）

`stage_map.py` 是 Node 与 Python 唯一共享的**枚举口径**：`ENGINE_STAGES`（env / graph / cluster / articles / proofread / validate / index / baseline / commit）必须与 [契约模块](root-2-contract.md) 一致，并由测试双向对账。FSoft 的五段权重（0.40 / 0.20 / 0.30 / 0.05 / 0.05）映射为 graph / cluster / articles / validate / validate，整体进度上限刻意压在 `FSOFT_PROGRESS_CEILING = 90`%，余下 10% 留给 Node 侧收尾，避免「引擎 100% 但 wiki 还没索引/提交」的假完成。

- `map_stage(n)`：FSoft 阶段号 → 引擎阶段名，未知阶段归 `articles`（旁路观测不该因版本差异打断编译）。
- `percent_of(n, p)`：已完成阶段权重之和 + 当前阶段权重 × 阶段内进度，乘 90 并夹到 [0, 100]；不依赖 tracker 实例，便于测试与日志回放。
- `is_incremental(description)`：增量轮借用 `start_stage(2, "Incremental Update")` 的槽位，按 description 而非阶段号识别，否则 90 分钟写作会被显示成聚类、进度钉在 36%。
- `articles_percent(written, total)`：阶段 3 的 `update_stage` 全被 `if self.verbose:` 门控，阶段内进度恒为 0；真实篇数才是长跑段唯一进度事实，按「已写 / 预期」在 articles 区间内插值。

## 4. 核心数据流

### 4.1 一次生成 / 增量更新调用

```mermaid
sequenceDiagram
    participant N as Node client.js
    participant E as entry.py
    participant B as channel_breaker / runtimes
    participant F as FSoft adapter
    participant O as Node 面板

    N->>E: stdin: {requestId, action, repoPath, docsDir, ...}
    E->>E: 接管 stdout（_ProtocolOnly）；三条流钉成 UTF-8
    E->>O: hello {protocolVersion:1, engine:fsoft-native}
    E->>E: _model_config() 从环境变量读通道；组装 config
    E->>B: install_channel_breaker / install_full_runtime / install_incremental_runtime
    E->>F: CLIDocumentationGenerator(...).generate()
    loop 五段进度
        F->>E: start/update/complete_stage（被 bridge_progress 包裹）
        E->>O: progress {stage, percent, writtenCount, ...}
        Note over E: 心跳线程每 10s 补帧；详情探针拼「正在写 X」
    end
    F-->>E: job（或异常 / SystemExit / 熔断）
    E->>E: 分类异常、清点产物、读账本计数与用量
    E->>O: result {contractVersion:3, outcome, blockers, usage, ...}
    E-->>N: 进程退出码 0（语义以 result 行为准）
```

### 4.2 终态判定逻辑

- `done`：adapter 正常返回，重算 `written`，收集 `validate_generated_docs` 的缺页与账本里的失败调用；若 `blockers` 非空则降为 `partial`。
- `partial` 的四个来路：缺页/失败调用 blockers；缺页异常（`IncompleteGenerationError` 等）；模块失败 `RuntimeError`；崩溃或模型失败但已写出文章（`_salvage`）——已写文章照常交付，避免下一轮因无状态持久化而退回全量重跑。
- `failed`：一篇文章都没写出时的异常终态，或环境/协议检查失败（engine-missing / engine-deps / engine-model / engine-protocol）。
- `cancelled`：用户取消由 Node 侧杀进程树；入口侧 `cancel` 动作只回 `{cancelled: true}` 控制面应答，`KeyboardInterrupt` 兜底回 cancelled 终态。

`outcome` 与 `blockers` 的一致性由 [契约模块](root-2-contract.md) 的 `validateEngineResult` 校验（done 不得带 blockers、partial 必须有 blockers）。

## 5. 与系统其他模块的接口

| 对接对象 | 方向 | 说明 |
|---|---|---|
| [root/root_engine_client.md](root-engine-client.md) | 入 / 出 | stdin 请求由 `runEngine` 构造；stdout 协议行由它解析；取消经进程树直接杀进程 |
| [root_2/root_2_contract.md](root-2-contract.md) | 依赖 | `CONTRACT_VERSION = 3` 与 `ENGINE_STAGES` 必须与其保持同步；`updateOutcome` 只能取登记枚举 |
| [root_2/root_2_llm_bridge.md](root-2-llm-bridge.md) | 依赖 | 通过 `CODEWIKI_BASE_URL / API_KEY / MAIN_MODEL / CLUSTER_MODEL` 环境变量注入模型通道，密钥不落盘 |
| [root_2/root_2_native_run.md](root-2-native-run.md) | 依赖 | `nativeEnginePlan` 派生解释器进程；`setup-env.sh` 负责造闭合依赖环境（详见第 6 节） |
| [root_3 的 channel_breaker.py](root-3.md) | 依赖 | `ChannelBreakerTripped` 为 `BaseException` 子类，穿过引擎内部 `except Exception` 后必须在 `action_generate` 显式收口 |
| [root_5.md](root-5.md) | 旁路 | `search_index.py` 输出组件/调用图 JSON，供 Node 侧检索分析消费，不经过 Wiki 生成管线 |


## 6. 部署与环境约束

原生引擎的选项在 [`cordis.patch.yml`](cordis-patch-yml.md) 中声明：`nativeEngine`（默认 true）、`nativeEnginePython`（venv 解释器绝对路径，留空依次取 `DSH_CODEWIKI_PYTHON` / `python`）、`nativeEngineEntry`（默认 `lib/engine/python/entry.py`）、`nativeEngineTimeoutMs`（默认 180 分钟）、`moduleConcurrency`（1–8）。插件包清单                把 `lib/` 与 `tools/fsoft-engine/setup-env.sh` 一起打包，并要求 Node >= 24.9.0、Python 3.10+。

                                  在独立目录建 venv：按冻结快照 `--no-deps` 安装（避免依赖解析冲突），editable 安装 FSoft 源码，`pip check` 验证闭合，预下载 tree-sitter grammar，最后做 import 冒烟。`entry.py::action_doctor` 在运行时复核引擎版本与 `pip check`，环境不闭合时以 `engine-deps` 明确失败。

Windows 兼容性陷阱（`entry.py` 顶部集中处理）：stdin/stdout/stderr 钉成 UTF-8；给 `subprocess.Popen.__init__` 打补丁让 FSoft 内部的 `text=True` 子进程调用默认 UTF-8，避免中文仓库路径触发 `UnicodeDecodeError`。

## 7. 子模块文档入口

- [协议入口、请求处理与终态构造](root-4-entry.md)
- [全量并行、增量并行与断点续跑](root-4-runtime.md)
- [源码面、进度映射、历史压缩、文件归属与独立检索](root-4-support.md)

