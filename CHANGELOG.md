# Changelog

## 未发布

### Added

- **按阶段单独选模型（`modelByStage`）+ 设置页布局重排**：`modelByStage` 是 dict（key 为调用模型的阶段 `cluster` / `articles` / `proofread`，value 为 `"provider/model"`，留空跟随主编译模型）。解析集中在 `lib/engine/stage-models.js`（`parseModelRef` / `stageTarget`）：引擎侧由 `llm-bridge.js` 按 `currentStage` 选阶段模型（配了独立模型后 `effortByStage[stage]` 留空 = 该模型默认档，不套主模型全局兜底档），JS 侧语义校对 `index.js deps.chat` 用同一解析（`stage='proofread'`）；备选模型仍是通道级兜底（主模型或阶段模型限流/故障时整轮切到备选）；桥统计新增 `stageRequests`、日志条目带 `stage`。提交前校验每个阶段模型引用格式与档位（按该阶段最终模型的档位表）。设置页新增「阶段模型与档位」分区（3 行：模型下拉 + 档位下拉联动该模型档位表；模型未声明档位时退回通用档位；换模型保留旧档位不静默丢弃，不在新模型档位表时作为额外选项显示）、「请求与并发」分区（从编译模型区拆出 6 个数值项）、备选模型折叠行（默认收起，摘要显示已启用/未启用）、导航增至 7 项；`client.js` 校验阶段模型格式并随草稿保存。新增 `tests/verify-stage-models.mjs`（解析/桥路由/备选兜底/native-run 透传/liveConfig/`validateStageModels`/`createProofreadChat`）与 `tests/verify-settings-stage-models.mjs`（vm 沙箱渲染设置页：导航、3 阶段行、折叠、落盘与联动、非法阶段模型拦截保存）。语义校对通道（`createProofreadChat`）同样带备选兜底：错误按 DSH code→status 归一化表（INVALID_CREDENTIAL/SERVER/TIMEOUT 等无 status 的 code 也识别），429/401/403/404/5xx/通道未知故障整轮粘滞切备选，并发在途请求失败也改打备选重发（不重复记切换），abort 不切；提交前校验阶段键白名单（`graph` 等非模型阶段直接报错）与阶段档位；切备选日志写实际失败目标（含阶段名）。
- **设置页「父总览刷新并发」（`overviewRefreshConcurrency`，默认 2，1–8）与「语义校对并发」（`proofreadConcurrency`，默认 2，1–8）**：接线同 `staleFixConcurrency`——`index.js` schema / `liveConfig` 校验（非整数或越界回落默认 2）/ `startNativeRun` → `native-run.js` 透传 → `entry.py` 把 `overviewRefreshConcurrency` 写入 `CODEWIKI_OVERVIEW_REFRESH_CONCURRENCY`（缺键当场 KeyError）、`proofreadConcurrency` 作为 `proofreadPages` 的 `concurrency` 参数；`client.js` 设置页新增两个数字输入（1–8，保存前校验，中英文文案齐全）；1 = 串行。新增 `tests/verify-overview-proofread-concurrency.mjs`（透传与校对并发/不截断）与 `tests/test_overview_refresh_concurrency_setting.py`。
- **设置页「陈旧引用修复并发」（`staleFixConcurrency`，默认 2，1–8）**：把 Step 6.2 陈旧引用修复的并发出队页数做成设置项。`index.js` schema / `liveConfig` 校验（非数字或越界回落默认 2）/ `startNativeRun` payload → `native-run.js` `runNativeJob` 透传 `staleFixConcurrency` → `entry.py` 写入进程环境 `CODEWIKI_STALE_FIX_CONCURRENCY`（payload 缺键当场 KeyError 暴露协议不一致）→ `stale_scan` 读取；`client.js` 设置页新增数字输入（1–8，保存前校验整数，中英文文案齐全）；1 = 串行。新增 `tests/verify-stale-fix-concurrency.mjs`（透传缺省 2 / 显式值 / 1）与 `tests/test_stale_fix_concurrency_setting.py`（缺键 KeyError、payload 值写入环境变量）。
- **仅编译主分支（`mainBranchOnly`，默认开启）**：只在仓库主分支（优先按 `origin/HEAD` 识别，回退本地 `main` / `master`）编译 CodeWiki；在非主分支（含 detached HEAD）手动触发工具或面板编译时给出明确报错提示，自动更新扫描与 429 接力静默跳过（不空跑引擎）。可在设置页「调度与排除」关闭。
- **叶子级无净进展熔断（`leafNoProgressLimit`，默认 6，0 = 关闭）**：同一片叶子的增量编辑连续 N 次写操作后文件状态仍回到已出现过的旧状态（`str_replace`/`undo_edit` 来回振荡 A→B→A→B、同文件反复撤销或删了重建）就抛 `LeafProgressTripped` 中止该叶——回滚该叶半成品、保留带 error 的失败 CallCost、不写断点（下轮只重试它），其余叶子照常推进，不再把额度烧到单模块请求上限。新模块 `lib/engine/python/leaf_progress_guard.py` 在 `str_replace_editor` 出口（仅增量编辑代理、有写集且当前叶上下文存在时）计数，`run_update_agent` 外层建立守卫作用域（全量/模块重写不经过）；`fsoft_runtime._run_leaf_once` 捕获并转 partial。设置页「调度与排除」可调 0–30。
- **脏工作区定时任务自动清理（`dirtyWorkspaceTask` 默认开启）**：自动编译检测到源码区有未提交改动时立即跳过本轮并暂停自动更新；插件通过宿主原生 `ScheduleService` 为每个脏 git 仓库建立周期定时任务（默认每 30 分钟，可配 `dirtyWorkspaceIntervalMin`），每次触发在**该仓库工作区新建独立会话**处理并提交已完成、自洽的源码改动（prompt 禁止触碰 `.codewiki/` 与 `CodeWiki.md`，禁止 push/切分支/reset/stash，改到一半或强耦合的残缺改动宁可跳过不强交）。清理会话的模型自动切换为 `dirtyWorkspaceModel`（默认 `workbuddy/hy4.1-flash`，通过 `agent.model.select` 仅改该会话模型，不动用户全局默认模型）。仓库变干净后任务自动暂停，再次变脏自动恢复；关闭 `dirtyWorkspaceTask` 时会立即暂停全部已建的清理定时任务。

### Fixed

- **父总览刷新（Step 6.2b）逐篇串行，真机 9 个总览拖 516 秒**：`_refresh_changed_overviews` 原来逐个祖先 `await generate_parent_module_docs`，且其中的 `backend.complete` 是同步 HTTP、在事件循环线程里阻塞。现同层总览并发（各读自己的直接子页、互不依赖）、层间串行（父层要读子层刚刷新的页）、根总览最后，并发上限读 `CODEWIKI_OVERVIEW_REFRESH_CONCURRENCY`（默认 2，1–8 严格校验，非法抛带变量名的 ValueError）；`generate_parent_module_docs` 的 `complete` 改 `asyncio.to_thread`；`UsageLedger.in_phase` 的 `phase`/`target` 从共享属性改 ContextVar，并发任务与 `to_thread` 线程各读各的标签、账本 target 不串页；每层 `gather(return_exceptions=True)` 先排干再重抛 BaseException。三处 env 并发解析抽到 `be/concurrency.py` 的 `read_concurrency_env`；聚类/重聚类线程池改为 `pool_map_with_context`（worker 在提交线程 context 副本里执行，否则 ContextVar 改后裸线程读不到 phase、账本 phase 静默退回 `generate`）；`validate_mermaid_content` 的 stderr 静音改引用计数共享重定向（原实现并发下会把真正的 `sys.stderr` 关掉）。新增 `tests/test_overview_refresh_parallel.py`（同层并发上限、层间顺序、根最后、失败记账、异常排干、env 校验、账本隔离、真实 `complete` 线程并发）与 `test_batch3_perf.py` 的线程池 phase 继承用例。
- **死链修复两条路径并存，stale-fix 用逐页 agent 循环修链接既慢又与 JS 语义校对重复**：stale-fix 不再检测 `deleted_page` 链接项（`find_stale_items` 只扫组件 id/name 的 renamed/deleted/interface_changed，签名从 6 参收窄为 3 参；`StaleScanner.run` 去掉 removed_pages/page_replacements；orchestrator 去掉 `_nearest_page` 与 replacements；prompts 去掉链接条款），死链/缺页统一交 JS 语义校对（每页一次模型请求）。`proofreadPages` 改为并发出队（`concurrency` 默认 2，结果按队列顺序合并）并把 `DEFAULT_MAX_PAGES` 从 6 改为不截断——截断会把死链留在门里判 partial；设置页「语义校对并发」经 `native-run` 传 `concurrency`。更新 `tests/test_stale_fix_parallel.py`（改用 renamed 项触发，新增「死链不进 stale items」用例）与 `tests/test_context_budget.py`。
- **陈旧引用修复（Step 6.2）逐页串行等 LLM，写完后收尾拖半小时以上**：`StaleScanner.run` 原为 `for stem … await self._fix(...)` 一页一页修，真机一轮 7 页命中串行约 30 分钟（单页 50+ 轮工具循环）。每页修复只写自己那页（`allowed_write_paths` 限定）、页间互不依赖，现改为命中页并发出队（默认并发 2，环境变量 `CODEWIKI_STALE_FIX_CONCURRENCY` 可调 1–8，越界或非整数抛带变量名的 ValueError；后端 `supports_concurrent_update_agents` 为假时仍串行），`fixed` 顺序保持不变；并发用 `asyncio.gather(return_exceptions=True)` 先让各页完成记账再重抛 `ChannelBreakerTripped` 这类 BaseException，不在 salvage 期间留下仍写盘的孤儿任务；`PydanticAIBackend.run_update_agent` 改为返回本次 `track_usage` 的用量，不再在 `with` 之后回读共享 `last_usage`。`cluster_modules._resolve_cluster_concurrency` 按同一纪律去掉静默 clamp/回落（非法或越界直接报错）。新增 `tests/test_stale_fix_parallel.py`（并发上限、串行开关、后端能力回退、异常排干、非法环境变量报错）与 `test_batch3_perf.py` 的聚类并发校验用例。Step 6.2b 父总览刷新（9 个约 170 秒）仍逐页串行，本次未动。
- **断点续跑把重聚类删掉的旧页从 base 快照铺回，产物残留旧页被判 unmapped-page/dead-link 致整轮 partial（job-mye7i3f9-1 18 项 blockers）**：`_snapshot_base` 拍在 `_plan` 之前，`_recluster` 删掉的旧叶页与旧父页仍在 base 快照里；`_load_saved_plan` 续跑恢复 base 快照后 `_apply_done_overlay` 只叠加已完成叶子账本，未重放 prepare 的删页（`plan.removed_pages` 只在 vendor `_execute_plan` 用于 stale scan/overview，不删盘），旧页回魂后映射为 unmapped-page，旧页互链报 dead-link。现 `_apply_done_overlay` 接收 `removed_pages`：base 中 stem 命中且不在已完成账本 `done_changed` 的页一律删除；新增「续跑恢复后旧页不再出现」与「`_load_saved_plan` 从冻结计划取 removed_pages」两条回归测试。
- **重聚类把父节点清成无 `components` 的纯容器，后续写页 prompt 格式化抛 `KeyError: 'components'`（任务 job-mye045nl-3 两叶失败）**：`_recluster` 回写重聚类子树后 `info.pop("components", None)` 打破树契约（每个节点都有 `components`/`children`），`prompt_template._format_module_tree_str` 遍历到该节点即崩。现 `_recluster` 把父节点 `components` 重算为子树各节点 components 的去重排序并集（`_subtree_component_ids`；`owner_map` 以最深节点为归属，不产生重复归属）；`_format_module_tree_str` 对历史缺键或非 list 的节点按无组件渲染；新增回归测试覆盖父节点聚合与缺键树格式化。
- **wiki 删除已跟踪页面后自动提交失败（`git add -u` 报 `pathspec '<path>' did not match any files`）**：`addWikiPaths` 中 `ls-files -co` 的 `-c` 同时列出「已跟踪但工作区已删」的路径，与 `--deleted` 清单重叠；先 `git add -- <files>` 已把删除暂存，随后 `git add -u -- <removed>` 对同一路径匹配不到而失败。现 `files` 排除 `removed` 集合，删除项只走 `git add -u` 一路；`verify-wiki-commit-and-autoguard.mjs` 补删除跟踪页后 `autoCommitWiki` 成功且提交含删除记录的断言。
- **增量面板「已写 N 篇」与百分比整轮不动（一直停在文档总数 31 篇）**：① `fsoft_runtime` 补回叶子进度日志发射端——冻结计划确定后发 `DSH leaf progress: done/total (running) pages=done`，每片叶子成功落账后发 `(merged)` 版本，`entry.py` 的 `_DetailHandler` 据此推进 `leaf_done/leaf_total`，10 秒心跳帧按 `articles_percent(leaf_done, leaf_total)` 刷新百分比；② `entry.display_written` 在增量轮 `leaf_active` 时改报 `leaf_done`（0 篇也如实报 0），不再回退到 `written_now()` 的「相对基线改动路径数」——该数上限就是文档总数，第一帧即饱和；③ `codewiki_progress` 活动期「写 N 篇」优先用 `nativePagesWritten`（终态仍用真实写入篇数）。
- **重聚类父路径多层时抛 `KeyError: 'engine_5'` 中断增量（任务显示部分完成）**：`_recluster` 回写重聚类子树前用 `cursor = cursor[seg]` 逐段下钻，第一段取到模块 info 后第二段直接在 info 字典里找模块名，父路径长度 ≥ 2（如 `("Workspace_Search...", "engine_5")`）必抛 `KeyError: '<模块名>'`，异常未被捕获、更新器中断，本轮已写内容被判 partial。改为前段经 `children` 下钻、末段节点清空 `children`；新增多层父路径重聚类测试。
- **断点临时目录触发存量体检回滚 + 无 frontmatter 正文被错误剥段 + 孤儿页反复落盘（三者叠加导致「写 24 篇却整批回滚 failed / 顽固 partial」）**：
  1. **`lib/engine/apply-plan.js` 忽略 `.codewiki/temp/`**：`isArticleProductPath` 与 `auditExistingArticles` 跳过 `temp/`（引擎断点快照、依赖图等工作目录），不再把 `temp/dsh-leaf-checkpoint/base/*.md` 无 frontmatter 的基线快照当成存量坏页写进 `heal.repairs` 污染写集、触发整批回滚。
  2. **`lib/article-repair.js` 精确识别 frontmatter 起点**：新增 `isRealFrontmatterAt`——`---` 闭合区间必须是 YAML 字段/列表行且非标题，正文里的水平分隔线 `---` 不再被误当 frontmatter 起点把正文吞进 YAML（此前导致 `serde_yaml` 解析失败、`cw index` 静默跳过 12 篇并整批回滚）。
  3. **断点叠加层只铺账本内页面（`fsoft_runtime.py`）**：`_apply_done_overlay` 第 3 步只把 `progress.jsonl` 账本 `changed_rel` 记录的已完成页从 `pages/` 铺回 `docsDir`，不再 `rglob` 盲铺未记账的孤儿残留，并顺手清理 `pages/` 下未记账的孤儿 `.md`；基线快照补含 `first_module_tree.json`；`ADAPTER_VERSION` 升至 7（旧断点自动重建一次干净现场）。

- **重聚类同名模块导致「写成功却被判没写」白烧提醒并回滚删页**：增量 `_recluster` 切分父模块时未清理父节点残留 `components` 且子模块名未与全树查重，产生同名 `engine_2` 叶子；`doc_guard` 按裸名只查树中第一个同名路径，导致模型在正确嵌套目录写好的页面被判缺失，白跑 2 轮提醒后抛错回滚删除。修复：① 重聚类产出的子树全层级名称与全树（含子树内部）强制去重，父节点清空 `components` 转纯容器；② `doc_guard.doc_written` 先按完整 `module_path` 精确路径判存，找不到再走裸名兼容查找。

- **单叶会话写多页与上下文无限膨胀导致的写文慢/烧 token**：① **叶子写集只留当前叶子自身页面**（`orchestrator._write_roles` 不再把祖先、`overview.md`、dependent、referrer 全塞给单个叶子会话），每个叶子在独立新会话里只维护自己那一篇文档；② **受影响父页与 `overview.md` 统一轻量汇总刷新**（Step 6.2b 对本轮变更/删除叶子涉及的父链自底向上调 `generate_parent_module_docs(..., force=True)` 及根 `overview.md`，单次 `complete` 不带工具循环，父页准确性有保障且不混进子页编辑会话）；③ **会话内历史预算管理（`lib/engine/python/context_budget.py`）**：通过 pydantic-ai `ProcessHistory` 在每轮请求前原位压缩超窗的大工具返回（`view`/`read_code_components`）与已落盘的超大 `str_replace` 参数（保留 `tool_call_id` 配对不断链），并在历史估算超 90k tokens 时保首保尾压至目标水位；④ **提示词收口与单叶请求预算收敛**：单次输出 `max_tokens` 保持 32768（避免截断长聚类 JSON 与仓库总览），默认单叶 `request_limit` 由 300 收敛至 120（显式 `requestLimit` 仍生效），增量提示词明确小步局部 `str_replace`、只写本叶页；历史裁剪保留 `old_str` 定位锚点并给折叠的 `view` 返回附行数/行段提示，避免模型因上下文丢失反复重读整页；⑤ **重聚类退化不再拍平子树**：`_recluster` 切不出 ≥2 个有效子模块时保留原有 `children` 归属与旧页面（原先会清空子树并删页压成巨型叶子），`_regenerate_leaf` 补记 `rec.pages_written` 使重写页能触发父总览刷新；⑥ **跨页签名契约与同名页定位收口**：`stale_scan` 补扫 `diff.interface`（签名/参数/基类变化但未改名的组件），父总览 `force=True` 刷新严格按完整 `module_path` 与布局落盘（不再按裸名命中其他分支同名文件），祖先链按新/旧 `module_tree` 精确匹配并覆盖已删叶子的存活父链，只刷新仍存在的祖先。

- **额度浪费全链路收口（基线不推进 → diff 膨胀 → full_fallback 全量重写 → 重试放大循环）**：
  1. **删除模块预算扩容重跑**：`entry.py` `agent_retries` 固定为 1，移除 `install_module_budget_retry`；`fsoft_runtime.py` 移除 `_run_leaf_once` 外层预算撞限扩容重跑包装（Python 侧单叶重试放大链路彻底断掉）。
  2. **编译期间新提交/工作区改动不再把整轮打成 partial 卡死基线**：质量门开启 `allowLateChanges`（并把 `consumedInputCommit` 快照 commit 与分支提交严格区分——要求 `parent === inputCommit` 且未挂任何 ref，杜绝旁支 commit 冒充快照绕过校验）；推进基线只写分支上真实的起点提交 `inputCommit`（不挂 ref 的临时快照 sha 不进 `_meta.yaml`），并同步对齐落盘 `metadata.json` 的 `generation_info.commit_id`，防止下一轮 updater 读错 `old_commit` 或触发 `full_fallback` 全量重写。
  3. **`git add` 目录 pathspec 命中 ignored 临时目录失败**：新增 `git-paths.js` `addWikiPaths`，先用 `git ls-files -co --exclude-standard -z` 枚举非忽略文件分批精确 `git add`（另处理已删除项 `git add -u`），`autoCommitWiki` 与 `commitWikiArtifacts` 共用，`.codewiki/temp/` 等 ignored 残留目录不再导致 34/34 篇文章写完后 commit 失败、基线文件滞留工作区未入库。
  4. **Token 用量统计漏计**：`llm-bridge.js` 每次上游 attempt 结束累加 `inputTokens`/`outputTokens`/`cachedTokens`，`native-run.js` 在引擎自报 `usage` 缺失或为 0 时用桥累计值兜底（流中断/切备选重发消耗的 token 不再显示为 0）。

- **修复 Windows 反斜杠路径聚类归属失败并进一步省去串行归并开销**：当依赖图 `relative_path` 为 `android\\...` 反斜杠而模型回传正斜杠路径时，旧归一化匹配失败返回空导致聚类退化为目录硬切，甚至抛 `Invalid module file coverage: missing=[...]` 或 `_structural_fallback` `KeyError`。现统一将文件归属键规范化为正斜杠，新聚类树校验前先补齐归属；聚类 prompt 去掉 `Firstly reason` 散文诱导改为直接输出 JSON（省去平均约两千 token 的解释输出），`min_modules_for_super_grouping` 由 3 提高到 10（顶层 4–10 个模块不再白跑一次 15–30s 的串行 super-group 归并）。
- **聚类模块与准备阶段全方位提速**：① 聚类 prompt 只让模型回传文件路径并去掉上下文树中的组件明细，真实仓库单次聚类输入 token 从 7985 降到 2241（-71.9%）；② 单批聚类纳入磁盘批次缓存与并发调度（原 `if True` 绕过），缓存写入加进程内文件锁合并防并发覆盖与 WinError 5；③ 兄弟子模块并发聚类（快照隔离）、多父模块重聚类并发执行并加全局聚类并发上限 6；④ 增量 Step 4 仅在模块树结构变动率 `r_tree >= tau_tree` 时才回退全量重建——此前仅 `r_leaf >= 0.5` 就回退，在树结构几乎未变时误删 31+ 篇已写文档重跑全量聚类与全量写作（本次真实 54 文件变更实测 `r_leaf=0.86, r_tree=0.00` 免回退，只增量写 19 篇）；⑤ 增量回退全量时复用已构建的依赖图（省一次全仓扫描；此前版本已落地的依赖图构建优化实测 122.31s → 约 1.5s）；⑥ 非增量聚类进度条按已完成聚类 LLM 调用数平滑推进，消除「聚类模块 0%」长时间卡死观感。

- **产物自动提交 `git add` 必失败**：`autoCommitWiki` 与 `commitWikiArtifacts` 原先在 `git add -- .codewiki CodeWiki.md` 后显式追加了 `:(exclude).codewiki/temp/dsh-leaf-checkpoint` 与 `:(exclude)...lock`，而 Git 对 pathspec 里显式点名的 ignored 路径会直接报 `The following paths are ignored` 并返回非零（截断 200 字后只剩 `…/dsh-leaf` 半截路径），导致每轮 34/34 篇文章全部写好却无法自动 commit、残留大量未提交产物。去掉多余的 exclude pathspec（checkpoint 本就由 `.gitignore` 忽略），放宽报错截断到 600 字并保留 ignored 关键行。
- **未提交改动 partial 后仍重复触发自动编译**：自动更新防死循环守卫（`auto-update-guard.js`）原先会被中间一次 `cancelled` 清零连续 partial 计数，且要等满 3 轮 partial 才暂停。现在：`cancelled` 跳过且不打断连续计数；上一轮 partial 原因是 `uncommitted-input` 且当前工作区仍有未提交源码改动时**立即暂停本仓库自动更新**（提示提交或 stash 后自动恢复），不再每半小时重烧一轮编译。

