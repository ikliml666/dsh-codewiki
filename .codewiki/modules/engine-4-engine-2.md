---
title: Python 引擎护栏层：跨任务断点存储锁与叶子无净进展熔断
type: module
source_files:
  - lib/engine/python/fsoft_runtime.py
  - lib/engine/python/leaf_progress_guard.py
tags: []
generated_by: fsoft-native
fsoft_page: CodeWiki_Generation_Engine_Pipeline/engine_4/engine_4_engine_2.md
---
# Python 引擎护栏层：跨任务断点存储锁与叶子无净进展熔断

本模块是 CodeWiki 生成引擎 Python 侧的两个「运行期护栏」实现，负责在长时间、多轮次的增量编译中保护**已完成的成果不丢失**、**失控的编辑循环不被无限烧钱**：

- `lib/engine/python/fsoft_runtime.py::_store_lock`：跨进程文件锁，配合 `dsh-leaf-checkpoint` 断点仓库实现冻结计划的跨任务续跑与并发写保护。
- `lib/engine/python/leaf_progress_guard.py::LeafProgressState`：叶子级「无净进展」熔断状态机，在 `str_replace_editor` 工具出口检测编辑振荡并强行终止该叶子。

这两个组件都通过**运行时 monkey-patch** 注入到上游引擎（`IncrementalUpdater`、`LeafAgentRunner`、`PydanticAIBackend`、`StaleScanner`、`str_replace_editor_tool`）里，因此它们不是被调用的库，而是「护栏包装层」。

---

## 1. 在整体系统中的位置

本模块属于 `engine_4` 的 Python 运行期分组，与同级的 `fsoft_runtime.py` 其余部分、`leaf_progress_guard.py` 的其余部分共同构成「增量编辑的持久化 + 熔断」层。

```mermaid
flowchart TB
    subgraph Host["宿主 / Node 侧"]
        IDX["index.js 命令控制器"]
        UI["client.js 进度面板"]
    end

    subgraph PyEntry["lib/engine/python/entry.py（协议入口）"]
        MAIN["main 单次请求处理"]
        GEN["action_generate"]
    end

    subgraph Guards["本模块：运行期护栏"]
        RT["fsoft_runtime.py 断点仓库与锁"]
        LOCK["_store_lock / _try_store_lock"]
        LPG["leaf_progress_guard.py 无净进展熔断"]
        LPS["LeafProgressState"]
    end

    subgraph Upstream["上游 CodeWiki 引擎"]
        IU["IncrementalUpdater.run"]
        LAR["LeafAgentRunner.run"]
        PAB["PydanticAIBackend.run_update_agent"]
        SRE["str_replace_editor_tool"]
        SS["StaleScanner._fix"]
    end

    subgraph Disk["磁盘状态"]
        STORE[".codewiki/temp/dsh-leaf-checkpoint/"]
        LOCKF[".codewiki/temp/dsh-leaf-checkpoint.lock"]
        DOCS["docsDir 产物 *.md"]
    end

    IDX -->|"JSON 协议请求"| MAIN
    MAIN --> GEN
    GEN -->|"install_incremental_adapters / install_runtime"| RT
    GEN --> LPG
    RT --> IU
    RT --> LAR
    LPG --> PAB
    LPG --> SRE
    LPG --> SS
    RT --> LOCK
    LOCK --> LOCKF
    RT --> STORE
    IU --> DOCS
    LAR --> DOCS
    UI -.->|"DSH leaf progress 日志"| RT
```

---

## 2. 断点仓库与存储锁（fsoft_runtime.py）

### 2.1 为什么断点不能放在 `docsDir`

上游引擎每轮任务的 `docsDir` 是 `%TEMP%/dsh-codewiki-native-<jobId>`，**每个新 job 都有不同目录**。把 `plan.json` 和进度写在那里，下一轮进场时目录已经换掉，断点永远读不到；再叠加上游 partial 会在函数末尾清理临时目录，结果每轮都要从 Step 0 重算，并重写同一批受影响文章。

因此断点仓库固定在仓库内：

| 路径 | 内容 |
| --- | --- |
| `<repo>/.codewiki/temp/dsh-leaf-checkpoint/plan.json` | 首轮 `_plan`（Step 0–4）冻结的执行计划、源码图指纹 `graph_hash`、基线 commit `base_commit`、基线页面列表 `base_pages` |
| `.../progress.jsonl` | 每完成一片叶子**立刻追加一行**（账本 delta + 改/删相对路径） |
| `.../base/` | `_plan` 之前的基线产物快照（`.md`、`module_tree.json`、`metadata.json`、引用索引、旧依赖图） |
| `.../pages/` | 已完成叶子的**增量成果副本**（新增/修改的 `.md`，删页以「墓碑」形式体现在 `removed_rel` 中） |
| `<repo>/.codewiki/temp/dsh-leaf-checkpoint.lock` | **锁文件，刻意放在断点目录外面** |

