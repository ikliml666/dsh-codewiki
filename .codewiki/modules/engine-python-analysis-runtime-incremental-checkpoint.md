---
title: 增量检查点与模块树覆盖补齐
type: module
source_files:
  - lib/engine/python/fsoft_runtime.py
  - lib/engine/python/tree_coverage.py
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_Source_Analysis_and_Search_Foundation/engine_python_analysis_runtime/engine_python_analysis_runtime_incremental_checkpoint.md
---
# 增量检查点与模块树覆盖补齐

本模块是 FSoft 原生引擎 Python 侧的**增量适配层**，由 `lib\engine\python\fsoft_runtime.py` 与 `lib\engine\python\tree_coverage.py` 两个文件组成。它以猴子补丁（monkey patch）方式挂载在上游 `IncrementalUpdater`、`LeafAgentRunner`、`PydanticAIBackend` 之上，解决三类在真实增量编译中反复出现的问题：

1. **跨任务断点丢失**：每个任务都有自己的 `job.id` 和临时 `docsDir`，把冻结计划与叶子进度放在 `docsDir` 会导致下一轮永远读不到断点，从而每轮从头重算 Step 0–4、重写同一批受影响文章。本模块把断点固定在仓库内的 `.codewiki/temp/dsh-leaf-checkpoint/`，实现跨 `jobId` 的续跑。
2. **撞预算造成顽固 partial**：上游把 `request_limit` / `UsageLimitExceeded` 吞进 `CallCost.error` 或 `UpdateRecord.errors`，导致大模块或大叶子反复在固定页上撞死。本模块在叶子级与模块级分别做指数预算扩容重试。
3. **module_tree 未收录文件导致校验永久失败**：上游 `validate_module_file_coverage` 要求依赖图中的每个文件都被某个叶子认领，而 Step 2 的 `repair_tree` 只处理本轮 `diff.added` 的组件。本模块按上游自己的路由规则把历史漏挂文件补挂到最近的叶子上。

本模块位于 [Python 引擎分析运行时](engine-python-analysis-runtime.md) 之下，与 [协议入口与阶段映射](engine-python-analysis-runtime-protocol-entry.md)、[通道熔断](engine-python-analysis-runtime-channel-breaker.md)、[源码分析面与阶段映射](engine-python-analysis-runtime-surface-and-stage-map.md) 共同构成 Node 侧调用上游 FSoft 引擎的 Python 边界；Node 侧对应的增量决议、基线水合与受管状态逻辑见 [Wiki 计划应用、覆盖与文档状态：原生状态](wiki-plan-application-coverage-and-document-state-native-state.md) 与 [引擎调用与原生编排：原生编排](engine-invocation-and-native-runner-native-orchestration.md)。

## 架构与组件关系

```mermaid
flowchart LR
  subgraph NodeLayer["Node 编排层（进程外）"]
    N1["native-run.js<br/>增量决议与 resume 开关"]
    N2["native-state.js<br/>跨轮受管状态水合"]
    N3["client.js / runEngine<br/>协议行与进程树管理"]
  end

  subgraph EntryLayer["Python 协议入口层"]
    E1["entry.py / action_generate"]
    E2["attach_detail_tap<br/>日志细节探针"]
  end

  subgraph ThisModule["本模块：增量检查点与覆盖补齐"]
    F1["fsoft_runtime.py<br/>install_incremental_adapters"]
    F2["wrapped_run<br/>冻结计划与续跑判定"]
    F3["_store_lock / _try_store_lock<br/>跨进程文件锁"]
    F4["_install_progress_tap<br/>逐叶进度与预算重试"]
    F5["install_module_budget_retry<br/>模块写作预算扩容"]
    T1["tree_coverage.py<br/>file_owner / adopt_unowned_files"]
    CK[".codewiki/temp/dsh-leaf-checkpoint<br/>plan.json / progress.jsonl / base / pages"]
  end

  subgraph Upstream["上游 FSoft 引擎（vendor 锁版本）"]
    U1["IncrementalUpdater.run<br/>_plan / 叶子循环"]
    U2["LeafAgentRunner.run"]
    U3["PydanticAIBackend.run_module_agent"]
    U4["validate_module_file_coverage<br/>route_by_rules"]
  end

  N1 -->|"payload.resume"| N3
  N2 -->|"hydrateDocsDir / hasFrozenLeafPlan"| N1
  N3 -->|"stdin 一行 JSON<br/>action=update"| E1
  E1 -->|"is_update 时安装"| F1
  E1 -->|"总是安装"| F5
  E1 -->|"stdout progress 帧"| N3
  E2 -.->|"监听 codewiki.src.be 日志"| F4
  F1 --> F2
  F1 --> F4
  F2 --> F3
  F2 -->|"写入与校验"| CK
  F2 -->|"调用原方法"| U1
  F2 -->|"补齐未归属文件"| T1
  T1 -->|"T.add_component"| U1
  T1 -.->|"同上游规则"| U4
  F4 -->|"逐叶追加进度"| CK
  F4 -->|"调用原方法"| U2
  F5 -->|"调用原方法"| U3
```

