/**
 * Shared contracts for the two-table KB v3 model, retrieval wire shapes, and UI views.
 * Pure types/constants: no runtime dependencies so tests can import this directly.
 */

import type {} from '@cordisjs/plugin-database'
import type { VectorHit, VectorItem, VectorSearchOptions } from '@chatluna/vector'

export interface KbFolderSummary {
  path: string
  directCount: number
  totalCount: number
}

export interface RerankSnapshot {
  state: 'CLOSED' | 'OPEN' | 'HALF_OPEN'
  failures: number
  backoffLevel: number
  inFlight: number
  probeInFlight: boolean
  openedUntil: number
  lastReason: string
}

/** Self-contained JSON value type so `chatluna-kb-v3` does not depend on undeclared `@chatluna/message`. */
export type KbJsonValue =
  | string
  | number
  | boolean
  | null
  | readonly KbJsonValue[]
  | { readonly [key: string]: KbJsonValue | undefined }

export const KB_DOCUMENTS_TABLE = 'kb_documents'
export const KB_CHUNKS_TABLE = 'kb_chunks'
export const KB_META_TABLE = 'kb_meta'
export const KB_RULES_TABLE = 'kb_rules'
export const KB_SETTINGS_TABLE = 'kb_settings'
export const BLOB_DIR_NAME = 'blobs'

/** Legacy lazy-indexing constants kept for compatibility; runtime defaults live in KB_SETTINGS_DEFAULTS. */
export const LAZY_DOC_LIMIT = 50
export const LAZY_CHAR_LIMIT = 200_000

export type KbDocKind = 'text' | 'image' | 'pdf' | 'audio'
export type KbDocStatus = 'pending' | 'processing' | 'completed' | 'failed' | 'pending_transcribe'

export type KbVisionSource = 'agent' | 'vision' | 'manual'
export type KbAudioSource = 'agent' | 'listen' | 'manual'
export type KbTranscribeStatus = 'done' | 'pending' | 'failed' | 'untranscribed'

export interface KbVisionMeta {
  description: string
  ocrText?: string
  tags?: string[]
  source: KbVisionSource
  model?: string
  status: KbTranscribeStatus
  updatedAt: number
  error?: string
}

export interface KbAudioMeta {
  transcript: string
  summary?: string
  tags?: string[]
  durationSec?: number
  source: KbAudioSource
  model?: string
  status: KbTranscribeStatus
  updatedAt: number
  error?: string
}

export interface KbVisionRequest {
  bytes: Uint8Array
  mimeType: string
  fileName: string
  model: string
  prompt: string
  signal?: AbortSignal
}

export interface KbListenRequest {
  bytes: Uint8Array
  mimeType: string
  fileName: string
  model: string
  signal?: AbortSignal
}

export type KbVisionFunction = (req: KbVisionRequest) => Promise<{ text: string; model?: string }>
export type KbListenFunction = (req: KbListenRequest) => Promise<{ text: string; model?: string }>

/** Binary media payload accepted by the EG2 multimodal embedding endpoint. */
export interface KbEmbedMedia {
  bytes: Uint8Array
  mime: string
}

/**
 * One embedding request item. Bare strings are document text; use `role: 'query'`
 * for retrieval queries. At least one of `text`, `image`, or `audio` must be set;
 * `text` + `image` / `text` + `audio` combine into one multimodal item.
 */
export type KbEmbedInput =
  | string
  | {
      text?: string | undefined
      image?: KbEmbedMedia | undefined
      audio?: KbEmbedMedia | undefined
      role?: 'query' | 'document' | undefined
      title?: string | undefined
    }

/** Effective embedding capabilities exposed to callers and job schedulers. */
export interface KbEmbedCapabilities {
  text: boolean
  image: boolean
  audio: boolean
  queryText: boolean
  documentText: boolean
  multimodal: boolean
  nodeBOnline?: boolean | undefined
}

/** Host-overridable multimodal embedding hook. */
export type KbEmbedMultimodalFunction = (inputs: readonly KbEmbedInput[]) => Promise<number[][]>

/** Single source of truth for the vector engine path. */
export type KbVectorEngineMode = 'framework' | 'eg2'

/** EG2 node topology: one full multimodal node or text + multimodal split nodes. */
export type KbEg2Topology = 'single' | 'dual'

