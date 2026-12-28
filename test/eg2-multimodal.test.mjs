import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EG2_API_KEY_MASK, Eg2EmbedRouter } from '../src/runtime/embed-router.ts'
import { KbService, vectorItemId, vectorNamespace } from '../src/service.ts'
import { KbStore } from '../src/runtime/store.ts'
import { KB_SETTINGS_DEFAULTS } from '../src/types.ts'
import { InvalidArgumentError } from '../src/infra/policy/acl.ts'
import { extractWavSlice, parseWavInfo, planWavSlices } from '../src/media/parsers/audio-wav.ts'

const TOOL_STUBS = new Map([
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

const A_URL = 'http://node-a.test'
const B_URL = 'http://node-b.test'
const B2_URL = 'http://node-b2.test'
const DIM = 768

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

class FakeVectorStore {
  name = 'test-vector'
  namespaces = new Map()
  upserts = []
  removes = []

  ns(ns) {
    let map = this.namespaces.get(ns)
    if (map === undefined) {
      map = new Map()
      this.namespaces.set(ns, map)
    }
    return map
  }

  items(ns) {
    return [...this.ns(ns).entries()].map(([id, item]) => ({ id, ...item }))
  }

  find(ns, id) {
    return this.ns(ns).get(id)
  }

  async upsert(ns, items) {
    for (const item of items) {
      this.upserts.push({ ns, id: item.id, payload: structuredClone(item.payload) })
      this.ns(ns).set(item.id, { embedding: [...item.embedding], payload: structuredClone(item.payload) })
    }
  }

  async search(ns, embedding, options = {}) {
    const results = []
    for (const [id, item] of this.ns(ns)) {
      results.push({ id, score: cosineDistance(embedding, item.embedding), payload: item.payload })
    }
    results.sort((left, right) => left.score - right.score || left.id.localeCompare(right.id))
    const filtered = options.filter === undefined ? results : results.filter((hit) => options.filter(hit.payload))
    return filtered.slice(0, options.topK ?? 10)
  }

  async remove(ns, ids) {
    this.removes.push({ ns, ids: [...ids] })
    const map = this.ns(ns)
    for (const id of ids) map.delete(id)
  }

  async clear(ns) {
    this.namespaces.delete(ns)
  }
}

function basisVector(index) {
  const vector = new Array(DIM).fill(0)
  vector[index % DIM] = 1
  return vector
}

function weightedVector(pairs) {
  const vector = new Array(DIM).fill(0)
  let norm = 0
  for (const [index, value] of pairs) {
    vector[index] = value
    norm += value * value
  }
  const scale = 1 / Math.sqrt(norm)
  return vector.map((value) => value * scale)
}

function keywordVector(text) {
  if (/RED/iu.test(text)) return basisVector(0)
  if (/BLUE/iu.test(text)) return basisVector(1)
  if (/GREEN/iu.test(text)) return basisVector(2)
  if (/AUDIOQUERY|TRANSCRIPT/iu.test(text)) return basisVector(3)
  return basisVector(4)
}

function vectorForInput(input) {
  if (typeof input === 'string') return keywordVector(input)
  if (input !== null && typeof input === 'object') {
    const text = typeof input.text === 'string' ? input.text : ''
    if (text !== '') return keywordVector(text)
    const media = typeof input.image === 'string' ? input.image : typeof input.audio === 'string' ? input.audio : ''
    if (media.startsWith('data:image')) {
      const bytes = Buffer.from(media.slice(media.indexOf(',') + 1), 'base64')
      const salt = bytes[bytes.length - 1] ?? 0
      if (salt === 20) return weightedVector([[0, 0.8], [1, 0.6]])
      if (salt === 21) return weightedVector([[0, 0.5], [1, Math.sqrt(0.75)]])
      return basisVector(salt % 5)
    }
    if (media.startsWith('data:audio')) return basisVector(3)
  }
  return basisVector(4)
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

function createMockFetch() {
  const calls = []
  const state = {
    nodeA: { health: 'ok', embed: undefined },
    nodeB: { health: 'ok', embed: undefined }
  }
  async function fetchImpl(input, init = {}) {
    const url = String(input)
    const headers = {}
    if (init.headers && typeof init.headers === 'object') {
      for (const [key, value] of Object.entries(init.headers)) headers[key.toLowerCase()] = String(value)
    }
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    const call = { url, method: init.method ?? 'GET', headers, body }
    calls.push(call)
    let name = ''
    let server
    if (url.startsWith(A_URL)) {
      name = 'nodeA'
      server = state.nodeA
    } else if (url.startsWith(B_URL) || url.startsWith(B2_URL)) {
      name = 'nodeB'
      server = state.nodeB
    } else {
      throw new Error(`unexpected URL: ${url}`)
    }
    if (url.endsWith('/health')) {
      if (server.health !== 'ok') return jsonResponse({ error: 'down' }, 503)
      return jsonResponse({ status: 'ok' })
    }
    if (url.endsWith('/v1/embeddings')) {
      if (typeof server.embed === 'function') return server.embed(call)
      if (server.health !== 'ok') return jsonResponse({ error: 'down' }, 503)
      const inputs = Array.isArray(body?.input) ? body.input : []
      return jsonResponse({
        data: inputs.map((item, index) => ({ index, embedding: vectorForInput(item) }))
      })
    }
    throw new Error(`unexpected path: ${url}`)
  }
  return { calls, state, fetchImpl }
}

function tinyPNG(payloadByte = 0) {
  const base = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
    0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
    0x42, 0x60, 0x82
  ])
  const out = new Uint8Array(base.length + 1)
  out.set(base, 0)
  out[out.length - 1] = payloadByte
  return out
}

function pngBase64(payloadByte = 0) {
  return Buffer.from(tinyPNG(payloadByte)).toString('base64')
}

function makeWav(seconds, sampleRate = 8000) {
  const frames = Math.round(seconds * sampleRate)
  const blockAlign = 2
  const dataBytes = frames * blockAlign
  const out = new Uint8Array(44 + dataBytes)
  const writeAscii = (offset, text) => {
    for (let i = 0; i < text.length; i += 1) out[offset + i] = text.charCodeAt(i)
  }
  const u16 = (offset, value) => {
    out[offset] = value & 0xff
    out[offset + 1] = (value >>> 8) & 0xff
  }
  const u32 = (offset, value) => {
    out[offset] = value & 0xff
    out[offset + 1] = (value >>> 8) & 0xff
    out[offset + 2] = (value >>> 16) & 0xff
    out[offset + 3] = (value >>> 24) & 0xff
  }
  writeAscii(0, 'RIFF')
  u32(4, 36 + dataBytes)
  writeAscii(8, 'WAVE')
  writeAscii(12, 'fmt ')
  u32(16, 16)
  u16(20, 1)
  u16(22, 1)
  u32(24, sampleRate)
  u32(28, sampleRate * blockAlign)
  u16(32, blockAlign)
  u16(34, 16)
  writeAscii(36, 'data')
  u32(40, dataBytes)
  for (let i = 0; i < frames; i += 1) {
    const value = (i % 200) | 0
    out[44 + i * 2] = value & 0xff
    out[44 + i * 2 + 1] = (value >>> 8) & 0xff
  }
  return out
}

function fakeTransportResponse(statusCode, headers = {}, chunks = []) {
  const headerMap = new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]))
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

