/**
 * Unified multi-index projection & convergence coordinator.
 *
 * Owns BM25 in-memory cache/loader, native persistent LFS1 fulltext, per-doc
 * background vector synchronization, auto-vector backfill, and full/vector
 * rebuilds. Upper layers (`document/write-tx`, `search/`, `service.ts`) call
 * `KbIndexCoordinator` instead of wiring 5 independent managers.
 *
 * Layer: `index/` — depends ONLY on `../types.ts`, `../infra/*`,
 * `../runtime/*`, and sibling `index/*`.
 */

import { extractImagePlaceholders } from '../infra/chunker.ts'
import {
  anchorKeyOf,
  anchorsForChunks,
  commentStrippedForDoc,
  fulltextNamespace,
  fusedChunkText,
  vectorItemId,
  vectorNamespace
} from '../infra/meta.ts'
import type { KbRuntime } from '../runtime/kb-runtime.ts'
import type { KbDocumentTotals } from '../runtime/store.ts'
import type {
  KbBm25CacheStats,
  KbChunkRow,
  KbDocumentRow,
  KbJobStarted
} from '../types.ts'
import { KbBackfillManager } from './backfill.ts'
import { KbBm25CacheManager } from './bm25-cache.ts'
import { KbFulltextManager } from './fulltext.ts'
import { KbRebuildManager } from './rebuild.ts'
import type { KbIndexCache, KbRebuildExternalHooks, RebuildHooks } from './types.ts'
import { VectorSyncManager, type VectorSyncStats } from './vector-sync.ts'

export class KbIndexCoordinator {
  readonly rt: KbRuntime
  readonly bm25: KbBm25CacheManager
  readonly fulltext: KbFulltextManager
  readonly vectorSync: VectorSyncManager
  readonly backfill: KbBackfillManager
  readonly rebuild: KbRebuildManager

  constructor(rt: KbRuntime) {
    this.rt = rt
    this.bm25 = new KbBm25CacheManager(rt)
    this.fulltext = new KbFulltextManager(rt, this.bm25)
    this.vectorSync = new VectorSyncManager({
      store: rt.store,
      vector: rt.vector,
      embedTexts: (kbId, doc, texts) => rt.embedTexts(texts, kbId, { role: 'document', title: doc.title }),
      embeddingTexts: (kbId, doc, chunks) => this.embeddingTextsForChunks(kbId, doc, chunks),
      onDocUpdated: (kbId, doc) => {
        this.bm25.updateCachedDoc(kbId, doc)
        this.backfill.handleVectorDocUpdated(doc)
      },
      warn: (message) => rt.warn(message),
      runExclusive: (kbId, task) => rt.enqueueKb(kbId, task)
    })
    this.backfill = new KbBackfillManager(rt, this.vectorSync, {
      writeVectorMetaJson: (doc, metaJson) => this.rebuild.writeVectorMetaJson(doc, metaJson),
      scheduleVectorSync: (kbId, docId, removeIds, vectorize, chunkIds) =>
        this.scheduleVectorSync(kbId, docId, removeIds, vectorize, chunkIds)
    })
    this.rebuild = new KbRebuildManager(
      rt,
      this.bm25,
      this.fulltext,
      this.vectorSync,
      this.backfill,
      (kbId, doc, chunks, stripped) => this.embeddingTextsForChunks(kbId, doc, chunks, stripped)
    )
  }

  get externalRebuildHooks(): KbRebuildExternalHooks {
    return this.rebuild.externalHooks
  }

