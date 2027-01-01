// 阶段 3：原生产物的**采用门**（quality gate）。
//
// 位置：引擎把 docs 树交回来之后、写进 .codewiki/ 与 CodeWiki.md 之前。
// 阶段 2 的 output.js 只判「产物自身是否自洽」（页在不在、正文空不空、链接指的东西
// 在不在计划内）；这一层判的是「这批产物能不能被 wiki 采用」——把三件事合成一个
// 可机读的裁决：
//
//   1. **产物自洽**：复用 output.js 的 validateOutput（不重写任何判定）；
//   2. **目标格式契约**：把映射结果渲染成真正的 wiki 文章（frontmatter + 正文），再走
//      article-contract.js 的 inspectArticle（frontmatter 唯一闭合 / 围栏 / 死链 /
//      source_files 证据 / 类型与位置匹配）；
//   3. **基线可推进性**：产物对应的 commit 必须是**已提交**的 HEAD，且 `.codewiki/_meta.yaml`
//      的基线本身已入库——未提交的工作区内容不得被当成已提交基线。
//
// ── 三类问题必须分开（这是本模块存在的核心理由） ───────────────────────────
//
// 0.14.0 的教训是「1 篇成功 + 19 篇失败也报 done」。但反过来把一切都塞进一个
// blockers 数组同样有害：**引擎会被归咎于不是它的问题**，或者**wiki 的陈旧状态被
// 当成产品缺陷**，两条路都会让运维在错的地方找原因。所以分类是机读的：
//
//   defect       产品缺陷：本次引擎产物自身的问题（缺入口/缺页/空正文/死链/
//                source_files 指向不存在的文件/frontmatter 坏了/围栏未闭合/
//                产物对应的 commit 不是 HEAD）。处置：不让它算完整成功。
//   degradation  能力降级：产物可用但证据不足（whole-repository 模式下
//                module_tree 为空 → 页没有归属与 source_files；有页映射不进 wiki）。
//                处置：可以入库，但**增量 ownership 不可信，因此不得推进基线**。
//                注意这与 defect 的差别：页是真的、内容是真的，只是没法归属。
//   stale        wiki 状态陈旧：不是本次产物的错（既有 wiki 的基线落后 HEAD、
//                基线只在工作区未提交）。处置：如实报告；只有「基线未入库」这一条
//                会阻止推进（把未提交状态固化成已提交基线是不可逆的记账错误）。
//
// 终态仍然严格：**只有三类皆空才是 done**。分类改变的是「谁来修、修什么」的定位，
// 不是放宽闸门——放宽正是迁移里最危险的方向。

import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { validateOutput, bodyLength, pageAliases } from './output.js'
import { inspectArticle, fencesBalanced, parseFrontmatter, stripCode, NATIVE_ARTICLE_OPTS } from '../article-contract.js'
import { repairFences } from '../article-repair.js'
import { WIKI_ENTRY, WIKI_META_REL } from './mapping.js'
import { toPosix as posix } from '../git-paths.js'
import { scanPageLinks, isExternalTarget } from './wiki-links.js'

export const GATE_VERSION = 1

// defect 类别。稳定、可机读；新增只允许追加（消费者按 kind 分派）。
export const GATE_DEFECT_KINDS = Object.freeze([
  'missing-docs-dir',    // 引擎根本没产出 docs（不可能采用）
  'missing-metadata',    // 缺 metadata.json → 无法确定产物对应哪个 commit
  'missing-module-tree', // 缺 module_tree.json
  'bad-json',            // JSON 存在但不可解析
  'entry-missing',       // 没有 overview.md → 没有 CodeWiki.md 入口，整批不可入库
  'empty-body',          // 页除标题外没有正文（写进 wiki 就是空壳）
  'article-missing',     // 模块树里有模块但没有对应页
  'unmapped-page',       // 页在 docs 里但映射不到 wiki 的任何位置
  'source-missing',      // source_files 指向仓库里不存在的文件
  'dead-link',           // 正文相对链接指向计划外的页
  'article-contract',    // 渲染后的文章未过 article-contract 的 error 级判据
  'commit-mismatch',     // 产物对应的 commit 不是当前 HEAD（对不上代码）
  'uncommitted-input',   // 工作区有未提交的源码改动 → 产物反映的不是任何 commit
])

export const GATE_DEGRADATION_KINDS = Object.freeze([
  'empty-module-tree',   // whole-repository 模式：归属证据整体缺失
  'no-source-evidence',  // 该页 source_files 为空（未臆造，但增量归属不可用）
  'missing-section',     // 原生通道：缺该通道要求的章节（warning 级）
  'empty-section-optional', // 章节存在但空（warning 级）
])

export const GATE_STALE_KINDS = Object.freeze([
  'baseline-behind-head', // 既有 wiki 的编译基线落后 HEAD（本次跑的目的，只报告）
  'baseline-uncommitted', // 基线只在工作区未提交 → 不得当作已提交基线推进
  'baseline-absent',      // 从没有过基线（首次编译）
])

const DEFECT_SET = new Set(GATE_DEFECT_KINDS)
const DEGRADATION_SET = new Set(GATE_DEGRADATION_KINDS)
const STALE_SET = new Set(GATE_STALE_KINDS)

// 原生通道的章节要求与空 source_files 口径见 NATIVE_ARTICLE_OPTS（article-contract.js）：
// 那里是唯一一处定义，quality-gate 与 apply-plan 的存量体检共用它。

// ── git 只读助手 ──────────────────────────────────────────────────────────

function git(repoRoot, args, { timeout = 15000 } = {}) {
  try {
    return execFileSync('git', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout,
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 8 * 1024 * 1024,
    })
  } catch {
    return null
  }
}

