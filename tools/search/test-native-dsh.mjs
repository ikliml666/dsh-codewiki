import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { createSearchTools } from '../../lib/search/tools.js'

const checkout = process.env.DSH_CHECKOUT
assert.ok(checkout, 'DSH_CHECKOUT is required for the real DSH grep test')
const dsh = await import(pathToFileURL(path.join(checkout, 'node_modules', '@deepseek-ai', 'dsh-tool-fs-search', 'lib', 'index.js')).href)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-search-native-dsh-'))
const repo = path.join(tmp, 'repo')
fs.mkdirSync(repo, { recursive: true })
fs.writeFileSync(path.join(repo, 'one.js'), 'const literal = "a.b"\n')
fs.writeFileSync(path.join(repo, 'two.js'), 'const wildcard = "aXb"\n')
let originalGrep
const ctx = {
  tools: { register(definition) { originalGrep = definition } },
  on() {},
  inject() {},
  get() { return null },
  logger: { warn() {} },
  workingDirectory: { ensure: async () => repo },
  subprocess: {
    async spawn(spec) {
      const child = spawn(spec.argv[0], spec.argv.slice(1), { cwd: spec.cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', chunk => { stdout += chunk })
      child.stderr.on('data', chunk => { stderr += chunk })
      const abort = () => child.kill()
      spec.signal?.addEventListener('abort', abort, { once: true })
      const done = new Promise(resolve => child.on('close', (exitCode, signal) => {
        spec.signal?.removeEventListener('abort', abort)
        resolve({ exitCode, signal })
      }))
      return {
        done,
        collected: {
          stdout: { readFrom: () => ({ text: stdout, lossy: false }) },
          stderr: { readFrom: () => ({ text: stderr, lossy: false }) },
        },
      }
    },
  },
}
dsh.applyGrepTool(ctx, {
  maxMatches: 250, maxLineBytes: 2000, maxMetaBytes: 65536,
  rawOutputMaxBytes: 20000000, graceMs: 3000, stderrMaxBytes: 65536, timeoutMs: 30000,
})
assert.ok(originalGrep)
const exec = { agent: { session: { header: { cwd: repo } } }, signal: new AbortController().signal }
const runtime = createSearchTools({
  cacheRoot: path.join(tmp, 'cache'),
  config: { searchEnabled: true },
  originalRead: { execute: async args => args },
  originalGrep,
})
const native = await originalGrep.execute({ pattern: 'a\\.b' }, exec)
const indexed = JSON.parse(await runtime.search.execute({ query: 'a.b', mode: 'exact' }, exec))
const normalize = matches => matches.map(match => `${match.path.replaceAll('\\', '/')}:${match.lineNumber || match.line}`).sort()
assert.deepEqual(normalize(indexed.hits), normalize(native.matches))
const regex = JSON.parse(await runtime.search.execute({ query: 'a.b', mode: 'regex' }, exec))
assert.equal(regex.hits.length, 2)
assert.equal(regex.indexStatus, 'fallback')
const shortExact = JSON.parse(await runtime.search.execute({ query: 'a.', mode: 'exact' }, exec))
assert.equal(shortExact.hits.length, 1)
assert.equal(shortExact.hits[0].path, 'one.js')
await runtime.dispose()
console.log('ok real DSH grep parity and regex delegation')