  async embeddingTextsForChunks(
    _kbId: string,
    doc: KbDocumentRow,
    chunks: readonly KbChunkRow[],
    strippedByChunkId?: ReadonlyMap<string, string>
  ): Promise<readonly string[]> {
    const stripped = strippedByChunkId ?? commentStrippedForDoc(doc, chunks)
    if (doc.kind === 'image' || doc.kind === 'audio') {
      return chunks.map((chunk) =>
        fusedChunkText(chunk, undefined, stripped.get(chunk.id) ?? chunk.content)
      )
    }
    const children = await this.rt.store.listChildAssets(doc.id)
    const assetById = new Map(children.map((child) => [child.id, child]))
    const referenced = new Set<string>()
    for (const chunk of chunks) {
      const content = stripped.get(chunk.id) ?? chunk.content
      for (const assetId of extractImagePlaceholders(content)) referenced.add(assetId)
    }
    for (const assetId of referenced) {
      if (assetById.has(assetId)) continue
      const asset = await this.rt.store.getDocument(assetId)
      if (asset === undefined || asset.kb_id !== doc.kb_id || asset.kind !== 'image') continue
      if (asset.parent_doc_id !== null && asset.parent_doc_id !== doc.id) continue
      assetById.set(assetId, asset)
    }
    const anchors = anchorsForChunks(chunks, assetById, stripped)
    return chunks.map((chunk) =>
      fusedChunkText(
        chunk,
        anchors.get(anchorKeyOf(doc.id, chunk.chunk_index)),
        stripped.get(chunk.id) ?? chunk.content
      )
    )
  }

  usesNativeFulltext(): boolean {
    return this.fulltext.usesNativeFulltext()
  }

  scheduleVectorSync(
    kbId: string,
    docId: string,
    removeChunkIds: readonly string[],
    vectorize: boolean,
    chunkIds?: readonly string[]
  ): boolean {
    if (this.rt.vector === undefined) return false
    if (!vectorize && removeChunkIds.length === 0) return true
    return this.vectorSync.schedule({
      kbId,
      docId,
      removeChunkIds,
      vectorize,
      ...(chunkIds === undefined ? {} : { chunkIds })
    })
  }

