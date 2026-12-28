/**
 * Full-index and vector-only rebuild pipelines, job wrappers, and chunk-level
 * vector upsert / flag persistence helpers.
 *
 * Layer: `index/` — depends ONLY on `../types.ts`, `../infra/*`,
 * `../runtime/*`, and sibling `index/*`.
 */

import type { VectorItem } from '@chatluna/vector'
import { chunkIndexTextFromContent } from '../infra/chunker.ts'
import {
  EMBED_TEXT_LIMIT_CHARS,
  REBUILD_VECTOR_BATCH_CHARS_EG2,
  REBUILD_VECTOR_BATCH_CHARS_FALLBACK,
  REBUILD_VECTOR_BATCH_CHUNKS_EG2,
  REBUILD_VECTOR_BATCH_CHUNKS_FALLBACK,
  REBUILD_VECTOR_BATCH_CHUNKS_HARD_CAP,
  REBUILD_VECTOR_CONCURRENCY_EG2,
  REBUILD_VECTOR_CONCURRENCY_FALLBACK,
  REBUILD_VECTOR_FAILURE_LIMIT,
  REBUILD_VECTOR_PIPELINE_DEPTH
} from '../infra/constants.ts'
import {
  abortError,
  clipText,
  commentStrippedForDoc,
  isInlineImageAsset,
  isVectorIndexed,
  metaObject,
  parseMetaJson,
  redactAndClip,
  throwIfAborted,
  validateEmbeddingVectors,
  vectorItemId,
  vectorNamespace
} from '../infra/meta.ts'
import { InvalidArgumentError } from '../infra/policy/acl.ts'
import type { KbJobContext } from '../runtime/job-manager.ts'
import type { KbRuntime } from '../runtime/kb-runtime.ts'
import { persistVectorPayloadV2Kbs } from '../runtime/settings.ts'
import type {
  KbChunkRow,
  KbDocumentRow,
  KbJobStarted,
  KbVectorPayload
} from '../types.ts'
import type { KbBackfillManager } from './backfill.ts'
import type { KbBm25CacheManager } from './bm25-cache.ts'
import type { KbFulltextManager } from './fulltext.ts'
import type {
  KbRebuildExternalHooks,
  KbRebuildVectorFailure,
  RebuildDocState,
  RebuildHooks,
  RebuildVectorBatch,
  RebuildVectorItem
} from './types.ts'
import {
  buildTextVectorPayloadFrom,
  buildVectorPayload,
  type VectorSyncManager
} from './vector-sync.ts'

export type EmbeddingTextsForChunksFn = (
  kbId: string,
  doc: KbDocumentRow,
  chunks: readonly KbChunkRow[],
  strippedByChunkId?: ReadonlyMap<string, string>
) => Promise<readonly string[]>

export class KbRebuildManager {
  private readonly rt: KbRuntime
  private readonly bm25: KbBm25CacheManager
  private readonly fulltext: KbFulltextManager
  private readonly vectorSync: VectorSyncManager
  private readonly backfill: KbBackfillManager
  private readonly embeddingTextsForChunks: EmbeddingTextsForChunksFn
  readonly externalHooks: KbRebuildExternalHooks = {}

  constructor(
    rt: KbRuntime,
    bm25: KbBm25CacheManager,
    fulltext: KbFulltextManager,
    vectorSync: VectorSyncManager,
    backfill: KbBackfillManager,
    embeddingTextsForChunks: EmbeddingTextsForChunksFn
  ) {
    this.rt = rt
    this.bm25 = bm25
    this.fulltext = fulltext
    this.vectorSync = vectorSync
    this.backfill = backfill
    this.embeddingTextsForChunks = embeddingTextsForChunks
  }

