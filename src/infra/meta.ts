/**
 * Pure leaf document-metadata, anchor, vector-id, filter, abort, and
 * embedding-validation helpers.
 *
 * Layer: `infra/` — depends ONLY on `../types.ts` and sibling `infra/*`
 * modules (zero IO, zero runtime/index/document/search/media dependencies).
 */

import type {
  KbAudioMeta,
  KbChunkRow,
  KbDocFilter,
  KbDocumentRow,
  KbVectorStore,
  KbVisionMeta
} from '../types.ts'
import {
  chunkIndexText,
  chunkIndexTextFromContent,
  extractImagePlaceholders
} from './chunker.ts'
import { MAX_KB_EMBEDDING_DIM } from './constants.ts'
import { folderMatches, normalizeFolderPath } from './folder-path.ts'
import { readAudioMeta, readVisionMeta, visionAnchorNote } from './multimodal.ts'
import { commentStrippedChunkTexts } from './obsidian.ts'
import { InvalidArgumentError } from './policy/acl.ts'
import { redactSecrets } from './redact.ts'
import { sanitizeTags } from './tags.ts'
import { isRecord, readField } from './unknown.ts'

export interface AnchorInfo {
  note: string
  assetIds: string[]
}

export function vectorNamespace(kbId: string): string {
  return `kb:${kbId}`
}

export function vectorItemId(kbId: string, chunkId: string): string {
  return `kb:${kbId}:${chunkId}`
}

export function fulltextNamespace(kbId: string): string {
  return `kb-ft:${kbId}`
}

export function hasNativeFulltextSupport(vector: KbVectorStore | undefined): boolean {
  if (vector === undefined) return false
  if (vector.supportsNativeFulltext === false) return false
  return typeof vector.upsertFulltext === 'function' && typeof vector.searchFulltext === 'function'
}

export function hasNativeVectorStats(vector: KbVectorStore | undefined): boolean {
  if (vector === undefined) return false
  if (vector.supportsNativeStats === false) return false
  return typeof vector.stats === 'function'
}

export function hasStructuredFilterSupport(vector: KbVectorStore | undefined): boolean {
  if (vector === undefined) return false
  if (vector.supportsStructuredFilter === true) return true
  if (vector.supportsStructuredFilter === false) return false
  return hasNativeFulltextSupport(vector) || hasNativeVectorStats(vector)
}

