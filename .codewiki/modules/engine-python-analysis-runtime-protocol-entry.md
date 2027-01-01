---
title: 协议入口与 doctor（entry.py）
type: module
source_files:
  - lib/engine/python/entry.py
tags: []
generated_by: fsoft-native
fsoft_page: Workspace_Source_Analysis_and_Search_Foundation/engine_python_analysis_runtime/engine_python_analysis_runtime_protocol_entry.md
---
# 协议入口与 doctor（entry.py）

## 简介

`lib\engine\python\entry.py` 是 FSoft 原生引擎的 **JSON-lines 薄入口**（阶段 2）。它**不是算法实现**：依赖图、聚类、文章写作、增量 diff 全部由上游 `CLIDocumentationGenerator`（FSoft）完成；本文件只承担四项职责：

1. 把 stdin 的一行 JSON 请求翻译成一次 FSoft 调用（`doctor` / `generate` / `update` / `cancel`）；
2. 把 FSoft 的五段进度经由 `stage_map.py` 翻译成引擎八段契约，以 JSON 行推给 Node 侧；
3. 把成功 / 失败 / 取消翻译成 `EngineResult`（与 `lib\engine\contract.js` 同一份语义）；
4. 守住两条红线：**不读本机凭证库**、**不让 FSoft 的打印污染协议流**。

本模块是 [Python 引擎分析运行时](engine-python-analysis-runtime.md) 的核心组成，与 [模型通道空产出熔断器](engine-python-analysis-runtime-channel-breaker.md)、[增量检查点与受管状态](engine-python-analysis-runtime-incremental-checkpoint.md)、[源码分析面与阶段映射](engine-python-analysis-runtime-surface-and-stage-map.md) 共同构成插件对上游 FSoft 引擎的接管层；其 Node 侧对端是 [Node/Python 协议客户端](engine-invocation-and-native-runner-node-python-client.md) 与 [原生编译编排与裁决链](engine-invocation-and-native-runner-native-orchestration.md)。

### 三条设计红线

| 红线 | 实现 | 原因 |
| --- | --- | --- |
| stdout 一开始就被接管 | `_ProtocolOnly` 在**导入任何 codewiki 模块之前**替换 `sys.stdout` | click 8.5 的 `_default_text_stdout` 会缓存 text stdout 包装器，事后替换拦不住已缓存引用；FSoft 大量使用 `print` / `click.secho` / `print_banner` |
| 不读本机凭证库 | `_model_config()` 只读进程环境变量，直接构造 config dict 交给 adapter，绕开 `ConfigManager` | `ConfigManager` 会读 `~/.codewiki/config.json` 或系统 keyring；迁移后密钥只存在于进程环境变量（由 Node 侧 loopback 桥注入） |
| 退出码只表达进程层结果 | `main()` 恒返回 `0`，协议破坏也用 `0` 退出 + `failed result` 表达 | 语义以最后一条 `result` 行为准；Node 侧需要结构化失败原因，而不是一句「exit 1」 |

## 总体架构

```mermaid
flowchart TB
  subgraph Node["Node 侧（宿主进程）"]
    NR["native-run.js::runNativeJob<br/>生成 payload / 裁决终态"]
    BR["llm-bridge.js::startLlmBridge<br/>loopback /v1 与占位 key"]
    CL["client.js::runEngine<br/>spawn + stdin 一行 JSON + 协议读取"]
  end

  subgraph Entry["entry.py 进程边界"]
    BOOT["顶层初始化<br/>UTF-8 流补丁 + _popen_init_utf8<br/>sys.stdout = _ProtocolOnly"]
    MAIN["main()<br/>emit_hello + 读一行 + json.loads"]
    HR["handle_request(msg)<br/>平铺 payload / ACTIONS / docsDir 排他锁"]
    DOC["action_doctor<br/>engine version + pip check"]
    GEN["action_generate<br/>config 组装 + adapter.generate"]
    PROTO["emit / emit_progress / emit_result<br/>_EMIT_LOCK 串行整行写出"]
    BRG["bridge_progress<br/>tracker 三方法替换 + 心跳线程"]
    TAP["_DetailHandler + attach_detail_tap<br/>只读日志旁路探针"]
    RES["终态构造<br/>failure / _done_result / _salvage / _cancelled_result"]
  end

  subgraph PyDeps["同层 Python 运行时模块"]
    CB["channel_breaker.py<br/>install / ChannelBreakerTripped"]
    FR["fsoft_runtime.py<br/>install_incremental_adapters / budget retry"]
    SM["stage_map.py<br/>map_stage / percent_of / articles_percent"]
    SS["source_surface.py<br/>source_exclude_patterns"]
  end

  subgraph FSoft["上游 FSoft（vendor）"]
    AD["CLIDocumentationGenerator<br/>依赖图 / 聚类 / 文章 / 增量 diff"]
    TR["ProgressTracker(total_stages=5)"]
  end

  NR -->|"engineFor + payload"| CL
  BR -->|"CODEWIKI_BASE_URL / API_KEY"| CL
  CL -->|"JSON 请求行 stdin"| MAIN
  MAIN --> HR
  BOOT -.->|"import codewiki 之前装好"| AD
  HR --> DOC
  HR --> GEN
  GEN --> CB
  GEN --> FR
  GEN --> SS
  GEN --> AD
  AD --> TR
  GEN --> BRG
  BRG --> TR
  BRG --> TAP
  BRG --> SM
  BRG --> PROTO
  DOC --> PROTO
  GEN --> RES
  RES --> PROTO
  PROTO -->|"hello / progress / result 到真 stdout"| CL
  AD -->|"模型请求 /v1/chat/completions"| BR
  CL -->|"EngineResult"| NR
```

