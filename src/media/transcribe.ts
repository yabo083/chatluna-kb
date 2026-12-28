/**
 * Multimodal transcription (`@vision` for images/PDFs, `@listen` for audio),
 * PDF vision reparse jobs, and startup pending transcription recovery.
 *
 * Extracted from KbService to keep vision/audio execution, PDF page-image
 * fallback, timeout persistence, and batch job tracking cleanly isolated.
 */

import {
  buildMediaChunks,
  buildMetaJson,
  mergeTags,
  type SyntheticIndexResult
} from '../document/helpers.ts'
import {
  attachAssetAnchors,
  collectAssetIds,
  commitDocumentChunks,
  scheduleParentAnchorVectorRefresh,
  type KbDocumentWriteContext
} from '../document/write-tx.ts'
import type { KbBm25CacheManager } from '../index/bm25-cache.ts'
import type { VectorSyncManager } from '../index/vector-sync.ts'
import { chunkDocument } from '../infra/chunker.ts'
import {
  MAX_INGEST_TEXT_BYTES,
  MAX_MODEL_SETTING_CHARS,
  MAX_PDF_VISION_TOTAL_IMAGE_BYTES,
  MAX_TRANSCRIBE_ERROR_CHARS,
  PDF_VISION_TIMEOUT_MESSAGE,
  TRANSCRIBE_AUDIO_TIMEOUT_MS,
  TRANSCRIBE_IMAGE_TIMEOUT_MS,
  TRANSCRIBE_PDF_BASE_TIMEOUT_MS,
  TRANSCRIBE_PDF_PAGE_TIMEOUT_MS,
  TRANSCRIBE_PDF_TIMEOUT_MAX_MS,
  TRANSCRIBE_PENDING_LIMIT
} from '../infra/constants.ts'
import {
  abortError,
  isInlineImageAsset,
  isUntranscribedDirectMedia,
  metaTags,
  parseMetaJson,
  redactAndClip,
  throwIfAborted
} from '../infra/meta.ts'
import {
  audioStructuredContent,
  imageStructuredContent,
  MAX_AUDIO_TRANSCRIPT_CHARS,
  MAX_VISION_DESCRIPTION_CHARS,
  MAX_VISION_IMAGE_BYTES,
  MAX_VISION_OCR_CHARS,
  MAX_VISION_PDF_BYTES,
  parseVisionOutputText,
  readAudioMeta,
  readVisionMeta,
  VISION_PROMPT
} from '../infra/multimodal.ts'
import { InvalidArgumentError } from '../infra/policy/acl.ts'
import { redactSecrets } from '../infra/redact.ts'
import { extensionOf, mimeForExtension } from '../infra/security.ts'
import type { KbJobContext, KbJobManager } from '../runtime/job-manager.ts'
import { ensureSettingsLoaded } from '../runtime/settings.ts'
import type { KbStore } from '../runtime/store.ts'
import type { KbConfigEntry } from '../runtime/types.ts'
import type {
  KbChunkRow,
  KbDocKind,
  KbDocumentRow,
  KbJobStarted,
  KbListenFunction,
  KbSettings,
  KbVisionFunction
} from '../types.ts'
import {
  audioMetaOf,
  documentFileName,
  friendlyVisionFailure,
  hasAudioContent,
  hasVisionContent,
  sameVisionDocIdentity,
  sanitizeOutputTags,
  visionMetaOf
} from './helpers.ts'
import {
  assemblePdfVisionPages,
  countPdfVisionPages,
  extractPdfEmbeddedImages,
  MAX_PDF_EMBEDDED_IMAGES,
  normalizeVisionMarkdown,
  PDF_VISION_PROMPT,
  PDF_VISION_UNSUPPORTED_MESSAGE,
  stripVisionPageMarkers
} from './parsers/pdf-vision.ts'
import {
  TranscribeQueue,
  type TranscribeExecution,
  type TranscribeQueueJob,
  type TranscribeSettleOutcome
} from './transcribe-queue.ts'
import type {
  PdfVisionRunOutcome,
  TranscribeTrackingHooks
} from './types.ts'

export function transcribeKindOf(kind: KbDocKind): TranscribeQueueJob['kind'] {
  if (kind === 'audio') return 'audio'
  if (kind === 'pdf') return 'pdf'
  return 'image'
}

export function visionByteLimit(kind: TranscribeQueueJob['kind']): number | undefined {
  if (kind === 'image') return MAX_VISION_IMAGE_BYTES
  if (kind === 'pdf') return MAX_VISION_PDF_BYTES
  return undefined
}

export function visionTooLargeMessage(kind: TranscribeQueueJob['kind'], limit: number): string {
  return `${kind} exceeds vision size limit of ${limit} bytes`
}

export function isTranscribeCandidate(doc: KbDocumentRow, force: boolean): boolean {
  if (doc.kind !== 'image' && doc.kind !== 'audio' && doc.kind !== 'pdf') return false
  if (doc.storage_id === '') return false
  if (!force) return doc.status === 'pending_transcribe' || isUntranscribedDirectMedia(doc)
  if (doc.kind === 'pdf' && doc.status !== 'pending_transcribe') {
    const vision = parseMetaJson(doc.meta_json)['vision']
    return vision !== undefined && vision !== null
  }
  return true
}

export interface KbTranscribePorts {
  readonly transcribeTimeoutOverride?: ((job: TranscribeQueueJob) => number) | undefined
  readonly autoTranscriptionEnabled: (kind: 'image' | 'audio' | 'pdf') => boolean
  readonly queuePendingChildImages: (parentDocId: string) => Promise<void>
}

export class KbTranscribeManager {
  readonly queue: TranscribeQueue
  private readonly pdfSnapshots = new Map<number, KbDocumentRow>()
  private readonly options: {
    readonly docTx: KbDocumentWriteContext
    readonly store: KbStore
    readonly vectorSync: VectorSyncManager
    readonly bm25Cache: KbBm25CacheManager
    readonly jobs: KbJobManager
    readonly vectorizedKbs: Set<string>
    readonly visionFn: KbVisionFunction | undefined
    readonly listenFn: KbListenFunction | undefined
    readonly transcribeTimeoutOverride: ((job: TranscribeQueueJob) => number) | undefined
    readonly now: () => number
    readonly isDisposed: () => boolean
    readonly ensureSettingsLoaded: () => Promise<void>
    readonly getSettings: () => KbSettings
    readonly effectiveKb: (kbId: string) => KbConfigEntry | undefined
    readonly autoTranscriptionEnabled: (kind: 'image' | 'audio' | 'pdf') => boolean
    readonly enqueueKb: <T>(kbId: string, task: () => Promise<T>) => Promise<T>
    readonly invalidatePendingMultimodalScan: () => void
    readonly cancelMultimodalForDoc: (docId: string) => void
    readonly clearParentDirectPendingIfSatisfied: (kbId: string, child: KbDocumentRow) => Promise<void>
    readonly scheduleParentAnchorVectorRefresh: (kbId: string, child: KbDocumentRow) => Promise<void>
    readonly queuePendingChildImages: (parentDocId: string) => Promise<void>
    readonly buildMediaChunks: (label: string, title: string, content: string, docDate: string | null) => SyntheticIndexResult
    readonly applySyntheticIndex: (doc: KbDocumentRow, built: SyntheticIndexResult, metaBase: Record<string, unknown>) => Promise<KbDocumentRow | undefined>
    readonly syncDocMetaFulltext: (doc: KbDocumentRow) => Promise<void>
    readonly ensureLexicalWarm: (kbId: string) => Promise<void>
    readonly scheduleWarmKbIndex: (kbId: string) => void
    readonly maybeScheduleAutoVectorBackfill: (kbId: string) => Promise<void>
    readonly warn: (message: string) => void
  }

