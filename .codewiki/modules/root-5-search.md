---
title: root_5_search：工作区检索内核
type: module
source_files:
  - lib/search/analyzer.js
  - lib/search/cursor.js
  - lib/search/rank.js
  - lib/search/refs.js
  - lib/search/signals.js
  - lib/search/store.js
tags: []
generated_by: fsoft-native
fsoft_page: root_5/root_5_search.md
---
# root_5_search：工作区检索内核

## 简介与职责

`root_5_search` 是 `@ikliml666/dsh-codewiki` 的**工作区检索内核**：它把源码或 Wiki 语料索引到本地 SQLite，配合 FSoft 分析器产出的组件/调用图，提供符号、引用、精确串、词法、图个性化、稳定分页与可校验引用等底层能力。

本模块是一组**库组件**，本身不注册 DSH 工具，也不决定何时回退到原生 grep。宿主侧的工具封装（`codewiki_search` / `codewiki_read`）、模式分派、已编译 wiki 检测与默认语料（`both` / `code`）、索引新鲜度裁决和原生 grep 回退策略在 [root_6_runtime_tools](root-6-runtime-tools.md) 中；本页只描述检索内核的实现、边界与依赖关系。

核心职责可分为六类：

- **索引与语料对账**：枚举工作区文件，按 `size / mtimeMs / ctimeMs` 增量更新 SQLite 与 FTS5 索引，维护 `revision`。
- **结构分析**：调用 Python `search_index.py`，把组件与调用关系写入索引，为符号/引用检索和图排序提供结构事实。
- **多通道检索**：提供 `searchSymbol`、`searchReferences`、`searchExact`、`searchLexical`、`searchCjkLexical` 与 `graphData`。
- **结果融合与个性化**：通过 RRF 融合多召回集合，结合最近访问路径和调用图做重排。
- **安全引用**：对命中位置生成 base64url ref，读取时复核路径边界和文件内容哈希，拒绝过期引用。
- **稳定分页**：用查询签名和索引 `revision` 校验游标，分页期间结果变化即显式报错。

> 相关模块：质量门与 Wiki 链接判定见 [root_5_quality_gate](root-5-quality-gate.md)，运行时支撑见 [root_5_runtime_support](root-5-runtime-support.md)，Python 检索分析入口见 [root_4](root-4.md)，上层搜索工具见 [root_6](root-6.md)。

---

## 架构总览

| 文件 | 核心导出 | 职责 |
| --- | --- | --- |
| `lib/search/store.js` | `WorkspaceIndex`、`normalizeWorkspace`、`toPosixPath`、`resolveSearchScope`、`matchesScope`、`MAX_FILE_BYTES` | SQLite 索引、FTS5 检索、文件对账、scope 过滤、结构图存储、watcher |
| `lib/search/analyzer.js` | `analyzeWorkspace` | 以独立 Python 进程运行 `search_index.py`，解析组件/调用图 JSON |
| `lib/search/rank.js` | `graphPersonalization`、`personalizeHits`、`rrfFuse` | 图个性化、上下文重排、RRF 融合 |
| `lib/search/refs.js` | `encodeSearchRef`、`hashFileContent`、`refForCurrentFile`、`resolveSearchRef` | 生成与校验搜索引用，复核文件内容和路径边界 |
| `lib/search/signals.js` | `createContextSignals` | 按 agent 记录最近访问路径，提供 `recent()` 与 `version()` |
| `lib/search/cursor.js` | `cursorPage`、`requestedHitCount` | 查询签名、offset 游标、revision 一致性校验 |