### 协议流守卫：为什么必须在 import codewiki 之前

FSoft 内部大量通过 `print` / `click.secho` / `print_banner` 往 stdout 写人类文案（`codewiki/cli/utils/branding.py`、`codewiki/cli/commands/generate.py:544`），而 click 会缓存 text stdout 包装器。因此 `_ProtocolOnly` 在模块顶层、任何 codewiki 导入之前就把 `sys.stdout` 换掉：

| 方法 | 行为 | 目的 |
| --- | --- | --- |
| `write(text)` | 全部改道 `sys.stderr`，返回 `len(text)` | 人类文案变成日志，不污染协议流 |
| `flush()` | 转发到 `sys.stderr.flush()` | FSoft 进度条 flush 不会把半行日志挤进协议流 |
| `isatty()` | 返回 `False` | 让库按非终端处理 |
| `fileno()` | 返回 `sys.stderr.fileno()` | 某些库拿 fileno 判断终端，避免抛错 |
| `encoding` | 属性返回 `"utf-8"` | 与协议行编码一致 |

唯一的协议出口是 `emit(obj)`：保存的 `_REAL_STDOUT` 句柄 + `json.dumps(obj, ensure_ascii=False)` + 换行 + `flush()`。心跳线程与主线程并发写协议行，`_EMIT_LOCK` 保证整行串行（GIL 仅保证单次 `write`，文本缓冲流的一次写出可能被拆成多次底层写）。

### UTF-8 三层流补丁和 `_popen_init_utf8`

Windows 下 Python 的 stdin/stdout 默认按 locale（cp936）编码，而 Node 侧一律按 UTF-8 收发协议行。入口在顶层把三条流钉成 UTF-8：

- `_REAL_STDOUT` 与 `sys.stderr`：`reconfigure(encoding="utf-8", errors="replace")`——宁可读得到，不因坏字节中断协议行；
- `sys.stdin`：`reconfigure(encoding="utf-8")`（strict）——非法请求行应当场报错，而不是替换成乱码路径后继续；
- 注意 stdin 这一半不能靠外部 `PYTHONUTF8` / `PYTHONIOENCODING` 兜底，那只在本插件派生的进程里成立，直接调入口的测试/诊断脚本同样会踩中文路径变乱码的坑。

第三层水位是**子进程的 text 模式**：FSoft 内部（如 `dependency_analyzer/analysis/repo_analyzer.py:51`）用 `subprocess.run(..., text=True)` 读 `git rev-parse --show-toplevel`，Windows 上按 gbk 解码 UTF-8 路径会抛 `UnicodeDecodeError`，进而 `Path(None.strip())` 触发 `AttributeError`，整轮编译以「引擎内部错误」失败。由于 vendor 锁版本不改 FSoft 源码，顶层用 `_popen_init_utf8` 包装 `subprocess.Popen.__init__`：仅当 `text=True` 或 `universal_newlines=True` 且调用方未显式给 `encoding` / `errors` 时补上 `encoding="utf-8", errors="replace"`，二进制调用保持原样。

## 协议消息与请求处理

### 协议常量

| 常量 | 值 | 说明 |
| --- | --- | --- |
| `PROTOCOL_VERSION` | `1` | `hello` 帧里的 `protocolVersion`，与 `client.js` 的 `ENGINE_PROTOCOL_VERSION` 对应 |
| `CONTRACT_VERSION` | `3` | 进度帧与终态里的 `contractVersion`，与 `lib\engine\contract.js` 的 `ENGINE_CONTRACT_VERSION` 同步；单独抽常量避免多处字面量升版漏改 |
| `ACTIONS` | `("doctor", "generate", "update", "cancel")` | 白名单 action |
| `_WRITTEN_RECOUNT_SEC` | `2.0` | `writtenCount` 重新清点间隔（秒） |
| `_HEARTBEAT_SEC` | `10.0` | 心跳间隔（秒），须显著小于 `client.js` 的 `silenceMs` |
| `_DETAIL_MAX_LEN` | `80` | 进度帧里模块名截断长度 |

### 消息类型

```mermaid
sequenceDiagram
  participant N as client.js::runEngine
  participant E as entry.py::main
  participant H as handle_request
  participant A as action_generate / doctor
  participant F as FSoft CLIDocumentationGenerator
  participant B as llm-bridge.js

  N->>E: stdin 一行 JSON {requestId, action, ...payload} + EOF
  E-->>N: hello {protocolVersion: 1, engine: "fsoft-native"}
  alt 无请求行或非法 JSON
    E-->>N: result {requestId: "", outcome: "failed", error.code: "engine-protocol"}
  else 合法 JSON
    E->>H: handle_request(msg)
    H->>H: 合并 payload ({**nested, **flat}) / 校验 requestId 与 action
    alt action == cancel
      H-->>E: {cancelled: True}
    else action == doctor / generate / update
      opt 提供了 docsDir
        H->>H: _acquire_docs_dir_lock(docsDir)
      end
      H->>A: action_doctor / action_generate
      opt generate / update
        A->>A: _model_config() 读环境变量
        A-->>N: progress env 100 环境与模型通道就绪
        A->>A: install_channel_breaker(payload["emptyStreakLimit"])
        A->>A: install_module_budget_retry() / install_incremental_adapters()
        A->>F: CLIDocumentationGenerator(...).generate()
        loop 阶段 start / update / complete 与心跳
          F->>A: ProgressTracker 回调
          A-->>N: progress {stage, percent, writtenCount, detail, ...}
        end
        F->>B: POST /v1/chat/completions（经环境变量注入的桥）
        B-->>F: SSE / completion
      end
      A-->>E: EngineResult（或 cancel 控制应答）
      E-->>N: result {requestId, result}
      opt done / partial 且给了 commitId
        H->>H: _align_artifact_commit(docsDir, commitId)
      end
      opt 提供了 docsDir
        H->>H: _release_docs_dir_lock(docsDir)
      end
    end
  end
  E-->>N: exit 0（进程层恒 0，语义以 result 为准）
```

