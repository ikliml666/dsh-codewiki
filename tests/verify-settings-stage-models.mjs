// 设置页「阶段模型与档位」+ 布局重排（分区导航、备选折叠、limits 分区）的真实渲染验证：
// 用 mini React 在 vm 沙箱里挂载 client.js 的 CodewikiCard（plugins.item），
// 断言：分区导航含 stages/limits、3 个阶段行渲染、选阶段模型→modelByStage 落盘并拉该模型档位、
// 选档位→effortByStage 落盘、换模型保留该阶段档位、备选模型默认收起可展开。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import test from 'node:test'

const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')

function createMiniReact() {
  const root = { instances: [], pending: false }
  let current = null
  let hookIndex = 0
  function sameDeps(a, b) {
    if (!a || !b || a.length !== b.length) return false
    return a.every((v, i) => Object.is(v, b[i]))
  }
  const React = {
    Fragment: Symbol('Fragment'),
    Children: { toArray: (x) => (x == null ? [] : Array.isArray(x) ? x.flat(Infinity).filter((c) => c != null && c !== false && c !== true) : [x]) },
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false && c !== true)
      return {
        type,
        props: { ...(props ?? {}), ...(flat.length ? { children: flat.length === 1 ? flat[0] : flat } : {}) },
        children: flat,
      }
    },
    useState(init) {
      const inst = current
      const i = hookIndex++
      if (inst.hooks.length <= i) inst.hooks.push({ value: typeof init === 'function' ? init() : init })
      const hook = inst.hooks[i]
      const set = (next) => {
        const v = typeof next === 'function' ? next(hook.value) : next
        if (!Object.is(v, hook.value)) { hook.value = v; root.pending = true }
      }
      return [hook.value, set]
    },
    useRef(init) {
      const inst = current
      const i = hookIndex++
      if (inst.hooks.length <= i) inst.hooks.push({ current: init })
      return inst.hooks[i]
    },
    useMemo(fn, deps) {
      const inst = current
      const i = hookIndex++
      const prev = inst.hooks[i]
      if (prev && sameDeps(prev.deps, deps)) return prev.value
      const value = fn()
      inst.hooks[i] = { value, deps }
      return value
    },
    useEffect(fn, deps) {
      const inst = current
      const i = hookIndex++
      const prev = inst.hooks[i]
      if (!prev || !sameDeps(prev.deps, deps)) {
        inst.pendingEffects.push({ index: i, fn, prevCleanup: prev?.cleanup })
        inst.hooks[i] = { deps, cleanup: prev?.cleanup }
      }
    },
  }
  function flushEffects(inst) {
    for (const e of inst.pendingEffects) {
      if (typeof e.prevCleanup === 'function') { try { e.prevCleanup() } catch {} }
      const cleanup = e.fn()
      inst.hooks[e.index].cleanup = typeof cleanup === 'function' ? cleanup : undefined
    }
    inst.pendingEffects = []
  }
  function unmountInst(inst) {
    for (const h of inst.hooks) {
      if (h && typeof h.cleanup === 'function') { try { h.cleanup() } catch {} }
    }
    if (inst.slot) for (const childSlot of Object.values(inst.slot.children)) {
      if (childSlot.inst) unmountInst(childSlot.inst)
    }
  }
  function renderComponentAt(slot, type, props) {
    let inst = slot.inst
    if (!inst || inst.type !== type) {
      if (inst) unmountInst(inst)
      inst = { type, props, hooks: [], pendingEffects: [], dirty: false }
      slot.inst = inst
    }
    inst.props = props
    const prevCur = current
    const prevIdx = hookIndex
    current = inst
    hookIndex = 0
    inst.dirty = false
    inst.pendingEffects = []
    const out = type(props)
    current = prevCur
    hookIndex = prevIdx
    inst.out = out
    flushEffects(inst)
    return renderTree(out, slot)
  }
  function getChildSlot(slot, i, childVNode) {
    const key = (childVNode && typeof childVNode === 'object' && childVNode.props?.key != null) ? `k:${childVNode.props.key}` : `i:${i}`
    if (!slot.children[key]) slot.children[key] = { children: {} }
    return slot.children[key]
  }
  function renderTree(vnode, slot) {
    if (vnode === null || vnode === undefined || typeof vnode === 'boolean') {
      if (slot.inst) { unmountInst(slot.inst); slot.inst = null }
      return { kind: 'text', value: String(vnode) }
    }
    if (typeof vnode !== 'object') return { kind: 'text', value: String(vnode) }
    slot.children = slot.children ?? {}
    if (vnode.type === React.Fragment) {
      return { kind: 'frag', children: vnode.children.map((c, i) => renderTree(c, getChildSlot(slot, i, vnode.children[i]))) }
    }
    if (typeof vnode.type === 'function') return renderComponentAt(slot, vnode.type, vnode.props)
    return {
      kind: 'host', tag: vnode.type, props: vnode.props ?? {},
      children: vnode.children.map((c, i) => renderTree(c, getChildSlot(slot, i, vnode.children[i]))),
    }
  }
  const treeSlot = { children: {} }
  return {
    React,
    render(Component, props = {}) { return renderComponentAt(treeSlot, Component, props) },
    flush() { return Promise.resolve().then(() => new Promise((r) => setTimeout(r, 0))) },
    unmount() { if (treeSlot.inst) { unmountInst(treeSlot.inst); treeSlot.inst = null } },
  }
}