/** Minimal stored (method 0) ZIP builder. */
function buildZip(entries) {
  const encoder = new TextEncoder()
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

async function waitForValue(check, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > deadline) throw new Error('waitForValue timed out')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function makeEnv(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-eg2-mm-'))
  const db = options.db ?? new MemoryDb()
  let idSeq = 0
  const store = new KbStore({
    db,
    blobsDir: join(dir, 'blobs'),
    newId: options.newId ?? (() => `id-${++idSeq}`)
  })
  const vector = options.vector ?? new FakeVectorStore()
  const mock = options.mock ?? createMockFetch()
  const router = new Eg2EmbedRouter({
    textUrl: A_URL,
    multimodalUrl: B_URL,
    dimensions: DIM,
    fetchImpl: mock.fetchImpl,
    probeIntervalMs: 0,
    requestTimeoutMs: 2000,
    cooldownMs: 1000
  })
  const kbs = options.kbs ?? [
    { id: 'kb1', name: 'KB1', description: '', embeddingModel: 'eg2:default', embeddingDim: DIM }
  ]
  const service = new KbService({
    store,
    vector,
    kbs,
    defaultKbId: 'kb1',
    embeddingModel: 'test:embed',
    embeddingDim: 3,
    eg2Router: router,
    settings: {
      vectorAutoEnabled: true,
      vectorDocsThreshold: 0,
      vectorCharsThreshold: 0,
      eg2Enabled: true,
      eg2DirectMultimodalIndex: true,
      eg2FallbackTranscribeOnOffline: options.fallback ?? true,
      ...(options.settings ?? {})
    },
    ...(options.vision === undefined ? {} : { vision: options.vision }),
    ...(options.listen === undefined ? {} : { listen: options.listen }),
    ...(options.callRerank === undefined ? {} : { callRerank: options.callRerank }),
    ...(options.rerank === undefined ? {} : { rerank: options.rerank }),
    ...(options.safeFetchOptions === undefined ? {} : { safeFetchOptions: options.safeFetchOptions })
  })
  return {
    dir,
    db,
    store,
    vector,
    mock,
    router,
    service,
    async cleanup() {
      await service.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

test('standalone image direct online: anchor, pure image embed, search hit fields and lexical unaffected', async () => {
  let visionCalls = 0
  const env = makeEnv({
    vision: async () => {
      visionCalls += 1
      return { text: '{"description":"unexpected"}' }
    }
  })
  try {
    const result = await env.service.ingestImage({
      kbId: 'kb1',
      title: 'Red Sun',
      base64: pngBase64(0),
      fileName: 'red.png'
    })
    assert.equal(result.duplicate, false)
    assert.equal(result.doc.status, 'completed')
    const doc = await env.store.getDocument(result.doc.id)
    assert.equal(doc.status, 'completed')
    assert.equal(doc.chunk_count, 1)
    const meta = JSON.parse(doc.meta_json)
    assert.equal(meta.vision.status, 'untranscribed')
    assert.equal(meta.embedMode, 'native_multimodal')
    assert.equal(meta.directMultimodal, true)
    assert.equal(meta.vectorIndexed, true)
    const chunks = await env.store.listChunks(doc.id)
    assert.equal(chunks.length, 1)
    assert.equal(chunks[0].section_title, 'Red Sun')
    assert.equal(chunks[0].content, '')
    assert.ok(chunks[0].context_prefix.startsWith('[图片 | Red Sun |'))
    assert.equal(visionCalls, 0)

    const bEmbed = env.mock.calls.find((call) => call.url === `${B_URL}/v1/embeddings`)
    assert.ok(bEmbed)
    assert.equal(bEmbed.body.input.length, 1)
    assert.deepEqual(Object.keys(bEmbed.body.input[0]), ['image'])
    assert.ok(bEmbed.body.input[0].image.startsWith('data:image/png;base64,'))

    const itemId = vectorItemId('kb1', chunks[0].id)
    const stored = env.vector.find(vectorNamespace('kb1'), itemId)
    assert.ok(stored)
    assert.equal(stored.payload.docId, doc.id)
    assert.equal(stored.payload.docKind, 'image')
    assert.equal(stored.payload.chunkIndex, 0)
    assert.equal(stored.payload.matchSource, 'multimodal_vector')
    assert.equal(stored.payload.embedMode, 'native_multimodal')
    assert.equal(stored.payload.directMultimodal, true)

    const search = await env.service.search({ kbId: 'kb1', query: 'RED', k: 5 })
    const hit = search.hits.find((entry) => entry.docId === doc.id)
    assert.ok(hit)
    assert.equal(hit.docKind, 'image')
    assert.equal(hit.assetUrl, `/api/kb/kb1/assets/${doc.id}`)
    assert.equal(hit.matchSource, 'multimodal_vector')
    assert.equal(hit.needsTranscribe, true)
    assert.ok(hit.vectorScore !== null && hit.vectorScore <= 0.35)

    // Lexical keyword search stays independent of vector-only visual guarding.
    const textDoc = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Red Note',
      content: '# Notes\n\nRED lexical body text.'
    })
    await waitForValue(async () => {
      const row = await env.store.getDocument(textDoc.doc.id)
      return row !== undefined && JSON.parse(row.meta_json).vectorIndexed === true
    })
    const keyword = await env.service.search({ kbId: 'kb1', query: 'lexical', mode: 'keyword', k: 5 })
    assert.ok(keyword.hits.some((entry) => entry.docId === textDoc.doc.id && entry.matchSource === 'lexical'))
    const imageLexical = await env.service.search({ kbId: 'kb1', query: 'RED', mode: 'keyword', k: 5 })
    assert.ok(imageLexical.hits.some((entry) => entry.docId === doc.id))
  } finally {
    await env.cleanup()
  }
})

test('standalone image Node B offline: completed + pending flag, then recovery upserts and clears', async () => {
  const env = makeEnv()
  try {
    env.mock.state.nodeB.health = 'fail'
    const result = await env.service.ingestImage({
      kbId: 'kb1',
      title: 'Blue Lake',
      base64: pngBase64(1),
      fileName: 'blue.png'
    })
    assert.equal(result.doc.status, 'completed')
    const doc = await env.store.getDocument(result.doc.id)
    const meta = JSON.parse(doc.meta_json)
    assert.equal(meta.multimodalEmbedPending, true)
    assert.equal(meta.vectorIndexed, false)
    const chunks = await env.store.listChunks(doc.id)
    assert.equal(chunks.length, 1)
    assert.equal(env.vector.find(vectorNamespace('kb1'), vectorItemId('kb1', chunks[0].id)), undefined)
    assert.equal(await env.service.getKbStats('kb1').then((stats) => stats.vectorCount), 0)

    env.mock.state.nodeB.health = 'ok'
    assert.equal(await env.router.probeNodeB(), true)
    await env.service.waitForMultimodalPending()

    const recovered = await env.store.getDocument(doc.id)
    const recoveredMeta = JSON.parse(recovered.meta_json)
    assert.equal(recoveredMeta.multimodalEmbedPending, undefined)
    assert.equal(recoveredMeta.vectorIndexed, true)
    const stored = env.vector.find(vectorNamespace('kb1'), vectorItemId('kb1', chunks[0].id))
    assert.ok(stored)
    assert.equal(stored.payload.matchSource, 'multimodal_vector')
    assert.equal(stored.payload.embedMode, 'native_multimodal')

    const search = await env.service.search({ kbId: 'kb1', query: 'BLUE', k: 5 })
    const hit = search.hits.find((entry) => entry.docId === doc.id)
    assert.ok(hit)
    assert.equal(hit.matchSource, 'multimodal_vector')
    assert.equal(hit.needsTranscribe, true)
  } finally {
    await env.cleanup()
  }
})

test('WAV audio 65s slicing, pure audio embeds, offline recovery and transcript replacement', async () => {
  const env = makeEnv()
  try {
    const wav = makeWav(65)
    const b64 = Buffer.from(wav).toString('base64')
    const result = await env.service.ingestAudio({
      kbId: 'kb1',
      title: 'Audio Doc',
      base64: b64,
      fileName: 'clip.wav'
    })
    assert.equal(result.doc.status, 'completed')
    const doc = await env.store.getDocument(result.doc.id)
    assert.equal(doc.chunk_count, 3)
    const meta = JSON.parse(doc.meta_json)
    assert.equal(meta.audio.status, 'untranscribed')
    assert.equal(meta.embedMode, 'native_multimodal')
    assert.equal(meta.directMultimodal, true)
    assert.equal(meta.vectorIndexed, true)
    const chunks = await env.store.listChunks(doc.id)
    assert.deepEqual(
      chunks.map((chunk) => chunk.section_title),
      ['[00:00–00:30]', '[00:28–00:58]', '[00:56–01:05]']
    )
    assert.ok(chunks.every((chunk) => chunk.context_prefix.startsWith('[音频 | Audio Doc |')))
    assert.ok(chunks.every((chunk) => chunk.content === ''))
    const audioCalls = env.mock.calls.filter((call) => call.url === `${B_URL}/v1/embeddings`)
    assert.ok(audioCalls.length >= 3)
    for (const call of audioCalls.slice(0, 3)) {
      assert.equal(call.body.input.length, 1)
      assert.deepEqual(Object.keys(call.body.input[0]), ['audio'])
      assert.ok(call.body.input[0].audio.startsWith('data:audio/wav;base64,'))
    }
    const slices = [
      [0, 30],
      [28, 58],
      [56, 65]
    ]
    for (let index = 0; index < 3; index += 1) {
      const stored = env.vector.find(vectorNamespace('kb1'), vectorItemId('kb1', chunks[index].id))
      assert.ok(stored)
      assert.equal(stored.payload.docKind, 'audio')
      assert.equal(stored.payload.chunkIndex, index)
      assert.equal(stored.payload.matchSource, 'multimodal_vector')
      assert.equal(stored.payload.embedMode, 'native_multimodal')
      assert.equal(stored.payload.audioStartSec, slices[index][0])
      assert.equal(stored.payload.audioEndSec, slices[index][1])
    }
    // Duplicate metadata-only updates must keep direct flags, anchors and vectors untouched.
    const duplicate = await env.service.ingestAudio({
      kbId: 'kb1',
      title: 'Audio Doc',
      base64: b64,
      fileName: 'clip.wav',
      onDuplicate: 'update',
      tags: ['music'],
      summary: 'Music clip summary'
    })
    assert.equal(duplicate.duplicate, true)
    assert.equal(duplicate.updated, true)
    assert.equal(duplicate.doc.status, 'completed')
    const afterDup = await env.store.getDocument(doc.id)
    const afterDupMeta = JSON.parse(afterDup.meta_json)
    assert.equal(afterDupMeta.directMultimodal, true)
    assert.equal(afterDupMeta.embedMode, 'native_multimodal')
    assert.equal(afterDupMeta.vectorIndexed, true)
    assert.equal(afterDupMeta.multimodalEmbedPending, undefined)
    assert.equal(afterDupMeta.audio.status, 'untranscribed')
    assert.equal(afterDupMeta.audio.summary, 'Music clip summary')
    assert.ok(afterDupMeta.audio.tags.includes('music'))
    assert.ok(afterDupMeta.tags.includes('music'))
    assert.deepEqual(
      (await env.store.listChunks(doc.id)).map((chunk) => chunk.id),
      chunks.map((chunk) => chunk.id)
    )
    for (let index = 0; index < 3; index += 1) {
      const kept = env.vector.find(vectorNamespace('kb1'), vectorItemId('kb1', chunks[index].id))
      assert.ok(kept)
      assert.equal(kept.payload.matchSource, 'multimodal_vector')
    }
    const search = await env.service.search({ kbId: 'kb1', query: 'AUDIOQUERY', k: 5 })
    const audioHit = search.hits.find((entry) => entry.docId === doc.id)
    assert.ok(audioHit)
    assert.equal(audioHit.docKind, 'audio')
    assert.equal(audioHit.assetUrl, `/api/kb/kb1/assets/${doc.id}`)
    assert.equal(audioHit.needsTranscribe, true)
    assert.equal(audioHit.matchSource, 'multimodal_vector')
    assert.equal(search.hits.filter((entry) => entry.docId === doc.id).length, 1, 'audio slices dedupe by docId')

    // Offline ingest stays completed with pending flag and no vectors, then recovers.
    env.mock.state.nodeB.health = 'fail'
    const offline = await env.service.ingestAudio({
      kbId: 'kb1',
      title: 'Offline Audio',
      base64: Buffer.from(makeWav(10)).toString('base64'),
      fileName: 'offline.wav'
    })
    assert.equal(offline.doc.status, 'completed')
    const offlineDoc = await env.store.getDocument(offline.doc.id)
    const offlineMeta = JSON.parse(offlineDoc.meta_json)
    assert.equal(offlineMeta.multimodalEmbedPending, true)
    const offlineChunks = await env.store.listChunks(offline.doc.id)
    assert.equal(offlineChunks.length, 1)
    assert.equal(env.vector.find(vectorNamespace('kb1'), vectorItemId('kb1', offlineChunks[0].id)), undefined)
    env.mock.state.nodeB.health = 'ok'
    assert.equal(await env.router.probeNodeB(), true)
    await env.service.waitForMultimodalPending()
    assert.ok(env.vector.find(vectorNamespace('kb1'), vectorItemId('kb1', offlineChunks[0].id)))
    const recoveredDoc = await env.store.getDocument(offline.doc.id)
    assert.equal(JSON.parse(recoveredDoc.meta_json).multimodalEmbedPending, undefined)

    // Transcript replaces anchor chunks, removes old direct vectors and clears direct flags.
    const oldIds = chunks.map((chunk) => vectorItemId('kb1', chunk.id))
    await env.service.updateMeta({
      docId: doc.id,
      transcript: 'AUDIOQUERY spoken transcript content'
    })
    const updated = await env.store.getDocument(doc.id)
    const updatedMeta = JSON.parse(updated.meta_json)
    assert.equal(updatedMeta.audio.status, 'done')
    assert.equal(updatedMeta.directMultimodal, undefined)
    assert.equal(updatedMeta.embedMode, undefined)
    assert.equal(updatedMeta.multimodalEmbedPending, undefined)
    const updatedChunks = await env.store.listChunks(doc.id)
    assert.ok(updatedChunks.length > 0)
    assert.ok(updatedChunks.every((chunk) => chunk.section_title !== '[00:00–00:30]'))
    await waitForValue(async () => {
      const row = await env.store.getDocument(doc.id)
      return (
        row !== undefined &&
        JSON.parse(row.meta_json).vectorIndexed === true &&
        oldIds.every((oldId) => env.vector.find(vectorNamespace('kb1'), oldId) === undefined) &&
        env.vector.find(vectorNamespace('kb1'), vectorItemId('kb1', updatedChunks[0].id)) !== undefined
      )
    })
    const newVector = env.vector.find(vectorNamespace('kb1'), vectorItemId('kb1', updatedChunks[0].id))
    assert.ok(newVector)
    assert.equal(newVector.payload.matchSource, 'text')
    assert.equal(newVector.payload.embedMode, 'text')
  } finally {
    await env.cleanup()
  }
})

test('inline image parent: combined text+image payload, offline text fallback, recovery and assetIds', async () => {
  const env = makeEnv()
  try {
    const online = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Red Note',
      content: '# Body\n\nRED inline paragraph with image.',
      images: [{ base64: pngBase64(0), caption: 'inline red' }]
    })
    await env.service.waitForMultimodalPending()
    const parent = await env.store.getDocument(online.doc.id)
    const children = await env.store.listChildAssets(parent.id)
    assert.equal(children.length, 1)
    const child = children[0]
    const childMeta = JSON.parse(child.meta_json)
    assert.equal(childMeta.vision.status, 'untranscribed')
    assert.equal(childMeta.directMultimodal, true)
    assert.equal(child.status, 'completed')
    const chunks = await env.store.listChunks(parent.id)
    const anchorChunk = chunks.find((chunk) => chunk.content.includes(`[[kb-img:${child.id}]]`))
    assert.ok(anchorChunk)
    const stored = env.vector.find(vectorNamespace('kb1'), vectorItemId('kb1', anchorChunk.id))
    assert.ok(stored)
    assert.equal(stored.payload.matchSource, 'multimodal_vector')
    assert.equal(stored.payload.embedMode, 'combined_multimodal')
    assert.equal(stored.payload.chunkIndex, anchorChunk.chunk_index)
    const combinedCall = env.mock.calls.find(
      (call) =>
        call.url === `${B_URL}/v1/embeddings` &&
        call.body.input[0] !== null &&
        typeof call.body.input[0] === 'object' &&
        typeof call.body.input[0].text === 'string' &&
        typeof call.body.input[0].image === 'string'
    )
    assert.ok(combinedCall)
    assert.match(combinedCall.body.input[0].text, /^title: Red Note \| text: /u)
    assert.ok(combinedCall.body.input[0].image.startsWith('data:image/png;base64,'))
    const search = await env.service.search({ kbId: 'kb1', query: 'RED', k: 5 })
    const parentHit = search.hits.find((entry) => entry.docId === parent.id)
    assert.ok(parentHit)
    assert.deepEqual(parentHit.assetIds, [child.id])
    assert.equal(parentHit.needsTranscribe, undefined)
    const parentMeta = JSON.parse(parent.meta_json)
    assert.equal(parentMeta.multimodalEmbedPending, undefined)

    // Offline: text vector written via Node A, parent marks pending combined chunks.
    env.mock.state.nodeB.health = 'fail'
    const offline = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Blue Note',
      content: '# Body\n\nBLUE inline paragraph offline image.',
      images: [{ base64: pngBase64(1), caption: 'inline blue' }]
    })
    await env.service.waitForMultimodalPending()
    const offlineParent = await env.store.getDocument(offline.doc.id)
    const offlineChildren = await env.store.listChildAssets(offlineParent.id)
    const offlineChunks = await env.store.listChunks(offlineParent.id)
    const offlineAnchor = offlineChunks.find((chunk) => chunk.content.includes(`[[kb-img:${offlineChildren[0].id}]]`))
    assert.ok(offlineAnchor)
    const pendingMeta = JSON.parse(offlineParent.meta_json)
    assert.equal(pendingMeta.multimodalEmbedPending, true)
    assert.deepEqual(pendingMeta.multimodalPendingChunkIds, [offlineAnchor.id])
    const textVector = env.vector.find(vectorNamespace('kb1'), vectorItemId('kb1', offlineAnchor.id))
    assert.ok(textVector)
    assert.equal(textVector.payload.matchSource, 'text')
    assert.equal(textVector.payload.embedMode, 'text')

    env.mock.state.nodeB.health = 'ok'
    assert.equal(await env.router.probeNodeB(), true)
    await env.service.waitForMultimodalPending()
    const recoveredParent = await env.store.getDocument(offlineParent.id)
    const recoveredMeta = JSON.parse(recoveredParent.meta_json)
    assert.equal(recoveredMeta.multimodalEmbedPending, undefined)
    assert.equal(recoveredMeta.multimodalPendingChunkIds, undefined)
    assert.equal(recoveredMeta.vectorIndexed, true)
    const recoveredVector = env.vector.find(vectorNamespace('kb1'), vectorItemId('kb1', offlineAnchor.id))
    assert.ok(recoveredVector)
    assert.equal(recoveredVector.payload.matchSource, 'multimodal_vector')
    assert.equal(recoveredVector.payload.embedMode, 'combined_multimodal')
    const offlineSearch = await env.service.search({ kbId: 'kb1', query: 'BLUE', k: 5 })
    const offlineHit = offlineSearch.hits.find((entry) => entry.docId === offlineParent.id)
    assert.ok(offlineHit)
    assert.deepEqual(offlineHit.assetIds, [offlineChildren[0].id])

    // A later vision description clears the pending combined state and refreshes the anchor vector.
    env.mock.state.nodeB.health = 'fail'
    const later = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Green Note',
      content: '# Body\n\nGREEN inline paragraph for later vision.',
      images: [{ base64: pngBase64(2), caption: 'inline green' }]
    })
    await env.service.waitForMultimodalPending()
    const laterParent = await env.store.getDocument(later.doc.id)
    const laterChildren = await env.store.listChildAssets(laterParent.id)
    assert.equal(JSON.parse(laterParent.meta_json).multimodalEmbedPending, true)
    await env.service.updateMeta({ docId: laterChildren[0].id, description: 'GREEN described child' })
    const describedParent = await env.store.getDocument(laterParent.id)
    const describedMeta = JSON.parse(describedParent.meta_json)
    assert.equal(describedMeta.multimodalEmbedPending, undefined)
    assert.equal(describedMeta.multimodalPendingChunkIds, undefined)
    const describedChild = await env.store.getDocument(laterChildren[0].id)
    const describedChildMeta = JSON.parse(describedChild.meta_json)
    assert.equal(describedChildMeta.vision.status, 'done')
    assert.equal(describedChildMeta.directMultimodal, undefined)
    const laterChunks = await env.store.listChunks(laterParent.id)
    const laterAnchor = laterChunks.find((chunk) => chunk.content.includes(`[[kb-img:${laterChildren[0].id}]]`))
    assert.ok(laterAnchor)
    await waitForValue(async () => {
      const vector = env.vector.find(vectorNamespace('kb1'), vectorItemId('kb1', laterAnchor.id))
      return vector !== undefined && vector.payload.matchSource === 'text'
    })
  } finally {
    await env.cleanup()
  }
})

