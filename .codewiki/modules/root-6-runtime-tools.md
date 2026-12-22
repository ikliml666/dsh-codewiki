---
title: root_6_runtime_tools 模块：运行时搜索工具与更新记录终态
type: module
source_files:
  - lib/search/tools.js
  - lib/update-record.js
tags: []
generated_by: fsoft-native
fsoft_page: root_6/root_6_runtime_tools.md
---
# root_6_runtime_tools 模块：运行时搜索工具与更新记录终态

本模块由 `lib/search/tools.js`、`lib/compiled-wiki.js` 与 `lib/update-record.js` 三个文件组成，提供两类彼此独立但都面向“运行时决策”的能力：

1. 面向 DSH 会话的 `codewiki_search` / `codewiki_read` 工具实现，负责在原始 `grep` / `read` 工具、本地索引、结构分析器和结果引用之间做新鲜度感知的路由。
2. 面向编译流水线的更新记录与终态判定，把变更集、更新计划、逐篇结果和质量闸门收敛为可机读的 `temp/update-record.json`，并明确回答“能否推进编译基线”。

本模块主要是编排层：索引存储、引用编码、排序、上下文信号、游标分页等底层能力分别属于其它模块，文档不在此重复实现细节，而是通过链接指向对应页面。

## 1. 模块边界与核心职责

| 文件 | 关键导出 / 组件 | 职责 | 主要下游 |
| --- | --- | --- | --- |
| `lib/search/tools.js` | `createSearchTools`、`defaultWorkspaceOf`、内部 `onAbort` 监听 | 注册并实现搜索、读取工具；按已编译 wiki 决定默认语料；决定走原生 `grep` 还是本地索引；生成可校验的搜索引用 | DSH 工具注册表、`WorkspaceIndex`、原始 `read` / `grep` |
| `lib/compiled-wiki.js` | `hasCompiledWiki` | 递归检查 `.codewiki/` 下是否存在可见 `.md` 文件，判断工作区是否已编译 CodeWiki | `codewiki_search` 默认 `corpus` 决策 |
| `lib/update-record.js` | `isTerminalStage`、`judgeOutcome`、`buildUpdateRecord`、`saveUpdateRecord`、`describeOutcome` | 判定 `done` / `partial` / `failed` / `cancelled` 终态，汇总 blocker，落盘更新记录 | 编译任务、面板文案、基线推进逻辑 |

本模块**不负责**：

- 实现 SQLite/FTS 索引的存储与对账；这些在 [root_5](root-5.md) 的 `lib/search/store.js` 中。
- 实现 Python 图分析入口与原生运行时；参见 [root_4_entry](root-4-entry.md) 与 [root_4_runtime](root-4-runtime.md)。
- 实现文章质量闸门本身；参见 [root_5](root-5.md) 的 `lib/engine/quality-gate.js`。
- 负责插件启动、工具注册和自动调度；参见 [index.js](index-js.md)。

## 2. 架构总览

```mermaid
flowchart LR
  A["DSH 宿主"] -->|"注入 read 与 grep"| B["createSearchTools"]
  U["hasCompiledWiki"] -->|"已编译 wiki 检测"| B
  B --> C["codewiki_search"]
  B --> D["codewiki_read"]
  C --> E["scope 与 corpus 路由"]
  E -->|"native 路径"| F["originalGrep"]
  E -->|"索引路径"| G["WorkspaceIndex"]
  G --> H["analyzeWorkspace"]
  G --> I["rank 与 signals"]
  I --> J["cursorPage"]
  J --> K["computeRef"]
  D --> L["resolveSearchRef"]
  L --> M["originalRead"]
  D --> N["contextSignals.record"]
  O["编译结果"] --> P["judgeOutcome"]
  P --> Q["buildUpdateRecord"]
  Q --> R["temp/update-record.json"]
```

### 2.1 运行时依赖

