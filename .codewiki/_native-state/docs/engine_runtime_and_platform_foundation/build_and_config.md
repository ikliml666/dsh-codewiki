# 构建与配置（build_and_config）

本页说明 `dsh-codewiki` 的**打包形态**、**插件装载与配置注入机制**、以及**原生引擎运行环境的构建方式**。它只涉及三个文件：

| 文件 | 角色 | 一句话 |
|------|------|--------|
| `package.json` | 包清单（manifest） | 声明包身份、导出面、发布文件白名单、`engines` 门槛，以及 `dsh` 扩展字段（客户端半边 + bundle 补丁指针） |
| `cordis.patch.yml` | bundle 补丁（config） | 随包携带的插件装载条目，由宿主在启动时自动合并进 profile；同时是配置键的**人读文档** |
| `tools/fsoft-engine/setup-env.sh` | 环境构建脚本（script） | 在插件仓库**之外**造一个依赖闭合的 FSoft Python venv，供原生引擎通道使用 |

三者共同构成「插件怎么被装上、被配成什么样、依赖环境怎么被造出来」这一层；运行期行为（`runEngine`、`doctor`、`engine-lock.json`、进程树终止等）由 [engine_runtime](engine_runtime.md) 及其子页负责，本页只在必要处引用。

---

## 1. 模块定位

`build_and_config` 是**平台适配层**，不含业务逻辑。它的全部职责是回答三个问题：

1. **宿主如何发现并装载插件？** —— `package.json` 的 `main` / `exports` / `dsh.client` / `dsh.bundle` 四个字段。
2. **用户在 profile 里写的配置如何到达运行期？** —— `cordis.patch.yml` 的 insert 条目 + 同 id 覆盖语义 + `index.js` 的 `Config` schema + `liveConfig()` 归一化。
3. **原生引擎的 Python 环境如何被可信地复现？** —— `setup-env.sh` 的「按冻结快照落盘 + `pip check` 反向验收 + import 冒烟」三步流水。

这一层做错的典型表现是**静默不生效**：插件装上了但配置被默认值覆盖、开关看起来打开了却一路走旧路径、环境不闭合却伪装成「引擎坏了」。因此三个文件里大量注释都在解释「为什么不能用更省事的写法」。

```mermaid
flowchart TB
  subgraph PKG["打包层"]
    PJ["package.json<br/>exports / files / engines / dsh"]
    PATCH["cordis.patch.yml<br/>insert 条目 + 配置键文档"]
  end
  subgraph HOST["宿主 dsh"]
    BUNDLE["bundle 装载器<br/>启动时合并 patch"]
    SCHEMA["Config schema<br/>index.js 的 z.object"]
    PROFILE["profile 的<br/>cordis.patch.yml"]
  end
  subgraph ENV["环境构建"]
    SETUP["tools/fsoft-engine/setup-env.sh"]
    LOCKED["locked-requirements.txt"]
    CONST["constraints.txt"]
    VENV["独立 venv<br/>pip check 闭合"]
  end
  PATCH --> BUNDLE
  PJ --> BUNDLE
  PROFILE --> BUNDLE
  BUNDLE --> SCHEMA
  SCHEMA --> RUNTIME["liveConfig() → 运行期参数"]
  SETUP --> LOCKED
  SETUP --> CONST
  SETUP --> VENV
  VENV --> RUNTIME
  RUNTIME --> ENGINE["原生引擎通道<br/>见 engine_runtime"]
```

---

## 2. `package.json`：包清单与装载契约

### 2.1 身份与导出面

```json
"name": "@ikliml666/dsh-codewiki",
"version": "0.20.6",
"type": "module",
"main": "index.js",
"exports": { ".": "./index.js", "./client": "./client.js" }
```

- `type: "module"` —— 全仓库 ESM，`lib/` 下的模块一律用 `import`。
- `main` 指向服务端半边 `index.js`（cordis 插件入口，导出 `name`、`Config`、`apply`）。
- `exports["./client"]` 指向浏览器半边 `client.js`，由宿主按 `dsh.client.platform` 自动送进前端。

### 2.2 `dsh` 扩展字段：两个半边的激活方式

```json
"dsh": {
  "client": { "platform": "web" },
  "bundle": { "patch": "./cordis.patch.yml" }
}
```

| 字段 | 作用 | 缺了会怎样 |
|------|------|-----------|
| `dsh.client.platform: "web"` | 告诉宿主「本包有客户端半边，目标是 web」 | `client.js` 不会进浏览器，面板与设置页不出现 |
| `dsh.bundle.patch` | 指向随包携带的 patch 文件，宿主启动时自动合并进 profile | 用户必须在 profile 里手写 `insert` 条目才能装载 |

这两个字段都**只在进程启动时被读取一次**，因此装完插件必须重启 dsh —— 这一点在 `cordis.patch.yml` 头部注释与 README「安装」章节里重复强调，因为「装了没反应」是本插件最常见的安装期故障。

### 2.3 发布文件白名单 `files`

```json
"files": [
  "index.js", "client.js", "cordis.patch.yml",
  "lib", "!lib/**/__pycache__",
  "bin/cw.exe", "bin/cw",
  "docs",
  "tools/fsoft-engine/setup-env.sh",
  "tools/fsoft-engine/constraints.txt",
  "tools/fsoft-engine/locked-requirements.txt",
  "LICENSE", "README.md", "CHANGELOG.md", "CodeWiki.md"
]
```

白名单里有三处是**故意**的：

