/**
 * THE single shared document write transaction primitive.
 *
 * Core architectural truth:
 *   Document rows & chunks are the single source of truth; BM25, native LFS1
 *   fulltext, dense vectors, backfill, and enrichments are derived projections.
 *   ALL writes — ingest, content edit, metadata edit, synthetic media index,
 *   transcribe/PDF-vision writeback, enricher writeback, and cascade delete —
 *   commit through this module rather than scattering duplicate persistence +
 *   index-sync sequences across callers.
 *
 * Layer: `document/` — depends ONLY on `../types.ts`, `../infra/*`,
 * `../runtime/*`, and `../index/*` (NEVER imports `media/` or `search/`).
 */

import type { VectorItem } from '@chatluna/vector'
import type { KbIndexCoordinator } from '../index/coordinator.ts'
import type { KbIndexCache } from '../index/types.ts'
import { buildTextVectorPayloadFrom, buildVectorPayload } from '../index/vector-sync.ts'
import { extractImagePlaceholders, isSeparatorOnlyText } from '../infra/chunker.ts'
import {
  abortError,
  clipText,
  isInlineImageAsset,
  isMarkdownDocument,
  isVectorIndexed,
  parseMetaJson,
  throwIfAborted,
  vectorItemId,
  vectorNamespace
} from '../infra/meta.ts'
import { commentStrippedChunkTexts } from '../infra/obsidian.ts'
import type { RedactionCount } from '../infra/redact.ts'
import type { KbRuntime } from '../runtime/kb-runtime.ts'
import { ensureSettingsLoaded, persistVectorPayloadV2Kbs } from '../runtime/settings.ts'
import type { KbDocumentTotals } from '../runtime/store.ts'
import type {
  KbChunkDraft,
  KbChunkRow,
  KbDocumentDeleteResult,
  KbDocumentRow,
  KbTocEntry
} from '../types.ts'
import {
  buildMetaJson,
  measureIngestPhase,
  type IngestPhaseClock
} from './helpers.ts'

/**
 * Narrow optional lifecycle hooks wired once at composition time so
 * `document/` never imports `media/` directly.
 */
export interface KbDocumentLifecycleHooks {
  cancelTranscribeDoc?: ((kbId: string, docId: string) => void) | undefined
  cancelMultimodalForDoc?: ((docId: string) => void) | undefined
  cancelEnrichmentsForDoc?: ((docId: string) => void) | undefined
  scheduleEnrichment?: ((doc: KbDocumentRow) => void) | undefined
  scheduleInlineDirect?: ((kbId: string, docId: string) => void) | undefined
  docHasDirectInlineChildren?: ((docId: string) => Promise<boolean>) | undefined
  clearParentDirectPendingIfSatisfied?: ((kbId: string, child: KbDocumentRow) => Promise<void>) | undefined
  invalidatePendingMultimodalScan?: (() => void) | undefined
}

export interface KbDocumentWriteContext {
  readonly rt: KbRuntime
  readonly index: KbIndexCoordinator
  readonly hooks: KbDocumentLifecycleHooks
}

