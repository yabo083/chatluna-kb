import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { KbStore } from '../src/runtime/store.ts'
import { KB_SETTINGS_DEFAULTS } from '../src/types.ts'
import {
  KbService,
  MAX_INGEST_TEXT_CHARS,
  MAX_VISION_IMAGE_BYTES,
  MAX_VISION_PDF_BYTES,
  chunkIdFromVectorId,
  clampSearchK,
  detectVectorExact,
  isIndexThresholdMet,
  isWithinValidity,
  vectorItemId,
  vectorNamespace
} from '../src/service.ts'
import { redactSecrets } from '../src/infra/redact.ts'
import { bindListen, bindVision, MAX_AUDIO_TRANSCRIPT_CHARS } from '../src/infra/multimodal.ts'
import { Bm25Index, rrfFuse, guardQuery, QUERY_MAX_CHARS, QUERY_MAX_TERMS } from '../src/index/bm25.ts'
import {
  assertSafeRelativePath,
  assertSafeUpload,
  checkZipBomb,
  detectMagic,
  fetchSafeRemoteUrl,
  isRestrictedAddress,
  resolveInsideRoot,
  SecurityError,
  ZipBombError,
  MAX_ZIP_UNCOMPRESSED_BYTES
} from '../src/infra/security.ts'
import {
  chunkDocument,
  chunkIndexText,
  isSeparatorOnlyText,
  parseWikiLinks,
  replaceInlineImages,
  stripImagePlaceholders
} from '../src/infra/chunker.ts'
import { createReranker, normalizeRerankConfig, RERANK_DEFAULTS } from '../src/search/rerank.ts'
import { resolveScope } from '../src/infra/policy/scope.ts'
import { resolveKbTarget } from '../src/infra/policy/acl.ts'
import { RULES_OVERRIDE_ID } from '../src/infra/policy/rules.ts'
import { friendlyErrorMessage } from '../src/infra/friendly-error.ts'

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
    return this.rows(name).filter((row) => matches(replaceQuery(query), row))
  }

  async upsert(name, rows) {
    for (const row of rows) this.table(name).set(row.id ?? row.key, { ...row })
  }

  async remove(name, query) {
    const table = this.table(name)
    for (const [key, row] of [...table.entries()]) {
      if (matches(replaceQuery(query), row)) table.delete(key)
    }
  }
}

function replaceQuery(query) {
  return query ?? {}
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
  namespaces = new Map()
  clearCalls = 0
  removeCalls = 0
  upsertCalls = 0
  failRemove = false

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
      this.ns(ns).set(item.id, { embedding: [...item.embedding], payload: item.payload })
    }
  }

  async search(ns, embedding, options = {}) {
    const results = []
    for (const [id, item] of this.ns(ns)) {
      if (options.filter !== undefined && !options.filter(item.payload)) continue
      results.push({ id, score: cosineDistance(embedding, item.embedding), payload: item.payload })
    }
    results.sort((left, right) => left.score - right.score || left.id.localeCompare(right.id))
    return results.slice(0, options.topK ?? 10)
  }

  async remove(ns, ids) {
    this.removeCalls += 1
    if (this.failRemove) throw new Error(`vector removal unavailable: ${ids.length} ids`)
    const map = this.ns(ns)
    for (const id of ids) {
      if (!map.has(id)) throw new Error(`vector id missing: ${id}`)
    }
    for (const id of ids) map.delete(id)
  }

  async clear(ns) {
    this.clearCalls += 1
    this.namespaces.delete(ns)
  }

  async dispose() {}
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

function setup(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-v3-test-'))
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
    kbs: [{ id: 'kb1', name: 'KB1', description: 'test kb' }],
    defaultKbId: 'kb1',
    embeddingModel: options.embeddingModel ?? 'test:embed',
    embeddingDim: 3,
    ...options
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

async function waitForValue(check, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > deadline) throw new Error('waitForValue timed out')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function tinyWAV(size = 64) {
  const bytes = new Uint8Array(Math.max(44, size))
  bytes.set([0x52, 0x49, 0x46, 0x46], 0)
  bytes.set([0x57, 0x41, 0x56, 0x45], 8)
  return bytes
}

function tinyMP3() {
  return new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xfb, 0x90, 0x00])
}

function audioSample(kind, salt = 0) {
  const samples = {
    wav: tinyWAV(64),
    mp3: tinyMP3(),
    aac: new Uint8Array([0xff, 0xf1, 0x50, 0x80, 0x00, 0x1f]),
    flac: new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0x00, 0x00, 0x00, 0x22]),
    ogg: new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00]),
    m4a: new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20]),
    webm: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81])
  }
  const base = samples[kind]
  if (base === undefined) throw new Error(`unknown audio sample ${kind}`)
  const out = new Uint8Array(base.length + 1)
  out.set(base, 0)
  out[base.length] = salt & 0xff
  return out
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

test('two-table CRUD, document views, chunk persistence and duplicate detection', async () => {
  const env = setup()
  try {
    const content = '# Intro\n\nAlpha apples and beta bananas.\n\n## Details\n\nGamma details here.'
    const first = await env.service.ingestText({
      id: 'doc-a',
      kbId: 'kb1',
      title: 'Doc A',
      content,
      docDate: '2026-12-21'
    })
    assert.equal(first.duplicate, false)
    assert.equal(first.doc.status, 'completed')
    assert.equal(first.indexed, true)
    assert.ok(first.doc.chunkCount > 0)
    assert.ok(env.db.rows('kb_chunks').length > 0)

    const rebuilt = await env.service.rebuildIndex('kb1')
    assert.equal(rebuilt.processed, 1)
    const doc = await env.store.getDocument('doc-a')
    assert.equal(doc.status, 'completed')
    assert.ok(doc.chunk_count > 0)
    assert.equal(doc.char_count, content.length)

    const chunks = await env.store.listChunks('doc-a')
    assert.equal(chunks.length, doc.chunk_count)
    assert.ok(chunks.every((chunk) => chunk.kb_id === 'kb1' && chunk.doc_id === 'doc-a'))
    assert.ok(chunks[0].context_prefix.includes('Doc A'))
    assert.ok(chunks.some((chunk) => chunk.context_prefix.includes('2026-12-21')))
    assert.ok(chunks.some((chunk) => chunk.heading_path === 'Intro'))
    assert.ok(chunks.some((chunk) => chunk.heading_path === 'Intro > Details'))

    const toc = JSON.parse(doc.toc_json)
    assert.ok(toc.some((entry) => entry.title === 'Intro'))
    assert.ok(toc.some((entry) => entry.title === 'Details'))

    const blobPath = join(env.dir, 'blobs', doc.storage_id)
    assert.ok(existsSync(blobPath))

    const duplicate = await env.service.ingestText({ kbId: 'kb1', title: 'Copy', content })
    assert.equal(duplicate.duplicate, true)
    assert.equal(duplicate.doc.id, 'doc-a')
    assert.equal((await env.store.listDocuments('kb1')).length, 1)

    const updated = await env.store.updateDocument('doc-a', { title: 'Doc A updated' })
    assert.equal(updated.title, 'Doc A updated')
    assert.equal(updated.updated_at > doc.updated_at, true)

    const listed = await env.service.listDocumentViews('kb1')
    assert.equal(listed.length, 1)
    assert.equal(listed[0].title, 'Doc A updated')
    assert.equal(listed[0].id, 'doc-a')
  } finally {
    env.cleanup()
  }
})

test('blobs are content-addressed and deleted only when refcount reaches zero', async () => {
  const env = setup()
  try {
    const bytes = new TextEncoder().encode('shared blob content')
    const a = await env.store.writeBlob(bytes, 'md')
    const b = await env.store.writeBlob(bytes, 'md')
    assert.equal(a.storageId, b.storageId)
    assert.equal(a.sha256, b.sha256)
    assert.equal(existsSync(join(env.dir, 'blobs', a.storageId)), true)

    const base = {
      kb_id: 'kb1',
      title: 'Ref',
      file_name: 'ref.md',
      source_path: '',
      folder_path: '',
      content_sha256: a.sha256,
      storage_id: a.storageId,
      kind: 'text',
      parent_doc_id: null,
      anchor_chunk_index: -1,
      mime: 'text/markdown',
      byte_size: bytes.byteLength,
      width: null,
      height: null,
      status: 'completed',
      error_message: null,
      chunk_count: 0,
      char_count: 12,
      toc_json: '[]',
      meta_json: '{}',
      doc_date: null,
      effective_from: null,
      effective_until: null,
      created_at: 1,
      updated_at: 1
    }
    await env.store.upsertDocument({ ...base, id: 'ref-1' })
    await env.store.upsertDocument({ ...base, id: 'ref-2' })
    await env.store.replaceChunks('kb1', 'ref-1', [
      { section_title: 'S', heading_path: '', heading_level: 1, page_no: null, context_prefix: '[Ref]', char_count: 4, content: 'body' }
    ])
    const firstPlan = await env.store.planDocumentDeletion('ref-1')
    assert.equal(firstPlan.chunkIds.length, 1)
    const firstDeleted = await env.store.applyDocumentDeletion(firstPlan)
    assert.equal(firstDeleted.removedChunks, 1)
    assert.deepEqual(firstDeleted.removedBlobs, [])
    assert.equal(existsSync(join(env.dir, 'blobs', a.storageId)), true)

    const secondPlan = await env.store.planDocumentDeletion('ref-2')
    const secondDeleted = await env.store.applyDocumentDeletion(secondPlan)
    assert.deepEqual(secondDeleted.removedBlobs, [a.storageId])
    assert.equal(existsSync(join(env.dir, 'blobs', a.storageId)), false)
  } finally {
    env.cleanup()
  }
})

test('vector threshold semantics: immediate lexical indexing, threshold eligibility at >= 50 docs', async () => {
  assert.equal(isIndexThresholdMet(49, 199_999), false)
  assert.equal(isIndexThresholdMet(50, 0), true)
  assert.equal(isIndexThresholdMet(49, 200_000), true)
  assert.equal(isIndexThresholdMet(0, 0), false)
  assert.equal(isIndexThresholdMet(1, 0), false)

  const env = setup()
  try {
    for (let index = 0; index < 49; index += 1) {
      const result = await env.service.ingestText({
        kbId: 'kb1',
        title: `Doc ${index}`,
        content: `# Doc ${index}\n\nalpha content number ${index}`
      })
      assert.equal(result.doc.status, 'completed')
      assert.ok(result.doc.chunkCount >= 1)
    }
    assert.equal(env.db.rows('kb_documents').length, 49)
    assert.ok(env.db.rows('kb_chunks').length >= 49)
    const stateBefore = await env.service.indexState('kb1')
    assert.equal(stateBefore.docCount, 49)
    assert.equal(stateBefore.thresholdMet, false)
    assert.equal(stateBefore.indexed, true)
    assert.equal(stateBefore.docsLimit, 50)
    assert.equal(stateBefore.charsLimit, 200_000)

    const fiftieth = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Doc 49',
      content: '# Doc 49\n\nalpha content number 49'
    })
    assert.equal(fiftieth.doc.status, 'completed')
    const stateAfter = await env.service.indexState('kb1')
    assert.equal(stateAfter.docCount, 50)
    assert.equal(stateAfter.thresholdMet, true)
    assert.equal(stateAfter.indexed, true)
    const docs = await env.store.listDocuments('kb1')
    assert.ok(docs.every((doc) => doc.status === 'completed' && doc.chunk_count >= 1))
    assert.ok(env.db.rows('kb_chunks').length >= 50)
  } finally {
    env.cleanup()
  }
})

test('security: path traversal, magic-byte MIME checks and Zip-Bomb guard', () => {
  for (const bad of ['../x', '..\\x', 'a/../../b', 'C:\\x', 'c:foo', '\\\\server\\share\\x', '//server/share', '/abs/path', 'a\u0000b']) {
    assert.throws(
      () => assertSafeRelativePath(bad),
      (error) => error instanceof SecurityError && error.code === 'UNSAFE_PATH',
      `expected ${JSON.stringify(bad)} to be rejected`
    )
  }
  assert.equal(assertSafeRelativePath('docs/./a.md'), 'docs/a.md')
  assert.throws(() => resolveInsideRoot('/tmp/kb-root', '../escape.md'), SecurityError)

  const png = tinyPNG()
  const accepted = assertSafeUpload('pics/cover.png', png)
  assert.equal(accepted.mime, 'image/png')
  assert.equal(accepted.kind, 'image')
  assert.equal(accepted.fileName, 'cover.png')

  assert.throws(
    () => assertSafeUpload('cover.txt', png),
    (error) => error instanceof SecurityError && error.code === 'FILE_SIGNATURE_MISMATCH'
  )
  assert.throws(
    () => assertSafeUpload('cover.jpg', png),
    (error) => error instanceof SecurityError && error.code === 'FILE_SIGNATURE_MISMATCH'
  )
  assert.throws(
    () => assertSafeUpload('fake.png', new TextEncoder().encode('not a png')),
    (error) => error instanceof SecurityError && error.code === 'FILE_SIGNATURE_MISMATCH'
  )
  assert.throws(
    () => assertSafeUpload('readme.md', new Uint8Array([0x4d, 0x5a, 0x90, 0x00])),
    (error) => error instanceof SecurityError && error.code === 'FILE_SIGNATURE_MISMATCH'
  )
  assert.throws(
    () => assertSafeUpload('evil.exe', png),
    (error) => error instanceof SecurityError && error.code === 'UNSUPPORTED_TYPE'
  )
  assert.equal(assertSafeUpload('note.md', new TextEncoder().encode('# hi')).mime, 'text/markdown')

  assert.throws(
    () => checkZipBomb([{ name: 'huge', uncompressedSize: MAX_ZIP_UNCOMPRESSED_BYTES + 1 }]),
    (error) => error instanceof ZipBombError && error.code === 'ZIP_BOMB'
  )
  const tooMany = Array.from({ length: 2001 }, (_, index) => ({ name: `f${index}`, uncompressedSize: 0 }))
  assert.throws(
    () => checkZipBomb(tooMany),
    (error) => error instanceof ZipBombError && error.code === 'ZIP_BOMB'
  )
  assert.equal(checkZipBomb([{ name: 'ok', uncompressedSize: MAX_ZIP_UNCOMPRESSED_BYTES }]).totalBytes, MAX_ZIP_UNCOMPRESSED_BYTES)
  assert.equal(checkZipBomb(Array.from({ length: 2000 }, (_, index) => ({ name: `f${index}`, uncompressedSize: 0 }))).count, 2000)
})

test('safe vector delete queries exact existing chunk ids and respects blob refcount', async () => {
  const embed = async (texts) => texts.map(() => [1, 0, 0])
  const env = setup({ embed })
  try {
    const docA = await env.service.ingestText({ id: 'doc-a', kbId: 'kb1', title: 'Doc A', content: '# A\n\nunique alpha content' })
    const docB = await env.service.ingestText({ id: 'doc-b', kbId: 'kb1', title: 'Doc B', content: '# B\n\nunique beta content' })
    await env.service.rebuildIndex('kb1')
    assert.equal(docA.doc.id, 'doc-a')
    assert.equal(docB.doc.id, 'doc-b')

    const chunksA = await env.store.listChunks('doc-a')
    const chunksB = await env.store.listChunks('doc-b')
    assert.ok(chunksA.length > 0 && chunksB.length > 0)
    const ns = vectorNamespace('kb1')
    assert.equal(ns, 'kb:kb1')
    assert.equal(vectorItemId('kb1', chunksA[0].id), `kb:kb1:${chunksA[0].id}`)
    assert.equal(chunkIdFromVectorId('kb1', `kb:kb1:${chunksA[0].id}`), chunksA[0].id)
    assert.equal(chunkIdFromVectorId('kb2', `kb:kb1:${chunksA[0].id}`), undefined)

    const vectorIdsBefore = env.vector.ids(ns)
    assert.ok(chunksA.every((chunk) => vectorIdsBefore.includes(`kb:kb1:${chunk.id}`)))
    assert.ok(chunksB.every((chunk) => vectorIdsBefore.includes(`kb:kb1:${chunk.id}`)))

    const docRowA = await env.store.getDocument('doc-a')
    const docRowB = await env.store.getDocument('doc-b')
    const blobA = join(env.dir, 'blobs', docRowA.storage_id)
    const blobB = join(env.dir, 'blobs', docRowB.storage_id)

    // FakeVectorStore.remove throws if any id is missing, matching luna-vdb's atomic failure behavior.
    const deleted = await env.service.deleteDoc('doc-a')
    assert.equal(deleted.deleted, true)
    assert.equal(deleted.removedChunks, chunksA.length)
    assert.ok(deleted.removedDocs.includes('doc-a'))

    const vectorIdsAfter = env.vector.ids(ns)
    assert.ok(chunksA.every((chunk) => !vectorIdsAfter.includes(`kb:kb1:${chunk.id}`)))
    assert.ok(chunksB.every((chunk) => vectorIdsAfter.includes(`kb:kb1:${chunk.id}`)))
    assert.equal((await env.store.listChunks('doc-a')).length, 0)
    assert.equal((await env.store.listChunks('doc-b')).length, chunksB.length)
    assert.equal(existsSync(blobA), false)
    assert.equal(existsSync(blobB), true)
  } finally {
    env.cleanup()
  }
})

test('half-open as_of_date validity interval filters both BM25 and vector paths', async () => {
  const embed = async (texts) => texts.map(() => [1, 0, 0])
  const env = setup({ embed })
  try {
    assert.equal(isWithinValidity('2025-01-01', '2025-06-01', '2024-12-31'), false)
    assert.equal(isWithinValidity('2025-01-01', '2025-06-01', '2025-01-01'), true)
    assert.equal(isWithinValidity('2025-01-01', '2025-06-01', '2025-05-31'), true)
    assert.equal(isWithinValidity('2025-01-01', '2025-06-01', '2025-06-01'), false)
    assert.equal(isWithinValidity(null, null, '2025-06-01'), true)
    assert.equal(isWithinValidity('2025-01-01', null, '2030-01-01'), true)

    await env.service.ingestText({
      id: 'doc-old',
      kbId: 'kb1',
      title: 'Old Notes',
      content: '# Comet\n\ncomet observation archive payload',
      effectiveFrom: '2025-01-01',
      effectiveUntil: '2025-06-01'
    })
    await env.service.ingestText({
      id: 'doc-new',
      kbId: 'kb1',
      title: 'New Notes',
      content: '# Comet\n\ncomet observation current payload',
      effectiveFrom: '2025-06-01'
    })
    await env.service.rebuildIndex('kb1')

    const stored = env.vector.ns('kb:kb1')
    assert.ok(stored.size >= 2)
    const payloads = [...stored.values()].map((item) => item.payload)
    assert.ok(payloads.some((payload) => payload.docId === 'doc-old' && payload.effectiveUntil === '2025-06-01'))
    assert.ok(payloads.some((payload) => payload.docId === 'doc-new' && payload.effectiveFrom === '2025-06-01'))

    const before = await env.service.search({ kbId: 'kb1', query: 'comet observation', asOfDate: '2024-12-31', k: 5 })
    assert.equal(before.hits.length, 0)
    assert.equal(before.degraded, false)

    const startOld = await env.service.search({ kbId: 'kb1', query: 'comet observation', asOfDate: '2025-01-01', k: 5 })
    assert.ok(startOld.hits.length > 0)
    assert.ok(startOld.hits.every((hit) => hit.docId === 'doc-old'))

    const endOld = await env.service.search({ kbId: 'kb1', query: 'comet observation', asOfDate: '2025-05-31', k: 5 })
    assert.ok(endOld.hits.length > 0)
    assert.ok(endOld.hits.every((hit) => hit.docId === 'doc-old'))

    const startNew = await env.service.search({ kbId: 'kb1', query: 'comet observation', asOfDate: '2025-06-01', k: 5 })
    assert.ok(startNew.hits.length > 0)
    assert.ok(startNew.hits.every((hit) => hit.docId === 'doc-new'))

    const future = await env.service.search({ kbId: 'kb1', query: 'comet observation', asOfDate: '2030-01-01', k: 5 })
    assert.ok(future.hits.length > 0)
    assert.ok(future.hits.every((hit) => hit.docId === 'doc-new'))

    const unfiltered = await env.service.search({ kbId: 'kb1', query: 'comet observation', k: 5 })
    const unfilteredDocs = new Set(unfiltered.hits.map((hit) => hit.docId))
    assert.ok(unfilteredDocs.has('doc-old'))
    assert.ok(unfilteredDocs.has('doc-new'))
  } finally {
    env.cleanup()
  }
})

test('probe quiet exit and zero-hit behavior', async () => {
  const env = setup()
  try {
    await env.service.ingestText({
      kbId: 'kb1',
      title: 'Space Notes',
      content: '# Nebula\n\nNebula observations are blue and distant.'
    })
    await env.service.rebuildIndex('kb1')

    const hit = await env.service.probe('kb1', 'nebula observations')
    assert.equal(hit.matched, true)
    assert.ok(hit.score > 0)
    assert.ok(hit.matchedTerms > 0)

    const zero = await env.service.probe('kb1', 'zzzznotfoundterm')
    assert.equal(zero.matched, false)
    assert.equal(zero.score, 0)

    const empty = await env.service.probe('kb1', '   ')
    assert.equal(empty.matched, false)
    assert.equal(empty.reason, 'empty_query')

    const guarded = guardQuery('x'.repeat(QUERY_MAX_CHARS + 50))
    assert.equal(guarded.text.length, QUERY_MAX_CHARS)
    const manyTerms = guardQuery(Array.from({ length: 200 }, (_, index) => `term${index}`).join(' '))
    assert.ok(manyTerms.terms.length <= QUERY_MAX_TERMS)
  } finally {
    env.cleanup()
  }
})

test('RRF fusion formula/order and degraded:true embed_unavailable fallback', async () => {
  const fused = rrfFuse([['a', 'b'], ['b', 'c']])
  assert.equal(fused[0].id, 'b')
  assert.ok(Math.abs(fused[0].rrf - (1 / 62 + 1 / 61)) < 1e-12)
  assert.deepEqual([...fused[0].ranks], [2, 1])
  assert.equal(fused[1].id, 'a')
  assert.ok(Math.abs(fused[1].rrf - 1 / 61) < 1e-12)
  assert.equal(fused[2].id, 'c')
  assert.ok(Math.abs(fused[2].rrf - 1 / 62) < 1e-12)

  const brokenEmbed = async () => {
    throw new Error('NoModelError: no embed model configured')
  }
  const vectorReady = setup({ embed: constantEmbed })
  try {
    await vectorReady.service.ingestText({
      kbId: 'kb1',
      title: 'Quantum',
      content: '# Notes\n\nquantum entanglement describes correlated particles'
    })
    await vectorReady.service.rebuildIndex('kb1')
    const brokenSearch = new KbService({
      store: vectorReady.store,
      vector: vectorReady.vector,
      kbs: [{ id: 'kb1', name: 'KB1', description: 'test kb' }],
      defaultKbId: 'kb1',
      embeddingModel: 'test:embed',
      embeddingDim: 3,
      embed: brokenEmbed
    })
    try {
      const result = await brokenSearch.search({ kbId: 'kb1', query: 'quantum entanglement', k: 5 })
      assert.equal(result.degraded, true)
      assert.equal(result.reason, 'embed_unavailable')
      assert.equal(result.mode, 'hybrid')
      assert.ok(result.hits.length > 0)
      assert.ok(result.hits.every((hit) => hit.degraded === true))
      assert.ok(result.hits.every((hit) => hit.vectorScore === null && hit.bm25Score > 0))
      assert.ok(result.hits.every((hit) => hit.rrfScore > 0))
    } finally {
      brokenSearch.dispose()
    }
  } finally {
    vectorReady.cleanup()
  }

  const embed = async (texts) => texts.map((text) => (text.includes('beta') ? [0, 1, 0] : [1, 0, 0]))
  const working = setup({ embed })
  try {
    await working.service.ingestText({ id: 'doc-alpha', kbId: 'kb1', title: 'Alpha', content: '# Alpha\n\nalpha alpha alpha' })
    await working.service.ingestText({ id: 'doc-beta', kbId: 'kb1', title: 'Beta', content: '# Beta\n\nbeta beta beta' })
    await working.service.rebuildIndex('kb1')
    const result = await working.service.search({ kbId: 'kb1', query: 'alpha', k: 5 })
    assert.equal(result.degraded, false)
    assert.ok(result.hits.length >= 2)
    assert.equal(result.hits[0].docId, 'doc-alpha')
    assert.ok(result.hits[0].bm25Score > 0)
    assert.equal(result.hits[0].bm25Rank, 1)
    assert.equal(result.hits[0].vectorRank, 1)
    assert.ok(result.hits[0].vectorScore <= result.hits[1].vectorScore)
    assert.ok(result.hits[0].rrfScore > result.hits[1].rrfScore)
  } finally {
    working.cleanup()
  }
})

test('ACL 404 for asset route and ACL-filtered getDocBrief', async () => {
  const env = setup()
  try {
    const doc = await env.service.ingestText({ id: 'secret-doc', kbId: 'kb1', title: 'Secret Doc', content: 'secret' })
    assert.equal(doc.doc.id, 'secret-doc')

    const png = tinyPNG()
    const asset = await env.service.ingestFile({
      id: 'asset-1',
      kbId: 'kb1',
      fileName: 'cover.png',
      bytes: png,
      title: 'Cover'
    })
    assert.equal(asset.doc.kind, 'image')

    const ok = await env.service.getAssetResponse('kb1', 'asset-1', { readableKbs: ['kb1'] })
    assert.equal(ok.status, 200)
    assert.equal(ok.asset.mime, 'image/png')
    assert.deepEqual(ok.asset.bytes, png)

    const wildcard = await env.service.getAssetResponse('kb1', 'asset-1', { readableKbs: ['*'] })
    assert.equal(wildcard.status, 200)

    const denied = await env.service.getAssetResponse('kb1', 'asset-1', { readableKbs: ['other-kb'] })
    assert.equal(denied.status, 404)
    const missingScope = await env.service.getAssetResponse('kb1', 'asset-1', undefined)
    assert.equal(missingScope.status, 404)
    const missingAsset = await env.service.getAssetResponse('kb1', 'no-such-asset', { readableKbs: ['kb1'] })
    assert.equal(missingAsset.status, 404)
    const wrongKb = await env.service.getAssetResponse('other-kb', 'asset-1', { readableKbs: ['*'] })
    assert.equal(wrongKb.status, 404)

    const brief = await env.service.getDocBrief('secret-doc', { readableKbs: ['kb1'] })
    assert.equal(brief?.title, 'Secret Doc')
    assert.equal(await env.service.getDocBrief('secret-doc', { readableKbs: ['other-kb'] }), undefined)
    assert.equal(await env.service.getDocBrief('secret-doc', undefined), undefined)
    assert.equal(await env.service.getDocBrief('missing', { readableKbs: ['*'] }), undefined)
  } finally {
    env.cleanup()
  }
})

test('wiki-link regex parser, chunker heading/context prefix and inline image placeholders', async () => {
  const links = parseWikiLinks([
    'See [[Target#Heading|Alias]] and [[Other]] and [[Target2#Solo]].',
    '[[kb-img:asset-1]] must be ignored.',
    '```',
    '[[InsideFence]]',
    '```',
    'Trailing [[Page|Label]]'
  ].join('\n'))
  assert.deepEqual(
    links.map((link) => ({ target: link.target, heading: link.heading, alias: link.alias, raw: link.raw })),
    [
      { target: 'Target', heading: 'Heading', alias: 'Alias', raw: '[[Target#Heading|Alias]]' },
      { target: 'Other', heading: undefined, alias: undefined, raw: '[[Other]]' },
      { target: 'Target2', heading: 'Solo', alias: undefined, raw: '[[Target2#Solo]]' },
      { target: 'Page', heading: undefined, alias: 'Label', raw: '[[Page|Label]]' }
    ]
  )

  const chunked = chunkDocument({
    title: 'Handbook',
    docDate: '2026-12-21',
    content: '# Chapter One\n\nFirst body text.\n\n## Section A\n\nSecond body text.\n\n```\n# Not a heading\n```'
  })
  assert.ok(chunked.chunks.length >= 2)
  const sectionChunk = chunked.chunks.find((chunk) => chunk.heading_path === 'Chapter One > Section A')
  assert.ok(sectionChunk !== undefined)
  assert.equal(sectionChunk.context_prefix, '[Handbook | Chapter One > Section A | 2026-12-21]')
  assert.equal(sectionChunk.section_title, 'Section A')
  assert.equal(sectionChunk.heading_level, 2)
  assert.ok(chunked.toc.some((entry) => entry.title === 'Chapter One' && entry.level === 1))
  assert.ok(chunked.toc.some((entry) => entry.title === 'Section A' && entry.level === 2))
  assert.ok(chunked.chunks.every((chunk) => !chunk.content.includes('# Not a heading') || chunk.content.includes('Not a heading')))

  assert.equal(stripImagePlaceholders('before [[kb-img:abc]] after'), 'before  after')
  assert.equal(chunkIndexText('[Handbook | Intro]', 'hello [[kb-img:a1]] world').includes('kb-img'), false)
  const replaced = replaceInlineImages('![alt](data:image/png;base64,AAA)', (url) =>
    url.startsWith('data:image/png') ? 'asset-9' : undefined
  )
  assert.equal(replaced, '[[kb-img:asset-9]]')

  const env = setup()
  try {
    const base64 = Buffer.from(tinyPNG()).toString('base64')
    const result = await env.service.ingestText({
      id: 'inline-doc',
      kbId: 'kb1',
      title: 'Inline Doc',
      content: `# Inline\n\nSee ![pixel](data:image/png;base64,${base64}) here.`
    })
    assert.equal(result.duplicate, false)
    await env.service.rebuildIndex('kb1')
    const chunks = await env.store.listChunks('inline-doc')
    assert.ok(chunks.length > 0)
    assert.ok(chunks.some((chunk) => /\[\[kb-img:[^\]]+\]\]/u.test(chunk.content)))
    const assets = await env.store.listChildAssets('inline-doc')
    assert.equal(assets.length, 1)
    assert.equal(assets[0].kind, 'image')
    assert.equal(assets[0].status, 'pending_transcribe')
    const id = assets[0].id
    assert.ok(chunks.some((chunk) => chunk.content.includes(`[[kb-img:${id}]]`)))
    const placeholderHits = await env.service.search({ kbId: 'kb1', query: `[[kb-img:${id}]]`, mode: 'keyword', k: 5 })
    assert.equal(placeholderHits.hits.length, 0)
  } finally {
    env.cleanup()
  }
})

test('rerank port: defaults, fail-open on 401/402/403 and long deterministic cooldown', async () => {
  const defaults = normalizeRerankConfig({})
  assert.deepEqual(defaults, { ...RERANK_DEFAULTS })
  assert.equal(defaults.timeoutMs, 3500)

  let now = 10_000
  const reranker = createReranker({
    config: { enabled: true, timeoutMs: 3500 },
    now: () => now,
    callRerank: async () => {
      const error = new Error('quota exhausted')
      error.status = 402
      throw error
    }
  })
  const hits = [
    { id: 'a', title: 'A', content: 'alpha' },
    { id: 'b', title: 'B', content: 'beta' }
  ]
  const plan = reranker.plan(5)
  assert.equal(plan.enabled, true)
  const result = await reranker.apply('alpha', hits, 5, plan)
  assert.deepEqual(result.hits.map((hit) => hit.id), ['a', 'b'])
  assert.equal(result.meta.reranked, false)
  assert.equal(result.meta.rerank_degraded, true)
  assert.equal(result.meta.rerank_reason, 'model_unavailable')
  const snapshot = reranker.snapshot()
  assert.equal(snapshot.state, 'OPEN')
  assert.ok(snapshot.openedUntil >= now + 300_000)

  const invalid = createReranker({
    config: { enabled: true },
    callRerank: async () => ({ scores: [Number.NaN, 1] })
  })
  const invalidResult = await invalid.apply('q', hits, 5, invalid.plan(5))
  assert.equal(invalidResult.meta.rerank_degraded, true)
  assert.equal(invalidResult.meta.rerank_reason, 'invalid_response')
  assert.deepEqual(invalidResult.hits.map((hit) => hit.id), ['a', 'b'])

  const success = createReranker({
    config: { enabled: true },
    callRerank: async () => ({ scores: [0.1, 0.9] })
  })
  const successResult = await success.apply('q', hits, 5, success.plan(5))
  assert.equal(successResult.meta.reranked, true)
  assert.deepEqual(successResult.hits.map((hit) => hit.id), ['b', 'a'])
  assert.equal(successResult.hits[0].rerankScore, 0.9)

  const slow = createReranker({
    config: { enabled: true, timeoutMs: 500 },
    callRerank: () => new Promise(() => {})
  })
  const slowStarted = Date.now()
  const slowResult = await slow.apply('q', hits, 5, slow.plan(5))
  assert.ok(Date.now() - slowStarted < 2000)
  assert.equal(slowResult.meta.rerank_degraded, true)
  assert.equal(slowResult.meta.rerank_reason, 'timeout')
  assert.deepEqual(slowResult.hits.map((hit) => hit.id), ['a', 'b'])
})

function constantEmbed(texts) {
  return Promise.resolve(texts.map(() => [1, 0, 0]))
}

async function seedThresholdDocs(service, count, prefix = 'threshold') {
  for (let index = 0; index < count; index += 1) {
    await service.ingestText({
      id: `${prefix}-${index}`,
      kbId: 'kb1',
      title: `${prefix} ${index}`,
      content: `Unique threshold document number ${index} with alpha content.`
    })
  }
}

test('vector lifecycle: rebuild clears namespace once and never removes per-document ids after clear', async () => {
  const env = setup({ embed: constantEmbed })
  try {
    await seedThresholdDocs(env.service, 51)
    await waitFor(
      async () => JSON.parse((await env.store.getDocument('threshold-0')).meta_json).vectorIndexed === true,
      'threshold backfill vectorization'
    )
    const beforeRebuild = await env.store.getDocument('threshold-0')
    assert.equal(JSON.parse(beforeRebuild.meta_json).vectorIndexed, true)
    assert.ok(env.vector.ids('kb:kb1').length > 0)
    // Backfill may still be scheduling remaining docs; rebuildIndex cancels it and re-embeds deterministically.
    await waitFor(
      async () => (await env.store.listDocuments('kb1')).every((doc) => JSON.parse(doc.meta_json).vectorIndexed === true),
      'full threshold backfill'
    )
    env.vector.clearCalls = 0
    env.vector.removeCalls = 0
    env.vector.upsertCalls = 0

    const rebuilt = await env.service.rebuildIndex('kb1')
    assert.equal(rebuilt.processed, 51)
    assert.equal(env.vector.clearCalls, 1)
    assert.equal(env.vector.removeCalls, 0)
    assert.equal(env.vector.upsertCalls, 51)
    assert.ok(env.vector.ids('kb:kb1').length > 0)
    for (const id of ['threshold-0', 'threshold-50']) {
      const doc = await env.store.getDocument(id)
      assert.equal(JSON.parse(doc.meta_json).vectorIndexed, true)
    }
    const reopened = await env.service.search({ kbId: 'kb1', query: 'alpha', mode: 'keyword', k: 5 })
    assert.ok(reopened.hits.length > 0)
  } finally {
    env.cleanup()
  }
})

test('small keyword-only KB searches in keyword mode with zero embed calls and no JIT rebuild', async () => {
  let embedCalls = 0
  const env = setup({
    embed: async (texts) => {
      embedCalls += 1
      return texts.map(() => [1, 0, 0])
    }
  })
  try {
    const ingested = await env.service.ingestText({
      id: 'small-doc',
      kbId: 'kb1',
      title: 'Small KB',
      content: 'alpha beta small kb content'
    })
    assert.equal(ingested.doc.status, 'completed')
    assert.equal(embedCalls, 0)
    assert.equal(JSON.parse((await env.store.getDocument('small-doc')).meta_json).vectorIndexed, false)

    let rebuildCalls = 0
    const originalRebuild = env.service.rebuildIndex.bind(env.service)
    env.service.rebuildIndex = (kbId) => {
      rebuildCalls += 1
      return originalRebuild(kbId)
    }
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const result = await env.service.search({ kbId: 'kb1', query: 'alpha beta', mode: 'hybrid', k: 5 })
      assert.equal(result.mode, 'keyword')
      assert.equal(result.degraded, false)
      assert.equal(result.reason, undefined)
      assert.ok(result.hits.length > 0)
    }
    assert.equal(embedCalls, 0)
    assert.equal(rebuildCalls, 0)
    assert.equal(JSON.parse((await env.store.getDocument('small-doc')).meta_json).vectorIndexed, false)
  } finally {
    env.cleanup()
  }
})

test('reparseDoc marks processing, reports completed counts, and surfaces real failures without wiping chunks', async () => {
  let observedStatus = ''
  let fail = false
  let env
  env = setup({
    parser: async () => {
      const row = await env.store.getDocument('reparse-doc')
      observedStatus = row?.status ?? ''
      if (fail) {
        return { status: 'failed', errorMessage: 'synthetic parse failure' }
      }
      return {
        status: 'completed',
        content: `# Title\n\n${'alpha beta gamma '.repeat(30)}`,
        pageCount: 1
      }
    }
  })
  try {
    await env.service.ingestText({
      id: 'reparse-doc',
      kbId: 'kb1',
      title: 'Reparse Doc',
      content: 'initial content'
    })
    const ok = await env.service.reparseDoc('reparse-doc')
    assert.equal(observedStatus, 'processing')
    assert.equal(ok.status, 'completed')
    assert.equal(ok.error_message, null)
    assert.ok(ok.chunk_count > 0)
    const chunksAfterOk = await env.store.listChunks('reparse-doc')
    assert.equal(chunksAfterOk.length, ok.chunk_count)
    const okUpdatedAt = ok.updated_at

    fail = true
    const failed = await env.service.reparseDoc('reparse-doc')
    assert.equal(observedStatus, 'processing')
    assert.equal(failed.status, 'failed')
    assert.equal(failed.error_message, friendlyErrorMessage('synthetic parse failure'))
    assert.ok(failed.updated_at > okUpdatedAt)
    const chunksAfterFail = await env.store.listChunks('reparse-doc')
    assert.equal(chunksAfterFail.length, chunksAfterOk.length)
  } finally {
    env.cleanup()
  }
})