/** EG2 ingestion strategy: vectors only, or vectors plus automatic transcription. */
export type KbEg2IngestStrategy = 'vector_first' | 'transcribe_both'

/** Structured EG2 settings persisted individually under `kb_settings` keys. */
export interface KbEg2Settings {
  enabled: boolean
  textUrl: string
  multimodalUrl: string
  apiKey: string
  directMultimodalIndex: boolean
  fallbackTranscribeOnOffline: boolean
  preferLocalForQuery: boolean
}

export interface KbEg2NodeStatusView {
  online: boolean | null
  latencyMs: number | null
  checkedAt: number | null
  cooldownUntil: number | null
}

export interface KbEg2PendingStatsView {
  active: number
  queued: number
  pendingDocs: number
  recoverQueued: boolean
}

export interface KbEg2StatusView {
  nodeA: KbEg2NodeStatusView
  nodeB: KbEg2NodeStatusView
  pending: KbEg2PendingStatsView
  apiKeyConfigured: boolean
}

export interface KbSettingsRow {
  key: string
  value_json: string
  updated_at: number
}

export interface KbSettings {
  vectorAutoEnabled: boolean
  vectorDocsThreshold: number
  vectorCharsThreshold: number
  visionAutoOnUpload: boolean
  pdfVisionEnabled: boolean
  pdfVisionMaxPages: number
  audioListenEnabled: boolean
  audioMaxMb: number
  visionModel: string
  listenModel: string
  vectorEngineMode: KbVectorEngineMode
  eg2Topology: KbEg2Topology
  eg2IngestStrategy: KbEg2IngestStrategy
  eg2Enabled: boolean
  eg2TextUrl: string
  eg2MultimodalUrl: string
  eg2ApiKey: string
  eg2DirectMultimodalIndex: boolean
  eg2FallbackTranscribeOnOffline: boolean
  eg2PreferLocalForQuery: boolean
  eg2MultimodalDistanceThreshold: number
  eg2MultimodalMaxSlots: number
}

export interface KbSettingsView {
  settings: KbSettings
  defaults: KbSettings
}

export const KB_SETTINGS_DEFAULTS: KbSettings = {
  vectorAutoEnabled: true,
  vectorDocsThreshold: LAZY_DOC_LIMIT,
  vectorCharsThreshold: LAZY_CHAR_LIMIT,
  visionAutoOnUpload: true,
  pdfVisionEnabled: true,
  pdfVisionMaxPages: 20,
  audioListenEnabled: true,
  audioMaxMb: 25,
  visionModel: '@vision',
  listenModel: '@listen',
  vectorEngineMode: 'framework',
  eg2Topology: 'single',
  eg2IngestStrategy: 'vector_first',
  eg2Enabled: false,
  eg2TextUrl: 'http://127.0.0.1:18089',
  eg2MultimodalUrl: 'http://10.126.126.2:18099',
  eg2ApiKey: '',
  eg2DirectMultimodalIndex: false,
  eg2FallbackTranscribeOnOffline: true,
  eg2PreferLocalForQuery: true,
  eg2MultimodalDistanceThreshold: 0.35,
  eg2MultimodalMaxSlots: 3
}

export interface KbDocFilter {
  folder?: string
  kind?: KbDocKind
  tags?: readonly string[]
}

export interface KbMetaRow {
  id: string
  name: string
  description: string
  embedding_model: string
  embedding_dim: number
  deleted: boolean
  updated_at: number
}

export interface KbRuleRow {
  id: string
  payload_json: string
  order_index: number
  updated_at: number
}

export interface KbDocumentEditInput {
  docId: string
  title?: string
  content: string
}

export interface KbEditableDocument {
  docId: string
  title: string
  content: string
  editable: boolean
  source: 'blob' | 'chunks'
}

export interface KbDocumentRow {
  id: string
  kb_id: string
  title: string
  file_name: string
  source_path: string
  folder_path: string
  content_sha256: string
  storage_id: string
  kind: KbDocKind
  parent_doc_id: string | null
  anchor_chunk_index: number
  mime: string
  byte_size: number
  width: number | null
  height: number | null
  status: KbDocStatus
  error_message: string | null
  chunk_count: number
  char_count: number
  toc_json: string
  meta_json: string
  doc_date: string | null
  effective_from: string | null
  effective_until: string | null
  created_at: number
  updated_at: number
}