```mermaid
flowchart TB
    subgraph HOST["上层宿主"]
        TOOLS["root_6_runtime_tools<br/>codewiki_search / codewiki_read"]
    end
    PY["root_4<br/>search_index.py"]

    subgraph MOD["root_5_search 核心"]
        SIG["signals.js<br/>createContextSignals"]
        ANA["analyzer.js<br/>analyzeWorkspace"]
        IDX["store.js<br/>WorkspaceIndex"]
        RANK["rank.js<br/>rrfFuse / graphPersonalization / personalizeHits"]
        CUR["cursor.js<br/>cursorPage / requestedHitCount"]
        REF["refs.js<br/>encodeSearchRef / resolveSearchRef"]
    end

    subgraph EXT["外部依赖"]
        RG["@vscode/ripgrep<br/>rg --files"]
        SQL["node:sqlite<br/>DatabaseSync + FTS5"]
        FS["node:fs / fs.watch"]
        PT["root_3_runtime_control<br/>terminateProcessTree"]
    end

    TOOLS -->|"记录与读取最近路径"| SIG
    TOOLS -->|"查询 / 分页 / 引用"| IDX
    TOOLS -->|"融合与重排"| RANK
    TOOLS -->|"生成游标"| CUR
    TOOLS -->|"生成与解析 ref"| REF
    TOOLS -->|"请求结构分析"| ANA
    ANA -->|"spawn --repo"| PY
    ANA -->|"取消时终止进程树"| PT
    ANA -->|"replaceStructure"| IDX
    IDX -->|"枚举源码"| RG
    IDX -->|"索引与检索"| SQL
    IDX -->|"对账与监听"| FS
    IDX -->|"graphData"| RANK
```

本模块与上层工具的分工非常明确：`WorkspaceIndex` 负责“有哪些事实、事实是否新鲜”，`rank.js` 负责“如何按上下文排序”，`refs.js` 与 `cursor.js` 负责“结果在下一次调用时是否仍然可信”。策略层需要在索引不可信时显式回退，这套回退规则属于 [root_6_runtime_tools](root-6-runtime-tools.md)。

---

## 核心组件详解

### 1. `WorkspaceIndex`（`lib/search/store.js`）

`WorkspaceIndex` 是检索内核的主对象。它把每个“工作区 + corpus”映射到独立缓存目录，并维护 `files`、FTS 虚表、`components` 与 `calls`。`corpus` 支持 `code` 与 `wiki` 两种语料。

#### 1.1 路径与作用域

| 函数 | 行为 |
| --- | --- |
| `normalizeWorkspace(input)` | 去空白后 `path.resolve`；在 Windows 上把 `/C/...` 归一为 `C:/...`。 |
| `toPosixPath(value)` | 把平台分隔符统一为 `/`，作为索引中的路径格式。 |
| `resolveSearchScope(workspace, rawPath, include)` | 将 `path` 限制在工作区内，越界抛 `PATH_OUTSIDE_WORKSPACE`；返回相对路径、glob 与绝对 grep 路径。 |
| `matchesScope(relativePath, scope)` | 同时按目录前缀与 `include` glob 过滤；`include` 不含 `/` 时只匹配 basename。 |

所有接受文件路径的公开能力都遵循同一条边界：**解析后的绝对路径必须等于工作区根或位于根目录下**，否则拒绝。这条约束在 `resolveSearchScope`、`refForCurrentFile`、`resolveSearchRef` 与 `signals.record` 中重复落实，避免符号链接或 `../` 造成越权读取。

#### 1.2 缓存与数据库结构

- 缓存键为 `sha256(规范化工作区 + "::" + corpus)`，Windows 上工作区先转小写。
- `SCHEMA_VERSION = 2`，数据库使用 WAL 模式。
- `openSearchDatabase()` 读取 `PRAGMA user_version`；版本不匹配或打开失败时，将数据库及 `-wal`、`-shm` 隔离到 `*.corrupt-<时间戳>-<随机串>`，再重建。
- 表结构：
  - `files`：`path`、`content`、`content_hash`、`size`、`mtime_ms`、`ctime_ms`、`truncated`。
  - `files_trigram`：`tokenize='trigram'`，用于精确串召回。
  - `files_fts`：`tokenize='unicode61'`，用于非中文词法召回。
  - `components`：组件名、类型、路径、起止行、语言。
  - `calls`：调用方、被调方、调用行、是否解析成功。