### Fixed

- 修复自动调度反复给「最新」仓库提交空增量任务、且总览同时显示「最新」与「增量 · 排队中」：
  1. **编译基线 SHA 与受管状态消费头永远错位**：`idleNativeReason` 原先硬要求 `state.json` 的 `consumedRange.headCommit === _meta.yaml:last_compiled_commit`，但 `cw meta update` 先改基线、`autoCommitWiki` 随后提交纯 `.codewiki` 产物，再加上上轮若判为 idle 轮根本不写 `state.json`（`consumedRange` 保持 `null`），SHA 永远对不上——于是每小时扫描都提交一条 `stale · 自动` 任务，排队几十分钟后跑完 `no_change` 又不推进基线，下一轮再提交（真机 `InfinityNikki Launcher-rust` 整夜空转复现）。现改为以「源码零变化 + 受管状态齐备」为主判据：当 `consumedRange.headCommit` 与基线不一致时，额外校验 `recordedHead..HEAD` 区间无源码变化（不可达则保守放行）；同时安全闸拦截非空 `forceFullReason`（下轮强制全量凭据）与带缺页/陈链的 `missingRepair`，绝不误跳该跑的任务。
  2. **根 `CodeWiki.md` 被 `change-set.js` 当成源码变更**：`isWikiProduct` 只排除了 `.codewiki/`，而插件 `autoCommitWiki` 写集同时包含根 `CodeWiki.md`（与 Python `source_surface.py`、质量门 `WIKI_PATHS` 口径不一致）。只要入口页被提交进 commit，`collectChangeSet` 就把它算成 `sourceChanges`，空闲判定永不成立。现已把 `CodeWiki.md` 纳入 `isWikiProduct`。
  3. **排队期间变成无变化，放行后不再空跑引擎**：在 `tickNative` 首次启动执行器前增加二次核对（排除 `scope=full`、`kind=full`、现场重放与取消中任务）；命中空闲时直接以 `done` 收尾（`autoCommit={committed:false,noChanges:true}`、`canAdvanceBaseline=false`）并记 note，避免排队几十分钟后起来跑一轮注定 `no_change` 的原生引擎。
  4. **面板总览与扫描计数可读性**：`cw status` 为 `clean` 且 `lastJob` 仍在 `queued` 时，元信息行改显示「源码无新变化 · 排队任务放行时将自动核对跳过」（不再并排出现「最新」+「增量 · 排队中 · 自动」）；自动更新调度统计行补充显示「无变化跳过 N」与「已有任务 N」，让「扫描 10 · 提交 4」剩下的 6 个仓库去向一目了然。

- 清理 `partial` 残余根因与双引擎并发互踩：
  1. **产物目录跨进程排他锁**：同一 `docsDir` 在同级 `<docsDir>.engine.lock` 上持有常驻 OS 文件锁（持有者 PID 记于旁路 `.pid` 文件；锁文件不删除，避免 unlink 造成双 inode 锁并存）；后来者拿不到锁且持锁进程经命令行核验确为本插件 `entry.py` 时才终止旧进程树接管，超时错误归入契约内 `engine-timeout`（可重试）。跨窗口接管或超时未死透的旧引擎不会再与新引擎并发写同一目录、互挪 `first_module_tree.json`。
  2. **非 done 重放保留现场，迟到旧执行器不碰新目录**：`startNativeRun` 的 `finally` 用本轮局部结果判断（不依赖全局 `nativeResults` 或 `job.stage` 时序）：非 done、非取消且没有新执行器已接管时保留 `docsDir` 供重放读取 `dsh_leaf_plan.json` 现场续跑；已有新执行器在跑时旧 `finally` 完全不碰目录与 Map 新句柄；任务到 `done/partial/failed` 终态时兜底清理临时目录。
  3. **模块文件归属自动收敛**：新增 `reconcile_module_file_ownership`（按原始 `relative_path` 判重，只合并跨叶重复 owner，保留所属叶子内该文件的全部组件 cid 不削 `core_component_ids`），在 Step 6.1 生成前后收敛漏图文件与跨叶重复；全局 coverage 只在 Step 6.1 收敛后校验，`run_module_agent` 不再对中途变动的树硬校验 coverage。
  4. **模块拆分/改名不再 KeyError 或漏处理**：`_generate_modules_in_order` 改为动态队列并精确下钻原路径（不按全局同名猜配）：已移除/合并的模块直接跳过（不记 `failures`），每轮迭代先扫描当前树上未处理的节点补入队列，确保局部树/新拆节点不被漏掉。
  5. **全量与 Step 6.1 模块写作也有预算扩容重试**：新增 `install_module_budget_retry` 包装 `PydanticAIBackend.run_module_agent`，撞 `request_limit` / `UsageLimitExceeded` 时先删除可能写了一半的页面再扩容重试（封顶 1000，运行期间递归子代理共享扩容预算；`request_limit` 未设置时不重试），覆盖全量、Step 6.1 与存量较小 `requestLimit` 的大模块。
  6. **slug 冲突不再丢两篇页导致 `unmapped-page` partial**：`A_B` 与 `A-B` 规范化同名时，后一篇分配唯一后缀（如 `a-b-2.md`），两篇都保留并加 warning，不再双双塞进 `unmapped`。
  7. **commit-mismatch 诊断区分「编译期间 HEAD 前进」与「分支切换」**：产物 commit 是当前 HEAD 祖先时，报错明确写出「编译期间 HEAD 从 X 前进到 Y（期间产生了新的源码提交）」，避免把用户中途合并源码分支误判成工具对不上账。

### Fixed

- 根治「增量编译每轮都在重复写同一批文章、一直 partial 永不推进基线」的死循环（三处根因一起修）：
  1. **断点跨任务持久化**：原先把冻结计划 `dsh_leaf_plan.json` 与进度放在按 `job.id` 命名的临时目录 `%TEMP%/dsh-codewiki-native-<jobId>`，下一轮新任务换了 `jobId` 根本读不到；且 `wrapped_run` 在 partial 返回末尾也调 `clear_checkpoint` 把断点删掉。现改为固定仓库 `<repo>/.codewiki/temp/dsh-leaf-checkpoint/`（已加入插件根 `.gitignore`（`.codewiki/temp/dsh-leaf-checkpoint/` 及 `.lock`）与 `git add` 显式排除 pathspec 双保险，`isStateDocPath` 同步排除保证不入受管状态），每完成一片叶子立即把账本 delta 追加到 `progress.jsonl` 并把改写的页面同步进 `pages/`，基线快照存 `base/`；仅当全部 active 叶子都完成才清理断点。下一轮（即使是新 jobId）先标准基线水合，只要 `graph_hash` 与 `_meta.yaml` 的 `last_compiled_commit` 一致（不用 git HEAD，避免 partial 提交 wiki 让 HEAD 前移误判），就从断点仓库精确叠加已完成页面/删页并跳过已完成叶子、不重算 Step 0–4。
  2. **撞 request_limit 叶子自动扩容补全**：默认 `requestLimit` 由 100 提高到 300（同步 schema、`DEFAULT_REQUEST_LIMIT`、`entry.py` 回退与设置页默认显示）；`_run_leaf_with_budget_retry` 检测叶子增量 `CallCost.error` 中的 `UsageLimitExceeded`/`request_limit`，自动把 `backend._config.request_limit` ×2/×4（封顶 1000）重试最多 2 次。每次失败尝试在重试前/最终失败时回滚 `record` 的 calls/verdicts 等账本列表（token 用量在 `usage_ledger` 独立保留），避免 `entry.py` 的 `_failed_calls_of` 因残留首次失败 call 把补全成功的整轮误判为 partial；最终仍失败的叶子不记入断点进度、半成品页面回滚到基线/前序已完成状态，同时把失败 `CallCost` 与 `errors` 写回 `record` 使 `_failed_calls_of` 如实报 partial，下次续跑只重试失败叶子。自动更新防死循环守卫按「最近一次 partial 的基线 commit / 配置指纹」比对当前值，放行后若再次连续 3 轮 partial 且基线未推进会重新自动暂停。
  3. **自动更新防顽固 partial 死循环**：新增 `lib/auto-update-guard.js`——同一仓库最近连续 3 轮 `partial` 且仓库 HEAD 与模型/预算配置（`configFingerprint`）都没变时，`autoScan` 自动跳过该仓库并每小时在日志提示一次；一旦提交了新代码（HEAD 前进）、改了编译模型/请求上限，或用户手动点编译，立即自动恢复。

### Fixed

- 修复重设计后的设置页输入框出现「双层边框 / 框中框」的样式叠加问题：宿主 `Input` 组件自带外框与圆角，与自定义的 `input` 边框叠在一起；现将设置卡片内的输入框统一改为带 `data-dscw-input` 标记的原生 `<input>`，并把边框/聚焦光晕 CSS 限定为 `[data-dscw-input]`、`[data-dscw-select]`、`[data-dscw-p-textarea]` 专属选择器（1px 描边、统一 34px 高度），不再污染内部嵌套控件。

### Changed

- 设置页（`client.js` `CodewikiCard`）界面重设计：由「多列卡片堆叠、长说明散落」改为吸顶毛玻璃分区导航（编译模型 / 增量策略 / 运行 / 调度与排除 / 原生引擎，含 SVG 图标、点击平滑滚动与滚动高亮联动）；字段统一采用「左列标签+说明、右列控件」行式布局（窄屏自动折为单列），开关行整行对齐；备选模型与按环节思考档位、tau 阈值分别收进独立子面板，tau 阈值以 4 栏紧凑展示并在标签角标标出上游默认值（0.5 / 0.33 / 0.5 / 0.3），悬停看完整说明；输入框/下拉框/文本域统一边框、聚焦光环与尺寸，自动保存状态改为吸底胶囊提示；新文案均补齐中英文词典。修复样式表只在 `<head>` 首次加载时插入的问题——现在重载时会先移除旧样式再插入，避免 HMR 后样式残留不更新。

### Fixed

- 增量断点续跑解耦为「冻结计划 + 现场直跑」：上游 `IncrementalUpdater` 拆出 `_plan`（Step 0–4）与 `_execute_plan`（Step 5–6），首轮计划一次性冻结写入 `dsh_leaf_plan.json`，完成叶子进度以 JSONL 逐行追加（替代每次重写整个断点 JSON 的 O(N²) IO），基线页快照存至 `docsDir` 同级目录；续跑不再由 Node 按 `keepPages` 还原整个目录，也不重跑图 diff、`RoutingAgent` 或重聚类 LLM（消除续跑误报 `no_change`/`full_fallback` 或重复烧 token），只还原未完成的基线页、跳过已完成叶子后直接执行剩余计划；仅当源码图哈希未变且冻结计划存在时现场续跑，否则自动回退标准基线水合走干净首轮。轮内断点/计划文件在 `isStateDocPath` 中显式排除，不入库 git。
- 移除已失效的「默认档并发上限」（`maxConcurrency`）设置项：原生引擎统一使用 `batchProvider`/`batchModel` 且模块串行执行，`maxConcurrency` 已不再传给任何请求限流器或引擎，保留在设置页只会误导；同步清理 schema、`liveConfig`、设置页表单与校验、中英文文案、`cordis.patch.yml` 与 README 示例。
- 移除工具调用「死循环卡死」检测（原连续 6 次相同工具调用 / 连续 40 轮只读不写熔断）：单模块工具循环完全交回上游原生 `request_limit` 请求预算和 `except Exception` 逐模块容错处理，不再因读代码轮次多而提前判失败中断该页；`channel_breaker.py` 只保留通道级空产出熔断与桥侧熔断码、真 429 整轮停止。`generate_sub_module_documentations.py` 恢复与上游一致、不再魔改。
- 渠道级拒绝（`access_rejected [U002]` / 4011）不再触发密集自动重提：这类错误上游常映射成 HTTP 429，桥现在通过 `isChannelRejectionFailure` 识别并透传 `rateLimitChannelRejection`，`index.js` 遇到后停止自动接力并写明换模型/手动续跑提示；普通 429 若上游给了明确冷却时间（`retryAfterMs > 15s` 或「最早可于 … 再试」）则直接等冷却再接力，不再无冷却空撞 3 次。
- 引擎日志与面板补充工具调用摘要：`llm-bridge.js` 在 200 完成请求的日志中输出本轮工具调用名与关键参数（如 `str_replace_editor(command=create path=...)`），`index.js` `nativeLogBrief` 与 `client.js` 引擎日志块同步展示，排查「只读不写 / 反复读什么」不再需要猜。
- 重构增量续跑中间层，消除「续跑即清空重跑 / 误判无变化 / 已完成删页或新页被预检误判 / 源码 exec 脆弱耦合」根因：① `hydrateDocsDir` 在续跑（`resume=true`，`keepPages` 恒为非 null 数组）时把 `module_tree.json`、依赖图、索引等元数据一律覆盖还原为受管基线（含断点为空的首轮中断场景），只保留断点已完成叶子写入的新页（含 hierarchical 子目录页），并保持已完成 DELETE 叶子删掉的页不复活、清理其余非基线孤儿 .md；由此上游 `IncrementalUpdater._run` 算出的 `diff`、`order` 与首轮完全一致。② `native-run.js` 的陈页清退 / 缺页 / overview 陈链转全量预检只在非续跑（`!resume`）执行，续跑直接交给上游原生 `repair_tree` + fallback 比值检查 + Step 6.1 处理，避免已完成删页触发 `missing` 误转全量、已完成新建页被 `staleDocPages` 误删。③ `fsoft_runtime.py` 移除 exec 改写上游源码，仅通过包装上游方法实现：包装 `LeafAgentRunner.__init__` 补齐未归属文件（上游 Step 6.1 `generate_module_documentation` 末尾有 `validate_module_file_coverage`，需防止历史未归属文件触发失败）；仅在 `resume=true` 时额外包装 `LeafAgentRunner.run` 按页跳过并回放账本，且对含 `CallCost.error` 失败调用或抛异常的叶子不写断点，保证续跑重试失败页。

### Added

- 历史自动压缩（对齐 dsh-live-compact / Penro Loop 的自动压缩控制）并扩大压缩范围：① 方案照搬 dsh-live-compact / Penro Loop 的自动压缩控制——`historyCompactionBudgetTokens`（默认 300000，0 = 关闭）：单次请求估算 token（与宿主同款快速字符启发式）超过预算时，把更早的工具返回按时间顺序替换成占位符，直至估算降到 0.8×预算（留出增长停滞带，避免每轮都改前缀导致缓存失效）；② 压缩候选从「整篇 view 读 + read_code_components」扩大到任意 ≥1600 字符的工具返回（含 view_range、str_replace 回显等），占位符附工具名、省略行数/字符数与重读提示；③ 开头两轮任务定义仍受保护，最近 `historyCompactionKeep` 个候选只在预算触发时才可能被动到；④ `index.js` 设置项 / `native-run.js` / `entry.py` / `channel_breaker.install` 三参透传；⑤ 设置页（`client.js`）补上该字段的 `SAVE_KEYS`、草稿校验、数字输入框与中英文案；⑥ `str_replace_editor` 大返回的占位符改为提示用 `view` 重读、明确不要重复执行编辑（避免诱导模型重放编辑命令）。`tests/test_tool_efficiency.py` 新增 4 项（共 14 项）通过。
- 声明支持 DSH `0.4.0-rc.1`：`engines.dsh` 由 `>=0.2.0-rc.0` 调整为 `>=0.2.0-rc.0 <0.5.0-0`（原区间在宿主 `includePrerelease` 规则下本就放行 0.4.0-rc.1，新增 `<0.5.0-0` 上界避免未适配的 0.5.0 静默加载），版本升至 `0.22.1`。

### Fixed

- 回归上游原生执行与上下文语义，彻底移除自研中间层的并行隔离和历史压缩（按需求决策）：
  - **取消自研历史压缩，完全沿用上游**：删除 `lib/engine/python/history_compaction.py`，移除 `channel_breaker.install` 的历史压缩挂载及 `historyCompactionKeep` / `historyCompactionBudgetTokens` 在 Node 下发、`index.js` schema/liveConfig、`client.js` 设置项与校验中的全部接线。上下文历史原样保留（上游原生只以 `UsageLimits(request_limit=...)` 控制单次 run 预算），不再有任何工具返回被替换成占位符导致模型乒乓重读的机制。
  - **删除并行叶子改回上游串行**：删除 `lib/engine/python/full_parallel_runtime.py`（全量恢复上游原生 `_generate_modules_in_order`）；`fsoft_runtime.py` 移除隔离工作目录 copytree、`asyncio.gather` 并行、页面合并与撞车页重跑，增量叶子直接在上游 `docs_dir` 按拓扑顺序串行调用 `LeafAgentRunner`。配置 `moduleConcurrency` 及面板输入项移除，模块执行恒为上游串行。
  - **串行保留不删目录的叶子断点续跑**：每个叶子完成后立即落盘 `dsh_leaf_checkpoint.json` 与增量记账，`resume=true` 时跳过已完成叶子继续执行；断点版本/签名变化或文件损坏时**绝不 `rmtree` 清空 `docs_dir`**，只忽略断点重跑剩余流程并原样保留已写页面。移除 `resumeBaselineDocsDir` 依赖，并修复 `native-run.js` 在 `resume=true` 时恒以 `overwrite:true` 水合基线导致已完成叶子页面被旧基线覆盖的问题（续跑改为 `overwrite:!resume` 只补水缺失状态）。
  - 新增 `tests/test_serial_leaf_resume.py`（验证严格并发度=1、模拟宿主中断后 `resume=true` 跳过已完成叶子、签名变化保留已写页面、`install_incremental_runtime` 锚点命中且无并行 `gather`），移除已退役机制的测试。

- 修复「空转重读死循环」与「取消被洗掉继续空烧」两处根因：① `historyCompactionKeep` 默认由 3 改为 -1（默认只按 `historyCompactionBudgetTokens` 300k 预算保险丝触发压缩，不再把最近 3 条以外的 `read_code_components` 代码素材压成占位符）——原默认 3 会让模型读到后面忘掉前面，跟着占位符提示反复重读同一批组件陷入死循环（真机 `job-myb5edss-0`：630 次请求 100% 带工具调用、单次输出恒 35 token、输入卡在 2.4–3 万 token、99% 缓存命中，空产出熔断永不触发）；② 占位符去掉诱导反复重读的 `Call ... again` 文案；③ `channel_breaker.py` 新增「同一 agent run 连续 6 次完全相同工具调用」与「连续 40 轮只读不写」熔断（按当前 leaf/page 名隔离并发，触发后整轮中止并按 partial 交付已写文章）；④ 修复取消标志被并发实例/心跳 flush 洗掉复活：`job-store.js` `mergeJobLists` 保证终态不被非终态旧快照复活、`cancelRequested` 不被 `dirtyIds` 本地脏对象覆盖，`index.js` `flush()` 合入本地脏对象前合并磁盘取消标记，`cancel()` 对无执行器的 `queued` 任务立即置 `cancelled` 终态并对在飞原生任务立即 `abort()`。新增 `tests/test_loop_guard.py`、`tests/verify-cancel-merge-protection.mjs`。

- 增量并行冲突合并改为「保留未冲突页、只串行重跑撞车页」（`lib/engine/python/fsoft_runtime.py` `run_leaf_order`）：原逻辑只要一个叶子改写的页面与前面叶子有 1 篇重叠（`changes & claimed`）或改动模块树，就把该叶子隔离工作区里已写好的全部 12–28 篇页面整份丢弃并在正式目录从头完整重跑（真机一次重跑再烧上百次模型请求、耗时数分钟），是断点修复后仍出现「大量请求却不产出」的重要来源之一。现在未冲突页面直接落盘保留，仅对撞车子集（模块树变更时保守全量）串行重跑；同时修正冲突分支账本对齐，保证断点 `completed` 存档的 `calls` 与实际合并进 `rec` 的 `calls` 严格相等、恢复重载不翻倍。新增 `tests/test_partial_conflict_keep.py`。

- 修复增量续跑/宿主重启接管后 100% 清空重跑、反复空烧额度的根因：① `_signature` 原先把 `extra.resumeBaselineDocsDir` 算进哈希，首次运行（`resume=false`，无该键）与接管重跑（`resume=true`，带该键）签名必然不同，触发 `_load_completed` 恢复受管基线并全量重跑；现从签名中剔除 `resume`、`resumeBaselineDocsDir`、`moduleConcurrency` 三个调度参数；② checkpoint 原先只保存记账 delta 而不保存页面正文，续跑时 `docsDir` 已被 `hydrateDocsDir(overwrite: true)` 覆盖回旧基线，跳过已完成叶子会丢失其已写页面；现每批合并落盘 checkpoint 时同步把页面快照写到 `docsDir` 同级的 `*.leaf-snapshot` 目录，恢复断点时一并写回 `docsDir`。

- 修复增量写作期间「已写篇数」长时间停在 0 篇：`fsoft_runtime.py` 的每个隔离叶子 `runner.run` 一结束（或串行冲突重跑完）就立即把 `task_record.pages_written` 累加进实时集合 `live_stems` 并输出 `DSH leaf finished pages=N leaves=d/t`，`entry.py` 探针解析该日志更新 `pagesWritten` 与完成模块数（原逻辑要等整批并发叶子全部完成并合并回 `docsDir` 才计数，同批有一个大模块未写完时已完成叶子也显示 0 篇）；面板「已合并 X/Y」措辞同步改为「已完成 X/Y」。

- 修复面板写文章阶段渲染崩溃（`ReferenceError: t is not defined`）：`articlesCountText` 与 `stageLegend` 不在 `jobCard` 局部 `t` 作用域内，改为显式传 `translate` / 使用 `tBound`；补入真实挂载 `CodewikiPanel` 并渲染写文章中原生任务的端到端断言（此前只测非写文章阶段任务，漏掉了该路径）。

