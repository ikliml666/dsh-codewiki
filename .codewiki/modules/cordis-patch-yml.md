---
title: cordis.patch.yml 模块文档
type: module
source_files:
  - cordis.patch.yml
tags: []
generated_by: fsoft-native
fsoft_page: cordis.patch.yml.md
---
# cordis.patch.yml 模块文档

`cordis.patch.yml` 是 dsh-codewiki 插件的 **cordis bundle 补丁文件**。它随 npm 包一起发布，并由 dsh 在加载 bundle 时自动合并进 profile，从而在 profile 中注册一个 id 为 `codewiki` 的插件入口，而不需要用户手工往 profile 的补丁文件里追加条目。

本文件本质上是一个声明式注册清单：它只负责「把插件挂进宿主」，不包含任何运行时逻辑。真正的启动行为在 [index.js](index-js.md) 中，前端面板与设置页在 [client.js](client-js.md) 中。

## 1. 模块定位与职责

本模块的核心内容只有一条 `insert` 指令：

```yaml
- insert:
    - id: codewiki
      name: "@ikliml666/dsh-codewiki"
      config: {}
```

各字段的含义如下：

| 字段 | 值 | 说明 |
| --- | --- | --- |
| `insert` | 数组 | cordis 补丁的插入操作，向宿主插件列表追加一个条目 |
| `id` | `codewiki` | 插件唯一标识。两种安装方式必须保持一致；配置命名空间也是 `codewiki` |
| `name` | `@ikliml666/dsh-codewiki` | 裸 npm 包名。bundle 装法下必须写成裸包名（不能带 `/dsh` 子路径），因为 client 半边的激活扫描只认裸包名行 |
| `config` | `{}` | 不在此处重复声明默认值。留空即使用插件 Config schema 的默认值（见 [index.js](index-js.md) 的 `Config`）；想改哪项就填哪项，未填的沿用默认 |

文件路径与包元数据的关系见 [package.json](root-6.md)：

- `package.json` 的 `dsh.bundle.patch` 字段指向 `./cordis.patch.yml`，宿主据此找到并合并本文件。
- `package.json` 的 `files` 列表包含 `cordis.patch.yml`，确保它随包发布。
- `package.json` 的 `main` 为 `index.js`，`exports` 包含 `.` 与 `./client`，分别对应服务端与前端入口。

## 2. 安装与装载方式

文件头注释给出了两种安装方式，推荐 A。

### 方式 A：bundle 依赖（推荐）

standard 本地插件形态，无需在 profile 的 `cordis.patch.yml` 里再写任何 codewiki 条目——本文件会被自动合并：

1. 在 profile 的 `package.json` 中增加依赖：
   `dependencies += "@local/dsh-codewiki": "link:<本仓库绝对路径>"`
2. 在 profile 的 `package.json` 中增加：
   `dsh.profile.bundles += "@local/dsh-codewiki"`
3. 在 profile 目录执行 `pnpm install`，建立 `node_modules` 里的 link。
4. 重启 dsh。**bundle 层只在进程启动时装载**，所以改完依赖或补丁后必须重启才会生效。

要改配置时，在 profile 自己的 `cordis.patch.yml` 里写同 id 覆盖条目，例如：

```yaml
- id: codewiki
  config: { batchModel: doubao-seed-2.1-lite }
```

> 注意：同 id 覆盖条目是**整对象替换**，未写的键回落到 [index.js](index-js.md) 的 `Config` 默认值。因此覆盖时只写需要修改的键即可，但不要误以为其他键会被逐项合并保留。

### 方式 B：file:/// 直挂（本地调试）

不装依赖，直接指向源码入口，适合修改插件源码时的本地调试。在 profile 的 `cordis.patch.yml` 里手写：

```yaml
- insert:
    - id: codewiki
      name: file:///<本仓库绝对路径>/index.js    # URL 中空格写 %20
      config: {}
```

两种装法必须保持 id 一致：`codewiki`。bundle 装法下 `name` 必须是裸 npm 包名（不带 `/dsh` 子路径）——client 半边的激活扫描只认裸包名行，详见 [client.js](client-js.md)。

### 安装流程示意

```mermaid
flowchart TD
    A["选择安装方式"] --> B["方式 A: bundle 依赖"]
    A --> C["方式 B: file 直挂"]
    B --> B1["profile package.json 增加 dependencies 与 bundles"]
    B1 --> B2["在 profile 目录运行 pnpm install"]
    B2 --> B3["重启 dsh 进程"]
    B3 --> B4["宿主读取 package.json 的 dsh.bundle.patch"]
    B4 --> B5["自动合并 cordis.patch.yml 的 insert 条目"]
    C --> C1["profile cordis.patch.yml 手写 insert 条目"]
    C1 --> C2["name 指向 file URL 形式的 index.js"]
    C2 --> C3["重启 dsh 进程"]
    B5 --> D["插件 id 为 codewiki 的条目进入宿主插件列表"]
    C3 --> D
    D --> E["调用 index.js 的 apply(ctx, config)"]
```