export interface CommitDocumentChunksCommand {
  readonly doc: KbDocumentRow
  readonly chunks: readonly KbChunkDraft[]
  readonly toc: readonly KbTocEntry[]
  readonly charCount: number
  /** Base metadata object before write-tx stamps vector/direct flags and redaction audit. */
  readonly metaBase: Record<string, unknown>
  readonly redactionCounts?: readonly RedactionCount[] | undefined
  readonly rowPatch?: Partial<KbDocumentRow> | undefined
  /** Pre-fetched old chunks; loaded from store when omitted. */
  readonly oldChunks?: readonly KbChunkRow[] | undefined
  /** Pass `existingIds: []` when caller already cleared old chunks (e.g., `indexDocument`). */
  readonly existingIdsOverride?: readonly string[] | undefined
  /** Chunk IDs already deleted from DB before this commit (used to purge BM25/fulltext). */
  readonly removedChunkIdsOverride?: readonly string[] | undefined
  /** Pre-captured warm cache snapshot (`indexDocument` semantics: invalidate if evicted/cold at start). */
  readonly cacheAtStart?: KbIndexCache | undefined
  /** True when caller already computed `autoVectorEligible` (avoids redundant DB totals query). */
  readonly autoVectorEligibleOverride?: boolean | undefined
  /** True when caller already removed old vectors so vectorSync should not re-remove `oldChunks`. */
  readonly alreadyClearedOldVectors?: boolean | undefined
  /** Skip `metaBase` size check via `buildMetaJson` (when caller already validated/built metadata). */
  readonly skipMetaSizeCheck?: boolean | undefined
  /** Preserve existing direct-multimodal flags and skip overwriting `meta_json` / `status` (used by direct anchor chunk init). */
  readonly preserveDirectMeta?: boolean | undefined
  /** Vectorization mode: `'auto'` schedules async VectorSync, `'inline'` embeds synchronously, `'none'` skips. */
  readonly vectorPolicy?: 'auto' | 'inline' | 'none' | undefined
  readonly alreadyVectorized?: boolean | undefined
  /** Skip projected char delta for standalone images when computing auto-vector eligibility. */
  readonly ignoreCharTotalsForImage?: boolean | undefined
  /** Enable combined inline-image direct multimodal pass after commit. */
  readonly directInlineEligible?: boolean | undefined
  /** Cancel in-flight transcription jobs for this doc before writing (default `false` for transcribe writeback, `true` for edits). */
  readonly cancelTranscribe?: boolean | undefined
  /** Cancel in-flight multimodal-direct jobs for this doc before writing (default `true`). */
  readonly cancelMultimodal?: boolean | undefined
  /** Roll back `oldRow` + `oldChunks` if DB writes throw or doc disappears. */
  readonly rollbackOnFailure?: boolean | undefined
  /** Best-effort post-commit index/vector projection (errors warned instead of throwing; used by PDF vision). */
  readonly bestEffortPostCommit?: boolean | undefined
  /** Optional hook invoked right after `store.replaceChunks` and before `store.updateDocument` (e.g., asset anchor binding). */
  readonly afterChunksReplaced?: ((chunkRows: readonly KbChunkRow[], meta: Record<string, unknown>) => Promise<void>) | undefined
  /** Optional abort/stop check invoked before DB replace and before DB update. */
  readonly checkStopped?: (() => boolean) | undefined
  readonly signal?: AbortSignal | undefined
  readonly timing?: IngestPhaseClock | undefined
  readonly ensureLexicalWarm?: boolean | undefined
  readonly scheduleBackfill?: boolean | undefined
  readonly scheduleEnrichment?: boolean | undefined
}

export interface CommitDocumentChunksResult {
  readonly doc: KbDocumentRow
  readonly chunkRows: readonly KbChunkRow[]
  readonly oldChunks: readonly KbChunkRow[]
  readonly canVectorSync: boolean
}

export interface ClearDocumentChunksCommand {
  readonly doc: KbDocumentRow
  readonly metaBase: Record<string, unknown>
  readonly rowPatch?: Partial<KbDocumentRow> | undefined
  readonly status?: KbDocumentRow['status'] | undefined
  readonly timing?: IngestPhaseClock | undefined
}

export interface CommitDocumentMetaCommand {
  readonly doc: KbDocumentRow
  readonly patch?: Partial<KbDocumentRow> | undefined
  readonly filterFieldsChanged?: boolean | undefined
  readonly scheduleEnrichment?: boolean | undefined
  readonly refreshInlineParent?: boolean | undefined
}

/** Refresh a warm KB cache doc entry (or bump version & schedule warm when cold). */
export function applyDocMetadataToCache(tx: KbDocumentWriteContext, doc: KbDocumentRow): void {
  tx.hooks.invalidatePendingMultimodalScan?.()
  if (tx.index.bm25.indexCache.has(doc.kb_id)) {
    tx.index.bm25.setWarmCachedDoc(doc.kb_id, doc)
    return
  }
  tx.index.bm25.bumpVersion(doc.kb_id)
  if (!tx.index.usesNativeFulltext()) tx.index.scheduleWarmKbIndex(doc.kb_id)
}

