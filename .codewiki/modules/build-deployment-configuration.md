---
title: 构建、部署与验证配置
type: module
source_files:
  - cordis.patch.yml
  - package.json
  - tools/fsoft-engine/fixtures/中文 空格 fixture/scripts/run.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/core/engine.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/handler.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/task.ts
tags: []
generated_by: fsoft-native
fsoft_page: Build,_Deployment,_and_Validation_Toolchain/build_deployment_configuration.md
---
# 构建、部署与验证配置

本模块收录 `@ikliml666/dsh-codewiki` 的**打包清单、宿主注入补丁以及无模型验收夹具**，是插件从源码变成可被 DeepSeek Harness（DSH）装载的 bundle、以及验证上游 FSoft Python 引擎在中文/空格路径下能否正确建图的基础设施层。

- `package.json`：npm 包的身份、入口、依赖、发布白名单与 DSH 包声明（`dsh.bundle.patch`、`dsh.client.platform`）。
- `cordis.patch.yml`：随包自动合并进 profile 的 cordis 补丁，声明插件行 `id: codewiki` 并集中说明可覆盖的配置项。
- `tools/fsoft-engine/fixtures/中文 空格 fixture/`：一个刻意包含中文与空格路径的最小多语言仓库，供 `tools/fsoft-engine/probe-no-llm-graph.py` 等探针做引擎侧验收。

本页只描述"配置与打包形态"本身；运行期配置Schema与任务编排见 [Extension_Host_Interface_and_Job_Control/extension_entry_and_job_control.md](extension-entry-and-job-control.md)，引擎调用链与质量门见 [Documentation_Generation_and_Quality_Pipeline.md](documentation-generation-and-quality-pipeline.md)，环境搭建脚本与全部探针见 [Build,_Deployment,_and_Validation_Toolchain/fsoft_engine_tooling_probes_and_environment.md](fsoft-engine-tooling-probes-and-environment.md)。

## 1. 架构总览

```mermaid
flowchart TB
    subgraph Pkg["打包层：package.json"]
        META["name / version / type=module / main=index.js"]
        EXPORTS["exports: . → index.js, ./client → client.js"]
        ENGINES["engines: node>=24.9.0, dsh>=0.2.0-rc.0 <0.5.0-0"]
        DEPS["dependencies: schemastery, @vscode/ripgrep"]
        FILES["files: 发布白名单"]
        DSHDECL["dsh.bundle.patch=./cordis.patch.yml<br/>dsh.client.platform=web"]
    end

    subgraph Patch["注入层：cordis.patch.yml"]
        INSERT["insert: id=codewiki, name=@ikliml666/dsh-codewiki, config={}"]
        DOCS["头部注释：安装方式 A/B 与 config 命名空间说明"]
    end

    subgraph Host["DSH 宿主（profile）"]
        PROFILE["profile package.json: dependencies + dsh.profile.bundles"]
        MERGE["cordis 启动时自动合并 bundle patch"]
        PATCHUSER["profile cordis.patch.yml: 同 id 覆盖条目"]
        LOADER["进程启动装载：index.js + client.js"]
    end

    subgraph Runtime["插件运行时"]
        CONFIG["index.js Config（schemastery，全部 volatile）"]
        PANEL["client.js 设置页与侧边栏面板"]
        ENGINE["lib/engine/* 原生引擎与检索"]
    end

    subgraph Fixture["验证层：中文 空格 fixture"]
        RUNPY["scripts/run.py: main"]
        ENGINEPY["src/core/engine.py: Engine / build_engine"]
        HANDLERPY["src/web/handler.py: Handler"]
        TASKTS["src/web/task.ts: TaskInput / normalize / TaskQueue.push"]
    end

    subgraph Probes["引擎侧探针（无需模型/凭证）"]
        NOLLM["probe-no-llm-graph.py: R1–R5"]
        OTHER["probe-graph-patch / callsites / timing / scan-scaling"]
    end

    META --> DSHDECL
    EXPORTS --> LOADER
    ENGINES --> LOADER
    DEPS --> CONFIG
    FILES --> INSERT
    DSHDECL --> MERGE
    INSERT --> MERGE
    PROFILE --> MERGE
    PATCHUSER --> CONFIG
    MERGE --> LOADER
    LOADER --> CONFIG
    LOADER --> PANEL
    LOADER --> ENGINE
    DOCS -.->|说明| PATCHUSER
    RUNPY --> HANDLERPY --> ENGINEPY
    TASKTS --> NOLLM
    RUNPY --> NOLLM
    HANDLERPY --> NOLLM
    ENGINEPY --> NOLLM
    NOLLM --> OTHER
```