test('manual rebuildIndex vectorizes a small KB below auto threshold and enables hybrid search', async () => {
  let embedCalls = 0
  const env = setup({
    embed: async (texts) => {
      embedCalls += 1
      return texts.map(() => [1, 0, 0])
    }
  })
  try {
    await env.service.ingestText({
      id: 'manual-doc',
      kbId: 'kb1',
      title: 'Manual',
      content: 'alpha manual vector content'
    })
    assert.equal(embedCalls, 0)
    const below = await env.service.search({ kbId: 'kb1', query: 'alpha', k: 5 })
    assert.equal(below.mode, 'keyword')
    assert.equal(embedCalls, 0)

    const rebuilt = await env.service.rebuildIndex('kb1')
    assert.equal(rebuilt.processed, 1)
    assert.ok(embedCalls >= 1)
    const doc = await env.store.getDocument('manual-doc')
    assert.equal(JSON.parse(doc.meta_json).vectorIndexed, true)

    embedCalls = 0
    const hybrid = await env.service.search({ kbId: 'kb1', query: 'alpha', k: 5 })
    assert.equal(hybrid.mode, 'hybrid')
    assert.equal(hybrid.degraded, false)
    assert.ok(hybrid.hits.length > 0)
    assert.ok(embedCalls >= 1)
  } finally {
    env.cleanup()
  }
})

test('vector lifecycle: delete and reparse skip vector removal when embed was unset or failed, and tolerate stale removal errors', async () => {
  const noEmbed = setup({ embed: undefined })
  try {
    await seedThresholdDocs(noEmbed.service, 51, 'noembed')
    const indexedDoc = await noEmbed.store.getDocument('noembed-0')
    assert.equal(JSON.parse(indexedDoc.meta_json).vectorIndexed, false)
    assert.equal(noEmbed.vector.upsertCalls, 0)
    noEmbed.vector.removeCalls = 0
    const deleted = await noEmbed.service.deleteDoc('noembed-0')
    assert.equal(deleted.deleted, true)
    assert.equal(noEmbed.vector.removeCalls, 0)
    const reparsed = await noEmbed.service.reparseDoc('noembed-1')
    assert.equal(reparsed.status, 'completed')
    assert.equal(noEmbed.vector.removeCalls, 0)
  } finally {
    noEmbed.cleanup()
  }

  const failedEmbed = setup({
    embed: async () => {
      throw new Error('embed provider down')
    }
  })
  try {
    await failedEmbed.service.ingestText({ id: 'fail-embed', kbId: 'kb1', title: 'Fail embed', content: 'alpha content for failed embed' })
    await failedEmbed.service.rebuildIndex('kb1')
    const doc = await failedEmbed.store.getDocument('fail-embed')
    assert.equal(JSON.parse(doc.meta_json).vectorIndexed, false)
    failedEmbed.vector.failRemove = true
    failedEmbed.vector.removeCalls = 0
    const deleted = await failedEmbed.service.deleteDoc('fail-embed')
    assert.equal(deleted.deleted, true)
    assert.equal(failedEmbed.vector.removeCalls, 0)
  } finally {
    failedEmbed.cleanup()
  }

  const staleVector = setup({ embed: constantEmbed })
  try {
    await staleVector.service.ingestText({ id: 'stale-doc', kbId: 'kb1', title: 'Stale', content: 'alpha content for stale vectors' })
    await staleVector.service.rebuildIndex('kb1')
    await staleVector.service.ingestText({ id: 'stale-doc-2', kbId: 'kb1', title: 'Stale 2', content: 'beta content for stale vectors' })
    await staleVector.service.rebuildIndex('kb1')
    staleVector.vector.failRemove = true
    staleVector.vector.removeCalls = 0
    const deleted = await staleVector.service.deleteDoc('stale-doc')
    assert.equal(deleted.deleted, true)
    assert.equal(staleVector.vector.removeCalls, 1)
    assert.equal(await staleVector.store.getDocument('stale-doc'), undefined)
  } finally {
    staleVector.cleanup()
  }
})

test('exact-mode engine view reports detected backend metadata and never fabricates exact: true', () => {
  const unknown = setup()
  try {
    const view = unknown.service.getEngineView()
    assert.equal(view.exact, null)
    assert.equal(view.exactConfigured, true)
    assert.equal(view.exactSource, 'unknown')
    assert.equal(detectVectorExact({ backend: { options: { exact: true } } }), true)
    assert.equal(detectVectorExact({ store: { exact: true } }), true)
    assert.equal(detectVectorExact({}), null)
  } finally {
    unknown.cleanup()
  }
  const declared = new FakeVectorStore()
  declared.config = { exact: false }
  const env = setup({ vector: declared })
  try {
    const view = env.service.getEngineView()
    assert.equal(view.exact, false)
    assert.equal(view.exactSource, 'backend')
  } finally {
    env.cleanup()
  }
  const deferred = setup({ vectorExact: null, readVector: () => ({ store: { exact: true } }) })
  try {
    const view = deferred.service.getEngineView()
    assert.equal(view.exact, true)
    assert.equal(view.exactSource, 'backend')
  } finally {
    deferred.cleanup()
  }
  const unreported = setup({ vectorExact: null, readVector: () => ({}) })
  try {
    const view = unreported.service.getEngineView()
    assert.equal(view.exact, null)
    assert.equal(view.exactSource, 'unknown')
  } finally {
    unreported.cleanup()
  }
})

test('redaction: zero-token secret/PII patterns and pre-write redaction before persistence and indexing', async () => {
  const secret = 'sk-abcdefghijklmnopqrstuvwxyz123456'
  const sample = [
    `API ${secret}`,
    'Authorization: Bearer abcdefghijklmnop123456',
    '{"password":"supersecret-value","user":"alice"}',
    '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY-----',
    'ID 110105199001011234',
    'card 6222021234567890123',
    'phone 13800138000'
  ].join('\n')
  const direct = redactSecrets(sample)
  assert.equal(direct.redacted, true)
  assert.equal(direct.text.includes(secret), false)
  assert.equal(direct.text.includes('supersecret-value'), false)
  assert.equal(direct.text.includes('110105199001011234'), false)
  assert.equal(direct.text.includes('6222021234567890123'), false)
  assert.equal(direct.text.includes('13800138000'), false)
  for (const token of ['[REDACTED:API_KEY]', '[REDACTED:TOKEN]', '[REDACTED:SECRET]', '[REDACTED:PEM]', '[REDACTED:ID_CARD]', '[REDACTED:BANK_CARD]', '[REDACTED:PHONE]']) {
    assert.ok(direct.text.includes(token), `missing ${token}`)
  }
  assert.ok(direct.counts.some((entry) => entry.type === 'API_KEY' && entry.count === 1))

  const env = setup()
  try {
    const ingested = await env.service.ingestText({
      id: 'secret-text',
      kbId: 'kb1',
      title: 'Secret note',
      content: `Token ${secret}\npassword="supersecret-value"`
    })
    const doc = await env.store.getDocument(ingested.doc.id)
    assert.equal(JSON.parse(doc.meta_json).redactionAudit.redacted, true)
    const stored = new TextDecoder().decode(await env.store.readBlob(doc.storage_id))
    assert.equal(stored.includes(secret), false)
    assert.ok(stored.includes('[REDACTED:API_KEY]'))

    await env.service.ingestFile({
      id: 'secret-file',
      kbId: 'kb1',
      fileName: 'secret.txt',
      bytes: new TextEncoder().encode(`Phone 13800138000 and token ${secret}`)
    })
    await env.service.rebuildIndex('kb1')
    const chunks = await env.store.listChunksForKb('kb1')
    assert.ok(chunks.length > 0)
    const joined = chunks.map((chunk) => chunk.content).join('\n')
    assert.equal(joined.includes(secret), false)
    assert.equal(joined.includes('13800138000'), false)
    assert.ok(joined.includes('[REDACTED:PHONE]'))
  } finally {
    env.cleanup()
  }
})

test('input bounds, image upload pending_transcribe and multibyte char_count consistency', async () => {
  const env = setup()
  try {
    await assert.rejects(
      env.service.ingestText({ kbId: 'kb1', title: 'Huge', content: 'a'.repeat(MAX_INGEST_TEXT_CHARS + 1) }),
      /exceeds/
    )
    await assert.rejects(env.service.ingestText({ kbId: 'kb1', title: 'x'.repeat(513), content: 'ok' }), /exceeds/)

    const text = '你好🙂世界'
    const textDoc = await env.service.ingestText({ id: 'multi-text', kbId: 'kb1', title: 'Multibyte', content: text })
    assert.equal(textDoc.doc.charCount, 5)
    const fileDoc = await env.service.ingestFile({
      id: 'multi-file',
      kbId: 'kb1',
      fileName: 'multi.txt',
      bytes: new TextEncoder().encode(`${text}!`)
    })
    assert.equal(fileDoc.doc.charCount, 6)
    await env.service.rebuildIndex('kb1')
    assert.equal((await env.store.getDocument('multi-text')).char_count, 5)

    const image = await env.service.ingestFile({
      id: 'uploaded-image',
      kbId: 'kb1',
      fileName: 'pixel.png',
      bytes: tinyPNG()
    })
    assert.equal(image.doc.status, 'pending_transcribe')
    assert.equal(image.doc.kind, 'image')
    assert.equal(image.doc.charCount, 0)
    assert.equal(image.doc.chunkCount, 0)
    const stats = await env.service.getKbStats('kb1')
    assert.equal(stats.pendingTranscribeCount, 1)
  } finally {
    env.cleanup()
  }
})

test('kb metadata: create/update/override YAML seeds, reject deleting non-empty KB and allow empty deletion', async () => {
  const env = setup({
    kbs: [{ id: 'kb1', name: 'Seed KB', description: 'seed description', embeddingModel: 'seed:model', embeddingDim: 4 }]
  })
  try {
    const created = await env.service.createKb({
      name: 'Fresh KB',
      description: 'fresh description',
      embeddingModel: 'fresh:model',
      embeddingDim: 8
    })
    assert.ok(created.id !== '')
    assert.equal(created.name, 'Fresh KB')
    const catalogAfterCreate = env.service.listKbCatalog()
    assert.ok(catalogAfterCreate.some((kb) => kb.id === created.id && kb.name === 'Fresh KB'))
    assert.equal(catalogAfterCreate.find((kb) => kb.id === 'kb1')?.name, 'Seed KB')

    await env.service.updateKb('kb1', { name: 'Renamed Seed', description: 'overridden description' })
    await env.service.refreshKbMeta()
    const renamed = env.service.rt.effectiveKb('kb1')
    assert.equal(renamed?.name, 'Renamed Seed')
    assert.equal(renamed?.description, 'overridden description')
    assert.equal(renamed?.embeddingModel, 'seed:model')
    assert.equal(renamed?.embeddingDim, 4)
    assert.equal(env.db.rows('kb_meta').length, 2)

    await env.service.updateKb(created.id, { name: 'Fresh Renamed', embeddingDim: 16 })
    const overview = await env.service.getOverview()
    const stats = overview.kbs.find((kb) => kb.kbId === created.id)
    assert.equal(stats?.name, 'Fresh Renamed')
    assert.equal(stats?.embeddingDim, 16)
    assert.equal(overview.kbs.find((kb) => kb.kbId === 'kb1')?.name, 'Renamed Seed')

    await env.service.ingestText({
      id: 'fresh-doc',
      kbId: created.id,
      title: 'Fresh Doc',
      content: 'alpha fresh kb content'
    })
    await assert.rejects(env.service.deleteKb(created.id), /not empty/)
    const docs = await env.store.listDocuments(created.id)
    assert.equal(docs.length, 1)
    await env.service.deleteDoc(docs[0].id)
    assert.deepEqual(await env.service.deleteKb(created.id), { deleted: true })
    assert.equal(env.service.rt.effectiveKb(created.id), undefined)
    assert.equal(env.service.listKbCatalog().some((kb) => kb.id === created.id), false)

    assert.deepEqual(await env.service.deleteKb('kb1'), { deleted: true })
    assert.equal(env.service.rt.effectiveKb('kb1'), undefined)
    assert.equal(env.service.listKbCatalog().some((kb) => kb.id === 'kb1'), false)
  } finally {
    env.cleanup()
  }
})

test('routing rules: kb_rules overrides config live, supports explicit empty override, validation and legacy missing table', async () => {
  const configRules = [{
    id: 'owner-all',
    match: { platform: 'webui' },
    readableKbs: ['*'],
    writableKbs: ['*'],
    manageableKbs: ['*']
  }]
  const env = setup({ rules: configRules })
  try {
    assert.equal(env.service.getRulesSource(), 'config')
    assert.deepEqual(env.service.getRules().map((rule) => rule.id), ['owner-all'])
    await env.service.refreshRules()
    assert.equal(env.service.getRulesSource(), 'config')

    const dynamicConfig = {
      rules: configRules,
      getRules: () => env.service.getRules()
    }
    const before = await resolveScope(
      { permissions: { levelOf: () => 4 } },
      dynamicConfig,
      { location: { platform: 'webui', user: 'u1' }, actor: { user: 'u1' } }
    )
    assert.equal(before.matchedRuleId, 'owner-all')
    assert.deepEqual(before.readableKbs, ['*'])

    await assert.rejects(
      env.service.setRules([{ id: 'bad', match: { minLevel: 6 } }]),
      /INVALID_ARGUMENT/
    )
    await assert.rejects(env.service.setRules('not-an-array'), /INVALID_ARGUMENT/)
    await assert.rejects(
      env.service.setRules([{ id: 'dup', readableKbs: ['*'] }, { id: 'dup', readableKbs: ['kb1'] }]),
      /duplicate/
    )
    assert.equal(env.service.getRulesSource(), 'config')
    assert.deepEqual(env.service.getRules().map((rule) => rule.id), ['owner-all'])

    const nextRules = [{
      id: 'webui-readers',
      match: { scene: 'all', platform: 'webui', minLevel: 3 },
      defaultKb: 'kb1',
      readableKbs: ['kb1'],
      writableKbs: [],
      manageableKbs: []
    }]
    const saved = await env.service.setRules(nextRules)
    assert.equal(saved.source, 'db')
    assert.deepEqual(saved.rules.map((rule) => rule.id), ['webui-readers'])
    assert.equal(env.service.getRulesSource(), 'db')
    assert.equal(env.db.rows('kb_rules').length, 1)
    const storedRow = env.db.rows('kb_rules')[0]
    assert.equal(JSON.parse(storedRow.payload_json).id, 'webui-readers')

    const after = await resolveScope(
      { permissions: { levelOf: () => 4 } },
      dynamicConfig,
      { location: { platform: 'webui', user: 'u1' }, actor: { user: 'u1' } }
    )
    assert.equal(after.matchedRuleId, 'webui-readers')
    assert.deepEqual(after.readableKbs, ['kb1'])
    assert.deepEqual(after.manageableKbs, [])
    assert.equal(after.defaultKb, 'kb1')

    await env.service.setRules([])
    assert.equal(env.service.getRulesSource(), 'db')
    assert.deepEqual(env.service.getRules(), [])
    const rowsAfterEmpty = env.db.rows('kb_rules')
    assert.equal(rowsAfterEmpty.length, 1)
    assert.equal(rowsAfterEmpty[0].id, RULES_OVERRIDE_ID)
    const afterEmpty = await resolveScope(
      { permissions: { levelOf: () => 4 } },
      dynamicConfig,
      { location: { platform: 'webui', user: 'u1' }, actor: { user: 'u1' } }
    )
    assert.equal(afterEmpty.matchedRuleId, null)
    assert.deepEqual(afterEmpty.readableKbs, [])

    const restarted = setup({ db: env.db, rules: configRules })
    try {
      await restarted.service.refreshRules()
      assert.equal(restarted.service.getRulesSource(), 'db')
      assert.deepEqual(restarted.service.getRules(), [])
    } finally {
      restarted.cleanup()
    }

    const legacyDb = {
      async get(table) {
        if (table === 'kb_rules') throw new Error('missing kb_rules table')
        return []
      },
      async upsert(table) {
        if (table === 'kb_rules') throw new Error('missing kb_rules table')
      },
      async remove(table) {
        if (table === 'kb_rules') throw new Error('missing kb_rules table')
      }
    }
    const legacy = setup({ db: legacyDb, rules: configRules })
    try {
      await legacy.service.refreshRules()
      assert.equal(legacy.service.getRulesSource(), 'config')
      assert.deepEqual(legacy.service.getRules().map((rule) => rule.id), ['owner-all'])
      const fallbackSave = await legacy.service.setRules([{
        id: 'legacy-rule',
        match: { platform: 'webui' },
        readableKbs: ['kb1'],
        writableKbs: [],
        manageableKbs: []
      }])
      assert.equal(fallbackSave.source, 'db')
      assert.deepEqual(legacy.service.getRules().map((rule) => rule.id), ['legacy-rule'])
    } finally {
      legacy.cleanup()
    }
  } finally {
    env.cleanup()
  }
})

test('updateDocContent rewrites blob, rebuilds chunks, preserves image tokens, supports missing storage and rolls back failures', async () => {
  const env = setup()
  try {
    const png = tinyPNG()
    const base64 = Buffer.from(png).toString('base64')
    await env.service.ingestText({
      id: 'edit-doc',
      kbId: 'kb1',
      title: 'Old Title',
      content: 'old body',
      images: [{ base64, caption: 'shot' }]
    })
    await env.service.rebuildIndex('kb1')
    const before = await env.store.getDocument('edit-doc')
    const oldStorage = before.storage_id
    const childrenBefore = await env.store.listChildAssets('edit-doc')
    assert.equal(childrenBefore.length, 1)
    const assetId = childrenBefore[0].id

    const edited = await env.service.updateDocContent({
      docId: 'edit-doc',
      title: 'New Title',
      content: `# Updated\n\nnew body [[kb-img:${assetId}]]`
    })
    assert.equal(edited.status, 'completed')
    assert.equal(edited.title, 'New Title')
    assert.equal(edited.error_message, null)
    assert.ok(edited.chunk_count > 0)
    assert.notEqual(edited.storage_id, oldStorage)
    assert.equal(await env.store.readBlob(oldStorage), undefined)
    const newBytes = await env.store.readBlob(edited.storage_id)
    assert.ok(newBytes !== undefined)
    assert.ok(new TextDecoder().decode(newBytes).includes('new body'))
    const chunks = await env.store.listChunks('edit-doc')
    assert.ok(chunks.some((chunk) => chunk.section_title === 'Updated' || chunk.content.includes('Updated')))
    assert.ok(chunks.some((chunk) => chunk.content.includes('new body')))
    assert.ok(chunks.some((chunk) => chunk.content.includes(`[[kb-img:${assetId}]]`)))
    const childrenAfter = await env.store.listChildAssets('edit-doc')
    assert.deepEqual(childrenAfter.map((child) => child.id), [assetId])
    assert.deepEqual(JSON.parse(edited.meta_json).assets, [assetId])

    const editable = await env.service.getEditableDocument('edit-doc')
    assert.equal(editable.source, 'blob')
    assert.ok(editable.content.includes('new body'))

    await env.store.updateDocument('edit-doc', { storage_id: '', status: 'pending_transcribe' })
    const fallback = await env.service.getEditableDocument('edit-doc')
    assert.equal(fallback.source, 'chunks')
    assert.ok(fallback.content.includes('new body'))
    const recreated = await env.service.updateDocContent({
      docId: 'edit-doc',
      title: 'Restored',
      content: '# Recreated\n\nfrom fallback'
    })
    assert.equal(recreated.status, 'completed')
    assert.notEqual(recreated.storage_id, '')
    assert.ok(recreated.storage_id.endsWith('.md'))
    const recreatedBytes = await env.store.readBlob(recreated.storage_id)
    assert.ok(recreatedBytes !== undefined)
    assert.ok(new TextDecoder().decode(recreatedBytes).includes('from fallback'))
  } finally {
    env.cleanup()
  }

  let parserCalls = 0
  const failingEnv = setup({
    parser: async () => {
      parserCalls += 1
      return { status: 'completed', content: '# Good\n\nalpha beta gamma', pageCount: 1 }
    }
  })
  try {
    await failingEnv.service.ingestText({
      id: 'edit-fail',
      kbId: 'kb1',
      title: 'Stable Title',
      content: 'original body'
    })
    await failingEnv.service.rebuildIndex('kb1')
    parserCalls = 0
    const stableBefore = await failingEnv.store.getDocument('edit-fail')
    const chunksBefore = await failingEnv.store.listChunks('edit-fail')
    assert.ok(chunksBefore.length > 0)

    const originalUpdate = failingEnv.store.updateDocument.bind(failingEnv.store)
    let failNext = true
    failingEnv.store.updateDocument = async (id, patch) => {
      if (failNext && id === 'edit-fail' && patch.title === 'Broken Title') {
        failNext = false
        throw new Error('synthetic edit failure')
      }
      return originalUpdate(id, patch)
    }
    await assert.rejects(
      failingEnv.service.updateDocContent({
        docId: 'edit-fail',
        title: 'Broken Title',
        content: 'this edit fails'
      }),
      /synthetic edit failure/
    )
    failingEnv.store.updateDocument = originalUpdate
    assert.equal(parserCalls, 0, 'text edits must not start the parser')
    assert.equal(readdirSync(join(failingEnv.dir, 'blobs')).length, 1)
    const stableAfter = await failingEnv.store.getDocument('edit-fail')
    assert.equal(stableAfter.title, 'Stable Title')
    assert.equal(stableAfter.storage_id, stableBefore.storage_id)
    assert.equal(stableAfter.status, stableBefore.status)
    const chunksAfter = await failingEnv.store.listChunks('edit-fail')
    assert.deepEqual(chunksAfter.map((chunk) => chunk.content), chunksBefore.map((chunk) => chunk.content))
    const searchOld = await failingEnv.service.search({ kbId: 'kb1', query: 'alpha', mode: 'keyword', k: 5 })
    assert.ok(searchOld.hits.length > 0)
    const searchBroken = await failingEnv.service.search({ kbId: 'kb1', query: 'fails', mode: 'keyword', k: 5 })
    assert.equal(searchBroken.hits.length, 0)
  } finally {
    failingEnv.cleanup()
  }
})

test('reparseDoc and updateDocContent preserve legacy blobless/migrated inline children while still cleaning derived blob children', async () => {
  const png = tinyPNG()
  const pngBase64 = Buffer.from(png).toString('base64')
  const env = setup({
    settings: { visionAutoOnUpload: false, pdfVisionEnabled: false },
    parser: async (job) => {
      if (job.fileName === 'inline-new.md') {
        return {
          status: 'completed',
          kind: 'text',
          mime: 'text/markdown',
          content: `# Inline New\n\n![shot](data:image/png;base64,${pngBase64})`,
          pageCount: 1
        }
      }
      return {
        status: 'completed',
        content: '# Reparsed PDF\n\nclean reparsed body',
        pageCount: 1
      }
    }
  })
  try {
    const parentBlob = await env.store.writeBlob(new TextEncoder().encode('%PDF-1.4\nlegacy pdf body'), 'pdf')
    const migratedBlob = await env.store.writeBlob(Uint8Array.from([...png, 0x0b]), 'png')
    const derivedBlobA = await env.store.writeBlob(Uint8Array.from([...png, 0x0a]), 'png')
    const derivedBlobB = await env.store.writeBlob(Uint8Array.from([...png, 0x0c]), 'png')
    const oldChunks = await env.store.replaceChunks('kb1', 'legacy-pdf', [{
      section_title: 'Old',
      heading_path: 'Old',
      heading_level: 1,
      page_no: null,
      context_prefix: '[PDF | Legacy PDF | ]',
      char_count: 12,
      content: 'old pdf body'
    }])
    await env.store.upsertDocument({
      id: 'legacy-pdf',
      kb_id: 'kb1',
      title: 'Legacy PDF',
      file_name: 'legacy.pdf',
      source_path: '',
      folder_path: '',
      content_sha256: parentBlob.sha256,
      storage_id: parentBlob.storageId,
      kind: 'pdf',
      parent_doc_id: null,
      anchor_chunk_index: -1,
      mime: 'application/pdf',
      byte_size: parentBlob.byteSize,
      width: null,
      height: null,
      status: 'completed',
      error_message: null,
      chunk_count: oldChunks.length,
      char_count: oldChunks[0].char_count,
      toc_json: '[]',
      meta_json: JSON.stringify({
        migratedFrom: 'weknora-lite',
        assets: ['legacy-blobless', 'legacy-migrated', 'derived-reparse']
      }),
      doc_date: null,
      effective_from: null,
      effective_until: null,
      created_at: 1,
      updated_at: 1
    })
    const childBase = {
      kb_id: 'kb1',
      source_path: '',
      folder_path: '',
      width: null,
      height: null,
      error_message: null,
      chunk_count: 0,
      char_count: 0,
      toc_json: '[]',
      parent_doc_id: 'legacy-pdf',
      anchor_chunk_index: 0,
      kind: 'image',
      mime: 'image/png',
      doc_date: null,
      effective_from: null,
      effective_until: null,
      created_at: 1,
      updated_at: 1
    }
    const upsertChild = async (id, options) => {
      await env.store.upsertDocument({
        ...childBase,
        id,
        title: id,
        file_name: `${id}.png`,
        content_sha256: options.blob?.sha256 ?? '',
        storage_id: options.blob?.storageId ?? '',
        byte_size: options.blob?.byteSize ?? 0,
        status: options.status ?? 'pending_transcribe',
        meta_json: JSON.stringify(options.meta)
      })
    }
    await upsertChild('legacy-blobless', {
      meta: {
        migratedFrom: 'weknora-lite',
        inline: true,
        vision: {
          description: 'legacy blobless description',
          ocrText: 'legacy ocr',
          source: 'agent',
          status: 'done',
          updatedAt: 123
        }
      }
    })
    await upsertChild('legacy-migrated', {
      blob: migratedBlob,
      meta: {
        migratedFrom: 'weknora-lite',
        inline: true,
        vision: {
          description: 'legacy migrated description',
          source: 'agent',
          status: 'done',
          updatedAt: 124
        }
      }
    })
    await upsertChild('derived-reparse', {
      blob: derivedBlobA,
      status: 'completed',
      meta: {
        inline: true,
        vision: { description: 'derived reparse description', source: 'vision', status: 'done', updatedAt: 125 }
      }
    })

    const reparsed = await env.service.reparseDoc('legacy-pdf')
    assert.equal(reparsed.status, 'completed')
    assert.equal(reparsed.kind, 'pdf')
    assert.equal(reparsed.mime, 'application/pdf')
    assert.equal(reparsed.storage_id, parentBlob.storageId)
    const reparsedChunks = await env.store.listChunks('legacy-pdf')
    assert.ok(reparsedChunks.some((chunk) => chunk.content.includes('clean reparsed body')))
    assert.ok(JSON.parse(reparsed.toc_json).some((entry) => entry.title === 'Reparsed PDF'))
    assert.equal(await env.store.getDocument('derived-reparse'), undefined)
    const legacyBlobless = await env.store.getDocument('legacy-blobless')
    const legacyMigrated = await env.store.getDocument('legacy-migrated')
    assert.ok(legacyBlobless !== undefined)
    assert.ok(legacyMigrated !== undefined)
    assert.equal(legacyBlobless.storage_id, '')
    assert.equal(legacyBlobless.status, 'pending_transcribe')
    assert.equal(legacyBlobless.anchor_chunk_index, 0)
    assert.equal(JSON.parse(legacyBlobless.meta_json).vision.description, 'legacy blobless description')
    assert.equal(JSON.parse(legacyMigrated.meta_json).vision.description, 'legacy migrated description')
    const reparsedMeta = JSON.parse(reparsed.meta_json)
    assert.deepEqual([...reparsedMeta.assets].sort(), ['legacy-blobless', 'legacy-migrated'])
    const detailAfterReparse = await env.service.getDocDetail('legacy-pdf')
    assert.deepEqual(
      detailAfterReparse.assets.map((asset) => asset.id).sort(),
      ['legacy-blobless', 'legacy-migrated']
    )
    const bloblessAsset = detailAfterReparse.assets.find((asset) => asset.id === 'legacy-blobless')
    assert.equal(bloblessAsset.description, 'legacy blobless description')
    assert.equal(bloblessAsset.hasBlob, false)

    await upsertChild('derived-edit', {
      blob: derivedBlobB,
      status: 'completed',
      meta: {
        inline: true,
        vision: { description: 'derived edit description', source: 'vision', status: 'done', updatedAt: 126 }
      }
    })
    const edited = await env.service.updateDocContent({
      docId: 'legacy-pdf',
      title: 'Edited PDF',
      content: '# Edited\n\nedited clean body'
    })
    assert.equal(edited.status, 'completed')
    assert.equal(await env.store.getDocument('derived-edit'), undefined)
    assert.ok((await env.store.getDocument('legacy-blobless')) !== undefined)
    assert.ok((await env.store.getDocument('legacy-migrated')) !== undefined)
    const editedMeta = JSON.parse(edited.meta_json)
    assert.deepEqual([...editedMeta.assets].sort(), ['legacy-blobless', 'legacy-migrated'])
    const detailAfterEdit = await env.service.getDocDetail('legacy-pdf')
    assert.deepEqual(
      detailAfterEdit.assets.map((asset) => asset.id).sort(),
      ['legacy-blobless', 'legacy-migrated']
    )
    assert.ok(detailAfterEdit.chunks.some((chunk) => chunk.content.includes('edited clean body')))
    assert.ok(JSON.parse(edited.toc_json).some((entry) => entry.title === 'Edited'))
    const bloblessAfterEdit = detailAfterEdit.assets.find((asset) => asset.id === 'legacy-blobless')
    assert.equal(bloblessAfterEdit.description, 'legacy blobless description')

    const inlineBlob = await env.store.writeBlob(new TextEncoder().encode('initial inline body'), 'md')
    await env.store.upsertDocument({
      id: 'inline-new',
      kb_id: 'kb1',
      title: 'Inline New',
      file_name: 'inline-new.md',
      source_path: '',
      folder_path: '',
      content_sha256: inlineBlob.sha256,
      storage_id: inlineBlob.storageId,
      kind: 'text',
      parent_doc_id: null,
      anchor_chunk_index: -1,
      mime: 'text/markdown',
      byte_size: inlineBlob.byteSize,
      width: null,
      height: null,
      status: 'completed',
      error_message: null,
      chunk_count: 0,
      char_count: 0,
      toc_json: '[]',
      meta_json: '{}',
      doc_date: null,
      effective_from: null,
      effective_until: null,
      created_at: 1,
      updated_at: 1
    })
    const inlineReparsed = await env.service.reparseDoc('inline-new')
    assert.equal(inlineReparsed.status, 'completed')
    const newChildren = await env.store.listChildAssets('inline-new')
    assert.equal(newChildren.length, 1)
    assert.notEqual(newChildren[0].storage_id, '')
    assert.ok(newChildren[0].anchor_chunk_index >= 0)
    assert.deepEqual(JSON.parse(inlineReparsed.meta_json).assets, [newChildren[0].id])
    const inlineChunks = await env.store.listChunks('inline-new')
    assert.ok(inlineChunks.some((chunk) => chunk.content.includes(`[[kb-img:${newChildren[0].id}]]`)))
  } finally {
    env.cleanup()
  }
})

test('reparseDoc records failed status when indexing throws an I/O error instead of sticking in processing', async () => {
  const env = setup()
  try {
    await env.service.ingestText({
      id: 'io-doc',
      kbId: 'kb1',
      title: 'IO Doc',
      content: 'alpha beta gamma'
    })
    const originalReplace = env.store.replaceChunks.bind(env.store)
    env.store.replaceChunks = async () => {
      throw new Error('disk write failed')
    }
    const failed = await env.service.reparseDoc('io-doc')
    assert.equal(failed.status, 'failed')
    assert.equal(failed.error_message, 'disk write failed')
    env.store.replaceChunks = originalReplace
    const recovered = await env.service.reparseDoc('io-doc')
    assert.equal(recovered.status, 'completed')
  } finally {
    env.cleanup()
  }
})

test('image ingest: pure images and mixed text+images bind assets, keep child rows on reparse and serve 200', async () => {
  const env = setup()
  try {
    const png = tinyPNG()
    const base64 = Buffer.from(png).toString('base64')
    const pure = await env.service.ingestImage({
      id: 'pure-image',
      kbId: 'kb1',
      base64,
      caption: 'Cover photo'
    })
    assert.equal(pure.doc.kind, 'image')
    assert.equal(pure.doc.status, 'pending_transcribe')
    const pureRow = await env.store.getDocument('pure-image')
    assert.equal(JSON.parse(pureRow.meta_json).caption, 'Cover photo')
    const pureAsset = await env.service.getAssetResponse('kb1', 'pure-image', { readableKbs: ['kb1'] })
    assert.equal(pureAsset.status, 200)
    assert.equal(pureAsset.asset.mime, 'image/png')
    assert.deepEqual(pureAsset.asset.bytes, png)

    const mixed = await env.service.ingestText({
      id: 'mixed-doc',
      kbId: 'kb1',
      title: 'Mixed Gallery',
      content: '# Gallery\n\nIntro text before the image.',
      images: [{ base64: `data:image/png;base64,${base64}`, caption: 'Inline shot' }]
    })
    assert.equal(mixed.doc.kind, 'text')
    const mixedBefore = await env.store.getDocument('mixed-doc')
    assert.equal(JSON.parse(mixedBefore.meta_json).assets.length, 1)
    await env.service.rebuildIndex('kb1')
    const chunks = await env.store.listChunks('mixed-doc')
    assert.ok(chunks.length > 0)
    const children = await env.store.listChildAssets('mixed-doc')
    assert.equal(children.length, 1)
    const assetId = children[0].id
    assert.ok(chunks.some((chunk) => chunk.content.includes(`[[kb-img:${assetId}]]`)))
    assert.deepEqual(JSON.parse((await env.store.getDocument('mixed-doc')).meta_json).assets, [assetId])
    const served = await env.service.getAssetResponse('kb1', assetId, { readableKbs: ['kb1'] })
    assert.equal(served.status, 200)
    assert.equal(served.asset.mime, 'image/png')
    assert.deepEqual(served.asset.bytes, png)

    await env.service.reparseDoc('mixed-doc')
    const reparsedChildren = await env.store.listChildAssets('mixed-doc')
    assert.equal(reparsedChildren.length, 1)
    assert.equal(reparsedChildren[0].id, assetId)
    const reparsedChunks = await env.store.listChunks('mixed-doc')
    assert.ok(reparsedChunks.some((chunk) => chunk.content.includes(`[[kb-img:${assetId}]]`)))

    const reused = await env.service.ingestText({
      id: 'reused-doc',
      kbId: 'kb1',
      title: 'Reused Asset',
      content: `See [[kb-img:${assetId}]] here.`,
      images: [{ assetId, caption: 'Reused inline' }]
    })
    assert.equal(reused.doc.id, 'reused-doc')
    assert.deepEqual(JSON.parse((await env.store.getDocument('reused-doc')).meta_json).assets, [assetId])
    await env.service.rebuildIndex('kb1')
    const reusedChunks = await env.store.listChunks('reused-doc')
    assert.ok(reusedChunks.some((chunk) => chunk.content.includes(`[[kb-img:${assetId}]]`)))
    assert.equal((await env.service.getAssetResponse('kb1', assetId, { readableKbs: ['kb1'] })).status, 200)
  } finally {
    env.cleanup()
  }
})

test('concurrent ingest dedupes in the per-KB queue and cleans up orphan blobs on insert failure', async () => {
  const env = setup()
  try {
    const input = { kbId: 'kb1', title: 'Concurrent', content: 'identical concurrent content' }
    const [first, second] = await Promise.all([env.service.ingestText(input), env.service.ingestText(input)])
    assert.equal([first.duplicate, second.duplicate].filter((value) => value === true).length, 1)
    assert.equal((await env.store.listDocuments('kb1')).length, 1)
    assert.equal(readdirSync(join(env.dir, 'blobs')).length, 1)

    const originalUpsert = env.db.upsert.bind(env.db)
    env.db.upsert = async (name, rows) => {
      if (name === 'kb_documents') throw new Error('insert failed')
      return originalUpsert(name, rows)
    }
    await assert.rejects(
      env.service.ingestText({ kbId: 'kb1', title: 'Orphan', content: 'orphan candidate content' }),
      /insert failed/
    )
    const blobs = readdirSync(join(env.dir, 'blobs'))
    assert.equal(blobs.length, 1)
    env.db.upsert = originalUpsert
  } finally {
    env.cleanup()
  }
})

test('startup recovery resets stuck processing rows and name-based ACL checks are consistent', async () => {
  const env = setup({
    kbs: [{ id: 'kb1', name: 'Research', description: '' }],
    defaultKbId: 'kb1',
    embed: constantEmbed
  })
  try {
    const text = await env.service.ingestText({
      id: 'acl-doc',
      kbId: 'kb1',
      title: 'ACL Doc',
      content: 'alpha content',
      docDate: '2026-12-21'
    })
    const image = await env.service.ingestFile({
      id: 'acl-image',
      kbId: 'kb1',
      fileName: 'pixel.png',
      bytes: tinyPNG()
    })
    await env.store.updateDocument(text.doc.id, { status: 'processing' })
    await env.store.updateDocument(image.doc.id, { status: 'processing' })
    const recovered = await env.service.recoverStuckProcessing()
    assert.equal(recovered, 2)
    assert.equal((await env.store.getDocument(text.doc.id)).status, 'pending')
    assert.equal((await env.store.getDocument(image.doc.id)).status, 'pending_transcribe')

    assert.ok(await env.service.getDocBrief('acl-doc', { readableKbs: ['Research'] }))
    assert.ok(await env.service.getDocBrief('acl-doc', { readableKbs: ['kb1'] }))
    assert.equal(await env.service.getDocBrief('acl-doc', { readableKbs: ['other'] }), undefined)
    assert.equal((await env.service.getAssetResponse('kb1', 'acl-image', { readableKbs: ['Research'] })).status, 200)
    assert.equal((await env.service.getAssetResponse('kb1', 'acl-image', { readableKbs: ['other'] })).status, 404)
    const calendarItems = await env.service.listCalendarItems({ scope: { readableKbs: ['Research'] } })
    assert.equal(calendarItems.length, 1)
    assert.equal(calendarItems[0].link, '/kb?kbId=kb1&docId=acl-doc')
    assert.deepEqual(calendarItems[0].meta, { kbId: 'kb1', docId: 'acl-doc' })
    assert.equal((await env.service.listCalendarItems({ scope: { readableKbs: ['other'] } })).length, 0)
    assert.equal((await env.service.getOverview(undefined, { readableKbs: ['other'] })).kbs.length, 0)
    assert.equal((await env.service.getOverview(undefined, { readableKbs: ['Research'] })).kbs.length, 1)
  } finally {
    env.cleanup()
  }
})