export interface KbChunkRow {
  id: string
  kb_id: string
  doc_id: string
  chunk_index: number
  section_title: string
  heading_path: string
  heading_level: number
  page_no: number | null
  context_prefix: string
  char_count: number
  content: string
}

export interface KbChunkDraft {
  section_title: string
  heading_path: string
  heading_level: number
  page_no: number | null
  context_prefix: string
  char_count: number
  content: string
}

export interface KbTocEntry {
  title: string
  level: number
  heading_path: string
  start_chunk_index: number
  end_chunk_index: number
  char_count: number
}

export interface ParsedDocument {
  status: KbDocStatus
  kind: KbDocKind
  mime: string
  content?: string
  toc?: KbTocEntry[]
  pageCount?: number
  pdfType?: 'TextBased' | 'Scanned' | 'ImageBased' | 'Mixed'
  pagesNeedingOcr?: number[]
  docDate?: string | null
  errorMessage?: string
}

export interface KbParseJob {
  fileName: string
  mime: string
  ext: string
  bytes: Uint8Array
  ocr?: boolean
  transferBytes?: boolean | undefined
}

export interface KbParseErrorBody {
  code: string
  message: string
}

export type KbParseWorkerRequest = {
  type: 'parse'
  id: number
  job: KbParseJob
}

export type KbParseWorkerResponse =
  | { type: 'result'; id: number; ok: true; result: ParsedDocument }
  | { type: 'result'; id: number; ok: false; error: KbParseErrorBody }

export type KbMultimodalMatchSource = 'multimodal_vector' | 'text'
export type KbVectorEmbedMode = 'native_multimodal' | 'combined_multimodal' | 'text'

export type KbVectorPayload = {
  docId: string
  effectiveFrom?: string
  effectiveUntil?: string
  /** Normalized virtual folder path, omitted when empty. */
  folder?: string
  /** All folder prefixes (`a`, `a/b`, `a/b/c`) for O(1) structured `$contains` pushdown. */
  folderAncestors?: string[]
  /** Document kind, always present; used by native vector filtering. */
  kind?: KbDocKind
  /** Document tags, omitted when empty; native vector filtering treats them as AND. */
  tags?: string[]
  matchSource?: KbMultimodalMatchSource
  embedMode?: KbVectorEmbedMode
  docKind?: KbDocKind
  chunkIndex?: number
  audioStartSec?: number
  audioEndSec?: number
  directMultimodal?: boolean
}

export interface KbVectorFilterOperators {
  readonly $eq?: KbJsonValue
  readonly $ne?: KbJsonValue
  readonly $in?: readonly KbJsonValue[]
  readonly $nin?: readonly KbJsonValue[]
  readonly $gt?: number | string
  readonly $gte?: number | string
  readonly $lt?: number | string
  readonly $lte?: number | string
  readonly $exists?: boolean
  readonly $contains?: KbJsonValue
  readonly $containsAny?: readonly KbJsonValue[]
  readonly $containsAll?: readonly KbJsonValue[]
  readonly $not?: KbVectorFieldCondition
}

export type KbVectorFieldCondition = KbJsonValue | readonly KbJsonValue[] | KbVectorFilterOperators

export interface KbVectorFilter {
  readonly $and?: readonly KbVectorFilter[]
  readonly $or?: readonly KbVectorFilter[]
  readonly $not?: KbVectorFilter
  readonly [field: string]: KbVectorFieldCondition | readonly KbVectorFilter[] | KbVectorFilter | undefined
}

export type KbVectorFilterFn = (payload: KbJsonValue | undefined) => boolean

export interface KbVectorSearchOptions {
  topK?: number
  offset?: number
  exact?: boolean
  filter?: KbVectorFilter | KbVectorFilterFn
}

export interface KbVectorStatsOptions {
  live?: boolean
}

export interface KbFulltextNamespaceStats {
  count: number
  exists?: boolean
  docCount?: number
  deleted?: number
  memDocs?: number
  segments?: number
  bytes?: number
  loaded?: boolean
  updatedAt?: number
  termCount?: number
  memoryBytes?: number
}

export interface KbVectorNamespaceStats {
  count: number
  exists?: boolean
  dimension?: number
  bytes?: number
  exact?: boolean
  indexed?: boolean
  loaded?: boolean
  quantization?: string
  mode?: string
  updatedAt?: number
  memoryBytes?: number
  fulltext?: KbFulltextNamespaceStats
}

