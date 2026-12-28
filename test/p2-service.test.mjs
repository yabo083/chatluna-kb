import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KbStore } from '../src/runtime/store.ts'
import { KbService } from '../src/service.ts'
import { ParserError, parseJob } from '../src/media/parsers/worker.ts'
import { MAX_ZIP_UNCOMPRESSED_BYTES, SecurityError } from '../src/infra/security.ts'
import { InvalidArgumentError } from '../src/infra/policy/acl.ts'
import { friendlyErrorCode, friendlyErrorMessage } from '../src/infra/friendly-error.ts'

const encoder = new TextEncoder()

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flush = () => new Promise((resolve) => setImmediate(resolve))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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
  namespaces = new Map()
  clearCalls = 0
  upsertCalls = 0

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
      results.push({ id, score: 0, payload: item.payload })
    }
    return results.slice(0, options.topK ?? 10)
  }

  async remove(ns, ids) {
    const map = this.ns(ns)
    for (const id of ids) map.delete(id)
  }

  async clear(ns) {
    this.clearCalls += 1
    this.namespaces.delete(ns)
  }

  async dispose() {}
}

const constantEmbed = async (texts) => texts.map(() => [1, 0, 0])

function setup(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-v3-p2-'))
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
    await sleep(5)
  }
}

function tinyPNG(salt = 0) {
  return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, salt, 0x00, 0x00, 0x00])
}

