// 行为验证：设置页「按环节设档位」的选项必须跟随当前所选模型的思考档位（/api/codewiki/model-efforts）。
// 运行：node tools/verify-effort-options.mjs [--client <client.js 路径>]
// 用微型 React hooks 运行时加载真实 client.js 的 factory 并渲染 CodewikiCard（设置页组件），
// fetch 替身按用例返回模型目录 / 模型档位；断言四个环节下拉与主「思考程度」下拉的 option 值。
import fs from 'node:fs'
import vm from 'node:vm'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const clientPath = argv.includes('--client')
  ? path.resolve(argv[argv.indexOf('--client') + 1])
  : path.join(repoRoot, 'client.js')
const code = fs.readFileSync(clientPath, 'utf8')

const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))

// 只实现 CodewikiCard 用到的 6 个 React API：createElement / Fragment / useState / useEffect / useMemo / useRef。
function makeRuntime() {
  const slots = []
  let cursor = 0
  let dirty = false
  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      const p = { ...(props ?? {}) }
      if (children.length === 1) p.children = children[0]
      else if (children.length > 1) p.children = children
      return { type, props: p }
    },
    useState(init) {
      const i = cursor++
      if (!slots[i]) slots[i] = { kind: 'state', value: typeof init === 'function' ? init() : init }
      const slot = slots[i]
      const set = (next) => {
        const v = typeof next === 'function' ? next(slot.value) : next
        if (Object.is(v, slot.value)) return
        slot.value = v
        dirty = true
      }
      return [slot.value, set]
    },
    useRef(init) {
      const i = cursor++
      if (!slots[i]) slots[i] = { kind: 'ref', current: init }
      return slots[i]
    },
    useMemo(fn, deps) {
      const i = cursor++
      const s = slots[i]
      if (!s || !sameDeps(s.deps, deps)) slots[i] = { kind: 'memo', deps, value: fn() }
      return slots[i].value
    },
    useEffect(fn, deps) {
      const i = cursor++
      const s = slots[i]
      if (!s || !sameDeps(s.deps, deps)) {
        slots[i] = { kind: 'effect', deps, cleanup: s?.cleanup, create: fn, run: true }
      }
    },
  }
  return {
    React,
    render(component, props) {
      cursor = 0
      const tree = component(props)
      for (const s of slots) {
        if (s?.kind === 'effect' && s.run) {
          s.run = false
          if (typeof s.cleanup === 'function') s.cleanup()
          s.cleanup = s.create()
        }
      }
      return tree
    },
    dirty: () => dirty,
    resetDirty: () => { dirty = false },
  }
}

const PRIMITIVE_NAMES = ['Switch', 'Button', 'Input', 'Tag', 'MarkdownText', 'SegmentedTabs']

