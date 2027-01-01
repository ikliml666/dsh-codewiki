import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { mainBranchGate } from '../index.js'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-mbo-'))

function makeRepo(name, branch = 'main', withOriginHead = false) {
  const dir = path.join(tmpRoot, name)
  fs.mkdirSync(dir, { recursive: true })
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true })
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`)
    return String(r.stdout || '').trim()
  }
  git('init', '-q', '-b', branch)
  git('config', 'user.name', 'T')
  git('config', 'user.email', 't@t')
  fs.writeFileSync(path.join(dir, 'a.js'), 'export const a = 1\n')
  git('add', 'a.js')
  git('commit', '-qm', 'init')
  if (withOriginHead) {
    const remote = path.join(tmpRoot, `${name}-remote.git`)
    spawnSync('git', ['clone', '-q', '--bare', dir, remote], { windowsHide: true })
    git('remote', 'add', 'origin', remote)
    git('fetch', '-q', 'origin')
    git('symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${branch}`)
  }
  return { dir, git }
}

// 1. main 分支放行
const mainRepo = makeRepo('main-repo', 'main', true)
const g1 = mainBranchGate(mainRepo.dir)
assert.equal(g1.allowed, true, JSON.stringify(g1))
assert.equal(g1.branch, 'main')
assert.equal(g1.mainBranch, 'main')

// 2. feat 分支拦截，文案带当前分支和主分支名
mainRepo.git('switch', '-qc', 'feat/x')
const g2 = mainBranchGate(mainRepo.dir)
assert.equal(g2.allowed, false, JSON.stringify(g2))
assert.equal(g2.branch, 'feat/x')
assert.match(g2.reason, /feat\/x/)
assert.match(g2.reason, /main/)

// 3. detached HEAD 也拦截（branch 为 detached）
mainRepo.git('switch', '-q', '--detach', 'HEAD~0')
const g3 = mainBranchGate(mainRepo.dir)
assert.equal(g3.allowed, false, JSON.stringify(g3))
assert.equal(g3.branch, 'detached')

// 4. 无 remote 的仓库有 main 时认 main；切到 dev 拦截
const localRepo = makeRepo('local-main', 'main')
localRepo.git('switch', '-qc', 'dev')
assert.equal(mainBranchGate(localRepo.dir).allowed, false)

// 5. 主分支本身叫 master：有 master 无 main 时认 master，master 放行
const masterRepo = makeRepo('master-repo', 'master')
assert.equal(mainBranchGate(masterRepo.dir).allowed, true)
masterRepo.git('switch', '-qc', 'topic')
const gm = mainBranchGate(masterRepo.dir)
assert.equal(gm.allowed, false)
assert.equal(gm.mainBranch, 'master')

// 6. 没有 remote HEAD 但远端 ref 存在 master（自定义主干 develop 且 remote HEAD 指向 develop）
const devRemoteRepo = makeRepo('dev-origin', 'develop', true)
assert.equal(mainBranchGate(devRemoteRepo.dir).mainBranch, 'develop')
assert.equal(mainBranchGate(devRemoteRepo.dir).allowed, true)

// 7. 非 git 目录不拦（交给下游 git 检查处理），返回 allowed: true
assert.equal(mainBranchGate(path.join(tmpRoot, 'not-a-git')).allowed, true)

console.log('verify-main-branch-only: all assertions passed')
