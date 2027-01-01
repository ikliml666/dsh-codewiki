---
title: 构建、打包与配置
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
fsoft_page: Build,_packaging_and_configuration.md
---
# 构建、打包与配置

本模块描述 `@ikliml666/dsh-codewiki` 的**包形态、安装装载方式、配置契约以及原生引擎运行环境准备**。它不包含编译算法本身，而是回答「插件如何被 dsh 宿主发现与装载」「用户在 profile 里怎么配置和覆盖」「本机 Python 引擎环境如何以可复现、闭合的方式建起来」以及「这些配置与环境假设由哪些 fixture 与验证工具兜底」。

编译流水线的运行时裁决、质量门与落地逻辑见 [Documentation_production_workflow.md](documentation-production-workflow.md)；扩展入口与工具/任务控制见 [Extension_entry_point_and_job_controls.md](extension-entry-point-and-job-controls.md)；浏览器半侧的设置卡片与面板见 [Web_client_panel.md](web-client-panel.md)；原生 Python 入口、分析器与图探针见 [Native_workspace_analysis,_search,_and_validation_toolchain.md](native-workspace-analysis-search-and-validation-toolchain.md)。

---

## 1. 模块组成与职责

| 文件 | 角色 | 关键职责 |
|------|------|----------|
| `package.json` | npm 包清单 / dsh 包声明 | 定义包名、版本、入口与 `exports`、发布白名单 `files`、运行时 `engines`、依赖、以及 `dsh.client` / `dsh.bundle.patch` 装载元数据 |
| `cordis.patch.yml` | bundle patch | 随包自动合并进 profile 的 cordis 插件条目；集中说明两种安装方式、配置命名空间 `codewiki` 与全部设置项 |
| `tools/fsoft-engine/setup-env.sh` | 环境构建脚本 | 在插件仓库之外创建独立 venv，以「冻结快照 + 约束文件」方式落地 FSoft 引擎依赖，并做闭合与导入验收 |
| `tools/fsoft-engine/locked-requirements.txt`、`tools/fsoft-engine/constraints.txt` | 环境锁与约束 | 冻结的完整依赖快照与防间接依赖升级跑偏的约束清单（由 `setup-env.sh` 读取） |
| `tools/fsoft-engine/fixtures/中文 空格 fixture/...` | 测试夹具 | 含中文与空格路径的最小多语言仓库，验证依赖图、artifact 节点、跨语言依赖边与非 ASCII 路径处理 |

---

## 2. 整体架构与装载链路

插件以 **npm 包 + cordis bundle** 形态接入 DeepSeek Harness。宿主在进程启动时读取 profile 的 `package.json` 与 `cordis.patch.yml`，合并 bundle patch，然后分别装载服务端入口 `index.js` 与浏览器半侧 `client.js`。

```mermaid
flowchart TD
  A["Profile 目录<br/>package.json + cordis.patch.yml"] --> B["pnpm install<br/>建立 node_modules link"]
  B --> C["dsh 进程启动"]
  C --> D["dsh.bundle.patch = ./cordis.patch.yml"]
  D --> E["合并 insert 条目 id: codewiki"]
  E --> F["服务端加载 index.js<br/>apply(ctx, config)"]
  E --> G["客户端扫描 dsh.client.platform = web<br/>加载 exports[./client] = client.js"]
  F --> H["Config schema 校验与默认值<br/>命名空间 codewiki"]
  G --> I["设置页 CodewikiCard + 侧边栏面板"]
  F --> J["工具 / webServer / 自动调度 / 提醒"]
  J --> K["nativeEngine 通道<br/>lib/engine/native-run.js"]
  K --> L["lib/engine/python/entry.py<br/>子进程"]
  L --> M["独立 venv<br/>tools/fsoft-engine/setup-env.sh 创建"]
```

关键约束（均来自 `cordis.patch.yml` 与 `README.md`）：

