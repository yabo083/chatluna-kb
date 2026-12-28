import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync, inflateSync } from 'node:zlib'
import { KbService, vectorItemId, vectorNamespace } from '../src/service.ts'
import { KbStore } from '../src/runtime/store.ts'
import {
  assemblePdfVisionPages,
  countPdfVisionPages,
  extractPdfEmbeddedImages,
  normalizeVisionMarkdown,
  PDF_VISION_PROMPT,
  PDF_VISION_UNSUPPORTED_MESSAGE
} from '../src/media/parsers/pdf-vision.ts'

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
    return this.rows(name).filter((row) => matchesQuery(query, row))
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

  ns(ns) {
    let map = this.namespaces.get(ns)
    if (map === undefined) {
      map = new Map()
      this.namespaces.set(ns, map)
    }
    return map
  }

  find(ns, id) {
    return this.ns(ns).get(id)
  }

  async upsert(ns, items) {
    for (const item of items) {
      this.ns(ns).set(item.id, {
        embedding: [...item.embedding],
        payload: structuredClone(item.payload)
      })
    }
  }

  async search(ns, embedding, options = {}) {
    const results = []
    for (const [id, item] of this.ns(ns)) {
      const dot = embedding.reduce((sum, value, index) => sum + value * (item.embedding[index] ?? 0), 0)
      results.push({ id, score: 1 - dot, payload: item.payload })
    }
    results.sort((left, right) => left.score - right.score || left.id.localeCompare(right.id))
    const filtered = options.filter === undefined ? results : results.filter((hit) => options.filter(hit.payload))
    return filtered.slice(0, options.topK ?? 10)
  }

  async remove(ns, ids) {
    const map = this.ns(ns)
    for (const id of ids) map.delete(id)
  }

  async clear(ns) {
    this.namespaces.delete(ns)
  }
}

