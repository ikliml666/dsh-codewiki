// 提交产物缺陷与跨轮基线状态回归测试：
// 1) isStateDocPath 排除 .prev.json / dsh_leaf_checkpoint*，captureDocsDir 不采集它们；
// 2) commitWikiArtifacts / autoCommitWiki 只按正式文章（排除 _ 段、json/yaml/入口）计篇数，
//    残留 .git/REBASE_HEAD 不误判为「正在变基」，真 rebase-merge 目录仍拒绝提交；
// 3) runNativeJob：partial / 状态采集缺失 / idle 轮不推进基线、不改写不裁剪 _native-state；
//    noChangeDrift 只写带 forceFullReason 的 state.json 使下一轮强制全量；人工维护 CodeWiki.md 保持不动；
//    writtenCount 只数正式文章 .md。

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dscw-artifact-test-'))
process.env.DSH_CODEWIKI_JOBS_FILE = path.join(tmpRoot, 'jobs.json')
process.env.DSH_CODEWIKI_REPOS_FILE = path.join(tmpRoot, 'repos.json')

const {
  isStateDocPath, captureDocsDir, isUpdateEligible, buildStatePayload, graphFileName, NATIVE_STATE_DIR,
} = await import('../lib/engine/native-state.js')
const { commitWikiArtifacts, isArticleProductPath } = await import('../lib/engine/apply-plan.js')
const { runNativeJob } = await import('../lib/engine/native-run.js')
const { autoCommitWiki } = await import('../index.js')