function walk(node, fn) {
  if (!node || typeof node !== 'object') return
  fn(node)
  for (const c of node.children ?? []) walk(c, fn)
}
function queryAll(rootNode, pred) {
  const out = []
  walk(rootNode, (n) => { if (n.kind === 'host' && pred(n)) out.push(n) })
  return out
}
function textOf(node) {
  if (!node) return ''
  if (node.kind === 'text') return node.value
  return (node.children ?? []).map(textOf).join('')
}

const plain = (v) => JSON.parse(JSON.stringify(v))
const BASE = {
  batchProvider: 'p1', batchModel: 'm1', batchReasoningEffort: '',
  fallbackProvider: '', fallbackModel: '', fallbackReasoningEffort: '',
  effortByStage: {}, modelByStage: {},
  requestLimit: 300, emptyStreakLimit: 3, leafNoProgressLimit: 6,
  staleFixConcurrency: 2, overviewRefreshConcurrency: 2, proofreadConcurrency: 2,
  enabled: true, updateReminder: true, autoCommit: true, workspaceOnly: true, techdocs: false, searchEnabled: true,
}

function setup(initial) {
  const mini = createMiniReact()
  const fetchCalls = []
  const mutations = []
  const timers = []
  let dict = {}
  let snapshotValue = structuredClone(initial)

  const mockPrimitives = {
    Switch: (p) => mini.React.createElement('input', { type: 'checkbox', checked: !!p?.checked, onChange: p?.onChange }),
    Button: (p) => mini.React.createElement('button', { onClick: p?.onClick }, ...(p?.children ?? [])),
    Input: () => null, Tag: () => null, MarkdownText: () => null, SegmentedTabs: () => null,
  }

  const sandbox = {
    console, JSON, Math, Date, Object, Array, String, Number, Boolean, Map, Set, Promise, RegExp, Error, Symbol,
    AbortSignal, structuredClone,
    setTimeout: (fn, ms) => { const id = timers.length + 1; timers.push({ id, fn, ms }); return id },
    clearTimeout: (id) => { const t = timers.find((x) => x.id === id); if (t) t.cancelled = true },
    fetch: async (url) => {
      fetchCalls.push(String(url))
      if (String(url).includes('/api/codewiki/models')) {
        return { ok: true, json: async () => ({ ok: true, providers: [
          { id: 'p1', name: 'P1', models: [{ id: 'm1', name: 'M1' }, { id: 'm2', name: 'M2' }] },
          { id: 'p2', name: 'P2', models: [{ id: 'm2', name: 'M2' }] },
        ] }) }
      }
      if (String(url).includes('/api/codewiki/model-efforts')) {
        return { ok: true, json: async () => ({ ok: true, efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }], defaultEffort: 'high' }) }
      }
      return { ok: true, json: async () => ({}) }
    },
    window: {
      addEventListener: () => {}, removeEventListener: () => {},
      __ModuleLoader__: {
        load({ factory }) {
          sandbox.__mod = factory((name) => {
            if (name === 'react') return mini.React
            if (name === '@deepseek-ai/dsh-client-ui-primitives') return mockPrimitives
            throw new Error(`unexpected require ${name}`)
          })
        },
      },
    },
  }
  sandbox.document = {
    createElement: () => ({ setAttribute() {}, style: {}, dataset: {}, appendChild() {} }),
    head: { querySelector: () => ({ tag: 'style' }), appendChild() {} },
  }
  vm.runInNewContext(src, sandbox, { filename: 'client.js' })

  let SettingsCard = null
  const ctx = {
    locale: {
      bind: () => (k) => dict[k] ?? k,
      register: (_ns, d) => { dict = d.zh; return () => {} },
    },
    configForms: {
      get: () => ({
        getSnapshot: () => ({ status: 'ready', writable: true, value: snapshotValue, revision: 1 }),
        subscribe: () => () => {},
        mutate: async (ops) => {
          mutations.push(ops)
          for (const op of ops) snapshotValue = { ...snapshotValue, [op.path[0]]: JSON.parse(JSON.stringify(op.value)) }
          return true
        },
      }),
    },
    effect: (fn) => { const r = fn(); return typeof r === 'function' ? r : undefined },
    slots: {
      inject: (_name, fn) => fn(),
      register(meta, comp) {
        if (meta?.name === 'plugins.item') SettingsCard = comp
        return () => {}
      },
    },
  }
  sandbox.__mod.apply(ctx)
  assert.ok(SettingsCard, '设置页组件应注册到 plugins.item')

  const flushSave = async () => {
    for (const t of timers.splice(0)) { if (!t.cancelled) t.fn() }
    await mini.flush()
    await mini.flush()
  }
  return { mini, fetchCalls, mutations, flushSave, SettingsCard }
}

