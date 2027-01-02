// P1 父总览刷新并发 + P2 语义校对并发 的 Node 侧连通性：
//   · runNativeJob 把 overviewRefreshConcurrency 透传给引擎 payload（缺省 2、显式值原样）
//   · runNativeJob 把 proofreadConcurrency 传给 proofreadPages 的 concurrency（缺省 2、显式值原样）
//   · proofreadPages 默认并发 2、1 = 串行、结果保序、默认不再截断到 6 页
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

import { runNativeJob } from '../lib/engine/native-run.js'
import { DEFAULT_CONCURRENCY, proofreadPages } from '../lib/engine/proofread.js'

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
  return r.stdout.trim()
}

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-opc-node-'))
  git(dir, ['init', '-q'])
  git(dir, ['config', 'user.email', 't@t'])
  git(dir, ['config', 'user.name', 't'])
  fs.writeFileSync(path.join(dir, 'a.js'), 'export const a = 1\n')
  git(dir, ['add', '.'])
  git(dir, ['commit', '-qm', 'init'])
  return dir
}

function makeDeps(repo, captured, proofCaptured, defects) {
  return {
    doctor: async () => ({ status: 'ok', current: { version: '1.0', fingerprint: 'fp', pythonVersion: '3.12' }, diffs: [] }),
    bridge: async () => ({
      url: 'http://127.0.0.1:1/v1', placeholderKey: 'k', port: 1,
      stats: () => ({ requests: 1, emptyResponses: 0 }), close: async () => {}, setStage: () => {},
    }),
    collectChangeSet: () => ({ ok: true, state: 'ok', headCommit: git(repo, ['rev-parse', 'HEAD']), sourceChanges: [], committed: [], staged: [], unstaged: [], untracked: [], deleted: [], renamed: [] }),
    snapshot: false,
    runEngine: async (opts) => {
      captured.push(opts)
      return {
        outcome: 'done', updateOutcome: 'incremental',
        artifacts: { docsDir: opts.payload.docsDir },
        engine: { version: '1.0', deps: { ok: true, summary: '' } },
        failedCount: 0, keptCount: 0, removedCount: 0, unmappedCount: 0,
      }
    },
    gate: () => ({ outcome: 'done', writable: true, canAdvanceBaseline: true, blockers: [], rendered: [], articles: [], defects }),
    apply: async () => ({ outcome: 'done', applied: true, written: [], baseline: { advanced: false } }),
    proofreadPages: async (opts) => {
      proofCaptured.push(opts)
      return { checked: [], changed: [], failed: [], notes: [] }
    },
  }
}

test('runNativeJob：overviewRefreshConcurrency 缺省 2、显式值原样透传', async () => {
  const repo = makeRepo()
  const docsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-opc-docs-'))
  const captured = []
  const proofCaptured = []
  try {
    await runNativeJob({ repoRoot: repo, scope: 'auto', docsDir, requestId: 'req-1', deps: makeDeps(repo, captured, proofCaptured, []) })
    assert.equal(captured.at(-1).payload.overviewRefreshConcurrency, 2, '缺省必须下发 2')

    await runNativeJob({ repoRoot: repo, scope: 'auto', docsDir, requestId: 'req-2', overviewRefreshConcurrency: 5, deps: makeDeps(repo, captured, proofCaptured, []) })
    assert.equal(captured.at(-1).payload.overviewRefreshConcurrency, 5, '显式值必须原样透传')

    await runNativeJob({ repoRoot: repo, scope: 'auto', docsDir, requestId: 'req-3', overviewRefreshConcurrency: 1, deps: makeDeps(repo, captured, proofCaptured, []) })
    assert.equal(captured.at(-1).payload.overviewRefreshConcurrency, 1, '1（串行）也必须透传')
  } finally {
    fs.rmSync(repo, { recursive: true, force: true })
    fs.rmSync(docsDir, { recursive: true, force: true })
  }
})