const cleanupDirs = []
function makeDir(prefix) {
  const d = fs.mkdtempSync(path.join(tmpRoot, prefix))
  return d
}

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 20000, windowsHide: true })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`)
  return String(r.stdout || '').trim()
}

function initRepo(name) {
  const dir = path.join(tmpRoot, name)
  fs.mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'config', 'user.name', 'Test')
  git(dir, 'config', 'user.email', 'test@example.com')
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n')
  git(dir, 'add', 'README.md')
  git(dir, 'commit', '-q', '-m', 'init')
  return dir
}

let passed = 0
async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`ok - ${name}`)
  } catch (err) {
    console.error(`FAIL - ${name}`)
    throw err
  }
}

try {
  await test('isStateDocPath 排除 .prev.json 与叶子断点文件，captureDocsDir 不采集', () => {
    assert.equal(isStateDocPath('temp/dependency_graphs/g.prev.json'), false)
    assert.equal(isStateDocPath('temp/dependency_graphs/g.json'), true)
    assert.equal(isStateDocPath('dsh_leaf_checkpoint.json'), false)
    assert.equal(isStateDocPath('dsh_leaf_checkpoint.json.bak'), false)
    assert.equal(isStateDocPath('module_tree.json'), true)

    const docs = makeDir('docs-')
    fs.mkdirSync(path.join(docs, 'temp', 'dependency_graphs'), { recursive: true })
    fs.writeFileSync(path.join(docs, 'module_tree.json'), '{}')
    fs.writeFileSync(path.join(docs, 'metadata.json'), '{}')
    fs.writeFileSync(path.join(docs, 'temp', 'dependency_graphs', 'g.json'), '{"nodes":{}}')
    fs.writeFileSync(path.join(docs, 'temp', 'dependency_graphs', 'g.prev.json'), '{"old":1}')
    fs.writeFileSync(path.join(docs, 'dsh_leaf_checkpoint.json'), '{"leaf":1}')
    const cap = captureDocsDir({ docsDir: docs })
    assert.deepEqual(cap.missing, [])
    assert.ok(cap.captured.includes('temp/dependency_graphs/g.json'))
    assert.ok(!cap.captured.some((r) => r.endsWith('.prev.json') || r.includes('dsh_leaf_checkpoint')))
  })

  await test('isArticleProductPath 只认 .codewiki 下非 _ 段的 .md', () => {
    assert.equal(isArticleProductPath('.codewiki/modules/a.md'), true)
    assert.equal(isArticleProductPath('.codewiki/a.md'), true)
    assert.equal(isArticleProductPath('.codewiki/_index.md'), false)
    assert.equal(isArticleProductPath('.codewiki/_native-state/docs/a.md'), false)
    assert.equal(isArticleProductPath('.codewiki/modules/_draft.md'), false)
    assert.equal(isArticleProductPath('.codewiki/modules/a.json'), false)
    assert.equal(isArticleProductPath('CodeWiki.md'), false)
  })

  await test('commitWikiArtifacts：残留 REBASE_HEAD 不阻断，按正式文章计篇数', () => {
    const repo = initRepo('commit-repo')
    fs.mkdirSync(path.join(repo, '.codewiki', 'modules'), { recursive: true })
    fs.writeFileSync(path.join(repo, '.codewiki', 'modules', 'alpha.md'), '# alpha\n')
    fs.mkdirSync(path.join(repo, '.codewiki', '_native-state'), { recursive: true })
    fs.writeFileSync(path.join(repo, '.codewiki', '_native-state', 'state.json'), '{"stateVersion":1}\n')
    fs.writeFileSync(path.join(repo, '.codewiki', '_index.md'), '# index\n')
    fs.writeFileSync(path.join(repo, 'CodeWiki.md'), '# entry\n')
    fs.writeFileSync(path.join(repo, '.git', 'REBASE_HEAD'), 'deadbeef\n')

    const r1 = commitWikiArtifacts(repo, { jobId: 'job-art-1' })
    assert.equal(r1.committed, true, `应提交成功，实际：${JSON.stringify(r1)}`)
    assert.match(r1.message, /1 篇文章/)
    assert.match(r1.message, /job-art-1/)
    assert.ok(r1.files.includes('.codewiki/modules/alpha.md'))

    // 仅状态文件改动：articleCount = 0 → 「更新 wiki 状态」，不得写「N 篇文章」
    fs.writeFileSync(path.join(repo, '.codewiki', '_native-state', 'state.json'), '{"stateVersion":2}\n')
    const r2 = commitWikiArtifacts(repo, { jobId: 'job-art-2' })
    assert.equal(r2.committed, true)
    assert.match(r2.message, /更新 wiki 状态/)
    assert.doesNotMatch(r2.message, /篇文章/)

    // 真正的 rebase-merge 目录存在时必须拒绝
    fs.mkdirSync(path.join(repo, '.git', 'rebase-merge'), { recursive: true })
    fs.writeFileSync(path.join(repo, '.codewiki', 'modules', 'beta.md'), '# beta\n')
    const r3 = commitWikiArtifacts(repo, { jobId: 'job-art-3' })
    assert.equal(r3.committed, false)
    assert.match(r3.reason, /变基/)
  })

  await test('autoCommitWiki：主题分支提交并 --no-ff 合回原分支，按正式文章计篇数', () => {
    const repo = initRepo('autocommit-repo')
    fs.mkdirSync(path.join(repo, '.codewiki', 'modules'), { recursive: true })
    fs.writeFileSync(path.join(repo, '.codewiki', 'modules', 'one.md'), '# one\n')
    fs.writeFileSync(path.join(repo, '.codewiki', 'modules', 'two.md'), '# two\n')
    fs.writeFileSync(path.join(repo, '.codewiki', '_index.md'), '# idx\n')
    fs.writeFileSync(path.join(repo, 'CodeWiki.md'), '# cw\n')
    fs.writeFileSync(path.join(repo, '.git', 'REBASE_HEAD'), 'cafef00d\n')

    const r = autoCommitWiki(repo, { jobId: 'job-auto-9' })
    assert.equal(r.committed, true, JSON.stringify(r))
    assert.equal(r.mode, 'branch')
    assert.equal(r.branch, 'main')
    assert.match(r.message, /2 篇文章/)
    assert.equal(git(repo, 'branch', '--show-current'), 'main')
    assert.equal(git(repo, 'branch', '--list', 'codewiki/*'), '')
    const parents = git(repo, 'log', '-1', '--format=%P').split(/\s+/).filter(Boolean)
    assert.equal(parents.length, 2, 'merge --no-ff 应产生双父合并提交')
  })

  await test('buildStatePayload 默认不继承 previous.forceFullReason', () => {
    const p = buildStatePayload({ previous: { forceFullReason: '旧指令' }, engineVersion: '1.0' })
    assert.equal(p.forceFullReason, '')
  })

  // ── runNativeJob 场景 ────────────────────────────────────────────────────
  function setupIncrementalRepo(name, { entryText = '# CodeWiki\n' } = {}) {
    const repo = initRepo(name)
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
    fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'export const a = 1\n')
    git(repo, 'add', 'src/a.js')
    git(repo, 'commit', '-q', '-m', 'add src')
    const sha = git(repo, 'rev-parse', 'HEAD')
    fs.mkdirSync(path.join(repo, '.codewiki'), { recursive: true })
    fs.writeFileSync(path.join(repo, '.codewiki', '_meta.yaml'), `last_compiled_commit: ${sha}\n`)
    git(repo, 'add', '.codewiki/_meta.yaml')
    git(repo, 'commit', '-q', '-m', 'baseline meta')
    const head = git(repo, 'rev-parse', 'HEAD')

    const stateDirAbs = path.join(repo, NATIVE_STATE_DIR)
    const docsState = path.join(stateDirAbs, 'docs')
    fs.mkdirSync(path.join(docsState, 'temp', 'dependency_graphs'), { recursive: true })
    fs.writeFileSync(path.join(docsState, 'module_tree.json'), '{}')
    fs.writeFileSync(path.join(docsState, 'metadata.json'), '{"generation_info":{}}')
    fs.writeFileSync(
      path.join(docsState, 'temp', 'dependency_graphs', graphFileName(repo)),
      JSON.stringify({
        'src/a.js::a': {
          id: 'src/a.js::a', name: 'a', component_id: 'src/a.js::a', node_type: 'function', component_type: 'function',
          relative_path: 'src/a.js', file_path: path.join(repo, 'src', 'a.js'),
          source_code: 'export const a = 1', docstring: '', start_line: 1, end_line: 1, parameters: [], base_classes: null, depends_on: [],
        },
      }),
    )
    fs.writeFileSync(path.join(stateDirAbs, 'state.json'), JSON.stringify({
      stateVersion: 1,
      engineVersion: '1.0',
      forceFullReason: '',
      consumedRange: { baseCommit: sha, headCommit: sha },
      unconsumed: [],
    }))
    fs.writeFileSync(path.join(repo, 'CodeWiki.md'), entryText)
    // 已跟踪基线文件提交，确保工作区干净、pre-image 可比
    git(repo, 'add', '.codewiki')
    git(repo, 'add', '-f', 'CodeWiki.md')
    git(repo, 'commit', '-q', '-m', 'native baseline state')

    const docsDir = path.join(tmpRoot, `${name}-isolated-docs`)
    fs.mkdirSync(docsDir, { recursive: true })
    const changeSet = {
      ok: true, state: 'ok', headCommit: head,
      sourceChanges: ['src/a.js'], committed: [], staged: [], unstaged: [], untracked: [], deleted: [], renamed: [],
    }
    return { repo, docsDir, head, baseSha: sha, changeSet, graphRel: `temp/dependency_graphs/${graphFileName(repo)}` }
  }

  function makeDeps(env, overrides = {}) {
    const calls = { apply: [], engine: [] }
    const deps = {
      doctor: async () => ({ status: 'ok', current: { version: '1.0', fingerprint: 'fp', pythonVersion: '3.12' }, diffs: [] }),
      bridge: async () => ({
        url: 'http://127.0.0.1:1/v1', placeholderKey: 'k', port: 1,
        stats: () => ({ requests: 1, emptyResponses: 0 }), close: async () => {}, setStage: () => {},
      }),
      collectChangeSet: () => env.changeSet,
      snapshot: false,
      runEngine: async (opts) => {
        calls.engine.push(opts)
        return {
          outcome: 'done', updateOutcome: 'incremental',
          artifacts: { docsDir: env.docsDir },
          engine: { version: '1.0', deps: { ok: true, summary: '' } },
          failedCount: 0, keptCount: 0, removedCount: 0, unmappedCount: 0,
        }
      },
      gate: () => ({
        outcome: 'done', writable: true, canAdvanceBaseline: true,
        blockers: [], rendered: [], articles: [], defects: [],
      }),
      apply: async (args) => {
        calls.apply.push(args)
        return {
          outcome: 'done', applied: true,
          written: [
            '.codewiki/modules/a.md',
            '.codewiki/_index.md',
            '.codewiki/_native-state/state.json',
            '.codewiki/_meta.yaml',
            'CodeWiki.md',
          ],
          baseline: { advanced: args.advanceBaseline === true },
        }
      },
      ...overrides,
    }
    return { deps, calls }
  }

  await test('runNativeJob：完整 done 轮推进基线、写受管状态、人工维护入口 keep、writtenCount 只计正式文章', async () => {
    const env = setupIncrementalRepo('nr-full-ok', { entryText: '<!-- 人工维护：请勿覆盖 -->\n# 手写入口\n' })
    const { deps, calls } = makeDeps(env)
    const res = await runNativeJob({
      repoRoot: env.repo, scope: 'auto', docsDir: env.docsDir, requestId: 'req-ok', deps,
    })
    assert.equal(calls.engine[0]?.action, 'update', `应走增量 update，notes=${JSON.stringify(res.notes)}`)
    const a = calls.apply[0]
    assert.ok(a, `apply 应被调用: ${JSON.stringify(res)}`)
    assert.equal(a.advanceBaseline, true, `notes=${JSON.stringify(res.notes)} inc=${JSON.stringify(res.incremental)}`)
    assert.equal(a.entryMode, 'keep')
    assert.ok(a.pruneRoots.some((p) => p.replace(/\\/g, '/').endsWith(`${NATIVE_STATE_DIR}/docs`)))
    assert.ok(a.extraFiles.some((f) => f.rel.endsWith(`${NATIVE_STATE_DIR}/state.json`)))
    assert.equal(res.baselineEligible, true)
    assert.equal(res.writtenCount, 1, `writtenCount 只应计 1 篇正式文章，实际 ${res.writtenCount}`)
    assert.equal(res.baselineAdvanced, true)

    // 全量成功后 forceFullReason 保持空，下一轮仍可增量
    const payloadText = a.extraFiles.find((f) => f.rel.endsWith(`${NATIVE_STATE_DIR}/state.json`)).content
    assert.equal(JSON.parse(payloadText).forceFullReason, '')
  })

  await test('runNativeJob：普通已有 CodeWiki.md（无人工维护字样）同样保持 keep 不被覆盖', async () => {
    const env = setupIncrementalRepo('nr-plain-entry', { entryText: '# 我的项目文档入口\n\n手写的导航内容\n' })
    const { deps, calls } = makeDeps(env)
    await runNativeJob({
      repoRoot: env.repo, scope: 'auto', docsDir: env.docsDir, requestId: 'req-plain-entry', deps,
    })
    const a = calls.apply[0]
    assert.ok(a, 'apply 应被调用')
    assert.equal(a.entryMode, 'keep', `无标记的既有 CodeWiki.md 不得被覆盖，实际 entryMode=${a.entryMode}`)
  })

  await test('runNativeJob：partial / 未过门轮不改受管状态、不裁剪、不推进基线', async () => {
    const env = setupIncrementalRepo('nr-partial')
    const { deps, calls } = makeDeps(env, {
      gate: () => ({
        outcome: 'partial', writable: true, canAdvanceBaseline: false,
        blockers: [{ kind: 'quality-gate', detail: '模拟未过门' }], rendered: [], articles: [], defects: [],
      }),
    })
    await runNativeJob({ repoRoot: env.repo, scope: 'auto', docsDir: env.docsDir, requestId: 'req-partial', deps })
    const a = calls.apply[0]
    assert.equal(a.advanceBaseline, false)
    assert.deepEqual(a.pruneRoots, [])
    assert.ok(!a.extraFiles.some((f) => f.rel.startsWith(`${NATIVE_STATE_DIR}/`)), 'partial 轮不得写 _native-state')
  })

  await test('runNativeJob：done 但 capture 缺失硬依赖时不推进基线且不裁剪', async () => {
    const env = setupIncrementalRepo('nr-cap-missing')
    const { deps, calls } = makeDeps(env, {
      runEngine: async () => {
        // 模拟引擎没产出 metadata.json（水合进去的旧 metadata 也删掉，确保 capture 真的缺）
        fs.rmSync(path.join(env.docsDir, 'metadata.json'), { force: true })
        fs.mkdirSync(path.join(env.docsDir, 'temp', 'dependency_graphs'), { recursive: true })
        return {
          outcome: 'done', updateOutcome: 'incremental', artifacts: { docsDir: env.docsDir },
          engine: { version: '1.0', deps: { ok: true, summary: '' } },
        }
      },
    })
    // 在引擎执行前水合已完成，所以 runEngine 里删掉 metadata.json 正好模拟引擎漏产出
    const origRun = deps.runEngine
    deps.runEngine = async (opts) => {
      const r = await origRun(opts)
      fs.rmSync(path.join(env.docsDir, 'metadata.json'), { force: true })
      return r
    }
    await runNativeJob({ repoRoot: env.repo, scope: 'auto', docsDir: env.docsDir, requestId: 'req-capmiss', deps })
    const a = calls.apply[0]
    assert.equal(a.advanceBaseline, false)
    assert.deepEqual(a.pruneRoots, [])
    assert.ok(!a.extraFiles.some((f) => f.rel.startsWith(`${NATIVE_STATE_DIR}/`)))
  })

  await test('runNativeJob：noChangeDrift 写带 forceFullReason 的 state.json 且不裁剪旧状态，下一轮 isUpdateEligible 拒绝增量', async () => {
    const env = setupIncrementalRepo('nr-drift')
    const { deps, calls } = makeDeps(env, {
      runEngine: async (args) => {
        const outDir = args?.payload?.docsDir || env.docsDir
        const graphPath = path.join(outDir, env.graphRel)
        const g = JSON.parse(fs.readFileSync(graphPath, 'utf8'))
        // 污染场景：新图组件体已变成新代码（a=2），但引擎图 diff 却报 no_change
        g['src/a.js::a'].source_code = 'export const a = 2'
        fs.writeFileSync(graphPath, JSON.stringify(g), 'utf8')
        return {
          outcome: 'done', updateOutcome: 'no_change', artifacts: { docsDir: outDir },
          engine: { version: '1.0', deps: { ok: true, summary: '' } },
        }
      },
    })
    // 落地器真实写盘模拟：把 extraFiles 落到仓库，以验证下一轮 isUpdateEligible
    const innerApply = deps.apply
    deps.apply = async (args) => {
      for (const f of args.extraFiles) {
        const abs = path.join(env.repo, ...f.rel.split('/'))
        fs.mkdirSync(path.dirname(abs), { recursive: true })
        fs.writeFileSync(abs, f.content)
      }
      return innerApply(args)
    }

    const res = await runNativeJob({ repoRoot: env.repo, scope: 'auto', docsDir: env.docsDir, requestId: 'req-drift', deps })
    const a = calls.apply[0]
    assert.equal(a.advanceBaseline, false)
    assert.deepEqual(a.pruneRoots, [])
    const stateExtras = a.extraFiles.filter((f) => f.rel.startsWith(`${NATIVE_STATE_DIR}/`))
    assert.equal(stateExtras.length, 1, `漂移轮只应写 1 个 state.json，实际 ${stateExtras.map((f) => f.rel).join(',')}`)
    assert.ok(stateExtras[0].rel.endsWith(`${NATIVE_STATE_DIR}/state.json`))
    const parsed = JSON.parse(stateExtras[0].content)
    assert.ok(parsed.forceFullReason && parsed.forceFullReason.length > 0)
    assert.ok(res.blockers.some((b) => b.kind === 'incremental-fallback'), `应带 incremental-fallback blocker，实际 ${JSON.stringify(res.blockers)}`)

    const elig = isUpdateEligible({
      stateDir: NATIVE_STATE_DIR, repoRoot: env.repo, baseCommit: env.baseSha, engineVersion: '1.0',
    })
    assert.equal(elig.eligible, false)
    assert.match(elig.reason, /强制全量/)
  })

  await test('runNativeJob：idle 无变化轮不动状态、noChanges=true、不推进基线', async () => {
    const env = setupIncrementalRepo('nr-idle')
    env.changeSet.sourceChanges = []
    const { deps, calls } = makeDeps(env, {
      runEngine: async () => ({
        outcome: 'done', updateOutcome: 'no_change', artifacts: { docsDir: env.docsDir },
        engine: { version: '1.0', deps: { ok: true, summary: '' } },
      }),
    })
    await runNativeJob({ repoRoot: env.repo, scope: 'auto', docsDir: env.docsDir, requestId: 'req-idle', deps })
    const a = calls.apply[0]
    assert.equal(a.noChanges, true)
    assert.equal(a.advanceBaseline, false)
    assert.deepEqual(a.pruneRoots, [])
    assert.ok(!a.extraFiles.some((f) => f.rel.startsWith(`${NATIVE_STATE_DIR}/`)))
  })

  await test('runNativeJob：引擎报 no_change 但源文件仅非组件文本改动（import/注释）且新旧图一致时不误判漂移', async () => {
    const env = setupIncrementalRepo('nr-nochange-noncomponent')
    fs.writeFileSync(path.join(env.repo, 'src', 'a.js'), 'import x from "x"\nexport const a = 1 // comment changed\n')
    const { deps, calls } = makeDeps(env, {
      runEngine: async (args) => ({
        outcome: 'done', updateOutcome: 'no_change', artifacts: { docsDir: args?.payload?.docsDir || env.docsDir },
        engine: { version: '1.0', deps: { ok: true, summary: '' } },
      }),
    })
    // 引擎真实行为：diff_graphs 只比组件 body_hash/signature/edges，顶层 import/注释改动不报组件变化 → no_change，图保持基线内容
    const res = await runNativeJob({ repoRoot: env.repo, scope: 'auto', docsDir: env.docsDir, requestId: 'req-nochange-noncomp', deps })
    const a = calls.apply[0]
    assert.ok(a, 'apply 应被调用')
    assert.equal(res.outcome, 'done', `非组件文本改动的 no_change 不应降为 partial，实际 outcome=${res.outcome} blockers=${JSON.stringify(res.blockers)}`)
    assert.equal(a.advanceBaseline, true, '新旧依赖图组件一致时应正常推进基线，避免漏掉非组件变化')
    assert.ok(!res.blockers.some((b) => b.kind === 'incremental-fallback'), `不得误报 incremental-fallback：${JSON.stringify(res.blockers)}`)
  })

  await test('runNativeJob：增量水合恒 overwrite:true，覆盖 docsDir 内中断轮预污染的依赖图', async () => {
    const env = setupIncrementalRepo('nr-hydrate-overwrite')
    fs.mkdirSync(path.join(env.docsDir, 'temp', 'dependency_graphs'), { recursive: true })
    const graphRel = path.join('temp', 'dependency_graphs', graphFileName(env.repo))
    fs.writeFileSync(path.join(env.docsDir, graphRel), JSON.stringify({ nodes: { polluted: { relative_path: 'src/evil.js' } } }))
    const { deps, calls } = makeDeps(env, {
      runEngine: async (opts) => {
        calls.engine.push(opts)
        return {
          outcome: 'done', updateOutcome: 'incremental',
          artifacts: { docsDir: opts.payload?.docsDir ?? env.docsDir },
          engine: { version: '1.0', deps: { ok: true, summary: '' } },
          failedCount: 0, keptCount: 0, removedCount: 0, unmappedCount: 0,
        }
      },
    })
    const resHyd = await runNativeJob({ repoRoot: env.repo, scope: 'auto', docsDir: env.docsDir, requestId: 'req-hyd', resume: true, deps })
    assert.equal(resHyd.incremental?.resolution, 'update', JSON.stringify(resHyd.incremental))
    assert.equal(calls.engine[0]?.action, 'update', JSON.stringify(resHyd.incremental))
    const hydratedGraph = JSON.parse(fs.readFileSync(path.join(calls.engine[0].payload.docsDir, graphRel), 'utf8'))
    assert.equal(hydratedGraph['src/a.js::a']?.source_code, 'export const a = 1', `水合必须覆盖污染图，实际 ${JSON.stringify(hydratedGraph)}`)
    assert.equal(hydratedGraph.polluted, undefined)
  })

  console.log(`\nall ${passed} artifact/baseline tests passed`)
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 })
}