1. **`!lib/**/__pycache__`** —— `lib/engine/python/` 下的 `.py` 是随包分发的入口与补丁层，运行时会产生 `__pycache__`，不能进包（平台相关、体积无意义）。
2. **`tools/fsoft-engine/` 只挑三个文件** —— `setup-env.sh` 与两份清单是用户自建 venv 的唯一依据，必须随包；同目录的 `probe-*.py`、`fixtures/`、`test-vendored-analyzers.py` 属于验证工具（见 [fsoft_engine_probes](../engine_validation_and_diagnostics/fsoft_engine_probes.md)），不随包。
3. **`bin/cw.exe` / `bin/cw` 兜底** —— vendored Rust CLI，免去用户在 Windows 上装 Rust 工具链；`binaryPath` 留空且 PATH 里没有 `cw` 时的最后一级回退。

另外 `docs`（本仓库自己的 wiki 产物）与根 `CodeWiki.md` 也在白名单里，它们随包分发以便离线阅读；`LICENSE` / `README.md` / `CHANGELOG.md` 是标准的发布元数据。

### 2.4 `engines` 门槛

```json
"engines": { "node": ">=24.9.0", "dsh": ">=0.2.0-rc.0" }
```

`engines.dsh` **刻意不写上界**：写死上界会让插件在新宿主的 bundle 层被整条跳过——表现为「升级宿主后插件消失」，而错误信息指向包元数据，极难归因。

### 2.5 运行时依赖

```json
"dependencies": { "@deepseek-ai/schemastery": "^3.18.4" }
```

`package.json` 里只声明了 `schemastery`（`Config` schema 用）。其余 `@deepseek-ai/*` 包——`dsh-llm`、`dsh-client-ui-primitives`——是宿主的**注入服务**，通过 cordis 注入拿到，不写进 `dependencies`，避免与宿主版本打架。这条边界在 README「依赖解析」里有明确表述：工具、子代理、`systemPrompt`、`webServer`、`agents`、`llm` 全部走注入。

```mermaid
flowchart LR
  subgraph DECL["package.json 声明"]
    SCH["@deepseek-ai/schemastery"]
  end
  subgraph INJECT["cordis 注入（不声明）"]
    LLM["llm 服务"]
    TOOLS["tools 服务"]
    WS["webServer 服务"]
    WREG["workspaceRegistry 服务"]
  end
  SCH --> CFG["Config schema"]
  LLM --> BRIDGE["模型桥<br/>见 engine_llm_bridges"]
  TOOLS --> TOOLDEF["四个工具定义"]
  WS --> PANEL["侧边栏面板"]
  WREG --> SCHED["自动调度的工作区过滤"]
```

---

## 3. `cordis.patch.yml`：装载条目与配置文档

### 3.1 文件形态

整个文件只有一个顶层块：

```yaml
- insert:
    - id: codewiki
      name: "@ikliml666/dsh-codewiki"
      config: {}
```

- **`id` 固定为 `codewiki`**，两种安装方式（bundle 依赖 / `file:///` 直挂）必须保持一致，否则同 id 覆盖条目对不上。
- **`name` 必须是裸 npm 包名**，不能带 `/dsh` 之类子路径——client 半边的激活扫描只认裸包名行。这条限制写在文件注释里，是本文件最容易踩的坑。
- **`config: {}` 是刻意的空对象**：默认值不在 patch 里重复声明，全部由 `index.js` 的 `Config` schema 提供。这样默认值只有一处定义，升级插件时不会出现「patch 里的旧默认值把新默认值压住」。

### 3.2 两种安装形态

```mermaid
flowchart TB
  START["用户要装 dsh-codewiki"] --> Q{"要改插件源码调试吗"}
  Q -->|"否"| A["装法 A：bundle 依赖<br/>profile package.json<br/>dependencies += link:本仓库<br/>dsh.profile.bundles += 本包"]
  Q -->|"是"| B["装法 B：file:/// 直挂<br/>profile cordis.patch.yml 手写 insert<br/>name: file:///.../index.js"]
  A --> A1["pnpm install 建立 link"]
  A1 --> A2["patch 由宿主自动合并<br/>profile 里不用写 codewiki 条目"]
  B --> B1["URL 中空格写 %20"]
  B1 --> B2["必须关闭 bundles 里的本包<br/>否则同 id 出现两条 insert"]
  A2 --> R["重启 dsh"]
  B2 --> R
```

装法 A 与装法 B **不能同时启用**：两者都会产生 `id: codewiki` 的 insert 条目，同 id 两条 insert 是未定义行为。

### 3.3 覆盖语义：整对象替换，不是深合并

要改配置，在 profile 自己的 `cordis.patch.yml` 里写**同 id 覆盖条目**（不是 `insert`）：

```yaml
- id: codewiki
  config:
    batchModel: glm-5.3-flash
    maxConcurrency: 3
```

覆盖条目的 `config` 是**整对象替换**：没写的键回落到 `Config` 默认值，**不会**与 bundle 层的 `config: {}` 深合并。这条语义直接决定了下一节的风险——写漏一个键不会报错，只会静默回到默认。

### 3.4 废弃配置键检测

因为 `schemastery` 对未知键**既不报错也不清理**，`liveConfig()` 只读认识的键，设置页表单也只投影当前 schema 字段——升级插件时被删除/改名的旧键会留在用户的 patch 里变成死数据，用户视角就是「我调过的参数被默认值覆盖了」。

`index.js` 在 `apply()` 开头做一次一次性检测（`retiredConfigKeys` / `warnRetiredConfigKeys`）：

```mermaid
sequenceDiagram
  participant H as 宿主 dsh
  participant A as apply(ctx, config)
  participant S as Config.dict
  participant L as ctx.logger
  H->>A: 启动 / 重载
  A->>S: 取已知键集合
  A->>A: raw 键集 减去 已知键集
  alt 存在未知键
    A->>L: warn 列出键名 + 清理位置 + 恢复路径
  else 全部已知
    A->>A: 静默通过
  end
```