- **bundle 层与 client 半边只在进程启动时装载**，因此修改 `package.json` / `dsh.profile.bundles` / 安装方式之后必须**重启 dsh**；而 `Config` 里的所有配置字段都是 `volatile`，改完即热生效，无需重启。
- **插件 id 固定为 `codewiki`**，两种安装方式保持一致。服务端 patch 条目的 `name` 在 bundle 装法下必须是**裸 npm 包名** `"@ikliml666/dsh-codewiki"`，不能带 `/dsh` 子路径，因为 client 半边的激活扫描只认裸包名行。
- **浏览器半侧由包声明驱动**：`package.json` 中 `dsh.client.platform: "web"` 与 `exports["./client"]: "./client.js"` 共同触发宿主把 `client.js` 送进浏览器；`client.js` 内的 `window.__ModuleLoader__.load({ id: '@ikliml666/dsh-codewiki', ... })` 与包 `name` 一致（按 `nearestPackage` 的 `name` 校验注册者）。

---

## 3. 打包清单：`package.json`

### 3.1 身份与入口

| 字段 | 值 | 含义 |
|------|----|------|
| `name` | `@ikliml666/dsh-codewiki` | 包名，也是 client 模块注册 id |
| `version` | `0.22.1` | 当前版本 |
| `type` | `module` | ESM |
| `main` | `index.js` | 服务端入口，导出 `name`、`Config`、`apply` 等 |
| `exports` | `"."` → `./index.js`；`"./client"` → `./client.js` | 双入口：宿主服务端与浏览器半侧 |
| `license` | `MIT` | 开源许可 |
| `private` | `false` | 可发布 |

`description` 明确本包定位：仓库级代码 wiki 编译器，把仓库编译为 `.codewiki/` 下互相链接的 Markdown 文章，带侧边栏面板；默认通道驱动上游 FSoft-AI4Code/CodeWiki Python 引擎（需本机 Python 3.10+ 与闭合依赖环境），无法运行它的宿主保留最小内置 Node 通道。

### 3.2 发布白名单 `files`

发布时只包含以下条目，避免把 venv、缓存、探针脚本与夹具打进包：

```text
index.js, client.js, cordis.patch.yml, lib, !lib/**/__pycache__,
bin/cw.exe, bin/cw, docs,
tools/fsoft-engine/setup-env.sh,
tools/fsoft-engine/constraints.txt,
tools/fsoft-engine/locked-requirements.txt,
LICENSE, README.md, CHANGELOG.md, CodeWiki.md
```

注意几点：

- `tools/fsoft-engine/` 下**只白名单三个文件**（`setup-env.sh`、`constraints.txt`、`locked-requirements.txt`）。`probe-graph-*.py`、`test-vendored-analyzers.py`、`verify-vendored-analyzers.py` 以及 `fixtures/中文 空格 fixture/` 仅存在于源码仓库，用于开发与验收，不随 npm 包分发。
- `bin/cw.exe` 与 `bin/cw` 是随包携带的 Rust CLI `cw` 兜底产物，使 Windows 用户无需安装 Rust 工具链；`binaryPath` 留空时优先用 `PATH` 里的 `cw`，找不到才回退到插件自带 `bin/cw.exe`。
- `lib/**/__pycache__` 显式排除，避免 Python 字节码污染发布包。

### 3.3 运行时约束与依赖

| 字段 | 值 | 说明 |
|------|----|------|
| `engines.node` | `>=24.9.0` | Node 版本下限 |
| `engines.dsh` | `>=0.2.0-rc.0 <0.5.0-0` | 覆盖 0.2.x / 0.3.x / 0.4.0 预发布与正式版；设上界是为了避免未适配的新大版本（如 0.4.0 移除 `Workspace.path`）静默失效 |
| `dependencies` | `@deepseek-ai/schemastery: ^3.18.4`、`@vscode/ripgrep: ^1.18.0` | 前者定义 `Config` schema，后者提供与原生 grep 一致的 `rg --files` 源码枚举 |

