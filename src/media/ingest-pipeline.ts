/**
 * Multimodal & document ingestion pipeline: text/file/URL/ZIP/image/audio
 * intake, format parsing, inline-image materialization, duplicate handling,
 * and startup stuck-document recovery.
 *
 * Every document/chunk persistence + index-sync commit flows through
 * `src/document/write-tx.ts` (`commitDocumentChunks`, `clearDocumentChunks`,
 * `applyDocMetadataToCache`).
 *
 * Layer: `media/` — depends ONLY on `../types.ts`, `../infra/*`,
 * `../runtime/*`, `../index/*`, `../document/*`, and sibling `media/*`
 * (NEVER imports `search/` or `service.ts`).
 */

import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import {
  buildMediaChunks,
  buildMetaJson,
  composeImagePlaceholders,
  createIngestClock,
  explicitTagsOf,
  finalizeIngestTimings,
  measureIngestPhase,
  measureIngestPhaseSync,
  mergeRedactionCounts,
  mergeTags,
  normalizeDateField,
  normalizeTags,
  parseDocumentFrontmatter,
  prepareMediaText,
  visionMetaOf,
  type IngestInlineImage,
  type IngestPhaseClock,
  type LoadedIngestImage,
  type PreparedContentSave,
  type PreparedInlineImages,
  type PreparedTextImage,
  type SyntheticIndexResult
} from '../document/helpers.ts'
import { listObsidianAssetRows } from '../document/read.ts'
import {
  applyDocMetaSideEffects as txApplyDocMetaSideEffects,
  applyDocMetadataToCache as txApplyDocMetadataToCache,
  attachAssetAnchors as txAttachAssetAnchors,
  clearDocumentChunks as txClearDocumentChunks,
  collectAssetIds as txCollectAssetIds,
  commitDocumentChunks as txCommitDocumentChunks,
  scheduleParentAnchorVectorRefresh as txScheduleParentAnchorVectorRefresh,
  type KbDocumentWriteContext
} from '../document/write-tx.ts'
import type { KbIndexCache } from '../index/types.ts'
import {
  chunkDocument,
  countChars,
  countUtf8Chars,
  extractImagePlaceholders,
  replaceInlineImages,
  scanInlineImages
} from '../infra/chunker.ts'
import {
  MAX_CONCURRENT_INGEST_PREPARATIONS,
  MAX_FILE_NAME_CHARS,
  MAX_INGEST_IMAGES,
  MAX_INGEST_TEXT_BYTES,
  MAX_INGEST_TEXT_CHARS,
  MAX_INLINE_IMAGE_BYTES,
  MAX_TITLE_CHARS,
  MAX_URL_LENGTH
} from '../infra/constants.ts'
import { normalizeFolderPath } from '../infra/folder-path.ts'
import { friendlyErrorMessage } from '../infra/friendly-error.ts'
import { validateIngestFolderPath, validateIngestSourcePath } from '../infra/ingest-paths.ts'
import {
  abortError,
  clipText,
  hasAudioContent,
  hasVisionContent,
  isInlineImageAsset,
  isMarkdownDocument,
  isPreservedLegacyInlineChild,
  isVectorIndexed,
  metaTags,
  parseMetaJson,
  redactAndClip,
  throwIfAborted,
  validateTextLength
} from '../infra/meta.ts'
import {
  audioStructuredContent,
  imageStructuredContent,
  MAX_AUDIO_SUMMARY_CHARS,
  MAX_AUDIO_TRANSCRIPT_CHARS,
  MAX_VISION_DESCRIPTION_CHARS,
  MAX_VISION_OCR_CHARS,
  readAudioMeta,
  readVisionMeta
} from '../infra/multimodal.ts'
import {
  createObsidianResolver,
  obsidianCandidateFromRow,
  resolveObsidianImageRefs,
  scanObsidianImageRefs,
  stripObsidianComments
} from '../infra/obsidian.ts'
import { InvalidArgumentError } from '../infra/policy/acl.ts'
import { redactSecrets } from '../infra/redact.ts'
import {
  assertSafeRelativePath,
  assertSafeUpload,
  extensionOf,
  extractZipEntry,
  fetchSafeRemoteUrl,
  fileTypeOfExtension,
  MAX_UPLOAD_BYTES,
  MAX_ZIP_UNCOMPRESSED_BYTES,
  mimeForExtension,
  readZipDirectory,
  SecurityError,
  ZipBombError,
  type ResolvedFileType,
  type SafeFetchResult
} from '../infra/security.ts'
import { isRecord } from '../infra/unknown.ts'
import { docListView } from '../runtime/catalog.ts'
import { ensureSettingsLoaded } from '../runtime/settings.ts'
import { blobStorageId, type KbDocumentTotals } from '../runtime/store.ts'
import type {
  KbChunkRow,
  KbDocKind,
  KbDocStatus,
  KbDocumentListView,
  KbDocumentRow,
  KbIngestAudioDocInput,
  KbIngestFileInput,
  KbIngestImageDocInput,
  KbIngestImageInput,
  KbIngestResult,
  KbIngestTextInput,
  KbIngestUrlInput,
  KbJobStarted,
  KbParseJob,
  KbVisionMeta,
  KbZipBatchEntryView,
  KbZipBatchResult,
  ParsedDocument
} from '../types.ts'
import type { KbEnrichmentManager } from './enrichment.ts'
import type { RegisteredExtractor } from './extensions.ts'
import {
  audioExtForMime,
  audioExtFromBytes,
  audioMetaOf,
  blobOfFile,
  decodeBase64Audio,
  decodeBase64Image,
  imageExtFromBytes,
  readAudioMetaOf,
  readVisionMetaOf,
  resolveCustomUpload,
  runBoundedExtensionCall,
  uploadMimeFor,
  validateExtractedDocument
} from './helpers.ts'
import {
  directImageVisionMetaOf,
  markDirectMediaMetaRecord,
  type KbMultimodalDirectManager
} from './multimodal-direct.ts'
import { parseWavInfo, planWavSlices } from './parsers/audio-wav.ts'
import { imageDimensionsOf } from './parsers/image-dimensions.ts'
import type { TranscribeQueueJob } from './transcribe-queue.ts'
import { visionByteLimit, type KbTranscribeManager } from './transcribe.ts'
import type {
  LoadedIngestAudio,
  PreparedDocumentChunks,
  PreparedIndexParse,
  PreparedIngestDocument,
  ResolvedCustomUpload
} from './types.ts'

export type IngestApplyContentUpdateFn = (
  doc: KbDocumentRow,
  save: PreparedContentSave,
  timing?: IngestPhaseClock
) => Promise<KbDocumentRow>

export class KbIngestPipeline {
  private readonly docTx: KbDocumentWriteContext
  private readonly enrichment: KbEnrichmentManager
  private readonly multimodal: KbMultimodalDirectManager
  private readonly transcribeManager: KbTranscribeManager
  private readonly applyContentUpdateFn: IngestApplyContentUpdateFn
  private ingestPrepsActive = 0
  private readonly ingestPrepWaiters: Array<() => void> = []

  constructor(
    docTx: KbDocumentWriteContext,
    enrichment: KbEnrichmentManager,
    multimodal: KbMultimodalDirectManager,
    transcribeManager: KbTranscribeManager,
    applyContentUpdateFn: IngestApplyContentUpdateFn
  ) {
    this.docTx = docTx
    this.enrichment = enrichment
    this.multimodal = multimodal
    this.transcribeManager = transcribeManager
    this.applyContentUpdateFn = applyContentUpdateFn
  }

  private get rt() { return this.docTx.rt }
  private get index() { return this.docTx.index }
  private get store() { return this.docTx.rt.store }
  private get vector() { return this.docTx.rt.vector }
  private get parser() { return this.docTx.rt.parser }
  private get now() { return this.docTx.rt.now }
  private get safeFetchOptions() { return this.docTx.rt.safeFetchOptions }
  private get settings() { return this.docTx.rt.settings }
  private get disposed() { return this.docTx.rt.isDisposed }
  private get vectorizedKbs() { return this.docTx.rt.vectorizedKbs }
  private get indexCache() { return this.docTx.index.bm25.indexCache }
  private get vectorSync() { return this.docTx.index.vectorSync }
  private get extensionRegistry() { return this.enrichment.registry }
  private get transcribeQueue() { return this.transcribeManager.queue }

  private warn(message: string): void { this.rt.warn(message) }
  private info(message: string): void { this.rt.info(message) }
  private enqueue<T>(key: string, task: () => Promise<T>): Promise<T> { return this.rt.enqueue(key, task) }
  private findKb(kbId: string) { return this.rt.effectiveKb(kbId) }
  private effectiveKb(kbId: string) { return this.rt.effectiveKb(kbId) }
  private docListView(doc: KbDocumentRow): KbDocumentListView { return docListView(doc) }
  private ensureSettingsLoaded(): Promise<void> { return ensureSettingsLoaded(this.rt) }
  private canEmbedTextForKb(kbId: string): boolean { return this.rt.canEmbedTextForKb(kbId) }
  private directMultimodalActive(kbId: string): boolean { return this.rt.directMultimodalActive(kbId) }
  private invalidateKb(kbId: string): void { this.index.invalidateKb(kbId) }
  private bumpKbVersion(kbId: string): void { this.index.bm25.bumpVersion(kbId) }
  private updateCachedDoc(kbId: string, doc: KbDocumentRow): void { this.index.bm25.updateCachedDoc(kbId, doc) }
  private evictCachedDoc(kbId: string, doc: KbDocumentRow): void { this.index.bm25.evictCachedDoc(kbId, doc) }
  private cachePutDoc(cache: KbIndexCache, doc: KbDocumentRow): void { this.index.bm25.putDoc(cache, doc) }
  private applyDocMetadataToCache(doc: KbDocumentRow): void { txApplyDocMetadataToCache(this.docTx, doc) }
  private applyDocMetaSideEffects(doc: KbDocumentRow, options?: { filterFieldsChanged?: boolean | undefined }): Promise<void> {
    return txApplyDocMetaSideEffects(this.docTx, doc, options)
  }
  private applySavedDocumentToCache(kbId: string, oldChunks: readonly KbChunkRow[], newChunks: readonly KbChunkRow[], doc: KbDocumentRow): void {
    this.index.bm25.applySavedDocument(kbId, oldChunks, newChunks, doc)
  }
  private ensureLexicalWarm(kbId: string): Promise<void> { return this.index.ensureLexicalWarm(kbId) }
  private scheduleWarmKbIndex(kbId: string): void { this.index.scheduleWarmKbIndex(kbId) }
  private syncDocFulltext(kbId: string, oldIds: readonly string[], newChunks: readonly KbChunkRow[], doc: KbDocumentRow): Promise<void> {
    return this.index.fulltext.syncDoc(kbId, oldIds, newChunks, doc)
  }
  private syncDocMetaFulltext(doc: KbDocumentRow): Promise<void> { return this.index.fulltext.syncDocMeta(doc) }
  private removeFulltextSafely(kbId: string, chunkIds: readonly string[]): Promise<void> {
    return this.index.fulltext.removeSafely(kbId, chunkIds)
  }
  private removeVectorsSafely(kbId: string, chunkIds: readonly string[]): Promise<void> {
    return this.index.removeVectorsSafely(kbId, chunkIds)
  }
  private scheduleVectorSync(kbId: string, docId: string, removeChunkIds: readonly string[], vectorize: boolean, chunkIds?: readonly string[]): boolean {
    return this.index.scheduleVectorSync(kbId, docId, removeChunkIds, vectorize, chunkIds)
  }
  private shouldAutoVectorizeKb(kbId: string, totals?: KbDocumentTotals, alreadyVectorized?: boolean): Promise<boolean> {
    return this.index.shouldAutoVectorizeKb(kbId, totals, alreadyVectorized)
  }
  private maybeScheduleAutoVectorBackfill(kbId: string): Promise<void> {
    return this.index.maybeScheduleAutoVectorBackfill(kbId)
  }
  private cancelMultimodalForDoc(docId: string): void { this.multimodal.cancelForDoc(docId) }
  private docHasDirectInlineChildren(docId: string): Promise<boolean> { return this.multimodal.docHasDirectInlineChildren(docId) }
  private clearParentDirectPendingIfSatisfied(kbId: string, child: KbDocumentRow): Promise<void> {
    return this.multimodal.clearParentDirectPendingIfSatisfied(kbId, child)
  }
  private ingestDirectStandaloneMedia(
    row: KbDocumentRow,
    kind: 'image' | 'audio',
    options?: { previousChunks?: readonly KbChunkRow[] | undefined; previousVectorized?: boolean | undefined }
  ): Promise<void> {
    return this.multimodal.ingestDirectStandaloneMedia(row, kind, options)
  }
  private directImageVisionMeta(
    now: number,
    options?: { tags?: readonly string[] | undefined; prior?: KbVisionMeta | undefined }
  ): KbVisionMeta {
    return directImageVisionMetaOf(now, options)
  }
  private markDirectMediaMeta(meta: Record<string, unknown>): void { markDirectMediaMetaRecord(meta) }
  private recoverPendingMultimodalEmbeddings(): Promise<void> { return this.multimodal.recoverPendingEmbeddings() }
  private applyContentUpdate(doc: KbDocumentRow, save: PreparedContentSave, timing?: IngestPhaseClock): Promise<KbDocumentRow> {
    return this.applyContentUpdateFn(doc, save, timing)
  }
  private listObsidianAssetRows(kbId: string): Promise<KbDocumentRow[]> { return listObsidianAssetRows(this.rt, kbId) }

  /** FIFO bounded slot covering upload pre-lock prep through KB lock commit. */
  private acquireIngestPrepSlot(): Promise<() => void> {
    const { promise, resolve } = Promise.withResolvers<() => void>()
    const grant = (): void => {
      this.ingestPrepsActive += 1
      let released = false
      resolve(() => {
        if (released) return
        released = true
        this.ingestPrepsActive -= 1
        const next = this.ingestPrepWaiters.shift()
        if (next !== undefined) next()
      })
    }
    if (
      this.ingestPrepsActive < MAX_CONCURRENT_INGEST_PREPARATIONS &&
      this.ingestPrepWaiters.length === 0
    ) {
      grant()
    } else {
      this.ingestPrepWaiters.push(grant)
    }
    return promise
  }



  private async currentDoc(docId: string): Promise<KbDocumentRow | undefined> {
    return this.store.getDocument(docId)
  }

