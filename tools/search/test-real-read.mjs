import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createSearchTools } from '../../lib/search/tools.js'

const checkout = process.env.DSH_CHECKOUT
assert.ok(checkout, 'DSH_CHECKOUT is required for the real DSH read test')
const dsh = await import(pathToFileURL(path.join(checkout, 'node_modules', '@deepseek-ai', 'dsh-tool-fs', 'lib', 'index.js')).href)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-search-real-read-'))
const repo = path.join(tmp, 'repo')
fs.mkdirSync(repo, { recursive: true })
const source = path.join(repo, 'value.js')
fs.writeFileSync(source, 'const first = 1\nconst alphabet = 2\n')
let originalRead
const observations = []
const ctx = {
  tools: { register(definition) { if (definition.name === 'read') originalRead = definition } },
  inject() {},
  systemPrompt: { section() {}, getSectionOrder: () => 0 },
  emit(name, target, info, exec) { observations.push({ name, target, info, exec }) },
  workingDirectory: { ensure: async () => repo },
  fs: {
    async resolve(requested, options) {
      const absolute = path.resolve(options.cwd, requested)
      return { path: absolute, displayPath: absolute }
    },
    async stat(target) {
      const stat = fs.statSync(target.path)
      return { type: 'file', size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs }
    },
    async readText(target) { return fs.readFileSync(target.path, 'utf8') },
    processPath(target) { return target.path },
  },
}
dsh.apply(ctx, {
  read: true, readImage: false, write: false, edit: false, applyPatch: false,
  readLimit: 2000, readMaxLineLength: 2000, readMaxBytes: 51200, readStreamMinSize: 10485760,
})
assert.ok(originalRead)
const originalGrep = { execute: async () => { throw new Error('not needed') } }
const runtime = createSearchTools({
  cacheRoot: path.join(tmp, 'cache'),
  config: { searchEnabled: true },
  originalRead,
  originalGrep,
})
const exec = { agent: { session: { header: { cwd: repo } } }, signal: new AbortController().signal }
const result = JSON.parse(await runtime.search.execute({ query: 'alphabet', mode: 'exact' }, exec))
const read = await runtime.read.execute({ ref: result.hits[0].ref }, exec)
assert.equal(read.offset, 2)
assert.equal(read.lines.length, 1)
assert.equal(read.lines[0].number, 2)
assert.match(read.lines[0].text, /alphabet/)
assert.ok(observations.some(item => item.name === 'fs/observed' && item.info.kind === 'present'))
const refRendered = runtime.read.output.render({ ref: result.hits[0].ref }, read)
assert.match(refRendered[0].text, /<path>/)
assert.match(refRendered[0].text, /2: const alphabet = 2/)
const direct = await runtime.read.execute({ file_path: source }, exec)
assert.equal(direct.offset, 1)
assert.equal(direct.lines[0].number, 1)
const directRendered = runtime.read.output.render({ file_path: source }, direct)
assert.match(directRendered[0].text, /1: const first = 1/)
const { encodeSearchRef, hashFileContent } = await import('../../lib/search/refs.js')
const bigPath = path.join(repo, 'big.txt')
fs.writeFileSync(bigPath, Array.from({ length: 120 }, (_, index) => `line${index + 1} ${'x'.repeat(1200)}`).join('\n') + '\n')
const bigDigest = await hashFileContent(bigPath)
const bigRef = encodeSearchRef({ path: 'big.txt', line: 1, endLine: 120, contentHash: bigDigest.fullHash })
const bigRead = await runtime.read.execute({ ref: bigRef }, exec)
assert.ok(bigRead.lines.length < 120, '原生 read 必须被字节上限截断')
const bigRendered = runtime.read.output.render({ ref: bigRef }, bigRead)
assert.ok(bigRendered[0].text.includes('Output capped.'), 'ref 渲染必须保留字节截断提示')
await runtime.dispose()
console.log('ok real DSH read ref offset defaults and observations')