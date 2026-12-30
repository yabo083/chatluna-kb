import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHooks } from 'node:module'

const STUBS = new Map([
  [
    '@chatluna/schema',
    `
      const chain = {
        description() { return this },
        required() { return this },
        default() { return this },
        label() { return this },
        min() { return this },
        max() { return this },
        role() { return this }
      }
      export const Schema = {
        string: () => chain,
        natural: () => chain,
        boolean: () => chain,
        object: (shape) => ({ ...chain, shape }),
        union: (items) => ({ ...chain, items }),
        array: (item) => ({ ...chain, item }),
        const: (value) => ({ ...chain, value })
      }
    `
  ],
  ['@chatluna/tool', 'export function defineTool(definition) { return definition }'],
  [
    '@chatluna/server',
    `
      export class ApiError extends Error {
        constructor(code, message) {
          super(message)
          this.name = 'ApiError'
          this.code = code
        }
      }
      export function handler(fn) {
        return async (req, res) => fn(req, res)
      }
      export function ok(res, value) {
        res.status = 200
        res.body = value
      }
      export function pathParam(req, key) {
        return req.params?.[key] ?? ''
      }
    `
  ],
  [
    '@chatluna/ui-server',
    `
      export async function requireActionLevel(ctx, action, level) {
        const permissions = typeof ctx.get === 'function' ? ctx.get('permissions') : ctx.permissions
        const actual = permissions === undefined || permissions === null
          ? 0
          : await permissions.levelOf({ platform: 'webui', user: action.user })
        if (actual >= level) return
        const error = new Error('permission level ' + level + ' is required')
        error.code = 'FORBIDDEN'
        throw error
      }
    `
  ]
])

