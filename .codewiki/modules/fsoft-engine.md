---
title: fsoft-engine 模块概览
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
# fsoft-engine 模块概览

`fsoft-engine` 是 `Workspace_Search,_Quality,_and_Vendored_FSoft_Platform` 下的核心子模块，围绕 `dsh-codewiki` 所依赖的 FSoft Python 原生引擎，提供**可信环境构建、源码级优化验证、离线回归测试、运行期工作区检索以及编译终态记录**等能力。其核心目标可以概括为三点：环境可信、语义等价、结果诚实。

模块并不直接实现 CodeWiki 文章生成流水线，而是把 FSoft 原生引擎作为默认的静态分析后端，并通过 `vendor/fsoft-codewiki`（含性能修复的 vendored 源码）与 `.probe-fsoft/src`（上游参照快照）两份源码树，建立可复现的验证与运行基础设施。

## 模块定位与职责

| 关注点 | 说明 |
| --- | --- |
| 引擎环境可信 | 通过 `tools/fsoft-engine/setup-env.sh` 与冻结依赖清单，在仓库外构建不重解析的 Python venv，并预下载 tree-sitter grammar，避免运行期 `engine-deps` 或 grammar 缺失导致的隐性失败 |
| 优化等价性验证 | 用双源码树对比探针检查依赖图在组件级、调用点级与叶子节点级是否等价，并度量扫描增长指数与并行可行性 |
| 行为回归与元验证 | 以最小用例逐项比对 vendored 分析器与上游快照的组件和调用关系，并通过定点变异确认断言本身具有区分力 |
| 本地搜索与引用读取 | 提供 `codewiki_search` 与 `codewiki_read`，维护 SQLite/FTS5 索引，支持结构化符号检索、调用图个性化、分页游标以及带哈希校验的引用读取 |
| 终态裁决与可复盘性 | 通过 `lib/update-record.js` 把 `ChangeSet`、`UpdatePlan` 与逐篇结果收敛为版本化 JSON，判定 `done`、`partial`、`failed`、`cancelled`，并明确是否可推进编译基线 |
| 分发契约 | `package.json` 声明运行环境、依赖白名单、cordis 补丁与随包发布的脚本清单，确保安装形态与离线环境构建入口一致 |

## 架构与依赖关系

```mermaid
flowchart TB
  subgraph ENV["可信环境与源码基线"]
    SETUP["setup-env.sh 环境构建"]
    LOCK["locked-requirements.txt / constraints.txt"]
    VENDOR["vendor/fsoft-codewiki 修复后源码"]
    BASE[".probe-fsoft/src 上游参照快照"]
    PKG["package.json 分发清单"]
    LOCK -->|"冻结快照"| SETUP
    SETUP --> VENDOR
    SETUP --> BASE
    PKG --> SETUP
  end

  subgraph VERIFY["离线验证资产"]
    PROBES["图性能与正确性探针"]
    REG["vendored 行为回归"]
    MUT["定点变异元验证"]
    FIX["中文空格 fixture"]
    MUT -->|"变异后运行"| REG
    PROBES -->|"等价性与性能结论"| VENDOR
    REG -->|"逐项比对"| BASE
    REG --> VENDOR
    FIX --> REG
  end

  subgraph RUNTIME["运行期能力"]
    SEARCH["本地搜索与引用读取"]
    REC["更新记录与终态裁决"]
    ANALYZER["结构分析入口"]
    INDEX["index.sqlite 索引"]
    ANALYZER --> SEARCH
    SEARCH --> INDEX
    REC -->|"outcome 与 blockers"| HOSTUI["宿主 UI 与作业汇总"]
  end

  subgraph ENGINE["FSoft 原生引擎"]
    BUILDER["DependencyGraphBuilder"]
    ANALYZERS["analyzers 多语言分析器"]
    BUILDER --> ANALYZERS
  end

  SETUP --> ENGINE
  PROBES -->|"直接调用依赖图构建"| BUILDER
  REG -->|"直接调用分析器入口"| ANALYZERS
  VENDOR -->|"运行期分析后端"| ENGINE
  ANALYZER -->|"调用入口与结构输出"| ENGINE
  ENGINE -->|"组件与调用关系"| SEARCH
  ENGINE -->|"编译产物与质量信息"| REC
```

