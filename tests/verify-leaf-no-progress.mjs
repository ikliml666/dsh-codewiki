// 叶子级无净进展熔断的 Node 侧连通性（先红后绿）：
//   runNativeJob 必须把 leafNoProgressLimit 透传给引擎 payload（缺省 6、显式值透传、0 关闭也透传）。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

import { runNativeJob } from '../lib/engine/native-run.js'

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
  return r.stdout.trim()
}

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-lpg-node-'))
  git(dir, ['init', '-q'])
  git(dir, ['config', 'user.email', 't@t'])
  git(dir, ['config', 'user.name', 't'])
  fs.writeFileSync(path.join(dir, 'a.js'), 'export const a = 1\n')
  git(dir, ['add', '.'])
  git(dir, ['commit', '-qm', 'init'])
  return dir
}

function makeDeps(repo, captured) {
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
    gate: () => ({ outcome: 'done', writable: true, canAdvanceBaseline: true, blockers: [], rendered: [], articles: [], defects: [] }),
    apply: async () => ({ outcome: 'done', applied: true, written: [], baseline: { advanced: false } }),
  }
}

test('runNativeJob：leafNoProgressLimit 缺省 6、显式值原样透传', async () => {
  const repo = makeRepo()
  const docsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-lpg-docs-'))
  const captured = []
  try {
    await runNativeJob({ repoRoot: repo, scope: 'auto', docsDir, requestId: 'req-1', deps: makeDeps(repo, captured) })
    assert.equal(captured.at(-1).payload.leafNoProgressLimit, 6, '缺省必须下发 6')

    await runNativeJob({ repoRoot: repo, scope: 'auto', docsDir, requestId: 'req-2', leafNoProgressLimit: 12, deps: makeDeps(repo, captured) })
    assert.equal(captured.at(-1).payload.leafNoProgressLimit, 12, '显式值必须原样透传')

    await runNativeJob({ repoRoot: repo, scope: 'auto', docsDir, requestId: 'req-3', leafNoProgressLimit: 0, deps: makeDeps(repo, captured) })
    assert.equal(captured.at(-1).payload.leafNoProgressLimit, 0, '0（关闭）也必须透传，让引擎侧关闭守卫')
  } finally {
    fs.rmSync(repo, { recursive: true, force: true })
    fs.rmSync(docsDir, { recursive: true, force: true })
  }
})
