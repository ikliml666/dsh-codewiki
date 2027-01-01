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