宿主侧能力（工具、子代理、`systemPrompt`、`webServer`、`agents`、`llm`、客户端 UI 原语）通过注入服务或浏览器 `require` 获取，不 import 宿主实现包；`@deepseek-ai/dsh-llm` 仅供模型桥，不保存任何 API Key。

### 3.4 dsh 元数据

```json
"dsh": {
  "client": { "platform": "web" },
  "bundle": { "patch": "./cordis.patch.yml" }
}
```

`dsh.bundle.patch` 使 `cordis.patch.yml` 随包自动合并进 profile，这就是「装法 A 无需在 profile 的 patch 里手写 codewiki 条目」的机制来源。

---

## 4. 安装方式与 cordis patch

`cordis.patch.yml` 顶部注释与末尾 `insert` 定义了两种安装方式：

### 装法 A：bundle 依赖（推荐）

1. 在 profile 的 `package.json` 中登记依赖与 bundle：

   ```jsonc
   {
     "dependencies": {
       "@local/dsh-codewiki": "link:<本仓库绝对路径>"
     },
     "dsh": {
       "profile": {
         "bundles": ["@local/dsh-codewiki"]
       }
     }
   }
   ```

   （从 GitHub 安装时依赖写 `"dsh-codewiki": "github:ikliml666/dsh-codewiki"`，bundles 里加 `"@ikliml666/dsh-codewiki"`。）

2. 在 profile 目录执行 `pnpm install` 建立 `node_modules` 里的 link，然后重启 dsh。
3. 不需要在 profile 的 `cordis.patch.yml` 里再写 `codewiki` 条目：插件自带的 `cordis.patch.yml` 会被自动合并，其正文为：

   ```yaml
   - insert:
       - id: codewiki
         name: "@ikliml666/dsh-codewiki"
         config: {}
   ```

4. 修改配置时，在 profile 自己的 `cordis.patch.yml` 里写**同 id 覆盖条目**：

   ```yaml
   - id: codewiki
     config:
       batchModel: doubao-seed-2.1-lite
   ```

   **重要语义**：同 id 覆盖条目的 `config` 是**整对象替换**，不是与 bundle 层 `config: {}` 深合并；未写的键回落到 `index.js` 的 `Config` 默认值。

### 装法 B：`file:///` 直挂（本地调试）

不装依赖、不碰 profile 的 `package.json`，直接在 profile 的 `cordis.patch.yml` 顶层追加：

```yaml
- insert:
    - id: codewiki
      name: file:///<本仓库绝对路径>/index.js   # URL 中空格写 %20
      config: {}
```

装法 B 下不要同时启用 bundle（`bundles` 中不要有本包），否则同 id 会出现两条 `insert`。

```mermaid
flowchart TD
  subgraph A["装法 A：bundle 依赖"]
    A1["profile/package.json<br/>dependencies + dsh.profile.bundles"] --> A2["pnpm install"]
    A2 --> A3["bundle patch 自动合并<br/>cordis.patch.yml insert"]
    A3 --> A4["profile patch 同 id 覆盖 config<br/>整对象替换"]
  end
  subgraph B["装法 B：file:/// 直挂"]
    B1["profile/cordis.patch.yml<br/>insert id: codewiki"] --> B2["name: file:///.../index.js<br/>空格写 %20"]
  end
  A4 --> C["id: codewiki"]
  B2 --> C
  C --> D["Config schema 默认 + 插件页设置"]
```

---

## 5. 配置契约：`codewiki` 命名空间

`cordis.patch.yml` 注释给出设置项清单，真正的 schema、默认值与说明在 `index.js` 的 `export const Config = z.object({ ... })`（使用 `@deepseek-ai/schemastery`）。所有字段均为 `.volatile()`，通过 `configForms.mutate` 或 patch 文件修改后热生效。

### 5.1 配置项分组

