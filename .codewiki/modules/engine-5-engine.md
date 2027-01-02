---
title: engine_5_engine：原生引擎运行保障、产物采用门与作业持久化
type: module
source_files:
  - lib/engine/python/context_budget.py
  - lib/engine/python/fsoft_runtime.py
  - lib/engine/python/leaf_progress_guard.py
  - lib/engine/python/search_index.py
  - lib/engine/python/source_surface.py
  - lib/engine/python/stage_map.py
  - lib/engine/python/tree_coverage.py
  - lib/engine/quality-gate.js
  - lib/engine/techdocs.js
  - lib/engine/wiki-links.js
  - lib/engine/workspace-snapshot.js
  - lib/git-paths.js
  - lib/job-logs.js
  - lib/job-store.js
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/engine_5/engine_5_engine.md
---
# engine_5_engine：原生引擎运行保障、产物采用门与作业持久化

`engine_5_engine` 是 `@ikliml666/dsh-codewiki`（见 `package.json` 的插件描述与 `files` 打包清单）中承上启下的核心保障层。它不负责启动协议入口，也不负责检索分析（这两部分分别见 [engine_4](engine-4.md) 与 [search](search.md)），而是围绕「让上游 FSoft/CodeWiki 原生引擎稳定产出、把产物安全地转换成 `.codewiki/` 里的可追溯 Wiki、并在多宿主进程之间可靠记账」提供四组能力：

1. **Python 侧增量续跑与运行护栏**：冻结执行计划跨任务续跑、叶子级无净进展熔断、会话上下文预算裁剪、模块树未归属文件补挂、源码分析面排除、五段→八段进度映射。
2. **产物采用门（Quality Gate）**：在原生 docs 树写进 `.codewiki/` 之前，把「产物自洽、文章格式契约、已提交基线可推进性」合成为机读裁决（`defect` / `degradation` / `stale`），并渲染带可回溯 frontmatter 的 Wiki 文章、重写跨页链接。
3. **仓库外站点与工作区快照**：把上游 TechDocs 站点回读进写集统一回滚；用独立 `GIT_INDEX_FILE` 将未提交改动合成不挂 ref 的临时 commit，让引擎能记账。
4. **Git 路径与作业持久化**：git 八进制路径解码与 POSIX 归一、任务 NDJSON 落盘日志、跨实例 `jobs.json` 原子读写与原生通道重放裁决。

模块内 14 个源文件按职责可分为四大子模块，详细组件说明见下文子模块页面。

## 架构总览

```mermaid
flowchart TB
  subgraph PY["Python 运行时保障层 (lib/engine/python/*.py)"]
    SS["source_surface.py<br/>源码排除清单"]
    SI["search_index.py<br/>独立检索分析入口"]
    TM["stage_map.py<br/>五段→八段进度映射"]
    TC["tree_coverage.py<br/>未归属文件补挂"]
    FR["fsoft_runtime.py<br/>冻结计划跨任务断点 + 叶子进度账本"]
    LPG["leaf_progress_guard.py<br/>叶子无净进展熔断"]
    CB["context_budget.py<br/>ProcessHistory 历史裁剪"]
  end

  subgraph GATE["Node 采用门与产物加工 (lib/engine/*.js)"]
    WL["wiki-links.js<br/>跨页链接扫描规则"]
    QG["quality-gate.js<br/>三类问题裁决 + 文章渲染"]
    WS["workspace-snapshot.js<br/>未提交工作区快照"]
    TD["techdocs.js<br/>TechDocs 站点回读"]
  end

  subgraph STORE["Git 路径与作业持久化"]
    GP["lib/git-paths.js<br/>路径解码 / 归一 / addWikiPaths"]
    JL["lib/job-logs.js<br/>NDJSON 任务日志"]
    JS["lib/job-store.js<br/>jobs.json 原子存储与重放"]
  end

  ENTRY["lib/engine/python/entry.py<br/>协议入口"] --> FR
  FR --> LPG
  FR --> TC
  FR --> CB
  FR --> TM
  SS --> SI
  FR --> QG
  QG --> WL
  WS --> QG
  TD --> QG
  QG --> APPLY["applyNativeOutput 落地器<br/>engine_apply_plan.md"]
  GP --> QG
  GP --> APPLY
  JL --> HOST["Extension_UI 主机控制器"]
  JS --> HOST
```

## 与上下游模块的关系

| 上游 / 下游模块 | 交互点 |
| --- | --- |
| [engine_4_entry_protocol](engine-4-entry-protocol.md) | `entry.py` 的 `_ProtocolOnly` 把 stdout 独占给协议帧；`source_surface.py` 将排除清单从入口解耦，使探针可安全 import。 |
| [engine_4_output_validation](engine-4-output-validation.md) | `quality-gate.js` 复用 `validateOutput`、`bodyLength`、`pageAliases`，在其之上补格式契约与基线裁决；`stage_map.py` 镜像其 `ENGINE_STAGES`。 |
| [engine_article_governance](engine-article-governance.md) | `quality-gate.js` 调用 `inspectArticle` / `repairFences` / `parseFrontmatter` / `stripCode`，共用 `NATIVE_ARTICLE_OPTS`。 |
| [engine_apply_plan](engine-apply-plan.md) | 采用门产出的 `rendered`、`articles`、`blockers`、`baselineEligible` 交由 `applyNativeOutput` 执行写盘、索引、基线推进与自动提交；`techdocs.captureSite` 的结果作为 `extraFiles` 进入同一事务。 |
| [search](search.md) | `search_index.py` 独立输出检索 JSON，与 [fsoft-engine_search](fsoft-engine-search.md) 的 `WorkspaceIndex` 各自服务不同调用场景。 |
| [Extension_UI 主机控制器](index-js.md) | 消费 `job-store.js` 的幂等/所有权/重放裁决与 `job-logs.js` 的持久化日志，并通过 `appendLog` 写入观测事件。 |

## 端到端数据流

