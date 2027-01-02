---
title: 工作区检索核心组件
type: module
source_files:
  - lib/search/analyzer.js
  - lib/search/cursor.js
  - lib/search/rank.js
  - lib/search/refs.js
  - lib/search/signals.js
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5/engine_5_workspace_search.md
---
# 工作区检索核心组件

## 简介

`engine_5_workspace_search` 是 CodeWiki 插件本地检索能力的算法与契约层，负责五项彼此独立又可组合的职责：

1. **结构分析进程桥**（`lib/search/analyzer.js`）：以受控子进程方式运行 FSoft Python 分析器，产出 `components` / `calls` 调用图。
2. **排序与融合**（`lib/search/rank.js`）：基于调用图的个性化 PageRank、最近读取上下文加权、以及加权倒数排名融合（RRF）。
3. **分页游标**（`lib/search/cursor.js`）：以查询指纹与结果版本号保护的分页机制。
4. **内容寻址引用**（`lib/search/refs.js`）：生成并校验 `codewiki_search` 结果到 `codewiki_read` 之间的稳定引用。
5. **上下文信号**（`lib/search/signals.js`）：按 agent 维护最近读取文件历史，供排序与结果版本使用。

本模块不直接注册工具、不持有 SQLite 索引，而是被 [fsoft-engine.md](fsoft-engine.md) 中的 `lib/search/tools.js::createSearchTools` 编排调用；索引存储由同页的 `lib/search/store.js::WorkspaceIndex` 提供，Python 入口与源码面过滤由 [engine_5_python_runtime.md](engine-5-python-runtime.md) 提供，进程树终止由 [engine_4_engine.md](engine-4-engine.md) 中的 `lib/engine/process-tree.js::terminateProcessTree` 提供，Wiki 可见性与编译产物判定见 [engine_5_quality_gate.md](engine-5-quality-gate.md)。整体模块划分见 [engine_5.md](engine-5.md) 与 [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform.md](workspace-search-quality-and-vendored-fsoft-platform.md)。

### 核心组件清单

| 文件 | 核心导出 | 角色 |
| --- | --- | --- |
| `lib/search/analyzer.js` | `analyzeWorkspace` | 启动并校验 Python 结构分析子进程 |
| `lib/search/rank.js` | `graphPersonalization`、`personalizeHits`、`rrfFuse` | 图个性化、命中加权、多路结果融合 |
| `lib/search/cursor.js` | `cursorPage`、`requestedHitCount` | 游标编码、校验与切片 |
| `lib/search/refs.js` | `encodeSearchRef`、`hashFileContent`、`refForCurrentFile`、`searchRefWindow`、`resolveSearchRef` | 搜索引用的签发、同步窗口解析与校验 |
| `lib/search/signals.js` | `createContextSignals` | 按 agent 记录读取历史与版本向量 |

## 架构与依赖关系

```mermaid
flowchart TB
  subgraph Tools["工具编排层（fsoft-engine.md）"]
    T["lib/search/tools.js::createSearchTools<br/>codewiki_search / codewiki_read"]
    ST["lib/search/store.js::WorkspaceIndex<br/>SQLite FTS5 + 文件/组件/调用表"]
  end

  subgraph This["本模块 engine_5_workspace_search"]
    AN["analyzer.js<br/>analyzeWorkspace"]
    RK["rank.js<br/>graphPersonalization / personalizeHits / rrfFuse"]
    CU["cursor.js<br/>cursorPage / requestedHitCount"]
    RF["refs.js<br/>encodeSearchRef / refForCurrentFile / resolveSearchRef"]
    SG["signals.js<br/>createContextSignals"]
  end

  subgraph External["外部协作组件"]
    PY["lib/engine/python/search_index.py<br/>engine_5_python_runtime.md"]
    PT["lib/engine/process-tree.js<br/>terminateProcessTree"]
    OR["DSH 原始 read / grep 工具"]
  end

  T --> AN
  T --> RK
  T --> CU
  T --> RF
  T --> SG
  T --> ST
  AN --> PY
  AN --> PT
  AN -. "写入 components / calls" .-> ST
  RF --> ST
  SG --> ST
  RK -. "graphData / 命中输入" .-> ST
  SG -. "recentPaths / version" .-> RK
  SG -. "version 参与 revision" .-> CU
  T --> OR
  RF -. "ref 交给 codewiki_read" .-> OR
```

