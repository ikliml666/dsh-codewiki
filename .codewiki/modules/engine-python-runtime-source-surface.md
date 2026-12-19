---
title: 源码分析面定义（source_surface.py）
type: module
source_files:
  - lib/engine/python/source_surface.py
tags: []
generated_by: fsoft-native
fsoft_page: engine_runtime_and_platform_foundation/engine_python_runtime/engine_python_runtime_source_surface.md
---
# 源码分析面定义（source_surface.py）

`lib/engine/python/source_surface.py` 是「什么算这个项目的源码」这条判断的**唯一定义处**。它对外提供一份给 FSoft 依赖分析器使用的排除清单，把 wiki 产物、仓库内 vendor 的第三方源码、以及「孤立 gitlink」挡在源码分析面之外。

这个模块本身很小、没有副作用，但它的存在解决了一个真实的生产事故：判断逻辑原先住在协议入口 [`entry.py`](engine-python-runtime-entry-protocol.md) 里，而 `entry.py` 在模块顶层就把 `sys.stdout` 替换成只允许协议帧的守卫；任何 `from entry import source_exclude_patterns` 的调用方在 import 的一瞬间都会把自己的 stdout 也换掉。把它独立出来之后，探针可以安全 import，协议守卫则仍然只作用于真正的入口。

## 为什么独立成模块

```mermaid
flowchart LR
    subgraph before["迁移前：规则定义在 entry.py"]
        A1["探针 from entry import source_exclude_patterns"] --> A2["import 触发模块顶层 stdout 守卫"]
        A2 --> A3["探针的 print json 改道 stderr"]
        A3 --> A4["父进程读不到任何字节"]
        A4 --> A5["表现为 构建没有输出 JSON"]
    end
    subgraph after["迁移后：规则独立到 source_surface.py"]
        B1["探针 import source_surface"] --> B2["纯模块无副作用 stdout 不变"]
        B2 --> B3["print json 仍走真 stdout"]
        B3 --> B4["父进程正常解析 JSON"]
    end
```

- 协议入口 `entry.py` 在模块顶层把 `sys.stdout` 换成 `_ProtocolOnly` 守卫（见[入口与协议页](engine-python-runtime-entry-protocol.md)），因为上游 codewiki 的 `branding.py` / `generate.py` 会往 stdout 打横幅，污染 DSH 与引擎之间的协议流。
- 后果：任何从 `entry.py` import 源码判断规则的代码，import 那一刻就丢失了 stdout。验证与诊断探针（见 [fsoft_engine_probes](fsoft-engine-probes.md)）踩过这个坑——它们的 `print(json)` 全进了 stderr，父进程一个字节都读不到，表现为「构建没有输出 JSON」。
- 解法：把「源码分析面」放到本模块。需要规则的探针可以安全 import；协议守卫仍然只作用于真正的入口。

## 排除清单的构成

模块用两组模块级常量 + 一组动态计算来界定排除面：

| 类别 | 定义处 | 内容 | 为什么排除 |
| --- | --- | --- | --- |
| Wiki 产物 | `WIKI_PRODUCT_PATTERNS` | `(".codewiki", "CodeWiki.md")` | 本插件自己的 wiki 产物，每轮编译都会改写，不能当成源码 |
| Vendor 第三方源码 | `VENDOR_PATTERNS` | `("vendor",)` | 仓库内 vendor 的第三方源码副本（各目录有 `FORK.md`）。是依赖而非本仓库源码；分析它们会把依赖当成架构的一部分，稀释聚类与叶子判定、吃光编译预算。它们 **tracked 且不是 gitlink**，所以两边的既有排除都盖不住：`use_gitignore=True` 只管未跟踪文件，孤立 gitlink 排除只管 mode 160000 |
| 孤立 gitlink | `dangling_gitlink_patterns(repo_path)` 动态计算 | 被提交进索引、但没有 `.gitmodules` 登记的嵌套仓库路径 | mode 160000 指向另一个仓库的 commit，连 `git checkout` 都不会恢复内容；tracked 使 gitignore 失效，引擎会把整个嵌套仓库当源码分析 |