这条诊断把「设置悄悄回到默认」从不可观测变成显式日志，是配置层唯一主动告警的路径。

---

## 4. 配置键全景

配置命名空间为 `codewiki`，schema 定义在 `index.js` 的 `Config`（`z.object`）。**所有键都是 `.volatile()`**，即改完即生效、无需重启（`cordis.patch.yml` 里手改与设置页保存等价）。

> **`cordis.patch.yml` 的键列表已落后于 `Config`**。patch 注释列出 15 个键（`binaryPath`、`batchProvider`、`batchModel`、`batchReasoningEffort`、`maxConcurrency`、`moduleConcurrency`、`serialProjects`、`articleLanguage`、`updateReminder`、`autoCommit`、`techdocs`、`nativeEngine`、`nativeEnginePython`、`nativeEngineEntry`、`nativeEngineTimeoutMs`），而 `Config` 实际有 30 个键——`enabled`、`effortByStage`、`requestLimit`、`emptyStreakLimit`、`historyCompactionKeep`、`parallelProjects`、`excludePaths`、`autoUpdate`、`autoUpdateMin`、`workspaceOnly`、`updateRung`、`updateTauNb` / `updateTauGrow` / `updateTauFull` / `updateTauTree` 这 15 个都不在里面。**以 `Config` 的 `description` 为唯一权威**，patch 注释只作入门导读；设置页表单同样按 `Config` schema 投影，因此在那里能看到全部 30 个键。

### 4.0 总开关

| 键 | 默认值 | 说明 |
|----|--------|------|
| `enabled` | `true` | 停用后工具立即报错（`cw` 的 `execute` 第一句就检查它）。它**不卸载**插件：面板、设置页、任务机照旧在跑，只是入口工具拒绝服务 |

### 4.1 模型通道

| 键 | 默认值 | 说明 |
|----|--------|------|
| `batchProvider` | `''` | 编译模型提供商，必须是 DSH 模型设置里已注册的 provider id；留空则提交任务时显式失败 |
| `batchModel` | `''` | 编译模型 id（规划 / 写作 / 横切 / 审校共用） |
| `batchReasoningEffort` | `''` | 思考档位；留空 = 模型默认档，可选值由 `/api/codewiki/model-efforts` 实时读取 |
| `effortByStage` | `{}` | 按环节分档（`graph` / `cluster` / `articles` / `proofread` / `validate` / `index` / `baseline` / `commit`），缺省用 `batchReasoningEffort` 兜底 |
| `requestLimit` | `100` | 单模块写作的 LLM 请求上限（1–1000，硬顶 1000）；撞上限的模块以 `article-failed` 上报而非静默截断 |
| `emptyStreakLimit` | `3` | 连续空产出熔断阈值（0–20，0 = 关闭）；桥与引擎两侧必须收同一个值 |
| `historyCompactionKeep` | `3` | 历史压缩：保留最近几次「整篇文件读」的完整内容（0–20，-1 = 关闭），更早的替换成带行数占位符。实测单次增量编译 110 次请求共 1039 万输入 token，其中 65.7% 是工具返回的整篇文件内容 |

> **注意文档漂移**：`cordis.patch.yml` 的注释仍写着「`batchProvider` 默认 volces-ark」「`batchModel` 默认 glm-5.3-flash」，但 `Config` 里两者默认都是空串——源码注释已明确说明「编译模型没有默认值，provider/model 一律由用户选定」，因为猜错的表现是上游 200 + 空内容静默空跑。**以 `Config` 为准**，patch 注释属于历史遗留。

### 4.2 并发与调度

| 键 | 默认值 | 说明 |
|----|--------|------|
| `maxConcurrency` | `2` | LLM 请求并发上限（1–8，硬顶 8） |
| `moduleConcurrency` | `0` | 原生引擎模块生成并行度（1–8）；0 = 跟随 `maxConcurrency`，1 = 上游原始严格串行 |
| `serialProjects` | `true` | 单项目串行：同一时刻只推进一个仓库，其余进 `queued` |
| `parallelProjects` | `2` | 关闭串行后并行推进的仓库数（1–4） |
| `excludePaths` | `''` | 排除清单（换行 / 分号 / 逗号分隔的绝对路径） |
| `workspaceOnly` | `true` | 只处理属于已添加 dsh 工作区的仓库 |

`maxConcurrency` 与 `moduleConcurrency` 是**两个独立设置**，不能混用：前者限制同时在飞的 LLM 请求数，后者决定引擎内同拓扑层有多少模块同时写文档。`liveConfig()` 里对两者的归一化分别处理，`moduleConcurrency` 的 0 值有「跟随」语义，不能被 `maxConcurrency` 的默认值逻辑吞掉。

### 4.3 产物与提醒

| 键 | 默认值 | 说明 |
|----|--------|------|
| `articleLanguage` | `'中文'` | wiki 文章书写语言 |
| `autoCommit` | `true` | 编译产物自动提交（只 add `.codewiki` 与 `CodeWiki.md`） |
| `techdocs` | `false` | 额外导出 Backstage TechDocs 站点到 `.codewiki/_techdocs/` |
| `updateReminder` | `true` | 会话系统提示注入 wiki 维护提醒（仅当仓库根存在 `CodeWiki.md`） |
| `autoUpdate` | `false` | 定时扫描已编译工作区，变更自动提交增量编译 |
| `autoUpdateMin` | `30` | 自动更新扫描间隔（分钟），最小 5 |

### 4.4 原生引擎通道

