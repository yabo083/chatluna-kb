/**
 * KbService — unique public Facade composing the 5 domain layers:
 *   runtime/ -> index/ -> document/ -> search/ & media/
 *
 * Pure composition, lifecycle, and stable public API delegation.
 */

import type {
  KbDocReadResult,
  KbDocumentFileResponse,
  KbDocumentFileResult,
  KbDocumentViewsPage,
  KbLinksResult,
  KbReadOptions,
  KbTocResult
} from './document/helpers.ts'
import {
  appendDoc as docAppendDoc,
  applyContentUpdate as docApplyContentUpdate,
  deleteDoc as docDeleteDoc,
  reparseDoc as docReparseDoc,
  updateDoc as docUpdateDoc,
  updateDocContent as docUpdateDocContent,
  updateMeta as docUpdateMeta,
  upsertBySourceKey as docUpsertBySourceKey,
  type KbDocumentMutationPorts
} from './document/mutations.ts'
import {
  backlinks as docBacklinks,
  exportObsidian as docExportObsidian,
  getAssetResponse as docGetAssetResponse,
  getDocBrief as docGetDocBrief,
  getDocDetail as docGetDocDetail,
  getDocumentFileResponse as docGetDocumentFileResponse,
  getEditableDocument as docGetEditableDocument,
  links as docLinks,
  listAllStatuses as docListAllStatuses,
  listAssets as docListAssets,
  listCalendarItems as docListCalendarItems,
  listDocumentViews as docListDocumentViews,
  listDocumentViewsPage as docListDocumentViewsPage,
  listFolders as docListFolders,
  readDoc as docReadDoc,
  toc as docToc
} from './document/read.ts'
import type { KbDocumentWriteContext } from './document/write-tx.ts'
import { KbIndexCoordinator } from './index/coordinator.ts'
import type { KbRebuildVectorFailure, RebuildHooks } from './index/types.ts'
import { buildVectorPayload, vectorItemId, vectorNamespace } from './index/vector-sync.ts'
import { detectVectorExact, isWithinValidity } from './infra/meta.ts'
import { MAX_VISION_IMAGE_BYTES, MAX_VISION_PDF_BYTES } from './infra/multimodal.ts'
import type { ScopeRule } from './infra/policy/scope.ts'
import { KbEnrichmentManager } from './media/enrichment.ts'
import { KbIngestPipeline } from './media/ingest-pipeline.ts'
import { KbMultimodalDirectManager } from './media/multimodal-direct.ts'
import { parseJob } from './media/parsers/worker.ts'
import type { TranscribeQueueJob } from './media/transcribe-queue.ts'
import { KbTranscribeManager } from './media/transcribe.ts'
import {
  assetUrl as runtimeAssetUrl,
  canReadKb as runtimeCanReadKb,
  createKb as runtimeCreateKb,
  deleteKb as runtimeDeleteKb,
  docListView as runtimeDocListView,
  getRulesView as runtimeGetRulesView,
  indexState as runtimeIndexState,
  kbAccessRef as runtimeKbAccessRef,
  kbMeta as runtimeKbMeta,
  listKbCatalog as runtimeListKbCatalog,
  refreshKbMeta as runtimeRefreshKbMeta,
  refreshRules as runtimeRefreshRules,
  setRules as runtimeSetRules,
  updateKb as runtimeUpdateKb
} from './runtime/catalog.ts'
import {
  getEmbedCapabilities as runtimeGetEmbedCapabilities,
  getEmbedMultimodal as runtimeGetEmbedMultimodal,
  syncFrameworkEmbed as runtimeSyncFrameworkEmbed,
  testEg2Endpoint as runtimeTestEg2Endpoint
} from './runtime/eg2-smoke.ts'
import type { Eg2EmbedRouter } from './runtime/embed-router.ts'
import type { KbJobKind, KbJobManager, KbJobStatus, KbJobView } from './runtime/job-manager.ts'
import { KbRuntime } from './runtime/kb-runtime.ts'
import {
  getEngineView as runtimeGetEngineView,
  getKbStats as runtimeGetKbStats,
  getMetrics as runtimeGetMetrics,
  getMetricsAsync as runtimeGetMetricsAsync,
  getOverview as runtimeGetOverview,
  type KbMetricsSources
} from './runtime/observability.ts'
import { isIndexThresholdMet } from './runtime/settings-helpers.ts'
import {
  ensureSettingsLoaded as runtimeEnsureSettingsLoaded,
  getSettings as runtimeGetSettings,
  persistVectorPayloadV2Kbs as runtimePersistVectorPayloadV2Kbs,
  refreshSettings as runtimeRefreshSettings,
  updateSettings as runtimeUpdateSettings
} from './runtime/settings.ts'
import type { KbStore } from './runtime/store.ts'
import type {
  EmbedFunction,
  KbConfigEntry,
  KbDocBriefScope,
  KbFrameworkEmbedController,
  KbFrameworkEmbedSyncInput,
  KbFrameworkEmbedSyncOutcome,
  KbLogger,
  KbRuntimeOptions,
  ParserFunction
} from './runtime/types.ts'
import { chunkIdFromVectorId, clampSearchK } from './search/diagnostics.ts'
import { KbSearchEngine } from './search/engine.ts'
import { createReranker, normalizeRerankConfig, type CallRerank, type Reranker } from './search/rerank.ts'
import type {
  KbMultiSearchInput,
  KbProbeOptions,
  KbRerankCandidate,
  KbSearchInput,
  KbServiceRerankConfig
} from './search/types.ts'
import {
  BLOB_DIR_NAME,
  type KbAssetResponse,
  type KbAssetRowView,
  type KbBacklinksResult,
  type KbBm25CacheEntryStats,
  type KbBm25CacheStats,
  type KbCalendarItem,
  type KbDocBrief,
  type KbDocDetailView,
  type KbDocKind,
  type KbDocStatus,
  type KbDocumentDeleteResult,
  type KbDocumentEditInput,
  type KbDocumentListView,
  type KbDocumentRow,
  type KbEditableDocument,
  type KbEg2StatusView,
  type KbEg2TestResultView,
  type KbEmbedCapabilities,
  type KbEmbedMultimodalFunction,
  type KbEngineView,
  type KbEnricher,
  type KbExtractor,
  type KbFoldersResponse,
  type KbFrameworkEmbedSyncView,
  type KbIndexState,
  type KbIngestAudioDocInput,
  type KbIngestFileInput,
  type KbIngestImageDocInput,
  type KbIngestImageInput,
  type KbIngestResult,
  type KbIngestTextInput,
  type KbIngestUrlInput,
  type KbJobStarted,
  type KbKbStats,
  type KbListenFunction,
  type KbMetricsView,
  type KbMultiSearchResult,
  type KbObsidianExportResponse,
  type KbOverviewView,
  type KbParseJob,
  type KbProbeMultiResult,
  type KbProbeResult,
  type KbSearchResult,
  type KbSettings,
  type KbSettingsView,
  type KbUpsertSourceInput,
  type KbUpsertSourceResult,
  type KbVectorStore,
  type KbVisionFunction,
  type KbZipBatchResult,
  type ParsedDocument
} from './types.ts'