## 3. 配置项参考

`config` 命名空间为 `codewiki`。以下设置项来自文件头注释，完整默认值与校验逻辑以 [index.js](index-js.md) 的 `Config` schema 与 [client.js](client-js.md) 的设置页为准。

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `binaryPath` | 留空 | `cw` 可执行文件路径；留空优先用 PATH 里的 `cw`，找不到再用插件自带 `bin/cw.exe` |
| `batchProvider` | `volces-ark` | 编译模型提供商，必须是模型设置里已注册的 provider；留空 = 提交失败 |
| `batchModel` | `glm-5.3-flash` | 编译模型 id（512k 上下文） |
| `batchReasoningEffort` | 留空 | 思考程度档位，取值来自模型目录 `reasoning.efforts`；留空 = 模型默认档 |
| `maxConcurrency` | `2` | 并发上限（1–8） |
| `moduleConcurrency` | `0` | 原生引擎的模块生成并行度（1–8，`0` = 跟随 `maxConcurrency`） |
| `serialProjects` | 开 | 单项目串行；同一时刻只推进一个仓库的编译任务，其余排队 |
| `articleLanguage` | 中文 | 文章语言 |
| `updateReminder` | 开 | 会话系统提示注入总开关：为 `false` 时不注入「已编译 Wiki 优先」提示与维护提醒。维护提醒仅当会话仓库存在 `CodeWiki.md` 时注入；「已编译 Wiki 优先」提示另需 `searchEnabled` 开启，且仅当 `.codewiki/` 下已有编译文章时注入 |
| `autoCommit` | 开 | 编译完成后自动提交 wiki 产物 |
| `techdocs` | 关 | 导出 Backstage TechDocs 站点到 `.codewiki/_techdocs/` |
| `nativeEngine` | `true` | 编译交给上游 FSoft Python 引擎 |
| `nativeEnginePython` | 留空 | venv 解释器绝对路径；留空 → 环境变量 `DSH_CODEWIKI_PYTHON` → `python`。不做「找一个能用的解释器」的启发式：猜错会把环境不闭合伪装成引擎坏了 |
| `nativeEngineEntry` | `lib/engine/python/entry.py` | 入口脚本路径，一般不用改 |
| `nativeEngineTimeoutMs` | `180` 分钟对应的毫秒数 | 单次引擎调用上限 |

补充说明：

- 原生引擎需要本机 Python 3.10+ 与闭合依赖环境。环境不闭合时以 `engine-deps` 明确失败，而不是猜测解释器。
- 装法见 README「原生引擎」，环境脚本见 [setup-env.sh](root-6.md)。
- 原生引擎的 Python 入口与子模块见 [entry.py](root-4.md)，引擎相关的 JS 桥接与质量闸门见 [root.md](root.md)、[root_2.md](root-2.md)、[root_3.md](root-3.md)、[root_5.md](root-5.md)。

示例中还给出了常见改法：

```yaml
config:
  batchProvider: volces-ark
  batchModel: glm-5.3-flash
  maxConcurrency: 2
  nativeEnginePython: E:/path/to/venv/Scripts/python.exe
```

## 4. 配置解析与覆盖关系

配置来源有三层，优先级从低到高：

```mermaid
flowchart TD
    A["index.js 的 Config schema 默认值"] --> B["cordis.patch.yml 中的 config 空对象"]
    B --> C["profile 中同 id 覆盖条目"]
    C --> D["apply(ctx, config) 收到的最终配置"]
    D --> E["启动阶段 warnRetiredConfigKeys 检查废弃键"]
    D --> F["liveConfig(config) 供自动调度读取"]
    D --> G["设置页通过 form 快照与 mutate 修改"]
    G --> H["自动保存 500ms 后提交到宿主配置"]
    H --> D
```

要点：

- 本文件刻意不写默认值，避免与 [index.js](index-js.md) 的 `Config` 产生双份真相；未来改默认值只需改一处。
- `config: {}` 表示「全部沿用默认」。
- profile 中的同 id 覆盖条目是**整对象替换**，未写的键回落到默认，而不是逐键合并。
- 启动或重载时 `apply` 会调用 `warnRetiredConfigKeys`，把 schema 外被静默忽略的废弃键变成显式警告（见 [index.js](index-js.md) 的 `apply`）。

## 5. 架构与组件关系

本模块是「声明入口」，下游组件才完成实际工作。整体架构如下：

```mermaid
flowchart TD
    P["cordis.patch.yml 模块"] -->|insert id codewiki| R["宿主 cordis 插件注册表"]
    R -->|加载 name 指向的包| I["index.js 服务端入口"]
    P -.->|package.json dsh.bundle.patch| M["package.json 包元数据"]
    M -.->|files 列表确保随包发布| P
    I --> A["apply(ctx, config) 启动流程"]
    A --> S["createJobService 任务服务"]
    A --> T["工具注册: cwToolDefinition / generate / update / progress"]
    A --> W["installWebServer 面板与 API"]
    A --> Q["installSearchTools 搜索工具"]
    A --> U["installUpdateReminder 会话提醒"]
    A --> C["client.js 前端入口"]
    C --> CM["mount 注入 plugins.item 插槽"]
    CM --> CP["CodewikiPanel 任务面板"]
    CM --> CC["CodewikiCard 设置页"]
    CP -->|apiGet JOBS_PATH| W
    CP -->|apiPost CONTROL_PATH cancel| W
    CC -->|apiGet models / model-efforts| W
    CC -->|form.mutate 自动保存| R
    S --> N["原生引擎 Python 入口 entry.py"]
```