| 键 | 默认值 | 说明 |
|----|--------|------|
| `nativeEngine` | `true` | 编译开关。**关掉后不编译**，没有替代通道 |
| `nativeEnginePython` | `''` | venv 解释器绝对路径；留空依次用 `DSH_CODEWIKI_PYTHON`、`python` |
| `nativeEngineEntry` | `''` | 入口脚本路径，留空用插件自带 `lib/engine/python/entry.py` |
| `nativeEngineTimeoutMs` | `0` | 单次引擎调用上限；0 = 用默认 180 分钟 |
| `binaryPath` | `''` | `cw` 可执行路径；留空优先 PATH 里的 `cw`，再退到插件自带 `bin/cw(.exe)`，最后直接返回 `'cw'` 让 `spawn` 自己报错 |

`nativeEngine` 与 `nativeEnginePython` 的语义必须分清，否则会「以为换了通道其实没换」：前者是**编译开关**，后者是**解释器选择**。解释器解析刻意**不做**「找一个能用的 Python」的启发式——猜错解释器会让「环境不闭合」伪装成「引擎坏了」，用户看不出该修哪一环。三级回退顺序（配置 > 环境变量 > `python`）实现在 `resolveNativePython()`。

`nativeEngineTimeoutMs` 的默认值 0 是「用默认」的哨兵，实际默认由 `native-run.js` 的 `DEFAULT_ENGINE_TIMEOUT_MS = 180 * 60 * 1000` 提供（真机全量实测约 174 分钟，45 分钟预算会让中等仓库连一篇都写不出来）。

`binaryPath` 的三级回退有一个刻意的顺序选择：**PATH 优先，捆绑副本兜底**。原因是用户安装的 `cw` 与其 `codewiki` 源码同步演进；若捆绑副本优先，会出现「bash 里 `cw` 正常、插件包装层报 `No wiki found`」的分叉——因为捆绑二进制落后于源码。Windows 用 `where cw`、POSIX 用 `which cw` 探测，且要求探测结果 `existsSync` 为真。

### 4.5 增量调优

| 键 | 默认值 | 说明 |
|----|--------|------|
| `updateRung` | `''` | 增量档位：`0` / `1` / `2` / `3` / `3b`；留空 = 上游默认 3 |
| `updateTauNb` | `''` | 路由判据阈值 tau_nb（0–1），留空 = 0.5 |
| `updateTauGrow` | `''` | 重聚类触发阈值 tau_grow（0–1），留空 = 0.33 |
| `updateTauFull` | `''` | 整仓重写阈值 tau_full（0–1），留空 = 0.5 |
| `updateTauTree` | `''` | 树变动阈值 tau_tree（0–1），留空 = 0.3 |

这一组的设计原则是「**留空 = 用上游默认**」：`updateOptionsOf()` 对空串、`NaN`、越界值一律返回 `undefined`，交给 `native-run.js` 决定要不要写进 `updateOptions`。不在插件侧兜底成具体数字，是为了避免上游改默认值时插件跟着漂移——档位语义本来就是上游的。

`updateRung` 是唯一会**抛错**的配置项：非法值直接 `throw`（可选值 `0/1/2/3/3b`），而不是静默回落。原因是 rung 决定了整轮编译的算法路径，静默降级会让「增量变全量」无从察觉。

### 4.6 环境变量

配置之外还有一组环境变量参与运行期行为：

**插件侧读取的变量**（影响插件自身行为）：

| 变量 | 默认值 | 作用 |
|------|--------|------|
| `DSH_CODEWIKI_PYTHON` | — | `nativeEnginePython` 留空时的解释器回退 |
| `DSH_CODEWIKI_JOBS_FILE` | `$TMPDIR/dsh-codewiki-jobs.json` | 任务历史文件路径 |
| `DSH_CODEWIKI_REPOS_FILE` | 由 `reposFileFor()` 从 `JOBS_FILE` 推导 | 已知仓库清单路径；推导规则是把基名里的 `-jobs` 换成 `-repos` |
| `DSH_CODEWIKI_LOG_DIR` | `$TMPDIR/dsh-codewiki-logs` | 引擎事件日志 NDJSON 目录 |
| `DSH_CODEWIKI_LOG_MAX_BYTES` | `2097152`（2MB） | 单任务日志上限，下限 64KB |
| `DSH_CODEWIKI_NATIVE_RECORD_DIR` | `$TMPDIR/dsh-codewiki-native-records` | 原生通道更新记录（`update-record.json`）记账目录 |
| `DSH_CODEWIKI_NATIVE_RAW_TREE_DIR` | `$TMPDIR/dsh-codewiki-native-raw` | 引擎原始 docs 树留档根 |
| `DSH_CODEWIKI_TICK_MS` | `10000` | 任务机 tick 间隔，下限 250ms |
| `DSH_CODEWIKI_ORPHAN_TAKEOVER_MS` | `300000`（5 分钟） | 孤儿任务接管阈值，下限 60s |
| `DSH_CODEWIKI_AUTO_SCAN_MS` | `60000` | 自动更新扫描心跳间隔 |
| `DSH_CODEWIKI_SOURCE_PROBE_EMPTY_TTL_MS` | `60000` | 「无源码」判定的缓存 TTL（「有源码」固定缓存 10 分钟） |

**传给引擎子进程的变量**（由 `nativeEnginePlan()` 组装，不从宿主环境继承覆盖）：

| 变量 | 值 | 作用 |
|------|-----|------|
| `PYTHONIOENCODING` / `PYTHONUTF8` | `utf-8` / `1` | 钉死子进程 UTF-8（Windows 默认 cp936 会把中文文章写成乱码） |
| `CODEWIKI_NO_KEYRING` | `1` | 显式关掉 keyring，引擎不去翻本机凭证库；缺 key 时如实报 `engine-model` |
| `CODEWIKI_BASE_URL` | `http://127.0.0.1:<port>/v1` | 指向 loopback 模型桥 |
| `CODEWIKI_API_KEY` | `dsh-bridge-<64 hex>` | **每次启动随机生成**的占位 key，不复用、不落盘、不进日志 |
| `CODEWIKI_MAIN_MODEL` / `CODEWIKI_CLUSTER_MODEL` | `batchModel` | 模型名由调用方显式传入（桥的返回对象不含 `model` 字段） |