export {
  BLOB_DIR_NAME,
  buildVectorPayload,
  chunkIdFromVectorId,
  clampSearchK,
  detectVectorExact,
  isIndexThresholdMet,
  isWithinValidity,
  MAX_VISION_IMAGE_BYTES,
  MAX_VISION_PDF_BYTES,
  vectorItemId,
  vectorNamespace
}
export {
  DEFAULT_EMBEDDING_DIM,
  EG2_DEFAULT_MODEL_ADDRESS,
  EG2_FRAMEWORK_MODEL_ADDRESS,
  EG2_FRAMEWORK_MODEL_ID,
  EG2_FRAMEWORK_PROVIDER_ID,
  EG2_FRAMEWORK_ROUTE_ID,
  KB_TOOL_PREFIX_DEFAULT,
  MAX_CACHED_KB_INDEXES,
  MAX_CACHED_TOTAL_CHUNKS,
  MAX_CROSS_KB_SEARCH,
  MAX_FILE_NAME_CHARS,
  MAX_INGEST_TEXT_BYTES,
  MAX_INGEST_TEXT_CHARS,
  MAX_META_BYTES,
  MAX_SOURCE_PATH_CHARS,
  MAX_TITLE_CHARS,
  MAX_URL_LENGTH,
  SEARCH_K_MAX,
  SEARCH_K_MIN
} from './infra/constants.ts'
export type {
  EmbedFunction,
  KbBm25CacheEntryStats,
  KbBm25CacheStats,
  KbConfigEntry,
  KbDocBriefScope,
  KbDocReadResult,
  KbDocumentFileResponse,
  KbDocumentFileResult,
  KbDocumentViewsPage,
  KbFrameworkEmbedController,
  KbFrameworkEmbedSyncInput,
  KbFrameworkEmbedSyncOutcome,
  KbLinksResult,
  KbLogger,
  KbMultiSearchInput,
  KbProbeOptions,
  KbReadOptions,
  KbRebuildVectorFailure,
  KbSearchInput,
  KbServiceRerankConfig,
  KbTocResult,
  ParserFunction
}

