---
title: search：工作区检索的 analyzer、rank、cursor、refs 与 signals 支撑层
type: module
source_files:
  - lib/search/analyzer.js
  - lib/search/cursor.js
  - lib/search/rank.js
  - lib/search/refs.js
  - lib/search/signals.js
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5/search.md
---
# search：工作区检索的 analyzer、rank、cursor、refs 与 signals 支撑层

`search` 是 `@ikliml666/dsh-codewiki`（见 `package.json`）工作区检索子系统的**算法与协议支撑层**，由五个彼此解耦的模块构成：

| 文件 | 核心导出 | 职责 |
| --- | --- | --- |
| `lib/search/analyzer.js` | `analyzeWorkspace` | 在独立 Python 子进程中运行 FSoft 结构分析，产出 `{ schemaVersion, components, calls, coverage }` |
| `lib/search/rank.js` | `graphPersonalization`、`personalizeHits`、`rrfFuse` | 调用图个性化、上下文加权重排、多路结果 RRF 融合 |
| `lib/search/cursor.js` | `cursorPage`、`requestedHitCount` | base64url 分页游标签名、偏移计算与修订号一致性校验 |
| `lib/search/refs.js` | `encodeSearchRef`、`hashFileContent`、`refForCurrentFile`、`resolveSearchRef`、`searchRefWindow` | 内容哈希绑定型搜索引用（ref）的编码、生成、解析与新鲜度复核 |
| `lib/search/signals.js` | `createContextSignals` | 按 agent 维护最近读取路径的上下文信号 |

这五个模块**不直接注册宿主工具**：工具注册、`WorkspaceIndex` 索引引擎、`codewiki_search` / `codewiki_read` 的执行决策树与原生 grep 回退由 [fsoft-engine_search](fsoft-engine-search.md) 描述；宿主侧 `installSearchTools` 的注入与生命周期由 [Extension_UI,_Command_Controller,_and_Host_Integration.md](extension-ui-command-controller-and-host-integration.md) 描述；进程树终止原语见 [engine_4](engine-4.md)。本页聚焦「分析进程边界、排序融合、分页、引用、信号」这五块可独立测试的纯逻辑与 I/O 边界。

统一的架构约束只有一条：**绝不把过时、截断或位置漂移的结果伪装为完整且可读的结果**。结构分析失败/超时升级为 `INDEX_NOT_READY`，游标失效升级为 `INVALID_SEARCH_CURSOR` / `STALE_SEARCH_RESULT`，引用解码或哈希复核失败升级为 `INVALID_SEARCH_REF` / `STALE_SEARCH_RESULT` / `PATH_OUTSIDE_WORKSPACE`。

---

## 1. 架构与依赖关系

```mermaid
flowchart TB
  subgraph Host["宿主集成与工具层"]
    Install["index.js::installSearchTools"]
    Tools["lib/search/tools.js::createSearchTools<br/>codewiki_search / codewiki_read"]
    Store["lib/search/store.js::WorkspaceIndex<br/>MAX_FILE_BYTES / normalizeWorkspace"]
  end

  subgraph Search["search 支撑层（本页）"]
    Analyzer["analyzer.js::analyzeWorkspace"]
    Rank["rank.js<br/>graphPersonalization / personalizeHits / rrfFuse"]
    Cursor["cursor.js<br/>requestedHitCount / cursorPage"]
    Refs["refs.js<br/>encodeSearchRef / hashFileContent<br/>refForCurrentFile / resolveSearchRef / searchRefWindow"]
    Signals["signals.js::createContextSignals"]
  end

  subgraph External["底层依赖"]
    PyEntry["lib/engine/python/search_index.py::main<br/>FSoft AnalysisService"]
    ProcTree["lib/engine/process-tree.js::terminateProcessTree"]
    Fs["node:fs / node:crypto"]
  end

  Install -->|"createContextSignals / record(fs/observed)"| Signals
  Install --> Tools
  Tools -->|"结构分析"| Analyzer
  Tools -->|"融合与重排"| Rank
  Tools -->|"分页"| Cursor
  Tools -->|"生成/解析 ref"| Refs
  Tools -->|"record / recent / version"| Signals
  Tools --> Store
  Analyzer --> PyEntry
  Analyzer --> ProcTree
  Refs --> Store
  Refs --> Fs
  Signals --> Store
```

