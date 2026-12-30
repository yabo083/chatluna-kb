import type { Context } from 'cordis'
import type { Response } from '@cordisjs/server'
import { ApiError, handler, ok, pathParam, type RouteRequest } from '@chatluna/server'
import { requireActionLevel } from '@chatluna/ui-server'
import { MAX_CROSS_KB_SEARCH, type KbService } from '../service.ts'
import { filterKbs, InvalidArgumentError, PermissionError } from '../infra/policy/acl.ts'
import { specIncludes, type KbScope, type ScopeConfig } from '../infra/policy/scope.ts'
import {
  authenticateWebuiRequest,
  getContextService,
  kbRefOf,
  resolveWebuiScope,
  UnauthorizedError,
  type WebuiIdentity
} from './route-acl.ts'
import { friendlyErrorMessage } from '../infra/friendly-error.ts'
import { validateIngestFolderPath, validateIngestSourcePath } from '../infra/ingest-paths.ts'
import { collectRuleOptions } from './rule-options.ts'
import { detectMagic, SecurityError } from '../infra/security.ts'
import type {
  KbDocKind,
  KbDocStatus,
  KbEmbedMedia,
  KbJobKind,
  KbJobStatus,
  KbJobView,
  KbObsidianExportManifest,
  KbSearchResult
} from '../types.ts'
import { isRecord, readField } from '../infra/unknown.ts'

export interface KbRoutesConfig extends ScopeConfig {
  knowledgeBaseId: string
  publicKbs: readonly string[]
  maxUploadMb: number
}

export interface KbRoutesDeps {
  ctx: Context
  service: KbService
  config: KbRoutesConfig
}

export const MAX_BODY_BYTES = 50 * 1024 * 1024
export const MAX_JSON_BODY_BYTES = 5 * 1024 * 1024
export const MAX_MULTIMODAL_JSON_BODY_BYTES = 16 * 1024 * 1024
export const MAX_MULTIMODAL_IMAGE_BYTES = 5 * 1024 * 1024
export const MAX_MULTIMODAL_AUDIO_BYTES = 10 * 1024 * 1024
const DATA_URI_PATTERN = /^data:([a-z0-9.+\-]+\/[a-z0-9.+\-]+);base64,([A-Za-z0-9+/=]+)$/iu
const STRICT_BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/u
const IMAGE_MIME_MAGIC: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/jpg': 'jpeg',
  'image/webp': 'webp',
  'image/gif': 'gif'
}
const AUDIO_MIME_MAGIC: Readonly<Record<string, string>> = {
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/ogg': 'ogg',
  'audio/opus': 'ogg',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
  'audio/webm': 'webm',
  'audio/aac': 'aac'
}
const STATUSES: Readonly<Record<string, KbDocStatus>> = {
  pending: 'pending',
  processing: 'processing',
  completed: 'completed',
  failed: 'failed',
  pending_transcribe: 'pending_transcribe'
}
const KINDS: Readonly<Record<string, KbDocKind>> = {
  text: 'text',
  image: 'image',
  pdf: 'pdf',
  audio: 'audio'
}
const JOB_KINDS: Readonly<Record<string, KbJobKind>> = {
  rebuild_index: 'rebuild_index',
  rebuild_vectors: 'rebuild_vectors',
  transcribe: 'transcribe'
}
const JOB_STATUSES: Readonly<Record<string, KbJobStatus>> = {
  queued: 'queued',
  running: 'running',
  completed: 'completed',
  failed: 'failed',
  cancelled: 'cancelled'
}

type RouteFn = (req: RouteRequest, res: Response, identity: WebuiIdentity) => Promise<void>

function routeHandler(
  ctx: Context,
  fn: RouteFn
): (req: RouteRequest, res: Response) => Promise<void> {
  return handler(async (req, res) => {
    try {
      const identity = await authenticateWebuiRequest(req, getContextService(ctx, 'chatluna:server'))
      await fn(req, res, identity)
    } catch (error) {
      if (error instanceof UnauthorizedError) throw new ApiError('UNAUTHORIZED', error.message)
      if (error instanceof InvalidArgumentError) throw new ApiError('INVALID_ARGUMENT', error.message)
      if (error instanceof PermissionError) throw new ApiError('FORBIDDEN', error.message)
      if (error instanceof SecurityError) throw new ApiError('INVALID_ARGUMENT', friendlyErrorMessage(error))
      throw error
    }
  }, ctx)
}

function stringBody(body: Record<string, unknown>, key: string, required = false): string | undefined {
  const value = readField(body, key)
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '' && required) throw new ApiError('INVALID_ARGUMENT', `${key} is required`)
    return trimmed
  }
  if (value === undefined || value === null) {
    if (required) throw new ApiError('INVALID_ARGUMENT', `${key} is required`)
    return undefined
  }
  throw new ApiError('INVALID_ARGUMENT', `${key} must be a string`)
}

function rawStringBody(body: Record<string, unknown>, key: string, required = false): string | undefined {
  const value = readField(body, key)
  if (typeof value === 'string') {
    if (required && value.trim() === '') throw new ApiError('INVALID_ARGUMENT', `${key} is required`)
    return value
  }
  if (value === undefined || value === null) {
    if (required) throw new ApiError('INVALID_ARGUMENT', `${key} is required`)
    return undefined
  }
  throw new ApiError('INVALID_ARGUMENT', `${key} must be a string`)
}

function stringArrayBody(body: Record<string, unknown>, key: string): string[] | undefined {
  const value = readField(body, key)
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === 'string')) {
    throw new ApiError('INVALID_ARGUMENT', `${key} must be an array of strings`)
  }
  return value
}

function nullableStringBody(body: Record<string, unknown>, key: string): string | null | undefined {
  const value = readField(body, key)
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value === 'string') return value.trim()
  throw new ApiError('INVALID_ARGUMENT', `${key} must be a string or null`)
}

