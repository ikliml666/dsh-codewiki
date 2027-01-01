---
title: Python 引擎运行时与分析器：增量检查点与产物归属
type: module
source_files:
  - lib/engine/python/fsoft_runtime.py
  - lib/engine/python/tree_coverage.py
tags: []
generated_by: fsoft-native
fsoft_page: Native_workspace_analysis,_search,_and_validation_toolchain/Python_engine_runtime_and_analyzers/Python_engine_runtime_and_analyzers_incremental_checkpoint.md
---
# Python 引擎运行时与分析器：增量检查点与产物归属

本模块是 FSoft 原生引擎**跨任务增量续跑**的 Python 侧适配层，由两个文件构成：

- `lib/engine/python/fsoft_runtime.py`：以猴子补丁方式包裹上游 `IncrementalUpdater.run` 与 `LeafAgentRunner.run`，把首轮 `_plan`（Step 0–4）的执行计划冻结到仓库内的固定断点仓库，为每片叶子即时追加进度账本与增量产物副本，使进程被强杀、超时或撞预算后，下一轮任务能够精确跳过已完成叶子、只重试未完成的叶子。核心组件为 `_store_lock`（跨进程文件锁）与 `install_incremental_adapters`。
- `lib/engine/python/tree_coverage.py`：按上游自身的归属规则，把 `module_tree` 尚未收录的源文件补挂到最合适的已有叶子上，避免每轮增量都在上游的覆盖校验处抛出 `Invalid module file coverage: missing=[...]`。核心组件为 `file_owner` 与 `adopt_unowned_files`。

两者的协作点是 `install_incremental_adapters` 在冻结计划得到 `plan["new_tree"]` 之后立即调用 `adopt_unowned_files`，把补挂结果固化进冻结计划，再由上游按这份树继续执行。协议入口如何挂接本模块见 [协议入口与阶段映射](python-engine-runtime-and-analyzers-protocol-entry.md)，整体运行时见 [Python 引擎运行时与分析器](python-engine-runtime-and-analyzers.md)，模型通道熔断见 [模型通道与熔断](python-engine-runtime-and-analyzers-model-channel-breaker.md)。

## 1. 设计动机：为什么断点不能放在 `docsDir`

每个新任务都有不同的 `job.id`，也就有不同的临时 `docsDir`（如 `%TEMP%/dsh-codewiki-native-<jobId>`）。若把 `dsh_leaf_plan.json` 与进度放在 `docsDir`：

1. 下一轮任务进场时目录已换成另一个 jobId 的临时目录，断点永远读不到；
2. 上游 partial 收尾会走到函数末尾清理，进一步抹掉现场；
3. 结果是每轮都从头重算 Step 0–4、重写同一批受影响文章，撞预算或超时时陷入「反复烧钱却永远不收敛」的循环。

因此断点仓库固定在**仓库内**的 `<repo>/.codewiki/temp/dsh-leaf-checkpoint/`（非白名单 `temp/` 文件由 `native-state.js::isStateDocPath` 排除，不进 git、不进 cw 索引、也不进入受管状态）。锁文件刻意放在断点目录**外面**（`<repo>/.codewiki/temp/dsh-leaf-checkpoint.lock`），防止 `clear_store(shutil.rmtree)` 把锁 inode 删掉，导致两个并发进程各持不同 inode 的同名牌锁。

## 2. 模块架构与组件关系

