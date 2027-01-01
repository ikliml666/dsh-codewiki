---
title: 构建、Patch、清单与环境配置
type: module
source_files:
  - cordis.patch.yml
  - package.json
  - tools/fsoft-engine/setup-env.sh
  - tools/fsoft-engine/fixtures/中文 空格 fixture/scripts/run.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/core/engine.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/handler.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/task.ts
tags: []
generated_by: fsoft-native
fsoft_page: Shared_platform_and_wiki_domain_foundation/Build,_patch,_manifest_and_environment_configuration.md
---
# 构建、Patch、清单与环境配置

本模块是 `@ikliml666/dsh-codewiki` 插件的**交付与运行环境底座**：它把「包如何被打包与装载」「插件如何注入 dsh profile」「原生 FSoft Python 引擎的闭合 venv 如何构建」「引擎环境与上游源码如何被锁定与诊断」这四件事集中在一组声明式文件与脚本中，并提供一套用于中文/空格路径与依赖图验收的 fixture 与探针。

插件主体是一个仓库级代码 wiki 编译器：把仓库编译成 `.codewiki/` 下互相链接的 Markdown 文章，默认通道驱动上游 [FSoft-AI4Code/CodeWiki](https://github.com/FSoft-AI4Code/CodeWiki) Python 引擎。本模块本身不实现编译算法，而是保证「同一份代码在任意机器上运行同一个已验证的引擎环境」，并把运行开关、模型配置与插件激活方式暴露给宿主 dsh。

相关模块分工见：

- [Wiki 文章、变更集与任务状态辅助](wiki-article-change-set-and-job-state-helpers.md)：文章契约、变更集、日志与 job 存储。
- [引擎编排与执行](engine-orchestration-and-execution.md)：`doctor` / `writeLock` / `runEngine` 等引擎层调用方。
- [引擎清单、原生状态与工作区快照](engine-manifest-native-state-and-workspace-snapshots.md)：`lib/engine/manifest.js` 的指纹、漂移比对与 `engine-lock.json` 落盘细节。
- [Fsoft 引擎 Python 运行时](fsoft-engine-python-runtime.md)：`lib/engine/python/entry.py` 的协议流守卫、UTF-8 兜底与 JSON-lines 入口。
- [Fsoft 引擎图探针与分析器验证](fsoft-engine-graph-probes-and-analyzer-validation.md)：本模块 fixture 与 `setup-env.sh` 所对应的验收探针。
- [插件 UI 面板](codewiki-ui-panel.md)：`client.js` 设置卡片如何消费配置 schema。
- [扩展命令与任务入口点](extension-command-and-job-entrypoints.md)：`index.js` 的 `Config` schema、`apply` 与工具注册。

## 1. 组件总览与职责

| 文件 | 角色 | 关键内容 |
|---|---|---|
| `package.json` | npm 包清单与 bundle 声明 | 包名 `@ikliml666/dsh-codewiki`、版本 `0.22.1`、`type: module`、`exports`、运行时依赖、`engines`、`files` 白名单、`dsh.client.platform` 与 `dsh.bundle.patch` |
| `cordis.patch.yml` | cordis bundle patch | 唯一 `insert` 条目 `id: codewiki`、`name: "@ikliml666/dsh-codewiki"`、`config: {}`；头部注释给出两种安装方式与全部设置项说明 |
| `tools/fsoft-engine/setup-env.sh` | 原生引擎环境引导脚本 | 在独立目录创建 venv，按冻结快照 `--no-deps` 落盘、editable 安装引擎、`pip check`、预下载 grammar、import 冒烟 |
| `tools/fsoft-engine/constraints.txt` | 依赖约束清单 | 钉死间接依赖版本，防止 `--no-deps` 安装时被升级跑偏 |
| `tools/fsoft-engine/locked-requirements.txt` | 冻结环境快照 | 按 `pip freeze` 落盘的完整已解析环境，`setup-env.sh` 的 `-r` 输入 |
| `tools/fsoft-engine/fixtures/中文 空格 fixture/` | 无模型图验收 fixture | 含中文与空格的目录路径，覆盖 Python artifact、Python 依赖边、TypeScript 节点 |

## 2. 架构：从打包到运行

```mermaid
flowchart TD
  A["package.json<br/>@ikliml666/dsh-codewiki@0.22.1"] --> B["dsh.bundle.patch<br/>./cordis.patch.yml"]
  A --> C["dsh.client.platform: web<br/>exports./client: ./client.js"]
  A --> D["files 白名单<br/>index.js client.js lib bin docs tools/fsoft-engine/*"]
  A --> E["dependencies<br/>@deepseek-ai/schemastery<br/>@vscode/ripgrep"]
  A --> F["engines<br/>node >=24.9.0<br/>dsh >=0.2.0-rc.0 &lt;0.5.0-0"]

  B --> G["cordis.patch.yml<br/>insert id: codewiki<br/>name: @ikliml666/dsh-codewiki"]
  G --> H["profile 的 cordis.patch.yml<br/>同 id 覆盖条目 config"]
  H --> I["index.js Config schema<br/>全部键 volatile + 默认值"]

  C --> J["client.js<br/>CodewikiCard 设置页"]
  I --> J

  F --> K["dsh 进程启动<br/>加载 bundle 与 client 半边"]
  I --> K
  K --> L["index.js apply<br/>注入工具与 webServer"]
  L --> M["lib/engine/manifest.js doctor<br/>只读探针 + engine-lock.json 比对"]
  M --> N["lib/engine/python/entry.py<br/>JSON-lines 子进程"]
  O["tools/fsoft-engine/setup-env.sh<br/>constraints.txt + locked-requirements.txt"] --> P["独立 venv<br/>Python 3.10+ 闭合依赖"]
  P --> N
```

### 2.1 包清单 `package.json`

- **身份与入口**：`name: "@ikliml666/dsh-codewiki"`、`version: "0.22.1"`、`private: false`、`type: "module"`、`main: "index.js"`；`exports` 暴露 `"."` → `./index.js` 与 `"./client"` → `./client.js`。许可 MIT，源码与问题跟踪指向 `github.com/ikliml666/dsh-codewiki`。
- **发布内容（`files`）**：明确列出 `index.js`、`client.js`、`cordis.patch.yml`、`lib`、`bin/cw.exe`、`bin/cw`、`docs`、`tools/fsoft-engine/setup-env.sh`、`tools/fsoft-engine/constraints.txt`、`tools/fsoft-engine/locked-requirements.txt`、`LICENSE`、`README.md`、`CHANGELOG.md`、`CodeWiki.md`，并排除 `!lib/**/__pycache__`。注意 `tools/fsoft-engine/` 下的探针脚本与 `fixtures/` **不在**发布白名单中，它们属于仓库内开发与验收资产；随包发布的是环境引导所需的三件套（脚本 + 两份锁清单）。
- **宿主集成声明**：
  - `dsh.client.platform: "web"` 与 `exports["./client"]` 配对，宿主扫描到后自动把 `client.js` 送进浏览器，实现插件页设置卡片；两者同样只在进程启动时装载，需要重启 dsh。
  - `dsh.bundle.patch: "./cordis.patch.yml"` 声明 bundle 层自动合并的 patch 文件。
- **运行时依赖**：仅 `@deepseek-ai/schemastery: ^3.18.4`（`Config` schema）与 `@vscode/ripgrep: ^1.18.0`（与 DSH 原生 grep 一致的源码文件枚举）。工具、子代理、`systemPrompt`、`webServer`、`agents`、`llm` 全部走宿主注入服务，不 import 宿主实现包；`@deepseek-ai/dsh-llm` 等由宿主运行时提供。
- **版本约束（`engines`）**：`node >=24.9.0`，`dsh >=0.2.0-rc.0 <0.5.0-0`。上界刻意设为 `<0.5.0-0`，把预发布纳入 semver 匹配（覆盖 0.2.x / 0.3.x / 0.4.0 预发布与正式版），避免未适配的新大版本（如 0.4.0 移除 `Workspace.path`）静默失效。

### 2.2 Cordis patch 与两种安装方式

`cordis.patch.yml` 的正文只有一条 `insert`：

```yaml
- insert:
    - id: codewiki
      name: "@ikliml666/dsh-codewiki"
      config: {}
```

设计要点：

1. **id 恒为 `codewiki`**：两种装法保持一致，插件页设置项命名空间也是 `codewiki`。
2. **不重复声明默认值**：`config: {}` 留空即采用 `index.js` 的 `Config` schema 默认值；想改哪项就在 profile 自己的 `cordis.patch.yml` 写同 id 覆盖条目。
3. **覆盖是整对象替换**：例如 `- id: codewiki` / `config: { batchModel: doubao-seed-2.1-lite }`，未写的键回落到 `Config` 默认值，不会与 bundle 层的 `config: {}` 深合并。
4. **name 必须是裸 npm 包名**：不带 `/dsh` 子路径，因为 client 半边的激活扫描只认裸包名行。

安装路径对比：

| 方式 | 操作 | 适用场景 |
|---|---|---|
| A. bundle 依赖（推荐） | profile `package.json` 的 `dependencies` 增加 `"@local/dsh-codewiki": "link:<本仓库绝对路径>"`，`dsh.profile.bundles` 增加 `"@local/dsh-codewiki"`；在 profile 目录执行 `pnpm install` 建立 `node_modules` link，然后重启 dsh | 标准本地插件形态；插件自带 `cordis.patch.yml` 会被自动合并，无需在 profile patch 里手写 codewiki 条目 |
| B. `file:///` 直挂 | 在 profile `cordis.patch.yml` 手写 `- insert:` / `- id: codewiki` / `name: file:///<本仓库绝对路径>/index.js` / `config: {}`，URL 中空格写 `%20` | 改插件源码时的本地调试；不要同时启用 bundle（否则同 id 出现两条 insert） |

从 GitHub 安装时，执行 `dsh plugin --profile <你的 profile> add github:ikliml666/dsh-codewiki`，随后把 `@ikliml666/dsh-codewiki` 加入该 profile 的 `dsh.profile.bundles` 并重启 dsh。

### 2.3 配置命名空间与废弃键诊断

`cordis.patch.yml` 头部注释是设置项的权威速查表，与 `index.js` 的 `Config` schema 一一对应。所有键都是 `volatile`，经插件页 `codewiki` 详情页保存（`configForms.mutate`）或 patch 文件手改后即时生效，无需重启。

| 分组 | 配置项 | 默认值 / 说明 |
|---|---|---|
| 基础 | `binaryPath` | `cw` 可执行文件路径；留空优先 PATH 里的 `cw`，找不到再用插件自带 `bin/cw.exe` |
| 模型 | `batchProvider` / `batchModel` / `batchReasoningEffort` | 编译模型提供商、模型 id、思考档位；`batchProvider` 必须是模型设置里已注册的 provider，留空提交失败。注意 `cordis.patch.yml` 注释里给出的默认 `volces-ark` / `glm-5.3-flash` 是历史文案，`index.js` 的 `Config` 当前默认均为空字符串，以 schema 为准 |
| 模型 | `fallbackProvider` / `fallbackModel` / `fallbackReasoningEffort` | 备选模型，主模型限流、渠道拒绝、持续故障或连续空产出时自动切换 |
| 运行 | `serialProjects` / `parallelProjects` | 单项目串行默认开；关闭后最多并行 `parallelProjects` 个仓库 |
| 运行 | `articleLanguage` / `updateReminder` / `autoCommit` / `techdocs` | 文章语言默认中文；维护提醒与自动提交默认开；TechDocs 导出默认关 |
| 原生引擎 | `nativeEngine` | 默认 `true`，编译交给上游 FSoft Python 引擎 |
| 原生引擎 | `nativeEnginePython` | venv 解释器绝对路径；留空 → 环境变量 `DSH_CODEWIKI_PYTHON` → `'python'`。**不做「找一个能用的解释器」的启发式**：猜错会把「环境不闭合」伪装成「引擎坏了」 |
| 原生引擎 | `nativeEngineEntry` / `nativeEngineTimeoutMs` | 入口脚本默认 `lib/engine/python/entry.py`；单次调用上限默认 180 分钟 |
| 环境失败 | `engine-deps` | 环境不闭合时的明确失败码，不静默降级 |

由于 schemastery 对未知键既不报错也不清理，`index.js` 的 `apply` 在启动/重载时调用 `warnRetiredConfigKeys(ctx, config)`，对比 raw 配置键集与 `Config.dict`，对已删除/改名的键发出警告，避免「用户调整的设置悄悄回到默认」这类失联。设置页 `CodewikiCard` 通过 `form.getSnapshot()` / `form.subscribe()` 读取配置，经 500ms 防抖串行调用 `form.mutate(ops, snap.revision)` 自动保存；`SAVE_KEYS` 覆盖上述可编辑字段，因此 patch 与 UI 修改等价。

```mermaid
flowchart LR
  P["profile cordis.patch.yml<br/>同 id 覆盖 config"] --> R["raw config"]
  B["cordis.patch.yml<br/>insert config: {}"] --> R
  R --> S["index.js Config<br/>schemastery schema + 默认值"]
  S --> W["warnRetiredConfigKeys<br/>启动/重载时告警"]
  S --> U["CodewikiCard<br/>getSnapshot / subscribe"]
  U --> M["form.mutate<br/>500ms 防抖自动保存"]
  M --> S
  S --> K["apply(ctx, config)<br/>服务 / 工具 / webServer"]
```

## 3. 原生引擎环境引导 `setup-env.sh`

### 3.1 为什么不能直接 `pip install -r`

FSoft 的依赖树中 `openai` / `pydantic-ai-slim` / `pydantic` 的版本约束互相冲突：用 `pip install -r freeze.txt` 走正常依赖解析必然 `ResolutionImpossible`（例如 `pydantic-ai-slim==2.61.0` 与 `pydantic-ai-slim[anthropic,cli,evals,google,logfire,mcp,openai,web]==2.61.0` 的依赖冲突）。

`locked-requirements.txt` 不是待解析的需求清单，而是**已解析完成的完整环境快照**（按 `pip freeze` 逐行落盘）。`setup-env.sh` 因此刻意不做重解析，直接按快照落盘，再用 `pip check` 反向验证依赖闭合。约束文件 `constraints.txt` 防止清单中未钉死的间接依赖被 pip 升级跑偏；`locked-requirements.txt` 顶部还记录了 2026-12 从零重建时补入的三条缺失包（`coding-agent-wrapper==0.1.9`、`typer==0.27.3`、`shellingham==1.5.4`），此前缺失会导致 `pip check` 在任何源码上都失败。

### 3.2 调用方式与边界

```sh
bash tools/fsoft-engine/setup-env.sh <目标目录> <FSoft 源码根> [python 可执行文件]
```

示例：

```sh
# 正常：装仓库内 vendor 的那份（含本仓库修复）
bash tools/fsoft-engine/setup-env.sh ../.probe-fsoft/venv ../vendor/fsoft-codewiki

# 对照：装未修改的上游快照，只用于量「修复前」
bash tools/fsoft-engine/setup-env.sh /tmp/venv-upstream ../.probe-fsoft/src
```

脚本以 `set -euo pipefail` 运行，任何一步非零立即退出；**只在插件仓库之外建环境**，不把 venv 提交进 git，也不碰 DSH 进程自身的 Python。第三个参数默认是 `python`。

### 3.3 执行流程

```mermaid
flowchart TD
  S0["参数校验<br/>TARGET / FSOFT_SRC / PY"] --> S1{"$FSOFT_SRC/codewiki 存在?"}
  S1 -- 否 --> E1["报错退出 1"]
  S1 -- 是 --> S2{"locked-requirements.txt 存在?"}
  S2 -- 否 --> E2["报错退出 1"]
  S2 -- 是 --> S3["打印 python 版本<br/>python -c import sys"]
  S3 --> S4{"$TARGET 存在?"}
  S4 -- 否 --> S5["$PY -m venv $TARGET"]
  S4 -- 是 --> S6["定位 VPY<br/>bin/python 或 Scripts/python.exe"]
  S5 --> S6
  S6 --> T1["step1: pip install --no-deps -c constraints.txt -r locked-requirements.txt"]
  T1 --> T2["step2: pip install --no-deps -e $FSOFT_SRC<br/>editable 安装引擎本体"]
  T2 --> T3["step3: pip check<br/>依赖闭合验收"]
  T3 --> T4["step3.5: tree_sitter_language_pack.download<br/>dart go javascript lean typescript vue zig"]
  T4 --> T5["step4: import 冒烟<br/>codewiki openai pydantic tree_sitter litellm tiktoken"]
  T5 --> T6["完成：输出 venv 路径"]
```

逐步说明：

1. **前置校验**：`HERE` 定位脚本所在目录；`TARGET`、`FSOFT_SRC` 为必填，`PY` 默认 `python`。检查 `$FSOFT_SRC/codewiki` 目录与 `$HERE/locked-requirements.txt` 是否存在，缺失即向 stderr 报错并退出。
2. **创建 venv**：若 `$TARGET` 不存在则 `"$PY" -m venv "$TARGET"`；随后按 POSIX (`$TARGET/bin/python`) 与 Windows (`$TARGET/Scripts/python.exe`) 两种布局定位 `VPY`。
3. **step1 — 冻结快照落盘**：`"$VPY" -m pip install --disable-pip-version-check -q --no-deps -c "$CONSTRAINTS" -r "$LOCKED"`。`--no-deps` 是关键，避免触发必然失败的解析。
4. **step2 — editable 安装引擎本体**：`pip freeze` 中不会出现以 editable 方式安装的 `codewiki` 自己，它只体现为依赖清单，因此必须显式 `"$VPY" -m pip install --disable-pip-version-check -q --no-deps -e "$FSOFT_SRC"`，把 FSoft 源码接入环境。
5. **step3 — `pip check`**：`--no-deps` 装出来的环境靠这一步反向验证闭合。
6. **step3.5 — 预下载 `tree-sitter-language-pack` grammar**：pack 1.x 不把 grammar 打进 wheel，首次使用时才下载到 `cache_dir()`；Dart / Go / Lean / Vue / Zig 的分析都经它取 parser（纯 JS/TS/Python 走各自的 `tree-sitter-*` 包）。一次下全 `["dart", "go", "javascript", "lean", "typescript", "vue", "zig"]`，否则离线机器首次编译含 `.vue` / `.go` / `.dart` 的仓库会在图阶段以 `GrammarUnavailableError` 失败，而那一步没有网络保证。这一步与 `lib/engine/manifest.js` 中记录的上游 commit（引入 pack 1.x 与 Lean 4 解析器）直接相关。
7. **step4 — import 冒烟**：依次 `importlib.import_module` 检查 `codewiki`、`openai`、`pydantic`、`tree_sitter`、`litellm`、`tiktoken`。

## 4. 清单、指纹与漂移诊断

`setup-env.sh` 负责**造环境**，`lib/engine/manifest.js` 负责**只读诊断**并在 `.codewiki/engine-lock.json` 落盘指纹（`MANIFEST_VERSION = 1`、`ENGINE_LOCK_REL = '.codewiki/engine-lock.json'`）。两者边界清晰：`doctor` 不装依赖、不修环境、不联网；依赖不闭合时给出 `unhealthy` 并建议运行 `tools/fsoft-engine/setup-env.sh`。

- `UPSTREAM_COMMIT`（当前为 `bfa95b6b201a12164e8713d4a802639a1c9a6dbe`）是**显式常量**，代表本仓库声明的上游 FSoft 源码锁，也是审计与漂移判据的唯一来源。它必须与引擎自报的 `engine.commit` 区分：后者取自被编译仓库的 HEAD，只作运行现场证据，不参与判定。
- `fingerprintOf` 只吸收决定产物内容的因素：`version`、`pythonVersion`、`upstreamCommit`（经 40 位小写十六进制规范化），取 SHA-256 前 16 位。`pipCheckOk` 不进指纹——它是「能不能跑」的闸门，不是「产物会是什么」的输入。
- `compareLock` 返回 `absent` / `match` / `drift` / `unhealthy` 四种状态及可机读 `diffs`；`doctor` 将其包装为 `{ok, status, current, diffs, advice}`，不抛异常。
- `buildLockBody` / `writeLock` 负责落盘；`native-run` 把 lock 正文作为 apply 写集的一项与文章/状态共享 pre-image，使写入与提交同批，避免无变化轮凭空产生提交。

完整实现见 [引擎清单、原生状态与工作区快照](engine-manifest-native-state-and-workspace-snapshots.md)。

### 4.1 运行时环境变量

| 变量 | 作用 | 定义/消费位置 |
|---|---|---|
| `DSH_CODEWIKI_PYTHON` | `nativeEnginePython` 留空时的 venv 解释器回退 | `cordis.patch.yml` 注释、`index.js` Config、`README.md` 运行要求 |
| `DSH_CODEWIKI_AUTO_SCAN_MS` | 自动更新扫描心跳，默认 60000ms | `index.js` `apply` |
| `DSH_CODEWIKI_LOG_DIR` / `DSH_CODEWIKI_LOG_MAX_BYTES` | 仓库外 NDJSON 引擎日志目录与单文件上限（默认 2MB） | `README.md` 进度与日志、`lib/job-logs.js` |
| `DSH_CODEWIKI_ENGINE_SILENCE_MS` | 引擎无协议帧的卡死判据 | `README.md` 进度与日志 |
| `DSH_CODEWIKI_JOBS_FILE` / `DSH_CODEWIKI_REPOS_FILE` | 覆盖临时目录里的任务与仓库清单路径 | `README.md` 自动更新 |

## 5. 中文空格 fixture 与图验收

`tools/fsoft-engine/fixtures/中文 空格 fixture/` 是一个刻意包含中文与空格路径的最小仓库，用于阶段 1A **无 LLM 依赖图**验收：路径里同时出现中文与空格，能暴露 Windows 下 Python 默认 locale（cp936/gbk）解码 UTF-8 路径的隐患，以及子进程 `text=True` 的编码问题。

```mermaid
flowchart TD
  R["scripts/run.py<br/>main"] --> H["src/web/handler.py<br/>Handler"]
  H --> E["src/core/engine.py<br/>Engine / build_engine"]
  T["src/web/task.ts<br/>TaskQueue / TaskQueue.push"] -.->|同目录另一语言节点| R
```

- `scripts/run.py::main`：artifact 类入口脚本，导入 `src.web.handler.Handler` 并打印 `handler.handle(...)`；用于验证 artifact 节点是否被采集（对应探针判据 R5）。
- `src/web/handler.py::Handler`：web 层薄壳，把 `src` 加入 `sys.path` 后 `from core.engine import Engine, build_engine`，在构造时创建 `build_engine("web")`，`handle(payload)` 转交 `engine.run(payload)`；用于验证 `core.engine -> web.handler` 方向的依赖边（R3）。
- `src/core/engine.py::Engine`：最小有状态引擎，持有 `name` 与 `_calls`，`run(payload)` 累加调用计数并返回 `"{name}:{payload}"`，`calls` 属性暴露计数；另有 `build_engine(name='default')` 构造函数。
- `src/web/task.ts::TaskQueue` / `TaskQueue.push`：TypeScript fixture，定义 `TaskInput`、`normalize`，`TaskQueue.push` 归一化后入队并返回长度；验证 TS/JS 分析器在中文空格路径下也能产出节点（R2 的语言集合含 `python` 与 `typescript`）。

该 fixture 被 `tools/fsoft-engine/probe-no-llm-graph.py` 作为默认 `--fixture` 使用，判据包括：R1 `handle_analyze_repo` 返回非 error JSON 且含 `session_id` / `files`；R2 组件数 > 0、叶子节点数 > 0、语言集合含 `python` 与 `typescript`；R3 存在 `core.engine -> web.handler` 方向的边；R4 `component_index.json` / `leaf_nodes.json` / `summary.json` 存在且可解析；R5 artifact 采集到 `scripts/run.py`。退出码 0=全过，2=判据未过，3=异常。

与编码边界相关的运行时保护位于 `lib/engine/python/entry.py`：在导入任何 `codewiki` 模块之前，入口把 `_REAL_STDOUT` / `sys.stderr` 重配为 UTF-8（`errors="replace"`），把 `sys.stdin` 钉为 UTF-8（`strict`），并通过 `_ProtocolOnly` 把普通 `write` 与 `flush` 全部改道 stderr，只允许协议行走真 stdout；同时以 `_popen_init_utf8` 给 `subprocess.Popen.__init__` 打补丁，使未显式指定 encoding 的 `text=True` 子进程调用默认走 UTF-8（`errors="replace"`），从而兜住上游 `repo_analyzer.py` 里 `subprocess.run(..., text=True)` 读 git 输出时的中文路径解码问题。详见 [Fsoft 引擎 Python 运行时](fsoft-engine-python-runtime.md)。

## 6. 配套探针与回归验证

`setup-env.sh` 建立的 venv 是下列 `tools/fsoft-engine/` 探针的共同运行底座（探针本身不随 npm 包发布，属于仓库内验证工具；详见 [Fsoft 引擎图探针与分析器验证](fsoft-engine-graph-probes-and-analyzer-validation.md)）。

| 脚本 | 用途 | 与配置的关系 |
|---|---|---|
| `probe-no-llm-graph.py` | 阶段 1A 无模型依赖图验收，默认使用中文空格 fixture | 检验中文/空格路径与图边、artifact 采集 |
| `probe-graph-patch.py` | 两份 FSoft 源码树（`--fsoft-src` vs `--baseline-src`）的 C1–C5 等价性与耗时比对 | 依赖 `source_surface.source_exclude_patterns` 与真实入口同套排除清单；两份源码必须跑在两个进程里 |
| `probe-graph-callsites.py` | 逐条 `relationship` 的 `(caller, callee, call_line)` 比对 | 捕获 `DependencyParser._build_components_from_analysis` 的中间产物，防止同组件内 callee 被静默替换 |
| `probe-graph-parallel.py` | 逐文件分析的进程 / 线程 / 串行性能探针（仅 JS/TS/Rust） | 明确只测性能，正确性由 `probe-graph-patch.py` 与 `probe-graph-callsites.py` 负责 |
| `probe-graph-scan-scaling.py` | 按语言合成「一个对象 + N 个调用点」，用 `log(t1600/t100)/log(16)` 反推增长指数 k | 默认 vendor 量修复后，`.probe-fsoft/src` 量修复前 |
| `probe-graph-timing.py` | graph 段分阶段计时 | 配合性能修复验收 |
| `test-vendored-analyzers.py` | 以上游快照为参照的 vendored 分析器行为回归 | 覆盖 Java / Scala / C++ / JS / TS / Rust 缓存键语义 |
| `verify-vendored-analyzers.py` | 对回归测试做定点变异验证，确保断言会变红 | 校验测试区分力，退出时还原源码 |

对开发者的闭环：修改上游锁定版本时，需要同步更新 `lib/engine/manifest.js` 的 `UPSTREAM_COMMIT`、`tools/fsoft-engine/locked-requirements.txt` 与 `constraints.txt`，用 `setup-env.sh` 在独立目录重建 venv 并跑 `pip check` 与 import 冒烟，再运行上述探针与契约测试；`package.json` 的 `files` 白名单需包含环境脚本与两份锁清单，确保随包可用。

## 7. 端到端流程

```mermaid
sequenceDiagram
  participant Dev as 维护者
  participant Setup as setup-env.sh
  participant Venv as 独立 venv
  participant Profile as dsh profile
  participant DSH as dsh 进程
  participant Doctor as lib/engine/manifest.js
  participant Entry as lib/engine/python/entry.py

  Dev->>Setup: bash setup-env.sh <TARGET> <FSOFT_SRC> [PY]
  Setup->>Venv: python -m venv + --no-deps 安装冻结快照与 editable 引擎
  Setup->>Venv: pip check + grammar 预下载 + import 冒烟
  Setup-->>Dev: 输出 venv 路径

  Dev->>Profile: 加入 bundle 依赖并 pnpm install<br/>或写 file:/// insert 条目
  Dev->>DSH: 重启 dsh
  DSH->>Profile: 合并 cordis.patch.yml 的 insert id: codewiki
  Profile-->>DSH: raw config + Config 默认值
  DSH->>DSH: apply(ctx, config) 注册工具与 webServer
  DSH->>Doctor: doctor(probe, repoRoot, engineRoot)
  Doctor->>Entry: 只读探测 version / pythonVersion / pipCheck
  Entry-->>Doctor: 引擎事实
  Doctor->>Doctor: compareLock 与 .codewiki/engine-lock.json 比对
  alt status = absent 或 match
    Doctor-->>DSH: ok: true, 允许编译
    DSH->>Entry: nativeEnginePython 启动子进程（JSON-lines）
  else status = drift 或 unhealthy 或 probe-failed
    Doctor-->>DSH: ok: false + advice
    DSH-->>Dev: engine-deps 明确失败<br/>提示用 setup-env.sh 修复环境
  end
```
