import { readFile, realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, relative, resolve } from 'node:path'
import type { Context } from 'cordis'
import { Schema } from '@chatluna/schema'
import { defineTool, type ToolDefinition } from '@chatluna/tool'
import { MAX_CROSS_KB_SEARCH, type KbService } from './service.ts'
import { assertKnowledge, assertKb, canDelete, denied, filterKbs, InvalidArgumentError, resolveKbTarget } from './policy/acl.ts'
import { normalizeSpec, permissionsFromService, resolveScope, specIncludes, type KbScope, type ScopeConfig } from './policy/scope.ts'
import { detectMagic, extensionOf, fetchSafeRemoteUrl, fileTypeOfExtension, MAX_UPLOAD_BYTES, SecurityError, type MagicKind } from './security.ts'
import { readAudioMeta, readVisionMeta } from './multimodal.ts'
import { replaceImageTokens } from './obsidian.ts'
import type {
  KbAssetRowView,
  KbDocKind,
  KbDocumentRow,
  KbEmbedMedia,
  KbHitMatchSource,
  KbIngestImageInput,
  KbIngestResult,
  KbJobView,
  KbSearchHit,
  KbAudioMeta,
  KbDocDetailView
} from './types.ts'
import { isRecord, numberField, readField, stringField } from './unknown.ts'
import { parseMetaJson } from './vector-sync.ts'

export interface KbToolsConfig extends ScopeConfig {
  knowledgeBaseId: string
  publicKbs: readonly string[]
  mediaDir: string
  extraRoots: readonly string[]
  toolPrefix: string
}

export interface KbToolsDeps {
  ctx: Context
  service: KbService
  config: KbToolsConfig
}

async function scopeOf(ctx: Context, config: KbToolsConfig, call: unknown): Promise<KbScope> {
  return resolveScope(
    { permissions: permissionsFromService(ctx.get('permissions')) },
    config,
    call
  )
}

function catalogClient(service: KbService): { listKbsRaw(): Promise<unknown> } {
  return {
    listKbsRaw: async () => {
      if (typeof service.refreshKbMeta === 'function') await service.refreshKbMeta()
      return service.listKbCatalog()
    }
  }
}

function requiredString(action: string, value: unknown, field: string): string {
  if (typeof value === 'string' && value.trim() !== '') return value.trim()
  throw new InvalidArgumentError(`action=${action} requires ${field}`)
}

function optionalStringList(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === 'string')) {
    throw new InvalidArgumentError(`${field} must be an array of strings`)
  }
  return value
}

async function readableCatalog(service: KbService, scope: KbScope) {
  if (typeof service.refreshKbMeta === 'function') await service.refreshKbMeta()
  return filterKbs(service.listKbCatalog(), scope.readableKbs)
}

async function readTarget(service: KbService, scope: KbScope, requested: unknown, action: string): Promise<string> {
  const entry = await resolveKbTarget({
    requested,
    defaultKb: scope.defaultKb,
    spec: scope.readableKbs,
    client: catalogClient(service)
  })
  assertKb(scope.readableKbs, entry, action)
  if (entry.id === undefined) throw denied(action)
  return entry.id
}

async function writeTarget(service: KbService, scope: KbScope, requested: unknown, action: string): Promise<string> {
  const entry = await resolveKbTarget({
    requested,
    defaultKb: scope.defaultKb,
    spec: scope.writableKbs,
    client: catalogClient(service)
  })
  assertKb(scope.writableKbs, entry, action)
  if (entry.id === undefined) throw denied(action)
  return entry.id
}

async function manageTarget(service: KbService, scope: KbScope, requested: unknown, action: string): Promise<string> {
  const entry = await resolveKbTarget({
    requested,
    defaultKb: scope.defaultKb,
    spec: scope.manageableKbs,
    client: catalogClient(service)
  })
  assertKb(scope.manageableKbs, entry, action)
  if (entry.id === undefined) throw denied(action)
  return entry.id
}

async function authorizedDoc(
  service: KbService,
  spec: readonly string[],
  docIdInput: unknown,
  action: string
): Promise<KbDocumentRow> {
  const docId = requiredString(action, docIdInput, 'doc_id')
  const doc = await service.store.getDocument(docId)
  const ref = doc === undefined ? undefined : service.kbAccessRef(doc.kb_id)
  assertKnowledge(
    {
      knowledge_base_id: doc?.kb_id ?? '',
      ...(ref === undefined || ref.name === ref.id ? {} : { knowledge_base_name: ref.name })
    },
    spec,
    action
  )
  if (doc === undefined) throw denied('document not accessible')
  return doc
}

async function resolveImageInput(
  raw: unknown,
  index: number,
  config: KbToolsConfig,
  ctx: Context,
  allowExistingAssetIdOnly: boolean
): Promise<KbIngestImageInput> {
  if (!isRecord(raw)) throw new InvalidArgumentError(`images[${index}] must be an object`)
  const filePath = stringField(raw, 'filePath') || stringField(raw, 'file_path') || stringField(raw, 'file')
  const base64 = stringField(raw, 'base64')
  const url = stringField(raw, 'url')
  const caption = stringField(raw, 'caption')
  const assetId = stringField(raw, 'assetId') || stringField(raw, 'asset_id')
  const description = stringField(raw, 'description')
  const ocrText = stringField(raw, 'ocrText') || stringField(raw, 'ocr_text')
  const tags = optionalStringList(raw['tags'], `images[${index}].tags`)
  const shared: KbIngestImageInput = {
    ...(caption === '' ? {} : { caption }),
    ...(assetId === '' ? {} : { assetId }),
    ...(description === '' ? {} : { description }),
    ...(ocrText === '' ? {} : { ocrText }),
    ...(tags === undefined ? {} : { tags })
  }
  if (filePath === '' && base64 === '' && url === '') {
    if (allowExistingAssetIdOnly && assetId !== '') return { ...shared }
    if (allowExistingAssetIdOnly) {
      throw new InvalidArgumentError(`images[${index}] requires filePath, base64, url or assetId`)
    }
    if (assetId !== '') {
      throw new InvalidArgumentError(
        `images[${index}]: assetId alone is not supported for ingest_image; requires filePath, base64 or url`
      )
    }
    throw new InvalidArgumentError(`images[${index}] requires filePath, base64 or url`)
  }
  if (filePath !== '') {
    if (isStorageRef(filePath)) return resolveStorageImageInput(ctx, filePath, `image-${index + 1}`, shared)
    const allowed = allowedFilePath(filePath, config)
    return {
      filePath: allowed.relativePath,
      root: allowed.root,
      fileName: allowed.fileName,
      ...shared
    }
  }
  if (base64 !== '' && isStorageRef(base64)) {
    return resolveStorageImageInput(ctx, base64, `image-${index + 1}`, shared)
  }
  if (url !== '' && isStorageRef(url)) {
    return resolveStorageImageInput(ctx, url, `image-${index + 1}`, shared)
  }
  return {
    ...(base64 === '' ? {} : { base64 }),
    ...(url === '' ? {} : { url }),
    ...shared
  }
}

async function resolveImageList(
  raw: unknown,
  config: KbToolsConfig,
  ctx: Context,
  allowExistingAssetIdOnly: boolean
): Promise<KbIngestImageInput[]> {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new InvalidArgumentError('images must be an array')
  if (raw.length > MAX_TOOL_IMAGES) throw new InvalidArgumentError(`at most ${MAX_TOOL_IMAGES} images are allowed`)
  const resolved: KbIngestImageInput[] = []
  for (const [index, item] of raw.entries()) {
    resolved.push(await resolveImageInput(item, index, config, ctx, allowExistingAssetIdOnly))
  }
  return resolved
}

const MAX_QUERY_IMAGE_BYTES = 5 * 1024 * 1024
const MAX_QUERY_AUDIO_BYTES = 10 * 1024 * 1024
const MAX_TOOL_IMAGES = 20
const IMAGE_MAGIC_MIME: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp'
}
const IMAGE_MAGIC_EXT: Readonly<Record<string, string>> = {
  png: 'png',
  jpeg: 'jpg',
  gif: 'gif',
  webp: 'webp'
}
const AUDIO_MAGIC_MIME: Readonly<Record<string, string>> = {
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  aac: 'audio/aac',
  webm: 'audio/webm'
}
const AUDIO_MAGIC_EXT: Readonly<Record<string, string>> = {
  wav: 'wav',
  mp3: 'mp3',
  m4a: 'm4a',
  ogg: 'ogg',
  flac: 'flac',
  aac: 'aac',
  webm: 'webm'
}
const MAGIC_CANONICAL_EXT: Readonly<Record<string, string>> = {
  ...IMAGE_MAGIC_EXT,
  ...AUDIO_MAGIC_EXT,
  bmp: 'bmp',
  tiff: 'tif',
  pdf: 'pdf',
  zip: 'zip',
  rtf: 'rtf',
  text: 'txt'
}
const MIME_EXTENSION: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/m4a': 'm4a',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
  'audio/aac': 'aac',
  'audio/webm': 'webm'
}
const MAX_ATTACH_MEDIA = 3
const MAX_ENRICH_HITS = 20
const MAX_ASSET_SCAN = 20
const TRANSCRIBE_HINT =
  '部分结果为未转写的图片/音频；如需按需转写，可调用 kb_manage(action=\'transcribe\') 并传入 doc_id。'

function storageServiceOf(ctx: Context): Record<string, unknown> | undefined {
  let raw: unknown
  try {
    raw = ctx.get('chatluna_storage')
  } catch {
    return undefined
  }
  return isRecord(raw) ? raw : undefined
}

function isStorageRef(value: unknown): boolean {
  return typeof value === 'string' && /^storage:\/\//iu.test(value.trim())
}

function storageIdOf(ref: string): string {
  const id = ref.trim().slice('storage://'.length).trim()
  if (id === '') throw new InvalidArgumentError('storage:// reference is missing an id')
  if (id.length > 256 || !/^[A-Za-z0-9._-]+$/u.test(id) || id.includes('..')) {
    throw new InvalidArgumentError('invalid storage:// reference')
  }
  return id
}

function sanitizeBaseName(raw: string): string {
  const base = raw.trim().split(/[\\/]/u).pop() ?? ''
  const cleaned = base.replace(/[\u0000-\u001f\u007f-\u009f]/gu, '').trim().replace(/[. ]+$/u, '')
  if (cleaned === '' || cleaned === '.' || cleaned === '..') return ''
  return cleaned.length > 200 ? cleaned.slice(0, 200) : cleaned
}

function extensionMatchesMagic(ext: string, magic: MagicKind): boolean {
  if (ext === '') return false
  const spec = fileTypeOfExtension(ext)
  if (spec === undefined) return false
  return spec.magic === magic || spec.altMagic?.includes(magic) === true
}

function resolveStoredMediaFileName(rawName: string, fallbackBase: string, magic: MagicKind, canonicalExt: string): string {
  const base = sanitizeBaseName(rawName)
  if (base === '') return `${fallbackBase}.${canonicalExt}`
  const ext = extensionOf(base)
  if (extensionMatchesMagic(ext, magic)) return base
  const stem = (ext === '' ? base : base.slice(0, -(ext.length + 1))).replace(/[. ]+$/u, '')
  return `${stem === '' ? fallbackBase : stem}.${canonicalExt}`
}

function resolveStoredFileName(rawName: string, bytes: Uint8Array): string {
  const base = sanitizeBaseName(rawName)
  const magic = detectMagic(bytes)
  const existingExt = base === '' ? '' : extensionOf(base)
  if (base !== '' && extensionMatchesMagic(existingExt, magic)) return base
  const canonical = MAGIC_CANONICAL_EXT[magic]
  if (canonical === undefined) {
    if (base !== '' && existingExt !== '') return base
    throw new InvalidArgumentError('storage file has an unsupported type or missing extension')
  }
  if (base === '') return `upload.${canonical}`
  const stem = (existingExt === '' ? base : base.slice(0, -(existingExt.length + 1))).replace(/[. ]+$/u, '')
  return `${stem === '' ? 'upload' : stem}.${canonical}`
}