test('multimodal queries: image online, offline vision fallback, offline without vision, audio fallback and cross-KB', async () => {
  let visionCalls = 0
  let listenCalls = 0
  const env = makeEnv({
    kbs: [
      { id: 'kb1', name: 'KB1', description: '', embeddingModel: 'eg2:default', embeddingDim: DIM },
      { id: 'kb2', name: 'KB2', description: '', embeddingModel: 'eg2:default', embeddingDim: DIM },
      { id: 'legacy', name: 'Legacy', description: '', embeddingModel: 'test:embed', embeddingDim: 3 }
    ],
    vision: async (req) => {
      visionCalls += 1
      assert.equal(req.prompt.includes('JSON'), true)
      return { text: JSON.stringify({ description: 'RED apple target', ocrText: '' }) }
    },
    listen: async () => {
      listenCalls += 1
      return { text: 'AUDIOQUERY spoken query' }
    }
  })
  try {
    const image1 = await env.service.ingestImage({
      kbId: 'kb1',
      title: 'Image One',
      base64: pngBase64(0),
      fileName: 'one.png'
    })
    const image2 = await env.service.ingestImage({
      kbId: 'kb2',
      title: 'Image Two',
      base64: pngBase64(0),
      fileName: 'two.png'
    })
    const textDoc = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Text Target',
      content: '# Target\n\nRED textual target content.'
    })
    await waitForValue(async () => {
      const row = await env.store.getDocument(textDoc.doc.id)
      return row !== undefined && JSON.parse(row.meta_json).vectorIndexed === true
    })
    const audio = await env.service.ingestAudio({
      kbId: 'kb1',
      title: 'Audio One',
      base64: Buffer.from(makeWav(5)).toString('base64'),
      fileName: 'one.wav'
    })

    const queryImage = { bytes: tinyPNG(0), mime: 'image/png' }
    const bBefore = env.mock.calls.filter((call) => call.url === `${B_URL}/v1/embeddings`).length
    const online = await env.service.search({ kbId: 'kb1', queryImage, k: 5 })
    assert.equal(online.multimodal?.mode, 'multimodal')
    assert.equal(online.multimodal?.code, undefined)
    assert.ok(online.hits.some((hit) => hit.docId === image1.doc.id || hit.docId === textDoc.doc.id))
    const imageHits = online.hits.filter((hit) => hit.docId === image1.doc.id)
    assert.equal(imageHits.length, 1)
    assert.equal(imageHits[0].docKind, 'image')
    assert.equal(imageHits[0].assetUrl, `/api/kb/kb1/assets/${image1.doc.id}`)
    assert.equal(imageHits[0].matchSource, 'multimodal_vector')
    assert.equal(imageHits[0].needsTranscribe, true)
    const bAfter = env.mock.calls
      .filter((call) => call.url === `${B_URL}/v1/embeddings`)
      .slice(bBefore)
    assert.equal(bAfter.length, 1)
    assert.deepEqual(Object.keys(bAfter[0].body.input[0]), ['image'])

    // Online pure audio query hits the direct audio doc.
    const queryAudio = { bytes: makeWav(2), mime: 'audio/wav' }
    const audioOnline = await env.service.search({ kbId: 'kb1', queryAudio, k: 5 })
    assert.equal(audioOnline.multimodal?.mode, 'multimodal')
    const audioHit = audioOnline.hits.find((hit) => hit.docId === audio.doc.id)
    assert.ok(audioHit)
    assert.equal(audioHit.docKind, 'audio')
    assert.equal(audioHit.needsTranscribe, true)

    // Cross-KB media query embeds once for identical EG2 model spaces and preserves hits from both KBs.
    env.mock.calls.length = 0
    const multi = await env.service.searchMulti(['kb1', 'kb2'], { queryImage, k: 5 })
    assert.equal(multi.multimodal?.mode, 'multimodal')
    assert.deepEqual([...multi.searched_kb_ids].sort(), ['kb1', 'kb2'])
    const bCalls = env.mock.calls.filter((call) => call.url === `${B_URL}/v1/embeddings`)
    assert.equal(bCalls.length, 1, 'one media query embed for the shared EG2 model group')
    assert.ok(multi.hits.some((hit) => hit.kbId === 'kb1'))
    assert.ok(multi.hits.some((hit) => hit.kbId === 'kb2'))
    assert.ok(multi.hits.some((hit) => hit.docId === image2.doc.id))

    // EG2 mode routes every KB through the router regardless of the legacy per-KB model label.
    const legacyKb = await env.service.searchMulti(['legacy'], { queryImage, k: 5 })
    assert.equal(legacyKb.hits.length, 0)
    assert.equal(legacyKb.multimodal?.mode, 'multimodal')
    assert.equal(legacyKb.multimodal?.code, undefined)

    // Node B offline with a vision callback falls back to transcribed text via Node A.
    env.mock.state.nodeB.health = 'fail'
    const fallback = await env.service.search({ kbId: 'kb1', queryImage, k: 5 })
    assert.equal(fallback.multimodal?.mode, 'text_fallback')
    assert.equal(fallback.multimodal?.code, undefined)
    assert.equal(visionCalls, 1)
    assert.ok(fallback.hits.some((hit) => hit.docId === textDoc.doc.id))

    // Node B offline with a listen callback falls back to transcribed audio text.
    const audioFallback = await env.service.search({ kbId: 'kb1', queryAudio, k: 5 })
    assert.equal(audioFallback.multimodal?.mode, 'text_fallback')
    assert.equal(listenCalls, 1)
    assert.ok(audioFallback.hits.length > 0)
  } finally {
    await env.cleanup()
  }

  const noVisionEnv = makeEnv()
  try {
    await noVisionEnv.service.ingestImage({
      kbId: 'kb1',
      title: 'Red Solo',
      base64: pngBase64(0),
      fileName: 'solo.png'
    })
    noVisionEnv.mock.state.nodeB.health = 'fail'
    const offline = await noVisionEnv.service.search({
      kbId: 'kb1',
      queryImage: { bytes: tinyPNG(0), mime: 'image/png' },
      k: 5
    })
    assert.equal(offline.hits.length, 0)
    assert.equal(offline.multimodal?.mode, 'multimodal')
    assert.equal(offline.multimodal?.code, 'multimodal_query_node_offline')
    assert.ok(offline.multimodal?.message?.includes('离线'))
  } finally {
    await noVisionEnv.cleanup()
  }
})

