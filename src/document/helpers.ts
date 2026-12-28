/**
 * Document-layer pure helpers and domain types.
 *
 * Layer: `document/` — depends ONLY on `../types.ts` and `../infra/*`.
 */

import { createHash } from 'node:crypto'
import { chunkDocument, extractImagePlaceholders } from '../infra/chunker.ts'
import { MAX_META_BYTES } from '../infra/constants.ts'
import { normalizeFolderPath } from '../infra/folder-path.ts'
import { metaTags, parseMetaJson } from '../infra/meta.ts'
import {
  parseObsidianFrontmatter,
  renderImageToken,
  replaceImageTokens,
  type KbFrontmatterEntry,
  type ObsidianFrontmatterMeta,
  type ParsedObsidianFrontmatter
} from '../infra/obsidian.ts'
import { InvalidArgumentError } from '../infra/policy/acl.ts'
import { redactSecrets, type RedactionCount } from '../infra/redact.ts'
import { extensionOf, mimeForExtension } from '../infra/security.ts'
import { MAX_TAG_CHARS, MAX_TAGS } from '../infra/tags.ts'
import { isRecord, readField } from '../infra/unknown.ts'
import type {
  KbAudioMeta,
  KbChunkDraft,
  KbChunkRow,
  KbDocFilter,
  KbDocKind,
  KbDocumentListView,
  KbDocumentRow,
  KbFrontmatterEntryView,
  KbIngestTimings,
  KbTocEntry,
  KbVisionMeta,
  KbWikiLinkView
} from '../types.ts'

const MIME_TOKEN_PATTERN = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u

export interface IngestPhaseClock {
  parseMs: number
  chunkMs: number
  dbWriteMs: number
  bm25Ms: number
}

export type IngestPhaseKey = keyof IngestPhaseClock

export interface KbReadOptions {
  offset?: number | undefined
  limit?: number | undefined
  section?: string | undefined
  aroundChunk?: number | undefined
  window?: number | undefined
}

export interface KbDocReadResult {
  doc: KbDocumentListView
  chunks: readonly KbChunkRow[]
  totalChunks: number
  offset: number
  nextOffset?: number
  needsTranscribe?: boolean
}

export interface KbDocumentViewsPage {
  documents: KbDocumentListView[]
  total: number
}

export interface KbLinksResult {
  docId: string
  links: readonly KbWikiLinkView[]
}

export interface KbTocResult {
  docId: string
  title: string
  toc: readonly KbTocEntry[]
}

export interface KbDocumentFileResult {
  status: 200
  bytes: Uint8Array
  mime: string
  fileName: string
  size: number
  storageId: string
}

export type KbDocumentFileResponse = KbDocumentFileResult | { status: 404 }

export interface PreparedContentSave {
  content: string
  title?: string | undefined
  fileName?: string | undefined
  folderPath?: string | undefined
  sourcePath?: string | undefined
  docDate?: string | null | undefined
  effectiveFrom?: string | null | undefined
  effectiveUntil?: string | null | undefined
  tags?: readonly string[] | undefined
  metaPatch?: Record<string, unknown> | undefined
  skipEnrichers?: boolean | undefined
}

export interface IngestInlineImage {
  assetId: string
  storageId: string
}

export interface PreparedInlineImages {
  content: string
  images: IngestInlineImage[]
}

export interface LoadedIngestImage {
  bytes: Uint8Array
  fileName: string
  ext: string
  mime: string
  caption: string
  title: string
  sourcePath: string
  description: string
  ocrText: string
  tags: string[] | undefined
  width: number | null
  height: number | null
}

export interface PreparedTextImage extends Omit<LoadedIngestImage, 'bytes'> {
  assetId: string
  existing: boolean
  bytes: Uint8Array | undefined
  descriptionProvided: boolean
  ocrTextProvided: boolean
}

export interface SyntheticIndexResult {
  chunks: KbChunkDraft[]
  toc: KbTocEntry[]
  charCount: number
}

export function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

