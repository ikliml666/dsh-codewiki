import assert from 'node:assert/strict'
import test from 'node:test'
import { mapFsoftOutput } from '../lib/engine/mapping.js'
import { assessBaseline } from '../lib/engine/quality-gate.js'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

test('slug 冲突：第二篇分配唯一后缀保留，两篇都不进 unmapped', () => {
  const plan = mapFsoftOutput({
    pages: ['A_B.md', 'A-B.md'],
    moduleTree: {
      A_B: { components: ['src/a.py::A'], children: {} },
      'A-B': { components: ['src/b.py::B'], children: {} },
    },
    componentFiles: { 'src/a.py::A': ['src/a.py'], 'src/b.py::B': ['src/b.py'] },
  })
  assert.equal(plan.unmapped.length, 0, JSON.stringify(plan.unmapped))
  const slugs = plan.articles.map((a) => a.wikiPath).sort()
  assert.deepEqual(slugs, ['.codewiki/modules/a-b-2.md', '.codewiki/modules/a-b.md'])
  assert.ok(plan.articles.some((a) => (a.warnings ?? []).some((w) => /文件名冲突/.test(w))))
})

test('whole-repository 模式 slug 冲突：同样两篇保留不丢页', () => {
  const plan = mapFsoftOutput({
    pages: ['Foo_Bar.md', 'Foo-Bar.md'],
    moduleTree: {},
    componentFiles: {},
  })
  assert.equal(plan.unmapped.length, 0)
  assert.equal(new Set(plan.articles.map((a) => a.wikiPath)).size, 2)
})