### `main()` 与 `handle_request(msg)`

`main()` 先 `emit_hello()`，再读一行 stdin：

- 空行或非法 JSON：回 `emit_result("", failure("engine-protocol", ...))` 并返回 `0`，保证任何路径都有可机读的终态；
- 否则调用 `handle_request(msg)` 得到 `(request_id, result)` 并 `emit_result`；
- `__main__` 外层捕获 `KeyboardInterrupt`（外层杀进程树时可能落到这里），尽力回一条 `_cancelled_result("")` 再 `sys.exit(0)`。

`handle_request(msg)` 的关键行为：

1. 请求必须是 dict 且带非空 `requestId`，否则回 `engine-protocol` 失败；
2. `action` 必须在 `ACTIONS` 内，否则回「未登记的 action」；
3. **入参兼容平铺与嵌套两种形状**：契约与 `client.js` 按 `{requestId, action, ...payload}` 平铺发送，早期实现只读 `msg["payload"]` 导致 `repoPath` / `docsDir` / `commitId` / `updateOptions` 丢失（真机事故：`docsDir` 丢失会回退写进 `repo/.codewiki`，造成 `_native-state/docs/_native-state/docs/...` 自嵌套与死链）。现在 `payload = {**nested, **flat}`，顶层平铺优先；
4. `action == "cancel"` 立即返回 `{"cancelled": True}`——按契约这是**控制面应答而非 `EngineResult`**。实际取消由 Node 侧直接杀进程树（`lib\engine\process-tree.js`），入口侧 cancel 只覆盖「请求已受理但还没开始跑」的场景；
5. `generate` / `update` 在给出 `docsDir` 时先获取排他锁，执行完在 `finally` 中释放；
6. `done` / `partial` 且 payload 给了 `commitId` 时调用 `_align_artifact_commit` 修正 `metadata.json` 的 `generation_info.commit_id`（上游异常/覆盖分支可能沿用旧 commit，修正失败只记 warning，交由质量门裁决，绝不抛出异常撕掉协议流）。

### 产物目录排他锁

同一 `docsDir` 同一时刻只允许一个引擎进程写。锁文件常驻不删除（`<docsDir>.engine.lock`，配套 `<docsDir>.engine.lock.pid`），避免释放后 unlink 与等待方 open→lock 之间出现「两个进程各持不同 inode 的同名牌锁」窗口。

```mermaid
flowchart TD
  A["_acquire_docs_dir_lock(docs_dir, timeout_s=20, poll_s=0.2)"] --> B{"open(lp, a+b) 成功?"}
  B -->|"否"| Z["记录 open-failed，等待后重试"]
  B -->|"是"| C{"_try_os_lock 成功?"}
  C -->|"是"| D["写 PID 到 .pid 文件<br/>登记 _LOCK_HANDLES<br/>返回 True"]
  C -->|"否（被占用）"| E["读取 holder_pid"]
  E --> F{"holder 存活且非自身?"}
  F -->|"否"| Z
  F -->|"是"| G["_command_line_of(holder_pid)<br/>含 entry.py 且非祖先进程?"]
  G -->|"是：确认残留引擎"| H["_kill_pid_tree(holder_pid)<br/>Windows taskkill /T /F<br/>POSIX os.killpg SIGKILL"]
  G -->|"否：防 PID 复用误杀"| I["记为 non-engine-or-unverified"]
  H --> Z
  I --> Z
  Z --> J{"超过 timeout_s?"}
  J -->|"否"| A
  J -->|"是"| K["raise TimeoutError<br/>handle_request → failure(engine-timeout)"]
```

平台细节：`_try_os_lock` 在 Windows 用 `msvcrt.locking`（`MSVC_LOCK_OFFSET = 4096`），POSIX 用 `fcntl.flock(LOCK_EX | LOCK_NB)`；`_pid_alive` 在 Windows 用 `OpenProcess` + `GetExitCodeProcess` 检查 `STILL_ACTIVE`，POSIX 用 `os.kill(pid, 0)`；`_ancestor_pids` 通过 `wmic`（Windows）或 `/proc/<pid>/stat`（POSIX）收集祖先 PID，`_kill_pid_tree` 拒绝杀祖先进程，防止误杀宿主。

## 核心组件详解

### `_ProtocolOnly`

见上文「协议流守卫」。它在顶层替换 `sys.stdout`，把 FSoft 的所有打印改道 stderr；协议写出统一走 `_REAL_STDOUT` 的 `emit()`。

### `_popen_init_utf8`

见上文「UTF-8 三层流补丁」，顶层替换 `subprocess.Popen.__init__`，为未显式指定编码的 text 模式子进程补 UTF-8 默认编码。