test('rerank protection: visual candidates bypass rerank, survive zero scores, respect threshold and slots', async () => {
  const rerankInputs = []
  const env = makeEnv({
    rerank: { enabled: true, model: 'mock-rerank' },
    callRerank: async (query, documents) => {
      rerankInputs.push({
        query,
        documents: documents.map((doc) => ({ chunkId: doc.chunkId, docId: doc.docId }))
      })
      return documents.map((doc, index) => ({ index, score: 0 }))
    }
  })
  try {
    const visual = await env.service.ingestImage({
      kbId: 'kb1',
      title: 'Red Photo',
      base64: pngBase64(20),
      fileName: 'photo.png'
    })
    const text1 = await env.service.ingestText({ kbId: 'kb1', title: 'Red Text 1', content: 'RED alpha text' })
    const text2 = await env.service.ingestText({ kbId: 'kb1', title: 'Red Text 2', content: 'RED beta text' })
    await waitForValue(async () => {
      const rows = await Promise.all([
        env.store.getDocument(text1.doc.id),
        env.store.getDocument(text2.doc.id)
      ])
      return rows.every((row) => row !== undefined && JSON.parse(row.meta_json).vectorIndexed === true)
    })

    const result = await env.service.search({ kbId: 'kb1', query: 'RED', k: 5, rerank: true })
    assert.ok(rerankInputs.length > 0)
    assert.ok(
      rerankInputs.every((entry) => entry.documents.every((doc) => doc.docId !== visual.doc.id)),
      'visual candidate excluded from reranker input'
    )
    const visualHit = result.hits.find((hit) => hit.docId === visual.doc.id)
    assert.ok(visualHit, 'visual hit survives reranker returning zero scores')
    assert.equal(visualHit.matchSource, 'multimodal_vector')
    assert.equal(visualHit.rerankScore, undefined)
    assert.ok(visualHit.vectorScore !== null && visualHit.vectorScore <= 0.35)

    // Distance 0.2 passes default 0.35 and is excluded once the threshold drops to 0.1.
    const tightened = await env.service.updateSettings({ eg2MultimodalDistanceThreshold: 0.1 })
    assert.equal(tightened.settings.eg2MultimodalDistanceThreshold, 0.1)
    const filtered = await env.service.search({ kbId: 'kb1', query: 'RED', k: 5, rerank: false })
    assert.equal(filtered.hits.some((hit) => hit.docId === visual.doc.id), false)

    // Slots and k-fill: with maxSlots=1 only one visual doc is returned.
    await env.service.updateSettings({ eg2MultimodalDistanceThreshold: 0.35, eg2MultimodalMaxSlots: 1 })
    const secondVisual = await env.service.ingestImage({
      kbId: 'kb1',
      title: 'Red Photo Two',
      base64: pngBase64(20),
      fileName: 'photo2.png'
    })
    const capped = await env.service.search({ kbId: 'kb1', query: 'RED', k: 5, rerank: false })
    const visualHits = capped.hits.filter((hit) => hit.matchSource === 'multimodal_vector')
    assert.equal(visualHits.length, 1)
    assert.ok(capped.hits.some((hit) => hit.docId === secondVisual.doc.id || hit.docId === visual.doc.id))
  } finally {
    await env.cleanup()
  }
})

test('settings validate, persist and mask new multimodal keys', async () => {
  const env = makeEnv()
  try {
    const initial = await env.service.getSettings()
    assert.equal(initial.settings.eg2MultimodalDistanceThreshold, 0.35)
    assert.equal(initial.settings.eg2MultimodalMaxSlots, 3)
    assert.equal(KB_SETTINGS_DEFAULTS.eg2MultimodalDistanceThreshold, 0.35)
    assert.equal(KB_SETTINGS_DEFAULTS.eg2MultimodalMaxSlots, 3)
    assert.equal(initial.defaults.eg2MultimodalDistanceThreshold, 0.35)
    assert.equal(initial.defaults.eg2MultimodalMaxSlots, 3)
    for (const bad of [
      { eg2MultimodalDistanceThreshold: -0.1 },
      { eg2MultimodalDistanceThreshold: 1.1 },
      { eg2MultimodalDistanceThreshold: '0.4' },
      { eg2MultimodalDistanceThreshold: Number.NaN },
      { eg2MultimodalMaxSlots: 0 },
      { eg2MultimodalMaxSlots: 11 },
      { eg2MultimodalMaxSlots: 2.5 },
      { eg2MultimodalMaxSlots: '2' }
    ]) {
      await assert.rejects(env.service.updateSettings(bad), (error) => error instanceof InvalidArgumentError)
    }
    const updated = await env.service.updateSettings({
      eg2MultimodalDistanceThreshold: 0.5,
      eg2MultimodalMaxSlots: 4
    })
    assert.equal(updated.settings.eg2MultimodalDistanceThreshold, 0.5)
    assert.equal(updated.settings.eg2MultimodalMaxSlots, 4)
    const rows = env.db.rows('kb_settings')
    const byKey = new Map(rows.map((row) => [row.key, row]))
    assert.equal(JSON.parse(byKey.get('eg2MultimodalDistanceThreshold').value_json), 0.5)
    assert.equal(JSON.parse(byKey.get('eg2MultimodalMaxSlots').value_json), 4)
    await env.service.refreshSettings()
    const reloaded = await env.service.getSettings()
    assert.equal(reloaded.settings.eg2MultimodalDistanceThreshold, 0.5)
    assert.equal(reloaded.settings.eg2MultimodalMaxSlots, 4)
  } finally {
    await env.cleanup()
  }
})

function buildCustomWav(options = {}) {
  const {
    format = 1,
    subFormat = format,
    bits = 16,
    channels = 1,
    sampleRate = 8000,
    frames = 8000,
    extensible = false,
    blockAlignOverride,
    dataLengthOverride
  } = options
  const blockAlign = blockAlignOverride ?? channels * (bits / 8)
  const dataBytes = frames * blockAlign
  const fmtSize = extensible ? 40 : 16
  const dataDeclared = dataLengthOverride ?? dataBytes
  const out = new Uint8Array(12 + 8 + fmtSize + 8 + dataBytes)
  let offset = 0
  const view = new DataView(out.buffer)
  const ascii = (text) => {
    for (let i = 0; i < text.length; i += 1) out[offset + i] = text.charCodeAt(i)
    offset += text.length
  }
  ascii('RIFF')
  view.setUint32(offset, out.length - 8, true)
  offset += 4
  ascii('WAVE')
  ascii('fmt ')
  view.setUint32(offset, fmtSize, true)
  offset += 4
  view.setUint16(offset, extensible ? 0xfffe : format, true)
  offset += 2
  view.setUint16(offset, channels, true)
  offset += 2
  view.setUint32(offset, sampleRate, true)
  offset += 4
  view.setUint32(offset, sampleRate * blockAlign, true)
  offset += 4
  view.setUint16(offset, blockAlign, true)
  offset += 2
  view.setUint16(offset, bits, true)
  offset += 2
  if (extensible) {
    view.setUint16(offset, 22, true)
    offset += 2
    view.setUint16(offset, bits, true)
    offset += 2
    view.setUint32(offset, 0, true)
    offset += 4
    view.setUint16(offset, subFormat, true)
    offset += 16
  }
  ascii('data')
  view.setUint32(offset, dataDeclared, true)
  offset += 4
  return out
}