const urls = new Map()
for (const [specifier, source] of STUBS) {
  urls.set(specifier, `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const url = urls.get(specifier)
    if (url !== undefined) return { url, shortCircuit: true }
    return nextResolve(specifier, context)
  }
})

const { registerKbRoutes } = await import('../src/http/routes.ts')
const { KbService } = await import('../src/service.ts')
const { KbStore } = await import('../src/runtime/store.ts')
const { KbJobManager } = await import('../src/runtime/job-manager.ts')
const { Eg2EmbedRouter } = await import('../src/runtime/embed-router.ts')
const { createParserPool } = await import('../src/media/parsers/worker.ts')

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

class FakeVectorStore {
  name = 'test-vector'
  namespaces = new Map()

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
    const results = []
    for (const [id, item] of this.ns(ns)) {
      if (options.filter !== undefined && !options.filter(item.payload)) continue
      results.push({ id, score: 0, payload: item.payload })
    }
    return results.slice(0, options.topK ?? 10)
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

const KBS = [
  { id: 'kb1', name: 'KB1', description: '', embeddingModel: 'test:embed', embeddingDim: 3 },
  { id: 'kb2', name: 'KB2', description: '', embeddingModel: 'test:embed', embeddingDim: 3 }
]

function setupService(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-v3-observability-'))
  const db = new MemoryDb()
  let idSeq = 0
  let clock = 1_000_000
  const store = new KbStore({
    db,
    blobsDir: join(dir, 'blobs'),
    now: () => ++clock,
    newId: () => `id-${++idSeq}`
  })
  const vector = options.vector ?? new FakeVectorStore()
  const { vector: _ignoredVector, ...rest } = options
  const service = new KbService({
    store,
    vector,
    kbs: KBS,
    defaultKbId: 'kb1',
    embeddingModel: 'test:embed',
    embeddingDim: 3,
    embed: async (texts) => texts.map(() => [1, 0, 0]),
    logger: { warn() {}, info() {}, error() {} },
    ...rest
  })
  return {
    dir,
    db,
    store,
    vector,
    service,
    async cleanup() {
      await service.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

function makeHarness({ service, level = 4, validToken = 'good-token' } = {}) {
  const routes = []
  const permissions = {
    async levelOf(subject) {
      assert.equal(subject.platform, 'webui')
      return level
    }
  }
  const authServer = {
    authenticate(req) {
      const header = req.headers.get('authorization')
      if (header !== `Bearer ${validToken}`) throw new Error('invalid token')
    }
  }
  const server = {
    get(path, fn) {
      routes.push({ method: 'GET', path, fn })
    },
    post(path, fn) {
      routes.push({ method: 'POST', path, fn })
    },
    put(path, fn) {
      routes.push({ method: 'PUT', path, fn })
    },
    patch(path, fn) {
      routes.push({ method: 'PATCH', path, fn })
    },
    delete(path, fn) {
      routes.push({ method: 'DELETE', path, fn })
    }
  }
  const ctx = {
    std: { server },
    permissions,
    get(name) {
      if (name === 'chatluna:server') return authServer
      if (name === 'permissions') return permissions
      return undefined
    }
  }
  registerKbRoutes({
    ctx,
    service,
    config: {
      knowledgeBaseId: 'kb1',
      publicKbs: [],
      maxUploadMb: 50,
      rules: []
    }
  })
  return {
    async call(method, pattern, { params = {}, query = {}, headers = {}, body, rawBody } = {}) {
      const route = routes.find((item) => item.method === method && item.path === pattern)
      assert.ok(route !== undefined, `route not registered: ${method} ${pattern}`)
      const bytes = rawBody !== undefined
        ? rawBody
        : body === undefined
          ? undefined
          : new TextEncoder().encode(JSON.stringify(body))
      const req = {
        method,
        params,
        query: new URLSearchParams(query),
        headers: new Headers(headers),
        ...(bytes === undefined
          ? {}
          : { arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) })
      }
      const res = { headers: new Headers(), status: 200, body: undefined }
      try {
        await route.fn(req, res)
        return { res }
      } catch (error) {
        return { error }
      }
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
    char_count: contents.reduce((sum, content) => sum + content.length, 0)
  }))
  await env.store.replaceChunks(kbId, id, drafts)
}

function assertNumericFields(object, keys, label) {
  assert.ok(object !== undefined && object !== null, `${label} missing`)
  for (const key of keys) {
    const value = object[key]
    assert.equal(typeof value, 'number', `${label}.${key} must be a number`)
    assert.ok(Number.isFinite(value) && value >= 0, `${label}.${key} must be finite and >= 0`)
  }
}

function tinyPNG() {
  return new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
    0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
    0x42, 0x60, 0x82
  ])
}

const SEARCH_TIMING_KEYS = ['bm25Ms', 'embedMs', 'indexLoadMs', 'rerankMs', 'totalMs', 'vectorMs']
const SEARCH_CANDIDATE_KEYS = ['bm25', 'fused', 'returned', 'vector']
const INGEST_TIMING_KEYS = ['bm25Ms', 'chunkMs', 'dbWriteMs', 'parseMs', 'totalMs']

test('GET /api/kb/metrics denies non-admins and returns a sanitized admin snapshot', async () => {
  const secretKey = 'sk-observability-secret-ABCDEF123456'
  const privateContent = 'PRIVATE_DOC_CONTENT_DO_NOT_LEAK'
  const parserPool = { workers: 3, active: 1, pending: 2 }
  const env = setupService({ parserPool, eg2: { apiKey: secretKey } })
  try {
    await env.service.ingestText({
      id: 'private-doc',
      kbId: 'kb1',
      title: 'Private',
      content: `# Private\n\n${privateContent} alpha alpha`
    })
    await env.service.search({ kbId: 'kb1', query: 'alpha', mode: 'keyword', k: 5 })

    const limited = makeHarness({ service: env.service, level: 1 })
    const unauth = await limited.call('GET', '/api/kb/metrics')
    assert.equal(unauth.error?.code, 'UNAUTHORIZED')
    const denied = await limited.call('GET', '/api/kb/metrics', {
      headers: { authorization: 'Bearer good-token' }
    })
    assert.equal(denied.error?.code, 'FORBIDDEN')

    const admin = makeHarness({ service: env.service, level: 4 })
    const result = await admin.call('GET', '/api/kb/metrics', {
      headers: { authorization: 'Bearer good-token' }
    })
    assert.equal(result.error, undefined)
    assert.equal(result.res.status, 200)
    const metrics = result.res.body
    assert.ok(metrics !== null && typeof metrics === 'object')
    assert.deepEqual(Object.keys(metrics).sort(), ['bm25Cache', 'eg2', 'queues', 'reranker', 'vectorEngine'])

    assert.deepEqual(
      Object.keys(metrics.bm25Cache).sort(),
      ['cachedKbs', 'entries', 'evictions', 'hits', 'maxCachedKbs', 'maxTotalChunks', 'misses', 'totalChunks']
    )
    assert.ok(metrics.bm25Cache.cachedKbs >= 1)
    assert.ok(metrics.bm25Cache.totalChunks >= 1)
    assert.ok(Array.isArray(metrics.bm25Cache.entries))
    const entry = metrics.bm25Cache.entries.find((item) => item.kbId === 'kb1')
    assert.ok(entry !== undefined)
    assert.deepEqual(Object.keys(entry).sort(), ['chunkCount', 'docCount', 'kbId', 'lastBuildMs', 'termCount'])
    assert.ok(entry.docCount >= 1)
    assert.ok(entry.chunkCount >= 1)
    assert.ok(entry.termCount >= 1)
    assert.equal(typeof entry.lastBuildMs, 'number')

    assert.deepEqual(metrics.queues.parserPool, { workers: 3, active: 1, pending: 2 })
    assert.deepEqual(
      Object.keys(metrics.queues.vectorSync).sort(),
      ['activeCount', 'completedCount', 'droppedCount', 'failedCount', 'pendingCount']
    )
    assertNumericFields(
      metrics.queues.vectorSync,
      ['activeCount', 'completedCount', 'droppedCount', 'failedCount', 'pendingCount'],
      'queues.vectorSync'
    )
    for (const name of ['transcribe', 'multimodalDirect', 'enrich']) {
      assert.deepEqual(Object.keys(metrics.queues[name]).sort(), ['activeCount', 'pendingCount'])
      assertNumericFields(metrics.queues[name], ['activeCount', 'pendingCount'], `queues.${name}`)
    }

    assert.deepEqual(metrics.reranker, { enabled: false })

    assert.equal(typeof metrics.eg2.enabled, 'boolean')
    assert.equal(typeof metrics.eg2.topology, 'string')
    assert.deepEqual(Object.keys(metrics.eg2.nodeA).sort(), ['checkedAt', 'latencyMs', 'online'])
    assert.deepEqual(
      Object.keys(metrics.eg2.nodeB).sort(),
      ['checkedAt', 'cooldownRemainingMs', 'cooldownUntil', 'latencyMs', 'online']
    )
    assert.equal(metrics.eg2.nodeB.cooldownRemainingMs, 0)

    const serialized = JSON.stringify(metrics)
    assert.equal(serialized.includes(secretKey), false)
    assert.equal(serialized.includes(privateContent), false)
    assert.equal(/apiKey/iu.test(serialized), false)

    // The parser pool handle is read live, not copied at construction.
    parserPool.active = 5
    assert.equal(env.service.getMetrics().queues.parserPool.active, 5)
  } finally {
    await env.cleanup()
  }
})

