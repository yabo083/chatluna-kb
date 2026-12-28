import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, relative } from 'node:path'
import { chunkDocument } from '../infra/chunker.ts'
import { Eg2EmbedError } from '../runtime/embed-router.ts'
import type { KbExtensionRegistry, RegisteredExtractor } from './extensions.ts'
import { normalizeFolderPath } from '../infra/folder-path.ts'
import { MAX_VISION_TAG_CHARS, MAX_VISION_TAGS, readAudioMeta, readVisionMeta } from '../infra/multimodal.ts'
import { InvalidArgumentError } from '../infra/policy/acl.ts'
import { redactSecrets } from '../infra/redact.ts'
import {
  assertSafeRelativePath,
  assertSafeUpload,
  detectMagic,
  extensionOf,
  fileTypeOfExtension,
  MAX_UPLOAD_BYTES,
  mimeForExtension,
  resolveInsideRoot,
  SecurityError
} from '../infra/security.ts'
import { MAX_TAG_CHARS, MAX_TAGS, sanitizeTags } from '../infra/tags.ts'
import {
  MAX_META_BYTES,
  MAX_QUERY_MEDIA_BYTES,
  MAX_ENRICHER_META_BYTES,
  MAX_ENRICHER_META_CHARS,
  MAX_ENRICHER_META_DEPTH,
  MAX_ENRICHER_META_KEYS,
  MAX_ENRICHER_META_ARRAY,
  MAX_ENRICHER_META_STRING,
  MAX_ENRICHER_SUMMARY_CHARS,
  MAX_INLINE_IMAGE_BYTES,
  MAX_INGEST_TEXT_BYTES,
  MAX_INGEST_TEXT_CHARS,
  MAX_TRANSCRIBE_ERROR_CHARS,
  MIME_SETTING_PATTERN,
  MIME_TOKEN_PATTERN,
  PDF_VISION_GENERIC_FAILURE_MESSAGE,
  PDF_VISION_TIMEOUT_MESSAGE,
  RESERVED_META_KEYS
} from '../infra/constants.ts'
import {
  clipText,
  hasAudioContent,
  hasVisionContent,
  isInlineImageAsset,
  metaObject,
  parseMetaJson,
  redactAndClip,
  validateTextLength
} from '../infra/meta.ts'
export { hasAudioContent, hasVisionContent }
import type {
  EnrichmentRecord,
  ParsedEnricherOutput,
  ResolvedCustomUpload
} from './types.ts'
import type {
  KbAudioMeta,
  KbDocKind,
  KbDocumentRow,
  KbEmbedMedia,
  KbVisionMeta,
  ParsedDocument
} from '../types.ts'
import { isRecord, readField } from '../infra/unknown.ts'

export function readVisionMetaOf(doc: KbDocumentRow): KbVisionMeta | undefined {
  return readVisionMeta(parseMetaJson(doc.meta_json))
}

export function readAudioMetaOf(doc: KbDocumentRow): KbAudioMeta | undefined {
  return readAudioMeta(parseMetaJson(doc.meta_json))
}

export function isNodeBOfflineError(error: unknown): boolean {
  return (
    error instanceof Eg2EmbedError &&
    (error.code === 'EG2_MULTIMODAL_NODE_OFFLINE' ||
      error.code === 'EG2_TIMEOUT' ||
      error.code === 'EG2_DISABLED')
  )
}

/** Pure visual candidate: direct native multimodal media with no recognized text content. */
export function isPureMultimodalDoc(doc: KbDocumentRow, payloadMatchSource: unknown): boolean {
  if (isInlineImageAsset(doc)) return false
  if (doc.kind !== 'image' && doc.kind !== 'audio') return false
  const meta = metaObject(doc.meta_json)
  const marker =
    meta['directMultimodal'] === true ||
    meta['embedMode'] === 'native_multimodal' ||
    payloadMatchSource === 'multimodal_vector'
  if (!marker) return false
  if (doc.kind === 'image') return !hasVisionContent(readVisionMeta(meta))
  return !hasAudioContent(readAudioMeta(meta))
}