test('runNativeJob：proofreadConcurrency 传给 proofreadPages（缺省 2、显式值原样）', async () => {
  const repo = makeRepo()
  const docsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-opc-docs-'))
  const captured = []
  const proofCaptured = []
  const defects = [{ kind: 'dead-link', source: 'a.md' }]
  try {
    await runNativeJob({ repoRoot: repo, scope: 'auto', docsDir, requestId: 'req-1', deps: makeDeps(repo, captured, proofCaptured, defects) })
    assert.equal(proofCaptured.length, 1, 'dead-link 必须触发校对')
    assert.equal(proofCaptured.at(-1).concurrency, 2, '缺省必须传 2')

    await runNativeJob({ repoRoot: repo, scope: 'auto', docsDir, requestId: 'req-2', proofreadConcurrency: 5, deps: makeDeps(repo, captured, proofCaptured, defects) })
    assert.equal(proofCaptured.at(-1).concurrency, 5, '显式值必须原样透传')

    await runNativeJob({ repoRoot: repo, scope: 'auto', docsDir, requestId: 'req-3', proofreadConcurrency: 1, deps: makeDeps(repo, captured, proofCaptured, defects) })
    assert.equal(proofCaptured.at(-1).concurrency, 1, '1（串行）也必须透传')
  } finally {
    fs.rmSync(repo, { recursive: true, force: true })
    fs.rmSync(docsDir, { recursive: true, force: true })
  }
})

function makeDocs(count) {
  const docsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-opc-pr-'))
  const sources = []
  for (let i = 1; i <= count; i += 1) {
    const name = `p${i}.md`
    sources.push(name)
    fs.writeFileSync(path.join(docsDir, name), `---\ntitle: p${i}\n---\n# P${i}\n\n见 [其他](missing.md)。\n`)
  }
  return { docsDir, sources }
}

function makeChat(delayMs) {
  const state = { active: 0, maxActive: 0 }
  const chat = async () => {
    state.active += 1
    state.maxActive = Math.max(state.maxActive, state.active)
    try {
      await new Promise((r) => setTimeout(r, delayMs))
      return '<PAGE>\n---\ntitle: p\n---\n# P\n\n见 [其他](p1.md)。\n</PAGE>'
    } finally {
      state.active -= 1
    }
  }
  return { chat, state }
}

test('proofreadPages：默认并发 2、1 串行、结果按队列顺序', async () => {
  assert.equal(DEFAULT_CONCURRENCY, 2)
  const dfltDocs = makeDocs(4)
  try {
    const dflt = makeChat(25)
    const r1 = await proofreadPages({ docsDir: dfltDocs.docsDir, sources: dfltDocs.sources, chat: dflt.chat })
    assert.equal(dflt.state.maxActive, 2, '默认并发必须是 2')
    assert.deepEqual(r1.changed, dfltDocs.sources, 'changed 顺序必须与队列一致')
    assert.deepEqual(r1.checked, dfltDocs.sources)
  } finally {
    fs.rmSync(dfltDocs.docsDir, { recursive: true, force: true })
  }
  const serialDocs = makeDocs(4)
  try {
    const serial = makeChat(15)
    const r2 = await proofreadPages({ docsDir: serialDocs.docsDir, sources: serialDocs.sources, chat: serial.chat, concurrency: 1 })
    assert.equal(serial.state.maxActive, 1, 'concurrency=1 必须串行')
    assert.deepEqual(r2.changed, serialDocs.sources)
  } finally {
    fs.rmSync(serialDocs.docsDir, { recursive: true, force: true })
  }
})

test('proofreadPages：非法 concurrency 直接报错而非静默跳过', async () => {
  const { docsDir, sources } = makeDocs(1)
  try {
    const { chat } = makeChat(1)
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      await assert.rejects(
        () => proofreadPages({ docsDir, sources, chat, concurrency: bad }),
        RangeError,
        `concurrency=${String(bad)} 必须抛 RangeError`,
      )
    }
  } finally {
    fs.rmSync(docsDir, { recursive: true, force: true })
  }
})

test('proofreadPages：默认 maxPages 不再截断到 6 页', async () => {
  const { docsDir, sources } = makeDocs(8)
  try {
    const { chat } = makeChat(5)
    const r = await proofreadPages({ docsDir, sources, chat })
    assert.equal(r.checked.length, 8, '8 篇死链页必须全部校对，不能被旧的 6 页上限截断')
    assert.equal(r.changed.length, 8)
  } finally {
    fs.rmSync(docsDir, { recursive: true, force: true })
  }
})
