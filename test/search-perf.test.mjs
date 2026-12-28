import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KbStore } from '../src/runtime/store.ts'
import {
  KbService,
  MAX_CACHED_KB_INDEXES,
  MAX_CACHED_TOTAL_CHUNKS,
  MAX_CROSS_KB_SEARCH,
  buildVectorPayload,
  vectorItemId,
  vectorNamespace
} from '../src/service.ts'
import { buildTextVectorPayload, buildTextVectorPayloadFrom } from '../src/index/vector-sync.ts'

class MemoryDb {
  tables = new Map()

  table(name) {
    let map = this.tables.get(name)
    if (map === undefined) {
      map = new Map()
      this.tables.set(name, map)
    }
    return map
  }

  rows(name) {
    return [...this.table(name).values()].map((row) => ({ ...row }))
  }

  async get(name, query = {}) {
    return this.rows(name).filter((row) => matches(query, row))
  }

  async upsert(name, rows) {
    for (const row of rows) this.table(name).set(row.id ?? row.key, { ...row })
  }

  async remove(name, query) {
    const table = this.table(name)
    for (const [key, row] of [...table.entries()]) {
      if (matches(query, row)) table.delete(key)
    }
  }
}

function matches(query, row) {
  for (const [key, expected] of Object.entries(query)) {
    const actual = row[key]
    if (Array.isArray(expected)) {
      if (!expected.includes(actual)) return false
    } else if (actual !== expected) {
      return false
    }
  }
  return true
}

function cosineDistance(a, b) {
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i] ?? 0
    const y = b[i] ?? 0
    dot += x * y
    na += x * x
    nb += y * y
  }
  if (na === 0 || nb === 0) return 1
  return 1 - dot / Math.sqrt(na * nb)
}

/** Mimics the framework contract: sort by similarity -> payload filter -> topK. */
class FakeVectorStore {
  name = 'test-vector'
  namespaces = new Map()
  searchCalls = []
  filterCalls = 0
  filter = undefined

  ns(ns) {
    let map = this.namespaces.get(ns)
    if (map === undefined) {
      map = new Map()
      this.namespaces.set(ns, map)
    }
    return map
  }

  async upsert(ns, items) {
    for (const item of items) {
      this.ns(ns).set(item.id, { embedding: [...item.embedding], payload: item.payload })
    }
  }

  async search(ns, embedding, options = {}) {
    this.filter = options.filter
    this.searchCalls.push({ ns, topK: options.topK, hasFilter: typeof options.filter === 'function' })
    const results = []
    for (const [id, item] of this.ns(ns)) {
      results.push({ id, score: cosineDistance(embedding, item.embedding), payload: item.payload })
    }
    results.sort((left, right) => left.score - right.score || left.id.localeCompare(right.id))
    let filtered = results
    if (typeof options.filter === 'function') {
      filtered = results.filter((hit) => {
        this.filterCalls += 1
        return options.filter(hit.payload)
      })
    }
    return filtered.slice(0, options.topK ?? 10)
  }

  async remove(ns, ids) {
    const map = this.ns(ns)
    for (const id of ids) map.delete(id)
  }

  async clear(ns) {
    this.namespaces.delete(ns)
  }

  async dispose() {}
}