`MAX_FILE_BYTES = 16 * 1024 * 1024`。`readSourceFile()` 以打开后的真实大小读取，最多索引前 16MiB，并标记 `truncated`。含 NUL 字节的文件视为二进制并跳过。大文件不会被静默当作完整语料；上层索引不可信时由 [root_6_runtime_tools](root-6-runtime-tools.md) 回退到原生 grep。

#### 1.3 文件枚举与对账流程

```mermaid
sequenceDiagram
    participant T as 上层工具
    participant I as WorkspaceIndex
    participant W as fs.watch
    participant R as rg --files
    participant F as 文件系统
    participant D as SQLite

    T->>I: reconcile()
    I->>I: 若 watcher 新鲜且 30 秒内全量对账过则直接返回
    I->>R: 枚举 --files --null
    R-->>I: NUL 分隔的相对路径
    I->>F: lstat 每个路径
    F-->>I: size / mtimeMs / ctimeMs
    I->>D: 读取现有 files 元数据（不取 content）
    I->>F: 仅读取变化的源文件
    F-->>I: 内容 / hash / truncated
    I->>D: BEGIN IMMEDIATE
    I->>D: 删除旧记录与 FTS 行，插入新记录
    I->>D: COMMIT 或 ROLLBACK
    I->>I: 有变化则 revision+1，structureReady=false
    W->>I: watchEventRelevant 过滤后触发 changeVersion+1 与 dirty=true
    I->>I: 300ms 防抖后调用 reconcile()
```

要点：

- `walkSources()` 使用 `@vscode/ripgrep` 的 `rgPath`；Electron 环境下把 `.asar` 替换为 `.asar.unpacked`。
- 枚举输出超过 64MiB、stderr 超过 1MiB 或 30 秒超时会抛 `SOURCE_ENUMERATION_FAILED`，并调用 `terminateProcessTree` 清理子进程树。
- `rg` 退出码 `0` 或 `1` 都接受；其他退出码视为失败。
- `corpus === 'wiki'` 时走 `walkWikiSources()`：收集 `CodeWiki.md` 和 `.codewiki/` 下的 `.md` 文件，跳过符号链接与 `_` 前缀条目。
- `reconcileNow()` 把所有异步 I/O 放在 `BEGIN IMMEDIATE` 之前，避免同连接上的查询或结构写入与事务交错；读取现有记录时只取 `id / path / size / mtime_ms / ctime_ms` 元数据，不拉取 `content`。
- 对账期间又发生变更时 `dirty` 保持为真，`changeVersion` 用于发现这类竞态。
- `startWatching()` 使用 `fs.watch(..., { recursive: true })`，事件先经 `watchEventRelevant(filename)` 过滤，再按 `300ms` 防抖调用 `reconcile()`；平台不支持时降级为 `metadata-only`，并不伪造实时性。
- `watchEventRelevant(rawFilename)` 判定一次文件事件是否会把 `dirty` 置真：`filename` 为空（目录重命名或系统缓冲溢出）时保守返回 `true`；`code` 语料忽略 `.git`、`.codewiki`、`node_modules` 顶层路径；`wiki` 语料只接受 `CodeWiki.md`、`.codewiki` 本身、可见 wiki 路径，以及 `.codewiki/` 下路径段不以 `_` 开头且无扩展名的条目。
- `close()` 停止监听，执行 `wal_checkpoint(TRUNCATE)`、`journal_mode = DELETE` 后关闭数据库。

#### 1.4 检索 API

