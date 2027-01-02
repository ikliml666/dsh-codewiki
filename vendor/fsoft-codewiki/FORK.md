# fsoft-codewiki（仓库内 vendored FSoft Python 引擎）

本目录是 [FSoft-AI4Code/CodeWiki](https://github.com/FSoft-AI4Code/CodeWiki) 的**本地 fork**，
为 dsh-codewiki 插件提供原生文档引擎的**可维护真源码**。

- **基线**：上游 `bfa95b6b201a12164e8713d4a802639a1c9a6dbe`（与 `lib/engine/manifest.js` 的
  `UPSTREAM_COMMIT` 一致）。上游在 `7fcf935` 之后仅有删除未用的托管 web 前端
  （`codewiki/src/fe`、Docker/README 文档）与 `pyproject.toml` 依赖安全下限两类改动，
  未触碰任何引擎 Python 文件；本 fork 只同步了 `pyproject.toml` 依赖下限（保留
  `fastapi` 与 `codewiki.src.fe` 包声明以免动已安装环境），并同步了上游
  `templates/github_pages/viewer_template.html` 的 mermaid CDN 版本（12.3.0），引擎代码魔改点仍与下表一致。
  对照快照 `.probe-fsoft/src`（gitignore）也已同步检出到 `bfa95b6`，与线上 vendor 保持同一上游 commit。
- **许可证**：MIT（见本目录 LICENSE，版权归 FSoft-AI4Code）。
- **为什么进来**：此前引擎以 editable 方式装在 gitignore 的 `.probe-fsoft/src`，性能修复只能
  写成运行期补丁层（`lib/engine/python/graph_runtime.py`）。补丁层有两个固有代价：一是
  「装不上」与「已修好」两种状态会在运行期混在一起，二是修完源码后补丁还会再包一层缓存。
  源码进仓库后，修复是本目录里的普通代码，可 review、可 diff、可随插件一起发布。

## 魔改点（相对上游的全部差异）

### 1. graph 段去掉三处按调用点重复的计算

这三处是 dsh-codewiki 在真实仓库上量出来的热点（本仓 78 s → 1.3 s，60×；
`Wxxy-CampusLogin` 22.4 s → 5.1 s，4.4×）。共同形状：在只读语法树上，**每次都从根重做**
同一个与调用点无关的查询。

| 文件 | 改动 | 为什么 |
| --- | --- | --- |
| `analyzers/javascript.py`、`analyzers/typescript.py` | `__init__` 里预编码 `self._content_bytes`，`_get_node_text` 改用它 | 原实现每次取节点文本都 `self.content.encode("utf8")[start:end]` **重编整个文件**；本仓一次构建被调用 578,809 次，`str.encode` 独占 53.4 s |
| `analyzers/javascript.py`(`_find_new_initializer`)、`analyzers/typescript.py`(`_find_declared_type`) | 按 scope 建表（`_new_initializers` / `_declared_types`），新增 `_collect_*` 做一次全子树遍历 | 每个调用点、沿每个祖先 scope 各做一次全子树 DFS：2122 个调用点触发 5298 次 DFS |
| `analyzers/rust.py` | `_struct_field_type` 按 `(owner, field)` 记忆化，遍历抽成 `_scan_struct_field_type` | 每个 `self.field.method()` 都从文件根整树 DFS 找 struct；合成用例 1600 次调用实测 13–14 s |
| `ast_parser.py` | `_build_components_from_analysis` 预建 `first_component_by_name` 索引 | 每个未解析 callee 都遍历全部组件（O(未解析 × 组件)） |

### 2. 六种语言的类型推断按 scope 记忆化

新增 `analyzers/scope_cache.py`（`scope_key` / `nearest_node` / `memoize`），六个分析器改用它。
**缓存键不是统一的**——每处的答案由不同输入决定，照抄别处会算错：

| 语言 | 缓存键 | 源码依据 |
| --- | --- | --- |
| Java / Kotlin / C# | `(最近方法节点, 最近类节点, 变量名)` | 方法层查完会继续查类成员；类节点在**调用点不在任何方法内**时（字段初始化表达式）是唯一区分项 |
| C++ | `(最内层 block, 变量名)` | `cpp.py` 沿整条祖先链逐层搜、首个命中即返回，所以整条链由最内层 block 决定 |
| Scala | `(方法, 类, 变量名, 同名声明位置桶)` | 只搜调用点**之前**的 `val`/`var`，同名声明前后会解析出不同类型 |
| Ruby | `(最近 method 节点, 变量名)` | `_find_new_assignment` 总是从方法根正序 DFS，调用点位置不参与 |

六处改后增长指数 k 从 1.47–1.85 降到 0.86–1.12（线性）。

### 3. `metadata.json` 跨轮无界膨胀与打断轮 outcome 谎报（`updater/record.py`、`cli/adapters/doc_generator.py`）

| 文件 | 改动 | 为什么 |
| --- | --- | --- |
| `updater/record.py` | `HISTORY_LIMIT = 12`；新增 `compact_update_summary` / `append_update_history`，`merge_into_metadata` 改走它；`UpdateRecord.outcome` 默认 `None` | 原实现 `update_history` 无上限 append 含完整 `usage.calls` 明细的 `summary`（单轮明细可达百 KB 级），且 `_finish_usage` 与 `_merge_update_summary` 两处写法不一致（后者不去重），几十轮后 `metadata.json` 膨胀到数十 MB 并随基线提交进 git。现只保留聚合用量（`n_calls`/`totals`/`by_phase`/`by_model`），剥掉逐请求 `calls` 列表（仍在单轮 `update_record.json` 中完整保留），按 `run_id` 去重并截断到最近 12 条，顺带清理存量历史里的 `calls`。`outcome` 原默认 `'incremental'`，中途熔断/崩溃经 `finally` 落盘会把未完成轮写成 `incremental`；改为默认 `None`（orchestrator 四条正常结局路径均显式赋值），打断轮如实报未知 |

### 4. 桥侧 400 熔断码不再被误判为「不支持 prompt caching」（`be/llm_services.py`）

`_PromptCachingChatModel._completions_create` 原先把所有 HTTP 400/422 都当成缓存标记不被支持：桥侧空产出熔断返回的正是 400（`error.code='empty_response_breaker'`），结果它立刻去掉缓存标记重发一次必败请求，并把该模型进程内永久标成不支持缓存。现识别 `provider_error_code == 'empty_response_breaker'` 直接上抛，交给外层 `GuardedModel` / `guarded_call_llm` 转熔断。

### 5. 聚类解析容错、多批次并发与兜底命名（`be/cluster_modules.py`）

| 改动 | 为什么 |
| --- | --- |
| `_parse_mapping_text` 支持 markdown 代码围栏、JSON `true/false/null`、缺标签时的 `{...}` 提取；`_cluster_via_llm` 与 `_parse_super_group_response` 共用它 | 上游只认裸 `<GROUPED_COMPONENTS>` + `ast.literal_eval`，模型用 ```python 包裹或返回 JSON 布尔值就整批解析失败退化成兜底；解析后仍走原有 `normalize_module_partition` 与 super-group 成员校验，不放松结构约束 |
| 多批次循环改为「主线程按序 lookup/merge/store/fallback + 线程池（默认 4，可用 `CODEWIKI_CLUSTER_CONCURRENCY` 或 `config.cluster_batch_concurrency` 调，1 为串行；越界或非整数抛 ValueError）并发拉取未命中批次」 | 原实现 N 个批次串行各等一次 LLM 往返；各批次输入都是未变的 `current_module_tree`，互不依赖。缓存读写与合并只在主线程做，合并顺序与串行逐字节一致；`ChannelBreakerTripped`（BaseException）不被 worker 捕获，直接中止本轮 |
| `_batch_fallback_name` 在公共前缀为空/纯通用段（`src`/`lib` 等）时，按 batch 内最高频有意义目录段命名（同频取字典序），无则取文件 stem，经 `sanitize_module_name` + `resolve_unique_name` 去重 | 原实现跨目录 batch 公共前缀为空一律命名 `root`，多个失败批次以 `root`/`root_2` 形式把无关组件揉成伪模块 |
| `updater/orchestrator.py` | 把 `_run` 拆成 `_plan`（Step 0–4）与 `_execute_plan`（Step 5–6.3），`run` 增加可选参数 `plan` / `skip_pages` | 插件增量断点续跑直接复用首轮冻结计划现场跳过已完成叶子，不再要求 Node 还原基线目录并重算 LLM 路由/重聚类计划 |
| `module_scope.py` | 新增 `reconcile_module_file_ownership(tree, components)`：按原始 `relative_path` 把跨叶重复文件收敛到单一叶子（保留所属叶内该文件全部 cid），未归属图文件按同目录/最轻叶补入叶子全部代表 cid | 增量冻结计划里的 `new_tree` 可能漏掉部分文件归属（真机 109 个文件缺失、1 个文件双 owner），Step 6.1 末尾硬校验 coverage 必抛 `ValueError` 造成顽固 partial |
| `documentation_generator.py` | `_generate_modules_in_order` 开头、whole-repo 分支与末尾先 `reconcile_module_file_ownership` 再校验 coverage；循环改为动态队列精确下钻原路径：路径消失跳过不记 failure，每轮先把当前树未处理节点入队 | 原实现对旧 `processing_order` 硬下钻 `module_info[path_part]`，子 agent 拆分/改名/合并模块后抛 `KeyError` 记入 `failures` 最终整批 RuntimeError；且不处理 agent 新拆出的未处理叶子 |
| `pydantic_ai_backend.py`、`caw_backend.py` | `run_module_agent` 内不再执行 `validate_module_file_coverage`，只落盘模块树 | 模块 agent（含根/整仓路径）可能在局部树或其他模块并发拆分的树上运行，单次树对全图硬校验 coverage 会误报 partial；全局 coverage 统一在 Step 6.1 收敛后校验 |
| `updater/orchestrator.py`（写集与总览刷新）、`updater/leaf_agent.py`、`updater/prompts.py`、`updater/stale_scan.py`、`documentation_generator.py`、`pydantic_ai_backend.py`（capabilities） | 增量 `_write_roles` 只返回当前叶子自身页；Step 6.2b 仅对受影响父链（按新/旧 module_tree 精确匹配祖先且覆盖 deleted_nodes 存活父链，自底向上）与 `overview.md` 调 `generate_parent_module_docs(..., force=True)` 轻量汇总刷新（`force=True` 按完整 `module_doc_relpath(module_path)` 落盘防同名覆盖）；`_recluster` 切不出子模块（`sub` 为空）时保留原 `children` 且不删旧页；`stale_scan` 补扫 `diff.interface` 签名变化；`UPDATE_LEAF_*_PROMPT` 收敛为只维护本叶页、小步局部替换；`run_update_agent` / `run_module_agent` 的 `Agent(...)` 挂载 `context_budget.history_capabilities()`（`ProcessHistory` 原位裁剪旧大工具返回与已落盘 `str_replace` 的 new_str/file_text 参数、保留 old_str 锚点，超预算保首保尾压缩） | 单叶会话原先写 6–10 篇关联页导致上下文滚到 14 万 token、单轮 49 分钟烧 4896 万输入 token；父总览需反映子页更新但不能混入每个叶子会话；子树重聚类退化不得拍平并删掉健康子页 |

| `updater/orchestrator.py`（`_recluster` 子树去重）、`agent_tools/doc_guard.py`（`doc_written`）、`prompt_template.py`（`_format_module_tree_str`） | 重聚类子树全层级模块名与全树去重（`_uniquify_subtree_names`）；父节点保持树契约，`components` 置为子树各节点 components 的去重排序并集（`_subtree_component_ids`，`owner_map` 以最深节点为归属不产生重复归属）；`_format_module_tree_str` 对历史缺 `components` 键或非 list 的节点按无组件渲染；`doc_written` 先按完整 `module_path` 与 `layout` 精确判存再回退裸名查找 | `_recluster` 产出的同名子模块与旧叶子重名；父节点删掉 `components` 打破树契约后 `prompt_template._walk` 等消费方 `KeyError: 'components'`（job-mye045nl-3 两叶写页失败）；模型把页写到正确嵌套路径后 `doc_guard` 按裸名命中另一个同名节点判「没写」，白跑 2 轮提醒再回滚删页 |

### 6. 聚类与增量准备阶段提速（`be/api_usage.py`、`be/prompt_template.py`、`be/module_scope.py`、`be/cluster_modules.py`、`be/cluster_batch_cache.py`、`be/updater/orchestrator.py`、`cli/adapters/doc_generator.py`）

| 改动 | 为什么 |
| --- | --- |
| `CLUSTER_REPO_PROMPT` / `CLUSTER_MODULE_PROMPT` 改为只要求返回文件路径（禁止 `path::sym` 和符号短名）、去掉 `Firstly reason` 诱导散文输出（要求不输出 `<GROUPED_COMPONENTS>` 以外的任何文字）、精简推理要求；`format_cluster_prompt` 默认上下文树不列组件（`include_components=False`）；`format_potential_core_components` 每文件最多列 16 个去重短符号名 | 原 prompt 把整棵含全部组件 ID 的上下文树和大量符号塞进输入、要求输出冗长组件列表：真实图单次输入 7985 tok → 2241 tok（-71.9%），输出同步大幅缩短 |
| `normalize_module_partition` 支持投票值直接是文件路径（并容错剥掉模型照抄 header 的 ` (artifact: ...)` 后缀），展开回该文件全部合法组件 ID；prompt 明确剥掉 `(artifact: ...)` 后缀且不含歧义措辞 `all in the same module`；`_node_tokens` 按 `(relative_path, source_code)` 加锁缓存 token 数 | 模型回传文件路径时旧映射全部丢弃导致整批兜底；`id(node)` 缓存在旧图释放后会被对象 id 复用污染；token 计数不再随组件数重复计算 |
| `_cluster_batch_fits` 按去重文件路径估算预算；单批与多批统一走 `ClusterBatchCache` 磁盘缓存 + 线程池并发；新增进程级 `_CLUSTER_LLM_SEM`（默认 6）限制聚类在飞 LLM 请求数；`_cluster_via_llm` 与 super-group 在 `finally` 打 `DSH cluster llm call finished (N done)` 日志（`entry.py` 每收到一条本地自增 `_DETAIL["cluster_done"]`，不用进程全局值） | 原代码 `if True:` 使单批绕过缓存与并发路径，重跑/续跑重烧全部聚类调用；无全局并发上限时兄弟子模块并发会打爆上游并发/触发 429；`entry.py` 本地自增避免进程级全局计数跨轮累加而 `_reset_detail` 清零导致的第二轮假进度 |
| 子模块并发聚类给每个 worker 传 `deepcopy(current_module_tree)` 快照，主线程按原顺序写回 `module_info["children"]`；`_resolve_super_group_member` 容错剥 ` (path: ...)` / ` [dir: ...]` 后缀 | 避免多线程共享可变字典互相污染；模型按新提示带上目录标注时归并仍能对上已有模块 |
| `ClusterBatchCache.store` / `delete_scopes` / `lookup` / 删文件统一用按缓存文件路径的进程级 `RLock`：写操作在锁内只重读磁盘合并当前新 key（不合并本实例旧内存快照），`lookup` 实时读磁盘 | 并发子模块各自持有实例、各自 `self._data` 全量覆盖写 JSON，导致互相丢条目、把已被 `delete_scopes` 删除的条目复活并在 Windows 触发 `WinError 5` |
| `orchestrator.py` Step 4 回退条件改为仅 `r_tree >= tau_tree` 才 `fired`（`r_leaf >= tau_full` 但 `r_tree < tau_tree` 时记录 `detector_notes` 走增量更新活跃叶子；`whole_repo` 单页分支保持原保护）；`_recluster` 过滤互不相交父节点后线程池并发（≤4）聚类、主线程按序写回 `info["children"]`（失败保留原 `children`），每个 worker 用 `track_usage`（`ContextVar` 隔离，`api_usage.py` 的 `UsageContext` 增加 `parent` 链使嵌套 `complete` 的 `track_usage` 同步写入外层 `entries`）统计本次 usage 而非并发读共享 `backend.last_usage` | 真机 54 文件改动实测 `r_leaf=0.86, r_tree=0.00`（另一次 `r_leaf=0.71, r_tree=0.167`），旧规则把健康的模块树整棵推倒全量重建（删掉 31+ 篇重写）；非结构重聚类多个父模块串行等待 LLM；共享 `last_usage` 并发读取会把一次调用用量重复记到多个 target |
| `doc_generator.py` 全量回退分支复用 Step 1 已建好的依赖图，不再第二次 `build_dependency_graph()`；全量聚类成功保存树后不再 `delete_clustering_batch_cache` | 回退全量时白跑一次全仓依赖分析；删掉聚类缓存使下次聚类全部缓存失效、无法断点复用 |


| `module_scope.py` 的 `component_files` / `file_token_counts` / `normalize_module_partition` / `module_file_owners` / `reconcile_module_file_ownership` / `validate_module_file_coverage` 与 `cluster_modules.py` 的 `leaves` 过滤 / `_structural_fallback`、`lib/engine/python/tree_coverage.py` 统一把 `relative_path` 规范化为正斜杠 `/`；`doc_generator.py` 新聚类树在 `validate_module_file_coverage` 前先 `reconcile_module_file_ownership`；`entry.py` 设置 `min_modules_for_super_grouping=10` | 实测 InfinityNikki 依赖图 `Node.relative_path` 是反斜杠而模型回正斜杠路径时，旧代码匹配全部失败导致 `normalize` 返回 `{}` 退化为目录硬切、并误报 `Invalid module file coverage: missing=['android\\...']`；`_structural_fallback` 混用两种分隔符键会抛 `KeyError`；顶层仅 4–10 个模块时额外跑一次串行 super-group LLM（15–30s）收益极低且常被丢弃 |

### 7. 陈旧引用修复（Step 6.2）按页并发出队（`be/updater/stale_scan.py`、`be/backend.py`、`be/pydantic_ai_backend.py`）

| 改动 | 为什么 |
| --- | --- |
| `StaleScanner.run` 先扫出全部命中页与条目，再按命中页并发修复（`CODEWIKI_STALE_FIX_CONCURRENCY`，默认 2，范围 1–8，越界或非整数抛带变量名的 `ValueError`；插件设置页 `staleFixConcurrency` 经 `entry.py` 写入该环境变量；`cluster_modules._resolve_cluster_concurrency` 同步改为同一严格口径，删除原静默 clamp/回退默认）；`LLMBackend.supports_concurrent_update_agents` 为假（caw 后端每页 `os.chdir`）时仍走串行；`asyncio.gather(return_exceptions=True)` 先排干各页再重抛 BaseException；`pages_with_hits` 与 `fixed` 顺序与旧实现一致（按页名排序） | 真机一轮 7 页命中逐页 `await self._fix` 串行跑约 30 分钟（单页 50+ 轮 `str_replace_editor` 工具循环，414 次 view）；每页修复只写自己那页（`allowed_write_paths` 限定）、页间互不依赖；`ChannelBreakerTripped` 穿透 `_fix` 时普通 gather 会提前抛出、留下兄弟任务在 salvage 期间继续写盘 |
| `PydanticAIBackend.run_update_agent` 在 `finally` 内把本次 `tracked.totals()` 存入局部 `usage` 并返回该值（仍写 `self.last_usage` 兼容旧消费者） | 并发出队时各页完成顺序不定，`with` 之后回读共享 `self.last_usage` 会把先完成者的用量记到另一页的 `CallCost` |

### 8. 父总览按层并发 + 账本上下文隔离 + stale-fix 不再处理死链（`be/updater/orchestrator.py`、`be/updater/stale_scan.py`、`be/updater/prompts.py`、`be/documentation_generator.py`、`be/backend.py`）

| 改动 | 为什么 |
| --- | --- |
| `_refresh_changed_overviews` 按层并发：同层 `asyncio.gather` + 每层 Semaphore，上限 `CODEWIKI_OVERVIEW_REFRESH_CONCURRENCY`（默认 2，1–8 严格校验，非法抛带变量名的 ValueError）；层间串行、根总览最后；`gather(return_exceptions=True)` 先排干再重抛 BaseException；失败仍记 `detector_notes` 不拦其余总览 | 真机一轮 9 个总览逐篇串行 516 秒；同层总览各读自己的直接子页、互不依赖，父层要读子层刚刷新的页 |
| `generate_parent_module_docs` 的 `backend.complete` 改 `asyncio.to_thread` | 同步 HTTP 在事件循环线程里阻塞，异步并发形同虚设 |
| `UsageLedger.in_phase` 的 `phase`/`target` 从 dataclass 共享属性改 ContextVar（`phase`/`target` 变只读 property） | 并发任务互相覆盖共享属性，账本 target 会记到别的页上；ContextVar 随 `asyncio.to_thread` 上下文复制进线程 |
| `find_stale_items` 去掉 `deleted_page` 链接检测（签名 6 参 → 3 参）；`StaleScanner.run` 去掉 `removed_pages`/`page_replacements`；orchestrator 去掉 `_nearest_page` 与 replacements；prompts 去掉链接条款 | 死链/缺页改由 JS 语义校对单发一次模型请求处理（`lib/engine/proofread.js` 并发默认 2、不再 6 页截断），stale-fix 的逐页 agent 循环（50+ 轮）不再为链接空转 |
| 新增 `be/concurrency.py`：`read_concurrency_env` 统一 stale-fix / 父总览 / 聚类三处的 env 并发解析（缺省 2/4，1–8 严格校验，报错带变量名）；`pool_map_with_context` 让 `ThreadPoolExecutor` 的每个任务在提交线程 context 的独立副本里执行（`cluster_modules.py` 两处线程池、orchestrator `_recluster` 线程池） | 三处 env 解析逐行重复；`UsageLedger.in_phase` 改 ContextVar 后裸线程不继承上下文，worker 里调 `complete` 读不到 phase，账本 phase 静默退回默认 `"generate"`（旧共享属性实现能读到） |
| `be/utils.py` `_try_pythonmonkey_parse` 的 stderr 静音改 `_muted_stderr()` 引用计数共享重定向（`_NullStderr`，不 close 任何句柄） | 原实现每个调用各自 `sys.stderr = open(devnull)` 并 close 旧值：同层父总览并发调 `validate_mermaid_content` 时，后结束者会把真正的 `sys.stderr` 关掉并留下指向已关闭句柄的 `sys.stderr` |

## 升级上游

1. 拉取新 commit 到临时目录，**逐字节比对**当前本目录与旧 commit，确认本地差异只有上面的魔改点。
2. 用新 commit 的版本覆盖本目录，再重新施加魔改（`git diff` 会显示需要重放什么）。
3. 更新 `lib/engine/manifest.js` 的 `UPSTREAM_COMMIT` 常量为新 commit。
4. 重建 venv：`bash tools/fsoft-engine/setup-env.sh ../.probe-fsoft/venv vendor/fsoft-codewiki`。
5. 跑验收（不花模型费）：

   ```bash
   # 产物一致性 + 修复收益（上游快照 vs 本目录）
   PYTHONIOENCODING=utf-8 .probe-fsoft/venv/Scripts/python.exe \
     tools/fsoft-engine/probe-graph-patch.py --repo . --out /tmp/graph-patch
   # 调用点级比对（组件级比对抓不到 callee 被换掉）
   PYTHONIOENCODING=utf-8 .probe-fsoft/venv/Scripts/python.exe \
     tools/fsoft-engine/probe-graph-callsites.py . vendor/fsoft-codewiki
   ```

   两条都必须退出码 0。
6. 跑真实编译（全量 / committed stale / 无变化轮），并更新 `CHANGELOG.md`。

## ⚠️ 警告

- **不要用上游原版整目录覆盖**——会静默回退上面的性能修复，编译时间从秒级回到分钟级。
- **本目录必须在 `.codewiki` 的源码分析面之外**。它在仓库里且是 tracked（不是 gitlink），
  所以 `use_gitignore` 与 `dangling_gitlink_patterns` 都挡不住；排除由
  `lib/engine/python/source_surface.py` 的 `VENDOR_PATTERNS` 负责。若把它从排除清单里去掉，
  本仓的依赖图会从 556 个组件膨胀到 2188 个（146 个上游文件被当成项目源码），
  正是 0.16.3 那次 45 分钟零产出事故的形态。
- `__pycache__` / `*.egg-info` 不入库；editable 安装会生成它们，提交前清一下。