async function assertDirectImageDoc(env, docId, title) {
  const doc = await env.store.getDocument(docId)
  assert.equal(doc.status, 'completed')
  assert.equal(doc.chunk_count, 1)
  if (title !== undefined) assert.equal(doc.title, title)
  const meta = JSON.parse(doc.meta_json)
  assert.equal(meta.vision.status, 'untranscribed')
  assert.equal(meta.embedMode, 'native_multimodal')
  assert.equal(meta.directMultimodal, true)
  assert.equal(meta.vectorIndexed, true)
  const chunks = await env.store.listChunks(doc.id)
  assert.equal(chunks.length, 1)
  assert.ok(chunks[0].context_prefix.startsWith(`[图片 | ${doc.title} |`))
  const vector = env.vector.find(vectorNamespace(doc.kb_id), vectorItemId(doc.kb_id, chunks[0].id))
  assert.ok(vector)
  assert.equal(vector.payload.matchSource, 'multimodal_vector')
  assert.equal(vector.payload.embedMode, 'native_multimodal')
  assert.equal(vector.payload.docKind, 'image')
  assert.equal(vector.payload.chunkIndex, 0)
  return { doc, chunks, meta, vector }
}

test('WAV parser boundaries: malformed, PCM widths, float32, extensible and slicing', () => {
  assert.equal(parseWavInfo(new Uint8Array([1, 2, 3])), undefined)
  assert.equal(parseWavInfo(new TextEncoder().encode('not a wav file at all, padding padding')), undefined)
  for (const bad of [
    { format: 2 },
    { channels: 0 },
    { channels: 9 },
    { sampleRate: 500 },
    { sampleRate: 500_000 },
    { bits: 12 },
    { format: 3, bits: 16 },
    { blockAlignOverride: 3 },
    { frames: 0 }
  ]) {
    assert.equal(parseWavInfo(buildCustomWav(bad)), undefined, `expected invalid WAV for ${JSON.stringify(bad)}`)
  }
  const pcm8 = parseWavInfo(buildCustomWav({ bits: 8, channels: 1, sampleRate: 1000, frames: 1000 }))
  assert.ok(pcm8)
  assert.equal(pcm8.bitsPerSample, 8)
  assert.equal(pcm8.durationSec, 1)
  const pcm24 = parseWavInfo(buildCustomWav({ bits: 24, channels: 2, sampleRate: 48000, frames: 480 }))
  assert.ok(pcm24)
  assert.equal(pcm24.blockAlign, 6)
  assert.equal(pcm24.audioFormat, 1)
  const float32 = parseWavInfo(buildCustomWav({ format: 3, bits: 32, frames: 8000 }))
  assert.ok(float32)
  assert.equal(float32.audioFormat, 3)
  const extensible = parseWavInfo(buildCustomWav({ extensible: true, subFormat: 1, bits: 16 }))
  assert.ok(extensible)
  assert.equal(extensible.audioFormat, 1)

  const info = parseWavInfo(makeWav(65))
  assert.ok(info)
  const plans = planWavSlices(info)
  assert.ok(plans)
  assert.equal(plans.length, 3)
  assert.deepEqual(plans.map((plan) => [plan.startSec, plan.endSec]), [[0, 30], [28, 58], [56, 65]])
  assert.equal(planWavSlices(info, { maxSlices: 2 }), undefined)
  assert.equal(planWavSlices(info, { segmentSec: 10, overlapSec: 10 }), undefined)
  const slice = extractWavSlice(makeWav(2), info, { startFrame: 0, endFrame: 8000 })
  const sliceInfo = parseWavInfo(slice)
  assert.ok(sliceInfo)
  assert.equal(sliceInfo.frameCount, 8000)
})

test('ingestFile/ingestFilePath/ingestUrl/zip image paths share direct multimodal indexing', async () => {
  let visionCalls = 0
  const env = makeEnv({
    vision: async () => {
      visionCalls += 1
      return { text: '{"description":"unexpected"}' }
    },
    safeFetchOptions: {
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      requestImpl: async () => fakeTransportResponse(200, { 'content-type': 'image/png' }, [tinyPNG(1)])
    }
  })
  try {
    const fromFile = await env.service.ingestFile({
      kbId: 'kb1',
      fileName: 'direct-file.png',
      bytes: tinyPNG(0)
    })
    const first = await assertDirectImageDoc(env, fromFile.doc.id, 'direct-file')
    const oldChunkId = first.chunks[0].id

    const duplicateUpdate = await env.service.ingestFile({
      kbId: 'kb1',
      fileName: 'direct-file.png',
      bytes: tinyPNG(0),
      onDuplicate: 'update',
      title: 'Direct Updated',
      tags: ['tagged']
    })
    assert.equal(duplicateUpdate.duplicate, true)
    assert.equal(duplicateUpdate.updated, true)
    assert.equal(duplicateUpdate.doc.id, fromFile.doc.id)
    const updated = await assertDirectImageDoc(env, fromFile.doc.id, 'Direct Updated')
    assert.ok(updated.meta.tags.includes('tagged'))
    assert.notEqual(updated.chunks[0].id, oldChunkId)
    assert.equal(
      env.vector.find(vectorNamespace('kb1'), vectorItemId('kb1', oldChunkId)),
      undefined,
      'old anchor vector removed on duplicate direct update'
    )

    const mediaDir = join(env.dir, 'media')
    const fileDir = join(mediaDir, 'nested')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(fileDir, { recursive: true })
    writeFileSync(join(fileDir, 'path.png'), tinyPNG(2))
    const fromPath = await env.service.ingestFilePath({
      kbId: 'kb1',
      fileName: 'path.png',
      filePath: 'nested/path.png',
      root: mediaDir
    })
    await assertDirectImageDoc(env, fromPath.doc.id, 'path')

    const fromUrl = await env.service.ingestUrl({
      kbId: 'kb1',
      url: 'https://example.test/remote.png'
    })
    await assertDirectImageDoc(env, fromUrl.doc.id, 'remote')

    const zip = buildZip([{ name: 'pics/zip.png', data: tinyPNG(3) }])
    const batch = await env.service.ingestZip({ kbId: 'kb1', fileName: 'pics.zip', bytes: zip })
    assert.equal(batch.failed, 0)
    const entry = batch.entries.find((item) => item.path === 'pics/zip.png')
    assert.equal(entry.status, 'imported')
    assert.ok(entry.docId)
    await assertDirectImageDoc(env, entry.docId, 'zip')

    assert.equal(visionCalls, 0, 'direct image channels must not auto-call @vision')
    const bEmbeds = env.mock.calls.filter((call) => call.url === `${B_URL}/v1/embeddings`)
    assert.ok(bEmbeds.length >= 5)
    for (const call of bEmbeds) {
      assert.deepEqual(Object.keys(call.body.input[0]), ['image'])
    }
  } finally {
    await env.cleanup()
  }
})

test('rebuild preserves inline combined vectors and offline direct media enters pending recovery', async () => {
  const env = makeEnv()
  try {
    const parent = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Red Rebuild Note',
      content: '# Body\n\nRED rebuild inline image.',
      images: [{ base64: pngBase64(0), caption: 'rebuild inline' }]
    })
    await env.service.waitForMultimodalPending()
    const parentDoc = await env.store.getDocument(parent.doc.id)
    const child = (await env.store.listChildAssets(parentDoc.id))[0]
    const chunks = await env.store.listChunks(parentDoc.id)
    const anchor = chunks.find((chunk) => chunk.content.includes(`[[kb-img:${child.id}]]`))
    assert.ok(anchor)
    const before = env.vector.find(vectorNamespace('kb1'), vectorItemId('kb1', anchor.id))
    assert.equal(before.payload.embedMode, 'combined_multimodal')

    const rebuilt = await env.service.rebuildVectors('kb1')
    assert.ok(rebuilt.processed >= 1)
    await env.service.waitForMultimodalPending()
    const afterVectors = env.vector.find(vectorNamespace('kb1'), vectorItemId('kb1', anchor.id))
    assert.equal(afterVectors.payload.matchSource, 'multimodal_vector')
    assert.equal(afterVectors.payload.embedMode, 'combined_multimodal')

    await env.service.rebuildIndex('kb1')
    await env.service.waitForMultimodalPending()
    const afterIndex = env.vector.find(vectorNamespace('kb1'), vectorItemId('kb1', anchor.id))
    assert.equal(afterIndex.payload.matchSource, 'multimodal_vector')
    assert.equal(afterIndex.payload.embedMode, 'combined_multimodal')
  } finally {
    await env.cleanup()
  }

  const offlineEnv = makeEnv()
  try {
    const image = await offlineEnv.service.ingestImage({
      kbId: 'kb1',
      title: 'Red Rebuild Image',
      base64: pngBase64(0),
      fileName: 'rebuild.png'
    })
    const doc = await offlineEnv.store.getDocument(image.doc.id)
    const chunk = (await offlineEnv.store.listChunks(doc.id))[0]
    offlineEnv.mock.state.nodeB.health = 'fail'
    const result = await offlineEnv.service.rebuildVectors('kb1')
    assert.equal(result.failed, 1)
    const failedDoc = await offlineEnv.store.getDocument(doc.id)
    const failedMeta = JSON.parse(failedDoc.meta_json)
    assert.equal(failedMeta.vectorIndexed, false)
    assert.equal(failedMeta.multimodalEmbedPending, true)
    assert.equal(
      offlineEnv.vector.find(vectorNamespace('kb1'), vectorItemId('kb1', chunk.id)),
      undefined
    )
    offlineEnv.mock.state.nodeB.health = 'ok'
    assert.equal(await offlineEnv.router.probeNodeB(), true)
    await offlineEnv.service.waitForMultimodalPending()
    const recovered = await offlineEnv.store.getDocument(doc.id)
    assert.equal(JSON.parse(recovered.meta_json).multimodalEmbedPending, undefined)
    assert.equal(JSON.parse(recovered.meta_json).vectorIndexed, true)
    const restored = offlineEnv.vector.find(vectorNamespace('kb1'), vectorItemId('kb1', chunk.id))
    assert.ok(restored)
    assert.equal(restored.payload.matchSource, 'multimodal_vector')
  } finally {
    await offlineEnv.cleanup()
  }
})

