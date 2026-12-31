// 治理「经常性 partial」的 Node 侧根因回归测试（先红后绿）：
//   1) 桥不得把 DSH finish(reason={kind:'error'|'aborted', failure}) 吞成 HTTP 200 空 content
//      或非法 finish_reason='error'；应按 failure.status / failure.code 回对应 HTTP 错误码，
//      且不触发 emptyStreak 空产出熔断。
//   2) collectChangeSet 在 missing-base 时仍采集 HEAD 与四路工作区脏文件，使首次脏工作区
//      能合成工作区快照并喂给质量门。
//   3) assessBaseline 支持 inputCommit（编译前输入 HEAD）：当编译期间 HEAD 仅因 wiki 产物
//      提交而前进（源码树与编译前一致）时不误判 commit-mismatch，源码真的变了则拦。
//   4) 上游锁点与安全下限吸收检查。

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { finishReasonToOpenAI, finishFailureToHttp } from '../lib/engine/openai-bridge.js'
import { startLlmBridge } from '../lib/engine/llm-bridge.js'
import { collectChangeSet } from '../lib/change-set.js'
import { assessBaseline, gateNativeOutput } from '../lib/engine/quality-gate.js'
import { createWorkspaceSnapshot } from '../lib/engine/workspace-snapshot.js'
import { UPSTREAM_COMMIT } from '../lib/engine/manifest.js'

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
  return r.stdout.trim()
}

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-partial-repo-'))
  git(dir, ['init', '-q'])
  git(dir, ['config', 'user.email', 't@t'])
  git(dir, ['config', 'user.name', 't'])
  fs.writeFileSync(path.join(dir, 'src.js'), 'export const a = 1\n')
  fs.writeFileSync(path.join(dir, 'tracked-dirty.js'), 'export const b = 1\n')
  git(dir, ['add', '.'])
  git(dir, ['commit', '-qm', 'init'])
  return dir
}

test('finishReasonToOpenAI 对 error/aborted 抛错拒绝静默折成正常结束，合法 kind 正常映射', () => {
  assert.throws(() => finishReasonToOpenAI({ kind: 'error', failure: { message: 'x', code: 'SERVER' } }))
  assert.throws(() => finishReasonToOpenAI({ kind: 'aborted', failure: { message: 'x', code: 'ABORTED' } }))
  assert.equal(finishReasonToOpenAI({ kind: 'tool-calls' }), 'tool_calls')
  assert.equal(finishReasonToOpenAI({ kind: 'max-tokens' }), 'length')
  assert.equal(finishReasonToOpenAI({ kind: 'stop' }), 'stop')
})

test('finishFailureToHttp 按 status 与 failure.code 映射 HTTP 状态', () => {
  assert.equal(finishFailureToHttp({ kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, message: 'rl' } }).status, 429)
  assert.equal(finishFailureToHttp({ kind: 'error', failure: { code: 'EMPTY_RESPONSE', message: 'empty' } }).status, 502)
  assert.equal(finishFailureToHttp({ kind: 'error', failure: { code: 'AUTH', message: 'bad key' } }).status, 401)
  assert.equal(finishFailureToHttp({ kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'ctx' } }).status, 400)
  const aborted = finishFailureToHttp({ kind: 'aborted', failure: { code: 'ABORTED', message: 'abort' } })
  assert.equal(aborted.status, 502)
  assert.equal(aborted.retryable, false, '主动取消不可桥内重试')
  assert.equal(finishFailureToHttp({ kind: 'stop' }), null)
})