async function readStorageRef(
  ctx: Context,
  ref: string,
  maxBytes: number
): Promise<{ bytes: Uint8Array; fileName: string; mime: string }> {
  const id = storageIdOf(ref)
  const storage = storageServiceOf(ctx)
  if (storage === undefined) {
    throw new InvalidArgumentError('storage:// attachments are unavailable; pass a filePath, base64 or URL instead')
  }
  const getTempFile = readField(storage, 'getTempFile')
  if (typeof getTempFile !== 'function') {
    throw new InvalidArgumentError('storage:// attachments are unavailable; pass a filePath, base64 or URL instead')
  }
  let temp: unknown
  try {
    temp = await Reflect.apply(getTempFile, storage, [id])
  } catch {
    throw new InvalidArgumentError(`storage://${id} is missing or expired`)
  }
  if (temp === null || temp === undefined) throw new InvalidArgumentError(`storage://${id} is missing or expired`)
  if (!isRecord(temp)) throw new InvalidArgumentError(`storage://${id} is unreadable`)
  const reportedSize = numberField(temp, 'size')
  if (reportedSize !== undefined && reportedSize > maxBytes) {
    throw new InvalidArgumentError(`storage://${id} exceeds ${maxBytes} bytes`)
  }
  let loaded: unknown
  try {
    loaded = await readField(temp, 'data')
  } catch {
    throw new InvalidArgumentError(`storage://${id} is expired or unreadable`)
  }
  if (!(loaded instanceof Uint8Array)) throw new InvalidArgumentError(`storage://${id} is unreadable`)
  if (loaded.byteLength === 0) throw new InvalidArgumentError(`storage://${id} is empty`)
  if (loaded.byteLength > maxBytes) throw new InvalidArgumentError(`storage://${id} exceeds ${maxBytes} bytes`)
  return {
    bytes: loaded,
    fileName: sanitizeBaseName(stringField(temp, 'name')),
    mime: stringField(temp, 'type').toLowerCase()
  }
}

async function createTempMediaRef(
  ctx: Context,
  bytes: Uint8Array,
  fileName: string,
  mime: string
): Promise<string | undefined> {
  if (bytes.byteLength === 0) return undefined
  const storage = storageServiceOf(ctx)
  if (storage === undefined) return undefined
  const createTempFile = readField(storage, 'createTempFile')
  if (typeof createTempFile !== 'function') return undefined
  const name = sanitizeBaseName(fileName) || 'media'
  try {
    const created: unknown = await Reflect.apply(createTempFile, storage, [
      Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      name,
      { expireHours: 1, ...(mime === '' ? {} : { mimeType: mime }) }
    ])
    if (!isRecord(created)) return undefined
    const id = stringField(created, 'id')
    return id === '' ? undefined : `storage://${id}`
  } catch {
    return undefined
  }
}

async function resolveStorageImageInput(
  ctx: Context,
  ref: string,
  fallbackBase: string,
  shared: KbIngestImageInput
): Promise<KbIngestImageInput> {
  const stored = await readStorageRef(ctx, ref, MAX_UPLOAD_BYTES)
  const magic = detectMagic(stored.bytes)
  const ext = IMAGE_MAGIC_EXT[magic]
  if (ext === undefined) throw new InvalidArgumentError('storage image must be PNG, JPEG, GIF or WebP')
  return {
    bytes: stored.bytes,
    fileName: resolveStoredMediaFileName(stored.fileName, fallbackBase, magic, ext),
    ...shared
  }
}

async function resolveStorageAudioInput(
  ctx: Context,
  ref: string
): Promise<{ bytes: Uint8Array; fileName: string }> {
  const stored = await readStorageRef(ctx, ref, MAX_UPLOAD_BYTES)
  const magic = detectMagic(stored.bytes)
  const ext = AUDIO_MAGIC_EXT[magic]
  if (ext === undefined) throw new InvalidArgumentError('storage audio must be WAV, MP3, M4A, OGG, FLAC, AAC or WebM')
  return {
    bytes: stored.bytes,
    fileName: resolveStoredMediaFileName(stored.fileName, 'audio', magic, ext)
  }
}

function imageMimeOf(bytes: Uint8Array): string | undefined {
  const magic = detectMagic(bytes)
  return IMAGE_MAGIC_MIME[magic]
}

function audioMimeOf(bytes: Uint8Array): string | undefined {
  const magic = detectMagic(bytes)
  return AUDIO_MAGIC_MIME[magic]
}

async function readAllowedQueryMedia(
  root: string,
  relativePath: string,
  maxBytes: number,
  noun: 'image' | 'audio'
): Promise<Uint8Array> {
  const resolved = resolve(root, relativePath)
  let realRoot: string
  let realTarget: string
  try {
    realRoot = await realpath(root)
    realTarget = await realpath(resolved)
  } catch {
    throw new SecurityError('FILE_NOT_FOUND', `${noun} file does not exist or is unreadable`)
  }
  const rel = relative(realRoot, realTarget)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new SecurityError('UNSAFE_PATH', `${noun} file resolves outside the allowed root`)
  }
  const info = await stat(realTarget)
  if (!info.isFile() || info.size <= 0) {
    throw new SecurityError('EMPTY_FILE', `${noun} file is empty or not a regular file`)
  }
  if (info.size > maxBytes) {
    throw new InvalidArgumentError(`search ${noun} exceeds ${maxBytes} bytes`)
  }
  const data = await readFile(realTarget)
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
}

function assertQueryImage(bytes: Uint8Array): KbEmbedMedia {
  if (bytes.byteLength === 0) throw new InvalidArgumentError('search image is empty')
  if (bytes.byteLength > MAX_QUERY_IMAGE_BYTES) {
    throw new InvalidArgumentError(`search image exceeds ${MAX_QUERY_IMAGE_BYTES} bytes`)
  }
  const mime = imageMimeOf(bytes)
  if (mime === undefined) throw new InvalidArgumentError('search image must be PNG, JPEG, GIF or WebP')
  return { bytes, mime }
}

function assertQueryAudio(bytes: Uint8Array): KbEmbedMedia {
  if (bytes.byteLength === 0) throw new InvalidArgumentError('search audio is empty')
  if (bytes.byteLength > MAX_QUERY_AUDIO_BYTES) {
    throw new InvalidArgumentError(`search audio exceeds ${MAX_QUERY_AUDIO_BYTES} bytes`)
  }
  const mime = audioMimeOf(bytes)
  if (mime === undefined) throw new InvalidArgumentError('search audio must be WAV, MP3, M4A, OGG, FLAC, AAC or WebM')
  return { bytes, mime }
}

async function resolveQueryImage(ctx: Context, raw: string, config: KbToolsConfig): Promise<KbEmbedMedia> {
  const trimmed = raw.trim()
  if (isStorageRef(trimmed)) {
    const stored = await readStorageRef(ctx, trimmed, MAX_QUERY_IMAGE_BYTES)
    return assertQueryImage(stored.bytes)
  }
  if (/^data:/iu.test(trimmed)) {
    return assertQueryImage(decodeBase64Bytes(trimmed, MAX_QUERY_IMAGE_BYTES))
  }
  if (/^https?:\/\//iu.test(trimmed)) {
    let fetched: { bytes: Uint8Array }
    try {
      fetched = await fetchSafeRemoteUrl(trimmed, {
        maxBytes: MAX_QUERY_IMAGE_BYTES,
        timeoutMs: 15_000,
        maxRedirects: 3
      })
    } catch (error) {
      if (error instanceof SecurityError) throw new InvalidArgumentError(error.message)
      throw error
    }
    return assertQueryImage(fetched.bytes)
  }
  if (/^[A-Za-z0-9+/_-]+={0,2}$/u.test(trimmed) && !trimmed.includes('.')) {
    try {
      const decoded = decodeBase64Bytes(trimmed, MAX_QUERY_IMAGE_BYTES)
      if (imageMimeOf(decoded) !== undefined) return assertQueryImage(decoded)
    } catch {
      // fall through to allowed-root file resolution
    }
  }
  const allowed = allowedFilePath(trimmed, config)
  return assertQueryImage(
    await readAllowedQueryMedia(allowed.root, allowed.relativePath, MAX_QUERY_IMAGE_BYTES, 'image')
  )
}

async function resolveQueryAudio(ctx: Context, raw: string, config: KbToolsConfig): Promise<KbEmbedMedia> {
  const trimmed = raw.trim()
  if (isStorageRef(trimmed)) {
    const stored = await readStorageRef(ctx, trimmed, MAX_QUERY_AUDIO_BYTES)
    return assertQueryAudio(stored.bytes)
  }
  if (/^data:/iu.test(trimmed)) {
    return assertQueryAudio(decodeBase64Bytes(trimmed, MAX_QUERY_AUDIO_BYTES))
  }
  if (/^https?:\/\//iu.test(trimmed)) {
    let fetched: { bytes: Uint8Array }
    try {
      fetched = await fetchSafeRemoteUrl(trimmed, {
        maxBytes: MAX_QUERY_AUDIO_BYTES,
        timeoutMs: 15_000,
        maxRedirects: 3
      })
    } catch (error) {
      if (error instanceof SecurityError) throw new InvalidArgumentError(error.message)
      throw error
    }
    return assertQueryAudio(fetched.bytes)
  }
  if (/^[A-Za-z0-9+/_-]+={0,2}$/u.test(trimmed) && !trimmed.includes('.')) {
    try {
      const decoded = decodeBase64Bytes(trimmed, MAX_QUERY_AUDIO_BYTES)
      if (audioMimeOf(decoded) !== undefined) return assertQueryAudio(decoded)
    } catch {
      // fall through to allowed-root file resolution
    }
  }
  const allowed = allowedFilePath(trimmed, config)
  return assertQueryAudio(
    await readAllowedQueryMedia(allowed.root, allowed.relativePath, MAX_QUERY_AUDIO_BYTES, 'audio')
  )
}

function allowedFilePath(file: string, config: KbToolsConfig): { root: string; relativePath: string; fileName: string } {
  const roots = [config.mediaDir, ...config.extraRoots]
    .map((root) => root.trim())
    .filter((root) => root !== '')
  if (roots.length === 0) throw denied('file ingestion is not configured')
  for (const root of roots) {
    const resolvedRoot = resolve(root)
    const candidate = isAbsolute(file) ? resolve(file) : resolve(resolvedRoot, file)
    const rel = relative(resolvedRoot, candidate)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue
    return { root: resolvedRoot, relativePath: rel, fileName: basename(candidate) }
  }
  throw denied('file must be inside an allowed media directory')
}

function isZipName(name: string): boolean {
  return name.toLowerCase().endsWith('.zip')
}

async function readAllowedFileBytes(root: string, relativePath: string): Promise<Uint8Array> {
  const resolved = resolve(root, relativePath)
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
  if (info.size > MAX_UPLOAD_BYTES) {
    throw new SecurityError('FILE_TOO_LARGE', `file exceeds ${MAX_UPLOAD_BYTES} bytes`)
  }
  const data = await readFile(realTarget)
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
}

function decodeBase64Bytes(raw: string, maxBytes: number = MAX_UPLOAD_BYTES): Uint8Array {
  const trimmed = raw.trim()
  if (trimmed === '') throw new InvalidArgumentError('base64 payload is empty')
  const dataUri = /^data:([^;,]*)(?:;[^,]*)?;base64,(.*)$/isu.exec(trimmed)
  let payload = trimmed
  if (dataUri !== null) payload = dataUri[2] ?? ''
  else if (/^data:/iu.test(trimmed)) throw new InvalidArgumentError('only base64 data URIs are supported')
  const cleaned = payload.replace(/\s+/gu, '')
  if (cleaned === '') throw new InvalidArgumentError('base64 payload is empty')
  if (cleaned.length > maxBytes * 1.4) throw new InvalidArgumentError('file exceeds size limit')
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/u.test(cleaned)) throw new InvalidArgumentError('invalid base64 payload')
  const bytes = new Uint8Array(Buffer.from(cleaned, 'base64'))
  if (bytes.byteLength === 0) throw new InvalidArgumentError('base64 payload is empty')
  if (bytes.byteLength > maxBytes) throw new InvalidArgumentError('file exceeds size limit')
  return bytes
}

function looksLikeZip(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04
}