export function isCustomExtractorDoc(doc: KbDocumentRow): boolean {
  const marker = parseMetaJson(doc.meta_json)['customExtractor']
  return typeof marker === 'string' && marker !== ''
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

export function parseDocumentFrontmatter(content: string, markdownDoc: boolean): ParsedObsidianFrontmatter {
  if (!markdownDoc) {
    return { present: false, valid: false, body: content, meta: null, entries: [], raw: null }
  }
  return parseObsidianFrontmatter(content)
}

export function metaFrontmatterOf(meta: Record<string, unknown>): ObsidianFrontmatterMeta | undefined {
  const raw = meta['obsidianFrontmatter']
  if (!isRecord(raw)) return undefined
  const out: ObsidianFrontmatterMeta = {}
  const tags = Array.isArray(raw['tags'])
    ? raw['tags'].filter((tag): tag is string => typeof tag === 'string')
    : undefined
  if (tags !== undefined && tags.length > 0) out.tags = tags
  const aliases = Array.isArray(raw['aliases'])
    ? raw['aliases'].filter((alias): alias is string => typeof alias === 'string')
    : undefined
  if (aliases !== undefined && aliases.length > 0) out.aliases = aliases
  if (typeof raw['date'] === 'string' && raw['date'] !== '') out.date = raw['date']
  const propsRaw = raw['props']
  if (Array.isArray(propsRaw)) {
    const props: KbFrontmatterEntry[] = []
    for (const item of propsRaw) {
      if (!isRecord(item) || typeof item['key'] !== 'string') continue
      const value = item['value']
      if (typeof value === 'string') props.push({ key: item['key'], value })
      else if (Array.isArray(value) && value.every((entry): entry is string => typeof entry === 'string')) {
        props.push({ key: item['key'], value })
      }
      if (props.length >= 64) break
    }
    if (props.length > 0) out.props = props
  }
  return out
}

export function frontmatterEntriesOf(
  meta: Record<string, unknown>,
  chunks: readonly KbChunkRow[],
  markdownDoc: boolean
): KbFrontmatterEntryView[] {
  if (!markdownDoc) return []
  const stored = metaFrontmatterOf(meta)
  if (stored !== undefined) {
    const entries: KbFrontmatterEntryView[] = [...(stored.props ?? [])]
    const has = (key: string): boolean => entries.some((entry) => entry.key === key)
    if (!has('tags') && stored.tags !== undefined && stored.tags.length > 0) {
      entries.push({ key: 'tags', value: [...stored.tags] })
    }
    if (!has('aliases') && stored.aliases !== undefined && stored.aliases.length > 0) {
      entries.push({ key: 'aliases', value: [...stored.aliases] })
    }
    if (!has('date') && stored.date !== undefined && stored.date !== '') {
      entries.push({ key: 'date', value: stored.date })
    }
    return entries
  }
  const first = chunks[0]
  if (first === undefined) return []
  const parsed = parseObsidianFrontmatter(first.content)
  return parsed.valid ? parsed.entries : []
}

export function withoutTags(tags: readonly string[], removed: readonly string[]): string[] {
  if (removed.length === 0) return [...tags]
  const gone = new Set(removed)
  return tags.filter((tag) => !gone.has(tag))
}

export function explicitTagsOf(meta: Record<string, unknown>, rawMetaJson: string): string[] {
  const stored = meta['explicitTags']
  if (Array.isArray(stored) && stored.every((tag): tag is string => typeof tag === 'string')) {
    return stored.filter((tag) => tag !== '')
  }
  return withoutTags(metaTags(rawMetaJson), metaFrontmatterOf(meta)?.tags ?? [])
}

export function normalizeTags(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) throw new InvalidArgumentError('tags must be an array of strings')
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') throw new InvalidArgumentError('tags must be strings')
    const tag = item.trim()
    if (tag === '') continue
    if (tag.length > MAX_TAG_CHARS) throw new InvalidArgumentError(`tag exceeds ${MAX_TAG_CHARS} characters`)
    if (seen.has(tag)) continue
    seen.add(tag)
    out.push(tag)
    if (out.length > MAX_TAGS) throw new InvalidArgumentError(`at most ${MAX_TAGS} tags are allowed`)
  }
  return out
}

export function mergeTags(base: readonly string[], extra: readonly string[]): string[] {
  const out: string[] = []
  for (const raw of [...base, ...extra]) {
    const tag = raw.trim()
    if (tag === '' || out.includes(tag)) continue
    if (tag.length > MAX_TAG_CHARS) continue
    out.push(tag)
    if (out.length >= MAX_TAGS) break
  }
  return out
}

export function normalizeTagFilter(raw: unknown): string[] {
  if (raw === undefined || raw === null) return []
  if (typeof raw === 'string') {
    return normalizeTags(raw.split(/[,，]/u).map((part) => part.trim())) ?? []
  }
  return normalizeTags(raw) ?? []
}

