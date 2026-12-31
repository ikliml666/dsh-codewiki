// 面板工作区显示速度与端点热路径回归测试：
// 1) /jobs 走 list({panel:true})，终态任务 taskList=[]、blockers 截断且带 blockerCount，
//    isDeadCompileTarget(cachedOnly:true) 不在 HTTP handler 同步 spawnSync git / 全盘扫目录；
// 2) /repos 并发执行 cw status（不再串行 + 不再跑 cw path）、SWR 旧缓存立即返回 stale:true
//    且后台单飞刷新、articleCount 跳过 _ 段目录与 _index.md、needsConfirm/scheduler 实时合并；
// 3) /logs 走 findSummary 而非全量 jobSummary；
// 4) client.js：apiGet 带 15s 超时 signal；ReposTab 首次 loading / 失败 error+retry / 成功 ready，
//    切后台 active=false 暂停轮询，stale:true 800ms 补拉；CodewikiPanel 默认总览（不发 /jobs），
//    切到任务页才拉 /jobs，切回总览保留组件缓存与 DOM 不闪空。

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { spawnSync } from 'node:child_process'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { pathToFileURL } from 'node:url'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dscw-panel-perf-'))
const jobsFile = path.join(tmpRoot, 'dscw-test-jobs.json')
const reposFile = path.join(tmpRoot, 'dscw-test-repos.json')
process.env.DSH_CODEWIKI_JOBS_FILE = jobsFile
process.env.DSH_CODEWIKI_REPOS_FILE = reposFile
process.env.DSH_CODEWIKI_NO_PREWARM = '1'

const { installWebServer, jobSummary, workspaceFilterPaths } = await import('../index.js')

