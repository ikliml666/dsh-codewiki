---
title: cordis.patch.yml：bundle 装载清单与配置入口
type: module
source_files:
  - cordis.patch.yml
tags: []
generated_by: fsoft-native
fsoft_page: Extension_UI,_Command_Controller,_and_Host_Integration/cordis.patch.yml.md
---
# cordis.patch.yml：bundle 装载清单与配置入口

## 简介

`cordis.patch.yml` 是 `@ikliml666/dsh-codewiki` 随 npm 包分发的 **cordis bundle patch** 文件，也是宿主（DeepSeek Harness，简称 dsh）发现并装载本插件的唯一声明式清单。它由 `package.json` 中的 `dsh.bundle.patch: "./cordis.patch.yml"` 指向，在 bundle 依赖装法下会被宿主自动合并进 profile，用户无需手工在 profile 的 `cordis.patch.yml` 中追加 `insert` 条目。

本文件只承担两项职责：

1. **服务注册**：用 `- insert:` 声明一个 `id: codewiki`、`name: "@ikliml666/dsh-codewiki"` 的插件服务条目，使 cordis 在进程启动时装载 `index.js` 导出的 `Config` 与 `apply`；
2. **配置契约说明**：以注释形式完整记录 `codewiki` 配置命名空间下的安装方式（bundle 依赖 / `file:///` 直挂）、全部设置项语义、原生引擎的环境前提与覆盖规则。实际的配置 schema 与默认值定义在 [index.js](index-js.md) 的 `Config` 中，这里刻意保持 `config: {}` 不重复声明默认值。

> 说明：本文件不包含可执行代码；它的作用是「宿主与插件之间的装载协议」。插件启动后的命令控制器与工具注册见 [index.js](index-js.md)，设置卡片与侧边栏面板见 [client.js](client-js.md)。

---

## 架构与宿主集成

```mermaid
flowchart TB
  subgraph PKG["npm 包 @ikliml666/dsh-codewiki（package.json）"]
    P1["dsh.bundle.patch = ./cordis.patch.yml"]
    P2["dsh.client.platform = web"]
    P3["exports: . -> index.js / ./client -> client.js"]
    P4["files: cordis.patch.yml, index.js, client.js, lib, bin, tools"]
  end

  subgraph PROFILE["dsh profile"]
    PP["profile/package.json<br/>dependencies += @local/dsh-codewiki<br/>dsh.profile.bundles += @local/dsh-codewiki"]
    PC["profile/cordis.patch.yml<br/>同 id 覆盖条目（可选）"]
  end

  subgraph HOST["dsh 宿主进程（启动时装载）"]
    H1["bundle 装载器<br/>合并 cordis.patch.yml"]
    H2["cordis 服务图<br/>id: codewiki"]
    H3["client 半边激活扫描<br/>只认裸 npm 包名行"]
    H4["注入服务<br/>tools / webServer / llm / workspaceRegistry / configForms"]
  end

  subgraph PLUGIN["插件运行时"]
    CFG["Config schema + apply<br/>index.js"]
    UI["CodewikiCard / CodewikiPanel<br/>client.js"]
    ENG["原生引擎适配层<br/>lib/engine/*"]
  end

  P1 --> H1
  PP --> H1
  PP --> H3
  PC -->|"整对象替换 config"| H2
  H1 --> H2
  H2 --> CFG
  P2 --> H3
  P3 --> UI
  H3 --> UI
  H4 --> CFG
  CFG --> ENG
  UI -->|"/api/codewiki/* 轮询与提交"| CFG
```

### 与相邻模块的关系

| 依赖对象 | 关系 | 参考文档 |
|---|---|---|
| `package.json` | 通过 `dsh.bundle.patch` 指向本文件；`name` 与 patch 的 `name` 一致；`files` 确保本文件随包发布 | [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine.md](fsoft-engine.md) |
| `index.js` | 提供 `Config`（schemastery schema）与 `apply(ctx, config)`；负责 `warnRetiredConfigKeys`、服务注册、HTTP 路由与工具注册 | [Extension_UI,_Command_Controller,_and_Host_Integration/index.js.md](index-js.md) |
| `client.js` | 宿主 client 半边的激活扫描依据 `name` 裸包名行装载；提供设置卡片与面板 | [Extension_UI,_Command_Controller,_and_Host_Integration/client.js.md](client-js.md) |
| `tools/fsoft-engine/setup-env.sh` | 原生引擎 `nativeEngine*` 配置所依赖的闭合 Python 环境安装脚本 | [Workspace_Search,_Quality,_and_Vendored_FSoft_Platform/fsoft-engine.md](fsoft-engine.md) |
| `lib/engine/native-run.js` | 提供 `DEFAULT_ENGINE_ENTRY`（`lib/engine/python/entry.py`）与 `DEFAULT_ENGINE_TIMEOUT_MS`（180 分钟）等默认值 | [CodeWiki_Generation_Engine_Pipeline/engine.md](engine.md) |

