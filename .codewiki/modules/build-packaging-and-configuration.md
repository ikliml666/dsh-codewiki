---
title: 构建、打包与环境配置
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
fsoft_page: Packaging,_Environment,_and_Verification_Tooling/Build,_Packaging,_and_Configuration.md
---
# 构建、打包与环境配置

本模块是 `@ikliml666/dsh-codewiki` 的**交付与运行环境底座**：它定义 npm 包如何发布、如何作为 cordis bundle 注入 DeepSeek Harness（DSH）profile、如何以可复现的方式准备上游 FSoft Python 引擎的独立 venv，以及用哪一份最小 fixture 验证「无 LLM 依赖图」链路在中文与空格路径下可用。

插件主体（工具注册、任务调度、服务化编译）见 [扩展编排 API 与 Worker](extension-orchestration-api-and-worker.md)，引擎侧的探针与变异验证脚本见 [引擎探针与分析器验证工具](engine-probe-and-analyzer-verification-tools.md)，本模块在整体包结构中的位置见 [打包、环境与验证工具总览](packaging-environment-and-verification-tooling.md)。

## 组件清单与职责

| 文件 | 角色 | 核心职责 |
|------|------|----------|
| `package.json` | npm 清单 / 插件元数据 | 包名与版本、`type: module` 与双入口 `exports`、发布白名单 `files`、运行门槛 `engines`、运行时依赖 `dependencies`、DSH 客户端与 bundle 声明 |
| `cordis.patch.yml` | bundle patch | 随包自动合并进 profile 的 `codewiki` 插件条目（id 固定为 `codewiki`），并在注释中给出两种安装方式与全部配置键说明 |
| `tools/fsoft-engine/setup-env.sh` | 环境构建脚本 | 在插件仓库**之外**创建独立 venv，按冻结快照 `--no-deps` 落盘、`pip check` 验闭合、预下载 tree-sitter grammar、import 冒烟 |
| `tools/fsoft-engine/fixtures/中文 空格 fixture/` | 验证样本仓库 | 含 Python 核心层、Web 层与 artifact 入口脚本及 TypeScript 文件，用于验证中文空格路径下的节点、依赖边与 TS 解析 |
| `tools/fsoft-engine/constraints.txt`、`tools/fsoft-engine/locked-requirements.txt` | 依赖锁定文件 | 与 `setup-env.sh` 配套：前者防止未钉死的间接依赖被升级，后者是已解析完成的完整环境快照（随包发布） |

`index.js` 中的 `Config` schema 是配置键的唯一默认值来源；`cordis.patch.yml` 刻意不重复声明默认值，仅以 `config: {}` 占位。

## 架构与依赖关系

```mermaid
flowchart TB
  subgraph Pkg["发布产物（package.json files 白名单）"]
    PM["package.json\n元数据与入口"]
    PATCH["cordis.patch.yml\nbundle patch"]
    IDX["index.js\n插件主入口 + Config"]
    CLI["client.js\nWeb 客户端"]
    LIB["lib/\nJS 与 Python 引擎适配"]
    BIN["bin/cw.exe, bin/cw\nRust CLI 兜底"]
    ENV["tools/fsoft-engine/setup-env.sh\nconstraints.txt\nlocked-requirements.txt"]
    DOC["docs/, README.md, CHANGELOG.md\nCodeWiki.md, LICENSE"]
  end

  subgraph Host["DSH profile（用户侧）"]
    PROFILE["profile package.json\ndependencies + dsh.profile.bundles"]
    PPROFILE["profile cordis.patch.yml\n同 id 覆盖条目或 file:/// 直挂"]
  end

  subgraph Outside["插件仓库之外的独立运行环境"]
    VENV["venv\nPython 3.10+ 闭合依赖"]
    FSRC["FSoft 源码根\nvendor/fsoft-codewiki 或上游快照"]
    GRAMMAR["tree-sitter-language-pack grammar cache"]
  end

  PM -->|dsh.bundle.patch| PATCH
  PM -->|dsh.client.platform: web| CLI
  PM -->|main / exports| IDX
  PM -->|files 白名单| LIB
  PM -->|files 白名单| BIN
  PM -->|files 白名单| ENV
  PROFILE -->|bundle 自动合并| PATCH
  PPROFILE -->|覆盖 config| IDX
  PPROFILE -->|file:/// 调试直挂| IDX
  PATCH -->|id: codewiki| IDX
  IDX -->|nativeEnginePython 指向| VENV
  ENV -->|创建并填充| VENV
  ENV -->|editable 安装| FSRC
  ENV -->|预下载| GRAMMAR
  VENV -->|lib/engine/python/entry.py| LIB
```

