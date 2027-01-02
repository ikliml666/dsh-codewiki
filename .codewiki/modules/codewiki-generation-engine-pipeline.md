---
title: CodeWiki_Generation_Engine_Pipeline
type: module
source_files:
  - lib/article-contract.js
  - lib/article-repair.js
  - lib/change-set.js
  - lib/compiled-wiki.js
  - lib/engine/apply-plan.js
  - lib/engine/client.js
  - lib/engine/contract.js
  - lib/engine/llm-bridge.js
  - lib/engine/manifest.js
  - lib/engine/mapping.js
  - lib/engine/native-run.js
  - lib/engine/native-state.js
  - lib/engine/openai-bridge.js
  - lib/engine/output.js
  - lib/engine/process-tree.js
  - lib/engine/proofread.js
  - lib/engine/python/channel_breaker.py
  - lib/engine/python/entry.py
tags: []
generated_by: fsoft-native
fsoft_page: CodeWiki_Generation_Engine_Pipeline.md
---
## 用途

`CodeWiki_Generation_Engine_Pipeline` 是 CodeWiki 原生生成引擎的流水线分组，负责把源码变化证据转换为可入库且可追溯的 Wiki 产物。它覆盖四层边界：变更采集与原子落地、跨进程契约与宿主模型桥、单次编译编排与跨轮受管状态、Python 引擎薄入口与运行期补丁。

设计目标是让「一次编译到底成功了没有」「凭证有没有泄露」「环境漂没漂」「产物该落到哪」都有唯一权威答案，并通过显式降级、写集封闭、回滚与终态契约避免脏库与误报 `done`。

## 架构

图 1：整体架构与数据流。

```mermaid
flowchart TB
  subgraph TARGET["CodeWiki_Generation_Engine_Pipeline"]
    subgraph E1["engine"]
      CS["engine_change_tracking<br/>四路源码变更采集与降级信号"]
      PC["engine_protocol_client<br/>JSON-lines 协议客户端"]
      AG["engine_article_governance<br/>文章契约、围栏修复与存量治理"]
      AP["engine_apply_plan<br/>写集封闭、pre-image 回滚与原子落地"]
    end

    subgraph E2["engine_2"]
      CT["contract.js<br/>结果、进度与错误契约"]
      BR["llm-bridge.js<br/>127.0.0.1 loopback 模型桥"]
      MF["manifest.js<br/>环境指纹与 engine-lock.json"]
      MP["mapping.js<br/>FSoft docs 到写集描述"]
    end

    subgraph E3["engine_3"]
      NR["engine_3_native_run<br/>runNativeJob 与终态裁决"]
      NS["engine_3_native_state<br/>跨轮受管状态与增量底座"]
      OB["engine_3_openai_bridge<br/>OpenAI-compatible ↔ DSH LLM 纯转换"]
    end

    subgraph E4["engine_4"]
      EP["engine_4_entry_protocol<br/>entry.py 协议流与请求分派"]
      RP["engine_4_runtime_patches<br/>channel_breaker.install 熔断补丁"]
      OV["engine_4_output_validation<br/>产物校验与进程树终止"]
    end
  end

  GIT["git CLI<br/>committed / staged / unstaged / untracked"]
  HOST["index.js / JobService<br/>调度、进度与配置注入"]
  GATE["质量门裁决<br/>gateNativeOutput"]
  PY["vendored FSoft<br/>CLIDocumentationGenerator"]
  LLM["宿主 llm.stream 与真实凭证"]
  FS["仓库文件系统与 CLI<br/>git / cw / .codewiki/ / CodeWiki.md"]

  GIT -->|"变化证据"| CS
  CS -->|"ChangeSet 与降级信号"| NR
  HOST -->|"注入 llm、config、signal"| NR
  NR -->|"doctor 与 buildLockBody"| MF
  NR -->|"readState / hydrateDocsDir / captureDocsDir"| NS
  NR -->|"startLlmBridge"| BR
  NR -->|"runEngine"| PC
  BR -->|"协议转换"| OB
  OB -->|"GenerateOptions 子集"| LLM
  PC -->|"stdin 一行 JSON 请求"| EP
  EP -->|"install(empty_streak_limit)"| RP
  RP -->|"GuardedModel 与 guarded_call_llm"| PY
  EP -->|"action_generate / action_update"| PY
  PY -->|"POST /v1/chat/completions"| BR
  EP -->|"hello / progress / result"| PC
  PC -->|"engineResult / engineProgress / engineError"| CT
  NR -->|"mapFsoftOutput"| MP
  NR -->|"validateOutput / proofreadPages"| OV
  CT -->|"契约版本与终态不变量"| MP
  AG -->|"inspectArticle / repairFences"| GATE
  MP -->|"映射写集描述"| GATE
  OV -->|"problems 与写集计划"| GATE
  GATE -->|"report"| AP
  NS -->|"extraFiles 与 pruneRoots"| AP
  MF -->|"lock 正文并入写集"| AP
  AP -->|"原子写盘 / cw index / 基线 / 提交"| FS
```

