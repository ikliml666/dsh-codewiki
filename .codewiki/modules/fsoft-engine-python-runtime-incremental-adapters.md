---
title: FSoft 引擎 Python 运行时：增量计划冻结、现场续跑与文件归属补齐
type: module
source_files:
  - lib/engine/python/fsoft_runtime.py
  - lib/engine/python/tree_coverage.py
tags: []
generated_by: fsoft-native
fsoft_page: Wiki_generation_and_quality_engine/Fsoft_Engine_Python_runtime/Fsoft_Engine_Python_runtime_incremental_adapters.md
---
# FSoft 引擎 Python 运行时：增量计划冻结、现场续跑与文件归属补齐

本模块是 FSoft 原生引擎增量轮（`action=update`）的**进程内适配层**，由 `lib\engine\python\fsoft_runtime.py` 与 `lib\engine\python\tree_coverage.py` 组成。它不实现依赖图 diff、模块聚类或文章写作，而是在不改动 vendor 源码的前提下，对上游 `IncrementalUpdater.run` 与 `LeafAgentRunner.run` 做 monkeypatch，解决两个长期困扰增量编译的问题：

1. **中断后重跑代价过高**：上游每轮增量都要重跑 Step 0–4（图 diff、RoutingAgent、重聚类 LLM），且因 `docsDir` 已被上一轮半成品污染而误报 `no_change` / `full_fallback`。本层把首轮计划一次性冻结到 `dsh_leaf_plan.json`，叶子粒度追加 `dsh_leaf_progress.jsonl`，在 `resume=True` 时校验图哈希、精确恢复现场、回放账本 delta 后直接续跑剩余叶子与 Step 6 收尾。
2. **历史未归属文件导致每轮校验失败**：上游 `validate_module_file_coverage` 要求依赖图里的每个文件都被某个叶子认领，而 Step 2 的 `repair_tree` 只处理本轮 `diff.added` 组件。`tree_coverage.py` 按上游自身规则把遗漏文件补挂到最合适的已有叶子上，使增量具备自愈能力。

父模块概览见 [Fsoft_Engine_Python_runtime](fsoft-engine-python-runtime.md)；入口协议、进度映射与熔断见 [Fsoft_Engine_Python_runtime_protocol_and_progress](fsoft-engine-python-runtime-protocol-and-progress.md)；源码分析面见 [Fsoft_Engine_Python_runtime_source_surface_and_search](fsoft-engine-python-runtime-source-surface-and-search.md)。

## 1. 核心组件与职责

| 文件 | 核心符号 | 职责 |
| --- | --- | --- |
| `lib\engine\python\fsoft_runtime.py` | `install_incremental_adapters`、`ADAPTER_VERSION`、`PLAN_FILENAME`、`PROGRESS_FILENAME` | 安装 `IncrementalUpdater.run` 与 `LeafAgentRunner.run` 包装；计划冻结、断点续跑、进度追加与账本回放 |
| `lib\engine\python\fsoft_runtime.py` | `plan_path`、`progress_path`、`base_snapshot_dir`、`clear_checkpoint`、`_atomic_write_json`、`_append_jsonl` | 断点与基线快照路径约定、原子写、追加写、旧版断点清理 |
| `lib\engine\python\fsoft_runtime.py` | `_graph_fingerprint`、`_try_load_plan`、`_snapshot_base_pages`、`_restore_resume_scene`、`_reset_to_base_snapshot`、`_restore_prev_graph_from_snapshot`、`_done_rel_sets`、`_replay_progress` | 图哈希校验、基线快照与现场恢复、进度解析与 delta 回放 |
| `lib\engine\python\fsoft_runtime.py` | `_list_md_files`、`_md_hashes`、`_merge_delta`、`_install_progress_tap`、`_RECORD_LISTS` | 页面枚举与 SHA1 指纹、账本合并、叶子进度采集 |
| `lib\engine\python\tree_coverage.py` | `file_owner`、`adopt_unowned_files`、`_leaf_files`、`_nearest_leaf`、`_shared_prefix`、`_dirname` | 查询文件归属；按「同文件 → 同目录 → 邻居多数 → 目录最近邻」把未归属文件补挂到已有叶子 |

关键常量：