test('metrics queues snapshot reports the live parser pool and vectorSync counters', async () => {
  const pool = createParserPool({ concurrency: 2 })
  const env = setupService({ parserPool: pool })
  try {
    const metrics = env.service.getMetrics()
    assert.deepEqual(metrics.queues.parserPool, {
      workers: pool.workers,
      active: pool.active,
      pending: pool.pending
    })
    assert.equal(metrics.queues.parserPool.active, 0)
    assert.equal(metrics.queues.parserPool.pending, 0)
    assert.deepEqual(
      Object.keys(metrics.queues.vectorSync).sort(),
      ['activeCount', 'completedCount', 'droppedCount', 'failedCount', 'pendingCount']
    )
    assert.equal(metrics.queues.transcribe.activeCount, 0)
    assert.equal(metrics.queues.transcribe.pendingCount, 0)
    assert.equal(metrics.queues.multimodalDirect.activeCount, 0)
    assert.equal(metrics.queues.multimodalDirect.pendingCount, 0)
    assert.equal(metrics.queues.enrich.activeCount, 0)
    assert.equal(metrics.queues.enrich.pendingCount, 0)
  } finally {
    await env.cleanup()
    await pool.dispose()
  }
})

test('ingestFile and ingestText report numeric phase timings', async () => {
  let parserCalls = 0
  const env = setupService({
    parser: async () => {
      parserCalls += 1
      await new Promise((resolve) => setTimeout(resolve, 5))
      return {
        status: 'completed',
        kind: 'text',
        mime: 'text/markdown',
        content: '# Uploaded\n\nuploaded alpha content'
      }
    }
  })
  try {
    const uploaded = await env.service.ingestFile({
      kbId: 'kb1',
      fileName: 'uploaded.md',
      title: 'Uploaded',
      bytes: new TextEncoder().encode('# Uploaded\n\nraw alpha content')
    })
    assert.ok(uploaded.timings !== undefined)
    assert.deepEqual(Object.keys(uploaded.timings).sort(), INGEST_TIMING_KEYS)
    assertNumericFields(uploaded.timings, INGEST_TIMING_KEYS, 'ingestFile.timings')
    assert.ok(uploaded.timings.parseMs > 0, 'parseMs should measure the parser call')
    assert.ok(uploaded.timings.totalMs >= uploaded.timings.parseMs)
    assert.ok(parserCalls >= 1)

    const text = await env.service.ingestText({
      id: 'text-doc',
      kbId: 'kb1',
      title: 'Text Doc',
      content: '# Text\n\ntext alpha content'
    })
    assert.ok(text.timings !== undefined)
    assert.deepEqual(Object.keys(text.timings).sort(), INGEST_TIMING_KEYS)
    assertNumericFields(text.timings, INGEST_TIMING_KEYS, 'ingestText.timings')
    assert.ok(text.timings.parseMs > 0)
    assert.ok(text.timings.totalMs > 0)

    const updatedText = await env.service.ingestText({
      id: 'text-doc',
      kbId: 'kb1',
      title: 'Text Doc',
      content: '# Text\n\ntext alpha content',
      onDuplicate: 'update'
    })
    assert.equal(updatedText.duplicate, true)
    assert.equal(updatedText.updated, true)
    assert.ok(updatedText.timings !== undefined)
    assert.deepEqual(Object.keys(updatedText.timings).sort(), INGEST_TIMING_KEYS)
    assertNumericFields(updatedText.timings, INGEST_TIMING_KEYS, 'ingestText.update.timings')
    assert.ok(updatedText.timings.totalMs > 0)

    const image = await env.service.ingestImage({
      kbId: 'kb1',
      bytes: tinyPNG(),
      fileName: 'pixel.png',
      description: 'a tiny pixel image'
    })
    assert.equal(image.duplicate, false)
    assert.ok(image.timings !== undefined)
    assert.deepEqual(Object.keys(image.timings).sort(), INGEST_TIMING_KEYS)
    assertNumericFields(image.timings, INGEST_TIMING_KEYS, 'ingestImage.timings')
    assert.ok(image.timings.totalMs > 0)
  } finally {
    await env.cleanup()
  }
})