function pdfBytes(salt = '') {
  return encoder.encode(`%PDF-1.4\nfake pdf body ${salt}\n`)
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
    localView.setUint16(8, 0, true)
    localView.setUint32(18, data.length, true)
    localView.setUint32(22, data.length, true)
    localView.setUint16(26, name.length, true)
    local.set(name, 30)
    local.set(data, 30 + name.length)

    const central = new Uint8Array(46 + name.length)
    const centralView = new DataView(central.buffer)
    centralView.setUint32(0, 0x02014b50, true)
    centralView.setUint16(4, 20, true)
    centralView.setUint16(6, 20, true)
    centralView.setUint32(20, data.length, true)
    centralView.setUint32(24, data.length, true)
    centralView.setUint16(28, name.length, true)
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
  const out = new Uint8Array(centralOffset + centralSize + eocd.length)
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

function patchCentralUncompressedSize(zip, size) {
  const patched = zip.slice()
  const view = new DataView(patched.buffer)
  for (let offset = 0; offset + 4 <= patched.length; offset += 1) {
    if (view.getUint32(offset, true) === 0x02014b50) {
      view.setUint32(offset + 24, size, true)
      return patched
    }
  }
  throw new Error('central directory not found')
}

function buildDocx(text) {
  const xml =
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    `<w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`
  return buildZip([{ name: 'word/document.xml', data: xml }])
}

// ---- friendly errors ------------------------------------------------------

test('friendlyErrorMessage maps codes, preserves Chinese text and clips raw messages', () => {
  assert.equal(
    friendlyErrorMessage(new ParserError('PDF_ENCRYPTED', 'PDF 已加密')),
    'PDF 已加密，请先移除密码（解密）后再上传。'
  )
  assert.equal(
    friendlyErrorMessage(new ParserError('OFFICE_ENCRYPTED', 'x')),
    '该文件已加密，请解密后再上传。'
  )
  assert.equal(
    friendlyErrorMessage(new SecurityError('EPUB_ENCRYPTED', 'x')),
    '该文件已加密，请解密后再上传。'
  )
  assert.equal(
    friendlyErrorMessage(new SecurityError('ZIP_BOMB', 'x')),
    '压缩包体积或条目数超出安全限制，已拒绝解压。'
  )
  assert.equal(
    friendlyErrorMessage(new SecurityError('FILE_TOO_LARGE', 'x')),
    '文件超过大小限制，请压缩或拆分后再上传。'
  )
  assert.equal(
    friendlyErrorMessage(new ParserError('PARSE_TIMEOUT', 'x')),
    '文件解析超时，文件可能过于复杂或已损坏。'
  )
  const unsupported = '不支持该文件格式（如 .rar/.7z 或未知二进制），请转换为受支持格式后再上传。'
  assert.equal(friendlyErrorMessage(new SecurityError('UNSUPPORTED_TYPE', 'x')), unsupported)
  assert.equal(friendlyErrorMessage('cannot unpack .7z archive'), unsupported)
  assert.equal(friendlyErrorMessage('cannot unpack data.rar'), unsupported)
  assert.equal(friendlyErrorMessage(new ParserError('PARSE_FAILED', 'bad bytes')), '文件解析失败，请确认文件未损坏后重试。')
  assert.equal(friendlyErrorMessage(new Error('unable to parse .docx: bad')), '文件解析失败，请确认文件未损坏后重试。')
  assert.equal(friendlyErrorMessage('文件解析失败，请确认文件未损坏后重试。'), '文件解析失败，请确认文件未损坏后重试。')
  assert.equal(friendlyErrorMessage(new InvalidArgumentError('知识库不存在')), '知识库不存在')
  assert.equal(friendlyErrorMessage(new InvalidArgumentError('a\u0000b\u001f c')), 'a b c')
  assert.equal(friendlyErrorMessage(new InvalidArgumentError('x'.repeat(400))).length, 300)
  assert.equal(friendlyErrorCode(new ParserError('OFFICE_ENCRYPTED', 'x')), 'OFFICE_ENCRYPTED')
  assert.equal(friendlyErrorCode('nope'), '')
})

// ---- jobs -----------------------------------------------------------------

test('rebuildVectors job returns jobId immediately, reports progress and completes', async () => {
  const embedStarted = Promise.withResolvers()
  const gate = deferred()
  let embedCalls = 0
  const env = setup({
    embed: async (texts) => {
      embedCalls += 1
      if (embedCalls === 1) {
        embedStarted.resolve()
        await gate.promise
      }
      return texts.map(() => [1, 0, 0])
    }
  })
  try {
    await env.service.ingestText({
      id: 'doc-a',
      kbId: 'kb1',
      title: 'Doc A',
      content: '# Alpha\n\nalpha apples content'
    })
    await env.service.ingestText({
      id: 'doc-b',
      kbId: 'kb1',
      title: 'Doc B',
      content: '# Beta\n\nbeta bananas content'
    })
    const chunksA = await env.store.listChunks('doc-a')
    const chunksB = await env.store.listChunks('doc-b')
    const started = await env.service.startRebuildVectorsJob('kb1')
    assert.deepEqual(Object.keys(started), ['jobId'])
    const immediate = env.service.getJob(started.jobId)
    assert.ok(immediate !== undefined)
    assert.ok(immediate.status === 'queued' || immediate.status === 'running')
    assert.equal(immediate.kind, 'rebuild_vectors')
    assert.equal(immediate.kbId, 'kb1')
    assert.equal(immediate.title, '重建向量索引：KB1')
    assert.equal(immediate.result, null)
    await embedStarted.promise
    assert.equal(env.service.getJob(started.jobId).status, 'running')
    gate.resolve()
    const done = await env.service.waitJob(started.jobId)
    assert.equal(done.status, 'completed')
    assert.deepEqual(done.result, { processed: 2, failed: 0, chunks: chunksA.length + chunksB.length })
    assert.equal(done.progress.total, 2)
    assert.equal(done.progress.current, 2)
    assert.equal(done.progress.percent, 100)
    assert.equal(done.canCancel, false)
    assert.equal(env.vector.ids('kb:kb1').length, chunksA.length + chunksB.length)
    assert.equal(env.service.listJobs({ kbId: 'kb1', kind: 'rebuild_vectors', status: 'completed' }).length, 1)
    assert.equal(env.service.listJobs({ kbId: 'other' }).length, 0)
    assert.equal(env.service.getJob('missing-job'), undefined)
    assert.equal(await env.service.waitJob('missing-job'), undefined)
  } finally {
    env.cleanup()
  }
})

test('cancelJob aborts a running rebuildVectors job without committing vector flags', async () => {
  const embedStarted = Promise.withResolvers()
  const gate = deferred()
  let embedCalls = 0
  const env = setup({
    embed: async (texts) => {
      embedCalls += 1
      if (embedCalls === 1) {
        embedStarted.resolve()
        await gate.promise
      }
      return texts.map(() => [1, 0, 0])
    }
  })
  try {
    await env.service.ingestText({
      id: 'cancel-doc',
      kbId: 'kb1',
      title: 'Cancel Doc',
      content: '# Cancel\n\ncancel vector content'
    })
    const before = await env.store.getDocument('cancel-doc')
    const started = await env.service.startRebuildVectorsJob('kb1')
    await embedStarted.promise
    const cancelled = await env.service.cancelJob(started.jobId)
    assert.ok(cancelled !== undefined)
    assert.equal(cancelled.ok, true)
    assert.equal(cancelled.job.status, 'cancelled')
    assert.equal(cancelled.job.canCancel, false)
    gate.resolve()
    const final = await env.service.waitJob(started.jobId)
    assert.equal(final.status, 'cancelled')
    assert.equal(final.result, null)
    await flush()
    await sleep(10)
    assert.equal(env.vector.ids('kb:kb1').length, 0)
    const after = await env.store.getDocument('cancel-doc')
    assert.equal(JSON.parse(after.meta_json).vectorIndexed, false)
    assert.equal(after.updated_at, before.updated_at)
    const again = await env.service.cancelJob(started.jobId)
    assert.equal(again.ok, false)
    assert.equal(again.job.status, 'cancelled')
    assert.equal(await env.service.cancelJob('missing-job'), undefined)
  } finally {
    env.cleanup()
  }
})

test('rebuildIndex job completes with processed summary and validates the KB', async () => {
  const env = setup({ embed: constantEmbed })
  try {
    await assert.rejects(env.service.startRebuildIndexJob('missing'), /knowledge base not found/)
    await env.service.ingestText({
      id: 'idx-doc',
      kbId: 'kb1',
      title: 'Idx Doc',
      content: '# Idx\n\nindex content here'
    })
    const started = await env.service.startRebuildIndexJob('kb1')
    const job = await env.service.waitJob(started.jobId)
    assert.equal(job.status, 'completed')
    assert.equal(job.kind, 'rebuild_index')
    assert.equal(job.kbId, 'kb1')
    assert.equal(job.title, '重建索引：KB1')
    assert.deepEqual(job.result, { processed: 1 })
    assert.equal(job.progress.total, 1)
    assert.equal(job.progress.current, 1)
    assert.equal(job.progress.percent, 100)
  } finally {
    env.cleanup()
  }
})

test('cancelJob aborts a running rebuildIndex job before committing parsed chunks', async () => {
  const parseStarted = Promise.withResolvers()
  const parseGate = deferred()
  let gateParse = false
  const env = setup({
    parser: async () => {
      if (gateParse) {
        parseStarted.resolve()
        await parseGate.promise
      }
      return { status: 'completed', kind: 'text', mime: 'text/markdown', content: '# Fresh\n\nfresh parsed content' }
    }
  })
  try {
    await env.service.ingestText({
      id: 'idx-cancel',
      kbId: 'kb1',
      title: 'Idx Cancel',
      content: 'initial content'
    })
    const oldChunks = await env.store.listChunks('idx-cancel')
    await env.store.deleteChunksByIds(oldChunks.map((chunk) => chunk.id))
    await env.store.updateDocument('idx-cancel', {
      status: 'pending',
      chunk_count: 0,
      toc_json: '[]'
    })
    gateParse = true
    const started = await env.service.startRebuildIndexJob('kb1')
    await parseStarted.promise
    const cancelled = await env.service.cancelJob(started.jobId)
    assert.equal(cancelled.ok, true)
    assert.equal(cancelled.job.status, 'cancelled')
    parseGate.resolve()
    const final = await env.service.waitJob(started.jobId)
    assert.equal(final.status, 'cancelled')
    assert.equal(final.result, null)
    await waitForValue(async () => (await env.store.getDocument('idx-cancel')).status === 'pending')
    const row = await env.store.getDocument('idx-cancel')
    assert.equal(row.status, 'pending')
    assert.equal((await env.store.listChunks('idx-cancel')).length, 0)
    assert.equal(JSON.parse(row.meta_json).vectorIndexed, false)
  } finally {
    env.cleanup()
  }
})

test('transcribe job reports per-document progress and completes with queued docIds', async () => {
  const gates = []
  let visionCalls = 0
  const env = setup({
    settings: { visionAutoOnUpload: false },
    vision: async () => {
      visionCalls += 1
      const gate = deferred()
      gates.push(gate)
      await gate.promise
      return { text: JSON.stringify({ description: `job vision ${visionCalls}` }), model: '@vision' }
    }
  })
  try {
    await env.service.ingestImage({
      id: 'tj1',
      kbId: 'kb1',
      base64: Buffer.from(tinyPNG(1)).toString('base64'),
      caption: 'One'
    })
    await env.service.ingestImage({
      id: 'tj2',
      kbId: 'kb1',
      base64: Buffer.from(tinyPNG(2)).toString('base64'),
      caption: 'Two'
    })
    const startedJob = await env.service.startTranscribeJob({ kbId: 'kb1' })
    const job = env.service.getJob(startedJob.jobId)
    assert.equal(job.kind, 'transcribe')
    assert.equal(job.kbId, 'kb1')
    assert.equal(job.title, '识别/转写：KB1')
    await waitForValue(() => visionCalls === 1)
    const mid = env.service.getJob(startedJob.jobId)
    assert.equal(mid.status, 'running')
    assert.equal(mid.progress.total, 2)
    gates.shift().resolve()
    await waitForValue(() => env.service.getJob(startedJob.jobId).progress.current === 1)
    await waitForValue(() => visionCalls === 2)
    gates.shift().resolve()
    const done = await env.service.waitJob(startedJob.jobId)
    assert.equal(done.status, 'completed')
    assert.equal(done.result.queued, 2)
    assert.deepEqual([...done.result.docIds].sort(), ['tj1', 'tj2'])
    assert.equal(done.progress.current, 2)
    assert.equal(done.progress.percent, 100)
    assert.equal((await env.store.getDocument('tj1')).status, 'completed')
    assert.equal((await env.store.getDocument('tj2')).status, 'completed')

    await env.service.ingestText({ id: 'plain', kbId: 'kb1', title: 'Plain', content: 'plain text content' })
    const emptyJob = await env.service.startTranscribeJob({ docId: 'plain' })
    const emptyDone = await env.service.waitJob(emptyJob.jobId)
    assert.equal(emptyDone.status, 'completed')
    assert.deepEqual(emptyDone.result, { queued: 0, docIds: [] })
    assert.equal(emptyDone.title, '识别/转写：Plain')
    assert.equal(emptyDone.kbId, 'kb1')

    await assert.rejects(env.service.startTranscribeJob({ kbId: 'nope' }), /knowledge base not found/)
    await assert.rejects(env.service.startTranscribeJob({ docId: 'nope' }), /document not found/)
    await assert.rejects(env.service.startTranscribeJob({}), /docId or kbId is required/)
  } finally {
    env.cleanup()
  }
})

test('cancelJob aborts a running transcribe job, cancels pending docs and prevents late commits', async () => {
  const visionStarted = Promise.withResolvers()
  const gate = deferred()
  let visionCalls = 0
  let capturedSignal
  const env = setup({
    settings: { visionAutoOnUpload: false },
    vision: async (req) => {
      visionCalls += 1
      capturedSignal = req.signal
      visionStarted.resolve()
      await gate.promise
      return { text: JSON.stringify({ description: 'late vision commit' }) }
    }
  })
  try {
    await env.service.ingestImage({ id: 'c1', kbId: 'kb1', base64: Buffer.from(tinyPNG(1)).toString('base64') })
    await env.service.ingestImage({ id: 'c2', kbId: 'kb1', base64: Buffer.from(tinyPNG(2)).toString('base64') })
    const started = await env.service.startTranscribeJob({ kbId: 'kb1' })
    await visionStarted.promise
    assert.equal(visionCalls, 1)
    assert.ok(capturedSignal !== undefined)
    const cancelled = await env.service.cancelJob(started.jobId)
    assert.equal(cancelled.ok, true)
    assert.equal(cancelled.job.status, 'cancelled')
    assert.equal(capturedSignal.aborted, true)
    gate.resolve()
    await flush()
    await sleep(20)
    assert.equal(visionCalls, 1)
    const final = await env.service.waitJob(started.jobId)
    assert.equal(final.status, 'cancelled')
    assert.equal(final.result, null)
    for (const docId of ['c1', 'c2']) {
      const row = await env.store.getDocument(docId)
      assert.equal(row.status, 'pending_transcribe')
      assert.equal(row.chunk_count, 0)
      assert.equal(JSON.parse(row.meta_json).vision, undefined)
    }
    const search = await env.service.search({ kbId: 'kb1', query: 'late vision commit', mode: 'keyword' })
    assert.equal(search.hits.length, 0)
  } finally {
    env.cleanup()
  }
})

test('service.dispose cancels running and queued jobs and settles without deadlock', async () => {
  const abortStarted = Promise.withResolvers()
  const env = setup({
    settings: { visionAutoOnUpload: false },
    embed: constantEmbed,
    vision: (req) =>
      new Promise((_resolve, reject) => {
        abortStarted.resolve()
        req.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
  })
  try {
    await env.service.ingestImage({ id: 'd1', kbId: 'kb1', base64: Buffer.from(tinyPNG(1)).toString('base64') })
    await env.service.ingestImage({ id: 'd2', kbId: 'kb1', base64: Buffer.from(tinyPNG(2)).toString('base64') })
    await env.service.ingestImage({ id: 'd3', kbId: 'kb1', base64: Buffer.from(tinyPNG(3)).toString('base64') })
    const job1 = await env.service.startTranscribeJob({ kbId: 'kb1' })
    await abortStarted.promise
    const job2 = await env.service.startTranscribeJob({ docId: 'd3' })
    const job3 = await env.service.startRebuildVectorsJob('kb1')
    const disposePromise = env.service.dispose()
    assert.equal(env.service.isDisposed, true)
    await disposePromise
    const views = [
      await env.service.waitJob(job1.jobId),
      await env.service.waitJob(job2.jobId),
      await env.service.waitJob(job3.jobId)
    ]
    for (const view of views) {
      assert.ok(view !== undefined)
      assert.equal(view.status, 'cancelled')
      assert.equal(view.canCancel, false)
      assert.equal(view.result, null)
    }
    assert.equal(env.service.listJobs({ status: 'cancelled' }).length, 3)
    assert.equal(env.service.listJobs({ kbId: null }).length, 3)
    for (const docId of ['d1', 'd2', 'd3']) {
      const row = await env.store.getDocument(docId)
      assert.equal(row.status, 'pending_transcribe')
      assert.equal(row.chunk_count, 0)
    }
  } finally {
    env.cleanup()
  }
})

// ---- PDF metadata / parser wiring ----------------------------------------

test('pending_transcribe PDF persists parser metadata and honors the pdfVisionMaxPages gate', async () => {
  let visionCalls = 0
  const env = setup({
    settings: { pdfVisionEnabled: true, pdfVisionMaxPages: 2 },
    parser: async (job) => {
      if (job.fileName === 'big-scan.pdf') {
        return {
          status: 'pending_transcribe',
          kind: 'pdf',
          mime: 'application/pdf',
          content: '',
          pageCount: 3,
          pdfType: 'Scanned',
          pagesNeedingOcr: [1, 2, 3]
        }
      }
      return {
        status: 'pending_transcribe',
        kind: 'pdf',
        mime: 'application/pdf',
        content: '',
        pageCount: 2,
        pdfType: 'Mixed',
        pagesNeedingOcr: [2]
      }
    },
    vision: async () => {
      visionCalls += 1
      return { text: JSON.stringify({ description: 'recognized pdf content' }), model: '@vision' }
    }
  })
  try {
    const big = await env.service.ingestFile({
      id: 'big-scan',
      kbId: 'kb1',
      fileName: 'big-scan.pdf',
      bytes: pdfBytes('big')
    })
    assert.equal(big.doc.status, 'pending_transcribe')
    const bigRow = await env.store.getDocument('big-scan')
    const bigMeta = JSON.parse(bigRow.meta_json)
    assert.equal(bigMeta.pageCount, 3)
    assert.equal(bigMeta.pdfType, 'Scanned')
    assert.deepEqual(bigMeta.pagesNeedingOcr, [1, 2, 3])
    await sleep(20)
    assert.equal(visionCalls, 0, 'PDF above pdfVisionMaxPages must not auto-queue')

    const small = await env.service.ingestFile({
      id: 'small-scan',
      kbId: 'kb1',
      fileName: 'small-scan.pdf',
      bytes: pdfBytes('small')
    })
    assert.equal(small.doc.status, 'pending_transcribe')
    await waitForValue(async () => (await env.store.getDocument('small-scan')).status === 'completed')
    assert.equal(visionCalls, 1)
    const doneRow = await env.store.getDocument('small-scan')
    const doneMeta = JSON.parse(doneRow.meta_json)
    assert.equal(doneMeta.pageCount, 2)
    assert.equal(doneMeta.pdfType, 'Mixed')
    assert.deepEqual(doneMeta.pagesNeedingOcr, [2])
    assert.equal(doneMeta.vision.status, 'done')
  } finally {
    env.cleanup()
  }
})

test('completed PDF metadata persists, ICS docDate applies to doc and chunks, and code uploads chunk by symbols', async () => {
  const env = setup({
    parser: async (job) => {
      if (job.fileName === 'mixed.pdf') {
        return {
          status: 'completed',
          kind: 'pdf',
          mime: 'application/pdf',
          content: '# Mixed\n\nmixed pdf text body',
          pageCount: 4,
          pdfType: 'Mixed',
          pagesNeedingOcr: [2, 4]
        }
      }
      return parseJob(job)
    }
  })
  try {
    const mixed = await env.service.ingestFile({
      id: 'mixed-pdf',
      kbId: 'kb1',
      fileName: 'mixed.pdf',
      bytes: pdfBytes()
    })
    assert.equal(mixed.doc.status, 'completed')
    const mixedRow = await env.store.getDocument('mixed-pdf')
    const mixedMeta = JSON.parse(mixedRow.meta_json)
    assert.equal(mixedMeta.pageCount, 4)
    assert.equal(mixedMeta.pdfType, 'Mixed')
    assert.deepEqual(mixedMeta.pagesNeedingOcr, [2, 4])

    const ics = encoder.encode(
      'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:1\r\n' +
        'DTSTART:20260102T030000Z\r\nSUMMARY:Meeting\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n'
    )
    const icsResult = await env.service.ingestFile({
      id: 'ics-doc',
      kbId: 'kb1',
      fileName: 'event.ics',
      bytes: ics
    })
    assert.equal(icsResult.doc.status, 'completed')
    const icsRow = await env.store.getDocument('ics-doc')
    assert.equal(icsRow.doc_date, '2026-01-02')
    const icsChunks = await env.store.listChunks('ics-doc')
    assert.ok(icsChunks.length > 0)
    assert.ok(icsChunks.some((chunk) => chunk.context_prefix.includes('2026-01-02')))

    const pythonSource = 'import os\n\ndef load(path):\n    return path\n\nclass Thing:\n    def run(self):\n        return 1\n'
    const py = await env.service.ingestFile({
      id: 'py-doc',
      kbId: 'kb1',
      fileName: 'sample.py',
      bytes: encoder.encode(pythonSource)
    })
    assert.equal(py.doc.status, 'completed')
    const pyRow = await env.store.getDocument('py-doc')
    const pyToc = JSON.parse(pyRow.toc_json)
    assert.deepEqual(pyToc.map((entry) => entry.title).sort(), ['Thing', 'load'])
    const pyChunks = await env.store.listChunks('py-doc')
    assert.ok(pyChunks.some((chunk) => chunk.section_title === 'load'))
  } finally {
    env.cleanup()
  }
})

test('indexDocument stores friendly error messages for parser and security failures', async () => {
  const env = setup({
    parser: async (job) => {
      if (job.fileName === 'encrypted.pdf') throw new ParserError('PDF_ENCRYPTED', 'PDF 已加密')
      if (job.fileName === 'bomb.docx') throw new SecurityError('ZIP_BOMB', 'zip bomb')
      if (job.fileName === 'broken.docx') {
        return { status: 'failed', kind: 'text', mime: job.mime, errorMessage: 'unable to parse .docx: bad zip' }
      }
      return { status: 'completed', kind: 'text', mime: job.mime, content: '# Ok\n\nok body' }
    }
  })
  try {
    const cases = [
      ['encrypted.pdf', pdfBytes(), 'PDF 已加密，请先移除密码（解密）后再上传。'],
      ['bomb.docx', buildDocx('bomb'), '压缩包体积或条目数超出安全限制，已拒绝解压。'],
      ['broken.docx', buildDocx('broken'), '文件解析失败，请确认文件未损坏后重试。']
    ]
    for (const [fileName, bytes, expected] of cases) {
      const result = await env.service.ingestFile({ kbId: 'kb1', fileName, bytes })
      assert.equal(result.doc.status, 'failed')
      const row = await env.store.getDocument(result.doc.id)
      assert.equal(row.status, 'failed')
      assert.equal(row.error_message, expected)
      assert.equal(result.doc.errorMessage, expected)
    }
  } finally {
    env.cleanup()
  }
})

// ---- ZIP batch ingest -----------------------------------------------------

test('ingestZip imports nested text/docx sequentially, dedupes, skips junk and leaves no orphan blobs', async () => {
  const env = setup()
  try {
    const markdownA = '# Alpha\n\nalpha zip content unique'
    const zip = buildZip([
      { name: 'docs/sub/plan.docx', data: buildDocx('Docx nested content') },
      { name: 'notes/a.md', data: markdownA },
      { name: 'notes/dup.md', data: markdownA },
      { name: 'notes/data.bin', data: new Uint8Array([1, 2, 3]) },
      { name: 'notes/old.rar', data: new Uint8Array([1, 2, 3]) },
      { name: 'notes/nested.zip', data: buildZip([{ name: 'inner.md', data: 'inner' }]) },
      { name: 'notes/empty.md', data: '' },
      { name: 'notes/.env', data: 'SECRET=x' },
      { name: '__MACOSX/._a.md', data: 'junk' },
      { name: 'notes/.DS_Store', data: 'junk' },
      { name: 'Thumbs.db', data: 'junk' },
      { name: 'notes/', data: '' },
      { name: 'readme.md', data: '# Readme\n\nreadme zip content' }
    ])
    const batch = await env.service.ingestZip({
      kbId: 'kb1',
      fileName: 'archive.ZIP',
      bytes: zip,
      folderPath: 'imports',
      docDate: '2026-03-04'
    })
    assert.equal(batch.total, 12)
    assert.equal(batch.imported, 3)
    assert.equal(batch.duplicate, 1)
    assert.equal(batch.skipped, 8)
    assert.equal(batch.failed, 0)
    assert.equal(batch.imported + batch.duplicate + batch.skipped + batch.failed, batch.total)
    const paths = batch.entries.map((entry) => entry.path)
    assert.deepEqual(paths, [...paths].sort((left, right) => left.localeCompare(right)))
    const byPath = new Map(batch.entries.map((entry) => [entry.path, entry]))

    const aEntry = byPath.get('notes/a.md')
    assert.equal(aEntry.status, 'imported')
    assert.equal(aEntry.title, 'a')
    assert.ok(aEntry.docId)
    const dupEntry = byPath.get('notes/dup.md')
    assert.equal(dupEntry.status, 'duplicate')
    assert.equal(dupEntry.docId, aEntry.docId)
    const docxEntry = byPath.get('docs/sub/plan.docx')
    assert.equal(docxEntry.status, 'imported')
    assert.ok(docxEntry.docId)
    assert.equal(byPath.get('notes/data.bin').status, 'skipped')
    assert.match(byPath.get('notes/data.bin').reason, /不支持的文件类型 \.bin/)
    assert.equal(byPath.get('notes/old.rar').status, 'skipped')
    assert.match(byPath.get('notes/old.rar').reason, /不支持的文件类型 \.rar/)
    assert.equal(byPath.get('notes/nested.zip').status, 'skipped')
    assert.match(byPath.get('notes/nested.zip').reason, /嵌套压缩包/)
    assert.equal(byPath.get('notes/empty.md').status, 'skipped')
    assert.match(byPath.get('notes/empty.md').reason, /文件解析失败/)
    assert.equal(byPath.get('notes/.env').status, 'skipped')
    assert.match(byPath.get('notes/.env').reason, /不支持的文件类型/)
    assert.equal(byPath.get('__MACOSX/._a.md').status, 'skipped')
    assert.equal(byPath.get('notes/.DS_Store').status, 'skipped')
    assert.equal(byPath.get('Thumbs.db').status, 'skipped')
    assert.equal(byPath.get('notes/'), undefined)

    const aRow = await env.store.getDocument(aEntry.docId)
    assert.equal(aRow.folder_path, 'imports/notes')
    assert.equal(aRow.doc_date, '2026-03-04')
    const docxRow = await env.store.getDocument(docxEntry.docId)
    assert.equal(docxRow.folder_path, 'imports/docs/sub')
    assert.equal(docxRow.status, 'completed')
    const docxChunks = await env.store.listChunks(docxEntry.docId)
    assert.ok(docxChunks.some((chunk) => chunk.content.includes('Docx nested content')))
    const readmeEntry = byPath.get('readme.md')
    assert.equal(readmeEntry.status, 'imported')
    assert.equal((await env.store.getDocument(readmeEntry.docId)).folder_path, 'imports')
    assert.equal(readdirSync(join(env.dir, 'blobs')).length, 3)
  } finally {
    env.cleanup()
  }
})

test('ingestZip records failed entries, continues, and keeps only referenced blobs', async () => {
  const env = setup()
  try {
    const zip = buildZip([
      { name: 'broken/bad.docx', data: buildZip([{ name: 'word/other.xml', data: '<x/>' }]) },
      { name: 'good.md', data: '# Good\n\nstill imported after failure' }
    ])
    const batch = await env.service.ingestZip({ kbId: 'kb1', fileName: 'mixed.zip', bytes: zip })
    assert.equal(batch.total, 2)
    assert.equal(batch.imported, 1)
    assert.equal(batch.failed, 1)
    assert.equal(batch.skipped, 0)
    const bad = batch.entries.find((entry) => entry.path === 'broken/bad.docx')
    assert.equal(bad.status, 'failed')
    assert.match(bad.reason, /文件解析失败/)
    assert.ok(bad.docId)
    const badRow = await env.store.getDocument(bad.docId)
    assert.equal(badRow.status, 'failed')
    const good = batch.entries.find((entry) => entry.path === 'good.md')
    assert.equal(good.status, 'imported')
    assert.equal(readdirSync(join(env.dir, 'blobs')).length, 2)
  } finally {
    env.cleanup()
  }
})

test('ingestZip rejects invalid archives, zip bombs and invalid arguments at the batch level', async () => {
  const env = setup()
  try {
    const bytes = buildZip([{ name: 'a.md', data: 'hello' }])
    await assert.rejects(
      env.service.ingestZip({
        kbId: 'kb1',
        fileName: 'archive.zip',
        bytes: encoder.encode('not a zip')
      }),
      (error) => error instanceof SecurityError && error.code === 'ZIP_INVALID'
    )
    const bomb = patchCentralUncompressedSize(bytes, MAX_ZIP_UNCOMPRESSED_BYTES + 1)
    await assert.rejects(
      env.service.ingestZip({ kbId: 'kb1', fileName: 'bomb.zip', bytes: bomb }),
      (error) => error instanceof SecurityError && error.code === 'ZIP_BOMB'
    )
    await assert.rejects(
      env.service.ingestZip({ kbId: 'kb1', fileName: 'archive.tar', bytes }),
      /\.zip/
    )
    await assert.rejects(
      env.service.ingestZip({ kbId: 'missing', fileName: 'archive.zip', bytes }),
      /knowledge base not found/
    )
  } finally {
    env.cleanup()
  }
})