/** True when an inline child image still needs a direct combined multimodal embedding. */
export function inlineChildNeedsDirect(doc: KbDocumentRow): boolean {
  if (doc.kind !== 'image' || doc.parent_doc_id === null || doc.parent_doc_id === '') return false
  if (doc.storage_id === '') return false
  const meta = metaObject(doc.meta_json)
  const vision = readVisionMeta(meta)
  if (hasVisionContent(vision)) return false
  return (
    meta['directMultimodal'] === true ||
    vision?.status === 'untranscribed' ||
    vision?.status === 'failed' ||
    vision === undefined
  )
}

export function validateEmbeddingVectors(raw: unknown, expectedCount: number): number[][] {
  if (!Array.isArray(raw) || raw.length !== expectedCount) {
    throw new Error('embedding count mismatch')
  }
  const out: number[][] = []
  for (const item of raw) {
    if (!Array.isArray(item) || item.length === 0) throw new Error('invalid embedding vector')
    const vector: number[] = []
    for (const value of item) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error('embedding vector must contain finite numbers')
      }
      vector.push(value)
    }
    out.push(vector)
  }
  return out
}

export function validateQueryMedia(raw: unknown, field: 'queryImage' | 'queryAudio'): KbEmbedMedia | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) throw new InvalidArgumentError(`${field} must contain bytes and mime`)
  const bytes = raw['bytes']
  const mimeRaw = raw['mime']
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw new InvalidArgumentError(`${field}.bytes must be a non-empty Uint8Array`)
  }
  if (bytes.byteLength > MAX_QUERY_MEDIA_BYTES) {
    throw new InvalidArgumentError(`${field}.bytes exceeds ${MAX_QUERY_MEDIA_BYTES} bytes`)
  }
  if (typeof mimeRaw !== 'string') throw new InvalidArgumentError(`${field}.mime must be a string`)
  const mime = mimeRaw.trim()
  if (mime === '' || mime.length > 127 || !MIME_SETTING_PATTERN.test(mime)) {
    throw new InvalidArgumentError(`${field}.mime is invalid`)
  }
  return { bytes, mime }
}

export function sanitizeMimeType(raw: string): string {
  const trimmed = raw.trim().toLowerCase()
  if (trimmed === '' || trimmed.length > 127 || !MIME_TOKEN_PATTERN.test(trimmed)) return ''
  return trimmed
}

export function documentFileMime(doc: KbDocumentRow): string {
  const explicit = sanitizeMimeType(doc.mime)
  if (explicit !== '') return explicit
  const ext = extensionOf(doc.file_name) || (doc.kind === 'pdf' ? 'pdf' : '')
  if (ext !== '') {
    const inferred = mimeForExtension(ext)
    if (inferred !== 'application/octet-stream') return inferred
  }
  return doc.kind === 'pdf' ? 'application/pdf' : 'application/octet-stream'
}

export function documentFileName(doc: KbDocumentRow): string {
  const raw = doc.file_name.trim() !== '' ? doc.file_name.trim() : doc.title.trim()
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/gu, '').trim()
  return cleaned !== '' ? cleaned : `${doc.id}.bin`
}

/** True when `latest` still points at the exact blob/status snapshot a PDF job started with. */
export function sameVisionDocIdentity(snapshot: KbDocumentRow, latest: KbDocumentRow): boolean {
  return (
    latest.id === snapshot.id &&
    latest.kb_id === snapshot.kb_id &&
    snapshot.kind === 'pdf' &&
    latest.kind === 'pdf' &&
    latest.status === snapshot.status &&
    latest.storage_id === snapshot.storage_id &&
    latest.content_sha256 === snapshot.content_sha256
  )
}

/** Redact + map vision failures to a concise user-facing reason (never raw provider errors). */
export function friendlyVisionFailure(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const safe = redactAndClip(raw, MAX_TRANSCRIBE_ERROR_CHARS)
  if (safe !== '' && /[\u3400-\u9fff]/u.test(safe)) return safe
  if (/timed? ?out/iu.test(safe)) return '视觉模型调用超时，请稍后重试。'
  if (/unavailable/iu.test(safe)) return '视觉模型服务不可用，请检查 @vision 配置。'
  return PDF_VISION_GENERIC_FAILURE_MESSAGE
}