```mermaid
flowchart TB
  subgraph Node["Node 侧编排与持久化"]
    NR["native-run.js::runNativeJob<br/>增量决议 / resume 透传 / 基线裁决"]
    NS["native-state.js<br/>isStateDocPath / hydrateDocsDir / hasFrozenLeafPlan"]
    CL["client.js::runEngine<br/>stdin 一行 JSON / stdout 协议帧"]
    EN["entry.py::action_generate<br/>is_update 时安装增量适配"]
  end

  subgraph FSoft["FSoft vendor 引擎"]
    IU["IncrementalUpdater.run<br/>_plan / Step 0-4 / 叶子循环"]
    LAR["LeafAgentRunner.run<br/>单叶子写作与记账"]
    TREE["updater.tree / tree_repair.route_by_rules<br/>module_scope / leaf_selection"]
  end

  subgraph Runtime["fsoft_runtime.py 适配层"]
    INSTALL["install_incremental_adapters<br/>wrapped_run / _ALLOW_RESUME"]
    LOAD["_load_saved_plan<br/>哈希与基线校验 / 现场还原"]
    LOCKS["_store_lock / _try_store_lock<br/>_CURRENT_STORE"]
    TAP["_install_progress_tap<br/>tapped_run / _run_leaf_once"]
    IO["_snapshot_base / _restore_base<br/>_apply_done_overlay / _atomic_write_json<br/>_append_jsonl / _replay_progress"]
    FP["_graph_fingerprint / _baseline_commit<br/>_md_hashes / _delta_has_error"]
  end

  subgraph Coverage["tree_coverage.py 文件归属"]
    FO["file_owner"]
    ADOPT["adopt_unowned_files<br/>_nearest_leaf / _leaf_files"]
  end

  subgraph Store["仓库内 .codewiki/temp/dsh-leaf-checkpoint"]
    PLAN["plan.json"]
    PROG["progress.jsonl"]
    BASE["base/"]
    PAGES["pages/"]
    LOCKF["../dsh-leaf-checkpoint.lock"]
  end

  NR -->|"action=update, resume, updateOptions"| CL
  CL -->|"平铺 JSON 请求行"| EN
  EN -->|"install_incremental_adapters(resume=True, repo_path)"| INSTALL
  INSTALL -->|"包裹 IncrementalUpdater.run"| IU
  INSTALL -->|"install_progress_tap 包裹 LeafAgentRunner.run"| LAR
  INSTALL --> LOAD
  INSTALL --> FP
  INSTALL --> ADOPT
  LOAD --> LOCKS
  LOAD --> IO
  TAP --> LOCKS
  TAP --> IO
  TAP --> FP
  LOCKS --> LOCKF
  IO --> PLAN
  IO --> PROG
  IO --> BASE
  IO --> PAGES
  ADOPT --> TREE
  ADOPT --> FO
  IU -->|"_plan 后的 new_tree"| ADOPT
  IU --> LAR
  NS -.排除断点文件 / 水合基线.-> NR
```

### 组件职责速查

| 组件 | 所在文件 | 职责 |
| --- | --- | --- |
| `_store_lock` / `_try_store_lock` | `fsoft_runtime.py` | 断点仓库外的跨进程独占/非阻塞文件锁，Windows 走 `msvcrt.locking`，POSIX 走 `fcntl.flock` |
| `checkpoint_root` | `fsoft_runtime.py` | 计算固定断点根 `<repo>/.codewiki/temp/dsh-leaf-checkpoint` |
| `install_incremental_adapters` | `fsoft_runtime.py` | 一次性安装 `IncrementalUpdater.run` 与 `LeafAgentRunner.run` 包装（幂等标记 `_dsh_plan_resume_installed` / `_dsh_progress_tap_installed`），冻结计划、校验续跑、清理断点 |
| `_load_saved_plan` | `fsoft_runtime.py` | 短锁内读取 `plan.json`，校验 `ADAPTER_VERSION` / `graph_hash` / `base_commit` / `base_pages`，还原 `docsDir` 现场 |
| `_run_leaf_once` / `_install_progress_tap` | `fsoft_runtime.py` | 逐叶执行、账本差分、失败回滚、即时写 `pages/` 与 `progress.jsonl` |
| `_snapshot_base` / `_restore_base` / `_apply_done_overlay` | `fsoft_runtime.py` | 基线快照、基线复原、已完成叶子增量覆盖（含删页墓碑） |
| `_graph_fingerprint` / `_baseline_commit` | `fsoft_runtime.py` | 源码图指纹与基线 commit 判据 |
| `file_owner` | `tree_coverage.py` | 查询某个相对路径被哪个叶子认领（斜杠分隔路径，无人认领返回 `None`） |
| `adopt_unowned_files` | `tree_coverage.py` | 按上游路由规则与最近邻策略把未归属文件的组件补挂到已有叶子 |