```mermaid
graph LR
  A["root_6_runtime_tools"] --> B["index.js 的 installSearchTools"]
  A --> W["lib/compiled-wiki.js 的 hasCompiledWiki"]
  A --> C["lib/search/store.js"]
  A --> D["lib/search/refs.js"]
  A --> E["lib/search/rank.js"]
  A --> F["lib/search/signals.js"]
  A --> G["lib/search/cursor.js"]
  A --> H["lib/search/analyzer.js"]
  H --> I["FSoft Python 入口"]
  A --> J["lib/engine/quality-gate.js"]
  A --> K["package.json 与 cordis.patch.yml"]
```

- 工具注册入口位于 [index.js](index-js.md) 的 `installSearchTools`：它从宿主注入 `workingDirectory`、`tools`、`agents`，解析原始 `read` / `grep`（先按 agent 直接 `get`，取不到时再从 SDK 可见层 `registry.visible(agent)` 读取，因为 PTC root 的 `get()` 只返回 `run_code`），并把共享的 `indexes` 与 `contextSignals` 传给 `createSearchTools`。
- 索引、引用、排序、游标和上下文信号的实现位于 [root_5](root-5.md)。
- Python 分析器由 `analyzeWorkspace` 启动，实际入口和原生运行时见 [root_4_entry](root-4-entry.md)、[root_4_runtime](root-4-runtime.md)。
- 本包以 bundle 形态装载，`package.json` 声明 `exports`、`engines` 与 `dsh.bundle.patch`；配置合并规则见 [cordis.patch.yml](cordis-patch-yml.md)，清单见 [root_6](root-6.md)。Node 要求 `>=24.9.0`，DSH 要求 `>=0.2.0-rc.0`，依赖 `@deepseek-ai/schemastery` 与 `@vscode/ripgrep`。

## 3. `lib/search/tools.js`：搜索与读取工具

### 3.1 初始化与配置读取

`createSearchTools(options = {})` 是可注入工厂。主要选项包括：

| 选项 | 作用 |
| --- | --- |
| `config` | 读取 `searchEnabled`、`nativeEnginePython`、`searchIndexWaitMs`；支持普通值与带 `get()` 的配置对象 |
| `originalRead` / `originalGrep` | 宿主原始工具；搜索工具是包装器，不替换底层 IO 语义 |
| `indexes` | 跨 agent 共享的索引缓存，键为 `` `${corpus}\0${workspace}` `` |
| `contextSignals` | 记录 agent 最近读取路径，用于个性化排序 |
| `workspaceOf` | 工作区解析函数；默认回退到 `defaultWorkspaceOf` |
| `analyzeWorkspace` / `indexFactory` / `cacheRoot` | 测试或宿主覆盖点 |

默认缓存根目录 `defaultCacheRoot()` 取 `process.env.DSH_PROFILE_DIR`，否则使用 `~/.dsh/cache/codewiki-search`。

`defaultWorkspaceOf(exec)` 从 `exec.agent.session.header.cwd` 读取工作区，并通过 `normalizeWorkspace` 归一化；没有会话工作区时抛出 `WORKSPACE_UNAVAILABLE`。在插件实际安装路径中，[index.js](index-js.md) 会优先使用注入的 `workingDirectory.get(session)`，再回退到 `session.header.cwd`。

`indexFor(workspace, corpus)` 负责惰性创建并启动 `WorkspaceIndex`：

- 如果索引不存在，按 `indexFactory` 或 `new WorkspaceIndex(...)` 创建，并调用 `startWatching()`。
- 当 `watchStatus === 'active'` 时等待 5ms，给刚发生的文件变更一个事件投递窗口。
- 每次返回前调用 `reconcile()`，由 [root_5](root-5.md) 中的索引实现完成完整对账或 watcher 快速路径。

`dispose()` 停止 watcher、等待 `reconciling`、收集 `structurePromise` 结果；当 `options.closeIndexes !== false` 时才关闭并清空索引。`installSearchTools` 传入 `closeIndexes: false`，因此单 agent runtime 释放时不会销毁共享索引，最终关闭由插件 effect 统一处理。

### 3.2 `codewiki_search` 参数契约

`SEARCH_PARAMETERS` 定义了工具 schema：