```mermaid
sequenceDiagram
  participant Host as 宿主 / JobService
  participant Entry as entry.py 协议入口
  participant Runtime as fsoft_runtime.py 增量适配器
  participant Guard as leaf_progress_guard.py
  participant Gate as quality-gate.js
  participant Apply as apply-plan.js 落地器

  Host->>Entry: 启动原生编译 / 增量轮
  Entry->>Runtime: install_incremental_adapters(resume)
  Runtime->>Runtime: _load_saved_plan 校验 graph_hash / base_commit
  alt 断点匹配
    Runtime->>Runtime: _restore_base + _apply_done_overlay 水合现场
  else 首轮 / 不匹配
    Runtime->>Runtime: _plan 冻结计划 + _snapshot_base 快照
  end
  Runtime->>Guard: install_runtime(no_progress_limit)
  loop 每片叶子
    Guard->>Guard: str_replace_editor 后检查文件状态签名
    Guard-->>Runtime: LeafProgressTripped 或正常完成
    Runtime->>Runtime: _run_leaf_once 成功则追加 progress.jsonl
  end
  Entry-->>Gate: 交回 docsDir / metadata / module_tree
  Gate->>Gate: validateOutput → renderArticle → checkRendered → assessBaseline
  Gate-->>Apply: GateReport (defects / degradations / stale / rendered)
  Apply->>Apply: 写盘 → cw index → cw meta update → 自动提交
```

## 核心设计原则

- **分类而非放宽**：质量门严格区分 `defect`（引擎产物缺陷）、`degradation`（能力降级，如 `empty-module-tree`、`no-source-evidence`）、`stale`（既有 Wiki 陈旧），只有三类皆空才判 `done`；分类只改变「谁来修」，不改变闸门强度。
- **失败可追溯、可续跑**：断点仓库固定于 `<repo>/.codewiki/temp/dsh-leaf-checkpoint/`，而**不是**按 `job.id` 变化的 `%TEMP%/dsh-codewiki-native-<jobId>`；失败的叶子不写进度、回滚半成品并保留失败 `CallCost`，下一轮只重试未完成的叶子。
- **BaseException 穿透**：`LeafProgressTripped` 刻意继承 `BaseException` 而非 `Exception`，以穿过 pydantic-ai 工具循环与引擎里大量 `except Exception`，抵达 `fsoft_runtime._run_leaf_once` 的显式捕获。
- **fail-closed 幂等**：`jobs.json` 损坏或不可读时禁止断言「没有活动任务」，`.corrupt` 标记文件会持续阻止 fail-open；取消是终态，任何快照重放都不得复活它。
- **正文一字不动**：`renderArticle` 只剥 BOM 并按 `pageMap` 改写跨页链接路径，不裁剪 H1、不补章节；`fsoft_page` 字段保证可逐字回溯引擎原始页。

---

## 子模块一：Python 增量续跑与运行护栏

### 1.1 `fsoft_runtime.py`：冻结计划跨任务断点

**问题背景**：每个新任务有不同的 `job.id`，对应不同的临时 `docsDir`（`%TEMP%/dsh-codewiki-native-<jobId>`）。把 `dsh_leaf_plan.json` 和进度放在那里，下一轮目录已换、断点永远读不到；再叠加上游 partial 末尾的清理，结果每轮都从头重算 Step 0–4、重写同一批文章。

**持久化协议**：断点仓库固定在 `<repo>/.codewiki/temp/dsh-leaf-checkpoint/`（`temp/` 非白名单文件由 `isStateDocPath` 排除，不进 git、不入 cw 索引），`ADAPTER_VERSION = 7`：

| 路径 | 内容 |
| --- | --- |
| `plan.json` | 首轮 `_plan`（Step 0–4）冻结的执行计划 + 源码图指纹 `graph_hash` + 基线 commit `base_commit` + 基线页面列表 `base_pages` + `version` |
| `progress.jsonl` | 每完成一片叶子**立刻追加一行**（`key`、`delta`、`changed_rel`、`removed_rel`） |
| `base/` | `_plan` 之前的基线产物快照（`.md`、`module_tree.json`、`metadata.json`、`first_module_tree.json`、`temp/reference_index.json`、`temp/artifact_index.json`、`temp/dependency_graphs/*.json`） |
| `pages/` | 已完成叶子后的**增量成果副本**（新增/修改的 `.md`，删除以墓碑形式记录） |

**续跑三条件**（全部满足才续跑，否则 `clear_store` 走干净首轮）：`resume` 开启且存在 `plan.json`；`graph_hash` 与 `_graph_fingerprint(new_graph)` 一致；`base_commit` 与 `_baseline_commit` 一致。`_baseline_commit` 读 `_meta.yaml` 的 `last_compiled_commit`（只在整轮 done 时推进），而**不用 git HEAD**——partial 轮也会自动提交产物令 HEAD 前移，拿 HEAD 比对会误判「基线变了」而清掉本可续跑的断点；读不到时才回退 `_head_commit`。

**关键组件与职责**：

