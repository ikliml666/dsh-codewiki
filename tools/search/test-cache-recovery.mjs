import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSearchTools } from '../../lib/search/tools.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-search-recovery-'))
const repo = path.join(tmp, 'repo')
const cacheRoot = path.join(tmp, 'cache')
fs.mkdirSync(repo, { recursive: true })
fs.writeFileSync(path.join(repo, 'value.js'), 'const durableToken = 1\n')
const exec = { agent: { session: { header: { cwd: repo } } }, signal: new AbortController().signal }
const originalRead = { execute: async args => args }
const originalGrep = { execute: async () => { throw new Error('recovered index must not use grep') } }
const first = createSearchTools({ cacheRoot, config: { searchEnabled: true }, originalRead, originalGrep })
assert.equal(JSON.parse(await first.search.execute({ query: 'durableToken', mode: 'exact' }, exec)).hits.length, 1)
await first.dispose()
const workspaceCache = path.join(cacheRoot, fs.readdirSync(cacheRoot)[0])
const database = path.join(workspaceCache, 'index.sqlite')
fs.writeFileSync(database, 'not a sqlite database')
const second = createSearchTools({ cacheRoot, config: { searchEnabled: true }, originalRead, originalGrep })
const recovered = JSON.parse(await second.search.execute({ query: 'durableToken', mode: 'exact' }, exec))
assert.equal(recovered.hits.length, 1)
assert.equal(recovered.hits[0].path, 'value.js')
assert.ok(fs.readdirSync(workspaceCache).some(file => file.startsWith('index.sqlite.corrupt-')))
await second.dispose()
console.log('ok corrupt sqlite cache is quarantined and rebuilt')