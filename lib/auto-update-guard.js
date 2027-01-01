// 自动更新「顽固 partial」防死循环守卫（纯函数，独立可测）。
//
// 背景：上游增量基线（_meta.yaml 的 last_compiled_commit）只在整轮 done 才推进。
// 如果某几个大叶子固定撞 request_limit 或通道拒绝，仓库会一直 partial：产物照提交、
// 基线不动，自动更新每轮扫描又把同样 30 篇拉出来写一遍，无限烧 token。
//
// 规则：
// - 统计该仓库最近连续的 partial 轮（按时间顺序，遇 done/cancelled/failed 中断连续计数，
//   failed 由 429 接力或环境错误走各自逻辑，这里只盯「写完一部分但基线没推进」的 partial）；
// - 连续达到 maxStreak（默认 3）且暂停期间 HEAD 未变、编译配置未变 → 暂停自动提交；
// - 一旦仓库 HEAD 变了、batchModel / requestLimit 配置变了，或用户手动发起编译，立即解除。

export const DEFAULT_PARTIAL_PAUSE_STREAK = 3

export function repoHeadCommit(cwd, deps = {}) {
  try {
    const fn = deps.headCommit
    if (typeof fn === 'function') return String(fn(cwd) || '')
  } catch { /* 读不到 HEAD 时不据此放行 */ }
  return ''
}

export function configFingerprintOf(c) {
  return JSON.stringify([
    String(c?.batchProvider ?? ''),
    String(c?.batchModel ?? ''),
    String(c?.requestLimit ?? ''),
    String(c?.updateRung ?? ''),
  ])
}

/**
 * @param {object} o
 * @param {string} o.cwd
 * @param {Array} o.jobs 该仓库最近的历史任务（新在前或旧在前均可，函数内按 createdAt/startedAt 排）
 * @param {string} o.head 当前仓库 HEAD
 * @param {string} o.configFp 当前模型/预算配置指纹
 * @param {number} o.maxStreak 连续多少轮 partial 触发暂停
 */
export function evaluateAutoUpdatePause({ cwd, jobs = [], head = '', configFp = '', maxStreak = DEFAULT_PARTIAL_PAUSE_STREAK }) {
  const list = (Array.isArray(jobs) ? jobs : [])
    .filter((j) => j && String(j.cwd || '') === String(cwd))
    .slice()
    .sort((a, b) => String(a.createdAt || a.finishedAt || '').localeCompare(String(b.createdAt || b.finishedAt || '')))

  let streak = 0
  for (let i = list.length - 1; i >= 0; i--) {
    const st = String(list[i].stage || list[i].outcome || '')
    if (st === 'partial') { streak++; continue }
    // queued/running 活动任务由 execute 幂等挡住，不中断 partial 判定
    if (st === 'queued' || st === 'articles' || st === 'prepare' || st === 'running' || st === '') continue
    break
  }

  if (streak < maxStreak) return { paused: false, streak, reason: '' }

  // 已到达阈值：检查阈值处那一轮（连续 partial 的最早一轮）的 HEAD 与配置是否与现在相同
  const firstPartialIdx = list.length - 1 - (streak - 1)
  const seedJob = list[Math.max(0, firstPartialIdx)]
  const seedHead = String(seedJob?.changeSet?.headCommit || '')
  if (head && seedHead && head !== seedHead) {
    return { paused: false, streak, reason: `仓库 HEAD 已从 ${seedHead.slice(0, 7)} 前进到 ${head.slice(0, 7)}，自动恢复增量编译` }
  }
  const seedConfig = String(seedJob?.configFingerprint || '')
  if (configFp && seedConfig && seedConfig !== configFp) {
    return { paused: false, streak, reason: '编译模型或请求上限配置已变化，自动恢复增量编译' }
  }
  return {
    paused: true,
    streak,
    reason: `连续 ${streak} 轮增量均为部分完成（partial，基线未推进），自动更新已暂停本仓库以免重复重写同一批文章；提交新代码、调整编译模型/请求上限或手动点编译后会自动恢复`,
  }
}