### 与其他文档的边界

| 关注点 | 归属文档 |
| --- | --- |
| 协议行、UTF-8 守卫、心跳、`action_generate` 装配顺序 | [协议入口与阶段映射](engine-python-analysis-runtime-protocol-entry.md) |
| 空产出压力计数与整轮熔断 | [通道熔断](engine-python-analysis-runtime-channel-breaker.md) |
| 源码排除规则、依赖图指纹来源、增量阶段百分比 | [源码分析面与阶段映射](engine-python-analysis-runtime-surface-and-stage-map.md) |
| 增量决议、`resume` 判定、基线推进、写集落地 | [引擎调用与原生编排：原生编排](engine-invocation-and-native-runner-native-orchestration.md) |
| `_native-state` 目录、`isStateDocPath`、`hydrateDocsDir` | [Wiki 计划应用、覆盖与文档状态：原生状态](wiki-plan-application-coverage-and-document-state-native-state.md) |
| Node ↔ Python 协议读写、静默/超时判定、进程树终止 | [引擎调用与原生运行：Node/Python 客户端](engine-invocation-and-native-runner-node-python-client.md) |
| 模型 loopback 桥、限流与空产出统计 | [LLM 与 OpenAI 桥](llm-and-openai-bridges.md) |
| 搜索索引与工作区分析面 | [工作区源码分析与搜索基础](workspace-source-analysis-and-search-foundation.md) |

## 核心组件详解

### `lib\engine\python\fsoft_runtime.py`：跨任务断点与自适应预算

#### 常量与目录定位

| 名称 | 取值 | 用途 |
| --- | --- | --- |
| `ADAPTER_VERSION` | `6` | 冻结计划 `plan.json` 的协议版本，不匹配即清断点重来 |
| `CHECKPOINT_DIRNAME` | `"dsh-leaf-checkpoint"` | 断点目录名 |
| `MAX_LIMIT_RETRIES` | `2` | 叶子与模块各最多额外重试 2 次（共 3 次尝试） |
| `MAX_REQUEST_LIMIT` | `1000` | 扩容后 `request_limit` 的硬上限，与 `entry.py` 的下发上限一致 |
| `_RECORD_LISTS` | `calls`, `verdicts`, `pages_written`, `pages_removed`, `write_set_violations`, `detector_notes`, `errors` | 需要按叶子切片记账并回放的 `UpdateRecord` 列表字段 |

`checkpoint_root(repo_path)` 返回 `<repo>/.codewiki/temp/dsh-leaf-checkpoint/`；仅当拿不到 `repo_root` 时退化为 `docs_dir.parent / CHECKPOINT_DIRNAME`。该目录位于 `.codewiki/temp/` 的非白名单路径下，Node 侧 `isStateDocPath` 会将其排除，因此既不进入 git 受管状态，也不进入 `cw index` 索引，更不会污染下一轮的水合基线。

#### 跨进程文件锁：`_store_lock` 与 `_try_store_lock`

两者都以 `<repo>/.codewiki/temp/dsh-leaf-checkpoint.lock` 为锁文件，刻意放在断点目录**外面**，防止 `clear_store`（`shutil.rmtree`）把锁 inode 删掉而导致并发进程各持一把不同的锁。Windows 用 `msvcrt.locking`，POSIX 用 `fcntl.flock`，锁文件以 `"a+b"` 打开并在 `finally` 中解锁关闭。

| 函数 | 语义 | 使用场景 |
| --- | --- | --- |
| `_store_lock` | **阻塞式**独占锁（`LK_LOCK` / `LOCK_EX`），等待直到拿到锁，yield `True` | 需要保证互斥的串行临界区；作为本模块导出的核心锁原语 |
| `_try_store_lock` | **非阻塞**尝试锁（`LK_NBLCK` / `LOCK_EX \| LOCK_NB`），拿不到立刻 yield `False` | 断点读写的所有实际路径：已有其他进程正在操作断点时本轮独立执行，不碰共享断点，避免并行任务互相阻塞或读半截状态 |

