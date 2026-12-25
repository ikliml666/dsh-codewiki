import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { spawn } from 'node:child_process'
import { rgPath } from '@vscode/ripgrep'
import { terminateProcessTree } from '../engine/process-tree.js'
import { isVisibleWikiPath } from '../compiled-wiki.js'

const SCHEMA_VERSION = 2
// 单文件索引上限：超过时仍保留前 16MiB 并标记 truncated；精确查询会因此回退原生 grep，避免静默漏命中。
export const MAX_FILE_BYTES = 16 * 1024 * 1024

export function normalizeWorkspace(input) {
  let value = String(input ?? '').trim()
  if (process.platform === 'win32') {
    const match = value.match(/^\/([A-Za-z])\/(.*)$/)
    if (match) value = `${match[1].toUpperCase()}:/${match[2]}`
  }
  return path.resolve(value)
}

export function toPosixPath(value) {
  return String(value).split(path.sep).join('/')
}

export function resolveSearchScope(workspace, rawPath, include) {
  const root = normalizeWorkspace(workspace)
  let relative = ''
  let grepPath
  if (rawPath) {
    const absolute = path.resolve(root, String(rawPath))
    if (absolute !== root && !absolute.startsWith(root + path.sep)) {
      throw new Error('PATH_OUTSIDE_WORKSPACE: path 超出当前工作区')
    }
    relative = toPosixPath(path.relative(root, absolute))
    grepPath = absolute
  }
  return { path: relative, include: String(include || ''), grepPath, active: Boolean(relative || include) }
}

export function matchesScope(relativePath, scope) {
  if (!scope) return true
  if (scope.path && relativePath !== scope.path && !relativePath.startsWith(scope.path + '/')) return false
  if (scope.include) {
    const candidate = scope.include.includes('/') ? relativePath : path.basename(relativePath)
    if (!path.matchesGlob(candidate, scope.include)) return false
  }
  return true
}

async function readSourceFile(filePath) {
  const handle = await fs.promises.open(filePath, 'r')
  try {
    // 以 open 后的真实大小为准：枚举与读取之间文件可能增长，旧 size 会漏掉截断标记与新增内容。
    const stat = await handle.stat()
    const size = stat.size
    const cap = Math.min(size, MAX_FILE_BYTES)
    const buffer = Buffer.alloc(cap)
    let read = 0
    while (read < cap) {
      const { bytesRead } = await handle.read(buffer, read, cap - read, read)
      if (bytesRead === 0) break
      read += bytesRead
    }
    const content = buffer.subarray(0, read)
    if (content.includes(0)) return null
    return {
      content: content.toString('utf8'),
      contentHash: crypto.createHash('sha256').update(content).digest('hex'),
      truncated: size > cap || read < cap ? 1 : 0,
      size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs,
    }
  } finally {
    await handle.close()
  }
}