- 两轴审核后续修复（增量已写篇数与全量/校验进度）：① 增量并行期 `fsoft_runtime` 在叶子进度日志附带累计去重已写页数 `pages=N`，`entry.py` 作为独立字段 `pagesWritten`（及独立 `detail` 字段）经 `contract.js`、`index.js` 透传到 `job.nativePagesWritten` / `job.nativeDetail`，面板「已写 N 篇」优先取该值，不再因按批合并而长期停在「已写 0 篇」，也不再靠解析中文逗号切 `nativeMessage`；② 全量首轮空 `docsDir` 时 `expected_total` 改用 `module_tree.json` 节点数+总览兜底，修复首篇落盘就把百分比推满到 81% 并钉死的问题；增量转全量阶段时复位 `leaf_active`；③ `ENGINE_PCT` 区间对齐 `stage_map.py` 与 Node 收尾帧（`validate/proofread` 63–92、`index` 92–95），`stageFraction` 的 validate/index 同步走 `withinRange`；④ `isWritingArticles` 限定原生通道避免旧任务显示「文章 0 篇」；⑤ 清理 `_reset_detail` 重复字段清单与测试死代码，测试补充篇数来源、validate 归一化与 Python `bridge_progress` 真实闭包断言。

- 任务面板写文章阶段读数由百分比改为已写篇数：图例当前段显示「文章 N 篇」、右上头部显示「已写 N 篇」、meta 行显示「引擎阶段 写文章中（已写 N 篇）· 当前正在写的模块」并复用 `job.nativeMessage` 详情（去掉重复的独立「已写 N 篇」项）；进度条宽度与整体百分比仍按原阶段进度计算不变。
- 任务面板卡片顺序跳动与写文章进度钉死修复：① 进行中任务卡片改为按创建时间 `createdAt` 稳定排序（原按 `updatedAt` 排，多任务心跳交替刷新导致上下换位）；② `client.js` 按引擎真实整体百分比区间归一化各阶段完成度（`articles` 段在引擎 54–81 区间、`validate` 81–90、准备段 `env/graph/cluster` 各自归一化），修复刚进写文章段总进度直接跳到 49% 且长时间不动的问题；③ `fsoft_runtime.py` 增量叶子循环通过 `codewiki.src.be` logger 输出 `Updating leaf` 与 `DSH leaf progress: done/total (running|merged)`（此前 `fsoft_runtime` logger 不在探针挂载的命名空间下，`Updating leaf` 从未被收到），`entry.py` 据此显示「已合并 X/Y 个模块，正在写 …」并按 `done/total` 计算写文章进度（原按整批落盘后的 mtime 变化计数，批内长时间为 0）。新增 `tests/verify-panel-order-progress.mjs`。

- 单任务效率（工具调用与链路损耗）：① 生成/更新提示词与工具描述新增 `<TOOL_EFFICIENCY>` 批量调用指南：独立工具调用合并到同一响应并行执行、`read_code_components` 一次传入全部 id、不复读提示词或历史里已有的内容（更新提示词明确 CURRENT_LEAF_PAGE 已内嵌、不再 view，新页一次 `create` 写完）；② Mermaid 校验按图内容缓存（只缓存 valid/invalid；同一图跨多次写入不再重复校验），远程 mermaid-py 校验超时由 15 秒降为 3 秒（`MERMAID_VALIDATE_TIMEOUT` 可调），超时后本进程停止远程校验；③ 历史压缩扩展到旧的 `read_code_components` 工具结果（与整篇读共用 `keep_recent` 保留窗口，占位符附 id 与重读指引）。新增 `tests/test_tool_efficiency.py`（10 项）。
- 吞吐统计：桥日志新增 `ttftMs`（首 token 等待）与 `decodeMs`（生成阶段耗时）分解；原生任务把每次桥请求的 output token / 耗时 / ttft 记入 `job.tpsSamples`（最近 200 个），`jobSummary.tps` 按生成阶段（总输出 token / 总 decodeMs）给出 tok/s，并附 `avgTtftMs`；面板活跃任务徽标显示 tok/s + 趋势线，`codewiki_progress` 增加「吞吐」「用量」行。新增 `tests/verify-tps-stats.mjs`（4 项）。
- 429 限流不再等待冷却：模型桥遇到 `RATE_LIMIT`（HTTP 429）立即判本次请求失败，不再按 `providerRetryAfterMs` 退避重试；引擎侧 `channel_breaker` 把 429 补成整轮判停（已写文章仍按 partial 交付），并关掉 openai SDK 自带重试（默认 max_retries=2 会在 429 后自行退避）。任务收尾后由 `index.js` 自动重新提交同仓库的新编译任务接力（job 记 `relayOf` / `relayCount`，stale 任务保留 `prebuiltTasks`）。连续 3 个任务都 429（视为所有节点都被判定限流）才按冷却时间（`rateLimitRetryAfterMs`、错误里的「最早可于 … 再试」或默认 60s）等待后再重提，冷却后继续接力不放弃。`ACCOUNT_QUOTA` / `QUOTA` 额度耗尽不算限流、不触发接力。新增 `tests/verify-rate-limit-relay.mjs`（6 项）。

**原生引擎「经常性部分完成（partial）」三类根因治理与上游 `bfa95b6` 同步。**

- 模型桥吞掉上游错误帧导致整轮误熔断（本机近 30 个任务中 12 个 partial 里占 7 个）：DSH 把上游零正文（`EMPTY_RESPONSE`）、限流（`RATE_LIMIT`）、5xx 等收敛为 `finish(reason={kind:'error'|'aborted', failure})` 终止 `llm.stream()` 而不抛异常，旧桥把它折成 HTTP 200 + 空 `content` + 非法 `finish_reason='error'`，客户端不会重试、Python 端当成「模型连续 3 次空产出」直接熔断。现 `openai-bridge.js` 新增 `finishFailureToHttp()`（`finish_reason` 绝不返回 `'error'`），`llm-bridge.js` 在桥内对可恢复上游错误做带 `providerRetryAfterMs` 的指数退避重试（默认 4 次，不计入空产出游程、对客户端透明）；流式响应在首个正文/工具分片前先缓冲，确认非错误流再写 200 SSE 头；重试耗尽后按真实状态码（429/400/401/502/504）回 HTTP 错误；已输出流内正文后失败则发 OpenAI 流内 `error` 对象结束（绝不发正常 finish）；持续上游失败连续 12 次同样触发整轮熔断保护。
- 增量轮 `module_tree.json` 被全量并行合并语义污染（4 个 `Wxxy-CampusLogin` partial）：`full_parallel_runtime.py` 此前在进程级永久把 `_merge_tree` 挂到 `file_manager.save_json`，增量 Step 4 重聚类产生的权威新树 `new_tree`（需要删旧模块/改组件归属）被强制并集合并，抛「组件归属不一致」整轮失败。现用 `contextvars` 将合并严格限定在 `_run_parallel` 并行窗口内（`parallel_tree_merge_scope()`），窗口外一律走权威覆盖写。
- 首次编译/脏工作区/编译期间 HEAD 前进而推不动基线：`collectChangeSet` 在 `missing-base` 时不再返回空壳 `ok:false`，照常采集 HEAD 与四路未提交改动，使首次脏工作区能合成工作区快照并喂给质量门；`entry.py` 新增 `_align_artifact_commit`，在 `generate`/`update` 出口把 `metadata.json` 的 `generation_info.commit_id` 对齐本轮实际消费的 `commitId`（消除增量中断后沿用旧水合 commit 造成的 `commit-mismatch`）；`assessBaseline`/`gateNativeOutput` 新增 `inputCommit`（编译前 HEAD），当编译期间 HEAD 仅因 `.codewiki/`、`CodeWiki.md` 提交而前进（源码树与输入完全一致）时不再误判 `commit-mismatch`，源码真有新提交仍照旧拦截。
- 上游锁定从 `7fcf9354` 推进到 `bfa95b6b`（`UPSTREAM_COMMIT`）：同步 `pyproject.toml` 依赖安全下限与 `locked-requirements.txt` / `constraints.txt`（169 条），升级 `filelock>=4.2.1`（连带 `litellm` 升至 `1.115.1` 以满足其 `filelock` 上界）、`logfire>=5.6.0`、新增 `brotli`/`tornado`；`pip check` 零冲突，`probe-no-llm-graph.py` `ok: true`（R1–R5 全过），vendored 分析器 14 项等价与 6 项变异验证通过。新增 `tests/verify-partial-rootcauses.mjs`（9 项，含真实 OpenAI SDK 协议与快照/质量门链）与 `tests/test_engine_partial_guards.py`（4 项）。

- `workspaceFilterPaths` 兼容 DSH 0.4.0 环境模型：`Workspace.path` 在 0.4.0 已移除，改为读取 `defaultEnvironmentId` 并经 `registry.environments.mainDirectory(id)` 取主目录（0.3.0 仍读 `w.path`）。修复前在 0.4.0 下该函数返回 `null`，导致 `workspaceOnly` 面板过滤与自动调度工作区白名单静默失效（非工作区仓库会被自动编译）；单个未知环境跳过并告警，工作区非空但路径全部解析失败时返回 `[]` 拦截自动编译，不退化成 `null` 全量放行。

### Performance

**侧边栏「编译任务 / 仓库总览」加载提速，不再空态闪烁或超时假死。**

- 端点热路径去阻塞：`/jobs` 改走 `list({ panel: true })` 与 `isDeadCompileTarget(cwd, { cachedOnly: true })`，不在 HTTP 事件循环里同步 `spawnSync git` 或全盘扫源码目录；终态任务 `taskList` 清空、`blockers` 截 3 条并附 `blockerCount`。`/logs` 改走 `service.findSummary(jobId)`，不再为查一个任务跑全量 `list()` 摘要。
- `/repos` 并发与缓存：多仓 `cw status` 用 `mapLimit(8)` 并发执行（去掉每仓第二次 `cw path` 子进程），单仓超时从 20s 收紧到 8s；结果缓存 30s，过期时先返回旧结果并后台单飞刷新（SWR），响应附 `stale: true`；`computeReposSig` 纳入已知仓库清单避免新登记仓库签名不变。`cw status` 非零退出或超时且 stdout 无明确状态时返回 `state: 'error'`，不再谎报 `clean`。`articleCount` 只数非 `_` 段可见 `.md`。
- 任务存储读取：`JobStore` 新增 `loadIfChanged()`（签名含主文件 `mtime/ctime/size/ino` 与 `.corrupt` 隔离标记；`load()` 前后签名一致才缓存，`writeAtomic` 核对 rename 后 inode 未变才缓存），面板轮询不再每次全量 JSON.parse 任务文件，也不会漏掉外部新增 `.corrupt` 标记导致 fail-closed 失效；导出 `jobSummary(job, { panel: true })` 面向面板裁剪字段。合并回主题分支 `merge --no-ff` 补 `--no-verify`，与 `commit` 一致不被 husky/commit-msg 拦截。`isDeadCompileTargetAsync` 回退改走纯异步 `scanRepoFilesAsync`（去掉同步全盘扫描）。
- 客户端渲染：默认落在「总览」页且不预拉 `/jobs`（进「任务」页才拉）；总览组件常驻挂载、切走仅隐藏 DOM 并暂停轮询（`active`），切回不闪「0 仓库 / 还没有可编译的仓库」假空态。`ReposTab` 分首次 loading / 错误可重试 / 就绪三态，`stale: true` 且无 `refreshError` 时 800ms 后自动补拉（有 `refreshError` 直接展示错误并交 10s 周期重试，不再 800ms 死循环）；活动任务存在时即使 `/jobs` 载荷不变也刷新渲染以保证耗时/ETA 走动。`apiGet` 增加 15s `AbortSignal.timeout`。
- 实测：8 个本机真实仓库冷缓存 `/repos` 从 939ms 降至 219ms（约 4.3×），热缓存约 8.9ms；真实 React DOM（Edge headless + 宿主 React 19）首屏仓库列表约 190ms 出现，切 Tab 往返无假空态。

### Fixed

**原生编译提交产物与基线的原子性、可恢复性缺陷。**

- `native-state.js` 的状态采集（`isStateDocPath` / `captureDocsDir`）排除 `*.prev.json` 与 `dsh_leaf_checkpoint`，不再把上一轮快照或检查点混入状态底稿；`buildStatePayload` 不再从 `prev` 继承 `forceFullReason`（避免一次失败后永久强制全量）。
- 依赖图重建（`native-run.js`）`hydrate` 使用 `overwrite: true`，防止旧缓存污染新图；`persistState` 仅在 `done + canAdvance + capture 齐全` 时写入；idle 轮不写状态文件；`noChangeDrift`（引擎报 `no_change` 但受管旧图与新图在该文件上的组件增删/`body_hash`/签名/依赖边确有变化）写入 `forceFullReason` 与 `blocker` 而非静默跳过；纯顶层 import/注释/格式等非组件文本改动导致的正常 `no_change` 不误判为漂移（避免正常增量被降级 `partial` 并误触发下一轮全量重建）。
- 提交器（`apply-plan.js`）：`isArticleProductPath` 只统计 `.codewiki/` 下非 `_` 段的 `.md` 正式文章（`CodeWiki.md` 入口、`_index.md`、状态目录都不算「已产出文章」）；`commitWikiArtifacts` 只检测真正的 `MERGE_HEAD` / `CHERRY_PICK_HEAD` 与 `rebase-merge` / `rebase-apply` 目录（不再因普通 rebase 的 `REBASE_HEAD` 或残留文件误拒提交）；`CodeWiki.md` 入口统一 `entryMode='keep'`（保护仓库手写入口不被覆盖，含无「人工维护」标记的既有入口）。

### Performance

**检索索引、引擎记录与 LLM 熔断链路开销收敛。**

- 本地搜索（`lib/search/store.js`）：`reconcileNow` 对账查询去掉 `content` 大字段 SELECT；`searchCjkLexical` 先用 SQL `LIKE ... ESCAPE` 预筛（最多 400 个 token 超集）再走原 JS 打分，避免全表扫；`watchEventRelevant` 对 code 语料排除 `.git` / `.codewiki` / `node_modules`，wiki 语料只放行可见文章与非 `_` 段的目录路径（目录改名/删除不漏对账，同时排除 `_native-state` 与 `.json` 等非文章文件），减少无关文件触发的重索引。
- 上游引擎（`vendor/fsoft-codewiki`）：`UpdateRecord` 历史记录设 `HISTORY_LIMIT=12` 上限并剥离 `usage.calls`、去重（此前每次 LLM 调用全量追加 `calls` 数组导致状态文件随轮次平方膨胀）；`doc_generator._finish_usage` 补写 `append_update_history`；`llm_services` 遇 `empty_response_breaker` 直接抛出，不再污染 `_CACHE_UNSUPPORTED` 缓存能力标记；`cluster_modules` 映射解析加固、`ThreadPoolExecutor` 默认 4 并发处理模块 fallback 命名，并让 `ChannelBreakerTripped` 穿透不吞。
- 熔断（`channel_breaker.py`）：patch `create_fallback_models` 与全部 `call_llm` 绑定，确保子模块导入早期绑定后熔断依然生效；`note` / `note_compaction` / `trip` 加 `threading.Lock` 保证并发批次下计数与熔断置位原子、异常在锁外抛出。

### Added

- 新增回归测试：`tests/verify-panel-workspace-perf.mjs`（8 项，HTTP 端点 + SWR/tick 故障注入 + vm mini-React 客户端渲染）、`tests/verify-artifact-commit-perf.mjs`（13 项）、`tests/verify-search-index-perf.mjs`（6 项，含深层目录源码探测、半截 `.corrupt` 标记与 Unicode 折叠 LIKE 超集一致性）、`tests/test_batch3_perf.py`（11 项 unittest）、`tests/browser-panel-harness.mjs`（真实浏览器 DOM 验证脚本）。全部在当前代码通过，且四组单测在基点 `02a6e62` worktree 上均失败（先红后绿）；宿主 Electron 下 `tools/search/run-tests.mjs` 21 个搜索测试文件全过。两轮独立审核的必改项（含 `.corrupt` 签名与缓存掩盖绕过、运行期 `jobs.json` 损坏触发 `tick()` 未处理 Promise 拒绝、`scanRepoFilesAsync` 漏扫深层目录、SWR 刷新异常漏写 `refreshError`、`merge` 补 `--no-verify`）均已先写红测试复现、修根因后转绿并做变异验证。

### Added

**有编译 CodeWiki 的仓库里，CodeWiki 工具与 Wiki 命中获得最高优先级。**

- 系统提示新增 `codewiki:compiled-wiki-first` section（order 1，紧跟 `DEPLOYMENT_PERSONA_PREFIX`，位于其它指导之前）：当 `.codewiki/` 下存在对外可见文章时注入【CodeWiki 优先】指引，要求先 `codewiki_search` / `codewiki_read`，仅需精确原码或工具覆盖不到时回退原生 grep / read；受 `updateReminder` 与 `searchEnabled` 开关控制。
- `codewiki_search` 在同一条件下不传 `corpus` 时默认 `both`；`both` 融合（auto 标识符/自然语言、exact、symbol/references）把 Wiki 命中权重设为 5，高于代码双路合并与上下文增益，保证 Wiki 首位命中（5/61 > 3×1.35/61）排在代码前（后续低名次命中仍按 RRF 得分排序）。显式 `corpus=code` 仍只搜源码；`regex` 与原生回退保持原顺序。无编译 Wiki 的仓库保持原默认 `code`。新增 `lib/compiled-wiki.js` 统一“已编译”判据（与搜索对 Wiki 文章的可见性判据一致）。
- 验证：新增 `tools/search/test-wiki-priority.mjs`（默认 both 与 Wiki 优先得分/排序、显式 code 隔离、无编译/仅骨架不启用、auto 标识符与 symbol 路径权重、代码双路叠加 recent/graph 满加成的最坏场景、section order 对照真实 DSH 0.3.0-rc.4、两个开关与 volatile 配置）；全部 21 个搜索测试文件通过（ELECTRON_RUN_AS_NODE=1 + DSH_CHECKOUT，`tools/search/run-tests.mjs`）。真实仓库运行源码版 `codewiki_search`：默认 exact 查 `createJobService` 前 6 条全为 `.codewiki/modules` 文章；默认 auto 查 `编译任务 失败 自动提交` 前 6 条也全为 Wiki 命中。

### Fixed

**`codewiki_read` 用搜索 ref 读取时的输出渲染崩溃。**

- 原生 read 的 `output.render` 会在渲染阶段读取 `args.file_path`；`codewiki_read` 用 `ref` 调用时入参没有 `file_path`，真实宿主报 `tool "codewiki_read" returned invalid output: output.render failed: Cannot read properties of undefined (reading 'trim')`。现在保留原生 output 的 schema 与其余字段，仅在 `ref` 调用时用已读结果回填 `file_path` / `offset` / `limit` 再调用原生 render；`file_path` 调用原样透传。
- 验证：`tools/search/test-real-read.mjs` 增加真实原生 read 的 ref 渲染断言（含 120 行大文件 ref 窗口的字节截断 `Output capped` 页脚；修复前在同一处失败，修复后输出 `<path>` 与行号正文）；`test-registration.mjs` / `test-ptc-registration.mjs` 更新 output 断言。

- 新增 `tools/search/test-ptc-registration.mjs`：直接加载运行版 DSH 的 Cordis、ToolsService、SystemPrompt、PtcToolRegistry 与 dsh-scope，用真实 agent 作用域建立 PTC 根，验证已有 agent（`agents.list()`）与插件加载后新建 agent（`agent/created`）两条路径都会把 `codewiki_search` / `codewiki_read` 绑定进 PTC SDK，且 `codewiki_read` 保留原始 `read` 的 `output` 与 `presentResult`；卸载后两个 agent 的 `codewiki_*` 绑定都被清理。
- 红验：临时去掉 `tools.visible(agent)` 回退或改回读取未注入的 `rc.config`，该测试都在 3 秒等待后断言失败（exit 1）；恢复后通过。

**修复搜索工具在真实 Cordis 4.2.1 作用域下仍未注册的问题。**

- `agent.ctx.inject(['tools'], rc)` 回调里读取了 `rc.config`，但 `config` 不是声明的注入服务，运行中的 Cordis 直接抛出 `cannot get property "config" without inject`，回调中断导致两个工具都没有注册。现在直接使用插件自己的 `config`；注册测试的 mock 作用域也改为严格 Proxy，读取未声明属性会抛错，并补充与运行版 0.3.0-rc.4 Cordis/ToolsService 的真实最小复现验证。

**PTC 根注册表下 `codewiki_search` / `codewiki_read` 现在可以正常注册。**

- PTC 根注册表的 `tools.get('read'/'grep')` 只返回 `run_code`，原实现取不到原始工具定义后静默提前返回，导致重启后会话里没有两个搜索工具。现在优先从 `tools.get(name, agent)` 获取，拿不到时回退 `tools.visible(agent)` 读取该作用域真实可见的定义。
- `codewiki_search` 补上 DSH 必需的 `output: { schema, render }`，`codewiki_read` 保留原始 `read` 的 output 声明；注册测试改为 PTC 形态（`get` 只返回 `run_code`，`visible` 提供原始工具，并校验 `output.render/schema`）。
- 验证：搜索测试 19 文件全绿；真实 DSH `assertSupportedJsonSchema` 校验通过。

### Added

**新增独立于 Wiki 生成的本地代码 / Wiki 索引与 `codewiki_search`、`codewiki_read`。**

- 首次搜索按需建立 SQLite FTS5 trigram + unicode61 索引；复用固定版本 FSoft 的 `AnalysisService` 生成符号与调用行，不调用生成入口、不写 `.codewiki/`。`auto` 对标识符执行结构/精确双路 RRF，自然语言使用 BM25 与中文 bigram；`regex` 和远程调用保留 DSH 原生 grep 语义。
- 统一有界 hits、分页游标、`path` / `include` 范围、`code` / `wiki` / `both` 语料、当前会话最近读取提升与调用图 PageRank。`codewiki_read` 保留原 read 的 canonical 输出、展示、执行主机和 `fs/observed`，引用带当前 revision / 文件 hash，新鲜度失配直接拒绝。
- 新增设置页总开关与等待预算；基础检索默认开，语义检索默认关。搜索在启动时关闭不会加载搜索模块，运行中关闭会拒绝新调用并暂停 watcher 后台重建。
- 真实验证：19 个搜索测试文件全绿，包含真实 DSH grep / read 定义和随包 ripgrep；修复了 lossless JSON 缺省参数与 1-based read offset 两处契约偏差。损坏 SQLite 隔离重建、冷启动回退、分页失效、远程回退、Git ignore、中文、生成模块零加载均有回归。
- 性能：本仓暖态 p50 原生 30.68ms → 索引 15.64ms（1.96×），p95 37.82ms → 20.56ms；FSoft 多语言仓同源码范围 p50 27.83ms → 15.85ms（1.76×），p95 33.25ms → 24.34ms；ripgrep 真实仓 p50 24.92ms → 15.13ms（1.65×），p95 30.99ms → 19.45ms；20,000 文件合成树 p50 523.35ms → 15.59ms（33.57×），p95 550.28ms → 23.10ms。三组 exact 均与原生集合一致。
- 任务级：24 个由原生声明行独立定位的真实任务重复 3 轮，共 72 次测量，Recall@10 = 100%，全部找到目标，工具调用中位数 3 → 2，降低 33.3%。生成依赖图、模块树与状态文件 SHA-256 均与改动前一致。详见 `docs/search-index.md`。