/** Apply derived-index side effects after a metadata-only document update. */
export async function applyDocMetaSideEffects(
  tx: KbDocumentWriteContext,
  doc: KbDocumentRow,
  options: { filterFieldsChanged?: boolean | undefined } = {}
): Promise<void> {
  applyDocMetadataToCache(tx, doc)
  if (options.filterFieldsChanged === true) {
    await ensureSettingsLoaded(tx.rt)
    if (tx.rt.vectorPayloadV2Kbs.delete(doc.kb_id)) {
      await persistVectorPayloadV2Kbs(tx.rt)
    }
  }
  await tx.index.fulltext.syncDocMeta(doc)
}

/** Re-embed the parent anchor chunk when vectors exist and are not already pending a full sync. */
export async function scheduleParentAnchorVectorRefresh(
  tx: KbDocumentWriteContext,
  kbId: string,
  child: KbDocumentRow
): Promise<void> {
  if (tx.rt.vector === undefined || !tx.rt.canEmbedTextForKb(kbId)) return
  if (!isInlineImageAsset(child) || child.parent_doc_id === null || child.anchor_chunk_index < 0) return
  const parent = await tx.rt.store.getDocument(child.parent_doc_id)
  if (parent === undefined || parent.kb_id !== kbId) return
  const meta = parseMetaJson(parent.meta_json)
  if (meta['vectorPending'] === true) {
    tx.index.scheduleVectorSync(kbId, parent.id, [], true)
    return
  }
  if (meta['vectorIndexed'] !== true) return
  const chunks = await tx.rt.store.listChunks(parent.id)
  const chunkIds = chunks
    .filter((chunk) => chunk.chunk_index === child.anchor_chunk_index)
    .map((chunk) => chunk.id)
  if (chunkIds.length === 0) return
  tx.index.vectorSync.schedule({
    kbId,
    docId: parent.id,
    removeChunkIds: [],
    vectorize: true,
    chunkIds
  })
}

export async function collectAssetIds(
  tx: KbDocumentWriteContext,
  doc: KbDocumentRow,
  chunks: readonly KbChunkRow[],
  knownChildIds?: readonly string[],
  markdownDoc: boolean = isMarkdownDocument(doc)
): Promise<string[]> {
  const kbId = doc.kb_id
  const childIds =
    knownChildIds ?? (await tx.rt.store.listChildAssets(doc.id)).map((child) => child.id)
  const assetIdSet = new Set(childIds)
  if (chunks.length === 0) return [...assetIdSet]
  const stripped = markdownDoc
    ? commentStrippedChunkTexts(chunks)
    : new Map<string, string>()
  const extraTokens = new Set<string>()
  for (const chunk of chunks) {
    const content = stripped.get(chunk.id) ?? chunk.content
    for (const assetId of extractImagePlaceholders(content)) {
      if (assetId !== '' && !assetIdSet.has(assetId)) extraTokens.add(assetId)
    }
  }
  for (const assetId of extraTokens) {
    const asset = await tx.rt.store.getDocument(assetId)
    if (asset !== undefined && asset.kb_id === kbId && (asset.kind === 'image' || asset.kind === 'audio')) {
      assetIdSet.add(assetId)
    }
  }
  return [...assetIdSet]
}

export async function attachAssetAnchors(
  tx: KbDocumentWriteContext,
  doc: KbDocumentRow,
  assetIds: readonly string[],
  chunks: readonly KbChunkRow[],
  markdownDoc: boolean = isMarkdownDocument(doc)
): Promise<void> {
  const kbId = doc.kb_id
  const docId = doc.id
  const stripped = markdownDoc
    ? commentStrippedChunkTexts(chunks)
    : new Map<string, string>()
  for (const assetId of assetIds) {
    const asset = await tx.rt.store.getDocument(assetId)
    if (
      asset === undefined ||
      asset.kb_id !== kbId ||
      !isInlineImageAsset(asset) ||
      asset.parent_doc_id !== docId
    ) {
      continue
    }
    const index = chunks.findIndex((chunk) =>
      extractImagePlaceholders(stripped.get(chunk.id) ?? chunk.content).includes(assetId)
    )
    if (index === -1 || asset.anchor_chunk_index === index) continue
    const updated = await tx.rt.store.updateDocument(assetId, { anchor_chunk_index: index })
    if (updated !== undefined) tx.index.bm25.updateCachedDoc(kbId, updated)
  }
}

