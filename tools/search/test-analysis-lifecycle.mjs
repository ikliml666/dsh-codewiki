import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSearchTools } from '../../lib/search/tools.js'
import { analyzeWorkspace } from '../../lib/search/analyzer.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-search-analysis-life-'))
const repo = path.join(tmp, 'repo')
fs.mkdirSync(repo, { recursive: true })
fs.writeFileSync(path.join(repo, 'value.js'), 'export function alphaTarget() { return 1 }\n')
let resolveAnalysis
let rejectAnalysis
let analysisStarted
const started = new Promise(resolve => { analysisStarted = resolve })
let receivedSignal = 'not-called'
const fakeAnalyze = ({ signal }) => {
  receivedSignal = signal
  signal?.addEventListener('abort', () => rejectAnalysis(new Error('ABORTED: shared process killed')), { once: true })
  analysisStarted()
  return new Promise((resolve, reject) => { resolveAnalysis = resolve; rejectAnalysis = reject })
}
const runtime = createSearchTools({
  cacheRoot: path.join(tmp, 'cache'),
  config: { searchEnabled: true, searchIndexWaitMs: 5000 },
  originalRead: { execute: async args => args },
  originalGrep: { execute: async () => ({ matches: [] }) },
  analyzeWorkspace: fakeAnalyze,
})
const controller = new AbortController()
const exec1 = { agent: { session: { header: { cwd: repo } } }, signal: controller.signal }
const exec2 = { agent: { session: { header: { cwd: repo } } }, signal: new AbortController().signal }
const first = runtime.search.execute({ query: 'alphaTarget', mode: 'symbol' }, exec1)
await started
let secondSettled = false
const second = runtime.search.execute({ query: 'alphaTarget', mode: 'symbol' }, exec2)
second.then(() => { secondSettled = true }, () => { secondSettled = true })
await new Promise(resolve => setImmediate(resolve))
controller.abort()
await assert.rejects(first, /ABORTED/)
assert.equal(secondSettled, false, 'first caller abort must not cancel the second caller')
assert.equal(receivedSignal, undefined, 'shared analysis must not inherit the first signal')
resolveAnalysis({
  schemaVersion: 1,
  components: [{ id: 'c1', name: 'alphaTarget', component_type: 'function', relative_path: 'value.js', start_line: 1, end_line: 1, language: 'javascript' }],
  calls: [], coverage: {},
})
const secondResult = JSON.parse(await second)
assert.equal(secondResult.hits.length, 1)
await runtime.dispose()

const realController = new AbortController()
const python = process.platform === 'win32' ? path.resolve('.probe-fsoft/venv/Scripts/python.exe') : path.resolve('.probe-fsoft/venv/bin/python')
const real = analyzeWorkspace({ workspace: repo, python, signal: realController.signal, timeoutMs: 5000 })
realController.abort()
await assert.rejects(real, /ABORTED/)
console.log('ok shared cancellation isolation and abort wins process close')