### 包清单（`package.json`）要点

- **身份与协议**：`"name": "@ikliml666/dsh-codewiki"`、`"version": "0.22.1"`、`"private": false`、`"license": "MIT"`、`"type": "module"`。关键词含 `dsh-plugin`、`deepseek-harness`、`cordis`，便于在 `dsh-plugin` topic 下发现。
- **入口与导出**：`main: "index.js"`；`exports` 暴露 `.` → `./index.js`（宿主侧插件）与 `./client` → `./client.js`（浏览器侧设置卡片）。客户端半侧由 `dsh.client.platform: "web"` 声明驱动，宿主扫描到后自动把 `client.js` 送进浏览器；对应 UI 实现见 [UI Webview 客户端](ui-webview-client.md)。
- **发布白名单 `files`**：只包含 `index.js`、`client.js`、`cordis.patch.yml`、`lib`（排除 `!lib/**/__pycache__`）、`bin/cw.exe`、`bin/cw`、`docs`、`tools/fsoft-engine/setup-env.sh`、`tools/fsoft-engine/constraints.txt`、`tools/fsoft-engine/locked-requirements.txt` 以及许可证与文档文件。注意 `tools/fsoft-engine/` 下的探针脚本与 fixture **不在发布包内**，它们属于开发/验收工具，不随 npm 包分发。
- **运行门槛 `engines`**：`node >=24.9.0`、`dsh >=0.2.0-rc.0 <0.5.0-0`。上界的存在是因为未适配的新大版本（如 0.4.0 移除 `Workspace.path`）会让插件静默失效，因此只承诺到实测过的版本区间（预发布参与 semver 匹配）。
- **运行时依赖 `dependencies`**：仅 `@deepseek-ai/schemastery ^3.18.4`（Config schema）与 `@vscode/ripgrep ^1.18.0`（本地源码文件枚举，与 DSH 原生 grep 遵守同一套忽略规则）。`@deepseek-ai/dsh-llm`、`dsh-client-ui-primitives` 以及 `tools`、`systemPrompt`、`webServer`、`agents`、`llm` 等宿主能力均通过运行时注入或宿主依赖提供，不在此声明。
- **bundle 声明**：`dsh.bundle.patch: "./cordis.patch.yml"`，安装为 bundle 时宿主自动合并该 patch。

## 宿主集成与配置入口（`cordis.patch.yml`）

`cordis.patch.yml` 的实质内容只有一条 `insert`：

```yaml
- insert:
    - id: codewiki
      name: "@ikliml666/dsh-codewiki"
      config: {}
```

设计约束与安装形态：

1. **id 唯一且一致**：两种装法都使用 `id: codewiki`。bundle 装法下 `name` 必须是**裸 npm 包名**（`@ikliml666/dsh-codewiki`），不能带 `/dsh` 子路径——客户端半边的激活扫描只认裸包名行；同时 `bundles` 与 `file:///` 直挂不要同时启用，否则同 id 会出现两条 insert。
2. **装法 A（推荐，bundle 依赖）**：在 profile 的 `package.json` 中登记依赖并加入 `dsh.profile.bundles`（如 `link:<本仓库绝对路径>` 或 `github:ikliml666/dsh-codewiki`），在 profile 目录执行 `pnpm install` 后重启 dsh。本文件随包自动合并，无需在 profile 的 `cordis.patch.yml` 里手写 codewiki 条目。bundle 层与 client 半边都只在进程启动时装载，故必须重启。
3. **装法 B（`file:///` 直挂）**：在 profile 的 `cordis.patch.yml` 顶层手写 `- insert: - id: codewiki / name: file:///<本仓库绝对路径>/index.js / config: {}`，适合改插件源码时的本地调试；URL 中的空格写 `%20`。
4. **改配置的方式**：在 profile 自己的 `cordis.patch.yml` 中写**同 id 覆盖条目**（`- id: codewiki` + `config:`），或在插件页 → CodeWiki 详情页通过 `configForms.mutate` 修改。覆盖条目的 `config` 是**整对象替换**，未写的键回落到 `index.js` 中 `Config` 的默认值，不做深合并；所有设置均为 `volatile`，热生效。

