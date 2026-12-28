import test from 'node:test'
import assert from 'node:assert/strict'
import {
  Bm25Index,
  PROBE_BACKGROUND_DF_RATIO,
  PROBE_BACKGROUND_MIN_DOCS,
  PROBE_MIN_SCORE,
  probeCoverageNeed,
  probeHitAccepted
} from '../src/index/bm25.ts'
import { filterStopTerms, isStopTerm } from '../src/index/stopwords.ts'

test('stopword filter covers single terms, Han stop bigrams and keeps content words', () => {
  for (const term of ['的', '了', '在', 'the', 'and', 'of', 'this']) {
    assert.equal(isStopTerm(term), true, `stop term ${term}`)
  }
  for (const term of ['在的', '的是', '了吗', '的了', '了的', '的呢', '和的', '了在']) {
    assert.equal(isStopTerm(term), true, `stop bigram ${term}`)
  }
  for (const term of [
    '存在', '知识库', '测试', '随机', 'alpha', '', '知识的',
    '地下', '地上', '上下', '得到', '中等', '上等', '对等', '不等'
  ]) {
    assert.equal(isStopTerm(term), false, `content term ${term}`)
  }
  assert.deepEqual(filterStopTerms(['在的', '的是', '了吗']), [])
  assert.deepEqual(
    filterStopTerms(['的', '在的', '存在', '知识库', 'the', 'alpha', '了吗', '']),
    ['存在', '知识库', 'alpha', '']
  )
})

test('地下 is a real word and probes a corpus about underground pipes', () => {
  const index = new Bm25Index()
  index.addMany([
    { id: 'pipe', docId: 'dpipe', text: '城市地下管道需要定期维护和检查' },
    { id: 'garden', docId: 'dgarden', text: '公园花园每周修剪草坪和浇水' }
  ])
  const plan = index.planProbe('地下')
  assert.equal(plan.lowSignal, false)
  assert.equal(plan.terms.includes('地下'), true)
  assert.equal(plan.effectiveTerms.includes('地下'), true)
  const result = index.probe('地下')
  assert.equal(result.matched, true)
  assert.equal(result.reason, undefined)
  assert.ok(result.score >= PROBE_MIN_SCORE)
})

test('non-stop full Chinese words stay effective in a probe plan', () => {
  const index = new Bm25Index()
  index.add({ id: 'kb', docId: 'dkb', text: '知识库存在重要资料' })
  const plan = index.planProbe('知识库 存在')
  assert.equal(plan.effectiveTerms.includes('存在'), true)
  assert.equal(plan.effectiveTerms.includes('知识'), true)
  assert.equal(plan.effectiveTerms.includes('库'), true)
  assert.equal(plan.effectiveTerms.includes('识库'), true)
  assert.equal(plan.lowSignal, false)
  const result = index.probe('知识库 存在')
  assert.equal(result.matched, true)
  assert.ok(result.matchedTerms >= 3)
  assert.equal(result.terms.includes('存在'), true)
})

test('all-stopword queries are low signal', () => {
  const index = new Bm25Index()
  index.add({ id: 'a', docId: 'da', text: '知识库的检索能力很好' })
  for (const query of ['的了吗', 'the and of']) {
    const plan = index.planProbe(query)
    assert.equal(plan.empty, false)
    assert.equal(plan.lowSignal, true)
    assert.ok(plan.terms.length > 0)
    assert.equal(plan.effectiveTerms.length, 0)
    const result = index.probe(query)
    assert.equal(result.matched, false)
    assert.equal(result.reason, 'low_signal_query')
    assert.equal(result.matchedTerms, 0)
    assert.equal(result.hitCount, 0)
    assert.ok(result.terms.length > 0)
    assert.deepEqual(index.probeSearch(query).hits, [])
  }
})

test('high-DF background terms are excluded from effective terms and matchedTerms', () => {
  const index = new Bm25Index()
  for (let i = 0; i < 24; i += 1) {
    const extra = []
    if (i <= 3) extra.push('needle')
    if (i === 0 || (i >= 4 && i <= 6)) extra.push('haystack')
    index.add({
      id: `doc-${i}`,
      docId: `kid-${i}`,
      text: ['shared', 'common', `filler${i}`, 'body', ...extra].join(' ')
    })
  }

  const { plan, hits } = index.probeSearch('shared needle haystack')
  assert.deepEqual(plan.terms, ['shared', 'needle', 'haystack'])
  assert.deepEqual(plan.backgroundTerms, ['shared'])
  assert.deepEqual(plan.effectiveTerms, ['needle', 'haystack'])
  assert.equal(plan.coverageNeed, 2)
  assert.equal(plan.lowSignal, false)
  assert.equal(plan.strongSingle, false)

  assert.equal(hits.length, 1)
  assert.equal(hits[0].id, 'doc-0')
  assert.equal(hits[0].matchedTerms, 2)
  // Score uses effective terms only, so the background term adds nothing.
  assert.equal(hits[0].score, index.search('needle haystack')[0].score)

  const result = index.probe('shared needle haystack')
  assert.equal(result.matched, true)
  assert.equal(result.matchedTerms, 2)
  assert.equal(result.hitCount, 1)
})

