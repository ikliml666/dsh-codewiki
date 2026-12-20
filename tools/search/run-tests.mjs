import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const directory = path.dirname(fileURLToPath(import.meta.url))
const scripts = process.argv.slice(2).length
  ? process.argv.slice(2).map(file => path.resolve(file))
  : fs.readdirSync(directory).filter(file => file.startsWith('test-') && file.endsWith('.mjs')).sort()
      .map(file => path.join(directory, file))
const before = new Set(fs.readdirSync(os.tmpdir()))
try {
  for (const script of scripts) {
    const result = spawnSync(process.execPath, [script], { stdio: 'inherit', windowsHide: true })
    assert.equal(result.status, 0, `${path.basename(script)} failed with exit ${result.status}`)
  }
} finally {
  for (const entry of fs.readdirSync(os.tmpdir())) {
    if (!entry.startsWith('cw-search-') || before.has(entry)) continue
    const target = path.join(os.tmpdir(), entry)
    // Windows 上 Electron 的 fs.rmSync 可能被目录句柄卡住；cmd rd 在同一目录上可立即释放。
    const result = process.platform === 'win32'
      ? spawnSync('cmd', ['/d', '/c', 'rd', '/s', '/q', target], { stdio: 'inherit', windowsHide: true })
      : spawnSync(process.execPath, ['-e', "require('node:fs').rmSync(process.argv[1], { recursive: true, force: true })", target], { stdio: 'inherit', windowsHide: true })
    assert.equal(result.status, 0, `cleanup failed for ${target}`)
  }
}
console.log(`ok ${scripts.length} search test files`)
