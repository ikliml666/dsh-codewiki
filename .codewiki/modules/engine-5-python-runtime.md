---
title: engine_5 Python 运行时
type: module
source_files:
  - lib/engine/python/search_index.py
  - lib/engine/python/source_surface.py
  - lib/engine/python/stage_map.py
  - lib/engine/python/tree_coverage.py
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5/engine_5_python_runtime.md
---
# engine_5 Python 运行时

`engine_5_python_runtime` 是 `Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5` 里的 **Python 侧运行时规则层**：它不放依赖图算法，也不放文章写作逻辑，而是承载那些被 Node 侧协议入口（`lib/engine/python/entry.py`）、原生引擎适配层（`lib/engine/python/fsoft_runtime.py`）以及独立检索分析器共同复用的**纯规则与探针函数**。共四个文件：

| 文件 | 角色 | 关键符号 |
| --- | --- | --- |
| `lib/engine/python/search_index.py` | 独立检索分析的进程边界入口，只读源码、只输出检索 JSON | `main`、`analyze` |
| `lib/engine/python/source_surface.py` | 「什么算这个项目的源码」的唯一规则定义处（排除清单） | `source_exclude_patterns`、`dangling_gitlink_patterns`、`_gitmodules_paths` |
| `lib/engine/python/stage_map.py` | FSoft 五段进度 → 插件九段（`ENGINE_STAGES`）契约的阶段/百分比映射纯函数 | `articles_percent`、`map_stage`、`percent_of`、`is_incremental` |
| `lib/engine/python/tree_coverage.py` | 补齐 `module_tree` 未收录文件的叶子归属 | `file_owner`、`adopt_unowned_files` |

这四个模块有一个共同特征：**被多处调用、自身无副作用、且失败不能拖垮编译**。所有涉及 I/O 的函数（读 git 索引、读 `.gitmodules`、读磁盘产物）都把异常收窄成「空结果」或「日志」，因为这层是观测与基础设施层，而不是决策层。

---

## 1. 模块在整体系统中的位置

`engine_5` 是「工作区检索 / 质量门 / vendor 的 FSoft 平台」这一大块的一部分。本模块只覆盖其中的 Python 运行时规则层，其余部分见：

- 同级的 [engine_5_workspace_search.md](engine-5-workspace-search.md)（Node 侧检索：`lib/search/analyzer.js`、`store.js`、`rank.js` 等）
- 同级的 [engine_5_job_state.md](engine-5-job-state.md)（job 记录、日志与 git 路径解码）
- 同级的 [engine_5_quality_gate.md](engine-5-quality-gate.md)（质量门、产物快照、TechDocs 站采集）
- 上级 [engine_5.md](engine-5.md)
- 上下游引擎侧文档：[engine_4.md](engine-4.md) 与 [engine_4_engine.md](engine-4-engine.md) —— 那里描述了本模块的**主要调用方** `entry.py` / `fsoft_runtime.py` 的协议、断点续跑与叶子进度守卫
- 环境与打包：[fsoft-engine_update_record_and_packaging.md](fsoft-engine-update-record-and-packaging.md)（`tools/fsoft-engine/setup-env.sh` 搭出可信 venv，本模块的 Python 代码就在这套环境里运行）

```mermaid
flowchart TB
    subgraph Node["Node 侧"]
        ENTRY_JS["lib/engine/client.js / native-run.js"]
        ANALYZER["lib/search/analyzer.js#analyzeWorkspace"]
    end
    subgraph PyEntry["Python 协议入口"]
        ENTRY_PY["lib/engine/python/entry.py（stdout 守卫 + JSON-lines）"]
    end
    subgraph Runtime["engine_5 Python 运行时（本模块）"]
        SS["source_surface.py"]
        SM["stage_map.py"]
        TC["tree_coverage.py"]
        SI["search_index.py"]
    end
    subgraph FSoft["vendor 的 FSoft 引擎"]
        CLIDOC["CLIDocumentationGenerator"]
        ANALYZER_PY["dependency_analyzer.AnalysisService"]
        UPDATER["updater / module_scope"]
    end

    ENTRY_JS -->|"JSON 请求行"| ENTRY_PY
    ENTRY_PY -->|"source_exclude_patterns"| SS
    ENTRY_PY -->|"map_stage / percent_of / articles_percent"| SM
    ENTRY_PY --> CLIDOC
    CLIDOC --> ANALYZER_PY
    CLIDOC --> UPDATER
    ANALYZER -->|"spawn python search_index.py --repo"| SI
    SI -->|"source_exclude_patterns"| SS
    SI --> ANALYZER_PY
    UPDATER -->|"adopt_unowned_files / file_owner"| TC
```