export function visionMetaOf(fields: {
  description: string
  ocrText?: string | undefined
  tags?: readonly string[] | undefined
  source: KbVisionMeta['source']
  status: KbVisionMeta['status']
  updatedAt: number
  model?: string | undefined
  error?: string | undefined
}): KbVisionMeta {
  return {
    description: fields.description,
    ...(fields.ocrText === undefined || fields.ocrText === '' ? {} : { ocrText: fields.ocrText }),
    ...(fields.tags === undefined || fields.tags.length === 0 ? {} : { tags: [...fields.tags] }),
    source: fields.source,
    ...(fields.model === undefined || fields.model === '' ? {} : { model: fields.model }),
    status: fields.status,
    updatedAt: fields.updatedAt,
    ...(fields.error === undefined || fields.error === '' ? {} : { error: fields.error })
  }
}

export function audioMetaOf(fields: {
  transcript: string
  summary?: string | undefined
  tags?: readonly string[] | undefined
  durationSec?: number | undefined
  source: KbAudioMeta['source']
  status: KbAudioMeta['status']
  updatedAt: number
  model?: string | undefined
  error?: string | undefined
}): KbAudioMeta {
  return {
    transcript: fields.transcript,
    ...(fields.summary === undefined || fields.summary === '' ? {} : { summary: fields.summary }),
    ...(fields.tags === undefined || fields.tags.length === 0 ? {} : { tags: [...fields.tags] }),
    ...(typeof fields.durationSec === 'number' && Number.isFinite(fields.durationSec)
      ? { durationSec: fields.durationSec }
      : {}),
    source: fields.source,
    ...(fields.model === undefined || fields.model === '' ? {} : { model: fields.model }),
    status: fields.status,
    updatedAt: fields.updatedAt,
    ...(fields.error === undefined || fields.error === '' ? {} : { error: fields.error })
  }
}

/** Validate + redact a manual/agent multimodal text field; omitted fields return undefined. */
export function prepareMediaText(value: unknown, max: number, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new InvalidArgumentError(`${field} must be a string`)
  const trimmed = value.trim()
  validateTextLength(trimmed, max, field)
  if (trimmed === '') return ''
  return redactSecrets(trimmed).text
}

/** Clip + redact an untrusted model output field without rejecting the job. */

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function jsonByteLength(value: unknown): number {
  const json = JSON.stringify(value)
  if (json === undefined) return 0
  return new TextEncoder().encode(json).byteLength
}

export function readEnrichmentRecords(meta: Record<string, unknown>): Record<string, EnrichmentRecord> {
  const raw = meta['enrichments']
  if (!isRecord(raw)) return {}
  const out: Record<string, EnrichmentRecord> = {}
  for (const [id, value] of Object.entries(raw)) {
    if (!isRecord(value)) continue
    const contentSha = typeof value['contentSha'] === 'string' ? value['contentSha'] : undefined
    const summary = typeof value['summary'] === 'string' ? value['summary'] : undefined
    const updatedAt =
      typeof value['updatedAt'] === 'number' && Number.isFinite(value['updatedAt'])
        ? value['updatedAt']
        : undefined
    const nested = isRecord(value['meta']) ? value['meta'] : undefined
    out[id] = { contentSha, summary, meta: nested, updatedAt }
  }
  return out
}