/**
 * THE single shared chunk+document write transaction primitive.
 *
 * Atomically replaces chunks and persists the document row (with optional
 * rollback), then converges BM25 cache, native LFS1 fulltext, vector sync /
 * inline embedding, auto-vector backfill, and post-ingest enrichment.
 */
export async function commitDocumentChunks(
  tx: KbDocumentWriteContext,
  cmd: CommitDocumentChunksCommand
): Promise<CommitDocumentChunksResult | undefined> {
  const { doc, timing, signal } = cmd
  const vectorPolicy = cmd.vectorPolicy ?? 'auto'
  const oldRow: KbDocumentRow = { ...doc }
  const oldChunks = cmd.oldChunks ?? await measureIngestPhase(timing, 'dbWriteMs', () =>
    tx.rt.store.listChunks(doc.id)
  )
  const oldVectorized = isVectorIndexed(oldRow)

  tx.index.vectorSync.cancelDoc(doc.kb_id, doc.id)
  if (cmd.cancelTranscribe === true) tx.hooks.cancelTranscribeDoc?.(doc.kb_id, doc.id)
  if (cmd.cancelMultimodal !== false) tx.hooks.cancelMultimodalForDoc?.(doc.id)

  const directInlineEligible = cmd.directInlineEligible === true
  let canVectorSync = false
  if (vectorPolicy === 'auto' && cmd.chunks.length > 0) {
    if (cmd.autoVectorEligibleOverride !== undefined) {
      canVectorSync = cmd.autoVectorEligibleOverride || directInlineEligible
    } else if (cmd.ignoreCharTotalsForImage === true && doc.kind === 'image') {
      canVectorSync =
        (await tx.index.shouldAutoVectorizeKb(doc.kb_id, undefined, cmd.alreadyVectorized)) ||
        directInlineEligible
    } else {
      const totals = await measureIngestPhase(timing, 'dbWriteMs', () => tx.rt.store.totals(doc.kb_id))
      const projected: KbDocumentTotals = {
        docCount: totals.docCount,
        totalChars: Math.max(0, totals.totalChars - Math.max(0, oldRow.char_count) + cmd.charCount)
      }
      canVectorSync =
        (await tx.index.shouldAutoVectorizeKb(doc.kb_id, projected, cmd.alreadyVectorized)) ||
        directInlineEligible
    }
  }

  const nextMeta: Record<string, unknown> = cmd.preserveDirectMeta === true
    ? { ...cmd.metaBase }
    : { ...cmd.metaBase, vectorIndexed: false }
  if (cmd.preserveDirectMeta !== true) {
    delete nextMeta['multimodalEmbedPending']
    delete nextMeta['multimodalPendingChunkIds']
    delete nextMeta['directMultimodal']
    delete nextMeta['embedMode']
    if (vectorPolicy === 'auto' && canVectorSync) nextMeta['vectorPending'] = true
    else delete nextMeta['vectorPending']
  }

  let attemptedReplace = false
  let chunkRows: KbChunkRow[] = []
  let updated: KbDocumentRow | undefined
  try {
    throwIfAborted(signal)
    if (cmd.checkStopped?.() === true) throw abortError()
    attemptedReplace = true
    chunkRows = await measureIngestPhase(timing, 'dbWriteMs', () =>
      tx.rt.store.replaceChunks(
        doc.kb_id,
        doc.id,
        cmd.chunks,
        cmd.existingIdsOverride !== undefined
          ? { existingIds: cmd.existingIdsOverride }
          : { existingRows: oldChunks }
      )
    )
    if (cmd.afterChunksReplaced !== undefined) {
      await cmd.afterChunksReplaced(chunkRows, nextMeta)
    }
    throwIfAborted(signal)
    if (cmd.checkStopped?.() === true) throw abortError()
    const rowUpdate: Partial<KbDocumentRow> = cmd.preserveDirectMeta === true
      ? {
          ...cmd.rowPatch,
          chunk_count: chunkRows.length,
          char_count: cmd.charCount,
          toc_json: JSON.stringify(cmd.toc)
        }
      : {
          ...cmd.rowPatch,
          status: 'completed',
          error_message: null,
          chunk_count: chunkRows.length,
          char_count: cmd.charCount,
          toc_json: JSON.stringify(cmd.toc),
          meta_json: cmd.skipMetaSizeCheck === true
            ? JSON.stringify(
                (cmd.redactionCounts?.length ?? 0) === 0
                  ? nextMeta
                  : { ...nextMeta, redactionAudit: { redacted: true, counts: cmd.redactionCounts } }
              )
            : buildMetaJson({}, cmd.redactionCounts ?? [], nextMeta)
        }
    updated = await measureIngestPhase(timing, 'dbWriteMs', () =>
      tx.rt.store.updateDocument(doc.id, rowUpdate)
    )
    if (updated === undefined) {
      if (cmd.rollbackOnFailure === true) {
        throw new Error('document disappeared while saving')
      }
      if ('cacheAtStart' in cmd) tx.index.invalidateKb(doc.kb_id)
      return undefined
    }
  } catch (error) {
    if (cmd.rollbackOnFailure === true && attemptedReplace) {
      let rollbackFailed = false
      try {
        await tx.rt.store.upsertDocument(oldRow)
        await tx.rt.store.replaceChunks(doc.kb_id, doc.id, oldChunks)
      } catch (rollbackError) {
        rollbackFailed = true
        const msg = rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
        tx.rt.warn(`failed to roll back chunks for document ${doc.id}: ${msg}`)
      }
      tx.index.invalidateKb(doc.kb_id)
      if (!rollbackFailed) {
        const restoredMeta = parseMetaJson(oldRow.meta_json)
        if (
          restoredMeta['vectorPending'] === true &&
          oldChunks.length > 0 &&
          tx.rt.vector !== undefined &&
          tx.rt.canEmbedTextForKb(oldRow.kb_id)
        ) {
          tx.index.scheduleVectorSync(oldRow.kb_id, oldRow.id, [], true)
        }
      }
    }
    throw error
  }

  const saved = updated
  const runPostStep = async (step: string, task: () => Promise<void> | void): Promise<void> => {
    if (cmd.bestEffortPostCommit !== true) {
      await task()
      return
    }
    try {
      await task()
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      tx.rt.warn(`post-commit ${step} failed for document ${doc.id}: ${msg}`)
    }
  }

  await runPostStep('index projection', async () => {
    const removedIds = cmd.removedChunkIdsOverride ?? oldChunks.map((chunk) => chunk.id)
    if ('cacheAtStart' in cmd) {
      tx.hooks.invalidatePendingMultimodalScan?.()
      const activeCache = cmd.cacheAtStart
      if (activeCache !== undefined && tx.index.bm25.indexCache.get(doc.kb_id) === activeCache) {
        await measureIngestPhase(timing, 'bm25Ms', async () => {
          for (const id of removedIds) {
            activeCache.index.remove(id)
            activeCache.chunks.delete(id)
            activeCache.indexContents.delete(id)
          }
          for (const chunk of chunkRows) {
            if (isSeparatorOnlyText(chunk.content)) continue
            activeCache.chunks.set(chunk.id, chunk)
          }
          tx.index.bm25.putDoc(activeCache, saved)
          tx.index.bm25.recomputeAnchor(activeCache, saved.id)
          tx.index.bm25.touch(doc.kb_id)
          tx.index.bm25.enforceBudget(doc.kb_id)
        })
      } else {
        tx.index.invalidateKb(doc.kb_id)
      }
      if (tx.index.usesNativeFulltext()) {
        await measureIngestPhase(timing, 'bm25Ms', () =>
          tx.index.fulltext.syncDoc(doc.kb_id, removedIds, chunkRows, saved)
        )
      }
      return
    }
    await measureIngestPhase(timing, 'bm25Ms', async () => {
      await tx.index.applySavedChunks(doc.kb_id, oldChunks, chunkRows, saved)
    })
  })

  if (vectorPolicy === 'inline') {
    if (tx.rt.vector !== undefined && tx.rt.canEmbedTextForKb(doc.kb_id) && chunkRows.length > 0) {
      try {
        const rawTexts = await tx.index.embeddingTextsForChunks(doc.kb_id, saved, chunkRows)
        const texts = rawTexts.map((text) => clipText(text, 4000))
        const embeddings = await tx.rt.embedTexts(texts, doc.kb_id, { role: 'document', title: saved.title })
        throwIfAborted(signal)
        const basePayload = buildVectorPayload(saved)
        const items: VectorItem[] = chunkRows.map((chunk, index) => {
          const embedding = embeddings[index]
          if (embedding === undefined) throw new Error('missing embedding for chunk')
          return {
            id: vectorItemId(doc.kb_id, chunk.id),
            embedding,
            payload: buildTextVectorPayloadFrom(basePayload, saved, chunk)
          }
        })
        await tx.rt.vector.upsert(vectorNamespace(doc.kb_id), items)
        throwIfAborted(signal)
        const vectorMeta: Record<string, unknown> = { ...parseMetaJson(saved.meta_json), vectorIndexed: true }
        delete vectorMeta['vectorPending']
        const finalDoc = await measureIngestPhase(timing, 'dbWriteMs', () =>
          tx.rt.store.updateDocument(doc.id, { meta_json: JSON.stringify(vectorMeta) })
        )
        if (finalDoc !== undefined) {
          tx.index.bm25.updateCachedDoc(doc.kb_id, finalDoc)
          tx.rt.vectorizedKbs.add(doc.kb_id)
        }
        if (directInlineEligible) tx.hooks.scheduleInlineDirect?.(doc.kb_id, doc.id)
      } catch (error) {
        throwIfAborted(signal)
        const msg = error instanceof Error ? error.message : String(error)
        tx.rt.warn(`embedding failed for document ${doc.id}; search will fall back to BM25: ${msg}`)
      }
    }
  } else if (vectorPolicy === 'auto') {
    const removeIds = oldVectorized && cmd.alreadyClearedOldVectors !== true
      ? oldChunks.map((chunk) => chunk.id)
      : []
    await runPostStep('vector sync schedule', () => {
      tx.index.scheduleVectorSync(doc.kb_id, doc.id, removeIds, canVectorSync)
      if (directInlineEligible) tx.hooks.scheduleInlineDirect?.(doc.kb_id, doc.id)
      if (oldVectorized && !canVectorSync && cmd.alreadyClearedOldVectors !== true) {
        tx.rt.vectorizedKbs.delete(doc.kb_id)
      }
    })
  }

  if (cmd.ensureLexicalWarm === true) {
    await runPostStep('lexical warm', () => tx.index.ensureLexicalWarm(doc.kb_id))
  }
  if (cmd.scheduleBackfill === true) {
    await runPostStep('auto vector backfill', () => tx.index.maybeScheduleAutoVectorBackfill(doc.kb_id))
  }
  if (cmd.scheduleEnrichment === true) {
    await runPostStep('enrichment schedule', () => tx.hooks.scheduleEnrichment?.(saved))
  }

  return { doc: saved, chunkRows, oldChunks, canVectorSync }
}