test('桥遇上游 429 限流不等待不重试：立即回 429 并记限流证据（失败由上层重新提交接力）', async () => {
  let call = 0
  const llm = {
    async *stream() {
      call++
      yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } }
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, message: '上游限流', providerRetryAfterMs: 20 } } }
    },
  }
  const bridge = await startLlmBridge({ llm, provider: 'p', model: 'm', emptyStreakLimit: 3 })
  try {
    const t0 = Date.now()
    const r = await fetch(`${bridge.url}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bridge.placeholderKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(r.status, 429)
    const body = await r.json()
    assert.ok(body.error && typeof body.error.message === 'string')
    assert.equal(call, 1, '429 不应在桥内重试')
    assert.equal(bridge.stats().upstreamRetries, 0)
    assert.equal(bridge.stats().rateLimitFailures, 1)
    assert.equal(bridge.stats().lastRateLimit.retryAfterMs, 20)
    assert.equal(bridge.stats().emptyResponses, 0)
    assert.equal(bridge.stats().tripped, false)
    assert.ok(Date.now() - t0 < 1000, '429 不应等待退避')
  } finally {
    await bridge.close()
  }
})

test('桥在持续上游错误耗尽重试预算后回对应 HTTP 错误码且不污染空产出熔断', async () => {
  const llm = {
    async *stream() {
      yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } }
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, message: '上游限流', providerRetryAfterMs: 10 } } }
    },
  }
  const bridge = await startLlmBridge({ llm, provider: 'p', model: 'm', emptyStreakLimit: 3, upstreamRetries: 2 })
  try {
    for (let i = 0; i < 4; i++) {
      const r = await fetch(`${bridge.url}/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${bridge.placeholderKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
      })
      assert.equal(r.status, 429, `第 ${i + 1} 次应回 429 而不是 200`)
      const body = await r.json()
      assert.ok(body.error && typeof body.error.message === 'string')
    }
    assert.equal(bridge.stats().emptyResponses, 0, '上游错误帧不应计入 200 空产出')
    assert.equal(bridge.stats().tripped, false, '4 次持续失败（未达 12 次阈值）不应触发熔断')
  } finally {
    await bridge.close()
  }
})

test('桥流式请求收到错误 finish 帧且尚无正文时回 HTTP 错误，不发 finish_reason=error', async () => {
  const llm = {
    async *stream() {
      yield { type: 'reasoning-delta', index: 0, text: 'thinking' }
      yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } }
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'EMPTY_RESPONSE', message: 'empty stream', providerRetryAfterMs: 10 } } }
    },
  }
  const bridge = await startLlmBridge({ llm, provider: 'p', model: 'm', upstreamRetries: 1 })
  try {
    const r = await fetch(`${bridge.url}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bridge.placeholderKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ stream: true, model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(r.status, 502)
    assert.equal(r.headers.get('content-type'), 'application/json; charset=utf-8')
    const text = await r.text()
    assert.ok(!text.startsWith('data:'), `不应输出 SSE 帧：${text}`)
    assert.ok(text.includes('empty stream'))
  } finally {
    await bridge.close()
  }
})

test('桥超时按可重试失败走重试并最终报错 504，客户端断连不重试且退避期立即响应取消', async () => {
  let timeoutCalls = 0
  const llmTimeout = {
    async *stream({ signal }) {
      timeoutCalls++
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
    },
  }
  const bTimeout = await startLlmBridge({ llm: llmTimeout, provider: 'p', model: 'm', timeoutMs: 80, upstreamRetries: 1 })
  try {
    const r = await fetch(`${bTimeout.url}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bTimeout.placeholderKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(r.status, 504, '超时不是客户端取消 499，也不是静默 200')
    await r.json()
    assert.equal(timeoutCalls, 2, '超时应在桥内重试一次')
  } finally {
    await bTimeout.close()
  }

  let calls = 0
  const llmSlowRetry = {
    async *stream() {
      calls++
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', status: 503, message: 'upstream down' } } }
    },
  }
  const bCancel = await startLlmBridge({ llm: llmSlowRetry, provider: 'p', model: 'm', upstreamRetries: 5 })
  try {
    const t0 = Date.now()
    const ac = new AbortController()
    const pending = fetch(`${bCancel.url}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bCancel.placeholderKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
      signal: ac.signal,
    }).catch(() => 'aborted')
    // retryDelayMs 首次约 800ms，在退避 sleep 中途取消
    setTimeout(() => ac.abort(), 150)
    const res = await Promise.race([pending, new Promise((r) => setTimeout(() => r('timeout-hang'), 400))])
    assert.equal(res, 'aborted', `退避 sleep 必须响应取消立即结束（结果=${res}，耗时=${Date.now() - t0}ms）`)
    assert.ok(Date.now() - t0 < 400)
  } finally {
    await bCancel.close()
  }
  assert.equal(calls, 1, '取消后不得再发起后续重试')
})

test('桥累计上游失败达到阈值触发 empty_response_breaker 熔断', async () => {
  let upstreamCalls = 0
  const llm = {
    async *stream() {
      upstreamCalls++
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_REQUEST', status: 400, message: 'bad config' } } }
    },
  }
  const bridge = await startLlmBridge({ llm, provider: 'p', model: 'm', upstreamRetries: 0, upstreamBreakerLimit: 3 })
  try {
    const send = () => fetch(`${bridge.url}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bridge.placeholderKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
    })
    for (let i = 0; i < 3; i++) assert.equal((await send()).status, 400)
    assert.equal(bridge.stats().tripped, true)
    const r = await send()
    assert.equal(r.status, 400)
    assert.equal((await r.json()).error.code, 'empty_response_breaker')
    assert.equal(upstreamCalls, 3, '熔断后不再打上游')
  } finally {
    await bridge.close()
  }
})