  async rebuildIndex(kbId: string, hooks?: RebuildHooks): Promise<{ processed: number }> {
    const signal = hooks?.signal
    const onProgress = hooks?.onProgress
    return this.rt.enqueueKb(kbId, async () => {
      throwIfAborted(signal)
      this.vectorSync.cancelKb(kbId)
      this.backfill.cancel(kbId)
      this.rt.vectorizedKbs.delete(kbId)
      this.bm25.invalidate(kbId)
      let skipVectorRemove = true
      let namespaceCleared = false
      if (this.rt.vector !== undefined) {
        try {
          await this.rt.vector.clear(vectorNamespace(kbId))
          namespaceCleared = true
        } catch (error) {
          skipVectorRemove = false
          const message = error instanceof Error ? error.message : String(error)
          this.rt.warn(`vector namespace clear failed for ${kbId}; falling back to per-document removal: ${message}`)
        }
      }
      throwIfAborted(signal)
      const docs = await this.rt.store.listDocuments(kbId)
      const targets = docs.filter((doc) => !isInlineImageAsset(doc))
      targets.sort((left, right) => left.created_at - right.created_at || left.id.localeCompare(right.id))
      const total = targets.length
      onProgress?.({ current: 0, total, message: '开始重建索引' })
      if (namespaceCleared || this.rt.vector === undefined) {
        for (let index = 0; index < targets.length; index += 1) {
          throwIfAborted(signal)
          const doc = targets[index]
          if (doc === undefined || !isVectorIndexed(doc)) continue
          const meta = { ...parseMetaJson(doc.meta_json), vectorIndexed: false }
          const metaJson = JSON.stringify(meta)
          try {
            targets[index] = await this.writeVectorMetaJson(doc, metaJson)
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            this.rt.warn(`failed to reset vector state for document ${doc.id}: ${message}`)
            targets[index] = { ...doc, meta_json: metaJson }
          }
        }
      }
      let processed = 0
      let vectorFailures = 0
      const ftRebuild = this.fulltext.usesNativeFulltext()
      if (ftRebuild) {
        await this.fulltext.resetForRebuild(kbId)
      }
      if (this.rt.vectorPayloadV2Kbs.delete(kbId)) await persistVectorPayloadV2Kbs(this.rt)
      try {
        for (let index = 0; index < targets.length; index += 1) {
          throwIfAborted(signal)
          const doc = targets[index]
          if (doc === undefined) continue
          const existingChunks = await this.rt.store.listChunks(doc.id)
          throwIfAborted(signal)
          if (doc.status === 'completed' && existingChunks.length > 0) {
            try {
              await this.embedAndUpsertChunks(doc, existingChunks, { signal })
              await this.scheduleInlineDirectAfterRebuild(kbId, doc)
            } catch (error) {
              if (signal?.aborted === true) throw abortError()
              vectorFailures += 1
              const message = error instanceof Error ? error.message : String(error)
              this.rt.warn(`vector rebuild failed for document ${doc.id}: ${message}`)
              await this.resetVectorFlagsAfterFailure(doc)
              await this.scheduleInlineDirectAfterRebuild(kbId, doc)
            }
            processed += 1
            onProgress?.({ current: index + 1, total, message: doc.title })
            continue
          }
          if (doc.kind === 'image' || doc.kind === 'audio') {
            onProgress?.({ current: index + 1, total, message: doc.title })
            continue
          }
          if (this.externalHooks.reparseDocument !== undefined) {
            await this.externalHooks.reparseDocument(doc, {
              skipVectorRemove,
              vectorize: 'inline',
              ...(signal === undefined ? {} : { signal })
            })
          }
          processed += 1
          onProgress?.({ current: index + 1, total, message: doc.title })
        }
        if (!this.rt.isDisposed) {
          try {
            if (ftRebuild) await this.fulltext.syncKbFromDb(kbId)
            else if (processed > 0) await this.bm25.ensureKbIndex(kbId)
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            this.rt.warn(`failed to warm lexical index for ${kbId}: ${message}`)
          }
        }
        if (this.rt.vector !== undefined && namespaceCleared && vectorFailures === 0) {
          this.rt.vectorPayloadV2Kbs.add(kbId)
          await persistVectorPayloadV2Kbs(this.rt)
        }
        return { processed }
      } catch (error) {
        if (ftRebuild && !this.rt.isDisposed && signal?.aborted !== true) {
          await this.fulltext.syncKbFromDb(kbId).catch(() => undefined)
        }
        throw error
      }
    })
  }

  private rebuildVectorBatchLimits(): { chunks: number; chars: number } {
    const fastNode = this.rt.settings.vectorEngineMode === 'eg2' &&
      this.rt.eg2Router.getStatus().nodeB.online === true
    const chunks = fastNode ? REBUILD_VECTOR_BATCH_CHUNKS_EG2 : REBUILD_VECTOR_BATCH_CHUNKS_FALLBACK
    return {
      chunks: Math.min(REBUILD_VECTOR_BATCH_CHUNKS_HARD_CAP, chunks),
      chars: fastNode ? REBUILD_VECTOR_BATCH_CHARS_EG2 : REBUILD_VECTOR_BATCH_CHARS_FALLBACK
    }
  }

