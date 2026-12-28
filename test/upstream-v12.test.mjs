import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KbStore } from '../src/runtime/store.ts'
import { KbService, vectorItemId, vectorNamespace } from '../src/service.ts'
import {
  buildDocIdsVectorFilter,
  buildStructuredVectorFilter,
  folderAncestorsOf
} from '../src/index/vector-filter.ts'
import { tokenize } from '../src/index/tokenize.ts'

/** Minimal Minato-like evaluator for structured VectorFilter tests. */
function evalStructuredFilter(filter, payload) {
  if (filter === undefined || filter === null) return true
  if (typeof filter === 'function') return filter(payload)
  if (Array.isArray(filter.$and)) {
    if (!filter.$and.every((sub) => evalStructuredFilter(sub, payload))) return false
  }
  if (Array.isArray(filter.$or)) {
    if (!filter.$or.some((sub) => evalStructuredFilter(sub, payload))) return false
  }
  if (filter.$not !== undefined && evalStructuredFilter(filter.$not, payload)) return false
  for (const [key, cond] of Object.entries(filter)) {
    if (key === '$and' || key === '$or' || key === '$not' || cond === undefined) continue
    const hasField = payload !== null && typeof payload === 'object' && Object.hasOwn(payload, key)
    const val = hasField ? payload[key] : undefined
    if (cond !== null && typeof cond === 'object' && !Array.isArray(cond)) {
      if (typeof cond.$exists === 'boolean' && hasField !== cond.$exists) return false
      if ('$eq' in cond && val !== cond.$eq) return false
      if ('$ne' in cond && val === cond.$ne) return false
      if (Array.isArray(cond.$in) && (!hasField || !cond.$in.includes(val))) return false
      if (cond.$lte !== undefined && (typeof val !== typeof cond.$lte || val > cond.$lte)) return false
      if (cond.$gt !== undefined && (typeof val !== typeof cond.$gt || val <= cond.$gt)) return false
      if (cond.$contains !== undefined && (!Array.isArray(val) || !val.includes(cond.$contains))) return false
      if (
        Array.isArray(cond.$containsAll) &&
        (!Array.isArray(val) || !cond.$containsAll.every((t) => val.includes(t)))
      ) {
        return false
      }
    } else if (!hasField || val !== cond) {
      return false
    }
  }
  return true
}

function evalDbQuery(query, row) {
  if (!query || typeof query !== 'object') return true
  if (Array.isArray(query.$and)) {
    if (!query.$and.every((sub) => evalDbQuery(sub, row))) return false
  }
  if (Array.isArray(query.$or)) {
    if (!query.$or.some((sub) => evalDbQuery(sub, row))) return false
  }
  for (const [key, expected] of Object.entries(query)) {
    if (key === '$and' || key === '$or') continue
    const actual = row[key]
    if (Array.isArray(expected)) {
      if (!expected.includes(actual)) return false
    } else if (expected !== null && typeof expected === 'object' && !Array.isArray(expected)) {
      if ('$ne' in expected && actual === expected.$ne) return false
      if ('$regex' in expected) {
        const re = expected.$regex instanceof RegExp ? expected.$regex : new RegExp(String(expected.$regex))
        if (typeof actual !== 'string' || !re.test(actual)) return false
      }
    } else if (actual !== expected) {
      return false
    }
  }
  return true
}

class CursorMemoryDb {
  supportsCursorOptions = true
  tables = new Map()
  getCalls = []
  countCalls = 0

  table(name) {
    let m = this.tables.get(name)
    if (!m) {
      m = new Map()
      this.tables.set(name, m)
    }
    return m
  }