test('collectChangeSet 无基线（missing-base）时仍采集 HEAD 与未提交源码改动', () => {
  const repo = makeRepo()
  try {
    fs.writeFileSync(path.join(repo, 'tracked-dirty.js'), 'export const b = 2\n')
    fs.writeFileSync(path.join(repo, 'untracked.js'), 'export const c = 3\n')
    const cs = collectChangeSet(repo, '')
    assert.equal(cs.ok, true)
    assert.equal(cs.state, 'missing-base')
    assert.equal(cs.fallback, 'full')
    assert.match(cs.headCommit, /^[0-9a-f]{40}$/)
    assert.ok(cs.unstaged.some((e) => e.path === 'tracked-dirty.js'))
    assert.ok(cs.untracked.includes('untracked.js'))
  } finally {
    fs.rmSync(repo, { recursive: true, force: true })
  }
})

test('assessBaseline 在编译期间 HEAD 仅因 wiki 产物前进时接受 inputCommit，源码变了则拒绝', () => {
  const repo = makeRepo()
  try {
    const inputHead = git(repo, ['rev-parse', 'HEAD'])
    // 模拟编译期间插件自动提交了 wiki 产物：HEAD 前进，但源码树未变
    fs.mkdirSync(path.join(repo, '.codewiki'), { recursive: true })
    fs.writeFileSync(path.join(repo, '.codewiki', 'a.md'), 'wiki\n')
    git(repo, ['add', '.codewiki'])
    git(repo, ['commit', '-qm', 'wiki artifact'])
    const nowHead = git(repo, ['rev-parse', 'HEAD'])
    assert.notEqual(nowHead, inputHead)

    const ok = assessBaseline({
      repoRoot: repo, artifactCommit: inputHead, inputCommit: inputHead,
      baseline: { ok: true, source: 'absent', commit: null },
    })
    assert.deepEqual(ok.defects, [], `仅 wiki 提交导致 HEAD 前进不应报 commit-mismatch：${JSON.stringify(ok.defects)}`)

    // 源码真的新增提交：必须仍判 commit-mismatch，不能假推基线
    fs.writeFileSync(path.join(repo, 'src.js'), 'export const a = 99\n')
    git(repo, ['add', 'src.js'])
    git(repo, ['commit', '-qm', 'source changed'])
    const bad = assessBaseline({
      repoRoot: repo, artifactCommit: inputHead, inputCommit: inputHead,
      baseline: { ok: true, source: 'absent', commit: null },
    })
    assert.ok(bad.defects.some((d) => d.kind === 'commit-mismatch'))

    // 非 ASCII 中文 wiki 路径（git 默认 quotepath 转义成 \xxx）仍应被识别为 wiki 文件
    fs.mkdirSync(path.join(repo, '.codewiki', 'modules'), { recursive: true })
    fs.writeFileSync(path.join(repo, '.codewiki', 'modules', '中文模块.md'), '中文内容\n')
    git(repo, ['add', '.codewiki'])
    git(repo, ['commit', '-qm', '中文 wiki 提交'])
    const cjkWiki = assessBaseline({
      repoRoot: repo, artifactCommit: inputHead, inputCommit: inputHead,
      baseline: { ok: true, source: 'absent', commit: null },
    })
    // 上面 bad 已验证有源码变更时拒绝；单独建干净中文 wiki 前进场景：
    const cjkHead = git(repo, ['rev-parse', 'HEAD'])
    fs.writeFileSync(path.join(repo, '.codewiki', 'modules', '另一篇.md'), '内容\n')
    git(repo, ['add', '.codewiki'])
    git(repo, ['commit', '-qm', '再增中文 wiki'])
    const cjkOnly = assessBaseline({
      repoRoot: repo, artifactCommit: cjkHead, inputCommit: cjkHead,
      baseline: { ok: true, source: 'absent', commit: null },
    })
    assert.deepEqual(cjkOnly.defects, [], `中文 wiki 路径提交不应误判为源码变更：${JSON.stringify(cjkOnly.defects)}`)
    assert.ok(cjkWiki.defects.some((d) => d.kind === 'commit-mismatch'))

    // 非 ASCII 中文源码路径改动必须判不匹配
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
    fs.writeFileSync(path.join(repo, 'src', '中文模块.js'), 'export const x = 1\n')
    git(repo, ['add', 'src'])
    git(repo, ['commit', '-qm', '中文源码改动'])
    const cjkSrc = assessBaseline({
      repoRoot: repo, artifactCommit: cjkHead, inputCommit: cjkHead,
      baseline: { ok: true, source: 'absent', commit: null },
    })
    assert.ok(cjkSrc.defects.some((d) => d.kind === 'commit-mismatch'), '中文源码变更必须触发 commit-mismatch')
  } finally {
    fs.rmSync(repo, { recursive: true, force: true })
  }
})

