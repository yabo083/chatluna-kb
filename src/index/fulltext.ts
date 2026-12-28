/**
 * Native persistent fulltext (`@chatluna/vector` v1.2 / `luna-vdb` LFS1) and
 * structured vector pre-filter pushdown manager.
 *
 * Layer: `index/` — depends ONLY on `../types.ts`, `../infra/*`,
 * `../runtime/*`, and sibling `index/*`.
 */

import { extractImagePlaceholders, isSeparatorOnlyText } from '../infra/chunker.ts'
import {
  anchorKeyOf,
  anchorsForChunks,
  commentStrippedForDoc,
  docMatchesFilter,
  fulltextNamespace,
  fusedChunkText,
  hasNativeFulltextSupport,
  hasNativeVectorStats,
  hasStructuredFilterSupport,
  isInlineImageAsset,
  isVectorIndexed,
  isWithinValidity,
  vectorItemId,
  vectorNamespace
} from '../infra/meta.ts'
import { isRecord } from '../infra/unknown.ts'
import type { KbRuntime } from '../runtime/kb-runtime.ts'
import { ensureSettingsLoaded } from '../runtime/settings.ts'
import type {
  KbChunkRow,
  KbDocFilter,
  KbDocumentRow,
  KbFulltextItem,
  KbVectorFilter,
  KbVectorFilterFn
} from '../types.ts'
import type { KbBm25CacheManager } from './bm25-cache.ts'
import { tokenize } from './tokenize.ts'
import type { KbIndexCache } from './types.ts'
import { buildDocIdsVectorFilter, buildStructuredVectorFilter } from './vector-filter.ts'
import { buildTextVectorPayloadFrom, buildVectorPayload } from './vector-sync.ts'

export function kbCacheHasVectors(cache: KbIndexCache): boolean {
  for (const doc of cache.docs.values()) {
    if (isVectorIndexed(doc)) return true
  }
  return false
}

export class KbFulltextManager {
  readonly ready = new Set<string>()
  readonly seededKbs = new Set<string>()
  readonly generations = new Map<string, number>()
  readonly syncing = new Map<string, Promise<void>>()

  private readonly rt: KbRuntime
  private readonly bm25: KbBm25CacheManager

  constructor(rt: KbRuntime, bm25: KbBm25CacheManager) {
    this.rt = rt
    this.bm25 = bm25
  }

  usesNativeFulltext(): boolean {
    return hasNativeFulltextSupport(this.rt.vector)
  }

  isReady(kbId: string): boolean {
    return this.ready.has(kbId)
  }

  replaceSeededKbs(ids: Iterable<string>): void {
    this.seededKbs.clear()
    for (const id of ids) this.seededKbs.add(id)
  }

  async persistSeededKbs(): Promise<void> {
    await this.rt.enqueuePersistedMarkerWrite(async () => {
      try {
        await this.rt.store.setSetting(
          'internal:fulltextSeededKbs',
          JSON.stringify([...this.seededKbs].sort()),
          this.rt.now()
        )
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.rt.warn(`failed to persist fulltext seeded marker: ${message}`)
      }
    })
  }

  bumpGeneration(kbId: string): number {
    const next = (this.generations.get(kbId) ?? 0) + 1
    this.generations.set(kbId, next)
    return next
  }

  async markKbCreated(kbId: string): Promise<void> {
    this.seededKbs.add(kbId)
    this.ready.add(kbId)
    await this.persistSeededKbs()
  }

  async onKbDeleted(kbId: string): Promise<void> {
    this.bumpGeneration(kbId)
    const inflightSeed = this.syncing.get(kbId)
    if (inflightSeed !== undefined) {
      await inflightSeed.catch(() => undefined)
    }
    this.ready.delete(kbId)
    this.syncing.delete(kbId)
    const hadSeed = this.seededKbs.delete(kbId)
    if (hadSeed) await this.persistSeededKbs()
  }

  async resetForRebuild(kbId: string): Promise<void> {
    this.bumpGeneration(kbId)
    this.ready.delete(kbId)
    if (this.seededKbs.delete(kbId)) await this.persistSeededKbs()
    if (this.rt.vector !== undefined) {
      try {
        await this.rt.vector.clear(fulltextNamespace(kbId))
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.rt.warn(`fulltext namespace clear failed for ${kbId} during rebuildIndex: ${message}`)
      }
    }
  }