function setup(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-pdf-vision-'))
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
  const service = new KbService({
    store,
    vector,
    kbs: [
      { id: 'kb1', name: 'KB1', description: 'test kb' },
      { id: 'kb2', name: 'KB2', description: 'other kb' }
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
    async cleanup() {
      await service.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function waitForValue(check, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > deadline) throw new Error('waitForValue timed out')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

const JPEG_BYTES = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9
])

function concatBytes(...parts) {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

function asciiBytes(text) {
  const out = new Uint8Array(text.length)
  for (let index = 0; index < text.length; index += 1) out[index] = text.charCodeAt(index)
  return out
}

function pdfWithImages(...images) {
  const parts = [asciiBytes('%PDF-1.4\n')]
  let objectNumber = 0
  for (const image of images) {
    objectNumber += 1
    const bits = image.bpc ?? 8
    let dict =
      `${objectNumber} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${image.width} ` +
      `/Height ${image.height} /ColorSpace /${image.colorSpace} /BitsPerComponent ${bits} ` +
      `/Filter /${image.filter}`
    if (image.decodeParms !== undefined) dict += ` /DecodeParms << ${image.decodeParms} >>`
    dict += ` /Length ${image.data.byteLength} >>\nstream\n`
    parts.push(asciiBytes(dict), image.data, asciiBytes('\nendstream\nendobj\n'))
  }
  parts.push(asciiBytes('%%EOF\n'))
  return concatBytes(...parts)
}

function parsePng(bytes) {
  assert.deepEqual(Array.from(bytes.slice(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const idatParts = []
  let ihdr
  let offset = 8
  while (offset < bytes.byteLength) {
    const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 4)
    const length = view.getUint32(0, false)
    const type = String.fromCharCode(...bytes.slice(offset + 4, offset + 8))
    const data = bytes.slice(offset + 8, offset + 8 + length)
    if (type === 'IHDR') {
      const dataView = new DataView(data.buffer, data.byteOffset, data.byteLength)
      ihdr = {
        width: dataView.getUint32(0, false),
        height: dataView.getUint32(4, false),
        bitDepth: data[8],
        colorType: data[9]
      }
    } else if (type === 'IDAT') {
      idatParts.push(Buffer.from(data))
    }
    offset += 12 + length
  }
  assert.ok(ihdr !== undefined)
  const inflated = inflateSync(Buffer.concat(idatParts))
  return {
    ihdr,
    scanlines: new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength)
  }
}

function chunkDraft(content) {
  return {
    section_title: 'Old Section',
    heading_path: 'Old Section',
    heading_level: 1,
    page_no: null,
    context_prefix: '[PDF | old]',
    char_count: content.length,
    content
  }
}

async function insertPdfDoc(env, options = {}) {
  const id = options.id ?? 'pdf-1'
  const kbId = options.kbId ?? 'kb1'
  const bytes = options.bytes ?? pdfWithImages({
    width: 2,
    height: 2,
    colorSpace: 'DeviceRGB',
    filter: 'DCTDecode',
    data: JPEG_BYTES
  })
  const fileName = options.fileName ?? '档案 扫描.pdf'
  const title = options.title ?? 'Scanned PDF'
  const blob = await env.store.writeBlob(bytes, 'pdf')
  const oldChunks = options.chunks !== undefined
    ? await env.store.replaceChunks(kbId, id, options.chunks)
    : []
  await env.store.upsertDocument({
    id,
    kb_id: kbId,
    title,
    file_name: fileName,
    source_path: '',
    folder_path: '',
    content_sha256: blob.sha256,
    storage_id: blob.storageId,
    kind: 'pdf',
    parent_doc_id: null,
    anchor_chunk_index: -1,
    mime: options.mime ?? 'application/pdf',
    byte_size: blob.byteSize,
    width: null,
    height: null,
    status: options.status ?? 'completed',
    error_message: null,
    chunk_count: oldChunks.length,
    char_count: oldChunks.reduce((sum, chunk) => sum + chunk.char_count, 0),
    toc_json: '[]',
    meta_json: JSON.stringify(options.meta ?? {}),
    doc_date: null,
    effective_from: null,
    effective_until: null,
    created_at: 1,
    updated_at: 1
  })
  return { blob, oldChunks }
}

test('extractPdfEmbeddedImages decodes DCT JPEG and Flate RGB/Gray/CMYK/predictor in file order', () => {
  const rgbRaw = Uint8Array.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0])
  const grayRaw = Uint8Array.from([0, 64, 128, 255])
  const predictorRow0 = Uint8Array.from([10, 20, 30, 40, 50, 60])
  const predictorRow1 = Uint8Array.from([15, 25, 35, 45, 55, 65])
  const predictorDiff = Uint8Array.from([5, 5, 5, 5, 5, 5])
  const predictorScanlines = concatBytes(
    Uint8Array.from([2]),
    predictorRow0,
    Uint8Array.from([2]),
    predictorDiff
  )
  const pdf = pdfWithImages(
    { width: 2, height: 2, colorSpace: 'DeviceRGB', filter: 'DCTDecode', data: JPEG_BYTES },
    {
      width: 2,
      height: 2,
      colorSpace: 'DeviceRGB',
      filter: 'FlateDecode',
      data: deflateSync(rgbRaw)
    },
    {
      width: 2,
      height: 2,
      colorSpace: 'DeviceGray',
      filter: 'FlateDecode',
      data: deflateSync(grayRaw)
    },
    {
      width: 2,
      height: 2,
      colorSpace: 'DeviceRGB',
      filter: 'FlateDecode',
      data: deflateSync(predictorScanlines),
      decodeParms: '/Predictor 12 /Columns 2 /Colors 3 /BitsPerComponent 8'
    },
    {
      width: 1,
      height: 1,
      colorSpace: 'DeviceCMYK',
      filter: 'FlateDecode',
      data: deflateSync(Uint8Array.from([0, 0, 0, 0]))
    },
    { width: 2, height: 2, colorSpace: 'DeviceRGB', filter: 'JPXDecode', data: Uint8Array.from([1, 2, 3, 4]) },
    {
      width: 2,
      height: 2,
      colorSpace: 'DeviceRGB',
      filter: 'FlateDecode',
      bpc: 1,
      data: deflateSync(rgbRaw)
    }
  )

  const images = extractPdfEmbeddedImages(pdf)
  assert.equal(images.length, 5)
  assert.deepEqual(
    images.map((image) => image.mime),
    ['image/jpeg', 'image/png', 'image/png', 'image/png', 'image/png']
  )
  assert.deepEqual(Array.from(images[0].bytes), Array.from(JPEG_BYTES))

  const rgb = parsePng(images[1].bytes)
  assert.deepEqual(rgb.ihdr, { width: 2, height: 2, bitDepth: 8, colorType: 2 })
  assert.deepEqual(
    Array.from(rgb.scanlines),
    [0, ...rgbRaw.slice(0, 6), 0, ...rgbRaw.slice(6)]
  )

  const gray = parsePng(images[2].bytes)
  assert.deepEqual(gray.ihdr, { width: 2, height: 2, bitDepth: 8, colorType: 0 })
  assert.deepEqual(Array.from(gray.scanlines), [0, 0, 64, 0, 128, 255])

  const predicted = parsePng(images[3].bytes)
  assert.deepEqual(predicted.ihdr, { width: 2, height: 2, bitDepth: 8, colorType: 2 })
  assert.deepEqual(
    Array.from(predicted.scanlines),
    [0, ...predictorRow0, 0, ...predictorRow1]
  )

  const cmyk = parsePng(images[4].bytes)
  assert.deepEqual(cmyk.ihdr, { width: 1, height: 1, bitDepth: 8, colorType: 2 })
  assert.deepEqual(Array.from(cmyk.scanlines), [0, 255, 255, 255])

  assert.deepEqual(extractPdfEmbeddedImages(new TextEncoder().encode('%PDF-1.4\n%%EOF\n')), [])
  assert.deepEqual(extractPdfEmbeddedImages(new Uint8Array(0)), [])
})

test('vision markdown helpers normalize code fences and emit deterministic page markers', () => {
  assert.equal(normalizeVisionMarkdown('```markdown\n# Title\n\nbody\n```'), '# Title\n\nbody')
  assert.equal(normalizeVisionMarkdown('# Plain\r\n\r\nbody'), '# Plain\n\nbody')
  const assembled = assemblePdfVisionPages(['<!-- page: 9 -->\n# One', '## Two\nbody'])
  assert.equal(assembled, '<!-- page: 1 -->\n# One\n\n<!-- page: 2 -->\n## Two\nbody')
  assert.equal(countPdfVisionPages(assembled), 2)
  assert.equal(countPdfVisionPages('# No markers'), 0)
})

test('manual PDF vision reparse uses direct PDF input and updates content, chunks, toc, search and vectors', async () => {
  const calls = []
  const env = setup({
    embed: async (texts) => texts.map(() => [0.1, 0.2, 0.3]),
    settings: { vectorAutoEnabled: true, vectorDocsThreshold: 0, vectorCharsThreshold: 0 },
    vision: async (req) => {
      calls.push(req)
      return {
        text: '```markdown\n<!-- page: 1 -->\n# Vision Heading\n\nvisionuniquetoken body\n\n## Sub Part\n\nleafunique detail\n```',
        model: 'vision-model-x'
      }
    }
  })
  try {
    const { blob, oldChunks } = await insertPdfDoc(env, {
      id: 'pdf-reparse',
      meta: { keepFlag: true, vectorIndexed: true },
      chunks: [chunkDraft('oldonlytoken content')]
    })
    await env.vector.upsert(vectorNamespace('kb1'), [{
      id: vectorItemId('kb1', oldChunks[0].id),
      embedding: [1, 0, 0],
      payload: { docId: 'pdf-reparse' }
    }])
    const originalBytes = await env.store.readBlob(blob.storageId)

    const started = await env.service.startPdfVisionReparseJob('pdf-reparse')
    const job = await env.service.waitJob(started.jobId)
    assert.equal(job.status, 'completed')
    assert.equal(job.kind, 'transcribe')
    assert.ok(job.title.includes('视觉重解析'))
    assert.equal(job.result.source, 'pdf')
    assert.equal(job.result.model, 'vision-model-x')
    assert.equal(job.result.pages, 1)

    assert.equal(calls.length, 1)
    assert.equal(calls[0].mimeType, 'application/pdf')
    assert.equal(calls[0].prompt, PDF_VISION_PROMPT)
    assert.equal(calls[0].fileName, '档案 扫描.pdf')
    assert.ok(calls[0].signal instanceof AbortSignal)

    const doc = await env.store.getDocument('pdf-reparse')
    assert.equal(doc.status, 'completed')
    assert.equal(doc.error_message, null)
    assert.equal(doc.storage_id, blob.storageId)
    assert.equal(doc.file_name, '档案 扫描.pdf')
    assert.equal(doc.mime, 'application/pdf')
    assert.equal(doc.kind, 'pdf')
    assert.equal(doc.byte_size, blob.byteSize)
    const blobAfter = await env.store.readBlob(doc.storage_id)
    assert.deepEqual(Array.from(blobAfter), Array.from(originalBytes))

    const meta = JSON.parse(doc.meta_json)
    assert.equal(meta.keepFlag, true)
    assert.equal(meta.vision.status, 'done')
    assert.equal(meta.vision.source, 'vision')
    assert.equal(meta.vision.model, 'vision-model-x')
    assert.ok(meta.vision.updatedAt > 0)

    const chunks = await env.store.listChunks('pdf-reparse')
    assert.ok(chunks.length > 0)
    assert.equal(chunks.some((chunk) => chunk.content.includes('oldonlytoken')), false)
    assert.ok(chunks.some((chunk) => chunk.content.includes('visionuniquetoken')))
    assert.ok(chunks.some((chunk) => chunk.content.includes('leafunique')))
    const toc = JSON.parse(doc.toc_json)
    assert.ok(toc.some((entry) => entry.title === 'Vision Heading'))
    assert.ok(toc.some((entry) => entry.title === 'Sub Part'))

    const keyword = await env.service.search({ kbId: 'kb1', query: 'visionuniquetoken', mode: 'keyword', k: 5 })
    assert.ok(keyword.hits.some((hit) => hit.docId === 'pdf-reparse'))

    await waitForValue(async () => JSON.parse((await env.store.getDocument('pdf-reparse')).meta_json).vectorIndexed === true)
    const finalDoc = await env.store.getDocument('pdf-reparse')
    const finalMeta = JSON.parse(finalDoc.meta_json)
    assert.equal(finalMeta.vectorPending, undefined)
    assert.equal(env.vector.find(vectorNamespace('kb1'), vectorItemId('kb1', oldChunks[0].id)), undefined)
    assert.ok(chunks.some((chunk) => env.vector.find(vectorNamespace('kb1'), vectorItemId('kb1', chunk.id)) !== undefined))
  } finally {
    await env.cleanup()
  }
})

test('direct PDF failure or empty text falls back to embedded images per page with assembled markers', async () => {
  const calls = []
  let directAttempts = 0
  const env = setup({
    vision: async (req) => {
      calls.push(req)
      if (req.mimeType === 'application/pdf') {
        directAttempts += 1
        if (directAttempts === 1) {
          throw new Error('unsupported PDF input: Authorization: Bearer secretbearer1234567890 sk-abcdefghijklmnopqrstuvwx')
        }
        return { text: '   \n  ', model: 'empty-model' }
      }
      if (req.mimeType === 'image/jpeg') {
        return { text: '<!-- page: 7 -->\n# Page One\npageoneuniquetoken', model: 'page-model' }
      }
      if (req.fileName.endsWith('-p2.png')) {
        return { text: '## Page Two\npagetwouniquetoken', model: 'page-model-2' }
      }
      return { text: '### Page Three\npagethreeuniquetoken', model: 'page-model-3' }
    }
  })
  try {
    const rgbRaw = Uint8Array.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0])
    const grayRaw = Uint8Array.from([0, 64, 128, 255])
    const pdf = pdfWithImages(
      { width: 2, height: 2, colorSpace: 'DeviceRGB', filter: 'DCTDecode', data: JPEG_BYTES },
      {
        width: 2,
        height: 2,
        colorSpace: 'DeviceRGB',
        filter: 'FlateDecode',
        data: deflateSync(rgbRaw)
      },
      {
        width: 2,
        height: 2,
        colorSpace: 'DeviceGray',
        filter: 'FlateDecode',
        data: deflateSync(grayRaw)
      }
    )
    await insertPdfDoc(env, { id: 'pdf-fallback', bytes: pdf })

    const first = await env.service.startPdfVisionReparseJob('pdf-fallback')
    const firstJob = await env.service.waitJob(first.jobId)
    assert.equal(firstJob.status, 'completed')
    assert.equal(firstJob.result.source, 'images')
    assert.equal(firstJob.result.pages, 3)
    assert.equal(firstJob.result.model, 'page-model-3')
    assert.equal(calls.length, 4)
    assert.deepEqual(
      calls.map((call) => call.mimeType),
      ['application/pdf', 'image/jpeg', 'image/png', 'image/png']
    )
    for (const call of calls) {
      assert.equal(call.prompt, PDF_VISION_PROMPT)
      assert.ok(call.signal instanceof AbortSignal)
    }
    assert.deepEqual(Array.from(calls[1].bytes), Array.from(JPEG_BYTES))
    assert.ok(calls[1].fileName.endsWith('-p1.jpg'))
    assert.ok(calls[2].fileName.endsWith('-p2.png'))
    assert.ok(calls[3].fileName.endsWith('-p3.png'))

    const doc = await env.store.getDocument('pdf-fallback')
    const meta = JSON.parse(doc.meta_json)
    assert.equal(meta.vision.status, 'done')
    assert.equal(meta.vision.model, 'page-model-3')
    assert.equal(meta.vision.source, 'vision')
    assert.equal(JSON.stringify(meta).includes('secretbearer'), false)

    const chunks = await env.store.listChunks('pdf-fallback')
    const joined = chunks.map((chunk) => chunk.content).join('\n')
    assert.ok(joined.includes('pageoneuniquetoken'))
    assert.ok(joined.includes('pagetwouniquetoken'))
    assert.ok(joined.includes('pagethreeuniquetoken'))
    const hasMarkers =
      joined.includes('<!-- page: 1 -->') &&
      joined.includes('<!-- page: 2 -->') &&
      joined.includes('<!-- page: 3 -->')
    const pageNumbers = chunks.map((chunk) => chunk.page_no)
    assert.ok(
      hasMarkers || (pageNumbers.includes(1) && pageNumbers.includes(2) && pageNumbers.includes(3))
    )

    calls.length = 0
    directAttempts = 1
    const second = await env.service.startPdfVisionReparseJob('pdf-fallback')
    const secondJob = await env.service.waitJob(second.jobId)
    assert.equal(secondJob.status, 'completed')
    assert.equal(secondJob.result.source, 'images')
    assert.deepEqual(
      calls.map((call) => call.mimeType),
      ['application/pdf', 'image/jpeg', 'image/png', 'image/png']
    )
  } finally {
    await env.cleanup()
  }
})

test('no direct support and no embedded images fails friendly while preserving content, chunks and vectors', async () => {
  const env = setup({
    vision: async (req) => {
      assert.equal(req.mimeType, 'application/pdf')
      throw new Error(
        'provider unsupported: Authorization: Bearer secretbearer1234567890 sk-abcdefghijklmnopqrstuvwx'
      )
    }
  })
  try {
    const { oldChunks } = await insertPdfDoc(env, {
      id: 'pdf-fail',
      bytes: new TextEncoder().encode(
        '%PDF-1.4\n<< /Type /XObject /Subtype /Image /Filter /JPXDecode /Width 1 /Height 1 >>\nstream\nabc\nendstream\n%%EOF\n'
      ),
      meta: {
        vectorIndexed: true,
        keepFlag: true,
        vision: { description: 'prior desc', source: 'agent', status: 'done', updatedAt: 5 }
      },
      chunks: [chunkDraft('preservedoldtoken content')]
    })
    await env.vector.upsert(vectorNamespace('kb1'), [{
      id: vectorItemId('kb1', oldChunks[0].id),
      embedding: [1, 0, 0],
      payload: { docId: 'pdf-fail' }
    }])
    const before = await env.store.getDocument('pdf-fail')
    const beforeChunks = await env.store.listChunks('pdf-fail')

    const started = await env.service.startPdfVisionReparseJob('pdf-fail')
    const job = await env.service.waitJob(started.jobId)
    assert.equal(job.status, 'failed')
    assert.equal(job.error, PDF_VISION_UNSUPPORTED_MESSAGE)
    assert.equal(JSON.stringify(job).includes('secretbearer'), false)

    const doc = await env.store.getDocument('pdf-fail')
    assert.equal(doc.status, 'completed')
    assert.equal(doc.error_message, null)
    assert.equal(doc.storage_id, before.storage_id)
    assert.equal(doc.file_name, before.file_name)
    assert.equal(doc.mime, before.mime)
    assert.equal(doc.kind, 'pdf')
    assert.equal(doc.byte_size, before.byte_size)
    assert.equal(doc.char_count, before.char_count)
    assert.equal(doc.chunk_count, before.chunk_count)
    assert.equal(doc.toc_json, before.toc_json)

    const meta = JSON.parse(doc.meta_json)
    assert.equal(meta.keepFlag, true)
    assert.equal(meta.vectorIndexed, true)
    assert.equal(meta.vision.status, 'failed')
    assert.equal(meta.vision.error, PDF_VISION_UNSUPPORTED_MESSAGE)
    assert.equal(meta.vision.description, 'prior desc')
    assert.equal(JSON.stringify(meta).includes('secretbearer'), false)
    assert.equal(JSON.stringify(meta).includes('sk-abcdefghijklmnopqrstuvwx'), false)

    const afterChunks = await env.store.listChunks('pdf-fail')
    assert.deepEqual(
      afterChunks.map((chunk) => ({ id: chunk.id, content: chunk.content })),
      beforeChunks.map((chunk) => ({ id: chunk.id, content: chunk.content }))
    )
    assert.ok(env.vector.find(vectorNamespace('kb1'), vectorItemId('kb1', oldChunks[0].id)) !== undefined)
    const keyword = await env.service.search({ kbId: 'kb1', query: 'preservedoldtoken', mode: 'keyword', k: 5 })
    assert.ok(keyword.hits.some((hit) => hit.docId === 'pdf-fail'))
  } finally {
    await env.cleanup()
  }
})

test('cancelling vision reparse aborts the vision call and never commits late output', async () => {
  let releaseVision
  const visionGate = new Promise((resolve) => {
    releaseVision = resolve
  })
  let called
  const visionStarted = new Promise((resolve) => {
    called = resolve
  })
  let seenSignal
  const env = setup({
    vision: async (req) => {
      seenSignal = req.signal
      called()
      await visionGate
      return { text: '# Late Commit\nlatecommittoken', model: 'late-model' }
    }
  })
  try {
    const { oldChunks } = await insertPdfDoc(env, {
      id: 'pdf-cancel',
      meta: { keepFlag: true },
      chunks: [chunkDraft('canceloldtoken')]
    })
    const before = await env.store.getDocument('pdf-cancel')
    const { jobId } = await env.service.startPdfVisionReparseJob('pdf-cancel')
    await visionStarted
    assert.ok(seenSignal instanceof AbortSignal)
    const cancelled = await env.service.cancelJob(jobId)
    assert.equal(cancelled.ok, true)
    assert.equal(seenSignal.aborted, true)
    releaseVision({ text: '# Late Commit\nlatecommittoken', model: 'late-model' })
    const job = await env.service.waitJob(jobId)
    assert.equal(job.status, 'cancelled')
    assert.equal(job.error, null)

    const after = await env.store.getDocument('pdf-cancel')
    assert.equal(after.meta_json, before.meta_json)
    assert.equal(after.status, before.status)
    assert.equal(after.chunk_count, before.chunk_count)
    assert.equal(after.char_count, before.char_count)
    const chunks = await env.store.listChunks('pdf-cancel')
    assert.deepEqual(chunks.map((chunk) => chunk.id), oldChunks.map((chunk) => chunk.id))
    assert.ok(chunks.some((chunk) => chunk.content.includes('canceloldtoken')))
    assert.equal(after.meta_json.includes('latecommittoken'), false)
  } finally {
    await env.cleanup()
  }
})

test('auto scanned PDF transcribe uses the shared PDF vision pipeline', async () => {
  const calls = []
  const env = setup({
    settings: { pdfVisionEnabled: true },
    vision: async (req) => {
      calls.push(req)
      return { text: '# Scanned Heading\n\nscanneduniquetoken text', model: 'scan-model' }
    }
  })
  try {
    await insertPdfDoc(env, {
      id: 'pdf-auto',
      status: 'pending_transcribe',
      meta: { pageCount: 2, pdfType: 'Scanned', pagesNeedingOcr: [1, 2] }
    })
    const queued = await env.service.transcribe({ docId: 'pdf-auto', force: true })
    assert.equal(queued.queued, 1)
    await waitForValue(async () => (await env.store.getDocument('pdf-auto')).status === 'completed')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].mimeType, 'application/pdf')
    assert.equal(calls[0].prompt, PDF_VISION_PROMPT)
    assert.ok(calls[0].signal instanceof AbortSignal)
    const doc = await env.store.getDocument('pdf-auto')
    const meta = JSON.parse(doc.meta_json)
    assert.equal(meta.pageCount, 2)
    assert.equal(meta.pdfType, 'Scanned')
    assert.deepEqual(meta.pagesNeedingOcr, [1, 2])
    assert.equal(meta.vision.status, 'done')
    assert.equal(meta.vision.model, 'scan-model')
    const chunks = await env.store.listChunks('pdf-auto')
    assert.ok(chunks.some((chunk) => chunk.content.includes('scanneduniquetoken')))
  } finally {
    await env.cleanup()
  }
})