| 方法 | 召回方式 | 命中特征 |
| --- | --- | --- |
| `searchSymbol(name, limit, scope)` | `components.name = ?` 精确匹配 | `kind: 'definition'`，带起止行与源码片段 |
| `searchReferences(name, limit, scope)` | 已解析调用连到同名组件 | `kind: 'reference'`，同时返回未解析调用计数 |
| `searchExact(query, limit, scope)` | trigram FTS 或短串全表扫描 | `kind: 'exact'`，逐行精确 `includes` |
| `searchLexical(query, limit, scope)` | unicode61 FTS，token 用 `OR` | `kind: 'lexical'`，按 bm25 排序 |
| `searchCjkLexical(query, limit, scope)` | 中文单字与二元组；可安全 token 先经 SQL LIKE 预筛，候选内逐行匹配 | `kind: 'lexical'`，`scoreBreakdown.cjkBigram` |
| `graphData()` | `components` + 已解析 `calls` | 返回 `{ components, calls }`，调用被映射成路径边 |
| `lineSnippet(path, line, cache = null)` | 读取已索引内容 | 单行片段，最长 500 字符；可传入 `Map` 缓存按文件复用的行切分结果 |
| `watchEventRelevant(rawFilename)` | 判断 watcher 事件是否相关 | 决定该事件是否触发 `dirty` 与 `changeVersion` |
| `coversScope(relativePath)` | 检查文件是否存在 | 判断索引是否覆盖某路径或目录前缀 |
| `truncatedFiles()` | 统计 `truncated = 1` | 供上层判断索引是否可信 |

`scope.active` 时，SQL 查询使用 `-1` 取消数据库层 `LIMIT`，先取回候选再按 scope 过滤并截断到 `limit`。这避免了“先限量再过滤”导致漏命中。短于 3 个字符的 `searchExact` 会扫描所有文件，以正确性优先。

`searchSymbol` 与 `searchReferences` 每次查询创建行缓存并传给 `lineSnippet`，同一文件只查一次数据库、只切分一次行。`searchCjkLexical` 仅对纯汉字或 ASCII 小写 token 做 `content LIKE ? ESCAPE '\'` 预筛（存在可安全预筛的 token 且去重后 token 总数不超过 400 时），候选集内仍执行原 JS 打分；命中行满分（`score === 1`）即提前结束该文件扫描。

#### 1.5 结构写入与版本

`replaceStructure(analysis)` 在事务中清空并重建 `components` / `calls`，保存 `structureCoverage`，设置 `structureReady = true`，并递增 `revision`。文件对账导致内容变化时也会递增 `revision` 且把 `structureReady` 置回 `false`。因此 `revision` 同时代表“文本索引版本”和“结构索引版本”，是分页游标一致性校验的基础。

---

### 2. `analyzeWorkspace`（`lib/search/analyzer.js`）

`analyzeWorkspace({ workspace, python, signal, timeoutMs = 5000 })` 把结构分析隔离到 Python 子进程中：

- 入口固定为 `lib/engine/python/search_index.py`，命令行为 `<python> <entry> --repo <workspace>`。
- 解释器优先级为显式 `python` 参数、`DSH_CODEWIKI_PYTHON` 环境变量、`python`。
- 子进程以 `cwd: workspace` 启动，`windowsHide: true`，POSIX 上 `detached: true`，便于按进程组终止。
- 环境变量固定 `PYTHONIOENCODING=utf-8`、`PYTHONUTF8=1`、`CODEWIKI_NO_KEYRING=1`，避免编码与凭证库干扰。
- stdout 累积为 JSON，stderr 只保留最后 8000 字符用于诊断。
- 收到 `AbortSignal` 或超过 `timeoutMs` 时调用 `terminateProcessTree(child.pid, { graceMs: 500 })`。
- 成功结果必须满足 `schemaVersion === 1` 且 `components`、`calls` 都是数组，否则报 `INDEX_NOT_READY`。

