import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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
const { buildKbTools } = await import('../src/tools/index.ts')
const { InvalidArgumentError, PermissionError } = await import('../src/infra/policy/acl.ts')
const { SecurityError } = await import('../src/infra/security.ts')
const { specIncludes } = await import('../src/infra/policy/scope.ts')
const { validateScopeRules } = await import('../src/infra/policy/rules.ts')

const KB_REFS = {
  kb1: { id: 'kb1', name: 'KB One' },
  kb2: { id: 'kb2', name: 'KB Two' }
}

const EG2_STATUS_VIEW = {
  nodeA: { online: true, latencyMs: 12, checkedAt: 1000, cooldownUntil: null },
  nodeB: { online: false, latencyMs: null, checkedAt: 1000, cooldownUntil: 31000 },
  pending: { active: 0, queued: 1, pendingDocs: 2, recoverQueued: false },
  apiKeyConfigured: true
}
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03])
const WAV_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45, 0x01])
const MP3_BYTES = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00])
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const PDF_FILE_BYTES = new TextEncoder().encode('%PDF-1.4\n0123456789\n')

function dataUri(mime, bytes) {
  return `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`
}

function makeService() {
  const calls = {
    ingest: 0,
    ingestInputs: [],
    rebuild: 0,
    rebuildVectors: [],
    reparse: 0,
    remove: 0,
    list: 0,
    listOptions: [],
    listViews: [],
    folders: [],
    detail: 0,
    search: 0,
    searchSingle: [],
    searchMulti: [],
    probe: 0,
    probeCalls: [],
    probeMulti: [],
    overview: [],
    kbCrud: [],
    kbEdit: [],
    docUpdates: [],
    docAppends: [],
    docMeta: [],
    reads: [],
    backlinks: [],
    settingsGet: 0,
    settingsSet: [],
    eg2Status: [],
    eg2Probe: 0,
    eg2Test: [],
    eg2Sync: [],
    getEditable: 0,
    rulesGet: 0,
    rulesSet: [],
    assets: [],
    transcribe: [],
    documentFiles: [],
    visionReparse: [],
    zip: [],
    jobList: [],
    jobGet: [],
    jobCancel: []
  }
  let currentRules = []
  let rulesSource = 'config'
  const imgVision = {
    description: 'Vision desc',
    ocrText: 'Vision OCR',
    tags: ['vt'],
    source: 'agent',
    status: 'done',
    updatedAt: 1
  }
  const docs = {
    doc1: { id: 'doc1', kb_id: 'kb1', title: 'Doc 1', kind: 'text' },
    doc2: { id: 'doc2', kb_id: 'kb2', title: 'Doc 2', kind: 'text' },
    img1: {
      id: 'img1',
      kb_id: 'kb1',
      title: 'Image 1',
      file_name: 'image-1.png',
      kind: 'image',
      mime: 'image/png',
      width: 320,
      height: 200,
      status: 'completed',
      anchor_chunk_index: -1,
      storage_id: 'blob-img1',
      meta_json: JSON.stringify({
        caption: 'Img caption',
        tags: ['imgtag', 'shared'],
        vision: imgVision
      }),
      vision: imgVision
    },
    aud1: {
      id: 'aud1',
      kb_id: 'kb1',
      title: 'Audio 1',
      file_name: 'audio-1.mp3',
      kind: 'audio',
      mime: 'audio/mpeg',
      status: 'pending_transcribe',
      anchor_chunk_index: -1,
      storage_id: 'blob-aud1',
      meta_json: '{}'
    },
    pdf1: {
      id: 'pdf1',
      kb_id: 'kb1',
      title: 'PDF 手册',
      file_name: '资源手册.pdf',
      kind: 'pdf',
      mime: 'application/pdf',
      status: 'completed',
      storage_id: 'blob-pdf1',
      meta_json: '{}'
    },
    pdf2: {
      id: 'pdf2',
      kb_id: 'kb2',
      title: 'PDF Two',
      file_name: 'two.pdf',
      kind: 'pdf',
      mime: 'application/pdf',
      status: 'completed',
      storage_id: 'blob-pdf2',
      meta_json: '{}'
    }
  }
  const assetView = (id, anchorChunkIndex) => ({
    id,
    kind: 'image',
    fileName: `${id}.png`,
    mime: 'image/png',
    width: 16,
    height: 16,
    status: 'completed',
    anchorChunkIndex,
    url: `/api/kb/kb1/assets/${id}`,
    caption: '',
    description: '',
    ocrText: '',
    tags: [],
    describeSource: '',
    visionStatus: 'none',
    hasBlob: true
  })
  const jobRecords = [
    {
      id: 'job-rb-1',
      kind: 'rebuild_index',
      kbId: 'kb1',
      title: 'Rebuild KB One',
      status: 'running',
      progress: { current: 1, total: 2, percent: 50, message: null },
      result: null,
      error: null,
      createdAt: 100,
      startedAt: 101,
      finishedAt: null,
      canCancel: true
    },
    {
      id: 'job-tr-2',
      kind: 'transcribe',
      kbId: 'kb2',
      title: 'Transcribe KB Two',
      status: 'completed',
      progress: { current: 2, total: 2, percent: 100, message: null },
      result: { queued: 2 },
      error: null,
      createdAt: 200,
      startedAt: 201,
      finishedAt: 202,
      canCancel: false
    },
    {
      id: 'job-global-3',
      kind: 'rebuild_vectors',
      kbId: null,
      title: 'Global vectors',
      status: 'queued',
      progress: { current: 0, total: null, percent: null, message: null },
      result: null,
      error: null,
      createdAt: 300,
      startedAt: null,
      finishedAt: null,
      canCancel: true
    }
  ]
  const service = {
    defaultKbId: 'kb1',
    kbAccessRef(id) {
      return KB_REFS[id] ?? { id, name: id }
    },
    async getOverview(kbId, scope) {
      calls.overview.push({ kbId, scope })
      const visible = Object.entries(KB_REFS)
        .filter(([, ref]) => specIncludes(scope.readableKbs, ref))
        .map(([id, ref]) => ({
          kbId: id,
          name: ref.name,
          docCount: id === 'kb1' ? 3 : 5,
          pendingTranscribeCount: id === 'kb2' ? 2 : 0
        }))
      return { kbs: visible, activeKbId: visible[0]?.kbId ?? '' }
    },
    async getSettings() {
      calls.settingsGet += 1
      const settings = {
        vectorAutoEnabled: true,
        vectorDocsThreshold: 50,
        vectorCharsThreshold: 200000,
        visionAutoOnUpload: true,
        pdfVisionEnabled: true,
        pdfVisionMaxPages: 20,
        audioListenEnabled: true,
        audioMaxMb: 25,
        visionModel: '@vision',
        listenModel: '@listen'
      }
      return { settings, defaults: { ...settings } }
    },
    async updateSettings(input) {
      calls.settingsSet.push(input)
      return { settings: { ...input }, defaults: {} }
    },
    getEngineView() {
      return { threshold: { docs: 50, chars: 200000 }, exact: null, exactConfigured: true, exactSource: 'unknown', toolPrefix: 'kb_', embeddingModel: '', embeddingDim: 3, vectorBackend: null, rerankEnabled: false, rerankModel: '@rerank', workerConcurrency: 2, migration: { available: true, script: 'x', dryRunByDefault: true, embeddingApiCalls: 0 } }
    },
    async listDocumentViewsPage(kbId, options = {}) {
      calls.list += 1
      calls.listOptions.push({ kbId, options })
      return { documents: [{ id: 'doc-' + kbId, title: kbId }], total: 2 }
    },
    async listDocumentViews(kbId, options = {}) {
      calls.listViews.push({ kbId, options })
      return [{ id: 'doc-' + kbId, title: kbId, tags: ['t1'], folderPath: 'a' }]
    },
    async listFolders(kbId) {
      calls.folders.push(kbId)
      return {
        kbId,
        folders: [
          { path: '设计', directCount: 1, totalCount: 2 },
          { path: '设计/hd2', directCount: 1, totalCount: 1 }
        ],
        totalDocs: 2
      }
    },
    async getDocDetail(docId) {
      calls.detail += 1
      const doc = docs[docId]
      return doc === undefined
        ? undefined
        : {
            doc,
            toc: [],
            chunks: [],
            assets: [],
            links: [],
            vision: doc.vision ?? null,
            audio: doc.audio ?? null
          }
    },
    assetUrl(kbId, assetId) {
      return `/api/kb/${encodeURIComponent(kbId)}/assets/${encodeURIComponent(assetId)}`
    },
    async listAssets(kbId, docId) {
      calls.assets.push({ kbId, docId })
      if (docId === 'doc1') return [assetView('inline-asset-1', 2)]
      if (docId === 'img1') return [assetView('img-child-1', 0)]
      return []
    },
    async getEg2Status(options) {
      calls.eg2Status.push(options)
      return structuredClone(EG2_STATUS_VIEW)
    },
    async probeEg2() {
      calls.eg2Probe += 1
      return structuredClone(EG2_STATUS_VIEW)
    },
    async testEg2Endpoint(input) {
      calls.eg2Test.push(input)
      if (input.topology !== 'single' && input.topology !== 'dual') {
        throw new InvalidArgumentError('topology must be one of single, dual')
      }
      return {
        ok: true,
        topology: input.topology,
        dimension: 768,
        latencyMs: 12,
        nodes: [
          {
            role: input.topology === 'single' ? 'single' : 'text',
            online: true,
            latencyMs: 12,
            dimension: 768,
            error: null
          }
        ],
        error: null
      }
    },
    async syncFrameworkEmbed(input) {
      calls.eg2Sync.push(input)
      if (input.confirm !== true) throw new InvalidArgumentError('confirm must be true')
      return {
        supported: true,
        synced: true,
        providerId: 'chatluna-provider-eg2-local',
        modelAddress: 'eg2-local:embeddinggemma-2',
        previousEmbedModel: 'xfyun:xop3qwen8bembedding',
        reason: null
      }
    },
    async search(input) {
      calls.search += 1
      calls.searchSingle.push(input)
      return { kbId: input.kbId, query: input.query ?? 'q', terms: ['q'], mode: 'keyword', degraded: false, hits: [] }
    },
    listKbCatalog() {
      return [
        { id: 'kb1', name: 'KB One' },
        { id: 'kb2', name: 'KB Two' }
      ]
    },
    async searchMulti(kbIds, input) {
      calls.searchMulti.push({ kbIds: [...kbIds], input })
      return {
        kbId: '*',
        searched_kb_ids: [...kbIds],
        query: input.query,
        terms: [],
        mode: input.mode ?? 'hybrid',
        degraded: false,
        hits: []
      }
    },
    async probe(kbId, query, options) {
      calls.probe += 1
      calls.probeCalls.push({ kbId, query, options })
      return { matched: false, score: 0, terms: [], matchedTerms: 0, hitCount: 0 }
    },
    async probeMulti(kbIds, query, options) {
      calls.probeMulti.push({ kbIds: [...kbIds], query, options })
      return {
        query,
        terms: [query],
        matched: true,
        matched_kb_ids: [...kbIds],
        results: kbIds.map((kbId) => ({
          kbId,
          state: 'ready',
          matched: true,
          score: 1,
          matchedTerms: 1,
          hitCount: 1
        })),
        warming_kb_ids: [],
        state: 'ready'
      }
    },
    async getAssetResponse(kbId, assetId, scope) {
      if (!specIncludes(scope.readableKbs, KB_REFS[kbId])) return { status: 404 }
      if (assetId === 'a1') {
        return {
          status: 200,
          asset: { mime: 'image/png', bytes: new Uint8Array([1, 2, 3]), width: 1, height: 1, storageId: 's1' }
        }
      }
      if (assetId === 'audio1') {
        return {
          status: 200,
          asset: {
            mime: 'audio/mpeg',
            bytes: new Uint8Array([10, 11, 12, 13, 14]),
            width: null,
            height: null,
            storageId: 's-audio'
          }
        }
      }
      return { status: 404 }
    },
    async getDocumentFileResponse(kbId, docId, scope, options = {}) {
      calls.documentFiles.push({ kbId, docId, options })
      if (!specIncludes(scope.readableKbs, KB_REFS[kbId])) return { status: 404 }
      if (docId === 'pdf1' && kbId === 'kb1') {
        return {
          status: 200,
          bytes: PDF_FILE_BYTES,
          mime: 'application/pdf',
          fileName: 'Paper朱_资源手册 2026.pdf',
          size: PDF_FILE_BYTES.length,
          storageId: 'blob-pdf1'
        }
      }
      if (docId === 'pdf2' && kbId === 'kb2') {
        return {
          status: 200,
          bytes: PDF_FILE_BYTES,
          mime: 'application/pdf',
          fileName: 'two.pdf',
          size: PDF_FILE_BYTES.length,
          storageId: 'blob-pdf2'
        }
      }
      if (docId === 'evil1' && kbId === 'kb1') {
        return {
          status: 200,
          bytes: PDF_FILE_BYTES,
          mime: 'application/pdf',
          fileName: 'bad\r\nX-Injected: 1.pdf',
          size: PDF_FILE_BYTES.length,
          storageId: 'blob-evil1'
        }
      }
      if (docId === 'surrogate1' && kbId === 'kb1') {
        return {
          status: 200,
          bytes: PDF_FILE_BYTES,
          mime: 'application/pdf',
          fileName: 'bad\uD800name.pdf',
          size: PDF_FILE_BYTES.length,
          storageId: 'blob-surrogate1'
        }
      }
      return { status: 404 }
    },
    async ingestText(input) {
      calls.ingest += 1
      calls.ingestInputs.push(input)
      return { doc: { id: 'new-doc', title: input.title, kbId: input.kbId, status: 'pending' }, duplicate: false, indexed: false }
    },
    async ingestFile(input) {
      calls.ingest += 1
      calls.ingestInputs.push(input)
      return { doc: { id: 'new-file' }, duplicate: false, indexed: false }
    },
    async ingestFilePath(input) {
      calls.ingest += 1
      calls.ingestInputs.push(input)
      return { doc: { id: 'new-file' }, duplicate: false, indexed: false }
    },
    async ingestImage(input) {
      calls.ingest += 1
      calls.ingestInputs.push(input)
      return { doc: { id: 'new-image', kbId: input.kbId }, duplicate: false, indexed: false }
    },
    async ingestAudio(input) {
      calls.ingest += 1
      calls.ingestInputs.push(input)
      return { doc: { id: 'new-audio', kbId: input.kbId }, duplicate: false, indexed: false }
    },
    async ingestUrl(input) {
      calls.ingest += 1
      calls.ingestInputs.push(input)
      return { doc: { id: 'new-url' }, duplicate: false, indexed: false }
    },
    async ingestZip(input) {
      calls.zip.push(input)
      return {
        total: 2,
        imported: 1,
        duplicate: 1,
        skipped: 0,
        failed: 0,
        entries: [
          { path: 'notes/a.md', docId: 'zip-doc-1', status: 'imported' },
          { path: 'notes/b.md', status: 'duplicate' }
        ]
      }
    },
    async reparseDoc(docId) {
      calls.reparse += 1
      return docs[docId]
    },
    async startTranscribeJob(input) {
      calls.transcribe.push(input)
      if (input.docId !== undefined) return { jobId: 'job-transcribe-doc' }
      return { jobId: 'job-transcribe-kb' }
    },
    async startPdfVisionReparseJob(docId) {
      calls.visionReparse.push(docId)
      return { jobId: 'job-vision-reparse' }
    },
    async deleteDoc(docId) {
      calls.remove += 1
      return { deleted: true, removedDocs: [docId], removedChunks: 1, removedBlobs: [] }
    },
    async startRebuildIndexJob(kbId) {
      calls.rebuild += 1
      return { jobId: `job-rebuild-${kbId}` }
    },
    async startRebuildVectorsJob(kbId) {
      calls.rebuildVectors.push(kbId)
      return { jobId: `job-vectors-${kbId}` }
    },
    listJobs(filter = {}) {
      calls.jobList.push(filter)
      return jobRecords.filter((job) => (
        (filter.kbId === undefined || job.kbId === filter.kbId) &&
        (filter.kind === undefined || job.kind === filter.kind) &&
        (filter.status === undefined || job.status === filter.status)
      ))
    },
    getJob(jobId) {
      calls.jobGet.push(jobId)
      return jobRecords.find((job) => job.id === jobId)
    },
    async cancelJob(jobId) {
      calls.jobCancel.push(jobId)
      const job = jobRecords.find((record) => record.id === jobId)
      if (job === undefined) return undefined
      return { ok: true, job: { ...job, status: 'cancelled', canCancel: false, finishedAt: 150 } }
    },
    async refreshKbMeta() {},
    async createKb(input) {
      calls.kbCrud.push({ op: 'create', input })
      return { id: 'new-kb-id', name: input.name, description: input.description ?? '', embeddingModel: input.embeddingModel ?? '', embeddingDim: input.embeddingDim ?? 3 }
    },
    async updateKb(kbId, input) {
      calls.kbCrud.push({ op: 'update', kbId, input })
      return { id: kbId, name: input.name ?? KB_REFS[kbId]?.name ?? kbId, description: input.description ?? '', embeddingModel: input.embeddingModel ?? '', embeddingDim: input.embeddingDim ?? 3 }
    },
    async deleteKb(kbId) {
      calls.kbCrud.push({ op: 'delete', kbId })
      return { deleted: true }
    },
    async getEditableDocument(docId) {
      calls.getEditable += 1
      const doc = docs[docId]
      return doc === undefined
        ? undefined
        : { docId, title: doc.title, content: 'raw content', editable: true, source: 'blob' }
    },
    async updateDocContent(input) {
      calls.kbEdit.push(input)
      const doc = docs[input.docId]
      if (doc === undefined) return undefined
      return {
        ...doc,
        title: input.title ?? doc.title,
        status: 'completed',
        error_message: null,
        chunk_count: 1,
        char_count: input.content.length,
        updated_at: 123
      }
    },
    async updateDoc(input) {
      calls.docUpdates.push(input)
      const doc = docs[input.docId]
      if (doc === undefined) return undefined
      return { ...doc, ...(input.title === undefined ? {} : { title: input.title }) }
    },
    async appendDoc(input) {
      calls.docAppends.push(input)
      const doc = docs[input.docId]
      return doc === undefined ? undefined : { ...doc }
    },
    async updateMeta(input) {
      calls.docMeta.push(input)
      const doc = docs[input.docId]
      if (doc === undefined) return undefined
      return {
        ...doc,
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.description === undefined ? {} : { description: input.description }),
        ...(input.transcript === undefined ? {} : { transcript: input.transcript })
      }
    },
    async readDoc(docId, options = {}) {
      calls.reads.push({ docId, options })
      const doc = docs[docId]
      return doc === undefined
        ? undefined
        : { doc, chunks: [], totalChunks: 0, offset: options.offset ?? 0 }
    },
    async backlinks(kbId, target) {
      calls.backlinks.push({ kbId, target })
      return {
        kbId,
        ...(target.docId === undefined ? {} : { targetDocId: target.docId }),
        targetTitle: target.title ?? 'Doc 1',
        backlinks: [{ docId: 'doc9', title: 'Linker', chunkIndex: 0, sectionTitle: '', headingPath: '', snippet: '[[Doc 1]]' }]
      }
    },
    getRules() {
      return currentRules
    },
    getRulesSource() {
      return rulesSource
    },
    async getRulesView() {
      calls.rulesGet += 1
      return {
        rules: currentRules,
        source: rulesSource,
        kbs: [
          { id: 'kb1', name: 'KB One' },
          { id: 'kb2', name: 'KB Two' }
        ]
      }
    },
    async setRules(input) {
      const validated = validateScopeRules(input)
      currentRules = validated
      rulesSource = 'db'
      calls.rulesSet.push(validated)
      return {
        rules: validated,
        source: 'db',
        kbs: [
          { id: 'kb1', name: 'KB One' },
          { id: 'kb2', name: 'KB Two' }
        ]
      }
    },
    docListView(doc) {
      return doc
    },
    store: {
      async getDocument(id) {
        return docs[id]
      }
    }
  }
  return { service, calls }
}