test('probe is lexical-only and cold probe does not wait for a full scan or vector/embed work', async () => {
  let embedCalls = 0
  const embed = async (texts) => {
    embedCalls += 1
    return texts.map(() => [1, 0, 0])
  }
  const env = setup({ embed })
  try {
    await env.service.ingestText({ id: 'probe-doc', kbId: 'kb1', title: 'Probe', content: 'alpha beta gamma probe content' })
    await env.service.rebuildIndex('kb1')
    embedCalls = 0
    env.vector.upsertCalls = 0
    const warm = await env.service.probe('kb1', 'alpha')
    assert.equal(warm.matched, true)
    assert.equal(embedCalls, 0)
    assert.equal(env.vector.upsertCalls, 0)

    const fresh = new KbService({
      store: env.store,
      kbs: [{ id: 'kb1', name: 'KB1', description: '' }],
      defaultKbId: 'kb1',
      embeddingModel: 'test:embed',
      embeddingDim: 3,
      vector: env.vector,
      embed
    })
    const originalListChunks = env.store.listChunksForKb.bind(env.store)
    env.store.listChunksForKb = async (kbId) => {
      await new Promise((resolve) => setTimeout(resolve, 80))
      return originalListChunks(kbId)
    }
    const started = Date.now()
    const cold = await fresh.probe('kb1', 'alpha')
    const elapsed = Date.now() - started
    assert.equal(cold.matched, false)
    assert.ok(elapsed < 50, `cold probe waited ${elapsed}ms for a scan`)
    await new Promise((resolve) => setTimeout(resolve, 120))
    env.store.listChunksForKb = originalListChunks
    const warmed = await fresh.probe('kb1', 'alpha')
    assert.equal(warmed.matched, true)
    fresh.dispose()
  } finally {
    env.cleanup()
  }
})

test('getDocDetail self-heals migrated text byte_size from chunks and persists once', async () => {
  const env = setup()
  try {
    await env.service.ingestText({
      id: 'legacy-byte-doc',
      kbId: 'kb1',
      title: '画图提示词存档',
      content: '# 画图提示词\n\n金盏花田少女，UTF-8 多字节内容。\n\n## 附录\n\n尾部段落。'
    })
    await env.service.rebuildIndex('kb1')
    const chunks = await env.store.listChunks('legacy-byte-doc')
    assert.ok(chunks.length > 0)
    await env.store.updateDocument('legacy-byte-doc', { storage_id: '', byte_size: 0 })
    const expected = Buffer.byteLength(chunks.map((chunk) => chunk.content).join('\n\n'), 'utf8')
    assert.ok(expected > 0)
    const beforeRepair = await env.store.getDocument('legacy-byte-doc')

    const detail = await env.service.getDocDetail('legacy-byte-doc')
    assert.equal(detail.doc.byte_size, expected)
    assert.equal(detail.doc.storage_id, '')
    const persisted = await env.store.getDocument('legacy-byte-doc')
    assert.equal(persisted.byte_size, expected)
    assert.equal(persisted.updated_at, beforeRepair.updated_at)

    const originalSet = env.store.setDocumentByteSize.bind(env.store)
    let repairCalls = 0
    env.store.setDocumentByteSize = async (...args) => {
      repairCalls += 1
      return originalSet(...args)
    }
    try {
      const second = await env.service.getDocDetail('legacy-byte-doc')
      assert.equal(second.doc.byte_size, expected)
      assert.equal(repairCalls, 0)
      assert.equal((await env.store.getDocument('legacy-byte-doc')).updated_at, beforeRepair.updated_at)
    } finally {
      env.store.setDocumentByteSize = originalSet
    }

    await env.service.ingestText({
      id: 'legacy-list-doc',
      kbId: 'kb1',
      title: 'Legacy list doc',
      content: '列表修复测试：多字节内容。'
    })
    await env.service.rebuildIndex('kb1')
    const listChunks = await env.store.listChunks('legacy-list-doc')
    assert.ok(listChunks.length > 0)
    await env.store.updateDocument('legacy-list-doc', { storage_id: '', byte_size: 0 })
    const listBefore = await env.store.getDocument('legacy-list-doc')
    const listExpected = Buffer.byteLength(listChunks.map((chunk) => chunk.content).join('\n\n'), 'utf8')
    const views = await env.service.listDocumentViews('kb1')
    const legacyView = views.find((view) => view.id === 'legacy-list-doc')
    assert.equal(legacyView.byteSize, listExpected)
    const listPersisted = await env.store.getDocument('legacy-list-doc')
    assert.equal(listPersisted.byte_size, listExpected)
    assert.equal(listPersisted.updated_at, listBefore.updated_at)
  } finally {
    env.cleanup()
  }
})

test('folder paths: folder filter subtree vs sibling prefix, listFolders totals and view round-trip', async () => {
  const env = setup()
  try {
    const docs = [
      { id: 'doc-a', title: 'Hd2 A', content: 'alpha folder doc content', folderPath: '设计\\hd2' },
      { id: 'doc-b', title: 'Hd2 Sub', content: 'beta subtree doc content', folderPath: '/设计/hd2//sub/' },
      { id: 'doc-c', title: 'Hd2 Other', content: 'gamma sibling doc content', folderPath: '设计/hd2-other' },
      { id: 'doc-d', title: 'Design Root', content: 'delta parent doc content', folderPath: ' 设计 ' },
      { id: 'doc-e', title: 'Root Doc', content: 'epsilon root doc content', folderPath: undefined }
    ]
    for (const input of docs) {
      await env.service.ingestText({
        id: input.id,
        kbId: 'kb1',
        title: input.title,
        content: input.content,
        ...(input.folderPath === undefined ? {} : { folderPath: input.folderPath })
      })
    }

    const all = await env.service.listDocumentViews('kb1')
    assert.equal(all.length, 5)
    const byId = new Map(all.map((view) => [view.id, view]))
    assert.equal(byId.get('doc-a').folderPath, '设计/hd2')
    assert.equal(byId.get('doc-b').folderPath, '设计/hd2/sub')
    assert.equal(byId.get('doc-c').folderPath, '设计/hd2-other')
    assert.equal(byId.get('doc-d').folderPath, '设计')
    assert.equal(byId.get('doc-e').folderPath, '')

    const detail = await env.service.getDocDetail('doc-a')
    assert.equal(detail.doc.folder_path, '设计/hd2')

    const subtree = await env.service.listDocumentViews('kb1', { folder: '设计/hd2' })
    assert.deepEqual(subtree.map((view) => view.id).sort(), ['doc-a', 'doc-b'])
    const normalizedFilter = await env.service.listDocumentViews('kb1', { folder: '/设计//hd2/' })
    assert.deepEqual(normalizedFilter.map((view) => view.id).sort(), ['doc-a', 'doc-b'])
    const siblingPrefixExcluded = await env.service.listDocumentViews('kb1', { folder: '设计/hd2-' })
    assert.deepEqual(siblingPrefixExcluded, [])
    const parent = await env.service.listDocumentViews('kb1', { folder: '设计' })
    assert.deepEqual(parent.map((view) => view.id).sort(), ['doc-a', 'doc-b', 'doc-c', 'doc-d'])
    const rootOnly = await env.service.listDocumentViews('kb1', { folder: '' })
    assert.equal(rootOnly.length, 5)

    const keywordMatch = await env.store.listDocuments('kb1', { keyword: 'hd2-other' })
    assert.deepEqual(keywordMatch.map((row) => row.id), ['doc-c'])

    const folders = await env.service.listFolders('kb1')
    assert.equal(folders.kbId, 'kb1')
    assert.equal(folders.totalDocs, 5)
    assert.deepEqual(folders.folders, [
      { path: '设计', directCount: 1, totalCount: 4 },
      { path: '设计/hd2', directCount: 1, totalCount: 2 },
      { path: '设计/hd2-other', directCount: 1, totalCount: 1 },
      { path: '设计/hd2/sub', directCount: 1, totalCount: 1 }
    ])
  } finally {
    env.cleanup()
  }
})

test('document list pagination reports total before limit/offset with folder and status filters', async () => {
  const env = setup()
  try {
    const seeds = [
      { id: 'page-1', title: 'Page 1', content: 'pagination one content', folderPath: '设计/a' },
      { id: 'page-2', title: 'Page 2', content: 'pagination two content', folderPath: '设计/a' },
      { id: 'page-3', title: 'Page 3', content: 'pagination three content', folderPath: '设计/b' },
      { id: 'page-4', title: 'Page 4', content: 'pagination four content', folderPath: '设计' },
      { id: 'page-5', title: 'Page 5', content: 'pagination five content', folderPath: '其它' },
      { id: 'page-6', title: 'Page 6', content: 'pagination six content' }
    ]
    for (const seed of seeds) {
      await env.service.ingestText({
        id: seed.id,
        kbId: 'kb1',
        title: seed.title,
        content: seed.content,
        ...(seed.folderPath === undefined ? {} : { folderPath: seed.folderPath })
      })
    }
    await env.store.updateDocument('page-1', { status: 'completed' })
    await env.store.updateDocument('page-2', { status: 'completed' })
    await env.store.updateDocument('page-3', { status: 'pending' })
    await env.store.updateDocument('page-4', { status: 'pending' })
    await env.store.updateDocument('page-5', { status: 'completed' })
    await env.store.updateDocument('page-6', { status: 'pending' })

    const first = await env.service.listDocumentViewsPage('kb1', { folder: '设计', limit: 2, offset: 0 })
    assert.equal(first.total, 4)
    assert.equal(first.documents.length, 2)
    assert.ok(first.documents.every((doc) => doc.folderPath.startsWith('设计')))
    const second = await env.service.listDocumentViewsPage('kb1', { folder: '设计', limit: 2, offset: 2 })
    assert.equal(second.total, 4)
    assert.equal(second.documents.length, 2)
    const pagedIds = [...first.documents, ...second.documents].map((doc) => doc.id).sort()
    assert.deepEqual(pagedIds, ['page-1', 'page-2', 'page-3', 'page-4'])

    const legacyArray = await env.service.listDocumentViews('kb1', { folder: '设计', limit: 2, offset: 0 })
    assert.deepEqual(legacyArray, first.documents)

    const pendingSecond = await env.service.listDocumentViewsPage('kb1', {
      folder: '设计',
      status: 'pending',
      limit: 1,
      offset: 1
    })
    assert.equal(pendingSecond.total, 2)
    assert.equal(pendingSecond.documents.length, 1)
    assert.equal(pendingSecond.documents[0].status, 'pending')

    const completed = await env.service.listDocumentViewsPage('kb1', { status: 'completed' })
    assert.equal(completed.total, 3)
    assert.equal(completed.documents.length, 3)

    const beyond = await env.service.listDocumentViewsPage('kb1', { folder: '设计', limit: 2, offset: 99 })
    assert.deepEqual(beyond.documents, [])
    assert.equal(beyond.total, 4)

    const largePage = await env.service.listDocumentViewsPage('kb1', { limit: 200 })
    assert.equal(largePage.total, 6)
    assert.equal(largePage.documents.length, 6)
  } finally {
    env.cleanup()
  }
})

test('getDocDetail still returns corrected byte_size when persisting the repair fails', async () => {
  const env = setup()
  try {
    await env.service.ingestText({
      id: 'legacy-write-fail',
      kbId: 'kb1',
      title: 'Write failure doc',
      content: '# 写入失败\n\n主体内容。'
    })
    await env.service.rebuildIndex('kb1')
    const chunks = await env.store.listChunks('legacy-write-fail')
    assert.ok(chunks.length > 0)
    await env.store.updateDocument('legacy-write-fail', { storage_id: '', byte_size: 0 })
    const expected = Buffer.byteLength(chunks.map((chunk) => chunk.content).join('\n\n'), 'utf8')
    env.store.setDocumentByteSize = async () => {
      throw new Error('synthetic write failure')
    }
    const detail = await env.service.getDocDetail('legacy-write-fail')
    assert.equal(detail.doc.byte_size, expected)
    assert.equal((await env.store.getDocument('legacy-write-fail')).byte_size, 0)
  } finally {
    env.cleanup()
  }
})

test('separator-only text detection and chunker skips thematic breaks', async () => {
  for (const sample of ['---', '---\n\n', '---\r\n\r\n', '---\n\n---', ' *** ', '___', '- - -']) {
    assert.equal(isSeparatorOnlyText(sample), true, `expected separator: ${JSON.stringify(sample)}`)
  }
  for (const sample of ['', '\n \n', '--', '-*-', '---\ntext', '---\n--', 'text ---', '* *']) {
    assert.equal(isSeparatorOnlyText(sample), false, `expected non-separator: ${JSON.stringify(sample)}`)
  }

  const content = [
    '# Doc',
    '',
    'Alpha body.',
    '',
    '---',
    '',
    '## Next',
    '',
    '---',
    '',
    'Beta body.',
    '',
    '---',
    '',
    '## Empty',
    '',
    '---',
    '',
    '***'
  ].join('\n')
  const chunked = chunkDocument({ title: 'Separators', content })
  assert.equal(chunked.charCount, Array.from(content).length)
  assert.ok(chunked.chunks.length >= 2)
  assert.ok(chunked.chunks.every((chunk) => !isSeparatorOnlyText(chunk.content)))
  assert.ok(chunked.chunks.every((chunk) => chunk.content.includes('Alpha body.') || chunk.content.includes('Beta body.')))
  assert.deepEqual(chunked.toc.map((entry) => entry.title), ['Doc', 'Next'])
  for (const entry of chunked.toc) {
    assert.ok(entry.start_chunk_index >= 0 && entry.start_chunk_index <= entry.end_chunk_index)
    assert.ok(entry.end_chunk_index < chunked.chunks.length)
    assert.equal(entry.char_count, chunked.chunks.slice(entry.start_chunk_index, entry.end_chunk_index + 1)
      .reduce((sum, chunk) => sum + chunk.char_count, 0))
  }
})

test('search and probe ignore legacy separator-only chunks and search hits expose only snippet', async () => {
  const env = setup()
  try {
    await env.service.ingestText({
      id: 'sep-doc',
      kbId: 'kb1',
      title: 'Notes',
      content: '# Notes\n\nalpha beta searchable body'
    })
    await env.service.rebuildIndex('kb1')
    const chunks = await env.store.listChunks('sep-doc')
    assert.ok(chunks.length > 0)
    const legacyId = 'legacy-separator-chunk'
    await env.db.upsert('kb_chunks', [
      {
        id: legacyId,
        kb_id: 'kb1',
        doc_id: 'sep-doc',
        chunk_index: chunks.length + 5,
        section_title: 'Legacy',
        heading_path: 'Legacy',
        heading_level: 1,
        page_no: null,
        context_prefix: '[Notes | uniquemarker legacy]',
        char_count: 3,
        content: '---'
      }
    ])
    assert.ok((await env.store.listChunksForKb('kb1')).some((chunk) => chunk.id === legacyId))

    // Fresh service has a cold index cache, so the first query must load and filter legacy rows.
    const fresh = new KbService({
      store: env.store,
      kbs: [{ id: 'kb1', name: 'KB1', description: 'test kb' }],
      defaultKbId: 'kb1',
      embeddingModel: 'test:embed',
      embeddingDim: 3,
      vector: env.vector
    })
    try {
      const legacySearch = await fresh.search({ kbId: 'kb1', query: 'uniquemarker', mode: 'keyword', k: 5 })
      assert.equal(legacySearch.hits.length, 0)
      const legacyProbe = await fresh.probe('kb1', 'uniquemarker')
      assert.equal(legacyProbe.matched, false)

      const hit = await fresh.search({ kbId: 'kb1', query: 'alpha beta', mode: 'keyword', k: 5 })
      assert.ok(hit.hits.length > 0)
      assert.ok(hit.hits.every((entry) => entry.chunkId !== legacyId))
      assert.ok(hit.hits.every((entry) => !('content' in entry)))
      assert.ok(hit.hits.every((entry) => typeof entry.snippet === 'string' && entry.snippet.length > 0))
      assert.ok((await env.store.listChunksForKb('kb1')).some((chunk) => chunk.id === legacyId))
    } finally {
      fresh.dispose()
    }
  } finally {
    env.cleanup()
  }
})

test('probe requires multi-term coverage while single-term queries still match', async () => {
  const index = new Bm25Index()
  index.add({ id: 'c1', docId: 'd1', text: 'alpha beta' })
  const gatedIndex = index.probe('alpha unrelated other words')
  assert.equal(gatedIndex.matched, false)
  assert.equal(gatedIndex.score, 0)
  assert.equal(gatedIndex.matchedTerms, 0)
  assert.equal(gatedIndex.hitCount, 0)
  assert.equal(index.probe('alpha beta').matched, true)
  assert.equal(index.probe('alpha').matched, true)
  const wide = new Bm25Index()
  wide.add({ id: 'w1', docId: 'wd', text: 'alpha beta gamma' })
  assert.equal(wide.probe('alpha beta x1 x2 x3 x4').matched, false)
  assert.equal(wide.probe('alpha beta gamma x1 x2 x3').matched, true)

  const env = setup()
  try {
    await env.service.ingestText({
      id: 'probe-terms',
      kbId: 'kb1',
      title: 'Probe Terms',
      content: '# Notes\n\nalpha beta stable body'
    })
    await env.service.rebuildIndex('kb1')

    const weak = await env.service.probe('kb1', 'alpha unrelated other words')
    assert.equal(weak.matched, false)
    assert.equal(weak.score, 0)
    assert.equal(weak.matchedTerms, 0)
    assert.equal(weak.hitCount, 0)

    const genuine = await env.service.probe('kb1', 'alpha beta')
    assert.equal(genuine.matched, true)
    assert.equal(genuine.matchedTerms, 2)
    assert.ok(genuine.hitCount >= 1)

    const single = await env.service.probe('kb1', 'alpha')
    assert.equal(single.matched, true)
    assert.equal(single.matchedTerms, 1)

    await env.service.ingestText({
      id: 'probe-chinese-noise',
      kbId: 'kb1',
      title: '日常记录',
      content: '# 日常记录\n\n今天休息，明天再说。'
    })
    await env.service.ingestText({
      id: 'probe-chinese-kb',
      kbId: 'kb1',
      title: '使用说明',
      content: '# 使用说明\n\n知识库使用方法很简单。'
    })
    await env.service.ingestText({
      id: 'probe-chinese-person',
      kbId: 'kb1',
      title: '人物档案',
      content: '# 人物档案\n\n希羽的设定说明已经整理完毕。'
    })
    await env.service.ingestText({
      id: 'probe-chinese-deploy',
      kbId: 'kb1',
      title: '部署记录',
      content: '# 部署记录\n\nChatLuna 部署步骤：备份配置后重启服务。'
    })
    await env.service.rebuildIndex('kb1')
    const weather = await env.service.probe('kb1', '今天天气怎么样')
    assert.equal(weather.matched, false)
    assert.equal(weather.score, 0)
    assert.equal(weather.hitCount, 0)
    const kbUsage = await env.service.probe('kb1', '知识库怎么用')
    assert.equal(kbUsage.matched, true)
    assert.ok(kbUsage.matchedTerms >= 2)
    const person = await env.service.probe('kb1', '希羽是谁')
    assert.equal(person.matched, true)
    assert.ok(person.matchedTerms >= 2)
    const deployment = await env.service.probe('kb1', '帮我查一下知识库里有没有关于 ChatLuna 部署的文章')
    assert.equal(deployment.matched, false)
    assert.equal(deployment.matchedTerms, 0)
    const shortDeployment = await env.service.probe('kb1', 'ChatLuna 部署步骤')
    assert.equal(shortDeployment.matched, true)
    assert.ok(shortDeployment.matchedTerms >= 2)
  } finally {
    env.cleanup()
  }
})

test('resolveKbTarget matches fuzzy visible names and never leaks hidden KBs', async () => {
  const catalog = [
    { id: '11111111-1111-1111-1111-111111111111', name: 'ChatLuna 知识库' },
    { id: 'kb-obsidian', name: 'Obsidian 笔记' },
    { id: 'kb-obsidian-archive', name: 'Obsidian 笔记归档' },
    { id: 'kb-secret', name: 'Secret Archive' }
  ]
  const client = { listKbsRaw: async () => catalog }
  const spec = ['ChatLuna 知识库', 'kb-obsidian', 'kb-obsidian-archive']

  const exact = await resolveKbTarget({ requested: 'kb-obsidian', spec, client })
  assert.equal(exact.id, 'kb-obsidian')
  const unique = await resolveKbTarget({ requested: '识库', spec, client })
  assert.equal(unique.id, '11111111-1111-1111-1111-111111111111')
  const spaced = await resolveKbTarget({ requested: 'chatluna    知识库', spec, client })
  assert.equal(spaced.id, '11111111-1111-1111-1111-111111111111')

  await assert.rejects(
    resolveKbTarget({ requested: 'open chatluna 知识库 now', spec, client }),
    (error) => error instanceof Error && /unknown knowledge base/.test(error.message)
  )
  await assert.rejects(
    resolveKbTarget({ requested: '笔记', spec, client }),
    (error) => error instanceof Error && /ambiguous knowledge base; candidates:/.test(error.message)
  )
  await assert.rejects(
    resolveKbTarget({ requested: 'Secret', spec, client }),
    (error) => error instanceof Error && /unknown knowledge base/.test(error.message) && !error.message.includes('Secret')
  )
  await assert.rejects(
    resolveKbTarget({ requested: '22222222-2222-2222-2222-222222222222', spec, client }),
    (error) => error instanceof Error && /unknown knowledge base/.test(error.message)
  )
})

test('search k clamps deterministically', () => {
  assert.equal(clampSearchK(undefined), 5)
  assert.equal(clampSearchK(1), 5)
  assert.equal(clampSearchK(9), 8)
  assert.equal(clampSearchK(7.9), 7)
  assert.equal(clampSearchK('not-a-number'), 5)
})

test('searchMulti embeds once per model group and reranks once across KBs', async () => {
  const embedCalls = []
  const rerankCalls = []
  const embed = async (texts, model) => {
    embedCalls.push({ texts: [...texts], model })
    return texts.map(() => [1, 0, 0])
  }
  const callRerank = async (query, docs, options) => {
    rerankCalls.push({ query, docs: [...docs], model: options.model })
    return {
      scores: docs.map((doc) =>
        doc.includes('target-marker') ? 10 : doc.includes('second-marker') ? 5 : 1
      )
    }
  }
  const env = setup({
    kbs: [
      { id: 'kb1', name: 'KB One', description: '' },
      { id: 'kb2', name: 'KB Two', description: '' },
      { id: 'kb3', name: 'KB Three', description: '' }
    ],
    embed,
    rerank: { enabled: true },
    callRerank
  })
  try {
    await env.service.ingestText({
      id: 'k1-doc',
      kbId: 'kb1',
      title: 'K1',
      content: '# K1\n\nalpha beta target-marker from kb1'
    })
    await env.service.ingestText({
      id: 'k2-doc',
      kbId: 'kb2',
      title: 'K2',
      content: '# K2\n\nalpha beta second-marker from kb2'
    })
    await env.service.ingestText({
      id: 'k3-doc',
      kbId: 'kb3',
      title: 'K3',
      content: '# K3\n\nalpha beta plain from kb3'
    })
    await env.service.rebuildIndex('kb1')
    await env.service.rebuildIndex('kb2')
    await env.service.rebuildIndex('kb3')
    embedCalls.length = 0
    rerankCalls.length = 0

    const result = await env.service.searchMulti([' kb1 ', 'kb2', 'kb1', 'kb3', ''], {
      query: 'alpha beta',
      k: 5
    })
    assert.equal(embedCalls.length, 1)
    assert.deepEqual(embedCalls[0].texts, ['alpha beta'])
    assert.equal(embedCalls[0].model, 'test:embed')
    assert.equal(rerankCalls.length, 1)
    assert.equal(rerankCalls[0].query, 'alpha beta')
    assert.ok(rerankCalls[0].docs.length >= 3)

    assert.equal(result.kbId, '*')
    assert.deepEqual(result.searched_kb_ids, ['kb1', 'kb2', 'kb3'])
    assert.equal(result.degraded, false)
    assert.equal(result.mode, 'hybrid')
    assert.deepEqual([...new Set(result.hits.map((hit) => hit.kbId))].sort(), ['kb1', 'kb2', 'kb3'])
    assert.equal(result.hits[0].docId, 'k1-doc')
    assert.equal(result.hits[0].rerankScore, 10)
    assert.equal(result.hits[1].docId, 'k2-doc')
    assert.equal(result.hits[1].rerankScore, 5)
    for (let index = 1; index < result.hits.length; index += 1) {
      assert.ok(result.hits[index - 1].rerankScore >= result.hits[index].rerankScore)
    }
    const serialized = JSON.stringify(result)
    assert.equal(serialized.includes('rerank_score'), false)
    assert.equal(serialized.includes('contextPrefix'), false)
    for (const hit of result.hits) {
      assert.equal(Object.hasOwn(hit, 'contextPrefix'), false)
      assert.equal(Object.hasOwn(hit, 'content'), false)
      assert.equal(Object.hasOwn(hit, 'rerank_score'), false)
    }
  } finally {
    env.cleanup()
  }
})

test('searchMulti fallback gate drops weak pure-BM25 noise and keeps strong/vector hits deterministically', async () => {
  const env = setup({
    kbs: [
      { id: 'kb1', name: 'KB One', description: '' },
      { id: 'kb2', name: 'KB Two', description: '' }
    ]
  })
  try {
    await env.service.ingestText({
      id: 'strong-1',
      kbId: 'kb1',
      title: 'Strong 1',
      content: '# Strong\n\nalpha beta shared match'
    })
    await env.service.ingestText({
      id: 'strong-2',
      kbId: 'kb1',
      title: 'Strong 2',
      content: '# Strong\n\nalpha beta second match'
    })
    await env.service.ingestText({
      id: 'weak-noise',
      kbId: 'kb2',
      title: 'Weak Noise',
      content: '# Weak\n\nalpha alone'
    })
    await env.service.rebuildIndex('kb1')
    await env.service.rebuildIndex('kb2')

    const first = await env.service.searchMulti(['kb1', 'kb2'], {
      query: 'alpha beta',
      k: 5,
      mode: 'keyword'
    })
    const second = await env.service.searchMulti(['kb1', 'kb2'], {
      query: 'alpha beta',
      k: 5,
      mode: 'keyword'
    })
    assert.equal(first.mode, 'keyword')
    assert.equal(first.degraded, false)
    assert.ok(first.hits.length >= 2)
    assert.ok(first.hits.every((hit) => hit.kbId === 'kb1'))
    assert.equal(first.hits.some((hit) => hit.docId === 'weak-noise'), false)
    assert.deepEqual(second.hits.map((hit) => hit.chunkId), first.hits.map((hit) => hit.chunkId))
  } finally {
    env.cleanup()
  }

  const embed = async (texts) =>
    texts.map((text) => (text.includes('gamma delta') || text.includes('alpha beta') ? [1, 0, 0] : [0, 1, 0]))
  let rerankCalls = 0
  const failing = setup({
    kbs: [
      { id: 'kb1', name: 'KB One', description: '' },
      { id: 'kb2', name: 'KB Two', description: '' },
      { id: 'kb3', name: 'KB Three', description: '' }
    ],
    embed,
    rerank: { enabled: true },
    callRerank: async () => {
      rerankCalls += 1
      throw new Error('rerank provider down')
    }
  })
  try {
    await failing.service.ingestText({
      id: 'strong-bm25',
      kbId: 'kb1',
      title: 'Strong BM25',
      content: '# Strong\n\nalpha beta strong match'
    })
    await failing.service.ingestText({
      id: 'weak-bm25',
      kbId: 'kb2',
      title: 'Weak BM25',
      content: '# Weak\n\nalpha only noise'
    })
    await failing.service.ingestText({
      id: 'vector-only',
      kbId: 'kb3',
      title: 'Vector Only',
      content: '# Vector\n\ngamma delta distant words'
    })
    await failing.service.rebuildIndex('kb1')
    await failing.service.rebuildIndex('kb2')
    await failing.service.rebuildIndex('kb3')
    const weakChunks = await failing.store.listChunks('weak-bm25')
    await failing.vector.remove(
      'kb:kb2',
      weakChunks.map((chunk) => vectorItemId('kb2', chunk.id))
    )

    const result = await failing.service.searchMulti(['kb1', 'kb2', 'kb3'], {
      query: 'alpha beta',
      k: 5
    })
    assert.equal(rerankCalls, 1)
    assert.equal(result.degraded, false)
    const docIds = result.hits.map((hit) => hit.docId)
    assert.ok(docIds.includes('strong-bm25'))
    assert.ok(docIds.includes('vector-only'))
    assert.equal(docIds.includes('weak-bm25'), false)
    assert.equal(docIds[0], 'strong-bm25')
    const vectorOnly = result.hits.find((hit) => hit.docId === 'vector-only')
    assert.ok(vectorOnly !== undefined)
    assert.equal(vectorOnly.bm25Rank, null)
    assert.ok(vectorOnly.vectorRank !== null)
    assert.ok(result.hits.every((hit) => hit.rerankScore === undefined))
    const repeat = await failing.service.searchMulti(['kb1', 'kb2', 'kb3'], {
      query: 'alpha beta',
      k: 5
    })
    assert.deepEqual(repeat.hits.map((hit) => hit.chunkId), result.hits.map((hit) => hit.chunkId))
  } finally {
    failing.cleanup()
  }
})

test('single search builds a rerank pool larger than k and maps rerankScore without leaking content', async () => {
  const calls = []
  const callRerank = async (query, docs) => {
    calls.push({ query, docs: [...docs] })
    return {
      scores: docs.map((doc) => {
        if (doc.includes('target-tail-marker')) return 100
        const match = /\[Doc (\d+)\]/u.exec(doc)
        return match === null ? 1 : Number(match[1])
      })
    }
  }
  const env = setup({
    embed: async () => {
      throw new Error('embed unavailable')
    },
    rerank: { enabled: true },
    callRerank
  })
  try {
    for (let index = 0; index < 8; index += 1) {
      const content = index === 0
        ? `# Doc 0\n\n${'alpha filler '.repeat(20)}target-tail-marker final alpha`
        : `# Doc ${index}\n\nalpha filler document ${index}`
      await env.service.ingestText({
        id: `doc-${index}`,
        kbId: 'kb1',
        title: `Doc ${index}`,
        content
      })
    }
    await env.service.rebuildIndex('kb1')
    calls.length = 0
    const result = await env.service.search({ kbId: 'kb1', query: 'alpha', k: 5, rerank: true })
    assert.equal(calls.length, 1)
    assert.ok(calls[0].docs.length > 5)
    assert.ok(calls[0].docs.length <= 20)
    assert.ok(calls[0].docs.some((doc) => doc.includes('target-tail-marker')))
    assert.equal(result.hits.length, 5)
    assert.equal(result.hits[0].docId, 'doc-0')
    assert.equal(result.hits[0].rerankScore, 100)
    const serialized = JSON.stringify(result)
    assert.equal(serialized.includes('rerank_score'), false)
    assert.equal(serialized.includes('contextPrefix'), false)
    assert.equal(serialized.includes('target-tail-marker'), false)
    for (const hit of result.hits) {
      assert.equal(Object.hasOwn(hit, 'content'), false)
      assert.equal(Object.hasOwn(hit, 'contextPrefix'), false)
      assert.equal(Object.hasOwn(hit, 'rerank_score'), false)
    }
  } finally {
    env.cleanup()
  }
})

