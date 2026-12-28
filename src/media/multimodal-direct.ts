/**
 * EG2 direct multimodal indexing, inline-image combined embedding queue,
 * pending-scan cache, and Node B recovery pipeline.
 *
 * Extracted from KbService to keep multimodal queue concurrency, generation
 * guards, overflow persistence, and Node B recovery isolated and auditable.
 */

import type { VectorItem } from '@chatluna/vector'
import { buildMetaJson } from '../document/helpers.ts'
import {
  applyDocMetadataToCache,
  commitDocumentChunks,
  type KbDocumentWriteContext
} from '../document/write-tx.ts'
import { buildVectorPayload } from '../index/vector-sync.ts'
import { chunkIndexTextFromContent } from '../infra/chunker.ts'
import {
  MAX_MULTIMODAL_PENDING_DOCS,
  MAX_MULTIMODAL_QUEUE,
  MULTIMODAL_PENDING_SCAN_TTL_MS
} from '../infra/constants.ts'
import {
  commentStrippedForDoc,
  isInlineImageAsset,
  isUntranscribedDirectMedia,
  isVectorIndexed,
  metaObject,
  parseMetaJson,
  vectorItemId,
  vectorNamespace
} from '../infra/meta.ts'
import { refreshKbMeta } from '../runtime/catalog.ts'
import type { Eg2RouterStatus } from '../runtime/embed-router.ts'
import { KeyedCoalescingQueue } from '../runtime/queue.ts'
import { ensureSettingsLoaded } from '../runtime/settings.ts'
import type {
  KbChunkDraft,
  KbChunkRow,
  KbDocKind,
  KbDocumentRow,
  KbEg2NodeStatusView,
  KbEg2PendingStatsView,
  KbEg2StatusView,
  KbEmbedInput,
  KbTocEntry,
  KbVectorPayload,
  KbVisionMeta
} from '../types.ts'
import {
  inlineChildNeedsDirect,
  isNodeBOfflineError,
  visionMetaOf
} from './helpers.ts'
import {
  extractWavSlice,
  parseWavInfo,
  planWavSlices,
  type WavSlicePlan
} from './parsers/audio-wav.ts'
import type { MultimodalInlineJob } from './types.ts'

export function directImageVisionMetaOf(
  now: number,
  options: { tags?: readonly string[] | undefined; prior?: KbVisionMeta | undefined } = {}
): KbVisionMeta {
  const prior = options.prior
  const failed = prior?.status === 'failed'
  return visionMetaOf({
    description: '',
    tags: options.tags ?? prior?.tags,
    source: prior?.source ?? 'vision',
    status: failed ? 'failed' : 'untranscribed',
    updatedAt: now,
    ...(prior?.model === undefined ? {} : { model: prior.model }),
    ...(failed && prior?.error !== undefined ? { error: prior.error } : {})
  })
}

export function markDirectMediaMetaRecord(meta: Record<string, unknown>): void {
  meta['embedMode'] = 'native_multimodal'
  meta['directMultimodal'] = true
  meta['vectorIndexed'] = false
  delete meta['vectorPending']
  delete meta['multimodalEmbedPending']
  delete meta['multimodalPendingChunkIds']
}

export class KbMultimodalDirectManager {
  readonly queue: KeyedCoalescingQueue<MultimodalInlineJob>
  /** Manual/test active handle; pauses inline pumping while held. */
  multimodalRunning: Promise<void> | undefined

  private readonly generations = new Map<string, number>()
  private readonly recoveringDocs = new Set<string>()
  private readonly overflowTasks = new Set<Promise<void>>()
  private recoverRunning: Promise<void> | undefined
  private recoverQueued = false
  private recoverActive = false
  private pendingScan: { at: number; ids: ReadonlySet<string> } | undefined
  private readonly docTx: KbDocumentWriteContext
  private readonly options: {
    readonly store: KbDocumentWriteContext['rt']['store']
    readonly vector: KbDocumentWriteContext['rt']['vector']
    readonly eg2Router: KbDocumentWriteContext['rt']['eg2Router']
    readonly vectorSync: KbDocumentWriteContext['index']['vectorSync']
    readonly vectorizedKbs: Set<string>
    readonly now: () => number
    readonly isDisposed: () => boolean
    readonly ensureSettingsLoaded: () => Promise<void>
    readonly getSettings: () => KbDocumentWriteContext['rt']['settings']
    readonly refreshKbMeta: () => Promise<void>
    readonly effectiveKb: KbDocumentWriteContext['rt']['effectiveKb']
    readonly directMultimodalActive: KbDocumentWriteContext['rt']['directMultimodalActive']
    readonly enqueueKb: KbDocumentWriteContext['rt']['enqueueKb']
    readonly applyDocMetadataToCache: (doc: KbDocumentRow) => void
    readonly applyDeletionToCache: (kbId: string, docs: readonly KbDocumentRow[], chunkIds: readonly string[]) => void
    readonly removeVectorsSafely: (kbId: string, chunkIds: readonly string[]) => Promise<void>
    readonly waitForVectorBatch: (ids: readonly string[]) => Promise<readonly string[]>
    readonly runInlineDirectJob?: ((kbId: string, docId: string) => Promise<void>) | undefined
    readonly warn: (message: string) => void
  }

