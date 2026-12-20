import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSearchTools } from '../../lib/search/tools.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-search-structure-'))
const repo = path.join(tmp, 'repo')
fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
fs.writeFileSync(path.join(repo, 'src', 'util.js'), 'export function normalize(value) {\n  return String(value).trim()\n}\n')
fs.writeFileSync(path.join(repo, 'src', 'main.js'), [
  "import { normalize } from './util.js'",
  'export function render(value) {',
  '  const label = normalize(value)',
  '  return label',
  '}',
  '',
].join('\n'))
const python = process.platform === 'win32'
  ? path.resolve('.probe-fsoft/venv/Scripts/python.exe')
  : path.resolve('.probe-fsoft/venv/bin/python')
const runtime = createSearchTools({
  cacheRoot: path.join(tmp, 'cache'),
  config: { searchEnabled: true, nativeEnginePython: python, searchIndexWaitMs: 10000 },
  originalRead: { execute: async args => args },
  originalGrep: { execute: async () => { throw new Error('structure search must not use grep') } },
})
const exec = { agent: { session: { header: { cwd: repo } } }, signal: new AbortController().signal }
assert.equal(fs.existsSync(path.join(repo, '.codewiki')), false)
const definitions = JSON.parse(await runtime.search.execute({ query: 'normalize', mode: 'symbol' }, exec))
assert.ok(definitions.hits.some(hit => hit.path === 'src/util.js' && hit.line === 1), JSON.stringify(definitions))
assert.equal(fs.existsSync(path.join(repo, '.codewiki')), false)
const references = JSON.parse(await runtime.search.execute({ query: 'normalize', mode: 'references' }, exec))
assert.ok(references.hits.some(hit => hit.path === 'src/main.js' && hit.line === 3), JSON.stringify(references))
assert.equal(fs.existsSync(path.join(repo, '.codewiki')), false)
await runtime.dispose()
console.log('ok independent FSoft symbols and call-line references')