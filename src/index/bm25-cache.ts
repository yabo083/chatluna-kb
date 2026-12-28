/**
 * Bounded LRU lexical BM25 index cache, lazy DB loader, incremental mutation
 * projection, and idle warmup scheduler.
 *
 * Layer: `index/` — depends ONLY on `../types.ts`, `../infra/*`,
 * `../runtime/*`, and sibling `index/*`.
 */

import { extractImagePlaceholders, isSeparatorOnlyText } from '../infra/chunker.ts'
import {
  anchorKeyOf,
  anchorsForChunks,
  commentStrippedForChunks,
  fusedChunkText,
  hasNativeFulltextSupport,
  isInlineImageAsset,
  isMarkdownDocument
} from '../infra/meta.ts'
import { commentStrippedChunkTexts } from '../infra/obsidian.ts'
import type { KbRuntime } from '../runtime/kb-runtime.ts'
import type {
  KbBm25CacheEntryStats,
  KbBm25CacheStats,
  KbChunkRow,
  KbDocumentRow
} from '../types.ts'
import { Bm25Index } from './bm25.ts'
import type { KbIndexCache } from './types.ts'

export class KbBm25CacheManager {
  readonly indexCache = new Map<string, KbIndexCache>()
  readonly cacheVersions = new Map<string, number>()
  readonly warming = new Map<string, Promise<void>>()
  readonly loadingIndexes = new Map<string, Promise<KbIndexCache>>()

  private warmupHandle: NodeJS.Immediate | undefined
  private readonly rt: KbRuntime
  private onDocMutated: (() => void) | undefined
  private hits = 0
  private misses = 0
  private evictions = 0

  constructor(rt: KbRuntime, onDocMutated?: () => void) {
    this.rt = rt
    this.onDocMutated = onDocMutated
  }

  setOnDocMutated(handler: (() => void) | undefined): void {
    this.onDocMutated = handler
  }

  notifyDocMutated(): void {
    this.onDocMutated?.()
  }

  bumpVersion(kbId: string): void {
    this.cacheVersions.set(kbId, (this.cacheVersions.get(kbId) ?? 0) + 1)
  }

  invalidate(kbId: string): void {
    this.indexCache.delete(kbId)
    this.bumpVersion(kbId)
  }

  deleteKb(kbId: string): void {
    this.indexCache.delete(kbId)
    this.cacheVersions.delete(kbId)
    this.warming.delete(kbId)
    this.loadingIndexes.delete(kbId)
  }

  clear(): void {
    this.indexCache.clear()
    this.cacheVersions.clear()
  }

  dispose(): void {
    if (this.warmupHandle !== undefined) {
      clearImmediate(this.warmupHandle)
      this.warmupHandle = undefined
    }
    this.warming.clear()
    this.loadingIndexes.clear()
    this.clear()
  }

  /** LRU touch: the most recently used KB moves to the end of the cache map. */
  touch(kbId: string): KbIndexCache | undefined {
    const cache = this.indexCache.get(kbId)
    if (cache === undefined) {
      this.misses += 1
      return undefined
    }
    this.hits += 1
    this.indexCache.delete(kbId)
    this.indexCache.set(kbId, cache)
    return cache
  }

  cachedTotalChunks(): number {
    let total = 0
    for (const cache of this.indexCache.values()) total += cache.chunks.size
    return total
  }

  /** True when admitting `incomingChunks` for `kbId` would push the cache over either budget. */
  wouldExceedBudget(kbId: string, incomingChunks: number): boolean {
    let count = 0
    let chunks = 0
    for (const [key, cache] of this.indexCache) {
      if (key === kbId) continue
      count += 1
      chunks += cache.chunks.size
    }
    return count + 1 > this.rt.maxCachedKbIndexes || chunks + incomingChunks > this.rt.maxCachedTotalChunks
  }

  /**
   * Evict least-recently-used indexes until both budgets hold. The KB being
   * loaded/touched is never evicted; it may alone exceed the chunk budget.
   */
  enforceBudget(protectKbId: string | undefined): void {
    let total = this.cachedTotalChunks()
    while (this.indexCache.size > this.rt.maxCachedKbIndexes || total > this.rt.maxCachedTotalChunks) {
      let victim: string | undefined
      for (const key of this.indexCache.keys()) {
        if (key === protectKbId) continue
        victim = key
        break
      }
      if (victim === undefined) break
      const victimCache = this.indexCache.get(victim)
      this.indexCache.delete(victim)
      total -= victimCache?.chunks.size ?? 0
      this.evictions += 1
    }
  }

