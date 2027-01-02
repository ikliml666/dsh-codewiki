---
title: fsoft-engine 模块总览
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
# fsoft-engine 模块总览

`fsoft-engine` 是 `dsh-codewiki` 插件中围绕 **FSoft 原生 Python 引擎**（`vendor/fsoft-codewiki`）建立的一组支撑设施。它覆盖四类问题：**引擎环境是否可信**（仓库外的闭合 venv 与冻结依赖快照）、**引擎源码化后的语义是否与原版等价**（离线回归与变异验证）、**性能优化的收益是否可测量且正确**（依赖图探针套件）、以及**基于引擎结构产物的本地工作区检索与引用读取**（SQLite/FTS5 索引与 `codewiki_search` / `codewiki_read` 工具）。此外，它还包含与发布和复盘相关的更新记录与终态裁决逻辑。

贯穿这四个子模块的共同目标是：**环境不靠猜、结果不虚报、优化不换语义、检索不伪装完整**。所有 Python 侧脚本都遵循「JSON 输出到 `stdout` + 退出码表达结论」的约定，并且不调用模型、不需要 API Key、不触碰 DSH 插件进程。

## 架构

```mermaid
flowchart TB
  subgraph MOD["fsoft-engine 模块"]
    ENV["更新记录、终态裁决与打包环境<br/>update-record.js / package.json / setup-env.sh"]
    REG["Vendored 回归验证套件<br/>14 条行为回归 + 6 条定点变异"]
    PROBE["Graph 探针套件<br/>等价性 C1-C5 与性能指数 k"]
    SEARCH["本地工作区搜索<br/>WorkspaceIndex + codewiki_search/read"]
  end

  subgraph SOURCES["两份源码树"]
    VENDOR["vendor/fsoft-codewiki<br/>含性能修复的源码"]
    BASE[".probe-fsoft/src<br/>上游快照参照"]
  end

  subgraph RUNTIME["运行期消费者"]
    PIPE["CodeWiki 编译流水线<br/>DependencyGraphBuilder 到文章"]
    HOST["DSH 宿主<br/>tools / read / grep"]
  end

  LOCKED["locked-requirements.txt + constraints.txt"] --> ENV
  ENV -->|"仓库外 venv + 7 种 grammar"| VENDOR
  ENV -->|"同一环境也可装参照"| BASE
  ENV -->|"update-record 序列化 JSON"| PIPE

  VENDOR --> REG
  BASE --> REG
  VENDOR --> PROBE
  BASE --> PROBE

  REG -->|"阶段 1A 门禁 + 语义基线"| PROBE
  VENDOR -->|"结构分析 analyzer"| SEARCH
  SEARCH --> HOST
  VENDOR --> PIPE
  PROBE -->|"实测结论与分档数据"| PIPE
```

四条主线彼此独立，但共享同一套输入：同一份含修复的 `vendor/fsoft-codewiki`、逐字节一致的上游快照 `.probe-fsoft/src`，以及由冻结清单构造的可复现 venv。它们与其余模块的边界如下：

| 子模块 | 关注点 | 文档 |
| --- | --- | --- |
| `fsoft-engine_vendored_regression` | 最小用例级行为回归与「断言有效性」的变异验证，回答「优化后的分析器语义是否与原版一致」 | [fsoft-engine_vendored_regression](fsoft-engine-vendored-regression.md) |
| `fsoft-engine_graph_probes` | 真实仓库上的组件级/调用点级等价性、扫描增长指数 `k`、耗时归因与并行可行性 | [fsoft-engine_graph_probes](fsoft-engine-graph-probes.md) |
| `fsoft-engine_update_record_and_packaging` | 更新记录与终态裁决（`done` / `partial` / `failed` / `cancelled`、`canAdvanceBaseline`）、npm 分发清单、原生引擎环境构建 | [fsoft-engine_update_record_and_packaging](fsoft-engine-update-record-and-packaging.md) |
| `fsoft-engine_search` | 本地 SQLite/FTS5 索引、`codewiki_search` / `codewiki_read` 工具、个性化排序、游标分页、基于内容哈希的引用校验与原生 grep 回退 | [fsoft-engine_search](fsoft-engine-search.md) |

## 环境与验证闭环

前置环境由 `tools/fsoft-engine/setup-env.sh` 在插件仓库之外构造：它以 `--no-deps -c constraints.txt -r locked-requirements.txt` 精确复制一份已解析完成的依赖快照，再执行 `-e` editable 安装引擎本体、用 `pip check` 反向验证依赖闭合、预下载 7 种 tree-sitter grammar 并做 import 冒烟。环境不闭合时以 `engine-deps` 显式失败，不做解释器启发式搜索。

在此环境之上，验证分三层推进：

