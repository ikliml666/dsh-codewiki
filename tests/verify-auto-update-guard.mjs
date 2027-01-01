import assert from 'node:assert/strict'
import { evaluateAutoUpdatePause, configFingerprintOf } from '../lib/auto-update-guard.js'

const cwd = '/repo/a'
const cfg = configFingerprintOf({ batchProvider: 'workbuddy', batchModel: 'hy4.1', requestLimit: 300, updateRung: '' })
const mkJob = (i, stage, baseCommit = 'base111', configFp = cfg) => ({
  cwd,
  stage,
  createdAt: `2027-01-01T${String(i).padStart(2, '0')}:00:00Z`,
  changeSet: { baseCommit },
  configFingerprint: configFp,
})

// 1) 2 轮 partial 不暂停
assert.equal(evaluateAutoUpdatePause({ cwd, jobs: [mkJob(1, 'partial'), mkJob(2, 'partial')], curBaseCommit: 'base111', configFp: cfg }).paused, false)

// 2) 连续 3 轮 partial 且基线/配置未变 → 暂停
const p3 = evaluateAutoUpdatePause({ cwd, jobs: [mkJob(1, 'done'), mkJob(2, 'partial'), mkJob(3, 'partial'), mkJob(4, 'partial')], curBaseCommit: 'base111', configFp: cfg })
assert.equal(p3.paused, true)
assert.equal(p3.streak, 3)
assert.ok(p3.reason.includes('暂停'))

// 3) 连续 3 轮后编译基线推进了 → 自动放行
const pBase = evaluateAutoUpdatePause({ cwd, jobs: [mkJob(1, 'partial', 'base111'), mkJob(2, 'partial', 'base222'), mkJob(3, 'partial', 'base333')], curBaseCommit: 'base444', configFp: cfg })
assert.equal(pBase.paused, false)
assert.ok(pBase.reason.includes('基线'))

// 4) 连续 3 轮后配置（如 requestLimit）改了 → 自动放行；再跑 3 轮 partial 且基线未变 → 重新复停（不复用旧指纹恒放行）
const newCfg = configFingerprintOf({ batchModel: 'hy4.1', requestLimit: 600 })
const pCfg = evaluateAutoUpdatePause({ cwd, jobs: [mkJob(1, 'partial'), mkJob(2, 'partial'), mkJob(3, 'partial')], curBaseCommit: 'base111', configFp: newCfg })
assert.equal(pCfg.paused, false)
const pRePause = evaluateAutoUpdatePause({ cwd, jobs: [mkJob(1, 'partial'), mkJob(4, 'partial', 'base111', newCfg), mkJob(5, 'partial', 'base111', newCfg), mkJob(6, 'partial', 'base111', newCfg)], curBaseCommit: 'base111', configFp: newCfg })
assert.equal(pRePause.paused, true, '改配置恢复后若再次连续 3 轮 partial 必须重新暂停')
const pBaseRePause = evaluateAutoUpdatePause({ cwd, jobs: [mkJob(1, 'partial', 'base111'), mkJob(4, 'partial', 'base222'), mkJob(5, 'partial', 'base222'), mkJob(6, 'partial', 'base222')], curBaseCommit: 'base222', configFp: cfg })
assert.equal(pBaseRePause.paused, true, '基线推进放行后若再次连续 3 轮 partial 必须重新暂停')

// 5) 最近一轮已 done → 不暂停
assert.equal(evaluateAutoUpdatePause({ cwd, jobs: [mkJob(1, 'partial'), mkJob(2, 'partial'), mkJob(3, 'partial'), mkJob(4, 'done')], curBaseCommit: 'base222', configFp: cfg }).paused, false)

// 6) 非 partial 中断连续计数 → 不误判
assert.equal(evaluateAutoUpdatePause({ cwd, jobs: [mkJob(1, 'partial'), mkJob(2, 'partial'), mkJob(3, 'failed'), mkJob(4, 'partial')], curBaseCommit: 'base111', configFp: cfg }).paused, false)

console.log('verify-auto-update-guard: OK')
