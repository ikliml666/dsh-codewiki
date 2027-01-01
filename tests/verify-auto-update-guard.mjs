import assert from 'node:assert/strict'
import { evaluateAutoUpdatePause, configFingerprintOf } from '../lib/auto-update-guard.js'

const cwd = '/repo/a'
const cfg = configFingerprintOf({ batchProvider: 'workbuddy', batchModel: 'hy4.1', requestLimit: 300, updateRung: '' })
const mkJob = (i, stage, head = 'aaa111') => ({
  cwd,
  stage,
  createdAt: `2027-01-01T0${i}:00:00Z`,
  changeSet: { headCommit: head },
  configFingerprint: cfg,
})

// 1) 2 轮 partial 不暂停
assert.equal(evaluateAutoUpdatePause({ cwd, jobs: [mkJob(1, 'partial'), mkJob(2, 'partial')], head: 'aaa111', configFp: cfg }).paused, false)

// 2) 连续 3 轮 partial 且 HEAD/配置未变 → 暂停
const p3 = evaluateAutoUpdatePause({ cwd, jobs: [mkJob(1, 'done'), mkJob(2, 'partial'), mkJob(3, 'partial'), mkJob(4, 'partial')], head: 'aaa111', configFp: cfg })
assert.equal(p3.paused, true)
assert.equal(p3.streak, 3)
assert.ok(p3.reason.includes('暂停'))

// 3) 连续 3 轮后 HEAD 前进了（用户提交新代码）→ 自动放行
const pHead = evaluateAutoUpdatePause({ cwd, jobs: [mkJob(1, 'partial', 'aaa111'), mkJob(2, 'partial', 'bbb222'), mkJob(3, 'partial', 'ccc333')], head: 'ddd444', configFp: cfg })
assert.equal(pHead.paused, false)
assert.ok(pHead.reason.includes('HEAD'))

// 4) 连续 3 轮后配置（如 requestLimit）改了 → 自动放行
const pCfg = evaluateAutoUpdatePause({ cwd, jobs: [mkJob(1, 'partial'), mkJob(2, 'partial'), mkJob(3, 'partial')], head: 'aaa111', configFp: configFingerprintOf({ batchModel: 'hy4.1', requestLimit: 600 }) })
assert.equal(pCfg.paused, false)

// 5) 最近一轮已 done（基线已推进）→ 不暂停
assert.equal(evaluateAutoUpdatePause({ cwd, jobs: [mkJob(1, 'partial'), mkJob(2, 'partial'), mkJob(3, 'partial'), mkJob(4, 'done')], head: 'aaa111', configFp: cfg }).paused, false)

// 6) 非 partial（如 failed/cancelled）中断连续计数 → 不误判
assert.equal(evaluateAutoUpdatePause({ cwd, jobs: [mkJob(1, 'partial'), mkJob(2, 'partial'), mkJob(3, 'failed'), mkJob(4, 'partial')], head: 'aaa111', configFp: cfg }).paused, false)

console.log('verify-auto-update-guard: OK')
