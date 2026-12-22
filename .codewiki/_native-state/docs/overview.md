## 用途

`@ikliml666/dsh-codewiki` 是面向 DSH/Cordis 宿主的仓库级代码维基编译器插件。它把代码仓库编译为 `.codewiki/` 交叉链接维基与根 `CodeWiki.md`，默认驱动 FSoft Python 原生引擎，并通过 Node 侧完成配置、任务编排、工具注册、Web API、质量门、增量状态、日志与作业持久化。插件同时提供设置卡片和侧边栏任务面板，用于展示编译进度、阶段耗时、引擎日志、用量与历史任务。

## 端到端架构

整体上，`cordis.patch.yml` 负责把插件注册到宿主，`index.js` 负责服务端编排，`client.js` 负责浏览器界面，编译链路则由 `root*一组模块` 完成原生引擎调用、契约校验、质量裁决、原子落地与搜索支撑。

```mermaid
flowchart TB
  A["dsh 与 Cordis 宿主"] --> B["cordis.patch.yml 注册 id codewiki"]
  B --> C["package.json 的 dsh.bundle.patch 与 exports"]
  C --> D["index.js 的 apply(ctx, config)"]
  D --> E["client.js 设置页与侧边栏面板"]
  D --> F["JobService 任务服务"]
  D --> G["工具注册 cw 与 codewiki_*"]
  D --> H["回环 API /api/codewiki/*"]
  E --> H
  H --> F
  F --> I["root_2 的 native-run 编排"]
  I --> J["root_3 的状态与协议桥接"]
  J --> K["root_4 的 Python entry.py"]
  K --> L["FSoft 原生引擎"]
  L --> M["root_3 的产物解析与校验"]
  M --> N["root_5 的质量门"]
  N --> O["root 的 apply-plan 落地器"]
  O --> P[".codewiki 与 CodeWiki.md"]
  F --> Q["root_5 的 job-store 与 job-logs"]
  Q --> H
  D --> R["root_6 的搜索工具与更新裁决"]
  R --> S["root_5 的搜索内核"]
  R --> W[".codewiki 已编译 wiki 检测"]
```

一次编译任务从用户动作或自动调度开始，经任务服务推进状态机，再进入原生引擎与质量闸门，最后落地为 wiki 产物并回传到面板。

```mermaid
sequenceDiagram
  participant U as 用户
  participant C as client.js
  participant H as index.js
  participant J as JobService
  participant N as native-run
  participant P as Python entry.py
  participant Q as quality-gate
  participant A as apply-plan
  U->>C: 打开面板或设置页
  C->>H: GET /api/codewiki/jobs, repos, models, model-efforts
  H->>J: 读取任务摘要与仓库状态
  U->>C: 提交编译或确认
  C->>H: POST /api/codewiki/control action=compile 或 confirm
  H->>J: submit 任务并推进状态机
  J->>N: runNativeJob 执行环境与增量决议
  N->>P: 通过 JSON-lines 调用 generate 或 update
  P-->>N: progress 与 result
  N->>Q: gateNativeOutput 裁决产物
  Q-->>N: done, partial 或 failed
  N->>A: applyNativeOutput 原子落地
  A-->>J: 写盘、索引、基线、提交结果
  J-->>H: jobSummary 更新
  H-->>C: 返回任务与日志
  C-->>U: 展示阶段、用量、日志与历史任务
```

## 核心模块文档

| 文档 | 覆盖范围 |
| --- | --- |
| [cordis.patch.yml.md](cordis.patch.yml.md) | 声明式 bundle 补丁、安装方式、配置覆盖关系 |
| [index.js.md](index.js.md) | 服务端入口、配置注入、任务服务、工具与 Web 路由、自动调度 |
| [client.js.md](client.js.md) | 设置页与侧边栏面板、槽位注册、Web API 契约、任务状态可视化 |
| [root.md](root.md) | 文章契约与修复、变更采集、引擎适配层、产物落地 |
| [root_2.md](root_2.md) | 数据契约、环境指纹、模型桥、产物映射、原生编译编排 |
| [root_3.md](root_3.md) | 跨轮状态、OpenAI 协议桥、产物校验、运行时调控 |
| [root_4.md](root_4.md) | Python 协议入口、阶段映射、并行运行时、源码面与分析辅助 |
| [root_5.md](root_5.md) | 质量门、工作区快照、作业持久化、日志与搜索子系统 |
| [root_6.md](root_6.md) | 运行时搜索工具（含已编译 wiki 检测与默认 both 语料）、更新裁决、FSoft 引擎工具链与包元数据 |

各模块总览页内还提供子模块文档索引，可继续查看具体组件的不变量、流程图与边界条件。

## 构建、运行与配置

项目以 npm 包形态交付，`package.json` 定义插件身份、版本 `0.22.0`、入口 `index.js`、`./client`、`files` 与 `dsh.bundle.patch`；运行要求为 `node >= 24.9.0`、`dsh >= 0.2.0-rc.0`。推荐部署方式是让 profile 通过 bundle 依赖加载插件，在 profile 的 `package.json` 中增加依赖与 `dsh.profile.bundles`，执行 `pnpm install` 后重启 dsh；本地调试可使用 `file:///` 直挂 `index.js`。配置由 [cordis.patch.yml.md](cordis.patch.yml.md) 注册为 id `codewiki`，同 id 覆盖条目按整对象替换，未写键回落到默认配置。

原生引擎环境由 `tools/fsoft-engine/setup-env.sh` 构造独立 venv，按冻结清单安装依赖，执行 `pip check`、预下载 grammar 并做 import 冒烟；图探针与分析器回归脚本属于开发验收资产，不打入发布包。包清单、环境脚本、探针和测试的详细说明见 [root_6.md](root_6.md)。