test('search returns rerank timeout degradation diagnostics with all phase timings', async () => {
  const env = setupService({
    rerank: { enabled: true, model: '@rerank', timeoutMs: 500 },
    callRerank: () => new Promise(() => {})
  })
  try {
    await seedDoc(env, { id: 'doc-a', title: 'Alpha', contents: ['alpha apples content'] })
    await seedDoc(env, { id: 'doc-b', title: 'Alpha Two', contents: ['alpha bananas content'] })

    const started = Date.now()
    const result = await env.service.search({
      kbId: 'kb1',
      query: 'alpha',
      mode: 'keyword',
      rerank: true,
      k: 5
    })
    assert.ok(Date.now() - started < 3000)
    assert.ok(result.hits.length >= 2)
    assert.ok(result.diagnostics !== undefined)
    assert.equal(result.diagnostics.rerankDegraded, true)
    assert.equal(result.diagnostics.rerankReason, 'timeout')
    assert.deepEqual(Object.keys(result.diagnostics.timings).sort(), SEARCH_TIMING_KEYS)
    assertNumericFields(result.diagnostics.timings, SEARCH_TIMING_KEYS, 'diagnostics.timings')
    assert.ok(result.diagnostics.timings.rerankMs >= 100, 'rerankMs should reflect the timeout budget')
    assert.deepEqual(Object.keys(result.diagnostics.candidates).sort(), SEARCH_CANDIDATE_KEYS)
    assert.equal(result.diagnostics.candidates.returned, result.hits.length)
    assert.ok(result.diagnostics.candidates.bm25 >= 2)
    assert.equal(result.diagnostics.candidates.vector, 0)
    assert.ok(result.diagnostics.candidates.fused >= 1)
  } finally {
    await env.cleanup()
  }
})