export interface KbFulltextItem {
  id: string
  fields?: Record<string, string>
  text?: string
  tokens?: Record<string, readonly string[]>
  payload?: KbJsonValue
}

export interface KbFulltextSearchOptions {
  topK?: number
  offset?: number
  boost?: Record<string, number>
  loose?: boolean
  cjkUnigrams?: boolean
  queryTokens?: readonly string[]
  filter?: KbVectorFilter | KbVectorFilterFn
  includePayload?: boolean
  k1?: number
  b?: number
}

export interface KbFulltextHit {
  id: string
  score: number
  payload?: KbJsonValue
}

/**
 * Vector store contract compatible with both legacy `@chatluna/vector` (v1.0)
 * and `@chatluna/vector` v1.2 (`luna-vdb@^1.2.0` hybrid fulltext, structured filter, stats).
 */
export interface KbVectorStore {
  readonly name: string
  readonly supportsNativeFulltext?: boolean | undefined
  readonly supportsNativeStats?: boolean | undefined
  readonly supportsStructuredFilter?: boolean | undefined
  upsert(ns: string, items: readonly VectorItem[]): Promise<void>
  search(
    ns: string,
    embedding: readonly number[],
    options?: KbVectorSearchOptions | VectorSearchOptions
  ): Promise<readonly VectorHit[]>
  remove(ns: string, ids: readonly string[]): Promise<void>
  clear(ns: string): Promise<void>
  count?(ns: string): Promise<number>
  stats?(ns: string, options?: KbVectorStatsOptions): Promise<KbVectorNamespaceStats>
  namespaces?(): Promise<readonly string[]>
  upsertFulltext?(ns: string, items: readonly KbFulltextItem[]): Promise<void>
  searchFulltext?(
    ns: string,
    query: string,
    options?: KbFulltextSearchOptions
  ): Promise<readonly KbFulltextHit[]>
  flush?(ns: string): Promise<boolean>
  compact?(ns: string): Promise<boolean>
  dispose(): Promise<void>
}

export type KbHitMatchSource = 'lexical' | 'vector' | 'hybrid' | 'multimodal_vector'

export type KbMultimodalQueryCode =
  | 'multimodal_query_node_offline'
  | 'multimodal_query_vision_failed'
  | 'multimodal_query_unsupported'

export interface KbMultimodalQueryMeta {
  mode: 'multimodal' | 'text_fallback'
  code?: KbMultimodalQueryCode
  message?: string
}

export interface KbSearchHit {
  chunkId: string
  docId: string
  kbId: string
  title: string
  docKind: KbDocKind
  assetUrl?: string
  assetIds?: string[]
  docDate: string | null
  effectiveFrom: string | null
  effectiveUntil: string | null
  chunkIndex: number
  sectionTitle: string
  headingPath: string
  headingLevel: number
  pageNo: number | null
  snippet: string
  bm25Score: number | null
  bm25Rank: number | null
  bm25MatchedTerms: number | null
  vectorScore: number | null
  vectorRank: number | null
  rrfScore: number
  rerankScore?: number
  degraded: boolean
  matchSource?: KbHitMatchSource
  needsTranscribe?: boolean
}

export type KbSearchDegradeReason = 'embed_unavailable' | 'empty_query' | 'vector_unavailable'

export interface KbSearchTimings {
  indexLoadMs: number
  bm25Ms: number
  embedMs: number
  vectorMs: number
  rerankMs: number
  totalMs: number
}

export interface KbSearchCandidateCounts {
  bm25: number
  vector: number
  fused: number
  returned: number
}

/** Per-search phase timings, candidate pool sizes and rerank degradation diagnostics. */
export interface KbSearchDiagnostics {
  timings: KbSearchTimings
  candidates: KbSearchCandidateCounts
  rerankDegraded?: boolean
  rerankReason?: string
}

export interface KbSearchResult {
  kbId: string
  query: string
  terms: readonly string[]
  mode: 'hybrid' | 'keyword'
  degraded: boolean
  reason?: KbSearchDegradeReason
  hits: readonly KbSearchHit[]
  multimodal?: KbMultimodalQueryMeta
  diagnostics?: KbSearchDiagnostics
}

export interface KbMultiSearchResult extends KbSearchResult {
  searched_kb_ids: string[]
}

