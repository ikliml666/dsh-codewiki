import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSearchTools } from '../../lib/search/tools.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-search-freshness-'))
const repo = path.join(tmp, 'repo')
fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
const source = path.join(repo, 'src', 'value.js')
fs.writeFileSync(source, 'export const alphabet = 1\n')
const exec = { agent: { session: { header: { cwd: repo } } }, signal: new AbortController().signal }
const runtime = createSearchTools({
  cacheRoot: path.join(tmp, 'cache'),
  config: { searchEnabled: true },
  originalRead: { execute: async args => args },
  originalGrep: { execute: async () => { throw new Error('unexpected grep fallback') } },
})
const search = async query => JSON.parse(await runtime.search.execute({ query, mode: 'exact' }, exec))

const initial = await search('alphabet')
assert.equal(initial.hits.length, 1)
const staleRef = initial.hits[0].ref
fs.writeFileSync(source, 'export const freshToken = 2\n')
await assert.rejects(runtime.read.execute({ ref: staleRef }, exec), /STALE_SEARCH_RESULT/)
assert.equal((await search('alphabet')).hits.length, 0)
assert.equal((await search('freshToken')).hits.length, 1)

const renamed = path.join(repo, 'src', 'renamed.js')
fs.renameSync(source, renamed)
const afterRename = await search('freshToken')
assert.deepEqual(afterRename.hits.map(hit => hit.path), ['src/renamed.js'])
await assert.rejects(runtime.read.execute({ ref: staleRef }, exec), /STALE_SEARCH_RESULT/)
fs.unlinkSync(renamed)
assert.equal((await search('freshToken')).hits.length, 0)
await runtime.dispose()
console.log('ok edits renames deletes and stale refs are freshness checked')