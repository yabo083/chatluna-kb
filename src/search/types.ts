/**
 * Search read-plane contracts and internal retrieval types.
 *
 * Layer: `search/` — depends ONLY on `../types.ts`, `../infra/*`,
 * `../runtime/*`, `../index/*`, and sibling `search/*`.
 */

import type { GuardedQuery } from '../index/bm25.ts'
import type { KbIndexCache } from '../index/types.ts'
import type {
  KbDocFilter,
  KbDocKind,
  KbEmbedMedia,
  KbSearchHit
} from '../types.ts'
import type { RerankConfig } from './rerank.ts'

export type KbServiceRerankConfig = RerankConfig

export interface KbSearchInput {
  kbId: string
  query?: string | undefined
  queryImage?: KbEmbedMedia | undefined
  queryAudio?: KbEmbedMedia | undefined
  k?: number | undefined
  asOfDate?: string | null | undefined
  mode?: 'hybrid' | 'keyword' | undefined
  rerank?: boolean | undefined
  folder?: string | undefined
  kind?: KbDocKind | undefined
  tags?: readonly string[] | string | undefined
}

export interface KbMultiSearchInput {
  query?: string | undefined
  queryImage?: KbEmbedMedia | undefined
  queryAudio?: KbEmbedMedia | undefined
  k?: number | undefined
  asOfDate?: string | null | undefined
  mode?: 'hybrid' | 'keyword' | undefined
  rerank?: boolean | undefined
  folder?: string | undefined
  kind?: KbDocKind | undefined
  tags?: readonly string[] | string | undefined
}

export interface KbProbeOptions {
  asOfDate?: string | null | undefined
  folder?: string | undefined
  kind?: KbDocKind | undefined
  tags?: readonly string[] | string | undefined
}

export interface KbCandidateHit {
  hit: KbSearchHit
  /** Long chunk text clipped for reranking; never exposed in public hits. */
  rerankText: string
  /** Pure direct visual candidate excluded from text reranking and guarded by threshold/slots. */
  pureVisual: boolean
}

export interface KbRerankCandidate extends KbSearchHit {
  content: string
}

export interface KbRetrievalRequest {
  kbId: string
  cache: KbIndexCache | undefined
  guarded: GuardedQuery
  asOf: string | undefined
  filter: KbDocFilter
  mode: 'hybrid' | 'keyword'
  candidateLimit: number
  poolLimit: number
  queryEmbedding?: readonly number[] | undefined
  embedFailed?: boolean | undefined
}

export interface KbRetrievalTimings {
  bm25Ms: number
  embedMs: number
  vectorMs: number
}

export interface KbRetrievalCounts {
  bm25: number
  vector: number
  fused: number
}

export interface KbRetrievalResult {
  candidates: KbCandidateHit[]
  degraded: boolean
  timings: KbRetrievalTimings
  counts: KbRetrievalCounts
}

export interface KbRetrievalOutcome {
  kbId: string
  mode: 'hybrid' | 'keyword'
  candidates: KbCandidateHit[]
  degraded: boolean
  timings: KbRetrievalTimings
  counts: KbRetrievalCounts
}

export interface KbSingleSearchOutcome {
  hits: KbSearchHit[]
  mode: 'hybrid' | 'keyword'
  degraded: boolean
  rerankDegraded?: boolean
  rerankReason?: string
  timings: KbRetrievalTimings & { rerankMs: number }
  counts: KbRetrievalCounts
}

export interface KbEmbedGroup {
  model: string
  representativeKbId: string
  kbIds: string[]
  embedding: readonly number[] | undefined
  failed: boolean
}
