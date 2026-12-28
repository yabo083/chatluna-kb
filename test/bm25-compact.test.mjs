import test from 'node:test'
import assert from 'node:assert/strict'
import { Bm25Index, guardQuery, probeCoverageNeed, tokenize } from '../src/index/bm25.ts'
import { createReranker } from '../src/search/rerank.ts'

/** Reference double-storage BM25 implementation matching the original contract. */
class ReferenceBm25 {
  constructor(options = {}) {
    this.k1 = options.k1 ?? 1.2
    this.b = options.b ?? 0.75
    this.docs = new Map()
    this.postings = new Map()
    this.docFreq = new Map()
    this.totalLength = 0
  }

  get size() {
    return this.docs.size
  }

  clear() {
    this.docs.clear()
    this.postings.clear()
    this.docFreq.clear()
    this.totalLength = 0
  }

  has(id) {
    return this.docs.has(id)
  }

  add(document) {
    if (this.docs.has(document.id)) this.remove(document.id)
    const tokens = tokenize(document.text)
    const terms = new Map()
    for (const token of tokens) {
      if (token === '') continue
      terms.set(token, (terms.get(token) ?? 0) + 1)
    }
    const length = tokens.length
    this.docs.set(document.id, { docId: document.docId, length, terms })
    this.totalLength += length
    for (const [term, tf] of terms) {
      let posting = this.postings.get(term)
      if (posting === undefined) {
        posting = new Map()
        this.postings.set(term, posting)
      }
      posting.set(document.id, tf)
      this.docFreq.set(term, (this.docFreq.get(term) ?? 0) + 1)
    }
  }

  remove(id) {
    const doc = this.docs.get(id)
    if (doc === undefined) return false
    this.docs.delete(id)
    this.totalLength -= doc.length
    for (const term of doc.terms.keys()) {
      const posting = this.postings.get(term)
      if (posting !== undefined) {
        posting.delete(id)
        if (posting.size === 0) this.postings.delete(term)
      }
      const next = (this.docFreq.get(term) ?? 0) - 1
      if (next <= 0) this.docFreq.delete(term)
      else this.docFreq.set(term, next)
    }
    return true
  }

  idf(term) {
    const df = this.docFreq.get(term) ?? 0
    if (df === 0) return 0
    const n = this.docs.size
    return Math.log(1 + (n - df + 0.5) / (df + 0.5))
  }

  search(query, limit = 10) {
    const guarded = guardQuery(query)
    if (guarded.terms.length === 0 || this.docs.size === 0) return []
    const avgdl = this.totalLength / this.docs.size || 1
    const scores = new Map()
    for (const term of guarded.terms) {
      const posting = this.postings.get(term)
      if (posting === undefined) continue
      const idf = this.idf(term)
      for (const [docId, tf] of posting) {
        const doc = this.docs.get(docId)
        if (doc === undefined) continue
        const norm = this.k1 * (1 - this.b + (this.b * doc.length) / avgdl)
        const score = idf * ((tf * (this.k1 + 1)) / (tf + norm))
        const current = scores.get(docId)
        if (current === undefined) scores.set(docId, { score, matched: 1 })
        else {
          current.score += score
          current.matched += 1
        }
      }
    }
    const max = Math.max(1, Math.trunc(Number(limit) || 10))
    return [...scores.entries()]
      .map(([id, value]) => ({ id, docId: this.docs.get(id)?.docId ?? '', score: value.score, matchedTerms: value.matched }))
      .filter((hit) => hit.score > 0)
      .sort((left, right) => right.score - left.score || left.id.localeCompare(right.id))
      .slice(0, max)
  }
}

function makeRng(seed) {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 4294967296
  }
}

function assertSameHits(actual, expected, context) {
  assert.equal(actual.length, expected.length, `${context}: hit count`)
  for (let index = 0; index < expected.length; index += 1) {
    const got = actual[index]
    const want = expected[index]
    assert.equal(got.id, want.id, `${context}: id at ${index}`)
    assert.equal(got.docId, want.docId, `${context}: docId at ${index}`)
    assert.equal(got.matchedTerms, want.matchedTerms, `${context}: matchedTerms at ${index}`)
    assert.ok(Math.abs(got.score - want.score) <= 1e-12, `${context}: score at ${index} (${got.score} vs ${want.score})`)
  }
}