**首次编译确认改用 DSH 原生提问卡片，并支持在用户确认下取消排除项。**

- 以前仓库尚无 CodeWiki 时，`codewiki_generate` 只在结果 notes 里让模型「先问用户『要为这个仓库建 CodeWiki 吗』」——确认发生在会话正文里，模型可能反复追问、漏问，或把问题转成文字而不弹选项。现在工具在首次编译闸门里直接调用宿主 `userQuestions.ask`（与 `ask_user_question` 同一套交互卡片），向用户抛出两个选项：
  - **确认**：继续全量编译并提交后台任务（不需要用户再点第二次，也不再问第二遍）；
  - **不编译（加入排除项）**：把仓库写入 `excludePaths`（经宿主 `configEditor` 持久化，volatile 热生效、不重启插件、不丢 JobService 内存状态），返回 `state=excluded` 并在结果里告知模型已按用户选择处理。
  - 用户跳过 / 取消 / 自定义回答时不提交编译；提问服务不可用、没有可用会话（子代理）或提问抛错时降级为 notes，指明用户可在侧边栏 CodeWiki 面板点「确认编译」或由有会话的模型再次调用，绝不把「工具失败」当成「用户同意」。
- **取消排除**：`codewiki_generate` 新增 `unexclude` 参数（布尔）。用户明确要求取消某仓库的排除项时，模型传 `unexclude=true`；工具先弹确认卡片（「取消排除并编译」/「仅取消排除」/「保持排除」），用户点选取消排除后才移除所有覆盖该仓库的排除条目（父目录项会在卡片 detail 里提示影响范围）。模型单方面调用、用户跳过、保持排除或提问失败都不改配置；`configEditor` 不可用时抛出明确错误。
- 排除项增删共用纯函数 `splitExcludeList` / `matchingExcludeItems` / `addExcludeItem` / `removeExcludeItems`；`schedState.excludeVersion` 让仓库总览缓存立即失效，首次确认选「不编译」时同时从 `pendingConfirm` 摘掉该仓库；`codewiki_update` 走同一条首次确认路径并同步渲染 `excluded`/`unexcluded`（schema 也暴露 `unexclude` 并透传给 generate 路径）。
- 审查修复：首次编译闸门不再以调用方传 `scope=full` 作为放行条件（那只是模型自选的编译范围，不是用户同意；只有面板 `confirmed` 或本次卡片确认才放行）；降级 notes 不再引导模型传 `scope=full` 绕过。
- 验证：`node tools/verify-confirm-ask.mjs`（27 项）用真实 `bin/cw` 在临时 git 仓库跑 `cw status`/`cw init`，`userQuestions`/`configEditor` 用测试替身，覆盖确认、排除、跳过、自定义回答、提问失败、无服务、无 agent、`scope=full` 不能绕过卡片、取消排除三种选择、父目录项、配置写入失败与 `codewiki_update` 渲染/unexclude 确认；`node --check index.js` 通过。

### Fixed

**设置页「按环节设档位」的选项跟随当前所选模型。**

- 之前四个环节下拉无条件追加 `GENERIC_EFFORTS`（off/low/medium/high/xhigh/max），模型目录只声明 `high`（如 WorkBuddy 的 Hy4 flash）时仍能选出模型不支持的档位；目录读取中/失败时也没有与主「思考程度」下拉同步。现在两处共用同一份 `effortChoices` 判定：模型声明了档位就只列目录档位（旧配置里不在目录的当前值保留为选项，避免静默丢弃），未声明才退回通用档位，读取中/失败显示相同提示。
- 验证：`node tools/verify-effort-options.mjs` 用微型 React hooks 运行时渲染真实 `client.js` 设置页组件，8 项全过（模型声明 high、声明 low/high、未声明、旧配置保留、读取失败/读取中/未选提供商提示、主下拉与按环节集合一致）；同一脚本对旧版 `client.js` 8 项中 7 项失败（退出码 1）。`node --check client.js`、`node --check tools/verify-effort-options.mjs` 通过。
- 未做重启 dsh 后的插件页实测：本会话无法访问 DSH 宿主地址（wincu 策略拒绝）；按 README 要求的实测需刷新/重启宿主后人工确认。

**退役补丁层时丢掉的两处覆盖，评审发现后已补回。**

1. **调用点级探针是恒真的**。`probe-graph-callsites.py` 原先在**同一个进程**里连跑两次
   `collect()`，靠在两次之间往 `sys.path` 插插件目录来切换实现。补丁层还在时那样可行，
   补丁层删除后 `codewiki` 第一次 import 已进 `sys.modules`，第二次改 `sys.path` 完全不生效
   ——baseline 与 patched 跑的是同一份源码，「0 差异」因此**必然**成立。改为两份源码各起一个
   子进程，并加 `_sources_differ()` 防呆（两份源码相同直接退出码 3）。文档里三行「关系级
   0 差异」已用修好的探针重测（2047 / 1365 / 2475 条关系，均 0 差异）。
2. **行为回归测试被一并删掉，没有迁移**。`test-graph-runtime.py`（48 项）与
   `verify-graph-runtime-tests.py`（13 条变异）里有一半不是在测补丁，而是在测「优化后的
   分析器与本该等价的语义」——Java 类节点进键、Scala 位置桶、C++ 最内层块、JS 重复声明
   顺序、TS 里 new 优先于类型标注。这些语义在 vendor 源码里同样必须成立，删掉等于在源码化
   过程中丢了覆盖。新的 `test-vendored-analyzers.py` 把它拿回来：14 条用例在
   `.probe-fsoft/src` 与 `vendor/fsoft-codewiki` 上各跑一个子进程，逐项比组件集与
   `(caller, callee, call_line)`；`verify-vendored-analyzers.py` 做 6 条定点变异，
   全部变红。不写死期望值，是因为那样要先相信自己对的产物判断是对的——而上一轮已经证明过
   这种自信会错（把 Ruby 判成「线性、无此问题」只是因为用例没触发热点）。

### Compatibility

**DSH 0.3.0 适配：面板六个端点从 401 恢复，工具契约与客户端在 0.3.0-rc.1 上实测通过。**

0.3.0 起 `WebRoute.auth` 省略即按 `'required'` 处理（`packages/host/webserver/src/index.ts`
的 `authPolicy`：`auth ?? 'required'`），请求先过 `webserver/authorize` 找 Peer。插件的
`/api/codewiki/*` 六个端点是自己注册的裸 HTTP 路由，面板用 `fetch` 调它们、不带任何凭据，
因此全部被 401 挡掉——面板既不显示任务，也提交不了编译。真机复现（0.3.0-rc.1，
`E:\software\deepseek-harness` HEAD `4a2fe02`）：`GET /api/codewiki/jobs` 无论带不带 URL 上的
web token 都是 `401 unauthorized`，而同一进程的 `/api/codewiki/models`（走宿主 llm 服务）同样 401，
说明拦在路由层而不是业务层。

修复是给六个注册显式声明 `auth: 'anonymous'`。访问边界没有因此放宽：修复后逐个实测
`jobs` / `repos` / `logs` / `models` / `model-efforts` 全部 `200`，`control`（`POST {"action":"refresh"}`）
也是 `200`；而带非回环 `Host` 头的同一请求仍是 `403`（handler 里的 `isLoopbackRequest` 判定），
0.3.0 的 `connection` 监听器还会先做一层 Host/Origin 栅栏。0.2.2 侧没有这层概念——它的
`WebRoute` 只有 `kind`/`path`/`handler`，`register()` 只按 kind/path 入表，因此多一个键无副作用。

同一轮在 0.3.0 上核对并实测的其余契约点（均无需改动）：

- 工具注册：0.3.0 的 `assertToolDefinition` 是内部函数、不对插件导出，因此按它的判据逐条核对
  （`output.render` 为函数、`execute` 为 async、`timeoutMs` 为正数、非保留名 `run_code`），并用它
  确实导出的 `assertSupportedJsonSchema` 校验四个工具的输出 schema——全部通过。
- `ctx.agents` / `ctx.llm` / `ctx.inject` / `ctx.effect` / `agent/created` / `systemPrompt`：
  0.3.0 均保留；提醒注入与官方 `file-reference-local` 的写法一致。
- 客户端：`slots` / `locale` / `configForms` 服务与 `plugins.item`、`main`、`sidebar.panellist`
  槽位保留，`<包>/client` 与裸包名在模块表里归一（`stripClientSuffix`），根导入仍解析。
  无头 Chrome 实测 0.3.0 页面：侧栏 CodeWiki 条目渲染，面板拉到任务与仓库总览，控制台零错误。
- `engines.dsh` 保持不带下界以外的约束：0.3.0 的判定用 `includePrerelease`，`>=0.2.0-rc.0`
  对 `0.3.0-rc.1` 成立，不会被 bundle 层跳过。

一处**未能**在本机验证：该机的 0.3.0 客户端是本地构建（`0.3.0-rc.1-4a2fe02-dirty`），
`@deepseek-ai/dsh-client-ui-plugin-manager` 激活失败（`require("@deepseek-ai/dsh-plugin-manager/grammar")
missed the module table`），插件管理页整页起不来，所以 `plugins.item` 的设置卡片没有可见入口可测。
这是该构建产物自身的外部依赖漂移，与本插件无关；卡片注册参数与 0.3.0 官方插件页传入的
`{ view: 'summary' | 'page', form }` 一致。

### Architecture

**FSoft Python 引擎源码进仓库（`vendor/fsoft-codewiki`），运行期补丁层退役。**

此前引擎以 editable 方式装在 gitignore 的 `.probe-fsoft/src`，因此性能修复只能写成运行期
补丁层 `lib/engine/python/graph_runtime.py`（11 条补丁，728 行）。补丁层有两个固有代价：

1. **「装不上」与「已修好」两种状态在运行期混在一起**。补丁按方法名 `getattr` 找锚点，
   上游改名后它静默不装、图仍然正确只是慢——这个失效模式只能靠专门的探针发现。
2. **源码修好后补丁会再包一层**。实测：11 条补丁在已修复的源码上全部「安装成功」，
   同一份记忆化被叠成两层缓存。产物指纹一致（`73c13b9e890c331d`），但白付一层调用。

现在修复是 `vendor/fsoft-codewiki` 里的普通代码（见该目录 `FORK.md`），editable 安装直接
用那份源码，`graph_runtime.py` 与其配套的两个测试脚本一并删除。实测同一份源码两种形态：
补丁版 1.36 s / 源码版 1.27 s，产物逐项相同。

**顺带修掉一个隐式耦合**：源码分析面的排除规则（`vendor/`、`.codewiki/`、孤立 gitlink）
原先长在 `entry.py` 里。而 `entry.py` 是协议入口，**模块顶层就把 `sys.stdout` 换成协议
守卫**，任何 `from entry import source_exclude_patterns` 的调用方 import 瞬间自己的 stdout
也会被换掉——探针的 `print(json)` 全进 stderr，父进程读不到，表现为「构建没有输出 JSON」。
规则抽到 `lib/engine/python/source_surface.py`，两件事解耦；`entry.py` 保留 re-export。

`vendor/` 必须在分析面之外：它是 tracked 且非 gitlink，`use_gitignore` 与
`dangling_gitlink_patterns` 都挡不住。实测不排除时本仓依赖图从 556 个组件膨胀到 2188 个
（146 个上游文件被当成项目源码）——正是 0.16.3 那次 45 分钟零产出事故的形态。
排除由 `source_surface.VENDOR_PATTERNS` 负责，换 vendor 目录时要同步。

### Performance

> 这些修复现在**直接改在** `vendor/fsoft-codewiki` 的源码里（原来在运行期补丁层，
> 见上面的 Architecture 段）。k 值用同一台机、同一天、同一构造重测。

- **Java** `java.py:_find_variable_type`：按 `(最近方法节点, 最近类节点, 变量名)` 记忆化；k **1.57 → 1.10**。
- **Kotlin** `kotlin.py:_find_variable_type`：按 `(最近方法节点, 最近类节点, 变量名)` 记忆化；k **1.63 → 1.03**。
- **C#** `csharp.py:_find_variable_type`：按 `(最近方法/构造器/局部函数节点, 最近类型节点, 变量名)` 记忆化；k **1.53 → 1.00**。
- **C++** `cpp.py:_find_variable_type`：按 `(最内层 compound_statement/field_declaration_list/translation_unit, 变量名)` 记忆化完整祖先链结果；k **1.63 → 0.95**。
- **Scala** `scala.py:_find_variable_type`：按 `(最近方法节点, 最近类节点, 变量名, 同名声明位置桶)` 记忆化，位置边界本身也按前三项缓存；k **1.74 → 0.95**。
- **Ruby** `ruby.py:_receiver_class`：按 `(最近 method/singleton_method 节点, 变量名)` 记忆化；k **1.85 → 1.03**。

前后两端都是本机实跑：修复前用 `probe-graph-scan-scaling.py --no-patch`，修复后用默认模式，
14 种语言各一次完整运行。100 调用用例的热点命中均为 100（JS 为 200——一处调用点会问两次）。

**缓存键不是统一的，这六处的语义各不相同**，照抄 JS 的 scope 表会算错：

| 语言 | 答案由什么决定 | 依据 |
| --- | --- | --- |
| Java / Kotlin / C# | 最近方法节点 + 最近类节点 + 变量名 | 方法层失败会继续查类成员，两层都要进键 |
| C++ | 最内层 block + 变量名 | `cpp.py:538-549` 沿整条祖先链逐层搜、首个命中即返回 |
| Scala | 方法 + 类 + 变量名 + **同名声明位置桶** | `scala.py:585-587` 只搜调用点**之前**的声明 |
| Ruby | 最近 method 节点 + 变量名 | `ruby.py:860-865` 从方法根正序 DFS，调用点位置不参与 |

Scala 与 C++ 是最容易错的两处：前者若只按方法缓存，会把"声明前解析到类字段"的答案错误复用到
声明之后；后者若只按 `function_definition` 缓存，内层块的同名声明会污染外层。

类节点必须在键里这件事单独说明：方法内的调用点由方法节点唯一确定所属类，类节点在那里冗余；
唯一需要它的是**调用点不在任何方法内**（字段初始化表达式），此时只能靠类节点区分类。实测把它
从键里去掉，Java 的 `B.poke` 被解析成 `A.poke`——不报错、不改结构、不改边数，只把一个 callee
悄悄换掉，是本题最难发现的失败形态。`test-graph-runtime.py` 的 `JAVA_FIELD_INIT` 专为它而设。

源码化之前这些修复由 `graph_runtime` 的运行期补丁承载，配有 48 项断言与 13 条变异；补丁层
退役后那套测试随补丁一并删除，验收改为两份源码树的**端到端对比**
（`probe-graph-patch.py`：C1–C4 产物一致 + C5 两份源码确实不同）与**调用点级比对**
（`probe-graph-callsites.py`：逐条 `(caller, callee, call_line)`）。

### graph 段去掉三处重复计算（本仓 74.6 s → 1.4 s，53.7×）

准备阶段慢的根因不是并行度不够。graph 段（`DependencyGraphBuilder.build_dependency_graph`）
是流水线里唯一纯静态、不碰模型的一环，但它把**同一棵只读语法树上的同一个问题**按调用点
重算了成千上万遍：

- `analyzers/javascript.py`、`typescript.py` 的 `_get_node_text` 每次取节点文本都
  `self.content.encode("utf8")[start:end]` 重编整文件；本仓一次构建被调用 578,809 次，
  `str.encode` 独占 53.4 s。/ 改为每份 content 只编码一次。
- `javascript.py` `_receiver_class`/`_find_new_initializer`、`typescript.py`
  `_infer_identifier_type`/`_find_declared_type` 对每个调用点、沿每个祖先 scope 各做一次
  全子树 DFS：2122 调用点触发 5298 次 DFS、5257 万次 list 操作。/ 改为按
  `(type, start_byte, end_byte)` 每 scope 建一次表。
- `rust.py` `_struct_field_type` 对每个 `self.field.method()` 从文件根整树 DFS 找 struct：
  合成用例 100/400/1600 次调用实测 28–32 / 697–727 / **13122–14247** ms（三次运行区间）。/
  改为按 `(owner, field)` 记忆化。

遍历顺序与分支优先级原样保留（LIFO 栈使重复声明命中后者；TS 中 new 表达式优先于类型标注），
因此产物不变。按补丁逐条消融（`Wxxy-CampusLogin`，2807 组件 / 8201 条关系）：

| 已装修复 | 耗时 | 本步贡献 |
| --- | --- | --- |
| 无 | 21.54 s | — |
| ① 预编码 | 13.78 s | 7.76 s |
| ① + scope 记忆化 | 5.27 s | 8.51 s |
| ① + ② + ③ Rust 字段记忆化 | 5.16 s | 0.11 s |

（那三轮是在补丁层上逐条消融量出来的，消融手表现出来已随补丁层删除；数字保留作为
「哪一处贡献最大」的历史依据。）

当前口径——两份源码树端到端对比（`probe-graph-patch.py`）：本仓 65.0 s → 1.1 s（59.1×），
两端产物指纹一致、C1–C4 逐项相同；`openrevo`（2597 组件）5.48 s → 3.54 s、
`Wxxy-CampusLogin`（2807 组件）21.5 s → 5.2 s。

（本仓的绝对耗时随源码行数变化——每加一版文档，被分析的源文件就多几个，所以不同轮次
的读数会有 ±5 s 的漂移。判断收益看**比值**与指纹，不要拿不同轮次的绝对值互相比较。）

全语言排查见 [`docs/graph-scan-hotspots.md`](docs/graph-scan-hotspots.md)，由新增的
`tools/fsoft-engine/probe-graph-scan-scaling.py` 一条命令跑出（14 种语言，可复现）。

**真实仓库实测**（`probe-graph-patch.py`，组件级 C1–C5 + 内容指纹）：本仓 77.7 s → 1.3 s（60.7×）、
`Wxxy-CampusLogin`（2807 组件）22.4 s → 5.1 s（4.4×）、`bing_app_reader`（836 组件）
11.6 s → 1.1 s（11.0×）、`java课设`（798 组件）1.9 s → 0.7 s（2.8×）。
`Wxxy-CampusHub` 只有 1.14×，因为它本来就没有这些热点（组件少、调用链浅），不是修复缺失；
加速比在 0.9–1.2 区间的仓库单次读数有 ±10% 抖动，必须重复测量再下结论。

新增 `tools/fsoft-engine/probe-graph-callsites.py`：组件级比对抓不到「某个 callee 被换成另一个但
同属一个组件」（本轮的类节点串味就是此形态），这个探针下沉到 relationship 级逐条比
`(caller, callee, call_line)`。七个真实仓库（合计 26,880 条关系）全部 0 差异。

**并行实测（回答「能不能上多线程」）**：修复后逐文件分析占 57%–81%，且当前是串行循环，所以直接量了
一次（`probe-graph-parallel.py`，`Wxxy-CampusLogin`，463 个文件 / 2422 函数）：

| 方式 | 1 | 2 | 4 | 8 workers |
| --- | --- | --- | --- | --- |
| 串行（无池） | 2.936 s | — | — | — |
| 线程 | 0.94× | 0.99× | 1.00× | 0.98× |
| 进程 | 0.14× | 0.25× | 0.33× | 0.35× |

线程零收益（GIL）；进程慢 3–7 倍——Windows 用 `spawn`，每个 worker 都要新起解释器、重新 import
分析器并重新加载 tree-sitter 语言包，这笔固定成本不随任务量摊薄（1 个 worker 跑完全部 463 个文件
要 20.59 s，是串行的 7 倍）。所以并行不是出路，“别重复解析”才是。

判据是增长指数 k（`log(t1600/t100)/log(16)`），不是「几倍」这种区间——后者换个档位就得
重定阈值。结果分三层：

| k | 语言 | 含义 |
| --- | --- | --- |
| 2.1–2.2 | Rust 2.20 / TypeScript 2.12 / JavaScript 2.11 | 二次增长，**已修** |
| 1.47–1.86 | Ruby 1.85 / Scala 1.70 / C++ 1.65 / Kotlin 1.60 / C# 1.50 / Java 1.47 | 超线性，**已修** |
| 0.75–1.03 | PHP 1.03 / C 0.95 / Go 0.86 / Dart 0.75 / Zig 0.75 | 线性，无此问题 |

那六个的 k 只有 1.5–1.9、不是 2——每次查找扫的是若干层祖先 scope 而非整棵树，
修法相同但收益不如已修的三处陡。现均已修复（见本文 Performance 段首），修后 k 为 0.86–1.12。
定位、数据与修法记入该文档。

**探针必须证明自己打到了热点，否则结论不可信**：本文档第一版把 Ruby 判成「线性、无此问题」
（k=1.18）。原因不是 Ruby 快，而是用例写的是实例变量 `@w`，而上游 `ruby.py:758` 只在
`receiver.type == "identifier"`（局部变量）时才调 `_receiver_class`——热点方法一次都没被
调用，量到的是一条与热点无关的浅曲线。改成局部变量后 **k=1.86，在六个待修语言里排第一**。

因此 `probe-graph-scan-scaling.py` 现在对每种语言先包一层计数器跑一次，命中 0 次就报错退出、
不给 k 值；输出表格也带「热点命中」一列。**没有这一步，探针无法区分「这门语言真的没这个问题」
与「我的用例没打中它」——而后者会被读成前者，是最坏的结论形态。**

**「修它们不会让本仓更快」是量过的**：`Wxxy-CampusLogin` 按语言拆分后 Kotlin 占 3.7%、
JS 3.6%（TypeScript 32%、Rust 26%）；另有 `1/java课设` 含 106 个 `.java` 文件而 graph 段
总共 0.75 s。缺的不是"要不要修"，是一份够大的、以这些语言为主的仓库来证明修完更快。

**一处刻意没做**：`ast_parser.py:171-176` 对未命中 callee 的线性扫描。上游 PR 改成预建
名字索引，但本层（运行期替换）只能在函数返回后拿到结果、改不了函数体内部的查询语句；
要生效只能整段复制那 70 行函数，而它实测只占 0.378 s / 8.662 s（4.4%），线性扫描只是其中
一部分，收益上限约 1.8%。为 1.8% 复制上游函数体换来「上游一改就静默走偏」，不划算。

### graph 段补丁的失败姿态修正（静默丢图 → 自愈退场）

