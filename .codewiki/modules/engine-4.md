---
title: engine_4：原生引擎薄入口、产物校验与运行时补丁
type: module
source_files:
  - lib/engine/output.js
  - lib/engine/process-tree.js
  - lib/engine/proofread.js
  - lib/engine/python/channel_breaker.py
  - lib/engine/python/entry.py
  - lib/engine/python/fsoft_runtime.py
tags: []
generated_by: fsoft-native
fsoft_page: CodeWiki_Generation_Engine_Pipeline/engine_4.md
---
# engine_4：原生引擎薄入口、产物校验与运行时补丁

`engine_4` 是 `CodeWiki_Generation_Engine_Pipeline` 流水线的第四段，覆盖 FSoft 原生引擎从**进程启动与协议对话**到**产物自洽性校验、死链校对、受管进程树终止**的完整边界层。它自身不实现依赖图分析、模块聚类或文章写作算法——这些由 vendored 的 FSoft `CLIDocumentationGenerator` 完成；本模块负责的是把上游引擎安全地嵌入 DSH 插件的写集封闭、契约终态与额度安全体系之中。

六个核心文件分属两侧：

- **Node 侧（阶段 2 产物层与生命周期）**：`lib/engine/output.js`、`lib/engine/proofread.js`、`lib/engine/process-tree.js`
- **Python 侧（stdin/stdout JSON-lines 协议入口与运行时补丁）**：`lib/engine/python/entry.py`、`lib/engine/python/channel_breaker.py`、`lib/engine/python/fsoft_runtime.py`

运行环境由 `tools/fsoft-engine/setup-env.sh` 在独立 venv 中按冻结快照安装（`--no-deps` + `pip check` + import 冒烟，并预下载 tree-sitter grammar），打包与宿主补丁配置见 `package.json` 与 `cordis.patch.yml`。

## 架构总览

```mermaid
flowchart TB
  subgraph Node["Node 侧：调度与产物边界"]
    RUN["lib/engine/client.js::runEngine<br/>协议读写与超时/静默裁决"]
    PT["lib/engine/process-tree.js<br/>isAlive / terminateProcessTree"]
    OUT["lib/engine/output.js<br/>collectOutput / validateOutput / pageAliases"]
    MAP["lib/engine/mapping.js<br/>mapFsoftOutput / findMissingModuleDocs"]
    PRF["lib/engine/proofread.js<br/>proofreadPages / deadLinkSources"]
    GATE["lib/engine/quality-gate.js<br/>gateNativeOutput"]
    LINK["lib/engine/wiki-links.js<br/>scanPageLinks / isExternalTarget"]
    ART["lib/article-contract.js::stripCode"]
    GIT["lib/git-paths.js::toPosix"]
  end

  subgraph Bridge["Node 侧：模型通道"]
    LLM["lib/engine/llm-bridge.js::startLlmBridge<br/>空产出熔断与阶段档位"]
  end

  subgraph Py["Python 侧：entry.py 薄入口与补丁"]
    ENT["lib/engine/python/entry.py<br/>main / handle_request / action_generate / bridge_progress"]
    CB["lib/engine/python/channel_breaker.py<br/>ChannelBreaker / install"]
    FSR["lib/engine/python/fsoft_runtime.py<br/>run_leaf_agents / install_incremental_runtime"]
    STG["lib/engine/python/stage_map.py"]
    HCOMP["lib/engine/python/history_compaction.py"]
    FPR["lib/engine/python/full_parallel_runtime.py"]
    TCOV["lib/engine/python/tree_coverage.py"]
  end

  subgraph FSoft["vendored FSoft 引擎"]
    ADAPTER["CLIDocumentationGenerator"]
    INC["IncrementalUpdater"]
  end

  RUN -->|"spawn JSON-lines 请求"| ENT
  RUN -->|"取消/超时/静默时杀进程树"| PT
  ENT -->|"hello / progress / result"| RUN
  ENT -->|"调用前安装补丁"| CB
  ENT -->|"update 轮安装 Step 5"| FSR
  ENT -->|"五段进度翻译"| STG
  CB --> HCOMP
  FSR --> FPR
  FSR --> TCOV
  ENT --> ADAPTER
  ADAPTER --> INC
  CB -->|"GuardedModel / guarded_call_llm"| ADAPTER
  FSR -->|"替换 IncrementalUpdater._run Step 5"| INC
  ADAPTER -->|"模型请求"| LLM
  LLM -->|"400 empty_response_breaker"| CB
  OUT --> MAP
  OUT --> ART
  OUT --> GIT
  OUT -->|"problems / collected"| GATE
  PRF -->|"读 docs 改写跨页链接"| GATE
  PRF --> LINK
  PRF --> ART
```

## 端到端数据流