test('getDocumentFileResponse enforces readable KB, document scope and blob availability', async () => {
  const env = setup()
  try {
    const bytes = new TextEncoder().encode('%PDF-1.7\noriginal-bytes')
    const { blob } = await insertPdfDoc(env, {
      id: 'pdf-file',
      bytes,
      fileName: '',
      title: 'Title Only',
      mime: ''
    })
    const scope = { readableKbs: ['kb1'] }
    const ok = await env.service.getDocumentFileResponse('kb1', 'pdf-file', scope)
    assert.equal(ok.status, 200)
    assert.deepEqual(Array.from(ok.bytes), Array.from(bytes))
    assert.equal(ok.mime, 'application/pdf')
    assert.equal(ok.fileName, 'Title Only')
    assert.equal(ok.size, bytes.byteLength)
    assert.equal(ok.storageId, blob.storageId)

    const wrongKb = await env.service.getDocumentFileResponse('kb2', 'pdf-file', {
      readableKbs: ['kb1', 'kb2']
    })
    assert.equal(wrongKb.status, 404)
    const denied = await env.service.getDocumentFileResponse('kb1', 'pdf-file', {
      readableKbs: ['kb2']
    })
    assert.equal(denied.status, 404)
    const missing = await env.service.getDocumentFileResponse('kb1', 'nope', scope)
    assert.equal(missing.status, 404)

    const base = await env.store.getDocument('pdf-file')
    await env.store.upsertDocument({ ...base, id: 'pdf-noblob', storage_id: 'deadbeef.pdf', file_name: 'x.pdf' })
    const noBlob = await env.service.getDocumentFileResponse('kb1', 'pdf-noblob', scope)
    assert.equal(noBlob.status, 404)
    await env.store.upsertDocument({ ...base, id: 'pdf-empty', storage_id: '' })
    const empty = await env.service.getDocumentFileResponse('kb1', 'pdf-empty', scope)
    assert.equal(empty.status, 404)
  } finally {
    await env.cleanup()
  }
})