  constructor(
    docTx: KbDocumentWriteContext,
    runInlineDirectJob?: (kbId: string, docId: string) => Promise<void>
  ) {
    this.docTx = docTx
    this.options = {
      store: docTx.rt.store,
      vector: docTx.rt.vector,
      eg2Router: docTx.rt.eg2Router,
      vectorSync: docTx.index.vectorSync,
      vectorizedKbs: docTx.rt.vectorizedKbs,
      now: docTx.rt.now,
      isDisposed: () => docTx.rt.isDisposed,
      ensureSettingsLoaded: () => ensureSettingsLoaded(docTx.rt),
      getSettings: () => docTx.rt.settings,
      refreshKbMeta: () => refreshKbMeta(docTx.rt),
      effectiveKb: (kbId) => docTx.rt.effectiveKb(kbId),
      directMultimodalActive: (kbId) => docTx.rt.directMultimodalActive(kbId),
      enqueueKb: (kbId, task) => docTx.rt.enqueueKb(kbId, task),
      applyDocMetadataToCache: (doc) => applyDocMetadataToCache(docTx, doc),
      applyDeletionToCache: (kbId, docs, chunkIds) => docTx.index.bm25.applyDeletion(kbId, docs, chunkIds),
      removeVectorsSafely: (kbId, chunkIds) => docTx.index.removeVectorsSafely(kbId, chunkIds),
      waitForVectorBatch: (ids) => docTx.index.waitForVectorBatch(ids),
      runInlineDirectJob,
      warn: (message) => docTx.rt.warn(message)
    }
    this.queue = new KeyedCoalescingQueue<MultimodalInlineJob>({
      keyOf: (job) => job.docId,
      groupOf: (job) => job.kbId,
      concurrency: () => this.directConcurrency(),
      pendingLimit: MAX_MULTIMODAL_QUEUE,
      pendingLimitIncludesActive: true,
      canStart: () =>
        !this.recoverActive &&
        this.recoverRunning === undefined &&
        this.multimodalRunning === undefined,
      coalescePending: () => 'ignore',
      onActiveDuplicate: () => 'enqueue',
      execute: (job) =>
        this.options.runInlineDirectJob !== undefined
          ? this.options.runInlineDirectJob(job.kbId, job.docId)
          : this.executeInlineDirectJob(job.kbId, job.docId),
      onError: (job, error, cancelled) => {
        if (cancelled || this.options.isDisposed()) return
        const message = error instanceof Error ? error.message : String(error)
        this.options.warn(`inline multimodal embedding failed for document ${job.docId}: ${message}`)
      },
      onOverflow: (job) => {
        this.options.warn(`multimodal recovery queue full (${MAX_MULTIMODAL_QUEUE}); deferring document ${job.docId}`)
        this.persistInlinePendingForOverflow(job.kbId, job.docId)
      },
      onDrained: () => this.maybeStartRecovery(),
      warn: (message) => this.options.warn(message)
    })
  }

  invalidatePendingScan(): void {
    this.pendingScan = undefined
  }

  activeSlotCount(): number {
    return (
      this.queue.activeCount +
      (this.multimodalRunning === undefined ? 0 : 1) +
      (this.recoverActive ? 1 : 0)
    )
  }

  async eg2StatusView(status: Eg2RouterStatus): Promise<KbEg2StatusView> {
    const settings = this.options.getSettings()
    const single = settings.eg2Topology === 'single'
    const nodeBView: KbEg2NodeStatusView = {
      online: status.nodeB.online,
      latencyMs: status.nodeB.latencyMs,
      checkedAt: status.nodeB.checkedAt,
      cooldownUntil: status.nodeB.cooldownUntil
    }
    const nodeAView: KbEg2NodeStatusView = single
      ? {
          online: nodeBView.online,
          latencyMs: nodeBView.latencyMs,
          checkedAt: nodeBView.checkedAt,
          cooldownUntil: null
        }
      : {
          online: status.nodeA.online,
          latencyMs: status.nodeA.latencyMs,
          checkedAt: status.nodeA.checkedAt,
          cooldownUntil: null
        }
    return {
      nodeA: nodeAView,
      nodeB: nodeBView,
      pending: await this.eg2PendingStatsView(),
      apiKeyConfigured: settings.eg2ApiKey !== ''
    }
  }

  private async eg2PendingStatsView(): Promise<KbEg2PendingStatsView> {
    const liveDocs = new Set<string>()
    for (const docId of this.queue.liveKeys()) liveDocs.add(docId)
    for (const docId of this.recoveringDocs) liveDocs.add(docId)
    if (!this.options.isDisposed()) {
      for (const docId of await this.pendingMultimodalDocScan()) liveDocs.add(docId)
    }
    return {
      active: this.activeSlotCount(),
      queued: this.queue.pendingCount,
      pendingDocs: liveDocs.size,
      recoverQueued: this.recoverQueued
    }
  }