| 参数 | 类型 / 取值 | 说明 |
| --- | --- | --- |
| `query` | `string`，必填 | 查询文本；空串触发 `EMPTY_QUERY` |
| `mode` | `auto` / `exact` / `regex` / `symbol` / `references` / `semantic` | 默认 `auto`；`regex:` 前缀会自动切到 `regex`；`semantic` 当前被拒绝 |
| `corpus` | `code` / `wiki` / `both` | 未显式指定时，若本机工作区存在已编译 CodeWiki（`.codewiki/` 下有可见 `.md` 文件，`hasCompiledWiki`）则默认 `both`，否则默认 `code` |
| `path` | `string` | 路径作用域，经 `resolveSearchScope` 解析 |
| `include` | `string` | 包含模式，传递给 scope 与原生 grep |
| `limit` | `integer`，1–100 | 单页命中数，默认 20 |
| `cursor` | `string` | 游标；签名或 revision 不匹配时拒绝复用 |

工具声明 `host: 'bound'`，`isConcurrencySafe()` 返回 `true`，并通过 `originalGrep.resolveHost` 透传远程解析能力。此外还声明输出契约：`output.schema` 为 `{ type: 'string' }`，`render` 把返回的 JSON 字符串包装为 `[{ type: 'text', text: String(value) }]` 文本内容块，供 DSH 宿主展示。

### 3.3 搜索路由决策

搜索执行的核心原则是：**精确、正则和结构模式不能把过期或不完整的结果伪装成完整结果**。

未显式传入 `corpus` 时，本机先通过 `hasCompiledWiki(workspace)` 检查 `.codewiki/` 下是否存在可见 `.md` 文件：存在则默认 `both`，同时搜索代码与 wiki；否则默认 `code`。远程 host 下该检查跳过，默认仍为 `code`，显式指定 `wiki` / `both` 会被拒绝。默认 `corpus` 会写回 `args.corpus`，因而也参与游标签名与 `nativeSearch` 的语料判定。

```mermaid
flowchart TD
  A["调用 codewiki_search"] --> B{"searchEnabled 为 false?"}
  B -->|"是"| C["抛出 SEARCH_DISABLED"]
  B -->|"否"| D["解析 query mode 与 workspace"]
  D --> E{"mode 为 semantic?"}
  E -->|"是"| F["抛出 SEMANTIC_DISABLED"]
  E -->|"否"| V{"hasCompiledWiki 为真?"}
  V -->|"是"| W["默认 corpus 为 both"]
  V -->|"否"| X["默认 corpus 为 code"]
  W --> G{"远程 host 且 corpus 非 code?"}
  X --> G
  G -->|"是"| H["抛出 INDEX_NOT_READY"]
  G -->|"否"| I["解析 scope"]
  I --> J{"host 或 regex 或直接作用域或短 query?"}
  J -->|"是"| K["nativeSearch 调用 originalGrep"]
  J -->|"否"| L["indexFor 等待 reconcile"]
  L --> M{"等待超时?"}
  M -->|"是且 exact 或 auto"| K
  M -->|"否"| N{"存在截断文件或 scope 未覆盖?"}
  N -->|"是"| K
  N -->|"否"| O["按 mode 搜索索引并融合"]
  O --> P["个性化排序与游标分页"]
  K --> Q["生成 native coverage 与 timing"]
  P --> R["生成 refs 与 JSON 返回"]
  Q --> R
```

走 `nativeSearch` 的条件包括：

- `exec.host` 为真，或 `mode === 'regex'`。
- `corpus === 'code'` 且 `mode` 为 `exact` / `auto`，并且 `directScope` 或 `shortExact` 成立。
- 索引等待超时且 `corpus === 'code'`、`mode` 为 `exact` / `auto`；此时 `indexStatus` 标记为 `building`。
- 发现 `truncatedFiles() > 0`；此时标记为 `fallback`。
- 显式 `scope.path` 存在但 `index.coversScope(scopePath)` 为假。

`directScope` 的判断包括路径段以 `.` 开头、`scope.grepPath` 指向文件、或目标不存在（`ENOENT`），用于避免对隐藏目录、单文件或缺失路径返回索引近似结果。

