---
title: fsoft-engine：本地搜索、更新终态与 Vendored FSoft 平台支撑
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
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine.md
---
# fsoft-engine：本地搜索、更新终态与 Vendored FSoft 平台支撑

`fsoft-engine` 是 `Workspace_Search,_Quality,_and_Vendored_FSoft_Platform` 模块树中的基础支撑页，收录 `@ikliml666/dsh-codewiki` 插件中与**工作区检索**、**编译终态判定**、**打包与环境引导**以及**仓库内 vendored FSoft 引擎验证**直接相关的代码与工具。它不重复描述宿主插件与引擎主流水线：宿主集成见 [Extension_UI,_Command_Controller,_and_Host_Integration.md](extension-ui-command-controller-and-host-integration.md)，引擎生成链路见 [CodeWiki_Generation_Engine_Pipeline.md](codewiki-generation-engine-pipeline.md)，同模块树中的 Python 运行时、质量闸门、任务状态与检索排序见 [engine_5.md](engine-5.md)。

本页覆盖四块职责：

1. **本地索引与检索工具**：`lib/search/store.js` 的 `WorkspaceIndex` 与 `lib/search/tools.js` 的 `createSearchTools`（`defaultWorkspaceOf`、`onAbort`），向宿主暴露 `codewiki_search` / `codewiki_read`，在新鲜度无法保证时回退原生 grep。
2. **更新记录与终态判定**：`lib/update-record.js` 的 `isTerminalStage`、`judgeOutcome`、`buildUpdateRecord`，把一次编译收成可复盘 JSON，并决定编译基线能否前移。
3. **包清单与原生环境引导**：`package.json` 与 `tools/fsoft-engine/setup-env.sh`，按冻结快照复制闭合的 Python venv。
4. **Vendored FSoft 引擎探针与回归套件**：`tools/fsoft-engine/` 下的 `probe-*.py`、`test-vendored-analyzers.py`、`verify-vendored-analyzers.py` 与中文空格路径 fixture，用于无模型验收、图性能测量及语义等价回归。

## 架构总览

```mermaid
flowchart TB
  subgraph HOST["宿主与配置"]
    PKG["package.json<br/>@ikliml666/dsh-codewiki 0.22.1"]
    PATCH["cordis.patch.yml<br/>bundle 合并与 nativeEngine 配置"]
    IDX["index.js / client.js<br/>宿主集成"]
  end

  subgraph SEARCH["工作区检索面"]
    TOOLS["lib/search/tools.js<br/>createSearchTools / defaultWorkspaceOf / onAbort"]
    STORE["lib/search/store.js<br/>WorkspaceIndex"]
    NATIVE["原始 DSH grep / read"]
    AUX["lib/search/{refs,cursor,signals,rank,analyzer}.js"]
  end

  subgraph OUTCOME["更新终态面"]
    UR["lib/update-record.js<br/>isTerminalStage / judgeOutcome"]
    REC["temp/update-record.json"]
    GATE["lib/engine/quality-gate.js"]
  end

  subgraph VENDOR["Vendored FSoft 平台面"]
    SETUP["tools/fsoft-engine/setup-env.sh"]
    VENV["独立 venv<br/>locked-requirements.txt + constraints.txt"]
    SRC["vendor/fsoft-codewiki<br/>对比 .probe-fsoft/src 上游快照"]
    PROBES["probe-*.py / test- / verify-"]
    FIX["fixtures/中文 空格 fixture"]
  end

  PKG --> PATCH --> IDX
  IDX --> TOOLS
  IDX --> UR
  TOOLS --> STORE
  TOOLS --> AUX
  TOOLS -->|新鲜度不足 / 直接范围| NATIVE
  UR --> REC
  GATE -->|质量与基线结论| UR
  SETUP --> VENV --> SRC
  PROBES --> SRC
  PROBES --> FIX
```

### 与相邻模块的分工