---

## 2. `source_surface.py`：源码分析面的唯一定义处

### 2.1 为什么要独立成模块

这套「什么算源码」的判断原先长在 `entry.py` 里。但 `entry.py` 是**协议入口**：它在导入任何 `codewiki` 模块之前就把 `sys.stdout` 换成 `_ProtocolOnly` 守卫（普通 `write` 全部改道 stderr），因为上游 `branding.py` / `generate.py` 会往 stdout 打横幅，污染 DSH 与引擎之间的协议流。后果是任何 `from entry import source_exclude_patterns` 的调用方，import 的一瞬间自己的 stdout 也被换掉了——探针脚本的 `print(json)` 全进了 stderr，父进程一个字节都读不到。

把规则搬到这里后两件事解耦：需要规则的探针/检索入口可以安全 import，协议守卫只作用于真正的入口。`entry.py` 仍 re-export 这几个常量与函数以保持既有 import 路径可用。

### 2.2 三类被排除的「非源码」

| 常量 / 函数 | 值 / 行为 | 排除理由 |
| --- | --- | --- |
| `WIKI_PRODUCT_PATTERNS` | `(".codewiki", "CodeWiki.md")` | 插件自己的 wiki 产物，每轮编译都会改写；不排它们则图 diff 永远非空，增量退化成「每轮一笔纯记账提交」 |
| `VENDOR_PATTERNS` | `("vendor",)` | 仓库内 vendor 的第三方源码副本（见各目录 `FORK.md`）：tracked 且非 gitlink，`use_gitignore` 与孤立 gitlink 排除都盖不住 |
| `dangling_gitlink_patterns(repo_path)` | git 索引里 mode `160000` 且未在 `.gitmodules` 登记的路径 | 这类嵌套仓库 checkout 不出内容，但仍是 tracked；实测一个 18MB 的误提交 gitlink 会吃光整轮 45 分钟预算、零产出 |

`_gitmodules_paths(repo_path)` 解析 `.gitmodules` 的 `path = ...` 行，返回已登记 submodule 的集合（文件不存在或不可读即空集）。**正规 submodule 不排除**——它的内容是项目架构的一部分。

`source_exclude_patterns(repo_path=None)` 每次返回**新列表**（调用方 `RepoAnalyzer` 会把 default 与 user 两组模式合并进自己的字段，共享同一 list 会互相污染）；`repo_path` 省略时只返回 wiki 产物与 vendor 模式，给了路径才额外做一次孤立 gitlink 探测。

`dangling_gitlink_patterns` 的所有失败路径都返回空列表：`git` 缺失、非 git 仓库、30s 超时、非零退出码——排除是优化，绝不能因此让编译挂掉。

```mermaid
flowchart LR
    A["source_exclude_patterns(repo_path)"] --> B["WIKI_PRODUCT_PATTERNS"]
    A --> C["VENDOR_PATTERNS"]
    A --> D{"repo_path 给了?"}
    D -->|否| E["只返回前两组"]
    D -->|是| F["dangling_gitlink_patterns(repo_path)"]
    F --> G["git ls-files --stage -z"]
    G --> H{"mode 160000 的条目"}
    H -->|无| E2["返回空附加项"]
    H -->|有| I["_gitmodules_paths(repo_path)"]
    I --> J["gitlinks 减去已登记 submodule"]
    J --> K["合并成新 list 返回"]
    E --> K
    E2 --> K
```

---

## 3. `stage_map.py`：五段进度 → 九段契约的纯函数映射

这是 Node 与 Python 唯一共享的**枚举口径**。契约里的 `ENGINE_STAGES`（`lib/engine/contract.js`）是面板步骤条、`job.stage` 与取消检查点的共同依据；FSoft 自己的 `ProgressTracker` 只有五段。两边漂移的表现是「面板显示在写作，实际已经在校验」——错得不响但很难查，所以映射被固定成表，并由 `test-engine-python-entry.mjs` 反向断言两侧集合完全一致。

