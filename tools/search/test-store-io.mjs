import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { WorkspaceIndex } from '../../lib/search/store.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-search-store-io-'))
const repo = path.join(tmp, 'repo')
fs.mkdirSync(repo, { recursive: true })
spawnSync('git', ['init', '-q'], { cwd: repo })
const source = path.join(repo, 'value.js')
fs.writeFileSync(source, 'export const alphaTarget = "abcdefghijklmnopqrstuvwxyz"\n')
const index = new WorkspaceIndex(repo, path.join(tmp, 'cache'))
const originalOpen = fs.promises.open
try {
  fs.promises.open = async (...args) => {
    const handle = await originalOpen(...args)
    return {
      stat: () => handle.stat(),
      read(buffer, offset, length, position) {
        return handle.read(buffer, offset, Math.min(length, 7), position)
      },
      close: () => handle.close(),
    }
  }
  await index.reconcile()
  assert.equal(index.searchExact('alphaTarget').length, 1, 'short reads must not drop source files')
} finally { fs.promises.open = originalOpen }

fs.writeFileSync(source, 'export const alphaTarget = "changed-and-long-enough"\n')
let readStarted
const started = new Promise(resolve => { readStarted = resolve })
fs.promises.open = async (...args) => {
  const handle = await originalOpen(...args)
  return {
    stat: () => handle.stat(),
    async read(...args) {
      readStarted()
      await new Promise(resolve => setTimeout(resolve, 30))
      return handle.read(...args)
    },
    close: () => handle.close(),
  }
}
try {
  const pending = index.reconcile()
  await started
  index.replaceStructure({ components: [], calls: [], coverage: { test: true } })
  await pending
} finally { fs.promises.open = originalOpen }

const revision = index.revision
fs.writeFileSync(source, Buffer.from([0, 1, 2, 3]))
await index.reconcile()
assert.ok(index.revision > revision, 'text to binary must advance the revision')
assert.equal(index.searchExact('alphaTarget').length, 0)
index.close()
console.log('ok short reads transaction isolation and binary revision')