依赖要点：

- `analyzer.js` 依赖 `lib/engine/process-tree.js::terminateProcessTree` 清理超时或被取消的子进程树，避免只杀父进程残留 Python 子进程。
- `refs.js` 从 `lib/search/store.js` 引入 `MAX_FILE_BYTES`（16 MiB）与 `normalizeWorkspace`；`signals.js` 引入 `normalizeWorkspace` 与 `toPosixPath`。三者共享同一套工作区路径规范化语义（Windows 下 `/C/...` → `C:/...`，再 `path.resolve`）。
- `rank.js` 与 `cursor.js` 为纯计算模块，不执行文件 I/O。
- 所有引用最终落到 DSH 原生 `read` 工具执行读取，引用只负责「内容未被修改」的校验与窗口换算。

## 组件详解

### 1. `analyzeWorkspace`：结构分析进程桥

`lib/search/analyzer.js::analyzeWorkspace({ workspace, python, signal, timeoutMs = 5000 })` 通过 `spawn` 启动独立的 Python 进程执行 `lib/engine/python/search_index.py --repo <workspace>`。

- **解释器选择**：`python || process.env.DSH_CODEWIKI_PYTHON || 'python'`。上层 `tools.js::structureFor` 会把配置 `nativeEnginePython` 作为 `python` 传入；该配置与环境变量约定见 [cordis.patch.yml.md](cordis-patch-yml.md)。
- **入口定位**：`pluginRoot` 由 `import.meta.url` 上溯两级得到，`DEFAULT_ENTRY = <pluginRoot>/lib/engine/python/search_index.py`。
- **进程环境**：`cwd = workspace`、`windowsHide: true`、`detached: process.platform !== 'win32'`；环境变量注入 `PYTHONIOENCODING: 'utf-8'`、`PYTHONUTF8: '1'`、`CODEWIKI_NO_KEYRING: '1'`，保证 stdout JSON 编码稳定且不会弹出系统钥匙串。
- **输出约束**：`stdout` 累积为字符串，`stderr` 仅保留尾部 8000 字符用于错误诊断；成功退出码为 `0`，且 `JSON.parse(stdout)` 必须满足 `schemaVersion === 1`、`Array.isArray(components)`、`Array.isArray(calls)`，否则以 `INDEX_NOT_READY: FSoft 分析结果无效` 失败。

```mermaid
flowchart TD
  A["analyzeWorkspace({ workspace, python, signal, timeoutMs })"] --> B["spawn python search_index.py --repo workspace"]
  B --> C["注册 abort 监听与 setTimeout(timeoutMs)"]
  C --> D{"signal.aborted?"}
  D -->|"是"| E["stop('ABORTED: 代码索引分析已取消')"]
  D -->|"否"| F{"等待 child 事件"}
  E --> G["terminateProcessTree(pid, { graceMs: 500 })"]
  H{"超时?"} -->|"是"| I["stop('INDEX_NOT_READY: 分析超过 timeoutMs')"]
  I --> G
  F -->|"error"| J["finish(INDEX_NOT_READY: 无法启动 FSoft 分析器)"]
  F -->|"close, code != 0"| K["finish(INDEX_NOT_READY: 退出码 + stderr)"]
  F -->|"close, code = 0"| L{"JSON 校验<br/>schemaVersion=1 且 components/calls 为数组"}
  L -->|"失败"| M["finish(INDEX_NOT_READY: 分析结果无效)"]
  L -->|"成功"| N["finish(null, value)"]
  G --> O["finish(Error(message) 或 进程终止失败)"]
  N --> P["调用方 index.replaceStructure(analysis)"]
```