  store(kbId: string, cache: KbIndexCache): void {
    this.indexCache.delete(kbId)
    this.indexCache.set(kbId, cache)
    this.enforceBudget(kbId)
  }

  /** Snapshot of warm lexical indexes for observability (`/api/kb/metrics`, tests). */
  getStats(): KbBm25CacheStats {
    const entries: KbBm25CacheEntryStats[] = []
    let totalChunks = 0
    for (const [kbId, cache] of this.indexCache) {
      const chunkCount = cache.chunks.size
      totalChunks += chunkCount
      entries.push({
        kbId,
        docCount: cache.docs.size,
        chunkCount,
        termCount: cache.index.termCount,
        lastBuildMs: cache.buildMs
      })
    }
    return {
      cachedKbs: this.indexCache.size,
      maxCachedKbs: this.rt.maxCachedKbIndexes,
      totalChunks,
      maxTotalChunks: this.rt.maxCachedTotalChunks,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      entries
    }
  }

  updateCachedDoc(kbId: string, doc: KbDocumentRow): void {
    const cache = this.touch(kbId)
    if (cache !== undefined) this.putDoc(cache, doc)
  }

  /** Refresh a warm KB index's document entry without changing LRU order. */
  setWarmCachedDoc(kbId: string, doc: KbDocumentRow): void {
    const cache = this.indexCache.get(kbId)
    if (cache !== undefined) this.putDoc(cache, doc)
  }

  putDoc(cache: KbIndexCache, doc: KbDocumentRow): void {
    this.onDocMutated?.()
    const prior = cache.docs.get(doc.id)
    cache.docs.set(doc.id, doc)
    if (prior !== undefined && isInlineImageAsset(prior)) {
      this.recomputeAnchor(cache, prior.parent_doc_id)
    }
    if (isInlineImageAsset(doc)) {
      this.recomputeAnchor(cache, doc.parent_doc_id)
    } else if (doc.kind === 'image' && doc.parent_doc_id === null) {
      this.recomputeParentsReferencingAsset(cache, doc.id)
    }
  }

  evictCachedDoc(kbId: string, doc: KbDocumentRow): void {
    const cache = this.indexCache.get(kbId)
    if (cache === undefined) return
    const prior = cache.docs.get(doc.id)
    cache.docs.delete(doc.id)
    if (prior !== undefined && isInlineImageAsset(prior)) {
      this.recomputeAnchor(cache, prior.parent_doc_id)
    } else if (prior !== undefined && prior.kind === 'image' && prior.parent_doc_id === null) {
      this.recomputeParentsReferencingAsset(cache, prior.id)
    }
  }

  /** Incrementally apply saved chunks for one document (or bump version & schedule warm when cold). */
  applySavedDocument(
    kbId: string,
    oldChunks: readonly KbChunkRow[],
    newChunks: readonly KbChunkRow[],
    doc: KbDocumentRow
  ): void {
    const cache = this.touch(kbId)
    if (cache === undefined) {
      this.onDocMutated?.()
      this.bumpVersion(kbId)
      if (!hasNativeFulltextSupport(this.rt.vector)) this.scheduleWarmKbIndex(kbId)
      return
    }
    for (const chunk of oldChunks) {
      cache.index.remove(chunk.id)
      cache.chunks.delete(chunk.id)
      cache.indexContents.delete(chunk.id)
    }
    for (const chunk of newChunks) {
      if (isSeparatorOnlyText(chunk.content)) continue
      cache.chunks.set(chunk.id, chunk)
    }
    this.putDoc(cache, doc)
    this.recomputeAnchor(cache, doc.id)
    this.enforceBudget(kbId)
  }

  /** Incrementally drop deleted documents/chunks from a warm KB index (cold KB just bumps version). */
  applyDeletion(
    kbId: string,
    docs: readonly KbDocumentRow[],
    chunkIds: readonly string[]
  ): void {
    this.onDocMutated?.()
    const cache = this.touch(kbId)
    if (cache === undefined) {
      this.bumpVersion(kbId)
      return
    }
    for (const id of chunkIds) {
      cache.index.remove(id)
      cache.chunks.delete(id)
      cache.indexContents.delete(id)
    }
    for (const doc of docs) {
      this.evictCachedDoc(kbId, doc)
      const prefix = `${doc.id}:`
      for (const key of [...cache.anchors.keys()]) {
        if (key.startsWith(prefix)) cache.anchors.delete(key)
      }
    }
  }