**测试隔离用的覆盖**：`DSH_CODEWIKI_JOBS_FILE` 的落点会连带决定 `REPOS_FILE`。这条推导必须跟随**文件名**而不只是目录——各测试套件把 `JOBS_FILE` 指向 `dsh-codewiki-jobs-test-<pid>-<token>.json` 做隔离，但目录仍是系统临时目录；若只按目录推导，测试写出的清单就会与真实宿主的 `dsh-codewiki-repos.json` 是同一个文件，跑一次测试就把 fixture 路径塞进宿主的已知仓库清单，自动调度随后每轮去扫那些早已删除的目录。

`CODEWIKI_MAIN_MODEL` 那一行是一个易错点的固化：如果误用 `bridge.model`（恒为 `undefined`），模型名会变成空串，`entry.py` 的 `_model_config` 判「缺少模型通道」，每次原生编译都在 `cluster` 阶段以 `engine-model` 失败——而失败原因看起来像环境没配好。真实 API Key 从不进入子进程环境，也从不落日志。

### 4.7 「状态不进仓库」的落盘原则

除了 `engine-lock.json`，插件产生的所有**观测与协调数据**都落在仓库之外，否则每轮编译都会给工作区留下未跟踪文件，`autoCommit` 的 pathspec（只认 `.codewiki` 与 `CodeWiki.md`）也就形同虚设：

| 状态 | 默认位置 | 为什么必须在仓库外 |
|------|---------|------------------|
| 任务历史 `jobs.json`（+ `.lock` / `.corrupt` 标记） | `$TMPDIR` | 跨进程共享现场（同机两个宿主窗口各跑一个 `JobService`），需要原子写与跨进程 tick 锁 |
| 引擎事件日志 NDJSON | `$TMPDIR/dsh-codewiki-logs/` | 单任务可达数千条事件，上限 2MB 后丢前一半保留最近现场 |
| 引擎原始 docs 树留档 | `$TMPDIR/dsh-codewiki-native-raw/` | 引擎产物随后被映射/改写/裁剪，被消费掉的那棵树再也回不来；留档是**证据**不是产物 |
| 原生通道 `update-record.json` | `$TMPDIR/dsh-codewiki-native-records/` | 落地器已在内部完成提交，记录只能在结果出来后写得成——写进 `.codewiki/` 就必然晚于提交 |
| 原生通道中间产物 `docsDir` / `techdocsDir` | `$TMPDIR/dsh-codewiki-native-<jobId>/` | 引擎写产物会先把 `.codewiki/` 建出来，而落地器用「`.codewiki` 是否存在」判断要不要跑 `cw init`，会误判成 `wiki-missing` |

只有 `engine-lock.json` 是刻意的例外：它必须随仓库走，因为「这份 wiki 是哪个引擎 / 哪套依赖产出的」属于产物元数据，要能随提交审计。它的写入走「临时文件 + `fsync` + `rename`」原子替换（`writeLock()`），与 `jobs.json` 的写盘策略一致。

注意时效差异：`Config` 的键都是 `.volatile()`，改完即生效；而 `LOG_ROOT`、`MAX_LOG_BYTES`、`JOBS_FILE`、`REPOS_FILE` 这些路径常量在**模块加载时**就读定了环境变量，改动需要重启进程。

日志写失败时 `appendLog()` 返回 `false` 而不抛——日志是观测，不能因为它把编译打断；但调用方必须能把失败如实报出去（`job.logError`），不许静默。

---

## 5. 配置生效链路

```mermaid
sequenceDiagram
  participant U as 用户
  participant P as profile 的 cordis.patch.yml
  participant B as bundle patch（本包 cordis.patch.yml）
  participant C as Config schema
  participant LC as liveConfig
  participant NC as nativeChannelFor
  participant E as runEngine 子进程

  U->>P: 写同 id 覆盖条目 config
  B->>C: 启动时合并 insert，config 为 {}
  P->>C: 同 id 覆盖（整对象替换）
  Note over C: 未知键不报错，apply() 启动时 warn
  C->>LC: val() 解包 Schemastery 对象
  LC->>LC: 夹取范围 / 兜底默认 / 归一化
  LC->>NC: 传入 liveConfig 结果
  NC->>NC: nativeEngine 为 true 才接管
  NC->>E: python + entry + timeoutMs + env
  E-->>NC: 契约结果（见 engine_runtime）
```

链路里有三个「不生效」的高风险点，各自有对应的显式化措施：

1. **patch 没被合并** → 插件根本不装载（检查 `dsh.bundle.patch` 与 `bundles` 数组）。
2. **覆盖条目写成 `insert`** → 同 id 两条 insert，行为未定义（必须写覆盖条目）。
3. **旧键残留在 patch** → 静默失效（`apply()` 启动时 `warn`）。

`liveConfig()` 是唯一的归一化入口，它把所有越界值夹回安全区间（并发硬顶 8、`parallelProjects` 硬顶 4、`requestLimit` 硬顶 1000、`autoUpdateMin` 最小 5、`historyCompactionKeep` 上限 20）。原始配置对象可能来自 `cordis.patch.yml` 或设置页表单，两种来源的键值类型不完全一致，因此 `val()` 统一处理「可能是 Schemastery 引用、也可能是裸值」的情况。

### 5.1 归一化时的键名改写

`liveConfig()` 的返回对象**不是** `Config` 的逐字拷贝，有两处刻意改写，读代码时容易踩空：

