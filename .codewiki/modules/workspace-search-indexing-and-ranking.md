---
title: 工作区搜索索引与排序
type: module
source_files:
  - lib/search/analyzer.js
  - lib/search/cursor.js
  - lib/search/rank.js
  - lib/search/refs.js
  - lib/search/signals.js
  - lib/search/store.js
  - lib/search/tools.js
tags: []
generated_by: fsoft-native
fsoft_page: Native_workspace_analysis,_search,_and_validation_toolchain/Workspace_search_indexing_and_ranking.md
---
# 工作区搜索索引与排序

本模块是 `@ikliml666/dsh-codewiki` 的本地检索工具链，负责向 DSH 宿主提供 `codewiki_search` 与 `codewiki_read` 两个工具。它把当前工作区的源代码与已编译的 `.codewiki` / `CodeWiki.md` 文档统一纳入新鲜度可校验的本地索引，结合调用图个性化排序、游标分页与内容哈希引用，让智能体能够在不读到陈旧或截断结果的前提下检索和读取工作区内容。

模块位于 `lib/search/`，由 7 个文件组成；入口装配发生在 `index.js::installSearchTools`，配置与打包约定见 [Build、打包与配置](build-packaging-and-configuration.md)，插件入口见 [扩展入口与任务控制](extension-entry-point-and-job-controls.md)。

## 架构总览

```mermaid
flowchart TB
  subgraph Host["DSH 宿主"]
    OrigGrep["原始 grep 工具"]
    OrigRead["原始 read 工具"]
    Agent["Agent 会话"]
  end

  subgraph Entry["插件装配 index.js"]
    Install["installSearchTools"]
    Signals["createContextSignals 共享实例"]
    Indexes["indexes Map 共享索引"]
    FsObserved["fs/observed 事件"]
  end

  subgraph Tools["lib/search/tools.js"]
    SearchTool["codewiki_search"]
    ReadTool["codewiki_read"]
    Native["nativeSearch 原生 grep 通道"]
    Structure["structureFor 共享结构分析"]
  end

  subgraph Store["索引与结构分析"]
    WIndex["WorkspaceIndex SQLite FTS5 + trigram"]
    Analyzer["analyzeWorkspace 子进程"]
    PyIndex["search_index.py FSoft 分析"]
  end

  subgraph Assist["排序与完整性支撑"]
    Rank["rank.js RRF + 图个性化"]
    Cursor["cursor.js 游标分页"]
    Refs["refs.js 内容哈希引用"]
    Ctx["signals.js 读取历史"]
  end

  Agent --> Install
  Install --> SearchTool
  Install --> ReadTool
  Install --> Signals
  Install --> Indexes
  FsObserved --> Signals
  SearchTool --> Native
  SearchTool --> Structure
  SearchTool --> WIndex
  SearchTool --> Rank
  SearchTool --> Cursor
  SearchTool --> Refs
  Structure --> Analyzer
  Analyzer --> PyIndex
  PyIndex -->|schemaVersion=1 components/calls| WIndex
  Native --> OrigGrep
  ReadTool --> OrigRead
  ReadTool --> Refs
  WIndex --> Indexes
  Signals --> Ctx
```

### 分层职责

| 层次 | 文件 | 核心能力 |
| --- | --- | --- |
| 工具编排层 | `lib/search/tools.js` | `createSearchTools` 注册 `codewiki_search`、`codewiki_read`，决定走原生 grep 还是本地索引，融合代码与 Wiki 结果，管理索引生命周期 |
| 索引存储层 | `lib/search/store.js` | `WorkspaceIndex` 维护 SQLite 表与 FTS5 虚拟表、`rg --files` 枚举、增量对账、文件监听与四类查询 |
| 结构分析层 | `lib/search/analyzer.js` | `analyzeWorkspace` 以受控子进程调用 Python 分析器，解析 `components` / `calls` 结构图 |
| 排序层 | `lib/search/rank.js` | `rrfFuse` 倒数排名融合、`graphPersonalization` 调用图传播、`personalizeHits` 上下文加权 |
| 上下文层 | `lib/search/signals.js` | `createContextSignals` 按 agent 记录最近读取路径与版本签名 |
| 分页层 | `lib/search/cursor.js` | `requestedHitCount` 与 `cursorPage` 做 base64url 游标签名校验与修订号防陈旧 |
| 引用层 | `lib/search/refs.js` | `encodeSearchRef`、`hashFileContent`、`resolveSearchRef` 保证搜索结果指向的内容未被改动 |

## 检索执行流程

```mermaid
flowchart TD
  Start["codewiki_search.execute"] --> Enabled{"searchEnabled === false?"}
  Enabled -->|是| ErrDisabled["SEARCH_DISABLED"]
  Enabled -->|否| Mode["解析 mode 与 regex: 前缀"]
  Mode --> Semantic{"mode === semantic?"}
  Semantic -->|是| ErrSem["SEMANTIC_DISABLED"]
  Semantic -->|否| Corpus["确定 corpus：存在已编译 CodeWiki 则 both，否则 code"]
  Corpus --> Direct{"host 或 regex 或 窄范围 directScope 或 短 exact?"}
  Direct -->|是| Native["nativeSearch 调用原始 grep"]
  Direct -->|否| Wait["indexFor 带 5s 超时等待 reconcile"]
  Wait --> Timeout{"INDEX_WAIT_TIMEOUT 且 code 且 exact/auto?"}
  Timeout -->|是| NativeFallback["nativeSearch status=building"]
  Timeout -->|否| Trunc{"存在 truncated 文件 或 范围未被覆盖?"}
  Trunc -->|是| NativeFallback2["nativeSearch status=fallback"]
  Trunc -->|否| Query["按 mode 选择 searchSymbol / searchExact / searchLexical / searchReferences"]
  Query --> Fuse["rrfFuse 融合代码与 Wiki 命中，Wiki 权重 5"]
  Fuse --> Ranking["personalizeHits 结合读取历史与调用图分数"]
  Ranking --> Page["cursorPage 生成 nextCursor"]
  Page --> Present["presentHits → computeRef 生成 contentHash 引用"]
  Native --> Done["返回 JSON 字符串"]
  NativeFallback --> Done
  NativeFallback2 --> Done
  Present --> Done
```