依赖方向严格单向：`tools.js` → `search/*` → `store.js` / `process-tree.js`；`search/*` 内部仅 `refs.js` 与 `signals.js` 复用 `store.js` 的 `normalizeWorkspace`、`toPosixPath`、`MAX_FILE_BYTES`，其余模块均为零插件依赖的纯计算或独立进程封装，便于替换与单测。

---

## 2. `analyzer.js::analyzeWorkspace`：独立 Python 结构分析边界

### 2.1 启动参数与环境变量

```js
analyzeWorkspace({ workspace, python, signal, timeoutMs = 5000 })
```

- `DEFAULT_ENTRY` 由 `import.meta.url` 上溯两级到插件根目录后拼装为 `lib/engine/python/search_index.py`，不依赖进程 `cwd`。
- 解释器优先级：显式 `python` → `process.env.DSH_CODEWIKI_PYTHON` → `'python'`。在 `tools.js::structureFor` 中由配置项 `nativeEnginePython` 传入，与 `cordis.patch.yml` 中 `nativeEnginePython` 的说明一致（留空则落到环境变量，不做「找一个可用解释器」的启发式）。
- `spawn(command, [DEFAULT_ENTRY, '--repo', workspace], { cwd: workspace, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })`。
- 子进程环境强制注入 `PYTHONIOENCODING=utf-8`、`PYTHONUTF8=1`、`CODEWIKI_NO_KEYRING=1`：保证 stdout JSON 与中文路径编码稳定，并避免触发系统钥匙串弹窗。
- `detached: true`（POSIX）让子进程自成一个进程组，配合 `terminateProcessTree` 一次清理 Python 及其派生子进程；Windows 上走 `taskkill /T /F`。

### 2.2 超时、取消与进程树清理

`finish(error, value)` 保证 Promise 只结算一次，并在结算时清理 `timer` 与 `signal` 上的 `abort` 监听。`stop(message)` 负责「先杀树、再报错」，通过 `stopMessage` 防止重复触发：

```mermaid
sequenceDiagram
  participant Caller as structureFor / AbortSignal
  participant AW as analyzer.js::analyzeWorkspace
  participant Child as Python search_index.py
  participant PT as process-tree.js

  Caller->>AW: analyzeWorkspace({workspace, python, signal, timeoutMs})
  AW->>Child: spawn(DEFAULT_ENTRY, --repo workspace, detached)
  alt signal 已中止
    Caller->>AW: onAbort()
    AW->>PT: terminateProcessTree(child.pid, {graceMs: 500})
    PT-->>AW: 已终止
    AW-->>Caller: reject ABORTED: 代码索引分析已取消
  else timeoutMs 到期
    AW->>PT: terminateProcessTree(child.pid, {graceMs: 500})
    AW-->>Caller: reject INDEX_NOT_READY: FSoft 分析超过 Nms
  else 子进程正常退出
    Child-->>AW: stdout JSON / stderr（保留末 8000 字符）
    AW->>AW: JSON.parse + 校验 schemaVersion===1 && arrays
    AW-->>Caller: resolve({schemaVersion, components, calls, coverage})
  else spawn error / 非零退出 / JSON 非法
    AW-->>Caller: reject INDEX_NOT_READY: 具体原因 + stderr
  end
```

错误码与诊断信息：

| 场景 | 抛出的错误 |
| --- | --- |
| `signal.aborted` 或运行中 abort | `ABORTED: 代码索引分析已取消` |
| 超过 `timeoutMs`（默认 5000ms） | `INDEX_NOT_READY: FSoft 分析超过 ${timeoutMs}ms，请稍后重试` |
| 进程树终止失败 | `INDEX_NOT_READY`/`ABORTED` 原消息追加 `; 进程终止失败：${error?.message || error}` |
| `spawn` 失败 | `INDEX_NOT_READY: 无法启动 FSoft 分析器：${error.message}` |
| 退出码非 0 | `INDEX_NOT_READY: FSoft 分析退出码 ${code}：${stderr.trim()}` |
| JSON 解析失败或字段缺失 | `INDEX_NOT_READY: FSoft 分析结果无效：${error.message}; ${stderr.trim()}` |