`temp/` 非白名单文件由上游 `isStateDocPath` 排除，不进 git、不入 cw 索引，因此断点仓库对最终产物是透明的。

### 2.2 两种锁语义

```mermaid
flowchart LR
    A["需要操作断点仓库"] --> B{"是否必须等待?"}
    B -->|"阻塞短临界区"| C["_store_lock(repo_path)"]
    B -->|"并发时放弃，本轮独立执行"| D["_try_store_lock(repo_path)"]
    C --> E["Windows: msvcrt.locking LK_LOCK<br/>POSIX: fcntl.flock LOCK_EX"]
    D --> F["Windows: msvcrt.locking LK_NBLCK<br/>POSIX: fcntl.flock LOCK_EX | LOCK_NB"]
    E --> G["yield True（与 finally 中解锁）"]
    F --> H["yield got: bool"]
```

设计要点：

- **锁文件位置**：`lock_file = <repo>/.codewiki/temp/dsh-leaf-checkpoint.lock`，在 checkpoint 目录**之外**。因为 `clear_store()` 用 `shutil.rmtree` 整个删除断点目录，若锁文件在目录内，正在等待的其他进程会持有已被删除的 inode，锁失效。
- **跨平台**：`os.name == "nt"` 走 `msvcrt`，否则走 `fcntl`；解锁与关闭都包在 `try/except OSError: pass` 中，避免清理阶段抛异常掩盖真正错误。
- **两种模式的语义差异**：`_try_store_lock` 在拿不到锁时**立即 yield `False`**，调用方据此选择「本轮不碰共享断点、独立执行」而不是排队等待——这避免了同仓库两个并发任务互相卡死。
- `_store_lock`（公开的阻塞版本）供需要严格串行的短临界区使用；内部断点读写路径普遍使用 `_try_store_lock`，把「拿不到锁」降级为「跳过读写」而非失败。

### 2.3 短锁内的数据操作

断点仓库的每一次读写都在锁内完成，粒度是「一次 JSON 读」「一次 JSONL 追加」「一次目录拷贝」，而非整个叶子执行周期：

```mermaid
sequenceDiagram
    participant IU as IncrementalUpdater.run
    participant RT as fsoft_runtime 包装层
    participant LK as _try_store_lock
    participant ST as 断点仓库
    participant LAR as LeafAgentRunner.run

    IU->>RT: wrapped_run(old_graph, new_graph, leaf_nodes, revision)
    RT->>RT: _graph_fingerprint(new_graph)
    RT->>LK: 尝试加短锁
    LK-->>RT: got=true
    RT->>ST: 读 plan.json，校验 version/graph_hash/base_commit
    RT->>ST: 读 progress.jsonl 得 skip_pages
    RT->>RT: _restore_base + _apply_done_overlay 还原 docsDir 现场
    RT-->>IU: 返回 (plan, skip_pages, base_pages)
    IU->>RT: orig_run(..., plan=plan, skip_pages=skip_pages)
    RT->>LAR: 逐叶调用（tap 已安装）
    LAR-->>RT: 叶子结束
    RT->>LK: 加短锁写 pages/ 与 progress.jsonl
    RT->>RT: _emit_leaf_progress 发 DSH leaf progress 日志
```

`_atomic_write_json` 采用「临时文件 + `flush` + `fsync` + `os.replace`」，`_append_jsonl` 追加后同样 `fsync`，保证进程被强杀时已完成叶子的进度不会只写一半。

### 2.4 续跑的三项前置条件

`_load_saved_plan` 会在短锁内校验，**全部满足才续跑**，否则 `clear_store()` 后按干净首轮执行：

1. `resume` 开启（增量轮）且断点目录存在 `plan.json`；
2. `graph_hash` 与本轮新图指纹一致（源码图未变，冻结计划里的 diff/order 仍然成立）；
3. `base_commit` 与本轮基线 commit 一致（见下方基线口径说明）。

基线 commit 取 `_meta.yaml` 里的 `last_compiled_commit`（只在整轮 `done` 时推进），**不能用 `git HEAD`**：partial 轮也会自动提交 wiki 产物让 `HEAD` 前移，用 `HEAD` 比对会让下一轮误判「基线变了」而清掉本可续跑的断点。