function zipUrlFileName(raw: string): string {
  try {
    const parts = new URL(raw).pathname.split('/').filter((part) => part !== '')
    const last = parts.at(-1) ?? ''
    return decodeURIComponent(last)
  } catch {
    return ''
  }
}

function isZipUrl(raw: string): boolean {
  return isZipName(zipUrlFileName(raw))
}

async function fetchZipUrl(raw: string): Promise<{ bytes: Uint8Array; fileName: string }> {
  const fetched = await fetchSafeRemoteUrl(raw, {
    maxBytes: MAX_UPLOAD_BYTES,
    timeoutMs: 15_000,
    maxRedirects: 3
  })
  const fetchedName = basename(fetched.fileName.trim())
  const urlName = basename(zipUrlFileName(raw))
  const fileName = isZipName(fetchedName) ? fetchedName : urlName
  return { bytes: fetched.bytes, fileName: isZipName(fileName) ? fileName : 'upload.zip' }
}

function jobManageable(service: KbService, scope: KbScope, job: KbJobView): boolean {
  if (job.kbId === null) return normalizeSpec(scope.manageableKbs).includes('*')
  return specIncludes(scope.manageableKbs, service.kbAccessRef(job.kbId))
}

interface KbSearchHitView {
  chunkId: string
  docId: string
  kbId: string
  title: string
  docKind: KbDocKind
  assetUrl?: string
  assetIds?: string[]
  chunkIndex: number
  snippet: string
  rrfScore: number
  kbName?: string
  headingPath?: string
  sectionTitle?: string
  docDate?: string
  pageNo?: number
  bm25Score?: number
  vectorScore?: number
  rerankScore?: number
  matchSource?: KbHitMatchSource
  needsTranscribe?: boolean
  mediaRef?: string
  mediaType?: string
  mediaRefs?: string[]
}

function slimSearchHit(hit: KbSearchHit, kbName: string | undefined): KbSearchHitView {
  return {
    chunkId: hit.chunkId,
    docId: hit.docId,
    kbId: hit.kbId,
    title: hit.title,
    docKind: hit.docKind,
    ...(hit.assetUrl === undefined || hit.assetUrl.trim() === '' ? {} : { assetUrl: hit.assetUrl }),
    ...(hit.assetIds === undefined || hit.assetIds.length === 0 ? {} : { assetIds: [...hit.assetIds] }),
    chunkIndex: hit.chunkIndex,
    snippet: hit.snippet,
    rrfScore: hit.rrfScore,
    ...(kbName === undefined || kbName.trim() === '' ? {} : { kbName }),
    ...(hit.headingPath.trim() === '' ? {} : { headingPath: hit.headingPath }),
    ...(hit.sectionTitle.trim() === '' ? {} : { sectionTitle: hit.sectionTitle }),
    ...(hit.docDate === null ? {} : { docDate: hit.docDate }),
    ...(hit.pageNo === null ? {} : { pageNo: hit.pageNo }),
    ...(hit.bm25Score === null ? {} : { bm25Score: hit.bm25Score }),
    ...(hit.vectorScore === null ? {} : { vectorScore: hit.vectorScore }),
    ...(hit.rerankScore === undefined ? {} : { rerankScore: hit.rerankScore }),
    ...(hit.matchSource === undefined ? {} : { matchSource: hit.matchSource }),
    ...(hit.needsTranscribe === true ? { needsTranscribe: true } : {})
  }
}

function transcribeHintForAssets(assets: readonly KbAssetRowView[]): { transcribe_hint?: string } {
  return assets.some((asset) => asset.needsTranscribe === true) ? { transcribe_hint: TRANSCRIBE_HINT } : {}
}

function transcribeHintForHits(hits: readonly KbSearchHitView[]): { transcribe_hint?: string } {
  return hits.some((hit) => hit.needsTranscribe === true) ? { transcribe_hint: TRANSCRIBE_HINT } : {}
}

const KB_IMG_TOKEN_MARKER = '[[kb-img:'
const READ_MARKER_DESCRIPTION_LIMIT = 80

function normalizeMarkerText(text: string): string {
  return text.replace(/\s+/gu, ' ').trim()
}

function summarizeMarkerDescription(text: string): string {
  const normalized = normalizeMarkerText(text)
  if (normalized.length <= READ_MARKER_DESCRIPTION_LIMIT) return normalized
  const clipped = normalized.slice(0, READ_MARKER_DESCRIPTION_LIMIT)
  const lastCode = clipped.charCodeAt(clipped.length - 1)
  const safe = lastCode >= 0xd800 && lastCode <= 0xdbff ? clipped.slice(0, -1) : clipped
  return `${safe.trimEnd()}…`
}

function imageMarkerForAsset(assetId: string, assets: ReadonlyMap<string, KbAssetRowView>): string {
  const asset = assets.get(assetId)
  if (asset === undefined) return `[图片(id=${assetId})]`
  const caption = normalizeMarkerText(asset.caption)
  const description = summarizeMarkerDescription(asset.description)
  const metadata = [caption, description].filter((part) => part !== '').join(' / ')
  return metadata === '' ? `[图片(id=${assetId})]` : `[图片(id=${assetId}): ${metadata}]`
}

function renderReadableImageMarkers(text: string, assets: ReadonlyMap<string, KbAssetRowView>): string {
  return replaceImageTokens(text, (token) => imageMarkerForAsset(token.assetId, assets))
}

async function readDocAssets(service: KbService, doc: KbDocumentRow): Promise<KbAssetRowView[]> {
  const children = await service.listAssets(doc.kb_id, doc.id)
  if (doc.kind !== 'image') return children
  const detail = await service.getDocDetail(doc.id)
  const meta = parseMetaJson(doc.meta_json)
  const vision = detail?.vision
  const captionRaw = meta['caption']
  const tagsRaw = meta['tags']
  const tags = Array.isArray(tagsRaw) ? tagsRaw.filter((tag): tag is string => typeof tag === 'string') : []
  const needsTranscribe =
    meta['directMultimodal'] === true &&
    (vision?.description ?? '').trim() === '' &&
    (vision?.ocrText ?? '').trim() === ''
  return [
    {
      id: doc.id,
      kind: 'image',
      fileName: doc.file_name,
      mime: doc.mime,
      width: doc.width,
      height: doc.height,
      status: doc.status,
      anchorChunkIndex: doc.anchor_chunk_index,
      url: service.assetUrl(doc.kb_id, doc.id),
      caption: typeof captionRaw === 'string' ? captionRaw : '',
      description: vision?.description ?? '',
      ocrText: vision?.ocrText ?? '',
      tags,
      describeSource: vision?.source ?? '',
      visionStatus: vision?.status ?? 'none',
      hasBlob: doc.storage_id !== '',
      ...(needsTranscribe ? { needsTranscribe: true } : {})
    },
    ...children
  ]
}

interface ChatTextBlock {
  type: 'text'
  text: string
}

interface ChatFileBlock {
  type: 'file'
  mediaType: string
  filename?: string
  fileSize?: number
  data: { type: 'reference'; reference: string }
}

type ChatBlock = ChatTextBlock | ChatFileBlock

interface MediaTempRef {
  mediaRef: string
  filename: string
  mediaType: string
  fileSize: number
  kind: KbDocKind
}

interface EnrichmentDoc {
  id: string
  kbId: string
  kind: KbDocKind
  storageId: string
  fileName: string
  mime: string
  parentDocId: string | null
}

function magicMimeOf(bytes: Uint8Array): string | undefined {
  const magic = detectMagic(bytes)
  return IMAGE_MAGIC_MIME[magic] ?? AUDIO_MAGIC_MIME[magic]
}

function defaultMediaFileName(kind: KbDocKind, mime: string): string {
  const ext = MIME_EXTENSION[mime.trim().toLowerCase()] ?? ''
  return ext === '' ? `media-${kind}` : `media-${kind}.${ext}`
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of values) {
    if (seen.has(value)) continue
    seen.add(value)
    out.push(value)
  }
  return out
}

async function safeContextValue(ctx: Context, name: string): Promise<unknown> {
  try {
    return ctx.get(name)
  } catch {
    return undefined
  }
}

async function resolveCallAgent(ctx: Context, call: unknown): Promise<unknown> {
  const direct = readField(call, 'agent')
  if (isRecord(direct)) return direct
  const agentId = stringField(call, 'agentId')
  if (agentId === '') return undefined
  const agents = await safeContextValue(ctx, 'agents')
  if (!isRecord(agents)) return undefined
  const getAgent = readField(agents, 'get')
  if (typeof getAgent !== 'function') return undefined
  try {
    const found: unknown = await Reflect.apply(getAgent, agents, [agentId])
    return isRecord(found) ? found : undefined
  } catch {
    return undefined
  }
}

async function resolveModelConfig(
  ctx: Context,
  agent: Record<string, unknown>
): Promise<{ provider: string; model: string } | undefined> {
  const selection = await safeContextValue(ctx, 'model_selection')
  if (isRecord(selection)) {
    const getModel = readField(selection, 'get')
    if (typeof getModel === 'function') {
      try {
        const selected: unknown = await Reflect.apply(getModel, selection, [agent])
        if (isRecord(selected)) {
          const provider = stringField(selected, 'provider')
          const model = stringField(selected, 'model')
          if (provider !== '' && model !== '') return { provider, model }
        }
      } catch {
        // fall through to agent.options.config
      }
    }
  }
  const config = readField(readField(agent, 'options'), 'config')
  if (!isRecord(config)) return undefined
  const provider = stringField(config, 'provider')
  const model = stringField(config, 'model')
  return provider !== '' && model !== '' ? { provider, model } : undefined
}

async function modelAccepts(ctx: Context, call: unknown, kind: 'image' | 'audio'): Promise<boolean> {
  try {
    const agent = await resolveCallAgent(ctx, call)
    if (!isRecord(agent)) return true
    const config = await resolveModelConfig(ctx, agent)
    if (config === undefined) return true
    const ai = await safeContextValue(ctx, 'ai')
    if (!isRecord(ai)) return true
    const caps = readField(ai, 'caps')
    if (typeof caps !== 'function') return true
    const result: unknown = await Reflect.apply(caps, ai, [`${config.provider}:${config.model}`])
    if (!isRecord(result)) return true
    return readField(result, kind) !== false
  } catch {
    return true
  }
}

function enrichmentDocOf(raw: unknown): EnrichmentDoc | undefined {
  if (!isRecord(raw)) return undefined
  const id = stringField(raw, 'id')
  const kbId = stringField(raw, 'kb_id')
  const kind = stringField(raw, 'kind')
  if (id === '' || kbId === '' || (kind !== 'text' && kind !== 'image' && kind !== 'pdf' && kind !== 'audio')) {
    return undefined
  }
  const parentRaw = readField(raw, 'parent_doc_id')
  return {
    id,
    kbId,
    kind,
    storageId: stringField(raw, 'storage_id'),
    fileName: stringField(raw, 'file_name'),
    mime: stringField(raw, 'mime'),
    parentDocId: typeof parentRaw === 'string' && parentRaw !== '' ? parentRaw : null
  }
}

async function fetchStoreDocument(service: KbService, id: string): Promise<EnrichmentDoc | undefined> {
  if (id.trim() === '') return undefined
  try {
    const store: unknown = service.store
    if (!isRecord(store)) return undefined
    const getDocument = readField(store, 'getDocument')
    if (typeof getDocument !== 'function') return undefined
    const raw: unknown = await Reflect.apply(getDocument, store, [id])
    return enrichmentDocOf(raw)
  } catch {
    return undefined
  }
}

async function readStoreBlob(service: KbService, storageId: string): Promise<Uint8Array | undefined> {
  if (storageId === '') return undefined
  try {
    const store: unknown = service.store
    if (!isRecord(store)) return undefined
    const readBlob = readField(store, 'readBlob')
    if (typeof readBlob !== 'function') return undefined
    const raw: unknown = await Reflect.apply(readBlob, store, [storageId])
    return raw instanceof Uint8Array && raw.byteLength > 0 ? raw : undefined
  } catch {
    return undefined
  }
}

