// 回归：「最新」仓库被自动调度反复提交空增量任务，且面板同时显示「最新」与「排队中」。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tempDirs = []
process.on('exit', () => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true })
})

let passed = 0
const test = async (name, fn) => {
  try {
    await fn()
    passed++
    console.log(`ok - ${name}`)
  } catch (err) {
    console.error(`not ok - ${name}\n${err?.stack ?? err}`)
    process.exitCode = 1
  }
}

function run(cwd, cmd, args) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' })
  assert.equal(r.status, 0, `${cmd} ${args.join(' ')} 失败: ${r.stderr}`)
  return r.stdout.trim()
}

function makeRepo() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dscw-clean-idle-'))
  tempDirs.push(cwd)
  run(cwd, 'git', ['init', '-q', '-b', 'main'])
  run(cwd, 'git', ['config', 'user.email', 't@t.local'])
  run(cwd, 'git', ['config', 'user.name', 't'])
  fs.writeFileSync(path.join(cwd, 'app.py'), 'def hello():\n    return 1\n')
  fs.writeFileSync(path.join(cwd, 'CodeWiki.md'), '# 初始入口\n')
  run(cwd, 'git', ['add', 'app.py', 'CodeWiki.md'])
  run(cwd, 'git', ['commit', '-qm', 'initial'])
  const base = run(cwd, 'git', ['rev-parse', 'HEAD'])
  const wiki = path.join(cwd, '.codewiki')
  fs.mkdirSync(wiki, { recursive: true })
  fs.writeFileSync(path.join(wiki, '_meta.yaml'), `last_compiled_commit: ${base}\n`)
  return { cwd, wiki, base }
}

const stateMod = await import(new URL('../lib/engine/native-state.js', import.meta.url).href)
const { collectChangeSet } = await import(new URL('../lib/change-set.js', import.meta.url).href)
const { idleNativeReason } = await import(new URL('../index.js', import.meta.url).href)

function fullSeed(cwd, overrides = {}) {
  const stateDir = path.join(cwd, '.codewiki', '_native-state')
  const docsDir = path.join(stateDir, 'docs')
  fs.mkdirSync(path.join(docsDir, 'temp', 'dependency_graphs'), { recursive: true })
  fs.writeFileSync(path.join(docsDir, 'module_tree.json'), '{"modules":[]}')
  fs.writeFileSync(path.join(docsDir, 'metadata.json'), '{}')
  fs.writeFileSync(path.join(docsDir, 'temp', 'dependency_graphs', stateMod.graphFileName(cwd)), '{}')
  const st = {
    stateVersion: 1,
    repoRoot: cwd,
    consumedRange: null,
    pendingChanges: null,
    unconsumed: [],
    missingRepair: null,
    ...overrides,
  }
  fs.writeFileSync(path.join(stateDir, 'state.json'), JSON.stringify(st, null, 2))
}

await test('collectChangeSet 把根 CodeWiki.md 视为 wiki 产物，README.md 仍是源码', () => {
  const { cwd } = makeRepo()
  fs.writeFileSync(path.join(cwd, 'CodeWiki.md'), '# 更新入口\n')
  fs.writeFileSync(path.join(cwd, 'README.md'), 'readme\n')
  const cs = collectChangeSet(cwd, run(cwd, 'git', ['rev-parse', 'HEAD']))
  assert.deepEqual(cs.sourceChanges, ['README.md'], `CodeWiki.md 不应进 sourceChanges，实际: ${JSON.stringify(cs.sourceChanges)}`)
  assert.ok(cs.ignored.includes('CodeWiki.md'))
})

