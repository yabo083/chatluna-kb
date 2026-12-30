import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EG2_API_KEY_MASK, Eg2EmbedRouter } from '../src/runtime/embed-router.ts'
import { KbService, vectorItemId, vectorNamespace } from '../src/service.ts'
import { KbStore } from '../src/runtime/store.ts'
import { KB_SETTINGS_DEFAULTS } from '../src/types.ts'
import { InvalidArgumentError } from '../src/infra/policy/acl.ts'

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
  ],
  [
    '@chatluna/ui-client/client',
    `
      export class ApiError extends Error {}
      export async function authFetch() { return new Response() }
      export const capturedClientRequests = []
      export async function request(path, init) {
        capturedClientRequests.push({ path, init })
        return { ok: true }
      }
    `
  ]
])
for (const [specifier, source] of STUBS) {
  STUBS.set(specifier, `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
}
registerHooks({
  resolve(specifier, context, nextResolve) {
    const url = STUBS.get(specifier)
    if (url !== undefined) return { url, shortCircuit: true }
    return nextResolve(specifier, context)
  }
})
const { createFrameworkEmbedController } = await import('../src/index.ts')
const { testEg2Connection } = await import('../client/api.ts')
const { capturedClientRequests } = await import('@chatluna/ui-client/client')

const DIM = 768
const A_URL = 'http://node-a.test'
const B_URL = 'http://node-b.test'
const SINGLE_URL = 'http://single.test'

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

  async remove(name, query = {}) {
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
    const map = this.ns(ns)
    for (const id of ids) map.delete(id)
  }

  async clear(ns) {
    this.namespaces.delete(ns)
  }
}

function basisVector(index, dim = DIM) {
  const vector = new Array(dim).fill(0)
  vector[index % dim] = 1
  return vector
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

function abortError() {
  return new DOMException('The operation was aborted', 'AbortError')
}

function createEg2FetchMock() {
  const calls = []
  const nodes = new Map()
  function node(url) {
    let entry = nodes.get(url)
    if (entry === undefined) {
      entry = { health: 'ok', embed: 'ok' }
      nodes.set(url, entry)
    }
    return entry
  }
  async function fetchImpl(input, init = {}) {
    const url = String(input)
    const method = (init.method ?? 'GET').toUpperCase()
    const headers = {}
    if (init.headers && typeof init.headers === 'object') {
      for (const [key, value] of Object.entries(init.headers)) headers[key.toLowerCase()] = String(value)
    }
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    calls.push({ url, method, headers, body })
    const isHealth = url.endsWith('/health')
    if (!isHealth && !url.endsWith('/v1/embeddings')) throw new Error(`unexpected request URL: ${url}`)
    const base = url.slice(0, isHealth ? -'/health'.length : -'/v1/embeddings'.length)
    const server = node(base)
    if (isHealth) {
      if (server.health === 'fail') throw new Error('connect ECONNREFUSED')
      if (server.health === 'hang') {
        return await new Promise((_, reject) => {
          const onAbort = () => reject(abortError())
          if (init.signal?.aborted === true) onAbort()
          else init.signal?.addEventListener('abort', onAbort, { once: true })
        })
      }
      if (server.health === 'http500') return jsonResponse({ error: 'down' }, 500)
      return jsonResponse({ status: 'ok' })
    }
    if (server.embed === 'auth') return jsonResponse({ error: 'unauthorized' }, 401)
    if (server.embed === 'fail') throw new Error('socket hang up')
    if (server.embed === 'badjson') return new Response('not json', { status: 200 })
    const inputs = Array.isArray(body?.input) ? body.input : []
    const hasMultimodalInput = inputs.some(
      (item) => item !== null && typeof item === 'object' && ('image' in item || 'audio' in item)
    )
    if (hasMultimodalInput) {
      if (server.multimodal === 'http400') return jsonResponse({ error: 'invalid input type' }, 400)
      if (server.multimodal === 'http500') return jsonResponse({ error: 'multimodal unsupported' }, 500)
      if (server.multimodal === 'auth') return jsonResponse({ error: 'unauthorized' }, 401)
      if (server.multimodal === 'badjson') return new Response('not json', { status: 200 })
      if (server.multimodal === 'zero') {
        return jsonResponse({ data: [{ index: 0, embedding: new Array(DIM).fill(0) }] })
      }
      if (server.multimodal === 'nan') {
        const bad = new Array(DIM).fill(0)
        bad[0] = 'NaN'
        return jsonResponse({ data: [{ index: 0, embedding: bad }] })
      }
      if (typeof server.multimodal === 'number') {
        return jsonResponse({
          data: inputs.map((_, index) => ({ index, embedding: basisVector(index, server.multimodal) }))
        })
      }
    }
    if (typeof server.embed === 'number') {
      return jsonResponse({
        data: inputs.map((_, index) => ({ index, embedding: basisVector(index, server.embed) }))
      })
    }
    return jsonResponse({
      data: inputs.map((_, index) => ({ index, embedding: basisVector(index) }))
    })
  }
  return { calls, nodes, node, fetchImpl }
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
  const dataBytes = frames * 2
  const out = new Uint8Array(44 + dataBytes)
  const ascii = (offset, text) => {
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
  ascii(0, 'RIFF')
  u32(4, 36 + dataBytes)
  ascii(8, 'WAVE')
  ascii(12, 'fmt ')
  u32(16, 16)
  u16(20, 1)
  u16(22, 1)
  u32(24, sampleRate)
  u32(28, sampleRate * 2)
  u16(32, 2)
  u16(34, 16)
  ascii(36, 'data')
  u32(40, dataBytes)
  return out
}

function concatBytes(parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(total)
  let cursor = 0
  for (const part of parts) {
    out.set(part, cursor)
    cursor += part.length
  }
  return out
}

function makePdf(objects) {
  const encoder = new TextEncoder()
  const parts = [encoder.encode('%PDF-1.4\n')]
  const offsets = [0]
  let length = parts[0].length
  for (let index = 0; index < objects.length; index += 1) {
    offsets.push(length)
    const body = encoder.encode(objects[index])
    const head = encoder.encode(`${index + 1} 0 obj\n`)
    const tail = encoder.encode('\nendobj\n')
    parts.push(head, body, tail)
    length += head.length + body.length + tail.length
  }
  const xrefStart = length
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let index = 1; index <= objects.length; index += 1) {
    xref += `${String(offsets[index]).padStart(10, '0')} 00000 n \n`
  }
  xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`
  parts.push(encoder.encode(xref))
  return concatBytes(parts)
}

function scannedPdfBytes() {
  const content = 'q 100 0 0 100 10 10 cm /Im1 Do Q'
  return makePdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 1 >>\nstream\n\u0000\nendstream',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`
  ])
}

async function insertPendingDoc(env, options) {
  const blob = await env.store.writeBlob(options.bytes, options.ext)
  await env.store.upsertDocument({
    id: options.id,
    kb_id: 'kb1',
    title: options.title ?? options.id,
    file_name: options.fileName ?? `${options.id}.${options.ext}`,
    source_path: '',
    folder_path: '',
    content_sha256: blob.sha256,
    storage_id: blob.storageId,
    kind: options.kind,
    parent_doc_id: null,
    anchor_chunk_index: -1,
    mime: options.mime,
    byte_size: blob.byteSize,
    width: null,
    height: null,
    status: 'pending_transcribe',
    error_message: null,
    chunk_count: 0,
    char_count: 0,
    toc_json: '[]',
    meta_json: JSON.stringify(options.meta ?? {}),
    doc_date: null,
    effective_from: null,
    effective_until: null,
    created_at: 1,
    updated_at: 1
  })
  return blob
}

