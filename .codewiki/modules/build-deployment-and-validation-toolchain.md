---
title: Build,_Deployment,_and_Validation_Toolchain
type: module
source_files:
  - cordis.patch.yml
  - package.json
  - tools/fsoft-engine/fixtures/中文 空格 fixture/scripts/run.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/core/engine.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/handler.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/task.ts
  - tools/fsoft-engine/setup-env.sh
  - tools/fsoft-engine/probe-graph-callsites.py
  - tools/fsoft-engine/probe-graph-parallel.py
  - tools/fsoft-engine/probe-graph-patch.py
  - tools/fsoft-engine/probe-graph-scan-scaling.py
  - tools/fsoft-engine/probe-graph-timing.py
  - tools/fsoft-engine/probe-no-llm-graph.py
  - tools/fsoft-engine/test-vendored-analyzers.py
  - tools/fsoft-engine/verify-vendored-analyzers.py
tags: []
generated_by: fsoft-native
fsoft_page: Build,_Deployment,_and_Validation_Toolchain.md
---
## 模块目的

本模块收录 `@ikliml666/dsh-codewiki` 的部署清单、宿主注入补丁、无模型验收夹具，以及 `tools/fsoft-engine/` 下的独立 Python 环境搭建脚本与离线探针。它服务于两个目标：一是把插件源码打包并接入 DSH profile；二是在不调用模型、不需要凭证的前提下，验证上游 FSoft Python 引擎在中文与空格路径、图构建与图修复、性能特征上的表现。

本模块包含两个核心文档：

- [构建、部署与验证配置](build-deployment-configuration.md)
- [FSoft 引擎工具链、探针与运行环境](fsoft-engine-tooling-probes-and-environment.md)

## 架构总览

```mermaid
flowchart TB
    subgraph Deploy["配置与打包层"]
        Pkg["package.json<br/>npm 元数据、exports、files、dsh.bundle.patch"]
        Patch["cordis.patch.yml<br/>insert id=codewiki 与部署说明"]
        Fixture["tools/fsoft-engine/fixtures/中文 空格 fixture<br/>最小多语言仓库"]
    end

    subgraph HostLayer["DSH 宿主装载"]
        Profile["profile package.json<br/>dependencies 与 dsh.profile.bundles"]
        Cordis["cordis 合并 dsh.bundle.patch"]
        Runtime["index.js、client.js、lib/engine/*"]
    end

    subgraph Tooling["独立环境与离线探针"]
        Setup["tools/fsoft-engine/setup-env.sh<br/>--no-deps 冻结快照 venv"]
        Venv["插件仓库之外的 venv<br/>codewiki、tree_sitter 与 grammar"]
        NoLLM["probe-no-llm-graph.py<br/>R1–R5"]
        PatchProbe["probe-graph-patch.py<br/>C1–C5 与指纹"]
        CallsiteProbe["probe-graph-callsites.py<br/>调用点级比对"]
        Regression["test-vendored-analyzers.py<br/>14 条语义回归"]
        Mutation["verify-vendored-analyzers.py<br/>6 条变异验证"]
        Scaling["probe-graph-scan-scaling.py<br/>增长指数 k"]
        Timing["probe-graph-timing.py<br/>真实仓库耗时"]
        Parallel["probe-graph-parallel.py<br/>并行收益"]
    end

    subgraph Sources["两份 FSoft 源码树"]
        Vendor["vendor/fsoft-codewiki<br/>包含记忆化修复"]
        Baseline[".probe-fsoft/src<br/>上游快照"]
    end

    Pkg -->|"dsh.bundle.patch"| Cordis
    Patch --> Cordis
    Profile --> Cordis
    Cordis --> Runtime
    Pkg -->|"files 白名单"| Setup
    Setup --> Venv
    Vendor --> Setup
    Baseline --> Setup
    Fixture --> NoLLM
    Venv --> NoLLM
    Venv --> PatchProbe
    Venv --> CallsiteProbe
    Venv --> Regression
    Venv --> Scaling
    Venv --> Timing
    Venv --> Parallel
    Vendor --> PatchProbe
    Baseline --> PatchProbe
    Vendor --> CallsiteProbe
    Baseline --> CallsiteProbe
    Vendor --> Regression
    Baseline --> Regression
    Vendor --> Mutation
    Mutation --> Regression
    Vendor --> Scaling
    Baseline --> Scaling
    Vendor --> Timing
    Baseline --> Timing
    Vendor --> Parallel
```