`_atomic_write_json` 使用 `pid + time.time_ns()` 临时文件加 `fsync` 与 `os.replace` 写 `plan.json`；`_append_jsonl` 每写完一行即 `flush` + `fsync`，保证进程被强杀时已完成叶子的进度不丢。

#### 冻结计划、指纹与基线还原辅助函数

| 函数 | 职责 |
| --- | --- |
| `_graph_fingerprint(new_graph)` | 按 `cid` 排序，把 `cid`、`source_code`、`depends_on`（排序后逗号连接）拼进 SHA-256，得到源码图指纹 `graph_hash`，用于判断冻结计划里的 diff/order 是否仍成立 |
| `_baseline_commit(repo_path, docs_dir)` | 依次读 `docs_dir/_meta.yaml` 与 `<repo>/.codewiki/_meta.yaml` 的 `last_compiled_commit`，读不到才回退 `_head_commit`。**不能用 git HEAD**：partial 轮也会自动提交 wiki 产物让 HEAD 前移，拿 HEAD 比对会让下一轮误判「基线变了」而清掉本可续跑的断点 |
| `_md_hashes(root)` | 递归收集 `*.md` 的 `{相对路径: sha1}`，跳过 `temp/dsh-leaf-checkpoint/` 前缀，用于计算叶子 delta 的 `changed_rel` / `removed_rel` |
| `_snapshot_base(docs_dir, base_dst)` | 在 `_plan` 之前把 `.md`、`module_tree.json`、`metadata.json`、`temp/reference_index.json`、`temp/artifact_index.json` 与 `temp/dependency_graphs/*.json` 复制到 `base/`，返回基线页面列表 `base_pages` |
| `_restore_base(docs_dir, store)` | 只删除 `docsDir` 中全部 `.md` 并从 `base/` 完整还原，不动 `_meta.yaml`、`engine-lock.json` 等其它文件 |
| `_apply_done_overlay(docs_dir, store, base_pages)` | 在基线上精确叠加已完成叶子的改动（含删页墓碑），细节见下文 |
| `_restore_prev_graph_from_store(docs_dir, store, old_graph_path)` | 从 `base/temp/dependency_graphs/` 取快照图复制回 `old_graph_path`，使续跑时 `snapshot_old_graph` 看到的是与冻结计划一致的旧图 |
| `_load_saved_plan(store, repo_root, docs_dir, graph_hash, allow_resume)` | 在短锁内完成「读计划 → 校验哈希/版本/基线 → 还原 `docsDir` 现场」，返回 `(plan, skip_pages, base_pages)` 或 `None` |
| `_replay_progress` / `_replay_progress_into` / `_merge_delta` | 按 `key` 去重回放 `progress.jsonl` 中的 `delta`，把 7 个列表字段与 `write_sets` 合并回本轮 `UpdateRecord`，让上游统计不丢已完成叶子的账 |
| `clear_store(store)` | 删除整个断点仓库；仅在计划不匹配、早退或全部 active 叶子都完成时调用 |

`_apply_done_overlay` 的四步还原顺序是续跑正确性的核心：

