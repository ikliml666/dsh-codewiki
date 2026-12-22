import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { WorkspaceIndex, matchesScope, normalizeWorkspace, resolveSearchScope, toPosixPath } from './store.js'
import { encodeSearchRef, hashFileContent, refForCurrentFile, resolveSearchRef } from './refs.js'
import { analyzeWorkspace } from './analyzer.js'
import { graphPersonalization, personalizeHits, rrfFuse } from './rank.js'
import { createContextSignals } from './signals.js'
import { cursorPage, requestedHitCount } from './cursor.js'
import { hasCompiledWiki } from '../compiled-wiki.js'

// both 融合里 Wiki 命中优先于代码：5 要压过代码 symbol+exact 双路合并（最多 3）
// 再叠最近读取/调用图加成（最多 ×1.35 = 4.05），Wiki 命中才能稳定排在最前。
const WIKI_FUSION_WEIGHT = 5

const SEARCH_PARAMETERS = {
  type: 'object',
  properties: {
    query: { type: 'string' },
    mode: { type: 'string', enum: ['auto', 'exact', 'regex', 'symbol', 'references', 'semantic'] },
    corpus: { type: 'string', enum: ['code', 'wiki', 'both'], description: '默认：仓库存在已编译 CodeWiki 时为 both（Wiki 命中优先），否则 code' },
    path: { type: 'string' },
    include: { type: 'string' },
    limit: { type: 'integer', minimum: 1, maximum: 100 },
    cursor: { type: 'string' },
  },
  required: ['query'],
  additionalProperties: false,
}

function defaultCacheRoot() {
  const profile = process.env.DSH_PROFILE_DIR
  return path.join(profile || path.join(os.homedir(), '.dsh'), 'cache', 'codewiki-search')
}

function defaultWorkspaceOf(exec) {
  const cwd = exec.agent?.session?.header?.cwd
  if (!cwd) throw new Error('WORKSPACE_UNAVAILABLE: 当前工具调用没有会话工作区')
  return normalizeWorkspace(cwd)
}

function nativeTargets(args, exec, workspace, scope, corpus) {
  if (exec.host || corpus === 'code') return [exec.host ? args.path : scope.grepPath]
  const targets = []
  const pathScoped = Boolean(scope.path)
  const wikiScoped = scope.path === '.codewiki' || scope.path.startsWith('.codewiki/') || scope.path === 'CodeWiki.md'
  if (pathScoped) {
    // 显式 path 始终限定在该范围内：wiki 路径只搜它本身，代码目录在 both 下也不扩展到根 wiki。
    if (wikiScoped) return [scope.grepPath]
    return corpus === 'both' ? [scope.grepPath] : []
  }
  if (corpus === 'both') targets.push(scope.grepPath)
  for (const relative of ['.codewiki', 'CodeWiki.md']) {
    const target = path.join(workspace, relative)
    if (fs.existsSync(target)) targets.push(target)
  }
  return [...new Set(targets)]
}