test('all-background content query falls back to background terms instead of low signal', () => {
  const index = new Bm25Index()
  for (let i = 0; i < 24; i += 1) {
    // 10/24 docs share every term of 知识库: all high-DF, none corpus-wide.
    const text = i < 10 ? `知识库 file${i}` : `other${i} notes`
    index.add({ id: `bg-${i}`, docId: `dbg-${i}`, text })
  }

  const plan = index.planProbe('知识库')
  assert.deepEqual(plan.backgroundTerms, ['知识', '库', '识库'])
  assert.deepEqual(plan.effectiveTerms, plan.backgroundTerms)
  assert.equal(plan.lowSignal, false)
  assert.equal(plan.coverageNeed, 2)
  assert.equal(plan.strongSingle, false)

  const { hits } = index.probeSearch('知识库')
  assert.equal(hits.length, 8)
  assert.equal(hits[0].id, 'bg-0')
  assert.equal(hits[0].matchedTerms, 3)

  const result = index.probe('知识库')
  assert.equal(result.matched, true)
  assert.equal(result.matchedTerms, 3)
  assert.equal(result.hitCount, 8)
  assert.equal(result.reason, undefined)

  // Pure stopword queries remain low signal.
  const stopPlan = index.planProbe('的了在')
  assert.equal(stopPlan.lowSignal, true)
  assert.deepEqual(stopPlan.effectiveTerms, [])
  assert.equal(index.probe('的了在').reason, 'low_signal_query')
})

test('background threshold respects minimum docs and strict df ratio', () => {
  assert.equal(PROBE_BACKGROUND_MIN_DOCS, 20)
  assert.equal(PROBE_BACKGROUND_DF_RATIO, 0.35)

  const small = new Bm25Index()
  for (let i = 0; i < 19; i += 1) small.add({ id: `s${i}`, docId: `ds${i}`, text: 'ubiquitous marker' })
  const smallPlan = small.planProbe('ubiquitous marker')
  assert.deepEqual(smallPlan.backgroundTerms, [])
  assert.deepEqual(smallPlan.effectiveTerms, ['ubiquitous', 'marker'])

  const large = new Bm25Index()
  for (let i = 0; i < 20; i += 1) {
    large.add({ id: `l${i}`, docId: `dl${i}`, text: i < 7 ? 'ubiquitous marker' : 'ubiquitous other' })
  }
  // marker df=7/20 = 0.35 exactly, not strictly above the ratio: stays effective.
  const largePlan = large.planProbe('ubiquitous marker')
  assert.deepEqual(largePlan.backgroundTerms, ['ubiquitous'])
  assert.deepEqual(largePlan.effectiveTerms, ['marker'])
})

