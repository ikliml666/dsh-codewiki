---
title: 文章与 Wiki 文档流水线
type: module
source_files:
  - lib/article-contract.js
  - lib/article-repair.js
  - lib/change-set.js
  - lib/compiled-wiki.js
tags: []
generated_by: fsoft-native
fsoft_page: Documentation_Production_and_FSoft_Engine_Runtime/Article_and_Wiki_Document_Pipeline.md
---
# 文章与 Wiki 文档流水线

本模块是 `@ikliml666/dsh-codewiki` 的**文档契约与变更感知底座**，夹在「源码变更采集」与「Wiki 产物落盘/被索引」之间。它提供四个纯函数式、可离线单测的支柱能力：

1. **文章契约闸门**（`lib/article-contract.js`）：判定一篇 Wiki 文章是否满足最低结构要求，输出分级 `issues[]`；
2. **存量文章修复**（`lib/article-repair.js`）：对磁盘上「格式坏了但内容还在」的存量页做保内容修复，仅在正文混杂模型思考/提示原文时判删；
3. **四路变更采集**（`lib/change-set.js`）：把 committed / staged / unstaged / untracked 四路 Git 改动收成规范化 `ChangeSet`，采不全时显式降级 `fallback='full'`；
4. **已编译 Wiki 判定**（`lib/compiled-wiki.js`）：判断仓库是否已经存在可见的编译 Wiki 文章，供首次编译确认与搜索语料判据复用。

本模块自身不写盘、不执行 Git 写操作、不启动引擎；它是上级 [Documentation_Production_and_FSoft_Engine_Runtime](documentation-production-and-fsoft-engine-runtime.md) 中「质量门 → 落地器 → 基线」链路的共享判据层。引擎侧运行细节见 [FSoft_Engine_JS_Runtime](fsoft-engine-js-runtime.md) 与 [FSoft_Engine_Python_Runtime](fsoft-engine-python-runtime.md)。

## 模块定位与架构

```mermaid
flowchart LR
  subgraph SRC["输入源"]
    GIT["Git 仓库<br/>HEAD / 基线 / 暂存区 / 工作区"]
    MODEL["引擎渲染产物<br/>quality-gate.renderArticle"]
    DISK["磁盘存量页<br/>.codewiki/**/*.md"]
  end

  subgraph PIPE["Article_and_Wiki_Document_Pipeline"]
    CS["lib/change-set.js<br/>collectChangeSet"]
    AC["lib/article-contract.js<br/>inspectArticle"]
    AR["lib/article-repair.js<br/>repairArticle / repairFences"]
    CW["lib/compiled-wiki.js<br/>hasCompiledWiki"]
  end

  subgraph DOWN["下游消费者"]
    QG["quality-gate.js<br/>gateNativeOutput / checkRendered"]
    AP["apply-plan.js<br/>applyNativeOutput / healExistingArticles"]
    IDX["index.js<br/>autoScan / submit 闸门"]
    SRCH["WorkspaceIndex<br/>wiki 语料"]
  end

  GIT --> CS
  CS --> AP
  CS --> IDX
  MODEL --> AC
  DISK --> AC
  DISK --> AR
  AC --> QG
  AC --> AP
  AR --> AP
  AR --> QG
  CW --> IDX
  CW --> SRCH
  AC -.->|"scanPageLinks"| WL["lib/engine/wiki-links.js"]
  CS -.->|"decodeGitPath"| GP["lib/git-paths.js"]
```

四个文件的职责边界非常清晰：

| 文件 | 核心导出 | 是否纯函数 | 边界 |
| --- | --- | --- | --- |
| `lib/article-contract.js` | `inspectArticle`、`parseFrontmatter`、`parseYamlLite`、`extractSections`、`fencesBalanced`、`collectWikiLinks`、`stripCode`、`hasDuplicateFrontmatter`、`TYPE_BY_DIR`、`ROOT_TYPES`、`REQUIRED_SECTIONS`、`REQUIRED_FIELDS`、`SEVERITY`、`NATIVE_ARTICLE_OPTS` | 是（不碰文件系统，仅 `fsImpl` 注入） | 只做「判」，不修、不写 |
| `lib/article-repair.js` | `repairArticle`、`repairFences`、`assemble` | 是 | 只算修复结果，写回由调用方决定 |
| `lib/change-set.js` | `collectChangeSet`、`parseNameStatus`、`normChangePath`、`isWikiProduct`、`CHANGE_SET_VERSION` | 采集需执行 Git（`execFile` 可注入） | 只读 Git，不写状态、不推进基线 |
| `lib/compiled-wiki.js` | `hasCompiledWiki`、`isVisibleWikiPath` | 是（只读目录） | 只判「有没有可见文章」 |