### 配置命名空间与关键默认

`cordis.patch.yml` 头部注释按命名空间 `codewiki` 列出配置键，实际默认值与校验范围由 `index.js` 的 `Config` schema 定义。与构建、环境和运行入口直接相关的键如下：

| 配置键 | 默认值 | 作用 |
|--------|--------|------|
| `nativeEngine` | `true` | 编译开关；`true` 时交给上游 FSoft Python 引擎（环境不闭合以 `engine-deps` 明确失败）；`false` 时不编译 |
| `nativeEnginePython` | `''` | venv 解释器**绝对路径**；留空依次回落到环境变量 `DSH_CODEWIKI_PYTHON`、`python`。插件不做「找一个可用解释器」的启发式——猜错会把环境不闭合伪装成引擎故障 |
| `nativeEngineEntry` | `''` | 入口脚本路径，缺省 `lib/engine/python/entry.py` |
| `nativeEngineTimeoutMs` | `0` | 单次引擎调用上限；`0` 表示默认 180 分钟 |
| `binaryPath` | `''` | `cw` 可执行文件路径；留空优先 PATH 里的 `cw`，找不到再用插件自带 `bin/cw.exe` |
| `batchProvider` / `batchModel` | `''` / `''` | 编译模型提供商与模型 id。注释中示例为 `volces-ark` / `glm-5.3-flash`（512k 上下文），但 schema 默认留空，未配置时提交任务显式失败，避免猜错模型导致静默空跑 |
| `serialProjects` | `true` | 单项目串行，同一时刻只推进一个仓库的编译任务 |
| `articleLanguage` | `'中文'` | 文章语言 |
| `techdocs` | `false` | 导出 Backstage TechDocs 站点到 `.codewiki/_techdocs/` |
| `autoCommit` | `true` | 编译完成后自动提交 `.codewiki` 与 `CodeWiki.md` |
| `updateReminder` | `true` | 会话系统提示注入 Wiki 优先指引与维护提醒 |
| `enabled` | `true` | 停用后工具立即报错 |

其余模型档位、并发、本地检索、自动更新与增量阈值配置及消费路径，参见 [扩展编排 API 与 Worker](extension-orchestration-api-and-worker.md) 与 [原生运行时生命周期与快照状态](native-runtime-lifecycle-and-snapshot-state.md)。

### 配置与解释器解析流程

```mermaid
flowchart TD
  A["profile package.json + bundles"] --> B["cordis.patch.yml 自动合并"]
  C["profile cordis.patch.yml 同 id 覆盖"] --> D["插件页 configForms.mutate"]
  B --> E["Config schema 默认值\nindex.js"]
  C --> E
  D --> E
  E --> F["nativeEnginePython 是否为空?"]
  F -->|否| G["使用绝对路径解释器"]
  F -->|是| H["读取环境变量 DSH_CODEWIKI_PYTHON"]
  H --> I["再回落到 PATH 中的 python"]
  G --> J["doctor 探针\nPython 版本 + codewiki 可导入 + pip check"]
  I --> J
  J --> K{"engine-lock.json 指纹比对"}
  K -->|match 或 absent| L["允许运行引擎\n首次确认后写 lock"]
  K -->|drift| M["明确报漂移\n确认后重写 lock"]
  K -->|unhealthy| N["engine-deps 失败\n执行 setup-env.sh 修复"]
```

`doctor` 的只读诊断、`.codewiki/engine-lock.json` 的指纹（引擎版本 + Python 版本 + 上游源码 commit `bfa95b6b…`）与 `writeLock` 的落盘时机详见 [原生运行时生命周期与环境进程](native-runtime-lifecycle-and-snapshot-state-env-and-process.md)。`doctor` 本身不执行 `pip install`，修复环境是 `setup-env.sh` 的职责。

## 原生引擎环境构建（`tools/fsoft-engine/setup-env.sh`）

### 为什么不能直接用 `pip install -r`

上游 FSoft 依赖树里 `openai` / `pydantic-ai-slim` / `pydantic` 的版本约束互相冲突，走正常依赖解析必然 `ResolutionImpossible`（典型报错：`Cannot install ... pydantic-ai-slim==2.61.0 and pydantic-ai-slim[anthropic,cli,evals,google,logfire,mcp,openai,web]==2.61.0 because these package versions have conflicting dependencies`）。而 `locked-requirements.txt` 是一份**已解析完成的完整环境快照**，因此脚本刻意绕过解析，按快照精确落盘，并用 `pip check` 反向验证依赖闭合。