```mermaid
sequenceDiagram
  participant N as client.js::runEngine
  participant E as entry.py::main
  participant B as channel_breaker.py
  participant F as FSoft CLIDocumentationGenerator
  participant L as llm-bridge.js
  participant O as output.js / quality-gate.js
  participant P as proofread.js

  N->>E: spawn + 一行 JSON（requestId/action/payload）
  E-->>N: hello
  E->>B: install(emptyStreakLimit, historyCompactionKeep)
  E->>F: bridge_progress 后 adapter.generate()
  loop 每个阶段与心跳（10s）
    F-->>E: ProgressTracker 回调
    E-->>N: progress（contractVersion/阶段/百分比/writtenCount）
  end
  F->>L: /v1/chat/completions（占位 key）
  alt 连续空产出或上游持续失败
    L-->>F: 400 empty_response_breaker
    B-->>E: ChannelBreakerTripped(BaseException)
    E-->>N: result(partial, model-channel-tripped, 真实 usage)
  else 正常产出
    L-->>F: 正文 / tool-call
    F-->>E: job / UpdateRecord
  end
  E-->>N: result(done | partial | failed | cancelled)
  N->>O: validateOutput / gateNativeOutput（读 docs 目录）
  O-->>P: dead-link 源页清单
  P->>P: 校对正文并重写失效链接
  P-->>O: 校对后重新过质量门
  N->>N: 超时/静默/取消时 terminateProcessTree(pid)
```

## 子模块总览

| 子模块文档 | 覆盖文件 | 职责概要 |
| --- | --- | --- |
| [产物校验、链接校对与受管进程树终止](engine-4-output-validation.md) | `lib/engine/output.js`、`lib/engine/proofread.js`、`lib/engine/process-tree.js` | 产物读取与自洽性校验、页名别名、跨页死链校对、受管进程树终止 |
| [FSoft 原生引擎 JSON-lines 薄入口](engine-4-entry-protocol.md) | `lib/engine/python/entry.py` | JSON-lines 协议守卫、UTF-8 边界、doctor/generate/update/cancel 动作、进度桥接与心跳、异常到契约终态的翻译 |
| [模型通道熔断与增量叶子并行补丁](engine-4-runtime-patches.md) | `lib/engine/python/channel_breaker.py`、`lib/engine/python/fsoft_runtime.py` | 模型通道空产出熔断与历史压缩、增量 Step 5 隔离并行与叶子级断点 |

## 与其他模块的关系

- 上游调度与协议契约：[engine.md](engine.md)（`runEngine`、`apply-plan.js`）、[engine_2.md](engine-2.md)（`contract.js`、`llm-bridge.js`、`mapping.js`）、[engine_3.md](engine-3.md)（`native-run.js`、`native-state.js`、`openai-bridge.js`）。
- 下游质量门、搜索与 vendored 平台：[engine_5.md](engine-5.md)（`quality-gate.js`、`wiki-links.js`、`stage_map.py`、`full_parallel_runtime.py`、`tree_coverage.py`、`history_compaction.py`、`workspace-snapshot.js`）。
- 宿主扩展 UI 与命令控制：[Extension_UI,_Command_Controller,_and_Host_Integration.md](extension-ui-command-controller-and-host-integration.md)（进度帧的消费者、取消信号来源）。

## 关键设计红线

1. **协议流纯净**：`entry.py` 在导入任何 `codewiki` 模块之前替换 `sys.stdout` 为 `_ProtocolOnly`，FSoft 的 `print`/`click.secho` 全部改道 stderr；协议行统一由 `emit()` 在 `_EMIT_LOCK` 下整行写出。
2. **不读本机凭证**：模型通道只来自进程环境变量 `CODEWIKI_BASE_URL` / `CODEWIKI_API_KEY` / `CODEWIKI_MAIN_MODEL` / `CODEWIKI_CLUSTER_MODEL`，绕过 `ConfigManager` 的 `~/.codewiki/config.json` 与 keyring。
3. **校验不降级**：`output.js` 只判断「产物自身是否自洽」，不重算聚类、不改写正文、不臆造 `source_files`，也不把 problem 降级成 warning；缺页就是缺页，上层据此判 `partial`。
4. **校对只修正文**：`proofread.js` 只修「指向不存在页面的跨页链接」，校对后的正文必须重新过质量门，绝不在渲染期或终态豁免缺页/死链。
5. **取消必须连根拔起**：`process-tree.js` 终止整棵子进程树（Windows `taskkill /T /F`，POSIX `SIGTERM -pid` → `SIGKILL -pid`），避免 Python 派生的孙进程继续消耗额度。
6. **熔断用 `BaseException`**：`ChannelBreakerTripped` 继承 `BaseException` 以穿过引擎里的 `except Exception` 吞异常路径，保证空产出故障成为整轮终态而不是「这一页无需改动」。