### 外部依赖

- 上游 Python 包：`codewiki.src.be.updater.orchestrator.IncrementalUpdater`、`codewiki.src.be.updater.leaf_agent.LeafAgentRunner`、`codewiki.src.be.updater.tree`、`codewiki.src.be.updater.tree_repair.route_by_rules`、`codewiki.src.be.module_scope.component_files` / `module_file_owners`、`codewiki.src.be.dependency_analyzer.leaf_selection.compute_valid_leaf_types` / `filter_leaf_nodes`、`codewiki.src.be.updater.options.UpdateOptions`、`codewiki.src.config.MODULE_TREE_FILENAME`。这些由 `tools/fsoft-engine/setup-env.sh` 以 editable 方式安装的 vendor 引擎提供，详见 [构建、打包与配置](build-packaging-and-configuration.md)。
- 上游调用：`entry.py::action_generate` 仅在 `is_update=True` 时调用 `install_incremental_adapters(resume=True, repo_path=str(repo_path))`；全量轮绝不安装续跑包装，也绝不读旧断点。
- Node 侧编排：`lib/engine/native-run.js::runNativeJob` 通过 `updateOptions.extra.resume` 与顶层 `resume` 透传 `effectiveResume`；受管状态与排除规则来自 `lib/engine/native-state.js`，见 [工作区清单与文档状态](workspace-manifest-and-documentation-state.md)。协议与结果契约见 [引擎执行客户端](engine-execution-client.md)。

## 3. 断点仓库布局与持久化协议

`checkpoint_root(repo_path)` 返回 `Path(repo_path) / ".codewiki" / "temp" / CHECKPOINT_DIRNAME`，其中 `CHECKPOINT_DIRNAME = "dsh-leaf-checkpoint"`、`ADAPTER_VERSION = 6`。

| 路径 | 内容 | 写入时机 / 读取者 |
| --- | --- | --- |
| `plan.json` | 冻结的 `_plan`（Step 0–4）、`graph_hash`、`base_commit`、`base_pages`、`version` | 首轮 `_plan` 成功后经 `_atomic_write_json` 写入；`_load_saved_plan` 读取 |
| `progress.jsonl` | 每片叶子完成一行：`key`、`delta`、`changed_rel`、`removed_rel` | `tapped_run` 经 `_append_jsonl` 立即追加；`_read_progress_rows` / `_replay_progress` 读取 |
| `base/` | `_plan` 之前的基线产物快照：所有 `.md`、`module_tree.json`、`metadata.json`、`temp/reference_index.json`、`temp/artifact_index.json`、`temp/dependency_graphs/*.json` | 首轮取得初始化锁后由 `_snapshot_base` 写入；`_restore_base` / `_apply_done_overlay` / `_restore_prev_graph_from_store` 读取 |
| `pages/` | 已完成叶子写出的 `.md` 增量副本；删页以「不存在 + `removed_rel` 墓碑」表达 | `tapped_run` 在每片叶子成功后原子覆盖写入；`_apply_done_overlay` 与失败回滚读取 |
| `../dsh-leaf-checkpoint.lock` | 跨进程锁文件，位于断点目录外 | `_store_lock` / `_try_store_lock` |

写入安全性：

- `_atomic_write_json` 写临时文件 `<name>.<pid>.<time_ns>.tmp` + `flush` + `os.fsync` + `os.replace`，保证 `plan.json` 不会出现半截 JSON；
- `_append_jsonl` 逐行追加 `json.dumps(..., ensure_ascii=False, default=str)` 并 `flush` / `os.fsync`；
- `_read_progress_rows` 跳过空行与 `ValueError` 行、只保留带 `key` 的 dict，容忍进程被强杀时最后一行不完整；
- `_md_hashes(root)` 递归 `*.md` 计算 SHA-1（相对路径 POSIX 化），显式跳过 `temp/dsh-leaf-checkpoint/` 自身，避免断点目录被误当产物；
- `_RECORD_LISTS` 定义需要记录 delta 的账本列表：`calls`、`verdicts`、`pages_written`、`pages_removed`、`write_set_violations`、`detector_notes`、`errors`，再加上 `write_sets` 字典的差集。

