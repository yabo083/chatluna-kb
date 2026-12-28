import type { KbSettings } from '../types.ts'

export const VECTOR_SYNC_PENDING_LIMIT = 200

export const KB_TOOL_PREFIX_DEFAULT = 'kb_'
export const DEFAULT_EMBEDDING_DIM = 768
export const SEARCH_K_MIN = 5
export const SEARCH_K_MAX = 8
export const MAX_CROSS_KB_SEARCH = 8
export const EG2_DEFAULT_MODEL_ADDRESS = 'eg2:default'
export const EG2_FRAMEWORK_PROVIDER_ID = 'chatluna-provider-eg2-local'
export const EG2_FRAMEWORK_ROUTE_ID = 'eg2-local'
export const EG2_FRAMEWORK_MODEL_ID = 'embeddinggemma-2'
export const EG2_FRAMEWORK_MODEL_ADDRESS = 'eg2-local:embeddinggemma-2'
export const EG2_SMOKE_TEXT = 'ChatLuna EG2 connectivity check'
export const EG2_EMBED_SMOKE_DIMENSIONS = 768
export const SETTINGS_KEYS: readonly (keyof KbSettings)[] = [
  'vectorAutoEnabled',
  'vectorDocsThreshold',
  'vectorCharsThreshold',
  'visionAutoOnUpload',
  'pdfVisionEnabled',
  'pdfVisionMaxPages',
  'audioListenEnabled',
  'audioMaxMb',
  'visionModel',
  'listenModel',
  'vectorEngineMode',
  'eg2Topology',
  'eg2IngestStrategy',
  'eg2Enabled',
  'eg2TextUrl',
  'eg2MultimodalUrl',
  'eg2ApiKey',
  'eg2DirectMultimodalIndex',
  'eg2FallbackTranscribeOnOffline',
  'eg2PreferLocalForQuery',
  'eg2MultimodalDistanceThreshold',
  'eg2MultimodalMaxSlots'
]
export const SEARCH_MULTI_K_MAX = 20
export const SEARCH_CANDIDATE_MULTIPLIER = 4
export const SEARCH_MIN_CANDIDATES = 24
export const SEARCH_CANDIDATE_CAP = 80
export const MULTI_PER_KB_LIMIT_MAX = 20
export const VECTOR_SEARCH_TOPK_MAX = 80
export const VECTOR_SEARCH_OVERFETCH = 16
export const ORPHAN_SUSPECT_MAX_PER_KB = 512
export const ORPHAN_SUSPECT_MAX_KBS = 64
export const ORPHAN_GC_DELAY_MS = 5000
export const MAX_READ_CHUNKS = 20
export const MAX_READ_CHUNK_CHARS = 900
export const MAX_READ_TOTAL_CHARS = 8000
export const MAX_SNIPPET_CHARS = 220
export const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024
export const MAX_DOC_LIST_LIMIT = 500
export const MAX_CALENDAR_ITEMS = 200
export const MAX_INGEST_TEXT_CHARS = 1_000_000
export const MAX_INGEST_TEXT_BYTES = 4 * 1024 * 1024
export const MAX_TITLE_CHARS = 512
export const MAX_META_BYTES = 64 * 1024
export const MAX_SOURCE_PATH_CHARS = 2048
export const MAX_URL_LENGTH = 2048
export const MAX_FILE_NAME_CHARS = 255
export const TRANSCRIBE_PENDING_LIMIT = 200
export const MAX_TRANSCRIBE_ERROR_CHARS = 300
export const MAX_MODEL_SETTING_CHARS = 200
export const MAX_DOCUMENT_FILE_BYTES = 100 * 1024 * 1024
export const MAX_PDF_VISION_TOTAL_IMAGE_BYTES = 32 * 1024 * 1024
export const PDF_VISION_GENERIC_FAILURE_MESSAGE = '视觉模型解析失败，请稍后重试。'
export const PDF_VISION_TIMEOUT_MESSAGE = 'PDF 视觉识别超时，请稍后重试。'
export const TRANSCRIBE_IMAGE_TIMEOUT_MS = 45_000
export const TRANSCRIBE_AUDIO_TIMEOUT_MS = 120_000
export const TRANSCRIBE_PDF_BASE_TIMEOUT_MS = 45_000
export const TRANSCRIBE_PDF_PAGE_TIMEOUT_MS = 50_000
export const TRANSCRIBE_PDF_TIMEOUT_MAX_MS = 20 * 60_000
export const MIME_TOKEN_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/u
export const MAX_SETTING_URL_CHARS = 500
export const MAX_SETTING_API_KEY_CHARS = 512
export const MAX_KB_DESCRIPTION_CHARS = 4000
export const MAX_KB_MODEL_CHARS = 512
export const MAX_KB_EMBEDDING_DIM = 65536
export const MAX_INGEST_IMAGES = 20
/** Bound pre-lock upload parse/chunk retention across concurrent ingestFile calls. */
export const MAX_CONCURRENT_INGEST_PREPARATIONS = 4
/** Aligned with MAX_CROSS_KB_SEARCH so one global search never evicts its own working set. */
export const MAX_CACHED_KB_INDEXES = Math.max(10, MAX_CROSS_KB_SEARCH)
/** Total warm chunks across all cached KB indexes; bounds memory for large libraries. */
export const MAX_CACHED_TOTAL_CHUNKS = 120_000
export const MAX_BACKLINKS = 50
export const BACKFILL_BATCH_SIZE = 50
export const BACKFILL_BATCH_TIMEOUT_MS = 30_000
/** Keep headroom in the shared vector queue so foreground edits are not dropped. */
export const BACKFILL_PENDING_LIMIT = Math.max(1, VECTOR_SYNC_PENDING_LIMIT - BACKFILL_BATCH_SIZE)
export const READ_AROUND_DEFAULT_WINDOW = 2
export const READ_AROUND_MAX_WINDOW = 5
export const REBUILD_VECTOR_BATCH_CHUNKS_FALLBACK = 32
export const REBUILD_VECTOR_BATCH_CHARS_FALLBACK = 32_000
export const REBUILD_VECTOR_BATCH_CHUNKS_EG2 = 128
export const REBUILD_VECTOR_BATCH_CHARS_EG2 = 128_000
export const REBUILD_VECTOR_BATCH_CHUNKS_HARD_CAP = 256
export const REBUILD_VECTOR_PIPELINE_DEPTH = 4
export const REBUILD_VECTOR_CONCURRENCY_EG2 = 3
export const REBUILD_VECTOR_CONCURRENCY_FALLBACK = 2
export const REBUILD_VECTOR_FAILURE_LIMIT = 50
export const EMBED_TEXT_LIMIT_CHARS = 4000
export const MAX_SOURCE_KEY_CHARS = 256
export const MAX_ENRICH_PENDING = 100
export const MAX_ENRICHER_SUMMARY_CHARS = 2000
export const MAX_ENRICHER_META_BYTES = 8 * 1024
export const MAX_ENRICHER_META_CHARS = 6_000
export const MAX_ENRICHER_META_DEPTH = 6
export const MAX_ENRICHER_META_KEYS = 64
export const MAX_ENRICHER_META_ARRAY = 50
export const MAX_ENRICHER_META_STRING = 1000
export const ENRICHMENT_WAIT_TIMEOUT_MS = 60_000
export const RESERVED_META_KEYS = new Set([
  'vectorIndexed',
  'vectorPending',
  'vision',
  'audio',
  'sourceKey',
  'enrichments',
  'redactionAudit',
  'multimodalEmbedPending',
  'multimodalPendingChunkIds',
  'directMultimodal',
  'embedMode'
])
export const MAX_MULTIMODAL_QUEUE = 100
export const MULTIMODAL_PENDING_SCAN_TTL_MS = 2_000
export const MAX_MULTIMODAL_PENDING_DOCS = 5_000
export const MAX_QUERY_MEDIA_BYTES = 64 * 1024 * 1024
export const MULTIMODAL_QUERY_OFFLINE_MESSAGE = '多模态查询节点离线，请稍后重试或改用文字查询'
export const MULTIMODAL_QUERY_VISION_FAILED_MESSAGE = '多模态查询节点离线且转写失败，请稍后重试或改用文字查询'
export const MULTIMODAL_QUERY_UNSUPPORTED_MESSAGE = '当前知识库不支持多模态查询'
export const MIME_SETTING_PATTERN = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/u

/** Parse `meta_json` as an object, tolerating malformed legacy rows. */