| 分组 | 配置项 | 默认值 | 说明 |
|------|--------|--------|------|
| 模型 | `batchProvider` / `batchModel` | `""` / `""` | 编译模型提供商与模型 id，须为模型设置里已注册的 provider；留空在提交任务时显式报错，不静默失败 |
| 模型 | `batchReasoningEffort` | `""` | 思考程度档位 id，留空用模型默认档；可选值由 `/api/codewiki/model-efforts` 实时读取 |
| 模型 | `fallbackProvider` / `fallbackModel` / `fallbackReasoningEffort` | `""` | 备选模型：主模型限流、渠道拒绝、鉴权/不存在错误、持续故障或连续空产出时自动切换 |
| 模型 | `effortByStage` | `{}` | 按 `graph` / `cluster` / `articles` / `proofread` / `validate` / `index` / `baseline` / `commit` 分环节设档位，缺省用 `batchReasoningEffort` 兜底 |
| 模型 | `requestLimit` | `300` | 单模块写作 LLM 请求上限，硬顶 1000；撞预算的叶子由插件层扩容预算补全 |
| 模型 | `emptyStreakLimit` | `3` | 连续空产出熔断阈值（0–20，0 关闭） |
| 通道与并发 | `nativeEngine` | `true` | 编译开关，走上游 FSoft Python 引擎；环境不闭合以 `engine-deps` 明确失败 |
| 通道与并发 | `nativeEnginePython` | `""` | venv 解释器绝对路径；留空依次读 `DSH_CODEWIKI_PYTHON`、`python`；不做「找一个能用的解释器」的启发式 |
| 通道与并发 | `nativeEngineEntry` | `""` | 入口脚本路径，默认 `lib/engine/python/entry.py`（常量 `DEFAULT_ENGINE_ENTRY`） |
| 通道与并发 | `nativeEngineTimeoutMs` | `0` | 单次引擎调用上限，0 表示用默认 180 分钟（`DEFAULT_ENGINE_TIMEOUT_MS`，真机全量约 174 分钟） |
| 通道与并发 | `serialProjects` / `parallelProjects` | `true` / `2` | 单项目串行（其余排队）；关闭串行后并行仓库上限 1–4 |
| 通道与并发 | `binaryPath` | `""` | `cw` 可执行文件路径，留空优先 PATH 中的 `cw`，再回退 `bin/cw.exe` |
| 检索 | `searchEnabled` / `semanticEnabled` / `searchIndexWaitMs` | `true` / `false` / `5000` | 本地索引检索总开关、语义预留开关、首次结构索引等待预算（毫秒） |
| 产物与提醒 | `articleLanguage` | `中文` | 文章语言 |
| 产物与提醒 | `updateReminder` | `true` | 会话系统提示注入 CodeWiki 优先指引与维护提醒（仅当仓库根存在 `CodeWiki.md`） |
| 产物与提醒 | `autoCommit` | `true` | 编译完成后自动提交 `.codewiki` 与 `CodeWiki.md` |
| 产物与提醒 | `techdocs` | `false` | 额外导出 Backstage TechDocs 站点到 `.codewiki/_techdocs/` |
| 产物与提醒 | `excludePaths` | `""` | 排除清单（换行/分号/逗号分隔的绝对路径） |
| 调度 | `autoUpdate` / `autoUpdateMin` | `false` / `30` | 自动更新开关与扫描间隔（分钟，最小 5） |
| 调度 | `mainBranchOnly` | `true` | 仅在主分支编译 |
| 调度 | `workspaceOnly` | `true` | 任务页只显示已添加 dsh 工作区内的任务 |
| 增量策略 | `updateRung` | `""` | 上游增量档位：3 默认、3b 两跳、2 叶子重写、1 纯规则、0 退化全量 |
| 增量策略 | `updateTauNb` / `updateTauGrow` / `updateTauFull` / `updateTauTree` | `""` | 增量阈值（0–1），留空用上游默认 0.5 / 0.33 / 0.5 / 0.3 |

