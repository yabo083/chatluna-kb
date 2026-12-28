/** Wire contracts mirrored from src/types.ts for the browser bundle. */

export type KbDocKind = 'text' | 'image' | 'pdf' | 'audio'
export type KbDocStatus = 'pending' | 'processing' | 'completed' | 'failed' | 'pending_transcribe'

export type KbDescribeSource = 'agent' | 'vision' | 'manual'
export type KbAudioSource = 'agent' | 'listen' | 'manual'
export type KbAssetDescribeSource = KbDescribeSource | ''
export type KbTranscribeStatus = 'done' | 'pending' | 'failed' | 'untranscribed'
export type KbAssetVisionStatus = KbTranscribeStatus | 'none'
export type KbAssetKind = 'image' | 'audio'
export type KbDuplicatePolicy = 'skip' | 'update'

export interface KbVisionMeta {
  description: string
  ocrText?: string
  tags?: string[]
  source: KbDescribeSource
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

export interface KbKbStatsView {
  kbId: string
  name: string
  description: string
  embeddingModel: string
  embeddingDim: number
  embeddingCompatibleWithActiveEngine: boolean
  expectedEmbeddingModel: string
  totalDocuments: number
  docCount: number
  totalChars: number
  thresholdMet: boolean
  indexed: boolean
  docsLimit: number
  charsLimit: number
  chunkCount: number
  vectorCount: number
  pendingCount: number
  processingCount: number
  failedCount: number
  pendingTranscribeCount: number
  completedCount: number
}

export interface KbOverviewView {
  kbs: KbKbStatsView[]
  activeKbId: string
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

export interface KbFolderSummaryView {
  path: string
  directCount: number
  totalCount: number
}

export interface KbFoldersResponse {
  kbId: string
  folders: KbFolderSummaryView[]
  totalDocs: number
}

export interface KbDocumentRowView {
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

export interface KbChunkView {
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

export interface KbTocEntryView {
  title: string
  level: number
  heading_path: string
  start_chunk_index: number
  end_chunk_index: number
  char_count: number
}

export interface KbAssetView {
  id: string
  kind?: KbAssetKind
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
  describeSource: KbAssetDescribeSource
  visionStatus: KbAssetVisionStatus
  hasBlob: boolean
}

/** Referenced attachment metadata returned by newer servers for inline image/audio tokens. */
export interface KbAssetRefView {
  id: string
  kind: KbAssetKind
  fileName: string
  mime: string
  width: number | null
  height: number | null
  caption: string
  hasBlob: boolean
}

export interface KbFrontmatterEntryView {
  key: string
  value: string | string[]
}

export interface KbWikiLinkView {
  target: string
  heading?: string
  alias?: string
  raw: string
  chunkIndex: number
  resolvedDocId?: string
}

export interface KbDocumentDetailView {
  doc: KbDocumentRowView
  toc: KbTocEntryView[]
  chunks: KbChunkView[]
  assets: KbAssetView[]
  links: KbWikiLinkView[]
  vision: KbVisionMeta | null
  audio: KbAudioMeta | null
  assetRefs?: KbAssetRefView[]
  frontmatter?: KbFrontmatterEntryView[]
}

export interface KbDocumentsResponse {
  kbId: string
  documents: KbDocumentListView[]
  total: number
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

export interface KbSearchHitView {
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

export interface KbSearchResultView {
  kbId: string
  query: string
  terms: string[]
  mode: 'hybrid' | 'keyword'
  degraded: boolean
  reason?: KbSearchDegradeReason
  hits: KbSearchHitView[]
  multimodal?: KbMultimodalQueryMeta
  diagnostics?: KbSearchDiagnostics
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

export interface KbMultimodalSearchRequest {
  kbId: string
  query?: string
  image?: string
  audio?: string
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

export interface KbEg2StatusResponse {
  status: KbEg2StatusView
}

export type KbVectorEngineMode = 'framework' | 'eg2'
export type KbEg2Topology = 'single' | 'dual'
export type KbEg2IngestStrategy = 'vector_first' | 'transcribe_both'

export interface KbEg2TestNodeView {
  role: 'single' | 'text' | 'multimodal'
  online: boolean
  latencyMs: number | null
  dimension: number | null
  error: string | null
}

export interface KbEg2TestRequest {
  topology: KbEg2Topology
  textUrl?: string
  multimodalUrl?: string
  apiKey?: string
  requireMultimodal?: boolean
}

export interface KbEg2TestResultView {
  ok: boolean
  topology: KbEg2Topology
  dimension: number | null
  latencyMs: number | null
  nodes: KbEg2TestNodeView[]
  error: string | null
}

export interface KbFrameworkSyncResult {
  supported: boolean
  synced: boolean
  providerId: string | null
  modelAddress: string | null
  previousEmbedModel: string | null
  reason: string | null
}

export interface KbEngineView {
  threshold: { docs: number; chars: number }
  exact: boolean | null
  exactConfigured: boolean
  exactSource: 'backend' | 'unknown'
  toolPrefix: string
  embeddingModel: string
  embeddingDim: number
  vectorBackend: string | null
  rerankEnabled: boolean
  rerankModel: string
  workerConcurrency: number
  vectorEngineMode: KbVectorEngineMode
  activeEngine: KbVectorEngineMode
  activeEmbeddingModel: string
  activeEmbeddingDim: number
  frameworkEmbedModel: string | null
  frameworkEmbedAligned: boolean
  eg2Topology: KbEg2Topology
  eg2IngestStrategy: KbEg2IngestStrategy
  defaultKbEmbeddingModel: string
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

/** Reranker circuit breaker snapshot mirrored from the backend. */
export interface KbRerankSnapshotView {
  state: 'CLOSED' | 'OPEN' | 'HALF_OPEN'
  failures: number
  backoffLevel: number
  inFlight: number
  probeInFlight: boolean
  openedUntil: number
  lastReason: string
}

/** Reranker breaker snapshot, or a disabled marker when no reranker is configured. */
export type KbMetricsRerankerView = KbRerankSnapshotView | { enabled: false }

export interface KbEg2MetricsNodeView {
  online: boolean | null
  latencyMs: number | null
  checkedAt: number | null
}

export interface KbEg2MetricsNodeBView extends KbEg2MetricsNodeView {
  cooldownUntil: number | null
  cooldownRemainingMs: number
}

/** Zero-latency read of the cached EG2 node health state. */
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
  drift: number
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

/** Read-only diagnostics payload of `GET /api/kb/metrics`. */
export interface KbMetricsView {
  bm25Cache: KbBm25CacheStats
  queues: KbQueuesMetricsView
  reranker: KbMetricsRerankerView
  eg2: KbEg2MetricsView
  vectorEngine?: KbVectorEngineMetricsView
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

export interface KbIngestTimings {
  parseMs: number
  chunkMs: number
  dbWriteMs: number
  bm25Ms: number
  totalMs: number
}

export interface KbIngestResultView {
  doc: KbDocumentListView
  duplicate: boolean
  indexed: boolean
  updated?: boolean
  timings?: KbIngestTimings
}

export interface KbDocumentDeleteResultView {
  deleted: boolean
  removedDocs: string[]
  removedChunks: number
  removedBlobs: string[]
}

export interface KbReparseResultView {
  ok: boolean
  doc: KbDocumentListView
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

export interface KbJobStartedView {
  jobId: string
}

export interface KbJobsResponse {
  jobs: KbJobView[]
}

export interface KbJobResponse {
  job: KbJobView
}

export interface KbJobCancelResultView {
  ok: boolean
  job: KbJobView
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
  updated?: number
  duplicate: number
  skipped: number
  failed: number
  entries: KbZipBatchEntryView[]
}

export interface KbZipBatchResponse {
  batch: KbZipBatchResult
}

export interface KbEntryView {
  id: string
  name: string
  description?: string
  embeddingModel?: string
  embeddingDim?: number
}

export interface KbCreateRequest {
  name: string
  description?: string
  embeddingModel?: string
  embeddingDim?: number
}

export interface KbUpdateRequest {
  name?: string
  description?: string
  embeddingModel?: string
  embeddingDim?: number
}

export interface KbEditableDocumentView {
  docId: string
  title: string
  content: string
  editable: boolean
  source: 'blob' | 'chunks'
}

export interface KbDocumentUpdateRequest {
  title?: string
  content: string
}

export interface KbDocumentUpdateResultView {
  ok: boolean
  doc: KbDocumentListView
}

export interface KbDocumentMetaPatch {
  title?: string
  folderPath?: string
  tags?: string[]
  docDate?: string
  effectiveFrom?: string
  effectiveUntil?: string
  description?: string
  ocrText?: string
  transcript?: string
  summary?: string
}

export interface KbDocumentMetaUpdateResultView {
  ok: boolean
  doc: KbDocumentListView
}

export interface KbTranscribeRequest {
  kbId?: string
  docId?: string
  force?: boolean
}

export type KbRuleScene = 'all' | 'direct' | 'group'

export interface KbRuleMatchView {
  scene?: KbRuleScene
  platform?: string
  guildId?: string
  userId?: string
  minLevel?: number
}

export interface KbRuleView {
  id: string
  match?: KbRuleMatchView
  isOwner?: boolean
  defaultKb?: string
  readableKbs?: readonly string[]
  writableKbs?: readonly string[]
  manageableKbs?: readonly string[]
}

export interface KbRulesKbOption {
  id: string
  name: string
  description?: string
}

export interface KbRulesView {
  rules: KbRuleView[]
  source: 'db' | 'config'
  kbs: KbRulesKbOption[]
}

export interface KbRulePeerOption {
  platform: string
  id: string
  name?: string
}

export interface KbRuleOptionsView {
  platforms: string[]
  guilds: KbRulePeerOption[]
  users: KbRulePeerOption[]
  kbs: KbRulesKbOption[]
}

export interface KbDeleteResultView {
  deleted: boolean
}

export interface KbIngestTextRequest {
  kbId: string
  title: string
  content: string
  fileName?: string
  folderPath?: string
  sourcePath?: string
  onDuplicate?: KbDuplicatePolicy
  tags?: string[]
  docDate?: string
  effectiveFrom?: string
  effectiveUntil?: string
}

export interface KbIngestUrlRequest {
  kbId: string
  url: string
  title?: string
  docDate?: string
  effectiveFrom?: string
  effectiveUntil?: string
}