## 4. 跨进程锁与并发控制

`_store_lock(repo_path)` 是阻塞式上下文管理器：打开 `<repo>/.codewiki/temp/dsh-leaf-checkpoint.lock`（`a+b`），Windows 用 `msvcrt.locking(f.fileno(), msvcrt.LK_LOCK, 1)`，POSIX 用 `fcntl.flock(f.fileno(), fcntl.LOCK_EX)`；`finally` 中解锁（`LK_UNLCK` / `LOCK_UN`）并吞掉解锁 `OSError`，关闭句柄。

`_try_store_lock(repo_path)` 是非阻塞版本，`LK_NBLCK` / `LOCK_EX | LOCK_NB` 失败即 `yield False`，用于「已有其他进程正在操作断点时立即返回 False，本轮独立执行、不碰共享断点」。这一点至关重要：断点仓库是跨任务共享的，若并发任务阻塞等待锁再读写同一份断点，会互相污染已完成叶子的进度与 `pages/`。

锁粒度分工：

- `_load_saved_plan`、`_replay_progress_into`、进度追加、断点清理、计划写入都包在 `_try_store_lock` 的短锁内；
- `_CURRENT_STORE: contextvars.ContextVar[str]`（默认 `""`）在 `wrapped_run` 调用 `orig_run` 前 `set(str(store))`，`finally` 中 `reset`，把 store 路径安全传给同进程内的 `LeafAgentRunner` 包装；只有 `plan_path_owned = True` 时才会传递非空 store，从而避免「独立执行、不碰共享断点」的轮次误写断点。
- `_store_lock` 本身在当前模块中作为阻塞锁原语提供，供需要独占断点的调用路径使用；续跑主链默认采用 `_try_store_lock` 的非阻塞语义。

## 5. 续跑准入与现场还原

### 5.1 准入条件

`_load_saved_plan(store, repo_root, docs_dir, graph_hash, allow_resume)` 在 `allow_resume=False` 时立即返回 `None`。其余全部满足才续跑：

1. `_try_store_lock` 拿到锁且 `plan.json` 存在、可解析为 dict；
2. `raw["version"] == ADAPTER_VERSION`（6）；
3. `raw["graph_hash"] == _graph_fingerprint(new_graph)`；
4. `raw["plan"]` 是 dict、`raw["base_pages"]` 是 list、`_base_dir(store)` 存在；
5. `base_commit` 一致：`not base_commit_saved or not base_commit_now or base_commit_saved == base_commit_now`。

任一不满足 → 记日志「断点仓库与当前源码图/基线不匹配，清理后按全新增量计划执行」，`clear_store(store)` 后返回 `None`，走干净首轮。

`_graph_fingerprint(new_graph)` 对 `sorted(new_graph)` 逐节点拼接 `cid\0source_code\0sorted(depends_on)\n` 后取 SHA-256，保证源码图未变时冻结计划里的 diff/order 仍然成立。`_baseline_commit(repo_root, docs_dir)` 依次读 `docs_dir/_meta.yaml` 与 `<repo>/.codewiki/_meta.yaml` 的 `last_compiled_commit`（仅在整轮 done 时推进），找不到才回退 `_head_commit(repo_path)`（`git rev-parse HEAD`，10s 超时）。代码注释特别强调不能用 git HEAD：partial 轮也可能自动提交 wiki 产物让 HEAD 前移，拿 HEAD 比对会误判「基线已变」而清掉本可续跑的断点。

### 5.2 `docsDir` 现场还原三步

```mermaid
flowchart TB
  A["_load_saved_plan 校验通过"] --> B["skip_pages = progress.jsonl 中出现过的 key 集合"]
  B --> C["_restore_base: 清掉 docsDir 全部 .md<br/>从 base/ 快照还原全部文件"]
  C --> D["_apply_done_overlay 步骤 1:<br/>非基线页只保留 done_changed 中的页<br/>清掉半成品新页"]
  D --> E["_apply_done_overlay 步骤 2:<br/>基线页按 done_removed 删除<br/>未在 done_changed 且被动过的从 base/ 还原"]
  E --> F["_apply_done_overlay 步骤 3:<br/>把 pages/ 已完成叶子的 .md 覆盖回 docsDir"]
  F --> G["_apply_done_overlay 步骤 4:<br/>从 base/ 恢复 module_tree.json 与 metadata.json"]
  G --> H["_restore_prev_graph_from_store:<br/>从 base/temp/dependency_graphs 还原旧图"]
  H --> I["返回 (plan, skip_pages, base_pages)"]
```