- `ADAPTER_VERSION = 5`：冻结计划的版本号；Node 侧 `lib/engine/native-state.js::hasFrozenLeafPlan` 硬编码要求 `version === 5`，并同时检查同级快照目录 `<docsDir>.dsh-leaf-base` 是否存在。
- `PLAN_FILENAME = "dsh_leaf_plan.json"`、`PROGRESS_FILENAME = "dsh_leaf_progress.jsonl"`：均位于本轮 `docsDir` 内，不进入跨轮受管状态。
- `_RECORD_LISTS = ("calls", "verdicts", "pages_written", "pages_removed", "write_set_violations", "detector_notes", "errors")`：需要按叶子粒度采集并回放的 `UpdateRecord` 列表字段；另加字典 `write_sets`。
- `logger = logging.getLogger("codewiki.src.be")`：与 `entry.py::attach_detail_tap` 挂载只读 `_DetailHandler` 的 logger 同名，因此续跑与补挂的 INFO 日志会进入进度详情/日志链路。

## 2. 架构与组件关系

```mermaid
flowchart TB
  subgraph NodeSide["Node 侧编排与状态"]
    NR["native-run.js runNativeJob<br/>effectiveResume = hasFrozenLeafPlan"]
    NS["native-state.js<br/>isStateDocPath / hasFrozenLeafPlan"]
    CL["client.js runEngine<br/>一行 JSON 请求"]
    EN["entry.py action_generate<br/>is_update 时安装适配"]
  end

  subgraph PySide["Python 进程内 monkeypatch"]
    INST["install_incremental_adapters<br/>_ALLOW_RESUME 模块级开关"]
    WRAP["wrapped_run<br/>包装 IncrementalUpdater.run"]
    TAP["tapped_run<br/>包装 LeafAgentRunner.run"]
    COV["tree_coverage.py<br/>adopt_unowned_files"]
    ORIG["上游 IncrementalUpdater._plan / _run<br/>LeafAgentRunner.run"]
  end

  subgraph Disk["docsDir 与同级快照"]
    PLAN["dsh_leaf_plan.json<br/>version / graph_hash / base_pages / plan"]
    PROG["dsh_leaf_progress.jsonl<br/>key / delta / changed_rel / removed_rel"]
    SNAP["docsDir.dsh-leaf-base<br/>基线 .md 与状态文件"]
    PREV["temp/dependency_graphs/*.prev.json"]
  end

  NR -->|"resume 字段、updateOptions.extra.resume"| CL
  NR --> NS
  NS -->|"排除断点文件不入库"| NS
  CL -->|"stdin action=update"| EN
  EN -->|"install_incremental_adapters(resume)"| INST
  INST --> WRAP
  INST --> TAP
  WRAP -->|"首轮 _plan 后补挂"| COV
  WRAP -->|"plan=plan, skip_pages"| ORIG
  TAP -->|"单叶执行前后取 delta"| ORIG
  WRAP -->|"原子写一次"| PLAN
  WRAP -->|"续跑前校验"| PLAN
  WRAP -->|"校验 / 恢复"| SNAP
  WRAP -->|"用基线图覆盖"| PREV
  TAP -->|"每叶追加一行 fsync"| PROG
  WRAP -->|"回放账本 delta"| PROG
  WRAP -->|"结束后 clear_checkpoint"| PLAN
  WRAP -->|"结束后 clear_checkpoint"| PROG
```

### 与上下游模块的契约

