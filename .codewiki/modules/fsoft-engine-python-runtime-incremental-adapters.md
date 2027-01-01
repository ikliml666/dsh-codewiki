---
title: FSoft 引擎 Python 运行时：增量适配层与树覆盖补齐
type: module
source_files:
  - lib/engine/python/fsoft_runtime.py
  - lib/engine/python/tree_coverage.py
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Production_and_FSoft_Engine_Runtime/FSoft_Engine_Python_Runtime/FSoft_Engine_Python_Runtime_incremental_adapters.md
---
# FSoft 引擎 Python 运行时：增量适配层与树覆盖补齐

本模块是 FSoft 原生引擎增量更新链路的「现场适配层」，由两个 Python 文件构成：

- `lib\engine\python\fsoft_runtime.py`：冻结首轮执行计划、按叶子粒度追加进度、在中断后现场断点续跑（不还原目录、不重放 Step 0–4），清单中标注的核心组件 `fsoft_runtime.py::_load_completed` 对应其断点计划与进度加载回放链路（由 `_try_load_plan`、`_replay_progress` 实现）。
- `lib\engine\python\tree_coverage.py`：补齐 `module_tree` 未收录文件的叶子归属，其中核心组件 `file_owner` 查询某个文件被哪个叶子认领，`adopt_unowned_files` 执行实际补挂。

它不实现依赖图、聚类或文章写作算法，而是在上游 `codewiki.src.be.updater.orchestrator.IncrementalUpdater` 与 `codewiki.src.be.updater.leaf_agent.LeafAgentRunner` 上做轻量猴补丁（monkey-patch），使长跑的增量轮具备可恢复性与自愈性。入口装配见 [入口与通道守卫](fsoft-engine-python-runtime-entry-and-channel-guard.md)，源码分析面见 [源码分析](fsoft-engine-python-runtime-source-analysis.md)，Python 运行时总览见 [FSoft 引擎 Python 运行时](fsoft-engine-python-runtime.md)。

## 1. 模块职责与问题背景

### 1.1 为什么需要冻结计划 + 现场续跑

上游增量更新（Step 0–6）中，Step 0–4 负责旧图加载、图 diff、RoutingAgent、重聚类并产出执行计划，Step 5 按叶子顺序串行写文章，Step 6 做收尾校验。一次完整的增量轮可能耗时数十分钟，若进程被超时、静默熔断或用户取消打断（见 [引擎入口、结果契约与输出](engine-entrypoint-result-contract-and-output.md) 中的 `runEngine`），旧版断点方案通过整目录还原 `docsDir` 再重放 Step 0–4 来恢复，存在三类代价：

1. 重复调用 RoutingAgent / 重聚类 LLM；
2. 反复重写全量 `completed` 字典造成 O(N²) IO；
3. 现场已落盘的页面会让上游误判 `no_change` 或 `full_fallback`。

本模块的做法是**将计划与进度与现场页面分离**：首轮一次性冻结计划与页基线，每完成一片无模型失败的叶子追加一行进度；续跑时只把现场「恢复到与当前进度一致」的状态，然后把冻结计划直接交回上游 `IncrementalUpdater._run(..., plan=plan, skip_pages=done_pages)` 执行剩余叶子与 Step 6。

### 1.2 为什么需要树覆盖补齐

上游 `validate_module_file_coverage` 要求「依赖图里出现的每个文件都被某个叶子模块认领」，而 Step 2 的 `repair_tree` 只处理本轮 `diff.added` 的组件。历史上某轮未写入树的文件（例如新增文件正好落在 `full_fallback` 轮、或当时组件不属于叶子类型）永远不进树，之后每轮增量都会在校验处抛出 `Invalid module file coverage: missing=[...]` 且不会自愈。`tree_coverage.py` 按上游自己的路由规则把这些文件补挂到最合适的已有叶子上，不改任何已写页面。

## 2. 架构与依赖