  recomputeParentsReferencingAsset(cache: KbIndexCache, assetId: string): void {
    const parents = new Set<string>()
    for (const chunk of cache.chunks.values()) {
      const content = cache.indexContents.get(chunk.id) ?? chunk.content
      if (!content.includes(assetId)) continue
      if (extractImagePlaceholders(content).includes(assetId)) parents.add(chunk.doc_id)
    }
    for (const parentDocId of parents) this.recomputeAnchor(cache, parentDocId)
  }

  /** Recompute all content-derived anchors for one parent document and refresh its BM25 slots. */
  recomputeAnchor(cache: KbIndexCache, parentDocId: string | null): void {
    if (parentDocId === null || parentDocId === '') return
    const parentChunks: KbChunkRow[] = []
    for (const chunk of cache.chunks.values()) {
      if (chunk.doc_id === parentDocId) parentChunks.push(chunk)
    }
    parentChunks.sort((left, right) => left.chunk_index - right.chunk_index)
    const parentDoc = cache.docs.get(parentDocId)
    const stripped = parentDoc !== undefined && isMarkdownDocument(parentDoc)
      ? commentStrippedChunkTexts(parentChunks)
      : new Map<string, string>()
    for (const chunk of parentChunks) {
      const text = stripped.get(chunk.id)
      if (text === undefined) cache.indexContents.delete(chunk.id)
      else cache.indexContents.set(chunk.id, text)
    }
    const referenced = new Set<string>()
    for (const chunk of parentChunks) {
      const content = stripped.get(chunk.id) ?? chunk.content
      for (const assetId of extractImagePlaceholders(content)) referenced.add(assetId)
    }
    const assetById = new Map<string, KbDocumentRow>()
    for (const doc of cache.docs.values()) {
      if (doc.kind !== 'image') continue
      if (isInlineImageAsset(doc) && doc.parent_doc_id === parentDocId) assetById.set(doc.id, doc)
      else if (doc.parent_doc_id === null && referenced.has(doc.id)) assetById.set(doc.id, doc)
    }
    const anchors = anchorsForChunks(parentChunks, assetById, stripped)
    const prefix = `${parentDocId}:`
    for (const key of [...cache.anchors.keys()]) {
      if (key.startsWith(prefix)) cache.anchors.delete(key)
    }
    for (const [key, anchor] of anchors) cache.anchors.set(key, anchor)
    for (const chunk of parentChunks) {
      cache.index.remove(chunk.id)
      if (!isSeparatorOnlyText(chunk.content)) {
        cache.index.add({
          id: chunk.id,
          docId: chunk.doc_id,
          text: fusedChunkText(
            chunk,
            anchors.get(anchorKeyOf(chunk.doc_id, chunk.chunk_index)),
            stripped.get(chunk.id) ?? chunk.content
          )
        })
      }
    }
  }