test('cleanup-separator-chunks script dry-run, apply and idempotency', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-v3-cleanup-'))
  try {
    const dbPath = join(dir, 'fixture.db')
    const db = new DatabaseSync(dbPath)
    try {
      db.exec(
        'CREATE TABLE kb_documents (id TEXT PRIMARY KEY, title TEXT, chunk_count INTEGER, char_count INTEGER, toc_json TEXT, updated_at INTEGER, byte_size INTEGER)'
      )
      db.exec(
        'CREATE TABLE kb_chunks (id TEXT PRIMARY KEY, kb_id TEXT, doc_id TEXT, chunk_index INTEGER, heading_path TEXT, char_count INTEGER, content TEXT)'
      )
      db.prepare('INSERT INTO kb_documents VALUES (?,?,?,?,?,?,?)').run(
        'doc-1',
        'Cleanup Doc',
        5,
        21,
        '[{"title":"A"},{"title":"B"}]',
        123456,
        999
      )
      const insert = db.prepare('INSERT INTO kb_chunks VALUES (?,?,?,?,?,?,?)')
      insert.run('c1', 'kb1', 'doc-1', 0, 'A', 5, 'alpha')
      insert.run('c2', 'kb1', 'doc-1', 1, 'A', 3, '---')
      insert.run('c3', 'kb1', 'doc-1', 2, 'A', 4, 'beta')
      insert.run('c4', 'kb1', 'doc-1', 3, 'B', 3, '---\n\n---')
      insert.run('c5', 'kb1', 'doc-1', 4, 'B', 6, 'gamma')
    } finally {
      db.close()
    }

    const scriptPath = fileURLToPath(new URL('../scripts/cleanup-separator-chunks.mjs', import.meta.url))
    const run = (...args) =>
      JSON.parse(
        execFileSync(process.execPath, [scriptPath, '--db', dbPath, ...args], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe']
        })
      )

    const dryRun = run()
    assert.equal(dryRun.mode, 'dry-run')
    assert.equal(dryRun.dryRun, true)
    assert.equal(dryRun.separatorChunks.total, 2)
    assert.equal(dryRun.separatorChunks.wouldDelete, 2)
    assert.equal(dryRun.separatorChunks.deleted, 0)
    assert.equal(dryRun.affectedDocuments.length, 1)
    assert.equal(dryRun.affectedDocuments[0].chunksAfter, 3)
    assert.equal(dryRun.affectedDocuments[0].charsBefore, 21)
    assert.equal(dryRun.affectedDocuments[0].charsAfter, 21)
    assert.equal('remainingSeparatorChunks' in dryRun, false)

    const before = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(before.prepare('SELECT COUNT(*) AS count FROM kb_chunks').get().count, 5)
    } finally {
      before.close()
    }

    const applied = run('--apply')
    assert.equal(applied.mode, 'apply')
    assert.equal(applied.separatorChunks.deleted, 2)
    assert.equal(applied.remainingSeparatorChunks, 0)

    const repeated = run('--apply')
    assert.equal(repeated.separatorChunks.total, 0)
    assert.equal(repeated.separatorChunks.deleted, 0)
    assert.equal(repeated.remainingSeparatorChunks, 0)
    assert.deepEqual(repeated.affectedDocuments, [])

    const after = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const doc = after
        .prepare('SELECT chunk_count, char_count, toc_json, updated_at, byte_size FROM kb_documents WHERE id = ?')
        .get('doc-1')
      assert.equal(doc.chunk_count, 3)
      assert.equal(doc.char_count, 21)
      assert.equal(doc.updated_at, 123456)
      assert.equal(doc.byte_size, 999)
      assert.deepEqual(JSON.parse(doc.toc_json), [
        { title: 'A', level: 1, heading_path: 'A', start_chunk_index: 0, end_chunk_index: 2, char_count: 9 },
        { title: 'B', level: 1, heading_path: 'B', start_chunk_index: 4, end_chunk_index: 4, char_count: 6 }
      ])
      const rows = after.prepare('SELECT id FROM kb_chunks ORDER BY chunk_index').all()
      assert.deepEqual(rows.map((row) => row.id), ['c1', 'c3', 'c5'])
    } finally {
      after.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function deferred() {
  return Promise.withResolvers()
}

function gateNextUpsert(vector) {
  const started = deferred()
  const release = deferred()
  let armed = false
  const original = vector.upsert.bind(vector)
  vector.upsert = async (ns, items) => {
    if (armed) {
      armed = false
      started.resolve()
      await release.promise
    }
    return original(ns, items)
  }
  return {
    arm() {
      armed = true
    },
    started: started.promise,
    release() {
      release.resolve()
    }
  }
}

async function waitFor(predicate, message = 'condition', timeoutMs = 2000) {
  const started = Date.now()
  while (!(await predicate())) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${message}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test('updateDocContent returns before background embedding and keeps warm BM25 cache fresh', async () => {
  const gate = deferred()
  let gated = false
  const embed = async (texts) => {
    if (gated) await gate.promise
    return texts.map(() => [1, 0, 0])
  }
  const env = setup({ embed })
  try {
    await env.service.ingestText({
      id: 'fast-edit',
      kbId: 'kb1',
      title: 'Fast Doc',
      content: '# Old\n\nalpha old body'
    })
    await env.service.rebuildIndex('kb1')
    const before = await env.store.getDocument('fast-edit')
    assert.equal(JSON.parse(before.meta_json).vectorIndexed, true)
    const oldChunks = await env.store.listChunks('fast-edit')
    await env.service.search({ kbId: 'kb1', query: 'alpha', mode: 'keyword', k: 5 })

    const originalListChunksForKb = env.store.listChunksForKb.bind(env.store)
    let chunkRowLoads = 0
    env.store.listChunksForKb = async (...args) => {
      chunkRowLoads += 1
      return originalListChunksForKb(...args)
    }
    let parserCalls = 0
    const originalParser = env.service.rt.parser
    env.service.rt.parser = async (job) => {
      parserCalls += 1
      return originalParser(job)
    }

    gated = true
    env.vector.upsertCalls = 0
    const started = Date.now()
    const edited = await env.service.updateDocContent({
      docId: 'fast-edit',
      title: 'Fast Edited',
      content: '# New\n\nbeta fresh content'
    })
    assert.ok(Date.now() - started < 1000, 'edit waited for background embedding')
    assert.equal(edited.status, 'completed')
    const pendingMeta = JSON.parse(edited.meta_json)
    assert.equal(pendingMeta.vectorIndexed, false)
    assert.equal(pendingMeta.vectorPending, true)
    assert.equal(parserCalls, 0)
    assert.equal(env.vector.upsertCalls, 0)
    assert.equal(chunkRowLoads, 0)

    const found = await env.service.search({ kbId: 'kb1', query: 'beta', mode: 'keyword', k: 5 })
    assert.ok(found.hits.some((hit) => hit.docId === 'fast-edit'))
    const removed = await env.service.search({ kbId: 'kb1', query: 'alpha', mode: 'keyword', k: 5 })
    assert.equal(removed.hits.length, 0)
    assert.equal(chunkRowLoads, 0)

    gate.resolve()
    await waitFor(
      async () => JSON.parse((await env.store.getDocument('fast-edit')).meta_json).vectorIndexed === true,
      'vector sync completion'
    )
    const finalDoc = await env.store.getDocument('fast-edit')
    const finalMeta = JSON.parse(finalDoc.meta_json)
    assert.equal(finalMeta.vectorIndexed, true)
    assert.equal(finalMeta.vectorPending, undefined)
    const newChunks = await env.store.listChunks('fast-edit')
    const vectorIds = env.vector.ids('kb:kb1').sort()
    assert.deepEqual(vectorIds, newChunks.map((chunk) => vectorItemId('kb1', chunk.id)).sort())
    for (const chunk of oldChunks) {
      assert.equal(vectorIds.includes(vectorItemId('kb1', chunk.id)), false)
    }
  } finally {
    gate.resolve()
    env.cleanup()
  }
})

test('rapid edits with slow embeddings vectorize only the latest document state', async () => {
  const gate = deferred()
  let gated = false
  const embed = async (texts) => {
    if (gated) await gate.promise
    return texts.map(() => [1, 0, 0])
  }
  const env = setup({ embed })
  try {
    await env.service.ingestText({
      id: 'rapid',
      kbId: 'kb1',
      title: 'Rapid',
      content: '# Initial\n\nalpha initial body'
    })
    await env.service.rebuildIndex('kb1')
    const initialChunks = await env.store.listChunks('rapid')
    env.vector.upsertCalls = 0
    gated = true

    const first = await env.service.updateDocContent({
      docId: 'rapid',
      title: 'Edit One',
      content: '# One\n\nfirst edit marker'
    })
    const firstChunks = await env.store.listChunks('rapid')
    const second = await env.service.updateDocContent({
      docId: 'rapid',
      title: 'Edit Two',
      content: '# Two\n\nsecond edit marker'
    })
    const secondChunks = await env.store.listChunks('rapid')
    const third = await env.service.updateDocContent({
      docId: 'rapid',
      title: 'Edit Three',
      content: '# Three\n\nthird edit marker'
    })
    const thirdChunks = await env.store.listChunks('rapid')
    assert.equal(first.status, 'completed')
    assert.equal(second.status, 'completed')
    assert.equal(third.status, 'completed')
    assert.equal(env.vector.upsertCalls, 0)

    gate.resolve()
    await waitFor(
      async () => JSON.parse((await env.store.getDocument('rapid')).meta_json).vectorIndexed === true,
      'latest vector sync completion'
    )
    assert.equal(env.vector.upsertCalls, 1)
    const finalDoc = await env.store.getDocument('rapid')
    assert.equal(finalDoc.title, 'Edit Three')
    const finalMeta = JSON.parse(finalDoc.meta_json)
    assert.equal(finalMeta.vectorIndexed, true)
    assert.equal(finalMeta.vectorPending, undefined)
    const vectorIds = env.vector.ids('kb:kb1').sort()
    assert.deepEqual(vectorIds, thirdChunks.map((chunk) => vectorItemId('kb1', chunk.id)).sort())
    for (const chunk of [...initialChunks, ...firstChunks, ...secondChunks]) {
      assert.equal(vectorIds.includes(vectorItemId('kb1', chunk.id)), false)
    }
  } finally {
    gate.resolve()
    env.cleanup()
  }
})

test('embedding failure leaves the edited document completed and keyword searchable', async () => {
  let failEmbedding = false
  const warnings = []
  const embed = async (texts) => {
    if (failEmbedding) throw new Error('embed provider down')
    return texts.map(() => [1, 0, 0])
  }
  const env = setup({
    embed,
    logger: {
      warn(message) {
        warnings.push(message)
      }
    }
  })
  try {
    await env.service.ingestText({
      id: 'embed-fail',
      kbId: 'kb1',
      title: 'Before',
      content: 'alpha original content'
    })
    await env.service.rebuildIndex('kb1')
    failEmbedding = true
    const edited = await env.service.updateDocContent({
      docId: 'embed-fail',
      title: 'After',
      content: '# Still Searchable\n\nunique keyword zebra content'
    })
    await waitFor(
      () => warnings.some((message) => message.includes('vector sync failed')),
      'vector sync failure warning'
    )
    const stored = await env.store.getDocument('embed-fail')
    assert.equal(stored.status, 'completed')
    assert.equal(stored.title, 'After')
    const meta = JSON.parse(stored.meta_json)
    assert.equal(meta.vectorIndexed, false)
    assert.equal(meta.vectorPending, true)
    assert.equal(edited.status, 'completed')
    const hits = await env.service.search({ kbId: 'kb1', query: 'zebra', mode: 'keyword', k: 5 })
    assert.ok(hits.hits.some((hit) => hit.docId === 'embed-fail'))
  } finally {
    env.cleanup()
  }
})

test('getOverview computes stats without chunk-row reads and preserves KB order', async () => {
  const env = setup({ embed: constantEmbed })
  try {
    await env.service.ingestText({
      id: 'overview-doc',
      kbId: 'kb1',
      title: 'Overview Doc',
      content: '# Overview\n\nalpha overview content'
    })
    await env.service.rebuildIndex('kb1')
    await env.service.ingestImage({
      id: 'overview-image',
      kbId: 'kb1',
      base64: Buffer.from(tinyPNG()).toString('base64'),
      caption: 'Overview image'
    })
    const created = await env.service.createKb({ name: 'Second KB', description: 'second' })
    const doc = await env.store.getDocument('overview-doc')

    const originalListChunksForKb = env.store.listChunksForKb.bind(env.store)
    let chunkRowLoads = 0
    env.store.listChunksForKb = async (...args) => {
      chunkRowLoads += 1
      return originalListChunksForKb(...args)
    }
    const overview = await env.service.getOverview()
    assert.equal(chunkRowLoads, 0)
    assert.deepEqual(overview.kbs.map((stats) => stats.kbId), ['kb1', created.id])
    const kb1 = overview.kbs[0]
    assert.equal(kb1.totalDocuments, 2)
    assert.equal(kb1.docCount, 2)
    assert.equal(kb1.chunkCount, doc.chunk_count)
    assert.equal(kb1.vectorCount, doc.chunk_count)
    assert.equal(kb1.pendingTranscribeCount, 1)
    assert.equal(kb1.docsLimit, 50)
    assert.equal(kb1.charsLimit, 200000)
    assert.equal(overview.kbs[1].chunkCount, 0)
    assert.equal(overview.kbs[1].vectorCount, 0)
  } finally {
    env.cleanup()
  }
})

test('listable universe: inline image assets hidden from lists/stats while standalone images stay listable', async () => {
  const env = setup()
  try {
    const parentContent = '# Parent\n\nparent body content'
    await env.service.ingestText({
      id: 'parent-doc',
      kbId: 'kb1',
      title: 'Parent Doc',
      content: parentContent,
      folderPath: 'notes'
    })
    await env.service.rebuildIndex('kb1')
    const parent = await env.store.getDocument('parent-doc')
    assert.equal(parent.status, 'completed')

    await env.store.upsertDocument({
      id: 'inline-child',
      kb_id: 'kb1',
      title: 'Inline child',
      file_name: 'inline.png',
      source_path: '',
      folder_path: 'notes',
      content_sha256: '',
      storage_id: '',
      kind: 'image',
      parent_doc_id: 'parent-doc',
      anchor_chunk_index: -1,
      mime: 'image/png',
      byte_size: 0,
      width: null,
      height: null,
      status: 'pending_transcribe',
      error_message: null,
      chunk_count: 0,
      char_count: 0,
      toc_json: '[]',
      meta_json: '{"inline":true}',
      doc_date: null,
      effective_from: null,
      effective_until: null,
      created_at: 1,
      updated_at: 1
    })

    await env.service.ingestImage({
      id: 'standalone-pending',
      kbId: 'kb1',
      base64: Buffer.from(tinyPNG()).toString('base64'),
      caption: 'Pending standalone',
      folderPath: 'notes/media'
    })
    const doneBytes = new Uint8Array([...tinyPNG(), 0x00])
    await env.service.ingestImage({
      id: 'standalone-done',
      kbId: 'kb1',
      base64: Buffer.from(doneBytes).toString('base64'),
      caption: 'Done standalone'
    })
    await env.store.updateDocument('standalone-done', { status: 'completed' })

    const stats = await env.service.getKbStats('kb1')
    assert.equal(stats.totalDocuments, 4)
    assert.equal(stats.docCount, 3)
    assert.equal(stats.totalChars, parentContent.length)
    assert.equal(stats.pendingTranscribeCount, 1)
    assert.equal(stats.completedCount, 2)

    const pendingPage = await env.service.listDocumentViewsPage('kb1', { status: 'pending_transcribe' })
    assert.equal(pendingPage.total, 1)
    assert.deepEqual(pendingPage.documents.map((doc) => doc.id), ['standalone-pending'])
    assert.equal(pendingPage.total, stats.pendingTranscribeCount)

    const defaultPage = await env.service.listDocumentViewsPage('kb1')
    assert.equal(defaultPage.total, 3)
    assert.deepEqual(defaultPage.documents.map((doc) => doc.id).sort(), [
      'parent-doc',
      'standalone-done',
      'standalone-pending'
    ])

    const folders = await env.service.listFolders('kb1')
    assert.equal(folders.totalDocs, defaultPage.total)
    assert.deepEqual(folders.folders, [
      { path: 'notes', directCount: 1, totalCount: 2 },
      { path: 'notes/media', directCount: 1, totalCount: 1 }
    ])

    const excludeImagesRows = await env.store.listDocuments('kb1', { excludeImages: true })
    assert.deepEqual(excludeImagesRows.map((row) => row.id), ['parent-doc'])
    const excludeChildRows = await env.store.listDocuments('kb1', { excludeChildImages: true })
    assert.deepEqual(excludeChildRows.map((row) => row.id).sort(), [
      'parent-doc',
      'standalone-done',
      'standalone-pending'
    ])
    const allRows = await env.store.listDocuments('kb1')
    assert.equal(allRows.length, 4)
  } finally {
    env.cleanup()
  }
})

test('getKbStats threshold follows non-image doc count like store totals and indexState', async () => {
  const env = setup()
  try {
    for (let index = 0; index < 49; index += 1) {
      await env.service.ingestText({
        kbId: 'kb1',
        title: `Threshold doc ${index}`,
        content: `# Threshold doc ${index}\n\nthreshold content ${index}`
      })
    }
    await env.service.ingestImage({
      id: 'threshold-image',
      kbId: 'kb1',
      base64: Buffer.from(tinyPNG()).toString('base64'),
      caption: 'Threshold image'
    })

    const totals = await env.store.totals('kb1')
    assert.equal(totals.docCount, 49)
    const state = await env.service.indexState('kb1')
    assert.equal(state.docCount, 49)
    assert.equal(state.thresholdMet, false)
    assert.equal(state.indexed, true)
    const stats = await env.service.getKbStats('kb1')
    assert.equal(stats.totalDocuments, 50)
    assert.equal(stats.docCount, 50)
    assert.equal(stats.thresholdMet, isIndexThresholdMet(totals.docCount, totals.totalChars))
    assert.equal(stats.thresholdMet, state.thresholdMet)
    assert.equal(stats.indexed, true)

    await env.service.ingestText({
      kbId: 'kb1',
      title: 'Threshold doc 49',
      content: '# Threshold doc 49\n\nthreshold content 49'
    })
    const afterTotals = await env.store.totals('kb1')
    assert.equal(afterTotals.docCount, 50)
    const stateAfter = await env.service.indexState('kb1')
    assert.equal(stateAfter.thresholdMet, true)
    const statsAfter = await env.service.getKbStats('kb1')
    assert.equal(statsAfter.thresholdMet, true)
  } finally {
    env.cleanup()
  }
})

test('concurrent cold searches share one single-flight KB index load', async () => {
  const env = setup()
  try {
    await env.service.ingestText({
      id: 'single-flight',
      kbId: 'kb1',
      title: 'Single Flight',
      content: 'alpha single flight content'
    })
    await env.service.rebuildIndex('kb1')
    const fresh = new KbService({
      store: env.store,
      vector: env.vector,
      kbs: [{ id: 'kb1', name: 'KB1', description: '' }],
      defaultKbId: 'kb1',
      embeddingModel: 'test:embed',
      embeddingDim: 3
    })
    try {
      const gate = deferred()
      const started = Promise.withResolvers()
      const originalDocs = env.store.listDocuments.bind(env.store)
      const originalChunks = env.store.listChunksForKb.bind(env.store)
      let docLoads = 0
      let chunkLoads = 0
      env.store.listDocuments = async (...args) => {
        docLoads += 1
        started.resolve()
        await gate.promise
        return originalDocs(...args)
      }
      env.store.listChunksForKb = async (...args) => {
        chunkLoads += 1
        return originalChunks(...args)
      }
      try {
        const searches = Promise.all([
          fresh.search({ kbId: 'kb1', query: 'alpha', mode: 'keyword', k: 5 }),
          fresh.search({ kbId: 'kb1', query: 'alpha', mode: 'keyword', k: 5 }),
          fresh.search({ kbId: 'kb1', query: 'alpha', mode: 'keyword', k: 5 })
        ])
        await started.promise
        gate.resolve()
        const results = await searches
        assert.ok(results.every((result) => result.hits.length > 0))
        assert.equal(docLoads, 1)
        assert.equal(chunkLoads, 1)
      } finally {
        gate.resolve()
        env.store.listDocuments = originalDocs
        env.store.listChunksForKb = originalChunks
      }
    } finally {
      fresh.dispose()
    }
  } finally {
    env.cleanup()
  }
})

test('deleteKb and dispose clear caches, pending vector work and timers', async () => {
  const gate = deferred()
  const embedStarted = Promise.withResolvers()
  let embedMode = 'fail'
  const embed = async (texts) => {
    if (embedMode === 'fail') throw new Error('embed down')
    if (embedMode === 'gate') {
      embedStarted.resolve()
      await gate.promise
    }
    return texts.map(() => [1, 0, 0])
  }
  const env = setup({ embed })
  try {
    await env.service.ingestText({
      id: 'cleanup-doc',
      kbId: 'kb1',
      title: 'Cleanup',
      content: 'alpha cleanup content'
    })
    embedMode = 'ok'
    await env.service.rebuildIndex('kb1')
    await env.service.search({ kbId: 'kb1', query: 'alpha', mode: 'keyword', k: 5 })
    assert.equal(env.service.index.bm25.indexCache.has('kb1'), true)

    embedMode = 'gate'
    await env.service.updateDocContent({
      docId: 'cleanup-doc',
      title: 'Cleanup Edited',
      content: '# Edited\n\ntheta pending vector content'
    })
    await embedStarted.promise
    env.vector.upsertCalls = 0
    await env.service.deleteDoc('cleanup-doc')
    assert.deepEqual(await env.service.deleteKb('kb1'), { deleted: true })
    assert.equal(env.service.index.bm25.indexCache.has('kb1'), false)
    assert.equal(env.service.index.bm25.cacheVersions.has('kb1'), false)
    assert.equal(env.service.index.bm25.warming.has('kb1'), false)
    assert.equal(env.service.index.bm25.loadingIndexes.has('kb1'), false)

    gate.resolve()
    await waitFor(() => env.service.index.vectorSync.states.size === 0, 'vector sync cancellation cleanup')
    assert.equal(env.vector.upsertCalls, 0)
    assert.equal(await env.store.getDocument('cleanup-doc'), undefined)
  } finally {
    gate.resolve()
    env.cleanup()
  }

  const disposeGate = deferred()
  const disposeStarted = Promise.withResolvers()
  let gateDisposeEmbed = false
  const disposeEnv = setup({
    embed: async (texts) => {
      if (gateDisposeEmbed) {
        disposeStarted.resolve()
        await disposeGate.promise
      }
      return texts.map(() => [1, 0, 0])
    }
  })
  try {
    await disposeEnv.service.ingestText({
      id: 'dispose-doc',
      kbId: 'kb1',
      title: 'Dispose',
      content: 'gamma dispose content'
    })
    await disposeEnv.service.rebuildIndex('kb1')
    disposeEnv.vector.upsertCalls = 0
    gateDisposeEmbed = true
    await disposeEnv.service.updateDocContent({
      docId: 'dispose-doc',
      title: 'Dispose Edited',
      content: '# Edited\n\ndelta dispose content'
    })
    await disposeStarted.promise
    disposeEnv.service.dispose()
    assert.equal(disposeEnv.service.isDisposed, true)
    assert.equal(disposeEnv.service.index.bm25.indexCache.size, 0)
    assert.equal(disposeEnv.service.index.bm25.cacheVersions.size, 0)
    assert.equal(disposeEnv.service.rt.metaRows.size, 0)
    assert.equal(disposeEnv.service.index.bm25.warming.size, 0)
    assert.equal(disposeEnv.service.index.bm25.loadingIndexes.size, 0)
    assert.equal(disposeEnv.service.rt.queues.size, 0)
    assert.equal(disposeEnv.service.index.vectorSync.states.size, 0)
    assert.equal(disposeEnv.service.index.vectorSync.timeouts.size, 0)
    disposeGate.resolve()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(disposeEnv.vector.upsertCalls, 0)
    const stored = await disposeEnv.store.getDocument('dispose-doc')
    const meta = JSON.parse(stored.meta_json)
    assert.equal(meta.vectorPending, true)
    assert.equal(meta.vectorIndexed, false)
  } finally {
    disposeGate.resolve()
    disposeEnv.cleanup()
  }
})

test('startup recovery schedules vectorization only for completed docs marked vectorPending', async () => {
  const env = setup({ embed: constantEmbed })
  try {
    await env.service.ingestText({
      id: 'recover-pending',
      kbId: 'kb1',
      title: 'Recover Pending',
      content: 'alpha recover pending content'
    })
    await env.service.ingestText({
      id: 'recover-plain',
      kbId: 'kb1',
      title: 'Recover Plain',
      content: 'beta recover plain content'
    })
    await env.service.rebuildIndex('kb1')
    await waitFor(
      async () => (await env.store.listDocuments('kb1')).every((doc) => JSON.parse(doc.meta_json).vectorIndexed === true),
      'initial rebuild vectorization'
    )
    const pendingDoc = await env.store.getDocument('recover-pending')
    const plainDoc = await env.store.getDocument('recover-plain')
    await env.store.updateDocument('recover-pending', {
      meta_json: JSON.stringify({ ...JSON.parse(pendingDoc.meta_json), vectorIndexed: false, vectorPending: true })
    })
    await env.store.updateDocument('recover-plain', {
      meta_json: JSON.stringify({ ...JSON.parse(plainDoc.meta_json), vectorIndexed: false })
    })
    env.vector.namespaces.delete('kb:kb1')
    env.vector.upsertCalls = 0

    const recovered = await env.service.recoverStuckProcessing()
    assert.equal(recovered, 0)
    await waitFor(
      async () => JSON.parse((await env.store.getDocument('recover-pending')).meta_json).vectorIndexed === true,
      'recovered vectorization'
    )
    const pendingMeta = JSON.parse((await env.store.getDocument('recover-pending')).meta_json)
    assert.equal(pendingMeta.vectorPending, undefined)
    const plainMeta = JSON.parse((await env.store.getDocument('recover-plain')).meta_json)
    assert.equal(plainMeta.vectorIndexed, false)
    assert.equal(env.vector.upsertCalls, 1)
    const pendingChunks = await env.store.listChunks('recover-pending')
    const expectedIds = pendingChunks.map((chunk) => vectorItemId('kb1', chunk.id)).sort()
    assert.deepEqual(env.vector.ids('kb:kb1').sort(), expectedIds)
  } finally {
    env.cleanup()
  }
})

test('rollback invalidates a cold index cached from the edit window', async () => {
  const env = setup()
  try {
    await env.service.ingestText({
      id: 'rollback-doc',
      kbId: 'kb1',
      title: 'Old Doc',
      content: '# Old\n\nalpha old content'
    })
    await env.service.rebuildIndex('kb1')
    const fresh = new KbService({
      store: env.store,
      kbs: [{ id: 'kb1', name: 'KB1', description: '' }],
      defaultKbId: 'kb1',
      embeddingModel: 'test:embed',
      embeddingDim: 3
    })
    try {
      const reached = Promise.withResolvers()
      const release = Promise.withResolvers()
      const originalReplace = env.store.replaceChunks.bind(env.store)
      const originalUpdate = env.store.updateDocument.bind(env.store)
      let pauseReplace = true
      let failUpdate = true
      env.store.replaceChunks = async (...args) => {
        const rows = await originalReplace(...args)
        if (pauseReplace) {
          pauseReplace = false
          reached.resolve()
          await release.promise
        }
        return rows
      }
      env.store.updateDocument = async (id, patch) => {
        if (failUpdate && id === 'rollback-doc' && patch.title === 'Rollback Edited') {
          failUpdate = false
          throw new Error('rollback sync failure')
        }
        return originalUpdate(id, patch)
      }
      try {
        const edit = fresh.updateDocContent({
          docId: 'rollback-doc',
          title: 'Rollback Edited',
          content: '# Edited\n\nnewerterm unique rollback content'
        })
        await reached.promise
        const cachedDuringEdit = await fresh.search({
          kbId: 'kb1',
          query: 'newerterm',
          mode: 'keyword',
          k: 5
        })
        assert.ok(cachedDuringEdit.hits.some((hit) => hit.docId === 'rollback-doc'))
        release.resolve()
        await assert.rejects(edit, /rollback sync failure/)
        assert.equal(fresh.index.bm25.indexCache.has('kb1'), false)
        const oldHits = await fresh.search({ kbId: 'kb1', query: 'alpha', mode: 'keyword', k: 5 })
        assert.ok(oldHits.hits.some((hit) => hit.docId === 'rollback-doc'))
        const newHits = await fresh.search({ kbId: 'kb1', query: 'newerterm', mode: 'keyword', k: 5 })
        assert.equal(newHits.hits.length, 0)
      } finally {
        release.resolve()
        env.store.replaceChunks = originalReplace
        env.store.updateDocument = originalUpdate
      }
    } finally {
      fresh.dispose()
    }
  } finally {
    env.cleanup()
  }
})

test('zero-chunk pending cleanup revalidates the document under the KB queue', async () => {
  const env = setup({ embed: constantEmbed })
  try {
    await env.service.ingestText({
      id: 'zero-pending',
      kbId: 'kb1',
      title: 'Zero Pending',
      content: 'seed content'
    })
    const seededChunks = await env.store.listChunks('zero-pending')
    await env.store.deleteChunksByIds(seededChunks.map((chunk) => chunk.id))
    await env.store.updateDocument('zero-pending', {
      status: 'completed',
      chunk_count: 0,
      meta_json: JSON.stringify({ vectorPending: true, vectorIndexed: false })
    })
    const originalListChunks = env.store.listChunks.bind(env.store)
    const reached = Promise.withResolvers()
    const release = Promise.withResolvers()
    let listCalls = 0
    env.store.listChunks = async (docId) => {
      listCalls += 1
      if (listCalls === 2) {
        reached.resolve()
        await release.promise
      }
      return originalListChunks(docId)
    }
    try {
      const recovered = await env.service.recoverStuckProcessing()
      assert.equal(recovered, 0)
      await reached.promise
      const live = await env.store.getDocument('zero-pending')
      await env.store.replaceChunks('kb1', 'zero-pending', [
        {
          section_title: 'New',
          heading_path: 'New',
          heading_level: 1,
          page_no: null,
          context_prefix: '[New]',
          char_count: 9,
          content: 'new chunk'
        }
      ])
      await env.store.updateDocument('zero-pending', {
        chunk_count: 1,
        meta_json: JSON.stringify({ ...JSON.parse(live.meta_json), vectorPending: true, vectorIndexed: false })
      })
      release.resolve()
      await waitFor(() => env.service.index.vectorSync.states.size === 0, 'zero-chunk recheck completion')
      const after = await env.store.getDocument('zero-pending')
      const afterMeta = JSON.parse(after.meta_json)
      assert.equal(afterMeta.vectorPending, true)
      assert.equal(afterMeta.vectorIndexed, false)
      assert.equal(env.vector.upsertCalls, 0)
    } finally {
      release.resolve()
      env.store.listChunks = originalListChunks
    }
  } finally {
    env.cleanup()
  }
})

test('rebuildVectors re-embeds stored chunks without reparsing or changing chunks', async () => {
  const env = setup({ embed: constantEmbed })
  try {
    await env.service.ingestText({
      id: 'doc-a',
      kbId: 'kb1',
      title: 'Doc A',
      content: '# Alpha\n\nalpha apples and beta bananas content.'
    })
    await env.service.ingestText({
      id: 'doc-b',
      kbId: 'kb1',
      title: 'Doc B',
      content: '# Beta\n\ngamma delta epsilon content.'
    })
    await env.service.ingestText({
      id: 'doc-empty',
      kbId: 'kb1',
      title: 'Doc Empty',
      content: 'temporary content that will lose its chunks'
    })
    await env.service.rebuildIndex('kb1')

    env.vector.ns('kb:kb1').set('kb:kb1:stale', { embedding: [1, 0, 0], payload: { docId: 'ghost' } })
    await env.store.replaceChunks('kb1', 'doc-empty', [])
    await env.store.updateDocument('doc-empty', {
      meta_json: JSON.stringify({ vectorPending: true, vectorIndexed: true })
    })
    const emptyUpdatedAt = (await env.store.getDocument('doc-empty')).updated_at

    let parserCalls = 0
    const originalParser = env.service.rt.parser
    env.service.rt.parser = async (job) => {
      parserCalls += 1
      return originalParser(job)
    }

    const beforeA = await env.store.getDocument('doc-a')
    const beforeB = await env.store.getDocument('doc-b')
    const chunksA = await env.store.listChunks('doc-a')
    const chunksB = await env.store.listChunks('doc-b')
    assert.ok(chunksA.length > 0 && chunksB.length > 0)
    const chunksASnapshot = JSON.stringify(chunksA)
    const chunksBSnapshot = JSON.stringify(chunksB)
    const contentFields = (doc) => ({
      title: doc.title,
      file_name: doc.file_name,
      content_sha256: doc.content_sha256,
      storage_id: doc.storage_id,
      byte_size: doc.byte_size,
      status: doc.status,
      chunk_count: doc.chunk_count,
      char_count: doc.char_count,
      toc_json: doc.toc_json,
      doc_date: doc.doc_date,
      effective_from: doc.effective_from,
      effective_until: doc.effective_until
    })
    const fieldsASnapshot = JSON.stringify(contentFields(beforeA))
    const fieldsBSnapshot = JSON.stringify(contentFields(beforeB))
    const blobA = join(env.dir, 'blobs', beforeA.storage_id)
    const blobB = join(env.dir, 'blobs', beforeB.storage_id)

    env.vector.clearCalls = 0
    const result = await env.service.rebuildVectors('kb1')

    assert.deepEqual(result, { processed: 2, failed: 0, chunks: chunksA.length + chunksB.length })
    assert.equal(parserCalls, 0)
    assert.equal(env.vector.clearCalls, 1)
    assert.equal(JSON.stringify(await env.store.listChunks('doc-a')), chunksASnapshot)
    assert.equal(JSON.stringify(await env.store.listChunks('doc-b')), chunksBSnapshot)
    assert.equal(JSON.stringify(contentFields(await env.store.getDocument('doc-a'))), fieldsASnapshot)
    assert.equal(JSON.stringify(contentFields(await env.store.getDocument('doc-b'))), fieldsBSnapshot)
    assert.equal((await env.store.getDocument('doc-a')).updated_at, beforeA.updated_at)
    assert.equal((await env.store.getDocument('doc-b')).updated_at, beforeB.updated_at)
    assert.equal(existsSync(blobA), true)
    assert.equal(existsSync(blobB), true)

    const expectedIds = [...chunksA, ...chunksB].map((chunk) => `kb:kb1:${chunk.id}`).sort()
    assert.deepEqual(env.vector.ids('kb:kb1').sort(), expectedIds)
    for (const id of ['doc-a', 'doc-b']) {
      const meta = JSON.parse((await env.store.getDocument(id)).meta_json)
      assert.equal(meta.vectorIndexed, true)
      assert.equal('vectorPending' in meta, false)
    }
    const emptyAfter = await env.store.getDocument('doc-empty')
    const emptyMeta = JSON.parse(emptyAfter.meta_json)
    assert.equal(emptyMeta.vectorIndexed, false)
    assert.equal('vectorPending' in emptyMeta, false)
    assert.equal(emptyAfter.updated_at, emptyUpdatedAt)
  } finally {
    env.cleanup()
  }
})

test('rebuildVectors batches embedding calls for documents with more than thirty-two chunks', async () => {
  const batches = []
  const embed = async (texts) => {
    batches.push(texts.length)
    return texts.map(() => [1, 0, 0])
  }
  const env = setup({ embed })
  try {
    const sections = []
    for (let index = 0; index < 35; index += 1) {
      sections.push(`## Section ${index}\n\n${'topic'.padEnd(60, 'x')} paragraph number ${index} content.`)
    }
    await env.service.ingestText({
      id: 'big-doc',
      kbId: 'kb1',
      title: 'Big Doc',
      content: sections.join('\n\n')
    })
    await env.service.rebuildIndex('kb1')
    const chunks = await env.store.listChunks('big-doc')
    assert.equal(chunks.length, 35)
    const initialUpserts = env.vector.upsertCalls
    batches.length = 0
    env.vector.clearCalls = 0

    const result = await env.service.rebuildVectors('kb1')

    assert.deepEqual(result, { processed: 1, failed: 0, chunks: 35 })
    assert.equal(env.vector.clearCalls, 1)
    assert.deepEqual([...batches].sort((a, b) => b - a), [32, 3])
    assert.ok(batches.every((size) => size >= 1 && size <= 32))
    assert.equal(batches.reduce((sum, size) => sum + size, 0), 35)
    assert.equal(env.vector.upsertCalls, initialUpserts + batches.length)
    assert.equal(env.vector.ids('kb:kb1').length, 35)
    assert.deepEqual(
      env.vector.ids('kb:kb1').sort(),
      chunks.map((chunk) => `kb:kb1:${chunk.id}`).sort()
    )
  } finally {
    env.cleanup()
  }
})

test('rebuildVectors vectorizes documents whose blob storage is missing', async () => {
  const env = setup({ embed: constantEmbed })
  try {
    await env.service.ingestText({
      id: 'blobless',
      kbId: 'kb1',
      title: 'Blobless',
      content: '# Lost\n\nstored chunk content remains available.'
    })
    await env.service.rebuildIndex('kb1')
    const chunks = await env.store.listChunks('blobless')
    assert.ok(chunks.length > 0)
    await env.store.updateDocument('blobless', {
      storage_id: '',
      meta_json: JSON.stringify({ vectorIndexed: false, vectorPending: true })
    })

    let parserCalls = 0
    env.service.parser = async () => {
      parserCalls += 1
      throw new Error('parser must not run')
    }
    env.vector.clearCalls = 0

    const result = await env.service.rebuildVectors('kb1')

    assert.deepEqual(result, { processed: 1, failed: 0, chunks: chunks.length })
    assert.equal(parserCalls, 0)
    assert.equal(env.vector.clearCalls, 1)
    assert.deepEqual(
      env.vector.ids('kb:kb1').sort(),
      chunks.map((chunk) => `kb:kb1:${chunk.id}`).sort()
    )
    const doc = await env.store.getDocument('blobless')
    const meta = JSON.parse(doc.meta_json)
    assert.equal(doc.storage_id, '')
    assert.equal(meta.vectorIndexed, true)
    assert.equal('vectorPending' in meta, false)
    assert.deepEqual(await env.store.listChunks('blobless'), chunks)
  } finally {
    env.cleanup()
  }
})

test('rebuildVectors records per-document failures and continues with remaining documents', async () => {
  const warnings = []
  const embedCalls = []
  const embed = async (texts) => {
    embedCalls.push(texts.length)
    if (texts.some((text) => text.includes('FAIL_TOKEN'))) throw new Error('embed exploded')
    return texts.map(() => [1, 0, 0])
  }
  const env = setup({
    embed,
    logger: {
      warn(message) {
        warnings.push(message)
      }
    }
  })
  try {
    await env.service.ingestText({
      id: 'bad-doc',
      kbId: 'kb1',
      title: 'Bad',
      content: 'FAIL_TOKEN content that cannot embed.'
    })
    await env.service.ingestText({
      id: 'good-doc',
      kbId: 'kb1',
      title: 'Good',
      content: 'healthy content that embeds fine.'
    })
    await env.service.rebuildIndex('kb1')
    const badChunks = await env.store.listChunks('bad-doc')
    const goodChunks = await env.store.listChunks('good-doc')
    assert.equal(badChunks.length, 1)
    assert.ok(goodChunks.length > 0)

    // Touch bad-doc last so rebuilt ordering visits (and fails) it before good-doc.
    const currentBad = await env.store.getDocument('bad-doc')
    const touchedBad = await env.store.updateDocument('bad-doc', {
      meta_json: JSON.stringify({ ...JSON.parse(currentBad.meta_json), vectorIndexed: true, vectorPending: true })
    })
    const badUpdatedAt = touchedBad.updated_at
    const goodBefore = await env.store.getDocument('good-doc')
    const goodUpdatedAt = goodBefore.updated_at
    embedCalls.length = 0
    warnings.length = 0

    const result = await env.service.rebuildVectors('kb1')

    assert.deepEqual(result, { processed: 1, failed: 1, chunks: goodChunks.length })
    // One cross-doc batch attempt fails, then bad-doc and good-doc are retried in isolation.
    assert.equal(embedCalls.length, 3)
    assert.equal(embedCalls[0], badChunks.length + goodChunks.length)
    assert.deepEqual(embedCalls.slice(1).sort((a, b) => a - b), [badChunks.length, goodChunks.length].sort((a, b) => a - b))
    assert.ok(warnings.some((message) => message.includes('bad-doc')))
    const badAfter = await env.store.getDocument('bad-doc')
    const badMeta = JSON.parse(badAfter.meta_json)
    assert.equal(badMeta.vectorIndexed, false)
    assert.equal('vectorPending' in badMeta, false)
    assert.equal(badAfter.updated_at, badUpdatedAt)
    const goodAfter = await env.store.getDocument('good-doc')
    const goodMeta = JSON.parse(goodAfter.meta_json)
    assert.equal(goodMeta.vectorIndexed, true)
    assert.equal('vectorPending' in goodMeta, false)
    assert.equal(goodAfter.updated_at, goodUpdatedAt)
    assert.deepEqual(
      env.vector.ids('kb:kb1').sort(),
      goodChunks.map((chunk) => `kb:kb1:${chunk.id}`).sort()
    )
  } finally {
    env.cleanup()
  }
})

test('rebuildIndex preserves completed chunks and re-embeds them while still parsing pending docs', async () => {
  const env = setup({ embed: constantEmbed })
  try {
    await env.service.ingestText({
      id: 'migrated-doc',
      kbId: 'kb1',
      title: 'Migrated',
      fileName: 'migrated.md',
      content: '# Migrated\n\nmigrated chunk content preserved as-is.'
    })
    await env.service.rebuildIndex('kb1')
    const migratedBefore = await env.store.getDocument('migrated-doc')
    const migratedChunks = await env.store.listChunks('migrated-doc')
    assert.equal(migratedBefore.status, 'completed')
    assert.ok(migratedChunks.length > 0)
    const migratedChunksSnapshot = JSON.stringify(migratedChunks)
    env.vector.ns('kb:kb1').set('kb:kb1:stale', { embedding: [1, 0, 0], payload: { docId: 'ghost' } })

    await env.service.ingestText({
      id: 'pending-doc',
      kbId: 'kb1',
      title: 'Pending',
      fileName: 'pending.md',
      content: '# Pending\n\npending content parsed on rebuild.'
    })
    // Simulate a pre-upgrade row left pending without chunks; ingest now completes immediately.
    env.service.index.vectorSync.cancelDoc('kb1', 'pending-doc')
    const ingestedPending = await env.store.getDocument('pending-doc')
    const ingestedPendingChunks = await env.store.listChunks('pending-doc')
    await env.store.deleteChunksByIds(ingestedPendingChunks.map((chunk) => chunk.id))
    await env.store.updateDocument('pending-doc', {
      status: 'pending',
      chunk_count: 0,
      meta_json: JSON.stringify({
        ...JSON.parse(ingestedPending.meta_json),
        vectorIndexed: false,
        vectorPending: false
      })
    })
    const pendingBefore = await env.store.getDocument('pending-doc')
    assert.equal(pendingBefore.status, 'pending')
    assert.equal((await env.store.listChunks('pending-doc')).length, 0)

    const parsedJobNames = []
    const originalParser = env.service.rt.parser
    env.service.rt.parser = async (job) => {
      parsedJobNames.push(job.fileName)
      if (job.fileName === migratedBefore.file_name) throw new Error('completed document must not be reparsed')
      return originalParser(job)
    }
    env.vector.clearCalls = 0

    const result = await env.service.rebuildIndex('kb1')

    assert.deepEqual(result, { processed: 2 })
    assert.equal(env.vector.clearCalls, 1)
    assert.deepEqual(parsedJobNames, [pendingBefore.file_name])
    assert.equal(JSON.stringify(await env.store.listChunks('migrated-doc')), migratedChunksSnapshot)
    const migratedAfter = await env.store.getDocument('migrated-doc')
    assert.equal(migratedAfter.status, 'completed')
    assert.equal(migratedAfter.title, migratedBefore.title)
    assert.equal(migratedAfter.storage_id, migratedBefore.storage_id)
    assert.equal(migratedAfter.updated_at, migratedBefore.updated_at)
    assert.equal(migratedAfter.content_sha256, migratedBefore.content_sha256)
    assert.equal(migratedAfter.chunk_count, migratedBefore.chunk_count)

    const pendingAfter = await env.store.getDocument('pending-doc')
    assert.equal(pendingAfter.status, 'completed')
    const pendingChunks = await env.store.listChunks('pending-doc')
    assert.ok(pendingChunks.length > 0)
    assert.deepEqual(
      env.vector.ids('kb:kb1').sort(),
      [...migratedChunks, ...pendingChunks].map((chunk) => `kb:kb1:${chunk.id}`).sort()
    )
    for (const id of ['migrated-doc', 'pending-doc']) {
      const meta = JSON.parse((await env.store.getDocument(id)).meta_json)
      assert.equal(meta.vectorIndexed, true)
      assert.equal('vectorPending' in meta, false)
    }
  } finally {
    env.cleanup()
  }
})

test('rebuildVectors supersedes in-flight vector sync without losing current vectors', async () => {
  const warnings = []
  const env = setup({
    embed: constantEmbed,
    logger: {
      warn(message) {
        warnings.push(message)
      }
    }
  })
  let gate
  try {
    await env.service.ingestText({
      id: 'race-doc',
      kbId: 'kb1',
      title: 'Race',
      content: '# Old\n\nold race content'
    })
    await env.service.rebuildIndex('kb1')
    gate = gateNextUpsert(env.vector)
    gate.arm()
    const edited = await env.service.updateDocContent({
      docId: 'race-doc',
      title: 'Race Edited',
      content: '# Fresh\n\nfresh race content after edit'
    })
    assert.equal(edited.status, 'completed')
    await gate.started
    env.vector.clearCalls = 0

    const result = await env.service.rebuildVectors('kb1')

    const chunks = await env.store.listChunks('race-doc')
    assert.ok(chunks.length > 0)
    assert.deepEqual(result, { processed: 1, failed: 0, chunks: chunks.length })
    assert.equal(env.vector.clearCalls, 1)
    const removeCallsAfterRebuild = env.vector.removeCalls
    gate.release()
    await waitFor(() => env.service.index.vectorSync.states.size === 0, 'stale vector sync completion')
    assert.equal(env.vector.removeCalls, removeCallsAfterRebuild)
    assert.deepEqual(
      env.vector.ids('kb:kb1').sort(),
      chunks.map((chunk) => vectorItemId('kb1', chunk.id)).sort()
    )
    const meta = JSON.parse((await env.store.getDocument('race-doc')).meta_json)
    assert.equal(meta.vectorIndexed, true)
    assert.equal('vectorPending' in meta, false)
    assert.equal(warnings.filter((message) => message.includes('vector cleanup')).length, 0)
  } finally {
    gate?.release()
    env.cleanup()
  }
})

test('rebuildIndex supersedes in-flight vector sync without losing current vectors', async () => {
  const warnings = []
  const env = setup({
    embed: constantEmbed,
    logger: {
      warn(message) {
        warnings.push(message)
      }
    }
  })
  let gate
  try {
    await env.service.ingestText({
      id: 'race-index-doc',
      kbId: 'kb1',
      title: 'Race Index',
      content: '# Old\n\nold index race content'
    })
    await env.service.rebuildIndex('kb1')
    gate = gateNextUpsert(env.vector)
    gate.arm()
    const edited = await env.service.updateDocContent({
      docId: 'race-index-doc',
      title: 'Race Index Edited',
      content: '# Fresh\n\nfresh index race content after edit'
    })
    assert.equal(edited.status, 'completed')
    await gate.started
    env.vector.clearCalls = 0

    const result = await env.service.rebuildIndex('kb1')

    assert.deepEqual(result, { processed: 1 })
    const chunks = await env.store.listChunks('race-index-doc')
    assert.ok(chunks.length > 0)
    assert.equal(env.vector.clearCalls, 1)
    const removeCallsAfterRebuild = env.vector.removeCalls
    gate.release()
    await waitFor(() => env.service.index.vectorSync.states.size === 0, 'stale vector sync completion')
    assert.equal(env.vector.removeCalls, removeCallsAfterRebuild)
    assert.deepEqual(
      env.vector.ids('kb:kb1').sort(),
      chunks.map((chunk) => vectorItemId('kb1', chunk.id)).sort()
    )
    const meta = JSON.parse((await env.store.getDocument('race-index-doc')).meta_json)
    assert.equal(meta.vectorIndexed, true)
    assert.equal('vectorPending' in meta, false)
    assert.equal(warnings.filter((message) => message.includes('vector cleanup')).length, 0)
  } finally {
    gate?.release()
    env.cleanup()
  }
})

test('rebuildVectors splits embedding batches by the 32,000 character cap', async () => {
  const batches = []
  const embed = async (texts) => {
    batches.push({
      count: texts.length,
      chars: texts.reduce((sum, text) => sum + text.length, 0),
      maxLength: Math.max(...texts.map((text) => text.length))
    })
    return texts.map(() => [1, 0, 0])
  }
  const env = setup({ embed })
  try {
    await env.service.ingestText({
      id: 'long-doc',
      kbId: 'kb1',
      title: 'Long Doc',
      content: 'seed content'
    })
    await env.service.rebuildIndex('kb1')
    const drafts = Array.from({ length: 13 }, (_, index) => ({
      section_title: `Part ${index}`,
      heading_path: `Part ${index}`,
      heading_level: 1,
      page_no: null,
      context_prefix: `[Long Doc | Part ${index}]`,
      char_count: 4000,
      content: `${String(index).padStart(4, '0')}${'y'.repeat(3996)}`
    }))
    const rows = await env.store.replaceChunks('kb1', 'long-doc', drafts)
    await env.store.updateDocument('long-doc', {
      chunk_count: rows.length,
      status: 'completed',
      error_message: null,
      meta_json: JSON.stringify({ vectorIndexed: false, vectorPending: true })
    })
    batches.length = 0
    env.vector.clearCalls = 0

    const result = await env.service.rebuildVectors('kb1')

    assert.deepEqual(result, { processed: 1, failed: 0, chunks: 13 })
    assert.deepEqual(batches.map((batch) => batch.count).sort((a, b) => b - a), [8, 5])
    assert.ok(batches.every((batch) => batch.chars <= 32_000))
    assert.ok(batches.every((batch) => batch.maxLength <= 4000))
    assert.deepEqual(
      env.vector.ids('kb:kb1').sort(),
      rows.map((row) => vectorItemId('kb1', row.id)).sort()
    )
  } finally {
    env.cleanup()
  }
})

test('rebuildIndex clears stale vectorIndexed flags before early-exit document failures', async () => {
  const env = setup({ embed: constantEmbed })
  try {
    await env.service.ingestText({
      id: 'missing-blob',
      kbId: 'kb1',
      title: 'Missing Blob',
      content: '# Missing\n\nexisting chunks with stale vector flags.'
    })
    await env.service.rebuildIndex('kb1')
    const before = await env.store.getDocument('missing-blob')
    const chunks = await env.store.listChunks('missing-blob')
    assert.ok(chunks.length > 0)
    assert.equal(JSON.parse(before.meta_json).vectorIndexed, true)
    const statsBefore = await env.service.getKbStats('kb1')
    assert.ok(statsBefore.vectorCount > 0)

    await env.store.updateDocument('missing-blob', {
      status: 'pending',
      storage_id: '',
      meta_json: JSON.stringify({ ...JSON.parse(before.meta_json), vectorIndexed: true })
    })
    env.vector.clearCalls = 0

    const result = await env.service.rebuildIndex('kb1')

    assert.deepEqual(result, { processed: 1 })
    assert.equal(env.vector.clearCalls, 1)
    const after = await env.store.getDocument('missing-blob')
    assert.equal(after.status, 'failed')
    assert.equal(JSON.parse(after.meta_json).vectorIndexed, false)
    const statsAfter = await env.service.getKbStats('kb1')
    assert.equal(statsAfter.vectorCount, 0)
    assert.equal(env.vector.ids('kb:kb1').length, 0)
  } finally {
    env.cleanup()
  }

  const noVector = setup({ vector: undefined })
  try {
    await noVector.service.ingestText({
      id: 'missing-blob-no-vector',
      kbId: 'kb1',
      title: 'Missing Blob No Vector',
      content: '# Missing\n\nchunks without a vector backend.'
    })
    await noVector.service.rebuildIndex('kb1')
    const seeded = await noVector.store.getDocument('missing-blob-no-vector')
    const seededChunks = await noVector.store.listChunks('missing-blob-no-vector')
    assert.ok(seededChunks.length > 0)
    assert.equal(seeded.status, 'completed')
    await noVector.store.updateDocument('missing-blob-no-vector', {
      status: 'pending',
      storage_id: '',
      meta_json: JSON.stringify({ ...JSON.parse(seeded.meta_json), vectorIndexed: true })
    })
    const noVectorStatsBefore = await noVector.service.getKbStats('kb1')
    assert.ok(noVectorStatsBefore.vectorCount > 0)

    const noVectorResult = await noVector.service.rebuildIndex('kb1')

    assert.deepEqual(noVectorResult, { processed: 1 })
    const noVectorAfter = await noVector.store.getDocument('missing-blob-no-vector')
    assert.equal(noVectorAfter.status, 'failed')
    assert.equal(JSON.parse(noVectorAfter.meta_json).vectorIndexed, false)
    const noVectorStatsAfter = await noVector.service.getKbStats('kb1')
    assert.equal(noVectorStatsAfter.vectorCount, 0)
  } finally {
    noVector.cleanup()
  }
})

test('stale vector sync cleanup is serialized with a concurrent rebuild', async () => {
  const warnings = []
  let blockEmbed = false
  const embedStarted = deferred()
  const embedRelease = deferred()
  const embed = async (texts) => {
    if (blockEmbed) {
      blockEmbed = false
      embedStarted.resolve()
      await embedRelease.promise
    }
    return texts.map(() => [1, 0, 0])
  }
  const env = setup({
    embed,
    logger: {
      warn(message) {
        warnings.push(message)
      }
    }
  })
  let upsertGate
  const removeStarted = deferred()
  const removeRelease = deferred()
  try {
    await env.service.ingestText({
      id: 'atomic-doc',
      kbId: 'kb1',
      title: 'Atomic',
      content: '# Old\n\nold atomic content'
    })
    await env.service.rebuildIndex('kb1')

    upsertGate = gateNextUpsert(env.vector)
    upsertGate.arm()
    const edited = await env.service.updateDocContent({
      docId: 'atomic-doc',
      title: 'Atomic Edited',
      content: '# Fresh\n\nfresh atomic content after edit'
    })
    assert.equal(edited.status, 'completed')
    await upsertGate.started

    let blockRemove = false
    let removeGateHit = false
    const originalRemove = env.vector.remove.bind(env.vector)
    env.vector.remove = async (ns, ids) => {
      if (blockRemove) {
        blockRemove = false
        removeGateHit = true
        removeStarted.resolve()
        await removeRelease.promise
      }
      return originalRemove(ns, ids)
    }
    const cleanupQueued = deferred()
    let watchEnqueue = false
    const originalEnqueue = env.service.rt.enqueue.bind(env.service.rt)
    env.service.rt.enqueue = (key, task) => {
      if (watchEnqueue && key === 'kb:kb1') {
        watchEnqueue = false
        cleanupQueued.resolve()
      }
      return originalEnqueue(key, task)
    }

    blockEmbed = true
    env.vector.clearCalls = 0
    const rebuildPromise = env.service.rebuildVectors('kb1')
    await embedStarted.promise
    assert.equal(env.vector.clearCalls, 1)

    blockRemove = true
    watchEnqueue = true
    upsertGate.release()
    await Promise.race([cleanupQueued.promise, removeStarted.promise])

    embedRelease.resolve()
    const result = await rebuildPromise
    removeRelease.resolve()
    await waitFor(() => env.service.index.vectorSync.states.size === 0, 'atomic cleanup completion')

    const chunks = await env.store.listChunks('atomic-doc')
    assert.ok(chunks.length > 0)
    assert.deepEqual(result, { processed: 1, failed: 0, chunks: chunks.length })
    assert.equal(removeGateHit, false)
    assert.deepEqual(
      env.vector.ids('kb:kb1').sort(),
      chunks.map((chunk) => vectorItemId('kb1', chunk.id)).sort()
    )
    const meta = JSON.parse((await env.store.getDocument('atomic-doc')).meta_json)
    assert.equal(meta.vectorIndexed, true)
    assert.equal('vectorPending' in meta, false)
    assert.equal(warnings.filter((message) => message.includes('vector cleanup')).length, 0)
  } finally {
    upsertGate?.release()
    embedRelease.resolve()
    removeRelease.resolve()
    env.cleanup()
  }
})

test('vector meta commit failure removes just-upserted vectors', async () => {
  const warnings = []
  const env = setup({
    embed: constantEmbed,
    logger: {
      warn(message) {
        warnings.push(message)
      }
    }
  })
  try {
    await env.service.ingestText({
      id: 'meta-fail',
      kbId: 'kb1',
      title: 'Meta Fail',
      content: '# Old\n\nalpha meta old content'
    })
    await env.service.rebuildIndex('kb1')
    assert.ok(env.vector.ids('kb:kb1').length > 0)
    const originalUpdate = env.store.updateDocument.bind(env.store)
    env.store.updateDocument = async (id, patch) => {
      if (Object.keys(patch).length === 1 && typeof patch.meta_json === 'string') {
        const parsed = JSON.parse(patch.meta_json)
        if (parsed.vectorIndexed === true) throw new Error('meta commit failed')
      }
      return originalUpdate(id, patch)
    }
    try {
      await env.service.updateDocContent({
        docId: 'meta-fail',
        title: 'Meta Fail',
        content: '# New\n\nzeta meta failure content'
      })
      await waitFor(
        () => warnings.some((message) => message.includes('failed to persist vector index state')),
        'meta commit failure warning'
      )
      await waitFor(() => env.service.index.vectorSync.states.size === 0, 'meta failure cleanup')
      assert.deepEqual(env.vector.ids('kb:kb1'), [])
      const stored = await env.store.getDocument('meta-fail')
      const meta = JSON.parse(stored.meta_json)
      assert.equal(meta.vectorPending, true)
      assert.equal(meta.vectorIndexed, false)
    } finally {
      env.store.updateDocument = originalUpdate
    }
  } finally {
    env.cleanup()
  }
})

test('1-doc KB ingest completes immediately and is probe/searchable with zero embed calls', async () => {
  let embedCalls = 0
  const env = setup({
    embed: async (texts) => {
      embedCalls += 1
      return texts.map(() => [1, 0, 0])
    }
  })
  try {
    const defaultsView = await env.service.getSettings()
    assert.deepEqual(defaultsView.settings, KB_SETTINGS_DEFAULTS)
    assert.deepEqual(defaultsView.defaults, KB_SETTINGS_DEFAULTS)

    const ingested = await env.service.ingestText({
      id: 'one-doc',
      kbId: 'kb1',
      title: 'One Doc',
      content: '# One\n\nalpha beta quantum observations'
    })
    assert.equal(ingested.doc.status, 'completed')
    assert.equal(ingested.duplicate, false)
    assert.equal(ingested.indexed, true)
    assert.ok(ingested.doc.chunkCount >= 1)
    assert.equal(embedCalls, 0)
    const row = await env.store.getDocument('one-doc')
    const meta = JSON.parse(row.meta_json)
    assert.equal(meta.vectorIndexed, false)
    assert.equal(Object.hasOwn(meta, 'vectorPending'), false)

    const probed = await env.service.probe('kb1', 'alpha beta')
    assert.equal(probed.matched, true)
    assert.equal(probed.state, 'ready')
    assert.ok(probed.score > 0)
    assert.ok(probed.matchedTerms >= 2)
    assert.equal(embedCalls, 0)

    const searched = await env.service.search({ kbId: 'kb1', query: 'alpha beta', k: 5 })
    assert.equal(searched.mode, 'keyword')
    assert.equal(searched.degraded, false)
    assert.equal(searched.reason, undefined)
    assert.ok(searched.hits.length > 0)
    assert.equal(embedCalls, 0)
  } finally {
    env.cleanup()
  }
})

test('settings validation, only-changed persistence, refresh across instances and missing table fallback', async () => {
  const env = setup({ embed: constantEmbed })
  try {
    const initial = await env.service.getSettings()
    assert.deepEqual(initial.settings, KB_SETTINGS_DEFAULTS)

    for (const bad of [
      null,
      [],
      { unknownKey: 1 },
      { vectorAutoEnabled: 'yes' },
      { vectorDocsThreshold: -1 },
      { vectorDocsThreshold: 1.5 },
      { vectorCharsThreshold: -5 },
      { pdfVisionMaxPages: 0 },
      { pdfVisionMaxPages: 201 },
      { audioMaxMb: 0 },
      { audioMaxMb: 501 },
      { visionModel: 'x'.repeat(201) },
      { listenModel: 42 }
    ]) {
      await assert.rejects(env.service.updateSettings(bad))
    }

    const updated = await env.service.updateSettings({
      vectorDocsThreshold: 1,
      visionModel: '  custom:vision  ',
      listenModel: ''
    })
    assert.equal(updated.settings.vectorDocsThreshold, 1)
    assert.equal(updated.settings.visionModel, 'custom:vision')
    assert.equal(updated.settings.listenModel, '@listen')
    assert.deepEqual(updated.defaults, KB_SETTINGS_DEFAULTS)
    const rows = env.db.rows('kb_settings')
    assert.deepEqual(rows.map((row) => row.key).sort(), ['vectorDocsThreshold', 'visionModel'])
    assert.equal(JSON.parse(rows.find((row) => row.key === 'visionModel').value_json), 'custom:vision')

    const repeat = await env.service.updateSettings({ vectorDocsThreshold: 1 })
    assert.equal(repeat.settings.vectorDocsThreshold, 1)
    assert.equal(env.db.rows('kb_settings').length, 2)

    const fresh = new KbService({
      store: env.store,
      vector: env.vector,
      kbs: [{ id: 'kb1', name: 'KB1', description: '' }],
      defaultKbId: 'kb1',
      embeddingModel: 'test:embed',
      embeddingDim: 3,
      embed: constantEmbed,
      settings: { vectorDocsThreshold: 99, visionModel: 'default:vision' }
    })
    try {
      const freshView = await fresh.getSettings()
      assert.equal(freshView.settings.vectorDocsThreshold, 1)
      assert.equal(freshView.settings.visionModel, 'custom:vision')
      assert.equal(freshView.defaults.vectorDocsThreshold, 99)
      assert.equal(freshView.defaults.visionModel, 'default:vision')
    } finally {
      fresh.dispose()
    }

    await env.db.upsert('kb_settings', [
      { key: 'vectorDocsThreshold', value_json: '"not-a-number"', updated_at: 2 }
    ])
    const fallback = new KbService({
      store: env.store,
      vector: env.vector,
      kbs: [{ id: 'kb1', name: 'KB1', description: '' }],
      defaultKbId: 'kb1',
      embeddingModel: 'test:embed',
      embeddingDim: 3,
      settings: { vectorDocsThreshold: 77 }
    })
    try {
      const view = await fallback.getSettings()
      assert.equal(view.settings.vectorDocsThreshold, 77)
      assert.equal(view.settings.visionModel, 'custom:vision')
    } finally {
      fallback.dispose()
    }
  } finally {
    env.cleanup()
  }

  const brokenDb = new MemoryDb()
  const originalGet = brokenDb.get.bind(brokenDb)
  brokenDb.get = async (name, query) => {
    if (name === 'kb_settings') throw new Error('kb_settings table unavailable')
    return originalGet(name, query)
  }
  const noTable = setup({ db: brokenDb })
  try {
    const view = await noTable.service.getSettings()
    assert.deepEqual(view.settings, KB_SETTINGS_DEFAULTS)
    const patched = await noTable.service.updateSettings({ vectorDocsThreshold: 3 })
    assert.equal(patched.settings.vectorDocsThreshold, 3)
    const again = await noTable.service.getSettings()
    assert.equal(again.settings.vectorDocsThreshold, 3)
  } finally {
    noTable.cleanup()
  }
})

test('lowering vector thresholds triggers non-blocking background backfill and disabling auto stops new vectors', async () => {
  let embedCalls = 0
  let gated = false
  const gateStarted = Promise.withResolvers()
  const gate = deferred()
  const env = setup({
    embed: async (texts) => {
      embedCalls += 1
      if (gated) {
        gateStarted.resolve()
        await gate.promise
      }
      return texts.map(() => [1, 0, 0])
    }
  })
  try {
    await env.service.ingestText({
      id: 'settings-doc',
      kbId: 'kb1',
      title: 'Settings Doc',
      content: '# Settings\n\nalpha beta backfill content'
    })
    assert.equal(embedCalls, 0)

    gated = true
    let timer
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('updateSettings blocked on background backfill')), 300)
      timer.unref()
    })
    const updated = await Promise.race([
      env.service.updateSettings({ vectorDocsThreshold: 1 }),
      timeout
    ])
    clearTimeout(timer)
    assert.equal(updated.settings.vectorDocsThreshold, 1)
    await gateStarted.promise
    assert.equal(embedCalls, 1)
    gate.resolve()
    gated = false
    await waitFor(
      async () => JSON.parse((await env.store.getDocument('settings-doc')).meta_json).vectorIndexed === true,
      'settings-triggered backfill'
    )
    assert.ok(env.vector.ids('kb:kb1').length > 0)

    const hybrid = await env.service.search({ kbId: 'kb1', query: 'alpha beta', k: 5 })
    assert.equal(hybrid.mode, 'hybrid')
    assert.equal(hybrid.degraded, false)
    assert.ok(hybrid.hits.length > 0)

    await env.service.updateSettings({ vectorAutoEnabled: false })
    const stillHybrid = await env.service.search({ kbId: 'kb1', query: 'alpha beta', k: 5 })
    assert.equal(stillHybrid.mode, 'hybrid')
    const beforeEditCalls = embedCalls

    const edited = await env.service.updateDocContent({
      docId: 'settings-doc',
      title: 'Settings Edited',
      content: '# Settings\n\ngamma delta edited content'
    })
    assert.equal(edited.status, 'completed')
    const editedMeta = JSON.parse((await env.store.getDocument('settings-doc')).meta_json)
    assert.equal(editedMeta.vectorIndexed, false)
    assert.equal(Object.hasOwn(editedMeta, 'vectorPending'), false)
    await waitFor(() => env.service.index.vectorSync.states.size === 0, 'disabled auto cleanup')
    assert.equal(embedCalls, beforeEditCalls)
    assert.deepEqual(env.vector.ids('kb:kb1'), [])

    const keyword = await env.service.search({ kbId: 'kb1', query: 'gamma delta', k: 5 })
    assert.equal(keyword.mode, 'keyword')
    assert.equal(keyword.degraded, false)
    assert.ok(keyword.hits.length > 0)
  } finally {
    gate.resolve()
    env.cleanup()
  }
})