async function resolveMediaTemp(
  ctx: Context,
  service: KbService,
  cache: Map<string, Promise<MediaTempRef | undefined>>,
  cacheKey: string,
  storageId: string,
  fileName: string,
  mimeHint: string,
  kind: KbDocKind
): Promise<MediaTempRef | undefined> {
  const cached = cache.get(cacheKey)
  if (cached !== undefined) return cached
  const task = (async (): Promise<MediaTempRef | undefined> => {
    const bytes = await readStoreBlob(service, storageId)
    if (bytes === undefined) return undefined
    const mediaType = mimeHint.trim() || magicMimeOf(bytes) || 'application/octet-stream'
    const filename = sanitizeBaseName(fileName) || defaultMediaFileName(kind, mediaType)
    const mediaRef = await createTempMediaRef(ctx, bytes, filename, mediaType)
    if (mediaRef === undefined) return undefined
    return { mediaRef, filename, mediaType, fileSize: bytes.byteLength, kind }
  })()
  cache.set(cacheKey, task)
  return task
}

async function enrichSearchHits(
  ctx: Context,
  service: KbService,
  hits: KbSearchHitView[]
): Promise<MediaTempRef[]> {
  const standaloneRefs: MediaTempRef[] = []
  const inlineRefs: MediaTempRef[] = []
  const pushImageRef = (bucket: MediaTempRef[], ref: MediaTempRef | undefined): void => {
    if (ref === undefined || !ref.mediaType.toLowerCase().startsWith('image/')) return
    bucket.push(ref)
  }
  if (storageServiceOf(ctx) === undefined) return standaloneRefs
  const cache = new Map<string, Promise<MediaTempRef | undefined>>()
  for (const hit of hits.slice(0, MAX_ENRICH_HITS)) {
    try {
      if (hit.docKind === 'image' || hit.docKind === 'audio') {
        const doc = await fetchStoreDocument(service, hit.docId)
        if (
          doc !== undefined &&
          doc.kbId === hit.kbId &&
          (doc.kind === 'image' || doc.kind === 'audio') &&
          doc.parentDocId === null &&
          doc.storageId !== ''
        ) {
          const temp = await resolveMediaTemp(
            ctx,
            service,
            cache,
            `storage:${doc.storageId}`,
            doc.storageId,
            doc.fileName,
            doc.mime,
            doc.kind
          )
          if (temp !== undefined) {
            hit.mediaRef = temp.mediaRef
            hit.mediaType = temp.mediaType
            if (doc.kind === 'image') pushImageRef(standaloneRefs, temp)
          }
        }
      }
      if (Array.isArray(hit.assetIds) && hit.assetIds.length > 0) {
        const refs: string[] = []
        const seenIds = new Set<string>()
        let scanned = 0
        for (const assetIdRaw of hit.assetIds) {
          if (refs.length >= MAX_ATTACH_MEDIA || scanned >= MAX_ASSET_SCAN) break
          scanned += 1
          const assetId = assetIdRaw.trim()
          if (assetId === '' || seenIds.has(assetId)) continue
          seenIds.add(assetId)
          const asset = await fetchStoreDocument(service, assetId)
          if (
            asset === undefined ||
            asset.kbId !== hit.kbId ||
            asset.kind !== 'image' ||
            asset.parentDocId !== hit.docId ||
            asset.storageId === ''
          ) {
            continue
          }
          const temp = await resolveMediaTemp(
            ctx,
            service,
            cache,
            `asset:${asset.id}`,
            asset.storageId,
            asset.fileName,
            asset.mime,
            'image'
          )
          if (temp === undefined) continue
          if (!refs.includes(temp.mediaRef)) refs.push(temp.mediaRef)
          pushImageRef(inlineRefs, temp)
        }
        if (refs.length > 0) hit.mediaRefs = refs
      }
    } catch {
      // media enrichment is best-effort; hits stay valid without refs
    }
  }
  const unique: MediaTempRef[] = []
  const seen = new Set<string>()
  for (const ref of [...standaloneRefs, ...inlineRefs]) {
    if (seen.has(ref.mediaRef)) continue
    seen.add(ref.mediaRef)
    unique.push(ref)
  }
  return unique
}

function attachMediaContent(base: object, imageRefs: readonly MediaTempRef[]): ChatBlock[] | undefined {
  const unique: MediaTempRef[] = []
  const seen = new Set<string>()
  for (const ref of imageRefs) {
    if (unique.length >= MAX_ATTACH_MEDIA) break
    if (seen.has(ref.mediaRef)) continue
    seen.add(ref.mediaRef)
    unique.push(ref)
  }
  if (unique.length === 0) return undefined
  const fileBlocks: ChatFileBlock[] = unique.map((ref) => ({
    type: 'file',
    mediaType: ref.mediaType,
    filename: ref.filename,
    fileSize: ref.fileSize,
    data: { type: 'reference', reference: ref.mediaRef }
  }))
  return [{ type: 'text', text: JSON.stringify(base) }, ...fileBlocks]
}

function readChatBlock(raw: unknown): ChatBlock | undefined {
  if (!isRecord(raw)) return undefined
  const type = stringField(raw, 'type')
  if (type === 'text') {
    const text = readField(raw, 'text')
    return typeof text === 'string' ? { type: 'text', text } : undefined
  }
  if (type !== 'file') return undefined
  const mediaType = stringField(raw, 'mediaType')
  const data = readField(raw, 'data')
  if (mediaType === '' || !isRecord(data)) return undefined
  if (stringField(data, 'type') !== 'reference') return undefined
  const reference = stringField(data, 'reference')
  if (reference === '') return undefined
  const filenameRaw = readField(raw, 'filename')
  let filename = ''
  if (filenameRaw !== undefined) {
    if (typeof filenameRaw !== 'string') return undefined
    filename = filenameRaw
  }
  const fileSizeRaw = readField(raw, 'fileSize')
  let fileSize: number | undefined
  if (fileSizeRaw !== undefined) {
    if (typeof fileSizeRaw !== 'number' || !Number.isFinite(fileSizeRaw) || fileSizeRaw < 0) return undefined
    fileSize = fileSizeRaw
  }
  return {
    type: 'file',
    mediaType,
    ...(filename === '' ? {} : { filename }),
    ...(fileSize === undefined ? {} : { fileSize }),
    data: { type: 'reference', reference }
  }
}

function chatContentOf(value: unknown): ChatBlock[] | undefined {
  if (!isRecord(value)) return undefined
  const raw = readField(value, 'content')
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const blocks: ChatBlock[] = []
  for (const item of raw) {
    const block = readChatBlock(item)
    if (block === undefined) return undefined
    blocks.push(block)
  }
  return blocks
}

async function readDocDetailSafe(service: KbService, docId: string): Promise<KbDocDetailView | undefined> {
  try {
    if (typeof service.getDocDetail !== 'function') return undefined
    return await service.getDocDetail(docId)
  } catch {
    return undefined
  }
}

function buildMediaSummaryText(input: {
  title: string
  kind: KbDocKind
  fileName: string
  mime: string
  tags: readonly string[]
  caption: string
  description: string
  ocrText: string
  transcript: string
  summary: string
  mediaRef: string | undefined
  needsTranscribe: boolean
}): string {
  const lines: string[] = [`Media: ${input.title} (${input.kind})`]
  if (input.fileName !== '') lines.push(`File: ${input.fileName} (${input.mime})`)
  if (input.tags.length > 0) lines.push(`Tags: ${input.tags.join(', ')}`)
  if (input.caption !== '') lines.push(`Caption: ${input.caption}`)
  if (input.description !== '') lines.push(`Description: ${input.description}`)
  if (input.ocrText !== '') lines.push(`OCR: ${input.ocrText}`)
  if (input.transcript !== '') lines.push(`Transcript: ${input.transcript}`)
  if (input.summary !== '') lines.push(`Summary: ${input.summary}`)
  if (input.mediaRef !== undefined) lines.push(`mediaRef: ${input.mediaRef}`)
  else lines.push('Media unavailable in this session')
  if (input.needsTranscribe) lines.push(TRANSCRIBE_HINT)
  return lines.join('\n')
}

async function buildMediaView(
  ctx: Context,
  call: unknown,
  service: KbService,
  doc: KbDocumentRow
): Promise<Record<string, unknown>> {
  const mediaKind: 'image' | 'audio' = doc.kind === 'image' ? 'image' : 'audio'
  const meta = parseMetaJson(doc.meta_json)
  let caption = typeof meta['caption'] === 'string' ? meta['caption'].trim() : ''
  const rawMetaTags = meta['tags']
  let tags: string[] = Array.isArray(rawMetaTags)
    ? rawMetaTags.filter((tag): tag is string => typeof tag === 'string' && tag.trim() !== '')
    : []
  let description = ''
  let ocrText = ''
  let transcript = ''
  let summary = ''
  let status: KbAudioMeta['status'] | undefined
  let needsTranscribe = false
  if (mediaKind === 'image') {
    let self: KbAssetRowView | undefined
    try {
      const assets = await readDocAssets(service, doc)
      self = assets[0]
    } catch {
      self = undefined
    }
    const vision = readVisionMeta(meta)
    if (self !== undefined) {
      caption = self.caption || caption
      description = self.description
      ocrText = self.ocrText
      tags = uniqueStrings([...self.tags, ...(vision?.tags ?? [])])
    } else {
      description = vision?.description ?? ''
      ocrText = vision?.ocrText ?? ''
      tags = uniqueStrings([...tags, ...(vision?.tags ?? [])])
    }
    if (description === '' && vision !== undefined) description = vision.description
    if (ocrText === '' && vision !== undefined) ocrText = vision.ocrText ?? ''
    const direct = meta['directMultimodal'] === true
    needsTranscribe =
      (direct && description.trim() === '' && ocrText.trim() === '') ||
      (description.trim() === '' && ocrText.trim() === '' && doc.status === 'pending_transcribe')
  } else {
    const detail = await readDocDetailSafe(service, doc.id)
    const audio: KbAudioMeta | undefined = detail?.audio ?? readAudioMeta(meta)
    transcript = audio?.transcript ?? ''
    summary = audio?.summary ?? ''
    tags = uniqueStrings([...tags, ...(audio?.tags ?? [])])
    status =
      audio?.status ??
      (doc.status === 'pending_transcribe'
        ? 'pending'
        : doc.status === 'failed'
          ? 'failed'
          : transcript.trim() !== ''
            ? 'done'
            : undefined)
    needsTranscribe = transcript.trim() === '' && audio?.status !== 'done'
  }
  const mime = doc.mime.trim() || (mediaKind === 'image' ? 'image/*' : 'audio/*')
  let bytes: Uint8Array | undefined
  if (doc.storage_id !== '' && storageServiceOf(ctx) !== undefined) {
    bytes = await readStoreBlob(service, doc.storage_id)
  }
  const resolvedMime = doc.mime.trim() || (bytes === undefined ? mime : magicMimeOf(bytes) ?? mime)
  const fileName = sanitizeBaseName(doc.file_name) || defaultMediaFileName(mediaKind, resolvedMime)
  const mediaRef = bytes === undefined
    ? undefined
    : await createTempMediaRef(ctx, bytes, fileName, resolvedMime)
  const mediaAvailable = bytes !== undefined && mediaRef !== undefined
  const modelSupportsMedia = await modelAccepts(ctx, call, mediaKind)
  const summaryText = buildMediaSummaryText({
    title: doc.title,
    kind: mediaKind,
    fileName,
    mime: resolvedMime,
    tags,
    caption,
    description,
    ocrText,
    transcript,
    summary,
    mediaRef,
    needsTranscribe
  })
  const content: ChatBlock[] = [{ type: 'text', text: summaryText }]
  if (modelSupportsMedia && mediaAvailable && mediaRef !== undefined && bytes !== undefined) {
    content.push({
      type: 'file',
      mediaType: resolvedMime,
      filename: fileName,
      fileSize: bytes.byteLength,
      data: { type: 'reference', reference: mediaRef }
    })
  }
  return {
    doc_id: doc.id,
    title: doc.title,
    file_name: fileName,
    kind: doc.kind,
    mime: resolvedMime,
    tags,
    caption,
    ...(description === '' ? {} : { description }),
    ...(ocrText === '' ? {} : { ocrText }),
    ...(transcript === '' ? {} : { transcript }),
    ...(summary === '' ? {} : { summary }),
    ...(status === undefined ? {} : { status }),
    needsTranscribe,
    ...(needsTranscribe ? { transcribe_hint: TRANSCRIBE_HINT } : {}),
    ...(mediaRef === undefined ? {} : { mediaRef }),
    media_available: mediaAvailable,
    model_supports_media: modelSupportsMedia,
    content
  }
}