```mermaid
flowchart TD
  subgraph NodeLayer["Node 侧调度层"]
    N1["lib/engine/client.js::runEngine"]
    N2["lib/engine/native-run.js"]
    N3["cordis.patch.yml / nativeEngine 配置"]
  end
  subgraph EntryLayer["Python 薄入口"]
    E1["lib/engine/python/entry.py::action_generate"]
    E2["bridge_progress / _DETAIL_PATTERNS"]
  end
  subgraph AdapterLayer["增量适配层（本模块）"]
    A1["fsoft_runtime.py::install_incremental_adapters"]
    A2["wrapped_run 计划冻结与现场续跑"]
    A3["_install_progress_tap 叶子进度采集"]
    A4["tree_coverage.py::adopt_unowned_files / file_owner"]
    A5["_try_load_plan / _replay_progress"]
  end
  subgraph Upstream["上游 FSoft codewiki"]
    U1["IncrementalUpdater._plan / _run / _execute_plan"]
    U2["LeafAgentRunner.run"]
    U3["route_by_rules / compute_valid_leaf_types / filter_leaf_nodes"]
    U4["validate_module_file_coverage"]
  end
  subgraph Disk["docsDir 现场文件"]
    D1["dsh_leaf_plan.json"]
    D2["dsh_leaf_progress.jsonl"]
    D3["docsDir.dsh-leaf-base 基线页快照"]
    D4["已写 .md 页面与 module_tree.json"]
  end

  N3 --> N2 --> N1 --> E1
  E1 -->|is_update 且调用 install_incremental_adapters| A1
  A1 -->|猴补丁 __init__ 与 run| U1
  A1 -->|猴补丁 run| U2
  A1 --> A3
  A2 -->|计划失效时调用| A4
  A4 --> U3
  A4 -->|T.add_component 登记组件| D4
  A2 -->|首轮原子写| D1
  A3 -->|按叶子追加 JSONL| D2
  A2 -->|首轮快照基线页| D3
  A2 -->|续跑读取计划与进度| A5
  A5 --> D1
  A5 --> D2
  A2 -->|恢复未完成基线页 / 清理半成品页| D3
  A2 -->|回放 delta 到 record| U1
  U1 -->|Step 6 覆盖校验| U4
  E2 -->|解析 DSH leaf progress 与 Updating leaf 日志| U2
```

### 2.1 与系统其它模块的边界

| 相邻模块 | 交互方式 | 说明 |
| --- | --- | --- |
| [入口与通道守卫](fsoft-engine-python-runtime-entry-and-channel-guard.md) | `entry.py::action_generate` 在 `is_update=True` 时调用 `install_incremental_adapters(resume=payload.get("resume") is True)` | 仅在增量轮挂载适配，全新生成轮绝不读取或跳过旧断点；`channel_breaker` 的熔断异常会穿透补丁层 |
| [源码分析](fsoft-engine-python-runtime-source-analysis.md) | `source_surface.py` 的排除规则经 `config["agent_instructions"]["exclude_patterns"]` 影响图 diff | 图 diff 的输入决定 `_graph_fingerprint` 是否变化 |
| [引擎入口、结果契约与输出](engine-entrypoint-result-contract-and-output.md) | `client.js::runEngine` 负责超时、静默、取消与进程树终止 | 中断后由 Node 侧以 `resume=True` 重新发起 `update` 请求，触发本模块续跑 |
| [原生运行时生命周期与快照状态](native-runtime-lifecycle-and-snapshot-state.md) | Node 侧负责 `docsDir` 的水合与落地 | 本模块只在 `docsDir` 内维护自己的断点文件与基线快照，不触碰 Node 侧基线提交 |
| [文章与 Wiki 文档管线](article-and-wiki-document-pipeline.md) | 写出的 `.md` 页面最终进入文章契约与质量门禁 | 半成品页清理保证未完成叶子的 `page_exists` 状态与首轮一致 |
| [构建、打包与配置](build-packaging-and-configuration.md) | `setup-env.sh`、`cordis.patch.yml`、`package.json` | 提供闭合的 Python venv 与 `nativeEnginePython` / `nativeEngineTimeoutMs` 等配置 |

## 3. 关键数据结构与持久化布局

`fsoft_runtime.py` 定义了以下常量与路径函数：