关键边界：**正规 submodule（`.gitmodules` 里有登记的）不排除**——那种内容是项目架构的一部分，改变其既有语义不在缺陷修复范围内。这里只收「没有 `.gitmodules` 就永远 checkout 不出来」的孤立指针。

## 架构与组件关系

```mermaid
flowchart TB
    subgraph consumers["消费侧"]
        probe["验证与诊断探针<br/>probe-graph-*.py"]
        analyzer["FSoft RepoAnalyzer / DependencyGraphBuilder"]
    end

    subgraph surface["本模块 source_surface.py"]
        api["source_exclude_patterns<br/>公开 API"]
        dangle["dangling_gitlink_patterns"]
        gmp["_gitmodules_paths"]
        consts["WIKI_PRODUCT_PATTERNS<br/>VENDOR_PATTERNS"]
    end

    subgraph externals["外部依赖"]
        gitcli["git CLI<br/>ls-files --stage -z"]
        gmfile["仓库 .gitmodules"]
        index[".git 索引"]
        entry["entry.py 协议入口<br/>含 stdout 守卫"]
    end

    probe -->|"sys.path.insert 后安全 import"| api
    analyzer -->|"default 与 user 模式合并进自身字段"| api
    api --> consts
    api -->|"repo_path 非 None 时"| dangle
    dangle --> gitcli
    dangle --> index
    dangle --> gmp
    gmp --> gmfile
    entry -.->|"规则曾在此定义，已迁出以解耦"| api
```

上游的依赖分析器把默认排除模式与用户自定义模式合并进自己的字段，因此本模块返回的是**新列表而不是共享的模块级常量**——共享同一个 list 会让两处互相污染。

### 依赖关系

```mermaid
flowchart LR
    subgraph mod["source_surface.py"]
        api["source_exclude_patterns"]
        dgl["dangling_gitlink_patterns"]
        gmp["_gitmodules_paths"]
        wpp["WIKI_PRODUCT_PATTERNS"]
        vp["VENDOR_PATTERNS"]
    end
    api --> wpp
    api --> vp
    api --> dgl
    dgl --> gmp
    dgl -->|"subprocess.run"| gitcli["git CLI"]
    dgl -->|"读取 .git 索引"| idx[".git index"]
    gmp -->|"Path.read_text"| gmf["仓库 .gitmodules"]
    gitcli --> env["仓库必须是 git 仓库"]
```

模块只依赖 Python 标准库（`subprocess`、`pathlib`）与仓库自带的 `git` 命令行；不依赖 LLM、网络或引擎运行时状态。

## 核心函数

### `_gitmodules_paths(repo_path)`

读取 `.gitmodules`，返回其中登记的 submodule 路径集合（没有该文件或不可读时返回空集）。

处理要点：

- 用 `Path(repo_path) / ".gitmodules"` 读取，`encoding="utf-8", errors="replace"`。
- 逐行扫描，只认以 `path` 开头的行（经 `strip()` 后），按 `=` 切分取右侧值。
- 值再 `strip()` 并把反斜杠 `\` 归一为正斜杠 `/`，非空才加入集合。
- 用 `try/except` 兜底所有异常：没有 `.gitmodules` 或不可读都算「没有登记」。

它是本模块唯一被标注为「核心组件」的内部函数，被 `dangling_gitlink_patterns` 用来做白名单过滤。

### `dangling_gitlink_patterns(repo_path)`

找出「被提交进索引、但没有 `.gitmodules` 登记」的嵌套仓库（孤立 gitlink），返回相对路径列表（如 `['.probe-fsoft/src']`）。

```mermaid
flowchart TD
    A["dangling_gitlink_patterns repo_path"] --> B["git -C repo ls-files --stage -z<br/>capture_output, timeout=30s, DEVNULL"]
    B --> C{"抛异常 或 returncode != 0 ?"}
    C -->|"是"| Z["返回空列表"]
    C -->|"否"| D["按 NUL 字符切分 stdout"]
    D --> E["筛出以 160000 开头的条目<br/>mode=160000 即 gitlink"]
    E --> F{"存在 gitlink ?"}
    F -->|"否"| Z
    F -->|"是"| G["按制表符切分取 path<br/>strip 并反斜杠转正斜杠"]
    G --> H["调用 _gitmodules_paths 取登记路径集合"]
    H --> I["过滤：保留不在登记集合中的路径"]
    I --> J["返回孤立 gitlink 相对路径列表"]