## 文章契约闸门（`lib/article-contract.js`）

### 设计背景与问题域

旧闸门 `validateArticleEnvelope` 只检查 frontmatter 是否有开头与闭合，导致多类坏文章入库：正文中间再贴一份 frontmatter 与整段正文、必需章节只有标题没有内容、`source_files` 指向不存在的文件或目录、`[[链接]]` 指向已删除文章、代码围栏未闭合导致后续整篇被当作代码块。本模块把判据集中到一处，让「刚渲染出来的页」（`quality-gate.js`）与「库里躺着的存量页」（`apply-plan.js`）共用同一套口径，避免「门说 `defects=0`、存量体检说这篇坏了」的自相矛盾。

### 类型与章节配置

- `TYPE_BY_DIR`：目录 → 允许 type（`modules→module`、`concepts→concept`、`learnings→learning`、`decisions→decision`、`patterns→pattern`、`queries→query`）。`learnings/` 与 `decisions/` 自 0.17.49 起不再产出，但 `cw init` 仍建目录、历史仓库仍有残留页，读取侧必须继续认。
- `ROOT_TYPES`：根目录特殊文章 `_architecture.md→architecture`、`_index.md→index`、`_patterns.md→pattern`。
- `REQUIRED_SECTIONS`：按类型列必需章节（必须存在且非空）。`module`/`architecture` 要 `Overview` + `Key Components`；`concept`/`learning`/`decision`/`pattern`/`query` 只要 `Overview`；`index` 无要求。
- `REQUIRED_FIELDS`：`title`、`type`、`source_files`；此外 `tags` 是必填字段但允许为空列表 `tags: []`。
- `NATIVE_ARTICLE_OPTS`：原生 FSoft 通道的固定检查口径：`requiredSections: []`（上游 prompt 决定章节名如 `## 1. Purpose`）、`allowEmptySourceFiles: true`（whole-repository 模式下 `module_tree.json` 为 `{}`，空 `source_files` 是诚实记录）、`fsImpl: null`（存在性交由 `output.js` 的 `source-missing` 单独判，避免重复上报）、`cwd: null`、`readableSources: null`。

### 问题分级（`SEVERITY`）

分级是**闸门行为**的分界而非措辞差异：

- `error` —— 结构已破坏，落盘即污染，必须拒写：`empty`、`frontmatter-missing`、`frontmatter-unclosed`、`missing-field`、`type-mismatch`、`bad-source`、`missing-source`、`source-not-evidence`、`empty-body`、`duplicate-frontmatter`、`duplicate-section`、`unclosed-fence`、`dead-link`、`empty-section`。
- `warning` —— 内容不达标但结构完整，不拒写但使终态降为 `partial` 并阻止基线前移：`missing-section`、`empty-section-optional`。

`missing-section` 与 `empty-section` 必须分开：「压根没写这一章」在旧通道常见，而「写了标题却空着」是明确的坏文章。

### 解析与扫描工具