`stderr` 只保留末尾 8000 字符，避免 Python 异常栈撑爆内存；stdout 全量缓冲后一次性 `JSON.parse`。校验条件为 `value.schemaVersion === 1 && Array.isArray(value.components) && Array.isArray(value.calls)`。

### 2.3 Python 侧契约（`lib/engine/python/search_index.py`）

`main()` 解析 `--repo` 并调用 `analyze(Path(args.repo).resolve())`，异常时向 stderr 输出 `SEARCH_ANALYSIS_FAILED: {exc}` 并返回 1；成功时向 stdout 输出单行紧凑 JSON（`ensure_ascii=False`，`separators=(",", ":")`）后加换行。

`analyze(repo)` 是**只读检索分析入口**，不进入 Wiki 生成管线：

1. 以 `AnalysisService()._analyze_structure(repo, include_patterns=None, exclude_patterns=source_exclude_patterns(repo), use_gitignore=True)` 枚举源码结构（排除规则来自 `lib/engine/python/source_surface.py`，参见 [engine_5_engine](engine-5-engine.md)）。
2. 以 `service._analyze_call_graph(structure["file_tree"], repo)` 构建组件与调用关系。
3. 仅投影必要字段：
   - `components`：`id`、`name`、`component_type`、`relative_path`（`\` 归一为 `/`）、`start_line`、`end_line`、`language`；
   - `calls`：`caller`、`callee`、`call_line`、`is_resolved`；
   - `coverage`：`sourceFiles`、`unsupportedFiles`、`supportedLanguages`。

`tools.js::structureFor` 把这份结果交给 `WorkspaceIndex.replaceStructure` 落库到 `components` / `calls` 表，随后支撑 `symbol` 与 `references` 模式以及 `graphPersonalization`。共享的 `index.structurePromise` 不绑定首个调用方的 `signal`，每个调用方各自注册 `onAbort` 仅取消自身等待，从而避免跨 agent 取消连坐。

---

## 3. `rank.js`：RRF 融合、上下文加权与调用图个性化

### 3.1 结果种类优先级

```js
const KIND_PRIORITY = { definition: 0, reference: 1, exact: 2, lexical: 3 }
```

数值越小越优先，未知 kind 记为 `9`。该优先级同时用于 RRF 融合时的代表命中升级与最终稳定排序。

### 3.2 `graphPersonalization`：30 轮带阻尼的调用图传播

`graphPersonalization(components, calls, recentPaths, query)` 返回一个 `Map<path, rank>`：

1. **种子构造**：`recentPaths` 按位置衰减 `1 / (index + 1)` 累加；`components` 中 `component.name === query` 的所在路径再 `+1`。若种子总和为 0，直接返回空 Map（无上下文信号，不做图传播）。
2. **归一化与图构建**：种子除以 `totalSeed` 归一；以 `components[].path` 与 `calls[].callerPath` / `calls[].calleePath` 构成节点集合 `paths`，`outgoing` 记录 `callerPath → Set<calleePath>`。
3. **迭代 30 轮**：
   - 新值初值 `next[path] = 0.15 * seed[path]`（阻尼系数 0.15）；
   - 有出边的节点把 `0.85 * rank` 均分给所有目标；
   - 无出边的「悬挂节点」把 `0.85 * rank` 按种子权重比例回灌给所有种子节点。
4. 返回最终 `ranks`，供 `personalizeHits` 使用。

> 调用图数据并非直接取自 `analyzeWorkspace` 的原始 JSON，而是经 `WorkspaceIndex.graphData()` 过滤后的文件路径级 `{ components, calls }`（只保留 `is_resolved = 1` 且两端组件均存在的调用边），并在 `tools.js::respond` 中以 `${index.revision}:${query}:${recentPaths.join(',')}` 为键缓存在 `index.graphCache`，避免重复计算。

### 3.3 `personalizeHits`：局部上下文提权

```js
score' = score * (1 + 0.2 * recentBoost + 0.15 * graphBoost)
```

- `recentBoost = recent.get(hit.path) || 0`，其中 `recent` 由 `recentPaths` 按 `1 / (index + 1)` 构造；
- `graphBoost = graphScores.get(hit.path) || 0`；
- 在 `hit.scoreBreakdown.context` 中写入 `{ recent, graph }` 保证可解释性；
- 以 `{ hit, index }` 包装后按 `score` 降序、`index` 升序稳定排序，再还原为 `hit` 数组。最大加成系数为 `1 + 0.2 + 0.15 = 1.35`；这也是 [fsoft-engine_search](fsoft-engine-search.md) 中 `WIKI_FUSION_WEIGHT = 5` 的推导依据之一。

### 3.4 `rrfFuse`：多路结果倒数排名融合

`rrfFuse(sets, limit = 20)` 将多个 `{ hits, weight }` 结果集按 `${hit.path}:${hit.line}` 归并：

- 单条贡献 `contribution = weight / (60 + index + 1)`（RRF 常数 60），权重缺省为 `1`；
- 首次出现时复制 hit，置 `score = contribution`、`scoreBreakdown.rrf = contribution`、`matchedBy = [hit.kind]`；
- 重复命中时累加 `score`、合并 `scoreBreakdown` 并更新 `rrf` 为累计分、`matchedBy` 取 `kind` 并集；若新命中 `kind` 的 `KIND_PRIORITY` 更小，则升级代表 `kind`，并用新命中的 `symbol` / `endLine` 补齐空缺；
- 最终按 `score` 降序 → `KIND_PRIORITY` 升序 → `path.localeCompare` → `line` 升序排序，并 `slice(0, limit)`。

在 `tools.js` 中典型权重组合为：`auto` + 标识符 → `symbol × 2 + exact × 1 + wikiExact × 5`；`auto` + 非标识符 → `codeLexical × 1 + wikiLexical × 5`；`symbol` / `references` → `结构结果 × 2 + wikiExact × 5`。

```mermaid
flowchart LR
  A["多路结果集<br/>symbol / exact / lexical / wiki"] --> B["rrfFuse<br/>weight / (60 + rank + 1)"]
  B --> C["graphPersonalization<br/>30 轮调用图传播"]
  C --> D["personalizeHits<br/>× (1 + 0.2·recent + 0.15·graph)"]
  D --> E["cursorPage<br/>分页 + 修订校验"]
  E --> F["presentHits → refs.js<br/>生成 ref"]
