import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hydrateDocsDir, hasFrozenLeafPlan, isStateDocPath } from '../lib/engine/native-state.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-hydrate-'))
try {
  const repoRoot = path.join(tmp, 'repo')
  const stateDir = '.codewiki/_native-state'
  const stateDocs = path.join(repoRoot, ...stateDir.split('/'), 'docs')
  const docsDir = path.join(tmp, 'native-job-docs')
  fs.mkdirSync(path.join(stateDocs, 'temp', 'dependency_graphs'), { recursive: true })
  fs.mkdirSync(path.join(docsDir, 'temp', 'dependency_graphs'), { recursive: true })

  fs.writeFileSync(path.join(stateDocs, 'module_tree.json'), JSON.stringify({ A: { components: ['a'] } }))
  fs.writeFileSync(path.join(stateDocs, 'a.md'), '# baseline a')
  fs.writeFileSync(path.join(stateDocs, 'temp', 'dependency_graphs', 'repo_dependency_graph.json'), '{"old":true}')

  // 1) 断点计划/进度文件绝不作为跨轮状态入库或水合
  for (const f of ['dsh_leaf_plan.json', 'dsh_leaf_progress.jsonl', 'dsh_leaf_checkpoint.json', 'dsh_leaf_plan.json.123.tmp']) {
    assert.equal(isStateDocPath(f), false, `${f} 属于轮内临时断点，不得被 captureDocsDir 采集进 git`)
  }
  assert.equal(isStateDocPath('module_tree.json'), true)
  assert.equal(isStateDocPath('a.md'), true)
  assert.equal(isStateDocPath('temp/dsh-leaf-checkpoint/plan.json'), false, '跨任务断点目录在 temp/ 下绝不作为 wiki 入库')

  fs.writeFileSync(path.join(docsDir, 'dsh_leaf_plan.json'), JSON.stringify({ version: 5, plan: { new_tree: {} }, graph_hash: 'x' }))
  assert.equal(hasFrozenLeafPlan(docsDir), false, '缺基线快照目录时不应跳过水合')
  fs.mkdirSync(`${docsDir}.dsh-leaf-base`, { recursive: true })
  assert.equal(hasFrozenLeafPlan(docsDir), true)
  fs.rmSync(`${docsDir}.dsh-leaf-base`, { recursive: true, force: true })
  hydrateDocsDir({ stateDir, repoRoot, docsDir, overwrite: true })
  assert.equal(fs.readFileSync(path.join(docsDir, 'a.md'), 'utf8'), '# baseline a', '标准水合覆盖为基线页')

  // 2) 无冻结计划或版本不符时 hasFrozenLeafPlan 为 false
  fs.writeFileSync(path.join(docsDir, 'dsh_leaf_plan.json'), '{broken')
  assert.equal(hasFrozenLeafPlan(docsDir), false, 'JSON 损坏的计划文件必须视为无冻结计划')
  fs.writeFileSync(path.join(docsDir, 'dsh_leaf_plan.json'), JSON.stringify({ version: 4, completed: {} }))
  assert.equal(hasFrozenLeafPlan(docsDir), false, '旧版 checkpoint 不被认作冻结计划')
  assert.equal(hasFrozenLeafPlan(path.join(tmp, 'nonexistent')), false)

  // 3) native-run 的 resume 判定确实绑在 hasFrozenLeafPlan 且预检只在非现场续跑执行
  const runSrc = fs.readFileSync(new URL('../lib/engine/native-run.js', import.meta.url), 'utf8')
  assert.ok(runSrc.includes('hydrateDocsDir('), '跨任务断点由 Python 在标准基线水合后叠加成果，Node 仍保证基线水合')
  assert.ok(runSrc.includes('if (!effectiveResume) {'))
  assert.ok(!runSrc.includes('readCheckpointPages'), 'native-run 不再依赖 keepPages/removedPages 还原链条')

  console.log('verify-resume-hydrate: OK')
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
