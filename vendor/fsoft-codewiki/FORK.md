# fsoft-codewiki（仓库内 vendored FSoft Python 引擎）

本目录是 [FSoft-AI4Code/CodeWiki](https://github.com/FSoft-AI4Code/CodeWiki) 的**本地 fork**，
为 dsh-codewiki 插件提供原生文档引擎的**可维护真源码**。

- **基线**：上游 `7fcf9354f70a5468bc739d849055f8cbab9d46aa`（与 `lib/engine/manifest.js` 的
  `UPSTREAM_COMMIT` 一致；同 commit 的完整快照仍留在 gitignore 的 `.probe-fsoft/src`，
  只用于「修复前」对照测量）。
- **许可证**：MIT（见本目录 LICENSE，版权归 FSoft-AI4Code）。
- **为什么进来**：此前引擎以 editable 方式装在 gitignore 的 `.probe-fsoft/src`，性能修复只能
  写成运行期补丁层（`lib/engine/python/graph_runtime.py`）。补丁层有两个固有代价：一是
  「装不上」与「已修好」两种状态会在运行期混在一起，二是修完源码后补丁还会再包一层缓存。
  源码进仓库后，修复是本目录里的普通代码，可 review、可 diff、可随插件一起发布。

## 魔改点（相对上游的全部差异）

### 1. graph 段去掉三处按调用点重复的计算

这三处是 dsh-codewiki 在真实仓库上量出来的热点（本仓 78 s → 1.3 s，60×；
`Wxxy-CampusLogin` 22.4 s → 5.1 s，4.4×）。共同形状：在只读语法树上，**每次都从根重做**
同一个与调用点无关的查询。

| 文件 | 改动 | 为什么 |
| --- | --- | --- |
| `analyzers/javascript.py`、`analyzers/typescript.py` | `__init__` 里预编码 `self._content_bytes`，`_get_node_text` 改用它 | 原实现每次取节点文本都 `self.content.encode("utf8")[start:end]` **重编整个文件**；本仓一次构建被调用 578,809 次，`str.encode` 独占 53.4 s |
| `analyzers/javascript.py`(`_find_new_initializer`)、`analyzers/typescript.py`(`_find_declared_type`) | 按 scope 建表（`_new_initializers` / `_declared_types`），新增 `_collect_*` 做一次全子树遍历 | 每个调用点、沿每个祖先 scope 各做一次全子树 DFS：2122 个调用点触发 5298 次 DFS |
| `analyzers/rust.py` | `_struct_field_type` 按 `(owner, field)` 记忆化，遍历抽成 `_scan_struct_field_type` | 每个 `self.field.method()` 都从文件根整树 DFS 找 struct；合成用例 1600 次调用实测 13–14 s |
| `ast_parser.py` | `_build_components_from_analysis` 预建 `first_component_by_name` 索引 | 每个未解析 callee 都遍历全部组件（O(未解析 × 组件)） |

### 2. 六种语言的类型推断按 scope 记忆化

新增 `analyzers/scope_cache.py`（`scope_key` / `nearest_node` / `memoize`），六个分析器改用它。
**缓存键不是统一的**——每处的答案由不同输入决定，照抄别处会算错：

| 语言 | 缓存键 | 源码依据 |
| --- | --- | --- |
| Java / Kotlin / C# | `(最近方法节点, 最近类节点, 变量名)` | 方法层查完会继续查类成员；类节点在**调用点不在任何方法内**时（字段初始化表达式）是唯一区分项 |
| C++ | `(最内层 block, 变量名)` | `cpp.py` 沿整条祖先链逐层搜、首个命中即返回，所以整条链由最内层 block 决定 |
| Scala | `(方法, 类, 变量名, 同名声明位置桶)` | 只搜调用点**之前**的 `val`/`var`，同名声明前后会解析出不同类型 |
| Ruby | `(最近 method 节点, 变量名)` | `_find_new_assignment` 总是从方法根正序 DFS，调用点位置不参与 |

六处改后增长指数 k 从 1.47–1.85 降到 0.86–1.12（线性）。

## 升级上游

1. 拉取新 commit 到临时目录，**逐字节比对**当前本目录与旧 commit，确认本地差异只有上面的魔改点。
2. 用新 commit 的版本覆盖本目录，再重新施加魔改（`git diff` 会显示需要重放什么）。
3. 更新 `lib/engine/manifest.js` 的 `UPSTREAM_COMMIT` 常量为新 commit。
4. 重建 venv：`bash tools/fsoft-engine/setup-env.sh ../.probe-fsoft/venv vendor/fsoft-codewiki`。
5. 跑验收（不花模型费）：

   ```bash
   # 产物一致性 + 修复收益（上游快照 vs 本目录）
   PYTHONIOENCODING=utf-8 .probe-fsoft/venv/Scripts/python.exe \
     tools/fsoft-engine/probe-graph-patch.py --repo . --out /tmp/graph-patch
   # 调用点级比对（组件级比对抓不到 callee 被换掉）
   PYTHONIOENCODING=utf-8 .probe-fsoft/venv/Scripts/python.exe \
     tools/fsoft-engine/probe-graph-callsites.py . vendor/fsoft-codewiki
   ```

   两条都必须退出码 0。
6. 跑真实编译（全量 / committed stale / 无变化轮），并更新 `CHANGELOG.md`。

## ⚠️ 警告

- **不要用上游原版整目录覆盖**——会静默回退上面的性能修复，编译时间从秒级回到分钟级。
- **本目录必须在 `.codewiki` 的源码分析面之外**。它在仓库里且是 tracked（不是 gitlink），
  所以 `use_gitignore` 与 `dangling_gitlink_patterns` 都挡不住；排除由
  `lib/engine/python/source_surface.py` 的 `VENDOR_PATTERNS` 负责。若把它从排除清单里去掉，
  本仓的依赖图会从 556 个组件膨胀到 2188 个（146 个上游文件被当成项目源码），
  正是 0.16.3 那次 45 分钟零产出事故的形态。
- `__pycache__` / `*.egg-info` 不入库；editable 安装会生成它们，提交前清一下。
