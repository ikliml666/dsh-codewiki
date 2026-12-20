import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { createSearchTools } from '../../lib/search/tools.js'

const checkout = process.env.DSH_CHECKOUT
assert.ok(checkout, 'DSH_CHECKOUT is required')
const load = name => import(pathToFileURL(path.join(checkout, 'node_modules', '@deepseek-ai', name, 'lib', 'index.js')).href)
const searchDsh = await load('dsh-tool-fs-search')
const fsDsh = await load('dsh-tool-fs')
const repos = [
  { root: path.resolve('.'), path: 'lib', pattern: /^export (?:async )?function ([A-Za-z_$][\w$]*)/ },
  { root: path.resolve('.probe-fsoft/src'), path: 'codewiki/src', pattern: /^(?:class|def) ([A-Za-z_][\w]*)/ },
]
let currentRepo = repos[0].root
let originalGrep
let originalRead
const ctx = {
  tools: { register(definition) {
    if (definition.name === 'grep') originalGrep = definition
    if (definition.name === 'read') originalRead = definition
  } },
  on() {}, inject() {}, get() { return null }, logger: { warn() {} }, emit() {},
  workingDirectory: { ensure: async () => currentRepo },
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
searchDsh.applyGrepTool(ctx, {
  maxMatches: 250, maxLineBytes: 2000, maxMetaBytes: 65536,
  rawOutputMaxBytes: 20000000, graceMs: 3000, stderrMaxBytes: 65536, timeoutMs: 30000,
})
fsDsh.apply(ctx, {
  read: true, readImage: false, write: false, edit: false, applyPatch: false,
  readLimit: 2000, readMaxLineLength: 2000, readMaxBytes: 51200, readStreamMinSize: 10485760,
})
const python = process.platform === 'win32' ? path.resolve('.probe-fsoft/venv/Scripts/python.exe') : path.resolve('.probe-fsoft/venv/bin/python')
const runtime = createSearchTools({
  cacheRoot: path.join(os.tmpdir(), 'cw-search-task-cache'),
  config: { searchEnabled: true, nativeEnginePython: python, searchIndexWaitMs: 120000 },
  originalRead, originalGrep,
})
const exec = { agent: { session: { header: { cwd: currentRepo } } }, signal: new AbortController().signal }
const normalize = value => value.replaceAll('\\', '/')
const tasks = []
for (const repo of repos) {
  currentRepo = repo.root
  exec.agent.session.header.cwd = currentRepo
  const definitions = await originalGrep.execute({ pattern: repo.pattern.source, path: repo.path }, exec)
  const grouped = new Map()
  for (const match of definitions.matches) {
    const name = match.line.match(repo.pattern)?.[1]
    if (!name) continue
    const item = { repo, query: name, path: normalize(match.path), line: match.lineNumber }
    if (!grouped.has(name)) grouped.set(name, [])
    grouped.get(name).push(item)
  }
  const eligible = []
  for (const group of grouped.values()) {
    if (group.length !== 1) continue
    const task = group[0]
    const references = await originalGrep.execute({ pattern: task.query, path: repo.path }, exec)
    const files = new Set(references.matches.map(match => normalize(match.path)))
    if (files.size >= 3) eligible.push(task)
  }
  eligible.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line)
  tasks.push(...eligible.slice(0, 12).map((task, index) => ({ ...task, mode: index % 2 ? 'auto' : 'symbol' })))
}
assert.equal(tasks.length, 24, `expected 24 unambiguous multi-file tasks, got ${tasks.length}`)
const results = []
const repeats = Number(process.env.CW_TASK_REPEAT || 1)
for (let run = 0; run < repeats; run++) {
for (const task of tasks) {
  currentRepo = task.repo.root
  exec.agent.session.header.cwd = currentRepo
  const native = await originalGrep.execute({ pattern: task.query, path: task.repo.path }, exec)
  let baselineCalls = 1
  let baselineFound = false
  const files = [...new Set(native.matches.map(match => normalize(match.path)))]
  for (const file of files) {
    await originalRead.execute({ file_path: path.resolve(currentRepo, file) }, exec)
    baselineCalls += 1
    if (file === task.path) { baselineFound = true; break }
  }
  const indexed = JSON.parse(await runtime.search.execute({
    query: task.query, mode: task.mode, corpus: 'code', path: task.repo.path, limit: 20,
  }, exec))
  let indexedCalls = 1
  let indexedFound = false
  let rank = null
  for (const [hitIndex, hit] of indexed.hits.entries()) {
    await runtime.read.execute({ ref: hit.ref }, exec)
    indexedCalls += 1
    if (hit.path === task.path && hit.line === task.line) {
      indexedFound = true
      rank = hitIndex + 1
      break
    }
  }
  results.push({
    run, repo: path.basename(currentRepo), query: task.query, mode: task.mode,
    expected: `${task.path}:${task.line}`, baselineCalls, indexedCalls, baselineFound, indexedFound,
    rank, recallAt10: rank !== null && rank <= 10,
  })
}
}
const median = values => {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}
const baselineMedian = median(results.map(item => item.baselineCalls))
const indexedMedian = median(results.map(item => item.indexedCalls))
const report = {
  tasks: tasks.length, runs: repeats, measurements: results.length,
  baselineMedian, indexedMedian,
  callReduction: (baselineMedian - indexedMedian) / baselineMedian,
  recallAt10: results.filter(item => item.recallAt10).length / results.length,
  allFound: results.every(item => item.indexedFound && item.baselineFound),
  results,
}
const { results: details, ...summary } = report
console.log(JSON.stringify(process.env.CW_TASK_COMPACT ? summary : report, null, 2))
if (process.env.CW_TASK_REPORT) fs.writeFileSync(process.env.CW_TASK_REPORT, JSON.stringify(report, null, 2))
await runtime.dispose()
assert.ok(report.allFound)
assert.ok(report.recallAt10 >= 0.95, `Recall@10 ${report.recallAt10}`)
assert.ok(report.callReduction >= 0.3, `call reduction ${report.callReduction}`)