- `_store_lock(repo_path)` / `_try_store_lock(repo_path)`：跨进程文件锁，锁文件位于 `.codewiki/temp/dsh-leaf-checkpoint.lock`（在 checkpoint 目录**外面**，防止 `clear_store(rmtree)` 删掉锁 inode）。Windows 用 `msvcrt.locking`，POSIX 用 `fcntl.flock`；`_try_store_lock` 为非阻塞版本，已有其他进程操作断点时立即返回 `False`，本轮独立执行不碰共享断点。
- `_load_saved_plan(...)`：在短锁内校验版本/哈希/基线，调用 `_restore_base` 把 `docsDir` 的 `.md` 清回基线，再用 `_apply_done_overlay` 精确叠加已完成叶子的改动（含删页与 `module_tree.json` / `metadata.json` 恢复），返回 `(plan, skip_pages, effective_old_graph_path)`。
- `_apply_done_overlay(...)`：按 `progress.jsonl` 去重 `key` 后汇总 `done_changed` / `done_removed`；清掉半成品新页、还原被中断动过的基线页、铺回 `pages/` 中账本已记录的页，并清除 `pages/` 中未记账的孤儿页与空目录。
- `_emit_leaf_progress(store, state)`：完成数按 `active 叶子集合 ∩ 账本 key` 去重计算，输出 `DSH leaf progress: %d/%d (%s) pages=%d` 日志；`entry._DetailHandler` 据此刷新心跳帧百分比，避免默认「相对基线路径改动数」饱和在文档总数上。
- `_atomic_write_json` / `_append_jsonl`：临时文件 + `fsync` + `os.replace`，保证断点本身不会半写。
- `_replay_progress` / `_merge_delta`：把 `progress.jsonl` 的 `_RECORD_LISTS`（`calls`、`verdicts`、`pages_written`、`pages_removed`、`write_set_violations`、`detector_notes`、`errors`）与 `write_sets` 合并回 `IncrementalUpdater.record`。
- `_run_leaf_once`：记录叶片执行前后的 `.md` 哈希与 record 切片；若捕获 `_leaf_guard.LeafProgressTripped` 或 delta 中存在失败调用，则回滚 record 与磁盘改动（优先从 `pages/` 再 `base/` 恢复），补一条带 `LeafProgressTripped: ...` 错误的 `CallCost` 并追加 `record.errors`，返回 `None`（**不写断点**）；成功时返回 `{delta, changed_rel, removed_rel}`。
- `_delta_has_limit_error(delta)`：遍历 `delta["calls"]` 的 `error`，以 `_is_limit_error_text` 识别 `UsageLimitExceeded` / `request would exceed` / `request_limit` / `request limit ... exceed`。当前包装策略是撞 `request_limit` **只跑一次、绝不扩容预算整叶重跑**（×2/×4 重跑会把上下文重复烧 3–7 遍），保留失败 `CallCost` 如实报 `partial`，让下一轮断点续跑只重试该叶。
- `install_incremental_adapters(resume, repo_path)`：包装 `IncrementalUpdater.run`，注入 `plan` / `skip_pages`；首轮对冻结计划调用 `adopt_unowned_files` 补挂未归属文件；仅当 `active_keys ⊆ done_keys` 时才 `clear_store`，否则保留断点供下次续跑。通过 `contextvars`（`_CURRENT_STORE`、`_CURRENT_LEAF_KEYS`）向叶片包装传递上下文。
- `_install_progress_tap()`：包装 `LeafAgentRunner.run`，用 `_CURRENT_STORE` 判断是否有断点仓库。无断点仓库（非增量轮）时仍显式捕获 `LeafProgressTripped`，记失败 `CallCost` 与 `error`，避免异常穿出撕掉协议流。成功后原子更新 `pages/` 并追加 `progress.jsonl`。

```mermaid
flowchart LR
  A["install_incremental_adapters"] --> B{"_load_saved_plan<br/>resume + graph_hash + base_commit"}
  B -->|匹配| C["_restore_base + _apply_done_overlay<br/>_replay_progress_into"]
  B -->|不匹配| D["clear_store → _plan → adopt_unowned_files<br/>_snapshot_base → _atomic_write_json(plan.json)"]
  C --> E["orig_run(plan, skip_pages)"]
  D --> E
  E --> F["_install_progress_tap / _run_leaf_once"]
  F -->|成功| G["copy pages/ + _append_jsonl(progress.jsonl)"]
  F -->|失败| H["回滚 record + 磁盘<br/>保留失败 CallCost，不写进度"]
  G --> I{"active_keys ⊆ done_keys?"}
  H --> I
  I -->|是| J["clear_store"]
  I -->|否| K["保留断点供下轮续跑"]
```

### 1.2 `leaf_progress_guard.py`：叶子级无净进展熔断

**问题背景**：真机 `job-mycwjj39-1` 中，`cordis.patch.yml.md` 一个叶子执行 41 次 `undo_edit` + 537 次 `str_replace`，文件哈希在 7 个状态间来回振荡（两个状态各出现 7 次），`agent.run` 共 444 次请求未触及 `request_limit=500`，额度被烧到 666 次才被手动取消。`request_limit` 是单次 `agent.run` 预算、`doc_guard` 只在页面缺失时提醒、`fsoft_runtime._run_leaf_once` 只在叶子结束后检查——都拦不住叶子内部转圈。

**核心组件**：

- `LeafProgressState(paths, no_progress_limit)`：按写集文件分别记状态签名。
  - `_file_state(path)`：文件内容的 SHA1，或 `FileNotFoundError` 记为 `'absent'`（删除也是一种状态）；其他 IO 错误照常上抛，不掩盖真实故障。
  - `signature()`：按路径排序的 `(路径, 状态)` 元组，`note_initial()` 记下初始签名。
  - `on_write(command, target_path, label)`：每次写命令后调用，写命令集合 `_WRITE_COMMANDS = {"create", "str_replace", "insert", "undo_edit"}`。若 `sig == last_signature` 直接返回空串（写失败、被写集拒绝、`old_str` 不匹配或并发调用中另一笔已写成同一结果，**不计入任何判据**）。三条熔断判据任一命中即返回原因：
    1. 连续 `no_progress_limit` 次写操作后整体签名仍是 `seen_signatures` 中的旧签名（A→B→A→B 振荡，从第二次回到旧状态起累计）；
    2. 同一文件累计 `undo_edit` ≥ `no_progress_limit`；
    3. 同一文件累计 `create` ≥ `DEFAULT_CREATE_LIMIT`（3），防止反复删除后重建。
- `LeafProgressTripped(BaseException)`：刻意非 `Exception` 子类——pydantic-ai 只把 `Exception` 类工具错误转成重试提示，引擎里大量 `except Exception` 会把叶子失败吞成 no-op；只有 `BaseException` 能穿透到 `fsoft_runtime._run_leaf_once`。
- `set_limit(limit)` / `install(no_progress_limit)`：`0` 表示关闭；`install` 调用 `_wrap_tool()` 包装 `codewiki.src.be.agent_tools.str_replace_editor.str_replace_editor_tool.function_schema.function`（共享 Tool 对象，改一次对所有导入点生效；签名非 `async + takes_ctx` 时抛 `RuntimeError` 拒绝静默继续）。守卫仅在 `_CURRENT_LEAF` 存在、命令属于 `_WRITE_COMMANDS` 且 `ctx.deps.allowed_write_paths` 非空（增量编辑代理的写集）时激活。
- `current_state()` / `is_suppressed()`：读取当前 `ContextVar`（`_CURRENT_LEAF`、`_SUPPRESSED`）。
- `install_runtime(no_progress_limit)`：`entry.py` 在 `action_generate` 中调用，依次 `install` + `_wrap_update_agent` + `_wrap_stale_scan`。`_wrap_update_agent` 在 `PydanticAIBackend.run_update_agent` 外层按 `deps.allowed_write_paths` 建立作用域（全量生成与模块重写走 `run_module_agent`，不经过此处）；`_wrap_stale_scan` 在 Step 6.2 `StaleScanner._fix` 期间置 `_SUPPRESSED = True`，因为该路径只 `except Exception`，若放任 `LeafProgressTripped` 穿出会撕掉协议流。

