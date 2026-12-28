/**
 * Bounded background vector synchronization for edited documents.
 *
 * Invariants:
 * - At most VECTOR_SYNC_CONCURRENCY documents run at once; at most
 *   VECTOR_SYNC_PENDING_LIMIT documents wait in the pending queue.
 * - Every save bumps the per-document generation; stale tasks never write
 *   metadata or leave their just-upserted vectors behind.
 * - Old vectors are removed only for chunk IDs the previous row reported as
 *   indexed; missing IDs are never guessed.
 * - Upstream embed/upsert/remove calls are bounded by a timeout and every
 *   background failure is logged, never thrown to the caller or unhandled.
 */

import type { VectorItem } from '@chatluna/vector'
import { chunkIndexText } from '../infra/chunker.ts'
import { VECTOR_SYNC_PENDING_LIMIT } from '../infra/constants.ts'
import { normalizeFolderPath } from '../infra/folder-path.ts'
import { parseMetaJson, vectorItemId, vectorNamespace } from '../infra/meta.ts'
import { KeyedCoalescingQueue } from '../runtime/queue.ts'
import type { KeyedQueueExecution } from '../runtime/queue.ts'
import type { KbStore } from '../runtime/store.ts'
import { sanitizeTags } from '../infra/tags.ts'
import type { KbChunkRow, KbDocumentRow, KbVectorPayload, KbVectorStore } from '../types.ts'
import { isRecord } from '../infra/unknown.ts'
import { folderAncestorsOf } from './vector-filter.ts'

export { parseMetaJson, vectorItemId, vectorNamespace, VECTOR_SYNC_PENDING_LIMIT }

export const VECTOR_SYNC_CONCURRENCY = 2
export const VECTOR_SYNC_MAX_BATCH_CHUNKS = 64
export const VECTOR_SYNC_MAX_BATCH_CHARS = 64_000
export const VECTOR_SYNC_MAX_BATCH_CHUNKS_HARD_LIMIT = 512
export const VECTOR_SYNC_MAX_UPSERT_ITEMS = 256
const VECTOR_SYNC_TIMEOUT_MS = 30_000
const VECTOR_SYNC_MAX_EMBED_TIMEOUT_MS = 180_000
const VECTOR_SYNC_MAX_UPSERT_TIMEOUT_MS = 120_000
const EMBED_TEXT_MAX_CHARS = 4000