test('vision commit rollback restores old chunks after replaceChunks deletes and throws', async () => {
  const warnings = []
  const env = setup({
    logger: { warn: (message) => warnings.push(message) },
    vision: async () => ({ text: '# New Vision\nvisionnewtoken body', model: 'm' })
  })
  try {
    const { oldChunks } = await insertPdfDoc(env, {
      id: 'pdf-rollback',
      meta: { keepFlag: true, vectorIndexed: true },
      chunks: [chunkDraft('oldpreservedtoken content')]
    })
    await env.vector.upsert(vectorNamespace('kb1'), [{
      id: vectorItemId('kb1', oldChunks[0].id),
      embedding: [1, 0, 0],
      payload: { docId: 'pdf-rollback' }
    }])
    const before = await env.store.getDocument('pdf-rollback')
    const originalReplace = env.store.replaceChunks.bind(env.store)
    let injected = false
    env.store.replaceChunks = async (kbId, docId, drafts, options) => {
      if (!injected && drafts.some((draft) => draft.content.includes('visionnewtoken'))) {
        injected = true
        const existing = options?.existingRows ?? await env.store.listChunks(docId)
        await env.store.deleteChunksByIds(existing.map((row) => row.id))
        throw new Error('替换 chunks 失败')
      }
      return originalReplace(kbId, docId, drafts, options)
    }

    const started = await env.service.startPdfVisionReparseJob('pdf-rollback')
    const job = await env.service.waitJob(started.jobId)
    assert.equal(job.status, 'failed')
    assert.equal(job.error, '替换 chunks 失败')

    const chunks = await env.store.listChunks('pdf-rollback')
    assert.deepEqual(
      chunks.map((chunk) => ({ id: chunk.id, content: chunk.content })),
      oldChunks.map((chunk) => ({ id: chunk.id, content: chunk.content }))
    )
    const after = await env.store.getDocument('pdf-rollback')
    assert.equal(after.status, before.status)
    assert.equal(after.chunk_count, before.chunk_count)
    assert.equal(after.char_count, before.char_count)
    assert.equal(after.toc_json, before.toc_json)
    assert.equal(after.storage_id, before.storage_id)
    const meta = JSON.parse(after.meta_json)
    assert.equal(meta.keepFlag, true)
    assert.equal(meta.vectorIndexed, true)
    assert.equal(meta.vision.status, 'failed')
    assert.equal(meta.vision.error, '替换 chunks 失败')
    assert.ok(env.vector.find(vectorNamespace('kb1'), vectorItemId('kb1', oldChunks[0].id)) !== undefined)
    assert.equal(warnings.some((message) => message.includes('failed to roll back')), false)
  } finally {
    await env.cleanup()
  }
})