```mermaid
flowchart LR
  A["setup-env.sh<br/>闭合 venv + grammar"] --> B["probe-no-llm-graph.py<br/>无模型依赖图链路验收"]
  B --> C["test-vendored-analyzers.py<br/>14 条行为回归<br/>components + edges 精确到 call_line"]
  C --> D["verify-vendored-analyzers.py<br/>6 条定点变异必须变红"]
  D --> E["probe-graph-patch.py<br/>组件级 C1-C5 与加速比"]
  E --> F["probe-graph-callsites.py<br/>relationship 级逐条比对"]
  F --> G["probe-graph-scan-scaling.py<br/>14 语言增长指数 k 与热点命中自检"]
  G --> H["probe-graph-timing.py<br/>真实仓库耗时归因"]
  H --> I["probe-graph-parallel.py<br/>串行 / 线程 / 进程对比"]
```

性能侧的闭环是「指数 → 归因 → 并行」：合成用例先确认某语言存在超线性热点（`k > 1.2` 且热点命中数大于 0），再在真实仓库上确认该语言是否真的占显著耗时，最后排除多线程/多进程这一看似直接的优化路径，从而把方向收敛到「按语义确定缓存键、消除按调用点重复计算」。最终的语义正确性由两个双源码树对比探针与行为回归套件协同保证。

## `fsoft-engine_search`：运行期检索侧

这是本模块在运行期唯一常驻的能力。`lib/search/store.js` 的 `WorkspaceIndex` 按「工作区 + 语料」隔离维护 `index.sqlite`（`files`、`files_trigram`、`files_fts`、`components`、`calls` 表），通过 `fs.watch` 递归监听和按 `size/mtime/ctime` 的增量对账保持索引新鲜；`lib/search/tools.js` 的 `createSearchTools` 注册 `codewiki_search` 与 `codewiki_read`，把引擎的 `components`/`calls` 结构产物、RRF 融合、基于最近读取与调用图的个性化提权、规范化游标分页，以及绑定文件 SHA-256 的 `ref` 引用协议组合在一起。

```mermaid
flowchart LR
  U["DSH Agent"] --> T["codewiki_search"]
  T --> G{"索引可用且结果完整?"}
  G -->|"超时 / 截断 / 范围未覆盖 / 短查询 / regex"| N["原生回退 originalGrep<br/>标注 indexStatus 与 coverage"]
  G -->|"是"| I["WorkspaceIndex 多模式检索<br/>symbol / references / exact / lexical"]
  I --> R["rrfFuse + 个性化 + cursorPage"]
  R --> P["computeRef 绑定内容哈希"]
  P --> U
  U --> RD["codewiki_read<br/>ref 或 file_path"]
  RD --> N2["originalRead 并回写读取上下文"]
  N2 --> U
```

其核心不变量是：**绝不把过时或截断的索引结果伪装为完整结果**——超过 16MiB 的文件、索引未就绪、范围未覆盖等情形一律回退到原生 `grep` 并显式标注，游标或引用哈希不匹配则抛出 `STALE_SEARCH_RESULT` / `INVALID_SEARCH_CURSOR`。

## 公共约定与设计不变量

- **双源码树口径**：`--fsoft-src` 默认指向 `vendor/fsoft-codewiki`，`--baseline-src` 默认指向 `.probe-fsoft/src`；凡接收这两个参数的脚本都会先校验 `<dir>/codewiki` 存在，缺失即报 JSON 错误并退出码 3。
- **进程隔离**：`codewiki` 一旦被 import 就缓存进 `sys.modules`，因此双源码树对比一律通过独立子进程（`--self-build`、`--self-collect`、`--self-run` 模式）执行单次采集，再由父进程汇总判定。
- **防呆**：比对脚本会先检查两份关键分析器文件的字节内容确实不同，否则拒绝给出「0 差异」结论；扫描增长指数探针会先校验热点方法真的被命中，否则拒绝报告 `k`。
- **分发边界**：`package.json` 的 `files` 白名单只随包发布 `setup-env.sh` 与两份冻结依赖清单；`tools/fsoft-engine/` 下的探针脚本、fixture 与回归验证脚本属于仓库内验证资产，不随 npm 包发布。该环境入口与 `to=fsoft-engine_update_record_and_packaging` 中 `manifest.js` 的 `doctor` 建议路径一致。
- **终态诚实**：更新记录只把「所有变化已消化」判为 `done`；存在失败、缺页、未归属变更或质量问题时降级为 `partial`/`failed`，且不推进编译基线。

## 延伸阅读

- 行为回归与变异验证细节、14 条用例与 6 条变异锚点：[fsoft-engine_vendored_regression](fsoft-engine-vendored-regression.md)
- 五个图探针的 CLI、退出码、判据与实测结论：[fsoft-engine_graph_probes](fsoft-engine-graph-probes.md)
- 更新记录 JSON 结构、终态判定流程、npm 清单与 `setup-env.sh` 步骤：[fsoft-engine_update_record_and_packaging](fsoft-engine-update-record-and-packaging.md)
- 索引 Schema、检索决策树、引用协议与错误码表：[fsoft-engine_search](fsoft-engine-search.md)