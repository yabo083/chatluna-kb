/**
 * Read-only retrieval engine: lexical probe, single/multi-KB hybrid &
 * multimodal search, rerank integration, visual slot guarding, and deferred
 * orphan vector GC.
 *
 * Layer: `search/` — depends ONLY on `../types.ts`, `../infra/*`,
 * `../runtime/*`, `../index/*`, and sibling `search/*` (ZERO `document/` or
 * `media/` imports).
 */

import type { VectorHit } from '@chatluna/vector'
import {
  guardQuery,
  orderCosineAscending,
  PROBE_HIT_LIMIT,
  PROBE_MIN_SCORE,
  probeCoverageNeed,
  probeHitAccepted,
  rrfFuse,
  type Bm25Hit,
  type GuardedQuery
} from '../index/bm25.ts'
import type { KbBm25CacheManager } from '../index/bm25-cache.ts'
import type { KbIndexCoordinator } from '../index/coordinator.ts'
import type { KbFulltextManager } from '../index/fulltext.ts'
import { filterStopTerms } from '../index/stopwords.ts'
import { tokenize } from '../index/tokenize.ts'
import type { KbIndexCache } from '../index/types.ts'
import { buildStructuredVectorFilter, fulltextNamespace } from '../index/vector-filter.ts'
import { vectorNamespace } from '../index/vector-sync.ts'
import { stripImagePlaceholders } from '../infra/chunker.ts'
import {
  MULTI_PER_KB_LIMIT_MAX,
  MULTIMODAL_QUERY_OFFLINE_MESSAGE,
  MULTIMODAL_QUERY_UNSUPPORTED_MESSAGE,
  MULTIMODAL_QUERY_VISION_FAILED_MESSAGE,
  SEARCH_CANDIDATE_CAP,
  SEARCH_CANDIDATE_MULTIPLIER,
  SEARCH_MIN_CANDIDATES,
  VECTOR_SEARCH_OVERFETCH,
  VECTOR_SEARCH_TOPK_MAX
} from '../infra/constants.ts'
import {
  anchorKeyOf,
  anchorsForChunks,
  clipText,
  commentStrippedForChunks,
  docMatchesFilter,
  fusedChunkText,
  isInlineImageAsset,
  isUntranscribedDirectMedia,
  isWithinValidity,
  type AnchorInfo
} from '../infra/meta.ts'
import { parseVisionOutputText, VISION_PROMPT } from '../infra/multimodal.ts'
import { InvalidArgumentError } from '../infra/policy/acl.ts'
import { redactSecrets } from '../infra/redact.ts'
import { isRecord } from '../infra/unknown.ts'
import { assetUrl } from '../runtime/catalog.ts'
import type { KbRuntime } from '../runtime/kb-runtime.ts'
import { ensureSettingsLoaded } from '../runtime/settings.ts'
import type {
  KbChunkRow,
  KbDocFilter,
  KbDocumentRow,
  KbEmbedInput,
  KbEmbedMedia,
  KbHitMatchSource,
  KbMultimodalQueryCode,
  KbMultiSearchResult,
  KbProbeMultiResult,
  KbProbeMultiResultItem,
  KbProbeResult,
  KbSearchDegradeReason,
  KbSearchDiagnostics,
  KbSearchHit,
  KbSearchResult
} from '../types.ts'
import {
  buildSearchDiagnostics,
  chunkIdFromVectorId,
  clampMultiSearchK,
  clampSearchK,
  compareCanonicalHits,
  dedupeKbIds,
  hitSnippet,
  isNodeBOfflineError,
  isPureMultimodalDoc,
  normalizeSearchDocFilter as normalizeDocFilter,
  orderFallbackMultiHits,
  remapRerankedHits,
  validateQueryMedia
} from './diagnostics.ts'
import { KbOrphanVectorGc } from './orphan-gc.ts'
import type { Reranker } from './rerank.ts'
import type {
  KbCandidateHit,
  KbEmbedGroup,
  KbMultiSearchInput,
  KbProbeOptions,
  KbRerankCandidate,
  KbRetrievalOutcome,
  KbRetrievalRequest,
  KbRetrievalResult,
  KbSearchInput,
  KbServiceRerankConfig,
  KbSingleSearchOutcome
} from './types.ts'

export class KbSearchEngine {
  private readonly rt: KbRuntime
  private readonly index: KbIndexCoordinator
  private readonly reranker: Reranker<KbRerankCandidate>
  private readonly rerankConfig: KbServiceRerankConfig
  private readonly orphanGc: KbOrphanVectorGc

  constructor(
    rt: KbRuntime,
    index: KbIndexCoordinator,
    reranker: Reranker<KbRerankCandidate>,
    rerankConfig: KbServiceRerankConfig
  ) {
    this.rt = rt
    this.index = index
    this.reranker = reranker
    this.rerankConfig = rerankConfig
    this.orphanGc = new KbOrphanVectorGc(rt, index)
  }

  private get store() { return this.rt.store }
  private get vector() { return this.rt.vector }
  private get bm25Cache(): KbBm25CacheManager { return this.index.bm25 }
  private get fulltext(): KbFulltextManager { return this.index.fulltext }
  private get eg2Router() { return this.rt.eg2Router }
  private get visionFn() { return this.rt.visionFn }
  private get listenFn() { return this.rt.listenFn }
  private isDisposed(): boolean { return this.rt.isDisposed }
  private ensureSettingsLoaded(): Promise<void> { return ensureSettingsLoaded(this.rt) }
  private getSettings() { return this.rt.settings }
  private effectiveKbs() { return this.rt.effectiveKbs() }
  private findKb(kbId: string) { return this.rt.effectiveKb(kbId) }
  private defaultKbEmbeddingModel(): string { return this.rt.defaultKbEmbeddingModel() }
  private canEmbedTextForKb(kbId: string): boolean { return this.rt.canEmbedTextForKb(kbId) }
  private embedTexts(
    texts: readonly string[],
    kbId: string,
    options?: { role?: 'document' | 'query'; title?: string }
  ): Promise<number[][]> {
    return this.rt.embedTexts(texts, kbId, options)
  }
  private assetUrl(kbId: string, assetId: string): string { return assetUrl(kbId, assetId) }
  private warn(message: string): void { this.rt.warn(message) }

  onKbDeleted(kbId: string): void {
    this.orphanGc.onKbDeleted(kbId)
  }

  dispose(): void {
    this.orphanGc.dispose()
  }

  async ensureKbIndex(kbId: string, options?: { forWarmup?: boolean }): Promise<KbIndexCache> {
    return this.bm25Cache.ensureKbIndex(kbId, options)
  }

  scheduleWarmKbIndex(kbId: string): void {
    this.bm25Cache.scheduleWarmKbIndex(kbId)
  }