---

## patch 文件内容解析

文件末尾的生效部分只有 6 行：

```yaml
- insert:
    - id: codewiki
      name: "@ikliml666/dsh-codewiki"
      config: {}
```

| 键 | 值 | 语义 |
|---|---|---|
| `insert` | 列表 | cordis patch 动作：向 profile 的服务集合插入条目 |
| `id` | `codewiki` | 服务 id，也是配置命名空间。两种装法必须坚持同一 id，以便覆盖条目与面板设置表单命中同一份配置 |
| `name` | `@ikliml666/dsh-codewiki` | **裸 npm 包名**（不带 `/dsh` 子路径）。client 半边的激活扫描只认裸包名行；带子路径会导致浏览器侧 `client.js` 不被装载 |
| `config` | `{}` | 不重复声明默认值，留空即使用 `index.js` 的 `Config` schema 默认值；只填需要改动的键 |

注释中的示例覆盖写法：

```yaml
- id: codewiki
  config: { batchModel: doubao-seed-2.1-lite }
```

这是**同 id 覆盖条目**（顶层 `- id:`，而非 `- insert:`），其 `config` 为**整对象替换**：未写的键回落到 `index.js` 的 `Config` 默认值，不会与 `config: {}` 深合并。

---

## 安装流程

### 装法 A：bundle 依赖（推荐）

```mermaid
sequenceDiagram
  actor U as 用户
  participant P as profile/package.json
  participant PM as pnpm install
  participant H as dsh 宿主
  participant B as cordis.patch.yml
  participant C as codewiki 服务

  U->>P: dependencies += "@local/dsh-codewiki": "link:<仓库绝对路径>"
  U->>P: dsh.profile.bundles += "@local/dsh-codewiki"
  U->>PM: 在 profile 目录执行 pnpm install
  PM-->>P: 建立 node_modules 里的 link
  U->>H: 重启 dsh（bundle 层只在进程启动时装载）
  H->>B: 自动合并 bundle patch
  B-->>H: insert id=codewiki, name=@ikliml666/dsh-codewiki
  H->>C: 按 Config 默认值实例化并调用 apply
  U->>H: 在 profile cordis.patch.yml 写同 id 覆盖条目改配置
  H->>C: 整对象替换 config，未写键回落 Config 默认值
```

步骤要点：

1. 在 profile 的 `package.json` 中登记 `dependencies += "@local/dsh-codewiki": "link:<本仓库绝对路径>"` 与 `dsh.profile.bundles += "@local/dsh-codewiki"`。
2. 在 profile 目录执行 `pnpm install` 建立 `node_modules` 里的 link，然后**重启 dsh**（bundle 层与 client 半边都只在进程启动时装载）。
3. 这条 insert 由插件自带文件自动合并，无需在 profile 的 `cordis.patch.yml` 中手写 codewiki 条目。
4. 修改配置时在 profile 自己的 `cordis.patch.yml` 中写同 id 覆盖条目，例如 `config: { batchModel: doubao-seed-2.1-lite }`；或在插件页 → CodeWiki 详情页通过 `configForms.mutate` 修改（热生效，与 patch 手改等价）。

### 装法 B：`file:///` 直挂

不安装依赖，直接指向源码入口；适合修改插件源码时的本地调试：

```yaml
- insert:
    - id: codewiki
      name: file:///<本仓库绝对路径>/index.js    # URL 中空格写 %20
      config: {}
```

注意事项：

- URL 中的空格须写成 `%20`；
- 不要同时启用 bundle 装法（`bundles` 中不要包含本包），否则同一 `id` 会出现两条 `insert`；
- 两种装法保持 `id: codewiki` 一致；直挂条目由用户自行维护。

---

## 配置命名空间与设置项

所有设置项都在 `codewiki` 命名空间下，完整 schema 见 [index.js](index-js.md) 的 `Config`，界面表单见 [client.js](client-js.md) 的 `CodewikiCard`。下表整理 patch 注释中列出的核心项及默认值（以 `index.js` 的 `Config` 为准）：

### 基础与行为

