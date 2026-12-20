---
title: root_4_runtime：FSoft 原生引擎的全量与增量并行运行时
type: module
source_files:
  - lib/engine/python/fsoft_runtime.py
  - lib/engine/python/full_parallel_runtime.py
tags: []
generated_by: fsoft-native
fsoft_page: root_4/root_4_runtime.md
---
# root_4_runtime：FSoft 原生引擎的全量与增量并行运行时

## 简介

`root_4_runtime` 是 FSoft 原生引擎的**运行时适配层**。它不改动文档内容本身，而是在引擎进程启动后、真正生成文章之前，对上游两个串行方法做**定点替换**：

- `lib\engine\python\full_parallel_runtime.py`：把全量生成 `DocumentationGenerator._generate_modules_in_order` 从严格串行改为“同层兄弟并发、父等子”的拓扑并行，并保护共享的 `module_tree.json` 读写。
- `lib\engine\python\fsoft_runtime.py`：只替换 `IncrementalUpdater._run` 的 **Step 5**（叶子 agent 串行执行段），给每个叶子独立工作副本并行调用模型，再按原顺序合并真实页面变化；遇到写冲突则基于已合并现场串行重跑，并提供叶子级断点续跑。

两个适配器都遵循同一条原则：**上游源码锚点变化时安装直接失败，不静默退回另一套算法**。安装入口在 [入口与协议](root-4-entry.md) 的 `action_generate` 中，依赖的树覆盖工具见 [支撑工具](root-4-support.md)，原生通道的整体调用链见 [引擎客户端](root-engine-client.md)。

---

## 1. 模块定位与边界

| 文件 | 核心组件 | 替换目标 | 职责 |
| --- | --- | --- | --- |
| `lib\engine\python\full_parallel_runtime.py` | `_install_shared_tree_io` | `DocumentationGenerator._generate_modules_in_order` | 全量生成的拓扑并行、并发度控制、共享树合并与锁 |
| `lib\engine\python\fsoft_runtime.py` | `run_leaf_agents` | `IncrementalUpdater._run` 的 Step 5 | 增量叶子并行、写冲突串行重跑、断点续跑、文件归属补齐 |

**明确的边界**：

1. 只替换上述两个方法，其余上游主流程（图分析、diff、Step 6.1 覆盖校验、页面归位等）仍执行上游原文。
2. 不判断“改了什么、该写哪些文章”——写集由上游 `LeafAgentRunner`、`_write_roles` 与依赖图决定。
3. 不负责进程协议、心跳、超时、取消；这些由 [入口与协议](root-4-entry.md) 与 [引擎客户端](root-engine-client.md) 承担。

---

## 2. 架构总览

```mermaid
flowchart TB
    A["Node 侧 runEngine / entry.py"] --> B["action_generate 安装适配器"]
    B --> C["install_full_runtime"]
    B --> D["install_incremental_runtime 仅 update"]
    C --> E["_run_parallel 按树递归调度"]
    C --> F["_install_shared_tree_io 替换 FileManager 类方法"]
    D --> G["run_leaf_agents"]
    G --> H["adopt_tree_coverage"]
    G --> I["run_leaf_order 隔离并行"]
    E --> J["_walk 子先父后"]
    J --> K["_run_module 磁盘重读 module_tree"]
    F --> L["_TREE_LOCK 串行化 read-merge-write"]
    I --> M["临时 workspace 副本"]
    I --> N["冲突时串行重跑"]
    I --> O["checkpoint 文件"]
    H --> P["write_tree_exclusive"]
    P --> L
```

### 关键设计约束

- **拓扑顺序不可破坏**：全量生成中父模块必须等所有子模块结束；并行实现让父节点在等待期间**不占槽位**，因此不会自锁。
- **并发度有上限**：模块级并发由 `configure_full_runtime` 设置，叶子级并发由 `opts.extra["moduleConcurrency"]` 读取并夹到 `1–8`。
- **磁盘状态优先**：每个模块开始前从**磁盘**重读 `module_tree.json`，而不是使用初始内存快照——兄弟分支可能刚写入了新的子模块。
- **失败不被吞掉**：单个模块失败不拖垮同批其它模块，但失败清单最终仍上抛；叶子异常写入 `UpdateRecord.errors`。
- **结果可恢复**：增量叶子按签名写入 `dsh_leaf_checkpoint.json`，支持按已完成叶子恢复账本。

