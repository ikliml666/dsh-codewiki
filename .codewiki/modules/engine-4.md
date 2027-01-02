---
title: engine_4：原生引擎运行期护栏与产物校验层
type: module
source_files:
  - lib/engine/output.js
  - lib/engine/process-tree.js
  - lib/engine/proofread.js
  - lib/engine/python/channel_breaker.py
  - lib/engine/python/context_budget.py
  - lib/engine/python/entry.py
  - lib/engine/python/fsoft_runtime.py
  - lib/engine/python/leaf_progress_guard.py
tags: []
generated_by: fsoft-native
fsoft_page: CodeWiki_Generation_Engine_Pipeline/engine_4.md
---
# engine_4：原生引擎运行期护栏与产物校验层

`engine_4` 是原生 FSoft 引擎链路中最贴近「引擎进程」与「引擎产物」的一层。它**不产出任何知识**——依赖图、聚类、文章写作、增量 diff 全部由 vendored 上游引擎（`CLIDocumentationGenerator`）完成；本模块只承担四类末端职责：

1. **产物校验与自愈（Node 侧）**：把引擎输出的 docs 目录读成可证伪的事实，给出机读的 `problems`，并当场修掉指向不存在页面的跨页死链；
2. **进程树治理（Node 侧）**：取消任务时真正杀掉整棵进程树，避免孙进程变孤儿继续烧 token；
3. **协议入口与运行时熔断（Python 侧）**：JSON-lines 薄入口把上游五段进度翻译成引擎契约八段，并在进程内安装模型通道熔断、会话历史预算裁剪；
4. **增量编辑的持久化与护栏（Python 侧）**：跨任务的叶子断点仓库与无净进展熔断，保护已完成成果不丢失、失控编辑循环不被无限烧钱。

## 架构总览

```mermaid
flowchart TB
    subgraph Host["宿主与上游编排"]
        CL["client.js runEngine"]
        NR["native-run / 状态水合"]
    end

    subgraph E4["engine_4 模块"]
        subgraph NodeSide["Node 侧 · engine_4_engine"]
            OUT["output.js 产物校验"]
            PRF["proofread.js 死链校对"]
            PT["process-tree.js 进程树终止"]
        end
        subgraph PySide["Python 引擎进程内"]
            ENTRY["python/entry.py 协议入口"]
            CB["channel_breaker.py 模型通道熔断"]
            CBI["context_budget.py 会话历史预算"]
            RT["fsoft_runtime.py 断点仓库与锁"]
            LPG["leaf_progress_guard.py 叶子无净进展熔断"]
        end
    end

    subgraph Ext["外部依赖与下游"]
        FSOFT["vendor FSoft CLIDocumentationGenerator"]
        BRIDGE["llm-bridge.js loopback 桥"]
        QG["engine_5 quality-gate.js"]
    end

    NR --> CL
    CL -->|"JSON 行请求"| ENTRY
    ENTRY -->|"progress / 心跳 / result"| CL
    CL --> PT
    PT -->|"取消时杀整树"| ENTRY
    ENTRY --> CB
    ENTRY --> CBI
    ENTRY --> RT
    ENTRY --> LPG
    RT --> FSOFT
    LPG --> FSOFT
    CB --> BRIDGE
    CBI --> FSOFT
    CL --> OUT
    OUT -->|"problems"| QG
    PRF -->|"改写 docsDir 内的页"| OUT
    QG -.->|"dead-link 缺陷"| PRF
```

两条子链路的边界很清晰：**Node 侧只读判产物，Python 侧只守引擎进程**，两侧通过 JSON-lines 协议与「同源同值的阈值 / 契约版本」对齐。

## 核心组件

| 子页 | 覆盖范围 |
| --- | --- |
| [engine_4_engine](engine-4-engine.md) | Node 侧产物校验层（`output.js`、`proofread.js`、`process-tree.js`）与 Python 原生引擎入口（`entry.py`、`channel_breaker.py`、`context_budget.py`） |
| [engine_4_engine_2](engine-4-engine-2.md) | Python 引擎护栏层：跨任务断点存储锁（`fsoft_runtime.py`）与叶子无净进展熔断（`leaf_progress_guard.py`） |

### Node 侧要点