**并发与取消语义**：`finish` 用 `settled` 标志保证只兑现一次 Promise，并清理定时器与 abort 监听；`stop` 用 `stopMessage` 防止超时与取消重复触发进程树终止。上层 `tools.js::structureFor` 把 `analyze(...)` 的结果缓存在 `index.structurePromise` 上供多个 agent 共享，且**不把首个调用方的 `signal` 传给 `analyze`**，而是由每个调用方自行监听 `exec.signal` 取消自己的等待，从而避免跨 agent 的取消连坐；共享 Promise 还会挂接空的 `.catch(() => {})` 以避免无等待者时出现未处理拒绝。

**分析器边界**：`lib/engine/python/search_index.py::main` 只输出检索 JSON，不进入 Wiki 生成管线；异常统一转成 `SEARCH_ANALYSIS_FAILED: ...` 写入 stderr 并以退出码 1 结束。其 `_analyze_structure` 使用 `source_surface.py::source_exclude_patterns(repo)` 与 `use_gitignore=True`，再执行 `_analyze_call_graph`，并返回 `coverage.sourceFiles`、`unsupportedFiles`、`supportedLanguages`。详见 [engine_5_python_runtime.md](engine-5-python-runtime.md)。

### 2. `rank.js`：图个性化与结果融合

该模块提供三个互补函数：

- **`graphPersonalization(components, calls, recentPaths, query)`**：构建路径级有向调用图，并返回每个 `path` 的个性化得分 `Map`。
  - 种子 `seeds`：最近读取路径按 `1 / (index + 1)` 累加；若某 `component.name === query`，则其 `path` 额外 `+1`。
  - 归一化：将所有种子权重除以 `totalSeed`（无种子时返回空 `Map`）。
  - 迭代：以 0.15 的传送概率回到种子、0.85 沿 `callerPath → calleePath` 均匀传播，共 30 轮；无出边的终止节点将其 0.85 份额按种子权重重新分配。
- **`personalizeHits(hits, { recentPaths, graphScores })`**：对每个命中计算 `score = (hit.score || 0) * (1 + 0.2 * recentBoost + 0.15 * graphBoost)`，其中 `recentBoost = 1/(index+1)`、`graphBoost = graphScores.get(path) || 0`；结果写入 `scoreBreakdown.context = { recent, graph }`，再按得分降序、原索引升序稳定排序。
- **`rrfFuse(sets, limit = 20)`**：对多个检索通道的结果做加权 RRF 融合，贡献度为 `weight / (60 + index + 1)`。以 `path:line` 为键去重，累加 `score` 并合并 `scoreBreakdown.rrf`、`matchedBy`；当更高优先级 `kind` 出现时替换 `kind`、`symbol`、`endLine`。`KIND_PRIORITY = { definition: 0, reference: 1, exact: 2, lexical: 3 }`，未知类型记为 9。最终排序依次为得分降序、kind 优先级、路径字典序、行号升序，并截断到 `limit`。

```mermaid
flowchart LR
  subgraph Input["输入"]
    C["components / calls<br/>来自 WorkspaceIndex.graphData()"]
    R["recentPaths<br/>来自 createContextSignals().recent()"]
    Q["query"]
    S["多路命中 sets<br/>definition / reference / exact / lexical"]
  end

  subgraph Rank["rank.js"]
    GP["graphPersonalization<br/>种子归一化 + 30 轮传播"]
    PH["personalizeHits<br/>1 + 0.2*recent + 0.15*graph"]
    RF["rrfFuse<br/>weight/(60+index+1) 去重合并"]
  end

  C --> GP
  R --> GP
  Q --> GP
  GP -->|"graphScores"| PH
  R -->|"recentBoost"| PH
  S --> RF
  RF -->|"融合候选命中"| PH
  PH --> OUT["排序后的 hits<br/>含 scoreBreakdown.context / rrf / matchedBy"]
```

在 `tools.js::execute` 中的典型组合：`auto` + 标识符查询 + `corpus !== 'wiki'` 时融合 `searchSymbol(weight=2)`、`searchExact(weight=1)` 和可选的 `wikiIndex.searchExact(weight=5)`；`auto` + 非标识符时融合 `searchLexical` 与 Wiki 词法命中；`symbol` / `references` 模式融合结构命中与 Wiki 精确命中；最后统一经 `personalizeHits` 与 `cursorPage` 输出。`WIKI_FUSION_WEIGHT = 5` 保证已编译 Wiki 的首位命中优先于代码双路命中叠加上限。

