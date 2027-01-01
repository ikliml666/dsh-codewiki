---
title: 打包、环境与验证工具总览
type: module
source_files:
  - cordis.patch.yml
  - package.json
  - tools/fsoft-engine/setup-env.sh
  - tools/fsoft-engine/fixtures/中文 空格 fixture/scripts/run.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/core/engine.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/handler.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/task.ts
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
fsoft_page: Packaging,_Environment,_and_Verification_Tooling.md
---
# 打包、环境与验证工具总览

## 用途

`Packaging,_Environment,_and_Verification_Tooling` 是 `@ikliml666/dsh-codewiki` 的交付底座与离线验证工具链。它一方面定义 npm 包如何发布、如何作为 cordis bundle 注入 DeepSeek Harness（DSH）profile、如何以可复现方式准备上游 FSoft Python 引擎的独立 venv；另一方面通过 `tools/fsoft-engine/` 下的 Python 探针与最小 fixture，直接验证 FSoft 引擎的图/artifact 链路、分析器语义等价与性能特征。

探针脚本不经过 DSH 插件、不调用模型、不消耗模型费，用于在编译之外独立定位「图与 artifact 故障」「语义回归」「性能瓶颈」。

## 架构概览

```mermaid
flowchart TB
  subgraph Delivery["交付与运行环境"]
    Pkg["package.json\n发布清单与入口"]
    Patch["cordis.patch.yml\nbundle 自动合并"]
    Env["tools/fsoft-engine/setup-env.sh\nconstraints.txt\nlocked-requirements.txt"]
    Fix["tools/fsoft-engine/fixtures/中文 空格 fixture\n最小样本仓库"]
  end

  subgraph Host["宿主与引擎消费"]
    Profile["DSH profile\ndependencies + bundles + 同 id 覆盖"]
    Plugin["index.js\n插件主入口 + Config"]
    Entry["lib/engine/python/entry.py\nPython 引擎入口"]
    Venv["插件仓库外 venv\ncodewiki + tree-sitter grammar"]
  end

  subgraph Verification["引擎验证工具链"]
    Vendored["vendor/fsoft-codewiki\n修复后源码"]
    Baseline[".probe-fsoft/src\n修复前上游快照"]
    Probes["tools/fsoft-engine\n8 个 Python 探针脚本"]
  end

  Pkg -->|dsh.bundle.patch| Patch
  Pkg -->|main / exports| Plugin
  Pkg -->|files 白名单| Env
  Pkg -->|开发与验收工具不随 npm 发布| Fix
  Profile -->|bundle 自动合并| Patch
  Patch -->|id: codewiki| Plugin
  Env -->|创建并填充| Venv
  Env -->|editable 安装| Vendored
  Env -.->|切换 FSOFT_SRC| Baseline
  Env -->|预下载 grammar| Venv
  Plugin -->|nativeEnginePython 指向| Venv
  Venv -->|运行入口| Entry
  Fix -->|默认 fixture| Probes
  Vendored -->|被测源码| Probes
  Baseline -->|对照源码| Probes
  Venv -->|执行环境| Probes
```

发布与宿主集成由 `package.json` 和 `cordis.patch.yml` 承担：`package.json` 控制 `files` 白名单、`engines` 门槛、依赖与 `dsh.bundle.patch`；`cordis.patch.yml` 以固定 `id: codewiki` 插入插件条目，实际默认值由 `index.js` 的 `Config` schema 定义。运行期解释器解析顺序为 `nativeEnginePython`、`DSH_CODEWIKI_PYTHON`、`python`，`doctor` 只读诊断环境闭合情况，不执行 `pip install`。

环境构建由 `tools/fsoft-engine/setup-env.sh` 在插件仓库之外创建 venv，按 `constraints.txt` 与 `locked-requirements.txt` 冻结快照落盘，执行 `pip check`、grammar 预下载与 import 冒烟；环境不闭合时运行期以 `engine-deps` 明确失败。

## 验证链路

```mermaid
flowchart LR
  Fix["中文 空格 fixture"] --> Nollm["probe-no-llm-graph.py\nR1-R5"]
  Vendored["vendor/fsoft-codewiki"] --> PatchProbe["probe-graph-patch.py\nC1-C5"]
  Baseline[".probe-fsoft/src"] --> PatchProbe
  PatchProbe --> Calls["probe-graph-callsites.py\n调用点级比对"]
  Calls --> Tests["test-vendored-analyzers.py\n14 条语义回归"]
  Verify["verify-vendored-analyzers.py\n6 条变异验证"] -->|确认区分力| Tests
  PatchProbe -.->|定位耗时| Timing["probe-graph-timing.py"]
  Timing -.->|验证并行假设| Parallel["probe-graph-parallel.py"]
  Timing -.->|定位超线性热点| Scaling["probe-graph-scan-scaling.py"]
```

验证工具以 `vendor/fsoft-codewiki` 为修复后源码、`.probe-fsoft/src` 为修复前上游快照，对比类探针通过自调用子进程隔离 `sys.modules`，避免两份源码在同一解释器内互相污染。`tools/fsoft-engine/fixtures/中文 空格 fixture/` 用于在没有模型依赖的情况下暴露中文与空格路径问题，并验证节点、依赖边与 artifact 采集。

## 核心组件文档

| 子模块 | 核心职责 | 关键文件 |
|---|---|---|
| [构建、打包与环境配置](build-packaging-and-configuration.md) | 定义 npm 发布、bundle 注入、配置入口、独立 venv 构建与中文空格 fixture | `package.json`、`cordis.patch.yml`、`tools/fsoft-engine/setup-env.sh`、`tools/fsoft-engine/constraints.txt`、`tools/fsoft-engine/locked-requirements.txt`、`tools/fsoft-engine/fixtures/中文 空格 fixture/` |
| [引擎探针与分析器验证工具](engine-probe-and-analyzer-verification-tools.md) | 提供 8 个 Python 探针，覆盖无模型端到端验收、图结构等价、调用点比对、语义回归、变异验证与性能测量 | `tools/fsoft-engine/probe-no-llm-graph.py`、`tools/fsoft-engine/probe-graph-patch.py`、`tools/fsoft-engine/probe-graph-callsites.py`、`tools/fsoft-engine/test-vendored-analyzers.py`、`tools/fsoft-engine/verify-vendored-analyzers.py`、`tools/fsoft-engine/probe-graph-timing.py`、`tools/fsoft-engine/probe-graph-parallel.py`、`tools/fsoft-engine/probe-graph-scan-scaling.py` |

## 与其他模块的关系

- [扩展编排 API 与 Worker](extension-orchestration-api-and-worker.md)：消费 `cordis.patch.yml` 注入的 `codewiki` 配置并触发真实编译任务。
- [FSoft Python 运行时](fsoft-engine-python-runtime.md)：依赖本模块构建的 venv 与锁定源码版本。
- [FSoft Python 运行时：源码分析](fsoft-engine-python-runtime-source-analysis.md)：提供 `source_exclude_patterns`，供探针与真实引擎入口共享排除规则。
- [原生运行时生命周期与环境进程](native-runtime-lifecycle-and-snapshot-state-env-and-process.md)：负责运行期 `doctor` 诊断与 `.codewiki/engine-lock.json` 指纹管理。
- [UI Webview 客户端](ui-webview-client.md)：由 `package.json` 的 `dsh.client.platform: "web"` 与 `exports["./client"]` 驱动。