/** Parse `meta_json` as an object, tolerating malformed legacy rows. */
export function parseMetaJson(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function metaObject(raw: string): Record<string, unknown> {
  return parseMetaJson(raw)
}

export function metaTags(raw: string): string[] {
  return sanitizeTags(metaObject(raw)['tags'])
}

export function isVectorIndexed(doc: KbDocumentRow): boolean {
  return metaObject(doc.meta_json)['vectorIndexed'] === true
}

/** Inline image child assets belong to a host document and are never listable on their own. */
export function isInlineImageAsset(doc: KbDocumentRow): boolean {
  return doc.kind === 'image' && doc.parent_doc_id !== null && doc.parent_doc_id !== ''
}

export function isPreservedLegacyInlineChild(doc: KbDocumentRow): boolean {
  if (!isInlineImageAsset(doc)) return false
  if (doc.storage_id === '') return true
  const migrated = metaObject(doc.meta_json)['migratedFrom']
  return migrated !== undefined && migrated !== null && migrated !== ''
}

export function hasVisionContent(meta: Pick<KbVisionMeta, 'description' | 'ocrText'> | undefined): boolean {
  if (meta === undefined) return false
  return meta.description.trim() !== '' || (meta.ocrText ?? '').trim() !== ''
}

export function hasAudioContent(meta: Pick<KbAudioMeta, 'transcript'> | undefined): boolean {
  if (meta === undefined) return false
  return meta.transcript.trim() !== ''
}

export function isUntranscribedDirectMedia(doc: KbDocumentRow): boolean {
  if (doc.kind !== 'image' && doc.kind !== 'audio') return false
  const meta = metaObject(doc.meta_json)
  if (meta['directMultimodal'] !== true) return false
  if (doc.kind === 'image') return !hasVisionContent(readVisionMeta(meta))
  return !hasAudioContent(readAudioMeta(meta))
}

export function isMarkdownDocument(doc: Pick<KbDocumentRow, 'file_name' | 'mime'>): boolean {
  const name = doc.file_name.trim().toLowerCase()
  if (name.endsWith('.md') || name.endsWith('.markdown') || name.endsWith('.mdx')) return true
  const mime = (doc.mime.split(';')[0] ?? '').trim().toLowerCase()
  return mime === 'text/markdown' || mime === 'text/x-markdown' || mime === 'text/mdx'
}

export function anchorKeyOf(parentDocId: string, chunkIndex: number): string {
  return `${parentDocId}:${chunkIndex}`
}

export function commentStrippedForChunks(
  chunks: readonly Pick<KbChunkRow, 'id' | 'doc_id' | 'chunk_index' | 'content'>[],
  docsById: ReadonlyMap<string, KbDocumentRow>
): Map<string, string> {
  const grouped = new Map<string, Pick<KbChunkRow, 'id' | 'chunk_index' | 'content'>[]>()
  for (const chunk of chunks) {
    const list = grouped.get(chunk.doc_id)
    const record = { id: chunk.id, chunk_index: chunk.chunk_index, content: chunk.content }
    if (list === undefined) grouped.set(chunk.doc_id, [record])
    else list.push(record)
  }
  const out = new Map<string, string>()
  for (const [docId, list] of grouped) {
    const doc = docsById.get(docId)
    if (doc === undefined || !isMarkdownDocument(doc)) continue
    for (const [id, text] of commentStrippedChunkTexts(list)) out.set(id, text)
  }
  return out
}

export function commentStrippedForDoc(
  doc: Pick<KbDocumentRow, 'file_name' | 'mime'>,
  chunks: readonly Pick<KbChunkRow, 'id' | 'chunk_index' | 'content'>[]
): Map<string, string> {
  if (!isMarkdownDocument(doc)) return new Map()
  return commentStrippedChunkTexts(chunks)
}

export function anchorsForChunks(
  chunks: readonly Pick<KbChunkRow, 'id' | 'doc_id' | 'chunk_index' | 'content'>[],
  assetById: ReadonlyMap<string, KbDocumentRow>,
  indexContents?: ReadonlyMap<string, string>
): Map<string, AnchorInfo> {
  const stripped = indexContents ?? new Map<string, string>()
  const anchors = new Map<string, AnchorInfo>()
  for (const chunk of chunks) {
    const ids = new Set<string>()
    const content = stripped.get(chunk.id) ?? chunk.content
    for (const assetId of extractImagePlaceholders(content)) {
      const asset = assetById.get(assetId)
      if (asset === undefined) continue
      const parent = asset.parent_doc_id
      if (parent !== null && parent !== '' && parent !== chunk.doc_id) continue
      ids.add(assetId)
    }
    if (ids.size === 0) continue
    const assetIds = [...ids].sort((left, right) => left.localeCompare(right))
    const notes: string[] = []
    for (const assetId of assetIds) {
      const child = assetById.get(assetId)
      if (child === undefined) continue
      const note = visionAnchorNote(readVisionMeta(parseMetaJson(child.meta_json)))
      if (note !== '') notes.push(note)
    }
    anchors.set(anchorKeyOf(chunk.doc_id, chunk.chunk_index), { note: notes.join('\n'), assetIds })
  }
  return anchors
}

export function fusedChunkText(
  chunk: KbChunkRow,
  anchor: AnchorInfo | undefined,
  indexContent?: string
): string {
  const base = indexContent === undefined
    ? chunkIndexText(chunk.context_prefix, chunk.content)
    : chunkIndexTextFromContent(chunk.context_prefix, indexContent)
  if (anchor === undefined || anchor.note === '') return base
  return `${base}\n${anchor.note}`
}

export function docMatchesFilter(doc: KbDocumentRow, filter: KbDocFilter): boolean {
  if (filter.kind !== undefined && doc.kind !== filter.kind) return false
  if (filter.folder !== undefined && !folderMatches(normalizeFolderPath(doc.folder_path), filter.folder)) return false
  if (filter.tags !== undefined && filter.tags.length > 0) {
    const tags = metaTags(doc.meta_json)
    if (!filter.tags.every((tag) => tags.includes(tag))) return false
  }
  return true
}

/** Half-open validity interval: `effective_from <= as_of < effective_until`. */
export function isWithinValidity(
  effectiveFrom: string | null | undefined,
  effectiveUntil: string | null | undefined,
  asOf: string | null | undefined
): boolean {
  if (asOf === undefined || asOf === null || asOf === '') return true
  if (effectiveFrom !== undefined && effectiveFrom !== null && effectiveFrom !== '' && !(effectiveFrom <= asOf)) {
    return false
  }
  if (effectiveUntil !== undefined && effectiveUntil !== null && effectiveUntil !== '' && !(asOf < effectiveUntil)) {
    return false
  }
  return true
}

export function clipText(text: string, max: number): string {
  if (text.length <= max) return text
  return max > 1 ? `${text.slice(0, max - 1)}…` : text.slice(0, max)
}

export function redactAndClip(value: string, max: number): string {
  const redacted = redactSecrets(value.trim()).text.trim()
  return redacted.length > max ? redacted.slice(0, max) : redacted
}

export function validateTextLength(value: string, max: number, field: string): void {
  if (value.length > max) throw new InvalidArgumentError(`${field} exceeds ${max} characters`)
}

export function normalizeKbEmbeddingDim(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  const dim = Number(value)
  if (!Number.isInteger(dim) || dim < 1 || dim > MAX_KB_EMBEDDING_DIM) {
    throw new InvalidArgumentError(`embeddingDim must be an integer between 1 and ${MAX_KB_EMBEDDING_DIM}`)
  }
  return dim
}

export function detectVectorExact(value: unknown, depth = 0): boolean | null {
  if (depth > 3 || typeof value !== 'object' || value === null) return null
  const direct = readField(value, 'exact')
  if (typeof direct === 'boolean') return direct
  for (const key of ['config', 'options', 'metadata', 'meta', 'settings', 'backend', 'store']) {
    const nested: unknown = readField(value, key)
    if (typeof nested === 'object' && nested !== null) {
      const detected = detectVectorExact(nested, depth + 1)
      if (detected !== null) return detected
    }
  }
  return null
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

export function abortError(): Error {
  const error = new Error('operation aborted')
  error.name = 'AbortError'
  return error
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw abortError()
}
