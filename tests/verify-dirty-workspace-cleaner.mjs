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
assert.ok(!prompt.includes('作为 wip 提交'), '不得诱导把改到一半的残缺代码强提交进 git')
assert.ok(buildDirtyCleanerTitle('E:/repo/demo').startsWith(DIRTY_TASK_MARKER))

// 严格模拟宿主 ScheduleService：limit 必须在 1..500，否则抛 invalid_rule；支持分页 offset 与 catalog()
function makeSchedule(seed = [], { withCatalog = false } = {}) {
  let seq = 1
  const items = [...seed]
  const calls = []
  const obj = {
    items, calls,
    async list({ limit = 100, offset = 0 } = {}) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 500 || !Number.isInteger(offset) || offset < 0) {
        throw Object.assign(new Error(`limit must be 1-500 and offset must be a non-negative integer.`), { code: 'invalid_rule' })
      }
      return { items: items.slice(offset, offset + limit).map((x) => ({ ...x })), shown: Math.min(limit, Math.max(0, items.length - offset)), total: items.length, limit, offset }
    },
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
  if (withCatalog) {
    obj.catalog = async () => items.map((x) => ({ ...x }))
  }
  return obj
}

// 1) 脏仓库创建任务，clean 仓库不建
const sched = makeSchedule()
let r = await syncDirtyCleanerTasks({
  schedule: sched,
  candidateCwds: ['E:/repo/dirty', 'E:/repo/clean'],
  isDirty: (c) => c.includes('dirty'),
  intervalMinutes: 30,
})
assert.deepEqual(r, { created: 1, resumed: 0, paused: 0, skipped: 0, errors: 0 })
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

// 6) schedule 抛错时不冒泡打断插件主流程，且计入 errors
const brokenSchedule = { async list() { throw new Error('boom') }, async create() {} }
r = await syncDirtyCleanerTasks({ schedule: brokenSchedule, candidateCwds: ['E:/repo/x'], isDirty: () => true })
assert.deepEqual(r, { created: 0, resumed: 0, paused: 0, skipped: 0, errors: 1 })

// 7) 回归（Standards #1）：无 catalog 时走分页 list，limit 不得超宿主 500 上限；且有 >500 条无关任务也能找到已建任务
const seedMany = Array.from({ length: 620 }, (_, i) => ({
  id: `other-${i}`, title: `普通任务 ${i}`, prompt: '无关', status: 'paused',
}))
const manySched = makeSchedule(seedMany)
r = await syncDirtyCleanerTasks({ schedule: manySched, candidateCwds: ['E:/repo/big'], isDirty: () => true })
assert.equal(r.created, 1, '分页 list 在 620 条任务背景下必须能建出任务')
// 再同步一次应复用而不是重复建
r = await syncDirtyCleanerTasks({ schedule: manySched, candidateCwds: ['E:/repo/big'], isDirty: () => true })
assert.equal(r.created, 0)
assert.equal(manySched.items.filter((x) => String(x.title).includes(DIRTY_TASK_MARKER)).length, 1)

// 7b) 有 catalog() 时优先用 catalog，不触发 list 的 limit 约束
const catSched = makeSchedule([], { withCatalog: true })
catSched.list = async () => { throw new Error('should use catalog') }
r = await syncDirtyCleanerTasks({ schedule: catSched, candidateCwds: ['E:/repo/cat'], isDirty: () => true })
assert.equal(r.created, 1)

// 8) 回归（Standards #4）：isDirty 抛错时不得把 active 任务当干净误暂停
const checkSched = makeSchedule()
await syncDirtyCleanerTasks({ schedule: checkSched, candidateCwds: ['E:/repo/err'], isDirty: () => true })
assert.equal(checkSched.items[0].status, 'active')
r = await syncDirtyCleanerTasks({
  schedule: checkSched,
  candidateCwds: ['E:/repo/err'],
  isDirty: () => { throw new Error('git status timeout') },
})
assert.equal(r.paused, 0)
assert.equal(r.errors, 1)
assert.equal(checkSched.items[0].status, 'active', '检查失败时保持原 active 状态')

// 9) 回归（Standards #2 / Spec #2）：enabled=false 时不新建/不恢复，但会暂停已存在的 active 任务
r = await syncDirtyCleanerTasks({
  schedule: checkSched,
  candidateCwds: ['E:/repo/err'],
  isDirty: () => true,
  enabled: false,
})
assert.equal(r.created, 0)
assert.equal(r.resumed, 0)
assert.equal(r.paused, 1)
assert.equal(checkSched.items[0].status, 'paused')
// 开关仍关时不恢复
r = await syncDirtyCleanerTasks({
  schedule: checkSched,
  candidateCwds: ['E:/repo/err'],
  isDirty: () => true,
  enabled: false,
})
assert.equal(r.resumed, 0)
assert.equal(checkSched.items[0].status, 'paused')

console.log('verify-dirty-workspace-cleaner: OK')