  /** Scan completed docs for `multimodalEmbedPending` with a short TTL and bounded result set. */
  private async pendingMultimodalDocScan(): Promise<ReadonlySet<string>> {
    const now = this.options.now()
    const cached = this.pendingScan
    if (cached !== undefined && now >= cached.at && now - cached.at < MULTIMODAL_PENDING_SCAN_TTL_MS) {
      return cached.ids
    }
    const ids = new Set<string>()
    try {
      const rows = await this.options.store.listPendingMultimodalDocuments(MAX_MULTIMODAL_PENDING_DOCS)
      for (const row of rows) {
        if (ids.size >= MAX_MULTIMODAL_PENDING_DOCS) break
        if (metaObject(row.meta_json)['multimodalEmbedPending'] === true) ids.add(row.id)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.options.warn(`pending multimodal status scan failed: ${message}`)
    }
    this.pendingScan = { at: this.options.now(), ids }
    return ids
  }

  private generationOf(docId: string): number {
    return this.generations.get(docId) ?? 0
  }

  private bumpGeneration(docId: string): number {
    const next = this.generationOf(docId) + 1
    this.generations.set(docId, next)
    return next
  }

  private releaseGeneration(docId: string, generation: number): void {
    // A cancellation may have bumped the generation while this job was running; once the
    // single serial worker for this document ends and no pending rerun is queued, clear it.
    if (this.generationOf(docId) === generation || !this.queue.hasPending(docId)) {
      this.generations.delete(docId)
    }
  }

  cancelForDoc(docId: string): void {
    const active = this.queue.isBusy(docId) || this.recoveringDocs.has(docId)
    if (active) this.bumpGeneration(docId)
    this.queue.cancelKey(docId)
    if (!this.queue.isBusy(docId) && !this.recoveringDocs.has(docId)) {
      this.generations.delete(docId)
    }
  }

  cancelForKb(kbId: string): void {
    const targetDocs = this.queue.liveKeys(kbId)
    for (const docId of targetDocs) {
      this.bumpGeneration(docId)
    }
    this.queue.cancelGroup(kbId)
    for (const docId of targetDocs) {
      if (!this.queue.isBusy(docId) && !this.recoveringDocs.has(docId)) {
        this.generations.delete(docId)
      }
    }
  }

  /** Observable bounded-queue state for diagnostics and tests. */
  getQueueState(): {
    queued: number
    running: boolean
    active: number
    recovering: boolean
    recoverQueued: boolean
    generations: number
    recoveringDocs: number
  } {
    return {
      queued: this.queue.pendingCount,
      running: this.activeSlotCount() > 0,
      active: this.activeSlotCount(),
      recovering: this.recoverActive,
      recoverQueued: this.recoverQueued,
      generations: this.generations.size,
      recoveringDocs: this.recoveringDocs.size
    }
  }

  private directVectorPayload(
    doc: KbDocumentRow,
    chunk: KbChunkRow,
    embedMode: 'native_multimodal' | 'combined_multimodal',
    extra: { docKind?: KbDocKind | undefined; audioStartSec?: number | undefined; audioEndSec?: number | undefined } = {},
    basePayload: KbVectorPayload = buildVectorPayload(doc)
  ): KbVectorPayload {
    return {
      ...basePayload,
      docKind: extra.docKind ?? doc.kind,
      chunkIndex: chunk.chunk_index,
      matchSource: 'multimodal_vector',
      embedMode,
      directMultimodal: true,
      ...(extra.audioStartSec === undefined ? {} : { audioStartSec: extra.audioStartSec }),
      ...(extra.audioEndSec === undefined ? {} : { audioEndSec: extra.audioEndSec })
    }
  }

  private async embedDirectInput(
    input: KbEmbedInput
  ): Promise<{ ok: true; vector: number[] } | { ok: false; offline: boolean; message: string }> {
    try {
      return { ok: true, vector: await this.options.eg2Router.embedMultimodal(input) }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, offline: isNodeBOfflineError(error), message }
    }
  }

  /** Embed a standalone direct image/audio document's anchor chunks from its stored blob. */
  async buildStandaloneDirectItems(
    doc: KbDocumentRow,
    chunks: readonly KbChunkRow[]
  ): Promise<
    | { ok: true; items: VectorItem[] }
    | { ok: false; offline: boolean; message: string }
  > {
    if (chunks.length === 0) return { ok: false, offline: false, message: 'document has no anchor chunks' }
    const bytes = await this.options.store.readBlob(doc.storage_id)
    if (bytes === undefined || bytes.byteLength === 0) {
      return { ok: false, offline: false, message: 'stored media blob is missing' }
    }
    const items: VectorItem[] = []
    const basePayload = buildVectorPayload(doc)
    if (doc.kind === 'image') {
      const chunk = chunks[0]
      if (chunk === undefined) return { ok: false, offline: false, message: 'missing image anchor chunk' }
      const outcome = await this.embedDirectInput({ image: { bytes, mime: doc.mime } })
      if (!outcome.ok) return outcome
      items.push({
        id: vectorItemId(doc.kb_id, chunk.id),
        embedding: outcome.vector,
        payload: this.directVectorPayload(doc, chunk, 'native_multimodal', {}, basePayload)
      })
      return { ok: true, items }
    }
    if (doc.kind === 'audio') {
      const info = parseWavInfo(bytes)
      const plans: WavSlicePlan[] | undefined = info === undefined ? undefined : planWavSlices(info)
      if (info === undefined || plans === undefined) {
        return { ok: false, offline: false, message: 'unsupported direct audio format' }
      }
      if (plans.length !== chunks.length) {
        return { ok: false, offline: false, message: 'audio slice count no longer matches stored chunks' }
      }
      for (let index = 0; index < chunks.length; index += 1) {
        const chunk = chunks[index]
        const plan = plans[index]
        if (chunk === undefined || plan === undefined) {
          return { ok: false, offline: false, message: 'missing audio slice plan' }
        }
        const sliceBytes = extractWavSlice(bytes, info, plan)
        const outcome = await this.embedDirectInput({ audio: { bytes: sliceBytes, mime: 'audio/wav' } })
        if (!outcome.ok) return outcome
        items.push({
          id: vectorItemId(doc.kb_id, chunk.id),
          embedding: outcome.vector,
          payload: this.directVectorPayload(doc, chunk, 'native_multimodal', {
            audioStartSec: plan.startSec,
            audioEndSec: plan.endSec
          }, basePayload)
        })
      }
      return { ok: true, items }
    }
    return { ok: false, offline: false, message: 'document is not direct media' }
  }