`_apply_done_overlay` 是新 `docsDir` 的水合步骤，它精确地把「已完成叶子」的改动叠加到基线之上，不带入半成品的未提交改动：

```mermaid
flowchart TB
    S1["1. 非基线页：只保留 done_changed 内的，其余半成品新页删除"] --> S2["2. 基线页：done_removed 删掉；未被完成叶子动过的从 base/ 还原"]
    S2 --> S3["3. 从 pages/ 铺回 done_changed - done_removed；孤儿残留页顺手清理"]
    S3 --> S4["4. 还原基线 module_tree.json / metadata.json，防止旧图污染"]
```

最后一步会在 `wrap_run` 里对 `plan.new_tree` 调用 `adopt_unowned_files`（来自 `tree_coverage`，见 [engine_5_python_runtime.md](engine-5-python-runtime.md)），把新出现且无人认领的文件补挂到已有叶子，补挂数量记入 `record.detector_notes`。

### 2.5 叶子级落盘与清理策略

- **逐叶落盘**：`_install_progress_tap` 包装 `LeafAgentRunner.run`，在每片叶子结束时（仍在短锁内）把变更的 `.md` 复制进 `pages/`、删掉墓碑页、向 `progress.jsonl` 追加一行 `{key, delta, changed_rel, removed_rel}`。`_CURRENT_STORE` / `_CURRENT_LEAF_KEYS` 两个 `contextvars` 负责把 store 路径与 active 叶子集合传到叶子包装层。
- **失败不记账**：叶子若含失败调用（或触发了无净进展熔断），`_run_leaf_once` 返回 `None`，tap 不写进 `progress.jsonl`；下次续跑会自动重试该叶子，其他已完成叶子全部跳过。
- **失败即回滚**：`_run_leaf_once` 在叶子开始前快照 `_RECORD_LISTS` 与 `write_sets`，失败时把 `record` 各列表回滚到快照、只保留失败 `CallCost`，并把该叶子期间改动的 `.md` 从 `pages/` 或 `base/` 还原（都不存在则删除）。
- **清理条件**：只有冻结计划里的全部 active 叶子都成功记入进度，`wrap_run` 才 `clear_store`；否则保留断点并在日志里报出剩余叶子数。
- **撞 `request_limit` 不重跑**：`_run_leaf_once` 明确「只跑一次、绝不扩容预算整叶重跑（×2/×4 会把上下文重复烧 3–7 遍）」。模块顶层文档串仍保留着指数扩容补全的旧策略描述，实际行为以 `_run_leaf_once` 的代码为准。

### 2.6 进度心跳联动

`_emit_leaf_progress` 输出 `DSH leaf progress: %d/%d (%s) pages=%d`，由 `entry.py` 的 `_DetailHandler` 消费并转成叶子完成度，心跳帧据此刷新百分比与已写篇数。否则默认只报「相对基线的路径改动数」，会饱和在文档总数上。完成数按 **active 叶子集合 ∩ 账本 key** 去重计，与断点恢复的 skip 判定同口径（账本里重复 key 只算一次，非本轮 key 不算）。协议流与日志消费的细节见 [engine_4_engine.md](engine-4-engine.md)。

---

## 3. 叶子无净进展熔断（leaf_progress_guard.py）

### 3.1 问题背景

真机案例：`cordis.patch.yml.md` 一片叶子跑了 41 次 `undo_edit` + 537 次 `str_replace`，文件哈希在 7 个状态间来回振荡，单次 `agent.run` 共 444 次请求仍未撞到 `request_limit=500`，额度被烧到 666 次请求才被手动取消。既有三层保险都拦不住：

| 既有保险 | 为什么拦不住 |
| --- | --- |
| `request_limit` | 是单次 `agent.run` 的预算，振荡几十轮也到不了顶 |
| `doc_guard` | 只在页面缺失时提醒 |
| `_run_leaf_once` | 只在叶子**结束之后**检查，看不到叶子内部在转圈 |

因此守卫必须下沉到**工具出口**，在每次写命令后立刻检查。

### 3.2 状态机与三条判据

`LeafProgressState` 按当前叶子写集逐文件记录状态签名（内容 `sha1` 或字符串 `'absent'`，被删掉也算一种状态），整体签名 = 按 `self.paths` 顺序的 `(路径, 状态)` 元组。

