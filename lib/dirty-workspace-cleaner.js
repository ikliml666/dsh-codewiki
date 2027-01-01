import path from 'node:path'
import fs from 'node:fs'

export const DIRTY_TASK_MARKER = '[CodeWiki-Dirty-Clean]'
export const DEFAULT_DIRTY_CLEANER_MODEL = 'workbuddy/hy4.1-flash'

export function parseProviderModel(raw, fallback = DEFAULT_DIRTY_CLEANER_MODEL) {
  const s = String(raw || '').trim()
  const slash = s.indexOf('/')
  if (slash > 0 && slash < s.length - 1) {
    return { provider: s.slice(0, slash).trim(), model: s.slice(slash + 1).trim() }
  }
  const fb = String(fallback || DEFAULT_DIRTY_CLEANER_MODEL)
  const fSlash = fb.indexOf('/')
  return { provider: fb.slice(0, fSlash).trim(), model: fb.slice(fSlash + 1).trim() }
}

function normCwd(p) {
  const s = String(p || '').trim()
  if (!s) return ''
  try { return path.resolve(s).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() } catch { return s.replace(/\\/g, '/').toLowerCase() }
}

export function buildDirtyCleanerTitle(cwd) {
  const base = path.basename(String(cwd || '').replace(/[\\/]+$/, '')) || String(cwd || '')
  return `${DIRTY_TASK_MARKER} 脏工作区提交清理 ${base}`
}

export function buildDirtyCleanerPrompt(cwd) {
  return [
    `${DIRTY_TASK_MARKER} 目标仓库：${cwd}`,
    `你是 CodeWiki 脏工作区清理会话，只在目录 ${cwd} 下处理未提交的源码改动，让该仓库恢复可自动编译状态。`,
    '严格按以下规则执行：',
    '1. 先用 `git status --short` 和 `git diff --stat` 查看未提交的源码改动。',
    `2. 绝不 add、commit、stash 或 checkout 任何 .codewiki/ 或 CodeWiki.md 路径；也绝不运行 codewiki_generate、codewiki_update、cw 或任何 CodeWiki 编译命令。`,
    '3. 排除 .codewiki/ 与 CodeWiki.md 后，若工作区已经没有任何未提交改动（含未跟踪源码文件），什么都不做，直接回复一句「工作区已干净，无需处理」并结束，不做任何 git 提交。',
    '4. 若有未提交源码改动：先快速阅读 diff 判断改动是否自洽；当前可能有其他 agent 正在改文件，因此：',
    '   - 只 git add 具体的文件路径（按逻辑分组提交），绝不用 git add -A / git add .；',
    '   - 不要改动或覆盖你未写完的陌生文件，但若文件处于明显改到一半无法单独编译的状态，把它与关联改动一起作为 wip 提交以便后续续接；',
    '   - 提交信息用简短 conventional commit（如 `chore(wip): checkpoint source changes` 或按内容概括），不要 push、不要切分支、不要 reset/rebase。',
    '5. 完成后再次运行 `git status --short -- . ":!.codewiki" ":!CodeWiki.md"` 确认源码区已干净，回复一行提交摘要即可结束。',
  ].join('\n')
}

/**
 * 同步脏仓库清理定时任务（每次投递由宿主原生新建会话并 target.create.cwd 落到对应工作区）。
 * - 每个脏仓库最多一条本插件管理的 active 任务（按 prompt 里的「目标仓库：<cwd>」幂等匹配）
 * - 已不脏的仓库对应任务暂停（active:false），再次变脏时恢复（active:true）
 */
export async function syncDirtyCleanerTasks({
  schedule, candidateCwds = [], isDirty, intervalMinutes = 30, isExcluded = () => false, log = () => {},
}) {
  const result = { created: 0, resumed: 0, paused: 0, skipped: 0 }
  if (!schedule || typeof schedule.list !== 'function' || typeof schedule.create !== 'function') return result
  let items = []
  try {
    const res = await schedule.list({ limit: 1000 })
    items = Array.isArray(res?.items) ? res.items : []
  } catch (err) {
    log(`schedule.list 失败：${err?.message || err}`)
    return result
  }

  const managedByCwd = new Map()
  for (const item of items) {
    const prompt = String(item?.prompt || item?.record?.prompt || '')
    const title = String(item?.title || item?.record?.title || '')
    if (!title.includes(DIRTY_TASK_MARKER) && !prompt.includes(DIRTY_TASK_MARKER)) continue
    const m = prompt.match(/目标仓库：([^\r\n]+)/)
    const cwd = normCwd(m ? m[1] : (item?.target?.create?.cwd || item?.target?.cwd || ''))
    if (!cwd) continue
    // 只保留 active 的；同仓库多余的 paused 项直接复用第一条，不重复新建
    if (!managedByCwd.has(cwd)) managedByCwd.set(cwd, item)
    else if (managedByCwd.get(cwd).status !== 'active' && item.status === 'active') managedByCwd.set(cwd, item)
  }

  const dirtyCwds = new Set()
  for (const raw of candidateCwds || []) {
    const cwd = String(raw || '').trim()
    if (!cwd || isExcluded(cwd)) continue
    let dirty = false
    try { dirty = Boolean(isDirty(cwd)) } catch { dirty = false }
    if (!dirty) continue
    dirtyCwds.add(normCwd(cwd))
    const existing = managedByCwd.get(normCwd(cwd))
    const everySeconds = Math.max(5, Number(intervalMinutes) || 30) * 60
    try {
      if (!existing) {
        await schedule.create({
          title: buildDirtyCleanerTitle(cwd),
          prompt: buildDirtyCleanerPrompt(cwd),
          timing: { kind: 'every', every_seconds: everySeconds },
          target: { kind: 'new', create: { cwd } },
        })
        result.created++
      } else if (existing.status !== 'active') {
        await schedule.edit({ id: existing.id, action: 'update', patch: { active: true, timing: { kind: 'every', every_seconds: everySeconds } } })
        result.resumed++
      } else {
        result.skipped++
      }
    } catch (err) {
      log(`仓库 ${cwd} 同步清理任务失败：${err?.message || err}`)
    }
  }

  for (const [cwdKey, item] of managedByCwd) {
    if (dirtyCwds.has(cwdKey)) continue
    if (item.status !== 'active') continue
    try {
      await schedule.edit({ id: item.id, action: 'update', patch: { active: false } })
      result.paused++
    } catch (err) {
      log(`暂停已干净仓库 ${cwdKey} 清理任务失败：${err?.message || err}`)
    }
  }
  return result
}

export function isGitRepoDir(cwd) {
  try { return fs.existsSync(path.join(cwd, '.git')) } catch { return false }
}