```mermaid
flowchart LR
    subgraph FSoftStage["FSoft 五段（ProgressTracker）"]
        S1["1 Dependency Analysis (0.40)"]
        S2["2 Module Clustering (0.20)"]
        S3["3 Documentation Generation (0.30)"]
        S4["4 HTML Generation (0.05)"]
        S5["5 Finalization (0.05)"]
    end
    subgraph EngineStage["引擎契约阶段（ENGINE_STAGES）"]
        G["graph"]
        C["cluster"]
        A["articles"]
        V["validate"]
        P["proofread / index / baseline / commit / env"]
    end
    S1 --> G
    S2 --> C
    S3 --> A
    S4 --> V
    S5 --> V
    P -.->|"由 Node 侧或 doctor 承担"| P
```

要点：

- **4/5 段都落到 `validate`**：HTML 插件不做（`generate_html=False`），finalization 就是产物整理，两者都属于「文章已写完、在收口」；报成 `articles` 会让面板一直显示在写作。
- **进度上限刻意压在 90%**（`FSOFT_PROGRESS_CEILING = 90`）：`index` / `baseline` / `commit` 三段由 Node 侧后续执行，留 10% 避免「引擎说 100% 但 wiki 还没索引/没提交」的假完成。
- **`env` 不由生成流程上报**：它由 `doctor` 动作承担。
- **增量轮按 description 认，不按阶段号**：FSoft 的 `_run_incremental_update` 复用 `start_stage(2, "Incremental Update")`——拿的是聚类槽位，实际整轮都在逐页写文章。`is_incremental(description)` 识别该标记，命中后所有进度帧一律报 `articles`。
- **`articles_percent(written, total)`**：阶段 3 内 FSoft 的所有 `update_stage` 被 `if self.verbose:` 门控（entry.py 传 `verbose=False`），阶段内进度恒为 0，因此改用「已写篇数 / 预期篇数」在 `percent_of(3, 0..1)` 区间内插值。非法/零分母输入回落到区间下界。
- **`percent_of(fsoft_stage, stage_progress)`**：与 FSoft `get_overall_progress` 同构（已完成阶段权重之和 + 当前阶段权重 × 阶段内进度），再乘 90 并夹到 `[0, 100]`；之所以自己重算，是为了在不持有 tracker 实例时（测试与日志回放）也能算。
- **未知阶段不抛错**，落到 `DEFAULT_ENGINE_STAGE = "articles"`——进度上报是旁路，任何时刻都不该因为版本差异把编译打断。

```mermaid
flowchart TB
    T["ProgressTracker.start_stage / update_stage / complete_stage（entry.py 替换）"] --> D{"is_incremental(description)?"}
    D -->|是| IA["阶段固定为 articles<br/>百分比 = articles_percent(written, total)"]
    D -->|否| MS["map_stage(stage)"]
    MS --> P1{"stage == 3?"}
    P1 -->|是| AP["articles_percent(written, total)"]
    P1 -->|否| PO["percent_of(stage, stage_progress)"]
    IA --> EMIT["emit_progress → 协议 JSON 行"]
    AP --> EMIT
    PO --> EMIT
```

---

## 4. `tree_coverage.py`：补齐 `module_tree` 的叶子归属

上游 `validate_module_file_coverage` 要求「依赖图里出现的每个文件都被某个叶子模块认领」，而 Step 2 的 `repair_tree` 只处理本轮 `diff.added` 的组件。于是历史上某轮没写进树的文件（新增文件正好落在 `full_fallback` 轮，或当时组件不属于叶子类型）**永远不进树**，之后每轮增量都会在校验处抛 `Invalid module file coverage: missing=[...]` 且不会自愈。

本模块只做「补挂」，不改任何已写页面；校验本身仍由上游执行。

### 4.1 对外接口

- `file_owner(tree, components, relative_path) → str | None`：该文件被哪个叶子认领（斜杠分隔路径），无人认领返回 `None`。实现直接委托 `module_file_owners(tree, components)`，取第一个 owner。
- `adopt_unowned_files(tree, components, opts=None) → list[str]`：把依赖图里没有叶子归属的文件挂到最合适的已有叶子，返回被补挂的相对路径列表。