test('inline recovery resolves missing children/chunks, deleteDoc cleans parent pending, overflow persists and cancel cleans generations', async () => {
  const env = makeEnv()
  try {
    env.mock.state.nodeB.health = 'fail'
    const first = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Blue Resolved Note',
      content: '# Body\n\nBLUE resolved inline image.',
      images: [{ base64: pngBase64(1), caption: 'resolved' }]
    })
    const second = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Blue Delete Note',
      content: '# Body\n\nBLUE delete inline image.',
      images: [{ base64: pngBase64(1), caption: 'delete' }]
    })
    const third = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Blue Overflow Note',
      content: '# Body\n\nBLUE overflow inline image.',
      images: [{ base64: pngBase64(1), caption: 'overflow' }]
    })
    await env.service.waitForMultimodalPending()

    const firstParent = await env.store.getDocument(first.doc.id)
    const firstChild = (await env.store.listChildAssets(firstParent.id))[0]
    assert.equal(JSON.parse(firstParent.meta_json).multimodalEmbedPending, true)
    // Remove the child row behind the service's back; recovery has only resolved IDs left.
    await env.store.deleteDocumentCascade(firstChild.id)
    await env.service.recoverPendingMultimodalEmbeddings()
    const firstAfter = await env.store.getDocument(firstParent.id)
    assert.equal(JSON.parse(firstAfter.meta_json).multimodalEmbedPending, undefined)
    assert.equal(JSON.parse(firstAfter.meta_json).multimodalPendingChunkIds, undefined)

    const secondParent = await env.store.getDocument(second.doc.id)
    const secondChild = (await env.store.listChildAssets(secondParent.id))[0]
    assert.equal(JSON.parse(secondParent.meta_json).multimodalEmbedPending, true)
    const deleted = await env.service.deleteDoc(secondChild.id)
    assert.equal(deleted.deleted, true)
    const secondAfter = await env.store.getDocument(secondParent.id)
    assert.equal(JSON.parse(secondAfter.meta_json).multimodalEmbedPending, undefined)
    assert.equal(JSON.parse(secondAfter.meta_json).multimodalPendingChunkIds, undefined)

    // Overflow must persist pending chunk metadata instead of dropping the work.
    const thirdParent = await env.store.getDocument(third.doc.id)
    const thirdChunks = await env.store.listChunks(thirdParent.id)
    const thirdChild = (await env.store.listChildAssets(thirdParent.id))[0]
    const thirdAnchor = thirdChunks.find((chunk) => chunk.content.includes(`[[kb-img:${thirdChild.id}]]`))
    assert.ok(thirdAnchor)
    // Clear the offline pending flags to prove the overflow path re-persists them.
    const clearedMeta = JSON.parse(thirdParent.meta_json)
    delete clearedMeta.multimodalEmbedPending
    delete clearedMeta.multimodalPendingChunkIds
    await env.store.updateDocument(thirdParent.id, { meta_json: JSON.stringify(clearedMeta) })
    env.service.multimodal.multimodalRunning = new Promise(() => {})
    for (let index = 0; index < 100; index += 1) {
      env.service.multimodal.scheduleInlineDirect('kb1', `blocked-${index}`)
    }
    env.service.multimodal.scheduleInlineDirect('kb1', thirdParent.id)
    env.service.multimodal.queue.cancelAll()
    env.service.multimodal.multimodalRunning = undefined
    await env.service.waitForMultimodalPending()
    const overflowDoc = await env.store.getDocument(thirdParent.id)
    const overflowMeta = JSON.parse(overflowDoc.meta_json)
    assert.equal(overflowMeta.multimodalEmbedPending, true)
    assert.ok(overflowMeta.multimodalPendingChunkIds.includes(thirdAnchor.id))

    // Queued (non-active) cancellation must not leak generation entries.
    env.service.multimodal.multimodalRunning = new Promise(() => {})
    env.service.multimodal.scheduleInlineDirect('kb1', thirdParent.id)
    assert.equal(env.service.getMultimodalQueueState().queued, 1)
    env.service.multimodal.cancelForDoc(thirdParent.id)
    const state = env.service.getMultimodalQueueState()
    assert.equal(state.queued, 0)
    assert.equal(state.generations, 0)
    env.service.multimodal.multimodalRunning = undefined

    // Active-doc cancellation must release multimodalGenerations cleanly once it finishes,
    // and cancelling another KB must not disturb an active job in kb1.
    env.service.multimodal.scheduleInlineDirect('kb1', thirdParent.id)
    env.service.multimodal.cancelForKb('other-kb')
    assert.equal(env.service.getMultimodalQueueState().generations, 0)
    env.service.multimodal.cancelForDoc(thirdParent.id)
    await env.service.waitForMultimodalPending()
    assert.equal(env.service.getMultimodalQueueState().generations, 0)

    env.mock.state.nodeB.health = 'ok'
    assert.equal(await env.router.probeNodeB(), true)
    await env.service.waitForMultimodalPending()
    const recovered = await env.store.getDocument(thirdParent.id)
    assert.equal(JSON.parse(recovered.meta_json).multimodalEmbedPending, undefined)
    const vector = env.vector.find(vectorNamespace('kb1'), vectorItemId('kb1', thirdAnchor.id))
    assert.ok(vector)
    assert.equal(vector.payload.embedMode, 'combined_multimodal')
  } finally {
    await env.cleanup()
  }
})

test('queue-full recovery signal drains queued jobs and overflow triggers automatic online recovery', async () => {
  const env = makeEnv()
  try {
    const ingested = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Online Overflow Note',
      content: '# Body\n\nBLUE online overflow inline image.',
      images: [{ base64: pngBase64(1), caption: 'online overflow' }]
    })
    await env.service.waitForMultimodalPending()
    const parent = await env.store.getDocument(ingested.doc.id)
    const chunks = await env.store.listChunks(parent.id)
    const child = (await env.store.listChildAssets(parent.id))[0]
    const anchor = chunks.find((chunk) => chunk.content.includes(`[[kb-img:${child.id}]]`))
    assert.ok(anchor)
    assert.ok(env.vector.find(vectorNamespace('kb1'), vectorItemId('kb1', anchor.id)))

    // Queue full: the recovery signal must stay queued until inline jobs drain.
    env.service.multimodal.multimodalRunning = new Promise(() => {})
    for (let index = 0; index < 100; index += 1) {
      env.service.multimodal.scheduleInlineDirect('kb1', `blocked-${index}`)
    }
    env.service.schedulePendingMultimodalRecovery()
    assert.equal(env.service.getMultimodalQueueState().recoverQueued, true)
    env.service.multimodal.multimodalRunning = undefined
    env.service.multimodal.pump()
    await env.service.waitForMultimodalPending()
    assert.equal(env.service.getMultimodalQueueState().queued, 0)
    assert.equal(env.service.getMultimodalQueueState().recoverQueued, false)

    // Overflow persistence schedules recovery on its own while Node B is online.
    await env.vector.remove(vectorNamespace('kb1'), [vectorItemId('kb1', anchor.id)])
    env.service.multimodal.multimodalRunning = new Promise(() => {})
    for (let index = 0; index < 100; index += 1) {
      env.service.multimodal.scheduleInlineDirect('kb1', `blocked-${index}`)
    }
    env.service.multimodal.scheduleInlineDirect('kb1', parent.id)
    env.service.multimodal.multimodalRunning = undefined
    env.service.multimodal.pump()
    await env.service.waitForMultimodalPending()
    const after = await env.store.getDocument(parent.id)
    const afterMeta = JSON.parse(after.meta_json)
    assert.equal(afterMeta.multimodalEmbedPending, undefined)
    assert.equal(afterMeta.multimodalPendingChunkIds, undefined)
    const vector = env.vector.find(vectorNamespace('kb1'), vectorItemId('kb1', anchor.id))
    assert.ok(vector, 'overflow recovery re-embeds the anchor vector without a probe event')
    assert.equal(vector.payload.embedMode, 'combined_multimodal')
    assert.equal(env.service.getMultimodalQueueState().queued, 0)
    assert.equal(env.service.getMultimodalQueueState().recoverQueued, false)
  } finally {
    await env.cleanup()
  }
})

test('failed direct media transcription keeps visual guard, needsTranscribe, retry and pending recovery', async () => {
  let failVision = true
  let visionCalls = 0
  const rerankInputs = []
  const env = makeEnv({
    rerank: { enabled: true, model: 'mock-rerank' },
    callRerank: async (query, documents) => {
      rerankInputs.push(documents.map((doc) => doc.docId))
      return documents.map((doc, index) => ({ index, score: 0 }))
    },
    vision: async () => {
      visionCalls += 1
      if (failVision) throw new Error('vision service down')
      return { text: JSON.stringify({ description: 'RED described image', ocrText: '' }) }
    }
  })
  try {
    const image = await env.service.ingestImage({
      kbId: 'kb1',
      title: 'Red Meaning',
      base64: pngBase64(0),
      fileName: 'meaning.png'
    })
    const { jobId } = await env.service.startTranscribeJob({ docId: image.doc.id })
    const job = await env.service.waitJob(jobId)
    assert.ok(job)
    assert.equal(job.status, 'completed')
    assert.equal(job.result?.queued, 1)
    const failedDoc = await env.store.getDocument(image.doc.id)
    assert.equal(failedDoc.status, 'completed')
    const failedMeta = JSON.parse(failedDoc.meta_json)
    assert.equal(failedMeta.vision.status, 'failed')
    assert.ok(failedMeta.vision.error.includes('vision service down'))
    assert.equal(failedMeta.directMultimodal, true)
    assert.equal(failedMeta.embedMode, 'native_multimodal')
    const chunks = await env.store.listChunks(image.doc.id)
    assert.equal(chunks.length, 1)
    assert.ok(env.vector.find(vectorNamespace('kb1'), vectorItemId('kb1', chunks[0].id)))
    assert.equal((await env.service.listAssets('kb1')).find((asset) => asset.id === image.doc.id).needsTranscribe, true)
    assert.equal((await env.service.readDoc(image.doc.id)).needsTranscribe, true)

    rerankInputs.length = 0
    const search = await env.service.search({ kbId: 'kb1', query: 'RED', k: 5, rerank: true })
    const hit = search.hits.find((entry) => entry.docId === image.doc.id)
    assert.ok(hit)
    assert.equal(hit.matchSource, 'multimodal_vector')
    assert.equal(hit.needsTranscribe, true)
    assert.ok(rerankInputs.every((ids) => !ids.includes(image.doc.id)), 'failed direct visual keeps rerank guard')

    failVision = false
    const retryQueued = await env.service.transcribe({ docId: image.doc.id })
    assert.equal(retryQueued.queued, 1)
    await waitForValue(async () => {
      const row = await env.store.getDocument(image.doc.id)
      return row !== undefined && JSON.parse(row.meta_json).vision.status === 'done'
    })
    const describedDoc = await env.store.getDocument(image.doc.id)
    const describedMeta = JSON.parse(describedDoc.meta_json)
    assert.equal(describedMeta.directMultimodal, undefined)
    assert.equal(describedMeta.embedMode, undefined)
    const describedChunks = await env.store.listChunks(image.doc.id)
    assert.ok(describedChunks.some((chunk) => chunk.content.includes('RED described image')))
    assert.equal((await env.service.listAssets('kb1')).find((asset) => asset.id === image.doc.id).needsTranscribe, undefined)
    assert.ok(visionCalls >= 2)
  } finally {
    await env.cleanup()
  }

  // Failed transcription must not cause pending recovery to drop the direct vector work.
  const pendingEnv = makeEnv({
    vision: async () => {
      throw new Error('vision unavailable')
    }
  })
  try {
    pendingEnv.mock.state.nodeB.health = 'fail'
    const image = await pendingEnv.service.ingestImage({
      kbId: 'kb1',
      title: 'Blue Pending Fail',
      base64: pngBase64(1),
      fileName: 'pending-fail.png'
    })
    const doc = await pendingEnv.store.getDocument(image.doc.id)
    assert.equal(JSON.parse(doc.meta_json).multimodalEmbedPending, true)
    const { jobId } = await pendingEnv.service.startTranscribeJob({ docId: doc.id })
    await pendingEnv.service.waitJob(jobId)
    const failed = await pendingEnv.store.getDocument(doc.id)
    const failedMeta = JSON.parse(failed.meta_json)
    assert.equal(failedMeta.vision.status, 'failed')
    assert.equal(failedMeta.multimodalEmbedPending, true)
    assert.equal(failed.status, 'completed')
    pendingEnv.mock.state.nodeB.health = 'ok'
    assert.equal(await pendingEnv.router.probeNodeB(), true)
    await pendingEnv.service.waitForMultimodalPending()
    const recovered = await pendingEnv.store.getDocument(doc.id)
    assert.equal(JSON.parse(recovered.meta_json).multimodalEmbedPending, undefined)
    assert.equal(JSON.parse(recovered.meta_json).vision.status, 'failed')
    const chunk = (await pendingEnv.store.listChunks(doc.id))[0]
    assert.ok(pendingEnv.vector.find(vectorNamespace('kb1'), vectorItemId('kb1', chunk.id)))
  } finally {
    await pendingEnv.cleanup()
  }
})