export interface KbServiceOptions extends Omit<KbRuntimeOptions, 'parser'> {
  parser?: ParserFunction | undefined
  callRerank?: CallRerank | undefined
  rerank?: unknown
  transcribeTimeoutMs?: ((job: TranscribeQueueJob) => number) | undefined
}

export class KbService {
  readonly rt: KbRuntime
  readonly index: KbIndexCoordinator
  readonly docTx: KbDocumentWriteContext
  readonly searchEngine: KbSearchEngine
  readonly ingest: KbIngestPipeline
  readonly multimodal: KbMultimodalDirectManager
  readonly transcribeManager: KbTranscribeManager
  readonly store: KbStore
  readonly kbs: readonly KbConfigEntry[]
  readonly defaultKbId: string
  readonly embeddingModel: string
  readonly embeddingDim: number
  readonly toolPrefix: string
  readonly exactConfigured: boolean
  readonly concurrency: number
  readonly vector: KbVectorStore | undefined
  readonly embedFn: EmbedFunction | undefined
  readonly parser: ParserFunction
  readonly visionFn: KbVisionFunction | undefined
  readonly listenFn: KbListenFunction | undefined
  readonly now: () => number
  readonly logger: KbLogger | undefined
  readonly rerankConfig: KbServiceRerankConfig
  readonly eg2Router: Eg2EmbedRouter
  readonly jobs: KbJobManager

  private readonly reranker: Reranker<KbRerankCandidate>
  private readonly enrichment: KbEnrichmentManager
  private readonly docMutationPorts: KbDocumentMutationPorts
  private readonly removeRecoveryListener: (() => void) | undefined
  private disposePromise: Promise<void> | undefined