`_apply_done_overlay` 先按 `key` 去重扫描 `progress.jsonl`，聚合 `done_changed` 与 `done_removed`（路径统一 `\` → `/`）。步骤 4 恢复基线 `module_tree.json` / `metadata.json`，是为了防止未完成叶子的树改动被上层 `snapshot_old_graph` 污染。这样还原出的现场精确等价于「已完成叶子已生效、未完成叶子完全未动」，且不依赖上一轮临时目录还活着。

## 6. 冻结计划与续跑执行流程

`install_incremental_adapters(resume=True, repo_path=None)` 更新模块级 `_ALLOW_RESUME`，若 `IncrementalUpdater._dsh_plan_resume_installed` 已为真则直接返回（幂等）。随后用 `wrapped_run` 替换 `IncrementalUpdater.run`（保存 `orig_run`），并调用 `_install_progress_tap()`。

```mermaid
sequenceDiagram
  participant E as entry.py::action_generate
  participant R as wrapped_run
  participant L as _load_saved_plan
  participant U as orig_run (IncrementalUpdater)
  participant C as tree_coverage.adopt_unowned_files
  participant T as tapped_run / _run_leaf_once
  participant D as 断点仓库

  E->>R: install_incremental_adapters(resume=True)
  R->>R: graph_hash = _graph_fingerprint(new_graph)
  R->>L: _load_saved_plan(store, repo_root, docs_dir, graph_hash, _ALLOW_RESUME)
  alt 续跑条件全部满足
    L->>D: 读 plan.json / progress.jsonl / base/ / pages/
    L->>L: _restore_base + _apply_done_overlay
    L-->>R: (plan, skip_pages, base_pages)
    R->>R: _replay_progress_into(rec, store, repo_root)<br/>_restore_prev_graph_from_store
  else 全新增量计划
    L-->>R: None（不匹配时已 clear_store）
    R->>D: _try_store_lock → clear_store → _snapshot_base
    R->>U: await self._plan(effective_old_graph_path, new_graph, leaf_nodes)
    U-->>R: planned（含 early_outcome 或 plan）
    R->>C: adopt_unowned_files(plan["new_tree"], new_graph, self.opts)
    C-->>R: adopted 文件列表 → rec.detector_notes
    R->>D: _atomic_write_json(plan.json, version/graph_hash/base_commit/base_pages/plan)
  end
  R->>R: _CURRENT_STORE.set(str(store) if plan_path_owned else "")
  R->>U: await orig_run(..., plan=plan, skip_pages=skip_pages)
  loop 每片未完成叶子（已完成叶子按 skip_pages 跳过）
    U->>T: LeafAgentRunner.run 被 tapped_run 包裹
    T->>T: _run_leaf_once 计算 delta / changed_rel / removed_rel
    T->>D: 成功则写 pages/ 与 progress.jsonl；失败仅回滚磁盘与账本、不记进度
  end
  R->>R: _CURRENT_STORE.reset(token_store)
  R->>D: active_keys ⊆ done_keys 时 clear_store；否则保留断点
  R-->>E: return record
