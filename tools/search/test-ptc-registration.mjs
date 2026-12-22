import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

// 真实 DSH 运行时回归：在 PTC 根注册表下安装插件，必须能从 agent 作用域取到原生 read/grep，
// 再把 codewiki_search / codewiki_read 注册为该作用域的 PTC SDK 绑定。
// 运行方式：ELECTRON_RUN_AS_NODE=1 DSH_CHECKOUT=<app.asar/dsh> <DSH_NODE_EXECUTABLE> tools/search/run-tests.mjs tools/search/test-ptc-registration.mjs
const checkout = process.env.DSH_CHECKOUT
assert.ok(checkout, 'DSH_CHECKOUT is required for the real DSH PTC registration test')
const dshPackage = name => pathToFileURL(path.join(checkout, 'node_modules', '@deepseek-ai', name, 'lib', 'index.js')).href
const { Context } = await import(dshPackage('cordis'))
const { default: ToolsService, defineTool } = await import(dshPackage('dsh-tools'))
const { default: SystemPrompt } = await import(dshPackage('dsh-system-prompt'))
const { PtcToolRegistry } = await import(dshPackage('dsh-tool-registry-ptc'))
const { PtcRuntime } = await import(dshPackage('dsh-ptc-runtime'))
const { createScope } = await import(dshPackage('dsh-scope'))
const { installSearchTools } = await import('../../index.js')

class FixtureRuntime extends PtcRuntime {
  language = 'typescript'
  isolation = 'fixture'
  get programFormat() { return 'function-body' }
  get executionInstructions() { return 'Fixture runtime.' }
  get timeout() { return { defaultMs: 120000, maxMs: 600000 } }
  resolve(request) { return { ...request, cwd: request.cwd ?? process.cwd(), timeoutMs: request.timeoutMs ?? 120000 } }
  async run() { return { output: [] } }
}

async function waitFor(predicate, label) {
  const deadline = Date.now() + 3000
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

const ctx = new Context()
// SystemPrompt 需要 sessionProjections 服务；注册链路不读取投影状态，用最小契约桩即可。
ctx.provide('sessionProjections', { register: async () => ({ stateOf: () => undefined }) })
await ctx.plugin(SystemPrompt)
await ctx.plugin(ToolsService)
await ctx.plugin(FixtureRuntime)
const tools = ctx.get('tools')
assert.ok(tools, 'ToolsService must be active')

const cwd = process.cwd()
const makeAgent = (id) => {
  const agent = { id, session: { header: { cwd } } }
  const scope = createScope(ctx, agent)
  agent.ctx = scope.ctx
  return agent
}
const agent = makeAgent('ptc-existing')
ctx.provide('agents', { list: () => [agent] })
ctx.provide('workingDirectory', { get: () => cwd })

const readOutput = {
  schema: { type: 'object', properties: {}, additionalProperties: false },
  render: () => [{ type: 'text', text: 'read' }],
  presentationMeta: () => ({ path: 'value.js' }),
}
const readDef = defineTool({
  name: 'read', description: 'Read a file.', parameters: {},
  output: readOutput, presentResult: () => ({ card: 'read' }),
  execute: async () => ({}),
})
const grepDef = defineTool({
  name: 'grep', description: 'Search files.', parameters: {},
  output: { schema: readOutput.schema, render: () => [{ type: 'text', text: 'grep' }] },
  execute: async () => ({ matches: [] }),
})
const registerNativeFiles = target => target.ctx.inject(['tools'], (rc) => {
  rc.tools.register(readDef)
  rc.tools.register(grepDef)
})
await registerNativeFiles(agent)

let registry
await ctx.plugin({
  inject: ['tools', 'systemPrompt', 'ptcRuntime'],
  apply(owner) {
    registry = new PtcToolRegistry(owner, { name: 'run_code' })
    registry.mountRoot()
  },
})
assert.deepEqual(tools.getAll(agent).map(tool => tool.name), ['run_code'])
assert.equal(registry.get('read'), undefined, 'PTC root must only expose run_code directly')
assert.deepEqual(registry.bindings(agent).map(tool => tool.name).sort(), ['grep', 'read'])

const plugin = ctx.plugin({ apply: c => installSearchTools(c, { searchEnabled: true, nativeEnginePython: 'python' }) })
await plugin
await waitFor(() => {
  const names = registry.bindings(agent).map(tool => tool.name)
  return names.includes('codewiki_search') && names.includes('codewiki_read')
}, 'PTC bindings to include codewiki_search/codewiki_read')

const bindings = registry.bindings(agent)
const search = bindings.find(tool => tool.name === 'codewiki_search')
const read = bindings.find(tool => tool.name === 'codewiki_read')
const originalRead = bindings.find(tool => tool.name === 'read')
assert.equal(typeof search.output.render, 'function')
assert.equal(search.output.schema.type, 'string')
assert.equal(read.output.schema, originalRead.output.schema)
assert.equal(typeof read.output.render, 'function')
assert.equal(typeof read.output.presentationMeta, 'function')
assert.deepEqual(read.output.presentationMeta({}, {}), { path: 'value.js' })
assert.deepEqual(read.presentResult({}, {}), { card: 'read' })
assert.ok(tools.visible(agent).has('codewiki_search'))
assert.ok(tools.visible(agent).has('codewiki_read'))

// 插件加载后新建的 PTC 会话走 agent/created 路径，也必须拿到同一组绑定。
const created = makeAgent('ptc-created')
await registerNativeFiles(created)
await ctx.emit('agent/created', { agent: created })
await waitFor(() => registry.bindings(created).some(tool => tool.name === 'codewiki_search'), 'agent/created bindings')
assert.ok(registry.bindings(created).some(tool => tool.name === 'codewiki_read'))

await plugin.dispose()
await waitFor(() => [agent, created].every(target => registry.bindings(target).every(tool => !tool.name.startsWith('codewiki_'))), 'plugin unload to release search bindings for every agent')
await ctx.fiber.dispose()
console.log('ok real DSH PTC root binds codewiki_search/codewiki_read for existing and new agents')