  constructor(options: KbServiceOptions) {
    const parser: ParserFunction = options.parser ?? ((job: KbParseJob): Promise<ParsedDocument> => parseJob(job))
    this.rt = new KbRuntime({ ...options, parser })
    this.store = this.rt.store
    this.kbs = this.rt.kbs
    this.defaultKbId = this.rt.defaultKbId
    this.embeddingModel = this.rt.embeddingModel
    this.embeddingDim = this.rt.embeddingDim
    this.toolPrefix = this.rt.toolPrefix
    this.exactConfigured = this.rt.exactConfigured
    this.concurrency = this.rt.concurrency
    this.vector = this.rt.vector
    this.embedFn = this.rt.embedFn
    this.parser = this.rt.parser
    this.visionFn = this.rt.visionFn
    this.listenFn = this.rt.listenFn
    this.now = this.rt.now
    this.logger = this.rt.logger
    this.eg2Router = this.rt.eg2Router
    this.jobs = this.rt.jobs

    this.rerankConfig = normalizeRerankConfig(options.rerank ?? { enabled: false })
    this.reranker = createReranker<KbRerankCandidate>({
      callRerank: options.callRerank,
      config: this.rerankConfig,
      logger: this.logger ?? null,
      now: this.now
    })

    this.index = new KbIndexCoordinator(this.rt)
    this.docTx = {
      rt: this.rt,
      index: this.index,
      hooks: {
        cancelTranscribeDoc: (kbId, docId) => this.transcribeManager.queue.cancelDoc(kbId, docId),
        cancelMultimodalForDoc: (docId) => this.multimodal.cancelForDoc(docId),
        cancelEnrichmentsForDoc: (docId) => this.enrichment.cancelForDoc(docId),
        scheduleEnrichment: (doc) => this.enrichment.schedule(doc),
        scheduleInlineDirect: (kbId, docId) => this.multimodal.scheduleInlineDirect(kbId, docId),
        docHasDirectInlineChildren: (docId) => this.multimodal.docHasDirectInlineChildren(docId),
        clearParentDirectPendingIfSatisfied: (kbId, child) =>
          this.multimodal.clearParentDirectPendingIfSatisfied(kbId, child),
        invalidatePendingMultimodalScan: () => this.multimodal.invalidatePendingScan()
      }
    }

    this.searchEngine = new KbSearchEngine(this.rt, this.index, this.reranker, this.rerankConfig)
    this.multimodal = new KbMultimodalDirectManager(this.docTx)
    this.enrichment = new KbEnrichmentManager(
      this.docTx,
      (doc, input) => docApplyContentUpdate(this.docTx, this.docMutationPorts, doc, input)
    )
    this.transcribeManager = new KbTranscribeManager(this.docTx, {
      transcribeTimeoutOverride: options.transcribeTimeoutMs,
      autoTranscriptionEnabled: (kind) => this.ingest.autoTranscriptionEnabled(kind),
      queuePendingChildImages: (parentDocId) => this.ingest.queuePendingChildImages(parentDocId)
    })
    this.ingest = new KbIngestPipeline(
      this.docTx,
      this.enrichment,
      this.multimodal,
      this.transcribeManager,
      (doc, save, timing) => docApplyContentUpdate(this.docTx, this.docMutationPorts, doc, save, timing)
    )
    this.docMutationPorts = {
      materializeInlineImages: (doc, body) => this.ingest.materializeInlineImages(doc, body),
      prepareIngestImages: (kbId, images) => this.ingest.prepareIngestImages(kbId, images),
      persistPreparedImages: (kbId, parentDocId, folderPath, images, dates, createdAssets) =>
        this.ingest.persistPreparedImages(kbId, parentDocId, folderPath, images, dates, createdAssets),
      queuePendingChildImages: (parentDocId) => this.ingest.queuePendingChildImages(parentDocId),
      queuePendingImageIfNeeded: (doc, force) => this.ingest.queuePendingImageIfNeeded(doc, force),
      queuePendingAudioIfNeeded: (doc, force) => this.ingest.queuePendingAudioIfNeeded(doc, force),
      reparseDocument: (doc, opts) => this.ingest.indexDocument(doc, opts),
      ingestText: (input, opts) => this.ingest.ingestText(input, opts)
    }

    this.index.bm25.setOnDocMutated(() => this.multimodal.invalidatePendingScan())
    this.rt.hooks.onFulltextSeededLoaded = (ids) => this.index.fulltext.replaceSeededKbs(ids)
    this.rt.hooks.onKbCreated = (id) => this.index.onKbCreated(id)
    this.rt.hooks.cancelAllBackfills = () => this.index.cancelAllBackfills()
    this.rt.hooks.scheduleSettingsBackfill = () => this.index.scheduleSettingsBackfill()
    this.rt.hooks.schedulePendingMultimodalRecovery = () => this.multimodal.schedulePendingRecovery()
    this.rt.hooks.cancelEnrichmentsForKb = (kbId) => this.enrichment.cancelForKb(kbId)
    this.rt.hooks.cleanupDeletedKb = (kbId) => this.cleanupDeletedKb(kbId)

    this.index.externalRebuildHooks.reparseDocument = (doc, opts) => this.ingest.indexDocument(doc, opts)
    this.index.externalRebuildHooks.docHasDirectInlineChildren = (docId) =>
      this.multimodal.docHasDirectInlineChildren(docId)
    this.index.externalRebuildHooks.scheduleInlineDirect = (kbId, docId) =>
      this.multimodal.scheduleInlineDirect(kbId, docId)
    this.index.externalRebuildHooks.maybeScheduleMultimodalRecoveryNow = () =>
      this.multimodal.maybeScheduleRecoveryNow()
    this.index.externalRebuildHooks.buildStandaloneDirectItems = (doc, chunks) =>
      this.multimodal.buildStandaloneDirectItems(doc, chunks)
    this.index.externalRebuildHooks.writeDocMetaNow = (kbId, docId, mutate) =>
      this.multimodal.writeDocMetaNow(kbId, docId, mutate)

    this.removeRecoveryListener = this.eg2Router.onNodeBRecovered(() => {
      this.multimodal.schedulePendingRecovery()
    })
  }

  // ---- Runtime / Settings / Catalog / Observability -----------------------

  get exact(): boolean | null { return this.rt.exact }
  set exact(value: boolean | null) { this.rt.exact = value }
  get exactSource(): 'backend' | 'unknown' { return this.rt.exactSource }
  get isDisposed(): boolean { return this.rt.isDisposed }
  get settings(): KbSettings { return this.rt.settings }

