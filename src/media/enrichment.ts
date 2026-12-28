/**
 * Plugin extension registry and background document enrichment pipeline.
 *
 * Extracted from KbService to keep custom extractor/enricher lifecycle,
 * per-enricher abort tracking, and bounded enrichment writes self-contained.
 */

import {
  explicitTagsOf,
  mergeTags,
  metaFrontmatterOf,
  reconstructChunkText
} from '../document/helpers.ts'
import {
  commitDocumentChunks,
  commitDocumentMeta,
  type KbDocumentWriteContext
} from '../document/write-tx.ts'
import { chunkDocument } from '../infra/chunker.ts'
import {
  ENRICHMENT_WAIT_TIMEOUT_MS,
  MAX_ENRICH_PENDING,
  MAX_INGEST_TEXT_BYTES,
  MAX_META_BYTES
} from '../infra/constants.ts'
import { isInlineImageAsset, metaTags, parseMetaJson } from '../infra/meta.ts'
import { redactSecrets } from '../infra/redact.ts'
import { KeyedCoalescingQueue, type KeyedQueueExecution } from '../runtime/queue.ts'
import type {
  KbDocKind,
  KbDocumentRow,
  KbEnricher,
  KbExtractor
} from '../types.ts'
import { KbExtensionRegistry, type RegisteredEnricher } from './extensions.ts'
import {
  canonicalEnricherContentHash,
  cloneEnricherMeta,
  fitEnrichments,
  isCustomExtractorDoc,
  readEnrichmentRecords,
  runBoundedExtensionCall,
  sha256Hex,
  validateEnricherOutput
} from './helpers.ts'
import type { EnricherOutcome, EnrichJob, EnrichmentRecord } from './types.ts'

export type ApplyEnricherContentUpdateFn = (
  doc: KbDocumentRow,
  input: {
    content: string
    tags?: readonly string[]
    metaPatch?: Record<string, unknown>
    skipEnrichers?: boolean
  }
) => Promise<unknown>

export class KbEnrichmentManager {
  readonly registry = new KbExtensionRegistry()
  private readonly queue: KeyedCoalescingQueue<EnrichJob>
  private readonly activeControllers = new Map<string, Set<AbortController>>()
  private readonly docTx: KbDocumentWriteContext
  private readonly options: {
    readonly docTx: KbDocumentWriteContext
    readonly store: KbDocumentWriteContext['rt']['store']
    readonly now: () => number
    readonly isDisposed: () => boolean
    readonly enqueueKb: <T>(kbId: string, task: () => Promise<T>) => Promise<T>
    readonly applyContentUpdate: ApplyEnricherContentUpdateFn
    readonly warn: (message: string) => void
  }

  constructor(docTx: KbDocumentWriteContext, applyContentUpdate: ApplyEnricherContentUpdateFn) {
    this.docTx = docTx
    this.options = {
      docTx,
      store: docTx.rt.store,
      now: docTx.rt.now,
      isDisposed: () => docTx.rt.isDisposed,
      enqueueKb: (kbId, task) => docTx.rt.enqueueKb(kbId, task),
      applyContentUpdate,
      warn: (message) => docTx.rt.warn(message)
    }
    this.queue = new KeyedCoalescingQueue<EnrichJob>({
      keyOf: (job) => job.docId,
      groupOf: (job) => job.kbId,
      concurrency: 1,
      pendingLimit: MAX_ENRICH_PENDING,
      coalescePending: (existing, incoming) => (existing.version === incoming.version ? 'ignore' : incoming),
      onActiveDuplicate: (active, incoming) => (active.version === incoming.version ? 'ignore' : 'abort-and-enqueue'),
      execute: (job, execution) => this.runEnrichmentChain(job.docId, job.kbId, execution),
      onError: (job, error, cancelled) => {
        if (cancelled || this.options.isDisposed()) return
        const message = error instanceof Error ? error.message : String(error)
        this.options.warn(`enrichment failed for document ${job.docId}: ${message}`)
      },
      onOverflow: (job) => {
        this.options.warn(`enrichment queue is full (${MAX_ENRICH_PENDING}); dropping document ${job.docId}`)
      },
      warn: (message) => this.options.warn(message)
    })
  }

  get activeCount(): number {
    return this.queue.activeCount
  }