---

## 3. 依赖关系

```mermaid
flowchart LR
    subgraph local["本模块"]
        FR["fsoft_runtime.py"]
        FP["full_parallel_runtime.py"]
    end
    FP -->|"write_tree_exclusive"| FR
    FR -->|"adopt_unowned_files / file_owner"| TC["tree_coverage.py"]
    FR --> PAGES["updater.pages as P"]
    FR --> TREE["updater.tree as T"]
    FR --> CR["change_report.active_set / order_active"]
    FR --> LEAF["LeafAgentRunner"]
    FR --> ORCH["IncrementalUpdater / _WholeRepoReport"]
    FR --> REC["UpdateRecord"]
    FP --> DOCGEN["DocumentationGenerator"]
    FP --> FM["file_manager"]
    ENTRY["entry.py::action_generate"] --> FR
    ENTRY --> FP
```

| 依赖 | 使用位置 | 目的 |
| --- | --- | --- |
| `codewiki.src.be.updater.pages`（`P`） | `_page_changes`、`_apply_page`、`OVERVIEW_STEM` | 页面哈希、变更检测、页面落盘/删除 |
| `codewiki.src.be.updater.tree`（`T`） | `leaf_dependents`、`node_at`、`components_of` | 依赖图与模块树导航 |
| `change_report.active_set / order_active` | `run_leaf_agents` | 计算活跃叶子并按依赖排序 |
| `LeafAgentRunner` | `run_leaf_order` 的隔离与串行分支 | 真正执行一个叶子的 agent 循环 |
| `IncrementalUpdater` / `_WholeRepoReport` | 安装与 whole_repo 折叠 | 替换目标与整仓单页报告包装 |
| `UpdateRecord` | 每叶子的临时账本与合并 | 记录 calls、verdicts、页面写删、write_sets 等 |
| `reference_index.inverse` | `run_leaf_order` | 反向引用索引，传入 `_write_roles` |
| `MODULE_TREE_FILENAME` / `file_manager` | `adopt_tree_coverage` / 全量 IO 保护 | 定位并保护 `module_tree.json` |
| `tree_coverage.adopt_unowned_files` | `adopt_tree_coverage` | 把未归属文件补挂到已有叶子 |
| `full_parallel_runtime.write_tree_exclusive` | `adopt_tree_coverage` | 基于磁盘最新树做覆盖写 |

---

## 4. 全量并行运行时

### 4.1 安装、幂等与并发度

`install_full_runtime(concurrency=None)` 是唯一安装入口：

- 传入 `concurrency` 时先调用 `configure_full_runtime`，内部用 `max(1, int(concurrency or 1))` 归一，默认 `1` 即上游原始串行；`current_concurrency()` 读取当前值。
- 用 `_INSTALLED` 保证幂等；若 `DocumentationGenerator._generate_modules_in_order` 已不是 `_ORIGINAL_RUN`，抛 `RuntimeError("FSoft DocumentationGenerator._generate_modules_in_order 已被其它适配器替换，拒绝重复安装")`。
- 安装前必须先调用 `_install_shared_tree_io()`：并行分支各自 `from codewiki.src.utils import file_manager` 拿到的是**同一个类对象**，只替换某个模块里的名字会漏掉真实后端分支，导致 read-modify-write 互相覆盖。

替换后的方法保留原签名（`processing_order` 参数接收后 `del` 掉，仅为调用点兼容），实际委托 `_run_parallel`。

### 4.2 调度模型：子先父后

```mermaid
sequenceDiagram
    participant E as entry.py
    participant G as DocumentationGenerator
    participant P as _run_parallel
    participant W as _walk
    participant R as _run_module
    participant B as backend
    participant D as 磁盘 module_tree.json

    E->>G: install_full_runtime(module_concurrency)
    G->>P: _generate_modules_in_order(...)
    P->>W: gather 顶层模块 _walk
    W->>W: gather 所有子模块 _walk 递归
    W->>R: 子节点完成后调度本模块
    R->>D: file_manager.load_json 重读
    D-->>R: 最新树（含兄弟分支新增子节点）
    R->>R: is_leaf_module 判定
    alt 叶子模块
        R->>B: run_module_agent(core_component_ids=node.components)
    else 父模块
        R->>G: generate_parent_module_docs
    end
    P->>G: 根总览 generate_parent_module_docs([])
    P->>P: validate_module_file_coverage + organize_docs
    P-->>E: failures 非空则 RuntimeError
```

