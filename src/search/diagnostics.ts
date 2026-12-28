/**
 * Search-only pure diagnostics, hit sorting/remapping, filter normalization,
 * and multimodal query validation helpers.
 *
 * Layer: `search/` — depends ONLY on `../types.ts`, `../infra/*`,
 * `../runtime/*`, `../index/*`, and sibling `search/*`.
 */

import { probeCoverageNeed } from '../index/bm25.ts'
import {
  MAX_CROSS_KB_SEARCH,
  MAX_QUERY_MEDIA_BYTES,
  MAX_SNIPPET_CHARS,
  MIME_SETTING_PATTERN,
  SEARCH_K_MAX,
  SEARCH_K_MIN,
  SEARCH_MULTI_K_MAX
} from '../infra/constants.ts'
import { normalizeFolderPath } from '../infra/folder-path.ts'
import {
  clipText,
  hasAudioContent,
  hasVisionContent,
  isInlineImageAsset,
  metaObject,
  type AnchorInfo
} from '../infra/meta.ts'
import { readAudioMeta, readVisionMeta } from '../infra/multimodal.ts'
import { InvalidArgumentError } from '../infra/policy/acl.ts'
import { MAX_TAG_CHARS, MAX_TAGS } from '../infra/tags.ts'
import { isRecord } from '../infra/unknown.ts'
import { Eg2EmbedError } from '../runtime/embed-router.ts'
import type {
  KbDocFilter,
  KbDocKind,
  KbDocumentRow,
  KbEmbedMedia,
  KbSearchDiagnostics,
  KbSearchHit
} from '../types.ts'
import type { RerankedHit } from './rerank.ts'
import type { KbCandidateHit, KbRerankCandidate } from './types.ts'

function roundTimingMs(value: number): number {
  return Math.round(Math.max(0, value) * 1000) / 1000
}

