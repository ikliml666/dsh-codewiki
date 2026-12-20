import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSearchTools } from '../../lib/search/tools.js'
import { MAX_FILE_BYTES } from '../../lib/search/store.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-search-lifecycle-review-'))
const repo = path.join(tmp, 'repo')
fs.mkdirSync(repo, { recursive: true })
fs.writeFileSync(path.join(repo, 'a.js'), 'const alphaTarget = 1\n')
fs.writeFileSync(path.join(repo, 'b.js'), 'const alphaTarget = 2\n')
const exec = { agent: { session: { header: { cwd: repo } } }, signal: new AbortController().signal }

// 已取消的调用不得启动共享分析。
let analyzeCalls = 0
const aborted = new AbortController()
aborted.abort()
const noStart = createSearchTools({
  cacheRoot: path.join(tmp, 'cache-a'),
  config: { searchEnabled: true },
  originalRead: { execute: async args => args },
  originalGrep: { execute: async () => ({ matches: [] }) },
  analyzeWorkspace: async () => { analyzeCalls += 1; throw new Error('must not run') },
})
await assert.rejects(() => noStart.search.execute({ query: 'alphaTarget', mode: 'symbol' }, { ...exec, signal: aborted.signal }), /ABORTED/)
assert.equal(analyzeCalls, 0)
await noStart.dispose()

// 结构就绪改变 revision：旧游标不能继续翻页。
let attempt = 0
let readArgs = null
const cursorRuntime = createSearchTools({
  cacheRoot: path.join(tmp, 'cache-b'),
  config: { searchEnabled: true },
  originalRead: { execute: async args => { readArgs = args; return args } },
  originalGrep: { execute: async () => ({ matches: [] }) },
  analyzeWorkspace: async () => {
    attempt += 1
    if (attempt === 1) throw new Error('INDEX_NOT_READY: unavailable')
    return {
      schemaVersion: 1,
      components: [{ id: 'a.js::alphaTarget', name: 'alphaTarget', component_type: 'function', relative_path: 'a.js', start_line: 1, end_line: 2500, language: 'javascript' }],
      calls: [], coverage: {},
    }
  },
})
const first = JSON.parse(await cursorRuntime.search.execute({ query: 'alphaTarget', mode: 'auto', limit: 1 }, exec))
assert.equal(first.indexStatus, 'degraded')
assert.ok(first.nextCursor)
await assert.rejects(() => cursorRuntime.search.execute({ query: 'alphaTarget', mode: 'auto', limit: 1, cursor: first.nextCursor }, exec), /STALE_SEARCH_RESULT/)
const symbol = JSON.parse(await cursorRuntime.search.execute({ query: 'alphaTarget', mode: 'symbol' }, exec))
assert.equal(symbol.hits.length, 1)
await cursorRuntime.read.execute({ ref: symbol.hits[0].ref }, exec)
assert.equal(readArgs.offset, 1)
assert.equal(readArgs.limit, 2000)
await cursorRuntime.dispose()

// 超过索引上限的文件触发 exact 回退，不返回截断集合。
const bigRepo = path.join(tmp, 'big')
fs.mkdirSync(bigRepo, { recursive: true })
fs.writeFileSync(path.join(bigRepo, 'big.txt'), 'x'.repeat(MAX_FILE_BYTES + 32) + '\nbigNeedle\n')
let grepCalls = 0
const bigRuntime = createSearchTools({
  cacheRoot: path.join(tmp, 'cache-c'),
  config: { searchEnabled: true },
  originalRead: { execute: async args => args },
  originalGrep: { execute: async () => { grepCalls += 1; return { matches: [{ path: path.join(bigRepo, 'big.txt'), lineNumber: 1, line: 'native' }] } } },
})
const bigResult = JSON.parse(await bigRuntime.search.execute({ query: 'bigNeedle', mode: 'exact' }, { ...exec, agent: { session: { header: { cwd: bigRepo } } } }))
assert.equal(grepCalls, 1)
assert.equal(bigResult.indexStatus, 'fallback')
assert.equal(bigResult.coverage.source, 'native-grep')
assert.ok(bigResult.hits[0].ref)
const bigFile = path.join(bigRepo, 'big.txt')
const bigFd = fs.openSync(bigFile, 'r+')
fs.writeSync(bigFd, Buffer.from('Y'), 0, 1, MAX_FILE_BYTES + 10)
fs.closeSync(bigFd)
await assert.rejects(bigRuntime.read.execute({ ref: bigResult.hits[0].ref }, { ...exec, agent: { session: { header: { cwd: bigRepo } } } }), /STALE_SEARCH_RESULT/)
await bigRuntime.dispose()

// corpus=both 时 wiki 索引存在超大文件也要回退原生，避免漏掉 16MiB 之后的命中。
const wikiBigRepo = path.join(tmp, 'wiki-big')
fs.mkdirSync(path.join(wikiBigRepo, '.codewiki', 'modules'), { recursive: true })
fs.writeFileSync(path.join(wikiBigRepo, '.codewiki', 'modules', 'huge.md'), 'x'.repeat(MAX_FILE_BYTES + 32) + '\nbigWikiToken\n')
let wikiGrepCalls = 0
const wikiBigRuntime = createSearchTools({
  cacheRoot: path.join(tmp, 'cache-d'),
  config: { searchEnabled: true },
  originalRead: { execute: async args => args },
  originalGrep: { execute: async () => { wikiGrepCalls += 1; return { matches: [] } } },
})
const wikiBigExec = { ...exec, agent: { session: { header: { cwd: wikiBigRepo } } } }
const bothBig = JSON.parse(await wikiBigRuntime.search.execute({ query: 'bigWikiToken', mode: 'exact', corpus: 'both' }, wikiBigExec))
assert.equal(wikiGrepCalls, 2, 'both fallback greps root and .codewiki')
assert.equal(bothBig.indexStatus, 'fallback')
await wikiBigRuntime.dispose()

// 非 UTF-8 文本的索引 hash 与引用 hash 必须同口径，命中后读取不能误报 STALE。
const encRepo = path.join(tmp, 'encoding')
fs.mkdirSync(encRepo, { recursive: true })
fs.writeFileSync(path.join(encRepo, 'gbk.txt'), Buffer.concat([Buffer.from([0x81, 0x40]), Buffer.from('\nalphaToken\n')]))
let readCalls = 0
const encRuntime = createSearchTools({
  cacheRoot: path.join(tmp, 'cache-e'),
  config: { searchEnabled: true },
  originalRead: { execute: async args => { readCalls += 1; return { path: args.file_path, offset: args.offset, limit: args.limit, lines: [] } } },
  originalGrep: { execute: async () => { throw new Error('must not use grep') } },
})
const encExec = { ...exec, agent: { session: { header: { cwd: encRepo } } } }
const encResult = JSON.parse(await encRuntime.search.execute({ query: 'alphaToken', mode: 'exact' }, encExec))
assert.equal(encResult.hits.length, 1)
await encRuntime.read.execute({ ref: encResult.hits[0].ref }, encExec)
assert.equal(readCalls, 1)
await encRuntime.dispose()
console.log('ok aborted before analyze cursor revision ref clamp oversized both-fallback encoding')