async function nativeSearch(args, exec, mode, workspace, originalGrep, scope, status = null, corpus = 'code') {
  if (!originalGrep) throw new Error('GREP_UNAVAILABLE: 未捕获 DSH 原始 grep 工具')
  const started = performance.now()
  const pattern = mode === 'regex' ? args.query : args.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const canonicals = []
  for (const target of nativeTargets(args, exec, workspace, scope, corpus)) {
    const input = { pattern }
    if (target !== undefined) input.path = target
    if (args.include !== undefined) input.include = args.include
    canonicals.push(await originalGrep.execute(input, exec))
  }
  const limit = args.limit || 20
  const hits = []
  const seen = new Set()
  for (const canonical of canonicals) {
    for (const match of canonical.matches || []) {
      const relative = !exec.host && path.isAbsolute(match.path)
        ? toPosixPath(path.relative(workspace, match.path))
        : toPosixPath(match.path)
      const hit = {
        ref: null,
        path: relative,
        line: match.lineNumber,
        endLine: match.lineNumber,
        snippet: match.line,
        kind: mode,
        score: null,
        scoreBreakdown: { source: 'native-grep' },
      }
      if (scope?.active && !matchesScope(hit.path, scope)) continue
      const wikiHit = hit.path === 'CodeWiki.md' || hit.path.startsWith('.codewiki/')
      if ((corpus === 'wiki' && !visibleWikiHit(hit.path)) || (corpus === 'both' && wikiHit && !visibleWikiHit(hit.path))) continue
      const key = JSON.stringify([hit.path, hit.line, hit.snippet])
      if (!seen.has(key)) { seen.add(key); hits.push(hit) }
    }
  }
  const incomplete = [...new Set(canonicals.map(item => item.incomplete || '').filter(Boolean))].join('\n')
  const revision = crypto.createHash('sha256').update(JSON.stringify({
    matches: canonicals.map(item => item.matches || []),
    incomplete,
  })).digest('hex')
  const page = cursorPage(hits, args, mode, args.query, revision)
  if (!exec.host) {
    const digests = new Map()
    for (const hit of page.hits) hit.ref = await computeRef(workspace, hit, null, digests)
  }
  const matchCount = canonicals.reduce((total, item) => total + (item.matches || []).length, 0)
  return {
    hits: page.hits,
    nextCursor: page.nextCursor,
    indexStatus: status || (exec.host ? 'remote-bypass' : 'fallback'),
    coverage: {
      source: 'native-grep',
      incomplete,
      truncated: Boolean(page.nextCursor) || matchCount >= 250,
    },
    timing: { totalMs: Math.round((performance.now() - started) * 100) / 100 },
  }
}


async function computeRef(workspace, hit, expectedHash, digests) {
  const root = normalizeWorkspace(workspace)
  const absolute = path.resolve(root, hit.path)
  let digest = digests.get(absolute)
  if (!digest) {
    digest = await hashFileContent(absolute)
    digests.set(absolute, digest)
  }
  return refForCurrentFile(workspace, hit.path, hit.line, hit.endLine, expectedHash, digest)
}

function visibleWikiHit(relativePath) {
  if (relativePath === 'CodeWiki.md') return true
  const parts = relativePath.split('/')
  return parts[0] === '.codewiki' && parts.at(-1).endsWith('.md')
    && parts.slice(1).every(part => !part.startsWith('_'))
}