  async writeDocMetaNow(
    kbId: string,
    docId: string,
    mutate: (meta: Record<string, unknown>, doc: KbDocumentRow) => boolean
  ): Promise<KbDocumentRow | undefined> {
    if (this.options.isDisposed()) return undefined
    const latest = await this.options.store.getDocument(docId)
    if (latest === undefined || latest.kb_id !== kbId) return undefined
    const meta = parseMetaJson(latest.meta_json)
    if (!mutate(meta, latest)) return undefined
    const result = await this.options.store.updateDocument(docId, { meta_json: buildMetaJson({}, [], meta) })
    if (result === undefined) return undefined
    this.options.applyDocMetadataToCache(result)
    return result
  }

  private async commitDocMeta(
    kbId: string,
    docId: string,
    mutate: (meta: Record<string, unknown>, doc: KbDocumentRow) => boolean
  ): Promise<KbDocumentRow | undefined> {
    let updated: KbDocumentRow | undefined
    await this.options.enqueueKb(kbId, async () => {
      updated = await this.writeDocMetaNow(kbId, docId, mutate)
    })
    return updated
  }

  /** Create anchor chunks for a direct standalone doc and embed/upsert or mark pending. */
  async ingestDirectStandaloneMedia(
    row: KbDocumentRow,
    kind: 'image' | 'audio',
    options: { previousChunks?: readonly KbChunkRow[] | undefined; previousVectorized?: boolean | undefined } = {}
  ): Promise<void> {
    const prefix = `[${kind === 'image' ? '图片' : '音频'} | ${row.title} | ${row.doc_date ?? ''}]`.trim()
    const drafts: KbChunkDraft[] = []
    if (kind === 'image') {
      drafts.push({
        section_title: row.title,
        heading_path: row.title,
        heading_level: 1,
        page_no: null,
        context_prefix: prefix,
        char_count: 0,
        content: ''
      })
    } else {
      const bytes = await this.options.store.readBlob(row.storage_id)
      const info = bytes === undefined ? undefined : parseWavInfo(bytes)
      const plans = info === undefined ? undefined : planWavSlices(info)
      if (plans === undefined) {
        this.options.warn(`direct audio ingest skipped slicing for document ${row.id}: unsupported WAV layout`)
        return
      }
      for (const plan of plans) {
        drafts.push({
          section_title: plan.sectionTitle,
          heading_path: plan.sectionTitle,
          heading_level: 1,
          page_no: null,
          context_prefix: prefix,
          char_count: 0,
          content: ''
        })
      }
    }
    const existingChunks = options.previousChunks ?? (await this.options.store.listChunks(row.id))
    const oldVectorized = options.previousVectorized ?? isVectorIndexed(row)
    this.cancelForDoc(row.id)
    if (oldVectorized && existingChunks.length > 0) {
      await this.options.removeVectorsSafely(row.kb_id, existingChunks.map((chunk) => chunk.id))
    }
    const toc: KbTocEntry[] = drafts.map((draft, index) => ({
      title: draft.section_title,
      level: 1,
      heading_path: draft.heading_path,
      start_chunk_index: index,
      end_chunk_index: index,
      char_count: 0
    }))
    const anchorCommitted = await commitDocumentChunks(this.docTx, {
      doc: row,
      oldChunks: existingChunks,
      chunks: drafts,
      toc,
      charCount: 0,
      metaBase: parseMetaJson(row.meta_json),
      preserveDirectMeta: true,
      vectorPolicy: 'none',
      cancelMultimodal: false
    })
    if (anchorCommitted === undefined) {
      this.options.applyDeletionToCache(
        row.kb_id,
        [row],
        existingChunks.map((chunk) => chunk.id)
      )
      return
    }
    const indexed = anchorCommitted.doc
    const chunks = anchorCommitted.chunkRows
    if (this.options.vector === undefined) {
      await this.writeDocMetaNow(row.kb_id, row.id, (meta) => {
        meta['vectorIndexed'] = false
        meta['multimodalEmbedPending'] = true
        return true
      })
      return
    }
    const outcome = await this.buildStandaloneDirectItems(indexed, chunks)
    if (!outcome.ok) {
      if (outcome.offline) {
        this.options.warn(`direct ${kind} embedding deferred for document ${row.id}: ${outcome.message}`)
        await this.writeDocMetaNow(row.kb_id, row.id, (meta) => {
          meta['vectorIndexed'] = false
          meta['multimodalEmbedPending'] = true
          delete meta['vectorPending']
          return true
        })
        this.maybeScheduleRecoveryNow()
      } else {
        this.options.warn(`direct ${kind} embedding failed for document ${row.id}: ${outcome.message}`)
      }
      return
    }
    try {
      await this.options.vector.upsert(vectorNamespace(row.kb_id), outcome.items)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.options.warn(`direct ${kind} vector upsert failed for document ${row.id}: ${message}`)
      return
    }
    const committed = await this.writeDocMetaNow(row.kb_id, row.id, (meta) => {
      meta['vectorIndexed'] = true
      delete meta['vectorPending']
      delete meta['multimodalEmbedPending']
      delete meta['multimodalPendingChunkIds']
      return true
    })
    if (committed !== undefined) this.options.vectorizedKbs.add(row.kb_id)
  }