/** Clear all derived chunks/vectors/lexical state for one document (e.g. reset media to pending_transcribe). */
export async function clearDocumentChunks(
  tx: KbDocumentWriteContext,
  cmd: ClearDocumentChunksCommand
): Promise<KbDocumentRow | undefined> {
  const { doc, timing } = cmd
  const oldChunks = await measureIngestPhase(timing, 'dbWriteMs', () =>
    tx.rt.store.listChunks(doc.id)
  )
  const oldVectorized = isVectorIndexed(doc)
  tx.index.vectorSync.cancelDoc(doc.kb_id, doc.id)
  if (oldChunks.length > 0 && oldVectorized) {
    await tx.index.removeVectorsSafely(doc.kb_id, oldChunks.map((chunk) => chunk.id))
  }
  const nextMeta: Record<string, unknown> = { ...cmd.metaBase, vectorIndexed: false }
  delete nextMeta['vectorPending']
  delete nextMeta['multimodalEmbedPending']
  delete nextMeta['multimodalPendingChunkIds']
  delete nextMeta['directMultimodal']
  delete nextMeta['embedMode']
  const updated = await measureIngestPhase(timing, 'dbWriteMs', () =>
    tx.rt.store.updateDocument(doc.id, {
      ...cmd.rowPatch,
      status: cmd.status ?? 'pending_transcribe',
      error_message: null,
      chunk_count: 0,
      char_count: 0,
      toc_json: '[]',
      meta_json: buildMetaJson({}, [], nextMeta)
    })
  )
  if (updated === undefined) return undefined
  if (oldChunks.length > 0) {
    await measureIngestPhase(timing, 'dbWriteMs', () =>
      tx.rt.store.deleteChunksByIds(oldChunks.map((chunk) => chunk.id))
    )
    await measureIngestPhase(timing, 'bm25Ms', async () => {
      await tx.index.applySavedChunks(doc.kb_id, oldChunks, [], updated)
    })
  } else {
    applyDocMetadataToCache(tx, updated)
    await tx.index.fulltext.syncDocMeta(updated)
  }
  if (oldVectorized) tx.rt.vectorizedKbs.delete(doc.kb_id)
  return updated
}