```mermaid
flowchart TD
  A["run_update_agent (deps.allowed_write_paths 非空)"] --> B["begin_leaf(paths, limit)<br/>note_initial()"]
  B --> C["str_replace_editor 写命令"]
  C --> D["state.on_write(command, target)"]
  D --> E{"sig == last_signature?"}
  E -->|是：无状态变化| F["不计数，正常返回"]
  E -->|否| G{"undo_edit ≥ limit<br/>或 create ≥ 3<br/>或回到旧签名 ≥ limit?"}
  G -->|是| H["raise LeafProgressTripped<br/>(BaseException)"]
  G -->|否| I["更新 seen_signatures / last_signature<br/>正常返回"]
  H --> J["穿透 pydantic-ai 与 except Exception<br/>→ _run_leaf_once 显式捕获"]
  J --> K["回滚半成品 + 失败 CallCost + 不写断点"]
  B --> L["end_leaf(token) finally"]
```

### 1.3 `context_budget.py`：单叶会话历史预算控制

**目标**：只改外发历史，不动文件内容、不让模型丢当前工作锚点。基于 pydantic-ai 的 `ProcessHistory`，每个叶子 / 子模块代理各自 `agent.run` 独立会话，`run_until_doc_written` 的提醒轮也走这里裁剪。**原位替换**消息而不删整条消息，保留 `ToolCallPart` 与 `ToolReturnPart` 的 `tool_call_id` 配对，避免 OpenAI 兼容上游报配对错误。

**环境变量与默认值**（均由 `_env_int` 读取，允许压测与回滚，非负钳制）：

| 常量 | 环境变量 | 默认值 | 用途 |
| --- | --- | --- | --- |
| `KEEP_RECENT_MESSAGES` | `DSH_CW_KEEP_RECENT_MSGS` | 10 | 最近完整保留的消息数 |
| `KEEP_TOOL_RETURN_CHARS` | `DSH_CW_TOOL_RETURN_KEEP_CHARS` | 12000 | 旧工具返回保留字符上限 |
| `KEEP_TOOL_ARGS_CHARS` | `DSH_CW_TOOL_ARGS_KEEP_CHARS` | 8000 | 旧工具参数保留字符上限 |
| `MAX_HISTORY_TOKENS` | `DSH_CW_MAX_HISTORY_TOKENS` | 90000 | 触发第二轮压缩的预算水位 |
| `TARGET_HISTORY_TOKENS` | `DSH_CW_TARGET_HISTORY_TOKENS` | 55000 | 压缩目标水位 |

`estimate_tokens(text)` 使用 `CHARS_PER_TOKEN = 3.0` 粗估 token：`int(len(text) / 3.0) + 1`。

**`trim_history(messages, ...)` 两轮裁剪**（返回新列表，不修改原对象引用）：

1. **第一轮（原位瘦身）**：对 `i ∈ [1, cutoff)` 的消息，将超长的 `tool-return` 替换为摘要——`view` / `read_code_components` 类用 `_shrink_view_return` 保留行数、字符数与开头 800 字符预览并提示按行段小范围重读；其余保留开头 600 字符并附总长度。超长 `tool-call` 通过 `_compress_str_replace_args` / `_shrink_arg_dict` 处理：对名称含 `str_replace` / `edit` / `write` 的工具，只省略已落盘的 `file_text` / `new_str` / `content`（保留前 400 字符与长度说明），保留 `old_str` / `path` / `command` 作为定位锚点，避免模型反复重读整页。
2. **第二轮（总预算水位控制）**：若 `total_tokens() > max_tokens`，保护首条任务 prompt 与最后 `max(2, keep_recent)` 条，从最老的非首条起按 `tighter_chars ∈ (4000, 1500, 500)` 逐级收紧 `tool-return` 与 `tool-call`；工具参数若无法按字段压缩，则把非标量字段替换成 `<N chars omitted>` 占位。

`_replace_in_part` 用 `dataclasses.replace` 做不可变替换，失败时保守返回原对象；`history_capabilities()` 导入 `pydantic_ai.capabilities.ProcessHistory` 并返回 `[ProcessHistory(trim_history)]`，导入失败记 warning 并返回 `[]`（禁用裁剪而不打断编译）。

### 1.4 `source_surface.py`：源码分析面的唯一排除清单

**为什么单独成模块**：原先这套规则长在 `entry.py` 里，而 `entry.py` 在模块顶层就把 `sys.stdout` 替换成只允许协议帧的 `_ProtocolOnly`。任何 `from entry import source_exclude_patterns` 的探针脚本在 import 瞬间 stdout 就被改道，表现为「构建没有输出 JSON」。拆分后协议守卫只作用于真正的入口。

- `WIKI_PRODUCT_PATTERNS = (".codewiki", "CodeWiki.md")`：每轮编译都会改写，不能当源码。
- `VENDOR_PATTERNS = ("vendor",)`：仓库内 vendor 的第三方源码 tracked 且不是 gitlink，`use_gitignore=True` 与孤立 gitlink 排除都盖不住；分析它们会把依赖误当架构、稀释聚类与叶子判定、吃光预算。
- `_gitmodules_paths(repo_path)`：读 `.gitmodules` 中 `path = ...` 行的路径集合，缺失/不可读返回空集。
- `dangling_gitlink_patterns(repo_path)`：`git -C <repo> ls-files --stage -z`（30s 超时）筛出 `160000 ` 开头的 gitlink，排除已在 `.gitmodules` 登记者。背景：0.16.3 那次 `.probe-fsoft/src` 孤立 gitlink（18MB / 186 文件）进入分析面，导致 45 分钟引擎超时、整轮零产出；正规 submodule 不排除。读不到索引时返回空列表——排除是优化，绝不能成为编译前置条件。
- `source_exclude_patterns(repo_path=None)`：返回**新列表**（避免调用方合并 default/user 时互相污染），含 wiki 产物与 vendor 模式；给了 `repo_path` 时再追加孤立 gitlink。

### 1.5 `search_index.py`：独立检索分析入口