  maybeScheduleRecoveryNow(): void {
    if (this.options.eg2Router.getStatus().nodeB.online === true) this.schedulePendingRecovery()
  }

  /** Queue a direct-combined pass for a text parent document with inline images. */
  scheduleInlineDirect(kbId: string, docId: string): void {
    if (this.options.isDisposed()) return
    if (!this.options.directMultimodalActive(kbId) || this.options.vector === undefined) return
    this.queue.schedule({ kind: 'inline', kbId, docId })
  }

  /** Persist pending chunk metadata when the inline queue cannot accept the document. */
  private persistInlinePendingForOverflow(kbId: string, docId: string): void {
    const run = this.options.enqueueKb(kbId, async () => {
      if (this.options.isDisposed()) return
      const doc = await this.options.store.getDocument(docId)
      if (doc === undefined || doc.kb_id !== kbId) return
      const chunks = await this.options.store.listChunks(docId)
      const children = await this.options.store.listChildAssets(docId)
      const targets = this.inlineChildrenByChunk(chunks, children)
      if (targets.size === 0) return
      await this.writeDocMetaNow(kbId, docId, (meta) => {
        const existingRaw = meta['multimodalPendingChunkIds']
        const merged = new Set<string>(
          Array.isArray(existingRaw) ? existingRaw.filter((id): id is string => typeof id === 'string') : []
        )
        for (const chunkId of targets.keys()) merged.add(chunkId)
        meta['multimodalEmbedPending'] = true
        meta['multimodalPendingChunkIds'] = [...merged]
        return true
      })
      if (!this.options.isDisposed()) this.schedulePendingRecovery()
    }).catch((error: unknown) => {
      if (this.options.isDisposed()) return
      const message = error instanceof Error ? error.message : String(error)
      this.options.warn(`failed to persist overflowed multimodal pending state for ${docId}: ${message}`)
    })
    this.overflowTasks.add(run)
    run.then(
      () => this.overflowTasks.delete(run),
      () => this.overflowTasks.delete(run)
    )
  }

  async docHasDirectInlineChildren(docId: string): Promise<boolean> {
    const children = await this.options.store.listChildAssets(docId)
    return children.some((child) => inlineChildNeedsDirect(child))
  }

  async clearParentDirectPendingIfSatisfied(kbId: string, child: KbDocumentRow): Promise<void> {
    if (!isInlineImageAsset(child) || child.parent_doc_id === null) return
    const parent = await this.options.store.getDocument(child.parent_doc_id)
    if (parent === undefined || parent.kb_id !== kbId) return
    const meta = parseMetaJson(parent.meta_json)
    const rawPending = meta['multimodalPendingChunkIds']
    if (!Array.isArray(rawPending) || rawPending.length === 0) return
    const chunks = await this.options.store.listChunks(parent.id)
    const chunk = chunks.find((item) => item.chunk_index === child.anchor_chunk_index)
    if (chunk === undefined) return
    const pending = rawPending.filter((id): id is string => typeof id === 'string')
    if (!pending.includes(chunk.id)) return
    const siblings = await this.options.store.listChildAssets(parent.id)
    const stillNeeded = siblings.some(
      (item) => item.anchor_chunk_index === child.anchor_chunk_index && inlineChildNeedsDirect(item)
    )
    if (stillNeeded) return
    const nextPending = pending.filter((id) => id !== chunk.id)
    meta['multimodalPendingChunkIds'] = nextPending
    if (nextPending.length === 0) {
      delete meta['multimodalEmbedPending']
      delete meta['multimodalPendingChunkIds']
    }
    const updated = await this.options.store.updateDocument(parent.id, { meta_json: buildMetaJson({}, [], meta) })
    if (updated !== undefined) this.options.applyDocMetadataToCache(updated)
  }