## 2. 包清单：`package.json`

`package.json` 同时承担 npm 发布元数据与 DSH 插件发现协议两个职责。

| 字段 | 值 | 含义 |
| --- | --- | --- |
| `name` | `@ikliml666/dsh-codewiki` | bundle 补丁中的裸包名，须与 `cordis.patch.yml` 的 `name` 一致 |
| `version` | `0.22.1` | 当前版本；声明支持 DSH `0.4.0-rc.1` 时同步升版 |
| `type` | `module` | 全仓 ESM，入口为 `index.js` |
| `main` / `exports` | `./index.js`；`./client` → `./client.js` | 服务端半侧与浏览器半侧两个入口 |
| `license` | `MIT` | 与两个上游项目一致；上游来源与许可见 `README.md` |
| `engines.node` | `>=24.9.0` | 宿主 Node 版本下限 |
| `engines.dsh` | `>=0.2.0-rc.0 <0.5.0-0` | 覆盖 0.2.x / 0.3.x / 0.4.0 预发布与正式版；设上界避免未适配的 0.5.0 静默加载 |
| `dependencies` | `@deepseek-ai/schemastery ^3.18.4`、`@vscode/ripgrep ^1.18.0` | 前者用于 `Config` Schema，后者用于与 DSH 原生 grep 一致的源码枚举 |
| `keywords` | `dsh-plugin`, `deepseek-harness`, `dsh`, `codewiki`, `cordis` 等 | 插件发现（GitHub `dsh-plugin` topic） |
| `dsh.client.platform` | `web` | 宿主扫描到后自动把 `client.js` 送进浏览器（需重启 dsh） |
| `dsh.bundle.patch` | `./cordis.patch.yml` | 类加载时自动把该补丁合并进 profile |

### 2.1 发布白名单 `files`

包只分发运行必需的文件，避免把探针产物、临时 venv 或 Python 缓存带入安装包：

```mermaid
flowchart LR
    F["package.json files 白名单"]
    F --> A["index.js / client.js / cordis.patch.yml"]
    F --> B["lib（排除 !lib/**/__pycache__）"]
    F --> C["bin/cw.exe / bin/cw"]
    F --> D["docs"]
    F --> E["tools/fsoft-engine/setup-env.sh<br/>constraints.txt / locked-requirements.txt"]
    F --> G["LICENSE / README.md / CHANGELOG.md / CodeWiki.md"]
```

其中 `tools/fsoft-engine/setup-env.sh` 与两份锁定/约束清单随包发布，目的是让用户按 [Build,_Deployment,_and_Validation_Toolchain/fsoft_engine_tooling_probes_and_environment.md](fsoft-engine-tooling-probes-and-environment.md) 自行准备闭合的 Python venv；本仓库不分发上游 FSoft 源码。Rust CLI `cw` 的预编译兜底 `bin/cw.exe` 随包携带，以免 Windows 用户额外安装 Rust 工具链。

运行期 `@deepseek-ai` 包仅直接 import `schemastery`、`dsh-llm`（模型桥）与 `dsh-client-ui-primitives`（客户端）；工具、子代理、`systemPrompt`、`webServer`、`agents`、`llm` 全部走宿主注入服务，因此它们不出现在 `dependencies` 中。

## 3. 宿主注入补丁：`cordis.patch.yml`

补丁文件头部以注释形式给出完整的部署与配置说明，实际生效内容只有一条 `insert`：

```yaml
- insert:
    - id: codewiki
      name: "@ikliml666/dsh-codewiki"
      config: {}
```

关键约束：

1. **id 恒为 `codewiki`**：两种安装方式保持一致，插件设置页与覆盖条目都按此 id 定位。
2. **name 必须是裸 npm 包名**（不带 `/dsh` 子路径）：client 半边的激活扫描只认裸包名行。
3. **`config: {}` 不重复声明默认值**：留空即回落到 `index.js` 中 `Config` 的 Schema 默认值；要改哪项就填哪项。
4. **覆盖条目是整对象替换**：在 profile 自己的 `cordis.patch.yml` 写同 id 条目时，`config` 不会与 bundle 层的 `config: {}` 深合并，未写键一律回落到 `Config` 默认值。