```mermaid
flowchart TD
    A["analyzeWorkspace 调用"] --> B["spawn python search_index.py --repo workspace"]
    B --> C{"终止事件"}
    C -->|"AbortSignal"| D["ABORTED: 代码索引分析已取消"]
    C -->|"timeoutMs 到期"| E["INDEX_NOT_READY: 分析超时"]
    C -->|"spawn error"| F["INDEX_NOT_READY: 无法启动分析器"]
    C -->|"退出码非 0"| G["INDEX_NOT_READY: 退出码与 stderr"]
    C -->|"退出码 0"| H["JSON.parse stdout"]
    H --> I{"schemaVersion 为 1 且 components/calls 为数组"}
    I -->|"否"| J["INDEX_NOT_READY: 分析结果无效"]
    I -->|"是"| K["返回分析结果"]
    D --> L["terminateProcessTree 清理进程树"]
    E --> L
```

Python 侧 `search_index.py::main()` 接受 `--repo`，调用 `analyze()`，把结果以单行 JSON 写到 stdout；异常被转成 `SEARCH_ANALYSIS_FAILED` 写入 stderr 并返回退出码 `1`。其实现与源码面定义见 [root_4](root-4.md)。

---

### 3. `refs.js`：引用生成与复核

搜索命中先被编码为短引用，稍后 `codewiki_read` 再解析引用。引用不是“裸路径 + 行号”，而是携带内容哈希的可失效凭证。

#### 3.1 编码

`encodeSearchRef(hit)` 把 `{ v: 1, path, line, endLine, hash: hit.contentHash }` 序列化为 base64url。行号由调用方保证合法；解析时会再次校验。

#### 3.2 内容哈希

`hashFileContent(absolute)` 以 1MiB 块读取文件：

- 始终计算 `fullHash`；
- 文件大于 `MAX_FILE_BYTES` 时额外计算前 16MiB 的 `prefixHash`；
- 每块后 `await setImmediate`，避免大文件 hash 阻塞 DSH 主线程与同进程工具调用；
- `ENOENT` 转为 `STALE_SEARCH_RESULT: 文件已移动或删除，请重新搜索`。

#### 3.3 生成与解析

| 函数 | 关键约束 |
| --- | --- |
| `refForCurrentFile(workspace, filePath, line, endLine, expectedHash, digest)` | 路径必须在工作区内；`expectedHash` 与索引哈希比较；行号至少为 1，最多 2000 行；返回带 `fullHash` 的 ref。 |
| `resolveSearchRef(ref, workspace)` | 解析 base64url；校验 `v === 1`、路径非空、行号范围、64 位小写十六进制 hash；路径必须在工作区内；重新计算 `fullHash` 并比对；返回 `{ file_path, offset, limit }`。 |

需要注意：`refForCurrentFile` 的 `expectedHash` 比较使用“索引哈希”——大文件用 `prefixHash`，小文件用 `fullHash`；而 ref 内保存并供 `resolveSearchRef` 复核的是 `fullHash`。这样既保持了与索引截断策略一致，又保证读取阶段能看到完整内容变化。

```mermaid
sequenceDiagram
    participant S as 搜索命中
    participant R as refs.js
    participant F as 文件系统
    participant T as codewiki_read

    S->>R: refForCurrentFile(workspace, path, line, endLine, expectedHash)
    R->>R: 路径边界检查
    R->>F: hashFileContent
    F-->>R: size / fullHash / prefixHash
    R->>R: 大文件用 prefixHash 与 expectedHash 比较
    R-->>S: base64url ref
    S->>T: 传入 ref
    T->>R: resolveSearchRef(ref, workspace)
    R->>R: 解码并校验版本、路径、行号、hash 格式
    R->>F: 重新 hashFileContent
    F-->>R: fullHash
    R->>R: fullHash 与 ref.hash 比对
    R-->>T: file_path / offset / limit
```

---

### 4. `rank.js`：融合与个性化

`rank.js` 把“召回”变成“按当前上下文更相关的顺序”。

#### 4.1 `graphPersonalization(components, calls, recentPaths, query)`

