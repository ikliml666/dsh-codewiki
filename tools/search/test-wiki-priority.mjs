import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createSearchTools } from '../../lib/search/tools.js'
import { hasCompiledWiki } from '../../lib/compiled-wiki.js'
import { installUpdateReminder } from '../../index.js'

const checkout = process.env.DSH_CHECKOUT
assert.ok(checkout, 'DSH_CHECKOUT is required for the wiki priority test')

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-search-wiki-priority-'))
const makeRepo = (name, { compiled = false, codeWiki = false, skeleton = false } = {}) => {
  const repo = path.join(tmp, name)
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'src', 'engine.js'), "export function createEngine() {\n  // the generation pipeline ignores this unique priority token\n  return 'createEngine'\n}\n")
  if (compiled) {
    fs.mkdirSync(path.join(repo, '.codewiki', 'modules'), { recursive: true })
    fs.writeFileSync(path.join(repo, '.codewiki', 'modules', 'engine.md'), '# Engine\nThe generation pipeline preserves module boundaries.\nunique priority token: createEngine explains the generation pipeline.\n')
  }
  if (codeWiki) fs.writeFileSync(path.join(repo, 'CodeWiki.md'), '# Wiki\nSee the generation pipeline module.\n')
  if (skeleton) {
    fs.mkdirSync(path.join(repo, '.codewiki', '_native-state'), { recursive: true })
    fs.writeFileSync(path.join(repo, '.codewiki', '_native-state', 'private.md'), 'the generation pipeline private state\n')
  }
  return repo
}

const wikiRepo = makeRepo('wiki', { compiled: true, codeWiki: true })
const plainRepo = makeRepo('plain', { codeWiki: true })
const skeletonRepo = makeRepo('skeleton', { skeleton: true })
assert.equal(hasCompiledWiki(wikiRepo), true)
assert.equal(hasCompiledWiki(plainRepo), false, 'CodeWiki.md 单独存在不算有编译 Wiki')
assert.equal(hasCompiledWiki(skeletonRepo), false, '_ 开头的骨架目录不算对外 Wiki 文章')
assert.equal(hasCompiledWiki(path.join(tmp, 'missing')), false)
const fileRepo = path.join(tmp, 'not-dir')
fs.mkdirSync(fileRepo, { recursive: true })
fs.writeFileSync(path.join(fileRepo, '.codewiki'), 'not a directory')
assert.equal(hasCompiledWiki(fileRepo), false, '.codewiki 是文件时按没有目录处理')

const structure = {
  components: [{ id: 1, name: 'createEngine', component_type: 'function', relative_path: 'src/engine.js', start_line: 1, end_line: 4, language: 'javascript' }],
  calls: [],
  coverage: { components: 1, calls: 0 },
}
const runtime = createSearchTools({
  cacheRoot: path.join(tmp, 'cache'),
  config: { searchEnabled: true },
  analyzeWorkspace: async () => structure,
  originalRead: { execute: async args => args },
  originalGrep: { execute: async () => { throw new Error('compiled-wiki priority search must not call native grep') } },
})
const execFor = repo => ({ agent: { session: { header: { cwd: repo } } }, signal: new AbortController().signal })
const search = async (repo, args) => JSON.parse(await runtime.search.execute(args, execFor(repo)))

const auto = await search(wikiRepo, { query: 'unique priority token', mode: 'auto' })
assert.ok(auto.hits.some(hit => hit.path === 'src/engine.js'), '默认检索仍要包含代码命中')
assert.ok(auto.hits.some(hit => hit.path === '.codewiki/modules/engine.md'), '有编译 Wiki 时默认检索要包含 Wiki 命中')
const isWikiHit = hit => hit.path === 'CodeWiki.md' || hit.path.startsWith('.codewiki/')
const indexOfPath = (hits, target) => hits.findIndex(hit => hit.path === target)
assert.ok(isWikiHit(auto.hits[0]), 'Wiki 命中要排在代码命中之前')
assert.ok(indexOfPath(auto.hits, '.codewiki/modules/engine.md') < indexOfPath(auto.hits, 'src/engine.js'))
assert.ok(auto.hits[0].score > auto.hits.find(hit => !isWikiHit(hit)).score, 'natural auto 的 Wiki 首位得分必须高于代码，不能依赖同分路径排序')

const exact = await search(wikiRepo, { query: 'unique priority token', mode: 'exact' })
assert.ok(isWikiHit(exact.hits[0]), 'exact 模式下 Wiki 同样优先')
assert.ok(indexOfPath(exact.hits, '.codewiki/modules/engine.md') < indexOfPath(exact.hits, 'src/engine.js'))
assert.ok(exact.hits.some(hit => hit.path === 'src/engine.js'))
assert.ok(exact.hits[0].score > exact.hits.find(hit => !isWikiHit(hit)).score, 'exact 的 Wiki 首位得分必须高于代码，不能依赖同分路径排序')