### 用法与参数

```bash
bash tools/fsoft-engine/setup-env.sh <目标目录> <FSoft 源码根> [python 可执行文件]
```

- `TARGET`（必填）：venv 目标目录，脚本**只在插件仓库之外**创建，不把 venv 提进 git，也不碰 DSH 进程自身的 Python。
- `FSOFT_SRC`（必填）：FSoft 源码根，其下必须有 `codewiki/` 包，否则立即 `exit 1`。
- `PY`（可选，默认 `python`）：用于创建 venv 的解释器。

典型示例：

```bash
# 装仓库内 vendor 的那份（含本仓库修复）
bash tools/fsoft-engine/setup-env.sh ../.probe-fsoft/venv ../vendor/fsoft-codewiki
# 装未修改的上游快照，仅用于量「修复前」
bash tools/fsoft-engine/setup-env.sh /tmp/venv-upstream ../.probe-fsoft/src
```

### 执行阶段

```mermaid
flowchart TD
  S["输入校验\nFSOFT_SRC/codewiki 存在\nlocked-requirements.txt 存在"] --> V["创建 venv（若不存在）\n选定 bin/python 或 Scripts/python.exe"]
  V --> P1["step1: pip install --no-deps -c constraints.txt -r locked-requirements.txt\n按冻结快照落盘"]
  P1 --> P2["step2: pip install --no-deps -e FSOFT_SRC\neditable 安装引擎本体"]
  P2 --> P3["step3: pip check\n依赖闭合反向验证"]
  P3 --> P35["step3.5: 预下载 tree-sitter-language-pack grammar\ndart, go, javascript, lean, typescript, vue, zig"]
  P35 --> P4["step4: import 冒烟\ncodewiki, openai, pydantic, tree_sitter, litellm, tiktoken"]
  P4 --> DONE["完成：venv 自包含\n将 venv python 绝对路径填入 nativeEnginePython"]
  P3 -.->|非零| FAIL["set -euo pipefail 立即退出"]
  P4 -.->|非零| FAIL
```

关键细节：

- `set -euo pipefail`：任何一步非零立刻退出，不会出现「半截环境被当成可用」。
- **step1 的 `-c constraints.txt`**：防止冻结清单中未钉死的间接依赖被 pip 升级跑偏；`--disable-pip-version-check -q` 保持输出简洁。
- **step2 不可省略**：`pip freeze` 中不会出现以 editable 方式安装的 `codewiki` 自身（只体现为依赖清单），必须显式 `-e "$FSOFT_SRC"` 把引擎本体装进环境。
- **step3.5 的原因**：`tree-sitter-language-pack` 1.x 不把 grammar 打进 wheel，首次使用时才下载到 `cache_dir()`；Dart / Go / Lean / Vue / Zig 都经它取 parser（纯 JS/TS/Python 走各自的 `tree-sitter-*` 包不受影响）。预下载一次，环境才真正自包含，否则离线机器第一次编译含 `.vue` / `.go` / `.dart` 的仓库会在图阶段以 `GrammarUnavailableError` 失败，而那一步没有网络保证。
- **step4 冒烟**：逐一 `importlib.import_module` 验证 `codewiki`、`openai`、`pydantic`、`tree_sitter`、`litellm`、`tiktoken`。

环境就绪后，把 `<TARGET>/Scripts/python.exe`（Windows）或 `<TARGET>/bin/python`（POSIX）的**绝对路径**写入 `nativeEnginePython`，或设置环境变量 `DSH_CODEWIKI_PYTHON`。运行期若环境不闭合，`doctor` 会给出 `unhealthy` / `probe-failed` 并以 `engine-deps` 明确失败，不会自动执行 `pip install`。

## 验证 fixture：`中文 空格 fixture`

`tools/fsoft-engine/fixtures/中文 空格 fixture/` 是一份刻意放在**中文 + 空格路径**下的最小样本仓库，服务于「阶段 1A：无 LLM 原生依赖图」验收，用来把路径编码问题与图/artifact 采集问题在早期独立暴露出来。