### `main()`

见上文「`main()` 与 `handle_request(msg)`」。进程退出码恒为 `0`，协议破坏通过 `failed` 终态结构化上报。

### `emit` 与协议帧构造

| 函数 | 产出 |
| --- | --- |
| `emit_hello()` | `{"type": "hello", "protocolVersion": 1, "engine": "fsoft-native"}` |
| `emit_progress(...)` | `type="progress"` 帧，含 `requestId`、`contractVersion`、`stage`、`percent`、`message`、`writtenCount`、`failedCount`、`totalCount`、`pagesWritten`、`detail` |
| `emit_result(request_id, result)` | `{"type": "result", "requestId": ..., "result": result}` |
| `failure(code, message, stage, request_id, usage)` | 构造 `outcome="failed"` 的完整 `EngineResult`；`message` 截断 4000 字且绝不拼凭证内容；`usage` 显式传入以保留熔断等中途终止的真实花费 |

### `_model_config()` 与环境变量

模型通道由 Node 侧桥注入，密钥只活在进程环境变量中；错误信息只说「环境变量名」，绝不打印值，避免被误设成密钥的变量写进 job 日志。

| 环境变量 | 常量 | 说明 |
| --- | --- | --- |
| `CODEWIKI_BASE_URL` | `ENV_BASE_URL` | 必填，loopback 桥地址 |
| `CODEWIKI_API_KEY` | `ENV_API_KEY` | 必填，占位 key（每次启动随机生成，不落盘） |
| `CODEWIKI_MAIN_MODEL` | `ENV_MAIN_MODEL` | 必填，主模型 |
| `CODEWIKI_CLUSTER_MODEL` | `ENV_CLUSTER_MODEL` | 可选，缺省回落到 `main_model` |

返回的 config dict 包含 `base_url`、`api_key`、`main_model`、`cluster_model`、`fallback_model`（**恒等于 `main_model`**）、`provider="openai-compatible"`。`fallback_model` 必须显式给：adapter 通过 `self.config.get("fallback_model")` 透传，缺省 `None` 会让 FSoft 的 `create_fallback_models` 在 `model_name.lower()` 上抛 `AttributeError`（必崩在 graph 阶段开头）。同源 fallback 的关闭见 [模型通道空产出熔断器](engine-python-analysis-runtime-channel-breaker.md)。

### `action_doctor()`：环境可信性

`doctor` 是编译前置门禁（见 [原生编译编排与裁决链](engine-invocation-and-native-runner-native-orchestration.md) 阶段 1），回答「这个解释器的环境能不能信」：

1. `emit_progress(request_id, "env", 5, "探测引擎版本与依赖")`；
2. `_engine_version()`：先尝试 `import codewiki` 取 `__version__`，失败再试 `importlib.metadata.version("codewiki")`，都失败返回 `""` → `failure("engine-missing", ...)`，附 `checks=[{import: false}, {python: true}]`；
3. `_pip_check(timeout=120)`：跑 `sys.executable -m pip check`（UTF-8 解码、捕获输出截断 2000 字），检测半装 venv 导致的依赖不闭合，避免 FSoft 在生成中途才因缺包崩掉、白烧整轮模型调用；
4. 不通过 → `failure("engine-deps", check_out, "env", request_id)`，带 `checks` 与 `engine.deps`；通过 → `outcome="done"`、`stage="env"`，`engine` 含 `version` / `python` / `deps.ok` / `deps.summary`。

这也是 `channel_breaker.py` 把所有 pydantic-ai 导入延迟到 `install()` 内的原因：顶层拉 pydantic 会让依赖损坏变成入口自身 `ImportError` 崩溃，直接废掉 doctor 的诊断意义。环境准备脚本见 [fsoft 引擎工具链](fsoft-engine-tooling-probes-and-environment.md) 的 `tools/fsoft-engine/setup-env.sh`。

### `action_generate()`：一次生成 / 增量更新

本函数**不判断**改了什么、该写哪些文章（那是 FSoft 的 diff 与 agentic 循环），只做「准备 config → 跑 adapter → 把异常翻成契约终态」。

#### config 组装

| 字段 | 来源与默认值 | 说明 |
| --- | --- | --- |
| `update` | `is_update` | `action="update"` 为 `True` |
| `max_tokens` / `max_token_per_module` / `max_token_per_leaf_module` | `32768` / `36369` / `16000` | 写入预算 |
| `max_depth` | `2` | 模块树深度 |
| `request_limit` | `payload.requestLimit`，缺省 `300`，硬顶 `1000` | 单模块写作的 LLM 请求上限。上游默认 100，但 `doc_guard.run_until_doc_written` 的提醒各吃一份预算，大模块会撞上限被翻成 `article-missing`；非正值忽略 |
| `agent_retries` | `3` | agent 重试 |
| `use_gitignore` / `prompt_caching` | `True` / `True` | 上游行为开关 |
| `agent_instructions.exclude_patterns` | `source_exclude_patterns(repo_path)` | 排除 wiki 产物 `.codewiki/`、`CodeWiki.md`、vendor 与孤立 gitlink（被 tracked 但 checkout 不出来的嵌套仓库）——不入排除会让源码零改动轮也报 incremental、每轮白跑一次 routing 调用与纯记账提交 |
| `agent_instructions.language` | `payload.language` | 显式下发文章书写语言（默认中文），空值不写入保持上游默认；上游从 `agent_instructions.language` 读并归一 |
| `update_options` | `payload.updateOptions` | 仅在非空 dict 时透传（`rung` 等）；缺省保持 FSoft 自身默认 |
| `commit_id` | `payload.commitId`，缺省 `_git_commit(repo_path)`（HEAD） | 写进 `metadata.json` 的 `generation_info.commit_id`，即下一轮增量看到的 `old_commit`；组件级增量（rung 3）比较依赖图，这里只负责记账 |