function decodeMultimodalMedia(
  raw: string,
  kind: 'image' | 'audio',
  allowed: Readonly<Record<string, string>>,
  maxBytes: number
): KbEmbedMedia {
  const match = DATA_URI_PATTERN.exec(raw)
  if (match === null) throw new ApiError('INVALID_ARGUMENT', `${kind} must be a base64 data URI`)
  const mime = (match[1] ?? '').toLowerCase()
  const expectedMagic = Object.hasOwn(allowed, mime) ? allowed[mime] : undefined
  if (expectedMagic === undefined) throw new ApiError('INVALID_ARGUMENT', `unsupported ${kind} mime type`)
  const payload = match[2] ?? ''
  if (payload.length === 0 || payload.length % 4 !== 0 || !STRICT_BASE64_PATTERN.test(payload)) {
    throw new ApiError('INVALID_ARGUMENT', `${kind} base64 payload is invalid`)
  }
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0
  const decodedSize = (payload.length / 4) * 3 - padding
  if (decodedSize <= 0) throw new ApiError('INVALID_ARGUMENT', `${kind} is empty`)
  if (decodedSize > maxBytes) throw new ApiError('INVALID_ARGUMENT', `${kind} exceeds ${maxBytes} bytes`)
  const bytes = new Uint8Array(Buffer.from(payload, 'base64'))
  if (bytes.byteLength === 0) throw new ApiError('INVALID_ARGUMENT', `${kind} is empty`)
  if (bytes.byteLength > maxBytes) throw new ApiError('INVALID_ARGUMENT', `${kind} exceeds ${maxBytes} bytes`)
  if (detectMagic(bytes) !== expectedMagic) {
    throw new ApiError('INVALID_ARGUMENT', `${kind} content does not match ${mime}`)
  }
  return { bytes, mime }
}

function numberBody(body: Record<string, unknown>, key: string): number | undefined {
  const value = readField(body, key)
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ApiError('INVALID_ARGUMENT', `${key} must be a number`)
  }
  return value
}

function queryString(req: RouteRequest, key: string): string | undefined {
  const value = req.query.get(key)
  return value === null || value.trim() === '' ? undefined : value.trim()
}

function queryNumber(req: RouteRequest, key: string): number | undefined {
  const raw = req.query.get(key)
  if (raw === null || raw.trim() === '') return undefined
  const value = Number(raw)
  if (!Number.isFinite(value)) throw new ApiError('INVALID_ARGUMENT', `${key} must be a number`)
  return value
}

function optionalStatus(req: RouteRequest): KbDocStatus | undefined {
  const raw = req.query.get('status')
  if (raw === null || raw.trim() === '') return undefined
  const status = STATUSES[raw.trim()]
  if (status === undefined) throw new ApiError('INVALID_ARGUMENT', 'unknown document status')
  return status
}

function optionalKind(req: RouteRequest): KbDocKind | undefined {
  const raw = req.query.get('kind')
  if (raw === null || raw.trim() === '') return undefined
  const kind = KINDS[raw.trim()]
  if (kind === undefined) throw new ApiError('INVALID_ARGUMENT', 'unknown document kind')
  return kind
}

function optionalJobKind(req: RouteRequest): KbJobKind | undefined {
  const raw = req.query.get('kind')
  if (raw === null || raw.trim() === '') return undefined
  const kind = JOB_KINDS[raw.trim()]
  if (kind === undefined) throw new ApiError('INVALID_ARGUMENT', 'unknown job kind')
  return kind
}

function optionalJobStatus(req: RouteRequest): KbJobStatus | undefined {
  const raw = req.query.get('status')
  if (raw === null || raw.trim() === '') return undefined
  const status = JOB_STATUSES[raw.trim()]
  if (status === undefined) throw new ApiError('INVALID_ARGUMENT', 'unknown job status')
  return status
}

function optionalTags(req: RouteRequest): string[] | undefined {
  const raw = req.query.get('tags')
  if (raw === null || raw.trim() === '') return undefined
  const tags = raw
    .split(',')
    .map((tag) => tag.trim())
    .filter((tag) => tag !== '')
  return tags.length === 0 ? undefined : tags
}

function parseOnDuplicate(raw: string | undefined): 'skip' | 'update' | undefined {
  if (raw === undefined) return undefined
  if (raw === 'skip' || raw === 'update') return raw
  throw new ApiError('INVALID_ARGUMENT', 'onDuplicate must be skip or update')
}

function optionalOnDuplicateQuery(req: RouteRequest): 'skip' | 'update' | undefined {
  return parseOnDuplicate(queryString(req, 'onDuplicate'))
}

interface ByteRange {
  start: number
  end: number
}

function parseByteRange(raw: string, total: number): ByteRange | null {
  const match = /^bytes=(\d*)-(\d*)$/iu.exec(raw.trim())
  if (match === null || total <= 0) return null
  const startRaw = match[1] ?? ''
  const endRaw = match[2] ?? ''
  if (startRaw === '' && endRaw === '') return null
  if (startRaw === '') {
    const suffix = Number(endRaw)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null
    return { start: Math.max(0, total - suffix), end: total - 1 }
  }
  const start = Number(startRaw)
  if (!Number.isSafeInteger(start) || start >= total) return null
  if (endRaw === '') return { start, end: total - 1 }
  const end = Number(endRaw)
  if (!Number.isSafeInteger(end) || end < start) return null
  return { start, end: Math.min(end, total - 1) }
}

function byteView(bytes: Uint8Array, start: number, length: number): Uint8Array<ArrayBuffer> {
  const buffer = bytes.buffer
  if (buffer instanceof ArrayBuffer) return new Uint8Array(buffer, bytes.byteOffset + start, length)
  const copy = new Uint8Array(length)
  copy.set(bytes.subarray(start, start + length))
  return copy
}

function replaceLoneSurrogates(raw: string): string {
  let out = ''
  for (const char of raw) {
    const code = char.codePointAt(0) ?? 0
    out += code >= 0xd800 && code <= 0xdfff ? '\uFFFD' : char
  }
  return out
}

function sanitizeDispositionFilename(raw: string): string {
  const cleaned = replaceLoneSurrogates(raw)
    .replace(/[\u0000-\u001f\u007f-\u009f]/gu, '')
    .replace(/[\\/]/gu, '_')
    .trim()
  return cleaned === '' ? 'document' : cleaned
}

function asciiDispositionFilename(name: string, fallbackExt: string): string {
  let out = ''
  for (const char of name) {
    const code = char.codePointAt(0) ?? 0
    if (code >= 0x20 && code <= 0x7e && char !== '"' && char !== '\\' && char !== ';') out += char
    else out += '_'
  }
  out = out.replace(/_+/gu, '_').replace(/^[_ .]+|[_ .]+$/gu, '')
  return out === '' ? `document${fallbackExt}` : out
}