test('crossing the default 50-doc threshold backfills previously unvectorized docs', async () => {
  let embedCalls = 0
  const env = setup({
    embed: async (texts) => {
      embedCalls += 1
      return texts.map(() => [1, 0, 0])
    }
  })
  try {
    for (let index = 0; index < 49; index += 1) {
      const result = await env.service.ingestText({
        id: `cross-${index}`,
        kbId: 'kb1',
        title: `Cross ${index}`,
        content: `# Cross ${index}\n\nunique alpha content ${index}`
      })
      assert.equal(result.doc.status, 'completed')
    }
    assert.equal(embedCalls, 0)
    await env.service.ingestText({
      id: 'cross-49',
      kbId: 'kb1',
      title: 'Cross 49',
      content: '# Cross 49\n\nunique alpha content 49'
    })
    await waitFor(
      async () =>
        (await env.store.listDocuments('kb1')).every(
          (doc) => JSON.parse(doc.meta_json).vectorIndexed === true
        ),
      'threshold crossing backfill',
      5000
    )
    assert.ok(embedCalls > 0)
    const docs = await env.store.listDocuments('kb1')
    assert.equal(docs.length, 50)
    const totalChunks = docs.reduce((sum, doc) => sum + doc.chunk_count, 0)
    assert.equal(env.vector.ids('kb:kb1').length, totalChunks)
    const searched = await env.service.search({ kbId: 'kb1', query: 'alpha content', k: 5 })
    assert.equal(searched.mode, 'hybrid')
    assert.equal(searched.degraded, false)
    assert.ok(searched.hits.length > 0)
  } finally {
    env.cleanup()
  }
})

test('probe low-signal, gibberish and cross-KB probe warming/ready states', async () => {
  const env = setup({
    kbs: [
      { id: 'kb1', name: 'KB One', description: '' },
      { id: 'kb2', name: 'KB Two', description: '' }
    ]
  })
  try {
    await env.service.ingestText({
      id: 'probe-a',
      kbId: 'kb1',
      title: 'Probe A',
      content: '# Probe\n\nalpha beta nebula observations'
    })
    await env.service.ingestText({
      id: 'probe-b',
      kbId: 'kb2',
      title: 'Probe B',
      content: '# Other\n\ngamma delta unrelated body'
    })

    const gibberish = await env.service.probe('kb1', 'zzzznotfoundterm')
    assert.equal(gibberish.matched, false)
    assert.equal(gibberish.state, 'ready')
    assert.equal(gibberish.reason, undefined)

    for (const lowSignal of ['the is of', '的 了 在']) {
      const result = await env.service.probe('kb1', lowSignal)
      assert.equal(result.matched, false)
      assert.equal(result.reason, 'low_signal_query')
      assert.equal(result.state, 'ready')
    }

    await env.service.search({ kbId: 'kb1', query: 'alpha beta', mode: 'keyword', k: 5 })
    await env.service.search({ kbId: 'kb2', query: 'gamma delta', mode: 'keyword', k: 5 })

    const first = await env.service.probeMulti(
      [' kb1 ', 'kb2', 'kb1', '', 'kb3', 'kb4', 'kb5', 'kb6', 'kb7', 'kb8', 'kb9'],
      'alpha beta'
    )
    assert.equal(first.query, 'alpha beta')
    assert.ok(first.terms.length >= 2)
    assert.equal(first.results.length, 8)
    assert.equal(new Set(first.results.map((item) => item.kbId)).size, 8)
    assert.equal(first.matched, true)
    assert.deepEqual(first.matched_kb_ids, ['kb1'])
    assert.equal(first.best.kbId, 'kb1')
    assert.ok(first.best.score > 0)
    assert.ok(first.best.matchedTerms >= 2)
    assert.ok(first.results.find((item) => item.kbId === 'kb1').state === 'ready')
    assert.equal(first.results.find((item) => item.kbId === 'kb2').matched, false)

    const coldFresh = new KbService({
      store: env.store,
      kbs: [
        { id: 'kb1', name: 'KB One', description: '' },
        { id: 'kb2', name: 'KB Two', description: '' }
      ],
      defaultKbId: 'kb1',
      embeddingModel: 'test:embed',
      embeddingDim: 3
    })
    try {
      const cold = await coldFresh.probeMulti(['kb1', 'kb2'], 'alpha beta')
      assert.equal(cold.matched, false)
      assert.equal(cold.state, 'warming')
      assert.deepEqual(cold.warming_kb_ids, ['kb1', 'kb2'])
      assert.ok(cold.results.every((item) => item.state === 'warming' && item.matched === false))
      await waitFor(
        () => coldFresh.index.bm25.indexCache.has('kb1') && coldFresh.index.bm25.indexCache.has('kb2'),
        'cross-KB probe warmup'
      )
      const warm = await coldFresh.probeMulti(['kb1', 'kb2'], 'alpha beta')
      assert.equal(warm.matched, true)
      assert.equal(warm.state, 'ready')
      assert.deepEqual(warm.matched_kb_ids, ['kb1'])
      assert.deepEqual(warm.warming_kb_ids, [])
      assert.ok(warm.results.every((item) => item.state === 'ready'))

      const mixedFresh = new KbService({
        store: env.store,
        kbs: [
          { id: 'kb1', name: 'KB One', description: '' },
          { id: 'kb2', name: 'KB Two', description: '' }
        ],
        defaultKbId: 'kb1',
        embeddingModel: 'test:embed',
        embeddingDim: 3
      })
      try {
        await mixedFresh.search({ kbId: 'kb1', query: 'alpha', mode: 'keyword', k: 5 })
        const mixed = await mixedFresh.probeMulti(['kb1', 'kb2'], 'alpha beta')
        assert.equal(mixed.matched, true)
        assert.deepEqual(mixed.matched_kb_ids, ['kb1'])
        assert.deepEqual(mixed.warming_kb_ids, ['kb2'])
        assert.equal(mixed.state, 'warming')
      } finally {
        mixedFresh.dispose()
      }
    } finally {
      coldFresh.dispose()
    }
  } finally {
    env.cleanup()
  }
})

test('service probe matches when every query term is a high-DF background term', async () => {
  const env = setup()
  try {
    for (let index = 0; index < 20; index += 1) {
      const ingested = await env.service.ingestText({
        id: `bg-probe-${index}`,
        kbId: 'kb1',
        title: `Bg ${index}`,
        content: index < 10 ? `# Bg ${index}\n\n知识库 archive ${index}` : `# Bg ${index}\n\nother${index} notes`
      })
      assert.equal(ingested.doc.status, 'completed')
    }
    const warmed = await env.service.search({ kbId: 'kb1', query: '知识库', mode: 'keyword', k: 5 })
    assert.ok(warmed.hits.length > 0)

    const result = await env.service.probe('kb1', '知识库')
    assert.equal(result.state, 'ready')
    assert.equal(result.matched, true)
    assert.equal(result.reason, undefined)
    assert.ok(result.matchedTerms >= 2)
    assert.ok(result.hitCount > 0)

    const lowSignal = await env.service.probe('kb1', '的 了 在')
    assert.equal(lowSignal.matched, false)
    assert.equal(lowSignal.reason, 'low_signal_query')

    const absent = await env.service.probe('kb1', 'zzzznotfoundterm')
    assert.equal(absent.matched, false)
    assert.equal(absent.reason, undefined)
  } finally {
    env.cleanup()
  }
})

test('search, searchMulti, probe and list filters apply folder, kind and tags', async () => {
  const env = setup()
  try {
    await env.service.ingestText({
      id: 'filter-api',
      kbId: 'kb1',
      title: 'Alpha API',
      content: '# API\n\nalpha beta api content',
      folderPath: 'docs/api',
      tags: ['api', 'v1']
    })
    await env.service.ingestText({
      id: 'filter-ops',
      kbId: 'kb1',
      title: 'Alpha Ops',
      content: '# Ops\n\nalpha beta ops content',
      folderPath: 'docs/ops',
      tags: ['ops']
    })
    await env.service.ingestText({
      id: 'filter-misc',
      kbId: 'kb1',
      title: 'Alpha Misc',
      content: '# Misc\n\nalpha beta misc content',
      tags: ['api']
    })
    await env.service.ingestImage({
      id: 'filter-image',
      kbId: 'kb1',
      base64: Buffer.from(tinyPNG()).toString('base64'),
      caption: 'Tagged image',
      tags: ['api']
    })

    const allViews = await env.service.listDocumentViews('kb1')
    const byId = new Map(allViews.map((view) => [view.id, view]))
    assert.deepEqual(byId.get('filter-api').tags, ['api', 'v1'])
    assert.deepEqual(byId.get('filter-ops').tags, ['ops'])
    assert.deepEqual(byId.get('filter-misc').tags, ['api'])
    assert.deepEqual(byId.get('filter-image').tags, ['api'])

    const textOnly = await env.service.listDocumentViewsPage('kb1', { kind: 'text' })
    assert.deepEqual(textOnly.documents.map((view) => view.id).sort(), ['filter-api', 'filter-misc', 'filter-ops'])
    const imageOnly = await env.service.listDocumentViews('kb1', { kind: 'image' })
    assert.deepEqual(imageOnly.map((view) => view.id), ['filter-image'])
    const tagged = await env.service.listDocumentViewsPage('kb1', { kind: 'text', tags: 'api' })
    assert.deepEqual(tagged.documents.map((view) => view.id).sort(), ['filter-api', 'filter-misc'])
    const bothTags = await env.service.listDocumentViews('kb1', { tags: ['api', 'v1'] })
    assert.deepEqual(bothTags.map((view) => view.id), ['filter-api'])
    const storeTagged = await env.store.listDocuments('kb1', { tags: ['ops'] })
    assert.deepEqual(storeTagged.map((row) => row.id), ['filter-ops'])

    const folderSearch = await env.service.search({ kbId: 'kb1', query: 'alpha beta', folder: 'docs/api' })
    assert.equal(folderSearch.mode, 'keyword')
    assert.deepEqual(folderSearch.hits.map((hit) => hit.docId), ['filter-api'])
    const tagSearch = await env.service.search({ kbId: 'kb1', query: 'alpha beta', tags: ['api'] })
    assert.deepEqual([...new Set(tagSearch.hits.map((hit) => hit.docId))].sort(), ['filter-api', 'filter-misc'])
    const kindSearch = await env.service.search({ kbId: 'kb1', query: 'alpha beta', kind: 'image' })
    assert.deepEqual(kindSearch.hits, [])
    const combinedSearch = await env.service.search({
      kbId: 'kb1',
      query: 'alpha beta',
      folder: 'docs',
      tags: 'api'
    })
    assert.deepEqual(combinedSearch.hits.map((hit) => hit.docId), ['filter-api'])

    const opsProbe = await env.service.probe('kb1', 'alpha beta', { folder: 'docs/ops' })
    assert.equal(opsProbe.matched, true)
    const missingProbe = await env.service.probe('kb1', 'alpha beta', { tags: ['missing'] })
    assert.equal(missingProbe.matched, false)

    const multiFiltered = await env.service.searchMulti(['kb1'], {
      query: 'alpha beta',
      tags: ['ops'],
      k: 5
    })
    assert.equal(multiFiltered.mode, 'keyword')
    assert.equal(multiFiltered.degraded, false)
    assert.deepEqual(multiFiltered.hits.map((hit) => hit.docId), ['filter-ops'])
  } finally {
    env.cleanup()
  }
})

test('updateDoc, appendDoc and updateMeta preserve ids, folders, tags and chunks as specified', async () => {
  const env = setup()
  try {
    await env.service.ingestText({
      id: 'mutate-doc',
      kbId: 'kb1',
      title: 'Original',
      content: '# Alpha\n\nalpha body\n\n## Sub\n\nsub body\n\n# Beta\n\nbeta body',
      folderPath: 'keep/folder',
      tags: ['keep']
    })

    const contentUpdated = await env.service.updateDoc({
      docId: 'mutate-doc',
      title: 'Updated',
      content: '# Alpha\n\nupdated gamma content'
    })
    assert.equal(contentUpdated.id, 'mutate-doc')
    assert.equal(contentUpdated.title, 'Updated')
    assert.equal(contentUpdated.folder_path, 'keep/folder')
    assert.deepEqual(JSON.parse(contentUpdated.meta_json).tags, ['keep'])
    const gammaHits = await env.service.search({ kbId: 'kb1', query: 'gamma', mode: 'keyword' })
    assert.ok(gammaHits.hits.some((hit) => hit.docId === 'mutate-doc'))

    const chunksBeforeTitle = await env.store.listChunks('mutate-doc')
    const titleOnly = await env.service.updateDoc({ docId: 'mutate-doc', title: 'Title Only' })
    assert.equal(titleOnly.title, 'Title Only')
    assert.equal(titleOnly.folder_path, 'keep/folder')
    assert.deepEqual(JSON.parse(titleOnly.meta_json).tags, ['keep'])
    const chunksAfterTitle = await env.store.listChunks('mutate-doc')
    assert.deepEqual(chunksAfterTitle.map((chunk) => chunk.id), chunksBeforeTitle.map((chunk) => chunk.id))
    assert.equal(await env.service.updateDoc({ docId: 'missing-doc', title: 'Nope' }), undefined)
    await assert.rejects(env.service.updateDoc({ docId: 'mutate-doc' }))

    await env.service.updateDoc({
      docId: 'mutate-doc',
      content: '# Alpha\n\nalpha body\n\n## Sub\n\nsub body\n\n# Beta\n\nbeta body'
    })
    await env.service.appendDoc({ docId: 'mutate-doc', content: 'tail paragraph' })
    let editable = await env.service.getEditableDocument('mutate-doc')
    assert.ok(editable.content.trimEnd().endsWith('tail paragraph'))
    await env.service.appendDoc({ docId: 'mutate-doc', content: 'inserted under sub', section: 'SUB' })
    editable = await env.service.getEditableDocument('mutate-doc')
    const subIndex = editable.content.indexOf('## Sub')
    const insertedIndex = editable.content.indexOf('inserted under sub')
    const betaIndex = editable.content.indexOf('# Beta')
    assert.ok(subIndex >= 0 && insertedIndex > subIndex && insertedIndex < betaIndex)
    await env.service.appendDoc({ docId: 'mutate-doc', content: 'missing section tail', section: 'Does Not Exist' })
    editable = await env.service.getEditableDocument('mutate-doc')
    assert.ok(editable.content.trimEnd().endsWith('missing section tail'))
    await env.service.appendDoc({ docId: 'mutate-doc', content: 'alpha section insert', section: 'alpha' })
    editable = await env.service.getEditableDocument('mutate-doc')
    assert.ok(editable.content.indexOf('alpha section insert') > editable.content.indexOf('# Alpha'))
    assert.ok(editable.content.indexOf('alpha section insert') < editable.content.indexOf('# Beta'))

    const chunksBeforeMeta = await env.store.listChunks('mutate-doc')
    const metaUpdated = await env.service.updateMeta({
      docId: 'mutate-doc',
      title: 'Meta Renamed',
      folderPath: '/new//folder/',
      tags: ['meta', 'meta', 'tag'],
      docDate: '2026-02-03',
      effectiveFrom: '2026-02-03',
      effectiveUntil: '2026-03-03'
    })
    assert.equal(metaUpdated.title, 'Meta Renamed')
    assert.equal(metaUpdated.folder_path, 'new/folder')
    assert.equal(metaUpdated.doc_date, '2026-02-03')
    assert.equal(metaUpdated.effective_from, '2026-02-03')
    assert.equal(metaUpdated.effective_until, '2026-03-03')
    assert.deepEqual(JSON.parse(metaUpdated.meta_json).tags, ['meta', 'tag'])
    assert.deepEqual((await env.service.docListView(metaUpdated)).tags, ['meta', 'tag'])
    assert.deepEqual(
      (await env.store.listChunks('mutate-doc')).map((chunk) => chunk.id),
      chunksBeforeMeta.map((chunk) => chunk.id)
    )
    const filteredByNewMeta = await env.service.search({
      kbId: 'kb1',
      query: 'tail paragraph',
      folder: 'new/folder',
      tags: ['meta']
    })
    assert.ok(filteredByNewMeta.hits.some((hit) => hit.docId === 'mutate-doc'))

    const cleared = await env.service.updateMeta({
      docId: 'mutate-doc',
      tags: [],
      docDate: null,
      effectiveFrom: null,
      effectiveUntil: null
    })
    assert.equal(cleared.doc_date, null)
    assert.equal(cleared.effective_from, null)
    assert.equal(cleared.effective_until, null)
    assert.deepEqual(JSON.parse(cleared.meta_json).tags, undefined)
    await assert.rejects(env.service.updateMeta({ docId: 'mutate-doc', docDate: '2026/02/03' }))
    await assert.rejects(env.service.updateMeta({ docId: 'mutate-doc', title: '   ' }))
  } finally {
    env.cleanup()
  }
})