### 3.1 两种安装方式

```mermaid
flowchart TB
    START["准备安装 @ikliml666/dsh-codewiki"] --> CHOICE{"选择安装方式"}
    CHOICE -->|"A：bundle 依赖（推荐）"| A1["profile package.json<br/>dependencies += @local/dsh-codewiki 或 github:ikliml666/dsh-codewiki"]
    A1 --> A2["profile package.json<br/>dsh.profile.bundles += @ikliml666/dsh-codewiki"]
    A2 --> A3["在 profile 目录执行 pnpm install<br/>建立 node_modules link"]
    A3 --> A4["cordis 启动时自动合并<br/>本包 cordis.patch.yml"]
    A4 --> A5["在 profile cordis.patch.yml 写<br/>- id: codewiki / config: ... 覆盖"]
    CHOICE -->|"B：file:/// 直挂（本地调试源码）"| B1["profile cordis.patch.yml 顶层手写<br/>insert: id=codewiki, name=file:///绝对路径/index.js"]
    B1 --> B2["URL 中空格写 %20"]
    B2 --> B3["bundles 中不要同时启用本包<br/>避免同 id 出现两条 insert"]
    A5 --> RESTART["重启 dsh（bundle 层与 client 半边仅启动时装载）"]
    B3 --> RESTART
    RESTART --> LIVE["设置页热生效：所有 Config 项 volatile"]
```

从 GitHub 安装的标准命令为 `dsh plugin --profile <你的 profile> add github:ikliml666/dsh-codewiki`，随后把 `@ikliml666/dsh-codewiki` 加入 `dsh.profile.bundles` 并重启 dsh。装法 A 下无需在 profile 的 `cordis.patch.yml` 手写 codewiki 条目；装法 B 不修改 profile 的 `package.json`，由用户自行维护直挂条目。

### 3.2 配置命名空间 `codewiki` 与解析优先级

`cordis.patch.yml` 注释列出了常用配置项，完整 Schema 定义在 `index.js` 的 `Config`（详见 [Extension_Host_Interface_and_Job_Control/extension_entry_and_job_control.md](extension-entry-and-job-control.md) 与 `README.md`「设置」）：

| 分类 | 配置项（`codewiki` 命名空间） | 要点 |
| --- | --- | --- |
| 编译模型 | `batchProvider`, `batchModel`, `batchReasoningEffort` | provider 必须是模型设置中已注册的 id；留空提交任务时明确失败（不静默空跑） |
| 备选模型 | `fallbackProvider`, `fallbackModel`, `fallbackReasoningEffort` | 主模型限流、渠道拒绝、鉴权错误、持续故障或连续空产出时由桥自动切换 |
| 调度与并发 | `serialProjects`（默认开）, `parallelProjects`, `requestLimit`（默认 300，硬顶 1000） | 单项目串行时其余仓库进 `queued` |
| 文章与产物 | `articleLanguage`（默认中文）, `autoCommit`（默认开）, `techdocs`（默认关）, `excludePaths` | `autoCommit` 只 add `.codewiki` 与 `CodeWiki.md`；`techdocs` 导出到 `.codewiki/_techdocs/` |
| 提醒与检索 | `updateReminder`（默认开）, `searchEnabled`, `searchIndexWaitMs`, `semanticEnabled` | 有 `CodeWiki.md` 时注入维护提醒；语义首版关闭 |
| 原生引擎 | `nativeEngine`（默认 true）, `nativeEnginePython`, `nativeEngineEntry`, `nativeEngineTimeoutMs`（默认 180 分钟） | 需要本机 Python 3.10+ 与闭合 venv，环境不闭合时以 `engine-deps` 明确失败 |
| 增量策略 | `updateRung`, `updateTauNb`, `updateTauGrow`, `updateTauFull`, `updateTauTree` | 传给上游增量裁决，留空用上游默认 |
| 自动更新 | `autoUpdate`, `autoUpdateMin`（默认 30 分钟，最小 5） | 心跳扫描逐仓 `scope=auto` 判态 |

