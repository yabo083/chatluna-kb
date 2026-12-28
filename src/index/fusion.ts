/**
 * Active retrieval helpers: query guard, probe acceptance plan, cosine ordering,
 * and Reciprocal Rank Fusion (RRF). Shared by native persistent fulltext and
 * fallback in-memory BM25 paths.
 */

import { tokenize } from './tokenize.ts'

export const QUERY_MAX_CHARS = 512
export const QUERY_MAX_TERMS = 64
export const RRF_K = 60
export const PROBE_HIT_LIMIT = 8
export const PROBE_BACKGROUND_DF_RATIO = 0.35
export const PROBE_BACKGROUND_MIN_DOCS = 20
export const PROBE_MIN_SCORE = 0.05

/**
 * Minimum effective query terms a hit must match for `probe` to report `matched: true`.
 * A single shared term in a multi-term query is noise, not retrieval evidence.
 */
export function probeCoverageNeed(termCount: number): number {
  if (termCount <= 1) return 1
  if (termCount === 2) return 2
  return Math.ceil(termCount * 0.4)
}

export interface Bm25ProbePlan {
  /** Original guarded terms, before stopword/background filtering. */
  terms: readonly string[]
  /**
   * Non-stopword, non-background terms that actually drive scoring. Falls back to
   * `backgroundTerms` when every content term is a high-DF background term.
   */
  effectiveTerms: readonly string[]
  /** Non-stopword query terms whose corpus df/N exceeds the background ratio. */
  backgroundTerms: readonly string[]
  coverageNeed: number
  minScore: number
  lowSignal: boolean
  /** M === 2 rare single-term IDF exception is allowed. */
  strongSingle: boolean
  empty: boolean
}

/** Gate a probe hit on the plan's effective-term count and score thresholds. */
export function probeHitAccepted(
  plan: Bm25ProbePlan,
  hit: { matchedTerms: number; score: number; matchedRare?: boolean }
): boolean {
  if (plan.empty || plan.lowSignal) return false
  if (hit.score < plan.minScore) return false
  const m = plan.effectiveTerms.length
  if (m <= 0) return false
  if (m === 1) return hit.matchedTerms >= 1
  if (m === 2) {
    if (hit.matchedTerms >= 2) return true
    return plan.strongSingle && hit.matchedRare === true && hit.matchedTerms >= 1 && hit.score >= plan.minScore * 2
  }
  return hit.matchedTerms >= plan.coverageNeed && hit.score >= plan.minScore
}

export interface GuardedQuery {
  text: string
  terms: readonly string[]
}

export interface Bm25InputDocument {
  id: string
  docId: string
  text: string
}

export interface Bm25Hit {
  id: string
  docId: string
  score: number
  matchedTerms: number
}

export interface Bm25ProbeHit extends Bm25Hit {
  /** True when the hit matched at least one rare effective query term. */
  matchedRare: boolean
}

export interface Bm25Probe {
  matched: boolean
  score: number
  terms: readonly string[]
  matchedTerms: number
  hitCount: number
  reason?: 'empty_query' | 'low_signal_query'
}

export interface RrfFused {
  id: string
  rrf: number
  ranks: readonly (number | null)[]
}

export interface RrfRankingEntry {
  id: string
  /** Present for vector hits where lower cosine distance is closer; informational only. */
  score?: number
}

/** Enforce the 512-char / 64-term query guard and dedupe terms deterministically. */
export function guardQuery(query: unknown): GuardedQuery {
  if (typeof query !== 'string') return { text: '', terms: [] }
  const text = query.trim().slice(0, QUERY_MAX_CHARS)
  if (text === '') return { text: '', terms: [] }
  const seen = new Set<string>()
  const terms: string[] = []
  for (const term of tokenize(text)) {
    if (term === '' || seen.has(term)) continue
    seen.add(term)
    terms.push(term)
    if (terms.length >= QUERY_MAX_TERMS) break
  }
  return { text, terms }
}

/** Cosine ascending: lower `score = 1 - cos θ` is more similar. Stable on ties. */
export function orderCosineAscending<T extends { id: string; score: number }>(hits: readonly T[]): T[] {
  return hits
    .map((hit, index) => ({ hit, index }))
    .sort((left, right) => {
      if (left.hit.score !== right.hit.score) return left.hit.score - right.hit.score
      return left.index - right.index
    })
    .map(({ hit }) => hit)
}

/**
 * Reciprocal Rank Fusion over ordered id rankings. The first appearance order
 * breaks RRF ties deterministically.
 */
export function rrfFuse(
  rankings: readonly (readonly (string | RrfRankingEntry)[])[],
  k: number = RRF_K
): RrfFused[] {
  interface Accumulator {
    id: string
    rrf: number
    ranks: (number | null)[]
    firstSeen: number
  }
  const fused = new Map<string, Accumulator>()
  let seen = 0
  for (let listIndex = 0; listIndex < rankings.length; listIndex += 1) {
    const ranking = rankings[listIndex] ?? []
    const seenInList = new Set<string>()
    let rank = 0
    for (const item of ranking) {
      const id = typeof item === 'string' ? item : item.id
      if (seenInList.has(id)) continue
      seenInList.add(id)
      rank += 1
      let accumulator = fused.get(id)
      if (accumulator === undefined) {
        accumulator = { id, rrf: 0, ranks: new Array<number | null>(rankings.length).fill(null), firstSeen: seen }
        seen += 1
        fused.set(id, accumulator)
      }
      accumulator.rrf += 1 / (k + rank)
      accumulator.ranks[listIndex] = rank
    }
  }
  return [...fused.values()]
    .sort((left, right) => right.rrf - left.rrf || left.firstSeen - right.firstSeen)
    .map(({ id, rrf, ranks }) => ({ id, rrf, ranks }))
}