test('on_duplicate update rewrites content metadata via text, file and filePath ingest', async () => {
  const env = setup()
  try {
    const first = await env.service.ingestText({
      id: 'dup-text',
      kbId: 'kb1',
      title: 'First',
      content: 'duplicate text body',
      folderPath: 'f/one',
      tags: ['x'],
      meta: { k: 1 }
    })
    assert.equal(first.duplicate, false)
    const skipped = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Skipped',
      content: 'duplicate text body',
      folderPath: 'f/two',
      tags: ['y'],
      onDuplicate: 'skip'
    })
    assert.equal(skipped.duplicate, true)
    assert.equal(skipped.updated, undefined)
    assert.equal(skipped.doc.id, 'dup-text')
    assert.equal(skipped.doc.title, 'First')
    assert.equal(skipped.doc.folderPath, 'f/one')
    assert.deepEqual(skipped.doc.tags, ['x'])

    const updatedText = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Updated Text',
      content: 'duplicate text body',
      fileName: 'renamed.md',
      sourcePath: 'src/updated.md',
      folderPath: 'f/two',
      tags: ['y', 'z'],
      meta: { k: 2, extra: 'yes' },
      docDate: '2026-04-05',
      effectiveFrom: '2026-04-01',
      effectiveUntil: '2026-05-01',
      onDuplicate: 'update'
    })
    assert.equal(updatedText.duplicate, true)
    assert.equal(updatedText.updated, true)
    assert.equal(updatedText.indexed, true)
    assert.equal(updatedText.doc.id, 'dup-text')
    assert.equal(updatedText.doc.title, 'Updated Text')
    assert.equal(updatedText.doc.fileName, 'renamed.md')
    assert.equal(updatedText.doc.folderPath, 'f/two')
    assert.equal(updatedText.doc.docDate, '2026-04-05')
    assert.equal(updatedText.doc.effectiveFrom, '2026-04-01')
    assert.equal(updatedText.doc.effectiveUntil, '2026-05-01')
    assert.deepEqual(updatedText.doc.tags, ['y', 'z'])
    const updatedRow = await env.store.getDocument('dup-text')
    const updatedMeta = JSON.parse(updatedRow.meta_json)
    assert.equal(updatedRow.source_path, 'src/updated.md')
    assert.equal(updatedRow.doc_date, '2026-04-05')
    assert.equal(updatedRow.effective_from, '2026-04-01')
    assert.equal(updatedRow.effective_until, '2026-05-01')
    assert.equal(updatedRow.file_name, 'renamed.md')
    assert.ok(updatedRow.storage_id.endsWith('.md'))
    assert.equal(updatedMeta.k, 2)
    assert.equal(updatedMeta.extra, 'yes')

    const fileBytes = new TextEncoder().encode('# File Duplicate\n\nunique file duplicate content')
    const fileFirst = await env.service.ingestFile({
      id: 'dup-file',
      kbId: 'kb1',
      fileName: 'duplicate.md',
      bytes: fileBytes,
      title: 'File First',
      folderPath: 'files/one',
      tags: ['a']
    })
    assert.equal(fileFirst.duplicate, false)
    const fileSkipped = await env.service.ingestFile({
      kbId: 'kb1',
      fileName: 'duplicate.md',
      bytes: fileBytes,
      title: 'File Skipped',
      onDuplicate: 'skip'
    })
    assert.equal(fileSkipped.duplicate, true)
    assert.equal(fileSkipped.doc.id, 'dup-file')
    const fileUpdated = await env.service.ingestFile({
      kbId: 'kb1',
      fileName: 'duplicate.md',
      bytes: fileBytes,
      title: 'File Updated',
      caption: 'file caption',
      folderPath: 'files/two',
      tags: ['b'],
      onDuplicate: 'update'
    })
    assert.equal(fileUpdated.duplicate, true)
    assert.equal(fileUpdated.updated, true)
    assert.equal(fileUpdated.indexed, true)
    assert.equal(fileUpdated.doc.id, 'dup-file')
    assert.equal(fileUpdated.doc.title, 'File Updated')
    assert.equal(fileUpdated.doc.folderPath, 'files/two')
    assert.deepEqual(fileUpdated.doc.tags, ['b'])
    const fileRow = await env.store.getDocument('dup-file')
    const fileMeta = JSON.parse(fileRow.meta_json)
    assert.equal(fileMeta.caption, 'file caption')
    assert.equal(fileMeta.vectorIndexed, false)

    const flowPath = join(env.dir, 'flow.md')
    writeFileSync(flowPath, '# Flow\n\nfile path duplicate content')
    const flowFirst = await env.service.ingestFilePath({
      kbId: 'kb1',
      fileName: 'flow.md',
      filePath: 'flow.md',
      root: env.dir,
      title: 'Flow First',
      tags: ['flow']
    })
    assert.equal(flowFirst.duplicate, false)
    const flowUpdated = await env.service.ingestFilePath({
      kbId: 'kb1',
      fileName: 'flow.md',
      filePath: 'flow.md',
      root: env.dir,
      title: 'Flow Updated',
      folderPath: 'flow/folder',
      tags: ['flow', 'updated'],
      onDuplicate: 'update'
    })
    assert.equal(flowUpdated.duplicate, true)
    assert.equal(flowUpdated.updated, true)
    assert.equal(flowUpdated.doc.id, flowFirst.doc.id)
    assert.equal(flowUpdated.doc.title, 'Flow Updated')
    assert.equal(flowUpdated.doc.folderPath, 'flow/folder')
    assert.deepEqual(flowUpdated.doc.tags, ['flow', 'updated'])
  } finally {
    env.cleanup()
  }
})

test('backlinks resolve docId/title, dedupe per chunk, bound results and work cold', async () => {
  const env = setup()
  try {
    await env.service.ingestText({
      id: 'backlink-target',
      kbId: 'kb1',
      title: 'Target Doc',
      content: '# Target\n\ntarget body'
    })
    await env.service.ingestText({
      id: 'backlink-source',
      kbId: 'kb1',
      title: 'Source Doc',
      content: '# Source\n\nSee [[Target Doc]] and [[Target Doc|alias]] here.\n\n## Other\n\nLink to [[backlink-target]] again.'
    })
    const byId = await env.service.backlinks('kb1', { docId: 'backlink-target' })
    assert.equal(byId.kbId, 'kb1')
    assert.equal(byId.targetDocId, 'backlink-target')
    assert.equal(byId.targetTitle, 'Target Doc')
    const sourceLinks = byId.backlinks.filter((item) => item.docId === 'backlink-source')
    assert.equal(sourceLinks.length, 2)
    assert.equal(sourceLinks[0].chunkIndex, 0)
    assert.equal(sourceLinks[0].title, 'Source Doc')
    assert.ok(sourceLinks[0].snippet.includes('Target Doc'))
    assert.notEqual(sourceLinks[0].chunkIndex, sourceLinks[1].chunkIndex)
    assert.equal(byId.backlinks.length <= 50, true)

    const byTitle = await env.service.backlinks('kb1', { title: 'target doc' })
    assert.deepEqual(
      byTitle.backlinks.map((item) => `${item.docId}:${item.chunkIndex}`),
      byId.backlinks.map((item) => `${item.docId}:${item.chunkIndex}`)
    )
    const missingTitle = await env.service.backlinks('kb1', { title: 'No Such Target' })
    assert.deepEqual(missingTitle.backlinks, [])
    await assert.rejects(env.service.backlinks('kb1', { docId: 'missing-doc' }))
    await assert.rejects(env.service.backlinks('kb1', {}))

    const coldFresh = new KbService({
      store: env.store,
      kbs: [{ id: 'kb1', name: 'KB1', description: '' }],
      defaultKbId: 'kb1',
      embeddingModel: 'test:embed',
      embeddingDim: 3
    })
    try {
      const cold = await coldFresh.backlinks('kb1', { title: 'Target Doc' })
      assert.equal(cold.backlinks.length, 2)
      assert.ok(cold.backlinks.every((item) => item.docId === 'backlink-source'))
    } finally {
      coldFresh.dispose()
    }
  } finally {
    env.cleanup()
  }
})

test('readDoc around_chunk returns bounded windows and clamps inputs', async () => {
  const env = setup()
  try {
    const sections = Array.from(
      { length: 24 },
      (_, index) => `## Section ${index}\n\n${'alpha beta filler words '.repeat(24)}marker${index}`
    )
    await env.service.ingestText({
      id: 'around-doc',
      kbId: 'kb1',
      title: 'Around Doc',
      content: sections.join('\n\n')
    })
    const allChunks = await env.store.listChunks('around-doc')
    const total = allChunks.length
    assert.ok(total >= 15, `expected many chunks, got ${total}`)

    const center = Math.floor(total / 2)
    const windowOne = await env.service.readDoc('around-doc', { aroundChunk: center, window: 1 })
    const expectedStart = Math.max(0, center - 1)
    const expectedEnd = Math.min(total, center + 2)
    assert.equal(windowOne.offset, expectedStart)
    assert.equal(windowOne.totalChunks, total)
    assert.deepEqual(
      windowOne.chunks.map((chunk) => chunk.chunk_index),
      allChunks.slice(expectedStart, expectedEnd).map((chunk) => chunk.chunk_index)
    )
    assert.equal(windowOne.nextOffset, expectedEnd < total ? expectedEnd : undefined)

    const defaultWindow = await env.service.readDoc('around-doc', { aroundChunk: center })
    const defaultStart = Math.max(0, center - 2)
    const defaultEnd = Math.min(total, center + 3)
    assert.equal(defaultWindow.offset, defaultStart)
    assert.deepEqual(
      defaultWindow.chunks.map((chunk) => chunk.chunk_index),
      allChunks.slice(defaultStart, defaultEnd).map((chunk) => chunk.chunk_index)
    )

    const clampedLow = await env.service.readDoc('around-doc', { aroundChunk: -50, window: 1 })
    assert.equal(clampedLow.offset, 0)
    assert.deepEqual(
      clampedLow.chunks.map((chunk) => chunk.chunk_index),
      allChunks.slice(0, Math.min(total, 2)).map((chunk) => chunk.chunk_index)
    )
    const clampedHigh = await env.service.readDoc('around-doc', { aroundChunk: total + 100, window: 1 })
    assert.equal(clampedHigh.offset, Math.max(0, total - 2))
    assert.equal(clampedHigh.nextOffset, undefined)
    assert.equal(clampedHigh.chunks.at(-1).chunk_index, total - 1)

    const wide = await env.service.readDoc('around-doc', { aroundChunk: center, window: 99 })
    assert.ok(wide.chunks.length <= 11)
    assert.equal(wide.offset, Math.max(0, center - 5))
    assert.equal(wide.chunks.length, Math.min(total, center + 6) - Math.max(0, center - 5))

    const offsetRead = await env.service.readDoc('around-doc', { offset: 2, limit: 3 })
    assert.deepEqual(
      offsetRead.chunks.map((chunk) => chunk.chunk_index),
      allChunks.slice(2, 5).map((chunk) => chunk.chunk_index)
    )
    assert.equal(offsetRead.nextOffset, 5)
  } finally {
    env.cleanup()
  }
})

function fakeTransportResponse(statusCode, headers = {}, chunks = []) {
  const headerMap = new Map(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)])
  )
  return {
    statusCode,
    header: (name) => headerMap.get(String(name).toLowerCase()) ?? null,
    body: (async function* () {
      for (const chunk of chunks) {
        yield chunk instanceof Uint8Array ? chunk : new TextEncoder().encode(String(chunk))
      }
    })(),
    cancel() {}
  }
}

function runPinnedLookup(lookup, hostname, all) {
  return new Promise((resolve, reject) => {
    lookup(hostname, all ? { all: true } : {}, (error, addressOrList, family) => {
      if (error) reject(error)
      else resolve(all ? addressOrList : { address: addressOrList, family })
    })
  })
}

test('isRestrictedAddress covers full IPv6/IPv4 CIDR table without rejecting public addresses', () => {
  const restricted = [
    '::7f00:1',
    '::a00:1',
    '64:ff9b::7f00:1',
    '64:ff9b::a00:1',
    '2002:7f00:1::',
    '2001::1',
    'fec0::1',
    '0:0:0:0:0:0:0:1',
    '0:0:0:0:0:ffff:7f00:1',
    '::',
    '::1',
    '::ffff:192.168.1.1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'ff02::1',
    '100::1',
    '2001:db8::1',
    '64:ff9b:1::1',
    '192.0.2.1',
    '198.51.100.5',
    '203.0.113.7',
    '192.88.99.1',
    '10.0.0.1',
    '172.31.255.1',
    '192.168.1.1',
    '169.254.1.1',
    '127.0.0.1',
    '0.1.2.3',
    '224.0.0.1'
  ]
  for (const ip of restricted) assert.equal(isRestrictedAddress(ip), true, `expected ${ip} restricted`)
  for (const ip of [
    '93.184.216.34',
    '8.8.8.8',
    '1.1.1.1',
    '2606:4700:4700::1111',
    '2001:4860:4860::8888',
    '2a00:1450:4001:80b::200e'
  ]) {
    assert.equal(isRestrictedAddress(ip), false, `expected ${ip} public`)
  }
  for (const malformed of ['', 'not-an-ip', '1.2.3', '::1::2', '1:2:3', 'gggg::1', '12345::1']) {
    assert.equal(isRestrictedAddress(malformed), true, `expected ${malformed} rejected`)
  }
})

test('fetchSafeRemoteUrl pins validated DNS per hop and revalidates redirects', async () => {
  let resolveCalls = 0
  const lookupCalls = []
  const result = await fetchSafeRemoteUrl('https://rebind.test/path/x.txt', {
    resolveHost: async () => {
      resolveCalls += 1
      return resolveCalls === 1
        ? [{ address: '93.184.216.34', family: 4 }]
        : [{ address: '127.0.0.1', family: 4 }]
    },
    requestImpl: async (options) => {
      assert.equal(options.hostname, 'rebind.test')
      assert.equal(options.servername, 'rebind.test')
      assert.equal(options.path, '/path/x.txt')
      assert.equal(options.headers.accept, '*/*')
      const all = await runPinnedLookup(options.lookup, 'rebind.test', true)
      lookupCalls.push(all)
      const single = await runPinnedLookup(options.lookup, 'rebind.test', false)
      lookupCalls.push(single)
      return fakeTransportResponse(200, { 'content-type': 'text/plain' }, ['pinned body'])
    }
  })
  assert.equal(resolveCalls, 1, 'DNS must be resolved exactly once per hop and pinned into lookup')
  assert.equal(lookupCalls.length, 2)
  assert.equal(lookupCalls[0][0].address, '93.184.216.34')
  assert.equal(lookupCalls[1].address, '93.184.216.34')
  assert.equal(result.finalUrl, 'https://rebind.test/path/x.txt')
  assert.equal(result.fileName, 'x.txt')
  assert.equal(new TextDecoder().decode(result.bytes), 'pinned body')

  let mixedRequests = 0
  await assert.rejects(
    fetchSafeRemoteUrl('https://mixed.test/a', {
      resolveHost: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.5', family: 4 }
      ],
      requestImpl: async () => {
        mixedRequests += 1
        return fakeTransportResponse(200, {}, ['x'])
      }
    }),
    /not allowed/
  )
  assert.equal(mixedRequests, 0)

  const hops = []
  const redirectResult = await fetchSafeRemoteUrl('https://first.test/start', {
    resolveHost: async (host) =>
      host === 'first.test'
        ? [{ address: '93.184.216.34', family: 4 }]
        : [{ address: '93.184.216.35', family: 4 }],
    requestImpl: async (options) => {
      hops.push({
        hostname: options.hostname,
        path: options.path,
        servername: options.servername,
        pinned: options.pinnedAddresses.map((entry) => entry.address)
      })
      if (hops.length === 1) return fakeTransportResponse(302, { location: '../second.txt' })
      return fakeTransportResponse(200, { 'content-type': 'text/plain' }, ['hop body'])
    }
  })
  assert.equal(hops.length, 2)
  assert.equal(hops[0].path, '/start')
  assert.equal(hops[0].servername, 'first.test')
  assert.deepEqual(hops[0].pinned, ['93.184.216.34'])
  assert.equal(hops[1].path, '/second.txt')
  assert.equal(hops[1].servername, 'first.test')
  assert.deepEqual(hops[1].pinned, ['93.184.216.34'])
  assert.equal(redirectResult.finalUrl, 'https://first.test/second.txt')

  let redirectRequests = 0
  await assert.rejects(
    fetchSafeRemoteUrl('http://93.184.216.34/start', {
      requestImpl: async () => {
        redirectRequests += 1
        return fakeTransportResponse(302, { location: 'http://127.0.0.1/private' })
      }
    }),
    /not allowed/
  )
  assert.equal(redirectRequests, 1)

  let loopRequests = 0
  await assert.rejects(
    fetchSafeRemoteUrl('http://93.184.216.34/loop', {
      maxRedirects: 2,
      requestImpl: async (options) => {
        loopRequests += 1
        return fakeTransportResponse(302, { location: options.path })
      }
    }),
    /too many times/
  )
  assert.equal(loopRequests, 3)

  await assert.rejects(
    fetchSafeRemoteUrl('http://93.184.216.34/big', {
      maxBytes: 4,
      requestImpl: async () => fakeTransportResponse(200, {}, ['12345'])
    }),
    (error) => error instanceof SecurityError && error.code === 'FILE_TOO_LARGE'
  )

  let credRequests = 0
  await assert.rejects(
    fetchSafeRemoteUrl('http://user:pass@93.184.216.34/a', {
      requestImpl: async () => {
        credRequests += 1
        return fakeTransportResponse(200, {}, ['x'])
      }
    }),
    /credentials/
  )
  assert.equal(credRequests, 0)
})

test('ingestUrl and image URL loading share SSRF-safe pinned transport', async () => {
  let requestCalls = 0
  let mode = 'blocked'
  const seen = []
  const resolverCalls = []
  const requestImpl = async (options) => {
    requestCalls += 1
    seen.push(options)
    if (mode === 'redirect-private') return fakeTransportResponse(302, { location: 'http://127.0.0.1/internal-secret' })
    if (mode === 'html') {
      return fakeTransportResponse(
        200,
        { 'content-type': 'text/markdown; charset=utf-8' },
        ['# Remote Notes\n\nremote ingestion content']
      )
    }
    if (mode === 'image') return fakeTransportResponse(200, { 'content-type': 'image/png' }, [tinyPNG()])
    return fakeTransportResponse(500, {}, ['unexpected'])
  }
  const resolveHost = async (hostname) => {
    resolverCalls.push(hostname)
    if (hostname === 'rebind.test') {
      return resolverCalls.filter((host) => host === 'rebind.test').length === 1
        ? [{ address: '93.184.216.34', family: 4 }]
        : [{ address: '127.0.0.1', family: 4 }]
    }
    return [{ address: '93.184.216.34', family: 4 }]
  }
  const env = setup({ safeFetchOptions: { requestImpl, resolveHost } })
  try {
    for (const blockedUrl of [
      'http://127.0.0.1/a.txt',
      'http://10.0.0.1/a.txt',
      'http://172.16.5.4/a.txt',
      'http://192.168.1.10/a.txt',
      'http://169.254.169.254/latest/meta-data',
      'http://[::1]/a.txt',
      'http://[::7f00:1]/a.txt',
      'http://[64:ff9b::a00:1]/a.txt',
      'http://[2002:7f00:1::]/a.txt',
      'http://[0:0:0:0:0:0:0:1]/a.txt',
      'http://[0:0:0:0:0:ffff:7f00:1]/a.txt',
      'http://[fec0::1]/a.txt',
      'http://[fc00::1]/a.txt',
      'http://[fe80::1]/a.txt',
      'http://localhost/a.txt',
      'http://printer.local/a.txt',
      'http://service.internal/a.txt',
      'http://user:secret@93.184.216.34/a.txt',
      'file:///etc/passwd'
    ]) {
      await assert.rejects(
        env.service.ingestUrl({ kbId: 'kb1', url: blockedUrl }),
        `expected ${blockedUrl} to be blocked`
      )
    }
    assert.equal(requestCalls, 0)

    mode = 'redirect-private'
    await assert.rejects(
      env.service.ingestUrl({ kbId: 'kb1', url: 'http://93.184.216.34/redirect.txt' }),
      /not allowed/
    )
    assert.equal(requestCalls, 1)

    mode = 'html'
    requestCalls = 0
    seen.length = 0
    resolverCalls.length = 0
    const ingested = await env.service.ingestUrl({
      kbId: 'kb1',
      url: 'https://safe.test/files/notes.md',
      folderPath: 'remote/notes',
      tags: ['web']
    })
    assert.equal(requestCalls, 1)
    const req = seen[0]
    assert.equal(req.hostname, 'safe.test')
    assert.equal(req.servername, 'safe.test')
    assert.equal(req.path, '/files/notes.md')
    const pinned = await runPinnedLookup(req.lookup, 'safe.test', true)
    assert.deepEqual(pinned.map((entry) => entry.address), ['93.184.216.34'])
    assert.deepEqual(req.pinnedAddresses.map((entry) => entry.address), ['93.184.216.34'])
    assert.equal(resolverCalls.filter((host) => host === 'safe.test').length, 1)
    assert.equal(ingested.doc.status, 'completed')
    assert.equal(ingested.doc.fileName, 'notes.md')
    assert.equal(ingested.doc.folderPath, 'remote/notes')
    assert.deepEqual(ingested.doc.tags, ['web'])
    assert.equal(ingested.doc.chunkCount > 0, true)
    const row = await env.store.getDocument(ingested.doc.id)
    assert.equal(row.source_path, 'https://safe.test/files/notes.md')
    const hits = await env.service.search({ kbId: 'kb1', query: 'remote ingestion', mode: 'keyword' })
    assert.ok(hits.hits.some((hit) => hit.docId === ingested.doc.id))

    mode = 'image'
    seen.length = 0
    const image = await env.service.ingestImage({
      id: 'url-image',
      kbId: 'kb1',
      url: 'http://93.184.216.34/pixel.png'
    })
    assert.equal(image.doc.status, 'pending_transcribe')
    assert.equal(seen.length, 1)
    assert.equal(seen[0].hostname, '93.184.216.34')
    const served = await env.service.getAssetResponse('kb1', 'url-image', { readableKbs: ['kb1'] })
    assert.equal(served.status, 200)
    assert.deepEqual(served.asset.bytes, tinyPNG())
  } finally {
    env.cleanup()
  }
})

test('ensureKbIndex yields every 250 chunks and scheduleIdleWarmup warms in background', async () => {
  const env = setup()
  try {
    await env.service.ingestText({
      id: 'big-doc',
      kbId: 'kb1',
      title: 'Big Doc',
      content: 'seed content'
    })
    const drafts = Array.from({ length: 300 }, (_, index) => ({
      section_title: `S${index}`,
      heading_path: `S${index}`,
      heading_level: 2,
      page_no: null,
      context_prefix: '[Big Doc]',
      char_count: 24,
      content: index === 0 ? 'warmupneedle chunk alpha beta' : `chunk ${index} alpha beta`
    }))
    await env.store.replaceChunks('kb1', 'big-doc', drafts)
    await env.store.updateDocument('big-doc', { chunk_count: 300, status: 'completed' })

    const fresh = new KbService({
      store: env.store,
      kbs: [{ id: 'kb1', name: 'KB1', description: '' }],
      defaultKbId: 'kb1',
      embeddingModel: 'test:embed',
      embeddingDim: 3
    })
    const originalSetImmediate = globalThis.setImmediate
    let yields = 0
    globalThis.setImmediate = (callback, ...args) => {
      yields += 1
      return originalSetImmediate(callback, ...args)
    }
    try {
      const searched = await fresh.search({ kbId: 'kb1', query: 'alpha beta', mode: 'keyword', k: 5 })
      assert.ok(searched.hits.length > 0)
      assert.ok(yields >= 1, `expected ensureKbIndex to yield, got ${yields}`)
      assert.equal(fresh.index.bm25.indexCache.get('kb1').chunks.size, 300)
    } finally {
      globalThis.setImmediate = originalSetImmediate
    }
    fresh.dispose()

    const idle = new KbService({
      store: env.store,
      kbs: [{ id: 'kb1', name: 'KB1', description: '' }],
      defaultKbId: 'kb1',
      embeddingModel: 'test:embed',
      embeddingDim: 3
    })
    try {
      assert.equal(idle.index.bm25.indexCache.has('kb1'), false)
      idle.scheduleIdleWarmup()
      await waitFor(() => idle.index.bm25.indexCache.has('kb1'), 'idle warmup')
      const probed = await idle.probe('kb1', 'warmupneedle')
      assert.equal(probed.state, 'ready')
      assert.equal(probed.matched, true)
    } finally {
      idle.dispose()
    }
  } finally {
    env.cleanup()
  }
})

test('searchMulti embeds model groups in parallel', async () => {
  const gates = new Map()
  let gated = false
  const embedCalls = []
  const embed = async (texts, model) => {
    embedCalls.push(model)
    if (gated) {
      const gate = gates.get(model)
      if (gate !== undefined) await gate.promise
    }
    return texts.map(() => [1, 0, 0])
  }
  const env = setup({
    kbs: [
      { id: 'kb1', name: 'Model A KB', description: '', embeddingModel: 'model-a' },
      { id: 'kb2', name: 'Model B KB', description: '', embeddingModel: 'model-b' }
    ],
    embed
  })
  try {
    await env.service.ingestText({
      id: 'model-a-doc',
      kbId: 'kb1',
      title: 'Model A',
      content: 'alpha beta shared content a'
    })
    await env.service.ingestText({
      id: 'model-b-doc',
      kbId: 'kb2',
      title: 'Model B',
      content: 'alpha beta shared content b'
    })
    await env.service.rebuildIndex('kb1')
    await env.service.rebuildIndex('kb2')
    gates.set('model-a', deferred())
    gates.set('model-b', deferred())
    embedCalls.length = 0
    gated = true

    const searchPromise = env.service.searchMulti(['kb1', 'kb2'], { query: 'alpha beta', k: 5 })
    try {
      await waitFor(
        () => embedCalls.length === 2,
        'both embedding groups started concurrently',
        600
      )
    } catch (error) {
      for (const gate of gates.values()) gate.resolve()
      throw error
    }
    assert.equal(new Set(embedCalls).size, 2)
    assert.ok(embedCalls.includes('model-a'))
    assert.ok(embedCalls.includes('model-b'))
    for (const gate of gates.values()) gate.resolve()
    const result = await searchPromise
    assert.equal(result.mode, 'hybrid')
    assert.equal(result.degraded, false)
    assert.deepEqual(result.searched_kb_ids, ['kb1', 'kb2'])
    assert.ok(result.hits.length > 0)
    assert.equal(embedCalls.filter((model) => model === 'model-a').length, 1)
    assert.equal(embedCalls.filter((model) => model === 'model-b').length, 1)
  } finally {
    for (const gate of gates.values()) gate.resolve()
    env.cleanup()
  }
})

test('ingestFile duplicate update preserves manual vector-ready state for small KB', async () => {
  const gate = deferred()
  const started = Promise.withResolvers()
  let gated = false
  const embed = async (texts) => {
    if (gated) {
      started.resolve()
      await gate.promise
    }
    return texts.map(() => [1, 0, 0])
  }
  const env = setup({ embed })
  try {
    const bytes = new TextEncoder().encode('# Duplicate Vector\n\nvector duplicate content')
    const first = await env.service.ingestFile({
      id: 'file-vec',
      kbId: 'kb1',
      fileName: 'vec.md',
      bytes,
      title: 'Vector File'
    })
    assert.equal(first.duplicate, false)
    const rebuilt = await env.service.rebuildVectors('kb1')
    assert.equal(rebuilt.processed, 1)
    const before = await env.store.getDocument('file-vec')
    assert.equal(JSON.parse(before.meta_json).vectorIndexed, true)
    assert.ok(env.vector.ids('kb:kb1').length > 0)

    gated = true
    const updated = await env.service.ingestFile({
      kbId: 'kb1',
      fileName: 'vec.md',
      bytes,
      title: 'Vector File Updated',
      onDuplicate: 'update'
    })
    assert.equal(updated.duplicate, true)
    assert.equal(updated.updated, true)
    let timer
    await Promise.race([
      started.promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('duplicate update did not schedule vector sync')), 800)
        timer.unref()
      })
    ])
    clearTimeout(timer)
    const pendingRow = await env.store.getDocument('file-vec')
    const pendingMeta = JSON.parse(pendingRow.meta_json)
    assert.equal(pendingMeta.vectorIndexed, false)
    assert.equal(pendingMeta.vectorPending, true)
    gate.resolve()
    gated = false
    await waitFor(
      async () => JSON.parse((await env.store.getDocument('file-vec')).meta_json).vectorIndexed === true,
      'duplicate update vector sync'
    )
    await waitFor(() => env.service.index.vectorSync.states.size === 0, 'duplicate update vector sync idle')
    const hybrid = await env.service.search({ kbId: 'kb1', query: 'vector duplicate content', k: 5 })
    assert.equal(hybrid.mode, 'hybrid')
    assert.equal(hybrid.degraded, false)
    assert.ok(hybrid.hits.some((hit) => hit.docId === 'file-vec'))
  } finally {
    gate.resolve()
    env.cleanup()
  }
})

test('editing a document past the vector char threshold triggers automatic backfill', async () => {
  let embedCalls = 0
  const env = setup({
    embed: async (texts) => {
      embedCalls += 1
      return texts.map(() => [1, 0, 0])
    }
  })
  try {
    for (let index = 0; index < 49; index += 1) {
      await env.service.ingestText({
        id: `bulk-${index}`,
        kbId: 'kb1',
        title: `Bulk ${index}`,
        content: `# Bulk ${index}\n\nsmall alpha content ${index}`
      })
    }
    assert.equal(embedCalls, 0)
    const huge = `alpha beta ${'lorem ipsum '.repeat(26_000)}`
    assert.ok(huge.length > 200_000 && huge.length <= MAX_INGEST_TEXT_CHARS)
    const edited = await env.service.updateDocContent({
      docId: 'bulk-0',
      title: 'Bulk 0 Expanded',
      content: huge
    })
    assert.equal(edited.status, 'completed')
    assert.ok(edited.char_count > 200_000)
    await waitFor(
      async () =>
        (await env.store.listDocuments('kb1')).every(
          (doc) => JSON.parse(doc.meta_json).vectorIndexed === true
        ),
      'edit threshold backfill',
      8000
    )
    assert.ok(embedCalls > 0)
    const docs = await env.store.listDocuments('kb1')
    const totalChunks = docs.reduce((sum, doc) => sum + doc.chunk_count, 0)
    assert.equal(env.vector.ids('kb:kb1').length, totalChunks)
    const searched = await env.service.search({ kbId: 'kb1', query: 'alpha', k: 5 })
    assert.equal(searched.mode, 'hybrid')
    assert.equal(searched.degraded, false)
  } finally {
    env.cleanup()
  }
})

test('in-flight index load sees title and tag updates instead of caching stale metadata', async () => {
  const env = setup()
  try {
    await env.service.ingestText({
      id: 'inflight-doc',
      kbId: 'kb1',
      title: 'Before Title',
      content: 'alpha inflight content',
      tags: ['old-tag']
    })
    const fresh = new KbService({
      store: env.store,
      kbs: [{ id: 'kb1', name: 'KB1', description: '' }],
      defaultKbId: 'kb1',
      embeddingModel: 'test:embed',
      embeddingDim: 3
    })
    const originalListChunksForKb = env.store.listChunksForKb.bind(env.store)
    try {
      const chunksReached = Promise.withResolvers()
      const chunksRelease = Promise.withResolvers()
      let blocked = false
      env.store.listChunksForKb = async (kbId) => {
        if (!blocked) {
          blocked = true
          chunksReached.resolve()
          await chunksRelease.promise
        }
        return originalListChunksForKb(kbId)
      }
      const loading = fresh.search({ kbId: 'kb1', query: 'alpha', mode: 'keyword', k: 5 })
      await chunksReached.promise
      const updatedTitle = await fresh.updateDoc({ docId: 'inflight-doc', title: 'After Title' })
      assert.equal(updatedTitle.title, 'After Title')
      const updatedMeta = await fresh.updateMeta({
        docId: 'inflight-doc',
        tags: ['new-tag'],
        folderPath: 'fresh/folder'
      })
      assert.equal(updatedMeta.title, 'After Title')
      assert.deepEqual(JSON.parse(updatedMeta.meta_json).tags, ['new-tag'])
      chunksRelease.resolve()
      const searched = await loading
      assert.ok(searched.hits.some((hit) => hit.docId === 'inflight-doc'))
      const cache = fresh.index.bm25.indexCache.get('kb1')
      assert.ok(cache !== undefined)
      const cached = cache.docs.get('inflight-doc')
      assert.equal(cached.title, 'After Title')
      assert.equal(cached.folder_path, 'fresh/folder')
      assert.deepEqual(JSON.parse(cached.meta_json).tags, ['new-tag'])
      const filtered = await fresh.search({
        kbId: 'kb1',
        query: 'alpha',
        folder: 'fresh/folder',
        tags: ['new-tag'],
        mode: 'keyword',
        k: 5
      })
      assert.ok(filtered.hits.some((hit) => hit.docId === 'inflight-doc'))
    } finally {
      env.store.listChunksForKb = originalListChunksForKb
      fresh.dispose()
    }
  } finally {
    env.cleanup()
  }
})

test('backfill markVectorPending merges concurrent updateMeta tags without loss', async () => {
  const env = setup({ embed: constantEmbed })
  try {
    await env.service.ingestText({
      id: 'merge-doc',
      kbId: 'kb1',
      title: 'Merge',
      content: 'alpha merge content',
      tags: ['initial']
    })
    const reached = Promise.withResolvers()
    const release = Promise.withResolvers()
    const originalListDocuments = env.store.listDocuments.bind(env.store)
    let blockNext = true
    env.store.listDocuments = async (kbId, options) => {
      if (blockNext) {
        blockNext = false
        reached.resolve()
        await release.promise
      }
      return originalListDocuments(kbId, options)
    }
    try {
      await env.service.updateSettings({ vectorDocsThreshold: 1 })
      await reached.promise
      const metaUpdated = await env.service.updateMeta({
        docId: 'merge-doc',
        tags: ['concurrent-tag']
      })
      assert.deepEqual(JSON.parse(metaUpdated.meta_json).tags, ['concurrent-tag'])
      release.resolve()
      await waitFor(
        async () => JSON.parse((await env.store.getDocument('merge-doc')).meta_json).vectorIndexed === true,
        'merge backfill vectorization',
        3000
      )
      const finalRow = await env.store.getDocument('merge-doc')
      assert.deepEqual(JSON.parse(finalRow.meta_json).tags, ['concurrent-tag'])
    } finally {
      release.resolve()
      env.store.listDocuments = originalListDocuments
    }
  } finally {
    env.cleanup()
  }
})

test('filtered probe searches beyond top-8 raw hits instead of truncating before filter', async () => {
  const env = setup()
  try {
    for (let index = 0; index < 8; index += 1) {
      await env.service.ingestText({
        id: `probe-noise-${index}`,
        kbId: 'kb1',
        title: `Noise ${index}`,
        content: 'alpha beta target',
        folderPath: 'noise'
      })
    }
    const filler = Array.from({ length: 120 }, (_, index) => `filler${index}`).join(' ')
    await env.service.ingestText({
      id: 'probe-target',
      kbId: 'kb1',
      title: 'Target',
      content: `alpha beta target ${filler}`,
      folderPath: 'target'
    })
    const unfiltered = await env.service.probe('kb1', 'alpha beta target')
    assert.equal(unfiltered.matched, true)
    const filtered = await env.service.probe('kb1', 'alpha beta target', { folder: 'target' })
    assert.equal(filtered.matched, true)
    assert.equal(filtered.hitCount, 1)
    assert.ok(filtered.matchedTerms >= 2)
    const noiseFiltered = await env.service.probe('kb1', 'alpha beta target', { folder: 'noise' })
    assert.equal(noiseFiltered.matched, true)
    assert.ok(noiseFiltered.hitCount >= 1)
  } finally {
    env.cleanup()
  }
})

test('asOf validity filters hybrid vector hits from current doc metadata after date updates', async () => {
  const env = setup({ embed: constantEmbed })
  try {
    await env.service.ingestText({
      id: 'date-a',
      kbId: 'kb1',
      title: 'Date A',
      content: 'vector date alpha content',
      effectiveFrom: '2026-01-01',
      effectiveUntil: '2026-02-01'
    })
    await env.service.ingestText({
      id: 'date-b',
      kbId: 'kb1',
      title: 'Date B',
      content: 'vector date beta content',
      effectiveFrom: '2026-02-01',
      effectiveUntil: '2026-03-01'
    })
    await env.service.ingestText({
      id: 'date-c',
      kbId: 'kb1',
      title: 'Date C',
      content: 'vector date gamma content'
    })
    await env.service.rebuildIndex('kb1')
    const hitIds = (result) => [...new Set(result.hits.map((hit) => hit.docId))].sort()
    const jan = await env.service.search({ kbId: 'kb1', query: 'zzzzvectormiss', asOfDate: '2026-01-15', k: 8 })
    assert.equal(jan.mode, 'hybrid')
    assert.deepEqual(hitIds(jan), ['date-a', 'date-c'])
    const feb = await env.service.search({ kbId: 'kb1', query: 'zzzzvectormiss', asOfDate: '2026-02-15', k: 8 })
    assert.deepEqual(hitIds(feb), ['date-b', 'date-c'])
    const all = await env.service.search({ kbId: 'kb1', query: 'zzzzvectormiss', k: 8 })
    assert.deepEqual(hitIds(all), ['date-a', 'date-b', 'date-c'])

    await env.service.updateMeta({
      docId: 'date-a',
      effectiveFrom: '2026-05-01',
      effectiveUntil: '2026-06-01'
    })
    const janAfter = await env.service.search({ kbId: 'kb1', query: 'zzzzvectormiss', asOfDate: '2026-01-15', k: 8 })
    assert.deepEqual(hitIds(janAfter), ['date-c'])
    const may = await env.service.search({ kbId: 'kb1', query: 'zzzzvectormiss', asOfDate: '2026-05-15', k: 8 })
    assert.deepEqual(hitIds(may), ['date-a', 'date-c'])
  } finally {
    env.cleanup()
  }
})

test('invalid effective default settings are clamped defensively', async () => {
  const env = setup({
    settings: {
      pdfVisionMaxPages: 0,
      audioMaxMb: 9999,
      vectorDocsThreshold: -3,
      vectorCharsThreshold: 1.9,
      visionModel: '   ',
      listenModel: 'x'.repeat(300)
    }
  })
  try {
    const view = await env.service.getSettings()
    assert.equal(view.defaults.pdfVisionMaxPages, 1)
    assert.equal(view.defaults.audioMaxMb, 500)
    assert.equal(view.defaults.vectorDocsThreshold, 0)
    assert.equal(view.defaults.vectorCharsThreshold, 1)
    assert.equal(view.defaults.visionModel, '@vision')
    assert.equal(view.defaults.listenModel.length, 200)
    assert.deepEqual(view.settings, view.defaults)
  } finally {
    env.cleanup()
  }
})

