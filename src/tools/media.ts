import { readFile, realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, relative, resolve } from 'node:path'
import type { Context } from 'cordis'
import type { KbService } from '../service.ts'
import { denied, InvalidArgumentError } from '../infra/policy/acl.ts'
import { detectMagic, extensionOf, fetchSafeRemoteUrl, fileTypeOfExtension, MAX_UPLOAD_BYTES, SecurityError, type MagicKind } from '../infra/security.ts'
import {
  getHostAgents,
  getHostAi,
  getHostModelSelection,
  getHostStorage,
  type HostContextLike
} from '../infra/host-services.ts'
import { readAudioMeta, readVisionMeta } from '../infra/multimodal.ts'
import { replaceImageTokens } from '../infra/obsidian.ts'
import type {
  KbAssetRowView,
  KbAudioMeta,
  KbDocDetailView,
  KbDocKind,
  KbDocumentRow,
  KbEmbedMedia,
  KbIngestImageInput
} from '../types.ts'
import { isRecord, numberField, readField, stringField } from '../infra/unknown.ts'
import { parseMetaJson } from '../index/vector-sync.ts'
import { optionalStringList, TRANSCRIBE_HINT, type KbSearchHitView, type KbToolsConfig } from './shared.ts'

export async function resolveImageInput(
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

export async function resolveImageList(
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

export function isStorageRef(value: unknown): boolean {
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

export function resolveStoredMediaFileName(rawName: string, fallbackBase: string, magic: MagicKind, canonicalExt: string): string {
  const base = sanitizeBaseName(rawName)
  if (base === '') return `${fallbackBase}.${canonicalExt}`
  const ext = extensionOf(base)
  if (extensionMatchesMagic(ext, magic)) return base
  const stem = (ext === '' ? base : base.slice(0, -(ext.length + 1))).replace(/[. ]+$/u, '')
  return `${stem === '' ? fallbackBase : stem}.${canonicalExt}`
}

export function resolveStoredFileName(rawName: string, bytes: Uint8Array): string {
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

export async function readStorageRef(
  ctx: Context,
  ref: string,
  maxBytes: number
): Promise<{ bytes: Uint8Array; fileName: string; mime: string }> {
  const id = storageIdOf(ref)
  const storage = getHostStorage(ctx)
  const getTempFile = storage?.getTempFile
  if (storage === undefined || typeof getTempFile !== 'function') {
    throw new InvalidArgumentError('storage:// attachments are unavailable; pass a filePath, base64 or URL instead')
  }
  let temp: unknown
  try {
    temp = await getTempFile.call(storage, id)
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
  const storage = getHostStorage(ctx)
  if (storage === undefined) return undefined
  const createTempFile = storage.createTempFile
  if (typeof createTempFile !== 'function') return undefined
  const name = sanitizeBaseName(fileName) || 'media'
  try {
    const created: unknown = await createTempFile.call(
      storage,
      Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      name,
      { expireHours: 1, ...(mime === '' ? {} : { mimeType: mime }) }
    )
    if (!isRecord(created)) return undefined
    const id = stringField(created, 'id')
    return id === '' ? undefined : `storage://${id}`
  } catch {
    return undefined
  }
}

export async function resolveStorageImageInput(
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

export async function resolveStorageAudioInput(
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

export async function resolveQueryImage(ctx: Context, raw: string, config: KbToolsConfig): Promise<KbEmbedMedia> {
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

export async function resolveQueryAudio(ctx: Context, raw: string, config: KbToolsConfig): Promise<KbEmbedMedia> {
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

export function allowedFilePath(file: string, config: KbToolsConfig): { root: string; relativePath: string; fileName: string } {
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

export function isZipName(name: string): boolean {
  return name.toLowerCase().endsWith('.zip')
}

export async function readAllowedFileBytes(root: string, relativePath: string): Promise<Uint8Array> {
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

export function decodeBase64Bytes(raw: string, maxBytes: number = MAX_UPLOAD_BYTES): Uint8Array {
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

export function looksLikeZip(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04
}

export function zipUrlFileName(raw: string): string {
  try {
    const parts = new URL(raw).pathname.split('/').filter((part) => part !== '')
    const last = parts.at(-1) ?? ''
    return decodeURIComponent(last)
  } catch {
    return ''
  }
}

export function isZipUrl(raw: string): boolean {
  return isZipName(zipUrlFileName(raw))
}

export async function fetchZipUrl(raw: string): Promise<{ bytes: Uint8Array; fileName: string }> {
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


export const KB_IMG_TOKEN_MARKER = '[[kb-img:'
const READ_MARKER_DESCRIPTION_LIMIT = 80
const MAX_MEDIA_ALT_CHARS = 240

function mediaAltText(...candidates: readonly string[]): string | undefined {
  for (const candidate of candidates) {
    const text = candidate.replace(/\s+/gu, ' ').trim()
    if (text === '') continue
    return text.length <= MAX_MEDIA_ALT_CHARS
      ? text
      : `${text.slice(0, MAX_MEDIA_ALT_CHARS - 1)}…`
  }
  return undefined
}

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

export function renderReadableImageMarkers(text: string, assets: ReadonlyMap<string, KbAssetRowView>): string {
  return replaceImageTokens(text, (token) => imageMarkerForAsset(token.assetId, assets))
}

export async function readDocAssets(service: KbService, doc: KbDocumentRow): Promise<KbAssetRowView[]> {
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

export interface ChatTextBlock {
  type: 'text'
  text: string
}

export interface ChatFileBlock {
  type: 'file'
  mediaType: string
  filename?: string
  fileSize?: number
  alt?: string
  data: { type: 'reference'; reference: string }
}

export type ChatBlock = ChatTextBlock | ChatFileBlock

export interface MediaTempRef {
  mediaRef: string
  filename: string
  mediaType: string
  fileSize: number
  kind: KbDocKind
  alt?: string
}

interface EnrichmentDoc {
  id: string
  kbId: string
  kind: KbDocKind
  storageId: string
  fileName: string
  mime: string
  parentDocId: string | null
  alt?: string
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

async function resolveCallAgent(ctx: HostContextLike, call: unknown): Promise<unknown> {
  const direct = readField(call, 'agent')
  if (isRecord(direct)) return direct
  const agentId = stringField(call, 'agentId')
  if (agentId === '') return undefined
  const agents = getHostAgents(ctx)
  const getAgent = agents?.get
  if (agents === undefined || typeof getAgent !== 'function') return undefined
  try {
    const found: unknown = await getAgent.call(agents, agentId)
    return isRecord(found) ? found : undefined
  } catch {
    return undefined
  }
}

async function resolveModelConfig(
  ctx: HostContextLike,
  agent: Record<string, unknown>
): Promise<{ provider: string; model: string } | undefined> {
  const selection = getHostModelSelection(ctx)
  const getModel = selection?.get
  if (selection !== undefined && typeof getModel === 'function') {
    try {
      const selected: unknown = await getModel.call(selection, agent)
      if (isRecord(selected)) {
        const provider = stringField(selected, 'provider')
        const model = stringField(selected, 'model')
        if (provider !== '' && model !== '') return { provider, model }
      }
    } catch {
      // fall through to agent.options.config
    }
  }
  const config = readField(readField(agent, 'options'), 'config')
  if (!isRecord(config)) return undefined
  const provider = stringField(config, 'provider')
  const model = stringField(config, 'model')
  return provider !== '' && model !== '' ? { provider, model } : undefined
}

export async function modelAccepts(ctx: HostContextLike, call: unknown, kind: 'image' | 'audio'): Promise<boolean> {
  try {
    const agent = await resolveCallAgent(ctx, call)
    if (!isRecord(agent)) return true
    const config = await resolveModelConfig(ctx, agent)
    if (config === undefined) return true
    const ai = getHostAi(ctx)
    const caps = ai?.caps
    if (ai === undefined || typeof caps !== 'function') return true
    const result: unknown = await caps.call(ai, `${config.provider}:${config.model}`)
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
  const meta = parseMetaJson(stringField(raw, 'meta_json'))
  const alt = kind === 'image'
    ? mediaAltText(
        typeof meta['caption'] === 'string' ? meta['caption'] : '',
        readVisionMeta(meta)?.description ?? ''
      )
    : undefined
  return {
    id,
    kbId,
    kind,
    storageId: stringField(raw, 'storage_id'),
    fileName: stringField(raw, 'file_name'),
    mime: stringField(raw, 'mime'),
    parentDocId: typeof parentRaw === 'string' && parentRaw !== '' ? parentRaw : null,
    ...(alt === undefined ? {} : { alt })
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
  kind: KbDocKind,
  alt?: string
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
    return {
      mediaRef,
      filename,
      mediaType,
      fileSize: bytes.byteLength,
      kind,
      ...(alt === undefined ? {} : { alt })
    }
  })()
  cache.set(cacheKey, task)
  return task
}

export async function enrichSearchHits(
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
  if (getHostStorage(ctx) === undefined) return standaloneRefs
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
            doc.kind,
            doc.kind === 'image' ? doc.alt : undefined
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
            'image',
            asset.alt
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

export function attachMediaContent(base: object, imageRefs: readonly MediaTempRef[]): ChatBlock[] | undefined {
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
    ...(ref.alt === undefined ? {} : { alt: ref.alt }),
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
  const altRaw = readField(raw, 'alt')
  const alt = typeof altRaw === 'string' && altRaw.trim() !== '' ? altRaw : undefined
  return {
    type: 'file',
    mediaType,
    ...(filename === '' ? {} : { filename }),
    ...(fileSize === undefined ? {} : { fileSize }),
    ...(alt === undefined ? {} : { alt }),
    data: { type: 'reference', reference }
  }
}

export function chatContentOf(value: unknown): ChatBlock[] | undefined {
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

export async function readDocDetailSafe(service: KbService, docId: string): Promise<KbDocDetailView | undefined> {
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

export async function buildMediaView(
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
  if (doc.storage_id !== '' && getHostStorage(ctx) !== undefined) {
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
  const alt = mediaKind === 'image' ? mediaAltText(caption, description) : undefined
  const content: ChatBlock[] = [{ type: 'text', text: summaryText }]
  if (modelSupportsMedia && mediaAvailable && mediaRef !== undefined && bytes !== undefined) {
    content.push({
      type: 'file',
      mediaType: resolvedMime,
      filename: fileName,
      fileSize: bytes.byteLength,
      ...(alt === undefined ? {} : { alt }),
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