- `_walk` 先 `asyncio.gather` 所有孩子，再 `await _run_module` 处理自身；父节点在等待期间不占用 `asyncio.Semaphore` 槽位，因此不会出现“父持槽等子、子拿不到槽”的自锁。
- `_run_module` 在 `async with semaphore` 之后、真正开始前重读磁盘树：节点不存在记入 `failures`；叶子走 `backend.run_module_agent`，父节点走 `generate_parent_module_docs`。
- `asyncio.CancelledError` 原样上抛；其它异常记入 `failures` 并打日志，保证同批其它模块继续。
- `_run_parallel` 在所有顶层模块写完后统一生成仓库总览；空树分支与小仓库整仓单页分支保持上游行为（`preserve_incomplete_overviews`、`complete_file_candidates`、`validate_module_file_coverage`、`save_json`、重命名 `repo.md` 为 `overview.md`）。

### 4.3 共享 `module_tree.json` 的并发读写

`_install_shared_tree_io()` 在 `file_manager.__class__` 上以 `_TREE_LOCK`（`threading.RLock`）串行化 `save_json` / `load_json`，仅对 basename 为 `module_tree.json` 的文件生效，其它文件直接透传原始实现。原始方法保存在 `_ORIG_SAVE` / `_ORIG_LOAD`，供 `write_tree_exclusive` 使用。

`_merge_tree(base, incoming, path="")` 的合并规则：

| 情形 | 行为 |
| --- | --- |
| 节点只在一侧存在 | 直接 `copy.deepcopy` 补入 |
| 同路径存在非对象节点 | 抛 `RuntimeError("module_tree 冲突：{here} 不是对象")` |
| 父模块（任一侧有 `children`）的 `components` 不同 | 取并集；父组件本就是子树并集，信息互补 |
| 叶子模块 `components` 不同且互不为真子集 | 抛 `RuntimeError("module_tree 冲突：{here} 在两个并行分支里组件归属不一致")` |
| 叶子 `components` 为真子集关系 | 视为“另一分支尚未见到新符号”，取并集，不报错 |
| `children` | 递归合并 |
| 其它键 | 只补缺，已有值不覆盖 |

### 4.4 `write_tree_exclusive`

当调用方**已经**基于磁盘最新状态算出完整目标树时（例如补齐未归属文件），再走普通 `save_json` 的合并语义会被误判成叶子组件冲突。因此提供：

```
write_tree_exclusive(filepath, mutate)
```

- 必须在 `install_full_runtime()` 之后调用，否则抛 `RuntimeError("write_tree_exclusive 需要在 install_full_runtime() 之后调用")`。
- 在 `_TREE_LOCK` 内执行 `_ORIG_LOAD(filepath)` → `mutate(current or {})` → `_ORIG_SAVE(updated, filepath)`，即受锁保护的“读 → 改 → 覆盖写”，调用方负责在 `mutate` 中做正确增量。

### 4.5 收尾语义

无论走哪条分支，`_run_parallel` 收尾三件事必须保留：按磁盘树做 `validate_module_file_coverage`、`organize_docs(working_dir, config_layout(gen.config))`、失败清单非空时 `raise RuntimeError("Documentation failed for modules: " + "; ".join(failures))`。这保证并行化不会吃掉上游“有模块失败就抛”的判据。

---

## 5. 增量并行运行时

### 5.1 安装与 Step 5 替换

`install_incremental_runtime()` 用 `inspect.getsource` + `textwrap.dedent` 取 `IncrementalUpdater._run` 源码，按 `_STEP5_START`（`    # ---- Step 5: sequential leaf agents`）与 `_STEP5_END`（`    # ---- Step 6.1: generate any page still missing`）定位；任一锚点找不到就抛 `RuntimeError("FSoft IncrementalUpdater Step 5 源码锚点不匹配，拒绝安装运行时适配")`。

替换片段只做两件事：

```python
self._dsh_graph_diff = diff
await _dsh_run_leaf_agents(self, reports, new_tree, new_graph, leaf_nodes, ref_index)
```