  private rebuildVectorConcurrency(): number {
    const fastNode = this.rt.settings.vectorEngineMode === 'eg2' &&
      this.rt.eg2Router.getStatus().nodeB.online === true
    return fastNode ? REBUILD_VECTOR_CONCURRENCY_EG2 : REBUILD_VECTOR_CONCURRENCY_FALLBACK
  }

  private async embedRebuildTexts(kbId: string, items: readonly RebuildVectorItem[]): Promise<number[][]> {
    if (items.length === 0) return []
    if (this.rt.settings.vectorEngineMode === 'eg2') {
      const raw = await this.rt.eg2Router.embedDocuments(
        items.map((item) => ({ text: item.text, title: item.doc.title }))
      )
      return validateEmbeddingVectors(raw, items.length)
    }
    return this.rt.embedTexts(items.map((item) => item.text), kbId, { role: 'document' })
  }

  async rebuildVectors(
    kbId: string,
    hooks?: RebuildHooks
  ): Promise<{ processed: number; failed: number; chunks: number }> {
    const signal = hooks?.signal
    const onProgress = hooks?.onProgress
    const onFailure = hooks?.onFailure
    return this.rt.enqueueKb(kbId, async () => {
      throwIfAborted(signal)
      this.vectorSync.cancelKb(kbId)
      this.backfill.cancel(kbId)
      this.rt.vectorizedKbs.delete(kbId)
      const vector = this.rt.vector
      if (vector === undefined || !this.rt.canEmbedTextForKb(kbId)) {
        onProgress?.({ current: 0, total: 0, message: '未配置向量服务' })
        return { processed: 0, failed: 0, chunks: 0 }
      }
      const namespace = vectorNamespace(kbId)
      try {
        await vector.clear(namespace)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.rt.warn(`vector namespace clear failed for ${kbId} during vector rebuild: ${message}`)
        throw error
      }
      if (this.rt.vectorPayloadV2Kbs.delete(kbId)) await persistVectorPayloadV2Kbs(this.rt)
      throwIfAborted(signal)
      const docs = (await this.rt.store.listDocuments(kbId)).filter((doc) => !isInlineImageAsset(doc))
      const total = docs.length
      onProgress?.({ current: 0, total, message: '开始重建向量索引' })

      const limits = this.rebuildVectorBatchLimits()
      const workerCount = Math.min(this.rebuildVectorConcurrency(), Math.max(1, docs.length))
      const docStates = new Map<string, RebuildDocState>()
      const settledDocs = new Set<string>()
      let processed = 0
      let failed = 0
      let chunkTotal = 0
      let settled = 0
      const markSettled = (doc: KbDocumentRow, outcome: 'processed' | 'failed' | 'empty'): void => {
        if (settledDocs.has(doc.id)) return
        settledDocs.add(doc.id)
        if (outcome === 'processed') processed += 1
        else if (outcome === 'failed') failed += 1
        settled += 1
        onProgress?.({ current: settled, total, message: doc.title, chunks: chunkTotal })
      }
      const removeVectorIdsQuietly = async (chunkIds: readonly string[]): Promise<void> => {
        if (chunkIds.length === 0) return
        const ids = [...new Set(chunkIds)].map((chunkId) => vectorItemId(kbId, chunkId))
        try {
          await vector.remove(namespace, ids)
        } catch (error) {
          if (this.rt.isDisposed) return
          const message = error instanceof Error ? error.message : String(error)
          this.rt.warn(`vector rebuild cleanup failed for ${kbId}: ${message}`)
        }
      }
      const failDoc = async (doc: KbDocumentRow, reasonError: unknown): Promise<void> => {
        const state = docStates.get(doc.id)
        if (state?.failed === true || settledDocs.has(doc.id)) return
        let trackedChunkIds: string[] = []
        if (state !== undefined) {
          state.failed = true
          trackedChunkIds = state.upsertedChunkIds.splice(0, state.upsertedChunkIds.length)
        }
        if (trackedChunkIds.length > 0) await removeVectorIdsQuietly(trackedChunkIds)
        const rawReason = reasonError instanceof Error ? reasonError.message : String(reasonError)
        const reason = redactAndClip(rawReason, 300)
        this.rt.warn(`vector rebuild failed for document ${doc.id} (${doc.title}): ${reason}`)
        try {
          onFailure?.({ docId: doc.id, title: doc.title, reason })
        } catch {
          // progress consumers must never break the rebuild
        }
        await this.resetVectorFlagsAfterFailure(doc)
        await this.scheduleInlineDirectAfterRebuild(kbId, doc)
        markSettled(doc, 'failed')
      }

      const queue: RebuildVectorBatch[] = []
      const pullWaiters: (() => void)[] = []
      const pushWaiters: (() => void)[] = []
      let closed = false
      let fatalError: unknown = undefined
      const closeQueue = (): void => {
        closed = true
        while (pullWaiters.length > 0) pullWaiters.shift()?.()
        while (pushWaiters.length > 0) pushWaiters.shift()?.()
      }
      const failRun = (error: unknown): void => {
        if (fatalError === undefined) fatalError = error
        closeQueue()
      }
      const pushBatch = async (batch: RebuildVectorBatch): Promise<void> => {
        while (queue.length >= REBUILD_VECTOR_PIPELINE_DEPTH && fatalError === undefined) {
          throwIfAborted(signal)
          const { promise, resolve } = Promise.withResolvers<void>()
          pushWaiters.push(resolve)
          await promise
        }
        if (fatalError !== undefined) return
        throwIfAborted(signal)
        queue.push(batch)
        pullWaiters.shift()?.()
      }
      const nextBatch = async (): Promise<RebuildVectorBatch | undefined> => {
        for (;;) {
          if (fatalError !== undefined) return undefined
          const item = queue.shift()
          if (item !== undefined) {
            pushWaiters.shift()?.()
            return item
          }
          if (closed) return undefined
          const { promise, resolve } = Promise.withResolvers<void>()
          pullWaiters.push(resolve)
          await promise
          if (signal?.aborted === true) return undefined
        }
      }

      const upsertItems = async (items: readonly RebuildVectorItem[]): Promise<RebuildVectorItem[]> => {
        throwIfAborted(signal)
        const live = items.filter((item) => docStates.get(item.doc.id)?.failed !== true)
        if (live.length === 0) return []
        const embeddings = await this.embedRebuildTexts(kbId, live)
        if (embeddings.length !== live.length) throw new Error('missing embedding for chunk')
        throwIfAborted(signal)
        const vectorItems: VectorItem[] = []
        const upserted: RebuildVectorItem[] = []
        const basePayloadByDocId = new Map<string, KbVectorPayload>()
        for (let index = 0; index < live.length; index += 1) {
          const item = live[index]
          const embedding = embeddings[index]
          if (item === undefined || embedding === undefined) throw new Error('missing embedding for chunk')
          if (docStates.get(item.doc.id)?.failed === true || settledDocs.has(item.doc.id)) continue
          let basePayload = basePayloadByDocId.get(item.doc.id)
          if (basePayload === undefined) {
            basePayload = buildVectorPayload(item.doc)
            basePayloadByDocId.set(item.doc.id, basePayload)
          }
          vectorItems.push({
            id: vectorItemId(kbId, item.chunk.id),
            embedding,
            payload: buildTextVectorPayloadFrom(basePayload, item.doc, item.chunk)
          })
          upserted.push(item)
        }
        if (vectorItems.length === 0) return []
        await vector.upsert(namespace, vectorItems)
        throwIfAborted(signal)
        return upserted
      }
      const recordUpserted = async (items: readonly RebuildVectorItem[]): Promise<void> => {
        const completedDocs = new Set<string>()
        const orphanChunkIds: string[] = []
        for (const item of items) {
          const state = docStates.get(item.doc.id)
          if (state === undefined) continue
          if (state.failed || settledDocs.has(item.doc.id)) {
            orphanChunkIds.push(item.chunk.id)
            continue
          }
          state.upsertedChunkIds.push(item.chunk.id)
          state.upsertedChunks += 1
          if (state.upsertedChunks >= state.totalChunks) completedDocs.add(item.doc.id)
        }
        if (orphanChunkIds.length > 0) await removeVectorIdsQuietly(orphanChunkIds)
        for (const docId of completedDocs) {
          const state = docStates.get(docId)
          if (state === undefined || state.failed || settledDocs.has(docId)) continue
          try {
            throwIfAborted(signal)
            await this.writeVectorFlags(state.doc, true, false)
            if (state.failed) {
              await this.resetVectorFlagsAfterFailure(state.doc)
              continue
            }
            this.rt.vectorizedKbs.add(kbId)
            await this.scheduleInlineDirectAfterRebuild(kbId, state.doc)
            chunkTotal += state.totalChunks
            markSettled(state.doc, 'processed')
          } catch (error) {
            throwIfAborted(signal)
            await failDoc(state.doc, error)
          }
        }
      }
      const processItems = async (items: readonly RebuildVectorItem[]): Promise<void> => {
        const upserted = await upsertItems(items)
        if (upserted.length > 0) await recordUpserted(upserted)
      }
      const processBatch = async (batch: RebuildVectorBatch): Promise<void> => {
        throwIfAborted(signal)
        const live = batch.items.filter((item) => docStates.get(item.doc.id)?.failed !== true)
        if (live.length === 0) return
        try {
          await processItems(live)
          return
        } catch {
          throwIfAborted(signal)
        }
        const groups = new Map<string, RebuildVectorItem[]>()
        for (const item of live) {
          const existing = groups.get(item.doc.id)
          if (existing === undefined) groups.set(item.doc.id, [item])
          else existing.push(item)
        }
        for (const group of groups.values()) {
          throwIfAborted(signal)
          const doc = group[0]?.doc
          if (doc === undefined || docStates.get(doc.id)?.failed === true || settledDocs.has(doc.id)) continue
          try {
            await processItems(group)
          } catch (docError) {
            throwIfAborted(signal)
            await failDoc(doc, docError)
          }
        }
      }
      const runWorker = async (): Promise<void> => {
        for (;;) {
          const batch = await nextBatch()
          if (batch === undefined) return
          try {
            await processBatch(batch)
          } catch (error) {
            failRun(error)
            return
          }
        }
      }
      const workers: Promise<void>[] = []
      for (let index = 0; index < workerCount; index += 1) workers.push(runWorker())

      try {
        const current: RebuildVectorItem[] = []
        let currentChars = 0
        const flush = async (): Promise<void> => {
          if (current.length === 0) return
          const batch: RebuildVectorBatch = { items: current.splice(0, current.length) }
          currentChars = 0
          await pushBatch(batch)
        }
        for (const doc of docs) {
          if (fatalError !== undefined) break
          throwIfAborted(signal)
          let chunks: KbChunkRow[]
          try {
            chunks = await this.rt.store.listChunks(doc.id)
          } catch (error) {
            throwIfAborted(signal)
            await failDoc(doc, error)
            continue
          }
          throwIfAborted(signal)
          if (chunks.length === 0) {
            try {
              throwIfAborted(signal)
              await this.writeVectorFlags(doc, false, true)
              markSettled(doc, 'empty')
            } catch (error) {
              throwIfAborted(signal)
              await failDoc(doc, error)
            }
            continue
          }
          const docMeta = metaObject(doc.meta_json)
          const standaloneDirect =
            (doc.kind === 'image' || doc.kind === 'audio') && docMeta['directMultimodal'] === true
          if (standaloneDirect) {
            try {
              await this.embedAndUpsertChunks(doc, chunks, { signal })
              await this.scheduleInlineDirectAfterRebuild(kbId, doc)
              chunkTotal += chunks.length
              markSettled(doc, 'processed')
            } catch (error) {
              throwIfAborted(signal)
              await failDoc(doc, error)
            }
            continue
          }
          try {
            const strippedByChunkId = commentStrippedForDoc(doc, chunks)
            const rawTexts = await this.embeddingTextsForChunks(kbId, doc, chunks, strippedByChunkId)
            throwIfAborted(signal)
            if (rawTexts.length !== chunks.length) throw new Error('embedding text count mismatch')
            docStates.set(doc.id, {
              doc,
              totalChunks: chunks.length,
              upsertedChunks: 0,
              upsertedChunkIds: [],
              failed: false
            })
            for (let index = 0; index < chunks.length; index += 1) {
              const chunk = chunks[index]
              if (chunk === undefined) continue
              const text = clipText(rawTexts[index] ?? '', EMBED_TEXT_LIMIT_CHARS)
              if (
                current.length > 0 &&
                (current.length >= limits.chunks || currentChars + text.length > limits.chars)
              ) {
                await flush()
                if (fatalError !== undefined) break
              }
              current.push({ doc, chunk, text })
              currentChars += text.length
            }
          } catch (error) {
            throwIfAborted(signal)
            await failDoc(doc, error)
          }
        }
        await flush()
        closeQueue()
        await Promise.all(workers)
        if (fatalError !== undefined) throw fatalError
      } catch (error) {
        closeQueue()
        await Promise.all(workers)
        throw error
      }
      if (failed === 0 && processed > 0) {
        this.rt.vectorPayloadV2Kbs.add(kbId)
        await persistVectorPayloadV2Kbs(this.rt)
      }
      return { processed, failed, chunks: chunkTotal }
    })
  }