### 5.2 默认值口径与废弃键诊断

`cordis.patch.yml` 的注释仍保留历史表述「`batchProvider` 默认 `volces-ark`、`batchModel` 默认 `glm-5.3-flash`」，但当前 `index.js` 的 `Config` schema 中这两项默认均为空字符串——这是有意设计：模型目录、凭证与上下文窗口随环境不同，猜错会表现为上游 HTTP 200 + 空内容静默空跑；留空则在提交任务时显式报错。**以 `Config` schema 为准**，设置页表单与 `liveConfig` 都读取该 schema。

由于 schemastery 对未知键既不报错也不清理，`index.js` 在 `apply(ctx, config)` 启动时调用 `warnRetiredConfigKeys(ctx, config)`，用 `retiredConfigKeys(raw)` 对比 raw 配置键集与 `Config.dict` 键集，发现升级后删除/改名的旧键（如 `sessionTier` 与 `big*` 系列）即以 `ctx.logger.warn` 提示清理位置与恢复路径，避免「用户调整的设置悄悄回到默认」成为失联故障。

### 5.3 配置解析流程

```mermaid
flowchart LR
  P["profile/cordis.patch.yml<br/>同 id 覆盖条目"] --> R["raw config 对象"]
  S["index.js Config schema<br/>schemastery"] --> D["默认值"]
  R --> W["retiredConfigKeys<br/>启动告警"]
  R --> L["liveConfig(config)"]
  D --> L
  L --> C["运行期配置<br/>autoScan / JobService / native-run"]
  F["插件页 configForms.mutate"] --> R
```

配置与运行期行为的接线细节见 [Extension_entry_point_and_job_controls.md](extension-entry-point-and-job-controls.md)；设置页字段与中英文词典见 [Web_client_panel.md](web-client-panel.md)。

---

## 6. 原生引擎环境构建：`setup-env.sh`

默认通道把上游 FSoft Python 引擎作为子进程驱动，要求 **Python 3.10+ 独立 venv** 且 `python -m pip check` 零破损。因为上游依赖树中 `openai` / `pydantic-ai-slim` / `pydantic` 的版本约束互相冲突，直接 `pip install -r freeze.txt` 必然 `ResolutionImpossible`（实测 `Cannot install ... pydantic-ai-slim==2.61.0 and pydantic-ai-slim[...] ==2.61.0 because these package versions have conflicting dependencies`），`tools/fsoft-engine/setup-env.sh` 采用「已解析完成的完整环境快照」策略，不重解析。

### 6.1 用法与前置条件

```bash
bash tools/fsoft-engine/setup-env.sh <目标目录> <FSoft 源码根> [python 可执行文件]
```

| 参数 | 必填 | 说明 |
|------|------|------|
| `<目标目录>` | 是 | venv 目标路径；建议位于插件仓库**之外**，不把 venv 提进 git，也不碰 DSH 进程自身的 Python |
| `<FSoft 源码根>` | 是 | 必须包含 `codewiki/` 包；正常用仓库内 vendor 源码 `../vendor/fsoft-codewiki`（含本仓库修复），对照量「修复前」可用未修改的上游快照 |
| `[python]` | 否 | 基础解释器，默认 `python` |

脚本读取同目录的 `locked-requirements.txt` 与 `constraints.txt`；前者缺失立即报错退出。示例：

```bash
bash tools/fsoft-engine/setup-env.sh ../.probe-fsoft/venv ../vendor/fsoft-codewiki
bash tools/fsoft-engine/setup-env.sh /tmp/venv-upstream ../.probe-fsoft/src
```

### 6.2 执行流程（阶段 1A）

