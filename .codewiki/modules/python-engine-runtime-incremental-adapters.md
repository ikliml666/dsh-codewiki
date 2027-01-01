---
title: Python 引擎运行时：增量适配与文件归属补齐
type: module
source_files:
  - lib/engine/python/fsoft_runtime.py
  - lib/engine/python/tree_coverage.py
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Engine_Execution,_Native_Runtime,_and_Validation/Python_Engine_Runtime/Python_Engine_Runtime_incremental_adapters.md
---
# Python 引擎运行时：增量适配与文件归属补齐

本子模块属于 [Python 引擎运行时](python-engine-runtime.md)，由两个只在 `update` 动作下挂载的文件组成：

- `lib/engine/python/fsoft_runtime.py`：增量适配层，只包装上游 `LeafAgentRunner` 的类方法，不 `exec`、不改写上游 `_run` 源码。为所有增量轮补齐文件归属，并在 `resume=True` 时启用断点续跑与账本回放。
- `lib/engine/python/tree_coverage.py`：补齐 `module_tree` 未收录文件的叶子归属，按上游自身规则（同文件 → 同目录 → 邻居多数 → 目录最近邻）补挂，使上游 `validate_module_file_coverage` 能通过。

协议入口的挂载点与终态翻译见 [协议入口、进度映射与模型通道熔断](python-engine-runtime-protocol-entry-and-stage-map.md)；上游 Node 侧增量基线水合与写集封闭见 原生运行时作业编排。

## 1. 设计动机

上游 `IncrementalUpdater` 的工作方式带来两个缺口：

1. **历史漏挂文件不会自愈**：上游 Step 6.1 `generate_module_documentation` 末尾执行 `validate_module_file_coverage`，要求依赖图里出现的每个文件都被某个叶子认领；但 Step 2 的 `repair_tree` / `close_ownership` 只认领本轮 `diff.added` 涉及的变更组件。若某文件在新增时正好落在 `full_fallback` 轮、或当时组件不属于叶子类型，它就永远不进树，之后每轮增量都在校验处抛 `Invalid module file coverage: missing=[...]`。
2. **长跑增量需要断点续跑**：原生增量一轮可持续数十分钟，进程被超时/取消中断后若无断点，下一轮只能重跑全部叶子。

`fsoft_runtime.py` 的第一性原理：续跑时由 Node 侧 `native-run.js` 把基线元数据（`module_tree` / 依赖图 / 索引）还原回上一轮受管基线，只保留断点已完成叶子的页面文件，因此上游算出的 `diff`、`reports`、`order` 与中断前完全一致，不会误报 `no_change` 或触发 `full_fallback`。本层只包住 `LeafAgentRunner.run`：命中断点的叶子直接跳过；否则正常执行，仅对**无异常**的叶子原子落盘断点与账本增量。上游会把模型失败吞进 `CallCost.error`，因此必须检查 `delta["calls"]` 里是否有 `error`，失败叶子不记为完成，否则续跑会永久跳过。

## 2. `tree_coverage.py`：文件归属补齐

### 2.1 核心函数

| 组件 | 职责 |
| --- | --- |
| `file_owner(tree, components, relative_path)` | 返回该文件被哪个叶子认领（`/` 分隔路径）；内部调用上游 `module_file_owners(tree, components)`，无人认领时返回 `None`。 |
| `_leaf_files(tree, components)` | 遍历 `T.iter_nodes(tree)`，跳过有 `children` 的非叶子节点，用 `component_files(...)` 建立「叶子路径 → 认领文件集合」映射。 |
| `_shared_prefix(a, b)` | 计算两个相对路径目录部分的公共前缀深度，作为邻近度度量。 |
| `_nearest_leaf(file_rel, leaves)` | 按 `(-proximity, len(files), "/".join(path))` 排序取最近叶子：目录前缀共享越深越好，其次认领文件数越少越聚焦，最后按路径字典序稳定打破平局。 |
| `adopt_unowned_files(tree, components, opts=None)` | 计算 `expected = component_files(components)` 与 `owned = set(module_file_owners(...))` 的差集，逐个补挂并返回补挂文件列表。 |

### 2.2 补挂算法流程

空树是上游的「整仓单页模式」，没有叶子可挂，直接返回 `[]`；`components` 为空亦如此。

```mermaid
flowchart TD
  A["adopt_unowned_files(tree, components, opts)"] --> B{"tree / components 为空?"}
  B -->|是| Z["返回 []"]
  B -->|否| C["expected = component_files(components)<br/>owned = module_file_owners(tree, components)"]
  C --> D["missing = sorted(expected - owned)"]
  D --> E{"missing 为空?"}
  E -->|是| Z
  E -->|否| F["valid_types = compute_valid_leaf_types<br/>owner_map = T.owner_map(tree)<br/>leaves = _leaf_files(tree, components)"]
  F --> G{"leaves 为空?"}
  G -->|是| Z
  G -->|否| H["对每个 rel ∈ missing:<br/>ids = 相对路径等于 rel 的组件"]
  H --> I["leafable = filter_leaf_nodes(ids, components, valid_types)"]
  I --> J["按 cid 依次 route_by_rules(cid, ..., options)<br/>取首个 decision.leaf_path"]
  J --> K{"target 为 None?"}
  K -->|是| L["target = _nearest_leaf(rel, leaves)"]
  K -->|否| M["T.add_component(tree, target, cid)<br/>owner_map[cid] = target"]
  L --> M
  M --> N["记录 detector_notes 日志"]
  N --> Z
```

