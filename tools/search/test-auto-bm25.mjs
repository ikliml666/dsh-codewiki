import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSearchTools } from '../../lib/search/tools.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-search-auto-'))
const repo = path.join(tmp, 'repo')
fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
fs.writeFileSync(path.join(repo, 'src', 'util.js'), 'export function normalize(value) {\n  return String(value).trim()\n}\n')
fs.writeFileSync(path.join(repo, 'src', 'main.js'), "import { normalize } from './util.js'\nexport const label = normalize('  hello  ')\n")
const python = process.platform === 'win32' ? path.resolve('.probe-fsoft/venv/Scripts/python.exe') : path.resolve('.probe-fsoft/venv/bin/python')
const runtime = createSearchTools({
  cacheRoot: path.join(tmp, 'cache'),
  config: { searchEnabled: true, nativeEnginePython: python, searchIndexWaitMs: 10000 },
  originalRead: { execute: async args => args },
  originalGrep: { execute: async () => { throw new Error('auto lexical search must not use grep') } },
})
const exec = { agent: { session: { header: { cwd: repo } } }, signal: new AbortController().signal }
const search = async query => JSON.parse(await runtime.search.execute({ query, mode: 'auto' }, exec))

const identifiers = await search('normalize')
assert.equal(identifiers.hits[0].kind, 'definition')
assert.equal(identifiers.hits[0].path, 'src/util.js')
assert.ok(identifiers.hits.some(hit => hit.path === 'src/main.js'))
assert.ok(identifiers.hits[0].scoreBreakdown.exactSymbol)

const natural = await search('trim string')
assert.ok(natural.hits.some(hit => hit.path === 'src/util.js'), JSON.stringify(natural))
assert.ok(natural.hits[0].scoreBreakdown.bm25 !== undefined)
await runtime.dispose()
console.log('ok deterministic auto dual recall and BM25')