| 函数 | 行为 |
| --- | --- |
| `parseFrontmatter(content)` | 只认文首第一个 `---` 块，返回 `{ fields, body, endLine, closed, raw }`；处理 BOM（`\uFEFF`）与 `\r?\n`。 |
| `parseYamlLite(raw)` | 极简 YAML：支持 `key: value`、`key:` 后跟 `- item` 列表、行内 `[a, b]`；不引依赖。 |
| `unquote(s)` | 双引号标量优先 `JSON.parse` 还原转义序列（YAML 1.2 是 JSON 超集），失败回退切引号；单引号标量把 `''` 还原为 `'`。 |
| `extractSections(body)` | 提取 `## 标题` 章节为 `[{ title, content, line }]`，跳过代码围栏内的标题。 |
| `fencesBalanced(body)` | 统计 ` ``` ` / `~~~` 围栏行，返回 `{ balanced, count }`。 |
| `stripCode(text)` | 把围栏块与行内代码替换成**等长**空格占位。等长是硬契约：`rewritePageLinks` 依赖匹配偏移回原文替换，长度变化会错位。 |
| `collectWikiLinks(body)` | 先 `stripCode` 再收集 `[[target]]` 与 `scanPageLinks(text)` 的页面链接（跳过 `scheme:` 外链）。跳过代码的原因是文章讲解链接语法时 `[[target]]` 是字面量而非引用，否则契约文档自身会被误判成 `dead-link`。 |
| `hasDuplicateFrontmatter(body)` | 跳过围栏后，检测 40 行内成对 `---` 且包含 `title:/type:/source_files:` 的二次贴头。同样必须跳过代码围栏，否则 ` ```yaml ` 契约示例会被误判。 |
| `isRepoRelativeFile(p)` | 仅判格式：拒绝绝对路径、Windows 盘符、`../` 越界、尾斜杠目录；不按扩展名判文件（`Dockerfile`/`Makefile`/`LICENSE` 合法）。 |

### `inspectArticle(content, opts)` 主流程

```mermaid
flowchart TD
  A["inspectArticle 入口"] --> B{"正文为空?"}
  B -->|是| E1["empty(error)"]
  B -->|否| C["parseFrontmatter"]
  C -->|"fields=null"| E2{"以 --- 开头?"}
  E2 -->|是| E2a["frontmatter-unclosed"]
  E2 -->|否| E2b["frontmatter-missing"]
  C -->|"fields 有效"| D["必填字段 title/type/source_files + tags"]
  D --> F["type 与目录/expectedType 匹配"]
  F --> G["source_files 格式 + readableSources 证据子集 + fsImpl.exists/isDirectory"]
  G --> H["正文: empty-body / duplicate-frontmatter / fencesBalanced"]
  H --> I["extractSections: duplicate-section / required / empty-section"]
  I --> J{"allowedLinks 为数组?"}
  J -->|是| K["collectWikiLinks 逐条候选路径匹配"]
  J -->|否| L["返回 issues[]"]
  K --> L
```

关键选项语义：

- `cwd`：仓库根，配合 `fsImpl.exists` / `fsImpl.isDirectory` 判 `missing-source` / `bad-source`。
- `articlePath`：文章在 wiki 中的相对路径（如 `modules/x.md`），用于目录推断 type、链接相对解析基准。
- `expectedType`：覆盖目录推断，原生通道由 `mapping.js` 提供。
- `readableSources`：本次实际读取并提供给模型的文件清单；`source_files` 必须是其子集，否则报 `source-not-evidence`，用来阻止编造证据。
- `allowedLinks`：允许的链接目标集合；`null` 表示不检查。候选路径包含原目标、补 `.md`、相对 `articlePath` 目录归一后的两种形式。
- `requiredSections`：默认 `REQUIRED_SECTIONS[wantType] ?? []`；传 `[]` 表示只查结构完整。
- `allowEmptySourceFiles`：默认 `false`（无代码依据必须拒）；原生 whole-repository 通道开启后由上层降级为 `partial` 阻止基线推进。

调用方：[Native_Output_Application_and_Quality_Gate](native-output-application-and-quality-gate.md) 中的 `quality-gate.js::checkRendered` 与 `apply-plan.js::auditExistingArticles`；链接扫描规则来自 [Documentation_Mapping,_Proofreading,_and_Links](documentation-mapping-proofreading-and-links.md) 中的 `wiki-links.js::scanPageLinks`。

## 存量文章修复（`lib/article-repair.js`）

### 为什么需要修复层