| `Config` 键 | `liveConfig()` 输出键 | 改写原因 |
|-------------|----------------------|---------|
| `parallelProjects` | `parallelLimit` | 输出侧语义是「最终生效的并行上限」；`serialProjects` 为真时它被强制压成 `1`，与用户填的 `parallelProjects` 不再是同一个概念 |
| `serialProjects` | `serialProjects`（布尔） | 用 `!== false` 判定，缺省即视为开启 |

其余键名保持一致。这意味着在 `liveConfig()` 之后按 `cfg.parallelProjects` 读值是**读不到的**——所有下游代码必须用 `parallelLimit`。

### 5.2 `nativeEngine` 的默认值陷阱

`nativeEngine` 在 schema 里默认 `true`，但 `liveConfig()` 用的是 `val(c.nativeEngine) !== false`，即**只有显式写 `false` 才关闭**。这是为了防止「配置对象来自旧版 patch、缺这个键」时把通道误关掉。源码注释把这条风险写得很直白：如果 `liveConfig` 不透出 `nativeEngine`，`nativeChannelFor()` 会永远读到 `undefined`，表现为「开关看起来打开了、实际一路走旧流水线」——这类静默不生效比报错更难查。

`updateOptionsOf()` 是配置层第二个校验点，它把 `updateRung` / `updateTau*` 翻成上游的 `updateOptions`：

- 空串、`NaN`、越界值 → 键**不出现在**结果里（交给上游默认）；
- `updateRung` 非法 → 直接 `throw`，可选值为 `0 / 1 / 2 / 3 / 3b`。

配置边界只校验一次，下游不再逐层判空——这是本仓库「配置层收口」的通用做法。

---

## 6. `tools/fsoft-engine/setup-env.sh`：原生引擎环境构建

### 6.1 为什么需要这个脚本

上游 FSoft 的依赖树里 `openai` / `pydantic-ai-slim` / `pydantic` 的版本约束**互相打架**，用 `pip install -r freeze.txt` 走正常解析必然 `ResolutionImpossible`：

```
Cannot install ... pydantic-ai-slim==2.61.0 and
pydantic-ai-slim[anthropic,cli,evals,google,logfire,mcp,openai,web]==2.61.0
because these package versions have conflicting dependencies
```

因此这里的策略是：**冻结清单本身是一个已解析完成的完整环境快照**，不重新解析，直接按快照落盘。

脚本头部还写明了一条使用边界：**只在插件仓库之外建环境**，不把 venv 提进 git，也不碰 DSH 进程自己的 Python。

### 6.2 用法

```sh
bash tools/fsoft-engine/setup-env.sh <目标目录> <FSoft 源码根> [python 可执行文件]
```

```sh
# 正常：装仓库内 vendor 的那份（含本仓库的修复）
bash tools/fsoft-engine/setup-env.sh ../.probe-fsoft/venv ../vendor/fsoft-codewiki

# 对照：装未修改的上游快照，只用于量「修复前」
bash tools/fsoft-engine/setup-env.sh /tmp/venv-upstream ../.probe-fsoft/src
```

参数全部必填（除第三个），且脚本对 `$FSOFT_SRC/codewiki/` 的存在性做前置检查——源码根传错时立即退出，而不是装出一个空环境。

### 6.3 执行流水

```mermaid
flowchart TB
  S["入口：set -euo pipefail"] --> V["校验参数<br/>FSOFT_SRC 下有 codewiki/ 包<br/>locked-requirements.txt 存在"]
  V --> VENV["若目标目录不存在<br/>python -m venv 创建"]
  VENV --> PYP["解析 venv 解释器<br/>bin/python 或 Scripts/python.exe"]
  PYP --> S1["step1: pip install --no-deps<br/>-c constraints.txt<br/>-r locked-requirements.txt"]
  S1 --> S2["step2: pip install --no-deps -e FSOFT_SRC<br/>引擎本体以 editable 装进环境"]
  S2 --> S3["step3: pip check<br/>反向验证依赖闭合"]
  S3 --> S35["step3.5: 预下载 tree-sitter-language-pack grammar<br/>dart / go / javascript / lean / typescript / vue / zig"]
  S35 --> S4["step4: import 冒烟<br/>codewiki / openai / pydantic<br/>tree_sitter / litellm / tiktoken"]
  S4 --> OK["完成：环境在目标目录"]
  S1 -->|非零| FAIL["立即退出"]
  S3 -->|非零| FAIL
  S4 -->|非零| FAIL
```

每一步都不可省略：

| 步骤 | 做什么 | 为什么必须 |
|------|--------|-----------|
| step1 | `--no-deps` 全量安装冻结清单，并用 `constraints.txt` 加约束 | 等价于精确复制已验证的环境组合；`--no-deps` 跳过必然失败的依赖解析。约束文件防止清单里未钉死的间接依赖被 pip 升级跑偏 |
| step2 | `--no-deps -e` 装引擎本体 | 冻结快照（`pip freeze`）里**不会出现 `codewiki` 自己**——它是 editable 安装，在 freeze 中只体现为依赖清单。不显式装一次，环境里就没有引擎代码 |
| step3 | `pip check` | `--no-deps` 装出来的环境只能靠这步兜底验证闭合。`compareLock()` 把「指纹一致但 `pipCheckOk !== true`」判成 `unhealthy` 而不是 `match`，所以这步失败会让每轮编译都进 `engine-deps` 失败，而不是「能跑就算过」 |
| step3.5 | 预下载 pack grammar | `tree-sitter-language-pack` 1.x 不把 grammar 打进 wheel，首次使用时才下载到 `cache_dir()`。Dart / Go / Lean / Vue / Zig 的分析都经它取 parser。不预下载的话，**离线机器**第一次编译含 `.vue/.go/.dart` 的仓库会在图阶段以 `GrammarUnavailableError` 失败，而那一步没有网络可用的保证 |
| step4 | import 冒烟 | 装完能 import 才算环境可用；`codewiki` / `openai` / `pydantic` / `tree_sitter` / `litellm` / `tiktoken` 六个模块覆盖了引擎主链路上的关键依赖 |

