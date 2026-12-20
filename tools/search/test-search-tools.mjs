import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSearchTools } from '../../lib/search/tools.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-search-tools-'))
const repo = path.join(tmp, 'repo')
fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
fs.writeFileSync(path.join(repo, 'src', 'math.js'), [
  'export function add(a, b) {',
  '  const alphabet = String(a) + String(b)',
  '  return alphabet',
  '}',
  '',
].join('\n'))
const cacheRoot = path.join(tmp, 'cache')
const exec = {
  agent: { session: { header: { cwd: repo } } },
  signal: new AbortController().signal,
}
const originalRead = {
  async execute(args) {
    return { delegated: true, args }
  },
}
const originalGrep = {
  async execute() { throw new Error('indexed exact search must not delegate to grep') },
}

const runtime = createSearchTools({ cacheRoot, originalRead, originalGrep, config: { searchEnabled: true } })
const output = await runtime.search.execute({ query: 'alphabet', mode: 'exact' }, exec)
const result = JSON.parse(output)
assert.equal(result.hits.length, 2)
assert.equal(result.hits[0].path, 'src/math.js')
assert.equal(result.hits[0].line, 2)
assert.equal(result.indexStatus, 'ready')
const readResult = await runtime.read.execute({ ref: result.hits[0].ref }, exec)
assert.equal(readResult.delegated, true)
assert.equal(readResult.args.file_path, path.join(repo, 'src', 'math.js'))
assert.equal(readResult.args.offset, 2)
assert.equal(readResult.args.limit, 1)
await runtime.dispose()
console.log('ok exact search returns a readable current-workspace ref')