export type KbProbeState = 'ready' | 'warming'
export type KbProbeReason = 'empty_query' | 'low_signal_query'

export interface KbProbeResult {
  matched: boolean
  score: number
  terms: readonly string[]
  matchedTerms: number
  hitCount: number
  state: KbProbeState
  reason?: KbProbeReason
}

export interface KbProbeMultiResultItem {
  kbId: string
  state: KbProbeState
  matched: boolean
  score: number
  matchedTerms: number
  hitCount: number
  reason?: KbProbeReason
}

export interface KbProbeMultiBest {
  kbId: string
  score: number
  matchedTerms: number
  hitCount: number
}

export interface KbProbeMultiResult {
  query: string
  terms: readonly string[]
  matched: boolean
  matched_kb_ids: string[]
  best?: KbProbeMultiBest
  results: KbProbeMultiResultItem[]
  warming_kb_ids: string[]
  state: KbProbeState
}

export interface KbIndexState {
  docCount: number
  totalChars: number
  thresholdMet: boolean
  indexed: boolean
  docsLimit: number
  charsLimit: number
  vectorAutoEnabled?: boolean
  vectorEligible?: boolean
}

export interface KbKbStats extends KbIndexState {
  kbId: string
  name: string
  description: string
  embeddingModel: string
  embeddingDim: number
  totalDocuments: number
  chunkCount: number
  vectorCount: number
  pendingCount: number
  processingCount: number
  failedCount: number
  pendingTranscribeCount: number
  completedCount: number
  embeddingCompatibleWithActiveEngine: boolean
  expectedEmbeddingModel: string
  /** Live zero-wake namespace stats from `@chatluna/vector` v1.2 when supported. */
  vectorStats?: KbVectorNamespaceMetricsEntry
}

export interface KbDocBrief {
  id: string
  kbId: string
  title: string
  kind: KbDocKind
  status: KbDocStatus
  docDate: string | null
  effectiveFrom: string | null
  effectiveUntil: string | null
  charCount: number
  chunkCount: number
}

export interface KbAssetBytes {
  mime: string
  bytes: Uint8Array
  width: number | null
  height: number | null
  storageId: string
}

export type KbAssetResponse = { status: 200; asset: KbAssetBytes } | { status: 404 }

export interface KbDocDetailView {
  doc: KbDocumentRow
  toc: readonly KbTocEntry[]
  chunks: readonly KbChunkRow[]
  assets: readonly KbAssetRowView[]
  assetRefs: readonly KbAssetRefView[]
  frontmatter: readonly KbFrontmatterEntryView[]
  links: readonly KbWikiLinkView[]
  vision: KbVisionMeta | null
  audio: KbAudioMeta | null
}

export interface KbFrontmatterEntryView {
  key: string
  value: string | string[]
}

export interface KbAssetRefView {
  id: string
  kind: 'image' | 'audio'
  fileName: string
  mime: string
  width: number | null
  height: number | null
  caption: string
  hasBlob: boolean
}

export interface KbAssetRowView {
  id: string
  kind: 'image' | 'audio'
  fileName: string
  mime: string
  width: number | null
  height: number | null
  status: KbDocStatus
  anchorChunkIndex: number
  url: string
  caption: string
  description: string
  ocrText: string
  tags: string[]
  describeSource: KbVisionSource | ''
  visionStatus: KbTranscribeStatus | 'none'
  hasBlob: boolean
  needsTranscribe?: boolean
}

export interface KbWikiLinkView {
  target: string
  heading?: string
  alias?: string
  raw: string
  chunkIndex: number
  resolvedDocId?: string
}

export interface KbDocumentListView {
  id: string
  title: string
  fileName: string
  storageId: string
  kind: KbDocKind
  status: KbDocStatus
  chunkCount: number
  charCount: number
  byteSize: number
  mime: string
  docDate: string | null
  effectiveFrom: string | null
  effectiveUntil: string | null
  errorMessage: string | null
  createdAt: number
  updatedAt: number
  parentDocId: string | null
  anchorChunkIndex: number
  folderPath: string
  tags: string[]
}

export interface KbBacklink {
  docId: string
  title: string
  chunkIndex: number
  sectionTitle: string
  headingPath: string
  snippet: string
}

export interface KbBacklinksResult {
  kbId: string
  targetDocId?: string
  targetTitle: string
  backlinks: readonly KbBacklink[]
}