### 3. `cursor.js`：游标分页与失效检测

- **`signature(args, mode, query)`**：把 `{ query, mode, corpus: args.corpus || 'code', path: args.path || '', include: args.include || '', limit: args.limit || 20 }` 序列化为 JSON，作为查询指纹。
- **`parse(cursor)`**：`base64url` 解码为 UTF-8 JSON；解析失败抛 `INVALID_SEARCH_CURSOR: cursor 不是有效的分页游标`。
- **`requestedHitCount(args, mode, query)`**：无游标时返回 `limit + 1`，有游标时校验签名与 `Number.isInteger(cursor.offset) && cursor.offset >= 0` 后返回 `cursor.offset + limit + 1`。多取一条用于探测是否还有下一页，从而保证分页切片不丢失候选。
- **`cursorPage(hits, args, mode, query, revision)`**：校验签名一致、校验 `cursor.revision === revision`（不一致抛 `STALE_SEARCH_RESULT: 分页期间结果已变化，请重新搜索`），切片 `hits.slice(offset, offset + limit)`；若 `hits.length > offset + limit` 则生成 `{ signature, offset: offset + limit, revision }` 的 `base64url` 作为 `nextCursor`，否则为 `null`。

在 `tools.js` 中，`revision` 由索引版本号与上下文版本拼接而成：`${index.revision}:${wikiIndex.revision}:${contextSignals.version(exec.agent)}`。因此索引对账（`reconcile` / `replaceStructure`）或读取历史变化都会使旧游标失效。

```mermaid
sequenceDiagram
  participant A as "调用方 Agent"
  participant T as "tools.js::search"
  participant C as "cursor.js"
  participant S as "WorkspaceIndex / signals"
  A->>T: "codewiki_search(query, mode, limit, cursor?)"
  T->>S: "读取 revision 与 contextSignals.version(agent)"
  T->>C: "requestedHitCount(args, mode, query)"
  C-->>T: "offset + limit + 1 或 INVALID_SEARCH_CURSOR"
  T->>T: "检索 + rrfFuse + personalizeHits"
  T->>C: "cursorPage(ranked, args, mode, query, revision)"
  C->>C: "校验 signature 与 revision"
  C-->>T: "{ hits: page, nextCursor }"
  T-->>A: "JSON 结果含 nextCursor"
  A->>T: "下一页请求携带 nextCursor"
  T->>C: "cursorPage(..., revision)"
  C-->>T: "revision 不符则 STALE_SEARCH_RESULT"
```

### 4. `refs.js`：内容寻址搜索引用

`codewiki_search` 返回的每条命中都带有 `ref`，`codewiki_read` 通过该 `ref` 定位并校验文件窗口，避免把过时行号当作当前内容返回。

- **`encodeSearchRef(hit)`**：将 `{ v: 1, path: hit.path, line: hit.line, endLine: hit.endLine, hash: hit.contentHash }` 做 `base64url` 编码。
- **`hashFileContent(absolute)`**：以 1 MiB 缓冲区流式计算整文件 SHA-256 `fullHash`；当 `size > MAX_FILE_BYTES`（16 MiB）时额外计算前 16 MiB 的 `prefixHash`，返回 `{ size, fullHash, prefixHash }`。文件不存在抛 `STALE_SEARCH_RESULT: 文件已移动或删除，请重新搜索`；每轮读取后 `await setImmediate` 让出事件循环，避免大文件哈希阻塞 DSH 主线程与同进程工具调用。
- **`refForCurrentFile(workspace, filePath, line, endLine = line, expectedHash = null, digest = null)`**：
  1. `normalizeWorkspace` 后 `path.resolve`，并校验绝对路径仍位于工作区内，否则 `PATH_OUTSIDE_WORKSPACE`。
  2. 复用传入的 `digest` 或调用 `hashFileContent`；使用 `indexedHash = size > MAX_FILE_BYTES ? prefixHash : fullHash` 与 `expectedHash`（即索引中的 `contentHash`）比对，不一致抛 `STALE_SEARCH_RESULT: 返回前复核发现文件已变化，请重新搜索`。
  3. 行号规范化：`startLine = max(1, 整数 line)`，`endLine` 不小于 `startLine` 且不超过 `startLine + 1999`（单次引用最多 2000 行），路径转 POSIX 相对路径后调用 `encodeSearchRef`。