真机五仓统计：61 篇被 `inspectArticle` 判坏的存量页里，真正内容有问题的只有 11 篇，其余是四类纯格式缺陷——缺 frontmatter（20 篇）、前言污染（8 篇）、frontmatter 未闭合（9 篇）、type 与目录不符（9 篇）。「留着不管」会使基线被永久否决，「直接删」等于用格式问题销毁内容。因此先修、修不动才删。判删的唯一依据是正文混入模型思考/提示原文——修掉开头也改变不了它描述的是一段不存在的对话。

### `repairFences(text)` 就地修围栏

围栏奇数只说明多打/少打一行标记，正文是好的；判死会让整页 `skip` → 本轮 `partial` → `baselineEligible=false` → 下一轮从同一旧基线重算、同一批文件全部重写。修复按强度依次尝试，每步重验奇偶：

1. 相邻两围栏行之间只有空行 → 后一个是多余的关闭标记，删除它（真机命中的分支）；
2. 兜底 → 在文末补一行 ` ``` `，必然恢复奇偶且不删任何内容。

`quality-gate.js::gateNativeOutput` 在渲染前调用它修复引擎原始正文；修复记录进 `articles[].repaired`，不计入缺陷。

### `repairArticle(text, rel)` 三态判定

返回 `{ action: 'keep' | 'repair' | 'drop', text, reasons }`，`rel` 为相对 wiki 根的路径（如 `modules/foo.md`），用于推 type 与标题。

```mermaid
flowchart TD
  A["repairArticle(raw, rel)"] --> B{"空正文?"}
  B -->|是| D["drop: 正文为空"]
  B -->|否| C["剥外层 markdown 围栏<br/>FENCE_WRAP 或未闭合开头"]
  C --> E["parseFrontmatter"]
  E -->|"有 fields"| F["unwrapNestedFm 展开嵌套块<br/>fillFields 补必填字段<br/>按目录修正 type"]
  F --> G{"有改动?"}
  G -->|是| R["repair: assemble(fm, body)"]
  G -->|否| K["keep"]
  E -->|"无 fields"| H["定位 --- 起点或首个标题<br/>fenceOpeningAt 避免切进围栏"]
  H --> I{"前言后有合法 frontmatter?"}
  I -->|是| J["剥前言后递归 repairArticle"]
  I -->|否| L{"stripCode(文首 24 行)<br/>命中 LEAK_MARKERS?"}
  L -->|是| M["drop: 文首混进模型输出"]
  L -->|否| N{"FM_OPEN 开头且可定位正文起点?"}
  N -->|是| O["补结束标记 --- + fillFields → repair"]
  N -->|否| P["纯正文: 按目录补 frontmatter → repair<br/>无目录映射则 keep"]