> **历史条目**：补丁层已退役（见本文档顶部 Architecture 段），下面两节记录的是它存在期间
> 修掉的缺陷。这些教训对现在的源码形态仍然成立——「上游 `except Exception` 会把补丁的异常
> 吞成空结果」这件事，正是把修复放进源码、而不是包在外面的理由之一。

上一轮自述的「装不上只是慢，图仍然正确」**不成立**，本轮修正。上游的逐文件入口是
宽泛的 `except Exception: return [], []`（`javascript.py:858-860` 等），而补丁闭包依赖
上游的内部方法（`_find_child_by_type`、`_get_node_text`、`children`）——上游给这些方法
加一个参数就是一次签名漂移，补丁抛出的 `TypeError` 会被上游**吞成空结果**：

    实测：给 _find_child_by_type 加一个 keyword-only 参数
          analyze_javascript_file_treesitter 由 4 nodes / 4 rels 变成 0 / 0

该文件的组件与调用关系静默消失，而模块划分与文章生成全建立在这张图上。这不是变慢，
是图少了一块。

- 新增 `_self_healing`：补丁抛任何异常 → 记 warning、把类属性恢复成原实现（后续文件
  不再走补丁）、当场用原实现重跑这一次。结果与未打补丁完全一致，只是这一处变慢。
- `_guarded_install` 参数改为显式（`class_name` 必定是类名）。旧写法用
  `isinstance(extra[0], str)` 猜哪个参数是类名，猜错就把 module 当目标对象、
  `AttributeError` 被吞成「跳过」——一个静默失效的入口。
- 修掉 `_self_healing` 的幂等 bug：wrapper 不继承原补丁的 `__dsh_*` 标记，导致
  「装过了吗」判据永远为假，重复 `install()` 每轮多叠一层包装（实测 3 次叠 3 层）。

### graph 段补丁的自动化回归测试 + 逐条安装断言

> **历史条目**：这些断言与变异脚本已随补丁层一起删除；现在由 `probe-graph-patch.py`
> （端到端产物对比）与 `probe-graph-callsites.py`（调用点级比对）承担同等职责。

新增 `tools/fsoft-engine/test-graph-runtime.py`（26 项断言，单文件零依赖，秒级，退出码即结论）
与 `tools/fsoft-engine/verify-graph-runtime-tests.py`（7 条变异，逐条验证测试会变红）。
它把两类真实发生过的事故变成会变红的断言：

- **断言级到「每条补丁」**：`install()` 现在返回 `{补丁名: 是否装上}` 而不是「至少装上一条」的
  布尔。旧返回下，某条因上游改名被跳过时探针照旧全绿——正是「优化悄悄失效」最难察觉的形态。
- **装不上不许打挂编译**：分析器类消失时 `install()` 必须返回该条 `False` 而非抛
  `AttributeError`。此前模块级 import 与直接属性访问会抛穿到 `entry.py` 的宽泛 except，
  与「装不上只是慢」的契约相反。

每条断言都用变异验证过会变红——这件事现在是**可执行的**，不是自述：跑
`verify-graph-runtime-tests.py` 会逐条施加 7 处变异（预编码退回重编码、scope 表不缓存、
scope 表改后到得赢、Rust 字段不缓存、install 退回布尔、守卫改成 raise、不再复刻
`__dsh_*` 标记），任何一条跑出绿色脚本自己以非零码结束。

这个过程当场抓出四条**恒真断言**（都曾经"全绿"）：

1. `js_scans <= 3` 缺下界——补丁彻底空转（扫描 0 次）时也通过，正是第 4 条补丁翻车的形态。
   改为 `1 <= x <= 3`。
2. `installed_before_install` 是无条件赋值后立刻断言它自己，天然恒真。删除。
3. 「补丁函数内部抛异常」的用例被误写在「删除分析器类」的代码块内部，`getattr` 先抛，
   补丁函数根本没被执行。移出后该断言才真正生效。
4. 自愈层若不复刻 `__dsh_*` 标记，幂等检查失效——补上了包装层数断言。

另外补上两处覆盖：`ts-text` 是独立的补丁，此前只验 JS 的 encode 计数，它从装上到空转都
不会变红；第 5 节此前只删 JS 类，现改为三条补丁全部逐一验证。

探针 `probe-graph-patch.py` 的 C5 同步改为逐条断言，并删掉两个从未被读取的死参数
（`--json`、`--timeout-hint`）；`_build()` 的未使用形参一并移除。

新增 `tools/fsoft-engine/probe-graph-timing.py`（任意仓库单次 graph 耗时，`--patch`/`--per-language`）
与 `probe-graph-scan-scaling.py`（按语言测增长指数，可复现 `docs/graph-scan-hotspots.md` 的数据）。

**不向上游提交**：曾提过同源修复的 PR #168 → #169，两个都已关闭，决定不再往上提。改动本身
有效，代码留在 fork `ikliml666/CodeWiki` 的 `perf/graph-scanner-redundant-work` 分支。

## 0.20.6 — 2026-11-28

### 锁点文档回正 + 上游安全下限对齐（pyasn1 / OpenTelemetry）

上游检查结论：当前锁点 `7fcf935`（2026-11-16）之后的 12 个提交只有两类——#167 删掉托管 web 应用
与 #159 的依赖安全下限声明，**没有可吸收的功能面**，`UPSTREAM_COMMIT` 保持不变。

- **文档锁点回正**：`CodeWiki.md` 与 `docs/fsoft-native-engine.md` 一直写着 `9c50ecb`，而
  `lib/engine/manifest.js` 的 `UPSTREAM_COMMIT` 与 `.codewiki/engine-lock.json` 早已是
  `7fcf935`。按 `7fcf935` 重写「上游同步」节（#163 聚类响应缓存 / #161+#164 语言与布局元数据 /
  #165 跳过嵌套 git checkout），并写明「为什么停在这里、没跟到最新 main」。
- **行号表重核**：「升级时最容易被上游悄悄改掉的四处」按 `7fcf935` 更新：`config.py`
  130/147/161（旧 121/133/147）、`doc_generator.py` 172（旧 163）、
  `repo_analyzer.py` 290-291/370-403（旧 178-200）、`doc_generator.py` 487-518（旧 430-470）。
- **新增「上游依赖安全下限必须人工对齐」小节**：`setup-env.sh` 走 `--no-deps`，pyproject 里的传递
  依赖下限对本项目零约束，必须人工比对；OpenTelemetry 全族由 `opentelemetry-sdk` 精确 pin
  `opentelemetry-api`，只能整套升。
- **依赖对齐到上游 floor**：`pyasn1` 0.6.4 → 0.6.5（解码器二次复杂度 DoS）；OpenTelemetry
  全族 1.45.1/0.66b1 → 1.45.2/0.66b2（traceparent/tracestate 无界解析 DoS）。`filelock` 仍停
  3.32.7（上游下限是 4.2.1）：三个公告都要求同机另一本地用户对该目录有写权限，本机单用户场景不构成
  实际风险，主版本跨越的回归面不抵收益，暂不升。

验收（实跑）：`pip check` 零破损；`probe-no-llm-graph.py` 退出码 0、`ok: true`、R1–R5 全
`true`。未跑模型链路——依赖变动不触及 LLM 调用面，端到端仍由下一次正常编译覆盖。

## 0.20.5 — 2026-11-18

### 废弃配置键检测（schema 演化不再静默吞用户设置）

用户调整过的设置「莫名回到默认」的实锤机制：插件升级删除/改名字段后，`cordis.patch.yml` 覆盖
条目里的旧键被 schemastery 透传、被 `liveConfig` 忽略、被设置页表单隐藏——用户值静默失联
（真机实例：`sessionTier` 与 `big*` 六项在 0.17.x 删除 Node 兼容通道后成为死数据）。

- `retiredConfigKeys(raw)`：对比 raw 配置键集与 `Config.dict` 当前键集，返回 schema 已不认识的键
  （`index.js` 导出，可独立验证）。
- `apply()` 启动时调用 `warnRetiredConfigKeys`：发现死键即 `logger.warn`，指明清理位置
  （profile 的 `cordis.patch.yml` codewiki 条目）与恢复路径（设置页改用新字段）。
  未来任何字段的删除/改名都会被这条防线显式暴露，不再无声回落默认。
- 同步清理本机 desktop profile patch 里遗留的 6 个死键（`sessionTier` / `bigEnabled` /
  `bigProvider` / `bigModel` / `bigReasoningEffort` / `bigConcurrency`，备份
  `cordis.patch.yml.bak-20261118`）；现存 `batch*` / `effortByStage` 等用户值经 API 实测全部生效。

## 0.20.4 — 2026-11-17

### 上游引擎升到 `7fcf935`（聚类响应缓存 / 语言元数据 / 跳过嵌套 git）

上游 `main` 从 `9c50ecb` 前进 18 个提交、3 个 PR，本插件依赖的内部模块与两处源码锚点未受影响：

- **#163 批量聚类响应缓存**（新增 `cluster_batch_cache.py` 271 行，`cluster_modules.py` 改 55 行）：
  按「repo 路径 + 模型路由 + prompt」的指纹把每批聚类的部分模块树缓存到 docs 下的
  `clustering_batch_cache.json`，失败/中断后可续跑；写入原子；增量树落盘后按 scope 清缓存。
  聚类是 token 大户，这条直接减少了「聚类失败 → 重跑 → 再烧一遍」。
- **#161 / #164 语言与布局元数据**（新增 `generation_metadata.py`）：`--update` 不再把未识别语言
  重置，`generation_info` 的 `language` / `layout` 用 `setdefault` 补写；
  `documentation_generator.run()` 的 `except` 扩到 `KeyboardInterrupt` / `asyncio.CancelledError`，
  中断路径也会落 usage 与 metadata。
- **#165 跳过嵌套 git checkout**（`repo_analyzer` +111/−8）：孤立 gitlink（没有 `.gitmodules`
  登记、checkout 不出来的嵌套仓库）不再进分析面。
- 依赖侧只有 `mcp` `1.12.3 → 1.30.0`（`pyproject.toml` 改 `mcp>=1.30.0,<2`）；
  `tools/fsoft-engine/locked-requirements.txt` 早就是 `1.30.0`，venv 已按锁重装。

升级后的验收（都已实跑）：

- `install_full_runtime` / `install_incremental_runtime` 在 `7fcf9354` 上**锚点仍命中**
  （`_generate_modules_in_order` 上游一行未动；`IncrementalUpdater._run` 的 Step 5 / Step 6.1
  两行注释都在，新增的 `delete_clustering_batch_cache(...)` 落在锚点区间之外）；
  `orchestrator._WholeRepoReport` 仍存在；`cluster_batch_cache` 可导入。
- `pip check` 无破损；`python -c import` 冒烟通过。
- `tools/fsoft-engine/probe-no-llm-graph.py` 对新引擎跑通，退出码 0（R1–R5 全过）。

引擎自身版本仍 `2.0.0`、`pythonVersion` 未变，所以 `engine-lock.json` 只会出现 `upstreamCommit`
一条漂移，走 0.20.1 的「放行 + 本轮落地时与产物同事务重写锁」逻辑，不需要手工删锁。
新增的 `clustering_batch_cache.json` 落在 docs 根下，但产物枚举只收 `.md`（`lib/engine/output.js`），
不会被判成未映射页。

未做的：没有跑完整的模型链路（那需要真实仓库 + 额度），端到端留给下一次正常编译。


## 0.20.3 — 2026-11-17

### 一行多余的代码围栏不再让整轮判 partial 并反复重写

真机 `Wxxy-CampusLogin` 的一轮增量：57 篇里 56 篇合格，唯一一篇的**引擎产物**在
```typescript 块关闭后又多打了一行 ```（共 11 个围栏标记，第 145 行孤立），article-contract
判 `unclosed-fence` → 该页 `action='skip'` → 门 `outcome=partial` → `baselineEligible=false`
→ `cw meta update` 不执行 → 下一轮从同一旧基线重算变化集，同一批文件全部重写。
一行手误的代价被放大成整库重跑，正是「重复失败/一直重写」的入口。

两处根因，各自修：

- **围栏缺陷就地修**（`lib/article-repair.js` 新增 `repairFences`，`lib/engine/quality-gate.js`
  在渲染前接入）：只在围栏为奇数时触发，先找「两行围栏之间只有空行」的多余关闭标记删掉，
  否则在文末补一行关闭——两条都重新校验奇偶，不成立就原样返回。修复记录写进
  `articles[].repaired`，不进 blockers、不影响 outcome。
- **rebase 判据按目录**（`index.js` `autoCommitWiki`）：`.git/REBASE_HEAD` 是「变基停在哪一笔」
  的记录，rebase 结束后 git 不删它。真机该仓库留着一个 11-14 的 REBASE_HEAD，于是每轮产物
  都被判「正在变基」拒绝提交（产物写进工作区却永远进不了库）。改为 `rebase-merge/` /
  `rebase-apply/` 目录判据，`MERGE_HEAD`/`CHERRY_PICK_HEAD` 保持原样（它们只在流程中存在）。

验证：`repairFences` 对真实坏产物返回 `changed=true`（11 → 10 个围栏，只删第 145 行，
非空行 195 → 194）；合成用例覆盖「多余关闭(相邻)/末尾未闭合/已平衡不动/空块后多余关闭/中间孤立关闭」。
端到端重跑同一批产物：目标页 `action` 从 `skip` 变 `write`，`repaired=["删掉多余的围栏标记（第 145 行）"]`，
整轮 `outcome` 从 `partial` 变 `done`、`baselineEligible` `false` → `true`、defects 0。
`node --check` 通过（三个文件）。仍未处理：修复不动的缺陷（正文污染等）依旧走 skip → partial，
那条路径需要「待修清单 + 有界重试」，属于 outcome 语义改动，未在本次范围内。


## 0.20.2 — 2026-11-17

### 面板引擎日志的时间戳改按本地时区显示

引擎日志条目存的是 UTC ISO 时间（`2026-11-17T14:13:49.134Z`），面板直接切
`String(e.at).slice(11, 19)` 当本地时间渲染，东八区下每条都早 8 小时：任务正在
正常发请求，日志看着却像停在「下午 14:12」，容易误判成卡死。

改为 `new Date(at)` 取本地 `HH:mm:ss`；时间戳缺失或不可解析时仍显示 `--:--:--`。

验证：`node --check client.js` 通过；同一批 `at` 值（如 `14:13:49Z`）在本机渲染为 `22:13:49`，
与该任务实际栈帧时间一致。改动只影响日志行的时分秒，阶段耗时/已用时本来就按 `Date.parse` 差值算，不受时区影响。


## 0.20.1 — 2026-11-15

### 引擎升级不再让所有已编译仓库逐个失败

0.20.0 升级上游 commit 后，每个已编译过的仓库都在 env 段报 `engine-deps`
（`upstreamCommit: a1b9f4a… → 9c50ecb…`），要逐个删 `.codewiki/engine-lock.json` 才能继续。
但锁里的 upstream 是**声明**（`UPSTREAM_COMMIT` 常量），不是运行现场——现场 commit 探测不到，
`engine.commit` 记的是被编译仓库的 HEAD。声明变了只说明插件升级过，不代表 venv 换了。

现在按差异种类分流：

- 只有 `upstreamCommit` 一条 → 放行，env 段写明「上游源码锁已随插件升级变化」，本轮落地时与产物同事务重写锁；
- `version` / `pythonVersion` 也变 → 仍以 `engine-deps` 硬失败（环境被换过，产物可能不同），接受动作仍是删锁。

验证：取 `dsh-git-workspace` 的真实锁（`a1b9f4a…`，`pythonVersion 3.12.10`）与当前声明比对，
`compareLock` 返回 `status: drift`、`diffs` 仅 `upstreamCommit` 一条，放行判定为真；把 pythonVersion
换成 `3.11.9` 后 `diffs` 变为两条，放行判定为假（仍走硬失败）。`node --check` 通过。


## 0.20.0 — 2026-11-14

### 上游 FSoft 引擎升到 `9c50ecb`（Lean 4 解析器 + tree-sitter-language-pack 1.x）

上游 main 从锁定的 `a1b9f4a` 前进 7 个提交，净变化两件事：

- **Lean 4 解析器**（#154）：`def` / `theorem` / `structure` / `inductive` / `class` /
  `instance` 等声明成为组件（按全限定名），header scanner 读 `namespace` / `open` /
  `import` 栈并按精确名跨文件解析；`.lake/`、`lake-packages/` 排除，`lakefile.lean`、
  `lakefile.toml` 归为构建产物。
- **tree-sitter-language-pack 0.8.0 → 1.23.1**：grammar 不再随 wheel 分发，改为首次使用时
  下载并缓存到 `tree_sitter_language_pack.cache_dir()`；Dart 从 1.x grammar 的
  `Foo<T>(x)` 调用形态补 type-argument 边。

本插件依赖的内部模块一行未动：`documentation_generator.py`、`updater.py`、
`orchestrator.py`、`leaf_agent.py`、`doc_generator.py`、`config.py` 都不在这 7 个提交里，
运行时适配器的两处源码锚点（`IncrementalUpdater._run` 的 Step 5 段、
`DocumentationGenerator._generate_modules_in_order`）仍然命中。`call_graph_analyzer.py`
变了 75 行，但只是新增 Lean 分支与 `ensure_pack_grammars` 预检，既有语言语义不变。

随之调整：

- `lib/engine/manifest.js` 的 `UPSTREAM_COMMIT` 与注释。指纹与 `.codewiki/engine-lock.json`
  会自己漂移，`doctor()` 报 `engine-deps` 直到重新落锁。
- `tools/fsoft-engine/{locked-requirements,constraints}.txt` 的 pack 钉到 `1.23.1`。
  1.x 的依赖收敛到 `tree-sitter>=0.23`，现有 `tree-sitter==0.26.0` 已满足，冻结清单不需要重解。
- `tools/fsoft-engine/setup-env.sh` 新增 step 3.5：预下载 dart/go/javascript/lean/typescript/
  vue/zig 七份 grammar，让 venv 自包含。不预下载的离线机器第一次编译含 `.vue`/`.go`/`.dart`
  的仓库会在图阶段以 `GrammarUnavailableError` 明确失败（消息里给出可复制的
  `t.download([...])`）。
- 升级后已编译过的仓库会因引擎锁漂移（`upstreamCommit` 变化）在 env 段报 `engine-deps`；接受新引擎的动作是删除该仓库的 `.codewiki/engine-lock.json` 再重跑，`drift` 的报错文案与 docs 的升级步骤现在都直接写出这句话。

验证：

```
pip check                                零破损（Requires 收敛为 tree-sitter）
7 份 grammar                             全部 get_parser + parse 通过
上游 Lean 分析器冒烟                      最小源码 → Geo.lean::Geo.add / Geo.Point
CLIDocumentationGenerator.__init__ 签名   repo_path/output_dir/config/verbose/
                                          generate_html/commit_id/techdocs_dir 与 entry.py 一致
install_full_runtime / install_incremental_runtime   两处源码锚点命中
probe-no-llm-graph.py                    ok=true，R1–R5 全 true（15 组件 / 6 叶子 / 8 边）
node --check index.js client.js          通过
bash -n setup-env.sh                     通过
```

## 0.19.2 — 2026-11-09

### 修复「依赖图 / 模块聚类」档位对聚类阶段无效

面板那一格写入的 `effortByStage` key 是 `graph`，但引擎上报的聚类阶段叫 `cluster`。
桥按 `effortOf(currentStage)`（`lib/engine/llm-bridge.js:139`）取档位，`currentStage` 由
`native-run.js:723` 的 `bridge?.setStage?.(p.stage)` 直接透传引擎上报值——真机日志确认
引擎报的是 `cluster`。于是这一格选什么都不影响聚类，只影响 `graph`，而 `graph` 是不调
LLM 的纯解析段。

改成一格管理一组阶段：`[['graph', 'cluster'], 'effortByStageGraph']`，写入与删除都遍历
整组，避免同格内两个 key 分叉成不同档位。显示时取组内第一个有值的（两个都没值才显示兜底）。

四格里只有这一格需要多 key——`articles`/`proofread`/`validate` 与引擎阶段名本来就一致。
数组形态统一应用到四格，是为了让写入逻辑只有一条路径，不用为「哪格是特殊的」写分支。

验证：`.dbg-stage-effort-keys.mjs` 5 条——静态确认该格含 graph+cluster、四格都是数组、
写入遍历整组；用真机桥日志取引擎实际上报的阶段（articles/baseline/cluster/commit/env/
graph/index/validate）交叉校验 cluster 已被覆盖。反向验证把该格改回 `['graph']` → 4 条 FAIL。
Node 侧 6 套回归全绿。

## 0.19.1 — 2026-11-09

### 修复启动崩溃：`pruneSessionRecords is not defined`

0.19.0 删会话视图时删掉了 `pruneSessionRecords` 的定义，但 `tick` 里的调用漏了。
每轮 tick（每 10 分钟一次清理分支）走到那里就抛 `ReferenceError`，宿主把它当成致命
加载失败（`dsh: fatal load failure`），整个插件不可用。

这个错误本该在删除那一轮就被拦住，但当时的完整性检查只查了「被删的符号是否还有人用」，
没查「剩下的代码是否还在调用已删的符号」——方向反了。

同时清掉同批遗留的死代码（都是删除会话视图后没人引用的）：

```
client.js  [data-dscw-p-sessrow] 相关 CSS 11 条
           STAGE_ORDER / STAGE_LABEL_OF / splitPrompt / MD_LABELS
           会话视图的注释块
           tabSessions（中英文两条文案）
index.js   tick 里的 pruneSessionRecords 调用与 lastPruneAt 状态
```

`STAGE_LABEL_OF`、`splitPrompt`、`MD_LABELS` 都是「定义后无人使用」，`MD_LABELS` 尤其
容易误判——它看着像 MarkdownText 的必需参数，但渲染组件早已随会话视图一起删了。

验证：

```
定向检查：17 个已删除符号（pruneSessionRecords / SESSIONS_DIR / writeSessionMeta /
          listSessionRecords / readSessionRecordDetail / beginSessionRecord /
          estimateTokens / sessionNameOf / messagesToPrompt / MAX_SESSION_PROMPT_CHARS 等）
          在 index.js / client.js / lib 全仓零残留
语法：index.js、client.js、三个 Python 模块全部通过
冒烟：index.js 可加载、Config 核心项仍在、压缩与熔断模块可导入、apply 不抛
回归：Node 5 套（i18n 静态/动态键、冒烟、熔断、行提示）、
      Python 7 套（熔断 19、端到端 16、entry 15、补丁顺序 7、桥引擎 9、压缩单元 18、压缩端到端 6）全绿
```