```mermaid
stateDiagram-v2
    [*] --> Watching: begin_leaf() → note_initial()
    Watching --> Watching: on_write() 状态变化且为新签名 → 记入 seen_signatures，streak 归零
    Watching --> Watching: on_write() 状态未变 → 不计数（命令失败/被写集拒绝/old_str 不匹配）
    Watching --> Counting: 状态变化但签名已在 seen_signatures → no_progress_streak += 1
    Counting --> Watching: 新签名出现，streak 归零
    Counting --> Tripped: streak >= leafNoProgressLimit
    Watching --> Tripped: 同一文件 undo_edit 累计 >= leafNoProgressLimit
    Watching --> Tripped: 同一文件 create 累计 >= 3
    Tripped --> [*]: raise LeafProgressTripped（BaseException）
```

三条判据（任一命中即停）：

1. **签名振荡**：连续 `leafNoProgressLimit` 次写操作后，写集整体状态签名仍是此前见过的旧签名（A→B→A→B 从第二次回到旧状态起累计）；
2. **撤销过度**：同一文件累计 `undo_edit` 次数 ≥ `leafNoProgressLimit`（是判据 1 的强信号，提前停以省掉后续几次）；
3. **反复重建**：同一文件累计 `create` 次数 ≥ `DEFAULT_CREATE_LIMIT`（= 3），说明撤销把文件撤没了。

判据 2、3 只在**该命令确实改变了文件状态**时才累计；文件状态没变（写命令失败、被写集拒绝、`old_str` 不匹配）**不计入任何判据**——`str_replace_editor` 对这类失败只返回提示字符串而不抛异常，计入就会误熔断正常叶子。同一条规则也让同一响应内并发执行的多个工具调用对齐：后完成的调用读到同一状态时不计数。

`_file_state` 只把 `FileNotFoundError` 当 `'absent'`；权限不足这类真实 IO 错误会上抛，不能当成一种「状态」参与振荡判定（会掩盖故障并误熔断）。

### 3.3 注入点与激活条件

```mermaid
flowchart TB
    ENTRY["entry.py: install_runtime(no_progress_limit)"] --> INST["install() → set_limit + _wrap_tool"]
    INST --> W1["包装 str_replace_editor_tool.function_schema.function"]
    ENTRY --> W2["_wrap_update_agent()<br/>包装 PydanticAIBackend.run_update_agent"]
    ENTRY --> W3["_wrap_stale_scan()<br/>包装 StaleScanner._fix 置 _SUPPRESSED"]
    W2 --> CTX["begin_leaf(paths, limit)<br/>仅当 deps.allowed_write_paths 非空"]
    CTX --> W1
    W1 --> SIG["state.on_write(command, target, label)"]
    SIG -->|"命中判据"| TRIP["raise LeafProgressTripped"]
    TRIP --> CATCH["fsoft_runtime._run_leaf_once 显式捕获"]
    CATCH --> RB["回滚半成品 + 保留失败 CallCost + 不写断点"]
```

- **为什么选 `run_update_agent` 建作用域**：它是 sync 引擎里唯一走编辑代理的路径（叶子 edit 与 related pages 都经它），且 `deps` 里带写集 `allowed_write_paths`，守卫激活条件与它同源，不必依赖 `write_roles` 键名或断点存储是否装载。全量生成 / 模块重写走 `run_module_agent`，不经过这里，因此不计数。
- **为什么改 `function_schema.function`**：`pydantic_ai_backend` 与 `generate_sub_module_documentations` 共享同一个 `str_replace_editor_tool` 对象，改一次对所有导入点生效。安装时校验签名必须是 `async` + `takes_ctx`，否则直接 `RuntimeError`，拒绝静默继续。
- **只写命令计数**：`_WRITE_COMMANDS = {create, str_replace, insert, undo_edit}`，`view` 只读、不计入。
- **`LeafProgressTripped` 继承 `BaseException`**：pydantic-ai 只把 `Exception` 类工具错误转成重试提示，引擎里到处是 `except Exception` 会把叶子失败吞成 no-op；只有非 `Exception` 才能一路穿透到 `_run_leaf_once` 的显式捕获点。这与 `channel_breaker.ChannelBreakerTripped` 的设计理由一致（见 [engine_4_engine.md](engine-4-engine.md)）。
- **Step 6.2 抑制**：`StaleScanner._fix` 同样带写集调用 `run_update_agent`，但它只 `except Exception`，守卫异常会穿出 `orchestrator` 与 `action_generate` 撕掉协议流。因此 `_wrap_stale_scan` 在 `_fix` 期间置 `_SUPPRESSED=True`，工具层因当前叶子状态为 `None` 也不计数。

### 3.4 与断点层的协作：失败叶子的收口

