import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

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
      export async function requireActionLevel() {}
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

const { createKbServiceFacade } = await import('../src/index.ts')
const { KbService, MAX_INGEST_TEXT_CHARS, MAX_TITLE_CHARS, MAX_SOURCE_PATH_CHARS } = await import('../src/service.ts')
const { KbStore } = await import('../src/runtime/store.ts')
const { SecurityError } = await import('../src/infra/security.ts')
const { InvalidArgumentError } = await import('../src/infra/policy/acl.ts')
const { apply: applyPlugin } = await import('./fixtures/external-kb-plugin.mjs')

const encoder = new TextEncoder()
const flush = () => new Promise((resolve) => setImmediate(resolve))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function deferred() {
  const { promise, resolve, reject } = Promise.withResolvers()
  return { promise, resolve, reject }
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

class FakeVectorStore {
  name = 'test-vector'

  constructor() {
    this.namespaces = new Map()
  }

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

function setup(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-v3-p3-'))
  const db = options.db ?? new MemoryDb()
  let idSeq = 0
  let clock = 1_000_000
  const store = new KbStore({
    db,
    blobsDir: join(dir, 'blobs'),
    now: options.now ?? (() => ++clock),
    newId: () => `id-${++idSeq}`
  })
  const vector = options.vector ?? new FakeVectorStore()
  const service = new KbService({
    store,
    vector,
    kbs: [
      { id: 'kb1', name: 'KB1', description: 'test kb' },
      { id: 'kb2', name: 'KB2', description: 'test kb 2' }
    ],
    defaultKbId: 'kb1',
    embeddingModel: 'test:embed',
    embeddingDim: 3,
    ...options
  })
  return {
    dir,
    db,
    store,
    vector,
    service,
    facade: createKbServiceFacade(service),
    async cleanup() {
      await service.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

async function waitForValue(check, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > deadline) throw new Error('waitForValue timed out')
    await sleep(5)
  }
}

function parseMeta(doc) {
  return JSON.parse(doc.meta_json)
}

function chunkText(chunks) {
  return chunks.map((chunk) => chunk.content).join('\n\n')
}

function pdfBytes() {
  return encoder.encode('%PDF-1.4\nfake pdf body\n')
}

// ---- registration bus / facade -------------------------------------------

test('facade reports are bound and registration bus validates, normalizes, bounds and disposes idempotently', async () => {
  const env = setup()
  try {
    const { facade, service, store } = env
    assert.ok(typeof facade.registerExtractor === 'function')
    assert.ok(typeof facade.registerEnricher === 'function')
    assert.ok(typeof facade.upsertBySourceKey === 'function')

    assert.throws(
      () => facade.registerExtractor({ id: 'bad', extract() { return {} } }),
      InvalidArgumentError
    )
    assert.throws(
      () => facade.registerExtractor({ id: '', ext: ['foo'], extract() { return {} } }),
      InvalidArgumentError
    )
    assert.throws(
      () => facade.registerEnricher({ id: 'bad-kinds', kinds: ['nope'], enrich() {} }),
      InvalidArgumentError
    )

    const d1 = facade.registerExtractor({
      id: 'dup',
      ext: ['.FOO', 'foo', '.Foo'],
      extract(job) {
        return { status: 'completed', kind: 'text', mime: 'text/markdown', content: '# One\n\nfirstversion ' + job.bytes.length }
      }
    })
    assert.throws(
      () => facade.registerExtractor({ id: 'dup', ext: ['bar'], extract() { return { status: 'completed', kind: 'text', mime: 'text/plain', content: 'x' } } }),
      InvalidArgumentError
    )
    const one = await service.ingestFile({ kbId: 'kb1', fileName: 'a.foo', bytes: encoder.encode('payload') })
    assert.equal(one.indexed, true)
    assert.equal(one.doc.status, 'completed')
    assert.equal(one.doc.mime, 'text/markdown')
    const oneDetail = await service.getDocDetail(one.doc.id)
    assert.match(chunkText(oneDetail.chunks), /firstversion/)

    d1()
    d1()
    await assert.rejects(
      service.ingestFile({ kbId: 'kb1', fileName: 'b.foo', bytes: encoder.encode('payload') }),
      SecurityError
    )

    const d2 = facade.registerExtractor({
      id: 'dup',
      ext: ['foo'],
      extract() {
        return { status: 'completed', kind: 'text', mime: 'text/markdown', content: '# Two\n\nsecondversion' }
      }
    })
    d1()
    const two = await service.ingestFile({ kbId: 'kb1', fileName: 'c.foo', bytes: encoder.encode('payload-two') })
    const twoDetail = await service.getDocDetail(two.doc.id)
    assert.match(chunkText(twoDetail.chunks), /secondversion/)
    d2()

    for (let index = 0; index < 64; index += 1) {
      facade.registerExtractor({
        id: `ext-${index}`,
        ext: [`e${index}`],
        extract() {
          return { status: 'completed', kind: 'text', mime: 'text/plain', content: 'x' }
        }
      })
    }
    assert.throws(
      () => facade.registerExtractor({ id: 'ext-overflow', ext: ['overflow'], extract() { return { status: 'completed', kind: 'text', mime: 'text/plain', content: 'x' } } }),
      InvalidArgumentError
    )

    const enricherDisposers = []
    for (let index = 0; index < 64; index += 1) {
      enricherDisposers.push(facade.registerEnricher({
        id: `enr-${index}`,
        enrich() { return undefined }
      }))
    }
    assert.throws(
      () => facade.registerEnricher({ id: 'enr-overflow', enrich() { return undefined } }),
      InvalidArgumentError
    )
    assert.throws(
      () => facade.registerEnricher({ id: 'enr-0', enrich() { return undefined } }),
      InvalidArgumentError
    )
    for (const dispose of enricherDisposers) {
      dispose()
      dispose()
    }
    assert.equal((await store.listDocuments('kb1')).length, 2)
  } finally {
    await env.cleanup()
  }
})

// ---- extractor bus ---------------------------------------------------------

test('custom extractor uploads select by priority and registration order, index/search, and fall back after unload', async () => {
  const env = setup()
  try {
    const { facade, service } = env
    const disposeLow = facade.registerExtractor({
      id: 'low',
      ext: ['foo'],
      priority: 1,
      mime: ['application/x-low'],
      extract() {
        return { status: 'completed', kind: 'text', mime: 'text/markdown', content: '# Low\n\nlowtoken alpha' }
      }
    })
    const disposeHigh = facade.registerExtractor({
      id: 'high',
      ext: ['.FOO'],
      priority: 10,
      mime: ['APPLICATION/X-HIGH'],
      extract() {
        return { status: 'completed', kind: 'text', mime: 'application/x-high', content: '# High\n\nhightoken omega' }
      }
    })
    const created = await service.ingestFile({
      kbId: 'kb1',
      fileName: 'sample.foo',
      bytes: encoder.encode('arbitrary-bytes')
    })
    assert.equal(created.indexed, true)
    assert.equal(created.doc.kind, 'text')
    assert.equal(created.doc.mime, 'application/x-high')
    const detail = await service.getDocDetail(created.doc.id)
    assert.equal(parseMeta(detail.doc).customExtractor, 'high')
    assert.match(chunkText(detail.chunks), /hightoken omega/)
    assert.doesNotMatch(chunkText(detail.chunks), /lowtoken/)
    const hit = await service.search({ kbId: 'kb1', query: 'hightoken', mode: 'keyword' })
    assert.ok(hit.hits.some((item) => item.docId === created.doc.id))
    const miss = await service.search({ kbId: 'kb1', query: 'lowtoken', mode: 'keyword' })
    assert.equal(miss.hits.length, 0)

    disposeHigh()
    const lowDoc = await service.ingestFile({
      kbId: 'kb1',
      fileName: 'second.foo',
      bytes: encoder.encode('arbitrary-bytes-2')
    })
    const lowDetail = await service.getDocDetail(lowDoc.doc.id)
    assert.match(chunkText(lowDetail.chunks), /lowtoken alpha/)

    const orderFirst = facade.registerExtractor({
      id: 'order-first',
      ext: ['bar'],
      priority: 5,
      extract() {
        return { status: 'completed', kind: 'text', mime: 'text/markdown', content: '# First\n\nordertoken first' }
      }
    })
    const orderSecond = facade.registerExtractor({
      id: 'order-second',
      ext: ['bar'],
      priority: 5,
      extract() {
        return { status: 'completed', kind: 'text', mime: 'text/markdown', content: '# Second\n\nordertoken second' }
      }
    })
    const ordered = await service.ingestFile({
      kbId: 'kb1',
      fileName: 'ordered.bar',
      bytes: encoder.encode('bytes')
    })
    const orderedDetail = await service.getDocDetail(ordered.doc.id)
    assert.match(chunkText(orderedDetail.chunks), /ordertoken first/)

    orderFirst()
    orderSecond()
    await assert.rejects(
      service.ingestFile({ kbId: 'kb1', fileName: 'gone.bar', bytes: encoder.encode('bytes') }),
      SecurityError
    )

    const disposeUrl = facade.registerExtractor({
      id: 'url-md',
      priority: 20,
      matchUrl(url) {
        return url.hostname === 'example.com'
      },
      extract(job, ctx) {
        return {
          status: 'completed',
          kind: 'text',
          mime: 'text/markdown',
          content: `# URL\n\nurlmatched ${ctx.sourceUrl ?? ''} ${job.fileName}`
        }
      }
    })
    const urlDoc = await service.ingestFile({
      kbId: 'kb1',
      fileName: 'remote.md',
      sourcePath: 'https://example.com/page',
      bytes: encoder.encode('# Original\n\nplainmarkdown body')
    })
    const urlDetail = await service.getDocDetail(urlDoc.doc.id)
    assert.match(chunkText(urlDetail.chunks), /urlmatched https:\/\/example\.com\/page/)
    const plainDoc = await service.ingestFile({
      kbId: 'kb1',
      fileName: 'plain.md',
      sourcePath: 'https://other.example/page',
      bytes: encoder.encode('# Original\n\nplainmarkdown body two')
    })
    const plainDetail = await service.getDocDetail(plainDoc.doc.id)
    assert.match(chunkText(plainDetail.chunks), /plainmarkdown body two/)

    const disposeThrow = facade.registerExtractor({
      id: 'throw-url',
      priority: 30,
      matchUrl() {
        throw new Error('matcher boom')
      },
      extract() {
        return { status: 'completed', kind: 'text', mime: 'text/markdown', content: 'never' }
      }
    })
    const safeDoc = await service.ingestFile({
      kbId: 'kb1',
      fileName: 'safe.md',
      sourcePath: 'not a url',
      bytes: encoder.encode('# Safe\n\nsafetoken body')
    })
    const safeDetail = await service.getDocDetail(safeDoc.doc.id)
    assert.match(chunkText(safeDetail.chunks), /safetoken body/)
    disposeThrow()
    disposeUrl()
    disposeLow()
  } finally {
    await env.cleanup()
  }
})

test('extractor errors, validation failures and timeouts mark the document failed with friendly messages', async () => {
  const env = setup()
  try {
    const { facade, service } = env
    const disposeError = facade.registerExtractor({
      id: 'ext-error',
      ext: ['erx'],
      extract() {
        throw new Error('raw extractor boom')
      }
    })
    const failed = await service.ingestFile({
      kbId: 'kb1',
      fileName: 'bad.erx',
      bytes: encoder.encode('bytes-erx')
    })
    assert.equal(failed.indexed, false)
    assert.equal(failed.doc.status, 'failed')
    assert.equal(failed.doc.errorMessage, '文件解析失败，请确认文件未损坏后重试。')

    const disposeInvalid = facade.registerExtractor({
      id: 'ext-invalid',
      ext: ['ivx'],
      extract() {
        return { status: 'completed', kind: 'text', mime: '', content: 42 }
      }
    })
    const invalid = await service.ingestFile({
      kbId: 'kb1',
      fileName: 'bad.ivx',
      bytes: encoder.encode('bytes-ivx')
    })
    assert.equal(invalid.doc.status, 'failed')
    assert.match(invalid.doc.errorMessage, /提取器返回的 MIME 类型无效/)

    let timeoutSignalAborted = false
    const disposeTimeout = facade.registerExtractor({
      id: 'ext-timeout',
      ext: ['tmx'],
      timeoutMs: 1,
      extract(job, ctx) {
        return new Promise((resolve, reject) => {
          ctx.signal.addEventListener('abort', () => {
            timeoutSignalAborted = true
            reject(new Error('aborted'))
          })
        })
      }
    })
    const startedAt = Date.now()
    const timed = await service.ingestFile({
      kbId: 'kb1',
      fileName: 'slow.tmx',
      bytes: encoder.encode('bytes-tmx')
    })
    assert.ok(Date.now() - startedAt >= 900)
    assert.equal(timeoutSignalAborted, true)
    assert.equal(timed.doc.status, 'failed')
    assert.equal(timed.doc.errorMessage, '文件解析失败，请确认文件未损坏后重试。')

    disposeError()
    disposeInvalid()
    disposeTimeout()
    await assert.rejects(
      service.ingestFile({ kbId: 'kb1', fileName: 'after.tmx', bytes: encoder.encode('bytes-after') }),
      SecurityError
    )
  } finally {
    await env.cleanup()
  }
})

// ---- enricher pipeline -----------------------------------------------------

test('external plugin enricher applies tags, summary and meta after ingest; search sees them and unload stops future calls', async () => {
  const env = setup()
  try {
    const { facade, service } = env
    const warnings = []
    env.service.logger = { warn: (message) => warnings.push(message), info() {} }
    let calls = 0
    const plugin = applyPlugin(
      { kb_service: facade },
      {
        extractor: false,
        enricherId: 'external-enricher',
        enrich(input, ctx) {
          calls += 1
          return {
            tags: ['external', 'plugin'],
            summary: `Summary for ${input.title}`,
            meta: { source: 'external', chars: input.content.length, aborted: ctx.signal.aborted }
          }
        }
      }
    )
    const ingested = await service.ingestText({
      kbId: 'kb1',
      title: 'Doc A',
      content: '# Doc A\n\nalpha original body'
    })
    await service.waitForEnrichments(ingested.doc.id)
    const detail = await service.getDocDetail(ingested.doc.id)
    const meta = parseMeta(detail.doc)
    assert.equal(meta.enrichments['external-enricher'].summary, 'Summary for Doc A')
    assert.equal(meta.enrichments['external-enricher'].meta.source, 'external')
    assert.equal(meta.enrichments['external-enricher'].meta.aborted, false)
    assert.ok(meta.enrichments['external-enricher'].meta.chars > 0)
    assert.ok(meta.enrichments['external-enricher'].contentSha.length === 64)
    assert.ok(meta.tags.includes('external'))
    assert.ok(meta.tags.includes('plugin'))
    assert.equal(calls, 1)

    const tagged = await service.search({ kbId: 'kb1', query: 'alpha', mode: 'keyword', tags: ['external'] })
    assert.ok(tagged.hits.some((hit) => hit.docId === ingested.doc.id))
    const untagged = await service.search({ kbId: 'kb1', query: 'alpha', mode: 'keyword', tags: ['missing'] })
    assert.equal(untagged.hits.length, 0)

    // Same content hash guard: a title-only update schedules a chain but skips invocation.
    await service.updateDoc({ docId: ingested.doc.id, title: 'Doc A renamed' })
    await service.waitForEnrichments(ingested.doc.id)
    assert.equal(calls, 1)

    plugin.unload()
    plugin.unload()
    const after = await service.ingestText({
      kbId: 'kb1',
      title: 'Doc B',
      content: '# Doc B\n\nbeta body'
    })
    await service.waitForEnrichments(after.doc.id)
    const afterDetail = await service.getDocDetail(after.doc.id)
    const afterMeta = parseMeta(afterDetail.doc)
    assert.equal(afterMeta.enrichments, undefined)
    assert.equal(calls, 1)
    assert.ok(warnings.every((message) => !message.includes('external-enricher failed')))
  } finally {
    await env.cleanup()
  }
})

test('enricher content replacement applies once, updates search and reruns only after a user content edit', async () => {
  const env = setup()
  try {
    const { facade, service, store } = env
    let calls = 0
    const dispose = facade.registerEnricher({
      id: 'content-enricher',
      priority: 5,
      enrich(input, ctx) {
        calls += 1
        return {
          content: `# Replaced ${calls}\n\nreplacedtoken${calls} omega`,
          tags: [`tag${calls}`],
          summary: `S${calls}`,
          meta: { rev: calls, saw: input.content.trim().slice(0, 20), aborted: ctx.signal.aborted }
        }
      }
    })
    const doc = await service.ingestText({
      kbId: 'kb1',
      title: 'Original',
      content: '# Original\n\noriginaltoken alpha'
    })
    await service.waitForEnrichments(doc.doc.id)
    assert.equal(calls, 1)
    let detail = await service.getDocDetail(doc.doc.id)
    assert.match(chunkText(detail.chunks), /replacedtoken1 omega/)
    assert.doesNotMatch(chunkText(detail.chunks), /originaltoken/)
    let meta = parseMeta(detail.doc)
    assert.equal(meta.enrichments['content-enricher'].summary, 'S1')
    assert.equal(meta.enrichments['content-enricher'].meta.rev, 1)
    assert.ok(meta.tags.includes('tag1'))
    assert.equal(detail.doc.title, 'Original')

    const expectedSha = createHash('sha256').update('# Replaced 1\n\nreplacedtoken1 omega', 'utf8').digest('hex')
    assert.equal(meta.enrichments['content-enricher'].contentSha, expectedSha)

    const replaced = await service.search({ kbId: 'kb1', query: 'replacedtoken1', mode: 'keyword' })
    assert.ok(replaced.hits.some((hit) => hit.docId === doc.doc.id))
    const gone = await service.search({ kbId: 'kb1', query: 'originaltoken', mode: 'keyword' })
    assert.equal(gone.hits.length, 0)

    const chunksBeforeTitle = detail.chunks.map((chunk) => chunk.id)
    await service.updateDoc({ docId: doc.doc.id, title: 'Retitled' })
    await service.waitForEnrichments(doc.doc.id)
    assert.equal(calls, 1)
    const retitled = await service.getDocDetail(doc.doc.id)
    assert.equal(retitled.doc.title, 'Retitled')
    assert.deepEqual(retitled.chunks.map((chunk) => chunk.id), chunksBeforeTitle)

    await sleep(20)
    await service.waitForEnrichments(doc.doc.id)
    assert.equal(calls, 1)

    await service.reparseDoc(doc.doc.id)
    await service.waitForEnrichments(doc.doc.id)
    assert.equal(calls, 1)

    await service.updateDocContent({
      docId: doc.doc.id,
      content: '# User Edit\n\nuseredittoken gamma'
    })
    await service.waitForEnrichments(doc.doc.id)
    assert.equal(calls, 2)
    detail = await service.getDocDetail(doc.doc.id)
    assert.match(chunkText(detail.chunks), /replacedtoken2 omega/)
    assert.doesNotMatch(chunkText(detail.chunks), /useredittoken/)
    meta = parseMeta(detail.doc)
    assert.equal(meta.enrichments['content-enricher'].summary, 'S2')
    assert.equal(meta.enrichments['content-enricher'].meta.rev, 2)
    assert.ok(meta.tags.includes('tag1'))
    assert.ok(meta.tags.includes('tag2'))
    const latest = await service.search({ kbId: 'kb1', query: 'replacedtoken2', mode: 'keyword' })
    assert.ok(latest.hits.some((hit) => hit.docId === doc.doc.id))

    await store.updateDocument(doc.doc.id, { title: 'Untitled check' })
    dispose()
    dispose()
  } finally {
    await env.cleanup()
  }
})

test('multiple enrichers with content run against the original snapshot and apply the last content once', async () => {
  const env = setup()
  try {
    const { facade, service } = env
    const seen = []
    facade.registerEnricher({
      id: 'first-enricher',
      priority: 10,
      enrich(input) {
        seen.push(`first:${input.content.trim()}`)
        return {
          content: '# First\n\nfirstreplacement content',
          tags: ['first'],
          summary: 'first summary',
          meta: { order: 1 }
        }
      }
    })
    facade.registerEnricher({
      id: 'second-enricher',
      priority: 1,
      enrich(input) {
        seen.push(`second:${input.content.trim()}`)
        return {
          tags: ['second'],
          summary: 'second summary',
          meta: { order: 2 }
        }
      }
    })
    const doc = await service.ingestText({
      kbId: 'kb1',
      title: 'Snapshot',
      content: '# Snapshot\n\nsnapshottoken original'
    })
    await service.waitForEnrichments(doc.doc.id)
    assert.deepEqual(seen, [
      'first:# Snapshot\n\nsnapshottoken original',
      'second:# Snapshot\n\nsnapshottoken original'
    ])
    const detail = await service.getDocDetail(doc.doc.id)
    assert.match(chunkText(detail.chunks), /firstreplacement content/)
    const meta = parseMeta(detail.doc)
    assert.equal(meta.enrichments['first-enricher'].summary, 'first summary')
    assert.equal(meta.enrichments['second-enricher'].summary, 'second summary')
    assert.equal(meta.enrichments['first-enricher'].meta.order, 1)
    assert.equal(meta.enrichments['second-enricher'].meta.order, 2)
    assert.ok(meta.tags.includes('first'))
    assert.ok(meta.tags.includes('second'))
  } finally {
    await env.cleanup()
  }
})

test('enricher ordering, kinds filter, failure and timeout warn and continue', async () => {
  const warnings = []
  const env = setup({
    logger: { warn: (message) => warnings.push(message), info() {} }
  })
  try {
    const { facade, service } = env
    const order = []
    let timeoutAborted = false
    facade.registerEnricher({
      id: 'boom',
      priority: 20,
      enrich() {
        order.push('boom')
        throw new Error('enricher boom')
      }
    })
    facade.registerEnricher({
      id: 'timeout',
      priority: 19,
      timeoutMs: 1,
      enrich(input, ctx) {
        order.push('timeout')
        return new Promise((resolve, reject) => {
          ctx.signal.addEventListener('abort', () => {
            timeoutAborted = true
            reject(new Error('aborted'))
          })
        })
      }
    })
    facade.registerEnricher({
      id: 'image-only',
      kinds: ['image'],
      priority: 30,
      enrich() {
        order.push('image-only')
        return { summary: 'never' }
      }
    })
    facade.registerEnricher({
      id: 'high',
      priority: 10,
      enrich() {
        order.push('high')
        return { summary: 'high summary', tags: ['high-tag'], meta: { rank: 10 } }
      }
    })
    facade.registerEnricher({
      id: 'equal-a',
      priority: 5,
      enrich() {
        order.push('equal-a')
        return { summary: 'equal-a summary' }
      }
    })
    facade.registerEnricher({
      id: 'equal-b',
      priority: 5,
      enrich() {
        order.push('equal-b')
        return { summary: 'equal-b summary' }
      }
    })
    facade.registerEnricher({
      id: 'low',
      priority: 1,
      enrich() {
        order.push('low')
        return { tags: ['low-tag'] }
      }
    })
    const doc = await service.ingestText({
      kbId: 'kb1',
      title: 'Order',
      content: '# Order\n\norderbody content'
    })
    await service.waitForEnrichments(doc.doc.id)
    assert.deepEqual(order, ['boom', 'timeout', 'high', 'equal-a', 'equal-b', 'low'])
    assert.equal(timeoutAborted, true)
    assert.ok(warnings.some((message) => message.includes('enricher boom failed')))
    assert.ok(warnings.some((message) => message.includes('enricher timeout failed')))
    const detail = await service.getDocDetail(doc.doc.id)
    const meta = parseMeta(detail.doc)
    assert.equal(meta.enrichments.high.summary, 'high summary')
    assert.equal(meta.enrichments['equal-a'].summary, 'equal-a summary')
    assert.equal(meta.enrichments['equal-b'].summary, 'equal-b summary')
    assert.equal(meta.enrichments['image-only'], undefined)
    assert.ok(meta.tags.includes('high-tag'))
    assert.ok(meta.tags.includes('low-tag'))
  } finally {
    await env.cleanup()
  }
})

test('enricher disposer, service.dispose and deleteDoc abort active work, ignore late results and stop future calls', async () => {
  const env = setup()
  try {
    const { facade, service, store } = env
    const gate = deferred()
    let calls = 0
    let aborted = false
    const plugin = applyPlugin(
      { kb_service: facade },
      {
        extractor: false,
        enricherId: 'cancellable',
        async enrich(input, ctx) {
          calls += 1
          ctx.signal.addEventListener('abort', () => {
            aborted = true
          })
          await gate.promise
          return { tags: ['late-tag'], summary: `late:${input.docId}` }
        }
      }
    )
    const doc = await service.ingestText({
      kbId: 'kb1',
      title: 'Cancel',
      content: '# Cancel\n\ncancelbody content'
    })
    await waitForValue(() => calls === 1)
    plugin.unload()
    await waitForValue(() => aborted)
    gate.resolve()
    await service.waitForEnrichments(doc.doc.id)
    await flush()
    const detail = await service.getDocDetail(doc.doc.id)
    const meta = parseMeta(detail.doc)
    assert.equal(meta.enrichments, undefined)
    assert.ok(!(meta.tags ?? []).includes('late-tag'))

    const next = await service.ingestText({
      kbId: 'kb1',
      title: 'After Unload',
      content: '# After\n\nafterbody content'
    })
    await service.waitForEnrichments(next.doc.id)
    assert.equal(calls, 1)

    const delGate = deferred()
    let delCalls = 0
    let delAborted = false
    facade.registerEnricher({
      id: 'delete-cancel',
      async enrich(input, ctx) {
        delCalls += 1
        ctx.signal.addEventListener('abort', () => {
          delAborted = true
        })
        await delGate.promise
        return { summary: 'ghost' }
      }
    })
    const toDelete = await service.ingestText({
      kbId: 'kb1',
      title: 'Delete Me',
      content: '# Delete\n\ndeletebody content'
    })
    await waitForValue(() => delCalls === 1)
    await service.deleteDoc(toDelete.doc.id)
    await waitForValue(() => delAborted)
    delGate.resolve()
    await service.waitForEnrichments(toDelete.doc.id)
    assert.equal(await store.getDocument(toDelete.doc.id), undefined)
    assert.equal(delCalls, 1)

    const disposeGate = deferred()
    let disposeCalls = 0
    let disposeAborted = false
    facade.registerEnricher({
      id: 'dispose-cancel',
      async enrich(input, ctx) {
        disposeCalls += 1
        ctx.signal.addEventListener('abort', () => {
          disposeAborted = true
        })
        await disposeGate.promise
        return { summary: 'ghost' }
      }
    })
    await service.ingestText({
      kbId: 'kb1',
      title: 'Dispose Me',
      content: '# Dispose\n\ndisposebody content'
    })
    await waitForValue(() => disposeCalls === 1)
    await service.dispose()
    await waitForValue(() => disposeAborted)
    disposeGate.resolve()
    await service.waitForEnrichments()
  } finally {
    await env.cleanup()
  }
})

test('newer content version supersedes active enrichment and coalesces pending work', async () => {
  const env = setup()
  try {
    const { facade, service } = env
    const seen = []
    const gates = []
    let calls = 0
    facade.registerEnricher({
      id: 'coalesce',
      async enrich(input, ctx) {
        calls += 1
        seen.push(input.content.trim())
        const gate = deferred()
        gates.push({ gate, signal: ctx.signal })
        const result = await gate.promise
        return result ?? { summary: `seen:${calls}` }
      }
    })
    const doc = await service.ingestText({
      kbId: 'kb1',
      title: 'Coalesce',
      content: '# V1\n\nversionone content'
    })
    await waitForValue(() => calls === 1)
    await service.updateDocContent({
      docId: doc.doc.id,
      content: '# V2\n\nversiontwo edited content'
    })
    gates[0].gate.resolve({ summary: 'stale' })
    await waitForValue(() => calls === 2)
    assert.equal(gates[0].signal.aborted, true)
    assert.match(seen[1], /versiontwo edited content/)
    gates[1].gate.resolve({ summary: 'fresh', meta: { version: 2 } })
    await service.waitForEnrichments(doc.doc.id)
    const detail = await service.getDocDetail(doc.doc.id)
    const meta = parseMeta(detail.doc)
    assert.equal(meta.enrichments.coalesce.summary, 'fresh')
    assert.equal(meta.enrichments.coalesce.meta.version, 2)
    assert.match(chunkText(detail.chunks), /versiontwo edited content/)
    assert.equal(calls, 2)
  } finally {
    await env.cleanup()
  }
})

test('pending enrichment queue stays bounded at 100 with concurrency 1', async () => {
  const warnings = []
  const env = setup({
    logger: { warn: (message) => warnings.push(message), info() {} }
  })
  try {
    const { facade, service } = env
    const waiters = []
    let calls = 0
    facade.registerEnricher({
      id: 'queue-gate',
      enrich() {
        calls += 1
        const gate = deferred()
        waiters.push(gate)
        return gate.promise
      }
    })
    const docIds = []
    for (let index = 0; index < 103; index += 1) {
      const created = await service.ingestText({
        kbId: 'kb1',
        title: `Doc ${index}`,
        content: `# Doc ${index}\n\nqueuebody token${index}`
      })
      docIds.push(created.doc.id)
      if (index === 0) await waitForValue(() => calls === 1)
    }
    assert.equal(calls, 1)
    assert.ok(warnings.some((message) => message.includes('enrichment queue is full')))
    const deadline = Date.now() + 20_000
    while (calls < 101) {
      for (const gate of waiters.splice(0)) gate.resolve({ tags: ['queued'] })
      if (Date.now() > deadline) throw new Error(`queue drain stalled at ${calls}`)
      await sleep(2)
    }
    for (const gate of waiters.splice(0)) gate.resolve({ tags: ['queued'] })
    await service.waitForEnrichments()
    assert.equal(calls, 101)
    const detail = await service.getDocDetail(docIds[0])
    assert.ok(parseMeta(detail.doc).tags.includes('queued'))
  } finally {
    await env.cleanup()
  }
})

test('enricher content replacement preserves pdf kind and updates searchable chunks', async () => {
  const env = setup({
    parser: async () => ({
      status: 'completed',
      kind: 'pdf',
      mime: 'application/pdf',
      content: '# Mixed\n\npdforiginaltoken body'
    })
  })
  try {
    const { facade, service } = env
    let calls = 0
    facade.registerEnricher({
      id: 'pdf-enricher',
      enrich(input) {
        calls += 1
        assert.equal(input.kind, 'pdf')
        return {
          content: '# Enriched PDF\n\npdfreplacedtoken body',
          tags: ['pdf-tag'],
          summary: 'pdf summary'
        }
      }
    })
    const created = await service.ingestFile({
      id: 'mixed-pdf',
      kbId: 'kb1',
      fileName: 'mixed.pdf',
      bytes: pdfBytes()
    })
    assert.equal(created.doc.kind, 'pdf')
    await service.waitForEnrichments('mixed-pdf')
    assert.equal(calls, 1)
    const detail = await service.getDocDetail('mixed-pdf')
    assert.equal(detail.doc.kind, 'pdf')
    assert.equal(detail.doc.mime, 'application/pdf')
    assert.match(chunkText(detail.chunks), /pdfreplacedtoken/)
    assert.doesNotMatch(chunkText(detail.chunks), /pdforiginaltoken/)
    const meta = parseMeta(detail.doc)
    assert.equal(meta.enrichments['pdf-enricher'].summary, 'pdf summary')
    assert.ok(meta.tags.includes('pdf-tag'))
    const hit = await service.search({ kbId: 'kb1', query: 'pdfreplacedtoken', mode: 'keyword' })
    assert.ok(hit.hits.some((item) => item.docId === 'mixed-pdf'))

    const chunkSnapshot = detail.chunks.map((chunk) => ({ id: chunk.id, content: chunk.content }))
    await service.updateDoc({ docId: 'mixed-pdf', title: 'Renamed PDF' })
    await service.waitForEnrichments('mixed-pdf')
    await sleep(20)
    await service.waitForEnrichments('mixed-pdf')
    assert.equal(calls, 1)
    const afterTitle = await service.getDocDetail('mixed-pdf')
    assert.equal(afterTitle.doc.title, 'Renamed PDF')
    assert.deepEqual(
      afterTitle.chunks.map((chunk) => ({ id: chunk.id, content: chunk.content })),
      chunkSnapshot
    )
  } finally {
    await env.cleanup()
  }
})

test('custom extractor documents enrich from extracted chunks and preserve routing across content replacement and reparse', async () => {
  const env = setup()
  try {
    const { facade, service } = env
    let extractCalls = 0
    facade.registerExtractor({
      id: 'custom-text',
      ext: ['foo'],
      mime: ['application/x-foo'],
      extract() {
        extractCalls += 1
        return {
          status: 'completed',
          kind: 'text',
          mime: 'application/x-foo',
          content: '# Extracted\n\nextractedtoken from custom format'
        }
      }
    })
    const seenInputs = []
    let enrichCalls = 0
    facade.registerEnricher({
      id: 'custom-enricher',
      enrich(input) {
        seenInputs.push(input.content)
        enrichCalls += 1
        if (enrichCalls === 1) {
          return {
            content: '# Replaced\n\nreplacedtoken body',
            tags: ['custom-tag'],
            summary: 'custom summary'
          }
        }
        return { summary: 'reparsed summary' }
      }
    })
    const raw = encoder.encode('BINARY\u0000RAWBYTES')
    const created = await service.ingestFile({
      kbId: 'kb1',
      fileName: 'sample.foo',
      bytes: raw
    })
    await service.waitForEnrichments(created.doc.id)
    assert.equal(extractCalls, 1)
    assert.equal(enrichCalls, 1)
    assert.match(seenInputs[0], /extractedtoken from custom format/)
    assert.doesNotMatch(seenInputs[0], /BINARY/)

    let detail = await service.getDocDetail(created.doc.id)
    assert.equal(detail.doc.file_name, 'sample.foo')
    assert.equal(detail.doc.mime, 'application/x-foo')
    assert.equal(detail.doc.kind, 'text')
    let meta = parseMeta(detail.doc)
    assert.equal(meta.customExtractor, 'custom-text')
    assert.equal(meta.enrichments['custom-enricher'].summary, 'custom summary')
    assert.ok(meta.tags.includes('custom-tag'))
    assert.match(chunkText(detail.chunks), /replacedtoken body/)
    assert.doesNotMatch(chunkText(detail.chunks), /BINARY/)

    const editable = await service.getEditableDocument(created.doc.id)
    assert.equal(editable.editable, true)
    assert.equal(editable.source, 'chunks')
    assert.match(editable.content, /replacedtoken body/)
    assert.doesNotMatch(editable.content, /BINARY/)

    const reparsed = await service.reparseDoc(created.doc.id)
    assert.equal(reparsed?.status, 'completed')
    await service.waitForEnrichments(created.doc.id)
    assert.equal(extractCalls, 2)
    assert.equal(enrichCalls, 2)
    detail = await service.getDocDetail(created.doc.id)
    assert.equal(detail.doc.file_name, 'sample.foo')
    assert.equal(detail.doc.mime, 'application/x-foo')
    assert.equal(detail.doc.kind, 'text')
    meta = parseMeta(detail.doc)
    assert.equal(meta.customExtractor, 'custom-text')
    assert.equal(meta.enrichments['custom-enricher'].summary, 'reparsed summary')
    assert.match(chunkText(detail.chunks), /extractedtoken from custom format/)
  } finally {
    await env.cleanup()
  }
})

test('matchUrl and mime-only extractors bypass the upload whitelist only when they match', async () => {
  const body = encoder.encode('remote-mime-bytes')
  const requestImpl = async () => ({
    statusCode: 200,
    header(name) {
      if (name.toLowerCase() === 'content-type') return 'application/x-custom'
      if (name.toLowerCase() === 'content-length') return String(body.length)
      return null
    },
    body: (async function* () {
      yield body
    })(),
    cancel() {}
  })
  const env = setup({
    safeFetchOptions: {
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      requestImpl
    }
  })
  try {
    const { facade, service } = env
    const disposeUrl = facade.registerExtractor({
      id: 'url-only',
      matchUrl(url) {
        return url.hostname === 'example.com' && url.pathname.endsWith('.bin')
      },
      extract() {
        return {
          status: 'completed',
          kind: 'text',
          mime: 'text/markdown',
          content: '# URL\n\nurlbypasstoken body'
        }
      }
    })
    const direct = await service.ingestFile({
      kbId: 'kb1',
      fileName: 'page.bin',
      sourcePath: 'https://example.com/page.bin',
      bytes: encoder.encode('direct-bin')
    })
    assert.equal(direct.doc.status, 'completed')
    assert.equal(direct.doc.fileName, 'page.bin')
    let detail = await service.getDocDetail(direct.doc.id)
    assert.match(chunkText(detail.chunks), /urlbypasstoken body/)
    assert.equal(parseMeta(detail.doc).customExtractor, 'url-only')

    await assert.rejects(
      service.ingestFile({
        kbId: 'kb1',
        fileName: 'other.bin',
        bytes: encoder.encode('other-bin')
      }),
      SecurityError
    )
    await assert.rejects(
      service.ingestFile({
        kbId: 'kb1',
        fileName: 'empty.bin',
        sourcePath: 'https://example.com/empty.bin',
        bytes: new Uint8Array()
      }),
      SecurityError
    )
    disposeUrl()

    const disposeMime = facade.registerExtractor({
      id: 'mime-only',
      mime: ['application/x-custom'],
      extract() {
        return {
          status: 'completed',
          kind: 'text',
          mime: 'application/x-custom',
          content: '# Mime\n\nmimebypasstoken body'
        }
      }
    })
    const fetched = await service.ingestUrl({
      kbId: 'kb1',
      url: 'https://example.com/files/page.bin'
    })
    assert.equal(fetched.doc.status, 'completed')
    assert.equal(fetched.doc.fileName, 'page.bin')
    assert.equal(fetched.doc.mime, 'application/x-custom')
    detail = await service.getDocDetail(fetched.doc.id)
    assert.match(chunkText(detail.chunks), /mimebypasstoken body/)
    assert.equal(parseMeta(detail.doc).customExtractor, 'mime-only')

    await assert.rejects(
      service.ingestUrl({
        kbId: 'kb1',
        url: 'https://example.com/.env.bin'
      }),
      SecurityError
    )
    disposeMime()
  } finally {
    await env.cleanup()
  }
})

test('deleteKb rejects a non-empty KB without cancelling active enrichment', async () => {
  const env = setup()
  try {
    const { facade, service, store } = env
    const gate = deferred()
    let calls = 0
    let aborted = false
    facade.registerEnricher({
      id: 'keep-active',
      async enrich(input, ctx) {
        calls += 1
        ctx.signal.addEventListener('abort', () => {
          aborted = true
        })
        await gate.promise
        return { summary: 'kept' }
      }
    })
    const doc = await service.ingestText({
      kbId: 'kb1',
      title: 'Keep',
      content: '# Keep\n\nkeepbody content'
    })
    await waitForValue(() => calls === 1)
    await assert.rejects(service.deleteKb('kb1'), InvalidArgumentError)
    assert.equal(aborted, false)
    gate.resolve()
    await service.waitForEnrichments(doc.doc.id)
    const detail = await service.getDocDetail(doc.doc.id)
    assert.equal(parseMeta(detail.doc).enrichments['keep-active'].summary, 'kept')
    assert.ok(await store.getDocument(doc.doc.id))
  } finally {
    await env.cleanup()
  }
})

test('extractor returned kind and mime are applied to the indexed document row', async () => {
  const env = setup()
  try {
    const { facade, service } = env
    facade.registerExtractor({
      id: 'probe-pdf',
      ext: ['probe'],
      extract() {
        return {
          status: 'completed',
          kind: 'pdf',
          mime: 'application/pdf',
          content: '# Probe\n\nprobetoken body',
          pageCount: 2,
          pdfType: 'TextBased'
        }
      }
    })
    const created = await service.ingestFile({
      id: 'probe-doc',
      kbId: 'kb1',
      fileName: 'scan.probe',
      bytes: encoder.encode('probe-raw')
    })
    assert.equal(created.doc.kind, 'pdf')
    assert.equal(created.doc.mime, 'application/pdf')
    assert.equal(created.doc.fileName, 'scan.probe')
    const detail = await service.getDocDetail('probe-doc')
    assert.equal(detail.doc.kind, 'pdf')
    assert.equal(detail.doc.mime, 'application/pdf')
    const meta = parseMeta(detail.doc)
    assert.equal(meta.customExtractor, 'probe-pdf')
    assert.equal(meta.pageCount, 2)
    assert.match(chunkText(detail.chunks), /probetoken body/)
    const hit = await service.search({ kbId: 'kb1', query: 'probetoken', mode: 'keyword' })
    assert.ok(hit.hits.some((item) => item.docId === 'probe-doc'))
  } finally {
    await env.cleanup()
  }
})

test('reparse after a built-in extension extractor unloads clears customExtractor and restores blob editing', async () => {
  const env = setup()
  try {
    const { facade, service } = env
    const dispose = facade.registerExtractor({
      id: 'md-override',
      ext: ['md'],
      priority: 10,
      extract() {
        return {
          status: 'completed',
          kind: 'text',
          mime: 'text/markdown',
          content: '# Extractor View\n\nextractorview token'
        }
      }
    })
    const original = '# Original Title\n\noriginalmarkdown body'
    const created = await service.ingestFile({
      kbId: 'kb1',
      fileName: 'note.md',
      bytes: encoder.encode(original)
    })
    let detail = await service.getDocDetail(created.doc.id)
    assert.equal(parseMeta(detail.doc).customExtractor, 'md-override')
    assert.match(chunkText(detail.chunks), /extractorview token/)
    let editable = await service.getEditableDocument(created.doc.id)
    assert.equal(editable.source, 'chunks')

    dispose()
    const reparsed = await service.reparseDoc(created.doc.id)
    assert.equal(reparsed?.status, 'completed')
    detail = await service.getDocDetail(created.doc.id)
    assert.equal(parseMeta(detail.doc).customExtractor, undefined)
    assert.match(chunkText(detail.chunks), /originalmarkdown body/)
    editable = await service.getEditableDocument(created.doc.id)
    assert.equal(editable.editable, true)
    assert.equal(editable.source, 'blob')
    assert.match(editable.content, /# Original Title/)
    assert.match(editable.content, /originalmarkdown body/)
  } finally {
    await env.cleanup()
  }
})

test('custom extractor uploads dedupe across parsed kinds for skip and update', async () => {
  const env = setup()
  try {
    const { facade, service, store } = env
    facade.registerExtractor({
      id: 'kind-pdf',
      ext: ['kpdf'],
      extract() {
        return {
          status: 'completed',
          kind: 'pdf',
          mime: 'application/pdf',
          content: '# PDF View\n\npdfdedupe token one'
        }
      }
    })
    const bytes = encoder.encode('same raw payload')
    const first = await service.ingestFile({
      id: 'kind-pdf-1',
      kbId: 'kb1',
      fileName: 'one.kpdf',
      bytes
    })
    assert.equal(first.duplicate, false)
    assert.equal(first.doc.kind, 'pdf')
    assert.equal(first.doc.mime, 'application/pdf')
    assert.equal(parseMeta((await service.getDocDetail(first.doc.id)).doc).customExtractor, 'kind-pdf')

    const skipped = await service.ingestFile({
      kbId: 'kb1',
      fileName: 'two.kpdf',
      bytes
    })
    assert.equal(skipped.duplicate, true)
    assert.equal(skipped.doc.id, first.doc.id)
    assert.equal(skipped.updated, undefined)
    assert.equal((await store.listDocuments('kb1')).length, 1)

    const updated = await service.ingestFile({
      kbId: 'kb1',
      fileName: 'three.kpdf',
      bytes,
      title: 'Updated Title',
      onDuplicate: 'update'
    })
    assert.equal(updated.duplicate, true)
    assert.equal(updated.updated, true)
    assert.equal(updated.doc.id, first.doc.id)
    assert.equal(updated.doc.kind, 'pdf')
    assert.equal(updated.doc.mime, 'application/pdf')
    assert.equal(updated.doc.fileName, 'three.kpdf')
    assert.equal(updated.doc.title, 'Updated Title')
    assert.equal((await store.listDocuments('kb1')).length, 1)
    const detail = await service.getDocDetail(first.doc.id)
    assert.equal(detail.doc.kind, 'pdf')
    assert.equal(detail.doc.mime, 'application/pdf')
    assert.equal(parseMeta(detail.doc).customExtractor, 'kind-pdf')
    assert.match(chunkText(detail.chunks), /pdfdedupe token one/)
  } finally {
    await env.cleanup()
  }
})

// ---- upsertBySourceKey -----------------------------------------------------

test('upsertBySourceKey creates, reports unchanged, updates metadata and preserves sourceKey through edits and enrichment', async () => {
  const env = setup()
  try {
    const { facade, service, store } = env
    const created = await facade.upsertBySourceKey({
      kbId: 'kb1',
      sourceKey: 'source-1',
      title: 'Title One',
      content: '# One\n\noriginalsourcetoken alpha',
      folderPath: 'docs/one',
      tags: ['tag-one'],
      docDate: '2025-01-02',
      effectiveFrom: '2025-01-01',
      effectiveUntil: '2025-12-31',
      sourcePath: '/srv/source-one.md'
    })
    assert.equal(created.created, true)
    assert.equal(created.unchanged, false)
    assert.equal(created.updated, false)
    assert.equal(created.duplicate, false)
    assert.equal(created.indexed, true)
    const docId = created.doc.id
    assert.equal(created.doc.folderPath, 'docs/one')
    assert.deepEqual(created.doc.tags, ['tag-one'])
    assert.equal(created.doc.docDate, '2025-01-02')
    let detail = await service.getDocDetail(docId)
    let meta = parseMeta(detail.doc)
    assert.equal(meta.sourceKey, 'source-1')
    assert.equal(meta.sourcePath, '/srv/source-one.md')
    assert.equal(detail.doc.effective_from, '2025-01-01')
    assert.equal(detail.doc.effective_until, '2025-12-31')
    assert.match(chunkText(detail.chunks), /originalsourcetoken/)

    const unchanged = await facade.upsertBySourceKey({
      kbId: 'kb1',
      sourceKey: 'source-1',
      title: 'Title One',
      content: '# One\n\noriginalsourcetoken alpha'
    })
    assert.equal(unchanged.created, false)
    assert.equal(unchanged.unchanged, true)
    assert.equal(unchanged.updated, false)
    assert.equal(unchanged.duplicate, true)
    assert.equal(unchanged.indexed, true)
    assert.equal(unchanged.doc.id, docId)
    assert.equal((await store.listDocuments('kb1')).length, 1)

    const changed = await facade.upsertBySourceKey({
      kbId: 'kb1',
      sourceKey: 'source-1',
      title: 'Title Two',
      content: '# Two\n\nupdatedsourcetoken beta',
      folderPath: 'docs/two',
      tags: ['tag-two'],
      docDate: '2025-02-03',
      effectiveFrom: '2025-02-01',
      effectiveUntil: null,
      sourcePath: '/srv/source-two.md'
    })
    assert.equal(changed.created, false)
    assert.equal(changed.unchanged, false)
    assert.equal(changed.updated, true)
    assert.equal(changed.duplicate, true)
    assert.equal(changed.doc.id, docId)
    detail = await service.getDocDetail(docId)
    meta = parseMeta(detail.doc)
    assert.equal(detail.doc.title, 'Title Two')
    assert.equal(detail.doc.folder_path, 'docs/two')
    assert.equal(detail.doc.doc_date, '2025-02-03')
    assert.equal(detail.doc.effective_from, '2025-02-01')
    assert.equal(detail.doc.effective_until, null)
    assert.equal(detail.doc.source_path, '/srv/source-two.md')
    assert.deepEqual(parseMeta(detail.doc).tags, ['tag-two'])
    assert.equal(meta.sourceKey, 'source-1')
    assert.match(chunkText(detail.chunks), /updatedsourcetoken/)
    const hit = await service.search({ kbId: 'kb1', query: 'updatedsourcetoken', mode: 'keyword' })
    assert.ok(hit.hits.some((item) => item.docId === docId))

    const chunkIdsBeforeMeta = detail.chunks.map((chunk) => chunk.id)
    const metaOnlyInput = {
      kbId: 'kb1',
      sourceKey: 'source-1',
      title: 'Title Meta',
      content: '# Two\n\nupdatedsourcetoken beta',
      folderPath: 'docs/meta',
      tags: ['tag-meta'],
      docDate: '2025-03-04',
      effectiveFrom: null,
      effectiveUntil: '2025-12-01',
      sourcePath: '/srv/meta.md'
    }
    const metaOnly = await facade.upsertBySourceKey(metaOnlyInput)
    assert.equal(metaOnly.created, false)
    assert.equal(metaOnly.unchanged, false)
    assert.equal(metaOnly.updated, true)
    assert.equal(metaOnly.duplicate, true)
    assert.equal(metaOnly.doc.id, docId)
    assert.equal(metaOnly.doc.title, 'Title Meta')
    assert.deepEqual(metaOnly.doc.tags, ['tag-meta'])
    assert.equal((await store.listDocuments('kb1')).length, 1)
    detail = await service.getDocDetail(docId)
    meta = parseMeta(detail.doc)
    assert.equal(detail.doc.title, 'Title Meta')
    assert.equal(detail.doc.folder_path, 'docs/meta')
    assert.deepEqual(meta.tags, ['tag-meta'])
    assert.equal(detail.doc.doc_date, '2025-03-04')
    assert.equal(detail.doc.effective_from, null)
    assert.equal(detail.doc.effective_until, '2025-12-01')
    assert.equal(detail.doc.source_path, '/srv/meta.md')
    assert.equal(meta.sourceKey, 'source-1')
    assert.equal(meta.sourcePath, '/srv/meta.md')
    assert.deepEqual(detail.chunks.map((chunk) => chunk.id), chunkIdsBeforeMeta)
    assert.match(chunkText(detail.chunks), /updatedsourcetoken/)
    const metaUnchanged = await facade.upsertBySourceKey(metaOnlyInput)
    assert.equal(metaUnchanged.created, false)
    assert.equal(metaUnchanged.unchanged, true)
    assert.equal(metaUnchanged.updated, false)
    assert.equal(metaUnchanged.duplicate, true)
    assert.equal(metaUnchanged.doc.id, docId)

    let enrichmentCalls = 0
    facade.registerEnricher({
      id: 'source-enricher',
      enrich(input) {
        enrichmentCalls += 1
        return {
          tags: ['enriched'],
          summary: `enriched:${input.title}`,
          meta: { seenTitle: input.title }
        }
      }
    })
    await service.updateDocContent({ docId, content: '# User Edit\n\nuseredittoken gamma' })
    await service.waitForEnrichments(docId)
    detail = await service.getDocDetail(docId)
    meta = parseMeta(detail.doc)
    assert.equal(meta.sourceKey, 'source-1')
    assert.equal(meta.enrichments['source-enricher'].summary, 'enriched:Title Meta')
    assert.ok(meta.tags.includes('enriched'))

    const afterEdit = await facade.upsertBySourceKey({
      kbId: 'kb1',
      sourceKey: 'source-1',
      title: 'Title Three',
      content: '# Three\n\nthirdsourcetoken delta'
    })
    assert.equal(afterEdit.updated, true)
    assert.equal(afterEdit.doc.id, docId)
    await service.waitForEnrichments(docId)
    detail = await service.getDocDetail(docId)
    meta = parseMeta(detail.doc)
    assert.equal(meta.sourceKey, 'source-1')
    assert.ok(enrichmentCalls >= 2)

    const otherKb = await facade.upsertBySourceKey({
      kbId: 'kb2',
      sourceKey: 'source-1',
      title: 'Other KB',
      content: '# Other\n\notherkbtoken omega'
    })
    assert.equal(otherKb.created, true)
    assert.notEqual(otherKb.doc.id, docId)
    assert.equal((await store.listDocuments('kb1')).length, 1)
    assert.equal((await store.listDocuments('kb2')).length, 1)

    await assert.rejects(
      facade.upsertBySourceKey({ kbId: 'missing', sourceKey: 's', title: 'T', content: 'C' }),
      InvalidArgumentError
    )
    await assert.rejects(
      facade.upsertBySourceKey({ kbId: 'kb1', sourceKey: '   ', title: 'T', content: 'C' }),
      InvalidArgumentError
    )
    await assert.rejects(
      facade.upsertBySourceKey({ kbId: 'kb1', sourceKey: 'x'.repeat(257), title: 'T', content: 'C' }),
      InvalidArgumentError
    )
    await assert.rejects(
      facade.upsertBySourceKey({ kbId: 'kb1', sourceKey: 's', title: '  ', content: 'C' }),
      InvalidArgumentError
    )
    await assert.rejects(
      facade.upsertBySourceKey({ kbId: 'kb1', sourceKey: 's', title: 'T', content: '' }),
      InvalidArgumentError
    )
    await assert.rejects(
      facade.upsertBySourceKey({ kbId: 'kb1', sourceKey: 's', title: 'x'.repeat(MAX_TITLE_CHARS + 1), content: 'C' }),
      InvalidArgumentError
    )
    await assert.rejects(
      facade.upsertBySourceKey({ kbId: 'kb1', sourceKey: 's', title: 'T', content: 'x'.repeat(MAX_INGEST_TEXT_CHARS + 1) }),
      InvalidArgumentError
    )
    await assert.rejects(
      facade.upsertBySourceKey({ kbId: 'kb1', sourceKey: 's', title: 'T', content: 'C', sourcePath: 'x'.repeat(MAX_SOURCE_PATH_CHARS + 1) }),
      InvalidArgumentError
    )
    await assert.rejects(
      facade.upsertBySourceKey({ kbId: 'kb1', sourceKey: 's', title: 'T', content: 'C', docDate: '2025/01/01' }),
      InvalidArgumentError
    )
    await assert.rejects(
      facade.upsertBySourceKey({ kbId: 'kb1', sourceKey: 's', title: 'T', content: 'C', tags: Array.from({ length: 21 }, (_, i) => `t${i}`) }),
      InvalidArgumentError
    )
  } finally {
    await env.cleanup()
  }
})

test('concurrent upserts with the same sourceKey create exactly one document', async () => {
  const env = setup()
  try {
    const { facade, service, store } = env
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        facade.upsertBySourceKey({
          kbId: 'kb1',
          sourceKey: 'racy-key',
          title: 'Racy',
          content: '# Racy\n\nracytoken body'
        })
      )
    )
    const ids = new Set(results.map((result) => result.doc.id))
    assert.equal(ids.size, 1)
    assert.equal(results.filter((result) => result.created).length, 1)
    assert.equal(results.filter((result) => result.unchanged).length, 4)
    assert.equal((await store.listDocuments('kb1')).length, 1)

    const updates = await Promise.all(
      Array.from({ length: 4 }, () =>
        facade.upsertBySourceKey({
          kbId: 'kb1',
          sourceKey: 'racy-key',
          title: 'Racy Updated',
          content: '# Racy Updated\n\nracyupdatedtoken body'
        })
      )
    )
    assert.equal(new Set(updates.map((result) => result.doc.id)).size, 1)
    assert.equal((await store.listDocuments('kb1')).length, 1)
    const detail = await service.getDocDetail(results[0].doc.id)
    assert.match(chunkText(detail.chunks), /racyupdatedtoken/)
    assert.equal(parseMeta(detail.doc).sourceKey, 'racy-key')
  } finally {
    await env.cleanup()
  }
})