```

关键细节：

- **首轮 `_plan` 早退**：若 `planned` 含 `early_outcome`，在持有初始化锁时 `clear_store(store)` 后直接返回 `early_outcome`，不留下半截断点。
- **`adopt_unowned_files` 接入点**：在 `plan["new_tree"]` 为非空 dict 时调用，返回的补挂文件列表写入 `rec.detector_notes`（如「补齐 N 个未归属文件到已有叶子：…」），Notes 随结果向上可见。
- **断点清理条件**：只有冻结计划里的 `active_keys` 全部出现在 `progress.jsonl` 的 `done_keys` 中，才 `clear_store(store)`；否则保留断点并记录「本轮仍有 N 个叶子未完成，断点已保留供下次续跑」。无论下一轮 `jobId` 是否变化，只要 `resume` 与哈希/基线条件满足，即可接着写剩余叶子。
- **账本回放**：续跑分支调用 `_replay_progress_into(rec, store, repo_root)` → `_replay_progress` → `_merge_delta`，把已完成叶子的 `_RECORD_LISTS` 与 `write_sets` 合并进本轮 `UpdateRecord`，使本轮 `writtenCount` / `blockers` / 记账与「已完成叶子已生效」的现场一致。

## 7. 逐叶进度账本、撞预算与失败回滚

`_install_progress_tap()` 用 `tapped_run` 包裹 `LeafAgentRunner.run`（幂等标记 `_dsh_progress_tap_installed`）。若 `_CURRENT_STORE.get("")` 为空（非断点所有轮次），直接透传 `orig_leaf_run`，不碰共享断点。

`_run_leaf_once(self, report, write_roles, component_ids, orig_leaf_run)` 的执行顺序：

1. 记录叶子开始前的 `leaf_start_md = _md_hashes(docs_dir)`、`snap_lists`（`_RECORD_LISTS` 各列表快照）与 `snap_ws = copy.deepcopy(self.record.write_sets)`；
2. `await orig_leaf_run(self, report, write_roles, component_ids)`；
3. 计算 `delta`（账本列表尾部新增部分）、`changed_rel`（`after_md` 与 `leaf_start_md` 的 SHA-1 差异）与 `removed_rel`（开始存在而现在消失的 `.md`）；
4. 若 `_delta_has_error(delta)`（检查 `calls` 中任一 `error` 非空）→ **失败分支**；
5. 否则把 `write_sets` 差集并入 `delta`，返回 `(delta, changed_rel, {r: "" for r in removed_rel})`。

```mermaid
flowchart TB
  S["_run_leaf_once 进入<br/>快照 md 哈希 / _RECORD_LISTS / write_sets"] --> O["await orig_leaf_run"]
  O --> D["计算 delta / changed_rel / removed_rel"]
  D --> Q{"_delta_has_error(delta)?"}
  Q -->|"是：撞 request_limit 或模型异常"| RB["账本回滚到 snap_lists / snap_ws<br/>仅保留 failed_calls"]
  RB --> FS["磁盘逐个回滚变化文件:<br/>优先 pages/rel → base/rel → 否则 unlink"]
  FS --> ER["record.errors 追加<br/>leaf 对应页面 failed within request_limit"]
  ER --> NONE["返回 None → 不写断点进度<br/>日志记录「续跑时仅重试该叶」"]
  Q -->|"否：成功"| OK["delta 并入 write_sets 差集"]
  OK --> TAP["tapped_run: leaf_key = leaf_path 或 report.page"]
  TAP --> CP["复制 changed 文件到 pages/<br/>临时文件 + os.replace 原子覆盖"]
  CP --> DEL["删除 pages/ 中的 removed_rel 墓碑"]
  DEL --> APP["_append_jsonl 追加一行进度"]