```

要点：

- `LEAK_MARKERS` 覆盖英文/中文模型元话语、`压缩 m\d+` / `压缩对话范围`、`TASK AS OF THIS BLOCK`、`### Compression of Compressed Context`、`The user wants to`、`我注意到你提供`、`你的任务要求` 等；只检测文首 24 行且先 `stripCode`，避免正文引用日志被误判。
- **前言剥离优先于污染判定**：`以下是基于当前源码重写的文章。` 这类单句前言是可剥的，若先判泄漏会把 8 篇仅粘一句话的页误判为不可救。
- `fenceOpeningAt` 向前找围栏起点：若 `---` 落在代码围栏内部，直接从 `---` 切会留下孤立结尾 ` ``` `，使修完的文章反而不配对。
- `FM_OPEN = /^---(\s+frontmatter)?\s*$/i` 兼容 `--- frontmatter` 这类手误分隔符。
- `unwrapNestedFm` 把 `frontmatter:\n  type: x` 展开为顶层字段；`fillFields` 补 `title`（取一级标题或文件名）、`type`（按目录）、`source_files: []`、`tags: []`，已有字段一律不覆盖。
- `assemble(fmText, body)` 统一输出 `---\n<fm>\n---\n\n<body>\n`。

调用链：`apply-plan.js::auditExistingArticles` 用 `inspectArticle(..., NATIVE_ARTICLE_OPTS)` 挑出 `error` 级坏页 → `healExistingArticles` 逐页调 `repairArticle` → `repairs` 并入写集与文章同批写盘、同批 `cw index`、`drops` 并入 `deleteFiles` 同事务删除；`applyNativeOutput` 在轮次判定**之前**计算这份清单，使「库里只剩泄漏页」的仓库也能走到 `delete-only` 轮而非永远停在 `idle`。

## 四路变更采集（`lib/change-set.js`）

### 设计背景

旧 `cw status` 只跑 `git diff <last_compiled_commit>..HEAD`，三类改动完全隐形：未提交的工作区修改、仅 `git add` 的暂存改动、尚未跟踪的新文件。结果是「改完代码就编译」把未消化变化当已消化、基线被前移而文章与源码脱节。本模块把四路改动合一，并显式暴露「采不全」，绝不假装 clean。

### `ChangeSet` 结构

`CHANGE_SET_VERSION = 1`。`emptyChangeSet` 给出完整字段：`version`、`ok`、`state`、`fallback`、`reason`、`baseCommit`、`headCommit`、`committed`、`staged`、`unstaged`、`untracked`、`deleted`、`renamed`、`all`、`sourceChanges`、`ignored`。`ok=false` 一定带 `state` 与 `reason` 且 `fallback='full'`。

`state` 取值与含义：

| state | ok | fallback | 含义 |
| --- | --- | --- | --- |
| `ok` | `true` | `null` | 基线可达，四路采集完成 |
| `missing-base` | `true` | `'full'` | 无基线（首次编译），仍采集工作区四路供快照与质量门使用；是否全量由调用方看 `baseCommit` |
| `no-git` | `false` | `'full'` | 非 Git 仓库或无法读取 HEAD |
| `git-error` | `false` | `'full'` | `rev-parse HEAD` 无输出或四路采集命令失败 |
| `unreachable-base` | `false` | `'full'` | 基线被 rebase/GC 掉，建议全量重编 |

### 采集流程

```mermaid
sequenceDiagram
  participant C as "调用方"
  participant CS as "collectChangeSet"
  participant G as "git (execFileSync / 注入 execFile)"

  C->>CS: "collectChangeSet(cwd, baseCommit, opts)"
  CS->>G: "rev-parse HEAD"
  alt "失败"
    CS->>G: "rev-parse --is-inside-work-tree"
    G-->>CS: "true / 其它"
    CS-->>C: "emptyChangeSet(state=no-git 或 git-error, fallback='full')"
  else "成功"
    CS->>G: "cat-file -e base^{commit}"
    alt "基线不可达"
      CS-->>C: "emptyChangeSet(state=unreachable-base, fallback='full')"
    else "基线可达或无基线"
      CS->>G: "diff --name-status -M base..HEAD (committed)"
      CS->>G: "diff --name-status -M --cached HEAD (staged)"
      CS->>G: "diff --name-status -M (unstaged)"
      CS->>G: "ls-files --others --exclude-standard (untracked)"
      G-->>CS: "四路原始输出"
      CS->>CS: "parseNameStatus + decodeGitPath + normChangePath"
      CS->>CS: "分类去重 / 改名两端 / 删除与重建消歧"
      CS->>CS: "分离 isWikiProduct → sourceChanges / ignored"
      CS-->>C: "ChangeSet"
    end
  end
