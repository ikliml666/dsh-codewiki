import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSearchTools } from '../../lib/search/tools.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-search-fallback-'))
const repo = path.join(tmp, 'repo')
fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
const source = path.join(repo, 'src', 'value.js')
fs.writeFileSync(source, 'const one = 1\nconst alphabet = 2\n')
const calls = []
const originalGrep = {
  async execute(args, exec) {
    calls.push({ args, exec })
    return {
      matches: [{ path: source, lineNumber: 2, line: 'const alphabet = 2' }],
      incomplete: 'one unreadable sibling',
    }
  },
}
const originalRead = { execute: async args => args }
const runtime = createSearchTools({
  cacheRoot: path.join(tmp, 'cache'),
  config: { searchEnabled: true },
  originalRead,
  originalGrep,
})
const exec = { agent: { session: { header: { cwd: repo } } }, signal: new AbortController().signal }
const output = JSON.parse(await runtime.search.execute({ query: 'alp.ha', mode: 'regex' }, exec))
assert.equal(calls.length, 1)
assert.deepEqual(calls[0].args, { pattern: 'alp.ha' })
assert.equal(calls[0].exec, exec)
assert.equal(output.indexStatus, 'fallback')
assert.equal(output.coverage.incomplete, 'one unreadable sibling')
assert.equal(output.hits[0].line, 2)
assert.equal(output.hits[0].kind, 'regex')
const read = await runtime.read.execute({ ref: output.hits[0].ref }, exec)
assert.equal(read.file_path, source)
assert.equal(read.offset, 2)

const remoteExec = { ...exec, host: { id: 'ssh:test', cwd: '/remote/repo' } }
const remote = JSON.parse(await runtime.search.execute({ query: 'alpha', mode: 'exact' }, remoteExec))
assert.equal(remote.indexStatus, 'remote-bypass')
await assert.rejects(() => runtime.search.execute({ query: 'alpha', mode: 'semantic' }, remoteExec), /SEMANTIC_DISABLED/)
await assert.rejects(() => runtime.search.execute({ query: 'alpha', mode: 'semantic' }, exec), /SEMANTIC_DISABLED\b[\s\S]*$/)
assert.equal(calls.length, 2)
assert.equal(remote.hits[0].ref, null)
await runtime.search.execute({ query: 'a.b', mode: 'exact' }, remoteExec)
assert.equal(calls[2].args.pattern, 'a\\.b')
await runtime.dispose()
console.log('ok native and remote grep fallback preserve canonical coverage')