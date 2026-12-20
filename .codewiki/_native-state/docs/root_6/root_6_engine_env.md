# root_6_engine_env：FSoft 引擎环境 provisioning 与测试 fixture

## 职责

本页覆盖 `root_6` 模块中未被委派给子代理的引擎环境资产：`tools/fsoft-engine/setup-env.sh` 与 `tools/fsoft-engine/fixtures/中文 空格 fixture/`。它们与 [图探针](root_6_graph_probes.md)、[分析器回归](root_6_analyzer_tests.md) 同属离线开发/验收资产，但关注的是**环境可复现性**和**非 ASCII 路径正确性**。

---

## setup-env.sh：可信 venv 构造器

### 背景：为什么不能 `pip install -r freeze.txt`

FSoft 上游依赖树中 `openai`、`pydantic-ai-slim`、`pydantic` 的版本约束互相冲突，直接按冻结清单做**正常解析**必然报 `ResolutionImpossible`（例如无法同时满足 `pydantic-ai-slim==2.61.0` 与带 `anthropic,cli,evals,google,logfire,mcp,openai,web` extras 的同版本包）。冻结清单本身是**已解析完成的完整环境快照**，因此脚本不做重解析，而是精确复制已验证的组合。

### 用法

```bash
bash tools/fsoft-engine/setup-env.sh <目标目录> <FSoft 源码根> [python 可执行文件]
```

示例：

```bash
# 正常：装仓库内 vendor 的那份（含本仓库修复）
bash tools/fsoft-engine/setup-env.sh ../.probe-fsoft/venv ../vendor/fsoft-codewiki

# 对照：未修改的上游快照，只用于量「修复前」
bash tools/fsoft-engine/setup-env.sh /tmp/venv-upstream ../.probe-fsoft/src
```

脚本只在插件仓库**之外**建环境：不把 venv 提进 git，也不碰 DSH 进程的 Python。

### 执行流程

```mermaid
flowchart TD
    A["校验 FSOFT_SRC/codewiki/ 与 locked-requirements.txt 存在"] --> B["python -m venv TARGET"]
    B --> C["VPY = TARGET/bin/python 或 TARGET/Scripts/python.exe"]
    C --> D["step1: pip install --no-deps -c constraints.txt -r locked-requirements.txt"]
    D --> E["step2: pip install --no-deps -e FSOFT_SRC"]
    E --> F["step3: pip check 反向验证依赖闭合"]
    F --> G["step3.5: 预下载 tree-sitter-language-pack grammar"]
    G --> H["step4: import 冒烟 codewiki/openai/pydantic/tree_sitter/litellm/tiktoken"]
    H --> I["完成：环境在 TARGET"]
```

关键步骤说明：

1. **`--no-deps` 全量安装冻结快照**：等价于精确复制已验证环境组合；约束文件 `constraints.txt` 防止清单中未钉死的间接依赖被 pip 升级跑偏。
2. **editable 安装引擎本体**：`pip freeze` 里不会出现 `codewiki` 自己（editable 安装只体现为依赖清单），所以必须显式 `pip install --no-deps -e "$FSOFT_SRC"`。
3. **`pip check`**：`--no-deps` 装出来的环境靠这一步兜底验证依赖闭合。
4. **预下载 grammar**：`tree-sitter-language-pack` 1.x 不把 grammar 打进 wheel，首次使用时才下载到 `cache_dir()`；Dart / Go / Lean / Vue / Zig 的分析都经它取 parser。脚本一次下全 `dart, go, javascript, lean, typescript, vue, zig`，保证离线机器第一次编译含 `.vue/.go/.dart` 的仓库不会在图阶段以 `GrammarUnavailableError` 失败。
5. **import 冒烟**：逐个 `importlib.import_module("codewiki" / "openai" / "pydantic" / "tree_sitter" / "litellm" / "tiktoken")`，任何一步非零即 `set -euo pipefail` 退出。

### 与打包的关系

`package.json` 的 `files` 明确把 `tools/fsoft-engine/setup-env.sh` 与 `locked-requirements.txt`、`constraints.txt` 纳入发布，因此用户通过 bundle 安装后可以直接运行该脚本；fixture 与探针脚本不进包。插件运行时的解释器解析（`nativeEnginePython` → `DSH_CODEWIKI_PYTHON` → `python`）与配置见 [cordis.patch.yml.md](../cordis.patch.yml.md)。

---

## fixtures/中文 空格 fixture：非 ASCII 路径夹具

`tools/fsoft-engine/fixtures/中文 空格 fixture/` 是一个刻意含**中文与空格**路径的小仓库，由 [probe-no-llm-graph.py](root_6_graph_probes.md) 通过 `DEFAULT_FIXTURE` 常量作为默认被测仓库。其源码结构刻意覆盖依赖图的多类节点：

```mermaid
flowchart LR
    RUN["scripts/run.py::main<br/>artifact 节点"] -->|"调用"| H["src/web/handler.py::Handler"]
    H -->|"依赖 core.engine"| E["src/core/engine.py::Engine / build_engine"]
    T["src/web/task.ts::TaskQueue<br/>TS/JS 节点"] -.->|"同仓库另一语言"| H
```

- `scripts/run.py::main`：Python 入口脚本（artifact 类），验证 artifact 节点是否被采集（对应 R5 判据）。
- `src/core/engine.py::Engine` / `build_engine`：被 web 层依赖的核心引擎，持有内部状态（`_calls` 计数）。
- `src/web/handler.py::Handler`：薄壳，把请求转交给 `Engine`，并操纵 `sys.path` 以支持 `from core.engine import ...`；用于验证 `core.engine -> web.handler` 方向的依赖边（对应 R3 判据）。
- `src/web/task.ts::TaskQueue` / `TaskQueue.push`：TypeScript fixture，验证 TS/JS 分析器在中文空格路径下也能出节点（对应 R2 判据中的 `typescript` 语言集合）。

`probe-no-llm-graph.py` 的 `--fixture` 默认指向本目录（`DEFAULT_FIXTURE`），`--out` 默认为脚本旁的 `out-1a/`；也可用 `--fixture` 覆盖为任意被测小仓库。该脚本要求 `--fsoft-src` 下存在 `codewiki/` 包，否则以退出码 3 报环境问题。

夹具的价值在于钉住一个真实风险：上游工具链常假设路径为纯 ASCII 且无空格，一旦失效会以「图为空」「依赖边缺失」「语言集合缺项」的形式静默退化，而编译流程看起来仍在跑。注意 [test-vendored-analyzers.py](root_6_analyzer_tests.md) 使用的是脚本内嵌的 `CASES` 源码字符串，并**不**读取本 fixture。

---

## 与其他模块的关系

```mermaid
flowchart LR
    ENV["setup-env.sh"] -->|"provisioning"| VENV["隔离 venv"]
    VENV -->|"运行探针"| PROBE["root_6_graph_probes"]
    VENV -->|"运行回归"| TEST["root_6_analyzer_tests"]
    VENV -->|"运行入口"| ENGINE["root_4 Python 引擎"]
    FIX["中文 空格 fixture"] --> PROBE
    FIX --> TEST
```

- 探针与回归测试都要求先跑本脚本构造环境，详见 [root_6_graph_probes.md](root_6_graph_probes.md) 与 [root_6_analyzer_tests.md](root_6_analyzer_tests.md)。
- 引擎在运行期如何被 `index.js` 调用、如何解析 `nativeEnginePython`，见 [root_2.md](../root_2.md)。
