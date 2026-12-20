import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-search-loads-'))
const log = path.join(tmp, 'loads.txt')
fs.writeFileSync(log, '')
const root = path.resolve('.')
const indexUrl = pathToFileURL(path.join(root, 'index.js')).href
const loaderUrl = pathToFileURL(path.join(root, 'tools', 'search', 'observe-loads.mjs')).href
const script = `const { installSearchTools } = await import(${JSON.stringify(indexUrl)}); await installSearchTools({ on() {} }, { searchEnabled: false })`
const result = spawnSync(process.execPath, ['--experimental-loader', loaderUrl, '--input-type=module', '-e', script], {
  env: { ...process.env, CW_LOAD_LOG: log }, encoding: 'utf8',
})
assert.equal(result.status, 0, result.stderr)
const loaded = fs.readFileSync(log, 'utf8')
assert.equal(/lib[\\/]search[\\/]/.test(loaded), false, loaded)
console.log('ok loader proves disabled search loads no search module')