```mermaid
flowchart TD
  S["开始<br/>set -euo pipefail"] --> V1["校验 FSOFT_SRC/codewiki 存在<br/>校验 locked-requirements.txt 存在"]
  V1 --> V2["打印基础 python 版本<br/>目标目录不存在则 python -m venv"]
  V2 --> VP["定位 VPY<br/>bin/python 或 Scripts/python.exe"]
  VP --> P1["step1: pip install --no-deps -c constraints.txt -r locked-requirements.txt<br/>按冻结快照落盘，不重解析"]
  P1 --> P2["step2: pip install --no-deps -e FSOFT_SRC<br/>editable 安装引擎本体"]
  P2 --> P3["step3: pip check<br/>反向验证依赖闭合"]
  P3 --> P35["step3.5: 预下载 tree-sitter-language-pack grammar<br/>dart / go / javascript / lean / typescript / vue / zig"]
  P35 --> P4["step4: import 冒烟<br/>codewiki / openai / pydantic / tree_sitter / litellm / tiktoken"]
  P4 --> E["完成：环境在 TARGET"]
```

每一步说明：

1. **step1 冻结快照落盘**：`--no-deps` 配合 `-c "$CONSTRAINTS" -r "$LOCKED"`，精确复制已验证环境组合；约束文件防止清单里未钉死的间接依赖被 pip 升级跑偏。`locked-requirements.txt` 是按 `pip freeze` 逐行落盘的清单，而非从 `pyproject` 重新解析；其中 `coding-agent-wrapper==0.1.9`、`typer==0.27.3`、`shellingham==1.5.4` 是 2026-12 从零重建时补齐的缺失依赖，否则 `pip check` 在任何源码上都会失败。升级上游时若 `pyproject` 变化需复核这三条。
2. **step2 editable 安装引擎本体**：`pip freeze` 中不会出现 editable 安装的 `codewiki` 本身，只体现为依赖清单，因此必须显式 `pip install --no-deps -e "$FSOFT_SRC"` 把源码装进环境。
3. **step3 依赖闭合验收**：`--no-deps` 装出来的环境靠 `pip check` 兜底。
4. **step3.5 预下载 grammar**：`tree-sitter-language-pack` 1.x 不把 grammar 打进 wheel，首次使用才下载到 `cache_dir()`。Dart / Go / Lean / Vue / Zig 走它取 parser（纯 JS/TS/Python 走各自的 `tree-sitter-*` 包）。一次下全，离线机器首次编译含 `.vue` / `.go` / `.dart` 的仓库才不会在图阶段以 `GrammarUnavailableError` 失败。
5. **step4 import 冒烟**：依次 `importlib.import_module` 六个关键模块，任何一步非零因 `set -euo pipefail` 立即退出。

### 6.3 与 doctor / engine-lock 的关系

`setup-env.sh` 只负责**建环境**，不做运行期修改。`lib/engine/manifest.js` 的 `doctor` 是**只读诊断**：探测引擎版本、Python 版本、`pip check` 闭合状态，结合显式常量 `UPSTREAM_COMMIT`（当前为 `bfa95b6b201a12164e8713d4a802639a1c9a6dbe`）算出指纹，与 `.codewiki/engine-lock.json` 比对；不一致或依赖不闭合时，`lib/engine/native-run.js` 直接以 `engine-deps` 失败，**不跑引擎、也不自动 pip install**。因此升级上游源码的正确流程是「改 `UPSTREAM_COMMIT` + 复核锚点 + 用 `setup-env.sh` 重建 venv + 跑契约测试」，而不是「pip install 到最新版再祈祷」。

另外，`lib/engine/python/entry.py` 在 Windows 上把 stdin/stdout/stderr 钉成 UTF-8，并给 `subprocess.Popen.__init__` 打默认 UTF-8 补丁，保证含中文与空格的仓库路径能正确进出子进程及上游 `text=True` 调用。详见 [Native_workspace_analysis,_search,_and_validation_toolchain.md](native-workspace-analysis-search-and-validation-toolchain.md)。

---

## 7. 中文空格路径测试夹具