export function sanitizeJsonValue(
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
  budget: { chars: number }
): unknown {
  if (value === null) return null
  if (typeof value === 'string') {
    const bounded = value.length > MAX_ENRICHER_META_STRING * 2
      ? value.slice(0, MAX_ENRICHER_META_STRING * 2)
      : value
    const redacted = redactSecrets(bounded).text
    const clipped = redacted.length > MAX_ENRICHER_META_STRING ? redacted.slice(0, MAX_ENRICHER_META_STRING) : redacted
    budget.chars += clipped.length
    if (budget.chars > MAX_ENRICHER_META_CHARS) return undefined
    return clipped
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'boolean') return value
  if (typeof value !== 'object') return undefined
  if (depth >= MAX_ENRICHER_META_DEPTH) return undefined
  if (seen.has(value)) return undefined
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      const out: unknown[] = []
      for (const item of value.slice(0, MAX_ENRICHER_META_ARRAY)) {
        const sanitized = sanitizeJsonValue(item, depth + 1, seen, budget)
        if (sanitized !== undefined) out.push(sanitized)
      }
      return out
    }
    if (!isRecord(value)) return undefined
    const record = value
    const out: Record<string, unknown> = {}
    let keys = 0
    for (const key of Object.keys(record)) {
      if (keys >= MAX_ENRICHER_META_KEYS) break
      if (RESERVED_META_KEYS.has(key)) continue
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
      if (key.length === 0 || key.length > 64) continue
      const sanitized = sanitizeJsonValue(record[key], depth + 1, seen, budget)
      if (sanitized === undefined) continue
      out[key] = sanitized
      keys += 1
    }
    return out
  } finally {
    seen.delete(value)
  }
}

export function sanitizeEnrichmentMeta(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined
  const sanitized = sanitizeJsonValue(raw, 0, new WeakSet<object>(), { chars: 0 })
  if (!isRecord(sanitized)) return undefined
  if (jsonByteLength(sanitized) > MAX_ENRICHER_META_BYTES) return undefined
  return sanitized
}

export function sanitizeEnricherTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const limit = Math.min(raw.length, 256)
  for (let index = 0; index < limit; index += 1) {
    const item: unknown = raw[index]
    if (typeof item !== 'string') continue
    const redacted = redactSecrets(item.trim()).text.trim()
    if (redacted === '') continue
    const tag = redacted.length > MAX_TAG_CHARS ? redacted.slice(0, MAX_TAG_CHARS) : redacted
    if (out.includes(tag)) continue
    out.push(tag)
    if (out.length >= MAX_TAGS) break
  }
  return out
}

export function enrichmentSize(baseMeta: Record<string, unknown>, enrichments: Record<string, EnrichmentRecord>): number {
  return jsonByteLength({ ...baseMeta, enrichments })
}

/** Bound enrichment metadata so the persisted meta_json never exceeds MAX_META_BYTES. */
export function fitEnrichments(
  baseMeta: Record<string, unknown>,
  source: Record<string, EnrichmentRecord>
): Record<string, EnrichmentRecord> {
  const budget = MAX_META_BYTES - 1024
  const current: Record<string, EnrichmentRecord> = {}
  for (const [id, record] of Object.entries(source)) {
    const summary = record.summary === undefined
      ? undefined
      : clipText(record.summary, MAX_ENRICHER_SUMMARY_CHARS)
    current[id] = { ...record, summary }
  }
  if (enrichmentSize(baseMeta, current) <= budget) return current
  const withMeta = Object.keys(current)
    .filter((id) => current[id]?.meta !== undefined)
    .sort((left, right) => jsonByteLength(current[right]?.meta) - jsonByteLength(current[left]?.meta))
  for (const id of withMeta) {
    const record = current[id]
    if (record === undefined) continue
    current[id] = { ...record, meta: undefined }
    if (enrichmentSize(baseMeta, current) <= budget) return current
  }
  const ids = Object.keys(current).sort(
    (left, right) => (current[left]?.updatedAt ?? 0) - (current[right]?.updatedAt ?? 0)
  )
  for (const id of ids) {
    const record = current[id]
    if (record === undefined || record.summary === undefined) continue
    current[id] = { ...record, summary: undefined }
    if (enrichmentSize(baseMeta, current) <= budget) return current
  }
  for (const id of ids) {
    delete current[id]
    if (enrichmentSize(baseMeta, current) <= budget) return current
  }
  return current
}