| 对端 | 交互点 | 参见 |
| --- | --- | --- |
| `lib/engine/native-run.js` | `resume` 参数与 `updateOptions.extra.resume` 一起下发；当 `nativeState.hasFrozenLeafPlan(docsDir)` 为真时设置 `effectiveResume = true` 并跳过标准基线水合与陈页/缺页预检 | [原生引擎编排与严格终态裁决](engine-execution-client-and-process-lifecycle-native-orchestration.md) |
| `lib/engine/native-state.js` | `isStateDocPath` 显式排除 `dsh_leaf_plan.json` / `dsh_leaf_progress.jsonl` 及其 `.tmp` 文件，避免断点进入跨轮受管状态；`hasFrozenLeafPlan` 校验 `version === 5` 与快照目录 | [引擎清单、原生状态与工作区快照](engine-manifest-native-state-and-workspace-snapshots.md) |
| `lib/engine/python/entry.py` | `action_generate` 在 `is_update` 为真时调用 `install_incremental_adapters(resume=payload.get("resume") is True)`；`_DetailHandler` 识别 `DSH leaf progress` / `DSH leaf finished` / `Updating leaf` 日志以驱动面板进度 | [入口协议、进度映射与模型通道熔断](fsoft-engine-python-runtime-protocol-and-progress.md) |
| `lib/engine/client.js` | 以 `{requestId, action, ...payload}` 平铺写 stdin；超时/静默按 `writtenCount` 判 `partial`，这是断点文件得以留存供下一轮续跑的前提 | [进程启动与协议客户端](engine-execution-client-and-process-lifecycle-protocol-client.md) |
| `lib/engine/contract.js` | `updateOutcome`（`incremental` / `no_change` / `full_fallback` / `detector_failure`）决定基线是否推进，续跑避免误报 `no_change` 与 `full_fallback` | [引擎结果契约校验](engine-result-contract-validation.md) |
| `tools/fsoft-engine/setup-env.sh` | 在插件仓库外建独立 venv，以 `--no-deps` 安装冻结清单并 editable 安装 FSoft 源码，使 `codewiki.src.be.updater.*`、`module_scope`、`tree_repair` 等上游模块可被本层导入；`pip check` 与 import 冒烟保证依赖闭合 | [构建、补丁、清单与环境配置](build-patch-manifest-and-environment-configuration.md) |

## 3. 安装与开关语义

`install_incremental_adapters(resume: bool = False)` 的开关存放在模块级 `_ALLOW_RESUME`，**重复调用会更新它**，不受首次 monkeypatch 闭包影响。两道幂等守卫防止同一进程内重复包装：

- `IncrementalUpdater._dsh_plan_resume_installed`
- `LeafAgentRunner._dsh_progress_tap_installed`

调用时机在 `entry.py::action_generate` 构造 `CLIDocumentationGenerator` 之前且仅在 `is_update=True` 时执行：

```python
if is_update:
    from fsoft_runtime import install_incremental_adapters
    install_incremental_adapters(resume=payload.get("resume") is True)
```

由此形成两条清晰路径：

- **首轮 / 计划失效**：所有增量轮都会冻结首轮计划；`resume=False` 时绝不读取或跳过旧断点。
- **现场续跑**：仅当 Node 侧 `effectiveResume` 为真且 Python 侧 `_try_load_plan` 校验通过时，才跳过已完成叶子直接推进 Step 5 剩余部分与 Step 6 收尾。

## 4. 首次执行：计划冻结

```mermaid
flowchart TD
  A["wrapped_run 进入"] --> B["graph_hash = _graph_fingerprint(new_graph)"]
  B --> C{"_ALLOW_RESUME 且<br/>_try_load_plan 成功?"}
  C -->|"是"| R["现场续跑分支 见第 6 节"]
  C -->|"否"| D["clear_checkpoint<br/>清理旧计划与进度"]
  D --> E["base_pages = _snapshot_base_pages<br/>复制当前 .md 与状态文件到快照目录"]
  E --> F["planned = await self._plan<br/>Step 0-4"]
  F --> G{"含 early_outcome?"}
  G -->|"是"| H["clear_checkpoint 并返回 early_outcome"]
  G -->|"否"| I["plan = planned.plan"]
  I --> J["adopt_unowned_files(new_tree, new_graph, opts)<br/>补挂历史未归属文件"]
  J --> K["有补挂则写 rec.detector_notes"]
  K --> L["_atomic_write_json<br/>dsh_leaf_plan.json"]
  L --> M["orig_run(..., plan=plan, skip_pages=set())"]
  M --> N["clear_checkpoint(docs_dir)"]
  N --> O["返回 record"]
```

关键不变量：

