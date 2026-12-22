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

export async function hashFileContent(absolute) {
  let handle
  try {
    handle = await fs.promises.open(absolute, 'r')
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error('STALE_SEARCH_RESULT: 文件已移动或删除，请重新搜索')
    throw error
  }
  try {
    const stat = await handle.stat()
    const size = stat.size
    const full = crypto.createHash('sha256')
    const usePrefix = size > MAX_FILE_BYTES
    const prefix = usePrefix ? crypto.createHash('sha256') : null
    const buffer = Buffer.alloc(1024 * 1024)
    let position = 0
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position)
      if (bytesRead === 0) break
      const chunk = buffer.subarray(0, bytesRead)
      full.update(chunk)
      if (prefix && position < MAX_FILE_BYTES) {
        prefix.update(chunk.subarray(0, Math.min(bytesRead, MAX_FILE_BYTES - position)))
      }
      position += bytesRead
      // 让出事件循环，避免大文件 hash 阻塞 DSH 主线程与同进程工具调用。
      await new Promise(resolve => setImmediate(resolve))
    }
    const fullHash = full.digest('hex')
    const prefixHash = prefix ? prefix.digest('hex') : fullHash
    return { size: position, fullHash, prefixHash }
  } finally {
    await handle.close()
  }
}

export async function refForCurrentFile(workspace, filePath, line, endLine = line, expectedHash = null, digest = null) {
  const root = normalizeWorkspace(workspace)
  const absolute = path.resolve(root, filePath)
  if (absolute !== root && !absolute.startsWith(root + path.sep)) {
    throw new Error('PATH_OUTSIDE_WORKSPACE: 搜索结果超出当前工作区')
  }
  const content = digest || await hashFileContent(absolute)
  const indexedHash = content.size > MAX_FILE_BYTES ? content.prefixHash : content.fullHash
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
    contentHash: content.fullHash,
  })
}

function parseSearchRef(ref) {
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
  return value
}

// output.render 是同步的，无法再走 async resolveSearchRef；ref 自身已携带窗口范围。
export function searchRefWindow(ref) {
  const value = parseSearchRef(ref)
  return { offset: value.line, limit: value.endLine - value.line + 1 }
}

export async function resolveSearchRef(ref, workspace) {
  const value = parseSearchRef(ref)
  const root = normalizeWorkspace(workspace)
  const absolute = path.resolve(root, value.path)
  if (absolute !== root && !absolute.startsWith(root + path.sep)) {
    throw new Error('PATH_OUTSIDE_WORKSPACE: 搜索引用超出当前工作区')
  }
  const digest = await hashFileContent(absolute)
  if (digest.fullHash !== value.hash) {
    throw new Error('STALE_SEARCH_RESULT: 文件已变化，请重新搜索后再读取')
  }
  return {
    file_path: absolute,
    offset: value.line,
    limit: value.endLine - value.line + 1,
  }
}