// 吞吐（tps）统计：jobSummary 由桥请求样本聚合输出 token / 耗时。
import assert from 'node:assert/strict'
import test from 'node:test'

import { startLlmBridge } from '../lib/engine/llm-bridge.js'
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

test('jobSummary：有 ttftMs 时 tps 用生成阶段（扣掉首 token 等待）', () => {
  const s = jobSummary({
    id: 'job-z', cwd: 'C:/repo', stage: 'prepare', writtenCount: 0, failedCount: 0,
    tpsSamples: [
      { outputTokens: 500, durationMs: 2000, ttftMs: 1000 },
      { outputTokens: 1000, durationMs: 3000, ttftMs: 1000 },
    ],
  })
  assert.equal(s.tps, 500)
  assert.equal(s.avgTtftMs, 1000)
})

test('桥日志记录 ttftMs / decodeMs（首个产出 chunk 到收尾）', async () => {
  const logs = []
  const llm = {
    async *stream() {
      yield { type: 'text-delta', index: 0, text: 'hi' }
      yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 2 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const bridge = await startLlmBridge({ llm, provider: 'p', model: 'm', onLog: (e) => logs.push(e) })
  try {
    const r = await fetch(`${bridge.url}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bridge.placeholderKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(r.status, 200)
    const entry = logs.find((e) => e.method === 'POST' && e.status === 200)
    assert.ok(entry, '应有桥请求日志')
    assert.ok(Number.isFinite(entry.ttftMs) && entry.ttftMs >= 0)
    assert.ok(Number.isFinite(entry.decodeMs) && entry.decodeMs >= 0)
  } finally {
    await bridge.close()
  }
})