### 4.2 补挂规则链

```mermaid
flowchart TB
    START["adopt_unowned_files(tree, components)"] --> E1{"tree 或 components 为空?"}
    E1 -->|是| R0["返回空 list（整仓单页模式）"]
    E1 -->|否| CALC["expected = component_files(components)<br/>owned = module_file_owners(tree)<br/>missing = expected - owned"]
    CALC --> E2{"missing 为空?"}
    E2 -->|是| R1["返回空 list"]
    E2 -->|否| PREP["valid_types / owner_map / leaves 就绪<br/>leaves 为空则直接返回"]
    PREP --> LOOP["逐文件处理 missing"]
    LOOP --> FILTER["filter_leaf_nodes 挑可成叶的组件"]
    FILTER --> ROUTE{"route_by_rules 给出 leaf_path?"}
    ROUTE -->|是| ADD["T.add_component(tree, target, cid)"]
    ROUTE -->|否| NEAR["_nearest_leaf：同目录共享前缀最深 → 叶子文件数最少 → 路径字典序"]
    NEAR --> ADD
    ADD --> NEXT["记录到 adopted 并打日志"]
    NEXT --> LOOP
```

`_nearest_leaf` 的排序键 `(-proximity, len(files), "/".join(path))`：`proximity` 是该文件与候选叶子已认领文件之间的**目录共享前缀深度**，即「同文件 → 同目录 → 邻居多数 → 目录最近邻」规则的最后一段兜底。`_shared_prefix` / `_dirname` 负责把 Windows 反斜杠路径归一成斜杠后再比较。

---

## 5. `search_index.py`：独立检索分析的进程边界

这是**唯一不进 Wiki 生成管线**的入口：只读源码、stdout 只输出检索 JSON。它的调用方是 Node 侧的 `lib/search/analyzer.js::analyzeWorkspace`（细节见 [engine_5_workspace_search.md](engine-5-workspace-search.md)）。

### 5.1 输出契约

`analyze(repo)` 用 FSoft 的 `AnalysisService` 走两步：`_analyze_structure`（`include_patterns=None`、`exclude_patterns=source_exclude_patterns(repo)`、`use_gitignore=True`）然后再 `_analyze_call_graph`。返回值字段被**显式裁剪**，不透传上游对象：

```json
{
  "schemaVersion": 1,
  "components": [
    {"id": "...", "name": "...", "component_type": "...", "relative_path": "a/b.py",
     "start_line": 1, "end_line": 2, "language": "python"}
  ],
  "calls": [{"caller": "...", "callee": "...", "call_line": 1, "is_resolved": true}],
  "coverage": {"sourceFiles": 0, "unsupportedFiles": 0, "supportedLanguages": []}
}
```

`relative_path` 统一反斜杠转正斜杠（Windows 路径一致性）。

### 5.2 失败与退出语义

`main()` 解析 `--repo` 必填参数；任何异常在进程边界被捕获，写 `SEARCH_ANALYSIS_FAILED: <exc>` 到 **stderr** 并返回退出码 1，成功时 stdout 只写一行紧凑 JSON（`ensure_ascii=False`、无空格分隔符）加换行。`sys.path.insert(0, <本目录>)` 保证能直接 `import source_surface`（而不是 `import entry`，那会劫持 stdout）。

### 5.3 与 Node 侧的握手

```mermaid
sequenceDiagram
    participant S as lib/search/analyzer.js
    participant P as search_index.py
    participant A as AnalysisService
    S->>P: spawn python search_index.py --repo <workspace>
    Note over S: env PYTHONIOENCODING=utf-8, PYTHONUTF8=1, CODEWIKI_NO_KEYRING=1, 默认超时 5000ms
    P->>P: source_exclude_patterns(repo)
    P->>A: _analyze_structure(repo, use_gitignore=True)
    P->>A: _analyze_call_graph(file_tree, repo)
    A-->>P: functions / relationships / call_graph
    P-->>S: stdout 一行检索 JSON
    Note over S: 校验 schemaVersion===1 且 components/calls 为数组，否则拒绝
    S->>P: 取消或超时 → terminateProcessTree(pid, graceMs 500)
    Note over S: 失败统一映射成 INDEX_NOT_READY / ABORTED
```