图 2：主执行时序与终态约束。

```mermaid
sequenceDiagram
  participant HOST as "index.js / JobService"
  participant NR as "engine_3_native_run"
  participant MF as "manifest.js"
  participant BR as "llm-bridge.js"
  participant CL as "client.js::runEngine"
  participant EP as "entry.py 与 FSoft 引擎"
  participant OV as "output.js 与 proofread.js"
  participant MAP as "mapping.js"
  participant AG as "engine_article_governance"
  participant AP as "engine_apply_plan"
  participant FS as "仓库文件系统与 CLI"

  HOST->>NR: runNativeJob 注入 llm config signal
  NR->>MF: doctor 校验环境与 engine-lock.json
  alt 锁校验或依赖闭合失败
    NR-->>HOST: settle failed 不跑引擎
  else 环境通过
    NR->>BR: startLlmBridge 启动本机 loopback 桥
    NR->>CL: runEngine 发送单行 JSON 请求
    CL->>EP: stdin 写入请求与 EOF
    EP->>BR: POST /v1/chat/completions
    BR-->>EP: OpenAI 响应或 SSE
    EP-->>CL: stdout JSON-lines hello progress result
    CL-->>NR: 归一化 EngineResult
    NR->>OV: validateOutput 与 proofreadPages
    OV-->>NR: problems 与写集计划
    NR->>MAP: mapFsoftOutput 映射 docs 树
    NR->>AG: inspectArticle 与 repairFences 口径校验
    NR->>AP: applyNativeOutput 提交 report 与 extraFiles
    AP->>FS: capturePre 后原子写盘并裁剪删除
    alt 写集越界或索引基线失败
      AP->>FS: restorePre 回滚并恢复 pre-image
    else 通过写集校验且索引完整
      AP->>FS: cw index 与 cw meta update 后 doCommit
    end
  end
```

关键约束包括：

- `contract.js` 固定 `done`、`partial`、`failed`、`cancelled` 的终态不变量，避免把部分失败洗成 `done`。
- `runNativeJob` 以 `weakest(engine, gate, apply)` 合成终态，`partial` / `failed` / `cancelled` 一律不推进基线。
- `llm-bridge.js` 绑定 `127.0.0.1` 并校验随机占位 key，不读取凭证文件、不转发 `Authorization`、不记录 key。
- `applyNativeOutput` 仅允许写入 `APPLY_WRITE_ROOTS`，索引或基线失败必须 `restorePre`，提交失败不回滚且不宣称 `done`。

## 核心组件文档

表 1：核心组件文档索引。

| 文档 | 核心实现 | 职责 |
| --- | --- | --- |
| [engine：变更采集、协议客户端、文章治理与原子落地](engine.md) | `lib/change-set.js`、`lib/engine/client.js`、`lib/article-contract.js`、`lib/article-repair.js`、`lib/compiled-wiki.js`、`lib/engine/apply-plan.js` | 汇总四路源码变更，适配 Node ↔ Python JSON-lines 协议，执行文章契约与存量治理，并完成写集封闭、回滚与原子落地。 |
| [engine_2：跨进程契约、宿主模型桥、引擎清单与产物映射](engine-2.md) | `lib\engine\contract.js`、`lib\engine\llm-bridge.js`、`lib\engine\manifest.js`、`lib\engine\mapping.js` | 定义跨进程结果、进度与错误契约，提供本机 loopback 模型桥，计算环境指纹与 `engine-lock.json`，并将 FSoft docs 树映射为 `CodeWiki.md` 与 `.codewiki/` 写集。 |
| [engine_3：原生运行编排、受管状态与 OpenAI 协议转换](engine-3.md) | `engine_3_native_run`、`engine_3_native_state`、`engine_3_openai_bridge` | 通过 `runNativeJob` 编排完整编译与终态裁决，维护 `state.json` 与 `docs` 的跨轮受管状态，并提供 OpenAI-compatible ↔ DSH LLM 纯转换。 |
| [engine_4：Python 薄入口、运行期补丁与产物校验](engine-4.md) | `entry.py`、`channel_breaker.py`、`output.js`、`proofread.js`、`process-tree.js` | 将单行 JSON 请求翻译为 FSoft 调用，输出 `hello` / `progress` / `result`，注入空产出熔断与限流判停，并校验产物自洽与终止受管进程树。 |