await test('idleNativeReason：consumedRange 为 null、基线后纯 wiki 提交时判空闲；源码或不可达区间不误跳', async () => {
  const { cwd, wiki } = makeRepo()
  fullSeed(cwd, { consumedRange: { headCommit: '0000000000000000000000000000000000000000' } })
  assert.equal(idleNativeReason({ cwd, wikiPath: wiki }), null, 'recordedHead 不可达（diff 无从算起）时必须保守放行')

  fullSeed(cwd, { consumedRange: null })
  assert.ok(idleNativeReason({ cwd, wikiPath: wiki }), 'consumedRange 为 null 但源码零变化时必须判空闲')

  fs.writeFileSync(path.join(cwd, 'CodeWiki.md'), '# 新入口\n')
  fs.writeFileSync(path.join(cwd, '.codewiki', 'a.md'), '---\ntitle: a\n---\nx\n')
  run(cwd, 'git', ['add', 'CodeWiki.md', '.codewiki'])
  run(cwd, 'git', ['commit', '-qm', 'docs(codewiki): update'])
  assert.ok(idleNativeReason({ cwd, wikiPath: wiki }), '纯 wiki 提交（含根 CodeWiki.md）不应触发增量任务')

  fs.writeFileSync(path.join(cwd, 'app.py'), 'def hello():\n    return 2\n')
  run(cwd, 'git', ['commit', '-qam', 'change'])
  assert.equal(idleNativeReason({ cwd, wikiPath: wiki }), null, '有源码新提交时绝不能误跳')
})

await test('idleNativeReason：forceFullReason 或带缺口的 missingRepair 不短路', () => {
  const { cwd, wiki } = makeRepo()
  fullSeed(cwd, { forceFullReason: '上轮契约未成立，下轮强制全量' })
  assert.equal(idleNativeReason({ cwd, wikiPath: wiki }), null, '有 forceFullReason 时必须放行让引擎跑全量')

  fullSeed(cwd, { forceFullReason: '', missingRepair: { baseCommit: 'abc', modules: ['m'], overviewLinks: [], attempts: 1 } })
  assert.equal(idleNativeReason({ cwd, wikiPath: wiki }), null, '有缺页待修时必须放行让引擎补页')

  fullSeed(cwd, { forceFullReason: '', missingRepair: { baseCommit: 'abc', modules: [], overviewLinks: [], attempts: 1 } })
  assert.ok(idleNativeReason({ cwd, wikiPath: wiki }), '空心 missingRepair（无模块无链接缺口）不阻塞跳过')
})

await test('开跑前二次短路：排队增量任务放行时源码零变化直接 done 不启动引擎；scope=full 不短路', async () => {
  const { cwd, wiki } = makeRepo()
  fullSeed(cwd)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dscw-clean-jobs-'))
  tempDirs.push(dir)
  const jobsFile = path.join(dir, 'jobs.json')
  const now = new Date().toISOString()
  fs.writeFileSync(jobsFile, JSON.stringify({
    jobs: [
      { id: 'job-clean-auto', kind: 'stale', scope: 'auto' },
      { id: 'job-full-force', kind: 'full', scope: 'full' },
    ].map(({ id, kind, scope }) => ({
      id, kind, scope, cwd, wikiPath: wiki,
      stage: 'queued', auto: true, createdAt: now, updatedAt: now, notes: [],
    })),
  }))
  const script = `
    import fs from 'node:fs'
    const { createJobService } = await import(${JSON.stringify(new URL('../index.js', import.meta.url).href)})
    const svc = createJobService({ nativeEngine: true, autoCommit: false })
    for (let i = 0; i < 8; i++) { await svc.tick(); await new Promise((r) => setTimeout(r, 80)) }
    const disk = JSON.parse(fs.readFileSync(${JSON.stringify(jobsFile)}, 'utf8'))
    const pick = (id) => disk.jobs.find((j) => j.id === id)
    const a = pick('job-clean-auto'), f = pick('job-full-force')
    console.log('RESULT:' + JSON.stringify({
      auto: { stage: a.stage, nativeStarted: !!a.nativeStarted, autoCommit: a.autoCommit, baselineEligible: a.baselineEligible, canAdvanceBaseline: a.canAdvanceBaseline, notes: a.notes },
      full: { stage: f.stage, autoCommit: f.autoCommit ?? null, notes: f.notes },
    }))
    svc.stop()
    process.exit(0)
  `
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, DSH_CODEWIKI_JOBS_FILE: jobsFile, DSH_CODEWIKI_REPOS_FILE: path.join(dir, 'repos.json') },
    encoding: 'utf8',
    timeout: 30000,
  })
  const line = String(r.stdout).split(/\r?\n/).find((l) => l.startsWith('RESULT:'))
  assert.ok(line, `子进程未产出 RESULT（exit=${r.status}）：${r.stderr}\n${r.stdout}`)
  const got = JSON.parse(line.slice('RESULT:'.length))
  assert.equal(got.auto.stage, 'done', '排队结束时已零源码变化，应直接 done 而不是跑引擎')
  assert.equal(got.auto.nativeStarted, false, '短路时绝不能启动原生执行器')
  assert.equal(got.auto.autoCommit?.noChanges, true, '空闲收尾应记 noChanges:true')
  assert.equal(got.auto.canAdvanceBaseline, false, '空转不得标 canAdvanceBaseline=true')
  assert.equal(got.auto.baselineEligible, false, '未过质量门不得标 baselineEligible=true')
  assert.ok(got.auto.notes.some((n) => n.includes('不启动引擎')), 'notes 应说明开跑前核对无源码变化未启动引擎')
  assert.notEqual(got.full.stage, 'done', 'scope=full 强制全量任务绝不能被空闲短路吞掉')
})