1. **基线快照必须在 `_plan` 之前拍**：`self._plan` 内部 Step 4 就会覆写 `module_tree.json`、引用索引与依赖图；若先跑 `_plan` 再拍照，快照里就不再是本轮基线。
2. **`_snapshot_base_pages` 的复制范围**：`docsDir` 下全部 `*.md` 的相对 POSIX 路径列表（即返回值 `base_pages`），外加 `module_tree.json`、`metadata.json`、`temp/reference_index.json`、`temp/artifact_index.json` 与 `temp/dependency_graphs/*.json`；目标为 `<docsDir>.dsh-leaf-base`（`Path(docs_dir).parent / (Path(docs_dir).name + ".dsh-leaf-base")`）。
3. **图哈希是续跑有效性的唯一依据**：`_graph_fingerprint(new_graph)` 对排序后的组件 id 逐个拼接 `cid\0source_code\0depends_on\n` 后取 SHA-256（`source_code` / `depends_on` 用 `getattr` 容错，编码用 `"utf-8", "replace"`）。源码未再变动则哈希不变；源码再次变化则 `_try_load_plan` 判不匹配、放弃续跑。
4. **原子写**：`_atomic_write_json` 写 `<文件名>.<pid>.<time_ns>.tmp`，`ensure_ascii=False, sort_keys=True, default=str`，`flush()` + `os.fsync()` 后 `os.replace()`，避免崩溃留下半截计划。
5. **提前退出与结束都清理断点**：`early_outcome` 分支与 `orig_run` 正常返回后都调用 `clear_checkpoint(docs_dir)`，使断点文件只在「本轮执行中」存在，不污染下一轮受管状态。

`clear_checkpoint` 同时删除 `dsh_leaf_plan.json`、`dsh_leaf_progress.jsonl`、旧版（version ≤ 4）遗留的 `dsh_leaf_checkpoint.json`，以及残留的 `<docsDir>.dsh-leaf-base` 快照目录，避免占用空间与误读。

## 5. 叶子进度采集（进度追加）

`_install_progress_tap()` 包装 `LeafAgentRunner.run`：

```mermaid
sequenceDiagram
  participant UP as IncrementalUpdater._execute_plan
  participant LF as LeafAgentRunner.run 原始实现
  participant TP as tapped_run 包装
  participant PG as dsh_leaf_progress.jsonl
  participant FS as docsDir 文件系统

  UP->>TP: tapped_run(report, write_roles, component_ids)
  TP->>TP: plan_path 存在? 否则直接透传 orig_leaf_run
  TP->>TP: 记录 _RECORD_LISTS 长度、deepcopy(write_sets)、_md_hashes(root)
  TP->>LF: await orig_leaf_run(...)
  LF-->>TP: 单叶执行完成
  TP->>TP: 按切片位置取 delta 各列表
  TP->>TP: 检查 delta.calls 中是否有 error
  alt 存在模型失败调用
    TP->>TP: 记 warning 且不写进度行
  else 无模型失败
    TP->>TP: delta.write_sets 仅保留变化项
    TP->>FS: _md_hashes(root) 得 after_md
    TP->>TP: changed_rel / removed_rel 精确相对路径
    TP->>PG: _append_jsonl(key, delta, changed_rel, removed_rel) 并 fsync
  end
  TP-->>UP: 返回
```

要点：

- **跳过判断由上游负责**：`skip_pages` 由上游 `IncrementalUpdater._execute_plan` 按 `"/".join(leaf_path)` 匹配，因此 `leaf_key` 取 `"/".join(getattr(report, "leaf_path", ()) or ()) or str(report.page)`，与上游口径一致。
- **失败叶子不记进度**：只要 `delta["calls"]` 中任一调用带非空 `error`（兼容 dict 与对象两种形态），就不追加进度行，保证续跑不会跳过失败叶子。
- **O(N) IO 而非 O(N²)**：旧版每次重写全量 `completed` 字典；本层每完成一片叶子仅 `fsync` 追加一行 JSON，行内含该叶子的账本 delta 与实际写删文件相对路径。
- **写删路径的精确性**：`_md_hashes(root)` 对 `docsDir` 内所有 `*.md` 计算 `sha1(bytes)` 的 `{相对 POSIX 路径: 哈希}`；`changed_rel` 为哈希变化的路径、`removed_rel` 为消失的路径。基于精确相对路径而非文件名猜测，跨目录同名文件不会互相误伤。

## 6. 现场续跑（resume=True）