test('search preserves circuit-open degradation and searchMulti reports diagnostics', async () => {
  let rerankCalls = 0
  const env = setupService({
    rerank: { enabled: true, model: '@rerank', timeoutMs: 500 },
    callRerank: async () => {
      rerankCalls += 1
      const error = new Error('quota exhausted')
      error.status = 402
      throw error
    }
  })
  try {
    await seedDoc(env, { id: 'doc-a', kbId: 'kb1', title: 'Alpha', contents: ['alpha apples content'] })
    await seedDoc(env, { id: 'doc-b', kbId: 'kb1', title: 'Alpha Two', contents: ['alpha bananas content'] })
    await seedDoc(env, { id: 'doc-c', kbId: 'kb2', title: 'Alpha Three', contents: ['alpha cherries content'] })

    const first = await env.service.search({
      kbId: 'kb1',
      query: 'alpha',
      mode: 'keyword',
      rerank: true,
      k: 5
    })
    assert.equal(first.diagnostics?.rerankDegraded, true)
    assert.equal(first.diagnostics?.rerankReason, 'model_unavailable')
    assert.equal(rerankCalls, 1)
    assert.equal(env.service.getMetrics().reranker.state, 'OPEN')

    const second = await env.service.search({
      kbId: 'kb1',
      query: 'alpha',
      mode: 'keyword',
      rerank: true,
      k: 5
    })
    assert.equal(second.diagnostics?.rerankDegraded, true)
    assert.equal(second.diagnostics?.rerankReason, 'circuit_open')
    assert.equal(rerankCalls, 1)

    const multi = await env.service.searchMulti(['kb1', 'kb2'], {
      query: 'alpha',
      mode: 'keyword',
      k: 5
    })
    assert.deepEqual(multi.searched_kb_ids, ['kb1', 'kb2'])
    assert.ok(multi.diagnostics !== undefined)
    assert.deepEqual(Object.keys(multi.diagnostics.timings).sort(), SEARCH_TIMING_KEYS)
    assertNumericFields(multi.diagnostics.timings, SEARCH_TIMING_KEYS, 'multi.diagnostics.timings')
    assert.deepEqual(Object.keys(multi.diagnostics.candidates).sort(), SEARCH_CANDIDATE_KEYS)
    assert.equal(multi.diagnostics.candidates.returned, multi.hits.length)
    assert.ok(multi.diagnostics.candidates.bm25 >= 3)
    assert.equal(multi.diagnostics.rerankDegraded, undefined)

    const multiDegraded = await env.service.searchMulti(['kb1', 'kb2'], {
      query: 'alpha',
      mode: 'keyword',
      rerank: true,
      k: 5
    })
    assert.equal(multiDegraded.diagnostics?.rerankDegraded, true)
    assert.equal(multiDegraded.diagnostics?.rerankReason, 'circuit_open')
    assert.equal(rerankCalls, 1)
  } finally {
    await env.cleanup()
  }
})