test('Bm25Index matches reference through randomized add/update/remove/reuse/clear', () => {
  const rng = makeRng(0x5eed)
  const vocab = ['alpha', 'beta', 'gamma', 'delta', 'omega', '中文', '测试', 'neural', 'index']
  const ids = ['doc-0', 'doc-1', 'doc-2', 'doc-3', 'doc-4', 'doc-5', 'doc-6']
  const queries = ['alpha', 'alpha beta', 'gamma delta omega', 'missing', 'alpha alpha beta', '中文 测试', 'neural index']
  const limits = [1, 3, 10, 100]
  const index = new Bm25Index({ k1: 1.2, b: 0.75 })
  const reference = new ReferenceBm25({ k1: 1.2, b: 0.75 })
  let version = 0

  const randomDoc = () => {
    const id = ids[Math.floor(rng() * ids.length)]
    const length = 1 + Math.floor(rng() * 12)
    const tokens = []
    for (let count = 0; count < length; count += 1) {
      tokens.push(vocab[Math.floor(rng() * vocab.length)])
    }
    version += 1
    return { id, docId: `${id}-v${version}`, text: tokens.join(' ') }
  }

  const verify = (step) => {
    assert.equal(index.size, reference.size, `step ${step}: size`)
    for (const id of ids) assert.equal(index.has(id), reference.has(id), `step ${step}: has(${id})`)
    for (const query of queries) {
      assertSameHits(index.search(query), reference.search(query), `step ${step}: default query ${query}`)
      for (const limit of limits) {
        assertSameHits(index.search(query, limit), reference.search(query, limit), `step ${step}: query ${query} limit ${limit}`)
      }
    }
  }

  for (let step = 0; step < 160; step += 1) {
    const roll = rng()
    if (roll < 0.45) {
      const document = randomDoc()
      index.add(document)
      reference.add(document)
    } else if (roll < 0.7) {
      const id = ids[Math.floor(rng() * ids.length)]
      assert.equal(index.remove(id), reference.remove(id), `step ${step}: remove(${id})`)
    } else if (roll < 0.85) {
      const documents = [randomDoc(), randomDoc()]
      index.addMany(documents)
      for (const document of documents) reference.add(document)
    } else if (roll < 0.95) {
      // Update an existing id in place: add must replace the previous document.
      const document = randomDoc()
      index.add(document)
      reference.add(document)
    } else {
      index.clear()
      reference.clear()
    }
    verify(step)
  }

  index.clear()
  reference.clear()
  assert.equal(index.size, 0)
  assert.deepEqual(index.search('alpha'), [])
  assert.equal(index.remove('doc-0'), false)
})

test('Bm25Index reuses freed slots without stale postings', () => {
  const index = new Bm25Index()
  index.add({ id: 'large', docId: 'd-large', text: 'alpha alpha alpha beta gamma delta' })
  index.add({ id: 'small', docId: 'd-small', text: 'beta' })
  assert.equal(index.size, 2)
  assert.equal(index.remove('large'), true)
  assert.equal(index.size, 1)
  assert.deepEqual(index.search('alpha'), [])
  assert.deepEqual(index.search('gamma'), [])
  index.add({ id: 'replacement', docId: 'd-replacement', text: 'omega' })
  assert.equal(index.size, 2)
  assert.equal(index.has('replacement'), true)
  assert.equal(index.has('large'), false)
  assert.deepEqual(index.search('omega').map((hit) => hit.id), ['replacement'])
  assert.deepEqual(index.search('alpha'), [])
  assert.equal(index.remove('replacement'), true)
  assert.equal(index.size, 1)
})

test('Bm25Index search output, tie-breaking and limit', () => {
  const index = new Bm25Index()
  index.addMany([
    { id: 'b', docId: 'db', text: 'alpha beta' },
    { id: 'a', docId: 'da', text: 'alpha beta' },
    { id: 'c', docId: 'dc', text: 'alpha beta' }
  ])
  const hits = index.search('alpha')
  assert.deepEqual(hits.map((hit) => hit.id), ['a', 'b', 'c'])
  assert.deepEqual(hits[0], { id: 'a', docId: 'da', score: hits[0].score, matchedTerms: 1 })
  assert.equal(new Set(hits.map((hit) => hit.score)).size, 1)
  assert.deepEqual(index.search('alpha', 2).map((hit) => hit.id), ['a', 'b'])
  assert.deepEqual(index.search('alpha', 1).map((hit) => hit.id), ['a'])
  assert.deepEqual(index.search('alpha', 0).map((hit) => hit.id), ['a', 'b', 'c'])

  const twoTerm = index.search('alpha beta')
  assert.deepEqual(twoTerm.map((hit) => hit.id), ['a', 'b', 'c'])
  assert.equal(twoTerm[0].matchedTerms, 2)
})