```mermaid
sequenceDiagram
  participant NR as native-run.js
  participant EN as entry.py
  participant WR as wrapped_run
  participant PL as dsh_leaf_plan.json
  participant SN as docsDir.dsh-leaf-base
  participant PG as dsh_leaf_progress.jsonl
  participant UP as IncrementalUpdater._run

  NR->>NR: effectiveResume = hasFrozenLeafPlan(docsDir)
  NR->>EN: action=update, resume=true, 保留 docsDir 现场不水合
  EN->>WR: install_incremental_adapters(resume=True) 后 adapter.generate
  WR->>WR: graph_hash = _graph_fingerprint(new_graph)
  WR->>PL: _try_load_plan 校验 version=5、graph_hash、plan/base_pages、快照目录
  WR->>PG: 读已完成 key 集合（忽略崩溃截断行）
  alt 计划有效
    WR->>SN: _restore_resume_scene 精确恢复未完成叶子的现场
    WR->>SN: _restore_prev_graph_from_snapshot 用基线图覆盖 *.prev.json
    WR->>PG: _replay_progress 按 key 去重回放 delta 到 updater.record
    WR->>UP: orig_run(plan=plan, skip_pages=done_keys)
    UP-->>WR: record（Step 5 剩余叶子 + Step 6 收尾）
    WR->>PL: clear_checkpoint
    WR->>PG: clear_checkpoint
  else 计划缺失或失效
    WR->>WR: _reset_to_base_snapshot 清空非断点文件并完整还原快照
    WR->>SN: _restore_prev_graph_from_snapshot
    WR->>PL: clear_checkpoint
    WR->>WR: 走正常首轮计划冻结流程
  end
```

### 6.1 计划有效性校验（`_try_load_plan`）

任一条件不满足即返回 `None` 并转首轮：

- `dsh_leaf_plan.json` 不存在或 JSON 解析失败（记 warning）；
- `raw["version"] != ADAPTER_VERSION`（5）或 `raw["graph_hash"] != graph_hash`；
- `raw["plan"]` 不是 `dict`、`raw["base_pages"]` 不是 `list`；
- `<docsDir>.dsh-leaf-base` 快照目录不存在。

读取 `dsh_leaf_progress.jsonl` 时逐行解析，忽略空行与 `ValueError`（**崩溃时最后一行可能截断**），按 `key` 汇总已完成集合；若文件本身不可读，记 warning 并放弃断点重跑。

### 6.2 现场精确恢复（`_restore_resume_scene`）

目标是把 `docsDir` 恢复到「只有已完成叶子已生效」的状态，同时保证未完成叶子的 `page_exists` 与首轮推进到当前进度时一致：