test('设置页：阶段模型选择、档位联动、备选折叠与分区导航', async () => {
  const { mini, fetchCalls, mutations, flushSave, SettingsCard } = setup(BASE)
  let tree = mini.render(SettingsCard)
  await mini.flush()
  tree = mini.render(SettingsCard)

  // 1) 分区导航含 7 项（model/stages/limits/incremental/run/schedule/engine）
  const nav = queryAll(tree, (n) => n.props['data-dscw-navitem'] !== undefined)
  const navTexts = nav.map((n) => textOf(n))
  assert.equal(nav.length, 7, `导航应有 7 项，实际：${navTexts.join(',')}`)
  assert.ok(navTexts.includes('阶段模型与档位'), `缺 stages 分区：${navTexts.join(',')}`)
  assert.ok(navTexts.includes('请求与并发'), `缺 limits 分区：${navTexts.join(',')}`)

  // 2) 3 个阶段行，每行 2 个下拉（模型 + 档位）
  let rows = queryAll(tree, (n) => n.props['data-dscw-stagerow'] !== undefined)
  assert.equal(rows.length, 3, '应有 3 个阶段行（cluster/articles/proofread）')
  const selectsOf = (row) => queryAll(row, (n) => n.tag === 'select')
  assert.equal(selectsOf(rows[0]).length, 2)
  assert.equal(selectsOf(rows[0])[0].props.value, '', '默认跟随主模型')
  const followOpt = queryAll(selectsOf(rows[0])[0], (n) => n.tag === 'option')[0]
  assert.equal(textOf(followOpt), '跟随主模型（p1/m1）')

  // 3) 备选模型默认收起，点击展开
  let foldBtn = queryAll(tree, (n) => n.props['data-dscw-foldbtn'] !== undefined)[0]
  assert.equal(foldBtn.props['aria-expanded'], 'false', '备选模型默认收起')
  assert.equal(queryAll(tree, (n) => n.tag === 'option' && textOf(n) === '不启用备选模型').length, 0, '收起时不渲染备选下拉')
  foldBtn.props.onClick()
  tree = mini.render(SettingsCard)
  foldBtn = queryAll(tree, (n) => n.props['data-dscw-foldbtn'] !== undefined)[0]
  assert.equal(foldBtn.props['aria-expanded'], 'true', '点击后展开')
  assert.ok(queryAll(tree, (n) => n.tag === 'option' && textOf(n) === '不启用备选模型').length >= 1, '展开后出现备选下拉')

  // 4) 选文章写作阶段模型 p2/m2 → modelByStage.articles 落盘 + 拉 p2/m2 的档位
  rows = queryAll(tree, (n) => n.props['data-dscw-stagerow'] !== undefined)
  const articlesModelSel = selectsOf(rows[1])[0]
  articlesModelSel.props.onChange({ target: { value: 'p2/m2' } })
  tree = mini.render(SettingsCard)
  await mini.flush()
  tree = mini.render(SettingsCard)
  await flushSave()
  const modelOp = mutations.flat().find((op) => op.path[0] === 'modelByStage')
  assert.ok(modelOp, '应提交 modelByStage')
  assert.deepEqual(plain(modelOp.value), { articles: 'p2/m2' })
  assert.ok(fetchCalls.some((u) => u.includes('model-efforts') && u.includes('provider=p2') && u.includes('model=m2')), '应拉取阶段模型的档位表')

  // 5) 阶段模型选好后：档位下拉值留空、选项来自 p2/m2 的档位表；选 low → effortByStage.articles
  rows = queryAll(tree, (n) => n.props['data-dscw-stagerow'] !== undefined)
  const articlesEffortSel = selectsOf(rows[1])[1]
  assert.equal(articlesEffortSel.props.value, '', '档位默认留空（模型默认档）')
  const effortOpts = queryAll(articlesEffortSel, (n) => n.tag === 'option').map((n) => textOf(n))
  assert.deepEqual(effortOpts, ['模型默认档', 'low', 'high'], `档位选项应来自阶段模型：${effortOpts.join(',')}`)
  articlesEffortSel.props.onChange({ target: { value: 'low' } })
  tree = mini.render(SettingsCard)
  await mini.flush()
  tree = mini.render(SettingsCard)
  await flushSave()
  const effortOp = mutations.flat().find((op) => op.path[0] === 'effortByStage')
  assert.ok(effortOp, '应提交 effortByStage')
  assert.deepEqual(plain(effortOp.value), { articles: 'low' })

  // 6) 换阶段模型 → 该阶段旧档位保留（不静默丢弃）
  rows = queryAll(tree, (n) => n.props['data-dscw-stagerow'] !== undefined)
  selectsOf(rows[1])[0].props.onChange({ target: { value: 'p1/m2' } })
  tree = mini.render(SettingsCard)
  await mini.flush()
  tree = mini.render(SettingsCard)
  await flushSave()
  const lastModelOp = mutations.flat().filter((op) => op.path[0] === 'modelByStage').at(-1)
  const lastEffortOp = mutations.flat().filter((op) => op.path[0] === 'effortByStage').at(-1)
  assert.deepEqual(plain(lastModelOp.value), { articles: 'p1/m2' })
  assert.deepEqual(plain(lastEffortOp.value), { articles: 'low' }, '换模型后该阶段档位应保留')
  rows = queryAll(tree, (n) => n.props['data-dscw-stagerow'] !== undefined)
  assert.equal(selectsOf(rows[1])[1].props.value, 'low', '换模型后档位下拉仍显示原档位')

  // 7) limits 分区里有 6 个数字输入（requestLimit/emptyStreakLimit/leafNoProgressLimit/3 个并发）
  const secs = queryAll(tree, (n) => n.props['data-dscw-sec'] !== undefined)
  const limitsSec = secs.find((s) => textOf(queryAll(s, (n) => n.props['data-dscw-head'] !== undefined)[0] ?? { kind: 'text', value: '' }).includes('请求与并发'))
  assert.ok(limitsSec, '应渲染「请求与并发」分区')
  const limitInputs = queryAll(limitsSec, (n) => n.tag === 'input')
  assert.equal(limitInputs.length, 6, `limits 分区应有 6 个输入，实际 ${limitInputs.length}`)

  mini.unmount()
})