`semantic` 模式明确抛出 `SEMANTIC_DISABLED`。远程 host 下 `wiki` / `both` 语料也明确拒绝，避免远程端误用本地 wiki 索引。由于本机已编译 wiki 会默认 `both`，`corpus !== 'code'` 时 `regex` 或 `directScope` 不再直接走原生 grep，而是先加载 `code` 与 `wiki` 索引；`exact` / `auto` 模式遇到任一索引截断或 scope 未覆盖时仍会退回 `nativeSearch`。

### 3.4 索引模式与结果融合

索引路径上的模式行为如下（`both` 语料下 wiki 通道统一使用 `WIKI_FUSION_WEIGHT`，使融合结果中 wiki 命中排在代码命中之前）：

| `mode` / 条件 | 行为 |
| --- | --- |
| `auto` + 标识符 query 且长度至少 3 | 尝试 `structureFor`，融合 `searchSymbol` 权重 2、`searchExact` 权重 1、可选 wiki `searchExact` 权重 `WIKI_FUSION_WEIGHT` |
| `auto` + 非标识符 | `searchLexical`；`both` 时与 wiki `searchLexical` 通过 `rrfFuse` 融合，代码权重 1、wiki 权重 `WIKI_FUSION_WEIGHT` |
| `symbol` | `searchSymbol`；`wiki` 语料退化为 `searchExact`；`both` 时与 wiki `searchExact` 融合（结构命中权重 2、wiki 权重 `WIKI_FUSION_WEIGHT`） |
| `references` | `searchReferences`，并把 `unresolved` 写入 coverage；`both` 时与 wiki `searchExact` 融合（结构命中权重 2、wiki 权重 `WIKI_FUSION_WEIGHT`） |
| `exact` | `searchExact`；`both` 时与 wiki `searchExact` 融合（代码权重 1、wiki 权重 `WIKI_FUSION_WEIGHT`） |
| 其它未知模式 | 抛出 `INDEX_NOT_READY` |

结构搜索通过 `structureFor(index, workspace, exec)` 完成：

- 每个调用方独立检查 `exec.signal.aborted`。
- 共享的 `index.structurePromise` 不绑定首个调用方的 signal，避免跨 agent 取消连坐。
- 每个调用方注册自己的 `onAbort`，只取消自己的等待；等待结束时移除监听。
- 分析失败若以 `INDEX_NOT_READY` 开头，`auto` 标识符路径会降级为精确搜索，并在结果中记录 `structureError` 与 `indexStatus: 'degraded'`。

`wanted` 由 `requestedHitCount(args, mode, query)` 计算。结果融合使用 `rrfFuse`，个性化排序使用 `graphPersonalization` / `personalizeHits`，两者实现见 [root_5](root-5.md)。

### 3.5 分页、revision 与引用

索引返回前，`respond(rawHits, coverage, status)` 完成：

1. 计算 `revision`：索引 revision，可选 wiki 索引 revision，以及 `contextSignals.version(exec.agent)`。
2. 若结构就绪，用 `index.graphData()` 与最近读取路径计算图个性化分数，并按 `${index.revision}:${query}:${recentPaths.join(',')}` 缓存。
3. 调用 `personalizeHits` 与 `cursorPage`。
4. 对分页后的命中调用 `presentHits`，逐条生成 `ref`。
5. 返回 JSON，包含 `hits`、`nextCursor`、`indexStatus`、`coverage` 与 `timing`。

`cursorPage` 会校验游标签名与 revision；查询参数变化或分页期间结果变化分别触发 `INVALID_SEARCH_CURSOR` 与 `STALE_SEARCH_RESULT`。

`computeRef(workspace, hit, expectedHash, digests)` 通过 `hashFileContent` 计算并缓存文件摘要，再调用 `refForCurrentFile` 生成 ref。引用编码、校验和解析实现见 [root_5](root-5.md)。

### 3.6 `nativeSearch` 的边界处理

`nativeSearch(args, exec, mode, workspace, originalGrep, scope, status, corpus)`：