  async startRebuildIndexJob(kbId: string): Promise<KbJobStarted> {
    const trimmed = kbId.trim()
    const kb = this.rt.effectiveKb(trimmed)
    if (kb === undefined) throw new InvalidArgumentError('knowledge base not found')
    const view = this.rt.jobs.create({
      kind: 'rebuild_index',
      kbId: trimmed,
      title: `重建索引：${kb.name}`,
      run: async (ctx: KbJobContext): Promise<Record<string, unknown>> => {
        const result = await this.rebuildIndex(trimmed, {
          signal: ctx.signal,
          onProgress: (update) => {
            ctx.progress(update)
          }
        })
        return { ...result }
      }
    })
    return { jobId: view.id }
  }

  async startRebuildVectorsJob(kbId: string): Promise<KbJobStarted> {
    const trimmed = kbId.trim()
    const kb = this.rt.effectiveKb(trimmed)
    if (kb === undefined) throw new InvalidArgumentError('knowledge base not found')
    const view = this.rt.jobs.create({
      kind: 'rebuild_vectors',
      kbId: trimmed,
      title: `重建向量索引：${kb.name}`,
      run: async (ctx: KbJobContext): Promise<Record<string, unknown>> => {
        const failedItems: KbRebuildVectorFailure[] = []
        const result = await this.rebuildVectors(trimmed, {
          signal: ctx.signal,
          onProgress: (update) => {
            ctx.progress(update)
          },
          onFailure: (failure) => {
            if (failedItems.length < REBUILD_VECTOR_FAILURE_LIMIT) failedItems.push(failure)
            ctx.progress({ failedItem: failure })
          }
        })
        const payload: Record<string, unknown> = { ...result }
        if (failedItems.length > 0) payload['failedItems'] = failedItems
        return payload
      }
    })
    return { jobId: view.id }
  }

