import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { createSearchTools } from '../../lib/search/tools.js'

const checkout = process.env.DSH_CHECKOUT
assert.ok(checkout, 'DSH_CHECKOUT is required')
const dsh = await import(pathToFileURL(path.join(checkout, 'node_modules', '@deepseek-ai', 'dsh-tool-fs-search', 'lib', 'index.js')).href)
const args = Object.fromEntries(process.argv.slice(2).map(value => value.replace(/^--/, '').split('=')))
const scale = Number(args.scale || 0)
let repo = path.resolve(args.repo || '.')
if (scale > 0) {
  repo = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-search-bench-')), 'repo')
  fs.mkdirSync(repo, { recursive: true })
  for (let index = 0; index < scale; index++) {
    const name = index === scale - 1 ? 'needleToken' : `token${index % 1000}`
    fs.writeFileSync(path.join(repo, `file${String(index).padStart(5, '0')}.js`), `export function fn${index}() { return '${name}' }\n`)
  }
  spawnSync('git', ['init', '-q'], { cwd: repo })
  console.log(`generated ${scale} files at ${repo}`)
}
const query = scale ? 'needleToken' : (args.query || 'createJobsStore')
const symbolQuery = args.symbolQuery || query
const scope = args.path ? { path: args.path } : {}
let originalGrep
const ctx = {
  tools: { register(definition) { originalGrep = definition } },
  on() {}, inject() {}, get() { return null }, logger: { warn() {} },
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
      return { done, collected: {
        stdout: { readFrom: () => ({ text: stdout, lossy: false }) },
        stderr: { readFrom: () => ({ text: stderr, lossy: false }) },
      } }
    },
  },
}
dsh.applyGrepTool(ctx, {
  maxMatches: 250, maxLineBytes: 2000, maxMetaBytes: 65536,
  rawOutputMaxBytes: 20000000, graceMs: 3000, stderrMaxBytes: 65536, timeoutMs: 30000,
})
const python = process.platform === 'win32' ? path.resolve('.probe-fsoft/venv/Scripts/python.exe') : path.resolve('.probe-fsoft/venv/bin/python')
const cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-search-bench-cache-'))
const runtime = createSearchTools({
  cacheRoot,
  config: { searchEnabled: true, nativeEnginePython: python, searchIndexWaitMs: 120000 },
  originalRead: { execute: async args => args },
  originalGrep,
})
const exec = { agent: { session: { header: { cwd: repo } } }, signal: new AbortController().signal }
const literal = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const time = async callback => {
  const start = performance.now()
  const value = await callback()
  return { value, ms: performance.now() - start }
}
const coldExact = await time(() => runtime.search.execute({ query, mode: 'exact', limit: 100, ...scope }, exec))
let coldStructureMs = null
if (!scale) {
  const cold = await time(() => runtime.search.execute({ query: symbolQuery, mode: 'symbol', ...scope }, exec))
  coldStructureMs = cold.ms
}
const iterations = Number(args.iterations || 30)
const samples = { native: [], indexed: [] }
for (let index = 0; index < iterations; index++) {
  const nativeCall = () => time(() => originalGrep.execute({ pattern: literal, ...scope }, exec))
  const indexCall = () => time(() => runtime.search.execute({ query, mode: 'exact', limit: 100, ...scope }, exec))
  if (index % 2) {
    samples.native.push((await nativeCall()).ms)
    samples.indexed.push((await indexCall()).ms)
  } else {
    samples.indexed.push((await indexCall()).ms)
    samples.native.push((await nativeCall()).ms)
  }
}
const native = await originalGrep.execute({ pattern: literal, ...scope }, exec)
const indexed = JSON.parse(await runtime.search.execute({ query, mode: 'exact', limit: 100, ...scope }, exec))
const normalize = matches => matches.map(match => `${match.path.replaceAll('\\', '/')}:${match.lineNumber || match.line}`).sort()
assert.ok(native.matches.length <= 100, `benchmark query has ${native.matches.length} hits; choose one within the indexed cap`)
assert.deepEqual(normalize(indexed.hits), normalize(native.matches), 'indexed and native exact hits differ')
const percentile = (values, fraction) => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * fraction))]
}
const summary = values => ({
  p50: Math.round(percentile(values, 0.5) * 100) / 100,
  p95: Math.round(percentile(values, 0.95) * 100) / 100,
  min: Math.round(Math.min(...values) * 100) / 100,
  max: Math.round(Math.max(...values) * 100) / 100,
})
const nativeP50 = percentile(samples.native, 0.5)
const indexedP50 = percentile(samples.indexed, 0.5)
const nativeP95 = percentile(samples.native, 0.95)
const indexedP95 = percentile(samples.indexed, 0.95)
const p50Speedup = nativeP50 / indexedP50
const p95Regression = (indexedP95 - nativeP95) / nativeP95
console.log(JSON.stringify({
  repo, query, symbolQuery, path: args.path || null, iterations,
  coldExactMs: Math.round(coldExact.ms * 100) / 100,
  coldStructureMs: coldStructureMs === null ? null : Math.round(coldStructureMs * 100) / 100,
  native: summary(samples.native), indexed: summary(samples.indexed),
  p50Speedup: Math.round(p50Speedup * 100) / 100,
  p95Regression: Math.round(p95Regression * 10000) / 10000,
  exactHits: indexed.hits.length,
}, null, 2))
await runtime.dispose()
for (const dir of [cacheRoot, scale > 0 ? path.dirname(repo) : null].filter(Boolean)) {
  if (process.platform === 'win32') spawnSync('cmd', ['/d', '/c', 'rd', '/s', '/q', dir], { windowsHide: true })
  else fs.rmSync(dir, { recursive: true, force: true })
}
assert.ok(p50Speedup >= 1.5, `p50 speedup ${p50Speedup}`)
assert.ok(p95Regression <= 0.1, `p95 regression ${p95Regression}`)