  private async loadIngestImage(input: KbIngestImageInput, fallbackName: string): Promise<LoadedIngestImage> {
    const captionRaw = typeof input.caption === 'string' ? input.caption.trim() : ''
    validateTextLength(captionRaw, MAX_TITLE_CHARS, 'caption')
    const caption = captionRaw === '' ? '' : redactSecrets(captionRaw).text
    const titleRaw = typeof input.title === 'string' ? input.title.trim() : ''
    validateTextLength(titleRaw, MAX_TITLE_CHARS, 'title')
    const title = titleRaw === '' ? caption : redactSecrets(titleRaw).text
    const description = prepareMediaText(input.description, MAX_VISION_DESCRIPTION_CHARS, 'description') ?? ''
    const ocrText = prepareMediaText(input.ocrText, MAX_VISION_OCR_CHARS, 'ocrText') ?? ''
    const tags = normalizeTags(input.tags)
    const filePath = typeof input.filePath === 'string' ? input.filePath.trim() : ''
    if (filePath !== '') {
      const root = typeof input.root === 'string' ? input.root.trim() : ''
      if (root === '') throw new InvalidArgumentError('image filePath requires root')
      const bytes = await blobOfFile(filePath, root)
      const fileNameRaw = input.fileName?.trim() || basename(filePath)
      validateTextLength(fileNameRaw, MAX_FILE_NAME_CHARS, 'fileName')
      const resolved = assertSafeUpload(fileNameRaw, bytes)
      if (resolved.kind !== 'image') throw new InvalidArgumentError('file is not a supported image')
      const dimensions = imageDimensionsOf(bytes)
      return {
        bytes,
        fileName: resolved.fileName,
        ext: resolved.ext,
        mime: resolved.mime,
        caption,
        title: title === '' ? caption : title,
        sourcePath: filePath,
        description,
        ocrText,
        tags,
        width: dimensions?.width ?? null,
        height: dimensions?.height ?? null
      }
    }
    const rawBytes = input.bytes
    if (rawBytes !== undefined) {
      if (!(rawBytes instanceof Uint8Array) || rawBytes.byteLength === 0) {
        throw new InvalidArgumentError('image bytes are empty')
      }
      if (rawBytes.byteLength > MAX_UPLOAD_BYTES) {
        throw new InvalidArgumentError(`image exceeds ${MAX_UPLOAD_BYTES} bytes`)
      }
      let fileNameRaw = input.fileName?.trim() || ''
      if (fileNameRaw === '') {
        const detectedExt = imageExtFromBytes(rawBytes)
        if (detectedExt === undefined) throw new InvalidArgumentError('unsupported image format')
        fileNameRaw = `${fallbackName}.${detectedExt}`
      }
      validateTextLength(fileNameRaw, MAX_FILE_NAME_CHARS, 'fileName')
      const resolved = assertSafeUpload(fileNameRaw, rawBytes)
      if (resolved.kind !== 'image') throw new InvalidArgumentError('file is not a supported image')
      const dimensions = imageDimensionsOf(rawBytes)
      return {
        bytes: rawBytes,
        fileName: resolved.fileName,
        ext: resolved.ext,
        mime: resolved.mime,
        caption,
        title: title === '' ? caption : title,
        sourcePath: '',
        description,
        ocrText,
        tags,
        width: dimensions?.width ?? null,
        height: dimensions?.height ?? null
      }
    }
    const base64 = typeof input.base64 === 'string' ? input.base64.trim() : ''
    if (base64 !== '') {
      const decoded = decodeBase64Image(base64)
      const fileNameRaw = input.fileName?.trim() || `${fallbackName}.${decoded.ext}`
      validateTextLength(fileNameRaw, MAX_FILE_NAME_CHARS, 'fileName')
      const resolved = assertSafeUpload(fileNameRaw, decoded.bytes)
      if (resolved.kind !== 'image') throw new InvalidArgumentError('file is not a supported image')
      const dimensions = imageDimensionsOf(decoded.bytes)
      return {
        bytes: decoded.bytes,
        fileName: resolved.fileName,
        ext: resolved.ext,
        mime: resolved.mime,
        caption,
        title: title === '' ? caption : title,
        sourcePath: '',
        description,
        ocrText,
        tags,
        width: dimensions?.width ?? null,
        height: dimensions?.height ?? null
      }
    }
    const urlRaw = typeof input.url === 'string' ? input.url.trim() : ''
    if (urlRaw !== '') {
      let fetched: SafeFetchResult
      try {
        fetched = await fetchSafeRemoteUrl(urlRaw, {
          maxBytes: MAX_INLINE_IMAGE_BYTES,
          timeoutMs: 15_000,
          maxRedirects: 3,
          ...(this.safeFetchOptions === undefined ? {} : this.safeFetchOptions)
        })
      } catch (error) {
        if (error instanceof SecurityError) throw new InvalidArgumentError(error.message)
        throw error
      }
      const ext = imageExtFromBytes(fetched.bytes)
      if (ext === undefined) throw new InvalidArgumentError('unsupported image format')
      let fileNameRaw = input.fileName?.trim() || ''
      if (fileNameRaw === '') {
        const urlName = fetched.fileName
        fileNameRaw = urlName !== '' && extensionOf(urlName) === ext ? urlName : `${fallbackName}.${ext}`
      }
      validateTextLength(fileNameRaw, MAX_FILE_NAME_CHARS, 'fileName')
      const resolved = assertSafeUpload(fileNameRaw, fetched.bytes)
      if (resolved.kind !== 'image') throw new InvalidArgumentError('file is not a supported image')
      const dimensions = imageDimensionsOf(fetched.bytes)
      return {
        bytes: fetched.bytes,
        fileName: resolved.fileName,
        ext: resolved.ext,
        mime: resolved.mime,
        caption,
        title: title === '' ? caption : title,
        sourcePath: urlRaw,
        description,
        ocrText,
        tags,
        width: dimensions?.width ?? null,
        height: dimensions?.height ?? null
      }
    }
    throw new InvalidArgumentError('image requires filePath, base64 or url')
  }

  /** Replace synthetic media chunks/BM25 and apply the auto-vector policy via shared write-tx. */
  private async applySyntheticIndex(
    doc: KbDocumentRow,
    built: SyntheticIndexResult,
    metaBase: Record<string, unknown>,
    options: { alreadyVectorized?: boolean; rowPatch?: Partial<KbDocumentRow>; timing?: IngestPhaseClock | undefined } = {}
  ): Promise<KbDocumentRow | undefined> {
    const committed = await txCommitDocumentChunks(this.docTx, {
      doc,
      chunks: built.chunks,
      toc: built.toc,
      charCount: built.charCount,
      metaBase,
      ...(options.rowPatch === undefined ? {} : { rowPatch: options.rowPatch }),
      vectorPolicy: 'auto',
      ...(options.alreadyVectorized === undefined ? {} : { alreadyVectorized: options.alreadyVectorized }),
      ignoreCharTotalsForImage: true,
      cancelMultimodal: false,
      scheduleEnrichment: true,
      ...(options.timing === undefined ? {} : { timing: options.timing })
    })
    return committed?.doc
  }

  /** Clear synthetic media chunks/vectors and reset to pending_transcribe via shared write-tx. */
  private async clearSyntheticIndex(
    doc: KbDocumentRow,
    metaBase: Record<string, unknown>,
    rowPatch: Partial<KbDocumentRow> = {},
    options: { timing?: IngestPhaseClock | undefined } = {}
  ): Promise<KbDocumentRow | undefined> {
    return txClearDocumentChunks(this.docTx, {
      doc,
      metaBase,
      rowPatch,
      ...(options.timing === undefined ? {} : { timing: options.timing })
    })
  }

  private async autoScheduleTranscribe(
    doc: KbDocumentRow,
    kind: TranscribeQueueJob['kind'],
    force = false
  ): Promise<void> {
    return this.transcribeManager.autoScheduleTranscribe(doc, kind, force)
  }

  async startPdfVisionReparseJob(docId: string): Promise<KbJobStarted> {
    return this.transcribeManager.startPdfVisionReparseJob(docId)
  }

  async ingestImage(input: KbIngestImageDocInput): Promise<KbIngestResult> {
    const startedAt = performance.now()
    const timing = createIngestClock()
    const kbId = typeof input.kbId === 'string' ? input.kbId.trim() : ''
    if (kbId === '') throw new InvalidArgumentError('kbId is required')
    const result = await this.enqueue(`kb:${kbId}`, async () => {
      const timeDb = <T>(fn: () => Promise<T>): Promise<T> =>
        measureIngestPhase(timing, 'dbWriteMs', fn)
      const timeBm25 = <T>(fn: () => Promise<T>): Promise<T> =>
        measureIngestPhase(timing, 'bm25Ms', fn)
      const loaded = await measureIngestPhase(timing, 'parseMs', () =>
        this.loadIngestImage(input, 'image')
      )
      const sourcePath = input.sourcePath === undefined ? loaded.sourcePath : validateIngestSourcePath(input.sourcePath)
      const folderPath = validateIngestFolderPath(input.folderPath)
      const docDate = normalizeDateField(input.docDate, 'doc_date')
      const effectiveFrom = normalizeDateField(input.effectiveFrom, 'effective_from')
      const effectiveUntil = normalizeDateField(input.effectiveUntil, 'effective_until')
      const rawTitle = input.title?.trim() || loaded.caption || loaded.fileName.replace(/\.[^.]+$/u, '') || 'Image'
      validateTextLength(rawTitle, MAX_TITLE_CHARS, 'title')
      const now = this.now()
      const title = redactSecrets(rawTitle).text
      const hasVision = loaded.description !== '' || loaded.ocrText !== ''
      const directMode = !hasVision && this.directMultimodalActive(kbId)
      const vision = hasVision
        ? visionMetaOf({
            description: loaded.description,
            ocrText: loaded.ocrText,
            tags: loaded.tags,
            source: 'agent',
            status: 'done',
            updatedAt: now
          })
        : directMode
          ? this.directImageVisionMeta(now, { tags: loaded.tags })
          : undefined
      const topTags = mergeTags(loaded.tags ?? [], vision?.tags ?? [])
      const metaRecord: Record<string, unknown> = {}
      if (loaded.caption !== '') {
        metaRecord['caption'] = loaded.caption
        metaRecord['alt'] = loaded.caption
      }
      if (topTags.length > 0) metaRecord['tags'] = topTags
      if (vision !== undefined) metaRecord['vision'] = vision
      if (directMode) this.markDirectMediaMeta(metaRecord)
      const metaJson = buildMetaJson({}, [], metaRecord)
      const written = await timeDb(() => this.store.writeBlob(loaded.bytes, loaded.ext))
      let duplicate: KbDocumentRow | undefined
      try {
        duplicate = await timeDb(() => this.store.findDuplicateDocument(kbId, written.sha256, 'image'))
      } catch (error) {
        await this.discardOrphanBlob(written.storageId)
        throw error
      }
      if (duplicate !== undefined) {
        if (duplicate.storage_id !== written.storageId) await this.discardOrphanBlob(written.storageId)
        return { doc: this.docListView(duplicate), duplicate: true, indexed: duplicate.status === 'completed' }
      }
      let row: KbDocumentRow
      try {
        row = {
          id: input.id ?? this.store.newId(),
          kb_id: kbId,
          title,
          file_name: loaded.fileName,
          source_path: sourcePath,
          folder_path: folderPath,
          content_sha256: written.sha256,
          storage_id: written.storageId,
          kind: 'image',
          parent_doc_id: null,
          anchor_chunk_index: -1,
          mime: loaded.mime,
          byte_size: written.byteSize,
          width: loaded.width,
          height: loaded.height,
          status: directMode ? 'completed' : 'pending_transcribe',
          error_message: null,
          chunk_count: 0,
          char_count: 0,
          toc_json: '[]',
          meta_json: metaJson,
          doc_date: docDate,
          effective_from: effectiveFrom,
          effective_until: effectiveUntil,
          created_at: now,
          updated_at: now
        }
        await timeDb(() => this.store.upsertDocument(row))
      } catch (error) {
        await this.discardOrphanBlob(written.storageId)
        throw error
      }
      if (directMode) {
        await this.ingestDirectStandaloneMedia(row, 'image')
        await timeBm25(() => this.ensureLexicalWarm(kbId))
        const latestDirect = (await timeDb(() => this.currentDoc(row.id))) ?? row
        await this.maybeQueueDirectTranscribe(latestDirect, 'image')
        return { doc: this.docListView(latestDirect), duplicate: false, indexed: latestDirect.status === 'completed' }
      }
      if (vision !== undefined) {
        const built = buildMediaChunks(
          '图片',
          row.title,
          imageStructuredContent(row.title, vision),
          docDate,
          timing
        )
        await this.applySyntheticIndex(row, built, metaRecord, { timing })
        await timeBm25(() => this.ensureLexicalWarm(kbId))
        await this.maybeScheduleAutoVectorBackfill(kbId)
      } else {
        this.applyDocMetadataToCache(row)
        if (this.autoTranscriptionEnabled('image') && row.storage_id !== '') {
          await this.autoScheduleTranscribe((await timeDb(() => this.currentDoc(row.id))) ?? row, 'image')
        }
      }
      const latest = (await timeDb(() => this.currentDoc(row.id))) ?? row
      return { doc: this.docListView(latest), duplicate: false, indexed: latest.status === 'completed' }
    })
    return { ...result, timings: finalizeIngestTimings(timing, startedAt) }
  }

  private async discardOrphanBlob(storageId: string): Promise<void> {
    try {
      await this.store.removeBlobIfUnreferenced(storageId)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.warn(`failed to discard orphan blob ${storageId}: ${message}`)
    }
  }

  /** Refresh a child image's cache/anchor entry after its metadata changed. */
  private async refreshChildAfterMetaUpdate(
    kbId: string,
    child: KbDocumentRow,
    nextMeta: Record<string, unknown>,
    status?: KbDocStatus
  ): Promise<KbDocumentRow | undefined> {
    const updated = await this.store.updateDocument(child.id, {
      meta_json: buildMetaJson({}, [], nextMeta),
      ...(status === undefined ? {} : { status })
    })
    if (updated === undefined) return undefined
    const cache = this.indexCache.get(kbId)
    if (cache !== undefined) {
      this.cachePutDoc(cache, updated)
    } else {
      this.bumpKbVersion(kbId)
      this.scheduleWarmKbIndex(kbId)
    }
    await this.clearParentDirectPendingIfSatisfied(kbId, updated)
    await this.syncDocMetaFulltext(updated)
    await this.scheduleParentAnchorVectorRefresh(kbId, updated)
    return updated
  }

  /** Re-embed the parent anchor chunk when vectors exist and are not already pending a full sync. */
  private async scheduleParentAnchorVectorRefresh(kbId: string, child: KbDocumentRow): Promise<void> {
    return txScheduleParentAnchorVectorRefresh(this.docTx, kbId, child)
  }

  private async applyChildVisionUpdate(
    kbId: string,
    child: KbDocumentRow,
    fields: { description?: string | undefined; ocrText?: string | undefined; tags?: string[] | undefined },
    source: 'agent' | 'vision' | 'manual'
  ): Promise<KbDocumentRow | undefined> {
    const meta = parseMetaJson(child.meta_json)
    const prior = readVisionMeta(meta)
    const now = this.now()
    const nextDescription =
      fields.description !== undefined ? fields.description : (prior?.description ?? '')
    const nextOcrText = fields.ocrText !== undefined ? fields.ocrText : (prior?.ocrText ?? '')
    const tags = fields.tags === undefined ? prior?.tags : fields.tags
    const contentProvided = fields.description !== undefined || fields.ocrText !== undefined
    const hasContent = nextDescription !== '' || nextOcrText !== ''
    const vision = visionMetaOf({
      description: nextDescription,
      ocrText: nextOcrText,
      tags,
      source: contentProvided ? source : (prior?.source ?? source),
      status: contentProvided
        ? (hasContent ? 'done' : 'pending')
        : (prior?.status ?? (hasContent ? 'done' : 'pending')),
      updatedAt: now,
      model: contentProvided ? undefined : prior?.model
    })
    meta['vision'] = vision
    if (hasContent) {
      delete meta['directMultimodal']
      delete meta['embedMode']
    }
    const top = mergeTags(metaTags(child.meta_json), tags ?? [])
    if (top.length > 0) meta['tags'] = top
    else delete meta['tags']
    const keepDirectCompleted =
      !hasContent && this.directMultimodalActive(kbId) && readVisionMetaOf(child)?.status === 'untranscribed'
    return this.refreshChildAfterMetaUpdate(kbId, child, meta, hasContent || keepDirectCompleted ? 'completed' : 'pending_transcribe')
  }