test('commit-mismatch：编译期间 HEAD 前进时报明「前进」而不是笼统「对不上」', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-qg-head-'))
  try {
    const git = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
    git(['init', '-q'])
    git(['config', 'user.email', 't@t'])
    git(['config', 'user.name', 't'])
    fs.writeFileSync(path.join(dir, 'a.txt'), '1')
    git(['add', 'a.txt'])
    git(['commit', '-qm', 'c1'])
    const art = git(['rev-parse', 'HEAD'])
    fs.writeFileSync(path.join(dir, 'a.txt'), '2')
    git(['add', 'a.txt'])
    git(['commit', '-qm', 'c2'])
    const rep = assessBaseline({ repoRoot: dir, artifactCommit: art, requireCommittedInput: true })
    const cm = rep.defects.find((d) => d.kind === 'commit-mismatch')
    assert.ok(cm)
    assert.match(cm.detail, /前进/)

    // 反向：产物 commit 不在当前 HEAD 祖先链上（分支切换）不能误报「前进」
    const baseBranch = git(['branch', '--show-current'])
    git(['switch', '-q', '-c', 'other', art])
    fs.writeFileSync(path.join(dir, 'b.txt'), 'branch')
    git(['add', 'b.txt'])
    git(['commit', '-qm', 'branch-c'])
    git(['switch', '-q', baseBranch])
    const side = git(['rev-parse', 'other'])
    const rep3 = assessBaseline({ repoRoot: dir, artifactCommit: side, requireCommittedInput: true })
    const cm3 = rep3.defects.find((d) => d.kind === 'commit-mismatch')
    assert.ok(cm3)
    assert.doesNotMatch(cm3.detail, /前进/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('assessBaseline allowLateChanges：编译期间 HEAD 前进与快照 commit 均不算 commit-mismatch，推进目标为起点提交', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-qg-late-'))
  try {
    const git = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
    git(['init', '-q'])
    git(['config', 'user.email', 't@t'])
    git(['config', 'user.name', 't'])
    fs.writeFileSync(path.join(dir, 'a.txt'), '1')
    git(['add', 'a.txt'])
    git(['commit', '-qm', 'c1'])
    const input = git(['rev-parse', 'HEAD'])
    // 模拟工作区未提交改动生成的快照 commit（parent 指向起点 input，无 ref）
    const tree = git(['write-tree'])
    const snap = execFileSync('git', ['commit-tree', tree, '-p', input, '-m', 'snap'], { cwd: dir, encoding: 'utf8' }).trim()

    fs.writeFileSync(path.join(dir, 'a.txt'), '2')
    git(['add', 'a.txt'])
    git(['commit', '-qm', 'c2'])
    const head = git(['rev-parse', 'HEAD'])

    // 无 allowLateChanges：产物在 input，HEAD 已前进到 head，报 commit-mismatch
    const strict = assessBaseline({ repoRoot: dir, artifactCommit: input, requireCommittedInput: true, inputCommit: input })
    assert.ok(strict.defects.some((d) => d.kind === 'commit-mismatch'))

    // 本轮记账是起点 HEAD，编译中 HEAD 前进到 head：allowLateChanges 允许
    const lateHead = assessBaseline({ repoRoot: dir, artifactCommit: input, requireCommittedInput: true, inputCommit: input, allowLateChanges: true })
    assert.equal(lateHead.defects.filter((d) => d.kind === 'commit-mismatch').length, 0, JSON.stringify(lateHead.defects))
    assert.ok(lateHead.lateChanges.some((lc) => lc.kind === 'head-advanced'))

    // 本轮记账是工作区快照 commit（art === consumedInputCommit，parent 是起点 input）：同样允许
    const lateSnap = assessBaseline({
      repoRoot: dir, artifactCommit: snap, consumedInputCommit: snap, inputCommit: input, requireCommittedInput: true, allowLateChanges: true,
    })
    assert.equal(lateSnap.defects.filter((d) => d.kind === 'commit-mismatch').length, 0, JSON.stringify(lateSnap.defects))

    // 无关分支分叉产物：即使 allowLateChanges 也必须报错
    git(['switch', '-q', '-c', 'side', input])
    fs.writeFileSync(path.join(dir, 'b.txt'), 'x')
    git(['add', 'b.txt'])
    git(['commit', '-qm', 'side'])
    const sideCommit = git(['rev-parse', 'HEAD'])
    git(['switch', '-q', '-'])
    const wrongBranch = assessBaseline({
      repoRoot: dir, artifactCommit: sideCommit, consumedInputCommit: sideCommit, inputCommit: input, requireCommittedInput: true, allowLateChanges: true,
    })
    assert.ok(wrongBranch.defects.some((d) => d.kind === 'commit-mismatch'))

    // 回归（Standards #3）：inputCommit=null、art===consumed 且 art 为 HEAD 祖先时不抛 TypeError
    const noInput = assessBaseline({
      repoRoot: dir, artifactCommit: input, consumedInputCommit: input, inputCommit: null, requireCommittedInput: true, allowLateChanges: true,
    })
    assert.ok(noInput && Array.isArray(noInput.defects))
    const noInput2 = assessBaseline({
      repoRoot: dir, artifactCommit: input, consumedInputCommit: input, inputCommit: null, requireCommittedInput: true, allowLateChanges: false,
    })
    assert.equal(noInput2.defects.length, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('gateNativeOutput：baseline-uncommitted 在 allowLateChanges 下放行推进（blocking 不绕过 blockingStale）', async () => {
  const { gateNativeOutput } = await import('../lib/engine/quality-gate.js')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-gate-base-dirty-'))
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim()
  const docs = path.join(dir, 'docs')
  try {
    git('init', '-q')
    fs.writeFileSync(path.join(dir, 'a.txt'), '1')
    git('add', 'a.txt')
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'c1')
    const head = git('rev-parse', 'HEAD')

    fs.mkdirSync(docs, { recursive: true })
    fs.writeFileSync(path.join(docs, 'overview.md'), '# 总览\n\n本模块提供完整功能说明，覆盖核心流程与边界条件。\n')
    fs.writeFileSync(path.join(docs, 'module_tree.json'), JSON.stringify({}))
    fs.writeFileSync(path.join(docs, 'metadata.json'), JSON.stringify({ generation_info: { commit_id: head } }))
    const dirtyBase = { ok: true, source: 'worktree', commit: head, dirty: true, reason: '基线文件未提交' }

    const strict = gateNativeOutput({ docsDir: docs, repoRoot: dir, baseline: dirtyBase, inputCommit: head, allowLateChanges: false })
    assert.ok(strict.stale.some((s) => s.kind === 'baseline-uncommitted'))
    assert.equal(strict.outcome, 'partial')
    assert.equal(strict.baselineEligible, false)

    const late = gateNativeOutput({ docsDir: docs, repoRoot: dir, baseline: dirtyBase, inputCommit: head, allowLateChanges: true })
    assert.equal(late.stale.some((s) => s.kind === 'baseline-uncommitted'), true, 'stale 仍如实报告')
    assert.equal(late.outcome, 'done', JSON.stringify(late.blocking ?? late.defects))
    assert.equal(late.baselineEligible, true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