export function createSearchTools(options = {}) {
  const config = options.config ?? {}
  const configValue = name => {
    const value = config[name]
    return value && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value
  }
  const cacheRoot = options.cacheRoot || defaultCacheRoot()
  const originalRead = options.originalRead
  const originalGrep = options.originalGrep
  const analyze = options.analyzeWorkspace || analyzeWorkspace
  const indexes = options.indexes || new Map()
  const contextSignals = options.contextSignals || createContextSignals()
  const resolveWorkspace = options.workspaceOf || defaultWorkspaceOf
  const recordRead = (exec, filePath) => contextSignals.record(exec.agent, resolveWorkspace(exec), filePath)

  async function indexFor(workspace, corpus = 'code') {
    const key = `${corpus}\0${workspace}`
    if (!indexes.has(key)) {
      const index = options.indexFactory
        ? options.indexFactory(workspace, cacheRoot, corpus)
        : new WorkspaceIndex(workspace, cacheRoot, corpus, { isEnabled: () => configValue('searchEnabled') !== false })
      indexes.set(key, index)
      index.startWatching()
    }
    const index = indexes.get(key)
    // 给刚发生的文件变更一个极短的事件投递窗口；watcher 标脏后 reconcile 仍会完整对账。
    if (index.watchStatus === 'active') await new Promise(resolve => setTimeout(resolve, 5))
    await index.reconcile()
    return index
  }

  async function structureFor(index, workspace, exec) {
    if (exec?.signal?.aborted) throw new Error('ABORTED: 代码索引分析等待已取消')
    await index.reconcile()
    if (exec?.signal?.aborted) throw new Error('ABORTED: 代码索引分析等待已取消')
    if (index.structureReady) return
    if (!index.structurePromise) {
      // 共享分析不绑定首个调用方 signal；每个调用只取消自己的等待，避免跨 agent 取消连坐。
      index.structurePromise = analyze({
        workspace,
        python: configValue('nativeEnginePython'),
        timeoutMs: Number(configValue('searchIndexWaitMs')) > 0 ? Number(configValue('searchIndexWaitMs')) : 5000,
      }).then(analysis => index.replaceStructure(analysis)).finally(() => {
        index.structurePromise = null
      })
      // 共享分析可能没有等待者（例如首个调用方提前取消）；挂接处理器避免未处理拒绝。
      index.structurePromise.catch(() => {})
    }
    const pending = index.structurePromise
    if (!exec?.signal) return pending
    if (exec.signal.aborted) throw new Error('ABORTED: 代码索引分析等待已取消')
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(new Error('ABORTED: 代码索引分析等待已取消'))
      exec.signal.addEventListener('abort', onAbort, { once: true })
      pending.then(
        value => { exec.signal.removeEventListener('abort', onAbort); resolve(value) },
        error => { exec.signal.removeEventListener('abort', onAbort); reject(error) },
      )
    })
  }

  async function presentHits(hits, workspace, digests) {
    const out = []
    for (const hit of hits) {
      out.push({
        ref: await computeRef(workspace, hit, hit.contentHash, digests),
        path: hit.path,
        line: hit.line,
        endLine: hit.endLine,
        symbol: hit.symbol,
        snippet: hit.snippet,
        kind: hit.kind,
        score: hit.score,
        scoreBreakdown: hit.scoreBreakdown,
        matchedBy: hit.matchedBy,
      })
    }
    return out
  }

  const search = {
    name: 'codewiki_search',
    description: 'Search the current workspace through a freshness-checked local index. When the workspace has a compiled CodeWiki, defaults to searching code and wiki together and ranks wiki hits first in fused results. Returns bounded hits with refs for codewiki_read; exact, regex and structural modes never silently return stale or partial results as complete.',
    parameters: SEARCH_PARAMETERS,
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    host: 'bound',
    isConcurrencySafe: () => true,
    resolveHost: (args, exec) => originalGrep?.resolveHost?.(args, exec),
    async execute(rawArgs, exec) {
      if (configValue('searchEnabled') === false) throw new Error('SEARCH_DISABLED: codewiki 搜索已停用')
      let query = String(rawArgs.query ?? '')
      let mode = rawArgs.mode || 'auto'
      if (mode === 'auto' && query.startsWith('regex:')) {
        mode = 'regex'
        query = query.slice(6)
      }
      if (!query) throw new Error('EMPTY_QUERY: query 不能为空')
      const args = { ...rawArgs, query }
      if (mode === 'semantic') throw new Error('SEMANTIC_DISABLED: 语义索引未启用')
      const workspace = exec.host ? null : resolveWorkspace(exec)
      const compiledWiki = workspace ? hasCompiledWiki(workspace) : false
      const corpus = args.corpus || (compiledWiki ? 'both' : 'code')
      args.corpus = corpus
      if (corpus !== 'code' && exec.host) {
        throw new Error('INDEX_NOT_READY: 远程 wiki/both 语料检索未启用；本地 wiki/both 支持 exact、regex、auto 与结构组合')
      }
      const scope = exec.host ? null : resolveSearchScope(workspace, args.path, args.include)
      let directScope = false
      if (!exec.host && corpus === 'code' && scope.grepPath) {
        directScope = scope.path.split('/').some(part => part.startsWith('.'))
        try { directScope ||= fs.statSync(scope.grepPath).isFile() } catch (error) {
          if (error?.code === 'ENOENT') directScope = true
          else throw error
        }
      }
      const directMode = mode === 'exact' || mode === 'auto'
      const shortExact = mode === 'exact' && Array.from(query).length < 3
      if (exec.host || mode === 'regex' || (corpus === 'code' && directMode && (directScope || shortExact))) {
        return JSON.stringify(await nativeSearch(args, exec, mode, workspace, originalGrep, scope, null, corpus))
      }
      const started = performance.now()
      let index
      try {
        index = await (async () => {
          const pending = indexFor(workspace, corpus === 'wiki' ? 'wiki' : 'code')
          let timer
          const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => {
              const error = new Error('INDEX_WAIT_TIMEOUT')
              error.code = 'INDEX_WAIT_TIMEOUT'
              reject(error)
            }, Number(configValue('searchIndexWaitMs')) > 0 ? Number(configValue('searchIndexWaitMs')) : 5000)
          })
          try { return await Promise.race([pending, timeout]) } finally { clearTimeout(timer) }
        })()
      } catch (error) {
        if (error?.code === 'INDEX_WAIT_TIMEOUT' && corpus === 'code' && (mode === 'exact' || mode === 'auto')) {
          return JSON.stringify(await nativeSearch(args, exec, mode, workspace, originalGrep, scope, 'building', corpus))
        }
        throw error
      }
      const wikiIndex = corpus === 'both' ? await indexFor(workspace, 'wiki') : null
      if ((mode === 'exact' || mode === 'auto') && (index.truncatedFiles() > 0 || (wikiIndex && wikiIndex.truncatedFiles() > 0))) {
        return JSON.stringify(await nativeSearch(args, exec, mode, workspace, originalGrep, scope, 'fallback', corpus))
      }
      const scopePath = scope?.path || ''
      if ((mode === 'exact' || mode === 'auto') && scopePath && !index.coversScope(scopePath)) {
        return JSON.stringify(await nativeSearch(args, exec, mode, workspace, originalGrep, scope, null, corpus))
      }
      const wanted = requestedHitCount(args, mode, query)
      const respond = async (rawHits, coverage = {}, status = 'ready') => {
        const revision = `${wikiIndex ? `${index.revision}:${wikiIndex.revision}` : index.revision}:${contextSignals.version(exec.agent)}`
        const recentPaths = contextSignals.recent(exec.agent)
        let graphScores = new Map()
        if (index.structureReady) {
          const cacheKey = `${index.revision}:${query}:${recentPaths.join(',')}`
          if (index.graphCache?.key !== cacheKey) {
            const graph = index.graphData()
            index.graphCache = { key: cacheKey, scores: graphPersonalization(graph.components, graph.calls, recentPaths, query) }
          }
          graphScores = index.graphCache.scores
        }
        const ranked = personalizeHits(rawHits, { recentPaths, graphScores })
        const page = cursorPage(ranked, args, mode, query, revision)
        return JSON.stringify({
          hits: await presentHits(page.hits, workspace, new Map()),
          nextCursor: page.nextCursor,
          indexStatus: status,
          coverage: { code: 'complete', watcher: index.watchStatus, backgroundError: index.backgroundError || undefined, ...coverage },
          timing: { totalMs: Math.round((performance.now() - started) * 100) / 100 },
        })
      }
      const identifier = /^[A-Za-z_$][\w$]*$/.test(query)
      if (mode === 'auto' && corpus !== 'wiki' && identifier && query.length >= 3) {
        let structureError = null
        try { await structureFor(index, workspace, exec) } catch (error) {
          if (!String(error?.message || error).startsWith('INDEX_NOT_READY')) throw error
          structureError = String(error?.message || error)
        }
        const sets = []
        if (index.structureReady) sets.push({ hits: index.searchSymbol(query, wanted, scope), weight: 2 })
        sets.push({ hits: index.searchExact(query, wanted, scope), weight: 1 })
        if (wikiIndex) sets.push({ hits: wikiIndex.searchExact(query, wanted, scope), weight: WIKI_FUSION_WEIGHT })
        const hits = rrfFuse(sets, wanted)
        return respond(hits, { ...(index.structureCoverage || {}), ...(structureError ? { structureError } : {}) }, structureError ? 'degraded' : 'ready')
      }
      if (mode === 'auto' && !identifier) {
        if (wikiIndex) {
          return respond(rrfFuse([
            { hits: index.searchLexical(query, wanted, scope), weight: 1 },
            { hits: wikiIndex.searchLexical(query, wanted, scope), weight: WIKI_FUSION_WEIGHT },
          ], wanted))
        }
        return respond(index.searchLexical(query, wanted, scope))
      }
      if (mode === 'symbol' || mode === 'references') {
        if (corpus === 'wiki') return respond(index.searchExact(query, wanted, scope))
        await structureFor(index, workspace, exec)
        const structural = mode === 'symbol'
          ? { hits: index.searchSymbol(query, wanted, scope), unresolved: 0 }
          : index.searchReferences(query, wanted, scope)
        const coverage = {
          unresolvedCalls: structural.unresolved,
          ...(index.structureCoverage || {}),
        }
        if (wikiIndex) {
          return respond(rrfFuse([
            { hits: structural.hits, weight: 2 },
            { hits: wikiIndex.searchExact(query, wanted, scope), weight: WIKI_FUSION_WEIGHT },
          ], wanted), coverage)
        }
        return respond(structural.hits, coverage)
      }
      if (mode !== 'exact' && mode !== 'auto') throw new Error(`INDEX_NOT_READY: ${mode} 索引尚未就绪`)
      if (wikiIndex) {
        return respond(rrfFuse([
          { hits: index.searchExact(query, wanted, scope), weight: 1 },
          { hits: wikiIndex.searchExact(query, wanted, scope), weight: WIKI_FUSION_WEIGHT },
        ], wanted))
      }
      return respond(index.searchExact(query, wanted, scope))
    },
  }

  const nativeReadOutput = originalRead?.output
  const read = {
    name: 'codewiki_read',
    description: 'Read through a codewiki_search ref or delegate file_path/offset/limit directly to the original DSH read tool.',
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        file_path: { type: 'string' },
        offset: { type: 'integer', minimum: 1 },
        limit: { type: 'integer', minimum: 1, maximum: 2000 },
      },
      additionalProperties: false,
    },
    output: nativeReadOutput ? {
      ...nativeReadOutput,
      // 原生 read 的 render 把入参当 file_path 解析；codewiki_read 用 ref 调用时入参没有 file_path，
      // 必须从已读结果回填，否则渲染阶段在 args.file_path.trim() 处报错。
      render(args, value) {
        if (args?.ref === undefined) return nativeReadOutput.render(args, value)
        return nativeReadOutput.render({
          file_path: value.path,
          offset: value.offset,
          limit: Math.max(1, value.lines?.length ?? 0),
        }, value)
      },
    } : undefined,
    presentCall(args) {
      if (args.ref) return { card: 'generic', title: 'Read codewiki search reference', kind: 'read' }
      return originalRead?.presentCall?.({ file_path: args.file_path, offset: args.offset, limit: args.limit })
    },
    presentResult(args, result) {
      return originalRead?.presentResult?.(args, result)
    },
    host: 'bound',
    isConcurrencySafe: () => true,
    resolveHost: (args, exec) => originalRead?.resolveHost?.(args, exec),
    async execute(args, exec) {
      if (configValue('searchEnabled') === false) throw new Error('SEARCH_DISABLED: codewiki 读取已停用')
      if (!originalRead) throw new Error('READ_UNAVAILABLE: 未捕获 DSH 原始 read 工具')
      if (args.ref) {
        if (exec.host) throw new Error('REMOTE_REF_UNSUPPORTED: 本机搜索引用不能用于远程工作区')
        const mapped = await resolveSearchRef(args.ref, resolveWorkspace(exec))
        const result = await originalRead.execute(mapped, exec)
        recordRead(exec, result.path || mapped.file_path)
        return result
      }
      if (!args.file_path) throw new Error('INVALID_READ_ARGUMENTS: 请提供 ref 或 file_path')
      const mapped = { file_path: args.file_path }
      if (args.offset !== undefined) mapped.offset = args.offset
      if (args.limit !== undefined) mapped.limit = args.limit
      const result = await originalRead.execute(mapped, exec)
      recordRead(exec, result.path || mapped.file_path)
      return result
    },
  }

  return {
    search,
    read,
    recordObservation(filePath, exec) {
      recordRead(exec, filePath)
    },
    async dispose() {
      const current = [...indexes.values()]
      for (const index of current) index.stopWatching()
      await Promise.all(current.map(index => index.reconciling))
      await Promise.allSettled(current.map(index => index.structurePromise))
      if (options.closeIndexes === false) return
      for (const index of current) index.close()
      indexes.clear()
    },
  }
}