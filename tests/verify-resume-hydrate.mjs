import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hydrateDocsDir, readCheckpointPages } from '../lib/engine/native-state.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-hydrate-'))
try {
  const repoRoot = path.join(tmp, 'repo')
  const stateDir = '.codewiki/_native-state'
  const stateDocs = path.join(repoRoot, ...stateDir.split('/'), 'docs')
  const docsDir = path.join(tmp, 'native-job-docs')
  fs.mkdirSync(path.join(stateDocs, 'temp', 'dependency_graphs'), { recursive: true })
  fs.mkdirSync(path.join(docsDir, 'temp', 'dependency_graphs'), { recursive: true })

  // 上一轮成功基线：树里只有 a/b，页 a、b、overview 都是旧版内容
  fs.writeFileSync(path.join(stateDocs, 'module_tree.json'), JSON.stringify({ A: { components: ['a'] }, B: { components: ['b'] } }))
  fs.writeFileSync(path.join(stateDocs, 'a.md'), '# baseline a')
  fs.writeFileSync(path.join(stateDocs, 'b.md'), '# baseline b')
  fs.writeFileSync(path.join(stateDocs, 'gone.md'), '# baseline gone')
  fs.writeFileSync(path.join(stateDocs, 'overview.md'), '# baseline overview')
  fs.writeFileSync(path.join(stateDocs, 'temp', 'dependency_graphs', 'repo_dependency_graph.json'), '{"old":true}')

  // 中断现场：树已被改成含 c/d，a 已完整写完新文，b 写到一半（半成品），c 是刚写的新页
  fs.writeFileSync(path.join(docsDir, 'module_tree.json'), JSON.stringify({ A: {}, B: {}, C: {}, D: {} }))
  fs.writeFileSync(path.join(docsDir, 'a.md'), '# NEW complete a')
  fs.writeFileSync(path.join(docsDir, 'b.md'), '# PARTIAL b half-written')
  fs.writeFileSync(path.join(docsDir, 'c.md'), '# NEW orphan c')
  fs.writeFileSync(path.join(docsDir, 'temp', 'dependency_graphs', 'repo_dependency_graph.json'), '{"new":true}')
  fs.writeFileSync(path.join(docsDir, 'dsh_leaf_checkpoint.json'), JSON.stringify({
    version: 4,
    completed: {
      a: { delta: { pages_written: ['a'], pages_removed: ['gone'] } },
    },
  }))

  const { keepPages, removedPages } = readCheckpointPages(docsDir)
  assert.deepEqual(keepPages, ['a.md'], '只有已完成叶子的页面可保留')
  assert.deepEqual(removedPages, ['gone.md'], '已完成删页叶子移除的页必须记录')
  const res = hydrateDocsDir({ stateDir, repoRoot, docsDir, overwrite: false, keepPages, removedPages })

  const tree = JSON.parse(fs.readFileSync(path.join(docsDir, 'module_tree.json'), 'utf8'))
  assert.deepEqual(Object.keys(tree).sort(), ['A', 'B'], 'module_tree 必须还原为基线，不能沿用被污染的新树')
  assert.equal(fs.readFileSync(path.join(docsDir, 'a.md'), 'utf8'), '# NEW complete a', '已完成页 a 保留新内容')
  assert.equal(fs.readFileSync(path.join(docsDir, 'b.md'), 'utf8'), '# baseline b', '半成品页 b 必须还原为基线旧文')
  assert.equal(fs.existsSync(path.join(docsDir, 'c.md')), false, '基线不存在且未完成的残留页必须被移除')
  assert.equal(fs.existsSync(path.join(docsDir, 'gone.md')), false, '已完成 DELETE 叶子删掉的页不能在续跑时复活')
  assert.equal(fs.readFileSync(path.join(docsDir, 'temp', 'dependency_graphs', 'repo_dependency_graph.json'), 'utf8'), '{"old":true}', '依赖图还原为基线旧图')
  assert.ok(res.retained.includes('a.md'))

  // 版本不匹配的断点不认
  fs.writeFileSync(path.join(docsDir, 'dsh_leaf_checkpoint.json'), JSON.stringify({ version: 3, completed: { a: {} } }))
  assert.deepEqual(readCheckpointPages(docsDir), { keepPages: [], removedPages: [] })

  // hierarchical 布局：子模块 stem=login 实际在 auth/login.md，已写与已删都不能被覆盖/复活
  fs.mkdirSync(path.join(stateDocs, 'auth'), { recursive: true })
  fs.mkdirSync(path.join(docsDir, 'auth'), { recursive: true })
  fs.writeFileSync(path.join(stateDocs, 'auth', 'login.md'), '# baseline login')
  fs.writeFileSync(path.join(docsDir, 'auth', 'login.md'), '# NEW complete login')
  fs.writeFileSync(path.join(stateDocs, 'auth', 'gone2.md'), '# baseline gone2')
  fs.rmSync(path.join(docsDir, 'auth', 'gone2.md'), { force: true })
  fs.writeFileSync(path.join(docsDir, 'dsh_leaf_checkpoint.json'), JSON.stringify({
    version: 4,
    completed: {
      login: { delta: { pages_written: ['login'] } },
      gone2: { delta: { pages_removed: ['gone2'] } },
    },
  }))
  const nested = readCheckpointPages(docsDir, stateDocs)
  assert.deepEqual(nested.keepPages, ['auth/login.md'])
  assert.deepEqual(nested.removedPages, ['auth/gone2.md'])
  hydrateDocsDir({ stateDir, repoRoot, docsDir, overwrite: false, ...nested })
  assert.equal(fs.readFileSync(path.join(docsDir, 'auth', 'login.md'), 'utf8'), '# NEW complete login', '嵌套已完成子模块页必须保留新内容')
  assert.equal(fs.existsSync(path.join(docsDir, 'auth', 'gone2.md')), false, '嵌套已删子模块页不能在续跑时复活')

  // 空断点（首个叶子还没写完即重启）：即使 completed={} 也必须把已被首轮改写的 module_tree 还原回基线
  fs.writeFileSync(path.join(docsDir, 'module_tree.json'), JSON.stringify({ A: {}, B: {}, C: {} }))
  fs.writeFileSync(path.join(docsDir, 'dsh_leaf_checkpoint.json'), JSON.stringify({ version: 4, completed: {} }))
  const emptyCp = readCheckpointPages(docsDir)
  assert.deepEqual(emptyCp, { keepPages: [], removedPages: [] })
  hydrateDocsDir({ stateDir, repoRoot, docsDir, overwrite: false, ...emptyCp })
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(docsDir, 'module_tree.json'), 'utf8'))).sort(), ['A', 'B'], '空断点续跑也必须用基线覆盖 module_tree.json')

  // 已完成新建模块 c（不在基线树里）：必须保留现场文件
  fs.writeFileSync(path.join(docsDir, 'c.md'), '# NEW module c')
  fs.writeFileSync(path.join(docsDir, 'dsh_leaf_checkpoint.json'), JSON.stringify({
    version: 4, completed: { c: { delta: { pages_written: ['c'] } } },
  }))
  const createCp = readCheckpointPages(docsDir)
  assert.deepEqual(createCp.keepPages, ['c.md'])
  hydrateDocsDir({ stateDir, repoRoot, docsDir, overwrite: false, ...createCp })
  assert.equal(fs.readFileSync(path.join(docsDir, 'c.md'), 'utf8'), '# NEW module c', '已完成新建模块页必须保留')

  const runSrc = fs.readFileSync(new URL('../lib/engine/native-run.js', import.meta.url), 'utf8')
  assert.ok(runSrc.includes('if (!resume) {'), 'native-run 的陈页/缺页/overview 预检必须只在非续跑执行')
  assert.ok(!runSrc.includes('safePages?.keepPages ?? null'), '不得再有无意义的可选链默认值兜底')

  console.log('verify-resume-hydrate: OK')
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