  buildItemsForDoc(
    doc: KbDocumentRow,
    chunks: readonly KbChunkRow[],
    assetById: ReadonlyMap<string, KbDocumentRow>
  ): KbFulltextItem[] {
    if (chunks.length === 0) return []
    const stripped = commentStrippedForDoc(doc, chunks)
    const anchors = anchorsForChunks(chunks, assetById, stripped)
    const basePayload = buildVectorPayload(doc)
    const items: KbFulltextItem[] = []
    for (const chunk of chunks) {
      if (isSeparatorOnlyText(chunk.content)) continue
      const text = fusedChunkText(
        chunk,
        anchors.get(anchorKeyOf(chunk.doc_id, chunk.chunk_index)),
        stripped.get(chunk.id) ?? chunk.content
      )
      const tokens = tokenize(text)
      if (tokens.length === 0) continue
      items.push({
        id: vectorItemId(doc.kb_id, chunk.id),
        tokens: { content: tokens },
        payload: buildTextVectorPayloadFrom(basePayload, doc, chunk)
      })
    }
    return items
  }

  async loadAssetMapForDocs(
    docs: readonly KbDocumentRow[],
    chunks: readonly KbChunkRow[]
  ): Promise<Map<string, KbDocumentRow>> {
    const docIds = docs.map((doc) => doc.id)
    const childAssets = await this.rt.store.listChildAssetsForDocs(docIds)
    const assetById = new Map<string, KbDocumentRow>()
    for (const child of childAssets) assetById.set(child.id, child)
    const missingRefIds: string[] = []
    for (const chunk of chunks) {
      for (const assetId of extractImagePlaceholders(chunk.content)) {
        if (!assetById.has(assetId)) missingRefIds.push(assetId)
      }
    }
    if (missingRefIds.length > 0) {
      const referenced = await this.rt.store.getDocumentsByIds(missingRefIds)
      for (const asset of referenced) {
        if (asset.kind === 'image') assetById.set(asset.id, asset)
      }
    }
    return assetById
  }

  async removeSafely(kbId: string, chunkIds: readonly string[]): Promise<void> {
    if (this.rt.isDisposed || !this.usesNativeFulltext()) return
    const vector = this.rt.vector
    if (vector === undefined) return
    const unique = [...new Set(chunkIds.filter((id) => id !== ''))]
    if (unique.length === 0) return
    const ns = fulltextNamespace(kbId)
    const ids = unique.map((id) => vectorItemId(kbId, id))
    try {
      await vector.remove(ns, ids)
    } catch (error) {
      if (ids.length === 1) {
        const message = error instanceof Error ? error.message : String(error)
        this.rt.warn(`native fulltext remove failed for kb ${kbId}: ${message}`)
        return
      }
      for (const id of ids) {
        try {
          await vector.remove(ns, [id])
        } catch {
          // Ignore missing-id errors on individual fulltext cleanup.
        }
      }
    }
  }