上图中，验证资产与运行期能力共享同一套环境与源码约定：所有 Python 脚本都要求目标目录包含 `codewiki/` 包，双源码树对比通过独立子进程加载各自源码，避免 `sys.modules` 缓存导致“两侧实际跑同一实现”的空真结论。

## 子模块与核心文档

| 子模块 | 职责摘要 | 文档 |
| --- | --- | --- |
| 图性能与正确性探针 | `probe-graph-patch.py`、`probe-graph-callsites.py`、`probe-graph-scan-scaling.py`、`probe-graph-timing.py`、`probe-graph-parallel.py`，覆盖组件级与调用点级等价性、增长指数、真实仓库耗时归因与并行收益测量 | [fsoft-engine_graph_probes](fsoft-engine-graph-probes.md) |
| vendored 回归验证 | `probe-no-llm-graph.py` 验证无模型依赖图链路，`test-vendored-analyzers.py` 比对 14 条行为用例，`verify-vendored-analyzers.py` 以 6 条定点变异验证断言区分力 | [fsoft-engine_vendored_regression](fsoft-engine-vendored-regression.md) |
| 本地工作区搜索与引用读取 | `WorkspaceIndex` 维护 SQLite/FTS5 索引，`createSearchTools` 注册 `codewiki_search` 与 `codewiki_read`，提供确定性回退、分页游标、上下文个性化与哈希校验引用 | [fsoft-engine_search](fsoft-engine-search.md) |
| 更新记录与打包环境 | `lib/update-record.js` 负责终态裁决与记录落盘，`package.json` 定义分发清单，`setup-env.sh` 构建可复现的原生引擎 venv | [fsoft-engine_update_record_and_packaging](fsoft-engine-update-record-and-packaging.md) |

## 关键设计约定

- **双源码树对比必须真实不同**：探针在给出“零差异”结论前会校验两份源码中的关键分析器文件内容确实不同，否则以环境错误退出，防止测试空真。
- **子进程隔离实现版本切换**：由于 Python 模块加载后会被缓存，跨源码树比较始终通过独立解释器执行单次采集，再由父进程汇总比对。
- **结果约定统一**：验证脚本普遍以 `stdout` 的机器可读 JSON 加退出码表达结论，便于人工排查和 CI 流水线消费。
- **搜索不伪装完整性**：当索引超时、存在截断大文件或查询范围未覆盖时，`codewiki_search` 回退到宿主原生 `grep` 并显式标注覆盖状态，避免把局部的过时结果当作完整结果返回。
- **终态裁决保持严格**：更新记录只有在所有变化已消化、不存在缺页、逐篇失败、未归属变更或质量问题等阻塞时才可推进编译基线，防止未消化变化在下一轮静默丢失。
- **环境不闭合则显式失败**：依赖安装采用冻结快照落盘与 `pip check` 反向验证，不通过解释器启发式搜索掩盖环境问题。

## 与其他模块的关系

`fsoft-engine` 向下为 [CodeWiki_Generation_Engine_Pipeline](codewiki-generation-engine-pipeline.md) 提供可信的原生引擎环境与静态依赖图能力，向上支撑 [Extension_UI,_Command_Controller,_and_Host_Integration](extension-ui-command-controller-and-host-integration.md) 中的工具注册、面板展示与作业汇总。图探针的结论、vendored 回归的语义基线以及环境构建脚本共同构成轻量化的质量门禁，使 FSoft 引擎的源码化优化、运行期搜索和编译终态记录处于一套可验证、可复现的工程闭环之中。