await test('面板：clean 且 queued 的 lastJob 渲染跳过提示而非「增量 · 排队中」；扫描统计含 busy 与 noop', () => {
  const src = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
  const a = src.indexOf('const ljActive = lj &&')
  const b = src.indexOf('return el(React.Fragment, null,', a)
  assert.ok(a > 0 && b > a)
  const snippet = `const lj = r.lastJob\n${src.slice(a, b)}`

  const renderParts = (st, lj) => {
    const tMap = {
      unitArticle: '篇', autoTag: '自动', lastCompile: '上次编译',
      cleanQueuedHint: '源码无新变化 · 排队任务放行时将自动核对跳过',
    }
    const sandbox = {
      r: { lastJob: lj, stateStale: '有变更', staleArticles: 0, articleCount: 14, changedFiles: 0 },
      st,
      t: (k) => tMap[k] ?? k,
      tStateStale: '有变更',
      stateStale: '有变更',
      changedLabel: '变更文件',
      fmtAgo: () => '5 min 前',
      kindLabelOf: (_t, k) => (k === 'stale' ? '增量' : k),
      stageLabel: (s) => (s === 'queued' ? '排队中' : s),
      Array, Number, String,
    }
    vm.runInNewContext(`${snippet}\nthis.__result = { parts, barTotal };`, sandbox)
    return sandbox.__result
  }

  const queuedClean = renderParts('clean', { kind: 'stale', stage: 'queued', auto: true })
  assert.ok(queuedClean.parts.some((p) => p.includes('自动核对跳过')), `clean+queued 应显示核对跳过提示，实际: ${JSON.stringify(queuedClean.parts)}`)
  assert.ok(!queuedClean.parts.some((p) => p.includes('排队中')), `clean+queued 不得拼出「排队中」标签，实际: ${queuedClean.parts}`)

  const queuedStale = renderParts('stale', { kind: 'stale', stage: 'queued', auto: true })
  assert.ok(queuedStale.parts.some((p) => p.includes('增量 · 排队中')), `stale+queued 仍正常显示排队标签，实际: ${queuedStale.parts}`)

  const sA = src.indexOf('const stats = sched.lastScanRepos != null')
  const sB = src.indexOf('return el(', sA)
  assert.ok(sA > 0 && sB > sA, '扫描统计源码块可定位')
  const statsCode = src.slice(sA, sB).trim()
  const tMap = { scannedLabel: '扫描', submittedLabel: '提交', noopScanLabel: '无变化跳过', busyScanLabel: '已有任务', skippedLabel: '工作区外跳过', pendingLabel: '待确认' }
  const stats = new Function('sched', 't', `${statsCode}\nreturn stats;`)({ lastScanRepos: 10, lastScanSubmitted: 4, lastScanNoop: 3, lastScanBusy: 3 }, (k) => tMap[k] ?? k)
  assert.ok(stats.includes('无变化跳过 3') && stats.includes('已有任务 3'), `扫描统计应含跳过与已有任务分项，实际: ${stats}`)
})