### 6.4 两份清单的角色

| 文件 | 形态 | 用途 |
|------|------|------|
| `tools/fsoft-engine/locked-requirements.txt` | `pip freeze` 逐行落盘 | 已解析完成的完整环境快照，`--no-deps` 直接落盘 |
| `tools/fsoft-engine/constraints.txt` | 同样是 `name==version` 列表 | 安装时加约束，防止未钉死的间接依赖被升级 |

`locked-requirements.txt` 头部记录了一条重要的维护知识：2026-12 从零重建时补了三条包（`coding-agent-wrapper==0.1.9`、`typer==0.27.3`、`shellingham==1.5.4`），此前缺失导致 `pip check` 在**任何**源码上都失败——包括未修改的上游快照，与本仓库改动无关。升级上游时如果 `pyproject` 变了，这三条要跟着复核。

### 6.5 与 `doctor` / `engine-lock.json` 的分工

`setup-env.sh` 与 `manifest.js` 的 `doctor` 是**互补而不重叠**的：

| | `setup-env.sh` | `doctor` |
|--|---------------|----------|
| 性质 | 写操作（建环境、装包） | 只读诊断（探针 + 比对） |
| 何时跑 | 一次性、用户手动 | 每轮编译前 |
| 输出 | 一个 venv | 指纹 + drift 明细 + advice |
| 失败时 | 非零退出 | `engine-deps` 明确失败，**不自动 pip install** |

`manifest.js` 的注释把这条边界写得很清楚：**doctor 是只读诊断，它报告事实，由上层决定要不要重新 setup（那是 setup-env.sh 的职责）**。

指纹（`fingerprintOf()`，SHA-256 取前 16 位）只吃三个**决定产物内容**的因素：

```
manifest:<MANIFEST_VERSION>
version:<引擎自报版本>
python:<Python 版本>
upstream:<40 位上游 commit>
```

两个刻意的排除：

- **`pipCheckOk` 不进指纹**。依赖闭合是「能不能跑」的闸门，不是「产物会是什么」的输入；算进指纹会让每次修依赖都像换了引擎。它单独走 `unhealthy` 状态表达。
- **引擎自报的 `engine.commit` 不进指纹**。那个值取自被编译仓库的 HEAD，不是 FSoft 源码自己的 commit。把它当上游锁会让「换了上游源码」永远不进指纹，而「本仓库提交了一次」反而像换了引擎。因此 `upstreamCommit` 是**声明**（显式常量 `UPSTREAM_COMMIT = '7fcf9354...'`），升级上游必须走「改常量 + 跑契约测试」。

`compareLock()` 的四种状态里有两条容易忽略的分支：

| 状态 | 触发条件 | 为什么这样定义 |
|------|---------|---------------|
| `absent` | 没有 lock 文件，**且** `pipCheckOk === true` | 「没有 lock」不等于「环境健康」；曾在校验任何字段之前就返回 `absent`，于是「依赖不闭合但能跑」这条事实被整个吞掉 |
| `unhealthy` | 无 lock 但 `pipCheckOk !== true`，**或**有 lock 但 `pipCheckOk !== true` | 能跑但产物不可信。它在 `diffs` 之后判定，因此依赖坏掉时即使版本全一致也报 `unhealthy` 而不是 `match` |
| `drift` | 版本 / Python / upstreamCommit 任一不一致（且 pip check 通过） | 产物可能不同；`diffs` 逐字段给出 locked 与 current |
| `match` | 全部一致且 pip check 通过 | 环境与上次一致 |

`doctor()` 据此给出 `ok`（仅 `match` 与 `absent` 为真）与 `advice`（`absent` / `match` / `drift` / `unhealthy` / `probe-failed` 五档文案）。另有一条附加提示：`upstreamCommit` 不是合法 40 位十六进制时，advice 会追加「本轮不构成有效锁定」——锁了但锁错了必须说出来。

锁的写入分两条路径，这个区分很关键：

- `writeLock()` 直接落盘（临时文件 + `rename`），用于独立场景；
- `buildLockBody()` 只构造正文不写盘，由 `native-run` 把这份正文当成 **apply 写集里的一项**，与文章/状态共享同一份 pre-image。为什么：若在 apply 之后直接写盘，那份文件就落在提交之外，下一轮会被当成「有未提交改动」再提交一次，**无变化的一轮也会因此凭空产生一个 commit**。

环境构建完成后的运行期行为，包括 `doctor` 的四种状态（`absent` / `match` / `drift` / `unhealthy`）、锁的重落逻辑、超时与静默检测，见 [engine_runtime](engine_runtime.md) 与 [engine_runtime_state](engine_runtime/engine_runtime_state.md)。

---

## 7. 构建与部署的完整视图

```mermaid
flowchart TB
  subgraph DEV["开发 / 发布"]
    SRC["源码仓库<br/>index.js / client.js / lib / bin"]
    PACK["npm pack 按 files 白名单<br/>产出 tarball"]
  end
  subgraph INSTALL["用户安装"]
    A["装法 A：bundle 依赖"]
    B["装法 B：file:/// 直挂"]
    ENVV["跑 setup-env.sh 建 venv"]
  end
  subgraph BOOT["dsh 启动"]
    MERGE["bundle patch 合并"]
    CLIENT["client.platform=web<br/>→ client.js 进浏览器"]
    SCHEMA["Config schema 实例化"]
  end
  subgraph RUN["运行期"]
    LC["liveConfig 归一化"]
    NE["nativeChannelFor 判通道"]
    SUB["子进程：venv python + entry.py"]
  end
  SRC --> PACK
  PACK --> A
  PACK --> B
  A --> MERGE
  B --> MERGE
  MERGE --> SCHEMA
  MERGE --> CLIENT
  ENVV --> SUB
  SCHEMA --> LC
  LC --> NE
  NE --> SUB
```