  private async markParentInlinePending(
    kbId: string,
    docId: string,
    generation: number,
    chunkIds: readonly string[]
  ): Promise<void> {
    await this.commitDocMeta(kbId, docId, (meta) => {
      if (this.generationOf(docId) !== generation) return false
      const existingRaw = meta['multimodalPendingChunkIds']
      const merged = new Set<string>(
        Array.isArray(existingRaw) ? existingRaw.filter((id): id is string => typeof id === 'string') : []
      )
      for (const id of chunkIds) merged.add(id)
      meta['multimodalEmbedPending'] = true
      meta['multimodalPendingChunkIds'] = [...merged]
      return true
    })
  }

  private inlineChildrenByChunk(
    chunks: readonly KbChunkRow[],
    children: readonly KbDocumentRow[]
  ): Map<string, { chunk: KbChunkRow; child: KbDocumentRow }> {
    const byChunkIndex = new Map<number, KbDocumentRow>()
    const sorted = [...children].filter((child) => inlineChildNeedsDirect(child)).sort((a, b) => a.id.localeCompare(b.id))
    for (const child of sorted) {
      if (!byChunkIndex.has(child.anchor_chunk_index)) byChunkIndex.set(child.anchor_chunk_index, child)
    }
    const out = new Map<string, { chunk: KbChunkRow; child: KbDocumentRow }>()
    for (const chunk of chunks) {
      const child = byChunkIndex.get(chunk.chunk_index)
      if (child !== undefined) out.set(chunk.id, { chunk, child })
    }
    return out
  }

  async executeInlineDirectJob(kbId: string, docId: string): Promise<void> {
    if (this.options.isDisposed() || this.options.vector === undefined) return
    if (!this.options.directMultimodalActive(kbId)) return
    const generation = this.generationOf(docId)
    try {
      let parent = await this.options.store.getDocument(docId)
      if (parent === undefined || parent.kb_id !== kbId) return
      const prefetchedChildren = await this.options.store.listChildAssets(docId)
      if (!prefetchedChildren.some((child) => inlineChildNeedsDirect(child))) return
      if (parseMetaJson(parent.meta_json)['vectorPending'] === true) {
        await this.options.waitForVectorBatch([docId])
      }
      if (this.options.isDisposed() || this.generationOf(docId) !== generation) return
      parent = await this.options.store.getDocument(docId)
      if (parent === undefined || parent.kb_id !== kbId) return
      const chunks = await this.options.store.listChunks(docId)
      const children = await this.options.store.listChildAssets(docId)
      const targets = this.inlineChildrenByChunk(chunks, children)
      if (targets.size === 0) return
      const strippedByChunkId = commentStrippedForDoc(parent, chunks)
      const basePayload = buildVectorPayload(parent)
      const items: VectorItem[] = []
      const chunkIds: string[] = []
      let offline = false
      let fatal = false
      for (const { chunk, child } of targets.values()) {
        if (this.options.isDisposed() || this.generationOf(docId) !== generation) return
        const bytes = await this.options.store.readBlob(child.storage_id)
        if (bytes === undefined || bytes.byteLength === 0) {
          this.options.warn(`inline image blob missing for asset ${child.id}`)
          fatal = true
          break
        }
        const text = chunkIndexTextFromContent(
          chunk.context_prefix,
          strippedByChunkId.get(chunk.id) ?? chunk.content
        )
        const outcome = await this.embedDirectInput({
          role: 'document',
          title: parent.title,
          text,
          image: { bytes, mime: child.mime }
        })
        if (!outcome.ok) {
          if (outcome.offline) offline = true
          else fatal = true
          this.options.warn(`inline combined embedding failed for chunk ${chunk.id}: ${outcome.message}`)
          break
        }
        items.push({
          id: vectorItemId(kbId, chunk.id),
          embedding: outcome.vector,
          payload: this.directVectorPayload(parent, chunk, 'combined_multimodal', { docKind: 'image' }, basePayload)
        })
        chunkIds.push(chunk.id)
      }
      if (offline) {
        await this.markParentInlinePending(kbId, docId, generation, [...targets.keys()])
        this.maybeScheduleRecoveryNow()
        return
      }
      if (fatal || items.length === 0) return
      if (this.options.isDisposed() || this.generationOf(docId) !== generation) return
      await this.options.vector.upsert(vectorNamespace(kbId), items)
      if (this.options.isDisposed() || this.generationOf(docId) !== generation) {
        await this.options.removeVectorsSafely(kbId, chunkIds)
        return
      }
      const committed = await this.commitDocMeta(kbId, docId, (meta) => {
        if (this.generationOf(docId) !== generation) return false
        delete meta['multimodalPendingChunkIds']
        delete meta['multimodalEmbedPending']
        return true
      })
      if (committed !== undefined) this.options.vectorizedKbs.add(kbId)
    } finally {
      this.releaseGeneration(docId, generation)
    }
  }

  /** Direct multimodal queue concurrency: 2 only while the GPU-capable Node B is online. */
  private directConcurrency(): number {
    if (this.options.getSettings().vectorEngineMode !== 'eg2') return 1
    return this.options.eg2Router.getStatus().nodeB.online === true ? 2 : 1
  }