```

关键实现细节：

- `git-paths.js::decodeGitPath` 还原 Git `core.quotepath=true` 的八进制字节转义（如 `"a/\344\270\255.md"`）。不还原会让中文名 `.codewiki/` 产物匹配不上 `isWikiProduct`，被当成源码变更塞进 `sourceChanges`，使增量每轮误判产物为新源码；调用方关闭 `quotepath` 时解码幂等。见 [Extension_Orchestration_and_Job_Control](extension-orchestration-and-job-control.md)。
- `parseNameStatus` 解析 `git diff --name-status`：`R`/`C` 保留 `from → to` 两端，`D` 记 `deleted`，其余记 `modified`。
- `normChangePath` 统一 POSIX 相对路径，丢弃绝对路径、盘符与 `../` 越界路径。
- `isWikiProduct` 识别 `.codewiki` 及 `.codewiki/` 前缀。README/CHANGELOG/CodeWiki.md 这类被 `source_files` 引用的文档仍是合法源码，不在此列。
- `-M` 打开改名检测，避免改名被拆成「删一个 + 加一个」导致下游 planner 看不出内容换位；`all` 同时包含改名两端（旧路径从「被谁引用」角度同样变化）。
- 同一路径既删又重建（删后新建同名文件）时，从 `deletedSet` 移除，防止 planner 为现存文件安排 delete action。
- `execFile` 依赖注入用于离线单测；真实链路使用 `execFileSync`（`maxBuffer: 16MB`）。

下游链路：`createWorkspaceSnapshot`（[Native_Runtime_Lifecycle_and_Snapshot_State](native-runtime-lifecycle-and-snapshot-state.md)）用 `staged`/`unstaged`/`untracked` 判断是否造快照；`gateNativeOutput::assessBaseline` 用四路变化集判 `uncommitted-input`；`applyNativeOutput` 用 `sourceChanges` 判 `noChanges` 与轮次。

## 已编译 Wiki 判定（`lib/compiled-wiki.js`）

`isVisibleWikiPath(relativePath)` 与搜索侧对 Wiki 文章的判据共用：

- `CodeWiki.md` 恒为可见；
- `.codewiki` 下路径段均不以 `_` 开头的 `.md` 文件为可见。

`hasCompiledWiki(cwd)` 迭代扫描 `<cwd>/.codewiki`（跳过 `_` 开头的目录与文件），遇到首个可见文章即返回 `true`。`ENOENT` / `ENOTDIR` 视为「目录不存在」继续，其他读盘错误（权限、IO）**向上抛**，避免把故障误判成「未编译」。仅存在 `CodeWiki.md` 不算已编译。

用途：

- `index.js::apply` 的 `autoScan` 首次编译确认：判据取「无任务历史 ∩ 无已编译 Wiki」的交集，只有两者同时成立才登记 `pendingConfirm`，等待用户在面板点「确认编译」；有历史但 wiki 被删的仓库视为已表态，不重复要求确认。见 [Extension_Orchestration_API_and_Worker](extension-orchestration-api-and-worker.md)。
- 与 `apply-plan.js::isArticleProductPath`、`WorkspaceIndex.watchEventRelevant` 的可见性口径一致，保证「落地器认为的文章」「索引收录的文章」「搜索看到的文章」三者是同一个集合。见 [Workspace_Search_and_Indexing_index_store](workspace-search-and-indexing-index-store.md)。

## 端到端流程：从源码改动到合规文章

```mermaid
sequenceDiagram
  participant U as "用户 / autoScan"
  participant IX as "index.js"
  participant CS as "change-set.js"
  participant EN as "FSoft 引擎 + runEngine"
  participant QG as "quality-gate.js"
  participant AC as "article-contract.js"
  participant AR as "article-repair.js"
  participant AP as "apply-plan.js"
  participant CW as "compiled-wiki.js"

  U->>IX: "generate / update"
  IX->>CW: "hasCompiledWiki(cwd)"
  CW-->>IX: "是否已有可见 Wiki"
  IX->>CS: "collectChangeSet(cwd, baseCommit)"
  CS-->>IX: "ChangeSet (四路 + fallback)"
  IX->>EN: "runEngine (generate/update)"
  EN-->>IX: "docsDir 产物 + result"
  IX->>QG: "gateNativeOutput(docsDir, ...)"
  QG->>AR: "repairFences(body) 若围栏不配对"
  QG->>AC: "checkRendered → inspectArticle(NATIVE_ARTICLE_OPTS, allowedLinks)"
  AC-->>QG: "issues[] (error/warning)"
  QG-->>IX: "report { outcome, writable, rendered, defects, degradations }"
  IX->>AP: "applyNativeOutput(report, ...)"
  AP->>AC: "auditExistingArticles → inspectArticle(NATIVE_ARTICLE_OPTS)"
  AP->>AR: "healExistingArticles → repairArticle"
  AR-->>AP: "repairs[] / drops[]"
  AP->>AP: "写盘 + cw index + 索引缺页校验 + 基线 + 自动提交"
  AP-->>IX: "ApplyResult { outcome, baselineAdvanced, problems }"