export function validateExtractedDocument(raw: unknown): ParsedDocument {
  if (!isRecord(raw)) throw new Error('提取器返回了无效结果')
  const statusRaw = raw['status']
  if (
    statusRaw !== 'completed' &&
    statusRaw !== 'failed' &&
    statusRaw !== 'pending_transcribe'
  ) {
    throw new Error('提取器返回的文档状态无效')
  }
  const kindRaw = raw['kind']
  if (kindRaw !== 'text' && kindRaw !== 'image' && kindRaw !== 'pdf' && kindRaw !== 'audio') {
    throw new Error('提取器返回的文档类型无效')
  }
  const mimeRaw = raw['mime']
  if (typeof mimeRaw !== 'string' || mimeRaw.trim() === '' || mimeRaw.length > 255) {
    throw new Error('提取器返回的 MIME 类型无效')
  }
  const contentRaw = raw['content']
  if (contentRaw !== undefined && typeof contentRaw !== 'string') {
    throw new Error('提取器返回的内容无效')
  }
  if (typeof contentRaw === 'string' && contentRaw.length > MAX_INGEST_TEXT_CHARS) {
    throw new Error(`提取内容超过 ${MAX_INGEST_TEXT_CHARS} 字符上限`)
  }
  const parsed: ParsedDocument = {
    status: statusRaw,
    kind: kindRaw,
    mime: mimeRaw.trim(),
    ...(contentRaw === undefined ? {} : { content: contentRaw })
  }
  const pageCount = raw['pageCount']
  if (pageCount !== undefined) {
    if (typeof pageCount !== 'number' || !Number.isInteger(pageCount) || pageCount < 0) {
      throw new Error('提取器返回的页数无效')
    }
    parsed.pageCount = pageCount
  }
  const pdfType = raw['pdfType']
  if (pdfType !== undefined) {
    if (pdfType !== 'TextBased' && pdfType !== 'Scanned' && pdfType !== 'ImageBased' && pdfType !== 'Mixed') {
      throw new Error('提取器返回的 PDF 类型无效')
    }
    parsed.pdfType = pdfType
  }
  const pagesNeedingOcr = raw['pagesNeedingOcr']
  if (pagesNeedingOcr !== undefined) {
    if (
      !Array.isArray(pagesNeedingOcr) ||
      pagesNeedingOcr.length > 10_000 ||
      !pagesNeedingOcr.every((page) => typeof page === 'number' && Number.isInteger(page) && page >= 0)
    ) {
      throw new Error('提取器返回的 OCR 页码无效')
    }
    parsed.pagesNeedingOcr = pagesNeedingOcr
  }
  const docDate = raw['docDate']
  if (docDate !== undefined) {
    if (docDate !== null && typeof docDate !== 'string') {
      throw new Error('提取器返回的日期无效')
    }
    parsed.docDate = docDate
  }
  const errorMessage = raw['errorMessage']
  if (errorMessage !== undefined) {
    if (typeof errorMessage !== 'string') throw new Error('提取器返回的错误信息无效')
    parsed.errorMessage = errorMessage
  }
  return parsed
}

export async function runBoundedExtensionCall<T>(
  task: (signal: AbortSignal) => Promise<T> | T,
  timeoutMs: number,
  externalSignal: AbortSignal | undefined,
  controller: AbortController,
  label: string
): Promise<T> {
  if (externalSignal?.aborted === true || controller.signal.aborted) {
    controller.abort()
    throw abortError()
  }
  const aborted = Promise.withResolvers<never>()
  const timeoutError = new Error(`${label} timed out after ${timeoutMs}ms`)
  timeoutError.name = 'TimeoutError'
  const onExternalAbort = (): void => {
    aborted.reject(abortError())
    controller.abort()
  }
  const onControllerAbort = (): void => {
    aborted.reject(abortError())
  }
  const onTimeout = (): void => {
    aborted.reject(timeoutError)
    controller.abort()
  }
  const timer = setTimeout(onTimeout, timeoutMs)
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true })
  controller.signal.addEventListener('abort', onControllerAbort, { once: true })
  const cleanup = (): void => {
    clearTimeout(timer)
    externalSignal?.removeEventListener('abort', onExternalAbort)
    controller.signal.removeEventListener('abort', onControllerAbort)
  }
  let work: Promise<T>
  try {
    work = Promise.resolve(task(controller.signal))
  } catch (error) {
    cleanup()
    throw error
  }
  work.catch(() => undefined)
  try {
    return await Promise.race([work, aborted.promise])
  } finally {
    cleanup()
  }
}