test('设置页：草稿含非法阶段模型时保存被拦住（不 mutate，显示格式错误）', async () => {
  const { mini, mutations, flushSave, SettingsCard } = setup({ ...BASE, modelByStage: { articles: 'bad-ref' } })
  let tree = mini.render(SettingsCard)
  await mini.flush()
  tree = mini.render(SettingsCard)
  // 改一个其它字段触发保存：validateDraft 会先校验 modelByStage 并拦住
  const reqInput = queryAll(tree, (n) => n.tag === 'input' && n.props.type === 'number')[0]
  assert.ok(reqInput, '应找到 requestLimit 输入')
  reqInput.props.onChange({ target: { value: '400' } })
  tree = mini.render(SettingsCard)
  await mini.flush()
  tree = mini.render(SettingsCard)
  await flushSave()
  tree = mini.render(SettingsCard)
  assert.equal(mutations.length, 0, '非法阶段模型不得提交保存')
  const bar = queryAll(tree, (n) => n.props['data-dscw-bar'] !== undefined)[0]
  assert.equal(bar.props['data-state'], 'error')
  const barText = textOf(bar)
  assert.ok(barText.includes('阶段模型格式非法') && barText.includes('bad-ref'), `应显示格式错误：${barText}`)
  mini.unmount()
})