export interface KbFoldersResponse {
  kbId: string
  folders: KbFolderSummary[]
  totalDocs: number
}

export interface KbOverviewView {
  kbs: readonly KbKbStats[]
  activeKbId: string
}

export type KbExactSource = 'backend' | 'unknown'

export interface KbEngineView {
  threshold: { docs: number; chars: number }
  /** Effective exact mode detected from host vector metadata; null when the host does not expose it. */
  exact: boolean | null
  exactConfigured: boolean
  exactSource: KbExactSource
  toolPrefix: string
  embeddingModel: string
  embeddingDim: number
  vectorEngineMode: KbVectorEngineMode
  activeEngine: 'framework' | 'eg2'
  activeEmbeddingModel: string
  activeEmbeddingDim: number
  frameworkEmbedModel: string | null
  frameworkEmbedAligned: boolean
  eg2Topology: KbEg2Topology
  eg2IngestStrategy: KbEg2IngestStrategy
  defaultKbEmbeddingModel: string
  vectorBackend: string | null
  rerankEnabled: boolean
  rerankModel: string
  workerConcurrency: number
  migration: {
    available: boolean
    script: string
    dryRunByDefault: true
    embeddingApiCalls: 0
  }
}

export interface KbBm25CacheEntryStats {
  kbId: string
  docCount: number
  chunkCount: number
  termCount: number
  lastBuildMs: number
}

export interface KbBm25CacheStats {
  cachedKbs: number
  maxCachedKbs: number
  totalChunks: number
  maxTotalChunks: number
  hits: number
  misses: number
  evictions: number
  entries: readonly KbBm25CacheEntryStats[]
}

/** Live snapshot source for the parser worker pool (`ParserPool` satisfies this structurally). */
export interface KbParserPoolSource {
  readonly workers: number
  readonly active: number
  readonly pending: number
}

export interface KbParserPoolQueueStats {
  workers: number
  active: number
  pending: number
}

export interface KbQueueCounters {
  activeCount: number
  pendingCount: number
}

export interface KbVectorSyncQueueStats extends KbQueueCounters {
  completedCount: number
  failedCount: number
  droppedCount: number
}

export interface KbQueuesMetricsView {
  parserPool: KbParserPoolQueueStats
  vectorSync: KbVectorSyncQueueStats
  transcribe: KbQueueCounters
  multimodalDirect: KbQueueCounters
  enrich: KbQueueCounters
}

/** Reranker breaker snapshot, or a disabled marker when no reranker is configured. */
export type KbMetricsRerankerView = RerankSnapshot | { enabled: false }

export interface KbEg2MetricsNodeView {
  online: boolean | null
  latencyMs: number | null
  checkedAt: number | null
}

export interface KbEg2MetricsNodeBView extends KbEg2MetricsNodeView {
  cooldownUntil: number | null
  cooldownRemainingMs: number
}

/** Zero-latency read of the cached EG2 node health state (never triggers a probe). */
export interface KbEg2MetricsView {
  enabled: boolean
  topology: KbEg2Topology
  nodeA: KbEg2MetricsNodeView
  nodeB: KbEg2MetricsNodeBView
}

export interface KbVectorNamespaceMetricsEntry {
  kbId: string
  dbChunks: number
  vectorCount: number
  fulltextCount: number | null
  /** `dbChunks - vectorCount` (0 means vector store is in sync with DB chunks). */
  drift: number
  /** `dbChunks - fulltextCount`, or null when native fulltext is not active. */
  fulltextDrift: number | null
  dimension: number | null
  exact: boolean | null
  mode: string | null
  quantization: string | null
  vectorBytes: number | null
  fulltextBytes: number | null
  fulltextSegments: number | null
  loaded: boolean | null
  memoryBytes: number | null
  fulltextMemoryBytes: number | null
}

export interface KbVectorEngineMetricsView {
  backend: string | null
  fulltextMode: 'native' | 'memory'
  structuredFilter: boolean
  statsSupported: boolean
  namespaces: readonly KbVectorNamespaceMetricsEntry[]
}

/** Read-only diagnostics payload of `GET /api/kb/metrics` (never contains secrets or document content). */
export interface KbMetricsView {
  bm25Cache: KbBm25CacheStats
  queues: KbQueuesMetricsView
  reranker: KbMetricsRerankerView
  eg2: KbEg2MetricsView
  vectorEngine?: KbVectorEngineMetricsView
}