```

要点与容错设计：

- 命令 `git -C <repo> ls-files --stage -z`，索引条目格式是 `160000 <sha> <stage>\t<path>`；用 `-z` 以 NUL 分隔，避免路径中的空格/特殊字符问题。
- 用 `encoding="utf-8", errors="replace"` 与 `stdin=subprocess.DEVNULL`，`timeout=30`。
- 三重失败兜底：非 git 仓库 / git 缺失 / 超时 → `except Exception` 返回空列表；`returncode != 0` 返回空列表；没有 gitlink 返回空列表。
- 排除是**优化**而不是编译的前置条件，绝不能因为它失败而让整轮编译挂掉（见下方失效模式）。

### `source_exclude_patterns(repo_path=None)`

给 FSoft 依赖分析的统一排除清单，是本模块对外的公开 API。

```mermaid
flowchart TD
    A["source_exclude_patterns repo_path=None"] --> B["patterns = list WIKI_PRODUCT_PATTERNS"]
    B --> C["patterns.extend VENDOR_PATTERNS"]
    C --> D{"repo_path 是 None ?"}
    D -->|"是"| F["返回 patterns"]
    D -->|"否"| E["patterns.extend dangling_gitlink_patterns repo_path"]
    E --> F
```

- 返回**新列表**（`list(WIKI_PRODUCT_PATTERNS)` 后再 `extend`），避免调用方合并 default/user 模式时污染模块级常量。
- `repo_path` 省略时只给静态模式（wiki 产物 + vendor），保持旧调用方兼容；给了仓库路径才额外计算孤立 gitlink。
- 注意：函数 docstring 里「省略时只返回 wiki 产物模式」的描述略滞后于实现——当前实现无论是否给 `repo_path` 都会包含 `VENDOR_PATTERNS`，文档以实际代码行为为准。

## 数据流与调用序列

```mermaid
sequenceDiagram
    participant P as 探针 main
    participant SP as sys.path
    participant SS as source_surface.py
    participant G as git CLI / .gitmodules
    participant FA as FSoft 依赖分析器

    P->>SP: insert 0, lib/engine/python
    P->>SS: import source_exclude_patterns
    Note over SS,P: 纯模块 无 stdout 守卫 print json 仍走真 stdout
    P->>SS: source_exclude_patterns repo
    SS->>SS: patterns = WIKI_PRODUCT_PATTERNS 加 VENDOR_PATTERNS
    SS->>G: dangling_gitlink_patterns 触发 git ls-files --stage -z
    G-->>SS: gitlink 索引条目
    SS->>G: _gitmodules_paths 读取 .gitmodules
    G-->>SS: 已登记 submodule 路径集合
    SS-->>P: 排除模式新列表
    P->>FA: 以排除模式构建依赖图
