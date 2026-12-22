# 本地索引检索：设计与验证

## 边界

本地检索是独立运行能力，不是 Wiki 编译的前置或后续步骤。代码与已有 Wiki 都可以直接搜索；缓存位于系统临时目录，仓库内不新增索引文件。生成入口、`vendor/fsoft-codewiki` 和编译状态均不被搜索调用修改。

实现参考了 [FSoft CodeWiki](https://github.com/FSoft-AI4Code/CodeWiki) 的组件/调用关系、Aider 的仓库图个性化和 QMD 的 RRF 融合思路；实际适配层只调用本仓库固定 vendor 版本的 FSoft 分析器，不运行上游最新版生成器。

## 工具

- `codewiki_search`：`auto`（默认）、`exact`、`regex`、`symbol`、`references`；`semantic` 保留但固定报告 `SEMANTIC_DISABLED`。
- `codewiki_read`：读取搜索返回的 opaque `ref`，或原样委托 `file_path` / 1-based `offset` / `limit` 给 DSH read。
- 默认 20 条，最大 100 条。`path` 限制在工作区内，`include` 是 ripgrep 风格的单个正向 glob。
- `corpus=code|wiki|both`：`wiki` 搜索已有 `.codewiki/` 与根 `CodeWiki.md`；`both` 融合两路结果。不传 `corpus` 时，仓库存在已编译 CodeWiki（`.codewiki/` 下有可见文章）默认 `both`，否则默认 `code`；显式 `corpus=code` 始终只搜源码。本地 exact/regex/auto 与 symbol/references 均支持语料组合；远程仅委托原生 code 语料，远程 wiki/both 明确报未启用。
- **Wiki 优先**：`both` 融合的 auto（标识符 / 自然语言）、exact、symbol / references 路径把 Wiki 命中的权重设为 5；Wiki 首位命中（5/61）高于代码最高可能得分（symbol+exact 双路 3，叠 recent/graph 最大 ×1.35 = 4.05），因此有 Wiki 命中时首位是 Wiki。名次靠后的 Wiki 命中受 RRF 分母（60+rank+1）影响可能被代码双路命中超过，不承诺所有 Wiki 命中都排在代码前。`regex` 与原生回退保留原生匹配顺序。仓库存在已编译 Wiki 时，`updateReminder` 开启且 `searchEnabled` 未关闭会在系统提示的 `codewiki:compiled-wiki-first`（order 高于所有其它指导、紧跟 deployment persona）注入【CodeWiki 优先】指引，明确先 `codewiki_search` / `codewiki_read`、仅精确原码时回退原生工具。

## 正确性与生命周期

- 代码语料由随包 `@vscode/ripgrep` 的 `rg --files --no-config --null` 枚举，与 DSH 原生 grep 遵守同一套 `.gitignore` / `.ignore` / `.rgignore` 与隐藏文件规则；不自行排除 vendor、CodeWiki.md 或大文本。显式指向隐藏路径、被忽略目录或单个文件的 code 查询直接委托原生 grep。NUL 二进制不进入全文索引。
- 单文件超过 16MiB 时保留前 16MiB 并标记截断；存在截断文件时精确/自动查询回退原生 grep，避免返回不完整集合。
- 活跃 recursive watcher 标脏并触发增量对账；watcher 不可用时每次查询执行元数据对账。活跃 watcher 的快速路径最多 30 秒做一次全量对账，返回前逐命中复核当前内容 hash。引用携带并校验整个文件的流式 SHA-256（即使文件超过 16MiB，尾部修改也会触发 `STALE_SEARCH_RESULT`）。
- 冷索引有等待预算，exact / auto 超时回退原生 grep；auto 的结构分析失败时保留 exact 并标 `degraded`，显式结构查询报告未就绪。SQLite 损坏文件先隔离再重建，其它 I/O 错误直接暴露。
- 游标绑定规范化查询、模式、语料、范围、页大小与索引 revision；修改、重命名、删除或过期引用均返回可识别的 stale 错误。
- 最近读取与调用图仅重排已经获得的候选，不扩大 exact 的命中资格，也不跨 agent 共享。

## 实测

测试日期：2026-12-20。运行环境：Windows，DSH Node v24.22.3，真实 DSH grep/read 定义与随包 ripgrep。性能样本为 30 次交错原生/索引调用，结果不是静态估算。

| 工作区 | 原生 p50 / p95 | 索引 p50 / p95 | p50 加速 |
| --- | ---: | ---: | ---: |
| dsh-codewiki | 30.68 / 37.82ms | 15.64 / 20.56ms | 1.96× |
| FSoft `codewiki/src` | 27.83 / 33.25ms | 15.85 / 24.34ms | 1.76× |
| ripgrep `crates/searcher` | 24.92 / 30.99ms | 15.13 / 19.45ms | 1.65× |
| 20,000 文件合成树 | 523.35 / 550.28ms | 15.59 / 23.10ms | 33.57× |

ripgrep 真实仓使用 commit 3e85c6c1，exact 3 条集合一致。三个真实仓的冷启动精确索引分别为 568.01ms、680.49ms、446.70ms，结构分析分别为 1948.23ms、1597.44ms、2585.01ms；20k 合成树冷启动为 3185.52ms。24 个真实声明定位任务重复 3 轮，Recall@10 = 100%，工具调用中位数由 3 降为 2（33.3%）。

生成零影响核对：依赖图 `5e6db2a8…c0af`、模块树 `1370455b…49e3`、状态 `2fc22e57…dd51` 均与实现前 SHA-256 完全一致。

## 复现

1. 准备 `.probe-fsoft/venv` 与 FSoft 固定版本测试仓，并设置 `DSH_CHECKOUT` 到 DSH 的 `dsh/` 包目录。
2. 在 Git Bash 中设置 `ELECTRON_RUN_AS_NODE=1`，用 `"$DSH_NODE_EXECUTABLE" tools/search/run-tests.mjs` 执行完整测试。
   其中 `test-ptc-registration.mjs` 用运行版 DSH 的 PTC 根和真实 agent 作用域验证 `codewiki_search` / `codewiki_read` 注册进搜索工具绑定（含 `agent/created` 新建 agent 路径）。
3. `tools/search/benchmark.mjs` 支持 `--repo`、`--path`、`--query`、`--symbolQuery`、`--iterations` 与 `--scale=20000`。
4. `CW_TASK_REPEAT=3 CW_TASK_COMPACT=1` 运行 `tools/search/task-benchmark.mjs`，输出 24 个任务、72 次测量的聚合门槛。
