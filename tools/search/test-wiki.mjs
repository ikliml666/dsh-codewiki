import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSearchTools } from '../../lib/search/tools.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-search-wiki-'))
const repo = path.join(tmp, 'repo')
fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
fs.mkdirSync(path.join(repo, '.codewiki', 'modules'), { recursive: true })
fs.mkdirSync(path.join(repo, '.codewiki', '_native-state'), { recursive: true })
fs.writeFileSync(path.join(repo, 'src', 'engine.js'), '// generation pipeline entry\n')
fs.writeFileSync(path.join(repo, '.codewiki', 'modules', 'engine.md'), '# Engine\nThe generation pipeline preserves module boundaries.\n')
fs.writeFileSync(path.join(repo, '.codewiki', '_native-state', 'private.md'), 'generation pipeline internal state\n')
fs.writeFileSync(path.join(repo, 'CodeWiki.md'), '# Wiki\nSee the generation pipeline module.\n')
const runtime = createSearchTools({
  cacheRoot: path.join(tmp, 'cache'),
  config: { searchEnabled: true },
  originalRead: { execute: async args => args },
  originalGrep: { execute: async () => { throw new Error('indexed wiki search must not use grep') } },
})
const exec = { agent: { session: { header: { cwd: repo } } }, signal: new AbortController().signal }
const search = async args => JSON.parse(await runtime.search.execute({ query: 'generation pipeline', ...args }, exec))

const code = await search({ mode: 'exact', corpus: 'code' })
assert.deepEqual(code.hits.map(hit => hit.path), ['CodeWiki.md', 'src/engine.js'])
const wiki = await search({ mode: 'exact', corpus: 'wiki' })
assert.deepEqual(wiki.hits.map(hit => hit.path), ['.codewiki/modules/engine.md', 'CodeWiki.md'])
assert.ok(wiki.hits.every(hit => !hit.path.includes('_native-state')))
const shortWiki = await search({ query: '#', mode: 'exact', corpus: 'wiki' })
assert.ok(shortWiki.hits.length >= 2)
const both = await search({ mode: 'auto', corpus: 'both' })
assert.ok(both.hits.some(hit => hit.path === 'src/engine.js'))
assert.ok(both.hits.some(hit => hit.path === '.codewiki/modules/engine.md'))
const read = await runtime.read.execute({ ref: wiki.hits[0].ref }, exec)
assert.equal(read.offset, 2)
await runtime.dispose()
console.log('ok independent wiki collection and explicit both fusion')