  constructor(docTx: KbDocumentWriteContext, ports: KbTranscribePorts) {
    this.options = {
      docTx,
      store: docTx.rt.store,
      vectorSync: docTx.index.vectorSync,
      bm25Cache: docTx.index.bm25,
      jobs: docTx.rt.jobs,
      vectorizedKbs: docTx.rt.vectorizedKbs,
      visionFn: docTx.rt.visionFn,
      listenFn: docTx.rt.listenFn,
      transcribeTimeoutOverride: ports.transcribeTimeoutOverride,
      now: docTx.rt.now,
      isDisposed: () => docTx.rt.isDisposed,
      ensureSettingsLoaded: () => ensureSettingsLoaded(docTx.rt),
      getSettings: () => docTx.rt.settings,
      effectiveKb: (kbId) => docTx.rt.effectiveKb(kbId),
      autoTranscriptionEnabled: ports.autoTranscriptionEnabled,
      enqueueKb: (kbId, task) => docTx.rt.enqueueKb(kbId, task),
      invalidatePendingMultimodalScan: () => docTx.hooks.invalidatePendingMultimodalScan?.(),
      cancelMultimodalForDoc: (docId) => docTx.hooks.cancelMultimodalForDoc?.(docId),
      clearParentDirectPendingIfSatisfied: async (kbId, child) => {
        await docTx.hooks.clearParentDirectPendingIfSatisfied?.(kbId, child)
      },
      scheduleParentAnchorVectorRefresh: (kbId, child) =>
        scheduleParentAnchorVectorRefresh(docTx, kbId, child),
      queuePendingChildImages: ports.queuePendingChildImages,
      buildMediaChunks: (label, title, content, docDate) => buildMediaChunks(label, title, content, docDate),
      applySyntheticIndex: async (doc, built, metaBase) => {
        const committed = await commitDocumentChunks(docTx, {
          doc,
          chunks: built.chunks,
          toc: built.toc,
          charCount: built.charCount,
          metaBase,
          vectorPolicy: 'auto',
          ignoreCharTotalsForImage: true,
          cancelMultimodal: false,
          scheduleEnrichment: true
        })
        return committed?.doc
      },
      syncDocMetaFulltext: (doc) => docTx.index.fulltext.syncDocMeta(doc),
      ensureLexicalWarm: (kbId) => docTx.index.ensureLexicalWarm(kbId),
      scheduleWarmKbIndex: (kbId) => docTx.index.scheduleWarmKbIndex(kbId),
      maybeScheduleAutoVectorBackfill: (kbId) => docTx.index.maybeScheduleAutoVectorBackfill(kbId),
      warn: (message) => docTx.rt.warn(message)
    }
    this.queue = new TranscribeQueue({
      concurrency: 1,
      pendingLimit: TRANSCRIBE_PENDING_LIMIT,
      timeoutMs: (job) => this.timeoutMsFor(job),
      execute: async (job, execution) => {
        try {
          await this.runTranscribeJob(job, execution)
        } catch (error) {
          const message = redactAndClip(
            error instanceof Error ? error.message : String(error),
            MAX_TRANSCRIBE_ERROR_CHARS
          )
          this.options.warn(`transcribe ${job.kind} execution failed for document ${job.docId}: ${message}`)
          throw new Error(message)
        }
      },
      warn: (message) => {
        this.options.warn(message)
      },
      onSettled: (job, outcome) => {
        const snapshot = this.pdfSnapshots.get(job.generation)
        this.pdfSnapshots.delete(job.generation)
        if (outcome === 'timeout' && job.kind === 'pdf' && snapshot !== undefined) {
          this.persistPdfTranscribeTimeout(snapshot).catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error)
            this.options.warn(`failed to persist PDF vision timeout for document ${snapshot.id}: ${message}`)
          })
        }
      }
    })
  }

  get activeCount(): number {
    return this.queue.activeCount
  }

  get pendingCount(): number {
    return this.queue.pendingCount
  }

  cancelDoc(kbId: string, docId: string): void {
    this.queue.cancelDoc(kbId, docId)
  }

  cancelKb(kbId: string): void {
    this.queue.cancelKb(kbId)
  }

  dispose(): void {
    this.queue.dispose()
    this.pdfSnapshots.clear()
  }

  timeoutMsFor(job: TranscribeQueueJob): number {
    const override = this.options.transcribeTimeoutOverride
    if (override !== undefined) {
      const raw = override(job)
      if (Number.isFinite(raw)) {
        const bounded = Math.floor(raw)
        if (bounded > 0) return Math.min(bounded, TRANSCRIBE_PDF_TIMEOUT_MAX_MS)
      }
    }
    if (job.kind === 'audio') return TRANSCRIBE_AUDIO_TIMEOUT_MS
    if (job.kind !== 'pdf') return TRANSCRIBE_IMAGE_TIMEOUT_MS
    const pages = Math.min(Math.max(1, this.options.getSettings().pdfVisionMaxPages), MAX_PDF_EMBEDDED_IMAGES)
    return Math.min(
      TRANSCRIBE_PDF_TIMEOUT_MAX_MS,
      TRANSCRIBE_PDF_BASE_TIMEOUT_MS + pages * TRANSCRIBE_PDF_PAGE_TIMEOUT_MS
    )
  }

  private async applyTranscribeFailure(
    latest: KbDocumentRow,
    kind: TranscribeQueueJob['kind'],
    message: string,
    _forced: boolean
  ): Promise<void> {
    const safeMessage = redactAndClip(message, MAX_TRANSCRIBE_ERROR_CHARS)
    const meta = parseMetaJson(latest.meta_json)
    const now = this.options.now()
    if (kind === 'audio') {
      const prior = readAudioMeta(meta)
      meta['audio'] = audioMetaOf({
        transcript: prior?.transcript ?? '',
        summary: prior?.summary,
        tags: prior?.tags,
        durationSec: prior?.durationSec,
        source: prior?.source ?? 'listen',
        status: 'failed',
        updatedAt: now,
        model: prior?.model,
        error: safeMessage
      })
    } else {
      const prior = readVisionMeta(meta)
      meta['vision'] = visionMetaOf({
        description: prior?.description ?? '',
        ocrText: prior?.ocrText,
        tags: prior?.tags,
        source: prior?.source ?? 'vision',
        status: 'failed',
        updatedAt: now,
        model: prior?.model,
        error: safeMessage
      })
    }
    let metaJson: string
    try {
      metaJson = buildMetaJson({}, [], meta)
    } catch {
      const minimal: Record<string, unknown> = {}
      if (meta['directMultimodal'] === true) minimal['directMultimodal'] = true
      if (meta['embedMode'] === 'native_multimodal' || meta['embedMode'] === 'combined_multimodal') {
        minimal['embedMode'] = meta['embedMode']
      }
      if (meta['multimodalEmbedPending'] === true) {
        minimal['multimodalEmbedPending'] = true
        const pendingIds = meta['multimodalPendingChunkIds']
        if (Array.isArray(pendingIds)) {
          minimal['multimodalPendingChunkIds'] = pendingIds.filter((id): id is string => typeof id === 'string')
        }
      }
      minimal[kind === 'audio' ? 'audio' : 'vision'] = kind === 'audio'
        ? audioMetaOf({
            transcript: '',
            source: 'listen',
            status: 'failed',
            updatedAt: now,
            error: safeMessage
          })
        : visionMetaOf({
            description: '',
            source: 'vision',
            status: 'failed',
            updatedAt: now,
            error: safeMessage
          })
      metaJson = buildMetaJson({}, [], minimal)
    }
    const keepCompleted = latest.status === 'completed' || isUntranscribedDirectMedia(latest)
    const updated = await this.options.store.updateDocument(latest.id, {
      status: keepCompleted ? 'completed' : 'pending_transcribe',
      error_message: null,
      meta_json: metaJson
    })
    if (updated === undefined) return
    this.options.invalidatePendingMultimodalScan()
    const cache = this.options.bm25Cache.indexCache.get(latest.kb_id)
    if (cache !== undefined) this.options.bm25Cache.putDoc(cache, updated)
    else {
      this.options.bm25Cache.bumpVersion(latest.kb_id)
      this.options.scheduleWarmKbIndex(latest.kb_id)
    }
  }

  /** Failure writer usable both inside an active KB lock and from startup/prechecks. */
  async failTranscribeDirect(
    kbId: string,
    docId: string,
    kind: TranscribeQueueJob['kind'],
    message: string,
    forced: boolean
  ): Promise<void> {
    if (this.options.isDisposed()) return
    const latest = await this.options.store.getDocument(docId)
    if (latest === undefined || latest.kb_id !== kbId) return
    if (!forced && latest.status !== 'pending_transcribe' && !isUntranscribedDirectMedia(latest)) return
    await this.applyTranscribeFailure(latest, kind, message, forced)
  }

  async recordRoleUnavailable(
    doc: KbDocumentRow,
    kind: TranscribeQueueJob['kind']
  ): Promise<void> {
    const error = kind === 'audio' ? '@listen role unavailable' : '@vision role unavailable'
    await this.failTranscribeDirect(doc.kb_id, doc.id, kind, error, false)
  }

  async autoScheduleTranscribe(
    doc: KbDocumentRow,
    kind: TranscribeQueueJob['kind'],
    force = false
  ): Promise<void> {
    const limit = visionByteLimit(kind)
    if (limit !== undefined && doc.byte_size > limit) {
      await this.failTranscribeDirect(doc.kb_id, doc.id, kind, visionTooLargeMessage(kind, limit), false)
      return
    }
    const unavailable = kind === 'audio' ? this.options.listenFn === undefined : this.options.visionFn === undefined
    if (unavailable) {
      await this.recordRoleUnavailable(doc, kind)
      return
    }
    this.scheduleTranscribe(doc.kb_id, doc.id, kind, force)
  }

  scheduleTranscribe(
    kbId: string,
    docId: string,
    kind: TranscribeQueueJob['kind'],
    force: boolean,
    onSettled?: (outcome: TranscribeSettleOutcome) => void
  ): boolean {
    if (this.options.isDisposed()) return false
    const job: TranscribeQueueJob = {
      kbId,
      docId,
      kind,
      ...(force ? { force: true } : {}),
      ...(onSettled === undefined ? {} : { onSettled })
    }
    return this.queue.schedule(job)
  }

  /**
   * Shared PDF @vision pipeline: try direct application/pdf input first, then
   * fall back to embedded /XObject page images. Honors AbortSignal at every
   * await boundary and never returns empty/garbage markdown.
   */
  private async runPdfVision(
    doc: KbDocumentRow,
    signal: AbortSignal | undefined,
    options: {
      bytes?: Uint8Array | undefined
      maxPages?: number | undefined
      onProgress?: ((update: { current?: number; total?: number | null; message?: string }) => void) | undefined
    } = {}
  ): Promise<PdfVisionRunOutcome> {
    throwIfAborted(signal)
    const vision = this.options.visionFn
    if (vision === undefined) throw new Error('@vision role unavailable')
    if (doc.kind !== 'pdf') throw new InvalidArgumentError('document is not a PDF')
    let bytes = options.bytes
    if (bytes === undefined) {
      if (doc.storage_id === '') throw new Error('PDF 原文件不存在或不可读')
      const loaded = await this.options.store.readBlob(doc.storage_id)
      if (loaded === undefined) throw new Error('PDF 原文件不存在或不可读')
      bytes = loaded
    }
    if (bytes.byteLength === 0) throw new Error('PDF 原文件为空')
    if (bytes.byteLength > MAX_VISION_PDF_BYTES) {
      throw new Error(visionTooLargeMessage('pdf', MAX_VISION_PDF_BYTES))
    }
    await this.options.ensureSettingsLoaded()
    throwIfAborted(signal)
    const settings = this.options.getSettings()
    const configuredModel = settings.visionModel || '@vision'
    const fileName = documentFileName(doc)
    const signalField = signal === undefined ? {} : { signal }
    const reportProgress = options.onProgress
    reportProgress?.({ current: 0, total: null, message: '正在使用视觉模型解析 PDF…' })
    try {
      const direct = await vision({
        bytes,
        mimeType: 'application/pdf',
        fileName,
        model: configuredModel,
        prompt: PDF_VISION_PROMPT,
        ...signalField
      })
      throwIfAborted(signal)
      const markdown = normalizeVisionMarkdown(typeof direct.text === 'string' ? direct.text : '')
      if (markdown === '' || stripVisionPageMarkers(markdown) === '') {
        throw new Error('视觉模型未返回有效的 PDF 文本内容')
      }
      if (Buffer.byteLength(markdown, 'utf8') > MAX_INGEST_TEXT_BYTES) {
        throw new Error('PDF 视觉解析结果超过文档内容大小限制')
      }
      const directModel =
        typeof direct.model === 'string' && direct.model.trim() !== ''
          ? redactAndClip(direct.model.trim(), MAX_MODEL_SETTING_CHARS)
          : configuredModel
      return {
        markdown,
        model: directModel,
        source: 'pdf',
        pages: Math.max(1, countPdfVisionPages(markdown))
      }
    } catch (error) {
      throwIfAborted(signal)
      const reason = friendlyVisionFailure(error)
      this.options.warn(`pdf vision direct input failed for document ${doc.id}: ${reason}`)
    }
    throwIfAborted(signal)
    reportProgress?.({ current: 0, total: null, message: '正在提取 PDF 内嵌页图…' })
    const extracted = extractPdfEmbeddedImages(bytes)
    const maxPages = Math.max(1, options.maxPages ?? settings.pdfVisionMaxPages)
    const images = extracted.slice(0, maxPages)
    if (images.length === 0) throw new Error(PDF_VISION_UNSUPPORTED_MESSAGE)
    const pageTexts: string[] = []
    let modelUsed = configuredModel
    let totalImageBytes = 0
    let totalMarkdownBytes = 0
    for (let index = 0; index < images.length; index += 1) {
      throwIfAborted(signal)
      const image = images[index]
      if (image === undefined) continue
      if (image.bytes.byteLength > MAX_VISION_IMAGE_BYTES) {
        throw new Error(`第 ${index + 1} 页内嵌图片超过视觉模型大小限制（${MAX_VISION_IMAGE_BYTES} 字节）`)
      }
      totalImageBytes += image.bytes.byteLength
      if (totalImageBytes > MAX_PDF_VISION_TOTAL_IMAGE_BYTES) {
        throw new Error('PDF 内嵌页图总大小超过视觉解析限制')
      }
      reportProgress?.({ current: index, total: images.length, message: `正在识别第 ${index + 1}/${images.length} 页` })
      const extension = image.mime === 'image/jpeg' ? 'jpg' : 'png'
      const baseName = fileName.replace(/\.[^./\\]*$/u, '') || 'page'
      let output: { text: string; model?: string }
      try {
        output = await vision({
          bytes: image.bytes,
          mimeType: image.mime,
          fileName: `${baseName}-p${index + 1}.${extension}`,
          model: configuredModel,
          prompt: PDF_VISION_PROMPT,
          ...signalField
        })
      } catch (error) {
        throwIfAborted(signal)
        throw new Error(`第 ${index + 1} 页视觉识别失败：${friendlyVisionFailure(error)}`)
      }
      throwIfAborted(signal)
      const text = normalizeVisionMarkdown(typeof output.text === 'string' ? output.text : '')
      const cleaned = stripVisionPageMarkers(text)
      if (cleaned === '') throw new Error(`第 ${index + 1} 页视觉模型未返回有效内容`)
      totalMarkdownBytes += Buffer.byteLength(cleaned, 'utf8')
      if (totalMarkdownBytes > MAX_INGEST_TEXT_BYTES) {
        throw new Error('PDF 视觉解析结果超过文档内容大小限制')
      }
      if (typeof output.model === 'string' && output.model.trim() !== '') {
        modelUsed = redactAndClip(output.model.trim(), MAX_MODEL_SETTING_CHARS)
      }
      pageTexts.push(cleaned)
    }
    const markdown = assemblePdfVisionPages(pageTexts)
    if (markdown === '') throw new Error(PDF_VISION_UNSUPPORTED_MESSAGE)
    if (Buffer.byteLength(markdown, 'utf8') > MAX_INGEST_TEXT_BYTES) {
      throw new Error('PDF 视觉解析结果超过文档内容大小限制')
    }
    reportProgress?.({ current: images.length, total: images.length, message: '正在整理 PDF 识别结果' })
    return { markdown, model: modelUsed, source: 'images', pages: pageTexts.length }
  }

  /**
   * Atomically replace a PDF's parsed content/chunks/toc/meta with vision markdown.
   * Preserves original blob, file_name, mime and kind; rolls back chunks on failure.
   */
  private async applyPdfVisionSuccess(
    doc: KbDocumentRow,
    result: PdfVisionRunOutcome,
    stopped?: () => boolean
  ): Promise<KbDocumentRow | undefined> {
    if (stopped?.() === true) throw abortError()
    const normalized = result.markdown.replace(/\r\n?/gu, '\n')
    if (normalized.trim() === '') throw new Error('视觉模型未返回有效的 PDF 文本内容')
    const redacted = redactSecrets(normalized)
    if (new TextEncoder().encode(redacted.text).byteLength > MAX_INGEST_TEXT_BYTES) {
      throw new Error('PDF 视觉解析结果超过文档内容大小限制')
    }
    const chunked = chunkDocument({
      title: doc.title,
      content: redacted.text,
      docDate: doc.doc_date,
      fileName: doc.file_name
    })
    const meta = parseMetaJson(doc.meta_json)
    const prior = readVisionMeta(meta)
    meta['vision'] = visionMetaOf({
      description: prior?.description ?? '',
      ocrText: prior?.ocrText,
      tags: prior?.tags,
      source: 'vision',
      status: 'done',
      updatedAt: this.options.now(),
      model: result.model
    })
    const committed = await commitDocumentChunks(this.options.docTx, {
      doc,
      chunks: chunked.chunks,
      toc: chunked.toc,
      charCount: chunked.charCount,
      metaBase: meta,
      redactionCounts: redacted.counts,
      vectorPolicy: 'auto',
      cancelTranscribe: false,
      cancelMultimodal: true,
      rollbackOnFailure: true,
      bestEffortPostCommit: true,
      checkStopped: stopped,
      ensureLexicalWarm: true,
      scheduleBackfill: true,
      scheduleEnrichment: true,
      afterChunksReplaced: async (chunkRows, nextMeta) => {
        const assetIds = await collectAssetIds(this.options.docTx, doc, chunkRows)
        await attachAssetAnchors(this.options.docTx, doc, assetIds, chunkRows)
        if (assetIds.length > 0) nextMeta['assets'] = assetIds
        else delete nextMeta['assets']
      }
    })
    if (committed === undefined) return undefined
    await this.bestEffortVisionCommitStep(doc, 'child image queue', () => this.options.queuePendingChildImages(doc.id))
    return committed.doc
  }

  private async bestEffortVisionCommitStep(
    doc: KbDocumentRow,
    label: string,
    task: () => void | Promise<void>
  ): Promise<void> {
    try {
      await task()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.options.warn(`post-vision ${label} failed for document ${doc.id}: ${message}`)
    }
  }

  /** Record a manual reparse failure without touching parsed content, chunks or vectors. */
  private async applyPdfVisionFailure(doc: KbDocumentRow, message: string): Promise<void> {
    if (this.options.isDisposed()) return
    const safeMessage = redactAndClip(message, MAX_TRANSCRIBE_ERROR_CHARS)
    const meta = parseMetaJson(doc.meta_json)
    const prior = readVisionMeta(meta)
    meta['vision'] = visionMetaOf({
      description: prior?.description ?? '',
      ocrText: prior?.ocrText,
      tags: prior?.tags,
      source: prior?.source ?? 'vision',
      status: 'failed',
      updatedAt: this.options.now(),
      model: prior?.model,
      error: safeMessage
    })
    let metaJson: string
    try {
      metaJson = buildMetaJson({}, [], meta)
    } catch {
      const minimal: Record<string, unknown> = {
        vision: visionMetaOf({
          description: '',
          source: 'vision',
          status: 'failed',
          updatedAt: this.options.now(),
          error: safeMessage
        })
      }
      if (meta['directMultimodal'] === true) minimal['directMultimodal'] = true
      if (meta['embedMode'] === 'native_multimodal' || meta['embedMode'] === 'combined_multimodal') {
        minimal['embedMode'] = meta['embedMode']
      }
      if (meta['multimodalEmbedPending'] === true) {
        minimal['multimodalEmbedPending'] = true
        const pendingIds = meta['multimodalPendingChunkIds']
        if (Array.isArray(pendingIds)) {
          minimal['multimodalPendingChunkIds'] = pendingIds.filter((id): id is string => typeof id === 'string')
        }
      }
      metaJson = buildMetaJson({}, [], minimal)
    }
    const updated = await this.options.store.updateDocument(doc.id, { meta_json: metaJson })
    if (updated === undefined) return
    this.options.invalidatePendingMultimodalScan()
    const cache = this.options.bm25Cache.indexCache.get(doc.kb_id)
    if (cache !== undefined) this.options.bm25Cache.putDoc(cache, updated)
    else {
      this.options.bm25Cache.bumpVersion(doc.kb_id)
      this.options.scheduleWarmKbIndex(doc.kb_id)
    }
  }

  /** Persist a failure only while the document still matches the job's blob/status snapshot. */
  private async persistPdfVisionFailure(
    snapshot: KbDocumentRow,
    message: string,
    cancelled: () => boolean
  ): Promise<void> {
    try {
      await this.options.enqueueKb(snapshot.kb_id, async () => {
        if (this.options.isDisposed() || cancelled()) return
        const latest = await this.options.store.getDocument(snapshot.id)
        if (latest === undefined || !sameVisionDocIdentity(snapshot, latest)) return
        await this.applyPdfVisionFailure(latest, message)
      })
    } catch (writeError) {
      const text = writeError instanceof Error ? writeError.message : String(writeError)
      this.options.warn(`failed to record vision failure for document ${snapshot.id}: ${text}`)
    }
  }

  /** Timeout path: token is already settled, so only identity/disposed/cancellation guards apply. */
  private async persistPdfTranscribeTimeout(snapshot: KbDocumentRow): Promise<void> {
    try {
      await this.options.enqueueKb(snapshot.kb_id, async () => {
        if (this.options.isDisposed()) return
        const latest = await this.options.store.getDocument(snapshot.id)
        if (latest === undefined || !sameVisionDocIdentity(snapshot, latest)) return
        await this.applyPdfVisionFailure(latest, PDF_VISION_TIMEOUT_MESSAGE)
      })
    } catch (writeError) {
      const text = writeError instanceof Error ? writeError.message : String(writeError)
      this.options.warn(`failed to record vision timeout for document ${snapshot.id}: ${text}`)
    }
  }

  async startPdfVisionReparseJob(docId: string): Promise<KbJobStarted> {
    const trimmed = typeof docId === 'string' ? docId.trim() : ''
    if (trimmed === '') throw new InvalidArgumentError('docId is required')
    const doc = await this.options.store.getDocument(trimmed)
    if (doc === undefined) throw new InvalidArgumentError('document not found')
    if (doc.kind !== 'pdf') throw new InvalidArgumentError('document is not a PDF')
    if (doc.storage_id === '') throw new InvalidArgumentError('document has no stored file')
    const label = doc.title.trim() || doc.file_name.trim() || doc.id
    const view = this.options.jobs.create({
      kind: 'transcribe',
      kbId: doc.kb_id,
      title: `视觉重解析：${label}`,
      run: (ctx: KbJobContext) => this.runPdfVisionReparseJob(doc.id, ctx)
    })
    return { jobId: view.id }
  }

  private async runPdfVisionReparseJob(
    docId: string,
    ctx: KbJobContext
  ): Promise<Record<string, unknown>> {
    if (this.options.isDisposed() || ctx.isCancelled() || ctx.signal.aborted) throw abortError()
    const doc = await this.options.store.getDocument(docId)
    if (doc === undefined) throw new Error('文档不存在或已被删除')
    if (doc.kind !== 'pdf' || doc.storage_id === '') throw new Error('仅支持带原文件的 PDF 文档')
    const isCancelled = (): boolean => this.options.isDisposed() || ctx.isCancelled() || ctx.signal.aborted
    ctx.progress({ current: 0, total: null, message: '正在使用视觉模型解析 PDF…' })
    let result: PdfVisionRunOutcome | undefined
    try {
      result = await this.runPdfVision(doc, ctx.signal, {
        onProgress: (update) => {
          ctx.progress(update)
        }
      })
    } catch (error) {
      if (isCancelled()) throw abortError()
      const friendly = friendlyVisionFailure(error)
      await this.persistPdfVisionFailure(doc, friendly, isCancelled)
      throw new Error(friendly)
    }
    if (result === undefined) throw abortError()
    const visionResult = result
    if (isCancelled()) throw abortError()
    ctx.progress({ current: 1, total: 2, message: '正在写入视觉解析结果' })
    let summary: Record<string, unknown> | undefined
    let stale = false
    try {
      await this.options.enqueueKb(doc.kb_id, async () => {
        if (isCancelled()) return
        const latest = await this.options.store.getDocument(doc.id)
        if (latest === undefined || !sameVisionDocIdentity(doc, latest)) {
          stale = true
          return
        }
        const updated = await this.applyPdfVisionSuccess(latest, visionResult, isCancelled)
        if (updated === undefined) return
        summary = {
          docId: updated.id,
          source: visionResult.source,
          model: visionResult.model,
          pages: visionResult.pages,
          chunkCount: updated.chunk_count,
          charCount: updated.char_count
        }
      })
    } catch (error) {
      if (isCancelled()) throw abortError()
      const friendly = friendlyVisionFailure(error)
      if (!stale) await this.persistPdfVisionFailure(doc, friendly, isCancelled)
      throw new Error(friendly)
    }
    if (isCancelled()) throw abortError()
    if (stale) throw new Error('文档已被更新，已跳过本次视觉重解析')
    if (summary === undefined) throw new Error('视觉重解析结果提交失败，请稍后重试')
    ctx.progress({ current: 2, total: 2, message: '视觉重解析完成' })
    return summary
  }

  private async runPdfTranscribeJob(
    job: TranscribeQueueJob,
    execution: TranscribeExecution,
    doc: KbDocumentRow,
    bytes: Uint8Array,
    forced: boolean
  ): Promise<void> {
    const stopped = (): boolean => this.options.isDisposed() || !execution.isCurrent()
    let result: PdfVisionRunOutcome | undefined
    try {
      result = await this.runPdfVision(doc, execution.signal, { bytes })
    } catch (error) {
      if (stopped()) return
      const message = friendlyVisionFailure(error)
      this.options.warn(`transcribe pdf failed for document ${job.docId}: ${message}`)
      await this.persistPdfVisionFailure(doc, message, stopped)
      return
    }
    if (result === undefined || stopped()) return
    const visionResult = result
    try {
      await this.options.enqueueKb(job.kbId, async () => {
        if (stopped()) return
        const latest = await this.options.store.getDocument(job.docId)
        if (latest === undefined || !sameVisionDocIdentity(doc, latest)) return
        if (!forced && latest.status !== 'pending_transcribe' && !isUntranscribedDirectMedia(latest)) return
        await this.applyPdfVisionSuccess(latest, visionResult, stopped)
      })
    } catch (error) {
      if (stopped()) return
      const message = friendlyVisionFailure(error)
      this.options.warn(`transcribe pdf commit failed for document ${job.docId}: ${message}`)
      await this.persistPdfVisionFailure(doc, message, stopped)
    }
  }

  async transcribe(input: {
    kbId?: string | undefined
    docId?: string | undefined
    force?: boolean | undefined
  }): Promise<{ queued: number; docIds: string[] }> {
    return this.transcribeInternal(input)
  }

  private async transcribeInternal(
    input: {
      kbId?: string | undefined
      docId?: string | undefined
      force?: boolean | undefined
    },
    hooks?: TranscribeTrackingHooks
  ): Promise<{ queued: number; docIds: string[] }> {
    const force = input.force === true
    const docId = typeof input.docId === 'string' ? input.docId.trim() : ''
    const kbId = typeof input.kbId === 'string' ? input.kbId.trim() : ''
    const candidates: KbDocumentRow[] = []
    if (docId !== '') {
      const doc = await this.options.store.getDocument(docId)
      if (doc !== undefined) candidates.push(doc)
    } else if (kbId !== '') {
      const rows = await this.options.store.listDocuments(kbId)
      for (const doc of rows) {
        if (doc.kb_id !== kbId) continue
        if (!isTranscribeCandidate(doc, force)) continue
        candidates.push(doc)
      }
    }
    const docIds: string[] = []
    for (const doc of candidates) {
      if (hooks?.shouldStop?.() === true) break
      if (!isTranscribeCandidate(doc, force)) continue
      const kind = transcribeKindOf(doc.kind)
      const limit = visionByteLimit(kind)
      if (limit !== undefined && doc.byte_size > limit) {
        await this.failTranscribeDirect(doc.kb_id, doc.id, kind, visionTooLargeMessage(kind, limit), force)
        continue
      }
      const registration = hooks?.register(doc.kb_id, doc.id, kind)
      if (this.scheduleTranscribe(doc.kb_id, doc.id, kind, force, registration?.onSettled)) {
        docIds.push(doc.id)
      } else {
        registration?.discard()
      }
    }
    return { queued: docIds.length, docIds }
  }

  async startTranscribeJob(input: {
    kbId?: string | undefined
    docId?: string | undefined
    force?: boolean | undefined
  }): Promise<KbJobStarted> {
    const docId = typeof input.docId === 'string' ? input.docId.trim() : ''
    const kbId = typeof input.kbId === 'string' ? input.kbId.trim() : ''
    let targetDoc: KbDocumentRow | undefined
    let targetKb: KbConfigEntry | undefined
    if (docId !== '') {
      targetDoc = await this.options.store.getDocument(docId)
      if (targetDoc === undefined) throw new InvalidArgumentError('document not found')
      targetKb = this.options.effectiveKb(targetDoc.kb_id)
      if (targetKb === undefined) throw new InvalidArgumentError('knowledge base not found')
    } else if (kbId !== '') {
      targetKb = this.options.effectiveKb(kbId)
      if (targetKb === undefined) throw new InvalidArgumentError('knowledge base not found')
    } else {
      throw new InvalidArgumentError('docId or kbId is required')
    }
    const jobKbId = targetDoc?.kb_id ?? kbId
    const label = targetDoc?.title ?? targetKb?.name ?? kbId
    const normalizedInput = {
      ...(docId === '' ? {} : { docId }),
      ...(kbId === '' ? {} : { kbId }),
      ...(input.force === true ? { force: true } : {})
    }
    const view = this.options.jobs.create({
      kind: 'transcribe',
      kbId: jobKbId === '' ? null : jobKbId,
      title: `识别/转写：${label}`,
      run: (ctx: KbJobContext) => this.runTranscribeBatchJob(ctx, normalizedInput)
    })
    return { jobId: view.id }
  }

  private async runTranscribeBatchJob(
    ctx: KbJobContext,
    input: {
      kbId?: string | undefined
      docId?: string | undefined
      force?: boolean | undefined
    }
  ): Promise<Record<string, unknown>> {
    type TrackedDoc = {
      kbId: string
      docId: string
      promise: Promise<TranscribeSettleOutcome>
      resolve: (outcome: TranscribeSettleOutcome) => void
      settled: boolean
    }
    const tracked: TrackedDoc[] = []
    const settleEntry = (entry: TrackedDoc, outcome: TranscribeSettleOutcome): void => {
      if (entry.settled) return
      entry.settled = true
      entry.resolve(outcome)
    }
    const cancelTracked = (): void => {
      for (const entry of tracked) {
        if (!entry.settled) this.queue.cancelDoc(entry.kbId, entry.docId)
      }
      for (const entry of tracked) settleEntry(entry, 'cancelled')
    }
    const onAbort = (): void => {
      cancelTracked()
    }
    ctx.signal.addEventListener('abort', onAbort, { once: true })
    try {
      if (ctx.signal.aborted || this.options.isDisposed()) {
        cancelTracked()
        return { queued: 0, docIds: [] }
      }
      try {
        await this.transcribeInternal(input, {
          shouldStop: () => ctx.signal.aborted || this.options.isDisposed(),
          register: (entryKbId, entryDocId) => {
            const { promise, resolve } = Promise.withResolvers<TranscribeSettleOutcome>()
            const entry: TrackedDoc = {
              kbId: entryKbId,
              docId: entryDocId,
              promise,
              resolve,
              settled: false
            }
            tracked.push(entry)
            return {
              onSettled: (outcome) => {
                settleEntry(entry, outcome)
              },
              discard: () => {
                const index = tracked.indexOf(entry)
                if (index !== -1) tracked.splice(index, 1)
                settleEntry(entry, 'cancelled')
              }
            }
          }
        })
      } catch (error) {
        cancelTracked()
        throw error
      }
      if (ctx.signal.aborted || this.options.isDisposed()) {
        cancelTracked()
        return { queued: 0, docIds: [] }
      }
      const queued = tracked.length
      if (queued === 0) return { queued: 0, docIds: [] }
      const docIds = tracked.map((entry) => entry.docId)
      ctx.progress({ current: 0, total: queued, message: `0/${queued}` })
      let completed = 0
      let failed = 0
      const outcomes = await Promise.all(
        tracked.map(async (entry) => {
          const outcome = await entry.promise
          completed += 1
          if (outcome === 'failed' || outcome === 'timeout') failed += 1
          ctx.progress({ current: completed, total: queued, message: `${completed}/${queued}` })
          return outcome
        })
      )
      if (ctx.signal.aborted) {
        return { queued, docIds, cancelled: true }
      }
      const cancelled = outcomes.some((outcome) => outcome === 'cancelled')
      return {
        queued,
        docIds,
        ...(failed > 0 ? { failed } : {}),
        ...(cancelled ? { cancelled: true } : {})
      }
    } finally {
      ctx.signal.removeEventListener('abort', onAbort)
    }
  }

  /** Startup sweep for pending_transcribe rows; skips failed, disabled and empty-blob records. */
  async recoverPendingTranscriptions(): Promise<void> {
    if (this.options.isDisposed()) return
    await this.options.ensureSettingsLoaded()
    const settings = this.options.getSettings()
    let rows: KbDocumentRow[]
    try {
      rows = await this.options.store.listDocumentsByStatus('pending_transcribe')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.options.warn(`pending transcription recovery scan failed: ${message}`)
      return
    }
    for (const doc of rows) {
      if (this.options.isDisposed()) return
      if (doc.storage_id === '' || doc.byte_size <= 0) continue
      if (this.options.effectiveKb(doc.kb_id) === undefined) continue
      const meta = parseMetaJson(doc.meta_json)
      if (doc.kind === 'audio') {
        if (!this.options.autoTranscriptionEnabled('audio')) continue
        if (doc.byte_size > settings.audioMaxMb * 1024 * 1024) continue
        const audio = readAudioMeta(meta)
        if (audio?.status === 'failed' || hasAudioContent(audio)) continue
        await this.autoScheduleTranscribe(doc, 'audio')
        continue
      }
      if (doc.kind === 'image') {
        if (!this.options.autoTranscriptionEnabled('image')) continue
        if (doc.byte_size > MAX_VISION_IMAGE_BYTES) continue
        const vision = readVisionMeta(meta)
        if (vision?.status === 'failed' || hasVisionContent(vision)) continue
        await this.autoScheduleTranscribe(doc, 'image')
        continue
      }
      if (doc.kind === 'pdf') {
        if (!this.options.autoTranscriptionEnabled('pdf')) continue
        const vision = readVisionMeta(meta)
        if (vision?.status === 'failed') continue
        const pageCount = meta['pageCount']
        if (typeof pageCount === 'number' && pageCount > settings.pdfVisionMaxPages) continue
        await this.autoScheduleTranscribe(doc, 'pdf')
      }
    }
  }

  private async recordTranscribeFailure(
    job: TranscribeQueueJob,
    execution: TranscribeExecution,
    message: string,
    forced = job.force === true
  ): Promise<void> {
    await this.options.enqueueKb(job.kbId, async () => {
      if (this.options.isDisposed() || !execution.isCurrent()) return
      const latest = await this.options.store.getDocument(job.docId)
      if (latest === undefined || latest.kb_id !== job.kbId) return
      if (!execution.isCurrent()) return
      if (!forced && latest.status !== 'pending_transcribe' && !isUntranscribedDirectMedia(latest)) return
      await this.applyTranscribeFailure(latest, job.kind, message, forced)
    })
  }

  private async runTranscribeJob(job: TranscribeQueueJob, execution: TranscribeExecution): Promise<void> {
    if (this.options.isDisposed()) return
    const forced = job.force === true
    const doc = await this.options.store.getDocument(job.docId)
    if (doc === undefined || doc.kb_id !== job.kbId) return
    if (!forced && doc.status !== 'pending_transcribe' && !isUntranscribedDirectMedia(doc)) return
    if (job.kind === 'pdf' && doc.kind === 'pdf') {
      this.pdfSnapshots.set(execution.generation, doc)
    }
    const limit = visionByteLimit(job.kind)
    if (limit !== undefined && doc.byte_size > limit) {
      await this.recordTranscribeFailure(job, execution, visionTooLargeMessage(job.kind, limit), forced)
      return
    }
    if (doc.storage_id === '') return
    const bytes = await this.options.store.readBlob(doc.storage_id)
    if (bytes === undefined) return
    if (limit !== undefined && bytes.byteLength > limit) {
      await this.recordTranscribeFailure(job, execution, visionTooLargeMessage(job.kind, limit), forced)
      return
    }
    await this.options.ensureSettingsLoaded()
    if (this.options.isDisposed() || !execution.isCurrent()) return
    const isAudio = job.kind === 'audio'
    const role = isAudio ? '@listen' : '@vision'
    if (isAudio ? this.options.listenFn === undefined : this.options.visionFn === undefined) {
      await this.recordTranscribeFailure(job, execution, `${role} role unavailable`, forced)
      return
    }
    const settings = this.options.getSettings()
    const model = isAudio
      ? (settings.listenModel || '@listen')
      : (settings.visionModel || '@vision')
    if (job.kind === 'pdf') {
      await this.runPdfTranscribeJob(job, execution, doc, bytes, forced)
      return
    }
    let fallbackExt = 'png'
    if (isAudio) fallbackExt = 'mp3'
    const mimeType = doc.mime || mimeForExtension(extensionOf(doc.file_name) || fallbackExt)
    const signalField = execution.signal === undefined ? {} : { signal: execution.signal }
    let output: { text: string; model?: string }
    try {
      if (isAudio) {
        const listen = this.options.listenFn
        if (listen === undefined) throw new Error('@listen role unavailable')
        output = await listen({
          bytes,
          mimeType,
          fileName: doc.file_name,
          model,
          ...signalField
        })
      } else {
        const vision = this.options.visionFn
        if (vision === undefined) throw new Error('@vision role unavailable')
        output = await vision({
          bytes,
          mimeType,
          fileName: doc.file_name,
          model,
          prompt: VISION_PROMPT,
          ...signalField
        })
      }
    } catch (error) {
      if (this.options.isDisposed()) return
      const rawMessage = error instanceof Error ? error.message : String(error)
      const message = redactAndClip(rawMessage, MAX_TRANSCRIBE_ERROR_CHARS)
      this.options.warn(`transcribe ${job.kind} failed for document ${job.docId}: ${message}`)
      await this.recordTranscribeFailure(job, execution, message, forced)
      return
    }
    if (this.options.isDisposed() || !execution.isCurrent()) return
    const rawText = typeof output.text === 'string' ? output.text : ''
    const candidateModel =
      typeof output.model === 'string' && output.model.trim() !== '' ? output.model.trim() : model
    const outputModel = redactAndClip(candidateModel, MAX_MODEL_SETTING_CHARS)
    if (isAudio) {
      const transcript = redactAndClip(rawText, MAX_AUDIO_TRANSCRIPT_CHARS)
      if (transcript === '') {
        await this.recordTranscribeFailure(job, execution, 'listen returned empty transcript', forced)
        return
      }
      try {
        await this.options.enqueueKb(job.kbId, async () => {
          if (this.options.isDisposed() || !execution.isCurrent()) return
          const latest = await this.options.store.getDocument(job.docId)
          if (latest === undefined || latest.kb_id !== job.kbId) return
          if (!forced && latest.status !== 'pending_transcribe' && !isUntranscribedDirectMedia(latest)) return
          this.options.cancelMultimodalForDoc(latest.id)
          const meta = parseMetaJson(latest.meta_json)
          const prior = readAudioMeta(meta)
          const audio = audioMetaOf({
            transcript,
            summary: prior?.summary,
            tags: prior?.tags,
            durationSec: prior?.durationSec,
            source: 'listen',
            status: 'done',
            updatedAt: this.options.now(),
            model: outputModel
          })
          meta['audio'] = audio
          const top = mergeTags(metaTags(latest.meta_json), audio.tags ?? [])
          if (top.length > 0) meta['tags'] = top
          else delete meta['tags']
          if (latest.kind !== 'audio' || latest.parent_doc_id !== null) return
          const built = this.options.buildMediaChunks(
            '音频',
            latest.title,
            audioStructuredContent(latest.title, audio),
            latest.doc_date
          )
          await this.options.applySyntheticIndex(latest, built, meta)
          await this.options.ensureLexicalWarm(job.kbId)
          await this.options.maybeScheduleAutoVectorBackfill(job.kbId)
        })
      } catch (error) {
        if (this.options.isDisposed()) return
        const message = redactAndClip(
          error instanceof Error ? error.message : String(error),
          MAX_TRANSCRIBE_ERROR_CHARS
        )
        this.options.warn(`transcribe audio commit failed for document ${job.docId}: ${message}`)
        await this.recordTranscribeFailure(job, execution, message, forced)
      }
      return
    }
    const parsed = parseVisionOutputText(rawText)
    const description = redactAndClip(parsed.description, MAX_VISION_DESCRIPTION_CHARS)
    const ocrText = parsed.ocrText === undefined ? '' : redactAndClip(parsed.ocrText, MAX_VISION_OCR_CHARS)
    const tags = sanitizeOutputTags(parsed.tags)
    if (description === '' && ocrText === '') {
      await this.recordTranscribeFailure(job, execution, 'vision returned empty description', forced)
      return
    }
    try {
      await this.options.enqueueKb(job.kbId, async () => {
        if (this.options.isDisposed() || !execution.isCurrent()) return
        const latest = await this.options.store.getDocument(job.docId)
        if (latest === undefined || latest.kb_id !== job.kbId) return
        if (!forced && latest.status !== 'pending_transcribe' && !isUntranscribedDirectMedia(latest)) return
        this.options.cancelMultimodalForDoc(latest.id)
        const meta = parseMetaJson(latest.meta_json)
        const prior = readVisionMeta(meta)
        const mergedTags = sanitizeOutputTags([...(prior?.tags ?? []), ...(tags ?? [])])
        const vision = visionMetaOf({
          description,
          ocrText,
          tags: mergedTags,
          source: 'vision',
          status: 'done',
          updatedAt: this.options.now(),
          model: outputModel
        })
        meta['vision'] = vision
        delete meta['directMultimodal']
        delete meta['embedMode']
        const top = mergeTags(metaTags(latest.meta_json), mergedTags ?? [])
        if (top.length > 0) meta['tags'] = top
        else delete meta['tags']
        if (isInlineImageAsset(latest)) {
          const updated = await this.options.store.updateDocument(latest.id, {
            status: 'completed',
            error_message: null,
            meta_json: buildMetaJson({}, [], meta)
          })
          if (updated === undefined) return
          const cache = this.options.bm25Cache.indexCache.get(job.kbId)
          if (cache !== undefined) this.options.bm25Cache.putDoc(cache, updated)
          else {
            this.options.bm25Cache.bumpVersion(job.kbId)
            this.options.scheduleWarmKbIndex(job.kbId)
          }
          await this.options.clearParentDirectPendingIfSatisfied(job.kbId, updated)
          await this.options.syncDocMetaFulltext(updated)
          await this.options.scheduleParentAnchorVectorRefresh(job.kbId, updated)
          return
        }
        if (latest.kind !== 'image') return
        const built = this.options.buildMediaChunks(
          '图片',
          latest.title,
          imageStructuredContent(latest.title, vision),
          latest.doc_date
        )
        await this.options.applySyntheticIndex(latest, built, meta)
        await this.options.ensureLexicalWarm(job.kbId)
        await this.options.maybeScheduleAutoVectorBackfill(job.kbId)
      })
    } catch (error) {
      if (this.options.isDisposed()) return
      const message = redactAndClip(
        error instanceof Error ? error.message : String(error),
        MAX_TRANSCRIBE_ERROR_CHARS
      )
      this.options.warn(`transcribe ${job.kind} commit failed for document ${job.docId}: ${message}`)
      await this.recordTranscribeFailure(job, execution, message, forced)
    }
  }
}