- **`parseSearchRef(ref)`**：`base64url` 解码后校验 `v === 1`、非空字符串 `path`、行号合法性（`line >= 1`、`endLine >= line`、窗口 ≤ 2000 行）、以及 64 位小写十六进制 `hash`，否则 `INVALID_SEARCH_REF`。
- **`searchRefWindow(ref)`**：同步返回 `{ offset: value.line, limit: value.endLine - value.line + 1 }`。因为 `output.render` 是同步的，无法调用异步的 `resolveSearchRef`，`tools.js` 在 `codewiki_read.output.render` 中用它回填 `file_path` 与窗口参数给原生 `render`。
- **`resolveSearchRef(ref, workspace)`**：解析引用、校验路径位于工作区、重新 `hashFileContent` 并要求 `digest.fullHash === value.hash`（注意此处始终比较全量哈希），随后返回 `{ file_path: absolute, offset: value.line, limit: value.endLine - value.line + 1 }` 供原生 `read` 执行。

```mermaid
sequenceDiagram
  participant A as "Agent"
  participant TS as "tools.js::codewiki_search"
  participant RF as "refs.js"
  participant TR as "tools.js::codewiki_read"
  participant OR as "DSH 原始 read"
  A->>TS: "查询命中 hits（含 contentHash）"
  TS->>RF: "hashFileContent + refForCurrentFile(..., expectedHash)"
  RF->>RF: "工作区边界 + indexedHash 复核 + 窗口限幅"
  RF-->>TS: "base64url ref"
  TS-->>A: "presentHits() 输出 hits[].ref"
  A->>TR: "codewiki_read({ ref })"
  TR->>RF: "resolveSearchRef(ref, workspace)"
  RF->>RF: "parseSearchRef + fullHash 复核"
  RF-->>TR: "{ file_path, offset, limit }"
  TR->>OR: "execute(mapped, exec)"
  OR-->>TR: "读取结果"
  TR->>TR: "recordRead(exec, result.path || mapped.file_path)"
  TR-->>A: "读取结果"
```

### 5. `createContextSignals`：读取历史上下文信号

`lib/search/signals.js::createContextSignals()` 返回基于 `WeakMap` 的信号对象，以 `agent` 对象为键，避免 agent 销毁后残留历史：

- **`record(agent, workspace, filePath)`**：忽略空 `agent` 或空 `filePath`；`normalizeWorkspace` 后校验路径位于工作区，转 POSIX 相对路径；去重并置顶，保留最近 20 条。
- **`recent(agent)`**：返回该 agent 的相对路径数组（新→旧）。
- **`version(agent)`**：以 `|` 拼接历史，作为上下文版本指纹。

信号来源包括 `codewiki_read` 的 `recordRead` 以及 `tools.js` 暴露的 `recordObservation(filePath, exec)`；`recent` 进入 `graphPersonalization` 作为种子并参与 `personalizeHits` 的 `recentBoost`，`version` 进入分页 `revision`。

## 端到端检索数据流

```mermaid
flowchart TD
  Q["Agent 调用 codewiki_search"] --> G{"exec.host / regex / 直指文件 / 短精确查询?"}
  G -->|"是"| NG["nativeSearch<br/>调用 DSH 原始 grep + cursorPage"]
  G -->|"否"| IX["indexFor(workspace, code/wiki)<br/>reconcile() + watcher"]
  IX --> ST["graphPersonalization 所需 graphData<br/>searchSymbol / searchExact / searchLexical"]
  ST --> SR["structureFor<br/>必要时 analyzeWorkspace → replaceStructure"]
  SR --> RK["rrfFuse + personalizeHits<br/>结合 recentPaths"]
  RK --> CP["cursorPage(ranked, args, mode, query, revision)"]
  CP --> PH["presentHits<br/>refForCurrentFile 逐条签发 ref"]
  PH --> RES["返回 hits / nextCursor / indexStatus / coverage / timing"]
  NG --> RES
  RES --> RD["codewiki_read(ref)<br/>resolveSearchRef → 原始 read → recordRead"]
  RD --> SG["signals.record 更新 recent / version"]
  SG -. "下一轮排序与 revision" .-> RK
```