随后在 `IncrementalUpdater.__module__` 的命名空间里 `exec(compile(...))`，给新函数打上 `__dsh_runtime__ = True` 标记并赋回 `IncrementalUpdater._run`。重复安装时检测到标记直接返回。

### 5.2 叶子顺序与 whole_repo 折叠

`run_leaf_agents` 的流程：

1. `active = active_set(reports)`，`order = order_active(active, new_tree, new_graph)`。
2. 整仓模式（`updater.whole_repo`）且叶子多于 1 个时，顺序折叠成单个 overview 叶子（优先 `(P.OVERVIEW_STEM,)`，否则取 `order[0]`），并写入 `detector_notes`：`whole-repository mode: N active units collapsed into one overview run`。
3. `adopt_tree_coverage(...)` 补齐未归属文件。
4. `await run_leaf_order(...)` 执行实际并行。

`run_leaf_order` 是“适配器与测试共用的公开 seam”，便于单独测试排序与冲突逻辑。

### 5.3 隔离副本、冲突检测与串行重跑

```mermaid
sequenceDiagram
    participant U as updater
    participant L as run_leaf_order
    participant C as checkpoint
    participant W as 临时 workspace
    participant R as LeafAgentRunner
    participant D as docs_dir

    L->>U: rec.active = 排序后的叶子列表
    L->>C: _signature + _load_completed
    loop 每批 limit 个叶子
        L->>W: copytree docs_dir 排除 checkpoint
        L->>R: 在 workspace 上运行 target 与 roles
        R-->>L: task_record / changes / tree_changed
        alt 页面与 claimed 冲突 或 树被改动
            L->>L: 丢弃隔离页面结果 保留 calls 与 detector_notes
            L->>R: 在 docs_dir 串行重跑 共享 rec
            L->>C: 写入 discarded + serial 增量
        else 无冲突
            L->>D: 按排序 apply_page 变更页
            L->>U: _merge_delta(rec, _delta(task_record))
            L->>C: 写入 task_record 增量
        end
        L->>C: write_checkpoint(signature, completed)
    end
    L->>C: clear_checkpoint
    L->>W: finally rmtree workspaces
```

执行细节：

- 每个叶子在 `tempfile.mkdtemp(prefix="dsh-codewiki-leaves-", dir=dirname(docs_dir))` 下有独立 workspace，复制 `docs_dir` 时忽略 `dsh_leaf_checkpoint.json` 及其临时文件。
- workspace 使用 `copy.copy(updater.config)` 并改写 `config.docs_dir`、独立的 `UpdateRecord` 与 `copy.deepcopy(new_tree)`；`LeafAgentRunner` 还接收 `updater._dsh_graph_diff`。
- `whole_repo` 时用 `_WholeRepoReport(report, P.OVERVIEW_STEM)` 包装目标。
- 并发上限 `limit = max(1, min(int(updater.opts.extra.get("moduleConcurrency", 1)), 8))`，每批 `asyncio.gather` 并行执行未完成的叶子。
- 角色与组件：`roles = updater._write_roles(report, new_tree, dep, inv)`；`component_ids` 来自 `T.components_of(info)` 且必须存在于 `new_graph`；整仓模式改为所有 `leaf_nodes`。
- **冲突判据**：`bool(changes & claimed) or tree_changed`。冲突时隔离分支的页面结果全部丢弃，但模型调用与 `detector_notes` 仍计入账本（追加 `isolated attempt discarded: page conflict or module-tree mutation; rerunning serially`），随后在真实 `docs_dir` 上用共享 `rec` 串行重跑，并把串行增量并入该叶子的 `completed` 记录。
- 无冲突时按 `sorted(changes)` 调用 `_apply_page` 把变更页合并回 `docs_dir`，再 `_merge_delta` 合并账本。
- 每个叶子处理完都写一次断点；全部完成后 `clear_checkpoint`；`finally` 中删除临时工作区。

### 5.4 叶子级断点续跑

