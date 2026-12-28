import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KbStore } from '../src/runtime/store.ts'
import { KbService } from '../src/service.ts'
import { createParserPool } from '../src/media/parsers/worker.ts'

const encoder = new TextEncoder()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitForValue(check, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > deadline) throw new Error('waitForValue timed out')
    await sleep(5)
  }
}

function delayFirstChunkLoad(store) {
  const original = store.listChunksForKb.bind(store)
  const captured = Promise.withResolvers()
  const gate = Promise.withResolvers()
  let delayed = false
  store.listChunksForKb = async (kbId) => {
    const rows = await original(kbId)
    if (!delayed) {
      delayed = true
      captured.resolve()
      await gate.promise
      return rows
    }
    return rows
  }
  return {
    captured: captured.promise,
    release: () => gate.resolve(),
    restore: () => {
      store.listChunksForKb = original
    }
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

function setup(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-v3-ingest-perf-'))
  const db = options.db ?? new MemoryDb()
  let idSeq = 0
  let clock = 1_000_000
  const store = new KbStore({
    db,
    blobsDir: join(dir, 'blobs'),
    now: () => ++clock,
    newId: () => `id-${++idSeq}`
  })
  const service = new KbService({
    store,
    kbs: [{ id: 'kb1', name: 'KB1', description: 'perf kb' }],
    defaultKbId: 'kb1',
    embeddingModel: 'test:embed',
    embeddingDim: 3,
    ...options
  })
  return {
    dir,
    db,
    store,
    service,
    cleanup() {
      service.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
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

/** Minimal stored (method 0) ZIP builder. */
function buildZip(entries) {
  const localParts = []
  const centralParts = []
  let offset = 0
  for (const entry of entries) {
    const name = encoder.encode(entry.name)
    const data = typeof entry.data === 'string' ? encoder.encode(entry.data) : entry.data
    const local = new Uint8Array(30 + name.length + data.length)
    const localView = new DataView(local.buffer)
    localView.setUint32(0, 0x04034b50, true)
    localView.setUint16(4, 20, true)
    localView.setUint16(6, 0, true)
    localView.setUint16(8, 0, true)
    localView.setUint16(10, 0, true)
    localView.setUint32(14, 0, true)
    localView.setUint32(18, data.length, true)
    localView.setUint32(22, data.length, true)
    localView.setUint16(26, name.length, true)
    localView.setUint16(28, 0, true)
    local.set(name, 30)
    local.set(data, 30 + name.length)

    const central = new Uint8Array(46 + name.length)
    const centralView = new DataView(central.buffer)
    centralView.setUint32(0, 0x02014b50, true)
    centralView.setUint16(4, 20, true)
    centralView.setUint16(6, 20, true)
    centralView.setUint16(8, 0, true)
    centralView.setUint16(10, 0, true)
    centralView.setUint32(16, 0, true)
    centralView.setUint32(20, data.length, true)
    centralView.setUint32(24, data.length, true)
    centralView.setUint16(28, name.length, true)
    centralView.setUint16(30, 0, true)
    centralView.setUint16(32, 0, true)
    centralView.setUint32(42, offset, true)
    central.set(name, 46)

    localParts.push(local)
    centralParts.push(central)
    offset += local.length
  }
  const centralOffset = offset
  let centralSize = 0
  for (const part of centralParts) centralSize += part.length
  const eocd = new Uint8Array(22)
  const eocdView = new DataView(eocd.buffer)
  eocdView.setUint32(0, 0x06054b50, true)
  eocdView.setUint16(8, entries.length, true)
  eocdView.setUint16(10, entries.length, true)
  eocdView.setUint32(12, centralSize, true)
  eocdView.setUint32(16, centralOffset, true)
  eocdView.setUint16(20, 0, true)

  const total = centralOffset + centralSize + eocd.length
  const out = new Uint8Array(total)
  let cursor = 0
  for (const part of localParts) {
    out.set(part, cursor)
    cursor += part.length
  }
  for (const part of centralParts) {
    out.set(part, cursor)
    cursor += part.length
  }
  out.set(eocd, cursor)
  return out
}

function spyListChunksForKb(store) {
  const original = store.listChunksForKb.bind(store)
  const counter = { calls: 0 }
  store.listChunksForKb = async (...args) => {
    counter.calls += 1
    return original(...args)
  }
  return counter
}

test('hot ingestFile updates the warm index incrementally and is immediately probe/searchable', async () => {
  const env = setup()
  try {
    await env.service.ingestText({
      id: 'warm-doc',
      kbId: 'kb1',
      title: 'Warm',
      content: '# Warm\n\nwarmupseed existing body'
    })
    await env.service.search({ kbId: 'kb1', query: 'warmupseed', mode: 'keyword', k: 5 })
    assert.equal(env.service.index.bm25.indexCache.has('kb1'), true)

    const chunkLoads = spyListChunksForKb(env.store)
    const ingested = await env.service.ingestFile({
      id: 'fresh-file',
      kbId: 'kb1',
      fileName: 'fresh.md',
      title: 'Fresh File',
      bytes: encoder.encode('# Fresh\n\nfreshfiletoken unique body')
    })
    assert.equal(ingested.doc.status, 'completed')
    assert.equal(chunkLoads.calls, 0, 'hot ingestFile must not rebuild from listChunksForKb')
    assert.equal(env.service.index.bm25.indexCache.has('kb1'), true)

    const probed = await env.service.probe('kb1', 'freshfiletoken')
    assert.equal(probed.matched, true)
    const searched = await env.service.search({ kbId: 'kb1', query: 'freshfiletoken', mode: 'keyword', k: 5 })
    assert.ok(searched.hits.some((hit) => hit.docId === 'fresh-file'))
  } finally {
    env.cleanup()
  }
})

test('onDuplicate update, metadata update, reparseDoc and delete keep the hot cache consistent without rebuilds', async () => {
  const env = setup()
  try {
    const bytes = encoder.encode('# Initial\n\nstaleterm original content')
    const first = await env.service.ingestFile({
      id: 'dup-doc',
      kbId: 'kb1',
      fileName: 'doc.md',
      title: 'Initial Title',
      bytes
    })
    await env.service.search({ kbId: 'kb1', query: 'staleterm', mode: 'keyword', k: 5 })
    const chunkLoads = spyListChunksForKb(env.store)
    const staleChunks = await env.store.listChunks('dup-doc')
    assert.ok(staleChunks.length > 0)

    const updated = await env.service.ingestFile({
      id: 'other-id',
      kbId: 'kb1',
      fileName: 'doc.md',
      title: 'Updated Title',
      bytes,
      tags: ['fresh-tag'],
      onDuplicate: 'update'
    })
    assert.equal(updated.duplicate, true)
    assert.equal(updated.updated, true)
    assert.equal(updated.doc.id, 'dup-doc')
    assert.equal(updated.doc.title, 'Updated Title')
    assert.equal(chunkLoads.calls, 0)
    const cache = env.service.index.bm25.indexCache.get('kb1')
    assert.ok(cache !== undefined)
    for (const chunk of staleChunks) {
      assert.equal(cache.chunks.has(chunk.id), false, 'stale chunk left in cache')
      assert.equal(cache.index.has(chunk.id), false, 'stale chunk left in BM25 index')
    }
    assert.equal(cache.docs.get('dup-doc').title, 'Updated Title')
    assert.ok((await env.service.probe('kb1', 'staleterm')).matched)

    const metaUpdated = await env.service.updateMeta({
      docId: 'dup-doc',
      tags: ['renamed-tag']
    })
    assert.deepEqual(JSON.parse(metaUpdated.meta_json).tags, ['renamed-tag'])
    assert.equal(chunkLoads.calls, 0)
    assert.deepEqual(JSON.parse(cache.docs.get('dup-doc').meta_json).tags, ['renamed-tag'])

    const beforeReparse = await env.store.listChunks('dup-doc')
    const reparsed = await env.service.reparseDoc('dup-doc')
    assert.equal(reparsed.status, 'completed')
    assert.equal(chunkLoads.calls, 0)
    for (const chunk of beforeReparse) {
      assert.equal(cache.chunks.has(chunk.id), false, 'reparse left stale chunk in cache')
    }
    assert.ok((await env.service.probe('kb1', 'staleterm')).matched)

    const deleted = await env.service.deleteDoc('dup-doc')
    assert.equal(deleted.deleted, true)
    assert.equal(chunkLoads.calls, 0)
    assert.equal(cache.docs.has('dup-doc'), false)
    for (const chunk of cache.chunks.values()) {
      assert.notEqual(chunk.doc_id, 'dup-doc')
    }
    const afterDelete = await env.service.search({ kbId: 'kb1', query: 'staleterm', mode: 'keyword', k: 5 })
    assert.equal(afterDelete.hits.some((hit) => hit.docId === 'dup-doc'), false)
    assert.equal(first.duplicate, false)
  } finally {
    env.cleanup()
  }
})

test('in-lock duplicate skip returns the existing document without corrupting blob refs', async () => {
  const env = setup()
  try {
    const bytes = encoder.encode('# Same\n\nsamebytes duplicate content')
    const first = await env.service.ingestFile({
      id: 'same-doc',
      kbId: 'kb1',
      fileName: 'same.md',
      bytes
    })
    assert.equal(first.duplicate, false)
    assert.equal(readdirSync(join(env.dir, 'blobs')).length, 1)
    const second = await env.service.ingestFile({
      kbId: 'kb1',
      fileName: 'same-copy.md',
      bytes
    })
    assert.equal(second.duplicate, true)
    assert.equal(second.doc.id, 'same-doc')
    assert.equal((await env.store.listDocuments('kb1', { excludeImages: true })).length, 1)
    assert.equal(readdirSync(join(env.dir, 'blobs')).length, 1)
    const row = await env.store.getDocument('same-doc')
    assert.ok((await env.store.readBlob(row.storage_id))?.byteLength > 0)
  } finally {
    env.cleanup()
  }
})

test('findDuplicateDocument queries by content_sha256 index and excludes child inline images', async () => {
  const env = setup()
  try {
    const ingested = await env.service.ingestText({
      id: 'query-doc',
      kbId: 'kb1',
      title: 'Query Doc',
      content: 'duplicate query content'
    })
    const doc = await env.store.getDocument(ingested.doc.id)
    assert.ok(doc.content_sha256.length > 0)
    const originalGet = env.db.get.bind(env.db)
    const queries = []
    env.db.get = async (name, query, options) => {
      if (name === 'kb_documents') queries.push({ query, options })
      return originalGet(name, query, options)
    }
    const found = await env.store.findDuplicateDocument('kb1', doc.content_sha256, 'text')
    assert.equal(found?.id, 'query-doc')
    const last = queries.at(-1)
    assert.equal(last.query.kb_id, 'kb1')
    assert.equal(last.query.content_sha256, doc.content_sha256)

    await env.store.upsertDocument({
      ...doc,
      id: 'child-image',
      kind: 'image',
      parent_doc_id: doc.id,
      content_sha256: 'child-only-sha'
    })
    assert.equal(await env.store.findDuplicateDocument('kb1', 'child-only-sha', 'image'), undefined)
  } finally {
    env.cleanup()
  }
})

test('concurrent same-SHA ingestFile skip and update races stay consistent', async () => {
  const env = setup()
  try {
    const bytes = encoder.encode('# Race\n\nracebody shared content')
    const [first, second] = await Promise.all([
      env.service.ingestFile({ kbId: 'kb1', fileName: 'race.md', bytes }),
      env.service.ingestFile({ kbId: 'kb1', fileName: 'race.md', bytes })
    ])
    assert.equal([first.duplicate, second.duplicate].filter((flag) => flag === true).length, 1)
    assert.equal(first.doc.id, second.doc.id)
    assert.equal((await env.store.listDocuments('kb1', { excludeImages: true })).length, 1)
    assert.equal(readdirSync(join(env.dir, 'blobs')).length, 1)

    const [updateOne, updateTwo] = await Promise.all([
      env.service.ingestFile({
        kbId: 'kb1',
        fileName: 'race.md',
        bytes,
        title: 'Race One',
        tags: ['one'],
        onDuplicate: 'update'
      }),
      env.service.ingestFile({
        kbId: 'kb1',
        fileName: 'race.md',
        bytes,
        title: 'Race Two',
        tags: ['two'],
        onDuplicate: 'update'
      })
    ])
    for (const result of [updateOne, updateTwo]) {
      assert.equal(result.duplicate, true)
      assert.equal(result.updated, true)
      assert.equal(result.doc.id, first.doc.id)
    }
    assert.equal((await env.store.listDocuments('kb1', { excludeImages: true })).length, 1)
    assert.equal(readdirSync(join(env.dir, 'blobs')).length, 1)
    const row = await env.store.getDocument(first.doc.id)
    assert.ok(['Race One', 'Race Two'].includes(row.title))
    assert.ok((await env.service.probe('kb1', 'racebody')).matched)
    const dbChunkIds = (await env.store.listChunks(first.doc.id)).map((chunk) => chunk.id).sort()
    const cache = env.service.index.bm25.indexCache.get('kb1')
    assert.ok(cache !== undefined)
    const cachedIds = [...cache.chunks.values()]
      .filter((chunk) => chunk.doc_id === first.doc.id)
      .map((chunk) => chunk.id)
      .sort()
    assert.deepEqual(cachedIds, dbChunkIds)
  } finally {
    env.cleanup()
  }
})

test('blob pins keep live documents readable across cross-KB delete, skip and parse failure races', async () => {
  const env = setup({
    kbs: [
      { id: 'kb1', name: 'KB1', description: 'perf kb' },
      { id: 'kb2', name: 'KB2', description: 'perf kb' }
    ],
    parser: async (job) => {
      if (job.fileName === 'broken.md') throw new Error('synthetic parse failure')
      return {
        status: 'completed',
        kind: 'text',
        mime: job.mime,
        content: `# ${job.fileName}\n\npinnedblob shared body`
      }
    }
  })
  try {
    const bytes = encoder.encode('# Shared\n\npinnedblob shared body')
    const seed = await env.service.ingestFile({ id: 'kb1-shared', kbId: 'kb1', fileName: 'shared.md', bytes })
    assert.equal(seed.duplicate, false)
    const seedRow = await env.store.getDocument('kb1-shared')
    const storageId = seedRow.storage_id
    assert.ok(storageId !== '')

    const originalFind = env.store.findDuplicateDocument.bind(env.store)
    const paused = Promise.withResolvers()
    const release = Promise.withResolvers()
    let held = false
    env.store.findDuplicateDocument = async (kbId, sha256, kind) => {
      const found = await originalFind(kbId, sha256, kind)
      if (!held && kbId === 'kb2') {
        held = true
        paused.resolve()
        await release.promise
      }
      return found
    }

    // kb2 ingest holds the blob pinned between writeBlob and upsertDocument.
    const kb2Ingest = env.service.ingestFile({
      kbId: 'kb2',
      fileName: 'shared-copy.md',
      bytes
    })
    await paused.promise

    // Concurrent duplicate skip and parse failure in the other KB must not touch the pinned blob.
    const skipped = await env.service.ingestFile({
      kbId: 'kb1',
      fileName: 'shared-skip.md',
      bytes
    })
    assert.equal(skipped.duplicate, true)
    assert.equal(skipped.doc.id, 'kb1-shared')
    const broken = await env.service.ingestFile({
      kbId: 'kb1',
      fileName: 'broken.md',
      bytes: encoder.encode('# Broken\n\nseparate broken body')
    })
    assert.equal(broken.doc.status, 'failed')

    // Deleting the only committed reference must not unlink a pinned in-flight blob.
    const deleted = await env.service.deleteDoc('kb1-shared')
    assert.equal(deleted.deleted, true)
    release.resolve()

    const ingested = await kb2Ingest
    assert.equal(ingested.doc.status, 'completed')
    assert.equal(ingested.doc.id === 'kb1-shared', false)
    const row = await env.store.getDocument(ingested.doc.id)
    assert.equal(row.storage_id, storageId)

    const blob = await env.store.readBlob(storageId)
    assert.ok(blob !== undefined, 'pinned blob must still exist after the cross-KB delete')
    assert.equal(new TextDecoder().decode(blob), '# Shared\n\npinnedblob shared body')
    const cache = env.service.index.bm25.indexCache.get('kb2')
    assert.ok(cache !== undefined)
    assert.equal((await env.service.probe('kb2', 'pinnedblob')).matched, true)
  } finally {
    env.cleanup()
  }
})

test('cold in-flight cache loads restart after ingestText, ingestFile and reparseDoc', async () => {
  {
    const env = setup()
    const delay = delayFirstChunkLoad(env.store)
    try {
      const coldSearch = env.service.search({ kbId: 'kb1', query: 'coldtexttoken', mode: 'keyword', k: 5 })
      await delay.captured
      const ingesting = env.service.ingestText({
        id: 'cold-text',
        kbId: 'kb1',
        title: 'Cold Text',
        content: '# Cold\n\ncoldtexttoken fresh body'
      })
      await waitForValue(async () => (await env.store.getDocument('cold-text'))?.status === 'completed')
      delay.release()
      await ingesting
      const result = await coldSearch
      assert.ok(result.hits.some((hit) => hit.docId === 'cold-text'))
      assert.equal((await env.service.probe('kb1', 'coldtexttoken')).matched, true)
    } finally {
      delay.release()
      delay.restore()
      env.cleanup()
    }
  }

  {
    const env = setup()
    const delay = delayFirstChunkLoad(env.store)
    try {
      const coldSearch = env.service.search({ kbId: 'kb1', query: 'coldfiletoken', mode: 'keyword', k: 5 })
      await delay.captured
      const ingesting = env.service.ingestFile({
        id: 'cold-file',
        kbId: 'kb1',
        fileName: 'cold.md',
        bytes: encoder.encode('# Cold File\n\ncoldfiletoken fresh upload')
      })
      await waitForValue(async () => (await env.store.getDocument('cold-file'))?.status === 'completed')
      delay.release()
      await ingesting
      const result = await coldSearch
      assert.ok(result.hits.some((hit) => hit.docId === 'cold-file'))
      assert.equal((await env.service.probe('kb1', 'coldfiletoken')).matched, true)
    } finally {
      delay.release()
      delay.restore()
      env.cleanup()
    }
  }

  {
    let version = 'old'
    const env = setup({
      parser: async (job) => ({
        status: 'completed',
        kind: 'text',
        mime: job.mime,
        content: version === 'old' ? '# Old\n\noldreparsetoken old body' : '# New\n\nnewreparsetoken new body'
      })
    })
    try {
      const seeded = await env.service.ingestFile({
        id: 'cold-reparse',
        kbId: 'kb1',
        fileName: 'reparse.md',
        bytes: encoder.encode('reparse source bytes')
      })
      assert.equal(seeded.doc.status, 'completed')
      const oldChunkIds = (await env.store.listChunks('cold-reparse')).map((chunk) => chunk.id)
      assert.ok(oldChunkIds.length > 0)
      env.service.index.invalidateKb('kb1')

      const delay = delayFirstChunkLoad(env.store)
      try {
        const coldSearch = env.service.search({ kbId: 'kb1', query: 'newreparsetoken', mode: 'keyword', k: 5 })
        await delay.captured
        version = 'new'
        const reparsing = env.service.reparseDoc('cold-reparse')
        await waitForValue(async () => {
          const row = await env.store.getDocument('cold-reparse')
          if (row?.status !== 'completed') return false
          const chunks = await env.store.listChunks('cold-reparse')
          return chunks.some((chunk) => chunk.content.includes('newreparsetoken'))
        })
        delay.release()
        await reparsing
        await coldSearch
        assert.equal((await env.service.probe('kb1', 'newreparsetoken')).matched, true)
        assert.equal((await env.service.probe('kb1', 'oldreparsetoken')).matched, false)
        const cache = env.service.index.bm25.indexCache.get('kb1')
        assert.ok(cache !== undefined)
        const dbChunkIds = (await env.store.listChunks('cold-reparse')).map((chunk) => chunk.id).sort()
        assert.ok(dbChunkIds.length > 0)
        for (const oldId of oldChunkIds) {
          assert.equal(cache.chunks.has(oldId), false)
          assert.equal(cache.index.has(oldId), false)
        }
        const cachedIds = [...cache.chunks.values()]
          .filter((chunk) => chunk.doc_id === 'cold-reparse')
          .map((chunk) => chunk.id)
          .sort()
        assert.deepEqual(cachedIds, dbChunkIds)
      } finally {
        delay.release()
        delay.restore()
      }
    } finally {
      env.cleanup()
    }
  }
})

test('image parsing resolves inline with zero parser workers and leaves caller bytes intact', async () => {
  const pool = createParserPool({ concurrency: 2 })
  try {
    const bytes = tinyPNG()
    const size = bytes.byteLength
    const parsed = await pool.parse({
      fileName: 'pixel.png',
      mime: 'image/png',
      ext: 'png',
      bytes
    })
    assert.equal(parsed.status, 'pending_transcribe')
    assert.equal(parsed.kind, 'image')
    assert.equal(pool.workers, 0)
    assert.equal(pool.active, 0)
    assert.equal(bytes.byteLength, size)
  } finally {
    await pool.dispose()
  }
})

test('ingestFile parses concurrently outside the per-KB lock', async () => {
  let active = 0
  let maxActive = 0
  const env = setup({
    parser: async (job) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await sleep(25)
      active -= 1
      return {
        status: 'completed',
        kind: 'text',
        mime: job.mime,
        content: `# ${job.fileName}\n\nconcurrentzip ${job.fileName}`
      }
    }
  })
  try {
    const [first, second] = await Promise.all([
      env.service.ingestFile({
        kbId: 'kb1',
        fileName: 'one.md',
        bytes: encoder.encode('one markdown')
      }),
      env.service.ingestFile({
        kbId: 'kb1',
        fileName: 'two.md',
        bytes: encoder.encode('two markdown')
      })
    ])
    assert.equal(first.doc.status, 'completed')
    assert.equal(second.doc.status, 'completed')
    assert.equal(maxActive >= 2, true, `expected parallel parse, saw maxActive=${maxActive}`)
  } finally {
    env.cleanup()
  }
})

test('concurrent ingestFile preparations are bounded to four parsed uploads', async () => {
  let active = 0
  let maxActive = 0
  const env = setup({
    parser: async (job) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await sleep(15)
      active -= 1
      return {
        status: 'completed',
        kind: 'text',
        mime: job.mime,
        content: `# ${job.fileName}\n\nboundedprep ${job.fileName}`
      }
    }
  })
  try {
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        env.service.ingestFile({
          kbId: 'kb1',
          fileName: `bounded-${index}.md`,
          bytes: encoder.encode(`bounded markdown ${index}`)
        })
      )
    )
    assert.ok(results.every((result) => result.doc.status === 'completed'))
    assert.ok(maxActive >= 2, `expected parallel preparations, saw maxActive=${maxActive}`)
    assert.ok(maxActive <= 4, `expected bounded preparations <= 4, saw maxActive=${maxActive}`)
  } finally {
    env.cleanup()
  }
})

test('ingestZip uses bounded concurrency and preserves deterministic summary order', async () => {
  let active = 0
  let maxActive = 0
  const env = setup({
    parser: async (job) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await sleep(20)
      active -= 1
      return {
        status: 'completed',
        kind: 'text',
        mime: job.mime,
        content: `# ${job.fileName}\n\nzipbody ${job.fileName}`
      }
    }
  })
  try {
    const shared = '# Shared\n\nzip duplicate body'
    const zip = buildZip([
      { name: 'a.md', data: shared },
      { name: 'b.md', data: '# B\n\nzipbody b' },
      { name: 'c.md', data: '# C\n\nzipbody c' },
      { name: 'd.md', data: '# D\n\nzipbody d' },
      { name: 'dup.md', data: shared },
      { name: 'e.md', data: '# E\n\nzipbody e' }
    ])
    const batch = await env.service.ingestZip({ kbId: 'kb1', fileName: 'pack.zip', bytes: zip })
    assert.equal(batch.total, 6)
    assert.equal(batch.imported, 5)
    assert.equal(batch.duplicate, 1)
    assert.equal(batch.failed, 0)
    assert.deepEqual(
      batch.entries.map((entry) => entry.path),
      ['a.md', 'b.md', 'c.md', 'd.md', 'dup.md', 'e.md']
    )
    const byPath = new Map(batch.entries.map((entry) => [entry.path, entry]))
    assert.equal(byPath.get('a.md').status, 'imported')
    assert.equal(byPath.get('dup.md').status, 'duplicate')
    assert.equal(byPath.get('dup.md').docId, byPath.get('a.md').docId)
    assert.equal(maxActive >= 2 && maxActive <= 3, true, `expected bounded concurrency, saw maxActive=${maxActive}`)
  } finally {
    env.cleanup()
  }
})