| 键 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 停用后两个工具立即报错 |
| `binaryPath` | `''` | `cw` 可执行文件路径；留空优先用 PATH 里的 `cw`，找不到再用插件自带 `bin/cw.exe` |
| `batchProvider` | `''` | 编译模型提供商，必须是模型设置里已注册的 provider；留空 = 提交失败（注释中的默认 `volces-ark` 是历史说明；`index.js` 刻意不设默认，避免替用户拍板模型，猜错会表现为上游 200 + 空内容静默空跑） |
| `batchModel` | `''` | 编译模型 id（注释示例为 `glm-5.3-flash`，512k 上下文）；留空 = 提交失败 |
| `batchReasoningEffort` | `''` | 思考程度档位，取值来自模型目录 `reasoning.efforts`；留空 = 模型默认档 |
| `fallbackProvider` | `''` | 备选模型（可选）的提供商；主模型限流、渠道拒绝、持续故障或连续空产出时自动切换 |
| `fallbackModel` | `''` | 备选模型 id（与 `fallbackProvider` 配套；两者留空 = 不使用备选模型） |
| `fallbackReasoningEffort` | `''` | 备选模型的思考程度档位；留空 = 备选模型默认档 |
| `serialProjects` | `true` | 单项目串行；同一时刻只推进一个仓库的编译任务，其余排队 |
| `articleLanguage` | `'中文'` | 文章语言 |
| `updateReminder` | `true` | 会话系统提示注入 wiki 维护提醒（仅当会话仓库存在 `CodeWiki.md`） |
| `autoCommit` | `true` | 编译完成后自动提交 wiki 产物（仅 `.codewiki` 与 `CodeWiki.md`） |
| `techdocs` | `false` | 导出 Backstage TechDocs 站点到 `.codewiki/_techdocs/` |

### 原生引擎参数

需要本机 Python 3.10+ 与闭合依赖环境；环境不闭合时以 `engine-deps` 明确失败，不做「找一个能用的解释器」的启发式猜测（猜错会把环境不闭合伪装成引擎坏了）。环境安装方式参见 README「原生引擎」与 `tools/fsoft-engine/setup-env.sh`。

| 键 | 默认值 | 说明 |
|---|---|---|
| `nativeEngine` | `true` | 编译交给上游 FSoft Python 引擎 |
| `nativeEnginePython` | `''` | venv 解释器绝对路径；留空 → 环境变量 `DSH_CODEWIKI_PYTHON` → `python` |
| `nativeEngineEntry` | `''` | 入口脚本路径（`''` → `DEFAULT_ENGINE_ENTRY`，即 `lib/engine/python/entry.py`，一般不用改） |
| `nativeEngineTimeoutMs` | `0` | 单次引擎调用上限，`0` = 默认 180 分钟 |

### 配置覆盖与废弃键诊断

`index.js` 在 `apply` 启动时调用 `warnRetiredConfigKeys(ctx, config)`，对比 raw 配置键集与 `Config.dict`：schemastery 对未知键既不报错也不清理，因此升级后残留在 patch 中的旧键会被显式警告，提示从 profile 的 `cordis.patch.yml`（`codewiki` 条目的 `config`）清理死键。这也意味着 patch 中的 `config` 应尽量保持精简，仅写确实要覆盖的键。

---

## 数据流：从 patch 到运行时

```mermaid
flowchart LR
  A["cordis.patch.yml<br/>insert id=codewiki"]
  B["profile 同 id 覆盖条目<br/>config: 部分键"]
  C["Config schema 默认值<br/>index.js"]
  D["liveConfig / warnRetiredConfigKeys"]
  E["apply(ctx, config)<br/>服务 + 工具 + webServer + 调度器"]
  F["CodewikiCard 自动保存<br/>configForms.mutate"]
  G["/api/codewiki/* 与 CodewikiPanel"]

  A -->|"服务装载"| E
  B -->|"整对象替换"| D
  C -->|"未写键回落"| D
  D --> E
  F -->|"热生效"| D
  E --> G
```

要点：

- **装载只在启动时发生**：bundle 层与 client 半边都只在 dsh 进程启动时装载，改动 patch 或 `package.json` 后需要重启；而 `Config` 中所有字段都是 `volatile`，通过面板或覆盖条目调整配置可即时生效。
- **id 一致性是关键**：`insert` 条目、profile 覆盖条目、工具/HTTP 路由与设置表单均围绕 `codewiki` 这一 id 工作。
- **裸包名约束**：`name` 必须是 `@ikliml666/dsh-codewiki` 这类裸 npm 包名，因为 client 半边的激活扫描只认裸包名行，用于把 `client.js` 注入浏览器端；`file:///` 装法则用于绕过 bundle 扫描的本地调试场景。
