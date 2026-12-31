import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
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

const stageBlock = slice('const ENGINE_PCT =', '// 每个阶段一个固定色相')
const stepBlock = slice('const NATIVE_TO_STEP = {', 'const prepareRows =')
const sortBlock = slice('const byCreated =', 'const rest =')

// 在真实沙箱上下文里跑 client.js 的真实进度与排序函数
const ctx = vm.createContext({
  t: (k) => (k === 'unitArticle' ? '篇' : '已写'),
  tBound: (k) => (k === 'unitArticle' ? '篇' : k),
  stageOf: (j) => j.stage,
  lastTimedStage: (j) => j.stage,
  timingsOf: () => ({}),
  Math, Number, Array, Object, String, Date,
})
vm.runInContext(`
  ${stageBlock}
  ${stepBlock}
  ${slice('const overallPct = (job) => {', '// 并发池概览文案')}
  this.api = { withinRange, nativeSelfPct, articlesWrittenNum, articlesCountText, isWritingArticles, stageFraction, overallPct }
  this.sortByCreated = (inputJobs) => {
    const jobs = inputJobs
    const isActive = (j) => ACTIVE_STAGES.includes(j.stage)
    ${sortBlock}
    return actives.map((j) => j.id)
  }
`, ctx)
ctx.ACTIVE_STAGES = ['queued', 'prepare', 'articles', 'validate', 'index', 'commit']
const api = ctx.api

// 刚进写文章：总进度 24%，段内 0%；进度中点：段内 50%，总进度约 47%
const earlyJob = { channel: 'native', stage: 'articles', nativeStage: 'articles', nativePercent: 54 }
assert.equal(api.nativeSelfPct(earlyJob), 0)
assert.equal(Math.round(api.overallPct(earlyJob)), 24)
const midJob = { channel: 'native', stage: 'articles', nativeStage: 'articles', nativePercent: 67.5 }
assert.equal(api.nativeSelfPct(midJob), 50)
assert.ok(Math.abs(api.overallPct(midJob) - 47) <= 1)

// validate 归一化：Node 质量门 validate 92 → 100%；proofread 88 → 83%
assert.equal(Math.round(api.withinRange('validate', 81) * 100), 0)
assert.equal(Math.round(api.withinRange('validate', 92) * 100), 100)
assert.equal(api.nativeSelfPct({ nativeStage: 'validate', nativePercent: 92 }), 100)
assert.equal(Math.round(api.stageFraction({ nativeStage: 'validate', nativePercent: 92 }, 'validate', 3, 3, false) * 100), 100)
assert.equal(Math.round(api.stageFraction({ nativeStage: 'proofread', nativePercent: 86.5 }, 'validate', 3, 3, false) * 100), 50)
assert.equal(Math.round(api.stageFraction({ stage: 'prepare', nativeStage: 'graph', nativePercent: 18 }, 'prepare', 0, 0, false) * 100), 50)

// 篇数来源：优先 nativePagesWritten，回退 writtenCount；非 native 任务不启用篇数标签
assert.equal(api.articlesWrittenNum({ nativePagesWritten: 9, writtenCount: 0 }), 9)
assert.equal(api.articlesWrittenNum({ writtenCount: 21 }), 21)
assert.equal(api.articlesCountText({ nativePagesWritten: 9, writtenCount: 0 }, ctx.t), '已写 9 篇')
assert.equal(api.isWritingArticles({ channel: 'native', nativeStage: 'articles' }), true)
assert.equal(api.isWritingArticles({ channel: 'legacy', stage: 'articles' }), false)
assert.equal(api.isWritingArticles({ channel: 'native', nativeStage: 'validate', stage: 'validate' }), false)

// 图例实际渲染「文章 9 篇」
const fakeRows = [
  { stage: 'prepare', frac: 1, done: true, running: false, failedStep: false },
  { stage: 'articles', frac: 0, done: false, running: true, failedStep: false },
]
const renderLegend = vm.runInContext(`(deps) => {
  const { stageRows, prepareRows, stageWeight, stageLabel, stepName, el, fmtMs, STAGE_HUE, PREPARE_HUE, legendHintOf, timingsOf, tBound } = deps
  ${slice('const expandPrepareRows =', 'const overallPct = (job) => {')}
  return stageLegend
}`, ctx)
const legendOut = renderLegend({
  stageRows: () => fakeRows,
  prepareRows: () => null,
  stageWeight: () => 1,
  stageLabel: () => '写文章中',
  stepName: (s) => (s === 'articles' ? '文章' : '准备'),
  el: (tag, props, ...kids) => ({ tag, kids: kids.flat().filter(Boolean) }),
  fmtMs: () => '10s',
  STAGE_HUE: { articles: 262 },
  PREPARE_HUE: {},
  legendHintOf: () => '',
  timingsOf: () => ({}),
  tBound: ctx.tBound,
})({ channel: 'native', nativeStage: 'articles', nativePagesWritten: 9, writtenCount: 0 }, true)
const labels = legendOut.kids.map((node) => node.kids[1]).filter(Boolean)
assert.ok(labels.includes('文章 9 篇'), `写文章图例应显示篇数，实得 ${JSON.stringify(labels)}`)