test('tools kb_read resolves search image only after KB ACL validation', async () => {
  const env = makeEnv({
    kbs: [
      { id: 'kb1', name: 'KB1', description: '', embeddingModel: 'eg2:default', embeddingDim: DIM },
      { id: 'kb2', name: 'KB2', description: '', embeddingModel: 'eg2:default', embeddingDim: DIM }
    ]
  })
  try {
    await env.service.ingestImage({ kbId: 'kb1', title: 'Red ACL Image', base64: pngBase64(0) })
    const searchCalls = []
    const originalSearch = env.service.search.bind(env.service)
    env.service.search = async (input) => {
      searchCalls.push(input)
      return originalSearch(input)
    }
    const config = {
      knowledgeBaseId: 'kb2',
      publicKbs: [],
      mediaDir: env.dir,
      extraRoots: [],
      toolPrefix: 'kb_',
      rules: [
        {
          id: 'test-reader',
          match: { platform: 'test', userId: 'u1' },
          readableKbs: ['kb2'],
          writableKbs: [],
          manageableKbs: []
        }
      ]
    }
    const ctx = {
      get(name) {
        if (name === 'permissions') return { async levelOf() { return 1 } }
        return undefined
      }
    }
    const tools = buildKbTools({ ctx, service: env.service, config })
    const read = tools.find((tool) => tool.name === 'kb_read')
    const call = { location: { isDirect: true, platform: 'test', user: 'u1' }, actor: { user: 'u1' } }
    const missingFile = await read
      .run({ action: 'search', kb_id: 'kb1', image: 'definitely-missing-image.png' }, call)
      .then(
        () => undefined,
        (error) => error
      )
    assert.ok(missingFile)
    assert.equal(missingFile.code, 'PERMISSION_DENIED')
    assert.equal(searchCalls.length, 0)
    const blockedUrl = await read
      .run({ action: 'search', kb_id: 'kb2', image: 'http://127.0.0.1/ssrf.png' }, call)
      .then(
        () => undefined,
        (error) => error
      )
    // File/URL resolution is permitted only after ACL; kb2 is readable, so a rejected SSRF
    // URL surfaces as an argument/security error instead of a permission denial.
    assert.ok(blockedUrl)
    assert.equal(blockedUrl.code, 'INVALID_ARGUMENT')
    assert.equal(searchCalls.length, 0)
  } finally {
    await env.cleanup()
  }
})

test('getEg2Status reports node health, cached probes, pending stats, apiKeyConfigured and never leaks the key', async () => {
  const env = makeEnv()
  try {
    const first = await env.service.getEg2Status()
    assert.equal(first.nodeA.online, true)
    assert.equal(first.nodeB.online, true)
    assert.equal(first.nodeA.cooldownUntil, null)
    assert.equal(first.nodeB.cooldownUntil, null)
    assert.equal(typeof first.nodeA.latencyMs, 'number')
    assert.equal(typeof first.nodeB.latencyMs, 'number')
    assert.equal(typeof first.nodeA.checkedAt, 'number')
    assert.equal(typeof first.nodeB.checkedAt, 'number')
    assert.equal(first.apiKeyConfigured, false)
    assert.deepEqual(first.pending, { active: 0, queued: 0, pendingDocs: 0, recoverQueued: false })
    const healthCalls = () => env.mock.calls.filter((call) => call.url.endsWith('/health')).length
    const afterFirst = healthCalls()
    assert.equal(afterFirst, 2)

    const cached = await env.service.getEg2Status()
    assert.deepEqual(cached, first)
    assert.equal(healthCalls(), afterFirst)

    const forced = await env.service.getEg2Status({ forceProbe: true })
    assert.equal(forced.nodeA.online, true)
    assert.equal(healthCalls(), afterFirst + 2)

    const secret = 'super-secret-e3-key'
    await env.service.updateSettings({ eg2ApiKey: secret })
    const keyed = await env.service.getEg2Status()
    assert.equal(keyed.apiKeyConfigured, true)
    assert.equal(JSON.stringify(keyed).includes(secret), false)
    assert.equal(Object.hasOwn(keyed, 'apiKey'), false)
    const settings = await env.service.getSettings()
    assert.equal(settings.settings.eg2ApiKey, EG2_API_KEY_MASK)

    env.mock.state.nodeB.health = 'fail'
    const offline = await env.service.getEg2Status({ forceProbe: true })
    assert.equal(offline.nodeA.online, true)
    assert.equal(offline.nodeB.online, false)
    assert.equal(offline.nodeB.latencyMs, null)
    assert.equal(typeof offline.nodeB.cooldownUntil, 'number')
    assert.ok(offline.nodeB.cooldownUntil > 0)
  } finally {
    await env.cleanup()
  }
})

test('pending multimodal stats track queued work and probeEg2 recovery clears pendingDocs', async () => {
  const env = makeEnv()
  try {
    env.mock.state.nodeB.health = 'fail'
    const ingested = await env.service.ingestText({
      kbId: 'kb1',
      title: 'E3 Pending Note',
      content: '# Body\n\nBLUE pending inline image.',
      images: [{ base64: pngBase64(1), caption: 'pending' }]
    })
    await env.service.waitForMultimodalPending()

    const pending = await env.service.getEg2Status()
    assert.equal(pending.nodeB.online, false)
    assert.equal(pending.pending.active, 0)
    assert.equal(pending.pending.queued, 0)
    assert.equal(pending.pending.pendingDocs, 1)
    assert.equal(pending.pending.recoverQueued, false)

    env.service.multimodal.multimodalRunning = new Promise(() => {})
    env.service.multimodal.scheduleInlineDirect('kb1', ingested.doc.id)
    const queued = await env.service.getEg2Status()
    assert.equal(queued.pending.active, 1)
    assert.equal(queued.pending.queued, 1)
    assert.equal(queued.pending.pendingDocs, 1)
    env.service.multimodal.multimodalRunning = undefined
    env.service.multimodal.cancelForDoc(ingested.doc.id)

    env.mock.state.nodeA.health = 'fail'
    const down = await env.service.getEg2Status({ forceProbe: true })
    assert.equal(down.nodeA.online, false)
    assert.equal(down.nodeB.online, false)

    env.mock.state.nodeA.health = 'ok'
    env.mock.state.nodeB.health = 'ok'
    const healthCallsBefore = env.mock.calls.filter((call) => call.url.endsWith('/health')).length
    const probed = await env.service.probeEg2()
    assert.equal(probed.nodeA.online, true)
    assert.equal(probed.nodeB.online, true)
    assert.equal(probed.nodeB.cooldownUntil, null)
    assert.ok(env.mock.calls.filter((call) => call.url.endsWith('/health')).length >= healthCallsBefore + 2)

    await env.service.waitForMultimodalPending()
    const after = await env.service.getEg2Status()
    assert.equal(after.pending.active, 0)
    assert.equal(after.pending.queued, 0)
    assert.equal(after.pending.pendingDocs, 0)
    assert.equal(after.pending.recoverQueued, false)
    const recoveredDoc = await env.store.getDocument(ingested.doc.id)
    assert.equal(JSON.parse(recoveredDoc.meta_json).multimodalEmbedPending, undefined)
  } finally {
    await env.cleanup()
  }
})

test('listPendingMultimodalDocuments is bounded, matches only pending true and ignores malformed meta_json', async () => {
  const env = makeEnv()
  try {
    for (let index = 0; index < 12; index += 1) {
      await env.store.upsertDocument({
        id: `doc-${index}`,
        kb_id: 'kb1',
        title: `Doc ${index}`,
        file_name: 'doc.md',
        source_path: '',
        folder_path: '',
        content_sha256: '',
        storage_id: '',
        kind: 'text',
        mime: 'text/markdown',
        byte_size: 1,
        status: 'completed',
        error_message: null,
        chunk_count: 0,
        char_count: 0,
        toc_json: '[]',
        doc_date: null,
        effective_from: null,
        effective_until: null,
        parent_doc_id: null,
        anchor_chunk_index: -1,
        created_at: index,
        updated_at: index,
        meta_json: JSON.stringify({ multimodalEmbedPending: index < 7 })
      })
    }
    await env.store.upsertDocument({
      id: 'malformed-pending',
      kb_id: 'kb1',
      title: 'Malformed',
      file_name: 'bad.md',
      source_path: '',
      folder_path: '',
      content_sha256: '',
      storage_id: '',
      kind: 'text',
      mime: 'text/markdown',
      byte_size: 1,
      status: 'completed',
      error_message: null,
      chunk_count: 0,
      char_count: 0,
      toc_json: '[]',
      doc_date: null,
      effective_from: null,
      effective_until: null,
      parent_doc_id: null,
      anchor_chunk_index: -1,
      created_at: 99,
      updated_at: 99,
      meta_json: '{"multimodalEmbedPending":true, broken'
    })

    const calls = []
    const originalGet = env.db.get.bind(env.db)
    env.db.get = async (name, query, options) => {
      calls.push({ name, query, options })
      return originalGet(name, query, options)
    }

    const sample = await env.store.listPendingMultimodalDocuments(3)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].name, 'kb_documents')
    assert.equal(calls[0].options?.limit, 3)
    assert.ok(calls[0].query.meta_json.$regex instanceof RegExp)
    assert.equal(sample.length, 3)
    assert.ok(sample.every((row) => JSON.parse(row.meta_json).multimodalEmbedPending === true))

    const all = await env.store.listPendingMultimodalDocuments(5_000)
    assert.equal(all.length, 7)
    assert.equal(all.some((row) => row.id === 'malformed-pending'), false)

    const status = await env.service.getEg2Status({ forceProbe: true })
    assert.equal(status.pending.pendingDocs, 7)
  } finally {
    await env.cleanup()
  }
})