test('duplicate update preserves omitted optional metadata while explicit null clears dates', async () => {
  const env = setup()
  try {
    await env.service.ingestText({
      id: 'meta-text',
      kbId: 'kb1',
      title: 'Meta Text',
      content: 'preserve metadata text body',
      fileName: 'meta-text.md',
      sourcePath: 'source/meta-text.md',
      docDate: '2026-01-10',
      effectiveFrom: '2026-01-01',
      effectiveUntil: '2026-02-01',
      folderPath: 'keep/text',
      tags: ['text-keep']
    })
    const textUpdate = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Meta Text Updated',
      content: 'preserve metadata text body',
      onDuplicate: 'update'
    })
    assert.equal(textUpdate.duplicate, true)
    assert.equal(textUpdate.updated, true)
    const textRow = await env.store.getDocument('meta-text')
    assert.equal(textRow.title, 'Meta Text Updated')
    assert.equal(textRow.file_name, 'meta-text.md')
    assert.equal(textRow.source_path, 'source/meta-text.md')
    assert.equal(textRow.doc_date, '2026-01-10')
    assert.equal(textRow.effective_from, '2026-01-01')
    assert.equal(textRow.effective_until, '2026-02-01')
    assert.equal(textRow.folder_path, 'keep/text')
    assert.deepEqual(JSON.parse(textRow.meta_json).tags, ['text-keep'])

    const textCleared = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Meta Text Cleared',
      content: 'preserve metadata text body',
      docDate: null,
      effectiveFrom: null,
      effectiveUntil: null,
      onDuplicate: 'update'
    })
    assert.equal(textCleared.duplicate, true)
    const clearedTextRow = await env.store.getDocument('meta-text')
    assert.equal(clearedTextRow.doc_date, null)
    assert.equal(clearedTextRow.effective_from, null)
    assert.equal(clearedTextRow.effective_until, null)
    assert.equal(clearedTextRow.file_name, 'meta-text.md')
    assert.equal(clearedTextRow.source_path, 'source/meta-text.md')

    const bytes = new TextEncoder().encode('# File Meta\n\npreserve metadata file body')
    await env.service.ingestFile({
      id: 'meta-file',
      kbId: 'kb1',
      fileName: 'meta-file.md',
      bytes,
      title: 'Meta File',
      sourcePath: 'source/meta-file.md',
      docDate: '2026-03-10',
      effectiveFrom: '2026-03-01',
      effectiveUntil: '2026-04-01',
      folderPath: 'keep/file',
      tags: ['file-keep']
    })
    const fileUpdate = await env.service.ingestFile({
      kbId: 'kb1',
      fileName: 'meta-file.md',
      bytes,
      title: 'Meta File Updated',
      onDuplicate: 'update'
    })
    assert.equal(fileUpdate.duplicate, true)
    assert.equal(fileUpdate.updated, true)
    const fileRow = await env.store.getDocument('meta-file')
    assert.equal(fileRow.title, 'Meta File Updated')
    assert.equal(fileRow.file_name, 'meta-file.md')
    assert.equal(fileRow.source_path, 'source/meta-file.md')
    assert.equal(fileRow.doc_date, '2026-03-10')
    assert.equal(fileRow.effective_from, '2026-03-01')
    assert.equal(fileRow.effective_until, '2026-04-01')
    assert.equal(fileRow.folder_path, 'keep/file')
    assert.deepEqual(JSON.parse(fileRow.meta_json).tags, ['file-keep'])

    const fileCleared = await env.service.ingestFile({
      kbId: 'kb1',
      fileName: 'meta-file.md',
      bytes,
      title: 'Meta File Cleared',
      docDate: null,
      effectiveFrom: null,
      effectiveUntil: null,
      onDuplicate: 'update'
    })
    assert.equal(fileCleared.duplicate, true)
    const clearedFileRow = await env.store.getDocument('meta-file')
    assert.equal(clearedFileRow.doc_date, null)
    assert.equal(clearedFileRow.effective_from, null)
    assert.equal(clearedFileRow.effective_until, null)
    assert.equal(clearedFileRow.source_path, 'source/meta-file.md')
    assert.equal(clearedFileRow.file_name, 'meta-file.md')
    assert.equal(clearedFileRow.folder_path, 'keep/file')
    assert.deepEqual(JSON.parse(clearedFileRow.meta_json).tags, ['file-keep'])
  } finally {
    env.cleanup()
  }
})

test('duplicate file update parse failure clears stale vectorized flag when no vectors remain', async () => {
  let parserCalls = 0
  const env = setup({
    embed: constantEmbed,
    parser: async () => {
      parserCalls += 1
      if (parserCalls === 2) return { status: 'failed', errorMessage: 'synthetic duplicate parse failure' }
      return {
        status: 'completed',
        content: '# Stable\n\nstable duplicate parse vector body',
        pageCount: 1
      }
    }
  })
  try {
    const bytes = new TextEncoder().encode('# Stable\n\nstable duplicate parse vector body')
    const first = await env.service.ingestFile({
      id: 'parse-fail-dup',
      kbId: 'kb1',
      fileName: 'stable.md',
      bytes,
      title: 'Stable'
    })
    assert.equal(first.duplicate, false)
    await env.service.rebuildVectors('kb1')
    const beforeState = await env.service.indexState('kb1')
    assert.equal(beforeState.thresholdMet, true)
    assert.ok(env.vector.ids('kb:kb1').length > 0)

    const updated = await env.service.ingestFile({
      kbId: 'kb1',
      fileName: 'stable.md',
      bytes,
      title: 'Stable Failed',
      onDuplicate: 'update'
    })
    assert.equal(updated.duplicate, true)
    assert.equal(updated.updated, true)
    assert.equal(updated.doc.status, 'failed')
    const failedRow = await env.store.getDocument('parse-fail-dup')
    assert.equal(failedRow.status, 'failed')
    assert.equal(JSON.parse(failedRow.meta_json).vectorIndexed, false)
    const afterState = await env.service.indexState('kb1')
    assert.equal(afterState.vectorEligible, false)
    assert.equal(afterState.thresholdMet, false)
    assert.equal(env.vector.ids('kb:kb1').length, 0)
  } finally {
    env.cleanup()
  }
})

test('multimodal: described standalone image indexes directly without vision and exposes asset/search views', async () => {
  let visionCalls = 0
  const env = setup({
    vision: async () => {
      visionCalls += 1
      return { text: '{"description":"unexpected"}' }
    }
  })
  try {
    const result = await env.service.ingestImage({
      id: 'img-described',
      kbId: 'kb1',
      base64: Buffer.from(tinyPNG()).toString('base64'),
      caption: 'Cover',
      title: 'Cover',
      description: 'a red fox jumping over snow',
      ocrText: 'HELLO OCR',
      tags: ['animals', 'winter'],
      docDate: '2026-06-01'
    })
    assert.equal(result.doc.status, 'completed')
    assert.equal(result.doc.kind, 'image')
    assert.equal(result.indexed, true)
    assert.equal(visionCalls, 0)
    const row = await env.store.getDocument('img-described')
    const meta = JSON.parse(row.meta_json)
    assert.equal(meta.vision.description, 'a red fox jumping over snow')
    assert.equal(meta.vision.ocrText, 'HELLO OCR')
    assert.equal(meta.vision.source, 'agent')
    assert.equal(meta.vision.status, 'done')
    assert.deepEqual(meta.tags, ['animals', 'winter'])
    assert.ok(row.chunk_count > 0)
    assert.ok(row.char_count > 0)

    const hits = await env.service.search({ kbId: 'kb1', query: 'fox snow', mode: 'keyword' })
    const hit = hits.hits.find((item) => item.docId === 'img-described')
    assert.ok(hit)
    assert.equal(hit.docKind, 'image')
    assert.equal(hit.assetUrl, '/api/kb/kb1/assets/img-described')
    assert.equal(hit.assetIds, undefined)

    const view = (await env.service.listAssets('kb1')).find((item) => item.id === 'img-described')
    assert.equal(view.caption, 'Cover')
    assert.equal(view.description, 'a red fox jumping over snow')
    assert.equal(view.ocrText, 'HELLO OCR')
    assert.deepEqual(view.tags, ['animals', 'winter'])
    assert.equal(view.describeSource, 'agent')
    assert.equal(view.visionStatus, 'done')
    assert.equal(view.hasBlob, true)
    assert.equal(view.url, '/api/kb/kb1/assets/img-described')

    const detail = await env.service.getDocDetail('img-described')
    assert.equal(detail.vision.description, 'a red fox jumping over snow')
    assert.equal(detail.audio, null)
    assert.ok(detail.chunks.length > 0)
    assert.ok(detail.chunks.every((chunk) => chunk.context_prefix.startsWith('[图片 | Cover |')))
  } finally {
    env.cleanup()
  }
})

test('multimodal: image auto vision queue parses JSON, redacts secrets, indexes and guards failures', async () => {
  const gate = deferred()
  let calls = 0
  const env = setup({
    vision: async (req) => {
      calls += 1
      assert.equal(req.model, '@vision')
      assert.equal(req.mimeType, 'image/png')
      assert.equal(req.fileName, 'auto.png')
      assert.ok(req.prompt.includes('JSON'))
      await gate.promise
      return {
        text:
          '```json\n' +
          JSON.stringify({
            description: 'sunset over ocean with key sk-abcdefghijklmnopqrstuvwx',
            ocrText: 'password: abcdefgh123',
            tags: ['view', 'view', 'sunset']
          }) +
          '\n```',
        model: '@vision'
      }
    }
  })
  try {
    const result = await env.service.ingestImage({
      id: 'auto-img',
      kbId: 'kb1',
      base64: Buffer.from(tinyPNG()).toString('base64'),
      fileName: 'auto.png'
    })
    assert.equal(result.doc.status, 'pending_transcribe')
    await waitForValue(() => calls === 1)
    gate.resolve()
    const done = await waitForValue(async () => {
      const row = await env.store.getDocument('auto-img')
      return row.status === 'completed' ? row : undefined
    })
    const meta = JSON.parse(done.meta_json)
    assert.equal(meta.vision.status, 'done')
    assert.equal(meta.vision.source, 'vision')
    assert.equal(meta.vision.model, '@vision')
    assert.ok(meta.vision.description.includes('[REDACTED:API_KEY]'))
    assert.ok(!meta.vision.description.includes('sk-abcdefghijklmnopqrstuvwx'))
    assert.ok(meta.vision.ocrText.includes('[REDACTED:SECRET]'))
    assert.deepEqual(meta.vision.tags, ['view', 'sunset'])
    assert.deepEqual(meta.tags, ['view', 'sunset'])
    const hits = await env.service.search({ kbId: 'kb1', query: 'sunset ocean', mode: 'keyword' })
    const hit = hits.hits.find((item) => item.docId === 'auto-img')
    assert.ok(hit)
    assert.equal(hit.docKind, 'image')
    assert.equal(hit.assetUrl, '/api/kb/kb1/assets/auto-img')
  } finally {
    env.cleanup()
  }

  let disabledCalls = 0
  const disabled = setup({
    settings: { visionAutoOnUpload: false },
    vision: async () => {
      disabledCalls += 1
      return { text: '{"description":"should not run"}' }
    }
  })
  try {
    const result = await disabled.service.ingestImage({
      id: 'img-off',
      kbId: 'kb1',
      base64: Buffer.from(tinyPNG()).toString('base64')
    })
    assert.equal(result.doc.status, 'pending_transcribe')
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(disabledCalls, 0)
    const row = await disabled.store.getDocument('img-off')
    assert.equal(row.status, 'pending_transcribe')
    assert.equal(JSON.parse(row.meta_json).vision, undefined)
  } finally {
    disabled.cleanup()
  }

  const missing = setup()
  try {
    const result = await missing.service.ingestImage({
      id: 'img-missing',
      kbId: 'kb1',
      base64: Buffer.from(tinyPNG()).toString('base64')
    })
    assert.equal(result.doc.status, 'pending_transcribe')
    const row = await missing.store.getDocument('img-missing')
    assert.equal(row.status, 'pending_transcribe')
    assert.equal(row.chunk_count, 0)
    const vision = JSON.parse(row.meta_json).vision
    assert.equal(vision.status, 'failed')
    assert.match(vision.error, /@vision role unavailable/)
  } finally {
    missing.cleanup()
  }
})

test('multimodal: inline child description fuses into parent BM25 and chunk vector refresh without rewriting parent', async () => {
  const embedCalls = []
  const embed = async (texts) => {
    embedCalls.push([...texts])
    return texts.map(() => [1, 0, 0])
  }
  const env = setup({
    embed,
    settings: { vectorAutoEnabled: true, vectorDocsThreshold: 1, vectorCharsThreshold: 0 }
  })
  try {
    const png = tinyPNG()
    const parentResult = await env.service.ingestText({
      id: 'parent-doc',
      kbId: 'kb1',
      title: 'Parent Note',
      content: '# Gallery\n\nintro paragraph for parent',
      images: [
        {
          base64: `data:image/png;base64,${Buffer.from(png).toString('base64')}`,
          caption: 'inline cat',
          description: 'orange cat sleeping on sofa',
          ocrText: 'CAT OCR'
        }
      ]
    })
    assert.equal(parentResult.doc.status, 'completed')
    const parentRow = await waitForValue(async () => {
      const row = await env.store.getDocument('parent-doc')
      return JSON.parse(row.meta_json).vectorIndexed === true ? row : undefined
    })
    const child = (await env.store.listChildAssets('parent-doc'))[0]
    assert.ok(child)
    assert.equal(child.status, 'completed')
    const childMeta = JSON.parse(child.meta_json)
    assert.equal(childMeta.vision.source, 'agent')
    assert.equal(childMeta.vision.description, 'orange cat sleeping on sofa')
    assert.ok(child.anchor_chunk_index >= 0)

    const parentBlobBefore = new TextDecoder().decode(await env.store.readBlob(parentRow.storage_id))
    assert.ok(parentBlobBefore.includes(`[[kb-img:${child.id}]]`))
    const chunksBefore = await env.store.listChunks('parent-doc')
    assert.ok(chunksBefore.some((chunk) => chunk.content.includes(`[[kb-img:${child.id}]]`)))
    assert.ok(chunksBefore.every((chunk) => !chunk.content.includes('配图描述')))

    const hit = (await env.service.search({ kbId: 'kb1', query: 'sleeping sofa', mode: 'keyword' })).hits.find(
      (item) => item.docId === 'parent-doc'
    )
    assert.ok(hit)
    assert.equal(hit.docKind, 'text')
    assert.equal(hit.chunkIndex, child.anchor_chunk_index)
    assert.deepEqual(hit.assetIds, [child.id])
    assert.ok(hit.snippet.includes('配图描述'))
    assert.ok(hit.snippet.includes('orange cat sleeping'))
    assert.equal(hit.assetUrl, undefined)

    const detailBefore = await env.service.getDocDetail('parent-doc')
    const anchorChunk = detailBefore.chunks.find((chunk) => chunk.chunk_index === child.anchor_chunk_index)
    assert.ok(anchorChunk.content.includes(`[[kb-img:${child.id}]]`))
    assert.ok(!anchorChunk.content.includes('配图描述'))
    const storedAnchorChunk = await env.store.getChunk(anchorChunk.id)

    const embedCountBefore = embedCalls.length
    const updatedChild = await env.service.updateMeta({
      docId: child.id,
      description: 'purple dragon flying above castle',
      ocrText: 'DRAGON OCR'
    })
    assert.equal(updatedChild.status, 'completed')
    assert.equal(JSON.parse(updatedChild.meta_json).vision.source, 'manual')
    assert.equal(JSON.parse(updatedChild.meta_json).vision.description, 'purple dragon flying above castle')

    const newHit = (await env.service.search({ kbId: 'kb1', query: 'dragon castle', mode: 'keyword' })).hits.find(
      (item) => item.docId === 'parent-doc'
    )
    assert.ok(newHit)
    assert.ok(newHit.snippet.includes('配图描述'))
    assert.ok(newHit.snippet.includes('purple dragon flying'))
    assert.deepEqual(newHit.assetIds, [child.id])
    const oldHits = await env.service.search({ kbId: 'kb1', query: 'sleeping sofa', mode: 'keyword' })
    assert.equal(oldHits.hits.some((item) => item.docId === 'parent-doc'), false)

    await waitForValue(() =>
      embedCalls
        .slice(embedCountBefore)
        .some((texts) => texts.some((text) => text.includes('purple dragon flying above castle')))
    )
    assert.equal(env.vector.ids('kb:kb1').includes(vectorItemId('kb1', anchorChunk.id)), true)
    const parentAfter = await env.store.getDocument('parent-doc')
    assert.equal(parentAfter.status, 'completed')
    assert.equal(parentAfter.chunk_count, parentRow.chunk_count)
    assert.equal(parentAfter.char_count, parentRow.char_count)
    assert.equal(parentAfter.content_sha256, parentRow.content_sha256)
    assert.equal(parentAfter.updated_at, parentRow.updated_at)
    assert.equal(JSON.parse(parentAfter.meta_json).vectorIndexed, true)
    assert.equal(JSON.parse(parentAfter.meta_json).vectorPending, undefined)
    const parentBlobAfter = new TextDecoder().decode(await env.store.readBlob(parentAfter.storage_id))
    assert.equal(parentBlobAfter, parentBlobBefore)
    const storedAfter = await env.store.getChunk(storedAnchorChunk.id)
    assert.equal(storedAfter.content, storedAnchorChunk.content)
    const childDetail = await env.service.getDocDetail(child.id)
    assert.equal(childDetail.vision.description, 'purple dragon flying above castle')
  } finally {
    env.cleanup()
  }
})

test('multimodal: audio transcript, auto listen, limits, magic validation and asset response', async () => {
  let listenCalls = 0
  const direct = setup({
    listen: async () => {
      listenCalls += 1
      return { text: 'should not run' }
    }
  })
  try {
    const wav = tinyWAV()
    const result = await direct.service.ingestAudio({
      id: 'audio-direct',
      kbId: 'kb1',
      fileName: 'episode.wav',
      base64: Buffer.from(wav).toString('base64'),
      title: 'Portal Episode',
      transcript: 'podcast intro with key sk-abcdefghijklmnopqrstuvwx and zebra facts',
      summary: 'summary with password: abcdefgh123',
      tags: ['podcast', 'zebra']
    })
    assert.equal(result.doc.kind, 'audio')
    assert.equal(result.doc.status, 'completed')
    assert.equal(listenCalls, 0)
    const row = await direct.store.getDocument('audio-direct')
    const meta = JSON.parse(row.meta_json)
    assert.equal(meta.audio.source, 'agent')
    assert.equal(meta.audio.status, 'done')
    assert.ok(meta.audio.transcript.includes('[REDACTED:API_KEY]'))
    assert.ok(!meta.audio.transcript.includes('sk-abcdefghijklmnopqrstuvwx'))
    assert.ok(meta.audio.summary.includes('[REDACTED:SECRET]'))
    assert.deepEqual(meta.tags, ['podcast', 'zebra'])
    assert.ok(row.chunk_count > 0)
    assert.ok((await direct.store.listChunks('audio-direct')).every((chunk) => chunk.context_prefix.startsWith('[音频 | Portal Episode |')))
    const hits = await direct.service.search({ kbId: 'kb1', query: 'zebra facts', mode: 'keyword' })
    const hit = hits.hits.find((item) => item.docId === 'audio-direct')
    assert.ok(hit)
    assert.equal(hit.docKind, 'audio')
    const served = await direct.service.getAssetResponse('kb1', 'audio-direct', { readableKbs: ['kb1'] })
    assert.equal(served.status, 200)
    assert.equal(served.asset.mime, 'audio/wav')
    assert.deepEqual(served.asset.bytes, wav)
    const detail = await direct.service.getDocDetail('audio-direct')
    assert.equal(detail.audio.transcript, meta.audio.transcript)
    assert.equal(detail.vision, null)
    const missingBlob = await direct.store.upsertDocument({
      ...row,
      id: 'audio-noblob',
      content_sha256: '',
      storage_id: '',
      created_at: 1,
      updated_at: 1
    })
    assert.equal(missingBlob.storage_id, '')
    assert.equal((await direct.service.getAssetResponse('kb1', 'audio-noblob', { readableKbs: ['kb1'] })).status, 404)
    assert.equal((await direct.service.getAssetResponse('kb1', 'audio-noblob', { readableKbs: [] })).status, 404)
  } finally {
    direct.cleanup()
  }

  const gate = deferred()
  let autoCalls = 0
  let autoRequest
  const auto = setup({
    listen: async (req) => {
      autoCalls += 1
      autoRequest = req
      await gate.promise
      return { text: 'hello secret token sk-abcdefghijklmnopqrstuvwx', model: '@listen' }
    }
  })
  try {
    const result = await auto.service.ingestAudio({
      id: 'audio-auto',
      kbId: 'kb1',
      fileName: 'voice.wav',
      base64: Buffer.from(tinyWAV()).toString('base64')
    })
    assert.equal(result.doc.status, 'pending_transcribe')
    await waitForValue(() => autoCalls === 1)
    assert.equal(autoRequest.model, '@listen')
    assert.equal(autoRequest.mimeType, 'audio/wav')
    gate.resolve()
    const done = await waitForValue(async () => {
      const row = await auto.store.getDocument('audio-auto')
      return row.status === 'completed' ? row : undefined
    })
    const meta = JSON.parse(done.meta_json)
    assert.equal(meta.audio.source, 'listen')
    assert.equal(meta.audio.status, 'done')
    assert.equal(meta.audio.model, '@listen')
    assert.ok(meta.audio.transcript.includes('[REDACTED:API_KEY]'))
    assert.ok(!meta.audio.transcript.includes('sk-abcdefghijklmnopqrstuvwx'))
    const hits = await auto.service.search({ kbId: 'kb1', query: 'hello secret', mode: 'keyword' })
    assert.ok(hits.hits.some((item) => item.docId === 'audio-auto' && item.docKind === 'audio'))
  } finally {
    auto.cleanup()
  }

  let disabledCalls = 0
  const disabled = setup({
    settings: { audioListenEnabled: false },
    listen: async () => {
      disabledCalls += 1
      return { text: 'nope' }
    }
  })
  try {
    const result = await disabled.service.ingestAudio({
      id: 'audio-disabled',
      kbId: 'kb1',
      fileName: 'off.wav',
      base64: Buffer.from(tinyWAV()).toString('base64')
    })
    assert.equal(result.doc.status, 'pending_transcribe')
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(disabledCalls, 0)
    assert.equal((await disabled.store.getDocument('audio-disabled')).status, 'pending_transcribe')
  } finally {
    disabled.cleanup()
  }

  let oversizeCalls = 0
  const oversize = setup({
    settings: { audioMaxMb: 1 },
    listen: async () => {
      oversizeCalls += 1
      return { text: 'nope' }
    }
  })
  try {
    const big = tinyWAV(1024 * 1024 + 32)
    const result = await oversize.service.ingestAudio({
      id: 'audio-big',
      kbId: 'kb1',
      fileName: 'big.wav',
      base64: Buffer.from(big).toString('base64')
    })
    assert.equal(result.doc.status, 'pending_transcribe')
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(oversizeCalls, 0)
  } finally {
    oversize.cleanup()
  }

  const missing = setup()
  try {
    const result = await missing.service.ingestAudio({
      id: 'audio-missing',
      kbId: 'kb1',
      fileName: 'missing.wav',
      base64: Buffer.from(tinyWAV()).toString('base64')
    })
    assert.equal(result.doc.status, 'pending_transcribe')
    const row = await missing.store.getDocument('audio-missing')
    const audio = JSON.parse(row.meta_json).audio
    assert.equal(audio.status, 'failed')
    assert.match(audio.error, /@listen role unavailable/)

    assert.equal(assertSafeUpload('sample.mp3', tinyMP3()).kind, 'audio')
    assert.equal(assertSafeUpload('sample.wav', tinyWAV()).mime, 'audio/wav')
    assert.throws(() => assertSafeUpload('fake.wav', tinyPNG()), SecurityError)
    assert.throws(() => assertSafeUpload('fake.mp3', tinyWAV()), SecurityError)
    await assert.rejects(
      missing.service.ingestAudio({
        kbId: 'kb1',
        fileName: 'wrong.wav',
        base64: Buffer.from(tinyPNG()).toString('base64')
      }),
      /unsupported audio format/
    )
    await assert.rejects(
      missing.service.ingestAudio({
        kbId: 'kb1',
        fileName: 'wrong.wav',
        base64: `data:audio/mpeg;base64,${Buffer.from(tinyWAV()).toString('base64')}`
      }),
      /does not match/
    )
  } finally {
    missing.cleanup()
  }
})

test('multimodal: updateMeta image/audio reindexes synthetic chunks and clearing resets pending', async () => {
  const env = setup()
  try {
    await env.service.ingestImage({
      id: 'meta-img',
      kbId: 'kb1',
      base64: Buffer.from(tinyPNG()).toString('base64'),
      title: 'Meta Image',
      description: 'initial zebra image'
    })
    assert.ok((await env.service.search({ kbId: 'kb1', query: 'zebra', mode: 'keyword' })).hits.some((h) => h.docId === 'meta-img'))
    const updated = await env.service.updateMeta({
      docId: 'meta-img',
      description: 'updated yak image',
      ocrText: 'YAK OCR'
    })
    assert.equal(updated.status, 'completed')
    assert.equal(JSON.parse(updated.meta_json).vision.source, 'manual')
    assert.ok((await env.service.search({ kbId: 'kb1', query: 'yak', mode: 'keyword' })).hits.some((h) => h.docId === 'meta-img'))
    assert.equal((await env.service.search({ kbId: 'kb1', query: 'zebra', mode: 'keyword' })).hits.some((h) => h.docId === 'meta-img'), false)

    const cleared = await env.service.updateMeta({ docId: 'meta-img', description: '', ocrText: '' })
    assert.equal(cleared.status, 'pending_transcribe')
    assert.equal(cleared.chunk_count, 0)
    assert.equal((await env.store.listChunks('meta-img')).length, 0)
    assert.equal((await env.service.search({ kbId: 'kb1', query: 'yak', mode: 'keyword' })).hits.some((h) => h.docId === 'meta-img'), false)
    assert.equal(JSON.parse(cleared.meta_json).vision.status, 'pending')

    await env.service.ingestAudio({
      id: 'meta-audio',
      kbId: 'kb1',
      fileName: 'meta.wav',
      base64: Buffer.from(tinyWAV()).toString('base64'),
      title: 'Meta Audio',
      transcript: 'initial zebra story'
    })
    assert.ok((await env.service.search({ kbId: 'kb1', query: 'zebra story', mode: 'keyword' })).hits.some((h) => h.docId === 'meta-audio'))
    const audioUpdated = await env.service.updateMeta({
      docId: 'meta-audio',
      transcript: 'updated yak story',
      summary: 'fresh summary'
    })
    assert.equal(audioUpdated.status, 'completed')
    assert.equal(JSON.parse(audioUpdated.meta_json).audio.summary, 'fresh summary')
    assert.ok((await env.service.search({ kbId: 'kb1', query: 'yak story', mode: 'keyword' })).hits.some((h) => h.docId === 'meta-audio'))
    const audioCleared = await env.service.updateMeta({ docId: 'meta-audio', transcript: '' })
    assert.equal(audioCleared.status, 'pending_transcribe')
    assert.equal(audioCleared.chunk_count, 0)
    assert.equal((await env.store.listChunks('meta-audio')).length, 0)
    const clearedMeta = JSON.parse(audioCleared.meta_json)
    assert.equal(clearedMeta.audio.transcript, '')
    assert.equal(clearedMeta.audio.status, 'pending')
  } finally {
    env.cleanup()
  }
})

test('multimodal: transcribe queue counts, force retry, cancel stale commit, failed records and dispose', async () => {
  const firstGate = deferred()
  let visionCalls = 0
  const env = setup({
    settings: { visionAutoOnUpload: false },
    vision: async () => {
      visionCalls += 1
      if (visionCalls === 1) await firstGate.promise
      return { text: JSON.stringify({ description: `queue vision ${visionCalls}` }), model: '@vision' }
    }
  })
  try {
    const png = Buffer.from(tinyPNG()).toString('base64')
    const png2 = Buffer.from(new Uint8Array([...tinyPNG(), 0x01])).toString('base64')
    await env.service.ingestImage({ id: 'q1', kbId: 'kb1', base64: png })
    await env.service.ingestImage({ id: 'q2', kbId: 'kb1', base64: png2 })
    const emptyRow = await env.store.getDocument('q2')
    assert.ok(emptyRow)
    await env.store.upsertDocument({
      ...emptyRow,
      id: 'q-empty',
      content_sha256: '',
      storage_id: '',
      byte_size: 0,
      title: 'Empty blob row',
      created_at: 1,
      updated_at: 1
    })

    const first = await env.service.transcribe({ docId: 'q1' })
    assert.equal(first.queued, 1)
    assert.deepEqual(first.docIds, ['q1'])
    await waitForValue(() => visionCalls === 1)
    const duplicate = await env.service.transcribe({ docId: 'q1' })
    assert.equal(duplicate.queued, 0)
    firstGate.resolve()
    await waitForValue(async () => (await env.store.getDocument('q1')).status === 'completed')
    assert.equal((await env.service.transcribe({ docId: 'q1' })).queued, 0)
    const forced = await env.service.transcribe({ docId: 'q1', force: true })
    assert.equal(forced.queued, 1)
    await waitForValue(() => visionCalls === 2)
    await waitForValue(async () => (await env.store.getDocument('q1')).status === 'completed')

    const kbQueued = await env.service.transcribe({ kbId: 'kb1' })
    assert.equal(kbQueued.queued, 1)
    assert.deepEqual(kbQueued.docIds, ['q2'])
    await waitForValue(() => visionCalls === 3)
    await waitForValue(async () => (await env.store.getDocument('q2')).status === 'completed')
    const kbForced = await env.service.transcribe({ kbId: 'kb1', force: true })
    assert.equal(kbForced.queued, 2)
    assert.deepEqual([...kbForced.docIds].sort(), ['q1', 'q2'])
    await waitForValue(() => visionCalls === 5)
    assert.equal((await env.store.getDocument('q-empty')).status, 'pending_transcribe')
  } finally {
    env.cleanup()
  }

  const staleGate = deferred()
  let staleSignal
  const staleEnv = setup({
    settings: { visionAutoOnUpload: false },
    vision: async (req) => {
      staleSignal = req.signal
      await staleGate.promise
      return { text: JSON.stringify({ description: 'stale vision description' }) }
    }
  })
  try {
    await staleEnv.service.ingestImage({
      id: 'stale-img',
      kbId: 'kb1',
      base64: Buffer.from(tinyPNG()).toString('base64')
    })
    await staleEnv.service.transcribe({ docId: 'stale-img' })
    await waitForValue(() => staleSignal !== undefined)
    assert.equal(staleSignal.aborted, false)
    await staleEnv.service.updateMeta({ docId: 'stale-img', description: 'manual wins' })
    assert.equal(staleSignal.aborted, true)
    staleGate.resolve()
    await new Promise((resolve) => setTimeout(resolve, 20))
    const row = await staleEnv.store.getDocument('stale-img')
    const meta = JSON.parse(row.meta_json)
    assert.equal(meta.vision.description, 'manual wins')
    assert.equal(meta.vision.source, 'manual')
    assert.equal(row.status, 'completed')
    assert.equal((await staleEnv.service.search({ kbId: 'kb1', query: 'stale vision', mode: 'keyword' })).hits.some((h) => h.docId === 'stale-img'), false)
  } finally {
    staleEnv.cleanup()
  }

  const failEnv = setup({
    vision: async () => {
      throw new Error('vision backend exploded')
    }
  })
  try {
    await failEnv.service.ingestImage({
      id: 'fail-img',
      kbId: 'kb1',
      base64: Buffer.from(tinyPNG()).toString('base64')
    })
    const row = await waitForValue(async () => {
      const current = await failEnv.store.getDocument('fail-img')
      return JSON.parse(current.meta_json).vision?.status === 'failed' ? current : undefined
    })
    assert.equal(row.status, 'pending_transcribe')
    assert.equal(row.chunk_count, 0)
    assert.match(JSON.parse(row.meta_json).vision.error, /vision backend exploded/)
  } finally {
    failEnv.cleanup()
  }

  const disposeGate = deferred()
  const disposedEnv = setup({
    settings: { visionAutoOnUpload: false },
    vision: async () => {
      await disposeGate.promise
      return { text: JSON.stringify({ description: 'after dispose' }) }
    }
  })
  try {
    await disposedEnv.service.ingestImage({
      id: 'dispose-img',
      kbId: 'kb1',
      base64: Buffer.from(tinyPNG()).toString('base64')
    })
    await disposedEnv.service.transcribe({ docId: 'dispose-img' })
    await new Promise((resolve) => setImmediate(resolve))
    disposedEnv.service.dispose()
    disposeGate.resolve()
    await new Promise((resolve) => setImmediate(resolve))
    const row = await disposedEnv.store.getDocument('dispose-img')
    assert.equal(row.status, 'pending_transcribe')
    assert.equal(row.chunk_count, 0)
  } finally {
    disposedEnv.cleanup()
  }
})

test('multimodal: recoverPendingTranscriptions skips failed, empty-blob and disabled records', async () => {
  let visionCalls = 0
  const env = setup({
    settings: { visionAutoOnUpload: true, audioListenEnabled: false },
    vision: async () => {
      visionCalls += 1
      return { text: JSON.stringify({ description: 'recovered image description' }) }
    }
  })
  try {
    const blob = await env.store.writeBlob(tinyPNG(), 'png')
    const base = {
      kb_id: 'kb1',
      title: 'Recovered',
      file_name: 'r.png',
      source_path: '',
      folder_path: '',
      content_sha256: blob.sha256,
      storage_id: blob.storageId,
      kind: 'image',
      parent_doc_id: null,
      anchor_chunk_index: -1,
      mime: 'image/png',
      byte_size: blob.byteSize,
      width: null,
      height: null,
      status: 'pending_transcribe',
      error_message: null,
      chunk_count: 0,
      char_count: 0,
      toc_json: '[]',
      meta_json: '{}',
      doc_date: null,
      effective_from: null,
      effective_until: null,
      created_at: 1,
      updated_at: 1
    }
    await env.store.upsertDocument({ ...base, id: 'rec-valid' })
    await env.store.upsertDocument({
      ...base,
      id: 'rec-failed',
      content_sha256: '',
      meta_json: JSON.stringify({
        vision: { description: '', source: 'vision', status: 'failed', updatedAt: 1, error: 'prior failure' }
      })
    })
    await env.store.upsertDocument({
      ...base,
      id: 'rec-empty',
      content_sha256: '',
      storage_id: '',
      byte_size: 0
    })
    const audioBlob = await env.store.writeBlob(tinyWAV(), 'wav')
    await env.store.upsertDocument({
      ...base,
      id: 'rec-audio',
      title: 'Disabled audio',
      file_name: 'a.wav',
      kind: 'audio',
      mime: 'audio/wav',
      content_sha256: audioBlob.sha256,
      storage_id: audioBlob.storageId,
      byte_size: audioBlob.byteSize
    })

    await env.service.recoverPendingTranscriptions()
    const valid = await waitForValue(async () => {
      const row = await env.store.getDocument('rec-valid')
      return row.status === 'completed' ? row : undefined
    })
    assert.equal(visionCalls, 1)
    assert.equal(JSON.parse(valid.meta_json).vision.description, 'recovered image description')
    assert.equal((await env.store.getDocument('rec-failed')).status, 'pending_transcribe')
    assert.equal(JSON.parse((await env.store.getDocument('rec-failed')).meta_json).vision.status, 'failed')
    assert.equal((await env.store.getDocument('rec-empty')).status, 'pending_transcribe')
    assert.equal((await env.store.getDocument('rec-audio')).status, 'pending_transcribe')
  } finally {
    env.cleanup()
  }
})

test('multimodal review: audio data URI mime pairs and strict MPEG/ADTS syncwords', async () => {
  const env = setup()
  try {
    const cases = [
      ['wav', 'audio/wav', 'audio/wav'],
      ['flac', 'audio/flac', 'audio/flac'],
      ['aac', 'audio/aac', 'audio/aac'],
      ['webm', 'audio/webm', 'audio/webm'],
      ['ogg', 'audio/opus', 'audio/ogg'],
      ['m4a', 'audio/x-m4a', 'audio/mp4']
    ]
    let index = 0
    for (const [kind, mime, expectedMime] of cases) {
      index += 1
      const bytes = audioSample(kind, index)
      const result = await env.service.ingestAudio({
        id: `uri-${kind}`,
        kbId: 'kb1',
        base64: `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`,
        transcript: `data uri audio ${kind} body`
      })
      assert.equal(result.doc.kind, 'audio')
      assert.equal(result.doc.status, 'completed')
      assert.equal(result.doc.mime, expectedMime)
    }
    await assert.rejects(
      env.service.ingestAudio({
        kbId: 'kb1',
        fileName: 'mismatch.wav',
        base64: `data:audio/mpeg;base64,${Buffer.from(tinyWAV()).toString('base64')}`
      }),
      /does not match/
    )
    const badSync = new Uint8Array([0xff, 0xe4, 0x00, 0x00])
    assert.notEqual(detectMagic(badSync), 'mp3')
    assert.notEqual(detectMagic(badSync), 'aac')
    assert.throws(() => assertSafeUpload('bad.mp3', badSync), SecurityError)
    assert.throws(() => assertSafeUpload('bad.aac', badSync), SecurityError)
    assert.equal(detectMagic(new Uint8Array([0xff, 0xf1, 0x50, 0x80])), 'aac')
    assert.equal(detectMagic(new Uint8Array([0xff, 0xfb, 0x90, 0x00])), 'mp3')
    assert.equal(assertSafeUpload('ok.aac', new Uint8Array([0xff, 0xf1, 0x50, 0x80])).kind, 'audio')
    assert.equal(assertSafeUpload('ok.mp3', new Uint8Array([0xff, 0xfb, 0x90, 0x00])).kind, 'audio')
  } finally {
    env.cleanup()
  }
})

