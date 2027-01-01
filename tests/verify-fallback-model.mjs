import assert from 'node:assert/strict'
import test from 'node:test'

import { startLlmBridge } from '../lib/engine/llm-bridge.js'

const send = (bridge, body = {}) => fetch(`${bridge.url}/chat/completions`, {
  method: 'POST',
  headers: { authorization: `Bearer ${bridge.placeholderKey}`, 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }], ...body }),
})

function makeMockLlm(plan) {
  const calls = []
  const llm = {
    async *stream(opts) {
      calls.push({ provider: opts.provider, model: opts.model, reasoningEffort: opts.reasoningEffort })
      const key = `${opts.provider}/${opts.model}`
      const behavior = plan[key] ?? { text: 'ok' }
      const item = Array.isArray(behavior) ? behavior[Math.min(calls.filter((c) => `${c.provider}/${c.model}` === key).length - 1, behavior.length - 1)] : behavior
      if (item.error) {
        yield { type: 'finish', reason: { kind: 'error', failure: item.error } }
        return
      }
      if (item.empty) {
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      yield { type: 'text-delta', text: item.text ?? 'ok' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  return { llm, calls }
}

test('主模型 429 限流：自动切备选模型返回 200，后续请求直接打备选且用备选思考档位', async () => {
  const { llm, calls } = makeMockLlm({
    'p/m': { error: { code: 'RATE_LIMIT', status: 429, message: 'cooldown' } },
    'p2/m2': { text: 'from fallback' },
  })
  const bridge = await startLlmBridge({
    llm, provider: 'p', model: 'm', reasoningEffort: 'high',
    fallbackProvider: 'p2', fallbackModel: 'm2', fallbackReasoningEffort: 'low',
  })
  try {
    const r1 = await send(bridge)
    assert.equal(r1.status, 200)
    const j1 = await r1.json()
    assert.equal(j1.choices[0].message.content, 'from fallback')
    assert.equal(j1.model, 'm2')
    assert.equal(bridge.stats().switchesToFallback, 1)
    assert.equal(bridge.stats().usedFallback, true)
    assert.equal(bridge.stats().tripped, false)

    const r2 = await send(bridge)
    assert.equal(r2.status, 200)
    assert.equal(calls.length, 3, '第二次请求不应再撞主模型')
    assert.deepEqual(calls[0], { provider: 'p', model: 'm', reasoningEffort: 'high' })
    assert.deepEqual(calls[1], { provider: 'p2', model: 'm2', reasoningEffort: 'low' })
    assert.deepEqual(calls[2], { provider: 'p2', model: 'm2', reasoningEffort: 'low' })
  } finally {
    await bridge.close()
  }
})

test('备选思考程度留空时不向备选模型传主模型的档位', async () => {
  const { llm, calls } = makeMockLlm({
    'p/m': { error: { code: 'AUTH', status: 401, message: 'bad token' } },
    'p2/m2': { text: 'ok-fb' },
  })
  const bridge = await startLlmBridge({
    llm, provider: 'p', model: 'm', reasoningEffort: 'high',
    fallbackProvider: 'p2', fallbackModel: 'm2',
  })
  try {
    const r = await send(bridge)
    assert.equal(r.status, 200)
    assert.equal(calls[1].reasoningEffort, undefined, '401 立即切换且不带主模型 effort')
  } finally {
    await bridge.close()
  }
})

test('主模型持续 503 重试预算耗尽后才切备选；备选也 429 时透传 429 给引擎', async () => {
  const { llm, calls } = makeMockLlm({
    'p/m': { error: { code: 'SERVER', status: 503, message: 'overloaded' } },
    'p2/m2': { error: { code: 'RATE_LIMIT', status: 429, message: 'fb limited' } },
  })
  const bridge = await startLlmBridge({
    llm, provider: 'p', model: 'm', upstreamRetries: 1,
    fallbackProvider: 'p2', fallbackModel: 'm2',
  })
  try {
    const r = await send(bridge)
    assert.equal(r.status, 429)
    const pCalls = calls.filter((c) => c.provider === 'p').length
    assert.equal(pCalls, 2, '主模型先重试 1 次（共 2 次）仍 503 才切备选')
    assert.equal(calls[2].provider, 'p2')
  } finally {
    await bridge.close()
  }
})

test('主模型连续空产出达阈值：不熔断整轮而是切备选，备选正常产出', async () => {
  const { llm } = makeMockLlm({
    'p/m': { empty: true },
    'p2/m2': { text: 'recovered' },
  })
  const bridge = await startLlmBridge({
    llm, provider: 'p', model: 'm', emptyStreakLimit: 2,
    fallbackProvider: 'p2', fallbackModel: 'm2',
  })
  try {
    const r1 = await send(bridge)
    assert.equal(r1.status, 200)
    const r2 = await send(bridge)
    assert.equal(r2.status, 200, '第二次主模型空产出应切备选并返回备选内容')
    const j2 = await r2.json()
    assert.equal(j2.choices[0].message.content, 'recovered')
    assert.equal(bridge.stats().tripped, false)
    assert.equal(bridge.stats().usedFallback, true)
  } finally {
    await bridge.close()
  }
})

test('流式请求：主模型首分片前失败切备选，SSE 正常返回备选正文；未配备选时 429 原样返回', async () => {
  const { llm } = makeMockLlm({
    'p/m': { error: { code: 'RATE_LIMIT', status: 429, message: 'limited' } },
    'p2/m2': { text: 'sse-fb' },
  })
  const bridge = await startLlmBridge({
    llm, provider: 'p', model: 'm',
    fallbackProvider: 'p2', fallbackModel: 'm2',
  })
  try {
    const r = await send(bridge, { stream: true })
    assert.equal(r.status, 200)
    assert.match(r.headers.get('content-type') ?? '', /text\/event-stream/)
    const text = await r.text()
    assert.ok(text.includes('sse-fb'), text)
    assert.ok(text.includes('"model":"m2"'))
  } finally {
    await bridge.close()
  }

  const noFb = makeMockLlm({ 'p/m': { error: { code: 'RATE_LIMIT', status: 429, message: 'limited' } } })
  const bridge2 = await startLlmBridge({ llm: noFb.llm, provider: 'p', model: 'm' })
  try {
    const r = await send(bridge2)
    assert.equal(r.status, 429, '不配备选时保持原 429 行为')
  } finally {
    await bridge2.close()
  }
})

test('流已写出正文后主模型才断流：不切备选重发，直接发流内错误避免正文重复拼接', async () => {
  const llm = {
    async *stream(opts) {
      if (opts.model === 'm') {
        yield { type: 'text-delta', text: 'HALF-' }
        throw new Error('connection reset mid-stream')
      }
      yield { type: 'text-delta', text: 'FALLBACK-FULL' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const bridge = await startLlmBridge({
    llm, provider: 'p', model: 'm', upstreamRetries: 0,
    fallbackProvider: 'p2', fallbackModel: 'm2',
  })
  try {
    const r = await send(bridge, { stream: true })
    const text = await r.text()
    assert.ok(text.includes('HALF-'))
    assert.ok(!text.includes('FALLBACK-FULL'), text)
    assert.ok(text.includes('"error"'), '已开流后失败应发流内 error')
    assert.equal(bridge.stats().usedFallback, false)
  } finally {
    await bridge.close()
  }
})