  getBm25CacheStats(): KbBm25CacheStats { return this.index.getBm25CacheStats() }
  getEg2Router(): Eg2EmbedRouter { return this.eg2Router }
  getEmbedCapabilities(): KbEmbedCapabilities { return runtimeGetEmbedCapabilities(this.rt) }
  getEmbedMultimodal(): KbEmbedMultimodalFunction | undefined { return runtimeGetEmbedMultimodal(this.rt) }
  refreshKbMeta(): Promise<void> { return runtimeRefreshKbMeta(this.rt) }
  refreshRules(): Promise<void> { return runtimeRefreshRules(this.rt) }
  getRules(): readonly ScopeRule[] { return this.rt.runtimeRules }
  getRulesSource(): 'db' | 'config' { return this.rt.rulesSource }
  getRulesView(): Promise<{ rules: readonly ScopeRule[]; source: 'db' | 'config'; kbs: readonly { id: string; name: string; description?: string }[] }> { return runtimeGetRulesView(this.rt) }
  setRules(input: unknown): Promise<{ rules: readonly ScopeRule[]; source: 'db'; kbs: readonly { id: string; name: string; description?: string }[] }> { return runtimeSetRules(this.rt, input) }
  refreshSettings(): Promise<void> { return runtimeRefreshSettings(this.rt) }
  getSettings(): Promise<KbSettingsView> { return runtimeGetSettings(this.rt) }
  updateSettings(input: unknown): Promise<KbSettingsView> { return runtimeUpdateSettings(this.rt, input) }
  testEg2Endpoint(input?: unknown): Promise<KbEg2TestResultView> { return runtimeTestEg2Endpoint(this.rt, input) }
  syncFrameworkEmbed(input?: unknown): Promise<KbFrameworkEmbedSyncView> { return runtimeSyncFrameworkEmbed(this.rt, input) }
  listKbCatalog(): { id: string; name: string; description?: string }[] { return runtimeListKbCatalog(this.rt) }
  kbAccessRef(kbId: string): { id: string; name: string } | undefined { return runtimeKbAccessRef(this.rt, kbId) }
  assetUrl(kbId: string, assetId: string): string { return runtimeAssetUrl(kbId, assetId) }
  docListView(doc: KbDocumentRow): KbDocumentListView { return runtimeDocListView(doc) }
  indexState(kbId: string): Promise<KbIndexState> { return runtimeIndexState(this.rt, kbId) }
  getKbStats(kbId: string): Promise<KbKbStats> { return runtimeGetKbStats(this.rt, kbId) }
  getOverview(activeKbId?: string, scope?: KbDocBriefScope): Promise<KbOverviewView> { return runtimeGetOverview(this.rt, activeKbId, scope) }
  getEngineView(): KbEngineView { return runtimeGetEngineView(this.rt, this.rerankConfig) }
  getMetrics(): KbMetricsView { return runtimeGetMetrics(this.rt, this.metricsSources()) }
  getMetricsAsync(): Promise<KbMetricsView> { return runtimeGetMetricsAsync(this.rt, this.metricsSources()) }

  createKb(input: { name: string; description?: string | undefined; embeddingModel?: string | undefined; embeddingDim?: number | undefined }): Promise<KbConfigEntry> {
    return runtimeCreateKb(this.rt, input)
  }

  updateKb(kbId: string, input: { name?: string | undefined; description?: string | undefined; embeddingModel?: string | undefined; embeddingDim?: number | undefined }): Promise<KbConfigEntry> {
    return runtimeUpdateKb(this.rt, kbId, input)
  }

  deleteKb(kbId: string): Promise<{ deleted: boolean }> {
    return runtimeDeleteKb(this.rt, kbId)
  }

  private async cleanupDeletedKb(kbId: string): Promise<void> {
    this.rt.vectorizedKbs.delete(kbId)
    if (this.rt.vectorPayloadV2Kbs.delete(kbId)) await runtimePersistVectorPayloadV2Kbs(this.rt)
    this.searchEngine.onKbDeleted(kbId)
    this.transcribeManager.queue.cancelKb(kbId)
    this.multimodal.cancelForKb(kbId)
    await this.index.onKbDeleted(kbId)
  }