- `ADAPTER_VERSION = 5`：断点格式版本，与 `graph_hash` 共同参与有效性校验。
- `PLAN_FILENAME = "dsh_leaf_plan.json"`、`plan_path(docs_dir)`：冻结计划路径。
- `PROGRESS_FILENAME = "dsh_leaf_progress.jsonl"`、`progress_path(docs_dir)`：按叶子追加的进度路径。
- `base_snapshot_dir(docs_dir)`：`Path(docs_dir).parent / (Path(docs_dir).name + ".dsh-leaf-base")`，即与 `docsDir` 同级的基线页快照目录，避免把快照混进产物目录。
- `_RECORD_LISTS`：需要从 `record` 增量采集并回放的账本字段，包含 `calls`、`verdicts`、`pages_written`、`pages_removed`、`write_set_violations`、`detector_notes`、`errors`；另有 `write_sets` 字典单独处理。

```mermaid
flowchart LR
  P["dsh_leaf_plan.json"] --> P1["version: 5"]
  P --> P2["graph_hash: SHA-256 of new_graph"]
  P --> P3["base_pages: 相对路径列表"]
  P --> P4["plan: new_tree, reports, order, 图 diff, 重聚类删除清单"]
  G["dsh_leaf_progress.jsonl"] --> G1["每行一个已完成叶子"]
  G1 --> G2["page: 叶子页名（去重键）"]
  G1 --> G3["delta: 七个 RECORD_LISTS 字段 + write_sets"]
  G1 --> G4["written_rel_paths: 本叶子新建的 .md 相对路径"]
  S["docsDir.dsh-leaf-base/"] --> S1["首轮开始前基线 .md 页按相对路径复制"]
```

写入策略：

- `_atomic_write_json(path, payload)`：写 `<文件名>.<pid>.<time_ns>.tmp`，`flush` + `os.fsync` 后 `os.replace`，保证冻结计划要么完整存在要么不存在。
- `_append_jsonl(path, row)`：以追加模式写一行紧凑 JSON 并 `os.fsync`，避免重写全量 `completed` 字典。
- `_try_load_plan` 与 `_replay_progress` 对最后一行崩溃截断采用容错策略：忽略 `ValueError` 的残行，按 `page` 去重，不因单行损坏否定整个断点；但计划文件本身 JSON 损坏或读取失败时降级为正常首轮。

## 4. 计划冻结与现场续跑流程

`install_incremental_adapters(resume=False)` 是唯一安装入口，具备幂等性（通过 `IncrementalUpdater._dsh_plan_resume_installed` 与 `LeafAgentRunner._dsh_progress_tap_installed` 标记），并做三件事：

1. 在 `IncrementalUpdater.__init__` 上记录 `self._dsh_resume = bool(resume)`，同时设置类属性 `_dsh_allow_resume_default`；
2. 用 `wrapped_run` 替换 `IncrementalUpdater.run`（签名保持 `(old_graph_path, new_graph, leaf_nodes, revision)`）；
3. 调用 `_install_progress_tap()` 安装叶子进度采集。

```mermaid
flowchart TD
  Start["wrapped_run 被上游调用"] --> Hash["_graph_fingerprint(new_graph) 计算图指纹"]
  Hash --> Allow{"resume 或 self._dsh_resume?"}
  Allow -->|是| Load["_try_load_plan(docs_dir, graph_hash)"]
  Load --> Valid{"版本=5 且 graph_hash 一致 且 plan/base_pages 类型正确?"}
  Valid -->|否| Clear1["clear_checkpoint(docs_dir)"]
  Valid -->|是| Skip["得到 plan, done_pages, base_pages"]
  Skip --> R1["_restore_unfinished_base_pages 还原未完成基线页"]
  R1 --> R2["_clean_half_written_pages 删除半成品新页"]
  R2 --> R3["_replay_progress 回放 delta 到 updater.record"]
  R3 --> Hit["记录跳过叶子数并沿用冻结 plan"]
  Clear1 --> Plan
  Allow -->|否| Plan["plan is None"]
  Hit --> Orig
  Plan --> Clear2["clear_checkpoint(docs_dir)"]
  Clear2 --> P1["await self._plan(...) 执行 Step 0-4"]
  P1 --> Early{"planned 含 early_outcome?"}
  Early -->|是| RetEarly["直接返回 early_outcome"]
  Early -->|否| Adopt["adopt_unowned_files(tree, new_graph, self.opts)"]
  Adopt --> Note["有补挂则写入 rec.detector_notes"]
  Note --> Snap["_snapshot_base_pages(docs_dir) 快照当前基线页"]
  Snap --> Write["_atomic_write_json(plan_path, version/graph_hash/base_pages/plan)"]
  Write --> Orig["orig_run(self, old_graph_path, new_graph, leaf_nodes, revision, plan=plan, skip_pages=skip_pages)"]
  Orig --> Clear3["clear_checkpoint(docs_dir)"]
  Clear3 --> Ret["返回 record"]
```