function setup(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-v3-search-perf-'))
  const db = options.db ?? new MemoryDb()
  let idSeq = 0
  let clock = 1_000_000
  const store = new KbStore({
    db,
    blobsDir: join(dir, 'blobs'),
    now: options.now ?? (() => ++clock),
    newId: () => `sp-${++idSeq}`
  })
  const vector = options.vector ?? new FakeVectorStore()
  const kbs = options.kbs ?? [{ id: 'kb1', name: 'KB1', description: 'test kb' }]
  const { db: _db, vector: _vector, kbs: _kbs, ...serviceOptions } = options
  const service = new KbService({
    store,
    vector,
    kbs,
    defaultKbId: kbs[0]?.id ?? 'kb1',
    embeddingModel: 'test:embed',
    embeddingDim: 3,
    ...serviceOptions
  })
  return {
    dir,
    db,
    store,
    vector,
    kbs,
    service,
    cleanup() {
      service.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

function newService(env, options = {}) {
  const { kbs = env.kbs, ...rest } = options
  return new KbService({
    store: env.store,
    vector: env.vector,
    kbs,
    defaultKbId: kbs[0]?.id ?? 'kb1',
    embeddingModel: 'test:embed',
    embeddingDim: 3,
    ...rest
  })
}

function makeDocRow(options = {}) {
  const id = options.id
  const meta = {}
  if (options.vectorIndexed === true) meta.vectorIndexed = true
  if (options.tags !== undefined) meta.tags = options.tags
  return {
    id,
    kb_id: options.kbId ?? 'kb1',
    title: options.title ?? id,
    file_name: options.fileName ?? `${id}.md`,
    source_path: '',
    folder_path: options.folderPath ?? '',
    content_sha256: options.sha256 ?? `sha:${id}`,
    storage_id: '',
    kind: options.kind ?? 'text',
    parent_doc_id: null,
    anchor_chunk_index: -1,
    mime: options.mime ?? 'text/markdown',
    byte_size: 0,
    width: null,
    height: null,
    status: 'completed',
    error_message: null,
    chunk_count: 0,
    char_count: 0,
    toc_json: '[]',
    meta_json: JSON.stringify(meta),
    doc_date: null,
    effective_from: options.effectiveFrom ?? null,
    effective_until: options.effectiveUntil ?? null,
    created_at: 1,
    updated_at: 1
  }
}

async function seedDoc(env, options) {
  const row = makeDocRow(options)
  const contents = options.chunks ?? [`alpha beta content ${row.id}`]
  const chunks = await env.store.replaceChunks(
    row.kb_id,
    row.id,
    contents.map((content, index) => ({
      section_title: `Section ${index}`,
      heading_path: `Section ${index}`,
      heading_level: 1,
      page_no: null,
      context_prefix: `[${row.title}]`,
      char_count: content.length,
      content
    })),
    { existingIds: [] }
  )
  row.chunk_count = chunks.length
  row.char_count = contents.reduce((sum, content) => sum + content.length, 0)
  await env.store.upsertDocument(row)
  return { row, chunks }
}

async function waitFor(check, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await check()) return
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

const constantEmbed = async (texts) => texts.map(() => [1, 0, 0])

test('8 KBs x 3 searchMulti global searches keep all indexes warm with zero cold reloads', async () => {
  const kbs = Array.from({ length: MAX_CROSS_KB_SEARCH }, (_, index) => ({
    id: `kb${index + 1}`,
    name: `KB ${index + 1}`,
    description: ''
  }))
  const env = setup({ kbs })
  const searcher = newService(env)
  try {
    for (const kb of kbs) {
      await env.service.ingestText({
        id: `doc-${kb.id}`,
        kbId: kb.id,
        title: `Doc ${kb.id}`,
        content: '# Alpha\n\nalpha shared global search token'
      })
    }
    const ids = kbs.map((kb) => kb.id)
    const coldLoads = []
    const originalListChunks = env.store.listChunksForKb.bind(env.store)
    env.store.listChunksForKb = async (kbId) => {
      coldLoads.push(kbId)
      return originalListChunks(kbId)
    }
    assert.equal(MAX_CACHED_KB_INDEXES >= Math.max(10, MAX_CROSS_KB_SEARCH), true)
    assert.equal(searcher.getBm25CacheStats().maxCachedKbs, MAX_CACHED_KB_INDEXES)
    assert.ok(MAX_CACHED_TOTAL_CHUNKS > 0)

    const first = await searcher.searchMulti(ids, { query: 'alpha token', k: 5 })
    assert.equal(first.searched_kb_ids.length, 8)
    assert.equal(coldLoads.length, 8)
    let stats = searcher.getBm25CacheStats()
    assert.equal(stats.cachedKbs, 8)
    assert.equal(stats.misses, 8)
    assert.equal(stats.hits, 0)
    assert.equal(stats.evictions, 0)
    assert.equal(coldLoads.length, 8)

    coldLoads.length = 0
    const hitsBefore = stats.hits
    const second = await searcher.searchMulti(ids, { query: 'alpha token', k: 5 })
    assert.equal(second.searched_kb_ids.length, 8)
    assert.equal(coldLoads.length, 0)
    stats = searcher.getBm25CacheStats()
    assert.equal(stats.hits, hitsBefore + 8)
    assert.equal(stats.misses, 8)
    assert.equal(stats.evictions, 0)
    assert.equal(stats.cachedKbs, 8)

    const third = await searcher.searchMulti(ids, { query: 'alpha token', k: 5 })
    assert.equal(third.searched_kb_ids.length, 8)
    assert.equal(coldLoads.length, 0)
    stats = searcher.getBm25CacheStats()
    assert.equal(stats.hits, hitsBefore + 16)
    assert.equal(stats.misses, 8)
    assert.equal(stats.evictions, 0)
    assert.equal(stats.entries.length, 8)
    assert.equal(stats.totalChunks, stats.entries.reduce((sum, entry) => sum + entry.chunkCount, 0))
  } finally {
    searcher.dispose()
    env.cleanup()
  }
})

test('BM25 cache enforces chunk budget, keeps the current KB, and evicts deterministically', async () => {
  const kbs = [
    { id: 'kb-a', name: 'KB A', description: '' },
    { id: 'kb-b', name: 'KB B', description: '' },
    { id: 'kb-c', name: 'KB C', description: '' }
  ]
  const env = setup({ kbs })
  try {
    await seedDoc(env, { id: 'doc-a', kbId: 'kb-a', chunks: ['alpha a one', 'alpha a two'] })
    await seedDoc(env, { id: 'doc-b', kbId: 'kb-b', chunks: ['alpha b one'] })
    await seedDoc(env, { id: 'doc-c', kbId: 'kb-c', chunks: ['alpha c one'] })

    // Chunk budget: each KB has 1-2 chunks; admitting a second KB must evict the LRU one.
    const budget = newService(env, { maxCachedTotalChunks: 1 })
    try {
      await budget.search({ kbId: 'kb-a', query: 'alpha', mode: 'keyword', k: 5 })
      let stats = budget.getBm25CacheStats()
      assert.equal(stats.cachedKbs, 1)
      assert.deepEqual(stats.entries.map((entry) => entry.kbId), ['kb-a'])
      assert.equal(stats.entries[0].chunkCount, 2)
      assert.equal(stats.totalChunks, 2)
      assert.equal(stats.evictions, 0, 'current KB stays cached even when it alone exceeds the chunk budget')

      await budget.search({ kbId: 'kb-b', query: 'alpha', mode: 'keyword', k: 5 })
      stats = budget.getBm25CacheStats()
      assert.deepEqual(stats.entries.map((entry) => entry.kbId), ['kb-b'])
      assert.equal(stats.totalChunks, 1)
      assert.equal(stats.evictions, 1)

      await budget.search({ kbId: 'kb-b', query: 'alpha', mode: 'keyword', k: 5 })
      stats = budget.getBm25CacheStats()
      assert.deepEqual(stats.entries.map((entry) => entry.kbId), ['kb-b'])
      assert.equal(stats.evictions, 1)
      assert.equal(stats.hits, 1)

      await budget.search({ kbId: 'kb-a', query: 'alpha', mode: 'keyword', k: 5 })
      stats = budget.getBm25CacheStats()
      assert.deepEqual(stats.entries.map((entry) => entry.kbId), ['kb-a'])
      assert.equal(stats.totalChunks, 2)
      assert.equal(stats.evictions, 2)
      assert.equal(stats.misses, 3)
    } finally {
      budget.dispose()
    }

    // Count budget + deterministic LRU order: touch kb-a before loading kb-c so kb-b is oldest.
    const lru = newService(env, { maxCachedKbIndexes: 2 })
    try {
      await lru.search({ kbId: 'kb-a', query: 'alpha', mode: 'keyword', k: 5 })
      await lru.search({ kbId: 'kb-b', query: 'alpha', mode: 'keyword', k: 5 })
      await lru.search({ kbId: 'kb-a', query: 'alpha', mode: 'keyword', k: 5 })
      let stats = lru.getBm25CacheStats()
      assert.deepEqual(stats.entries.map((entry) => entry.kbId), ['kb-b', 'kb-a'])
      await lru.search({ kbId: 'kb-c', query: 'alpha', mode: 'keyword', k: 5 })
      stats = lru.getBm25CacheStats()
      assert.equal(stats.cachedKbs, 2)
      assert.deepEqual(stats.entries.map((entry) => entry.kbId), ['kb-a', 'kb-c'])
      assert.equal(stats.evictions, 1)
      assert.equal(stats.misses, 3)
      assert.equal(stats.hits, 1)
    } finally {
      lru.dispose()
    }
  } finally {
    env.cleanup()
  }
})

test('idle warmup stops at the KB count and chunk budgets without self-eviction', async () => {
  const kbs = Array.from({ length: 5 }, (_, index) => ({
    id: `kb-${index + 1}`,
    name: `KB ${index + 1}`,
    description: ''
  }))
  const env = setup({ kbs })
  try {
    for (const kb of kbs) {
      await seedDoc(env, { id: `doc-${kb.id}`, kbId: kb.id, chunks: [`alpha content ${kb.id}`] })
    }

    const byCount = newService(env, { maxCachedKbIndexes: 2 })
    try {
      byCount.scheduleIdleWarmup()
      await waitFor(() => byCount.index.bm25.indexCache.has('kb-1') && byCount.index.bm25.indexCache.has('kb-2'), 3000)
      await new Promise((resolve) => setTimeout(resolve, 80))
      let stats = byCount.getBm25CacheStats()
      assert.equal(stats.cachedKbs, 2)
      assert.deepEqual(stats.entries.map((entry) => entry.kbId), ['kb-1', 'kb-2'])
      assert.equal(stats.evictions, 0)
      assert.equal(byCount.index.bm25.indexCache.has('kb-3'), false)
      assert.equal(byCount.index.bm25.indexCache.has('kb-4'), false)
      assert.equal(byCount.index.bm25.indexCache.has('kb-5'), false)
    } finally {
      byCount.dispose()
    }

    const byChunks = newService(env, { maxCachedTotalChunks: 2 })
    try {
      byChunks.scheduleIdleWarmup()
      await waitFor(() => byChunks.index.bm25.indexCache.has('kb-1') && byChunks.index.bm25.indexCache.has('kb-2'), 3000)
      await new Promise((resolve) => setTimeout(resolve, 80))
      const stats = byChunks.getBm25CacheStats()
      assert.equal(stats.cachedKbs, 2)
      assert.equal(stats.totalChunks, 2)
      assert.equal(stats.evictions, 0)
      assert.deepEqual(stats.entries.map((entry) => entry.kbId), ['kb-1', 'kb-2'])
      assert.equal(byChunks.index.bm25.indexCache.has('kb-3'), false)
      assert.equal(byChunks.index.bm25.indexCache.has('kb-4'), false)
    } finally {
      byChunks.dispose()
    }

    const afterFailure = newService(env, {})
    const originalListChunks = env.store.listChunksForKb.bind(env.store)
    let failedOnce = false
    env.store.listChunksForKb = async (kbId) => {
      if (kbId === 'kb-2' && !failedOnce) {
        failedOnce = true
        throw new Error('simulated load failure')
      }
      return originalListChunks(kbId)
    }
    try {
      afterFailure.scheduleIdleWarmup()
      await waitFor(
        () =>
          afterFailure.index.bm25.indexCache.has('kb-1') &&
          afterFailure.index.bm25.indexCache.has('kb-3') &&
          afterFailure.index.bm25.indexCache.has('kb-4') &&
          afterFailure.index.bm25.indexCache.has('kb-5'),
        3000
      )
      await new Promise((resolve) => setTimeout(resolve, 80))
      const stats = afterFailure.getBm25CacheStats()
      assert.equal(stats.cachedKbs, 4)
      assert.deepEqual(stats.entries.map((entry) => entry.kbId), ['kb-1', 'kb-3', 'kb-4', 'kb-5'])
      assert.equal(afterFailure.index.bm25.indexCache.has('kb-2'), false)
      assert.equal(stats.evictions, 0)
    } finally {
      env.store.listChunksForKb = originalListChunks
      afterFailure.dispose()
    }
  } finally {
    env.cleanup()
  }
})

test('500-doc library: folder filter recalls globally rank-150 target via native filter with legacy docId-only payloads', async () => {
  const env = setup({ embed: constantEmbed })
  const searcher = newService(env, { embed: constantEmbed })
  try {
    const targetFolder = 'target/subset'
    const targetId = 'legacy-149'
    const targetDocIds = new Set([targetId])
    const items = []
    for (let index = 0; index < 500; index += 1) {
      const id = `legacy-${index}`
      const inTarget = index === 149 || (index >= 300 && index < 309)
      const folderPath = inTarget ? targetFolder : `bulk/${index % 25}`
      if (inTarget) targetDocIds.add(id)
      const theta = (index + 1) * 0.0005
      const { chunks } = await seedDoc(env, {
        id,
        vectorIndexed: true,
        folderPath,
        chunks: [`legacy vector filler content ${index}`]
      })
      items.push({
        id: vectorItemId('kb1', chunks[0].id),
        embedding: [Math.cos(theta), Math.sin(theta), 0],
        payload: { docId: id }
      })
    }
    assert.equal(targetDocIds.size, 10, 'target folder is 2% of the 500-doc library')
    await env.vector.upsert(vectorNamespace('kb1'), items)
    const stored = env.vector.ns(vectorNamespace('kb1'))
    assert.deepEqual(stored.values().next().value.payload, { docId: 'legacy-0' })

    const unfiltered = await searcher.search({ kbId: 'kb1', query: 'zzlegacyneedle', k: 5 })
    assert.equal(unfiltered.mode, 'hybrid')
    assert.equal(unfiltered.degraded, false)
    assert.equal(unfiltered.hits.some((hit) => hit.docId === targetId), false)
    assert.equal(env.vector.searchCalls.at(-1).hasFilter, false)

    const filterCallsBefore = env.vector.filterCalls
    const filtered = await searcher.search({
      kbId: 'kb1',
      query: 'zzlegacyneedle',
      folder: targetFolder,
      k: 5
    })
    assert.equal(filtered.mode, 'hybrid')
    assert.equal(filtered.degraded, false)
    assert.ok(filtered.hits.length > 0)
    assert.equal(filtered.hits[0].docId, targetId)
    assert.ok(filtered.hits.some((hit) => hit.docId === targetId))
    assert.ok(filtered.hits.every((hit) => targetDocIds.has(hit.docId)))
    assert.equal(env.vector.searchCalls.at(-1).hasFilter, true)
    assert.ok(env.vector.filterCalls - filterCallsBefore >= 500, 'native filter ran over the full candidate set before topK')
    const legacyFilter = env.vector.filter
    assert.equal(legacyFilter(undefined), false)
    assert.equal(legacyFilter({}), false)
    assert.equal(legacyFilter({ docId: 'unknown-doc' }), false)
    assert.equal(legacyFilter({ docId: targetId }), true)
  } finally {
    searcher.dispose()
    env.cleanup()
  }
})

test('vector payloads carry compact optional filter fields and actual upserts stay valid', async () => {
  const bareRow = makeDocRow({ id: 'bare' })
  const barePayload = buildVectorPayload(bareRow)
  assert.deepEqual(barePayload, { docId: 'bare', kind: 'text' })
  assert.equal('folder' in barePayload, false)
  assert.equal('tags' in barePayload, false)
  assert.equal('effectiveFrom' in barePayload, false)
  assert.equal('effectiveUntil' in barePayload, false)

  const richRow = makeDocRow({
    id: 'rich',
    folderPath: '/Docs//API/',
    tags: ['api', 'v1'],
    effectiveFrom: '2026-01-01',
    effectiveUntil: '2026-03-01'
  })
  const richPayload = buildVectorPayload(richRow)
  assert.deepEqual(richPayload, {
    docId: 'rich',
    effectiveFrom: '2026-01-01',
    effectiveUntil: '2026-03-01',
    kind: 'text',
    folder: 'Docs/API',
    folderAncestors: ['Docs', 'Docs/API'],
    tags: ['api', 'v1']
  })
  const textPayload = buildTextVectorPayload(richRow, { chunk_index: 3 })
  assert.deepEqual(textPayload, {
    ...richPayload,
    docKind: 'text',
    chunkIndex: 3,
    matchSource: 'text',
    embedMode: 'text'
  })
  assert.equal(JSON.stringify(barePayload).includes('null'), false)

  const env = setup({ embed: constantEmbed })
  try {
    await env.service.ingestText({
      id: 'actual-rich',
      kbId: 'kb1',
      title: 'Actual Rich',
      content: 'payload rich alpha content',
      folderPath: 'docs/api',
      tags: ['api', 'v1'],
      effectiveFrom: '2026-01-01',
      effectiveUntil: '2026-03-01'
    })
    await env.service.ingestText({
      id: 'actual-bare',
      kbId: 'kb1',
      title: 'Actual Bare',
      content: 'payload bare beta content'
    })
    await env.service.rebuildIndex('kb1')
    const stored = [...env.vector.ns(vectorNamespace('kb1')).values()].map((item) => item.payload)
    const richStored = stored.find((payload) => payload.docId === 'actual-rich')
    const bareStored = stored.find((payload) => payload.docId === 'actual-bare')
    assert.ok(richStored !== undefined)
    assert.ok(bareStored !== undefined)
    assert.equal(richStored.folder, 'docs/api')
    assert.equal(richStored.kind, 'text')
    assert.deepEqual(richStored.tags, ['api', 'v1'])
    assert.equal(richStored.effectiveFrom, '2026-01-01')
    assert.equal(richStored.effectiveUntil, '2026-03-01')
    assert.equal('folder' in bareStored, false)
    assert.equal('tags' in bareStored, false)
    assert.equal('effectiveFrom' in bareStored, false)
    assert.equal('effectiveUntil' in bareStored, false)
    assert.equal(JSON.stringify(bareStored).includes('null'), false)
  } finally {
    env.cleanup()
  }
})

test('native vector filter preserves folder/kind/tags AND/asOf validity semantics and legacy payloads', async () => {
  const env = setup({ embed: constantEmbed })
  const searcher = newService(env, { embed: constantEmbed })
  try {
    const seeds = [
      {
        id: 'api-v1',
        folderPath: 'docs/api',
        tags: ['api', 'v1'],
        effectiveFrom: '2026-01-01',
        effectiveUntil: '2026-03-01'
      },
      { id: 'api-only', folderPath: 'docs/api', tags: ['api'] },
      { id: 'ops-v1', folderPath: 'docs/ops', tags: ['api', 'v1'] },
      { id: 'api-v1-future', folderPath: 'docs/api', tags: ['api', 'v1'], effectiveFrom: '2026-03-01' },
      { id: 'api-v1-pdf', folderPath: 'docs/api', tags: ['api', 'v1'], kind: 'pdf' }
    ]
    const chunksById = new Map()
    const items = []
    for (const seed of seeds) {
      const seeded = await seedDoc(env, { ...seed, vectorIndexed: true, chunks: ['alpha beta gamma'] })
      chunksById.set(seed.id, seeded.chunks)
      items.push({
        id: vectorItemId('kb1', seeded.chunks[0].id),
        embedding: [1, 0, 0],
        payload: buildTextVectorPayload(seeded.row, seeded.chunks[0])
      })
    }
    await env.vector.upsert(vectorNamespace('kb1'), items)
    assert.equal(env.vector.ns(vectorNamespace('kb1')).size, 5)
    const hitIds = (result) => [...new Set(result.hits.map((hit) => hit.docId))].sort()

    const all = await searcher.search({ kbId: 'kb1', query: 'zzfilterneedle', k: 8 })
    assert.equal(all.mode, 'hybrid')
    assert.deepEqual(hitIds(all), ['api-only', 'api-v1', 'api-v1-future', 'api-v1-pdf', 'ops-v1'])
    assert.equal(env.vector.searchCalls.at(-1).hasFilter, false)

    const byFolder = await searcher.search({ kbId: 'kb1', query: 'zzfilterneedle', folder: 'docs/api', k: 8 })
    assert.deepEqual(hitIds(byFolder), ['api-only', 'api-v1', 'api-v1-future', 'api-v1-pdf'])
    assert.equal(env.vector.searchCalls.at(-1).hasFilter, true)

    const byTagsAnd = await searcher.search({ kbId: 'kb1', query: 'zzfilterneedle', tags: ['api', 'v1'], k: 8 })
    assert.deepEqual(hitIds(byTagsAnd), ['api-v1', 'api-v1-future', 'api-v1-pdf', 'ops-v1'])
    assert.equal(hitIds(byTagsAnd).includes('api-only'), false)

    const combined = await searcher.search({
      kbId: 'kb1',
      query: 'zzfilterneedle',
      folder: 'docs/api',
      tags: ['api', 'v1'],
      kind: 'text',
      asOfDate: '2026-02-15',
      k: 8
    })
    assert.deepEqual(hitIds(combined), ['api-v1'])
    assert.equal(env.vector.searchCalls.at(-1).hasFilter, true)

    const later = await searcher.search({
      kbId: 'kb1',
      query: 'zzfilterneedle',
      folder: 'docs/api',
      tags: ['api', 'v1'],
      kind: 'text',
      asOfDate: '2026-03-15',
      k: 8
    })
    assert.deepEqual(hitIds(later), ['api-v1-future'])

    const pdfOnly = await searcher.search({ kbId: 'kb1', query: 'zzfilterneedle', kind: 'pdf', k: 8 })
    assert.deepEqual(hitIds(pdfOnly), ['api-v1-pdf'])

    // Native filter decides against the current doc row, rejecting unknown/missing docIds.
    const nativeFilter = env.vector.filter
    assert.equal(nativeFilter(undefined), false)
    assert.equal(nativeFilter({}), false)
    assert.equal(nativeFilter({ docId: 'ghost' }), false)
    assert.equal(nativeFilter({ docId: 'api-v1' }), false)
    assert.equal(nativeFilter({ docId: 'api-v1-pdf' }), true)

    // Downgrade one vector to the legacy docId-only shape: filtering still uses the doc row.
    const legacyChunk = chunksById.get('api-v1')[0]
    const legacyId = vectorItemId('kb1', legacyChunk.id)
    const stored = env.vector.ns(vectorNamespace('kb1'))
    stored.set(legacyId, { ...stored.get(legacyId), payload: { docId: 'api-v1' } })
    const legacyCombined = await searcher.search({
      kbId: 'kb1',
      query: 'zzfilterneedle',
      folder: 'docs/api',
      tags: ['api', 'v1'],
      kind: 'text',
      asOfDate: '2026-02-15',
      k: 8
    })
    assert.deepEqual(hitIds(legacyCombined), ['api-v1'])
  } finally {
    searcher.dispose()
    env.cleanup()
  }
})

test('payload base reuse matches standalone text payloads without mutating base', () => {
  const doc = makeDocRow({
    id: 'base-doc',
    folderPath: 'docs/api',
    tags: ['api', 'v1'],
    effectiveFrom: '2026-01-01'
  })
  const base = buildVectorPayload(doc)
  const snapshot = JSON.stringify(base)
  const fromBase = buildTextVectorPayloadFrom(base, doc, { chunk_index: 2 })
  const standalone = buildTextVectorPayload(doc, { chunk_index: 2 })
  assert.deepEqual(fromBase, standalone)
  assert.equal(JSON.stringify(base), snapshot)
})

test('legacy meta_json tags are normalized for payload contract and query filters', async () => {
  const longTag = 'x'.repeat(65)
  const manyTags = Array.from({ length: 25 }, (_, index) => `tag-${index}`)
  const rawTags = [' api ', '', 'api', 'v1', 'v1', longTag, ...manyTags]
  const row = makeDocRow({ id: 'legacy-tags', tags: rawTags })
  const payload = buildVectorPayload(row)
  assert.deepEqual(payload.tags, [
    'api',
    'v1',
    ...Array.from({ length: 18 }, (_, index) => `tag-${index}`)
  ])
  assert.equal(payload.tags.length, 20)

  const env = setup({ embed: constantEmbed })
  const searcher = newService(env, { embed: constantEmbed })
  try {
    const seeded = await seedDoc(env, {
      id: 'legacy-tags-doc',
      vectorIndexed: true,
      folderPath: 'docs/api',
      tags: rawTags,
      chunks: ['alpha legacy tag content']
    })
    await env.vector.upsert(vectorNamespace('kb1'), [
      {
        id: vectorItemId('kb1', seeded.chunks[0].id),
        embedding: [1, 0, 0],
        payload: buildTextVectorPayload(seeded.row, seeded.chunks[0])
      }
    ])
    const listed = await env.store.listDocuments('kb1', { tags: ['api', 'v1'] })
    assert.equal(listed.some((row) => row.id === 'legacy-tags-doc'), true)
    const byApi = await searcher.search({
      kbId: 'kb1',
      query: 'zzlegacytag',
      tags: ['api'],
      k: 5
    })
    assert.ok(byApi.hits.some((hit) => hit.docId === 'legacy-tags-doc'))
    const byAnd = await searcher.search({
      kbId: 'kb1',
      query: 'zzlegacytag',
      tags: ['api', 'v1'],
      k: 5
    })
    assert.ok(byAnd.hits.some((hit) => hit.docId === 'legacy-tags-doc'))
    const byMissing = await searcher.search({
      kbId: 'kb1',
      query: 'zzlegacytag',
      tags: ['api', 'missing'],
      k: 5
    })
    assert.equal(byMissing.hits.length, 0)
  } finally {
    searcher.dispose()
    env.cleanup()
  }
})

test('BM25 cache stats report per-index build timing, chunk and term counts', async () => {
  const env = setup({ embed: constantEmbed })
  try {
    const seeded = await seedDoc(env, {
      id: 'stats-doc',
      kbId: 'kb1',
      vectorIndexed: false,
      chunks: ['cache stats alpha', 'cache stats beta gamma']
    })
    assert.equal(seeded.chunks.length, 2)
    const searcher = newService(env, { embed: constantEmbed })
    try {
      let stats = searcher.getBm25CacheStats()
      assert.deepEqual(
        {
          cachedKbs: stats.cachedKbs,
          hits: stats.hits,
          misses: stats.misses,
          evictions: stats.evictions,
          entries: stats.entries,
          totalChunks: stats.totalChunks
        },
        { cachedKbs: 0, hits: 0, misses: 0, evictions: 0, entries: [], totalChunks: 0 }
      )
      assert.equal(stats.maxCachedKbs, MAX_CACHED_KB_INDEXES)
      assert.equal(stats.maxTotalChunks, MAX_CACHED_TOTAL_CHUNKS)

      await searcher.search({ kbId: 'kb1', query: 'alpha', mode: 'keyword', k: 5 })
      stats = searcher.getBm25CacheStats()
      assert.equal(stats.cachedKbs, 1)
      assert.equal(stats.misses, 1)
      assert.equal(stats.hits, 0)
      assert.equal(stats.evictions, 0)
      assert.equal(stats.totalChunks, 2)
      assert.equal(stats.entries.length, 1)
      const entry = stats.entries[0]
      assert.equal(entry.kbId, 'kb1')
      assert.equal(entry.docCount, 1)
      assert.equal(entry.chunkCount, 2)
      assert.ok(entry.termCount > 0)
      assert.equal(Number.isFinite(entry.lastBuildMs), true)
      assert.ok(entry.lastBuildMs >= 0)

      await searcher.search({ kbId: 'kb1', query: 'alpha', mode: 'keyword', k: 5 })
      stats = searcher.getBm25CacheStats()
      assert.equal(stats.hits, 1)
      assert.equal(stats.misses, 1)
      assert.equal(stats.cachedKbs, 1)
    } finally {
      searcher.dispose()
    }
  } finally {
    env.cleanup()
  }
})