  /** EG2 strategy owns automatic transcription decisions; framework mode keeps legacy switches. */
  autoTranscriptionEnabled(kind: 'image' | 'audio' | 'pdf'): boolean {
    if (this.settings.vectorEngineMode === 'eg2') {
      return this.settings.eg2IngestStrategy === 'transcribe_both'
    }
    if (kind === 'image') return this.settings.visionAutoOnUpload
    if (kind === 'audio') return this.settings.audioListenEnabled
    return this.settings.pdfVisionEnabled
  }

  async queuePendingImageIfNeeded(row: KbDocumentRow, force = false): Promise<void> {
    if (this.disposed || !this.autoTranscriptionEnabled('image')) return
    if (row.kind !== 'image' || row.status !== 'pending_transcribe' || row.storage_id === '') return
    const vision = readVisionMetaOf(row)
    if (vision !== undefined && (vision.status === 'failed' || hasVisionContent(vision))) return
    await this.autoScheduleTranscribe(row, 'image', force)
  }

  async queuePendingChildImages(parentDocId: string): Promise<void> {
    const transcribeDirect = this.settings.vectorEngineMode === 'eg2' &&
      this.settings.eg2IngestStrategy === 'transcribe_both'
    if (this.disposed || !this.autoTranscriptionEnabled('image')) return
    const children = await this.store.listChildAssets(parentDocId)
    for (const child of children) {
      await this.queuePendingImageIfNeeded(child)
      if (transcribeDirect) await this.maybeQueueDirectTranscribe(child, 'image')
    }
  }

  /** transcribe_both on direct media: keep direct vectors and also enqueue @vision/@listen once. */
  private async maybeQueueDirectTranscribe(row: KbDocumentRow, kind: 'image' | 'audio'): Promise<void> {
    if (this.disposed) return
    if (this.settings.vectorEngineMode !== 'eg2') return
    if (!this.autoTranscriptionEnabled(kind)) return
    if (row.storage_id === '') return
    const meta = parseMetaJson(row.meta_json)
    if (meta['directMultimodal'] !== true) return
    const limit = visionByteLimit(kind)
    if (limit !== undefined && row.byte_size > limit) return
    if (kind === 'image') {
      const vision = readVisionMeta(meta)
      if (vision?.status === 'failed' || hasVisionContent(vision)) return
    } else {
      if (row.byte_size > this.settings.audioMaxMb * 1024 * 1024) return
      const audio = readAudioMeta(meta)
      if (audio?.status === 'failed' || hasAudioContent(audio)) return
    }
    await this.autoScheduleTranscribe(row, kind)
  }

