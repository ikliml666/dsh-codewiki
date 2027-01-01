import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { repairArticle } from '../lib/article-repair.js'
import { parseFrontmatter } from '../lib/article-contract.js'
import YAML from 'yaml'
import { auditExistingArticles, healExistingArticles, isArticleProductPath } from '../lib/engine/apply-plan.js'

let passed = 0
const queue = []
function test(name, fn) {
  queue.push([name, fn])
}
async function runAll() {
  for (const [name, fn] of queue) {
    await fn()
    passed += 1
    console.log(`  ok - ${name}`)
  }
  }

const realNoFm = [
  '# 变更采集与增量凭据',
  '',
  '`engine_change_tracking` 是核心模块，负责采集变更。',
  '',
  '---',
  '',
  '## 1. 设计动机',
  '',
  '旧版只执行 `git diff`。',
  '',
  '1. 修改完代码但未提交',
  '',
  '---',
  '',
  '## 2. 核心 API',
  '',
  '正文继续。',
].join('\n')

test('repairArticle: 纯正文含水平分隔线 --- 时补完整闭合 frontmatter，不把正文吞进 YAML', () => {
  const rel = 'modules/engine/engine_change_tracking.md'
  const out = repairArticle(realNoFm, rel)
  assert.equal(out.action, 'repair')
  const fm = parseFrontmatter(out.text)
  assert.ok(fm.fields && fm.closed, `修复结果必须有闭合 frontmatter，实际开头：\n${out.text.slice(0, 200)}`)
  assert.equal(fm.fields.title, '变更采集与增量凭据')
  assert.ok(out.text.includes('# 变更采集与增量凭据'), '一级标题必须保留在正文中')
  assert.ok(out.text.includes('## 1. 设计动机'), '正文标题必须保留在正文中')
  assert.ok(out.text.includes('## 2. 核心 API'), '后半部分正文不能被丢弃')
  assert.ok(out.text.includes('旧版只执行 `git diff`。'), '正文内容不能混入 frontmatter 或被丢弃')
})

test('repairArticle: 文首前言 + 合法 frontmatter 仍正确剥前言', () => {
  const src = [
    '以下是基于当前源码重写的文章。',
    '',
    '---',
    'title: 引擎核心',
    'type: module',
    'source_files: []',
    '---',
    '',
    '# 引擎核心',
    '',
    '正文内容。',
  ].join('\n')
  const out = repairArticle(src, 'modules/engine.md')
  assert.equal(out.action, 'repair')
  const fm = parseFrontmatter(out.text)
  assert.ok(fm.fields && fm.closed)
  assert.equal(fm.fields.title, '引擎核心')
  assert.ok(!out.text.includes('以下是基于'), '前言必须被剥掉')
})