`config["agent_instructions"]` 必须在读取 `language` 之后组装（否则 `UnboundLocalError`）。

#### adapter 安装顺序与执行

```python
install_channel_breaker(payload["emptyStreakLimit"])   # 必须在建 adapter 之前
install_module_budget_retry()
if is_update:
    install_incremental_adapters(resume=True, repo_path=str(repo_path))
adapter = CLIDocumentationGenerator(
    repo_path=..., output_dir=docs_dir, config=config, verbose=False,
    generate_html=False, commit_id=commit_id,
    techdocs_dir=...,
)
bridge_progress(adapter, request_id, on_stage=..., docs_dir=docs_dir)
job = adapter.generate()
```

- `install_channel_breaker` 用下标 `payload["emptyStreakLimit"]`：桥与引擎阈值必须同源同值，缺失就是协议对不上，当场 `KeyError` 比悄悄用另一个值诚实；且必须在 `PydanticAIBackend.__init__` 调用 `create_fallback_models` 之前打补丁。
- 增量轮固定 `resume=True` 以复用跨任务断点，但全新一轮不读取旧断点；`install_module_budget_retry()` 对撞 `request_limit` 的模块做 2 倍 / 4 倍预算扩容重试（见 [增量检查点与受管状态](engine-python-analysis-runtime-incremental-checkpoint.md)）。
- graph 段重计算修复已落进 vendor 源码（`vendor/fsoft-codewiki` 的 `FORK.md`），运行期补丁层已退役，避免两层缓存叠加。
- `techdocsDir`（仓库外）由 Node 侧读成写集项再落进 `.codewiki/_techdocs/`，不让上游直接往仓库里写盘，以维持写集封闭与 partial/failed 回滚。
- `bridge_progress` 的 `on_stage` 回调记录 `reached["stage"]`，使终态 `stage` 是最后一个**真实到达**的阶段，而非写死常量。

### 进度桥接：`bridge_progress()`、细节探针与心跳

FSoft 在 `CLIDocumentationGenerator.__init__` 里直接 `ProgressTracker(total_stages=5)`，没有注入点。因此 `bridge_progress` 采用**旁路替换** `tracker.start_stage` / `update_stage` / `complete_stage` 三个方法（先调 `orig_*` 再 `emit`），不改引擎行为、不易随上游漂移。

```mermaid
flowchart TD
  S["start_stage(stage, description)"] --> S1["orig_start；is_incremental 则 mode.incremental=True<br/>stage=3 时复位 incremental 与 leaf_active"]
  S1 --> E["emit(..., force=True)<br/>written_now 强制重算指纹"]
  U["update_stage(progress, message)"] --> U1["orig_update；emit(..., 走 2s 节流)"]
  C["complete_stage(message)"] --> C1["orig_complete；emit(progress=1.0, force=True)<br/>超时判 partial 的关键帧"]
  E --> P["frame_percent + written_now + detail_suffix<br/>→ emit_progress → 真 stdout"]
  U1 --> P
  C1 --> P
  H["心跳线程 codewiki-heartbeat<br/>每 _HEARTBEAT_SEC=10s"] --> H1{"state.on 且 tracker.current_stage > 0?"}
  H1 -->|"是"| H2["written_now(True) + emit(force=True)<br/>不推进 percent，只重发当前阶段与真实篇数"]
  H1 -->|"否"| H
  H2 --> H
  G["generate_with_heartbeat() 包装 adapter.generate"] --> T["attach_detail_tap()"]
  T --> H
  G --> V["orig_generate()"]
  V --> F["finally: state.on=False<br/>release_detail_tap(tap)"]
```

#### 进度事实来源：`_doc_fingerprints()` 与 `written_now()`

- `writtenCount` 上报的是**本轮真实改动篇数**（进场指纹表 `baseline` vs 当前指纹表差集，含新增、改写、删除三类），而非 docs 目录绝对篇数或单纯净差：增量进场时 docsDir 已由 Node 侧 `hydrateDocsDir` 灌入上一轮文章，绝对篇数会把零产出轮报成几十篇；只看净差又会把「原地重写 20 篇」记成零进展。
- 指纹为 `{相对路径: (size, mtime_ns)}`，递归 `rglob("*.md")`，跳过点开头目录与 `temp/`；不读文件内容、只需一次目录遍历。
- **节流**：`_WRITTEN_RECOUNT_SEC = 2.0`；阶段切换与阶段完成走 `force=True` 必算（超时判 partial 的关键帧），普通 `update_stage` 按间隔复用缓存，避免数百篇文章的递归遍历啃掉 45 分钟的编译预算。
- `expected_total()` 以 `max(baseline 中的 .md 数, _module_tree_pages())` 与当前 `written` 取大；全量首轮 docs 目录为空时用 `module_tree.json` 节点数 + 1（仓库总览）兜底分母，避免第一篇落盘就把百分比推满。

#### `frame_percent()`：百分比计算