/** Persist a metadata-only patch and converge cache, fulltext, filter v2 marker & inline parent anchors. */
export async function commitDocumentMeta(
  tx: KbDocumentWriteContext,
  cmd: CommitDocumentMetaCommand
): Promise<KbDocumentRow | undefined> {
  const saved = cmd.patch !== undefined
    ? await tx.rt.store.updateDocument(cmd.doc.id, cmd.patch)
    : cmd.doc
  if (saved === undefined) return undefined
  if (cmd.refreshInlineParent === true && isInlineImageAsset(saved)) {
    const cache = tx.index.bm25.indexCache.get(saved.kb_id)
    if (cache !== undefined) tx.index.bm25.putDoc(cache, saved)
    else {
      tx.index.bm25.bumpVersion(saved.kb_id)
      tx.index.scheduleWarmKbIndex(saved.kb_id)
    }
    await tx.hooks.clearParentDirectPendingIfSatisfied?.(saved.kb_id, saved)
    await tx.index.fulltext.syncDocMeta(saved)
    await scheduleParentAnchorVectorRefresh(tx, saved.kb_id, saved)
  } else {
    await applyDocMetaSideEffects(tx, saved, { filterFieldsChanged: cmd.filterFieldsChanged })
  }
  if (cmd.scheduleEnrichment === true) tx.hooks.scheduleEnrichment?.(saved)
  return saved
}