async function walkSources(root) {
  const executable = process.versions.electron ? rgPath.replace(/\.asar(?=[\\/])/u, '.asar.unpacked') : rgPath
  const child = spawn(executable, ['--no-config', '--files', '--null'], {
    cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stdoutBytes = 0
  let stderr = ''
  let settled = false
  let timer = null
  const MAX_STDOUT_BYTES = 64 * 1024 * 1024
  const MAX_STDERR_BYTES = 1024 * 1024
  const fail = (message) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    const error = new Error(message)
    error.code = 'SOURCE_ENUMERATION_FAILED'
    return error
  }
  const outcome = await new Promise((resolve, reject) => {
    let failure = null
    const stop = (message) => {
      if (failure) return
      failure = fail(message)
      terminateProcessTree(child.pid, { graceMs: 500 }).then(
        () => reject(failure),
        error => reject(new Error(`${message}; 进程终止失败：${error?.message || error}`)),
      )
    }
    timer = setTimeout(() => stop('SOURCE_ENUMERATION_FAILED: rg --files 超时 30000ms'), 30000)
    timer.unref?.()
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      stdout += chunk
      stdoutBytes += Buffer.byteLength(chunk, 'utf8')
      if (stdoutBytes > MAX_STDOUT_BYTES) stop('SOURCE_ENUMERATION_FAILED: rg --files 输出超过上限')
    })
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-MAX_STDERR_BYTES) })
    child.on('error', error => {
      if (failure) return
      settled = true
      clearTimeout(timer)
      const wrapped = new Error(`SOURCE_ENUMERATION_FAILED: 无法启动 rg --files：${error?.message || error}`)
      wrapped.code = 'SOURCE_ENUMERATION_FAILED'
      reject(wrapped)
    })
    child.on('close', exitCode => {
      if (failure) return
      settled = true
      clearTimeout(timer)
      resolve(exitCode)
    })
  })
  if (outcome !== 0 && outcome !== 1) {
    const error = new Error(`SOURCE_ENUMERATION_FAILED: rg --files 退出码 ${outcome}: ${stderr.trim()}`)
    error.code = 'SOURCE_ENUMERATION_FAILED'
    throw error
  }
  const files = []
  for (const relative of stdout.split('\0').filter(Boolean)) {
    const absolute = path.resolve(root, relative)
    let stat
    try { stat = await fs.promises.lstat(absolute) } catch (error) {
      if (error?.code === 'ENOENT') continue
      throw error
    }
    if (!stat.isFile()) continue
    files.push({
      absolute, path: toPosixPath(relative), size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs,
    })
  }
  files.sort((a, b) => a.path.localeCompare(b.path))
  return files
}

async function walkWikiSources(root) {
  const files = []
  async function add(absolute) {
    const stat = await fs.promises.stat(absolute)
    if (!stat.isFile()) return
    files.push({ absolute, path: toPosixPath(path.relative(root, absolute)), size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs })
  }
  const entry = path.join(root, 'CodeWiki.md')
  if (fs.existsSync(entry)) await add(entry)
  const wikiRoot = path.join(root, '.codewiki')
  async function visit(directory) {
    const entries = await fs.promises.readdir(directory, { withFileTypes: true })
    for (const item of entries) {
      if (item.isSymbolicLink() || item.name.startsWith('_')) continue
      const absolute = path.join(directory, item.name)
      if (item.isDirectory()) await visit(absolute)
      else if (item.isFile() && isVisibleWikiPath(toPosixPath(path.relative(root, absolute)))) await add(absolute)
    }
  }
  if (fs.existsSync(wikiRoot)) await visit(wikiRoot)
  files.sort((a, b) => a.path.localeCompare(b.path))
  return files
}

function ftsPhrase(query) {
  return `"${String(query).replaceAll('"', '""')}"`
}

function openSearchDatabase(databasePath) {
  let database
  let rebuild = false
  try {
    database = new DatabaseSync(databasePath)
    const version = database.prepare('PRAGMA user_version').get().user_version
    rebuild = version !== 0 && version !== SCHEMA_VERSION
  } catch (error) {
    if (error?.code !== 'ERR_SQLITE_ERROR') throw error
    rebuild = true
  }
  if (!rebuild) return database
  database?.close()
  const quarantine = `${databasePath}.corrupt-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`
  fs.renameSync(databasePath, quarantine)
  for (const suffix of ['-wal', '-shm']) {
    if (fs.existsSync(databasePath + suffix)) fs.renameSync(databasePath + suffix, quarantine + suffix)
  }
  return new DatabaseSync(databasePath)
}

