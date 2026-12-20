import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSearchTools } from '../../lib/search/tools.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-search-pages-'))
const repo = path.join(tmp, 'repo')
fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
fs.mkdirSync(path.join(repo, 'other'), { recursive: true })
fs.writeFileSync(path.join(repo, 'src', 'one.js'), 'const sharedToken = 1\n')
fs.writeFileSync(path.join(repo, 'src', 'two.ts'), 'const sharedToken = 2\n')
fs.writeFileSync(path.join(repo, 'other', 'three.js'), 'const sharedToken = 3\n')
const runtime = createSearchTools({
  cacheRoot: path.join(tmp, 'cache'),
  config: { searchEnabled: true },
  originalRead: { execute: async args => args },
  originalGrep: { execute: async () => { throw new Error('indexed search must not use grep') } },
})
const exec = { agent: { session: { header: { cwd: repo } } }, signal: new AbortController().signal }
const search = async args => JSON.parse(await runtime.search.execute({ query: 'sharedToken', mode: 'exact', ...args }, exec))

const scoped = await search({ path: 'src' })
assert.deepEqual(scoped.hits.map(hit => hit.path), ['src/one.js', 'src/two.ts'])
const included = await search({ include: '*.ts' })
assert.deepEqual(included.hits.map(hit => hit.path), ['src/two.ts'])
await assert.rejects(search({ path: '../outside' }), /PATH_OUTSIDE_WORKSPACE/)

const first = await search({ limit: 1 })
assert.equal(first.hits.length, 1)
assert.ok(first.nextCursor)
const second = await search({ limit: 1, cursor: first.nextCursor })
assert.equal(second.hits.length, 1)
assert.notEqual(first.hits[0].path, second.hits[0].path)
const third = await search({ limit: 1, cursor: second.nextCursor })
assert.equal(third.hits.length, 1)
assert.equal(third.nextCursor, null)
fs.appendFileSync(path.join(repo, 'src', 'one.js'), 'const changed = 4\n')
await assert.rejects(search({ limit: 1, cursor: second.nextCursor }), /STALE_SEARCH_RESULT/)
await runtime.dispose()
console.log('ok scoped search and revision checked opaque pagination')