1. `_done_rel_sets(gp)` 从进度行按 `key` 去重，汇总 `done_changed` 与 `done_removed`（路径统一把 `\` 转成 `/`）。
2. 对 `base_pages` 中每个相对路径 `rel`：
   - `rel in done_removed`：保持删除（已完成叶子删掉的基线页**绝不从快照复活**）；
   - `rel not in done_changed` 且快照中存在该文件：从快照复制原文恢复（未完成叶子改过或删掉的基线页回到基线）；
   - 其余（已完成叶子新建/修改的基线页）：保留当前 `docsDir` 中的成果。
3. `keep = set(base_pages) | done_changed`，遍历当前 `docsDir` 所有 `*.md`，删除不在 `keep` 中的文件（清掉未完成叶子写了一半的新页）。

### 6.3 旧图与账本回放

- **`_restore_prev_graph_from_snapshot`**：续跑时外层 `snapshot_old_graph` 已把上轮半成品图复制成 `*.prev.json`；本函数取基线快照 `temp/dependency_graphs/` 下排序后的第一个 `.json`，覆盖 `old_graph_path`，保证续跑剩余叶子的图 diff 与 stale scan 对的是**真基线**而非半成品图。
- **`_replay_progress`**：按 `key` 去重，逐行 `_merge_delta(record, row.get("delta") or {})`，把 `_RECORD_LISTS` 通过 `copy.deepcopy` 追加进 `updater.record`，并合并 `write_sets`。这样终态账本、用量、blockers 与首轮一口气跑完一致。
- **`_reset_to_base_snapshot`**：计划失效放弃续跑时，删除 `docsDir` 下除 `dsh_leaf_plan.json`、`dsh_leaf_progress.jsonl`、`trace.jsonl` 外的所有文件，再从快照完整还原（含 `module_tree.json` 与旧依赖图），随后 `clear_checkpoint` 清掉断点；避免半成品现场污染新一轮 `_plan`。注意此处 Node 侧不做基线水合，恢复责任完全在 Python 侧。

## 7. 断点与快照文件清单

| 路径 | 形态 | 写入时机 | 用途 |
| --- | --- | --- | --- |
| `<docsDir>/dsh_leaf_plan.json` | JSON，原子写一次 | 首轮 `_plan` 与 `adopt_unowned_files` 之后 | 冻结 `version`、`graph_hash`、`base_pages`、`plan`（模块树 `new_tree`、叶子报告 `reports`、执行顺序 `order`、图 diff、重聚类删除清单） |
| `<docsDir>/dsh_leaf_progress.jsonl` | JSONL，每叶追加一行并 `fsync` | 每片无模型失败的叶子完成后 | 记录 `key`、`delta`（账本列表 + `write_sets`）、`changed_rel`、`removed_rel` |
| `<docsDir>.dsh-leaf-base/` | 目录快照 | `_snapshot_base_pages`，早于 `_plan` | 基线 `.md`、`module_tree.json`、`metadata.json`、`temp/reference_index.json`、`temp/artifact_index.json`、`temp/dependency_graphs/*.json` |
| `temp/dependency_graphs/*.prev.json` | 覆盖写 | 续跑且基线快照存在时 | 用基线图覆盖外层 `snapshot_old_graph` 留下的半成品副本 |
| `dsh_leaf_checkpoint.json`（旧版） | 兼容清理 | `clear_checkpoint` 删除 | version ≤ 4 的遗留断点，不再作为存储格式 |

`_list_md_files(docs_dir)` 返回 `docsDir` 下全部 `*.md` 的排序相对 POSIX 路径（目录不存在时返回 `[]`），可作为外部查询入口枚举页面；本模块内部的变化检测使用带 SHA1 指纹的 `_md_hashes`。

## 8. 未归属文件补齐（`tree_coverage.py`）

### 8.1 问题背景

上游 `validate_module_file_coverage` 要求「依赖图里出现的每个文件都被某个叶子模块认领」，而 Step 2 的 `repair_tree` 只处理**本轮 `diff.added`** 的组件。于是历史上某轮没写进树里的文件（例如新增文件正好落在 `full_fallback` 轮，或当时组件不属于叶子类型）永远不进树，之后每轮增量都会在校验处抛出 `Invalid module file coverage: missing=[...]`，且不会自愈。

### 8.2 归属查询与补挂规则

`file_owner(tree, components, relative_path)` 调用上游 `module_file_owners(tree, components)`，返回该文件的第一个叶子归属（斜杠分隔路径）；无人认领时返回 `None`。

`adopt_unowned_files(tree, components, opts=None)` 按上游自己的规则补挂，返回补挂的文件列表：

```mermaid
flowchart TD
  A["adopt_unowned_files(tree, components, opts)"] --> B{"tree 或 components 为空?"}
  B -->|"是"| Z["返回空列表 整仓单页模式不动"]
  B -->|"否"| C["expected = component_files(components)<br/>owned = module_file_owners(tree, components)<br/>missing = sorted(expected - owned)"]
  C --> D{"missing 为空?"}
  D -->|"是"| Z
  D -->|"否"| E["valid_types = compute_valid_leaf_types<br/>owner_map = T.owner_map(tree)<br/>leaves = _leaf_files(tree, components)"]
  E --> F{"leaves 为空?"}
  F -->|"是"| Z
  F -->|"否"| G["对每个 rel in missing:<br/>leafable = filter_leaf_nodes(ids, components, valid_types)"]
  G --> H["依次对 leafable or ids 调 route_by_rules<br/>同文件 → 同目录 → 邻居多数 → 目录最近邻"]
  H --> I{"得到 target leaf_path?"}
  I -->|"否"| J["_nearest_leaf(rel, leaves)<br/>按 -共享目录前缀深度、文件数、路径名取最小"]
  I -->|"是"| K["T.add_component(tree, target, cid)<br/>owner_map[cid] = target"]
  J --> K
  K --> L["logger.info 记录补挂明细"]
  L --> G
```

- `_leaf_files(tree, components)` 遍历 `T.iter_nodes(tree)` 跳过有 `children` 的节点，用 `component_files` 得到每个叶子的文件集合。
- `_shared_prefix(a, b)` 比较两个文件所在目录的公共前导段数；`_nearest_leaf` 的排序键为 `(-proximity, len(files), "/".join(path))`，即目录最近邻优先、然后文件数少者优先、最后按路径字典序稳定打破平局。
- 补挂只把缺失文件里的组件登记到已有叶子上（`T.add_component` + `owner_map` 更新），**不改变任何已写页面**；校验本身仍由上游执行。
- 调用位置在 `wrapped_run` 首轮 `_plan` 之后、`_atomic_write_json` 冻结计划之前：此时 `new_tree` 已包含本轮 `diff.added` 的修复结果，`adopt_unowned_files` 专门补齐历史遗留；若有补挂，向 `rec.detector_notes` 追加 `补齐 N 个未归属文件到已有叶子：...`（最多展示前 3 个）。
- 空树（`tree` 为空，即上游整仓单页模式）或没有叶子时直接返回 `[]`，不破坏单页模式语义。

## 9. 与进度、质量门和终态的关系

1. **进度可见性**：续跑时 `wrapped_run` 输出 `从冻结计划续跑：跳过 N 个已完成叶子，剩余叶子直接按原 order 执行` 到 `codewiki.src.be` logger；`entry.py::_DetailHandler` 的 `DSH leaf progress: <done>/<total> (merged|running)` 等模式把剩余叶子推进映射到面板的 `articles` 帧（见 [入口协议、进度映射与模型通道熔断](fsoft-engine-python-runtime-protocol-and-progress.md)）。
2. **避免误判 `no_change` / `full_fallback`**：因为恢复后的现场与首轮推进到当前进度一致，且 `*.prev.json` 被覆盖为真基线图，上游 Step 5 的图 diff 与 stale scan 能正确识别剩余叶子应改的页面；不会因现场页已写好而误报「无变化」或整份回退。
3. **账本与终态一致**：`_replay_progress` 回放已完成叶子的 `calls` / `verdicts` / `pages_written` / `pages_removed` / `write_sets` 等，使本轮 `updateOutcome`、用量、blockers 与质量门所见产物相互印证；只有 `incremental` 且 gate/apply 全部 `done` 时基线才推进（见 [原生引擎编排与严格终态裁决](engine-execution-client-and-process-lifecycle-native-orchestration.md)）。
4. **失败与中断保护**：模型失败调用不写入进度行，因此下一次 `resume=True` 不会跳过它；超时/静默/取消由 `client.js` 杀进程树后留下断点文件，下一轮 `native-run.js` 通过 `hasFrozenLeafPlan` 识别现场并续跑（见 [进程启动与协议客户端](engine-execution-client-and-process-lifecycle-protocol-client.md)）。

## 10. 运行约束与配置

- 依赖上游 FSoft 的 `codewiki.src.be.updater.orchestrator.IncrementalUpdater`、`codewiki.src.be.updater.leaf_agent.LeafAgentRunner`、`codewiki.src.be.updater.tree`、`codewiki.src.be.updater.tree_repair.route_by_rules`、`codewiki.src.be.module_scope`、`codewiki.src.be.dependency_analyzer.leaf_selection`；这些模块由 `tools/fsoft-engine/setup-env.sh` 以 editable 方式装入独立 venv，不修改 vendor 源码。
- `cordis.patch.yml` 的 `codewiki` 命名空间中相关项为 `nativeEnginePython`（venv 解释器绝对路径，留空依次取 `DSH_CODEWIKI_PYTHON` → `python`，不做启发式查找）、`nativeEngineEntry`（默认 `lib/engine/python/entry.py`）、`nativeEngineTimeoutMs`（默认 180 分钟）；`package.json` 的 `files` 随包发布 `lib` 与环境脚本 `tools/fsoft-engine/setup-env.sh`。环境不闭合时 `doctor` 以 `engine-deps` 明确失败，不会进入本层。
- 跨轮受管状态（`lib/engine/native-state.js`）不会收纳 `dsh_leaf_plan.json`、`dsh_leaf_progress.jsonl` 与 `<docsDir>.dsh-leaf-base`；断点生命周期严格局限在一次 `docsDir` 内，由 `clear_checkpoint` 收口。
- 所有断点写盘均调用 `flush()` + `os.fsync()`，进程被 `terminateProcessTree` 强杀时最多丢失最后一条未完成行，而 `_try_load_plan` / `_done_rel_sets` / `_replay_progress` 均容忍截断残行。