export class WorkspaceIndex {
  constructor(root, cacheRoot, corpus = 'code', options = {}) {
    this.isEnabled = options.isEnabled || (() => true)
    this.root = normalizeWorkspace(root)
    this.corpus = corpus
    const key = crypto.createHash('sha256').update(
      (process.platform === 'win32' ? this.root.toLowerCase() : this.root) + '::' + corpus,
    ).digest('hex')
    const directory = path.join(cacheRoot, key)
    fs.mkdirSync(directory, { recursive: true })
    this.db = openSearchDatabase(path.join(directory, 'index.sqlite'))
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA user_version = ${SCHEMA_VERSION};
      CREATE TABLE IF NOT EXISTS files (
        id INTEGER PRIMARY KEY,
        path TEXT NOT NULL UNIQUE,
        content TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        size INTEGER NOT NULL,
        mtime_ms REAL NOT NULL,
        ctime_ms REAL NOT NULL,
        truncated INTEGER NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS files_trigram USING fts5(
        content, tokenize='trigram'
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS files_fts USING fts5(
        content, tokenize='unicode61'
      );
      CREATE TABLE IF NOT EXISTS components (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        component_type TEXT NOT NULL,
        path TEXT NOT NULL,
        start_line INTEGER NOT NULL,
        end_line INTEGER NOT NULL,
        language TEXT
      );
      CREATE INDEX IF NOT EXISTS components_name ON components(name);
      CREATE TABLE IF NOT EXISTS calls (
        caller TEXT NOT NULL,
        callee TEXT NOT NULL,
        call_line INTEGER,
        is_resolved INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS calls_callee ON calls(callee);
    `)
    this.reconciling = null
    this.structureReady = false
    this.structurePromise = null
    this.structureCoverage = null
    this.revision = 0
    this.dirty = true
    this.hasReconciled = false
    this.changeVersion = 0
    this.lastFullReconcile = 0
  }

  async reconcile() {
    if (this.reconciling) return this.reconciling
    const watcherCurrent = this.watchStatus === 'active' && this.hasReconciled && !this.dirty
      && Date.now() - this.lastFullReconcile < 30000
    if (watcherCurrent) return { files: this.db.prepare('SELECT COUNT(*) AS count FROM files').get().count, coverage: 'watcher' }
    this.reconciling = this.reconcileNow().finally(() => { this.reconciling = null })
    return this.reconciling
  }

  async reconcileNow() {
    const startedVersion = this.changeVersion
    const current = this.corpus === 'wiki' ? await walkWikiSources(this.root) : await walkSources(this.root)
    const currentByPath = new Map(current.map(file => [file.path, file]))
    const existing = new Map(this.db.prepare(
      'SELECT id, path, size, mtime_ms AS mtimeMs, ctime_ms AS ctimeMs FROM files',
    ).all().map(row => [row.path, row]))
    const seen = new Set(current.map(file => file.path))
    const prepared = new Map()
    let changed = false
    // 异步 I/O 全部在 BEGIN 前完成，避免同连接上的结构写入或查询与事务交错。
    for (const file of current) {
      const previous = existing.get(file.path)
      if (previous && previous.size === file.size && previous.mtimeMs === file.mtimeMs && previous.ctimeMs === file.ctimeMs) continue
      let source
      try { source = await readSourceFile(file.absolute) } catch (error) {
        if (error?.code !== 'ENOENT') throw error
        source = null
      }
      prepared.set(file.path, source)
      if (source || previous) changed = true
    }
    for (const filePath of existing.keys()) if (!seen.has(filePath)) changed = true
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const [relativePath, row] of existing) {
        if (seen.has(relativePath)) continue
        this.db.prepare('DELETE FROM files_trigram WHERE rowid = ?').run(row.id)
        this.db.prepare('DELETE FROM files_fts WHERE rowid = ?').run(row.id)
        this.db.prepare('DELETE FROM files WHERE id = ?').run(row.id)
      }
      for (const [filePath, source] of prepared) {
        const file = currentByPath.get(filePath)
        const previous = existing.get(filePath)
        if (previous) {
          this.db.prepare('DELETE FROM files_trigram WHERE rowid = ?').run(previous.id)
          this.db.prepare('DELETE FROM files_fts WHERE rowid = ?').run(previous.id)
          this.db.prepare('DELETE FROM files WHERE id = ?').run(previous.id)
        }
        if (!source) continue
        const result = this.db.prepare(`
          INSERT INTO files(path, content, content_hash, size, mtime_ms, ctime_ms, truncated)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          filePath, source.content, source.contentHash, source.size,
          source.mtimeMs, source.ctimeMs, source.truncated,
        )
        this.db.prepare('INSERT INTO files_trigram(rowid, content) VALUES (?, ?)').run(
          result.lastInsertRowid, source.content,
        )
        this.db.prepare('INSERT INTO files_fts(rowid, content) VALUES (?, ?)').run(
          result.lastInsertRowid, source.content,
        )
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    if (changed) {
      this.structureReady = false
      this.revision += 1
    }
    this.hasReconciled = true
    this.lastFullReconcile = Date.now()
    this.dirty = this.changeVersion !== startedVersion
    return { files: current.length, coverage: 'complete' }
  }

  replaceStructure(analysis) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('DELETE FROM calls').run()
      this.db.prepare('DELETE FROM components').run()
      const insertComponent = this.db.prepare(`
        INSERT INTO components(id, name, component_type, path, start_line, end_line, language)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      for (const component of analysis.components) {
        insertComponent.run(
          component.id, component.name, component.component_type, component.relative_path,
          component.start_line || 0, component.end_line || 0, component.language,
        )
      }
      const insertCall = this.db.prepare(
        'INSERT INTO calls(caller, callee, call_line, is_resolved) VALUES (?, ?, ?, ?)',
      )
      for (const call of analysis.calls) {
        insertCall.run(call.caller, call.callee, call.call_line, call.is_resolved ? 1 : 0)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    this.structureCoverage = analysis.coverage || {}
    this.structureReady = true
    this.revision += 1
  }

  truncatedFiles() {
    return this.db.prepare('SELECT COUNT(*) AS count FROM files WHERE truncated = 1').get().count
  }

  coversScope(relativePath) {
    if (!relativePath) return true
    const prefix = relativePath + '/'
    return Boolean(this.db.prepare(
      'SELECT 1 AS found FROM files WHERE path = ? OR substr(path, 1, ?) = ? LIMIT 1',
    ).get(relativePath, prefix.length, prefix))
  }

  lineSnippet(path, line, cache = null) {
    let lines = cache?.get(path)
    if (!lines) {
      const row = this.db.prepare('SELECT content FROM files WHERE path = ?').get(path)
      lines = row ? row.content.split(/\r?\n/) : []
      cache?.set(path, lines)
    }
    return (lines[line - 1] || '').slice(0, 500)
  }

  graphData() {
    const components = this.db.prepare('SELECT id, name, path FROM components').all()
    const paths = new Map(components.map(component => [component.id, component.path]))
    const calls = this.db.prepare('SELECT caller, callee FROM calls WHERE is_resolved = 1').all()
      .filter(call => paths.has(call.caller) && paths.has(call.callee))
      .map(call => ({ callerPath: paths.get(call.caller), calleePath: paths.get(call.callee) }))
    return { components, calls }
  }

  searchSymbol(name, limit = 20, scope = null) {
    const cache = new Map()
    return this.db.prepare(`
      SELECT c.name AS symbol, c.component_type AS componentType, c.path,
             c.start_line AS line, c.end_line AS endLine, f.content_hash AS contentHash
      FROM components AS c
      JOIN files AS f ON f.path = c.path
      WHERE c.name = ?
      ORDER BY c.path, c.start_line, c.id
      LIMIT ?
    `).all(name, scope?.active ? -1 : limit).filter(row => matchesScope(row.path, scope)).slice(0, limit).map(row => ({
      ...row,
      snippet: this.lineSnippet(row.path, row.line, cache),
      kind: 'definition',
      score: 2,
      scoreBreakdown: { exactSymbol: 2 },
    }))
  }

  searchReferences(name, limit = 20, scope = null) {
    const rows = this.db.prepare(`
      SELECT caller.name AS symbol, caller.path, k.call_line AS line,
             k.call_line AS endLine, f.content_hash AS contentHash
      FROM calls AS k
      JOIN components AS caller ON caller.id = k.caller
      JOIN files AS f ON f.path = caller.path
      WHERE k.is_resolved = 1
        AND k.callee IN (SELECT id FROM components WHERE name = ?)
      ORDER BY caller.path, k.call_line, k.caller
      LIMIT ?
    `).all(name, scope?.active ? -1 : limit)
    const unresolved = this.db.prepare(`
      SELECT caller.path, k.callee FROM calls AS k
      JOIN components AS caller ON caller.id = k.caller
      WHERE k.is_resolved = 0
    `).all().filter(row => matchesScope(row.path, scope)
      && (row.callee === name || row.callee.endsWith('::' + name) || row.callee.endsWith('.' + name))).length
    const cache = new Map()
    return {
      unresolved,
      hits: rows.filter(row => matchesScope(row.path, scope)).slice(0, limit).map(row => ({
        ...row,
        snippet: this.lineSnippet(row.path, row.line, cache),
        kind: 'reference',
        score: 2,
        scoreBreakdown: { resolvedCall: 2 },
      })),
    }
  }

  searchExact(query, limit = 20, scope = null) {
    const rows = Array.from(query).length < 3 ? this.db.prepare(`
      SELECT path, content, content_hash AS contentHash FROM files ORDER BY path
    `).all() : this.db.prepare(`
      SELECT f.path, f.content, f.content_hash AS contentHash
      FROM files_trigram AS t
      JOIN files AS f ON f.id = t.rowid
      WHERE files_trigram MATCH ?
      ORDER BY f.path
      LIMIT ?
    `).all(ftsPhrase(query), scope?.active ? -1 : limit)
    const hits = []
    for (const row of rows) {
      if (!matchesScope(row.path, scope)) continue
      const lines = row.content.split(/\r?\n/)
      for (let index = 0; index < lines.length; index++) {
        if (!lines[index].includes(query)) continue
        hits.push({
          path: row.path,
          line: index + 1,
          endLine: index + 1,
          snippet: lines[index].slice(0, 500),
          kind: 'exact',
          score: 1,
          scoreBreakdown: { exact: 1 },
          contentHash: row.contentHash,
        })
        if (hits.length >= limit) return hits
      }
    }
    return hits
  }

  searchLexical(query, limit = 20, scope = null) {
    if (/\p{Script=Han}/u.test(query)) return this.searchCjkLexical(query, limit, scope)
    const tokens = String(query).match(/[\p{L}\p{N}_$]+/gu) || []
    if (!tokens.length) return []
    const match = tokens.map(token => `"${token.replaceAll('"', '""')}"`).join(' OR ')
    const rows = this.db.prepare(`
      SELECT f.path, f.content, f.content_hash AS contentHash,
             bm25(files_fts) AS rank
      FROM files_fts
      JOIN files AS f ON f.id = files_fts.rowid
      WHERE files_fts MATCH ?
      ORDER BY rank, f.path
      LIMIT ?
    `).all(match, scope?.active ? -1 : limit)
    const lowered = tokens.map(token => token.toLowerCase())
    return rows.filter(row => matchesScope(row.path, scope)).slice(0, limit).map((row, index) => {
      const lines = row.content.split(/\r?\n/)
      let line = lines.findIndex(value => lowered.some(token => value.toLowerCase().includes(token)))
      if (line < 0) line = 0
      return {
        path: row.path,
        line: line + 1,
        endLine: line + 1,
        snippet: (lines[line] || '').slice(0, 500),
        kind: 'lexical',
        score: 1 / (index + 1),
        scoreBreakdown: { bm25: row.rank },
        contentHash: row.contentHash,
      }
    })
  }

  searchCjkLexical(query, limit, scope) {
    const tokens = []
    for (const match of String(query).matchAll(/[\p{Script=Han}]+|[A-Za-z0-9_$]+/gu)) {
      const value = match[0]
      if (!/\p{Script=Han}/u.test(value)) {
        tokens.push(value.toLowerCase())
        continue
      }
      const chars = [...value]
      if (chars.length === 1) tokens.push(value)
      for (let index = 0; index < chars.length - 1; index++) tokens.push(chars[index] + chars[index + 1])
    }
    const unique = [...new Set(tokens)]
    if (!unique.length) return []
    // 纯汉字 token（无大小写折叠）与 ASCII 小写 token 的 SQL LIKE 结果集才是 JS `lower.includes(token)`
    // 的超集——含非 ASCII 拉丁字符的折叠结果（如 'İ'→'i̇'）SQLite LIKE 匹配不到，这类 token 不进预筛；
    // 没有任何可安全预筛的 token 时直接全表扫。候选集内仍跑原 JS 打分，命中行计数与排序逐位不变。
    const safeTokens = unique.filter((token) => /^[\u3400-\u9fff]+$/.test(token) || /^[a-z0-9_$]+$/.test(token))
    let rows
    if (safeTokens.length > 0 && unique.length <= 400) {
      const clause = safeTokens.map(() => "content LIKE ? ESCAPE '\\'").join(' OR ')
      const params = safeTokens.map(token => `%${token.replace(/[\\%_]/g, ch => '\\' + ch)}%`)
      rows = this.db.prepare(`SELECT path, content, content_hash AS contentHash FROM files WHERE ${clause}`).all(...params)
    } else {
      rows = this.db.prepare('SELECT path, content, content_hash AS contentHash FROM files').all()
    }
    const hits = []
    for (const row of rows) {
      if (!matchesScope(row.path, scope)) continue
      let best = null
      const lines = row.content.split(/\r?\n/)
      for (let index = 0; index < lines.length; index++) {
        const lower = lines[index].toLowerCase()
        const matched = unique.filter(token => lower.includes(token)).length
        if (!matched) continue
        const score = matched / unique.length
        if (!best || score > best.score) best = { score, line: index + 1, snippet: lines[index].slice(0, 500), matched }
        if (best.score === 1) break
      }
      if (best) hits.push({
        path: row.path, line: best.line, endLine: best.line, snippet: best.snippet,
        kind: 'lexical', score: best.score, scoreBreakdown: { cjkBigram: best.matched }, contentHash: row.contentHash,
      })
    }
    return hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.line - b.line).slice(0, limit)
  }

  watchEventRelevant(rawFilename) {
    // filename 为 null（目录重命名或系统缓冲溢出）时保守标脏。
    if (rawFilename === null || rawFilename === undefined || rawFilename === '') return true
    const rel = toPosixPath(String(rawFilename)).replace(/^\.\//, '')
    if (this.corpus === 'wiki') {
      if (rel === 'CodeWiki.md' || rel === '.codewiki') return true
      if (!rel.startsWith('.codewiki/')) return false
      if (isVisibleWikiPath(rel)) return true
      const inner = rel.slice('.codewiki/'.length)
      if (inner.split('/').some((seg) => seg.startsWith('_'))) return false
      return !path.posix.extname(inner)
    }
    // code 语料：.git 内部对象写入（含编译器自己的 autoCommit）与 .codewiki 状态回写
    // 都不是源码改动，node_modules 安装洪峰同样不进搜索面；不再让它们把 dirty 置真
    // 触发每次搜索前的全仓 rg --files 对账。
    const first = rel.split('/')[0]
    return first !== '.git' && first !== '.codewiki' && first !== 'node_modules'
  }

  startWatching() {
    if (this.watcher || this.watchStatus === 'active' || this.watchStatus === 'metadata-only') return
    try {
      this.watcher = fs.watch(this.root, { recursive: true }, (_eventType, filename) => {
        if (!this.watchEventRelevant(filename)) return
        this.changeVersion += 1
        this.dirty = true
        if (!this.isEnabled()) return
        clearTimeout(this.watchTimer)
        this.watchTimer = setTimeout(() => {
          this.reconcile().catch(error => { this.backgroundError = String(error?.message || error) })
        }, 300)
        this.watchTimer.unref()
      })
      this.watcher.on('error', error => {
        this.watchStatus = 'metadata-only'
        this.backgroundError = String(error?.message || error)
      })
      this.watchStatus = 'active'
    } catch (error) {
      if (!['ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'ERR_METHOD_NOT_IMPLEMENTED'].includes(error?.code)) throw error
      this.watchStatus = 'metadata-only'
    }
  }

  stopWatching() {
    clearTimeout(this.watchTimer)
    this.watcher?.close()
    this.watcher = null
  }

  close() {
    this.stopWatching()
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;')
    this.db.close()
  }
}