## 关键职责

- **打包与宿主注入**：`package.json` 承载 npm 发布元数据、入口、`files` 白名单、`dsh.client.platform` 与 `dsh.bundle.patch`；`cordis.patch.yml` 通过唯一有效 `insert` 声明 `id: codewiki`，并给出两种安装方式与 `codewiki` 配置命名空间说明。
- **独立运行环境**：`setup-env.sh` 以 `constraints.txt` 与 `locked-requirements.txt` 建立闭合 venv，使用 `--no-deps` 精确复制冻结快照，配合 `pip check`、grammar 预下载与 import 冒烟；环境建在插件仓库之外，插件运行期不自动执行 `pip install`。
- **分层验证**：`中文 空格 fixture` 与 `probe-no-llm-graph.py` 验证无模型依赖建图、artifact 采集和非 ASCII 路径处理；`probe-graph-patch.py`、`probe-graph-callsites.py`、`test-vendored-analyzers.py` 与 `verify-vendored-analyzers.py` 验证图修复未改变语义；`probe-graph-scan-scaling.py`、`probe-graph-timing.py` 与 `probe-graph-parallel.py` 测量复杂度、真实耗时与并行收益。

```mermaid
flowchart LR
    S0["准备 package.json 与 cordis.patch.yml"] --> S1["按方式 A 或方式 B 接入 DSH profile"]
    S1 --> S2["重启 dsh 后装载 index.js 与 client.js"]
    S3["准备 vendor/fsoft-codewiki 与 .probe-fsoft/src"] --> S4["执行 bash tools/fsoft-engine/setup-env.sh"]
    S4 --> S5["probe-no-llm-graph.py 验证中文 空格夹具 R1–R5"]
    S5 -->|"退出码 0"| S6["probe-graph-patch.py 验证 C1–C5"]
    S6 -->|"退出码 0"| S7["probe-graph-callsites.py 验证调用点"]
    S7 -->|"退出码 0"| S8["test-vendored-analyzers.py 语义回归"]
    S8 -->|"退出码 0"| S9["verify-vendored-analyzers.py 变异验证"]
    S9 -->|"退出码 0"| S10["probe-graph-scan-scaling.py、probe-graph-timing.py、probe-graph-parallel.py 性能测量"]
    S5 -->|"退出码 2 或 3"| ERR["按 JSON 判据与 traceback 定位故障"]
    S6 -->|"退出码 2 或 3"| ERR
    S7 -->|"退出码 1 或 3"| ERR
    S8 -->|"退出码 1 或 3"| ERR
    S9 -->|"退出码 1 或 3"| ERR
```

## 与其他模块的衔接

- 运行期配置 Schema 与任务编排见 [Extension_Host_Interface_and_Job_Control/extension_entry_and_job_control.md](extension-entry-and-job-control.md)。
- 宿主激活、bundle 与 client 双半侧总览见 [Extension_Host_Interface_and_Job_Control.md](extension-host-interface-and-job-control.md)。
- 引擎编排、契约闸门与产物落地见 [Documentation_Generation_and_Quality_Pipeline.md](documentation-generation-and-quality-pipeline.md)。
- 环境锁与 `lib/engine/manifest.js::doctor` 见 [Manifest,_Locking,_and_Workspace_Snapshots.md](manifest-locking-and-workspace-snapshots.md)。
- Python 侧协议入口与源码排除清单见 [engine_python_analysis_runtime.md](engine-python-analysis-runtime.md)。