| 组件 | 作用 |
| --- | --- |
| `ADAPTER_VERSION = 2` | 适配器版本，参与签名；升级即令旧断点失效 |
| `CHECKPOINT_FILENAME = "dsh_leaf_checkpoint.json"` | 断点文件名，位于 `docs_dir` |
| `_RECORD_LISTS` | 需快照/恢复的账本字段：`calls`、`verdicts`、`pages_written`、`pages_removed`、`write_sets_violations`、`detector_notes`、`errors` |
| `_canonical` / `_signature` | 规范化 `model_dump(mode="json")`、排序字典/集合，对 `adapter + revision + options（去掉 resume）+ tree + graph + order` 取 SHA-256 |
| `_delta` / `_merge_delta` | 深拷贝账本列表与 `write_sets`，按索引恢复或追加 |
| `write_checkpoint` | 临时文件 + `flush` + `os.fsync` + `os.replace` 原子落盘 |
| `_load_completed` | 仅当 `opts.extra["resume"]` 为真时读取；签名一致则按顺序恢复已完成叶子的账本 |

```mermaid
flowchart TD
    A["resume 开启且断点存在"] --> B{"version 与 signature 一致?"}
    B -->|是| C["按 int 排序恢复 completed 账本"]
    B -->|否| D{"resumeBaselineDocsDir 存在?"}
    D -->|否| E["RuntimeError 拒绝混用旧现场"]
    D -->|是| F["rmtree docs_dir 后 copytree 基线"]
    F --> G["保留断点文件 清空 completed 重跑全部叶子"]
    C --> H["跳过已完成叶子 其页面写删并入 claimed"]
    G --> I["重新执行所有叶子"]
```

签名不一致时若没有受管基线（`resumeBaselineDocsDir`），抛 `RuntimeError("增量断点签名已变化，且没有可恢复的受管基线，拒绝混用旧现场")`；有基线则删掉当前 `docs_dir`、从基线恢复、保留断点字节并返回空 `completed`，全部叶子重跑。

### 5.5 文件归属补齐 `adopt_tree_coverage`

上游 Step 2 的 repair 只处理本轮 `diff.added`，历史遗留文件不会回到树里，而 Step 6.1 每次都按全量组件校验叶子归属，会导致覆盖校验永远失败。因此：

- 整仓模式直接跳过。
- 必须基于**磁盘最新树**（`os.path.join(updater.docs_dir, MODULE_TREE_FILENAME)`）而非 Step 4 的 `new_tree` 快照补挂，避免丢掉历史轮次写入的节点。
- 通过 `write_tree_exclusive(path, mutate)` 直接覆盖写；若走普通合并，旧值是新值的真子集时会被叶子判据误判成冲突。
- `mutate` 调用 `tree_coverage.adopt_unowned_files(tree, new_graph, updater.opts)` 收集补挂文件；失败只写 `detector_notes`（`文件归属补齐失败：Type: exc`）并告警，不让整轮增量崩溃；成功则记录 `补齐 N 个未归属文件到已有叶子：...`（最多列前 3 个）。

---

## 6. 数据流与状态

```mermaid
flowchart LR
    SRC["docs_dir 当前现场"] -->|"copytree 排除 checkpoint"| WS["每叶子 workspace"]
    WS -->|"LeafAgentRunner + 模型调用"| CH["页面变更集合 changes"]
    CH -->|"无冲突"| APPLY["_apply_page 合并回 docs_dir"]
    CH -->|"有冲突"| SERIAL["串行重跑写 docs_dir"]
    APPLY --> REC["UpdateRecord 账本"]
    SERIAL --> REC
    REC --> CP["dsh_leaf_checkpoint.json 原子写"]
    CP -->|"resume 恢复"| REC
    TREE["磁盘 module_tree.json"] -->|"_TREE_LOCK 读改写"| TREE2["含兄弟分支子模块的合并树"]
    TREE2 -->|"is_leaf_module 判定"| WS
```

关键点：

- **页面变化**由 `P.changed_pages(before, P.page_hashes(workspace))` 判定；`_apply_page` 在源文件不存在时调用 `P.remove_page`，否则 `copy2` 到目标并创建父目录。
- **账本变化**通过 `_delta` / `_merge_delta` 在叶子临时账本与全局 `rec` 之间传递，保证断点恢复后调用次数、判定、写集等不丢失。
- **树变化**始终以磁盘为准，`_merge_tree` 只补缺、真冲突报错，`write_tree_exclusive` 用于需要覆盖写的场景。

---

## 7. 与系统其它模块的协作