### 4.1 图指纹与有效性判定

`_graph_fingerprint(new_graph)` 按 `cid` 排序，对每个 `Node` 计算 `cid + \0 + source_code + \0 + sorted(depends_on) + \n` 的 SHA-256。只要源码与依赖未再变动，哈希就不变；若源码又发生变化，则视为计划失效，清掉断点走正常首轮。

`_try_load_plan` 的失效条件包括：`version != ADAPTER_VERSION`、`graph_hash` 不匹配、`plan` 不是字典、`base_pages` 不是列表、计划文件不可读或 JSON 损坏。`clear_checkpoint` 除删除当前 `dsh_leaf_plan.json` 与 `dsh_leaf_progress.jsonl` 外，还会删除旧版（version ≤ 4）的 `dsh_leaf_checkpoint.json` 并递归删除 `base_snapshot_dir`，避免遗留文件占空间或被误读。

### 4.2 首轮计划冻结

在 `plan is None` 分支中，`wrapped_run` 先调用上游 `self._plan(old_graph_path, new_graph, leaf_nodes)` 得到模块树 `new_tree`、叶子报告 `reports`、执行顺序 `order`、图 diff 与重聚类删除清单；若返回 `early_outcome`（例如 `no_change`）则直接返回。随后：

1. 调用 `adopt_unowned_files(tree, new_graph, self.opts)` 补齐未归属文件；有补挂时在 `rec.detector_notes` 追加 `补齐 N 个未归属文件到已有叶子：...`；
2. `_snapshot_base_pages(docs_dir)` 把当前所有 `.md` 相对路径复制到 `base_snapshot_dir` 并返回 `base_pages`；
3. `_atomic_write_json` 一次性写入冻结计划；
4. 调用原始 `orig_run(..., plan=plan, skip_pages=set())` 执行 Step 5 / Step 6。

### 4.3 续跑的现场恢复三步

续跑的核心是让磁盘现场与「首轮推进到当前进度」等价，同时不还原已完成叶子的产出：

1. **`_restore_unfinished_base_pages(docs_dir, base_pages, done_pages)`**：通过 `_done_written_stems(progress_path)` 从进度行 `delta.pages_written` 收集已完成叶子的页 stem，按 `_stem_for_rel(rel) = Path(rel).stem` 跳过这些页，其余基线页从快照复制回 `docsDir`。这保证未完成 `edit` 叶子看到的仍是中断前原文，而已完成叶子的新页保持原样。
2. **`_clean_half_written_pages(docs_dir, base_pages, done_pages, gp)`**：构造保留集合 `keep = base_pages ∪ {已完成叶子行的 written_rel_paths}`（路径统一把 `\` 转为 `/`），递归枚举 `_list_md_files(docs_dir)`，删除不在 `keep` 中的 `.md`。这保证未完成 `create` 叶子看到的仍是 `page_exists=False`，与首轮一致。
3. **`_replay_progress(rec, progress_path)`**：按已完成叶子逐行调用 `_merge_delta`，把七个账本列表与 `write_sets` 变化合并进 `updater.record`，再以 `skip_pages=done_pages` 调用 `orig_run`。跳过由上游 `IncrementalUpdater._execute_plan(skip_pages=...)` 负责，本模块只记账落盘，不决定跳过。

由于计划是冻结的、进度被回放、现场页被精确对齐，续跑不会重跑图 diff、不再调用 RoutingAgent / 重聚类 LLM，也不会因现场页已写好而误报 `no_change` 或 `full_fallback`。正常结束后 `clear_checkpoint` 清理全部断点文件。

## 5. 叶子粒度进度采集

`_install_progress_tap()` 包装 `LeafAgentRunner.run`，签名保持 `(self, report, write_roles, component_ids)`：

```mermaid
sequenceDiagram
  participant Up as IncrementalUpdater._execute_plan
  participant Tap as tapped_run（进度采集）
  participant Leaf as orig_leaf_run
  participant Disk as dsh_leaf_progress.jsonl
  Up->>Tap: run(report, write_roles, component_ids)
  Tap->>Disk: 检查 plan_path 是否存在 不存在则不记账
  Tap->>Tap: 记录 before_lists / prev_ws / before_md
  Tap->>Leaf: await orig_leaf_run(...)
  Leaf-->>Tap: 单叶写作完成并更新 self.record
  Tap->>Tap: 计算 delta = 七个列表的切片 + write_sets 差异
  alt delta.calls 中存在 error
    Tap->>Disk: 不写进度行 告警并跳过该叶记账
  else 无模型失败调用
    Tap->>Tap: written_rel = sorted(after_md - before_md)
    Tap->>Disk: _append_jsonl(page, delta, written_rel_paths)
    Disk-->>Tap: fsync 落盘
  end
  Tap-->>Up: 返回
