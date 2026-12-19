// 行为验证：CodeWiki 首次编译确认卡片 / 排除清单写入 / 模型在用户确认下取消排除。
// 运行：node tools/verify-confirm-ask.mjs
// 用真实的 bin/cw 在临时 git 仓库上跑 cw status / cw init；userQuestions 与 configEditor 用
// 测试替身（记录 ask 的 questions 与 agent + 把 edit 写回配置对象，模拟 volatile 热生效）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  splitExcludeList, matchingExcludeItems, addExcludeItem, removeExcludeItems,
  firstCompileQuestion, unexcludeQuestion, generateToolDefinition, updateToolDefinition, createDialogHelpers,
} from '../index.js'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const bin = path.join(repoRoot, 'bin', process.platform === 'win32' ? 'cw.exe' : 'cw')
assert.ok(fs.existsSync(bin), `cw binary missing: ${bin}`)

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-confirm-verify-'))
const repo = path.join(tmpRoot, 'demo-repo')
fs.mkdirSync(repo, { recursive: true })
fs.writeFileSync(path.join(repo, 'a.js'), ['export function add(a, b) {', '  return a + b', '}', 'export const VERSION = 1', ''].join('\n'))
const git = (args) => {
  const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true })
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`)
}
git(['init', '-q'])
git(['config', 'user.email', 'verify@example.test'])
git(['config', 'user.name', 'verify'])
git(['add', '.'])
git(['commit', '-qm', 'init'])
const initRes = spawnSync(bin, ['init'], { cwd: repo, encoding: 'utf8', windowsHide: true })
assert.equal(initRes.status, 0, `cw init failed: ${initRes.stderr}`)

let pass = 0
let fail = 0
function check(name, fn) {
  try { fn(); pass++; console.log(`  ok   ${name}`) } catch (err) { fail++; console.error(`FAIL   ${name}\n       ${err?.message ?? err}`) }
}
async function checkAsync(name, fn) {
  try { await fn(); pass++; console.log(`  ok   ${name}`) } catch (err) { fail++; console.error(`FAIL   ${name}\n       ${err?.message ?? err}`) }
}

function makeEnv({ excludePaths = '', answers = [], failAsk = false, noAsk = false, noEditor = false, noAgent = false, editThrows = false } = {}) {
  const cfg = { enabled: true, binaryPath: bin, excludePaths, articleLanguage: '中文' }
  const state = { askCalls: [], submits: [], edits: [], answers: [...answers], failAsk, editThrows }
  const schedState = { pendingConfirm: [], excludeVersion: 0 }
  const userQuestions = noAsk ? null : {
    async ask(request) {
      state.askCalls.push(request)
      if (failAsk) throw new Error('no user-questions answerer accepted the request')
      const q = request.questions[0]
      const next = state.answers.length ? state.answers.shift() : { id: q.id, selected: [] }
      return { answers: [next] }
    },
  }
  const configEditor = noEditor ? null : {
    async edit(entry, change) {
      state.edits.push({ entry })
      if (editThrows) throw new Error('Configuration for "codewiki" is overridden by a home patch or command-line overlay')
      const current = { ...cfg }
      const next = change(current)
      cfg.excludePaths = next.excludePaths ?? ''
    },
  }
  const ctx = {
    fiber: { entry: { id: 'codewiki' } },
    inject(names, cb) {
      if (names.includes('userQuestions') && userQuestions) cb({ userQuestions })
      if (names.includes('configEditor') && configEditor) cb({ configEditor })
    },
    get(name) { return name === 'userQuestions' ? userQuestions : name === 'configEditor' ? configEditor : null },
  }
  const helpers = createDialogHelpers(ctx, schedState)
  const svc = {
    findActive: () => null,
    submit: async (args) => { state.submits.push(args); return { job: { id: `job-${state.submits.length}`, stage: 'articles' } } },
  }
  const tool = generateToolDefinition(cfg, svc, helpers)
  const exec = noAgent ? {} : { agent: { id: 'agent-verify' }, signal: new AbortController().signal }
  return { cfg, state, schedState, tool, exec, svc, userQuestions, configEditor, ctx, helpers }
}

try {
  // ── 纯函数与问题结构 ─────────────────────────────────────────────────────
  check('排除清单按换行/分号/逗号分词', () => {
    assert.deepEqual(splitExcludeList('D:\\A\nD:\\B;D:\\C，D:\\D,D:\\E'), ['D:\\A', 'D:\\B', 'D:\\C', 'D:\\D', 'D:\\E'])
  })
  check('matchingExcludeItems 命中精确项与父目录项', () => {
    assert.deepEqual(matchingExcludeItems('D:\\Other\nD:\\Proj\nD:\\Proj\\sub', 'd:\\proj\\sub\\x'), ['D:\\Proj', 'D:\\Proj\\sub'])
  })
  check('addExcludeItem 去重且不重复加入被覆盖目录', () => {
    assert.deepEqual(addExcludeItem('D:\\Other', 'D:\\Proj'), ['D:\\Other', 'D:\\Proj'])
    assert.deepEqual(addExcludeItem('D:\\Proj', 'D:\\Proj\\sub'), ['D:\\Proj'])
  })
  check('removeExcludeItems 移除所有覆盖条目', () => {
    assert.deepEqual(removeExcludeItems('D:\\Proj\nD:\\Other\nD:\\Proj\\sub', 'D:\\Proj\\sub'), ['D:\\Other'])
  })
  check('首次确认卡片有两个标记选项', () => {
    const q = firstCompileQuestion('D:\\Proj\\demo')
    assert.equal(q.id, 'codewiki-first-compile')
    assert.deepEqual(q.options.map((o) => o.label), ['确认', '不编译（加入排除项）'])
  })
  check('取消排除卡片有三个标记选项且提示父目录项影响范围', () => {
    const q = unexcludeQuestion('D:\\Proj\\sub', ['D:\\Proj'])
    assert.equal(q.id, 'codewiki-unexclude')
    assert.deepEqual(q.options.map((o) => o.label), ['取消排除并编译', '仅取消排除', '保持排除'])
    assert.match(q.detail, /父目录排除项/)
  })

  // ── 首次编译确认卡片 ─────────────────────────────────────────────────────
  await checkAsync('首次编译：选「确认」→ 不再问第二次，提交全量任务', async () => {
    const env = makeEnv({ answers: [{ id: 'codewiki-first-compile', selected: ['确认'] }] })
    const r = await env.tool.execute({ cwd: repo, scope: 'auto' }, env.exec)
    assert.equal(env.state.askCalls.length, 1)
    assert.equal(env.state.askCalls[0].questions[0].id, 'codewiki-first-compile')
    assert.equal(env.state.askCalls[0].agent, env.exec.agent)
    assert.equal(r.submitted, true)
    assert.equal(r.jobId, 'job-1')
    assert.equal(env.state.submits.length, 1)
    assert.equal(env.state.submits[0].kind, 'full')
    assert.equal(env.state.submits[0].scope, 'full')
    assert.equal(env.cfg.excludePaths, '')
    assert.ok(r.notes.some((n) => n.includes('确认')))
  })
  await checkAsync('首次编译：选「不编译（加入排除项）」→ 写 excludePaths 并返回 excluded', async () => {
    const env = makeEnv({ answers: [{ id: 'codewiki-first-compile', selected: ['不编译（加入排除项）'] }] })
    env.schedState.pendingConfirm.push({ cwd: repo })
    const r = await env.tool.execute({ cwd: repo }, env.exec)
    assert.equal(env.state.askCalls.length, 1)
    assert.equal(r.state, 'excluded')
    assert.equal(r.submitted, false)
    assert.equal(env.state.submits.length, 0)
    assert.match(env.cfg.excludePaths, /demo-repo/)
    assert.equal(env.state.edits.length, 1)
    assert.equal(env.schedState.excludeVersion, 1)
    assert.equal(env.schedState.pendingConfirm.length, 0)
    const text = env.tool.output.render({}, r)[0].text
    assert.match(text, /不编译/)
    assert.match(text, /排除清单/)
  })
  await checkAsync('已排除仓库（未传 unexclude）：不提问、不编译、中性输出', async () => {
    const env = makeEnv({ excludePaths: repo })
    const r = await env.tool.execute({ cwd: repo }, env.exec)
    assert.equal(env.state.askCalls.length, 0)
    assert.equal(r.state, 'excluded')
    assert.deepEqual(r.notes, [])
    assert.equal(env.state.submits.length, 0)
    assert.equal(env.tool.output.render({}, r)[0].text, 'codewiki：本仓库无需处理，继续手头工作。')
  })
  await checkAsync('首次编译：模型传 scope=full 也不能绕过卡片（选确认才提交）', async () => {
    const env = makeEnv({ answers: [{ id: 'codewiki-first-compile', selected: ['确认'] }] })
    const r = await env.tool.execute({ cwd: repo, scope: 'full' }, env.exec)
    assert.equal(env.state.askCalls.length, 1)
    assert.equal(r.submitted, true)
    assert.equal(env.state.submits.length, 1)
    assert.equal(env.state.submits[0].kind, 'full')
  })
  await checkAsync('首次编译：模型传 scope=full 且卡片不可用 → 不提交', async () => {
    const env = makeEnv({ failAsk: true })
    const r = await env.tool.execute({ cwd: repo, scope: 'full' }, env.exec)
    assert.equal(env.state.askCalls.length, 1)
    assert.equal(r.submitted, false)
    assert.equal(env.state.submits.length, 0)
    assert.ok(r.notes.some((n) => n.includes('scope="full" 绕过')))
  })
  await checkAsync('首次编译：用户跳过 → 不提交并提示未确认', async () => {
    const env = makeEnv({ answers: [{ id: 'codewiki-first-compile', selected: [] }] })
    const r = await env.tool.execute({ cwd: repo }, env.exec)
    assert.equal(env.state.askCalls.length, 1)
    assert.equal(r.submitted, false)
    assert.equal(env.state.submits.length, 0)
    assert.ok(r.notes.some((n) => n.includes('未提交编译')))
  })
  await checkAsync('首次编译：自定义回答 → 回传补充内容且不提交', async () => {
    const env = makeEnv({ answers: [{ id: 'codewiki-first-compile', selected: [], custom: '再想想' }] })
    const r = await env.tool.execute({ cwd: repo }, env.exec)
    assert.equal(r.submitted, false)
    assert.ok(r.notes.some((n) => n.includes('用户补充回答：再想想')))
  })
  await checkAsync('首次编译：提问抛错 → 不提交并给出面板替代路径', async () => {
    const env = makeEnv({ failAsk: true })
    const r = await env.tool.execute({ cwd: repo }, env.exec)
    assert.equal(r.submitted, false)
    assert.equal(env.state.submits.length, 0)
    assert.ok(r.notes.some((n) => n.includes('无法弹出确认卡片')))
    assert.ok(r.notes.some((n) => n.includes('scope="full" 绕过')))
    assert.ok(r.notes.some((n) => n.includes('面板')))
  })
  await checkAsync('首次编译：无 userQuestions 服务 → 不提交并给出替代路径', async () => {
    const env = makeEnv({ noAsk: true })
    const r = await env.tool.execute({ cwd: repo }, env.exec)
    assert.equal(r.submitted, false)
    assert.equal(env.state.submits.length, 0)
    assert.ok(r.notes.some((n) => n.includes('userQuestions 服务不可用')))
  })
  await checkAsync('首次编译：无 agent（子代理/无会话）→ 不提问、不提交', async () => {
    const env = makeEnv({ noAgent: true, answers: [{ id: 'codewiki-first-compile', selected: ['确认'] }] })
    const r = await env.tool.execute({ cwd: repo }, env.exec)
    assert.equal(env.state.askCalls.length, 0)
    assert.equal(r.submitted, false)
    assert.ok(r.notes.some((n) => n.includes('没有可用的会话')))
  })
  await checkAsync('首次编译：configEditor 不可用 → 抛错且不提交、不写排除', async () => {
    const env = makeEnv({ noEditor: true, answers: [{ id: 'codewiki-first-compile', selected: ['不编译（加入排除项）'] }] })
    await assert.rejects(() => env.tool.execute({ cwd: repo }, env.exec), /无法将该仓库加入排除清单/)
    assert.equal(env.state.submits.length, 0)
    assert.equal(env.cfg.excludePaths, '')
  })

  // ── 模型在用户确认下取消排除 ─────────────────────────────────────────────
  await checkAsync('取消排除并编译：先弹用户确认，移除排除后不再问第二次并提交', async () => {
    const env = makeEnv({ excludePaths: `${repo}\nD:\\Other`, answers: [{ id: 'codewiki-unexclude', selected: ['取消排除并编译'] }] })
    const r = await env.tool.execute({ cwd: repo, unexclude: true }, env.exec)
    assert.equal(env.state.askCalls.length, 1)
    assert.equal(env.state.askCalls[0].questions[0].id, 'codewiki-unexclude')
    assert.deepEqual(env.state.askCalls[0].questions[0].options.map((o) => o.label), ['取消排除并编译', '仅取消排除', '保持排除'])
    assert.equal(env.cfg.excludePaths, 'D:\\Other')
    assert.equal(env.state.submits.length, 1)
    assert.equal(env.state.submits[0].kind, 'full')
    assert.equal(r.submitted, true)
    assert.ok(r.notes.some((n) => n.includes('已将该仓库从 CodeWiki 排除清单中移除')))
  })
  await checkAsync('仅取消排除：移除排除项但不提交编译', async () => {
    const env = makeEnv({ excludePaths: repo, answers: [{ id: 'codewiki-unexclude', selected: ['仅取消排除'] }] })
    const r = await env.tool.execute({ cwd: repo, unexclude: true }, env.exec)
    assert.equal(env.state.askCalls.length, 1)
    assert.equal(env.cfg.excludePaths, '')
    assert.equal(r.state, 'unexcluded')
    assert.equal(r.submitted, false)
    assert.equal(env.state.submits.length, 0)
    const text = env.tool.output.render({}, r)[0].text
    assert.match(text, /已将该仓库从 CodeWiki 排除清单中移除/)
  })
  await checkAsync('保持排除：不改配置、不提交，返回 user-visible 说明', async () => {
    const env = makeEnv({ excludePaths: repo, answers: [{ id: 'codewiki-unexclude', selected: ['保持排除'] }] })
    const r = await env.tool.execute({ cwd: repo, unexclude: true }, env.exec)
    assert.equal(env.cfg.excludePaths, repo)
    assert.equal(r.state, 'excluded')
    assert.equal(r.submitted, false)
    assert.equal(env.state.submits.length, 0)
    assert.ok(r.notes.some((n) => n.includes('保持排除')))
    assert.match(env.tool.output.render({}, r)[0].text, /保持排除/)
  })
  await checkAsync('取消排除：用户跳过 → 排除清单不变', async () => {
    const env = makeEnv({ excludePaths: repo, answers: [{ id: 'codewiki-unexclude', selected: [] }] })
    const r = await env.tool.execute({ cwd: repo, unexclude: true }, env.exec)
    assert.equal(env.cfg.excludePaths, repo)
    assert.equal(r.state, 'excluded')
    assert.ok(r.notes.some((n) => n.includes('跳过')))
  })
  await checkAsync('取消排除：提问失败 → 排除清单不变并提示手动取消', async () => {
    const env = makeEnv({ excludePaths: repo, failAsk: true })
    const r = await env.tool.execute({ cwd: repo, unexclude: true }, env.exec)
    assert.equal(env.cfg.excludePaths, repo)
    assert.equal(r.state, 'excluded')
    assert.ok(r.notes.some((n) => n.includes('无法向用户确认是否取消排除')))
    assert.ok(r.notes.some((n) => n.includes('手动「取消排除」')))
  })
  await checkAsync('取消排除：configEditor 抛错 → 抛出明确错误且不改配置', async () => {
    const env = makeEnv({ excludePaths: repo, editThrows: true, answers: [{ id: 'codewiki-unexclude', selected: ['仅取消排除'] }] })
    await assert.rejects(() => env.tool.execute({ cwd: repo, unexclude: true }, env.exec), /取消排除失败/)
    assert.equal(env.cfg.excludePaths, repo)
    assert.equal(env.state.submits.length, 0)
  })
  await checkAsync('父目录排除项：用户确认后移除覆盖条目不误删其它项', async () => {
    const env = makeEnv({ excludePaths: `${tmpRoot}\nD:\\Other`, answers: [{ id: 'codewiki-unexclude', selected: ['仅取消排除'] }] })
    const r = await env.tool.execute({ cwd: repo, unexclude: true }, env.exec)
    assert.match(env.state.askCalls[0].questions[0].detail, /父目录排除项/)
    assert.equal(env.cfg.excludePaths, 'D:\\Other')
    assert.equal(r.state, 'unexcluded')
  })
  await checkAsync('createDialogHelpers：无 inject 时用 ctx.get 兜底', async () => {
    const cfg = { enabled: true, binaryPath: bin, excludePaths: repo, articleLanguage: '中文' }
    let asked = 0
    const ctx = {
      fiber: { entry: { id: 'codewiki' } },
      get(name) {
        if (name === 'userQuestions') return { async ask() { asked++; return { answers: [{ id: 'codewiki-unexclude', selected: ['仅取消排除'] }] } } }
        if (name === 'configEditor') return { async edit(_e, change) { const next = change({ ...cfg }); cfg.excludePaths = next.excludePaths ?? '' } }
        return null
      },
    }
    const helpers = createDialogHelpers(ctx, { pendingConfirm: [], excludeVersion: 0 })
    const svc = { findActive: () => null, submit: async () => { throw new Error('should not submit') } }
    const tool = generateToolDefinition(cfg, svc, helpers)
    const r = await tool.execute({ cwd: repo, unexclude: true }, { agent: { id: 'a' } })
    assert.equal(asked, 1)
    assert.equal(r.state, 'unexcluded')
    assert.equal(cfg.excludePaths, '')
  })

  // ── codewiki_update 渲染 ─────────────────────────────────────────────────
  check('codewiki_update 渲染：excluded 带说明 / 无说明 / unexcluded', () => {
    const def = updateToolDefinition({}, { execute: async () => ({}) })
    assert.equal(def.output.render({}, { cwd: 'x', state: 'excluded', notes: [] })[0].text, 'codewiki：本仓库无需处理，继续手头工作。')
    assert.match(def.output.render({}, { cwd: 'x', state: 'excluded', notes: ['用户选择「不编译（加入排除项）」：已将该仓库加入 CodeWiki 排除清单'] })[0].text, /不编译/)
    assert.match(def.output.render({}, { cwd: 'x', state: 'unexcluded', notes: ['已将该仓库从 CodeWiki 排除清单中移除'] })[0].text, /移除/)
  })
  await checkAsync('codewiki_update：schema 暴露 unexclude，真实取消排除也先弹用户确认', async () => {
    const env = makeEnv({ excludePaths: repo, answers: [{ id: 'codewiki-unexclude', selected: ['仅取消排除'] }] })
    const def = updateToolDefinition(env.cfg, env.tool)
    assert.equal(def.parameters.properties.unexclude.type, 'boolean')
    const r = await def.execute({ cwd: repo, unexclude: true }, env.exec)
    assert.equal(env.state.askCalls.length, 1)
    assert.equal(env.state.askCalls[0].questions[0].id, 'codewiki-unexclude')
    assert.equal(env.cfg.excludePaths, '')
    assert.equal(r.state, 'unexcluded')
    assert.equal(env.state.submits.length, 0)
    assert.match(def.output.render({}, r)[0].text, /已将该仓库从 CodeWiki 排除清单中移除/)
  })
} finally {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* 清理失败不影响结论 */ }
}
console.log(`\n${pass} passed, ${fail} failed`)
if (fail > 0) process.exit(1)