```mermaid
sequenceDiagram
    participant LAR as LeafAgentRunner.run（tap）
    participant RLO as _run_leaf_once
    participant SRE as guarded str_replace_editor
    participant LPS as LeafProgressState
    participant REC as self.record
    participant ST as progress.jsonl

    RLO->>RLO: 快照 _RECORD_LISTS / write_sets / docsDir .md 哈希
    RLO->>LAR: await orig_leaf_run(...)
    LAR->>SRE: 连续写命令
    SRE->>LPS: on_write(command, target, label)
    LPS-->>SRE: "连续 N 次写操作后状态仍是旧状态"
    SRE-->>LAR: raise LeafProgressTripped
    LAR-->>RLO: 异常冒泡（BaseException）
    RLO->>REC: 回滚各列表，仅追加 _guard_trip_call 产生的失败 CallCost
    RLO->>RLO: 还原该叶改动的 .md（pages/ → base/ → 删除）
    RLO-->>LAR: 返回 None
    LAR->>ST: 不写进度（该叶下次续跑仍会重试）
    RLO->>REC: errors 追加 "leaf ... failed: no-progress guard tripped (...)"
```

特别地，`_guard_trip_call` 保证了守卫中断时记录形状的一致性：守卫触发时上游不会记任何 call，于是补一条带 `error` 的 `CallCost("leaf_agent", page, 0.0, last_usage, "LeafProgressTripped: <reason>")`，让 `entry` 的 `_failed_blockers` 能把它翻译成 `partial`。**非增量轮**（无断点仓库、`_CURRENT_STORE` 为空）同样在 `tapped_run` 里做这个收口，防止守卫异常穿出 `entry` 撕掉协议流。

---

## 4. 配置与安装入口

| 入口 | 参数 | 语义 |
| --- | --- | --- |
| `fsoft_runtime.install_incremental_adapters(resume=True, repo_path=None)` | `resume` | `True`（增量轮）跨任务复用固定断点仓库；`False`（全量轮）忽略并清空断点重跑。通过模块级 `_ALLOW_RESUME` 生效，幂等（`_dsh_plan_resume_installed` 标记） |
| `leaf_progress_guard.install_runtime(no_progress_limit)` | `no_progress_limit` | `<= 0` 表示关闭（不包装工具）；`> 0` 时同时装工具层守卫与 `run_update_agent` / `_fix` 作用域包装，返回生效阈值 |
| `leaf_progress_guard.set_limit(limit)` | `limit` | 只改全局阈值，之后每次 `run_update_agent` 按它武装当前叶子 |

两个安装函数都幂等（`_dsh_progress_guard` / `_dsh_plan_resume_installed` / `_dsh_progress_tap_installed` 标记），重复调用不会叠层包装。调用方都是协议入口 `entry.py`，见 [engine_4_engine.md](engine-4-engine.md)。

---

## 5. 关键不变量小结

| 不变量 | 保障手段 |
| --- | --- |
| 已完成叶子的产物在下一轮任务（不同 `jobId`、不同 `docsDir`）中精确还原 | 断点仓库固定在仓库内 + `base/` 与 `pages/` 双快照 + `_apply_done_overlay` |
| 断点写入不会被 `clear_store` 破坏 | 锁文件位于 checkpoint 目录之外 |
| 并发任务不会互相阻塞或写坏断点 | `_try_store_lock` 非阻塞降级为「本轮独立执行」 |
| 断点只在源码图与基线未变时复用 | `graph_hash` + `last_compiled_commit` 双校验 |
| 半成品不会污染下一轮 | 失败叶子回滚 `.md`、不写 `progress.jsonl` |
| 编辑振荡不会无限烧上下文 | 工具出口的 `LeafProgressState` 三条判据 + `BaseException` 穿透 |
| 熔断不会撕掉协议流 | 非增量轮的 `tapped_run` 收口 + `StaleScanner._fix` 抑制 |

---

## 6. 相关模块

- [engine_4_engine.md](engine-4-engine.md)：协议入口 `entry.py`、`channel_breaker.py`、`context_budget.py` 等同一 Python 运行期的其余护栏与桥接。
- [engine_4.md](engine-4.md)：`engine_4` 分组总览（含 `proofread.js`、`output.js`、`process-tree.js`）。
- [engine_2.md](engine-2.md)：引擎契约校验与 `llm-bridge.js`，属于 Node 侧的协议/模型调用桥。
- [engine_3.md](engine-3.md)：原生运行与状态通道。
- [engine_5_python_runtime.md](engine-5-python-runtime.md)：`tree_coverage.py`（`adopt_unowned_files` / `file_owner`）、`stage_map.py` 等本模块依赖的 Python 辅助组件。