function encodeRfc5987(value: string): string {
  return encodeURIComponent(replaceLoneSurrogates(value)).replace(
    /[!'()*]/gu,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  )
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return typeof value === 'object' && value !== null && typeof Reflect.get(value, Symbol.asyncIterator) === 'function'
}

interface WebReadableLike {
  getReader(): { read(): Promise<{ done?: boolean; value?: unknown }>; releaseLock?(): void }
}

function isWebReadable(value: unknown): value is WebReadableLike {
  return typeof value === 'object' && value !== null && typeof Reflect.get(value, 'getReader') === 'function'
}

async function readBoundedBody(req: RouteRequest, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(req.headers.get('content-length') ?? '0')
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new ApiError('INVALID_ARGUMENT', 'request body exceeds size limit')
  }
  const raw: unknown = req
  const stream: unknown = readField(raw, 'body') ?? readField(raw, '_req')
  const chunks: Uint8Array[] = []
  let total = 0
  const push = (chunk: unknown): void => {
    let data: Uint8Array
    if (typeof chunk === 'string') data = Buffer.from(chunk)
    else if (chunk instanceof Uint8Array) data = chunk
    else if (chunk instanceof ArrayBuffer) data = new Uint8Array(chunk)
    else data = Buffer.from(String(chunk))
    total += data.byteLength
    if (total > maxBytes) throw new ApiError('INVALID_ARGUMENT', 'request body exceeds size limit')
    chunks.push(data)
  }
  if (isAsyncIterable(stream)) {
    for await (const chunk of stream) push(chunk)
  } else if (isWebReadable(stream)) {
    const reader = stream.getReader()
    try {
      while (true) {
        const result = await reader.read()
        if (result.done === true) break
        push(result.value)
      }
    } finally {
      reader.releaseLock?.()
    }
  } else {
    const arrayBuffer: unknown = readField(raw, 'arrayBuffer')
    if (typeof arrayBuffer !== 'function') {
      throw new ApiError('INVALID_ARGUMENT', 'request body stream is unavailable')
    }
    const buffer: unknown = await Reflect.apply(arrayBuffer, raw, [])
    if (!(buffer instanceof ArrayBuffer)) throw new ApiError('INVALID_ARGUMENT', 'request body stream is unavailable')
    push(buffer)
  }
  if (total === 0) throw new ApiError('INVALID_ARGUMENT', 'request body is empty')
  return Buffer.concat(chunks)
}

async function readJsonBody(
  req: RouteRequest,
  maxBytes: number = MAX_JSON_BODY_BYTES
): Promise<Record<string, unknown>> {
  const bytes = await readBoundedBody(req, maxBytes)
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    throw new ApiError('INVALID_ARGUMENT', 'request body must be valid JSON')
  }
  if (!isRecord(parsed)) throw new ApiError('INVALID_ARGUMENT', 'request body must be a JSON object')
  return parsed
}