补挂**不改变任何已写页面**，只把缺失文件里的组件登记到最近的叶子上；校验本身仍由上游执行。`logger` 使用 `codewiki.src.be` 之外的独立 `logging.getLogger(__name__)`，逐文件输出 `dsh: 文件 <rel> 的 <n> 个组件补挂到叶子 <path>`。

## 3. `fsoft_runtime.py`：包装、断点与回放

### 3.1 常量与文件

- `ADAPTER_VERSION = 4`、`CHECKPOINT_FILENAME = "dsh_leaf_checkpoint.json"`，断点路径由 `checkpoint_path(docs_dir)` 给出。
- `_RECORD_LISTS` 定义需要增量回放的 `UpdateRecord` 列表字段：`calls`、`verdicts`、`pages_written`、`pages_removed`、`write_set_violations`、`detector_notes`、`errors`，另有 `write_sets` 字典。

### 3.2 断点读写

| 函数 | 行为 |
| --- | --- |
| `write_checkpoint(docs_dir, completed)` | 写 `{"version": ADAPTER_VERSION, "completed": completed}`：先写 `<file>.<pid>.<ns>.tmp`，`flush` + `os.fsync` 后 `os.replace` 原子替换，避免进程被杀留下半截 JSON。 |
| `clear_checkpoint(docs_dir)` | `unlink(missing_ok=True)`。 |
| `_load_completed(docs_dir, record)` | 读取并校验 `version` 与 `completed` 类型；损坏或版本不兼容时打 warning 并 `clear_checkpoint`、返回 `{}`（保留已写页面，忽略断点继续执行）；有效时按 `sorted(completed)` 顺序对每个叶子的 `delta` 调 `_merge_delta(record, delta)` 回放账本，返回 `completed` 字典。 |
| `_merge_delta(record, delta)` | 对 `_RECORD_LISTS` 逐字段 `extend(deepcopy(...))`，再 `record.write_sets.update(deepcopy(delta.get("write_sets", {})))`。 |

### 3.3 类方法包装

`install_incremental_adapters(resume: bool = False)` 通过类属性 `_dsh_coverage_installed` / `_dsh_resume_installed` 保证幂等：

1. **覆盖补齐（所有增量轮）**：包装 `LeafAgentRunner.__init__`，在 `orig_init` 后调 `adopt_tree_coverage(self)`。该方法用内存 `runner.tree`、`runner.graph`、`runner.opts` 调 `adopt_unowned_files`，并同步处理磁盘上的 `module_tree.json`（`file_manager.load_json` → `adopt_unowned_files` → `save_json`），保证内存树与磁盘树一致；若有补挂，往 `runner.record.detector_notes` 追加 `补齐 N 个未归属文件到已有叶子：...`。
2. **断点续跑（仅 `resume=True`）**：包装 `LeafAgentRunner.run`，用闭包 `state = {"docs_dir", "completed", "loaded"}` 懒加载一次 `_load_completed()`。若 `str(report.page)` 已在 `completed` 中，记录 `Updating leaf <page> (resumed from checkpoint, skipped)` 并直接返回；否则记录执行前列长度与 `write_sets` 深拷贝，执行 `await orig_run(...)`，提取新增的 `delta`，检查 `delta["calls"]` 是否存在非空 `error`：
   - 有模型失败调用：打 warning，**不写断点**，留待续跑重试；
   - 无错误：计算变化的 `write_sets`，写入 `completed[page] = {"delta": delta, "write_roles": sorted(write_roles)}` 并 `write_checkpoint()`。

```mermaid
sequenceDiagram
    participant Entry as entry.py::action_generate
    participant RT as fsoft_runtime.install_incremental_adapters
    participant Runner as LeafAgentRunner
    participant TC as tree_coverage.adopt_unowned_files
    participant CP as dsh_leaf_checkpoint.json

    Entry->>RT: install_incremental_adapters(resume)
    Entry->>Runner: CLIDocumentationGenerator(...).generate()
    Runner->>Runner: __init__ → wrapped_init
    Runner->>TC: adopt_tree_coverage(内存树 + 磁盘 module_tree.json)
    TC-->>Runner: 补齐未归属文件, 追加 detector_notes
    loop 每个叶子 report（resume=True 时）
        Runner->>RT: wrapped_run(report, write_roles, component_ids)
        RT->>CP: 首次 _load_completed → 回放 UpdateRecord delta
        alt page 已在 completed
            RT-->>Runner: 跳过该叶子
        else 未命中断点
            RT->>Runner: await orig_run(...)
            RT->>RT: 提取 delta, 检查 calls.error
            alt 无错误
                RT->>CP: 原子写 completed[page] 与 delta
            else 有模型失败
                RT-->>Runner: 不记断点，留待续跑
            end
        end
    end
```