function normalizeTagList(raw: unknown): string[] {
  if (raw === undefined || raw === null) return []
  const items = typeof raw === 'string'
    ? raw.split(/[,，]/u).map((part) => part.trim())
    : raw
  if (!Array.isArray(items)) throw new InvalidArgumentError('tags must be an array of strings')
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of items) {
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

export function normalizeSearchDocFilter(input: {
  folder?: string | undefined
  kind?: KbDocKind | undefined
  tags?: readonly string[] | string | undefined
}): KbDocFilter {
  const folder = normalizeFolderPath(input.folder)
  const rawKind: unknown = input.kind
  let kind: KbDocKind | undefined
  if (rawKind !== undefined && rawKind !== null && rawKind !== '') {
    if (rawKind === 'text' || rawKind === 'image' || rawKind === 'pdf' || rawKind === 'audio') {
      kind = rawKind
    } else {
      throw new InvalidArgumentError('kind must be one of text, image, pdf, audio')
    }
  }
  const tags = normalizeTagList(input.tags)
  return {
    ...(folder === '' ? {} : { folder }),
    ...(kind === undefined ? {} : { kind }),
    ...(tags.length === 0 ? {} : { tags })
  }
}

export function clampSearchK(value: unknown): number {
  const requested = Number(value ?? SEARCH_K_MIN)
  return Math.min(SEARCH_K_MAX, Math.max(SEARCH_K_MIN, Math.trunc(Number.isFinite(requested) ? requested : SEARCH_K_MIN)))
}

export function clampMultiSearchK(value: unknown): number {
  const requested = Number(value ?? SEARCH_K_MIN)
  return Math.min(SEARCH_MULTI_K_MAX, Math.max(SEARCH_K_MIN, Math.trunc(Number.isFinite(requested) ? requested : SEARCH_K_MIN)))
}

export function dedupeKbIds(kbIds: readonly string[]): string[] {
  const ids: string[] = []
  const seen = new Set<string>()
  for (const raw of kbIds) {
    if (typeof raw !== 'string') continue
    const id = raw.trim()
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
    if (ids.length >= MAX_CROSS_KB_SEARCH) break
  }
  return ids
}

export function compareCanonicalHits(left: KbSearchHit, right: KbSearchHit): number {
  return (
    right.rrfScore - left.rrfScore ||
    left.kbId.localeCompare(right.kbId) ||
    left.docId.localeCompare(right.docId) ||
    left.chunkIndex - right.chunkIndex ||
    left.chunkId.localeCompare(right.chunkId)
  )
}

export function remapRerankedHits(
  candidates: readonly KbCandidateHit[],
  reranked: readonly RerankedHit<KbRerankCandidate>[]
): KbSearchHit[] {
  const byChunkId = new Map<string, KbSearchHit>()
  for (const candidate of candidates) byChunkId.set(candidate.hit.chunkId, candidate.hit)
  const out: KbSearchHit[] = []
  for (const entry of reranked) {
    const base = byChunkId.get(entry.chunkId)
    if (base === undefined) continue
    out.push(entry.rerankScore === undefined ? base : { ...base, rerankScore: entry.rerankScore })
  }
  return out
}

export function orderFallbackMultiHits(
  candidates: readonly KbCandidateHit[],
  terms: readonly string[],
  k: number
): KbSearchHit[] {
  const need = probeCoverageNeed(terms.length)
  const gated = terms.length > 1
    ? candidates.filter((candidate) => {
        const hit = candidate.hit
        return (hit.bm25MatchedTerms ?? 0) >= need || hit.vectorRank !== null
      })
    : candidates
  const ordered = [...gated].sort((left, right) => {
    const lh = left.hit
    const rh = right.hit
    const leftDual = lh.bm25Rank !== null && lh.vectorRank !== null ? 1 : 0
    const rightDual = rh.bm25Rank !== null && rh.vectorRank !== null ? 1 : 0
    return (
      rh.rrfScore - lh.rrfScore ||
      rightDual - leftDual ||
      (rh.bm25MatchedTerms ?? 0) - (lh.bm25MatchedTerms ?? 0) ||
      lh.kbId.localeCompare(rh.kbId) ||
      lh.docId.localeCompare(rh.docId) ||
      lh.chunkIndex - rh.chunkIndex ||
      lh.chunkId.localeCompare(rh.chunkId)
    )
  })
  return ordered.slice(0, k).map((candidate) => candidate.hit)
}

export function chunkIdFromVectorId(kbId: string, vectorId: string): string | undefined {
  const prefix = `kb:${kbId}:`
  if (!vectorId.startsWith(prefix)) return undefined
  const chunkId = vectorId.slice(prefix.length)
  return chunkId === '' ? undefined : chunkId
}

export function hitSnippet(body: string, anchor: AnchorInfo | undefined): string {
  const note = anchor?.note ?? ''
  if (note === '') return clipText(body, MAX_SNIPPET_CHARS)
  const cappedNote = clipText(note, MAX_SNIPPET_CHARS)
  if (body === '' || cappedNote.length >= MAX_SNIPPET_CHARS) return cappedNote
  const room = MAX_SNIPPET_CHARS - cappedNote.length - 1
  if (room <= 1) return cappedNote
  return `${clipText(body, room)}\n${cappedNote}`
}

export function buildSearchDiagnostics(input: {
  startedAt: number
  indexLoadMs: number
  timings: { bm25Ms: number; embedMs: number; vectorMs: number; rerankMs: number }
  counts: { bm25: number; vector: number; fused: number }
  returned: number
  rerankDegraded?: boolean | undefined
  rerankReason?: string | undefined
}): KbSearchDiagnostics {
  const rerankDegraded = input.rerankDegraded === true
  const rerankReason = rerankDegraded ? (input.rerankReason ?? 'degraded') : undefined
  return {
    timings: {
      indexLoadMs: roundTimingMs(input.indexLoadMs),
      bm25Ms: roundTimingMs(input.timings.bm25Ms),
      embedMs: roundTimingMs(input.timings.embedMs),
      vectorMs: roundTimingMs(input.timings.vectorMs),
      rerankMs: roundTimingMs(input.timings.rerankMs),
      totalMs: roundTimingMs(performance.now() - input.startedAt)
    },
    candidates: {
      bm25: input.counts.bm25,
      vector: input.counts.vector,
      fused: input.counts.fused,
      returned: input.returned
    },
    ...(rerankDegraded ? { rerankDegraded: true } : {}),
    ...(rerankReason === undefined ? {} : { rerankReason })
  }
}

export function isNodeBOfflineError(error: unknown): boolean {
  return (
    error instanceof Eg2EmbedError &&
    (error.code === 'EG2_MULTIMODAL_NODE_OFFLINE' ||
      error.code === 'EG2_TIMEOUT' ||
      error.code === 'EG2_DISABLED')
  )
}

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
