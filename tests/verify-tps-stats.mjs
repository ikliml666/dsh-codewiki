// 吞吐（tps）统计：jobSummary 由桥请求样本聚合输出 token / 耗时。
import assert from 'node:assert/strict'
import test from 'node:test'

import { jobSummary } from '../index.js'

test('jobSummary：tps 由桥请求样本（输出 token / 耗时）聚合', () => {
  const s = jobSummary({
    id: 'job-x', cwd: 'C:/repo', stage: 'prepare', writtenCount: 0, failedCount: 0,
    tpsSamples: [{ outputTokens: 500, durationMs: 2000 }, { outputTokens: 1000, durationMs: 3000 }],
  })
  assert.equal(s.tps, 300)
})

test('jobSummary：无样本时 tps 为 null', () => {
  const s = jobSummary({ id: 'job-y', cwd: 'C:/repo', stage: 'prepare', writtenCount: 0, failedCount: 0 })
  assert.equal(s.tps, null)
})