关键接口关系：

- `apply(ctx, config)` 在 [index.js](index-js.md) 中读取本模块注册时传入的配置，注入 `llm` 与 `workspaceRegistry`，创建任务服务并注册工具与 Web 服务。
- `mount()` 在 [client.js](client-js.md) 中把 `CodewikiCard` 注册到 `plugins.item` 插槽，`CodewikiPanel` 提供总览、任务、设置三个页签。
- 原生引擎入口与环境脚本分别见 [entry.py](root-4.md) 与 [setup-env.sh](root-6.md)。

## 6. 从补丁到插件运行的数据流

```mermaid
sequenceDiagram
    participant D as dsh 进程启动
    participant H as 宿主 bundle 加载器
    participant F as cordis.patch.yml
    participant I as index.js apply
    participant S as 任务服务
    participant W as Web 服务
    participant C as client.js 面板

    D->>H: 读取 profile 的 bundles 列表
    H->>F: 读取 dsh.bundle.patch 指向的补丁
    F-->>H: insert id codewiki, name 裸包名, config 空对象
    H->>I: 加载 name 并调用 apply(ctx, config)
    I->>I: warnRetiredConfigKeys 检查废弃键
    I->>I: 注入 llm 与 workspaceRegistry
    I->>S: createJobService 并 start
    I->>I: 注册工具与定时器
    I->>W: installWebServer 暴露 JOBS_PATH 等端点
    C->>W: 轮询任务列表与模型目录
    W-->>C: jobs 数据与配置快照
    C->>W: 取消任务或自动保存配置
```

## 7. 自动调度与配置的联动

虽然调度逻辑不在本模块，但本模块注册的配置直接决定其行为（见 [index.js](index-js.md) 的 `apply` / `autoScan`）：

- `autoUpdate` 与 `autoUpdateMin` 控制 60s 心跳下的扫描节奏。
- `workspaceOnly` 默认开，只处理已添加的 dsh 工作区；面板过滤与后台扫描必须一致，否则会出现「面板上看不见但仍在编译」的情况。
- `excludePaths` 中的仓库会被跳过；工具改写排除清单后，面板 2s 轮询会看到新的排除状态。
- 首次编译需要用户在面板确认；`pendingConfirm` 只在内存里，重启后重新扫描。
- `serialProjects` 默认开，同一时刻只推进一个仓库的编译任务。

## 8. 与其他模块的关系

| 相关模块 | 页面 | 关系 |
| --- | --- | --- |
| `index.js` | [index.js.md](index-js.md) | 服务端入口与 `Config` 默认值；实现 `apply`、任务服务、工具注册、Web 服务 |
| `client.js` | [client.js.md](client-js.md) | 前端入口；激活扫描只认裸包名行，`mount` 注册面板与设置页 |
| `package.json` | [root_6.md](root-6.md) | `dsh.bundle.patch` 指向本文件，`files` 确保随包发布 |
| `tools/fsoft-engine/setup-env.sh` | [root_6.md](root-6.md) | 原生引擎环境脚本，对应 `nativeEnginePython` 等配置 |
| `lib/engine/python/entry.py` | [root_4.md](root-4.md) | 原生 Python 引擎入口，对应 `nativeEngineEntry` |
| 引擎与搜索相关 lib | [root.md](root.md)、[root_2.md](root-2.md)、[root_3.md](root-3.md)、[root_5.md](root-5.md) | 编译、质量闸门、搜索索引等运行时能力，由服务端入口调用 |

## 9. 维护与排障提示

1. **改了补丁不生效**：确认是否重启了 dsh。bundle 层只在进程启动时装载。
2. **client 半边没激活**：确认 bundle 装法下 `name` 是裸包名 `@ikliml666/dsh-codewiki`，没有带 `/dsh` 子路径；两种装法 id 必须都是 `codewiki`。
3. **配置改了像没生效**：检查 profile 中是否写了同 id 覆盖条目；覆盖是整对象替换，未写的键回落到默认。另检查启动日志中的废弃键警告。
4. **file URL 路径含空格**：把空格写成 `%20`。
5. **原生引擎报 `engine-deps`**：说明本机 Python 环境不闭合。按 README「原生引擎」与 [setup-env.sh](root-6.md) 准备 venv，并用 `nativeEnginePython` 指向解释器；不要依赖 PATH 里的猜测结果。
6. **默认值不要在本文件重复声明**：注释已明确「默认值不在这里重复声明」，改默认值应改 [index.js](index-js.md) 的 `Config`。