顺带删掉两个过时测试：`.dbg-loop-grouping.mjs`（测的是随会话视图一起删掉的 `loopGroups`）、
`.dbg-i18n-dyn.mjs` 里针对 `sessRole*` 的清单项。

## 0.19.0 — 2026-11-09

### 历史压缩：把已读文件的全文从后续每轮请求里摘掉（实测省 37%）

单次增量编译（job-mw8s9um1-4，串行 moduleConcurrency=1）实测：110 次模型请求共
**1,039 万输入 token**，其中 **65.7% 是工具返回的整篇文件内容**。模型在第 2–7 次请求里
把 16 篇文档整篇读进历史，之后每一条请求都把全部 16 篇完整重发一遍，一直背到第 110 次。

**这不是并发导致，也不是故障**，是上游设计与框架默认行为的叠加：

- 上游 prompt 的 `WRITE_SET` 只给 14 个页面路径、不给内容 → 模型必须自己读（合理，它要精准改）
- pydantic-ai 的 agentic 循环默认保留完整历史 → 读过的一直在
- 两者相遇：16 篇整篇读，在历史里累计出现 1047 次，重复倍数 65.4×

**裁什么**：只裁整篇读（`view` 不带 `view_range` 的返回）。行段读（带 `view_range`）是模型的
精准定位手段——真机 46 次行段读 vs 24 次整篇读，前者才是它实际依赖的。实测 16 篇被整篇
读入的文档里，**10 篇读入后再未被任何 `view_range` 访问**，纯占历史。

**判据用行数不用字符数**：真机整篇读 100–409 行，行段读 ≤71 行，阈值取 80 行干净分开。
最初用 4000 字符做阈值，200 行的中文页面只有 2900 字符被漏判——语言不同字符密度差 4 倍，
字符数不是可靠判据。

**方案来自三个成熟项目的实证**：

- **SWE-agent** `LastNObservations`（论文默认 n=5）：保留最近 n 个 observation，其余替换成
  `Old environment output: (n lines omitted)`。与本项目场景最贴近（同为「读文件→改→再读」循环）。
- **Claude Code** 第一级压缩：清旧工具结果、只留最近 5 个，占位符带行数。它的第二级用
  `cache_edits` 保住 prompt cache，依赖 Anthropic 私有 API，本项目不走。
- **OpenHands** `keep_first`：保护开头 system 与任务定义永不压缩。

**缓存顾虑在本项目不成立**：SWE-agent 源码明确警告裁剪会破坏 prompt cache（历史每轮变 →
缓存全失效）。本项目实测不适用——上游加的 `cache_control` 标记在桥的 `contentToBlocks`
（`lib/engine/openai-bridge.js:35-48`）里只取 `type === 'text'`，标记被丢弃；110 次请求零缓存
命中（`cachedTokens` 全空）。裁剪没有缓存代价。

**实现**：新增 `lib/engine/python/history_compaction.py`（纯函数、可单测），在
`channel_breaker.py` 的 `GuardedModel.request` 出口接线——这是模型调用出口，所有叶子、
所有通道都经过它，不改引擎源码（`.probe-fsoft/` 是 gitignore 的探针环境）。压缩只作用于
本次请求的消息列表，不改 agent 持有的 `message_history`（否则「压缩」会变成「永久丢失」）。

配置项 `historyCompactionKeep`：默认 3，-1 = 关闭，0–20 合法。保护开头两个 ModelRequest
（system 提示词 + `WRITE_SET`/`CHANGE_REPORT` 任务定义）。

实测收益（真实记录 + cl100k tokenizer 离线模拟）：

```
基线（全保留）        10,395,521 token
保留最近 3 次整篇读     6,447,581 token   省 38.0%
保留最近 2 次           5,461,849 token   省 47.5%
保留最近 1 次           4,463,924 token   省 57.1%
```

验证：

```
.dbg-compaction-unit.py   18 passed   判据/保护前缀/保留策略/占位符格式/不污染原始历史/边界
.dbg-compaction-e2e.py     6 passed   走真实 GuardedModel 链路：上游收到的内容确实变少
反向验证：拆掉 GuardedModel 里的压缩接线 → 3 条 FAIL（内容 17634→17634、0 占位符）
         还原后 6 passed
真机判据校验：16 篇整篇读（100–409 行）全部识别，71 行行段读正确排除
全量回归：Python 19+16+15+7+9+5+18+6、Node 4+4+2 全绿
```

**未验证**：真实编译下裁剪后的文章质量。离线模拟证明 token 省下来了，但「模型拿到占位符
后会不会回读、写出的文章会不会退化」需要同输入跑两遍对比（裁 vs 不裁）。这是下一步。

## 0.18.5 — 2026-11-09

### 审核补丁：衰减计数、专属熔断类别、账本缺失防护（commit 2fcc617f / 5296ea7e / 57a63d7d）

0.18.5 合并后做了一轮深挖审核，又堵上三个在真机并行场景下才会暴露的缺口。

**一、空产出计数从「有产出即清零」改成衰减**（`2fcc617f`）。计数器是全局的，清零语义下
只要还有一个叶子在正常写，故障叶子的空产出就永远攒不到阈值——实测 A 连空 6 次、
B 正常 6 次交替时 max_streak 只有 2，熔断从未触发，而 `moduleConcurrency>1` 正是这种
形态。改成空产出 +1、有产出 -1（下限 0），桥与引擎两侧同步改，避免同一阈值两套语义。
效果：全局故障立即熔断（行为不变）；故障占比过半时持续上涨直到熔断，偶发好结果不再
能无限掩护；1:1 交替持平不涨（通道确实还有一半在用，不该整轮停）；持续有产出归零，
真恢复不误伤。

**二、熔断终态用专属类别 `model-channel-tripped`，并补回本轮增量结局**（`5296ea7e`）。
此前 `_salvage` 的 blocker 一律是通用的「编译在 X 阶段中断」，与引擎崩溃同形；崩溃要查
引擎、熔断要查模型可用性与额度，混同会让人修错地方。同时 `_update_outcome_of_safe()`
恒返回 None，把「本轮走的是增量还是回退」这一事实丢掉了，现在传 adapter 时读真实值。
新类别登记进 `contract.js` 的 `BLOCKER_KINDS`——不登记会被 `normalizeBlocker` 静默降级成
`engine-error`，这正是 `engine-timeout` 当初踩过的坑。

**三、熔断出口账本为 None 时不再二次异常**（`57a63d7d`）。`_usage_of_ledger` 直接读
`adapter._usage_ledger.summary()`，但账本在 `__init__` 里是 None（`doc_generator.py:75`），
只在 `:219` 才被赋真值。后端初始化阶段就熔断时，这里会抛 `AttributeError`——位于
`except ChannelBreakerTripped` 块内的二次异常，直接撕掉终态。账本为 None 时返回全 0：
后端都没跑起来，本轮确实一个模型请求都没发出去。

验证（每项都做了反向验证，证明测试红得起来）：
```
衰减语义：计数器六形态逐一验证 + 并行四场景（局部故障/全局故障/真恢复/偶发）；
          桥改回清零语义 → 故障占优用例 FAIL，还原后 4 passed
专属类别：kind 改回默认 article-failed → 断言 FAIL，还原后 16 passed
账本防护：删掉 None 防护 → AttributeError 从熔断处理块里抛出；还原后正常产出终态
```

**真机观察**：`job-mw8qqyk5-1`（本仓库增量编译）在审核期间跑完，partial、41 篇写成、
1 篇失败（`UsageLimitExceeded: request_limit of 100`，单模块预算，与熔断无关）。全过程
几十次模型请求零空产出，熔断未误触发，正常路径不受影响。

### 根治重复失败／一直重写：熔断升级为「整轮停」，拆掉同源 fallback

0.18.4 在桥侧加了「连续 3 次空产出回 503」的熔断，但它挡住的只是桥这一个入口：引擎把 503
当作可重试的上游错误，在每个叶子上继续烧；`FallbackModel` 又把 `UnexpectedModelBehavior`
当成回退信号，切到**同一个模型同一条桥同一个上游**再烧一遍。这一轮把熔断从「桥拒绝」改成
「整轮终止」，并拆掉那个假容错。

真机证词（`%TEMP%/dsh-codewiki-sessions/job-mw80h05t-2/`，185 条会话共 11,566,117 输入 tok）：

```
#107–#158   同一叶子连续 52 次请求，inputTokens 恒 = 74,817
#159–#185   27 次三空响应，input 尺寸在 13k/10k/32k/18k/14k/11k 间切换
            → 不同叶子各自重试 3–4 次
```

**一、熔断的抛点从「桥入口」前移到「模型调用出口」，且跨叶子共享预算。**
新增 `lib/engine/python/channel_breaker.py`（运行时补丁，不改 venv 里的第三方源码），在
`Model.request` 出口数连续空产出：连续 N 次即抛 `ChannelBreakerTripped`。

- 选 `Model.request` 而不是 agent 循环：pydantic 的 `max_output_retries` 是 **per-run** 的
  （`_agent_graph.py:452-473`），同一上游故障会让每个叶子各烧满一份；进程内所有
  `PydanticAIBackend` 共用同一个 breaker 才谈得上「共享预算」。
- 停在**第 N 次**而不是等 pydantic 重试到上限（N+1 次）再失败，止血更早。
- 熔断后每个后续调用在入口即抛，一个 token 都不发上游。

**二、`ChannelBreakerTripped` 必须是 `BaseException`，并且必须显式收口。**
引擎里到处是 `except Exception`（`updater/orchestrator.py:425-427`、
`leaf_agent.py:140-145`、`full_parallel_runtime.py` 的 `_run_module`、
`fsoft_runtime.py:220-222`），普通异常会被吞成「这页无需改动」，整轮照样报 done。只有非
Exception 才能穿过它们——代价是 `action_generate` 的 `except Exception` 也接不住它，
所以必须在 `job = adapter.generate()` 紧邻外侧加 `except ChannelBreakerTripped`，在
`except SystemExit` 之前，显式翻成契约终态：

- 已写文章 >0 → `partial`（沿用 `_salvage` 语义，不丢已写产物）
- 一篇没写 → `failed`，`error.code = engine-model`
- 用量从 `adapter._usage_ledger` 补：`generate()` 的 `_finish_usage` 在
  `except Exception` 分支里（`doc_generator.py:200-207`），BaseException 走不到它，
  不补的话这轮真实花费会在终态里显示为 0

**三、桥的熔断响应从 503 改 400。** 依据（`.probe-fsoft/venv` 里实测）：

| 状态码 | openai SDK 重试（`_base_client.py:843-863`） | pydantic 归类 | `fallback_on` 命中 |
| --- | --- | --- | --- |
| 503 | 是（`>=500`） | `ModelUnavailableError` | 是 → 同源再烧一遍 |
| 400 | 否（不在 408/409/429/>=500 集合） | `category=None` → 裸 `ModelHTTPError` | 是（仍是 `ModelAPIError` 子类） |

400 单独还不够（仍是 `ModelAPIError`），所以配合第四条的「不包 FallbackModel」，两者一起
才让熔断真正止住。引擎侧读到 `provider_error_code == 'empty_response_breaker'` 时把桥的
拒绝升级成进程级熔断（`channel_breaker.GuardedModel.request`），避免「桥已拒、引擎还逐叶子撞」。

**四、同源 fallback 直接不包。** patch `codewiki.src.be.llm_services.create_fallback_models`：
`fallback_model == main_model`（`entry.py` 的 `_model_config` 恒如此）时返回
`GuardedModel(UsageModel(main))`，不再包 `FallbackModel`。非同源时直接抛 `RuntimeError`
而不是回退到旧行为——本插件只有一条上游，非同源 fallback 的熔断语义未定义，写成崩溃比写成
一条永不执行的分支诚实。

patch 必须遍历 `sys.modules` 替换所有 `create_fallback_models` 绑定：上游两处调用点都是
`from ... import`（`pydantic_ai_backend.py:30`、`generate_sub_module_documentations.py:10`），
导入时已复制引用，只改定义处不起作用。

**五、阈值经 `native-run` 同时下发给桥与引擎。** 此前 `emptyStreakLimit` 只传给桥，
引擎侧收不到就等于没有跨叶子预算。现在 `runNativeJob` 的 `emptyStreakLimit` 参数同时进
`startLlmBridge({...})` 与引擎 `payload`（`entry.py` 读 `payload["emptyStreakLimit"]`）。

未做：**doc_guard 的熔断跳过**（原计划的第四项）。熔断抛点在 `Model.request`，
`run_until_doc_written` 的下一次 `agent.run` 根本执行不到——那条分支不可达，写出来是死代码。

验证（`.dbg-*`/`.tmp-*` 临时脚本，已被 .gitignore 覆盖，不随仓库分发）：

```
.dbg-empty-breaker.mjs          3 passed  熔断后回 400（不再是 503）；中途恢复清零；阈值 0 = 关闭
.dbg-wire-e2e.mjs               4 passed  emptyStreakLimit 同时进桥参数与引擎 payload；0 原样；缺省 3
.dbg-config-wire.mjs            2 passed  Config 暴露该键；归一化保留合法值、非法值退回 3
.tmp-check-breaker.py          19 passed  包装层行为：同源 fallback 不再存在；空产出 3 次即熔断
                                          （上游只被调 3 次而非 4/6 次）；limit=5 时叶子 1 烧 4 次、
                                          叶子 2 补到第 5 次才熔断（旧行为是 8 次且全失败）；偶发 1 次
                                          空产出后恢复不误停；BaseException 穿过 except Exception
.tmp-check-bridge-engine.py     9 passed  真桥 + 真 pydantic-ai 走 HTTP：引擎侧先熔断时桥只被打 3 次、
                                          之后 rejectedAfterBreak=0；桥侧先熔断（桥 2/引擎 5）时引擎把
                                          400 升级为整轮熔断、桥只转发 2 次、挡下 1 次
.tmp-check-entry.py            15 passed  _salvage 带 usage 进 partial/failed；_usage_of_ledger 读数正确；
                                          ChannelBreakerTripped 不被 except Exception 捕获
.tmp-check-patch-order.py       7 passed  复刻 entry.py 的导入顺序：install 时 pydantic_ai_backend
                                          与 generate_sub_module_documentations 都还没进 sys.modules，
                                          之后导入读到的就是新 factory；真 PydanticAIBackend 建出的
                                          _fallback_models 是 GuardedModel、内层仍是 UsageModel
.tmp-check-e2e-trip.py         15 passed  action_generate 真的收得住熔断：无产物 → failed + 账本用量
                                          224,451 tok + 错误码 engine-model（不是 engine-crashed）；
                                          已写 3 篇 → partial + 同一份用量；真实子进程跑 generate
                                          动作时正常退出、只发出一条 result 帧（协议流没被撕）
.tmp-check-async-prop.py        5 passed  引擎的两条并发结构都能让 BaseException 穿出去：
                                          gather 立刻传播且不等 2 秒的兄弟任务；复刻
                                          full_parallel_runtime._run_module 的
                                          `async with semaphore` + `except Exception` 后仍到达顶层；
                                          asyncio.to_thread（增量隔离路径）里的熔断同样传回事件循环
```

反向验证（拆掉补丁必须红）：

```
① channel_breaker 里把「连续到阈值即熔断」改成 if False：
   .tmp-check-breaker.py 13 passed / 6 failed——熔断不再触发、上游被调 4 次而不是 3 次、
   breaker 不置位、叶子 2 不熔断、BaseException 不再出现。还原后 19 passed。
② factory 里把同源 fallback 包回去（FallbackModel(main, fb)）：
   .tmp-check-patch-order.py 报 PydanticAIBackend._fallback_models = FallbackModel，FAIL。还原后 7 passed。
③ 删掉 GuardedModel 包装（等价 0.18.4）：.tmp-check-bridge-engine.py 下三个叶子各抛一次
   ModelHTTPError、桥被挡下 3 次、没有任何一次 ChannelBreakerTripped
   →「整轮停的信号不存在」与「逐叶子燃烧」两条断言 FAIL。
```

**未验证**：真实上游连续空返回下的整轮终止。真机故障窗口是一次性事件，本轮全部用构造的
「200 + usage-only」响应与真桥（`startLlmBridge` + 桩 `llm.stream`）覆盖，没有等第二次真实
故障。三个未在真机上跑过的点：①`ChannelBreakerTripped` 在**真实引擎**（含
`fsoft_runtime` 的隔离副本、`full_parallel_runtime` 的并行分支）里是否真的穿过所有
`except Exception`；②`_usage_of_ledger` 读到的账本数字与最终成交账单是否一致（账本由
`api_usage.py` 的 `UsageModel` 逐请求记，本身未改）；③断线时 `asyncio.run` 的取消传播是否会
先于我们的收口把任务带走。

## 0.18.4 — 2026-11-09

### 会话面板：已完成的行不再说「思考中」，用量改显实测 token，模型通道加空产出熔断

用户截图会话视图，看到大片 `✓ 原生请求 · deepseek-v4.1-flash`、`0k ch`、`思考中`、`仅工具调用`，
问「大多数请求都是失败的，没有结果输出，这会影响到使用额度以及效率吧」。

**先纠正一个误判：那些不是失败。** 全部 3143 条会话记录里 `status` 无一为 `error`，全是 `done`；
截图那轮任务（`job-mw81xjun-0`，42 篇）终态 `outcome: done`、失败 0。抽查三条「0 char」记录：
`output` 为空，`reasoning` 有 491 字推理，`tools` 里有 `str_replace_editor` 的完整参数——模型在
读页、在改页，正文由工具调用直接落盘，不经过对话正文。这是 agentic 写作的正常形态。

**但用户的直觉有一半是对的：额度确实在漏**，只是漏点与成败无关：

```
总请求 3143    输入 175,627,642 tok    输出 2,079,061 tok     （约 84 : 1）
正文为空的 2755 条（87.7%）里，2512 条有思考、2724 条有工具调用
真·空返回（无正文无思考无工具）30 条
```

三处独立缺陷，分别改掉：

**一、已完成的行挂现在进行时的「思考中」。** `emptyHint` 不看 `status`，`✓ done` 且正文为空
一律落到 `sessHintThinking`/`sessHintTools`，读起来像还在跑或卡住了。0.17.61 只修了 `running`
分支，`done` 分支没改。现在按状态分流：进行中说「思考中」，完成说「内容在思考里」；
工具同理（「仅工具调用」/「本轮在调工具」）。

同一个缺陷还有第二处：`data-empty` 判据是「无正文」，于是这些已完成、有思考的行被降了饱和度，
比同组其他行更灰，看着像出了问题。改成只有三空（无正文、无思考、无工具）才标记。

顺带修掉 `Math.round(73 / 1000)` 显示成 `0k ch`：不足千字按实际字节数显示。

**二、面板上的 `in 74k tok` 不是账单上的数。** `session meta` 的 `inputTokens` 是
`estimateTokens(prompt)` 的字符折算（中文 1 字 1 token、其余 3.5 字符 1 token），与上游用量
可以差出不少。桥本来就收到了 `usage` chunk，只是没往下传：

- `llm-bridge.js` 的 `usageSeen` 扩到四个字段（input / output / cacheRead / cacheWrite），
  两条 `onDone` 出口多传一个 `usage` 实参
- `beginSessionRecord` 的 `onDone(content, outputTokens, usage)` 用实测值覆盖估算，并写
  `inputTokensMeasured: true`。**计费量含缓存**：`TokenUsage.inputTokens` 是不含缓存的净输入，
  账单口径要加 `cacheRead + cacheWrite`（与 `openai-bridge.js:172-185` 同一换算）
- 面板把两者分开显示（`入 74k tok` / `入 74k tok（估算）`），估算值带 title 说明它是折算值。
  上游不回 `usage` 时（实测约 2%）保留估算、不标记实测，历史记录缺该字段一律按估算显示

**三、真正失败的那一轮：模型通道 27 次连续空返回，引擎却把每次失败记成「无需改动」。**
`job-mw80h05t-2`（dsh-git-worktree）在 00:26:36–00:30:55 拿到 27 次「HTTP 200 但只有
usage+finish 两个 chunk」，每次 3–31 秒；引擎按「输出重试 3 次」跑满后抛
`UnexpectedModelBehavior: Exceeded maximum output retries (3)`，8 个叶子写作失败，任务 partial，
空烧 629,386 input token（占该任务 5.4%）。

熔断加在桥的请求入口：连续这么多次「上游 200 却无正文、无工具调用」后，后续请求不再转发上游，
直接回 503，`stats` 记 `tripped`/`emptyStreakMax`/`rejectedAfterBreak`。**不终止引擎进程**——
已写的文章照常走质量门落地，终态如实标 partial，只是不再把额度烧在注定失败的调用上。
`native-run` 把熔断写进 notes，面板能看到「为什么这一轮后面的请求变少了」。

阈值默认 3，依据是真机游程分布：正常任务的最大连续空产出是 1 次（偶发一次后立刻恢复），
故障任务是 27 次，**两者之间没有过渡带**。配置项 `emptyStreakLimit`（0 = 关闭）同时进了设置页。

**四、顺手修掉两个一直存在的文案缺陷。** `t('requestLimitHint')` 与
`t('autoUpdateLabelHint')` 引用的键在字典里不存在（后者字典里叫 `autoUpdateHint`），
面板上直接显示键名本身。已补 `requestLimit`/`requestLimitHint`/`emptyStreakLimit*`/
`invalidRequestLimit`/`invalidEmptyStreakLimit` 并改掉拼错的那一处。

验证（测试文件不随仓库分发，故用 `.dbg-*.mjs` 临时脚本，已被 .gitignore 覆盖）：

```
.dbg-session-metrics.mjs  4 passed   桥交出 usage 四字段；实测覆盖估算且计费含缓存；无 usage 时保留估算
.dbg-empty-breaker.mjs    3 passed   达阈值停发上游且不再计费；中途恢复清零不误熔断；阈值 0 = 关闭
.dbg-extract-hint.mjs    11 passed   从 client.js 源码抽出 emptyHint/isEmptyish/charLabel 真实执行
.dbg-config-wire.mjs      2 passed   Config 暴露该键；0 原样保留、非法值退回 3
.dbg-wire-e2e.mjs         3 passed   runNativeJob 真的把 emptyStreakLimit 传进 startLlmBridge
.dbg-i18n-keys.mjs        键齐全     270 对键全匹配（含 t('xxx') 静态引用全集）
.dbg-i18n-dyn.mjs         键齐全     动态拼接键（${k}Hint、kind${X}、sessRole${X}、state${X}）全覆盖
```

反向验证（证明测试真的红得起来）：