```

关于撞预算（`request_limit` / `UsageLimitExceeded`）的策略，当前实现与文件头旧注释存在差异，应以代码为准：

- 文件头 docstring 仍描述「按指数放大本次运行预算（×2，封顶 1000）重跑该叶子，最多 2 次」的历史方案；
- `_run_leaf_once` 的实际代码明确改为**不扩容预算、不整叶重跑**（×2/×4 重跑会把上下文重复烧 3–7 遍）：撞 `request_limit` 只执行一次，失败叶子回滚账本与半成品磁盘，保留真实 `CallCost.error` 以如实报 `partial`，并且**不记进度**。下一轮断点续跑只重试这一个未完成的叶子，其他已完成叶子全部跳过。

`tapped_run` 在拿到成功 outcome 后，用 `_try_store_lock(repo_root)` 获取非阻塞锁：拿不到锁就直接返回（本轮独立执行、不碰共享断点）；拿到锁则把 `changed_map` 对应文件从 `docs_dir` 原子复制到 `pages_store`，删除 `removed_map` 对应的 `pages/` 文件，再经 `_append_jsonl` 追加 `{key, delta, changed_rel, removed_rel}`。`leaf_key` 取 `"/".join(report.leaf_path)`，为空时退回 `str(report.page)`。

## 8. 模块树覆盖补挂（`tree_coverage.py`）

上游 `validate_module_file_coverage` 要求「依赖图里出现的每个文件都被某个叶子模块认领」，而 Step 2 的 `repair_tree` 只处理本轮 `diff.added` 的组件。历史上某轮没写进树的文件（例如新增文件正好落在 `full_fallback` 轮、或当时组件不属于叶子类型）会永远不进树，之后每轮增量都在校验处抛 `Invalid module file coverage: missing=[...]` 且不会自愈。

`adopt_unowned_files(tree, components, opts=None)` 按上游自己的规则补挂，只改树、不改任何已写页面：

```mermaid
flowchart TB
  A["adopt_unowned_files(tree, components, opts)"] --> B{"tree 或 components 为空?"}
  B -->|"是"| Z["返回 []（空树是上游整仓单页模式，无叶子可挂）"]
  B -->|"否"| C["expected = component_files(all components)<br/>owned = set(module_file_owners(tree, components))<br/>missing = sorted(expected - owned)"]
  C --> D{"missing 为空?"}
  D -->|"是"| Z
  D -->|"否"| E["valid_types = compute_valid_leaf_types<br/>owner_map = T.owner_map(tree)<br/>leaves = _leaf_files(tree, components)"]
  E --> F{"leaves 为空?"}
  F -->|"是"| Z
  F -->|"否"| G["逐个 missing 文件:<br/>ids = relative_path == rel 的组件<br/>leafable = filter_leaf_nodes(ids, components, valid_types)"]
  G --> H["对 leafable or ids 逐个调用<br/>route_by_rules(cid, components[cid], owner_map, components, options)"]
  H --> I{"找到 decision.leaf_path?"}
  I -->|"是"| K["target = decision.leaf_path"]
  I -->|"否"| J["_nearest_leaf(rel, leaves)<br/>按 (-共享目录前缀深度, 叶子文件数, 路径字典序) 取最小"]
  J --> K
  K --> L["对每个 cid: T.add_component(tree, target, cid)<br/>owner_map[cid] = target"]
  L --> M["logger.info 记录补挂 → adopted.append(rel)"]
  M --> G
