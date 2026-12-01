---
title: 构建与开发基础设施
description: 本模块是 dsh-codewiki 插件的构建、打包、开发与测试基础设施层，负责把插件源码、原生引擎运行时以及 Rust CLI 工具链组织成可安装、可运行的工程。它不是业务逻辑模块，而是支撑其它所有模块（UI 客户端、Job 编排、文档生成引擎、执行运行时）的工程底座。
---

# 构建与开发基础设施

!!! info "Generated documentation"
    This page was written by CodeWiki from the source code at commit [`fa939504`](https://github.com/ikliml666/dsh-codewiki/commit/fa93950490d6ca86f13fdd51085db4c4c0f63713) on 2026-12-01 with `beam-free`. Check the code before relying on details.

## 简介

本模块是 dsh-codewiki 插件的**构建、打包、开发与测试基础设施**层，负责把插件源码、原生引擎运行时以及 Rust CLI 工具链组织成可安装、可运行的工程。它不是业务逻辑模块，而是支撑其它所有模块（UI 客户端、Job 编排、文档生成引擎、执行运行时）的工程底座。

本模块的组成：

- `package.json`：npm 包清单与插件元数据，定义了包名、入口、依赖、files 白名单、引擎版本要求以及 dsh 插件声明（client 平台、bundle patch 路径）。
- `cordis.patch.yml`：插件向宿主（DSH profile）注册 `codewiki` 插件实例的 bundle patch，声明默认配置与安装方式。
- `tools/fsoft-engine/setup-env.sh`：为原生 Python 引擎构造**闭合依赖环境**的一键脚本（阶段 1A），解决 FSoft 依赖树版本冲突。
- `lib/git-paths.js`：git 路径输出的归一与解码工具，供 change-set / apply-plan / manifest / mapping 等模块统一使用，避免路径比较失配。
- `tools/fsoft-engine/` 下的探针与验证脚本：图分析正确性、性能、变异测试等开发期工具。
- 中文空格 fixture：用于验证依赖图分析在非 ASCII / 含空格路径下能正确采集组件与依赖边。

---

## 架构总览

```mermaid
flowchart TB
  subgraph BuildDev["Build & Development Infrastructure"]
    Pkg["package.json<br/>包清单 / 插件元数据"]
    Patch["cordis.patch.yml<br/>bundle 注册 / 默认配置"]
    Setup["setup-env.sh<br/>venv 构造"]
    GitPaths["lib/git-paths.js<br/>路径归一与解码"]
    Probes["probe-*.py<br/>图分析验收探针"]
    Fixture["中文 空格 fixture<br/>非 ASCII 路径测试数据"]
  end

  subgraph Consumers["消费方"]
    UI["ui-client"]
    Jobs["Job_Orchestration"]
    Engine["Documentation_Generation_Engine"]
    Runtime["Execution_Runtime"]
  end

  Pkg -->|exports index.js / client.js| UI
  Pkg -->|bundle patch| Patch
  Patch -->|注册 codewiki 实例| Jobs
  Setup -->|闭合 venv| Runtime
  GitPaths -->|toPosix / decodeGitPath| Engine
  Probes -->|验证| Runtime
  Fixture -->|测试数据| Probes
```

## 数据流：环境构造

```mermaid
flowchart LR
  A["用户调用 setup-env.sh target fsoft-src python"] --> B{"fsoft-src/codewiki 存在?"}
  B -- 否 --> X["退出码 1"]
  B -- 是 --> C["创建 venv（若不存在）"]
  C --> D["step1: pip install --no-deps -c constraints -r locked-requirements"]
  D --> E["step2: pip install --no-deps -e fsoft-src"]
  E --> F["step3: pip check"]
  F --> G["step3.5: 预下载 tree-sitter grammar"]
  G --> H["step4: import 冒烟"]
  H --> I["环境就绪"]
```

## 组件交互：git 路径解码

```mermaid
flowchart TB
  GitOut["git 输出（可能含八进制转义）"] --> QP{"是否带 GIT_QUOTEPATH_OFF?"}
  QP -- 是 --> Posix["toPosix() 归一 POSIX"]
  QP -- 否 --> Decode["decodeGitPath() 解八进制转义"]
  Decode --> Posix
  Posix --> Compare["白名单 / startsWith 比较"]
```

## 探针验收流程

```mermaid
flowchart TB
  Start["开发/CI 触发"] --> P1["probe-no-llm-graph.py<br/>无 LLM 图分析验收"]
  Start --> P2["probe-graph-patch.py<br/>补丁正确性与收益"]
  Start --> P3["probe-graph-timing.py<br/>graph 段耗时"]
  Start --> P4["probe-graph-scan-scaling.py<br/>增长指数 k"]
  Start --> P5["verify-graph-runtime-tests.py<br/>变异测试区分力"]
  P1 --> R1{"R1-R5 全过?"}
  P2 --> R2{"C1-C5 全过?"}
  R1 -- 否 --> Fail["退出码 2/3"]
  R2 -- 否 --> Fail
```

---

## 1. 包清单与插件元数据（package.json）

| 字段 | 值 | 说明 |
|------|----|------|
| `name` | `@ikliml666/dsh-codewiki` | npm 包名，也是 bundle 层激活扫描认的裸包名 |
| `version` | `0.20.6` | 插件版本 |
| `type` | `module` | 全部源码按 ESM 处理 |
| `main` | `index.js` | 插件服务端入口 |
| `exports["./client"]` | `./client.js` | 客户端半侧入口（浏览器） |
| `license` | `MIT` | — |
| `private` | `false` | 公开发布 |

### 1.2 引擎要求

```json
"engines": {
  "node": ">=24.9.0",
  "dsh": ">=0.2.0-rc.0"
}
```

- Node 必须 ≥ 24.9.0（使用了较新的语法与 API）。
- DSH 宿主必须 ≥ 0.2.0-rc.0。`engines.dsh` **刻意不写上界**——写死上界会让插件在新宿主的 bundle 层被整条跳过。

### 1.3 依赖

运行时仅依赖一个第三方包：`@deepseek-ai/schemastery ^3.18.4`（Config schema）。其余宿主能力（工具、子代理、systemPrompt、webServer、agents、llm）全部走注入服务，不 import 宿主实现包，避免版本耦合。客户端半侧额外使用 `@deepseek-ai/dsh-client-ui-primitives`（由宿主注入，不写在 dependencies 里）。

### 1.4 dsh 插件声明

```json
"dsh": {
  "client": { "platform": "web" },
  "bundle": { "patch": "./cordis.patch.yml" }
}
```

- `client.platform: "web"`：客户端半侧跑在浏览器里，宿主扫描到后把 `client.js` 送进浏览器。
- `bundle.patch: "./cordis.patch.yml"`：bundle 层在进程启动时自动把本文件合并进 profile，注册 `codewiki` 插件实例。

### 1.5 files 白名单

打包时只包含运行时必要文件：

```
index.js, client.js, cordis.patch.yml, lib/, bin/cw.exe, bin/cw,
docs/, tools/fsoft-engine/setup-env.sh, tools/fsoft-engine/constraints.txt,
tools/fsoft-engine/locked-requirements.txt, LICENSE, README.md, CHANGELOG.md, CodeWiki.md
```

并显式排除 `lib/**/__pycache__`。探针脚本、fixture、constraints 之外的开发文件不进发布包，但 `setup-env.sh` 与锁文件必须进去，因为用户需要它们自己造 venv。

---

## 2. Bundle Patch（cordis.patch.yml）

### 2.1 作用

`cordis.patch.yml` 是插件向宿主 profile 注册自己并声明默认配置的清单。宿主在启动时按 `package.json` 的 `dsh.bundle.patch` 指向的路径自动合并它，**无需用户在 profile 的 cordis.patch.yml 里手写 codewiki 条目**。

### 2.2 注册条目

```yaml
- insert:
    - id: codewiki
      name: "@ikliml666/dsh-codewiki"
      config: {}
```

- `id` 必须是 `codewiki`（两条装法保持一致）。
- `name` 必须是**裸 npm 包名**（不带 `/dsh` 子路径）：client 半边的激活扫描只认裸包名行。
- `config: {}` 表示全部设置回落到 `index.js` 的 Config 默认值；用户想改哪项就填哪项。

### 2.3 配置命名空间与默认值

设置项全部在 `config` 命名空间 `codewiki` 下，涵盖：

- **模型**：`batchProvider`（默认 volces-ark）、`batchModel`（默认 glm-5.3-flash）、`batchReasoningEffort`、`maxConcurrency`（1–8，默认 2）、`moduleConcurrency`（原生引擎模块并行度，0=跟随 maxConcurrency）、`requestLimit`。
- **产物与提醒**：`articleLanguage`（默认中文）、`updateReminder`（默认开）、`autoCommit`（默认开）、`techdocs`（默认关）、`autoUpdate` / `autoUpdateMin`。
- **原生引擎**：`nativeEngine`（默认 true）、`nativeEnginePython`（venv 解释器绝对路径，留空→env `DSH_CODEWIKI_PYTHON`→`python`）、`nativeEngineEntry`（默认 `lib/engine/python/entry.py`）、`nativeEngineTimeoutMs`（默认 180 分钟）。
- **运行**：`serialProjects`（默认开）、`binaryPath`（cw 路径，留空优先 PATH）。

### 2.4 两种装法

| 装法 | 步骤 | 适用场景 |
|------|------|---------|
| **A. bundle 依赖**（推荐） | profile package.json 加 `@local/dsh-codewiki: link:<绝对路径>` 依赖 + bundles 数组加本包；profile 目录跑一次 `pnpm install`；重启 dsh | 标准本地插件形态 |
| **B. file:/// 直挂** | profile cordis.patch.yml 顶层手写 insert，name 指向 `file:///<绝对路径>/index.js`（空格写 `%20`） | 改插件源码时的本地调试 |

装法 A 下 name 必须是裸 npm 包名；装法 B 下 name 是 file URL。两种装法 id 一致（`codewiki`），且不要同时启用，否则同 id 出现两条 insert。

### 2.5 覆盖语义

用户在 profile 自己的 cordis.patch.yml 里写**同 id 覆盖条目**（非 insert）可以覆盖配置：

```yaml
- id: codewiki
  config: { batchModel: doubao-seed-2.1-lite }
```

覆盖条目的 `config` 是**整对象替换**，不是深合并：没写的键回落到 `index.js` 的 Config 默认值。

---

## 3. 原生引擎环境构造（setup-env.sh）

### 3.1 背景

FSoft 上游依赖树中 `openai` / `pydantic-ai-slim` / `pydantic` 的版本约束互相冲突，用 `pip install -r freeze.txt` 走正常解析必然 `ResolutionImpossible`。冻结清单本身是一个**已解析完成的完整环境快照**，所以脚本不重解析，直接按快照落盘。

### 3.2 用法

```sh
bash tools/fsoft-engine/setup-env.sh <目标目录> <FSoft 源码根> [python 可执行文件]
# 例：bash tools/fsoft-engine/setup-env.sh ../.probe-fsoft/venv ../.probe-fsoft/src
```

参数：

- `$1` 目标目录：venv 落盘位置（不存在则创建）。
- `$2` FSoft 源码根：其下必须有 `codewiki/` 包。
- `$3` Python 可执行文件（默认 `python`）。

### 3.3 执行步骤

1. **校验**：检查 FSoft 源码根下存在 `codewiki/`，检查 `locked-requirements.txt` 存在。
2. **创建 venv**（若目标目录不存在）。
3. **step1 — 按冻结快照落盘**：`pip install --no-deps -c constraints.txt -r locked-requirements.txt`，不重解析，避免必然的 ResolutionImpossible。
4. **step2 — editable 装引擎本体**：`pip install --no-deps -e <FSoft 源码根>`，冻结快照里不会出现 codewiki 自己（editable 安装只在 freeze 中体现为依赖清单）。
5. **step3 — pip check**：反向验证依赖闭合，`--no-deps` 装出来的环境靠这步兜底。
6. **step3.5 — 预下载 tree-sitter-language-pack grammar**：Dart / Go / Lean / Vue / Zig 的分析经它取 parser，pack 1.x 不把 grammar 打进 wheel，首次使用才下载。这里一次下全，环境才自包含，避免离线机器首次编译含 `.vue/.go/.dart` 的仓库在图阶段以 `GrammarUnavailableError` 失败。
7. **step4 — import 冒烟**：`codewiki` / `openai` / `pydantic` / `tree_sitter` / `litellm` / `tiktoken` 全部可 import。

任一步非零立刻退出（`set -euo pipefail`）。

### 3.4 设计约束

- 脚本**只在插件仓库之外**建环境，不把 venv 提进 git，也不碰 DSH 进程的 Python。
- 不做「找一个能用的解释器」的启发式——猜错会把「环境不闭合」伪装成「引擎坏了」。用户必须显式给 `nativeEnginePython` 绝对路径。

---

## 4. Git 路径归一与解码（lib/git-paths.js）

### 4.1 背景

git 的路径输出存在两层落差：

1. **`core.quotepath` 默认 true**：非 ASCII 路径在 `--name-only` / `--name-status` 输出里被写成 `"a/\344\270\255.md"`——八进制字节转义 + 双引号包裹。按字面量比较路径的代码（白名单、`startsWith('.codewiki/')`）会当场失配。
2. **转义按字节**：「解开转义」不能逐字符还原，必须把字节重新拼成 Buffer 再按 UTF-8 解码——一个中文字符是三个 `\NNN`。

### 4.2 导出 API

| 导出 | 说明 |
|------|------|
| `GIT_QUOTEPATH_OFF` | `['-c', 'core.quotepath=false']`，让 git 不做八进制转义的前置参数，必须紧跟 `git` 之后、子命令之前 |
| `toPosix(p)` | 路径归一到 POSIX 分隔符的**唯一实现**。只换分隔符，不 trim、不去 `./`、不做 `path.posix.normalize`（上跳语义由调用方显式判定） |
| `withQuotepathOff(args)` | 给一份 git 参数表前置 quotepath 关闭（已是关闭状态则不重复加） |
| `decodeGitPath(p)` | 解开 git 路径转义；非「双引号包裹的转义串」原样返回（幂等）；解不开一律保守原样返回 |
| `decodeGitPaths(list)` | 一份路径清单的整体解码（保持顺序、丢弃空行） |

### 4.3 双层防御

两层都能独立成立：

- **`GIT_QUOTEPATH_OFF`**：让新发起的 git 调用不再转义（首选，省一次解码）。
- **`decodeGitPath`**：兜住「已经被转义」的输入（旧记录、外部传入的清单、调用方自己 git 调用没带参数），幂等。

只加参数挡不住已写进历史记录的清单；只解码每次都要多绕一层，且 `--name-status` 的 `R100` 行按 tab 切分时引号包裹的路径仍可能带内嵌转义。

### 4.4 toPosix 收口原因

`String(p ?? '').replace(/\\/g, '/')` 曾在 apply-plan / manifest / mapping / native-state / output / quality-gate 六个模块里各抄一份。收口到此处后，「Windows 反斜杠要不要归一」这件事只有唯一实现，避免同一条路径在两份报告里不相等。

---

## 5. 原生引擎探针与验证脚本

### 5.1 probe-no-llm-graph.py

**目的**：无 LLM 的原生依赖图（`handle_analyze_repo`）在中文/空格路径下跑通的引擎侧验收。

**判据**（全部必须为真，退出码 0=全过 / 2=判据未过 / 3=异常）：

- R1：`handle_analyze_repo` 返回非 error JSON，含 `session_id` / `files`。
- R2：组件数 > 0，叶子节点数 > 0，语言集合含 python 与 typescript。
- R3：依赖图里存在 `core.engine -> web.handler` 方向的边（web 依赖 core）。
- R4：workspace 里的 `component_index.json` / `leaf_nodes.json` / `summary.json` 真实存在且可解析。
- R5：artifact 采集到 `scripts/run.py`（artifact 节点存在）。

用法：`python probe-no-llm-graph.py --fsoft-src <FSoft 仓库根> --fixture <被测小仓库> --out <工作目录>`。

### 5.2 probe-graph-patch.py

**目的**：验证 `lib/engine/python/graph_runtime.py` 的性能补丁在真实上游源码树上的正确性与收益。

把同一个仓库的依赖图构建跑两遍（未打补丁 vs 打补丁），逐项比对两份图，最后打印耗时。

**判据**（退出码 0=全过 / 2=判据未过 / 3=异常）：

- C1：组件集合完全相同（数量 + 每一个 id）。
- C2：每个组件的 `dependsOn` 集合完全相同。
- C3：每个组件的 `component_type` / `relative_path` 完全相同。
- C4：叶子节点集合完全相同。
- C5：五条补丁**各自**都装上了（不是「至少装上一条」）。

用法：`python probe-graph-patch.py --fsoft-src ../.probe-fsoft/src --repo . --out /tmp/graph-patch`。

### 5.3 probe-graph-timing.py

**目的**：在任意仓库上单独测量 graph 段耗时（不依赖 DSH、不需要模型），判断某个语言分析器在真实仓库上的实际开销。

选项：`--patch` 装插件侧 graph_runtime 补丁后再测；`--per-language` 按语言汇总每个文件的解析耗时（只列最慢 15 个文件）。

### 5.4 probe-graph-scan-scaling.py

**目的**：按语言测量 graph 扫描的增长指数 k（`docs/graph-scan-hotspots.md` 的复现脚本）。

对每种语言合成「一个对象 + N 个调用点」的源码，按 N = 100/400/1600 跑该语言的公开入口，用 `log(t1600/t100)/log(16)` 反推 k。覆盖 15 种语言（js/ts/rust/java/kotlin/csharp/cpp/scala/ruby/go/dart/zig/php/c）。

用法：`python probe-graph-scan-scaling.py --fsoft-src .probe-fsoft/src [--lang rust] [--json]`。

### 5.5 verify-graph-runtime-tests.py

**目的**：对 graph_runtime 的补丁逐个做变异，验证 `test-graph-runtime.py` 会因此变红——把「断言有区分力」变成可执行的事实。

对源码做一处定点变异 → 跑测试 → 期望**非零退出**。任何一条变异跑出绿色，脚本自己以非零码结束。脚本退出时一定把源码还原（包括中途失败）。

用法：`python verify-graph-runtime-tests.py --fsoft-src .probe-fsoft/src`。

退出码：0=每条变异都让测试变红；1=有变异跑出了绿；3=环境问题。

---

## 6. 中文空格 Fixture

路径：`tools/fsoft-engine/fixtures/中文 空格 fixture/`

用于验证依赖图分析在**非 ASCII / 含空格路径**下能正确采集组件与依赖边。包含：

- `scripts/run.py`：Python 入口脚本（artifact 类），验证 artifact 节点采集。
- `src/core/engine.py`：`Engine` 类 + `build_engine`，被 web 层依赖。
- `src/web/handler.py`：`Handler` 类，依赖 `core.engine`，验证依赖边 `core.engine -> web.handler`。
- `src/web/task.ts`：`TaskQueue` 类 + `push` 方法，验证 TS/JS 分析器在中文空格路径下也能出节点。

probe-no-llm-graph.py 默认以此 fixture 为被测仓库，判据 R3 即要求存在 `core.engine -> web.handler` 方向的边，R5 要求 artifact 节点 `scripts/run.py` 存在。

---

## 7. 与其它模块的关系

| 模块 | 关系 |
|------|------|
| [Documentation_Generation_Engine 模块概览](Documentation_Generation_Engine.md) | 本模块的 `lib/git-paths.js::toPosix` 被 apply-plan / manifest / mapping / native-state / output / quality-gate 等子模块统一使用；探针脚本验证其原生引擎依赖图 |
| [Execution_Runtime___Vendored_Engine 概览](Execution_Runtime___Vendored_Engine.md) | `setup-env.sh` 为该模块的 Python 引擎构造闭合环境；`probe-*` 脚本验证其图分析正确性与性能 |
| [作业编排与状态管理（Job Orchestration & State Management）](Job_Orchestration___State_Management.md) | 本模块声明的 `nativeEnginePython` / `nativeEngineEntry` 等配置被 job 编排读取并传给引擎 |
| [ui-client（浏览器半侧客户端）](ui-client.md) | `package.json` 的 `dsh.client.platform: "web"` + `exports["./client"]` 驱动客户端半侧装载 |

---

## 8. 开发与验证

- 改完跑 `node --check index.js client.js`。
- 设置页需重启 dsh 后在插件页实测。
- 行为变更与验收记录写在 [CHANGELOG.md](CHANGELOG.md)。
- 原生引擎环境按 `tools/fsoft-engine/setup-env.sh` 构造，详见 README「运行要求」。
- 图分析性能热点详见 `docs/graph-scan-hotspots.md`（仓库内）。

??? abstract "Documented components (29)"
    - [`cordis.patch.yml`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/cordis.patch.yml) — `cordis.patch.yml`
    - [`package.json`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/package.json) — `package.json`
    - [`setup-env.sh`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/tools/fsoft-engine/setup-env.sh) — `tools/fsoft-engine/setup-env.sh`
    - [`decodeGitPath`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/lib%5Cgit-paths.js) — `lib\git-paths.js`
    - [`main`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/tools%5Cfsoft-engine%5Cfixtures%5C%E4%B8%AD%E6%96%87%20%E7%A9%BA%E6%A0%BC%20fixture%5Cscripts%5Crun.py) — `tools\fsoft-engine\fixtures\中文 空格 fixture\scripts\run.py`
    - [`Engine`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/tools%5Cfsoft-engine%5Cfixtures%5C%E4%B8%AD%E6%96%87%20%E7%A9%BA%E6%A0%BC%20fixture%5Csrc%5Ccore%5Cengine.py) — `tools\fsoft-engine\fixtures\中文 空格 fixture\src\core\engine.py`
    - [`Handler`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/tools%5Cfsoft-engine%5Cfixtures%5C%E4%B8%AD%E6%96%87%20%E7%A9%BA%E6%A0%BC%20fixture%5Csrc%5Cweb%5Chandler.py) — `tools\fsoft-engine\fixtures\中文 空格 fixture\src\web\handler.py`
    - [`TaskQueue`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/tools%5Cfsoft-engine%5Cfixtures%5C%E4%B8%AD%E6%96%87%20%E7%A9%BA%E6%A0%BC%20fixture%5Csrc%5Cweb%5Ctask.ts) — `tools\fsoft-engine\fixtures\中文 空格 fixture\src\web\task.ts`
    - [`TaskQueue.push`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/tools%5Cfsoft-engine%5Cfixtures%5C%E4%B8%AD%E6%96%87%20%E7%A9%BA%E6%A0%BC%20fixture%5Csrc%5Cweb%5Ctask.ts) — `tools\fsoft-engine\fixtures\中文 空格 fixture\src\web\task.ts`
    - [`main`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/tools%5Cfsoft-engine%5Cprobe-no-llm-graph.py) — `tools\fsoft-engine\probe-no-llm-graph.py`
    - [`main`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/tools%5Cfsoft-engine%5Cprobe-graph-patch.py) — `tools\fsoft-engine\probe-graph-patch.py`
    - [`main`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/tools%5Cfsoft-engine%5Cprobe-graph-timing.py) — `tools\fsoft-engine\probe-graph-timing.py`
    - [`_c`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/tools%5Cfsoft-engine%5Cprobe-graph-scan-scaling.py) — `tools\fsoft-engine\probe-graph-scan-scaling.py`
    - [`_cpp`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/tools%5Cfsoft-engine%5Cprobe-graph-scan-scaling.py) — `tools\fsoft-engine\probe-graph-scan-scaling.py`
    - [`_csharp`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/tools%5Cfsoft-engine%5Cprobe-graph-scan-scaling.py) — `tools\fsoft-engine\probe-graph-scan-scaling.py`
    - [`_dart`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/tools%5Cfsoft-engine%5Cprobe-graph-scan-scaling.py) — `tools\fsoft-engine\probe-graph-scan-scaling.py`
    - [`_go`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/tools%5Cfsoft-engine%5Cprobe-graph-scan-scaling.py) — `tools\fsoft-engine\probe-graph-scan-scaling.py`
    - [`_java`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/tools%5Cfsoft-engine%5Cprobe-graph-scan-scaling.py) — `tools\fsoft-engine\probe-graph-scan-scaling.py`
    - [`_js`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/tools%5Cfsoft-engine%5Cprobe-graph-scan-scaling.py) — `tools\fsoft-engine\probe-graph-scan-scaling.py`
    - [`_kotlin`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/tools%5Cfsoft-engine%5Cprobe-graph-scan-scaling.py) — `tools\fsoft-engine\probe-graph-scan-scaling.py`
    - [`_php`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/tools%5Cfsoft-engine%5Cprobe-graph-scan-scaling.py) — `tools\fsoft-engine\probe-graph-scan-scaling.py`
    - [`_ruby`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/tools%5Cfsoft-engine%5Cprobe-graph-scan-scaling.py) — `tools\fsoft-engine\probe-graph-scan-scaling.py`
    - [`_rust`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/tools%5Cfsoft-engine%5Cprobe-graph-scan-scaling.py) — `tools\fsoft-engine\probe-graph-scan-scaling.py`
    - [`_scala`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/tools%5Cfsoft-engine%5Cprobe-graph-scan-scaling.py) — `tools\fsoft-engine\probe-graph-scan-scaling.py`
    - [`_ts`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/tools%5Cfsoft-engine%5Cprobe-graph-scan-scaling.py) — `tools\fsoft-engine\probe-graph-scan-scaling.py`
    - [`_zig`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/tools%5Cfsoft-engine%5Cprobe-graph-scan-scaling.py) — `tools\fsoft-engine\probe-graph-scan-scaling.py`
    - [`main`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/tools%5Cfsoft-engine%5Cprobe-graph-scan-scaling.py) — `tools\fsoft-engine\probe-graph-scan-scaling.py`
    - [`main`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/tools%5Cfsoft-engine%5Cverify-graph-runtime-tests.py) — `tools\fsoft-engine\verify-graph-runtime-tests.py`
    - [`run_test`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/tools%5Cfsoft-engine%5Cverify-graph-runtime-tests.py) — `tools\fsoft-engine\verify-graph-runtime-tests.py`