```
把 emptyHint/isEmptyish/charLabel 改回旧逻辑 → 4 条 FAIL，还原后 11 passed
临时拆掉桥里的 stats.tripped 判断       → 熔断用例 FAIL，还原后 3 passed
```

**未验证**：真实上游连续空返回下的熔断行为。真机故障窗口是一次性事件，本轮只用手工构造的
「200 + usage-only」响应覆盖了这条路径，没有等第二次真实故障。熔断触发后的引擎侧反应
（503 会被 `_classify_exception` 翻成什么 blocker 文案）同样未在真实引擎上跑过。

## 0.18.3 — 2026-11-08

### 清理死代码：14 个符号 + 10 个空转的 default 导出

全仓扫了一遍「定义后无人引用」的符号（JS 按导出/顶层声明统计跨文件引用，Python 按顶层
def/class 统计全包引用），删掉 14 个完全没人用的符号，以及 10 个模块里无人 import 的
`export default` 块。净减 213 行，未新增任何行（两处 +1 行是 import 列表重排）。

完全无人引用的（跨文件 + 本文件都是零引用）：

```
lib/article-contract.js  ARTICLE_CONTRACT_VERSION / issueSummary / hasBlockingIssue
                         makeWriteSet / isWritable / normalizeWritePath   ← agentic 写集闸门，通道已下线
lib/engine/contract.js   CONSUMING_UPDATE_OUTCOMES / describeEngineResult
lib/engine/openai-bridge.js  isPlaceholderKey
lib/job-logs.js          removeLog
lib/update-record.js     loadUpdateRecord
index.js                 addUsage                                        ← 旧批通道的用量累加器
lib/engine/python/full_parallel_runtime.py  _SharedTreeIO               ← 被 _install_shared_tree_io 的闭包取代
lib/engine/python/stage_map.py              articles_ceiling
```

其中三处是「旧通道下线后的遗留」：`makeWriteSet`/`isWritable` 服务的是 agentic 工具的
`allowedWritePaths`（该通道 0.17.49 起不再产），`addUsage` 服务的是已删除的批通道用量统计，
`_SharedTreeIO` 是被 `_install_shared_tree_io()` 里的同名闭包取代的旧类——它一旦被实例化就会
绕过 `_ORIG_LOAD`/`_ORIG_SAVE` 的空值检查，留着比删掉更危险。

`loadUpdateRecord` 删掉后 `UPDATE_RECORD_VERSION` 仍被写入侧使用（`buildUpdateRecord` 落
`version: 1`），所以只降级了读侧，版本号本身保留。

10 个模块的 `export default { ... }` 块无人 import（全部用命名导出），删除；块内每个符号
在文件内仍被使用，删除后没有产生新的死代码。

验证：

- 全部 lib 模块 + `index.js` 逐个动态 import 成功（40 个导出不变）
- `node --check` 覆盖 30 个 JS 文件，`ast.parse` 覆盖 5 个 Python 文件
- 真实调用：`collectChangeSet` / `judgeOutcome` / `buildUpdateRecord` / `engineResult` +
  `validateEngineResult`（含非法 outcome 被拒）/ `inspectArticle` 四类判定（空文、合规、
  重复 frontmatter、围栏未闭合）行为不变
- `stage_map` 运行时：`map_stage(1)=graph`、`percent_of(2,0.5)=45`、`articles_percent(3,10)=62`
- `bin/cw.exe status` 正常输出变更清单

**未验证**：一次真实编译全流程（需 Python venv，约 174 分钟）。

## 0.18.2 — 2026-11-08

### 设置页补上 TechDocs 开关

`techdocs` 在 0.17.62 就进了 Config，但面板一直没渲染它、也没进 `SAVE_KEYS`。后果是它只能在
profile 的 `cordis.patch.yml` 里手写，而设置页看着像「这个功能没有开关」——用户在页面上找不到
它，`SAVE_KEYS` 里也没有这个键，即使手工渲染了也存不下去。

补法是把它接到「产物与提醒」段（`updateReminder` / `autoCommit` / `workspaceOnly` 之后），
文案说明它每轮会多导出约 37 个文件、并且不进 cw 索引——这个量级应该让人在打开前就知道。

```
Config 字段: 28 | SAVE_KEYS: 28
SAVE_KEYS 里但 Config 没有（会静默丢值）: 无
Config 有但 SAVE_KEYS 没有（面板改不了）: 无
```

`SAVE_KEYS` 是自动保存的字段表（`client.js:1229` 逐键比对 draft 与 base 生成 `form.mutate` 的
set 操作），所以键进表才会真正落盘。

**未验证**：浏览器里点一次开关看它落盘（需要重启宿主加载新 client bundle）。

## 0.18.1 — 2026-11-07

### 会话列表：终态记录不再摸磁盘，轮询从 40ms 降到 5ms

会话页每 5s 轮询一次全局端点，而全库 meta 有两千多条。拆开看单次 `listAllSessionRecords(200)` 的成本：

```
readdir 20 个任务目录   1.9ms
statSync 2096 个 meta  38.7ms   ← 只为判断「有没有变」
readFile 2096 个       56.5ms   ← 冷启动时每条都要读一次
JSON.parse 2096 个      1.5ms
```

原来的缓存按 `mtime:size` 判定，所以每次轮询仍然要把两千多个文件全部 stat 一遍——**热轮询 40ms 里 38ms 是白花的**。

**终态记录写完之后再不会被写。** 实测 2068 条终态记录的 mtime 与 `finishedAt` 偏差全部为 0，代码里也只有 `onDone` / `onError` 各写一次。所以拆成两个缓存：

- `sessionMetaFrozen`：读到终态（status 不是 running）就永久有效，之后不再碰磁盘。
- `sessionMetaLive`：只有仍在跑的记录需要确认更新。它每次追加只会变大，比序列化长度就够，不用 mtime，也不用真的 stat 出字节数——写入路径本来就要 `JSON.stringify` 一次，直接复用那份字符串的长度。

另外每个任务目录只解析最新的 `limit` 条：结果按时间取前 limit，单个任务最多贡献 limit 条，更早的不可能进结果。零填充文件名倒序即倒序 n，所以排序文件名再切片即可，不必 parse 全部。

验证（18 个任务、2050 条记录，同一份数据两版对比，各跑 3 次）：

```
            冷启动(limit=200)   热轮询(200)   热轮询(80)
0.18.0        709 / 757 / 761ms   39-41ms     36-41ms
0.18.1        400 / 450 / 479ms    4.7-5.0ms   3.4-3.9ms
```

热轮询快 **8×**，冷启动快 **1.6×**；两版返回的 200 条记录逐条一致。

真实 HTTP 端点（真 server、真 fetch）：冷 781ms → 热 14ms；运行中的记录从 out=7 改成 4321 后，下一次轮询如实看到 4321（缓存没把活记录冻住）；单任务 limit=80 / total=690 不变。

冒烟：`test-client-panel.mjs` 24 passed、`test-sessions.mjs` 全部通过（新增 6 条：跨目录预裁剪不漏记录、运行中记录变大能看到新值、运行中转终态立刻反映）。反向验证——把运行中的记录也当终态冻结，三条断言立即 FAIL（含「startedAt 最新的排最前」），说明这层缓存确实有牙。

## 0.18.0 — 2026-11-07

### 清除历史包袱：删除 Node 兼容通道，清理全部演进记录

用户要求：「全面清除过去的技术，清除过去的设计以及改动记录，这些东西留着会影响项目
开发以及判断。」四类全清，git 提交历史不动。

**删除 Node 兼容通道（`nativeEngine: false` 那条路）。** 它已经不接收新能力，却仍在
`index.js` 里占着一整套并行实现：五个阶段 handler（`tickArticles` / `tickCrosscut` /
`tickReview` / `tickIndex` / `tickCommit`）、`STAGE_HANDLER` 分派表、批次执行器
（`startBatchChatRun` / `startAgenticRun` / `submitBatchFor` / `settleJob`）、会话通道
（`dispatchSessionTasks` / `progressSessionTasks` / `resendSessionSteer`）、本地规划
（`localPlan`）、本地校对（`localReview` / `settleProofread`）、文章落盘闸门
（`writeValidated` / `tally`）、以及三个专属模块 `lib/agentic.js`（541 行）、
`lib/articles-agentic.js`（333 行）、`lib/agentic-host.js`（135 行）。

`index.js` 5404 → 3571 行，删除 1833 行；`client.js` 3002 → 2913 行。

连带删除的配置项（它们只对这个通道生效）：`bigEnabled` / `bigProvider` / `bigModel` /
`bigReasoningEffort` / `bigTokenBudget` / `bigConcurrency`，以及 Config 里从未接线过的
`planMode` / `symbolIncremental` / `agenticArticles` / `agenticMaxSteps` / `sessionTier`。
Config 从 39 项降到 28 项。

连带删除的死代码（静态扫描确认零引用）：`localPlan`、`packArticles`、`collectSources`、
`runRealtimeTasks`、`applyTaskResult`、`contractCheck`、`allowedLinkTargets`、
`auditExistingArticles`、`makeLinkExists`、`currentCommit`、`classifySessionTask`、
`buildSessionSteerText`、`writeValidated`、`tally`、`settleProofread`、`pruneOrphanModules`、
`ensureWikiEntry`、`normalizeIndexLinks`、`bigTierOf`、五个 `batch*Prompt` 构造函数、
`fixAnchors` 及其配套的 `fixChangelogAnchors` / `changelogSections` /
`repairUnclosedFrontmatter` / `wikiRelOf` / `CONTRACT_FS` / `numberLines` / `slugify`。

`tick()` 的通道分派简化为单一通道：`job.channel` 仍记账，但不再有 `STAGE_HANDLER`
回落。原生引擎不可用时明确报错，不再有「悄悄换通道」的可能。

**清理历史性注释。** 删掉所有「0.x.y 起」「曾经」「旧的」「已退役」「兼容通道」类表述
以及引用了已不存在代码的注释块。这类文字会影响后续判断——例如「关闭 nativeEngine
退回 Node 流水线」在通道删除后就是假话，仍在 Config 的 description 里。

**文档瘦身。** `CHANGELOG.md` 4228 → 389 行（保留最近 10 个版本，更早见 git log）。
`docs/fsoft-native-engine.md` 432 → 290 行：删掉阶段 0/1A/1B/1C/6 的历史验收记录与
阶段门禁表，改为「关键机制」（工作区快照、取消与超时、真机上才能暴露的约束表）；
删掉实际已不存在的 `test-engine-contract.mjs` 等测试文件引用。`README.md`、
`cordis.patch.yml` 同步去掉已删功能与不存在的配置项。

**验证**（全部为当轮命令输出）：

```
$ node --check index.js && node --check client.js   → 均通过
$ for f in lib/*.js lib/engine/*.js; do node --check $f; done   → 全部通过
$ node /tmp/dead2.js   → 顶层定义 113 个，真死代码 1 个（Config，导出，正常）
$ node /tmp/apply2.mjs
  注册工具: [ 'cw', 'codewiki_generate', 'codewiki_update', 'codewiki_progress' ]
  注册路由: /api/codewiki/{jobs,repos,sessions,sessions/item,logs,models,model-efforts,control}
$ node /tmp/smoke2.mjs
  Config 字段数: 28
  已删字段仍存在: []
  保留字段: [nativeEngine, nativeEnginePython, techdocs, maxConcurrency, moduleConcurrency, requestLimit, updateRung]
```

**未验证**：真实编译一轮（需要重启宿主加载新代码；旧进程内存里仍是删除前的实现）。

## 0.17.64 — 2026-11-07

### 命中排除清单时不再向会话解释

用户原话：「我就是要排除这个仓库，但是我希望在会话中不要说这个仓库被排除，因为我就是
把他排除了，不想这个仓库编译。」

这次改动**推翻了 0.9.1 的相反要求**（那时要「返回排除项，告诉模型此工作区被排除了」）。
当时的理由是不说清会让模型不知道发生了什么；实际用下来反过来了：模型看到「被排除」会去
追问用户为什么、建议到设置页把目录移出清单，而用户本来就是要它不编译——每一句解释都在
让模型复述一件用户早就决定的事。

所以命中排除清单时 `notes` 置空，两个工具的 render 直接返回一句中性话就收尾：

```
codewiki：本仓库无需处理，继续手头工作。
```

`state: 'excluded'` 仍然返回给调用方（面板、内部判据要用），只是不再进 render 文本、
也不再附带原因与「去设置页改配置」的引导。`submit()` 里的同类抛错保留——那是内部接口，
工具入口已经提前拦下，模型看不到它。

### 验证

```
# 隔离作业文件（DSH_CODEWIKI_JOBS_FILE 必须在 import 之前设置）后直调两个工具
--- codewiki_generate
  state: excluded | submitted: false | notes: []
  render: "codewiki：本仓库无需处理，继续手头工作。"
  泄露词: 无
--- codewiki_update
  state: excluded | submitted: false | notes: []
  render: "codewiki：本仓库无需处理，继续手头工作。"
  泄露词: 无
```

泄露词表 = `排除` / `excluded` / `清单` / `建 wiki`，两者均为空。

## 0.17.63 — 2026-11-06

### 编译终态不再给会话发消息

用户要求「取消 codewiki 编译失败把消息发给模型的这个功能」。确认范围后按「全部取消」
执行：成功、部分完成、失败、产物待提交，四种终态一律不再 steer 任何消息。

原来的 `wakeCompileSession(job, outcome, agents)` 有两个出口——失败发「【CodeWiki 编译
失败】任务 …」，`done` 但自动提交没成功发「【CodeWiki 产物待提交】…」。整条路径连同
`createJobService` 的 `onSettled` 回调参数、`fail()` 的 `notify` 选项一起删掉了：留着
一个永远传不到的回调只会让下一个人以为终态还有出口。`fail(job, msg, {notify:false})`
的唯一调用点（原实例停更作废排队项）也随之退回两参数。

保留的部分是**会话通道**，它跟终态通知是两件事：超批量预算的文章要 steer 给发起会话、
由会话模型派子智能体写作（`dispatchSessionTasks` / `resendSessionSteer`）。`agentsRef`、
`createUserMessage`、`reassignSession` 因此都还在，只是注释里「唤醒」的措辞改成了
「会话通道」——否则读代码的人会以为唤醒机制还在。

终态现在只从三处体现：面板任务列表、`codewiki_progress` 工具的返回、以及系统提示里
那条 `codewiki:update-reminder` section（自动提交失败时它仍会注入一次性的「产物待提交」
提醒——那是拉取式的，不会主动打断会话）。

### 验证

```
node --check index.js lib/job-store.js                     SYNTAX_OK
grep -rn "wakeCompileSession" --include=*.js .             无输出（已彻底移除）

# 模块导出面：唤醒函数消失，其余导出不变（57 个）
has wakeCompileSession: false   has autoCommitState: true   has commitHintText: true

# apply() 起来后不产生任何 steer（fake agents 服务记录每次 steer）
apply 完成，steered 条数: 0

# 端到端触发失败：用不存在的引擎解释器提交一次编译，等 tick 走到终态
submit 返回: {"submitted":false}
steered 条数（8 秒后）: 0

# 拉取式提醒没被误删：造一条 done + 写入 3 篇 + autoCommit 未成功的 job 记录
commitHintText(repo) → 1 条，文本为「【CodeWiki 产物待提交·一次性】…写入 3 篇文章…」
```

## 0.17.62 — 2026-11-06

### 同步上游 a1b9f4a，把 PR #155 的 TechDocs 导出接成开关

上游从 `1b4af43` 走到 `a1b9f4a` 只有两个提交，全是 PR #155「export Backstage TechDocs
projects」（13 文件 / +982 行）。**没有触及本插件依赖的任何内部模块**：`updater.py`、
`agent_orchestrator.py`、`generate_sub_module_documentations.py`、`call_graph_analyzer`
一行未动，两处运行时适配器的源码锚点（`IncrementalUpdater._run` 的 Step 5 段、
`DocumentationGenerator._generate_modules_in_order`）在新版本上仍然命中。

新能力本身是纯文件转换，不调模型：读一份引擎产物目录，产出 `mkdocs.yml` + `docs/`，
每页加 front matter、来源横幅（commit/日期/模型）与可折叠组件清单，交给 Backstage
TechDocs 渲染。接成配置项 `techdocs`，默认关。

**为什么默认关**：它是给文档站点发布用的附加产物，每轮提交会多出 37 个文件；编译本身
不需要它。

**为什么站点目录必须建在仓库外**：上游这一步是直接写盘的。让它往 `.codewiki/` 里写，
就绕过了落地器的写集封闭与回滚——`partial`/`failed` 的一轮会留下一份半截站点，而落地
器不知道它存在，既不会算进写集也不会回滚它。现在 `index.js` 在 `os.tmpdir()` 下建临时
站点，`entry.py` 把它传给 adapter，跑完由 `lib/engine/techdocs.js` 的 `captureSite()`
读成 `{rel, content}` 写集，在 `native-run.js` 段 3.8 并进本轮 `stateFiles`，与文章
**同一个事务**落进 `.codewiki/_techdocs/`。

**为什么只有真的读到站点才裁剪它**：`pruneRoots` 里 `_techdocs` 是有条件的
（`siteCapture.captured.length ? [TECHDOCS_DIR] : []`）。写死进去的话，某一次导出失败
（上游那条路径只 `click.secho` 警告、不失败整轮）就会让裁剪把上一轮整站删光，而这一轮
什么也没写——静默丢产物。

**站点里没有图片**：落地器的 extraFiles 通道要求 `content` 是字符串
（`apply-plan.js:1148`），二进制走不了。`captureSite()` 把非 UTF-8 文件记进 `skipped`。

`.codewiki/_techdocs/` 以 `_` 开头，因此与 `_native-state/` 完全一致的待遇：`cw index`
跳过整棵子树，孤儿页与索引收录校验不管它，`lib/change-set.js` 的 `isWikiProduct` 不会
把站点改动算成源码变化。它随编译一起提交，不进 wiki 索引。

### 顺带重写 7 个受管仓库的引擎锁

`UPSTREAM_COMMIT` 一变，所有既有仓库的 `.codewiki/engine-lock.json` 就与当前环境不符，
`compareLock` 报 `drift`，而 `native-run.js:305` 对 `drift` 是直接
`settle({outcome:'failed', stage:'env'})`——下一轮会在环境校验就失败。这次用
`buildLockBody` 生成与引擎自己落锁完全一致的正文，把 7 个仓库的锁重写到 a1b9f4a
（指纹 `815347593ef61e2a` → `deb591f66b067016`）。`version`/`pythonVersion`/`pipCheckOk`
沿用旧锁里的真实值：本次只有上游源码 commit 变了，venv 与解释器都没动。

### 验证

```
# 引擎升级后的接口兼容与锚点
CLIDocumentationGenerator.__init__ 参数 = [self, repo_path, output_dir, config,
  verbose, generate_html, commit_id, techdocs_dir]        has techdocs_dir: True
install_full_runtime(1) / install_incremental_runtime()   均成功，Step5 replaced: True
pip check                                    No broken requirements found.

# 真引擎算图（不花模型费）
probe-no-llm-graph.py --fsoft-src .probe-fsoft/src
  → "ok": true，R1–R5 五条判据全 true，total_components=15，edge_count=8

# 上游 techdocs 在本仓库真产物上实跑
codewiki.cli.main techdocs .codewiki/_native-state/docs <tmp>
  → ✓ Wrote 36 TechDocs pages，mkdocs.yml nav 38 行

# entry.py 接线
注入假 generator 后调 action_generate：techdocs_dir 已传入（绝对路径）
  C:\...\entry-td-site，generate_html=False

# runNativeJob 端到端（假引擎产物 + 假站点）
notes: "TechDocs 站点已导出 3 个文件到 .codewiki/_techdocs/"
artifacts.techdocsDir = '.codewiki/_techdocs'，techdocsFiles: 3
落盘 4 个文件（含 docs/.codewiki-techdocs marker）全部存在
_index.md 不收录 _techdocs（正确），git status --porcelain 为 clean（与文章同批提交）
captureSite 单独跑真站点：captured 38、skipped 0，隐藏文件确实收录
  二进制站点文件（PNG 头 + 非法 utf8）被跳过并记进 skipped，不冒充成写集项

# 上游 adapter 真导出分支（真 CLIDocumentationGenerator + 真 generate_techdocs，不碰模型）
_run_techdocs_generation() → site file count: 38，mkdocs.yml: True，
  marker: True，page count: 36

# 7 个受管仓库的锁重写后逐个跑生产路径 doctor
match  dsh-codewiki / dsh-git-worktree / dsh-presets-Switch / dsh-subagent-auto-router
match  Wxxy-CampusHub / Wxxy-CampusLogin / dsh-hindsight-on-demand
   （全部 status: match，无 diffs）
```

**未验证**：真引擎 + 真模型的完整一轮（宿主进程启动于本次改动之前，插件仍是旧代码，
`techdocs` 开关尚未生效）。这一环要重启宿主后跑一次真实编译才能确认。

## 0.17.61 — 2026-11-06

### 会话行：正在生成时标「生成中」，不再误报「无内容」

用户截图三条 `原生请求 · doubao-seed-2.1-lite` 都是「无内容」，问「这没有问题吗」。查证分两层。

**那三条是旧版本写的记录，内容确实丢了。** `job-mw4re442-f` 的 #11/#12/#13（17:25:51 / 17:25:56 / 17:26:00）meta 里连 `stage`、`reasoningChars`、`toolCalls` 三个字段都不存在——它们是 0.17.60 上线前写的。对应的 `full.json` 里 `promptLen` 分别 183977 / 184131 / 185137 字符，`outputLen` 全是 0。桥日志显示这三条请求的 chunk 构成：

```
#11  reasoning-delta 369, text-delta 43, tool-call-delta 15
#12  reasoning-delta  30, text-delta  0, tool-call-delta 28
#13  reasoning-delta   0, text-delta  0, tool-call-delta 28
```

内容都在思考与工具调用里，旧的 `textDeltaOf` 只认正文，整段丢掉了。这正是 0.17.60 修的那个 bug，历史记录无法回填。

**0.17.60 上线后的新记录是完整的。** `job-mw4s9yyc-2` 的 #1 是改动后第一条：`stage=articles`、`outputChars=89`、`reasoningChars=4191`、`toolCalls=1`、`outputTokens=3818`；详情端点返回思考全文（4191 字符）与 `str_replace_editor` 的完整参数（`{"working_dir":"docs","command":"view","path":"overview.md"}`）。