```

---

## 4. `cursor.js`：有界分页与游标一致性

### 4.1 游标签名

`signature(args, mode, query)` 以 `JSON.stringify` 规范化以下字段，作为游标防篡改签名：

```js
{ query, mode, corpus: args.corpus || 'code', path: args.path || '',
  include: args.include || '', limit: args.limit || 20 }
```

`parse(cursor)` 对游标做 `Buffer.from(String(cursor), 'base64url').toString('utf8')` 后 `JSON.parse`，失败抛 `INVALID_SEARCH_CURSOR: cursor 不是有效的分页游标`。

### 4.2 `requestedHitCount(args, mode, query)`

供调用方一次性多取一条以判断是否存在下一页：

- 无 `args.cursor`：返回 `limit + 1`；
- 有 `args.cursor`：校验 `cursor.signature === signature(args, mode, query)`（否则 `INVALID_SEARCH_CURSOR: cursor 与当前查询参数不匹配`），校验 `Number.isInteger(cursor.offset) && cursor.offset >= 0`（否则 `INVALID_SEARCH_CURSOR: cursor 偏移无效`），返回 `cursor.offset + limit + 1`。

### 4.3 `cursorPage(hits, args, mode, query, revision)`

```mermaid
flowchart TD
  A["cursorPage(hits, args, mode, query, revision)"] --> B{"args.cursor 存在?"}
  B -->|否| C["offset = 0"]
  B -->|是| D["parse(cursor) base64url"]
  D --> E{"signature 匹配?"}
  E -->|否| Err1["INVALID_SEARCH_CURSOR<br/>cursor 与当前查询参数不匹配"]
  E -->|是| F{"cursor.revision === revision?"}
  F -->|否| Err2["STALE_SEARCH_RESULT<br/>分页期间结果已变化"]
  F -->|是| G["offset = cursor.offset"]
  C --> H["page = hits.slice(offset, offset + limit)"]
  G --> H
  H --> I{"hits.length > offset + limit?"}
  I -->|是| J["nextCursor = base64url({signature, offset+limit, revision})"]
  I -->|否| K["nextCursor = null"]
