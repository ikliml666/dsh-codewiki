import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { MAX_FILE_BYTES, normalizeWorkspace } from './store.js'

export function encodeSearchRef(hit) {
  return Buffer.from(JSON.stringify({
    v: 1,
    path: hit.path,
    line: hit.line,
    endLine: hit.endLine,
    hash: hit.contentHash,
  })).toString('base64url')
}

function hashFileContent(absolute) {
  let handle
  try {
    handle = fs.openSync(absolute, 'r')
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error('STALE_SEARCH_RESULT: 文件已移动或删除，请重新搜索')
    throw error
  }
  const hash = crypto.createHash('sha256')
  const prefixHash = crypto.createHash('sha256')
  const buffer = Buffer.alloc(1024 * 1024)
  let position = 0
  try {
    for (;;) {
      const bytesRead = fs.readSync(handle, buffer, 0, buffer.length, position)
      if (bytesRead === 0) break
      const chunk = buffer.subarray(0, bytesRead)
      hash.update(chunk)
      if (position < MAX_FILE_BYTES) prefixHash.update(chunk.subarray(0, Math.min(bytesRead, MAX_FILE_BYTES - position)))
      position += bytesRead
    }
  } finally {
    fs.closeSync(handle)
  }
  return { size: position, fullHash: hash.digest('hex'), prefixHash: prefixHash.digest('hex') }
}

export function refForCurrentFile(workspace, filePath, line, endLine = line, expectedHash = null) {
  const root = normalizeWorkspace(workspace)
  const absolute = path.resolve(root, filePath)
  if (absolute !== root && !absolute.startsWith(root + path.sep)) {
    throw new Error('PATH_OUTSIDE_WORKSPACE: 搜索结果超出当前工作区')
  }
  const digest = hashFileContent(absolute)
  const contentHash = digest.fullHash
  // 索引只保存前 MAX_FILE_BYTES 的内容 hash；大文件用前缀比对索引新鲜度，ref 本身仍携带全文件 hash。
  const indexedHash = digest.size > MAX_FILE_BYTES ? digest.prefixHash : digest.fullHash
  if (expectedHash && indexedHash !== expectedHash) {
    throw new Error('STALE_SEARCH_RESULT: 返回前复核发现文件已变化，请重新搜索')
  }
  const startLine = Math.max(1, Number.isInteger(line) ? line : 1)
  const requestedEnd = Number.isInteger(endLine) && endLine >= startLine ? endLine : startLine
  const boundedEnd = Math.min(requestedEnd, startLine + 1999)
  const relative = path.relative(root, absolute).split(path.sep).join('/')
  return encodeSearchRef({
    path: relative,
    line: startLine,
    endLine: boundedEnd,
    contentHash,
  })
}

export function resolveSearchRef(ref, workspace) {
  let value
  try {
    value = JSON.parse(Buffer.from(String(ref), 'base64url').toString('utf8'))
  } catch {
    throw new Error('INVALID_SEARCH_REF: ref 不是有效的搜索引用')
  }
  const validLines = Number.isInteger(value?.line) && value.line >= 1
    && Number.isInteger(value?.endLine) && value.endLine >= value.line
    && value.endLine - value.line + 1 <= 2000
  if (value?.v !== 1 || typeof value.path !== 'string' || !value.path || !validLines
    || typeof value.hash !== 'string' || !/^[a-f0-9]{64}$/.test(value.hash)) {
    throw new Error('INVALID_SEARCH_REF: 搜索引用的版本、路径、行号或内容 hash 不合法')
  }
  const root = normalizeWorkspace(workspace)
  const absolute = path.resolve(root, value.path)
  if (absolute !== root && !absolute.startsWith(root + path.sep)) {
    throw new Error('PATH_OUTSIDE_WORKSPACE: 搜索引用超出当前工作区')
  }
  const digest = hashFileContent(absolute)
  if (digest.fullHash !== value.hash) {
    throw new Error('STALE_SEARCH_RESULT: 文件已变化，请重新搜索后再读取')
  }
  return {
    file_path: absolute,
    offset: value.line,
    limit: value.endLine - value.line + 1,
  }
}