```

辅助函数：

- `_dirname(rel)`：把 `\` 统一为 `/` 后取目录名；
- `_shared_prefix(a, b)`：计算两个文件所在目录的共同前缀段数，用于最近邻距离；
- `_leaf_files(tree, components)`：遍历 `T.iter_nodes(tree)`，跳过有 `children` 的非叶节点，返回 `叶子路径 -> component_files(...)` 集合；
- `_nearest_leaf(file_rel, leaves)`：按 `(-proximity, len(files), "/".join(path))` 排名取最小，即优先目录最接近、其次文件数最少、最后路径字典序最小；
- `file_owner(tree, components, relative_path)`：基于 `module_file_owners(tree, components)` 返回首个认领者（斜杠分隔路径），无人认领返回 `None`。可供外部诊断某个文件是否已归属，补挂本身不调用它。

补挂优先级严格遵循上游规则：同文件 → 同目录 → 邻居多数 → 目录最近邻（先 `route_by_rules`，失败再 `_nearest_leaf`），校验本身仍由上游执行。

## 9. 与上层编排的集成边界

| 上层组件 | 交互 | 说明 |
| --- | --- | --- |
| `entry.py::action_generate` | `is_update` 为真时 `install_incremental_adapters(resume=True, repo_path=str(repo_path))` | 在构造 `CLIDocumentationGenerator` 之前安装；全量轮不安装，绝不读旧断点 |
| `native-run.js::runNativeJob` | 传入 `resume: effectiveResume` 与 `updateOptions.extra.resume`；仅 `resolution === UPDATE` 时涉及 | `effectiveResume` 由 `nativeState.hasFrozenLeafPlan(docsDir)` 决定；检测到冻结计划时保留当前产物现场、不水合基线，由 Python 侧跳过已完成叶子 |
| `native-state.js::isStateDocPath` | 排除 `dsh_leaf_plan.json` / `dsh_leaf_progress.jsonl` / `dsh_leaf_checkpoint.json` 及其 `.tmp` 变体 | 断点仓库位于 `.codewiki/temp/`，不在受管状态目录 `.codewiki/_native-state/docs/` 内，因此不进 git 与 cw 索引 |
| `client.js::runEngine` | `engineResult` / `protocolViolations` / 超时与静默判定 | 断点续跑不改变跨语言协议帧格式；超时后按 `writtenCount > 0` 判 `partial`，断点保留供下一轮续跑 |

**版本演进提示**：`native-state.js::hasFrozenLeafPlan` 仍按历史版本 5 检查 `docsDir/dsh_leaf_plan.json` 与 `docsDir.dsh-leaf-base`，而当前 Python 侧 `fsoft_runtime.py` 已升级为 `ADAPTER_VERSION = 6`、使用 `<repo>/.codewiki/temp/dsh-leaf-checkpoint/plan.json`。当 `effectiveResume` 判定与 Python 断点仓库不一致时，`install_incremental_adapters` 的 `_load_saved_plan` 仍以自身 `version` / `graph_hash` / `base_commit` 校验为准，不匹配即清断点走全新增量计划；排查「为什么这一轮没有续跑」时应同时核对这两处版本判据与 `docsDir` 现场。

由于断点仓库位于 `<repo>/.codewiki/temp/`，而每个新任务会更换 `docsDir`，`_load_saved_plan` 在校验通过后必须先用 `_restore_base` + `_apply_done_overlay` 把新 `docsDir` 水合为「已完成叶子已生效」的现场，再交给 `orig_run`；这正是本模块与 [工作区清单与文档状态](workspace-manifest-and-documentation-state.md) 中常规 `hydrateDocsDir` 水合路径的关键区别。

## 10. 不变量与排障要点

1. **单一事实来源**：冻结计划只由 `_plan` 生成一次，`progress.jsonl` 是已完成叶子的唯一进度账本；`pages/` 与目标 `docsDir` 的增量副本必须一致，否则 `_apply_done_overlay` 无法精确还原现场。
2. **锁在断点目录外**：`dsh-leaf-checkpoint.lock` 绝不可移进 `dsh-leaf-checkpoint/`，否则 `clear_store(rmtree)` 会删掉锁 inode 造成并发互斥失效。
3. **冲突即清断点**：`version` / `graph_hash` / `base_commit` 任一变化（源码图变了、基线被别的任务推进了、适配器升级了）都清断点重做全新增量计划，避免把旧 diff 套到新图上。
4. **失败叶子不记进度**：含失败的 `calls` 会回滚账本与磁盘到叶子执行前状态，保留失败调用以便上层如实报 `partial`，续跑时仅重试该叶。
5. **共享断点不并发写**：`_try_store_lock` 拿不到锁时本轮独立执行（空 `_CURRENT_STORE`），`tapped_run` 直接透传，避免两个任务互相覆盖 `pages/` 与 `progress.jsonl`。
6. **补挂不改页面**：`adopt_unowned_files` 只向 `tree` 登记组件，页面是否重写仍由上游增量流程与质量门裁决；空树（整仓单页模式）与缺失 `leaves` 时安全返回 `[]`。

相关页面：[协议入口与阶段映射](python-engine-runtime-and-analyzers-protocol-entry.md)、[模型通道与熔断](python-engine-runtime-and-analyzers-model-channel-breaker.md)、[源码分析面与搜索](python-engine-runtime-and-analyzers-source-surface-and-search.md)、[Python 引擎运行时与分析器](python-engine-runtime-and-analyzers.md)、[引擎执行与桥接](engine-execution-and-bridges.md)、[引擎执行客户端](engine-execution-client.md)、[工作区清单与文档状态](workspace-manifest-and-documentation-state.md)、[构建、打包与配置](build-packaging-and-configuration.md)。