| 场景 | 算法 | 原因 |
| --- | --- | --- |
| 增量轮或 FSoft 阶段 3 | `_DETAIL.leaf_active` 时用 `articles_percent(leaf_done, leaf_total)`，否则 `articles_percent(written, expected_total)` | 这两段 `stage_progress` 恒为 0（`update_stage` 全被 `if self.verbose:` 门控）；增量并行按批合并时页面要等整批叶子跑完才 copy 回 docsDir，因此优先用真实叶子合并进度 |
| FSoft 阶段 1 且非完成帧 | `percent_of(1, parsed / parsed_total)` | `stage_progress` 恒为 0，真实进度只能从逐文件日志计数；完成帧（`stage_progress >= 1.0`）不走此处，因为日志每十分之一文件才打一条，最后常停在 0.9，拿它算会让百分比倒退 |
| 其余阶段 | `percent_of(stage, stage_progress)` | 与 FSoft `get_overall_progress` 同构，夹紧到 `[0, 100]` |

`stage_map.py` 的映射细节见 [源码分析面与阶段映射](engine-python-analysis-runtime-surface-and-stage-map.md)。

#### 细节探针：`_DetailHandler` / `attach_detail_tap()` / `detail_suffix()`

FSoft 以 `verbose=False` 运行会把 `codewiki.src.be` logger 压到 `WARNING`，逐模块日志被吞，阶段 3 只知道「已写 N 篇」、不知道「正在写哪一篇」。探针刻意保持旁路，不改 vendor 源码：

- `attach_detail_tap()` 把 logger level 降到 `INFO` 挂一个只读 `_DetailHandler`，同时把已有 handler（FSoft 自己的 `StreamHandler(sys.stderr)`）提到 `WARNING`，避免 INFO 灌进 stderr 造成 `client.js` 的 stderr tail 噪音暴涨；返回还原句柄供 `release_detail_tap()` 在 `finally` 中恢复，不给后续请求留降级 logger。
- `_DETAIL_PATTERNS` 只匹配 ASCII 部分（cp936 控制台下非 ASCII 正则文本可能触发 `UnicodeEncodeError`），覆盖：增量叶子 `DSH leaf progress` / `DSH leaf finished` / `Updating leaf`、阶段 1 `Parsing N source files` 与 `[done/total]`、阶段 3 `Processing leaf/parent module`、`Generating parent documentation for`、`Generating repository overview`、阶段 2 聚类与 super-group 消息。`_DetailHandler.emit()` 中任何异常都被吞掉，观测失败绝不能弄崩编译。
- `detail_suffix()` 按阶段生成措辞：阶段 3「正在写 X」、阶段 2「正在聚类 X」、增量「已完成 d/t 个模块，正在写 X」、阶段 1「已解析 d/t 个源文件」、总览「正在生成仓库总览」、归并「正在做子系统归并」；超过 `_DETAIL_MAX_LEN = 80` 截断。既填进进度帧 `detail` 字段，也由 `with_detail()` 拼进 `message`。

#### 心跳线程

FSoft 阶段 3 的所有 `update_stage` 都在 `if self.verbose:` 里，从 `start_stage(3)` 到 `complete_stage()` 之间**一帧进度都不发**，真机可持续 40 分钟以上，Node 侧 `job.updatedAt` 冻结、面板看起来跟进程挂了完全一样，且调度闸门（`parallelLimit` 默认 1）被占死。

心跳由 `generate_with_heartbeat()` 包在 `adapter.generate` 上（`generate` 是唯一同步入口，保证 `try/finally` 停表、无泄漏；若 adapter 没有 `generate`，只装桥不装心跳，不破坏探针调用方），守护线程 `codewiki-heartbeat` 每 `_HEARTBEAT_SEC = 10.0` 秒重发**当前**阶段与**当前**真实篇数，不推进 percent、不改 FSoft 行为。由此 Node 侧可区分「慢」（心跳在、篇数偶尔涨）与「僵死」（心跳在、篇数长期不涨），且 10s 显著小于 `client.js` 的 `silenceMs`（默认 10 分钟）；Node 侧按「阶段|百分比|篇数」去重（`index.js` 的 `nativeLogSig`），加密心跳不产生日志噪音。

### 终态构造与异常分类

所有出口都必须产出符合 `contract.js::engineResult` 不变量的 `EngineResult`（`done` 不许带 `blockers`，`partial` 必须带 `blockers`，`failed` 必须有 `error`，`updateOutcome` 必须属于登记枚举）。

| 函数 | 产出语义 |
| --- | --- |
| `failure(code, message, stage, request_id, usage)` | `outcome="failed"`、`error={code, message, stage}`、全零计数；`usage` 显式传入保留中途真实花费 |
| `_done_result(...)` | `outcome="done"`；`engine` 含 `_engine_version()`、`_git_commit()`、Python 版本；`artifacts` 含 `docsDir`、`rawTreeDir`（`module_tree.json`）、`updateRecord`、`stateFiles`；`updateOutcome` 单独与 `artifacts` 并列 |
| `_cancelled_result(...)` | `outcome="cancelled"`，`blockers=[{kind: "cancelled", ...}]` |
| `_salvage(...)` | 崩溃/模型失败时若 `_count_docs(docs_dir) > 0` 降 `partial` 交付，否则 `failure`；带 `error`、`blockers`、`failedCount=1`、`usage` 与 `updateOutcome` |

**`_salvage` 的历史动因**：原生全量实测约 174 分钟，失败点常在阶段 3 中途；`native-run.js` 对 `failed` 直接 settle 短路，不做原始树留档、不采集受管状态，下一轮增量因缺持久化状态又退回全量，再跑同样时间、再撞同样的墙。降成 `partial` 交付才可能打破这个循环；但一篇未写时仍是 `failed`，用空产物冒充「部分完成」会让基线与面板失真。

