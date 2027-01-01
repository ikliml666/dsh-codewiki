import assert from 'node:assert/strict'
import {
  DIRTY_TASK_MARKER,
  DEFAULT_DIRTY_CLEANER_MODEL,
  parseProviderModel,
  buildDirtyCleanerPrompt,
  buildDirtyCleanerTitle,
  syncDirtyCleanerTasks,
} from '../lib/dirty-workspace-cleaner.js'

assert.deepEqual(parseProviderModel('workbuddy/hy4.1-flash'), { provider: 'workbuddy', model: 'hy4.1-flash' })
assert.deepEqual(parseProviderModel(''), { provider: 'workbuddy', model: 'hy4.1-flash' })
assert.deepEqual(parseProviderModel('invalid-no-slash'), { provider: 'workbuddy', model: 'hy4.1-flash' })
assert.deepEqual(parseProviderModel('openai/gpt-5/x'), { provider: 'openai', model: 'gpt-5/x' })
assert.ok(DIRTY_TASK_MARKER.startsWith('['))
assert.equal(DEFAULT_DIRTY_CLEANER_MODEL, 'workbuddy/hy4.1-flash')
const prompt = buildDirtyCleanerPrompt('E:/repo/demo')
assert.ok(prompt.includes('目标仓库：E:/repo/demo'))
assert.ok(prompt.includes('.codewiki/'))
assert.ok(prompt.includes('不要 push'))
assert.ok(buildDirtyCleanerTitle('E:/repo/demo').startsWith(DIRTY_TASK_MARKER))

function makeSchedule(seed = []) {
  let seq = 1
  const items = [...seed]
  const calls = []
  return {
    items, calls,
    async list() { return { items: items.map((x) => ({ ...x })) } },
    async create(req) {
      calls.push(['create', req])
      const id = `sched-${seq++}`
      items.push({
        id, title: req.title, prompt: req.prompt, status: 'active',
        target: req.target, timing: req.timing,
      })
      return { id }
    },
    async edit(req) {
      calls.push(['edit', req])
      const it = items.find((x) => x.id === req.id)
      if (it && req.patch?.active !== undefined) it.status = req.patch.active ? 'active' : 'paused'
      return { ok: true }
    },
  }
}

// 1) 脏仓库创建任务，clean 仓库不建
const sched = makeSchedule()
let r = await syncDirtyCleanerTasks({
  schedule: sched,
  candidateCwds: ['E:/repo/dirty', 'E:/repo/clean'],
  isDirty: (c) => c.includes('dirty'),
  intervalMinutes: 30,
})
assert.deepEqual(r, { created: 1, resumed: 0, paused: 0, skipped: 0 })
assert.equal(sched.items.length, 1)
assert.deepEqual(sched.items[0].target, { kind: 'new', create: { cwd: 'E:/repo/dirty' } })
assert.equal(sched.items[0].timing.every_seconds, 1800)

// 2) 再次同步：不重复建（同仓库 cwd 大小写/斜杠不同也归一）
r = await syncDirtyCleanerTasks({
  schedule: sched,
  candidateCwds: ['e:\\repo\\dirty\\'],
  isDirty: () => true,
})
assert.equal(r.created, 0)
assert.equal(r.skipped, 1)
assert.equal(sched.items.length, 1)

// 3) 仓库变干净 → 暂停任务，不删除历史
r = await syncDirtyCleanerTasks({
  schedule: sched,
  candidateCwds: ['E:/repo/dirty'],
  isDirty: () => false,
})
assert.equal(r.paused, 1)
assert.equal(sched.items[0].status, 'paused')
assert.equal(sched.items.length, 1)

// 4) 再次变脏 → 恢复原任务（active:true），不新建第二条
r = await syncDirtyCleanerTasks({
  schedule: sched,
  candidateCwds: ['E:/repo/dirty'],
  isDirty: () => true,
  intervalMinutes: 15,
})
assert.equal(r.resumed, 1)
assert.equal(sched.items[0].status, 'active')
assert.equal(sched.items.length, 1)

// 5) 清理任务 active 期间若其他脏仓库出现，只为脏的建；excludePaths 命中的跳过
r = await syncDirtyCleanerTasks({
  schedule: sched,
  candidateCwds: ['E:/repo/dirty', 'E:/repo/other', 'E:/repo/excluded'],
  isDirty: () => true,
  isExcluded: (c) => c.endsWith('excluded'),
})
assert.equal(r.created, 1)
assert.equal(r.skipped, 1)
assert.equal(sched.items.length, 2)
assert.ok(sched.items.some((x) => x.prompt.includes('E:/repo/other')))

// 6) schedule 抛错时不冒泡打断插件主流程
const brokenSchedule = { async list() { throw new Error('boom') }, async create() {} }
r = await syncDirtyCleanerTasks({ schedule: brokenSchedule, candidateCwds: ['E:/repo/x'], isDirty: () => true })
assert.deepEqual(r, { created: 0, resumed: 0, paused: 0, skipped: 0 })

console.log('verify-dirty-workspace-cleaner: OK')
