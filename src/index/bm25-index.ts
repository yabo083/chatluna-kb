/**
 * Fallback in-memory inverted BM25 index (used only when the vector backend does
 * not expose native persistent fulltext).
 */

import { isStopTerm } from './stopwords.ts'
import { tokenize } from './tokenize.ts'
import {
  PROBE_BACKGROUND_DF_RATIO,
  PROBE_BACKGROUND_MIN_DOCS,
  PROBE_HIT_LIMIT,
  PROBE_MIN_SCORE,
  guardQuery,
  probeCoverageNeed,
  probeHitAccepted,
  type Bm25Hit,
  type Bm25InputDocument,
  type Bm25Probe,
  type Bm25ProbeHit,
  type Bm25ProbePlan
} from './fusion.ts'

const PROBE_RARE_DF_RATIO = 0.1
const PROBE_RARE_MIN_IDF = 2

export interface Bm25Options {
  k1?: number
  b?: number
}

/** Incremental inverted BM25 index for one knowledge base. */
export class Bm25Index {
  private readonly k1: number
  private readonly b: number
  private readonly slotById = new Map<string, number>()
  private readonly slotIds: string[] = []
  private readonly slotDocIds: string[] = []
  private readonly slotLengths: number[] = []
  private readonly slotTerms: string[][] = []
  private readonly freeSlots: number[] = []
  private readonly postings = new Map<string, Map<number, number>>()
  private totalLength = 0

  constructor(options: Bm25Options = {}) {
    this.k1 = options.k1 ?? 1.2
    this.b = options.b ?? 0.75
  }

  get size(): number {
    return this.slotById.size
  }

  /** Number of distinct terms currently indexed (posting list keys). */
  get termCount(): number {
    return this.postings.size
  }

  clear(): void {
    this.slotById.clear()
    this.slotIds.length = 0
    this.slotDocIds.length = 0
    this.slotLengths.length = 0
    this.slotTerms.length = 0
    this.freeSlots.length = 0
    this.postings.clear()
    this.totalLength = 0
  }

  has(id: string): boolean {
    return this.slotById.has(id)
  }

  add(document: Bm25InputDocument): void {
    if (this.slotById.has(document.id)) this.remove(document.id)
    const tokens = tokenize(document.text)
    const terms = new Map<string, number>()
    for (const token of tokens) {
      if (token === '') continue
      terms.set(token, (terms.get(token) ?? 0) + 1)
    }
    const length = tokens.length
    const slot = this.freeSlots.pop() ?? this.slotIds.length
    this.slotIds[slot] = document.id
    this.slotDocIds[slot] = document.docId
    this.slotLengths[slot] = length
    const slotTerms: string[] = []
    this.slotTerms[slot] = slotTerms
    this.slotById.set(document.id, slot)
    this.totalLength += length
    for (const [term, tf] of terms) {
      slotTerms.push(term)
      let posting = this.postings.get(term)
      if (posting === undefined) {
        posting = new Map()
        this.postings.set(term, posting)
      }
      posting.set(slot, tf)
    }
  }

  addMany(documents: readonly Bm25InputDocument[]): void {
    for (const document of documents) this.add(document)
  }

  remove(id: string): boolean {
    const slot = this.slotById.get(id)
    if (slot === undefined) return false
    this.slotById.delete(id)
    this.totalLength -= this.slotLengths[slot] ?? 0
    for (const term of this.slotTerms[slot] ?? []) {
      const posting = this.postings.get(term)
      if (posting !== undefined) {
        posting.delete(slot)
        if (posting.size === 0) this.postings.delete(term)
      }
    }
    this.slotIds[slot] = ''
    this.slotDocIds[slot] = ''
    this.slotLengths[slot] = 0
    this.slotTerms[slot] = []
    this.freeSlots.push(slot)
    return true
  }

  private idf(term: string): number {
    const df = this.postings.get(term)?.size ?? 0
    if (df === 0) return 0
    const n = this.slotById.size
    return Math.log(1 + (n - df + 0.5) / (df + 0.5))
  }

  search(query: unknown, limit = 10): Bm25Hit[] {
    const max = Math.max(1, Math.trunc(Number(limit) || 10))
    return this.scoreTerms(guardQuery(query).terms).slice(0, max)
  }