test('random query against a realistic Chinese corpus does not match', () => {
  const index = new Bm25Index()
  const corpus = [
    '图书馆每周开放七天，读者可以借阅三本纸质图书。',
    '春季气温回升，公园里的花朵陆续绽放，适合散步。',
    '夏季雷雨频繁，出门记得携带雨伞并注意路面积水。',
    '秋季空气干燥，早晚温差较大，请及时添衣保暖。',
    '冬季北方降雪，道路湿滑，公共交通可能延迟。',
    '每天饮用适量清水，有助于维持身体正常代谢。',
    '新鲜蔬菜富含纤维，搭配全谷物更有利于健康饮食。',
    '长途旅行前应检查证件、车票与住宿预订信息。',
    '周末整理房间，把旧衣物分类捐赠给公益机构。',
    '学习新技能需要持续练习，并定期回顾笔记内容。',
    '团队协作时明确分工，可以减少重复劳动与沟通误差。',
    '写作前先列出提纲，再逐步补充论据与示例细节。',
    '清晨慢跑三十分钟，能够提升心肺功能与精神状态。',
    '烘焙面包需要控制发酵温度，并留意烤箱的实际湿度。',
    '咖啡豆研磨后应尽快冲泡，避免香气过快散失。',
    '山区徒步要携带地图、指南针和充足饮用水。',
    '城市公园设有慢跑道、儿童乐园和露天剧场。',
    '摄影时利用自然光，能让画面呈现柔和的层次。',
    '整理照片备份到移动硬盘，避免设备损坏造成损失。',
    '园艺浇水宜在傍晚进行，减少水分蒸发浪费。',
    '传统木工讲究榫卯结构，不用铁钉也能稳固连接。',
    '陶瓷烧制过程中，窑温变化会直接影响釉面颜色。',
    '音乐会前熟悉曲目背景，有助于理解演奏的起伏。',
    '博物馆展品说明牌通常标注年代、材质与出土地点。'
  ]
  index.addMany(corpus.map((text, i) => ({ id: `zh-${i}`, docId: `dk-${i}`, text })))

  const query = '绝对不存在的随机测试词xyz'
  const plan = index.planProbe(query)
  assert.equal(plan.terms.includes('的'), true)
  assert.equal(plan.effectiveTerms.includes('的'), false)
  assert.equal(plan.effectiveTerms.includes('测试'), true)
  assert.equal(plan.empty, false)
  assert.equal(plan.lowSignal, false)

  const result = index.probe(query)
  assert.equal(result.matched, false)
  assert.equal(result.matchedTerms, 0)
  assert.equal(result.hitCount, 0)
  assert.equal(result.reason, undefined)
})

test('coverage need scales dynamically for three or more effective terms', () => {
  assert.equal(probeCoverageNeed(0), 1)
  assert.equal(probeCoverageNeed(1), 1)
  assert.equal(probeCoverageNeed(2), 2)
  assert.equal(probeCoverageNeed(3), 2)
  assert.equal(probeCoverageNeed(5), 2)
  assert.equal(probeCoverageNeed(7), 3)
  assert.equal(probeCoverageNeed(8), 4)
  assert.equal(probeCoverageNeed(10), 4)

  const three = new Bm25Index()
  three.addMany([
    { id: 'one-term', docId: 'd1', text: 'red' },
    { id: 'two-terms', docId: 'd2', text: 'red green' }
  ])
  const plan3 = three.planProbe('red green blue')
  assert.equal(plan3.effectiveTerms.length, 3)
  assert.equal(plan3.coverageNeed, 2)
  assert.deepEqual(three.probeSearch('red green blue').hits.map((hit) => hit.id), ['two-terms'])
  const result3 = three.probe('red green blue')
  assert.equal(result3.matched, true)
  assert.equal(result3.matchedTerms, 2)
  assert.equal(result3.hitCount, 1)

  const eight = new Bm25Index()
  const terms = ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8']
  eight.addMany([
    { id: 'three', docId: 'd3', text: terms.slice(0, 3).join(' ') },
    { id: 'four', docId: 'd4', text: terms.slice(0, 4).join(' ') }
  ])
  const query = terms.join(' ')
  const plan8 = eight.planProbe(query)
  assert.equal(plan8.effectiveTerms.length, 8)
  assert.equal(plan8.coverageNeed, 4)
  const result8 = eight.probe(query)
  assert.equal(result8.matched, true)
  assert.equal(result8.matchedTerms, 4)
  assert.equal(result8.hitCount, 1)
})