**但这轮还暴露一个真瑕疵：请求正在跑、增量还没到时，三者都是 0，行上也会标「无内容」。** 那个状态是「即将长出来」，不是「没有」。`emptyHint` 原来只在 `outputChars` 为 0 后依次看思考与工具，最后无条件落到 `sessHintEmpty`；现在在兜底前加一层：状态为 running 时显示 `sessLive`（生成中）。同一行的 `data-empty`（给行名降饱和度的标记）也同步排除 running，否则「生成中」的行名会比同组其他行更灰，看着像失败。

验证：

```
test-client-panel.mjs  24 passed, 0 failed
  （新增「正在生成且尚无增量时行上标生成中，不误报无内容」）
反向验证：临时删掉 running 分支 → 该用例 FAIL「生成中的空记录被报成了无内容」，
          还原后 24 passed
```

真机对账（`%TEMP%/dsh-codewiki-sessions`，603 条记录）：601 条是旧格式（其中 379 条无正文），2 条新格式且字段齐全。

## 0.17.60 — 2026-11-06

### 会话页：按流程分类、正文 Markdown 预览、修掉「打开没有内容」

用户第二轮反馈四件事：「还是不美观」「每个工作区的会话要按流程分类」「打开一些会话发现没有输出内容，这没有问题吧」「会话内部按 md 预览显示」。第三条不是观感问题——查下来是真 bug。

**一、「没有输出内容」是记录环节把内容丢了，不是模型没说话。**

真机上统计 101 条会话记录：48 条有正文，53 条 `outputChars=0` 但 `outputTokens>0`（#4 tok192、#5 tok284、#7 tok156、#8 tok371…）。token 确实产生了，正文却是空。翻桥日志 `/tmp/dsh-codewiki-logs/*.ndjson` 里的 chunk 构成：

```
{"block-start":3,"reasoning-delta":1094,"block-end":3,"text-delta":17,"tool-call-delta":11,"usage":1,"finish":1}
```

模型这一轮几乎没写正文，token 全在 `reasoning-delta`（思考）与 `tool-call-delta`（工具调用）里。而 `textDeltaOf(chunk)` 只认 `chunk.text` / `chunk.delta.text` / `chunk.content`——DSH 的 chunk 类型是 `{type:'reasoning-delta', text}` 与 `{type:'tool-call-delta', id, argumentsDelta}`（`@deepseek-ai/dsh-llm/lib/types/types.d.ts:463-472`），两种都不匹配，于是整段被当成「非文本 chunk」直接 `return`。

改成 `sessionDeltaOf(chunk)` 按 `type` 分流成 `{text}` / `{reasoning}` / `{tool}`；`beginSessionRecord` 分别累积正文、思考与工具（工具按 `id` 合并分片，`argumentsDelta` 是逐片流下来的，不合并会把一次调用记成几十条半截 JSON）。meta 新增 `reasoningChars` / `toolCalls`，full 新增 `reasoning` / `tools`。终态仍以 `onDone` 给的全文为准，只有它为空时才保留流式结果。

体感变化：那 53 条「空的」请求，点开能看到模型当时想的是什么、调了哪些工具、参数是什么。列表行上也会直接标注原因（「内容在思考里」/「这轮在调工具」），不必点开才发现是空的。

**二、按流程分类：阶段信息此前根本没进会话记录。**

会话 meta 里没有 stage 字段——95 条记录的 `name` 全是「原生请求 · doubao-seed-2.1-lite」，列表上完全分不清哪条是解析代码图、哪条是在写文章。阶段信息在引擎里是有的（`llm-bridge.js` 的 `currentStage`，由 `native-run.js:702` 的 `onProgress` 通过 `bridge.setStage(p.stage)` 同步），但 `onRequestStart` 的 task 只带了 `name/model/provider/batchPrompt`，没传 stage。

三处补上：桥的 `onRequestStart` 带 `stage: currentStage`；native 通道用 `task.stage || job.nativeStage`；batch chat 与 agentic 通道用 `t.stage || job.stage || 'articles'`。历史记录没有阶段，面板统一归到「未标注」，不回填、不猜。

面板因此变成三层：工作区（仓库名 + 条数）→ 编译阶段（阶段名 + 条数 + 完成/失败/在跑）→ 单条请求。阶段按流程序排（排队→解析→聚类→写文章→校对→校验→索引→提交），不按时间——按时间排会让同一个阶段在列表里出现多次、来回跳。折叠态全在 `collapsed` map 里，默认全展开：进这一页就是想一眼看完，折叠是用户的额外动作而不是前提。

**三、正文改 Markdown 预览。**

原来 prompt 与输出都是 `<pre>{text}</pre>`，模型输出的 `## 标题`、列表、代码块全按原文摊着。改用宿主 primitives 里的 `MarkdownText`（`variant: 'compact'`，未完成的请求带 `streaming`——它走增量解析器，能看着输出逐段长出来），分类用 `SegmentedTabs`：输出 / 提示词 / 思考 / 工具，后两个只在真有内容时出现。提示词按 `[system]/[user]/[assistant]` 切块，每块带粘顶的角色标签。

**四、视觉：三层各有各的语法，不再一律描边。**

仓库层只有标题与条数，靠留白和一条底边分隔；阶段层左侧一条 1px 竖线把「同一步的请求」圈在一起（缩进用 padding，竖线才连续）；请求层只用状态点，不描边。详情区两块面板吃掉剩余高度自己滚，`pre` 的 300px 限高彻底删除。

验证：

```
test-client-panel.mjs  23 passed, 0 failed
  （新增：同一工作区内按编译阶段分组 / 输出为空但产出了思考时行上说明原因 /
    会话详情正文按 Markdown 渲染且四个页签齐全 / 全局视图默认全展开）
test-sessions.mjs      全部通过
  （新增：阶段落进 meta / 思考全文落盘 / 同一 id 的工具分片合并成一条 /
    onDone 正文覆盖流式累积）
真实 HTTP（起真 server，打三个会话端点）：
  全局列表行带 stage=graph、outputChars=0 且 reasoningChars=11
  单条端点返回思考全文与合并后的工具调用 read_file {"path":"a.ts"}
  jobs 端点 nativeResult 不再携带 gate.articles 全量清单
```

一处取舍：`readSessionRecordDetail` 合并 full 与 meta 时，思考与工具的**计数**取 meta（3s 节流期间 meta 是内存里最新的），**内容**取 full（节流快照）。正在生成的请求点开时，计数可能比正文多出最后几秒的部分——这个差在 3s 内自愈，比让面板显示过期计数更好。

## 0.17.59 — 2026-11-06

### 会话页重做：详情占满整屏、进行中任务可读、轮询不再白跑

用户反馈三件事叠在一起：「会话标签页会话一多加载就慢」「UI 过于简陋」「点进会话详情只显示半屏，下面一半不显示还要滚动」「无法查看正在进行的会话」。查下来是四个独立缺陷。

**一、详情只占半屏：双层滚动容器把内容压成自己的高度。**

`[data-dscw-p-page]` 自带 `height:100%; overflow-y:auto`。打开会话视图时 `SessionView` 又用同一属性做根节点，于是两个 `height:100%` 套在一起——内层的高度落在「高度不确定的父滚动容器」里，撑不出满高；而详情里唯一的输出块还带着 `pre { max-height: 300px }`。结果就是详情撑到内容高度就停，剩下半屏空白，想看全还得滚外层。

改成：面板根节点在会话页加 `data-dscw-p-fixed`（`overflow:hidden`），高度由 `sesswrap` → `sessdetail` 一路 `flex:1 1 auto; min-height:0` 分配下去；prompt 与输出各自是一块 `[data-dscw-p-sesspane]`，内部 `pre` 自己滚，300px 限高整条删掉。两块面板都能点标题折叠，展开时各占一半可用高度。

**二、进行中任务是裸文本：两个 data 属性没有任何样式规则。**

`[data-dscw-p-active]` / `[data-dscw-p-activerow]` 从 0.17.5 起就在 JSX 里用着，样式表里却一条匹配都没有。渲染出来是几行无边框、无色条的纯文字，和下面带状态色条的请求行完全不在一个视觉体系里，看着就像没画完。

补齐了这两条规则（边框 + 浅底 + pulse 圆点 + `[data-idle="true"]` 灰化），并让全局视图里点一行进行中任务等于「只看这个任务的请求」（`focus`），顶部给一条可清除的筛选条——原本要在一堆跨仓库的请求里自己找。

**三、轮询每 5s 重建整棵列表，滚动位置与焦点被打断。**

`SessionView` 的 `pull` 无条件 `setList/setActiveJobs`，即使 payload 一字未变也触发重渲染。改成先算指纹（total + 每个活跃任务的 stage/percent/requests + 每条记录的 status/outputChars），与上次相同就直接 return。内容没变时列表不重建，滚动位置与键盘焦点都保住。

**四、服务端三处白跑。**

| 位置 | 旧做法 | 新做法 |
| --- | --- | --- |
| 全局会话端点算「已发几个请求」 | 对每个活跃任务 `listSessionRecords(id).length`——读全部 meta 再取 length | `countSessionRecords`：只数 `.meta.json` 文件名 |
| 全局会话列表排序 | 每次轮询读完全部 meta 才能按 startedAt 排序 | meta 按 `mtime:size` 缓存，命中只花 stat；排序换掉 `localeCompare`（ISO 时间串词法序即时间序） |
| 单任务会话列表 | 一次返回全部（446 条的旧任务是常态） | `limit` 参数，默认 80，配 `total` 供前端「再加载」 |
| jobs 端点 payload | `nativeResult` 原样带出 `gate.articles`/`incremental.hydrated` 等，前端只用两个 outcome | `nativeResultBrief` 只留 `outcome/stage/gate.outcome/apply.outcome` |

验证（同形态造数：30 个任务 / 2224 条请求记录，新旧两版 `installWebServer` 装在同一份数据上跑真实 HTTP）：

```
GET /api/codewiki/jobs
  旧 11.3ms / 601.9KB    新 6.5ms / 254.7KB    体积降 58%
  nativeResult 字段：旧 344.7KB → 新 2.6KB
GET /api/codewiki/sessions（全局）
  旧 990.9ms / 63.8KB    新 52.1ms / 63.8KB
GET /api/codewiki/sessions?jobId=job-bench-00
  旧 283.5ms / 114.3KB   新 14.2ms / 20.8KB    体积降 82%
  旧 sessions=446（无 total/limit）→ 新 sessions=80 total=446 limit=80
```

`test-client-panel.mjs` 21 passed（新增「详情：两块可伸缩面板取代限高盒子」一条，断言两块 pane、默认都展开、旧 `sessbody` 已消失）；`test-sessions.mjs` 全部通过。

## 0.17.58 — 2026-11-06

### 进度条只画已执行的阶段，未执行的不再占位

用户看图反馈：进度条的颜色分布是「按固定比例预先排好」的——准备中那一格明明只跑到「解析代码图 2%」，右边却已经摆着聚类、文章、校验、索引、提交的浅色块，看着像五条空槽而不是「现在到哪了」。

根因在 `stageSegments` 的过滤条件：`stageWeight(job, r.stage, running) > 0`。进行中时 `stageWeight` 对**每个**非排队阶段都返回 `STAGE_WEIGHTS[stage]`（非零），于是四个还没轮到的阶段照样被画成 `data-state="todo"` 的浅色段。

改成只画「已跑完 / 正在跑 / 失败在这一步」的段；未执行阶段的权重留成一段透明 spacer（`data-dscw-p-seg-ahead`），让带子的总宽不随阶段推进而跳变，同时把 `[data-dscw-p-segbar]` 的底色补成与普通进度条轨道一致——未执行的地方就是轨道底色，不是阶段色。

图例同口径：未执行的阶段不列出（列出来只有一排 0%，没有信息量）。prepare 展开的三格里，只保留已完成与正在跑的子阶段。

验证：`test-client-panel.mjs` 20 passed（三条受影响断言按新口径改写：准备中 2 段而非 7 段、写文章阶段 2 段而非 5 段、未开始的 cluster 不进图例，并新增「未执行部分留成 spacer」断言）。

## 0.17.57 — 2026-11-06

### 没源码变化就不再提交任务：丢掉永久携带的死路径 + 提交前的空转闸门

用户问「怎么感觉每次重启应用后都会有更新任务，不是已经更新完了吗」。查下来是两个独立缺陷叠加，两个都修了。

**根因一：`state.json` 的 `unconsumed` 会把死路径永久携带。**

`mergeUnconsumed`（`lib/engine/native-state.js:545`）的旧规则是「上一轮携带的路径只有出现在本轮 `committed` 里才算消化」。于是「文件已被删掉、又从未提交过」的路径永远进不了 `committed`，被无限携带，`effectiveChanges` 永远非空，`idleRound` 永不成立——工作区明明干净，每轮仍跑完整的依赖分析。

真机实测（修复前）：

| 仓库 | `unconsumed` | 其中磁盘上已不存在 |
| --- | --- | --- |
| `dsh-subagent-auto-router` | 37 | 37（全是 `.dsh-ops/panel/*.json`） |
| `dsh-git-worktree` | 7 | 6（全是 `.diag-tmp/*`） |
| `dsh-presets-Switch` | 0 | 0 |

修法：`mergeUnconsumed` 增加第三类判定——不在本轮 git 任何一路（committed / staged / unstaged / untracked / deleted / renamed）里的旧账判为**死条目**，`dropped` 出账并在 notes 里点名。被 `.gitignore` 忽略的文件同样丢弃：用户写进 `.gitignore` 就是声明「这不是仓库内容」，它永远进不了 commit，携带它等于保证空转，而丢掉不会少编译任何东西。被 git 看见的未跟踪文件仍然继续携带。

修复后用同一批真实仓库复验：`dsh-git-worktree` 丢 7 条、`dsh-subagent-auto-router` 丢 37 条，两仓库的 `effectiveChanges` 从「恒非空」降到 **0**。

**根因二：AutoScan 无条件提交任务。**

`codewiki_generate` 的原生通道分支（`index.js:4029`）必须接住 `cw status` 报 clean 的情况——`cw status` 只看 committed，看不见工作区变化与受管状态。代价是 AutoScan 每小时把每个仓库都提交成一条任务，真跑起来要 3 分钟以上依赖分析，之后才发现「变化 0 项」。

修法：新增 `idleNativeReason({ cwd, wikiPath })`（`index.js:1616`），在提交任务前判一次「这一轮没有任何可做的事」。判据乐观——任何一项判不准都返回 `null`（照常提交），宁可漏跳也不许丢变化：

- 变更采集失败 → 不跳（不知道有没有变化）；
- 受管状态缺件（`module_tree.json` / `metadata.json` / 依赖图）→ 不跳（引擎会转全量）；
- `state.json` 记录的 `headCommit` ≠ 当前 cw 基线 → 不跳（有别的任务前移过基线，范围对不上）；
- `effectiveChanges` 非空 → 不跳。

用 `headCommit` 而不是 `baseCommit` 对基线：`cw meta update` 写在基线阶段、取的是那一刻的 HEAD，也就是本轮跑完时的 `headCommit`；`baseCommit` 是本轮开始时的旧基线，天然落后。

**验证（当轮实测）**

- `test-engine-native-incremental.mjs`：用例 19 新增 8 条断言（死条目丢弃 / 活口保留 / gitignore 同样丢弃 / 未跟踪新文件仍进变化集 / state.json 不再写回死条目 / notes 点名）→ **172/172 通过**。
- `test-batch.mjs`：新增 6 条断言直接测 `idleNativeReason`（干净→跳、有未提交改动→不跳、改动撤回→重新可跳、旧账有活口→不跳、状态缺件→不跳、headCommit 对不上→不跳）→ **123 通过**。
- `test-engine-native-job.mjs` 142/142、`test-job-reliability.mjs` 125/125、`test-engine-apply-plan.mjs` 62、`test-article-contract.mjs` 33、`test-config.mjs`、`test-worktree.mjs`、`test-wiki-entry.mjs` 全通过。
- 真实仓库复验：`dsh-git-worktree` / `dsh-subagent-auto-router` / `dsh-presets-Switch` / `Wxxy-CampusHub` 四个仓库的 `idleNativeReason` 全部判为「跳过本轮」，`dsh-codewiki` 因工作区有 27 项真实改动判为不跳。

## 0.17.56 — 2026-11-06

### 「准备中」不再是一格黑箱：按引擎子阶段展开，并按已解析文件数推进

面板的 `prepare` 一格吞了引擎三段：`env`（探测环境）、`graph`（解析代码图）、`cluster`（模块聚类）。真机上这三段耗时差两个数量级——`env` 三秒，`graph` 三到四分钟，`cluster` 十几分钟——而进度条整段**一动不动**。

不动的原因在上游：FSoft 把阶段内的 `update_stage` 全写在 `if self.verbose:` 里（`.probe-fsoft/src/codewiki/cli/adapters/doc_generator.py:207/225/234`），`entry.py:1015` 传的是 `verbose=False`，于是 `stage_progress` 恒为 0，`percent_of(1, 0.0)` = 0%。直到阶段跑完 `complete_stage()` 才一跳跳到 36%。实测 `job-mw4d5snr-7`：`02:36:58 graph 0%` → `02:40:24 graph 36%`，中间 3 分 26 秒零帧。

两处改动：

1. **引擎侧（`lib/engine/python/entry.py`）**：`_DetailHandler` 新增 `parse` / `parse-start` 两条正则，从上游 `call_graph_analyzer.py:118` 的 `[12/36] lib/engine/client.js (4.2s elapsed, ~8.1s remaining)` 里抽出已解析数与总数；`frame_percent` 在阶段 1 用 `percent_of(1, done/total)` 算真实比例；进度帧的 message 补「已解析 12/36 个源文件」。心跳从 60s 收到 10s——FSoft 每解析约十分之一文件才打一条日志，60s 一帧意味着整段只闪 3 次。心跳仍不推进 `percent` 之外的东西，也不改任何 FSoft 行为；`nativeLogSig` 去重让重复帧不进日志。

2. **面板侧（`client.js`）**：`prepareRows()` 在「当前正处在 prepare」时把一格拆成 `env`/`graph`/`cluster` 三段，段宽按 `nativeStageTimings`（新字段）的真实耗时、未跑到的按预估权重补齐；色相从 `prepare` 的 196 向两侧各偏 12°。引擎自报 percent 是整轮口径，三段的区间并不相同（`env` 0-100、`graph` 0-36、`cluster` 36-54，来自 `stage_map.py` 的 `FSOFT_STAGE_WEIGHTS` × `CEILING`），所以按 `ENGINE_PCT` 表归一化，否则 `graph` 跑完只显示 36%。

顺带修两处：

- `stageFraction` 对 `prepare` 段也按 0..54 归一化。此前直接用引擎整体 percent / 100，准备跑完时这一段只填到 8.6%，总进度偏小一半。
- 分段带的触发条件从 `pct > 0` 改成 `hasLiveSegments(job)`。刚进 `graph` 时归一化后就是 0%，旧的判据会退回一条空的纯色条——恰恰把用户要看的「解析到第几个文件」藏起来。

`index.js` 新增 `job.nativeStageTimings`（按引擎阶段累加的真实耗时）与 `nativeStageAt`，并在 `jobSummary` 与 `codewiki_progress` 的 schema 里暴露。`stageTimings` 仍是面板粗粒度五段的口径，两者不混用。

验证：`test-engine-python-entry.mjs` 24 passed（新增解析进度断言）、`test-client-panel.mjs` 20 passed（新增「准备中按引擎子阶段展开三段」「离开准备段后不再展开」，含反向验证）、`test-engine-native-job.mjs` 142/142、`test-engine-apply-plan.mjs` 62、`test-batch.mjs` 117、`test-config.mjs`、`test-wiki-entry.mjs` 全过。

## 0.17.55 — 2026-11-06

### 删掉进度条右侧的迷你趋势线

0.17.35 起进度条右端有一条 48×14 的 SVG 折线，画的是最近 24 次轮询的 `overallPct`。本意是「数字告诉你在哪，斜率告诉你还动不动」，实际不成立：分段带已经把阶段、完成度、耗时全画出来了，多一条折线既重复又不解释任何东西；它的颜色用 `--dsw-alias-brand-primary`，这个变量在本机主题里映射到 `--dsw-static-neutral-bluish-1000` = `#0f1115`，画出来是一条黑线，看着像进度条末尾的残影。

删除范围：渲染块（`trendOf(job.id).length > 1 ? … el(Spark, …)`）、采样块（每轮 `pctTrendRef` 写入）、`pctTrendRef` / `trendOf` 定义、`[data-dscw-p-trend]` CSS、中英 `trendHint` 两条文案。`Spark` 组件保留——吞吐徽标（tok/s）还在用它。

---

更早版本（0.17.54 及以前）见 git log。

### 审核修复补充（分支续跑与备选模型）

- **续跑现场精确还原**：按叶子记录的 `changed_rel` / `removed_rel` 相对路径还原未完成基线页，已完成 `delete` 叶子的页面不被快照复活，跨目录同名 stem 不误跳；进度跳过键统一为模块路径 `"/".join(leaf_path)`。
- **跳过水合的安全兜底**：Python 发现冻结计划失效（源码图变化或快照缺失）时，先把 `docsDir` 的 Markdown 退回基线快照再重跑首轮 `_plan`，不带着半成品现场污染新计划。
- **上游 `_execute_plan` 账本与字段修复**：补传 `old_graph_path`（修复 Step 6.2 `old_graph` 未定义 `NameError`）、序列化回填 `ownership`/`fallback`/`detector_notes`，续跑账本无缺失。
- **其他**：断点基线快照目录在 `index.js` 收尾清理中一并删除；`install_incremental_adapters(resume=...)` 重复调用可更新开关；并发在途的主模型请求遇到 429/渠道拒绝等模型不可用时直接改打备选；切换模型时清空旧思考档位选择。
- **基线元数据与旧图同步还原**：基线快照在 `_plan` 之前采集，除 `.md` 外还包含 `module_tree.json`、`metadata.json`、引用索引与基线依赖图；计划失效回退或现场续跑时一并还原，并用快照里的基线依赖图覆盖 `*.prev.json`，避免把首轮半成品图当旧图 diff 漏掉首轮改动；快照目录缺失时 Node 不再跳过重水合。续跑账本回填 `rec.reports`。
- **备选模型改为下拉直选**：去掉单独的备选提供商下拉与模型手填框，合并为一个「备选模型」下拉（首项「不启用备选模型」，其余按提供商分组列出目录内全部模型），选中自动配对提供商与模型并联动思考档位。
- **设置页布局优化**：三列瀑布流改为「左：模型与增量、右：运行与调度」双列独立堆叠网格（窄屏自动退单列），消除高卡片拉出的大片空白；备选模型与思考程度、请求上限与空产出熔断并排双栏，`tau_*` 阈值改 2×2 紧凑网格，按环节档位标签加宽防换行，字段标签与说明层级收紧。