`tools/fsoft-engine/fixtures/中文 空格 fixture/` 是一个刻意放在**含中文与空格路径**下的最小多语言仓库，用于验证依赖图分析器在非 ASCII 路径下仍能正确产出节点、依赖边与 artifact 节点，并覆盖跨语言调用关系。它不属于发布白名单，仅供源码仓库内的探针与回归测试使用。

```mermaid
flowchart TD
  subgraph F["中文 空格 fixture"]
    RUN["scripts/run.py::main"] --> H["src/web/handler.py::Handler"]
    H --> E["src/core/engine.py::Engine<br/>build_engine / run / calls"]
    TS["src/web/task.ts::TaskQueue<br/>TaskQueue.push / normalize"]
  end
```

| 文件 | 核心组件 | 验证点 |
|------|----------|--------|
| `scripts/run.py` | `main` | Python **artifact 类入口节点**是否被采集；调用 `Handler().handle(...)` 并输出结果 |
| `src/web/handler.py` | `Handler` | Web 层对 `src/core/engine.py` 的导入是否建出依赖边；`sys.path.insert` 后 `from core.engine import Engine, build_engine` |
| `src/core/engine.py` | `Engine`、`build_engine` | 被依赖的核心 Python 模块节点；`run(payload)` 计数并返回 `f"{self.name}:{payload}"` |
| `src/web/task.ts` | `TaskQueue`、`TaskQueue.push` | TypeScript/JS 分析器在中文空格路径下能否出节点；`normalize` .trim 与 `push` 返回队列长度 |

这套夹具与 `tools/fsoft-engine/probe-graph-*.py`、`test-vendored-analyzers.py`、`verify-vendored-analyzers.py` 配套使用：探针要求基线与被测源码各起一个独立解释器进程（因为 `codewiki` 进入 `sys.modules` 后改 `sys.path` 不会换实现），并显式核验两份源码确实不同，避免「0 差异」假阳性。工具清单与用法见 [Native_workspace_analysis,_search,_and_validation_toolchain.md](native-workspace-analysis-search-and-validation-toolchain.md)。

---

## 8. 配置与环境排查清单

| 症状 | 排查入口 |
|------|----------|
| 插件未出现在插件页 / 侧边栏没有面板 | 检查装法 A 的 `dsh.profile.bundles` 与裸包名 `name`，或装法 B 的 `file:///` URL 空格编码 `%20`；确认已**重启 dsh**；确认 `dsh.client.platform: "web"` 与 `exports["./client"]` |
| 设置被「悄悄回到默认」 | 查看启动日志中 `warnRetiredConfigKeys` 的废弃键告警；确认 profile patch 用的是同 id 覆盖且了解 `config` 是**整对象替换** |
| 提交任务时提示模型未配置 | `batchProvider` / `batchModel` 默认为空，需显式填写已注册的 provider 与对应模型 id；`batchReasoningEffort` 可选值查 `/api/codewiki/model-efforts` |
| `engine-deps` 失败 | `nativeEnginePython` 应指向独立 venv 的绝对路径（或设 `DSH_CODEWIKI_PYTHON`）；用 `setup-env.sh` 重建环境并确保 `pip check` 通过；对比 `.codewiki/engine-lock.json` 与 `UPSTREAM_COMMIT` |
| 含 `.vue` / `.go` / `.dart` 的离线仓库在图阶段报 `GrammarUnavailableError` | 环境构建时未执行 step3.5 预下载 grammar，重跑 `setup-env.sh` |
| 中文路径下入口报「仓库路径不存在」或上游子进程 `UnicodeDecodeError` | 确认 `entry.py` 的 UTF-8 流钉死与 `Popen` 补丁生效，并用 `中文 空格 fixture` 复现 |
| 想验证分析器改动是否破坏语义 | 用 `probe-graph-callsites.py` / `test-vendored-analyzers.py` 对上游快照与 vendor 源码做双进程逐项比对 |