Node 侧的失败映射：非零退出 → `INDEX_NOT_READY: FSoft 分析退出码 N`；启动失败 → `INDEX_NOT_READY: 无法启动 FSoft 分析器`；结构校验失败 → `INDEX_NOT_READY: FSoft 分析结果无效`；取消 → `ABORTED`；`timeoutMs` 到点 → `INDEX_NOT_READY: FSoft 分析超过 ...ms`。stderr 只保留尾部 8000 字节用于诊断。

---

## 6. 模块协作与不可变约束

```mermaid
flowchart LR
    subgraph "同一进程（entry.py）"
        E["entry.py 协议守卫"]
        E --> SS2["source_surface"]
        E --> SM2["stage_map"]
        E --> RT["fsoft_runtime（增量适配）"]
        RT --> TC2["tree_coverage"]
    end
    subgraph "同一进程（search_index.py）"
        SI2["search_index.py"] --> SS3["source_surface"]
    end
    subgraph "共享事实"
        CJS["lib/engine/contract.js ENGINE_STAGES"]
        TESTS["test-engine-python-entry.mjs"]
    end
    SM2 -.->|"枚举必须一致，测试双向对账"| CJS
    TESTS -.-> SM2
```

维护这张图时需要注意的几条硬约束：

1. **`source_surface.py` 不能 import `entry.py`**（反之可以）。`entry.py` 的模块顶层有 stdout 劫持与 `subprocess.Popen` 编码补丁，任何直接或间接引入它的模块都会继承这两个副作用。
2. **`ENGINE_STAGES` 必须与 `lib/engine/contract.js` 完全一致**，改动任一侧都会让 `test-engine-python-entry.mjs` 立刻红。`entry.py` 里的 `CONTRACT_VERSION = 3` 同样必须与 `ENGINE_CONTRACT_VERSION` 同步。
3. **进度上限固定 90%**：FSoft 只覆盖契约前四段，`index` / `baseline` / `commit` 由 Node 侧收尾。
4. **所有探测型函数以「失败即降级」为契约**：`dangling_gitlink_patterns`、`_gitmodules_paths`、`adopt_unowned_files` 的 I/O 失败都返回空结果而不是抛出——这一层是优化与观测，不是编译前置条件。
5. **`source_exclude_patterns` 每次返回新列表**，调用方可以安全地 `extend` 而不污染他人。
6. **依赖分析的排除只作用于依赖分析的文件树**（`RepoAnalyzer` 的 `user_exclude_patterns`），不影响 git 变化集采集、`cw index` 基线与 docsDir 输出——账本语义不变，只是不再把账本当源码。

---

## 7. 运行时环境

本模块全部在 `tools/fsoft-engine/setup-env.sh` 搭出的**独立** venv 里运行（见 [fsoft-engine_update_record_and_packaging.md](fsoft-engine-update-record-and-packaging.md)）：

- 冻结清单以 `--no-deps` 落盘（正常解析必然 `ResolutionImpossible`），随附 `constraints.txt` 防止未钉死的间接依赖被升级跑偏；
- 引擎本体以 `-e` editable 方式装入，指向仓库内 vendor 的 `vendor/fsoft-codewiki`（含本仓库修复，见该目录 `FORK.md`）；
- `pip check` 反向验证依赖闭合，`entry.py` 的 `doctor` 动作在运行时复跑同一条检查（`_pip_check`），避免「装到一半的 venv 在生成中途才缺包崩掉」；
- 预下载 `tree-sitter-language-pack` 的 dart / go / javascript / lean / typescript / vue / zig grammar，使环境自包含（`.vue` / `.go` / `.dart` 仓库在离线机器上不会在图阶段抛 `GrammarUnavailableError`）；
- 三条流在入口处被钉成 UTF-8（`stdout`/`stderr` 用 `replace`，`stdin` 用 `strict`），并对 `subprocess.Popen` 的 text 模式打 UTF-8 默认编码补丁——否则非 ASCII 路径在 Windows 上会变成乱码仓库路径或 `AttributeError`。