- 最近路径按 `1 / (index + 1)` 作为种子权重，越靠前权重越高。
- 组件名与查询串完全相等时，该组件路径额外加 `1`。
- 种子归一化后，沿 `calls` 构造出边图；调用边只使用路径，不依赖组件 id。
- 迭代 30 轮：每轮保留 `0.15` 的种子项，把当前权重的 `0.85` 平均传给出边；没有出边的节点把权重按种子分布回灌。
- 返回 `Map<path, score>`。若没有任何种子，返回空 Map。

#### 4.2 `personalizeHits(hits, { recentPaths, graphScores })`

对每个命中的 `path` 计算 `recentBoost` 与 `graphBoost`，把分数乘以 `1 + 0.2 * recentBoost + 0.15 * graphBoost`，并在 `scoreBreakdown.context` 中记录两项贡献。排序先按新分数降序，再按原始索引升序，保证同分稳定。

#### 4.3 `rrfFuse(sets, limit = 20)`

- 每个召回集合可带 `weight`，默认 `1`；第 `i` 名贡献 `weight / (60 + i + 1)`。
- 合并键为 `path:line`，重复命中累加 RRF 分数并合并 `matchedBy`。
- 命中类型优先级为 `definition > reference > exact > lexical`；融合时保留更“强”的 kind，并补齐 `symbol`、`endLine`。
- 最终按分数、kind 优先级、路径、行号排序并截断到 `limit`。

```mermaid
flowchart LR
    A["definition 集合"] --> F["rrfFuse"]
    B["reference 集合"] --> F
    C["exact 集合"] --> F
    D["lexical 集合"] --> F
    F --> G["按 path:line 合并与加权"]
    G --> H["graphPersonalization"]
    H --> I["personalizeHits"]
    I --> J["稳定排序后的命中"]
```

---

### 5. `createContextSignals`（`lib/search/signals.js`）

`createContextSignals()` 返回一个基于 `WeakMap` 的轻量信号存储，键是 agent 对象：

- `record(agent, workspace, filePath)`：把路径归一为工作区内 POSIX 相对路径，去重后放到链表头部，最多保留 20 条。
- `recent(agent)`：返回最近路径数组。
- `version(agent)`：用 `|` 连接路径，作为上下文版本指纹。

`WeakMap` 避免 agent 生命周期结束后泄漏；路径边界检查与 `store.js` 保持一致。上层工具可把 `recent()` 交给 `personalizeHits` 与 `graphPersonalization`，把 `version()` 用于区分不同上下文下的查询。

---

### 6. `cursorPage`（`lib/search/cursor.js`）

游标采用 base64url 编码的 JSON，包含 `signature`、`offset` 与 `revision`。`signature` 覆盖 `query`、`mode`、`corpus`、`path`、`include`、`limit`，确保分页不能偷偷改变查询条件。

| 函数 | 行为 |
| --- | --- |
| `parse(cursor)` | 解码失败抛 `INVALID_SEARCH_CURSOR`。 |
| `requestedHitCount(args, mode, query)` | 首页请求 `limit + 1`，续页请求 `offset + limit + 1`，用于多取一条探测后续页。 |
| `cursorPage(hits, args, mode, query, revision)` | 校验签名和 revision，切片返回 `hits` 与 `nextCursor`；无下一页时 `nextCursor = null`。 |

若 `cursor.revision !== revision`，抛 `STALE_SEARCH_RESULT: 分页期间结果已变化，请重新搜索`。这比“返回错位的一页”更安全：索引在翻页之间变化时，旧 offset 已不再可靠。

---

## 端到端检索数据流

