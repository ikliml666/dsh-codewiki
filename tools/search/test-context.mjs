import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSearchTools } from '../../lib/search/tools.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-search-context-'))
const repo = path.join(tmp, 'repo')
fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'const sharedToken = 1\n')
fs.writeFileSync(path.join(repo, 'src', 'z.js'), 'const sharedToken = 2\n')
fs.writeFileSync(path.join(repo, 'src', 'util.js'), 'export function normalize(value) {\n  return String(value).trim()\n}\n')
fs.writeFileSync(path.join(repo, 'src', 'main.js'), "import { normalize } from './util.js'\nexport const label = normalize('x')\n")
const python = process.platform === 'win32' ? path.resolve('.probe-fsoft/venv/Scripts/python.exe') : path.resolve('.probe-fsoft/venv/bin/python')
const runtime = createSearchTools({
  cacheRoot: path.join(tmp, 'cache'),
  config: { searchEnabled: true, nativeEnginePython: python, searchIndexWaitMs: 10000 },
  originalRead: { execute: async args => ({ path: args.file_path, ...args }) },
  originalGrep: { execute: async () => { throw new Error('indexed context search must not use grep') } },
})
const agent = { session: { header: { cwd: repo } } }
const exec = { agent, signal: new AbortController().signal }
await runtime.read.execute({ file_path: path.join(repo, 'src', 'z.js') }, exec)
const exact = JSON.parse(await runtime.search.execute({ query: 'sharedToken', mode: 'exact' }, exec))
assert.deepEqual(exact.hits.map(hit => hit.path), ['src/z.js', 'src/a.js'])
assert.ok(exact.hits[0].scoreBreakdown.context.recent > 0)
const otherAgent = JSON.parse(await runtime.search.execute({ query: 'sharedToken', mode: 'exact' }, { ...exec, agent: { session: { header: { cwd: repo } } } }))
assert.deepEqual(otherAgent.hits.map(hit => hit.path), ['src/a.js', 'src/z.js'])

await runtime.read.execute({ file_path: path.join(repo, 'src', 'main.js') }, exec)
const automatic = JSON.parse(await runtime.search.execute({ query: 'normalize', mode: 'auto' }, exec))
assert.ok(automatic.hits[0].scoreBreakdown.context.graph > 0, JSON.stringify(automatic.hits[0]))
await runtime.dispose()
console.log('ok session-local recent and call-graph personalization')