降级策略由 `tools.js` 统一决策，与本模块的错误契约配合：索引等待超时且为 `exact` / `auto` 时回退 `nativeSearch(indexStatus='building')`；文件被截断（`truncatedFiles() > 0`）或范围未被覆盖时回退原生 grep；结构分析返回 `INDEX_NOT_READY` 时 `auto` 模式可进入 `degraded` 状态继续返回精确命中，而 `symbol` / `references` 模式则直接抛出。

## 错误码契约

| 错误码 | 来源 | 含义与处理 |
| --- | --- | --- |
| `ABORTED: 代码索引分析已取消` | `analyzer.js::stop` | `signal` 中止；先 `terminateProcessTree` 再拒绝 Promise |
| `INDEX_NOT_READY: FSoft 分析超过 ...ms` | `analyzer.js::stop` | 超过 `timeoutMs`（默认 5000ms）；`auto` 模式可降级为精确结果 |
| `INDEX_NOT_READY: 无法启动 FSoft 分析器` | `analyzer.js` `child.on('error')` | Python 解释器不存在或启动失败，需检查闭合 venv 环境 |
| `INDEX_NOT_READY: FSoft 分析退出码 ...` | `analyzer.js` `child.on('close')` | 分析器非零退出，附带 stderr 尾部诊断；常见原因是依赖不闭合 |
| `INDEX_NOT_READY: FSoft 分析结果无效` | `analyzer.js` | JSON 解析失败或缺少 `schemaVersion` / `components` / `calls` |
| `INVALID_SEARCH_CURSOR` | `cursor.js::parse`、`requestedHitCount`、`cursorPage` | 游标格式非法、查询指纹不匹配或 offset 无效，需重新搜索 |
| `STALE_SEARCH_RESULT` | `cursor.js::cursorPage`、`refs.js` | 分页期间 revision 变化，或返回前复核发现文件变化 / 删除，需重新搜索 |
| `INVALID_SEARCH_REF` | `refs.js::parseSearchRef` | ref 版本、路径、行号范围或 SHA-256 hash 不合法 |
| `PATH_OUTSIDE_WORKSPACE` | `refs.js::refForCurrentFile`、`resolveSearchRef` | 命中或引用路径越出当前工作区，拒绝读取 |

## 配置与运行环境

- **Python 解释器**：`analyzeWorkspace` 的参数 `python` 来自 `codewiki` 配置的 `nativeEnginePython`，未配置时读取 `DSH_CODEWIKI_PYTHON`，最终回落 `'python'`。配置说明见 [cordis.patch.yml.md](cordis-patch-yml.md)；独立闭合 venv 的构建脚本为 `tools/fsoft-engine/setup-env.sh`（使用 `locked-requirements.txt` 以 `--no-deps` 安装冻结快照、`pip check` 验证依赖闭合、预下载 tree-sitter grammar 并做 import 冒烟），详见 [fsoft-engine.md](fsoft-engine.md)。
- **等待与开关**：`searchIndexWaitMs`（默认 5000ms）同时控制 `indexFor` 等待超时与 `analyzeWorkspace` 的 `timeoutMs`；`searchEnabled === false` 时工具层拒绝搜索与读取；`searchEnabled` 还作为 `WorkspaceIndex` 的 `isEnabled` 回调控制后台 watcher 对账。
- **运行时要求**：`package.json` 声明 `"node": ">=24.9.0"`（依赖 `node:sqlite`、`path.matchesGlob` 等能力）与 `"dsh": ">=0.2.0-rc.0 <0.5.0-0"`，运行时依赖为 `@deepseek-ai/schemastery` 与 `@vscode/ripgrep`。打包清单包含 `lib`、`tools/fsoft-engine/setup-env.sh` 等，见 [fsoft-engine.md](fsoft-engine.md) 中的 `package.json` 说明。