- `regex` 模式直接使用 `args.query`，其它模式对正则元字符转义后交给原始 grep。
- `nativeTargets` 根据 `exec.host`、`corpus`、`scope` 决定搜索目标；`corpus === 'both'` 时会追加 `.codewiki` 与 `CodeWiki.md`。
- `visibleWikiHit` 过滤隐藏目录片段，只暴露 `CodeWiki.md` 与 `.codewiki/**/*.md` 中可见的 wiki 文件。
- 命中去重键为 `[hit.path, hit.line, hit.snippet]` 的 JSON 字符串。
- `coverage.source` 固定为 `native-grep`，`incomplete` 汇总各次 grep 的不完整原因，`truncated` 根据是否有下一页或命中数是否达到 250 判断。
- 非 host 模式下会为分页命中补充 ref；host 模式返回 `indexStatus: 'remote-bypass'` 且不生成 ref。

### 3.7 `codewiki_read` 与上下文信号

`codewiki_read` 支持两种入口：

- `ref`：本机搜索引用，先由 `resolveSearchRef(ref, resolveWorkspace(exec))` 解析为 `file_path` / `offset` / `limit`，再委托 `originalRead.execute`。host 模式使用本机 ref 会触发 `REMOTE_REF_UNSUPPORTED`。
- `file_path`：直接委托原始 read，`offset` / `limit` 按存在性透传。

读取成功后调用 `recordRead`，把文件路径记录到 `contextSignals`。插件安装时还会监听 `fs/observed`，把宿主展示的 read 结果路径写入同一信号，从而让随后搜索的个性化排序感知最近阅读上下文。

`codewiki_read` 继承宿主原始 `read` 的 `output` 契约；当通过 `ref` 调用时，入参没有 `file_path`，因此 `render` 会从已读结果回填 `file_path`、`offset`（`value.offset`）和 `limit`（`Math.max(1, value.lines?.length ?? 0)`）再交给原生 `render`，避免渲染阶段解析 `args.file_path` 报错；直接传 `file_path` 时沿用原生 `render`。

```mermaid
sequenceDiagram
  participant A as Agent
  participant T as codewiki_read
  participant R as resolveSearchRef
  participant O as originalRead
  participant S as contextSignals
  A->>T: execute(args, exec)
  alt args.ref 存在
    T->>R: resolveSearchRef(ref, workspace)
    R-->>T: file_path offset limit
    T->>O: execute(mapped, exec)
    O-->>T: result
    T->>S: record(exec.agent, workspace, result.path)
  else file_path 存在
    T->>O: execute(mapped, exec)
    O-->>T: result
    T->>S: record(exec.agent, workspace, result.path)
  else 参数缺失
    T-->>A: INVALID_READ_ARGUMENTS
  end
  T-->>A: result
```

搜索到读取的数据流如下：

```mermaid
sequenceDiagram
  participant G as Agent
  participant S as codewiki_search
  participant I as WorkspaceIndex
  participant P as analyzeWorkspace
  participant R as rank 与 ref
  participant X as originalGrep
  G->>S: execute(rawArgs, exec)
  S->>S: 解析 mode、workspace 与默认 corpus
  alt native 条件成立
    S->>X: execute(pattern, path, include)
    X-->>S: canonical matches
  else 索引条件成立
    S->>I: reconcile 与 search
    opt 结构模式且结构未就绪
      S->>P: analyzeWorkspace
      P-->>S: components 与 calls
      S->>I: replaceStructure(analysis)
    end
    S->>R: personalizeHits 与 cursorPage
    R-->>S: 分页后的 hits
    S->>R: computeRef
  end
  S-->>G: JSON 字符串结果
```

## 4. `lib/update-record.js`：终态与更新记录

### 4.1 常量与终态判断

- `UPDATE_RECORD_VERSION = 1`
- `UPDATE_RECORD_REL = 'temp/update-record.json'`
- `TERMINAL = new Set(['done', 'partial', 'failed', 'cancelled'])`
- `isTerminalStage(stage)` 只判断给定 stage 是否属于该集合，返回布尔值。

注意 `isTerminalStage` 判断的是阶段名集合，不等同于 `judgeOutcome` 计算出的一次编译结果；后者还会产出 blocker 与基线许可。

### 4.2 `judgeOutcome` 的判定逻辑

`judgeOutcome({ plan, results, options })` 接收：

- `plan`：`planUpdate` 产物，可为 `null`，例如 full 编译没有增量计划。
- `results`：`[{ name, ok, error? }]` 逐篇落盘结果。
- `options`：`expectedNames`、`qualityIssues`、`indexOk`、`cancelled`、`extraBlockers`。