  async ensureKbIndex(kbId: string, options: { forWarmup?: boolean } = {}): Promise<KbIndexCache> {
    const cached = this.touch(kbId)
    if (cached !== undefined) return cached
    const loading = this.loadingIndexes.get(kbId)
    if (loading !== undefined) return loading
    const forWarmup = options.forWarmup === true
    const holder: { promise: Promise<KbIndexCache> | undefined } = { promise: undefined }
    const load = async (): Promise<KbIndexCache> => {
      build: for (;;) {
        const startedAt = performance.now()
        const version = this.cacheVersions.get(kbId) ?? 0
        const docs = await this.rt.store.listDocuments(kbId)
        const chunks = await this.rt.store.listChunksForKb(kbId)
        const docsMap = new Map<string, KbDocumentRow>()
        for (const doc of docs) if (doc.kb_id === kbId) docsMap.set(doc.id, doc)
        const childById = new Map<string, KbDocumentRow>()
        for (const doc of docsMap.values()) {
          if (doc.kind === 'image') childById.set(doc.id, doc)
        }
        const validChunks = chunks.filter((chunk) => chunk.kb_id === kbId && docsMap.has(chunk.doc_id))
        const indexContents = commentStrippedForChunks(validChunks, docsMap)
        const anchors = anchorsForChunks(validChunks, childById, indexContents)
        const index = new Bm25Index()
        const chunksMap = new Map<string, KbChunkRow>()
        let builtChunks = 0
        for (const chunk of validChunks) {
          if (isSeparatorOnlyText(chunk.content)) continue
          chunksMap.set(chunk.id, chunk)
          index.add({
            id: chunk.id,
            docId: chunk.doc_id,
            text: fusedChunkText(
              chunk,
              anchors.get(anchorKeyOf(chunk.doc_id, chunk.chunk_index)),
              indexContents.get(chunk.id) ?? chunk.content
            )
          })
          builtChunks += 1
          if (builtChunks % 250 === 0) {
            await new Promise<void>((resolve) => setImmediate(resolve))
            if (this.rt.isDisposed) {
              return {
                index,
                chunks: chunksMap,
                docs: docsMap,
                anchors,
                indexContents,
                buildMs: Math.max(0, performance.now() - startedAt)
              }
            }
            if ((this.cacheVersions.get(kbId) ?? 0) !== version) continue build
          }
        }
        const buildMs = Math.max(0, performance.now() - startedAt)
        const cache: KbIndexCache = { index, chunks: chunksMap, docs: docsMap, anchors, indexContents, buildMs }
        if (this.rt.isDisposed) return cache
        if (this.loadingIndexes.get(kbId) !== holder.promise) return cache
        if ((this.cacheVersions.get(kbId) ?? 0) !== version) continue
        if (forWarmup && this.wouldExceedBudget(kbId, cache.chunks.size)) return cache
        this.store(kbId, cache)
        return cache
      }
    }
    const promise = load().finally(() => {
      if (this.loadingIndexes.get(kbId) === holder.promise) this.loadingIndexes.delete(kbId)
    })
    holder.promise = promise
    this.loadingIndexes.set(kbId, promise)
    return promise
  }

  scheduleWarmKbIndex(kbId: string): void {
    if (this.rt.isDisposed || hasNativeFulltextSupport(this.rt.vector) || this.warming.has(kbId)) return
    const holder: { task: Promise<void> | undefined } = { task: undefined }
    const task = this.ensureKbIndex(kbId).then(
      () => undefined,
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        this.rt.warn(`background lexical warm failed for ${kbId}: ${message}`)
      }
    ).finally(() => {
      if (this.warming.get(kbId) === holder.task) this.warming.delete(kbId)
    })
    holder.task = task
    this.warming.set(kbId, task)
  }

  /** Idle background warmup of known KB lexical indexes; bounded, dispose-safe, never throws. */
  scheduleIdleWarmup(ensureNativeFulltextReady: (kbId: string) => Promise<void>): void {
    if (this.rt.isDisposed || this.warmupHandle !== undefined) return
    this.warmupHandle = setImmediate(() => {
      this.warmupHandle = undefined
      if (this.rt.isDisposed) return
      const run = async (): Promise<void> => {
        const kbIds = this.rt.effectiveKbs().map((kb) => kb.id)
        if (hasNativeFulltextSupport(this.rt.vector)) {
          for (const kbId of kbIds) {
            if (this.rt.isDisposed) return
            try {
              await ensureNativeFulltextReady(kbId)
            } catch (error) {
              if (this.rt.isDisposed) return
              const message = error instanceof Error ? error.message : String(error)
              this.rt.warn(`idle native fulltext sync failed for ${kbId}: ${message}`)
            }
            await new Promise<void>((resolve) => setImmediate(resolve))
          }
          return
        }
        for (const kbId of kbIds) {
          if (this.rt.isDisposed) return
          if (this.indexCache.has(kbId)) continue
          if (this.indexCache.size >= this.rt.maxCachedKbIndexes) break
          if (this.cachedTotalChunks() >= this.rt.maxCachedTotalChunks) break
          let loadFailed = false
          try {
            await this.ensureKbIndex(kbId, { forWarmup: true })
          } catch (error) {
            if (this.rt.isDisposed) return
            loadFailed = true
            const message = error instanceof Error ? error.message : String(error)
            this.rt.warn(`idle lexical warm failed for ${kbId}: ${message}`)
          }
          if (this.rt.isDisposed) return
          if (!loadFailed && !this.indexCache.has(kbId)) break
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
      }
      run().then(
        () => undefined,
        (error: unknown) => {
          if (this.rt.isDisposed) return
          const message = error instanceof Error ? error.message : String(error)
          this.rt.warn(`idle lexical warmup failed: ${message}`)
        }
      )
    })
    this.warmupHandle.unref()
  }
}
