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

import type { VectorItem, VectorStore } from '@chatluna/vector'
import { chunkIndexText } from './chunker.ts'
import { normalizeFolderPath } from './folder-path.ts'
import type { KbStore } from './store.ts'
import { sanitizeTags } from './tags.ts'
import type { KbChunkRow, KbDocumentRow, KbVectorPayload } from './types.ts'
import { isRecord } from './unknown.ts'

export const VECTOR_SYNC_CONCURRENCY = 2
export const VECTOR_SYNC_PENDING_LIMIT = 200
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

export function vectorNamespace(kbId: string): string {
  return `kb:${kbId}`
}

export function vectorItemId(kbId: string, chunkId: string): string {
  return `kb:${kbId}:${chunkId}`
}

/**
 * Compact filterable payload: only present values are emitted so legacy readers
 * and storage size stay unaffected when a document has no folder/tags/validity.
 */
export function buildVectorPayload(doc: KbDocumentRow): KbVectorPayload {
  const folder = normalizeFolderPath(doc.folder_path)
  const tags = sanitizeTags(parseMetaJson(doc.meta_json)['tags'])
  return {
    docId: doc.id,
    ...(doc.effective_from === null || doc.effective_from === '' ? {} : { effectiveFrom: doc.effective_from }),
    ...(doc.effective_until === null || doc.effective_until === '' ? {} : { effectiveUntil: doc.effective_until }),
    kind: doc.kind,
    ...(folder === '' ? {} : { folder }),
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

/** Parse `meta_json` as an object, tolerating malformed legacy rows. */
export function parseMetaJson(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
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
  vector: VectorStore | undefined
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
  generation: number
  removeChunkIds: string[]
  vectorize: boolean
  chunkIds: string[] | undefined
}

interface DocState {
  kbId: string
  generation: number
  pending: PendingJob | undefined
  running: Promise<void> | undefined
}

interface TimeoutWaiter {
  timer: NodeJS.Timeout
  reject: (error: Error) => void
}

export class VectorSyncManager {
  private readonly store: KbStore
  private readonly vector: VectorStore | undefined
  private readonly embedTexts: VectorSyncOptions['embedTexts']
  private readonly embeddingTexts: VectorSyncOptions['embeddingTexts']
  private readonly onDocUpdated: VectorSyncOptions['onDocUpdated']
  private readonly warn: VectorSyncOptions['warn']
  private readonly runExclusive: VectorSyncOptions['runExclusive']
  private readonly timeoutMs: number
  private readonly maxBatchChunks: number
  private readonly maxBatchChars: number
  private readonly states = new Map<string, DocState>()
  private readonly pendingOrder: string[] = []
  private readonly timeouts = new Set<TimeoutWaiter>()
  private readonly capacityWaiters = new Set<() => void>()
  private pendingJobCount = 0
  private activeCount = 0
  private completedCount = 0
  private failedCount = 0
  private droppedCount = 0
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
  }

  /** Read-only queue counters for observability (`/api/kb/metrics`). */
  getStats(): VectorSyncStats {
    return {
      activeCount: this.activeCount,
      pendingCount: this.pendingJobCount,
      completedCount: this.completedCount,
      failedCount: this.failedCount,
      droppedCount: this.droppedCount
    }
  }

  /** Current queued job count (excludes running jobs); used for backpressure. */
  get pendingCount(): number {
    return this.pendingJobCount
  }

  /** Resolve once the queued job count is strictly below `limit` (or on dispose/abort). */
  waitForPendingBelow(limit: number, signal?: AbortSignal): Promise<void> {
    if (this.disposed || limit <= 0 || this.pendingJobCount < limit || signal?.aborted === true) {
      return Promise.resolve()
    }
    const { promise, resolve } = Promise.withResolvers<void>()
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      this.capacityWaiters.delete(check)
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }
    const check = (): void => {
      if (!this.disposed && this.pendingJobCount >= limit) return
      finish()
    }
    const onAbort = (): void => finish()
    this.capacityWaiters.add(check)
    signal?.addEventListener('abort', onAbort, { once: true })
    return promise
  }

  private notifyCapacity(): void {
    for (const waiter of [...this.capacityWaiters]) waiter()
  }

  /**
   * Queue (or coalesce into) the latest vector job for a document. New saves
   * replace the pending payload while preserving unexecuted removals.
   */
  schedule(job: VectorSyncJob): boolean {
    if (this.disposed || this.vector === undefined) return false
    const removeIds = (job.removeChunkIds ?? []).filter((id) => id !== '')
    const subset = job.chunkIds === undefined
      ? undefined
      : [...new Set(job.chunkIds.filter((id) => id !== ''))]
    if (subset !== undefined && subset.length === 0 && removeIds.length === 0) return true
    let state = this.states.get(job.docId)
    if (state === undefined) {
      state = { kbId: job.kbId, generation: 0, pending: undefined, running: undefined }
      this.states.set(job.docId, state)
    }
    state.kbId = job.kbId
    state.generation += 1
    const generation = state.generation
    if (state.pending !== undefined) {
      const pending = state.pending
      pending.kbId = job.kbId
      pending.generation = generation
      pending.vectorize = job.vectorize
      if (subset === undefined) {
        pending.chunkIds = undefined
      } else if (pending.chunkIds !== undefined) {
        for (const id of subset) {
          if (!pending.chunkIds.includes(id)) pending.chunkIds.push(id)
        }
      }
      for (const id of removeIds) {
        if (!pending.removeChunkIds.includes(id)) pending.removeChunkIds.push(id)
      }
      this.prunePending(job.docId, state)
    } else {
      if (this.pendingJobCount >= VECTOR_SYNC_PENDING_LIMIT) {
        this.droppedCount += 1
        this.warn(`vector sync queue full (${VECTOR_SYNC_PENDING_LIMIT}); deferring document ${job.docId}`)
        this.cleanupState(job.docId, state)
        return false
      }
      state.pending = {
        kbId: job.kbId,
        docId: job.docId,
        generation,
        removeChunkIds: [...new Set(removeIds)],
        vectorize: job.vectorize,
        chunkIds: subset
      }
      this.pendingJobCount += 1
      if (!this.pendingOrder.includes(job.docId)) this.pendingOrder.push(job.docId)
    }
    this.pump()
    return true
  }

  /** Supersede pending/in-flight work for one document (deleteDoc, new save start). */
  cancelDoc(kbId: string, docId: string): void {
    if (this.disposed) return
    const state = this.states.get(docId)
    if (state === undefined || state.kbId !== kbId) return
    state.generation += 1
    const pending = state.pending
    if (pending !== undefined) {
      pending.vectorize = false
      pending.generation = state.generation
      this.prunePending(docId, state)
    }
    this.cleanupState(docId, state)
  }

  /** Supersede pending/in-flight work for every document of a KB (deleteKb). */
  cancelKb(kbId: string): void {
    if (this.disposed) return
    for (const [docId, state] of [...this.states]) {
      if (state.kbId !== kbId) continue
      state.generation += 1
      const pending = state.pending
      if (pending !== undefined) {
        pending.vectorize = false
        pending.generation = state.generation
        this.prunePending(docId, state)
      }
      this.cleanupState(docId, state)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const waiter of [...this.timeouts]) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error('vector sync disposed'))
    }
    this.timeouts.clear()
    for (const state of this.states.values()) {
      state.generation += 1
      state.pending = undefined
    }
    this.states.clear()
    this.pendingOrder.length = 0
    this.pendingJobCount = 0
    this.activeCount = 0
    this.notifyCapacity()
  }

  private prunePending(docId: string, state: DocState): void {
    const pending = state.pending
    if (pending === undefined) return
    if (pending.vectorize || pending.removeChunkIds.length > 0) return
    state.pending = undefined
    this.pendingJobCount -= 1
    const index = this.pendingOrder.indexOf(docId)
    if (index !== -1) this.pendingOrder.splice(index, 1)
    this.notifyCapacity()
    this.cleanupState(docId, state)
  }

  private cleanupState(docId: string, state: DocState): void {
    if (state.pending !== undefined || state.running !== undefined) return
    if (this.states.get(docId) === state) this.states.delete(docId)
  }

  private pump(): void {
    if (this.disposed) return
    while (this.activeCount < VECTOR_SYNC_CONCURRENCY && this.pendingJobCount > 0) {
      const index = this.findRunnableIndex()
      if (index === -1) return
      const docId = this.pendingOrder[index]
      if (docId === undefined) {
        this.pendingOrder.splice(index, 1)
        continue
      }
      const state = this.states.get(docId)
      const job = state?.pending
      if (state === undefined || job === undefined) {
        this.pendingOrder.splice(index, 1)
        continue
      }
      state.pending = undefined
      this.pendingOrder.splice(index, 1)
      this.pendingJobCount -= 1
      this.notifyCapacity()
      this.activeCount += 1
      const task = this.runJob(state, job)
      state.running = task
      task.then(
        () => {
          this.finishJob(docId, state, task)
        },
        () => {
          this.finishJob(docId, state, task)
        }
      )
    }
  }

  private findRunnableIndex(): number {
    for (let index = 0; index < this.pendingOrder.length; index += 1) {
      const docId = this.pendingOrder[index]
      if (docId === undefined) continue
      const state = this.states.get(docId)
      if (state !== undefined && state.pending !== undefined && state.running === undefined) return index
    }
    return -1
  }

  private finishJob(docId: string, state: DocState, task: Promise<void>): void {
    if (state.running === task) state.running = undefined
    if (this.activeCount > 0) this.activeCount -= 1
    this.cleanupState(docId, state)
    this.pump()
  }

  private isCurrent(state: DocState, job: PendingJob): boolean {
    return !this.disposed && state.generation === job.generation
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
    state: DocState,
    job: PendingJob,
    doc: KbDocumentRow,
    texts: readonly string[]
  ): Promise<number[][] | undefined> {
    const batches = this.planBatches(texts)
    const embeddings: number[][] = new Array<number[]>(texts.length)
    for (const batch of batches) {
      if (!this.isCurrent(state, job)) return undefined
      const batchTexts = batch.map((index) => texts[index] ?? '')
      const vectors = await this.raceTimeout(
        'vector embed',
        this.embedTexts(job.kbId, doc, batchTexts),
        this.embedTimeoutFor(batchTexts.length)
      )
      if (!this.isCurrent(state, job)) return undefined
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

  private async runJob(state: DocState, job: PendingJob): Promise<void> {
    try {
      await this.executeJob(state, job)
      if (!this.disposed) this.completedCount += 1
    } catch (error) {
      if (this.disposed) return
      const message = error instanceof Error ? error.message : String(error)
      this.warn(`vector sync failed for document ${job.docId}: ${message}`)
      this.failedCount += 1
    }
  }

  private async executeJob(state: DocState, job: PendingJob): Promise<void> {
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
    if (!job.vectorize || !this.isCurrent(state, job)) return

    const doc = await this.store.getDocument(job.docId)
    if (!this.isCurrent(state, job)) return
    if (doc === undefined || doc.kb_id !== job.kbId || isInlineChild(doc)) return
    if (job.chunkIds !== undefined) {
      await this.executeChunkJob(state, job, doc, job.chunkIds)
      return
    }
    const meta = parseMetaJson(doc.meta_json)
    if (meta['vectorPending'] !== true) return

    const chunks = await this.store.listChunks(doc.id)
    if (!this.isCurrent(state, job)) return
    if (chunks.length === 0) {
      let updated: KbDocumentRow | undefined
      await this.runExclusive(job.kbId, async () => {
        if (this.disposed || !this.isCurrent(state, job)) return
        const currentDoc = await this.store.getDocument(doc.id)
        if (this.disposed || !this.isCurrent(state, job)) return
        if (currentDoc === undefined || currentDoc.kb_id !== job.kbId || isInlineChild(currentDoc)) return
        const currentMeta = parseMetaJson(currentDoc.meta_json)
        if (currentMeta['vectorPending'] !== true) return
        const currentChunks = await this.store.listChunks(currentDoc.id)
        if (this.disposed || !this.isCurrent(state, job) || currentChunks.length > 0) return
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
      if (updated !== undefined && !this.disposed && this.isCurrent(state, job)) {
        this.onDocUpdated(job.kbId, updated)
      }
      return
    }

    const texts = await this.buildEmbeddingTexts(job.kbId, doc, chunks)
    if (!this.isCurrent(state, job)) return
    const embeddings = await this.embedTextsBatched(state, job, doc, texts)
    if (embeddings === undefined || !this.isCurrent(state, job)) return

    const latest = await this.store.getDocument(doc.id)
    if (!this.isCurrent(state, job)) return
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
    if (!this.isCurrent(state, job)) {
      await this.cleanupUpsertedVectors(job.kbId, job.docId, chunkIds)
      return
    }

    let removeUpserted = false
    await this.runExclusive(job.kbId, async () => {
      if (this.disposed) return
      if (!this.isCurrent(state, job)) {
        removeUpserted = true
        return
      }
      const after = await this.store.getDocument(doc.id)
      if (this.disposed) return
      if (after === undefined || after.kb_id !== job.kbId || isInlineChild(after) || !this.isCurrent(state, job)) {
        removeUpserted = true
        return
      }
      const currentChunks = await this.store.listChunks(after.id)
      if (this.disposed) return
      if (
        !this.isCurrent(state, job) ||
        currentChunks.length !== chunks.length ||
        currentChunks.some((chunk, index) => chunk.id !== chunks[index]?.id)
      ) {
        removeUpserted = true
        return
      }
      const afterMeta = parseMetaJson(after.meta_json)
      if (afterMeta['vectorPending'] !== true || !this.isCurrent(state, job)) {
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
    state: DocState,
    job: PendingJob,
    doc: KbDocumentRow,
    chunkIds: readonly string[]
  ): Promise<void> {
    const vector = this.vector
    if (vector === undefined) return
    const wanted = new Set(chunkIds)
    const chunks = (await this.store.listChunks(doc.id)).filter((chunk) => wanted.has(chunk.id))
    if (!this.isCurrent(state, job)) return
    if (chunks.length === 0) return

    const texts = await this.buildEmbeddingTexts(job.kbId, doc, chunks)
    if (!this.isCurrent(state, job)) return
    const embeddings = await this.embedTextsBatched(state, job, doc, texts)
    if (embeddings === undefined || !this.isCurrent(state, job)) return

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
    if (!this.isCurrent(state, job)) {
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