test('Bm25Index empty query and empty index behavior', () => {
  const index = new Bm25Index()
  assert.deepEqual(index.search('alpha'), [])
  assert.deepEqual(index.search(''), [])
  index.add({ id: 'a', docId: 'da', text: 'alpha beta' })
  assert.deepEqual(index.search(''), [])
  assert.deepEqual(index.search('   '), [])
  assert.deepEqual(index.search(undefined), [])
  assert.deepEqual(index.search(null), [])
  assert.deepEqual(index.search('missing'), [])
  assert.deepEqual(index.search('!!!'), [])
  assert.equal(index.has('a'), true)
  assert.equal(index.has('missing'), false)
  assert.equal(index.size, 1)
  index.clear()
  assert.equal(index.has('a'), false)
  assert.equal(index.size, 0)
})

test('Bm25Index probe behavior across coverage and empty queries', () => {
  const index = new Bm25Index()
  index.addMany([
    { id: 'both', docId: 'd1', text: 'alpha beta gamma' },
    { id: 'one', docId: 'd2', text: 'alpha delta' }
  ])

  const empty = index.probe('   ')
  assert.deepEqual(empty, {
    matched: false,
    score: 0,
    terms: [],
    matchedTerms: 0,
    hitCount: 0,
    reason: 'empty_query'
  })

  const single = index.probe('alpha')
  assert.equal(single.matched, true)
  assert.equal(single.matchedTerms, 1)
  assert.ok(single.score > 0)
  assert.equal(single.hitCount, 2)

  const two = index.probe('alpha beta')
  assert.equal(probeCoverageNeed(2), 2)
  assert.equal(probeCoverageNeed(8), 4)
  assert.equal(two.matched, true)
  assert.equal(two.matchedTerms, 2)
  assert.match(two.terms.join(' '), /alpha/)
  assert.ok(two.score > 0)

  // No document covers both query terms: coverage rule rejects weak single-term hits.
  const uncovered = index.probe('beta delta')
  assert.deepEqual(uncovered, { matched: false, score: 0, terms: ['beta', 'delta'], matchedTerms: 0, hitCount: 0 })

  const missing = index.probe('nothing here')
  assert.equal(missing.matched, false)
  assert.equal(missing.hitCount, 0)
})

test('reranker applies rerankScore and never emits snake rerank_score', async () => {
  const reranker = createReranker({
    config: { enabled: true },
    callRerank: async () => ({ scores: [0.1, 0.9] })
  })
  const hits = [
    { id: 'a', title: 'A', content: 'alpha' },
    { id: 'b', title: 'B', content: 'beta' }
  ]
  const result = await reranker.apply('q', hits, 5, reranker.plan(5))
  assert.equal(result.meta.reranked, true)
  assert.deepEqual(result.hits.map((hit) => hit.id), ['b', 'a'])
  const top = result.hits[0]
  assert.equal(top.rerankScore, 0.9)
  assert.equal(Object.hasOwn(top, 'rerank_score'), false)
  assert.equal(top.title, 'B')
  assert.equal(top.content, 'beta')
  assert.equal(result.hits[1].rerankScore, 0.1)
  assert.equal(Object.hasOwn(result.hits[1], 'rerank_score'), false)

  const degradedReranker = createReranker({
    config: { enabled: true },
    callRerank: async () => {
      const error = new Error('unavailable')
      error.status = 503
      throw error
    }
  })
  const degraded = await degradedReranker.apply('q', hits, 5, degradedReranker.plan(5))
  assert.equal(degraded.meta.reranked, false)
  assert.deepEqual(degraded.hits.map((hit) => hit.id), ['a', 'b'])
  for (const hit of degraded.hits) {
    assert.equal(Object.hasOwn(hit, 'rerankScore'), false)
    assert.equal(Object.hasOwn(hit, 'rerank_score'), false)
  }
})
