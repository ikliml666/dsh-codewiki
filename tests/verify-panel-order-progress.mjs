import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const src = fs.readFileSync(path.join(root, 'client.js'), 'utf8')

function slice(startMarker, endMarker) {
  const a = src.indexOf(startMarker)
  assert.ok(a >= 0, `找不到片段: ${startMarker}`)
  const b = src.indexOf(endMarker, a)
  assert.ok(b > a, `找不到结束片段: ${endMarker}`)
  return src.slice(a, b)
}

const helpers = slice('const ENGINE_PCT =', '// 每个阶段一个固定色相')
const stageRowsBlock = slice('const STAGE_WEIGHTS =', 'const stageRows = (job) => {')
const fullStage = `${stageRowsBlock.slice(0, stageRowsBlock.indexOf('const STAGE_WEIGHTS'))}${slice('const STAGE_WEIGHTS =', 'const stageRows = (job) => {')}`

const NATIVE_TO_STEP = {
  env: 'prepare', graph: 'prepare', cluster: 'prepare',
  articles: 'articles', proofread: 'validate', validate: 'validate',
  index: 'index', baseline: 'index', commit: 'commit',
}
const ACTIVE_STAGES = ['queued', 'prepare', 'articles', 'validate', 'index', 'commit']
const stageOf = (j) => j.stage
const lastTimedStage = () => 'articles'
const timingsOf = () => ({})

const fn = new Function('NATIVE_TO_STEP', 'ACTIVE_STAGES', 'stageOf', 'lastTimedStage', 'timingsOf', `
  ${helpers}
  ${fullStage.replace('const STAGE_WEIGHTS', 'const STAGE_WEIGHTS')}
  ${src.slice(src.indexOf('const stageRows = (job) => {'), src.indexOf('// 准备段细分'))}
  ${slice('const overallPct = (job) => {', '// 并发池概览文案')}
  return { nativeSelfPct, stageFraction, overallPct, articlesCountText, isWritingArticles }
`)
const api = fn(NATIVE_TO_STEP, ACTIVE_STAGES, stageOf, lastTimedStage, timingsOf)

// 写文章图例渲染：running 时显示「21 篇」而非「0%」
const legendSrc = slice('const expandPrepareRows =', 'const overallPct = (job) => {')
const fakeRows = [
  { stage: 'prepare', frac: 1, done: true, running: false, failedStep: false },
  { stage: 'articles', frac: 0, done: false, running: true, failedStep: false },
]
const legendDeps = {
  stageRows: () => fakeRows,
  prepareRows: () => null,
  stageWeight: () => 1,
  stageLabel: () => '写文章中',
  stepName: (s) => (s === 'articles' ? '文章' : '准备'),
  el: (tag, props, ...kids) => ({ tag, kids: kids.flat().filter(Boolean) }),
  tBound: (k) => k,
  fmtMs: () => '10s',
  STAGE_HUE: { articles: 262 },
  PREPARE_HUE: {},
  isWritingArticles: api.isWritingArticles,
  t: (k) => (k === 'unitArticle' ? '篇' : k),
  legendHintOf: () => '',
  timingsOf: () => ({}),
}
const mkLegend = new Function('deps', `with (deps) { ${legendSrc}\nreturn (job) => stageLegend(job, true) }`)
const legendCall = mkLegend(legendDeps)({ nativeStage: 'articles', writtenCount: 21 })
const labels = legendCall.kids.map((node) => node.kids[1]).filter(Boolean)
assert.ok(labels.includes('文章 21 篇'), `写文章图例应显示篇数，实得 ${JSON.stringify(labels)}`)

// 刚进写文章：引擎整体百分比 54，写文章段完成度应为 0%，总进度 24% 而非 49%
const earlyJob = { stage: 'articles', nativeStage: 'articles', nativePercent: 54 }
assert.equal(api.nativeSelfPct(earlyJob), 0)
assert.equal(Math.round(api.overallPct(earlyJob)), 24, `刚进写文章总进度应为 24%，实得 ${api.overallPct(earlyJob)}`)

const midJob = { stage: 'articles', nativeStage: 'articles', nativePercent: 54 + 27 * 0.5 }
assert.equal(api.nativeSelfPct(midJob), 50)
assert.ok(Math.abs(api.overallPct(midJob) - 47) <= 1)

// prepare 阶段三种子阶段各自归一化
assert.equal(Math.round(api.stageFraction({ stage: 'prepare', nativeStage: 'env', nativePercent: 50 }, 'prepare', 1, 1, false) * 100), 50)

const countApi = new Function('t', `const tLocal = t; ${slice('const articlesCountText =', '// 每个阶段一个固定色相').replace(/t\(/g, 'tLocal(')}; return { articlesCountText, isWritingArticles }`)(
  (k) => (k === 'unitArticle' ? '篇' : '已写'),
)
assert.equal(countApi.articlesCountText({ writtenCount: 21 }), '已写 21 篇')
assert.equal(countApi.articlesCountText({}), '已写 0 篇')
assert.equal(countApi.isWritingArticles({ nativeStage: 'articles' }), true)
assert.equal(countApi.isWritingArticles({ nativeStage: 'graph', stage: 'prepare' }), false)
assert.equal(Math.round(api.stageFraction({ stage: 'prepare', nativeStage: 'graph', nativePercent: 18 }, 'prepare', 1, 1, false) * 100), 50)

// 排序：多个进行中任务 updatedAt 交错变化，顺序必须保持 createdAt 顺序
const sortBlock = slice('const byCreated =', 'const rest =')
const sortFn = new Function('isActive', 'jobs', `${sortBlock}\nreturn { actives }`)
const isActive = (j) => ACTIVE_STAGES.includes(j.stage)
let list = [
  { id: 'A', stage: 'articles', createdAt: '2026-12-31T03:49:00Z', updatedAt: '2026-12-31T04:50:00Z' },
  { id: 'B', stage: 'articles', createdAt: '2026-12-31T03:58:00Z', updatedAt: '2026-12-31T04:50:05Z' },
]
assert.deepEqual(sortFn(isActive, list).actives.map((j) => j.id), ['A', 'B'])
list = [
  { ...list[1], updatedAt: '2026-12-31T04:50:10Z' },
  { ...list[0], updatedAt: '2026-12-31T04:50:20Z' },
]
assert.deepEqual(sortFn(isActive, list).actives.map((j) => j.id), ['A', 'B'], 'updatedAt 更新后卡片顺序不能交换')

// Python 探针：增量叶子日志解析
const py = `
import sys, logging
sys.path.insert(0, r'${path.join(root, 'lib', 'engine', 'python').replace(/\\/g, '\\\\')}')
import entry
entry.attach_detail_tap()
lg = logging.getLogger('codewiki.src.be')
lg.info('DSH leaf progress: %d/%d (running)', 9, 31)
lg.info('Updating leaf %s (mode=%s, write set=%s)', 'foo/bar', 'patch', ['foo/bar'])
s = entry.detail_suffix()
assert '9/31' in s and 'foo/bar' in s and '已解析' not in s, s
print('PY-OK:', s)
`
const venvPy = path.join(root, '.probe-fsoft', 'venv', 'Scripts', 'python.exe')
const pyBin = fs.existsSync(venvPy) ? venvPy : 'python'
const r = spawnSync(pyBin, ['-c', py], { cwd: root, encoding: 'utf8' })
assert.equal(r.status, 0, `Python 探针测试失败:\n${r.stdout}\n${r.stderr}`)
console.log('PASS: panel order + progress normalization + leaf detail probe')
console.log(r.stdout.trim())