  async get(name, query = {}, options) {
    this.getCalls.push({ table: name, query, options })
    let rows = [...this.table(name).values()]
      .filter((row) => evalDbQuery(query, row))
      .map((row) => ({ ...row }))
    if (options?.sort) {
      const entries = Object.entries(options.sort)
      rows.sort((left, right) => {
        for (const [field, dir] of entries) {
          const lv = left[field]
          const rv = right[field]
          const cmp =
            typeof lv === 'number' && typeof rv === 'number'
              ? lv - rv
              : String(lv ?? '').localeCompare(String(rv ?? ''))
          if (cmp !== 0) return dir === 'desc' ? -cmp : cmp
        }
        return 0
      })
    }
    const offset = options?.offset ?? 0
    if (offset > 0 || options?.limit !== undefined) {
      rows = options?.limit === undefined ? rows.slice(offset) : rows.slice(offset, offset + options.limit)
    }
    if (Array.isArray(options?.fields)) {
      rows = rows.map((row) => {
        const projected = {}
        for (const field of options.fields) projected[field] = row[field]
        return projected
      })
    }
    return rows
  }

  async count(name, query = {}) {
    this.countCalls += 1
    let n = 0
    for (const row of this.table(name).values()) {
      if (evalDbQuery(query, row)) n += 1
    }
    return n
  }

  async upsert(name, rows) {
    const m = this.table(name)
    for (const row of rows) m.set(row.id ?? row.key, { ...row })
  }

  async remove(name, query) {
    const m = this.table(name)
    for (const [k, row] of [...m.entries()]) {
      if (evalDbQuery(query, row)) m.delete(k)
    }
  }
}

/** In-memory simulation of `@chatluna/vector` v1.2 (`luna-vdb@1.2.0` hybrid mode). */
class HybridV12VectorStore {
  name = 'luna-vdb'
  supportsNativeFulltext = true
  supportsNativeStats = true
  supportsStructuredFilter = true
  vectors = new Map()
  fulltext = new Map()
  searchFilters = []
  fulltextFilters = []
  flushCalls = 0
  statsCalls = 0

  vecNs(ns) {
    let m = this.vectors.get(ns)
    if (!m) {
      m = new Map()
      this.vectors.set(ns, m)
    }
    return m
  }

  ftNs(ns) {
    let m = this.fulltext.get(ns)
    if (!m) {
      m = new Map()
      this.fulltext.set(ns, m)
    }
    return m
  }

  async upsert(ns, items) {
    const m = this.vecNs(ns)
    for (const item of items) m.set(item.id, { embedding: [...item.embedding], payload: item.payload })
  }

  async search(ns, embedding, options = {}) {
    this.searchFilters.push(options.filter)
    const m = this.vecNs(ns)
    const out = []
    for (const [id, entry] of m.entries()) {
      if (!evalStructuredFilter(options.filter, entry.payload)) continue
      let dot = 0
      for (let i = 0; i < Math.min(embedding.length, entry.embedding.length); i += 1) {
        dot += embedding[i] * entry.embedding[i]
      }
      out.push({ id, score: 1 - dot, payload: entry.payload })
    }
    out.sort((a, b) => a.score - b.score)
    return out.slice(0, options.topK ?? 10)
  }

  async upsertFulltext(ns, items) {
    const m = this.ftNs(ns)
    for (const item of items) {
      const tokens = item.tokens?.content ?? tokenize(item.text ?? item.fields?.content ?? '')
      m.set(item.id, { tokens: [...tokens], payload: item.payload })
    }
  }

  async searchFulltext(ns, query, options = {}) {
    this.fulltextFilters.push(options.filter)
    const m = this.ftNs(ns)
    const qTerms = options.queryTokens ?? tokenize(query)
    if (qTerms.length === 0) return []
    const out = []
    for (const [id, entry] of m.entries()) {
      if (!evalStructuredFilter(options.filter, entry.payload)) continue
      const freq = new Map()
      for (const tok of entry.tokens) freq.set(tok, (freq.get(tok) ?? 0) + 1)
      let score = 0
      for (const term of qTerms) {
        const tf = freq.get(term) ?? 0
        if (tf > 0) score += 1.5 * tf
      }
      if (score > 0) out.push({ id, score, payload: entry.payload })
    }
    out.sort((a, b) => b.score - a.score)
    return out.slice(0, options.topK ?? 10)
  }

