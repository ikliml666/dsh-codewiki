import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { repairArticle } from '../lib/article-repair.js'
import { parseFrontmatter } from '../lib/article-contract.js'
import { auditExistingArticles, healExistingArticles, isArticleProductPath } from '../lib/engine/apply-plan.js'

let passed = 0
function test(name, fn) {
  fn()
  passed += 1
  console.log(`  ok - ${name}`)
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

console.log(`\n${passed} tests passed`)
