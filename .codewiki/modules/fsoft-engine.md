---
title: fsoft-engine
type: module
source_files:
  - lib/search/store.js
  - lib/search/tools.js
  - lib/update-record.js
  - package.json
  - tools/fsoft-engine/setup-env.sh
  - tools/fsoft-engine/fixtures/中文 空格 fixture/scripts/run.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/core/engine.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/handler.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/task.ts
  - tools/fsoft-engine/probe-graph-callsites.py
  - tools/fsoft-engine/probe-graph-parallel.py
  - tools/fsoft-engine/probe-graph-patch.py
  - tools/fsoft-engine/probe-graph-scan-scaling.py
  - tools/fsoft-engine/probe-graph-timing.py
  - tools/fsoft-engine/probe-no-llm-graph.py
  - tools/fsoft-engine/test-vendored-analyzers.py
  - tools/fsoft-engine/verify-vendored-analyzers.py
  - lib/engine/python/fsoft_runtime.py
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine.md
---
## 模块定位与用途

`fsoft-engine` 围绕 FSoft 原生引擎在插件中的落地，汇聚四类能力：可信环境构建与打包、内置 FSoft 分析器离线回归、依赖图性能与正确性探针、工作区检索与引用读取。其共同目标是在不调用模型或不需要 API Key 的离线验证路径上，确认 `vendor/fsoft-codewiki` 与上游快照 `.probe-fsoft/src` 的语义等价与性能收益，并在运行期提供新鲜度可校验的 `codewiki_search` / `codewiki_read`、诚实的编译终态与可复现的 Python 环境。

该模块衔接 [CodeWiki 生成管线](codewiki-generation-engine-pipeline.md) 与 [宿主集成](extension-ui-command-controller-and-host-integration.md)：前者依赖 FSoft 依赖图与文章生成链路，后者负责工具注册、面板展示与原生引擎调度。

## 总体架构

```mermaid
flowchart TB
  subgraph ENV["环境与分发"]
    SETUP["tools/fsoft-engine/setup-env.sh"]
    LOCK["locked-requirements.txt / constraints.txt"]
    VENDOR["vendor/fsoft-codewiki"]
    BASE[".probe-fsoft/src"]
    PKG["package.json"]
    UR["lib/update-record.js"]
    SETUP -->|"按冻结快照安装"| VENDOR
    SETUP -->|"提供对照基线"| BASE
    LOCK -.->|"约束"| SETUP
  end

  subgraph VERIFY["离线验证与性能探针"]
    REG["fsoft-engine_vendored_regression"]
    PROBE["fsoft-engine_graph_probes"]
    JSON["stdout JSON 与退出码"]
    REG --> JSON
    PROBE --> JSON
  end

  subgraph RUNTIME["运行期检索与引用读取"]
    SEARCH["fsoft-engine_search"]
    IDX["WorkspaceIndex / index.sqlite"]
    TOOLS["codewiki_search / codewiki_read"]
    SEARCH --> IDX
    SEARCH --> TOOLS
  end

  subgraph HOST["宿主与编译管线"]
    EXT["Extension_UI,_Command_Controller,_and_Host_Integration"]
    PIPE["CodeWiki_Generation_Engine_Pipeline"]
  end

  PKG -->|"files 白名单与 cordis.patch.yml"| EXT
  UR -->|"outcome、blockers、canAdvanceBaseline"| EXT
  SETUP -->|"独立 venv 与 tree-sitter grammar"| PIPE
  REG -->|"阶段 1A、14 条用例、6 条变异"| VENDOR
  REG -->|"参照"| BASE
  PROBE -->|"组件级、调用点级、复杂度、耗时与并行"| VENDOR
  PROBE -->|"基线对比"| BASE
  REG -->|"单元级语义基线"| PROBE
  SEARCH -->|"消费结构分析产物"| VENDOR
  SEARCH -->|"原生回退"| EXT
  PROBE -->|"验证依赖图阶段"| PIPE
```

## 离线验证闭环

```mermaid
sequenceDiagram
  participant M as "维护者 / CI"
  participant S as "setup-env.sh"
  participant R as "fsoft-engine_vendored_regression"
  participant G as "fsoft-engine_graph_probes"
  participant E as "两份 codewiki 源码树"

  M->>S: "创建仓库外 venv，安装冻结快照并预下载 tree-sitter grammar"
  S-->>M: "pip check 与 import 冒烟通过"
  M->>R: "运行 probe-no-llm-graph.py、test-vendored-analyzers.py、verify-vendored-analyzers.py"
  R->>E: "校验 R1–R5、14 条最小用例与 6 条定点变异"
  R-->>M: "JSON 报告与退出码"
  M->>G: "运行 probe-graph-patch.py、probe-graph-callsites.py 与性能探针"
  G->>E: "子进程隔离比对 components、dependsOn、relationships 与耗时"
  G-->>M: "C1–C5、加速比、增长指数 k 与耗时归因"
```

## 核心组件与文档索引

| 文档 | 用途 | 关键实现 |
|---|---|---|
| [图性能与正确性探针套件](fsoft-engine-graph-probes.md) | 以 `vendor/fsoft-codewiki` 与 `.probe-fsoft/src` 两份源码树为核心，检查组件级和调用点级等价性，并测量扫描复杂度、真实仓库耗时与并行收益 | `probe-graph-patch.py`、`probe-graph-callsites.py`、`probe-graph-scan-scaling.py`、`probe-graph-timing.py`、`probe-graph-parallel.py` |
| [本地工作区搜索与引用读取子系统](fsoft-engine-search.md) | 注册 `codewiki_search` 与 `codewiki_read`，维护 `WorkspaceIndex` 与 `index.sqlite`，提供个性化排序、有界分页、哈希 `ref` 校验和原生 `grep` 回退 | `lib/search/store.js`、`lib/search/tools.js`、`lib/search/refs.js`、`lib/search/rank.js`、`lib/search/cursor.js` |
| [更新记录、终态裁决与原生引擎打包环境](fsoft-engine-update-record-and-packaging.md) | 产出版本化更新记录，判定 `done` / `partial` / `failed` / `cancelled` 与 `canAdvanceBaseline`，声明 npm 发布清单并构建可信 venv | `lib/update-record.js`、`package.json`、`tools/fsoft-engine/setup-env.sh` |
| [内置 FSoft 回归验证套件](fsoft-engine-vendored-regression.md) | 无模型验收依赖图链路，以上游快照为参照验证 14 条最小用例，并用 6 条定点变异确认断言有效 | `probe-no-llm-graph.py`、`test-vendored-analyzers.py`、`verify-vendored-analyzers.py`、`fixtures/中文 空格 fixture` |

## 边界与不变量

- 离线验证与探针不调用模型，结果以 JSON 输出到 `stdout` 并通过退出码表达结论；双源码树脚本使用子进程隔离，并先校验关键文件内容不同，避免空真结论。
- `codewiki_search` 在索引未就绪、大文件截断或范围覆盖不足时回退原生 `grep` 或抛出明确错误码；命中 `ref` 与文件 SHA-256 绑定，读取前复核以防陈旧结果。
- `judgeOutcome` 将缺页、逐篇失败、未归属变更、质量问题、索引失败和额外硬阻塞写入 `blockers`，只有满足基线判据才允许 `canAdvanceBaseline`。
- `setup-env.sh` 以 `--no-deps -c constraints.txt -r locked-requirements.txt` 复制冻结快照，随后 `-e` 安装引擎源码、`pip check` 并预下载 7 种 tree-sitter grammar，保证离线机器首次编译不因 `GrammarUnavailableError` 失败。