```

**轮次与闸门协同要点**：

1. `quality-gate` 判「刚渲染出来的页」与 `apply-plan` 判「存量页」共用 `NATIVE_ARTICLE_OPTS` 与 `inspectArticle`，两套口径不会漂移。
2. `renderArticle` 只做两类规范化（剥 BOM、`rewritePageLinks` 按落地路径改写跨页链接），正文措辞与结构一律不动；合成 frontmatter 时 `---` 后**不插空行**，保证「正文一字不动」可逐字验证。
3. `checkRendered` 在 `inspectArticle` 之外追加 `bodyLength(pageBody) === 0` 兜底，防止「只有 H1 标题的空壳页」被误判为非空正文。
4. `applyNativeOutput` 的 `roundKind` 枚举：`normal`（有变化，写文章 + 推进基线）、`normalize`（无变化但有落地页偏离渲染规则，重写文章不推基线）、`delete-only`（无变化但只剩残留页，只删 + 索引不推基线）、`idle`（整轮短路）。存量体检放在轮次判定之前，判 `drop` 的泄漏页会把 `idle` 变成 `delete-only`。
5. `writeAll` 之后跑 `cw index` 并核对 `findArticlesMissingFromIndex`：`cw index` 对 `serde_yaml` 解析失败的 frontmatter 是静默跳过且退出码 0，缺页必须整体回滚；规范化 `_index.md` 链接失败同样按索引失败回滚。
6. 基线推进失败连文章一起回滚（要么这批算数，要么一步没动）；自动提交失败**不回滚**产物，但终态绝不 `done`。

## 打包与运行约束

- `package.json` 声明 `"type": "module"`、`node >= 24.9.0`，`files` 包含 `lib`，因此本模块四个文件随包发布；依赖仅 `@deepseek-ai/schemastery` 与 `@vscode/ripgrep`，契约与修复层不引入第三方 YAML 解析器。
- `cordis.patch.yml` 定义 `codewiki` 插件配置（`nativeEngine` 默认 `true`、`autoCommit` 默认开等）。`nativeEngine` 通道下契约使用 `NATIVE_ARTICLE_OPTS`；`updateReminder` 仅当会话仓库存在 `CodeWiki.md` 时注入维护提醒。
- 环境由 [Build,_Packaging,_and_Configuration](build-packaging-and-configuration.md) 中的 `tools/fsoft-engine/setup-env.sh` 准备，验证探针见 [Engine_Probe_and_Analyzer_Verification_Tools](engine-probe-and-analyzer-verification-tools.md)。

## 相关文档

- 上级总览：[Documentation_Production_and_FSoft_Engine_Runtime](documentation-production-and-fsoft-engine-runtime.md)
- 引擎 JS 运行时：[FSoft_Engine_JS_Runtime](fsoft-engine-js-runtime.md)
  - 质量门与落地器：[Native_Output_Application_and_Quality_Gate](native-output-application-and-quality-gate.md)
  - 入口与结果契约：[Engine_Entrypoint,_Result_Contract,_and_Output](engine-entrypoint-result-contract-and-output.md)
  - 映射、校对与链接：[Documentation_Mapping,_Proofreading,_and_Links](documentation-mapping-proofreading-and-links.md)
  - 原生运行时与快照：[Native_Runtime_Lifecycle_and_Snapshot_State](native-runtime-lifecycle-and-snapshot-state.md)
- 引擎 Python 运行时：[FSoft_Engine_Python_Runtime](fsoft-engine-python-runtime.md)
- 扩展编排与工作区智能：[User-Facing_Extension_and_Workspace_Intelligence_Layer](user-facing-extension-and-workspace-intelligence-layer.md)
  - 编排 API 与 Worker：[Extension_Orchestration_API_and_Worker](extension-orchestration-api-and-worker.md)
  - 持久化、日志与阶段支持：[Job_Persistence,_Logging,_and_Update_Stage_Support](job-persistence-logging-and-update-stage-support.md)
  - 索引与存储：[Workspace_Search_and_Indexing_index_store](workspace-search-and-indexing-index-store.md)
- 打包与验证：[Packaging,_Environment,_and_Verification_Tooling](packaging-environment-and-verification-tooling.md)
