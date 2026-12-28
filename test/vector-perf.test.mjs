import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KbStore } from '../src/runtime/store.ts'
import { KbService } from '../src/service.ts'
import { Eg2EmbedRouter, eg2RequestTimeoutMs } from '../src/runtime/embed-router.ts'
import {
  VECTOR_SYNC_MAX_BATCH_CHARS,
  VECTOR_SYNC_MAX_BATCH_CHUNKS,
  VECTOR_SYNC_PENDING_LIMIT,
  VectorSyncManager
} from '../src/index/vector-sync.ts'

const DIM = 768

function basisVector(index = 0) {
  const vector = new Array(DIM).fill(0)
  vector[index % DIM] = 1
  return vector
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

async function waitUntil(check, timeoutMs = 3000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await check()) return
    if (Date.now() > deadline) throw new Error(`waitUntil timed out: ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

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

  async get(name, query = {}, options = {}) {
    const rows = this.rows(name).filter((row) => matchesQuery(query, row))
    const limit = typeof options?.limit === 'number' ? Math.max(0, Math.trunc(options.limit)) : undefined
    return limit === undefined ? rows : rows.slice(0, limit)
  }

  async upsert(name, rows) {
    for (const row of rows) this.table(name).set(row.id ?? row.key, { ...row })
  }

  async remove(name, query) {
    const table = this.table(name)
    for (const [key, row] of [...table.entries()]) {
      if (matchesQuery(query, row)) table.delete(key)
    }
  }
}

function matchesQuery(query, row) {
  for (const [key, expected] of Object.entries(query ?? {})) {
    if (key === '$and') {
      if (!Array.isArray(expected) || !expected.every((clause) => matchesQuery(clause, row))) return false
      continue
    }
    if (key === '$or') {
      if (!Array.isArray(expected) || !expected.some((clause) => matchesQuery(clause, row))) return false
      continue
    }
    if (expected instanceof RegExp) {
      if (!expected.test(String(row[key] ?? ''))) return false
      continue
    }
    if (
      expected !== null &&
      typeof expected === 'object' &&
      !Array.isArray(expected) &&
      '$regex' in expected
    ) {
      const pattern = expected.$regex
      if (pattern instanceof RegExp) {
        if (!pattern.test(String(row[key] ?? ''))) return false
      } else if (typeof pattern === 'string') {
        if (!new RegExp(pattern).test(String(row[key] ?? ''))) return false
      } else {
        return false
      }
      continue
    }
    if (Array.isArray(expected)) {
      if (!expected.includes(row[key])) return false
    } else if (row[key] !== expected) {
      return false
    }
  }
  return true
}

class FakeVectorStore {
  name = 'test-vector'
  namespaces = new Map()
  clearCalls = 0
  removeCalls = 0
  upsertCalls = 0
  upsertedIds = []

  ns(ns) {
    let map = this.namespaces.get(ns)
    if (map === undefined) {
      map = new Map()
      this.namespaces.set(ns, map)
    }
    return map
  }

  ids(ns) {
    return [...this.ns(ns).keys()]
  }

  async upsert(ns, items) {
    this.upsertCalls += 1
    for (const item of items) {
      this.upsertedIds.push(item.id)
      this.ns(ns).set(item.id, { embedding: [...item.embedding], payload: item.payload })
    }
  }

  async search(ns, embedding, options = {}) {
    const results = []
    for (const [id, item] of this.ns(ns)) {
      if (options.filter !== undefined && !options.filter(item.payload)) continue
      results.push({ id, score: 0, payload: item.payload })
    }
    return results.slice(0, options.topK ?? 10)
  }

  async remove(ns, ids) {
    this.removeCalls += 1
    const map = this.ns(ns)
    for (const id of ids) map.delete(id)
  }

  async clear(ns) {
    this.clearCalls += 1
    this.namespaces.delete(ns)
  }

  async dispose() {}
}

function setupService(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-v3-vector-perf-'))
  const db = new MemoryDb()
  let idSeq = 0
  const store = new KbStore({
    db,
    blobsDir: join(dir, 'blobs'),
    newId: () => `id-${++idSeq}`
  })
  const vector = new FakeVectorStore()
  const kbs = options.kbs ?? [
    { id: 'kb1', name: 'KB1', description: '', embeddingModel: 'test:embed', embeddingDim: 3 }
  ]
  const { kbs: _ignoredKbs, ...rest } = options
  const service = new KbService({
    store,
    vector,
    kbs,
    defaultKbId: kbs[0]?.id ?? 'kb1',
    embeddingModel: 'test:embed',
    embeddingDim: 3,
    ...rest
  })
  return {
    dir,
    db,
    store,
    vector,
    service,
    cleanup() {
      service.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

function buildDocRow(id, kbId, overrides = {}) {
  return {
    id,
    kb_id: kbId,
    title: overrides.title ?? `Doc ${id}`,
    file_name: `${id}.md`,
    source_path: '',
    folder_path: '',
    content_sha256: '',
    storage_id: id,
    kind: 'text',
    mime: 'text/markdown',
    byte_size: 32,
    status: 'completed',
    error_message: null,
    chunk_count: overrides.chunk_count ?? 0,
    char_count: overrides.char_count ?? 32,
    toc_json: '[]',
    doc_date: null,
    effective_from: null,
    effective_until: null,
    parent_doc_id: null,
    anchor_chunk_index: -1,
    created_at: 1,
    updated_at: 1,
    meta_json: JSON.stringify({ vectorIndexed: false }),
    ...overrides
  }
}

async function seedDoc(env, options) {
  const kbId = options.kbId ?? 'kb1'
  const id = options.id
  const title = options.title ?? `Doc ${id}`
  const contents = options.contents ?? ['chunk content']
  const drafts = contents.map((content, index) => ({
    id: `${id}-chunk-${index}`,
    section_title: title,
    heading_path: title,
    heading_level: 1,
    page_no: null,
    context_prefix: `[${title} | ${index}]`,
    char_count: content.length,
    content
  }))
  await env.store.upsertDocument(buildDocRow(id, kbId, {
    title,
    chunk_count: drafts.length,
    char_count: contents.reduce((sum, content) => sum + content.length, 0),
    meta_json: JSON.stringify({ vectorIndexed: false })
  }))
  await env.store.replaceChunks(kbId, id, drafts)
  return env.store.listChunks(id)
}

function createSyncStore() {
  const docs = new Map()
  const chunkRows = new Map()
  return {
    docs,
    addDoc(id, overrides = {}) {
      const doc = {
        id,
        kb_id: 'kb-1',
        title: `Doc ${id}`,
        file_name: `${id}.md`,
        source_path: '',
        folder_path: '',
        content_sha256: '',
        storage_id: id,
        kind: 'text',
        mime: 'text/markdown',
        byte_size: 16,
        status: 'completed',
        error_message: null,
        chunk_count: 0,
        char_count: 16,
        toc_json: '[]',
        doc_date: null,
        effective_from: null,
        effective_until: null,
        parent_doc_id: null,
        anchor_chunk_index: -1,
        created_at: 1,
        updated_at: 1,
        meta_json: JSON.stringify({ vectorIndexed: false, vectorPending: true }),
        ...overrides
      }
      docs.set(id, doc)
      return doc
    },
    setChunks(docId, contents, idPrefix = docId) {
      const doc = docs.get(docId)
      const rows = contents.map((content, index) => ({
        id: `${idPrefix}-c${index}`,
        kb_id: doc?.kb_id ?? 'kb-1',
        doc_id: docId,
        chunk_index: index,
        section_title: 'Section',
        heading_path: 'Section',
        heading_level: 1,
        page_no: null,
        context_prefix: '[Doc]',
        char_count: content.length,
        content
      }))
      chunkRows.set(docId, rows)
      if (doc !== undefined) doc.chunk_count = rows.length
      return rows
    },
    row(docId) {
      return docs.get(docId)
    },
    async getDocument(id) {
      const doc = docs.get(id)
      return doc === undefined ? undefined : { ...doc }
    },
    async listChunks(docId) {
      return (chunkRows.get(docId) ?? []).map((row) => ({ ...row }))
    },
    async updateDocument(id, patch) {
      const doc = docs.get(id)
      if (doc === undefined) return undefined
      Object.assign(doc, patch)
      return { ...doc }
    },
    async listChildAssets() {
      return []
    }
  }
}

function createSyncVector() {
  const namespaces = new Map()
  return {
    namespaces,
    async upsert(ns, items) {
      let map = namespaces.get(ns)
      if (map === undefined) {
        map = new Map()
        namespaces.set(ns, map)
      }
      for (const item of items) map.set(item.id, { embedding: item.embedding, payload: item.payload })
    },
    async remove(ns, ids) {
      const map = namespaces.get(ns)
      if (map === undefined) return
      for (const id of ids) map.delete(id)
    },
    ids(ns) {
      return [...(namespaces.get(ns)?.keys() ?? [])]
    }
  }
}

test('VectorSyncManager auto-batches a 600-chunk document within maxBatchChunks and completes', async () => {
  const store = createSyncStore()
  store.addDoc('doc-1')
  store.setChunks('doc-1', Array.from({ length: 600 }, (_, index) => `chunk-${index} body`))
  const vector = createSyncVector()
  const batches = []
  const warnings = []
  const updates = []
  const manager = new VectorSyncManager({
    store,
    vector,
    embedTexts: async (_kbId, _doc, texts) => {
      batches.push(texts.length)
      return texts.map(() => [1, 0, 0])
    },
    onDocUpdated: (_kbId, doc) => {
      updates.push(doc)
    },
    warn: (message) => {
      warnings.push(message)
    },
    runExclusive: (_kbId, task) => task()
  })

  assert.equal(manager.schedule({ kbId: 'kb-1', docId: 'doc-1', vectorize: true }), true)
  await waitUntil(() => manager.getStats().completedCount === 1, 3000, '600-chunk sync completion')

  assert.equal(batches.length, Math.ceil(600 / VECTOR_SYNC_MAX_BATCH_CHUNKS))
  assert.ok(batches.every((size) => size > 0 && size <= VECTOR_SYNC_MAX_BATCH_CHUNKS))
  assert.equal(batches.reduce((sum, size) => sum + size, 0), 600)
  assert.equal(warnings.length, 0)
  assert.equal(vector.ids('kb:kb-1').length, 600)
  assert.equal(updates.length, 1)
  const meta = JSON.parse(store.row('doc-1').meta_json)
  assert.equal(meta.vectorIndexed, true)
  assert.equal('vectorPending' in meta, false)
  assert.deepEqual(manager.getStats(), {
    activeCount: 0,
    pendingCount: 0,
    completedCount: 1,
    failedCount: 0,
    droppedCount: 0
  })
})

test('VectorSyncManager enforces maxBatchChars across batched embed calls', async () => {
  const store = createSyncStore()
  store.addDoc('doc-1')
  store.setChunks('doc-1', Array.from({ length: 50 }, () => 'x'.repeat(3000)))
  const vector = createSyncVector()
  const batchChars = []
  const manager = new VectorSyncManager({
    store,
    vector,
    embedTexts: async (_kbId, _doc, texts) => {
      batchChars.push(texts.reduce((sum, text) => sum + text.length, 0))
      return texts.map(() => [1, 0, 0])
    },
    onDocUpdated: () => {},
    warn: () => {},
    runExclusive: (_kbId, task) => task()
  })

  manager.schedule({ kbId: 'kb-1', docId: 'doc-1', vectorize: true })
  await waitUntil(() => manager.getStats().completedCount === 1, 3000, 'char-limited sync completion')

  assert.ok(batchChars.length >= 2)
  assert.ok(batchChars.every((chars) => chars <= VECTOR_SYNC_MAX_BATCH_CHARS))
  assert.equal(vector.ids('kb:kb-1').length, 50)
})

test('VectorSyncManager enforces per-document generation ordering for stale in-flight jobs', async () => {
  const store = createSyncStore()
  store.addDoc('doc-1')
  const oldChunks = store.setChunks('doc-1', ['old chunk alpha', 'old chunk beta'])
  const vector = createSyncVector()
  const warnings = []
  const gate = Promise.withResolvers()
  const firstEmbedStarted = Promise.withResolvers()
  let embedCalls = 0
  const manager = new VectorSyncManager({
    store,
    vector,
    embedTexts: async (_kbId, _doc, texts) => {
      embedCalls += 1
      if (embedCalls === 1) {
        firstEmbedStarted.resolve()
        await gate.promise
      }
      return texts.map(() => [1, 0, 0])
    },
    onDocUpdated: () => {},
    warn: (message) => {
      warnings.push(message)
    },
    runExclusive: (_kbId, task) => task()
  })

  manager.schedule({ kbId: 'kb-1', docId: 'doc-1', vectorize: true })
  await firstEmbedStarted.promise
  const newChunks = store.setChunks('doc-1', ['new chunk gamma'], 'new-doc-1')
  assert.equal(manager.schedule({ kbId: 'kb-1', docId: 'doc-1', vectorize: true }), true)
  gate.resolve()

  await waitUntil(() => manager.getStats().completedCount === 2, 3000, 'superseded sync completion')
  assert.equal(warnings.length, 0)
  assert.deepEqual(vector.ids('kb:kb-1'), newChunks.map((chunk) => `kb:kb-1:${chunk.id}`))
  for (const chunk of oldChunks) {
    assert.equal(vector.ids('kb:kb-1').includes(`kb:kb-1:${chunk.id}`), false)
  }
  const meta = JSON.parse(store.row('doc-1').meta_json)
  assert.equal(meta.vectorIndexed, true)
  assert.equal(manager.getStats().failedCount, 0)
  assert.equal(manager.getStats().droppedCount, 0)
})

test('VectorSyncManager getStats tracks failures and queue-full drops', async () => {
  const store = createSyncStore()
  store.addDoc('failed-doc')
  store.setChunks('failed-doc', ['boom'])
  const vector = createSyncVector()
  const warnings = []
  const failing = new VectorSyncManager({
    store,
    vector,
    embedTexts: async () => {
      throw new Error('embed provider exploded')
    },
    onDocUpdated: () => {},
    warn: (message) => {
      warnings.push(message)
    },
    runExclusive: (_kbId, task) => task()
  })
  failing.schedule({ kbId: 'kb-1', docId: 'failed-doc', vectorize: true })
  await waitUntil(() => failing.getStats().failedCount === 1, 3000, 'failed sync stat')
  assert.equal(failing.getStats().completedCount, 0)
  assert.equal(vector.ids('kb:kb-1').length, 0)
  assert.ok(warnings.some((message) => message.includes('vector sync failed')))
  assert.equal(JSON.parse(store.row('failed-doc').meta_json).vectorPending, true)

  const floodStore = createSyncStore()
  const docCount = VECTOR_SYNC_PENDING_LIMIT + 10
  for (let index = 0; index < docCount; index += 1) {
    const id = `flood-${index}`
    floodStore.addDoc(id)
    floodStore.setChunks(id, [`content ${index}`])
  }
  const gate = Promise.withResolvers()
  const started = Promise.withResolvers()
  let embedCalls = 0
  const floodWarnings = []
  const flooding = new VectorSyncManager({
    store: floodStore,
    vector: createSyncVector(),
    embedTexts: async (_kbId, _doc, texts) => {
      embedCalls += 1
      if (embedCalls === 2) started.resolve()
      await gate.promise
      return texts.map(() => [1, 0, 0])
    },
    onDocUpdated: () => {},
    warn: (message) => {
      floodWarnings.push(message)
    },
    runExclusive: (_kbId, task) => task()
  })
  let accepted = 0
  let rejected = 0
  for (let index = 0; index < docCount; index += 1) {
    if (flooding.schedule({ kbId: 'kb-1', docId: `flood-${index}`, vectorize: true })) accepted += 1
    else rejected += 1
  }
  await started.promise
  const busy = flooding.getStats()
  assert.equal(busy.activeCount, 2)
  assert.equal(busy.pendingCount, VECTOR_SYNC_PENDING_LIMIT)
  assert.equal(busy.droppedCount, rejected)
  assert.equal(accepted + rejected, docCount)
  assert.ok(rejected >= 5)
  gate.resolve()
  await waitUntil(() => flooding.getStats().completedCount === accepted, 5000, 'flood drain')
  assert.equal(flooding.getStats().pendingCount, 0)
  assert.equal(flooding.getStats().failedCount, 0)
  assert.ok(floodWarnings.some((message) => message.includes('vector sync queue full')))
})

test('rebuildVectors cross-doc batches 50 docs x 3 chunks into at most 5 embed calls', async () => {
  let inflight = 0
  let maxInflight = 0
  const embedCalls = []
  const embed = async (texts) => {
    inflight += 1
    maxInflight = Math.max(maxInflight, inflight)
    embedCalls.push(texts.length)
    await new Promise((resolve) => setTimeout(resolve, 2))
    inflight -= 1
    return texts.map(() => [1, 0, 0])
  }
  const env = setupService({ embed })
  try {
    for (let index = 0; index < 50; index += 1) {
      await seedDoc(env, {
        id: `doc-${index}`,
        title: `Doc ${index}`,
        contents: [`alpha ${index} one`, `alpha ${index} two`, `alpha ${index} three`]
      })
    }

    const result = await env.service.rebuildVectors('kb1')

    assert.deepEqual(result, { processed: 50, failed: 0, chunks: 150 })
    assert.ok(embedCalls.length <= 5, `expected <= 5 embed calls, got ${embedCalls.length}`)
    assert.equal(embedCalls.reduce((sum, size) => sum + size, 0), 150)
    assert.ok(embedCalls.every((size) => size <= 32))
    assert.ok(maxInflight >= 2, `expected pipeline concurrency, maxInflight=${maxInflight}`)
    assert.equal(env.vector.ids('kb:kb1').length, 150)
    for (const doc of await env.store.listDocuments('kb1')) {
      assert.equal(JSON.parse(doc.meta_json).vectorIndexed, true)
    }
  } finally {
    env.cleanup()
  }
})

test('rebuildVectors isolates a failing document after batch failure and reports failure details', async () => {
  const failures = []
  const progress = []
  const warnings = []
  const embedCalls = []
  const embed = async (texts) => {
    embedCalls.push(texts.length)
    if (texts.some((text) => text.includes('POISON'))) throw new Error('poison document failed embedding')
    return texts.map(() => [1, 0, 0])
  }
  const env = setupService({
    embed,
    logger: {
      warn(message) {
        warnings.push(message)
      }
    }
  })
  try {
    await seedDoc(env, { id: 'doc-good-a', title: 'Good A', contents: ['good a1', 'good a2'] })
    await seedDoc(env, { id: 'doc-bad', title: 'Bad Doc', contents: ['POISON b1', 'POISON b2'] })
    await seedDoc(env, { id: 'doc-good-b', title: 'Good B', contents: ['good b1', 'good b2'] })

    const result = await env.service.rebuildVectors('kb1', {
      onProgress: (update) => {
        progress.push(update.current ?? 0)
      },
      onFailure: (failure) => {
        failures.push(failure)
      }
    })

    assert.deepEqual(result, { processed: 2, failed: 1, chunks: 4 })
    assert.deepEqual(failures, [
      { docId: 'doc-bad', title: 'Bad Doc', reason: 'poison document failed embedding' }
    ])
    assert.ok(progress.includes(3))
    assert.ok(warnings.some((message) => message.includes('doc-bad')))
    assert.ok(embedCalls.length >= 2)
    assert.equal(JSON.parse((await env.store.getDocument('doc-bad')).meta_json).vectorIndexed, false)
    assert.equal(JSON.parse((await env.store.getDocument('doc-good-a')).meta_json).vectorIndexed, true)
    assert.equal(JSON.parse((await env.store.getDocument('doc-good-b')).meta_json).vectorIndexed, true)
    assert.equal(env.vector.ids('kb:kb1').length, 4)
  } finally {
    env.cleanup()
  }
})

test('rebuildVectors removes vectors upserted by earlier batches when a later batch fails', async () => {
  const failures = []
  const embed = async (texts) => {
    if (texts.some((text) => text.includes('POISON'))) throw new Error('later batch failed')
    return texts.map(() => [1, 0, 0])
  }
  const env = setupService({
    embed,
    logger: {
      warn() {}
    }
  })
  try {
    const contents = [
      ...Array.from({ length: 32 }, (_, index) => `good chunk ${index}`),
      ...Array.from({ length: 8 }, (_, index) => `POISON chunk ${index}`)
    ]
    const chunks = await seedDoc(env, { id: 'multi-batch-doc', title: 'Multi Batch', contents })
    assert.equal(chunks.length, 40)

    const result = await env.service.rebuildVectors('kb1', {
      onFailure: (failure) => {
        failures.push(failure)
      }
    })

    assert.deepEqual(result, { processed: 0, failed: 1, chunks: 0 })
    assert.equal(failures.length, 1)
    assert.equal(failures[0].docId, 'multi-batch-doc')
    assert.equal(failures[0].reason, 'later batch failed')
    assert.equal(
      env.vector.ids('kb:kb1').length,
      0,
      'vectors from the successful earlier batch must be removed'
    )
    const meta = JSON.parse((await env.store.getDocument('multi-batch-doc')).meta_json)
    assert.equal(meta.vectorIndexed, false)
  } finally {
    env.cleanup()
  }
})

function createRouterFetch(nodeBHealth = 'ok', embedHandler) {
  const calls = []
  async function fetchImpl(input, init = {}) {
    const url = String(input)
    calls.push({ url, method: init.method ?? 'GET', body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined })
    if (url.endsWith('/health')) {
      if (url.startsWith('http://node-b.test') && nodeBHealth !== 'ok') {
        return jsonResponse({ status: 'down' }, 500)
      }
      return jsonResponse({ status: 'ok' })
    }
    if (url.endsWith('/v1/embeddings')) {
      if (embedHandler !== undefined) return embedHandler({ url, init })
      return jsonResponse({ data: [{ index: 0, embedding: basisVector(0) }] })
    }
    throw new Error(`unexpected url: ${url}`)
  }
  return { calls, fetchImpl }
}

test('Eg2EmbedRouter retries transient 503 without cooldown and only cools down after retries exhaust', async () => {
  const postCalls = []
  const mock = createRouterFetch('ok', () => {
    postCalls.push('b')
    if (postCalls.length === 1) return jsonResponse({ error: 'busy' }, 503)
    const inputs = 1
    return jsonResponse({ data: Array.from({ length: inputs }, (_, index) => ({ index, embedding: basisVector(index) })) })
  })
  const router = new Eg2EmbedRouter({
    textUrl: 'http://node-a.test',
    multimodalUrl: 'http://node-b.test',
    dimensions: DIM,
    fetchImpl: mock.fetchImpl,
    probeIntervalMs: 0
  })
  try {
    const vectors = await router.embedDocuments([{ text: 'transient retry doc' }])
    assert.equal(vectors.length, 1)
    assert.equal(vectors[0].length, DIM)
    assert.equal(postCalls.length, 2)
    const status = router.getStatus()
    assert.equal(status.nodeB.online, true)
    assert.equal(status.nodeB.cooldownUntil, null)
    assert.equal(mock.calls.some((call) => call.url === 'http://node-a.test/v1/embeddings'), false)
  } finally {
    router.dispose()
  }

  const exhaustedPosts = []
  const exhaustedAEmbeds = []
  const exhaustedMock = createRouterFetch('ok', ({ url, init }) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {}
    const inputs = Array.isArray(body.input) ? body.input : []
    if (url.startsWith('http://node-b.test')) {
      exhaustedPosts.push(inputs.length)
      return jsonResponse({ error: 'still busy' }, 503)
    }
    exhaustedAEmbeds.push(inputs.length)
    return jsonResponse({ data: inputs.map((_, index) => ({ index, embedding: basisVector(index) })) })
  })
  const exhausted = new Eg2EmbedRouter({
    textUrl: 'http://node-a.test',
    multimodalUrl: 'http://node-b.test',
    dimensions: DIM,
    fetchImpl: exhaustedMock.fetchImpl,
    probeIntervalMs: 0
  })
  try {
    const vectors = await exhausted.embedDocuments([{ text: 'fallback after retries' }])
    assert.equal(vectors.length, 1)
    assert.equal(exhaustedPosts.length, 3)
    assert.equal(exhaustedAEmbeds.length, 1)
    const status = exhausted.getStatus()
    assert.equal(status.nodeB.online, false)
    assert.ok(status.nodeB.cooldownUntil !== null)
  } finally {
    exhausted.dispose()
  }
})

test('eg2RequestTimeoutMs widens large batches and caps at 60s', () => {
  assert.equal(eg2RequestTimeoutMs(15_000, 0), 15_000)
  assert.equal(eg2RequestTimeoutMs(15_000, 32), 15_000)
  assert.equal(eg2RequestTimeoutMs(15_000, 33), 30_000)
  assert.equal(eg2RequestTimeoutMs(15_000, 64), 30_000)
  assert.equal(eg2RequestTimeoutMs(15_000, 65), 45_000)
  assert.equal(eg2RequestTimeoutMs(15_000, 97), 60_000)
  assert.equal(eg2RequestTimeoutMs(15_000, 512), 60_000)
  assert.equal(eg2RequestTimeoutMs(1_000, 64), 2_000)
  assert.equal(eg2RequestTimeoutMs(60_000, 512), 60_000)
})

test('backfill of 250 docs across 5 KBs applies backpressure with zero dropped tasks', async () => {
  const kbIds = ['kb1', 'kb2', 'kb3', 'kb4', 'kb5']
  const kbs = kbIds.map((id) => ({ id, name: id, description: '', embeddingModel: 'test:embed', embeddingDim: 3 }))
  const gate = Promise.withResolvers()
  let gated = true
  const embed = async (texts) => {
    if (gated) await gate.promise
    return texts.map(() => [1, 0, 0])
  }
  const env = setupService({
    kbs,
    embed,
    settings: { vectorAutoEnabled: true, vectorDocsThreshold: 0, vectorCharsThreshold: 0 }
  })
  try {
    const docsPerKb = 50
    for (const kbId of kbIds) {
      for (let index = 0; index < docsPerKb; index += 1) {
        await seedDoc(env, {
          id: `${kbId}-doc-${index}`,
          kbId,
          title: `${kbId} Doc ${index}`,
          contents: [`${kbId} content ${index}`]
        })
      }
    }

    for (const kbId of kbIds) env.service.index.scheduleAutoVectorBackfill(kbId)

    await waitUntil(
      () => env.service.index.vectorSync.getStats().pendingCount >= VECTOR_SYNC_PENDING_LIMIT - 50,
      5000,
      'backpressure queue saturation'
    )
    const saturated = env.service.index.vectorSync.getStats()
    assert.ok(saturated.pendingCount <= VECTOR_SYNC_PENDING_LIMIT)
    assert.equal(saturated.droppedCount, 0)

    gated = false
    gate.resolve()
    await waitUntil(
      async () => {
        const stats = env.service.index.vectorSync.getStats()
        if (stats.completedCount < kbIds.length * docsPerKb) return false
        const rows = await env.db.get('kb_documents', {})
        return rows.length === kbIds.length * docsPerKb &&
          rows.every((row) => JSON.parse(row.meta_json).vectorIndexed === true)
      },
      10_000,
      'all 250 backfilled docs'
    )
    const finalStats = env.service.index.vectorSync.getStats()
    assert.equal(finalStats.droppedCount, 0)
    assert.equal(finalStats.failedCount, 0)
    assert.equal(finalStats.completedCount, kbIds.length * docsPerKb)
    assert.equal(finalStats.pendingCount, 0)
    assert.equal(env.vector.ids('kb:kb1').length, docsPerKb)
    assert.equal(env.vector.ids('kb:kb5').length, docsPerKb)
  } finally {
    gate.resolve()
    env.cleanup()
  }
})

test('multimodal direct inline queue runs 2 concurrent jobs only while Node B is online', async () => {
  let nodeBHealthy = true
  const fetchImpl = async (input) => {
    const url = String(input)
    if (url.endsWith('/health')) {
      if (url.startsWith('http://node-b.test') && !nodeBHealthy) return jsonResponse({ status: 'down' }, 500)
      return jsonResponse({ status: 'ok' })
    }
    throw new Error(`unexpected url: ${url}`)
  }
  const router = new Eg2EmbedRouter({
    textUrl: 'http://node-a.test',
    multimodalUrl: 'http://node-b.test',
    dimensions: DIM,
    fetchImpl,
    probeIntervalMs: 0
  })
  assert.equal(await router.probeNodeB(), true)
  const kbs = [{ id: 'kb1', name: 'KB1', description: '', embeddingModel: 'test:embed', embeddingDim: 3 }]
  const service = new KbService({
    store: {},
    vector: {
      async upsert() {},
      async remove() {},
      async search() {
        return []
      },
      async clear() {},
      async dispose() {}
    },
    kbs,
    defaultKbId: 'kb1',
    embeddingModel: 'test:embed',
    embeddingDim: 3,
    eg2Router: router,
    settings: { vectorEngineMode: 'eg2', vectorAutoEnabled: true, vectorDocsThreshold: 0, vectorCharsThreshold: 0 }
  })
  try {
    const started = []
    const gates = []
    service.multimodal.executeInlineDirectJob = async (_kbId, docId) => {
      started.push(docId)
      const { promise, resolve } = Promise.withResolvers()
      gates.push(resolve)
      await promise
    }

    service.multimodal.scheduleInlineDirect('kb1', 'online-doc-1')
    service.multimodal.scheduleInlineDirect('kb1', 'online-doc-2')
    assert.deepEqual(started, ['online-doc-1', 'online-doc-2'])
    assert.equal(service.getMultimodalQueueState().active, 2)
    for (const resolve of gates.splice(0)) resolve()
    await service.waitForMultimodalPending()
    assert.equal(service.getMultimodalQueueState().active, 0)

    nodeBHealthy = false
    assert.equal(await router.probeNodeB(), false)
    service.multimodal.scheduleInlineDirect('kb1', 'offline-doc-1')
    service.multimodal.scheduleInlineDirect('kb1', 'offline-doc-2')
    assert.deepEqual(started.slice(2), ['offline-doc-1'])
    assert.equal(service.getMultimodalQueueState().active, 1)
    gates.shift()?.()
    await waitUntil(() => started.length === 4, 2000, 'second offline job starts after first settles')
    gates.shift()?.()
    await service.waitForMultimodalPending()
    assert.deepEqual(started.slice(2), ['offline-doc-1', 'offline-doc-2'])
  } finally {
    service.dispose()
    router.dispose()
  }
})