若 `options.cancelled` 为真，直接返回 `outcome: 'cancelled'`，`canAdvanceBaseline: false`。

否则按以下类别收集 blocker：

| blocker kind | 来源 | 含义 |
| --- | --- | --- |
| `missing-article` | 计划 `write` 动作、`requiredNames`、`expectedNames` | 应该产出的文章既没有成功记录也没有失败记录 |
| `article-failed` | `results` 中 `ok !== true` | 逐篇写入失败，错误信息截断到 300 字符 |
| `unmapped-changes` | `unmappedSourceChanges` 或过滤后的 `unmappedChanges` | 源码变更没有任何文章归属 |
| `missing-sources` | `plan.missingSources` | 文章缺少 `source_files`，无法证明增量归属 |
| `quality` | `qualityIssues` | 质量闸门问题；通常来自 `toQualityIssues` |
| `index` | `indexOk === false` | 索引重建或入口文件校验未通过 |
| `extra` 或调用方指定 kind | `extraBlockers` | 调用方硬阻塞，例如 git base 不可达或执行器整体失败 |

`unmappedChanges` 会过滤 `.md` 文件，因为 README、`CodeWiki.md`、CHANGELOG 等没有被文章引用是常态；把它们计入会导致正常增量永远落 `partial`。

```mermaid
flowchart TD
  A["输入 plan results options"] --> B{"cancelled?"}
  B -->|"是"| C["outcome 为 cancelled"]
  B -->|"否"| D["统计 okNames 与 failed"]
  D --> E["收集缺页 blocker"]
  E --> F["收集逐篇失败 blocker"]
  F --> G["收集未归属变更与缺 source blocker"]
  G --> H["收集质量与索引 blocker"]
  H --> I["收集 extraBlockers"]
  I --> J{"blocker 与失败皆为空?"}
  J -->|"是"| K["outcome 为 done"]
  J -->|"否"| L{"writtenCount 为 0 且存在失败或阻塞?"}
  L -->|"是"| M["outcome 为 failed"]
  L -->|"否"| N["outcome 为 partial"]
  K --> O["计算 canAdvanceBaseline"]
  M --> O
  N --> O
```

终态语义：

- `done`：完整成功；计划内必需文章全部写好，变更全部有归属，质量闸门与索引均通过。
- `partial`：有可交付成果，但至少一项完整性条件未满足；已成功文章可以入库，但基线不得前移。
- `failed`：没有可交付成果，或硬性前置条件缺失。
- `cancelled`：任务被取消。

`canAdvanceBaseline` 的判据写成 `outcome === 'done' || (outcome === 'partial' && writtenCount > 0 && blockers.length === 0)`。按当前规则，`partial` 必然至少带一条 blocker，因此该分支当前不可达，实际效果与 `outcome === 'done'` 一致。源码保留完整显式形式，是为了把“有成果且无硬缺陷”和“done 别名”区分开：一旦未来放宽 blocker 规则，基线推进才会按显式语义生效。

### 4.3 记录组装、落盘与文案

`buildUpdateRecord(...)` 把变更集、计划、结果、质量问题和终态组装成版本化 JSON：

- 保存 `jobId`、`scope`、`startedAt`、`finishedAt`、`baseCommit`、`headCommit`。
- `changeSet` 只保留状态、原因和分类计数，不塞整张图。
- `plan.actions` 为每项保留 `name`、`action`、`reason`、来源文件、变更组件、影响关系、新文件与 `staleIssues`，满足“每个动作都有原因”的复盘要求。
- `results` 保留 `name`、`ok`、`stopReason` 和截断后的 `error`。
- `notes` 只保留最后 20 条，避免记录无限膨胀。
- 输出 `outcome`、`blockers`、`canAdvanceBaseline`、`writtenCount`、`failedCount`。

`recordPath(wikiPath)` 返回 `wikiPath/temp/update-record.json`。`saveUpdateRecord(wikiPath, record, fsImpl = fs)` 创建目录并写入带缩进的 JSON，成功返回 `{ ok: true, path }`；缺少 wiki 路径或写入失败返回 `{ ok: false, reason }`。