export function isCustomExtractorDoc(doc: KbDocumentRow): boolean {
  const marker = parseMetaJson(doc.meta_json)['customExtractor']
  return typeof marker === 'string' && marker !== ''
}

/**
 * Hash of the canonical text that `readEnricherContent` will return after the
 * content is persisted: standard text reads back from its blob, while custom
 * extractor and PDF documents read back from their chunk rows.
 */
export function canonicalEnricherContentHash(doc: KbDocumentRow, content: string): string {
  const normalized = redactSecrets(content.replace(/\r\n?/gu, '\n')).text
  if (doc.kind === 'text' && !isCustomExtractorDoc(doc)) return sha256Hex(normalized)
  const chunked = chunkDocument({
    title: doc.title,
    content: normalized,
    docDate: doc.doc_date,
    fileName: doc.file_name
  })
  return sha256Hex(chunked.chunks.map((chunk) => chunk.content).join('\n\n'))
}

export function uploadMimeFor(fileName: string, sourceMime: string | undefined): string {
  const rawMime = (sourceMime ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  if (rawMime !== '') return rawMime
  return mimeForExtension(extensionOf(fileName))
}

export function resolveCustomUpload(
  fileName: string,
  bytes: Uint8Array,
  extractor: RegisteredExtractor,
  requireExtMatch: boolean
): ResolvedCustomUpload {
  const safeName = assertSafeRelativePath(fileName)
  const baseName = safeName.includes('/') ? (safeName.split('/').pop() ?? safeName) : safeName
  const lowerName = baseName.toLowerCase()
  if (
    lowerName === '.env' ||
    lowerName.startsWith('.env.') ||
    lowerName === '.netrc' ||
    lowerName === '.npmrc' ||
    lowerName === '.pypirc' ||
    lowerName === '.git-credentials' ||
    /\.(?:pem|key|p12|pfx|jks|keystore|ppk|kdbx)$/u.test(lowerName) ||
    /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/u.test(lowerName)
  ) {
    throw new SecurityError('UNSUPPORTED_TYPE', `credential files are not allowed: ${baseName}`)
  }
  const ext = extensionOf(baseName)
  if (requireExtMatch && (ext === '' || !extractor.exts.includes(ext))) {
    throw new SecurityError('UNSUPPORTED_TYPE', `unsupported file type: .${ext || '(none)'}`)
  }
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw new SecurityError('EMPTY_FILE', 'file is empty')
  }
  if (bytes.byteLength > MAX_UPLOAD_BYTES) {
    throw new SecurityError('FILE_TOO_LARGE', `file exceeds ${MAX_UPLOAD_BYTES} bytes`)
  }
  const mime = extractor.mimes[0] ?? 'application/octet-stream'
  return { fileName: baseName, ext, mime, kind: 'text', magic: 'unknown' }
}