export function normalizeKindFilter(raw: unknown): KbDocKind | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (raw === 'text' || raw === 'image' || raw === 'pdf' || raw === 'audio') return raw
  throw new InvalidArgumentError('kind must be one of text, image, pdf, audio')
}

export function normalizeDocFilter(input: {
  folder?: string | undefined
  kind?: KbDocKind | undefined
  tags?: readonly string[] | string | undefined
}): KbDocFilter {
  const folder = normalizeFolderPath(input.folder)
  const kind = normalizeKindFilter(input.kind)
  const tags = normalizeTagFilter(input.tags)
  return {
    ...(folder === '' ? {} : { folder }),
    ...(kind === undefined ? {} : { kind }),
    ...(tags.length === 0 ? {} : { tags })
  }
}

export function normalizeDateField(value: string | null | undefined, field: string): string | null {
  if (value === undefined || value === null || value === '') return null
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) {
    throw new InvalidArgumentError(`${field} must be YYYY-MM-DD`)
  }
  return value
}

export function prepareMediaText(value: unknown, max: number, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new InvalidArgumentError(`${field} must be a string`)
  const normalized = value.replace(/\r\n?/gu, '\n').trim()
  if (normalized.length > max) throw new InvalidArgumentError(`${field} exceeds ${max} characters`)
  return normalized === '' ? '' : redactSecrets(normalized).text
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

export function buildMediaChunks(
  label: string,
  title: string,
  content: string,
  docDate: string | null,
  timing?: IngestPhaseClock
): SyntheticIndexResult {
  const chunked = measureIngestPhaseSync(timing, 'chunkMs', () =>
    chunkDocument({ title, content, docDate })
  )
  const prefix = `[${label} | ${title} | ${docDate ?? ''}]`.trim()
  return {
    chunks: chunked.chunks.map((chunk) => ({ ...chunk, context_prefix: prefix })),
    toc: chunked.toc,
    charCount: chunked.charCount
  }
}

export function reconstructChunkText(chunks: readonly KbChunkRow[]): string {
  return chunks.map((chunk) => chunk.content).join('\n\n')
}

export function reconstructedChunkByteLength(chunks: readonly KbChunkRow[]): number {
  let total = 0
  let allEmpty = true
  for (const chunk of chunks) {
    if (chunk.content.length > 0) allEmpty = false
    total += Buffer.byteLength(chunk.content, 'utf8')
  }
  if (allEmpty) return 0
  return total + 2 * Math.max(0, chunks.length - 1)
}

export function composeImagePlaceholders(content: string, images: readonly PreparedTextImage[]): string {
  let composed = replaceImageTokens(content, (token) => {
    if (!/^[1-9]\d*$/u.test(token.assetId)) return token.raw
    const index = Number(token.assetId)
    if (!Number.isSafeInteger(index) || index < 1 || index > images.length) return token.raw
    const image = images[index - 1]
    if (image === undefined) return token.raw
    return renderImageToken(image.assetId, token.spec) ?? token.raw
  })
  const referenced = new Set(extractImagePlaceholders(composed))
  for (const image of images) {
    if (referenced.has(image.assetId)) continue
    const token = renderImageToken(image.assetId) ?? `[[kb-img:${image.assetId}]]`
    const block = image.caption === '' ? token : `${token}\n\n${image.caption}`
    composed = composed.trim() === '' ? block : `${composed.replace(/\s+$/u, '')}\n\n${block}`
  }
  return composed
}

export function appendMarkdownContent(existing: string, addition: string, section: string | undefined): string {
  const block = addition.trim()
  const separatorFor = (base: string): string => {
    if (base === '') return block
    if (base.endsWith('\n\n')) return `${base}${block}`
    if (base.endsWith('\n')) return `${base}\n${block}`
    return `${base}\n\n${block}`
  }
  const wanted = section?.trim().toLowerCase() ?? ''
  if (wanted === '') return separatorFor(existing)
  const lines = existing.split('\n')
  let start = -1
  let level = 0
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/u.exec(lines[index] ?? '')
    if (match === null) continue
    if ((match[2] ?? '').trim().toLowerCase() !== wanted) continue
    start = index
    level = (match[1] ?? '').length
    break
  }
  if (start === -1) return separatorFor(existing)
  let insertAt = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    const match = /^(#{1,6})\s+/u.exec(lines[index] ?? '')
    if (match === null) continue
    if ((match[1] ?? '').length <= level) {
      insertAt = index
      break
    }
  }
  const before = lines.slice(0, insertAt).join('\n').replace(/\s+$/u, '')
  const after = lines.slice(insertAt).join('\n').replace(/^\s+/u, '')
  if (after === '') return `${before}\n\n${block}`
  return `${before}\n\n${block}\n\n${after}`
}

