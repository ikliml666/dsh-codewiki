---
title: engine_5：工作区检索、原生产物采用门与作业持久化底座
type: module
source_files:
  - lib/engine/python/full_parallel_runtime.py
  - lib/engine/python/history_compaction.py
  - lib/engine/python/search_index.py
  - lib/engine/python/source_surface.py
  - lib/engine/python/stage_map.py
  - lib/engine/python/tree_coverage.py
  - lib/engine/quality-gate.js
  - lib/engine/techdocs.js
  - lib/engine/wiki-links.js
  - lib/engine/workspace-snapshot.js
  - lib/git-paths.js
  - lib/job-logs.js
  - lib/job-store.js
  - lib/search/analyzer.js
  - lib/search/cursor.js
  - lib/search/rank.js
  - lib/search/refs.js
  - lib/search/signals.js
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5.md
---
# engine_5：工作区检索、原生产物采用门与作业持久化底座

## 简介与定位

`engine_5` 是 `Workspace_Search,_Quality,_and_Vendored_FSoft_Platform` 下的第五个引擎分片，汇集了插件 `@ikliml666/dsh-codewiki`（见 `package.json`）中三类既相互独立、又共同支撑原生 FSoft 引擎通道的基础设施：

1. **Python 运行时适配层**：对上游 `FSoft-AI4Code/CodeWiki` 引擎做受控增强而不改其协议——全量模块并行调度、`module_tree.json` 并发读写、agentic 历史压缩、源码分析面排除清单、五段进度到八段契约的映射、未归属文件补齐，以及只读源码的独立检索分析入口。
2. **原生产物采用门与提交对齐层**：在引擎交回 docs 树之后、写入 `.codewiki/` 与 `CodeWiki.md` 之前，把「产物自洽 / 目标格式契约 / 基线可推进性」合成机读裁决；同时负责跨页链接改写与扫描、TechDocs 站点回读、未提交工作区快照，以及 git 路径与作业日志等观测/基础工具。
3. **工作区检索引擎**：基于 SQLite FTS5（trigram + unicode61）与 FSoft 依赖图的本地代码/ wiki 检索，包含异步结构分析、分页游标、图个性化与 RRF 融合、内容哈希防抖的搜索引用，以及 agent 上下文信号。

本分片在前序分片的基础上工作：协议入口与 Python 子进程桥见 [CodeWiki_Generation_Engine_Pipeline/engine_4.md](engine-4.md)，契约校验与进度映射的 Node 侧见 [CodeWiki_Generation_Engine_Pipeline/engine_2.md](engine-2.md)，原生运行与 OpenAI 桥见 [CodeWiki_Generation_Engine_Pipeline/engine_3.md](engine-3.md)，落地器与计划应用见 [CodeWiki_Generation_Engine_Pipeline/engine.md](engine.md)。宿主侧作业服务 `createJobService` 与面板集成见 [Extension_UI,_Command_Controller,_and_Host_Integration.md](extension-ui-command-controller-and-host-integration.md)，其余检索存储、状态与 vendored 探针见 [fsoft-engine.md](fsoft-engine.md)。

## 架构总览

```mermaid
flowchart TB
  subgraph Host["宿主与面板"]
    JOB["index.js: createJobService / tickNative"]
    UI["Extension_UI,_Command_Controller,_and_Host_Integration"]
  end

  subgraph PyAdapt["Python 运行时适配层"]
    SRCFACE["source_surface.py<br/>源码排除清单"]
    PARALLEL["full_parallel_runtime.py<br/>全量模块并行 + module_tree 合并"]
    COMPACT["history_compaction.py<br/>整篇读历史压缩"]
    STAGEMAP["stage_map.py<br/>五段 → 八段映射"]
    TREECOV["tree_coverage.py<br/>未归属文件补挂"]
    SEARCHIDX["search_index.py<br/>只读检索分析入口"]
  end

  subgraph Gate["原生产物采用门与提交对齐"]
    QG["quality-gate.js<br/>gateNativeOutput / assessBaseline"]
    WIKILINKS["wiki-links.js<br/>scanPageLinks / isExternalTarget"]
    SNAPSHOT["workspace-snapshot.js<br/>createWorkspaceSnapshot"]
    TECHDOCS["techdocs.js<br/>captureSite"]
    GITPATHS["git-paths.js<br/>decodeGitPath / toPosix"]
    LOGS["job-logs.js<br/>appendLog / readLogTail"]
    STORE["job-store.js<br/>createJobsStore / loadForIdempotency"]
  end

  subgraph Search["工作区检索引擎"]
    ANALYZER["analyzer.js<br/>analyzeWorkspace"]
    CURSOR["cursor.js<br/>cursorPage"]
    RANK["rank.js<br/>graphPersonalization / rrfFuse"]
    REFS["refs.js<br/>encodeSearchRef / resolveSearchRef"]
    SIGNALS["signals.js<br/>createContextSignals"]
    WINDEX["WorkspaceIndex (fsoft-engine.md)"]
  end

  UI --> JOB
  JOB --> STORE
  JOB --> LOGS
  JOB --> QG
  JOB --> SNAPSHOT
  JOB --> TECHDOCS
  JOB --> ANALYZER

  QG --> WIKILINKS
  QG --> GITPATHS
  QG --> SNAPSHOT
  ANALYZER --> SEARCHIDX
  SEARCHIDX --> SRCFACE
  PARALLEL --> STAGEMAP
  PARALLEL --> TREECOV
  COMPACT --> STAGEMAP
  ANALYZER --> WINDEX
  WINDEX --> CURSOR
  WINDEX --> RANK
  WINDEX --> REFS
  WINDEX --> SIGNALS
```

## 子模块详解

