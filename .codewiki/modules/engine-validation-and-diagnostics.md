---
title: engine_validation_and_diagnostics 模块概览
type: module
source_files:
  - tools/fsoft-engine/probe-graph-callsites.py
  - tools/fsoft-engine/probe-graph-parallel.py
  - tools/fsoft-engine/probe-graph-patch.py
  - tools/fsoft-engine/probe-graph-scan-scaling.py
  - tools/fsoft-engine/probe-graph-timing.py
  - tools/fsoft-engine/probe-no-llm-graph.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/scripts/run.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/core/engine.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/handler.py
  - tools/fsoft-engine/fixtures/中文 空格 fixture/src/web/task.ts
  - tools/fsoft-engine/test-vendored-analyzers.py
  - tools/fsoft-engine/verify-vendored-analyzers.py
tags: []
generated_by: fsoft-native
fsoft_page: engine_validation_and_diagnostics.md
---
# engine_validation_and_diagnostics 模块概览

## 1. 模块定位

`engine_validation_and_diagnostics` 是 `tools/fsoft-engine/` 下的**引擎验收与诊断层**。它不参与插件运行时，也不随 npm 包发布，只在开发与验收阶段回答两个问题：

1. **正确性**：仓库内 vendored 的 FSoft Python 引擎（`vendor/fsoft-codewiki`）在性能优化之后，依赖图与分析器产物是否仍与上游快照（`.probe-fsoft/src`）逐项一致。
2. **性能与诊断**：优化带来了多少收益、剩余热点在哪里、逐文件分析能否通过多线程或多进程加速，以及各语言分析器是否存在按调用点重复计算的超线性增长。

该模块的验证对象是 FSoft 引擎中**完全无模型**的 tree-sitter 静态分析链路，因此所有检查都不需要模型、凭证或 DSH 插件，适合作为迁移与优化过程中的第一道验收关卡。

## 2. 模块架构

模块由两个互补的子模块组成：`fsoft_engine_validation` 在**合成的最小用例**上验证单个分析器函数的语义；`fsoft_engine_probes` 在**真实仓库**上验证整张依赖图、调用关系与性能表现。

```mermaid
flowchart TD
    subgraph MOD["engine_validation_and_diagnostics"]
        VAL["fsoft_engine_validation<br/>分析器语义回归"]
        PRB["fsoft_engine_probes<br/>引擎探针"]
    end

    subgraph SRC["两份被比对的源码树"]
        VENDOR["vendor/fsoft-codewiki<br/>含优化修复"]
        BASE[".probe-fsoft/src<br/>上游快照"]
    end

    subgraph ASSET["fixture 与共享依赖"]
        FIX["fixtures/中文 空格 fixture"]
        SS["source_surface.py<br/>排除模式"]
    end

    subgraph ENGINE["被测引擎"]
        ANALYZER["analyze_*_file 分析器"]
        GRAPH["DependencyGraphBuilder"]
    end

    VAL -->|"子进程 A"| BASE
    VAL -->|"子进程 B"| VENDOR
    VAL -->|"单函数产物比对"| ANALYZER
    VAL -->|"变异验证"| VENDOR

    PRB -->|"真实仓库整图比对"| VENDOR
    PRB -->|"基线对照"| BASE
    PRB -->|"端到端验收"| FIX
    PRB -->|"图构建与热点测量"| GRAPH
    PRB -->|"排除清单"| SS
```

架构上的关键点是**分层验收**：先用最小用例锁住单个分析器的语义，再在真实仓库上比较整图与耗时。这样当整图比对出现差异时，可以快速排除“分析器本身被改坏”，把问题定位到图构建、缓存或产物落盘层。

## 3. 子模块与核心组件

| 子模块 | 主要资产 | 验收对象 | 文档 |
| --- | --- | --- | --- |
| `fsoft_engine_validation` | `test-vendored-analyzers.py`、`verify-vendored-analyzers.py`、`fixtures/中文 空格 fixture` | 单个 `analyze_*_file` 的组件与调用关系；断言是否具有区分力 | [fsoft_engine_validation](fsoft-engine-validation.md) |
| `fsoft_engine_probes` | 六个独立命令行探针脚本 | 真实仓库的整张依赖图、relationship 级调用关系、耗时、并行收益与增长指数 | [fsoft_engine_probes](fsoft-engine-probes.md) |

`fsoft_engine_validation` 中的 fixture 同时被 `probe-no-llm-graph.py` 用作默认端到端验收仓库，因此两个子模块通过“同一份源码树 + 同一套语义预期”形成上下两层防线，但彼此不直接 import。

## 4. 共同设计约束

两个子模块遵循同一组验收原则，这些原则直接对应历史上的失效模式：

- **两份源码树必须在两个独立进程中运行**：`codewiki` 一旦进入 `sys.modules`，同进程内修改 `sys.path` 不会切换实现；同源比对得到的“0 差异”不能作为证据。
- **必须检查“用例是否真的跑到”**：缺少产物、参照侧为空、热点命中 0 次等情况都要显式报错，避免“假绿”。
- **排除清单从 `source_surface.py` 获取**：保证探针与真实入口使用相同的 `vendor/`、`.codewiki/` 产物与孤立 gitlink 排除规则。
- **退出码分层**：`0` 表示通过，`1` 表示存在差异，`2` 表示判据未通过，`3` 表示环境问题；不能把“环境坏了”读成“代码没问题”。
- **性能探针不冒充正确性探针**：并行与计时脚本可以吞掉异常以完成测量，但其结果不能作为产物正确的证据。

## 5. 推荐使用顺序

```mermaid
flowchart LR
    A["setup-env.sh<br/>建立隔离环境"] --> B["fsoft_engine_validation<br/>单函数语义等价"]
    B --> C["变异验证<br/>断言有区分力"]
    C --> D["fsoft_engine_probes<br/>无模型端到端"]
    D --> E["真实仓库整图比对<br/>组件级与 relationship 级"]
    E --> F["耗时、并行与增长指数<br/>定位剩余热点"]
```

先运行 `test-vendored-analyzers.py` 确认分析器语义未被优化改坏，再用 `verify-vendored-analyzers.py` 确认测试本身具有区分力；随后进入探针层，从无模型的端到端链路开始，逐步扩展到真实仓库的整图比对与性能诊断。

## 6. 核心组件文档

- 分析器语义回归、fixture 结构与变异验证：[fsoft_engine_validation](fsoft-engine-validation.md)
- 六个引擎探针、真实仓库比对与性能测量：[fsoft_engine_probes](fsoft-engine-probes.md)
- 被测引擎运行时与 Python 运行时：[engine_runtime](engine-runtime.md)、[engine_python_runtime](engine-python-runtime.md)
- 探针运行环境搭建与打包范围：[build_and_config](build-and-config.md)