test('vision commit rollback failure warns and never masks the original error', async () => {
  const warnings = []
  const env = setup({
    logger: { warn: (message) => warnings.push(message) },
    vision: async () => ({ text: '# New Vision\nvisionnewtoken body', model: 'm' })
  })
  try {
    await insertPdfDoc(env, {
      id: 'pdf-rollback-fail',
      chunks: [chunkDraft('oldrollbacktoken content')]
    })
    const originalReplace = env.store.replaceChunks.bind(env.store)
    env.store.replaceChunks = async (kbId, docId, drafts, options) => {
      if (drafts.some((draft) => draft.content.includes('visionnewtoken'))) {
        const existing = options?.existingRows ?? await env.store.listChunks(docId)
        await env.store.deleteChunksByIds(existing.map((row) => row.id))
        throw new Error('替换 chunks 失败')
      }
      if (drafts.some((draft) => draft.content.includes('oldrollbacktoken'))) {
        throw new Error('回滚失败')
      }
      return originalReplace(kbId, docId, drafts, options)
    }

    const started = await env.service.startPdfVisionReparseJob('pdf-rollback-fail')
    const job = await env.service.waitJob(started.jobId)
    assert.equal(job.status, 'failed')
    assert.equal(job.error, '替换 chunks 失败')
    assert.ok(
      warnings.some((message) =>
        message.includes('failed to roll back chunks') && message.includes('回滚失败')
      )
    )
    const after = await env.store.getDocument('pdf-rollback-fail')
    assert.equal(JSON.parse(after.meta_json).vision.error, '替换 chunks 失败')
  } finally {
    await env.cleanup()
  }
})

