import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KbService } from '../src/service.ts'
import { KbStore } from '../src/runtime/store.ts'
import { InvalidArgumentError, PermissionError } from '../src/infra/policy/acl.ts'
import { SecurityError } from '../src/infra/security.ts'

const TOOL_STUBS = new Map([
  [
    '@chatluna/schema',
    `
      const makeChain = () => ({
        _description: '',
        description(text) { this._description = text; return this },
        required() { return this },
        default() { return this },
        label() { return this },
        min() { return this },
        max() { return this },
        role() { return this }
      })
      export const Schema = {
        string: () => makeChain(),
        natural: () => makeChain(),
        boolean: () => makeChain(),
        object: (shape) => ({ ...makeChain(), shape }),
        union: (items) => ({ ...makeChain(), items }),
        array: (item) => ({ ...makeChain(), item }),
        const: (value) => ({ ...makeChain(), value })
      }
    `
  ],
  ['@chatluna/tool', 'export function defineTool(definition) { return definition }']
])
for (const [specifier, source] of TOOL_STUBS) {
  TOOL_STUBS.set(specifier, `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
}
registerHooks({
  resolve(specifier, context, nextResolve) {
    const url = TOOL_STUBS.get(specifier)
    if (url !== undefined) return { url, shortCircuit: true }
    return nextResolve(specifier, context)
  }
})
const { buildKbTools } = await import('../src/tools/index.ts')

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
const PNG_BYTES_2 = new Uint8Array([...PNG_BYTES, 0x02])
const PNG_BYTES_3 = new Uint8Array([...PNG_BYTES, 0x03])
const PNG_BYTES_4 = new Uint8Array([...PNG_BYTES, 0x04])
const PNG_BYTES_5 = new Uint8Array([...PNG_BYTES, 0x05])
const WAV_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45, 0x01, 0x02
])
const WAV_BYTES_2 = new Uint8Array([...WAV_BYTES, 0x09])
const MP3_BYTES = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00])
const PDF_BYTES = new TextEncoder().encode('%PDF-1.4\nbody')
const TEXT_BYTES = new TextEncoder().encode('plain text')
const ZIP_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00])

const CALL = { location: { isDirect: true, platform: 'test', user: 'u1' }, actor: { user: 'u1' } }

function makeStorage(files = {}) {
  const created = []
  const getCalls = []
  const storage = {
    async getTempFile(id) {
      getCalls.push(id)
      const entry = files[id]
      if (entry === undefined || entry === null) return null
      if (entry instanceof Error) throw entry
      const data = entry.rejectData === true
        ? Promise.reject(new Error('storage backend secret token'))
        : Promise.resolve(Buffer.from(entry.data))
      return {
        id,
        name: entry.name ?? `${id}.bin`,
        type: entry.type ?? null,
        size: entry.size ?? (entry.data?.byteLength ?? 0),
        data
      }
    },
    async createTempFile(buffer, filename, options) {
      if (storage.failCreate) throw new Error('temp storage failed')
      created.push({ buffer, filename, options })
      return {
        id: `tmp-${created.length}`,
        name: filename,
        type: options?.mimeType ?? null,
        size: buffer.byteLength,
        data: Promise.resolve(buffer)
      }
    }
  }
  storage.created = created
  storage.getCalls = getCalls
  return storage
}

function makeCtx(values = {}) {
  const map = new Map(Object.entries({ permissions: { async levelOf() { return 4 } }, ...values }))
  return {
    get(name) {
      return map.get(name)
    }
  }
}

function makeConfig(overrides = {}) {
  return {
    knowledgeBaseId: 'kb1',
    publicKbs: [],
    mediaDir: '',
    extraRoots: [],
    toolPrefix: 'kb_',
    rules: [
      {
        id: 'test',
        match: { platform: 'test', userId: 'u1' },
        readableKbs: ['*'],
        writableKbs: ['*'],
        manageableKbs: ['*']
      }
    ],
    ...overrides
  }
}

function makeCaptureService() {
  const calls = {
    ingestText: [],
    ingestImage: [],
    ingestAudio: [],
    ingestFile: [],
    ingestZip: [],
    search: [],
    searchMulti: []
  }
  let searchResult = {
    kbId: 'kb1',
    query: 'q',
    terms: ['q'],
    mode: 'keyword',
    degraded: false,
    hits: []
  }
  const service = {
    store: { async getDocument() { return undefined } },
    kbAccessRef(id) {
      return { id, name: id === 'kb1' ? 'KB1' : id === 'kb2' ? 'KB2' : id }
    },
    async refreshKbMeta() {},
    listKbCatalog() {
      return [
        { id: 'kb1', name: 'KB1', description: '' },
        { id: 'kb2', name: 'KB2', description: '' }
      ]
    },
    docListView(doc) {
      return doc
    },
    async ingestText(input) {
      calls.ingestText.push(input)
      return { doc: { id: 'txt-doc', kbId: input.kbId }, duplicate: false, indexed: true }
    },
    async ingestImage(input) {
      calls.ingestImage.push(input)
      return { doc: { id: 'img-doc', kbId: input.kbId }, duplicate: false, indexed: true }
    },
    async ingestAudio(input) {
      calls.ingestAudio.push(input)
      return { doc: { id: 'aud-doc', kbId: input.kbId }, duplicate: false, indexed: true }
    },
    async ingestFile(input) {
      calls.ingestFile.push(input)
      return { doc: { id: 'file-doc', kbId: input.kbId }, duplicate: false, indexed: true }
    },
    async ingestZip(input) {
      calls.ingestZip.push(input)
      return { imported: 1, skipped: 0, duplicate: 0, failed: 0, entries: [] }
    },
    async search(input) {
      calls.search.push(input)
      return searchResult
    },
    async searchMulti(kbIds, input) {
      calls.searchMulti.push({ kbIds: [...kbIds], input })
      return { ...searchResult, kbId: '*', searched_kb_ids: [...kbIds] }
    },
    setSearchResult(value) {
      searchResult = value
    }
  }
  return { service, calls }
}

function makeHit(overrides = {}) {
  return {
    chunkId: 'c1',
    docId: 'd1',
    kbId: 'kb1',
    title: 'Doc',
    docKind: 'text',
    docDate: null,
    effectiveFrom: null,
    effectiveUntil: null,
    chunkIndex: 0,
    sectionTitle: '',
    headingPath: '',
    headingLevel: 1,
    pageNo: null,
    snippet: 'snippet',
    bm25Score: 1,
    bm25Rank: 1,
    bm25MatchedTerms: 1,
    vectorScore: null,
    vectorRank: null,
    rrfScore: 0.5,
    degraded: false,
    ...overrides
  }
}

function makeSearchHarness({ docs = {}, blobs = {}, storage, ctxValues = {}, call = CALL, config = makeConfig() } = {}) {
  const { service, calls } = makeCaptureService()
  const readBlobCalls = []
  service.store = {
    async getDocument(id) {
      return docs[id]
    },
    async readBlob(storageId) {
      readBlobCalls.push(storageId)
      const data = blobs[storageId]
      if (data === undefined) return undefined
      if (data instanceof Error) throw data
      return data
    }
  }
  const ctx = makeCtx({
    ...(storage === undefined ? {} : { 'chatluna:storage': storage }),
    ...ctxValues
  })
  const tools = buildKbTools({ ctx, service, config })
  const read = tools.find((tool) => tool.name === 'kb_read')
  assert.ok(read !== undefined)
  return { service, calls, read, ctx, readBlobCalls }
}

test('kb_read search resolves storage:// image and audio queries, validates and forwards queryAudio after ACL', async () => {
  const bigActual = new Uint8Array(5 * 1024 * 1024 + 1)
  bigActual.set(PNG_BYTES.subarray(0, 8))
  const storage = makeStorage({
    imgGood: { data: PNG_BYTES, name: 'query.png', type: 'image/png' },
    audGood: { data: WAV_BYTES, name: 'query.wav', type: 'audio/wav' },
    imgWrong: { data: TEXT_BYTES, name: 'wrong.txt', type: 'text/plain' },
    audWrong: { data: PNG_BYTES, name: 'wrong.png', type: 'image/png' },
    imgReportedBig: { data: PNG_BYTES, size: 5 * 1024 * 1024 + 1 },
    imgActualBig: { data: bigActual },
    audReportedBig: { data: WAV_BYTES, size: 10 * 1024 * 1024 + 1 },
    expired: new Error('backend token abc'),
    rejectedData: { data: PNG_BYTES, rejectData: true, name: 'query.png' }
  })
  const { calls, read } = makeSearchHarness({ storage })

  const imageSearch = await read.run({ action: 'search', kb_id: 'kb1', image: 'storage://imgGood' }, CALL)
  assert.equal(calls.search.length, 1)
  assert.equal(calls.search[0].query, undefined)
  assert.equal(calls.search[0].queryImage.mime, 'image/png')
  assert.deepEqual([...calls.search[0].queryImage.bytes], [...PNG_BYTES])
  assert.equal(Object.hasOwn(calls.search[0], 'queryAudio'), false)
  assert.equal(imageSearch.hits.length, 0)

  const audioSearch = await read.run({ action: 'search', kb_id: 'kb1', audio: 'storage://audGood' }, CALL)
  assert.equal(calls.search.length, 2)
  assert.equal(calls.search[1].query, undefined)
  assert.equal(calls.search[1].queryImage, undefined)
  assert.equal(calls.search[1].queryAudio.mime, 'audio/wav')
  assert.deepEqual([...calls.search[1].queryAudio.bytes], [...WAV_BYTES])
  assert.equal(audioSearch.hits.length, 0)

  await read.run({ action: 'search', audio: 'storage://audGood' }, CALL)
  assert.equal(calls.searchMulti.length, 1)
  assert.deepEqual(calls.searchMulti[0].kbIds, ['kb1', 'kb2'])
  assert.equal(calls.searchMulti[0].input.queryAudio.mime, 'audio/wav')
  assert.equal(calls.searchMulti[0].input.queryImage, undefined)

  const wavDataUri = `data:audio/wav;base64,${Buffer.from(WAV_BYTES).toString('base64')}`
  await read.run({ action: 'search', kb_id: 'kb1', audio: wavDataUri }, CALL)
  assert.equal(calls.search.at(-1).queryAudio.mime, 'audio/wav')

  const searchCount = calls.search.length
  await assert.rejects(
    read.run({ action: 'search', kb_id: 'kb1', image: 'storage://imgGood', audio: 'storage://audGood' }, CALL),
    (error) => error instanceof InvalidArgumentError
  )
  await assert.rejects(
    read.run({ action: 'search', kb_id: 'kb1' }, CALL),
    (error) => error instanceof InvalidArgumentError
  )
  await assert.rejects(
    read.run({ action: 'search', kb_id: 'kb1', image: 'storage://missing' }, CALL),
    (error) => error instanceof InvalidArgumentError
  )
  const expiredImage = await read
    .run({ action: 'search', kb_id: 'kb1', image: 'storage://expired' }, CALL)
    .then(() => undefined, (error) => error)
  assert.ok(expiredImage instanceof InvalidArgumentError)
  assert.equal(expiredImage.message.includes('token'), false)
  const rejectedData = await read
    .run({ action: 'search', kb_id: 'kb1', image: 'storage://rejectedData' }, CALL)
    .then(() => undefined, (error) => error)
  assert.ok(rejectedData instanceof InvalidArgumentError)
  assert.equal(rejectedData.message.includes('secret'), false)
  await assert.rejects(
    read.run({ action: 'search', kb_id: 'kb1', image: 'storage://' }, CALL),
    (error) => error instanceof InvalidArgumentError
  )
  const invalidRefCalls = storage.getCalls.length
  for (const ref of ['storage://../x', 'storage://a/b', 'storage://a\\b', 'storage://%2e%2e%2fx']) {
    await assert.rejects(
      read.run({ action: 'search', kb_id: 'kb1', image: ref }, CALL),
      (error) => error instanceof InvalidArgumentError && error.message.includes('invalid storage:// reference')
    )
  }
  assert.equal(storage.getCalls.length, invalidRefCalls)
  await assert.rejects(
    read.run({ action: 'search', kb_id: 'kb1', image: 'storage://imgWrong' }, CALL),
    (error) => error instanceof InvalidArgumentError
  )
  await assert.rejects(
    read.run({ action: 'search', kb_id: 'kb1', audio: 'storage://audWrong' }, CALL),
    (error) => error instanceof InvalidArgumentError
  )
  await assert.rejects(
    read.run({ action: 'search', kb_id: 'kb1', image: 'storage://imgReportedBig' }, CALL),
    (error) => error instanceof InvalidArgumentError
  )
  await assert.rejects(
    read.run({ action: 'search', kb_id: 'kb1', image: 'storage://imgActualBig' }, CALL),
    (error) => error instanceof InvalidArgumentError
  )
  await assert.rejects(
    read.run({ action: 'search', kb_id: 'kb1', audio: 'storage://audReportedBig' }, CALL),
    (error) => error instanceof InvalidArgumentError
  )
  assert.equal(calls.search.length, searchCount)

  const aclStorage = makeStorage({ aclImg: { data: PNG_BYTES, name: 'acl.png', type: 'image/png' } })
  const aclHarness = makeSearchHarness({
    storage: aclStorage,
    config: makeConfig({
      knowledgeBaseId: 'kb2',
      rules: [
        {
          id: 'kb2-only',
          match: { platform: 'test', userId: 'u1' },
          readableKbs: ['kb2'],
          writableKbs: [],
          manageableKbs: []
        }
      ]
    })
  })
  await assert.rejects(
    aclHarness.read.run({ action: 'search', kb_id: 'kb1', image: 'storage://aclImg' }, CALL),
    (error) => error instanceof PermissionError
  )
  assert.equal(aclStorage.getCalls.length, 0)
  assert.equal(aclHarness.calls.search.length, 0)
})

test('kb_write storage:// ingestion forwards raw bytes for image, audio, file and text images with validation', async () => {
  const storage = makeStorage({
    png1: { data: PNG_BYTES, name: 'album/photo.png', type: 'image/png' },
    png2: { data: PNG_BYTES, name: 'two.png', type: 'image/png' },
    png3: { data: PNG_BYTES, name: 'three.png', type: 'image/png' },
    png4: { data: PNG_BYTES, name: 'four.png', type: 'image/png' },
    png5: { data: PNG_BYTES, name: 'five.png', type: 'image/png' },
    pngNoExt: { data: PNG_BYTES, name: 'clip', type: null },
    pngWrongExt: { data: PNG_BYTES, name: 'clip.txt', type: 'text/plain' },
    wav1: { data: WAV_BYTES, name: 'voice.wav', type: 'audio/wav' },
    pdf1: { data: PDF_BYTES, name: 'manual.pdf', type: 'application/pdf' },
    pdfNoExt: { data: PDF_BYTES, name: '', type: null },
    zip1: { data: ZIP_BYTES, name: 'bundle.zip', type: 'application/zip' },
    wrongImg: { data: WAV_BYTES, name: 'notimage.wav', type: 'audio/wav' },
    wrongAud: { data: PNG_BYTES, name: 'notaudio.png', type: 'image/png' },
    tooBig: { data: PNG_BYTES, size: 50 * 1024 * 1024 + 1 },
    expired: new Error('storage secret')
  })
  const { service, calls } = makeCaptureService()
  const ctx = makeCtx({ 'chatluna:storage': storage })
  const tools = buildKbTools({ ctx, service, config: makeConfig() })
  const write = tools.find((tool) => tool.name === 'kb_write')
  assert.ok(write !== undefined)

  await write.run(
    {
      action: 'ingest_image',
      kb_id: 'kb1',
      file: 'storage://png1',
      caption: 'cap',
      description: 'desc',
      ocr_text: 'ocr',
      tags: ['t1']
    },
    CALL
  )
  assert.equal(calls.ingestImage.length, 1)
  const firstImage = calls.ingestImage[0]
  assert.equal(firstImage.fileName, 'photo.png')
  assert.deepEqual([...firstImage.bytes], [...PNG_BYTES])
  assert.equal(firstImage.base64, undefined)
  assert.equal(firstImage.filePath, undefined)
  assert.equal(firstImage.description, 'desc')
  assert.equal(firstImage.ocrText, 'ocr')
  assert.equal(firstImage.caption, 'cap')
  assert.deepEqual(firstImage.tags, ['t1'])

  await write.run({ action: 'ingest_image', kb_id: 'kb1', url: 'storage://pngNoExt' }, CALL)
  assert.equal(calls.ingestImage.at(-1).fileName, 'clip.png')
  assert.equal(calls.ingestImage.at(-1).url, undefined)
  await write.run({ action: 'ingest_image', kb_id: 'kb1', base64: 'storage://pngWrongExt' }, CALL)
  assert.equal(calls.ingestImage.at(-1).fileName, 'clip.png')
  assert.equal(calls.ingestImage.at(-1).base64, undefined)

  await write.run(
    {
      action: 'ingest_image',
      kb_id: 'kb1',
      images: [
        { filePath: 'storage://png1', caption: 'a' },
        { file_path: 'storage://png2', caption: 'b' },
        { file: 'storage://png3', caption: 'c' },
        { base64: 'storage://png4', caption: 'd' },
        { url: 'storage://png5', caption: 'e' }
      ]
    },
    CALL
  )
  const imageBatch = calls.ingestImage.slice(-5)
  assert.deepEqual(imageBatch.map((input) => input.fileName), ['photo.png', 'two.png', 'three.png', 'four.png', 'five.png'])
  assert.deepEqual(imageBatch.map((input) => input.caption), ['a', 'b', 'c', 'd', 'e'])
  for (const input of imageBatch) {
    assert.deepEqual([...input.bytes], [...PNG_BYTES])
    assert.equal(input.filePath, undefined)
    assert.equal(input.base64, undefined)
    assert.equal(input.url, undefined)
  }

  await write.run(
    {
      action: 'ingest_text',
      kb_id: 'kb1',
      title: 'Mixed',
      content: 'Body',
      images: [{ base64: 'storage://png2', caption: 'mix' }]
    },
    CALL
  )
  assert.equal(calls.ingestText.length, 1)
  assert.equal(calls.ingestText[0].content, 'Body')
  assert.equal(calls.ingestText[0].images.length, 1)
  assert.equal(calls.ingestText[0].images[0].fileName, 'two.png')
  assert.deepEqual([...calls.ingestText[0].images[0].bytes], [...PNG_BYTES])
  assert.equal(calls.ingestText[0].images[0].base64, undefined)

  await write.run(
    {
      action: 'ingest_audio',
      kb_id: 'kb1',
      url: 'storage://wav1',
      title: 'Voice',
      transcript: 'hello',
      summary: 'sum',
      tags: ['a1']
    },
    CALL
  )
  assert.equal(calls.ingestAudio.length, 1)
  assert.equal(calls.ingestAudio[0].fileName, 'voice.wav')
  assert.deepEqual([...calls.ingestAudio[0].bytes], [...WAV_BYTES])
  assert.equal(calls.ingestAudio[0].url, undefined)
  assert.equal(calls.ingestAudio[0].transcript, 'hello')
  assert.equal(calls.ingestAudio[0].summary, 'sum')
  assert.deepEqual(calls.ingestAudio[0].tags, ['a1'])

  await write.run(
    {
      action: 'ingest_file',
      kb_id: 'kb1',
      base64: 'storage://pdf1',
      title: 'Manual',
      caption: 'Cap',
      folder_path: 'docs',
      tags: ['f1'],
      description: 'D',
      ocr_text: 'O',
      transcript: 'T',
      summary: 'S',
      doc_date: '2026-01-02',
      effective_from: '2026-01-01',
      effective_until: '2026-12-31',
      on_duplicate: 'update',
      source_path: 'stored/manual.pdf'
    },
    CALL
  )
  assert.equal(calls.ingestFile.length, 1)
  const fileInput = calls.ingestFile[0]
  assert.equal(fileInput.kbId, 'kb1')
  assert.equal(fileInput.fileName, 'manual.pdf')
  assert.deepEqual([...fileInput.bytes], [...PDF_BYTES])
  assert.equal(fileInput.title, 'Manual')
  assert.equal(fileInput.caption, 'Cap')
  assert.equal(fileInput.folderPath, 'docs')
  assert.deepEqual(fileInput.tags, ['f1'])
  assert.equal(fileInput.description, 'D')
  assert.equal(fileInput.ocrText, 'O')
  assert.equal(fileInput.transcript, 'T')
  assert.equal(fileInput.summary, 'S')
  assert.equal(fileInput.docDate, '2026-01-02')
  assert.equal(fileInput.effectiveFrom, '2026-01-01')
  assert.equal(fileInput.effectiveUntil, '2026-12-31')
  assert.equal(fileInput.onDuplicate, 'update')
  assert.equal(fileInput.sourcePath, 'stored/manual.pdf')
  assert.equal(calls.ingestZip.length, 0)

  await write.run({ action: 'ingest_file', kb_id: 'kb1', file: 'storage://zip1' }, CALL)
  assert.equal(calls.ingestZip.length, 1)
  assert.equal(calls.ingestZip[0].fileName, 'bundle.zip')
  assert.deepEqual([...calls.ingestZip[0].bytes], [...ZIP_BYTES])
  await write.run({ action: 'ingest_file', kb_id: 'kb1', url: 'storage://zip1' }, CALL)
  assert.equal(calls.ingestZip.length, 2)
  assert.equal(calls.ingestZip[1].fileName, 'bundle.zip')
  await write.run({ action: 'ingest_file', kb_id: 'kb1', file: 'storage://pdfNoExt' }, CALL)
  assert.equal(calls.ingestFile.at(-1).fileName, 'upload.pdf')

  const invalidIngestCalls = storage.getCalls.length
  for (const ref of ['storage://../x', 'storage://a/b', 'storage://a\\b', 'storage://%2e%2e%2fx']) {
    await assert.rejects(
      write.run({ action: 'ingest_image', kb_id: 'kb1', file: ref }, CALL),
      (error) => error instanceof InvalidArgumentError && error.message.includes('invalid storage:// reference')
    )
  }
  assert.equal(storage.getCalls.length, invalidIngestCalls)

  const imageCount = calls.ingestImage.length
  const audioCount = calls.ingestAudio.length
  await assert.rejects(
    write.run({ action: 'ingest_image', kb_id: 'kb1', file: 'storage://wrongImg' }, CALL),
    (error) => error instanceof InvalidArgumentError
  )
  await assert.rejects(
    write.run({ action: 'ingest_audio', kb_id: 'kb1', file: 'storage://wrongAud' }, CALL),
    (error) => error instanceof InvalidArgumentError
  )
  await assert.rejects(
    write.run({ action: 'ingest_image', kb_id: 'kb1', file: 'storage://tooBig' }, CALL),
    (error) => error instanceof InvalidArgumentError
  )
  await assert.rejects(
    write.run({ action: 'ingest_image', kb_id: 'kb1', file: 'storage://missing' }, CALL),
    (error) => error instanceof InvalidArgumentError
  )
  const expiredError = await write
    .run({ action: 'ingest_image', kb_id: 'kb1', file: 'storage://expired' }, CALL)
    .then(() => undefined, (error) => error)
  assert.ok(expiredError instanceof InvalidArgumentError)
  assert.equal(expiredError.message.includes('secret'), false)
  assert.equal(calls.ingestImage.length, imageCount)
  assert.equal(calls.ingestAudio.length, audioCount)

  await write.run({ action: 'ingest_image', kb_id: 'kb1', base64: 'AAAA' }, CALL)
  assert.equal(calls.ingestImage.at(-1).base64, 'AAAA')
  assert.equal(calls.ingestImage.at(-1).bytes, undefined)
  await write.run({ action: 'ingest_audio', kb_id: 'kb1', base64: 'AAAA' }, CALL)
  assert.equal(calls.ingestAudio.at(-1).base64, 'AAAA')
  assert.equal(calls.ingestAudio.at(-1).bytes, undefined)
})

test('search hits carry storage:// mediaRef/mediaRefs and degrade silently when storage or blobs are unavailable', async () => {
  const docs = {
    imgDoc: {
      id: 'imgDoc',
      kb_id: 'kb1',
      kind: 'image',
      storage_id: 'blob-img',
      file_name: 'img.png',
      mime: 'image/png',
      parent_doc_id: null
    },
    audDoc: {
      id: 'audDoc',
      kb_id: 'kb1',
      kind: 'audio',
      storage_id: 'blob-aud',
      file_name: 'aud.mp3',
      mime: 'audio/mpeg',
      parent_doc_id: null
    },
    textDoc: {
      id: 'textDoc',
      kb_id: 'kb1',
      kind: 'text',
      storage_id: 'blob-text',
      file_name: 't.md',
      mime: 'text/markdown',
      parent_doc_id: null
    },
    in1: { id: 'in1', kb_id: 'kb1', kind: 'image', storage_id: 'blob-i1', file_name: 'i1.png', mime: 'image/png', parent_doc_id: 'textDoc' },
    in2: { id: 'in2', kb_id: 'kb1', kind: 'image', storage_id: 'blob-i2', file_name: 'i2.png', mime: 'image/png', parent_doc_id: 'textDoc' },
    in3: { id: 'in3', kb_id: 'kb1', kind: 'image', storage_id: 'blob-i3', file_name: 'i3.png', mime: 'image/png', parent_doc_id: 'textDoc' },
    in4: { id: 'in4', kb_id: 'kb1', kind: 'image', storage_id: 'blob-i4', file_name: 'i4.png', mime: 'image/png', parent_doc_id: 'textDoc' },
    badKb: { id: 'badKb', kb_id: 'kb2', kind: 'image', storage_id: 'blob-bad', file_name: 'bad.png', mime: 'image/png', parent_doc_id: 'textDoc' },
    badParent: { id: 'badParent', kb_id: 'kb1', kind: 'image', storage_id: 'blob-bad2', file_name: 'bad2.png', mime: 'image/png', parent_doc_id: 'otherDoc' },
    badNoBlob: { id: 'badNoBlob', kb_id: 'kb1', kind: 'image', storage_id: '', file_name: 'bad3.png', mime: 'image/png', parent_doc_id: 'textDoc' }
  }
  const blobs = {
    'blob-img': PNG_BYTES,
    'blob-aud': MP3_BYTES,
    'blob-i1': PNG_BYTES_2,
    'blob-i2': PNG_BYTES_3,
    'blob-i3': PNG_BYTES_4,
    'blob-i4': PNG_BYTES_5,
    'blob-bad': PNG_BYTES,
    'blob-bad2': PNG_BYTES
  }
  const hits = [
    makeHit({ chunkId: 'c1', docId: 'imgDoc', docKind: 'image' }),
    makeHit({ chunkId: 'c2', docId: 'audDoc', docKind: 'audio' }),
    makeHit({
      chunkId: 'c3',
      docId: 'textDoc',
      docKind: 'text',
      assetIds: ['in1', 'badKb', 'badParent', 'badNoBlob', 'in2', 'in3', 'in4']
    }),
    makeHit({ chunkId: 'c4', docId: 'imgDoc', docKind: 'image' })
  ]
  const storage = makeStorage()
  const harness = makeSearchHarness({ docs, blobs, storage })
  harness.service.setSearchResult({
    kbId: 'kb1',
    query: 'q',
    terms: ['q'],
    mode: 'hybrid',
    degraded: false,
    hits
  })
  const result = await harness.read.run({ action: 'search', kb_id: 'kb1', query: 'q' }, CALL)
  assert.equal(Object.hasOwn(result, 'content'), false)
  assert.equal(storage.created.length, 5)
  const createdNames = storage.created.map((entry) => entry.filename)
  assert.deepEqual(createdNames, ['img.png', 'aud.mp3', 'i1.png', 'i2.png', 'i3.png'])
  for (const entry of storage.created) {
    assert.ok(Buffer.isBuffer(entry.buffer))
    assert.equal(entry.options.expireHours, 1)
  }
  assert.equal(storage.created[0].options.mimeType, 'image/png')
  assert.equal(storage.created[1].options.mimeType, 'audio/mpeg')
  assert.deepEqual([...storage.created[0].buffer], [...PNG_BYTES])

  const [h1, h2, h3, h4] = result.hits
  assert.equal(h1.mediaRef, 'storage://tmp-1')
  assert.equal(h1.mediaType, 'image/png')
  assert.equal(h2.mediaRef, 'storage://tmp-2')
  assert.equal(h2.mediaType, 'audio/mpeg')
  assert.deepEqual(h3.mediaRefs, ['storage://tmp-3', 'storage://tmp-4', 'storage://tmp-5'])
  assert.equal(h3.mediaRef, undefined)
  assert.equal(h4.mediaRef, 'storage://tmp-1')
  assert.equal(storage.created.length, 5)

  const noStorageHarness = makeSearchHarness({ docs, blobs })
  noStorageHarness.service.setSearchResult({
    kbId: 'kb1',
    query: 'q',
    terms: ['q'],
    mode: 'hybrid',
    degraded: false,
    hits
  })
  const degraded = await noStorageHarness.read.run({ action: 'search', kb_id: 'kb1', query: 'q' }, CALL)
  assert.equal(degraded.hits.length, 4)
  for (const hit of degraded.hits) {
    assert.equal(Object.hasOwn(hit, 'mediaRef'), false)
    assert.equal(Object.hasOwn(hit, 'mediaRefs'), false)
  }

  const missingBlobHarness = makeSearchHarness({ docs, blobs: {}, storage: makeStorage() })
  missingBlobHarness.service.setSearchResult({
    kbId: 'kb1',
    query: 'q',
    terms: ['q'],
    mode: 'hybrid',
    degraded: false,
    hits
  })
  const missingBlob = await missingBlobHarness.read.run({ action: 'search', kb_id: 'kb1', query: 'q' }, CALL)
  assert.equal(missingBlob.hits.length, 4)
  assert.equal(Object.hasOwn(missingBlob.hits[0], 'mediaRef'), false)

  const failStorage = makeStorage()
  failStorage.failCreate = true
  const failHarness = makeSearchHarness({ docs, blobs, storage: failStorage })
  failHarness.service.setSearchResult({
    kbId: 'kb1',
    query: 'q',
    terms: ['q'],
    mode: 'hybrid',
    degraded: false,
    hits
  })
  const failed = await failHarness.read.run({ action: 'search', kb_id: 'kb1', query: 'q' }, CALL)
  assert.equal(failed.hits.length, 4)
  assert.equal(Object.hasOwn(failed.hits[0], 'mediaRef'), false)
})

test('attach_media adds up to 3 unique image ChatFileBlocks only for image-capable models and render.result roundtrips', async () => {
  const docs = {
    imgDoc: {
      id: 'imgDoc', kb_id: 'kb1', kind: 'image', storage_id: 'blob-img', file_name: 'img.png', mime: 'image/png',
      parent_doc_id: null, meta_json: JSON.stringify({ caption: '  Standalone\n  diagram  ', vision: { description: 'A wide diagram' } })
    },
    audDoc: { id: 'audDoc', kb_id: 'kb1', kind: 'audio', storage_id: 'blob-aud', file_name: 'aud.mp3', mime: 'audio/mpeg', parent_doc_id: null },
    textDoc: { id: 'textDoc', kb_id: 'kb1', kind: 'text', storage_id: 'blob-text', file_name: 't.md', mime: 'text/markdown', parent_doc_id: null },
    in1: {
      id: 'in1', kb_id: 'kb1', kind: 'image', storage_id: 'blob-i1', file_name: 'i1.png', mime: 'image/png',
      parent_doc_id: 'textDoc', meta_json: JSON.stringify({ vision: { description: 'Inline\n description' } })
    },
    in2: { id: 'in2', kb_id: 'kb1', kind: 'image', storage_id: 'blob-i2', file_name: 'i2.png', mime: 'image/png', parent_doc_id: 'textDoc' },
    in3: { id: 'in3', kb_id: 'kb1', kind: 'image', storage_id: 'blob-i3', file_name: 'i3.png', mime: 'image/png', parent_doc_id: 'textDoc' },
    in4: { id: 'in4', kb_id: 'kb1', kind: 'image', storage_id: 'blob-i4', file_name: 'i4.png', mime: 'image/png', parent_doc_id: 'textDoc' }
  }
  const blobs = {
    'blob-img': PNG_BYTES,
    'blob-aud': MP3_BYTES,
    'blob-i1': PNG_BYTES_2,
    'blob-i2': PNG_BYTES_3,
    'blob-i3': PNG_BYTES_4,
    'blob-i4': PNG_BYTES_5
  }
  const hits = [
    makeHit({ chunkId: 'c1', docId: 'imgDoc', docKind: 'image' }),
    makeHit({ chunkId: 'c2', docId: 'audDoc', docKind: 'audio' }),
    makeHit({ chunkId: 'c3', docId: 'textDoc', docKind: 'text', assetIds: ['in1', 'in2', 'in3', 'in4'] })
  ]
  const storage = makeStorage()
  const capsCalls = []
  const ai = {
    caps(key) {
      capsCalls.push(key)
      return { image: true, audio: true }
    }
  }
  const agent = { options: { config: { provider: 'optP', model: 'optM' } } }
  const call = { ...CALL, agent }
  const harness = makeSearchHarness({ docs, blobs, storage, ctxValues: { ai } })
  harness.service.setSearchResult({
    kbId: 'kb1',
    query: 'q',
    terms: ['q'],
    mode: 'hybrid',
    degraded: false,
    hits
  })

  const defaultResult = await harness.read.run({ action: 'search', kb_id: 'kb1', query: 'q' }, call)
  assert.equal(Object.hasOwn(defaultResult, 'content'), false)
  assert.ok(defaultResult.hits[0].mediaRef.startsWith('storage://'))
  assert.equal(capsCalls.length, 0)

  const attached = await harness.read.run({ action: 'search', kb_id: 'kb1', query: 'q', attach_media: true }, call)
  assert.deepEqual(capsCalls, ['optP:optM'])
  assert.ok(Array.isArray(attached.content))
  assert.equal(attached.content.length, 4)
  assert.equal(attached.content[0].type, 'text')
  const fileBlocks = attached.content.slice(1)
  assert.equal(fileBlocks.length, 3)
  assert.deepEqual(fileBlocks.map((block) => block.filename), ['img.png', 'i1.png', 'i2.png'])
  assert.deepEqual(fileBlocks.map((block) => block.mediaType), ['image/png', 'image/png', 'image/png'])
  assert.deepEqual(fileBlocks.map((block) => block.fileSize), [PNG_BYTES.byteLength, PNG_BYTES_2.byteLength, PNG_BYTES_3.byteLength])
  assert.equal(fileBlocks[0].alt, 'Standalone diagram')
  assert.equal(fileBlocks[1].alt, 'Inline description')
  assert.equal(Object.hasOwn(fileBlocks[2], 'alt'), false)
  for (const block of fileBlocks) {
    assert.equal(block.type, 'file')
    assert.equal(block.data.type, 'reference')
    assert.ok(block.data.reference.startsWith('storage://'))
  }
  assert.equal(new Set(fileBlocks.map((block) => block.data.reference)).size, 3)
  const { content: _content, ...snapshot } = attached
  assert.deepEqual(JSON.parse(attached.content[0].text), snapshot)

  const roundtrip = harness.read.render.result({}, JSON.parse(JSON.stringify(attached)))
  assert.deepEqual(roundtrip, { kind: 'generic', content: attached.content })

  const unsupportedAi = {
    caps(key) {
      capsCalls.push(key)
      return { image: false, audio: true }
    }
  }
  const unsupportedHarness = makeSearchHarness({ docs, blobs, storage: makeStorage(), ctxValues: { ai: unsupportedAi } })
  unsupportedHarness.service.setSearchResult({
    kbId: 'kb1',
    query: 'q',
    terms: ['q'],
    mode: 'hybrid',
    degraded: false,
    hits
  })
  const unsupported = await unsupportedHarness.read.run(
    { action: 'search', kb_id: 'kb1', query: 'q', attach_media: true },
    call
  )
  assert.equal(Object.hasOwn(unsupported, 'content'), false)
  assert.ok(unsupported.hits[0].mediaRef.startsWith('storage://'))
  assert.equal(capsCalls.at(-1), 'optP:optM')
  assert.equal(unsupportedHarness.read.render.result({}, unsupported), undefined)

  const selectionCaps = []
  const selectionHarness = makeSearchHarness({
    docs,
    blobs,
    storage: makeStorage(),
    ctxValues: {
      agents: {
        get(id) {
          return id === 'agent-1' ? { id, options: { config: { provider: 'optP', model: 'optM' } } } : undefined
        }
      },
      'chatluna:model_selection': {
        get() {
          return { provider: 'selP', model: 'selM' }
        }
      },
      ai: {
        caps(key) {
          selectionCaps.push(key)
          return { image: false }
        }
      }
    }
  })
  selectionHarness.service.setSearchResult({
    kbId: 'kb1',
    query: 'q',
    terms: ['q'],
    mode: 'hybrid',
    degraded: false,
    hits
  })
  const selected = await selectionHarness.read.run(
    { action: 'search', kb_id: 'kb1', query: 'q', attach_media: true },
    { ...CALL, agentId: 'agent-1' }
  )
  assert.equal(Object.hasOwn(selected, 'content'), false)
  assert.deepEqual(selectionCaps, ['selP:selM'])

  const defaultCapHarness = makeSearchHarness({ docs, blobs, storage: makeStorage() })
  defaultCapHarness.service.setSearchResult({
    kbId: 'kb1',
    query: 'q',
    terms: ['q'],
    mode: 'hybrid',
    degraded: false,
    hits
  })
  const defaultCap = await defaultCapHarness.read.run(
    { action: 'search', kb_id: 'kb1', query: 'q', attach_media: true },
    CALL
  )
  assert.ok(Array.isArray(defaultCap.content))
  assert.equal(defaultCap.content.length, 4)
})

function makeViewHarness({ storage, ctxValues = {}, call = CALL, blobs = {}, docs = {}, config = makeConfig() } = {}) {
  const calls = { listAssets: [], detail: [], readDoc: [], readBlob: [] }
  const docList = {
    img1: {
      id: 'img1',
      kb_id: 'kb1',
      title: 'Diagram',
      file_name: 'diagram.png',
      kind: 'image',
      mime: 'image/png',
      storage_id: 'blob-img1',
      status: 'completed',
      meta_json: JSON.stringify({
        caption: 'Cap',
        tags: ['t1', 't2'],
        vision: { description: 'A diagram', ocrText: 'HELLO OCR', tags: ['vtag'], source: 'agent', status: 'done', updatedAt: 1 }
      }),
      parent_doc_id: null,
      anchor_chunk_index: -1,
      width: 100,
      height: 50
    },
    imgPending: {
      id: 'imgPending',
      kb_id: 'kb1',
      title: 'Pending Pic',
      file_name: 'pending.png',
      kind: 'image',
      mime: 'image/png',
      storage_id: 'blob-imgP',
      status: 'completed',
      meta_json: JSON.stringify({
        directMultimodal: true,
        vision: { description: '', ocrText: '', tags: [], source: 'listen', status: 'untranscribed', updatedAt: 1 }
      }),
      parent_doc_id: null,
      anchor_chunk_index: -1,
      width: 10,
      height: 10
    },
    imgNoBlob: {
      id: 'imgNoBlob',
      kb_id: 'kb1',
      title: 'No Blob',
      file_name: 'noblob.png',
      kind: 'image',
      mime: 'image/png',
      storage_id: '',
      status: 'completed',
      meta_json: JSON.stringify({
        caption: 'nb',
        tags: ['x'],
        vision: { description: 'desc no blob', ocrText: 'ocr no blob', source: 'agent', status: 'done', updatedAt: 1 }
      }),
      parent_doc_id: null,
      anchor_chunk_index: -1,
      width: 10,
      height: 10
    },
    aud1: {
      id: 'aud1',
      kb_id: 'kb1',
      title: 'Voice',
      file_name: 'voice.wav',
      kind: 'audio',
      mime: 'audio/wav',
      storage_id: 'blob-aud1',
      status: 'completed',
      meta_json: JSON.stringify({
        caption: 'Audio cap',
        tags: ['atag'],
        audio: {
          transcript: 'hello world',
          summary: 'short sum',
          tags: ['atag2'],
          source: 'agent',
          status: 'done',
          updatedAt: 1
        }
      }),
      parent_doc_id: null,
      anchor_chunk_index: -1,
      width: null,
      height: null
    },
    audPending: {
      id: 'audPending',
      kb_id: 'kb1',
      title: 'Pending Aud',
      file_name: 'pending.wav',
      kind: 'audio',
      mime: 'audio/wav',
      storage_id: 'blob-aud2',
      status: 'pending_transcribe',
      meta_json: JSON.stringify({
        caption: '',
        tags: [],
        audio: { transcript: '', source: 'agent', status: 'pending', updatedAt: 1 }
      }),
      parent_doc_id: null,
      anchor_chunk_index: -1,
      width: null,
      height: null
    },
    audFailed: {
      id: 'audFailed',
      kb_id: 'kb1',
      title: 'Failed Aud',
      file_name: 'failed.wav',
      kind: 'audio',
      mime: 'audio/wav',
      storage_id: 'blob-aud3',
      status: 'failed',
      meta_json: JSON.stringify({
        caption: '',
        tags: [],
        audio: { transcript: '', source: 'agent', status: 'failed', updatedAt: 1 }
      }),
      parent_doc_id: null,
      anchor_chunk_index: -1,
      width: null,
      height: null
    },
    doc1: {
      id: 'doc1',
      kb_id: 'kb1',
      title: 'Text Doc',
      file_name: 'doc.md',
      kind: 'text',
      mime: 'text/markdown',
      storage_id: '',
      status: 'completed',
      meta_json: '{}',
      parent_doc_id: null,
      anchor_chunk_index: -1,
      width: null,
      height: null
    },
    imgOther: {
      id: 'imgOther',
      kb_id: 'kb2',
      title: 'Other',
      file_name: 'other.png',
      kind: 'image',
      mime: 'image/png',
      storage_id: 'blob-other',
      status: 'completed',
      meta_json: '{}',
      parent_doc_id: null,
      anchor_chunk_index: -1,
      width: 1,
      height: 1
    }
  }
  const allDocs = { ...docList, ...docs }
  const details = {
    img1: {
      doc: allDocs.img1,
      toc: [],
      chunks: [],
      assets: [],
      links: [],
      vision: { description: 'A diagram', ocrText: 'HELLO OCR', tags: ['vtag'], source: 'agent', status: 'done', updatedAt: 1 },
      audio: null
    },
    imgPending: {
      doc: allDocs.imgPending,
      toc: [],
      chunks: [],
      assets: [],
      links: [],
      vision: { description: '', ocrText: '', tags: [], source: 'listen', status: 'untranscribed', updatedAt: 1 },
      audio: null
    },
    imgNoBlob: {
      doc: allDocs.imgNoBlob,
      toc: [],
      chunks: [],
      assets: [],
      links: [],
      vision: { description: 'desc no blob', ocrText: 'ocr no blob', source: 'agent', status: 'done', updatedAt: 1 },
      audio: null
    },
    aud1: {
      doc: allDocs.aud1,
      toc: [],
      chunks: [],
      assets: [],
      links: [],
      vision: null,
      audio: {
        transcript: 'hello world',
        summary: 'short sum',
        tags: ['atag2'],
        source: 'agent',
        status: 'done',
        updatedAt: 1
      }
    },
    audPending: {
      doc: allDocs.audPending,
      toc: [],
      chunks: [],
      assets: [],
      links: [],
      vision: null,
      audio: { transcript: '', source: 'agent', status: 'pending', updatedAt: 1 }
    },
    audFailed: {
      doc: allDocs.audFailed,
      toc: [],
      chunks: [],
      assets: [],
      links: [],
      vision: null,
      audio: { transcript: '', source: 'agent', status: 'failed', updatedAt: 1 }
    }
  }
  const blobMap = {
    'blob-img1': PNG_BYTES,
    'blob-imgP': PNG_BYTES_2,
    'blob-aud1': WAV_BYTES,
    'blob-aud2': WAV_BYTES_2,
    'blob-aud3': WAV_BYTES_2,
    'blob-other': PNG_BYTES_3,
    ...blobs
  }
  const service = {
    store: {
      async getDocument(id) {
        return allDocs[id]
      },
      async readBlob(storageId) {
        calls.readBlob.push(storageId)
        const data = blobMap[storageId]
        if (data === undefined) return undefined
        if (data instanceof Error) throw data
        return data
      }
    },
    kbAccessRef(id) {
      return { id, name: id === 'kb1' ? 'KB1' : id === 'kb2' ? 'KB2' : id }
    },
    async refreshKbMeta() {},
    listKbCatalog() {
      return [
        { id: 'kb1', name: 'KB1', description: '' },
        { id: 'kb2', name: 'KB2', description: '' }
      ]
    },
    assetUrl(kbId, assetId) {
      return `/api/kb/${kbId}/assets/${assetId}`
    },
    async listAssets(kbId, docId) {
      calls.listAssets.push({ kbId, docId })
      return []
    },
    async getDocDetail(docId) {
      calls.detail.push(docId)
      return details[docId]
    },
    async readDoc(docId, options = {}) {
      calls.readDoc.push({ docId, options })
      const doc = allDocs[docId]
      if (doc === undefined) return undefined
      return {
        doc: { id: doc.id, title: doc.title, kind: doc.kind },
        chunks: [{ id: 'chunk-1', doc_id: docId, content: 'chunk body' }],
        totalChunks: 1,
        offset: options.offset ?? 0
      }
    }
  }
  const ctx = makeCtx({
    ...(storage === undefined ? {} : { 'chatluna:storage': storage }),
    ...ctxValues
  })
  const tools = buildKbTools({ ctx, service, config })
  const read = tools.find((tool) => tool.name === 'kb_read')
  assert.ok(read !== undefined)
  return { service, calls, read, ctx, blobs: blobMap }
}

test('kb_read view_media returns ChatTextBlock + ChatFileBlock for multimodal models and degrades for text-only models', async () => {
  const storage = makeStorage()
  const capsCalls = []
  const ai = {
    caps(key) {
      capsCalls.push(key)
      return { image: true, audio: true }
    }
  }
  const agent = { options: { config: { provider: 'p', model: 'm' } } }
  const call = { ...CALL, agent }
  const harness = makeViewHarness({ storage, ctxValues: { ai }, call })

  const imageView = await harness.read.run({ action: 'view_media', doc_id: 'img1' }, call)
  assert.equal(imageView.doc_id, 'img1')
  assert.equal(imageView.title, 'Diagram')
  assert.equal(imageView.file_name, 'diagram.png')
  assert.equal(imageView.kind, 'image')
  assert.equal(imageView.mime, 'image/png')
  assert.deepEqual(imageView.tags, ['t1', 't2', 'vtag'])
  assert.equal(imageView.caption, 'Cap')
  assert.equal(imageView.description, 'A diagram')
  assert.equal(imageView.ocrText, 'HELLO OCR')
  assert.equal(imageView.needsTranscribe, false)
  assert.equal(imageView.media_available, true)
  assert.equal(imageView.model_supports_media, true)
  assert.ok(imageView.mediaRef.startsWith('storage://'))
  assert.equal(imageView.content.length, 2)
  assert.equal(imageView.content[0].type, 'text')
  assert.ok(imageView.content[0].text.includes('Diagram'))
  assert.ok(imageView.content[0].text.includes('t1'))
  assert.ok(imageView.content[0].text.includes(imageView.mediaRef))
  assert.deepEqual(imageView.content[1], {
    type: 'file',
    mediaType: 'image/png',
    filename: 'diagram.png',
    fileSize: PNG_BYTES.byteLength,
    alt: 'Cap',
    data: { type: 'reference', reference: imageView.mediaRef }
  })
  assert.equal(storage.created.length, 1)
  assert.deepEqual([...storage.created[0].buffer], [...PNG_BYTES])
  assert.deepEqual(storage.created[0].options, { expireHours: 1, mimeType: 'image/png' })
  assert.deepEqual(capsCalls, ['p:m'])
  assert.deepEqual(harness.read.render.result({}, JSON.parse(JSON.stringify(imageView))), {
    kind: 'generic',
    content: imageView.content
  })

  const textAi = {
    caps() {
      return { image: false, audio: false }
    }
  }
  const textHarness = makeViewHarness({ storage: makeStorage(), ctxValues: { ai: textAi }, call })
  const textOnlyImage = await textHarness.read.run({ action: 'view_media', doc_id: 'img1' }, call)
  assert.equal(textOnlyImage.model_supports_media, false)
  assert.equal(textOnlyImage.media_available, true)
  assert.ok(textOnlyImage.mediaRef.startsWith('storage://'))
  assert.equal(textOnlyImage.content.length, 1)
  assert.equal(textOnlyImage.content[0].type, 'text')
  assert.ok(textOnlyImage.content[0].text.includes('A diagram'))
  assert.ok(textOnlyImage.content[0].text.includes('HELLO OCR'))
  assert.ok(textOnlyImage.content[0].text.includes(textOnlyImage.mediaRef))
  assert.equal(textOnlyImage.content.some((block) => block.type === 'file'), false)
  assert.deepEqual(textHarness.read.render.result({}, textOnlyImage), { kind: 'generic', content: textOnlyImage.content })

  const pendingImage = await textHarness.read.run({ action: 'view_media', doc_id: 'imgPending' }, call)
  assert.equal(pendingImage.needsTranscribe, true)
  assert.ok(pendingImage.transcribe_hint.includes("kb_manage(action='transcribe')"))
  assert.equal(pendingImage.content[0].type, 'text')
  assert.ok(pendingImage.content[0].text.includes(pendingImage.transcribe_hint))
  assert.equal(pendingImage.content.some((block) => block.type === 'file'), false)

  const audioView = await harness.read.run({ action: 'view_media', doc_id: 'aud1' }, call)
  assert.equal(audioView.kind, 'audio')
  assert.equal(audioView.title, 'Voice')
  assert.equal(audioView.file_name, 'voice.wav')
  assert.equal(audioView.mime, 'audio/wav')
  assert.deepEqual(audioView.tags, ['atag', 'atag2'])
  assert.equal(audioView.caption, 'Audio cap')
  assert.equal(audioView.transcript, 'hello world')
  assert.equal(audioView.summary, 'short sum')
  assert.equal(audioView.status, 'done')
  assert.equal(audioView.needsTranscribe, false)
  assert.equal(audioView.media_available, true)
  assert.equal(audioView.model_supports_media, true)
  assert.equal(audioView.content.length, 2)
  assert.ok(audioView.content[0].text.includes('hello world'))
  assert.ok(audioView.content[0].text.includes(audioView.mediaRef))
  assert.deepEqual(audioView.content[1], {
    type: 'file',
    mediaType: 'audio/wav',
    filename: 'voice.wav',
    fileSize: WAV_BYTES.byteLength,
    data: { type: 'reference', reference: audioView.mediaRef }
  })
  assert.deepEqual(harness.read.render.result({}, JSON.parse(JSON.stringify(audioView))), {
    kind: 'generic',
    content: audioView.content
  })

  const longHarness = makeViewHarness({
    storage: makeStorage(),
    ctxValues: { ai },
    call,
    blobs: { 'blob-long': PNG_BYTES_3 },
    docs: {
      imgLong: {
        id: 'imgLong',
        kb_id: 'kb1',
        title: 'Long Caption',
        file_name: 'long.png',
        kind: 'image',
        mime: 'image/png',
        storage_id: 'blob-long',
        status: 'completed',
        meta_json: JSON.stringify({ caption: `  Long\n caption   ${'x'.repeat(400)}` }),
        parent_doc_id: null,
        anchor_chunk_index: -1,
        width: 10,
        height: 10
      }
    }
  })
  const longView = await longHarness.read.run({ action: 'view_media', doc_id: 'imgLong' }, call)
  assert.equal(longView.content[1].type, 'file')
  assert.ok(longView.content[1].alt.startsWith('Long caption xxx'))
  assert.ok(longView.content[1].alt.length <= 240)
  assert.ok(longView.content[1].alt.endsWith('…'))

  const textAudio = await textHarness.read.run({ action: 'view_media', doc_id: 'aud1' }, call)
  assert.equal(textAudio.model_supports_media, false)
  assert.equal(textAudio.content.length, 1)
  assert.ok(textAudio.content[0].text.includes('hello world'))
  assert.ok(textAudio.content[0].text.includes('short sum'))
  assert.ok(textAudio.content[0].text.includes(textAudio.mediaRef))
  assert.equal(textAudio.content.some((block) => block.type === 'file'), false)

  const pendingAudio = await textHarness.read.run({ action: 'view_media', doc_id: 'audPending' }, call)
  assert.equal(pendingAudio.status, 'pending')
  assert.equal(pendingAudio.needsTranscribe, true)
  assert.ok(pendingAudio.transcribe_hint)
  assert.ok(pendingAudio.content[0].text.includes(pendingAudio.transcribe_hint))
  assert.equal(pendingAudio.content.some((block) => block.type === 'file'), false)

  const failedAudio = await textHarness.read.run({ action: 'view_media', doc_id: 'audFailed' }, call)
  assert.equal(failedAudio.status, 'failed')
  assert.equal(failedAudio.needsTranscribe, true)
  assert.ok(failedAudio.transcribe_hint)
})

test('kb_read view_media supports asset_id alias, enforces ACL before storage read, and degrades on missing media', async () => {
  const storage = makeStorage()
  const ai = {
    caps() {
      return { image: true, audio: true }
    }
  }
  const call = { ...CALL, agent: { options: { config: { provider: 'p', model: 'm' } } } }
  const aclConfig = makeConfig({
    rules: [
      {
        id: 'kb1-only',
        match: { platform: 'test', userId: 'u1' },
        readableKbs: ['kb1'],
        writableKbs: [],
        manageableKbs: []
      }
    ]
  })
  const harness = makeViewHarness({ storage, ctxValues: { ai }, call, config: aclConfig })

  const aliased = await harness.read.run({ action: 'view_media', asset_id: 'img1' }, call)
  assert.equal(aliased.doc_id, 'img1')
  const preferred = await harness.read.run({ action: 'view_media', doc_id: 'img1', asset_id: 'aud1' }, call)
  assert.equal(preferred.doc_id, 'img1')
  assert.equal(preferred.kind, 'image')

  const createdBefore = storage.created.length
  await assert.rejects(
    harness.read.run({ action: 'view_media', doc_id: 'imgOther' }, call),
    (error) => error instanceof PermissionError
  )
  await assert.rejects(
    harness.read.run({ action: 'view_media', doc_id: 'missing-doc' }, call),
    (error) => error instanceof PermissionError
  )
  await assert.rejects(
    harness.read.run({ action: 'view_media', doc_id: 'doc1' }, call),
    (error) => error instanceof InvalidArgumentError
  )
  await assert.rejects(
    harness.read.run({ action: 'view_media' }, call),
    (error) => error instanceof InvalidArgumentError
  )
  assert.equal(storage.created.length, createdBefore)
  assert.equal(harness.calls.readBlob.includes('blob-other'), false)

  const noBlobHarness = makeViewHarness({ storage: makeStorage(), ctxValues: { ai }, call })
  delete noBlobHarness.blobs['blob-img1']
  const noBlob = await noBlobHarness.read.run({ action: 'view_media', doc_id: 'img1' }, call)
  assert.equal(noBlob.media_available, false)
  assert.equal(Object.hasOwn(noBlob, 'mediaRef'), false)
  assert.equal(noBlob.content.length, 1)
  assert.equal(noBlob.content[0].type, 'text')
  assert.ok(noBlob.content[0].text.includes('A diagram'))
  assert.deepEqual(noBlobHarness.read.render.result({}, noBlob), { kind: 'generic', content: noBlob.content })

  const failStorage = makeStorage()
  failStorage.failCreate = true
  const failHarness = makeViewHarness({ storage: failStorage, ctxValues: { ai }, call })
  const failedCreate = await failHarness.read.run({ action: 'view_media', doc_id: 'img1' }, call)
  assert.equal(failedCreate.media_available, false)
  assert.equal(Object.hasOwn(failedCreate, 'mediaRef'), false)
  assert.equal(failedCreate.content.length, 1)
  assert.equal(failedCreate.content[0].type, 'text')
})

test('kb_read read include_media merges view media fields without dropping chunks', async () => {
  const storage = makeStorage()
  const ai = {
    caps() {
      return { image: true, audio: false }
    }
  }
  const call = { ...CALL, agent: { options: { config: { provider: 'p', model: 'm' } } } }
  const harness = makeViewHarness({ storage, ctxValues: { ai }, call })

  const plain = await harness.read.run({ action: 'read', doc_id: 'img1' }, call)
  assert.equal(plain.chunks.length, 1)
  assert.equal(Object.hasOwn(plain, 'content'), false)
  assert.equal(Object.hasOwn(plain, 'mediaRef'), false)

  const withMedia = await harness.read.run({ action: 'read', doc_id: 'img1', include_media: true }, call)
  assert.equal(withMedia.chunks[0].id, 'chunk-1')
  assert.equal(withMedia.doc.id, 'img1')
  assert.equal(withMedia.doc_id, 'img1')
  assert.equal(withMedia.kind, 'image')
  assert.equal(withMedia.media_available, true)
  assert.equal(withMedia.model_supports_media, true)
  assert.ok(withMedia.mediaRef.startsWith('storage://'))
  assert.equal(withMedia.content.length, 2)
  assert.equal(withMedia.content[1].type, 'file')
  assert.deepEqual(harness.read.render.result({}, JSON.parse(JSON.stringify(withMedia))), {
    kind: 'generic',
    content: withMedia.content
  })

  const audioRead = await harness.read.run({ action: 'read', doc_id: 'aud1', include_media: true }, call)
  assert.equal(audioRead.media_available, true)
  assert.equal(audioRead.model_supports_media, false)
  assert.equal(audioRead.transcript, 'hello world')
  assert.equal(audioRead.status, 'done')
  assert.equal(audioRead.content.length, 1)
  assert.equal(audioRead.content[0].type, 'text')

  const textRead = await harness.read.run({ action: 'read', doc_id: 'doc1', include_media: true }, call)
  assert.equal(Object.hasOwn(textRead, 'content'), false)
  assert.equal(Object.hasOwn(textRead, 'mediaRef'), false)
})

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

  async get(name, query = {}) {
    return [...this.table(name).values()]
      .filter((row) => matchesQuery(query, row))
      .map((row) => ({ ...row }))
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

test('KbService raw-bytes ingest branches store image/audio bytes and reject empty or mismatched payloads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-tools-mm-'))
  let idSeq = 0
  const store = new KbStore({
    db: new MemoryDb(),
    blobsDir: join(dir, 'blobs'),
    newId: () => `id-${++idSeq}`
  })
  const service = new KbService({
    store,
    kbs: [{ id: 'kb1', name: 'KB1', description: 'test kb' }],
    defaultKbId: 'kb1',
    settings: { visionAutoOnUpload: false, audioListenEnabled: false }
  })
  try {
    const image = await service.ingestImage({
      kbId: 'kb1',
      fileName: 'raw.png',
      bytes: PNG_BYTES,
      title: 'Raw Image',
      caption: 'cap',
      description: 'desc',
      ocrText: 'ocr',
      tags: ['a']
    })
    assert.equal(image.duplicate, false)
    assert.equal(image.doc.kind, 'image')
    assert.equal(image.doc.fileName, 'raw.png')
    assert.equal(image.doc.mime, 'image/png')
    const imageRow = await store.getDocument(image.doc.id)
    assert.equal(imageRow.file_name, 'raw.png')
    const imageBlob = await store.readBlob(imageRow.storage_id)
    assert.deepEqual([...imageBlob], [...PNG_BYTES])
    const imageMeta = JSON.parse(imageRow.meta_json)
    assert.equal(imageMeta.caption, 'cap')
    assert.equal(imageMeta.vision.description, 'desc')
    assert.equal(imageMeta.vision.ocrText, 'ocr')
    assert.deepEqual(imageMeta.tags, ['a'])

    const fallbackImage = await service.ingestImage({ kbId: 'kb1', bytes: PNG_BYTES_2, description: 'd2' })
    assert.equal(fallbackImage.doc.fileName, 'image.png')

    const audio = await service.ingestAudio({
      kbId: 'kb1',
      fileName: 'raw.wav',
      bytes: WAV_BYTES,
      title: 'Raw Audio',
      transcript: 'hello audio',
      summary: 'sum',
      tags: ['b']
    })
    assert.equal(audio.duplicate, false)
    assert.equal(audio.doc.kind, 'audio')
    assert.equal(audio.doc.fileName, 'raw.wav')
    assert.equal(audio.doc.mime, 'audio/wav')
    const audioRow = await store.getDocument(audio.doc.id)
    const audioBlob = await store.readBlob(audioRow.storage_id)
    assert.deepEqual([...audioBlob], [...WAV_BYTES])
    const audioMeta = JSON.parse(audioRow.meta_json)
    assert.equal(audioMeta.audio.transcript, 'hello audio')
    assert.equal(audioMeta.audio.summary, 'sum')
    assert.deepEqual(audioMeta.tags, ['b'])

    const fallbackAudio = await service.ingestAudio({ kbId: 'kb1', bytes: WAV_BYTES_2 })
    assert.equal(fallbackAudio.doc.fileName, 'audio.wav')

    await assert.rejects(
      service.ingestImage({ kbId: 'kb1', fileName: 'empty.png', bytes: new Uint8Array(0) }),
      (error) => error instanceof InvalidArgumentError
    )
    await assert.rejects(
      service.ingestAudio({ kbId: 'kb1', fileName: 'empty.wav', bytes: new Uint8Array(0) }),
      (error) => error instanceof InvalidArgumentError
    )
    await assert.rejects(
      service.ingestImage({ kbId: 'kb1', fileName: 'bad.png', bytes: PDF_BYTES }),
      (error) => error instanceof SecurityError && error.code === 'FILE_SIGNATURE_MISMATCH'
    )
  } finally {
    service.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

function toolPngBytes(width, height) {
  const bytes = new Uint8Array(33)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  bytes.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8)
  const view = new DataView(bytes.buffer)
  view.setUint32(16, width, false)
  view.setUint32(20, height, false)
  bytes.set([0x08, 0x06, 0x00, 0x00, 0x00], 24)
  return bytes
}

test('kb_write documents body image placeholders for ingest and update/append actions', () => {
  const { service } = makeCaptureService()
  const tools = buildKbTools({ ctx: makeCtx(), service, config: makeConfig() })
  const write = tools.find((tool) => tool.name === 'kb_write')
  assert.ok(write !== undefined)
  const en = write.description
  assert.ok(en.includes('[[kb-img:<assetId>]]'))
  assert.ok(en.includes('[[kb-img:1]]'))
  assert.ok(en.includes('[[kb-img:2]]'))
  assert.ok(en.includes('images[]'))
  assert.ok(en.includes('caption block'))
  assert.ok(en.includes('update_doc'))
  assert.ok(en.includes('append_doc'))
  const zh = write.locales.zh.description
  assert.ok(zh.includes('[[kb-img:<assetId>]]'))
  assert.ok(zh.includes('[[kb-img:1]]'))
  assert.ok(zh.includes('[[kb-img:2]]'))
  assert.ok(zh.includes('images[]'))
  assert.ok(zh.includes('说明块'))
  assert.ok(zh.includes('update_doc'))
  assert.ok(zh.includes('append_doc'))

  const contentArg = write.args.shape.content._description
  assert.ok(contentArg.includes('[[kb-img:<assetId>]]'))
  assert.ok(contentArg.includes('[[kb-img:1]]'))
  assert.ok(contentArg.includes('images[]'))
  const imagesArg = write.args.shape.images._description
  assert.ok(imagesArg.includes('update_doc'))
  assert.ok(imagesArg.includes('append_doc'))
  assert.ok(imagesArg.includes('[[kb-img:<assetId>]]'))
  assert.ok(imagesArg.includes('[[kb-img:1]]'))
  assert.ok(imagesArg.includes('caption block'))
})

test('kb_write update_doc and append_doc attach images, resolve placeholders and clean orphaned children', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-tools-mm-update-'))
  let idSeq = 0
  const store = new KbStore({
    db: new MemoryDb(),
    blobsDir: join(dir, 'blobs'),
    newId: () => `id-${++idSeq}`
  })
  const service = new KbService({
    store,
    kbs: [{ id: 'kb1', name: 'KB1', description: 'test kb' }],
    defaultKbId: 'kb1',
    settings: { visionAutoOnUpload: false, audioListenEnabled: false, vectorAutoEnabled: false }
  })
  try {
    const storage = makeStorage({
      picture: { data: toolPngBytes(180, 120), name: 'picture.png', type: 'image/png' },
      extra: { data: toolPngBytes(64, 48), name: 'extra.png', type: 'image/png' }
    })
    const ctx = makeCtx({ 'chatluna:storage': storage })
    const tools = buildKbTools({ ctx, service, config: makeConfig() })
    const write = tools.find((tool) => tool.name === 'kb_write')
    assert.ok(write !== undefined)

    await service.ingestText({
      id: 'tool-doc',
      kbId: 'kb1',
      title: 'Tool Doc',
      content: 'Seed [[kb-img:keep]] [[kb-img:drop]]',
      images: [
        { assetId: 'keep', base64: Buffer.from(toolPngBytes(100, 80)).toString('base64'), caption: 'keep' },
        { assetId: 'drop', base64: Buffer.from(toolPngBytes(90, 70)).toString('base64'), caption: 'drop' }
      ]
    })

    const base64 = Buffer.from(toolPngBytes(320, 200)).toString('base64')
    const updatedBase64 = await write.run(
      {
        action: 'update_doc',
        doc_id: 'tool-doc',
        content: 'Updated [[kb-img:keep]] [[kb-img:1]]',
        images: [{ base64, caption: 'tool base64' }]
      },
      CALL
    )
    assert.equal(updatedBase64.ok, true)
    assert.equal(await store.getDocument('drop'), undefined)
    assert.ok((await store.getDocument('keep')) !== undefined)
    let children = await store.listChildAssets('tool-doc')
    assert.equal(children.length, 2)
    const firstNew = children.find((child) => child.id !== 'keep')
    assert.ok(firstNew !== undefined)
    assert.equal(firstNew.width, 320)
    assert.equal(firstNew.height, 200)
    let editable = await service.getEditableDocument('tool-doc')
    assert.ok(editable.content.includes('[[kb-img:keep]]'))
    assert.ok(editable.content.includes(`[[kb-img:${firstNew.id}]]`))

    const updatedStorage = await write.run(
      {
        action: 'update_doc',
        doc_id: 'tool-doc',
        content: 'Stored [[kb-img:keep]] [[kb-img:1]]',
        images: [{ filePath: 'storage://picture' }]
      },
      CALL
    )
    assert.equal(updatedStorage.ok, true)
    children = await store.listChildAssets('tool-doc')
    assert.equal(children.length, 2)
    assert.equal(await store.getDocument(firstNew.id), undefined)
    assert.ok((await store.getDocument('keep')) !== undefined)
    const secondNew = children.find((child) => child.id !== 'keep')
    assert.ok(secondNew !== undefined)
    assert.equal(secondNew.width, 180)
    assert.equal(secondNew.height, 120)
    assert.deepEqual([...(await store.readBlob(secondNew.storage_id))], [...toolPngBytes(180, 120)])
    editable = await service.getEditableDocument('tool-doc')
    assert.ok(editable.content.includes(`[[kb-img:${secondNew.id}]]`))

    const reused = await write.run(
      {
        action: 'update_doc',
        doc_id: 'tool-doc',
        content: `Reused [[kb-img:1]] [[kb-img:${secondNew.id}]]`,
        images: [{ assetId: 'keep' }]
      },
      CALL
    )
    assert.equal(reused.ok, true)
    children = await store.listChildAssets('tool-doc')
    assert.equal(children.length, 2)
    assert.ok(children.some((child) => child.id === 'keep'))
    assert.ok(children.some((child) => child.id === secondNew.id))
    editable = await service.getEditableDocument('tool-doc')
    assert.ok(editable.content.includes('Reused [[kb-img:keep]]'))

    const textReuse = await write.run(
      {
        action: 'ingest_text',
        kb_id: 'kb1',
        title: 'Asset Only Text',
        content: 'Ref [[kb-img:1]]',
        images: [{ assetId: 'keep' }]
      },
      CALL
    )
    assert.equal(textReuse.duplicate, false)
    const textReuseDoc = await store.getDocument(textReuse.doc.id)
    assert.ok(textReuseDoc !== undefined)
    assert.deepEqual(JSON.parse(textReuseDoc.meta_json).assets, ['keep'])
    const textReuseEditable = await service.getEditableDocument(textReuse.doc.id)
    assert.ok(textReuseEditable.content.includes('[[kb-img:keep]]'))

    await assert.rejects(
      write.run({ action: 'ingest_image', kb_id: 'kb1', images: [{ assetId: 'keep' }] }, CALL),
      (error) =>
        error instanceof InvalidArgumentError &&
        error.message.includes('assetId alone is not supported for ingest_image') &&
        error.message.includes('requires filePath, base64 or url')
    )

    const appended = await write.run(
      {
        action: 'append_doc',
        doc_id: 'tool-doc',
        section: 'Appended',
        content: 'More [[kb-img:1]]',
        images: [{ base64: Buffer.from(toolPngBytes(50, 25)).toString('base64'), caption: 'appended' }]
      },
      CALL
    )
    assert.equal(appended.ok, true)
    children = await store.listChildAssets('tool-doc')
    assert.equal(children.length, 3)
    const appendedChild = children.find((child) => child.id !== 'keep' && child.id !== secondNew.id)
    assert.ok(appendedChild !== undefined)
    assert.equal(appendedChild.width, 50)
    assert.equal(appendedChild.height, 25)
    editable = await service.getEditableDocument('tool-doc')
    assert.ok(editable.content.includes(`[[kb-img:${appendedChild.id}]]`))
    assert.ok(editable.content.includes(`[[kb-img:${secondNew.id}]]`))
    assert.ok(editable.content.includes('[[kb-img:keep]]'))

    const imagesOnly = await write.run(
      {
        action: 'append_doc',
        doc_id: 'tool-doc',
        images: [{ file: 'storage://extra', caption: 'tail caption' }]
      },
      CALL
    )
    assert.equal(imagesOnly.ok, true)
    children = await store.listChildAssets('tool-doc')
    assert.equal(children.length, 4)
    const tail = children.find(
      (child) => child.id !== 'keep' && child.id !== secondNew.id && child.id !== appendedChild.id
    )
    assert.ok(tail !== undefined)
    assert.equal(tail.width, 64)
    assert.equal(tail.height, 48)
    editable = await service.getEditableDocument('tool-doc')
    assert.ok(editable.content.includes(`[[kb-img:${tail.id}]]`))
    assert.ok(editable.content.includes('tail caption'))

    await assert.rejects(
      write.run({ action: 'append_doc', doc_id: 'tool-doc' }, CALL),
      (error) => error instanceof InvalidArgumentError
    )
    await assert.rejects(
      write.run({ action: 'update_doc', doc_id: 'tool-doc' }, CALL),
      (error) => error instanceof InvalidArgumentError
    )
  } finally {
    service.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('kb_read search blocks local image URLs with filePath/storage guidance and zero network calls', async () => {
  let requests = 0
  const server = createServer((_req, res) => {
    requests += 1
    res.writeHead(200, { 'content-type': 'image/png' })
    res.end(Buffer.from(toolPngBytes(2, 2)))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  try {
    const { read } = makeSearchHarness()
    const urls = [
      `http://127.0.0.1:${port}/local.png`,
      'http://localhost/local.png',
      'http://printer.local/local.png',
      'http://service.internal/local.png',
      'http://10.0.0.1/local.png'
    ]
    for (const url of urls) {
      await assert.rejects(
        read.run({ action: 'search', kb_id: 'kb1', image: url }, CALL),
        (error) => {
          assert.ok(error instanceof InvalidArgumentError)
          assert.ok(error.message.includes('filePath'), `${url}: ${error.message}`)
          assert.ok(error.message.includes('storage://'), `${url}: ${error.message}`)
          return true
        }
      )
    }
    assert.equal(requests, 0)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('kb_read read renders readable image markers by default and returns raw tokens with raw:true', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-tools-mm-markers-'))
  let idSeq = 0
  const store = new KbStore({
    db: new MemoryDb(),
    blobsDir: join(dir, 'blobs'),
    newId: () => `id-${++idSeq}`
  })
  const service = new KbService({
    store,
    kbs: [{ id: 'kb1', name: 'KB1', description: 'test kb' }],
    defaultKbId: 'kb1',
    settings: { visionAutoOnUpload: false, audioListenEnabled: false, vectorAutoEnabled: false }
  })
  try {
    const longDescription =
      '  Misty   sunrise\n\nover  the   quiet   lake   with   reflections   on   still   water   and   distant   hills   fading   into   pale   morning   fog   '
    const normalizedDescription = longDescription.replace(/\s+/gu, ' ').trim()
    assert.ok(normalizedDescription.length > 80)
    const expectedDescription = `${normalizedDescription.slice(0, 80).trimEnd()}…`
    const created = await service.ingestText({
      kbId: 'kb1',
      title: 'Marker Doc',
      content: 'First [[kb-img:1]] repeat [[kb-img:1]] then [[kb-img:2]] and missing [[kb-img:missing]] emoji [[kb-img:3]] spec [[kb-img:1|300]] dims [[kb-img:2|600x400]] alt [[kb-img:1|说明]]',
      images: [
        {
          assetId: 'asset-meta',
          base64: Buffer.from(toolPngBytes(120, 80)).toString('base64'),
          caption: '  Sunrise   Lake  ',
          description: longDescription
        },
        {
          assetId: 'asset-caption',
          base64: Buffer.from(toolPngBytes(90, 60)).toString('base64'),
          caption: 'Caption Only'
        },
        {
          assetId: 'asset-emoji',
          base64: Buffer.from(toolPngBytes(60, 40)).toString('base64'),
          description: `${'a'.repeat(79)}😀 trailing`
        }
      ]
    })
    const docId = created.doc.id
    const tools = buildKbTools({ ctx: makeCtx(), service, config: makeConfig() })
    const read = tools.find((tool) => tool.name === 'kb_read')
    assert.ok(read !== undefined)
    const rawArg = read.args.shape.raw._description
    assert.ok(rawArg.includes('raw=true'))
    assert.ok(rawArg.includes('[图片(id=<assetId>)'))
    assert.ok(read.description.includes('[[kb-img:<assetId>]]'))
    assert.ok(read.description.includes('raw=true'))
    assert.ok(read.locales.zh.description.includes('[[kb-img:<assetId>]]'))
    assert.ok(read.locales.zh.description.includes('raw=true'))

    const before = await service.readDoc(docId)
    assert.ok(before !== undefined)
    const originalContents = before.chunks.map((chunk) => chunk.content)
    const originalText = originalContents.join('\n')
    assert.ok(originalText.includes('[[kb-img:asset-meta]]'))
    assert.ok(originalText.includes('[[kb-img:asset-caption]]'))
    assert.ok(originalText.includes('[[kb-img:missing]]'))
    assert.ok(originalText.includes('[[kb-img:asset-emoji]]'))
    assert.ok(originalText.includes('[[kb-img:asset-meta|300]]'))
    assert.ok(originalText.includes('[[kb-img:asset-caption|600x400]]'))
    assert.ok(originalText.includes('[[kb-img:asset-meta|说明]]'))

    const rendered = await read.run({ action: 'read', doc_id: docId }, CALL)
    assert.equal(rendered.doc.id, docId)
    assert.equal(rendered.chunks.length, before.chunks.length)
    const renderedText = rendered.chunks.map((chunk) => chunk.content).join('\n')
    const metaMarker = `[图片(id=asset-meta): Sunrise Lake / ${expectedDescription}]`
    assert.equal(renderedText.split(metaMarker).length - 1, 4)
    const captionMarker = '[图片(id=asset-caption): Caption Only]'
    assert.equal(renderedText.split(captionMarker).length - 1, 2)
    assert.ok(renderedText.includes('[图片(id=missing)]'))
    const emojiMarker = `[图片(id=asset-emoji): ${'a'.repeat(79)}…]`
    assert.ok(renderedText.includes(emojiMarker))
    assert.equal(renderedText.includes('😀'), false)
    assert.equal(renderedText.isWellFormed(), true)
    assert.equal(renderedText.includes('[[kb-img:'), false)
    assert.equal(renderedText.includes(normalizedDescription), false)
    for (let index = 0; index < rendered.chunks.length; index += 1) {
      assert.deepEqual(Object.keys(rendered.chunks[index]), Object.keys(before.chunks[index]))
      assert.equal(rendered.chunks[index].id, before.chunks[index].id)
    }
    assert.equal(Object.hasOwn(rendered, 'assets'), false)
    assert.equal(Object.hasOwn(rendered, 'toc'), false)

    const raw = await read.run({ action: 'read', doc_id: docId, raw: true }, CALL)
    assert.deepEqual(raw.chunks.map((chunk) => chunk.content), originalContents)
    assert.deepEqual(Object.keys(raw), Object.keys(rendered))

    const withAssets = await read.run({ action: 'read', doc_id: docId, include_assets: true }, CALL)
    assert.equal(withAssets.assets.length, 3)
    const withAssetsText = withAssets.chunks.map((chunk) => chunk.content).join('\n')
    assert.equal(withAssetsText.split(metaMarker).length - 1, 4)
    assert.equal(withAssetsText.split(captionMarker).length - 1, 2)

    const rawWithAssets = await read.run(
      { action: 'read', doc_id: docId, raw: true, include_assets: true },
      CALL
    )
    assert.deepEqual(rawWithAssets.chunks.map((chunk) => chunk.content), originalContents)
    assert.equal(rawWithAssets.assets.length, 3)

    const editable = await service.getEditableDocument(docId)
    assert.ok(editable.content.includes('[[kb-img:asset-meta]]'))
    assert.ok(editable.content.includes('[[kb-img:asset-caption]]'))
    assert.ok(editable.content.includes('[[kb-img:missing]]'))
    assert.ok(editable.content.includes('[[kb-img:asset-emoji]]'))
    assert.ok(editable.content.includes('[[kb-img:asset-meta|300]]'))
    assert.ok(editable.content.includes('[[kb-img:asset-caption|600x400]]'))
    assert.ok(editable.content.includes('[[kb-img:asset-meta|说明]]'))
    const after = await service.readDoc(docId)
    assert.deepEqual(after.chunks.map((chunk) => chunk.content), originalContents)
  } finally {
    service.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