function clampBatchLimit(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

/**
 * Compact filterable payload: only present values are emitted so legacy readers
 * and storage size stay unaffected when a document has no folder/tags/validity.
 */
export function buildVectorPayload(doc: KbDocumentRow): KbVectorPayload {
  const folder = normalizeFolderPath(doc.folder_path)
  const folderAncestors = folderAncestorsOf(folder)
  const tags = sanitizeTags(parseMetaJson(doc.meta_json)['tags'])
  return {
    docId: doc.id,
    ...(doc.effective_from === null || doc.effective_from === '' ? {} : { effectiveFrom: doc.effective_from }),
    ...(doc.effective_until === null || doc.effective_until === '' ? {} : { effectiveUntil: doc.effective_until }),
    kind: doc.kind,
    ...(folder === '' ? {} : { folder, folderAncestors }),
    ...(tags.length === 0 ? {} : { tags })
  }
}

/** Text vector payload from a document-level base payload (reuse across a doc's chunks). */
export function buildTextVectorPayloadFrom(
  base: KbVectorPayload,
  doc: KbDocumentRow,
  chunk: { chunk_index: number }
): KbVectorPayload {
  return {
    ...base,
    docKind: doc.kind,
    chunkIndex: chunk.chunk_index,
    matchSource: 'text',
    embedMode: 'text'
  }
}

/** Text vector payload with multimodal provenance fields for hit routing. */
export function buildTextVectorPayload(doc: KbDocumentRow, chunk: { chunk_index: number }): KbVectorPayload {
  return buildTextVectorPayloadFrom(buildVectorPayload(doc), doc, chunk)
}

function clipEmbeddingText(text: string): string {
  if (text.length <= EMBED_TEXT_MAX_CHARS) return text
  return `${text.slice(0, EMBED_TEXT_MAX_CHARS - 1)}…`
}

function embeddingText(chunk: KbChunkRow): string {
  return clipEmbeddingText(chunkIndexText(chunk.context_prefix, chunk.content))
}

/** Inline child images have no standalone vectors; standalone images and audio do. */
function isInlineChild(doc: KbDocumentRow): boolean {
  return doc.kind === 'image' && doc.parent_doc_id !== null && doc.parent_doc_id !== ''
}

export interface VectorSyncOptions {
  store: KbStore
  vector: KbVectorStore | undefined
  embedTexts: (kbId: string, doc: KbDocumentRow, texts: readonly string[]) => Promise<number[][]>
  /** Asset-aware index text per chunk; defaults to context prefix + content. */
  embeddingTexts?:
    | ((kbId: string, doc: KbDocumentRow, chunks: readonly KbChunkRow[]) => Promise<readonly string[]>)
    | undefined
  onDocUpdated: (kbId: string, doc: KbDocumentRow) => void
  warn: (message: string) => void
  /** Serialize metadata commits with foreground per-KB mutations. */
  runExclusive: (kbId: string, task: () => Promise<void>) => Promise<void>
  /** Max chunks per embed call; clamped to [1, 512]. */
  maxBatchChunks?: number | undefined
  /** Max total embedding text chars per embed call. */
  maxBatchChars?: number | undefined
  /** Base per-call timeout; widened for larger batches. */
  timeoutMs?: number | undefined
}

export interface VectorSyncStats {
  activeCount: number
  pendingCount: number
  completedCount: number
  failedCount: number
  droppedCount: number
}

export interface VectorSyncJob {
  kbId: string
  docId: string
  /** Exact chunk IDs whose vectors exist from the previous row; empty when unknown. */
  removeChunkIds?: readonly string[] | undefined
  /** When false the task only removes known old vectors and never embeds. */
  vectorize: boolean
  /** When present only these chunk ids are embedded/upserted; meta flags are preserved. */
  chunkIds?: readonly string[] | undefined
}

interface PendingJob {
  kbId: string
  docId: string
  removeChunkIds: string[]
  vectorize: boolean
  chunkIds: string[] | undefined
}

interface TimeoutWaiter {
  timer: NodeJS.Timeout
  reject: (error: Error) => void
}

export class VectorSyncManager {
  private readonly store: KbStore
  private readonly vector: KbVectorStore | undefined
  private readonly embedTexts: VectorSyncOptions['embedTexts']
  private readonly embeddingTexts: VectorSyncOptions['embeddingTexts']
  private readonly onDocUpdated: VectorSyncOptions['onDocUpdated']
  private readonly warn: VectorSyncOptions['warn']
  private readonly runExclusive: VectorSyncOptions['runExclusive']
  private readonly timeoutMs: number
  private readonly maxBatchChunks: number
  private readonly maxBatchChars: number
  private readonly queue: KeyedCoalescingQueue<PendingJob>
  private readonly timeouts = new Set<TimeoutWaiter>()
  private disposed = false

  constructor(options: VectorSyncOptions) {
    this.store = options.store
    this.vector = options.vector
    this.embedTexts = options.embedTexts
    this.embeddingTexts = options.embeddingTexts
    this.onDocUpdated = options.onDocUpdated
    this.warn = options.warn
    this.runExclusive = options.runExclusive
    this.maxBatchChunks = clampBatchLimit(
      options.maxBatchChunks,
      VECTOR_SYNC_MAX_BATCH_CHUNKS,
      1,
      VECTOR_SYNC_MAX_BATCH_CHUNKS_HARD_LIMIT
    )
    const maxChars = options.maxBatchChars
    this.maxBatchChars = maxChars === undefined || !Number.isFinite(maxChars)
      ? VECTOR_SYNC_MAX_BATCH_CHARS
      : Math.max(1, Math.trunc(maxChars))
    this.timeoutMs = clampBatchLimit(options.timeoutMs, VECTOR_SYNC_TIMEOUT_MS, 1, VECTOR_SYNC_MAX_EMBED_TIMEOUT_MS)
    this.queue = new KeyedCoalescingQueue<PendingJob>({
      keyOf: (job) => job.docId,
      groupOf: (job) => job.kbId,
      concurrency: VECTOR_SYNC_CONCURRENCY,
      pendingLimit: VECTOR_SYNC_PENDING_LIMIT,
      coalescePending: (existing, incoming) => {
        const mergedChunkIds =
          incoming.chunkIds === undefined || existing.chunkIds === undefined
            ? undefined
            : [...new Set([...existing.chunkIds, ...incoming.chunkIds])]
        const mergedRemovals = [...new Set([...existing.removeChunkIds, ...incoming.removeChunkIds])]
        if (!incoming.vectorize && mergedRemovals.length === 0) return 'drop'
        return {
          kbId: incoming.kbId,
          docId: incoming.docId,
          removeChunkIds: mergedRemovals,
          vectorize: incoming.vectorize,
          chunkIds: mergedChunkIds
        }
      },
      onActiveDuplicate: () => 'enqueue',
      execute: (job, execution) => this.executeJob(job, execution),
      onError: (job, error) => {
        if (this.disposed) return
        const message = error instanceof Error ? error.message : String(error)
        this.warn(`vector sync failed for document ${job.docId}: ${message}`)
      },
      onOverflow: (job) => {
        this.warn(`vector sync queue full (${VECTOR_SYNC_PENDING_LIMIT}); deferring document ${job.docId}`)
      },
      warn: (message) => this.warn(message)
    })
  }

  /** Read-only queue counters for observability (`/api/kb/metrics`). */
  getStats(): VectorSyncStats {
    return {
      activeCount: this.queue.activeCount,
      pendingCount: this.queue.pendingCount,
      completedCount: this.queue.completedCount,
      failedCount: this.queue.failedCount,
      droppedCount: this.queue.droppedCount
    }
  }

  /** Current queued job count (excludes running jobs); used for backpressure. */
  get pendingCount(): number {
    return this.queue.pendingCount
  }

  /** Read-only state size accessor for idle-state assertions in tests. */
  get states(): { readonly size: number } {
    return { size: this.queue.stateCount }
  }

  /** Resolve once the queued job count is strictly below `limit` (or on dispose/abort). */
  waitForPendingBelow(limit: number, signal?: AbortSignal): Promise<void> {
    return this.queue.waitForPendingBelow(limit, signal)
  }

  /**
   * Queue (or coalesce into) the latest vector job for a document. New saves
   * replace the pending payload while preserving unexecuted removals.
   */
  schedule(job: VectorSyncJob): boolean {
    if (this.disposed || this.vector === undefined) return false
    const removeIds = [...new Set((job.removeChunkIds ?? []).filter((id) => id !== ''))]
    const subset = job.chunkIds === undefined
      ? undefined
      : [...new Set(job.chunkIds.filter((id) => id !== ''))]
    if (subset !== undefined && subset.length === 0 && removeIds.length === 0) return true
    return this.queue.schedule({
      kbId: job.kbId,
      docId: job.docId,
      removeChunkIds: removeIds,
      vectorize: job.vectorize,
      chunkIds: subset
    })
  }

  /** Supersede pending/in-flight work for one document (deleteDoc, new save start). */
  cancelDoc(kbId: string, docId: string): void {
    if (this.disposed) return
    this.queue.modifyPending(
      docId,
      (pending) => {
        if (pending.removeChunkIds.length === 0) return undefined
        return { ...pending, vectorize: false }
      },
      { group: kbId }
    )
  }

  /** Supersede pending/in-flight work for every document of a KB (deleteKb). */
  cancelKb(kbId: string): void {
    if (this.disposed) return
    this.queue.modifyPendingByGroup(kbId, (pending) => {
      if (pending.removeChunkIds.length === 0) return undefined
      return { ...pending, vectorize: false }
    })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const waiter of [...this.timeouts]) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error('vector sync disposed'))
    }
    this.timeouts.clear()
    this.queue.dispose()
  }

  private raceTimeout<T>(label: string, promise: Promise<T>, timeoutMs = this.timeoutMs): Promise<T> {
    const { promise: raced, resolve, reject } = Promise.withResolvers<T>()
    const waiter: TimeoutWaiter = {
      timer: setTimeout(() => {
        this.timeouts.delete(waiter)
        reject(new Error(`${label} timed out after ${timeoutMs}ms`))
      }, timeoutMs),
      reject
    }
    this.timeouts.add(waiter)
    promise.then(
      (value) => {
        if (!this.timeouts.delete(waiter)) return
        clearTimeout(waiter.timer)
        resolve(value)
      },
      (error: unknown) => {
        if (!this.timeouts.delete(waiter)) return
        clearTimeout(waiter.timer)
        reject(error)
      }
    )
    return raced
  }

  private embedTimeoutFor(batchChunks: number): number {
    return Math.min(
      VECTOR_SYNC_MAX_EMBED_TIMEOUT_MS,
      this.timeoutMs + Math.max(0, batchChunks) * 500
    )
  }

  private upsertTimeoutFor(itemCount: number): number {
    return Math.min(
      VECTOR_SYNC_MAX_UPSERT_TIMEOUT_MS,
      this.timeoutMs + Math.min(itemCount, VECTOR_SYNC_MAX_BATCH_CHUNKS_HARD_LIMIT) * 50
    )
  }

  /** Split chunk positions into bounded batches by count and total text chars. */
  private planBatches(texts: readonly string[]): number[][] {
    const batches: number[][] = []
    let current: number[] = []
    let chars = 0
    for (let index = 0; index < texts.length; index += 1) {
      const length = (texts[index] ?? '').length
      if (
        current.length > 0 &&
        (current.length >= this.maxBatchChunks || chars + length > this.maxBatchChars)
      ) {
        batches.push(current)
        current = []
        chars = 0
      }
      current.push(index)
      chars += length
    }
    if (current.length > 0) batches.push(current)
    return batches
  }

  /**
   * Embed a document's texts in bounded batches; returns embeddings aligned to
   * `texts`, or undefined when the job was superseded mid-way.
   */
  private async embedTextsBatched(
    execution: KeyedQueueExecution,
    job: PendingJob,
    doc: KbDocumentRow,
    texts: readonly string[]
  ): Promise<number[][] | undefined> {
    const batches = this.planBatches(texts)
    const embeddings: number[][] = new Array<number[]>(texts.length)
    for (const batch of batches) {
      if (!execution.isCurrent()) return undefined
      const batchTexts = batch.map((index) => texts[index] ?? '')
      const vectors = await this.raceTimeout(
        'vector embed',
        this.embedTexts(job.kbId, doc, batchTexts),
        this.embedTimeoutFor(batchTexts.length)
      )
      if (!execution.isCurrent()) return undefined
      if (vectors.length !== batch.length) throw new Error('missing embedding for chunk')
      for (let local = 0; local < batch.length; local += 1) {
        const position = batch[local]
        const vector = vectors[local]
        if (position === undefined || vector === undefined) throw new Error('missing embedding for chunk')
        embeddings[position] = vector
      }
    }
    return embeddings
  }

  /** Upsert items in bounded slices; large documents never exceed provider limits. */
  private async upsertItemsBatched(kbId: string, items: readonly VectorItem[]): Promise<void> {
    const vector = this.vector
    if (vector === undefined || items.length === 0) return
    for (let offset = 0; offset < items.length; offset += VECTOR_SYNC_MAX_UPSERT_ITEMS) {
      const slice = items.slice(offset, offset + VECTOR_SYNC_MAX_UPSERT_ITEMS)
      await this.raceTimeout(
        'vector upsert',
        vector.upsert(vectorNamespace(kbId), slice),
        this.upsertTimeoutFor(slice.length)
      )
    }
  }

  private async removeVectors(kbId: string, chunkIds: readonly string[]): Promise<void> {
    const vector = this.vector
    if (vector === undefined || chunkIds.length === 0) return
    const ids = [...new Set(chunkIds)].map((chunkId) => vectorItemId(kbId, chunkId))
    await this.raceTimeout('vector remove', vector.remove(vectorNamespace(kbId), ids))
  }

  private async removeUpsertedQuietly(kbId: string, chunkIds: readonly string[]): Promise<void> {
    try {
      await this.removeVectors(kbId, chunkIds)
    } catch (error) {
      if (this.disposed) return
      const message = error instanceof Error ? error.message : String(error)
      this.warn(`vector cleanup failed for ${kbId}: ${message}`)
    }
  }

  /**
   * Remove vectors from a stale job unless the document still holds exactly the
   * same chunk ids (rebuild or a newer save owns those vector ids now).
   */
  private async cleanupUpsertedVectors(
    kbId: string,
    docId: string,
    chunkIds: readonly string[]
  ): Promise<void> {
    if (chunkIds.length === 0) return
    // Hold the per-KB lock across the DB check and the removal so a rebuild cannot
    // slip in between; callers invoke this outside runExclusive.
    await this.runExclusive(kbId, async () => {
      if (this.disposed) return
      try {
        const doc = await this.store.getDocument(docId)
        if (doc !== undefined && doc.kb_id === kbId && !isInlineChild(doc)) {
          const currentMeta = parseMetaJson(doc.meta_json)
          if (currentMeta['vectorPending'] !== true) {
            const currentChunks = await this.store.listChunks(docId)
            const currentIds = new Set(currentChunks.map((chunk) => chunk.id))
            const staleIds = new Set(chunkIds)
            if (
              currentIds.size === staleIds.size &&
              chunkIds.every((id) => currentIds.has(id))
            ) {
              return
            }
          }
        }
      } catch (error) {
        if (this.disposed) return
        const message = error instanceof Error ? error.message : String(error)
        this.warn(`vector cleanup check failed for ${kbId}; keeping vectors: ${message}`)
        return
      }
      if (this.disposed) return
      await this.removeUpsertedQuietly(kbId, chunkIds)
    })
  }

  private async executeJob(job: PendingJob, execution: KeyedQueueExecution): Promise<void> {
    const vector = this.vector
    if (vector === undefined) return
    if (job.removeChunkIds.length > 0) {
      try {
        await this.removeVectors(job.kbId, job.removeChunkIds)
      } catch (error) {
        if (this.disposed) return
        const message = error instanceof Error ? error.message : String(error)
        this.warn(`vector removal failed for ${job.kbId}; continuing with document ${job.docId}: ${message}`)
      }
    }
    if (!job.vectorize || !execution.isCurrent()) return

    const doc = await this.store.getDocument(job.docId)
    if (!execution.isCurrent()) return
    if (doc === undefined || doc.kb_id !== job.kbId || isInlineChild(doc)) return
    if (job.chunkIds !== undefined) {
      await this.executeChunkJob(execution, job, doc, job.chunkIds)
      return
    }
    const meta = parseMetaJson(doc.meta_json)
    if (meta['vectorPending'] !== true) return

    const chunks = await this.store.listChunks(doc.id)
    if (!execution.isCurrent()) return
    if (chunks.length === 0) {
      let updated: KbDocumentRow | undefined
      await this.runExclusive(job.kbId, async () => {
        if (this.disposed || !execution.isCurrent()) return
        const currentDoc = await this.store.getDocument(doc.id)
        if (this.disposed || !execution.isCurrent()) return
        if (currentDoc === undefined || currentDoc.kb_id !== job.kbId || isInlineChild(currentDoc)) return
        const currentMeta = parseMetaJson(currentDoc.meta_json)
        if (currentMeta['vectorPending'] !== true) return
        const currentChunks = await this.store.listChunks(currentDoc.id)
        if (this.disposed || !execution.isCurrent() || currentChunks.length > 0) return
        currentMeta['vectorIndexed'] = false
        delete currentMeta['vectorPending']
        try {
          const result = await this.store.updateDocument(currentDoc.id, {
            meta_json: JSON.stringify(currentMeta)
          })
          if (result !== undefined) updated = result
        } catch (error) {
          if (this.disposed) return
          const message = error instanceof Error ? error.message : String(error)
          this.warn(`failed to clear pending vector state for document ${currentDoc.id}: ${message}`)
        }
      })
      if (updated !== undefined && !this.disposed && execution.isCurrent()) {
        this.onDocUpdated(job.kbId, updated)
      }
      return
    }

    const texts = await this.buildEmbeddingTexts(job.kbId, doc, chunks)
    if (!execution.isCurrent()) return
    const embeddings = await this.embedTextsBatched(execution, job, doc, texts)
    if (embeddings === undefined || !execution.isCurrent()) return

    const latest = await this.store.getDocument(doc.id)
    if (!execution.isCurrent()) return
    if (latest === undefined || latest.kb_id !== job.kbId || isInlineChild(latest)) return
    const latestMeta = parseMetaJson(latest.meta_json)
    if (latestMeta['vectorPending'] !== true) return

    const basePayload = buildVectorPayload(latest)
    const items: VectorItem[] = []
    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index]
      const embedding = embeddings[index]
      if (chunk === undefined || embedding === undefined) throw new Error('missing embedding for chunk')
      items.push({
        id: vectorItemId(job.kbId, chunk.id),
        embedding,
        payload: buildTextVectorPayloadFrom(basePayload, latest, chunk)
      })
    }
    await this.upsertItemsBatched(job.kbId, items)

    const chunkIds = chunks.map((chunk) => chunk.id)
    if (this.disposed) return
    if (!execution.isCurrent()) {
      await this.cleanupUpsertedVectors(job.kbId, job.docId, chunkIds)
      return
    }

    let removeUpserted = false
    await this.runExclusive(job.kbId, async () => {
      if (this.disposed) return
      if (!execution.isCurrent()) {
        removeUpserted = true
        return
      }
      const after = await this.store.getDocument(doc.id)
      if (this.disposed) return
      if (after === undefined || after.kb_id !== job.kbId || isInlineChild(after) || !execution.isCurrent()) {
        removeUpserted = true
        return
      }
      const currentChunks = await this.store.listChunks(after.id)
      if (this.disposed) return
      if (
        !execution.isCurrent() ||
        currentChunks.length !== chunks.length ||
        currentChunks.some((chunk, index) => chunk.id !== chunks[index]?.id)
      ) {
        removeUpserted = true
        return
      }
      const afterMeta = parseMetaJson(after.meta_json)
      if (afterMeta['vectorPending'] !== true || !execution.isCurrent()) {
        removeUpserted = true
        return
      }
      afterMeta['vectorIndexed'] = true
      delete afterMeta['vectorPending']
      let finalDoc: KbDocumentRow | undefined
      try {
        finalDoc = await this.store.updateDocument(after.id, { meta_json: JSON.stringify(afterMeta) })
      } catch (error) {
        if (this.disposed) return
        const message = error instanceof Error ? error.message : String(error)
        this.warn(`failed to persist vector index state for document ${after.id}: ${message}`)
        removeUpserted = true
        return
      }
      if (finalDoc !== undefined) this.onDocUpdated(job.kbId, finalDoc)
      else removeUpserted = true
    })
    if (removeUpserted && !this.disposed) await this.cleanupUpsertedVectors(job.kbId, job.docId, chunkIds)
  }

  private async buildEmbeddingTexts(
    kbId: string,
    doc: KbDocumentRow,
    chunks: readonly KbChunkRow[]
  ): Promise<string[]> {
    if (this.embeddingTexts === undefined) return chunks.map(embeddingText)
    const texts = await this.embeddingTexts(kbId, doc, chunks)
    if (texts.length !== chunks.length) throw new Error('embedding text count mismatch')
    return texts.map(clipEmbeddingText)
  }

  /** Chunk-scoped re-embed/upsert for existing vectors; never changes vector flags. */
  private async executeChunkJob(
    execution: KeyedQueueExecution,
    job: PendingJob,
    doc: KbDocumentRow,
    chunkIds: readonly string[]
  ): Promise<void> {
    const vector = this.vector
    if (vector === undefined) return
    const wanted = new Set(chunkIds)
    const chunks = (await this.store.listChunks(doc.id)).filter((chunk) => wanted.has(chunk.id))
    if (!execution.isCurrent()) return
    if (chunks.length === 0) return

    const texts = await this.buildEmbeddingTexts(job.kbId, doc, chunks)
    if (!execution.isCurrent()) return
    const embeddings = await this.embedTextsBatched(execution, job, doc, texts)
    if (embeddings === undefined || !execution.isCurrent()) return

    const basePayload = buildVectorPayload(doc)
    const items: VectorItem[] = []
    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index]
      const embedding = embeddings[index]
      if (chunk === undefined || embedding === undefined) throw new Error('missing embedding for chunk')
      items.push({
        id: vectorItemId(job.kbId, chunk.id),
        embedding,
        payload: buildTextVectorPayloadFrom(basePayload, doc, chunk)
      })
    }
    await this.upsertItemsBatched(job.kbId, items)
    if (this.disposed) return
    const upsertedIds = chunks.map((chunk) => chunk.id)
    if (!execution.isCurrent()) {
      await this.cleanupStaleChunkVectors(job.kbId, job.docId, upsertedIds)
      return
    }
    await this.runExclusive(job.kbId, async () => {
      if (this.disposed) return
      try {
        const after = await this.store.getDocument(job.docId)
        if (after === undefined || after.kb_id !== job.kbId || isInlineChild(after)) {
          await this.removeUpsertedQuietly(job.kbId, upsertedIds)
          return
        }
        const currentIds = new Set((await this.store.listChunks(after.id)).map((chunk) => chunk.id))
        const missing = upsertedIds.filter((id) => !currentIds.has(id))
        if (missing.length > 0) await this.removeUpsertedQuietly(job.kbId, missing)
      } catch (error) {
        if (this.disposed) return
        const message = error instanceof Error ? error.message : String(error)
        this.warn(`chunk vector cleanup failed for ${job.kbId}: ${message}`)
      }
    })
  }

  /** Remove upserted chunk vectors only when the current document no longer contains those chunk ids. */
  private async cleanupStaleChunkVectors(
    kbId: string,
    docId: string,
    upsertedIds: readonly string[]
  ): Promise<void> {
    if (upsertedIds.length === 0) return
    await this.runExclusive(kbId, async () => {
      if (this.disposed) return
      try {
        const doc = await this.store.getDocument(docId)
        if (doc !== undefined && doc.kb_id === kbId && !isInlineChild(doc)) {
          const currentIds = new Set((await this.store.listChunks(docId)).map((chunk) => chunk.id))
          const missing = upsertedIds.filter((id) => !currentIds.has(id))
          if (missing.length === 0) return
          await this.removeUpsertedQuietly(kbId, missing)
          return
        }
      } catch (error) {
        if (this.disposed) return
        const message = error instanceof Error ? error.message : String(error)
        this.warn(`stale chunk vector cleanup check failed for ${kbId}: ${message}`)
        return
      }
      await this.removeUpsertedQuietly(kbId, upsertedIds)
    })
  }
}