test('multimodal review: transcript limit fits meta_json, no orphan blob, listen output clips, commit overflow records failure', async () => {
  const clipped = deferred()
  const env = setup({
    listen: async () => {
      clipped.resolve()
      return { text: `heard ${'x'.repeat(MAX_AUDIO_TRANSCRIPT_CHARS + 5000)}` }
    }
  })
  try {
    const auto = await env.service.ingestAudio({
      id: 'clip-audio',
      kbId: 'kb1',
      fileName: 'clip.wav',
      base64: Buffer.from(audioSample('wav', 11)).toString('base64')
    })
    assert.equal(auto.doc.status, 'pending_transcribe')
    await clipped.promise
    const done = await waitForValue(async () => {
      const row = await env.store.getDocument('clip-audio')
      return row.status === 'completed' ? row : undefined
    })
    const meta = JSON.parse(done.meta_json)
    assert.equal(meta.audio.transcript.length, MAX_AUDIO_TRANSCRIPT_CHARS)
    assert.ok(meta.audio.transcript.startsWith('heard'))
    assert.ok(Buffer.byteLength(done.meta_json) <= 64 * 1024)
    assert.ok((await env.service.search({ kbId: 'kb1', query: 'heard', mode: 'keyword' })).hits.some((h) => h.docId === 'clip-audio'))

    const control = '\u0001'
    const tags = Array.from({ length: 20 }, (_, i) => `t${String(i).padStart(2, '0')}${control.repeat(61)}`)
    const worst = await env.service.ingestAudio({
      id: 'worst-audio',
      kbId: 'kb1',
      fileName: 'worst.wav',
      base64: Buffer.from(audioSample('wav', 12)).toString('base64'),
      caption: control.repeat(512),
      transcript: control.repeat(MAX_AUDIO_TRANSCRIPT_CHARS),
      summary: control.repeat(4000),
      tags
    })
    assert.equal(worst.doc.status, 'completed')
    const worstRow = await env.store.getDocument('worst-audio')
    assert.ok(Buffer.byteLength(worstRow.meta_json) <= 64 * 1024)

    const blobDir = join(env.dir, 'blobs')
    const before = readdirSync(blobDir).sort()
    await assert.rejects(
      env.service.ingestAudio({
        kbId: 'kb1',
        fileName: 'too-long.wav',
        base64: Buffer.from(audioSample('wav', 13)).toString('base64'),
        transcript: 'y'.repeat(MAX_AUDIO_TRANSCRIPT_CHARS + 1)
      }),
      /exceeds/
    )
    assert.deepEqual(readdirSync(blobDir).sort(), before)
  } finally {
    env.cleanup()
  }

  const overflowWarnings = []
  const overflowEnv = setup({
    vision: async () => ({ text: JSON.stringify({ description: 'valid description' }) }),
    logger: { warn: (message) => overflowWarnings.push(message) }
  })
  try {
    const blob = await overflowEnv.store.writeBlob(tinyPNG(), 'png')
    await overflowEnv.store.upsertDocument({
      id: 'overflow-img',
      kb_id: 'kb1',
      title: 'Overflow Image',
      file_name: 'overflow.png',
      source_path: '',
      folder_path: '',
      content_sha256: blob.sha256,
      storage_id: blob.storageId,
      kind: 'image',
      parent_doc_id: null,
      anchor_chunk_index: -1,
      mime: 'image/png',
      byte_size: blob.byteSize,
      width: null,
      height: null,
      status: 'pending_transcribe',
      error_message: null,
      chunk_count: 0,
      char_count: 0,
      toc_json: '[]',
      meta_json: JSON.stringify({ padding: 'p'.repeat(70_000) }),
      doc_date: null,
      effective_from: null,
      effective_until: null,
      created_at: 1,
      updated_at: 1
    })
    const queued = await overflowEnv.service.transcribe({ docId: 'overflow-img' })
    assert.equal(queued.queued, 1)
    const failed = await waitForValue(async () => {
      const row = await overflowEnv.store.getDocument('overflow-img')
      return JSON.parse(row.meta_json).vision?.status === 'failed' ? row : undefined
    })
    assert.equal(failed.status, 'pending_transcribe')
    assert.equal(failed.chunk_count, 0)
    assert.ok(Buffer.byteLength(failed.meta_json) <= 64 * 1024)
    assert.match(JSON.parse(failed.meta_json).vision.error, /meta exceeds|65536/)
  } finally {
    overflowEnv.cleanup()
  }
})

test('multimodal review: partial inline asset updates preserve unspecified description/ocr fields', async () => {
  const env = setup()
  try {
    const png64 = Buffer.from(tinyPNG()).toString('base64')
    await env.service.ingestText({
      id: 'partial-p1',
      kbId: 'kb1',
      title: 'Partial One',
      content: '# One\n\nfirst parent body',
      images: [
        {
          assetId: 'child-partial',
          base64: png64,
          description: 'first partial description',
          ocrText: 'first partial ocr',
          tags: ['one']
        }
      ]
    })
    let child = await env.store.getDocument('child-partial')
    assert.equal(JSON.parse(child.meta_json).vision.description, 'first partial description')
    assert.equal(JSON.parse(child.meta_json).vision.ocrText, 'first partial ocr')
    assert.equal(child.status, 'completed')

    await env.service.ingestText({
      id: 'partial-p2',
      kbId: 'kb1',
      title: 'Partial Two',
      content: '# Two\n\nsecond parent body',
      images: [{ assetId: 'child-partial', description: 'second partial description' }]
    })
    child = await env.store.getDocument('child-partial')
    let meta = JSON.parse(child.meta_json)
    assert.equal(meta.vision.description, 'second partial description')
    assert.equal(meta.vision.ocrText, 'first partial ocr')
    assert.deepEqual(meta.vision.tags, ['one'])
    assert.equal(child.status, 'completed')

    await env.service.ingestText({
      id: 'partial-p3',
      kbId: 'kb1',
      title: 'Partial Three',
      content: '# Three\n\nthird parent body',
      images: [{ assetId: 'child-partial', tags: ['two'] }]
    })
    child = await env.store.getDocument('child-partial')
    meta = JSON.parse(child.meta_json)
    assert.equal(meta.vision.description, 'second partial description')
    assert.equal(meta.vision.ocrText, 'first partial ocr')
    assert.deepEqual(meta.vision.tags, ['two'])
    assert.deepEqual(meta.tags, ['one', 'two'])
    assert.equal(child.status, 'completed')
  } finally {
    env.cleanup()
  }
})

test('multimodal review: audio documents reject text edits and report editable false', async () => {
  const env = setup()
  try {
    const ingested = await env.service.ingestAudio({
      id: 'edit-audio',
      kbId: 'kb1',
      fileName: 'edit.wav',
      base64: Buffer.from(audioSample('wav', 21)).toString('base64'),
      transcript: 'original audio transcript text'
    })
    assert.equal(ingested.doc.status, 'completed')
    const editable = await env.service.getEditableDocument('edit-audio')
    assert.equal(editable.editable, false)
    assert.equal(editable.content, '')
    await assert.rejects(
      env.service.updateDocContent({ docId: 'edit-audio', content: 'replace audio' }),
      /cannot be edited/
    )
    await assert.rejects(
      env.service.appendDoc({ docId: 'edit-audio', content: 'append audio' }),
      /cannot be edited/
    )
    const row = await env.store.getDocument('edit-audio')
    const meta = JSON.parse(row.meta_json)
    assert.equal(meta.audio.transcript, 'original audio transcript text')
    assert.ok(row.chunk_count > 0)
  } finally {
    env.cleanup()
  }
})

test('multimodal review: child update during parent vectorPending restarts full vector sync with new note', async () => {
  const embedCalls = []
  const gate = deferred()
  let released = false
  const embed = async (texts) => {
    embedCalls.push([...texts])
    if (!released) await gate.promise
    return texts.map((text) => (text.includes('new race description') ? [1, 0, 0] : [0, 1, 0]))
  }
  const env = setup({
    embed,
    settings: { vectorAutoEnabled: true, vectorDocsThreshold: 1, vectorCharsThreshold: 0 }
  })
  try {
    await env.service.ingestText({
      id: 'race-parent',
      kbId: 'kb1',
      title: 'Race Parent',
      content: '# Race\n\nparent body for vector race',
      images: [
        {
          base64: `data:image/png;base64,${Buffer.from(tinyPNG()).toString('base64')}`,
          caption: 'race child',
          description: 'old race description'
        }
      ]
    })
    await waitForValue(() => embedCalls.length === 1)
    const child = (await env.store.listChildAssets('race-parent'))[0]
    assert.ok(child)
    const parentPending = await env.store.getDocument('race-parent')
    assert.equal(JSON.parse(parentPending.meta_json).vectorPending, true)

    await env.service.updateMeta({ docId: child.id, description: 'new race description' })
    released = true
    gate.resolve()
    const settled = await waitForValue(async () => {
      const row = await env.store.getDocument('race-parent')
      const meta = JSON.parse(row.meta_json)
      return meta.vectorIndexed === true && meta.vectorPending === undefined ? row : undefined
    })
    assert.equal(settled.status, 'completed')
    assert.ok(embedCalls.length >= 2)
    assert.ok(
      embedCalls
        .slice(1)
        .some((texts) => texts.some((text) => text.includes('new race description')))
    )
    const vectors = [...env.vector.ns('kb:kb1').values()]
    assert.ok(vectors.some((item) => item.embedding[0] === 1))
  } finally {
    env.cleanup()
  }
})

test('multimodal review: tags-only updateMeta syncs media tags and rebuilds searchable synthetic chunks', async () => {
  const env = setup()
  try {
    await env.service.ingestImage({
      id: 'tag-image',
      kbId: 'kb1',
      base64: Buffer.from(tinyPNG()).toString('base64'),
      title: 'Tag Image',
      description: 'tag image description body',
      tags: ['oldimage']
    })
    const updatedImage = await env.service.updateMeta({ docId: 'tag-image', tags: ['zugzwang'] })
    const imageMeta = JSON.parse(updatedImage.meta_json)
    assert.deepEqual(imageMeta.vision.tags, ['zugzwang'])
    assert.deepEqual(imageMeta.tags, ['zugzwang'])
    assert.equal(updatedImage.status, 'completed')
    assert.ok((await env.service.search({ kbId: 'kb1', query: 'zugzwang', mode: 'keyword' })).hits.some((h) => h.docId === 'tag-image'))
    assert.deepEqual((await env.store.listChunks('tag-image')).map((chunk) => chunk.content).join('\n').includes('zugzwang'), true)
    const view = (await env.service.listAssets('kb1')).find((item) => item.id === 'tag-image')
    assert.deepEqual(view.tags, ['zugzwang'])

    await env.service.ingestAudio({
      id: 'tag-audio',
      kbId: 'kb1',
      fileName: 'tag.wav',
      base64: Buffer.from(audioSample('wav', 31)).toString('base64'),
      title: 'Tag Audio',
      transcript: 'tag audio description body',
      tags: ['oldaudio']
    })
    const updatedAudio = await env.service.updateMeta({ docId: 'tag-audio', tags: ['zephyr'] })
    const audioMeta = JSON.parse(updatedAudio.meta_json)
    assert.deepEqual(audioMeta.audio.tags, ['zephyr'])
    assert.deepEqual(audioMeta.tags, ['zephyr'])
    assert.equal(updatedAudio.status, 'completed')
    assert.ok((await env.service.search({ kbId: 'kb1', query: 'zephyr', mode: 'keyword' })).hits.some((h) => h.docId === 'tag-audio'))

    await env.service.ingestText({
      id: 'tag-parent',
      kbId: 'kb1',
      title: 'Tag Parent',
      content: '# Tag Parent\n\nchild tag anchor body',
      images: [
        {
          base64: `data:image/png;base64,${Buffer.from(tinyPNG()).toString('base64')}`,
          caption: 'tag child',
          description: 'child tag description',
          tags: ['oldchild']
        }
      ]
    })
    const child = (await env.store.listChildAssets('tag-parent'))[0]
    assert.ok(child)
    const updatedChild = await env.service.updateMeta({ docId: child.id, tags: ['kidtag'] })
    const childMeta = JSON.parse(updatedChild.meta_json)
    assert.deepEqual(childMeta.vision.tags, ['kidtag'])
    assert.deepEqual(childMeta.tags, ['kidtag'])
    const childAssets = await env.service.listAssets('kb1', 'tag-parent')
    assert.deepEqual(childAssets[0].tags, ['kidtag'])
  } finally {
    env.cleanup()
  }
})

test('multimodal review: host bindings honor abort signals and reject error finishes', async () => {
  const png = tinyPNG()
  const req = {
    bytes: png,
    mimeType: 'image/png',
    fileName: 'bind.png',
    model: '',
    prompt: 'describe'
  }
  const errorFinishCtx = {
    get(name) {
      return name === 'chatluna'
        ? {
            chat: () => ({
              text: 'partial output',
              finish: { kind: 'error' }
            })
          }
        : undefined
    }
  }
  await assert.rejects(bindVision(errorFinishCtx)(req), /failed: error/)
  const stringAbortCtx = {
    get(name) {
      return name === 'chatluna'
        ? {
            chat: () => ({
              text: 'partial output',
              finish: 'aborted'
            })
          }
        : undefined
    }
  }
  await assert.rejects(bindVision(stringAbortCtx)(req), /failed: aborted/)

  let capturedOptions
  let abortReason
  let settleRun
  const abortableRun = {
    then(resolve) {
      settleRun = resolve
    },
    abort(reason) {
      abortReason = reason
      settleRun?.({ text: 'late success', finish: 'stop' })
    }
  }
  const abortVisionCtx = {
    get(name) {
      return name === 'chatluna'
        ? {
            chat: (options) => {
              capturedOptions = options
              return abortableRun
            }
          }
        : undefined
    }
  }
  const controller = new AbortController()
  const visionPromise = bindVision(abortVisionCtx)({ ...req, signal: controller.signal })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(capturedOptions.model, '@vision')
  assert.equal(capturedOptions.cache, false)
  assert.equal(capturedOptions.timeout.total, 45_000)
  controller.abort()
  await assert.rejects(visionPromise, /aborted/)
  assert.equal(abortReason, 'aborted')

  const fallbackGate = deferred()
  let fallbackCalls = 0
  let fallbackBindOptions
  let fallbackInput
  const fallbackCtx = {
    get(name) {
      if (name === 'chatluna') return {}
      if (name !== 'ai') return undefined
      return {
        chat: () => ({
          bind: (options) => {
            fallbackBindOptions = options
            return {
              call: (input) => {
                fallbackCalls += 1
                fallbackInput = input
                return fallbackGate.promise
              }
            }
          }
        })
      }
    }
  }
  const countTimeouts = () =>
    process.getActiveResourcesInfo().filter((resource) => resource === 'Timeout').length
  const fallbackController = new AbortController()
  const fallbackTimeoutsBefore = countTimeouts()
  const fallbackPromise = bindVision(fallbackCtx)({ ...req, signal: fallbackController.signal })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(fallbackCalls, 1)
  assert.equal(fallbackBindOptions.signal, fallbackController.signal)
  assert.equal(fallbackBindOptions.timeout.total, 45_000)
  assert.equal(fallbackInput.messages[0].content[0].text, 'describe')
  const fallbackAbortStart = Date.now()
  fallbackController.abort()
  await assert.rejects(fallbackPromise, /aborted/u)
  assert.ok(Date.now() - fallbackAbortStart < 1000, 'fallback abort must reject promptly')
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(countTimeouts(), fallbackTimeoutsBefore)

  const unhandled = []
  const onUnhandled = (reason) => {
    unhandled.push(reason)
  }
  process.on('unhandledRejection', onUnhandled)
  try {
    fallbackGate.reject(new Error('late host failure'))
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(unhandled, [])
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }

  const preAborted = new AbortController()
  preAborted.abort()
  let preAbortedCalls = 0
  const preAbortedCtx = {
    get(name) {
      if (name === 'chatluna') return {}
      if (name !== 'ai') return undefined
      return {
        chat: () => ({
          bind: () => ({
            call: () => {
              preAbortedCalls += 1
              return new Promise(() => {})
            }
          })
        })
      }
    }
  }
  const preAbortedTimeoutsBefore = countTimeouts()
  await assert.rejects(
    bindVision(preAbortedCtx)({ ...req, signal: preAborted.signal }),
    /aborted/u
  )
  assert.equal(preAbortedCalls, 0)
  assert.equal(countTimeouts(), preAbortedTimeoutsBefore)

  const fallbackSuccessCtx = {
    get(name) {
      if (name === 'chatluna') return {}
      if (name !== 'ai') return undefined
      return {
        chat: () => ({
          bind: async () => ({
            call: async function* () {
              yield { type: 'block-end', block: { type: 'text', text: 'fallback vision text' } }
            }
          })
        })
      }
    }
  }
  const fallbackSuccess = await bindVision(fallbackSuccessCtx)(req)
  assert.equal(fallbackSuccess.text, 'fallback vision text')
  assert.equal(fallbackSuccess.model, '@vision')

  for (const [reason, pattern] of [
    [{ kind: 'error' }, /failed: error/u],
    [{ kind: 'aborted' }, /failed: aborted/u],
    ['error', /failed: error/u]
  ]) {
    const finishCtx = {
      get(name) {
        if (name === 'chatluna') return {}
        if (name !== 'ai') return undefined
        return {
          chat: () => ({
            bind: async () => ({
              call: async function* () {
                yield { type: 'text', text: 'partial fallback text' }
                yield { type: 'finish', reason }
              }
            })
          })
        }
      }
    }
    await assert.rejects(bindVision(finishCtx)(req), pattern)
  }

  const chatStreamRun = {
    async *[Symbol.asyncIterator]() {
      yield { type: 'text', text: 'partial chat text' }
      yield { type: 'finish', reason: { kind: 'aborted' } }
    }
  }
  const chatStreamCtx = {
    get(name) {
      return name === 'chatluna' ? { chat: () => chatStreamRun } : undefined
    }
  }
  await assert.rejects(bindVision(chatStreamCtx)(req), /failed: aborted/u)

  const listenFinishCtx = {
    get(name) {
      return name === 'chatluna'
        ? {
            listen: async () => ({
              text: 'partial listen text',
              finish: { kind: 'error' }
            })
          }
        : undefined
    }
  }
  await assert.rejects(
    bindListen(listenFinishCtx)({
      bytes: tinyWAV(),
      mimeType: 'audio/wav',
      fileName: 'finish-error.wav',
      model: ''
    }),
    /failed: error/u
  )
  const listenStreamCtx = {
    get(name) {
      return name === 'chatluna'
        ? {
            listen: async () => ({
              async *[Symbol.asyncIterator]() {
                yield { type: 'text', text: 'partial listen stream' }
                yield { type: 'finish', reason: 'aborted' }
              }
            })
          }
        : undefined
    }
  }
  await assert.rejects(
    bindListen(listenStreamCtx)({
      bytes: tinyWAV(),
      mimeType: 'audio/wav',
      fileName: 'finish-aborted.wav',
      model: ''
    }),
    /failed: aborted/u
  )

  let pendingBindCalls = 0
  const pendingBindCtx = {
    get(name) {
      if (name === 'chatluna') return {}
      if (name !== 'ai') return undefined
      return {
        chat: () => ({
          bind: () => {
            pendingBindCalls += 1
            return new Promise(() => {})
          }
        })
      }
    }
  }
  const pendingBindController = new AbortController()
  const bindTimeoutsBefore = countTimeouts()
  const pendingBindPromise = bindVision(pendingBindCtx)({ ...req, signal: pendingBindController.signal })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(pendingBindCalls, 1)
  pendingBindController.abort()
  await assert.rejects(pendingBindPromise, /aborted/u)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(countTimeouts(), bindTimeoutsBefore)

  const listenGate = deferred()
  let listenOptions
  const listenCtx = {
    get(name) {
      return name === 'chatluna'
        ? {
            listen: (_buffer, options) => {
              listenOptions = options
              return listenGate.promise
            }
          }
        : undefined
    }
  }
  const listenController = new AbortController()
  const listenPromise = bindListen(listenCtx)({
    bytes: tinyWAV(),
    mimeType: 'audio/wav',
    fileName: 'bind.wav',
    model: '',
    signal: listenController.signal
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(listenOptions.model, '@listen')
  assert.equal(listenOptions.signal, listenController.signal)
  listenController.abort()
  await assert.rejects(listenPromise, /aborted/)
  listenGate.resolve({ text: 'late listen result' })
  await new Promise((resolve) => setImmediate(resolve))
})

test('multimodal review: extensionless audio URLs use MIME fallback table', async () => {
  let current = { contentType: 'audio/wav', bytes: tinyWAV() }
  const env = setup({
    safeFetchOptions: {
      requestImpl: async () => fakeTransportResponse(200, { 'content-type': current.contentType }, [current.bytes]),
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }]
    }
  })
  try {
    const cases = [
      ['wav', 'audio/wav', 'audio.wav', 'audio/wav'],
      ['mp3', 'audio/mpeg', 'audio.mp3', 'audio/mpeg'],
      ['m4a', 'audio/x-m4a', 'audio.m4a', 'audio/mp4'],
      ['m4a', 'audio/m4a', 'audio.m4a', 'audio/mp4'],
      ['ogg', 'audio/opus', 'audio.opus', 'audio/ogg'],
      ['flac', 'audio/x-flac', 'audio.flac', 'audio/flac'],
      ['wav', 'audio/wave', 'audio.wav', 'audio/wav'],
      ['aac', 'audio/aac', 'audio.aac', 'audio/aac'],
      ['webm', 'audio/webm', 'audio.webm', 'audio/webm']
    ]
    let index = 0
    for (const [kind, contentType, expectedFileName, expectedMime] of cases) {
      index += 1
      current = { contentType, bytes: audioSample(kind, 40 + index) }
      const result = await env.service.ingestUrl({
        kbId: 'kb1',
        url: `https://safe.test/media/${index}`,
        transcript: `extensionless audio case ${index}`
      })
      assert.equal(result.doc.kind, 'audio')
      assert.equal(result.doc.status, 'completed')
      assert.equal(result.doc.fileName, expectedFileName)
      assert.equal(result.doc.mime, expectedMime)
    }
  } finally {
    env.cleanup()
  }
})

test('multimodal review: force kb transcribe skips completed text PDFs without vision meta', async () => {
  let visionCalls = 0
  let listenCalls = 0
  const env = setup({
    vision: async () => {
      visionCalls += 1
      return { text: JSON.stringify({ description: 'force vision description' }) }
    },
    listen: async () => {
      listenCalls += 1
      return { text: 'force listen transcript' }
    }
  })
  try {
    const pdfBlob = await env.store.writeBlob(new TextEncoder().encode('%PDF-1.4\nhello pdf'), 'pdf')
    const pngBlob = await env.store.writeBlob(tinyPNG(), 'png')
    const wavBlob = await env.store.writeBlob(audioSample('wav', 51), 'wav')
    const base = {
      kb_id: 'kb1',
      source_path: '',
      folder_path: '',
      width: null,
      height: null,
      error_message: null,
      chunk_count: 0,
      char_count: 0,
      toc_json: '[]',
      parent_doc_id: null,
      anchor_chunk_index: -1,
      doc_date: null,
      effective_from: null,
      effective_until: null,
      created_at: 1,
      updated_at: 1
    }
    await env.store.upsertDocument({
      ...base,
      id: 'pdf-text',
      title: 'Text PDF',
      file_name: 'text.pdf',
      content_sha256: pdfBlob.sha256,
      storage_id: pdfBlob.storageId,
      kind: 'pdf',
      mime: 'application/pdf',
      byte_size: pdfBlob.byteSize,
      status: 'completed',
      meta_json: '{}'
    })
    await env.store.upsertDocument({
      ...base,
      id: 'pdf-pending',
      title: 'Pending PDF',
      file_name: 'pending.pdf',
      content_sha256: pdfBlob.sha256,
      storage_id: pdfBlob.storageId,
      kind: 'pdf',
      mime: 'application/pdf',
      byte_size: pdfBlob.byteSize,
      status: 'pending_transcribe',
      meta_json: '{}'
    })
    await env.store.upsertDocument({
      ...base,
      id: 'pdf-vision',
      title: 'Vision PDF',
      file_name: 'vision.pdf',
      content_sha256: pdfBlob.sha256,
      storage_id: pdfBlob.storageId,
      kind: 'pdf',
      mime: 'application/pdf',
      byte_size: pdfBlob.byteSize,
      status: 'completed',
      meta_json: JSON.stringify({
        vision: { description: 'prior', source: 'vision', status: 'failed', updatedAt: 1, error: 'x' }
      })
    })
    await env.store.upsertDocument({
      ...base,
      id: 'img-done',
      title: 'Done Image',
      file_name: 'done.png',
      content_sha256: pngBlob.sha256,
      storage_id: pngBlob.storageId,
      kind: 'image',
      mime: 'image/png',
      byte_size: pngBlob.byteSize,
      status: 'completed',
      meta_json: JSON.stringify({
        vision: { description: 'done image', source: 'vision', status: 'done', updatedAt: 1 }
      })
    })
    await env.store.upsertDocument({
      ...base,
      id: 'audio-done',
      title: 'Done Audio',
      file_name: 'done.wav',
      content_sha256: wavBlob.sha256,
      storage_id: wavBlob.storageId,
      kind: 'audio',
      mime: 'audio/wav',
      byte_size: wavBlob.byteSize,
      status: 'completed',
      meta_json: JSON.stringify({
        audio: { transcript: 'done audio', source: 'listen', status: 'done', updatedAt: 1 }
      })
    })
    const queued = await env.service.transcribe({ kbId: 'kb1', force: true })
    assert.equal(queued.docIds.includes('pdf-text'), false)
    assert.deepEqual([...queued.docIds].sort(), ['audio-done', 'img-done', 'pdf-pending', 'pdf-vision'])
    assert.equal(queued.queued, 4)
    await waitForValue(() => visionCalls >= 3 && listenCalls === 1)
  } finally {
    env.cleanup()
  }
})

test('multimodal review: vision input size limits reject oversized image/pdf without calling host', async () => {
  let visionCalls = 0
  const env = setup({
    vision: async () => {
      visionCalls += 1
      return { text: JSON.stringify({ description: 'should never run' }) }
    }
  })
  try {
    assert.equal(MAX_VISION_IMAGE_BYTES, 5 * 1024 * 1024)
    assert.equal(MAX_VISION_PDF_BYTES, 10 * 1024 * 1024)
    const bigImage = new Uint8Array(MAX_VISION_IMAGE_BYTES + 1)
    bigImage.set(tinyPNG().slice(0, 24), 0)
    const ingested = await env.service.ingestFile({
      id: 'big-image',
      kbId: 'kb1',
      fileName: 'big.png',
      bytes: bigImage
    })
    assert.equal(ingested.doc.status, 'pending_transcribe')
    assert.equal(visionCalls, 0)
    const row = await env.store.getDocument('big-image')
    const meta = JSON.parse(row.meta_json)
    assert.equal(meta.vision.status, 'failed')
    assert.match(meta.vision.error, /exceeds vision size limit/)
    assert.equal(row.chunk_count, 0)
    const manual = await env.service.transcribe({ docId: 'big-image' })
    assert.equal(manual.queued, 0)
    assert.equal(visionCalls, 0)

    const pdfBlob = await env.store.writeBlob(new TextEncoder().encode('%PDF-1.4\n'), 'pdf')
    await env.store.upsertDocument({
      id: 'big-pdf',
      kb_id: 'kb1',
      title: 'Big PDF',
      file_name: 'big.pdf',
      source_path: '',
      folder_path: '',
      content_sha256: pdfBlob.sha256,
      storage_id: pdfBlob.storageId,
      kind: 'pdf',
      parent_doc_id: null,
      anchor_chunk_index: -1,
      mime: 'application/pdf',
      byte_size: MAX_VISION_PDF_BYTES + 1,
      width: null,
      height: null,
      status: 'pending_transcribe',
      error_message: null,
      chunk_count: 0,
      char_count: 0,
      toc_json: '[]',
      meta_json: '{}',
      doc_date: null,
      effective_from: null,
      effective_until: null,
      created_at: 1,
      updated_at: 1
    })
    const pdfQueued = await env.service.transcribe({ docId: 'big-pdf', force: true })
    assert.equal(pdfQueued.queued, 0)
    assert.equal(visionCalls, 0)
    const pdfRow = await env.store.getDocument('big-pdf')
    assert.equal(pdfRow.status, 'pending_transcribe')
    assert.match(JSON.parse(pdfRow.meta_json).vision.error, /exceeds vision size limit/)
  } finally {
    env.cleanup()
  }
})

test('multimodal review: failure errors are redacted before meta and warnings', async () => {
  const warnings = []
  const env = setup({
    logger: {
      warn: (message) => warnings.push(message)
    },
    vision: async () => {
      throw new Error('upstream failed: Authorization: Bearer secretbearer123456 sk-abcdefghijklmnopqrstuvwx')
    }
  })
  try {
    await env.service.ingestImage({
      id: 'redact-fail-img',
      kbId: 'kb1',
      base64: Buffer.from(tinyPNG()).toString('base64')
    })
    const row = await waitForValue(async () => {
      const current = await env.store.getDocument('redact-fail-img')
      return JSON.parse(current.meta_json).vision?.status === 'failed' ? current : undefined
    })
    const meta = JSON.parse(row.meta_json)
    assert.equal(row.status, 'pending_transcribe')
    assert.ok(meta.vision.error.includes('[REDACTED:TOKEN]'))
    assert.ok(meta.vision.error.includes('[REDACTED:API_KEY]'))
    assert.equal(meta.vision.error.includes('secretbearer123456'), false)
    assert.equal(meta.vision.error.includes('sk-abcdefghijklmnopqrstuvwx'), false)
    assert.ok(warnings.length > 0)
    for (const warning of warnings) {
      assert.equal(warning.includes('secretbearer123456'), false)
      assert.equal(warning.includes('sk-abcdefghijklmnopqrstuvwx'), false)
    }
  } finally {
    env.cleanup()
  }
})

test('multimodal review: title and tags updates preserve pending auto transcription', async () => {
  const visionGates = []
  let visionCalls = 0
  const listenGates = []
  let listenCalls = 0
  const env = setup({
    vision: async () => {
      const callIndex = visionCalls
      visionCalls += 1
      const gate = deferred()
      visionGates.push(gate)
      await gate.promise
      return { text: JSON.stringify({ description: `automatic image vision ${callIndex}` }) }
    },
    listen: async () => {
      const callIndex = listenCalls
      listenCalls += 1
      const gate = deferred()
      listenGates.push(gate)
      await gate.promise
      return { text: `automatic audio transcript ${callIndex}` }
    }
  })
  try {
    const pngBase64 = Buffer.from(tinyPNG()).toString('base64')
    await env.service.ingestImage({
      id: 'pending-title-image',
      kbId: 'kb1',
      base64: pngBase64,
      title: 'Original Pending Image'
    })
    await waitForValue(() => visionCalls === 1)
    const renamed = await env.service.updateDoc({
      docId: 'pending-title-image',
      title: 'Renamed Pending Image'
    })
    assert.equal(renamed.status, 'pending_transcribe')
    const tagged = await env.service.updateMeta({
      docId: 'pending-title-image',
      tags: ['metatag']
    })
    assert.equal(tagged.status, 'pending_transcribe')
    const pendingMeta = JSON.parse((await env.store.getDocument('pending-title-image')).meta_json)
    assert.deepEqual(pendingMeta.tags, ['metatag'])
    assert.deepEqual(pendingMeta.vision.tags, ['metatag'])

    await env.service.ingestAudio({
      id: 'pending-tag-audio',
      kbId: 'kb1',
      fileName: 'pending-tag.wav',
      base64: Buffer.from(audioSample('wav', 81)).toString('base64'),
      title: 'Pending Tag Audio'
    })
    await env.service.updateMeta({ docId: 'pending-tag-audio', tags: ['queuedtag'] })
    assert.equal(listenCalls, 0)
    const queuedAudio = await env.store.getDocument('pending-tag-audio')
    assert.equal(queuedAudio.status, 'pending_transcribe')
    assert.deepEqual(JSON.parse(queuedAudio.meta_json).audio.tags, ['queuedtag'])

    visionGates[0].resolve()
    await waitForValue(async () => (await env.store.getDocument('pending-title-image')).status === 'completed')
    await waitForValue(() => listenCalls === 1)
    const audioRunning = await env.service.updateDoc({
      docId: 'pending-tag-audio',
      title: 'Renamed Pending Audio'
    })
    assert.equal(audioRunning.status, 'pending_transcribe')
    const audioTaggedWhileRunning = await env.service.updateMeta({
      docId: 'pending-tag-audio',
      tags: ['audiotag']
    })
    assert.equal(audioTaggedWhileRunning.status, 'pending_transcribe')
    listenGates[0].resolve()
    await waitForValue(async () => (await env.store.getDocument('pending-tag-audio')).status === 'completed')

    const imageRow = await env.store.getDocument('pending-title-image')
    const imageMeta = JSON.parse(imageRow.meta_json)
    assert.equal(imageMeta.vision.description, 'automatic image vision 0')
    assert.deepEqual(imageMeta.tags, ['metatag'])
    assert.deepEqual(imageMeta.vision.tags, ['metatag'])
    assert.equal(visionCalls, 1)
    assert.ok(
      (await env.store.listChunks('pending-title-image')).some((chunk) =>
        chunk.context_prefix.includes('Renamed Pending Image')
      )
    )
    assert.ok(
      (await env.service.search({ kbId: 'kb1', query: 'automatic image vision', mode: 'keyword' })).hits.some(
        (hit) => hit.docId === 'pending-title-image'
      )
    )

    const audioRow = await env.store.getDocument('pending-tag-audio')
    const audioMeta = JSON.parse(audioRow.meta_json)
    assert.equal(audioMeta.audio.transcript, 'automatic audio transcript 0')
    assert.deepEqual(audioMeta.audio.tags, ['audiotag'])
    assert.ok(audioMeta.tags.includes('audiotag'))
    assert.equal(listenCalls, 1)
    assert.ok(
      (await env.store.listChunks('pending-tag-audio')).some((chunk) =>
        chunk.context_prefix.includes('Renamed Pending Audio')
      )
    )
    assert.ok(
      (await env.service.search({ kbId: 'kb1', query: 'automatic audio transcript', mode: 'keyword' })).hits.some(
        (hit) => hit.docId === 'pending-tag-audio'
      )
    )

    await env.service.ingestText({
      id: 'pending-child-parent',
      kbId: 'kb1',
      title: 'Pending Child Parent',
      content: '# Pending Child\n\nparent anchor body',
      images: [{ base64: `data:image/png;base64,${pngBase64}` }]
    })
    await waitForValue(() => visionCalls === 2)
    const child = (await env.store.listChildAssets('pending-child-parent'))[0]
    assert.ok(child)
    const childTagged = await env.service.updateMeta({
      docId: child.id,
      tags: ['childtag'],
      title: 'Pending Child Renamed'
    })
    assert.equal(childTagged.status, 'pending_transcribe')
    visionGates[1].resolve()
    await waitForValue(async () => (await env.store.getDocument(child.id)).status === 'completed')
    const childRow = await env.store.getDocument(child.id)
    const childMeta = JSON.parse(childRow.meta_json)
    assert.equal(childMeta.vision.description, 'automatic image vision 1')
    assert.ok(childMeta.tags.includes('childtag'))
    assert.ok(childMeta.vision.tags.includes('childtag'))
    assert.equal(visionCalls, 2)
    assert.ok(
      (await env.service.search({ kbId: 'kb1', query: 'automatic image vision', mode: 'keyword' })).hits.some(
        (hit) => hit.docId === 'pending-child-parent'
      )
    )
  } finally {
    env.cleanup()
  }
})

test('multimodal review: clearing media content requeues automatic transcription', async () => {
  const visionGate = deferred()
  const listenGate = deferred()
  let visionCalls = 0
  let listenCalls = 0
  const env = setup({
    vision: async () => {
      visionCalls += 1
      await visionGate.promise
      return { text: JSON.stringify({ description: 'requeued clear image description' }) }
    },
    listen: async () => {
      listenCalls += 1
      await listenGate.promise
      return { text: 'requeued clear audio transcript' }
    }
  })
  try {
    await env.service.ingestImage({
      id: 'clear-reimage',
      kbId: 'kb1',
      base64: Buffer.from(tinyPNG()).toString('base64'),
      description: 'manual description before clear'
    })
    assert.equal(visionCalls, 0)
    const clearedImage = await env.service.updateMeta({
      docId: 'clear-reimage',
      description: '',
      ocrText: ''
    })
    assert.equal(clearedImage.status, 'pending_transcribe')
    await waitForValue(() => visionCalls === 1)
    assert.equal((await env.store.getDocument('clear-reimage')).status, 'pending_transcribe')
    visionGate.resolve()
    await waitForValue(async () => (await env.store.getDocument('clear-reimage')).status === 'completed')
    assert.equal(visionCalls, 1)
    assert.ok(
      (await env.service.search({ kbId: 'kb1', query: 'requeued clear image', mode: 'keyword' })).hits.some(
        (hit) => hit.docId === 'clear-reimage'
      )
    )

    await env.service.ingestAudio({
      id: 'clear-reaudio',
      kbId: 'kb1',
      fileName: 'clear-reaudio.wav',
      base64: Buffer.from(audioSample('wav', 82)).toString('base64'),
      transcript: 'manual audio before clear'
    })
    assert.equal(listenCalls, 0)
    const clearedAudio = await env.service.updateMeta({
      docId: 'clear-reaudio',
      transcript: ''
    })
    assert.equal(clearedAudio.status, 'pending_transcribe')
    await waitForValue(() => listenCalls === 1)
    listenGate.resolve()
    await waitForValue(async () => (await env.store.getDocument('clear-reaudio')).status === 'completed')
    assert.equal(listenCalls, 1)
    assert.ok(
      (await env.service.search({ kbId: 'kb1', query: 'requeued clear audio', mode: 'keyword' })).hits.some(
        (hit) => hit.docId === 'clear-reaudio'
      )
    )
  } finally {
    env.cleanup()
  }
})

test('multimodal review: oversized image meta rejects before blob writes in all image paths', async () => {
  const env = setup()
  const controlText = '\u0001'
  const description = controlText.repeat(4000)
  const ocrText = controlText.repeat(8000)
  const blobFiles = () =>
    existsSync(join(env.dir, 'blobs')) ? readdirSync(join(env.dir, 'blobs')).sort() : []
  try {
    const beforeStandalone = blobFiles()
    await assert.rejects(
      env.service.ingestImage({
        id: 'overflow-standalone',
        kbId: 'kb1',
        base64: Buffer.from(tinyPNG()).toString('base64'),
        description,
        ocrText
      }),
      /meta exceeds/u
    )
    assert.deepEqual(blobFiles(), beforeStandalone)
    assert.equal(await env.store.getDocument('overflow-standalone'), undefined)

    const beforeInline = blobFiles()
    await assert.rejects(
      env.service.ingestText({
        id: 'overflow-parent',
        kbId: 'kb1',
        title: 'Overflow Parent',
        content: '# Overflow\n\nparent body',
        images: [
          {
            base64: `data:image/png;base64,${Buffer.from(tinyPNG()).toString('base64')}`,
            description,
            ocrText
          }
        ]
      }),
      /meta exceeds/u
    )
    assert.deepEqual(blobFiles(), beforeInline)
    assert.equal(await env.store.getDocument('overflow-parent'), undefined)

    const beforeFile = blobFiles()
    await assert.rejects(
      env.service.ingestFile({
        kbId: 'kb1',
        fileName: 'overflow.png',
        bytes: tinyPNG(),
        description,
        ocrText
      }),
      /meta exceeds/u
    )
    assert.deepEqual(blobFiles(), beforeFile)
  } finally {
    env.cleanup()
  }
})