function writeFixtureDocs(docsDir, artifactCommit, componentFiles) {
  fs.mkdirSync(docsDir, { recursive: true })
  fs.writeFileSync(path.join(docsDir, 'overview.md'), '# 项目总览\n\n这是仓库入口页正文，描述整体架构与模块组成。\n')
  fs.writeFileSync(path.join(docsDir, 'core.md'), '# 核心模块\n\n核心模块负责处理入口逻辑，包含详细说明与职责划分。\n')
  fs.writeFileSync(path.join(docsDir, 'module_tree.json'), JSON.stringify({
    core: { components: ['src/a.js::a'], children: {} },
  }))
  fs.writeFileSync(path.join(docsDir, 'metadata.json'), JSON.stringify({
    generation_info: { commit_id: artifactCommit, language: 'Chinese' },
  }))
}

test('端到端基线链：首次无基线脏工作区合成快照后真实质量门不再报 uncommitted-input/commit-mismatch', () => {
  const repo = makeRepo()
  try {
    // 首次编译：无基线、工作区有未提交源码改动
    fs.writeFileSync(path.join(repo, 'tracked-dirty.js'), 'export const b = 2\n')
    fs.writeFileSync(path.join(repo, 'new-feature.js'), 'export const n = 1\n')
    const cs = collectChangeSet(repo, '')
    const snapshot = createWorkspaceSnapshot({ repoRoot: repo, changeSet: cs })
    assert.equal(snapshot.ok, true)
    // 引擎读到的是工作区文件，写出的产物 commit_id 是快照 sha
    const docsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-fixture-docs-'))
    try {
      writeFixtureDocs(docsDir, snapshot.sha)
      const gate1 = gateNativeOutput({
        docsDir, repoRoot: repo, consumedInputCommit: snapshot.sha, inputCommit: cs.headCommit,
        componentFiles: { 'src/a.js::a': 'src/a.js' },
      })
      const baselineDefects1 = gate1.defects.filter((d) => d.kind === 'commit-mismatch' || d.kind === 'uncommitted-input' || d.kind === 'missing-metadata')
      assert.deepEqual(baselineDefects1, [], `首次脏工作区快照对齐后不应有基线缺陷：${JSON.stringify(gate1.defects)}`)
      assert.equal(gate1.baseline.consumedInput !== null, true)

      // 场景 B：干净工作区全量/增量轮，编译期间 HEAD 因 wiki 自动提交而前进
      const repo2 = makeRepo()
      try {
        const cs2 = collectChangeSet(repo2, '')
        // 编译过程中产生了 wiki 自动提交
        fs.mkdirSync(path.join(repo2, '.codewiki'), { recursive: true })
        fs.writeFileSync(path.join(repo2, '.codewiki', 'old.md'), 'old\n')
        git(repo2, ['add', '.codewiki'])
        git(repo2, ['commit', '-qm', 'previous wiki commit'])
        writeFixtureDocs(docsDir, cs2.headCommit)
        const gate2 = gateNativeOutput({
          docsDir, repoRoot: repo2, consumedInputCommit: undefined, inputCommit: cs2.headCommit,
          componentFiles: { 'src/a.js::a': 'src/a.js' },
        })
        const baselineDefects2 = gate2.defects.filter((d) => d.kind === 'commit-mismatch' || d.kind === 'uncommitted-input')
        assert.deepEqual(baselineDefects2, [], `编译期间仅 wiki 提交前进 HEAD 不应报基线缺陷：${JSON.stringify(gate2.defects)}`)
      } finally {
        fs.rmSync(repo2, { recursive: true, force: true })
      }
    } finally {
      fs.rmSync(docsDir, { recursive: true, force: true })
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true })
  }
})