`main()` 解析 `--repo` 必填参数，调用 `analyze(repo)`：用 `AnalysisService._analyze_structure`（`include_patterns=None`、`exclude_patterns=source_exclude_patterns(repo)`、`use_gitignore=True`）得到 `file_tree`，再 `_analyze_call_graph` 得到 `functions` / `relationships`，输出 `schemaVersion: 1` 的紧凑 JSON 到 stdout（组件字段 `id, name, component_type, relative_path, start_line, end_line, language`；关系字段 `caller, callee, call_line, is_resolved`；`coverage` 含 `sourceFiles` / `unsupportedFiles` / `supportedLanguages`）。`relative_path` 统一替换 `\\` 为 `/`。异常在进程边界转成 stderr `SEARCH_ANALYSIS_FAILED: <exc>` 与退出码 1，**不进入 Wiki 生成管线**。

### 1.6 `stage_map.py`：FSoft 五段进度 → 引擎八段契约映射

纯函数、无副作用，是 Node 与 Python 唯一共享的枚举口径，由 `test-engine-python-entry.mjs` 与 `lib/engine/contract.js` 的 `ENGINE_STAGES` 双向对账。`ENGINE_STAGES = ["env", "graph", "cluster", "articles", "proofread", "validate", "index", "baseline", "commit"]`；FSoft 只覆盖前四段（1→`graph` 权重 0.40、2→`cluster` 0.20、3→`articles` 0.30、4/5→`validate` 各 0.05），`FSOFT_PROGRESS_CEILING = 90`（留 10% 给 Node 侧索引/提交，避免假完成）。

- `map_stage(fsoft_stage)`：未知阶段归 `DEFAULT_ENGINE_STAGE = "articles"`，进度上报是旁路，绝不因版本差异打断编译。
- `percent_of(fsoft_stage, stage_progress)`：与 FSoft `ProgressTracker.get_overall_progress` 同构但无需 tracker 实例，夹紧输入并乘 90%。
- `is_incremental(description)` / `articles_percent(written, total)`：增量轮复用 `start_stage(2, "Incremental Update")` 槽位，按 description 而非阶段号识别并映射到 `articles` 的 3 号槽位区间；因为 FSoft 在 `verbose=False` 时阶段内 `update_stage` 全被门控为 0，真实已写篇数才是长跑唯一进度事实。

### 1.7 `tree_coverage.py`：补齐 module_tree 未收录文件的叶子归属

上游 `validate_module_file_coverage` 要求依赖图每个文件都被某个叶子认领，但 Step 2 `repair_tree` 只处理**本轮 diff.added** 的组件，历史上漏掉的文件会每轮增量都抛 `Invalid module file coverage: missing=[...]` 且不自愈。

- `file_owner(tree, components, relative_path)`：通过 `module_file_owners` 返回认领该文件的叶子路径（斜杠分隔），无人认领返回 `None`。
- `adopt_unowned_files(tree, components, opts)`：计算 `expected - owned`，对每个缺失文件按上游规则补挂——`compute_valid_leaf_types` + `filter_leaf_nodes` 找可归属组件，`route_by_rules` 依次按同文件 → 同目录 → 邻居多数 → `_nearest_leaf`（目录最近邻，`_shared_prefix` 最大、文件数最少、路径字典序）决策；只登记组件到最近叶子，不改任何已写页面，校验仍由上游执行。空树（整仓单页模式）直接不动。

---

## 子模块二：产物采用门与文章渲染

### 2.1 `quality-gate.js`：三类问题裁决 + 基线可推进性

位于引擎交回 docs 树之后、写进 `.codewiki/` 与 `CodeWiki.md` 之前，把三件事合成一个可机读裁决：① 复用 `output.validateOutput` 检查产物自洽；② 渲染成真正文章后走 `article-contract.inspectArticle`（frontmatter 唯一闭合 / 围栏 / 死链 / `source_files` 证据 / 类型与位置匹配）；③ 产物对应 commit 必须是已提交 HEAD 且 `.codewiki/_meta.yaml` 基线已入库。

**三类问题**（`GATE_VERSION = 1`，机读类别集合稳定、只允许追加）：

| 类别 | 含义 | 处置 |
| --- | --- | --- |
| `defect`（`GATE_DEFECT_KINDS`） | 引擎产物自身问题：`missing-docs-dir`、`missing-metadata`、`missing-module-tree`、`bad-json`、`entry-missing`、`empty-body`、`article-missing`、`unmapped-page`、`source-missing`、`dead-link`、`article-contract`、`commit-mismatch`、`uncommitted-input` | 不算完整成功，坏页 `action='skip'` |
| `degradation`（`GATE_DEGRADATION_KINDS`） | 产物可用但证据不足：`empty-module-tree`、`no-source-evidence`、`missing-section`、`empty-section-optional` | 可以入库，但增量 ownership 不可信，**不得推进基线** |
| `stale`（`GATE_STALE_KINDS`） | 既有 Wiki 陈旧：`baseline-behind-head`、`baseline-uncommitted`、`baseline-absent` | 如实报告；仅 `baseline-uncommitted` 阻止推进（不可逆记账错误） |

终态严格：**三类皆空才是 `done`**，`baselineEligible` 仅当 `outcome === 'done'`。

**Git 只读助手与基线裁决**：

- `git(repoRoot, args)`：`execFileSync('git', ...)` 封装，失败返回 `null`。
- `parseMetaCommit`：把 `last_compiled_commit: null` / `~` 归一为 `null`，避免字面量 `"null"` 被当真实基线。
- `readCommittedBaseline({ repoRoot, relPath })`：读 `git show HEAD:<rel>` **已提交**基线并比对工作区文件，区分 `git-head` / `worktree-only` / `absent`、`dirty` 标志；工作区有而 HEAD 没有的基线绝不认可（异步自动提交存在「已写入、未提交」窗口，把它当基线等于宣布未提交产物已消化）。
- `isWikiOnly`：`WIKI_PATHS = ['.codewiki/', 'CodeWiki.md']`，`sameSourceTree` 用 `git diff --name-only --no-renames` 判断 artifactCommit 与 HEAD 的差异是否全为 wiki 路径。
- `uncommittedSourceChanges`：`git -c core.quotepath=false status --porcelain --untracked-files=all`，剔除 wiki 自身路径，返回非 wiki 未提交清单。
- `assessBaseline({...})`：处理 `consumedInputCommit`（工作区快照 commit）、`inputCommit`（编译起点 HEAD）、`allowLateChanges`（编译期间 HEAD 前进且源码树等价时基线只推进到已提交起点），区分 `missing-metadata` / `commit-mismatch` / `uncommitted-input` 与 `baseline-*` 陈旧状态，返回 `{ok, headCommit, artifactCommit, defects, stale, writable, consumedInput, lateChanges}`。