  async removeVectorsSafely(kbId: string, chunkIds: readonly string[]): Promise<void> {
    if (this.rt.vector === undefined || chunkIds.length === 0) return
    try {
      await this.rt.vector.remove(
        vectorNamespace(kbId),
        chunkIds.map((id) => vectorItemId(kbId, id))
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.rt.warn(`vector removal failed for ${kbId}; continuing with rows deletion: ${message}`)
    }
  }

  /** Project a saved document + its new chunk set into BM25 & native LFS1 fulltext. */
  async applySavedChunks(
    kbId: string,
    oldChunks: readonly KbChunkRow[],
    newChunks: readonly KbChunkRow[],
    doc: KbDocumentRow
  ): Promise<void> {
    this.bm25.applySavedDocument(kbId, oldChunks, newChunks, doc)
    await this.fulltext.syncDoc(kbId, oldChunks.map((chunk) => chunk.id), newChunks, doc)
  }

  /** Project metadata-only updates (title/folder/tags/validity/vision) into BM25 & native fulltext. */
  async applyDocumentMeta(doc: KbDocumentRow): Promise<void> {
    this.bm25.updateCachedDoc(doc.kb_id, doc)
    await this.fulltext.syncDocMeta(doc)
  }

  /** Project document cascade deletion across vector sync, BM25, native fulltext & dense vectors. */
  async applyDocumentDeletion(
    kbId: string,
    docs: readonly KbDocumentRow[],
    chunkIds: readonly string[]
  ): Promise<void> {
    for (const doc of docs) this.vectorSync.cancelDoc(kbId, doc.id)
    this.bm25.applyDeletion(kbId, docs, chunkIds)
    await this.fulltext.removeSafely(kbId, chunkIds)
    await this.removeVectorsSafely(kbId, chunkIds)
  }

  async ensureKbIndex(kbId: string, options?: { forWarmup?: boolean }): Promise<KbIndexCache> {
    return this.bm25.ensureKbIndex(kbId, options)
  }

  async ensureLexicalWarm(kbId: string): Promise<void> {
    if (this.rt.isDisposed) return
    if (this.fulltext.usesNativeFulltext()) {
      try {
        await this.fulltext.ensureReady(kbId)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.rt.warn(`failed to ensure native fulltext for ${kbId}: ${message}`)
      }
      return
    }
    if (this.bm25.indexCache.has(kbId)) return
    try {
      await this.bm25.ensureKbIndex(kbId)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.rt.warn(`failed to warm lexical index for ${kbId}: ${message}`)
    }
  }

  scheduleWarmKbIndex(kbId: string): void {
    this.bm25.scheduleWarmKbIndex(kbId)
  }

  scheduleIdleWarmup(): void {
    this.bm25.scheduleIdleWarmup((kbId) => this.fulltext.ensureReady(kbId))
  }

  invalidateKb(kbId: string): void {
    this.bm25.invalidate(kbId)
  }

  async onKbCreated(kbId: string): Promise<void> {
    await this.fulltext.markKbCreated(kbId)
  }

  async onKbDeleted(kbId: string): Promise<void> {
    this.bm25.deleteKb(kbId)
    this.vectorSync.cancelKb(kbId)
    this.backfill.cancel(kbId)
    await this.fulltext.onKbDeleted(kbId)
    if (this.rt.vector !== undefined) {
      try {
        await this.rt.vector.clear(vectorNamespace(kbId))
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.rt.warn(`failed to clear vector namespace for deleted kb ${kbId}: ${message}`)
      }
      if (this.fulltext.usesNativeFulltext()) {
        try {
          await this.rt.vector.clear(fulltextNamespace(kbId))
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          this.rt.warn(`failed to clear fulltext namespace for deleted kb ${kbId}: ${message}`)
        }
      }
    }
  }

  shouldAutoVectorizeKb(
    kbId: string,
    totals?: KbDocumentTotals,
    alreadyVectorized?: boolean
  ): Promise<boolean> {
    return this.backfill.shouldAutoVectorizeKb(kbId, totals, alreadyVectorized)
  }

  scheduleAutoVectorBackfill(kbId: string): void {
    this.backfill.scheduleAutoVectorBackfill(kbId)
  }

  maybeScheduleAutoVectorBackfill(kbId: string): Promise<void> {
    return this.backfill.maybeScheduleAutoVectorBackfill(kbId)
  }

  scheduleSettingsBackfill(): void {
    this.backfill.scheduleSettingsBackfill()
  }

  cancelBackfill(kbId: string): void {
    this.backfill.cancel(kbId)
  }

  cancelAllBackfills(): void {
    this.backfill.cancelAll()
  }

  waitForVectorBatch(ids: readonly string[]): Promise<readonly string[]> {
    return this.backfill.waitForVectorBatch(ids)
  }

  rebuildIndex(kbId: string, hooks?: RebuildHooks): Promise<{ processed: number }> {
    return this.rebuild.rebuildIndex(kbId, hooks)
  }

  rebuildVectors(
    kbId: string,
    hooks?: RebuildHooks
  ): Promise<{ processed: number; failed: number; chunks: number }> {
    return this.rebuild.rebuildVectors(kbId, hooks)
  }

  startRebuildIndexJob(kbId: string): Promise<KbJobStarted> {
    return this.rebuild.startRebuildIndexJob(kbId)
  }

  startRebuildVectorsJob(kbId: string): Promise<KbJobStarted> {
    return this.rebuild.startRebuildVectorsJob(kbId)
  }

  embedAndUpsertChunks(
    doc: KbDocumentRow,
    chunks: readonly KbChunkRow[],
    options?: { signal?: AbortSignal | undefined }
  ): Promise<void> {
    return this.rebuild.embedAndUpsertChunks(doc, chunks, options)
  }

  writeVectorMetaJson(doc: KbDocumentRow, metaJson: string): Promise<KbDocumentRow> {
    return this.rebuild.writeVectorMetaJson(doc, metaJson)
  }

  writeVectorFlags(doc: KbDocumentRow, indexed: boolean, onlyIfChanged: boolean): Promise<void> {
    return this.rebuild.writeVectorFlags(doc, indexed, onlyIfChanged)
  }

  getBm25CacheStats(): KbBm25CacheStats {
    return this.bm25.getStats()
  }

  getVectorSyncStats(): VectorSyncStats {
    return this.vectorSync.getStats()
  }

  dispose(): void {
    this.backfill.dispose()
    this.vectorSync.dispose()
    this.bm25.dispose()
  }
}
