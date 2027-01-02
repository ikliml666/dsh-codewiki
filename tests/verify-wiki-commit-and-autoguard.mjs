import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { evaluateAutoUpdatePause } from '../lib/auto-update-guard.js'
import { commitWikiArtifacts } from '../lib/engine/apply-plan.js'
import { autoCommitWiki } from '../index.js'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-wc-ag-'))
function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`)
  return String(r.stdout || '').trim()
}

const repo = path.join(tmpRoot, 'repo')
fs.mkdirSync(path.join(repo, '.codewiki', 'temp', 'dsh-leaf-checkpoint'), { recursive: true })
git(repo, 'init', '-q', '-b', 'main')
git(repo, 'config', 'user.name', 'T')
git(repo, 'config', 'user.email', 't@t')
fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n')
fs.writeFileSync(path.join(repo, '.gitignore'), '.codewiki/temp/dsh-leaf-checkpoint/\n.codewiki/temp/dsh-leaf-checkpoint.lock\n')
fs.writeFileSync(path.join(repo, '.codewiki', 'temp', 'dsh-leaf-checkpoint.lock'), '')
fs.writeFileSync(path.join(repo, '.codewiki', '_index.md'), '# idx\n')
fs.writeFileSync(path.join(repo, 'CodeWiki.md'), '# wiki\n')
git(repo, 'add', 'README.md', '.gitignore', 'CodeWiki.md', '.codewiki/_index.md')
git(repo, 'commit', '-qm', 'init')
fs.writeFileSync(path.join(repo, '.codewiki', '_index.md'), '# idx updated\n')

const r1 = autoCommitWiki(repo, { jobId: 'j-test' })
assert.equal(r1.committed, true, `autoCommitWiki 在 checkpoint.lock 存在时必须成功: ${r1.reason}`)

// apply-plan.js 的 commitWikiArtifacts 同样不能被 ignored checkpoint 锁文件卡死
fs.mkdirSync(path.join(repo, '.codewiki', 'modules'), { recursive: true })
fs.writeFileSync(path.join(repo, '.codewiki', 'modules', 'm1.md'), '# m1\n')
const r2 = commitWikiArtifacts(repo, { jobId: 'j-test-2' })
assert.equal(r2.committed, true, `commitWikiArtifacts 在 checkpoint.lock 存在时必须成功: ${r2.reason}`)

// 已跟踪的 wiki 文章被删除（旧页被重聚类移除）时，autoCommitWiki 不能被同路径二次 add 卡死
fs.rmSync(path.join(repo, '.codewiki', 'modules', 'm1.md'))
const r3 = autoCommitWiki(repo, { jobId: 'j-test-3' })
assert.equal(r3.committed, true, `autoCommitWiki 在 wiki 删除跟踪文件时必须成功: ${r3.reason}`)
const delStatus = git(repo, 'diff', '--name-status', 'HEAD~1', 'HEAD')
assert.ok(
  delStatus.split(/\r?\n/).some((l) => l.startsWith('D') && l.includes('.codewiki/modules/m1.md')),
  `提交必须包含删除记录: ${delStatus}`,
)

const cwd = '/repo/dirty'
const mk = (i, stage, blockers = []) => ({
  cwd, stage, createdAt: `2027-01-01T${String(i).padStart(2, '0')}:00:00Z`, blockers, changeSet: { baseCommit: 'b1' },
})

// cancelled 不打断也不计入连续 partial 计数：2 次 partial 中间夹一个 cancelled，第 3 次 partial 后达到 3 轮
const streakJobs = [mk(1, 'partial'), mk(2, 'cancelled'), mk(3, 'partial'), mk(4, 'cancelled'), mk(5, 'partial')]
const pCancelled = evaluateAutoUpdatePause({ cwd, jobs: streakJobs, curBaseCommit: 'b1' })
assert.equal(pCancelled.paused, true, 'cancelled 不应重置连续 partial 计数')

// 上一轮 partial 因 uncommitted-input 失败且当前工作区仍脏 → 立即暂停（不等满 3 轮）
const dirtyBlockers = [{ kind: 'quality-gate', detail: '[uncommitted-input/product] 工作区有 5 个未提交源码改动' }]
const pDirty = evaluateAutoUpdatePause({
  cwd, jobs: [mk(1, 'partial', dirtyBlockers)], curBaseCommit: 'b1', sourceDirty: true,
})
assert.equal(pDirty.paused, true, '上一轮 partial 是 uncommitted-input 且当前源码仍脏时必须立即暂停自动更新')
assert.ok(pDirty.reason.includes('未提交'))

// 工作区已干净（用户提交了改动）→ 立即恢复
const pCleanNow = evaluateAutoUpdatePause({
  cwd, jobs: [mk(1, 'partial', dirtyBlockers)], curBaseCommit: 'b1', sourceDirty: false,
})
assert.equal(pCleanNow.paused, false)

// 只要工作区源码仍脏（即使基线推进、配置变化、上一轮是 done 而非 partial）一律暂停自动编译
assert.equal(evaluateAutoUpdatePause({
  cwd, jobs: [mk(1, 'partial', dirtyBlockers)], curBaseCommit: 'b2', sourceDirty: true,
}).paused, true, '脏工作区必须暂停自动编译，不能被基线变化强压放行')
assert.equal(evaluateAutoUpdatePause({
  cwd, jobs: [mk(1, 'done')], curBaseCommit: 'b2', configFp: 'new-config', sourceDirty: true,
}).paused, true, '上一轮 done 但当前源码脏时同样暂停自动编译')
assert.equal(evaluateAutoUpdatePause({
  cwd, jobs: [], sourceDirty: true,
}).paused, true, '从未编译过但工作区源码脏时也暂停自动编译')

fs.rmSync(tmpRoot, { recursive: true, force: true })
console.log('verify-wiki-commit-and-autoguard: OK')