export function registerKbRoutes(deps: KbRoutesDeps): void {
  const { ctx, service, config } = deps
  const maxUploadBytes = Math.max(1, Math.trunc(config.maxUploadMb)) * 1024 * 1024

  async function requireAdmin(identity: WebuiIdentity): Promise<void> {
    await requireActionLevel(ctx, { user: identity.user }, 4)
  }

  async function currentScope(identity: WebuiIdentity): Promise<KbScope> {
    return resolveWebuiScope(ctx, config, identity)
  }

  function readable(scope: KbScope, kbId: string): boolean {
    return specIncludes(scope.readableKbs, kbRefOf(service, kbId))
  }

  function requireReadable(scope: KbScope, kbId: string): void {
    if (!readable(scope, kbId)) throw new ApiError('NOT_FOUND', 'knowledge base not found')
  }

  function requireWritable(scope: KbScope, kbId: string): void {
    if (!specIncludes(scope.writableKbs, kbRefOf(service, kbId))) {
      throw new PermissionError('knowledge base is not writable')
    }
  }

  function requireManageable(scope: KbScope, kbId: string): void {
    if (!specIncludes(scope.manageableKbs, kbRefOf(service, kbId))) {
      throw new PermissionError('knowledge base is not manageable')
    }
  }

  function jobInScope(scope: KbScope, job: KbJobView): boolean {
    if (job.kbId === null) return specIncludes(scope.manageableKbs, { id: '*', name: '*' })
    return specIncludes(scope.manageableKbs, kbRefOf(service, job.kbId))
  }

  async function docKbId(docId: string): Promise<string> {
    const doc = await service.store.getDocument(docId)
    if (doc === undefined) throw new ApiError('NOT_FOUND', 'document not found')
    return doc.kb_id
  }

  ctx.std.server.get(
    '/api/kb/overview',
    routeHandler(ctx, async (req, res, identity) => {
      const scope = await currentScope(identity)
      const kbId = queryString(req, 'kbId')
      ok(res, await service.getOverview(kbId, scope))
    })
  )

  ctx.std.server.get(
    '/api/kb/engine',
    routeHandler(ctx, async (_req, res) => {
      ok(res, service.getEngineView())
    })
  )

  ctx.std.server.get(
    '/api/kb/metrics',
    routeHandler(ctx, async (_req, res, identity) => {
      await requireAdmin(identity)
      ok(res, await service.getMetricsAsync())
    })
  )

  ctx.std.server.get(
    '/api/kb/settings',
    routeHandler(ctx, async (_req, res, identity) => {
      await requireAdmin(identity)
      ok(res, await service.getSettings())
    })
  )

  ctx.std.server.get(
    '/api/kb/eg2/status',
    routeHandler(ctx, async (_req, res, identity) => {
      await requireAdmin(identity)
      ok(res, { status: await service.getEg2Status() })
    })
  )

  ctx.std.server.post(
    '/api/kb/eg2/probe',
    routeHandler(ctx, async (_req, res, identity) => {
      await requireAdmin(identity)
      ok(res, { status: await service.probeEg2() })
    })
  )

  ctx.std.server.post(
    '/api/kb/eg2/test',
    routeHandler(ctx, async (req, res, identity) => {
      await requireAdmin(identity)
      const body = await readJsonBody(req)
      ok(res, await service.testEg2Endpoint(body))
    })
  )

  ctx.std.server.post(
    '/api/kb/eg2/sync-framework-embed',
    routeHandler(ctx, async (req, res, identity) => {
      await requireAdmin(identity)
      const body = await readJsonBody(req)
      ok(res, await service.syncFrameworkEmbed(body))
    })
  )

  ctx.std.server.patch(
    '/api/kb/settings',
    routeHandler(ctx, async (req, res, identity) => {
      await requireAdmin(identity)
      const body = await readJsonBody(req)
      ok(res, await service.updateSettings(body))
    })
  )

  ctx.std.server.post(
    '/api/kb',
    routeHandler(ctx, async (req, res, identity) => {
      await requireAdmin(identity)
      const scope = await currentScope(identity)
      if (!specIncludes(scope.manageableKbs, { id: '*', name: '*' })) {
        throw new PermissionError('knowledge base creation is not allowed')
      }
      const body = await readJsonBody(req)
      const name = stringBody(body, 'name', true) ?? ''
      const description = stringBody(body, 'description')
      const embeddingModel = stringBody(body, 'embeddingModel')
      const embeddingDim = numberBody(body, 'embeddingDim')
      ok(
        res,
        await service.createKb({
          name,
          ...(description === undefined ? {} : { description }),
          ...(embeddingModel === undefined ? {} : { embeddingModel }),
          ...(embeddingDim === undefined ? {} : { embeddingDim })
        })
      )
    })
  )

  ctx.std.server.patch(
    '/api/kb/:kbId',
    routeHandler(ctx, async (req, res, identity) => {
      await requireAdmin(identity)
      const scope = await currentScope(identity)
      const kbId = decodeURIComponent(pathParam(req, 'kbId'))
      await service.refreshKbMeta()
      requireManageable(scope, kbId)
      const body = await readJsonBody(req)
      const name = stringBody(body, 'name')
      const description = stringBody(body, 'description')
      const embeddingModel = stringBody(body, 'embeddingModel')
      const embeddingDim = numberBody(body, 'embeddingDim')
      ok(
        res,
        await service.updateKb(kbId, {
          ...(name === undefined ? {} : { name }),
          ...(description === undefined ? {} : { description }),
          ...(embeddingModel === undefined ? {} : { embeddingModel }),
          ...(embeddingDim === undefined ? {} : { embeddingDim })
        })
      )
    })
  )

  ctx.std.server.get(
    '/api/kb/rules',
    routeHandler(ctx, async (_req, res, identity) => {
      await requireAdmin(identity)
      const scope = await currentScope(identity)
      if (!specIncludes(scope.manageableKbs, { id: '*', name: '*' })) {
        throw new PermissionError('routing rules are not manageable')
      }
      ok(res, await service.getRulesView())
    })
  )

  ctx.std.server.get(
    '/api/kb/rule-options',
    routeHandler(ctx, async (_req, res, identity) => {
      await requireAdmin(identity)
      const scope = await currentScope(identity)
      if (!specIncludes(scope.manageableKbs, { id: '*', name: '*' })) {
        throw new PermissionError('routing rules are not manageable')
      }
      const kbs = await service.getRulesView().then(
        (view) => view.kbs,
        () => []
      )
      ok(res, { options: await collectRuleOptions(ctx, kbs) })
    })
  )

  ctx.std.server.put(
    '/api/kb/rules',
    routeHandler(ctx, async (req, res, identity) => {
      await requireAdmin(identity)
      const scope = await currentScope(identity)
      if (!specIncludes(scope.manageableKbs, { id: '*', name: '*' })) {
        throw new PermissionError('routing rules are not manageable')
      }
      const body = await readJsonBody(req)
      ok(res, await service.setRules(readField(body, 'rules')))
    })
  )

  ctx.std.server.delete(
    '/api/kb/:kbId',
    routeHandler(ctx, async (req, res, identity) => {
      await requireAdmin(identity)
      const scope = await currentScope(identity)
      const kbId = decodeURIComponent(pathParam(req, 'kbId'))
      await service.refreshKbMeta()
      requireManageable(scope, kbId)
      ok(res, await service.deleteKb(kbId))
    })
  )

  ctx.std.server.get(
    '/api/kb/documents',
    routeHandler(ctx, async (req, res, identity) => {
      const scope = await currentScope(identity)
      const kbId = queryString(req, 'kbId') ?? scope.defaultKb ?? service.defaultKbId
      requireReadable(scope, kbId)
      const status = optionalStatus(req)
      const keyword = queryString(req, 'keyword')
      const folder = queryString(req, 'folder')
      const limit = queryNumber(req, 'limit')
      const offset = queryNumber(req, 'offset')
      const page = await service.listDocumentViewsPage(kbId, {
        ...(status === undefined ? {} : { status }),
        ...(keyword === undefined ? {} : { keyword }),
        ...(folder === undefined ? {} : { folder }),
        ...(limit === undefined ? {} : { limit }),
        ...(offset === undefined ? {} : { offset })
      })
      ok(res, { kbId, documents: page.documents, total: page.total })
    })
  )

  ctx.std.server.get(
    '/api/kb/folders',
    routeHandler(ctx, async (req, res, identity) => {
      const scope = await currentScope(identity)
      const kbId = queryString(req, 'kbId') ?? scope.defaultKb ?? service.defaultKbId
      requireReadable(scope, kbId)
      ok(res, await service.listFolders(kbId))
    })
  )

  ctx.std.server.patch(
    '/api/kb/document/:docId/meta',
    routeHandler(ctx, async (req, res, identity) => {
      await requireAdmin(identity)
      const scope = await currentScope(identity)
      const docId = decodeURIComponent(pathParam(req, 'docId'))
      requireManageable(scope, await docKbId(docId))
      const body = await readJsonBody(req)
      const title = stringBody(body, 'title')
      const folderPath = stringBody(body, 'folderPath')
      const tags = stringArrayBody(body, 'tags')
      const docDate = nullableStringBody(body, 'docDate')
      const effectiveFrom = nullableStringBody(body, 'effectiveFrom')
      const effectiveUntil = nullableStringBody(body, 'effectiveUntil')
      const description = stringBody(body, 'description')
      const ocrText = stringBody(body, 'ocrText')
      const transcript = stringBody(body, 'transcript')
      const summary = stringBody(body, 'summary')
      const updated = await service.updateMeta({
        docId,
        ...(title === undefined ? {} : { title }),
        ...(folderPath === undefined ? {} : { folderPath }),
        ...(tags === undefined ? {} : { tags }),
        ...(docDate === undefined ? {} : { docDate }),
        ...(effectiveFrom === undefined ? {} : { effectiveFrom }),
        ...(effectiveUntil === undefined ? {} : { effectiveUntil }),
        ...(description === undefined ? {} : { description }),
        ...(ocrText === undefined ? {} : { ocrText }),
        ...(transcript === undefined ? {} : { transcript }),
        ...(summary === undefined ? {} : { summary })
      })
      if (updated === undefined) throw new ApiError('NOT_FOUND', 'document not found')
      ok(res, { ok: true, doc: service.docListView(updated) })
    })
  )

  ctx.std.server.get(
    '/api/kb/document/:docId/raw',
    routeHandler(ctx, async (req, res, identity) => {
      const scope = await currentScope(identity)
      const docId = decodeURIComponent(pathParam(req, 'docId'))
      const row = await service.store.getDocument(docId)
      if (row === undefined || !readable(scope, row.kb_id)) {
        throw new ApiError('NOT_FOUND', 'document not found')
      }
      const editable = await service.getEditableDocument(docId)
      if (editable === undefined) throw new ApiError('NOT_FOUND', 'document not found')
      ok(res, editable)
    })
  )

  ctx.std.server.get(
    '/api/kb/document/:docId',
    routeHandler(ctx, async (req, res, identity) => {
      const scope = await currentScope(identity)
      const docId = decodeURIComponent(pathParam(req, 'docId'))
      const detail = await service.getDocDetail(docId)
      if (detail === undefined || !specIncludes(scope.readableKbs, kbRefOf(service, detail.doc.kb_id))) {
        throw new ApiError('NOT_FOUND', 'document not found')
      }
      ok(res, detail)
    })
  )

  ctx.std.server.patch(
    '/api/kb/document/:docId',
    routeHandler(ctx, async (req, res, identity) => {
      await requireAdmin(identity)
      const scope = await currentScope(identity)
      const docId = decodeURIComponent(pathParam(req, 'docId'))
      requireManageable(scope, await docKbId(docId))
      const body = await readJsonBody(req)
      const title = stringBody(body, 'title')
      const content = rawStringBody(body, 'content', true) ?? ''
      const updated = await service.updateDocContent({
        docId,
        ...(title === undefined ? {} : { title }),
        content
      })
      if (updated === undefined) throw new ApiError('NOT_FOUND', 'document not found')
      ok(res, { ok: true, doc: service.docListView(updated) })
    })
  )

  ctx.std.server.post(
    '/api/kb/search/multimodal',
    routeHandler(ctx, async (req, res, identity) => {
      const scope = await currentScope(identity)
      const body = await readJsonBody(req, MAX_MULTIMODAL_JSON_BODY_BYTES)

      const kbIdRaw = stringBody(body, 'kbId')
      const kbId = kbIdRaw !== undefined && kbIdRaw !== '' ? kbIdRaw : undefined
      const kbIdsRaw = readField(body, 'kbIds')
      let kbIds: string[] | undefined
      if (kbIdsRaw !== undefined) {
        if (!Array.isArray(kbIdsRaw) || kbIdsRaw.length === 0) {
          throw new ApiError('INVALID_ARGUMENT', 'kbIds must be a non-empty array of strings')
        }
        if (kbIdsRaw.length > MAX_CROSS_KB_SEARCH) {
          throw new ApiError('INVALID_ARGUMENT', `kbIds exceeds ${MAX_CROSS_KB_SEARCH} knowledge bases`)
        }
        const ids: string[] = []
        const seen = new Set<string>()
        for (const item of kbIdsRaw) {
          if (typeof item !== 'string') {
            throw new ApiError('INVALID_ARGUMENT', 'kbIds must be an array of strings')
          }
          const trimmed = item.trim()
          if (trimmed === '') throw new ApiError('INVALID_ARGUMENT', 'kbIds must not contain empty ids')
          if (seen.has(trimmed)) throw new ApiError('INVALID_ARGUMENT', 'kbIds must be unique')
          seen.add(trimmed)
          ids.push(trimmed)
        }
        kbIds = ids
      }
      if ((kbId === undefined) === (kbIds === undefined)) {
        throw new ApiError('INVALID_ARGUMENT', 'provide exactly one of kbId or kbIds')
      }

      const query = stringBody(body, 'query') ?? ''
      const imageRaw = rawStringBody(body, 'image')
      const audioRaw = rawStringBody(body, 'audio')
      const image = imageRaw !== undefined && imageRaw !== '' ? imageRaw : undefined
      const audio = audioRaw !== undefined && audioRaw !== '' ? audioRaw : undefined
      if (image !== undefined && audio !== undefined) {
        throw new ApiError('INVALID_ARGUMENT', 'image and audio cannot be combined')
      }
      if (query === '' && image === undefined && audio === undefined) {
        throw new ApiError('INVALID_ARGUMENT', 'query, image, or audio is required')
      }

      if (kbId !== undefined) {
        if (!readable(scope, kbId)) throw new ApiError('FORBIDDEN', 'knowledge base is not readable')
      } else {
        for (const id of kbIds ?? []) {
          if (!readable(scope, id)) throw new ApiError('FORBIDDEN', 'knowledge base is not readable')
        }
      }

      const queryImage = image === undefined
        ? undefined
        : decodeMultimodalMedia(image, 'image', IMAGE_MIME_MAGIC, MAX_MULTIMODAL_IMAGE_BYTES)
      const queryAudio = audio === undefined
        ? undefined
        : decodeMultimodalMedia(audio, 'audio', AUDIO_MIME_MAGIC, MAX_MULTIMODAL_AUDIO_BYTES)
      const media = {
        ...(queryImage === undefined ? {} : { queryImage }),
        ...(queryAudio === undefined ? {} : { queryAudio })
      }

      if (kbId !== undefined) {
        ok(res, await service.search({ kbId, query, ...media }))
        return
      }
      ok(res, await service.searchMulti(kbIds ?? [], { query, ...media }))
    })
  )

  ctx.std.server.get(
    '/api/kb/search',
    routeHandler(ctx, async (req, res, identity) => {
      const scope = await currentScope(identity)
      const query = queryString(req, 'query') ?? ''
      const k = queryNumber(req, 'k')
      const asOfDate = queryString(req, 'asOfDate') ?? queryString(req, 'as_of_date')
      const modeRaw = queryString(req, 'mode')
      const mode = modeRaw === 'keyword' ? 'keyword' : 'hybrid'
      const folder = queryString(req, 'folder')
      const kind = optionalKind(req)
      const tags = optionalTags(req)
      const docFilter = {
        ...(folder === undefined ? {} : { folder }),
        ...(kind === undefined ? {} : { kind }),
        ...(tags === undefined ? {} : { tags })
      }
      const requestedKb = queryString(req, 'kbId')
      if (requestedKb === '*') {
        if (typeof service.refreshKbMeta === 'function') await service.refreshKbMeta()
        const visibleIds = filterKbs(service.listKbCatalog(), scope.readableKbs)
          .map((kb) => (typeof kb.id === 'string' ? kb.id.trim() : ''))
          .filter((id) => id !== '')
          .slice(0, MAX_CROSS_KB_SEARCH)
        if (visibleIds.length === 0) throw new ApiError('NOT_FOUND', 'knowledge base not found')
        const result = await service.searchMulti(visibleIds, {
          query,
          ...(k === undefined ? {} : { k }),
          ...(asOfDate === undefined ? {} : { asOfDate }),
          mode,
          ...docFilter
        })
        ok(res, result)
        return
      }
      const kbId = requestedKb ?? scope.defaultKb ?? service.defaultKbId
      requireReadable(scope, kbId)
      const result: KbSearchResult = await service.search({
        kbId,
        query,
        ...(k === undefined ? {} : { k }),
        ...(asOfDate === undefined ? {} : { asOfDate }),
        mode,
        ...docFilter
      })
      ok(res, result)
    })
  )

  ctx.std.server.get(
    '/api/kb/probe',
    routeHandler(ctx, async (req, res, identity) => {
      const scope = await currentScope(identity)
      const query = queryString(req, 'query') ?? ''
      const asOfDate = queryString(req, 'asOfDate') ?? queryString(req, 'as_of_date')
      const folder = queryString(req, 'folder')
      const kind = optionalKind(req)
      const tags = optionalTags(req)
      const options = {
        ...(asOfDate === undefined ? {} : { asOfDate }),
        ...(folder === undefined ? {} : { folder }),
        ...(kind === undefined ? {} : { kind }),
        ...(tags === undefined ? {} : { tags })
      }
      const requestedKb = queryString(req, 'kbId')
      if (requestedKb === '*') {
        if (typeof service.refreshKbMeta === 'function') await service.refreshKbMeta()
        const visibleIds = filterKbs(service.listKbCatalog(), scope.readableKbs)
          .map((kb) => (typeof kb.id === 'string' ? kb.id.trim() : ''))
          .filter((id) => id !== '')
          .slice(0, MAX_CROSS_KB_SEARCH)
        if (visibleIds.length === 0) throw new ApiError('NOT_FOUND', 'knowledge base not found')
        ok(res, await service.probeMulti(visibleIds, query, options))
        return
      }
      const kbId = requestedKb ?? scope.defaultKb ?? service.defaultKbId
      requireReadable(scope, kbId)
      ok(res, await service.probe(kbId, query, options))
    })
  )

  // ACL-enforced asset route: unauthorized and missing both return 404 (never 403).
  ctx.std.server.get(
    '/api/kb/:kbId/assets/:assetId',
    routeHandler(ctx, async (req, res, identity) => {
      const scope = await currentScope(identity)
      const kbId = decodeURIComponent(pathParam(req, 'kbId'))
      const assetId = decodeURIComponent(pathParam(req, 'assetId'))
      if (!readable(scope, kbId)) throw new ApiError('NOT_FOUND', 'asset not found')
      const result = await service.getAssetResponse(kbId, assetId, scope)
      if (result.status !== 200) throw new ApiError('NOT_FOUND', 'asset not found')
      const bytes = result.asset.bytes
      const total = bytes.byteLength
      const rawRange = req.headers.get('range')
      let range: ByteRange | undefined
      if (rawRange !== null) {
        const parsed = parseByteRange(rawRange, total)
        if (parsed === null) {
          res.status = 416
          res.headers.set('content-range', `bytes */${total}`)
          res.body = new Uint8Array(0)
          return
        }
        range = parsed
      }
      res.headers.set('content-type', result.asset.mime)
      res.headers.set('cache-control', 'private, max-age=3600')
      res.headers.set('x-content-type-options', 'nosniff')
      res.headers.set('accept-ranges', 'bytes')
      if (range === undefined) {
        res.status = 200
        res.headers.set('content-length', String(total))
        res.body = byteView(bytes, 0, total)
        return
      }
      const length = range.end - range.start + 1
      res.status = 206
      res.headers.set('content-range', `bytes ${range.start}-${range.end}/${total}`)
      res.headers.set('content-length', String(length))
      res.body = byteView(bytes, range.start, length)
    })
  )

  // ACL-enforced original document stream: unauthorized and missing both return 404.
  ctx.std.server.get(
    '/api/kb/:kbId/documents/:docId/file',
    routeHandler(ctx, async (req, res, identity) => {
      const scope = await currentScope(identity)
      const kbId = decodeURIComponent(pathParam(req, 'kbId'))
      const docId = decodeURIComponent(pathParam(req, 'docId'))
      if (!readable(scope, kbId)) throw new ApiError('NOT_FOUND', 'document file not found')
      const download = queryString(req, 'download') === '1'
      const result = await service.getDocumentFileResponse(kbId, docId, scope, { download })
      if (result.status !== 200) throw new ApiError('NOT_FOUND', 'document file not found')
      const bytes = result.bytes
      const total = bytes.byteLength
      const rawRange = req.headers.get('range')
      let range: ByteRange | undefined
      if (rawRange !== null) {
        const parsed = parseByteRange(rawRange, total)
        if (parsed === null) {
          res.status = 416
          res.headers.set('content-range', `bytes */${total}`)
          res.body = new Uint8Array(0)
          return
        }
        range = parsed
      }
      const filename = sanitizeDispositionFilename(result.fileName)
      const fallbackExt = result.mime === 'application/pdf' ? '.pdf' : ''
      const disposition = download ? 'attachment' : 'inline'
      res.headers.set(
        'content-disposition',
        `${disposition}; filename="${asciiDispositionFilename(filename, fallbackExt)}"; filename*=UTF-8''${encodeRfc5987(filename)}`
      )
      res.headers.set('content-type', result.mime)
      res.headers.set('cache-control', 'private, max-age=3600')
      res.headers.set('x-content-type-options', 'nosniff')
      res.headers.set('accept-ranges', 'bytes')
      if (range === undefined) {
        res.status = 200
        res.headers.set('content-length', String(total))
        res.body = byteView(bytes, 0, total)
        return
      }
      const length = range.end - range.start + 1
      res.status = 206
      res.headers.set('content-range', `bytes ${range.start}-${range.end}/${total}`)
      res.headers.set('content-length', String(length))
      res.body = byteView(bytes, range.start, length)
    })
  )

  // Obsidian markdown export: ACL-readable, text body or JSON manifest.
  ctx.std.server.get(
    '/api/kb/:kbId/documents/:docId/export',
    routeHandler(ctx, async (req, res, identity) => {
      const scope = await currentScope(identity)
      const kbId = decodeURIComponent(pathParam(req, 'kbId'))
      const docId = decodeURIComponent(pathParam(req, 'docId'))
      if (!readable(scope, kbId)) throw new ApiError('NOT_FOUND', 'document not found')
      const format = queryString(req, 'format') ?? 'obsidian'
      if (format !== 'obsidian') throw new ApiError('INVALID_ARGUMENT', 'unsupported export format')
      const result = await service.exportObsidian(kbId, docId, scope)
      if (result.status !== 200) throw new ApiError('NOT_FOUND', 'document not found')
      const accept = (req.headers.get('accept') ?? '').toLowerCase()
      const manifest = queryString(req, 'manifest') === '1' || accept.includes('application/json')
      if (manifest) {
        const body: KbObsidianExportManifest = {
          format: 'obsidian',
          fileName: result.fileName,
          markdown: result.markdown,
          frontmatter: result.frontmatter,
          attachments: result.attachments
        }
        ok(res, body)
        return
      }
      const download = queryString(req, 'download') === '1'
      const filename = sanitizeDispositionFilename(result.fileName)
      const bytes = new TextEncoder().encode(result.markdown)
      res.status = 200
      res.headers.set(
        'content-disposition',
        `${download ? 'attachment' : 'inline'}; filename="${asciiDispositionFilename(filename, '.md')}"; filename*=UTF-8''${encodeRfc5987(filename)}`
      )
      res.headers.set('content-type', 'text/markdown; charset=utf-8')
      res.headers.set('cache-control', 'private, no-store')
      res.headers.set('x-content-type-options', 'nosniff')
      res.headers.set('content-length', String(bytes.byteLength))
      res.body = byteView(bytes, 0, bytes.byteLength)
    })
  )

  ctx.std.server.post(
    '/api/kb/ingest/text',
    routeHandler(ctx, async (req, res, identity) => {
      await requireAdmin(identity)
      const scope = await currentScope(identity)
      const body = await readJsonBody(req)
      const kbId = stringBody(body, 'kbId') ?? scope.defaultKb ?? service.defaultKbId
      requireWritable(scope, kbId)
      const title = stringBody(body, 'title', true) ?? ''
      const content = stringBody(body, 'content', true) ?? ''
      const fileName = stringBody(body, 'fileName')
      const docDate = stringBody(body, 'docDate')
      const effectiveFrom = stringBody(body, 'effectiveFrom')
      const effectiveUntil = stringBody(body, 'effectiveUntil')
      const folderPathRaw = stringBody(body, 'folderPath')
      const sourcePathRaw = stringBody(body, 'sourcePath')
      const folderPath = folderPathRaw === undefined ? undefined : validateIngestFolderPath(folderPathRaw)
      const sourcePath = sourcePathRaw === undefined ? undefined : validateIngestSourcePath(sourcePathRaw)
      const onDuplicate = parseOnDuplicate(stringBody(body, 'onDuplicate'))
      const tags = stringArrayBody(body, 'tags')
      ok(
        res,
        await service.ingestText({
          kbId,
          title,
          content,
          ...(fileName === undefined ? {} : { fileName }),
          ...(folderPath === undefined ? {} : { folderPath }),
          ...(sourcePath === undefined ? {} : { sourcePath }),
          ...(onDuplicate === undefined ? {} : { onDuplicate }),
          ...(tags === undefined ? {} : { tags }),
          ...(docDate === undefined ? {} : { docDate }),
          ...(effectiveFrom === undefined ? {} : { effectiveFrom }),
          ...(effectiveUntil === undefined ? {} : { effectiveUntil })
        })
      )
    })
  )

  ctx.std.server.post(
    '/api/kb/ingest/url',
    routeHandler(ctx, async (req, res, identity) => {
      await requireAdmin(identity)
      const scope = await currentScope(identity)
      const body = await readJsonBody(req)
      const kbId = stringBody(body, 'kbId') ?? scope.defaultKb ?? service.defaultKbId
      requireWritable(scope, kbId)
      const url = stringBody(body, 'url', true) ?? ''
      const title = stringBody(body, 'title')
      const docDate = stringBody(body, 'docDate')
      const effectiveFrom = stringBody(body, 'effectiveFrom')
      const effectiveUntil = stringBody(body, 'effectiveUntil')
      ok(
        res,
        await service.ingestUrl({
          kbId,
          url,
          ...(title === undefined ? {} : { title }),
          ...(docDate === undefined ? {} : { docDate }),
          ...(effectiveFrom === undefined ? {} : { effectiveFrom }),
          ...(effectiveUntil === undefined ? {} : { effectiveUntil })
        })
      )
    })
  )

  // Raw file upload: bytes are streamed into a bounded buffer (never base64-inflated).
  ctx.std.server.post(
    '/api/kb/ingest/file',
    routeHandler(ctx, async (req, res, identity) => {
      await requireAdmin(identity)
      const scope = await currentScope(identity)
      const kbId = queryString(req, 'kbId') ?? scope.defaultKb ?? service.defaultKbId
      requireWritable(scope, kbId)
      const fileName = queryString(req, 'fileName') ?? ''
      if (fileName === '') throw new ApiError('INVALID_ARGUMENT', 'fileName query parameter is required')
      const title = queryString(req, 'title')
      const docDate = queryString(req, 'docDate')
      const effectiveFrom = queryString(req, 'effectiveFrom')
      const effectiveUntil = queryString(req, 'effectiveUntil')
      const folderPathRaw = queryString(req, 'folderPath')
      const sourcePathRaw = queryString(req, 'sourcePath')
      const folderPath = folderPathRaw === undefined ? undefined : validateIngestFolderPath(folderPathRaw)
      const sourcePath = sourcePathRaw === undefined ? undefined : validateIngestSourcePath(sourcePathRaw)
      const onDuplicate = optionalOnDuplicateQuery(req)
      const bytes = await readBoundedBody(req, Math.min(MAX_BODY_BYTES, maxUploadBytes))
      ok(
        res,
        await service.ingestFile({
          kbId,
          fileName,
          bytes,
          ...(title === undefined ? {} : { title }),
          ...(folderPath === undefined ? {} : { folderPath }),
          ...(sourcePath === undefined ? {} : { sourcePath }),
          ...(onDuplicate === undefined ? {} : { onDuplicate }),
          ...(docDate === undefined ? {} : { docDate }),
          ...(effectiveFrom === undefined ? {} : { effectiveFrom }),
          ...(effectiveUntil === undefined ? {} : { effectiveUntil })
        })
      )
    })
  )

  // Raw zip batch upload: bounded bytes, preserve archive folder paths as folder_path.
  ctx.std.server.post(
    '/api/kb/ingest/zip',
    routeHandler(ctx, async (req, res, identity) => {
      await requireAdmin(identity)
      const scope = await currentScope(identity)
      const kbId = queryString(req, 'kbId')
      if (kbId === undefined) throw new ApiError('INVALID_ARGUMENT', 'kbId query parameter is required')
      const fileName = queryString(req, 'fileName')
      if (fileName === undefined) throw new ApiError('INVALID_ARGUMENT', 'fileName query parameter is required')
      requireManageable(scope, kbId)
      const folderPathRaw = queryString(req, 'folderPath')
      const folderPath = folderPathRaw === undefined ? undefined : validateIngestFolderPath(folderPathRaw)
      const docDate = queryString(req, 'docDate')
      const effectiveFrom = queryString(req, 'effectiveFrom')
      const effectiveUntil = queryString(req, 'effectiveUntil')
      const onDuplicate = optionalOnDuplicateQuery(req)
      const bytes = await readBoundedBody(req, Math.min(MAX_BODY_BYTES, maxUploadBytes))
      if (bytes.byteLength === 0) throw new ApiError('INVALID_ARGUMENT', 'request body is empty')
      const batch = await service.ingestZip({
        kbId,
        fileName,
        bytes,
        ...(folderPath === undefined ? {} : { folderPath }),
        ...(onDuplicate === undefined ? {} : { onDuplicate }),
        ...(docDate === undefined ? {} : { docDate }),
        ...(effectiveFrom === undefined ? {} : { effectiveFrom }),
        ...(effectiveUntil === undefined ? {} : { effectiveUntil })
      })
      ok(res, { batch })
    })
  )

  ctx.std.server.post(
    '/api/kb/transcribe',
    routeHandler(ctx, async (req, res, identity) => {
      await requireAdmin(identity)
      const scope = await currentScope(identity)
      const body = await readJsonBody(req)
      const docIdRaw = stringBody(body, 'docId')
      const force = readField(body, 'force') === true
      if (docIdRaw !== undefined && docIdRaw !== '') {
        const doc = await service.store.getDocument(docIdRaw)
        if (doc === undefined) throw new ApiError('NOT_FOUND', 'document not found')
        requireManageable(scope, doc.kb_id)
        const started = await service.startTranscribeJob({ docId: docIdRaw, force })
        ok(res, { jobId: started.jobId })
        return
      }
      const kbIdRaw = stringBody(body, 'kbId')
      const kbId = kbIdRaw !== undefined && kbIdRaw !== '' ? kbIdRaw : scope.defaultKb ?? service.defaultKbId
      requireManageable(scope, kbId)
      const started = await service.startTranscribeJob({ kbId, force })
      ok(res, { jobId: started.jobId })
    })
  )

  ctx.std.server.post(
    '/api/kb/document/:docId/reparse',
    routeHandler(ctx, async (req, res, identity) => {
      await requireAdmin(identity)
      const scope = await currentScope(identity)
      const docId = decodeURIComponent(pathParam(req, 'docId'))
      requireManageable(scope, await docKbId(docId))
      const updated = await service.reparseDoc(docId)
      if (updated === undefined) throw new ApiError('NOT_FOUND', 'document not found')
      ok(res, { ok: true, doc: service.docListView(updated) })
    })
  )

  // Manual @vision reparse: admin + manageable doc; unknown/out-of-scope both 404.
  ctx.std.server.post(
    '/api/kb/document/:docId/vision-reparse',
    routeHandler(ctx, async (req, res, identity) => {
      await requireAdmin(identity)
      const scope = await currentScope(identity)
      const docId = decodeURIComponent(pathParam(req, 'docId'))
      const doc = await service.store.getDocument(docId)
      if (doc === undefined || !specIncludes(scope.manageableKbs, kbRefOf(service, doc.kb_id))) {
        throw new ApiError('NOT_FOUND', 'document not found')
      }
      const started = await service.startPdfVisionReparseJob(docId)
      ok(res, { jobId: started.jobId })
    })
  )

  ctx.std.server.delete(
    '/api/kb/document/:docId',
    routeHandler(ctx, async (req, res, identity) => {
      await requireAdmin(identity)
      const scope = await currentScope(identity)
      const docId = decodeURIComponent(pathParam(req, 'docId'))
      requireManageable(scope, await docKbId(docId))
      const result = await service.deleteDoc(docId)
      if (!result.deleted) throw new ApiError('NOT_FOUND', 'document not found')
      ok(res, result)
    })
  )

  ctx.std.server.post(
    '/api/kb/rebuild',
    routeHandler(ctx, async (req, res, identity) => {
      await requireAdmin(identity)
      const scope = await currentScope(identity)
      const body = await readJsonBody(req)
      const kbId = stringBody(body, 'kbId') ?? scope.defaultKb ?? service.defaultKbId
      requireManageable(scope, kbId)
      const started = await service.startRebuildIndexJob(kbId)
      ok(res, { jobId: started.jobId })
    })
  )

  ctx.std.server.post(
    '/api/kb/rebuild-vectors',
    routeHandler(ctx, async (req, res, identity) => {
      await requireAdmin(identity)
      const scope = await currentScope(identity)
      const body = await readJsonBody(req)
      const kbId = stringBody(body, 'kbId') ?? scope.defaultKb ?? service.defaultKbId
      requireManageable(scope, kbId)
      const started = await service.startRebuildVectorsJob(kbId)
      ok(res, { jobId: started.jobId })
    })
  )

  ctx.std.server.get(
    '/api/kb/jobs',
    routeHandler(ctx, async (req, res, identity) => {
      await requireAdmin(identity)
      const scope = await currentScope(identity)
      const kbId = queryString(req, 'kbId')
      if (kbId !== undefined) requireManageable(scope, kbId)
      const kind = optionalJobKind(req)
      const status = optionalJobStatus(req)
      const filter = {
        ...(kbId === undefined ? {} : { kbId }),
        ...(kind === undefined ? {} : { kind }),
        ...(status === undefined ? {} : { status })
      }
      const jobs = service.listJobs(filter).filter((job) => jobInScope(scope, job))
      ok(res, { jobs })
    })
  )

  ctx.std.server.get(
    '/api/kb/jobs/:jobId',
    routeHandler(ctx, async (req, res, identity) => {
      await requireAdmin(identity)
      const scope = await currentScope(identity)
      const jobId = decodeURIComponent(pathParam(req, 'jobId'))
      const job = service.getJob(jobId)
      if (job === undefined || !jobInScope(scope, job)) throw new ApiError('NOT_FOUND', 'job not found')
      ok(res, { job })
    })
  )

  ctx.std.server.post(
    '/api/kb/jobs/:jobId/cancel',
    routeHandler(ctx, async (req, res, identity) => {
      await requireAdmin(identity)
      const scope = await currentScope(identity)
      const jobId = decodeURIComponent(pathParam(req, 'jobId'))
      const job = service.getJob(jobId)
      if (job === undefined || !jobInScope(scope, job)) throw new ApiError('NOT_FOUND', 'job not found')
      const result = await service.cancelJob(jobId)
      if (result === undefined) throw new ApiError('NOT_FOUND', 'job not found')
      ok(res, { ok: result.ok, job: result.job })
    })
  )
}
