// 429 限流：桥快速判失败 + 任务级自动重提接力的回归测试。
import assert from 'node:assert/strict'
import test from 'node:test'

import { startLlmBridge, isRateLimitFailure, isChannelRejectionFailure } from '../lib/engine/llm-bridge.js'
import { decideRateLimitRelay, rateLimitRetryWaitMs } from '../index.js'

const send = (bridge, body = { model: 'm', messages: [{ role: 'user', content: 'hi' }] }) => fetch(`${bridge.url}/chat/completions`, {
  method: 'POST',
  headers: { authorization: `Bearer ${bridge.placeholderKey}`, 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

test('isRateLimitFailure：429 状态与 RATE_LIMIT 算限流，额度耗尽不算', () => {
  assert.equal(isRateLimitFailure({ status: 429 }), true)
  assert.equal(isRateLimitFailure({ code: 'RATE_LIMIT' }), true)
  assert.equal(isRateLimitFailure({ code: 'ACCOUNT_QUOTA' }), false)
  assert.equal(isRateLimitFailure({ code: 'QUOTA', status: 429 }), false)
  assert.equal(isRateLimitFailure({ code: 'SERVER', status: 503 }), false)
  assert.equal(isRateLimitFailure({ code: 'EMPTY_RESPONSE', status: 502 }), false)
  assert.equal(isRateLimitFailure(null), false)
})

test('桥遇 429 立即回 429、不重试、不等待，并记录限流证据', async () => {
  let calls = 0
  const llm = {
    async *stream() {
      calls++
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, message: 'wb-cn-cooldown', providerRetryAfterMs: 600000 } } }
    },
  }
  const bridge = await startLlmBridge({ llm, provider: 'p', model: 'm', upstreamRetries: 4 })
  try {
    const t0 = Date.now()
    const r = await send(bridge)
    const body = await r.json()
    assert.equal(r.status, 429)
    assert.ok(body.error && typeof body.error.message === 'string')
    assert.equal(calls, 1, '429 不应在桥内重试')
    assert.equal(bridge.stats().upstreamRetries, 0, '429 不应走退避重试')
    assert.equal(bridge.stats().rateLimitFailures, 1)
    assert.equal(bridge.stats().lastRateLimit.retryAfterMs, 600000)
    assert.equal(bridge.stats().emptyResponses, 0)
    assert.ok(Date.now() - t0 < 500, '不应等待 retryAfter')
  } finally {
    await bridge.close()
  }
})

test('ACCOUNT_QUOTA 额度耗尽不按 429 限流快速判失败（仍走原有重试）', async () => {
  let calls = 0
  const llm = {
    async *stream() {
      calls++
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'ACCOUNT_QUOTA', message: 'quota' } } }
    },
  }
  const bridge = await startLlmBridge({ llm, provider: 'p', model: 'm', upstreamRetries: 2 })
  try {
    const r = await send(bridge)
    assert.equal(r.status, 429)
    assert.equal(calls, 3)
    assert.equal(bridge.stats().rateLimitFailures, 0)
  } finally {
    await bridge.close()
  }
})

test('非 429 的可重试上游错误仍按原逻辑退避重试成功', async () => {
  let calls = 0
  const llm = {
    async *stream() {
      calls++
      if (calls <= 2) {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', status: 503, message: 'down', providerRetryAfterMs: 5 } } }
      } else {
        yield { type: 'text-delta', index: 0, text: 'ok' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    },
  }
  const bridge = await startLlmBridge({ llm, provider: 'p', model: 'm', upstreamRetries: 3 })
  try {
    const r = await send(bridge)
    assert.equal(r.status, 200)
    assert.equal(calls, 3)
    assert.equal(bridge.stats().upstreamRetries, 2)
    assert.equal(bridge.stats().rateLimitFailures, 0)
  } finally {
    await bridge.close()
  }
})

test('decideRateLimitRelay：429 立即接力，深度 2 起或有明确冷却时间则等待；渠道拒绝不接力', () => {
  const base = { rateLimited: true, cancelled: false, relayDepth: 0 }
  assert.equal(decideRateLimitRelay(base), 'relay')
  assert.equal(decideRateLimitRelay({ ...base, relayDepth: 1 }), 'relay')
  assert.equal(decideRateLimitRelay({ ...base, relayDepth: 2 }), 'wait')
  assert.equal(decideRateLimitRelay({ ...base, relayDepth: 3 }), 'wait')
  assert.equal(decideRateLimitRelay({ ...base, hasRetryAfter: true }), 'wait')
  assert.equal(decideRateLimitRelay({ ...base, channelRejection: true }), 'none')
  assert.equal(decideRateLimitRelay({ ...base, rateLimited: false }), 'none')
  assert.equal(decideRateLimitRelay({ ...base, cancelled: true }), 'none')
})

test('access_rejected [U002] 识别为渠道级拒绝：回 429 但标记 channelRejection，绝不立即接力', async () => {
  assert.equal(isChannelRejectionFailure({ code: 'RATE_LIMIT', message: '{"code":4011,"message":"access_rejected [U002]"} (rate-limited on this channel, HTTP 429)' }), true)
  assert.equal(isChannelRejectionFailure({ code: 'RATE_LIMIT', message: 'wb-cn-cooldown' }), false)
  const llm = {
    async *stream() {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, message: '{"code":4011,"message":"access_rejected [U002]"} (rate-limited on this channel, HTTP 429)' } } }
    },
  }
  const bridge = await startLlmBridge({ llm, provider: 'p', model: 'm', upstreamRetries: 4 })
  try {
    const r = await send(bridge)
    assert.equal(r.status, 429)
    await r.json()
    assert.equal(bridge.stats().lastRateLimit.channelRejection, true)
  } finally {
    await bridge.close()
  }
})

test('桥日志携带本轮工具调用名与参数摘要', async () => {
  const entries = []
  const llm = {
    async *stream() {
      yield { type: 'tool-call-delta', index: 0, id: 't1', name: 'str_replace_editor', argumentsDelta: '{"command":"create","path":"foo.md"' }
      yield { type: 'tool-call-delta', index: 0, id: 't1', argumentsDelta: '}' }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    },
  }
  const bridge = await startLlmBridge({ llm, provider: 'p', model: 'm', onLog: (e) => entries.push(e) })
  try {
    const r = await send(bridge, { model: 'm', stream: false, messages: [{ role: 'user', content: 'hi' }] })
    assert.equal(r.status, 200)
    await r.json()
    const line = entries.find((e) => e.method === 'POST')
    assert.ok(line, '应有 bridge POST 日志')
    assert.ok(line.tools.includes('str_replace_editor') && line.tools.includes('foo.md'), `tools 摘要缺失: ${line.tools}`)
  } finally {
    await bridge.close()
  }
})

test('rateLimitRetryWaitMs：retryAfterMs 优先、可解析冷却时刻、缺省 60s', () => {
  assert.equal(rateLimitRetryWaitMs(5000, ''), 5000)
  assert.equal(rateLimitRetryWaitMs(null, ''), 60000)
  const iso = new Date(Date.now() + 30 * 60000).toISOString()
  const wait = rateLimitRetryWaitMs(null, `[wb-cn-cooldown] 本地已暂停发送，未向上游重试。国内池该模型最早可于 ${iso} 再试。`)
  assert.ok(wait > 0 && wait <= 30 * 60000, `等待应为正且不超过上限，得到 ${wait}`)
})