// 排序：两个进行中任务 updatedAt 交错变化，顺序仍按 createdAt
const mkJobs = (u1, u2) => [
  { id: 'A', stage: 'articles', createdAt: '2026-12-31T03:49:00Z', updatedAt: u1 },
  { id: 'B', stage: 'articles', createdAt: '2026-12-31T03:58:00Z', updatedAt: u2 },
]
assert.deepEqual(ctx.sortByCreated(mkJobs('2026-12-31T04:50:20Z', '2026-12-31T04:50:00Z')), ['A', 'B'])
assert.deepEqual(ctx.sortByCreated(mkJobs('2026-12-31T04:50:20Z', '2026-12-31T04:50:00Z').reverse()), ['A', 'B'], '输入顺序颠倒时必须按 createdAt 排回 A 在前')
assert.deepEqual(ctx.sortByCreated(mkJobs('2026-12-31T04:50:30Z', '2026-12-31T04:50:40Z')), ['A', 'B'])

// Python 探针：leaf pages、detail 独立字段、增量回全量时 leaf_active 复位
const py = `
import sys, os, json, tempfile, logging
sys.path.insert(0, r'${path.join(root, 'lib', 'engine', 'python').replace(/\\/g, '\\\\')}')
import entry
entry.attach_detail_tap()
lg = logging.getLogger('codewiki.src.be')
lg.info('DSH leaf progress: %d/%d (merged) pages=%d', 9, 31, 23)
s = entry.detail_suffix()
assert '9/31' in s and '已完成' in s, s
lg.info('DSH leaf finished pages=%d leaves=%d/%d', 25, 10, 31)
assert entry._DETAIL['pages_written'] == 25 and entry._DETAIL['leaf_done'] == 10, entry._DETAIL
assert entry._DETAIL['pages_written'] == 25
entry._DETAIL['module'] = 'foo/bar'
assert entry._DETAIL['pages_written'] == 25
entry._reset_detail()
assert entry._DETAIL['leaf_active'] is False and entry._DETAIL['pages_written'] == 0

# 真实 bridge_progress：全量空 docsDir 下 module_tree.json 已生成时，第一篇落盘分母不能等于 1
d = tempfile.mkdtemp()
json.dump({'a': {'children': {'a1': {}, 'a2': {}}}, 'b': {}}, open(os.path.join(d, 'module_tree.json'), 'w', encoding='utf-8'))
frames = []
entry.emit = lambda obj: frames.append(obj)
import types
class FakeTracker:
    current_stage = 0
    stage_progress = 0.0
    def start_stage(self, s, desc=None):
        self.current_stage, self.stage_progress = s, 0.0
    def update_stage(self, p, m=None):
        self.stage_progress = p
    def complete_stage(self, m=None):
        self.stage_progress = 1.0
adapter = types.SimpleNamespace(progress_tracker=FakeTracker(), generate=lambda: None)
entry.bridge_progress(adapter, 'req1', on_stage=None, docs_dir=d)
tr = adapter.progress_tracker
tr.start_stage(3, 'Documentation Generation')
assert frames[-1]['totalCount'] == 5, frames[-1]  # 4 个模块节点（a/a1/a2/b）+ 1 篇 overview
open(os.path.join(d, 'a.md'), 'w', encoding='utf-8').write('# a')
import time
entry._WRITTEN_RECOUNT_SEC = 0.0
time.sleep(0.01)
tr.update_stage(0, '')
assert frames[-1]['writtenCount'] == 1 and 54 <= frames[-1]['percent'] < 81, frames[-1]
# 切到非增量阶段再回来：全量 3 不应带残留 leaf_active
tr.start_stage(2, 'Incremental Update')
assert frames[-1]['stage'] == 'articles'
tr.start_stage(3, 'Documentation Generation')
assert entry._DETAIL['leaf_active'] is False
import sys as _s; _s.path.insert(0, os.path.join(os.path.dirname(entry.__file__)))
import stage_map as sm
assert sm.percent_of(3, 1.0) == 81 and sm.percent_of(4, 0.0) == 81 and sm.percent_of(5, 1.0) == 90, (sm.percent_of(4,0.0), sm.percent_of(5,1.0))
print('PY-OK', frames[-1]['pagesWritten'], frames[-1]['detail'])
`
const venvPy = path.join(root, '.probe-fsoft', 'venv', 'Scripts', 'python.exe')
const pyBin = fs.existsSync(venvPy) ? venvPy : 'python'
const r = spawnSync(pyBin, ['-c', py], { cwd: root, encoding: 'utf8' })
assert.equal(r.status, 0, `Python 探针测试失败:\n${r.stdout}\n${r.stderr}`)
console.log('PASS: panel order + progress normalization + pagesWritten + leaf detail probe')