```mermaid
sequenceDiagram
    participant U as 调用方
    participant T as root_6 工具层
    participant S as signals.js
    participant I as WorkspaceIndex
    participant A as analyzer.js
    participant P as search_index.py
    participant R as rank.js
    participant C as cursor.js
    participant F as refs.js

    U->>T: codewiki_search(query, mode, path, include, limit, cursor)
    T->>S: recent(agent) / version(agent)
    T->>I: reconcile()
    T->>I: 按 mode 调用 searchSymbol / searchReferences / searchExact / searchLexical
    I-->>T: 命中列表与 contentHash
    opt 需要结构个性化
        T->>A: analyzeWorkspace(workspace, python, signal)
        A->>P: spawn --repo workspace
        P-->>A: components / calls JSON
        A-->>T: 分析结果
        T->>I: replaceStructure(analysis)
        I-->>T: graphData()
    end
    T->>R: rrfFuse + graphPersonalization + personalizeHits
    R-->>T: 排序后的全局 hits
    T->>C: cursorPage(hits, args, mode, query, revision)
    C-->>T: 当前页 hits 与 nextCursor
    T->>F: 对每个命中生成 ref
    F-->>T: base64url ref
    T-->>U: hits / nextCursor / source / coverage
```

这条链路中的三个“可信闸门”分别是：

1. **索引可信**：`revision`、截断标记、scope 覆盖与上层回退规则共同决定。
2. **翻页可信**：查询签名 + revision 阻止跨查询或跨版本分页。
3. **读取可信**：路径边界 + 内容哈希阻止读取被移动、改写或越界的文件。

---

## 依赖关系与运行条件

| 依赖 | 用途 | 说明 |
| --- | --- | --- |
| `node:fs` / `node:path` | 文件枚举、状态检查、watcher、路径归一 | `fs.watch` 不支持递归时降级为 `metadata-only`。 |
| `node:crypto` | sha256 缓存键与内容哈希 | 同时用于 ref 校验。 |
| `node:child_process` | `spawn` Python 分析器与 `rg --files` | 两者都做超时/取消清理。 |
| `node:sqlite` 的 `DatabaseSync` | SQLite 索引、FTS5、事务 | 依赖 Node 内置能力；`package.json` 要求 Node `>= 24.9.0`。 |
| `@vscode/ripgrep` | 源码文件枚举 | 见 package.json；Electron 下需处理 asar unpacked 路径。 |
| `lib/engine/process-tree.js` | `terminateProcessTree` | 进程树终止语义见 [root_3_runtime_control](root-3-runtime-control.md)。 |
| `lib/engine/python/search_index.py` | 组件/调用图分析 | 独立 Python 进程，不进入 Wiki 生成管线，见 [root_4](root-4.md)。 |
| `DSH_CODEWIKI_PYTHON` | 分析器解释器回退 | 显式 `python` 参数优先；配置来源见 [cordis.patch.yml.md](cordis-patch-yml.md)。 |

运行时环境的关键约束：

- 项目声明 Node `>= 24.9.0`、DSH `>= 0.2.0-rc.0`，并依赖 `@vscode/ripgrep`。
- Python 分析器需要本机 Python 3.10+ 与闭合依赖；环境脚本见 root_6_engine_env。
- `CODEWIKI_NO_KEYRING=1` 禁止分析器访问本机凭证库，符合引擎侧“不读凭证库”的红线。
- 搜索工具如何传入 `python`、如何处理索引超时/截断/不覆盖 scope，见 [root_6_runtime_tools](root-6-runtime-tools.md)。

---

## 错误码与失败语义