const autoIdentifier = await search(wikiRepo, { query: 'createEngine', mode: 'auto' })
assert.ok(isWikiHit(autoIdentifier.hits[0]), 'auto 标识符路径 Wiki 也要优先')
assert.ok(autoIdentifier.hits.some(hit => hit.path === 'src/engine.js' && hit.kind === 'definition'), 'auto 标识符仍要保留代码结构命中')
const symbolSearch = await search(wikiRepo, { query: 'createEngine', mode: 'symbol' })
assert.ok(isWikiHit(symbolSearch.hits[0]), 'symbol 路径 Wiki 也要优先')
assert.ok(symbolSearch.hits.some(hit => hit.path === 'src/engine.js' && hit.kind === 'definition'))

const heavyExec = execFor(wikiRepo)
runtime.recordObservation('src/engine.js', heavyExec)
const heavy = JSON.parse(await runtime.search.execute({ query: 'createEngine', mode: 'auto' }, heavyExec))
assert.ok(isWikiHit(heavy.hits[0]), '代码 symbol+exact 双路并叠满 recent/graph 加成时 Wiki 首位仍优先')
const heavyCode = heavy.hits.find(hit => hit.path === 'src/engine.js' && hit.kind === 'definition')
assert.ok(heavyCode && heavyCode.scoreBreakdown.context.recent > 0 && heavyCode.scoreBreakdown.context.graph > 0, '最坏场景夹具必须叠满 recent/graph 加成')

const codeOnly = await search(wikiRepo, { query: 'unique priority token', mode: 'exact', corpus: 'code' })
assert.ok(codeOnly.hits.length > 0)
assert.ok(codeOnly.hits.every(hit => !hit.path.startsWith('.codewiki/')), '显式 corpus=code 不得混入 Wiki')

const wikiOnly = await search(wikiRepo, { query: 'unique priority token', mode: 'exact', corpus: 'wiki' })
assert.ok(wikiOnly.hits.length > 0)
assert.ok(wikiOnly.hits.every(hit => hit.path.startsWith('.codewiki/') || hit.path === 'CodeWiki.md'))

const plain = await search(plainRepo, { query: 'unique priority token', mode: 'exact' })
assert.ok(plain.hits.some(hit => hit.path === 'src/engine.js'))
assert.ok(plain.hits.every(hit => !hit.path.startsWith('.codewiki/')), '没有编译 Wiki 时默认只搜 code 语料')

const skeleton = await search(skeletonRepo, { query: 'unique priority token', mode: 'exact' })
assert.ok(skeleton.hits.every(hit => !hit.path.startsWith('.codewiki/')), '只有骨架目录时默认不搜 Wiki')

await runtime.dispose()

const orders = {
  HARNESS_IDENTITY: -1000,
  DEPLOYMENT_PERSONA_PREFIX: 0,
  BEHAVIOR_PROGRESS_UPDATES: 100,
  PLAN_POLICY: 500,
  TEAM_POLICY: 600,
  PTC_ONLY: 800,
  FILE_REFERENCE: 900,
  TOOL_BASH: 1000,
  TOOL_GREP: 1500,
  TOOL_REPORT: 2900,
  TOOLS_SDK: 5000,
}
function sectionsFor(repo, config) {
  const sections = []
  const agent = {
    session: { header: { cwd: repo } },
    ctx: {
      inject(names, callback) {
        assert.deepEqual(names, ['systemPrompt'])
        callback({
          systemPrompt: {
            section: section => sections.push(section),
            getSectionOrder: name => orders[name],
          },
        })
      },
    },
  }
  let onAgentCreated
  const ctx = {
    on(name, callback) {
      if (name === 'agent/created') onAgentCreated = callback
    },
  }
  installUpdateReminder(ctx, config)
  onAgentCreated({ agent })
  return sections
}

const systemPromptModule = await import(pathToFileURL(path.join(
  checkout, 'node_modules', '@deepseek-ai', 'dsh-system-prompt', 'lib', 'index.js',
)).href)
const Service = systemPromptModule.SystemPrompt ?? systemPromptModule.default
const actualOrder = name => Service.prototype.getSectionOrder.call(null, name)
assert.equal(actualOrder('DEPLOYMENT_PERSONA_PREFIX'), 0)
assert.equal(actualOrder('HARNESS_IDENTITY'), -1000)
assert.equal(actualOrder('BEHAVIOR_PROGRESS_UPDATES'), 100)
assert.equal(actualOrder('PLAN_POLICY'), 500)
assert.equal(actualOrder('PTC_ONLY'), 800)
assert.equal(actualOrder('TOOL_GREP'), 1500)
assert.equal(actualOrder('TOOL_REPORT'), 2900)
assert.equal(actualOrder('TOOLS_SDK'), 5000)
for (const [name, value] of Object.entries(orders)) {
  assert.equal(actualOrder(name), value, `mock order drifted from real DSH for ${name}`)
}

