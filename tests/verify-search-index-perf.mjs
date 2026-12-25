// 存储与搜索热路径性能回归测试：
// 1) createJobsStore.loadIfChanged 磁盘签名未变时不重读/不返回共享引用，变更/损坏时正常重读；
// 2) WorkspaceIndex.reconcileNow 无变更时不递增 revision，变更时递增；
// 3) searchCjkLexical LIKE 预筛结果与全表 JS 打分逐项一致（含 %/_/\ 通配符、英文大小写、scope 过滤、超 400 token 回退），且 SQL 确实走预筛；
// 4) watchEventRelevant 对 .git/.codewiki/node_modules 事件不标脏，wiki 语料只认 CodeWiki.md 与可见文章。

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createJobsStore } from '../lib/job-store.js'
import { WorkspaceIndex } from '../lib/search/store.js'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dscw-search-perf-'))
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
  await test('loadIfChanged：未变化只 stat 不返回共享对象，外部写入/损坏时正确重读', () => {
    const file = path.join(tmpRoot, 'jobs-store.json')
    const store = createJobsStore({ file, instanceTag: 't' })
    const first = store.loadIfChanged()
    assert.equal(first.unchanged, false)
    assert.equal(first.state, 'missing')
    assert.equal(store.loadIfChanged().unchanged, true)

    store.save([{ id: 'j1', cwd: 'C:/a', stage: 'running' }])
    const afterSave = store.loadIfChanged()
    assert.equal(afterSave.unchanged, true)
    assert.equal(store.loadIfChanged().jobs, undefined, 'unchanged 分支不得返回共享 jobs 引用')

    // 外部写入不同内容（尺寸改变确保签名变化）
    fs.writeFileSync(file, JSON.stringify({ jobs: [{ id: 'j1', cwd: 'C:/a', stage: 'done' }, { id: 'j2', cwd: 'C:/b', stage: 'queued' }] }), 'utf8')
    const external = store.loadIfChanged()
    assert.equal(external.unchanged, false)
    assert.equal(external.jobs.length, 2)

    // 损坏文件触发 quarantine，随后 missing 也能再次检测
    fs.writeFileSync(file, '{broken json', 'utf8')
    const corrupt = store.loadIfChanged()
    assert.equal(corrupt.unchanged, false)
    assert.equal(corrupt.state, 'corrupt')
    assert.equal(corrupt.safe, false)

    // 主文件 missing 状态下外部新写 .corrupt 标记：签名必须变化，不得返回 unchanged:true/safe:true 绕过 fail-closed
    try { fs.unlinkSync(file) } catch {}
    try { fs.unlinkSync(`${file}.corrupt`) } catch {}
    const missing1 = store.loadIfChanged()
    assert.equal(missing1.state, 'missing')
    assert.equal(missing1.safe, true)
    assert.equal(store.loadIfChanged().unchanged, true)
    fs.writeFileSync(`${file}.corrupt`, JSON.stringify({ detail: 'external quarantine', at: new Date().toISOString() }), 'utf8')
    const afterMarker = store.loadIfChanged()
    assert.equal(afterMarker.unchanged, false, '新增 .corrupt 标记后 loadIfChanged 不得判 unchanged')
    assert.equal(afterMarker.safe, false, '.corrupt 标记存在时必须 fail-closed')
    const secondMarker = store.loadIfChanged()
    assert.equal(secondMarker.safe, false, 'corrupt 现场后续轮询也不得返回 safe:true')
    assert.notEqual(secondMarker.state, 'ok', 'corrupt 现场后续轮询 state 不得变成 ok')

    // 半截/损坏 .corrupt 标记文件存在 + 主文件缺失：也必须 fail-closed（不信任 JSON 完整才认标记）
    try { fs.unlinkSync(file) } catch {}
    fs.writeFileSync(`${file}.corrupt`, '{"quarantinedAt": "half-written', 'utf8')
    const halfMarker = store.loadIfChanged()
    assert.equal(halfMarker.state, 'corrupt')
    assert.equal(halfMarker.safe, false, '存在半截 .corrupt 标记文件时必须 fail-closed')
    fs.unlinkSync(`${file}.corrupt`)
  })

  await test('isDeadCompileTargetAsync：源码仅在 ≥3 层深层目录的仓库不被误判为空壳', async () => {
    const { isDeadCompileTargetAsync } = await import('../index.js')
    const deepRepo = path.join(tmpRoot, 'deep-repo')
    fs.mkdirSync(path.join(deepRepo, 'src', 'main', 'java'), { recursive: true })
    fs.writeFileSync(path.join(deepRepo, 'src', 'main', 'java', 'App.java'), 'public class App {}\n')
    const dead = await isDeadCompileTargetAsync(deepRepo)
    assert.equal(dead, false, 'src/main/java/App.java 存在时不得判为空壳')
    const emptyDir = path.join(tmpRoot, 'empty-repo')
    fs.mkdirSync(path.join(emptyDir, 'docs', 'deep'), { recursive: true })
    assert.equal(await isDeadCompileTargetAsync(emptyDir), true, '无源码目录应判为空壳')
  })

  const repo = path.join(tmpRoot, 'repo')
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'export function foo() { return 1 }\n// 增量编译缓存\n')
  fs.writeFileSync(path.join(repo, 'src', 'b.js'), '// 全量编译与增量编译\nexport const 编译 = "缓存"\n')
  fs.writeFileSync(path.join(repo, 'src', 'wild.txt'), '100%_覆盖率\\路径 编译\n第二行 全量\n')
  fs.writeFileSync(path.join(repo, 'src', 'case.txt'), 'Cache 与 CACHE 混排：增量CACHE编译\n')
  fs.writeFileSync(path.join(repo, 'src', 'other.txt'), '完全不相关的内容 unrelated\n')
  fs.writeFileSync(path.join(repo, 'src', 'turkish.txt'), '编译İ测试（İ toLowerCase 后为 i̇）\n')

  const cacheRoot = path.join(tmpRoot, 'cache')
  const idx = new WorkspaceIndex(repo, cacheRoot, 'code')
  try {
    const r1 = await idx.reconcileNow()
    assert.equal(r1.coverage, 'complete')
    const rev1 = idx.revision
    await idx.reconcileNow()
    assert.equal(idx.revision, rev1, '无文件变更时不应递增 revision')

    // 参考实现：原全表扫描 + JS includes 打分
    function referenceCjk(query, limit = 50, scope = null) {
      const tokens = []
      for (const match of String(query).matchAll(/[\p{Script=Han}]+|[A-Za-z0-9_$]+/gu)) {
        const value = match[0]
        if (!/\p{Script=Han}/u.test(value)) { tokens.push(value.toLowerCase()); continue }
        const chars = [...value]
        if (chars.length === 1) tokens.push(value)
        for (let i = 0; i < chars.length - 1; i++) tokens.push(chars[i] + chars[i + 1])
      }
      const unique = [...new Set(tokens)]
      const all = idx.db.prepare('SELECT path, content, content_hash AS contentHash FROM files').all()
      const hits = []
      for (const row of all) {
        if (scope?.path && !(row.path === scope.path || row.path.startsWith(scope.path + '/'))) continue
        let best = null
        const lines = row.content.split(/\r?\n/)
        for (let i = 0; i < lines.length; i++) {
          const lower = lines[i].toLowerCase()
          const matched = unique.filter(t => lower.includes(t)).length
          if (!matched) continue
          const score = matched / unique.length
          if (!best || score > best.score) best = { score, line: i + 1, snippet: lines[i].slice(0, 500), matched }
          if (best.score === 1) break
        }
        if (best) hits.push({ path: row.path, line: best.line, snippet: best.snippet, score: best.score })
      }
      return hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.line - b.line).slice(0, limit)
    }

    await test('searchCjkLexical：SQL 走 LIKE 预筛且与全表 JS 打分完全一致（含通配符/大小写/scope）', () => {
      const seenSql = []
      const origPrepare = idx.db.prepare.bind(idx.db)
      idx.db.prepare = (sql) => { seenSql.push(sql); return origPrepare(sql) }
      try {
        for (const q of ['增量编译缓存', '全量 编译', '100%_覆 盖率', 'cache 增量', '覆盖率\\路径', '编译İ']) {
          const got = idx.searchCjkLexical(q, 50, null).map(({ path, line, snippet, score }) => ({ path, line, snippet, score }))
          assert.deepEqual(got, referenceCjk(q), `query=${q}`)
        }
        const scoped = idx.searchCjkLexical('编译', 50, { active: true, path: 'src/b.js', include: '' })
          .map(({ path, line, snippet, score }) => ({ path, line, snippet, score }))
        assert.deepEqual(scoped, referenceCjk('编译', 50, { path: 'src/b.js' }))
      } finally {
        idx.db.prepare = origPrepare
      }
      assert.ok(seenSql.some(s => s.includes('LIKE ?') && s.includes('ESCAPE')), '中文查询必须走 SQL LIKE 预筛')
    })

    await test('searchCjkLexical：超 400 token 回退全表仍结果正确', () => {
      // 构造 >400 个不重复 bigram：用多组生僻汉字
      const block = '的一是不了在人有我他這個們中來上大為和國地到以說時要就出會可也你對生能而子那得於著下自之年過發後作裡用道行所然家種事成方多經麽去法學如都同現當沒動面起看定天分還進好小部其些主樣理心她本前開但因只從想實日軍者意無力它與長把機十民第公此已工使情明性知全三又關點正業外將兩高間由問很最重並物手戰向頭文體政美相見被利什二等產或新己制身果加西斯月話合回特代內信表化老給世位次度門任常先海通教兒原東聲提立及比員解水名真論處走義各入幾口認條平系氣題活爾更別打女變四神總何電數安少報才結反受目太量再感建務做接必場件計管期市直德資命山金指克許統區保至隊形社便空決治展馬科司五基眼書非則聽白卻界達光放強即像難且權思王象完設式色路記南品住告類求據程北邊死張該交規萬取拉格望覺術領共確傳師觀清今切院讓識候帶導爭運笑飛風步改收根幹造言聯持組每濟車親極林服快辦議往元英士證近失轉夫令準布始怎呢存未遠叫臺單影具羅字愛擊流備兵連調深商算質團集百需價花黨華城石級整府離況亞請技際約示復病息究線似官火斷精滿支視消越器容照須九增研寫稱企八功嗎包片史委乎查輕易早曾除農找裝廣顯吧阿李標談吃圖念六引歷首醫局突專費號盡另周較注語僅考落青隨選列武紅響雖推勢參希古眾構房半節土投某案黑維革劃敵陳律足態護七興派孩驗責營星夠章音跟志底站嚴巴例防族供效續施留講型料終答緊黃絕奇察母京段依批群項故按河米圍江織害鬥雙境客紀採舉殺攻父蘇密低朝友訴止細願千值仍男錢破網熱助倒育屬坐帝限船臉職速刻樂否剛威毛率普獨球般普怕彈校苦創假久錯承印晚蘭試股拿腦預誰益陽若哪微尼繼送急血驚傷素藥適波夜省初喜衛源食險待述陸習置居勞財環排福納歡雷警獲模充負雲停木遊龍樹疑層冷洲沖射略范竟句室異激漢村哈策演簡卡罪判擔州靜退既衣您宗積余痛檢差富靈協角占配征修皮揮勝降階審沈堅善媽劉讀啊超免壓銀買皇養伊懷執副亂抗犯追幫宣佛歲航優怪香著田鐵控稅左吴興哈'
      const query = block.slice(0, 450) + ' 增量编译'
      const got = idx.searchCjkLexical(query, 50, null).map(({ path, line, snippet, score }) => ({ path, line, snippet, score }))
      assert.deepEqual(got, referenceCjk(query))
    })

    await test('reconcileNow 文件内容变更后能检出（ctime/mtime/size 签名有效）', async () => {
      fs.appendFileSync(path.join(repo, 'src', 'other.txt'), '新增关键词：极光索引\n')
      await idx.reconcileNow()
      const hits = idx.searchCjkLexical('极光索引', 10, null)
      assert.equal(hits.length, 1)
      assert.equal(hits[0].path, 'src/other.txt')
    })
  } finally {
    idx.close()
  }

  await test('watchEventRelevant：code 语料过滤 .git/.codewiki/node_modules，wiki 语料只认可见文章', () => {
    const codeIdx = new WorkspaceIndex(repo, path.join(tmpRoot, 'cache-w-code'), 'code')
    const wikiIdx = new WorkspaceIndex(repo, path.join(tmpRoot, 'cache-w-wiki'), 'wiki')
    try {
      for (const f of ['.git/objects/ab/cdef', '.git/HEAD', '.codewiki/state.json', '.codewiki/_native-state/state.json', 'node_modules/pkg/index.js']) {
        assert.equal(codeIdx.watchEventRelevant(f), false, `code 不应关心 ${f}`)
      }
      for (const f of ['src/a.js', 'package.json', '.gitignore', null, undefined, '']) {
        assert.equal(codeIdx.watchEventRelevant(f), true, `code 应关心 ${String(f)}`)
      }
      assert.equal(wikiIdx.watchEventRelevant('CodeWiki.md'), true)
      assert.equal(wikiIdx.watchEventRelevant('.codewiki/modules/a.md'), true)
      assert.equal(wikiIdx.watchEventRelevant('.codewiki/modules'), true, '模块目录改名/删除事件应触发 wiki 对账')
      assert.equal(wikiIdx.watchEventRelevant('.codewiki/_index.md'), false)
      assert.equal(wikiIdx.watchEventRelevant('.codewiki/_native-state/state.json'), false)
      assert.equal(wikiIdx.watchEventRelevant('.codewiki/_native-state/docs/a.md'), false)
      assert.equal(wikiIdx.watchEventRelevant('.git/HEAD'), false)
      assert.equal(wikiIdx.watchEventRelevant('src/a.js'), false)
      assert.equal(wikiIdx.watchEventRelevant(null), true)
    } finally {
      codeIdx.close()
      wikiIdx.close()
    }
  })

  console.log(`\nall ${passed} search/store perf tests passed`)
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 })
}