  /** All positive-score hits for `terms`, sorted by score desc then id. */
  private scoreTerms(terms: readonly string[]): Bm25Hit[] {
    if (terms.length === 0 || this.slotById.size === 0) return []
    const avgdl = this.totalLength / this.slotById.size || 1
    const scores = new Map<number, { score: number; matched: number }>()
    for (const term of terms) {
      const posting = this.postings.get(term)
      if (posting === undefined) continue
      const idf = this.idf(term)
      for (const [slot, tf] of posting) {
        const length = this.slotLengths[slot]
        if (length === undefined) continue
        const norm = this.k1 * (1 - this.b + (this.b * length) / avgdl)
        const score = idf * ((tf * (this.k1 + 1)) / (tf + norm))
        const current = scores.get(slot)
        if (current === undefined) scores.set(slot, { score, matched: 1 })
        else {
          current.score += score
          current.matched += 1
        }
      }
    }
    const hits: Bm25Hit[] = []
    for (const [slot, value] of scores) {
      const id = this.slotIds[slot]
      if (id === undefined) continue
      hits.push({ id, docId: this.slotDocIds[slot] ?? '', score: value.score, matchedTerms: value.matched })
    }
    return hits
      .filter((hit) => hit.score > 0)
      .sort((left, right) => right.score - left.score || left.id.localeCompare(right.id))
  }

  planProbe(query: unknown): Bm25ProbePlan {
    const guarded = guardQuery(query)
    if (guarded.terms.length === 0) {
      return {
        terms: [],
        effectiveTerms: [],
        backgroundTerms: [],
        coverageNeed: probeCoverageNeed(0),
        minScore: PROBE_MIN_SCORE,
        lowSignal: false,
        strongSingle: false,
        empty: true
      }
    }
    const n = this.slotById.size
    const effectiveTerms: string[] = []
    const backgroundTerms: string[] = []
    for (const term of guarded.terms) {
      if (isStopTerm(term)) continue
      const df = this.postings.get(term)?.size ?? 0
      if (n >= PROBE_BACKGROUND_MIN_DOCS && df / n > PROBE_BACKGROUND_DF_RATIO) {
        backgroundTerms.push(term)
        continue
      }
      effectiveTerms.push(term)
    }
    if (effectiveTerms.length === 0 && backgroundTerms.length > 0) {
      // Every content term is corpus-wide background: keep probing them instead of
      // misreporting a content-bearing query as stopword-only low signal.
      effectiveTerms.push(...backgroundTerms)
    }
    const m = effectiveTerms.length
    const strongSingle = m === 2 && effectiveTerms.some((term) => this.isRareTerm(term, n))
    return {
      terms: guarded.terms,
      effectiveTerms,
      backgroundTerms,
      coverageNeed: probeCoverageNeed(m),
      minScore: PROBE_MIN_SCORE,
      lowSignal: m === 0,
      strongSingle,
      empty: false
    }
  }

  private isRareTerm(term: string, n: number): boolean {
    if (n <= 0) return false
    const df = this.postings.get(term)?.size ?? 0
    if (df === 0) return false
    if (df / n > PROBE_RARE_DF_RATIO) return false
    return this.idf(term) >= PROBE_RARE_MIN_IDF
  }

  probeSearch(
    query: unknown,
    limit = PROBE_HIT_LIMIT,
    accept?: (hit: Bm25Hit) => boolean
  ): { plan: Bm25ProbePlan; hits: Bm25ProbeHit[] } {
    const plan = this.planProbe(query)
    if (plan.empty || plan.lowSignal || this.slotById.size === 0) return { plan, hits: [] }
    const n = this.slotById.size
    const rareTerms = plan.effectiveTerms.filter((term) => this.isRareTerm(term, n))
    const max = Math.max(1, Math.trunc(Number(limit) || PROBE_HIT_LIMIT))
    const hits: Bm25ProbeHit[] = []
    for (const hit of this.scoreTerms(plan.effectiveTerms)) {
      if (hits.length >= max) break
      if (accept !== undefined && !accept(hit)) continue
      const slot = this.slotById.get(hit.id)
      let matchedRare = false
      if (slot !== undefined) {
        for (const term of rareTerms) {
          if (this.postings.get(term)?.has(slot) === true) {
            matchedRare = true
            break
          }
        }
      }
      const candidate: Bm25ProbeHit = { ...hit, matchedRare }
      if (probeHitAccepted(plan, candidate)) hits.push(candidate)
    }
    return { plan, hits }
  }

  probe(query: unknown): Bm25Probe {
    const { plan, hits } = this.probeSearch(query, PROBE_HIT_LIMIT)
    if (plan.empty) {
      return { matched: false, score: 0, terms: plan.terms, matchedTerms: 0, hitCount: 0, reason: 'empty_query' }
    }
    if (plan.lowSignal) {
      return { matched: false, score: 0, terms: plan.terms, matchedTerms: 0, hitCount: 0, reason: 'low_signal_query' }
    }
    const top = hits[0]
    if (top === undefined || top.score <= 0) {
      return { matched: false, score: 0, terms: plan.terms, matchedTerms: 0, hitCount: 0 }
    }
    return {
      matched: true,
      score: top.score,
      terms: plan.terms,
      matchedTerms: top.matchedTerms,
      hitCount: hits.length
    }
  }
}

export { tokenize }

