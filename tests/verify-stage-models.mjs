// 按阶段单独选模型：解析、桥路由、native-run 透传与 liveConfig 归一化。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

import { parseModelRef, stageTarget } from '../lib/engine/stage-models.js'
import { startLlmBridge } from '../lib/engine/llm-bridge.js'
import { runNativeJob } from '../lib/engine/native-run.js'
import { liveConfig, createProofreadChat, validateStageModels } from '../index.js'

const send = (bridge, body = {}) => fetch(`${bridge.url}/chat/completions`, {
  method: 'POST',
  headers: { authorization: `Bearer ${bridge.placeholderKey}`, 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }], ...body }),
})

function makeMockLlm(plan = {}) {
  const calls = []
  const llm = {
    async *stream(opts) {
      calls.push({ provider: opts.provider, model: opts.model, reasoningEffort: opts.reasoningEffort })
      const key = `${opts.provider}/${opts.model}`
      const item = plan[key] ?? { text: 'ok' }
      if (item.error) {
        yield { type: 'finish', reason: { kind: 'error', failure: item.error } }
        return
      }
      yield { type: 'text-delta', text: item.text ?? 'ok' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  return { llm, calls }
}

test('parseModelRef：合法 provider/model 与非法值', () => {
  assert.deepEqual(parseModelRef('volces-ark/glm-5.3-flash'), { provider: 'volces-ark', model: 'glm-5.3-flash' })
  assert.deepEqual(parseModelRef('openrouter/meta/llama-3'), { provider: 'openrouter', model: 'meta/llama-3' })
  assert.equal(parseModelRef(''), null)
  assert.equal(parseModelRef('noslash'), null)
  assert.equal(parseModelRef('/model'), null)
  assert.equal(parseModelRef('provider/'), null)
  assert.equal(parseModelRef(undefined), null)
})

test('stageTarget：无阶段模型走主模型与兜底档；有阶段模型用阶段档位或模型默认档', () => {
  const base = { provider: 'p', model: 'm', reasoningEffort: 'high' }
  // 都没配：主模型 + 全局兜底档
  assert.deepEqual(
    stageTarget({ stage: 'articles', ...base, modelByStage: {}, effortByStage: {} }),
    { provider: 'p', model: 'm', reasoningEffort: 'high' },
  )
  // 只配阶段档位：主模型 + 阶段档位
  assert.deepEqual(
    stageTarget({ stage: 'articles', ...base, modelByStage: {}, effortByStage: { articles: 'low' } }),
    { provider: 'p', model: 'm', reasoningEffort: 'low' },
  )
  // 配了阶段模型、档位留空：阶段模型 + 不套全局兜底档
  assert.deepEqual(
    stageTarget({ stage: 'articles', ...base, modelByStage: { articles: 'p2/m2' }, effortByStage: {} }),
    { provider: 'p2', model: 'm2', reasoningEffort: undefined },
  )
  // 配了阶段模型 + 阶段档位
  assert.deepEqual(
    stageTarget({ stage: 'cluster', ...base, modelByStage: { cluster: 'p2/m2' }, effortByStage: { cluster: 'medium' } }),
    { provider: 'p2', model: 'm2', reasoningEffort: 'medium' },
  )
  // 非法引用按未配置处理（回退主模型），不抛错
  assert.deepEqual(
    stageTarget({ stage: 'cluster', ...base, modelByStage: { cluster: 'bad' }, effortByStage: {} }),
    { provider: 'p', model: 'm', reasoningEffort: 'high' },
  )
})

test('桥：按 currentStage 选阶段模型与档位，未配置阶段回退主模型', async () => {
  const { llm, calls } = makeMockLlm()
  const bridge = await startLlmBridge({
    llm,
    provider: 'p', model: 'm', reasoningEffort: 'high',
    modelByStage: { cluster: 'p2/m2', articles: 'p3/m3' },
    effortByStage: { cluster: 'low', articles: '' },
  })
  try {
    bridge.setStage('cluster')
    const r1 = await send(bridge)
    assert.equal(r1.status, 200)
    assert.equal((await r1.json()).model, 'm2', '响应帧 model 用阶段模型')
    assert.deepEqual(calls[0], { provider: 'p2', model: 'm2', reasoningEffort: 'low' })

    bridge.setStage('articles')
    const r2 = await send(bridge)
    assert.equal(r2.status, 200)
    assert.deepEqual(calls[1], { provider: 'p3', model: 'm3', reasoningEffort: undefined }, '独立模型档位留空不套主模型兜底档')

    bridge.setStage('graph')
    const r3 = await send(bridge)
    assert.equal(r3.status, 200)
    assert.deepEqual(calls[2], { provider: 'p', model: 'm', reasoningEffort: 'high' }, '未配置阶段回退主模型与全局兜底档')

    const st = bridge.stats()
    assert.deepEqual(st.stageRequests, { cluster: 1, articles: 1, graph: 1 })
  } finally {
    await bridge.close()
  }
})

test('桥：阶段模型失败时仍由通道级备选模型兜底（切到备选后整轮用备选）', async () => {
  const { llm, calls } = makeMockLlm({
    'p2/m2': { error: { code: 'RATE_LIMIT', status: 429, message: 'cooldown' } },
    'fb/mfb': { text: 'from fallback' },
  })
  const bridge = await startLlmBridge({
    llm,
    provider: 'p', model: 'm', reasoningEffort: 'high',
    fallbackProvider: 'fb', fallbackModel: 'mfb', fallbackReasoningEffort: 'low',
    modelByStage: { articles: 'p2/m2' },
    effortByStage: {},
  })
  try {
    bridge.setStage('articles')
    const r1 = await send(bridge)
    assert.equal(r1.status, 200)
    assert.equal((await r1.json()).choices[0].message.content, 'from fallback')
    assert.deepEqual(calls[0], { provider: 'p2', model: 'm2', reasoningEffort: undefined }, '先打阶段模型')
    assert.deepEqual(calls[1], { provider: 'fb', model: 'mfb', reasoningEffort: 'low' }, '限流后切备选')

    bridge.setStage('cluster')
    const r2 = await send(bridge)
    assert.equal(r2.status, 200)
    assert.deepEqual(calls[2], { provider: 'fb', model: 'mfb', reasoningEffort: 'low' }, '切到备选后粘滞使用备选')
  } finally {
    await bridge.close()
  }
})

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
  return r.stdout.trim()
}

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-stage-models-'))
  git(dir, ['init', '-q'])
  git(dir, ['config', 'user.email', 't@t'])
  git(dir, ['config', 'user.name', 't'])
  fs.writeFileSync(path.join(dir, 'a.js'), 'export const a = 1\n')
  git(dir, ['add', '.'])
  git(dir, ['commit', '-qm', 'init'])
  return dir
}

test('runNativeJob：cfg.modelByStage 透传给桥', async () => {
  const repo = makeRepo()
  const docsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-stage-models-docs-'))
  const bridgeArgs = []
  try {
    const deps = {
      config: { batchProvider: 'p', batchModel: 'm', modelByStage: { cluster: 'p2/m2', articles: 'p3/m3' }, effortByStage: { cluster: 'low' } },
      doctor: async () => ({ status: 'ok', current: { version: '1.0', fingerprint: 'fp', pythonVersion: '3.12' }, diffs: [] }),
      bridge: async (opts) => {
        bridgeArgs.push(opts)
        return {
          url: 'http://127.0.0.1:1/v1', placeholderKey: 'k', port: 1,
          stats: () => ({ requests: 1, emptyResponses: 0 }), close: async () => {}, setStage: () => {},
        }
      },
      collectChangeSet: () => ({ ok: true, state: 'ok', headCommit: git(repo, ['rev-parse', 'HEAD']), sourceChanges: [], committed: [], staged: [], unstaged: [], untracked: [], deleted: [], renamed: [] }),
      snapshot: false,
      runEngine: async (opts) => ({
        outcome: 'done', updateOutcome: 'incremental',
        artifacts: { docsDir: opts.payload.docsDir },
        engine: { version: '1.0', deps: { ok: true, summary: '' } },
        failedCount: 0, keptCount: 0, removedCount: 0, unmappedCount: 0,
      }),
      gate: () => ({ outcome: 'done', writable: true, canAdvanceBaseline: true, blockers: [], rendered: [], articles: [], defects: [] }),
      apply: async () => ({ outcome: 'done', applied: true, written: [], baseline: { advanced: false } }),
      proofreadPages: async () => ({ checked: [], changed: [], failed: [], notes: [] }),
    }
    await runNativeJob({
      repoRoot: repo, scope: 'auto', docsDir, requestId: 'req-1',
      deps,
    })
    assert.equal(bridgeArgs.length, 1)
    assert.deepEqual(bridgeArgs[0].modelByStage, { cluster: 'p2/m2', articles: 'p3/m3' }, '阶段模型必须传给桥')
    assert.deepEqual(bridgeArgs[0].effortByStage, { cluster: 'low' })
  } finally {
    fs.rmSync(repo, { recursive: true, force: true })
    fs.rmSync(docsDir, { recursive: true, force: true })
  }
})

test('createProofreadChat：按 proofread 阶段模型路由，不可用时整轮粘滞切备选', async () => {
  const calls = []
  const switches = []
  const config = {
    batchProvider: 'p', batchModel: 'm', batchReasoningEffort: 'high',
    modelByStage: { proofread: 'pp/pm' }, effortByStage: { proofread: 'low' },
    fallbackProvider: 'fb', fallbackModel: 'fbm', fallbackReasoningEffort: 'medium',
  }
  const chat = async (t) => {
    calls.push({ provider: t.provider, model: t.model, reasoningEffort: t.reasoningEffort })
    if (calls.length === 1) {
      const e = new Error('rate limited')
      e.code = 'RATE_LIMIT'
      e.status = 429
      throw e
    }
    return 'fixed'
  }
  const fn = createProofreadChat({ config, chat, onSwitch: (d) => switches.push(d) })
  assert.equal(await fn('p1'), 'fixed')
  assert.deepEqual(calls[0], { provider: 'pp', model: 'pm', reasoningEffort: 'low' }, '先打 proofread 阶段模型')
  assert.deepEqual(calls[1], { provider: 'fb', model: 'fbm', reasoningEffort: 'medium' }, '429 后切备选')
  assert.equal(switches.length, 1)
  assert.ok(switches[0].includes('pp/pm') && switches[0].includes('fb/fbm'), '切换说明写实际失败目标')
  assert.equal(await fn('p2'), 'fixed')
  assert.deepEqual(calls[2], { provider: 'fb', model: 'fbm', reasoningEffort: 'medium' }, '后续请求粘滞走备选')
})

test('createProofreadChat：无备选不切换、无 status 的 400 类 code 不切换，原样抛出', async () => {
  const config = { batchProvider: 'p', batchModel: 'm', batchReasoningEffort: '', modelByStage: {}, effortByStage: {} }
  const rateLimited = async () => {
    const e = new Error('rate limited')
    e.code = 'RATE_LIMIT'
    throw e
  }
  const fn = createProofreadChat({ config, chat: rateLimited, onSwitch: () => { throw new Error('无备选不应切换') } })
  await assert.rejects(() => fn('x'), /rate limited/)

  // 无 status 的 400 类 code：归一化表判为 400（不可切），不能落进「未知=0→切」分支
  const badReq = async () => {
    const e = new Error('bad request')
    e.code = 'INVALID_REQUEST'
    throw e
  }
  const fn1 = createProofreadChat({
    config: { ...config, fallbackProvider: 'fb', fallbackModel: 'fbm' },
    chat: badReq,
    onSwitch: () => { throw new Error('400 类错误不应切换') },
  })
  await assert.rejects(() => fn1('x'), /bad request/)

  const abort = async () => {
    const e = new Error('aborted')
    e.name = 'AbortError'
    throw e
  }
  const fn2 = createProofreadChat({
    config: { ...config, fallbackProvider: 'fb', fallbackModel: 'fbm' },
    chat: abort,
    onSwitch: () => { throw new Error('abort 不应切换') },
  })
  await assert.rejects(() => fn2('x'), /aborted/)
})

test('createProofreadChat：无 status 的鉴权/通道错误按归一化表切换；并发在途请求改打备选不重复记切换', async () => {
  const calls = []
  const switches = []
  const config = {
    batchProvider: 'p', batchModel: 'm', batchReasoningEffort: '',
    modelByStage: { proofread: 'pp/pm' }, effortByStage: {},
    fallbackProvider: 'fb', fallbackModel: 'fbm',
  }
  const chat = async (t) => {
    calls.push(`${t.provider}/${t.model}`)
    if (t.provider === 'pp' && calls.length === 1) {
      const e = new Error('invalid credential')
      e.code = 'INVALID_CREDENTIAL'
      throw e
    }
    return 'ok'
  }
  const fn = createProofreadChat({ config, chat, onSwitch: (d) => switches.push(d) })
  assert.equal(await fn('a'), 'ok')
  assert.deepEqual(calls, ['pp/pm', 'fb/fbm'], '无 status 的 INVALID_CREDENTIAL 也必须切备选')
  assert.equal(switches.length, 1)

  // 并发在途：两个请求同时发出打阶段模型；先失败的切备选，后失败的在途请求直接改打备选
  const calls2 = []
  const switches2 = []
  const chat2 = async (t) => {
    calls2.push(`${t.provider}/${t.model}`)
    if (t.provider === 'pp') {
      const e = new Error('server error')
      e.code = 'SERVER'
      throw e
    }
    return 'ok'
  }
  const fn2 = createProofreadChat({ config, chat: chat2, onSwitch: (d) => switches2.push(d) })
  const results = await Promise.all([fn2('a'), fn2('b')])
  assert.deepEqual(results, ['ok', 'ok'])
  assert.equal(switches2.length, 1, '只记一次切换')
  assert.equal(calls2.filter((c) => c === 'fb/fbm').length, 2, '两个请求都改打备选')
  assert.equal(calls2.filter((c) => c === 'pp/pm').length, 2)
})

test('createProofreadChat：阶段模型本身配成备选时失败不再重发/记切换', async () => {
  const calls = []
  const switches = []
  const chat = async (t) => {
    calls.push(`${t.provider}/${t.model}`)
    const e = new Error('rate limited')
    e.code = 'RATE_LIMIT'
    throw e
  }
  const fn = createProofreadChat({
    config: {
      batchProvider: 'p', batchModel: 'm', batchReasoningEffort: '',
      modelByStage: { proofread: 'fb/fbm' }, effortByStage: {},
      fallbackProvider: 'fb', fallbackModel: 'fbm',
    },
    chat,
    onSwitch: (d) => switches.push(d),
  })
  await assert.rejects(() => fn('x'), /rate limited/)
  assert.equal(calls.length, 1, '不应重发同一目标')
  assert.equal(switches.length, 0, '不应记切换')
})

test('validateStageModels：未知阶段键/格式非法/档位不匹配都报错，合法配置通过', async () => {
  const mainEfforts = { ok: true, efforts: [{ id: 'low' }, { id: 'high' }] }
  const resolveEfforts = async (p, m) => (p === 'p2' && m === 'm2' ? { ok: true, efforts: [{ id: 'medium' }] } : mainEfforts)
  const base = { mainEfforts, resolveEfforts }
  await assert.rejects(() => validateStageModels({ ...base, modelByStage: { graph: 'p/m' }, effortByStage: {} }), /不是会调用模型的阶段/)
  await assert.rejects(() => validateStageModels({ ...base, modelByStage: { cluster: 'bad' }, effortByStage: {} }), /格式非法/)
  await assert.rejects(() => validateStageModels({ ...base, modelByStage: { cluster: 'p2/m2' }, effortByStage: { cluster: 'low' } }), /阶段模型（cluster）/)
  await assert.rejects(() => validateStageModels({ ...base, modelByStage: {}, effortByStage: { articles: 'medium' } }), /阶段档位（articles）/)
  await validateStageModels({ ...base, modelByStage: { cluster: 'p2/m2' }, effortByStage: { cluster: 'medium', articles: 'low' } })
  // 档位表读不到（ok:false）时放行，与主模型档位校验同口径
  await validateStageModels({
    mainEfforts: { ok: false, efforts: [] },
    resolveEfforts: async () => ({ ok: false, efforts: [] }),
    modelByStage: { cluster: 'p2/m2' },
    effortByStage: { cluster: 'whatever' },
  })
})

test('liveConfig：modelByStage 做 trim、去空与阶段白名单过滤，非法引用原样保留交给提交校验', () => {
  const c = liveConfig({
    batchProvider: 'p', batchModel: 'm',
    modelByStage: { cluster: ' p2/m2 ', articles: '', proofread: 'bad-ref', ' graph ': ' p3/m3' },
  })
  assert.deepEqual(c.modelByStage, { cluster: 'p2/m2', proofread: 'bad-ref' })
  assert.deepEqual(liveConfig({}).modelByStage, {})
  assert.deepEqual(liveConfig({ modelByStage: ['x'] }).modelByStage, {})
})