test('真实 Python OpenAI SDK 打桥：流式/非流式正常解析与持续限流抛 RateLimitError', async (t) => {
  const pythonBin = path.join(import.meta.dirname, '..', '.probe-fsoft', 'venv', 'Scripts', 'python.exe')
  if (!fs.existsSync(pythonBin)) {
    t.skip('本机未建 .probe-fsoft/venv，跳过 Python SDK 集成测试')
    return
  }
  let failAll = false
  const llm = {
    async *stream() {
      if (failAll) {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, message: 'quota', providerRetryAfterMs: 5 } } }
        return
      }
      yield { type: 'text-delta', index: 0, text: 'hello ' }
      yield { type: 'text-delta', index: 0, text: 'world' }
      yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 2 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const bridge = await startLlmBridge({ llm, provider: 'p', model: 'm', upstreamRetries: 1 })
  const runPy = (code) => new Promise((resolve) => {
    const child = spawn(pythonBin, ['-c', code, bridge.url, bridge.placeholderKey], {
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('close', (code) => resolve({ code, out, err }))
  })
  try {
    const ok = await runPy(`
import sys
from openai import OpenAI
c = OpenAI(base_url=sys.argv[1], api_key=sys.argv[2])
r = c.chat.completions.create(model="m", messages=[{"role":"user","content":"hi"}])
assert r.choices[0].finish_reason == "stop" and r.choices[0].message.content == "hello world", r
s = list(c.chat.completions.create(model="m", stream=True, messages=[{"role":"user","content":"hi"}]))
assert "".join(x.choices[0].delta.content or "" for x in s if x.choices) == "hello world"
assert [x.choices[0].finish_reason for x in s if x.choices and x.choices[0].finish_reason] == ["stop"]
print("PY_OK")
`)
    assert.equal(ok.code, 0, ok.err)
    assert.ok(ok.out.includes('PY_OK'))

    failAll = true
    const bad = await runPy(`
import sys
from openai import OpenAI, RateLimitError
c = OpenAI(base_url=sys.argv[1], api_key=sys.argv[2], max_retries=1)
try:
    c.chat.completions.create(model="m", messages=[{"role":"user","content":"hi"}])
    raise SystemExit(2)
except RateLimitError:
    print("PY_429_OK")
`)
    assert.equal(bad.code, 0, bad.err)
    assert.ok(bad.out.includes('PY_429_OK'))
  } finally {
    await bridge.close()
  }
})

test('上游锁点已推进到 bfa95b6 且依赖安全下限满足', () => {
  assert.equal(UPSTREAM_COMMIT, 'bfa95b6b201a12164e8713d4a802639a1c9a6dbe')
  const locked = fs.readFileSync(path.join(import.meta.dirname, '..', 'tools', 'fsoft-engine', 'locked-requirements.txt'), 'utf8')
  const filelock = locked.match(/^filelock==(\d+)\.(\d+)\.(\d+)/m)
  assert.ok(filelock && Number(filelock[1]) >= 4, `filelock 版本应 >=4.2.1：${filelock?.[0]}`)
  const logfire = locked.match(/^logfire==(\d+)\.(\d+)\.(\d+)/m)
  assert.ok(logfire && (Number(logfire[1]) > 5 || (Number(logfire[1]) === 5 && Number(logfire[2]) >= 6)), `logfire 版本应 >=5.6.0：${logfire?.[0]}`)
})