  private normalizeAsOf(asOfDate: string | null | undefined): string | undefined {
    if (asOfDate === undefined || asOfDate === null || asOfDate === '') return undefined
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(asOfDate)) {
      throw new InvalidArgumentError('as_of_date must be YYYY-MM-DD')
    }
    return asOfDate
  }

  private async probeNativeFulltext(
    kbId: string,
    guarded: GuardedQuery,
    nonStopTerms: readonly string[],
    filter: KbDocFilter,
    asOf: string | undefined
  ): Promise<KbProbeResult> {
    if (!this.fulltext.isReady(kbId)) {
      this.fulltext.scheduleSeed(kbId)
      return {
        matched: false,
        score: 0,
        terms: guarded.terms,
        matchedTerms: 0,
        hitCount: 0,
        state: 'warming'
      }
    }
    const vector = this.vector
    if (vector === undefined || typeof vector.searchFulltext !== 'function') {
      return {
        matched: false,
        score: 0,
        terms: guarded.terms,
        matchedTerms: 0,
        hitCount: 0,
        state: 'ready'
      }
    }
    const structuredFilter = buildStructuredVectorFilter(filter, asOf)
    let rawHits: readonly { id: string; score: number }[]
    try {
      rawHits = await vector.searchFulltext(fulltextNamespace(kbId), guarded.text, {
        queryTokens: nonStopTerms,
        topK: PROBE_HIT_LIMIT * 2,
        ...(structuredFilter === undefined ? {} : { filter: structuredFilter }),
        includePayload: false
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.warn(`native fulltext probe failed for ${kbId}: ${message}`)
      return {
        matched: false,
        score: 0,
        terms: guarded.terms,
        matchedTerms: 0,
        hitCount: 0,
        state: 'ready'
      }
    }
    if (rawHits.length === 0) {
      return {
        matched: false,
        score: 0,
        terms: guarded.terms,
        matchedTerms: 0,
        hitCount: 0,
        state: 'ready'
      }
    }
    const orderedIds: string[] = []
    const scoreByChunkId = new Map<string, number>()
    for (const hit of rawHits) {
      const chunkId = chunkIdFromVectorId(kbId, hit.id)
      if (chunkId === undefined || scoreByChunkId.has(chunkId)) continue
      scoreByChunkId.set(chunkId, hit.score)
      orderedIds.push(chunkId)
    }
    const chunks = await this.store.getChunksByIds(orderedIds)
    const chunksById = new Map<string, KbChunkRow>()
    const docIds: string[] = []
    for (const chunk of chunks) {
      if (chunk.kb_id !== kbId) continue
      chunksById.set(chunk.id, chunk)
      docIds.push(chunk.doc_id)
    }
    const docs = await this.store.getDocumentsByIds(docIds)
    const docsById = new Map<string, KbDocumentRow>()
    for (const doc of docs) if (doc.kb_id === kbId) docsById.set(doc.id, doc)
    const assetById = await this.fulltext.loadAssetMapForDocs([...docsById.values()], [...chunksById.values()])
    const strippedByChunkId = commentStrippedForChunks([...chunksById.values()], docsById)
    const anchors = anchorsForChunks([...chunksById.values()], assetById, strippedByChunkId)

    const coverageNeed = probeCoverageNeed(nonStopTerms.length)
    const queryTermSet = new Set(nonStopTerms)
    let best: { score: number; matchedTerms: number } | undefined
    let hitCount = 0
    for (const chunkId of orderedIds) {
      const score = scoreByChunkId.get(chunkId) ?? 0
      if (score < PROBE_MIN_SCORE) continue
      const chunk = chunksById.get(chunkId)
      if (chunk === undefined) continue
      const doc = docsById.get(chunk.doc_id)
      if (doc === undefined) continue
      if (!docMatchesFilter(doc, filter)) continue
      if (!isWithinValidity(doc.effective_from, doc.effective_until, asOf)) continue
      const fusedText = fusedChunkText(
        chunk,
        anchors.get(anchorKeyOf(chunk.doc_id, chunk.chunk_index)),
        strippedByChunkId.get(chunk.id) ?? chunk.content
      )
      const chunkTokens = new Set(tokenize(fusedText))
      let matchedTerms = 0
      for (const term of queryTermSet) {
        if (chunkTokens.has(term)) matchedTerms += 1
      }
      const accepted =
        matchedTerms >= coverageNeed ||
        (nonStopTerms.length === 2 && matchedTerms >= 1 && score >= PROBE_MIN_SCORE * 10)
      if (!accepted) continue
      hitCount += 1
      if (best === undefined) best = { score, matchedTerms }
      if (hitCount >= PROBE_HIT_LIMIT) break
    }
    if (best === undefined) {
      return {
        matched: false,
        score: 0,
        terms: guarded.terms,
        matchedTerms: 0,
        hitCount: 0,
        state: 'ready'
      }
    }
    return {
      matched: true,
      score: best.score,
      terms: guarded.terms,
      matchedTerms: best.matchedTerms,
      hitCount,
      state: 'ready'
    }
  }

  async probe(kbId: string, query: string, options: KbProbeOptions = {}): Promise<KbProbeResult> {
    const guarded = guardQuery(query)
    if (guarded.terms.length === 0) {
      return {
        matched: false,
        score: 0,
        terms: [],
        matchedTerms: 0,
        hitCount: 0,
        state: 'ready',
        reason: 'empty_query'
      }
    }
    const asOf = this.normalizeAsOf(options.asOfDate)
    const filter = normalizeDocFilter(options)
    const nonStopTerms = filterStopTerms(guarded.terms)
    if (nonStopTerms.length === 0) {
      return {
        matched: false,
        score: 0,
        terms: guarded.terms,
        matchedTerms: 0,
        hitCount: 0,
        state: 'ready',
        reason: 'low_signal_query'
      }
    }
    if (this.fulltext.usesNativeFulltext()) {
      return this.probeNativeFulltext(kbId, guarded, nonStopTerms, filter, asOf)
    }
    const cache = this.bm25Cache.touch(kbId)
    if (cache === undefined) {
      // Cold probe never waits for a full-corpus scan or vector/embed I/O; warm in background.
      this.scheduleWarmKbIndex(kbId)
      return {
        matched: false,
        score: 0,
        terms: guarded.terms,
        matchedTerms: 0,
        hitCount: 0,
        state: 'warming'
      }
    }
    const acceptProbeHit = (hit: Bm25Hit): boolean => {
      const chunk = cache.chunks.get(hit.id)
      if (chunk === undefined) return false
      const doc = cache.docs.get(chunk.doc_id)
      if (doc === undefined) return false
      if (!docMatchesFilter(doc, filter)) return false
      return isWithinValidity(doc.effective_from, doc.effective_until, asOf)
    }
    const { plan, hits } = cache.index.probeSearch(guarded.text, PROBE_HIT_LIMIT, acceptProbeHit)
    if (plan.lowSignal) {
      return {
        matched: false,
        score: 0,
        terms: plan.terms,
        matchedTerms: 0,
        hitCount: 0,
        state: 'ready',
        reason: 'low_signal_query'
      }
    }
    let best: { score: number; matchedTerms: number } | undefined
    let hitCount = 0
    for (const hit of hits) {
      if (!probeHitAccepted(plan, hit)) continue
      const chunk = cache.chunks.get(hit.id)
      if (chunk === undefined) continue
      const doc = cache.docs.get(chunk.doc_id)
      if (doc === undefined) continue
      if (!docMatchesFilter(doc, filter)) continue
      if (!isWithinValidity(doc.effective_from, doc.effective_until, asOf)) continue
      hitCount += 1
      if (best === undefined) best = { score: hit.score, matchedTerms: hit.matchedTerms }
    }
    if (best === undefined) {
      return {
        matched: false,
        score: 0,
        terms: plan.terms,
        matchedTerms: 0,
        hitCount: 0,
        state: 'ready'
      }
    }
    return {
      matched: true,
      score: best.score,
      terms: plan.terms,
      matchedTerms: best.matchedTerms,
      hitCount,
      state: 'ready'
    }
  }

  /** Cross-KB probe over at most eight de-duplicated KBs; never blocks on cold indexes. */
  async probeMulti(kbIds: readonly string[], query: string, options: KbProbeOptions = {}): Promise<KbProbeMultiResult> {
    const ids = dedupeKbIds(kbIds)
    const guarded = guardQuery(query)
    if (guarded.terms.length === 0) {
      return {
        query: '',
        terms: [],
        matched: false,
        matched_kb_ids: [],
        results: ids.map((kbId): KbProbeMultiResultItem => ({
          kbId,
          state: 'ready',
          matched: false,
          score: 0,
          matchedTerms: 0,
          hitCount: 0,
          reason: 'empty_query'
        })),
        warming_kb_ids: [],
        state: 'ready'
      }
    }
    const probed = await Promise.all(
      ids.map(async (kbId) => ({ kbId, result: await this.probe(kbId, query, options) }))
    )
    const results: KbProbeMultiResultItem[] = probed.map(({ kbId, result }): KbProbeMultiResultItem => ({
      kbId,
      state: result.state,
      matched: result.matched,
      score: result.score,
      matchedTerms: result.matchedTerms,
      hitCount: result.hitCount,
      ...(result.reason === undefined ? {} : { reason: result.reason })
    }))
    const matchedKbIds: string[] = []
    const warmingKbIds: string[] = []
    let best: { kbId: string; score: number; matchedTerms: number; hitCount: number } | undefined
    for (const item of results) {
      if (item.state === 'warming') warmingKbIds.push(item.kbId)
      if (!item.matched) continue
      matchedKbIds.push(item.kbId)
      if (best === undefined || item.score > best.score) {
        best = { kbId: item.kbId, score: item.score, matchedTerms: item.matchedTerms, hitCount: item.hitCount }
      }
    }
    const terms = probed[0]?.result.terms ?? guarded.terms
    return {
      query: guarded.text,
      terms,
      matched: matchedKbIds.length > 0,
      matched_kb_ids: matchedKbIds,
      ...(best === undefined ? {} : { best }),
      results,
      warming_kb_ids: warmingKbIds,
      state: warmingKbIds.length > 0 ? 'warming' : 'ready'
    }
  }

  private effectiveEmbeddingModel(kbId: string): string {
    const kbModel = this.findKb(kbId)?.embeddingModel?.trim()
    return kbModel !== undefined && kbModel !== '' ? kbModel : this.defaultKbEmbeddingModel()
  }

  private async retrieveKbCandidates(request: KbRetrievalRequest): Promise<KbRetrievalResult> {
    const candidateLimit = Math.max(1, Math.trunc(request.candidateLimit))
    const poolLimit = Math.max(0, Math.trunc(request.poolLimit))
    const { cache, guarded, asOf, filter, kbId } = request
    const nativeFulltext = cache === undefined && this.fulltext.usesNativeFulltext()

    let degraded = false
    const bm25StartedAt = performance.now()
    let bm25Ids: string[] = []
    const bm25Info = new Map<string, { rank: number; score: number; matchedTerms: number }>()
    if (nativeFulltext) {
      const vector = this.vector
      if (vector !== undefined && typeof vector.searchFulltext === 'function' && guarded.terms.length > 0) {
        const structuredFilter = buildStructuredVectorFilter(filter, asOf)
        try {
          const ftHits = await vector.searchFulltext(fulltextNamespace(kbId), guarded.text, {
            queryTokens: guarded.terms,
            topK: candidateLimit * 2,
            ...(structuredFilter === undefined ? {} : { filter: structuredFilter }),
            includePayload: false
          })
          const seenFt = new Set<string>()
          for (const hit of ftHits) {
            const chunkId = chunkIdFromVectorId(kbId, hit.id)
            if (chunkId === undefined || seenFt.has(chunkId)) continue
            seenFt.add(chunkId)
            bm25Ids.push(chunkId)
            bm25Info.set(chunkId, { rank: bm25Ids.length, score: hit.score, matchedTerms: 0 })
            if (bm25Ids.length >= candidateLimit) break
          }
        } catch (error) {
          degraded = true
          const message = error instanceof Error ? error.message : String(error)
          this.warn(`native fulltext search degraded for ${kbId}: ${message}`)
        }
      }
    } else if (cache !== undefined) {
      const bm25Hits = cache.index.search(guarded.text, candidateLimit * 2)
      const bm25Candidates = bm25Hits.filter((hit) => {
        const chunk = cache.chunks.get(hit.id)
        if (chunk === undefined) return false
        const doc = cache.docs.get(chunk.doc_id)
        if (doc === undefined) return false
        return docMatchesFilter(doc, filter) && isWithinValidity(doc.effective_from, doc.effective_until, asOf)
      })
      bm25Ids = bm25Candidates.slice(0, candidateLimit).map((hit) => hit.id)
      bm25Candidates.slice(0, candidateLimit).forEach((hit, index) => {
        bm25Info.set(hit.id, { rank: index + 1, score: hit.score, matchedTerms: hit.matchedTerms })
      })
    }
    const bm25Ms = performance.now() - bm25StartedAt

    let embedMs = 0
    let vectorMs = 0
    const vectorIds: string[] = []
    const vectorInfo = new Map<string, { rank: number; score: number; payloadMatchSource: unknown }>()
    if (request.mode !== 'keyword') {
      if (request.embedFailed === true || this.vector === undefined || !this.canEmbedTextForKb(kbId)) {
        degraded = true
      } else {
        try {
          let queryEmbedding = request.queryEmbedding
          if (queryEmbedding === undefined) {
            const embedStartedAt = performance.now()
            try {
              const embeddings = await this.embedTexts([guarded.text], kbId, { role: 'query' })
              queryEmbedding = embeddings[0]
              if (queryEmbedding === undefined) throw new Error('missing query embedding')
            } finally {
              embedMs += performance.now() - embedStartedAt
            }
          }
          const vectorStartedAt = performance.now()
          try {
            const resolvedFilter = await this.fulltext.buildVectorSearchFilter(kbId, cache, filter, asOf)
            if (!resolvedFilter.skip) {
              const filterActive = resolvedFilter.filter !== undefined
              const baseTopK = Math.min(VECTOR_SEARCH_TOPK_MAX, candidateLimit + VECTOR_SEARCH_OVERFETCH)
              const topK = filterActive
                ? Math.min(VECTOR_SEARCH_TOPK_MAX, Math.max(baseTopK, candidateLimit * 3))
                : baseTopK
              const rawHits: readonly VectorHit[] = await this.vector.search(
                vectorNamespace(kbId),
                queryEmbedding,
                { topK, ...(resolvedFilter.filter === undefined ? {} : { filter: resolvedFilter.filter }) }
              )
              const ordered = orderCosineAscending(rawHits)
              const seen = new Set<string>()
              for (const hit of ordered) {
                const chunkId = chunkIdFromVectorId(kbId, hit.id)
                if (chunkId === undefined || seen.has(chunkId)) continue
                if (cache !== undefined) {
                  const chunk = cache.chunks.get(chunkId)
                  if (chunk === undefined) {
                    this.noteOrphanVector(kbId, chunkId)
                    continue
                  }
                  const doc = cache.docs.get(chunk.doc_id)
                  if (doc === undefined) {
                    this.noteOrphanVector(kbId, chunkId)
                    continue
                  }
                  if (!docMatchesFilter(doc, filter)) continue
                  if (!isWithinValidity(doc.effective_from, doc.effective_until, asOf)) continue
                }
                seen.add(chunkId)
                vectorIds.push(chunkId)
                const payload = isRecord(hit.payload) ? hit.payload : undefined
                vectorInfo.set(chunkId, {
                  rank: vectorIds.length,
                  score: hit.score,
                  payloadMatchSource: payload === undefined ? undefined : payload['matchSource']
                })
                if (vectorIds.length >= candidateLimit) break
              }
            }
          } finally {
            vectorMs += performance.now() - vectorStartedAt
          }
        } catch (error) {
          degraded = true
          const message = error instanceof Error ? error.message : String(error)
          this.warn(`hybrid search degraded to BM25: ${message}`)
        }
      }
    }

    const fused = rrfFuse(request.mode === 'keyword' ? [bm25Ids] : [bm25Ids, vectorIds])

    // Resolve chunk/doc rows: use warm cache when present, otherwise hydrate only fused top-K by PK.
    let chunksMap: ReadonlyMap<string, KbChunkRow>
    let docsMap: ReadonlyMap<string, KbDocumentRow>
    let indexContentsMap: ReadonlyMap<string, string>
    let anchorsMap: ReadonlyMap<string, AnchorInfo>
    if (cache !== undefined) {
      chunksMap = cache.chunks
      docsMap = cache.docs
      indexContentsMap = cache.indexContents
      anchorsMap = cache.anchors
    } else {
      const fusedIds = fused.slice(0, Math.max(poolLimit * 2, candidateLimit)).map((entry) => entry.id)
      const fetchedChunks = await this.store.getChunksByIds(fusedIds)
      const localChunks = new Map<string, KbChunkRow>()
      const docIds: string[] = []
      for (const chunk of fetchedChunks) {
        if (chunk.kb_id !== kbId) continue
        localChunks.set(chunk.id, chunk)
        docIds.push(chunk.doc_id)
      }
      const fetchedDocs = await this.store.getDocumentsByIds(docIds)
      const localDocs = new Map<string, KbDocumentRow>()
      for (const doc of fetchedDocs) {
        if (doc.kb_id === kbId) localDocs.set(doc.id, doc)
      }
      for (const vecChunkId of vectorIds) {
        const chunk = localChunks.get(vecChunkId)
        if (chunk === undefined || !localDocs.has(chunk.doc_id)) {
          if (fusedIds.includes(vecChunkId)) this.noteOrphanVector(kbId, vecChunkId)
        }
      }
      const hydratedChunks = [...localChunks.values()]
      const assetById = await this.fulltext.loadAssetMapForDocs([...localDocs.values()], hydratedChunks)
      indexContentsMap = commentStrippedForChunks(hydratedChunks, localDocs)
      anchorsMap = anchorsForChunks(hydratedChunks, assetById, indexContentsMap)
      chunksMap = localChunks
      docsMap = localDocs
    }

    const queryTermSet = nativeFulltext && guarded.terms.length > 0 ? new Set(guarded.terms) : undefined
    const candidates: KbCandidateHit[] = []
    for (const entry of fused) {
      if (candidates.length >= poolLimit) break
      const chunk = chunksMap.get(entry.id)
      if (chunk === undefined) continue
      const doc = docsMap.get(chunk.doc_id)
      if (doc === undefined) continue
      if (!docMatchesFilter(doc, filter)) continue
      if (!isWithinValidity(doc.effective_from, doc.effective_until, asOf)) continue
      const bm25 = bm25Info.get(entry.id)
      const vec = vectorInfo.get(entry.id)
      const stripped = stripImagePlaceholders(
        indexContentsMap.get(chunk.id) ?? chunk.content
      ).trim()
      const anchor = anchorsMap.get(anchorKeyOf(doc.id, chunk.chunk_index))
      const note = anchor?.note ?? ''
      let fusedBody = stripped
      if (note !== '') fusedBody = stripped === '' ? note : `${stripped}\n${note}`
      let bm25MatchedTerms: number | null = bm25?.matchedTerms ?? null
      if (bm25 !== undefined && queryTermSet !== undefined) {
        const fullText = fusedChunkText(chunk, anchor, indexContentsMap.get(chunk.id) ?? chunk.content)
        const chunkTokens = new Set(tokenize(fullText))
        let count = 0
        for (const term of queryTermSet) {
          if (chunkTokens.has(term)) count += 1
        }
        bm25MatchedTerms = count
      }
      const standaloneAsset = (doc.kind === 'image' || doc.kind === 'audio') && !isInlineImageAsset(doc)
      const pureVisual = isPureMultimodalDoc(doc, vec?.payloadMatchSource)
      const needsTranscribe = isUntranscribedDirectMedia(doc) || pureVisual
      let matchSource: KbHitMatchSource | undefined
      if (vec !== undefined && vec.payloadMatchSource === 'multimodal_vector') matchSource = 'multimodal_vector'
      else if (bm25 !== undefined && vec !== undefined) matchSource = 'hybrid'
      else if (bm25 !== undefined) matchSource = 'lexical'
      else if (vec !== undefined) matchSource = 'vector'
      const hit: KbSearchHit = {
        chunkId: chunk.id,
        docId: doc.id,
        kbId: doc.kb_id,
        title: doc.title,
        docKind: doc.kind,
        ...(standaloneAsset ? { assetUrl: this.assetUrl(doc.kb_id, doc.id) } : {}),
        ...(anchor !== undefined && anchor.assetIds.length > 0 ? { assetIds: [...anchor.assetIds] } : {}),
        docDate: doc.doc_date,
        effectiveFrom: doc.effective_from,
        effectiveUntil: doc.effective_until,
        chunkIndex: chunk.chunk_index,
        sectionTitle: chunk.section_title,
        headingPath: chunk.heading_path,
        headingLevel: chunk.heading_level,
        pageNo: chunk.page_no,
        snippet: hitSnippet(stripped, anchor),
        bm25Score: bm25?.score ?? null,
        bm25Rank: bm25?.rank ?? null,
        bm25MatchedTerms,
        vectorScore: vec?.score ?? null,
        vectorRank: vec?.rank ?? null,
        rrfScore: entry.rrf,
        degraded,
        ...(matchSource === undefined ? {} : { matchSource }),
        ...(needsTranscribe ? { needsTranscribe: true } : {})
      }
      candidates.push({ hit, rerankText: clipText(fusedBody, this.rerankConfig.maxDocChars), pureVisual })
    }
    return {
      candidates,
      degraded,
      timings: { bm25Ms, embedMs, vectorMs },
      counts: { bm25: bm25Ids.length, vector: vectorIds.length, fused: fused.length }
    }
  }

  private noteOrphanVector(kbId: string, chunkId: string): void {
    this.orphanGc.note(kbId, chunkId)
  }

  private async embedQueryMedia(
    queryImage: KbEmbedMedia | undefined,
    queryAudio: KbEmbedMedia | undefined
  ): Promise<
    | { ok: true; vector: number[] }
    | { ok: false; offline: boolean; code: KbMultimodalQueryCode; message: string }
  > {
    try {
      let input: KbEmbedInput
      if (queryImage !== undefined) input = { image: queryImage }
      else if (queryAudio !== undefined) input = { audio: queryAudio }
      else {
        return {
          ok: false,
          offline: false,
          code: 'multimodal_query_unsupported',
          message: MULTIMODAL_QUERY_UNSUPPORTED_MESSAGE
        }
      }
      return { ok: true, vector: await this.eg2Router.embedMultimodal(input) }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (isNodeBOfflineError(error)) {
        return { ok: false, offline: true, code: 'multimodal_query_node_offline', message }
      }
      this.warn(`multimodal query embedding failed: ${message}`)
      return { ok: false, offline: false, code: 'multimodal_query_unsupported', message }
    }
  }

  private async transcribeQueryMedia(
    queryImage: KbEmbedMedia | undefined,
    queryAudio: KbEmbedMedia | undefined
  ): Promise<{ attempted: boolean; ok: boolean; text: string }> {
    const settings = this.getSettings()
    if (queryImage !== undefined) {
      if (this.visionFn === undefined) return { attempted: false, ok: false, text: '' }
      try {
        const output = await this.visionFn({
          bytes: queryImage.bytes,
          mimeType: queryImage.mime,
          fileName: 'query-image',
          model: settings.visionModel || '@vision',
          prompt: VISION_PROMPT
        })
        const parsed = parseVisionOutputText(typeof output.text === 'string' ? output.text : '')
        const combined = [parsed.description.trim(), (parsed.ocrText ?? '').trim()]
          .filter((part) => part !== '')
          .join('\n')
        const text = redactSecrets(combined).text.trim()
        return { attempted: true, ok: text !== '', text }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.warn(`query image transcription failed for offline multimodal fallback: ${message}`)
        return { attempted: true, ok: false, text: '' }
      }
    }
    if (queryAudio !== undefined) {
      if (this.listenFn === undefined) return { attempted: false, ok: false, text: '' }
      try {
        const output = await this.listenFn({
          bytes: queryAudio.bytes,
          mimeType: queryAudio.mime,
          fileName: 'query-audio',
          model: settings.listenModel || '@listen'
        })
        const text = redactSecrets(typeof output.text === 'string' ? output.text : '').text.trim()
        return { attempted: true, ok: text !== '', text }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.warn(`query audio transcription failed for offline multimodal fallback: ${message}`)
        return { attempted: true, ok: false, text: '' }
      }
    }
    return { attempted: false, ok: false, text: '' }
  }

  private splitGuardedVisuals(candidates: readonly KbCandidateHit[]): {
    textCandidates: KbCandidateHit[]
    visualHits: KbSearchHit[]
  } {
    const settings = this.getSettings()
    const textCandidates: KbCandidateHit[] = []
    const rawVisuals: KbSearchHit[] = []
    const maxDistance = settings.eg2MultimodalDistanceThreshold
    const directVisualsEnabled = settings.vectorEngineMode === 'eg2'
    for (const candidate of candidates) {
      if (candidate.pureVisual && !directVisualsEnabled) continue
      if (!candidate.pureVisual || candidate.hit.vectorRank === null) {
        textCandidates.push(candidate)
        continue
      }
      const score = candidate.hit.vectorScore
      if (score === null || score > maxDistance) continue
      rawVisuals.push(candidate.hit)
    }
    rawVisuals.sort(
      (left, right) =>
        (left.vectorScore ?? Number.POSITIVE_INFINITY) - (right.vectorScore ?? Number.POSITIVE_INFINITY) ||
        compareCanonicalHits(left, right)
    )
    const visualHits: KbSearchHit[] = []
    const seenDocs = new Set<string>()
    const seenChunks = new Set<string>()
    for (const hit of rawVisuals) {
      if (seenDocs.has(hit.docId) || seenChunks.has(hit.chunkId)) continue
      seenDocs.add(hit.docId)
      seenChunks.add(hit.chunkId)
      visualHits.push(hit)
      if (visualHits.length >= settings.eg2MultimodalMaxSlots) break
    }
    return { textCandidates, visualHits }
  }

  private mergeVisualHits(
    textHits: readonly KbSearchHit[],
    visualHits: readonly KbSearchHit[],
    k: number
  ): KbSearchHit[] {
    const out: KbSearchHit[] = []
    const seenDocs = new Set<string>()
    const seenChunks = new Set<string>()
    for (const hit of textHits) {
      if (out.length >= k) break
      if (seenChunks.has(hit.chunkId)) continue
      seenChunks.add(hit.chunkId)
      seenDocs.add(hit.docId)
      out.push(hit)
    }
    for (const hit of visualHits) {
      if (out.length >= k) break
      if (seenDocs.has(hit.docId) || seenChunks.has(hit.chunkId)) continue
      seenDocs.add(hit.docId)
      seenChunks.add(hit.chunkId)
      out.push(hit)
    }
    return out
  }

  private async executeSingleSearch(
    kbId: string,
    cache: KbIndexCache | undefined,
    guarded: GuardedQuery,
    options: {
      requestedMode: 'hybrid' | 'keyword'
      asOf: string | undefined
      filter: KbDocFilter
      k: number
      rerank: boolean | undefined
      queryEmbedding?: readonly number[] | undefined
      forceHybrid?: boolean | undefined
    }
  ): Promise<KbSingleSearchOutcome> {
    const settings = this.getSettings()
    const hasQueryEmbedding = options.queryEmbedding !== undefined
    const wantsHybrid = options.requestedMode === 'hybrid' || options.forceHybrid === true
    const hasVectors = wantsHybrid && (hasQueryEmbedding || (await this.fulltext.kbHasVectors(kbId, cache)))
    const mode: 'hybrid' | 'keyword' = hasVectors ? 'hybrid' : 'keyword'
    const visualReserve =
      settings.vectorEngineMode === 'eg2'
        ? settings.eg2MultimodalMaxSlots
        : 0
    const plan = this.reranker.plan(options.k, mode, options.rerank)
    const candidateLimit = Math.min(
      SEARCH_CANDIDATE_CAP,
      Math.max(options.k * SEARCH_CANDIDATE_MULTIPLIER, SEARCH_MIN_CANDIDATES, plan.enabled ? plan.matchCount : 0) +
        visualReserve
    )
    const poolLimit = Math.min(SEARCH_CANDIDATE_CAP, (plan.enabled ? plan.matchCount : options.k) + visualReserve)
    const retrieved = await this.retrieveKbCandidates({
      kbId,
      cache,
      guarded,
      asOf: options.asOf,
      filter: options.filter,
      mode,
      candidateLimit,
      poolLimit,
      ...(options.queryEmbedding === undefined ? {} : { queryEmbedding: options.queryEmbedding })
    })
    const split = this.splitGuardedVisuals(retrieved.candidates)
    let textHits = split.textCandidates.slice(0, options.k).map((candidate) => candidate.hit)
    let rerankMs = 0
    let rerankDegraded = plan.rerank_degraded === true
    let rerankReason = rerankDegraded ? (plan.rerank_reason ?? 'degraded') : undefined
    if (plan.enabled && guarded.text !== '' && split.textCandidates.length > 0) {
      const rerankInput: KbRerankCandidate[] = split.textCandidates.map((candidate) => ({
        ...candidate.hit,
        content: candidate.rerankText
      }))
      const rerankStartedAt = performance.now()
      const applied = await this.reranker.apply(guarded.text, rerankInput, options.k, plan)
      rerankMs = performance.now() - rerankStartedAt
      if (applied.meta.reranked) textHits = remapRerankedHits(split.textCandidates, applied.hits)
      if (applied.meta.rerank_degraded === true) {
        rerankDegraded = true
        rerankReason = applied.meta.rerank_reason ?? 'degraded'
      }
    }
    return {
      hits: this.mergeVisualHits(textHits, split.visualHits, options.k),
      mode,
      degraded: retrieved.degraded,
      ...(rerankDegraded ? { rerankDegraded: true } : {}),
      ...(rerankReason === undefined ? {} : { rerankReason }),
      timings: { ...retrieved.timings, rerankMs },
      counts: retrieved.counts
    }
  }

  private singleSearchDiagnostics(
    result: KbSingleSearchOutcome,
    params: { startedAt: number; indexLoadMs: number; extraEmbedMs?: number | undefined }
  ): KbSearchDiagnostics {
    return buildSearchDiagnostics({
      startedAt: params.startedAt,
      indexLoadMs: params.indexLoadMs,
      timings: {
        bm25Ms: result.timings.bm25Ms,
        embedMs: result.timings.embedMs + (params.extraEmbedMs ?? 0),
        vectorMs: result.timings.vectorMs,
        rerankMs: result.timings.rerankMs
      },
      counts: result.counts,
      returned: result.hits.length,
      ...(result.rerankDegraded === undefined ? {} : { rerankDegraded: result.rerankDegraded }),
      ...(result.rerankReason === undefined ? {} : { rerankReason: result.rerankReason })
    })
  }

  private async searchWithMedia(
    input: KbSearchInput,
    queryImage: KbEmbedMedia | undefined,
    queryAudio: KbEmbedMedia | undefined,
    startedAt: number
  ): Promise<KbSearchResult> {
    await this.ensureSettingsLoaded()
    const settings = this.getSettings()
    const kbId = input.kbId.trim()
    const requestedMode: 'hybrid' | 'keyword' = input.mode === 'keyword' ? 'keyword' : 'hybrid'
    const asOf = this.normalizeAsOf(input.asOfDate)
    const filter = normalizeDocFilter(input)
    const guarded = guardQuery(typeof input.query === 'string' ? input.query : '')
    const k = clampSearchK(input.k)
    if (settings.vectorEngineMode === 'framework') {
      const transcribed = await this.transcribeQueryMedia(queryImage, queryAudio)
      if (!transcribed.attempted) {
        return {
          kbId,
          query: guarded.text,
          terms: guarded.terms,
          mode: requestedMode,
          degraded: false,
          hits: [],
          multimodal: {
            mode: 'multimodal',
            code: 'multimodal_query_unsupported',
            message: MULTIMODAL_QUERY_UNSUPPORTED_MESSAGE
          }
        }
      }
      const fallbackGuarded = guardQuery(transcribed.text)
      if (!transcribed.ok || fallbackGuarded.terms.length === 0) {
        return {
          kbId,
          query: transcribed.text,
          terms: fallbackGuarded.terms,
          mode: requestedMode,
          degraded: false,
          hits: [],
          multimodal: {
            mode: 'text_fallback',
            code: 'multimodal_query_vision_failed',
            message: MULTIMODAL_QUERY_VISION_FAILED_MESSAGE
          }
        }
      }
      const indexLoadStartedAt = performance.now()
      let cache: KbIndexCache | undefined
      if (this.fulltext.usesNativeFulltext()) await this.fulltext.ensureReady(kbId)
      else cache = await this.ensureKbIndex(kbId)
      const indexLoadMs = performance.now() - indexLoadStartedAt
      const result = await this.executeSingleSearch(kbId, cache, fallbackGuarded, {
        requestedMode,
        asOf,
        filter,
        k,
        rerank: input.rerank
      })
      return {
        kbId,
        query: fallbackGuarded.text,
        terms: fallbackGuarded.terms,
        mode: result.mode,
        degraded: result.degraded,
        ...(result.degraded ? { reason: 'embed_unavailable' as const } : {}),
        hits: result.hits,
        multimodal: { mode: 'text_fallback' },
        diagnostics: this.singleSearchDiagnostics(result, { startedAt, indexLoadMs })
      }
    }
    const indexLoadStartedAt = performance.now()
    let cache: KbIndexCache | undefined
    if (this.fulltext.usesNativeFulltext()) await this.fulltext.ensureReady(kbId)
    else cache = await this.ensureKbIndex(kbId)
    const indexLoadMs = performance.now() - indexLoadStartedAt
    const mediaStartedAt = performance.now()
    const media = await this.embedQueryMedia(queryImage, queryAudio)
    const mediaEmbedMs = performance.now() - mediaStartedAt
    if (media.ok) {
      const result = await this.executeSingleSearch(kbId, cache, guarded, {
        requestedMode,
        asOf,
        filter,
        k,
        rerank: input.rerank,
        queryEmbedding: media.vector,
        forceHybrid: true
      })
      return {
        kbId,
        query: guarded.text,
        terms: guarded.terms,
        mode: result.mode,
        degraded: result.degraded,
        ...(result.degraded ? { reason: 'embed_unavailable' as const } : {}),
        hits: result.hits,
        multimodal: { mode: 'multimodal' },
        diagnostics: this.singleSearchDiagnostics(result, {
          startedAt,
          indexLoadMs,
          extraEmbedMs: mediaEmbedMs
        })
      }
    }
    if (!media.offline) {
      return {
        kbId,
        query: guarded.text,
        terms: guarded.terms,
        mode: requestedMode,
        degraded: false,
        hits: [],
        multimodal: {
          mode: 'multimodal',
          code: media.code,
          message: MULTIMODAL_QUERY_UNSUPPORTED_MESSAGE
        }
      }
    }
    if (!settings.eg2FallbackTranscribeOnOffline) {
      return {
        kbId,
        query: guarded.text,
        terms: guarded.terms,
        mode: requestedMode,
        degraded: false,
        hits: [],
        multimodal: {
          mode: 'multimodal',
          code: 'multimodal_query_node_offline',
          message: MULTIMODAL_QUERY_OFFLINE_MESSAGE
        }
      }
    }
    const transcribed = await this.transcribeQueryMedia(queryImage, queryAudio)
    if (!transcribed.attempted) {
      return {
        kbId,
        query: guarded.text,
        terms: guarded.terms,
        mode: requestedMode,
        degraded: false,
        hits: [],
        multimodal: {
          mode: 'multimodal',
          code: 'multimodal_query_node_offline',
          message: MULTIMODAL_QUERY_OFFLINE_MESSAGE
        }
      }
    }
    if (!transcribed.ok) {
      return {
        kbId,
        query: guarded.text,
        terms: guarded.terms,
        mode: requestedMode,
        degraded: false,
        hits: [],
        multimodal: {
          mode: 'text_fallback',
          code: 'multimodal_query_vision_failed',
          message: MULTIMODAL_QUERY_VISION_FAILED_MESSAGE
        }
      }
    }
    const fallbackGuarded = guardQuery(transcribed.text)
    if (fallbackGuarded.terms.length === 0) {
      return {
        kbId,
        query: transcribed.text,
        terms: [],
        mode: requestedMode,
        degraded: false,
        hits: [],
        multimodal: {
          mode: 'text_fallback',
          code: 'multimodal_query_vision_failed',
          message: MULTIMODAL_QUERY_VISION_FAILED_MESSAGE
        }
      }
    }
    const result = await this.executeSingleSearch(kbId, cache, fallbackGuarded, {
      requestedMode,
      asOf,
      filter,
      k,
      rerank: input.rerank
    })
    return {
      kbId,
      query: fallbackGuarded.text,
      terms: fallbackGuarded.terms,
      mode: result.mode,
      degraded: result.degraded,
      ...(result.degraded ? { reason: 'embed_unavailable' as const } : {}),
      hits: result.hits,
      multimodal: { mode: 'text_fallback' },
      diagnostics: this.singleSearchDiagnostics(result, {
        startedAt,
        indexLoadMs,
        extraEmbedMs: mediaEmbedMs
      })
    }
  }

  async search(input: KbSearchInput): Promise<KbSearchResult> {
    const startedAt = performance.now()
    const kbId = input.kbId.trim()
    const requestedMode: 'hybrid' | 'keyword' = input.mode === 'keyword' ? 'keyword' : 'hybrid'
    const asOf = this.normalizeAsOf(input.asOfDate)
    const filter = normalizeDocFilter(input)
    const queryImage = validateQueryMedia(input.queryImage, 'queryImage')
    const queryAudio = validateQueryMedia(input.queryAudio, 'queryAudio')
    if (queryImage !== undefined && queryAudio !== undefined) {
      throw new InvalidArgumentError('queryImage and queryAudio cannot be combined')
    }
    if (queryImage !== undefined || queryAudio !== undefined) {
      return this.searchWithMedia(input, queryImage, queryAudio, startedAt)
    }
    const guarded = guardQuery(typeof input.query === 'string' ? input.query : '')
    const k = clampSearchK(input.k)
    if (guarded.terms.length === 0) {
      return {
        kbId,
        query: '',
        terms: [],
        mode: requestedMode,
        degraded: false,
        reason: 'empty_query',
        hits: []
      }
    }
    const indexLoadStartedAt = performance.now()
    let cache: KbIndexCache | undefined
    if (this.fulltext.usesNativeFulltext()) await this.fulltext.ensureReady(kbId)
    else cache = await this.ensureKbIndex(kbId)
    const indexLoadMs = performance.now() - indexLoadStartedAt
    const result = await this.executeSingleSearch(kbId, cache, guarded, {
      requestedMode,
      asOf,
      filter,
      k,
      rerank: input.rerank
    })
    const diagnostics = this.singleSearchDiagnostics(result, { startedAt, indexLoadMs })
    if (result.degraded) {
      return {
        kbId,
        query: guarded.text,
        terms: guarded.terms,
        mode: result.mode,
        degraded: true,
        reason: 'embed_unavailable',
        hits: result.hits,
        diagnostics
      }
    }
    return {
      kbId,
      query: guarded.text,
      terms: guarded.terms,
      mode: result.mode,
      degraded: false,
      hits: result.hits,
      diagnostics
    }
  }

  private async searchMultiWithMedia(
    ids: readonly string[],
    input: KbMultiSearchInput,
    queryImage: KbEmbedMedia | undefined,
    queryAudio: KbEmbedMedia | undefined,
    startedAt: number
  ): Promise<KbMultiSearchResult> {
    await this.ensureSettingsLoaded()
    const settings = this.getSettings()
    const guarded = guardQuery(typeof input.query === 'string' ? input.query : '')
    const requestedMode: 'hybrid' | 'keyword' = input.mode === 'keyword' ? 'keyword' : 'hybrid'
    const unsupported = (): KbMultiSearchResult => ({
      kbId: '*',
      searched_kb_ids: [],
      query: guarded.text,
      terms: guarded.terms,
      mode: requestedMode,
      degraded: false,
      hits: [],
      multimodal: {
        mode: 'multimodal',
        code: 'multimodal_query_unsupported',
        message: MULTIMODAL_QUERY_UNSUPPORTED_MESSAGE
      }
    })
    const visionFailed = (text: string, terms: readonly string[]): KbMultiSearchResult => ({
      kbId: '*',
      searched_kb_ids: [],
      query: text,
      terms,
      mode: requestedMode,
      degraded: false,
      hits: [],
      multimodal: {
        mode: 'text_fallback',
        code: 'multimodal_query_vision_failed',
        message: MULTIMODAL_QUERY_VISION_FAILED_MESSAGE
      }
    })
    const offlineResult = (): KbMultiSearchResult => ({
      kbId: '*',
      searched_kb_ids: [],
      query: guarded.text,
      terms: guarded.terms,
      mode: requestedMode,
      degraded: false,
      hits: [],
      multimodal: {
        mode: 'multimodal',
        code: 'multimodal_query_node_offline',
        message: MULTIMODAL_QUERY_OFFLINE_MESSAGE
      }
    })
    if (settings.vectorEngineMode === 'framework') {
      const transcribed = await this.transcribeQueryMedia(queryImage, queryAudio)
      if (!transcribed.attempted) return unsupported()
      const fallbackGuarded = guardQuery(transcribed.text)
      if (!transcribed.ok || fallbackGuarded.terms.length === 0) {
        return visionFailed(transcribed.text, fallbackGuarded.terms)
      }
      const result = await this.runSearchMulti(ids, input, transcribed.text, undefined, { startedAt })
      return { ...result, multimodal: { mode: 'text_fallback' } }
    }
    const eligible = ids
    if (eligible.length === 0) return unsupported()
    const mediaStartedAt = performance.now()
    const outcome = await this.embedQueryMedia(queryImage, queryAudio)
    const mediaEmbedMs = performance.now() - mediaStartedAt
    if (outcome.ok) {
      const mediaEmbeddings = new Map<string, number[]>()
      for (const kbId of eligible) mediaEmbeddings.set(kbId, outcome.vector)
      const result = await this.runSearchMulti(eligible, input, guarded.text, mediaEmbeddings, {
        startedAt,
        extraEmbedMs: mediaEmbedMs
      })
      return { ...result, multimodal: { mode: 'multimodal' } }
    }
    if (!outcome.offline) return unsupported()
    if (!settings.eg2FallbackTranscribeOnOffline) return offlineResult()
    const transcribed = await this.transcribeQueryMedia(queryImage, queryAudio)
    if (!transcribed.attempted) return offlineResult()
    const fallbackGuarded = guardQuery(transcribed.text)
    if (!transcribed.ok || fallbackGuarded.terms.length === 0) {
      return visionFailed(transcribed.text, fallbackGuarded.terms)
    }
    const result = await this.runSearchMulti(eligible, input, transcribed.text, undefined, {
      startedAt,
      extraEmbedMs: mediaEmbedMs
    })
    return { ...result, multimodal: { mode: 'text_fallback' } }
  }

  private async runSearchMulti(
    ids: readonly string[],
    input: KbMultiSearchInput,
    queryText: string,
    mediaEmbeddings: Map<string, number[]> | undefined,
    options?: { startedAt?: number; extraEmbedMs?: number | undefined }
  ): Promise<KbMultiSearchResult> {
    const settings = this.getSettings()
    const startedAt = options?.startedAt ?? performance.now()
    const extraEmbedMs = options?.extraEmbedMs ?? 0
    const requestedMode: 'hybrid' | 'keyword' = input.mode === 'keyword' ? 'keyword' : 'hybrid'
    const asOf = this.normalizeAsOf(input.asOfDate)
    const filter = normalizeDocFilter(input)
    const guarded = guardQuery(queryText)
    const k = clampMultiSearchK(input.k)
    const hasMediaEmbeddings = mediaEmbeddings !== undefined && mediaEmbeddings.size > 0
    if (guarded.terms.length === 0 && !hasMediaEmbeddings) {
      return {
        kbId: '*',
        searched_kb_ids: [...ids],
        query: '',
        terms: [],
        mode: requestedMode,
        degraded: false,
        reason: 'empty_query',
        hits: []
      }
    }
    if (ids.length === 0) {
      return {
        kbId: '*',
        searched_kb_ids: [],
        query: guarded.text,
        terms: guarded.terms,
        mode: requestedMode,
        degraded: false,
        hits: []
      }
    }

    // Load indexes (or verify persistent native fulltext) first so each KB's effective mode is known.
    const indexLoadStartedAt = performance.now()
    const loaded = await Promise.all(
      ids.map(async (kbId): Promise<{ kbId: string; cache: KbIndexCache | undefined } | undefined> => {
        try {
          if (this.fulltext.usesNativeFulltext()) {
            await this.fulltext.ensureReady(kbId)
            return { kbId, cache: undefined }
          }
          return { kbId, cache: await this.ensureKbIndex(kbId) }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          this.warn(`multi-search skipped ${kbId}: ${message}`)
          return undefined
        }
      })
    )
    const indexLoadMs = performance.now() - indexLoadStartedAt
    const ready: { kbId: string; cache: KbIndexCache | undefined }[] = []
    for (const entry of loaded) {
      if (entry !== undefined) ready.push(entry)
    }
    const effectiveModes = new Map<string, 'hybrid' | 'keyword'>()
    const hybridKbs: string[] = []
    for (const entry of ready) {
      const forceHybrid = mediaEmbeddings?.has(entry.kbId) === true
      const hasVec =
        forceHybrid ||
        (requestedMode === 'hybrid' && (await this.fulltext.kbHasVectors(entry.kbId, entry.cache)))
      const mode: 'hybrid' | 'keyword' = hasVec ? 'hybrid' : 'keyword'
      effectiveModes.set(entry.kbId, mode)
      if (mode === 'hybrid') hybridKbs.push(entry.kbId)
    }
    const overallMode: 'hybrid' | 'keyword' = hybridKbs.length > 0 ? 'hybrid' : 'keyword'
    const plan = this.reranker.plan(k, overallMode, input.rerank)
    const visualReserve =
      settings.vectorEngineMode === 'eg2'
        ? settings.eg2MultimodalMaxSlots
        : 0
    const targetPool = plan.enabled ? plan.matchCount : k
    const perKbLimit = Math.min(
      SEARCH_CANDIDATE_CAP,
      Math.max(k, Math.min(MULTI_PER_KB_LIMIT_MAX, Math.ceil(targetPool / ids.length) + 4)) + visualReserve
    )
    const perKbCandidateLimit = Math.min(
      SEARCH_CANDIDATE_CAP,
      Math.max(perKbLimit * SEARCH_CANDIDATE_MULTIPLIER, SEARCH_MIN_CANDIDATES)
    )

    const groupsByModel = new Map<string, KbEmbedGroup>()
    const kbGroup = new Map<string, KbEmbedGroup>()
    let embedUnavailable = false
    let embedMs = 0
    if (hybridKbs.length > 0) {
      if (this.vector === undefined) {
        embedUnavailable = true
        this.warn('multi-search degraded to BM25: vector store unavailable')
      } else {
        for (const kbId of hybridKbs) {
          if (mediaEmbeddings?.has(kbId) === true) continue
          const model = this.effectiveEmbeddingModel(kbId)
          const existing = groupsByModel.get(model)
          if (existing === undefined) {
            groupsByModel.set(model, {
              model,
              representativeKbId: kbId,
              kbIds: [kbId],
              embedding: undefined,
              failed: false
            })
          } else {
            existing.kbIds.push(kbId)
          }
        }
        for (const group of groupsByModel.values()) {
          for (const kbId of group.kbIds) kbGroup.set(kbId, group)
        }
        const embedStartedAt = performance.now()
        try {
          await Promise.all(
            [...groupsByModel.values()].map(async (group) => {
              if (!this.canEmbedTextForKb(group.representativeKbId)) {
                group.failed = true
                return
              }
              try {
                const embeddings = await this.embedTexts([guarded.text], group.representativeKbId, { role: 'query' })
                const embedding = embeddings[0]
                if (embedding === undefined) throw new Error('missing query embedding')
                group.embedding = embedding
              } catch (error) {
                group.failed = true
                const message = error instanceof Error ? error.message : String(error)
                this.warn(`multi-search embedding failed for model ${group.model}; degrading to BM25: ${message}`)
              }
            })
          )
        } finally {
          embedMs += performance.now() - embedStartedAt
        }
      }
    }

    const outcomes = await Promise.all(
      ready.map(async (entry): Promise<KbRetrievalOutcome | undefined> => {
        const mode = effectiveModes.get(entry.kbId) ?? 'keyword'
        try {
          const group = kbGroup.get(entry.kbId)
          const precomputed = mediaEmbeddings?.get(entry.kbId)
          const embedFailed =
            mode === 'hybrid' && precomputed === undefined && (embedUnavailable || group === undefined || group.failed)
          const queryEmbedding = mode === 'hybrid' && !embedFailed ? (precomputed ?? group?.embedding) : undefined
          const retrieved = await this.retrieveKbCandidates({
            kbId: entry.kbId,
            cache: entry.cache,
            guarded,
            asOf,
            filter,
            mode,
            candidateLimit: perKbCandidateLimit,
            poolLimit: perKbLimit,
            ...(queryEmbedding === undefined ? {} : { queryEmbedding }),
            ...(embedFailed ? { embedFailed: true } : {})
          })
          return {
            kbId: entry.kbId,
            mode,
            candidates: retrieved.candidates,
            degraded: retrieved.degraded,
            timings: retrieved.timings,
            counts: retrieved.counts
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          this.warn(`multi-search skipped ${entry.kbId}: ${message}`)
          return undefined
        }
      })
    )

    const succeeded: KbRetrievalOutcome[] = []
    for (const outcome of outcomes) {
      if (outcome !== undefined) succeeded.push(outcome)
    }
    const searchedKbIds = succeeded.map((outcome) => outcome.kbId)
    const degraded = succeeded.some((outcome) => outcome.degraded)
    let bm25Ms = 0
    let vectorMs = 0
    let retrievalEmbedMs = 0
    let bm25Candidates = 0
    let vectorCandidates = 0
    let fusedCandidates = 0
    for (const outcome of succeeded) {
      bm25Ms += outcome.timings.bm25Ms
      vectorMs += outcome.timings.vectorMs
      retrievalEmbedMs += outcome.timings.embedMs
      bm25Candidates += outcome.counts.bm25
      vectorCandidates += outcome.counts.vector
      fusedCandidates += outcome.counts.fused
    }
    const split = this.splitGuardedVisuals(succeeded.flatMap((outcome) => outcome.candidates))
    const merged = [...split.textCandidates].sort((left, right) => compareCanonicalHits(left.hit, right.hit))

    let rerankMs = 0
    let rerankDegraded = plan.rerank_degraded === true
    let rerankReason = rerankDegraded ? (plan.rerank_reason ?? 'degraded') : undefined
    let textHits: KbSearchHit[]
    if (plan.enabled && guarded.text !== '') {
      const capped = merged.slice(0, Math.max(0, Math.trunc(plan.matchCount)))
      const rerankInput: KbRerankCandidate[] = capped.map((candidate) => ({
        ...candidate.hit,
        content: candidate.rerankText
      }))
      const rerankStartedAt = performance.now()
      const applied = await this.reranker.apply(guarded.text, rerankInput, k, plan)
      rerankMs = performance.now() - rerankStartedAt
      if (applied.meta.reranked) {
        textHits = remapRerankedHits(capped, applied.hits)
      } else {
        textHits = orderFallbackMultiHits(merged, guarded.terms, k)
      }
      if (applied.meta.rerank_degraded === true) {
        rerankDegraded = true
        rerankReason = applied.meta.rerank_reason ?? 'degraded'
      }
    } else {
      textHits = orderFallbackMultiHits(merged, guarded.terms, k)
    }
    const hits = this.mergeVisualHits(textHits, split.visualHits, k)

    const reason: KbSearchDegradeReason | undefined = degraded ? 'embed_unavailable' : undefined
    return {
      kbId: '*',
      searched_kb_ids: searchedKbIds,
      query: guarded.text,
      terms: guarded.terms,
      mode: overallMode,
      degraded,
      ...(reason === undefined ? {} : { reason }),
      hits,
      diagnostics: buildSearchDiagnostics({
        startedAt,
        indexLoadMs,
        timings: {
          bm25Ms,
          embedMs: embedMs + retrievalEmbedMs + extraEmbedMs,
          vectorMs,
          rerankMs
        },
        counts: {
          bm25: bm25Candidates,
          vector: vectorCandidates,
          fused: fusedCandidates
        },
        returned: hits.length,
        ...(rerankDegraded ? { rerankDegraded: true } : {}),
        ...(rerankReason === undefined ? {} : { rerankReason })
      })
    }
  }

  async searchMulti(kbIds: readonly string[], input: KbMultiSearchInput): Promise<KbMultiSearchResult> {
    const startedAt = performance.now()
    const ids = dedupeKbIds(kbIds)
    const queryImage = validateQueryMedia(input.queryImage, 'queryImage')
    const queryAudio = validateQueryMedia(input.queryAudio, 'queryAudio')
    if (queryImage !== undefined && queryAudio !== undefined) {
      throw new InvalidArgumentError('queryImage and queryAudio cannot be combined')
    }
    if (queryImage !== undefined || queryAudio !== undefined) {
      return this.searchMultiWithMedia(ids, input, queryImage, queryAudio, startedAt)
    }
    return this.runSearchMulti(ids, input, typeof input.query === 'string' ? input.query : '', undefined, {
      startedAt
    })
  }
}