function makeHarness({ level = 5, rules = [], validToken = 'good-token', dynamicRules = false } = {}) {
  const routes = []
  const { service, calls } = makeService()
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
      rules,
      ...(dynamicRules ? { getRules: () => service.getRules() } : {})
    }
  })
  return {
    service,
    calls,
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

test('routes fail closed when unauthenticated or when bearer credentials are invalid', async () => {
  const harness = makeHarness()
  const missing = await harness.call('GET', '/api/kb/overview')
  assert.equal(missing.error?.code, 'UNAUTHORIZED')
  assert.equal(harness.calls.overview.length, 0)

  const invalid = await harness.call('GET', '/api/kb/overview', {
    headers: { authorization: 'Bearer wrong-token' }
  })
  assert.equal(invalid.error?.code, 'UNAUTHORIZED')
  assert.equal(harness.calls.overview.length, 0)

  const authenticated = await harness.call('GET', '/api/kb/overview', {
    headers: { authorization: 'Bearer good-token' }
  })
  assert.equal(authenticated.error, undefined)
  assert.equal(authenticated.res.body.kbs.length, 2)
})

test('routes enforce readableKbs on overview, documents, detail, search, probe and assets (404 for unauthorized assets)', async () => {
  const rules = [
    {
      id: 'webui-limited',
      match: { platform: 'webui' },
      readableKbs: ['kb2'],
      writableKbs: ['kb2'],
      manageableKbs: ['kb2']
    }
  ]
  const harness = makeHarness({ rules, level: 4 })
  const headers = { authorization: 'Bearer good-token' }

  const overview = await harness.call('GET', '/api/kb/overview', { headers })
  assert.equal(overview.error, undefined)
  assert.deepEqual(overview.res.body.kbs.map((kb) => kb.kbId), ['kb2'])
  assert.equal(overview.res.body.activeKbId, 'kb2')

  const deniedDocuments = await harness.call('GET', '/api/kb/documents', { headers, query: { kbId: 'kb1' } })
  assert.equal(deniedDocuments.error?.code, 'NOT_FOUND')
  assert.equal(harness.calls.list, 0)
  const allowedDocuments = await harness.call('GET', '/api/kb/documents', { headers, query: { kbId: 'kb2' } })
  assert.equal(allowedDocuments.error, undefined)

  const deniedDetail = await harness.call('GET', '/api/kb/document/:docId', {
    headers,
    params: { docId: 'doc1' }
  })
  assert.equal(deniedDetail.error?.code, 'NOT_FOUND')
  const allowedDetail = await harness.call('GET', '/api/kb/document/:docId', {
    headers,
    params: { docId: 'doc2' }
  })
  assert.equal(allowedDetail.error, undefined)

  const deniedSearch = await harness.call('GET', '/api/kb/search', {
    headers,
    query: { kbId: 'kb1', query: 'alpha' }
  })
  assert.equal(deniedSearch.error?.code, 'NOT_FOUND')
  assert.equal(harness.calls.search, 0)

  const deniedProbe = await harness.call('GET', '/api/kb/probe', {
    headers,
    query: { kbId: 'kb1', query: 'alpha' }
  })
  assert.equal(deniedProbe.error?.code, 'NOT_FOUND')
  assert.equal(harness.calls.probe, 0)

  const deniedAsset = await harness.call('GET', '/api/kb/:kbId/assets/:assetId', {
    headers,
    params: { kbId: 'kb1', assetId: 'a1' }
  })
  assert.equal(deniedAsset.error?.code, 'NOT_FOUND')
  assert.equal(deniedAsset.res, undefined)

  const allowedAsset = await harness.call('GET', '/api/kb/:kbId/assets/:assetId', {
    headers,
    params: { kbId: 'kb2', assetId: 'a1' }
  })
  assert.equal(allowedAsset.error, undefined)
  assert.ok(allowedAsset.res.body instanceof Uint8Array)
})

test('wildcard search routes through searchMulti with readable catalog scope', async () => {
  const headers = { authorization: 'Bearer good-token' }
  const scoped = makeHarness({
    level: 4,
    rules: [{
      id: 'kb2-only',
      match: { platform: 'webui' },
      readableKbs: ['kb2'],
      writableKbs: ['kb2'],
      manageableKbs: ['kb2']
    }]
  })
  const scopedSearch = await scoped.call('GET', '/api/kb/search', {
    headers,
    query: {
      kbId: '*',
      query: 'alpha',
      k: '20',
      mode: 'keyword',
      asOfDate: '2026-01-01'
    }
  })
  assert.equal(scopedSearch.error, undefined)
  assert.equal(scopedSearch.res.body.kbId, '*')
  assert.equal(scoped.calls.search, 0)
  assert.equal(scoped.calls.searchMulti.length, 1)
  assert.deepEqual(scoped.calls.searchMulti[0].kbIds, ['kb2'])
  assert.equal(scoped.calls.searchMulti[0].input.query, 'alpha')
  assert.equal(scoped.calls.searchMulti[0].input.k, 20)
  assert.equal(scoped.calls.searchMulti[0].input.mode, 'keyword')
  assert.equal(scoped.calls.searchMulti[0].input.asOfDate, '2026-01-01')

  const full = makeHarness({ level: 5 })
  const fullSearch = await full.call('GET', '/api/kb/search', {
    headers,
    query: { kbId: '*', query: 'alpha' }
  })
  assert.equal(fullSearch.error, undefined)
  assert.equal(full.calls.search, 0)
  assert.deepEqual(full.calls.searchMulti[0].kbIds, ['kb1', 'kb2'])

  const none = makeHarness({
    level: 4,
    rules: [{
      id: 'kb2-only',
      match: { platform: 'webui' },
      readableKbs: ['kb2'],
      writableKbs: ['kb2'],
      manageableKbs: ['kb2']
    }]
  })
  none.service.listKbCatalog = () => []
  const missing = await none.call('GET', '/api/kb/search', {
    headers,
    query: { kbId: '*', query: 'alpha' }
  })
  assert.equal(missing.error?.code, 'NOT_FOUND')
  assert.equal(none.calls.searchMulti.length, 0)
})

test('folders route enforces auth/readable scope and documents route forwards folder filter', async () => {
  const headers = { authorization: 'Bearer good-token' }

  const unauthenticated = await makeHarness()
  const deniedFolders = await unauthenticated.call('GET', '/api/kb/folders', { query: { kbId: 'kb1' } })
  assert.equal(deniedFolders.error?.code, 'UNAUTHORIZED')
  assert.equal(unauthenticated.calls.folders.length, 0)

  const scoped = makeHarness({
    level: 4,
    rules: [{
      id: 'kb2-only',
      match: { platform: 'webui' },
      readableKbs: ['kb2'],
      writableKbs: ['kb2'],
      manageableKbs: ['kb2']
    }]
  })
  const hiddenFolders = await scoped.call('GET', '/api/kb/folders', { headers, query: { kbId: 'kb1' } })
  assert.equal(hiddenFolders.error?.code, 'NOT_FOUND')
  assert.equal(scoped.calls.folders.length, 0)
  const allowedFolders = await scoped.call('GET', '/api/kb/folders', { headers, query: { kbId: 'kb2' } })
  assert.equal(allowedFolders.error, undefined)
  assert.deepEqual(allowedFolders.res.body, {
    kbId: 'kb2',
    folders: [
      { path: '设计', directCount: 1, totalCount: 2 },
      { path: '设计/hd2', directCount: 1, totalCount: 1 }
    ],
    totalDocs: 2
  })
  assert.deepEqual(scoped.calls.folders, ['kb2'])

  const fullAccess = makeHarness({ level: 5 })
  const defaultFolders = await fullAccess.call('GET', '/api/kb/folders', { headers })
  assert.equal(defaultFolders.error, undefined)
  assert.equal(defaultFolders.res.body.kbId, 'kb1')
  assert.deepEqual(fullAccess.calls.folders, ['kb1'])

  const filtered = await fullAccess.call('GET', '/api/kb/documents', {
    headers,
    query: { kbId: 'kb1', folder: '设计/hd2', keyword: 'gamma', limit: '10' }
  })
  assert.equal(filtered.error, undefined)
  assert.deepEqual(filtered.res.body, {
    kbId: 'kb1',
    documents: [{ id: 'doc-kb1', title: 'kb1' }],
    total: 2
  })
  assert.deepEqual(fullAccess.calls.listOptions.at(-1), {
    kbId: 'kb1',
    options: { keyword: 'gamma', folder: '设计/hd2', limit: 10 }
  })

  const unfiltered = await fullAccess.call('GET', '/api/kb/documents', {
    headers,
    query: { kbId: 'kb1' }
  })
  assert.equal(unfiltered.error, undefined)
  assert.equal(unfiltered.res.body.total, 2)
  assert.equal('folder' in fullAccess.calls.listOptions.at(-1).options, false)
})

test('knowledge base CRUD routes enforce admin level and manageable scope', async () => {
  const headers = { authorization: 'Bearer good-token' }
  const denied = makeHarness({ level: 3 })
  for (const [method, pattern, params, body] of [
    ['POST', '/api/kb', {}, { name: 'Denied' }],
    ['PATCH', '/api/kb/:kbId', { kbId: 'kb1' }, { name: 'Denied' }],
    ['DELETE', '/api/kb/:kbId', { kbId: 'kb1' }, undefined]
  ]) {
    const result = await denied.call(method, pattern, { headers, params, ...(body === undefined ? {} : { body }) })
    assert.equal(result.error?.code, 'FORBIDDEN')
  }
  assert.equal(denied.calls.kbCrud.length, 0)

  const allowed = makeHarness({ level: 5 })
  const created = await allowed.call('POST', '/api/kb', {
    headers,
    body: { name: 'New KB', description: 'desc', embeddingModel: 'm', embeddingDim: 12 }
  })
  assert.equal(created.error, undefined)
  assert.equal(created.res.body.id, 'new-kb-id')
  assert.deepEqual(allowed.calls.kbCrud[0], {
    op: 'create',
    input: { name: 'New KB', description: 'desc', embeddingModel: 'm', embeddingDim: 12 }
  })

  const updated = await allowed.call('PATCH', '/api/kb/:kbId', {
    headers,
    params: { kbId: 'kb1' },
    body: { name: 'Renamed', description: 'new desc' }
  })
  assert.equal(updated.error, undefined)
  assert.equal(updated.res.body.name, 'Renamed')
  assert.equal(allowed.calls.kbCrud[1].op, 'update')

  const removed = await allowed.call('DELETE', '/api/kb/:kbId', {
    headers,
    params: { kbId: 'kb1' }
  })
  assert.equal(removed.error, undefined)
  assert.deepEqual(removed.res.body, { deleted: true })
  assert.equal(allowed.calls.kbCrud[2].op, 'delete')

  const scoped = makeHarness({
    level: 4,
    rules: [{ id: 'kb2-only', match: { platform: 'webui' }, readableKbs: ['kb2'], writableKbs: ['kb2'], manageableKbs: ['kb2'] }]
  })
  const outOfScope = await scoped.call('PATCH', '/api/kb/:kbId', {
    headers,
    params: { kbId: 'kb1' },
    body: { name: 'Out of scope' }
  })
  assert.equal(outOfScope.error?.code, 'FORBIDDEN')
  assert.equal(scoped.calls.kbCrud.length, 0)
})

test('document edit routes enforce auth/manageable/readable and forward edit payloads', async () => {
  const headers = { authorization: 'Bearer good-token' }

  const denied = makeHarness({ level: 3 })
  const deniedPatch = await denied.call('PATCH', '/api/kb/document/:docId', {
    headers,
    params: { docId: 'doc1' },
    body: { title: 'Nope', content: 'blocked' }
  })
  assert.equal(deniedPatch.error?.code, 'FORBIDDEN')
  assert.equal(denied.calls.kbEdit.length, 0)
  assert.equal(denied.calls.rulesGet + denied.calls.rulesSet.length, 0)

  const allowed = makeHarness({ level: 5 })
  const raw = await allowed.call('GET', '/api/kb/document/:docId/raw', {
    headers,
    params: { docId: 'doc1' }
  })
  assert.equal(raw.error, undefined)
  assert.equal(raw.res.body.content, 'raw content')
  assert.equal(raw.res.body.editable, true)

  const invalid = await allowed.call('PATCH', '/api/kb/document/:docId', {
    headers,
    params: { docId: 'doc1' },
    body: { content: '   ' }
  })
  assert.equal(invalid.error?.code, 'INVALID_ARGUMENT')
  assert.equal(allowed.calls.kbEdit.length, 0)

  const updated = await allowed.call('PATCH', '/api/kb/document/:docId', {
    headers,
    params: { docId: 'doc1' },
    body: { title: 'Edited Title', content: '# Edited\n\nnew content' }
  })
  assert.equal(updated.error, undefined)
  assert.equal(updated.res.body.ok, true)
  assert.equal(updated.res.body.doc.title, 'Edited Title')
  assert.equal(allowed.calls.kbEdit.length, 1)
  assert.deepEqual(allowed.calls.kbEdit[0], {
    docId: 'doc1',
    title: 'Edited Title',
    content: '# Edited\n\nnew content'
  })

  const scoped = makeHarness({
    level: 4,
    rules: [{
      id: 'kb2-only',
      match: { platform: 'webui' },
      readableKbs: ['kb2'],
      writableKbs: ['kb2'],
      manageableKbs: ['kb2']
    }]
  })
  const hiddenRaw = await scoped.call('GET', '/api/kb/document/:docId/raw', {
    headers,
    params: { docId: 'doc1' }
  })
  assert.equal(hiddenRaw.error?.code, 'NOT_FOUND')
  const hiddenPatch = await scoped.call('PATCH', '/api/kb/document/:docId', {
    headers,
    params: { docId: 'doc1' },
    body: { content: 'no access' }
  })
  assert.equal(hiddenPatch.error?.code, 'FORBIDDEN')
  assert.equal(scoped.calls.kbEdit.length, 0)
})

test('rules routes require fail-closed admin access, validate payloads and apply dynamically', async () => {
  const headers = { authorization: 'Bearer good-token' }

  const denied = makeHarness({ level: 3 })
  const deniedGet = await denied.call('GET', '/api/kb/rules', { headers })
  assert.equal(deniedGet.error?.code, 'FORBIDDEN')
  const deniedPut = await denied.call('PUT', '/api/kb/rules', {
    headers,
    body: { rules: [] }
  })
  assert.equal(deniedPut.error?.code, 'FORBIDDEN')
  assert.equal(denied.calls.rulesGet, 0)
  assert.equal(denied.calls.rulesSet.length, 0)

  const level4NoWildcard = makeHarness({ level: 4 })
  const noAcl = await level4NoWildcard.call('GET', '/api/kb/rules', { headers })
  assert.equal(noAcl.error?.code, 'FORBIDDEN')

  const allowed = makeHarness({
    level: 5,
    dynamicRules: true
  })
  const loaded = await allowed.call('GET', '/api/kb/rules', { headers })
  assert.equal(loaded.error, undefined)
  assert.equal(loaded.res.body.source, 'config')
  assert.deepEqual(loaded.res.body.rules, [])

  const invalid = await allowed.call('PUT', '/api/kb/rules', {
    headers,
    body: { rules: [{ id: 'bad', match: { minLevel: 9 } }] }
  })
  assert.equal(invalid.error?.code, 'INVALID_ARGUMENT')
  assert.equal(allowed.calls.rulesSet.length, 0)

  const nextRules = [{
    id: 'webui-readers',
    match: { scene: 'all', platform: 'webui', minLevel: 4 },
    defaultKb: 'kb1',
    readableKbs: ['kb1'],
    writableKbs: [],
    manageableKbs: []
  }]
  const saved = await allowed.call('PUT', '/api/kb/rules', {
    headers,
    body: { rules: nextRules }
  })
  assert.equal(saved.error, undefined)
  assert.equal(saved.res.body.source, 'db')
  assert.deepEqual(saved.res.body.rules.map((rule) => rule.id), ['webui-readers'])
  assert.equal(allowed.calls.rulesSet.length, 1)

  // Owner stays default-open after restrictive rules go live: no lockout.
  const afterLive = await allowed.call('GET', '/api/kb/rules', { headers })
  assert.equal(afterLive.error, undefined)
  assert.deepEqual(afterLive.res.body.rules.map((rule) => rule.id), ['webui-readers'])
  const kb2AllowedAfterLive = await allowed.call('GET', '/api/kb/documents', {
    headers,
    query: { kbId: 'kb2' }
  })
  assert.equal(kb2AllowedAfterLive.error, undefined)
  const kb1Allowed = await allowed.call('GET', '/api/kb/documents', {
    headers,
    query: { kbId: 'kb1' }
  })
  assert.equal(kb1Allowed.error, undefined)
  const resaved = await allowed.call('PUT', '/api/kb/rules', {
    headers,
    body: { rules: nextRules }
  })
  assert.equal(resaved.error, undefined)
  assert.equal(allowed.calls.rulesSet.length, 2)

  // The same restrictive rules still constrain a non-owner admin (level 4).
  const restrictedAdmin = makeHarness({ level: 4, rules: nextRules })
  const restrictedGet = await restrictedAdmin.call('GET', '/api/kb/rules', { headers })
  assert.equal(restrictedGet.error?.code, 'FORBIDDEN')
  const restrictedKb2 = await restrictedAdmin.call('GET', '/api/kb/documents', {
    headers,
    query: { kbId: 'kb2' }
  })
  assert.equal(restrictedKb2.error?.code, 'NOT_FOUND')
})

test('owner level 5 with restrictive rules keeps full knowledge base and rules access', async () => {
  const headers = { authorization: 'Bearer good-token' }
  const restrictive = [{
    id: 'owner-restrict',
    match: { scene: 'all', platform: 'webui', minLevel: 4 },
    defaultKb: 'kb2',
    readableKbs: ['kb2'],
    writableKbs: [],
    manageableKbs: []
  }]
  const owner = makeHarness({ level: 5, rules: restrictive })

  const overview = await owner.call('GET', '/api/kb/overview', { headers })
  assert.equal(overview.error, undefined)
  assert.deepEqual(overview.res.body.kbs.map((kb) => kb.kbId), ['kb1', 'kb2'])

  const documentsKb1 = await owner.call('GET', '/api/kb/documents', {
    headers,
    query: { kbId: 'kb1' }
  })
  assert.equal(documentsKb1.error, undefined)
  const documentsKb2 = await owner.call('GET', '/api/kb/documents', {
    headers,
    query: { kbId: 'kb2' }
  })
  assert.equal(documentsKb2.error, undefined)

  const rules = await owner.call('GET', '/api/kb/rules', { headers })
  assert.equal(rules.error, undefined)
  const saved = await owner.call('PUT', '/api/kb/rules', {
    headers,
    body: {
      rules: [{
        id: 'webui-readers',
        match: { scene: 'all', platform: 'webui', minLevel: 4 },
        readableKbs: ['kb1'],
        writableKbs: [],
        manageableKbs: []
      }]
    }
  })
  assert.equal(saved.error, undefined)
  assert.equal(owner.calls.rulesSet.length, 1)

  const limited = makeHarness({ level: 4, rules: restrictive })
  const limitedOverview = await limited.call('GET', '/api/kb/overview', { headers })
  assert.equal(limitedOverview.error, undefined)
  assert.deepEqual(limitedOverview.res.body.kbs.map((kb) => kb.kbId), ['kb2'])
  const limitedRules = await limited.call('GET', '/api/kb/rules', { headers })
  assert.equal(limitedRules.error?.code, 'FORBIDDEN')
})

test('rule-options route mirrors rules authorization and returns bounded options', async () => {
  const headers = { authorization: 'Bearer good-token' }

  const denied = makeHarness({ level: 3 })
  const deniedGet = await denied.call('GET', '/api/kb/rule-options', { headers })
  assert.equal(deniedGet.error?.code, 'FORBIDDEN')
  assert.equal(denied.calls.rulesGet, 0)

  const level4NoWildcard = makeHarness({ level: 4 })
  const noAcl = await level4NoWildcard.call('GET', '/api/kb/rule-options', { headers })
  assert.equal(noAcl.error?.code, 'FORBIDDEN')

  const allowed = makeHarness({ level: 5 })
  const loaded = await allowed.call('GET', '/api/kb/rule-options', { headers })
  assert.equal(loaded.error, undefined)
  assert.deepEqual(loaded.res.body.options, {
    platforms: [],
    guilds: [],
    users: [],
    kbs: [
      { id: 'kb1', name: 'KB One' },
      { id: 'kb2', name: 'KB Two' }
    ]
  })
  assert.equal(allowed.calls.rulesGet, 1)
})

test('routes enforce requireActionLevel(4) on write/manage endpoints and scope writable/manageable lists', async () => {
  const deniedHarness = makeHarness({ level: 3 })
  const headers = { authorization: 'Bearer good-token' }
  const deniedIngest = await deniedHarness.call('POST', '/api/kb/ingest/text', {
    headers,
    body: { kbId: 'kb1', title: 'Denied', content: 'content' }
  })
  assert.equal(deniedIngest.error?.code, 'FORBIDDEN')
  assert.equal(deniedHarness.calls.ingest, 0)

  const deniedRebuild = await deniedHarness.call('POST', '/api/kb/rebuild', {
    headers,
    body: { kbId: 'kb1' }
  })
  assert.equal(deniedRebuild.error?.code, 'FORBIDDEN')
  assert.equal(deniedHarness.calls.rebuild, 0)

  const deniedRebuildVectors = await deniedHarness.call('POST', '/api/kb/rebuild-vectors', {
    headers,
    body: { kbId: 'kb1' }
  })
  assert.equal(deniedRebuildVectors.error?.code, 'FORBIDDEN')
  assert.equal(deniedHarness.calls.rebuildVectors.length, 0)

  const deniedDelete = await deniedHarness.call('DELETE', '/api/kb/document/:docId', {
    headers,
    params: { docId: 'doc1' }
  })
  assert.equal(deniedDelete.error?.code, 'FORBIDDEN')
  assert.equal(deniedHarness.calls.remove, 0)

  const rules = [
    {
      id: 'webui-kb2',
      match: { platform: 'webui' },
      readableKbs: ['kb2'],
      writableKbs: ['kb2'],
      manageableKbs: ['kb2']
    }
  ]
  const allowedHarness = makeHarness({ rules, level: 4 })
  const deniedByScope = await allowedHarness.call('POST', '/api/kb/ingest/text', {
    headers,
    body: { kbId: 'kb1', title: 'Out of scope', content: 'content' }
  })
  assert.equal(deniedByScope.error?.code, 'FORBIDDEN')
  assert.equal(allowedHarness.calls.ingest, 0)

  const allowedIngest = await allowedHarness.call('POST', '/api/kb/ingest/text', {
    headers,
    body: { kbId: 'kb2', title: 'Allowed', content: 'content' }
  })
  assert.equal(allowedIngest.error, undefined)
  assert.equal(allowedHarness.calls.ingest, 1)

  const allowedRebuild = await allowedHarness.call('POST', '/api/kb/rebuild', {
    headers,
    body: { kbId: 'kb2' }
  })
  assert.equal(allowedRebuild.error, undefined)
  assert.deepEqual(allowedRebuild.res.body, { jobId: 'job-rebuild-kb2' })
  assert.equal(allowedHarness.calls.rebuild, 1)

  const deniedByScopeRebuildVectors = await allowedHarness.call('POST', '/api/kb/rebuild-vectors', {
    headers,
    body: { kbId: 'kb1' }
  })
  assert.equal(deniedByScopeRebuildVectors.error?.code, 'FORBIDDEN')
  assert.equal(allowedHarness.calls.rebuildVectors.length, 0)

  const allowedRebuildVectors = await allowedHarness.call('POST', '/api/kb/rebuild-vectors', {
    headers,
    body: { kbId: 'kb2' }
  })
  assert.equal(allowedRebuildVectors.error, undefined)
  assert.deepEqual(allowedRebuildVectors.res.body, { jobId: 'job-vectors-kb2' })
  assert.deepEqual(allowedHarness.calls.rebuildVectors, ['kb2'])

  const allowedDelete = await allowedHarness.call('DELETE', '/api/kb/document/:docId', {
    headers,
    params: { docId: 'doc2' }
  })
  assert.equal(allowedDelete.error, undefined)
  assert.equal(allowedHarness.calls.remove, 1)

  const defaultKbHarness = makeHarness()
  const defaultRebuildVectors = await defaultKbHarness.call('POST', '/api/kb/rebuild-vectors', {
    headers,
    body: {}
  })
  assert.equal(defaultRebuildVectors.error, undefined)
  assert.deepEqual(defaultRebuildVectors.res.body, { jobId: 'job-vectors-kb1' })
  assert.deepEqual(defaultKbHarness.calls.rebuildVectors, ['kb1'])
})

test('kb_write forwards mixed text+images and pure image inputs to the service', async () => {
  const permissions = {
    async levelOf() {
      return 5
    }
  }
  const ctx = {
    get(name) {
      if (name === 'permissions') return permissions
      return undefined
    }
  }
  let lastText
  let lastImage
  const service = {
    store: { async getDocument() { return undefined } },
    kbAccessRef(id) {
      return { id, name: 'Research' }
    },
    async refreshKbMeta() {},
    listKbCatalog() {
      return [{ id: 'kb1', name: 'Research', description: '' }]
    },
    docListView(doc) {
      return doc
    },
    async ingestText(input) {
      lastText = input
      return { duplicate: false, indexed: false, doc: { id: 'mixed-doc', kbId: input.kbId } }
    },
    async ingestImage(input) {
      lastImage = input
      return {
        duplicate: false,
        indexed: false,
        doc: { id: input.id ?? `image-${input.caption ?? 'solo'}`, kbId: input.kbId }
      }
    }
  }
  const config = {
    knowledgeBaseId: 'kb1',
    publicKbs: [],
    mediaDir: '',
    extraRoots: [],
    toolPrefix: 'kb_',
    rules: [
      {
        id: 'test-owner',
        match: { platform: 'test', userId: 'u1' },
        readableKbs: ['Research'],
        writableKbs: ['Research'],
        manageableKbs: ['Research']
      }
    ]
  }
  const tools = buildKbTools({ ctx, service, config })
  const write = tools.find((tool) => tool.name === 'kb_write')
  assert.ok(write !== undefined)
  const call = {
    location: { isDirect: true, platform: 'test', user: 'u1' },
    actor: { user: 'u1' }
  }

  const mixed = await write.run(
    {
      action: 'ingest_text',
      kb_id: 'kb1',
      title: 'Mixed',
      content: 'Hello world',
      images: [{ base64: 'iVBORw0KGgo=', caption: 'inline caption' }]
    },
    call
  )
  assert.equal(mixed.doc.id, 'mixed-doc')
  assert.equal(lastText.images.length, 1)
  assert.equal(lastText.images[0].base64, 'iVBORw0KGgo=')
  assert.equal(lastText.images[0].caption, 'inline caption')

  const onlyImages = await write.run(
    {
      action: 'ingest_text',
      kb_id: 'kb1',
      images: [{ base64: 'iVBORw0KGgo=', caption: 'only image' }]
    },
    call
  )
  assert.equal(onlyImages.doc.id, 'mixed-doc')
  assert.equal(lastText.content, '')
  assert.equal(lastText.images.length, 1)

  const pure = await write.run(
    { action: 'ingest_image', kb_id: 'kb1', base64: 'iVBORw0KGgo=', caption: 'solo', title: 'Solo' },
    call
  )
  assert.equal(pure.duplicate, false)
  assert.equal(lastImage.base64, 'iVBORw0KGgo=')
  assert.equal(lastImage.caption, 'solo')
  assert.equal(lastImage.title, 'Solo')

  const batch = await write.run(
    {
      action: 'ingest_image',
      kb_id: 'kb1',
      images: [
        { base64: 'AAAA', caption: 'first' },
        { base64: 'BBBB', caption: 'second' }
      ]
    },
    call
  )
  assert.equal(batch.results.length, 2)
  assert.equal(lastImage.caption, 'second')
})

test('kb_manage enforces level 4 on delete/reparse/rebuild and propagates PermissionError', async () => {
  let level = 3
  const calls = { rebuild: 0, reparse: 0, remove: 0, ingest: 0 }
  const permissions = {
    async levelOf() {
      return level
    }
  }
  const ctx = {
    get(name) {
      if (name === 'permissions') return permissions
      return undefined
    }
  }
  const docs = {
    doc1: { id: 'doc1', kb_id: 'kb1', title: 'Doc One' }
  }
  const service = {
    store: {
      async getDocument(id) {
        return docs[id]
      }
    },
    kbAccessRef(id) {
      return { id, name: id === 'kb1' ? 'Research' : id }
    },
    listKbCatalog() {
      return [{ id: 'kb1', name: 'Research', description: '' }]
    },
    docListView(doc) {
      return doc
    },
    async startRebuildIndexJob() {
      calls.rebuild += 1
      return { jobId: 'job-local-rebuild' }
    },
    async reparseDoc(id) {
      calls.reparse += 1
      return docs[id]
    },
    async deleteDoc() {
      calls.remove += 1
      return { deleted: true, removedDocs: ['doc1'], removedChunks: 1, removedBlobs: [] }
    },
    async ingestText(input) {
      calls.ingest += 1
      return { duplicate: false, indexed: false, doc: { id: 'new-doc', kbId: input.kbId } }
    }
  }
  const config = {
    knowledgeBaseId: 'kb1',
    publicKbs: [],
    mediaDir: '',
    extraRoots: [],
    toolPrefix: 'kb_',
    rules: [
      {
        id: 'chat-owner',
        match: { platform: 'test', userId: 'u1' },
        readableKbs: ['Research'],
        writableKbs: ['Research'],
        manageableKbs: ['Research']
      }
    ]
  }
  const tools = buildKbTools({ ctx, service, config })
  const manage = tools.find((tool) => tool.name === 'kb_manage')
  const write = tools.find((tool) => tool.name === 'kb_write')
  assert.ok(manage !== undefined)
  assert.ok(write !== undefined)
  const call = {
    location: { isDirect: true, platform: 'test', user: 'u1' },
    actor: { user: 'u1' }
  }

  for (const input of [
    { action: 'delete_doc', doc_id: 'doc1' },
    { action: 'reparse', doc_id: 'doc1' },
    { action: 'rebuild_index', kb_id: 'kb1' }
  ]) {
    await assert.rejects(
      manage.run(input, call),
      (error) => error instanceof PermissionError && error.name === 'PermissionError'
    )
  }
  assert.equal(calls.rebuild, 0)
  assert.equal(calls.reparse, 0)
  assert.equal(calls.remove, 0)
  assert.equal(calls.ingest, 0)

  level = 4
  await assert.rejects(
    manage.run({ action: 'delete_doc', doc_id: 'doc1' }, { ...call, location: { platform: 'test', isDirect: false }, actor: { user: 'u1' } }),
    (error) => error instanceof PermissionError
  )
  const rebuilt = await manage.run({ action: 'rebuild_index', kb_id: 'kb1' }, call)
  assert.deepEqual(rebuilt, { jobId: 'job-local-rebuild' })
  const reparsed = await manage.run({ action: 'reparse', doc_id: 'doc1' }, call)
  assert.equal(reparsed.ok, true)
  assert.equal(calls.rebuild, 1)
  assert.equal(calls.reparse, 1)

  const writeResult = await write.run(
    { action: 'ingest_text', kb_id: 'kb1', title: 'Write', content: 'content' },
    call
  )
  // Name-based writable ACL allows the KB because catalog name Research matches.
  assert.equal(writeResult.duplicate, false)
  assert.equal(calls.ingest, 1)
})

test('kb_read search returns compact cross-KB hits with kbName and no debug fields', async () => {
  const permissions = {
    async levelOf() {
      return 5
    }
  }
  const ctx = {
    get(name) {
      if (name === 'permissions') return permissions
      return undefined
    }
  }
  const searchCalls = []
  const multiResult = {
    kbId: '*',
    searched_kb_ids: ['kb1', 'kb2'],
    query: 'alpha beta',
    terms: ['alpha', 'beta'],
    mode: 'hybrid',
    degraded: false,
    hits: [
      {
        chunkId: 'c1',
        docId: 'd1',
        kbId: 'kb1',
        title: 'Alpha Doc',
        docKind: 'image',
        assetUrl: '/api/kb/kb1/assets/d1',
        assetIds: ['a1', 'a2'],
        docDate: '2026-01-01',
        effectiveFrom: null,
        effectiveUntil: null,
        chunkIndex: 0,
        sectionTitle: 'Alpha Section',
        headingPath: 'Intro > Alpha Section',
        headingLevel: 2,
        pageNo: null,
        contextPrefix: '[legacy prefix]',
        snippet: 'alpha beta snippet',
        bm25Score: 2.5,
        bm25Rank: 1,
        bm25MatchedTerms: 2,
        vectorScore: 0.25,
        vectorRank: 2,
        rrfScore: 0.03,
        rerankScore: 0.9,
        degraded: false
      },
      {
        chunkId: 'c2',
        docId: 'd2',
        kbId: 'kb2',
        title: 'Beta Doc',
        docKind: 'text',
        assetUrl: '',
        assetIds: [],
        docDate: null,
        effectiveFrom: '2025-01-01',
        effectiveUntil: '2026-01-01',
        chunkIndex: 3,
        sectionTitle: '',
        headingPath: '',
        headingLevel: 1,
        pageNo: 4,
        contextPrefix: '[legacy prefix]',
        snippet: 'beta snippet',
        bm25Score: null,
        bm25Rank: null,
        bm25MatchedTerms: null,
        vectorScore: null,
        vectorRank: 1,
        rrfScore: 0.02,
        degraded: true
      }
    ]
  }
  const service = {
    store: { async getDocument() { return undefined } },
    kbAccessRef(id) {
      return { id, name: id === 'kb1' ? 'KB One' : 'KB Two' }
    },
    async refreshKbMeta() {},
    listKbCatalog() {
      return [
        { id: 'kb1', name: 'KB One', description: '' },
        { id: 'kb2', name: 'KB Two', description: '' }
      ]
    },
    async searchMulti(kbIds, input) {
      searchCalls.push({ kbIds: [...kbIds], input })
      return multiResult
    },
    async search(input) {
      return {
        kbId: input.kbId,
        query: input.query,
        terms: ['alpha'],
        mode: 'keyword',
        degraded: false,
        hits: [
          {
            chunkId: 's1',
            docId: 'd9',
            kbId: 'kb1',
            title: 'Single Doc',
            docKind: 'text',
            docDate: null,
            effectiveFrom: null,
            effectiveUntil: null,
            chunkIndex: 1,
            sectionTitle: '',
            headingPath: '',
            headingLevel: 1,
            pageNo: null,
            contextPrefix: '[single legacy]',
            snippet: 'alpha snippet',
            bm25Score: 1,
            bm25Rank: 1,
            bm25MatchedTerms: 1,
            vectorScore: null,
            vectorRank: null,
            rrfScore: 0.01,
            degraded: false
          }
        ]
      }
    }
  }
  const config = {
    knowledgeBaseId: 'kb1',
    publicKbs: [],
    mediaDir: '',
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
  const tools = buildKbTools({ ctx, service, config })
  const read = tools.find((tool) => tool.name === 'kb_read')
  assert.ok(read !== undefined)
  const call = {
    location: { isDirect: true, platform: 'test', user: 'u1' },
    actor: { user: 'u1' }
  }

  const crossKb = await read.run({ action: 'search', query: 'alpha beta' }, call)
  assert.equal(searchCalls.length, 1)
  assert.deepEqual(searchCalls[0].kbIds, ['kb1', 'kb2'])
  assert.equal(searchCalls[0].input.query, 'alpha beta')
  assert.equal(crossKb.kbId, '*')
  assert.deepEqual(crossKb.searched_kb_ids, ['kb1', 'kb2'])
  assert.equal(crossKb.hits.length, 2)

  const first = crossKb.hits[0]
  assert.equal(first.kbName, 'KB One')
  assert.equal(first.docKind, 'image')
  assert.equal(first.assetUrl, '/api/kb/kb1/assets/d1')
  assert.deepEqual(first.assetIds, ['a1', 'a2'])
  assert.equal(first.headingPath, 'Intro > Alpha Section')
  assert.equal(first.sectionTitle, 'Alpha Section')
  assert.equal(first.docDate, '2026-01-01')
  assert.equal(first.pageNo, undefined)
  assert.equal(first.bm25Score, 2.5)
  assert.equal(first.vectorScore, 0.25)
  assert.equal(first.rerankScore, 0.9)
  for (const field of [
    'contextPrefix',
    'bm25Rank',
    'vectorRank',
    'bm25MatchedTerms',
    'effectiveFrom',
    'effectiveUntil',
    'degraded',
    'headingLevel',
    'pageNo',
    'rerank_score'
  ]) {
    assert.equal(Object.hasOwn(first, field), false, `unexpected field ${field}`)
  }

  const second = crossKb.hits[1]
  assert.equal(second.kbName, 'KB Two')
  assert.equal(second.docKind, 'text')
  assert.equal(second.pageNo, 4)
  for (const field of ['headingPath', 'sectionTitle', 'docDate', 'bm25Score', 'vectorScore', 'rerankScore', 'contextPrefix', 'assetUrl', 'assetIds']) {
    assert.equal(Object.hasOwn(second, field), false, `unexpected field ${field}`)
  }
  for (const hit of crossKb.hits) {
    for (const value of Object.values(hit)) {
      assert.notEqual(value, null)
    }
  }
  const serialized = JSON.stringify(crossKb)
  assert.equal(serialized.includes('contextPrefix'), false)
  assert.equal(serialized.includes('legacy prefix'), false)

  const single = await read.run({ action: 'search', query: 'alpha', kb_id: 'kb1' }, call)
  assert.equal(single.hits.length, 1)
  assert.equal(single.hits[0].docKind, 'text')
  assert.equal('kbName' in single.hits[0], false)
  assert.equal(Object.hasOwn(single.hits[0], 'contextPrefix'), false)

  service.searchMulti = async () => ({ ...multiResult, searched_kb_ids: [], hits: [] })
  await assert.rejects(
    read.run({ action: 'search', query: 'alpha beta' }, call),
    (error) => error instanceof PermissionError
  )
})

test('settings routes require admin level 4 and forward GET/PATCH payloads', async () => {
  const headers = { authorization: 'Bearer good-token' }

  const denied = makeHarness({ level: 3 })
  const deniedGet = await denied.call('GET', '/api/kb/settings', { headers })
  assert.equal(deniedGet.error?.code, 'FORBIDDEN')
  assert.equal(denied.calls.settingsGet, 0)
  const deniedPatch = await denied.call('PATCH', '/api/kb/settings', {
    headers,
    body: { vectorAutoEnabled: false }
  })
  assert.equal(deniedPatch.error?.code, 'FORBIDDEN')
  assert.equal(denied.calls.settingsSet.length, 0)

  const allowed = makeHarness({ level: 4 })
  const loaded = await allowed.call('GET', '/api/kb/settings', { headers })
  assert.equal(loaded.error, undefined)
  assert.equal(loaded.res.body.settings.vectorAutoEnabled, true)
  assert.equal(allowed.calls.settingsGet, 1)

  const patched = await allowed.call('PATCH', '/api/kb/settings', {
    headers,
    body: { vectorAutoEnabled: false, audioMaxMb: 10 }
  })
  assert.equal(patched.error, undefined)
  assert.deepEqual(allowed.calls.settingsSet, [{ vectorAutoEnabled: false, audioMaxMb: 10 }])
  assert.deepEqual(patched.res.body.settings, { vectorAutoEnabled: false, audioMaxMb: 10 })
})

test('EG2 status and probe routes require admin level 4 and return sanitized status views', async () => {
  const headers = { authorization: 'Bearer good-token' }

  const denied = makeHarness({ level: 3 })
  const deniedStatus = await denied.call('GET', '/api/kb/eg2/status', { headers })
  assert.equal(deniedStatus.error?.code, 'FORBIDDEN')
  assert.equal(denied.calls.eg2Status.length, 0)
  const deniedProbe = await denied.call('POST', '/api/kb/eg2/probe', { headers })
  assert.equal(deniedProbe.error?.code, 'FORBIDDEN')
  assert.equal(denied.calls.eg2Probe, 0)

  const allowed = makeHarness({ level: 4 })
  const status = await allowed.call('GET', '/api/kb/eg2/status', { headers })
  assert.equal(status.error, undefined)
  assert.equal(allowed.calls.eg2Status.length, 1)
  assert.deepEqual(status.res.body, { status: EG2_STATUS_VIEW })
  assert.equal(Object.hasOwn(status.res.body.status, 'apiKey'), false)
  assert.equal(JSON.stringify(status.res.body).includes('apiKey"'), false)

  const probe = await allowed.call('POST', '/api/kb/eg2/probe', { headers })
  assert.equal(probe.error, undefined)
  assert.equal(allowed.calls.eg2Probe, 1)
  assert.deepEqual(probe.res.body, { status: EG2_STATUS_VIEW })
  assert.equal(Object.hasOwn(probe.res.body.status, 'apiKey'), false)
})

test('EG2 test and sync-framework-embed routes require admin level 4, validate bodies and return direct results', async () => {
  const headers = { authorization: 'Bearer good-token' }

  const denied = makeHarness({ level: 3 })
  const deniedTest = await denied.call('POST', '/api/kb/eg2/test', {
    headers,
    body: { topology: 'single', textUrl: 'http://127.0.0.1:18099' }
  })
  assert.equal(deniedTest.error?.code, 'FORBIDDEN')
  assert.equal(denied.calls.eg2Test.length, 0)
  const deniedSync = await denied.call('POST', '/api/kb/eg2/sync-framework-embed', {
    headers,
    body: { confirm: true }
  })
  assert.equal(deniedSync.error?.code, 'FORBIDDEN')
  assert.equal(denied.calls.eg2Sync.length, 0)

  const allowed = makeHarness({ level: 4 })
  const tested = await allowed.call('POST', '/api/kb/eg2/test', {
    headers,
    body: { topology: 'single', textUrl: 'http://127.0.0.1:18099', apiKey: 'candidate-secret' }
  })
  assert.equal(tested.error, undefined)
  assert.deepEqual(allowed.calls.eg2Test, [
    { topology: 'single', textUrl: 'http://127.0.0.1:18099', apiKey: 'candidate-secret' }
  ])
  assert.equal(tested.res.body.ok, true)
  assert.equal(tested.res.body.topology, 'single')
  assert.equal(tested.res.body.dimension, 768)
  assert.equal(tested.res.body.nodes[0].role, 'single')
  assert.equal(JSON.stringify(tested.res.body).includes('candidate-secret'), false)

  const invalidTopology = await allowed.call('POST', '/api/kb/eg2/test', {
    headers,
    body: { topology: 'triple' }
  })
  assert.equal(invalidTopology.error?.code, 'INVALID_ARGUMENT')

  const missingConfirm = await allowed.call('POST', '/api/kb/eg2/sync-framework-embed', {
    headers,
    body: {}
  })
  assert.equal(missingConfirm.error?.code, 'INVALID_ARGUMENT')
  const falseConfirm = await allowed.call('POST', '/api/kb/eg2/sync-framework-embed', {
    headers,
    body: { confirm: false }
  })
  assert.equal(falseConfirm.error?.code, 'INVALID_ARGUMENT')
  assert.equal(allowed.calls.eg2Sync.length, 2)

  const synced = await allowed.call('POST', '/api/kb/eg2/sync-framework-embed', {
    headers,
    body: { confirm: true }
  })
  assert.equal(synced.error, undefined)
  assert.deepEqual(allowed.calls.eg2Sync.at(-1), { confirm: true })
  assert.deepEqual(synced.res.body, {
    supported: true,
    synced: true,
    providerId: 'chatluna-provider-eg2-local',
    modelAddress: 'eg2-local:embeddinggemma-2',
    previousEmbedModel: 'xfyun:xop3qwen8bembedding',
    reason: null
  })
})

test('POST /api/kb/search/multimodal dispatches validated media and enforces readable ACL', async () => {
  const headers = { authorization: 'Bearer good-token' }
  const full = makeHarness({ level: 5 })
  const pngUri = dataUri('image/png', PNG_BYTES)
  const wavUri = dataUri('audio/wav', WAV_BYTES)

  const singleImage = await full.call('POST', '/api/kb/search/multimodal', {
    headers,
    body: { kbId: 'kb1', query: 'alpha', image: pngUri }
  })
  assert.equal(singleImage.error, undefined)
  const singleInput = full.calls.searchSingle.at(-1)
  assert.equal(singleInput.kbId, 'kb1')
  assert.equal(singleInput.query, 'alpha')
  assert.equal(singleInput.queryAudio, undefined)
  assert.equal(singleInput.queryImage.mime, 'image/png')
  assert.ok(singleInput.queryImage.bytes instanceof Uint8Array)
  assert.deepEqual([...singleInput.queryImage.bytes], [...PNG_BYTES])
  assert.equal(singleImage.res.body.kbId, 'kb1')
  assert.equal(singleImage.res.body.query, 'alpha')

  const singleAudio = await full.call('POST', '/api/kb/search/multimodal', {
    headers,
    body: { kbId: 'kb1', audio: wavUri }
  })
  assert.equal(singleAudio.error, undefined)
  const audioInput = full.calls.searchSingle.at(-1)
  assert.equal(audioInput.query, '')
  assert.equal(audioInput.queryImage, undefined)
  assert.equal(audioInput.queryAudio.mime, 'audio/wav')
  assert.deepEqual([...audioInput.queryAudio.bytes], [...WAV_BYTES])

  const multi = await full.call('POST', '/api/kb/search/multimodal', {
    headers,
    body: { kbIds: ['kb1', 'kb2'], query: 'cross', image: pngUri }
  })
  assert.equal(multi.error, undefined)
  assert.equal(full.calls.searchMulti.length, 1)
  assert.deepEqual(full.calls.searchMulti[0].kbIds, ['kb1', 'kb2'])
  assert.equal(full.calls.searchMulti[0].input.query, 'cross')
  assert.equal(full.calls.searchMulti[0].input.queryImage.mime, 'image/png')
  assert.deepEqual(multi.res.body.searched_kb_ids, ['kb1', 'kb2'])

  const offlineResult = {
    kbId: 'kb1',
    query: '',
    terms: [],
    mode: 'keyword',
    degraded: true,
    hits: [],
    multimodal: { mode: 'text_fallback', code: 'multimodal_query_node_offline' }
  }
  full.service.search = async () => offlineResult
  const offline = await full.call('POST', '/api/kb/search/multimodal', {
    headers,
    body: { kbId: 'kb1', image: pngUri }
  })
  assert.equal(offline.error, undefined)
  assert.deepEqual(offline.res.body, offlineResult)

  const scoped = makeHarness({
    level: 4,
    rules: [{
      id: 'kb2-only',
      match: { platform: 'webui' },
      readableKbs: ['kb2'],
      writableKbs: ['kb2'],
      manageableKbs: ['kb2']
    }]
  })
  const deniedSingle = await scoped.call('POST', '/api/kb/search/multimodal', {
    headers,
    body: { kbId: 'kb1', query: 'alpha' }
  })
  assert.equal(deniedSingle.error?.code, 'FORBIDDEN')
  assert.equal(scoped.calls.search, 0)
  const deniedMulti = await scoped.call('POST', '/api/kb/search/multimodal', {
    headers,
    body: { kbIds: ['kb2', 'kb1'], query: 'alpha' }
  })
  assert.equal(deniedMulti.error?.code, 'FORBIDDEN')
  assert.equal(scoped.calls.searchMulti.length, 0)
  const allowedMulti = await scoped.call('POST', '/api/kb/search/multimodal', {
    headers,
    body: { kbIds: ['kb2'], query: 'alpha' }
  })
  assert.equal(allowedMulti.error, undefined)
  assert.deepEqual(scoped.calls.searchMulti.at(-1).kbIds, ['kb2'])
})

test('POST /api/kb/search/multimodal rejects invalid targets, media, JSON and oversized bodies', async () => {
  const headers = { authorization: 'Bearer good-token' }
  const full = makeHarness({ level: 5 })
  const pngUri = dataUri('image/png', PNG_BYTES)

  const rejectBody = async (body) => {
    const beforeSingle = full.calls.searchSingle.length
    const beforeMulti = full.calls.searchMulti.length
    const result = await full.call('POST', '/api/kb/search/multimodal', { headers, body })
    assert.equal(result.error?.code, 'INVALID_ARGUMENT', `expected INVALID_ARGUMENT for ${JSON.stringify(body)}`)
    assert.equal(full.calls.searchSingle.length, beforeSingle)
    assert.equal(full.calls.searchMulti.length, beforeMulti)
  }

  await rejectBody({ query: 'alpha' })
  await rejectBody({ kbId: 'kb1', kbIds: ['kb2'], query: 'alpha' })
  await rejectBody({ kbId: '', kbIds: [], query: 'alpha' })
  await rejectBody({ kbIds: [], query: 'alpha' })
  await rejectBody({ kbIds: Array.from({ length: 9 }, (_, index) => `kb${index}`), query: 'alpha' })
  await rejectBody({ kbIds: Array.from({ length: 51 }, (_, index) => `kb${index}`), query: 'alpha' })
  await rejectBody({ kbIds: ['kb1', 'kb1'], query: 'alpha' })
  await rejectBody({ kbIds: ['kb1', 2], query: 'alpha' })
  await rejectBody({ kbId: 42, query: 'alpha' })
  await rejectBody({ kbId: 'kb1' })
  await rejectBody({ kbId: 'kb1', query: '   ' })
  await rejectBody({ kbId: 'kb1', image: pngUri, audio: dataUri('audio/wav', WAV_BYTES) })
  await rejectBody({ kbId: 'kb1', image: 'not-a-data-uri' })
  await rejectBody({ kbId: 'kb1', image: `data:image/svg+xml;base64,${Buffer.from(PNG_BYTES).toString('base64')}` })
  await rejectBody({ kbId: 'kb1', image: `data:image/jpeg;base64,${Buffer.from(PNG_BYTES).toString('base64')}` })
  await rejectBody({ kbId: 'kb1', audio: `data:audio/wav;base64,${Buffer.from(MP3_BYTES).toString('base64')}` })
  await rejectBody({ kbId: 'kb1', image: 'data:image/png;base64,AAAAA' })
  await rejectBody({ kbId: 'kb1', image: 'data:image/png;base64,' })
  await rejectBody({ kbId: 'kb1', image: 'data:image/png;base64,QUJD RA==' })
  await rejectBody({ kbId: 'kb1', audio: `data:audio/wav;base64,${Buffer.from(JPEG_BYTES).toString('base64')}` })

  const tooLarge = Buffer.alloc(5 * 1024 * 1024 + 1)
  tooLarge.set(PNG_BYTES.subarray(0, 8), 0)
  await rejectBody({ kbId: 'kb1', image: dataUri('image/png', tooLarge) })

  const malformed = await full.call('POST', '/api/kb/search/multimodal', {
    headers,
    rawBody: new TextEncoder().encode('{"kbId":')
  })
  assert.equal(malformed.error?.code, 'INVALID_ARGUMENT')

  const oversized = await full.call('POST', '/api/kb/search/multimodal', {
    headers,
    rawBody: new Uint8Array(16 * 1024 * 1024 + 1).fill(0x20)
  })
  assert.equal(oversized.error?.code, 'INVALID_ARGUMENT')
  assert.equal(full.calls.searchSingle.length, 0)
  assert.equal(full.calls.searchMulti.length, 0)

  const allowedAudio = await full.call('POST', '/api/kb/search/multimodal', {
    headers,
    body: { kbId: 'kb1', audio: dataUri('audio/x-wav', WAV_BYTES) }
  })
  assert.equal(allowedAudio.error, undefined)
  assert.equal(full.calls.searchSingle.at(-1).queryAudio.mime, 'audio/x-wav')
})

test('search and probe routes forward document filters and support cross-KB probe', async () => {
  const headers = { authorization: 'Bearer good-token' }
  const full = makeHarness({ level: 5 })

  const single = await full.call('GET', '/api/kb/search', {
    headers,
    query: { kbId: 'kb2', query: 'alpha', folder: '设计/hd2', kind: 'pdf', tags: 't1, t2' }
  })
  assert.equal(single.error, undefined)
  assert.deepEqual(full.calls.searchSingle.at(-1), {
    kbId: 'kb2',
    query: 'alpha',
    mode: 'hybrid',
    folder: '设计/hd2',
    kind: 'pdf',
    tags: ['t1', 't2']
  })

  const wildcard = await full.call('GET', '/api/kb/search', {
    headers,
    query: { kbId: '*', query: 'alpha', folder: '设计', kind: 'image', tags: 't1,t2' }
  })
  assert.equal(wildcard.error, undefined)
  assert.equal(full.calls.searchMulti.length, 1)
  assert.equal(full.calls.searchMulti[0].input.folder, '设计')
  assert.equal(full.calls.searchMulti[0].input.kind, 'image')
  assert.deepEqual(full.calls.searchMulti[0].input.tags, ['t1', 't2'])

  const invalid = await full.call('GET', '/api/kb/search', {
    headers,
    query: { query: 'alpha', kind: 'video' }
  })
  assert.equal(invalid.error?.code, 'INVALID_ARGUMENT')
  assert.equal(full.calls.searchSingle.length, 1)

  const scoped = makeHarness({
    level: 4,
    rules: [{
      id: 'kb2-only',
      match: { platform: 'webui' },
      readableKbs: ['kb2'],
      writableKbs: ['kb2'],
      manageableKbs: ['kb2']
    }]
  })
  const crossProbe = await scoped.call('GET', '/api/kb/probe', {
    headers,
    query: { kbId: '*', query: 'alpha', asOfDate: '2026-01-01', folder: 'f', kind: 'text', tags: 'a,b' }
  })
  assert.equal(crossProbe.error, undefined)
  assert.equal(scoped.calls.probe, 0)
  assert.equal(scoped.calls.probeMulti.length, 1)
  assert.deepEqual(scoped.calls.probeMulti[0], {
    kbIds: ['kb2'],
    query: 'alpha',
    options: { asOfDate: '2026-01-01', folder: 'f', kind: 'text', tags: ['a', 'b'] }
  })
  assert.deepEqual(crossProbe.res.body.matched_kb_ids, ['kb2'])

  const singleProbe = await full.call('GET', '/api/kb/probe', {
    headers,
    query: { kbId: 'kb1', query: 'alpha', kind: 'pdf' }
  })
  assert.equal(singleProbe.error, undefined)
  assert.deepEqual(full.calls.probeCalls.at(-1), { kbId: 'kb1', query: 'alpha', options: { kind: 'pdf' } })

  const audioSearch = await full.call('GET', '/api/kb/search', {
    headers,
    query: { kbId: 'kb1', query: 'alpha', kind: 'audio' }
  })
  assert.equal(audioSearch.error, undefined)
  assert.equal(full.calls.searchSingle.at(-1).kind, 'audio')
  const audioProbe = await full.call('GET', '/api/kb/probe', {
    headers,
    query: { kbId: 'kb1', query: 'alpha', kind: 'audio' }
  })
  assert.equal(audioProbe.error, undefined)
  assert.equal(full.calls.probeCalls.at(-1).options.kind, 'audio')

  const empty = makeHarness({
    level: 4,
    rules: [{
      id: 'kb2-only',
      match: { platform: 'webui' },
      readableKbs: ['kb2'],
      writableKbs: ['kb2'],
      manageableKbs: ['kb2']
    }]
  })
  empty.service.listKbCatalog = () => []
  const missing = await empty.call('GET', '/api/kb/probe', {
    headers,
    query: { kbId: '*', query: 'alpha' }
  })
  assert.equal(missing.error?.code, 'NOT_FOUND')
  assert.equal(empty.calls.probeMulti.length, 0)
})

function makeToolFactory() {
  const { service, calls } = makeService()
  const readTool = (level, rules) => {
    const permissions = { async levelOf() { return level } }
    const ctx = {
      get(name) {
        return name === 'permissions' ? permissions : undefined
      }
    }
    const config = {
      knowledgeBaseId: 'kb1',
      publicKbs: [],
      mediaDir: 'media-root',
      extraRoots: [],
      toolPrefix: 'kb_',
      rules
    }
    const tools = buildKbTools({ ctx, service, config })
    return {
      service,
      calls,
      config,
      tools,
      call: { location: { isDirect: true, platform: 'test', user: 'u1' }, actor: { user: 'u1' } }
    }
  }
  const allRule = [{
    id: 'all',
    match: { platform: 'test', userId: 'u1' },
    readableKbs: ['*'],
    writableKbs: ['*'],
    manageableKbs: ['*']
  }]
  return { service, calls, readTool, allRule }
}

test('kb_read supports cross-KB probe, filters, folders, backlinks, window read and list_kbs stats', async () => {
  const { service, calls, readTool, allRule } = makeToolFactory()
  const harness = readTool(5, allRule)
  const read = harness.tools.find((tool) => tool.name === 'kb_read')
  assert.ok(read !== undefined)

  const crossProbe = await read.run(
    {
      action: 'probe',
      query: 'alpha',
      as_of_date: '2026-01-01',
      folder: 'f',
      kind: 'text',
      tags: ['t1']
    },
    harness.call
  )
  assert.equal(calls.probeMulti.length, 1)
  assert.deepEqual(calls.probeMulti[0].kbIds, ['kb1', 'kb2'])
  assert.equal(calls.probeMulti[0].query, 'alpha')
  assert.deepEqual(calls.probeMulti[0].options, {
    asOfDate: '2026-01-01',
    folder: 'f',
    kind: 'text',
    tags: ['t1']
  })
  assert.equal(crossProbe.matched, true)
  assert.deepEqual(crossProbe.matched_kb_ids, ['kb1', 'kb2'])
  assert.equal(calls.probe, 0)

  await read.run({ action: 'probe', kb_id: 'kb1', query: 'alpha', kind: 'image' }, harness.call)
  assert.deepEqual(calls.probeCalls.at(-1), { kbId: 'kb1', query: 'alpha', options: { kind: 'image' } })

  await read.run(
    { action: 'search', query: 'alpha', folder: 'f', kind: 'pdf', tags: ['t1'] },
    harness.call
  )
  assert.equal(calls.searchMulti.at(-1).input.folder, 'f')
  assert.equal(calls.searchMulti.at(-1).input.kind, 'pdf')
  assert.deepEqual(calls.searchMulti.at(-1).input.tags, ['t1'])

  await read.run(
    { action: 'search', kb_id: 'kb1', query: 'alpha', tags: ['t2'] },
    harness.call
  )
  assert.deepEqual(calls.searchSingle.at(-1), {
    kbId: 'kb1',
    query: 'alpha',
    k: undefined,
    asOfDate: undefined,
    mode: undefined,
    tags: ['t2']
  })

  const listed = await read.run(
    { action: 'list_docs', kb_id: 'kb1', folder: 'f', kind: 'text', tag: 't1' },
    harness.call
  )
  assert.deepEqual(calls.listViews.at(-1), {
    kbId: 'kb1',
    options: { folder: 'f', kind: 'text', tags: ['t1'], limit: 20, offset: 0 }
  })
  assert.deepEqual(listed.documents[0].tags, ['t1'])

  const folders = await read.run({ action: 'list_folders', kb_id: 'kb2' }, harness.call)
  assert.equal(calls.folders.at(-1), 'kb2')
  assert.equal(folders.kbId, 'kb2')

  const byDoc = await read.run({ action: 'backlinks', doc_id: 'doc1' }, harness.call)
  assert.deepEqual(calls.backlinks.at(-1), { kbId: 'kb1', target: { docId: 'doc1' } })
  assert.equal(byDoc.targetDocId, 'doc1')
  await read.run({ action: 'backlinks', kb_id: 'kb2', title: 'Doc 2' }, harness.call)
  assert.deepEqual(calls.backlinks.at(-1), { kbId: 'kb2', target: { title: 'Doc 2' } })
  await read.run({ action: 'backlinks', kb_id: 'kb1', query: 'Doc 1' }, harness.call)
  assert.deepEqual(calls.backlinks.at(-1), { kbId: 'kb1', target: { title: 'Doc 1' } })
  await assert.rejects(
    read.run({ action: 'backlinks', kb_id: 'kb1' }, harness.call),
    (error) => error.name === 'InvalidArgumentError'
  )

  await read.run({ action: 'read', doc_id: 'doc1', around_chunk: 3, window: 2 }, harness.call)
  assert.deepEqual(calls.reads.at(-1), { docId: 'doc1', options: { aroundChunk: 3, window: 2 } })

  const kbs = await read.run({ action: 'list_kbs' }, harness.call)
  assert.equal(kbs.total, 2)
  assert.equal(kbs.knowledge_bases[0].id, 'kb1')
  assert.equal(kbs.knowledge_bases[0].docCount, 3)
  assert.equal(kbs.knowledge_bases[0].pendingTranscribeCount, 0)
  assert.equal(kbs.knowledge_bases[1].id, 'kb2')
  assert.equal(kbs.knowledge_bases[1].docCount, 5)
  assert.equal(kbs.knowledge_bases[1].pendingTranscribeCount, 2)

  const scopedHarness = readTool(4, [{
    id: 'kb2-only',
    match: { platform: 'test', userId: 'u1' },
    readableKbs: ['kb2'],
    writableKbs: ['kb2'],
    manageableKbs: ['kb2']
  }])
  const scopedRead = scopedHarness.tools.find((tool) => tool.name === 'kb_read')
  assert.ok(scopedRead !== undefined)
  const scopedKbs = await scopedRead.run({ action: 'list_kbs' }, scopedHarness.call)
  assert.deepEqual(scopedKbs.knowledge_bases.map((kb) => kb.id), ['kb2'])
  await scopedRead.run({ action: 'probe', query: 'alpha' }, scopedHarness.call)
  assert.deepEqual(scopedHarness.calls.probeMulti.at(-1).kbIds, ['kb2'])
  await assert.rejects(
    scopedRead.run({ action: 'backlinks', doc_id: 'doc1' }, scopedHarness.call),
    (error) => error instanceof PermissionError
  )
  const noneHarness = readTool(4, [{
    id: 'kb3-only',
    match: { platform: 'test', userId: 'u1' },
    readableKbs: ['kb3'],
    writableKbs: [],
    manageableKbs: []
  }])
  const noneRead = noneHarness.tools.find((tool) => tool.name === 'kb_read')
  await assert.rejects(
    noneRead.run({ action: 'probe', query: 'alpha' }, noneHarness.call),
    (error) => error instanceof PermissionError
  )
  assert.equal(service.listKbCatalog().length, 2)
})

test('kb_write forwards filters and supports update_doc, append_doc and update_meta', async () => {
  const { calls, readTool, allRule } = makeToolFactory()
  const harness = readTool(5, allRule)
  const write = harness.tools.find((tool) => tool.name === 'kb_write')
  assert.ok(write !== undefined)

  await write.run(
    {
      action: 'ingest_text',
      kb_id: 'kb1',
      title: 'Doc',
      content: 'Body',
      folder_path: 'notes',
      tags: ['a'],
      on_duplicate: 'update'
    },
    harness.call
  )
  assert.equal(calls.ingestInputs.at(-1).folderPath, 'notes')
  assert.deepEqual(calls.ingestInputs.at(-1).tags, ['a'])
  assert.equal(calls.ingestInputs.at(-1).onDuplicate, 'update')

  await write.run(
    {
      action: 'ingest_file',
      kb_id: 'kb1',
      file: 'doc.md',
      folder_path: 'notes',
      tags: ['b'],
      on_duplicate: 'skip'
    },
    harness.call
  )
  assert.equal(calls.ingestInputs.at(-1).folderPath, 'notes')
  assert.deepEqual(calls.ingestInputs.at(-1).tags, ['b'])
  assert.equal(calls.ingestInputs.at(-1).onDuplicate, 'skip')
  assert.equal(calls.ingestInputs.at(-1).sourcePath, 'doc.md')

  await write.run(
    {
      action: 'ingest_url',
      kb_id: 'kb1',
      url: 'https://example.com/a',
      folder_path: 'web',
      tags: ['c'],
      on_duplicate: 'update'
    },
    harness.call
  )
  assert.equal(calls.ingestInputs.at(-1).folderPath, 'web')
  assert.deepEqual(calls.ingestInputs.at(-1).tags, ['c'])
  assert.equal(calls.ingestInputs.at(-1).onDuplicate, 'update')

  await write.run(
    {
      action: 'ingest_image',
      kb_id: 'kb1',
      base64: 'iVBORw0KGgo=',
      folder_path: 'pics',
      tags: ['img']
    },
    harness.call
  )
  assert.equal(calls.ingestInputs.at(-1).folderPath, 'pics')
  assert.deepEqual(calls.ingestInputs.at(-1).tags, ['img'])

  const updated = await write.run(
    { action: 'update_doc', doc_id: 'doc1', title: 'New Title', content: 'New Body' },
    harness.call
  )
  assert.deepEqual(calls.docUpdates.at(-1), { docId: 'doc1', title: 'New Title', content: 'New Body' })
  assert.equal(updated.ok, true)
  assert.equal(updated.doc.title, 'New Title')

  const updatesBeforeInvalid = calls.docUpdates.length
  await assert.rejects(
    write.run({ action: 'update_doc', doc_id: 'doc1' }, harness.call),
    (error) => error.name === 'InvalidArgumentError'
  )
  assert.equal(calls.docUpdates.length, updatesBeforeInvalid)

  const appended = await write.run(
    { action: 'append_doc', doc_id: 'doc1', content: 'More text', section: 'Heading' },
    harness.call
  )
  assert.deepEqual(calls.docAppends.at(-1), { docId: 'doc1', content: 'More text', section: 'Heading' })
  assert.equal(appended.ok, true)
  await assert.rejects(
    write.run({ action: 'append_doc', doc_id: 'doc1', content: '   ' }, harness.call),
    (error) => error.name === 'InvalidArgumentError'
  )

  const metaUpdated = await write.run(
    {
      action: 'update_meta',
      doc_id: 'doc1',
      title: 'Meta Title',
      folder_path: 'archive',
      tags: ['x', 'y'],
      doc_date: '2026-01-01',
      effective_from: '2026-01-01',
      effective_until: '2026-02-01'
    },
    harness.call
  )
  assert.deepEqual(calls.docMeta.at(-1), {
    docId: 'doc1',
    title: 'Meta Title',
    folderPath: 'archive',
    tags: ['x', 'y'],
    docDate: '2026-01-01',
    effectiveFrom: '2026-01-01',
    effectiveUntil: '2026-02-01'
  })
  assert.equal(metaUpdated.ok, true)
  await assert.rejects(
    write.run({ action: 'update_meta', doc_id: 'doc1' }, harness.call),
    (error) => error.name === 'InvalidArgumentError'
  )

  const scopedHarness = readTool(4, [{
    id: 'kb2-write',
    match: { platform: 'test', userId: 'u1' },
    readableKbs: ['*'],
    writableKbs: ['kb2'],
    manageableKbs: []
  }])
  const scopedWrite = scopedHarness.tools.find((tool) => tool.name === 'kb_write')
  await assert.rejects(
    scopedWrite.run({ action: 'update_doc', doc_id: 'doc1', title: 'Nope' }, scopedHarness.call),
    (error) => error instanceof PermissionError
  )
})

test('kb_manage covers create_kb, update_kb and rebuild_vectors with level 4 and manage boundaries', async () => {
  const { calls, readTool, allRule } = makeToolFactory()

  const low = readTool(3, allRule)
  const lowManage = low.tools.find((tool) => tool.name === 'kb_manage')
  assert.ok(lowManage !== undefined)
  for (const input of [
    { action: 'create_kb', name: 'X' },
    { action: 'update_kb', kb_id: 'kb1', name: 'Y' },
    { action: 'rebuild_vectors', kb_id: 'kb1' }
  ]) {
    await assert.rejects(
      lowManage.run(input, low.call),
      (error) => error instanceof PermissionError
    )
  }
  assert.equal(calls.kbCrud.length, 0)
  assert.equal(calls.rebuildVectors.length, 0)

  const kb1Only = readTool(4, [{
    id: 'kb1-manage',
    match: { platform: 'test', userId: 'u1' },
    readableKbs: ['kb1'],
    writableKbs: ['kb1'],
    manageableKbs: ['kb1']
  }])
  const kb1Manage = kb1Only.tools.find((tool) => tool.name === 'kb_manage')
  await assert.rejects(
    kb1Manage.run({ action: 'create_kb', name: 'Denied' }, kb1Only.call),
    (error) => error instanceof PermissionError
  )
  assert.equal(calls.kbCrud.length, 0)

  const updatedKb = await kb1Manage.run(
    { action: 'update_kb', kb_id: 'kb1', name: 'Renamed', description: 'desc', embedding_model: 'm', embedding_dim: 8 },
    kb1Only.call
  )
  assert.equal(updatedKb.name, 'Renamed')
  assert.deepEqual(calls.kbCrud.at(-1), {
    op: 'update',
    kbId: 'kb1',
    input: { name: 'Renamed', description: 'desc', embeddingModel: 'm', embeddingDim: 8 }
  })
  await assert.rejects(
    kb1Manage.run({ action: 'update_kb', kb_id: 'kb2', name: 'No' }, kb1Only.call),
    (error) => error instanceof PermissionError
  )
  await assert.rejects(
    kb1Manage.run({ action: 'rebuild_vectors', kb_id: 'kb2' }, kb1Only.call),
    (error) => error instanceof PermissionError
  )
  const rebuilt = await kb1Manage.run({ action: 'rebuild_vectors', kb_id: 'kb1' }, kb1Only.call)
  assert.deepEqual(rebuilt, { jobId: 'job-vectors-kb1' })
  assert.deepEqual(calls.rebuildVectors, ['kb1'])

  const wildcard = readTool(4, allRule)
  const manage = wildcard.tools.find((tool) => tool.name === 'kb_manage')
  const created = await manage.run(
    { action: 'create_kb', name: 'Created', description: 'new', embedding_model: 'm2', embedding_dim: 12 },
    wildcard.call
  )
  assert.equal(created.id, 'new-kb-id')
  assert.deepEqual(calls.kbCrud.at(-1), {
    op: 'create',
    input: { name: 'Created', description: 'new', embeddingModel: 'm2', embeddingDim: 12 }
  })

  const removesBefore = calls.remove
  await assert.rejects(
    manage.run(
      { action: 'delete_doc', doc_id: 'doc1' },
      { location: { isDirect: false, platform: 'test', user: 'u1' }, actor: { user: 'u1' } }
    ),
    (error) => error instanceof PermissionError
  )
  assert.equal(calls.remove, removesBefore)
})

test('PATCH document meta route enforces admin/manageable ACL and forwards media fields with explicit null', async () => {
  const headers = { authorization: 'Bearer good-token' }

  const denied = makeHarness({ level: 3 })
  const deniedPatch = await denied.call('PATCH', '/api/kb/document/:docId/meta', {
    headers,
    params: { docId: 'doc1' },
    body: { title: 'Nope' }
  })
  assert.equal(deniedPatch.error?.code, 'FORBIDDEN')
  assert.equal(denied.calls.docMeta.length, 0)

  const scoped = makeHarness({
    level: 4,
    rules: [{
      id: 'kb2-only',
      match: { platform: 'webui' },
      readableKbs: ['kb2'],
      writableKbs: ['kb2'],
      manageableKbs: ['kb2']
    }]
  })
  const hidden = await scoped.call('PATCH', '/api/kb/document/:docId/meta', {
    headers,
    params: { docId: 'doc1' },
    body: { title: 'Hidden' }
  })
  assert.equal(hidden.error?.code, 'FORBIDDEN')
  assert.equal(scoped.calls.docMeta.length, 0)

  const allowed = makeHarness({ level: 5 })
  const missing = await allowed.call('PATCH', '/api/kb/document/:docId/meta', {
    headers,
    params: { docId: 'missing' },
    body: { title: 'Missing' }
  })
  assert.equal(missing.error?.code, 'NOT_FOUND')

  const invalidTags = await allowed.call('PATCH', '/api/kb/document/:docId/meta', {
    headers,
    params: { docId: 'doc1' },
    body: { tags: 'not-an-array' }
  })
  assert.equal(invalidTags.error?.code, 'INVALID_ARGUMENT')
  const invalidTagItem = await allowed.call('PATCH', '/api/kb/document/:docId/meta', {
    headers,
    params: { docId: 'doc1' },
    body: { tags: ['ok', 2] }
  })
  assert.equal(invalidTagItem.error?.code, 'INVALID_ARGUMENT')
  assert.equal(allowed.calls.docMeta.length, 0)

  const updated = await allowed.call('PATCH', '/api/kb/document/:docId/meta', {
    headers,
    params: { docId: 'doc1' },
    body: {
      title: 'Media Meta',
      folderPath: 'archive',
      tags: ['a', 'b'],
      docDate: null,
      effectiveFrom: '2026-01-01',
      effectiveUntil: null,
      description: 'Vision description',
      ocrText: 'OCR body',
      transcript: 'Audio transcript',
      summary: 'Audio summary'
    }
  })
  assert.equal(updated.error, undefined)
  assert.equal(updated.res.body.ok, true)
  assert.equal(updated.res.body.doc.title, 'Media Meta')
  assert.deepEqual(allowed.calls.docMeta.at(-1), {
    docId: 'doc1',
    title: 'Media Meta',
    folderPath: 'archive',
    tags: ['a', 'b'],
    docDate: null,
    effectiveFrom: '2026-01-01',
    effectiveUntil: null,
    description: 'Vision description',
    ocrText: 'OCR body',
    transcript: 'Audio transcript',
    summary: 'Audio summary'
  })

  const cleared = await allowed.call('PATCH', '/api/kb/document/:docId/meta', {
    headers,
    params: { docId: 'doc1' },
    body: { docDate: '2026-01-02', effectiveFrom: null, effectiveUntil: '2026-02-02' }
  })
  assert.equal(cleared.error, undefined)
  assert.deepEqual(allowed.calls.docMeta.at(-1), {
    docId: 'doc1',
    docDate: '2026-01-02',
    effectiveFrom: null,
    effectiveUntil: '2026-02-02'
  })

  const vanished = makeHarness({ level: 5 })
  vanished.service.updateMeta = async () => undefined
  const notFound = await vanished.call('PATCH', '/api/kb/document/:docId/meta', {
    headers,
    params: { docId: 'doc1' },
    body: { title: 'Gone' }
  })
  assert.equal(notFound.error?.code, 'NOT_FOUND')
})

test('POST transcribe route enforces admin/manageable ACL for document and knowledge base targets', async () => {
  const headers = { authorization: 'Bearer good-token' }

  const denied = makeHarness({ level: 3 })
  const deniedTranscribe = await denied.call('POST', '/api/kb/transcribe', {
    headers,
    body: { docId: 'doc1' }
  })
  assert.equal(deniedTranscribe.error?.code, 'FORBIDDEN')
  assert.equal(denied.calls.transcribe.length, 0)

  const full = makeHarness({ level: 5 })
  const byDoc = await full.call('POST', '/api/kb/transcribe', {
    headers,
    body: { docId: 'doc1', force: true }
  })
  assert.equal(byDoc.error, undefined)
  assert.deepEqual(byDoc.res.body, { jobId: 'job-transcribe-doc' })
  assert.deepEqual(full.calls.transcribe.at(-1), { docId: 'doc1', force: true })

  const missing = await full.call('POST', '/api/kb/transcribe', {
    headers,
    body: { docId: 'missing' }
  })
  assert.equal(missing.error?.code, 'NOT_FOUND')
  assert.equal(full.calls.transcribe.length, 1)

  const byKb = await full.call('POST', '/api/kb/transcribe', {
    headers,
    body: { kbId: 'kb2' }
  })
  assert.equal(byKb.error, undefined)
  assert.deepEqual(byKb.res.body, { jobId: 'job-transcribe-kb' })
  assert.deepEqual(full.calls.transcribe.at(-1), { kbId: 'kb2', force: false })

  const defaultKb = await full.call('POST', '/api/kb/transcribe', {
    headers,
    body: { force: true }
  })
  assert.equal(defaultKb.error, undefined)
  assert.deepEqual(defaultKb.res.body, { jobId: 'job-transcribe-kb' })
  assert.deepEqual(full.calls.transcribe.at(-1), { kbId: 'kb1', force: true })

  const scoped = makeHarness({
    level: 4,
    rules: [{
      id: 'kb2-only',
      match: { platform: 'webui' },
      readableKbs: ['kb2'],
      writableKbs: ['kb2'],
      manageableKbs: ['kb2']
    }]
  })
  const hiddenDoc = await scoped.call('POST', '/api/kb/transcribe', {
    headers,
    body: { docId: 'doc1' }
  })
  assert.equal(hiddenDoc.error?.code, 'FORBIDDEN')
  const hiddenKb = await scoped.call('POST', '/api/kb/transcribe', {
    headers,
    body: { kbId: 'kb1' }
  })
  assert.equal(hiddenKb.error?.code, 'FORBIDDEN')
  assert.equal(scoped.calls.transcribe.length, 0)

  const allowedDoc = await scoped.call('POST', '/api/kb/transcribe', {
    headers,
    body: { docId: 'doc2', force: true }
  })
  assert.equal(allowedDoc.error, undefined)
  assert.deepEqual(scoped.calls.transcribe.at(-1), { docId: 'doc2', force: true })
  const allowedKb = await scoped.call('POST', '/api/kb/transcribe', {
    headers,
    body: { kbId: 'kb2' }
  })
  assert.equal(allowedKb.error, undefined)
  assert.deepEqual(scoped.calls.transcribe.at(-1), { kbId: 'kb2', force: false })
})

test('asset route supports byte ranges for images and audio and rejects invalid ranges', async () => {
  const harness = makeHarness({ level: 5 })
  const auth = { authorization: 'Bearer good-token' }
  const getAsset = (kbId, assetId, range) => harness.call('GET', '/api/kb/:kbId/assets/:assetId', {
    params: { kbId, assetId },
    headers: range === undefined ? auth : { ...auth, range }
  })

  const image = await getAsset('kb1', 'a1')
  assert.equal(image.error, undefined)
  assert.equal(image.res.status, 200)
  assert.equal(image.res.headers.get('content-type'), 'image/png')
  assert.equal(image.res.headers.get('cache-control'), 'private, max-age=3600')
  assert.equal(image.res.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(image.res.headers.get('accept-ranges'), 'bytes')
  assert.equal(image.res.headers.get('content-length'), '3')
  assert.deepEqual(Array.from(image.res.body), [1, 2, 3])

  const audio = await getAsset('kb1', 'audio1')
  assert.equal(audio.error, undefined)
  assert.equal(audio.res.status, 200)
  assert.equal(audio.res.headers.get('content-type'), 'audio/mpeg')
  assert.equal(audio.res.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(audio.res.headers.get('accept-ranges'), 'bytes')
  assert.equal(audio.res.headers.get('content-length'), '5')
  assert.deepEqual(Array.from(audio.res.body), [10, 11, 12, 13, 14])

  const middleImage = await getAsset('kb1', 'a1', 'bytes=1-1')
  assert.equal(middleImage.error, undefined)
  assert.equal(middleImage.res.status, 206)
  assert.equal(middleImage.res.headers.get('content-range'), 'bytes 1-1/3')
  assert.equal(middleImage.res.headers.get('content-length'), '1')
  assert.equal(middleImage.res.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(middleImage.res.headers.get('accept-ranges'), 'bytes')
  assert.deepEqual(Array.from(middleImage.res.body), [2])

  const middleAudio = await getAsset('kb1', 'audio1', 'bytes=1-2')
  assert.equal(middleAudio.error, undefined)
  assert.equal(middleAudio.res.status, 206)
  assert.equal(middleAudio.res.headers.get('content-range'), 'bytes 1-2/5')
  assert.equal(middleAudio.res.headers.get('content-length'), '2')
  assert.equal(middleAudio.res.headers.get('content-type'), 'audio/mpeg')
  assert.equal(middleAudio.res.headers.get('x-content-type-options'), 'nosniff')
  assert.deepEqual(Array.from(middleAudio.res.body), [11, 12])

  const openEnd = await getAsset('kb1', 'audio1', 'bytes=2-')
  assert.equal(openEnd.error, undefined)
  assert.equal(openEnd.res.status, 206)
  assert.equal(openEnd.res.headers.get('content-range'), 'bytes 2-4/5')
  assert.equal(openEnd.res.headers.get('content-length'), '3')
  assert.deepEqual(Array.from(openEnd.res.body), [12, 13, 14])

  const suffix = await getAsset('kb1', 'audio1', 'bytes=-2')
  assert.equal(suffix.error, undefined)
  assert.equal(suffix.res.status, 206)
  assert.equal(suffix.res.headers.get('content-range'), 'bytes 3-4/5')
  assert.equal(suffix.res.headers.get('content-length'), '2')
  assert.deepEqual(Array.from(suffix.res.body), [13, 14])

  const clamped = await getAsset('kb1', 'audio1', 'bytes=2-99')
  assert.equal(clamped.error, undefined)
  assert.equal(clamped.res.status, 206)
  assert.equal(clamped.res.headers.get('content-range'), 'bytes 2-4/5')
  assert.equal(clamped.res.headers.get('content-length'), '3')

  const largeSuffix = await getAsset('kb1', 'a1', 'bytes=-99')
  assert.equal(largeSuffix.error, undefined)
  assert.equal(largeSuffix.res.status, 206)
  assert.equal(largeSuffix.res.headers.get('content-range'), 'bytes 0-2/3')
  assert.deepEqual(Array.from(largeSuffix.res.body), [1, 2, 3])

  for (const range of [
    'items=0-1',
    'bytes=',
    'bytes=-',
    'bytes=3-',
    'bytes=5-9',
    'bytes=2-1',
    'bytes=-0',
    'bytes=0-1,2-3',
    'bytes=abc'
  ]) {
    const invalid = await getAsset('kb1', 'a1', range)
    assert.equal(invalid.error, undefined, `range ${range} should not throw`)
    assert.equal(invalid.res.status, 416, `range ${range} status`)
    assert.equal(invalid.res.headers.get('content-range'), 'bytes */3', `range ${range} content-range`)
  }
  const invalidAudio = await getAsset('kb1', 'audio1', 'bytes=5-')
  assert.equal(invalidAudio.res.status, 416)
  assert.equal(invalidAudio.res.headers.get('content-range'), 'bytes */5')

  const missing = await getAsset('kb1', 'missing', 'bytes=0-1')
  assert.equal(missing.error?.code, 'NOT_FOUND')
  assert.equal(missing.res, undefined)
})

test('kb_read include_assets attaches text children, standalone image self and audio assets safely', async () => {
  const { calls, readTool, allRule } = makeToolFactory()
  const harness = readTool(5, allRule)
  const read = harness.tools.find((tool) => tool.name === 'kb_read')
  assert.ok(read !== undefined)

  const childAsset = (id, anchorChunkIndex) => ({
    id,
    kind: 'image',
    fileName: `${id}.png`,
    mime: 'image/png',
    width: 16,
    height: 16,
    status: 'completed',
    anchorChunkIndex,
    url: `/api/kb/kb1/assets/${id}`,
    caption: '',
    description: '',
    ocrText: '',
    tags: [],
    describeSource: '',
    visionStatus: 'none',
    hasBlob: true
  })

  const plain = await read.run({ action: 'read', doc_id: 'doc1' }, harness.call)
  assert.equal(Object.hasOwn(plain, 'assets'), false)
  assert.equal(calls.assets.length, 0)

  const textRead = await read.run({ action: 'read', doc_id: 'doc1', include_assets: true }, harness.call)
  assert.deepEqual(textRead.assets, [childAsset('inline-asset-1', 2)])
  assert.deepEqual(calls.assets.at(-1), { kbId: 'kb1', docId: 'doc1' })

  const imageRead = await read.run({ action: 'read', doc_id: 'img1', include_assets: true }, harness.call)
  assert.equal(imageRead.assets.length, 2)
  assert.deepEqual(imageRead.assets[0], {
    id: 'img1',
    kind: 'image',
    fileName: 'image-1.png',
    mime: 'image/png',
    width: 320,
    height: 200,
    status: 'completed',
    anchorChunkIndex: -1,
    url: '/api/kb/kb1/assets/img1',
    caption: 'Img caption',
    description: 'Vision desc',
    ocrText: 'Vision OCR',
    tags: ['imgtag', 'shared'],
    describeSource: 'agent',
    visionStatus: 'done',
    hasBlob: true
  })
  assert.deepEqual(imageRead.assets[1], childAsset('img-child-1', 0))
  for (const field of ['meta_json', 'storage_id', 'vision', 'kb_id']) {
    assert.equal(Object.hasOwn(imageRead.assets[0], field), false, `unexpected asset field ${field}`)
  }
  assert.equal(JSON.stringify(imageRead.assets).includes('meta_json'), false)
  assert.equal(JSON.stringify(imageRead.assets).includes('storage_id'), false)

  const audioRead = await read.run({ action: 'read', doc_id: 'aud1', include_assets: true }, harness.call)
  assert.deepEqual(audioRead.assets, [])
  assert.deepEqual(calls.assets.at(-1), { kbId: 'kb1', docId: 'aud1' })

  await read.run({ action: 'search', kb_id: 'kb1', query: 'alpha', kind: 'audio' }, harness.call)
  assert.equal(calls.searchSingle.at(-1).kind, 'audio')
  await read.run({ action: 'probe', kb_id: 'kb1', query: 'alpha', kind: 'audio' }, harness.call)
  assert.equal(calls.probeCalls.at(-1).options.kind, 'audio')
  await read.run({ action: 'list_docs', kb_id: 'kb1', kind: 'audio' }, harness.call)
  assert.equal(calls.listViews.at(-1).options.kind, 'audio')
})

test('kb_write forwards image metadata, ingest_audio and media update_meta fields', async () => {
  const { calls, readTool, allRule } = makeToolFactory()
  const harness = readTool(5, allRule)
  const write = harness.tools.find((tool) => tool.name === 'kb_write')
  assert.ok(write !== undefined)

  await write.run(
    {
      action: 'ingest_text',
      kb_id: 'kb1',
      title: 'Mixed',
      content: 'Body',
      images: [{ base64: 'AAAA', caption: 'mix', description: 'Inline desc', ocr_text: 'Inline OCR', tags: ['inline'] }]
    },
    harness.call
  )
  assert.equal(calls.ingestInputs.at(-1).images[0].description, 'Inline desc')
  assert.equal(calls.ingestInputs.at(-1).images[0].ocrText, 'Inline OCR')
  assert.deepEqual(calls.ingestInputs.at(-1).images[0].tags, ['inline'])

  await write.run(
    {
      action: 'ingest_image',
      kb_id: 'kb1',
      base64: 'AAAA',
      description: 'Pic desc',
      ocr_text: 'Pic OCR',
      tags: ['pic']
    },
    harness.call
  )
  assert.equal(calls.ingestInputs.at(-1).description, 'Pic desc')
  assert.equal(calls.ingestInputs.at(-1).ocrText, 'Pic OCR')
  assert.deepEqual(calls.ingestInputs.at(-1).tags, ['pic'])

  await write.run(
    {
      action: 'ingest_image',
      kb_id: 'kb1',
      images: [{ base64: 'BBBB', description: 'Per image', ocrText: 'Per OCR', tags: ['per'] }]
    },
    harness.call
  )
  assert.equal(calls.ingestInputs.at(-1).description, 'Per image')
  assert.equal(calls.ingestInputs.at(-1).ocrText, 'Per OCR')
  assert.deepEqual(calls.ingestInputs.at(-1).tags, ['per'])

  await write.run(
    {
      action: 'ingest_image',
      kb_id: 'kb1',
      tags: ['top'],
      images: [{ base64: 'CCCC', tags: ['per-wins'] }, { base64: 'DDDD' }]
    },
    harness.call
  )
  assert.deepEqual(calls.ingestInputs.at(-2).tags, ['per-wins'])
  assert.deepEqual(calls.ingestInputs.at(-1).tags, ['top'])

  const audioResult = await write.run(
    {
      action: 'ingest_audio',
      kb_id: 'kb1',
      file: 'clips/sample.mp3',
      title: 'Clip',
      caption: 'Clip caption',
      transcript: 'Hello audio',
      summary: 'Audio summary',
      tags: ['audio'],
      folder_path: 'media',
      on_duplicate: 'update',
      doc_date: '2026-01-01',
      effective_from: '2026-01-01',
      effective_until: '2026-02-01'
    },
    harness.call
  )
  assert.equal(audioResult.doc.id, 'new-audio')
  const audioInput = calls.ingestInputs.at(-1)
  assert.equal(audioInput.kbId, 'kb1')
  assert.equal(audioInput.filePath.replaceAll('\\', '/'), 'clips/sample.mp3')
  assert.equal(audioInput.root.endsWith('media-root'), true)
  assert.equal(audioInput.fileName, 'sample.mp3')
  assert.equal(audioInput.title, 'Clip')
  assert.equal(audioInput.caption, 'Clip caption')
  assert.equal(audioInput.transcript, 'Hello audio')
  assert.equal(audioInput.summary, 'Audio summary')
  assert.deepEqual(audioInput.tags, ['audio'])
  assert.equal(audioInput.folderPath, 'media')
  assert.equal(audioInput.onDuplicate, 'update')
  assert.equal(audioInput.docDate, '2026-01-01')
  assert.equal(audioInput.effectiveFrom, '2026-01-01')
  assert.equal(audioInput.effectiveUntil, '2026-02-01')

  await write.run(
    { action: 'ingest_audio', kb_id: 'kb1', base64: 'AAAA', transcript: 'Base64 audio', summary: 'Sum' },
    harness.call
  )
  assert.equal(calls.ingestInputs.at(-1).base64, 'AAAA')
  assert.equal(calls.ingestInputs.at(-1).transcript, 'Base64 audio')
  assert.equal(calls.ingestInputs.at(-1).summary, 'Sum')
  assert.equal(Object.hasOwn(calls.ingestInputs.at(-1), 'filePath'), false)

  await write.run(
    { action: 'ingest_audio', kb_id: 'kb1', url: 'https://example.com/a.mp3', title: 'Remote' },
    harness.call
  )
  assert.equal(calls.ingestInputs.at(-1).url, 'https://example.com/a.mp3')
  assert.equal(calls.ingestInputs.at(-1).title, 'Remote')

  await assert.rejects(
    write.run({ action: 'ingest_audio', kb_id: 'kb1' }, harness.call),
    (error) => error.name === 'InvalidArgumentError'
  )
  await assert.rejects(
    write.run({ action: 'ingest_audio', kb_id: 'kb1', file: '../escape.mp3' }, harness.call),
    (error) => error instanceof PermissionError
  )

  await write.run(
    {
      action: 'ingest_file',
      kb_id: 'kb1',
      file: 'doc.md',
      description: 'File desc',
      ocr_text: 'File OCR',
      transcript: 'File transcript',
      summary: 'File summary'
    },
    harness.call
  )
  assert.equal(calls.ingestInputs.at(-1).description, 'File desc')
  assert.equal(calls.ingestInputs.at(-1).ocrText, 'File OCR')
  assert.equal(calls.ingestInputs.at(-1).transcript, 'File transcript')
  assert.equal(calls.ingestInputs.at(-1).summary, 'File summary')

  await write.run(
    {
      action: 'ingest_url',
      kb_id: 'kb1',
      url: 'https://example.com/page',
      description: 'URL desc',
      ocr_text: 'URL OCR',
      transcript: 'URL transcript',
      summary: 'URL summary'
    },
    harness.call
  )
  assert.equal(calls.ingestInputs.at(-1).description, 'URL desc')
  assert.equal(calls.ingestInputs.at(-1).ocrText, 'URL OCR')
  assert.equal(calls.ingestInputs.at(-1).transcript, 'URL transcript')
  assert.equal(calls.ingestInputs.at(-1).summary, 'URL summary')

  const metaResult = await write.run(
    {
      action: 'update_meta',
      doc_id: 'doc1',
      description: 'Vision desc',
      ocr_text: 'OCR text',
      transcript: 'Transcript text',
      summary: 'Summary text'
    },
    harness.call
  )
  assert.equal(metaResult.ok, true)
  assert.deepEqual(calls.docMeta.at(-1), {
    docId: 'doc1',
    description: 'Vision desc',
    ocrText: 'OCR text',
    transcript: 'Transcript text',
    summary: 'Summary text'
  })
  await write.run({ action: 'update_meta', doc_id: 'doc1', description: 'Only description' }, harness.call)
  assert.deepEqual(calls.docMeta.at(-1), { docId: 'doc1', description: 'Only description' })
})

test('kb_manage transcribe enforces level 4, doc/kb ACL and forwards force', async () => {
  const { calls, readTool, allRule } = makeToolFactory()

  const low = readTool(3, allRule)
  const lowManage = low.tools.find((tool) => tool.name === 'kb_manage')
  assert.ok(lowManage !== undefined)
  await assert.rejects(
    lowManage.run({ action: 'transcribe', kb_id: 'kb1' }, low.call),
    (error) => error instanceof PermissionError
  )
  assert.equal(calls.transcribe.length, 0)

  const kb1Only = readTool(4, [{
    id: 'kb1-manage',
    match: { platform: 'test', userId: 'u1' },
    readableKbs: ['kb1'],
    writableKbs: ['kb1'],
    manageableKbs: ['kb1']
  }])
  const manage = kb1Only.tools.find((tool) => tool.name === 'kb_manage')
  assert.ok(manage !== undefined)

  const byDoc = await manage.run({ action: 'transcribe', doc_id: 'doc1', force: true }, kb1Only.call)
  assert.deepEqual(byDoc, { jobId: 'job-transcribe-doc' })
  assert.deepEqual(calls.transcribe.at(-1), { docId: 'doc1', force: true })

  const beforeDenied = calls.transcribe.length
  await assert.rejects(
    manage.run({ action: 'transcribe', doc_id: 'doc2' }, kb1Only.call),
    (error) => error instanceof PermissionError
  )
  await assert.rejects(
    manage.run({ action: 'transcribe', doc_id: 'missing' }, kb1Only.call),
    (error) => error instanceof PermissionError
  )
  await assert.rejects(
    manage.run({ action: 'transcribe', kb_id: 'kb2' }, kb1Only.call),
    (error) => error instanceof PermissionError
  )
  assert.equal(calls.transcribe.length, beforeDenied)

  const byKb = await manage.run({ action: 'transcribe', kb_id: 'kb1' }, kb1Only.call)
  assert.deepEqual(byKb, { jobId: 'job-transcribe-kb' })
  assert.deepEqual(calls.transcribe.at(-1), { kbId: 'kb1', force: false })
  await manage.run({ action: 'transcribe', kb_id: 'kb1', force: true }, kb1Only.call)
  assert.deepEqual(calls.transcribe.at(-1), { kbId: 'kb1', force: true })

  const wildcard = readTool(4, allRule)
  const wildcardManage = wildcard.tools.find((tool) => tool.name === 'kb_manage')
  assert.ok(wildcardManage !== undefined)
  await wildcardManage.run({ action: 'transcribe', doc_id: 'doc2' }, wildcard.call)
  assert.deepEqual(calls.transcribe.at(-1), { docId: 'doc2', force: false })
})

test('job routes list/filter/read/cancel jobs under admin and manageable scope', async () => {
  const headers = { authorization: 'Bearer good-token' }

  const denied = makeHarness({ level: 3 })
  const deniedList = await denied.call('GET', '/api/kb/jobs', { headers })
  assert.equal(deniedList.error?.code, 'FORBIDDEN')
  const deniedDetail = await denied.call('GET', '/api/kb/jobs/:jobId', {
    headers,
    params: { jobId: 'job-rb-1' }
  })
  assert.equal(deniedDetail.error?.code, 'FORBIDDEN')
  const deniedCancel = await denied.call('POST', '/api/kb/jobs/:jobId/cancel', {
    headers,
    params: { jobId: 'job-rb-1' }
  })
  assert.equal(deniedCancel.error?.code, 'FORBIDDEN')
  assert.equal(denied.calls.jobList.length, 0)
  assert.equal(denied.calls.jobCancel.length, 0)

  const full = makeHarness({ level: 5 })
  const all = await full.call('GET', '/api/kb/jobs', { headers })
  assert.equal(all.error, undefined)
  assert.deepEqual(all.res.body.jobs.map((job) => job.id), ['job-rb-1', 'job-tr-2', 'job-global-3'])
  assert.deepEqual(full.calls.jobList.at(-1), {})

  const filtered = await full.call('GET', '/api/kb/jobs', {
    headers,
    query: { kbId: 'kb1', kind: 'rebuild_index', status: 'running' }
  })
  assert.equal(filtered.error, undefined)
  assert.deepEqual(filtered.res.body.jobs.map((job) => job.id), ['job-rb-1'])
  assert.deepEqual(full.calls.jobList.at(-1), { kbId: 'kb1', kind: 'rebuild_index', status: 'running' })

  const badKind = await full.call('GET', '/api/kb/jobs', { headers, query: { kind: 'nope' } })
  assert.equal(badKind.error?.code, 'INVALID_ARGUMENT')
  const badStatus = await full.call('GET', '/api/kb/jobs', { headers, query: { status: 'nope' } })
  assert.equal(badStatus.error?.code, 'INVALID_ARGUMENT')

  const detail = await full.call('GET', '/api/kb/jobs/:jobId', {
    headers,
    params: { jobId: 'job-rb-1' }
  })
  assert.equal(detail.error, undefined)
  assert.equal(detail.res.body.job.id, 'job-rb-1')
  const missingDetail = await full.call('GET', '/api/kb/jobs/:jobId', {
    headers,
    params: { jobId: 'missing' }
  })
  assert.equal(missingDetail.error?.code, 'NOT_FOUND')

  const cancelled = await full.call('POST', '/api/kb/jobs/:jobId/cancel', {
    headers,
    params: { jobId: 'job-rb-1' }
  })
  assert.equal(cancelled.error, undefined)
  assert.equal(cancelled.res.body.ok, true)
  assert.equal(cancelled.res.body.job.status, 'cancelled')
  assert.deepEqual(full.calls.jobCancel, ['job-rb-1'])
  const missingCancel = await full.call('POST', '/api/kb/jobs/:jobId/cancel', {
    headers,
    params: { jobId: 'missing' }
  })
  assert.equal(missingCancel.error?.code, 'NOT_FOUND')
  assert.deepEqual(full.calls.jobCancel, ['job-rb-1'])

  const scoped = makeHarness({
    level: 4,
    rules: [{
      id: 'kb2-only',
      match: { platform: 'webui' },
      readableKbs: ['kb2'],
      writableKbs: ['kb2'],
      manageableKbs: ['kb2']
    }]
  })
  const scopedList = await scoped.call('GET', '/api/kb/jobs', { headers })
  assert.equal(scopedList.error, undefined)
  assert.deepEqual(scopedList.res.body.jobs.map((job) => job.id), ['job-tr-2'])
  const outOfScopeKb = await scoped.call('GET', '/api/kb/jobs', { headers, query: { kbId: 'kb1' } })
  assert.equal(outOfScopeKb.error?.code, 'FORBIDDEN')
  const hiddenDetail = await scoped.call('GET', '/api/kb/jobs/:jobId', {
    headers,
    params: { jobId: 'job-rb-1' }
  })
  assert.equal(hiddenDetail.error?.code, 'NOT_FOUND')
  const hiddenGlobal = await scoped.call('GET', '/api/kb/jobs/:jobId', {
    headers,
    params: { jobId: 'job-global-3' }
  })
  assert.equal(hiddenGlobal.error?.code, 'NOT_FOUND')
  const allowedDetail = await scoped.call('GET', '/api/kb/jobs/:jobId', {
    headers,
    params: { jobId: 'job-tr-2' }
  })
  assert.equal(allowedDetail.error, undefined)
  assert.equal(allowedDetail.res.body.job.id, 'job-tr-2')
  const hiddenCancel = await scoped.call('POST', '/api/kb/jobs/:jobId/cancel', {
    headers,
    params: { jobId: 'job-rb-1' }
  })
  assert.equal(hiddenCancel.error?.code, 'NOT_FOUND')
  assert.equal(scoped.calls.jobCancel.length, 0)
})

test('POST /api/kb/ingest/zip enforces admin/manageable ACL and forwards raw bytes', async () => {
  const headers = { authorization: 'Bearer good-token', 'content-type': 'application/zip' }
  const bodyBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3])

  const denied = makeHarness({ level: 3 })
  const deniedZip = await denied.call('POST', '/api/kb/ingest/zip', {
    headers,
    query: { kbId: 'kb1', fileName: 'pack.zip' },
    rawBody: bodyBytes
  })
  assert.equal(deniedZip.error?.code, 'FORBIDDEN')
  assert.equal(denied.calls.zip.length, 0)

  const full = makeHarness({ level: 5 })
  const missingKb = await full.call('POST', '/api/kb/ingest/zip', {
    headers,
    query: { fileName: 'pack.zip' },
    rawBody: bodyBytes
  })
  assert.equal(missingKb.error?.code, 'INVALID_ARGUMENT')
  const missingName = await full.call('POST', '/api/kb/ingest/zip', {
    headers,
    query: { kbId: 'kb1' },
    rawBody: bodyBytes
  })
  assert.equal(missingName.error?.code, 'INVALID_ARGUMENT')
  const empty = await full.call('POST', '/api/kb/ingest/zip', {
    headers,
    query: { kbId: 'kb1', fileName: 'pack.zip' },
    rawBody: new Uint8Array(0)
  })
  assert.equal(empty.error?.code, 'INVALID_ARGUMENT')
  assert.equal(full.calls.zip.length, 0)

  const uploaded = await full.call('POST', '/api/kb/ingest/zip', {
    headers,
    query: {
      kbId: 'kb1',
      fileName: 'pack.zip',
      folderPath: 'notes',
      docDate: '2026-01-01',
      effectiveFrom: '2026-01-01',
      effectiveUntil: '2026-02-01'
    },
    rawBody: bodyBytes
  })
  assert.equal(uploaded.error, undefined)
  assert.equal(uploaded.res.body.batch.total, 2)
  assert.deepEqual(uploaded.res.body.batch.entries.map((entry) => entry.status), ['imported', 'duplicate'])
  const input = full.calls.zip.at(-1)
  assert.equal(input.kbId, 'kb1')
  assert.equal(input.fileName, 'pack.zip')
  assert.deepEqual(Array.from(input.bytes), Array.from(bodyBytes))
  assert.equal(input.folderPath, 'notes')
  assert.equal(input.docDate, '2026-01-01')
  assert.equal(input.effectiveFrom, '2026-01-01')
  assert.equal(input.effectiveUntil, '2026-02-01')

  const scoped = makeHarness({
    level: 4,
    rules: [{
      id: 'kb2-only',
      match: { platform: 'webui' },
      readableKbs: ['kb2'],
      writableKbs: ['kb2'],
      manageableKbs: ['kb2']
    }]
  })
  const scopedDenied = await scoped.call('POST', '/api/kb/ingest/zip', {
    headers,
    query: { kbId: 'kb1', fileName: 'pack.zip' },
    rawBody: bodyBytes
  })
  assert.equal(scopedDenied.error?.code, 'FORBIDDEN')
  const scopedAllowed = await scoped.call('POST', '/api/kb/ingest/zip', {
    headers,
    query: { kbId: 'kb2', fileName: 'pack.zip' },
    rawBody: bodyBytes
  })
  assert.equal(scopedAllowed.error, undefined)
  assert.equal(scoped.calls.zip.at(-1).kbId, 'kb2')

  const failing = makeHarness({ level: 5 })
  failing.service.ingestZip = async () => {
    throw new SecurityError('ZIP_BOMB', 'zip uncompressed size exceeds limit')
  }
  const friendly = await failing.call('POST', '/api/kb/ingest/zip', {
    headers,
    query: { kbId: 'kb1', fileName: 'bomb.zip' },
    rawBody: bodyBytes
  })
  assert.equal(friendly.error?.code, 'INVALID_ARGUMENT')
  assert.equal(friendly.error?.message, '压缩包体积或条目数超出安全限制，已拒绝解压。')
})

test('kb_manage job_status enforces level 4 and filters jobs by manageable scope', async () => {
  const { calls, readTool, allRule } = makeToolFactory()

  const low = readTool(3, allRule)
  const lowManage = low.tools.find((tool) => tool.name === 'kb_manage')
  assert.ok(lowManage !== undefined)
  await assert.rejects(
    lowManage.run({ action: 'job_status' }, low.call),
    (error) => error instanceof PermissionError
  )
  assert.equal(calls.jobList.length, 0)

  const kb1Only = readTool(4, [{
    id: 'kb1-manage',
    match: { platform: 'test', userId: 'u1' },
    readableKbs: ['kb1'],
    writableKbs: ['kb1'],
    manageableKbs: ['kb1']
  }])
  const manage = kb1Only.tools.find((tool) => tool.name === 'kb_manage')
  assert.ok(manage !== undefined)

  const listed = await manage.run({ action: 'job_status' }, kb1Only.call)
  assert.deepEqual(listed.jobs.map((job) => job.id), ['job-rb-1'])
  assert.deepEqual(calls.jobList.at(-1), {})

  const filtered = await manage.run({ action: 'job_status', kb_id: 'kb1' }, kb1Only.call)
  assert.deepEqual(filtered.jobs.map((job) => job.id), ['job-rb-1'])
  assert.deepEqual(calls.jobList.at(-1), { kbId: 'kb1' })
  await assert.rejects(
    manage.run({ action: 'job_status', kb_id: 'kb2' }, kb1Only.call),
    (error) => error instanceof PermissionError
  )

  const single = await manage.run({ action: 'job_status', job_id: 'job-rb-1' }, kb1Only.call)
  assert.equal(single.job.id, 'job-rb-1')
  for (const jobId of ['job-tr-2', 'job-global-3', 'missing']) {
    await assert.rejects(
      manage.run({ action: 'job_status', job_id: jobId }, kb1Only.call),
      (error) => error instanceof PermissionError
    )
  }

  const wildcard = readTool(4, allRule)
  const wildcardManage = wildcard.tools.find((tool) => tool.name === 'kb_manage')
  assert.ok(wildcardManage !== undefined)
  const all = await wildcardManage.run({ action: 'job_status' }, wildcard.call)
  assert.deepEqual(all.jobs.map((job) => job.id), ['job-rb-1', 'job-tr-2', 'job-global-3'])
  const globalJob = await wildcardManage.run({ action: 'job_status', job_id: 'job-global-3' }, wildcard.call)
  assert.equal(globalJob.job.id, 'job-global-3')
})

test('kb_write ingest_file imports .zip archives as batches and preserves write/root ACL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-tools-zip-'))
  try {
    const zipBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 5, 6, 7, 8])
    writeFileSync(join(dir, 'pack.zip'), zipBytes)
    writeFileSync(join(dir, 'doc.md'), 'plain document')
    const permissions = { async levelOf() { return 4 } }
    const ctx = {
      get(name) {
        return name === 'permissions' ? permissions : undefined
      }
    }
    const calls = { zip: [], filePath: [] }
    const service = {
      store: { async getDocument() { return undefined } },
      kbAccessRef(id) {
        return { id, name: id === 'kb1' ? 'Research' : 'Other' }
      },
      async refreshKbMeta() {},
      listKbCatalog() {
        return [
          { id: 'kb1', name: 'Research', description: '' },
          { id: 'kb2', name: 'Other', description: '' }
        ]
      },
      async ingestZip(input) {
        calls.zip.push(input)
        return {
          total: 1,
          imported: 1,
          duplicate: 0,
          skipped: 0,
          failed: 0,
          entries: [{ path: 'pack/a.md', docId: 'zip-doc-1', status: 'imported' }]
        }
      },
      async ingestFilePath(input) {
        calls.filePath.push(input)
        return { doc: { id: 'file-doc-1' }, duplicate: false, indexed: false }
      }
    }
    const config = {
      knowledgeBaseId: 'kb1',
      publicKbs: [],
      mediaDir: dir,
      extraRoots: [],
      toolPrefix: 'kb_',
      rules: [{
        id: 'kb1-write',
        match: { platform: 'test', userId: 'u1' },
        readableKbs: ['kb1'],
        writableKbs: ['kb1'],
        manageableKbs: []
      }]
    }
    const tools = buildKbTools({ ctx, service, config })
    const write = tools.find((tool) => tool.name === 'kb_write')
    assert.ok(write !== undefined)
    const call = {
      location: { isDirect: true, platform: 'test', user: 'u1' },
      actor: { user: 'u1' }
    }

    const fromPath = await write.run(
      { action: 'ingest_file', kb_id: 'kb1', file: 'pack.zip', folder_path: 'imports', on_duplicate: 'skip' },
      call
    )
    assert.equal(fromPath.batch.entries[0].status, 'imported')
    assert.equal(calls.zip.length, 1)
    assert.equal(calls.zip[0].kbId, 'kb1')
    assert.equal(calls.zip[0].fileName, 'pack.zip')
    assert.deepEqual(Array.from(calls.zip[0].bytes), Array.from(zipBytes))
    assert.equal(calls.zip[0].folderPath, 'imports')
    assert.equal(calls.zip[0].onDuplicate, 'skip')

    const encoded = Buffer.from(zipBytes).toString('base64')
    const fromBase64 = await write.run(
      { action: 'ingest_file', kb_id: 'kb1', base64: `data:application/zip;base64,${encoded}`, title: 'notes.zip' },
      call
    )
    assert.equal(fromBase64.batch.total, 1)
    assert.equal(calls.zip.length, 2)
    assert.equal(calls.zip[1].fileName, 'notes.zip')
    assert.deepEqual(Array.from(calls.zip[1].bytes), Array.from(zipBytes))

    const regular = await write.run({ action: 'ingest_file', kb_id: 'kb1', file: 'doc.md' }, call)
    assert.equal(regular.doc.id, 'file-doc-1')
    assert.equal(calls.filePath.at(-1).fileName, 'doc.md')
    assert.equal(calls.zip.length, 2)

    await assert.rejects(
      write.run({ action: 'ingest_file', kb_id: 'kb1', file: '../escape.zip' }, call),
      (error) => error instanceof PermissionError
    )
    await assert.rejects(
      write.run({ action: 'ingest_file', kb_id: 'kb2', file: 'pack.zip' }, call),
      (error) => error instanceof PermissionError
    )
    await assert.rejects(
      write.run({ action: 'ingest_file', kb_id: 'kb1', url: 'https://example.com/page' }, call),
      (error) => error.name === 'InvalidArgumentError'
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('document file route serves original PDF with inline/download headers, byte ranges and 404 ACL isolation', async () => {
  const full = makeHarness({ level: 5 })
  const auth = { authorization: 'Bearer good-token' }
  const getFile = (harness, kbId, docId, { range, download } = {}) => harness.call(
    'GET',
    '/api/kb/:kbId/documents/:docId/file',
    {
      params: { kbId, docId },
      query: download === undefined ? {} : { download },
      headers: range === undefined ? auth : { ...auth, range }
    }
  )
  const encode5987 = (name) => encodeURIComponent(name).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  )

  const inline = await getFile(full, 'kb1', 'pdf1')
  assert.equal(inline.error, undefined)
  assert.equal(inline.res.status, 200)
  assert.equal(inline.res.headers.get('content-type'), 'application/pdf')
  assert.equal(inline.res.headers.get('cache-control'), 'private, max-age=3600')
  assert.equal(inline.res.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(inline.res.headers.get('accept-ranges'), 'bytes')
  assert.equal(inline.res.headers.get('content-length'), String(PDF_FILE_BYTES.length))
  const disposition = inline.res.headers.get('content-disposition')
  assert.ok(disposition.startsWith('inline; '))
  assert.ok(disposition.includes(`filename*=UTF-8''${encode5987('Paper朱_资源手册 2026.pdf')}`))
  assert.ok(disposition.includes('filename="Paper___2026.pdf"') || disposition.includes('filename="Paper_'))
  assert.deepEqual(Array.from(inline.res.body), Array.from(PDF_FILE_BYTES))
  assert.deepEqual(full.calls.documentFiles.at(-1), {
    kbId: 'kb1',
    docId: 'pdf1',
    options: { download: false }
  })

  const download = await getFile(full, 'kb1', 'pdf1', { download: '1' })
  assert.equal(download.error, undefined)
  assert.ok(download.res.headers.get('content-disposition').startsWith('attachment; '))
  assert.deepEqual(full.calls.documentFiles.at(-1).options, { download: true })

  const middle = await getFile(full, 'kb1', 'pdf1', { range: 'bytes=0-3' })
  assert.equal(middle.error, undefined)
  assert.equal(middle.res.status, 206)
  assert.equal(middle.res.headers.get('content-range'), `bytes 0-3/${PDF_FILE_BYTES.length}`)
  assert.equal(middle.res.headers.get('content-length'), '4')
  assert.equal(middle.res.headers.get('accept-ranges'), 'bytes')
  assert.deepEqual(Array.from(middle.res.body), Array.from(PDF_FILE_BYTES.slice(0, 4)))

  const openEnd = await getFile(full, 'kb1', 'pdf1', { range: 'bytes=4-' })
  assert.equal(openEnd.res.status, 206)
  assert.equal(openEnd.res.headers.get('content-range'), `bytes 4-${PDF_FILE_BYTES.length - 1}/${PDF_FILE_BYTES.length}`)
  assert.deepEqual(Array.from(openEnd.res.body), Array.from(PDF_FILE_BYTES.slice(4)))

  const suffix = await getFile(full, 'kb1', 'pdf1', { range: 'bytes=-4' })
  assert.equal(suffix.res.status, 206)
  assert.equal(
    suffix.res.headers.get('content-range'),
    `bytes ${PDF_FILE_BYTES.length - 4}-${PDF_FILE_BYTES.length - 1}/${PDF_FILE_BYTES.length}`
  )
  assert.deepEqual(Array.from(suffix.res.body), Array.from(PDF_FILE_BYTES.slice(-4)))

  const invalidRange = await getFile(full, 'kb1', 'pdf1', { range: 'bytes=999-' })
  assert.equal(invalidRange.error, undefined)
  assert.equal(invalidRange.res.status, 416)
  assert.equal(invalidRange.res.headers.get('content-range'), `bytes */${PDF_FILE_BYTES.length}`)
  assert.equal(invalidRange.res.body.byteLength, 0)

  const missing = await getFile(full, 'kb1', 'missing')
  assert.equal(missing.error?.code, 'NOT_FOUND')
  assert.equal(missing.res, undefined)

  const wrongKb = await getFile(full, 'kb2', 'pdf1')
  assert.equal(wrongKb.error?.code, 'NOT_FOUND')
  assert.equal(wrongKb.res, undefined)

  const injected = await getFile(full, 'kb1', 'evil1')
  assert.equal(injected.error, undefined)
  const safeDisposition = injected.res.headers.get('content-disposition')
  assert.equal(/[\r\n]/u.test(safeDisposition), false)
  assert.equal(injected.res.headers.get('x-injected'), null)
  assert.ok(safeDisposition.includes(`filename*=UTF-8''${encode5987('badX-Injected: 1.pdf')}`))

  const surrogate = await getFile(full, 'kb1', 'surrogate1')
  assert.equal(surrogate.error, undefined)
  assert.equal(surrogate.res.status, 200)
  const surrogateDisposition = surrogate.res.headers.get('content-disposition')
  assert.ok(surrogateDisposition.includes("filename*=UTF-8''bad%EF%BF%BDname.pdf"))
  assert.ok(surrogateDisposition.includes('filename="bad_name.pdf"'))
  assert.equal(surrogateDisposition.includes('\uD800'), false)

  const restricted = makeHarness({
    level: 4,
    rules: [{
      id: 'kb2-only',
      match: { platform: 'webui' },
      readableKbs: ['kb2'],
      writableKbs: ['kb2'],
      manageableKbs: ['kb2']
    }]
  })
  const beforeCalls = restricted.calls.documentFiles.length
  const denied = await getFile(restricted, 'kb1', 'pdf1')
  assert.equal(denied.error?.code, 'NOT_FOUND')
  assert.equal(denied.res, undefined)
  assert.equal(restricted.calls.documentFiles.length, beforeCalls)
})

test('POST /api/kb/document/:docId/vision-reparse requires admin + manageable doc and 404s unknown/out-of-scope', async () => {
  const auth = { authorization: 'Bearer good-token' }
  const full = makeHarness({ level: 5 })
  const started = await full.call('POST', '/api/kb/document/:docId/vision-reparse', {
    params: { docId: 'pdf1' },
    headers: auth
  })
  assert.equal(started.error, undefined)
  assert.deepEqual(started.res.body, { jobId: 'job-vision-reparse' })
  assert.deepEqual(full.calls.visionReparse, ['pdf1'])

  const unknown = await full.call('POST', '/api/kb/document/:docId/vision-reparse', {
    params: { docId: 'missing' },
    headers: auth
  })
  assert.equal(unknown.error?.code, 'NOT_FOUND')
  assert.deepEqual(full.calls.visionReparse, ['pdf1'])

  const restricted = makeHarness({
    level: 4,
    rules: [{
      id: 'kb1-only',
      match: { platform: 'webui' },
      readableKbs: ['kb1'],
      writableKbs: ['kb1'],
      manageableKbs: ['kb1']
    }]
  })
  const outOfScope = await restricted.call('POST', '/api/kb/document/:docId/vision-reparse', {
    params: { docId: 'pdf2' },
    headers: auth
  })
  assert.equal(outOfScope.error?.code, 'NOT_FOUND')
  assert.equal(restricted.calls.visionReparse.length, 0)

  const low = makeHarness({ level: 3 })
  const denied = await low.call('POST', '/api/kb/document/:docId/vision-reparse', {
    params: { docId: 'pdf1' },
    headers: auth
  })
  assert.equal(denied.error?.code, 'FORBIDDEN')
  assert.equal(low.calls.visionReparse.length, 0)

  const unauthenticated = await full.call('POST', '/api/kb/document/:docId/vision-reparse', {
    params: { docId: 'pdf1' }
  })
  assert.equal(unauthenticated.error?.code, 'UNAUTHORIZED')
})