test('duplicate re-upload prevents a stale manual vision job from overwriting content or failure meta', async () => {
  const gates = []
  const env = setup({
    vision: async () => {
      const gate = deferred()
      gates.push(gate)
      return gate.promise
    }
  })
  try {
    await insertPdfDoc(env, {
      id: 'pdf-dup-ok',
      fileName: 'ok.pdf',
      bytes: new TextEncoder().encode('%PDF-1.4\nno images\n'),
      chunks: [chunkDraft('oldoktoken')]
    })
    const jobOk = await env.service.startPdfVisionReparseJob('pdf-dup-ok')
    await waitForValue(() => gates.length === 1)
    const newBlob = await env.store.writeBlob(new TextEncoder().encode('%PDF-1.7\nreuploaded ok\n'), 'pdf')
    const newMeta = { reuploaded: true, vectorIndexed: true }
    await env.store.replaceChunks('kb1', 'pdf-dup-ok', [chunkDraft('newduplicatetoken')])
    await env.store.updateDocument('pdf-dup-ok', {
      storage_id: newBlob.storageId,
      content_sha256: newBlob.sha256,
      byte_size: newBlob.byteSize,
      meta_json: JSON.stringify(newMeta),
      chunk_count: 1,
      char_count: 'newduplicatetoken'.length
    })
    const before = await env.store.getDocument('pdf-dup-ok')
    const beforeChunks = await env.store.listChunks('pdf-dup-ok')
    gates[0].resolve({ text: '# Stale Vision\noldvisiontoken', model: 'stale' })
    const view = await env.service.waitJob(jobOk.jobId)
    assert.equal(view.status, 'failed')
    assert.match(view.error, /文档已被更新/u)
    const after = await env.store.getDocument('pdf-dup-ok')
    assert.equal(after.storage_id, newBlob.storageId)
    assert.equal(after.content_sha256, newBlob.sha256)
    assert.equal(after.meta_json, before.meta_json)
    assert.equal(after.toc_json, before.toc_json)
    assert.equal(after.chunk_count, before.chunk_count)
    const afterChunks = await env.store.listChunks('pdf-dup-ok')
    assert.deepEqual(
      afterChunks.map((chunk) => ({ id: chunk.id, content: chunk.content })),
      beforeChunks.map((chunk) => ({ id: chunk.id, content: chunk.content }))
    )
    assert.equal(after.meta_json.includes('vision'), false)

    gates.length = 0
    await insertPdfDoc(env, {
      id: 'pdf-dup-fail',
      fileName: 'fail.pdf',
      bytes: new TextEncoder().encode('%PDF-1.4\nno images\n'),
      chunks: [chunkDraft('oldfailtoken')]
    })
    const jobFail = await env.service.startPdfVisionReparseJob('pdf-dup-fail')
    await waitForValue(() => gates.length === 1)
    const newBlob2 = await env.store.writeBlob(new TextEncoder().encode('%PDF-1.7\nreuploaded fail\n'), 'pdf')
    await env.store.updateDocument('pdf-dup-fail', {
      storage_id: newBlob2.storageId,
      content_sha256: newBlob2.sha256,
      byte_size: newBlob2.byteSize,
      meta_json: JSON.stringify({ reuploaded: true })
    })
    const beforeFailMeta = (await env.store.getDocument('pdf-dup-fail')).meta_json
    gates[0].reject(new Error('provider unsupported'))
    const failView = await env.service.waitJob(jobFail.jobId)
    assert.equal(failView.status, 'failed')
    const afterFail = await env.store.getDocument('pdf-dup-fail')
    assert.equal(afterFail.storage_id, newBlob2.storageId)
    assert.equal(afterFail.meta_json, beforeFailMeta)
  } finally {
    await env.cleanup()
  }
})

