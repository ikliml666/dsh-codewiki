# 本地索引检索：设计与验证

## 边界

本地检索是独立运行能力，不是 Wiki 编译的前置或后续步骤。代码与已有 Wiki 都可以直接搜索；缓存位于系统临时目录，仓库内不新增索引文件。生成入口、`vendor/fsoft-codewiki` 和编译状态均不被搜索调用修改。

实现参考了 [FSoft CodeWiki](https://github.com/FSoft-AI4Code/CodeWiki) 的组件/调用关系、Aider 的仓库图个性化和 QMD 的 RRF 融合思路；实际适配层只调用本仓库固定 vendor 版本的 FSoft 分析器，不运行上游最新版生成器。

## 工具

- `codewiki_search`：`auto`（默认）、`exact`、`regex`、`symbol`、`references`；`semantic` 保留但固定报告 `SEMANTIC_DISABLED`。
- `codewiki_read`：读取搜索返回的 opaque `ref`，或原样委托 `file_path` / 1-based `offset` / `limit` 给 DSH read。
- 默认 20 条，最大 100 条。`path` 限制在工作区内，`include` 是 ripgrep 风格的单个正向 glob。
- `corpus=code` 默认搜索源码；`wiki` 搜索已有 `.codewiki/` 与根 `CodeWiki.md`；`both` 显式融合两路结果。

## 正确性与生命周期

- Git 工作区使用 `git ls-files --cached --others --exclude-standard`，非 Git 工作区递归扫描；索引遵守 ignore，并排除第三方 vendor 与 Wiki 产物。
- 活跃 recursive watcher 标脏并触发增量对账；watcher 不可用时每次查询执行元数据对账。活跃 watcher 的快速路径最多 30 秒做一次全量对账，返回前逐命中复核当前内容 hash。
- 冷索引有等待预算，exact / auto 超时回退原生 grep；auto 的结构分析失败时保留 exact 并标 `degraded`，显式结构查询报告未就绪。SQLite 损坏文件先隔离再重建，其它 I/O 错误直接暴露。
- 游标绑定规范化查询、模式、语料、范围、页大小与索引 revision；修改、重命名、删除或过期引用均返回可识别的 stale 错误。
- 最近读取与调用图仅重排已经获得的候选，不扩大 exact 的命中资格，也不跨 agent 共享。

## 实测

测试日期：2026-12-20。运行环境：Windows，DSH Node v24.22.3，真实 DSH grep/read 定义与随包 ripgrep。性能样本为 30 次交错原生/索引调用，结果不是静态估算。

| 工作区 | 原生 p50 / p95 | 索引 p50 / p95 | p50 加速 |
| --- | ---: | ---: | ---: |
| dsh-codewiki | 34.19 / 39.86ms | 15.81 / 24.44ms | 2.16× |
| FSoft `codewiki/src` | 31.69 / 37.62ms | 15.43 / 21.14ms | 2.05× |
| 20,000 文件合成树 | 599.84 / 715.80ms | 15.23 / 20.01ms | 39.38× |

冷启动精确索引分别为 106.18ms、92.95ms、2939.73ms；两个真实仓结构分析分别为 2365.09ms、1958.70ms。24 个真实声明定位任务重复 3 轮，Recall@10 = 100%，工具调用中位数由 3 降为 2（33.3%）。

生成零影响核对：依赖图 `5e6db2a8…c0af`、模块树 `1370455b…49e3`、状态 `2fc22e57…dd51` 均与实现前 SHA-256 完全一致。

## 复现

1. 准备 `.probe-fsoft/venv` 与 FSoft 固定版本测试仓，并设置 `DSH_CHECKOUT` 到 DSH 的 `dsh/` 包目录。
2. 在 Git Bash 中设置 `ELECTRON_RUN_AS_NODE=1`，用 `"$DSH_NODE_EXECUTABLE" tools/search/run-tests.mjs` 执行完整测试。
3. `tools/search/benchmark.mjs` 支持 `--repo`、`--path`、`--query`、`--symbolQuery`、`--iterations` 与 `--scale=20000`。
4. `CW_TASK_REPEAT=3 CW_TASK_COMPACT=1` 运行 `tools/search/task-benchmark.mjs`，输出 24 个任务、72 次测量的聚合门槛。