/** One node result from a candidate EG2 connectivity/dimension smoke test. */
export interface KbEg2TestNodeView {
  role: 'single' | 'text' | 'multimodal'
  online: boolean
  latencyMs: number | null
  dimension: number | null
  error: string | null
}

/** Direct response body of `POST /api/kb/eg2/test` (never contains the API key). */
export interface KbEg2TestResultView {
  ok: boolean
  topology: KbEg2Topology
  dimension: number | null
  latencyMs: number | null
  nodes: readonly KbEg2TestNodeView[]
  error: string | null
}

/** Direct response body of `POST /api/kb/eg2/sync-framework-embed`. */
export interface KbFrameworkEmbedSyncView {
  supported: boolean
  synced: boolean
  providerId: string | null
  modelAddress: string | null
  previousEmbedModel: string | null
  reason: string | null
}

export interface KbIngestImageInput {
  filePath?: string
  root?: string
  base64?: string
  url?: string
  bytes?: Uint8Array
  caption?: string
  assetId?: string
  fileName?: string
  title?: string
  folderPath?: string
  tags?: readonly string[]
  description?: string
  ocrText?: string
}

export interface KbIngestTextInput {
  id?: string
  kbId: string
  title: string
  content: string
  fileName?: string
  sourcePath?: string
  folderPath?: string
  tags?: readonly string[]
  onDuplicate?: 'skip' | 'update'
  docDate?: string | null
  effectiveFrom?: string | null
  effectiveUntil?: string | null
  meta?: Record<string, unknown>
  images?: readonly KbIngestImageInput[]
}

export interface KbIngestImageDocInput extends KbIngestImageInput {
  kbId: string
  id?: string
  sourcePath?: string
  docDate?: string | null
  effectiveFrom?: string | null
  effectiveUntil?: string | null
}

export interface KbIngestFileInput {
  id?: string
  kbId: string
  fileName: string
  bytes: Uint8Array
  title?: string
  caption?: string
  sourcePath?: string
  folderPath?: string
  tags?: readonly string[]
  onDuplicate?: 'skip' | 'update'
  docDate?: string | null
  effectiveFrom?: string | null
  effectiveUntil?: string | null
  transcript?: string
  summary?: string
  description?: string
  ocrText?: string
}

export interface KbIngestUrlInput {
  kbId: string
  url: string
  title?: string
  fileName?: string
  folderPath?: string
  tags?: readonly string[]
  onDuplicate?: 'skip' | 'update'
  docDate?: string | null
  effectiveFrom?: string | null
  effectiveUntil?: string | null
  transcript?: string
  summary?: string
  description?: string
  ocrText?: string
}

export interface KbIngestAudioDocInput {
  kbId: string
  id?: string
  filePath?: string
  root?: string
  base64?: string
  url?: string
  bytes?: Uint8Array
  fileName?: string
  title?: string
  transcript?: string
  summary?: string
  tags?: readonly string[]
  caption?: string
  folderPath?: string
  sourcePath?: string
  docDate?: string | null
  effectiveFrom?: string | null
  effectiveUntil?: string | null
  onDuplicate?: 'skip' | 'update'
}

export interface KbIngestTimings {
  parseMs: number
  chunkMs: number
  dbWriteMs: number
  bm25Ms: number
  totalMs: number
}

export interface KbIngestResult {
  doc: KbDocumentListView
  duplicate: boolean
  indexed: boolean
  updated?: boolean
  timings?: KbIngestTimings
}

export interface KbExtractorContext {
  signal: AbortSignal
  sourceUrl?: string | undefined
}

export interface KbExtractor {
  id: string
  /** Lowercase, leading dot stripped normalized by the registry. */
  ext?: readonly string[] | undefined
  mime?: readonly string[] | undefined
  matchUrl?: ((url: URL) => boolean) | undefined
  /** Higher wins; default 0. */
  priority?: number | undefined
  /** Default 60_000 ms, clamped to 1_000..120_000. */
  timeoutMs?: number | undefined
  extract(job: KbParseJob, ctx: KbExtractorContext): Promise<ParsedDocument> | ParsedDocument
}

export interface KbEnricherContext {
  signal: AbortSignal
}