export function cloneEnricherMeta(meta: Record<string, unknown>): Record<string, unknown> {
  try {
    const raw = JSON.stringify(meta)
    if (raw === undefined) return {}
    const parsed: unknown = JSON.parse(raw)
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function validateEnricherOutput(raw: unknown, doc: KbDocumentRow): ParsedEnricherOutput | undefined {
  if (raw === undefined) {
    return { content: undefined, tags: [], summary: undefined, meta: undefined }
  }
  if (!isRecord(raw)) return undefined
  let content: string | undefined
  const rawContent = raw['content']
  if (
    rawContent !== undefined &&
    typeof rawContent === 'string' &&
    rawContent.length <= MAX_INGEST_TEXT_CHARS
  ) {
    const normalized = redactSecrets(rawContent.replace(/\r\n?/gu, '\n')).text
    const isParentText = (doc.kind === 'text' || doc.kind === 'pdf') &&
      (doc.parent_doc_id === null || doc.parent_doc_id === '')
    if (isParentText && normalized.trim() !== '' && normalized.length <= MAX_INGEST_TEXT_CHARS) {
      content = normalized
    }
  }
  const rawTags = raw['tags']
  const tags = rawTags === undefined ? [] : sanitizeEnricherTags(rawTags)
  const rawSummary = raw['summary']
  let summary: string | undefined
  if (typeof rawSummary === 'string') {
    const bounded = rawSummary.length > MAX_ENRICHER_SUMMARY_CHARS * 4
      ? rawSummary.slice(0, MAX_ENRICHER_SUMMARY_CHARS * 4)
      : rawSummary
    const clipped = redactAndClip(bounded, MAX_ENRICHER_SUMMARY_CHARS)
    if (clipped !== '') summary = clipped
  }
  const rawMeta = raw['meta']
  const meta = rawMeta === undefined ? undefined : sanitizeEnrichmentMeta(rawMeta)
  return { content, tags, summary, meta }
}

/** Sanitize model-produced tags (best-effort, bounded, redacted). */
export function sanitizeOutputTags(raw: readonly string[] | undefined): string[] | undefined {
  if (raw === undefined) return undefined
  const out: string[] = []
  for (const item of raw) {
    const redacted = redactSecrets(item.trim()).text.trim()
    if (redacted === '') continue
    const tag = redacted.length > MAX_VISION_TAG_CHARS ? redacted.slice(0, MAX_VISION_TAG_CHARS) : redacted
    if (out.includes(tag)) continue
    out.push(tag)
    if (out.length >= MAX_VISION_TAGS) break
  }
  return out.length > 0 ? out : undefined
}


export function imageExtForMime(mime: string): string | undefined {
  switch (mime.trim().toLowerCase()) {
    case 'image/png':
      return 'png'
    case 'image/jpeg':
    case 'image/jpg':
      return 'jpg'
    case 'image/gif':
      return 'gif'
    case 'image/webp':
      return 'webp'
    case 'image/bmp':
      return 'bmp'
    case 'image/tiff':
      return 'tif'
    default:
      return undefined
  }
}

export function imageExtFromBytes(bytes: Uint8Array): string | undefined {
  switch (detectMagic(bytes)) {
    case 'png':
      return 'png'
    case 'jpeg':
      return 'jpg'
    case 'gif':
      return 'gif'
    case 'webp':
      return 'webp'
    case 'bmp':
      return 'bmp'
    case 'tiff':
      return 'tif'
    default:
      return undefined
  }
}

export function audioExtForMime(mime: string): string | undefined {
  switch (mime.trim().toLowerCase()) {
    case 'audio/mpeg':
    case 'audio/mp3':
      return 'mp3'
    case 'audio/mp4':
    case 'audio/x-m4a':
    case 'audio/m4a':
      return 'm4a'
    case 'audio/wav':
    case 'audio/x-wav':
    case 'audio/wave':
      return 'wav'
    case 'audio/ogg':
      return 'ogg'
    case 'audio/flac':
    case 'audio/x-flac':
      return 'flac'
    case 'audio/opus':
      return 'opus'
    case 'audio/aac':
      return 'aac'
    case 'audio/webm':
      return 'webm'
    default:
      return undefined
  }
}

export function audioExtFromBytes(bytes: Uint8Array): string | undefined {
  switch (detectMagic(bytes)) {
    case 'mp3':
      return 'mp3'
    case 'aac':
      return 'aac'
    case 'wav':
      return 'wav'
    case 'm4a':
      return 'm4a'
    case 'ogg':
      return 'ogg'
    case 'flac':
      return 'flac'
    case 'webm':
      return 'webm'
    default:
      return undefined
  }
}

export function decodeBase64Image(raw: string): { bytes: Uint8Array; ext: string } {
  const trimmed = raw.trim()
  if (trimmed === '') throw new InvalidArgumentError('base64 image is empty')
  const dataUri = /^data:([^;,]+)(?:;[^,]*)?;base64,(.*)$/isu.exec(trimmed)
  let payload = trimmed
  let mimeExt: string | undefined
  if (dataUri !== null) {
    const mime = (dataUri[1] ?? '').toLowerCase()
    payload = dataUri[2] ?? ''
    if (!mime.startsWith('image/')) throw new InvalidArgumentError('data URI must be an image')
    mimeExt = imageExtForMime(mime)
  } else if (/^data:/iu.test(trimmed)) {
    throw new InvalidArgumentError('only base64 image data URIs are supported')
  }
  const cleaned = payload.replace(/\s+/gu, '')
  if (cleaned === '') throw new InvalidArgumentError('base64 image is empty')
  if (cleaned.length > MAX_INLINE_IMAGE_BYTES * 1.4) {
    throw new InvalidArgumentError('image exceeds size limit')
  }
  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(Buffer.from(cleaned, 'base64'))
  } catch {
    throw new InvalidArgumentError('invalid base64 image')
  }
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_INLINE_IMAGE_BYTES) {
    throw new InvalidArgumentError('image exceeds size limit')
  }
  const magicExt = imageExtFromBytes(bytes)
  if (magicExt === undefined) throw new InvalidArgumentError('unsupported image format')
  if (mimeExt !== undefined && mimeExt !== magicExt) {
    throw new InvalidArgumentError('image data URI mime does not match content')
  }
  return { bytes, ext: magicExt }
}