### 7.1 运行要求清单

按 README「运行要求」与 `Config` 描述汇总，部署一个可用的原生引擎通道需要：

1. **Node `>=24.9.0`**、**dsh `>=0.2.0-rc.0`**（`engines` 门槛）。
2. **Python 3.10+ 独立 venv**，且 `python -m pip check` 必须零破损——用 `setup-env.sh` 按锁定清单建，不要用正常解析。
3. `nativeEnginePython` 指向该 venv 解释器的**绝对路径**（或设 `DSH_CODEWIKI_PYTHON`）。
4. Windows 上非 ASCII 仓库路径必须能正确进出子进程：入口 `stdin` 钉 UTF-8，上游内部 `text=True` 的子进程也由 `entry.py` 的 `_popen_init_utf8` 补 UTF-8 兜底（只补 text 模式，二进制调用保持原样，否则会把 `bytes` 改成 `str` 反而破坏别人）。
5. 装完插件**重启 dsh**——bundle 层与 client 半边都只在进程启动时装载。

### 7.2 故障速查

| 现象 | 最可能的配置/构建原因 | 检查点 |
|------|---------------------|--------|
| 装完插件没反应、设置页无 CodeWiki 条目 | 未重启；或 `bundles` 里没有本包；或 `name` 带了子路径 | `package.json` 的 `dsh` 字段、profile 的 `bundles` |
| 配置改了但行为不变 | 覆盖条目写成了 `insert`；或旧键残留 | 启动日志里的「插件已不认识的键」警告 |
| 提交任务直接失败、提示模型未配置 | `batchProvider` / `batchModel` 留空 | 设置页模型级联下拉 |
| 每轮编译都在 `cluster` 阶段以 `engine-model` 失败 | `CODEWIKI_MAIN_MODEL` 为空（误用了 `bridge.model`） | `nativeEnginePlan()` 的 `model` 入参 |
| 编译以 `engine-deps` 失败 | 环境不闭合（`pip check` 非零）或锁 drift | 先跑 `setup-env.sh`，再看 `doctor` 的 advice |
| 编译到图阶段 `GrammarUnavailableError` | 未跑 step3.5 预下载，且机器离线 | 重跑 `setup-env.sh` 的 step3.5 |
| 中文文章乱码 | 子进程未钉 UTF-8 | `PYTHONIOENCODING` / `PYTHONUTF8` |
| 面板上看不到某仓库的编译任务 | 不在已添加工作区；或命中 `excludePaths`；或 worktree / 空壳目录 | `workspaceOnly`、`excludePaths` |
| 每轮多出约 37 个文件 | `techdocs` 开启 | 关掉 `techdocs` |

---

## 8. 与其他模块的关系

| 模块 | 关系 |
|------|------|
| [engine_runtime](engine_runtime.md) | 消费本页定义的 `nativeEngine*` 配置，`doctor` 与 `engine-lock.json` 是环境构建的**验收侧** |
| [engine_runtime_state](engine_runtime/engine_runtime_state.md) | `manifest.js` 的锁读写与 `native-state.js` 的受管状态，是环境漂移判定与增量决议的落盘侧 |
| [engine_llm_bridges](engine_llm_bridges.md) | `batchProvider` / `batchModel` / `effortByStage` / `emptyStreakLimit` 的最终消费者；桥的占位 key 契约定义在 `nativeEnginePlan()` |
| [engine_python_runtime](engine_python_runtime.md) | `nativeEngineEntry` 指向的 `entry.py` 与其补丁层；UTF-8 钉法与 `--no-deps` 环境的运行时前提 |
| [plugin_entry](../user_interface_and_job_orchestration/plugin_entry.md) | `apply()` 是本页配置的**读取方**：`warnRetiredConfigKeys`、`liveConfig`、自动调度心跳都从 `apply()` 起 |
| [client_ui](../user_interface_and_job_orchestration/client_ui.md) | 设置页表单按 `Config` schema 投影字段，保存走 `configForms.mutate`，与 patch 手改等价且同样热生效 |
| [fsoft_engine_validation](../engine_validation_and_diagnostics/fsoft_engine_validation.md) | 验证 `setup-env.sh` 造出的环境是否真能让引擎跑通（vendored analyzers 的 test / verify） |
| [fsoft_engine_probes](../engine_validation_and_diagnostics/fsoft_engine_probes.md) | 图阶段探针脚本，用来量环境与配置调整（如 `moduleConcurrency`）的实际效果 |

---

## 9. 维护要点

1. **默认值只有一处定义**：`Config` schema。`cordis.patch.yml` 的 `config: {}` 与注释都不是权威来源；本页已标注两处已知的注释漂移（`batchProvider` / `batchModel` 默认值、`requestLimit` 的旧注释写作 300 而 `Config` 为 100）。
2. **改 `files` 白名单要连带考虑运行时**：`lib/` 下的 `.py` 与 `bin/cw` 是运行期依赖，删掉任何一项都会让装完的包在用户机器上缺件。
3. **升级上游必须走「改 `UPSTREAM_COMMIT` 常量 + 跑契约测试」**，不是 `pip install` 到最新版。同时复核 `locked-requirements.txt` 头部记录的三条补丁包。
4. **新增配置键后**：同步 `Config` schema 的 `description`、`cordis.patch.yml` 的键列表注释、以及 README「设置」章节——三处不一致是本仓库最容易积累的技术债。
5. **`engines.dsh` 不要写上界**：写死上界会让插件在新宿主的 bundle 层被整条跳过。
