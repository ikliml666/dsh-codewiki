import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSearchTools } from '../../lib/search/tools.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-search-no-analyzer-'))
const repo = path.join(tmp, 'repo')
fs.mkdirSync(repo, { recursive: true })
fs.writeFileSync(path.join(repo, 'value.js'), 'export function alphaTarget() { return 1 }\n')
const runtime = createSearchTools({
  cacheRoot: path.join(tmp, 'cache'),
  config: { searchEnabled: true, nativeEnginePython: path.join(tmp, 'missing-python.exe'), searchIndexWaitMs: 1000 },
  originalRead: { execute: async args => args },
  originalGrep: { execute: async () => { throw new Error('auto should retain indexed exact hits') } },
})
const exec = { agent: { session: { header: { cwd: repo } } }, signal: new AbortController().signal }
const auto = JSON.parse(await runtime.search.execute({ query: 'alphaTarget', mode: 'auto' }, exec))
assert.equal(auto.hits.length, 1)
assert.equal(auto.indexStatus, 'degraded')
assert.ok(auto.coverage.structureError)
await assert.rejects(() => runtime.search.execute({ query: 'alphaTarget', mode: 'symbol' }, exec), /INDEX_NOT_READY/)
await runtime.dispose()
console.log('ok auto degrades to exact and explicit symbol reports unavailable')