  private metricsSources(): KbMetricsSources {
    return {
      getBm25CacheStats: () => this.index.getBm25CacheStats(),
      getVectorSyncStats: () => this.index.getVectorSyncStats(),
      getTranscribeStats: () => ({ activeCount: this.transcribeManager.activeCount, pendingCount: this.transcribeManager.pendingCount }),
      getMultimodalDirectStats: () => ({ activeCount: this.multimodal.activeSlotCount(), pendingCount: this.multimodal.queue.pendingCount }),
      getEnrichStats: () => ({ activeCount: this.enrichment.activeCount, pendingCount: this.enrichment.pendingCount }),
      getRerankerMetrics: () => (this.rerankConfig.enabled ? this.reranker.snapshot() : { enabled: false })
    }
  }

  // ---- EG2 Multimodal Status & Recovery -----------------------------------

  async getEg2Status(options: { forceProbe?: boolean | undefined } = {}): Promise<KbEg2StatusView> {
    await runtimeEnsureSettingsLoaded(this.rt)
    const status = await this.eg2Router.refreshStatus(options.forceProbe === true)
    return this.multimodal.eg2StatusView(status)
  }

  async probeEg2(): Promise<KbEg2StatusView> {
    await runtimeEnsureSettingsLoaded(this.rt)
    const status = await this.eg2Router.probeAll()
    if (status.nodeB.online === true && this.rt.settings.vectorEngineMode === 'eg2') {
      this.multimodal.schedulePendingRecovery()
    }
    return this.multimodal.eg2StatusView(status)
  }

  getMultimodalQueueState(): {
    queued: number
    running: boolean
    active: number
    recovering: boolean
    recoverQueued: boolean
    generations: number
    recoveringDocs: number
  } {
    return this.multimodal.getQueueState()
  }
  schedulePendingMultimodalRecovery(): void { this.multimodal.schedulePendingRecovery() }
  waitForMultimodalPending(): Promise<void> { return this.multimodal.waitForPending() }
  recoverPendingMultimodalEmbeddings(): Promise<void> { return this.multimodal.recoverPendingEmbeddings() }

  // ---- Ingestion & Media Pipeline -----------------------------------------

  ingestImage(input: KbIngestImageDocInput): Promise<KbIngestResult> { return this.ingest.ingestImage(input) }
  ingestAudio(input: KbIngestAudioDocInput): Promise<KbIngestResult> { return this.ingest.ingestAudio(input) }
  ingestText(input: KbIngestTextInput, options?: { bypassDuplicate?: boolean }): Promise<KbIngestResult> { return this.ingest.ingestText(input, options) }
  ingestFile(input: KbIngestFileInput, uploadOptions?: { sourceUrl?: string | undefined; sourceMime?: string | undefined; sourcePath?: string | undefined; fromZip?: boolean | undefined }): Promise<KbIngestResult> { return this.ingest.ingestFile(input, uploadOptions) }
  ingestZip(input: { kbId: string; fileName: string; bytes: Uint8Array; folderPath?: string | undefined; tags?: readonly string[] | undefined; onDuplicate?: 'skip' | 'update' | undefined }): Promise<KbZipBatchResult> { return this.ingest.ingestZip(input) }
  ingestFilePath(input: Omit<KbIngestFileInput, 'bytes'> & { filePath: string; root: string }): Promise<KbIngestResult> { return this.ingest.ingestFilePath(input) }
  ingestUrl(input: KbIngestUrlInput): Promise<KbIngestResult> { return this.ingest.ingestUrl(input) }
  recoverStuckProcessing(): Promise<number> { return this.ingest.recoverStuckProcessing() }

  // ---- Document Mutations & Read / Export ---------------------------------