test('metrics eg2 summary reads cached node health without network probes', async () => {
  let clock = 2_000_000
  let fetchCalls = 0
  const router = new Eg2EmbedRouter({
    enabled: true,
    topology: 'dual',
    textUrl: 'http://node-a.invalid',
    multimodalUrl: 'http://node-b.invalid',
    cooldownMs: 30_000,
    probeIntervalMs: 0,
    now: () => clock,
    fetchImpl: async (url) => {
      fetchCalls += 1
      if (String(url).includes('node-b.invalid')) throw new Error('node b offline')
      return new Response('{}', { status: 200 })
    }
  })
  const env = setupService({
    eg2Router: router,
    now: () => clock,
    settings: { vectorEngineMode: 'eg2', eg2Topology: 'dual' }
  })
  try {
    const cold = env.service.getMetrics()
    assert.equal(fetchCalls, 0)
    assert.equal(cold.eg2.enabled, true)
    assert.equal(cold.eg2.topology, 'dual')
    assert.equal(cold.eg2.nodeA.online, null)
    assert.equal(cold.eg2.nodeB.online, null)
    assert.equal(cold.eg2.nodeB.cooldownRemainingMs, 0)
    assert.equal(cold.eg2.nodeB.cooldownUntil, null)

    await router.probeAll()
    assert.equal(fetchCalls, 2)

    fetchCalls = 0
    const warm = env.service.getMetrics()
    assert.equal(fetchCalls, 0, 'getMetrics must not trigger a network probe')
    assert.equal(warm.eg2.nodeA.online, true)
    assert.equal(warm.eg2.nodeA.latencyMs, 0)
    assert.equal(warm.eg2.nodeB.online, false)
    assert.equal(warm.eg2.nodeB.cooldownUntil, clock + 30_000)
    assert.equal(warm.eg2.nodeB.cooldownRemainingMs, 30_000)

    clock += 10_000
    const later = env.service.getMetrics()
    assert.equal(fetchCalls, 0)
    assert.equal(later.eg2.nodeB.cooldownRemainingMs, 20_000)
    assert.equal(later.eg2.nodeA.online, true)
  } finally {
    await env.cleanup()
  }
})

test('KbJobView reports throughput, ETA and failedItems capped at 50', async () => {
  let now = 10_000
  const manager = new KbJobManager({ now: () => now })
  try {
    const started = Promise.withResolvers()
    const gate = Promise.withResolvers()
    let jobCtx
    const view = manager.create({
      kind: 'rebuild_vectors',
      kbId: 'kb1',
      title: 'vectors',
      run: async (ctx) => {
        jobCtx = ctx
        started.resolve()
        await gate.promise
        return { ok: true }
      }
    })
    await started.promise
    now += 2_000
    for (let index = 0; index < 60; index += 1) {
      jobCtx.progress({
        current: 1,
        total: 10,
        chunks: 4,
        failedItem: { docId: `doc-${index}`, title: `Doc ${index}`, reason: 'boom' }
      })
    }
    jobCtx.progress({ current: 2, total: 10, chunks: 4 })

    const running = manager.get(view.id)
    assert.equal(running.failedItems?.length, 50)
    assert.deepEqual(running.failedItems[0], { docId: 'doc-0', title: 'Doc 0', reason: 'boom' })
    assert.equal(running.failedItems[49].docId, 'doc-49')
    assert.equal(running.throughput?.itemsPerSec, 1)
    assert.equal(running.throughput?.chunksPerSec, 2)
    assert.equal(running.etaMs, 8000)

    jobCtx.progress({
      failedItems: Array.from({ length: 70 }, (_, index) => ({ docId: `list-${index}`, reason: 'bad' }))
    })
    const replaced = manager.get(view.id)
    assert.equal(replaced.failedItems?.length, 50)
    assert.equal(replaced.failedItems[0].docId, 'list-0')
    assert.equal('title' in replaced.failedItems[0], false)

    gate.resolve()
    const done = await manager.wait(view.id)
    assert.equal(done.status, 'completed')
    assert.equal(done.etaMs, 0)
    assert.equal(done.failedItems?.length, 50)
    assert.ok(done.throughput?.itemsPerSec > 0)
  } finally {
    await manager.dispose()
  }
})