  async writeVectorMetaJson(doc: KbDocumentRow, metaJson: string): Promise<KbDocumentRow> {
    const latest = await this.rt.store.getDocument(doc.id)
    const base = latest ?? doc
    const nextDoc: KbDocumentRow = { ...base, meta_json: metaJson }
    const saved = await this.rt.store.upsertDocument(nextDoc)
    this.bm25.notifyDocMutated()
    this.bm25.setWarmCachedDoc(base.kb_id, saved)
    return saved
  }

  async writeVectorFlags(doc: KbDocumentRow, indexed: boolean, onlyIfChanged: boolean): Promise<void> {
    const current = parseMetaJson(doc.meta_json)
    const hasPending = Object.hasOwn(current, 'vectorPending')
    if (onlyIfChanged && current['vectorIndexed'] === indexed && !hasPending) return
    const next: Record<string, unknown> = { ...current, vectorIndexed: indexed }
    delete next['vectorPending']
    await this.writeVectorMetaJson(doc, JSON.stringify(next))
  }

  private async resetVectorFlagsAfterFailure(doc: KbDocumentRow): Promise<void> {
    try {
      const current = parseMetaJson(doc.meta_json)
      const directStandalone =
        (doc.kind === 'image' || doc.kind === 'audio') &&
        !isInlineImageAsset(doc) &&
        current['directMultimodal'] === true
      const next: Record<string, unknown> = { ...current, vectorIndexed: false }
      delete next['vectorPending']
      if (directStandalone) next['multimodalEmbedPending'] = true
      await this.writeVectorMetaJson(doc, JSON.stringify(next))
      if (directStandalone) this.externalHooks.maybeScheduleMultimodalRecoveryNow?.()
    } catch (updateError) {
      const message = updateError instanceof Error ? updateError.message : String(updateError)
      this.rt.warn(`failed to reset vector state for document ${doc.id}: ${message}`)
    }
  }