```

`revision` 的构造在 `tools.js::respond` 中为 `${index.revision}:${wikiIndex.revision}:${contextSignals.version(exec.agent)}`（单语料时省略 wikiIndex），因此索引变更或读取历史变化都会使旧游标立即失效并提示重新搜索；`nativeSearch` 则以全部原生匹配与 `incomplete` 计算 SHA-256 作为 `revision`。

---

## 5. `refs.js`：内容哈希绑定型搜索引用

ref 是 `codewiki_search` 命中与 `codewiki_read` 读取之间的**防漂移凭证**：命中时生成，读取时复核，任何文件内容变化都会使旧 ref 失效。

### 5.1 编码格式与解析

`encodeSearchRef(hit)` 生成 base64url 编码的 JSON：

```json
{ "v": 1, "path": "<相对工作区 POSIX 路径>", "line": 12, "endLine": 12, "hash": "<sha256 hex>" }
```

`parseSearchRef(ref)` 校验：

| 字段 | 约束 | 失败错误 |
| --- | --- | --- |
| base64url JSON | 可解析 | `INVALID_SEARCH_REF: ref 不是有效的搜索引用` |
| `v` | `=== 1` | `INVALID_SEARCH_REF: 搜索引用的版本、路径、行号或内容 hash 不合法` |
| `path` | 非空字符串 | 同上 |
| `line` / `endLine` | 整数、`line >= 1`、`endLine >= line`、`endLine - line + 1 <= 2000` | 同上 |
| `hash` | `/^[a-f0-9]{64}$/` | 同上 |

### 5.2 `hashFileContent`：分块哈希与事件循环让出

`hashFileContent(absolute)` 使用 `fs.promises.open(absolute, 'r')`：

- `ENOENT` → `STALE_SEARCH_RESULT: 文件已移动或删除，请重新搜索`；
- 以 `handle.stat()` 的真实大小为准，按 1MiB 缓冲分块读取，同时更新 `full`（整文件 SHA-256）与可选 `prefix`（仅当 `size > MAX_FILE_BYTES`，即 16MiB，覆盖前 16MiB）；
- 每块后 `await new Promise(resolve => setImmediate(resolve))`，让出事件循环，避免大文件哈希阻塞 DSH 主线程与同进程工具调用；
- `finally` 中关闭句柄；返回 `{ size, fullHash, prefixHash }`（未超限文件时 `prefixHash === fullHash`）。

### 5.3 `refForCurrentFile`：返回前复核与行窗口裁剪

`refForCurrentFile(workspace, filePath, line, endLine = line, expectedHash = null, digest = null)`：

1. `normalizeWorkspace(workspace)` + `path.resolve(root, filePath)`，校验绝对路径必须等于 `root` 或以 `root + path.sep` 开头，否则 `PATH_OUTSIDE_WORKSPACE: 搜索结果超出当前工作区`；
2. 使用传入 `digest` 或调用 `hashFileContent(absolute)`；
3. 计算 `indexedHash = content.size > MAX_FILE_BYTES ? content.prefixHash : content.fullHash`，若 `expectedHash` 存在且不等，抛 `STALE_SEARCH_RESULT: 返回前复核发现文件已变化，请重新搜索`（与 `WorkspaceIndex` 索引时记录的大文件 `prefixHash` 口径保持一致）；
4. 行窗口规范化：`startLine = max(1, 整数 line ? line : 1)`，`requestedEnd = 整数且 >= startLine ? endLine : startLine`，`boundedEnd = min(requestedEnd, startLine + 1999)`（最多 2000 行）；
5. 相对路径转 POSIX 分隔符，调用 `encodeSearchRef({ path: relative, line: startLine, endLine: boundedEnd, contentHash: content.fullHash })`。注意 ref 内始终携带**整文件** `fullHash`。

### 5.4 `resolveSearchRef` 与 `searchRefWindow`

- `resolveSearchRef(ref, workspace)`：解析 ref → 工作区边界校验 → `hashFileContent` → 要求 `digest.fullHash === value.hash`（否则 `STALE_SEARCH_RESULT: 文件已变化，请重新搜索后再读取`）→ 返回 `{ file_path: absolute, offset: value.line, limit: value.endLine - value.line + 1 }`，供 `codewiki_read` 委托 `originalRead.execute`。
- `searchRefWindow(ref)`：同步版本，只解析并返回 `{ offset, limit }`。因为 `output.render` 是同步的，无法走异步 `resolveSearchRef`，而 ref 自身已携带窗口范围；`codewiki_read` 的 `output.render` 用它把 `value.path` 与窗口回填给原生 `read` 的渲染器，避免缺失 `file_path` / `limit` 导致报错或丢失 `Output capped` 提示。

```mermaid
sequenceDiagram
  participant Idx as WorkspaceIndex / nativeSearch
  participant RF as refs.js
  participant Tool as codewiki_search / codewiki_read
  participant FS as 文件系统

  Idx->>RF: refForCurrentFile(workspace, path, line, endLine, expectedHash, digest)
  RF->>FS: hashFileContent (若未传 digest)
  FS-->>RF: {size, fullHash, prefixHash}
  RF->>RF: 路径边界 + expectedHash 复核 + 行窗口裁剪
  RF-->>Idx: encodeSearchRef → base64url ref
  Idx-->>Tool: hits[].ref
  Note over Tool: 用户稍后调用 codewiki_read({ref})
  Tool->>RF: resolveSearchRef(ref, workspace)
  RF->>RF: parseSearchRef + 路径边界
  RF->>FS: hashFileContent(absolute)
  FS-->>RF: {fullHash}
  RF->>RF: fullHash === value.hash ?
  RF-->>Tool: {file_path, offset, limit}
  Tool->>Tool: originalRead.execute(mapped)