const readArgs = Schema.object({
  action: Schema.union([
    Schema.const('probe').description('fast lexical/BM25 gate; omit kb_id to probe all accessible KBs'),
    Schema.const('search').description('hybrid retrieval; cross-KB uses unified rerank and weak-hit filtering'),
    Schema.const('toc').description('document outline'),
    Schema.const('read').description('read document chunks; inline [[kb-img:<assetId>]] tokens render as readable image markers by default, raw=true returns original tokens'),
    Schema.const('view_media').description('inspect one image/audio document; returns readable summary plus a ChatFileBlock for models that accept the media kind'),
    Schema.const('links').description('parse wiki-links [[Target#Heading|Alias]]'),
    Schema.const('backlinks').description('find documents linking to a target document/title'),
    Schema.const('assets').description('list inline image assets'),
    Schema.const('list_docs').description('list documents in a knowledge base'),
    Schema.const('list_folders').description('list folder tree of a knowledge base'),
    Schema.const('list_kbs').description('list accessible knowledge bases')
  ])
    .required()
    .description('Which read operation to run.'),
  kb_id: Schema.string().description(
    'Knowledge base id or fuzzy name; search/probe: omit to search all accessible knowledge bases; other actions default to the route default.'
  ),
  doc_id: Schema.string().description('Document id for toc/read/view_media/links/backlinks/assets (view_media prefers doc_id over asset_id).'),
  asset_id: Schema.string().description('view_media: alias of doc_id for an image/audio document id.'),
  title: Schema.string().description('backlinks: target document title when doc_id is omitted.'),
  query: Schema.string().description('probe/search text (optional when search image or audio is provided); read: optional section keyword; backlinks: target title fallback.'),
  image: Schema.string().description(
    'search: query image as a storage://<id> attachment, allowed-root file path, base64/data URI, or http(s) URL (max 5 MiB); query text becomes optional and cannot be combined with audio.'
  ),
  audio: Schema.string().description(
    'search: query audio as a storage://<id> attachment, allowed-root file path, base64/data URI, or http(s) URL (max 10 MiB; WAV/MP3/M4A/OGG/FLAC/AAC/WebM); query text becomes optional and cannot be combined with image.'
  ),
  attach_media: Schema.boolean().description(
    'search: when true and the caller model accepts images, attach up to 3 unique image ChatFileBlocks (by storage:// mediaRef) after the JSON snapshot; hits still carry mediaRef/mediaRefs.'
  ),
  k: Schema.natural().description('search: result count (clamped 5..8 single KB, 5..20 cross-KB).'),
  as_of_date: Schema.string().description('search/probe: YYYY-MM-DD validity cut (half-open interval).'),
  mode: Schema.union([Schema.const('hybrid'), Schema.const('keyword')]).description('search: hybrid default.'),
  folder: Schema.string().description('search/probe/list_docs: folder path filter.'),
  kind: Schema.union([
    Schema.const('text'),
    Schema.const('image'),
    Schema.const('pdf'),
    Schema.const('audio')
  ]).description('search/probe/list_docs: document kind filter.'),
  tags: Schema.array(Schema.string()).description('search/probe/list_docs: tag filter (all tags must match).'),
  tag: Schema.string().description('list_docs: single tag filter alias.'),
  offset: Schema.natural().description('read: chunk offset, default 0.'),
  limit: Schema.natural().description('read: 1-20 chunks; list_docs: page size.'),
  section: Schema.string().description('read: heading/section filter.'),
  around_chunk: Schema.natural().description('read: center chunk index for a window read.'),
  window: Schema.natural().description('read: chunks on each side of around_chunk (1-5, default 2).'),
  keyword: Schema.string().description('list_docs: title/file filter.'),
  status: Schema.union([
    Schema.const('pending'),
    Schema.const('processing'),
    Schema.const('completed'),
    Schema.const('failed'),
    Schema.const('pending_transcribe')
  ]).description('list_docs: status filter.'),
  page: Schema.natural().description('list_docs: 1-based page, default 1.'),
  include_assets: Schema.boolean().description(
    'read: attach safe image asset descriptors (inline children; standalone images include themselves) under assets.'
  ),
  raw: Schema.boolean().description(
    'read: default false renders inline [[kb-img:<assetId>]] tokens as readable markers like [图片(id=<assetId>): caption / description] from asset metadata; raw=true returns original chunk content with raw [[kb-img:<assetId>]] tokens.'
  ),
  include_media: Schema.boolean().description(
    'read: for image/audio documents, merge view_media fields and content blocks (ChatTextBlock plus ChatFileBlock when the model accepts the media kind).'
  )
})

const imageArg = Schema.object({
  filePath: Schema.string().description('Image path inside allowed media directories, storage://<id> attachment, or http(s) image URL.'),
  file_path: Schema.string().description('Alias of filePath.'),
  file: Schema.string().description('Alias of filePath (storage://<id>, allowed path or URL).'),
  base64: Schema.string().description('Image base64 payload, data:image/... URI, or storage://<id> attachment.'),
  url: Schema.string().description('http(s) image URL or storage://<id> attachment.'),
  caption: Schema.string().description('Optional caption.'),
  assetId: Schema.string().description('Optional asset id bound to the placeholder.'),
  asset_id: Schema.string().description('Alias of assetId.'),
  description: Schema.string().description('Optional image description.'),
  ocr_text: Schema.string().description('Optional OCR text extracted from the image.'),
  tags: Schema.array(Schema.string()).description('Optional image tags.')
})

const writeArgs = Schema.object({
  action: Schema.union([
    Schema.const('ingest_file').description('ingest a file inside allowed media directories; .zip archives import as a batch'),
    Schema.const('ingest_text').description('ingest Markdown/text content with optional images'),
    Schema.const('ingest_url').description('ingest an http(s) page or direct file URL'),
    Schema.const('ingest_image').description('ingest one or more pure image documents'),
    Schema.const('ingest_audio').description('ingest one audio document'),
    Schema.const('update_doc').description('replace a document title/content and optionally attach images'),
    Schema.const('append_doc').description('append content or a heading section, optionally with images'),
    Schema.const('update_meta').description('update document metadata including media description/transcript')
  ])
    .required()
    .description('Which write operation to run.'),
  kb_id: Schema.string().description('Knowledge base id or name.'),
  doc_id: Schema.string().description('Document id for update_doc/append_doc/update_meta.'),
  file: Schema.string().description('ingest_file/ingest_image/ingest_audio: filename/path inside an allowed directory, storage://<id> attachment, or http(s) URL (.zip imports as a batch).'),
  title: Schema.string().description('Document title (update_doc/update_meta: new title); for ingest_file .zip from base64, a title ending in .zip is used as the archive name.'),
  content: Schema.string().description(
    'ingest_text: document content (optional when images are provided); update_doc: new content (optional when images are provided; omit to keep existing content); append_doc: text to append (optional when images are provided). Body placement: [[kb-img:<assetId>]] references an existing or new asset, 1-based [[kb-img:1]]/[[kb-img:2]] placeholders are replaced by images[] in order, and unplaced images append to the end with a caption block.'
  ),
  base64: Schema.string().description('ingest_image/ingest_audio: base64 payload, data URI, or storage://<id> attachment; ingest_file: base64 .zip archive payload or storage://<id> attachment.'),
  images: Schema.array(imageArg).description(
    'Images for ingest_text / ingest_image / update_doc / append_doc; each accepts a source: storage://<id>, filePath/file_path/file, base64, or url (ingest_image requires a source). ingest_text/update_doc/append_doc also accept a same-KB image assetId alone to reuse an existing asset. Body placement: [[kb-img:<assetId>]] for an existing or new asset, or 1-based [[kb-img:1]]/[[kb-img:2]] placeholders replaced in images[] order; images not placed in the body are appended to the end with a caption block.'
  ),
  url: Schema.string().description('ingest_url / ingest_image / ingest_audio: http(s) URL or storage://<id> attachment; ingest_file: http(s) .zip archive URL or storage://<id> attachment.'),
  caption: Schema.string().description('Optional caption for image or audio documents.'),
  description: Schema.string().description('Image description for ingest_image/ingest_file/ingest_url, or document metadata for update_meta.'),
  ocr_text: Schema.string().description('OCR text for ingest_image/ingest_file/ingest_url, or image metadata for update_meta.'),
  transcript: Schema.string().description('Audio transcript for ingest_audio/ingest_file/ingest_url, or audio metadata for update_meta.'),
  summary: Schema.string().description('Audio summary for ingest_audio/ingest_file/ingest_url, or audio metadata for update_meta.'),
  section: Schema.string().description('append_doc: optional heading/section to append under.'),
  folder_path: Schema.string().description('Folder path for ingest or update_meta.'),
  tags: Schema.array(Schema.string()).description('Tag list for ingest or update_meta (empty clears on update_meta).'),
  on_duplicate: Schema.union([Schema.const('skip'), Schema.const('update')]).description(
    'ingest_text/ingest_file/ingest_url/ingest_audio: duplicate handling, default skip.'
  ),
  doc_date: Schema.string().description('Calendar anchor YYYY-MM-DD (optional; empty clears on update_meta).'),
  effective_from: Schema.string().description('Validity start YYYY-MM-DD (optional; empty clears on update_meta).'),
  effective_until: Schema.string().description('Validity end YYYY-MM-DD exclusive (optional; empty clears on update_meta).'),
  source_path: Schema.string().description('Optional source path metadata.')
})

const manageArgs = Schema.object({
  action: Schema.union([
    Schema.const('delete_doc').description('delete one document and its vectors/blobs'),
    Schema.const('reparse').description('re-parse one document and rebuild its index'),
    Schema.const('transcribe').description('start a background transcription job for one document or a knowledge base and return {jobId} (level 4)'),
    Schema.const('rebuild_index').description('start a background BM25 + vectors rebuild job for a knowledge base and return {jobId} (level 4)'),
    Schema.const('rebuild_vectors').description('start a background vectors rebuild job for a knowledge base and return {jobId} (level 4)'),
    Schema.const('job_status').description('inspect one background job by job_id or list manageable jobs (level 4)'),
    Schema.const('create_kb').description('create a knowledge base (level 4 + wildcard manage)'),
    Schema.const('update_kb').description('update knowledge base name/description/embedding settings')
  ])
    .required()
    .description('Which management operation to run.'),
  kb_id: Schema.string().description('Knowledge base id or name; job_status: optional manageable knowledge base filter.'),
  doc_id: Schema.string().description('Document id for delete_doc/reparse/transcribe.'),
  job_id: Schema.string().description('job_status: inspect one job by id; omit to list manageable jobs.'),
  force: Schema.boolean().description('transcribe: force re-transcription even when status is not pending_transcribe.'),
  name: Schema.string().description('create_kb/update_kb: knowledge base name.'),
  description: Schema.string().description('create_kb/update_kb: knowledge base description.'),
  embedding_model: Schema.string().description('create_kb/update_kb: embedding model.'),
  embedding_dim: Schema.natural().description('create_kb/update_kb: embedding dimension.')
})

function prefixName(prefix: string, suffix: string): string {
  return `${prefix}${suffix}`
}

function tuple<T extends readonly unknown[]>(...items: T): T {
  return items
}