  async syncDoc(
    kbId: string,
    oldChunkIds: readonly string[],
    newChunks: readonly KbChunkRow[],
    doc: KbDocumentRow
  ): Promise<void> {
    if (this.rt.isDisposed || !this.usesNativeFulltext()) return
    const vector = this.rt.vector
    if (vector === undefined || typeof vector.upsertFulltext !== 'function') return
    const ns = fulltextNamespace(kbId)
    const newIdSet = new Set(newChunks.map((chunk) => chunk.id))
    const obsoleteIds = oldChunkIds.filter((id) => id !== '' && !newIdSet.has(id))
    if (obsoleteIds.length > 0) {
      await this.removeSafely(kbId, obsoleteIds)
    }
    if (newChunks.length === 0) return
    try {
      const assetById = await this.loadAssetMapForDocs([doc], newChunks)
      const items = this.buildItemsForDoc(doc, newChunks, assetById)
      if (items.length > 0) {
        await vector.upsertFulltext(ns, items)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.rt.warn(`native fulltext upsert failed for document ${doc.id}: ${message}`)
    }
  }

  async syncDocMeta(doc: KbDocumentRow): Promise<void> {
    if (this.rt.isDisposed || !this.usesNativeFulltext()) return
    if (isInlineImageAsset(doc) && doc.parent_doc_id !== null && doc.parent_doc_id !== '') {
      const parent = await this.rt.store.getDocument(doc.parent_doc_id)
      if (parent === undefined) return
      const parentChunks = await this.rt.store.listChunks(parent.id)
      if (parentChunks.length > 0) {
        await this.syncDoc(parent.kb_id, [], parentChunks, parent)
      }
      return
    }
    const chunks = await this.rt.store.listChunks(doc.id)
    if (chunks.length > 0) {
      await this.syncDoc(doc.kb_id, [], chunks, doc)
    }
  }

  async syncKbFromDb(kbId: string): Promise<void> {
    if (this.rt.isDisposed || !this.usesNativeFulltext()) return
    const vector = this.rt.vector
    if (vector === undefined || typeof vector.upsertFulltext !== 'function') return
    await ensureSettingsLoaded(this.rt)
    const generation = this.generations.get(kbId) ?? 0
    const isStale = (): boolean =>
      this.rt.isDisposed ||
      (this.generations.get(kbId) ?? 0) !== generation ||
      this.rt.effectiveKb(kbId) === undefined
    const ns = fulltextNamespace(kbId)
    const docs = await this.rt.store.listDocuments(kbId)
    if (isStale()) return
    const chunks = await this.rt.store.listChunksForKb(kbId)
    if (isStale()) return
    const docsMap = new Map<string, KbDocumentRow>()
    const assetById = new Map<string, KbDocumentRow>()
    for (const doc of docs) {
      if (doc.kb_id !== kbId) continue
      docsMap.set(doc.id, doc)
      if (doc.kind === 'image') assetById.set(doc.id, doc)
    }
    const chunksByDoc = new Map<string, KbChunkRow[]>()
    for (const chunk of chunks) {
      if (chunk.kb_id !== kbId || !docsMap.has(chunk.doc_id)) continue
      const list = chunksByDoc.get(chunk.doc_id)
      if (list === undefined) chunksByDoc.set(chunk.doc_id, [chunk])
      else list.push(chunk)
    }
    const batch: KbFulltextItem[] = []
    const flushBatch = async (): Promise<void> => {
      if (batch.length === 0) return
      if (isStale()) {
        batch.length = 0
        return
      }
      const slice = batch.splice(0, batch.length)
      await vector.upsertFulltext?.(ns, slice)
    }
    let processedDocs = 0
    for (const [docId, docChunks] of chunksByDoc) {
      if (isStale()) return
      const doc = docsMap.get(docId)
      if (doc === undefined) continue
      const items = this.buildItemsForDoc(doc, docChunks, assetById)
      for (const item of items) {
        batch.push(item)
        if (batch.length >= 150) await flushBatch()
      }
      processedDocs += 1
      if (processedDocs % 50 === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
    }
    await flushBatch()
    if (isStale()) return
    if (typeof vector.flush === 'function') {
      await vector.flush(ns).catch(() => false)
    }
    if (isStale()) return
    this.seededKbs.add(kbId)
    this.ready.add(kbId)
    this.bm25.indexCache.delete(kbId)
    await this.persistSeededKbs()
  }

  async ensureReady(kbId: string): Promise<void> {
    if (this.rt.isDisposed || !this.usesNativeFulltext()) return
    if (this.ready.has(kbId)) return
    const inflight = this.syncing.get(kbId)
    if (inflight !== undefined) return inflight
    const holder: { promise: Promise<void> | undefined } = { promise: undefined }
    const task = (async (): Promise<void> => {
      await ensureSettingsLoaded(this.rt)
      const vector = this.rt.vector
      if (vector === undefined || this.rt.isDisposed) return
      if (this.seededKbs.has(kbId)) {
        if (hasNativeVectorStats(vector) && typeof vector.stats === 'function') {
          try {
            const stats = await vector.stats(fulltextNamespace(kbId), { live: false })
            const ftCount = stats.fulltext?.count ?? stats.count
            if (ftCount > 0) {
              this.ready.add(kbId)
              return
            }
            const docStats = await this.rt.store.listDocumentsForStats(kbId)
            const hasDbChunks = docStats.some((doc) => doc.kb_id === kbId && doc.chunk_count > 0)
            if (!hasDbChunks) {
              this.ready.add(kbId)
              return
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            this.rt.warn(`native fulltext stats check failed for ${kbId}: ${message}`)
          }
        } else {
          this.ready.add(kbId)
          return
        }
      }
      await this.syncKbFromDb(kbId)
    })().finally(() => {
      if (this.syncing.get(kbId) === holder.promise) {
        this.syncing.delete(kbId)
      }
    })
    holder.promise = task
    this.syncing.set(kbId, task)
    return task
  }

  scheduleSeed(kbId: string): void {
    if (this.rt.isDisposed || this.ready.has(kbId) || this.syncing.has(kbId)) return
    this.ensureReady(kbId).then(
      () => undefined,
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        this.rt.warn(`background native fulltext seed failed for ${kbId}: ${message}`)
      }
    )
  }

  async kbHasVectors(kbId: string, cache: KbIndexCache | undefined): Promise<boolean> {
    if (cache !== undefined) return kbCacheHasVectors(cache)
    const vector = this.rt.vector
    if (vector !== undefined && hasNativeVectorStats(vector) && typeof vector.stats === 'function') {
      try {
        const stats = await vector.stats(vectorNamespace(kbId), { live: false })
        if (stats.count > 0) {
          this.rt.vectorizedKbs.add(kbId)
          return true
        }
        this.rt.vectorizedKbs.delete(kbId)
        return false
      } catch {
        // Fall back to cached/DB check below on transient stats failure.
      }
    }
    if (this.rt.vectorizedKbs.has(kbId)) return true
    const docs = await this.rt.store.listDocumentsForStats(kbId)
    const has = docs.some((doc) => doc.kb_id === kbId && isVectorIndexed(doc))
    if (has) this.rt.vectorizedKbs.add(kbId)
    return has
  }

  async buildVectorSearchFilter(
    kbId: string,
    cache: KbIndexCache | undefined,
    filter: KbDocFilter,
    asOf: string | undefined
  ): Promise<{ skip: boolean; filter: KbVectorFilter | KbVectorFilterFn | undefined }> {
    const hasDocAttrFilter =
      filter.kind !== undefined ||
      filter.folder !== undefined ||
      (filter.tags !== undefined && filter.tags.length > 0)
    const filterActive = asOf !== undefined || hasDocAttrFilter
    if (!filterActive) return { skip: false, filter: undefined }

    await ensureSettingsLoaded(this.rt)
    const structuredSupported = hasStructuredFilterSupport(this.rt.vector)
    if (structuredSupported && this.rt.vectorPayloadV2Kbs.has(kbId)) {
      return { skip: false, filter: buildStructuredVectorFilter(filter, asOf) }
    }

    let docsList: readonly KbDocumentRow[]
    if (cache !== undefined) {
      docsList = [...cache.docs.values()]
    } else {
      docsList = await this.rt.store.listDocuments(kbId, {
        ...(filter.kind === undefined ? {} : { kind: filter.kind }),
        ...(filter.folder === undefined ? {} : { folder: filter.folder }),
        ...(filter.tags === undefined || filter.tags.length === 0 ? {} : { tags: filter.tags })
      })
    }
    const matchingIds: string[] = []
    const matchingSet = new Set<string>()
    for (const doc of docsList) {
      if (doc.kb_id !== kbId) continue
      if (!docMatchesFilter(doc, filter)) continue
      if (!isWithinValidity(doc.effective_from, doc.effective_until, asOf)) continue
      matchingIds.push(doc.id)
      matchingSet.add(doc.id)
    }
    if (matchingIds.length === 0) return { skip: true, filter: undefined }
    if (structuredSupported) {
      if (matchingIds.length <= 2_000) {
        return { skip: false, filter: buildDocIdsVectorFilter(matchingIds) }
      }
      return { skip: false, filter: undefined }
    }
    const predicate: KbVectorFilterFn = (payload) => {
      if (!isRecord(payload)) return false
      const docId = payload['docId']
      return typeof docId === 'string' && matchingSet.has(docId)
    }
    return { skip: false, filter: predicate }
  }
}