1. 遍历 `progress.jsonl`（按 `key` 去重）汇总 `done_changed` 与 `done_removed`，路径统一把 `\` 换成 `/`。
2. 非基线页中不在 `done_changed` 的全部删除，清掉中断现场留下的半成品新页。
3. 基线页中在 `done_removed` 的删除；既不在 `done_changed` 又被中断现场改过的从 `base/` 还原。
4. 把 `pages/` 中所有已完成叶子的 `.md` 覆盖回 `docsDir`，并从 `base/` 恢复 `module_tree.json` 与 `metadata.json`，防止未完成叶子的树改动污染上层 `snapshot_old_graph`。

#### `install_incremental_adapters` 与 `wrapped_run`

`install_incremental_adapters(resume=True, repo_path=None)` 设置模块级开关 `_ALLOW_RESUME`，并以 `IncrementalUpdater._dsh_plan_resume_installed` 守卫保证只安装一次。它替换 `IncrementalUpdater.run` 为 `wrapped_run(self, old_graph_path, new_graph, leaf_nodes, revision)`，同时调用 `_install_progress_tap()`。

`wrapped_run` 通过 `contextvars.ContextVar` `_CURRENT_STORE`（默认空串）把当前断点路径传给叶子 tap，保证并发任务之间的上下文隔离。其分支逻辑如下：

- **续跑分支**（`_load_saved_plan` 非 `None`）：`plan_path_owned = True`，`skip_pages` 为已完成叶子 key 集合，回放进度账本，还原旧图路径 `effective_old_graph_path`，记录「跨任务续跑生效：跳过 N 个已完成叶子」。
- **首轮分支**：在非阻塞锁内清空断点并 `_snapshot_base` 得到 `base_pages`；调用 `self._plan(...)`。若返回 `early_outcome`（如无变更早退），持锁再清断点后直接返回；否则取 `plan["plan"]`，若 `plan["new_tree"]` 非空则调用 `adopt_unowned_files` 并把补挂结果写进 `rec.detector_notes`；最后持锁 `_atomic_write_json` 冻结 `plan.json`（含 `version`、`graph_hash`、`base_commit`、`base_pages`、`plan`），置 `plan_path_owned = True`。
- **执行与收尾**：把 `tap_store` 设为 `str(store)`（仅 `plan_path_owned` 时非空）后调用上游 `orig_run(..., plan=plan, skip_pages=skip_pages)`，并在 `finally` 中 `reset` contextvar。结束后仅当 `plan["active_keys"]` 为空或是 `progress.jsonl` 中 `done_keys` 的子集时才 `clear_store`；否则保留断点并日志说明剩余未完成叶子数，供下一次任务（无论新 `jobId` 与否）继续写。

#### `_install_progress_tap`、`tapped_run` 与 `_run_leaf_with_budget_retry`

`_install_progress_tap` 以 `LeafAgentRunner._dsh_progress_tap_installed` 守卫替换 `LeafAgentRunner.run`。`tapped_run` 先从 `_CURRENT_STORE` 取断点路径：为空则直接透传上游；非空则调用 `_run_leaf_with_budget_retry`，以 `leaf_key = "/".join(report.leaf_path or ()) or str(report.page)` 作为进度主键。

成功时，`tapped_run` 在非阻塞锁内把 `changed_map` 中的页面经临时文件 + `os.replace` 原子同步到 `pages/`，把 `removed_map` 中的页面从 `pages/` 删除（作为墓碑），然后 `_append_jsonl` 追加一行 `{"key", "delta", "changed_rel", "removed_rel}"`。失败（`outcome is None`）时不记进度，日志说明「续跑时仅重试该叶」，其他已完成叶子保持跳过。

`_run_leaf_with_budget_retry` 在相对整叶起点的账本与页面哈希快照之上运行 `MAX_LIMIT_RETRIES + 1` 次（0/1/2）：

- 快照 `leaf_start_md = _md_hashes(root)`、`snap_lists`（7 个列表字段）与 `snap_ws = deepcopy(self.record.write_sets)`。
- 第 `attempt > 0` 次尝试且 `orig_limit` 非空时，将 `cfg.request_limit` 设为 `min(MAX_REQUEST_LIMIT, int(orig_limit) * (2 ** attempt))`，即 **×2、×4**，并在 `finally` 中恢复原值。
- 每次尝试后计算 `delta`（各记录列表的新增尾部）、`changed_rel`（`after_md` 与 `leaf_start_md` 的差异）与 `removed_rel`。
- `_delta_has_error` 判断 `calls` 中是否有 `error`；`_is_limit_error_text` 通过小写匹配 `usagelimitexceeded`、`request would exceed`、`request_limit` 或同时包含 `request limit` 与 `exceed` 来识别预算超限。
- 撞预算且还有重试次数：回滚 `record` 的列表与 `write_sets` 后 `continue`（磁盘状态由上游 `_regenerate_leaf` 先删旧页重写自然处理）。
- 最终仍失败：回滚列表与 `write_sets`，仅把失败 `calls` 追加回 `record.calls` 如实报 partial；对磁盘上发生变化的每个 `.md` 从 `pages/rel` 或 `base/rel` 还原（取先存在的候选），都没有则删除；写入 `leaf <report.page> failed after 3 attempts` 到 `record.errors`，返回 `None`。
- 成功：把 `write_sets` 相对 `snap_ws` 的增量补进 `delta`，返回 `(delta, changed_rel, {r: "" for r in removed_rel})`。

#### `install_module_budget_retry`

以 `PydanticAIBackend._dsh_module_budget_retry_installed` 守卫包装 `run_module_agent`，覆盖全量 Step 6 与增量 Step 6.1 的缺页生成。仅当 `self._config` 与 `orig_limit` 均存在时生效。

第 `attempt > 0` 次尝试把 `request_limit` 放大为 `min(MAX_REQUEST_LIMIT, int(orig_limit) * (2 ** (attempt + 1)))`，即 **×4、×8**（比叶子级更激进）。捕获异常时，若已是最后一次或不是预算超限文本则原样抛出；否则删除本次可能写了一半的页面再重试：优先用 `find_doc(working_dir, module_name, tree_now)` 定位，模块路径为空时用 `module_doc_file(module_name, list(module_path), config_layout(cfg))` 计算。删除是必要的，否则 `run_module_agent` 的「页已存在直接返回」会把预算重试变成早退假成功。重试期间扩容预算保持不变，因此递归子代理读 `deps.config.request_limit` 同样拿到扩容值；`finally` 恢复 `orig_limit`。

### `lib\engine\python\tree_coverage.py`：未归属文件补齐

#### `file_owner(tree, components, relative_path)`

调用上游 `module_file_owners(tree, components).get(relative_path)`，返回第一个认领该文件的叶子路径（`/` 分隔），无人认领时返回 `None`。它是查询既有归属的只读工具，补齐逻辑本身不依赖它的返回值，而是直接使用上游 `module_file_owners` 的全量映射。

#### `adopt_unowned_files(tree, components, opts=None)`

空树对应上游的「整仓单页模式」，直接返回 `[]`；`components` 为空或没有缺口也直接返回 `[]`。否则：

1. `expected = component_files(list(components), components)`，`owned = set(module_file_owners(tree, components))`，`missing = sorted(expected - owned)`。
2. 准备上游规则上下文：`compute_valid_leaf_types(components)`、`T.owner_map(tree)`、`_leaf_files(tree, components)`（叶子路径 → 其认领的文件集合）。无叶子时返回 `[]`。
3. 对每个缺失文件 `rel`，取 `ids = [cid for cid in components if components[cid].relative_path == rel]`，用 `filter_leaf_nodes(ids, components, valid_types)` 筛出可做叶子的组件；依次对 `leafable or ids` 调 `route_by_rules(cid, components[cid], owner_map, components, options)`，取第一个带 `leaf_path` 的决策为目标叶子。
4. 若规则路由无结果，回退 `_nearest_leaf(rel, leaves)`：按 `(-最大共同目录前缀层数, 该叶子已认领文件数, 叶子路径字典序)` 取最小者（`_shared_prefix` 只比较目录部分，`_dirname` 统一 `\` 为 `/`）。
5. 对 `ids` 中每个组件调用 `T.add_component(tree, target, cid)` 并同步 `owner_map[cid] = target`，记录日志后把 `rel` 加入返回列表。

补挂**只改变内存中的 module_tree 归属登记**，不改任何已写页面；最终的覆盖校验仍由上游 `validate_module_file_coverage` 执行。

## 断点仓库布局与数据协议

```mermaid
flowchart TB
  Root["<repo>/.codewiki/temp/"]
  Lock["dsh-leaf-checkpoint.lock<br/>跨进程锁 inode，位于仓库外防 rmtree"]
  Store["dsh-leaf-checkpoint/"]
  Plan["plan.json<br/>version=6 / graph_hash / base_commit<br/>base_pages / plan"]
  Prog["progress.jsonl<br/>每叶一行 key + delta + changed_rel + removed_rel"]
  Base["base/<br/>_plan 之前的基线快照"]
  Pages["pages/<br/>已完成叶子的 .md 增量副本与删页墓碑"]
  Docs["本轮临时 docsDir<br/>%TEMP%/dsh-codewiki-native-<jobId>"]

  Root --> Lock
  Root --> Store
  Store --> Plan
  Store --> Prog
  Store --> Base
  Store --> Pages
  Plan -.->|"校验通过则冻结执行计划"| Docs
  Base -.->|"_restore_base 清 .md 后还原"| Docs
  Pages -.->|"_apply_done_overlay 叠加"| Docs
  Docs -.->|"每叶完成后原子同步"| Pages
  Docs -.->|"tapped_run 追加一行"| Prog
```

| 条目 | 内容 | 生命周期 |
| --- | --- | --- |
| `plan.json` | `ADAPTER_VERSION`、`graph_hash`、`base_commit`、`base_pages`、冻结的 `plan`（含 `new_tree` 与 `active_keys`） | 首轮 `_plan` 成功后原子写入；计划不匹配、早退或全部 active 叶子完成时清除 |
| `progress.jsonl` | 每行一个已完成叶子的 `key`、`delta`（7 个列表 + `write_sets`）、`changed_rel`、`removed_rel` | 逐叶 `fsync` 追加；与 `plan.json` 同生命周期 |
| `base/` | `_plan` 前的 `.md`、`module_tree.json`、`metadata.json`、`temp/reference_index.json`、`temp/artifact_index.json`、`temp/dependency_graphs/*.json` | 首轮写入，供 `_restore_base` / `_restore_prev_graph_from_store` 读取 |
| `pages/` | 已完成叶子写出的 `.md` 副本；删页以「文件中不存在」作为墓碑，由 `progress.jsonl` 的 `removed_rel` 驱动删除 | 逐叶原子覆盖；叠加到新 `docsDir` 后还原「已完成叶子已生效」的现场 |

`delta` 回放使本轮 `EngineResult` 与面板统计包含此前任务已完成叶子的调用、裁定与写集，而 `skip_pages` 使这些叶子在 `orig_run` 中被跳过，二者共同保证「账本完整」与「不重复烧预算」。

## 流程：续跑判定与现场还原

```mermaid
flowchart TD
  A["wrapped_run 进入"] --> B{"_ALLOW_RESUME 开启?"}
  B -->|否| C["走首轮分支"]
  B -->|是| D["_load_saved_plan<br/>_try_store_lock 非阻塞尝试"]
  D -->|"未拿到锁或 plan.json 不存在"| C
  D --> E{"version=6 且 graph_hash 一致<br/>plan 为 dict 且 base_pages 为 list<br/>base/ 存在 且 base_commit 一致?"}
  E -->|否| F["clear_store 清断点"] --> C
  E -->|是| G["读取 progress.jsonl<br/>构造 skip_pages"]
  G --> H["_restore_base<br/>清 docsDir 全部 .md 后从 base/ 还原"]
  H --> I["_apply_done_overlay<br/>叠加已完成叶子改动与删页墓碑"]
  I --> J["_restore_prev_graph_from_store<br/>还原旧依赖图路径"]
  J --> K["_replay_progress_into<br/>回放进度账本到 record"]
  K --> L["调用 orig_run<br/>传入 plan 与 skip_pages"]

  C --> M["_try_store_lock 成功则 clear_store<br/>并 _snapshot_base 得到 base_pages"]
  M --> N["await self._plan"]
  N -->|"含 early_outcome"| O["持锁 clear_store 后返回早退结果"]
  N --> P["取 plan 与 plan.new_tree"]
  P --> Q["adopt_unowned_files<br/>补齐未归属文件并记 detector_notes"]
  Q --> R["_atomic_write_json 冻结 plan.json<br/>plan_path_owned=True"]
  R --> S["设置 _CURRENT_STORE"] --> L

  L --> T{"全部 active_keys<br/>均在 done_keys 中?"}
  T -->|是| U["clear_store 正常收尾"]
  T -->|否| V["保留断点并日志剩余叶子数"]
```

续跑必须同时满足三个条件，任何一项不成立即 `clear_store` 后走干净首轮：

1. `resume` 开启（Node 侧 `runNativeJob` 的 `resume` 来自 `hasFrozenLeafPlan(docsDir)` 与增量决议，见 [原生状态](wiki-plan-application-coverage-and-document-state-native-state.md)）且断点目录存在 `plan.json`。
2. `ADAPTER_VERSION` 与 `graph_hash` 与本轮新图指纹一致，即源码图没有变化，冻结计划中的 diff 与执行顺序仍然成立。
3. `base_commit` 与本轮基线 commit 一致，即已提交基线没有被别的任务推进（任一侧为空时放行）。

注意 `_load_saved_plan` 已在短锁内完成 `docsDir` 的现场还原，因此 `wrapped_run` 解包时忽略其返回的 `base_pages`，直接使用冻结的 `plan` 与 `skip_pages` 调用上游 `orig_run`。

## 流程：逐叶执行、进度追加与预算扩容重试

```mermaid
sequenceDiagram
  participant U as "IncrementalUpdater.run"
  participant L as "LeafAgentRunner.run (tapped_run)"
  participant R as "_run_leaf_with_budget_retry"
  participant C as "cfg.request_limit"
  participant O as "orig_leaf_run（上游）"
  participant S as "断点仓库 store"

  U->>L: "按冻结计划执行叶子（skip_pages 已跳过）"
  L->>R: "读取 _CURRENT_STORE，快照账本与 md 哈希"
  loop "attempt = 0..2"
    alt "attempt > 0"
      R->>C: "设为 min(1000, orig_limit * 2**attempt)"
    end
    R->>O: "orig_leaf_run(self, report, write_roles, component_ids)"
    O-->>R: "调用完成（异常可能吞进 record.calls）"
    R->>C: "finally 恢复 orig_limit"
    R->>R: "计算 delta / changed_rel / removed_rel"
    alt "delta 有预算超限错误且 attempt < 2"
      R->>R: "回滚 record 列表与 write_sets 后重试"
    else "delta 有其它错误或重试耗尽"
      R->>S: "从 pages/ 或 base/ 还原变化的 .md"
      R-->>L: "返回 None（失败叶子不记进度）"
    else "无错误"
      R-->>L: "返回 (delta, changed_rel, removed_rel)"
    end
  end
  L->>S: "_try_store_lock 成功后原子同步 pages/"
  L->>S: "删除 removed_rel 墓碑"
  L->>S: "_append_jsonl 追加一行进度"
```

预算扩容的两条路径在放大倍数与异常来源上不同：

| 路径 | 挂载点 | 扩容倍数 | 失败信号 | 页面回滚方式 |
| --- | --- | --- | --- | --- |
| 叶子级 `_run_leaf_with_budget_retry` | `LeafAgentRunner.run` | ×2、×4（封顶 1000） | `delta["calls"]` 中的 `error` 文本匹配 `_is_limit_error_text` | 从 `pages/rel` 或 `base/rel` 还原，否则删除；最终失败不记进度 |
| 模块级 `install_module_budget_retry` | `PydanticAIBackend.run_module_agent` | ×4、×8（封顶 1000） | 抛出的异常文本匹配 `_is_limit_error_text` | 删除本次半写页面（`find_doc` 或 `module_doc_file` 定位），让重试重新生成 |

叶子级「失败仍不记进度」的设计保证：下次续跑时只重试该叶，其他已完成叶子全部跳过；而失败尝试的 `calls` 会如实回写 `record.calls` 并附 `leaf <report.page> failed after 3 attempts`，使终态 partial 与 blockers 可见，不会伪装成 done。

## 跨层调用时序

```mermaid
sequenceDiagram
  participant Node as "native-run.js / client.js"
  participant Entry as "entry.py / action_generate"
  participant Adapter as "fsoft_runtime.install_incremental_adapters"
  participant ModRetry as "fsoft_runtime.install_module_budget_retry"
  participant Updater as "IncrementalUpdater.run"
  participant Tap as "fsoft_runtime.tapped_run"
  participant Coverage as "tree_coverage.adopt_unowned_files"
  participant CK as "dsh-leaf-checkpoint"

  Node->>Entry: "stdin JSON action=update, resume, docsDir, requestLimit"
  Entry->>Adapter: "install_incremental_adapters(resume=True, repo_path)"
  Adapter->>Updater: "替换 run 并调用 _install_progress_tap"
  Entry->>ModRetry: "install_module_budget_retry()"
  Entry->>Updater: "adapter.generate() 内部进入增量更新"
  Updater->>CK: "_load_saved_plan 读 plan.json 与 progress.jsonl"
  alt "命中续跑"
    CK-->>Updater: "plan + skip_pages"
    Updater->>CK: "_restore_base + _apply_done_overlay 还原 docsDir"
  else "干净首轮"
    Updater->>CK: "_snapshot_base 与 _atomic_write_json 冻结计划"
    Updater->>Coverage: "adopt_unowned_files(tree, new_graph, opts)"
    Coverage-->>Updater: "补挂文件列表 → rec.detector_notes"
  end
  Updater->>Tap: "逐叶执行（_CURRENT_STORE 传递断点路径）"
  Tap->>CK: "同步 pages/ 与追加 progress.jsonl"
  Tap-->>Updater: "成功叶子计入进度，失败叶子跳过记录"
  Updater->>CK: "active_keys 全完成时 clear_store"
  Updater-->>Entry: "EngineResult / _last_update_record"
  Entry-->>Node: "stdout result 行（含 updateOutcome 与 blockers）"
```

`entry.py` 的 `_DETAIL_PATTERNS` 会从 `codewiki.src.be` logger 中解析 `DSH leaf progress: N/M (merged|running) pages=K` 与 `DSH leaf finished pages=K leaves=N/M`，把逐叶完成度拼进进度帧的 `detail`；`fsoft_runtime.py` 正是使用 `logging.getLogger("codewiki.src.be")` 输出断点续跑与扩容日志，因此本模块的日志同时服务于观测与续跑诊断。安装顺序也有硬约束：`install_module_budget_retry()` 在构造 `CLIDocumentationGenerator` 之前无条件调用，`install_incremental_adapters(resume=True, repo_path=...)` 仅在 `is_update`（`action=update`）时调用，全新一轮绝不读取或跳过旧断点。

## 构建、环境与部署约束

断点适配层运行在上游 FSoft Python 引擎进程内，依赖其 `codewiki.src.be` 包与闭合依赖环境：

| 文件 | 与本模块的关系 |
| --- | --- |
| `package.json` | 声明默认通道驱动上游 FSoft Python 引擎（需本机 Python 3.10+ venv 与闭合依赖），并把 `lib`、`tools/fsoft-engine/setup-env.sh`、锁定依赖清单纳入发布文件 |
| `cordis.patch.yml` | `nativeEngineEntry` 默认 `lib/engine/python/entry.py`，`nativeEnginePython` 由 `DSH_CODEWIKI_PYTHON` 或配置指定；`nativeEngineTimeoutMs` 默认 180 分钟。环境不闭合时以 `engine-deps` 明确失败，不会默默绕过本适配层 |
| `tools/fsoft-engine/setup-env.sh` | 用 `--no-deps` + `locked-requirements.txt` + `constraints.txt` 精确复制已验证环境，editable 安装 FSoft 本体，再经 `pip check` 与 import 冒烟验收；这是 `ADAPTER_VERSION` 与上游类签名得以稳定的前提 |

上游源码由 `vendor/fsoft-codewiki` 以 editable 方式提供，`ADAPTER_VERSION = 6` 与上游 `_plan` / `IncrementalUpdater.run` / `LeafAgentRunner.run` 的签名、字段（`active_keys`、`new_tree`、`record.calls`、`record.write_sets`）强绑定。升级上游或调整断点协议时必须同步递增 `ADAPTER_VERSION`，否则 `_load_saved_plan` 会认为旧断点不兼容并清库重来。

## 关键不变量与排障要点

1. **断点不放在 `docsDir`**：临时 `docsDir` 按 `job.id` 变化且上游 partial 会在函数末尾清理；固定仓库内 `.codewiki/temp/dsh-leaf-checkpoint/` 才能跨任务续跑。
2. **锁文件在断点目录外**：`dsh-leaf-checkpoint.lock` 与 `dsh-leaf-checkpoint/` 平级，避免 `clear_store` 的 `rmtree` 删除锁 inode 造成互斥失效。
3. **非阻塞优先**：实际断点读写走 `_try_store_lock`，其他进程正在操作时立即让本轮独立执行，绝不等待或读取半截断点；`_store_lock` 提供需要严格互斥时的阻塞式原语。
4. **基线 commit 取自 `_meta.yaml` 而非 git HEAD**：partial 轮也会产生 wiki 提交，用 HEAD 会误判基线变化而清掉可续跑断点。
5. **`pages/` + `progress.jsonl` 共同构成现场**：`pages/` 保存已完成叶子的页面内容与删页墓碑，`progress.jsonl` 保存跳过的 key 与回放账本，两者缺一不可；`_apply_done_overlay` 最后恢复 `module_tree.json` 与 `metadata.json`，避免半成品树污染上层 `snapshot_old_graph`。
6. **失败叶子不记进度**：预算重试耗尽后回滚账本与页面并如实上报 partial，下次续跑只重试它；已完成的叶子全部跳过。
7. **模块级重试先删半写页**：否则 `run_module_agent` 的「页已存在直接返回」会把扩容重试变成早退假成功。
8. **补挂不改页面**：`adopt_unowned_files` 只修改内存中的 `module_tree` 归属，用于消除 `Invalid module file coverage: missing=[...]` 这类每轮复现且不自愈的校验失败；最终校验仍由上游执行。
9. **断点排除出受管状态**：`.codewiki/temp/` 非白名单文件由 Node 侧 `isStateDocPath` 过滤，不进 git、不进 `cw index`、不进入 `_native-state` 水合。