export function mergeRedactionCounts(...groups: readonly (readonly RedactionCount[])[]): RedactionCount[] {
  const counts = new Map<string, number>()
  for (const group of groups) {
    for (const entry of group) counts.set(entry.type, (counts.get(entry.type) ?? 0) + entry.count)
  }
  return [...counts.entries()].map(([type, count]) => ({ type, count }))
}

export function obsidianExportFileName(doc: KbDocumentRow): string {
  const clean = (value: string): string =>
    value.replace(/[\\/\u0000-\u001f\u007f]/gu, '_').trim()
  const base = clean(doc.file_name)
  if (base !== '') {
    if (/\.(?:md|markdown)$/iu.test(base)) return base.replace(/\.markdown$/iu, '.md')
    const stem = base.replace(/\.[^./]+$/u, '')
    if (stem !== '') return `${stem}.md`
  }
  const title = clean(doc.title)
  return `${title === '' ? doc.id : title}.md`
}

export function buildMetaJson(
  extra: Record<string, unknown>,
  counts: readonly RedactionCount[],
  base: Record<string, unknown> = {}
): string {
  const merged: Record<string, unknown> = {
    ...base,
    ...extra,
    ...(counts.length === 0
      ? {}
      : { redactionAudit: { redacted: true, counts: mergeRedactionCounts(counts) } })
  }
  const json = JSON.stringify(merged)
  if (new TextEncoder().encode(json).byteLength > MAX_META_BYTES) {
    throw new InvalidArgumentError(`meta exceeds ${MAX_META_BYTES} bytes`)
  }
  return json
}

export function roundTimingMs(value: number): number {
  return Math.round(Math.max(0, value) * 1000) / 1000
}

export function createIngestClock(): IngestPhaseClock {
  return { parseMs: 0, chunkMs: 0, dbWriteMs: 0, bm25Ms: 0 }
}

export function finalizeIngestTimings(clock: IngestPhaseClock, startedAt: number): KbIngestTimings {
  return {
    parseMs: roundTimingMs(clock.parseMs),
    chunkMs: roundTimingMs(clock.chunkMs),
    dbWriteMs: roundTimingMs(clock.dbWriteMs),
    bm25Ms: roundTimingMs(clock.bm25Ms),
    totalMs: roundTimingMs(performance.now() - startedAt)
  }
}

export async function measureIngestPhase<T>(
  clock: IngestPhaseClock | undefined,
  phase: IngestPhaseKey,
  fn: () => Promise<T>
): Promise<T> {
  if (clock === undefined) return fn()
  const startedAt = performance.now()
  try {
    return await fn()
  } finally {
    clock[phase] += performance.now() - startedAt
  }
}

export function measureIngestPhaseSync<T>(
  clock: IngestPhaseClock | undefined,
  phase: IngestPhaseKey,
  fn: () => T
): T {
  if (clock === undefined) return fn()
  const startedAt = performance.now()
  try {
    return fn()
  } finally {
    clock[phase] += performance.now() - startedAt
  }
}

export function parseTocJson(raw: string): KbTocEntry[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const out: KbTocEntry[] = []
    for (const item of parsed) {
      if (!isRecord(item)) continue
      const title = readField(item, 'title')
      const level = readField(item, 'level')
      const headingPath = readField(item, 'heading_path')
      const start = readField(item, 'start_chunk_index')
      const end = readField(item, 'end_chunk_index')
      const chars = readField(item, 'char_count')
      if (typeof title !== 'string') continue
      out.push({
        title,
        level: typeof level === 'number' ? level : 1,
        heading_path: typeof headingPath === 'string' ? headingPath : '',
        start_chunk_index: typeof start === 'number' ? start : 0,
        end_chunk_index: typeof end === 'number' ? end : 0,
        char_count: typeof chars === 'number' ? chars : 0
      })
    }
    return out
  } catch {
    return []
  }
}