`describeOutcome(outcome, blockers = [])` 提供面板 / 工具文案：`done` 显示“完成（所有变化已消化）”，`partial` 显示首条 blocker 摘要，`failed` 显示首条阻塞原因，`cancelled` 显示“已取消”。

## 5. 错误处理与不变量

| 错误 / 状态 | 触发条件 | 含义 |
| --- | --- | --- |
| `WORKSPACE_UNAVAILABLE` | 无法解析会话工作区 | 搜索或读取缺少作用域 |
| `SEARCH_DISABLED` | `searchEnabled === false` | 搜索 / 读取工具被配置停用 |
| `EMPTY_QUERY` | 查询为空 | 拒绝无意义搜索 |
| `SEMANTIC_DISABLED` | `mode === 'semantic'` | 语义索引未启用 |
| `INDEX_NOT_READY` | 远程 wiki/both、未知模式、分析器不可用或结果无效 | 索引能力不满足当前请求 |
| `INDEX_WAIT_TIMEOUT` | 索引等待超过 `searchIndexWaitMs` 或默认 5000ms | `exact` / `auto` 可降级到原生 grep |
| `GREP_UNAVAILABLE` | 未捕获原始 `grep` | 无法走原生搜索回退 |
| `ABORTED` | 调用方 signal 取消 | 只取消当前等待，不影响共享分析 promise |
| `INVALID_SEARCH_CURSOR` | cursor 签名与当前参数不匹配 | 禁止跨查询复用游标 |
| `STALE_SEARCH_RESULT` | 分页 revision 变化或读取 ref 时文件 hash 变化 | 结果已过期，需重新搜索 |
| `INVALID_SEARCH_REF` | ref 解码失败或版本、路径、行号、hash 不合法 | 拒绝伪造 / 损坏引用 |
| `PATH_OUTSIDE_WORKSPACE` | ref 解析路径越出工作区 | 路径安全检查 |
| `REMOTE_REF_UNSUPPORTED` | host 模式使用本机 ref | 禁止跨环境引用 |
| `READ_UNAVAILABLE` / `INVALID_READ_ARGUMENTS` | 原始 read 缺失或 ref / file_path 均未提供 | 读取参数或宿主能力不完整 |

关键不变量：

- 原生 grep 回退会显式标注 `coverage.source: 'native-grep'` 与 `coverage.incomplete`，不会伪装成完整索引结果。
- 游标绑定查询签名和 revision，保证分页期间结果集合稳定。
- `ref` 绑定文件内容 hash；文件变化后必须重新搜索。
- 更新记录中 `partial` 不推进基线，避免把未消化变化记成已消化。
- 共享索引跨 agent 复用，但上下文信号按 agent 隔离；取消只作用于当前调用方。

## 6. 生命周期、并发与同层模块关系

- `codewiki_search` 与 `codewiki_read` 都声明 `isConcurrencySafe()` 为 `true`；共享状态集中在 `indexes` 与 `contextSignals`，由 `createSearchTools` 的调用方管理生命周期。
- `structureFor` 的共享 `structurePromise` 避免多个 agent 同时重复启动 Python 分析；每个等待者独立挂接 abort 监听。
- `dispose()` 先停止 watcher，再等待对账和结构分析结束；插件级清理最终关闭所有索引。
- `installUpdateReminder` 在会话存在 `CodeWiki.md` 时注入 wiki 维护提醒，与更新记录模块共同服务于“编译后可复盘”的体验；实现见 [index.js](index-js.md)。
- 同层 [root_6_graph_probes](root-6-graph-probes.md) 提供图分析探针，[root_6_analyzer_tests](root-6-analyzer-tests.md) 提供 vendored analyzer 的测试与夹具；它们与本模块共同依赖 Python 分析环境，但不属于会话搜索工具的运行时主路径。
- 原生引擎依赖环境由 `tools/fsoft-engine/setup-env.sh` 准备；配置入口说明见 [cordis.patch.yml](cordis-patch-yml.md)，相关安装与校验脚本见 [root_6_analyzer_tests](root-6-analyzer-tests.md)。