test('M=2 allows one matched rare term only when strongSingle is set', () => {
  const index = new Bm25Index()
  for (let i = 0; i < 24; i += 1) {
    const extra = i === 0 || i === 1 ? ' needlerare' : i >= 2 && i <= 6 ? ' otherterm' : ''
    index.add({ id: `n${i}`, docId: `dn${i}`, text: `alpha beta gamma delta${extra}` })
  }

  const rarePlan = index.planProbe('needlerare otherterm')
  assert.equal(rarePlan.effectiveTerms.length, 2)
  assert.equal(rarePlan.strongSingle, true)
  const rareSearch = index.probeSearch('needlerare otherterm')
  assert.deepEqual(rareSearch.hits.map((hit) => hit.id), ['n0', 'n1'])
  assert.deepEqual(rareSearch.hits.map((hit) => hit.matchedRare), [true, true])
  const rareResult = index.probe('needlerare otherterm')
  assert.equal(rareResult.matched, true)
  assert.equal(rareResult.matchedTerms, 1)
  assert.ok(rareResult.score >= PROBE_MIN_SCORE * 2)
  assert.equal(rareResult.hitCount, 2)

  const nonRare = new Bm25Index()
  for (let i = 0; i < 24; i += 1) {
    const text = i < 5 ? 'topic filler common' : i < 10 ? 'subject filler common' : 'filler common'
    nonRare.add({ id: `p${i}`, docId: `dp${i}`, text })
  }
  const nonRarePlan = nonRare.planProbe('topic subject')
  assert.equal(nonRarePlan.effectiveTerms.length, 2)
  assert.equal(nonRarePlan.strongSingle, false)
  assert.deepEqual(nonRare.probeSearch('topic subject').hits, [])
  const nonRareResult = nonRare.probe('topic subject')
  assert.equal(nonRareResult.matched, false)
  assert.equal(nonRareResult.hitCount, 0)

  assert.equal(probeHitAccepted(rarePlan, { matchedTerms: 2, score: 1 }), true)
  assert.equal(probeHitAccepted(rarePlan, { matchedTerms: 1, score: 0.2, matchedRare: true }), true)
  assert.equal(probeHitAccepted(rarePlan, { matchedTerms: 1, score: 0.2, matchedRare: false }), false)
  assert.equal(probeHitAccepted(rarePlan, { matchedTerms: 1, score: 0.2 }), false)
  assert.equal(probeHitAccepted(rarePlan, { matchedTerms: 1, score: PROBE_MIN_SCORE, matchedRare: true }), false)
  assert.equal(probeHitAccepted(rarePlan, { matchedTerms: 2, score: PROBE_MIN_SCORE / 2, matchedRare: true }), false)
  assert.equal(probeHitAccepted(nonRarePlan, { matchedTerms: 1, score: 2, matchedRare: true }), false)
})

test('probeSearch accept prefilter skips rejected hits before applying limit', () => {
  const index = new Bm25Index()
  for (let i = 0; i < 12; i += 1) {
    const text = [...Array(12 - i).fill('alpha'), ...Array(i).fill(`pad${i}`)].join(' ')
    index.add({ id: `d${i}`, docId: `dd${i}`, text })
  }
  const rejected = new Set(['d0', 'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7'])
  const accept = (hit) => !rejected.has(hit.id)

  const unfiltered = index.probeSearch('alpha')
  assert.deepEqual(unfiltered.hits.map((hit) => hit.id), ['d0', 'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7'])

  const filtered = index.probeSearch('alpha', 8, accept)
  assert.ok(filtered.hits.length <= 8)
  // d8 is the 9th-ranked hit: it must be reachable even though the top 8 are rejected.
  // d11's tf=1 score falls below PROBE_MIN_SCORE, so probe acceptance drops it.
  assert.deepEqual(filtered.hits.map((hit) => hit.id), ['d8', 'd9', 'd10'])
  assert.equal(filtered.hits.some((hit) => rejected.has(hit.id)), false)

  const capped = index.probeSearch('alpha', 2, accept)
  assert.deepEqual(capped.hits.map((hit) => hit.id), ['d8', 'd9'])
})

test('probe handles empty index, no-hit queries and empty queries', () => {
  const emptyIndex = new Bm25Index()
  const emptyIndexPlan = emptyIndex.planProbe('alpha beta')
  assert.equal(emptyIndexPlan.empty, false)
  assert.equal(emptyIndexPlan.effectiveTerms.length, 2)
  const emptyIndexProbe = emptyIndex.probe('alpha beta')
  assert.equal(emptyIndexProbe.matched, false)
  assert.equal(emptyIndexProbe.hitCount, 0)
  assert.equal(emptyIndexProbe.reason, undefined)

  const index = new Bm25Index()
  index.add({ id: 'a', docId: 'da', text: '知识库检索说明' })
  const miss = index.probe('量子纠缠')
  assert.equal(miss.matched, false)
  assert.equal(miss.hitCount, 0)
  assert.equal(miss.reason, undefined)

  for (const query of ['', '   ', undefined, null]) {
    const plan = index.planProbe(query)
    assert.equal(plan.empty, true)
    assert.equal(plan.lowSignal, false)
    assert.deepEqual(plan.terms, [])
    assert.deepEqual(plan.effectiveTerms, [])
    assert.deepEqual(index.probe(query), {
      matched: false,
      score: 0,
      terms: [],
      matchedTerms: 0,
      hitCount: 0,
      reason: 'empty_query'
    })
    assert.deepEqual(index.probeSearch(query).hits, [])
  }
})