本分片按职责拆分为四个子模块，各自包含独立页面：

| 子模块 | 文档 | 覆盖范围 |
| --- | --- | --- |
| `engine_5_python_runtime` | [engine_5/engine_5_python_runtime.md](engine-5-python-runtime.md) | `lib/engine/python/` 下六个 Python 文件：全量模块并行与 `module_tree.json` 并发合并、agentic 历史压缩、源码分析面排除清单、五段→八段进度映射、未归属文件补挂、只读检索分析入口 |
| `engine_5_quality_gate` | [engine_5/engine_5_quality_gate.md](engine-5-quality-gate.md) | `quality-gate.js` 采用裁决与基线可推进性、`wiki-links.js` 跨页链接扫描、`techdocs.js` 站点回读、`workspace-snapshot.js` 工作区临时快照 |
| `engine_5_job_state` | [engine_5/engine_5_job_state.md](engine-5-job-state.md) | `git-paths.js` git 路径解码与 POSIX 归一、`job-logs.js` NDJSON 黑匣子日志、`job-store.js` `jobs.json` 原子持久化、跨实例所有权与原生通道重放裁决 |
| `engine_5_workspace_search` | [engine_5/engine_5_workspace_search.md](engine-5-workspace-search.md) | `analyzer.js` 结构分析子进程桥、`rank.js` 图个性化与 RRF 融合、`cursor.js` 分页游标、`refs.js` 内容哈希引用、`signals.js` 上下文信号 |

```mermaid
flowchart LR
  subgraph M["engine_5.md"]
    A["Python 运行时<br/>engine_5_python_runtime"]
    B["采用门与快照<br/>engine_5_quality_gate"]
    C["作业状态底座<br/>engine_5_job_state"]
    D["工作区检索<br/>engine_5_workspace_search"]
  end
  A -->|"search_index.py 输出"| D
  B -->|"gate / snapshot"| C
  C -->|"tickNative / 日志"| B
  D -->|"consumedInputCommit / verify"| B
```

## 关键设计约束

| 主题 | 约束 | 依据 |
| --- | --- | --- |
| 契约阶段口径 | 引擎八段 `ENGINE_STAGES` 与 FSoft 五段表双向对账；FSoft 进度上限压在 90%，剩余 10% 留给 Node 收尾 | `lib/engine/python/stage_map.py`，`lib/engine/contract.js` |
| 树并发安全 | `module_tree.json` 在 `FileManager` 类方法上串行化；并行窗口内按「读-合并-写」，权威覆盖走 `write_tree_exclusive` | `lib/engine/python/full_parallel_runtime.py` |
| 历史裁剪 | 只裁 80 行以上的整篇 `cat -n` 读，保护前 2 条 `ModelRequest`，不原地修改 `message_history` | `lib/engine/python/history_compaction.py` |
| 采用门分级 | `defect` / `degradation` / `stale` 三类分开，只有三类皆空才是 `done` 且可推进基线 | `lib/engine/quality-gate.js` |
| 基线真实性 | 只读 `git show HEAD:.codewiki/_meta.yaml`，工作区未提交的基线不得当作已提交基线推进 | `lib/engine/quality-gate.js` |
| 作业幂等 | `jobs.json` 原子写 + 损坏隔离标记；`corrupt`/`unreadable` 时 fail-closed，绝不视为空现场 | `lib/job-store.js` |
| 检索引用 | base64url 携带SHA-256 内容哈希与 2000 行窗口，解析时复核哈希防陈旧结果 | `lib/search/refs.js` |

## 主流程与数据流

```mermaid
sequenceDiagram
  participant H as createJobService
  participant S as workspace-snapshot.js
  participant P as Python 引擎 + 适配层
  participant T as techdocs.js
  participant G as quality-gate.js
  participant A as apply-plan.js

  H->>S: createWorkspaceSnapshot(repoRoot, changeSet)
  S-->>H: 临时 commit sha（不挂 ref）
  H->>P: 启动 entry.py（docsDir 在仓库外）
  P->>P: source_surface 排除 / full_parallel_runtime 并行 / history_compaction 压缩
  P->>P: stage_map 映射进度 / tree_coverage 补齐归属
  P-->>H: EngineResult + docsDir + metadata
  H->>T: captureSite(siteDir)
  T-->>H: .codewiki/_techdocs 写集项
  H->>G: gateNativeOutput(docsDir, repoRoot, consumedInputCommit)
  G->>G: validateOutput → renderArticle → inspectArticle → assessBaseline
  G-->>H: GateReport（outcome / blockers / rendered / baselineEligible）
  H->>A: applyNativeOutput(report, extraFiles)
```

## 构建与运行环境

- `package.json` 要求 Node `>=24.9.0`，运行时依赖 `@deepseek-ai/schemastery` 与 `@vscode/ripgrep`，并通过 `dsh.bundle.patch` 指向 `cordis.patch.yml`；`files` 白名单包含 `lib` 与 `tools/fsoft-engine/setup-env.sh`。
- FSoft 原生 Python 环境由 `tools/fsoft-engine/setup-env.sh` 在**插件仓库之外**建立：使用 `locked-requirements.txt` 以 `--no-deps` 精确复制已验证依赖组合（避免 `pip` 正常解析的 `ResolutionImpossible`），`pip check` 验证闭合，editable 安装 FSoft 源码，预下载 `tree_sitter_language_pack` 的 grammar，并做 import 冒烟。Dart/Go/Lean/Vue/Zig 等依赖动态 grammar，离线机器上必须预先下载，否则图阶段会失败。
- 引擎原始产物 `docsDir`、TechDocs 站点与作业日志均放在仓库外系统临时目录，以避免污染工作区与 `git status`（详见 `index.js` 的 `startNativeRun`）。