```

---

## 6. `signals.js::createContextSignals`：上下文读取信号

`createContextSignals()` 以 `WeakMap` 按 `agent` 对象隔离历史（agent 被回收时历史自动释放，无需显式清理），返回三个方法：

| 方法 | 行为 |
| --- | --- |
| `record(agent, workspace, filePath)` | 忽略空 `agent` / 空 `filePath`；`normalizeWorkspace` + `path.resolve` 后校验工作区边界（越界静默忽略）；转相对 POSIX 路径；去重并置于队首，最多保留 20 条 |
| `recent(agent)` | 返回最多 20 条最近读取路径数组（最近在前），无记录返回 `[]` |
| `version(agent)` | 以 `'|'` 拼接 `recent(agent)`，作为搜索修订号的一部分；无记录返回 `''` |

信号来源有三处，均汇聚到同一个 `contextSignals` 实例（`index.js::installSearchTools` 创建后传给每个 agent 的 `createSearchTools`，与 `indexes` 一同共享，见 [index.js](index-js.md)）：

1. `index.js::installSearchTools` 监听宿主 `fs/observed`，仅接受 `!exec.host`、`exec.name === 'read'`、`info.kind === 'present'`、`exec.agent` 与 `target.displayPath` 存在的事件，并以 `workingDirectory?.get?.(session) || session?.header?.cwd` 作为工作区；
2. `createSearchTools().recordObservation(filePath, exec)` 显式写入；
3. `codewiki_read.execute` 两条分支（ref 与 file_path）在 `originalRead.execute` 成功后调用 `recordRead(exec, result.path || mapped.file_path)`。

信号消费链路：`recent(agent)` → `personalizeHits` 的 `recentBoost` 与 `graphPersonalization` 的种子；`version(agent)` → `respond` 的 `revision` → `cursorPage` 的过期判定。于是「读取某个文件」不仅影响下一次搜索的排序，也会让尚未翻完的分页游标失效，避免用户在新上下文下继续旧分页。

```mermaid
flowchart LR
  A["fs/observed read present"] --> S["createContextSignals"]
  B["codewiki_read 成功"] --> S
  C["recordObservation"] --> S
  S -->|"recent(agent) 最近 20 路径"| G["graphPersonalization 种子<br/>personalizeHits recentBoost"]
  S -->|"version(agent) 拼接串"| R["respond.revision → cursorPage"]