```mermaid
flowchart TD
  A["action_generate"] --> B{"异常类型"}
  B -->|"ChannelBreakerTripped (BaseException)"| C["_salvage(engine-model, kind=model-channel-tripped)<br/>usage=_usage_of_ledger(adapter)<br/>updateOutcome=_update_outcome_of(adapter)"]
  B -->|"SystemExit(0)"| D["正常终态 _done_result<br/>增量无变更是正常终态"]
  B -->|"SystemExit(code!=0)"| E["failure(engine-crashed)"]
  B -->|"IncompleteGenerationError /<br/>IncompleteDocumentationError"| F["partial + article-missing blockers<br/>missing_modules → 计划内文章缺失"]
  B -->|"RuntimeError('Documentation failed for modules: ...')"| G["partial + article-missing blockers<br/>解析失败模块名列表"]
  B -->|"APIError 及其子类 / ConfigurationError"| H["_salvage(engine-model)"]
  B -->|"RepositoryError"| I["failure(engine-missing, stage=graph)"]
  B -->|"KeyboardInterrupt"| J["_cancelled_result"]
  B -->|"其他 Exception"| K["_salvage(engine-crashed)<br/>message + traceback 尾部 1200 字"]
  A -->|"正常返回"| L["_count_docs + validate_generated_docs"]
  L --> M["_failed_calls_of(adapter)<br/>读 _last_update_record.calls 中<br/>error 非空的 leaf_agent / missing_pages"]
  M --> N["blockers = article-missing + article-failed<br/>非空则 outcome=partial, failedCount 累加"]
  L --> O["_done_result<br/>usage=_usage_of(job)<br/>counts=_counts_of(adapter)<br/>updateOutcome=_update_outcome_of(adapter)"]
  N --> O
```

#### 取值辅助函数与事实来源

| 函数 | 事实来源与语义 |
| --- | --- |
| `_usage_of(job)` | `job.statistics.usage_totals` → `inputTokens` / `outputTokens` / `cachedTokens` / `requests`；每条正常出口都要调用，partial 分支曾直接 return 导致「写了上百次请求却显示没花钱」 |
| `_usage_of_ledger(adapter)` | 熔断出口专用：`adapter._usage_ledger.summary()["totals"]`。`BaseException` 不走 `adapter.generate()` 写 `job.statistics` 的分支；账本为 `None`（熔断发生在后端初始化前）时返回全 0，绝不二次抛异常撕掉协议流 |
| `_update_outcome_of(adapter)` | `adapter._last_update_record.outcome`（`incremental` / `no_change` / `full_fallback` / `detector_failure`）。拿不到返回 `None` 而不是编造 `'full'`，供上层区分「引擎没说」与「引擎说回退了」 |
| `_counts_of(adapter)` | `UpdateRecord.verdicts` 中 `verdict == 'no-op'` → `keptCount`；`pages_removed` 去重 → `removedCount`；`repair.orphans` 长度 → `unmappedCount`。全量路径无 record 返回全 0 |
| `_failed_calls_of` / `_failed_blockers` | `record.calls` 中 `kind in ("leaf_agent", "missing_pages")` 且 `error` 非空者，按 `(kind, target)` 去重，翻成 `article-failed` blockers。修补上游把 agent 异常吞成 `verdict="no-op"` 导致「模型连续空产出却报 done、blockers 为空」的盲区 |
| `_state_files(docs_dir)` | 只报磁盘上**真实存在**的跨轮状态文件：顶层 `*.json`、`temp/reference_index.json`、`temp/artifact_index.json`、`temp/dependency_graphs/*`；不列 `*.md`、不按白名单编造，供上层交叉校验受管状态采集（缺失即记 visible missing，避免下一轮拿空图跑成永久 `no_change`） |
| `_count_docs(docs_dir)` / `_doc_fingerprints(docs_dir)` | 递归 `rglob("*.md")` 并排除点开头目录与 `temp/`；必须递归，hierarchical 布局把页写在子目录里，只 glob 根层会漏计整棵子树 |

## 依赖关系

```mermaid
flowchart LR
  subgraph Cur["当前模块：entry.py"]
    EP["_ProtocolOnly / _popen_init_utf8<br/>main / handle_request<br/>action_doctor / action_generate<br/>bridge_progress / 终态构造"]
  end
  subgraph Siblings["同层：engine_python_analysis_runtime"]
    CH["channel_breaker.py<br/>install / ChannelBreakerTripped"]
    CK["fsoft_runtime.py + tree_coverage.py<br/>增量断点 / 文件归属 / 预算重试"]
    SF["source_surface.py + stage_map.py<br/>排除规则 / 阶段映射"]
  end
  subgraph JS["JavaScript 编排层"]
    CL["client.js<br/>createProtocolReader / runEngine"]
    NR["native-run.js<br/>runNativeJob / settle"]
    BR["llm-bridge.js<br/>loopback / 占位 key / 熔断"]
    CT["contract.js<br/>engineResult / validateEngineResult"]
    PT["process-tree.js<br/>terminateProcessTree"]
  end
  subgraph Tool["构建与部署"]
    PK["package.json / cordis.patch.yml<br/>nativeEngine* 配置"]
    SE["tools/fsoft-engine/setup-env.sh<br/>闭合依赖 venv"]
  end

  EP -->|"顶层导入异常类型<br/>建 adapter 前 install"| CH
  CH -->|"BaseException 穿透<br/>_salvage 收口"| EP
  EP -->|"re-export 排除规则"| SF
  EP -->|"增量轮安装适配"| CK
  CL -->|"stdin 一行 JSON"| EP
  EP -->|"hello / progress / result"| CL
  CL -->|"EngineResult"| NR
  NR -->|"平铺 payload + 环境变量"| CL
  NR -->|"启动桥 / 下发 emptyStreakLimit"| BR
  EP -->|"/v1/chat/completions"| BR
  EP -->|"契约版本与字段"| CT
  NR -->|"取消时杀进程树"| PT
  PK -.->|"nativeEnginePython / nativeEngineEntry"| NR
  SE -.->|"提供 codewiki + 闭合依赖"| EP
```