| 文件 | 内容 | 验证目标 |
|------|------|----------|
| `src/core/engine.py` | `Engine` 类（`run()`、`calls` 属性）与 `build_engine()` 构造函数 | 核心模块节点；被 web 层依赖的目标 |
| `src/web/handler.py` | `Handler` 通过 `sys.path` 插入 `src` 后 `from core.engine import Engine, build_engine` | 跨层依赖边 `handler -> engine` |
| `scripts/run.py` | `main(argv)` 导入 `src.web.handler.Handler` 并打印处理结果 | artifact 节点采集 |
| `src/web/task.ts` | `TaskInput`、`normalize()`、`TaskQueue.push()` | TypeScript/JS 分析器在中文空格路径下出节点 |

该 fixture 的默认消费者是 `tools/fsoft-engine/probe-no-llm-graph.py`（`--fixture` 默认值即 `HERE / "fixtures" / "中文 空格 fixture"`），它不碰 DSH 插件、不需要模型或凭证，仅调用 FSoft 的 `handle_analyze_repo`（tree-sitter 静态分析）与 `DependencyGraphBuilder`，逐项判定 R1–R5：

```mermaid
flowchart LR
  F["中文 空格 fixture\nPython + TS + artifact"] --> PROBE["probe-no-llm-graph.py\n--fsoft-src / --fixture / --out"]
  FS["FSoft 源码根\n含 codewiki/ 包"] --> PROBE
  PROBE --> R1["R1 非 error 返回\nsession_id / files"]
  PROBE --> R2["R2 组件与叶子节点 > 0\n含 python 与 typescript"]
  PROBE --> R3["R3 依赖边\nhandler 依赖 engine"]
  PROBE --> R4["R4 workspace 三个 JSON\n存在且可解析"]
  PROBE --> R5["R5 artifact 节点\nscripts/run.py 被采集"]
  R1 --> EXIT["退出码 0 全过 / 2 判据未过 / 3 异常"]
  R2 --> EXIT
  R3 --> EXIT
  R4 --> EXIT
  R5 --> EXIT
```

因为这是整条迁移里唯一完全无模型的一环，先跑通它，才能在后续阶段把「模型链路」与「图/artifact 链路」的故障分开定位。探针家族（图补丁收益与正确性、调用点比对、并行度、扫描扩展性、时序、分析器变异验证）的完整说明见 [引擎探针与分析器验证工具](engine-probe-and-analyzer-verification-tools.md)。

## 与其他模块的关系

- **宿主装载与工具/配置消费**：[扩展编排与任务控制](extension-orchestration-and-job-control.md) 与 [扩展编排 API 与 Worker](extension-orchestration-api-and-worker.md) 使用 `cordis.patch.yml` 注入的 `codewiki` 配置启动服务与注册工具。
- **Python 引擎入口与依赖闭合**：[FSoft Python 运行时](fsoft-engine-python-runtime.md) 与 [原生运行时生命周期与快照状态](native-runtime-lifecycle-and-snapshot-state.md) 依赖本模块构建的 venv 与锁定源码版本。
- **客户端激活**：[UI Webview 客户端](ui-webview-client.md) 由 `package.json` 的 `dsh.client.platform: "web"` + `exports["./client"]` 驱动，并要求 bundle patch 的 `name` 为裸包名。
- **验收工具**：[引擎探针与分析器验证工具](engine-probe-and-analyzer-verification-tools.md) 复用本模块的 fixture 与 `setup-env.sh` 产出的双环境（vendor 快照 vs 上游快照）进行对照验证。

## 快速核对清单

1. 发布前检查 `package.json` 的 `files` 白名单是否覆盖新增加的运行时文件，`engines` 区间是否与已实测的 DSH 版本一致。
2. 安装为 bundle 时确认 `dsh.profile.bundles` 含 `@ikliml666/dsh-codewiki`、执行过 `pnpm install` 并重启 dsh；调试直挂时确认不同时启用 bundle。
3. 原生引擎环境按 `setup-env.sh` 重建，检查 `pip check` 与 6 个模块的 import 冒烟均通过，且 grammar 预下载已完成。
4. `nativeEnginePython` 指向该 venv 的绝对路径（或设置 `DSH_CODEWIKI_PYTHON`），首次运行确认 `.codewiki/engine-lock.json` 的 `upstreamCommit` 与 `lib/engine/manifest.js` 的 `UPSTREAM_COMMIT` 一致。
5. 需要验证中文空格路径的图链路时，运行 `probe-no-llm-graph.py` 并检查 R1–R5 全绿。