| 协作对象 | 链接 | 关系 |
| --- | --- | --- |
| 入口与协议 | [root_4_entry.md](root-4-entry.md) | `action_generate` 先装模型熔断，再装全量运行时，增量轮额外装 Step 5 适配器，最后构造 `CLIDocumentationGenerator` |
| 支撑工具 | [../root_4_support.md](root-4-support.md) | `tree_coverage.adopt_unowned_files` / `file_owner` 提供文件归属补齐与判定 |
| 引擎客户端 | [../root/root_engine_client.md](root-engine-client.md) | Node 侧 `runEngine` 负责进程、协议帧、心跳、静默/超时/取消判定 |
| 契约校验 | [../root_2/root_2_contract.md](root-2-contract.md) | 引擎结果在施工前经契约层校验，本模块只保证引擎内部并行语义 |
| 应用计划 | [../root/root_apply_plan.md](root-apply-plan.md) | 引擎返回后由上层按写集落地，本模块不直接提交 wiki 产物 |
| 插件配置 | [../cordis.patch.yml.md](cordis-patch-yml.md) | `moduleConcurrency` 等设置项由配置下发到引擎 payload |
| 插件入口 | [../index.js.md](index-js.md) | Config schema 与调度侧并发设置 |

---

## 8. 配置与运行环境

| 设置 | 来源 | 在本模块中的效果 |
| --- | --- | --- |
| `moduleConcurrency` | `cordis.patch.yml`（1–8，`0`=跟随 `maxConcurrency`） | `entry.py` 归一为 `config["module_concurrency"]`；全量轮作为信号量上限，增量轮作为叶子并行上限 |
| `resume` / `resumeBaselineDocsDir` | `updateOptions.extra` | 控制断点恢复与签名变化时的基线回退 |
| `nativeEngine` / `nativeEnginePython` | `cordis.patch.yml` | 决定是否走 Python 原生引擎及解释器路径；本模块只在原生通道中生效 |

运行环境由仓库脚本 `tools/fsoft-engine/setup-env.sh` 构建：以冻结清单 `--no-deps` 安装闭合依赖、`pip check` 验证、editable 安装 FSoft 源码、预下载 tree-sitter grammar 并做 import 冒烟。`package.json` 将 `lib` 与 `tools/fsoft-engine/setup-env.sh` 一并打包，默认 `nativeEngine: true`。锚点替换依赖上游源码结构，因此升级 vendor 的 FSoft 源码后必须确认 `_STEP5_START` / `_STEP5_END` 与 `DocumentationGenerator._generate_modules_in_order` 仍存在。

---

## 9. 失败与一致性语义

| 失败场景 | 行为 |
| --- | --- |
| 上游源码锚点变化 / 方法被别的适配器替换 | 安装阶段抛 `RuntimeError`，不静默降级 |
| 并行分支对叶子组件归属产生真冲突 | `_merge_tree` 抛 `RuntimeError`，显式失败而非静默丢内容 |
| 叶子页面与已认领页面冲突或叶子改了模块树 | 丢弃隔离页面结果，串行重跑；模型调用仍计入账本 |
| 单个模块执行异常 | 全量：`failures` 累积并最终上抛；增量：`UpdateRecord.errors` 记录，不拖垮同批 |
| 断点签名变化且无受管基线 | 抛 `RuntimeError`，拒绝混用旧现场 |
| 文件归属补齐失败 | 仅写 `detector_notes` 与告警，不中断整轮 |
| 进程被杀、超时或取消 | 由 [引擎客户端](root-engine-client.md) 判定 partial/failed/cancelled，断点文件保留供下轮恢复 |

---

## 10. 维护提示

- `run_leaf_order` 是公开的测试 seam，修改排序/冲突逻辑时优先在这里加测试。
- `ADAPTER_VERSION` 改变会使所有旧断点签名失效；发布时需同步说明基线恢复策略。
- `CHECKPOINT_FILENAME` 被 workspace 复制逻辑显式忽略，新增临时文件也应加入 `shutil.ignore_patterns`。
- 全量侧 `__dsh_runtime__` 式的幂等保护是 `_INSTALLED` / `_IO_INSTALLED` 与 `_ORIGINAL_RUN` 校验；任何把它改成“覆盖安装”的改动都会破坏“拒绝重复安装”的契约。
- `_dsh_graph_diff` 由注入的 Step 5 代码写入，再传给 `LeafAgentRunner`；上游若改名该属性，需同步修改替换片段与 `run_leaf_order`。