function makeEnv(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-eg2-settings-'))
  const db = options.db ?? new MemoryDb()
  let idSeq = 0
  const store = new KbStore({
    db,
    blobsDir: join(dir, 'blobs'),
    newId: options.newId ?? (() => `id-${++idSeq}`)
  })
  const vector = options.vector ?? new FakeVectorStore()
  const embedCalls = []
  const embed = options.embed ?? (async (texts, model) => {
    embedCalls.push({ texts: [...texts], model })
    return texts.map(() => [1, 0, 0])
  })
  const service = new KbService({
    store,
    vector,
    kbs: options.kbs ?? [{ id: 'kb1', name: 'KB1', description: '' }],
    defaultKbId: 'kb1',
    embeddingModel: options.embeddingModel ?? 'test:embed',
    embeddingDim: options.embeddingDim ?? 3,
    embed,
    ...(options.settings === undefined ? {} : { settings: options.settings }),
    ...(options.frameworkEmbed === undefined ? {} : { frameworkEmbed: options.frameworkEmbed }),
    ...(options.eg2Router === undefined ? {} : { eg2Router: options.eg2Router }),
    ...(options.vision === undefined ? {} : { vision: options.vision }),
    ...(options.listen === undefined ? {} : { listen: options.listen }),
    ...(options.now === undefined ? {} : { now: options.now })
  })
  return {
    dir,
    db,
    store,
    vector,
    service,
    embedCalls,
    async cleanup() {
      await service.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

async function waitFor(check, timeoutMs = 3000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`waitFor timed out: ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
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

test('settings defaults, enum validation, persistence and legacy sync', async () => {
  const env = makeEnv()
  try {
    const initial = await env.service.getSettings()
    assert.deepEqual(initial.settings, KB_SETTINGS_DEFAULTS)
    assert.equal(initial.settings.vectorEngineMode, 'framework')
    assert.equal(initial.settings.eg2Topology, 'single')
    assert.equal(initial.settings.eg2IngestStrategy, 'vector_first')
    assert.equal(initial.settings.eg2Enabled, false)
    assert.equal(initial.settings.eg2DirectMultimodalIndex, false)

    for (const bad of [
      { vectorEngineMode: 'auto' },
      { vectorEngineMode: 1 },
      { eg2Topology: 'triple' },
      { eg2IngestStrategy: 'transcribe_only' },
      { eg2Enabled: 'yes' },
      { eg2DirectMultimodalIndex: 'no' },
      { eg2TextUrl: 'ftp://example.com' },
      { eg2MultimodalUrl: 'not-a-url' }
    ]) {
      await assert.rejects(env.service.updateSettings(bad), (error) => error instanceof InvalidArgumentError)
    }

    const updated = await env.service.updateSettings({
      vectorEngineMode: 'eg2',
      eg2Topology: 'single',
      eg2IngestStrategy: 'transcribe_both',
      eg2TextUrl: 'http://single.test',
      eg2ApiKey: '  secret-new-key  '
    })
    assert.equal(updated.settings.vectorEngineMode, 'eg2')
    assert.equal(updated.settings.eg2Topology, 'single')
    assert.equal(updated.settings.eg2IngestStrategy, 'transcribe_both')
    assert.equal(updated.settings.eg2Enabled, true)
    assert.equal(updated.settings.eg2DirectMultimodalIndex, true)
    assert.equal(updated.settings.eg2ApiKey, EG2_API_KEY_MASK)
    assert.equal(JSON.stringify(updated).includes('secret-new-key'), false)
    const rows = new Map(env.db.rows('kb_settings').map((row) => [row.key, JSON.parse(row.value_json)]))
    assert.equal(rows.get('vectorEngineMode'), 'eg2')
    assert.equal(rows.get('eg2Topology'), 'single')
    assert.equal(rows.get('eg2IngestStrategy'), 'transcribe_both')
    assert.equal(rows.get('eg2Enabled'), true)
    assert.equal(rows.get('eg2DirectMultimodalIndex'), true)
    assert.equal(rows.get('eg2ApiKey'), 'secret-new-key')

    const fresh = makeEnv({ db: env.db })
    try {
      const view = await fresh.service.getSettings()
      assert.equal(view.settings.vectorEngineMode, 'eg2')
      assert.equal(view.settings.eg2Topology, 'single')
      assert.equal(view.settings.eg2IngestStrategy, 'transcribe_both')
      assert.equal(view.settings.eg2Enabled, true)
      assert.equal(view.settings.eg2DirectMultimodalIndex, true)
    } finally {
      await fresh.cleanup()
    }
  } finally {
    await env.cleanup()
  }

  const legacyEnv = makeEnv()
  try {
    const legacyUpdated = await legacyEnv.service.updateSettings({
      eg2Enabled: true,
      eg2TextUrl: 'http://legacy-a.test',
      eg2MultimodalUrl: 'http://legacy-b.test',
      eg2DirectMultimodalIndex: true
    })
    assert.equal(legacyUpdated.settings.vectorEngineMode, 'eg2')
    assert.equal(legacyUpdated.settings.eg2Topology, 'dual')
    assert.equal(legacyUpdated.settings.eg2IngestStrategy, 'vector_first')
    assert.equal(legacyUpdated.settings.eg2Enabled, true)
    assert.equal(legacyUpdated.settings.eg2DirectMultimodalIndex, true)
    assert.equal(legacyEnv.service.getEngineView().vectorEngineMode, 'eg2')
    assert.equal(legacyEnv.service.getEngineView().eg2Topology, 'dual')

    const strategyOnly = await legacyEnv.service.updateSettings({ eg2DirectMultimodalIndex: false })
    assert.equal(strategyOnly.settings.eg2IngestStrategy, 'transcribe_both')
    assert.equal(strategyOnly.settings.vectorEngineMode, 'eg2')
    assert.equal(strategyOnly.settings.eg2DirectMultimodalIndex, true)
    assert.equal(strategyOnly.settings.eg2Enabled, true)

    const disabled = await legacyEnv.service.updateSettings({ eg2Enabled: false })
    assert.equal(disabled.settings.vectorEngineMode, 'framework')
    assert.equal(disabled.settings.eg2Enabled, false)
    assert.equal(disabled.settings.eg2DirectMultimodalIndex, false)
  } finally {
    await legacyEnv.cleanup()
  }

  const newModeEnv = makeEnv()
  try {
    const singleDefault = await newModeEnv.service.updateSettings({ vectorEngineMode: 'eg2' })
    assert.equal(singleDefault.settings.eg2Topology, 'single')
    assert.equal(singleDefault.settings.eg2Enabled, true)
    assert.equal(singleDefault.settings.eg2DirectMultimodalIndex, true)
  } finally {
    await newModeEnv.cleanup()
  }
})

test('legacy stored settings rows decode with production-compatible inference', async () => {
  async function decodeRows(rows) {
    const db = new MemoryDb()
    await db.upsert('kb_settings', rows.map(([key, value], index) => ({
      key,
      value_json: JSON.stringify(value),
      updated_at: index + 1
    })))
    const env = makeEnv({ db })
    try {
      return await env.service.getSettings()
    } finally {
      await env.cleanup()
    }
  }

  const production = await decodeRows([
    ['eg2Enabled', true],
    ['eg2TextUrl', 'http://legacy-a.test'],
    ['eg2MultimodalUrl', 'http://legacy-b.test'],
    ['eg2DirectMultimodalIndex', true],
    ['eg2FallbackTranscribeOnOffline', true]
  ])
  assert.equal(production.settings.vectorEngineMode, 'eg2')
  assert.equal(production.settings.eg2Topology, 'dual')
  assert.equal(production.settings.eg2IngestStrategy, 'vector_first')
  assert.equal(production.settings.eg2Enabled, true)
  assert.equal(production.settings.eg2DirectMultimodalIndex, true)
  assert.equal(production.settings.eg2TextUrl, 'http://legacy-a.test')
  assert.equal(production.settings.eg2MultimodalUrl, 'http://legacy-b.test')

  const transcribeLegacy = await decodeRows([
    ['eg2Enabled', true],
    ['eg2DirectMultimodalIndex', false]
  ])
  assert.equal(transcribeLegacy.settings.vectorEngineMode, 'eg2')
  assert.equal(transcribeLegacy.settings.eg2Topology, 'dual')
  assert.equal(transcribeLegacy.settings.eg2IngestStrategy, 'transcribe_both')
  assert.equal(transcribeLegacy.settings.eg2DirectMultimodalIndex, true)

  const disabledLegacy = await decodeRows([
    ['eg2Enabled', false],
    ['eg2DirectMultimodalIndex', true]
  ])
  assert.equal(disabledLegacy.settings.vectorEngineMode, 'framework')
  assert.equal(disabledLegacy.settings.eg2Topology, 'single')
  assert.equal(disabledLegacy.settings.eg2IngestStrategy, 'vector_first')
  assert.equal(disabledLegacy.settings.eg2Enabled, false)
  assert.equal(disabledLegacy.settings.eg2DirectMultimodalIndex, false)

  const partialNew = await decodeRows([
    ['vectorEngineMode', 'eg2'],
    ['eg2Enabled', true],
    ['eg2DirectMultimodalIndex', true]
  ])
  assert.equal(partialNew.settings.vectorEngineMode, 'eg2')
  assert.equal(partialNew.settings.eg2Topology, 'single')
  assert.equal(partialNew.settings.eg2IngestStrategy, 'vector_first')
})

test('engine view, KB default model and compatibility reflect the active engine', async () => {
  let frameworkModel = 'xfyun:embed'
  const controller = {
    isAvailable: () => true,
    readEmbedModel: () => frameworkModel,
    syncFrameworkEmbed: async () => ({ providerId: 'p', modelAddress: 'm', previousEmbedModel: null })
  }
  const frameworkEnv = makeEnv({
    frameworkEmbed: controller,
    kbs: [
      { id: 'kb1', name: 'KB1', description: '', embeddingDim: 3 },
      { id: 'kb2', name: 'KB2', description: '', embeddingModel: 'eg2:default', embeddingDim: 3 },
      { id: 'kb3', name: 'KB3', description: '', embeddingModel: 'eg2-local:embeddinggemma-2', embeddingDim: 3 },
      { id: 'kb4', name: 'KB4', description: '', embeddingModel: 'test:embed', embeddingDim: 3 },
      { id: 'kb5', name: 'KB5', description: '', embeddingModel: 'eg2-local:embeddinggemma-2', embeddingDim: 4 }
    ]
  })
  try {
    const view = frameworkEnv.service.getEngineView()
    assert.equal(view.vectorEngineMode, 'framework')
    assert.equal(view.activeEngine, 'framework')
    assert.equal(view.activeEmbeddingModel, 'xfyun:embed')
    assert.equal(view.activeEmbeddingDim, 3)
    assert.equal(view.frameworkEmbedModel, 'xfyun:embed')
    assert.equal(view.frameworkEmbedAligned, false)
    assert.equal(view.defaultKbEmbeddingModel, 'xfyun:embed')
    assert.equal(view.embeddingModel, 'test:embed')
    assert.equal(view.eg2Topology, 'single')
    assert.equal(view.eg2IngestStrategy, 'vector_first')

    frameworkModel = 'eg2-local:embeddinggemma-2'
    const alignedView = frameworkEnv.service.getEngineView()
    assert.equal(alignedView.frameworkEmbedModel, 'eg2-local:embeddinggemma-2')
    assert.equal(alignedView.frameworkEmbedAligned, true)
    assert.equal(alignedView.activeEmbeddingModel, 'eg2-local:embeddinggemma-2')

    const overview = await frameworkEnv.service.getOverview()
    const byId = new Map(overview.kbs.map((kb) => [kb.kbId, kb]))
    assert.equal(byId.get('kb1').embeddingModel, 'eg2-local:embeddinggemma-2')
    assert.equal(byId.get('kb1').embeddingCompatibleWithActiveEngine, true)
    assert.equal(byId.get('kb1').expectedEmbeddingModel, 'eg2-local:embeddinggemma-2')
    assert.equal(byId.get('kb2').embeddingCompatibleWithActiveEngine, true, 'both EG2 family')
    assert.equal(byId.get('kb3').embeddingCompatibleWithActiveEngine, true)
    assert.equal(byId.get('kb4').embeddingCompatibleWithActiveEngine, false)
    assert.equal(byId.get('kb5').embeddingCompatibleWithActiveEngine, false, 'dimension mismatch')

    const created = await frameworkEnv.service.createKb({ name: 'Fresh' })
    assert.equal(created.embeddingModel, 'eg2-local:embeddinggemma-2')
    assert.equal(created.embeddingDim, 3)
    const updated = await frameworkEnv.service.updateKb(created.id, { embeddingModel: '' })
    assert.equal(updated.embeddingModel, 'eg2-local:embeddinggemma-2')

    frameworkModel = null
    const unset = frameworkEnv.service.getEngineView()
    assert.equal(unset.frameworkEmbedModel, null)
    assert.equal(unset.frameworkEmbedAligned, false)
    assert.equal(unset.activeEmbeddingModel, 'test:embed')
  } finally {
    await frameworkEnv.cleanup()
  }

  frameworkModel = 'eg2-local:embeddinggemma-2'
  const eg2Env = makeEnv({
    frameworkEmbed: controller,
    settings: {
      vectorEngineMode: 'eg2',
      eg2Topology: 'single',
      eg2IngestStrategy: 'transcribe_both'
    },
    kbs: [
      { id: 'eg2a', name: 'A', description: '', embeddingModel: 'eg2:default', embeddingDim: 768 },
      { id: 'eg2b', name: 'B', description: '', embeddingModel: 'eg2-local:embeddinggemma-2', embeddingDim: 768 },
      { id: 'old', name: 'Old', description: '', embeddingModel: 'test:embed', embeddingDim: 768 },
      { id: 'bad-dims', name: 'Dims', description: '', embeddingModel: 'eg2:default', embeddingDim: 3 }
    ],
    defaultKbId: 'eg2a'
  })
  try {
    const view = eg2Env.service.getEngineView()
    assert.equal(view.vectorEngineMode, 'eg2')
    assert.equal(view.activeEngine, 'eg2')
    assert.equal(view.activeEmbeddingModel, 'eg2:default')
    assert.equal(view.activeEmbeddingDim, 768)
    assert.equal(view.frameworkEmbedModel, 'eg2-local:embeddinggemma-2')
    assert.equal(view.frameworkEmbedAligned, true)
    assert.equal(view.defaultKbEmbeddingModel, 'eg2:default')
    assert.equal(view.eg2Topology, 'single')
    assert.equal(view.eg2IngestStrategy, 'transcribe_both')

    const statsA = await eg2Env.service.getKbStats('eg2a')
    assert.equal(statsA.embeddingCompatibleWithActiveEngine, true)
    assert.equal(statsA.expectedEmbeddingModel, 'eg2:default')
    assert.equal((await eg2Env.service.getKbStats('eg2b')).embeddingCompatibleWithActiveEngine, true)
    assert.equal((await eg2Env.service.getKbStats('old')).embeddingCompatibleWithActiveEngine, false)
    assert.equal((await eg2Env.service.getKbStats('bad-dims')).embeddingCompatibleWithActiveEngine, false)

    const created = await eg2Env.service.createKb({ name: 'Eg2 Fresh' })
    assert.equal(created.embeddingModel, 'eg2:default')
    assert.equal(created.embeddingDim, 768)
    const updated = await eg2Env.service.updateKb(created.id, { embeddingModel: '  ' })
    assert.equal(updated.embeddingModel, 'eg2:default')
  } finally {
    await eg2Env.cleanup()
  }

  const plainFramework = makeEnv({
    kbs: [
      { id: 'same', name: 'Same', description: '', embeddingModel: 'test:embed', embeddingDim: 3 },
      { id: 'eg2', name: 'Eg2', description: '', embeddingModel: 'eg2:default', embeddingDim: 3 }
    ]
  })
  try {
    assert.equal((await plainFramework.service.getKbStats('same')).embeddingCompatibleWithActiveEngine, true)
    assert.equal((await plainFramework.service.getKbStats('same')).expectedEmbeddingModel, 'test:embed')
    assert.equal((await plainFramework.service.getKbStats('eg2')).embeddingCompatibleWithActiveEngine, false)
  } finally {
    await plainFramework.cleanup()
  }
})

test('framework mode uses host @embed, avoids EG2 direct vectors and falls back media queries to vision/listen', async () => {
  let visionCalls = 0
  const env = makeEnv({
    settings: { vectorDocsThreshold: 0, vectorCharsThreshold: 0, visionAutoOnUpload: false },
    kbs: [{ id: 'kb1', name: 'KB1', description: '', embeddingModel: 'eg2:default', embeddingDim: 3 }],
    vision: async () => {
      visionCalls += 1
      return { text: JSON.stringify({ description: 'RED target image', ocrText: '' }) }
    }
  })
  try {
    await env.service.ingestText({
      id: 'text-doc',
      kbId: 'kb1',
      title: 'Text Doc',
      content: '# Text\n\nRED target content.'
    })
    await waitFor(async () => {
      const doc = await env.store.getDocument('text-doc')
      return doc !== undefined && JSON.parse(doc.meta_json).vectorIndexed === true
    }, 3000, 'framework vector ready')
    assert.ok(env.embedCalls.length > 0)
    assert.ok(env.embedCalls.every((call) => call.model === 'eg2:default'))

    env.embedCalls.length = 0
    const textSearch = await env.service.search({ kbId: 'kb1', query: 'RED', k: 5 })
    assert.ok(textSearch.hits.some((hit) => hit.docId === 'text-doc'))
    assert.ok(env.embedCalls.some((call) => call.model === 'eg2:default'))

    env.embedCalls.length = 0
    const imageSearch = await env.service.search({
      kbId: 'kb1',
      queryImage: { bytes: tinyPNG(0), mime: 'image/png' },
      k: 5
    })
    assert.equal(imageSearch.multimodal?.mode, 'text_fallback')
    assert.ok(imageSearch.hits.some((hit) => hit.docId === 'text-doc'))
    assert.equal(visionCalls, 1)
    assert.ok(env.embedCalls.length > 0)

    const image = await env.service.ingestImage({
      kbId: 'kb1',
      title: 'No Direct',
      base64: pngBase64(1),
      fileName: 'no-direct.png'
    })
    assert.equal(image.doc.status, 'pending_transcribe')
    const meta = JSON.parse((await env.store.getDocument(image.doc.id)).meta_json)
    assert.equal(meta.directMultimodal, undefined)
    assert.equal(env.vector.items(vectorNamespace('kb1')).some((item) => item.payload.docKind === 'image'), false)
  } finally {
    await env.cleanup()
  }

  const noVision = makeEnv({
    kbs: [{ id: 'kb1', name: 'KB1', description: '', embeddingModel: 'eg2:default', embeddingDim: 3 }]
  })
  try {
    const unsupported = await noVision.service.search({
      kbId: 'kb1',
      queryImage: { bytes: tinyPNG(0), mime: 'image/png' },
      k: 5
    })
    assert.equal(unsupported.hits.length, 0)
    assert.equal(unsupported.multimodal?.code, 'multimodal_query_unsupported')
  } finally {
    await noVision.cleanup()
  }
})

test('EG2 mode embeds every KB through the router (no host fallback) and single topology uses one node', async () => {
  const mock = createEg2FetchMock()
  const originalFetch = globalThis.fetch
  globalThis.fetch = mock.fetchImpl
  const env = makeEnv({
    settings: {
      vectorAutoEnabled: true,
      vectorDocsThreshold: 0,
      vectorCharsThreshold: 0,
      vectorEngineMode: 'eg2',
      eg2Topology: 'single',
      eg2TextUrl: SINGLE_URL,
      eg2ApiKey: 'single-secret',
      eg2FallbackTranscribeOnOffline: true
    },
    kbs: [{ id: 'kb1', name: 'KB1', description: '', embeddingModel: 'legacy:embed', embeddingDim: 768 }],
    embed: async () => {
      throw new Error('host embed must not be called in eg2 mode')
    }
  })
  try {
    const status = await env.service.getEg2Status({ forceProbe: true })
    assert.equal(status.nodeA.online, true)
    assert.equal(status.nodeB.online, true)
    assert.equal(status.nodeA.checkedAt, status.nodeB.checkedAt)
    assert.equal(status.nodeA.latencyMs, status.nodeB.latencyMs)
    assert.equal(status.nodeA.cooldownUntil, null)
    assert.equal(status.apiKeyConfigured, true)

    mock.calls.length = 0
    const queryEmbedding = await env.service.rt.embedTexts(['hello query'], 'kb1', { role: 'query' })
    const docEmbeddings = await env.service.rt.embedTexts(['hello doc'], 'kb1', { role: 'document', title: 'T' })
    const mediaEmbeddings = await env.service.getEmbedMultimodal()([{ image: { bytes: tinyPNG(0), mime: 'image/png' } }])
    assert.equal(queryEmbedding.length, 1)
    assert.equal(docEmbeddings[0].length, 768)
    assert.equal(mediaEmbeddings[0].length, 768)
    const embeds = mock.calls.filter((call) => call.url.endsWith('/v1/embeddings'))
    assert.equal(embeds.length, 3)
    for (const call of embeds) {
      assert.equal(call.url, `${SINGLE_URL}/v1/embeddings`)
      assert.equal(call.headers.authorization, 'Bearer single-secret')
      assert.equal(Object.hasOwn(call.body, 'model'), false)
    }
    assert.deepEqual(embeds[0].body, { input: ['task: search result | query: hello query'] })
    assert.deepEqual(embeds[1].body, { input: ['title: T | text: hello doc'] })
    assert.equal(typeof embeds[2].body.input[0], 'object')
    assert.ok(embeds[2].body.input[0].image.startsWith('data:image/png;base64,'))
    assert.equal(mock.calls.some((call) => call.url.startsWith(A_URL) || call.url.startsWith(B_URL)), false)

    const doc = await env.service.ingestText({
      id: 'eg2-doc',
      kbId: 'kb1',
      title: 'Doc',
      content: '# Doc\n\nalpha content for vectors'
    })
    assert.equal(doc.doc.status, 'completed')
    await waitFor(async () => {
      const row = await env.store.getDocument('eg2-doc')
      return row !== undefined && JSON.parse(row.meta_json).vectorIndexed === true
    }, 3000, 'eg2 text vector ready')
    assert.ok(env.vector.find(vectorNamespace('kb1'), `kb:kb1:${(await env.store.listChunks('eg2-doc'))[0].id}`) !== undefined)

    const image = await env.service.ingestImage({
      kbId: 'kb1',
      title: 'Single Image',
      base64: pngBase64(2),
      fileName: 'single.png'
    })
    assert.equal(image.doc.status, 'completed')
    const imageMeta = JSON.parse((await env.store.getDocument(image.doc.id)).meta_json)
    assert.equal(imageMeta.directMultimodal, true)
    assert.equal(imageMeta.vision.status, 'untranscribed')
    const imageChunks = await env.store.listChunks(image.doc.id)
    assert.ok(env.vector.find(vectorNamespace('kb1'), vectorItemId('kb1', imageChunks[0].id)))
  } finally {
    await env.cleanup()
    globalThis.fetch = originalFetch
  }
})

test('vector_first skips auto transcription while transcribe_both keeps direct vectors and queues one pass', async () => {
  async function makeDirectEnv(strategy, visionImpl, listenImpl, legacyOverrides = {}) {
    const mock = createEg2FetchMock()
    const router = new Eg2EmbedRouter({
      textUrl: A_URL,
      multimodalUrl: B_URL,
      dimensions: DIM,
      fetchImpl: mock.fetchImpl,
      probeIntervalMs: 0
    })
    const env = makeEnv({
      eg2Router: router,
      settings: {
        vectorAutoEnabled: true,
        vectorDocsThreshold: 0,
        vectorCharsThreshold: 0,
        vectorEngineMode: 'eg2',
        eg2Topology: 'dual',
        eg2IngestStrategy: strategy,
        visionAutoOnUpload: true,
        audioListenEnabled: true,
        eg2FallbackTranscribeOnOffline: true,
        ...legacyOverrides
      },
      kbs: [{ id: 'kb1', name: 'KB1', description: '', embeddingModel: 'eg2:default', embeddingDim: DIM }],
      ...(visionImpl === undefined ? {} : { vision: visionImpl }),
      ...(listenImpl === undefined ? {} : { listen: listenImpl })
    })
    return { env, mock, router }
  }

  let vectorFirstVision = 0
  let vectorFirstListen = 0
  const vectorFirst = await makeDirectEnv(
    'vector_first',
    async () => {
      vectorFirstVision += 1
      return { text: JSON.stringify({ description: 'Should Not Run', ocrText: '' }) }
    },
    async () => {
      vectorFirstListen += 1
      return { text: 'Should Not Run' }
    }
  )
  try {
    const image = await vectorFirst.env.service.ingestImage({
      kbId: 'kb1',
      title: 'Vector First Image',
      base64: pngBase64(3),
      fileName: 'vf.png'
    })
    const imageMeta = JSON.parse((await vectorFirst.env.store.getDocument(image.doc.id)).meta_json)
    assert.equal(imageMeta.directMultimodal, true)
    assert.equal(imageMeta.vision.status, 'untranscribed')
    const audio = await vectorFirst.env.service.ingestAudio({
      kbId: 'kb1',
      title: 'Vector First Audio',
      base64: Buffer.from(makeWav(4)).toString('base64'),
      fileName: 'vf.wav'
    })
    const audioMeta = JSON.parse((await vectorFirst.env.store.getDocument(audio.doc.id)).meta_json)
    assert.equal(audioMeta.directMultimodal, true)
    assert.equal(audioMeta.audio.status, 'untranscribed')
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(vectorFirstVision, 0)
    assert.equal(vectorFirstListen, 0)
    const chunks = await vectorFirst.env.store.listChunks(image.doc.id)
    assert.ok(vectorFirst.env.vector.find(vectorNamespace('kb1'), vectorItemId('kb1', chunks[0].id)))
  } finally {
    await vectorFirst.env.cleanup()
  }

  const visionGate = deferred()
  const listenGate = deferred()
  let transcribeVision = 0
  let transcribeListen = 0
  const transcribeBoth = await makeDirectEnv(
    'transcribe_both',
    async () => {
      transcribeVision += 1
      await visionGate.promise
      return { text: JSON.stringify({ description: 'RED transcribed image', ocrText: 'OCR text' }) }
    },
    async () => {
      transcribeListen += 1
      await listenGate.promise
      return { text: 'BLUE spoken transcript' }
    },
    { visionAutoOnUpload: false, audioListenEnabled: false, pdfVisionEnabled: false }
  )
  try {
    const image = await transcribeBoth.env.service.ingestImage({
      kbId: 'kb1',
      title: 'Both Image',
      base64: pngBase64(4),
      fileName: 'both.png'
    })
    const docBefore = await transcribeBoth.env.store.getDocument(image.doc.id)
    const metaBefore = JSON.parse(docBefore.meta_json)
    assert.equal(metaBefore.directMultimodal, true)
    assert.equal(metaBefore.vectorIndexed, true)
    const chunksBefore = await transcribeBoth.env.store.listChunks(image.doc.id)
    assert.ok(transcribeBoth.env.vector.find(vectorNamespace('kb1'), vectorItemId('kb1', chunksBefore[0].id)))
    assert.equal(transcribeBoth.env.service.getMetrics().queues.transcribe.activeCount + transcribeBoth.env.service.getMetrics().queues.transcribe.pendingCount, 1)
    visionGate.resolve()
    await waitFor(async () => {
      const row = await transcribeBoth.env.store.getDocument(image.doc.id)
      return row !== undefined && JSON.parse(row.meta_json).vision?.status === 'done' && row.char_count > 0
    }, 3000, 'transcribe_both image done')
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(transcribeVision, 1)
    assert.equal(transcribeBoth.env.service.getMetrics().queues.transcribe.activeCount + transcribeBoth.env.service.getMetrics().queues.transcribe.pendingCount, 0)

    const audio = await transcribeBoth.env.service.ingestAudio({
      kbId: 'kb1',
      title: 'Both Audio',
      base64: Buffer.from(makeWav(4)).toString('base64'),
      fileName: 'both.wav'
    })
    const audioMetaBefore = JSON.parse((await transcribeBoth.env.store.getDocument(audio.doc.id)).meta_json)
    assert.equal(audioMetaBefore.directMultimodal, true)
    const audioChunks = await transcribeBoth.env.store.listChunks(audio.doc.id)
    assert.ok(audioChunks.length > 0)
    assert.ok(
      transcribeBoth.env.vector.find(
        vectorNamespace('kb1'),
        vectorItemId('kb1', audioChunks[0].id)
      )
    )
    assert.equal(transcribeBoth.env.service.getMetrics().queues.transcribe.activeCount + transcribeBoth.env.service.getMetrics().queues.transcribe.pendingCount, 1)
    listenGate.resolve()
    await waitFor(async () => {
      const row = await transcribeBoth.env.store.getDocument(audio.doc.id)
      return row !== undefined && JSON.parse(row.meta_json).audio?.status === 'done' && row.char_count > 0
    }, 3000, 'transcribe_both audio done')
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(transcribeListen, 1)
    assert.equal(transcribeBoth.env.service.getMetrics().queues.transcribe.activeCount + transcribeBoth.env.service.getMetrics().queues.transcribe.pendingCount, 0)
    const storedImage = await transcribeBoth.env.store.getDocument(image.doc.id)
    assert.equal(JSON.parse(storedImage.meta_json).directMultimodal, undefined)

    const parent = await transcribeBoth.env.service.ingestText({
      kbId: 'kb1',
      title: 'Inline Parent',
      content: '# Inline Parent\n\nParent body with an inline image.',
      images: [{ base64: pngBase64(5), caption: 'inline-child' }]
    })
    await waitFor(async () => {
      const children = await transcribeBoth.env.store.listChildAssets(parent.doc.id)
      if (children.length !== 1) return false
      const meta = JSON.parse(children[0].meta_json)
      return meta.vision?.status === 'done'
    }, 3000, 'transcribe_both inline child done')
    await waitFor(() => transcribeVision === 2, 3000, 'inline vision queued once')
    await new Promise((resolve) => setTimeout(resolve, 15))
    assert.equal(transcribeVision, 2)
    assert.equal(transcribeBoth.env.service.getMetrics().queues.transcribe.activeCount + transcribeBoth.env.service.getMetrics().queues.transcribe.pendingCount, 0)
  } finally {
    await transcribeBoth.env.cleanup()
  }
})

test('EG2 transcribe_both recovery ignores legacy switches while vector_first leaves pending media', async () => {
  let visionCalls = 0
  let listenCalls = 0
  const env = makeEnv({
    settings: {
      vectorEngineMode: 'eg2',
      eg2Topology: 'dual',
      eg2IngestStrategy: 'transcribe_both',
      visionAutoOnUpload: false,
      audioListenEnabled: false,
      pdfVisionEnabled: false
    },
    vision: async (req) => {
      visionCalls += 1
      if (req.mimeType === 'application/pdf') {
        return { text: '# Recovered PDF\n\nrecovered pdf body text' }
      }
      return { text: JSON.stringify({ description: 'recovered image description', ocrText: '' }) }
    },
    listen: async () => {
      listenCalls += 1
      return { text: 'recovered audio transcript' }
    }
  })
  try {
    await insertPendingDoc(env, {
      id: 'rec-image',
      kind: 'image',
      ext: 'png',
      mime: 'image/png',
      bytes: tinyPNG()
    })
    await insertPendingDoc(env, {
      id: 'rec-audio',
      kind: 'audio',
      ext: 'wav',
      mime: 'audio/wav',
      bytes: makeWav(2)
    })
    await insertPendingDoc(env, {
      id: 'rec-pdf',
      kind: 'pdf',
      ext: 'pdf',
      mime: 'application/pdf',
      bytes: scannedPdfBytes(),
      meta: { pageCount: 1, pdfType: 'Scanned' }
    })
    await env.service.recoverPendingTranscriptions()
    await waitFor(async () => {
      const rows = await Promise.all(
        ['rec-image', 'rec-audio', 'rec-pdf'].map((id) => env.store.getDocument(id))
      )
      return rows.every((row) => row !== undefined && row.status === 'completed')
    }, 5000, 'transcribe_both recovery completed')
    assert.equal(visionCalls, 2)
    assert.equal(listenCalls, 1)
    assert.equal(JSON.parse((await env.store.getDocument('rec-image')).meta_json).vision.status, 'done')
    assert.equal(JSON.parse((await env.store.getDocument('rec-audio')).meta_json).audio.status, 'done')
    assert.equal(JSON.parse((await env.store.getDocument('rec-pdf')).meta_json).vision.status, 'done')
  } finally {
    await env.cleanup()
  }

  let vfVisionCalls = 0
  let vfListenCalls = 0
  const vfEnv = makeEnv({
    settings: {
      vectorEngineMode: 'eg2',
      eg2Topology: 'dual',
      eg2IngestStrategy: 'vector_first',
      visionAutoOnUpload: true,
      audioListenEnabled: true,
      pdfVisionEnabled: true
    },
    vision: async () => {
      vfVisionCalls += 1
      return { text: JSON.stringify({ description: 'must not run', ocrText: '' }) }
    },
    listen: async () => {
      vfListenCalls += 1
      return { text: 'must not run' }
    }
  })
  try {
    await insertPendingDoc(vfEnv, {
      id: 'vf-image',
      kind: 'image',
      ext: 'png',
      mime: 'image/png',
      bytes: tinyPNG()
    })
    await insertPendingDoc(vfEnv, {
      id: 'vf-audio',
      kind: 'audio',
      ext: 'wav',
      mime: 'audio/wav',
      bytes: makeWav(2)
    })
    await insertPendingDoc(vfEnv, {
      id: 'vf-pdf',
      kind: 'pdf',
      ext: 'pdf',
      mime: 'application/pdf',
      bytes: scannedPdfBytes(),
      meta: { pageCount: 1, pdfType: 'Scanned' }
    })
    await vfEnv.service.recoverPendingTranscriptions()
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.equal(vfVisionCalls, 0)
    assert.equal(vfListenCalls, 0)
    for (const id of ['vf-image', 'vf-audio', 'vf-pdf']) {
      const row = await vfEnv.store.getDocument(id)
      assert.equal(row.status, 'pending_transcribe')
    }
  } finally {
    await vfEnv.cleanup()
  }
})

test('EG2 strategy governs PDF auto vision while framework keeps pdfVisionEnabled', async () => {
  const scanned = scannedPdfBytes()

  let bothCalls = 0
  const bothEnv = makeEnv({
    settings: {
      vectorEngineMode: 'eg2',
      eg2Topology: 'single',
      eg2IngestStrategy: 'transcribe_both',
      pdfVisionEnabled: false,
      pdfVisionMaxPages: 5
    },
    vision: async () => {
      bothCalls += 1
      return { text: '# Auto PDF\n\nauto scanned pdf content' }
    }
  })
  try {
    const ingested = await bothEnv.service.ingestFile({
      kbId: 'kb1',
      fileName: 'scan.pdf',
      bytes: scanned
    })
    assert.equal(ingested.doc.kind, 'pdf')
    await waitFor(async () => {
      const row = await bothEnv.store.getDocument(ingested.doc.id)
      return row !== undefined && row.status === 'completed'
    }, 5000, 'transcribe_both PDF auto completed')
    const doc = await bothEnv.store.getDocument(ingested.doc.id)
    const meta = JSON.parse(doc.meta_json)
    assert.equal(meta.vision?.status, 'done')
    assert.ok(doc.char_count > 0)
    assert.equal(bothCalls, 1)
  } finally {
    await bothEnv.cleanup()
  }

  let vectorFirstCalls = 0
  const vectorFirstEnv = makeEnv({
    settings: {
      vectorEngineMode: 'eg2',
      eg2Topology: 'single',
      eg2IngestStrategy: 'vector_first',
      pdfVisionEnabled: true,
      pdfVisionMaxPages: 5
    },
    vision: async () => {
      vectorFirstCalls += 1
      return { text: '# Must Not Run' }
    }
  })
  try {
    const ingested = await vectorFirstEnv.service.ingestFile({
      kbId: 'kb1',
      fileName: 'vf-scan.pdf',
      bytes: scanned
    })
    await waitFor(async () => {
      const row = await vectorFirstEnv.store.getDocument(ingested.doc.id)
      return row !== undefined && row.status === 'pending_transcribe'
    }, 3000, 'vector_first PDF pending')
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.equal(vectorFirstCalls, 0)
    const row = await vectorFirstEnv.store.getDocument(ingested.doc.id)
    assert.equal(row.status, 'pending_transcribe')
    assert.equal(JSON.parse(row.meta_json).pdfType, 'Scanned')
  } finally {
    await vectorFirstEnv.cleanup()
  }

  let frameworkOffCalls = 0
  const frameworkOffEnv = makeEnv({
    settings: { pdfVisionEnabled: false, pdfVisionMaxPages: 5 },
    vision: async () => {
      frameworkOffCalls += 1
      return { text: '# Must Not Run' }
    }
  })
  try {
    const ingested = await frameworkOffEnv.service.ingestFile({
      kbId: 'kb1',
      fileName: 'fw-off.pdf',
      bytes: scanned
    })
    await waitFor(async () => {
      const row = await frameworkOffEnv.store.getDocument(ingested.doc.id)
      return row !== undefined && row.status === 'pending_transcribe'
    }, 3000, 'framework pdf disabled pending')
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.equal(frameworkOffCalls, 0)
    assert.equal((await frameworkOffEnv.store.getDocument(ingested.doc.id)).status, 'pending_transcribe')
  } finally {
    await frameworkOffEnv.cleanup()
  }

  let frameworkOnCalls = 0
  const frameworkOnEnv = makeEnv({
    settings: { pdfVisionEnabled: true, pdfVisionMaxPages: 5 },
    vision: async () => {
      frameworkOnCalls += 1
      return { text: '# Framework PDF\n\nframework pdf content' }
    }
  })
  try {
    const ingested = await frameworkOnEnv.service.ingestFile({
      kbId: 'kb1',
      fileName: 'fw-on.pdf',
      bytes: scanned
    })
    await waitFor(async () => {
      const row = await frameworkOnEnv.store.getDocument(ingested.doc.id)
      return row !== undefined && row.status === 'completed'
    }, 5000, 'framework PDF auto completed')
    assert.equal(frameworkOnCalls, 1)
    assert.equal(JSON.parse((await frameworkOnEnv.store.getDocument(ingested.doc.id)).meta_json).vision?.status, 'done')
  } finally {
    await frameworkOnEnv.cleanup()
  }
})

test('testEg2Endpoint validates candidates, probes nodes, reports dimensions and never leaks keys', async () => {
  const mock = createEg2FetchMock()
  const originalFetch = globalThis.fetch
  globalThis.fetch = mock.fetchImpl
  const env = makeEnv({
    settings: { vectorEngineMode: 'eg2', eg2Topology: 'dual', eg2TextUrl: A_URL, eg2MultimodalUrl: B_URL, eg2ApiKey: 'saved-secret' }
  })
  try {
    const rowsBefore = env.db.rows('kb_settings').length
    const single = await env.service.testEg2Endpoint({
      topology: 'single',
      multimodalUrl: SINGLE_URL,
      apiKey: 'candidate-secret'
    })
    assert.equal(single.ok, true)
    assert.equal(single.topology, 'single')
    assert.equal(single.dimension, 768)
    assert.equal(typeof single.latencyMs, 'number')
    assert.equal(single.error, null)
    assert.equal(single.nodes.length, 1)
    assert.deepEqual(Object.keys(single.nodes[0]).sort(), ['dimension', 'error', 'latencyMs', 'online', 'role'])
    assert.equal(single.nodes[0].role, 'single')
    assert.equal(single.nodes[0].online, true)
    assert.equal(single.nodes[0].dimension, 768)
    assert.equal(JSON.stringify(single).includes('candidate-secret'), false)
    assert.equal(JSON.stringify(single).includes('saved-secret'), false)
    const singleEmbed = mock.calls.find((call) => call.url === `${SINGLE_URL}/v1/embeddings`)
    assert.ok(singleEmbed)
    assert.equal(singleEmbed.headers.authorization, 'Bearer candidate-secret')
    assert.equal(Object.hasOwn(singleEmbed.body, 'model'), false)
    assert.deepEqual(Object.keys(singleEmbed.body), ['input'])

    mock.calls.length = 0
    const dual = await env.service.testEg2Endpoint({
      topology: 'dual',
      textUrl: A_URL,
      multimodalUrl: B_URL,
      apiKey: ''
    })
    assert.equal(dual.ok, true)
    assert.equal(dual.topology, 'dual')
    assert.equal(dual.dimension, 768)
    assert.equal(dual.nodes.length, 2)
    assert.deepEqual(dual.nodes.map((node) => node.role), ['text', 'multimodal'])
    assert.ok(dual.nodes.every((node) => node.online && node.dimension === 768 && node.error === null))
    const textEmbed = mock.calls.find((call) => call.url === `${A_URL}/v1/embeddings`)
    const multimodalEmbed = mock.calls.find((call) => call.url === `${B_URL}/v1/embeddings`)
    assert.ok(textEmbed)
    assert.ok(multimodalEmbed)
    assert.equal(textEmbed.headers.authorization, undefined)
    assert.equal(textEmbed.body.model, 'eg2-text')
    assert.equal(multimodalEmbed.headers.authorization, 'Bearer saved-secret')
    assert.equal(Object.hasOwn(multimodalEmbed.body, 'model'), false)
    assert.equal(JSON.stringify(dual).includes('saved-secret'), false)
    assert.equal(env.db.rows('kb_settings').length, rowsBefore)

    for (const bad of [
      { topology: 'triple' },
      { topology: 'single', textUrl: '' },
      { topology: 'single', textUrl: 'ftp://example.com' },
      { topology: 'single', textUrl: 42 },
      { topology: 'dual', multimodalUrl: 'ws://example.com' },
      { topology: 'dual', apiKey: 7 },
      { topology: 'dual', apiKey: 'k'.repeat(513) }
    ]) {
      await assert.rejects(env.service.testEg2Endpoint(bad), (error) => error instanceof InvalidArgumentError)
    }

    mock.node(B_URL).embed = 'auth'
    env.service.settings.eg2ApiKey = 'saved-secret'
    const authFailed = await env.service.testEg2Endpoint({ topology: 'dual', textUrl: A_URL, multimodalUrl: B_URL })
    assert.equal(authFailed.ok, false)
    assert.equal(authFailed.dimension, null)
    assert.equal(authFailed.nodes[0].online, true)
    assert.equal(authFailed.nodes[1].online, true)
    assert.equal(authFailed.nodes[1].dimension, null)
    assert.ok(authFailed.nodes[1].error.includes('认证'))
    assert.equal(JSON.stringify(authFailed).includes('saved-secret'), false)
    mock.node(B_URL).embed = 'ok'

    mock.node(A_URL).health = 'fail'
    const healthFailed = await env.service.testEg2Endpoint({ topology: 'dual', textUrl: A_URL, multimodalUrl: B_URL })
    assert.equal(healthFailed.ok, false)
    assert.equal(healthFailed.nodes[0].online, false)
    assert.equal(healthFailed.nodes[0].dimension, null)
    assert.ok(healthFailed.nodes[0].error.includes('离线'))
    assert.equal(healthFailed.nodes[1].online, true)
    assert.equal(healthFailed.dimension, null)
    assert.ok(healthFailed.error.includes('离线'))
    mock.node(A_URL).health = 'ok'

    mock.node(SINGLE_URL).embed = 512
    const wrongDim = await env.service.testEg2Endpoint({ topology: 'single', textUrl: SINGLE_URL })
    assert.equal(wrongDim.ok, false)
    assert.equal(wrongDim.nodes[0].online, true)
    assert.equal(wrongDim.nodes[0].dimension, 512)
    assert.ok(wrongDim.nodes[0].error.includes('512'))
    assert.equal(wrongDim.dimension, 512)
    assert.ok(wrongDim.error.includes('512'))
    mock.node(SINGLE_URL).embed = 'ok'

    const savedFallback = await env.service.testEg2Endpoint({ topology: 'single' })
    assert.equal(savedFallback.ok, true)
    assert.equal(savedFallback.topology, 'single')
    assert.equal(mock.calls.some((call) => call.url === `${A_URL}/v1/embeddings`), true)

    for (const badReq of ['no', null, 1]) {
      await assert.rejects(
        env.service.testEg2Endpoint({ topology: 'single', textUrl: SINGLE_URL, requireMultimodal: badReq }),
        (error) => error instanceof InvalidArgumentError
      )
    }

    // Client transport layer (client/api.ts) must forward requireMultimodal verbatim to /api/kb/eg2/test.
    capturedClientRequests.length = 0
    await testEg2Connection({ topology: 'single', textUrl: SINGLE_URL, requireMultimodal: false })
    assert.equal(capturedClientRequests.length, 1)
    assert.equal(capturedClientRequests[0].path, '/api/kb/eg2/test')
    assert.deepEqual(capturedClientRequests[0].init.body, {
      topology: 'single',
      textUrl: SINGLE_URL,
      requireMultimodal: false
    })

    // Text-only llama-server must fail single-node full multimodal test, pass light-text test
    // (fed through the exact client/api.ts body), and pass as Node A in dual mode while failing as Node B.
    mock.node(SINGLE_URL).multimodal = 'http400'
    const textOnlySingle = await env.service.testEg2Endpoint({ topology: 'single', textUrl: SINGLE_URL })
    assert.equal(textOnlySingle.ok, false)
    assert.equal(textOnlySingle.nodes[0].online, true)
    assert.equal(textOnlySingle.nodes[0].dimension, null)
    assert.ok(textOnlySingle.nodes[0].error.includes('仅支持文本嵌入'))
    assert.ok(textOnlySingle.error.includes('双节点协同'))

    const lightSingle = await env.service.testEg2Endpoint(capturedClientRequests[0].init.body)
    assert.equal(lightSingle.ok, true)
    assert.equal(lightSingle.dimension, 768)

    // Multimodal smoke validates dimension, finite numbers, norm, auth, and JSON validity.
    mock.node(SINGLE_URL).multimodal = 512
    const mmWrongDim = await env.service.testEg2Endpoint({ topology: 'single', textUrl: SINGLE_URL })
    assert.equal(mmWrongDim.ok, false)
    assert.equal(mmWrongDim.nodes[0].dimension, 512)
    assert.ok(mmWrongDim.nodes[0].error.includes('512'))

    mock.node(SINGLE_URL).multimodal = 'zero'
    const mmZero = await env.service.testEg2Endpoint({ topology: 'single', textUrl: SINGLE_URL })
    assert.equal(mmZero.ok, false)
    assert.ok(mmZero.nodes[0].error.includes('归一化'))

    mock.node(SINGLE_URL).multimodal = 'nan'
    const mmNan = await env.service.testEg2Endpoint({ topology: 'single', textUrl: SINGLE_URL })
    assert.equal(mmNan.ok, false)
    assert.ok(mmNan.nodes[0].error.includes('无效数值'))

    mock.node(SINGLE_URL).multimodal = 'auth'
    const mmAuth = await env.service.testEg2Endpoint({ topology: 'single', textUrl: SINGLE_URL })
    assert.equal(mmAuth.ok, false)
    assert.ok(mmAuth.nodes[0].error.includes('认证失败'))

    mock.node(SINGLE_URL).multimodal = 'badjson'
    const mmBadJson = await env.service.testEg2Endpoint({ topology: 'single', textUrl: SINGLE_URL })
    assert.equal(mmBadJson.ok, false)
    assert.ok(mmBadJson.nodes[0].error.includes('无效 JSON'))
    mock.node(SINGLE_URL).multimodal = undefined

    mock.calls.length = 0
    mock.node(A_URL).multimodal = 'http400'
    const dualTextOnlyNodeA = await env.service.testEg2Endpoint({
      topology: 'dual',
      textUrl: A_URL,
      multimodalUrl: B_URL
    })
    assert.equal(dualTextOnlyNodeA.ok, true)
    assert.equal(dualTextOnlyNodeA.dimension, 768)
    const nodeACalls = mock.calls.filter((call) => call.url === `${A_URL}/v1/embeddings`)
    assert.equal(nodeACalls.length, 1)
    assert.equal(
      nodeACalls.some((call) => Array.isArray(call.body?.input) && call.body.input.some((item) => typeof item === 'object')),
      false
    )

    mock.node(B_URL).multimodal = 'http500'
    const dualTextOnlyNodeB = await env.service.testEg2Endpoint({
      topology: 'dual',
      textUrl: A_URL,
      multimodalUrl: B_URL
    })
    assert.equal(dualTextOnlyNodeB.ok, false)
    assert.equal(dualTextOnlyNodeB.nodes[0].online, true)
    assert.equal(dualTextOnlyNodeB.nodes[0].error, null)
    assert.equal(dualTextOnlyNodeB.nodes[1].online, true)
    assert.equal(dualTextOnlyNodeB.nodes[1].dimension, null)
    assert.ok(dualTextOnlyNodeB.nodes[1].error.includes('多模态节点不支持'))
    mock.node(A_URL).multimodal = undefined
    mock.node(B_URL).multimodal = undefined
  } finally {
    await env.cleanup()
    globalThis.fetch = originalFetch
  }
})

test('syncFrameworkEmbed validates confirm, smoke-tests saved EG2, supports controller outcomes and redacts errors', async () => {
  const mock = createEg2FetchMock()
  const originalFetch = globalThis.fetch
  globalThis.fetch = mock.fetchImpl
  const syncCalls = []
  const controller = {
    isAvailable: () => true,
    readEmbedModel: () => 'old:embed',
    async syncFrameworkEmbed(input) {
      syncCalls.push(input)
      return {
        providerId: input.providerId,
        modelAddress: input.modelAddress,
        previousEmbedModel: 'old:embed'
      }
    }
  }
  const env = makeEnv({
    frameworkEmbed: controller,
    settings: {
      vectorEngineMode: 'eg2',
      eg2Topology: 'single',
      eg2TextUrl: SINGLE_URL,
      eg2ApiKey: 'service-secret'
    }
  })
  try {
    for (const bad of [undefined, {}, { confirm: false }, { confirm: 'true' }, { confirm: 1 }]) {
      await assert.rejects(env.service.syncFrameworkEmbed(bad), (error) => error instanceof InvalidArgumentError)
    }
    assert.equal(syncCalls.length, 0)

    const result = await env.service.syncFrameworkEmbed({ confirm: true })
    assert.deepEqual(result, {
      supported: true,
      synced: true,
      providerId: 'chatluna-provider-eg2-local',
      modelAddress: 'eg2-local:embeddinggemma-2',
      previousEmbedModel: 'old:embed',
      reason: null
    })
    assert.equal(JSON.stringify(result).includes('service-secret'), false)
    assert.equal(syncCalls.length, 1)
    assert.deepEqual(syncCalls[0], {
      topology: 'single',
      baseURL: `${SINGLE_URL}/v1`,
      apiKey: 'service-secret',
      providerId: 'chatluna-provider-eg2-local',
      routeId: 'eg2-local',
      modelId: 'embeddinggemma-2',
      modelAddress: 'eg2-local:embeddinggemma-2'
    })

    controller.syncFrameworkEmbed = async () => {
      throw new Error('routing patch failed for service-secret')
    }
    const rolledBack = await env.service.syncFrameworkEmbed({ confirm: true })
    assert.equal(rolledBack.supported, true)
    assert.equal(rolledBack.synced, false)
    assert.equal(rolledBack.providerId, null)
    assert.equal(rolledBack.modelAddress, null)
    assert.equal(rolledBack.previousEmbedModel, 'old:embed')
    assert.ok(rolledBack.reason.includes('routing patch failed'))
    assert.equal(rolledBack.reason.includes('service-secret'), false)

    controller.isAvailable = () => false
    const unsupported = await env.service.syncFrameworkEmbed({ confirm: true })
    assert.equal(unsupported.supported, false)
    assert.equal(unsupported.synced, false)
    assert.equal(unsupported.providerId, null)
    assert.equal(unsupported.modelAddress, null)
    assert.equal(unsupported.previousEmbedModel, null)
    assert.ok(unsupported.reason.includes('未加载'))
    mock.node(SINGLE_URL).health = 'fail'
    controller.isAvailable = () => true
    const callsBeforeSmokeFail = syncCalls.length
    await assert.rejects(
      env.service.syncFrameworkEmbed({ confirm: true }),
      (error) => error instanceof InvalidArgumentError && error.message.includes('EG2 端点校验失败')
    )
    assert.equal(syncCalls.length, callsBeforeSmokeFail)
    mock.node(SINGLE_URL).health = 'ok'

    // Single-node text-only endpoint (270M light-text) can still align framework @embed.
    controller.syncFrameworkEmbed = async (input) => {
      syncCalls.push(input)
      return {
        providerId: input.providerId,
        modelAddress: input.modelAddress,
        previousEmbedModel: 'old:embed'
      }
    }
    mock.node(SINGLE_URL).multimodal = 'http400'
    const lightSync = await env.service.syncFrameworkEmbed({ confirm: true })
    assert.equal(lightSync.synced, true)
    mock.node(SINGLE_URL).multimodal = undefined
  } finally {
    await env.cleanup()
  }

  const dualSyncCalls = []
  const dualController = {
    isAvailable: () => true,
    readEmbedModel: () => null,
    async syncFrameworkEmbed(input) {
      dualSyncCalls.push(input)
      return { providerId: input.providerId, modelAddress: input.modelAddress, previousEmbedModel: null }
    }
  }
  const dualEnv = makeEnv({
    frameworkEmbed: dualController,
    settings: {
      vectorEngineMode: 'eg2',
      eg2Topology: 'dual',
      eg2TextUrl: A_URL,
      eg2MultimodalUrl: B_URL,
      eg2ApiKey: 'dual-secret'
    }
  })
  try {
    const dualResult = await dualEnv.service.syncFrameworkEmbed({ confirm: true })
    assert.equal(dualResult.synced, true)
    assert.equal(dualResult.previousEmbedModel, null)
    assert.equal(dualSyncCalls.length, 1)
    assert.equal(dualSyncCalls[0].topology, 'dual')
    assert.equal(dualSyncCalls[0].baseURL, `${A_URL}/v1`)
    assert.equal(dualSyncCalls[0].apiKey, 'dual-secret')

    // On-demand Node B offline must NOT block aligning framework @embed to always-on Node A.
    mock.node(B_URL).health = 'fail'
    const dualNodeBOfflineResult = await dualEnv.service.syncFrameworkEmbed({ confirm: true })
    assert.equal(dualNodeBOfflineResult.synced, true)
    assert.equal(dualSyncCalls.length, 2)
    mock.node(B_URL).health = 'ok'
  } finally {
    await dualEnv.cleanup()
  }

  const noControllerEnv = makeEnv({
    settings: { vectorEngineMode: 'eg2', eg2Topology: 'single', eg2TextUrl: SINGLE_URL }
  })
  try {
    const unsupported = await noControllerEnv.service.syncFrameworkEmbed({ confirm: true })
    assert.equal(unsupported.supported, false)
    assert.equal(unsupported.synced, false)
    assert.ok(unsupported.reason.includes('未加载'))
  } finally {
    await noControllerEnv.cleanup()
    globalThis.fetch = originalFetch
  }
})

function makeHostContext(options = {}) {
  const entries = new Map()
  if (options.existing !== undefined) entries.set(options.existing.id, structuredClone(options.existing))
  const created = []
  const changed = []
  const erased = []
  const routingCalls = []
  const saveCalls = []
  const refreshCalls = []
  const rewrites = []
  const revoked = []
  const globalRule = {
    id: 'global',
    values: {
      'chat.model': { model: 'chat:model', embed: options.embed ?? 'old:embed', vision: 'vision:model' }
    }
  }
  const config = {
    entries: () => [...entries.values()],
    entry: (id) => entries.get(id),
    async create(input) {
      created.push(structuredClone(input))
      entries.set(input.id, { id: input.id, config: structuredClone(input.config) })
      return input.id
    },
    async change(input) {
      changed.push(structuredClone(input))
      const current = entries.get(input.id)
      entries.set(input.id, { id: input.id, config: structuredClone(input.options.config ?? current?.config ?? {}) })
    },
    async erase(id) {
      erased.push(id)
      entries.delete(id)
    }
  }
  const routing = {
    rule: (id) => (id === 'global' ? globalRule : undefined)
  }
  if (options.noPatch !== true) {
    routing.patch = async (...args) => {
      routingCalls.push(args)
      if (options.failPatch) throw new Error(`patch failed for ${options.failPatchSecret ?? 'unknown'}`)
    }
  } else {
    routing.save = async (...args) => {
      saveCalls.push(args)
      if (options.failPatch) throw new Error('save failed')
    }
  }
  const webui = { refresh: (...args) => refreshCalls.push(args) }
  const credentials = options.credentials === false
    ? undefined
    : {
        available: options.credentialsAvailable ?? true,
        rewrite(input) {
          rewrites.push({
            document: structuredClone(input.document),
            values: structuredClone(input.values)
          })
          return { apiKey: { $credential: options.credentialId ?? 'cred-ref-1' } }
        },
        revokeReference(id) {
          revoked.push(id)
        }
      }
  const services = {
    'chatluna:config': config,
    'chatluna:routing': routing,
    'chatluna:webui': webui,
    ...(credentials === undefined ? {} : { 'chatluna:credentials': credentials })
  }
  const ctx = {
    get(name) {
      return services[name]
    }
  }
  return { ctx, entries, created, changed, erased, routingCalls, saveCalls, refreshCalls, rewrites, revoked, globalRule }
}

test('host framework embed controller availability, role read and dual sync success', async () => {
  const missing = makeHostContext()
  const emptyCtx = {
    get(name) {
      if (name === 'permissions') return undefined
      return undefined
    }
  }
  const unavailable = createFrameworkEmbedController(emptyCtx)
  assert.equal(unavailable.isAvailable(), false)
  await assert.rejects(
    unavailable.syncFrameworkEmbed({
      topology: 'single',
      baseURL: 'http://x/v1',
      apiKey: '',
      providerId: 'chatluna-provider-eg2-local',
      routeId: 'eg2-local',
      modelId: 'embeddinggemma-2',
      modelAddress: 'eg2-local:embeddinggemma-2'
    })
  )

  const host = makeHostContext()
  const controller = createFrameworkEmbedController(host.ctx)
  assert.equal(controller.isAvailable(), true)
  assert.equal(controller.readEmbedModel(), 'old:embed')
  host.globalRule.values['chat.model'].embed = { model: 'obj:embed' }
  assert.equal(controller.readEmbedModel(), 'obj:embed')
  host.globalRule.values['chat.model'].embed = 'old:embed'

  const outcome = await controller.syncFrameworkEmbed({
    topology: 'dual',
    baseURL: 'http://127.0.0.1:18089/v1',
    apiKey: 'ignored-dual-key',
    providerId: 'chatluna-provider-eg2-local',
    routeId: 'eg2-local',
    modelId: 'embeddinggemma-2',
    modelAddress: 'eg2-local:embeddinggemma-2'
  })
  assert.deepEqual(outcome, {
    providerId: 'chatluna-provider-eg2-local',
    modelAddress: 'eg2-local:embeddinggemma-2',
    previousEmbedModel: 'old:embed'
  })
  assert.equal(JSON.stringify(outcome).includes('ignored-dual-key'), false)
  assert.equal(host.created.length, 1)
  assert.deepEqual(host.created[0], {
    name: '@chatluna/provider-aisdk',
    id: 'chatluna-provider-eg2-local',
    parent: 'models',
    by: 'kb-eg2',
    config: {
      routes: [
        {
          id: 'eg2-local',
          packageName: '@ai-sdk/openai',
          factoryName: 'createOpenAI',
          apiMode: 'chat',
          baseURL: 'http://127.0.0.1:18089/v1',
          apiKey: 'local-eg2',
          displayName: 'EG2 本地向量',
          models: [{ id: 'embeddinggemma-2', capabilities: ['embed'], contextWindow: 8192 }]
        }
      ]
    }
  })
  assert.deepEqual(host.routingCalls, [[
    'global',
    'chat.model',
    { embed: { model: 'eg2-local:embeddinggemma-2' } },
    { by: 'kb-eg2' }
  ]])
  assert.deepEqual(host.refreshCalls, [['providers']])
  assert.equal(host.changed.length, 0)
  assert.equal(host.erased.length, 0)
})

test('host framework embed controller updates existing entries, uses credentials and falls back to routing.save', async () => {
  const existing = {
    id: 'chatluna-provider-eg2-local',
    name: '@chatluna/provider-aisdk',
    config: { routes: [], settings: { keep: true } }
  }
  const host = makeHostContext({ existing, noPatch: true })
  const controller = createFrameworkEmbedController(host.ctx)
  const outcome = await controller.syncFrameworkEmbed({
    topology: 'single',
    baseURL: 'http://127.0.0.1:18099/v1',
    apiKey: 'single-secret-key',
    providerId: 'chatluna-provider-eg2-local',
    routeId: 'eg2-local',
    modelId: 'embeddinggemma-2',
    modelAddress: 'eg2-local:embeddinggemma-2'
  })
  assert.equal(outcome.previousEmbedModel, 'old:embed')
  assert.equal(host.created.length, 0)
  assert.equal(host.changed.length, 1)
  assert.equal(host.changed[0].id, 'chatluna-provider-eg2-local')
  assert.equal(host.changed[0].options.config.settings.keep, true)
  assert.deepEqual(host.changed[0].options.config.routes[0].apiKey, { $credential: 'cred-ref-1' })
  assert.equal(host.changed[0].options.config.routes[0].displayName, 'EG2 本地向量')
  assert.equal(host.rewrites.length, 1)
  assert.equal(JSON.stringify(host.changed).includes('single-secret-key'), false)
  assert.equal(host.saveCalls.length, 1)
  const [ruleInput, options] = host.saveCalls[0]
  assert.equal(options.by, 'kb-eg2')
  assert.equal(ruleInput.values['chat.model'].model, 'chat:model')
  assert.equal(ruleInput.values['chat.model'].vision, 'vision:model')
  assert.deepEqual(ruleInput.values['chat.model'].embed, { model: 'eg2-local:embeddinggemma-2' })
  assert.equal(JSON.stringify(outcome).includes('single-secret-key'), false)

  const noCredHost = makeHostContext({ credentials: false })
  const noCredController = createFrameworkEmbedController(noCredHost.ctx)
  await noCredController.syncFrameworkEmbed({
    topology: 'single',
    baseURL: 'http://single.test/v1',
    apiKey: 'literal-key',
    providerId: 'chatluna-provider-eg2-local',
    routeId: 'eg2-local',
    modelId: 'embeddinggemma-2',
    modelAddress: 'eg2-local:embeddinggemma-2'
  })
  assert.equal(noCredHost.created[0].config.routes[0].apiKey, 'literal-key')
})

test('host framework embed controller rolls back provider and credential on routing failure without leaking key', async () => {
  const secret = 'rollback-secret-key'
  const createdHost = makeHostContext({ failPatch: true, failPatchSecret: secret })
  const createdController = createFrameworkEmbedController(createdHost.ctx)
  await assert.rejects(
    createdController.syncFrameworkEmbed({
      topology: 'single',
      baseURL: 'http://single.test/v1',
      apiKey: secret,
      providerId: 'chatluna-provider-eg2-local',
      routeId: 'eg2-local',
      modelId: 'embeddinggemma-2',
      modelAddress: 'eg2-local:embeddinggemma-2'
    }),
    (error) => {
      assert.ok(error.message.includes('已回滚提供商配置'))
      assert.equal(error.message.includes(secret), false)
      return true
    }
  )
  assert.equal(createdHost.created.length, 1)
  assert.deepEqual(createdHost.erased, ['chatluna-provider-eg2-local'])
  assert.deepEqual(createdHost.revoked, ['cred-ref-1'])
  assert.equal(createdHost.entries.size, 0)

  const existing = {
    id: 'chatluna-provider-eg2-local',
    name: '@chatluna/provider-aisdk',
    config: { routes: [{ id: 'previous-route' }], settings: { keep: true } }
  }
  const existingHost = makeHostContext({ existing, failPatch: true, failPatchSecret: secret })
  const existingController = createFrameworkEmbedController(existingHost.ctx)
  await assert.rejects(
    existingController.syncFrameworkEmbed({
      topology: 'single',
      baseURL: 'http://single.test/v1',
      apiKey: secret,
      providerId: 'chatluna-provider-eg2-local',
      routeId: 'eg2-local',
      modelId: 'embeddinggemma-2',
      modelAddress: 'eg2-local:embeddinggemma-2'
    })
  )
  assert.equal(existingHost.created.length, 0)
  assert.equal(existingHost.changed.length, 2)
  assert.deepEqual(existingHost.changed[1].options.config, existing.config)
  assert.equal(existingHost.erased.length, 0)
  assert.deepEqual(existingHost.entries.get('chatluna-provider-eg2-local').config, existing.config)
})
