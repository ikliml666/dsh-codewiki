import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createSearchTools } from '../../lib/search/tools.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-search-surface-'))
const repo = path.join(tmp, 'repo')
fs.mkdirSync(repo, { recursive: true })
spawnSync('git', ['init', '-q'], { cwd: repo })
fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored.js\n')
fs.writeFileSync(path.join(repo, 'visible.js'), 'const surfaceToken = 1\n')
fs.writeFileSync(path.join(repo, 'ignored.js'), 'const surfaceToken = 2\n')
fs.writeFileSync(path.join(repo, 'chinese.md'), '# 检索\n运行时索引提升搜索准确率。\n')
const runtime = createSearchTools({
  cacheRoot: path.join(tmp, 'cache'),
  config: { searchEnabled: true },
  originalRead: { execute: async args => args },
  originalGrep: { execute: async () => { throw new Error('indexed surface search must not use grep') } },
})
const exec = { agent: { session: { header: { cwd: repo } } }, signal: new AbortController().signal }
const exact = JSON.parse(await runtime.search.execute({ query: 'surfaceToken', mode: 'exact' }, exec))
assert.deepEqual(exact.hits.map(hit => hit.path), ['visible.js'])
const chinese = JSON.parse(await runtime.search.execute({ query: '索引 准确率', mode: 'auto' }, exec))
assert.ok(chinese.hits.some(hit => hit.path === 'chinese.md'), JSON.stringify(chinese))
await runtime.dispose()
console.log('ok gitignore surface and Chinese lexical retrieval')