  private async scheduleInlineDirectAfterRebuild(kbId: string, doc: KbDocumentRow): Promise<void> {
    if (this.rt.isDisposed || this.rt.vector === undefined) return
    if (doc.kind === 'image' || doc.kind === 'audio') return
    if (!this.rt.directMultimodalActive(kbId)) return
    const hasChildren = await this.externalHooks.docHasDirectInlineChildren?.(doc.id)
    if (hasChildren === true) this.externalHooks.scheduleInlineDirect?.(kbId, doc.id)
  }

  async embedAndUpsertChunks(
    doc: KbDocumentRow,
    chunks: readonly KbChunkRow[],
    options: { signal?: AbortSignal | undefined } = {}
  ): Promise<void> {
    const signal = options.signal
    const vector = this.rt.vector
    if (vector === undefined || !this.rt.canEmbedTextForKb(doc.kb_id)) {
      throwIfAborted(signal)
      await this.writeVectorFlags(doc, false, true)
      return
    }
    if ((doc.kind === 'image' || doc.kind === 'audio') && metaObject(doc.meta_json)['directMultimodal'] === true) {
      const buildDirect = this.externalHooks.buildStandaloneDirectItems
      if (buildDirect === undefined) throw new Error('direct multimodal embed builder unavailable')
      const outcome = await buildDirect(doc, chunks)
      if (!outcome.ok) throw new Error(outcome.message)
      throwIfAborted(signal)
      await vector.upsert(vectorNamespace(doc.kb_id), outcome.items)
      throwIfAborted(signal)
      if (this.externalHooks.writeDocMetaNow !== undefined) {
        await this.externalHooks.writeDocMetaNow(doc.kb_id, doc.id, (meta) => {
          meta['vectorIndexed'] = true
          delete meta['vectorPending']
          delete meta['multimodalEmbedPending']
          delete meta['multimodalPendingChunkIds']
          return true
        })
      }
      this.rt.vectorizedKbs.add(doc.kb_id)
      return
    }
    const namespace = vectorNamespace(doc.kb_id)
    const strippedByChunkId = commentStrippedForDoc(doc, chunks)
    const limits = this.rebuildVectorBatchLimits()
    const basePayload = buildVectorPayload(doc)
    let cursor = 0
    while (cursor < chunks.length) {
      throwIfAborted(signal)
      const batch: KbChunkRow[] = []
      let batchChars = 0
      while (cursor < chunks.length && batch.length < limits.chunks) {
        const chunk = chunks[cursor]
        if (chunk === undefined) {
          cursor += 1
          continue
        }
        const indexContent = strippedByChunkId.get(chunk.id) ?? chunk.content
        const length = clipText(chunkIndexTextFromContent(chunk.context_prefix, indexContent), EMBED_TEXT_LIMIT_CHARS).length
        if (batch.length > 0 && batchChars + length > limits.chars) break
        batch.push(chunk)
        batchChars += length
        cursor += 1
      }
      const rawTexts = await this.embeddingTextsForChunks(doc.kb_id, doc, batch, strippedByChunkId)
      throwIfAborted(signal)
      const texts = rawTexts.map((text) => clipText(text, EMBED_TEXT_LIMIT_CHARS))
      const embeddings = await this.rt.embedTexts(texts, doc.kb_id, { role: 'document', title: doc.title })
      throwIfAborted(signal)
      const items: VectorItem[] = batch.map((chunk, index) => {
        const embedding = embeddings[index]
        if (embedding === undefined) throw new Error('missing embedding for chunk')
        return {
          id: vectorItemId(doc.kb_id, chunk.id),
          embedding,
          payload: buildTextVectorPayloadFrom(basePayload, doc, chunk)
        }
      })
      await vector.upsert(namespace, items)
    }
    throwIfAborted(signal)
    await this.writeVectorFlags(doc, true, false)
    this.rt.vectorizedKbs.add(doc.kb_id)
  }
}