  private maybeStartRecovery(): void {
    if (this.options.isDisposed() || this.multimodalRunning !== undefined) return
    if (this.recoverActive || this.recoverRunning !== undefined) return
    if (this.queue.isBusy()) return
    if (!this.recoverQueued) return
    this.recoverQueued = false
    this.recoverActive = true
    const task = this.recoverPendingEmbeddings()
      .catch((error: unknown) => {
        if (this.options.isDisposed()) return
        const message = error instanceof Error ? error.message : String(error)
        this.options.warn(`multimodal recovery failed: ${message}`)
      })
      .finally(() => {
        this.recoverActive = false
        this.recoverRunning = undefined
        if (!this.options.isDisposed()) this.pump()
      })
    this.recoverRunning = task
  }

  pump(): void {
    if (this.options.isDisposed() || this.multimodalRunning !== undefined) return
    if (this.recoverActive || this.recoverRunning !== undefined) return
    this.queue.pump()
    this.maybeStartRecovery()
  }

  /** Schedule a background scan/recovery of docs carrying `multimodalEmbedPending`. */
  schedulePendingRecovery(): void {
    if (this.options.isDisposed()) return
    if (this.recoverQueued || this.recoverActive) return
    // Keep the recovery signal even when the inline queue is full: pump starts
    // the scan once the queued inline jobs have drained.
    this.recoverQueued = true
    this.pump()
  }

  /** Wait until every queued inline/recovery multimodal job has settled (test helper). */
  async waitForPending(): Promise<void> {
    for (;;) {
      if (this.multimodalRunning !== undefined) {
        await this.multimodalRunning
        continue
      }
      if (this.recoverRunning !== undefined) {
        await this.recoverRunning
        continue
      }
      if (this.queue.isBusy()) {
        this.queue.pump()
        await this.queue.waitForIdle()
        continue
      }
      if (this.overflowTasks.size > 0) {
        await Promise.all([...this.overflowTasks])
        continue
      }
      if (!this.recoverQueued) return
      this.pump()
      if (
        this.multimodalRunning === undefined &&
        this.recoverRunning === undefined &&
        !this.queue.isBusy() &&
        this.overflowTasks.size === 0 &&
        !this.recoverQueued
      ) {
        return
      }
    }
  }

  /** Scan completed docs with `multimodalEmbedPending` and re-embed them; stops on Node B offline. */
  async recoverPendingEmbeddings(): Promise<void> {
    if (this.options.isDisposed()) return
    await this.options.ensureSettingsLoaded()
    if (this.options.getSettings().vectorEngineMode !== 'eg2') return
    if (this.options.vector === undefined) return
    await this.options.refreshKbMeta()
    let rows: KbDocumentRow[]
    try {
      rows = await this.options.store.listDocumentsByStatus('completed')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.options.warn(`pending multimodal recovery scan failed: ${message}`)
      return
    }
    for (const row of rows) {
      if (this.options.isDisposed()) return
      if (metaObject(row.meta_json)['multimodalEmbedPending'] !== true) continue
      if (this.options.effectiveKb(row.kb_id) === undefined) continue
      const outcome = await this.recoverDoc(row.id)
      if (outcome === 'offline') return
    }
  }

  private async recoverDoc(docId: string): Promise<'done' | 'offline' | 'failed'> {
    const doc = await this.options.store.getDocument(docId)
    if (doc === undefined || this.options.isDisposed() || this.options.vector === undefined) return 'failed'
    if (!this.options.directMultimodalActive(doc.kb_id)) return 'failed'
    const meta = parseMetaJson(doc.meta_json)
    if (meta['multimodalEmbedPending'] !== true) return 'done'
    if (isInlineImageAsset(doc)) return 'failed'
    const generation = this.generationOf(docId)
    this.recoveringDocs.add(docId)
    try {
      if ((doc.kind === 'image' || doc.kind === 'audio') && meta['directMultimodal'] === true) {
        if (!isUntranscribedDirectMedia(doc)) {
          await this.commitDocMeta(doc.kb_id, doc.id, (next) => {
            delete next['multimodalEmbedPending']
            delete next['multimodalPendingChunkIds']
            return true
          })
          return 'done'
        }
        const chunks = await this.options.store.listChunks(doc.id)
        const outcome = await this.buildStandaloneDirectItems(doc, chunks)
        if (!outcome.ok) {
          if (outcome.offline) return 'offline'
          this.options.warn(`pending direct media embedding failed for document ${doc.id}: ${outcome.message}`)
          return 'failed'
        }
        if (this.options.isDisposed() || this.generationOf(docId) !== generation) return 'failed'
        await this.options.vector.upsert(vectorNamespace(doc.kb_id), outcome.items)
        let committed = false
        const updated = await this.commitDocMeta(doc.kb_id, doc.id, (next) => {
          if (this.generationOf(docId) !== generation) return false
          if (next['multimodalEmbedPending'] !== true) return false
          next['vectorIndexed'] = true
          delete next['vectorPending']
          delete next['multimodalEmbedPending']
          delete next['multimodalPendingChunkIds']
          committed = true
          return true
        })
        if (!committed || updated === undefined) {
          await this.options.removeVectorsSafely(doc.kb_id, chunks.map((chunk) => chunk.id))
          return 'failed'
        }
        this.options.vectorizedKbs.add(doc.kb_id)
        return 'done'
      }
      if (Array.isArray(meta['multimodalPendingChunkIds'])) {
        return await this.recoverInlineParentDoc(doc, generation)
      }
      return 'failed'
    } finally {
      this.recoveringDocs.delete(docId)
      this.releaseGeneration(docId, generation)
    }
  }