- **`output.js`**：`collectOutput` 永不抛错，读取失败、JSON 损坏一律变成 `problems`；`validateOutput` 用冻结的 `OUTPUT_PROBLEM_KINDS` 枚举产出可机读结论（缺入口页、空正文、未映射页、缺文章、`source_files` 不存在、死链），上层按 `kind` 分派而非匹配文案。死链判定承认引擎原始页名、落地页名、根页别名三种合法写法，`pageAliases` 仅在唯一命中时给出别名。
- **`proofread.js`**：用模型修正指向不存在页面的跨页链接，但**只改正文不改判据**——改写后的产物仍需重新过质量门；单轮最多 6 篇，frontmatter 丢失或失效链接数未减少则拒绝写回。
- **`process-tree.js`**：Windows 走 `taskkill /T /F`，POSIX 先 `SIGTERM` 整个进程组再 `SIGKILL`；返回的 `ok=false` 表示根进程仍存活，调用方必须据此报错。

### Python 侧要点

- **`entry.py`**：导入上游模块之前就接管 `sys.stdout`（`_ProtocolOnly`）并把协议行串行写出，保证上游打印不会污染协议流；打补丁固定 UTF-8（含 `subprocess` text 模式）；只用环境变量构造模型配置、不读本机凭证库；缺进度帧的长时间阶段由每 10 秒一次的心跳区分「慢」与「僵死」。
- **`channel_breaker.py`**：在 `Model.request` 统计空产出（衰减计数而非清零），达到阈值抛出继承 `BaseException` 的 `ChannelBreakerTripped` 以穿透引擎内大量 `except Exception`；桥侧熔断返回 HTTP 400 而非 503，避免 SDK 重试与 fallback 三重放大。
- **`context_budget.py`**：对单叶会话历史做原位替换式裁剪（保留 `tool_call_id` 配对），先瘦身旧工具参数与旧工具返回，再按 token 预算逐档压缩，不动磁盘文件内容。
- **`fsoft_runtime.py`**：断点仓库固定在 `<repo>/.codewiki/temp/dsh-leaf-checkpoint/`（而非每个 job 都变的 `docsDir`），以 `graph_hash` + `last_compiled_commit` 双校验决定是否续跑；锁文件刻意放在断点目录/锁目录之外，避免 `clear_store` 删除 inode 导致锁失效；逐叶落盘、失败叶子回滚且不写进度，下次自动重试。
- **`leaf_progress_guard.py`**：把守卫下沉到 `str_replace_editor` 工具出口，三条判据（写集状态签名振荡、同文件 `undo_edit` 过多、同文件反复 `create`）命中即抛 `LeafProgressTripped`；状态未变的失败写命令不计入任何判据。

## 关键不变量

- **协议流单写入点**：所有 Python 侧输出必须经 `emit()`，上游打印一律改道 stderr。
- **阈值同源同值**：`emptyStreakLimit`、`leafNoProgressLimit`、`CONTRACT_VERSION`、`ENGINE_STAGES` 由 Node 侧下发或与 `lib/engine/contract.js` 双向对账，缺项应显式失败而非回退本地默认值。
- **观测层永不致命**：细节探针、心跳、文件指纹统计的异常都被吞掉并留日志，但被掩盖的产物问题必须由校验层如实上报。
- **`BaseException` 是熔断与守卫的传声通道**：它们必须穿透 `except Exception`，并在 `entry.py` / `_run_leaf_once` / `tapped_run` 中显式收口，否则会撕掉协议流。
- **判据禁止静默放宽**：缺页、死链不得从 problem 降级为 warning；已写文章时失败降级为 `partial` 交付，一篇未写仍是 `failed`。

## 相关文档

- 子模块：[engine_4_engine](engine-4-engine.md)、[engine_4_engine_2](engine-4-engine-2.md)
- 协议驱动与契约校验：`engine`、`engine_protocol_client`、`engine_2`
- 原生运行编排与模型桥：`engine_3`、`engine_3_native_run`、`engine_3_openai_bridge`
- 下游质量门与搜索：`engine_5`、`engine_5_quality_gate`、`engine_5_python_runtime`
- 宿主集成与打包：`Extension_UI,_Command_Controller,_and_Host_Integration`