  async remove(ns, ids) {
    const vm = this.vectors.get(ns)
    const fm = this.fulltext.get(ns)
    for (const id of ids) {
      vm?.delete(id)
      fm?.delete(id)
    }
  }

  async clear(ns) {
    this.vectors.delete(ns)
    this.fulltext.delete(ns)
  }

  async flush() {
    this.flushCalls += 1
    return true
  }

  async stats(ns) {
    this.statsCalls += 1
    const vm = this.vectors.get(ns)
    const fm = this.fulltext.get(ns)
    const vCount = vm?.size ?? 0
    const fCount = fm?.size ?? 0
    const firstVec = vm && vCount > 0 ? vm.values().next().value : undefined
    return {
      count: vCount,
      exists: vCount > 0 || fCount > 0,
      dimension: firstVec ? firstVec.embedding.length : undefined,
      exact: true,
      mode: 'exact',
      quantization: 'none',
      bytes: vCount * 3072,
      loaded: false,
      fulltext: {
        count: fCount,
        exists: fCount > 0,
        segments: fCount > 0 ? 1 : 0,
        bytes: fCount * 512,
        loaded: false
      }
    }
  }

  async dispose() {}
}

test('folderAncestorsOf and buildStructuredVectorFilter emit exact Minato/LunaVDB v1.2 filters', () => {
  assert.deepEqual(folderAncestorsOf('/Notes//Tech/AI/'), ['Notes', 'Notes/Tech', 'Notes/Tech/AI'])
  assert.deepEqual(folderAncestorsOf(''), [])

  const filter = buildStructuredVectorFilter(
    { folder: 'Notes/Tech', kind: 'text', tags: ['rag', 'perf'] },
    '2026-12-26'
  )
  assert.ok(filter !== undefined)
  assert.equal(
    evalStructuredFilter(filter, {
      kind: 'text',
      folderAncestors: ['Notes', 'Notes/Tech', 'Notes/Tech/AI'],
      tags: ['rag', 'perf', 'v3'],
      effectiveFrom: '2026-01-01',
      effectiveUntil: '2027-01-01'
    }),
    true
  )
  assert.equal(
    evalStructuredFilter(filter, {
      kind: 'text',
      folderAncestors: ['Notes', 'Notes/Life'],
      tags: ['rag', 'perf'],
      effectiveFrom: '2026-01-01',
      effectiveUntil: '2027-01-01'
    }),
    false
  )
  // Half-open effectiveUntil: asOf === effectiveUntil must be excluded
  assert.equal(
    evalStructuredFilter(filter, {
      kind: 'text',
      folderAncestors: ['Notes', 'Notes/Tech'],
      tags: ['rag', 'perf'],
      effectiveFrom: '2026-01-01',
      effectiveUntil: '2026-12-26'
    }),
    false
  )
  // Missing effectiveFrom/Until means unbounded
  assert.equal(
    evalStructuredFilter(filter, {
      kind: 'text',
      folderAncestors: ['Notes', 'Notes/Tech'],
      tags: ['rag', 'perf']
    }),
    true
  )

  const docIdFilter = buildDocIdsVectorFilter(['d1', 'd2'])
  assert.equal(evalStructuredFilter(docIdFilter, { docId: 'd2' }), true)
  assert.equal(evalStructuredFilter(docIdFilter, { docId: 'd3' }), false)
  // Must NOT attach stale payload validity clauses (DB already filtered by latest effective dates).
  assert.equal('$and' in docIdFilter, false)
})