  private async recoverInlineParentDoc(doc: KbDocumentRow, generation: number): Promise<'done' | 'offline' | 'failed'> {
    if (this.options.vector === undefined) return 'failed'
    const meta = parseMetaJson(doc.meta_json)
    const rawPending = meta['multimodalPendingChunkIds']
    if (!Array.isArray(rawPending)) return 'failed'
    const pendingIds = rawPending.filter((id): id is string => typeof id === 'string')
    const chunks = await this.options.store.listChunks(doc.id)
    const strippedByChunkId = commentStrippedForDoc(doc, chunks)
    const chunkById = new Map(chunks.map((chunk) => [chunk.id, chunk]))
    const children = [...(await this.options.store.listChildAssets(doc.id))].sort((a, b) => a.id.localeCompare(b.id))
    const childByChunkIndex = new Map<number, KbDocumentRow>()
    for (const child of children) {
      if (!inlineChildNeedsDirect(child)) continue
      if (!childByChunkIndex.has(child.anchor_chunk_index)) childByChunkIndex.set(child.anchor_chunk_index, child)
    }
    const items: VectorItem[] = []
    const resolvedIds = new Set<string>()
    const basePayload = buildVectorPayload(doc)
    let offline = false
    for (const chunkId of pendingIds) {
      if (this.options.isDisposed() || this.generationOf(doc.id) !== generation) return 'failed'
      const chunk = chunkById.get(chunkId)
      if (chunk === undefined) {
        resolvedIds.add(chunkId)
        continue
      }
      const child = childByChunkIndex.get(chunk.chunk_index)
      if (child === undefined) {
        resolvedIds.add(chunkId)
        continue
      }
      const bytes = await this.options.store.readBlob(child.storage_id)
      if (bytes === undefined || bytes.byteLength === 0) {
        this.options.warn(`inline image blob missing for asset ${child.id}`)
        break
      }
      const text = chunkIndexTextFromContent(
        chunk.context_prefix,
        strippedByChunkId.get(chunk.id) ?? chunk.content
      )
      const outcome = await this.embedDirectInput({
        role: 'document',
        title: doc.title,
        text,
        image: { bytes, mime: child.mime }
      })
      if (!outcome.ok) {
        if (outcome.offline) offline = true
        this.options.warn(`inline combined recovery failed for chunk ${chunk.id}: ${outcome.message}`)
        break
      }
      items.push({
        id: vectorItemId(doc.kb_id, chunk.id),
        embedding: outcome.vector,
        payload: this.directVectorPayload(doc, chunk, 'combined_multimodal', { docKind: 'image' }, basePayload)
      })
      resolvedIds.add(chunkId)
    }
    const upsertedChunkIds: string[] = []
    if (items.length > 0 || resolvedIds.size > 0) {
      if (this.options.isDisposed() || this.generationOf(doc.id) !== generation) return 'failed'
      if (items.length > 0) {
        await this.options.vector.upsert(vectorNamespace(doc.kb_id), items)
        for (const item of items) {
          upsertedChunkIds.push(item.id.slice(`kb:${doc.kb_id}:`.length))
        }
      }
      let committed = false
      const updated = await this.commitDocMeta(doc.kb_id, doc.id, (next) => {
        if (this.generationOf(doc.id) !== generation) return false
        if (next['multimodalEmbedPending'] !== true) return false
        const raw = next['multimodalPendingChunkIds']
        const current = Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string') : []
        const remaining = current.filter((id) => !resolvedIds.has(id))
        if (remaining.length > 0) next['multimodalPendingChunkIds'] = remaining
        else {
          delete next['multimodalPendingChunkIds']
          delete next['multimodalEmbedPending']
          if (items.length > 0 && next['vectorPending'] !== true) next['vectorIndexed'] = true
        }
        committed = true
        return true
      })
      if (!committed || updated === undefined) {
        if (upsertedChunkIds.length > 0) {
          await this.options.removeVectorsSafely(doc.kb_id, upsertedChunkIds)
        }
        return 'failed'
      }
      if (items.length > 0) this.options.vectorizedKbs.add(doc.kb_id)
    }
    if (offline) return 'offline'
    return items.length > 0 || resolvedIds.size > 0 ? 'done' : 'failed'
  }

  /** Dispose queue and return active-task promises to await during service shutdown. */
  dispose(): Promise<void>[] {
    const active: Promise<void>[] = this.queue.activeSnapshot()
    this.queue.dispose()
    this.generations.clear()
    this.recoveringDocs.clear()
    this.overflowTasks.clear()
    this.recoverQueued = false
    this.pendingScan = undefined
    if (this.multimodalRunning !== undefined) active.push(this.multimodalRunning)
    if (this.recoverRunning !== undefined) active.push(this.recoverRunning)
    return active
  }
}