function parseMetaCommit(text) {
  const m = String(text ?? '').match(/^last_compiled_commit:\s*(\S+)\s*$/m)
  if (!m) return null
  const value = m[1].replace(/^['"]|['"]$/g, '')
  // cw init 写的是 `last_compiled_commit: null`（YAML null）。不归一就会得到一个
  // 字面量字符串 "null"，被当成一个真实基线 commit。
  if (value === '' || value === 'null' || value === '~') return null
  return value
}

const SHA_RE = /^[0-9a-f]{40}$/i

// 读**已提交**的编译基线：`git show HEAD:.codewiki/_meta.yaml`，不是工作区文件。
//
// 为什么不能用工作区：工作区的 _meta.yaml 随时可能是上一轮编译刚写、还没提交的内容
// （本仓库的自动提交是插件侧异步做的，中间存在「已写入、未提交」窗口）。把它当基线
// 等于把一堆未提交的产物宣布成「已消化」，而 git 里根本没有它们的记录——下次编译
// 的 base 会指向一个不存在的状态，变化要么重复消费要么永久失明。
export function readCommittedBaseline({ repoRoot, relPath = WIKI_META_REL } = {}) {
  const root = String(repoRoot ?? '')
  const rel = posix(relPath)
  const out = {
    ok: false, source: 'absent', commit: null,
    worktreeCommit: null, dirty: false, reason: '',
  }
  if (!root || !rel) { out.reason = '未提供 repoRoot'; return out }

  const committedText = git(root, ['show', `HEAD:${rel}`])
  let worktreeText = null
  try { worktreeText = fs.readFileSync(path.join(root, rel), 'utf8') } catch { /* 工作区没有 */ }
  out.worktreeCommit = worktreeText === null ? null : parseMetaCommit(worktreeText)

  if (committedText !== null) {
    const head = parseMetaCommit(committedText)
    out.source = 'git-head'
    out.commit = head
    out.ok = Boolean(head)
    if (worktreeText !== null && out.worktreeCommit !== head) out.dirty = true
    if (!head) out.reason = `${rel} 在 HEAD 里没有 last_compiled_commit 行`
    return out
  }
  if (worktreeText !== null) {
    // 工作区有、HEAD 没有：这份基线从未入库，不能算「已提交基线」。
    out.source = 'worktree-only'
    out.commit = null
    out.ok = false
    out.dirty = true
    out.reason = `${rel} 只存在于工作区、未提交：不能当作已提交基线（推进它会把未提交状态记成已消化）`
    return out
  }
  out.reason = `${rel} 不存在（首次编译）`
  return out
}

// 工作区是否有「非 wiki」的未提交改动。
// wiki 自身的产物（.codewiki/ 与 CodeWiki.md）不算——它们正是本轮要写的东西；
// 其余任何改动都意味着引擎读到的源码不在任何 commit 里，产物对不上可追溯的状态。
const WIKI_PATHS = Object.freeze(['.codewiki/', 'CodeWiki.md'])

export function uncommittedSourceChanges({ repoRoot } = {}) {
  const root = String(repoRoot ?? '')
  if (!root) return { ok: false, paths: [], reason: '未提供 repoRoot' }
  const raw = git(root, ['-c', 'core.quotepath=false', 'status', '--porcelain', '--untracked-files=all'])
  if (raw === null) return { ok: false, paths: [], reason: 'git status 失败（不是 git 仓库？）' }
  const paths = []
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue
    // porcelain v1：XY<space>path（重命名是 `orig -> new`，取 new 一侧）
    const rest = line.slice(3).trim()
    const p = posix(rest.includes(' -> ') ? rest.split(' -> ').pop() : rest).replace(/^"|"$/g, '')
    if (!p) continue
    if (WIKI_PATHS.some((w) => p === w || p.startsWith(w))) continue
    paths.push(p)
  }
  return { ok: true, paths, reason: '' }
}

// ── 基线裁决 ──────────────────────────────────────────────────────────────

// 「空骨架」= 那份 _meta.yaml 还没有 last_compiled_commit（cw init 的初值就是 null）。
// 这种文件没有任何历史进度，因此不存在「把未提交状态记成已消化」的风险。
// 两种来源都算：cw init 之后未提交（worktree-only）、以及 init 产物已入库（git-head）。
function isEmptyBaseline(base) {
  if (!base || base.commit || base.worktreeCommit) return false
  return base.source === 'worktree-only' || base.source === 'git-head'
}

// 判断 artifactCommit 与当前 HEAD 在「非 wiki 源码」上是否同一棵树：
// 编译期间插件自动提交或外部提交了 `.codewiki/` / `CodeWiki.md` 会让 HEAD 前进，
// 产物对应的输入 commit 不再等于 HEAD，但产物照样覆盖了当前全部源码，可以推基线。
function sameSourceTree(root, artifactCommit, headCommit) {
  const isWikiOnly = (p) => WIKI_PATHS.some((w) => p === w.replace(/\/$/, '') || p.startsWith(w))
  const diff = git(root, ['-c', 'core.quotepath=false', 'diff', '--name-only', '--no-renames', artifactCommit, headCommit])
  if (diff === null) return false
  const changed = diff.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  return changed.every(isWikiOnly)
}

/**
 * 判「这批产物的基线能不能被推进」。
 *
 * @param {object} o
 * @param {string} o.repoRoot
 * @param {string|null} o.artifactCommit 产物 metadata.generation_info.commit_id
 * @param {object|null} o.baseline        readCommittedBaseline 的结果（不给则现读）
 * @param {boolean} [o.requireCommittedInput=true] 是否要求产物对应已提交且干净的 HEAD
 * @param {string|null} [o.consumedInputCommit=null] 本轮合成的工作区快照 commit（产物对它的即为「对得上」）
 * @param {string|null} [o.inputCommit=null] 本轮编译开始时的 HEAD；当 artifactCommit 等于它且当前 HEAD 仅因 wiki 文件前进时视为源码对齐
 * @returns {{ok:boolean, headCommit:string|null, artifactCommit:string|null, defects:object[], stale:object[], writable:boolean, consumedInput:object|null}}
 */
export function assessBaseline({ repoRoot, artifactCommit = null, baseline = null, requireCommittedInput = true, consumedInputCommit = null, inputCommit = null, allowLateChanges = false } = {}) {
  const defects = []
  const stale = []
  const lateChanges = []
  // 产物照着工作区快照写成的证据（不是缺陷，但必须可见：它就是「这轮吞了哪些未提交改动」）。
  let consumedInput = null
  const root = String(repoRoot ?? '')
  const headCommit = root ? String(git(root, ['rev-parse', 'HEAD']) ?? '').trim() || null : null
  const base = baseline ?? (root ? readCommittedBaseline({ repoRoot: root }) : null)
  const art = artifactCommit ? String(artifactCommit).trim() : null

  if (!requireCommittedInput) {
    return { ok: true, headCommit, artifactCommit: art, defects, stale, writable: true }
  }

  if (!root) {
    defects.push({ kind: 'commit-mismatch', scope: 'product', detail: '未提供 repoRoot，无法确认产物对应的 commit' })
  } else if (!headCommit) {
    defects.push({ kind: 'commit-mismatch', scope: 'product', detail: 'git rev-parse HEAD 失败：仓库没有可追溯的 HEAD' })
  } else {
    // 本轮若已把工作区改动合成临时 commit（native-run 的 1.9 段），产物对应的
    // 就是那棵**含工作区内容**的树。它当然不等于 HEAD，但这不是「对不上代码」，
    // 而是「对上了比 HEAD 更完整的代码」——再报 commit-mismatch 只会把准确的
    // 事实说成错误。脏工作区同理：产物 commit 等于快照，即那批未提交改动**已经
    // 进了这批文章**，记成 consumedInput 而不是缺陷。快照不挂 ref 这件事仍要紧：
    // 基线由 cw 记成 HEAD（不是快照 sha），未提交改动的连续性靠 native-state 的
    // unconsumed 携带，不靠基线自指。
    const consumed = consumedInputCommit ? String(consumedInputCommit).trim() : null
    const input = inputCommit ? String(inputCommit).trim() : null
    const headSourceEquivalent = Boolean(
      input && SHA_RE.test(input) && art === input && art !== headCommit
      && sameSourceTree(root, art, headCommit),
    )
    const artIsThisRound = Boolean(art && (art === input || art === consumed || headSourceEquivalent))
    const artIsAncestor = Boolean(art && headCommit && (art === headCommit || git(root, ['merge-base', '--is-ancestor', art, headCommit]) !== null))
    if (!art) {
      defects.push({ kind: 'missing-metadata', scope: 'product', detail: '产物 metadata 没有 generation_info.commit_id，无法确认它对哪个 commit 生成' })
    } else if (!SHA_RE.test(art)) {
      defects.push({ kind: 'commit-mismatch', scope: 'product', detail: `commit_id 不是 40 位 sha：${art}` })
    } else if (art !== headCommit && !headSourceEquivalent) {
      // 快照 commit 的特征：parent 是起点 input，且不挂在任何分支/tag ref 上（commit-tree 无 ref）
      const unreferenced = git(root, ['for-each-ref', '--format=%(refname)', '--contains', art])
      const isUnreferencedSnapshot = unreferenced !== null && unreferenced.trim() === ''
      const snapshotOnInput = Boolean(art === consumed && isUnreferencedSnapshot && input && git(root, ['rev-parse', `${art}^`])?.trim() === input)
      const consumedIsInput = Boolean(consumed && (consumed === input || consumed === headCommit))
      if (allowLateChanges && (snapshotOnInput || (artIsThisRound && artIsAncestor))) {
        const baseLabel = (input || art).slice(0, 12)
        lateChanges.push({ kind: 'head-advanced', detail: `编译期间 HEAD 从 ${baseLabel} 前进到 ${headCommit.slice(0, 12)}：本轮基线推进到起点 ${baseLabel}，新增提交留待下一轮增量消化` })
      } else if (art === consumed && (consumedIsInput || (!allowLateChanges && (artIsAncestor || snapshotOnInput)))) {
        // art === consumed 且属于本轮输入或本轮 HEAD 祖先：正常路径，不阻塞
      } else {
        const detail = artIsAncestor
          ? `编译期间 HEAD 从 ${art.slice(0, 12)} 前进到 ${headCommit.slice(0, 12)}（期间产生了新的源码提交），产物对应编译起点代码，与最新 HEAD 源码树不同`
          : `产物对应 ${art.slice(0, 12)}，当前 HEAD 是 ${headCommit.slice(0, 12)}（不在同一祖先链上，仓库分支发生切换）——产物对不上当前代码`
        defects.push({ kind: 'commit-mismatch', scope: 'product', detail })
      }
    }
    const dirty = uncommittedSourceChanges({ repoRoot: root })
    if (dirty.ok && dirty.paths.length) {
      if (consumed && art === consumed) {
        consumedInput = { commit: consumed, paths: dirty.paths }
      } else if (allowLateChanges && artIsThisRound) {
        // 基线只推进到已提交的起点 inputCommit（不是未提交快照）；本轮起点时的未提交路径
        // 已由 state.json 的 unconsumed 与下轮 mergeUnconsumed 保留，结束时新冒出来的
        // 脏文件也会作为下一轮 changeSet 的 unstaged/untracked 被完整捕获。
        lateChanges.push({ kind: 'worktree-dirty', detail: `工作区现有 ${dirty.paths.length} 个未提交源码改动（${dirty.paths.slice(0, 5).join('、')}${dirty.paths.length > 5 ? ' 等' : ''}）：基线推进到起点提交 ${String(input ?? art).slice(0, 12)}，未提交部分留待下轮消化` })
      } else {
        defects.push({
          kind: 'uncommitted-input', scope: 'product',
          detail: `工作区有 ${dirty.paths.length} 个未提交源码改动（${dirty.paths.slice(0, 5).join('、')}${dirty.paths.length > 5 ? ' 等' : ''}）：产物反映的内容不在任何 commit 里，不能作为已提交基线`,
        })
      }
    } else if (!dirty.ok) {
      defects.push({ kind: 'commit-mismatch', scope: 'product', detail: `无法确认工作区状态：${dirty.reason}` })
    }
  }

  // 基线自身的陈旧：报告但不归咎引擎
  if (base) {
    if (base.source === 'absent') {
      stale.push({ kind: 'baseline-absent', scope: 'wiki', detail: base.reason || '从未编译过' })
    } else if (isEmptyBaseline(base)) {
      // 工作区里只有一份**空骨架**（本轮 cw init 刚建出来，last_compiled_commit 为 null）：
      // 它没有任何历史进度可吞，推进它不会把未提交状态记成已消化。若照 worktree-only
      // 判成未入库基线，首次编译就永远推进不了基线，而 apply 事实上又推进并提交了它。
      stale.push({
        kind: 'baseline-absent', scope: 'wiki',
        detail: `${WIKI_META_REL} 是本轮初始化的空骨架（没有 last_compiled_commit）：属于首次编译，没有历史进度可吞`,
      })
    } else if (!base.ok || base.source !== 'git-head' || base.dirty) {
      stale.push({ kind: 'baseline-uncommitted', scope: 'wiki', detail: base.reason || '编译基线未入库或与工作区不一致' })
    } else if (headCommit && base.commit && base.commit !== headCommit) {
      stale.push({
        kind: 'baseline-behind-head', scope: 'wiki',
        detail: `既有基线 ${base.commit.slice(0, 12)} 落后 HEAD ${headCommit.slice(0, 12)}（本轮编译正是为了消化它）`,
      })
    }
  }

  // 只有「基线未入库」这一条陈旧会阻止推进：把工作区的未提交状态记成已消化是不可逆的。
  // 但 allowLateChanges（推进到已提交的起点 inputCommit）本来就是为了把未入库/落后的基线对齐到已提交点，
  // 此时基线 dirty 或落后不构成未提交源码被吞，放行推进反而能消除脏基线。
  const blockingStale = allowLateChanges ? [] : stale.filter((s) => s.kind === 'baseline-uncommitted')
  const ok = defects.length === 0 && blockingStale.length === 0
  return { ok, headCommit, artifactCommit: art, defects, stale, writable: true, consumedInput, lateChanges }
}

// ── 文章渲染（格式翻译，不改正文） ────────────────────────────────────────

function oneLine(s) {
  return String(s ?? '').replace(/[\r\n]+/g, ' ').trim()
}

// YAML 标量的安全序列化。
//
// 为什么必须做：`cw` 用 serde_yaml 解析 frontmatter（vendor/codewiki 的 `parse_frontmatter`）。
// 真实的 FSoft 页标题里确实会出现这些字符——`# Core Engine (src/core/engine.py)`、
// `Support: batch & stream`、带反斜杠的 Windows 路径。plain scalar 一旦含 `: `（冒号+空格）
// 或 ` #`，serde_yaml 会把整行解析成「键 + 嵌套映射」或截断成注释，parse_frontmatter 直接
// 判坏头、整篇文章被判不合法（cw index 里缺这篇）——而这是我们合成的头，不是模型写的，
// 我们没有理由让它成为唯一不可修的一类失败。
//
// 做法：只在**确实不安全**时才加双引号。JSON 字符串字面量是合法 YAML 双引号标量
// （YAML 1.2 是 JSON 的超集），所以 `JSON.stringify` 就是正确转义——不用自己造转义表。
// 安全形态保持裸值，是为了与既有文章的 frontmatter 观感一致（`title: change_set`）。
const YAML_UNSAFE_HEAD = /^[-?:,[\]{}#&*!|>'"%@`~]/
// serde_yaml 会把裸值按类型解析（YAML 1.1/1.2 的隐式类型），这些值裸写会变成非字符串。
const YAML_RESERVED = new Set(['true', 'false', 'yes', 'no', 'on', 'off', 'null', '~', ''])
const YAML_NUMBER = /^[-+]?(\d[\d_]*(\.\d*)?|\.\d+)([eE][-+]?\d+)?$/

export function yamlScalar(value) {
  const s = String(value ?? '')
  // 控制字符无法用双引号以外的形式表达，JSON.stringify 会转成 \u0001 —— serde_yaml 认。
  const hasControl = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(s)
  const plainUnsafe =
    s.trim() !== s                    // 首尾空格会被 YAML 吃掉
    || hasControl
    || s.includes('\n') || s.includes('\r')
    // 反斜杠一律引号化：YAML plain scalar 里反斜杠不转义，但本仓库真实出现这种形态
    // （Windows 路径、'src\core\engine.py'）。裸写与双引号写法看起来
    // 一模一样，语义差别却要靠读者记住「plain 里反斜杠不转义」——这种一眼分不出的值
    // 不值得省两个引号。引号化后有唯一确定的 JSON 语义，可被逐字反解验证。
    || s.includes('\\')
    || s.includes(': ') || s.endsWith(':')
    || s.includes(' #') || s.startsWith('#')
    || YAML_UNSAFE_HEAD.test(s)
    || YAML_RESERVED.has(s.toLowerCase())
    || YAML_NUMBER.test(s)
  return plainUnsafe ? JSON.stringify(s) : s
}

// 从正文提取 H1 文本作为 frontmatter title（提不到就用模块名）。
export function titleOf(bodyText, fallback) {
  for (const line of String(bodyText ?? '').split(/\r?\n/)) {
    const m = line.match(/^#\s+(.+?)\s*$/)
    if (m) return oneLine(m[1])
  }
  return oneLine(fallback)
}

/**
 * 跨页链接重写：把正文里指向**引擎原始页名**的链接换成落地后的 wiki 路径。
 *
 * 为什么必须做：引擎产物页名是 agent_runtime.md，落地时按 slug 规则改名成
 * agent-runtime.md，而正文里的跨页链接仍写着原名。不改写的话，wiki 里每一条
 * 跨页链接点开都是 404 —— 真机测得本仓 420 条内部链接有 412 条失效。
 *
 * 只改「路径」，不动正文措辞：非 .md 链接（源码引用）与外链一律原样保留。
 * pageMap 为空时整篇原样返回，保证「没有映射时正文一字不动」这条不变量。
 *
 * @param {string} text 正文
 * @param {Map<string,string>|null} pageMap 原始页名 → 落地 wiki 相对路径
 * @param {string} articleWikiPath 当前文章落地后的 wiki 相对路径（算相对地址用）
 * @param {string} sourcePath 本篇的引擎源页路径（算解析基准用）
 * @param {object} [o]
 * @param {boolean} [o.dropUnresolved=false] 未命中的 .md 链接改成纯文字
 * @returns {string}
 */
export function rewritePageLinks(text, pageMap, articleWikiPath, sourcePath = '', { dropUnresolved = false } = {}) {
  const src = String(text ?? '')
  if (!(pageMap instanceof Map) || pageMap.size === 0) return src
  const baseDir = posix(path.posix.dirname(String(articleWikiPath ?? '')))
  // 链接的**解析基准**是引擎源页所在目录，不是落地目录：层级布局下正文写
  // `x_sibling.md`（同目录兄弟）与 `../parent.md`（父级），而落地时页被拍平到
  // .codewiki/modules/ 单层（mapping.js 的 moduleSlug）。按落地目录解析，pageMap
  // 一条都命不中，整篇跨页链接全成死链（真机 Wxxy-CampusLogin 25 条）。
  const sourceDir = posix(path.posix.dirname(String(sourcePath ?? '')))
  // 只在「非代码」区域改写：正文里演示链接写法时用的是行内代码或围栏块，那是语法
  // 示例，改成真实路径反而破坏文档想表达的意思。stripCode 做等长替换，偏移与原文一致。
  const masked = stripCode(src)
  const edits = []
  // 扫描规则来自 wiki-links.js：门、校对、article-contract 共用同一份。分叉的后果是
  // 「门判它是死链、改写器却认不出这条链接」，两边的结论对不上却没人发现。
  for (const m of scanPageLinks(masked)) {
    const { whole, label, anchor: anchorPart } = m
    if (isExternalTarget(m.target)) continue
    const stripped = String(m.target).replace(/^\.\//, '')
    // 先按引擎源目录解析相对路径，再退回「原样名字」——扁平布局（LAYOUT_FLAT）
    // 的链接本来就是根级同名，两种写法都必须能命中。
    const resolved = sourceDir && sourceDir !== '.'
      ? path.posix.normalize(path.posix.join(sourceDir, stripped))
      : stripped
    const landed = pageMap.get(resolved) ?? pageMap.get(stripped)
    if (!landed) {
      // 引擎编造了树中不存在的页名（真机 job-mw0mnr7q-4 的 settings-panel/catalog-ui）。
      // 这种链接落进 wiki 就是点开 404，产品层面必须修掉；但「引擎编造」这个事实
      // 仍由 output.js 的 dead-link 上报，不在渲染期静默丢弃。这里只把语法降级成
      // 纯文字，保留作者写下的链接文字。
      if (dropUnresolved) edits.push({ at: m.index, len: whole.length, text: label })
      continue
    }
    const rel = posix(path.posix.relative(baseDir || '.', landed))
    // 同目录（无斜杠）直接写文件名，与引擎原文风格一致；跨目录补 ./，避免看错层级。
    const href = rel.includes('/') && !rel.startsWith('.') ? './' + rel : rel
    // 命中的链接只替换 `](href)` 这一段：`[文字]` 原样保留，正文措辞一字不动。
    const tail = whole.length - label.length - 1
    edits.push({ at: m.index + label.length + 1, len: tail, text: '](' + href + (anchorPart || '') + ')' })
  }
  // 倒序应用：偏移基于原文，从后往前替换不会互相干扰
  let out = src
  for (let i = edits.length - 1; i >= 0; i -= 1) {
    const e = edits[i]
    out = out.slice(0, e.at) + e.text + out.slice(e.at + e.len)
  }
  return out
}
/**
 * 把映射出的一篇文章渲染成 wiki 文章的**完整文本**：合成的 frontmatter + FSoft 原文。
 *
 * 三条硬约束（都在测试里钉死）：
 *   1. **正文一字不动**。不删 H1、不改标题、不重写链接、不补章节。产物规范化只处理
 *      格式与路径（计划明文），正文一旦被本层改写，「模型写了什么」就无法逐字复核。
 *      H1 与 frontmatter title 重复是纯观感问题，由消费方决定，不在这里裁剪内容。
 *   2. **frontmatter 只填有证据的字段**。source_files 原样来自映射（空就是空），
 *      绝不按目录名猜；type 由映射给；tags 空列表（允许）。
 *   3. **可回溯**。`fsoft_page` 记住这篇的正文来自 FSoft 原始树的哪个文件，
 *      于是「wiki 里的这篇 ≠ 引擎产出的那篇」永远可以逐字比对。
 *
 * @param {object} o
 * @param {object} o.article  mapping 产出的一篇 {wikiPath, type, moduleName, sourceFiles, source}
 * @param {string} o.body     FSoft 原文
 * @returns {string}
 */
export function renderArticle({ article, body, pageMap = null } = {}) {
  const a = article ?? {}
  // 正文只做两类规范化：剥 BOM、把跨页链接改成落地路径。措辞与结构一律不动。
  const raw = String(body ?? '').replace(/^\uFEFF/, '')
  // 指向不存在页面的链接必须降级成纯文字：写进 wiki 的每一条这种链接都是死链，
  // 而它在渲染期是可判定的（pageMap 就是「本次真的会落地」的全集）。引擎编造页名
  // 这件事本身仍由 output.js 的 dead-link 如实上报，不在这里静默吞掉。
  const text = rewritePageLinks(raw, pageMap, a.wikiPath ?? '', a.source ?? '', { dropUnresolved: true })
  const title = titleOf(text, a.moduleName ?? a.source ?? 'untitled')
  const type = String(a.type ?? 'module')
  const sources = Array.isArray(a.sourceFiles) ? a.sourceFiles.map(posix).filter(Boolean) : []
  const lines = ['---', `title: ${yamlScalar(title)}`, `type: ${yamlScalar(type)}`]
  if (sources.length) {
    lines.push('source_files:')
    for (const s of sources) lines.push(`  - ${yamlScalar(s)}`)
  } else {
    // 空列表要显式写出来：省略这个字段会让 downstream 以为「没声明」而不是「声明为空」。
    lines.push('source_files: []')
  }
  // 列表形态与 `[a, b]` 形态都要能过 serde_yaml；用空列表最不易出错。
  lines.push('tags: []')
  lines.push('generated_by: fsoft-native')
  if (a.source) lines.push(`fsoft_page: ${yamlScalar(posix(a.source))}`)
  // 结束标记后**不插空行**：parseFrontmatter 会把空行算进 body，于是「正文一字不动」
  // 就变成「正文 = 原文，但前面多一个换行」——逐字比对永远对不上，而这条正是
  // 「wiki 里这篇 = 引擎产出的那篇」唯一可验证的形式。frontmatter 紧接正文是合法
  // markdown（Jekyll/Hugo 同样接受，serde_yaml 的 parse_frontmatter 也按行切）。
  lines.push('---')
  return `${lines.join('\n')}\n${text}`
}

// 渲染后的逐篇检查：先走 article-contract（复用，不重写），再补两条原生通道专属判据。
//   · 原生页必须有**至少一个非空二级标题**——FSoft 的正文结构是它自己的章节体系，
//     一篇通篇没有 ## 的页在 wiki 里读起来就是一坨段落（真实产物里不会出现，但
//     引擎的降级/截断路径可能产出来）。
function checkRendered({ content, article, cwd, fsoftPage, allowedLinks = null }) {
  const issues = inspectArticle(content, {
    ...NATIVE_ARTICLE_OPTS,
    cwd: cwd ?? null,
    articlePath: posix(article.wikiPath),
    expectedType: article.type,
    // 死链由 output.js 的 dead-link 判（docs 内相对路径）；这里带「落地后」的页路径，
    // 让契约层的链接检查认得 slug 之后的真实文件名，而不是引擎的原始页名。
    allowedLinks,
  })
  const extra = []
  // 判「有没有正文」必须剥掉我们**自己合成**的 frontmatter 再算：bodyLength 只跳过第一个
  // 标题行，直接喂全文会把 8 行 frontmatter 当成正文，于是 `# Web` 这种只有标题的空壳页
  // bodyLength 反而 ≈ 100，永远判不出空。而 inspectArticle 的 empty-body 判的是
  // `body.trim()`，H1 在就非空 —— 两条路都放过空壳页。这里用剥头后的正文兜住。
  const fm = parseFrontmatter(content)
  const pageBody = fm.fields ? fm.body : content
  if (bodyLength(pageBody) === 0) {
    const detail = fm.fields ? '渲染后的文章除标题外没有正文' : '渲染后的文章没有正文'
    extra.push({ kind: 'empty-body', severity: 'error', detail })
  }
  return { issues: [...issues, ...extra], fsoftPage }
}

// ── 主入口 ────────────────────────────────────────────────────────────────

/**
 * 对一批原生产物做采用裁决。纯组合：读产物（output.js）→ 渲染 → 契约 → 基线。
 *
 * @param {object} o
 * @param {string} o.docsDir            引擎产出的 docs 目录
 * @param {string} [o.repoRoot]         仓库根（source_files 存在性、git 基线判定用）
 * @param {object} [o.componentFiles]   组件 id → 仓库相对文件（source_files 的唯一证据）
 * @param {string} [o.overviewName]     overview 页文件名
 * @param {object} [o.baseline]         readCommittedBaseline 的结果（不给则现读）
 * @param {boolean} [o.requireCommittedInput=true] 是否要求产物对应干净的已提交 HEAD
 * @param {string|null} [o.consumedInputCommit=null] 本轮合成的工作区快照 commit（产物对它的即为「对得上」）
 * @param {string|null} [o.inputCommit=null]        本轮编译开始时的 HEAD（编译期间 HEAD 仅因 wiki 提交前进时用于源码等价判定）
 * @param {boolean} [o.includeContent=true]        是否在返回值里带上渲染后的正文
 * @returns {object} GateReport（可 JSON 序列化）
 */
export function gateNativeOutput({
  docsDir,
  repoRoot = null,
  componentFiles = {},
  overviewName = 'overview.md',
  baseline = null,
  requireCommittedInput = true,
  consumedInputCommit = null,
  inputCommit = null,
  allowLateChanges = false,
  includeContent = true,
} = {}) {
  const root = repoRoot ? String(repoRoot) : null
  const validation = validateOutput({ docsDir, repoRoot: root ?? undefined, componentFiles, overviewName })
  const { collected, mapped } = validation

  const defects = []
  const degradations = []
  const pushDefect = (kind, detail, extra = {}) => {
    if (!DEFECT_SET.has(kind)) throw new Error(`gateNativeOutput: 未登记的 defect 类别 ${kind}`)
    defects.push({ kind, scope: 'product', detail, ...extra })
  }
  const pushDegradation = (kind, detail, extra = {}) => {
    if (!DEGRADATION_SET.has(kind)) throw new Error(`gateNativeOutput: 未登记的 degradation 类别 ${kind}`)
    degradations.push({ kind, scope: 'product', detail, ...extra })
  }

  // 1) 产物自洽 → defect / degradation 分流。
  //    empty-module-tree 在 output.js 里是 problem，但它的性质是「证据缺失」而不是
  //    「产物坏了」：whole-repository 模式下 FSoft 本来就把 module_tree 留成 {}。
  //    所以映射成 degradation —— 页照写，但增量归属不可用，基线不得推进。
  for (const p of validation.problems) {
    if (p.kind === 'empty-module-tree') {
      pushDegradation('empty-module-tree', p.detail, { source: p.source })
      continue
    }
    if (p.kind === 'article-missing') {
      pushDefect('article-missing', p.detail, { source: p.source })
      continue
    }
    if (p.kind === 'unmapped-page') {
      pushDefect('unmapped-page', p.detail, { source: p.source })
      continue
    }
    if (DEFECT_SET.has(p.kind)) {
      pushDefect(p.kind, p.detail, { source: p.source, target: p.target })
      continue
    }
    // 未来 output.js 新增类别时不许静默吞掉：当成 defect 报出来，逼这里补映射。
    pushDefect('article-contract', `未映射的产物问题 ${p.kind}：${p.detail}`, { source: p.source })
  }

  // 2) 入口：没有 overview 就没有 CodeWiki.md，整批不可入库。
  const entry = mapped.entry
    ? { source: posix(mapped.entry.source), path: WIKI_ENTRY, ok: true }
    : null
  let entryContent = null
  if (entry) {
    try {
      entryContent = fs.readFileSync(path.join(String(docsDir ?? ''), entry.source), 'utf8')
    } catch (err) {
      entry.ok = false
      pushDefect('entry-missing', `入口页 ${entry.source} 不可读：${err.code ?? err.message}`)
    }
    if (entryContent !== null) {
      if (bodyLength(entryContent) === 0) {
        entry.ok = false
        pushDefect('empty-body', `入口页 ${entry.source} 除标题外没有正文`, { source: entry.source })
      }
      const fences = fencesBalanced(entryContent)
      if (!fences.balanced) {
        entry.ok = false
        pushDefect('article-contract', `入口页 ${entry.source} 代码围栏未闭合（${fences.count} 个围栏标记）`, { source: entry.source })
      }
    }
  }

  // 3) 逐篇渲染 + 契约
  //
  // 跨页链接必须按**落地后**的页名重写：引擎原文写的是 agent_runtime.md，落地时被
  // slug 成 agent-runtime.md。不重写就是「每一条跨页链接点开 404」——真机实测本仓
  // 420 条内部链接有 412 条失效。pageMap 由映射结果构造，根页统一指向 CodeWiki.md。
  const pageMap = new Map()
  for (const a of mapped.articles) {
    const from = posix(a.source)
    const to = posix(a.wikiPath)
    if (from && to) pageMap.set(from, to)
  }
  if (entry?.source && entry?.wikiPath) pageMap.set(posix(entry.source), posix(entry.wikiPath))
  // 上游把入口页叫 README.md / overview.md，本 wiki 入口是 CodeWiki.md：正文里写
  // ./README.md 指的是根页（真机 testing_fixtures.md 就这样引用父模块），必须一并改写到
  // 入口，否则渲染后它会变成 modules/README.md 这个不存在的路径。
  for (const alias of ['README.md', 'overview.md']) {
    if (!pageMap.has(alias)) pageMap.set(alias, WIKI_ENTRY)
  }
  // 引擎给页的命名与正文写法有两处固定分歧（模块名带扩展名、子模块页加父前缀），
  // 见 output.js 的 pageAliases。这里把同一张别名表合进 pageMap，否则这些链接会被
  // 原样保留成死链——真机 dsh-git-worktree 一轮 29 条 dead-link 里有 19 条属于此类。
  for (const [alias, real] of pageAliases(collected.pages)) {
    const landed = pageMap.get(posix(real))
    if (landed && !pageMap.has(alias)) pageMap.set(alias, landed)
  }
  // 契约层只需要「允许的目标集合」：落地路径 + 根页入口名
  const allowedLinks = [...new Set([...pageMap.values(), WIKI_ENTRY])]
  const rendered = []
  const articles = []
  for (const a of mapped.articles) {
    const wikiPath = posix(a.wikiPath)
    let body = ''
    try {
      body = fs.readFileSync(path.join(String(docsDir ?? ''), posix(a.source)), 'utf8')
    } catch (err) {
      pushDefect('empty-body', `${a.source} 不可读：${err.code ?? err.message}`, { source: a.source })
      articles.push({ source: posix(a.source), wikiPath, type: a.type, action: 'skip', defects: 1, degradations: 0 })
      continue
    }
    // 围栏不成对是正文层的结构缺陷，先修再渲染（依据见 lib/article-repair.js 的 repairFences）。
    // 不修的代价是整页 action='skip'：本轮 outcome 变 partial、baselineEligible 变 false、
    // 基线不推进，下一轮从同一旧基线重算变化集，同一批文件全部重写一遍。
    let fenceRepair = null
    if (!fencesBalanced(body).balanced) {
      const fixed = repairFences(body)
      if (fixed.changed && fencesBalanced(fixed.body).balanced) {
        body = fixed.body
        fenceRepair = fixed.reasons
      }
    }
    const content = renderArticle({ article: a, body, pageMap })
    const { issues } = checkRendered({
      content, article: a, cwd: root, fsoftPage: posix(a.source), allowedLinks,
    })
    const pageDefects = []
    const pageDegradations = []
    for (const issue of issues) {
      const severity = issue.severity ?? 'error'
      if (severity === 'error') pageDefects.push(issue)
      else pageDegradations.push(issue)
    }
    for (const d of pageDefects) {
      pushDefect('article-contract', `${wikiPath}：${d.detail}`, { source: posix(a.source), target: wikiPath, issue: d.kind })
    }
    for (const d of pageDegradations) {
      // article-contract 的 warning 级（缺章节/空章节）在这里是「原生通道未要求该章节」，
      // 但既然它报了，就是该通道的正文有结构缺口 —— 记成 degradation 而不是丢掉。
      pushDegradation(DEGRADATION_SET.has(d.kind) ? d.kind : 'missing-section', `${wikiPath}：${d.detail}`, {
        source: posix(a.source), target: wikiPath, issue: d.kind,
      })
    }
    // 4) 空 source_files：证据降级（页照写，增量归属不可用）
    if (!Array.isArray(a.sourceFiles) || a.sourceFiles.length === 0) {
      pushDegradation('no-source-evidence',
        `${wikiPath} 的 source_files 为空（${a.attribution === 'unattributed' ? 'whole-repository 模式无归属证据' : '组件无文件级映射'}）：文章可用，但该页的增量归属不可用`,
        { source: posix(a.source), target: wikiPath })
    }
    articles.push({
      source: posix(a.source),
      wikiPath,
      type: a.type,
      pageKind: a.pageKind ?? null,
      moduleName: a.moduleName ?? null,
      sourceFiles: Array.isArray(a.sourceFiles) ? a.sourceFiles.slice() : [],
      attribution: a.attribution ?? null,
      action: pageDefects.length ? 'skip' : 'write',
      defects: pageDefects.length,
      degradations: pageDegradations.length,
      // 正文结构缺陷的就地修复记录（本轮修了什么）。不是缺陷计数，不进 blockers。
      repaired: fenceRepair,
    })
    // rendered 收全部页的渲染结果，带缺陷计数。
    //
    // 早先这里只收 pageDefects 为空、action==='write' 的页，落地器因此永远看不见
    // 「有缺陷的旧落地页」——渲染规则改了，这些页在库里继续是旧样子，no_change 轮
    // 下一轮又短路回去。真机 dsh-hindsight-on-demand 的 363 条死链里多数挂在缺陷页上。
    // 写不写由落地器按轮次决定：正常轮只写 defects===0 的页（坏页跳过），
    // 规范化轮全写（职责是让库与当前渲染规则对齐，坏页仍由门如实上报）。
    if (includeContent) rendered.push({ source: posix(a.source), wikiPath, type: a.type, content, defects: pageDefects.length })
  }

  // 5) 基线
  const treeCommit = collected.json.metadata?.generation_info?.commit_id ?? null
  const baselineReport = assessBaseline({
    repoRoot: root, artifactCommit: treeCommit, baseline, requireCommittedInput, consumedInputCommit, inputCommit, allowLateChanges,
  })
  defects.push(...baselineReport.defects)
  const stale = baselineReport.stale

  // 6) 终态合成（严格：三类皆空才 done）
  const writable = Boolean(entry && entry.ok)
  const blocking = [
    ...defects.map((d) => ({ kind: d.kind, scope: d.scope, detail: d.detail, source: d.source, target: d.target })),
    ...degradations.map((d) => ({ kind: d.kind, scope: d.scope, detail: d.detail, source: d.source, target: d.target })),
    ...(allowLateChanges ? [] : stale.filter((s) => s.kind === 'baseline-uncommitted').map((s) => ({ kind: s.kind, scope: s.scope, detail: s.detail }))),
  ]

  let outcome
  if (!writable) outcome = 'failed'
  else if (blocking.length) outcome = 'partial'
  else outcome = 'done'

  // 基线许可（baselineEligible）只有一种来源：本轮三类问题**全空**（outcome=done）。
  // 0.16.1 曾允许 partial 也许可推进，用来打破「永远 partial ⇒ 基线永不推进 ⇒ 下一轮
  // 又重复消费」的死循环；但那条例外把「没消化完」直接记成已消化，且与落地器的
  // 「partial 不推基线」互相矛盾（门说可推、落地器照写、终态却报 partial）。
  // 死循环的正确解法是让**首次编译**能走成 done（空骨架不算未入库基线），
  // 而不是让 partial 偷偷推进。
  const baselineEligible = outcome === 'done'
  return {
    version: GATE_VERSION,
    ok: outcome === 'done',
    outcome,
    writable,
    baselineEligible,
    // 兼容字段：老调用方/旧 job 记录只认这个名字，语义与 baselineEligible 完全一致。
    canAdvanceBaseline: baselineEligible,
    entry,
    articles,
    rendered,
    defects,
    degradations,
    stale,
    blockers: blocking,
    counts: {
      pages: collected.pages.length,
      articles: mapped.articles.length,
      writable: articles.filter((a) => a.action === 'write').length,
      skipped: articles.filter((a) => a.action === 'skip').length,
      unmapped: mapped.unmapped.length,
      defects: defects.length,
      degradations: degradations.length,
      stale: stale.length,
    },
    baseline: {
      headCommit: baselineReport.headCommit,
      artifactCommit: baselineReport.artifactCommit,
      source: baseline?.source ?? (root ? readCommittedBaseline({ repoRoot: root }).source : 'absent'),
      // 本轮吞下的未提交改动（快照 commit + 路径清单）。为空即「工作区本来就是干净的」。
      // 上层据此落一条 note，让「脏工作区也能推基线」这件事在任务记录里可见。
      consumedInput: baselineReport.consumedInput,
      lateChanges: baselineReport.lateChanges ?? [],
    },
  }
}

// 供上层写 update-record 用：把 gate 的 blockers 翻成 contract.js 的 BLOCKER_KINDS。
// 一一对应不了的一律归 'quality-gate'（宁可粗也不能漏），并保留原 kind 在 detail 里。
const TO_CONTRACT_KIND = {
  'entry-missing': 'article-missing',
  'article-missing': 'article-missing',
  'empty-body': 'quality-gate',
  'dead-link': 'quality-gate',
  'source-missing': 'quality-gate',
  'article-contract': 'quality-gate',
  'unmapped-page': 'unmapped-page',
  'missing-docs-dir': 'engine-error',
  'bad-json': 'engine-error',
  'commit-mismatch': 'quality-gate',
  'uncommitted-input': 'quality-gate',
  'empty-module-tree': 'quality-gate',
  'no-source-evidence': 'quality-gate',
  'baseline-uncommitted': 'baseline-failed',
}

export function toContractBlockers(report) {
  return (report?.blockers ?? []).map((b) => ({
    kind: TO_CONTRACT_KIND[b.kind] ?? 'quality-gate',
    detail: `[${b.kind}/${b.scope}] ${b.detail}`.slice(0, 2000),
    ...(b.source ? { source: b.source } : {}),
    ...(b.target ? { target: b.target } : {}),
  }))
}

/**
 * 把 gate 的结论翻成 update-record 的 `qualityIssues`（judgeOutcome 的输入之一）。
 *
 * 为什么必须有这一条：`judgeOutcome` 只按「计划内文章写成了没有」判 done——一篇
 * **可写但 source_files 为空**的页在它眼里就是「成功」，于是 outcome 会被判成 done
 * 并推进基线。而空 source_files 正是「增量归属不可用」的证据降级，推进基线等于
 * 把一份归属不明的产物记成「已消化」。gate 已经把它算成 blocking，但阶段 4 接线时
 * 走的是 judgeOutcome 那条路，所以这里必须显式喂进去——两条判定路径不能一个严一个松。
 *
 * @param {object} report gateNativeOutput 的返回值
 * @returns {Array<{name:string|null, issue:string}>}
 */
export function toQualityIssues(report) {
  const out = []
  for (const d of report?.degradations ?? []) {
    out.push({ name: d.target ?? null, issue: `[${d.kind}] ${d.detail}`.slice(0, 300) })
  }
  for (const d of report?.defects ?? []) {
    out.push({ name: d.target ?? null, issue: `[${d.kind}] ${d.detail}`.slice(0, 300) })
  }
  for (const s of report?.stale ?? []) {
    // 只有「基线未入库」这一条属于阻塞；其余陈旧（基线落后 HEAD）正是本轮要消化的对象，
    // 混进去会让每次增量都落 partial，等于把诚实终态退化成永远不完整。
    if (s.kind === 'baseline-uncommitted') out.push({ name: null, issue: `[${s.kind}] ${s.detail}`.slice(0, 300) })
  }
  return out
}