// 加载真实 client.js，借 apply(ctx) 捕获设置页组件 CodewikiCard。
function loadCard({ config, providers, effortsByModel, effortsError, effortsPending }) {
  const runtime = makeRuntime()
  const primitives = {}
  for (const name of PRIMITIVE_NAMES) primitives[name] = () => null
  const fetchImpl = (url) => {
    const u = new URL(String(url), 'http://localhost')
    // 挂起模型档位请求，用来观察加载中状态；其余接口照常即时返回。
    if (u.pathname === '/api/codewiki/model-efforts' && effortsPending) return new Promise(() => {})
    let body
    if (u.pathname === '/api/codewiki/models') {
      body = { ok: true, providers }
    } else if (u.pathname === '/api/codewiki/model-efforts') {
      const key = `${u.searchParams.get('provider')}/${u.searchParams.get('model')}`
      if (effortsError) body = { ok: false, error: effortsError, efforts: [], defaultEffort: null }
      else body = { ok: true, efforts: effortsByModel[key] ?? [], defaultEffort: null }
    } else {
      body = { ok: true }
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => body })
  }
  let exported = null
  const sandbox = {
    window: { __ModuleLoader__: { load(entry) {
      exported = entry.factory((name) => {
        if (name === 'react') return runtime.React
        if (name === '@deepseek-ai/dsh-client-ui-primitives') return primitives
        throw new Error(`unexpected require(${name})`)
      })
    } } },
    document: {
      createElement: () => ({ dataset: {}, textContent: '' }),
      head: { querySelector: () => null, appendChild: () => {} },
    },
    fetch: fetchImpl,
    structuredClone,
    setTimeout,
    clearTimeout,
    console,
  }
  vm.runInNewContext(code, sandbox, { filename: clientPath })
  assert.ok(exported && typeof exported.apply === 'function', 'client.js factory 未返回插件对象')
  let mounted = null
  const ctx = {
    effect(fn) { fn() },
    locale: { bind: () => (key) => key, register: () => () => {} },
    configForms: {
      get: () => ({
        getSnapshot: () => ({ status: 'ready', value: config, revision: 1, writable: true }),
        subscribe: () => () => {},
        mutate: async () => true,
      }),
    },
    slots: {
      inject: (_name, fn) => fn(),
      register: (meta, component) => {
        if (meta?.name === 'plugins.item') mounted = component
        return () => {}
      },
    },
  }
  exported.apply(ctx)
  assert.ok(typeof mounted === 'function', '未捕获到 plugins.item 设置页组件')
  return { runtime, Card: mounted }
}