  async prepareIngestImages(
    kbId: string,
    rawImages: readonly KbIngestImageInput[]
  ): Promise<PreparedTextImage[]> {
    if (rawImages.length > MAX_INGEST_IMAGES) {
      throw new InvalidArgumentError(`at most ${MAX_INGEST_IMAGES} images are allowed`)
    }
    const preparedImages: PreparedTextImage[] = []
    const seenRequestedIds = new Set<string>()
    for (let index = 0; index < rawImages.length; index += 1) {
      const spec = rawImages[index]
      if (spec === undefined) continue
      const requestedId = typeof spec.assetId === 'string' ? spec.assetId.trim() : ''
      if (requestedId !== '') {
        if (seenRequestedIds.has(requestedId)) {
          throw new InvalidArgumentError('duplicate assetId in images')
        }
        seenRequestedIds.add(requestedId)
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(requestedId)) {
          throw new InvalidArgumentError('assetId contains unsupported characters')
        }
        const existing = await this.store.getDocument(requestedId)
        if (existing !== undefined) {
          if (existing.kb_id !== kbId || existing.kind !== 'image') {
            throw new InvalidArgumentError('assetId conflicts with an existing document')
          }
          const captionRaw = typeof spec.caption === 'string' ? spec.caption.trim() : ''
          validateTextLength(captionRaw, MAX_TITLE_CHARS, 'caption')
          const caption = captionRaw === '' ? '' : redactSecrets(captionRaw).text
          preparedImages.push({
            assetId: requestedId,
            existing: true,
            bytes: undefined,
            fileName: existing.file_name,
            ext: extensionOf(existing.file_name) || 'png',
            mime: existing.mime,
            caption,
            title: existing.title,
            sourcePath: existing.source_path,
            description: prepareMediaText(spec.description, MAX_VISION_DESCRIPTION_CHARS, 'description') ?? '',
            ocrText: prepareMediaText(spec.ocrText, MAX_VISION_OCR_CHARS, 'ocrText') ?? '',
            tags: normalizeTags(spec.tags),
            descriptionProvided: spec.description !== undefined,
            ocrTextProvided: spec.ocrText !== undefined,
            width: existing.width,
            height: existing.height
          })
          continue
        }
      }
      const loaded = await this.loadIngestImage(spec, `image-${index + 1}`)
      preparedImages.push({
        assetId: requestedId !== '' ? requestedId : this.store.newId(),
        existing: false,
        ...loaded,
        descriptionProvided: spec.description !== undefined,
        ocrTextProvided: spec.ocrText !== undefined
      })
    }
    return preparedImages
  }

  /** Persist newly loaded inline images as child rows; rollback of created ids stays with the caller. */
  async persistPreparedImages(
    kbId: string,
    parentDocId: string,
    folderPath: string,
    images: readonly PreparedTextImage[],
    dates: { docDate: string | null; effectiveFrom: string | null; effectiveUntil: string | null },
    createdAssets: string[]
  ): Promise<void> {
    for (const image of images) {
      if (image.existing) {
        const existing = await this.store.getDocument(image.assetId)
        if (existing !== undefined && existing.kb_id === kbId && existing.kind === 'image') {
          const fields: { description?: string; ocrText?: string; tags?: string[] } = {}
          if (image.descriptionProvided) fields.description = image.description
          if (image.ocrTextProvided) fields.ocrText = image.ocrText
          if (image.tags !== undefined) fields.tags = image.tags
          if (Object.keys(fields).length > 0) {
            await this.applyChildVisionUpdate(kbId, existing, fields, 'agent')
          }
        }
        continue
      }
      if (image.bytes === undefined) continue
      const imageNow = this.now()
      const hasVision = image.description !== '' || image.ocrText !== ''
      const directChild = !hasVision && this.directMultimodalActive(kbId)
      const vision = hasVision || directChild
        ? visionMetaOf({
            description: hasVision ? image.description : '',
            ocrText: hasVision ? image.ocrText : undefined,
            tags: image.tags,
            source: hasVision ? 'agent' : 'vision',
            status: hasVision ? 'done' : 'untranscribed',
            updatedAt: imageNow
          })
        : undefined
      const topTags = mergeTags(image.tags ?? [], vision?.tags ?? [])
      const imageMeta: Record<string, unknown> = { inline: true }
      if (image.caption !== '') {
        imageMeta['caption'] = image.caption
        imageMeta['alt'] = image.caption
      }
      if (topTags.length > 0) imageMeta['tags'] = topTags
      if (vision !== undefined) imageMeta['vision'] = vision
      if (directChild) {
        imageMeta['directMultimodal'] = true
        imageMeta['embedMode'] = 'combined_multimodal'
      }
      const imageMetaJson = buildMetaJson({}, [], imageMeta)
      const imageBlob = await this.store.writeBlob(image.bytes, image.ext)
      let imageRow: KbDocumentRow
      try {
        imageRow = {
          id: image.assetId,
          kb_id: kbId,
          title: image.title || image.caption || image.fileName.replace(/\.[^.]+$/u, '') || 'Image',
          file_name: image.fileName,
          source_path: image.sourcePath,
          folder_path: folderPath,
          content_sha256: imageBlob.sha256,
          storage_id: imageBlob.storageId,
          kind: 'image',
          parent_doc_id: parentDocId,
          anchor_chunk_index: -1,
          mime: image.mime,
          byte_size: imageBlob.byteSize,
          width: image.width,
          height: image.height,
          status: hasVision || directChild ? 'completed' : 'pending_transcribe',
          error_message: null,
          chunk_count: 0,
          char_count: 0,
          toc_json: '[]',
          meta_json: imageMetaJson,
          doc_date: dates.docDate,
          effective_from: dates.effectiveFrom,
          effective_until: dates.effectiveUntil,
          created_at: imageNow,
          updated_at: imageNow
        }
        await this.store.upsertDocument(imageRow)
      } catch (error) {
        await this.discardOrphanBlob(imageBlob.storageId)
        throw error
      }
      createdAssets.push(image.assetId)
      this.updateCachedDoc(kbId, imageRow)
    }
  }

  async ingestText(
    input: KbIngestTextInput,
    options: { bypassDuplicate?: boolean | undefined } = {}
  ): Promise<KbIngestResult> {
    const startedAt = performance.now()
    const timing = createIngestClock()
    const kbId = typeof input.kbId === 'string' ? input.kbId.trim() : ''
    if (kbId === '') throw new InvalidArgumentError('kbId is required')
    const result = await this.enqueue(`kb:${kbId}`, async () => {
      const rawImages = Array.isArray(input.images) ? input.images : []
      if (rawImages.length > MAX_INGEST_IMAGES) {
        throw new InvalidArgumentError(`at most ${MAX_INGEST_IMAGES} images are allowed`)
      }
      const tags = normalizeTags(input.tags)
      const onDuplicate = input.onDuplicate ?? 'skip'
      if (onDuplicate !== 'skip' && onDuplicate !== 'update') {
        throw new InvalidArgumentError('onDuplicate must be skip or update')
      }
      const rawContent = typeof input.content === 'string' ? input.content : ''
      if (rawContent.trim() === '' && rawImages.length === 0) {
        throw new InvalidArgumentError('content is required')
      }
      validateTextLength(rawContent, MAX_INGEST_TEXT_CHARS, 'content')

      const preparedImages = await this.prepareIngestImages(kbId, rawImages)
      const composed = composeImagePlaceholders(rawContent, preparedImages)
      validateTextLength(composed, MAX_INGEST_TEXT_CHARS, 'content')

      const rawTitle = typeof input.title === 'string' ? input.title.trim() : ''
      validateTextLength(rawTitle, MAX_TITLE_CHARS, 'title')
      const sourcePath = validateIngestSourcePath(input.sourcePath)
      const requestedFolderPath = input.folderPath === undefined ? undefined : validateIngestFolderPath(input.folderPath)
      const fileNameRaw = input.fileName?.trim() || 'note.md'
      validateTextLength(fileNameRaw, MAX_FILE_NAME_CHARS, 'fileName')
      const safeFileName = assertSafeRelativePath(fileNameRaw)
      const extCandidate = extensionOf(safeFileName)
      const ext = fileTypeOfExtension(extCandidate)?.kind === 'text' ? extCandidate : 'md'
      const fileName = extCandidate === ext ? safeFileName : `${safeFileName.replace(/\.[^./\\]*$/u, '')}.${ext}`

      const redactedContent = redactSecrets(composed)
      const redactedTitle = rawTitle === '' ? undefined : redactSecrets(rawTitle)
      const counts = mergeRedactionCounts(redactedContent.counts, redactedTitle?.counts ?? [])
      const bytes = new TextEncoder().encode(redactedContent.text)
      if (bytes.byteLength > MAX_INGEST_TEXT_BYTES) {
        throw new InvalidArgumentError(`content exceeds ${MAX_INGEST_TEXT_BYTES} bytes`)
      }
      const baseMeta: Record<string, unknown> = {
        ...(isRecord(input.meta) ? input.meta : {}),
        ...(tags !== undefined && tags.length > 0 ? { tags } : {}),
        ...(preparedImages.length > 0 ? { assets: preparedImages.map((image) => image.assetId) } : {})
      }
      const metaJson = buildMetaJson({}, counts, baseMeta)
      const docDate = normalizeDateField(input.docDate, 'doc_date')
      const effectiveFrom = normalizeDateField(input.effectiveFrom, 'effective_from')
      const effectiveUntil = normalizeDateField(input.effectiveUntil, 'effective_until')
      const fallbackCaptionTitle = preparedImages.find((image) => image.caption !== '')?.caption ??
        preparedImages.find((image) => !image.existing)?.fileName.replace(/\.[^.]+$/u, '') ?? ''
      const title = redactedTitle?.text || fallbackCaptionTitle || fileName.replace(/\.[^.]+$/u, '') || 'Untitled'

      const written = await measureIngestPhase(timing, 'dbWriteMs', () =>
        this.store.writeBlob(bytes, ext)
      )
      const duplicate = await measureIngestPhase(timing, 'dbWriteMs', () =>
        this.store.findDuplicateDocument(kbId, written.sha256, 'text')
      )
      if (duplicate !== undefined && options.bypassDuplicate !== true) {
        if (onDuplicate !== 'update') {
          if (duplicate.storage_id !== written.storageId) await this.discardOrphanBlob(written.storageId)
          return { doc: this.docListView(duplicate), duplicate: true, indexed: duplicate.status === 'completed' }
        }
        const folderPath = requestedFolderPath === undefined ? duplicate.folder_path : requestedFolderPath
        const createdAssets: string[] = []
        try {
          await measureIngestPhase(timing, 'dbWriteMs', () =>
            this.persistPreparedImages(
              kbId,
              duplicate.id,
              folderPath,
              preparedImages,
              { docDate, effectiveFrom, effectiveUntil },
              createdAssets
            )
          )
          const updated = await this.applyContentUpdate(
            duplicate,
            {
              content: redactedContent.text,
              title,
              ...(input.fileName === undefined ? {} : { fileName }),
              folderPath,
              ...(input.sourcePath === undefined ? {} : { sourcePath }),
              ...(input.docDate === undefined ? {} : { docDate }),
              ...(input.effectiveFrom === undefined ? {} : { effectiveFrom }),
              ...(input.effectiveUntil === undefined ? {} : { effectiveUntil }),
              ...(tags === undefined ? {} : { tags }),
              ...(isRecord(input.meta) ? { metaPatch: input.meta } : {})
            },
            timing
          )
          if (written.storageId !== updated.storage_id) await this.discardOrphanBlob(written.storageId)
          await measureIngestPhase(timing, 'bm25Ms', () => this.ensureLexicalWarm(kbId))
          return {
            doc: this.docListView(updated),
            duplicate: true,
            updated: true,
            indexed: updated.status === 'completed'
          }
        } catch (error) {
          for (const assetId of createdAssets) {
            try {
              const created = await this.store.getDocument(assetId)
              if (created !== undefined) this.evictCachedDoc(kbId, created)
              await this.store.deleteDocumentCascade(assetId)
            } catch {
              // best-effort rollback
            }
          }
          if (duplicate.storage_id !== written.storageId) await this.discardOrphanBlob(written.storageId)
          throw error
        }
      }
      const now = this.now()
      const row: KbDocumentRow = {
        id: input.id ?? this.store.newId(),
        kb_id: kbId,
        title,
        file_name: fileName,
        source_path: sourcePath,
        folder_path: requestedFolderPath ?? '',
        content_sha256: written.sha256,
        storage_id: written.storageId,
        kind: 'text',
        parent_doc_id: null,
        anchor_chunk_index: -1,
        mime: mimeForExtension(ext),
        byte_size: written.byteSize,
        width: null,
        height: null,
        status: 'pending',
        error_message: null,
        chunk_count: 0,
        char_count: countChars(redactedContent.text),
        toc_json: '[]',
        meta_json: metaJson,
        doc_date: docDate,
        effective_from: effectiveFrom,
        effective_until: effectiveUntil,
        created_at: now,
        updated_at: now
      }
      const createdAssets: string[] = []
      try {
        await measureIngestPhase(timing, 'dbWriteMs', () => this.store.upsertDocument(row))
        await measureIngestPhase(timing, 'dbWriteMs', () =>
          this.persistPreparedImages(
            kbId,
            row.id,
            row.folder_path,
            preparedImages,
            { docDate, effectiveFrom, effectiveUntil },
            createdAssets
          )
        )
      } catch (error) {
        for (const assetId of createdAssets) {
          try {
            const created = await this.store.getDocument(assetId)
            if (created !== undefined) this.evictCachedDoc(kbId, created)
            await this.store.deleteDocumentCascade(assetId)
          } catch {
            // best-effort rollback
          }
        }
        try {
          const keptParent = await this.store.getDocument(row.id)
          if (keptParent !== undefined) await this.store.deleteDocumentCascade(row.id)
        } catch {
          // best-effort rollback
        }
        await this.discardOrphanBlob(written.storageId)
        throw error
      }
      if (counts.length > 0) {
        this.info(`ingest_text redacted secrets for ${row.id}: ${counts.map((entry) => `${entry.type}=${entry.count}`).join(',')}`)
      }
      await this.indexDocument(row, { vectorize: 'auto', timing })
      await measureIngestPhase(timing, 'bm25Ms', () => this.ensureLexicalWarm(kbId))
      await this.maybeScheduleAutoVectorBackfill(kbId)
      const latest = (await measureIngestPhase(timing, 'dbWriteMs', () => this.currentDoc(row.id))) ?? row
      return { doc: this.docListView(latest), duplicate: false, indexed: latest.status === 'completed' }
    })
    return { ...result, timings: finalizeIngestTimings(timing, startedAt) }
  }

  private async loadIngestAudio(
    input: KbIngestAudioDocInput,
    fallbackName: string
  ): Promise<LoadedIngestAudio> {
    const filePath = typeof input.filePath === 'string' ? input.filePath.trim() : ''
    if (filePath !== '') {
      const root = typeof input.root === 'string' ? input.root.trim() : ''
      if (root === '') throw new InvalidArgumentError('audio filePath requires root')
      const bytes = await blobOfFile(filePath, root)
      const fileNameRaw = input.fileName?.trim() || basename(filePath)
      validateTextLength(fileNameRaw, MAX_FILE_NAME_CHARS, 'fileName')
      const resolved = assertSafeUpload(fileNameRaw, bytes)
      if (resolved.kind !== 'audio') throw new InvalidArgumentError('file is not a supported audio file')
      return { bytes, fileName: resolved.fileName, ext: resolved.ext, mime: resolved.mime, sourcePath: filePath }
    }
    const rawBytes = input.bytes
    if (rawBytes !== undefined) {
      if (!(rawBytes instanceof Uint8Array) || rawBytes.byteLength === 0) {
        throw new InvalidArgumentError('audio bytes are empty')
      }
      if (rawBytes.byteLength > MAX_UPLOAD_BYTES) {
        throw new InvalidArgumentError(`audio exceeds ${MAX_UPLOAD_BYTES} bytes`)
      }
      let fileNameRaw = input.fileName?.trim() || ''
      if (fileNameRaw === '') {
        const detectedExt = audioExtFromBytes(rawBytes)
        if (detectedExt === undefined) throw new InvalidArgumentError('unsupported audio format')
        fileNameRaw = `${fallbackName}.${detectedExt}`
      }
      validateTextLength(fileNameRaw, MAX_FILE_NAME_CHARS, 'fileName')
      const resolved = assertSafeUpload(fileNameRaw, rawBytes)
      if (resolved.kind !== 'audio') throw new InvalidArgumentError('file is not a supported audio file')
      return {
        bytes: rawBytes,
        fileName: resolved.fileName,
        ext: resolved.ext,
        mime: resolved.mime,
        sourcePath: ''
      }
    }
    const base64 = typeof input.base64 === 'string' ? input.base64.trim() : ''
    if (base64 !== '') {
      const decoded = decodeBase64Audio(base64)
      const fileNameRaw = input.fileName?.trim() || `${fallbackName}.${decoded.ext}`
      validateTextLength(fileNameRaw, MAX_FILE_NAME_CHARS, 'fileName')
      const resolved = assertSafeUpload(fileNameRaw, decoded.bytes)
      if (resolved.kind !== 'audio') throw new InvalidArgumentError('file is not a supported audio file')
      return { bytes: decoded.bytes, fileName: resolved.fileName, ext: resolved.ext, mime: resolved.mime, sourcePath: '' }
    }
    const urlRaw = typeof input.url === 'string' ? input.url.trim() : ''
    if (urlRaw !== '') {
      let fetched: SafeFetchResult
      try {
        fetched = await fetchSafeRemoteUrl(urlRaw, {
          maxBytes: MAX_UPLOAD_BYTES,
          timeoutMs: 15_000,
          maxRedirects: 3,
          ...(this.safeFetchOptions === undefined ? {} : this.safeFetchOptions)
        })
      } catch (error) {
        if (error instanceof SecurityError) throw new InvalidArgumentError(error.message)
        throw error
      }
      const ext = audioExtFromBytes(fetched.bytes) ?? audioExtForMime(fetched.contentType)
      if (ext === undefined) throw new InvalidArgumentError('unsupported audio format')
      let fileNameRaw = input.fileName?.trim() || ''
      if (fileNameRaw === '') {
        const urlName = fetched.fileName
        fileNameRaw = urlName !== '' && extensionOf(urlName) === ext ? urlName : `${fallbackName}.${ext}`
      }
      validateTextLength(fileNameRaw, MAX_FILE_NAME_CHARS, 'fileName')
      const resolved = assertSafeUpload(fileNameRaw, fetched.bytes)
      if (resolved.kind !== 'audio') throw new InvalidArgumentError('file is not a supported audio file')
      return {
        bytes: fetched.bytes,
        fileName: resolved.fileName,
        ext: resolved.ext,
        mime: resolved.mime,
        sourcePath: urlRaw
      }
    }
    throw new InvalidArgumentError('audio requires filePath, base64 or url')
  }

  async ingestAudio(input: KbIngestAudioDocInput): Promise<KbIngestResult> {
    const startedAt = performance.now()
    const timing = createIngestClock()
    const kbId = typeof input.kbId === 'string' ? input.kbId.trim() : ''
    if (kbId === '') throw new InvalidArgumentError('kbId is required')
    const result = await this.enqueue(`kb:${kbId}`, () =>
      this.ingestAudioLocked({ ...input, kbId }, undefined, timing)
    )
    return { ...result, timings: finalizeIngestTimings(timing, startedAt) }
  }

  private async ingestAudioLocked(
    input: KbIngestAudioDocInput,
    preloaded?: LoadedIngestAudio,
    timing?: IngestPhaseClock
  ): Promise<KbIngestResult> {
    const timeDb = <T>(fn: () => Promise<T>): Promise<T> =>
      measureIngestPhase(timing, 'dbWriteMs', fn)
    const timeBm25 = <T>(fn: () => Promise<T>): Promise<T> =>
      measureIngestPhase(timing, 'bm25Ms', fn)
    const kbId = typeof input.kbId === 'string' ? input.kbId.trim() : ''
    if (kbId === '') throw new InvalidArgumentError('kbId is required')
    const loaded = preloaded ?? await measureIngestPhase(timing, 'parseMs', () =>
      this.loadIngestAudio(input, 'audio')
    )
    const captionRaw = typeof input.caption === 'string' ? input.caption.trim() : ''
    validateTextLength(captionRaw, MAX_TITLE_CHARS, 'caption')
    const captionText = captionRaw === '' ? '' : redactSecrets(captionRaw).text
    const rawTitle = input.title?.trim() || captionText || loaded.fileName.replace(/\.[^.]+$/u, '') || 'Audio'
    validateTextLength(rawTitle, MAX_TITLE_CHARS, 'title')
    const title = redactSecrets(rawTitle).text
    const transcript = prepareMediaText(input.transcript, MAX_AUDIO_TRANSCRIPT_CHARS, 'transcript') ?? ''
    const summary = prepareMediaText(input.summary, MAX_AUDIO_SUMMARY_CHARS, 'summary') ?? ''
    const tags = normalizeTags(input.tags)
    const onDuplicate = input.onDuplicate ?? 'skip'
    if (onDuplicate !== 'skip' && onDuplicate !== 'update') {
      throw new InvalidArgumentError('onDuplicate must be skip or update')
    }
    const docDate = normalizeDateField(input.docDate, 'doc_date')
    const effectiveFrom = normalizeDateField(input.effectiveFrom, 'effective_from')
    const effectiveUntil = normalizeDateField(input.effectiveUntil, 'effective_until')
    const now = this.now()
    const hasTranscript = transcript !== ''
    // Direct EG2 audio indexing supports RIFF/WAVE only; other codecs fall through to
    // the existing @listen/transcribe queue (no direct vector, no pending multimodal flag).
    const wavDirectInfo = !hasTranscript && this.directMultimodalActive(kbId)
      ? (() => {
          const info = parseWavInfo(loaded.bytes)
          if (info === undefined) return undefined
          const plans = planWavSlices(info)
          return plans === undefined ? undefined : { info, plans }
        })()
      : undefined
    const directAudio = wavDirectInfo !== undefined
    const audio = audioMetaOf({
      transcript,
      summary,
      tags,
      source: directAudio ? 'listen' : 'agent',
      status: directAudio ? 'untranscribed' : (hasTranscript ? 'done' : 'pending'),
      updatedAt: now
    })
    const topTags = mergeTags(tags ?? [], audio.tags ?? [])
    const metaRecord: Record<string, unknown> = {}
    if (captionText !== '') {
      metaRecord['caption'] = captionText
      metaRecord['alt'] = captionText
    }
    if (topTags.length > 0) metaRecord['tags'] = topTags
    metaRecord['audio'] = audio
    if (directAudio) this.markDirectMediaMeta(metaRecord)
    // Validate/serialize meta before writing the blob so oversized meta cannot orphan it.
    const newMetaJson = buildMetaJson({}, [], metaRecord)
    const written = await timeDb(() => this.store.writeBlob(loaded.bytes, loaded.ext))
    const duplicate = await timeDb(() => this.store.findDuplicateDocument(kbId, written.sha256, 'audio'))
    if (duplicate !== undefined && onDuplicate !== 'update') {
      if (duplicate.storage_id !== written.storageId) await this.discardOrphanBlob(written.storageId)
      return { doc: this.docListView(duplicate), duplicate: true, indexed: duplicate.status === 'completed' }
    }
    const rowPatch: Partial<KbDocumentRow> = {
      title,
      file_name: loaded.fileName,
      ...(input.sourcePath === undefined ? {} : { source_path: validateIngestSourcePath(input.sourcePath) }),
      ...(input.folderPath === undefined ? {} : { folder_path: validateIngestFolderPath(input.folderPath) }),
      content_sha256: written.sha256,
      storage_id: written.storageId,
      kind: 'audio',
      mime: loaded.mime,
      byte_size: written.byteSize,
      width: null,
      height: null,
      ...(input.docDate === undefined ? {} : { doc_date: docDate }),
      ...(input.effectiveFrom === undefined ? {} : { effective_from: effectiveFrom }),
      ...(input.effectiveUntil === undefined ? {} : { effective_until: effectiveUntil })
    }
    if (duplicate !== undefined) {
      try {
        const nextMeta: Record<string, unknown> = { ...parseMetaJson(duplicate.meta_json) }
        if (captionText !== '') {
          nextMeta['caption'] = captionText
          nextMeta['alt'] = captionText
        }
        const transcriptProvided = input.transcript !== undefined
        const summaryProvided = input.summary !== undefined
        const tagsProvided = input.tags !== undefined
        const audioChanged = transcriptProvided || summaryProvided || tagsProvided
        let updated: KbDocumentRow | undefined
        if (audioChanged) {
          const prior = readAudioMeta(nextMeta)
          const nextTranscript = transcriptProvided ? transcript : (prior?.transcript ?? '')
          const nextSummary = summaryProvided ? summary : prior?.summary
          const nextTags = tagsProvided ? (tags ?? []) : prior?.tags
          const existingDirectAudio =
            nextMeta['directMultimodal'] === true && nextMeta['embedMode'] === 'native_multimodal'
          const keepDirectAudio =
            nextTranscript === '' && this.directMultimodalActive(kbId) && existingDirectAudio
          if (keepDirectAudio) {
            // Tags/summary edits on an untranscribed direct audio document must keep the
            // direct flags, anchor chunks and media vectors untouched.
            const nextAudio = audioMetaOf({
              transcript: '',
              summary: nextSummary,
              tags: nextTags,
              durationSec: prior?.durationSec,
              source: prior?.source ?? 'listen',
              status: prior?.status ?? 'untranscribed',
              updatedAt: now,
              model: prior?.model,
              error: prior?.error
            })
            nextMeta['audio'] = nextAudio
            const top = mergeTags(tagsProvided ? (tags ?? []) : metaTags(duplicate.meta_json), nextTags ?? [])
            if (top.length > 0) nextMeta['tags'] = top
            else delete nextMeta['tags']
            updated = await this.store.updateDocument(duplicate.id, {
              ...rowPatch,
              status: duplicate.status,
              chunk_count: duplicate.chunk_count,
              char_count: duplicate.char_count,
              toc_json: duplicate.toc_json,
              meta_json: buildMetaJson({}, [], nextMeta)
            })
            if (updated !== undefined) {
              await this.applyDocMetaSideEffects(updated, {
                filterFieldsChanged:
                  rowPatch.folder_path !== undefined ||
                  rowPatch.effective_from !== undefined ||
                  rowPatch.effective_until !== undefined ||
                  tagsProvided
              })
            }
          } else {
            const nextAudio = audioMetaOf({
              transcript: nextTranscript,
              summary: nextSummary,
              tags: nextTags,
              durationSec: prior?.durationSec,
              source: transcriptProvided || summaryProvided ? 'agent' : (prior?.source ?? 'agent'),
              status: nextTranscript !== '' ? 'done' : 'pending',
              updatedAt: now,
              model: prior?.model
            })
            nextMeta['audio'] = nextAudio
            const top = mergeTags(tagsProvided ? (tags ?? []) : metaTags(duplicate.meta_json), nextTags ?? [])
            if (top.length > 0) nextMeta['tags'] = top
            else delete nextMeta['tags']
            if (nextTranscript !== '') {
              const built = buildMediaChunks(
                '音频',
                title,
                audioStructuredContent(title, nextAudio),
                input.docDate === undefined ? duplicate.doc_date : docDate,
                timing
              )
              updated = await this.applySyntheticIndex(duplicate, built, nextMeta, { rowPatch, timing })
              await timeBm25(() => this.ensureLexicalWarm(kbId))
              await this.maybeScheduleAutoVectorBackfill(kbId)
            } else {
              updated = await this.clearSyntheticIndex(duplicate, nextMeta, rowPatch)
            }
          }
        } else {
          if (tagsProvided) {
            if ((tags ?? []).length > 0) nextMeta['tags'] = tags
            else delete nextMeta['tags']
          }
          updated = await this.store.updateDocument(duplicate.id, {
            ...rowPatch,
            status: duplicate.status,
            chunk_count: duplicate.chunk_count,
            char_count: duplicate.char_count,
            toc_json: duplicate.toc_json,
            meta_json: buildMetaJson({}, [], nextMeta)
          })
          if (updated !== undefined) {
            await this.applyDocMetaSideEffects(updated, {
              filterFieldsChanged:
                rowPatch.folder_path !== undefined ||
                rowPatch.effective_from !== undefined ||
                rowPatch.effective_until !== undefined ||
                tagsProvided
            })
            await this.queuePendingAudioIfNeeded(updated)
          }
        }
        if (updated === undefined) throw new InvalidArgumentError('duplicate document disappeared during update')
        if (duplicate.storage_id !== '' && duplicate.storage_id !== written.storageId) {
          await this.store.removeBlobIfUnreferenced(duplicate.storage_id)
        }
        const latest = (await this.currentDoc(duplicate.id)) ?? updated
        await this.maybeQueueDirectTranscribe(latest, 'audio')
        return { doc: this.docListView(latest), duplicate: true, updated: true, indexed: latest.status === 'completed' }
      } catch (error) {
        if (duplicate.storage_id !== written.storageId) await this.discardOrphanBlob(written.storageId)
        throw error
      }
    }
    const row: KbDocumentRow = {
      id: input.id ?? this.store.newId(),
      kb_id: kbId,
      title,
      file_name: loaded.fileName,
      source_path: input.sourcePath === undefined ? loaded.sourcePath : validateIngestSourcePath(input.sourcePath),
      folder_path: validateIngestFolderPath(input.folderPath),
      content_sha256: written.sha256,
      storage_id: written.storageId,
      kind: 'audio',
      parent_doc_id: null,
      anchor_chunk_index: -1,
      mime: loaded.mime,
      byte_size: written.byteSize,
      width: null,
      height: null,
      status: directAudio ? 'completed' : 'pending_transcribe',
      error_message: null,
      chunk_count: 0,
      char_count: 0,
      toc_json: '[]',
      meta_json: newMetaJson,
      doc_date: docDate,
      effective_from: effectiveFrom,
      effective_until: effectiveUntil,
      created_at: now,
      updated_at: now
    }
    try {
      await timeDb(() => this.store.upsertDocument(row))
    } catch (error) {
      await this.discardOrphanBlob(written.storageId)
      throw error
    }
    if (directAudio) {
      await this.ingestDirectStandaloneMedia(row, 'audio')
      await timeBm25(() => this.ensureLexicalWarm(kbId))
      const latestDirect = (await timeDb(() => this.currentDoc(row.id))) ?? row
      await this.maybeQueueDirectTranscribe(latestDirect, 'audio')
      return { doc: this.docListView(latestDirect), duplicate: false, indexed: latestDirect.status === 'completed' }
    }
    if (hasTranscript) {
      const built = buildMediaChunks(
        '音频',
        title,
        audioStructuredContent(title, audio),
        docDate,
        timing
      )
      await this.applySyntheticIndex(row, built, metaRecord, { timing })
      await timeBm25(() => this.ensureLexicalWarm(kbId))
      await this.maybeScheduleAutoVectorBackfill(kbId)
    } else {
      this.applyDocMetadataToCache(row)
      await this.queuePendingAudioIfNeeded(row)
    }
    const latest = (await timeDb(() => this.currentDoc(row.id))) ?? row
    return { doc: this.docListView(latest), duplicate: false, indexed: latest.status === 'completed' }
  }

  private async findCustomUploadDuplicate(kbId: string, sha256: string): Promise<KbDocumentRow | undefined> {
    const docs = await this.store.listDocuments(kbId)
    return docs.find(
      (row) => row.kb_id === kbId && row.content_sha256 === sha256 && !isInlineImageAsset(row)
    )
  }

  async queuePendingAudioIfNeeded(row: KbDocumentRow, force = false): Promise<void> {
    if (this.disposed || !this.autoTranscriptionEnabled('audio')) return
    if (row.kind !== 'audio' || row.status !== 'pending_transcribe' || row.storage_id === '') return
    if (row.byte_size > this.settings.audioMaxMb * 1024 * 1024) return
    const audio = readAudioMetaOf(row)
    if (audio !== undefined && audio.status === 'failed') return
    if (hasAudioContent(audio)) return
    await this.autoScheduleTranscribe(row, 'audio', force)
  }

  /**
   * Parse an uploaded file (including chunkDocument for image-free bodies) outside the
   * per-KB lock so multiple files on one KB parse in parallel. Caller bytes stay intact:
   * workers receive a clone unless they explicitly own an internal buffer.
   */
  private async prepareUploadParse(params: {
    fileName: string
    mime: string
    sourcePath: string
    title: string
    docDate: string | null
    bytes: Uint8Array
    kind: KbDocKind
    timing: IngestPhaseClock
  }): Promise<PreparedIndexParse> {
    const { fileName, mime, sourcePath, title, docDate, bytes, kind, timing } = params
    const ext = extensionOf(fileName) || (kind === 'pdf' ? 'pdf' : 'md')
    const selectedExtractor = this.extensionRegistry.selectExtractor({
      ext,
      mime,
      ...(sourcePath === '' ? {} : { sourceUrl: sourcePath })
    })
    let parsed: ParsedDocument
    const parseStartedAt = performance.now()
    try {
      if (selectedExtractor === undefined) {
        const job: KbParseJob = { fileName, mime, ext, bytes, ocr: false }
        parsed = await this.parser(job)
      } else {
        const job: KbParseJob = { fileName, mime, ext, bytes, ocr: false }
        const sourceUrl = sourcePath === '' ? undefined : sourcePath
        const raw = await runBoundedExtensionCall(
          (callSignal) =>
            selectedExtractor.extractor.extract(job, {
              signal: callSignal,
              ...(sourceUrl === undefined ? {} : { sourceUrl })
            }),
          selectedExtractor.timeoutMs,
          undefined,
          new AbortController(),
          `extractor ${selectedExtractor.id}`
        )
        parsed = validateExtractedDocument(raw)
      }
    } catch (error) {
      timing.parseMs += performance.now() - parseStartedAt
      return { ok: false, fileName, mime, sourcePath, error }
    }
    timing.parseMs += performance.now() - parseStartedAt
    if (parsed.status !== 'completed') {
      return { ok: true, fileName, mime, sourcePath, parsed }
    }
    const chunkStartedAt = performance.now()
    const parsedContent = parsed.content ?? ''
    const markdownDoc = isMarkdownDocument({ file_name: fileName, mime })
    const frontmatter = parseDocumentFrontmatter(parsedContent, markdownDoc)
    const frontmatterMeta = frontmatter.valid ? frontmatter.meta : null
    const visibleBody = markdownDoc ? stripObsidianComments(frontmatter.body) : frontmatter.body
    const parsedDocDate =
      typeof parsed.docDate === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(parsed.docDate)
        ? parsed.docDate
        : null
    const resolvedDocDate = docDate ?? parsedDocDate ?? frontmatterMeta?.date ?? null
    let chunks: PreparedDocumentChunks | undefined
    const hasObsidianRefs =
      scanObsidianImageRefs(frontmatter.body, { skipObsidianComments: markdownDoc }).length > 0
    const hasInlineRefs =
      scanInlineImages(frontmatter.body, { skipObsidianComments: markdownDoc }).length > 0
    if (!hasObsidianRefs && !hasInlineRefs) {
      const sanitized = redactSecrets(frontmatter.body)
      chunks = {
        title,
        fileName,
        docDate: resolvedDocDate,
        sanitized,
        chunked: chunkDocument({
          title,
          content: sanitized.text,
          docDate: resolvedDocDate,
          fileName
        })
      }
    }
    timing.chunkMs += performance.now() - chunkStartedAt
    const document: PreparedIngestDocument = {
      parsedContent,
      markdownDoc,
      frontmatter,
      visibleBody,
      parsedDocDate,
      ...(chunks === undefined ? {} : { chunks })
    }
    return { ok: true, fileName, mime, sourcePath, parsed, document }
  }

  async ingestFile(
    input: KbIngestFileInput,
    uploadOptions: { sourceMime?: string | undefined; sourceUrl?: string | undefined } = {}
  ): Promise<KbIngestResult> {
    const startedAt = performance.now()
    const timing = createIngestClock()
    const kbId = typeof input.kbId === 'string' ? input.kbId.trim() : ''
    if (kbId === '') throw new InvalidArgumentError('kbId is required')
    if (typeof input.fileName !== 'string' || input.fileName.trim() === '') {
      throw new InvalidArgumentError('fileName is required')
    }
    validateTextLength(input.fileName, MAX_FILE_NAME_CHARS, 'fileName')
    const rawTitle = input.title?.trim() ?? ''
    validateTextLength(rawTitle, MAX_TITLE_CHARS, 'title')
    const captionRaw = typeof input.caption === 'string' ? input.caption.trim() : ''
    validateTextLength(captionRaw, MAX_TITLE_CHARS, 'caption')
    const sourcePath = validateIngestSourcePath(input.sourcePath)
    const validatedFolderPath = input.folderPath === undefined ? undefined : validateIngestFolderPath(input.folderPath)
    const tags = normalizeTags(input.tags)
    const onDuplicate = input.onDuplicate ?? 'skip'
    if (onDuplicate !== 'skip' && onDuplicate !== 'update') {
      throw new InvalidArgumentError('onDuplicate must be skip or update')
    }
    let uploadExtractor = this.extensionRegistry.extractorForExtension(extensionOf(input.fileName))
    let resolved: ResolvedFileType | ResolvedCustomUpload
    if (uploadExtractor !== undefined) {
      resolved = resolveCustomUpload(input.fileName, input.bytes, uploadExtractor, true)
    } else {
      try {
        resolved = assertSafeUpload(input.fileName, input.bytes)
      } catch (error) {
        const sourceUrl = uploadOptions.sourceUrl ?? (sourcePath !== '' ? sourcePath : undefined)
        const fallbackExtractor = this.extensionRegistry.selectExtractor({
          ext: extensionOf(input.fileName),
          mime: uploadMimeFor(input.fileName, uploadOptions.sourceMime),
          ...(sourceUrl === undefined ? {} : { sourceUrl })
        })
        if (fallbackExtractor === undefined) throw error
        uploadExtractor = fallbackExtractor
        resolved = resolveCustomUpload(input.fileName, input.bytes, fallbackExtractor, false)
      }
    }
    if (resolved.kind === 'audio') {
      const result = await this.enqueue(`kb:${kbId}`, () =>
        this.ingestAudioLocked(
          {
            kbId,
            ...(input.id === undefined ? {} : { id: input.id }),
            fileName: resolved.fileName,
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.caption === undefined ? {} : { caption: input.caption }),
            ...(input.sourcePath === undefined ? {} : { sourcePath }),
            ...(validatedFolderPath === undefined ? {} : { folderPath: validatedFolderPath }),
            ...(input.tags === undefined ? {} : { tags: input.tags }),
            ...(input.onDuplicate === undefined ? {} : { onDuplicate: input.onDuplicate }),
            ...(input.docDate === undefined ? {} : { docDate: input.docDate }),
            ...(input.effectiveFrom === undefined ? {} : { effectiveFrom: input.effectiveFrom }),
            ...(input.effectiveUntil === undefined ? {} : { effectiveUntil: input.effectiveUntil }),
            ...(input.transcript === undefined ? {} : { transcript: input.transcript }),
            ...(input.summary === undefined ? {} : { summary: input.summary })
          },
          {
            bytes: input.bytes,
            fileName: resolved.fileName,
            ext: resolved.ext,
            mime: resolved.mime,
            sourcePath
          },
          timing
        )
      )
      return { ...result, timings: finalizeIngestTimings(timing, startedAt) }
    }
    const releasePrep = await this.acquireIngestPrepSlot()
    try {
      return await this.ingestResolvedFile({
        kbId,
        input,
        resolved,
        uploadExtractor,
        tags,
        onDuplicate,
        sourcePath,
        validatedFolderPath,
        captionRaw,
        rawTitle,
        startedAt,
        timing
      })
    } finally {
      releasePrep()
    }
  }

  private async ingestResolvedFile(context: {
    kbId: string
    input: KbIngestFileInput
    resolved: ResolvedFileType | ResolvedCustomUpload
    uploadExtractor: RegisteredExtractor | undefined
    tags: string[] | undefined
    onDuplicate: 'skip' | 'update'
    sourcePath: string
    validatedFolderPath: string | undefined
    captionRaw: string
    rawTitle: string
    startedAt: number
    timing: IngestPhaseClock
  }): Promise<KbIngestResult> {
    const {
      kbId,
      input,
      resolved,
      uploadExtractor,
      tags,
      onDuplicate,
      sourcePath,
      validatedFolderPath,
      captionRaw,
      rawTitle,
      startedAt,
      timing
    } = context
    const docDate = normalizeDateField(input.docDate, 'doc_date')
    const effectiveFrom = normalizeDateField(input.effectiveFrom, 'effective_from')
    const effectiveUntil = normalizeDateField(input.effectiveUntil, 'effective_until')
    const looksPlainText = resolved.kind === 'text' && resolved.magic === 'text'
    const now = this.now()
    const captionText = captionRaw === '' ? '' : redactSecrets(captionRaw).text
    const title = redactSecrets(rawTitle || resolved.fileName.replace(/\.[^.]+$/u, '') || resolved.fileName).text
    const folderPath = validatedFolderPath
    const description = prepareMediaText(input.description, MAX_VISION_DESCRIPTION_CHARS, 'description') ?? ''
    const ocrText = prepareMediaText(input.ocrText, MAX_VISION_OCR_CHARS, 'ocrText') ?? ''
    const metaRecord: Record<string, unknown> = {}
    if (captionText !== '') {
      metaRecord['caption'] = captionText
      metaRecord['alt'] = captionText
    }
    const imageVision =
      resolved.kind === 'image' && (description !== '' || ocrText !== '')
        ? visionMetaOf({
            description,
            ocrText,
            tags,
            source: 'agent',
            status: 'done',
            updatedAt: now
          })
        : undefined
    const directImage = resolved.kind === 'image' && imageVision === undefined && this.directMultimodalActive(kbId)
    const directImageVision = directImage
      ? this.directImageVisionMeta(now, { tags })
      : undefined
    const rowTags = imageVision === undefined
      ? (tags !== undefined && tags.length > 0 ? tags : undefined)
      : mergeTags(tags ?? [], imageVision.tags ?? [])
    if (rowTags !== undefined && rowTags.length > 0) metaRecord['tags'] = rowTags
    if (imageVision !== undefined) metaRecord['vision'] = imageVision
    else if (directImageVision !== undefined) metaRecord['vision'] = directImageVision
    if (directImage) this.markDirectMediaMeta(metaRecord)
    const metaJson = resolved.kind === 'image' ? buildMetaJson({}, [], metaRecord) : JSON.stringify(metaRecord)
    const imageDimensions = resolved.kind === 'image' ? imageDimensionsOf(input.bytes) : undefined
    const blobExt = uploadExtractor === undefined ? resolved.ext : 'txt'
    // Pure CPU work (hash + parse/chunk) stays outside the per-KB lock.
    const contentSha256 = createHash('sha256').update(input.bytes).digest('hex')
    const expectedStorageId = blobStorageId(contentSha256, blobExt)
    let preparedParse: PreparedIndexParse | undefined
    if (resolved.kind !== 'image') {
      preparedParse = await this.prepareUploadParse({
        fileName: resolved.fileName,
        mime: resolved.mime,
        sourcePath,
        title,
        docDate,
        bytes: input.bytes,
        kind: resolved.kind,
        timing
      })
    }
    const result = await this.enqueue(`kb:${kbId}`, async () => {
      const timeDb = <T>(fn: () => Promise<T>): Promise<T> =>
        measureIngestPhase(timing, 'dbWriteMs', fn)
      const timeBm25 = <T>(fn: () => Promise<T>): Promise<T> =>
        measureIngestPhase(timing, 'bm25Ms', fn)
      const duplicate = await timeDb(() =>
        uploadExtractor === undefined
          ? this.store.findDuplicateDocument(kbId, contentSha256, resolved.kind)
          : this.findCustomUploadDuplicate(kbId, contentSha256)
      )
      if (duplicate !== undefined && onDuplicate !== 'update') {
        return { doc: this.docListView(duplicate), duplicate: true, indexed: duplicate.status === 'completed' }
      }
      this.store.pinBlob(expectedStorageId)
      let blobPinned = true
      try {
        const writeStartedAt = performance.now()
        const written = await this.store.writeBlob(input.bytes, blobExt)
        timing.dbWriteMs += performance.now() - writeStartedAt
      if (duplicate !== undefined && resolved.kind === 'image') {
        try {
          const targetFolder = folderPath === undefined ? duplicate.folder_path : folderPath
          const rowPatch: Partial<KbDocumentRow> = {
            title,
            file_name: resolved.fileName,
            ...(input.sourcePath === undefined ? {} : { source_path: sourcePath }),
            folder_path: targetFolder,
            content_sha256: written.sha256,
            storage_id: written.storageId,
            kind: 'image',
            mime: resolved.mime,
            byte_size: written.byteSize,
            width: imageDimensions?.width ?? null,
            height: imageDimensions?.height ?? null,
            ...(input.docDate === undefined ? {} : { doc_date: docDate }),
            ...(input.effectiveFrom === undefined ? {} : { effective_from: effectiveFrom }),
            ...(input.effectiveUntil === undefined ? {} : { effective_until: effectiveUntil })
          }
          const nextMeta: Record<string, unknown> = { ...parseMetaJson(duplicate.meta_json) }
          if (captionText !== '') {
            nextMeta['caption'] = captionText
            nextMeta['alt'] = captionText
          }
          if (tags !== undefined) {
            if (tags.length > 0) nextMeta['tags'] = tags
            else delete nextMeta['tags']
          }
          const prior = readVisionMeta(nextMeta)
          const nextDesc = input.description !== undefined ? description : (prior?.description ?? '')
          const nextOcr = input.ocrText !== undefined ? ocrText : (prior?.ocrText ?? '')
          const nextTags = tags !== undefined ? tags : prior?.tags
          const hasContent = nextDesc !== '' || nextOcr !== ''
          let updated: KbDocumentRow | undefined
          if (!hasContent && this.directMultimodalActive(kbId)) {
            const directVision = this.directImageVisionMeta(this.now(), {
              tags: nextTags,
              prior
            })
            nextMeta['vision'] = directVision
            const top = mergeTags(tags !== undefined ? tags : metaTags(duplicate.meta_json), directVision.tags ?? [])
            if (top.length > 0) nextMeta['tags'] = top
            else delete nextMeta['tags']
            this.markDirectMediaMeta(nextMeta)
            const oldChunks = await timeDb(() => this.store.listChunks(duplicate.id))
            const oldVectorized = isVectorIndexed(duplicate)
            updated = await timeDb(() =>
              this.store.updateDocument(duplicate.id, {
                ...rowPatch,
                status: 'completed',
                error_message: null,
                meta_json: buildMetaJson({}, [], nextMeta)
              })
            )
            if (updated === undefined) throw new InvalidArgumentError('duplicate document disappeared during update')
            await this.ingestDirectStandaloneMedia(updated, 'image', {
              previousChunks: oldChunks,
              previousVectorized: oldVectorized
            })
            await timeBm25(() => this.ensureLexicalWarm(kbId))
          } else {
            if (input.description !== undefined || input.ocrText !== undefined || tags !== undefined) {
              const vision = visionMetaOf({
                description: nextDesc,
                ocrText: nextOcr,
                tags: nextTags,
                source: 'agent',
                status: hasContent ? 'done' : 'pending',
                updatedAt: this.now()
              })
              nextMeta['vision'] = vision
              const top = mergeTags(tags !== undefined ? tags : metaTags(duplicate.meta_json), nextTags ?? [])
              if (top.length > 0) nextMeta['tags'] = top
              else delete nextMeta['tags']
              this.cancelMultimodalForDoc(duplicate.id)
              if (hasContent) {
                const built = buildMediaChunks(
                  '图片',
                  title,
                  imageStructuredContent(title, vision),
                  input.docDate === undefined ? duplicate.doc_date : docDate,
                  timing
                )
                updated = await this.applySyntheticIndex(duplicate, built, nextMeta, { rowPatch, timing })
                await timeBm25(() => this.ensureLexicalWarm(kbId))
                await this.maybeScheduleAutoVectorBackfill(kbId)
              } else {
                updated = await this.clearSyntheticIndex(duplicate, nextMeta, rowPatch, { timing })
              }
            } else {
              this.cancelMultimodalForDoc(duplicate.id)
              updated = await timeDb(() =>
                this.store.updateDocument(duplicate.id, {
                  ...rowPatch,
                  status: duplicate.status,
                  chunk_count: duplicate.chunk_count,
                  char_count: duplicate.char_count,
                  toc_json: duplicate.toc_json,
                  meta_json: buildMetaJson({}, [], nextMeta)
                })
              )
              if (updated !== undefined) {
                await this.applyDocMetaSideEffects(updated, {
                  filterFieldsChanged:
                    rowPatch.folder_path !== undefined ||
                    rowPatch.effective_from !== undefined ||
                    rowPatch.effective_until !== undefined ||
                    tags !== undefined
                })
                if (updated.status === 'pending_transcribe' && this.autoTranscriptionEnabled('image')) {
                  await this.autoScheduleTranscribe(updated, 'image')
                }
              }
            }
          }
          if (updated === undefined) throw new InvalidArgumentError('duplicate document disappeared during update')
          if (duplicate.storage_id !== '' && duplicate.storage_id !== written.storageId) {
            await timeDb(() => this.store.removeBlobIfUnreferenced(duplicate.storage_id))
          }
          const latest = (await timeDb(() => this.currentDoc(duplicate.id))) ?? updated
          await this.maybeQueueDirectTranscribe(latest, 'image')
          return { doc: this.docListView(latest), duplicate: true, updated: true, indexed: latest.status === 'completed' }
        } catch (error) {
          if (blobPinned) {
            blobPinned = false
            this.store.unpinBlob(expectedStorageId)
          }
          if (written.storageId !== duplicate.storage_id) await this.discardOrphanBlob(written.storageId)
          throw error
        }
      }
      if (duplicate !== undefined) {
        const nextMeta: Record<string, unknown> = { ...parseMetaJson(duplicate.meta_json) }
        if (captionText !== '') {
          nextMeta['caption'] = captionText
          nextMeta['alt'] = captionText
        }
        if (tags !== undefined) {
          if (tags.length > 0) {
            nextMeta['tags'] = tags
            nextMeta['explicitTags'] = tags
          } else {
            delete nextMeta['tags']
            delete nextMeta['explicitTags']
          }
        }
        const targetFolder = folderPath === undefined ? duplicate.folder_path : folderPath
        const oldChunks = await timeDb(() => this.store.listChunks(duplicate.id))
        const oldVectorized = isVectorIndexed(duplicate)
        const preserveVectorized =
          this.settings.vectorAutoEnabled && (oldVectorized || this.vectorizedKbs.has(kbId))
        this.vectorSync.cancelDoc(kbId, duplicate.id)
        if (oldVectorized && oldChunks.length > 0) {
          await this.removeVectorsSafely(kbId, oldChunks.map((chunk) => chunk.id))
        }
        nextMeta['vectorIndexed'] = false
        delete nextMeta['vectorPending']
        const patch: Partial<KbDocumentRow> = {
          title,
          file_name: resolved.fileName,
          ...(input.sourcePath === undefined ? {} : { source_path: sourcePath }),
          folder_path: targetFolder,
          content_sha256: written.sha256,
          storage_id: written.storageId,
          kind: resolved.kind,
          mime: resolved.mime,
          byte_size: written.byteSize,
          status: resolved.kind === 'image' ? 'pending_transcribe' : 'pending',
          error_message: null,
          ...(resolved.kind === 'image' ? { chunk_count: 0, char_count: 0, toc_json: '[]' } : { char_count: looksPlainText ? countUtf8Chars(input.bytes) : duplicate.char_count }),
          meta_json: JSON.stringify(nextMeta),
          ...(input.docDate === undefined ? {} : { doc_date: docDate }),
          ...(input.effectiveFrom === undefined ? {} : { effective_from: effectiveFrom }),
          ...(input.effectiveUntil === undefined ? {} : { effective_until: effectiveUntil })
        }
        if (resolved.kind === 'image' && oldChunks.length > 0) {
          await timeDb(() => this.store.deleteChunksByIds(oldChunks.map((chunk) => chunk.id)))
        }
        const updated = await timeDb(() => this.store.updateDocument(duplicate.id, patch))
        if (updated === undefined) throw new InvalidArgumentError('duplicate document disappeared during update')
        if (duplicate.storage_id !== '' && duplicate.storage_id !== written.storageId) {
          await timeDb(() => this.store.removeBlobIfUnreferenced(duplicate.storage_id))
        }
        if (resolved.kind === 'image') {
          if (oldChunks.length > 0) {
            this.applySavedDocumentToCache(kbId, oldChunks, [], updated)
            await this.syncDocFulltext(
              kbId,
              oldChunks.map((chunk) => chunk.id),
              [],
              updated
            )
          } else {
            await this.applyDocMetaSideEffects(updated, {
              filterFieldsChanged:
                targetFolder !== duplicate.folder_path ||
                tags !== undefined ||
                patch.effective_from !== undefined ||
                patch.effective_until !== undefined
            })
          }
        } else {
          await this.indexDocument(updated, {
            vectorize: 'auto',
            alreadyVectorized: preserveVectorized,
            bytes: input.bytes,
            ...(preparedParse === undefined ? {} : { preparedParse }),
            timing
          })
          if (preserveVectorized && this.vectorizedKbs.has(kbId)) {
            const latestDoc = await timeDb(() => this.store.getDocument(duplicate.id))
            if (latestDoc === undefined || latestDoc.status !== 'completed') {
              const docs = await timeDb(() => this.store.listDocuments(kbId, { excludeImages: true }))
              if (!docs.some((doc) => doc.id !== duplicate.id && isVectorIndexed(doc))) {
                this.vectorizedKbs.delete(kbId)
              }
            }
          }
          await timeBm25(() => this.ensureLexicalWarm(kbId))
          await this.maybeScheduleAutoVectorBackfill(kbId)
        }
        if (oldVectorized && !preserveVectorized) this.vectorizedKbs.delete(kbId)
        const latest = (await timeDb(() => this.currentDoc(duplicate.id))) ?? updated
        return { doc: this.docListView(latest), duplicate: true, updated: true, indexed: latest.status === 'completed' }
      }
      let row: KbDocumentRow
      try {
        row = {
          id: input.id ?? this.store.newId(),
          kb_id: kbId,
          title,
          file_name: resolved.fileName,
          source_path: sourcePath,
          folder_path: folderPath ?? '',
          content_sha256: written.sha256,
          storage_id: written.storageId,
          kind: resolved.kind,
          parent_doc_id: null,
          anchor_chunk_index: -1,
          mime: resolved.mime,
          byte_size: written.byteSize,
          width: imageDimensions?.width ?? null,
          height: imageDimensions?.height ?? null,
          status: resolved.kind === 'image' ? (directImage ? 'completed' : 'pending_transcribe') : 'pending',
          error_message: null,
          chunk_count: 0,
          char_count: looksPlainText ? countUtf8Chars(input.bytes) : 0,
          toc_json: '[]',
          meta_json: metaJson,
          doc_date: docDate,
          effective_from: effectiveFrom,
          effective_until: effectiveUntil,
          created_at: now,
          updated_at: now
        }
        await timeDb(() => this.store.upsertDocument(row))
      } catch (error) {
        if (blobPinned) {
          blobPinned = false
          this.store.unpinBlob(expectedStorageId)
        }
        await this.discardOrphanBlob(written.storageId)
        throw error
      }
      if (resolved.kind === 'image') {
        if (directImage) {
          await this.ingestDirectStandaloneMedia(row, 'image')
          await timeBm25(() => this.ensureLexicalWarm(kbId))
          await this.maybeQueueDirectTranscribe((await timeDb(() => this.currentDoc(row.id))) ?? row, 'image')
        } else if (imageVision !== undefined) {
          const built = buildMediaChunks(
            '图片',
            title,
            imageStructuredContent(title, imageVision),
            docDate,
            timing
          )
          await this.applySyntheticIndex(row, built, metaRecord, { timing })
          await timeBm25(() => this.ensureLexicalWarm(kbId))
          await this.maybeScheduleAutoVectorBackfill(kbId)
        } else {
          this.applyDocMetadataToCache(row)
          if (this.autoTranscriptionEnabled('image') && row.storage_id !== '') {
            await this.autoScheduleTranscribe((await timeDb(() => this.currentDoc(row.id))) ?? row, 'image')
          }
        }
      } else {
        await this.indexDocument(row, {
          vectorize: 'auto',
          bytes: input.bytes,
          ...(preparedParse === undefined ? {} : { preparedParse }),
          timing
        })
        await timeBm25(() => this.ensureLexicalWarm(kbId))
        await this.maybeScheduleAutoVectorBackfill(kbId)
      }
      const latest = (await timeDb(() => this.currentDoc(row.id))) ?? row
      return { doc: this.docListView(latest), duplicate: false, indexed: latest.status === 'completed' }
      } finally {
        if (blobPinned) this.store.unpinBlob(expectedStorageId)
      }
    })
    return { ...result, timings: finalizeIngestTimings(timing, startedAt) }
  }

  async ingestZip(input: {
    kbId: string
    fileName: string
    bytes: Uint8Array
    folderPath?: string | undefined
    docDate?: string | null | undefined
    effectiveFrom?: string | null | undefined
    effectiveUntil?: string | null | undefined
    onDuplicate?: 'skip' | 'update' | undefined
  }): Promise<KbZipBatchResult> {
    const kbId = typeof input.kbId === 'string' ? input.kbId.trim() : ''
    if (kbId === '') throw new InvalidArgumentError('kbId is required')
    if (this.effectiveKb(kbId) === undefined) throw new InvalidArgumentError('knowledge base not found')
    const fileName = typeof input.fileName === 'string' ? input.fileName.trim() : ''
    if (!fileName.toLowerCase().endsWith('.zip')) {
      throw new InvalidArgumentError('fileName must end with .zip')
    }
    if (!(input.bytes instanceof Uint8Array) || input.bytes.byteLength === 0) {
      throw new InvalidArgumentError('zip archive is empty')
    }
    const onDuplicate = input.onDuplicate ?? 'skip'
    if (onDuplicate !== 'skip' && onDuplicate !== 'update') {
      throw new InvalidArgumentError('onDuplicate must be skip or update')
    }
    const baseFolder = input.folderPath === undefined ? '' : validateIngestFolderPath(input.folderPath)
    const archive = readZipDirectory(input.bytes)
    const ordered = [...archive.entries].sort((left, right) => left.name.localeCompare(right.name))
    const entries: KbZipBatchEntryView[] = []
    const activeIngests = new Set<Promise<void>>()
    // Identical entries commit in archive order so the first path is the canonical import.
    const contentOrder = new Map<string, Promise<void>>()
    let imported = 0
    let updated = 0
    let duplicateCount = 0
    let skipped = 0
    let failed = 0
    let extractedTotal = 0
    const pushSkipped = (path: string, reason: string): void => {
      skipped += 1
      entries.push({ path, status: 'skipped', reason })
    }
    const ingestEntry = async (
      path: string,
      baseName: string,
      data: Uint8Array,
      folderPath: string
    ): Promise<void> => {
      try {
        const result = await this.ingestFile({
          kbId,
          fileName: baseName,
          bytes: data,
          folderPath,
          sourcePath: path,
          ...(input.docDate === undefined ? {} : { docDate: input.docDate }),
          ...(input.effectiveFrom === undefined ? {} : { effectiveFrom: input.effectiveFrom }),
          ...(input.effectiveUntil === undefined ? {} : { effectiveUntil: input.effectiveUntil }),
          onDuplicate
        })
        if (result.duplicate && result.updated === true) {
          updated += 1
          entries.push({
            path,
            title: result.doc.title,
            docId: result.doc.id,
            status: 'updated'
          })
        } else if (result.duplicate) {
          duplicateCount += 1
          entries.push({
            path,
            title: result.doc.title,
            docId: result.doc.id,
            status: 'duplicate'
          })
        } else if (result.doc.status === 'failed') {
          failed += 1
          entries.push({
            path,
            title: result.doc.title,
            docId: result.doc.id,
            status: 'failed',
            reason: result.doc.errorMessage ?? friendlyErrorMessage(new Error('parse failed'))
          })
        } else {
          imported += 1
          entries.push({ path, title: result.doc.title, docId: result.doc.id, status: 'imported' })
        }
      } catch (error) {
        const reason = friendlyErrorMessage(error)
        if (error instanceof SecurityError || error instanceof InvalidArgumentError) {
          pushSkipped(path, reason)
        } else {
          failed += 1
          entries.push({ path, status: 'failed', reason })
        }
      }
    }
    const isAttachmentEntry = (name: string): boolean => {
      const slash = name.lastIndexOf('/')
      const base = slash === -1 ? name : name.slice(slash + 1)
      const kind = fileTypeOfExtension(extensionOf(base))?.kind
      return kind === 'image' || kind === 'audio'
    }
    // Attachments land before text documents so markdown notes can resolve them.
    const phases: readonly ((name: string) => boolean)[] = [
      (name) => isAttachmentEntry(name),
      (name) => !isAttachmentEntry(name)
    ]
    const zipConcurrency = 3
    let fatalError: unknown = undefined
    for (const inPhase of phases) {
      for (const entry of ordered) {
        if (entry.isDirectory) continue
        const path = entry.name
        if (!inPhase(path)) continue
        const segments = path.split('/')
        const baseName = segments[segments.length - 1] ?? ''
        if (
          segments.includes('__MACOSX') ||
          baseName === '.DS_Store' ||
          baseName === 'Thumbs.db' ||
          baseName.startsWith('._')
        ) {
          pushSkipped(path, '系统元数据文件，已跳过')
          continue
        }
        const ext = extensionOf(baseName)
        if (ext === 'zip') {
          pushSkipped(path, '嵌套压缩包暂不支持')
          continue
        }
        if (fileTypeOfExtension(ext) === undefined) {
          pushSkipped(path, `不支持的文件类型 ${ext === '' ? '(无扩展名)' : `.${ext}`}`)
          continue
        }
        if (entry.uncompressedSize > MAX_ZIP_UNCOMPRESSED_BYTES) {
          fatalError = new ZipBombError('zip entry exceeds size limit')
          break
        }
        let data: Uint8Array
        try {
          data = extractZipEntry(input.bytes, entry)
        } catch (error) {
          if (error instanceof SecurityError && error.code === 'ZIP_BOMB') {
            fatalError = error
            break
          }
          if (error instanceof SecurityError) {
            pushSkipped(path, friendlyErrorMessage(error))
            continue
          }
          fatalError = error
          break
        }
        extractedTotal += data.byteLength
        if (extractedTotal > MAX_ZIP_UNCOMPRESSED_BYTES) {
          fatalError = new ZipBombError('zip uncompressed size exceeds limit')
          break
        }
        const slash = path.lastIndexOf('/')
        const entryDir = slash === -1 ? '' : path.slice(0, slash)
        const folderPath = normalizeFolderPath(
          baseFolder === '' ? entryDir : entryDir === '' ? baseFolder : `${baseFolder}/${entryDir}`
        )
        while (activeIngests.size >= zipConcurrency) {
          await Promise.race(activeIngests)
        }
        const sha = createHash('sha256').update(data).digest('hex')
        const predecessor = contentOrder.get(sha)
        const gate = Promise.withResolvers<void>()
        contentOrder.set(sha, gate.promise)
        const tracked: Promise<void> = (async () => {
          if (predecessor !== undefined) await predecessor
          try {
            await ingestEntry(path, baseName, data, folderPath)
          } finally {
            gate.resolve()
          }
        })().finally(() => {
          activeIngests.delete(tracked)
        })
        activeIngests.add(tracked)
      }
      // Attachments must be fully committed before notes resolve them.
      await Promise.allSettled([...activeIngests])
      if (fatalError !== undefined) break
    }
    await Promise.allSettled([...activeIngests])
    if (fatalError !== undefined) throw fatalError
    entries.sort((left, right) => left.path.localeCompare(right.path))
    return {
      total: entries.length,
      imported,
      updated,
      duplicate: duplicateCount,
      skipped,
      failed,
      entries
    }
  }

  async ingestFilePath(
    input: Omit<KbIngestFileInput, 'bytes'> & { filePath: string; root: string }
  ): Promise<KbIngestResult> {
    const bytes = await blobOfFile(input.filePath, input.root)
    return this.ingestFile({
      kbId: input.kbId,
      fileName: input.fileName,
      bytes,
      ...(input.id === undefined ? {} : { id: input.id }),
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.caption === undefined ? {} : { caption: input.caption }),
      ...(input.sourcePath === undefined ? {} : { sourcePath: input.sourcePath }),
      ...(input.folderPath === undefined ? {} : { folderPath: input.folderPath }),
      ...(input.tags === undefined ? {} : { tags: input.tags }),
      ...(input.onDuplicate === undefined ? {} : { onDuplicate: input.onDuplicate }),
      ...(input.docDate === undefined ? {} : { docDate: input.docDate }),
      ...(input.effectiveFrom === undefined ? {} : { effectiveFrom: input.effectiveFrom }),
      ...(input.effectiveUntil === undefined ? {} : { effectiveUntil: input.effectiveUntil }),
      ...(input.transcript === undefined ? {} : { transcript: input.transcript }),
      ...(input.summary === undefined ? {} : { summary: input.summary }),
      ...(input.description === undefined ? {} : { description: input.description }),
      ...(input.ocrText === undefined ? {} : { ocrText: input.ocrText })
    })
  }

  async ingestUrl(input: KbIngestUrlInput): Promise<KbIngestResult> {
    if (typeof input.url !== 'string' || input.url.trim() === '') {
      throw new InvalidArgumentError('url is required')
    }
    validateTextLength(input.url, MAX_URL_LENGTH, 'url')
    try {
      const parsed = new URL(input.url)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new InvalidArgumentError('url must be a valid http(s) URL')
      }
    } catch {
      throw new InvalidArgumentError('url must be a valid http(s) URL')
    }
    const fetched = await fetchSafeRemoteUrl(input.url, {
      maxBytes: MAX_UPLOAD_BYTES,
      timeoutMs: 15_000,
      maxRedirects: 3,
      ...(this.safeFetchOptions === undefined ? {} : this.safeFetchOptions)
    })
    const pathName = fetched.fileName
    validateTextLength(pathName, MAX_FILE_NAME_CHARS, 'fileName')
    const requestedName = input.fileName?.trim() || pathName
    const fileName = requestedName !== '' && extensionOf(requestedName) !== ''
      ? requestedName
      : fileNameFromContentType(fetched.contentType)
    validateTextLength(fileName, MAX_FILE_NAME_CHARS, 'fileName')
    return this.ingestFile({
      kbId: input.kbId,
      fileName,
      bytes: fetched.bytes,
      sourcePath: fetched.finalUrl,
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.folderPath === undefined ? {} : { folderPath: input.folderPath }),
      ...(input.tags === undefined ? {} : { tags: input.tags }),
      ...(input.onDuplicate === undefined ? {} : { onDuplicate: input.onDuplicate }),
      ...(input.docDate === undefined ? {} : { docDate: input.docDate }),
      ...(input.effectiveFrom === undefined ? {} : { effectiveFrom: input.effectiveFrom }),
      ...(input.effectiveUntil === undefined ? {} : { effectiveUntil: input.effectiveUntil }),
      ...(input.transcript === undefined ? {} : { transcript: input.transcript }),
      ...(input.summary === undefined ? {} : { summary: input.summary }),
      ...(input.description === undefined ? {} : { description: input.description }),
      ...(input.ocrText === undefined ? {} : { ocrText: input.ocrText })
    }, { sourceMime: fetched.contentType, sourceUrl: fetched.finalUrl })
  }

  private async clearDocumentDerived(
    doc: KbDocumentRow,
    options: { skipVectorRemove?: boolean; referenceText?: string } = {}
  ): Promise<readonly string[]> {
    this.cancelMultimodalForDoc(doc.id)
    this.multimodal.invalidatePendingScan()
    const oldChunks = await this.store.listChunks(doc.id)
    const oldChunkIds = oldChunks.map((chunk) => chunk.id)
    if (oldChunks.length > 0) {
      if (options.skipVectorRemove !== true && isVectorIndexed(doc)) {
        await this.removeVectorsSafely(doc.kb_id, oldChunkIds)
        this.vectorizedKbs.delete(doc.kb_id)
      }
      await this.store.deleteChunksByIds(oldChunkIds)
      const cache = this.indexCache.get(doc.kb_id)
      if (cache !== undefined) {
        for (const chunk of oldChunks) {
          cache.index.remove(chunk.id)
          cache.chunks.delete(chunk.id)
          cache.indexContents.delete(chunk.id)
        }
      }
    }
    const oldChildren = await this.store.listChildAssets(doc.id)
    if (oldChildren.length === 0) return oldChunkIds
    const referenced = new Set<string>()
    const markdownDoc = isMarkdownDocument(doc)
    let text = options.referenceText
    if (text === undefined) {
      const bytes = await this.store.readBlob(doc.storage_id)
      if (bytes !== undefined) text = new TextDecoder().decode(bytes)
    }
    if (text !== undefined) {
      const visibleText = markdownDoc ? stripObsidianComments(text) : text
      for (const assetId of extractImagePlaceholders(visibleText)) referenced.add(assetId)
      const obsidianRefs = scanObsidianImageRefs(text, { skipObsidianComments: markdownDoc })
      if (obsidianRefs.length > 0) {
        const kbAssets = await this.listObsidianAssetRows(doc.kb_id)
        const resolver = createObsidianResolver({
          docId: doc.id,
          docFolderPath: doc.folder_path,
          assets: kbAssets.map((row) => obsidianCandidateFromRow(row))
        })
        for (const ref of obsidianRefs) {
          const assetId = resolver(ref.target)
          if (assetId !== undefined) referenced.add(assetId)
        }
      }
    }
    for (const child of oldChildren) {
      if (referenced.has(child.id)) continue
      if (isPreservedLegacyInlineChild(child)) continue
      this.transcribeQueue.cancelDoc(child.kb_id, child.id)
      const plan = await this.store.planDocumentDeletion(child.id)
      await this.store.applyDocumentDeletion(plan)
      this.evictCachedDoc(doc.kb_id, child)
    }
    return oldChunkIds
  }

  async materializeInlineImages(
    doc: KbDocumentRow,
    content: string
  ): Promise<PreparedInlineImages> {
    let resolvedContent = content
    const markdownDoc = isMarkdownDocument(doc)
    const obsidianRefs = scanObsidianImageRefs(content, { skipObsidianComments: markdownDoc })
    if (obsidianRefs.length > 0) {
      const kbAssets = await this.listObsidianAssetRows(doc.kb_id)
      const resolver = createObsidianResolver({
        docId: doc.id,
        docFolderPath: doc.folder_path,
        assets: kbAssets.map((row) => obsidianCandidateFromRow(row))
      })
      resolvedContent = resolveObsidianImageRefs(content, resolver, { skipObsidianComments: markdownDoc })
    }
    const refs = scanInlineImages(resolvedContent, { skipObsidianComments: markdownDoc })
    if (refs.length === 0) return { content: resolvedContent, images: [] }
    const map = new Map<string, string>()
    const images: IngestInlineImage[] = []
    try {
      for (const ref of refs) {
        if (map.has(ref.url)) continue
        const match = /^data:image\/(png|jpeg|jpg|gif|webp);base64,(.+)$/iu.exec(ref.url)
        if (match === null) continue
        const extRaw = (match[1] ?? '').toLowerCase()
        const ext = extRaw === 'jpeg' ? 'jpg' : extRaw
        const base64 = match[2] ?? ''
        if (base64.length > MAX_INLINE_IMAGE_BYTES * 1.4) continue
        let bytes: Uint8Array
        try {
          bytes = new Uint8Array(Buffer.from(base64, 'base64'))
        } catch {
          continue
        }
        if (bytes.byteLength === 0 || bytes.byteLength > MAX_INLINE_IMAGE_BYTES) continue
        let resolvedExt = ''
        try {
          resolvedExt = assertSafeUpload(`inline.${ext}`, bytes).ext
        } catch {
          continue
        }
        const inlineDimensions = imageDimensionsOf(bytes)
        const written = await this.store.writeBlob(bytes, resolvedExt)
        const assetId = this.store.newId()
        const now = this.now()
        const directChild = this.directMultimodalActive(doc.kb_id)
        const inlineMeta: Record<string, unknown> = { inline: true, alt: ref.alt }
        if (directChild) {
          inlineMeta['vision'] = visionMetaOf({
            description: '',
            source: 'vision',
            status: 'untranscribed',
            updatedAt: now
          })
          inlineMeta['directMultimodal'] = true
          inlineMeta['embedMode'] = 'combined_multimodal'
        }
        const row: KbDocumentRow = {
          id: assetId,
          kb_id: doc.kb_id,
          title: ref.alt.trim() || `${doc.title} image`,
          file_name: `inline.${resolvedExt}`,
          source_path: '',
          folder_path: doc.folder_path,
          content_sha256: written.sha256,
          storage_id: written.storageId,
          kind: 'image',
          parent_doc_id: doc.id,
          anchor_chunk_index: -1,
          mime: mimeForExtension(resolvedExt),
          byte_size: written.byteSize,
          width: inlineDimensions?.width ?? null,
          height: inlineDimensions?.height ?? null,
          status: directChild ? 'completed' : 'pending_transcribe',
          error_message: null,
          chunk_count: 0,
          char_count: 0,
          toc_json: '[]',
          meta_json: JSON.stringify(inlineMeta),
          doc_date: doc.doc_date,
          effective_from: doc.effective_from,
          effective_until: doc.effective_until,
          created_at: now,
          updated_at: now
        }
        try {
          await this.store.upsertDocument(row)
        } catch (error) {
          await this.discardOrphanBlob(written.storageId)
          throw error
        }
        this.updateCachedDoc(doc.kb_id, row)
        map.set(ref.url, assetId)
        images.push({ assetId, storageId: written.storageId })
      }
    } catch (error) {
      for (const image of images) {
        try {
          await this.store.deleteDocumentCascade(image.assetId)
        } catch {
          await this.discardOrphanBlob(image.storageId)
        }
      }
      this.invalidateKb(doc.kb_id)
      throw error
    }
    if (map.size === 0) return { content: resolvedContent, images: [] }
    return {
      content: replaceInlineImages(resolvedContent, (url) => map.get(url), {
        skipObsidianComments: markdownDoc
      }),
      images
    }
  }

  async indexDocument(
    doc: KbDocumentRow,
    options: {
      skipVectorRemove?: boolean
      vectorize?: 'auto' | 'inline' | 'none'
      alreadyVectorized?: boolean
      signal?: AbortSignal
      bytes?: Uint8Array | undefined
      preparedParse?: PreparedIndexParse | undefined
      timing?: IngestPhaseClock | undefined
    } = {}
  ): Promise<void> {
    const startedAt = this.now()
    const signal = options.signal
    const timing = options.timing
    throwIfAborted(signal)
    await measureIngestPhase(timing, 'dbWriteMs', () =>
      this.store.updateDocument(doc.id, { status: 'processing', error_message: null })
    )
    const ext = extensionOf(doc.file_name) || (doc.kind === 'pdf' ? 'pdf' : 'md')
    const selectedExtractor = this.extensionRegistry.selectExtractor({
      ext,
      mime: doc.mime,
      ...(doc.source_path === '' ? {} : { sourceUrl: doc.source_path })
    })
    const preparedParse = options.preparedParse
    const matchedPrepared =
      preparedParse !== undefined &&
      preparedParse.fileName === doc.file_name &&
      preparedParse.mime === doc.mime &&
      preparedParse.sourcePath === doc.source_path
        ? preparedParse
        : undefined
    let parsed: ParsedDocument
    let usedPreparedDoc: PreparedIngestDocument | undefined
    try {
      if (matchedPrepared !== undefined) {
        if (!matchedPrepared.ok) throw matchedPrepared.error
        parsed = matchedPrepared.parsed
        usedPreparedDoc = matchedPrepared.document
      } else {
        const rawBytes = options.bytes ?? (await this.store.readBlob(doc.storage_id))
        if (rawBytes === undefined) {
          const failedDoc = await this.store.updateDocument(doc.id, {
            status: 'failed',
            error_message: 'stored blob is missing',
            updated_at: startedAt
          })
          if (failedDoc !== undefined) this.applyDocMetadataToCache(failedDoc)
          else this.invalidateKb(doc.kb_id)
          return
        }
        const ownedBytes = options.bytes === undefined
        if (selectedExtractor === undefined) {
          const job: KbParseJob = {
            fileName: doc.file_name,
            mime: doc.mime,
            ext,
            bytes: rawBytes,
            ocr: false,
            ...(ownedBytes ? { transferBytes: true } : {})
          }
          parsed = await measureIngestPhase(timing, 'parseMs', () => this.parser(job))
        } else {
          const job: KbParseJob = {
            fileName: doc.file_name,
            mime: doc.mime,
            ext,
            bytes: rawBytes,
            ocr: false
          }
          const sourceUrl = doc.source_path === '' ? undefined : doc.source_path
          const raw = await measureIngestPhase(timing, 'parseMs', () =>
            runBoundedExtensionCall(
              (callSignal) =>
                selectedExtractor.extractor.extract(job, {
                  signal: callSignal,
                  ...(sourceUrl === undefined ? {} : { sourceUrl })
                }),
              selectedExtractor.timeoutMs,
              signal,
              new AbortController(),
              `extractor ${selectedExtractor.id}`
            )
          )
          parsed = validateExtractedDocument(raw)
        }
      }
    } catch (error) {
      if (signal?.aborted === true) {
        const restored = await this.store.updateDocument(doc.id, { status: doc.status, error_message: doc.error_message })
        if (restored !== undefined) this.applyDocMetadataToCache(restored)
        else this.invalidateKb(doc.kb_id)
        throw abortError()
      }
      const message = friendlyErrorMessage(error)
      const failed = await this.store.updateDocument(doc.id, {
        status: 'failed',
        error_message: clipText(message, 300)
      })
      if (failed !== undefined) this.applyDocMetadataToCache(failed)
      else this.invalidateKb(doc.kb_id)
      return
    }
    if (signal?.aborted === true) {
      const restored = await this.store.updateDocument(doc.id, { status: doc.status, error_message: doc.error_message })
      if (restored !== undefined) this.applyDocMetadataToCache(restored)
      else this.invalidateKb(doc.kb_id)
      throw abortError()
    }
    if (parsed.status === 'pending_transcribe') {
      const pendingMeta: Record<string, unknown> = { ...parseMetaJson(doc.meta_json) }
      if (selectedExtractor !== undefined) pendingMeta['customExtractor'] = selectedExtractor.id
      else delete pendingMeta['customExtractor']
      if (parsed.pageCount !== undefined) pendingMeta['pageCount'] = parsed.pageCount
      else delete pendingMeta['pageCount']
      if (parsed.pdfType !== undefined) pendingMeta['pdfType'] = parsed.pdfType
      else delete pendingMeta['pdfType']
      if (parsed.pagesNeedingOcr !== undefined) pendingMeta['pagesNeedingOcr'] = parsed.pagesNeedingOcr
      else delete pendingMeta['pagesNeedingOcr']
      const pendingDoc = await this.store.updateDocument(doc.id, {
        status: 'pending_transcribe',
        error_message: null,
        kind: parsed.kind === undefined ? doc.kind : parsed.kind,
        mime: typeof parsed.mime === 'string' && parsed.mime !== '' ? parsed.mime : doc.mime,
        chunk_count: 0,
        meta_json: JSON.stringify(pendingMeta)
      })
      if (pendingDoc !== undefined) this.applyDocMetadataToCache(pendingDoc)
      else this.invalidateKb(doc.kb_id)
      if (
        pendingDoc !== undefined &&
        pendingDoc.kind === 'pdf' &&
        this.autoTranscriptionEnabled('pdf') &&
        doc.storage_id !== '' &&
        (parsed.pageCount === undefined || parsed.pageCount <= this.settings.pdfVisionMaxPages)
      ) {
        await this.autoScheduleTranscribe(pendingDoc, 'pdf')
      }
      return
    }
    if (parsed.status === 'failed') {
      const message = friendlyErrorMessage(parsed.errorMessage ?? 'parse failed')
      const failed = await this.store.updateDocument(doc.id, {
        status: 'failed',
        error_message: clipText(message, 300)
      })
      if (failed !== undefined) this.applyDocMetadataToCache(failed)
      else this.invalidateKb(doc.kb_id)
      return
    }
    const normalizeStartedAt = performance.now()
    const parsedContent = usedPreparedDoc?.parsedContent ?? (parsed.content ?? '')
    const markdownDoc = usedPreparedDoc?.markdownDoc ?? isMarkdownDocument(doc)
    const frontmatter = usedPreparedDoc?.frontmatter ?? parseDocumentFrontmatter(parsedContent, markdownDoc)
    const visibleBody =
      usedPreparedDoc?.visibleBody ??
      (markdownDoc ? stripObsidianComments(frontmatter.body) : frontmatter.body)
    const frontmatterMeta = frontmatter.valid ? frontmatter.meta : null
    const parsedDocDate =
      usedPreparedDoc !== undefined
        ? usedPreparedDoc.parsedDocDate
        : typeof parsed.docDate === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(parsed.docDate)
          ? parsed.docDate
          : null
    const resolvedDocDate = doc.doc_date ?? parsedDocDate ?? frontmatterMeta?.date ?? null
    if (usedPreparedDoc === undefined && timing !== undefined) {
      timing.parseMs += performance.now() - normalizeStartedAt
    }
    const vectorizeMode = options.vectorize ?? 'auto'
    const autoVectorEligible = vectorizeMode === 'auto'
      ? await this.shouldAutoVectorizeKb(doc.kb_id, undefined, options.alreadyVectorized)
      : false
    throwIfAborted(signal)
    // Parse succeeded; clear previous derived data first (unless this is a full rebuild
    // that already cleared the whole namespace once).
    // Capture cache identity before DB writes: only that exact warm index may be mutated.
    const cacheAtStart = this.indexCache.get(doc.kb_id)
    const removedChunkIds = await measureIngestPhase(timing, 'dbWriteMs', () =>
      this.clearDocumentDerived(doc, {
        ...(options.skipVectorRemove === true ? { skipVectorRemove: true } : {}),
        referenceText: visibleBody
      })
    )
    const preparedChunks = usedPreparedDoc?.chunks
    const usablePreparedChunks =
      preparedChunks !== undefined &&
      preparedChunks.title === doc.title &&
      preparedChunks.fileName === doc.file_name
        ? preparedChunks
        : undefined
    const sanitized =
      usablePreparedChunks !== undefined
        ? usablePreparedChunks.sanitized
        : await measureIngestPhase(timing, 'chunkMs', async () =>
            redactSecrets((await this.materializeInlineImages(doc, frontmatter.body)).content)
          )
    if (sanitized.redacted) {
      this.info(`parsed document ${doc.id} redacted secrets: ${sanitized.counts.map((entry) => `${entry.type}=${entry.count}`).join(',')}`)
    }
    throwIfAborted(signal)
    const chunked =
      usablePreparedChunks !== undefined && usablePreparedChunks.docDate === resolvedDocDate
        ? usablePreparedChunks.chunked
        : measureIngestPhaseSync(timing, 'chunkMs', () =>
            chunkDocument({
              title: doc.title,
              content: sanitized.text,
              docDate: resolvedDocDate,
              fileName: doc.file_name
            })
          )
    const directInlineEligible =
      vectorizeMode !== 'none' &&
      this.vector !== undefined &&
      this.canEmbedTextForKb(doc.kb_id) &&
      this.directMultimodalActive(doc.kb_id) &&
      (await measureIngestPhase(timing, 'dbWriteMs', () => this.docHasDirectInlineChildren(doc.id)))

    const priorMeta = parseMetaJson(doc.meta_json)
    const baseMeta: Record<string, unknown> = { ...priorMeta }
    const explicitTags = explicitTagsOf(priorMeta, doc.meta_json)
    const mergedTags = mergeTags(explicitTags, frontmatterMeta?.tags ?? [])
    if (mergedTags.length > 0) baseMeta['tags'] = mergedTags
    else delete baseMeta['tags']
    if (explicitTags.length > 0) baseMeta['explicitTags'] = explicitTags
    else delete baseMeta['explicitTags']
    if (frontmatter.valid) baseMeta['obsidianFrontmatter'] = frontmatterMeta ?? {}
    else delete baseMeta['obsidianFrontmatter']
    if (selectedExtractor !== undefined) baseMeta['customExtractor'] = selectedExtractor.id
    else delete baseMeta['customExtractor']
    if (parsed.pageCount !== undefined) baseMeta['pageCount'] = parsed.pageCount
    else delete baseMeta['pageCount']
    if (parsed.pdfType !== undefined) baseMeta['pdfType'] = parsed.pdfType
    else delete baseMeta['pdfType']
    if (parsed.pagesNeedingOcr !== undefined) baseMeta['pagesNeedingOcr'] = parsed.pagesNeedingOcr
    else delete baseMeta['pagesNeedingOcr']

    const committed = await txCommitDocumentChunks(this.docTx, {
      doc,
      oldChunks: [],
      existingIdsOverride: [],
      removedChunkIdsOverride: removedChunkIds,
      cacheAtStart,
      chunks: chunked.chunks,
      toc: chunked.toc,
      charCount: chunked.charCount,
      metaBase: baseMeta,
      redactionCounts: sanitized.redacted ? sanitized.counts : [],
      skipMetaSizeCheck: true,
      rowPatch: {
        kind: parsed.kind === undefined ? doc.kind : parsed.kind,
        mime: typeof parsed.mime === 'string' && parsed.mime !== '' ? parsed.mime : doc.mime,
        ...(doc.doc_date === null && resolvedDocDate !== null ? { doc_date: resolvedDocDate } : {})
      },
      vectorPolicy: vectorizeMode,
      autoVectorEligibleOverride: autoVectorEligible,
      alreadyClearedOldVectors: true,
      directInlineEligible,
      cancelMultimodal: false,
      scheduleEnrichment: true,
      ...(signal === undefined ? {} : { signal }),
      ...(timing === undefined ? {} : { timing }),
      afterChunksReplaced: async (chunkRows, nextMeta) => {
        const assetIds = await measureIngestPhase(timing, 'dbWriteMs', () =>
          txCollectAssetIds(this.docTx, doc, chunkRows, undefined, markdownDoc)
        )
        await measureIngestPhase(timing, 'dbWriteMs', () =>
          txAttachAssetAnchors(this.docTx, doc, assetIds, chunkRows, markdownDoc)
        )
        if (assetIds.length > 0) nextMeta['assets'] = assetIds
        else delete nextMeta['assets']
      }
    })
    if (committed !== undefined) {
      await this.queuePendingChildImages(doc.id)
    }
  }

  /** Reset documents left in `processing` by a previous process to a retryable state. */
  async recoverStuckProcessing(): Promise<number> {
    const rows = await this.store.listDocumentsByStatus('processing')
    let recovered = 0
    for (const row of rows) {
      const status: KbDocStatus = row.kind === 'image' || row.kind === 'audio' ? 'pending_transcribe' : 'pending'
      await this.store.updateDocument(row.id, { status, error_message: null })
      this.invalidateKb(row.kb_id)
      recovered += 1
    }
    if (recovered > 0) this.info(`recovered ${recovered} interrupted kb document(s)`)
    if (!this.disposed && this.vector !== undefined) {
      const completed = await this.store.listDocumentsByStatus('completed')
      for (const row of completed) {
        if (isInlineImageAsset(row)) continue
        if (parseMetaJson(row.meta_json)['vectorPending'] !== true) continue
        if (!this.canEmbedTextForKb(row.kb_id)) continue
        this.scheduleVectorSync(row.kb_id, row.id, [], true)
      }
    }
    if (!this.disposed) {
      await this.ensureSettingsLoaded()
      await this.recoverPendingMultimodalEmbeddings()
    }
    return recovered
  }

}


function fileNameFromContentType(contentType: string): string {
  const map: Readonly<Record<string, string>> = {
    'text/html': 'page.html',
    'text/plain': 'page.txt',
    'text/markdown': 'page.md',
    'application/json': 'page.json',
    'application/pdf': 'page.pdf',
    'image/png': 'image.png',
    'image/jpeg': 'image.jpg',
    'image/gif': 'image.gif',
    'image/webp': 'image.webp',
    'audio/mpeg': 'audio.mp3',
    'audio/mp3': 'audio.mp3',
    'audio/wav': 'audio.wav',
    'audio/x-wav': 'audio.wav',
    'audio/wave': 'audio.wav',
    'audio/ogg': 'audio.ogg',
    'audio/opus': 'audio.opus',
    'audio/mp4': 'audio.m4a',
    'audio/m4a': 'audio.m4a',
    'audio/x-m4a': 'audio.m4a',
    'audio/aac': 'audio.aac',
    'audio/flac': 'audio.flac',
    'audio/x-flac': 'audio.flac',
    'audio/webm': 'audio.webm'
  }
  return map[contentType] ?? 'page.md'
}