| 相邻模块 | 关系 |
| --- | --- |
| [Extension_UI,_Command_Controller,_and_Host_Integration.md](extension-ui-command-controller-and-host-integration.md) | 提供 `index.js`（任务控制、进度视图、`worker`）、`client.js`（侧栏面板）与 `cordis.patch.yml`；本页的 `createSearchTools` 由其装配进宿主工具集。 |
| [CodeWiki_Generation_Engine_Pipeline.md](codewiki-generation-engine-pipeline.md) | 提供 `lib/engine/python/entry.py`、`apply-plan.js`、`contract.js`、`native-run.js` 等主编译链路；`analyzeWorkspace` 通过 `entry.py --repo` 获取结构分析结果。 |
| [engine_5.md](engine-5.md) | 包含 [engine_5/engine_5_workspace_search.md](engine-5-workspace-search.md) 的 `analyzeWorkspace`/`graphPersonalization`/`cursorPage`/`encodeSearchRef`，[engine_5/engine_5_quality_gate.md](engine-5-quality-gate.md) 的 `gateNativeOutput`，以及 [engine_5/engine_5_python_runtime.md](engine-5-python-runtime.md) 的 `source_surface.py`/`full_parallel_runtime.py` 等；本页与其共同构成完整检索和质量闭环，避免重复展开。 |

## 检索调用链与回退策略

`codewiki_search` 的执行路径在「本地索引」与「原始 grep」之间按新鲜度与范围动态选择，核心原则是**宁可回退，也不把过期或不完整的结果当成完整结果返回**。

```mermaid
flowchart TD
  A["codewiki_search.execute"] --> B{"searchEnabled === false?"}
  B -->|是| ERR1["SEARCH_DISABLED"]
  B -->|否| C["解析 mode/query/corpus/scope<br/>默认 corpus = both 或 code"]
  C --> D{"远程 host / regex /<br/>code 直接文件范围 / 短 exact?"}
  D -->|是| NAT["nativeSearch<br/>调用原始 DSH grep"]
  D -->|否| E["indexFor 获取 WorkspaceIndex<br/>5s INDEX_WAIT_TIMEOUT"]
  E -->|超时且 exact/auto| NAT
  E -->|成功| F{"存在 truncated 文件<br/>或 scope 未覆盖?"}
  F -->|是| NAT
  F -->|否| G["按 mode 执行索引检索<br/>symbol / exact / lexical / references"]
  G --> H["rrfFuse + personalizeHits<br/>WIKI_FUSION_WEIGHT = 5"]
  H --> I["cursorPage + computeRef<br/>输出带 ref 的 hits"]
  NAT --> J["cursorPage + computeRef<br/>coverage.source = native-grep"]
```

关键设计要点：

- **语料与作用域**：`resolveSearchScope` 校验 `path` 不越出工作区，`matchesScope` 同时处理目录前缀和 `include` glob；`corpus` 默认为 `both`（存在已编译 CodeWiki 时，Wiki 首位命中优先），否则 `code`。`WIKI_FUSION_WEIGHT = 5` 保证首位 Wiki 命中压过代码双路融合与个性化加成的组合。
- **新鲜度优先**：`WorkspaceIndex` 以 `fs.watch(recursive)` 标脏并去抖 300ms 对账；`watchEventRelevant` 过滤 `.git`、`.codewiki`、`node_modules` 的内部写入，避免无关事件触发全仓 `rg --files`。索引单文件上限 `MAX_FILE_BYTES = 16MiB`，超限标 `truncated`，精确查询立即回退原生 grep。
- **索引结构**：SQLite（WAL）+ `files` 表 + `files_trigram`（FTS5 trigram，精确短语） + `files_fts`（FTS5 unicode61，BM25 词法） + `components`/`calls`（结构分析）; 中文查询走 `searchCjkLexical` 的汉字二元组与 LIKE 安全预筛。
- **取消隔离**：`structureFor` 的共享 `structurePromise` 不绑定首个调用者的 `signal`，每个调用通过 `onAbort` 仅取消自身等待，防止跨 agent 取消连坐。
- **引用与分页**：`encodeSearchRef` 把 `path/line/endLine/contentHash` 编成 base64url `ref`，`codewiki_read` 通过 `resolveSearchRef` 解包并校验哈希；`cursorPage` 以查询签名和索引 revision 拒绝过期分页。

## 更新终态与基线语义

`lib/update-record.js` 把 `ChangeSet`、`UpdatePlan` 与逐篇落盘结果收成版本化记录（`UPDATE_RECORD_VERSION = 1`，落盘位置 `temp/update-record.json`），并给出 `done` / `partial` / `failed` / `cancelled` 四态（`isTerminalStage` 判定是否终态）。`judgeOutcome` 汇总六类阻塞：缺页、逐篇失败、未归属源码变更（`unmapped-changes`）、缺 `source_files`、质量闸门问题、索引/入口校验以及调用方额外阻塞。`canAdvanceBaseline` 刻意保持严格：只有无阻塞的完整成功才能推进基线，避免未消化的变更在下一轮静默落后于代码。