test('duplicate re-upload prevents a stale auto PDF transcribe job from committing or writing failure meta', async () => {
  const gates = []
  const env = setup({
    settings: { pdfVisionEnabled: true },
    vision: async () => {
      const gate = deferred()
      gates.push(gate)
      return gate.promise
    }
  })
  try {
    const pdf = pdfWithImages({
      width: 2,
      height: 2,
      colorSpace: 'DeviceRGB',
      filter: 'DCTDecode',
      data: JPEG_BYTES
    })
    await insertPdfDoc(env, {
      id: 'pdf-auto-dup-ok',
      fileName: 'ok.pdf',
      bytes: pdf,
      status: 'pending_transcribe',
      meta: { pageCount: 1, pdfType: 'Scanned' }
    })
    const jobOk = await env.service.startTranscribeJob({ docId: 'pdf-auto-dup-ok', force: true })
    await waitForValue(() => gates.length === 1)
    const newBlob = await env.store.writeBlob(new TextEncoder().encode('%PDF-1.7\nauto reupload ok\n'), 'pdf')
    const newMeta = { reuploaded: true, vectorIndexed: true }
    await env.store.replaceChunks('kb1', 'pdf-auto-dup-ok', [chunkDraft('newautotoken')])
    await env.store.updateDocument('pdf-auto-dup-ok', {
      storage_id: newBlob.storageId,
      content_sha256: newBlob.sha256,
      byte_size: newBlob.byteSize,
      status: 'completed',
      meta_json: JSON.stringify(newMeta),
      chunk_count: 1,
      char_count: 'newautotoken'.length
    })
    const before = await env.store.getDocument('pdf-auto-dup-ok')
    const beforeChunks = await env.store.listChunks('pdf-auto-dup-ok')
    gates[0].resolve({ text: '# Stale Auto\nautostaletoken', model: 'stale' })
    const view = await env.service.waitJob(jobOk.jobId)
    assert.equal(view.status, 'completed')
    const after = await env.store.getDocument('pdf-auto-dup-ok')
    assert.equal(after.storage_id, newBlob.storageId)
    assert.equal(after.content_sha256, newBlob.sha256)
    assert.equal(after.meta_json, before.meta_json)
    assert.equal(after.chunk_count, before.chunk_count)
    const afterChunks = await env.store.listChunks('pdf-auto-dup-ok')
    assert.deepEqual(
      afterChunks.map((chunk) => ({ id: chunk.id, content: chunk.content })),
      beforeChunks.map((chunk) => ({ id: chunk.id, content: chunk.content }))
    )
    assert.equal(after.meta_json.includes('autostaletoken'), false)

    gates.length = 0
    await insertPdfDoc(env, {
      id: 'pdf-auto-dup-fail',
      fileName: 'fail.pdf',
      bytes: new TextEncoder().encode('%PDF-1.4\nno images\n'),
      status: 'pending_transcribe',
      meta: { pageCount: 1 }
    })
    const jobFail = await env.service.startTranscribeJob({ docId: 'pdf-auto-dup-fail', force: true })
    await waitForValue(() => gates.length === 1)
    const newBlob2 = await env.store.writeBlob(new TextEncoder().encode('%PDF-1.7\nauto reupload fail\n'), 'pdf')
    await env.store.updateDocument('pdf-auto-dup-fail', {
      storage_id: newBlob2.storageId,
      content_sha256: newBlob2.sha256,
      byte_size: newBlob2.byteSize,
      status: 'completed',
      meta_json: JSON.stringify({ reuploaded: true })
    })
    const beforeFailMeta = (await env.store.getDocument('pdf-auto-dup-fail')).meta_json
    gates[0].reject(new Error('unsupported direct pdf'))
    const failView = await env.service.waitJob(jobFail.jobId)
    assert.equal(failView.status, 'completed')
    const afterFail = await env.store.getDocument('pdf-auto-dup-fail')
    assert.equal(afterFail.storage_id, newBlob2.storageId)
    assert.equal(afterFail.meta_json, beforeFailMeta)
  } finally {
    await env.cleanup()
  }
})