let passed = 0
async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`ok - ${name}`)
  } catch (err) {
    console.error(`FAIL - ${name}`)
    throw err
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function makeMockRes() {
  return {
    statusCode: 0,
    body: '',
    writeHead(code) { this.statusCode = code },
    end(body) { this.body = body },
  }
}

function makeWebServerHarness({ service, registryPaths = null }) {
  const routes = new Map()
  const ctx = {
    inject(deps, cb) {
      if (deps.includes('workspaceRegistry')) {
        if (registryPaths) cb({ workspaceRegistry: { list: () => registryPaths.map((p) => ({ path: p })) } })
        return
      }
      if (deps.includes('webServer')) {
        cb({
          webServer: {
            register: (r) => routes.set(r.path, r),
          },
        })
      }
    },
  }
  installWebServer(ctx, service, { config: { autoUpdate: false, autoUpdateMin: 15, workspaceOnly: true }, schedState: { pendingConfirm: [{ cwd: 'PENDING_DIR' }] } })
  const call = async (routePath, query = '') => {
    const r = routes.get(routePath)
    assert.ok(r, `路由未注册: ${routePath}`)
    const res = makeMockRes()
    await r.handler({ url: routePath + query, socket: { remoteAddress: '127.0.0.1' } }, res)
    return { status: res.statusCode, body: JSON.parse(res.body) }
  }
  return { call }
}

// ── 1. /jobs 裁剪与 cachedOnly 过滤 ────────────────────────────────────────
await test('/jobs：list({panel:true}) 终态 taskList 清空、blockers 截 3、cachedOnly 热路径不阻塞', async () => {
  const workDir = path.join(tmpRoot, 'job-cwd')
  fs.mkdirSync(workDir, { recursive: true })
  fs.writeFileSync(path.join(workDir, 'a.js'), 'export default 1\n')
  const calls = []
  const fakeJobs = [
    {
      id: 'done1', cwd: workDir, stage: 'done', createdAt: '2026-01-01T00:00:00Z',
      taskList: Array.from({ length: 12 }, (_, i) => ({ name: `t${i}`, status: 'done' })),
      articles: Array.from({ length: 12 }, (_, i) => ({ name: `a${i}`, ok: true })),
      blockers: Array.from({ length: 10 }, (_, i) => ({ kind: 'b', detail: `b${i}` })),
    },
    { id: 'q1', cwd: workDir, stage: 'queued', createdAt: '2026-01-02T00:00:00Z' },
  ]
  const service = {
    list(opts) {
      calls.push(opts)
      return fakeJobs.map((j) => ({
        ...j,
        taskList: opts?.panel && j.stage === 'done' ? [] : [{ name: 't1', state: 'pending' }],
        blockers: (j.blockers ?? []).slice(0, opts?.panel ? 3 : 20),
        blockerCount: (j.blockers ?? []).length,
      }))
    },
    listActiveCwds: () => [workDir],
    findSummary: () => null,
  }
  const h = makeWebServerHarness({ service })
  const spawnSyncCalls = []
  const cpRequire = createRequire(import.meta.url)
  const cpMod = cpRequire('node:child_process')
  const origSpawnSync = cpMod.spawnSync
  cpMod.spawnSync = (...args) => { spawnSyncCalls.push(args[0] + ' ' + (args[1] ?? []).join(' ')); return origSpawnSync.apply(cpMod, args) }
  syncBuiltinESMExports()
  const t0 = performance.now()
  let r
  try { r = await h.call('/api/codewiki/jobs') } finally { cpMod.spawnSync = origSpawnSync; syncBuiltinESMExports() }
  const elapsed = performance.now() - t0
  assert.deepEqual(spawnSyncCalls, [], `/jobs 热路径不得同步 spawnSync，实际：${spawnSyncCalls.join('; ')}`)
  assert.equal(r.status, 200)
  assert.deepEqual(calls[0], { panel: true })
  const done = r.body.jobs.find((j) => j.id === 'done1')
  const q = r.body.jobs.find((j) => j.id === 'q1')
  assert.deepEqual(done.taskList, [])
  assert.equal(done.blockers.length, 3)
  assert.equal(done.blockerCount, 10)
  assert.ok(q, 'queued 任务必须显示')
  assert.ok(elapsed < 500, `/jobs 耗时 ${elapsed}ms 过长`)

  // 直接测真实 jobSummary 的 panel 裁剪（不依赖上方 stub 自实现）
  const rawJob = fakeJobs.find((j) => j.id === 'done1')
  const panelSummary = jobSummary(rawJob, { panel: true })
  const fullSummary = jobSummary(rawJob, { panel: false })
  assert.deepEqual(panelSummary.taskList, [], '真实 jobSummary({panel:true}) 终态 taskList 必须为空')
  assert.equal(panelSummary.blockers.length, 3, '真实 jobSummary({panel:true}) blockers 截 3')
  assert.equal(panelSummary.blockerCount, 10)
  assert.ok(Array.isArray(fullSummary.taskList) && fullSummary.taskList.length > 0, '非 panel 模式保留 taskList')
  assert.ok(fullSummary.blockers.length > 3, '非 panel 模式 blockers 不截到 3')
})

// ── 2. /repos 并发 + SWR + articleCount 过滤 ────────────────────────────────
await test('/repos：多仓 cw status 并发（无 cw path）、articleCount 跳 _ 段、SWR stale 与单飞后台刷新', async () => {
  const repoCount = 6
  const repos = []
  for (let i = 0; i < repoCount; i++) {
    const dir = path.join(tmpRoot, `repo-${i}`)
    fs.mkdirSync(path.join(dir, '.codewiki', '_native-state', 'docs'), { recursive: true })
    fs.mkdirSync(path.join(dir, '.codewiki', '_index_dir'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'a.js'), 'console.log(1)\n')
    fs.writeFileSync(path.join(dir, '.codewiki', 'm1.md'), '# m1\n')
    fs.writeFileSync(path.join(dir, '.codewiki', '_index.md'), '# idx\n')
    fs.writeFileSync(path.join(dir, '.codewiki', '_index_dir', 'sub.md'), '# sub\n')
    fs.writeFileSync(path.join(dir, '.codewiki', '_native-state', 'docs', 'draft.md'), '# draft\n')
    repos.push(dir)
  }
  fs.writeFileSync(reposFile, JSON.stringify({ repos }), 'utf8')

  const markerFile = path.join(tmpRoot, 'cw-calls.log')
  fs.writeFileSync(markerFile, '')
  for (const dir of repos) {
    fs.writeFileSync(path.join(dir, 'status'), [
      `import fs from 'node:fs'`,
      `fs.appendFileSync(${JSON.stringify(markerFile)}, process.cwd() + ':status\\n')`,
      `setTimeout(() => process.stdout.write('Wiki is up to date'), 300)`,
    ].join('\n'))
  }
  const fakeBinary = process.execPath

  const service = {
    list: () => [],
    listActiveCwds: () => [],
    findSummary: () => null,
  }
  const routes = new Map()
  const schedState = { pendingConfirm: [], excludeVersion: 0 }
  const ctx = {
    inject(deps, cb) {
      if (deps.includes('workspaceRegistry')) { cb({ workspaceRegistry: { list: () => [] } }); return }
      if (deps.includes('webServer')) cb({ webServer: { register: (r) => routes.set(r.path, r) } })
    },
  }
  installWebServer(ctx, service, {
    config: { binaryPath: fakeBinary, autoUpdate: false, autoUpdateMin: 15, workspaceOnly: true },
    schedState,
  })
  const getRepos = async () => {
    const res = makeMockRes()
    await routes.get('/api/codewiki/repos').handler({ url: '/api/codewiki/repos', socket: { remoteAddress: '127.0.0.1' } }, res)
    return { status: res.statusCode, body: JSON.parse(res.body) }
  }

  const t0 = performance.now()
  const first = await getRepos()
  const coldMs = performance.now() - t0
  assert.equal(first.status, 200)
  assert.equal(first.body.repos.length, repoCount)
  assert.ok(first.body.repos.every((r) => r.state === 'clean'), `全部应为 clean：${JSON.stringify(first.body.repos)}`)
  assert.ok(first.body.repos.every((r) => r.articleCount === 1), `articleCount 应只算正式文章 1，实际 ${first.body.repos.map((r) => r.articleCount)}`)
  assert.ok(coldMs < 1300, `6 仓 300ms status 总耗时 ${coldMs.toFixed(0)}ms，未并发执行`)
  const lines1 = fs.readFileSync(markerFile, 'utf8').trim().split('\n').filter(Boolean)
  assert.equal(lines1.length, repoCount, `每个仓只应跑一次 status，实际调用 ${JSON.stringify(lines1)}`)
  assert.ok(!lines1.some((l) => l.includes(':path')), '不应再调用 cw path')
  assert.equal(first.body.stale, false)

  // 修改 status 让下一次扫描变慢（700ms）且返回变更，验证 SWR 立即回旧缓存 + 后台单飞
  for (const dir of repos) {
    fs.writeFileSync(path.join(dir, 'status'), [
      `import fs from 'node:fs'`,
      `fs.appendFileSync(${JSON.stringify(markerFile)}, process.cwd() + ':status\\n')`,
      `setTimeout(() => process.stdout.write('  M src/changed.ts'), 700)`,
    ].join('\n'))
  }
  schedState.excludeVersion = 1
  const tSwr = performance.now()
  const swr1 = await getRepos()
  const swrMs = performance.now() - tSwr
  assert.equal(swr1.body.stale, true)
  assert.ok(swrMs < 250, `SWR 旧包应立即返回，耗时 ${swrMs.toFixed(0)}ms`)
  assert.ok(swr1.body.repos.every((r) => r.state === 'clean'), 'SWR 立即返回的应是旧缓存内容')
  await Promise.all(Array.from({ length: 5 }, () => getRepos()))
  await sleep(1300)
  const after = await getRepos()
  assert.equal(after.body.stale, false)
  assert.ok(after.body.repos.every((r) => r.state === 'stale'), `后台刷新应把 stale 结果写进缓存：${JSON.stringify(after.body.repos.map((r) => r.state))}`)
  const lines2 = fs.readFileSync(markerFile, 'utf8').trim().split('\n').filter(Boolean).slice(lines1.length)
  assert.equal(lines2.length, repoCount, `后台并发 5 个请求不得重复触发全量扫描，实际新增 ${lines2.length} 次子进程`)
})

// ── 3. /logs 用 findSummary ─────────────────────────────────────────────────
await test('/logs：调用 service.findSummary 而非全量 list', async () => {
  let listCalled = 0
  let foundId = null
  const routes = new Map()
  installWebServer({
    inject(deps, cb) {
      if (deps.includes('webServer')) cb({ webServer: { register: (r) => routes.set(r.path, r) } })
    },
  }, {
    list() { listCalled += 1; return [] },
    listActiveCwds: () => [],
    findSummary(id) { foundId = id; return { id, stage: 'running', channel: 'native' } },
  }, { config: {}, schedState: {} })
  const res = makeMockRes()
  await routes.get('/api/codewiki/logs').handler({ url: '/api/codewiki/logs?jobId=j-abc', socket: { remoteAddress: '127.0.0.1' } }, res)
  assert.equal(res.statusCode, 200)
  assert.equal(foundId, 'j-abc')
  assert.equal(listCalled, 0)
  assert.equal(JSON.parse(res.body).stage, 'running')
})

// ── 4. client.js mini React 渲染测试 ────────────────────────────────────────

function createMiniReact() {
  // 极简 hook 运行时：支持跨组件嵌套挂载、setState 重渲染、effect 清理、卸载
  const root = { instances: [], pending: false }
  let current = null
  let hookIndex = 0

  function sameDeps(a, b) {
    if (!a || !b || a.length !== b.length) return false
    return a.every((v, i) => Object.is(v, b[i]))
  }

  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false && c !== true)
      return { type, props: props ?? {}, children: flat }
    },
    useState(init) {
      const inst = current
      const i = hookIndex++
      if (inst.hooks.length <= i) inst.hooks.push({ value: typeof init === 'function' ? init() : init })
      const hook = inst.hooks[i]
      const set = (next) => {
        const v = typeof next === 'function' ? next(hook.value) : next
        if (!Object.is(v, hook.value)) {
          hook.value = v
          inst.dirty = true
          root.pending = true
        }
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

  function mountNode(vnode, instList) {
    if (vnode === null || vnode === undefined || typeof vnode === 'boolean') return { kind: 'text', value: String(vnode) }
    if (typeof vnode !== 'object') return { kind: 'text', value: String(vnode) }
    if (vnode.type === React.Fragment) {
      return { kind: 'frag', children: vnode.children.map((c) => mountNode(c, instList)) }
    }
    if (typeof vnode.type === 'function') {
      const inst = { type: vnode.type, props: vnode.props, hooks: [], pendingEffects: [], dirty: false }
      instList.push(inst)
      const prevCur = current
      const prevIdx = hookIndex
      current = inst
      hookIndex = 0
      const out = inst.type(inst.props)
      current = prevCur
      hookIndex = prevIdx
      flushEffects(inst)
      const rendered = mountNode(out, instList)
      inst.rendered = rendered
      inst.out = out
      return rendered
    }
    const childInstStart = instList.length
    return {
      kind: 'host',
      tag: vnode.type,
      props: vnode.props ?? {},
      children: vnode.children.map((c) => mountNode(c, instList)),
      instStart: childInstStart,
    }
  }

  // 用持久树重渲染：key = 路径；保持同位置同类型组件实例状态
  const rootInst = { type: null, hooks: [], pendingEffects: [], rendered: null, out: null, dirty: false }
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

  function unmountInst(inst) {
    for (const h of inst.hooks) {
      if (h && typeof h.cleanup === 'function') { try { h.cleanup() } catch {} }
    }
    if (inst.slot) for (const childSlot of Object.values(inst.slot.children)) {
      if (childSlot.inst) unmountInst(childSlot.inst)
    }
  }

  function renderTree(vnode, slot) {
    if (vnode === null || vnode === undefined || typeof vnode === 'boolean') {
      if (slot.inst) { unmountInst(slot.inst); slot.inst = null }
      return { kind: 'text', value: String(vnode) }
    }
    if (typeof vnode !== 'object') {
      return { kind: 'text', value: String(vnode) }
    }
    slot.children = slot.children ?? {}
    if (vnode.type === React.Fragment) {
      return { kind: 'frag', children: vnode.children.map((c, i) => renderTree(c, getChildSlot(slot, i, vnode.children[i]))) }
    }
    if (typeof vnode.type === 'function') {
      const outInst = renderComponentAt(slot, vnode.type, vnode.props)
      slot.renderedCache = outInst
      return outInst
    }
    return {
      kind: 'host', tag: vnode.type, props: vnode.props ?? {},
      children: vnode.children.map((c, i) => renderTree(c, getChildSlot(slot, i, vnode.children[i]))),
    }
  }

  function getChildSlot(slot, i, childVNode) {
    const key = (childVNode && typeof childVNode === 'object' && childVNode.props?.key != null) ? `k:${childVNode.props.key}` : `i:${i}`
    if (!slot.children[key]) slot.children[key] = { children: {} }
    return slot.children[key]
  }

  const treeSlot = { children: {} }
  return {
    React,
    render(Component, props = {}) {
      return renderComponentAt(treeSlot, Component, props)
    },
    flush() {
      // 跑微任务让 promise 链 settle，再处理脏实例重渲染（由 render 入口触发顶层刷新）
      return Promise.resolve().then(() => new Promise((r) => setTimeout(r, 0)))
    },
    unmount() {
      if (treeSlot.inst) { unmountInst(treeSlot.inst); treeSlot.inst = null }
    },
  }
}

function walkDom(node, fn, out = []) {
  if (!node || typeof node !== 'object') return out
  fn(node)
  for (const c of node.children ?? []) walkDom(c, fn, out)
  return out
}
function findAll(node, pred) {
  return walkDom(node, (n) => { if (n.kind === 'host' && pred(n)) (findAll._res ??= []).push(n) }) && findAll._res.splice(0)
}
function queryAll(rootNode, pred) {
  const out = []
  walkDom(rootNode, (n) => { if (n.kind === 'host' && pred(n)) out.push(n) })
  return out
}
function textOf(node) {
  if (!node) return ''
  if (node.kind === 'text') return node.value
  return (node.children ?? []).map(textOf).join('')
}

await test('client.js：apiGet 15s 超时、ReposTab 三态/切后台暂停/stale 补拉、CodewikiPanel 按需拉 jobs 且总览常驻', async () => {
  const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const mini = createMiniReact()

  const calls = { fetch: [], intervals: [], timeouts: [] }
  let reposResponses = []
  let jobsResponses = []
  const realSetInterval = setInterval
  const realClearInterval = clearInterval
  const realSetTimeout = setTimeout
  const realClearTimeout = clearTimeout

  let intervalSeq = 0
  const fakeIntervals = new Map()
  let timeoutSeq = 0
  const fakeTimeouts = new Map()

  const mockPrimitives = {
    Switch: () => null, Button: (p) => mini.React.createElement('button', { onClick: p?.onClick, disabled: p?.disabled, 'data-prim': 'Button' }, ...(p?.children ?? [])),
    Input: () => null, Tag: (p) => mini.React.createElement('span', { 'data-prim': 'Tag' }, ...(p?.children ?? [])),
    MarkdownText: () => null, SegmentedTabs: () => null,
  }

  const sandbox = {
    console,
    JSON, Math, Date, Object, Array, String, Number, Boolean, Map, Set, Promise, RegExp, Error, Symbol,
    AbortSignal,
    setTimeout: (fn, ms) => {
      const id = ++timeoutSeq
      calls.timeouts.push({ ms, fn })
      // 真实延迟 < 50ms 的（非 UI 重要）直接真跑，其余手动触发（800ms stale 补拉手动控制）
      if (ms < 50) realSetTimeout(fn, ms)
      else fakeTimeouts.set(id, { fn, ms })
      return id
    },
    clearTimeout: (id) => { fakeTimeouts.delete(id) },
    setInterval: (fn, ms) => {
      const id = ++intervalSeq
      fakeIntervals.set(id, { fn, ms })
      calls.intervals.push(ms)
      return id
    },
    clearInterval: (id) => { fakeIntervals.delete(id) },
    navigator: { clipboard: { writeText: async () => {} } },
    fetch: async (url, opts) => {
      calls.fetch.push({ url, opts })
      const queue = String(url).includes('/repos') ? reposResponses : jobsResponses
      const next = queue.shift() ?? { ok: true, json: async () => ({ repos: [], scheduler: {} }) }
      const r = typeof next === 'function' ? await next() : next
      return r
    },
    window: {
      __ModuleLoader__: {
        load({ factory }) {
          const mod = factory((name) => {
            if (name === 'react') return mini.React
            if (name === '@deepseek-ai/dsh-client-ui-primitives') return mockPrimitives
            throw new Error(`unexpected require ${name}`)
          })
          sandbox.__mod = mod
        },
      },
    },
  }
  sandbox.document = {
    createElement: () => ({ setAttribute() {}, style: {}, dataset: {}, appendChild() {} }),
    head: { querySelector: () => ({ tag: 'style' }), appendChild() {} },
  }
  vm.runInNewContext(src, sandbox, { filename: 'client.js' })

  let CodewikiPanel = null
  const ctx = {
    locale: { bind: () => (k) => k, register: () => {} },
    configForms: { get: () => ({ getSnapshot: () => ({ status: 'ready', value: {}, revision: 1 }), subscribe: () => () => {}, mutate: async () => true }) },
    effect: (fn) => { const r = fn(); return r },
    slots: {
      inject(name, fn) {
        fn()
      },
      register(meta, comp) {
        if (meta?.name === 'main') CodewikiPanel = comp
        return () => {}
      },
    },
  }
  sandbox.__mod.apply(ctx)
  assert.ok(CodewikiPanel, 'CodewikiPanel 应注册到 main slot')

  const jobFetchCalls = () => calls.fetch.filter((f) => f.url.includes('/jobs'))
  const repoFetchCalls = () => calls.fetch.filter((f) => f.url.includes('/repos'))

  // 首次渲染：默认 overview，ReposTab 无缓存 => loading
  reposResponses.push({ ok: true, json: async () => ({ stale: false, repos: [{ cwd: 'C:/repoA', state: 'clean', articleCount: 3 }], scheduler: { enabled: false, intervalMin: 15 } }) })
  let tree = mini.render(CodewikiPanel)
  assert.equal(jobFetchCalls().length, 0, '默认总览页不应拉取 /jobs')
  const reposNodeInitial = queryAll(tree, (n) => n.props['data-dscw-repos'] !== undefined)[0]
  assert.equal(reposNodeInitial.props['data-state'], 'loading', `初始应为 loading，实际 ${reposNodeInitial.props['data-state']}`)

  // 等首拉完成，切 tasks 触发重渲染
  await sleep(20)
  const tabs = queryAll(tree, (n) => n.props['data-dscw-p-tab'] !== undefined)
  const tabIds = () => queryAll(tree, (n) => n.props['data-dscw-p-tab'] !== undefined).map((b) => textOf(b))
  assert.deepEqual(tabIds(), ['tabOverview', 'tabTasks', 'tabSettings'])
  // 点「任务」
  tabs.find((b) => textOf(b) === 'tabTasks').props.onClick()
  jobsResponses.push({ ok: true, json: async () => ({ jobs: [{ id: 'j1', cwd: 'C:/repoA', stage: 'articles', channel: 'native', nativeStage: 'articles', nativePercent: 54, writtenCount: 21, nativeDetail: '正在写 foo/bar', createdAt: new Date().toISOString(), kind: 'compile', taskList: [] }] }) })
  tree = mini.render(CodewikiPanel)
  await sleep(20)
  tree = mini.render(CodewikiPanel)
  await sleep(20)
  tree = mini.render(CodewikiPanel)
  assert.equal(jobFetchCalls().length, 1, '切到任务页应拉一次 /jobs')
  const taskCards = queryAll(tree, (n) => n.props['data-dscw-p-job'] !== undefined)
  assert.ok(taskCards.some((c) => textOf(c).includes('writtenLabel 21 unitArticle')), '写文章卡片应显示已写篇数且不抛 ReferenceError')
  assert.equal(calls.fetch.find((f) => f.url.includes('/jobs')).opts.signal instanceof AbortSignal, true, 'apiGet 应携带 AbortSignal')
  assert.equal(calls.fetch.find((f) => f.url.includes('/jobs')).opts.signal instanceof AbortSignal, true, 'signal 应存在')

  // 总览组件切到任务页后仍常驻挂载（外层 wrapper display:none），active=false
  const reposContainers = queryAll(tree, (n) => n.props['data-dscw-repos'] !== undefined)
  assert.equal(reposContainers.length, 1, '总览组件切到任务页后仍常驻挂载')
  const repoFetchesAtTasks = repoFetchCalls().length

  // active=false 时手动触发所有 interval：不应发新的 /repos 请求
  for (const iv of [...fakeIntervals.values()]) await iv.fn()
  await sleep(20)
  assert.equal(repoFetchCalls().length, repoFetchesAtTasks, 'active=false 时轮询 tick 必须跳过请求')

  // 切回总览：ReposTab 复用缓存（data-state=ready），不回到 loading，也不因 TTL 内新鲜而重拉
  queryAll(tree, (n) => n.props['data-dscw-p-tab'] !== undefined).find((b) => textOf(b) === 'tabOverview').props.onClick()
  tree = mini.render(CodewikiPanel)
  await sleep(20)
  tree = mini.render(CodewikiPanel)
  const reposAfterBack = queryAll(tree, (n) => n.props['data-dscw-repos'] !== undefined)[0]
  assert.equal(reposAfterBack.props['data-state'], 'ready', '切回总览应立即展示缓存 ready，不得闪空')
  const reposAfterBackHost = reposAfterBack
  // 外层 wrapper 的 display 应为 block
  const displayNodes = queryAll(tree, (n) => n.props?.style && 'display' in n.props.style).map((n) => ({ tag: n.tag, display: n.props.style.display, hasRepos: queryAll(n, (x) => x.props['data-dscw-repos'] !== undefined).length }))
  assert.ok(displayNodes.some((n) => n.display === 'block' && n.hasRepos > 0), `总览容器 display 应为 block，实际 ${JSON.stringify(displayNodes)}`)

  // stale:true 补拉测试
  reposResponses.push({ ok: true, json: async () => ({ stale: true, repos: [{ cwd: 'C:/repoB', state: 'stale' }], scheduler: {} }) })
  for (const iv of [...fakeIntervals.values()]) if (iv.ms === 10000) await iv.fn()
  await sleep(20)
  assert.equal(repoFetchCalls().length, repoFetchesAtTasks + 1, '手动触发 interval 应拉一次')
  const staleTimers = [...fakeTimeouts.values()].filter((t) => t.ms === 800)
  assert.ok(staleTimers.length >= 1, '收到 stale:true 后应排 800ms 补拉定时器')
  reposResponses.push({ ok: true, json: async () => ({ stale: false, repos: [{ cwd: 'C:/repoB', state: 'clean' }], scheduler: {} }) })
  const beforeFollowUp = repoFetchCalls().length
  await staleTimers[0].fn()
  await sleep(20)
  assert.equal(repoFetchCalls().length, beforeFollowUp + 1, '800ms 定时器触发后必须补拉一次')

  // apiGet 失败 -> ReposTab 首次无数据时进入 error 态并提供重试按钮（换全新 mini 实例验证独立缓存）
  const mini2 = createMiniReact()
  const sandbox2 = {
    ...sandbox,
    window: {
      __ModuleLoader__: {
        load({ factory }) {
          sandbox2.__mod = factory((name) => name === 'react' ? mini2.React : mockPrimitives)
        },
      },
    },
  }
  vm.runInNewContext(src, sandbox2, { filename: 'client.js' })
  let Panel2 = null
  sandbox2.__mod.apply({
    ...ctx,
    slots: {
      inject(_name, fn) { fn() },
      register(meta, comp) { if (meta?.name === 'main') Panel2 = comp; return () => {} },
    },
  })
  // 替换 sandbox2 的 fetch：注意 factory 闭包引用的是 vm 上下文全局 fetch
  // 直接在 sandbox2 上改 fetch
  let rejectNext = true
  sandbox2.fetch = async () => {
    if (rejectNext) return { ok: false, status: 503, json: async () => ({ error: 'boom-503' }) }
    return { ok: true, json: async () => ({ stale: false, repos: [{ cwd: 'C:/ok', state: 'clean' }], scheduler: {} }) }
  }
  // vm 上下文的全局 fetch 在 vm.runInNewContext 时绑定 sandbox2.fetch，替换属性即可生效
  let t2 = mini2.render(Panel2)
  await sleep(20)
  t2 = mini2.render(Panel2)
  const errBox = queryAll(t2, (n) => n.props['data-dscw-p-error'] !== undefined)[0]
  assert.ok(errBox, '首次请求失败应渲染 data-dscw-p-error')
  assert.match(textOf(errBox), /boom-503/)
  const retryBtn = queryAll(t2, (n) => n.props['data-dscw-p-retry'] !== undefined)[0]
  assert.ok(retryBtn, '错误态应有重试按钮')
  rejectNext = false
  retryBtn.props.onClick()
  t2 = mini2.render(Panel2)
  await sleep(20)
  t2 = mini2.render(Panel2)
  assert.equal(queryAll(t2, (n) => n.props['data-dscw-repos'] !== undefined)[0]?.props['data-state'], 'ready')

  mini.unmount()
  mini2.unmount()
})

// ── 5. /repos：cw status 非零退出/超时不得误报 clean ──────────────────────────
await test('/repos：cw status 失败/超时报 error，不谎报 clean', async () => {
  const dirs = ['ok', 'fail'].map((n) => {
    const d = path.join(tmpRoot, `err-${n}`)
    fs.mkdirSync(d, { recursive: true })
    fs.writeFileSync(path.join(d, 'a.js'), '1\n')
    return d
  })
  fs.writeFileSync(reposFile, JSON.stringify({ repos: dirs }), 'utf8')
  fs.writeFileSync(path.join(dirs[0], 'status'), `process.stdout.write('Wiki is up to date')`)
  fs.writeFileSync(path.join(dirs[1], 'status'), `process.stderr.write('not a git repository'); process.exit(128)`)
  const routes = new Map()
  const ctx = {
    inject(deps, cb) {
      if (deps.includes('workspaceRegistry')) { cb({ workspaceRegistry: { list: () => [] } }); return }
      if (deps.includes('webServer')) cb({ webServer: { register: (r) => routes.set(r.path, r) } })
    },
  }
  installWebServer(ctx, { list: () => [], listActiveCwds: () => [], findSummary: () => null }, {
    config: { binaryPath: process.execPath, autoUpdate: false, autoUpdateMin: 15, workspaceOnly: true },
    schedState: { pendingConfirm: [], excludeVersion: 0 },
  })
  const res = makeMockRes()
  await routes.get('/api/codewiki/repos').handler({ url: '/api/codewiki/repos', socket: { remoteAddress: '127.0.0.1' } }, res)
  const byName = new Map(JSON.parse(res.body).repos.map((r) => [path.basename(r.cwd), r]))
  assert.equal(byName.get('err-ok')?.state, 'clean', JSON.stringify([...byName.values()]))
  assert.equal(byName.get('err-fail')?.state, 'error', `非零退出的目录不得报 clean，实际 ${JSON.stringify(byName.get('err-fail'))}`)
  assert.ok(String(byName.get('err-fail')?.error ?? '').length > 0, 'error 状态应带可读原因')
})

// ── 6. /repos：computeReposSig 同步抛错不得逃逸崩溃 ─────────────────────────
await test('/repos：listActiveCwds 同步抛错时 handler 返回受控错误、后台 refresh 不抛未捕获异常', async () => {
  const routes = new Map()
  const origSetTimeout = globalThis.setTimeout
  const prewarmCbs = []
  globalThis.setTimeout = (cb, ms, ...args) => {
    if (ms === 800) { prewarmCbs.push(() => cb(...args)); return { unref() {} } }
    return origSetTimeout(cb, ms, ...args)
  }
  try {
    const ctx = {
      inject(deps, cb) {
        if (deps.includes('workspaceRegistry')) { cb({ workspaceRegistry: { list: () => [] } }); return }
        if (deps.includes('webServer')) cb({ webServer: { register: (r) => routes.set(r.path, r) } })
      },
    }
    installWebServer(ctx, {
      list: () => [],
      listActiveCwds() { throw new Error('synthetic store corrupt') },
      findSummary: () => null,
    }, { config: { autoUpdate: false, autoUpdateMin: 15 }, schedState: { pendingConfirm: [], excludeVersion: 0 } })
  } finally {
    globalThis.setTimeout = origSetTimeout
  }
  let unhandled = 0
  const onUnhandled = () => { unhandled += 1 }
  process.on('unhandledRejection', onUnhandled)
  try {
    for (const runPrewarm of prewarmCbs) runPrewarm()
    const res = makeMockRes()
    await routes.get('/api/codewiki/repos').handler({ url: '/api/codewiki/repos', socket: { remoteAddress: '127.0.0.1' } }, res)
    await sleep(50)
    assert.ok(res.statusCode === 200 || res.statusCode === 500, `应返回受控状态码，实际 ${res.statusCode}`)
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
  assert.equal(unhandled, 0, '后台预热 refreshRepos 不得产生 unhandledRejection')
})

// ── 7. /repos：有缓存后刷新时 list() 抛错必须写 refreshError（不触发前端 800ms 死循环） ──
await test('/repos：SWR 后台刷新抛错时写 refreshError 且保留旧缓存，不报 null', async () => {
  const routes = new Map()
  let listShouldThrow = false
  const service = {
    list: () => { if (listShouldThrow) throw new Error('jobs.json corrupt boom'); return [] },
    listActiveCwds: () => { if (listShouldThrow) throw new Error('jobs.json corrupt boom'); return [] },
    findSummary: () => null,
  }
  const ctx = {
    inject(deps, cb) {
      if (deps.includes('workspaceRegistry')) { cb({ workspaceRegistry: { list: () => [] } }); return }
      if (deps.includes('webServer')) cb({ webServer: { register: (r) => routes.set(r.path, r) } })
    },
  }
  const schedState = { pendingConfirm: [], excludeVersion: 0 }
  installWebServer(ctx, service, { config: { autoUpdate: false, autoUpdateMin: 15 }, schedState })
  const getRepos = async () => {
    const res = makeMockRes()
    await routes.get('/api/codewiki/repos').handler({ url: '/api/codewiki/repos', socket: { remoteAddress: '127.0.0.1' } }, res)
    return { status: res.statusCode, body: JSON.parse(res.body) }
  }
  const r1 = await getRepos()
  assert.equal(r1.status, 200, `首次请求应成功，实际 ${r1.status} ${JSON.stringify(r1.body)}`)
  assert.equal(r1.body.refreshError, null)
  listShouldThrow = true
  schedState.excludeVersion += 1 // 签名变化触发 SWR
  const r2 = await getRepos()
  assert.equal(r2.status, 200)
  assert.equal(r2.body.stale, true)
  await sleep(50) // 等后台 refreshRepos 跑完失败
  const r3 = await getRepos()
  assert.ok(r3.body.refreshError, `后台刷新失败必须写 refreshError，实际 ${JSON.stringify({ stale: r3.body.refreshError, err: r3.body.refreshError })}`)
  listShouldThrow = false
})

// ── 8. JobService tick：jobs.json corrupt 时不产生 unhandledRejection ──
await test('JobService tick：磁盘 jobs 文件损坏时 tick 不 reject、不产生 unhandledRejection', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dscw-tick-corrupt-'))
  const jobsFile = path.join(dir, 'jobs.json')
  fs.writeFileSync(jobsFile, '{broken json')
  const env = {
    ...process.env,
    DSH_CODEWIKI_JOBS_FILE: jobsFile,
    DSH_CODEWIKI_REPOS_FILE: path.join(dir, 'repos.json'),
  }
  const script = `
    import fs from 'node:fs'
    import { createJobService } from ${JSON.stringify(pathToFileURL(path.resolve('index.js')).href)}
    let unhandled = 0
    process.on('unhandledRejection', () => { unhandled += 1 })
    fs.writeFileSync(process.env.DSH_CODEWIKI_JOBS_FILE, JSON.stringify({ jobs: [] }))
    const svc = createJobService({ nativeEngine: true, autoCommit: false })
    fs.writeFileSync(process.env.DSH_CODEWIKI_JOBS_FILE, '{broken json externally')
    try { await svc.tick() } catch (e) { console.error('tick rejected: ' + e.message); process.exit(2) }
    await new Promise((r) => setTimeout(r, 80))
    if (unhandled > 0) { console.error('unhandledRejection=' + unhandled); process.exit(3) }
    svc.stop()
  `
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf8', timeout: 15000 })
  assert.equal(r.status, 0, `tick 遇到 corrupt 不得 reject 或产生 unhandledRejection（exit=${r.status}）：${r.stderr}`)
})

// ── 9. workspaceFilterPaths 兼容 0.4.0 defaultEnvironmentId 环境模型 ──
await test('workspaceFilterPaths：0.3.0 path 与 0.4.0 mainDirectory 均解析出主目录，未知环境跳过不误放行', () => {
  assert.deepEqual(workspaceFilterPaths({ list: () => [{ path: 'E:/ws/a' }, { path: '' }] }, {}), ['E:/ws/a'])

  const calls = []
  const ws040 = {
    list: () => [
      { defaultEnvironmentId: 'env-1' },
      { defaultEnvironmentId: 'env-missing' },
      { defaultEnvironmentId: 'env-2' },
    ],
    environments: {
      mainDirectory: (id) => {
        calls.push(id)
        if (id === 'env-missing') throw new Error('EnvironmentUnknownError: env-missing')
        return id === 'env-1' ? 'E:/ws/one' : 'E:/ws/two'
      },
    },
  }
  const origWarn = console.warn
  console.warn = () => {}
  try {
    assert.deepEqual(workspaceFilterPaths(ws040, {}), ['E:/ws/one', 'E:/ws/two'])
    assert.deepEqual(calls, ['env-1', 'env-missing', 'env-2'])
    assert.equal(workspaceFilterPaths(ws040, { workspaceOnly: false }), null)
    assert.deepEqual(workspaceFilterPaths({ list: () => [{ defaultEnvironmentId: 'env-x' }] }, {}), [], '无 environments 且注册表非空时返回 [] 拦截')
    assert.deepEqual(workspaceFilterPaths({ list: () => [{ defaultEnvironmentId: 'env-x' }], environments: { mainDirectory: () => { throw new Error('env unknown') } } }, {}), [], '全部环境读取失败时返回 [] 拦截，不能返回 null 全放行')
  } finally {
    console.warn = origWarn
  }
})