test('auditExistingArticles / healExistingArticles / isArticleProductPath 忽略 .codewiki/temp 下的断点与引擎临时文件', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-audit-temp-'))
  try {
    const tempRel = '.codewiki/temp/dsh-leaf-checkpoint/base/engine_change_tracking.md'
    const abs = path.join(root, ...tempRel.split('/'))
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, realNoFm)
    const modAbs = path.join(root, '.codewiki', 'modules', 'ok.md')
    fs.mkdirSync(path.dirname(modAbs), { recursive: true })
    fs.writeFileSync(modAbs, '---\ntitle: OK\ntype: module\nsource_files: []\ntags: []\n---\n\n# OK\n\n正文。\n')

    assert.equal(isArticleProductPath(tempRel), false)
    assert.equal(auditExistingArticles(root).length, 0)
    const heal = healExistingArticles(root)
    assert.equal(heal.repairs.length, 0)
    assert.equal(heal.drops.length, 0)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('repairArticle: 前言 + 含块标量(# 缩进行)的合法 frontmatter 正常剥前言，不误删页', () => {
  const src = [
    '以下是基于当前源码重写的文章。',
    '',
    '---',
    'title: 引擎核心',
    'type: module',
    'description: |',
    '  # 核心说明',
    '  这是多行描述。',
    'source_files:',
    ...Array.from({ length: 90 }, (_, i) => `  - src/file_${i}.js`),
    'tags: []',
    '---',
    '',
    '# 引擎核心',
    '',
    '正文内容，绝不应当被当成泄漏丢弃。',
  ].join('\n')
  const out = repairArticle(src, 'modules/engine.md')
  assert.equal(out.action, 'repair')
  const fm = parseFrontmatter(out.text)
  assert.ok(fm.closed && fm.fields)
  assert.equal(fm.fields.title, '引擎核心')
  assert.equal(out.text.includes('以下是基于'), false)
  assert.equal(out.text.includes('正文内容，绝不应当被当成泄漏丢弃。'), true)
})

test('repairArticle: 正文中间两条 --- 夹着 Note:/Retry: 不得当 frontmatter 剥掉前文标题', () => {
  const src = [
    '# 变更采集与增量凭据',
    '',
    '本文介绍核心机制。',
    '',
    '---',
    '',
    'Note: default timeout is 30s',
    'Retry: max 3 times',
    '',
    '---',
    '',
    '## 1. 设计动机',
    '',
    '这里是关键设计细节。',
  ].join('\n')
  const out = repairArticle(src, 'modules/x.md')
  assert.notEqual(out.action, 'drop')
  assert.ok(out.text.includes('# 变更采集与增量凭据'), '标题不能被删')
  assert.ok(out.text.includes('本文介绍核心机制。'), '开头介绍不能被删')
  assert.ok(out.text.includes('这里是关键设计细节。'), '后文不能被删')
})

test('repairArticle: 未闭合引号或括号的前言后伪 frontmatter 不得直接剥前言产出坏 YAML', () => {
  for (const fmBody of ['title: "unclosed\n  sub: value', 'title: [unclosed\n  sub: x', 'title: hello\n  world: x']) {
    const src = ['前言一句话。', '', '---', fmBody, '---', '', '# 正文', '', '正文内容。'].join('\n')
    const out = repairArticle(src, 'modules/x.md')
    if (out.action === 'repair') {
      const fm = parseFrontmatter(out.text)
      assert.ok(!out.text.startsWith('---\ntitle: "unclosed\n  sub: value\n---\n# 正文') || fm.closed)
      assert.ok(out.text.includes('# 正文') || fm.body.includes('正文内容'), '正文内容不得丢失')
      // 剥前言分支产出的 frontmatter 必须是合法可解析且不含未闭合引号/括号
      const rawFm = out.text.split('\n---\n')[0].slice(4)
      for (const l of rawFm.split('\n')) {
        const m = l.match(/^[^:]+\s*:\s*(.*)$/)
        if (!m) continue
        const v = m[1].trim()
        if (v.startsWith('"')) assert.ok(v.endsWith('"') && v.length >= 2, `未闭合双引号被剥进 frontmatter: ${l}`)
        if (v.startsWith('[')) assert.ok(v.endsWith(']'), `未闭合方括号被剥进 frontmatter: ${l}`)
      }
    }
  }
})

test('auditExistingArticles 仍体检 modules/_draft.md，只排除 temp/ 与根级 _ 文件', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-audit-draft-'))
  try {
    const p = path.join(root, '.codewiki', 'modules', '_draft.md')
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, '# 无 frontmatter 草稿\n\n正文。\n')
    const found = auditExistingArticles(root)
    assert.equal(found.length, 1)
    assert.equal(found[0].rel, '.codewiki/modules/_draft.md')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

function assertNoBadYamlRepair(src, rel = 'modules/x.md') {
  const out = repairArticle(src, rel)
  if (out.action === 'repair') {
    // 用 node 调 python yaml.safe_load 验证任何以 --- 开头的 repair 结果必须是合法 YAML
    const { execFileSync } = require('node:child_process')
  }
}

test('repairArticle: 复杂坏 YAML（流式未闭合引号/括号、错位）绝不剥进 frontmatter 产出', async () => {
  const { execFileSync } = await import('node:child_process')
  const checkYaml = (text) => {
    const first = text.indexOf('\n---\n')
    if (!text.startsWith('---\n') || first < 0) return true
    const fmRaw = text.slice(4, first)
    try {
      execFileSync('./.probe-fsoft/venv/Scripts/python.exe', ['-c', 'import sys,yaml; yaml.safe_load(sys.stdin.read())'], { input: fmRaw, stdio: ['pipe', 'pipe', 'pipe'] })
      return true
    } catch {
      return false
    }
  }
  const badCases = [
    '前言一句话。\n\n---\ntags: ["unclosed]\ntitle: ok\n---\n\n# 正文\n正文内容。',
    '前言一句话。\n\n---\ntitle: \'a\' \'b\'\n---\n\n# 正文\n正文内容。',
    '前言一句话。\n\n---\nmeta: {a: [1, 2}\ntitle: ok\n---\n\n# 正文\n正文内容。',
    '---\ntitle: "unclosed\ntype: module\n\n# 正文\n\n正文内容。',
    '前言一句话。\n\n---\ntitle: ok\ntags: [a # 注释\n---\n\n# 正文\n正文内容。',
    '---\ntitle: a: b\ntype: module\n---\n\n# 正文\n正文',
    '---\ntitle: "a": b\ntype: module\n---\n\n# 正文\n正文',
    '---\ntitle: @bad\ntype: module\n---\n\n# 正文\n正文',
    '---\ntitle: `bad`\ntype: module\n---\n\n# 正文\n正文',
    '---\ntitle: *bad\ntype: module\n---\n\n# 正文\n正文',
  ]
  for (const src of badCases) {
    const out = repairArticle(src, 'modules/x.md')
    assert.notEqual(out.action, 'drop')
    if (out.action === 'repair') {
      assert.ok(checkYaml(out.text), `修复结果 frontmatter 不合法 YAML：\n${out.text.slice(0, 200)}`)
      assert.ok(out.text.includes('正文'), '正文不能丢')
    } else {
      assert.ok(out.text.includes('正文'))
    }
  }
})

test('repairArticle: 无 # 标题的导语 + 正文 Note:/Retry: 区间，导语保留且不被吞进 frontmatter', () => {
  const src = '本文介绍变更采集机制。\n\n---\n\nNote: default timeout is 30s\nRetry: max 3 times\n\n---\n\n## 1. 设计动机\n正文'
  const out = repairArticle(src, 'modules/x.md')
  assert.notEqual(out.action, 'drop')
  assert.ok(out.text.includes('本文介绍变更采集机制。'), '导语不能丢')
  assert.ok(out.text.includes('Note: default timeout is 30s'), '正文 Note 必须保留在正文而非 frontmatter')
  assert.ok(out.text.includes('## 1. 设计动机'))
})


test('repairArticle: 块标量内含缩进的 --- 行不被当作 frontmatter 闭合，正文不串第二段 YAML', () => {
  const src = '---\ntitle: |\n  第一行\n  ---\n  第二行\ntype: module\nsource_files: []\ntags: []\n---\n\n# 正文\n正文内容'
  const out = repairArticle(src, 'modules/x.md')
  assert.notEqual(out.action, 'drop')
  assert.ok(out.text.includes('  第二行') || out.text.includes('第二行'))
  assert.equal(out.text.split('\n').filter((l) => l === '  第二行').length, 1)
  assert.equal(out.text.includes('type: module\n---\n\n  第二行'), false)
})

test('repairArticle: 非标准目录 rel 遇坏 YAML 也不得原样保留坏 frontmatter', () => {
  const out = repairArticle('---\ntitle: a: b\n---\n\n# 正文\n正文', 'root-x.md')
  const lines = out.text.split('\n')
  if (lines[0].trim() === '---') {
    const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---')
    assert.ok(end > 0)
    const obj = YAML.parse(lines.slice(1, end).join('\n'))
    assert.ok(obj && typeof obj === 'object')
    assert.ok(!('title' in obj) || typeof obj.title !== 'string' || !obj.title.includes(': b'))
  }
  assert.ok(out.text.includes('# 正文') && out.text.includes('正文'))
})

await runAll()