  get pendingCount(): number {
    return this.queue.pendingCount
  }

  registerExtractor(extractor: KbExtractor): () => void {
    return this.registry.registerExtractor(extractor)
  }

  registerEnricher(enricher: KbEnricher): () => void {
    const disposeRegistration = this.registry.registerEnricher(enricher)
    const id = enricher.id.trim()
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      disposeRegistration()
      this.cancelForEnricher(id)
    }
  }

  /** Test helper: resolves when queued/active enrichment work settles (bounded). */
  waitForEnrichments(docId?: string): Promise<void> {
    const target = typeof docId === 'string' ? docId.trim() : ''
    const id = target === '' ? undefined : target
    return this.queue.waitForIdle(id, ENRICHMENT_WAIT_TIMEOUT_MS)
  }

  cancelForDoc(docId: string): void {
    this.queue.cancelKey(docId)
  }

  cancelForKb(kbId: string): void {
    this.queue.cancelGroup(kbId)
  }

  schedule(doc: KbDocumentRow): void {
    if (this.options.isDisposed()) return
    if (doc.status !== 'completed') return
    if (isInlineImageAsset(doc)) return
    if (!this.registry.hasEnrichers()) return
    const version = `${doc.content_sha256}:${doc.updated_at}`
    this.queue.schedule({ docId: doc.id, kbId: doc.kb_id, version })
  }

  dispose(): void {
    this.registry.clear()
    this.queue.dispose()
    for (const controllers of this.activeControllers.values()) {
      for (const controller of controllers) controller.abort()
    }
    this.activeControllers.clear()
  }

  private cancelForEnricher(id: string): void {
    const controllers = this.activeControllers.get(id)
    if (controllers !== undefined) {
      for (const controller of controllers) controller.abort()
      this.activeControllers.delete(id)
    }
    if (!this.registry.hasEnrichers()) {
      this.queue.cancelAll()
    }
  }

  private trackController(id: string, controller: AbortController): void {
    let set = this.activeControllers.get(id)
    if (set === undefined) {
      set = new Set<AbortController>()
      this.activeControllers.set(id, set)
    }
    set.add(controller)
  }

  private untrackController(id: string, controller: AbortController): void {
    const set = this.activeControllers.get(id)
    if (set !== undefined) {
      set.delete(controller)
      if (set.size === 0) this.activeControllers.delete(id)
    }
  }

  private enrichmentStillCurrent(
    registration: RegisteredEnricher,
    execution: KeyedQueueExecution
  ): boolean {
    if (this.options.isDisposed()) return false
    if (!this.registry.isEnricherCurrent(registration)) return false
    return execution.isCurrent()
  }

  private async readEnricherContent(doc: KbDocumentRow): Promise<string> {
    if (doc.kind === 'text' && doc.storage_id !== '' && !isCustomExtractorDoc(doc)) {
      try {
        const bytes = await this.options.store.readBlob(doc.storage_id)
        if (bytes !== undefined) return new TextDecoder().decode(bytes)
      } catch {
        // fall through to chunk reconstruction
      }
    }
    const chunks = await this.options.store.listChunks(doc.id)
    return reconstructChunkText(chunks)
  }

  private buildEnricherInput(doc: KbDocumentRow, content: string): {
    kbId: string
    docId: string
    title: string
    kind: KbDocKind
    content: string
    tags: readonly string[]
    meta: Record<string, unknown>
  } {
    return {
      kbId: doc.kb_id,
      docId: doc.id,
      title: doc.title,
      kind: doc.kind,
      content,
      tags: metaTags(doc.meta_json),
      meta: cloneEnricherMeta(parseMetaJson(doc.meta_json))
    }
  }

  private async runEnrichmentChain(
    docId: string,
    kbId: string,
    execution: KeyedQueueExecution
  ): Promise<void> {
    if (this.options.isDisposed() || !execution.isCurrent()) return
    const doc = await this.options.store.getDocument(docId)
    if (doc === undefined || doc.kb_id !== kbId || doc.status !== 'completed' || isInlineImageAsset(doc)) return
    if (!execution.isCurrent()) return
    const registrations = this.registry.enrichersForKind(doc.kind)
    if (registrations.length === 0) return
    const content = await this.readEnricherContent(doc)
    if (content.trim() === '') return
    const currentSha = sha256Hex(content)
    const prior = readEnrichmentRecords(parseMetaJson(doc.meta_json))
    const pending = registrations.filter((registration) => prior[registration.id]?.contentSha !== currentSha)
    if (pending.length === 0) return
    const outcomes: EnricherOutcome[] = []
    let nextContent: string | undefined
    for (const registration of pending) {
      if (!this.enrichmentStillCurrent(registration, execution)) break
      const controller = new AbortController()
      const onParentAbort = (): void => controller.abort()
      if (execution.signal.aborted) controller.abort()
      else execution.signal.addEventListener('abort', onParentAbort, { once: true })
      this.trackController(registration.id, controller)
      let raw: unknown = undefined
      try {
        const snapshot = this.buildEnricherInput(doc, content)
        raw = await runBoundedExtensionCall(
          (signal) => registration.enricher.enrich(snapshot, { signal }),
          registration.timeoutMs,
          undefined,
          controller,
          `enricher ${registration.id}`
        )
      } catch (error) {
        if (this.enrichmentStillCurrent(registration, execution)) {
          const message = error instanceof Error ? error.message : String(error)
          this.options.warn(`enricher ${registration.id} failed for document ${docId}: ${message}`)
        }
        continue
      } finally {
        execution.signal.removeEventListener('abort', onParentAbort)
        this.untrackController(registration.id, controller)
      }
      if (!this.enrichmentStillCurrent(registration, execution)) break
      if (controller.signal.aborted) continue
      const parsed = validateEnricherOutput(raw, doc)
      if (parsed === undefined) {
        this.options.warn(`enricher ${registration.id} returned an invalid result for document ${docId}`)
        continue
      }
      if (parsed.content !== undefined) nextContent = parsed.content
      outcomes.push({
        id: registration.id,
        tags: parsed.tags,
        summary: parsed.summary,
        meta: parsed.meta
      })
    }
    if (outcomes.length === 0 || this.options.isDisposed()) return
    const finalSha = nextContent !== undefined
      ? canonicalEnricherContentHash(doc, nextContent)
      : currentSha
    await this.options.enqueueKb(kbId, async () => {
      if (this.options.isDisposed()) return
      await this.applyEnrichmentOutcomes(docId, kbId, execution, nextContent, outcomes, finalSha)
    })
  }

  private async applyEnrichmentOutcomes(
    docId: string,
    kbId: string,
    execution: KeyedQueueExecution,
    finalContent: string | undefined,
    outcomes: readonly EnricherOutcome[],
    finalSha: string
  ): Promise<void> {
    const latest = await this.options.store.getDocument(docId)
    if (latest === undefined || latest.kb_id !== kbId || latest.status !== 'completed' || isInlineImageAsset(latest)) return
    if (!execution.isCurrent()) return
    const meta = parseMetaJson(latest.meta_json)
    const prior = readEnrichmentRecords(meta)
    const nextRecord: Record<string, EnrichmentRecord> = { ...prior }
    const now = this.options.now()
    for (const outcome of outcomes) {
      const previous = nextRecord[outcome.id]
      nextRecord[outcome.id] = {
        ...(previous ?? {}),
        contentSha: finalSha,
        ...(outcome.summary !== undefined ? { summary: outcome.summary } : {}),
        ...(outcome.meta !== undefined ? { meta: outcome.meta } : {}),
        updatedAt: now
      }
    }
    const existingExplicit = explicitTagsOf(meta, latest.meta_json)
    const addedTags: string[] = []
    for (const outcome of outcomes) {
      for (const tag of outcome.tags) {
        if (!addedTags.includes(tag)) addedTags.push(tag)
      }
    }
    const nextExplicitTags = addedTags.length > 0 ? mergeTags(existingExplicit, addedTags) : existingExplicit
    const frontmatterTags = metaFrontmatterOf(meta)?.tags ?? []
    const mergedTags = mergeTags(nextExplicitTags, frontmatterTags)

    if (finalContent !== undefined && latest.kind === 'text') {
      const baseMeta: Record<string, unknown> = { ...meta }
      if (mergedTags.length > 0) baseMeta['tags'] = mergedTags
      else delete baseMeta['tags']
      if (nextExplicitTags.length > 0) baseMeta['explicitTags'] = nextExplicitTags
      else delete baseMeta['explicitTags']
      delete baseMeta['enrichments']
      const fitted = fitEnrichments(baseMeta, nextRecord)
      try {
        await this.options.applyContentUpdate(latest, {
          content: finalContent,
          ...(addedTags.length > 0 ? { tags: nextExplicitTags } : {}),
          metaPatch: { enrichments: fitted },
          skipEnrichers: true
        })
        return
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.options.warn(`enricher content update failed for document ${docId}: ${message}`)
      }
    }

    if (finalContent !== undefined && latest.kind === 'pdf') {
      const baseMeta: Record<string, unknown> = { ...meta }
      if (mergedTags.length > 0) baseMeta['tags'] = mergedTags
      else delete baseMeta['tags']
      if (nextExplicitTags.length > 0) baseMeta['explicitTags'] = nextExplicitTags
      else delete baseMeta['explicitTags']
      delete baseMeta['enrichments']
      const fitted = fitEnrichments(baseMeta, nextRecord)
      try {
        const updated = await this.applyEnrichedPdfContent(latest, finalContent, fitted, mergedTags, nextExplicitTags)
        if (updated !== undefined) return
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.options.warn(`enricher PDF content update failed for document ${docId}: ${message}`)
      }
    }

    const current = (await this.options.store.getDocument(docId)) ?? latest
    if (current.status !== 'completed' || !execution.isCurrent()) return
    const currentMeta = parseMetaJson(current.meta_json)
    const baseMeta: Record<string, unknown> = { ...currentMeta }
    if (mergedTags.length > 0) baseMeta['tags'] = mergedTags
    else delete baseMeta['tags']
    if (nextExplicitTags.length > 0) baseMeta['explicitTags'] = nextExplicitTags
    else delete baseMeta['explicitTags']
    delete baseMeta['enrichments']
    baseMeta['enrichments'] = fitEnrichments(baseMeta, nextRecord)
    const json = JSON.stringify(baseMeta)
    if (new TextEncoder().encode(json).byteLength > MAX_META_BYTES) {
      this.options.warn(`enrichment metadata overflow for document ${docId}; result dropped`)
      return
    }
    const prevTags = metaTags(current.meta_json)
    const tagsActuallyChanged =
      prevTags.length !== mergedTags.length || prevTags.some((tag, index) => tag !== mergedTags[index])
    await commitDocumentMeta(this.options.docTx, {
      doc: current,
      patch: { meta_json: json },
      filterFieldsChanged: tagsActuallyChanged
    })
  }

  private async applyEnrichedPdfContent(
    doc: KbDocumentRow,
    content: string,
    enrichments: Record<string, EnrichmentRecord>,
    mergedTags: readonly string[],
    explicitTags: readonly string[]
  ): Promise<KbDocumentRow | undefined> {
    const redacted = redactSecrets(content)
    const bytes = new TextEncoder().encode(redacted.text)
    if (bytes.byteLength > MAX_INGEST_TEXT_BYTES) throw new Error('content exceeds size limit')
    const baseMeta: Record<string, unknown> = { ...parseMetaJson(doc.meta_json) }
    if (mergedTags.length > 0) baseMeta['tags'] = [...mergedTags]
    else delete baseMeta['tags']
    if (explicitTags.length > 0) baseMeta['explicitTags'] = [...explicitTags]
    else delete baseMeta['explicitTags']
    delete baseMeta['enrichments']
    const chunked = chunkDocument({
      title: doc.title,
      content: redacted.text,
      docDate: doc.doc_date,
      fileName: doc.file_name
    })
    const fitted = fitEnrichments(baseMeta, enrichments)
    const nextMeta: Record<string, unknown> = { ...baseMeta, enrichments: fitted }
    const committed = await commitDocumentChunks(this.options.docTx, {
      doc,
      chunks: chunked.chunks,
      toc: chunked.toc,
      charCount: chunked.charCount,
      metaBase: nextMeta,
      redactionCounts: redacted.redacted ? redacted.counts : [],
      vectorPolicy: 'auto',
      cancelTranscribe: true,
      cancelMultimodal: false,
      scheduleBackfill: true
    })
    return committed?.doc
  }
}