  getEditableDocument(docId: string): Promise<KbEditableDocument | undefined> { return docGetEditableDocument(this.rt, docId) }
  updateDocContent(input: KbDocumentEditInput): Promise<KbDocumentRow | undefined> { return docUpdateDocContent(this.docTx, this.docMutationPorts, input) }
  updateDoc(input: { docId: string; title?: string | undefined; content?: string | undefined; images?: readonly KbIngestImageInput[] | undefined }): Promise<KbDocumentRow | undefined> { return docUpdateDoc(this.docTx, this.docMutationPorts, input) }
  appendDoc(input: { docId: string; content?: string | undefined; section?: string | undefined; images?: readonly KbIngestImageInput[] | undefined }): Promise<KbDocumentRow | undefined> { return docAppendDoc(this.docTx, this.docMutationPorts, input) }
  updateMeta(input: { docId: string; title?: string | undefined; folderPath?: string | undefined; tags?: readonly string[] | undefined; docDate?: string | null | undefined; effectiveFrom?: string | null | undefined; effectiveUntil?: string | null | undefined; description?: string | undefined; ocrText?: string | undefined; transcript?: string | undefined; summary?: string | undefined }): Promise<KbDocumentRow | undefined> { return docUpdateMeta(this.docTx, this.docMutationPorts, input) }
  reparseDoc(docId: string): Promise<KbDocumentRow | undefined> { return docReparseDoc(this.docTx, this.docMutationPorts, docId) }
  upsertBySourceKey(input: KbUpsertSourceInput): Promise<KbUpsertSourceResult> { return docUpsertBySourceKey(this.docTx, this.docMutationPorts, input) }
  deleteDoc(docId: string): Promise<KbDocumentDeleteResult> { return docDeleteDoc(this.docTx, docId) }

  listDocumentViewsPage(kbId: string, options?: { status?: KbDocStatus; keyword?: string; folder?: string; kind?: KbDocKind; tags?: readonly string[] | string; limit?: number; offset?: number }): Promise<KbDocumentViewsPage> { return docListDocumentViewsPage(this.rt, kbId, options) }
  listDocumentViews(kbId: string, options?: { status?: KbDocStatus; keyword?: string; folder?: string; kind?: KbDocKind; tags?: readonly string[] | string; limit?: number; offset?: number }): Promise<KbDocumentListView[]> { return docListDocumentViews(this.rt, kbId, options) }
  listAllStatuses(kbId: string): Promise<KbDocumentListView[]> { return docListAllStatuses(this.rt, kbId) }
  listFolders(kbId: string): Promise<KbFoldersResponse> { return docListFolders(this.rt, kbId) }
  toc(docId: string): Promise<KbTocResult | undefined> { return docToc(this.rt, docId) }
  readDoc(docId: string, options?: KbReadOptions): Promise<KbDocReadResult | undefined> { return docReadDoc(this.rt, docId, options) }
  links(docId: string): Promise<KbLinksResult | undefined> { return docLinks(this.rt, this.index, docId) }
  backlinks(kbId: string, target: { docId?: string | undefined; title?: string | undefined }): Promise<KbBacklinksResult> { return docBacklinks(this.rt, this.index, kbId, target) }
  listAssets(kbId: string, docId?: string): Promise<KbAssetRowView[]> { return docListAssets(this.rt, kbId, docId) }
  getDocDetail(docId: string): Promise<KbDocDetailView | undefined> { return docGetDocDetail(this.rt, this.index, docId) }
  getDocBrief(docId: string, scope: KbDocBriefScope | undefined): Promise<KbDocBrief | undefined> { return docGetDocBrief(this.rt, docId, scope) }
  getDocumentFileResponse(kbId: string, docId: string, scope: KbDocBriefScope | undefined, _options?: { download?: boolean | undefined }): Promise<KbDocumentFileResponse> { return docGetDocumentFileResponse(this.rt, kbId, docId, scope) }
  exportObsidian(kbId: string, docId: string, scope: KbDocBriefScope | undefined): Promise<KbObsidianExportResponse> { return docExportObsidian(this.rt, this.index, kbId, docId, scope) }
  getAssetResponse(kbId: string, assetId: string, scope: KbDocBriefScope | undefined): Promise<KbAssetResponse> { return docGetAssetResponse(this.rt, kbId, assetId, scope) }
  listCalendarItems(input: { month?: string | undefined; date?: string | undefined; start?: string | undefined; end?: string | undefined; kbId?: string | undefined; scope?: KbDocBriefScope | undefined }): Promise<KbCalendarItem[]> { return docListCalendarItems(this.rt, input) }

  // ---- Index Convergence & Search Read Plane ------------------------------

  rebuildIndex(kbId: string, hooks?: RebuildHooks): Promise<{ processed: number }> { return this.index.rebuildIndex(kbId, hooks) }
  rebuildVectors(kbId: string, hooks?: RebuildHooks): Promise<{ processed: number; failed: number; chunks: number }> { return this.index.rebuildVectors(kbId, hooks) }
  startRebuildIndexJob(kbId: string): Promise<KbJobStarted> { return this.index.startRebuildIndexJob(kbId) }
  startRebuildVectorsJob(kbId: string): Promise<KbJobStarted> { return this.index.startRebuildVectorsJob(kbId) }
  scheduleIdleWarmup(): void { this.index.scheduleIdleWarmup() }