**文章渲染与链接重写**：

- `yamlScalar(value)`：YAML 安全序列化。仅在不安全时加双引号（首尾空格、控制字符、换行、反斜杠、`: `、结尾 `:`、空格+`#`、`#` 开头、`YAML_UNSAFE_HEAD`、`YAML_RESERVED` 如 `true`/`null`/`yes`、`YAML_NUMBER`），利用「YAML 1.2 是 JSON 超集」以 `JSON.stringify` 正确转义，避免 serde_yaml 把 `title: 核心: 引擎` 解析成嵌套映射导致 `cw index` 退出码 0 却索引 0 篇。
- `titleOf(bodyText, fallback)`：从正文 H1 提取 frontmatter title。
- `rewritePageLinks(text, pageMap, articleWikiPath, sourcePath, { dropUnresolved })`：跨页链接从引擎原始页名（如 `agent_runtime.md`）改写为落地 wiki 路径（`agent-runtime.md`），真机 420 条内部链接曾因此有 412 条失效。要点：`stripCode` 等长屏蔽代码块/行内代码后再用 `wiki-links.scanPageLinks` 扫描（同一份扫描规则）；解析基准用 `sourceDir`（引擎源页目录）而非落地目录，因落地页被拍平到 `.codewiki/modules/` 单层；`pageMap` 覆盖 `README.md` / `overview.md` → `CodeWiki.md` 与 `output.pageAliases`；未命中的 `.md` 链接在 `dropUnresolved: true` 时降级为纯文字（引擎编造页名仍由 `output.js` 的 `dead-link` 如实上报）；只替换 `](href)` 段，保留 `[文字]`，倒序应用编辑偏移。
- `renderArticle({ article, body, pageMap })`：剥 BOM + 改写链接，合成 `title` / `type` / `source_files`（空则显式 `[]`）/ `tags: []` / `generated_by: fsoft-native` / `fsoft_page` frontmatter，结束标记 `---` 后**不插空行**（保证正文逐字可比对）。正文其余部分一字不动。
- `checkRendered`：调用 `inspectArticle(content, {...NATIVE_ARTICLE_OPTS, allowedLinks})`，再剥掉合成 frontmatter 用 `bodyLength(pageBody) === 0` 兜住空壳页（否则 8 行 frontmatter 会被误算成正文）。

**`gateNativeOutput(...)` 主流程**：

1. `validateOutput` 产出 `problems`；`empty-module-tree` 归 `degradation`，`article-missing` / `unmapped-page` 与已登记 defect 归 `defect`，未登记新类别兜底报 `article-contract`（不允许静默吞掉）。
2. 入口页（`mapped.entry`）必须可读、正文非空、围栏平衡，否则 `entry-missing` / `empty-body` / `article-contract` 且 `writable = false`。
3. 构造 `pageMap`（含 `README.md`/`overview.md` 根别名与 `pageAliases`）与 `allowedLinks`，逐篇 `repairFences` 就地修复未闭合围栏，再 `renderArticle` → `checkRendered`；defect 级 issue 令该页 `action='skip'`，warning 级归 `degradation`；`sourceFiles` 为空记 `no-source-evidence`。`rendered` 收**全部页**的渲染结果（含缺陷页，以便规范化轮让库与当前渲染规则对齐）。
4. `assessBaseline` 用 `collected.json.metadata.generation_info.commit_id` 做基线裁决。
5. 合成 `blocking = defects + degradations + (baseline-uncommitted)`，得出 `outcome`、`baselineEligible`，返回可 JSON 序列化的 `GateReport`。
6. `toContractBlockers(report)`：把 gate blockers 映射到 `contract.js` 的 `BLOCKER_KINDS`（未登记一律归 `quality-gate`，原 kind 保留在 detail 前缀中）；`toQualityIssues(report)`：把 degradations、defects 与 `baseline-uncommitted` 翻成 update-record 的 `qualityIssues`，确保 `judgeOutcome` 与 gate 两条判定路径同样严格。

```mermaid
flowchart TB
  A["validateOutput (output.js)"] --> B{"problems 分流"}
  B -->|empty-module-tree| C["degradation"]
  B -->|其余已登记| D["defect"]
  B -->|未登记新类| E["article-contract defect"]
  F["overview 入口检查"] --> G["writable"]
  H["pageMap: 原始页名→落地路径<br/>README/overview→CodeWiki.md<br/>+ pageAliases"] --> I["repairFences → renderArticle"]
  I --> J["checkRendered: inspectArticle + 空正文兜底"]
  J -->|error| D
  J -->|warning| C
  J -->|sourceFiles 空| C2["no-source-evidence degradation"]
  K["assessBaseline:<br/>readCommittedBaseline + uncommittedSourceChanges<br/>+ consumedInput / allowLateChanges"] --> L["baseline defects / stale"]
  C --> M["blocking → outcome / baselineEligible"]
  C2 --> M
  D --> M
  E --> M
  G --> M
  L --> M
  M --> N["GateReport → applyNativeOutput<br/>toContractBlockers / toQualityIssues"]
```

### 2.2 `wiki-links.js`：一份扫描规则，三处消费方共用

原先 `article-contract.js`、`proofread.js`、`quality-gate.js` 各写一个正则并发生分叉（贪婪版把 `x.md.y.md` 整段当目标，惰性版取第一个 `.md`），导致「门判死链、改写器却认不出」。现在统一由 `LINK_RE = /\[([^\]\n]*)\]\(([^)\s]+?\.md)(#[^)\s]*)?\)/g` 定义：目标是**第一个** `.md` 结尾的那段（惰性），锚点 `#...` 单独捕获。

- `scanPageLinks(text)`：返回 `{index, whole, label, target, anchor}` 数组，`index`/`whole` 供原文原位替换（调用方先 `stripCode` 保证偏移一致），只管语法不管语境。
- `isExternalTarget(target)`：`/^[a-z][a-z0-9+.-]*:/i`，识别 `https:` / `mailto:` 等外部协议，这类不参与页面内解析。