export interface KbEnricherInput {
  kbId: string
  docId: string
  title: string
  kind: KbDocKind
  content: string
  tags: readonly string[]
  meta: Record<string, unknown>
}

export interface KbEnricherResult {
  content?: string | undefined
  summary?: string | undefined
  tags?: readonly string[] | undefined
  meta?: Record<string, unknown> | undefined
}

export interface KbEnricher {
  id: string
  priority?: number | undefined
  kinds?: readonly KbDocKind[] | undefined
  /** Default 30_000 ms, clamped to 1_000..120_000. */
  timeoutMs?: number | undefined
  enrich(
    input: KbEnricherInput,
    ctx: KbEnricherContext
  ): Promise<KbEnricherResult | undefined | void> | KbEnricherResult | undefined | void
}

export interface KbUpsertSourceInput {
  kbId: string
  sourceKey: string
  title: string
  content: string
  fileName?: string | undefined
  folderPath?: string | undefined
  tags?: readonly string[] | undefined
  docDate?: string | null | undefined
  effectiveFrom?: string | null | undefined
  effectiveUntil?: string | null | undefined
  sourcePath?: string | undefined
}

export interface KbUpsertSourceResult extends KbIngestResult {
  created: boolean
  unchanged: boolean
}

export interface KbDocumentDeleteResult {
  deleted: boolean
  removedDocs: readonly string[]
  removedChunks: number
  removedBlobs: readonly string[]
}

export interface KbJobStarted {
  jobId: string
}

export type KbJobKind = 'rebuild_index' | 'rebuild_vectors' | 'transcribe'

export type KbJobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'

export interface KbJobProgress {
  current: number
  total: number | null
  percent: number | null
  message: string | null
}

export interface KbJobThroughput {
  itemsPerSec?: number
  chunksPerSec?: number
}

/** One document failure carried by job progress and kept bounded in the job view. */
export interface KbJobFailedItem {
  docId: string
  title?: string
  reason: string
}

export interface KbJobView {
  id: string
  kind: KbJobKind
  kbId: string | null
  title: string
  status: KbJobStatus
  progress: KbJobProgress
  result: Record<string, unknown> | null
  error: string | null
  createdAt: number
  startedAt: number | null
  finishedAt: number | null
  canCancel: boolean
  throughput?: KbJobThroughput
  etaMs?: number
  failedItems?: readonly KbJobFailedItem[]
}

export interface KbZipBatchEntryView {
  path: string
  title?: string
  docId?: string
  status: 'imported' | 'updated' | 'duplicate' | 'skipped' | 'failed'
  reason?: string
}

export interface KbZipBatchResult {
  total: number
  imported: number
  updated: number
  duplicate: number
  skipped: number
  failed: number
  entries: KbZipBatchEntryView[]
}

export interface KbObsidianAttachmentView {
  path: string
  assetId: string
  fileName: string
  kind: 'image' | 'audio'
  mime: string
  width: number | null
  height: number | null
  size: number
  url: string
}

export type KbObsidianExportResponse =
  | {
      status: 200
      fileName: string
      markdown: string
      frontmatter: KbFrontmatterEntryView[]
      attachments: KbObsidianAttachmentView[]
    }
  | { status: 404 }

export interface KbObsidianExportManifest {
  format: 'obsidian'
  fileName: string
  markdown: string
  frontmatter: KbFrontmatterEntryView[]
  attachments: KbObsidianAttachmentView[]
}

/** Calendar layer item shape matching `@chatluna/calendar` CalendarSourceItem. */
export interface KbCalendarItem {
  id: string
  date: string
  title: string
  summary?: string
  link?: string
  meta?: Readonly<Record<string, string | number | boolean>>
}

/** Wire helper used by the browser; kept here so both server and client import one shape. */
export interface KbSearchQueryInput {
  kbId: string
  query: string
  k?: number
  asOfDate?: string | null
  mode?: 'hybrid' | 'keyword'
  folder?: string
  kind?: KbDocKind
  tags?: readonly string[] | string
}

declare module 'cordis' {
  interface Events {
    ready(): void
  }
}

declare module '@cordisjs/plugin-database' {
  interface Tables {
    kb_documents: KbDocumentRow
    kb_chunks: KbChunkRow
    kb_meta: KbMetaRow
    kb_rules: KbRuleRow
    kb_settings: KbSettingsRow
  }
}