test('failed and cancelled running jobs finalize etaMs to zero', async () => {
  let now = 10_000
  const manager = new KbJobManager({ now: () => now })
  try {
    const failStarted = Promise.withResolvers()
    const failGate = Promise.withResolvers()
    let failCtx
    const failing = manager.create({
      kind: 'rebuild_vectors',
      kbId: 'kb1',
      title: 'will fail',
      run: async (ctx) => {
        failCtx = ctx
        failStarted.resolve()
        await failGate.promise
        throw new Error('boom')
      }
    })
    await failStarted.promise
    now += 2_000
    failCtx.progress({ current: 1, total: 5, chunks: 2 })
    const midFail = manager.get(failing.id)
    assert.equal(midFail.etaMs, 8000)
    assert.equal(midFail.throughput?.itemsPerSec, 0.5)
    failGate.reject(new Error('boom'))
    const failed = await manager.wait(failing.id)
    assert.equal(failed.status, 'failed')
    assert.equal(failed.etaMs, 0)
    assert.equal(failed.throughput?.itemsPerSec, 0.5)
    assert.ok(failed.throughput.itemsPerSec > 0)

    now = 20_000
    const cancelStarted = Promise.withResolvers()
    const cancelGate = Promise.withResolvers()
    let cancelCtx
    const cancelling = manager.create({
      kind: 'rebuild_vectors',
      kbId: 'kb1',
      title: 'will cancel',
      run: async (ctx) => {
        cancelCtx = ctx
        cancelStarted.resolve()
        await cancelGate.promise
        return { ok: true }
      }
    })
    await cancelStarted.promise
    now += 4_000
    cancelCtx.progress({ current: 2, total: 10, chunks: 4 })
    const midCancel = manager.get(cancelling.id)
    assert.equal(midCancel.etaMs, 16000)
    assert.equal(midCancel.throughput?.chunksPerSec, 1)
    assert.equal(manager.cancel(cancelling.id), true)
    const cancelled = manager.get(cancelling.id)
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(cancelled.etaMs, 0)
    assert.equal(cancelled.throughput?.itemsPerSec, 0.5)
    cancelGate.resolve()
    const settled = await manager.wait(cancelling.id)
    assert.equal(settled.status, 'cancelled')
    assert.equal(settled.etaMs, 0)
  } finally {
    await manager.dispose()
  }
})

test('rebuild_vectors job view exposes bounded failedItems and throughput', async () => {
  const secretToken = 'abcdef1234567890'
  const secretKey = 'sk-proj-ABCDEF1234567890XYZ'
  const env = setupService({
    embed: async () => {
      await new Promise((resolve) => setTimeout(resolve, 1))
      throw new Error(
        `embed upstream failed Authorization: Bearer ${secretToken} key=${secretKey}`
      )
    }
  })
  try {
    for (let index = 0; index < 52; index += 1) {
      await seedDoc(env, {
        id: `doc-${index}`,
        title: `Doc ${index}`,
        contents: [`poison content ${index}`]
      })
    }
    const started = await env.service.startRebuildVectorsJob('kb1')
    assert.deepEqual(Object.keys(started), ['jobId'])
    const done = await env.service.waitJob(started.jobId)
    assert.equal(done.status, 'completed')
    assert.equal(done.progress.total, 52)
    assert.equal(done.progress.current, 52)
    assert.equal(done.progress.percent, 100)
    assert.equal(done.result?.failed, 52)
    assert.ok(Array.isArray(done.failedItems))
    assert.equal(done.failedItems.length, 50)
    assert.ok(Array.isArray(done.result.failedItems))
    assert.equal(done.result.failedItems.length, 50)
    assert.equal(done.failedItems[0].docId, done.result.failedItems[0].docId)
    assert.equal(done.result.failedItems[0].reason, done.failedItems[0].reason)
    assert.ok(done.failedItems[0].reason.includes('[REDACTED:TOKEN]'))
    assert.ok(done.failedItems[0].reason.includes('[REDACTED:API_KEY]'))
    assert.equal(done.failedItems[0].reason.includes(secretToken), false)
    assert.equal(done.failedItems[0].reason.includes(secretKey), false)
    assert.equal(done.etaMs, 0)
    assert.equal(typeof done.throughput?.itemsPerSec, 'number')
    assert.ok(done.throughput.itemsPerSec > 0)
  } finally {
    await env.cleanup()
  }
})