| 错误前缀 | 触发场景 | 含义 |
| --- | --- | --- |
| `PATH_OUTSIDE_WORKSPACE` | scope、ref 生成或解析时路径越界 | 拒绝访问工作区外文件，不做宽松修正。 |
| `SOURCE_ENUMERATION_FAILED` | `rg --files` 超时、输出过大、退出码异常或无法启动 | 文件清单不可信，禁止继续用不完整清单对账。 |
| `INDEX_NOT_READY` | Python 分析器启动失败、超时、退出码非 0、JSON 结构非法 | 结构索引不可用，上层应显式标记覆盖不足或回退。 |
| `ABORTED` | 分析期间收到 `AbortSignal` | 用户或调度器取消，进程树先被清理再拒绝。 |
| `INVALID_SEARCH_CURSOR` | cursor 解码失败、签名不匹配或 offset 非法 | 查询条件被改变或游标损坏，不能继续翻页。 |
| `STALE_SEARCH_RESULT` | 分页 revision 变化、文件消失、ref 内容 hash 不一致 | 结果已过期，必须重新搜索。 |
| `INVALID_SEARCH_REF` | ref 解码失败或版本、路径、行号、hash 格式非法 | 引用不是本模块签发的有效凭证。 |

这些错误共同遵循一条原则：**宁可要求重新搜索，也不把过期或不完整的结果伪装成完整答案**。

---

## 与其他模块的关系

```mermaid
flowchart LR
    IDX["index.js.md<br/>服务装配"] --> T6["root_6_runtime_tools<br/>搜索工具与回退"]
    T6 --> S5["root_5_search<br/>本模块"]
    S5 --> P4["root_4.md<br/>search_index.py"]
    S5 --> P3["root_3_runtime_control.md<br/>进程树终止"]
    S5 --> Q5["root_5_quality_gate.md<br/>链接与质量判定"]
    S5 --> R5["root_5_runtime_support.md<br/>作业日志与现场"]
    T6 --> UI["client.js.md<br/>面板"]
```

- [root_6_runtime_tools](root-6-runtime-tools.md) 是本模块的主要消费者：负责模式分派、索引新鲜度判断、原生 grep 回退、工具结果组装。
- [root_4](root-4.md) 提供 `search_index.py`，其 `main()` 输出本模块所需的 JSON 结构；源码面定义保证分析器只看到应当索引的文件。
- [root_3_runtime_control](root-3-runtime-control.md) 的 `terminateProcessTree` 被 `analyzeWorkspace` 与 `walkSources` 复用，保证超时和取消不留下孤儿进程。
- [root_5_quality_gate](root-5-quality-gate.md) 与 [root_5_runtime_support](root-5-runtime-support.md) 同属 `root_5` 的支撑层：前者裁决产物质量，后者保存作业现场；本模块专注检索事实。
- [index.js.md](index-js.md) 装配服务与工具，[client.js.md](client-js.md) 展示搜索工具产生的面板数据。

---

## 设计不变量与维护提示

1. **路径边界不可绕过**：所有外部路径先 `normalizeWorkspace` 再 `path.resolve`，并以 `root + path.sep` 判定包含关系。
2. **大文件必须显式标记截断**：`MAX_FILE_BYTES` 之外的正文不进入索引，上层必须把 `truncatedFiles()` 视为“索引不可信”的信号。
3. **revision 是分页一致性的唯一锚点**：文件变化或结构写入都必须递增 revision；新增会改变结果集合的索引行为时，不要忘记更新它。
4. **异步 I/O 不进入事务**：`reconcileNow()` 先完成所有文件读取，再开启 `BEGIN IMMEDIATE`，防止同连接交错。
5. **结构分析失败不能污染文本索引**：`analyzeWorkspace` 失败只影响 `components/calls`，已有的 `files` 与 FTS 索引仍可服务精确/词法召回。
6. **引用必须可失效**：只要文件内容 hash 变化就拒绝读取；不要为了“更宽容”而跳过 hash 校验。
7. **中文检索走专门路径**：`searchCjkLexical` 使用单字与二元组逐行匹配，不依赖 unicode61 对中文的分词效果。
8. **同分要稳定**：`personalizeHits` 与 `rrfFuse` 都在排序键末尾加入稳定次序，避免分页期间同分命中随机漂移。
9. **子进程必须可清理**：`analyzeWorkspace` 在 POSIX 上使用 `detached: true`，超时和 abort 都走 `terminateProcessTree`；修改启动方式时需同步检查进程组语义。