```

---

## 7. 端到端数据流与错误语义

```mermaid
sequenceDiagram
  participant Agent as DSH Agent
  participant Tools as lib/search/tools.js
  participant AW as analyzer.js
  participant Py as search_index.py
  participant Rank as rank.js
  participant Cur as cursor.js
  participant RF as refs.js
  participant Sig as signals.js

  Agent->>Tools: codewiki_search({query, mode, corpus, limit, cursor})
  Tools->>Sig: version(agent) / recent(agent)
  opt 需要结构分析（symbol / references / auto 标识符）
    Tools->>AW: analyzeWorkspace({workspace, python, signal, timeoutMs})
    AW->>Py: spawn --repo workspace
    Py-->>AW: stdout JSON 或 stderr SEARCH_ANALYSIS_FAILED
    AW-->>Tools: {schemaVersion, components, calls, coverage}
    Tools->>Tools: WorkspaceIndex.replaceStructure
  end
  Tools->>Rank: rrfFuse(sets, wanted)
  Tools->>Rank: graphPersonalization(graphData, recentPaths, query)
  Tools->>Rank: personalizeHits(hits, {recentPaths, graphScores})
  Rank-->>Tools: 已重排 hits
  Tools->>Cur: requestedHitCount + cursorPage(ranked, args, mode, query, revision)
  Cur-->>Tools: {hits: page, nextCursor}
  loop 每条命中
    Tools->>RF: refForCurrentFile(workspace, hit.path, line, endLine, contentHash)
    RF-->>Tools: base64url ref
  end
  Tools-->>Agent: JSON.stringify({hits, nextCursor, indexStatus, coverage, timing})
  Agent->>Tools: codewiki_read({ref})
  Tools->>RF: resolveSearchRef(ref, workspace)
  RF-->>Tools: {file_path, offset, limit}
  Tools->>Tools: originalRead.execute(mapped) + recordRead
  Tools->>Sig: record(agent, workspace, path)
```

### 7.1 错误码速查

| 错误码 | 产生位置 | 触发条件 |
| --- | --- | --- |
| `ABORTED: 代码索引分析已取消` | `analyzer.js` / `tools.js::structureFor` | `AbortSignal` 取消 |
| `INDEX_NOT_READY` | `analyzer.js` | 超时、spawn 失败、退出码非 0、JSON 结构无效；`tools.js` 中远程 wiki/both 或结构查询失败亦使用 |
| `INVALID_SEARCH_CURSOR` | `cursor.js` | cursor 非法 base64url/JSON、签名不匹配、offset 非非负整数 |
| `STALE_SEARCH_RESULT` | `cursor.js` / `refs.js` | 分页期间 `revision` 变化；文件缺失、哈希不符或返回前复核失败 |
| `PATH_OUTSIDE_WORKSPACE` | `refs.js` / `signals.js` | 路径解析后越出工作区根目录 |
| `INVALID_SEARCH_REF` | `refs.js` | ref 版本、路径、行号窗口（≤ 2000 行）或 64 位 hex 哈希不合法 |

### 7.2 与相邻模块的边界

- 索引表结构、`MAX_FILE_BYTES = 16 * 1024 * 1024`、`normalizeWorkspace` / `toPosixPath` / `resolveSearchScope` / `matchesScope`、以及 `codewiki_search` 的模式决策树与原生 grep 回退：见 [fsoft-engine_search](fsoft-engine-search.md)。
- `terminateProcessTree` 的跨平台实现（Windows `taskkill /T /F`、POSIX `SIGTERM -pid` → `SIGKILL -pid`）：见 [engine_4](engine-4.md)。
- `source_surface.py` 的源码排除与 `engine_5` 侧运行护栏：见 [engine_5_engine](engine-5-engine.md)。
- 配置 `searchEnabled`（`index.js::Config` 默认 `true`，`liveConfig` 中 `=== true` 启用）、`searchIndexWaitMs`（默认 `5000`）、`nativeEnginePython` 与环境变量 `DSH_CODEWIKI_PYTHON`：见 [Extension_UI,_Command_Controller,_and_Host_Integration.md](extension-ui-command-controller-and-host-integration.md) 与 [fsoft-engine_update_record_and_packaging.md](fsoft-engine-update-record-and-packaging.md)。
- 运行环境要求：Node.js `>=24.9.0`（`package.json` 的 `engines`）、`numpy` 等闭合 Python 依赖环境（`tools/fsoft-engine/setup-env.sh`，参见 [fsoft-engine](fsoft-engine.md)）。