export function decodeBase64Audio(raw: string): { bytes: Uint8Array; ext: string } {
  const trimmed = raw.trim()
  if (trimmed === '') throw new InvalidArgumentError('base64 audio is empty')
  const dataUri = /^data:([^;,]+)(?:;[^,]*)?;base64,(.*)$/isu.exec(trimmed)
  let payload = trimmed
  let mimeExt: string | undefined
  if (dataUri !== null) {
    const mime = (dataUri[1] ?? '').toLowerCase()
    payload = dataUri[2] ?? ''
    if (!mime.startsWith('audio/')) throw new InvalidArgumentError('data URI must be audio')
    mimeExt = audioExtForMime(mime)
  } else if (/^data:/iu.test(trimmed)) {
    throw new InvalidArgumentError('only base64 audio data URIs are supported')
  }
  const cleaned = payload.replace(/\s+/gu, '')
  if (cleaned === '') throw new InvalidArgumentError('base64 audio is empty')
  if (cleaned.length > MAX_UPLOAD_BYTES * 1.4) throw new InvalidArgumentError('audio exceeds size limit')
  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(Buffer.from(cleaned, 'base64'))
  } catch {
    throw new InvalidArgumentError('invalid base64 audio')
  }
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_UPLOAD_BYTES) {
    throw new InvalidArgumentError('audio exceeds size limit')
  }
  const magicExt = audioExtFromBytes(bytes)
  if (magicExt === undefined) throw new InvalidArgumentError('unsupported audio format')
  if (mimeExt !== undefined && !(mimeExt === magicExt || (mimeExt === 'opus' && magicExt === 'ogg'))) {
    throw new InvalidArgumentError('audio data URI mime does not match content')
  }
  return { bytes, ext: magicExt }
}

export async function blobOfFile(filePath: string, root: string): Promise<Uint8Array> {
  const resolved = resolveInsideRoot(root, filePath)
  let realRoot: string
  let realTarget: string
  try {
    realRoot = await realpath(root)
    realTarget = await realpath(resolved)
  } catch {
    throw new SecurityError('FILE_NOT_FOUND', 'file does not exist or is unreadable')
  }
  const rel = relative(realRoot, realTarget)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new SecurityError('UNSAFE_PATH', 'file resolves outside the allowed root')
  }
  const info = await stat(realTarget)
  if (!info.isFile() || info.size <= 0) throw new SecurityError('EMPTY_FILE', 'file is empty or not a regular file')
  if (info.size > MAX_UPLOAD_BYTES) throw new SecurityError('FILE_TOO_LARGE', `file exceeds ${MAX_UPLOAD_BYTES} bytes`)
  const data = await readFile(realTarget)
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
}


export function abortError(): Error {
  const error = new Error('operation aborted')
  error.name = 'AbortError'
  return error
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw abortError()
}