test('probeEg2 recovers pending docs after a URL change resets Node B to unknown', async () => {
  const env = makeEnv()
  try {
    env.mock.state.nodeB.health = 'fail'
    const ingested = await env.service.ingestText({
      kbId: 'kb1',
      title: 'URL Reset Pending Note',
      content: '# Body\n\nBLUE url reset inline image.',
      images: [{ base64: pngBase64(1), caption: 'url-reset' }]
    })
    await env.service.waitForMultimodalPending()
    const before = await env.service.getEg2Status({ forceProbe: true })
    assert.equal(before.nodeB.online, false)
    assert.equal(before.pending.pendingDocs, 1)

    env.mock.state.nodeB.health = 'ok'
    await env.service.updateSettings({ eg2MultimodalUrl: B2_URL })
    assert.equal(env.router.getStatus().nodeB.online, null)

    const probed = await env.service.probeEg2()
    assert.equal(probed.nodeB.online, true)
    await env.service.waitForMultimodalPending()
    const after = await env.service.getEg2Status()
    assert.equal(after.pending.pendingDocs, 0)
    const recovered = await env.store.getDocument(ingested.doc.id)
    assert.equal(JSON.parse(recovered.meta_json).multimodalEmbedPending, undefined)
  } finally {
    await env.cleanup()
  }
})

test('switching engine mode schedules pending recovery when EG2 becomes active', async () => {
  const env = makeEnv()
  try {
    env.mock.state.nodeB.health = 'fail'
    const ingested = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Direct Index Reenable Note',
      content: '# Body\n\nBLUE reenable inline image.',
      images: [{ base64: pngBase64(1), caption: 'reenable' }]
    })
    await env.service.waitForMultimodalPending()
    await env.service.updateSettings({ vectorEngineMode: 'framework' })
    env.mock.state.nodeB.health = 'ok'
    await env.service.probeEg2()
    await env.service.waitForMultimodalPending()
    const stillPending = await env.service.getEg2Status()
    assert.equal(stillPending.pending.pendingDocs, 1)
    const before = await env.store.getDocument(ingested.doc.id)
    assert.equal(JSON.parse(before.meta_json).multimodalEmbedPending, true)

    await env.service.updateSettings({ vectorEngineMode: 'eg2' })
    const reenabled = await env.service.probeEg2()
    assert.equal(reenabled.nodeB.online, true)
    await env.service.waitForMultimodalPending()
    const after = await env.service.getEg2Status()
    assert.equal(after.pending.pendingDocs, 0)
    const recovered = await env.store.getDocument(ingested.doc.id)
    assert.equal(JSON.parse(recovered.meta_json).multimodalEmbedPending, undefined)
  } finally {
    await env.cleanup()
  }
})

test('pendingDocs cache invalidates immediately after reparse and transcribe failure writes', async () => {
  const offlineEnv = makeEnv()
  try {
    offlineEnv.mock.state.nodeB.health = 'fail'
    const ingested = await offlineEnv.service.ingestText({
      kbId: 'kb1',
      title: 'Reparse Pending Note',
      content: '# Body\n\nBLUE reparse inline image.',
      images: [{ base64: pngBase64(1), caption: 'reparse' }]
    })
    await offlineEnv.service.waitForMultimodalPending()
    const before = await offlineEnv.service.getEg2Status({ forceProbe: true })
    assert.equal(before.pending.pendingDocs, 1)
    offlineEnv.mock.state.nodeB.health = 'ok'
    offlineEnv.router.nodeB = { online: true, checkedAt: Date.now(), latencyMs: 0, cooldownUntil: null }
    await offlineEnv.service.reparseDoc(ingested.doc.id)
    await offlineEnv.service.waitForMultimodalPending()
    const after = await offlineEnv.service.getEg2Status()
    assert.equal(after.pending.pendingDocs, 0)
  } finally {
    await offlineEnv.cleanup()
  }

  const transcribeEnv = makeEnv({
    vision: async () => {
      throw new Error('vision service down')
    }
  })
  try {
    transcribeEnv.mock.state.nodeB.health = 'fail'
    const first = await transcribeEnv.service.ingestImage({
      kbId: 'kb1',
      title: 'Failure One',
      base64: pngBase64(2),
      fileName: 'failure-one.png'
    })
    const second = await transcribeEnv.service.ingestImage({
      kbId: 'kb1',
      title: 'Failure Two',
      base64: pngBase64(3),
      fileName: 'failure-two.png'
    })
    await transcribeEnv.service.waitForMultimodalPending()
    const cached = await transcribeEnv.service.getEg2Status({ forceProbe: true })
    assert.equal(cached.pending.pendingDocs, 2)

    const firstDoc = await transcribeEnv.store.getDocument(first.doc.id)
    const meta = JSON.parse(firstDoc.meta_json)
    delete meta.multimodalEmbedPending
    await transcribeEnv.store.updateDocument(first.doc.id, { meta_json: JSON.stringify(meta) })

    const { jobId } = await transcribeEnv.service.startTranscribeJob({ docId: first.doc.id })
    const job = await transcribeEnv.service.waitJob(jobId)
    assert.ok(job)
    const failed = await transcribeEnv.store.getDocument(first.doc.id)
    assert.equal(JSON.parse(failed.meta_json).vision.status, 'failed')
    assert.equal(JSON.parse(failed.meta_json).multimodalEmbedPending, undefined)

    const after = await transcribeEnv.service.getEg2Status()
    assert.equal(after.pending.pendingDocs, 1)
    const remaining = await transcribeEnv.store.getDocument(second.doc.id)
    assert.equal(JSON.parse(remaining.meta_json).multimodalEmbedPending, true)
  } finally {
    await transcribeEnv.cleanup()
  }
})

test('tools kb_read image search, needsTranscribe hints and offline multimodal pass-through', async () => {
  const env = makeEnv({
    fallback: false
  })
  try {
    const image = await env.service.ingestImage({
      kbId: 'kb1',
      title: 'Red Tool Image',
      base64: pngBase64(0),
      fileName: 'tool.png'
    })
    const audio = await env.service.ingestAudio({
      kbId: 'kb1',
      title: 'Audio Tool Doc',
      base64: Buffer.from(makeWav(4)).toString('base64'),
      fileName: 'tool.wav'
    })
    const searchCalls = []
    const originalSearch = env.service.search.bind(env.service)
    env.service.search = async (input) => {
      searchCalls.push(input)
      return originalSearch(input)
    }
    const originalMulti = env.service.searchMulti.bind(env.service)
    env.service.searchMulti = async (kbIds, input) => {
      searchCalls.push({ kbIds, input })
      return originalMulti(kbIds, input)
    }
    const mediaDir = join(env.dir, 'media')
    const pngPath = join(mediaDir, 'query.png')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(mediaDir, { recursive: true })
    writeFileSync(pngPath, tinyPNG(0))
    const config = {
      knowledgeBaseId: 'kb1',
      publicKbs: [],
      mediaDir,
      extraRoots: [],
      toolPrefix: 'kb_',
      rules: [
        {
          id: 'test-reader',
          match: { platform: 'test', userId: 'u1' },
          readableKbs: ['*'],
          writableKbs: [],
          manageableKbs: []
        }
      ]
    }
    const ctx = {
      get(name) {
        if (name === 'permissions') {
          return {
            async levelOf() {
              return 1
            }
          }
        }
        return undefined
      }
    }
    const tools = buildKbTools({ ctx, service: env.service, config })
    const read = tools.find((tool) => tool.name === 'kb_read')
    assert.ok(read !== undefined)
    const call = {
      location: { isDirect: true, platform: 'test', user: 'u1' },
      actor: { user: 'u1' }
    }
    await assert.rejects(read.run({ action: 'search' }, call), (error) => error instanceof InvalidArgumentError)

    const base64Result = await read.run({ action: 'search', kb_id: 'kb1', image: pngBase64(0) }, call)
    assert.equal(searchCalls.length, 1)
    assert.equal(searchCalls[0].query, undefined)
    assert.ok(searchCalls[0].queryImage.bytes instanceof Uint8Array)
    assert.equal(searchCalls[0].queryImage.mime, 'image/png')
    const imageHit = base64Result.hits.find((hit) => hit.docId === image.doc.id)
    assert.ok(imageHit)
    assert.equal(imageHit.needsTranscribe, true)
    assert.equal(imageHit.matchSource, 'multimodal_vector')
    assert.ok(base64Result.transcribe_hint.includes("kb_manage(action='transcribe')"))

    const pathResult = await read.run({ action: 'search', kb_id: 'kb1', image: 'query.png' }, call)
    assert.equal(searchCalls.length, 2)
    assert.equal(searchCalls[1].queryImage.mime, 'image/png')
    assert.ok(pathResult.hits.length > 0)

    const crossResult = await read.run({ action: 'search', image: pngBase64(0) }, call)
    assert.equal(searchCalls.length, 3)
    assert.ok(Array.isArray(searchCalls[2].kbIds))
    assert.ok(crossResult.hits.length > 0)

    const readAudio = await read.run({ action: 'read', doc_id: audio.doc.id }, call)
    assert.equal(readAudio.needsTranscribe, true)
    assert.ok(readAudio.transcribe_hint.includes("kb_manage(action='transcribe')"))
    const readImage = await read.run({ action: 'read', doc_id: image.doc.id, include_assets: true }, call)
    assert.equal(readImage.needsTranscribe, true)
    assert.equal(readImage.assets[0].needsTranscribe, true)
    assert.ok(readImage.transcribe_hint)

    const assets = await read.run({ action: 'assets', kb_id: 'kb1' }, call)
    const imageAsset = assets.assets.find((asset) => asset.id === image.doc.id)
    assert.ok(imageAsset)
    assert.equal(imageAsset.needsTranscribe, true)
    assert.ok(assets.transcribe_hint)

    // Offline no-fallback multimodal result passes through with the clear offline code.
    env.mock.state.nodeB.health = 'fail'
    const offline = await read.run({ action: 'search', kb_id: 'kb1', image: pngBase64(0) }, call)
    assert.equal(offline.hits.length, 0)
    assert.equal(offline.multimodal?.code, 'multimodal_query_node_offline')
  } finally {
    await env.cleanup()
  }
})
