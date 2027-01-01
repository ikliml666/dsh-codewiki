// 自动更新「顽固 partial」防死循环守卫（纯函数，独立可测）。

export const DEFAULT_PARTIAL_PAUSE_STREAK = 3

export function configFingerprintOf(c) {
  return JSON.stringify([
    String(c?.batchProvider ?? ''),
    String(c?.batchModel ?? ''),
    String(c?.requestLimit ?? ''),
    String(c?.updateRung ?? ''),
  ])
}

/**
 * 暂停判定只比对编译基线 baseCommit（_meta.yaml last_compiled_commit），不用 git HEAD：
 * partial 轮也会 git commit wiki 产物让 HEAD 每轮前移，拿 HEAD 比对守卫永远不触发。
 */
export function evaluateAutoUpdatePause({ cwd, jobs = [], curBaseCommit = '', configFp = '', maxStreak = DEFAULT_PARTIAL_PAUSE_STREAK, sourceDirty = false }) {
  const list = (Array.isArray(jobs) ? jobs : [])
    .filter((j) => j && String(j.cwd || '') === String(cwd))
    .slice()
    .sort((a, b) => String(a.createdAt || a.finishedAt || '').localeCompare(String(b.createdAt || b.finishedAt || '')))

  // 用户取消（cancelled）既不是成功消化，也不是模型/源码导致的 partial：
  // 跳过它往前数，避免每次手动取消一次就清零连续 partial 计数导致下轮又立刻重跑。
  const isBlockingTerminal = (st) => st !== 'cancelled' && st !== 'queued' && st !== 'articles'
    && st !== 'prepare' && st !== 'running' && st !== 'submitting' && st !== ''

  let streak = 0
  let oldestPartial = null
  for (let i = list.length - 1; i >= 0; i--) {
    const st = String(list[i].stage || list[i].outcome || '')
    if (st === 'partial') {
      streak++
      oldestPartial = list[i]
      continue
    }
    if (!isBlockingTerminal(st)) continue
    break
  }

  // 工作区脏（uncommitted-input）导致的 partial：源码没提交，基线永远推不上去，
  // 只要工作区还没干净就立即暂停自动更新，不等满 3 轮白烧编译预算。
  const lastPartialJob = [...list].reverse().find((j) => String(j?.stage || j?.outcome || '') === 'partial')
  const lastPartialUncommitted = Boolean(lastPartialJob && (lastPartialJob.blockers || []).some((b) =>
    String(b?.detail || '').includes('uncommitted-input') || String(b?.kind || '') === 'uncommitted-input'))
  if (lastPartialUncommitted && sourceDirty) {
    return {
      paused: true,
      streak: Math.max(streak, 1),
      reason: '上一轮增量因源码未提交（uncommitted-input）未能推进编译基线，当前工作区仍有未提交源码改动；自动更新已暂停本仓库以免重复全量/增量重跑，提交或 stash 这些源码改动后自动恢复',
    }
  }

  if (streak < maxStreak) return { paused: false, streak, reason: '' }

  let lastPartial = oldestPartial
  for (let i = list.length - 1; i >= 0; i--) {
    if (String(list[i].stage || list[i].outcome || '') === 'partial') {
      lastPartial = list[i]
      break
    }
  }

  const latestBase = String(lastPartial?.changeSet?.baseCommit || oldestPartial?.changeSet?.baseCommit || '')
  const curBase = String(curBaseCommit || '')
  if (curBase && latestBase && curBase !== latestBase) {
    return { paused: false, streak, reason: `编译基线已变化（${latestBase.slice(0, 7)} → ${curBase.slice(0, 7)}），自动恢复增量编译` }
  }
  const segStart = list.indexOf(oldestPartial)
  for (let i = segStart; i < list.length; i++) {
    const st = String(list[i].stage || list[i].outcome || '')
    if (!st || st === 'partial' || st === 'cancelled' || st === 'queued' || st === 'running' || st === 'articles' || st === 'prepare' || st === 'submitting') continue
    return { paused: false, streak, reason: '中间已有新的非 partial 终态任务，自动恢复增量编译' }
  }

  const latestConfig = String(lastPartial?.configFingerprint || '')
  if (configFp && latestConfig !== configFp) {
    return { paused: false, streak, reason: '编译模型或请求上限配置已变化，自动恢复增量编译' }
  }
  return {
    paused: true,
    streak,
    reason: `连续 ${streak} 轮增量均为部分完成（partial，编译基线未推进），自动更新已暂停本仓库以免重复重写同一批文章；推进编译基线、提交新代码触发基线推进、调整编译模型/请求上限或手动点编译后会自动恢复`,
  }
}