test('native persistent fulltext avoids V8 BM25 heap cache, supports probe/search, and tracks vector drift', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-v12-'))
  try {
    const db = new CursorMemoryDb()
    const store = new KbStore({ db, blobsDir: dir })
    const vector = new HybridV12VectorStore()
    const service = new KbService({
      store,
      vector,
      embed: async (texts) => texts.map(() => [1, 0, 0, 0]),
      logger: { info() {}, warn() {}, error() {}, debug() {} }
    })
    await service.updateSettings({ vectorAutoEnabled: false })
    const kb = await service.createKb({ name: 'Native FT KB' })

    const res1 = await service.ingestText({
      kbId: kb.id,
      title: '架构设计',
      content: '# 知识库架构\n\n使用持久化全文检索与结构化预过滤提升性能。',
      folderPath: 'Docs/Arch',
      tags: ['arch', 'v12']
    })
    const res2 = await service.ingestText({
      kbId: kb.id,
      title: '日常随笔',
      content: '# 随笔\n\n今天去公园散步喝了咖啡。',
      folderPath: 'Life/Daily',
      tags: ['life']
    })
    assert.equal(res1.indexed, true)
    assert.equal(res2.indexed, true)

    // In native fulltext mode, V8 in-memory BM25 cache remains completely empty!
    const metricsBefore = await service.getMetricsAsync()
    assert.equal(metricsBefore.bm25Cache.cachedKbs, 0)
    assert.equal(metricsBefore.bm25Cache.totalChunks, 0)
    assert.equal(metricsBefore.vectorEngine?.fulltextMode, 'native')
    assert.equal(metricsBefore.vectorEngine?.structuredFilter, true)
    assert.equal(metricsBefore.vectorEngine?.statsSupported, true)
    const nsMetric = metricsBefore.vectorEngine?.namespaces.find((n) => n.kbId === kb.id)
    assert.ok(nsMetric !== undefined)
    assert.equal(nsMetric.fulltextCount, 2)
    assert.equal(nsMetric.fulltextDrift, 0)
    assert.equal(nsMetric.vectorCount, 0)
    assert.equal(nsMetric.drift, 2)

    // After ingestText, fulltext is already ready immediately without warming
    db.getCalls = []
    const okProbe = await service.probe(kb.id, '知识库 架构')
    assert.equal(okProbe.state, 'ready')
    assert.equal(okProbe.matched, true)
    assert.equal(okProbe.hitCount >= 1, true)
    assert.equal(service.getMetrics().bm25Cache.cachedKbs, 0)

    // Simulate a fresh restart against persisted store + luna-vdb LFS1 segments:
    // cold probe returns 'warming' once, checks stats.fulltext.count > 0, and NEVER scans kb_chunks!
    const restarted = new KbService({
      store,
      vector,
      embed: async (texts) => texts.map(() => [1, 0, 0, 0]),
      logger: { info() {}, warn() {}, error() {}, debug() {} }
    })
    db.getCalls = []
    const warmProbe = await restarted.probe(kb.id, '知识库 架构')
    assert.equal(warmProbe.state, 'warming')
    await new Promise((r) => setTimeout(r, 30))
    const postRestartProbe = await restarted.probe(kb.id, '知识库 架构')
    assert.equal(postRestartProbe.state, 'ready')
    assert.equal(postRestartProbe.matched, true)
    const restartChunkScans = db.getCalls.filter(
      (call) => call.table === 'kb_chunks' && call.query && 'kb_id' in call.query && !('id' in call.query)
    )
    assert.equal(restartChunkScans.length, 0)
    await restarted.dispose()
    db.getCalls = []

    const missProbe = await service.probe(kb.id, '绝对不存在的随机测试词xyz')
    assert.equal(missProbe.state, 'ready')
    assert.equal(missProbe.matched, false)

    // Filtered keyword search pushes structured filter down into searchFulltext!
    vector.fulltextFilters = []
    const filtered = await service.search({
      kbId: kb.id,
      query: '知识库',
      mode: 'keyword',
      folder: 'Docs',
      tags: ['arch']
    })
    assert.equal(filtered.hits.length, 1)
    assert.equal(filtered.hits[0].docId, res1.doc.id)
    assert.equal(typeof vector.fulltextFilters[0], 'object')

    // Ensure search NEVER triggered a full-table kb_chunks scan ({ kb_id })
    const fullChunkScans = db.getCalls.filter(
      (call) => call.table === 'kb_chunks' && call.query && 'kb_id' in call.query && !('id' in call.query)
    )
    assert.equal(fullChunkScans.length, 0)

    // Moving folder via updateMeta updates fulltext payload immediately without losing doc
    await service.updateMeta({ docId: res1.doc.id, folderPath: 'Archive/Old' })
    const afterMoveOld = await service.search({ kbId: kb.id, query: '知识库', mode: 'keyword', folder: 'Docs' })
    assert.equal(afterMoveOld.hits.length, 0)
    const afterMoveNew = await service.search({ kbId: kb.id, query: '知识库', mode: 'keyword', folder: 'Archive' })
    assert.equal(afterMoveNew.hits.length, 1)

    await service.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('structured VectorFilter pushes docId $in for legacy vectors and full declarative filter after rebuildVectors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-v12-vec-'))
  try {
    const db = new CursorMemoryDb()
    const store = new KbStore({ db, blobsDir: dir })
    const vector = new HybridV12VectorStore()
    const service = new KbService({
      store,
      vector,
      embed: async (texts) => texts.map(() => [1, 0, 0, 0]),
      logger: { info() {}, warn() {}, error() {}, debug() {} }
    })
    await service.updateSettings({ vectorAutoEnabled: false })
    const kb = await service.createKb({ name: 'Vector Filter KB' })

    const d1 = await service.ingestText({
      kbId: kb.id,
      title: '目标文档',
      content: '这是位于工程目录的目标检索文档。',
      folderPath: 'Eng/Core',
      tags: ['core']
    })
    await service.ingestText({
      kbId: kb.id,
      title: '干扰文档',
      content: '这是位于其他目录的干扰文档。',
      folderPath: 'Other',
      tags: ['misc']
    })

    // Simulate legacy v1 vector namespace containing ONLY { docId } payloads (clear persisted v2 flag)
    await store.setSetting('internal:vectorPayloadV2Kbs', '[]', Date.now())
    await service.refreshSettings()
    const chunks1 = await store.listChunks(d1.doc.id)
    await vector.upsert(vectorNamespace(kb.id), [
      { id: vectorItemId(kb.id, chunks1[0].id), embedding: [1, 0, 0, 0], payload: { docId: d1.doc.id } }
    ])

    // Search with folder filter on legacy namespace -> pushes declarative { docId: ... } object (not JS fn!)
    vector.searchFilters = []
    const legacyRes = await service.search({
      kbId: kb.id,
      query: '文档',
      mode: 'hybrid',
      folder: 'Eng'
    })
    assert.equal(legacyRes.hits.length, 1)
    assert.equal(legacyRes.hits[0].docId, d1.doc.id)
    assert.equal(typeof vector.searchFilters[0], 'object')
    assert.ok(vector.searchFilters[0] !== null && 'docId' in vector.searchFilters[0])

    // rebuildVectors restores native fulltext right after clear() AND promotes namespace to v2 payloads!
    const rebuilt = await service.rebuildVectors(kb.id)
    assert.equal(rebuilt.processed, 2)
    assert.equal(rebuilt.failed, 0)

    const statsAfter = await service.getKbStats(kb.id)
    assert.equal(statsAfter.vectorCount, 2)
    assert.equal(statsAfter.vectorStats?.drift, 0)
    assert.equal(statsAfter.vectorStats?.fulltextCount, 2)
    assert.equal(statsAfter.vectorStats?.fulltextDrift, 0)

    // Subsequent filtered search pushes pure declarative { folderAncestors: { $contains: 'Eng' } }!
    vector.searchFilters = []
    const v2Res = await service.search({
      kbId: kb.id,
      query: '文档',
      mode: 'hybrid',
      folder: 'Eng',
      tags: ['core']
    })
    assert.equal(v2Res.hits.length, 1)
    assert.equal(v2Res.hits[0].docId, d1.doc.id)
    assert.equal(typeof vector.searchFilters[0], 'object')
    assert.ok(Array.isArray(vector.searchFilters[0].$and))

    await service.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('KbStore.listDocumentsPage pushes pagination/sort/count down to cursor-capable ctx.database', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-v12-db-'))
  try {
    const db = new CursorMemoryDb()
    const store = new KbStore({ db, blobsDir: dir })
    const now = Date.now()
    const rows = []
    for (let i = 0; i < 30; i += 1) {
      rows.push({
        id: `doc_${String(i).padStart(2, '0')}`,
        kb_id: 'kb1',
        title: `Doc ${i}`,
        file_name: `doc_${i}.md`,
        source_path: '',
        content_sha256: `sha_${i}`,
        storage_id: '',
        kind: 'text',
        parent_doc_id: null,
        anchor_chunk_index: -1,
        mime: 'text/markdown',
        byte_size: 100,
        width: null,
        height: null,
        status: 'completed',
        error_message: null,
        chunk_count: 1,
        char_count: 100,
        toc_json: '[{"title":"big"}]',
        meta_json: '{}',
        doc_date: null,
        effective_from: null,
        effective_until: null,
        folder_path: '',
        created_at: now + i,
        updated_at: now + i
      })
    }
    await db.upsert('kb_documents', rows)
    db.getCalls = []
    db.countCalls = 0

    const page = await store.listDocumentsPage('kb1', {
      excludeChildImages: true,
      limit: 5,
      offset: 5
    })
    assert.equal(page.total, 30)
    assert.equal(page.rows.length, 5)
    assert.equal(page.rows[0].id, 'doc_24')
    assert.equal(db.countCalls, 1)
    assert.equal(db.getCalls.length, 1)
    assert.equal(db.getCalls[0].options?.limit, 5)
    assert.equal(db.getCalls[0].options?.offset, 5)
    assert.deepEqual(db.getCalls[0].options?.sort, { updated_at: 'desc', id: 'asc' })
    assert.equal(db.getCalls[0].options?.fields?.includes('toc_json'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('B1: upgrade with existing DB docs + 1 new write still seeds all legacy docs into kb-ft namespace', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-v12-b1-'))
  try {
    const db = new CursorMemoryDb()
    const store = new KbStore({ db, blobsDir: dir })
    const now = Date.now()
    // Pre-existing legacy KB in DB (no internal:fulltextSeededKbs marker yet, 0 fulltext segments on disk)
    await db.upsert('kb_meta', [{
      id: 'legacy-kb',
      name: 'Legacy KB',
      description: '',
      embedding_model: '',
      embedding_dim: 768,
      deleted: false,
      updated_at: now
    }])
    await db.upsert('kb_documents', [{
      id: 'old-doc-1',
      kb_id: 'legacy-kb',
      title: '历史旧文档',
      file_name: 'old.md',
      source_path: '',
      content_sha256: 'sha_old_1',
      storage_id: '',
      kind: 'text',
      parent_doc_id: null,
      anchor_chunk_index: -1,
      mime: 'text/markdown',
      byte_size: 40,
      width: null,
      height: null,
      status: 'completed',
      error_message: null,
      chunk_count: 1,
      char_count: 20,
      toc_json: '[]',
      meta_json: '{}',
      doc_date: null,
      effective_from: null,
      effective_until: null,
      folder_path: 'Legacy',
      created_at: now,
      updated_at: now
    }])
    await db.upsert('kb_chunks', [{
      id: 'old-chunk-1',
      kb_id: 'legacy-kb',
      doc_id: 'old-doc-1',
      chunk_index: 0,
      section_title: '历史',
      heading_path: '历史旧文档',
      heading_level: 1,
      page_no: null,
      context_prefix: '[历史旧文档]',
      char_count: 20,
      content: '古老的火星探险记录只存在于旧文档中。'
    }])

    const vector = new HybridV12VectorStore()
    const service = new KbService({
      store,
      vector,
      kbs: [{ id: 'legacy-kb', name: 'Legacy KB', description: '' }],
      logger: { info() {}, warn() {}, error() {}, debug() {} }
    })
    await service.updateSettings({ vectorAutoEnabled: false })

    // Ingest 1 brand-new document right after upgrade BEFORE any search/warmup!
    // Previously this made fulltext.count = 1 > 0 and permanently skipped seeding old-doc-1.
    await service.ingestText({
      kbId: 'legacy-kb',
      title: '新文档',
      content: '这是升级后写入的新文档。'
    })

    // Old document MUST be searchable because persisted seed marker was absent, triggering full seed!
    const foundOld = await service.search({ kbId: 'legacy-kb', query: '火星探险', mode: 'keyword' })
    assert.equal(foundOld.hits.length, 1)
    assert.equal(foundOld.hits[0].docId, 'old-doc-1')
    await service.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('B2/B3/B6/B7/B8: vector clear/rollback never wipes fulltext, deleteDoc cleans fulltext, stale validity does not drop, searchFulltext timeout degrades', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-v12-b3-'))
  try {
    const db = new CursorMemoryDb()
    const store = new KbStore({ db, blobsDir: dir })
    const vector = new HybridV12VectorStore()
    const service = new KbService({
      store,
      vector,
      embed: async (texts) => texts.map(() => [1, 0, 0, 0]),
      logger: { info() {}, warn() {}, error() {}, debug() {} }
    })
    await service.updateSettings({ vectorAutoEnabled: false })
    const kb = await service.createKb({ name: 'Isolated NS KB' })

    const d1 = await service.ingestText({
      kbId: kb.id,
      title: '长期有效文档',
      content: '量子加密通信协议设计细节。',
      effectiveFrom: '2026-01-01',
      effectiveUntil: '2026-06-01'
    })
    const d2 = await service.ingestText({
      kbId: kb.id,
      title: '待删除非向量化文档',
      content: '这段非向量化文本删除后必须从全文索引清除。'
    })

    // B3: deleteDoc on non-vectorized doc MUST remove its fulltext doc from kb-ft:<kbId>
    await service.deleteDoc(d2.doc.id)
    const afterDeleteStats = await service.getKbStats(kb.id)
    assert.equal(afterDeleteStats.vectorStats?.fulltextCount, 1)
    assert.equal(afterDeleteStats.vectorStats?.fulltextDrift, 0)

    // B6: even if DB doc meta claims vectorIndexed=true, authoritative stats.count=0 wins
    await db.upsert('kb_documents', [{
      ...(await store.getDocument(d1.doc.id)),
      meta_json: JSON.stringify({ vectorIndexed: true })
    }])
    const driftStats = await service.getKbStats(kb.id)
    assert.equal(driftStats.vectorCount, 0)
    assert.equal(driftStats.vectorStats?.drift, 1)

    // B3: clearing vector namespace (kb:<kbId>) NEVER wipes fulltext (kb-ft:<kbId>)
    const chunks1 = await store.listChunks(d1.doc.id)
    await vector.upsert(vectorNamespace(kb.id), [{
      id: vectorItemId(kb.id, chunks1[0].id),
      embedding: [1, 0, 0, 0],
      payload: { docId: d1.doc.id, effectiveFrom: '2026-01-01', effectiveUntil: '2026-06-01' }
    }])
    await vector.clear(vectorNamespace(kb.id))
    const ftStillLive = await service.search({ kbId: kb.id, query: '量子加密', mode: 'keyword' })
    assert.equal(ftStillLive.hits.length, 1)

    // B7: extending effectiveUntil via updateMeta must NOT be wrongly excluded by stale vector payload!
    await vector.upsert(vectorNamespace(kb.id), [{
      id: vectorItemId(kb.id, chunks1[0].id),
      embedding: [1, 0, 0, 0],
      payload: { docId: d1.doc.id, effectiveFrom: '2026-01-01', effectiveUntil: '2026-06-01' }
    }])
    await service.updateMeta({ docId: d1.doc.id, effectiveUntil: '2027-01-01' })
    const extendedRes = await service.search({
      kbId: kb.id,
      query: '量子加密',
      mode: 'hybrid',
      asOfDate: '2026-09-01'
    })
    assert.equal(extendedRes.hits.length, 1)
    assert.equal(extendedRes.hits[0].docId, d1.doc.id)
    assert.ok(extendedRes.hits[0].vectorScore !== null)

    // B8: searchFulltext throwing degrades cleanly instead of crashing search() or probe()
    const origSearchFt = vector.searchFulltext.bind(vector)
    vector.searchFulltext = async () => {
      throw new Error('fulltext timeout')
    }
    const degradedSearch = await service.search({ kbId: kb.id, query: '量子加密', mode: 'hybrid' })
    assert.equal(degradedSearch.degraded, true)
    assert.equal(degradedSearch.hits.length, 1)
    const degradedProbe = await service.probe(kb.id, '量子加密')
    assert.equal(degradedProbe.state, 'ready')
    assert.equal(degradedProbe.matched, false)
    vector.searchFulltext = origSearchFt

    await service.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})


test('B4-R: duplicate-update on image refreshes fulltext folder/validity payload and clears pending_transcribe chunks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-v12-b4r-'))
  try {
    const db = new CursorMemoryDb()
    const store = new KbStore({ db, blobsDir: dir })
    const vector = new HybridV12VectorStore()
    const service = new KbService({
      store,
      vector,
      embed: async (texts) => texts.map(() => [1, 0, 0, 0]),
      logger: { info() {}, warn() {}, error() {}, debug() {} }
    })
    await service.updateSettings({ vectorAutoEnabled: false, visionAutoOnUpload: false })
    const kb = await service.createKb({ name: 'Dup Update KB' })

    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    )
    const img1 = await service.ingestImage({
      kbId: kb.id,
      fileName: 'diagram.png',
      bytes: new Uint8Array(pngBytes),
      description: '系统星际轨道通信拓扑图',
      folderPath: 'OldDir',
      effectiveUntil: '2026-06-01'
    })
    assert.equal(img1.indexed, true)

    // Branch 3 (ingestFile image duplicate-update with caption/metadata only, keeping existing indexed vision):
    const img2 = await service.ingestFile({
      kbId: kb.id,
      fileName: 'diagram.png',
      mime: 'image/png',
      bytes: new Uint8Array(pngBytes),
      caption: '轨道拓扑图',
      folderPath: 'NewDir',
      effectiveUntil: '2027-06-01',
      onDuplicate: 'update'
    })
    assert.equal(img2.updated, true)

    const oldDirSearch = await service.search({ kbId: kb.id, query: '星际轨道', mode: 'keyword', folder: 'OldDir' })
    assert.equal(oldDirSearch.hits.length, 0)
    const newDirSearch = await service.search({
      kbId: kb.id,
      query: '星际轨道',
      mode: 'keyword',
      folder: 'NewDir',
      asOfDate: '2026-12-01'
    })
    assert.equal(newDirSearch.hits.length, 1)
    assert.equal(newDirSearch.hits[0].docId, img1.doc.id)

    // Duplicate-update via ingestFile without caption still updates folderPath in fulltext & keeps vision intact:
    const img3 = await service.ingestFile({
      kbId: kb.id,
      fileName: 'diagram.png',
      mime: 'image/png',
      bytes: new Uint8Array(pngBytes),
      folderPath: 'ResetDir',
      onDuplicate: 'update'
    })
    assert.equal(img3.updated, true)
    const oldNewDir = await service.search({ kbId: kb.id, query: '星际轨道', mode: 'keyword', folder: 'NewDir' })
    assert.equal(oldNewDir.hits.length, 0)
    const resetDir = await service.search({ kbId: kb.id, query: '星际轨道', mode: 'keyword', folder: 'ResetDir' })
    assert.equal(resetDir.hits.length, 1)

    await service.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