```mermaid
flowchart LR
    DEF["index.js Config 默认值<br/>全部 volatile"] --> LIVE["运行期有效配置 liveConfig"]
    BUNDLE["cordis.patch.yml<br/>insert config: {}"] --> LIVE
    OVERRIDE["profile cordis.patch.yml<br/>同 id 覆盖条目（整对象替换）"] --> LIVE
    FORM["插件设置页 configForms.mutate"] --> LIVE
    ENV["环境变量<br/>DSH_CODEWIKI_PYTHON 等"] --> LIVE
    LIVE --> SCHEMA["schemastery 校验"]
    SCHEMA --> RUNTIME["index.js / client.js / lib/engine/*"]
```

解释器解析顺序刻意不做"找一个能用的 Python"的启发式：`nativeEnginePython` → 环境变量 `DSH_CODEWIKI_PYTHON` → `python`，避免猜错解释器把"环境不闭合"伪装成"引擎坏了"。同理，启动时 `index.js` 会比对 raw 配置键集与 `Config` 键集，对升级后遗留的废弃配置键给出警告，防止旧键在 patch 中静默失效。

## 4. 无模型验收夹具：`中文 空格 fixture`

`tools/fsoft-engine/fixtures/中文 空格 fixture/` 是一个刻意采用**中文 + 空格目录名**的最小多语言仓库，用于验证上游 FSoft 引擎的 tree-sitter 静态分析、依赖建图、artifact 采集以及 Windows 下非 ASCII 路径进出子进程的 UTF-8 处理能力。它不调用任何模型、不需要凭证，是整条原生引擎迁移中最先跑通的"引擎侧"验收环节。

### 4.1 夹具内部依赖结构

```mermaid
flowchart LR
    subgraph F["中文 空格 fixture"]
        RUN["scripts/run.py<br/>main(argv)"]
        HAND["src/web/handler.py<br/>Handler.handle(payload)"]
        ENG["src/core/engine.py<br/>Engine.run(payload) / build_engine(name)"]
        TS["src/web/task.ts<br/>TaskInput / normalize / TaskQueue.push"]
    end

    RUN -->|"from src.web.handler import Handler"| HAND
    HAND -->|"from core.engine import Engine, build_engine"| ENG
    HAND -->|"sys.path.insert(parents[1])"| ENG
```

- `src/core/engine.py`：`Engine` 持有 `name` 与内部调用计数 `_calls`（`calls` 属性），`run(payload)` 返回 `"{name}:{payload}"`；`build_engine(name="default")` 是供 web 层获取引擎的构造函数。作为阶段 1A 依赖图的核心被依赖模块。
- `src/web/handler.py`：`Handler` 是薄壳，构造时通过 `build_engine("web")` 拿到 `Engine`，`handle(payload)` 把请求转交 `engine.run(payload)`。它把 `Path(__file__).resolve().parents[1]` 插入 `sys.path` 后再 `from core.engine import ...`，用于验证跨层依赖边能否建出。
- `scripts/run.py`：Python 入口脚本（**artifact 类**），`main(argv)` 调用 `Handler().handle(" ".join(argv[1:]) or "ping")` 并打印结果，用于验证 artifact 节点是否被采集。
- `src/web/task.ts`：TypeScript 夹具，含 `TaskInput` 接口、`normalize(input)`（对 `id` / `payload` 做 `trim()`）与 `TaskQueue` 类的 `push(input)`（归一化后入队并返回长度），用于验证 TS/JS 分析器在中文空格路径下也能产出节点。

### 4.2 与验收探针的对应关系

`tools/fsoft-engine/probe-no-llm-graph.py` 默认 `--fixture` 即指向本夹具，调用 `handle_analyze_repo`（`use_gitignore=False`）与 `DependencyGraphBuilder.build_dependency_graph()`，逐条检查：

| 判据 | 检查内容 | 夹具对应物 |
| --- | --- | --- |
| R1 `analyze_returned` | 返回非 `error` JSON，含 `session_id` / `files` | 中文空格路径可正常进入分析入口 |
| R2 `nodes_and_languages` | 组件数 > 0、叶子节点数 > 0、语言集合含 `python` 与 `typescript` | Python 三文件 + `task.ts` |
| R3 `dependency_edge` | 存在 `core.engine → web.handler` 方向的依赖（web 依赖 core） | `Handler` → `Engine` / `build_engine` |
| R4 `workspace_files` | `component_index.json` / `leaf_nodes.json` / `summary.json` 存在且可解析 | 输出工作目录产物 |
| R5 `artifact_node` | artifact 采集到 `scripts/run.py` | `run.py` 组件 id |