```

关键细节：

- 仅当 `plan_path(docs_dir).is_file()` 时才记账，避免非适配层场景往无关目录写文件。
- `has_error` 判据遍历 `delta["calls"]`，兼容字典的 `c.get("error")` 与对象的 `getattr(c, "error", None)`；包含模型失败的叶子不记入断点进度，下次续跑会重新执行该叶子。
- `edit` 模式就地修改的基线页已在 `before_md` 和 `base_pages` 中，因此 `written_rel_paths` 只记录新建文件，不重复记录。
- `entry.py` 的 `_DETAIL_PATTERNS` 专门识别本链路产生的日志：`DSH leaf progress: (\d+)/(\d+) \((?:merged|running)\)`、`DSH leaf finished pages=(\d+) leaves=(\d+)/(\d+)`、`Updating leaf ... (mode=`。这些日志与进度帧经 [入口与通道守卫](fsoft-engine-python-runtime-entry-and-channel-guard.md) 中的 `bridge_progress` 和 `stage_map.py::articles_percent` 转换为面板上的「已完成 N/M 个模块」；参见 [阶段映射](fsoft-engine-python-runtime-entry-and-channel-guard.md)。

## 6. 树覆盖补齐（`tree_coverage.py`）

`file_owner(tree, components, relative_path)` 通过上游 `module_file_owners(tree, components)` 取得归属列表，返回第一个叶子的斜杠分隔路径，无人认领时返回 `None`。

`adopt_unowned_files(tree, components, opts=None)` 的执行流程：

```mermaid
flowchart TD
  S["adopt_unowned_files(tree, components, opts)"] --> Empty{"tree 与 components 非空?"}
  Empty -->|否| Noop["返回空列表 空树为整仓单页模式"]
  Empty -->|是| Calc["expected = component_files(all components)<br/>owned = set(module_file_owners)"]
  Calc --> Diff["missing = sorted(expected - owned)"]
  Diff --> NoneMissing{"missing 为空?"}
  NoneMissing -->|是| Ret0["返回空列表"]
  NoneMissing -->|否| Prep["options = opts or UpdateOptions<br/>valid_types = compute_valid_leaf_types<br/>owner_map = T.owner_map<br/>leaves = _leaf_files(tree, components)"]
  Prep --> NoLeaves{"leaves 为空?"}
  NoLeaves -->|是| Ret0b["返回空列表"]
  NoLeaves -->|否| Loop["对 missing 中每个 rel"]
  Loop --> Ids["ids = components 中 relative_path == rel 的组件"]
  Ids --> Leafable["leafable = filter_leaf_nodes(ids, components, valid_types)"]
  Leafable --> Rules["对 leafable or ids 逐个调用 route_by_rules(cid, components[cid], owner_map, components, options)"]
  Rules --> Hit{"有 decision.leaf_path?"}
  Hit -->|是| Target["target = decision.leaf_path"]
  Hit -->|否| Near["target = _nearest_leaf(rel, leaves)"]
  Target --> Add["对 ids 中每个 cid 调用 T.add_component(tree, target, cid)<br/>并更新 owner_map[cid] = target"]
  Near --> Add
  Add --> Log["logger.info 记录补挂"]
  Log --> More{"还有 missing?"}
  More -->|是| Loop
  More -->|否| Ret["返回 adopted 文件列表"]
```

排序与兜底规则：

- `_leaf_files(tree, components)` 遍历 `T.iter_nodes(tree)`，跳过非叶子（`info.get("children")` 非空），用 `component_files` 计算每个叶子认领的文件集合。
- `_nearest_leaf(file_rel, leaves)` 的排序键为 `(-proximity, len(files), "/".join(path))`，即优先与叶子已有文件共享最长目录前缀（`_shared_prefix` 比较目录段），其次选择文件数较少的叶子，最后按路径字典序取最小；`min` 选出最佳叶子。
- 补挂先按上游 `route_by_rules` 的同文件 → 同目录 → 邻居多数 → 目录最近邻规则尝试，只有全部失败才回退 `_nearest_leaf`；选定 `target` 后把该文件下所有组件 `T.add_component` 到该叶子。
- 补挂不改变任何已写页面，只登记缺文件组件；覆盖校验本身仍由上游 `validate_module_file_coverage` 执行。`fsoft_runtime.py` 从 `tree_coverage` 导入 `adopt_unowned_files` 并在首轮冻结计划之前调用。

## 7. 运行条件与故障语义

| 场景 | 行为 |
| --- | --- |
| 全新生成（`is_update=False`） | `entry.py` 不调用 `install_incremental_adapters`，完全不读断点 |
| 增量首轮（`resume=False` 或断点不存在） | 冻结计划 + 基线快照 + 树覆盖补齐，正常执行 Step 5/6 |
| 断点版本不符 / `graph_hash` 变化 / 计划损坏 | `clear_checkpoint` 后按正常首轮重算，绝不把旧计划套到新源码上 |
| 进度文件末行崩溃截断 | 忽略非法 JSON 残行；已完整落盘的叶子仍可被跳过并回放 |
| 叶子执行含模型失败调用 | 不追加该叶进度行，续跑时该叶子重新执行 |
| 续跑结束或首轮成功结束 | `clear_checkpoint` 清理 `dsh_leaf_plan.json`、`dsh_leaf_progress.jsonl`、旧版断点与基线快照 |
| 上游抛 `ChannelBreakerTripped` 等 `BaseException` | `wrapped_run` 的 `except BaseException: raise` 直接透传给 `entry.py` 的熔断收口，断点文件保留供后续续跑 |
| 空树（整仓单页模式） | `adopt_unowned_files` 直接返回 `[]`，不做补挂 |

运行环境依赖 `tools/fsoft-engine/setup-env.sh` 构建的独立 venv 及 `cordis.patch.yml` 中的 `nativeEngine` / `nativeEnginePython` / `nativeEngineEntry` / `nativeEngineTimeoutMs` 配置；依赖不闭合时由 `entry.py::action_doctor` 以 `engine-deps` 明确失败，详见 [构建、打包与配置](build-packaging-and-configuration.md) 与 [入口与通道守卫](fsoft-engine-python-runtime-entry-and-channel-guard.md)。

## 8. 关键接口速查

| 文件 | 符号 | 作用 |
| --- | --- | --- |
| `fsoft_runtime.py` | `install_incremental_adapters(resume=False)` | 安装幂等猴补丁：`IncrementalUpdater.__init__`、`IncrementalUpdater.run`、`LeafAgentRunner.run` |
| `fsoft_runtime.py` | `plan_path` / `progress_path` / `base_snapshot_dir` | 断点计划、进度与基线快照路径 |
| `fsoft_runtime.py` | `clear_checkpoint(docs_dir)` | 清理当前与旧版断点文件及基线快照 |
| `fsoft_runtime.py` | `_graph_fingerprint(new_graph)` | 计算新图内容哈希作为续跑有效性判据 |
| `fsoft_runtime.py` | `_try_load_plan` / `_replay_progress` | 加载并校验冻结计划、回放已完成叶子的账本 delta（对应清单核心组件 `_load_completed`） |
| `fsoft_runtime.py` | `_snapshot_base_pages` / `_restore_unfinished_base_pages` / `_clean_half_written_pages` | 基线页快照与现场精确恢复 |
| `fsoft_runtime.py` | `_install_progress_tap` | 叶子粒度进度追加、失败叶子不记账 |
| `tree_coverage.py` | `file_owner(tree, components, relative_path)` | 查询单个文件的叶子归属 |
| `tree_coverage.py` | `adopt_unowned_files(tree, components, opts=None)` | 按上游规则补挂未归属文件并返回补挂清单 |