/** Delete a document and all derived rows/chunks/blobs/vectors/fulltext/BM25 state under the KB lock. */
export async function deleteDocumentCascade(
  tx: KbDocumentWriteContext,
  docId: string
): Promise<KbDocumentDeleteResult> {
  const doc = await tx.rt.store.getDocument(docId)
  if (doc === undefined) {
    return { deleted: false, removedDocs: [], removedChunks: 0, removedBlobs: [] }
  }
  return tx.rt.enqueueKb(doc.kb_id, async () => {
    const plan = await tx.rt.store.planDocumentDeletion(docId)
    if (plan.docs.length === 0) {
      return { deleted: false, removedDocs: [], removedChunks: 0, removedBlobs: [] }
    }
    for (const item of plan.docs) {
      tx.hooks.cancelEnrichmentsForDoc?.(item.id)
      tx.index.vectorSync.cancelDoc(item.kb_id, item.id)
      tx.hooks.cancelTranscribeDoc?.(item.kb_id, item.id)
      tx.hooks.cancelMultimodalForDoc?.(item.id)
    }
    const vectorized = plan.docs.some((item) => isVectorIndexed(item))
    if (vectorized && plan.chunkIds.length > 0) {
      await tx.index.removeVectorsSafely(doc.kb_id, plan.chunkIds)
      tx.rt.vectorizedKbs.delete(doc.kb_id)
    }
    if (plan.chunkIds.length > 0 && tx.index.usesNativeFulltext()) {
      await tx.index.fulltext.removeSafely(doc.kb_id, plan.chunkIds)
    }
    const result = await tx.rt.store.applyDocumentDeletion(plan)
    tx.hooks.invalidatePendingMultimodalScan?.()
    if (isInlineImageAsset(doc) && doc.parent_doc_id !== null) {
      await tx.hooks.clearParentDirectPendingIfSatisfied?.(doc.kb_id, doc)
      await tx.index.fulltext.syncDocMeta(doc)
    }
    tx.index.bm25.applyDeletion(doc.kb_id, plan.docs, plan.chunkIds)
    return { deleted: true, ...result }
  })
}
