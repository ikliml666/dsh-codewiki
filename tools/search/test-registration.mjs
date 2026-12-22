import assert from 'node:assert/strict'
import { installSearchTools } from '../../index.js'
import { encodeSearchRef } from '../../lib/search/refs.js'

const registered = new Map()
const originalRead = {
  name: 'read',
  output: { marker: 'original-output', schema: { type: 'object' }, render: (a, v) => [{ type: 'text', text: a.file_path + ':' + JSON.stringify(v) }] },
  execute: async args => ({ path: args.file_path, args }),
  presentResult: () => ({ card: 'read' }),
}
const originalGrep = { name: 'grep', execute: async () => ({ matches: [] }) }
const visibleTools = new Map([['read', originalRead], ['grep', originalGrep]])
const tools = {
  // 模拟 PTC 根：模型直接可见的只有 run_code，其余工具通过 visible(scope) 提供真实定义。
  get(name) { return name === 'run_code' ? { name: 'run_code' } : undefined },
  visible() { return new Map(visibleTools) },
  register(definition) {
    assert.equal(registered.has(definition.name), false, `duplicate ${definition.name}`)
    assert.ok(definition.output && typeof definition.output.render === 'function', `${definition.name} 缺少 output.render`)
    assert.equal(typeof definition.output.schema, 'object', `${definition.name} 缺少 output.schema`)
    registered.set(definition.name, definition)
    visibleTools.set(definition.name, definition)
    return () => { registered.delete(definition.name); visibleTools.delete(definition.name) }
  },
}
const agent = {
  session: { header: { cwd: process.cwd() } },
  ctx: {
    inject(names, callback) {
      if (!names.includes('tools')) return
      // 与运行中的 Cordis 一致：读取未 inject 的服务属性会直接抛错。
      const scoped = new Proxy({ tools }, {
        get(target, prop) {
          if (prop in target) return target[prop]
          throw new Error(`cannot get property "${String(prop)}" without inject`)
        },
      })
      callback(scoped)
    },
  },
}
const listeners = new Map()
let dispose
const ctx = {
  inject(names, callback) {
    if (names.includes('agents')) callback({ agents: { list: () => [agent] } })
    if (names.includes('workingDirectory')) callback({ workingDirectory: { get: session => session?.header?.cwd } })
  },
  on(name, listener) { listeners.set(name, listener) },
  effect(callback) { dispose = callback() },
}
let searchEnabled = true
await installSearchTools(ctx, { searchEnabled: { get: () => searchEnabled }, nativeEnginePython: 'python' })
assert.ok(registered.has('codewiki_search'))
assert.ok(registered.has('codewiki_read'))
assert.equal(registered.get('codewiki_read').output.schema, originalRead.output.schema)
assert.equal(registered.get('codewiki_read').output.marker, originalRead.output.marker)
assert.equal(
  registered.get('codewiki_read').output.render({ ref: encodeSearchRef({ path: 'a.md', line: 3, endLine: 3, contentHash: '0'.repeat(64) }) }, { path: '/repo/a.md', offset: 3, lines: [{ number: 3, text: 'x' }] })[0].text,
  '/repo/a.md:' + JSON.stringify({ path: '/repo/a.md', offset: 3, lines: [{ number: 3, text: 'x' }] }),
)
assert.equal(
  registered.get('codewiki_read').output.render({ file_path: '/repo/a.md' }, { path: '/repo/a.md', offset: 1, lines: [] })[0].text,
  '/repo/a.md:' + JSON.stringify({ path: '/repo/a.md', offset: 1, lines: [] }),
)
assert.deepEqual(registered.get('codewiki_read').presentResult({}, {}), { card: 'read' })
assert.equal(originalRead.name, 'read')
assert.equal(originalGrep.name, 'grep')
agent.session.header.cwd = ''
await assert.rejects(() => registered.get('codewiki_search').execute({ query: 'a.', mode: 'exact' }, { agent }), /WORKSPACE_UNAVAILABLE/)
listeners.get('fs/observed')({ displayPath: 'value.js' }, { kind: 'present' }, { agent, name: 'write' })
listeners.get('fs/observed')({ displayPath: '/remote/value.js' }, { kind: 'present' }, { agent, name: 'read', host: { id: 'ssh:test' } })
agent.session.header.cwd = process.cwd()
searchEnabled = false
await assert.rejects(() => registered.get('codewiki_search').execute({ query: 'alpha' }, { agent }), /SEARCH_DISABLED/)
await assert.rejects(() => registered.get('codewiki_read').execute({ file_path: 'value.js' }, { agent }), /SEARCH_DISABLED/)
await dispose()
assert.equal(registered.size, 0, 'registration disposers must run on unload')
console.log('ok per-agent registration preserves original read presentation')