### 关键设计决策

1. **不静默返回陈旧或部分结果**：`exact`、`regex`、`auto` 与结构模式在索引超时、存在超过 `MAX_FILE_BYTES`（16 MiB）的截断文件、或请求路径未被索引覆盖时，回退到宿主原生 `grep` 并在 `coverage` 中标注 `incomplete` / `truncated` / `indexStatus`。
2. **代码与 Wiki 双语料**：`hasCompiledWiki` 判断工作区是否存在可见 Wiki 产物；存在时默认 `corpus = 'both'`，并使用 `WIKI_FUSION_WEIGHT = 5` 在 RRF 融合中让首位 Wiki 命中优先于代码命中。Wiki 语料由 `walkWikiSources` 单独枚举并过滤 `isVisibleWikiPath`。
3. **共享结构分析、独立取消**：`structureFor` 在 `WorkspaceIndex` 上缓存 `structurePromise`，多个 agent 共享同一次 Python 分析；每个调用方只监听自己的 `AbortSignal`，避免一个 agent 取消导致其他 agent 的分析被连带中断。
4. **引用即快照承诺**：搜索结果不直接给文件路径，而是附带 base64url `ref`，其中编码 `path`、`line`、`endLine` 与 SHA-256 `contentHash`。`codewiki_read` 解析 `ref` 时重新哈希文件，内容变化则抛 `STALE_SEARCH_RESULT`。
5. **上下文个性化**：`fs/observed` 与 `codewiki_read` 均通过 `recordRead` 写入 `createContextSignals` 的 `WeakMap`，以 agent 为键维护最近 20 个读取路径；`graphPersonalization` 在调用图上做 30 轮权重传播，再用 `personalizeHits` 以 `1 + 0.2*recent + 0.15*graph` 调整分数。

## 子模块概览

| 子模块文档 | 核心组件 | 说明 |
| --- | --- | --- |
| [索引存储与结构分析](workspace-search-indexing-and-ranking-index-store.md) | `WorkspaceIndex`、`analyzeWorkspace` | SQLite/FTS5/trigram 模式、`rg --files` 枚举、增量对账、`fs.watch` 监听与 Python 子进程结构分析协议 |
| [排序、上下文与分页](workspace-search-indexing-and-ranking-ranking-context-and-pagination.md) | `graphPersonalization`、`createContextSignals`、`cursorPage` | `rrfFuse` 加权融合、30 轮调用图个性化、按 agent 的读取历史与游标签名/修订号防陈旧机制 |
| [搜索工具与引用完整性](workspace-search-indexing-and-ranking-search-tools-and-refs.md) | `defaultWorkspaceOf`、`encodeSearchRef` | `codewiki_search` / `codewiki_read` 完整工具契约、原生 grep 回退路径与内容哈希引用的新鲜度校验 |

## 与其他模块的关系

```mermaid
flowchart LR
  W["Workspace_search_indexing_and_ranking"]
  P["Python_engine_runtime_and_analyzers"]
  E["Engine_orchestration_and_quality_control"]
  X["Extension_entry_point_and_job_controls"]

  W -->|"analyzer.js 调用 search_index.py"| P
  W -->|"terminateProcessTree、isVisibleWikiPath / hasCompiledWiki"| E
  X -->|"installSearchTools 注册工具与共享索引"| W
```

- [Python 引擎运行时与分析器](python-engine-runtime-and-analyzers.md)：`lib/engine/python/search_index.py` 提供 `components` / `calls` 结构数据，`analyzer.js` 只负责进程边界与 schemaVersion 校验；Python 依赖环境由 `tools/fsoft-engine/setup-env.sh` 准备，配置键 `nativeEnginePython` 与 `searchIndexWaitMs` 见 [cordis.patch.yml](../../cordis.patch.yml) 与 `package.json`。
- [引擎编排与质量控制](engine-orchestration-and-quality-control.md)：进程树终止 `terminateProcessTree` 与 Wiki 产物可见性 `isVisibleWikiPath` / `hasCompiledWiki` 由该侧的 `lib/engine/process-tree.js`、`lib/compiled-wiki.js` 提供。
- [FSoft 图探针与分析器验证工具](fsoft-engine-graph-probes-and-analyzer-validation-tools.md)：用于对 `search_index.py` 产出的调用图做性能与正确性验证。
- [扩展入口与任务控制](extension-entry-point-and-job-controls.md)：`index.js::installSearchTools` 捕获宿主 `read` / `grep` 定义、为每个 agent 注册工具、在卸载时释放 `indexes` 与 `runtimes`。
