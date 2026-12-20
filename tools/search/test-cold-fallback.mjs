import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSearchTools } from '../../lib/search/tools.js'
import { WorkspaceIndex } from '../../lib/search/store.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-search-cold-'))
const repo = path.join(tmp, 'repo')
fs.mkdirSync(repo, { recursive: true })
const source = path.join(repo, 'value.js')
fs.writeFileSync(source, 'const coldToken = 1\n')
let grepCalls = 0
const originalGrep = {
  async execute() {
    grepCalls += 1
    return { matches: [{ path: source, lineNumber: 1, line: 'const coldToken = 1' }], incomplete: '' }
  },
}
const runtime = createSearchTools({
  cacheRoot: path.join(tmp, 'cache'),
  config: { searchEnabled: true, searchIndexWaitMs: 5 },
  originalRead: { execute: async args => args },
  originalGrep,
  indexFactory(workspace, cacheRoot, corpus) {
    const index = new WorkspaceIndex(workspace, cacheRoot, corpus)
    const reconcile = index.reconcile.bind(index)
    index.reconcile = async () => {
      await new Promise(resolve => setTimeout(resolve, 50))
      return reconcile()
    }
    return index
  },
})
const exec = { agent: { session: { header: { cwd: repo } } }, signal: new AbortController().signal }
const result = JSON.parse(await runtime.search.execute({ query: 'coldToken', mode: 'exact' }, exec))
assert.equal(grepCalls, 1)
assert.equal(result.indexStatus, 'building')
assert.equal(result.hits.length, 1)
await runtime.dispose()
console.log('ok cold exact search falls back while indexing continues')