### 2.3 `workspace-snapshot.js`：未提交改动的临时消费基线

**问题**：FSoft 只从 `<old_commit>..<new_commit>` 取 diff，未提交改动不进 update_record；`change-set.collect` 只能记账到 `state.json` 的 `unconsumed`，文章写的是工作区内容、metadata 却指向 HEAD，下一轮增量拿 HEAD 当 `old_commit` 就会漏掉这些改动。

**做法**：用**独立 `GIT_INDEX_FILE`** 走 `read-tree <HEAD>` → `add -A -- .` → `write-tree` → `commit-tree <tree> -p <parent>`，得到含全部工作区改动的真实树对象（可由 `git rev-parse` / `cat-file` 校验），**不写任何 ref**。用户分支、HEAD、工作区与真实 index 一个字节都不动；但不挂 ref 意味着不能作为已提交基线推进（gc 后自然消失），质量门仍判 `partial`。

- `createWorkspaceSnapshot({ repoRoot, changeSet })`：`staged`/`unstaged`/`untracked` 全为 0 时不造快照；失败一律返回 `ok:false + error`，调用方退回「用 HEAD 记账」并记 note，绝不因快照失败让编译失败。
- `snapshotExists({ repoRoot, sha })`：`git cat-file -t <sha> === 'commit'`，给测试与排障用。
- `shortSha(sha)`：12 位前缀，供日志/note 显示。

### 2.4 `techdocs.js`：TechDocs 站点回读

上游 PR #155 的 `techdocs_generator.py` 用 `Path.write_text` 直接写站点到仓库外临时目录。若放任它写 `.codewiki/` 就等于开出第二条写盘通道——partial/failed 轮会留下半成品站点，且与文章不在同一份 pre-image 里、回滚收不走。因此 `captureSite` 把它读成写集项，经 `apply-plan` 的 `extraFiles` 与文章共用一次回滚、一个提交。

- `TECHDOCS_DIR = '.codewiki/_techdocs'`：首段以 `_` 开头是因为 `cw index` 递归 WalkDir `.codewiki/` 时只跳过相对路径以 `_` 开头的项，站点 `.md` 因此不进索引、也不会被 `findArticlesMissingFromIndex` 误报。站点是引擎原始产物的可浏览版本，不是过质量门与 slug 改写的模块页，两者不逐字相同。
- `captureSite({ siteDir, destDir })`：`walkFiles` 递归收集相对 POSIX 路径，仅收 utf8 文本（`content.includes('\uFFFD')` 视为二进制资源跳过并记入 `skipped`）；返回 `{files: [{rel, content}], captured, skipped}`。目录不存在时返回空 `files` 与一条 skipped 说明。

---

## 子模块三：Git 路径处理与作业持久化

### 3.1 `lib/git-paths.js`：铲平 git 路径输出的两层落差

- **落差一 `core.quotepath`**：非 ASCII 路径被 git 输出成 `"a/\344\270\255.md"`（八进制字节转义 + 双引号），按字面量比较白名单或 `startsWith('.codewiki/')` 会失配。
- **落差二按字节转义**：中文字符对应三个 `\NNN`，解开必须重拼 `Buffer` 再按 UTF-8 解码。
- `GIT_QUOTEPATH_OFF = ['-c', 'core.quotepath=false']` 与 `withQuotepathOff(args)`：新发起的 git 调用首选不再转义（幂等，不重复加参数）。
- `toPosix(p)`：路径归一到 POSIX 分隔符的**唯一实现**（此前在 apply-plan、manifest、mapping、native-state、output、quality-gate 六处各抄一份）；只换分隔符，不 trim、不去 `./`、不做 `path.posix.normalize`（上跳语义由调用方显式判定）。
- `decodeGitPath(p)` / `decodeGitPaths(list)`：仅对双引号包裹串解码，支持三位数八进制与 `SIMPLE_ESCAPES`（`\a \b \t \n \v \f \r \" \\`），不认识的转义保留反斜杠本体；非转义输入原样返回（幂等），代理对按 `codePointAt` 跳过低半区；解不开保守原样返回。兜住旧记录与外部传入清单。
- `addWikiPaths(run, roots)`：`git add -- .codewiki CodeWiki.md` 显式目录 pathspec 会遍历并检查被 ignore 的 `.codewiki/temp/`，命中即 exit 1 报废自动提交。改为 `ls-files -co --exclude-standard -z` 枚举非忽略文件分批（每批 50）精确 `git add --`，删除项用 `ls-files --deleted -z` 单独走 `git add -u --`（避免与 `present` 重叠报 `pathspec did not match`）。

### 3.2 `lib/job-logs.js`：引擎事件 NDJSON 落盘

日志此前只留在 `job.nativeLogs` 最近 20 条内存中，99 分钟编译只能查到最后 3 分钟，宿主重启或 `MAX_JOBS_KEPT` 截断后全部消失。现在一任务一文件写在仓库外 `DSH_CODEWIKI_LOG_DIR || os.tmpdir()/dsh-codewiki-logs`（放仓库外避免 `.codewiki/` 多出未跟踪文件把每轮工作区弄脏）。

- `logFileOf(jobId)`：`jobId` 非 `[\w.-]` 字符替换为 `_`。
- `appendLog(jobId, entry)`：统一 `{at, jobId, phase, kind, ...entry}` 单行 JSON；写失败返回 `false` 而不抛（观测不能打断编译，但调用方须把失败如实报出去）；超过 `MAX_LOG_BYTES`（`DSH_CODEWIKI_LOG_MAX_BYTES`，下限 64KB、默认 2MB）时丢掉前一半保留最近现场。
- `readLogTail(jobId, limit)`：读回最近 N 条（1..5000，默认 200），跳过坏行；`logStats(jobId)` 返回 `{path, bytes, updatedAt}`。

### 3.3 `lib/job-store.js`：跨实例作业存储与原生通道重放

从 `index.js` 抽出的可测持久化/协调层，只保留磁盘层、现场合并、原生通道重放三件事。硬不变量：

