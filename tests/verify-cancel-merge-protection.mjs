import assert from 'node:assert/strict'
import { mergeJobLists } from '../lib/job-store.js'

let r = mergeJobLists({
  mine: [{ id: 'j1', stage: 'articles', updatedAt: '2026-12-31T06:00:00Z' }],
  disk: [{ id: 'j1', stage: 'articles', cancelRequested: true, updatedAt: '2026-12-31T06:01:00Z' }],
  dirtyIds: new Set(['j1']),
})
assert.equal(r.jobs[0].cancelRequested, true, 'dirtyIds 也不能洗掉磁盘取消标记')

r = mergeJobLists({
  mine: [{ id: 'j1', stage: 'cancelled', updatedAt: '2026-12-31T06:01:00Z' }],
  disk: [{ id: 'j1', stage: 'articles', updatedAt: '2026-12-31T06:05:00Z' }],
})
assert.equal(r.jobs[0].stage, 'cancelled', '已取消任务不能被其他实例旧快照复活成 articles')

r = mergeJobLists({
  mine: [{ id: 'j1', stage: 'articles', updatedAt: '2026-12-31T06:05:00Z' }],
  disk: [{ id: 'j1', stage: 'done', updatedAt: '2026-12-31T06:02:00Z' }],
})
assert.equal(r.jobs[0].stage, 'done')

// 常规同非终态按 updatedAt 最新者胜
r = mergeJobLists({
  mine: [{ id: 'j1', stage: 'articles', progress: 10, updatedAt: '2026-12-31T06:05:00Z' }],
  disk: [{ id: 'j1', stage: 'articles', progress: 20, updatedAt: '2026-12-31T06:06:00Z' }],
})
assert.equal(r.jobs[0].progress, 20)

console.log('PASS: cancel/terminal merge protection')