test('slow multi-page PDF auto transcribe times out with bounded timeout and persists friendly failure meta once', async () => {
  const warnings = []
  const calls = []
  const env = setup({
    logger: { warn: (message) => warnings.push(message) },
    settings: { pdfVisionEnabled: true },
    transcribeTimeoutMs: (job) => (job.kind === 'pdf' ? 30 : 1000),
    vision: async (req) => {
      calls.push({ mimeType: req.mimeType, fileName: req.fileName })
      if (req.mimeType === 'application/pdf') throw new Error('unsupported direct pdf')
      return await new Promise(() => {})
    }
  })
  try {
    const baseline = setup()
    try {
      const pdfTimeout = baseline.service.transcribeManager.timeoutMsFor({ kbId: 'kb1', docId: 'x', kind: 'pdf' })
      assert.ok(pdfTimeout > 45_000)
      assert.ok(pdfTimeout <= 20 * 60_000)
    } finally {
      await baseline.cleanup()
    }

    const rgbRaw = Uint8Array.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0])
    const bytes = pdfWithImages(
      { width: 2, height: 2, colorSpace: 'DeviceRGB', filter: 'DCTDecode', data: JPEG_BYTES },
      {
        width: 2,
        height: 2,
        colorSpace: 'DeviceRGB',
        filter: 'FlateDecode',
        data: deflateSync(rgbRaw)
      }
    )
    await insertPdfDoc(env, {
      id: 'pdf-timeout',
      fileName: 'slow.pdf',
      bytes,
      status: 'pending_transcribe',
      meta: { pageCount: 2, pdfType: 'Scanned', pagesNeedingOcr: [1, 2] }
    })
    const queued = await env.service.transcribe({ docId: 'pdf-timeout', force: true })
    assert.equal(queued.queued, 1)
    await waitForValue(async () => {
      const row = await env.store.getDocument('pdf-timeout')
      return JSON.parse(row.meta_json).vision?.status === 'failed'
    })
    const row = await env.store.getDocument('pdf-timeout')
    assert.equal(row.status, 'pending_transcribe')
    const meta = JSON.parse(row.meta_json)
    assert.equal(meta.pageCount, 2)
    assert.equal(meta.pdfType, 'Scanned')
    assert.equal(meta.vision.error, 'PDF 视觉识别超时，请稍后重试。')
    assert.equal(calls.length, 2)
    assert.ok(warnings.some((message) => message.includes('timed out') && message.includes('pdf-timeout')))

    await env.service.recoverPendingTranscriptions()
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(calls.length, 2)

    // A timeout after a duplicate re-upload must not write failure meta onto the new document.
    calls.length = 0
    warnings.length = 0
    await insertPdfDoc(env, {
      id: 'pdf-timeout-stale',
      fileName: 'stale.pdf',
      bytes,
      status: 'pending_transcribe',
      meta: { pageCount: 2 }
    })
    const staleQueued = await env.service.transcribe({ docId: 'pdf-timeout-stale', force: true })
    assert.equal(staleQueued.queued, 1)
    await waitForValue(() => calls.length === 2)
    const newBlob = await env.store.writeBlob(new TextEncoder().encode('%PDF-1.7\ntimeout reupload\n'), 'pdf')
    await env.store.updateDocument('pdf-timeout-stale', {
      storage_id: newBlob.storageId,
      content_sha256: newBlob.sha256,
      byte_size: newBlob.byteSize,
      status: 'completed',
      meta_json: JSON.stringify({ reuploaded: true })
    })
    const staleMeta = (await env.store.getDocument('pdf-timeout-stale')).meta_json
    await waitForValue(() =>
      warnings.some((message) => message.includes('timed out') && message.includes('pdf-timeout-stale'))
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    const staleAfter = await env.store.getDocument('pdf-timeout-stale')
    assert.equal(staleAfter.storage_id, newBlob.storageId)
    assert.equal(staleAfter.meta_json, staleMeta)
  } finally {
    await env.cleanup()
  }
})

test('direct PDF output containing only page markers is rejected and falls back or fails clearly', async () => {
  const calls = []
  const env = setup({
    vision: async (req) => {
      calls.push(req)
      if (req.mimeType === 'application/pdf') {
        return { text: '<!-- page: 1 -->\n\n<!-- page: 2 -->', model: 'markers-only' }
      }
      return { text: '# Recovered\nrecoveredfrommarkers', model: 'img-model' }
    }
  })
  try {
    await insertPdfDoc(env, { id: 'pdf-markers-fallback' })
    const started = await env.service.startPdfVisionReparseJob('pdf-markers-fallback')
    const job = await env.service.waitJob(started.jobId)
    assert.equal(job.status, 'completed')
    assert.equal(job.result.source, 'images')
    assert.deepEqual(calls.map((call) => call.mimeType), ['application/pdf', 'image/jpeg'])
    const doc = await env.store.getDocument('pdf-markers-fallback')
    assert.equal(JSON.parse(doc.meta_json).vision.status, 'done')
    const chunks = await env.store.listChunks('pdf-markers-fallback')
    assert.ok(chunks.some((chunk) => chunk.content.includes('recoveredfrommarkers')))

    calls.length = 0
    await insertPdfDoc(env, {
      id: 'pdf-markers-fail',
      bytes: new TextEncoder().encode('%PDF-1.4\nno images\n')
    })
    const startedFail = await env.service.startPdfVisionReparseJob('pdf-markers-fail')
    const failJob = await env.service.waitJob(startedFail.jobId)
    assert.equal(failJob.status, 'failed')
    assert.equal(failJob.error, PDF_VISION_UNSUPPORTED_MESSAGE)
    const failDoc = await env.store.getDocument('pdf-markers-fail')
    assert.equal(JSON.parse(failDoc.meta_json).vision.status, 'failed')
    assert.equal(JSON.parse(failDoc.meta_json).vision.error, PDF_VISION_UNSUPPORTED_MESSAGE)
  } finally {
    await env.cleanup()
  }
})

test('post-commit scheduling failures never downgrade a committed PDF vision result', async () => {
  const warnings = []
  const env = setup({
    logger: { warn: (message) => warnings.push(message) },
    vision: async () => ({ text: '# Committed Vision\ncommittedvisiontoken', model: 'm' })
  })
  try {
    await insertPdfDoc(env, { id: 'pdf-post', chunks: [chunkDraft('oldposttoken')] })
    env.service.index.applySavedChunks = async () => {
      throw new Error('cache boom')
    }
    env.service.index.scheduleVectorSync = () => {
      throw new Error('vector boom')
    }
    env.service.ingest.queuePendingChildImages = async () => {
      throw new Error('children boom')
    }
    env.service.docTx.hooks.scheduleEnrichment = () => {
      throw new Error('enrichment boom')
    }
    env.service.index.maybeScheduleAutoVectorBackfill = async () => {
      throw new Error('backfill boom')
    }

    const started = await env.service.startPdfVisionReparseJob('pdf-post')
    const job = await env.service.waitJob(started.jobId)
    assert.equal(job.status, 'completed')
    assert.equal(job.error, null)
    const doc = await env.store.getDocument('pdf-post')
    const meta = JSON.parse(doc.meta_json)
    assert.equal(meta.vision.status, 'done')
    assert.equal(meta.vision.error, undefined)
    const chunks = await env.store.listChunks('pdf-post')
    assert.ok(chunks.some((chunk) => chunk.content.includes('committedvisiontoken')))
    for (const needle of [
      'cache boom',
      'vector boom',
      'children boom',
      'enrichment boom',
      'backfill boom'
    ]) {
      assert.ok(
        warnings.some((message) => message.includes(needle)),
        `expected warning containing ${needle}`
      )
    }
  } finally {
    await env.cleanup()
  }
})