- **A**：`jobs.json` 永远「写临时同卷文件 + `fsync` + `rename`」替换，`RENAME_RETRY_MS = [10, 30, 60, 100]` 退避重试覆盖 Windows 短暂占用；不存在半写状态。
- **B**：读不出来不允许当成「没有活动任务」，必须区分 `ok / missing / unreadable / corrupt`；幂等判定只在 `ok|missing` 上成立（fail-closed）。
- **C**：`serializeJobs` 拒绝函数值（JSON.stringify 会静默丢弃 `llm` 等执行期依赖）与匹配 `SECRET_KEY_RE`（`api[-_]?key|secret|passw|authorization|private[-_]?key|(^|[-_])token$`）的疑似凭证字段。
- **D**：取消是终态，任何重放裁决都先看 `cancelRequested`，绝不复活血。

**核心组件**：

| 组件 | 职责 |
| --- | --- |
| `JOBS_SCHEMA = 2`、`JobsStoreError` | 结构版本与带 `code`/`path`/`detail` 的显式错误 |
| `normKey(p)` | 路径身份 key：去尾分隔符 + `path.normalize`，仅 win32 折叠大小写（与 `index.js` 同语义但不反向依赖） |
| `createJobsStore({file, maxKept=30, instanceTag})` | 返回 `load`、`loadIfChanged`、`loadForIdempotency`、`save`、`writeAtomic`、`acquireTickLock`、`releaseTickLock` |
| `load` / `loadForIdempotency()` | 基于 `mtimeMs:ctimeMs:size:ino` + `.corrupt` 标记的签名缓存；`loadIfChanged` 未变时只做 `statSync`；损坏文件改名保留为 `.corrupt-<ts>` 并原子写 `.corrupt` 标记，后续 ENOENT 仍按 `corrupt` fail-closed，直到一次成功写入清除标记。`loadForIdempotency` 返回 `safe = state === 'ok' || state === 'missing'` |
| `acquireTickLock({staleMs})` / `releaseTickLock(token)` | 跨进程 tick 锁，token 含 `process.pid\|instanceTag\|Date.now()`；释放时校验归属，不删别的实例接管的锁；存活判定只用真实 `mtimeMs` |
| `TERMINAL_STAGES`、`isTerminalStage`、`NO_EXECUTOR_STAGES`、`OWNERSHIP`、`FOREIGN_ACTION` | `done/partial/failed/cancelled` 为终态；`queued/submitting` 无执行器可丢；所有权分 `mine/legacy/live-other/idle-no-executor/orphan` |
| `planForeignJob(job, {...})` | `submitting` 与自动调度遗留 `queued`（`auto === true`）作废以释放同仓幂等窗口，用户手动 `queued` 接管按 FIFO 排队；`mine`/`live-other` 让路 |
| `lastSeenAt`、`classifyOwnership`、`heartbeat`、`adoptOrphan` | 心跳优先取 `heartbeatAt`/`updatedAt`/`createdAt` 最大值；运行中按 `HEARTBEAT_MS = 30000` 节流写心跳避免被误判孤儿 |
| `findActiveJob`、`reassignSession`、`mergeJobLists` | 同仓取**最新**活动任务；会话变更记录 `sessionOwnerHistory`（保留最近 10 条）；磁盘覆盖内存需满足未在 `dirtyIds` 且版本更新，终态不复活，但磁盘 `cancelRequested` 永远透传 |
| `snapshotNativeRun` | 只收可原样重下发的配置（`channel.python/entry/timeoutMs/scope`、`scope`、`kind`、`language`、`rawTreeRoot`、`docsDir`、`attempt`），明确排除 llm 服务、随机端口 bridge、回调与凭证 |
| `planNativeReplay(job, {maxAttempts=3})` | 宿主重启后若 `nativeChannel` 齐备、未取消、未终态、尝试次数未到顶，则允许按快照重跑并返回 `resumeDocsDir`（临时目录仍在时只补水缺失状态）；旧 job 无 `nativeChannel` 则显式失败 |

```mermaid
flowchart TB
  A["load() 读取 jobs.json"] --> B{"state"}
  B -->|ok / missing| C["safe=true<br/>允许同仓幂等判定"]
  B -->|corrupt| D["quarantine → .corrupt-ts + .corrupt 标记<br/>safe=false fail-closed"]
  B -->|unreadable| E["safe=false fail-closed"]
  C --> F["mergeJobLists / planForeignJob<br/>findActiveJob"]
  F --> G{"宿主重启后无执行器?"}
  G -->|是| H["planNativeReplay: 取消/终态/次数上限<br/>nativeChannel 完整性"]
  H -->|可重放| I["snapshotNativeRun 配置重建<br/>attempt+1, resumeDocsDir"]
  H -->|不可重放| J["显式 failed"]
  S["save(jobs)"] --> K["serializeJobs 拒绝函数与凭证<br/>→ 临时文件 fsync rename → 清 .corrupt 标记"]
```

---

## 关键运行约束速查

- **打包与运行环境**：`package.json` 声明 `node >= 24.9.0`、`dsh >= 0.2.0-rc.0 <0.5.0-0`，默认通道驱动 FSoft-AI4Code/CodeWiki Python 引擎（需本地 Python 3.10+ venv 与锁定依赖，见 `tools/fsoft-engine/setup-env.sh`），`files` 包含 `lib` 与 `tools/fsoft-engine/setup-env.sh`。
- **断点目录**：`<repo>/.codewiki/temp/dsh-leaf-checkpoint/`，锁 `.codewiki/temp/dsh-leaf-checkpoint.lock`；两者都在 `.codewiki/temp/` 下，不进 git 与 cw 索引。
- **日志目录**：仓库外 `DSH_CODEWIKI_LOG_DIR || <tmp>/dsh-codewiki-logs`，单任务上限 `DSH_CODEWIKI_LOG_MAX_BYTES`（默认 2MB）。
- **历史预算**：`DSH_CW_KEEP_RECENT_MSGS`、`DSH_CW_TOOL_RETURN_KEEP_CHARS`、`DSH_CW_TOOL_ARGS_KEEP_CHARS`、`DSH_CW_MAX_HISTORY_TOKENS`、`DSH_CW_TARGET_HISTORY_TOKENS`。
- **进度上限**：FSoft 阶段映射封顶 90%，剩余 10% 留给 Node 侧索引与提交；增量轮按 description 识别而非 FSoft 私有阶段号。
- **采用门终态**：只有 `defect`、`degradation`、`stale` 三类皆空且入口可写才是 `done`，`baselineEligible = (outcome === 'done')`。