  probe(kbId: string, query: string, options?: KbProbeOptions): Promise<KbProbeResult> { return this.searchEngine.probe(kbId, query, options) }
  probeMulti(kbIds: readonly string[], query: string, options?: KbProbeOptions): Promise<KbProbeMultiResult> { return this.searchEngine.probeMulti(kbIds, query, options) }
  search(input: KbSearchInput): Promise<KbSearchResult> { return this.searchEngine.search(input) }
  searchMulti(kbIds: readonly string[], input: KbMultiSearchInput): Promise<KbMultiSearchResult> { return this.searchEngine.searchMulti(kbIds, input) }

  // ---- Transcription, Jobs & Extensions -----------------------------------

  transcribe(input: { kbId?: string | undefined; docId?: string | undefined; force?: boolean | undefined }): Promise<{ queued: number; docIds: string[] }> { return this.transcribeManager.transcribe(input) }
  startTranscribeJob(input: { kbId?: string | undefined; docId?: string | undefined; force?: boolean | undefined }): Promise<KbJobStarted> { return this.transcribeManager.startTranscribeJob(input) }
  startPdfVisionReparseJob(docId: string): Promise<KbJobStarted> { return this.transcribeManager.startPdfVisionReparseJob(docId) }
  recoverPendingTranscriptions(): Promise<void> { return this.transcribeManager.recoverPendingTranscriptions() }

  listJobs(filter?: { kbId?: string | null | undefined; kind?: KbJobKind | undefined; status?: KbJobStatus | undefined }): KbJobView[] {
    const jobs = this.jobs.list()
    if (filter === undefined) return jobs
    return jobs.filter((job) => {
      if (filter.kbId !== undefined && filter.kbId !== null && job.kbId !== filter.kbId) return false
      if (filter.kind !== undefined && job.kind !== filter.kind) return false
      if (filter.status !== undefined && job.status !== filter.status) return false
      return true
    })
  }

  getJob(jobId: string): KbJobView | undefined { return this.jobs.get(jobId) }

  async cancelJob(jobId: string): Promise<{ ok: boolean; job: KbJobView } | undefined> {
    const before = this.jobs.get(jobId)
    if (before === undefined) return undefined
    const ok = this.jobs.cancel(jobId)
    return { ok, job: this.jobs.get(jobId) ?? before }
  }

  waitJob(jobId: string): Promise<KbJobView | undefined> {
    if (this.jobs.get(jobId) === undefined) return Promise.resolve(undefined)
    return this.jobs.wait(jobId).then((job) => job, () => undefined)
  }

  registerExtractor(extractor: KbExtractor): () => void { return this.enrichment.registerExtractor(extractor) }
  registerEnricher(enricher: KbEnricher): () => void { return this.enrichment.registerEnricher(enricher) }
  waitForEnrichments(docId?: string): Promise<void> { return this.enrichment.waitForEnrichments(docId) }

  // ---- Lifecycle ----------------------------------------------------------

  dispose(): Promise<void> {
    if (this.disposePromise !== undefined) return this.disposePromise
    this.rt.markDisposed()
    this.removeRecoveryListener?.()
    const multimodalIdle: Promise<void>[] = this.multimodal.dispose()
    this.enrichment.dispose()
    this.searchEngine.dispose()
    this.index.dispose()
    this.eg2Router.dispose()
    this.transcribeManager.dispose()
    this.reranker.dispose()
    const jobsDisposed = this.jobs.dispose()
    const pendingQueues = this.rt.pendingQueuePromises()
    for (const idle of multimodalIdle) pendingQueues.push(idle.then(() => undefined, () => undefined))
    this.rt.clearState()
    this.disposePromise = Promise.all([jobsDisposed, ...pendingQueues]).then(() => undefined, () => undefined)
    return this.disposePromise
  }

  canReadKb(scope: KbDocBriefScope | undefined, kbId: string): boolean { return runtimeCanReadKb(this.rt, scope, kbId) }
  kbMeta(kbId: string): ReturnType<typeof runtimeKbMeta> { return runtimeKbMeta(this.rt, kbId) }
}