```mermaid
flowchart LR
  IN["ChangeSet + UpdatePlan<br/>+ 逐篇 results"] --> J["judgeOutcome"]
  Q["qualityIssues / indexOk<br/>expectedNames / extraBlockers"] --> J
  J --> O["outcome: done / partial / failed / cancelled"]
  J --> B["blockers[] + canAdvanceBaseline"]
  O --> R["buildUpdateRecord"]
  B --> R
  R --> S["saveUpdateRecord<br/>temp/update-record.json"]
  O --> D["describeOutcome<br/>面板文案"]
```

## Vendored FSoft 平台与验证

`package.json` 声明 Node `>=24.9.0`、DSH `>=0.2.0-rc.0 <0.5.0-0`，默认通道驱动上游 `FSoft-AI4Code/CodeWiki` Python 引擎，同时保留最小内置 Node 通道。由于 FSoft 依赖树中 `openai` / `pydantic-ai-slim` / `pydantic` 约束互相冲突，`tools/fsoft-engine/setup-env.sh` 不对冻结清单做依赖重解析，而是以 `--no-deps -c constraints.txt -r locked-requirements.txt` 精确复制已验证环境，随后 `pip install --no-deps -e <FSoft 源码根>` 安装引擎本体、`pip check` 验依赖闭合、预下载 `tree_sitter_language_pack` grammar，最后做 import 冒烟。

```mermaid
flowchart LR
  subgraph VERIFY["验证层次"]
    P1["probe-no-llm-graph.py<br/>R1–R5 无模型图验收"]
    P2["probe-graph-patch.py<br/>C1–C5 正确性 + 加速比"]
    P3["probe-graph-callsites.py<br/>relationship 级比对"]
    P4["probe-graph-timing.py / parallel.py<br/>scan-scaling.py 性能测量"]
    P5["test-vendored-analyzers.py<br/>14 条语义回归"]
    P6["verify-vendored-analyzers.py<br/>6 条变异验证"]
  end
  FIX["中文 空格 fixture<br/>Python + TS + artifact"] --> P1
  P5 --> P6
```

探针共同遵循一条约束：`codewiki` 一旦进入 `sys.modules`，同一进程内改 `sys.path` 不会换实现，因此「上游快照 `.probe-fsoft/src` vs 仓库内 `vendor/fsoft-codewiki`」必须在**两个独立解释器**中采集。语义回归以上游快照为参照而非写死期望值，避免把用例构造错误误判为语言无问题（例如 Ruby 必须用局部变量 `w` 才能命中 `_receiver_class` 热点）。

## 子模块文档

| 子模块页面 | 覆盖范围 |
| --- | --- |
| [fsoft-engine/fsoft-engine_search.md](fsoft-engine-search.md) | `WorkspaceIndex` 的 SQLite/FTS5 索引、watcher 新鲜度对账、精确/词法/中文二元组/符号/引用查询，以及 `createSearchTools`（`defaultWorkspaceOf`、`onAbort`）的 `codewiki_search` / `codewiki_read` 实现与原生 grep 回退。 |
| [fsoft-engine/fsoft-engine_update_record_and_packaging.md](fsoft-engine-update-record-and-packaging.md) | `isTerminalStage` 与 `judgeOutcome`/`buildUpdateRecord` 的终态与基线判定、`package.json` 打包清单以及 `setup-env.sh` 冻结快照环境构建。 |
| [fsoft-engine/fsoft-engine_graph_probes.md](fsoft-engine-graph-probes.md) | 图段正确性与性能探针：`probe-graph-patch.py`（C1–C5 与加速比）、`probe-graph-callsites.py`（relationship 级比对）、`probe-graph-timing.py`、`probe-graph-parallel.py`、`probe-graph-scan-scaling.py`（14 种语言增长指数 k）。 |
| [fsoft-engine/fsoft-engine_vendored_regression.md](fsoft-engine-vendored-regression.md) | 无模型图验收 `probe-no-llm-graph.py`（R1–R5）、中文空格 fixture、`test-vendored-analyzers.py` 的 14 条语义回归与 `verify-vendored-analyzers.py` 的 6 条变异验证。 |