## 配置与运行契约

| 项 | 来源 | 说明 |
| --- | --- | --- |
| `nativeEngine` / `nativeEnginePython` / `nativeEngineEntry` / `nativeEngineTimeoutMs` | `cordis.patch.yml` 的 `codewiki` 配置命名空间（默认入口 `lib/engine/python/entry.py`） | 原生引擎开关、venv 解释器、入口脚本与单次调用超时；见 [构建与部署配置](build-deployment-configuration.md) |
| `requestId` / `action` / 平铺 payload | `client.js::runEngine` 的 `JSON.stringify({requestId, action, ...(options.payload ?? {})}) + '\n'` | `action` 必须属于 `ACTIONS`；`repoPath`、`docsDir`、`language`、`requestLimit`、`emptyStreakLimit`、`commitId`、`updateOptions`、`techdocsDir` 平铺下发 |
| `CODEWIKI_*` 环境变量 | `native-run.js` 的 `engineFor` 由桥地址与随机占位 key 派生 | 模型通道唯一来源，密钥不落盘 |
| `emptyStreakLimit` | `native-run.js` 默认 `3`，同时下发桥与本入口 | 桥与引擎阈值同源同值，入口用下标取值拒绝协议不一致 |
| `articleLanguage` / `requestLimit` | `cordis.patch.yml` 与插件配置 | 经 `native-run.js` 下发给 `payload.language` / `payload.requestLimit` |
| Python 环境 | `tools/fsoft-engine/setup-env.sh` | `--no-deps` 复制 `locked-requirements.txt` 快照 → editable 安装 FSoft → `pip check` → grammar 预下载 → import 冒烟；见 [fsoft 引擎工具链](fsoft-engine-tooling-probes-and-environment.md) |

`package.json` 声明默认通道驱动上游 FSoft Python 引擎，需本机 Python 3.10+ 的闭合依赖 venv；环境不闭合时由本入口 `doctor` 动作以 `engine-deps` 明确失败。

### 错误码一览

| `error.code` / 场景 | 触发条件 | 终态 |
| --- | --- | --- |
| `engine-protocol` | 无请求行、非法 JSON、缺 `requestId`、未登记 action、排他锁获取超时（`engine-timeout`） | `failed` |
| `engine-missing` | 仓库路径不存在、`codewiki` 无法导入、`RepositoryError` | `failed` |
| `engine-deps` | `pip check` 未通过 | `failed` |
| `engine-model` | 缺模型环境变量、`APIError`/`ConfigurationError`、`ChannelBreakerTripped` | `failed` 或 `_salvage` 的 `partial` |
| `engine-crashed` | `SystemExit(code != 0)` 与其他未分类异常 | `failed` 或 `_salvage` 的 `partial` |
| `article-missing` / `article-failed` | 缺页异常、失败模块列表、引擎账本失败调用 | `partial` + `blockers` |
| `cancelled` | `KeyboardInterrupt` / `__main__` 捕获 | `cancelled` |

## 与其他文档的链接

- [Python 引擎分析运行时](engine-python-analysis-runtime.md)：所属运行时总览
- [模型通道空产出熔断器](engine-python-analysis-runtime-channel-breaker.md)：顶层导入 `ChannelBreakerTripped`、`install()` 时机、桥侧 400 熔断与 `_usage_of_ledger`
- [增量检查点与受管状态](engine-python-analysis-runtime-incremental-checkpoint.md)：`install_incremental_adapters`、`install_module_budget_retry`、跨轮受管状态采集
- [源码分析面与阶段映射](engine-python-analysis-runtime-surface-and-stage-map.md)：`stage_map.py` 的 `map_stage` / `percent_of` / `articles_percent` 与 `source_surface.py` 的排除规则
- [Node/Python 协议客户端](engine-invocation-and-native-runner-node-python-client.md)：`runEngine`、`createProtocolReader`、静默检测与进程树管理
- [原生编译编排与裁决链](engine-invocation-and-native-runner-native-orchestration.md)：`doctor` 门禁、平铺 payload 下发、引擎终态与质量门/落地器的最弱裁决
- [契约校验、质量门与校对](contract-validation-quality-gate-and-proofreading.md)：`engineResult` / `validateEngineResult` 的终态不变量
- [LLM 与 OpenAI 桥](llm-and-openai-bridges.md)：模型通道注入、空产出衰减计数与 400 / 429 语义
- [构建与部署配置](build-deployment-configuration.md) 与 [fsoft 引擎工具链](fsoft-engine-tooling-probes-and-environment.md)：`cordis.patch.yml`、`package.json` 与 `setup-env.sh`