```

验证与诊断探针（如 `probe-graph-parallel.py`、`probe-graph-scan-scaling.py`）会先把 `lib/engine/python` 插入 `sys.path`，再 import 本模块的辅助函数，从而复用与真实构建一致的文件发现规则。这类探针的完整职责见 [fsoft_engine_probes](fsoft-engine-probes.md)。

## 设计决策与失效模式

### 0.16.3 现场：孤立 gitlink 引发的零产出

- 本仓库里 `.probe-fsoft/src` 是一次探针克隆误提交的 gitlink，18MB / 186 个文件进入了分析面。
- 引擎为它建图、聚类、判定叶子节点，stderr 刷出成片 `Skipping invalid leaf node '.probe-fsoft/src/...' - not found in components`，最终在 45 分钟引擎超时上限上被进程树终止，整轮编译零产出。
- 而本仓库真正的源码只有 7 个 `.py`。`dangling_gitlink_patterns` 的 docstring 完整记录了这次事故，是本模块动态排除逻辑的直接来源。

### 为什么失败要「静默」

读不到索引、git 缺失、超时、非 git 仓库——全部返回空列表。排除只是优化，绝不能反过来成为编译的前置条件；这是从「守护进程被辅助逻辑拖垮」的角度做的取舍。

### 为什么正规 submodule 不排除

`.gitmodules` 里登记的 submodule 是项目架构的一部分，排除它们会改变既有语义。本模块只处理「没有登记就永远 checkout 不出来」的孤立指针，把影响面收到最小。

### 为什么返回新列表

调用方 `RepoAnalyzer` 会把默认模式与用户模式合并进自己的字段；共享同一个 list 会让两处互相污染，因此每次调用都构造一个新的列表返回。

## 依赖与运行环境

- 需要仓库是一个 git 仓库，且环境里有可执行的 `git` 命令（`git ls-files`）。非 git 场景会被安全降级为空列表。
- Python 依赖仅标准库；模块被打包进插件的 `lib` 目录（见 [`package.json`](build-and-config.md) 的 `files` 字段）。
- 原生引擎的 Python 环境由 `tools/fsoft-engine/setup-env.sh` 建立（见 [build_and_config](build-and-config.md)）；本模块随引擎入口一起运行在该环境中。

## 在系统中的位置与相关模块

```mermaid
flowchart LR
    root["engine_runtime_and_platform_foundation"] --> py["engine_python_runtime"]
    py --> ss["本模块 source_surface"]
    py --> ep["entry_protocol"]
    py --> pa["parallel_adapters"]
    py --> mg["model_guard"]
    root --> probes["engine_validation_and_diagnostics"]
    probes -.->|"安全 import 辅助函数"| ss
    ss -.->|"规则原属入口 已迁出"| ep
```

- 父模块：[engine_runtime_and_platform_foundation](engine-runtime-and-platform-foundation.md) · [engine_python_runtime](engine-python-runtime.md)
- 同层模块：[入口与协议 `entry_protocol`](engine-python-runtime-entry-protocol.md)（解释 stdout 守卫及规则迁出背景）、[并行适配器 `parallel_adapters`](engine-python-runtime-parallel-adapters.md)、[模型守卫 `model_guard`](engine-python-runtime-model-guard.md)
- 相关运行层：[引擎运行时 `engine_runtime`](engine-runtime.md) · [构建与配置 `build_and_config`](build-and-config.md)
- 消费方：[验证与诊断探针 `fsoft_engine_probes`](fsoft-engine-probes.md)

## 接口速查

| 名称 | 类型 | 作用 |
| --- | --- | --- |
| `WIKI_PRODUCT_PATTERNS` | 常量 | wiki 产物排除模式 `(".codewiki", "CodeWiki.md")` |
| `VENDOR_PATTERNS` | 常量 | vendor 第三方源码排除模式 `("vendor",)` |
| `source_exclude_patterns(repo_path=None)` | 公开函数 | 返回给依赖分析器的排除模式新列表 |
| `dangling_gitlink_patterns(repo_path)` | 内部函数 | 返回未登记的 gitlink 相对路径列表 |
| `_gitmodules_paths(repo_path)` | 内部函数 | 返回 `.gitmodules` 登记的 submodule 路径集合 |
