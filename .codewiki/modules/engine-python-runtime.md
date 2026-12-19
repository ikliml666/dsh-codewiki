---
title: engine_python_runtime 模块概览
type: module
source_files:
  - lib/engine/python/channel_breaker.py
  - lib/engine/python/entry.py
  - lib/engine/python/fsoft_runtime.py
  - lib/engine/python/full_parallel_runtime.py
  - lib/engine/python/history_compaction.py
  - lib/engine/python/source_surface.py
  - lib/engine/python/stage_map.py
  - lib/engine/python/tree_coverage.py
tags: []
generated_by: fsoft-native
fsoft_page: engine_runtime_and_platform_foundation/engine_python_runtime.md
---
# engine_python_runtime 模块概览

`engine_python_runtime` 是 `engine_runtime` 的 Python 运行时支撑模块，位于 `engine_runtime_and_platform_foundation` 分组中。该模块把引擎侧对 Python 代码的调用统一到明确的入口协议与源码接口面，并通过模型访问防护和并行适配，为上层文档处理、规划与执行流程提供可复用的 Python 侧能力。

## 模块职责

- **统一运行时入口**：由 `entry_protocol` 定义 Python 运行时的入口与调用约定，连接引擎侧请求和 Python 侧处理逻辑。
- **明确源码边界**：由 `source_surface` 组织 Python 源码与模块的对外接口面，形成稳定的可调用范围。
- **约束模型访问**：由 `model_guard` 承载模型访问相关的防护与约束逻辑，降低运行时直接使用模型带来的风险。
- **适配并行执行**：由 `parallel_adapters` 将并行任务映射到 Python 运行时能力，为需要并行处理的场景提供适配层。

## 架构

下图展示模块的概念分层与协作关系，不表示严格的文件级依赖。`engine_runtime` 执行层通过入口协议进入模块，入口协议再协调源码接口面、模型防护与并行适配。

```mermaid
flowchart TB
    Host["engine_runtime 执行层"]
    subgraph PRT["engine_python_runtime"]
        EP["entry_protocol：入口与调用协议"]
        SS["source_surface：Python 源码接口面"]
        MG["model_guard：模型访问防护"]
        PA["parallel_adapters：并行执行适配"]
    end
    Host --> EP
    EP --> SS
    EP --> MG
    EP --> PA
    PA --> SS
```

在该结构中，`entry_protocol` 是对外接入点，负责将运行时调用引入模块；`source_surface` 提供可调用的 Python 侧实现边界；`model_guard` 与 `parallel_adapters` 分别从模型访问安全和并行执行两个方向补充运行时能力。

## 核心组件文档

| 组件 | 文档 | 关注点 |
| --- | --- | --- |
| `engine_python_runtime_entry_protocol` | engine_python_runtime_entry_protocol | Python 运行时入口、调用协议与交互边界 |
| `engine_python_runtime_source_surface` | engine_python_runtime_source_surface | Python 源码接口面与可调用实现范围 |
| `engine_python_runtime_model_guard` | engine_python_runtime_model_guard | 模型访问防护与运行时约束 |
| `engine_python_runtime_parallel_adapters` | engine_python_runtime_parallel_adapters | 并行执行适配与任务映射 |

理解该模块时，建议先阅读入口协议，再结合源码接口面确认可调用边界；模型访问防护与并行适配则可作为运行时安全性和执行能力的重要补充。