// 渲染并冲刷 effect/fetch 微任务，直到状态不再变化。
async function settle(runtime, Card) {
  let tree = null
  for (let i = 0; i < 30; i++) {
    runtime.resetDirty()
    tree = runtime.render(Card, { view: 'page' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    if (!runtime.dirty()) return tree
  }
  throw new Error('组件在 30 轮内未稳定')
}

function findAll(node, pred, out = []) {
  if (node == null || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const n of node) findAll(n, pred, out); return out }
  if (pred(node)) out.push(node)
  if (node.props) findAll(node.props.children, pred, out)
  return out
}

const hasProp = (name) => (node) => node.props != null && Object.prototype.hasOwnProperty.call(node.props, name)

function stageSelects(tree) {
  const root = findAll(tree, hasProp('data-dscw-stages'))[0]
  if (!root) return null
  const rows = findAll(root, hasProp('data-dscw-stage'))
  return rows.map((row) => {
    const label = findAll(row, (n) => n.type === 'span' && hasProp('data-dscw-stagelabel')(n))[0]
    const select = findAll(row, (n) => n.type === 'select')[0]
    const options = findAll(select, (n) => n.type === 'option')
    return {
      label: label?.props?.children,
      value: select?.props?.value,
      options: options.map((o) => String(o.props?.value ?? '')),
    }
  })
}

const hintsOf = (node) => findAll(node, hasProp('data-dscw-hint')).map((n) => String(n.props.children ?? '')).join(' | ')

// 按环节设档位的字段容器：紧跟 label 文本为 effortByStage 的那个兄弟 div。
// 提示断言限定在这个字段内，主「思考程度」下拉的同名提示不能替它作证。
function effortByStageField(tree) {
  for (const parent of findAll(tree, (n) => Array.isArray(n.props?.children))) {
    const kids = parent.props.children
    const i = kids.findIndex((k) => k && k.type === 'label' && k.props?.children === 'effortByStage')
    if (i >= 0) return kids[i + 1]
  }
  return null
}

const provider = (models) => [{ id: 'workbuddy', name: 'WorkBuddy', models }]
const MODELS = provider([{ id: 'hy4flash-free', name: 'Hy4 flash · x0.00' }])
const baseConfig = {
  batchProvider: 'workbuddy',
  batchModel: 'hy4flash-free',
  batchReasoningEffort: 'high',
  effortByStage: {},
  maxConcurrency: 4,
  moduleConcurrency: 0,
  serialProjects: 1,
  parallelProjects: 1,
  articleLanguage: '',
  autoCommit: true,
  autoUpdate: false,
  autoUpdateMin: 30,
  excludePaths: '',
  requestLimit: 100,
  emptyStreakLimit: 3,
  historyCompactionKeep: 3,
}

let pass = 0
let fail = 0
async function check(name, fn) {
  try { await fn(); pass++; console.log(`  ok   ${name}`) }
  catch (err) { fail++; console.error(`FAIL   ${name}\n       ${err?.message ?? err}`) }
}

console.log(`client: ${clientPath}`)

// 用户场景：模型只声明 High (high)，按环节下拉不得混入 off/low/medium/xhigh/max。
await check('模型声明 high 时，按环节四组下拉只列 (兜底)+high', async () => {
  const { runtime, Card } = loadCard({
    config: { ...baseConfig },
    providers: MODELS,
    effortsByModel: { 'workbuddy/hy4flash-free': [{ id: 'high', name: 'High', description: '' }] },
  })
  const tree = await settle(runtime, Card)
  const selects = stageSelects(tree)
  assert.ok(selects && selects.length === 4, `期望 4 组按环节下拉，实际 ${selects?.length}`)
  for (const s of selects) assert.deepEqual(s.options, ['', 'high'], `${s.label} 选项不符：${JSON.stringify(s.options)}`)
})

await check('模型声明 low/high 时，按环节只列 (兜底)+low+high', async () => {
  const { runtime, Card } = loadCard({
    config: { ...baseConfig },
    providers: MODELS,
    effortsByModel: { 'workbuddy/hy4flash-free': [{ id: 'low', name: 'Low', description: '' }, { id: 'high', name: 'High', description: '' }] },
  })
  const tree = await settle(runtime, Card)
  const selects = stageSelects(tree)
  assert.ok(selects && selects.length === 4, '缺少按环节下拉')
  for (const s of selects) assert.deepEqual(s.options, ['', 'low', 'high'], `${s.label} 选项不符：${JSON.stringify(s.options)}`)
})

await check('模型未声明档位时，按环节退回通用档位', async () => {
  const { runtime, Card } = loadCard({
    config: { ...baseConfig },
    providers: MODELS,
    effortsByModel: { 'workbuddy/hy4flash-free': [] },
  })
  const tree = await settle(runtime, Card)
  const selects = stageSelects(tree)
  assert.ok(selects && selects.length === 4, '缺少按环节下拉')
  for (const s of selects) assert.deepEqual(s.options, ['', 'off', 'low', 'medium', 'high', 'xhigh', 'max'], `${s.label} 选项不符：${JSON.stringify(s.options)}`)
})

await check('旧配置值不在模型档位里时保留为选项，不静默丢弃', async () => {
  const { runtime, Card } = loadCard({
    config: { ...baseConfig, effortByStage: { graph: 'low', articles: 'off' } },
    providers: MODELS,
    effortsByModel: { 'workbuddy/hy4flash-free': [{ id: 'high', name: 'High', description: '' }] },
  })
  const tree = await settle(runtime, Card)
  const selects = stageSelects(tree)
  assert.ok(selects && selects.length === 4, '缺少按环节下拉')
  const graph = selects.find((s) => s.label === 'effortByStageGraph')
  const articles = selects.find((s) => s.label === 'effortByStageArticles')
  const proofread = selects.find((s) => s.label === 'effortByStageProofread')
  assert.deepEqual(graph.options, ['', 'low', 'high'], `graph 选项不符：${JSON.stringify(graph.options)}`)
  assert.equal(graph.value, 'low')
  assert.deepEqual(articles.options, ['', 'off', 'high'], `articles 选项不符：${JSON.stringify(articles.options)}`)
  assert.equal(articles.value, 'off')
  assert.deepEqual(proofread.options, ['', 'high'], `proofread 选项不符：${JSON.stringify(proofread.options)}`)
  assert.equal(proofread.value, '')
})

await check('档位读取失败时按环节显示错误提示而非兜底下拉', async () => {
  const { runtime, Card } = loadCard({
    config: { ...baseConfig },
    providers: MODELS,
    effortsByModel: {},
    effortsError: 'catalog down',
  })
  const tree = await settle(runtime, Card)
  assert.equal(stageSelects(tree), null, '读取失败时不应出现按环节下拉')
  const field = effortByStageField(tree)
  assert.ok(field, '未找到按环节字段')
  const hints = hintsOf(field)
  // t() 在此替身里返回 key 本身（真实词典会把 {error} 替换成 catalog down），断言 key 即可。
  assert.ok(hints.includes('batchReasoningEffortError'), `按环节字段缺少错误提示：${hints.slice(0, 300)}`)
  assert.ok(hints.includes('effortByStageHint'), '按环节说明文案应保留')
})

await check('档位读取中时按环节显示读取提示而非兜底下拉', async () => {
  const { runtime, Card } = loadCard({
    config: { ...baseConfig },
    providers: MODELS,
    effortsByModel: {},
    effortsPending: true,
  })
  const tree = await settle(runtime, Card)
  assert.equal(stageSelects(tree), null, '读取中不应出现按环节下拉')
  const field = effortByStageField(tree)
  assert.ok(field, '未找到按环节字段')
  assert.ok(hintsOf(field).includes('batchReasoningEffortLoading'), `按环节字段缺少读取提示：${hintsOf(field).slice(0, 300)}`)
})

await check('未选提供商时按环节显示与主下拉一致的提示', async () => {
  const { runtime, Card } = loadCard({
    config: { ...baseConfig, batchProvider: '', batchModel: '', effortByStage: {} },
    providers: MODELS,
    effortsByModel: {},
  })
  const tree = await settle(runtime, Card)
  assert.equal(stageSelects(tree), null, '未选提供商不应出现按环节下拉')
  const field = effortByStageField(tree)
  assert.ok(field, '未找到按环节字段')
  assert.ok(hintsOf(field).includes('batchReasoningEffortNone'), `按环节字段缺少未选提供商提示：${hintsOf(field).slice(0, 300)}`)
})

await check('主「思考程度」与按环节下拉的模型档位集合一致', async () => {
  const { runtime, Card } = loadCard({
    config: { ...baseConfig },
    providers: MODELS,
    effortsByModel: { 'workbuddy/hy4flash-free': [{ id: 'low', name: 'Low', description: '' }, { id: 'high', name: 'High', description: '' }] },
  })
  const tree = await settle(runtime, Card)
  const main = findAll(tree, (n) => n.type === 'select' && findAll(n, (o) => o.type === 'option' && String(o.props?.children ?? '').includes('batchReasoningEffortModel')).length === 1)[0]
  assert.ok(main, '未找到主思考程度下拉')
  const mainOptions = findAll(main, (n) => n.type === 'option').map((o) => String(o.props?.value ?? ''))
  const selects = stageSelects(tree)
  for (const s of selects) assert.deepEqual(s.options, mainOptions, `${s.label} 与主下拉选项不一致：${JSON.stringify(s.options)} vs ${JSON.stringify(mainOptions)}`)
})

await check('本地搜索开关与等待预算由真实设置组件渲染', async () => {
  const { runtime, Card } = loadCard({
    config: { ...baseConfig, searchEnabled: true, searchIndexWaitMs: 7000 },
    providers: MODELS,
    effortsByModel: { 'workbuddy/hy4flash-free': [] },
  })
  const tree = await settle(runtime, Card)
  const toggle = findAll(tree, (n) => n.props?.label === 'searchEnabled')[0]
  assert.ok(toggle, '缺少 searchEnabled 开关')
  assert.equal(toggle.props.checked, true)
  const wait = findAll(tree, (n) => n.props?.value === '7000' && n.props?.step === 100)[0]
  assert.ok(wait, '缺少 searchIndexWaitMs 数字输入')
})

console.log(`\n${pass} passed, ${fail} failed`)
process.exitCode = fail ? 1 : 0