export function buildKbTools(deps: KbToolsDeps) {
  const { ctx, service, config } = deps
  const prefix = config.toolPrefix

  const readTool = defineTool({
      name: prefixName(prefix, 'read'),
      description:
        'Read-only private knowledge base access. action=probe is a fast lexical gate and exits quietly on zero hits (omit kb_id to probe all accessible knowledge bases); action=search returns compact hybrid hits with docKind, mediaRef/mediaRefs and standalone image/audio asset references, and supports an optional image (image) or audio (audio) query; image/audio accept storage://<id> chat attachments, allowed-root paths, base64/data URIs or http(s) URLs and cannot be combined; omit kb_id for one cross-KB search with unified rerank and weak-hit filtering; attach_media=true (with an image-capable model) appends up to 3 unique image ChatFileBlocks to content; action=toc/read/links/backlinks/assets/view_media inspect a document; read renders inline [[kb-img:<assetId>]] tokens as readable image markers from asset caption/description by default (raw=true returns original tokens); read with include_assets=true attaches safe image asset descriptors and read with include_media=true merges view_media media fields and content blocks; view_media takes doc_id or asset_id for an image/audio document and returns a readable summary plus a real media ChatFileBlock when the model accepts the media kind (text-only models degrade to description/OCR/transcript); action=list_docs/list_folders/list_kbs list documents, folders and accessible knowledge bases; kind filters accept text/image/pdf/audio. Untranscribed direct images/audio carry needsTranscribe plus a transcribe_hint telling the bot it may call kb_manage(action=\'transcribe\') on demand. Never writes.',
      locales: {
        zh: {
          description:
            '知识库只读入口。action=probe 为快速词法闸门，零命中安静退出（省略 kb_id 时探测全部可访问知识库）；search 返回精简混合检索结果，含 docKind、mediaRef/mediaRefs 与独立图片/音频资源引用，支持可选图片查询（image）或音频查询（audio），二者均支持 storage://<id> 会话附件、白名单路径、base64/data URI、http(s) URL，且不可同时传入；attach_media=true 且模型支持图片时在 content 中附带最多 3 个图片 ChatFileBlock；toc/read/links/backlinks/assets/view_media 查看文档，read 默认将正文中的 [[kb-img:<assetId>]] 标记渲染为带说明/描述的可读图片标记（raw=true 返回原始标记），传入 include_assets=true 时附带安全的图片资源描述，传入 include_media=true 时合并 view_media 媒体字段与 content 块；view_media 用 doc_id/asset_id 查看图片或音频，按模型能力返回 ChatTextBlock 与真实媒体 ChatFileBlock，纯文本模型降级为描述/OCR/转写稿；list_docs/list_folders/list_kbs 列出文档、目录与可见知识库；kind 过滤支持 text/image/pdf/audio。未转写的直接索引图片/音频会带 needsTranscribe 与 transcribe_hint，提示 Bot 可按需调用 kb_manage(action=\'transcribe\')。不写任何数据。'
        }
      },
      args: readArgs,
      traits: { effect: 'read', deferred: false },
      render: {
        result: (_args, value) => {
          const content = chatContentOf(value)
          return content === undefined ? undefined : { kind: 'generic', content }
        }
      },
      async run(input, call) {
        const scope = await scopeOf(ctx, config, call)
        switch (input.action) {
          case 'list_kbs': {
            const visible = await readableCatalog(service, scope)
            const overview = await service.getOverview(undefined, scope)
            const statsById = new Map(overview.kbs.map((stats) => [stats.kbId, stats]))
            return {
              total: visible.length,
              truncated: visible.length > 50,
              knowledge_bases: visible.slice(0, 50).map((kb) => ({
                ...kb,
                docCount: statsById.get(kb.id)?.docCount ?? 0,
                pendingTranscribeCount: statsById.get(kb.id)?.pendingTranscribeCount ?? 0
              }))
            }
          }
          case 'probe': {
            const query = requiredString('probe', input.query, 'query')
            const probeOptions = {
              ...(input.as_of_date === undefined ? {} : { asOfDate: input.as_of_date }),
              ...(input.folder === undefined ? {} : { folder: input.folder }),
              ...(input.kind === undefined ? {} : { kind: input.kind }),
              ...(input.tags === undefined ? {} : { tags: input.tags })
            }
            const requestedKb = typeof input.kb_id === 'string' ? input.kb_id.trim() : ''
            if (requestedKb === '') {
              const visibleIds = (await readableCatalog(service, scope))
                .map((kb) => kb.id.trim())
                .filter((id) => id !== '')
                .slice(0, MAX_CROSS_KB_SEARCH)
              if (visibleIds.length === 0) throw denied('probe')
              return service.probeMulti(visibleIds, query, probeOptions)
            }
            const kbId = await readTarget(service, scope, requestedKb, 'probe')
            return service.probe(kbId, query, probeOptions)
          }
          case 'search': {
            const query = typeof input.query === 'string' ? input.query.trim() : ''
            const imageRaw = typeof input.image === 'string' ? input.image.trim() : ''
            const audioRaw = typeof input.audio === 'string' ? input.audio.trim() : ''
            if (imageRaw !== '' && audioRaw !== '') {
              throw new InvalidArgumentError('action=search accepts either image or audio, not both')
            }
            if (query === '' && imageRaw === '' && audioRaw === '') {
              throw new InvalidArgumentError('action=search requires query, image or audio')
            }
            const docFilter = {
              ...(input.folder === undefined ? {} : { folder: input.folder }),
              ...(input.kind === undefined ? {} : { kind: input.kind }),
              ...(input.tags === undefined ? {} : { tags: input.tags })
            }
            const finalize = async <T extends { hits: readonly KbSearchHit[] }>(
              result: T,
              nameById: ReadonlyMap<string, string> | undefined
            ) => {
              const hits: KbSearchHitView[] = result.hits.map((hit) =>
                slimSearchHit(hit, nameById?.get(hit.kbId))
              )
              const imageRefs = await enrichSearchHits(ctx, service, hits)
              const base = { ...result, hits, ...transcribeHintForHits(hits) }
              if (input.attach_media !== true || imageRefs.length === 0) return base
              if (!(await modelAccepts(ctx, call, 'image'))) return base
              const content = attachMediaContent(base, imageRefs)
              return content === undefined ? base : { ...base, content }
            }
            const requestedKb = typeof input.kb_id === 'string' ? input.kb_id.trim() : ''
            if (requestedKb === '') {
              const visible = (await readableCatalog(service, scope))
                .filter((kb) => kb.id.trim() !== '')
                .slice(0, MAX_CROSS_KB_SEARCH)
              if (visible.length === 0) throw denied('search')
              const queryImage = imageRaw === '' ? undefined : await resolveQueryImage(ctx, imageRaw, config)
              const queryAudio = audioRaw === '' ? undefined : await resolveQueryAudio(ctx, audioRaw, config)
              const queryField = query === '' ? {} : { query }
              const imageField = queryImage === undefined ? {} : { queryImage }
              const audioField = queryAudio === undefined ? {} : { queryAudio }
              const visibleIds = visible.map((kb) => kb.id.trim())
              const result = await service.searchMulti(visibleIds, {
                ...queryField,
                ...imageField,
                ...audioField,
                k: input.k,
                asOfDate: input.as_of_date,
                mode: input.mode,
                ...docFilter
              })
              if (result.searched_kb_ids.length === 0 && result.multimodal === undefined) throw denied('search')
              const nameById = new Map(visible.map((kb) => [kb.id.trim(), kb.name]))
              return finalize(result, nameById)
            }
            const kbId = await readTarget(service, scope, requestedKb, 'search')
            const queryImage = imageRaw === '' ? undefined : await resolveQueryImage(ctx, imageRaw, config)
            const queryAudio = audioRaw === '' ? undefined : await resolveQueryAudio(ctx, audioRaw, config)
            const queryField = query === '' ? {} : { query }
            const imageField = queryImage === undefined ? {} : { queryImage }
            const audioField = queryAudio === undefined ? {} : { queryAudio }
            const result = await service.search({
              kbId,
              ...queryField,
              ...imageField,
              ...audioField,
              k: input.k,
              asOfDate: input.as_of_date,
              mode: input.mode,
              ...docFilter
            })
            return finalize(result, undefined)
          }
          case 'list_docs': {
            const kbId = await readTarget(service, scope, input.kb_id, 'list_docs')
            const pageSize = Math.min(50, Math.max(1, Math.trunc(Number(input.limit ?? 20) || 20)))
            const page = Math.max(1, Math.trunc(Number(input.page ?? 1) || 1))
            const tags = input.tags ?? (input.tag === undefined ? undefined : [input.tag])
            const documents = await service.listDocumentViews(kbId, {
              ...(input.status === undefined ? {} : { status: input.status }),
              ...(input.keyword === undefined ? {} : { keyword: input.keyword }),
              ...(input.folder === undefined ? {} : { folder: input.folder }),
              ...(input.kind === undefined ? {} : { kind: input.kind }),
              ...(tags === undefined ? {} : { tags }),
              limit: pageSize,
              offset: (page - 1) * pageSize
            })
            return { kb_id: kbId, page, page_size: pageSize, count: documents.length, documents }
          }
          case 'list_folders': {
            const kbId = await readTarget(service, scope, input.kb_id, 'list_folders')
            return service.listFolders(kbId)
          }
          case 'backlinks': {
            const docId = typeof input.doc_id === 'string' ? input.doc_id.trim() : ''
            if (docId !== '') {
              const doc = await authorizedDoc(service, scope.readableKbs, docId, 'backlinks')
              return service.backlinks(doc.kb_id, { docId: doc.id })
            }
            const title = typeof input.title === 'string' && input.title.trim() !== ''
              ? input.title.trim()
              : (typeof input.query === 'string' ? input.query.trim() : '')
            if (title === '') throw new InvalidArgumentError('backlinks requires doc_id, title or query')
            const kbId = await readTarget(service, scope, input.kb_id, 'backlinks')
            return service.backlinks(kbId, { title })
          }
          case 'toc': {
            const doc = await authorizedDoc(service, scope.readableKbs, input.doc_id, 'toc')
            return (await service.toc(doc.id)) ?? { docId: doc.id, title: doc.title, toc: [] }
          }
          case 'view_media': {
            const docId =
              (typeof input.doc_id === 'string' ? input.doc_id.trim() : '') ||
              (typeof input.asset_id === 'string' ? input.asset_id.trim() : '')
            if (docId === '') throw new InvalidArgumentError('action=view_media requires doc_id')
            const doc = await authorizedDoc(service, scope.readableKbs, docId, 'view_media')
            if (doc.kind !== 'image' && doc.kind !== 'audio') {
              throw new InvalidArgumentError('action=view_media supports only image or audio documents')
            }
            return buildMediaView(ctx, call, service, doc)
          }
          case 'read': {
            const doc = await authorizedDoc(service, scope.readableKbs, input.doc_id, 'read')
            const result = await service.readDoc(doc.id, {
              ...(input.offset === undefined ? {} : { offset: input.offset }),
              ...(input.limit === undefined ? {} : { limit: input.limit }),
              ...(input.section === undefined ? {} : { section: input.section }),
              ...(input.query !== undefined && input.section === undefined ? { section: input.query } : {}),
              ...(input.around_chunk === undefined ? {} : { aroundChunk: input.around_chunk }),
              ...(input.window === undefined ? {} : { window: input.window })
            })
            if (result === undefined) throw denied('document not accessible')
            const needsTranscribe = result.needsTranscribe === true
            let docAssets: Promise<KbAssetRowView[]> | undefined
            const loadDocAssets = (): Promise<KbAssetRowView[]> => {
              docAssets ??= readDocAssets(service, doc)
              return docAssets
            }
            let response: object = result
            if (input.raw !== true && result.chunks.some((chunk) => chunk.content.includes(KB_IMG_TOKEN_MARKER))) {
              const assets = await loadDocAssets()
              const byId = new Map(assets.map((asset) => [asset.id, asset]))
              response = {
                ...result,
                chunks: result.chunks.map((chunk) =>
                  chunk.content.includes(KB_IMG_TOKEN_MARKER)
                    ? { ...chunk, content: renderReadableImageMarkers(chunk.content, byId) }
                    : chunk
                )
              }
            }
            if (needsTranscribe) response = { ...response, transcribe_hint: TRANSCRIBE_HINT }
            if (input.include_assets === true) {
              const assets = await loadDocAssets()
              response = {
                ...response,
                assets,
                ...(needsTranscribe ? { transcribe_hint: TRANSCRIBE_HINT } : transcribeHintForAssets(assets))
              }
            }
            if (input.include_media === true && (doc.kind === 'image' || doc.kind === 'audio')) {
              const media = await buildMediaView(ctx, call, service, doc)
              response = { ...response, ...media }
            }
            return response
          }
          case 'links': {
            const doc = await authorizedDoc(service, scope.readableKbs, input.doc_id, 'links')
            return (await service.links(doc.id)) ?? { docId: doc.id, links: [] }
          }
          case 'assets': {
            if (input.doc_id !== undefined && input.doc_id.trim() !== '') {
              const doc = await authorizedDoc(service, scope.readableKbs, input.doc_id, 'assets')
              const assets = await service.listAssets(doc.kb_id, doc.id)
              return { doc_id: doc.id, assets, ...transcribeHintForAssets(assets) }
            }
            const kbId = await readTarget(service, scope, input.kb_id, 'assets')
            const assets = await service.listAssets(kbId)
            return { kb_id: kbId, assets, ...transcribeHintForAssets(assets) }
          }
          default:
            throw new InvalidArgumentError(`unknown action: ${String(input.action)}`)
        }
      }
    })

  const writeTool = defineTool({
      name: prefixName(prefix, 'write'),
      description:
        'Add or edit private knowledge in a knowledge base the caller may write. All file/base64/url/images media fields accept storage://<id> chat attachments, allowed media-directory paths, http(s) URLs and base64/data URIs. action=ingest_file stores a file inside allowed media directories or a storage://<id> attachment and imports .zip archives as a batch preserving folder paths (returns {batch}); ingest_text stores Markdown/text with optional images (pure text, pure image or mixed; images accept storage://<id>); ingest_image stores one or more pure image documents (optional description/ocr_text/tags, also accepted per image; accepts storage://<id>); ingest_audio stores one audio document with optional transcript/summary (accepts storage://<id>); ingest_url imports an http(s) page or direct file URL; update_doc replaces a document title/content and can attach images; append_doc appends content or a section and can attach images; update_meta edits title/folder/tags/dates plus image/audio metadata (description/ocr_text/transcript/summary). Body image placement: use [[kb-img:<assetId>]] for an existing or new asset, or 1-based [[kb-img:1]]/[[kb-img:2]] placeholders which are replaced by images[] in order; images not placed in the body are appended to the end with their caption block. Duplicate content is reported as duplicate.',
      locales: {
        zh: {
          description:
            '往有写权限的知识库写入或编辑私人知识。所有 file/base64/url/images 媒体字段均支持 storage://<id> 会话附件（无需配置 mediaDir）、白名单目录路径、http(s) URL 与 base64/data URI。ingest_file 入库白名单目录内文件或 storage://<id> 附件，遇到 .zip 压缩包按目录路径批量导入并返回 {batch} 汇总；ingest_text 存 Markdown/文本及可选图片（纯文本、纯图或图文混排，图片支持 storage://<id> 等来源）；ingest_image 存入一张或多张纯图片，可带 description/ocr_text/tags（也支持逐图传入，支持 storage://<id>）；ingest_audio 存入一段音频及可选 transcript/summary（支持 storage://<id>）；ingest_url 导入网页或直链文件；update_doc 修改文档标题/正文并可附带图片；append_doc 追加正文或章节并可附带图片；update_meta 修改标题/目录/标签/日期，以及图片/音频元数据（description/ocr_text/transcript/summary）。正文图片定位：可用 [[kb-img:<assetId>]] 引用已有或新资源，或用从 1 开始的 [[kb-img:1]]/[[kb-img:2]] 占位符按 images[] 顺序替换；正文中未放置的图片会连同说明块追加到末尾。重复内容会报告 duplicate。'
        }
      },
      args: writeArgs,
      traits: { effect: 'write', deferred: true },
      async run(input, call) {
        const scope = await scopeOf(ctx, config, call)
        switch (input.action) {
          case 'ingest_text': {
            const kbId = await writeTarget(service, scope, input.kb_id, 'ingest_text')
            const images = await resolveImageList(input.images, config, ctx, true)
            const content = typeof input.content === 'string' ? input.content : ''
            if (content.trim() === '' && images.length === 0) {
              throw new InvalidArgumentError('ingest_text requires content or images')
            }
            const title = typeof input.title === 'string' ? input.title.trim() : ''
            return service.ingestText({
              kbId,
              title,
              content,
              ...(images.length === 0 ? {} : { images }),
              ...(input.source_path === undefined ? {} : { sourcePath: input.source_path }),
              ...(input.folder_path === undefined ? {} : { folderPath: input.folder_path }),
              ...(input.tags === undefined ? {} : { tags: input.tags }),
              ...(input.on_duplicate === undefined ? {} : { onDuplicate: input.on_duplicate }),
              ...(input.doc_date === undefined ? {} : { docDate: input.doc_date }),
              ...(input.effective_from === undefined ? {} : { effectiveFrom: input.effective_from }),
              ...(input.effective_until === undefined ? {} : { effectiveUntil: input.effective_until })
            })
          }
          case 'ingest_file': {
            const kbId = await writeTarget(service, scope, input.kb_id, 'ingest_file')
            const file = typeof input.file === 'string' ? input.file.trim() : ''
            const base64 = typeof input.base64 === 'string' ? input.base64.trim() : ''
            const url = typeof input.url === 'string' ? input.url.trim() : ''
            const zipOptions = {
              kbId,
              ...(input.folder_path === undefined ? {} : { folderPath: input.folder_path }),
              ...(input.on_duplicate === undefined ? {} : { onDuplicate: input.on_duplicate }),
              ...(input.doc_date === undefined ? {} : { docDate: input.doc_date }),
              ...(input.effective_from === undefined ? {} : { effectiveFrom: input.effective_from }),
              ...(input.effective_until === undefined ? {} : { effectiveUntil: input.effective_until })
            }
            const ingestStored = async (ref: string) => {
              const stored = await readStorageRef(ctx, ref, MAX_UPLOAD_BYTES)
              if (looksLikeZip(stored.bytes)) {
                const fileName = resolveStoredMediaFileName(stored.fileName, 'upload', 'zip', 'zip')
                const batch = await service.ingestZip({ ...zipOptions, fileName, bytes: stored.bytes })
                return { batch }
              }
              const fileName = resolveStoredFileName(stored.fileName, stored.bytes)
              return service.ingestFile({
                kbId,
                fileName,
                bytes: stored.bytes,
                ...(input.title === undefined ? {} : { title: input.title }),
                ...(input.caption === undefined ? {} : { caption: input.caption }),
                ...(input.source_path === undefined ? {} : { sourcePath: input.source_path }),
                ...(input.folder_path === undefined ? {} : { folderPath: input.folder_path }),
                ...(input.tags === undefined ? {} : { tags: input.tags }),
                ...(input.on_duplicate === undefined ? {} : { onDuplicate: input.on_duplicate }),
                ...(input.description === undefined ? {} : { description: input.description }),
                ...(input.ocr_text === undefined ? {} : { ocrText: input.ocr_text }),
                ...(input.transcript === undefined ? {} : { transcript: input.transcript }),
                ...(input.summary === undefined ? {} : { summary: input.summary }),
                ...(input.doc_date === undefined ? {} : { docDate: input.doc_date }),
                ...(input.effective_from === undefined ? {} : { effectiveFrom: input.effective_from }),
                ...(input.effective_until === undefined ? {} : { effectiveUntil: input.effective_until })
              })
            }
            if (file !== '') {
              if (isStorageRef(file)) return ingestStored(file)
              const allowed = allowedFilePath(file, config)
              if (isZipName(allowed.fileName)) {
                const bytes = await readAllowedFileBytes(allowed.root, allowed.relativePath)
                const batch = await service.ingestZip({ ...zipOptions, fileName: allowed.fileName, bytes })
                return { batch }
              }
              return service.ingestFilePath({
                kbId,
                fileName: allowed.fileName,
                filePath: allowed.relativePath,
                root: allowed.root,
                ...(input.title === undefined ? {} : { title: input.title }),
                ...(input.caption === undefined ? {} : { caption: input.caption }),
                sourcePath: allowed.relativePath,
                ...(input.folder_path === undefined ? {} : { folderPath: input.folder_path }),
                ...(input.tags === undefined ? {} : { tags: input.tags }),
                ...(input.on_duplicate === undefined ? {} : { onDuplicate: input.on_duplicate }),
                ...(input.description === undefined ? {} : { description: input.description }),
                ...(input.ocr_text === undefined ? {} : { ocrText: input.ocr_text }),
                ...(input.transcript === undefined ? {} : { transcript: input.transcript }),
                ...(input.summary === undefined ? {} : { summary: input.summary }),
                ...(input.doc_date === undefined ? {} : { docDate: input.doc_date }),
                ...(input.effective_from === undefined ? {} : { effectiveFrom: input.effective_from }),
                ...(input.effective_until === undefined ? {} : { effectiveUntil: input.effective_until })
              })
            }
            if (base64 !== '') {
              if (isStorageRef(base64)) return ingestStored(base64)
              const bytes = decodeBase64Bytes(base64)
              const title = typeof input.title === 'string' ? input.title.trim() : ''
              if (!looksLikeZip(bytes) && !isZipName(title)) {
                throw new InvalidArgumentError('action=ingest_file requires file')
              }
              const fileName = isZipName(title) ? basename(title) : 'upload.zip'
              const batch = await service.ingestZip({ ...zipOptions, fileName, bytes })
              return { batch }
            }
            if (url !== '') {
              if (isStorageRef(url)) return ingestStored(url)
              if (!isZipUrl(url)) throw new InvalidArgumentError('action=ingest_file requires file')
              const fetched = await fetchZipUrl(url)
              const batch = await service.ingestZip({ ...zipOptions, fileName: fetched.fileName, bytes: fetched.bytes })
              return { batch }
            }
            throw new InvalidArgumentError('action=ingest_file requires file')
          }
          case 'ingest_image': {
            const kbId = await writeTarget(service, scope, input.kb_id, 'ingest_image')
            const topDescription = typeof input.description === 'string' ? input.description : undefined
            const topOcrText = typeof input.ocr_text === 'string' ? input.ocr_text : undefined
            const images = await resolveImageList(input.images, config, ctx, false)
            if (images.length === 0) {
              const file = typeof input.file === 'string' ? input.file.trim() : ''
              const base64 = typeof input.base64 === 'string' ? input.base64.trim() : ''
              const url = typeof input.url === 'string' ? input.url.trim() : ''
              const caption = typeof input.caption === 'string' ? input.caption.trim() : ''
              if (file === '' && base64 === '' && url === '') {
                throw new InvalidArgumentError('ingest_image requires images, file, base64 or url')
              }
              images.push(
                await resolveImageInput(
                  {
                    ...(file === '' ? {} : { file }),
                    ...(base64 === '' ? {} : { base64 }),
                    ...(url === '' ? {} : { url }),
                    ...(caption === '' ? {} : { caption }),
                    ...(topDescription === undefined ? {} : { description: topDescription }),
                    ...(topOcrText === undefined ? {} : { ocr_text: topOcrText }),
                    ...(input.tags === undefined ? {} : { tags: input.tags })
                  },
                  0,
                  config,
                  ctx,
                  false
                )
              )
            }
            const results: KbIngestResult[] = []
            for (const image of images) {
              const caption = image.caption ?? (typeof input.caption === 'string' ? input.caption.trim() : '')
              const description = image.description ?? topDescription
              const ocrText = image.ocrText ?? topOcrText
              const tags = image.tags ?? input.tags
              results.push(
                await service.ingestImage({
                  kbId,
                  ...image,
                  ...(description === undefined ? {} : { description }),
                  ...(ocrText === undefined ? {} : { ocrText }),
                  ...(tags === undefined ? {} : { tags }),
                  ...(caption === '' ? {} : { caption }),
                  ...(input.title === undefined ? {} : { title: input.title }),
                  ...(input.source_path === undefined ? {} : { sourcePath: input.source_path }),
                  ...(input.folder_path === undefined ? {} : { folderPath: input.folder_path }),
                  ...(input.doc_date === undefined ? {} : { docDate: input.doc_date }),
                  ...(input.effective_from === undefined ? {} : { effectiveFrom: input.effective_from }),
                  ...(input.effective_until === undefined ? {} : { effectiveUntil: input.effective_until })
                })
              )
            }
            const first = results[0]
            if (results.length === 1 && first !== undefined) return { ...first, results }
            return { results }
          }
          case 'ingest_audio': {
            const kbId = await writeTarget(service, scope, input.kb_id, 'ingest_audio')
            const file = typeof input.file === 'string' ? input.file.trim() : ''
            const base64 = typeof input.base64 === 'string' ? input.base64.trim() : ''
            const url = typeof input.url === 'string' ? input.url.trim() : ''
            if (file === '' && base64 === '' && url === '') {
              throw new InvalidArgumentError('ingest_audio requires file, base64 or url')
            }
            let storageRef = ''
            if (isStorageRef(file)) storageRef = file
            else if (file === '' && isStorageRef(base64)) storageRef = base64
            else if (file === '' && base64 === '' && isStorageRef(url)) storageRef = url
            const storedAudio = storageRef === '' ? undefined : await resolveStorageAudioInput(ctx, storageRef)
            const allowed = storageRef !== '' || file === '' ? undefined : allowedFilePath(file, config)
            return service.ingestAudio({
              kbId,
              ...(storedAudio === undefined ? {} : { bytes: storedAudio.bytes, fileName: storedAudio.fileName }),
              ...(allowed === undefined
                ? {}
                : { filePath: allowed.relativePath, root: allowed.root, fileName: allowed.fileName }),
              ...(storedAudio === undefined && allowed === undefined && base64 !== '' ? { base64 } : {}),
              ...(storedAudio === undefined && allowed === undefined && url !== '' ? { url } : {}),
              ...(input.title === undefined ? {} : { title: input.title }),
              ...(input.caption === undefined ? {} : { caption: input.caption }),
              ...(input.transcript === undefined ? {} : { transcript: input.transcript }),
              ...(input.summary === undefined ? {} : { summary: input.summary }),
              ...(input.tags === undefined ? {} : { tags: input.tags }),
              ...(input.folder_path === undefined ? {} : { folderPath: input.folder_path }),
              ...(input.source_path === undefined ? {} : { sourcePath: input.source_path }),
              ...(input.on_duplicate === undefined ? {} : { onDuplicate: input.on_duplicate }),
              ...(input.doc_date === undefined ? {} : { docDate: input.doc_date }),
              ...(input.effective_from === undefined ? {} : { effectiveFrom: input.effective_from }),
              ...(input.effective_until === undefined ? {} : { effectiveUntil: input.effective_until })
            })
          }
          case 'ingest_url': {
            const kbId = await writeTarget(service, scope, input.kb_id, 'ingest_url')
            const url = requiredString('ingest_url', input.url, 'url')
            return service.ingestUrl({
              kbId,
              url,
              ...(input.title === undefined ? {} : { title: input.title }),
              ...(input.folder_path === undefined ? {} : { folderPath: input.folder_path }),
              ...(input.tags === undefined ? {} : { tags: input.tags }),
              ...(input.on_duplicate === undefined ? {} : { onDuplicate: input.on_duplicate }),
              ...(input.description === undefined ? {} : { description: input.description }),
              ...(input.ocr_text === undefined ? {} : { ocrText: input.ocr_text }),
              ...(input.transcript === undefined ? {} : { transcript: input.transcript }),
              ...(input.summary === undefined ? {} : { summary: input.summary }),
              ...(input.doc_date === undefined ? {} : { docDate: input.doc_date }),
              ...(input.effective_from === undefined ? {} : { effectiveFrom: input.effective_from }),
              ...(input.effective_until === undefined ? {} : { effectiveUntil: input.effective_until })
            })
          }
          case 'update_doc': {
            const doc = await authorizedDoc(service, scope.writableKbs, input.doc_id, 'update_doc')
            const images = await resolveImageList(input.images, config, ctx, true)
            const title = typeof input.title === 'string' ? input.title : undefined
            const content = typeof input.content === 'string' ? input.content : undefined
            if (title === undefined && content === undefined && images.length === 0) {
              throw new InvalidArgumentError('update_doc requires title, content or images')
            }
            const updated = await service.updateDoc({
              docId: doc.id,
              ...(title === undefined ? {} : { title }),
              ...(content === undefined ? {} : { content }),
              ...(images.length === 0 ? {} : { images })
            })
            if (updated === undefined) throw denied('document not accessible')
            return { ok: true, doc: service.docListView(updated) }
          }
          case 'append_doc': {
            const doc = await authorizedDoc(service, scope.writableKbs, input.doc_id, 'append_doc')
            const images = await resolveImageList(input.images, config, ctx, true)
            const content = typeof input.content === 'string' ? input.content : ''
            if (content.trim() === '' && images.length === 0) {
              throw new InvalidArgumentError('append_doc requires content or images')
            }
            const section = typeof input.section === 'string' ? input.section : undefined
            const updated = await service.appendDoc({
              docId: doc.id,
              content,
              ...(section === undefined ? {} : { section }),
              ...(images.length === 0 ? {} : { images })
            })
            if (updated === undefined) throw denied('document not accessible')
            return { ok: true, doc: service.docListView(updated) }
          }
          case 'update_meta': {
            const doc = await authorizedDoc(service, scope.writableKbs, input.doc_id, 'update_meta')
            const title = typeof input.title === 'string' ? input.title : undefined
            const folderPath = typeof input.folder_path === 'string' ? input.folder_path : undefined
            const tags = input.tags
            const docDate = typeof input.doc_date === 'string' ? input.doc_date : undefined
            const effectiveFrom = typeof input.effective_from === 'string' ? input.effective_from : undefined
            const effectiveUntil = typeof input.effective_until === 'string' ? input.effective_until : undefined
            const description = typeof input.description === 'string' ? input.description : undefined
            const ocrText = typeof input.ocr_text === 'string' ? input.ocr_text : undefined
            const transcript = typeof input.transcript === 'string' ? input.transcript : undefined
            const summary = typeof input.summary === 'string' ? input.summary : undefined
            if (
              title === undefined &&
              folderPath === undefined &&
              tags === undefined &&
              docDate === undefined &&
              effectiveFrom === undefined &&
              effectiveUntil === undefined &&
              description === undefined &&
              ocrText === undefined &&
              transcript === undefined &&
              summary === undefined
            ) {
              throw new InvalidArgumentError('update_meta requires at least one metadata field')
            }
            const updated = await service.updateMeta({
              docId: doc.id,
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
            if (updated === undefined) throw denied('document not accessible')
            return { ok: true, doc: service.docListView(updated) }
          }
          default:
            throw new InvalidArgumentError(`unknown action: ${String(input.action)}`)
        }
      }
    })

  const manageTool = defineTool({
      name: prefixName(prefix, 'manage'),
      description:
        'Maintenance on knowledge bases the caller may manage (permission level 4). action=delete_doc removes a document (irreversible; group chats refused; confirm the title with the user first); action=reparse rebuilds one document index; action=transcribe starts a background transcription job for one document (doc_id) or a knowledge base (kb_id), with optional force, and returns {jobId}; action=rebuild_index starts a background index rebuild and returns {jobId}; action=rebuild_vectors starts a background vector rebuild and returns {jobId}; action=job_status inspects a job by job_id or lists manageable jobs (optional kb_id filter); action=update_kb edits name/description/embedding settings; action=create_kb creates a knowledge base and requires wildcard manage permission.',
      locales: {
        zh: {
          description:
            '维护有管理权限的知识库（需要权限等级 4）。delete_doc 删除单份文档（不可恢复；群聊禁止，调用前须与用户确认标题）；reparse 重建单份文档索引；transcribe 为单份文档（doc_id）或整个知识库（kb_id）启动后台转写任务，可选 force，返回 {jobId}；rebuild_index 启动后台索引重建并返回 {jobId}；rebuild_vectors 启动后台向量重建并返回 {jobId}；job_status 按 job_id 查询单个任务或列出可管理知识库的任务（可用 kb_id 过滤）；update_kb 修改名称/描述/嵌入设置；create_kb 新建知识库，需要通配管理权限。'
        }
      },
      args: manageArgs,
      traits: { effect: 'write', deferred: true },
      async run(input, call) {
        const scope = await scopeOf(ctx, config, call)
        if (scope.level < 4) {
          throw denied(`${String(input.action)} requires permission level 4`)
        }
        switch (input.action) {
          case 'delete_doc': {
            if (!canDelete(scope.isDirect)) throw denied('delete is not allowed in group chats')
            const doc = await authorizedDoc(service, scope.manageableKbs, input.doc_id, 'delete_doc')
            return service.deleteDoc(doc.id)
          }
          case 'reparse': {
            const doc = await authorizedDoc(service, scope.manageableKbs, input.doc_id, 'reparse')
            const updated = await service.reparseDoc(doc.id)
            if (updated === undefined) throw denied('document not accessible')
            return { ok: true, doc: service.docListView(updated) }
          }
          case 'transcribe': {
            const force = input.force === true
            const docIdInput = typeof input.doc_id === 'string' ? input.doc_id.trim() : ''
            if (docIdInput !== '') {
              const doc = await authorizedDoc(service, scope.manageableKbs, docIdInput, 'transcribe')
              return service.startTranscribeJob({ docId: doc.id, force })
            }
            const kbId = await manageTarget(service, scope, input.kb_id, 'transcribe')
            return service.startTranscribeJob({ kbId, force })
          }
          case 'rebuild_index': {
            const kbId = await manageTarget(service, scope, input.kb_id, 'rebuild_index')
            return service.startRebuildIndexJob(kbId)
          }
          case 'rebuild_vectors': {
            const kbId = await manageTarget(service, scope, input.kb_id, 'rebuild_vectors')
            return service.startRebuildVectorsJob(kbId)
          }
          case 'job_status': {
            const jobIdInput = typeof input.job_id === 'string' ? input.job_id.trim() : ''
            if (jobIdInput !== '') {
              const job = service.getJob(jobIdInput)
              if (job === undefined || !jobManageable(service, scope, job)) throw denied('job not accessible')
              return { job }
            }
            const kbInput = typeof input.kb_id === 'string' ? input.kb_id.trim() : ''
            let filter: { kbId: string } | undefined
            if (kbInput !== '') {
              const kbId = await manageTarget(service, scope, kbInput, 'job_status')
              filter = { kbId }
            }
            const jobs = service.listJobs(filter).filter((job) => jobManageable(service, scope, job))
            return { jobs }
          }
          case 'update_kb': {
            const kbId = await manageTarget(service, scope, input.kb_id, 'update_kb')
            const name = typeof input.name === 'string' ? input.name : undefined
            const description = typeof input.description === 'string' ? input.description : undefined
            const embeddingModel = typeof input.embedding_model === 'string' ? input.embedding_model : undefined
            const embeddingDim = typeof input.embedding_dim === 'number' ? input.embedding_dim : undefined
            return service.updateKb(kbId, {
              ...(name === undefined ? {} : { name }),
              ...(description === undefined ? {} : { description }),
              ...(embeddingModel === undefined ? {} : { embeddingModel }),
              ...(embeddingDim === undefined ? {} : { embeddingDim })
            })
          }
          case 'create_kb': {
            if (!normalizeSpec(scope.manageableKbs).includes('*')) {
              throw denied('create_kb requires wildcard manage permission')
            }
            const name = requiredString('create_kb', input.name, 'name')
            const description = typeof input.description === 'string' ? input.description : undefined
            const embeddingModel = typeof input.embedding_model === 'string' ? input.embedding_model : undefined
            const embeddingDim = typeof input.embedding_dim === 'number' ? input.embedding_dim : undefined
            return service.createKb({
              name,
              ...(description === undefined ? {} : { description }),
              ...(embeddingModel === undefined ? {} : { embeddingModel }),
              ...(embeddingDim === undefined ? {} : { embeddingDim })
            })
          }
          default:
            throw new InvalidArgumentError(`unknown action: ${String(input.action)}`)
        }
      }
    })

  return tuple(readTool, writeTool, manageTool)
}

function registerTool<A>(ctx: Context, tool: ToolDefinition<A>): void {
  ctx.effect(() => ctx.tools.define(tool))
}

export function registerKbTools(ctx: Context, deps: Omit<KbToolsDeps, 'ctx'>): void {
  const [readTool, writeTool, manageTool] = buildKbTools({ ...deps, ctx })
  registerTool(ctx, readTool)
  registerTool(ctx, writeTool)
  registerTool(ctx, manageTool)
}