const enabled = { updateReminder: true, searchEnabled: true }
const sections = sectionsFor(wikiRepo, enabled)
const priority = sections.find(section => section.name === 'codewiki:compiled-wiki-first')
const reminder = sections.find(section => section.name === 'codewiki:update-reminder')
assert.ok(priority, '缺少 codewiki:compiled-wiki-first section')
assert.ok(reminder, '缺少 codewiki:update-reminder section')
assert.equal(priority.order, 1, 'Wiki 优先指引必须紧跟 deployment persona（order 0）')
assert.ok(priority.order < orders.BEHAVIOR_PROGRESS_UPDATES)
assert.ok(priority.order < orders.PLAN_POLICY)
assert.ok(priority.order < orders.PTC_ONLY)
assert.ok(priority.order < orders.TOOL_GREP)
assert.ok(priority.order < reminder.order)
const text = priority.text()
assert.match(text, /codewiki_search/)
assert.match(text, /codewiki_read/)
assert.match(text, /Wiki 命中排在前面/)
assert.ok(reminder.text().length > 0, '有 CodeWiki.md 时维护提醒仍注入')

const plainSections = sectionsFor(plainRepo, enabled)
assert.equal(plainSections.find(section => section.name === 'codewiki:compiled-wiki-first').text(), '', '无编译 Wiki 时不出现优先指引')
assert.ok(plainSections.find(section => section.name === 'codewiki:update-reminder').text().length > 0)

const disabledSections = sectionsFor(wikiRepo, { updateReminder: false, searchEnabled: true })
assert.equal(disabledSections.find(section => section.name === 'codewiki:compiled-wiki-first').text(), '')
assert.equal(disabledSections.find(section => section.name === 'codewiki:update-reminder').text(), '')

const searchOffSections = sectionsFor(wikiRepo, { updateReminder: true, searchEnabled: false })
assert.equal(searchOffSections.find(section => section.name === 'codewiki:compiled-wiki-first').text(), '', '搜索工具停用时不得引导使用 codewiki_search')
assert.ok(searchOffSections.find(section => section.name === 'codewiki:update-reminder').text().length > 0)

const volatileSections = sectionsFor(wikiRepo, {
  updateReminder: { get: () => true },
  searchEnabled: { get: () => true },
})
assert.match(volatileSections.find(section => section.name === 'codewiki:compiled-wiki-first').text(), /codewiki_search/)

const dshPackage = name => pathToFileURL(path.join(checkout, 'node_modules', '@deepseek-ai', name, 'lib', 'index.js')).href
const { Context } = await import(dshPackage('cordis'))
const { createScope } = await import(dshPackage('dsh-scope'))
const { renderPrompt } = systemPromptModule
const ctx = new Context()
ctx.provide('sessionProjections', { register: async () => ({ stateOf: () => undefined }) })
await ctx.plugin(systemPromptModule.default ?? systemPromptModule.SystemPrompt)
const sp = ctx.get('systemPrompt')
const agent = { id: 'wiki-priority', session: { header: { cwd: wikiRepo } } }
const scope = createScope(ctx, agent)
agent.ctx = scope.ctx
ctx.provide('agents', { list: () => [agent] })
installUpdateReminder(ctx, enabled)
ctx.emit('agent/created', { agent })
await new Promise(resolve => setTimeout(resolve, 50))
const assembly = await sp.assemble({ scope: agent })
const prioritySection = assembly.sections.find(section => section.name === 'codewiki:compiled-wiki-first')
assert.ok(prioritySection, '真实 DSH SystemPrompt 必须装配出 codewiki:compiled-wiki-first')
assert.equal(prioritySection.order, 1)
const names = assembly.sections.map(section => section.name)
assert.ok(names.indexOf('codewiki:compiled-wiki-first') < names.indexOf('codewiki:update-reminder'))
assert.ok(assembly.sections.every(section => section.name === 'codewiki:compiled-wiki-first' || section.order <= 0 || section.order > 1),
  'Wiki 优先指引必须位于 identity / persona 之外所有 section 之前')
assert.match(renderPrompt(assembly), /【CodeWiki 优先】/)
assert.match(renderPrompt(assembly), /codewiki_search/)
await scope.dispose?.()
await ctx.fiber.dispose()

console.log('ok compiled-wiki tools are first: prompt priority + default both with wiki-ranked hits')