输出 JSON 到 stdout，退出码 `0` = 全过、`2` = 判据未过、`3` = 环境异常。其余探针（调用点级比对、图修复前后对比、逐语言耗时、扫描增长指数、并行收益等）的用途与命令见 [Build,_Deployment,_and_Validation_Toolchain/fsoft_engine_tooling_probes_and_environment.md](fsoft-engine-tooling-probes-and-environment.md)。

### 4.3 端到端验证流程

```mermaid
sequenceDiagram
    actor Dev as 维护者
    participant Env as setup-env.sh
    participant Probe as probe-no-llm-graph.py
    participant Engine as FSoft handle_analyze_repo / DependencyGraphBuilder
    participant Fix as 中文 空格 fixture

    Dev->>Env: bash tools/fsoft-engine/setup-env.sh <target> <FSoft 源码根>
    Env-->>Dev: venv 就绪（--no-deps + pip check + grammar + import 冒烟）
    Dev->>Probe: python probe-no-llm-graph.py --fsoft-src <src>
    Probe->>Engine: sys.path.insert(src_root), 导入 codewiki.mcp
    Probe->>Fix: handle_analyze_repo(repo_path=fixture, use_gitignore=False)
    Engine->>Fix: tree-sitter 扫描 Python / TS 与 artifact
    Fix-->>Engine: 组件、叶子节点、依赖边
    Engine-->>Probe: session_id / files / stats
    Probe->>Engine: DependencyGraphBuilder.build_dependency_graph()
    Engine-->>Probe: components（dependsOn）
    Probe->>Probe: 校验 R1–R5，输出 JSON 与退出码
    Probe-->>Dev: 0 / 2 / 3
```

## 5. 与其他模块的依赖

```mermaid
flowchart TB
    CUR["build_deployment_configuration<br/>package.json + cordis.patch.yml + fixture"]

    CUR --> HOST["Extension_Host_Interface_and_Job_Control<br/>bundle 装载、Config 默认值、任务与日志"]
    CUR --> QUAL["Documentation_Generation_and_Quality_Pipeline<br/>引擎编排、契约闸门、产物落地"]
    CUR --> FOUND["Workspace_Source_Analysis_and_Search_Foundation<br/>entry.py 协议入口与 source_surface 排除面"]
    CUR --> PROBE["fsoft_engine_tooling_probes_and_environment<br/>setup-env.sh 与全部探针"]
    CUR --> PANEL["Extension_Host_Interface_and_Job_Control/ui_codewiki_panel<br/>client.js 浏览器半侧设置页"]

    PROBE -.->|"消费夹具，验收 R1–R5"| CUR
    HOST -.->|"index.js Config 提供默认值"| CUR
```

- [Extension_Host_Interface_and_Job_Control.md](extension-host-interface-and-job-control.md)：宿主激活、服务注册、bundle 与 client 双半侧总览。
- [Extension_Host_Interface_and_Job_Control/extension_entry_and_job_control.md](extension-entry-and-job-control.md)：`index.js` 的 `Config` Schema 是 `cordis.patch.yml` 中各项配置的权威默认值来源。
- [Extension_Host_Interface_and_Job_Control/ui_codewiki_panel.md](ui-codewiki-panel.md)：`client.js` 设置页，与 patch 文件手改等价且热生效。
- [Documentation_Generation_and_Quality_Pipeline.md](documentation-generation-and-quality-pipeline.md)：原生引擎启动、质量门、文章契约与写盘流程。
- [Workspace_Source_Analysis_and_Search_Foundation/engine_python_analysis_runtime/engine_python_analysis_runtime_protocol_entry.md](engine-python-analysis-runtime-protocol-entry.md)：`lib/engine/python/entry.py` 的 UTF-8 协议入口（`_popen_init_utf8`、`_ProtocolOnly`），与夹具验证的非 ASCII 路径问题直接相关。
- [Build,_Deployment,_and_Validation_Toolchain/fsoft_engine_tooling_probes_and_environment.md](fsoft-engine-tooling-probes-and-environment.md)：`setup-env.sh` 的冻结快照安装策略与全部探针脚本。
