// dsh-codewiki — 客户端半侧（浏览器）v0.4.1
// 两个挂载点：
// 1. 「插件」页 `plugins.item`（id = codewiki，与 profile patch 条目一致）——设置表单；
// 2. 侧边栏面板 `main` + `sidebar.panellist`（参照 dsh-hindsight-on-demand）——编译任务进度与取消，
//    数据来自宿主半侧 webServer 端点 GET /api/codewiki/jobs、POST /api/codewiki/control（仅回环）。
// 设置读写经 configForms（宿主半侧 Config 服务命名空间 'codewiki'）；
// id 必须等于 package.json 的 name（client-modules 按 nearestPackage 的 name 校验注册者）；
// 词典值必须是字符串——词典值若为函数，t() 会回退返回键名。

window.__ModuleLoader__.load({
  id: '@ikliml666/dsh-codewiki',
  factory(require) {
    const React = require('react')
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives')
    const { Switch, Button, Input, Tag, MarkdownText, SegmentedTabs } = primitives

    const NS = 'codewiki' // profile patch 条目 id = 设置命名空间
    const KEY = 'codewiki' // 面板 key；sidebar.panellist 的 id 必须与它一致
    const JOBS_PATH = '/api/codewiki/jobs'
    const CONTROL_PATH = '/api/codewiki/control'
    const PANEL_ORDER = 52 // 排在 dsh-hindsight-on-demand（50）之后
    const POLL_MS = 2000
    const REPOS_PATH = '/api/codewiki/repos'
    const MODELS_PATH = '/api/codewiki/models'
    const EFFORTS_PATH = '/api/codewiki/model-efforts'
    // 目录未声明 efforts 的模型（如 trae/mimo-v2.6-flash）在设置页展示的通用思考档位；
    // 选了模型不支持的值由 llmChat 兜底剥档重试，不会失败
    const GENERIC_EFFORTS = ['off', 'low', 'medium', 'high', 'xhigh', 'max']
    const REPOS_POLL_MS = 10000
    // queued 单列在最前：单项目串行时后提交的项目在此等待，阶段条第 0 个点亮表示排队。
    // 后面五步就是编译真实发生的事，一步不多：准备（探测环境+解析代码图+聚类）→ 写作 →
    // 校验 → 索引 → 提交。
    // 「校对」不再单列一步：它是质量门死链检查的修复动作（检测→改正文→复检），与质量门
    // 本身是一件事的两半，分两格只会让人以为有两道重复检查。细分名称仍在活动流里可见
    // （NATIVE_STAGE_KEYS.proofread）。
    const ACTIVE_STAGES = ['queued', 'prepare', 'articles', 'validate', 'index', 'commit']
    // 「准备」一格实际是三件事，耗时还极不均衡：探测环境（秒级）、解析代码图
    // （真机 3-4 分钟）、模块聚类（全量轮十几分钟）。压成一格时用户只能看到
    // 0% 冻住，分不清是在解析还是卡死了。这三段只在 prepare 期间展开显示，
    // 段宽来自 nativeStageTimings（引擎自己报的真实阶段耗时）；老任务没有这份
    // 数据就退回原来的一格，不编造比例。
    const PREPARE_STAGES = ['env', 'graph', 'cluster']
    const PREPARE_WEIGHT = { env: 0.08, graph: 0.62, cluster: 0.30 }
    // 引擎自报 percent 是「整轮」百分比，而 prepare 覆盖 FSoft 阶段 1+2，所以
    // 这三段的读数区间并不相同：env 帧直接报自身 0-100；graph 是
    // percent_of(1, p) = 0..36；cluster 是 percent_of(2, p) = 36..54。
    // 界值来自 lib/engine/python/stage_map.py 的
    // FSOFT_STAGE_WEIGHTS={1:0.40, 2:0.20} × FSOFT_PROGRESS_CEILING=90。
    // 不归一化的话，graph 跑完只显示 36%，看上去永远没跑完。
    // 区间与 stage_map.py 的 percent_of × CEILING(90) 及 native-run.js 的 Node 收尾帧对齐：
    // graph 0..36、cluster 36..54、articles 54..81、validate 81..92（阶段4/5 在 81..90，Node 质量门 proofread 88 / validate 92）、index 92..95。
    const ENGINE_PCT = { env: [0, 100], graph: [0, 36], cluster: [36, 54], articles: [54, 81], proofread: [81, 92], validate: [81, 92], index: [92, 95] }
    const withinRange = (stage, pct) => {
      const r = ENGINE_PCT[stage]
      if (!r || !Number.isFinite(pct)) return 0
      const span = r[1] - r[0] || 1
      return Math.max(0, Math.min(1, (pct - r[0]) / span))
    }
    const nativeSelfPct = (job) => {
      const ns = job.nativeStage
      if (!Number.isFinite(job.nativePercent)) return null
      if (ENGINE_PCT[ns]) return Math.round(withinRange(ns, job.nativePercent) * 100)
      return Math.max(0, Math.min(100, Math.round(job.nativePercent)))
    }
    const articlesWrittenNum = (job) => Number(job.nativePagesWritten ?? job.writtenCount) || 0
    const articlesCountText = (job, translate) => `${translate('writtenLabel')} ${articlesWrittenNum(job)} ${translate('unitArticle')}`
    const isWritingArticles = (job) => job.channel === 'native' && (job.nativeStage === 'articles' || job.stage === 'articles')
    // 每个阶段一个固定色相，用来在同一条进度条里区分「时间花在哪一步」。
    // 色相挑的是彼此相距 40° 上下、且在中低饱和下仍能分辨的几支：青→蓝→紫→琥珀→绿。
    // 明度与饱和度写在 CSS（58% / 52%），两套主题下都不用改。
    const STAGE_HUE = { queued: 210, prepare: 196, articles: 262, validate: 32, index: 152, commit: 220 }
    // 已落盘的历史任务里可能还留着别的阶段名：不映射的话 indexOf 得 -1，步骤条在
    // 失败/取消时会整条熄灭、不标红，用户看不出卡在哪一步。
    const LEGACY_STAGE = { plan: 'prepare', crosscut: 'articles', review: 'validate' }
    const stageOf = (job) => LEGACY_STAGE[job?.stage] ?? job?.stage

    const zh = () => ({
      title: 'CodeWiki',
      summary: '随仓库的代码 wiki（<repo>/.codewiki/）：全批量流水线编译（零子代理），侧边栏面板可看进度。',
      intro: '维护各仓库 .codewiki/ 目录下的活 wiki（随仓库提交共享）。此处设置经 configForms 热生效，无需重启。',
      secRun: '运行',
      enabled: '启用插件',
      enabledHint: '停用后 cw 与 codewiki_generate 直接报错。',
      updateReminder: 'wiki 维护提醒',
      updateReminderHint: '改完代码后提醒更新 wiki（仓库根需有 CodeWiki.md）。',
      searchEnabled: '本地索引搜索',
      searchEnabledHint: '启用 codewiki_search / codewiki_read；关闭后立即拒绝新调用，并暂停 watcher 后台重建。',
      searchIndexWaitMs: '结构索引等待（毫秒）',
      searchIndexWaitMsHint: '默认 5000；精确搜索超时回退原生 grep，结构查询明确报告尚未就绪。',
      autoCommit: '自动提交编译产物',
      autoCommitHint: '由插件在主题分支提交并合并回原分支，只动 .codewiki/ 与 CodeWiki.md。',
      workspaceOnly: '只显示工作区任务',
      workspaceOnlyHint: '任务页只显示已添加工作区里的任务。',
      techdocs: '导出 TechDocs 站点',
      techdocsHint: '每轮额外导出 Backstage TechDocs 站点到 .codewiki/_techdocs/（约 37 个文件，不进 cw 索引）。',
      mainBranchOnly: '仅编译主分支',
      mainBranchOnlyHint: '只在主分支编译；其他分支手动触发会提示，自动更新与接力自动跳过。主分支名按 origin/HEAD 或本地 main/master 识别。',
      dirtyWorkspaceTask: '脏工作区定时清理',
      dirtyWorkspaceTaskHint: '源码有未提交改动时暂停自动编译，并由宿主定时任务在该仓库新建会话（默认 workbuddy/hy4.1-flash）提交已完成改动；关闭时立即暂停已建任务。',
      serialProjects: '单项目串行',
      serialProjectsHint: '开启时只推进一个仓库；关闭后按并行上限推进。',
      parallelProjects: '并行项目上限',
      parallelProjectsHint: '同时推进的仓库数；需关闭单项目串行。',
      queueWaitLabel: '排队',
      runTimeLabel: '执行',
      queueAheadLabel: '在等',
      // 会话分组：与 DSH 的会话概念对齐，一个会话发起的编译放一起。
      // 阶段分组（1.3.0）：请求按「仓库 → 编译阶段 → 请求」三层排，组头要能一眼看出这一步在做什么、
      // 跑完了几条、有没有失败。历史记录没有阶段字段，单独归一组并说明原因，不假装它属于某一步。
      // 循环分组：同一轮 agentic 工作里会有几十上百次工具往返，面板把它们平铺时
      // 看起来像「几十次独立失败」。按「输入上下文回落」切成循环，让「1 个循环 100 轮」
      // 与「100 次请求」在视觉上分得开。
      // 详情页签：默认落在「输出」上——prompt 是给模型的指令，人点开多半是想看模型答了什么。
      // token 数两套说法：实测来自上游 usage（账单口径），估算按 prompt 字符折算。
      // 分开显示是为了让人知道哪个数能拿去对账。
      // 行内提示：没输出时直接说清是哪种情况，别让人点开才发现是空的。
      // 进行时与完成时必须是两套说法：`✓ done` 的行挂「思考中」读起来像还在跑或卡住了，
      // 而 agentic 写作本来就是把整轮推理写在 reasoning 里、正文由工具调用落盘。
      secCompile: '编译模型',
      fallbackModelPick: '选择模型',
      tauGroupTitle: 'Tau 阈值',
      tauGroupHint: '留空使用上游默认值（标签右侧角标即默认值）；各项方向含义不同，悬停可查看完整说明。',
      secRunHint: '插件开关、索引与文章语言。',
      secScheduleHint: '定时自动增量编译与排除目录。',
      secCompileHint: '主编译模型；阶段模型在「阶段模型与档位」里单独选，留空跟随这里。',
      requestLimit: '单模块请求上限',
      requestLimitHint: '单个模块写作的 LLM 请求上限（1–1000）。写不完时引擎会续发补写提醒，每次提醒各吃一份预算；大模块撞上限会让整轮从完成掉成部分完成。',
      emptyStreakLimit: '空产出熔断',
      emptyStreakLimitHint: '连续这么多次「上游返回 200 却没有任何正文/工具调用」就停发，不再把额度烧在注定失败的调用上；已写文章照常落盘。0 = 关闭。',
      leafNoProgressLimit: '无净进展熔断',
      leafNoProgressLimitHint: '同一片叶子的编辑连续这么多次写操作后文件状态仍是出现过的旧状态（来回改又撤销的振荡），就中止该叶记为部分完成，不再烧到请求上限。0 = 关闭。',
      staleFixConcurrency: '陈旧引用修复并发',
      staleFixConcurrencyHint: '写完叶子后的陈旧引用修复（Step 6.2）按页并发出队，同时最多修几页（1–8）。默认 2；调高更快但请求更密、更易撞限流，1 = 串行。',
      overviewRefreshConcurrency: '父总览刷新并发',
      overviewRefreshConcurrencyHint: '增量收尾（Step 6.2b）按层并发生成受影响的父模块总览，同时最多几篇（1–8）。默认 2；同层总览互不依赖，调高更快但请求更密、更易撞限流，1 = 串行。',
      proofreadConcurrency: '语义校对并发',
      proofreadConcurrencyHint: '质量门报出死链后按页并发校对（每页一次模型请求），同时最多几篇（1–8）。默认 2；调高更快但请求更密、更易撞限流，1 = 串行。',
      batchProvider: '模型提供商',
      batchProviderHint: '模型设置里已注册的提供商；凭证由宿主按它解析。',
      batchProviderMissing: '目录不可用，请手填 provider id',
      batchModel: '编译模型',
      batchModelHint: '该提供商下的模型 id，目录外的可手填。',
      batchModelManual: '手填模型 id…',
      fallbackProvider: '备选提供商（可选）',
      fallbackProviderOff: '不启用备选模型',
      fallbackProviderHint: '可选：主模型不可用时自动切到该提供商下的模型；留空「不启用」即关闭备选。',
      fallbackModel: '备选模型',
      fallbackModelHint: '可选。主模型遇到限流、渠道拒绝、鉴权失败、持续超时/5xx 或连续空产出时自动切换，本轮后续请求继续用它；选「不启用备选模型」即关闭。',
      fallbackReasoningEffort: '备选模型思考程度',
      fallbackReasoningEffortHint: '留空使用备选模型自身的默认思考档位；切换后按环节设的档位不再作用于备选模型。',
      catalogLoading: '正在读取模型目录…',
      catalogUnavailable: '模型目录不可用（{error}）——可手填提供商与模型 id。',
      catalogEmptyModels: '该提供商没有可枚举的模型，请手填模型 id。',
      batchReasoningEffort: '思考程度',
      batchReasoningEffortHint: '取自模型目录声明的档位；留空用模型默认。',
      batchReasoningEffortModel: '模型默认',
      batchReasoningEffortLoading: '正在读取该模型的思考档位…',
      batchReasoningEffortNone: '该模型未声明可选思考档位，只能用默认档。',
      batchReasoningEffortGeneric: '该模型目录未声明可选思考档位，以下为通用档位供手动指定；若模型不支持所选值，请求会自动回落模型默认档（不会失败）。',
      batchReasoningEffortError: '读取思考档位失败（{error}）——先用模型默认档。',
      effortByStageFallback: '（用兜底档）',
      secStages: '阶段模型与档位',
      secStagesHint: '给会调用模型的阶段单独选模型与思考档位；留空跟随主编译模型与全局兜底档。',
      secLimits: '请求与并发',
      secLimitsHint: '单轮请求上限、熔断阈值与各环节并发数。',
      stageModelCluster: '模块聚类',
      stageModelArticles: '文章写作',
      stageModelProofread: '语义校对',
      stageModelFollow: '跟随主模型（{model}）',
      stageModelFollowPlain: '跟随主模型',
      stageEffortLabel: '思考档位',
      stageEffortModelDefault: '模型默认档',
      stageOnlyNote: '只列会调用模型的阶段（模块聚类 / 文章写作 / 语义校对）；依赖图、质量门、索引与提交不调用模型。',
      stageModelsHint: '配了独立模型后，档位留空 = 该模型默认档；备选模型是通道级兜底，阶段模型不可用时整轮切到备选。',
      fallbackSummaryOff: '未启用',
      fallbackSummaryOn: '已启用：{model}',
      articleLanguage: '文章语言',
      articleLanguageHint: '留空则跟随当前会话语言。',
      binaryPath: 'cw 可执行路径',
      binaryPathHint: '留空优先用 PATH 里的 cw，其次插件自带 bin/cw.exe。',
      secScale: '并发与语言',
      secNative: '原生引擎',
      secNativeHint: '编译由上游 FSoft 引擎完成；关掉后不编译。',
      nativeEngine: '使用原生引擎',
      nativeEngineHint: '需要本机 Python 3.10+；环境不闭合会明确失败，不会悄悄换通道。',
      nativeEnginePython: 'Python 解释器',
      nativeEnginePythonHint: '留空依次用 DSH_CODEWIKI_PYTHON、PATH 里的 python。',
      nativeEngineEntry: '引擎入口脚本',
      nativeEngineEntryHint: '留空用插件自带的 entry.py。',
      nativeEngineTimeoutMs: '单次编译超时（毫秒）',
      nativeEngineTimeoutMsHint: '0 = 默认 180 分钟；超时按 partial 保留已写文章。',
      secIncremental: '增量策略（原生通道）',
      secIncrementalHint: '只在增量轮生效（scope=auto/stale 且已有编译基线）。留空一律用上游默认值，改错只会让增量更保守或更激进，不会写坏文章。',
      updateRung: '增量档位',
      updateRungDefault: '上游默认（3）',
      updateRungHint: '留空 = 3（组件级增量，全部能力）。3b = 同 3 但依赖跟两跳，影响面更大；2 = 只重写受影响的叶子页、不原地打补丁；1 = 纯规则失效，不开路由/重聚类/依赖扩散/陈旧扫描（最保守也最慢）；0 = 放弃组件级增量，每轮都按文件失效重写全部文章。',
      updateTauNb: 'tau_nb',
      updateTauNbHint: '0–1，路由判据：一个叶子里聚集多少比例的新增组件邻居才把改动路由过去。留空 = 0.5。',
      updateTauGrow: 'tau_grow',
      updateTauGrowHint: '0–1：新增组件占多少比例触发整体重聚类。留空 = 0.33。',
      updateTauFull: 'tau_full',
      updateTauFullHint: '0–1：活跃叶子占全部叶子超过此比例就整仓重写。留空 = 0.5；调大更倾向增量（快、可能漏改），调小更倾向重写（准、慢）。',
      updateTauTree: 'tau_tree',
      updateTauTreeHint: '0–1：新建+删除+重聚类的叶子占比超过此值就整仓重写。留空 = 0.3。',
      updateTauDefault: '默认',
      autoSaveIdle: '改动会自动保存',
      autoSaving: '保存中…',
      autoSaved: '已保存',
      autoSaveFailed: '保存失败，稍后会重试',
      autoSaveRetry: '立即重试',
      autoSaveHint: '改动停手 0.5 秒后自动保存，无需手动提交。',
      readonlyHint: '当前配置只读，改动不会落盘。',
      overviewClean: '干净',
      overviewStale: '有变更',
      overviewPending: '待确认',
      overviewBusy: '编译中',
      overviewTotal: '仓库',
      loadingLabel: '加载中…',
      conflict: '保存冲突：设置已被他处修改，请重试。',
      invalidRequestLimit: '单模块请求上限须为 1–1000 的整数。',
      invalidEmptyStreakLimit: '空产出熔断阈值须为 0–20 的整数（0 = 关闭）。',
      invalidLeafNoProgressLimit: '无净进展熔断阈值须为 0–30 的整数（0 = 关闭）。',
      invalidStaleFixConcurrency: '陈旧引用修复并发须为 1–8 的整数。',
      invalidOverviewRefreshConcurrency: '父总览刷新并发须为 1–8 的整数。',
      invalidProofreadConcurrency: '语义校对并发须为 1–8 的整数。',
      invalidStageModel: '阶段模型格式非法：{value}（应为 provider/model）。',
      panelTitle: '编译任务',
      panelEmpty: '暂无编译任务——在会话里运行 codewiki_generate 开始编译。',
      stageQueued: '排队中',
      stagePrepare: '准备中',
      stageArticles: '写文章中',
      stageReview: '校对中',
      stageValidate: '校验中',
      stageIndex: '建索引中',
      stageCommit: '提交产物中',
      stageDone: '已完成',
      stagePartial: '部分完成',
      stageFailed: '失败',
      stageCancelled: '已取消',
      // 原生引擎（阶段 4）八段契约的真实阶段名：面板阶段条仍是粗粒度六步，
      // 引擎自报的阶段另显示一行——两者不是一回事，混着显示会让人以为步骤条错了。
      nativeStageLabel: '引擎阶段',
      channelNative: '原生引擎',
      nativeEnv: '探测环境',
      nativeGraph: '解析代码图',
      nativeCluster: '聚类模块',
      nativeValidate: '产物校验',
      nativeProofread: '语义校对',
      nativeBaseline: '推进基线',
      gateLabel: '质量门',
      applyLabel: '落地',
      stepQueued: '排队',
      kindFull: '全量',
      kindStale: '增量',
      kindResume: '续查',
      writtenLabel: '已写',
      failedLabel: '失败',
      unitArticle: '篇',
      cancelJob: '取消',
      cancelRequestedLabel: '取消中…',
      settings: '设置',
      elapsedLabel: '已用时',
      historyLabel: '历史任务',
      changedLabel: '变更文件',
      autoCommitOk: '产物已自动提交',
      autoCommitNone: '产物无改动，未提交',
      autoCommitPending: '产物未自动提交',
      wikiAt: 'wiki：',
      tabOverview: '总览',
      tabTasks: '任务',
      tabSettings: '设置',
      reposEmpty: '当前工作区与历史编译记录里还没有可显示的仓库——在会话里打开仓库后运行 codewiki_generate 开始编译。',
      overviewLoadError: '仓库总览加载失败',
      overviewRefreshError: '最新仓库状态刷新失败，当前显示上次结果',
      retryLabel: '重试',
      stateMissing: '未初始化',
      stateUncompiled: '未编译',
      stateClean: '最新',
      stateStale: '有变更',
      stateError: '出错',
      excludedTag: '已排除',
      excludeRepo: '排除',
      unexcludeRepo: '取消排除',
      autoTag: '自动',
      schedTitle: '自动更新调度',
      schedOn: '开',
      schedOff: '关',
      schedEvery: '扫描间隔',
      schedLast: '上次扫描',
      schedScanning: '正在扫描…',
      schedNever: '从未',
      schedMinutes: '分钟',
      compileNow: '更新',
      compileUpToDate: '已是最新',
      batchLabel: '批次',
      secSchedule: '调度与排除',
      autoUpdateLabel: '自动更新',
      autoUpdateHint: '定时扫描已编译过的仓库，检测到变更自动增量编译。',
      autoUpdateMinLabel: '扫描间隔（分钟）',
      autoUpdateMinHint: '最小 5 分钟；只提交有变更的仓库。',
      excludePathsLabel: '排除清单',
      excludePathsHint: '不编译的目录（含子目录）；换行、分号或逗号分隔。',
      stepPrepare: '准备',
      stepArticles: '文章',
      stepReview: '校对',
      stepValidate: '校验',
      stepIndex: '索引',
      stepCommit: '提交',
      perMin: '篇/分',
      etaLabel: '剩余',
      batchRunLabel: '执行中',
      usageIn: '输入',
      usageOut: '输出',
      reqLabel: '请求',
      batchChannel: '批量',
      realtimeChannel: '实时',
      overTierLabel: '个超单请求预算（按大档装填）',
      activityLabel: '活动流',
      taskListLabel: '逐篇',
      legendHint: '每段一个颜色代表一个阶段，段宽是这一步在总进度里占多少；当前阶段加粗，失败段标红。',
      legendHintDone: '每段一个颜色代表一个阶段，段宽是该阶段真实耗时——一眼看出时间花在哪一步。',
      emptyReposTitle: '还没有可编译的仓库',
      emptyTasksTitle: '还没有编译记录',
      emptySessionsTitle: '还没有模型请求',
      loadingTitle: '正在读取',
      activityHint: '最新一条已在上方常显，这里展开的是更早的条目。',
      legendState_done: '已完成',
      legendState_running: '进行中',
      legendState_failed: '失败',
      legendState_todo: '未开始',
      engineLogLabel: '引擎日志',
      engineLogFileLabel: '完整日志',
      lastCompile: '上次编译',
      nextScan: '下次扫描',
      scannedLabel: '扫描',
      submittedLabel: '提交',
      skippedLabel: '工作区外跳过',
      pendingLabel: '待确认',
      busyScanLabel: '已有任务',
      noopScanLabel: '无变化跳过',
      cleanQueuedHint: '源码无新变化 · 排队任务放行时将自动核对跳过',
      needConfirmTag: '待确认',
      confirmCompile: '确认编译',
      confirmHint: '这个仓库还没有 wiki。自动调度不会替你做这个决定——确认后才会开始首次编译；不想要就点排除，之后不再扫到它。',
      totalTimeLabel: '总耗时',
      copyPath: '复制路径',
      copiedLabel: '已复制',
      runningCount: '个进行中',
      runningLabel: '进行中',
      poolHint: '进行中任务的聚合进度',
      poolSlowest: '最慢',
      poolQueued: '排队',
      poolAllQueued: '{n} 个排队中',
      agoSuffix: '前',
    })
    const en = () => ({
      title: 'CodeWiki',
      summary: 'Repo-local code wiki (<repo>/.codewiki/): all-batch pipeline (zero subagents); track progress in the sidebar panel.',
      intro: 'Maintains a living wiki inside each repository at .codewiki/ (committed and shared with the repo). Settings here apply hot via configForms — no restart needed.',
      secRun: 'Runtime',
      enabled: 'Enable plugin',
      enabledHint: 'When off, cw and codewiki_generate error immediately.',
      updateReminder: 'Wiki update reminder',
      updateReminderHint: 'Reminds the session to update the wiki after code changes (only when the repo root has CodeWiki.md).',
      searchEnabled: 'Local index search',
      searchEnabledHint: 'Enables codewiki_search / codewiki_read. Disabling rejects new calls and pauses watcher rebuilds.',
      searchIndexWaitMs: 'Structural index wait (ms)',
      searchIndexWaitMsHint: 'Defaults to 5000. Exact search falls back to native grep on timeout; structural modes report not ready.',
      autoCommit: 'Auto-commit compiled wiki',
      autoCommitHint: 'The plugin commits the artifacts on a topic branch and merges them back, touching only .codewiki/ and CodeWiki.md. Falls back to an "artifacts pending" reminder when a branch workflow or the commit is impossible.',
      workspaceOnly: 'Workspace tasks only',
      workspaceOnlyHint: 'The jobs tab shows only tasks belonging to added dsh workspaces.',
      techdocs: 'Export TechDocs site',
      techdocsHint: 'Also exports a Backstage TechDocs site to .codewiki/_techdocs/ every run (about 37 files, kept out of the cw index).',
      mainBranchOnly: 'Main branch only',
      mainBranchOnlyHint: 'Only compile on the main branch (from origin/HEAD or local main/master). Other branches show a message on manual runs and are skipped by auto-update and relay.',
      dirtyWorkspaceTask: 'Dirty workspace cleanup',
      dirtyWorkspaceTaskHint: 'Pauses auto-compile on uncommitted source changes and runs a scheduled task in a new session per dirty repo (default workbuddy/hy4.1-flash) to commit finished changes. Disabling immediately pauses existing tasks.',
      serialProjects: 'One project at a time',
      serialProjectsHint: 'Only one repository compiles at a time; later submissions queue. Turn off to compile several repos in parallel.',
      parallelProjects: 'Parallel repo limit',
      parallelProjectsHint: 'How many repos compile simultaneously; effective when "One project at a time" is off.',
      queueWaitLabel: 'queued',
      runTimeLabel: 'running',
      queueAheadLabel: 'waiting for',
      secCompile: 'Compile model',
      fallbackModelPick: 'Select a model',
      tauGroupTitle: 'Tau thresholds',
      tauGroupHint: 'Leave blank for upstream defaults (shown as the badge). Directions differ per threshold — hover for details.',
      secRunHint: 'Plugin switches, search index and article language.',
      secScheduleHint: 'Scheduled incremental compilation and excluded directories.',
      secCompileHint: 'Primary compile model; per-stage models are chosen under "Stage models & effort" and follow this one when blank.',
      requestLimit: 'Per-module request cap',
      requestLimitHint: 'LLM request budget for one module (1–1000). Unfinished modules get continuation reminders, each with its own budget; hitting the cap turns a whole run from complete into partial.',
      emptyStreakLimit: 'Empty-output breaker',
      emptyStreakLimitHint: 'Stop sending once the upstream returns 200 with no text and no tool call this many times in a row, so budget is not burned on calls that cannot succeed; articles already written still land. 0 = off.',
      leafNoProgressLimit: 'No-progress breaker',
      leafNoProgressLimitHint: 'Abort a leaf and mark it partially done once this many write operations in a row leave the files in an already-seen state (edit/undo oscillation), instead of burning up to the request cap. 0 = off.',
      staleFixConcurrency: 'Stale-reference fix concurrency',
      staleFixConcurrencyHint: 'How many pages the post-write stale-reference fix (Step 6.2) may repair at once (1–8). Default 2; higher is faster but sends denser requests and hits rate limits sooner; 1 = serial.',
      overviewRefreshConcurrency: 'Parent-overview refresh concurrency',
      overviewRefreshConcurrencyHint: 'How many affected parent overviews the incremental wrap-up (Step 6.2b) may regenerate at once within a tree level (1–8). Default 2; same-level overviews are independent, higher is faster but sends denser requests and hits rate limits sooner; 1 = serial.',
      proofreadConcurrency: 'Semantic proofread concurrency',
      proofreadConcurrencyHint: 'How many pages the dead-link proofread may fix at once after the quality gate reports them (one model request per page, 1–8). Default 2; higher is faster but sends denser requests and hits rate limits sooner; 1 = serial.',
      batchProvider: 'Model provider',
      batchProviderHint: 'A provider from model settings; the host resolves credentials.',
      batchProviderMissing: 'Catalog unavailable — type the provider id',
      batchModel: 'Compile model',
      batchModelHint: 'Model id under it; catalog misses can be typed in.',
      batchModelManual: 'Type a model id…',
      fallbackProvider: 'Alternate provider (optional)',
      fallbackProviderOff: 'Off (no alternate model)',
      fallbackProviderHint: 'Optional: switch to a model from this provider when the primary is unavailable. Choose "Off" to disable.',
      fallbackModel: 'Alternate model',
      fallbackModelHint: 'Optional. Used on rate limits, channel rejections, auth failures, repeated timeouts/5xx, or repeated empty responses for the rest of this run. Choose "Off" to disable.',
      fallbackReasoningEffort: 'Alternate reasoning effort',
      fallbackReasoningEffortHint: 'Blank uses the alternate model default effort; per-stage efforts apply to the primary model only.',
      catalogLoading: 'Reading the model catalog…',
      catalogUnavailable: 'Model catalog unavailable ({error}) — type the provider and model id instead.',
      catalogEmptyModels: 'This provider exposes no enumerable models; type the model id.',
      batchReasoningEffort: 'Reasoning effort',
      batchReasoningEffortHint: 'Declared in the model catalog. Empty = model default.',
      batchReasoningEffortModel: 'Model default',
      batchReasoningEffortLoading: 'Reading this model\'s reasoning efforts…',
      batchReasoningEffortNone: 'This model declares no selectable efforts; only the default applies.',
      batchReasoningEffortGeneric: 'The model catalog declares no efforts for this model; the generic levels below can be set manually. If the model rejects the chosen level, the request automatically falls back to the model default (it will not fail).',
      batchReasoningEffortError: 'Could not read reasoning efforts ({error}) — keeping the model default.',
      effortByStageFallback: '(use fallback)',
      secStages: 'Stage models & effort',
      secStagesHint: 'Pick a separate model and reasoning effort for stages that call the model; blank follows the primary model and fallback effort.',
      secLimits: 'Limits & concurrency',
      secLimitsHint: 'Per-run request cap, breaker thresholds and per-stage concurrency.',
      stageModelCluster: 'Module clustering',
      stageModelArticles: 'Article writing',
      stageModelProofread: 'Semantic proofread',
      stageModelFollow: 'Follow primary ({model})',
      stageModelFollowPlain: 'Follow primary model',
      stageEffortLabel: 'Reasoning effort',
      stageEffortModelDefault: 'Model default',
      stageOnlyNote: 'Only stages that call the model are listed (clustering / article writing / semantic proofread); graph, quality gate, index and commit do not call it.',
      stageModelsHint: 'With a stage model set, a blank effort uses that model default; the alternate model stays a channel-level fallback for the whole run.',
      fallbackSummaryOff: 'Off',
      fallbackSummaryOn: 'Enabled: {model}',
      articleLanguage: 'Article language',
      articleLanguageHint: 'Empty follows the current session language.',
      binaryPath: 'cw binary path',
      binaryPathHint: 'Empty = cw on PATH first, bundled bin/cw.exe as fallback.',
      secScale: 'Concurrency & language',
      secNative: 'Native engine',
      secNativeHint: 'Compilation is done by the upstream FSoft engine; off means no compilation.',
      nativeEngine: 'Use the native engine',
      nativeEngineHint: 'Needs local Python 3.10+ with a closed dependency environment; an unclosed environment fails as engine-deps instead of silently switching channels.',
      nativeEnginePython: 'Python interpreter',
      nativeEnginePythonHint: 'Empty tries DSH_CODEWIKI_PYTHON, then python on PATH.',
      nativeEngineEntry: 'Engine entry script',
      nativeEngineEntryHint: 'Empty uses the bundled lib/engine/python/entry.py.',
      nativeEngineTimeoutMs: 'Per-run timeout (ms)',
      nativeEngineTimeoutMsHint: '0 = the default 180 minutes; a timeout salvages written articles as partial.',
      secIncremental: 'Incremental strategy (native channel)',
      secIncrementalHint: 'Applies to incremental rounds only (scope=auto/stale with an existing baseline). Empty values use upstream defaults; getting them wrong only makes updates more conservative or more aggressive, it never corrupts articles.',
      updateRung: 'Incremental rung',
      updateRungDefault: 'Upstream default (3)',
      updateRungHint: 'Empty = 3 (component-level update, all capabilities). 3b = rung 3 with 2 dependency hops; 2 = rewrite affected leaf pages only, no in-place patching; 1 = rule-based invalidation only, no routing/re-clustering/dependents/stale scan (most conservative, slowest); 0 = drop component-level update, rewrite every page by file invalidation each round.',
      updateTauNb: 'tau_nb',
      updateTauNbHint: '0-1, routing threshold: the share of new-component neighbours clustered in one leaf that routes the diff there. Empty = 0.5.',
      updateTauGrow: 'tau_grow',
      updateTauGrowHint: '0-1: share of new components that triggers re-clustering. Empty = 0.33.',
      updateTauFull: 'tau_full',
      updateTauFullHint: '0-1: rewrite the whole repo once active leaves exceed this share of all leaves. Empty = 0.5; higher favours incremental (faster, may miss edits), lower favours rewrite (accurate, slower).',
      updateTauTree: 'tau_tree',
      updateTauTreeHint: '0-1: rewrite the whole repo once created+deleted+re-clustered leaves exceed this share. Empty = 0.3.',
      updateTauDefault: 'default',
      autoSaveIdle: 'Changes save automatically',
      autoSaving: 'Saving…',
      autoSaved: 'Saved',
      autoSaveFailed: 'Save failed, will retry',
      autoSaveRetry: 'Retry now',
      autoSaveHint: 'Changes save automatically 0.5s after you stop editing.',
      readonlyHint: 'Configuration is read-only; changes will not be saved.',
      overviewClean: 'Clean',
      overviewStale: 'Changed',
      overviewPending: 'Needs confirm',
      overviewBusy: 'Compiling',
      overviewTotal: 'Repos',
      loadingLabel: 'Loading…',
      conflict: 'Save conflict: settings changed elsewhere, please retry.',
      invalidRequestLimit: 'Per-module request cap must be an integer between 1 and 1000.',
      invalidEmptyStreakLimit: 'Empty-output breaker must be an integer between 0 and 20 (0 = off).',
      invalidLeafNoProgressLimit: 'No-progress breaker must be an integer between 0 and 30 (0 = off).',
      invalidStaleFixConcurrency: 'Stale-reference fix concurrency must be an integer between 1 and 8.',
      invalidOverviewRefreshConcurrency: 'Parent-overview refresh concurrency must be an integer between 1 and 8.',
      invalidProofreadConcurrency: 'Semantic proofread concurrency must be an integer between 1 and 8.',
      invalidStageModel: 'Stage model must be "provider/model": {value}',
      panelTitle: 'Compilation jobs',
      panelEmpty: 'No compilation jobs yet — run codewiki_generate in a session to start one.',
      stageQueued: 'Queued',
      stagePrepare: 'Preparing',
      stageArticles: 'Writing articles',
      stageReview: 'Proofreading',
      stageValidate: 'Validating',
      stageIndex: 'Indexing',
      stageCommit: 'Committing',
      stepQueued: 'Queue',
      stageDone: 'Done',
      stagePartial: 'Partial',
      stageFailed: 'Failed',
      stageCancelled: 'Cancelled',
      nativeStageLabel: 'Engine stage',
      channelNative: 'Native engine',
      nativeEnv: 'Probing environment',
      nativeGraph: 'Parsing code graph',
      nativeCluster: 'Clustering modules',
      nativeValidate: 'Validating output',
      nativeProofread: 'Proofreading content',
      nativeBaseline: 'Advancing baseline',
      gateLabel: 'Quality gate',
      applyLabel: 'Apply',
      kindFull: 'Full',
      kindStale: 'Stale',
      kindResume: 'Resume',
      writtenLabel: 'written',
      failedLabel: 'failed',
      unitArticle: 'articles',
      cancelJob: 'Cancel',
      cancelRequestedLabel: 'Cancelling…',
      settings: 'Settings',
      elapsedLabel: 'elapsed',
      historyLabel: 'History',
      changedLabel: 'changed files',
      autoCommitOk: 'artifacts auto-committed',
      autoCommitNone: 'no artifact changes, nothing committed',
      autoCommitPending: 'artifacts not committed',
      wikiAt: 'wiki: ',
      tabOverview: 'Overview',
      tabTasks: 'Jobs',
      tabSettings: 'Settings',
      reposEmpty: 'No compilable repos in current workspaces or history yet — open a repo in a session and run codewiki_generate.',
      overviewLoadError: 'Failed to load repository overview',
      overviewRefreshError: 'Could not refresh latest repository status; showing last known data',
      retryLabel: 'Retry',
      stateMissing: 'No wiki',
      stateUncompiled: 'Uncompiled',
      stateClean: 'Up to date',
      stateStale: 'Changed',
      stateError: 'Error',
      excludedTag: 'Excluded',
      excludeRepo: 'Exclude',
      unexcludeRepo: 'Un-exclude',
      autoTag: 'Auto',
      schedTitle: 'Auto-update scheduler',
      schedOn: 'On',
      schedOff: 'Off',
      schedEvery: 'Interval',
      schedLast: 'Last scan',
      schedScanning: 'Scanning…',
      schedNever: 'never',
      schedMinutes: 'min',
      compileNow: 'Update',
      compileUpToDate: 'Up to date',
      batchLabel: 'Batch',
      secSchedule: 'Scheduler & exclusions',
      autoUpdateLabel: 'Auto update',
      autoUpdateHint: 'Periodically scans compiled workspaces and submits incremental recompiles when changes are detected (scope=auto).',
      autoUpdateMinLabel: 'Scan interval (minutes)',
      autoUpdateMinHint: 'Minimum 5. Each scan runs cw status per historical workspace and submits only changed ones.',
      excludePathsLabel: 'Excluded paths',
      excludePathsHint: 'Directories (subtree included) never compiled; newline / semicolon / comma separated absolute paths.',
      stepPrepare: 'Prep',
      stepArticles: 'Write',
      stepReview: 'Proof',
      stepValidate: 'Check',
      stepIndex: 'Index',
      stepCommit: 'Commit',
      perMin: 'articles/min',
      etaLabel: 'remaining',
      batchRunLabel: 'Running',
      usageIn: 'in',
      usageOut: 'out',
      reqLabel: 'requests',
      batchChannel: 'batch',
      realtimeChannel: 'realtime',
      overTierLabel: 'over the single-request budget (large tier)',
      activityLabel: 'Activity',
      taskListLabel: 'Per page',
      legendHint: 'Each colour is one stage; segment width is how much of the total progress it accounts for.',
      legendHintDone: 'Each colour is one stage; segment width is that stage real wall time — see at a glance where the time went.',
      emptyReposTitle: 'No repos to compile yet',
      emptyTasksTitle: 'Nothing compiled yet',
      emptySessionsTitle: 'No model requests yet',
      loadingTitle: 'Loading',
      activityHint: 'The latest entry is already shown above; this expands the earlier ones.',
      legendState_done: 'done',
      legendState_running: 'running',
      legendState_failed: 'failed',
      legendState_todo: 'pending',
      engineLogLabel: 'Engine log',
      engineLogFileLabel: 'Full log',
      lastCompile: 'last compile',
      nextScan: 'Next scan',
      scannedLabel: 'scanned',
      submittedLabel: 'submitted',
      skippedLabel: 'skipped (outside workspace)',
      pendingLabel: 'awaiting confirmation',
      busyScanLabel: 'already active',
      noopScanLabel: 'skipped (no changes)',
      cleanQueuedHint: 'No source changes · queued task re-checks and skips on start',
      needConfirmTag: 'needs OK',
      confirmCompile: 'Compile',
      confirmHint: 'This repo has no wiki yet. The scheduler will not decide that for you — the first compile starts only after you confirm. Not interested? Exclude it and it will no longer be scanned.',
      totalTimeLabel: 'total',
      copyPath: 'Copy path',
      copiedLabel: 'Copied',
      runningCount: 'running',
      runningLabel: 'Running',
      poolHint: 'Aggregate progress across running jobs',
      poolSlowest: 'slowest',
      poolQueued: 'queued',
      poolAllQueued: '{n} queued',
      agoSuffix: 'ago',
    })

    const style = document.createElement('style')
    style.dataset.plugin = '@ikliml666/dsh-codewiki'
    style.textContent = [
      '[data-dscw-page] { --cw-accent: var(--dsw-alias-brand-primary); --cw-line: var(--dsw-alias-border-l3); --cw-line-strong: var(--dsw-alias-border-l2); display: flex; flex-direction: column; gap: 16px; max-width: 980px; padding-bottom: 36px; color: var(--dsw-alias-label-primary); font-variant-numeric: tabular-nums; }',
      '[data-dscw-page] * { box-sizing: border-box; }',
      // 顶部分类导航：吸顶 + 毛玻璃，切换分区不丢滚动上下文
      '[data-dscw-nav] { position: sticky; top: 0; z-index: 6; display: flex; align-items: center; gap: 4px; flex-wrap: wrap; padding: 10px 4px; background: color-mix(in srgb, var(--dsw-alias-bg-layer-1, #fff) 86%, transparent); backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px); border-bottom: 0.5px solid var(--cw-line); }',
      '[data-dscw-navitem] { appearance: none; border: 0.5px solid transparent; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12.5px; font-weight: 500; line-height: 18px; padding: 6px 13px; border-radius: 999px; cursor: pointer; display: inline-flex; align-items: center; gap: 7px; transition: background-color .18s ease, color .18s ease, border-color .18s ease; }',
      '[data-dscw-navitem]:hover { background: color-mix(in srgb, var(--cw-accent) 7%, transparent); color: var(--dsw-alias-label-primary); }',
      '[data-dscw-navitem][data-active="true"] { background: color-mix(in srgb, var(--cw-accent) 11%, transparent); color: var(--cw-accent); border-color: color-mix(in srgb, var(--cw-accent) 22%, transparent); font-weight: 600; }',
      '[data-dscw-navitem]:focus-visible { outline: none; box-shadow: 0 0 0 2.5px color-mix(in srgb, var(--cw-accent) 24%, transparent); }',
      '[data-dscw-navitem] svg { width: 14px; height: 14px; flex: none; opacity: .85; }',
      '[data-dscw-intro] { font-size: 12px; line-height: 19px; color: var(--dsw-alias-label-tertiary); margin: -4px 0 0 2px; max-width: 72ch; text-wrap: pretty; }',
      // 分区面板：低饱和单层卡片，标题区与内容区用发丝线分层
      '[data-dscw-sec] { display: flex; flex-direction: column; scroll-margin-top: 68px; border: 0.5px solid var(--cw-line); border-radius: 14px; background: var(--dsw-alias-bg-layer-1, transparent); box-shadow: 0 1px 2px color-mix(in srgb, var(--dsw-alias-label-primary) 3%, transparent); overflow: hidden; animation: dscw-fadein .24s cubic-bezier(.22,.61,.36,1); }',
      '@keyframes dscw-fadein { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }',
      '@media (prefers-reduced-motion: reduce) { [data-dscw-sec] { animation: none; } }',
      '[data-dscw-head] { display: flex; flex-direction: column; gap: 5px; padding: 18px 22px 14px; border-bottom: 0.5px solid color-mix(in srgb, var(--cw-line) 75%, transparent); background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) 28%, transparent); }',
      '[data-dscw-head] h4 { margin: 0; font-size: 14px; font-weight: 600; line-height: 20px; letter-spacing: -0.01em; color: var(--dsw-alias-label-primary); }',
      '[data-dscw-headsub] { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); max-width: 76ch; text-wrap: pretty; }',
      '[data-dscw-secbody] { display: flex; flex-direction: column; padding: 4px 22px 10px; }',
      // 行式字段：左列标签+说明，右列控件，纵向节奏稳定
      '[data-dscw-row] { display: grid; grid-template-columns: minmax(170px, 240px) minmax(0, 1fr); gap: 28px; align-items: start; padding: 13px 0; }',
      '[data-dscw-row] + [data-dscw-row] { border-top: 0.5px solid color-mix(in srgb, var(--cw-line) 55%, transparent); }',
      '[data-dscw-row][data-wide] { grid-template-columns: minmax(0, 1fr); gap: 10px; }',
      '[data-dscw-row][data-switchrow] { display: flex; align-items: center; justify-content: space-between; gap: 24px; }',
      '[data-dscw-row][data-switchrow] [data-dscw-rl] { flex: 1 1 auto; min-width: 0; }',
      '[data-dscw-rt] { font-size: 12.5px; font-weight: 500; line-height: 18px; color: var(--dsw-alias-label-primary); text-wrap: pretty; }',
      '[data-dscw-rh] { font-size: 11.5px; line-height: 17px; color: var(--dsw-alias-label-tertiary); margin-top: 3px; max-width: 68ch; text-wrap: pretty; }',
      '[data-dscw-rl] { display: flex; flex-direction: column; gap: 0; padding-top: 1px; min-width: 0; }',
      '[data-dscw-ctl] { display: flex; flex-direction: column; gap: 5px; min-width: 0; width: 100%; }',
      '[data-dscw-sec] input[data-dscw-input], [data-dscw-sec] select[data-dscw-select], [data-dscw-sec] textarea[data-dscw-p-textarea] { appearance: auto; box-sizing: border-box; width: 100%; font-family: inherit; font-size: 12.5px; line-height: 20px; padding: 5px 10px; height: 34px; border: 1px solid var(--cw-line-strong); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); transition: border-color .15s ease, box-shadow .15s ease, background-color .15s ease; }',
      '[data-dscw-sec] input[data-dscw-input]:hover:not(:disabled), [data-dscw-sec] select[data-dscw-select]:hover:not(:disabled), [data-dscw-sec] textarea[data-dscw-p-textarea]:hover { border-color: color-mix(in srgb, var(--cw-accent) 38%, var(--cw-line-strong)); }',
      '[data-dscw-sec] input[data-dscw-input]:focus, [data-dscw-sec] select[data-dscw-select]:focus, [data-dscw-sec] textarea[data-dscw-p-textarea]:focus { outline: none; border-color: var(--cw-accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--cw-accent) 14%, transparent); }',
      '[data-dscw-sec] input[data-dscw-input]:disabled { opacity: .5; cursor: not-allowed; }',
      '[data-dscw-sec] textarea[data-dscw-p-textarea] { height: auto; min-height: 108px; resize: vertical; line-height: 1.65; font-family: var(--dsw-alias-font-mono, ui-monospace, monospace); font-size: 12px; }',
      '[data-dscw-select] { width: 100%; }',
      '[data-dscw-field] { display: flex; flex-direction: column; gap: 5px; min-width: 0; }',
      '[data-dscw-field] > label { font-size: 12px; font-weight: 500; line-height: 17px; color: var(--dsw-alias-label-secondary); display: flex; align-items: center; justify-content: space-between; gap: 6px; }',
      '[data-dscw-hint] { font-size: 11.5px; line-height: 17px; color: var(--dsw-alias-label-tertiary); text-wrap: pretty; }',
      // 子分组容器（备选模型、按环节设档位）
      '[data-dscw-subbox] { display: flex; flex-direction: column; gap: 12px; padding: 14px 16px 15px; border-radius: 10px; border: 0.5px solid color-mix(in srgb, var(--cw-line) 80%, transparent); background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) 52%, transparent); margin: 4px 0; }',
      '[data-dscw-subhead] { display: flex; flex-direction: column; gap: 3px; }',
      '[data-dscw-subtitle] { font-size: 12.5px; font-weight: 600; line-height: 18px; color: var(--dsw-alias-label-primary); }',
      '[data-dscw-2col] { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 14px; align-items: start; }',
      '[data-dscw-4col] { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; align-items: start; }',
      '[data-dscw-mono] { font-family: var(--dsw-alias-font-mono, ui-monospace, monospace); font-size: 11.5px; font-weight: 600; letter-spacing: .01em; }',
      '[data-dscw-defchip] { font-size: 10.5px; font-weight: 400; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-tertiary); background: color-mix(in srgb, var(--cw-line) 45%, transparent); padding: 0 5px; border-radius: 4px; line-height: 16px; }',
      '[data-dscw-stagelabel] { font-size: 11.5px; font-weight: 500; line-height: 16px; color: var(--dsw-alias-label-secondary); }',
      '[data-dscw-divider] { height: 0.5px; background: color-mix(in srgb, var(--cw-line) 75%, transparent); margin: 8px 0; }',
      // 阶段模型：一行一个阶段（标签 | 模型下拉 | 思考档位下拉），窄屏堆叠
      '[data-dscw-stages3] { display: flex; flex-direction: column; gap: 10px; }',
      '[data-dscw-stagerow] { display: grid; grid-template-columns: minmax(96px, 140px) minmax(0, 1.25fr) minmax(0, 1fr); gap: 10px 12px; align-items: center; }',
      '[data-dscw-stagerow] > [data-dscw-stagelabel] { font-size: 12.5px; font-weight: 500; line-height: 17px; color: var(--dsw-alias-label-primary); }',
      '@media (max-width: 640px) { [data-dscw-stagerow] { grid-template-columns: minmax(0, 1fr); gap: 6px; } }',
      // 折叠行（备选模型）：按钮头 + 摘要，展开后露出编辑区
      '[data-dscw-foldbtn] { appearance: none; display: flex; align-items: center; gap: 8px; width: 100%; padding: 4px 0; border: 0; background: transparent; color: inherit; font: inherit; cursor: pointer; text-align: left; }',
      '[data-dscw-foldbtn]:focus-visible { outline: none; box-shadow: 0 0 0 2.5px color-mix(in srgb, var(--cw-accent) 24%, transparent); border-radius: 6px; }',
      '[data-dscw-foldarrow] { font-size: 11px; color: var(--dsw-alias-label-tertiary); width: 12px; flex: none; }',
      '[data-dscw-foldtitle] { font-size: 12.5px; font-weight: 500; color: var(--dsw-alias-label-primary); }',
      '[data-dscw-foldsum] { font-size: 11.5px; color: var(--dsw-alias-label-tertiary); margin-left: auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      // 吸底自动保存状态条
      '[data-dscw-bar] { position: sticky; bottom: 10px; z-index: 5; align-self: flex-start; display: inline-flex; align-items: center; gap: 8px; max-width: 100%; padding: 7px 13px; border-radius: 999px; border: 0.5px solid var(--cw-line-strong); background: color-mix(in srgb, var(--dsw-alias-bg-layer-1, #fff) 92%, transparent); backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px); box-shadow: 0 4px 16px color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent); font-size: 11.5px; line-height: 16px; }',
      '[data-dscw-bar]::before { content: ""; flex: none; width: 6px; height: 6px; border-radius: 50%; background: var(--cw-line-strong); transition: background-color .2s ease; }',
      '[data-dscw-bar][data-state="saving"]::before { background: var(--cw-accent); animation: dscw-pulse 1.1s ease-in-out infinite; }',
      '[data-dscw-bar][data-state="saved"]::before { background: var(--dsw-alias-state-success-primary, #2e9e5b); box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-success-primary, #2e9e5b) 16%, transparent); }',
      '[data-dscw-bar][data-state="error"]::before { background: var(--dsw-alias-state-error-primary, var(--dsw-alias-warn, #c33)); }',
      '@media (prefers-reduced-motion: reduce) { [data-dscw-bar][data-state="saving"]::before { animation: none; } }',
      '[data-dscw-savestate] { color: var(--dsw-alias-label-secondary); overflow: hidden; text-overflow: ellipsis; }',
      '[data-dscw-bar][data-state="saving"] [data-dscw-savestate] { color: var(--cw-accent); }',
      '[data-dscw-bar][data-state="saved"] [data-dscw-savestate] { color: var(--dsw-alias-state-success-primary, var(--dsw-alias-label-secondary)); }',
      '[data-dscw-bar][data-state="error"] { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #c33) 45%, var(--cw-line)); }',
      '[data-dscw-bar][data-state="error"] [data-dscw-savestate] { color: var(--dsw-alias-state-error-primary, var(--dsw-alias-label-primary)); }',
      '[data-dscw-notice] { font-size: 11.5px; line-height: 17px; color: var(--dsw-alias-label-secondary); }',
      '[data-dscw-warn] { color: var(--dsw-alias-state-warning-primary, var(--dsw-alias-state-business-primary)); font-size: 11.5px; line-height: 17px; }',
      '@media (max-width: 760px) { [data-dscw-row] { grid-template-columns: minmax(0, 1fr); gap: 7px; } [data-dscw-4col], [data-dscw-2col] { grid-template-columns: repeat(2, minmax(0, 1fr)); } [data-dscw-head], [data-dscw-secbody] { padding-left: 15px; padding-right: 15px; } }',
      '@media (max-width: 480px) { [data-dscw-4col], [data-dscw-2col] { grid-template-columns: minmax(0, 1fr); } }',
      '[data-dscw-warn] { color: var(--dsw-alias-state-warning-primary, var(--dsw-alias-state-business-primary)); font-size: 11.5px; line-height: 17px; }',
      // 侧边栏面板
      // 侧边栏面板：一层是「进行中」的活卡（总百分比 + 分阶段百分比），一层是历史。
      '[data-dscw-p-page] { display: flex; flex-direction: column; gap: 12px; padding: 14px 16px 20px; font-size: 13px; color: var(--dsw-alias-label-primary); box-sizing: border-box; height: 100%; overflow-y: auto; }',
      '[data-dscw-p-page] * { box-sizing: border-box; }',
      '[data-dscw-p-head] { display: flex; align-items: center; justify-content: space-between; gap: 8px; }',
      '[data-dscw-p-head] h3 { margin: 0; font-size: 14px; font-weight: 500; line-height: 22px; letter-spacing: -0.01em; }',
      '[data-dscw-p-row] { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }',
      '[data-dscw-p-actions] { display: flex; align-items: center; gap: 6px; margin-left: auto; flex-wrap: wrap; justify-content: flex-end; }',
      '[data-dscw-p-stage] { font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-business-primary, var(--dsw-alias-label-secondary)); }',
      '[data-dscw-p-stage][data-state="done"] { color: var(--dsw-alias-state-success-primary, var(--dsw-alias-label-secondary)); }',
      '[data-dscw-p-stage][data-state="failed"] { color: var(--dsw-alias-state-error-primary, var(--dsw-alias-label-secondary)); }',
      '[data-dscw-p-stage][data-state="cancelled"] { color: var(--dsw-alias-state-warning-primary, var(--dsw-alias-label-secondary)); }',
      '[data-dscw-p-stage][data-state="clean"] { color: var(--dsw-alias-state-success-primary, var(--dsw-alias-label-secondary)); }',
      '[data-dscw-p-stage][data-state="stale"] { color: var(--dsw-alias-state-warning-primary, var(--dsw-alias-state-business-primary)); }',
      '[data-dscw-p-stage][data-state="missing"], [data-dscw-p-stage][data-state="uncompiled"] { color: var(--dsw-alias-label-tertiary); }',
      '[data-dscw-p-stage][data-running="true"] { animation: dscw-pulse 1.6s ease-in-out infinite; }',
      '[data-dscw-p-meta] { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); word-break: break-all; }',
      '[data-dscw-p-subline] { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 10px; font-size: 11.5px; line-height: 17px; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }',
      '[data-dscw-p-subline] > [data-dscw-p-note] { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; color: var(--dsw-alias-label-tertiary); }',
      '[data-dscw-p-cwd] { min-width: 0; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }',
      // 空状态：一句灰字看起来像「没加载出来」。给一个标题 + 一句为什么是空的，
      // 读者才知道这是正常状态、不是坏了。
      '[data-dscw-p-empty] { display: flex; flex-direction: column; gap: 3px; padding: 18px 4px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }',
      '[data-dscw-p-empty] > strong { font-weight: 500; color: var(--dsw-alias-label-secondary); }',
      // 加载态画骨架而不是一个「…」：读者能据此判断「马上会有什么」和「大概占多高」，
      // 也不会在数据到达时整块跳一下。
      '[data-dscw-p-skel] { display: flex; flex-direction: column; gap: 8px; padding: 6px 0; }',
      '[data-dscw-p-skel] > i { display: block; height: 10px; border-radius: 4px; background: linear-gradient(90deg, color-mix(in srgb, var(--dsw-alias-border-l3) 70%, transparent) 0%, color-mix(in srgb, var(--dsw-alias-border-l3) 30%, transparent) 50%, color-mix(in srgb, var(--dsw-alias-border-l3) 70%, transparent) 100%); background-size: 200% 100%; animation: dscw-shimmer 1.4s linear infinite; }',
      '[data-dscw-p-skel] > i[data-w="100"] { width: 100%; }',
      '[data-dscw-p-skel] > i[data-w="72"] { width: 72%; }',
      '[data-dscw-p-skel] > i[data-w="46"] { width: 46%; }',
      '@keyframes dscw-shimmer { from { background-position: 200% 0; } to { background-position: -200% 0; } }',
      '@media (prefers-reduced-motion: reduce) { [data-dscw-p-skel] > i { animation: none; } }',
      '[data-dscw-p-history] { margin-top: 4px; }',
      // 可折叠行统一一个 ▸ 指示器。原生 marker 在不同字号下行高对不齐；而且
      // tasklist / repofold 设了 list-style: none 之后连三角都没了——读者无从判断
      // 「这行能点开」。用 ::before 画一个尺寸一致的三角，展开时旋转 90 度。
      '[data-dscw-p-history] > summary, [data-dscw-p-tasklist] > summary, [data-dscw-p-engine-log] > summary, [data-dscw-p-repofold] > summary { list-style: none; }',
      '[data-dscw-p-history] > summary::-webkit-details-marker, [data-dscw-p-tasklist] > summary::-webkit-details-marker, [data-dscw-p-engine-log] > summary::-webkit-details-marker, [data-dscw-p-repofold] > summary::-webkit-details-marker { display: none; }',
      '[data-dscw-p-history] > summary::before, [data-dscw-p-tasklist] > summary::before, [data-dscw-p-engine-log] > summary::before, [data-dscw-p-repofold] > summary::before { content: "\u25b8"; display: inline-block; margin-right: 6px; font-size: 8px; line-height: 1; color: var(--dsw-alias-label-tertiary); transition: transform .16s ease; }',
      '[data-dscw-p-history][open] > summary::before, [data-dscw-p-tasklist][open] > summary::before, [data-dscw-p-engine-log][open] > summary::before, [data-dscw-p-repofold][open] > summary::before { transform: rotate(90deg); }',
      '[data-dscw-p-history] > summary { cursor: pointer; user-select: none; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); margin-bottom: 8px; }',
      '[data-dscw-p-history] > summary:hover { color: var(--dsw-alias-label-primary); }',
      // 任务卡：左侧一条状态色轨代替整圈描边，进行中只加一层极淡的品牌色底。
      '[data-dscw-p-job] { position: relative; display: flex; flex-direction: column; gap: 7px; padding: 10px 12px 10px 16px; border-radius: 12px; border: 0.5px solid var(--dsw-alias-border-l3); background: var(--dsw-alias-bg-layer-1, transparent); transition: border-color .18s ease, background-color .18s ease; }',
      '[data-dscw-p-job]::before { content: ""; position: absolute; left: 6px; top: 11px; bottom: 11px; width: 2px; border-radius: 2px; background: var(--dsw-alias-border-l2); }',
      '[data-dscw-p-job][data-active="true"] { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 36%, transparent); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 5%, var(--dsw-alias-bg-layer-1, transparent)); }',
      '[data-dscw-p-job][data-active="true"]::before { background: var(--dsw-alias-brand-primary); }',
      '[data-dscw-p-job][data-tone="done"]::before { background: var(--dsw-alias-state-success-primary, var(--dsw-alias-border-l2)); }',
      '[data-dscw-p-job][data-tone="partial"]::before, [data-dscw-p-job][data-tone="cancelled"]::before { background: var(--dsw-alias-state-warning-primary, var(--dsw-alias-border-l2)); }',
      '[data-dscw-p-job][data-tone="failed"]::before { background: var(--dsw-alias-state-error-primary, var(--dsw-alias-border-l2)); }',
      // 进度一行放完：大数字 · 主进度条 · 趋势 · 当前阶段说明。分三行会白吃 60px 高度。
      '[data-dscw-p-progress] { display: flex; align-items: center; gap: 10px; }',
      '[data-dscw-p-pct] { display: flex; align-items: baseline; flex: none; font-size: 22px; line-height: 1; font-weight: 600; letter-spacing: -0.03em; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-primary); }',
      '[data-dscw-p-pct] [data-unit] { font-size: 12px; font-weight: 500; letter-spacing: 0; color: var(--dsw-alias-label-tertiary); margin-left: 2px; }',
      '[data-dscw-p-pctmeta] { display: flex; flex: none; align-items: baseline; gap: 6px; margin-left: auto; font-size: 11px; line-height: 15px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }',
      '[data-dscw-p-pctmeta] > span[data-faint] { color: var(--dsw-alias-label-tertiary); }',
      '[data-dscw-p-bar] { position: relative; flex: 1 1 auto; min-width: 40px; height: 5px; border-radius: 3px; overflow: hidden; background: color-mix(in srgb, var(--dsw-alias-border-l3) 60%, transparent); }',
      '[data-dscw-p-barfill] { height: 100%; border-radius: 999px; background: var(--dsw-alias-brand-primary); transition: width .45s cubic-bezier(.22, .61, .36, 1); }',
      '[data-dscw-p-bar][data-tone="done"] [data-dscw-p-barfill] { background: var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary)); }',
      '[data-dscw-p-bar][data-tone="failed"] [data-dscw-p-barfill] { background: var(--dsw-alias-state-error-primary, var(--dsw-alias-brand-primary)); }',
      '[data-dscw-p-bar][data-tone="partial"] [data-dscw-p-barfill], [data-dscw-p-bar][data-tone="cancelled"] [data-dscw-p-barfill] { background: var(--dsw-alias-state-warning-primary, var(--dsw-alias-brand-primary)); }',
      // 历史区按仓库折叠：同一仓库几十轮平铺会把别的仓库挤出视野。
      '[data-dscw-p-groups] { display: flex; flex-direction: column; gap: 8px; margin-top: 6px; }',
      '[data-dscw-p-repofold] { border: 0.5px solid var(--dsw-alias-border-l3); border-radius: 10px; overflow: hidden; }',
      '[data-dscw-p-repofold] > summary { display: flex; align-items: center; gap: 8px; padding: 7px 10px; cursor: pointer; font-size: 11.5px; color: var(--dsw-alias-label-secondary); list-style: none; }',
      '[data-dscw-p-repofold] > summary::-webkit-details-marker { display: none; }',
      '[data-dscw-p-repofold] > summary:hover { background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) 70%, transparent); }',
      '[data-dscw-p-repofold] > summary > [data-count] { margin-left: auto; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }',
      '[data-dscw-p-repofold] > [data-body] { display: flex; flex-direction: column; gap: 6px; padding: 6px 8px 8px; }',
      '[data-dscw-p-pool] { margin-left: auto; font-size: 10.5px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }',
      '[data-dscw-p-seclabel] { display: flex; align-items: center; gap: 6px; font-size: 11px; line-height: 16px; letter-spacing: 0.05em; color: var(--dsw-alias-label-tertiary); }',
      '[data-dscw-p-seclabel]::after { content: ""; flex: 1; height: 0.5px; background: var(--dsw-alias-border-l3); }',
      '[data-dscw-p-jobs] { display: flex; flex-direction: column; gap: 10px; }',
      // 设置区不再套一层描边盒子：每个分组已有自己的标签与细线，盒中盒会给同一页画出两级
      // 同等重量的边界，读起来像两个嵌套的表单。
      '[data-dscw-p-settings] { padding: 2px 0 0; }',
      // 标签条：四个等宽等分的格子，当前项用一条 2px 品牌色下划线标出来。
      // 药丸式的实心块会把「当前页」画成一个按钮，和旁边的操作按钮抢注意力；
      // 下划线是导航的惯用语法，读者不用想就知道自己在哪一格。
      '[data-dscw-p-tabs] { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); gap: 0; border-bottom: 0.5px solid var(--dsw-alias-border-l3); }',
      '[data-dscw-p-tab] { position: relative; border: 0; background: transparent; color: var(--dsw-alias-label-tertiary); font: inherit; font-size: 12px; line-height: 18px; padding: 7px 4px 9px; cursor: pointer; transition: color .16s ease; }',
      '[data-dscw-p-tab]:hover { color: var(--dsw-alias-label-primary); }',
      '[data-dscw-p-tab]:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px; border-radius: 4px; }',
      '[data-dscw-p-tab]::after { content: ""; position: absolute; left: 12%; right: 12%; bottom: -0.5px; height: 2px; border-radius: 1px 1px 0 0; background: var(--dsw-alias-brand-primary); transform: scaleX(0); transform-origin: center; transition: transform .22s cubic-bezier(.22,.61,.36,1); }',
      '[data-dscw-p-tab][data-on="true"] { color: var(--dsw-alias-label-primary); font-weight: 500; }',
      '[data-dscw-p-tab][data-on="true"]::after { transform: scaleX(1); }',
      // 总览：调度信息是一块浅底摘要（它不算「对象」，不需要边框把它框成一个卡），
      // 仓库是一个列表——行之间用 0.5px 分隔线，而不是每个仓库各套一个圆角框。
      // 十几个仓库各带一个框时，视觉上得到十几个同等重量的盒子，反而看不出主次。
      // 总览统计条：五个数字格。这里刻意不画进度条或图表——仓库总数是个位数到十几，
      // 条形图会给出「量级」的错觉；数字 + 标签在等宽数字下逐列对齐，扫一眼就能比。
      '[data-dscw-p-stats] { display: grid; grid-template-columns: repeat(auto-fit, minmax(78px, 1fr)); gap: 6px; }',
      '[data-dscw-p-stat] { display: flex; flex-direction: column; gap: 1px; padding: 7px 9px; border-radius: 8px; background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) 70%, transparent); }',
      '[data-dscw-p-stat] b { font-size: 17px; line-height: 20px; font-weight: 600; letter-spacing: -.02em; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-primary); }',
      '[data-dscw-p-stat] span { font-size: 10.5px; line-height: 14px; color: var(--dsw-alias-label-tertiary); }',
      '[data-dscw-p-stat][data-tone="warn"] { background: color-mix(in srgb, var(--dsw-alias-state-warning-primary, var(--dsw-alias-state-business-primary)) 12%, transparent); }',
      '[data-dscw-p-stat][data-tone="warn"] b { color: var(--dsw-alias-state-warning-primary, var(--dsw-alias-state-business-primary)); }',
      '[data-dscw-p-stat][data-tone="ok"] { background: color-mix(in srgb, var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary)) 12%, transparent); }',
      '[data-dscw-p-stat][data-tone="ok"] b { color: var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary)); }',
      // 待办优先的清单：需要动手的两档（待确认 / 有变更）给一点左侧强调，
      // 免得排在列表顶部但和「干净」长得一样，读者还是要逐个读状态词。
      '[data-dscw-p-repo][data-rank="0"] { box-shadow: inset 2px 0 0 var(--dsw-alias-state-warning-primary, var(--dsw-alias-state-business-primary)); }',
      '[data-dscw-p-repo][data-rank="1"] { box-shadow: inset 2px 0 0 color-mix(in srgb, var(--dsw-alias-brand-primary) 55%, transparent); }',
      '[data-dscw-p-repo][data-rank="4"] { box-shadow: inset 2px 0 0 var(--dsw-alias-state-error-primary, var(--dsw-alias-border-l3)); }',
      '[data-dscw-p-sched] { display: flex; flex-direction: column; gap: 3px; padding: 9px 11px; border-radius: 10px; background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) 80%, transparent); font-size: 11.5px; line-height: 17px; color: var(--dsw-alias-label-secondary); }',
      '[data-dscw-p-sched] [data-dscw-p-row] { font-size: 12px; color: var(--dsw-alias-label-primary); }',
      '[data-dscw-p-repolist] { display: flex; flex-direction: column; }',
      '[data-dscw-p-repo] { display: flex; flex-direction: column; gap: 3px; padding: 9px 2px; border-bottom: 0.5px solid var(--dsw-alias-border-l3); }',
      '[data-dscw-p-repo]:last-child { border-bottom: 0; }',
      '[data-dscw-p-repo]:hover { background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) 55%, transparent); }',
      '[data-dscw-p-repo] [data-dscw-p-row] { gap: 6px; }',
      '[data-dscw-p-tasklist] > summary { cursor: pointer; user-select: none; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary); list-style: none; }',
      '[data-dscw-p-tasklist] > summary::-webkit-details-marker { display: none; }',
      '[data-dscw-p-tasklist] > summary:hover { color: var(--dsw-alias-label-secondary); }',
      '[data-dscw-p-tasklist] > [data-body] { display: flex; flex-direction: column; gap: 1px; max-height: 180px; overflow-y: auto; margin-top: 4px; padding-left: 8px; border-left: 2px solid var(--dsw-alias-border-l3); font-size: 11.5px; line-height: 17px; color: var(--dsw-alias-label-secondary); }',
      '[data-dscw-p-task] { display: flex; gap: 6px; align-items: baseline; }',
      '[data-dscw-p-task] [data-mark] { flex: none; width: 12px; text-align: center; }',
      '[data-dscw-p-task][data-state="done"] [data-mark] { color: var(--dsw-alias-state-success-primary, var(--dsw-alias-label-secondary)); }',
      '[data-dscw-p-task][data-state="failed"] [data-mark] { color: var(--dsw-alias-state-error-primary, var(--dsw-alias-label-secondary)); }',
      '[data-dscw-p-textarea] { width: 100%; min-height: 64px; resize: vertical; font: inherit; font-size: 12px; line-height: 18px; padding: 6px 8px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 6px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); box-sizing: border-box; }',
      // 吞吐徽标：方角，读数用等宽数字对齐
      // 分段带就是进度条本体：段宽=该阶段占总时间的比例，段色=阶段身份。
      // 段色用固定色相而非主题色：五个阶段必须彼此可分辨，全用 brand-primary 就退化成一条纯色。
      // 明度锁在 52%，深浅两套主题下都能读；未跑完的部分用同色低透明度打底，所以
      // 「这段是什么」（色相）与「这段做到哪」（填充宽度）互不占用同一个通道。
      '[data-dscw-p-segbar] { display: flex; gap: 2px; flex: 1 1 auto; min-width: 40px; height: 5px; border-radius: 3px; background: color-mix(in srgb, var(--dsw-alias-border-l3) 60%, transparent); }',
      // 最小宽度 3px：真机上准备段常占 99%（06:54 对 790ms），不给小段保底宽度，
      // 「校验 24ms」这类阶段会缩成亚像素直接看不见——而它们恰恰是「这几步都不慢」的证据。
      '[data-dscw-p-seg] { position: relative; min-width: 3px; border-radius: 2px; overflow: hidden; background: color-mix(in srgb, hsl(var(--seg-hue) 58% 52%) 20%, transparent); }',
      '[data-dscw-p-seg]::after { content: ""; position: absolute; inset: 0 auto 0 0; width: var(--seg-done, 100%); background: hsl(var(--seg-hue) 58% 52%); transition: width .45s cubic-bezier(.22,.61,.36,1); }',
      '[data-dscw-p-seg][data-state="failed"]::after { background: var(--dsw-alias-state-error-primary, hsl(var(--seg-hue) 58% 52%)); }',
      '[data-dscw-p-seg][data-state="failed"] { background: color-mix(in srgb, var(--dsw-alias-state-error-primary, hsl(var(--seg-hue) 58% 52%)) 20%, transparent); }',
      // 图例：与分段带同色，把颜色和阶段绑起来。终态读耗时，进行中读百分比。
      '[data-dscw-p-legend] { display: flex; flex-wrap: wrap; align-items: center; gap: 3px 12px; font-size: 10.5px; line-height: 15px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }',
      '[data-dscw-p-legend] > span { display: inline-flex; align-items: center; gap: 4px; }',
      '[data-dscw-p-legend] [data-swatch] { flex: none; width: 7px; height: 7px; border-radius: 2px; background: hsl(var(--seg-hue) 58% 52%); }',
      '[data-dscw-p-legend] > span[data-state="todo"] [data-swatch] { opacity: .35; }',
      '[data-dscw-p-legend] > span[data-state="failed"] [data-swatch] { background: var(--dsw-alias-state-error-primary, hsl(var(--seg-hue) 58% 52%)); }',
      '[data-dscw-p-legend] > span[data-state="running"] { color: var(--dsw-alias-label-primary); font-weight: 600; }',
      '[data-dscw-p-badge] { display: inline-flex; align-items: center; gap: 5px; padding: 1px 6px; border-radius: 4px; background: color-mix(in srgb, var(--dsw-alias-label-tertiary) 10%, transparent); font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; white-space: nowrap; }',
      '[data-dscw-p-badge][data-tone="live"] { color: var(--dsw-alias-state-success-primary, var(--dsw-alias-label-secondary)); background: color-mix(in srgb, var(--dsw-alias-state-success-primary, currentColor) 12%, transparent); }',
      '[data-dscw-p-badge] svg { display: block; }',
      '[data-dscw-p-usage] { color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; white-space: nowrap; }',
      '[data-dscw-p-usage] [data-warn] { color: var(--dsw-alias-state-warning-primary, var(--dsw-alias-state-business-primary)); }',
      '[data-dscw-p-error] { font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-error-primary, var(--dsw-alias-label-secondary)); word-break: break-all; }',
      '[data-dscw-p-activity] { margin-top: 2px; }',
      '[data-dscw-p-activity] summary { cursor: pointer; user-select: none; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary); }',
      '[data-dscw-p-activity] summary:hover, [data-dscw-p-engine-log] summary:hover { color: var(--dsw-alias-label-secondary); }',
      '[data-dscw-p-activity] > [data-body] { display: flex; flex-direction: column; margin-top: 4px; max-height: 220px; overflow-y: auto; }',
      // 每条活动一行：状态点 | 阶段标签 | 正文。竖向连线用行自身的 ::before 画，
      // 这样最后一条不用单独去尾，靠 overflow 裁掉即可。
      '[data-dscw-p-actrow] { position: relative; display: flex; align-items: baseline; gap: 6px; padding: 3px 0 3px 14px; font-size: 11px; line-height: 16px; }',
      '[data-dscw-p-actrow]::before { content: ""; position: absolute; left: 3px; top: 0; bottom: 0; width: 1px; background: var(--dsw-alias-border-l3); }',
      '[data-dscw-p-actrow] [data-dot] { position: absolute; left: 1px; top: 8px; width: 5px; height: 5px; border-radius: 50%; background: var(--dsw-alias-label-tertiary); box-shadow: 0 0 0 2px var(--dsw-alias-bg-layer-1, transparent); }',
      '[data-dscw-p-actrow] [data-stage] { flex: none; padding: 0 4px; border-radius: 3px; font-size: 10px; line-height: 14px; color: var(--dsw-alias-label-tertiary); background: color-mix(in srgb, var(--dsw-alias-label-tertiary) 12%, transparent); font-family: var(--dsw-alias-font-mono, ui-monospace, monospace); }',
      '[data-dscw-p-actrow] [data-text] { min-width: 0; color: var(--dsw-alias-label-secondary); word-break: break-word; }',
      '[data-dscw-p-actrow][data-tone="ok"] [data-dot] { background: var(--dsw-alias-state-success-primary, var(--dsw-alias-label-tertiary)); }',
      '[data-dscw-p-actrow][data-tone="warn"] [data-dot] { background: var(--dsw-alias-state-warning-primary, var(--dsw-alias-label-tertiary)); }',
      '[data-dscw-p-actrow][data-tone="warn"] [data-text] { color: var(--dsw-alias-label-secondary); }',
      '[data-dscw-p-actrow][data-tone="error"] [data-dot] { background: var(--dsw-alias-state-error-primary, var(--dsw-alias-label-tertiary)); }',
      '[data-dscw-p-actrow][data-tone="error"] [data-text] { color: var(--dsw-alias-state-error-primary, var(--dsw-alias-label-secondary)); }',
      '[data-dscw-p-engine-log] { margin-top: 2px; }',
      '[data-dscw-p-engine-log] > summary { cursor: pointer; user-select: none; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary); }',
      '[data-dscw-p-engine-log] > div { max-height: 180px; overflow-y: auto; margin-top: 4px; padding-left: 8px; border-left: 2px solid var(--dsw-alias-border-l3); }',
      '[data-dscw-p-logline] { font-family: var(--dsw-alias-font-mono, ui-monospace, monospace); font-size: 10.5px; line-height: 15px; color: var(--dsw-alias-label-secondary); white-space: pre-wrap; word-break: break-all; font-variant-numeric: tabular-nums; }',
      '[data-dscw-p-queueahead] { font-size: 11px; line-height: 16px; color: var(--dsw-alias-state-warning-primary, var(--dsw-alias-state-business-primary)); word-break: break-all; }',

      // 会话视图（LLM 请求记录）
      //
      // 三层结构：仓库 → 编译阶段 → 请求。每一层只用一个视觉手段表达层级，不叠加：
      // 仓库层用留白与字重，阶段层用一条缩进竖线与计数，请求层只剩状态点与正文。
      // 之前每行都描边、每层都加框，几十条请求摊开像一叠同重的卡片，扫不出「哪条在跑」。
      '[data-dscw-p-page][data-dscw-p-fixed] { overflow: hidden; }',

      // 进行中任务：这两个 data 属性此前没有任何规则，渲染出来是几行裸文本。
      '[data-dscw-p-active] { display: flex; flex-direction: column; gap: 5px; flex: none; }',
      '[data-dscw-p-activerow] { position: relative; display: flex; align-items: baseline; gap: 8px; width: 100%; text-align: left; border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary)) 38%, var(--dsw-alias-border-l3)); border-radius: 8px; background: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary)) 6%, transparent); padding: 7px 10px; cursor: pointer; font: inherit; font-size: 12px; color: var(--dsw-alias-label-secondary); transition: background-color .14s ease; }',
      '[data-dscw-p-activerow]:hover { background: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary)) 12%, transparent); }',
      '[data-dscw-p-activerow]:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px; }',
      '[data-dscw-p-activerow] [data-dot] { flex: none; align-self: center; width: 6px; height: 6px; border-radius: 50%; background: var(--dsw-alias-brand-primary); animation: dscw-pulse 1.4s ease-in-out infinite; }',
      '[data-dscw-p-activerow][data-idle="true"] { cursor: default; border-color: var(--dsw-alias-border-l3); background: transparent; }',
      '[data-dscw-p-activerow][data-idle="true"] [data-dot] { background: var(--dsw-alias-border-l3); animation: none; }',
      '[data-dscw-p-activerow] [data-name] { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-primary); font-weight: 500; }',
      // 仓库名不带 jobId，两者不同时补一个短标记，否则同一仓库并行跑两个任务时分不清点的是哪一个。
      '[data-dscw-p-activerow] [data-job] { flex: none; font-size: 10px; line-height: 14px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }',
      '[data-dscw-p-activerow] [data-sub] { flex: none; margin-left: auto; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }',

      // 仓库层：只有标题与条数，靠上下留白和 13px 字把一节分开，不画框。
      '[data-dscw-p-repohead] { display: flex; align-items: baseline; gap: 8px; width: 100%; text-align: left; border: 0; background: transparent; padding: 0 2px 6px; cursor: pointer; font: inherit; font-size: 12.5px; line-height: 18px; color: var(--dsw-alias-label-secondary); border-bottom: 0.5px solid var(--dsw-alias-border-l3); }',
      '[data-dscw-p-repohead]:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; border-radius: 4px; }',
      '[data-dscw-p-repohead]::before { content: "\u25b8"; flex: none; font-size: 9px; color: var(--dsw-alias-label-tertiary); transition: transform .16s ease; }',
      '[data-dscw-p-repohead] [data-repo] { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; color: var(--dsw-alias-label-primary); }',
      '[data-dscw-p-repohead] [data-count] { margin-left: auto; flex: none; font-size: 10.5px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }',
      '[data-dscw-p-repohead][data-live="true"] [data-repo]::after { content: ""; display: inline-block; width: 5px; height: 5px; margin-left: 6px; border-radius: 50%; background: var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary)); animation: dscw-pulse 1.4s ease-in-out infinite; vertical-align: middle; }',

      // 阶段层：左侧一条 1px 竖线把「同一步的请求」圈在一起，头行是阶段名 + 条数 + 完成情况。
      // 缩进用 padding 而不是 margin，竖线才能连续贯穿整组。
      '[data-dscw-p-stagegroups] { display: flex; flex-direction: column; gap: 2px; padding: 4px 0 0 2px; }',
      '[data-dscw-p-stagegroup] { display: flex; flex-direction: column; min-width: 0; border-left: 1px solid var(--dsw-alias-border-l3); padding-left: 8px; }',
      '[data-dscw-p-stagegroup][data-open="true"] { border-left-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 32%, var(--dsw-alias-border-l3)); }',
      '[data-dscw-p-stagehead] { display: flex; align-items: baseline; gap: 8px; width: 100%; text-align: left; border: 0; border-radius: 5px; background: transparent; padding: 5px 6px; cursor: pointer; font: inherit; font-size: 11.5px; line-height: 16px; color: var(--dsw-alias-label-secondary); }',
      '[data-dscw-p-stagehead]:hover { background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) 70%, transparent); }',
      '[data-dscw-p-stagehead]:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px; }',
      '[data-dscw-p-stagehead]::before { content: "\u25b8"; flex: none; font-size: 8px; color: var(--dsw-alias-label-tertiary); transition: transform .16s ease; }',
      '[data-dscw-p-stagegroup][data-open="true"] > [data-dscw-p-stagehead]::before { transform: rotate(90deg); }',
      '[data-dscw-p-stagehead] [data-stage] { flex: none; font-weight: 500; color: var(--dsw-alias-label-primary); }',
      '[data-dscw-p-stagehead] [data-count] { flex: none; font-size: 10.5px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }',
      '[data-dscw-p-stagehead] [data-body] { min-width: 0; margin-left: auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 10.5px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }',
      '[data-dscw-p-stagehead][data-live="true"] [data-stage] { color: var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary)); }',

      // 循环层：阶段内的 agentic 往返分组。比阶段层再淡一档——它解释「为什么这么多条」，
      // 不承担流程语义，所以用点线而不是实线，字号也更小。

      // 详情：一条信息栏 + 页签 + 一个滚动的正文区。三块都不设固定高度，
      // 正文区吃满剩余空间自己滚——不再有「半屏内容 + 半屏空白 + 滚外层」。
      '[data-dscw-p-live] { flex: none; margin-left: auto; display: inline-flex; align-items: center; gap: 5px; font-size: 11px; line-height: 16px; color: var(--dsw-alias-state-success-primary, var(--dsw-alias-label-secondary)); }',
      '[data-dscw-p-live]::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; animation: dscw-pulse 1.2s ease-in-out infinite; }',
      // 正文排版：宿主 MarkdownText 自带结构，这里只调「面板里能读」的密度——
      // 12px 正文、1.65 行高、标题与正文同一字阶、代码块横向滚而不换行。
      // 提示词分块：每个 [role] 一段，段落头是一条窄标签，正文照常渲染 Markdown。
      '[data-dscw-p-promptblocks] { display: flex; flex-direction: column; gap: 14px; }',
      '[data-dscw-p-promptblocks] > section { display: flex; flex-direction: column; gap: 5px; min-width: 0; }',
      '[data-dscw-p-rolebar] { position: sticky; top: 0; z-index: 1; align-self: flex-start; font-size: 10px; line-height: 15px; padding: 1px 6px; border-radius: 3px; color: var(--dsw-alias-label-tertiary); background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) 88%, transparent); }',
      '[data-dscw-p-promptblocks] > section[data-role="system"] [data-dscw-p-rolebar] { color: var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary)); }',
      // 工具调用：一条一个可折叠块，头行是工具名，展开是原始参数。
      '[data-dscw-p-toollist] { display: flex; flex-direction: column; gap: 6px; }',
      '[data-dscw-p-tool] { border: 0.5px solid var(--dsw-alias-border-l3); border-radius: 6px; background: color-mix(in srgb, var(--dsw-alias-bg-layer-1) 60%, transparent); }',
      '[data-dscw-p-tool] > summary { display: flex; align-items: baseline; gap: 8px; padding: 6px 9px; cursor: pointer; list-style: none; font-size: 11.5px; line-height: 16px; color: var(--dsw-alias-label-secondary); }',
      '[data-dscw-p-tool] > summary::-webkit-details-marker { display: none; }',
      '[data-dscw-p-tool] > summary [data-toolname] { font-weight: 500; color: var(--dsw-alias-label-primary); }',
      '[data-dscw-p-tool] > summary [data-toolid] { margin-left: auto; font-size: 10px; color: var(--dsw-alias-label-tertiary); font-family: var(--dsw-alias-font-mono, ui-monospace, monospace); }',
      '[data-dscw-p-tool] > pre { margin: 0; padding: 2px 9px 9px; max-height: 260px; overflow: auto; font-family: var(--dsw-alias-font-mono, ui-monospace, monospace); font-size: 10.5px; line-height: 16px; color: var(--dsw-alias-label-secondary); white-space: pre-wrap; word-break: break-word; }',
      '@keyframes dscw-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }',
    ].join('\n')
    // HMR/重复加载时避免堆叠重复样式表
    const prevStyle = document.head.querySelector('style[data-plugin="@ikliml666/dsh-codewiki"]')
    if (prevStyle) (prevStyle.remove ? prevStyle.remove() : prevStyle.parentNode?.removeChild(prevStyle))
    document.head.appendChild(style)

    function el(tag, props, ...children) {
      return React.createElement(tag, props, ...children)
    }

    async function apiGet(p) {
      const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(15000)
        : undefined
      const res = await fetch(p, { headers: { accept: 'application/json' }, signal })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`)
      return body
    }
    async function apiPost(p, data) {
      const res = await fetch(p, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(data ?? {}),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`)
      return body
    }

    return {
      inject: ['slots', 'locale', 'configForms'],
      apply(ctx) {
        const tBound = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, { zh: zh(), en: en() }), 'dscw: dictionaries')

        // 配置表单：宿主半侧 Config service 服务 'codewiki' 命名空间后即可读写。
        const form = ctx.configForms.get(NS)

        // 宿主服务该命名空间期间才出现（插件未加载/停用时插件页不显形）。
        const mount = () => ctx.slots.inject('plugins.item', () => ctx.slots.register({
          name: 'plugins.item',
          id: NS,
          order: 30,
          label: () => tBound('title'),
          locale: NS,
          inject: () => ({ t: tBound }),
        }, CodewikiCard))
        if (typeof ctx.configForms.whileServed === 'function') {
          ctx.effect(() => ctx.configForms.whileServed([NS], mount), 'dscw: plugins.item')
        } else {
          mount()
        }

        // 侧边栏面板：main slot 渲染任务列表，panellist 出入口（id 必须等于 main 的 key）。
        ctx.effect(() => {
          const disposers = [
            ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: KEY }, CodewikiPanel)),
            ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
              name: 'sidebar.panellist',
              id: KEY,
              order: PANEL_ORDER,
              label: () => tBound('title'),
            }, PanelIcon)),
          ]
          return () => disposers.forEach((d) => { try { d?.() } catch { /* 已卸载亦可 */ } })
        }, 'dscw: panel')

        // -------------------------------------------------------------------
        // 设置卡片组件（view='summary' 一行简介；view='page' 完整表单）
        // -------------------------------------------------------------------

        // 设置页可自动保存的字段表：新增字段必须同时进这里与渲染，否则改了不会落盘。
        const SAVE_KEYS = [
          'enabled', 'binaryPath', 'searchEnabled', 'searchIndexWaitMs',
          'serialProjects', 'parallelProjects', 'articleLanguage', 'updateReminder', 'autoCommit',
          'workspaceOnly', 'techdocs', 'batchProvider', 'batchModel', 'batchReasoningEffort', 'fallbackProvider', 'fallbackModel', 'fallbackReasoningEffort', 'effortByStage', 'modelByStage',
          'excludePaths',
          'mainBranchOnly', 'dirtyWorkspaceTask', 'autoUpdate', 'autoUpdateMin', 'requestLimit', 'emptyStreakLimit', 'leafNoProgressLimit', 'staleFixConcurrency', 'overviewRefreshConcurrency', 'proofreadConcurrency',
          'nativeEngine', 'nativeEnginePython', 'nativeEngineEntry', 'nativeEngineTimeoutMs',
          'updateRung', 'updateTauNb', 'updateTauGrow', 'updateTauFull', 'updateTauTree',
        ]

        function CodewikiCard(props) {
          const t = props?.t ?? tBound

          const [snapshot, setSnapshot] = React.useState(() => form.getSnapshot())
          const [draft, setDraft] = React.useState(null)
          const [error, setError] = React.useState(null)
          // 模型目录（宿主 llm 服务的 provider/model，经 /api/codewiki/models 拉取）。
          // 拉不到时 catalogError 有值，设置页退回「手填」形态，不阻断保存。
          const [catalog, setCatalog] = React.useState(null)
          const [catalogError, setCatalogError] = React.useState(null)

          React.useEffect(() => {
            let alive = true
            apiGet(MODELS_PATH)
              .then((data) => {
                if (!alive) return
                if (data?.ok === false) { setCatalogError(String(data.error ?? '模型目录不可用')); return }
                setCatalog(Array.isArray(data?.providers) ? data.providers : [])
                setCatalogError(null)
              })
              .catch((err) => { if (alive) setCatalogError(String(err?.message ?? err)) })
            return () => { alive = false }
          }, [])

          // 配置快照 + 订阅：宿主值变更（含保存成功后的回收读）才覆盖草稿。
          React.useEffect(() => {
            let alive = true
            let lastRevision
            const pull = () => {
              if (!alive) return
              const snap = form.getSnapshot()
              setSnapshot(snap)
              if (snap.status === 'ready' && snap.value && typeof snap.value === 'object'
                && lastRevision !== snap.revision) {
                lastRevision = snap.revision
                setDraft(structuredClone(snap.value))
                setError(null)
              }
            }
            pull()
            const dispose = form.subscribe(pull)
            return () => { alive = false; dispose() }
          }, [])

          // 摘要视图：一行简介（插件页列表项）。
          if (props?.view === 'summary') return t('summary')

          const setPath = (key, value) => {
            setDraft((prev) => {
              if (!prev) return prev
              const next = structuredClone(prev)
              next[key] = value
              return next
            })
          }


          // 当前选中的提供商条目（目录里没命中时为 null = 手填形态）
          const selectedProvider = React.useMemo(() => {
            const id = String(draft?.batchProvider ?? '').trim()
            if (!id || !Array.isArray(catalog)) return null
            return catalog.find((p) => p?.id === id) ?? null
          }, [draft?.batchProvider, catalog])

          // 思考程度档位：选中 provider/model 后二次拉取 /api/codewiki/model-efforts，
          // 档位清单来自模型目录（resolveModelInfo 的 reasoning.efforts），不手填裸字符串。
          // 普通档（batch）与大档（big）各一份，同一套读取逻辑。
          const useEfforts = (provider, model) => {
            const [state, setState] = React.useState({ for: '', efforts: [], defaultEffort: null, error: null, loading: false })
            const p = String(provider ?? '').trim()
            const m = String(model ?? '').trim()
            React.useEffect(() => {
              if (!p || !m) { setState({ for: '', efforts: [], defaultEffort: null, error: null, loading: false }); return }
              const key = `${p}\u0000${m}`
              let alive = true
              setState((prev) => (prev.for === key ? prev : { for: key, efforts: [], defaultEffort: null, error: null, loading: true }))
              const url = `${EFFORTS_PATH}?provider=${encodeURIComponent(p)}&model=${encodeURIComponent(m)}`
              apiGet(url)
                .then((data) => {
                  if (!alive) return
                  if (data?.ok === false) {
                    setState({ for: key, efforts: [], defaultEffort: null, error: String(data.error ?? '不可用'), loading: false })
                    return
                  }
                  setState({
                    for: key,
                    efforts: Array.isArray(data?.efforts) ? data.efforts : [],
                    defaultEffort: data?.defaultEffort ? String(data.defaultEffort) : null,
                    error: null,
                    loading: false,
                  })
                })
                .catch((err) => {
                  if (alive) setState({ for: key, efforts: [], defaultEffort: null, error: String(err?.message ?? err), loading: false })
                })
              return () => { alive = false }
            }, [p, m])
            return state
          }
          const effortsState = useEfforts(draft?.batchProvider, draft?.batchModel)
          const fallbackEffortsState = useEfforts(draft?.fallbackProvider, draft?.fallbackModel)
          // 阶段模型引用（"provider/model"）解析，与 lib/engine/stage-models.js 的 parseModelRef 同口径
          // （client.js 是浏览器端独立 bundle，无法 import Node 模块，这里内联同实现）。
          const parseRef = (raw) => {
            const s = String(raw ?? '').trim()
            const i = s.indexOf('/')
            return i > 0 && i < s.length - 1 ? { provider: s.slice(0, i), model: s.slice(i + 1) } : null
          }
          const stageRefOf = (stage) => parseRef(draft?.modelByStage?.[stage])
          const clusterRef = stageRefOf('cluster')
          const articlesRef = stageRefOf('articles')
          const proofreadRef = stageRefOf('proofread')
          const clusterEfforts = useEfforts(clusterRef?.provider, clusterRef?.model)
          const articlesEfforts = useEfforts(articlesRef?.provider, articlesRef?.model)
          const proofreadEfforts = useEfforts(proofreadRef?.provider, proofreadRef?.model)

          // 模型档位不可直接列出时的提示（未选提供商 / 读取中 / 读取失败）。
          // 主「思考程度」与「按环节设档位」共用，避免两处文案与错误插值分叉。
          const effortHintFor = (status, st) => {
            if (status === 'unset') return t('batchReasoningEffortNone')
            if (status === 'loading') return t('batchReasoningEffortLoading')
            return t('batchReasoningEffortError').replace('{error}', st.error)
          }
          const effortHint = (status) => effortHintFor(status, effortsState)

          const choicesFrom = (p, st) => {
            const provider = String(p ?? '').trim()
            const efforts = st.efforts
            if (!provider) return { status: 'unset', efforts }
            if (st.loading && !efforts.length) return { status: 'loading', efforts }
            if (st.error) return { status: 'error', efforts }
            if (!efforts.length) return { status: 'generic', efforts }
            return { status: 'catalog', efforts }
          }
          // 一个模型的三个字段（提供商 / 模型 / 思考程度）：目录联动——换提供商清空模型
          // 与旧档位、目录里的模型下拉、档位来自 model-efforts 端点。
          const effortField = ({ pKey, eKey, st, showLabel = true }) => {
            const activeChoices = choicesFrom(draft[pKey], st)
            const activeDefault = st.defaultEffort
            const current = String(draft[eKey] ?? '')
            return [
              ...(showLabel ? [el('label', null, t(eKey))] : []),
              el('div', { 'data-dscw-field': '' },
                (() => {
                  if (activeChoices.status !== 'catalog' && activeChoices.status !== 'generic') {
                    return el('div', { 'data-dscw-hint': '' }, effortHintFor(activeChoices.status, st))
                  }
                  if (activeChoices.status === 'generic') {
                    return el(React.Fragment, null,
                      el('select', {
                        'data-dscw-select': '',
                        value: current,
                        onChange: (e) => setPath(eKey, e.target.value),
                      },
                        el('option', { value: '' }, t('batchReasoningEffortModel')),
                        ...(GENERIC_EFFORTS.includes(current) ? [] : current
                          ? [el('option', { key: '__custom', value: current }, current)]
                          : []),
                        GENERIC_EFFORTS.map((e) => el('option', { key: e, value: e }, e)),
                      ),
                      showLabel ? el('div', { 'data-dscw-hint': '' }, t('batchReasoningEffortGeneric')) : null,
                    )
                  }
                  const efforts = activeChoices.efforts
                  const known = !current || efforts.some((e) => e.id === current)
                  const labelOf = (e) => (e.description ? `${e.name}（${e.id}）— ${e.description}` : (e.name && e.name !== e.id ? `${e.name}（${e.id}）` : e.id))
                  return el(React.Fragment, null,
                    el('select', {
                      'data-dscw-select': '',
                      value: current,
                      onChange: (e) => setPath(eKey, e.target.value),
                    },
                      el('option', { value: '' }, activeDefault
                        ? `${t('batchReasoningEffortModel')}（${activeDefault}）`
                        : t('batchReasoningEffortModel')),
                      ...(known ? [] : [el('option', { key: '__custom', value: current }, current)]),
                      efforts.map((e) => el('option', { key: e.id, value: e.id }, labelOf(e))),
                    ),
                    showLabel ? el('div', { 'data-dscw-hint': '' }, t(`${eKey}Hint`)) : null,
                  )
                })(),
              ),
            ]
          }

          // 备选模型下拉（含「不启用」首项，按提供商分组）+ 备选思考程度，组成紧凑两栏。
          const fallbackPair = () => {
            const pKey = 'fallbackProvider', mKey = 'fallbackModel', eKey = 'fallbackReasoningEffort'
            const pairValue = draft[pKey] && draft[mKey] ? JSON.stringify([String(draft[pKey]), String(draft[mKey])]) : ''
            return [
              el('div', { 'data-dscw-field': '', key: 'fm' },
                el('label', null, t(mKey)),
                el('select', {
                  'data-dscw-select': '',
                  value: pairValue,
                  onChange: (e) => {
                    const v = e.target.value
                    if (!v) {
                      setPath(pKey, '')
                      setPath(mKey, '')
                      setPath(eKey, '')
                      return
                    }
                    try {
                      const [pid, mid] = JSON.parse(v)
                      setPath(pKey, String(pid || ''))
                      setPath(mKey, String(mid || ''))
                      setPath(eKey, '')
                    } catch { /* 非法选项忽略 */ }
                  },
                },
                  el('option', { value: '' }, t('fallbackProviderOff')),
                  (pairValue && !(Array.isArray(catalog) ? catalog : []).some((pr) => (pr.models || []).some((m) => JSON.stringify([pr.id, m.id]) === pairValue)))
                    ? el('option', { value: pairValue }, `${draft[pKey]} / ${draft[mKey]}`)
                    : null,
                  (Array.isArray(catalog) ? catalog : [])
                    .filter((pr) => Array.isArray(pr.models) && pr.models.length)
                    .map((pr) => el('optgroup', {
                      key: pr.id,
                      label: pr.name && pr.name !== pr.id ? `${pr.name}（${pr.id}）` : pr.id,
                    },
                      pr.models.map((m) => el('option', { key: `${pr.id}/${m.id}`, value: JSON.stringify([pr.id, m.id]) },
                        m.name && m.name !== m.id ? `${m.name}（${m.id}）` : m.id)),
                    )),
                ),
                el('div', { 'data-dscw-hint': '' }, t('fallbackModelHint')),
              ),
              (() => {
                const fld = effortField({ pKey, eKey, st: fallbackEffortsState, showLabel: false })[0]
                return el('div', { 'data-dscw-field': '', key: 'fe' }, el('label', null, t(eKey)), fld.props.children)
              })(),
            ]
          }

          // 一个模型的三个字段（提供商 / 模型 / 思考程度）：目录联动——换提供商清空模型与旧档位。
          const modelTrio = ({ pKey, mKey, eKey, providerPlaceholder, optional = false, effortsState: st = effortsState }) => {
            const currentProvider = String(draft[pKey] ?? '').trim()
            const entry = Array.isArray(catalog) ? catalog.find((p) => p?.id === currentProvider) : null
            const models = entry?.models
            return [
              el('label', null, t(pKey)),
              el('div', { 'data-dscw-field': '' },
                catalogError
                  ? el('input', { 'data-dscw-input': '',
                      value: String(draft[pKey] ?? ''),
                      onChange: (e) => setPath(pKey, e.target.value),
                      placeholder: providerPlaceholder,
                    })
                  : el('select', {
                      'data-dscw-select': '',
                      value: String(draft[pKey] ?? ''),
                      onChange: (e) => {
                        const next = e.target.value
                        setPath(pKey, next)
                        if (!next && optional) {
                          setPath(pKey, '')
                          setPath(mKey, '')
                          setPath(eKey, '')
                          return
                        }
                        const nextEntry = Array.isArray(catalog) ? catalog.find((p) => p?.id === next) : null
                        setPath(mKey, nextEntry?.models?.[0]?.id ?? '')
                        setPath(eKey, '')
                      },
                    },
                    ...(optional ? [el('option', { key: '__off', value: '' }, t('fallbackProviderOff'))] : []),
                    (Array.isArray(catalog) ? catalog : []).map((p) => el('option', { key: p.id, value: p.id }, p.name && p.name !== p.id ? `${p.name}（${p.id}）` : p.id)),
                    currentProvider && !(Array.isArray(catalog) ? catalog : []).some((p) => p?.id === currentProvider)
                      ? el('option', { key: '__custom', value: currentProvider }, currentProvider)
                      : null,
                  ),
                el('div', { 'data-dscw-hint': '' }, catalogError
                  ? t('catalogUnavailable').replace('{error}', catalogError)
                  : t(`${pKey}Hint`)),
              ),
              el('label', null, t(mKey)),
              el('div', { 'data-dscw-field': '' },
                (!currentProvider || !Array.isArray(models) || !models.length)
                  ? el('input', { 'data-dscw-input': '',
                      value: String(draft[mKey] ?? ''),
                      onChange: (e) => setPath(mKey, e.target.value),
                      placeholder: t('batchModelManual'),
                    })
                  : (() => {
                      const known = models.some((m) => m.id === String(draft[mKey] ?? ''))
                      return el('select', {
                        'data-dscw-select': '',
                        value: String(draft[mKey] ?? ''),
                        onChange: (e) => {
                          setPath(mKey, e.target.value)
                          setPath(eKey, '')
                        },
                      },
                        ...(known ? [] : [el('option', { key: '__custom', value: String(draft[mKey] ?? '') }, String(draft[mKey] ?? ''))]),
                        models.map((m) => el('option', { key: m.id, value: m.id }, m.name && m.name !== m.id ? `${m.name}（${m.id}）` : m.id)),
                      )
                    })(),
                el('div', { 'data-dscw-hint': '' }, entry && Array.isArray(entry.models) && !entry.models.length
                  ? t('catalogEmptyModels')
                  : t(`${mKey}Hint`)),
              ),
              ...effortField({ pKey, eKey, st }),
            ]
          }

          const [activeSec, setActiveSec] = React.useState('model')
          const [fbOpen, setFbOpen] = React.useState(false)
          const secRefs = React.useRef({})

          React.useEffect(() => {
            const onScroll = () => {
              const tops = [
                ['model', secRefs.current.model],
                ['stages', secRefs.current.stages],
                ['limits', secRefs.current.limits],
                ['incremental', secRefs.current.incremental],
                ['run', secRefs.current.run],
                ['schedule', secRefs.current.schedule],
                ['engine', secRefs.current.engine],
              ]
              let best = 'model'
              let bestTop = -Infinity
              for (const [id, node] of tops) {
                if (!node) continue
                const top = node.getBoundingClientRect().top
                if (top <= 120 && top > bestTop) { best = id; bestTop = top }
              }
              setActiveSec((prev) => (prev === best ? prev : best))
            }
            window.addEventListener('scroll', onScroll, { passive: true, capture: true })
            return () => window.removeEventListener('scroll', onScroll, { capture: true })
          }, [])

          // 自动保存：字段改动后 500ms 提交一次，界面上不再有「保存 / 放弃更改」。
          // 保存条上的按钮只在两种情况下有意义——「忘了按」「按错了」——而两者都是
          // 因为存在一个需要人记住的手动步骤。改成自动后这类失误结构性消失。
          // 策略：串行提交（上一次 mutate 未回读完成就不并发），pendingRef 保留最新草稿，
          // 保存期间又改动则再排一次；校验不过的字段不提交，错误常显在底部状态行。
          const pendingRef = React.useRef(null)
          const savingRef = React.useRef(false)
          const timerRef = React.useRef(null)
          const [saveState, setSaveState] = React.useState('idle') // idle | saving | saved | error

          const validateDraft = (d) => {
            // 单模块请求上限：拦住非整数与越界，避免 0 或负数被当成「不限制」
            const reqLimit = Number(d?.requestLimit)
            if (!Number.isInteger(reqLimit) || reqLimit < 1 || reqLimit > 1000) return t('invalidRequestLimit')
            // 空产出熔断：0 合法（关闭）；字段缺省（老配置还没写过这个键）时按默认 3，
            // 不能让一个从未设置过的字段拦住所有保存。
            const streakRaw = d?.emptyStreakLimit
            if (streakRaw !== undefined && streakRaw !== null && streakRaw !== '') {
              const streak = Number(streakRaw)
              if (!Number.isInteger(streak) || streak < 0 || streak > 20) return t('invalidEmptyStreakLimit')
            }
            // 无净进展熔断：同样 0 合法（关闭），缺省按默认 6。
            const noProgRaw = d?.leafNoProgressLimit
            if (noProgRaw !== undefined && noProgRaw !== null && noProgRaw !== '') {
              const noProg = Number(noProgRaw)
              if (!Number.isInteger(noProg) || noProg < 0 || noProg > 30) return t('invalidLeafNoProgressLimit')
            }
            // 并发类参数（陈旧引用修复 / 父总览刷新 / 语义校对）：1–8，缺省按默认 2。
            for (const key of ['staleFixConcurrency', 'overviewRefreshConcurrency', 'proofreadConcurrency']) {
              const raw = d?.[key]
              if (raw === undefined || raw === null || raw === '') continue
              const n = Number(raw)
              if (!Number.isInteger(n) || n < 1 || n > 8) {
                return t('invalid' + key[0].toUpperCase() + key.slice(1))
              }
            }
            // 阶段模型：必须是 provider/model（手改配置或目录外的值在保存前拦住）。
            const mbs = d?.modelByStage
            if (mbs && typeof mbs === 'object' && !Array.isArray(mbs)) {
              for (const v of Object.values(mbs)) {
                const s = String(v ?? '').trim()
                if (s && !parseRef(s)) return t('invalidStageModel').replace('{value}', s)
              }
            }
            return null
          }

          const flush = async () => {
            const d = pendingRef.current
            if (!d || savingRef.current) return
            const snap = form.getSnapshot()
            if (snap.status !== 'ready' || !snap.writable) return
            const bad = validateDraft(d)
            if (bad) { setError(bad); setSaveState('error'); return }
            const base = snap.value ?? {}
            const ops = []
            for (const key of SAVE_KEYS) {
              if (JSON.stringify(d?.[key]) !== JSON.stringify(base[key])) {
                ops.push({ op: 'set', path: [key], value: d?.[key] })
              }
            }
            if (!ops.length) return
            savingRef.current = true
            setSaveState('saving')
            try {
              const accepted = await form.mutate(ops, snap.revision)
              if (accepted) { setError(null); setSaveState('saved') } else { setSaveState('error') }
            } catch (err) {
              setSaveState('error')
              setError(String(err?.message ?? err))
            } finally {
              savingRef.current = false
              // 保存期间用户又改了：pending 已换成新草稿，用一次新排期把它送出去
              if (pendingRef.current !== d) scheduleSave()
            }
          }

          const scheduleSave = () => {
            if (timerRef.current) clearTimeout(timerRef.current)
            timerRef.current = setTimeout(() => { timerRef.current = null; void flush() }, 500)
            // unref：Node 测试环境里不让这个定时器吊住进程；浏览器 setTimeout 无此方法
            timerRef.current?.unref?.()
          }

          // 草稿与已保存值不同就排一次保存。用 JSON 比较而不是 dirty：
          // 自动保存跑在 effect 里，dirty 的 memo 可能滞后一帧，比出「同值」会漏存。
          React.useEffect(() => {
            if (!draft || !snapshot?.value) return
            if (JSON.stringify(draft) === JSON.stringify(snapshot.value)) return
            pendingRef.current = draft
            scheduleSave()
          }, [draft, snapshot?.value])

          React.useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current) }, [])

          // 卸载前把未落盘的草稿补提交一次：面板切走/折叠时用户不该丢掉刚改的值
          React.useEffect(() => () => { void flush() }, [])

          if (snapshot.status === 'loading' || snapshot.status === 'unavailable' || !draft) {
            return el('div', { 'data-dscw-page': '' }, el('div', { 'data-dscw-notice': '' }, t('loadingLabel')))
          }

          // 顶部分区导航：一次聚焦一个分区，避免多张长卡片同时铺开
          const SECTIONS = [
            { id: 'model', label: t('secCompile'), icon: 'M4 7h16M4 17h16M8 4v6M16 14v6' },
            { id: 'stages', label: t('secStages'), icon: 'M4 6h16M4 12h16M4 18h16M9 3v6M15 9v6M9 15v6' },
            { id: 'limits', label: t('secLimits'), icon: 'M4 12h4l2-6 4 12 2-6h4' },
            { id: 'incremental', label: t('secIncremental'), icon: 'M5 6h14M5 12h9M5 18h14M17 10l3 2-3 2' },
            { id: 'run', label: t('secRun'), icon: 'M5 6h9M18 6h1M5 12h2M11 12h8M5 18h9M18 18h1' },
            { id: 'schedule', label: t('secSchedule'), icon: 'M12 3a9 9 0 1 0 9 9M12 7v5l3 2M17 3v4h4' },
            { id: 'engine', label: t('secNative'), icon: 'm8 8-4 4 4 4M16 8l4 4-4 4M13.5 5l-3 14' },
          ]


          const jumpTo = (id) => {
            setActiveSec(id)
            secRefs.current[id]?.scrollIntoView({ behavior: 'smooth', block: 'start' })
          }

          const row = (title, hint, control, opts = {}) => el('div', {
            key: opts.key || title,
            'data-dscw-row': '',
            ...(opts.wide ? { 'data-wide': '' } : {}),
            ...(opts.switchRow ? { 'data-switchrow': '' } : {}),
          },
            el('div', { 'data-dscw-rl': '' },
              el('div', { 'data-dscw-rt': '' }, title),
              hint ? el('div', { 'data-dscw-rh': '' }, hint) : null,
            ),
            el('div', { 'data-dscw-ctl': '' }, control),
          )
          const switchRow = (title, hint, checked, onChange) =>
            row(title, hint, el(Switch, { checked, onChange, label: title }), { switchRow: true })

          const sectionShell = (id, title, subtitle, children) =>
            el('section', {
              key: id,
              'data-dscw-sec': '',
              ref: (n) => { secRefs.current[id] = n },
            },
              el('div', { 'data-dscw-head': '' },
                el('h4', null, title),
                subtitle ? el('div', { 'data-dscw-headsub': '' }, subtitle) : null,
              ),
              el('div', { 'data-dscw-secbody': '' }, ...children),
            )

          // 从 modelTrio / effortField 提取纯控件，标签统一交给 row 渲染
          const pickControl = (node) => {
            const kids = React.Children.toArray(node?.props?.children)
            return el('div', { 'data-dscw-ctl': '' }, ...kids.filter((c) => c?.type !== 'label' && !(c?.props && 'data-dscw-hint' in c.props)))
          }
          const trio = modelTrio({ pKey: 'batchProvider', mKey: 'batchModel', eKey: 'batchReasoningEffort', providerPlaceholder: 'workbuddy' })
          // trio 结构：[label, div(p), label, div(m), label, div(e)]
          const providerCtl = pickControl(trio[1])
          const modelCtl = pickControl(trio[3])
          const effortCtl = (() => {
            const fld = effortField({ pKey: 'batchProvider', eKey: 'batchReasoningEffort', st: effortsState, showLabel: false })[0]
            return pickControl(fld)
          })()

          const fbHint = t('fallbackModelHint')
          const fbPairNodes = fallbackPair()
          const fbModelCtl = (() => {
            const kids = React.Children.toArray(fbPairNodes[0].props.children)
            return el('div', { 'data-dscw-ctl': '' }, kids.find((c) => c?.type === 'select'))
          })()
          const fbEffortCtl = (() => {
            const kids = React.Children.toArray(fbPairNodes[1].props.children)
            return el('div', { 'data-dscw-ctl': '' }, ...kids.filter((c) => c?.type !== 'label'))
          })()

          const providerEntry = Array.isArray(catalog) ? catalog.find((p) => p?.id === String(draft.batchProvider || '').trim()) : null
          const modelHint = providerEntry && Array.isArray(providerEntry.models) && !providerEntry.models.length
            ? t('catalogEmptyModels') : t('batchModelHint')
          const mainEffortChoices = choicesFrom(draft.batchProvider, effortsState)
          const mainEffortHint = (mainEffortChoices.status !== 'catalog' && mainEffortChoices.status !== 'generic')
            ? effortHint(mainEffortChoices.status)
            : (mainEffortChoices.status === 'generic' ? t('batchReasoningEffortGeneric') : t('batchReasoningEffortHint'))

          // 阶段模型与档位：每阶段一行（模型下拉 + 档位下拉）。
          // 模型留空 = 跟随主模型；档位留空 = 主模型时用全局兜底档，独立模型时用该模型默认档。
          const setStageField = (stage, kind, value) => {
            setDraft((prev) => {
              if (!prev) return prev
              const out = structuredClone(prev)
              const key = kind === 'model' ? 'modelByStage' : 'effortByStage'
              const map = { ...(out[key] && typeof out[key] === 'object' ? out[key] : {}) }
              if (value) map[stage] = value
              else delete map[stage]
              out[key] = map
              return out
            })
          }
          const stageRow = (stage, labelKey, ref, st) => {
            const modelValue = ref ? `${ref.provider}/${ref.model}` : ''
            const effortSt = ref ? st : effortsState
            const choices = choicesFrom(ref ? ref.provider : draft?.batchProvider, effortSt)
            const efforts = choices.status === 'generic'
              ? GENERIC_EFFORTS.map((id) => ({ id, name: id }))
              : choices.efforts
            const toId = (e) => (typeof e === 'string' ? e : String(e?.id ?? ''))
            const knownIds = efforts.map(toId).filter(Boolean)
            const currentEffort = String(draft?.effortByStage?.[stage] ?? '')
            const extra = currentEffort && !knownIds.includes(currentEffort) ? [currentEffort] : []
            const effortUsable = choices.status === 'catalog' || choices.status === 'generic'
            const mainModel = draft?.batchProvider && draft?.batchModel ? `${draft.batchProvider}/${draft.batchModel}` : ''
            const catalogList = Array.isArray(catalog) ? catalog : []
            const knownPair = catalogList.some((pr) => (pr.models || []).some((m) => `${pr.id}/${m.id}` === modelValue))
            const toOption = (e) => {
              const id = toId(e)
              const name = typeof e === 'string' ? e : String(e?.name ?? e?.id ?? '')
              return el('option', { key: id, value: id }, name && name !== id ? `${name}（${id}）` : id)
            }
            const defLabel = ref
              ? t('stageEffortModelDefault')
              : (effortsState.defaultEffort ? `${t('effortByStageFallback')}（${effortsState.defaultEffort}）` : t('effortByStageFallback'))
            return el('div', { key: stage, 'data-dscw-stagerow': '' },
              el('span', { 'data-dscw-stagelabel': '' }, t(labelKey)),
              el('select', {
                'data-dscw-select': '',
                'aria-label': `${t(labelKey)}：${t('batchModel')}`,
                value: modelValue,
                onChange: (e) => setStageField(stage, 'model', e.target.value),
              },
                el('option', { key: '__follow', value: '' }, mainModel ? t('stageModelFollow').replace('{model}', mainModel) : t('stageModelFollowPlain')),
                modelValue && !knownPair ? el('option', { key: '__custom', value: modelValue }, modelValue) : null,
                ...catalogList.filter((pr) => Array.isArray(pr.models) && pr.models.length).map((pr) =>
                  el('optgroup', { key: pr.id, label: pr.name && pr.name !== pr.id ? `${pr.name}（${pr.id}）` : pr.id },
                    pr.models.map((m) => el('option', { key: `${pr.id}/${m.id}`, value: `${pr.id}/${m.id}` },
                      m.name && m.name !== m.id ? `${m.name}（${m.id}）` : m.id)),
                  )),
              ),
              el('select', {
                'data-dscw-select': '',
                'aria-label': `${t(labelKey)}：${t('stageEffortLabel')}`,
                disabled: !effortUsable,
                value: currentEffort,
                onChange: (e) => setStageField(stage, 'effort', e.target.value),
              },
                el('option', { key: '__default', value: '' }, defLabel),
                ...(effortUsable ? [...extra, ...efforts].map(toOption) : extra.map((e) => el('option', { key: `__extra-${e}`, value: e }, e))),
              ),
            )
          }

          const tauDefaults = { updateTauNb: '0.5', updateTauGrow: '0.33', updateTauFull: '0.5', updateTauTree: '0.3' }

          return el('div', { 'data-dscw-page': '' },
            el('nav', { 'data-dscw-nav': '', 'aria-label': t('title') },
              ...SECTIONS.map((s) =>
                el('button', {
                  key: s.id,
                  type: 'button',
                  'data-dscw-navitem': '',
                  'data-active': activeSec === s.id ? 'true' : 'false',
                  onClick: () => jumpTo(s.id),
                },
                  el('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
                    el('path', { d: s.icon })),
                  el('span', null, s.label),
                )),
            ),
            el('div', { 'data-dscw-intro': '' }, t('intro')),

            // 1. 编译模型（备选模型默认收起，已配置时摘要可见）
            sectionShell('model', t('secCompile'), t('secCompileHint'), [
              row(t('batchProvider'), catalogError ? t('catalogUnavailable').replace('{error}', catalogError) : t('batchProviderHint'), providerCtl),
              row(t('batchModel'), modelHint, modelCtl),
              row(t('batchReasoningEffort'), mainEffortHint, effortCtl),

              el('div', { 'data-dscw-row': '', 'data-wide': '', key: 'fb' },
                el('button', {
                  type: 'button',
                  'data-dscw-foldbtn': '',
                  'aria-expanded': fbOpen ? 'true' : 'false',
                  onClick: () => setFbOpen((v) => !v),
                },
                  el('span', { 'data-dscw-foldarrow': '' }, fbOpen ? '▾' : '▸'),
                  el('span', { 'data-dscw-foldtitle': '' }, t('fallbackModel')),
                  el('span', { 'data-dscw-foldsum': '' },
                    draft.fallbackProvider && draft.fallbackModel
                      ? t('fallbackSummaryOn').replace('{model}', `${draft.fallbackProvider}/${draft.fallbackModel}`)
                      : t('fallbackSummaryOff')),
                ),
                fbOpen ? el('div', { 'data-dscw-subbox': '' },
                  el('div', { 'data-dscw-subhead': '' }, el('div', { 'data-dscw-hint': '' }, fbHint)),
                  el('div', { 'data-dscw-2col': '' },
                    el('div', { 'data-dscw-field': '' },
                      el('label', null, t('fallbackModel')),
                      fbModelCtl,
                    ),
                    el('div', { 'data-dscw-field': '' },
                      el('label', null, t('fallbackReasoningEffort')),
                      fbEffortCtl,
                    ),
                  ),
                ) : null,
              ),
            ]),

            // 2. 阶段模型与档位（只列会调用模型的阶段）
            sectionShell('stages', t('secStages'), t('secStagesHint'), [
              el('div', { 'data-dscw-row': '', 'data-wide': '', key: 'stage-models' },
                el('div', { 'data-dscw-stages3': '' },
                  stageRow('cluster', 'stageModelCluster', clusterRef, clusterEfforts),
                  stageRow('articles', 'stageModelArticles', articlesRef, articlesEfforts),
                  stageRow('proofread', 'stageModelProofread', proofreadRef, proofreadEfforts),
                ),
                ...(() => {
                  const st = choicesFrom(draft?.batchProvider, effortsState)
                  const out = []
                  if (st.status !== 'catalog' && st.status !== 'generic') {
                    out.push(el('div', { 'data-dscw-hint': '', key: 'stage-effort-status' }, effortHintFor(st.status, effortsState)))
                  }
                  const stageRows = [
                    ['cluster', 'stageModelCluster', clusterRef, clusterEfforts],
                    ['articles', 'stageModelArticles', articlesRef, articlesEfforts],
                    ['proofread', 'stageModelProofread', proofreadRef, proofreadEfforts],
                  ]
                  for (const [stage, labelKey, ref, st2] of stageRows) {
                    if (!ref) continue
                    const c = choicesFrom(ref.provider, st2)
                    if (c.status === 'catalog' || c.status === 'generic') continue
                    out.push(el('div', { 'data-dscw-hint': '', key: `stage-effort-status-${stage}` }, `${t(labelKey)}：${effortHintFor(c.status, st2)}`))
                  }
                  return out
                })(),
                el('div', { 'data-dscw-hint': '' }, t('stageOnlyNote')),
                el('div', { 'data-dscw-hint': '' }, t('stageModelsHint')),
              ),
            ]),

            // 3. 请求与并发
            sectionShell('limits', t('secLimits'), t('secLimitsHint'), [
              row(t('requestLimit'), t('requestLimitHint'), el('input', { 'data-dscw-input': '',
                type: 'number', min: 1, max: 1000, step: 50,
                value: String(draft.requestLimit ?? 300),
                onChange: (e) => setPath('requestLimit', e.target.value === '' ? 0 : Number(e.target.value)),
              })),
              row(t('emptyStreakLimit'), t('emptyStreakLimitHint'), el('input', { 'data-dscw-input': '',
                type: 'number', min: 0, max: 20, step: 1,
                value: String(draft.emptyStreakLimit ?? 3),
                onChange: (e) => setPath('emptyStreakLimit', e.target.value === '' ? 3 : Number(e.target.value)),
              })),
              row(t('leafNoProgressLimit'), t('leafNoProgressLimitHint'), el('input', { 'data-dscw-input': '',
                type: 'number', min: 0, max: 30, step: 1,
                value: String(draft.leafNoProgressLimit ?? 6),
                onChange: (e) => setPath('leafNoProgressLimit', e.target.value === '' ? 6 : Number(e.target.value)),
              })),
              ...['staleFixConcurrency', 'overviewRefreshConcurrency', 'proofreadConcurrency'].map((key) =>
                row(t(key), t(`${key}Hint`), el('input', { 'data-dscw-input': '',
                  type: 'number', min: 1, max: 8, step: 1,
                  value: String(draft[key] ?? 2),
                  onChange: (e) => setPath(key, e.target.value === '' ? 2 : Number(e.target.value)),
                }))),
            ]),

            // 4. 增量策略
            sectionShell('incremental', t('secIncremental'), t('secIncrementalHint'), [
              row(t('updateRung'), t('updateRungHint'), el('select', {
                'data-dscw-select': '',
                value: String(draft.updateRung ?? ''),
                onChange: (e) => setPath('updateRung', e.target.value),
              },
                el('option', { key: '__default', value: '' }, t('updateRungDefault')),
                ...['3', '3b', '2', '1', '0'].map((r) => el('option', { key: r, value: r }, `rung ${r}`)),
              )),
              el('div', { 'data-dscw-row': '', 'data-wide': '', key: 'taus' },
                el('div', { 'data-dscw-subbox': '' },
                  el('div', { 'data-dscw-subhead': '' },
                    el('div', { 'data-dscw-subtitle': '' }, t('tauGroupTitle')),
                    el('div', { 'data-dscw-hint': '' }, t('tauGroupHint')),
                  ),
                  el('div', { 'data-dscw-4col': '' },
                    ...['updateTauNb', 'updateTauGrow', 'updateTauFull', 'updateTauTree'].map((k) => (
                      el('div', { key: k, 'data-dscw-field': '' },
                        el('label', null,
                          el('span', { 'data-dscw-mono': '', title: t(k) }, `tau_${k.replace('updateTau', '').toLowerCase()}`),
                          el('span', { 'data-dscw-defchip': '' }, tauDefaults[k]),
                        ),
                        el('input', { 'data-dscw-input': '',
                          type: 'number', min: 0, max: 1, step: 0.05,
                          value: String(draft[k] ?? ''),
                          onChange: (e) => setPath(k, e.target.value),
                          placeholder: tauDefaults[k],
                        }),
                        el('div', { 'data-dscw-hint': '', title: t(`${k}Hint`) }, t(`${k}Hint`)),
                      )
                    )),
                  ),
                ),
              ),
            ]),

            // 5. 运行
            sectionShell('run', t('secRun'), t('secRunHint'), [
              switchRow(t('enabled'), t('enabledHint'), draft.enabled !== false, (v) => setPath('enabled', v)),
              switchRow(t('updateReminder'), t('updateReminderHint'), draft.updateReminder !== false, (v) => setPath('updateReminder', v)),
              switchRow(t('autoCommit'), t('autoCommitHint'), draft.autoCommit !== false, (v) => setPath('autoCommit', v)),
              switchRow(t('workspaceOnly'), t('workspaceOnlyHint'), draft.workspaceOnly !== false, (v) => setPath('workspaceOnly', v)),
              switchRow(t('techdocs'), t('techdocsHint'), draft.techdocs === true, (v) => setPath('techdocs', v)),
              switchRow(t('searchEnabled'), t('searchEnabledHint'), draft.searchEnabled !== false, (v) => setPath('searchEnabled', v)),
              row(t('searchIndexWaitMs'), t('searchIndexWaitMsHint'), el('input', { 'data-dscw-input': '',
                type: 'number', min: 1, step: 100,
                value: String(draft.searchIndexWaitMs ?? 5000),
                onChange: (e) => setPath('searchIndexWaitMs', Number(e.target.value)),
              })),
              switchRow(t('serialProjects'), t('serialProjectsHint'), draft.serialProjects !== false, (v) => setPath('serialProjects', v)),
              row(t('parallelProjects'), t('parallelProjectsHint'), el('input', { 'data-dscw-input': '',
                type: 'number', min: 1, max: 4, step: 1,
                disabled: draft.serialProjects !== false,
                value: String(draft.parallelProjects ?? 2),
                onChange: (e) => setPath('parallelProjects', Math.max(1, Math.min(4, Number(e.target.value) || 2))),
              })),
              row(t('articleLanguage'), t('articleLanguageHint'), el('input', { 'data-dscw-input': '',
                value: String(draft.articleLanguage ?? ''),
                onChange: (e) => setPath('articleLanguage', e.target.value),
                placeholder: '中文',
              })),
              row(t('binaryPath'), t('binaryPathHint'), el('input', { 'data-dscw-input': '',
                value: String(draft.binaryPath ?? ''),
                onChange: (e) => setPath('binaryPath', e.target.value),
                placeholder: 'C:\\…\\cw.exe',
              })),
            ]),

            // 6. 调度与排除
            sectionShell('schedule', t('secSchedule'), t('secScheduleHint'), [
              switchRow(t('mainBranchOnly'), t('mainBranchOnlyHint'), draft.mainBranchOnly !== false, (v) => setPath('mainBranchOnly', v)),
              switchRow(t('dirtyWorkspaceTask'), t('dirtyWorkspaceTaskHint'), draft.dirtyWorkspaceTask !== false, (v) => setPath('dirtyWorkspaceTask', v)),
              switchRow(t('autoUpdateLabel'), t('autoUpdateHint'), draft.autoUpdate === true, (v) => setPath('autoUpdate', v)),
              row(t('autoUpdateMinLabel'), t('autoUpdateMinHint'), el('input', { 'data-dscw-input': '',
                type: 'number', min: 5, step: 5,
                value: String(draft.autoUpdateMin ?? 30),
                onChange: (e) => setPath('autoUpdateMin', Number(e.target.value)),
                placeholder: '60',
              })),
              row(t('excludePathsLabel'), t('excludePathsHint'), el('textarea', {
                'data-dscw-p-textarea': '',
                value: String(draft.excludePaths ?? ''),
                onChange: (e) => setPath('excludePaths', e.target.value),
                placeholder: 'E:\\path\\to\\excluded-repo',
              })),
            ]),

            // 7. 原生引擎
            sectionShell('engine', t('secNative'), t('secNativeHint'), [
              switchRow(t('nativeEngine'), t('nativeEngineHint'), draft.nativeEngine !== false, (v) => setPath('nativeEngine', v)),
              row(t('nativeEnginePython'), t('nativeEnginePythonHint'), el('input', { 'data-dscw-input': '',
                value: String(draft.nativeEnginePython ?? ''),
                onChange: (e) => setPath('nativeEnginePython', e.target.value),
                placeholder: 'C:\\…\\python.exe',
              })),
              row(t('nativeEngineEntry'), t('nativeEngineEntryHint'), el('input', { 'data-dscw-input': '',
                value: String(draft.nativeEngineEntry ?? ''),
                onChange: (e) => setPath('nativeEngineEntry', e.target.value),
                placeholder: 'lib/engine/python/entry.py',
              })),
              row(t('nativeEngineTimeoutMs'), t('nativeEngineTimeoutMsHint'), el('input', { 'data-dscw-input': '',
                type: 'number', min: 0, step: 60000,
                value: String(draft.nativeEngineTimeoutMs ?? 0),
                onChange: (e) => setPath('nativeEngineTimeoutMs', e.target.value === '' ? 0 : Number(e.target.value)),
              })),
            ]),

            el('div', { 'data-dscw-bar': '', 'data-state': error ? 'error' : saveState, title: t('autoSaveHint') },
              el('span', { 'data-dscw-savestate': '' },
                error
                  ? error
                  : saveState === 'saving'
                    ? t('autoSaving')
                    : saveState === 'saved'
                      ? t('autoSaved')
                      : saveState === 'error'
                        ? t('autoSaveFailed')
                        : t('autoSaveIdle')),
              error ? el(Button, { variant: 'ghost', size: 'sm', onClick: () => { pendingRef.current = draft; void flush() } }, t('autoSaveRetry')) : null,
              !snapshot.writable ? el('span', { 'data-dscw-hint': '' }, t('readonlyHint')) : null,
            ),
          )
        }

        // -------------------------------------------------------------------
        // 侧边栏面板：编译任务进度 + 取消（轮询 jobs 端点）
        // -------------------------------------------------------------------

        const stageLabel = (stage) => tBound(`stage${String(stage).charAt(0).toUpperCase()}${String(stage).slice(1)}`)
        // 原生引擎阶段名（八段契约）。与面板六步阶段同名的那几个（articles/index/commit）
        // 直接映射回步骤条标签，避免同一阶段出现两种说法。
        const NATIVE_STAGE_KEYS = {
          env: 'nativeEnv', graph: 'nativeGraph', cluster: 'nativeCluster',
          articles: 'stageArticles', proofread: 'nativeProofread', validate: 'nativeValidate',
          index: 'stageIndex', baseline: 'nativeBaseline', commit: 'stageCommit',
        }
        const nativeStageName = (stage) => (stage && NATIVE_STAGE_KEYS[stage] ? tBound(NATIVE_STAGE_KEYS[stage]) : null)

        const stateLabel = (st) => tBound(`state${String(st).charAt(0).toUpperCase()}${String(st).slice(1)}`)
        const kindLabelOf = (t, kind) => t(`kind${String(kind).charAt(0).toUpperCase()}${String(kind).slice(1)}`)
        const progressBar = (done, total) => (total > 0
          ? el('div', { 'data-dscw-p-bar': '' },
            el('div', { 'data-dscw-p-barfill': '', style: { width: `${Math.max(0, Math.min(100, Math.round((done / total) * 100)))}%` } }))
          : null)
        const repoName = (cwd) => {
          const parts = String(cwd ?? '').split(/[\\/]/).filter(Boolean)
          return parts.slice(-2).join('/') || cwd // 父目录/目录名两段，Temp 沙箱残留一眼可辨
        }
        const fmtMs = (ms) => {
          const v = Math.max(0, Math.floor(ms))
          // 亚秒不折算成 00:00：索引、提交这类阶段常常几百毫秒，写成 00:00 等于没有读数。
          if (v < 1000) return `${v}ms`
          const s = Math.floor(v / 1000)
          const h = Math.floor(s / 3600)
          const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0')
          const ss = String(s % 60).padStart(2, '0')
          return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
        }
        // 加载骨架：三行不同宽度的呼吸条，替代光秃秃的「…」。
        const Skeleton = ({ rows = [100, 72, 46] }) =>
          el('div', { 'data-dscw-p-skel': '' },
            rows.map((w, i) => el('i', { key: i, 'data-w': String(w) })))

        // 活动流一条备注的结构化解读：语气（绿/黄/红）+ 阶段标签 + 去掉标签后的正文。
        // 备注本身是自由文本（`notes.push(...)` 各写各的），这里只做可证伪的轻量归约：
        // 命中不了任何关键字就按普通条目渲染，不猜。
        const ACTIVITY_TONES = [
          ['error', /失败|异常|超时|已回滚|无法|未过|不落盘|闸门|refused|failed|error/i],
          ['warn', /跳过|忽略|未消化|不推进|不重写|待提交|存疑|降级|退化为|空产出|排队等待|warning/i],
          ['ok', /完成|结束|已提交|已写|已刷新|开始|启动|命中|通过/i],
        ]
        const activityRow = (text) => {
          const s = String(text ?? "")
          let tone = 'plain'
          for (const [name, re] of ACTIVITY_TONES) {
            if (re.test(s)) { tone = name; break }
          }
          // 阶段标签：备注里常见「（articles）」「(articles)」「stage articles」三种写法。
          const m = s.match(/[（(]\s*([a-z][a-z_-]{2,14})\s*[)）]/i) ?? s.match(/\bstage[:= ]+([a-z][a-z_-]{2,14})\b/i)
          const stage = m ? m[1].toLowerCase() : null
          const body = stage ? s.replace(m[0], "").replace(/\s{2,}/g, " ").trim() : s
          return { tone, stage, text: body }
        }
        const fmtTok = (n) => {
          if (!Number.isFinite(n) || n <= 0) return null
          if (n >= 1000000) return `${(n / 1000000).toFixed(1)}M`
          if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
          return String(Math.round(n))
        }
        const fmtDur = (ms) => {
          const m = Math.max(0, Math.round(ms / 60000))
          if (m < 60) return `${m} min`
          const h = Math.floor(m / 60)
          return `${h} h ${m % 60} min`
        }
        const fmtAgo = (iso) => {
          const ms = Date.now() - Date.parse(iso)
          return Number.isFinite(ms) && ms >= 0 ? `${fmtDur(ms)} ${tBound('agoSuffix')}` : null
        }
        // 引擎日志时间戳：后端写的是 UTC ISO，切字符串会把 UTC 时次当成本地时间显示（相差时区，看起来像几小时没动静）
        const fmtClock = (iso) => {
          const d = iso ? new Date(iso) : null
          if (!d || Number.isNaN(d.getTime())) return '--:--:--'
          const p = (n) => String(n).padStart(2, '0')
          return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
        }
        // tps 微趋势线：纯 SVG polyline，数据来自面板侧滚动窗口（30 点）
        const Spark = ({ values, width = 56, height = 16 }) => {
          const pts = (values ?? []).filter((v) => Number.isFinite(v) && v > 0)
          if (pts.length < 2) return null
          const max = Math.max(...pts)
          const min = Math.min(...pts)
          const span = max - min || 1
          const step = width / (pts.length - 1)
          const d = pts
            .map((v, i) => `${i ? 'L' : 'M'}${(i * step).toFixed(1)},${(height - 2 - ((v - min) / span) * (height - 4)).toFixed(1)}`)
            .join('')
          return el('svg', { width, height, viewBox: `0 0 ${width} ${height}`, style: { flex: 'none' } },
            el('path', { d, fill: 'none', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round', strokeLinejoin: 'round' }))
        }

        // 六步步骤条（排队 + 五个真实阶段）：已完成绿点（title 带各阶段耗时）、
        // 当前阶段实心点+实时计时、失败/取消在最后计时段标红/黄。终态 done 全绿。
        const stepName = (s) => tBound(`step${s.charAt(0).toUpperCase()}${s.slice(1)}`)
        // 阶段耗时按「当前阶段名」取：历史任务里的键可能是 plan/crosscut。
        const timingsOf = (job) => {
          const out = {}
          for (const [k, v] of Object.entries(job.stageTimings ?? {})) out[LEGACY_STAGE[k] ?? k] = v
          return out
        }
        const lastTimedStage = (job) => {
          const keys = Object.keys(job.stageTimings ?? {}).map((k) => LEGACY_STAGE[k] ?? k)
            .filter((k) => ACTIVE_STAGES.includes(k))
          return keys.length ? keys[keys.length - 1] : null
        }
        // 引擎八段 → 面板五步。服务端用同一张表推 job.stage，这里用它把引擎自报的
        // 阶段百分比挂到对应步骤上，两边算出来的「当前在哪一步」才不会打架。
        // proofread 与 validate 都归 validate：前者是后者死链检查的修复动作。
        const NATIVE_TO_STEP = {
          env: 'prepare', graph: 'prepare', cluster: 'prepare',
          articles: 'articles', proofread: 'validate', validate: 'validate',
          index: 'index', baseline: 'index', commit: 'commit',
        }
        // 总进度：各阶段定权线性推进，阶段内按真实完成度折算；封顶 99，done/partial 才 100。
        // 权重对应五步里除排队外的四个真实阶段，总和为 1——漏一步或比例错，百分比就会在
        // 相邻两步之间凭空跳点。准备阶段（环境+代码图+聚类）在大仓库上最费时间，给到 0.24；
        // 校验段含死链校对（模型改写正文），在大仓上也不便宜，留 0.21。
        const STAGE_WEIGHTS = { queued: 0, prepare: 0.24, articles: 0.46, validate: 0.21, index: 0.05, commit: 0.04 }
        // 单个阶段自己的完成度（0..1）。这是「每个阶段显示自己的百分比」的唯一来源：
        // 已跑过=1，当前阶段优先用引擎自报的 nativePercent（同一段内最细的读数），
        // 退而用 taskList 的完成率，都没有就是 0（刚进入、还没产出任何可计数的东西）。
        const stageFraction = (job, stage, idx, curIdx, terminal) => {
          if (terminal) return 1
          if (idx < curIdx) return 1
          if (idx > curIdx) return 0
          if (NATIVE_TO_STEP[job.nativeStage] === stage && Number.isFinite(job.nativePercent)) {
            // prepare 覆盖引擎的 env/graph/cluster 三段（0..54）；articles 段自身也只走
            // 整体百分比的 54..81。不归一化的话刚进写文章就会直接显示 54%（总进度 49%）。
            if (stage === 'prepare') return withinRange(job.nativeStage, job.nativePercent)
            if (stage === 'articles') return withinRange('articles', job.nativePercent)
            if (stage === 'validate') return withinRange('validate', job.nativePercent)
            if (stage === 'index') return withinRange('index', job.nativePercent)
            return Math.max(0, Math.min(100, job.nativePercent)) / 100
          }
          const tl = Array.isArray(job.taskList) ? job.taskList : []
          return tl.length ? tl.filter((x) => x.state === 'done').length / tl.length : 0
        }
        const stageRows = (job) => {
          const curIdx = ACTIVE_STAGES.indexOf(stageOf(job))
          const terminal = curIdx < 0
          // partial（部分完成）与 done 一样「所有阶段都跑过了」，区别只在终态标签与
          // 未消化变化的提示——所以步骤条不该停在某个阶段标红，只有 failed/cancelled 才这样。
          const cleanEnd = job.stage === 'done' || job.stage === 'partial'
          const failIdx = terminal && !cleanEnd ? ACTIVE_STAGES.indexOf(lastTimedStage(job)) : -1
          return ACTIVE_STAGES.map((s, i) => {
            const frac = stageFraction(job, s, i, curIdx, terminal)
            const done = terminal ? ((failIdx < 0 && cleanEnd) || i < failIdx) : i < curIdx
            const running = !terminal && i === curIdx
            const failedStep = terminal && failIdx >= 0 && i === failIdx
            const dur = timingsOf(job)[s]
            return { stage: s, frac, done, running, failedStep, dur }
          })
        }
        // 准备段细分：只在「当前正处在 prepare」时展开。终态不展开的理由——
        // 终态的分段带按真实耗时定宽，prepare 整段只占一格，硬拆成三段后每段
        // 都只有几个像素，反而看不清；且 nativeStageTimings 只在较新的任务里才有
        // 字段，老任务根本没有，展开会得到三根 0 宽的线。
        const prepareRows = (job) => {
          const cur = job.nativeStage
          if (stageOf(job) !== 'prepare' || !PREPARE_STAGES.includes(cur)) return null
          const timings = job.nativeStageTimings ?? {}
          const total = PREPARE_STAGES.reduce((n, k) => n + (Number(timings[k]) > 0 ? Number(timings[k]) : 0), 0)
          // 已经跑完的子阶段用真实耗时定宽，没跑到的按预估值补齐——否则总宽会
          // 在段与段之间跳变，看起来像进度倒退。
          const weights = PREPARE_STAGES.map((k) => {
            const ms = Number(timings[k])
            if (Number.isFinite(ms) && ms > 0) return ms
            return total > 0 ? PREPARE_WEIGHT[k] * total : PREPARE_WEIGHT[k]
          })
          const sum = weights.reduce((a, b) => a + b, 0) || 1
          const curIdx = PREPARE_STAGES.indexOf(cur)
          return PREPARE_STAGES.map((k, i) => {
            const frac = i < curIdx ? 1
              : i > curIdx ? 0
                : (job.nativeStage === k ? withinRange(k, job.nativePercent) : 0)
            return {
              stage: k,
              frac,
              weight: weights[i] / sum,
              label: tBound(NATIVE_STAGE_KEYS[k]),
              done: i < curIdx,
              running: i === curIdx,
              failedStep: false,
              dur: Number.isFinite(Number(timings[k])) && Number(timings[k]) > 0 ? Number(timings[k]) : null,
            }
          })
        }
        // 段宽的口径随任务状态切换，这是两条带子唯一的分歧点：
        //   进行中 → 进度权重（这一步占总进度的多少，和上面的总进度条同口径）；
        //   终态   → 该阶段真实耗时（占比就是「时间花在哪」，此时进度恒为 100% 毫无信息量）。
        // 走的是同一份 stageTimings，所以不存在「两套数字对不上」。
        // 排队不进带子：它是等别人，不是编译干了什么，且真机上常比整个编译还长——
        // 画进去会把真正的阶段全压成细线。排队时长在上面的用时行里单独报。
        const stageWeight = (job, stage, running) => {
          if (stage === 'queued') return 0
          if (running) return STAGE_WEIGHTS[stage] ?? 0
          const ms = timingsOf(job)[stage]
          return Number.isFinite(ms) && ms > 0 ? ms : 0
        }
        // 老任务没有 stageTimings（0.5.0 之前的记录），终态就别画一条全是 0 的空白带。
        const hasTimings = (job) => ACTIVE_STAGES.some((s) => s !== 'queued' && stageWeight(job, s, false) > 0)
        // 进行中是否有可画的分段：只要有任何一个非排队阶段拿到非零段宽就行。
        // 不能用 pct>0 判——prepare 刚进 graph 时归一化后就是 0%，此时恰恰最需要
        // 那条带（用户要看的「已解析 N/M 个文件」就在段里的填充比例上）。
        const hasLiveSegments = (job) => ACTIVE_STAGES.some((s) => s !== 'queued' && stageWeight(job, s, true) > 0)
        // 阶段可视化：一条分段带，段宽的含义见 stageWeight。早先是每阶段一行独立轨道，
        // 一张卡就吃掉 300px 高度，同一个信息用分段带表达只占 5px。
        // 它不另起一行——用户要的是「一条进度条，各截断按时间占比用不同颜色」，
        // 所以这条带直接就是主进度条本身，上面的 [data-dscw-p-bar] 只在没有分段信息时兜底。
        // 引擎子阶段（env/graph/cluster）在带子里画成一格 prepare 的三等分。
        // 色相从 prepare 的 196 往两侧各偏 12°，既能看出「都属于准备」，
        // 又能分辨是哪一段在跑。
        const PREPARE_HUE = { env: 184, graph: 196, cluster: 208 }
        // 一条带子里只画**已经在跑或跑过**的阶段。未执行的阶段既不占宽度也不上色——
        // 早先按权重把 4 个未执行阶段也铺成浅色块，等于先摆出四条空槽，用户看到
        // 的是一排「还没轮到」的颜色而不是「现在到哪了」。
        // 为了让带子的总宽不随阶段推进而跳，未执行那部分的权重留成一段透明 spacer。
        const stageSegments = (job, running) => {
          const rows = stageRows(job)
          const prep = prepareRows(job)
          const cells = []
          let ahead = 0
          for (const r of rows) {
            const w = stageWeight(job, r.stage, running)
            if (w <= 0) continue
            if (!r.done && !r.running && !r.failedStep) { ahead += w; continue }
            if (r.stage === 'prepare' && prep) {
              for (const sub of prep) {
                if (!sub.done && !sub.running) { ahead += w * sub.weight; continue }
                cells.push({
                  key: sub.stage,
                  label: sub.label,
                  weight: w * sub.weight,
                  frac: sub.frac,
                  done: sub.done,
                  running: sub.running,
                  failedStep: false,
                  dur: sub.dur,
                  hue: PREPARE_HUE[sub.stage],
                })
              }
              continue
            }
            cells.push({
              key: r.stage,
              label: stageLabel(r.stage),
              weight: w,
              frac: r.frac,
              done: r.done,
              running: r.running,
              failedStep: r.failedStep,
              dur: timingsOf(job)[r.stage],
              hue: STAGE_HUE[r.stage] ?? 210,
            })
          }
          return el('div', {
            'data-dscw-p-segbar': '', 'data-tone': job.stage,
            title: legendHintOf(job, running),
          },
            cells.map((c) => {
              const state = c.failedStep ? 'failed' : c.running ? 'running' : c.done ? 'done' : 'todo'
              return el('div', {
                key: c.key, 'data-dscw-p-seg': '', 'data-state': state,
                style: { flex: `${c.weight} 0 0`, '--seg-hue': String(c.hue), '--seg-done': `${Math.round(c.frac * 100)}%` },
                title: running
                  ? `${c.label} · ${Math.round(c.frac * 100)}%${c.dur ? ` · ${fmtMs(c.dur)}` : ''}`
                  : `${c.label} · ${fmtMs(c.weight)}`,
              })
            }).concat(ahead > 0
              ? [el('div', { key: '__ahead', 'data-dscw-p-seg-ahead': '', style: { flex: `${ahead} 0 0` } })]
              : []))
        }
        const legendHintOf = (job, running) => (running ? tBound('legendHint') : tBound('legendHintDone'))
        // 图例：每个阶段一个小标签，只写「阶段名 读数」，当前阶段加粗。
        // 一行放得下就一行，放不下就换行——比逐行轨道省一个数量级的高度。
        // 读数进行中是完成百分比，终态是该阶段耗时：「跑完了」这件事看一次就够，
        // 真正无法从别处得到的信息是「时间花在哪一步」。
        // 图例行替换：prepare 行 → env/graph/cluster 三行（保持原位置）。
        const expandPrepareRows = (rows, prep) => {
          if (!prep) return rows
          const out = []
          for (const r of rows) {
            if (r.stage !== 'prepare') { out.push(r); continue }
            for (const sub of prep) {
              out.push({ ...sub, stage: sub.stage, expanded: true })
            }
          }
          return out
        }
        const stageLegend = (job, running) => {
          const prep = prepareRows(job)
          // prepare 展开时，图例也拆成三个子标签（色块色相与带子里那三段一致）；
          // 不展开时就是原来的一格。
          // 与带子同口径：未执行的阶段不列（列出来只有一排 0%，没有信息量）。
          const reached = stageRows(job)
            .filter((r) => stageWeight(job, r.stage, running) > 0)
            .filter((r) => r.done || r.running || r.failedStep)
          const rows = expandPrepareRows(reached, prep).filter((r) => !r.expanded || r.done || r.running)
          // 色块是颜色与阶段之间唯一的绑定：色块色相与上方进度条里那一段完全一致，
          // 所以「哪段是什么」不用去猜——照着色块找同色的段即可。
          return el('div', {
            'data-dscw-p-legend': '',
            title: legendHintOf(job, running),
          },
            rows.map((r) => {
              const state = r.failedStep ? 'failed' : r.running ? 'running' : r.done ? 'done' : 'todo'
              const pct = Math.round(r.frac * 100)
              const dur = r.expanded ? r.dur : timingsOf(job)[r.stage]
              const name = r.expanded ? r.label : stepName(r.stage)
              return el('span', {
                key: r.stage, 'data-state': state,
                style: { '--seg-hue': String(r.expanded ? PREPARE_HUE[r.stage] : (STAGE_HUE[r.stage] ?? 210)) },
                // 终态把百分比降级到悬停：终态全 100%，写出来只是重复。
                title: running
                  ? `${r.expanded ? r.label : stageLabel(r.stage)} · ${tBound(`legendState_${state}`)} · ${pct}%`
                  : `${r.expanded ? r.label : stageLabel(r.stage)} · ${fmtMs(dur ?? 0)}`,
              },
                el('i', { 'data-swatch': '' }),
                `${name} ${running ? (r.stage === 'articles' && isWritingArticles(job) ? `${articlesWrittenNum(job)} ${tBound('unitArticle')}` : `${pct}%`) : fmtMs(dur ?? 0)}`)
            }))
        }
        const overallPct = (job) => {
          const idx = ACTIVE_STAGES.indexOf(stageOf(job))
          // partial 是所有阶段都跑完但完整性没成立：进度按 100 显示（活干完了），
          // 由终态标签「部分完成」+ 阻塞原因说明为什么没算完整成功。
          if (idx < 0) return (job.stage === 'done' || job.stage === 'partial') ? 100 : null
          let pct = 0
          for (const r of stageRows(job)) pct += (STAGE_WEIGHTS[r.stage] ?? 0) * r.frac
          return Math.min(99, Math.round(pct * 100))
        }
        // 并发池概览文案：平均进度 + 最慢任务的仓库名。取不到进度的一律不计入平均，
        // 避免一个刚排队的任务把整体读数拉成个位数。
        const poolSummary = (list) => {
          // 排队中的进度恒为 0，算进平均会让「最慢」永远是那个还没开始的仓库，
          // 读数反而失去意义——只统计真正在跑的任务，排队数单独报。
          const running = list.filter((j) => stageOf(j) !== 'queued').map((j) => ({ job: j, p: overallPct(j) })).filter((x) => x.p != null)
          const queuedCount = list.length - running.length
          if (!running.length) return tBound('poolAllQueued').replace('{n}', String(list.length))
          const avg = Math.round(running.reduce((s, x) => s + x.p, 0) / running.length)
          const slowest = running.reduce((m, x) => (x.p < m.p ? x : m))
          const queuedNote = queuedCount > 0 ? ` · ${tBound('poolQueued')} ${queuedCount}` : ''
          return `${avg}% · ${tBound('poolSlowest')} ${repoName(slowest.job.cwd)} ${slowest.p}%${queuedNote}`
        }
        // 吞吐徽标：实时通道显示 tok/s + spark；批量通道显示完成速率（篇/分，EWMA 平滑）+ ETA；
        // 批次尚无完成样本时显示排队/执行时长（batchSubmittedAt 起算）
        const throughputBadge = (job, sparkOf, rateOf) => {
          if (!ACTIVE_STAGES.includes(stageOf(job))) return null
          if (typeof job.tps === 'number' && job.tps > 0) {
            return el('span', { 'data-dscw-p-badge': '', 'data-tone': 'live' },
              `${job.tps >= 100 ? Math.round(job.tps) : job.tps.toFixed(1)} tok/s`,
              el(Spark, { values: sparkOf(job.id) }))
          }
          if (job.batchSubmittedAt) {
            const st = rateOf(job.id)
            const bp = job.batchProgress
            if (st?.rate > 0 && bp && bp.total > bp.completed) {
              const eta = (bp.total - bp.completed) / st.rate
              return el('span', { 'data-dscw-p-badge': '', 'data-tone': 'live' },
                `${st.rate >= 10 ? Math.round(st.rate) : st.rate.toFixed(1)} ${tBound('perMin')}`,
                ` · ${tBound('etaLabel')} ≈ ${eta >= 1 ? `${Math.ceil(eta)} min` : '<1 min'}`)
            }
            return el('span', { 'data-dscw-p-badge': '', 'data-tone': 'live' },
              `${tBound('batchRunLabel')} ${fmtMs(Date.now() - Date.parse(job.batchSubmittedAt))}`)
          }
          return null
        }
        // 用量行：输入为提交时估算，输出为响应实测；超单请求预算的请求数红字提示（按大档装填）
        const usageLine = (job) => {
          const u = job.usage
          if (!u || (!u.inputTok && !u.outputTok)) return null
          const inch = fmtTok(u.inputTok)
          const outch = fmtTok(u.outputTok)
          const bits = []
          if (inch || outch) bits.push(`${inch ? `${tBound('usageIn')} ${inch}` : ''}${inch && outch ? ' / ' : ''}${outch ? `${tBound('usageOut')} ${outch} tok` : ''}`)
          if (u.requests) {
            const ch = u.batchRequests && u.realtimeRequests
              ? ` (${tBound('batchChannel')} ${u.batchRequests} + ${tBound('realtimeChannel')} ${u.realtimeRequests})`
              : u.batchRequests ? ` (${tBound('batchChannel')} ${u.batchRequests})` : ''
            bits.push(`${tBound('reqLabel')} ${u.requests}${ch}`)
          }
          return el('span', { 'data-dscw-p-usage': '' },
            bits.join(' · '),
            u.overTier2 ? el('span', { 'data-warn': '' }, ` · ${u.overTier2} ${tBound('overTierLabel')}`) : null)
        }

        // 引擎日志块：阶段推进、桥请求、stderr、终止原因都在这里。
        // 只渲染内存里最近 40 条——完整文件可能上 MB，面板 2s 轮询不能碰它。
        const engineLogBlock = (job) => {
          const t = tBound
          const entries = Array.isArray(job.nativeLogs) ? job.nativeLogs : []
          if (!entries.length && !job.logError) return null
          const line = (e, i) => {
            const bits = [fmtClock(e.at)]
            if (e.phase) bits.push(`[${e.phase}]`)
            if (e.kind) bits.push(e.kind)
            if (e.detail) bits.push(String(e.detail))
            else if (e.method) bits.push(`${e.method} ${e.path ?? ''} ${e.status ?? ''} ${e.ms ?? ''}ms${e.tools ? `  ${e.tools}` : ''}`)
            else if (e.text) bits.push(String(e.text).slice(0, 200))
            else if (e.message) bits.push(String(e.message).slice(0, 200))
            else if (e.reason) bits.push(String(e.reason))
            return el('div', { key: i, 'data-dscw-p-logline': '' }, bits.join(' '))
          }
          return el('details', { 'data-dscw-p-engine-log': '' },
            el('summary', null, `${t('engineLogLabel')} (${entries.length})`),
            job.logError ? el('div', { 'data-dscw-p-error': '' }, job.logError) : null,
            job.logFile ? el('div', { 'data-dscw-p-meta': '' }, `${t('engineLogFileLabel')}: ${job.logFile}`) : null,
            el('div', null, entries.map(line)))
        }

        // 总览快照缓存挂在面板闭包里：切 tab 不丢数据，组件重挂载也能先渲染上次真实快照。
        let reposSnapshotCache = null
        let reposSnapshotAt = 0

        // 总览标签页：所有工作区 wiki 的状态总览 + 自动更新调度信息（仅在总览激活时轮询 repos 端点）
        function ReposTab({ active = true } = {}) {
          const t = tBound
          const [data, setData] = React.useState(() => reposSnapshotCache)
          const [err, setErr] = React.useState(null)
          const [busyCwd, setBusyCwd] = React.useState(null)
          const [reloadTick, setReloadTick] = React.useState(0)
          const mountedRef = React.useRef(true)
          const activeRef = React.useRef(active)
          activeRef.current = active
          const lastRawRef = React.useRef(reposSnapshotCache ? JSON.stringify(reposSnapshotCache) : '')
          React.useEffect(() => {
            mountedRef.current = true
            return () => { mountedRef.current = false }
          }, [])

          const inFlightRef = React.useRef(false)
          const pull = async () => {
            if (inFlightRef.current || !activeRef.current) return
            inFlightRef.current = true
            try {
              const j = await apiGet(REPOS_PATH)
              if (!mountedRef.current || !activeRef.current) return
              const next = j && typeof j === 'object' ? j : {}
              const raw = JSON.stringify(next)
              if (raw !== lastRawRef.current) {
                lastRawRef.current = raw
                reposSnapshotCache = next
                setData(next)
              }
              reposSnapshotAt = Date.now()
              setErr(next?.refreshError ? String(next.refreshError) : null)
              return next?.stale === true && !next?.refreshError
            } catch (e) {
              if (mountedRef.current) setErr(String(e?.message ?? e))
              return false
            } finally {
              inFlightRef.current = false
            }
          }
          React.useEffect(() => {
            if (!active) return undefined
            let cancelled = false
            let staleTimer = null
            const tickPull = async () => {
              const needFollowUp = await pull()
              if (cancelled || !needFollowUp || staleTimer) return
              staleTimer = setTimeout(() => {
                staleTimer = null
                if (!cancelled && activeRef.current) void tickPull()
              }, 800)
            }
            if (!data || Date.now() - reposSnapshotAt > REPOS_POLL_MS) void tickPull()
            const id = setInterval(() => { void tickPull() }, REPOS_POLL_MS)
            return () => {
              cancelled = true
              clearInterval(id)
              if (staleTimer) clearTimeout(staleTimer)
            }
          }, [active, reloadTick])

          // 排除/取消排除：直接改插件配置 excludePaths（form.mutate，与设置卡保存同链路，
          // 经宿主 configForms 持久化并热生效）；成功后让服务端总览缓存失效并立即重拉
          const [exclBusy, setExclBusy] = React.useState(null)
          const toggleExclude = async (r) => {
            const snap = form?.getSnapshot?.()
            if (!snap || snap.status !== 'ready' || !snap.writable) return
            setExclBusy(r.cwd)
            try {
              const norm = (p) => String(p ?? '').replace(/[\\/]+$/, '').toLowerCase()
              const list = String(snap.value?.excludePaths ?? '').split(/[\n;，,]+/).map((x) => x.trim()).filter(Boolean)
              const has = list.some((p) => norm(p) === norm(r.cwd))
              const next = has ? list.filter((p) => norm(p) !== norm(r.cwd)) : [...list, r.cwd]
              const accepted = await form.mutate([{ op: 'set', path: ['excludePaths'], value: next.join('\n') }], snap.revision)
              if (accepted) {
                await apiPost(CONTROL_PATH, { action: 'refresh' }).catch(() => {})
                if (mountedRef.current) { setErr(null); await pull() }
              }
            } catch (e) {
              if (mountedRef.current) setErr(String(e?.message ?? e))
            }
            if (mountedRef.current) setExclBusy(null)
          }

          // 首次编译确认：只在仓库从没有过任何编译任务时出现（后端按 job 历史判），
          // 用户点下按钮才算同意为它生成 wiki；manual 编译按钮本来就是用户主动动作，
          // 所以第一次点确认之后就走普通编译路径，不会再来一次。
          const confirmCompile = async (cwd) => {
            setBusyCwd(cwd)
            try {
              await apiPost(CONTROL_PATH, { action: 'confirm', cwd })
            } catch (e) {
              if (mountedRef.current) setErr(String(e?.message ?? e))
            }
            if (mountedRef.current) setBusyCwd(null)
          }

          const compile = async (cwd) => {
            setBusyCwd(cwd)
            try {
              await apiPost(CONTROL_PATH, { action: 'compile', cwd })
            } catch (e) {
              if (mountedRef.current) setErr(String(e?.message ?? e))
            }
            if (mountedRef.current) setBusyCwd(null)
          }

          if (!data) {
            if (err) {
              return el('div', { 'data-dscw-repos': '', 'data-state': 'error' },
                el('div', { 'data-dscw-p-error': '', role: 'alert' }, `${t('overviewLoadError')}：${err}`),
                el('button', {
                  type: 'button',
                  'data-dscw-p-retry': '',
                  style: { marginTop: 8, cursor: 'pointer' },
                  onClick: () => setReloadTick((x) => x + 1),
                }, t('retryLabel')),
              )
            }
            return el('div', { 'data-dscw-repos': '', 'data-state': 'loading' },
              el('div', { 'data-dscw-p-meta': '' }, t('loadingLabel')),
              el(Skeleton, { rows: [44, 76, 96, 96] }),
            )
          }

          const sched = data?.scheduler
          const repos = Array.isArray(data?.repos) ? data.repos : []

          try {
            // 总览先回答三个问题，再给清单：
            // 「有多少仓要处理」「现在在跑什么」「谁在排队」——原来的页面直接从调度条跳到
            // 十个仓库的平铺列表，读者得自己数「有变更」才看得出总量，等于没有总览。
            const summary = (() => {
              const total = repos.length
              let stale = 0; let pending = 0; let clean = 0; let busy = 0
              for (const r of repos) {
                // 已排除的仓不参与任何一格的计数：它们既不用编译，也不该算进「干净」，
                // 否则「干净」会把人工排除的仓也算成已完成，读数偏高。
                if (r.excluded) continue
                if (r.needsConfirm) pending += 1
                else if (r.state === 'stale') stale += 1
                else if (r.state === 'clean') clean += 1
                const lj = r.lastJob
                if (lj && !['done', 'partial', 'failed', 'cancelled'].includes(lj.stage)) busy += 1
              }
              return { total, stale, pending, clean, busy }
            })()
            // 待办优先：需要人动手的（待确认 / 有变更）排前面，「干净的」沉底。
            // 平铺按插入序时，刚加入的新仓库会插到中间，每天最该点的几行被推来推去。
            const rankOf = (r) => (r.excluded ? 5 : r.state === 'error' ? 4 : r.needsConfirm ? 0 : r.state === 'stale' ? 1 : r.state === 'clean' ? 3 : 2)
            const sorted = [...repos].sort((a, b) => rankOf(a) - rankOf(b) || Number(Boolean(b.lastJob)) - Number(Boolean(a.lastJob)))
            return el('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 }, 'data-dscw-repos': '', 'data-state': 'ready' },
              err ? el('div', { 'data-dscw-p-refresh-error': '', 'data-dscw-p-empty': '' }, `${t('overviewRefreshError')}（${err}）`) : null,
              // 统计条五格：比一句「扫到 N 仓」更能一眼看出该不该动手。
              // 只报「要处理的」和「在跑的」，「已排除 / 出错」不进格——它们是清单里的个别行，
              // 摆进汇总会让人以为有整批问题。
              el('div', { 'data-dscw-p-stats': '' },
                el('div', { 'data-dscw-p-stat': '', 'data-tone': summary.pending ? 'warn' : 'plain' },
                  el('b', null, String(summary.pending)),
                  el('span', null, t('overviewPending'))),
                el('div', { 'data-dscw-p-stat': '', 'data-tone': summary.stale ? 'warn' : 'plain' },
                  el('b', null, String(summary.stale)),
                  el('span', null, t('overviewStale'))),
                el('div', { 'data-dscw-p-stat': '', 'data-tone': summary.busy ? 'ok' : 'plain' },
                  el('b', null, String(summary.busy)),
                  el('span', null, t('overviewBusy'))),
                el('div', { 'data-dscw-p-stat': '', 'data-tone': 'plain' },
                  el('b', null, String(summary.clean)),
                  el('span', null, t('overviewClean'))),
                el('div', { 'data-dscw-p-stat': '', 'data-tone': 'plain' },
                  el('b', null, String(summary.total)),
                  el('span', null, t('overviewTotal'))),
              ),
              el('div', { 'data-dscw-p-sched': '' },
                el('div', { 'data-dscw-p-row': '' },
                  el('span', null, t('schedTitle')),
                  el(Tag, null, sched ? (sched.enabled ? t('schedOn') : t('schedOff')) : '—'),
                  sched ? `${t('schedEvery')} ${sched.intervalMin} ${t('schedMinutes')}` : null,
                  sched?.scanning ? el('span', { 'data-dscw-p-stage': '', 'data-running': 'true' }, t('schedScanning')) : null,
                ),
                el('div', { 'data-dscw-p-meta': '' },
                  `${t('schedLast')}: ${sched?.lastScan ? new Date(sched.lastScan).toLocaleString() : t('schedNever')}`,
                  sched?.lastError ? ` · ${sched.lastError}` : '',
                ),
                sched?.enabled && sched?.lastScan
                  ? (() => {
                    // 下次扫描 = 上次扫描 + 间隔（60s 心跳有同量级误差，显示为约值）
                    const next = Date.parse(sched.lastScan) + (sched.intervalMin ?? 0) * 60000
                    const remain = next - Date.now()
                    const stats = sched.lastScanRepos != null
                      ? ` · ${t('scannedLabel')} ${sched.lastScanRepos} · ${t('submittedLabel')} ${sched.lastScanSubmitted ?? 0}`
                        + (sched.lastScanNoop ? ` · ${t('noopScanLabel')} ${sched.lastScanNoop}` : '')
                        + (sched.lastScanBusy ? ` · ${t('busyScanLabel')} ${sched.lastScanBusy}` : '')
                        + (sched.lastScanSkipped ? ` · ${t('skippedLabel')} ${sched.lastScanSkipped}` : '')
                        + (sched.lastScanPending ? ` · ${t('pendingLabel')} ${sched.lastScanPending}` : '')
                      : ''
                    return el('div', { 'data-dscw-p-meta': '' },
                      `${t('nextScan')}: ${sched.scanning
                        ? t('schedScanning')
                        : remain > 0
                          ? `${new Date(next).toLocaleTimeString()}（≈ ${fmtDur(remain)}）`
                          : '—'}${stats}`)
                  })()
                  : null,
              ),
              sorted.length
                ? el('div', { 'data-dscw-p-repolist': '' }, sorted.map((r) => {
                  const st = String(r.state ?? 'error')
                  const stState = st === 'clean' ? 'done' : st === 'stale' ? 'stale' : st === 'error' ? 'failed' : 'cancelled'
                  return el('div', { key: r.cwd, 'data-dscw-p-repo': '', 'data-rank': rankOf(r) },
                    el('div', { 'data-dscw-p-row': '' },
                      el('span', { style: { fontWeight: 500 }, title: r.cwd }, repoName(r.cwd)),
                      r.excluded ? el(Tag, null, t('excludedTag')) : null,
                      r.needsConfirm && !r.excluded ? el(Tag, null, t('needConfirmTag')) : null,
                      el('span', { 'data-dscw-p-stage': '', 'data-state': stState }, stateLabel(st)),
                      r.needsConfirm && !r.excluded
                        ? el(Button, {
                          variant: 'ghost', size: 'sm',
                          onClick: () => confirmCompile(r.cwd), disabled: busyCwd === r.cwd,
                        }, t('confirmCompile'))
                        : null,
                      st === 'stale' && !r.needsConfirm
                        ? el(Button, {
                          variant: 'ghost', size: 'sm',
                          onClick: () => compile(r.cwd), disabled: busyCwd === r.cwd,
                        }, t('compileNow'))
                        : null,
                      el(Button, {
                        variant: 'ghost', size: 'sm',
                        disabled: exclBusy === r.cwd,
                        onClick: () => toggleExclude(r),
                      }, r.excluded ? t('unexcludeRepo') : t('excludeRepo')),
                    ),
                    (() => {
                      const lj = r.lastJob
                      // partial 也是终态（不再推进），否则会把已结束的任务当成「在跑」继续显示进度条
                      const ljActive = lj && !['done', 'partial', 'failed', 'cancelled'].includes(lj.stage)
                      const tl = ljActive && Array.isArray(lj.taskList) ? lj.taskList : []
                      const tlDone = tl.filter((x) => x.state === 'done').length
                      const barDone = ljActive && lj.batchProgress ? lj.batchProgress.completed : tlDone
                      const barTotal = ljActive && lj.batchProgress ? Math.max(lj.batchProgress.total, tl.length) : tl.length
                      const parts = []
                      if (st === 'stale') parts.push(`${t('stateStale')} ${r.staleArticles ?? 0} ${t('unitArticle')} · ${t('changedLabel')} ${r.changedFiles ?? 0}`)
                      if (r.articleCount) parts.push(`${r.articleCount} ${t('unitArticle')}`)
                      if (lj) {
                        // cw status=clean（committed 已对齐）但还有排队中的增量任务时，不能并排出
                        // 「最新」与「增量 · 排队中 · 自动」——那正是用户看不懂的「明明最新还更新」。
                        // 排队任务放行前会再核对一次无源码变化并自动跳过。
                        if (ljActive && st === 'clean' && lj.stage === 'queued') {
                          parts.push(t('cleanQueuedHint'))
                        } else {
                          parts.push(`${kindLabelOf(t, lj.kind)} · ${stageLabel(lj.stage)}${lj.auto ? ` · ${t('autoTag')}` : ''}`)
                        }
                        if (!ljActive && lj.finishedAt) parts.push(`${t('lastCompile')} ${fmtAgo(lj.finishedAt)}`)
                      }
                      if (ljActive && lj.batchProgress) parts.push(`${t('batchLabel')} ${lj.batchProgress.completed}/${lj.batchProgress.total}`)
                      if (ljActive && lj.tps) parts.push(`tps ${lj.tps}`)
                      return el(React.Fragment, null,
                        r.needsConfirm && !r.excluded
                          ? el('div', { 'data-dscw-p-meta': '' }, t('confirmHint'))
                          : null,
                        parts.length ? el('div', { 'data-dscw-p-meta': '' }, parts.join(' · ')) : null,
                        barTotal > 0 ? progressBar(barDone, barTotal) : null,
                      )
                    })(),
                  )
                }))
                : el('div', { 'data-dscw-p-empty': '' },
                  el('strong', null, t('emptyReposTitle')),
                  el('span', null, t('reposEmpty'))),
            )
          } catch (e) {
            return el('div', { 'data-dscw-p-empty': '' }, `Repos error: ${String(e?.stack ?? e)}`)
          }
        }

        function CodewikiPanel() {
          const t = tBound
          const [jobs, setJobs] = React.useState(null) // null = 尚未拿到首轮
          const [err, setErr] = React.useState(null)
          const [busyId, setBusyId] = React.useState(null)
          const [tab, setTab] = React.useState('overview')
          const [copiedPath, setCopiedPath] = React.useState(null)
          // 面板侧采样（2s 轮询差分）：tps 滚动窗口画 spark；批量完成速率 EWMA 算吞吐与 ETA
          const sparkRef = React.useRef(new Map()) // jobId -> number[]
          const batchRateRef = React.useRef(new Map()) // jobId -> { at, completed, rate }
          const jobsRawRef = React.useRef('')
          const sparkOf = (id) => sparkRef.current.get(id) ?? []
          const rateOf = (id) => batchRateRef.current.get(id) ?? null

          React.useEffect(() => {
            // 只在「任务」标签页拉 /jobs：总览页用 /repos（自带 lastJob/batchProgress），
            // 设置页不展示任务——此前三个标签页共享一个常驻 2s 全量轮询，白耗请求与渲染。
            if (tab !== 'tasks') return undefined
            let alive = true
            let inFlight = false
            const pull = async () => {
              if (inFlight) return // 上次请求未回包（服务卡顿）时不重叠拉取
              inFlight = true
              try {
                const data = await apiGet(JOBS_PATH)
                if (!alive) return
                const arr = Array.isArray(data.jobs) ? data.jobs : []
                const now = Date.now()
                for (const j of arr) {
                  if (typeof j.tps === 'number' && j.tps > 0) {
                    const h = sparkRef.current.get(j.id) ?? []
                    h.push(j.tps)
                    if (h.length > 30) h.shift()
                    sparkRef.current.set(j.id, h)
                  }
                  const b = j.batchProgress
                  if (j.batchSubmittedAt && b && typeof b.completed === 'number') {
                    const prev = batchRateRef.current.get(j.id)
                    if (!prev) batchRateRef.current.set(j.id, { at: now, completed: b.completed, rate: null })
                    else if (b.completed > prev.completed && now > prev.at) {
                      const inst = (b.completed - prev.completed) / ((now - prev.at) / 60000)
                      const rate = prev.rate == null ? inst : prev.rate * 0.6 + inst * 0.4
                      batchRateRef.current.set(j.id, { at: now, completed: b.completed, rate })
                    } else batchRateRef.current.set(j.id, { ...prev, completed: b.completed })
                  } else batchRateRef.current.delete(j.id)
                }
                // 内容未变不 setJobs：避免空闲期每 2s 因新数组引用强制重渲染整棵任务树。
                const raw = JSON.stringify(arr)
                if (raw !== jobsRawRef.current || arr.some((j) => j && j.stage && !['done', 'failed', 'cancelled', 'partial'].includes(j.stage))) {
                  jobsRawRef.current = raw
                  setJobs(arr)
                }
                setErr(null)
              } catch (e) {
                if (alive) setErr(String(e?.message ?? e))
              } finally {
                inFlight = false
              }
            }
            pull()
            const id = setInterval(pull, POLL_MS)
            return () => { alive = false; clearInterval(id) }
          }, [tab])

          // 卸载后不再 setState（轮询 fetch 可能晚于组件卸载回包）
          const mountedRef = React.useRef(true)
          React.useEffect(() => () => { mountedRef.current = false }, [])
          const cancel = async (jobId) => {
            setBusyId(jobId)
            try {
              await apiPost(CONTROL_PATH, { action: 'cancel', jobId })
            } catch (e) {
              if (mountedRef.current) setErr(String(e?.message ?? e))
            }
            if (mountedRef.current) setBusyId(null)
          }
          const copyPath = async (p) => {
            try {
              await navigator.clipboard.writeText(p)
              setCopiedPath(p)
              setTimeout(() => { setCopiedPath((cur) => (cur === p ? null : cur)) }, 1500)
            } catch { /* 剪贴板权限拒绝时静默 */ }
          }

          const kindLabel = (kind) => (t(`kind${kind.charAt(0).toUpperCase()}${kind.slice(1)}`))

          const isActive = (job) => ACTIVE_STAGES.includes(stageOf(job))

          // 按工作区（cwd）分组；保持首次出现顺序，组内最新在前（服务历史折叠区）
          const groups = []
          const byCwd = new Map()
          for (const job of jobs ?? []) {
            let g = byCwd.get(job.cwd)
            if (!g) { g = []; byCwd.set(job.cwd, g); groups.push({ cwd: job.cwd, jobs: g }) }
            g.unshift(job)
          }

          // 进行中任务全部展开（并发上限 3，同时跑多个是常态）；没有进行中的时候
          // 只留最近更新的一个当门面，其余收进「历史任务」折叠区。
          // 按创建时间排：进行中的任务 updatedAt 每 10s 心跳/每帧进度都在刷新，
          // 用 updatedAt 排序会让多个并行任务随各自最后刷新时间互相换位、上下跳动。
          const byCreated = (a, b) => String(a.createdAt ?? a.updatedAt ?? '').localeCompare(String(b.createdAt ?? b.updatedAt ?? '')) || String(a.id ?? '').localeCompare(String(b.id ?? ''))
          const byUpdated = (a, b) => String(b.updatedAt ?? b.createdAt ?? '').localeCompare(String(a.updatedAt ?? a.createdAt ?? ''))
          const all = jobs ?? []
          const actives = all.filter(isActive).sort(byCreated)
          const shown = actives.length ? actives : (all.length ? [[...all].sort(byUpdated)[0]].flat() : [])
          const rest = all.filter((j) => !shown.includes(j))
          const hasRunning = actives.length > 0

          const jobCard = (job, showCwd = false) => {
            const active = isActive(job)
            const arts = Array.isArray(job.articles) ? job.articles : []
            const okCount = arts.filter((a) => a.ok).length
            const taskList = Array.isArray(job.taskList) ? job.taskList : []
            const total = taskList.length || arts.length
            const meta = []
            if (total) meta.push(`${t('writtenLabel')} ${okCount}/${total} ${t('unitArticle')}`)
            else if (typeof job.writtenCount === 'number' && !(active && isWritingArticles(job))) meta.push(`${t('writtenLabel')} ${job.writtenCount} ${t('unitArticle')}`)
            if (job.failedCount) meta.push(`${t('failedLabel')} ${job.failedCount}`)
            // 原生通道（阶段 4）：步骤条是粗粒度六步，引擎自报的是八段契约——粒度不同，
            // 所以真实引擎阶段另起一项显示，不能拿它去改步骤条的序号（那会让旧任务错位）。
            if (job.channel === 'native') {
              const ns = nativeStageName(job.nativeStage)
              const selfPct = nativeSelfPct(job)
              if (active && ns) meta.push(isWritingArticles(job)
                ? `${t('nativeStageLabel')} ${ns}（${articlesCountText(job, t)}）${job.nativeDetail ? ` · ${job.nativeDetail}` : ''}`
                : `${t('nativeStageLabel')} ${ns}${selfPct != null ? ` ${selfPct}%` : ''}`)
              const nr = job.nativeResult
              if (!active && nr?.gate?.outcome) meta.push(`${t('gateLabel')} ${nr.gate.outcome}`)
              if (!active && nr?.apply?.outcome) meta.push(`${t('applyLabel')} ${nr.apply.outcome}`)
            }
            const blockers = Array.isArray(job.blockers) ? job.blockers : []
            if (active && job.batchProgress) meta.push(`${t('batchLabel')} ${job.batchProgress.completed}/${job.batchProgress.total}`)
            // 已用时拆「排队 / 执行」：排队时长来自 stageTimings.queued（正在排队时实时算），
            // 执行 = 总时长 − 排队。不再让 2 小时排队被看成「编译跑了 2 小时」。
            const elapsedSplit = (j, endNow) => {
              const q = j.stageTimings?.queued ?? (j.stage === 'queued' ? endNow - Date.parse(j.createdAt) : 0)
              const total = (j.finishedAt ? Date.parse(j.finishedAt) : endNow) - Date.parse(j.createdAt)
              return { q: Math.max(0, q), run: Math.max(0, total - Math.max(0, q)) }
            }
            if (active && job.createdAt) {
              const { q, run } = elapsedSplit(job, Date.now())
              if (job.stage === 'queued') meta.push(`${t('elapsedLabel')} ${fmtMs(q)}（${t('queueWaitLabel')}）`)
              else meta.push(`${t('elapsedLabel')} ${fmtMs(q + run)}（${t('queueWaitLabel')} ${fmtMs(q)} · ${t('runTimeLabel')} ${fmtMs(run)}）`)
            } else if (job.finishedAt && job.createdAt) {
              const { q, run } = elapsedSplit(job, Date.now())
              meta.push(`${t('totalTimeLabel')} ${fmtMs(q + run)}（${t('queueWaitLabel')} ${fmtMs(q)} · ${t('runTimeLabel')} ${fmtMs(run)}）`)
            }
            // 自动提交结果：成功显示短 sha，无改动/失败各一句。
            // 失败原因（可能是 git stderr 摘录，几十字）放进任务行 title，
            // 不塞进 meta——否则一行 meta 被原因撑爆，把阶段/用时挤出可视区。
            let acTitle = null
            if (!active && job.autoCommit) {
              const ac = job.autoCommit
              if (ac.committed) meta.push(`${t('autoCommitOk')} ${ac.sha ?? ''}${ac.branch ? ` · ${ac.branch}` : ''}`.trim())
              else if (ac.noChanges) meta.push(t('autoCommitNone'))
              else {
                meta.push(t('autoCommitPending'))
                if (ac.reason) acTitle = `${t('autoCommitPending')}：${ac.reason}`
              }
            }
            // 完整性终态：partial 表示「写成了部分文章，但有变化没被消化」，
            // 把首个阻塞原因直接放进任务行——只说「部分完成」而不说为什么等于没说。
            // 阻塞原因是几十字的中文句子，塞进 meta 会撑爆一行，所以放 title 悬停看。
            let blockTitle = null
            if (!active && job.stage === 'partial' && blockers.length) {
              meta.push(`未消化 ${job.blockerCount ?? blockers.length} 项`)
              blockTitle = blockers.slice(0, 3).map((b) => String(b.detail ?? b.kind)).join('；')
            }
            const jobTitle = [acTitle, blockTitle].filter(Boolean).join('\n') || undefined
            const pct = overallPct(job)
            const curStep = stageOf(job)
            const ns = job.channel === 'native' && active ? nativeStageName(job.nativeStage) : null
            const liveMs = active && job.stageStartedAt ? Date.now() - Date.parse(job.stageStartedAt) : null
            // 备注只常显最新一条，历史进折叠；折叠里排除这一条，避免同一句话出现两次。
            const noteList = Array.isArray(job.notes) ? job.notes : []
            const lastNote = noteList.length ? String(noteList[noteList.length - 1]) : null
            const activityNotes = noteList.slice(0, -1)
            const headMeta = []
            if (active) headMeta.push(`${stepName(curStep)}${liveMs != null ? ` ${fmtMs(liveMs)}` : ''}`)
            if (ns) headMeta.push(isWritingArticles(job)
              ? articlesCountText(job, t)
              : `${ns}${nativeSelfPct(job) != null ? ` ${nativeSelfPct(job)}%` : ''}`)
            return el('div', {
              key: job.id, 'data-dscw-p-job': '',
              'data-active': active ? 'true' : null,
              'data-tone': job.stage,
              title: jobTitle,
            },
              el('div', { 'data-dscw-p-row': '' },
                el(Tag, null, kindLabel(job.kind)),
                // 进行中的卡片在顶部独立成区、没有分组头标目录，所以自己报一次归属；
                // 历史卡在分组头里已经有目录名，不重复。
                showCwd && job.cwd
                  ? el('span', { 'data-dscw-p-cwd': '', title: job.cwd }, repoName(job.cwd))
                  : null,
                el('span', {
                  'data-dscw-p-stage': '', 'data-state': job.stage,
                  'data-running': active ? 'true' : null,
                }, stageLabel(job.stage)),
                el('div', { 'data-dscw-p-actions': '' },
                  throughputBadge(job, sparkOf, rateOf),
                  active
                    ? el(Button, {
                      variant: 'ghost', size: 'sm',
                      onClick: () => cancel(job.id),
                      disabled: busyId === job.id || job.cancelRequested === true,
                    }, job.cancelRequested === true ? t('cancelRequestedLabel') : t('cancelJob'))
                    : null),
              ),
              // 进度一行放完：大数字 · 进度条 · 当前阶段说明。早先数字块和进度条各占一行，
              // 加上七行轨道，一张卡能吃掉半屏——信息量没变，高度翻了四倍。
              // 只有一条进度条：分段带就是它。段宽=该阶段时间占比，色相=阶段身份。
              // 阶段身份用颜色表达，完成度用填充宽度表达，互不抢占同一通道。
              // 失败/取消的任务总进度是 null，但「时间花在哪一步」恰恰是它们最该看的，
              // 所以这一行在 pct 为 null 时只要还有耗时数据就照画，只是不报百分比数字。
              (pct == null && !(!active && hasTimings(job)))
                ? null
                : el('div', { 'data-dscw-p-progress': '' },
                  pct == null
                    ? null
                    : el('div', { 'data-dscw-p-pct': '' }, String(pct), el('span', { 'data-unit': '' }, '%')),
                  // 一条条子的两种画法：有分段信息就用分段带，老任务（没有 stageTimings、
                  // 也没进到可计时的阶段）退回纯色填充，免得整行空着。
                  (active && hasLiveSegments(job)) || (!active && hasTimings(job))
                    ? stageSegments(job, active)
                    : el('div', { 'data-dscw-p-bar': '', 'data-tone': job.stage },
                      el('div', { 'data-dscw-p-barfill': '', style: { width: `${pct ?? 0}%` } })),
                  headMeta.length
                    ? el('span', { 'data-dscw-p-pctmeta': '' }, headMeta.join(' · '))
                    : null),
              // 图例解释分段带上的颜色与读数：进行中读百分比，终态读耗时。
              (active && hasLiveSegments(job)) || (!active && hasTimings(job))
                ? stageLegend(job, active)
                : null,
              // 次要信息压成一条流水线：数字、用量、最新一条备注合成一行，放不下就换行。
              // 各占一行时，光这些「补充说明」就能吃掉 80px，而它们没有一条比进度更该先看。
              (meta.length || job.usage || lastNote)
                ? el('div', { 'data-dscw-p-subline': '' },
                  meta.length ? el('span', null, meta.join(' · ')) : null,
                  usageLine(job),
                  lastNote
                    ? el('span', { 'data-dscw-p-note': '', title: lastNote }, lastNote)
                    : null)
                : null,
              // 排队可见性：在等谁（正在跑的 + 排在前面的 queued），服务端 jobs 端点注入
              job.stage === 'queued' && Array.isArray(job.queueAhead) && job.queueAhead.length
                ? el('div', { 'data-dscw-p-queueahead': '' },
                  `${t('queueAheadLabel')}：${job.queueAhead.join(' → ')}`)
                : null,
              // 逐篇清单与活动流都收进折叠：几十篇文章平铺就是几十行，它们要看但不该常驻。
              // 活动流排除最后一条——它已经在上面那行显示过了，重复列一遍等于白占一行。
              activityNotes.length
                ? el('details', { 'data-dscw-p-activity': '' },
                  // 计数用实际展开的条数：折叠里少了一条（最新那条已在上面常显），
                  // 写总数会让「点开数了少一条」变成疑点。
                  el('summary', { title: t('activityHint') }, `${t('activityLabel')} (${activityNotes.length}/${job.notes.length})`),
                  el('div', { 'data-body': '' },
                    activityNotes.map((n, i) => {
                      // 每条活动拆成「状态点 + 阶段标签 + 正文」三件：整段文字堆在一起时，
                      // 「哪条是警告、属于哪个阶段、先后顺序如何」全得逐字读才看得出来。
                      const row = activityRow(n)
                      return el('div', { key: i, 'data-dscw-p-actrow': '', 'data-tone': row.tone },
                        el('span', { 'data-dot': '' }),
                        row.stage ? el('span', { 'data-stage': '' }, row.stage) : null,
                        el('span', { 'data-text': '' }, row.text))
                    })))
                : null,
              // 引擎日志：此前 job.nativeLogs 既不进 jobSummary 也不渲染，
              // 一次 99 分钟的编译在界面上完全不可解释。这里给出「最近 40 条」的
              // 可展开视图，完整 NDJSON 引导到端点，避免把面板轮询变成大文件下载。
              engineLogBlock(job),
              job.error ? el('div', { 'data-dscw-p-error': '' }, job.error) : null,
              active && taskList.length
                ? el('details', { 'data-dscw-p-tasklist': '' },
                  el('summary', null, `${t('taskListLabel')} (${okCount}/${total})`),
                  el('div', { 'data-body': '' },
                    taskList.map((x) => el('div', { key: x.name, 'data-dscw-p-task': '', 'data-state': x.state },
                      el('span', { 'data-mark': '' }, x.state === 'done' ? '✓' : x.state === 'failed' ? '✗' : '·'),
                      el('span', null, x.name)))))
                : null,
              job.wikiPath
                ? el('div', { 'data-dscw-p-meta': '', style: { display: 'flex', alignItems: 'center', gap: 6 } },
                  el('span', {
                    style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                    title: job.wikiPath,
                  }, `${t('wikiAt')}${job.wikiPath}`),
                  el(Button, { variant: 'ghost', size: 'sm', onClick: () => copyPath(job.wikiPath) },
                    copiedPath === job.wikiPath ? t('copiedLabel') : t('copyPath')))
                : null,
            )
          }

          try {
            return el('div', { 'data-dscw-p-page': '' },
              el(React.Fragment, null,
              el('div', { 'data-dscw-p-head': '' },
                el('h3', null, t('panelTitle')),
                (jobs ?? []).filter(isActive).length
                  ? el(Tag, null, `${(jobs ?? []).filter(isActive).length} ${t('runningCount')}`)
                  : null,
              ),
              el('div', { 'data-dscw-p-tabs': '' },
                [['overview', t('tabOverview')], ['tasks', t('tabTasks')], ['settings', t('tabSettings')]].map(([id, label]) =>
                  el('button', {
                    key: id, 'data-dscw-p-tab': '',
                    'data-on': tab === id ? 'true' : null,
                    onClick: () => setTab(id),
                  }, label)),
              ),
              // 总览页常驻挂载、非激活时仅隐藏 DOM 且暂停轮询：切去「任务」再切回来
              // 不再销毁组件清空 data 导致的全 0 假空态与闪烁。
              el('div', { style: { display: tab === 'overview' ? 'block' : 'none' } },
                el(ReposTab, { active: tab === 'overview' })),
              tab === 'settings' ? el('div', { 'data-dscw-p-settings': '' }, el(CodewikiCard)) : null,
              tab === 'tasks'
                ? (err ? el('div', { 'data-dscw-p-empty': '' }, err)
                  : jobs === null
                    ? el(Skeleton)
                    : !all.length
                      ? el('div', { 'data-dscw-p-empty': '' },
                        el('strong', null, t('emptyTasksTitle')),
                        el('span', null, t('panelEmpty')))
                      : el(React.Fragment, null,
                        hasRunning
                          ? el(React.Fragment, null,
                            el('div', { 'data-dscw-p-seclabel': '' },
                              el('span', null, `${t('runningLabel')} (${actives.length})`),
                              // 并发总览：多个任务同时跑时，逐个看卡片拼不出整体节奏。
                              // 这里给平均进度与最慢的那个，一眼判断「是不是有任务在拖后腿」。
                              actives.length > 1
                                ? el('span', { 'data-dscw-p-pool': '', title: t('poolHint') }, poolSummary(actives))
                                : null),
                            el('div', { 'data-dscw-p-jobs': '' }, actives.map((j) => jobCard(j, true))))
                          : (shown.length ? jobCard(shown[0], true) : null),
                        rest.length
                          ? el('details', { 'data-dscw-p-history': '' },
                            el('summary', null, `${t('historyLabel')} (${rest.length})`),
                            el('div', { 'data-dscw-p-groups': '' },
                              groups.map((g) => {
                                const gj = g.jobs.filter((j) => !shown.includes(j))
                                if (!gj.length) return null
                                // 一个仓库一个折叠：并发跑多个仓库时，历史区最长的就是同一仓库的
                                // 几十轮，平铺会把别的仓库彻底挤出视野。默认收起，展开才看每一轮。
                                return el('details', { key: g.cwd, 'data-dscw-p-repofold': '', title: g.cwd },
                                  el('summary', null,
                                    el('span', null, repoName(g.cwd)),
                                    el('span', { 'data-count': '' }, String(gj.length))),
                                  el('div', { 'data-body': '' }, gj.map((j) => jobCard(j))))
                              })))
                          : null,
                      ))
                : null,
                ),
            )
          } catch (e) {
            // 渲染构建期异常直接显形，避免整块白屏无从排查
            return el('div', { 'data-dscw-p-page': '' },
              el('div', { 'data-dscw-p-empty': '' }, `Panel error: ${String(e?.stack ?? e)}`))
          }
        }

        function PanelIcon(props) {
          const size = (props && props.size) || 16
          return el('svg', {
            viewBox: '0 0 16 16', width: size, height: size,
            fill: 'none', stroke: 'currentColor', strokeWidth: 1.3,
            strokeLinecap: 'round', strokeLinejoin: 'round',
          },
            // 摊开的书：wiki 页
            el('path', { d: 'M2 3.2h4.4c.9 0 1.6.7 1.6 1.6v8c0-.9-.7-1.6-1.6-1.6H2z' }),
            el('path', { d: 'M14 3.2H9.6c-.9 0-1.6.7-1.6 1.6v8c0-.9.7-1.6 1.6-1.6H14z' }),
          )
        }
      },
    }
  },
})
