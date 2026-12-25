import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { createSearchTools } from '../../lib/search/tools.js'

const checkout = process.env.DSH_CHECKOUT
assert.ok(checkout, 'DSH_CHECKOUT is required for the real DSH grep test')
const dsh = await import(pathToFileURL(path.join(checkout, 'node_modules', '@deepseek-ai', 'dsh-tool-fs-search', 'lib', 'index.js')).href)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-search-native-dsh-'))
const repo = path.join(tmp, 'repo')
fs.mkdirSync(repo, { recursive: true })
spawnSync('git', ['init', '-q'], { cwd: repo })
fs.writeFileSync(path.join(repo, '.gitignore'), 'tracked-ignored.js\n')
fs.writeFileSync(path.join(repo, 'tracked-ignored.js'), 'const trackedIgnoredNeedle = 1\n')
spawnSync('git', ['add', '-f', 'tracked-ignored.js'], { cwd: repo })
fs.writeFileSync(path.join(repo, '.ignore'), 'custom-ignored.js\nignored-dir/\n')
fs.writeFileSync(path.join(repo, 'custom-ignored.js'), 'const customIgnoredNeedle = 1\n')
fs.mkdirSync(path.join(repo, 'ignored-dir'))
fs.writeFileSync(path.join(repo, 'ignored-dir', 'secret.js'), 'const ignoredDirNeedle = 1\n')
fs.writeFileSync(path.join(repo, 'one.js'), 'const literal = "a.b"\nexport function structuralNeedle() { return 1 }\n')
fs.writeFileSync(path.join(repo, 'two.js'), 'const wildcard = "aXb"\n')
fs.mkdirSync(path.join(repo, 'vendor'))
fs.writeFileSync(path.join(repo, 'vendor', 'visible.js'), 'const vendorNeedle = 1\n')
fs.writeFileSync(path.join(repo, '.hidden.js'), 'const hiddenNeedle = 1\n')
fs.writeFileSync(path.join(repo, 'CodeWiki.md'), 'rootWikiNeedle\nwikiRegexNeedle\n')
fs.mkdirSync(path.join(repo, '.codewiki', 'modules'), { recursive: true })
fs.writeFileSync(path.join(repo, '.codewiki', 'modules', 'engine.md'), 'wikiRegexNeedle structuralNeedle\n')
fs.mkdirSync(path.join(repo, '.codewiki', '_native-state'), { recursive: true })
fs.writeFileSync(path.join(repo, '.codewiki', '_native-state', 'private.md'), 'wikiRegexNeedle\n')
fs.writeFileSync(path.join(repo, '.codewiki', '_meta.yaml'), 'wikiRegexNeedle\n')
fs.writeFileSync(path.join(repo, 'large.txt'), 'x'.repeat(600 * 1024) + '\nneedleAfterCap\n')
let originalGrep
let originalGlob
const ctx = {
  tools: { register(definition) {
    if (definition.name === 'grep') originalGrep = definition
    if (definition.name === 'glob') originalGlob = definition
  } },
  on() {},
  inject() {},
  get() { return null },
  logger: { warn() {} },
  systemPrompt: { section() {}, getSectionOrder: () => 0 },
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
dsh.applyGlobTool(ctx, {
  sampleOverCapGlobResults: true, maxResults: 100, maxMetaBytes: 65536,
  rawOutputMaxBytes: 20000000, graceMs: 3000, stderrMaxBytes: 65536, timeoutMs: 30000,
})
dsh.applyGrepTool(ctx, {
  maxMatches: 250, maxLineBytes: 2000, maxMetaBytes: 65536,
  rawOutputMaxBytes: 20000000, graceMs: 3000, stderrMaxBytes: 65536, timeoutMs: 30000,
})
assert.ok(originalGrep)
assert.ok(originalGlob)
const exec = { agent: { session: { header: { cwd: repo } } }, signal: new AbortController().signal }
const runtime = createSearchTools({
  cacheRoot: path.join(tmp, 'cache'),
  config: { searchEnabled: true, nativeEnginePython: process.platform === 'win32' ? path.resolve('.probe-fsoft/venv/Scripts/python.exe') : path.resolve('.probe-fsoft/venv/bin/python') },
  originalRead: { execute: async args => args },
  originalGrep,
  originalGlob,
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
for (const query of ['vendorNeedle', 'rootWikiNeedle', 'needleAfterCap', 'hiddenNeedle', 'trackedIgnoredNeedle', 'customIgnoredNeedle']) {
  const indexedCoverage = JSON.parse(await runtime.search.execute({ query, mode: 'exact' }, exec))
  const nativeCoverage = await originalGrep.execute({ pattern: query }, exec)
  assert.deepEqual(normalize(indexedCoverage.hits), normalize(nativeCoverage.matches), query)
}
for (const [file, query] of [['.hidden.js', 'hiddenNeedle'], ['tracked-ignored.js', 'trackedIgnoredNeedle'], ['ignored-dir', 'ignoredDirNeedle']]) {
  const explicit = JSON.parse(await runtime.search.execute({ query, mode: 'exact', path: file }, exec))
  const nativeExplicit = await originalGrep.execute({ pattern: query, path: file }, exec)
  assert.deepEqual(normalize(explicit.hits), normalize(nativeExplicit.matches), file)
}
const bothScoped = JSON.parse(await runtime.search.execute({ query: 'a\\.b|wikiRegexNeedle', mode: 'regex', corpus: 'both', path: 'vendor' }, exec))
assert.ok(bothScoped.hits.every(hit => hit.path.startsWith('vendor/')))
const largeHit = JSON.parse(await runtime.search.execute({ query: 'needleAfterCap', mode: 'exact' }, exec)).hits[0]
const largePath = path.join(repo, 'large.txt')
const largeContent = fs.readFileSync(largePath)
largeContent[0] = 121
fs.writeFileSync(largePath, largeContent)
await assert.rejects(() => runtime.read.execute({ ref: largeHit.ref }, exec), /STALE_SEARCH_RESULT/)
largeContent[0] = 120
fs.writeFileSync(largePath, largeContent)
const regexWiki = JSON.parse(await runtime.search.execute({ query: 'wikiRegexNeedle', mode: 'regex', corpus: 'wiki' }, exec))
assert.equal(regexWiki.hits.length, 2)
assert.ok(regexWiki.hits.every(hit => hit.path === 'CodeWiki.md' || hit.path.startsWith('.codewiki/')))
const regexWikiPath = JSON.parse(await runtime.search.execute({ query: 'wikiRegexNeedle', mode: 'regex', corpus: 'wiki', path: '.codewiki' }, exec))
assert.deepEqual(regexWikiPath.hits.map(hit => hit.path), ['.codewiki/modules/engine.md'])
const regexWikiFile = JSON.parse(await runtime.search.execute({ query: 'wikiRegexNeedle', mode: 'regex', corpus: 'wiki', path: '.codewiki/modules/engine.md' }, exec))
assert.deepEqual(regexWikiFile.hits.map(hit => hit.path), ['.codewiki/modules/engine.md'])
const regexWikiEntry = JSON.parse(await runtime.search.execute({ query: 'wikiRegexNeedle', mode: 'regex', corpus: 'wiki', path: 'CodeWiki.md' }, exec))
assert.deepEqual(regexWikiEntry.hits.map(hit => hit.path), ['CodeWiki.md'])
const regexBoth = JSON.parse(await runtime.search.execute({ query: 'a\\.b|wikiRegexNeedle', mode: 'regex', corpus: 'both' }, exec))
assert.equal(regexBoth.hits.length, 3)
const symbolWiki = JSON.parse(await runtime.search.execute({ query: 'structuralNeedle', mode: 'symbol', corpus: 'wiki' }, exec))
assert.equal(symbolWiki.hits.length, 1)
assert.equal(symbolWiki.hits[0].path, '.codewiki/modules/engine.md')
const symbolBoth = JSON.parse(await runtime.search.execute({ query: 'structuralNeedle', mode: 'symbol', corpus: 'both' }, exec))
assert.ok(symbolBoth.hits.some(hit => hit.path === 'one.js' && hit.kind === 'definition'))
assert.ok(symbolBoth.hits.some(hit => hit.path === '.codewiki/modules/engine.md'))
await runtime.dispose()
console.log('ok real DSH grep parity and regex delegation')