/**
 * KbService — pure v2 knowledge base core.
 *
 * Invariants:
 * 1. Lexical indexing (parse + chunks + BM25) is immediate for every text/parsed
 *    document; vectorization is decoupled and gated by runtime settings thresholds.
 * 2. Vector namespace is `kb:<kbId>`, item id `kb:<kbId>:<chunkId>`, payload
 *    `{ docId, kind, effectiveFrom?, effectiveUntil?, folder?, tags? }`;
 *    cosine score is ascending. Legacy payloads with only `docId` stay valid.
 * 3. Deletion queries exact existing chunk IDs from kb_chunks before calling
 *    vector.remove; blobs are unlinked only when refcount reaches 0.
 * 4. `as_of_date` uses half-open validity: effective_from <= as_of < effective_until.
 *    Folder/kind/tags/as_of filters are pushed to `ctx.vector.search({ filter })`
 *    (sort -> filter -> topK) and re-checked after retrieval.
 * 5. Lexical indexes use a bounded LRU cache (count + chunk budget); the KB
 *    being loaded is never evicted by its own admission.
 * 6. A KB without vectors runs hybrid requests as pure BM25 (`mode: 'keyword'`,
 *    never degraded); real embed/vector failures on a vector-ready KB degrade
 *    with `degraded: true, reason: 'embed_unavailable'`.
 */

import { createHash, randomUUID } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, relative } from 'node:path'
import type { VectorHit, VectorItem, VectorStore } from '@chatluna/vector'
import {
  Bm25Index,
  guardQuery,
  orderCosineAscending,
  probeCoverageNeed,
  probeHitAccepted,
  PROBE_HIT_LIMIT,
  rrfFuse,
  type Bm25Hit,
  type GuardedQuery
} from './bm25.ts'
import { filterStopTerms } from './stopwords.ts'
import {
  chunkDocument,
  chunkIndexText,
  chunkIndexTextFromContent,
  countChars,
  countUtf8Chars,
  extractImagePlaceholders,
  isSeparatorOnlyText,
  parseWikiLinks,
  replaceInlineImages,
  scanInlineImages,
  stripImagePlaceholders,
  type ChunkDocumentResult
} from './chunker.ts'
import {
  buildObsidianExportFrontmatter,
  commentStrippedChunkTexts,
  composeObsidianMarkdown,
  createObsidianResolver,
  obsidianCandidateFromRow,
  parseObsidianFrontmatter,
  planObsidianAttachmentPaths,
  renderImageToken,
  replaceImageTokens,
  resolveObsidianImageRefs,
  rewriteTokensToObsidianEmbeds,
  scanImageTokens,
  scanObsidianImageRefs,
  stripObsidianComments,
  type KbFrontmatterEntry,
  type ObsidianFrontmatterMeta,
  type ParsedObsidianFrontmatter
} from './obsidian.ts'
import { folderMatches, normalizeFolderPath, summarizeFolders } from './folder-path.ts'
import { MAX_TAG_CHARS, MAX_TAGS, sanitizeTags } from './tags.ts'
import { validateIngestFolderPath, validateIngestSourcePath } from './ingest-paths.ts'
import { redactSecrets, type RedactionCount, type RedactionResult } from './redact.ts'
import {
  audioStructuredContent,
  imageStructuredContent,
  MAX_AUDIO_SUMMARY_CHARS,
  MAX_AUDIO_TRANSCRIPT_CHARS,
  MAX_VISION_DESCRIPTION_CHARS,
  MAX_VISION_OCR_CHARS,
  MAX_VISION_IMAGE_BYTES,
  MAX_VISION_PDF_BYTES,
  MAX_VISION_TAG_CHARS,
  MAX_VISION_TAGS,
  parseVisionOutputText,
  readAudioMeta,
  readVisionMeta,
  VISION_PROMPT,
  visionAnchorNote
} from './multimodal.ts'
import {
  assemblePdfVisionPages,
  countPdfVisionPages,
  extractPdfEmbeddedImages,
  MAX_PDF_EMBEDDED_IMAGES,
  normalizeVisionMarkdown,
  PDF_VISION_PROMPT,
  PDF_VISION_UNSUPPORTED_MESSAGE,
  stripVisionPageMarkers
} from './pdf-vision.ts'
import {
  TranscribeQueue,
  type TranscribeExecution,
  type TranscribeQueueJob,
  type TranscribeSettleOutcome
} from './transcribe-queue.ts'
import { friendlyErrorMessage } from './friendly-error.ts'
import {
  EG2_API_KEY_MASK,
  EG2_DEFAULT_REQUEST_TIMEOUT_MS,
  EG2_DEFAULT_TEXT_MODEL,
  EG2_MAX_HEALTH_TIMEOUT_MS,
  Eg2EmbedError,
  Eg2EmbedRouter,
  formatEg2QueryText,
  type Eg2RouterStatus
} from './embed-router.ts'
import {
  extractWavSlice,
  parseWavInfo,
  planWavSlices,
  type WavSlicePlan
} from './audio-wav.ts'
import {
  KbExtensionRegistry,
  type RegisteredEnricher,
  type RegisteredExtractor
} from './extensions.ts'
import {
  KbJobManager,
  type KbJobContext,
  type KbJobKind,
  type KbJobProgressUpdate,
  type KbJobStatus,
  type KbJobView
} from './job-manager.ts'
import { InvalidArgumentError } from './policy/acl.ts'
import {
  cloneScopeRules,
  decodeStoredRule,
  RULES_OVERRIDE_ID,
  validateScopeRules
} from './policy/rules.ts'
import { specIncludes, type ScopeRule } from './policy/scope.ts'
import { parseJob } from './parser-worker.ts'
import {
  createReranker,
  normalizeRerankConfig,
  type CallRerank,
  type RerankedHit,
  type Reranker,
  type RerankConfig
} from './rerank.ts'
import {
  assertSafeRelativePath,
  assertSafeUpload,
  detectMagic,
  extensionOf,
  extractZipEntry,
  fetchSafeRemoteUrl,
  fileTypeOfExtension,
  MAX_UPLOAD_BYTES,
  MAX_ZIP_UNCOMPRESSED_BYTES,
  mimeForExtension,
  readZipDirectory,
  resolveInsideRoot,
  SecurityError,
  ZipBombError,
  type ResolvedFileType,
  type SafeFetchOptions,
  type SafeFetchResult
} from './security.ts'
import { imageDimensionsOf } from './image-dimensions.ts'
import { blobStorageId, type KbBlobWriteResult, type KbDocumentTotals, type KbStore } from './store.ts'
import {
  BLOB_DIR_NAME,
  KB_SETTINGS_DEFAULTS,
  type KbAssetRefView,
  type KbAssetResponse,
  type KbAssetRowView,
  type KbAudioMeta,
  type KbBacklink,
  type KbBacklinksResult,
  type KbBm25CacheEntryStats,
  type KbBm25CacheStats,
  type KbCalendarItem,
  type KbChunkDraft,
  type KbChunkRow,
  type KbDocBrief,
  type KbDocDetailView,
  type KbDocFilter,
  type KbDocKind,
  type KbDocStatus,
  type KbDocumentDeleteResult,
  type KbDocumentEditInput,
  type KbDocumentListView,
  type KbDocumentRow,
  type KbEditableDocument,
  type KbEmbedCapabilities,
  type KbEmbedInput,
  type KbEmbedMedia,
  type KbEmbedMultimodalFunction,
  type KbEg2IngestStrategy,
  type KbEg2NodeStatusView,
  type KbEg2PendingStatsView,
  type KbEg2Settings,
  type KbEg2StatusView,
  type KbEg2TestNodeView,
  type KbEg2TestResultView,
  type KbEg2Topology,
  type KbEnricher,
  type KbExtractor,
  type KbEngineView,
  type KbFoldersResponse,
  type KbFrontmatterEntryView,
  type KbFrameworkEmbedSyncView,
  type KbHitMatchSource,
  type KbIndexState,
  type KbIngestAudioDocInput,
  type KbIngestFileInput,
  type KbIngestImageDocInput,
  type KbIngestImageInput,
  type KbIngestResult,
  type KbIngestTextInput,
  type KbIngestTimings,
  type KbIngestUrlInput,
  type KbJobStarted,
  type KbUpsertSourceInput,
  type KbUpsertSourceResult,
  type KbKbStats,
  type KbListenFunction,
  type KbMetaRow,
  type KbMetricsView,
  type KbMultimodalQueryCode,
  type KbMultiSearchResult,
  type KbObsidianAttachmentView,
  type KbObsidianExportResponse,
  type KbOverviewView,
  type KbParseJob,
  type KbParserPoolSource,
  type KbProbeMultiResult,
  type KbProbeMultiResultItem,
  type KbProbeResult,
  type KbRuleRow,
  type KbSearchDegradeReason,
  type KbSearchDiagnostics,
  type KbSearchHit,
  type KbSearchResult,
  type KbSettings,
  type KbSettingsRow,
  type KbSettingsView,
  type KbTocEntry,
  type KbVectorEngineMode,
  type KbVectorPayload,
  type KbVisionFunction,
  type KbVisionMeta,
  type KbWikiLinkView,
  type KbZipBatchEntryView,
  type KbZipBatchResult,
  type ParsedDocument
} from './types.ts'
import { isRecord, readField } from './unknown.ts'
import {
  buildTextVectorPayloadFrom,
  buildVectorPayload,
  parseMetaJson,
  vectorItemId,
  vectorNamespace,
  VECTOR_SYNC_PENDING_LIMIT,
  VectorSyncManager
} from './vector-sync.ts'

export { buildVectorPayload, vectorItemId, vectorNamespace }
export { MAX_VISION_IMAGE_BYTES, MAX_VISION_PDF_BYTES }
export type { KbBm25CacheEntryStats, KbBm25CacheStats } from './types.ts'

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
const EG2_SMOKE_TEXT = 'ChatLuna EG2 connectivity check'
const EG2_EMBED_SMOKE_DIMENSIONS = 768
const SETTINGS_KEYS: readonly (keyof KbSettings)[] = [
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
const SEARCH_MULTI_K_MAX = 20
const SEARCH_CANDIDATE_MULTIPLIER = 4
const SEARCH_MIN_CANDIDATES = 24
const SEARCH_CANDIDATE_CAP = 80
const MULTI_PER_KB_LIMIT_MAX = 20
const VECTOR_SEARCH_TOPK_MAX = 80
const VECTOR_SEARCH_OVERFETCH = 16
const ORPHAN_SUSPECT_MAX_PER_KB = 512
const ORPHAN_SUSPECT_MAX_KBS = 64
const ORPHAN_GC_DELAY_MS = 5000
const MAX_READ_CHUNKS = 20
const MAX_READ_CHUNK_CHARS = 900
const MAX_READ_TOTAL_CHARS = 8000
const MAX_SNIPPET_CHARS = 220
const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024
const MAX_DOC_LIST_LIMIT = 500
const MAX_CALENDAR_ITEMS = 200
export const MAX_INGEST_TEXT_CHARS = 1_000_000
export const MAX_INGEST_TEXT_BYTES = 4 * 1024 * 1024
export const MAX_TITLE_CHARS = 512
export const MAX_META_BYTES = 64 * 1024
export const MAX_SOURCE_PATH_CHARS = 2048
export const MAX_URL_LENGTH = 2048
export const MAX_FILE_NAME_CHARS = 255
const TRANSCRIBE_PENDING_LIMIT = 200
const MAX_TRANSCRIBE_ERROR_CHARS = 300
const MAX_MODEL_SETTING_CHARS = 200
const MAX_DOCUMENT_FILE_BYTES = 100 * 1024 * 1024
const MAX_PDF_VISION_TOTAL_IMAGE_BYTES = 32 * 1024 * 1024
const PDF_VISION_GENERIC_FAILURE_MESSAGE = '视觉模型解析失败，请稍后重试。'
const PDF_VISION_TIMEOUT_MESSAGE = 'PDF 视觉识别超时，请稍后重试。'
const TRANSCRIBE_IMAGE_TIMEOUT_MS = 45_000
const TRANSCRIBE_AUDIO_TIMEOUT_MS = 120_000
const TRANSCRIBE_PDF_BASE_TIMEOUT_MS = 45_000
const TRANSCRIBE_PDF_PAGE_TIMEOUT_MS = 50_000
const TRANSCRIBE_PDF_TIMEOUT_MAX_MS = 20 * 60_000
const MIME_TOKEN_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/u
const MAX_SETTING_URL_CHARS = 500
const MAX_SETTING_API_KEY_CHARS = 512
const MAX_KB_DESCRIPTION_CHARS = 4000
const MAX_KB_MODEL_CHARS = 512
const MAX_KB_EMBEDDING_DIM = 65536
const MAX_INGEST_IMAGES = 20
/** Bound pre-lock upload parse/chunk retention across concurrent ingestFile calls. */
const MAX_CONCURRENT_INGEST_PREPARATIONS = 4
/** Aligned with MAX_CROSS_KB_SEARCH so one global search never evicts its own working set. */
export const MAX_CACHED_KB_INDEXES = Math.max(10, MAX_CROSS_KB_SEARCH)
/** Total warm chunks across all cached KB indexes; bounds memory for large libraries. */
export const MAX_CACHED_TOTAL_CHUNKS = 120_000
const MAX_BACKLINKS = 50
const BACKFILL_BATCH_SIZE = 50
const BACKFILL_BATCH_TIMEOUT_MS = 30_000
/** Keep headroom in the shared vector queue so foreground edits are not dropped. */
const BACKFILL_PENDING_LIMIT = Math.max(1, VECTOR_SYNC_PENDING_LIMIT - BACKFILL_BATCH_SIZE)
const READ_AROUND_DEFAULT_WINDOW = 2
const READ_AROUND_MAX_WINDOW = 5
const REBUILD_VECTOR_BATCH_CHUNKS_FALLBACK = 32
const REBUILD_VECTOR_BATCH_CHARS_FALLBACK = 32_000
const REBUILD_VECTOR_BATCH_CHUNKS_EG2 = 128
const REBUILD_VECTOR_BATCH_CHARS_EG2 = 128_000
const REBUILD_VECTOR_BATCH_CHUNKS_HARD_CAP = 256
const REBUILD_VECTOR_PIPELINE_DEPTH = 4
const REBUILD_VECTOR_CONCURRENCY_EG2 = 3
const REBUILD_VECTOR_CONCURRENCY_FALLBACK = 2
const REBUILD_VECTOR_FAILURE_LIMIT = 50
const EMBED_TEXT_LIMIT_CHARS = 4000
const MAX_SOURCE_KEY_CHARS = 256
const MAX_ENRICH_PENDING = 100
const MAX_ENRICHER_SUMMARY_CHARS = 2000
const MAX_ENRICHER_META_BYTES = 8 * 1024
const MAX_ENRICHER_META_CHARS = 6_000
const MAX_ENRICHER_META_DEPTH = 6
const MAX_ENRICHER_META_KEYS = 64
const MAX_ENRICHER_META_ARRAY = 50
const MAX_ENRICHER_META_STRING = 1000
const ENRICHMENT_WAIT_TIMEOUT_MS = 60_000
const RESERVED_META_KEYS = new Set([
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
const MAX_MULTIMODAL_QUEUE = 100
const MULTIMODAL_PENDING_SCAN_TTL_MS = 2_000
const MAX_MULTIMODAL_PENDING_DOCS = 5_000
const MAX_QUERY_MEDIA_BYTES = 64 * 1024 * 1024
const MULTIMODAL_QUERY_OFFLINE_MESSAGE = '多模态查询节点离线，请稍后重试或改用文字查询'
const MULTIMODAL_QUERY_VISION_FAILED_MESSAGE = '多模态查询节点离线且转写失败，请稍后重试或改用文字查询'
const MULTIMODAL_QUERY_UNSUPPORTED_MESSAGE = '当前知识库不支持多模态查询'
const MIME_SETTING_PATTERN = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/u

/** Parse `meta_json` as an object, tolerating malformed legacy rows. */
function metaObject(raw: string): Record<string, unknown> {
  return parseMetaJson(raw)
}

function metaTags(raw: string): string[] {
  return sanitizeTags(metaObject(raw)['tags'])
}

function isVectorIndexed(doc: KbDocumentRow): boolean {
  return metaObject(doc.meta_json)['vectorIndexed'] === true
}

/** Inline image child assets belong to a host document and are never listable on their own. */
function isInlineImageAsset(doc: KbDocumentRow): boolean {
  return doc.kind === 'image' && doc.parent_doc_id !== null && doc.parent_doc_id !== ''
}

/**
 * Historical migrated inline children either lost their source blob (`storage_id === ''`)
 * or carry `meta.migratedFrom`. They are display/edit-only records and must survive
 * reparse/content rewrite cleanup, unlike derived children that still own a blob.
 */
function isPreservedLegacyInlineChild(doc: KbDocumentRow): boolean {
  if (!isInlineImageAsset(doc)) return false
  if (doc.storage_id === '') return true
  const migrated = metaObject(doc.meta_json)['migratedFrom']
  return migrated !== undefined && migrated !== null && migrated !== ''
}

function anchorKeyOf(parentDocId: string, chunkIndex: number): string {
  return `${parentDocId}:${chunkIndex}`
}

function transcribeKindOf(kind: KbDocKind): TranscribeQueueJob['kind'] {
  if (kind === 'audio') return 'audio'
  if (kind === 'pdf') return 'pdf'
  return 'image'
}

function visionByteLimit(kind: TranscribeQueueJob['kind']): number | undefined {
  if (kind === 'image') return MAX_VISION_IMAGE_BYTES
  if (kind === 'pdf') return MAX_VISION_PDF_BYTES
  return undefined
}

function visionTooLargeMessage(kind: TranscribeQueueJob['kind'], limit: number): string {
  return `${kind} exceeds vision size limit of ${limit} bytes`
}

function isTranscribeCandidate(doc: KbDocumentRow, force: boolean): boolean {
  if (doc.kind !== 'image' && doc.kind !== 'audio' && doc.kind !== 'pdf') return false
  if (doc.storage_id === '') return false
  if (!force) return doc.status === 'pending_transcribe' || isUntranscribedDirectMedia(doc)
  if (doc.kind === 'pdf' && doc.status !== 'pending_transcribe') {
    const vision = parseMetaJson(doc.meta_json)['vision']
    return vision !== undefined && vision !== null
  }
  return true
}

/** Obsidian `%%...%%` comments are only syntax in Markdown/MDX documents. */
function isMarkdownDocument(doc: Pick<KbDocumentRow, 'file_name' | 'mime'>): boolean {
  const name = doc.file_name.trim().toLowerCase()
  if (name.endsWith('.md') || name.endsWith('.markdown') || name.endsWith('.mdx')) return true
  const mime = (doc.mime.split(';')[0] ?? '').trim().toLowerCase()
  return mime === 'text/markdown' || mime === 'text/x-markdown' || mime === 'text/mdx'
}

function parseDocumentFrontmatter(content: string, markdownDoc: boolean): ParsedObsidianFrontmatter {
  if (!markdownDoc) {
    return { present: false, valid: false, body: content, meta: null, entries: [], raw: null }
  }
  return parseObsidianFrontmatter(content)
}

/**
 * Content-derived anchor fusion: every chunk's image tokens decide which child
 * assets attach to it (independent of stored `anchor_chunk_index`).
 */
function commentStrippedForChunks(
  chunks: readonly Pick<KbChunkRow, 'id' | 'doc_id' | 'chunk_index' | 'content'>[],
  docsById: ReadonlyMap<string, KbDocumentRow>
): Map<string, string> {
  const grouped = new Map<string, Pick<KbChunkRow, 'id' | 'chunk_index' | 'content'>[]>()
  for (const chunk of chunks) {
    const list = grouped.get(chunk.doc_id)
    const record = { id: chunk.id, chunk_index: chunk.chunk_index, content: chunk.content }
    if (list === undefined) grouped.set(chunk.doc_id, [record])
    else list.push(record)
  }
  const out = new Map<string, string>()
  for (const [docId, list] of grouped) {
    const doc = docsById.get(docId)
    if (doc === undefined || !isMarkdownDocument(doc)) continue
    for (const [id, text] of commentStrippedChunkTexts(list)) out.set(id, text)
  }
  return out
}

function commentStrippedForDoc(
  doc: Pick<KbDocumentRow, 'file_name' | 'mime'>,
  chunks: readonly Pick<KbChunkRow, 'id' | 'chunk_index' | 'content'>[]
): Map<string, string> {
  if (!isMarkdownDocument(doc)) return new Map()
  return commentStrippedChunkTexts(chunks)
}

function anchorsForChunks(
  chunks: readonly Pick<KbChunkRow, 'id' | 'doc_id' | 'chunk_index' | 'content'>[],
  assetById: ReadonlyMap<string, KbDocumentRow>,
  indexContents?: ReadonlyMap<string, string>
): Map<string, AnchorInfo> {
  const stripped = indexContents ?? new Map<string, string>()
  const anchors = new Map<string, AnchorInfo>()
  for (const chunk of chunks) {
    const ids = new Set<string>()
    const content = stripped.get(chunk.id) ?? chunk.content
    for (const assetId of extractImagePlaceholders(content)) {
      const asset = assetById.get(assetId)
      if (asset === undefined) continue
      const parent = asset.parent_doc_id
      if (parent !== null && parent !== '' && parent !== chunk.doc_id) continue
      ids.add(assetId)
    }
    if (ids.size === 0) continue
    const assetIds = [...ids].sort((left, right) => left.localeCompare(right))
    const notes: string[] = []
    for (const assetId of assetIds) {
      const child = assetById.get(assetId)
      if (child === undefined) continue
      const note = visionAnchorNote(readVisionMeta(parseMetaJson(child.meta_json)))
      if (note !== '') notes.push(note)
    }
    anchors.set(anchorKeyOf(chunk.doc_id, chunk.chunk_index), { note: notes.join('\n'), assetIds })
  }
  return anchors
}

function metaFrontmatterOf(meta: Record<string, unknown>): ObsidianFrontmatterMeta | undefined {
  const raw = meta['obsidianFrontmatter']
  if (!isRecord(raw)) return undefined
  const out: ObsidianFrontmatterMeta = {}
  const tags = Array.isArray(raw['tags'])
    ? raw['tags'].filter((tag): tag is string => typeof tag === 'string')
    : undefined
  if (tags !== undefined && tags.length > 0) out.tags = tags
  const aliases = Array.isArray(raw['aliases'])
    ? raw['aliases'].filter((alias): alias is string => typeof alias === 'string')
    : undefined
  if (aliases !== undefined && aliases.length > 0) out.aliases = aliases
  if (typeof raw['date'] === 'string' && raw['date'] !== '') out.date = raw['date']
  const propsRaw = raw['props']
  if (Array.isArray(propsRaw)) {
    const props: KbFrontmatterEntry[] = []
    for (const item of propsRaw) {
      if (!isRecord(item) || typeof item['key'] !== 'string') continue
      const value = item['value']
      if (typeof value === 'string') props.push({ key: item['key'], value })
      else if (Array.isArray(value) && value.every((entry): entry is string => typeof entry === 'string')) {
        props.push({ key: item['key'], value })
      }
      if (props.length >= 64) break
    }
    if (props.length > 0) out.props = props
  }
  return out
}

function frontmatterEntriesOf(
  meta: Record<string, unknown>,
  chunks: readonly KbChunkRow[],
  markdownDoc: boolean
): KbFrontmatterEntryView[] {
  if (!markdownDoc) return []
  const stored = metaFrontmatterOf(meta)
  if (stored !== undefined) {
    const entries: KbFrontmatterEntryView[] = [...(stored.props ?? [])]
    const has = (key: string): boolean => entries.some((entry) => entry.key === key)
    if (!has('tags') && stored.tags !== undefined && stored.tags.length > 0) {
      entries.push({ key: 'tags', value: [...stored.tags] })
    }
    if (!has('aliases') && stored.aliases !== undefined && stored.aliases.length > 0) {
      entries.push({ key: 'aliases', value: [...stored.aliases] })
    }
    if (!has('date') && stored.date !== undefined && stored.date !== '') {
      entries.push({ key: 'date', value: stored.date })
    }
    return entries
  }
  const first = chunks[0]
  if (first === undefined) return []
  const parsed = parseObsidianFrontmatter(first.content)
  return parsed.valid ? parsed.entries : []
}

function withoutTags(tags: readonly string[], removed: readonly string[]): string[] {
  if (removed.length === 0) return [...tags]
  const gone = new Set(removed)
  return tags.filter((tag) => !gone.has(tag))
}

function explicitTagsOf(meta: Record<string, unknown>, rawMetaJson: string): string[] {
  const stored = meta['explicitTags']
  if (Array.isArray(stored) && stored.every((tag): tag is string => typeof tag === 'string')) {
    return stored.filter((tag) => tag !== '')
  }
  return withoutTags(metaTags(rawMetaJson), metaFrontmatterOf(meta)?.tags ?? [])
}

function fusedChunkText(
  chunk: KbChunkRow,
  anchor: AnchorInfo | undefined,
  indexContent?: string
): string {
  const base = indexContent === undefined
    ? chunkIndexText(chunk.context_prefix, chunk.content)
    : chunkIndexTextFromContent(chunk.context_prefix, indexContent)
  if (anchor === undefined || anchor.note === '') return base
  return `${base}\n${anchor.note}`
}

/** Trim, dedupe and validate document tags (max 20 tags, each <= 64 chars). */
function normalizeTags(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) throw new InvalidArgumentError('tags must be an array of strings')
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') throw new InvalidArgumentError('tags must be strings')
    const tag = item.trim()
    if (tag === '') continue
    if (tag.length > MAX_TAG_CHARS) throw new InvalidArgumentError(`tag exceeds ${MAX_TAG_CHARS} characters`)
    if (seen.has(tag)) continue
    seen.add(tag)
    out.push(tag)
    if (out.length > MAX_TAGS) throw new InvalidArgumentError(`at most ${MAX_TAGS} tags are allowed`)
  }
  return out
}

/** Union tags from multiple sources, preserving first-seen order and tag limits. */
function mergeTags(base: readonly string[], extra: readonly string[]): string[] {
  const out: string[] = []
  for (const raw of [...base, ...extra]) {
    const tag = raw.trim()
    if (tag === '' || out.includes(tag)) continue
    if (tag.length > MAX_TAG_CHARS) continue
    out.push(tag)
    if (out.length >= MAX_TAGS) break
  }
  return out
}

function normalizeTagFilter(raw: unknown): string[] {
  if (raw === undefined || raw === null) return []
  if (typeof raw === 'string') {
    return normalizeTags(raw.split(/[,，]/u).map((part) => part.trim())) ?? []
  }
  return normalizeTags(raw) ?? []
}

function normalizeKindFilter(raw: unknown): KbDocKind | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (raw === 'text' || raw === 'image' || raw === 'pdf' || raw === 'audio') return raw
  throw new InvalidArgumentError('kind must be one of text, image, pdf, audio')
}

function normalizeDocFilter(input: {
  folder?: string | undefined
  kind?: KbDocKind | undefined
  tags?: readonly string[] | string | undefined
}): KbDocFilter {
  const folder = normalizeFolderPath(input.folder)
  const kind = normalizeKindFilter(input.kind)
  const tags = normalizeTagFilter(input.tags)
  return {
    ...(folder === '' ? {} : { folder }),
    ...(kind === undefined ? {} : { kind }),
    ...(tags.length === 0 ? {} : { tags })
  }
}

function docMatchesFilter(doc: KbDocumentRow, filter: KbDocFilter): boolean {
  if (filter.kind !== undefined && doc.kind !== filter.kind) return false
  if (filter.folder !== undefined && !folderMatches(normalizeFolderPath(doc.folder_path), filter.folder)) return false
  if (filter.tags !== undefined && filter.tags.length > 0) {
    const tags = metaTags(doc.meta_json)
    if (!filter.tags.every((tag) => tags.includes(tag))) return false
  }
  return true
}

/** Vector auto-eligibility by thresholds: a 0 threshold disables that gate; both 0 means any content. */
function defaultNumber(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

function requireSettingNumber(value: unknown, key: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new InvalidArgumentError(`${key} must be a number between ${min} and ${max}`)
  }
  return value
}

function settingsThresholdsMet(docCount: number, totalChars: number, settings: KbSettings): boolean {
  const docsThreshold = settings.vectorDocsThreshold
  const charsThreshold = settings.vectorCharsThreshold
  if (docsThreshold === 0 && charsThreshold === 0) return docCount > 0 || totalChars > 0
  const docsGate = docsThreshold > 0 && docCount >= docsThreshold
  const charsGate = charsThreshold > 0 && totalChars >= charsThreshold
  return docsGate || charsGate
}

function requireSettingBoolean(value: unknown, key: string): boolean {
  if (typeof value !== 'boolean') throw new InvalidArgumentError(`${key} must be a boolean`)
  return value
}

function isVectorEngineMode(value: unknown): value is KbVectorEngineMode {
  return value === 'framework' || value === 'eg2'
}

function isEg2Topology(value: unknown): value is KbEg2Topology {
  return value === 'single' || value === 'dual'
}

function isEg2IngestStrategy(value: unknown): value is KbEg2IngestStrategy {
  return value === 'vector_first' || value === 'transcribe_both'
}

function requireVectorEngineMode(value: unknown, key: string): KbVectorEngineMode {
  if (!isVectorEngineMode(value)) {
    throw new InvalidArgumentError(`${key} must be one of framework, eg2`)
  }
  return value
}

function requireEg2Topology(value: unknown, key: string): KbEg2Topology {
  if (!isEg2Topology(value)) {
    throw new InvalidArgumentError(`${key} must be one of single, dual`)
  }
  return value
}

function requireEg2IngestStrategy(value: unknown, key: string): KbEg2IngestStrategy {
  if (!isEg2IngestStrategy(value)) {
    throw new InvalidArgumentError(`${key} must be one of vector_first, transcribe_both`)
  }
  return value
}

function requireSettingInteger(value: unknown, key: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new InvalidArgumentError(`${key} must be an integer between ${min} and ${max}`)
  }
  return value
}

function defaultBoolean(value: boolean | undefined, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function defaultInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

function defaultModel(value: string | undefined, roleDefault: string): string {
  if (typeof value !== 'string') return roleDefault
  const trimmed = value.trim()
  if (trimmed === '') return roleDefault
  return trimmed.length > MAX_MODEL_SETTING_CHARS ? trimmed.slice(0, MAX_MODEL_SETTING_CHARS) : trimmed
}

function requireSettingModel(value: unknown, key: string, fallback: string): string {
  if (typeof value !== 'string') throw new InvalidArgumentError(`${key} must be a string`)
  const trimmed = value.trim()
  if (trimmed.length > MAX_MODEL_SETTING_CHARS) {
    throw new InvalidArgumentError(`${key} exceeds ${MAX_MODEL_SETTING_CHARS} characters`)
  }
  return trimmed === '' ? fallback : trimmed
}

function isValidSettingUrl(value: string): boolean {
  try {
    const parsed = new URL(value)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname !== ''
  } catch {
    return false
  }
}

function defaultSettingUrl(value: string | undefined, fallback: string): string {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > MAX_SETTING_URL_CHARS || !isValidSettingUrl(trimmed)) return fallback
  return trimmed
}

function defaultSettingApiKey(value: string | undefined): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return trimmed.length > MAX_SETTING_API_KEY_CHARS ? trimmed.slice(0, MAX_SETTING_API_KEY_CHARS) : trimmed
}

function requireSettingUrl(value: unknown, key: string, fallback: string): string {
  if (typeof value !== 'string') throw new InvalidArgumentError(`${key} must be a string`)
  const trimmed = value.trim()
  if (trimmed === '') return fallback
  if (trimmed.length > MAX_SETTING_URL_CHARS) {
    throw new InvalidArgumentError(`${key} exceeds ${MAX_SETTING_URL_CHARS} characters`)
  }
  if (!isValidSettingUrl(trimmed)) throw new InvalidArgumentError(`${key} must be an http(s) URL`)
  return trimmed
}

/** Apply one persisted `kb_settings` row onto a settings object; invalid rows are ignored. */
function applyStoredSetting(
  target: KbSettings,
  defaults: KbSettings,
  key: string,
  value: unknown
): void {
  switch (key) {
    case 'vectorAutoEnabled':
      if (typeof value === 'boolean') target.vectorAutoEnabled = value
      break
    case 'vectorDocsThreshold':
      if (typeof value === 'number' && Number.isInteger(value) && value >= 0) target.vectorDocsThreshold = value
      break
    case 'vectorCharsThreshold':
      if (typeof value === 'number' && Number.isInteger(value) && value >= 0) target.vectorCharsThreshold = value
      break
    case 'visionAutoOnUpload':
      if (typeof value === 'boolean') target.visionAutoOnUpload = value
      break
    case 'pdfVisionEnabled':
      if (typeof value === 'boolean') target.pdfVisionEnabled = value
      break
    case 'pdfVisionMaxPages':
      if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 200) {
        target.pdfVisionMaxPages = value
      }
      break
    case 'audioListenEnabled':
      if (typeof value === 'boolean') target.audioListenEnabled = value
      break
    case 'audioMaxMb':
      if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 500) {
        target.audioMaxMb = value
      }
      break
    case 'visionModel':
      if (typeof value === 'string') {
        const trimmed = value.trim()
        if (trimmed === '') target.visionModel = defaults.visionModel
        else if (trimmed.length <= MAX_MODEL_SETTING_CHARS) target.visionModel = trimmed
      }
      break
    case 'listenModel':
      if (typeof value === 'string') {
        const trimmed = value.trim()
        if (trimmed === '') target.listenModel = defaults.listenModel
        else if (trimmed.length <= MAX_MODEL_SETTING_CHARS) target.listenModel = trimmed
      }
      break
    case 'vectorEngineMode':
      if (isVectorEngineMode(value)) target.vectorEngineMode = value
      break
    case 'eg2Topology':
      if (isEg2Topology(value)) target.eg2Topology = value
      break
    case 'eg2IngestStrategy':
      if (isEg2IngestStrategy(value)) target.eg2IngestStrategy = value
      break
    case 'eg2Enabled':
      if (typeof value === 'boolean') target.eg2Enabled = value
      break
    case 'eg2TextUrl':
      if (typeof value === 'string') {
        const trimmed = value.trim()
        if (trimmed === '') target.eg2TextUrl = defaults.eg2TextUrl
        else if (trimmed.length <= MAX_SETTING_URL_CHARS && isValidSettingUrl(trimmed)) target.eg2TextUrl = trimmed
      }
      break
    case 'eg2MultimodalUrl':
      if (typeof value === 'string') {
        const trimmed = value.trim()
        if (trimmed === '') target.eg2MultimodalUrl = defaults.eg2MultimodalUrl
        else if (trimmed.length <= MAX_SETTING_URL_CHARS && isValidSettingUrl(trimmed)) {
          target.eg2MultimodalUrl = trimmed
        }
      }
      break
    case 'eg2ApiKey':
      if (typeof value === 'string') {
        const trimmed = value.trim()
        if (trimmed.length <= MAX_SETTING_API_KEY_CHARS) target.eg2ApiKey = trimmed
      }
      break
    case 'eg2DirectMultimodalIndex':
      if (typeof value === 'boolean') target.eg2DirectMultimodalIndex = value
      break
    case 'eg2FallbackTranscribeOnOffline':
      if (typeof value === 'boolean') target.eg2FallbackTranscribeOnOffline = value
      break
    case 'eg2PreferLocalForQuery':
      if (typeof value === 'boolean') target.eg2PreferLocalForQuery = value
      break
    case 'eg2MultimodalDistanceThreshold':
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1) {
        target.eg2MultimodalDistanceThreshold = value
      }
      break
    case 'eg2MultimodalMaxSlots':
      if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 10) {
        target.eg2MultimodalMaxSlots = value
      }
      break
    default:
      break
  }
}

/**
 * Detect an explicit `exact` switch exposed by the host vector service/store.
 * Returns null when the host does not expose it (never a hardcoded claim).
 */
export function detectVectorExact(value: unknown, depth = 0): boolean | null {
  if (depth > 3 || typeof value !== 'object' || value === null) return null
  const direct = readField(value, 'exact')
  if (typeof direct === 'boolean') return direct
  for (const key of ['config', 'options', 'metadata', 'meta', 'settings', 'backend', 'store']) {
    const nested: unknown = readField(value, key)
    if (typeof nested === 'object' && nested !== null) {
      const detected = detectVectorExact(nested, depth + 1)
      if (detected !== null) return detected
    }
  }
  return null
}

/** Default-settings vector threshold check (`>=`, 0 disables a gate). */
export function isIndexThresholdMet(docCount: number, totalChars: number): boolean {
  return settingsThresholdsMet(docCount, totalChars, KB_SETTINGS_DEFAULTS)
}

/** Half-open validity interval: `effective_from <= as_of < effective_until`. */
export function isWithinValidity(
  effectiveFrom: string | null | undefined,
  effectiveUntil: string | null | undefined,
  asOf: string | null | undefined
): boolean {
  if (asOf === undefined || asOf === null || asOf === '') return true
  if (effectiveFrom !== undefined && effectiveFrom !== null && effectiveFrom !== '' && !(effectiveFrom <= asOf)) {
    return false
  }
  if (effectiveUntil !== undefined && effectiveUntil !== null && effectiveUntil !== '' && !(asOf < effectiveUntil)) {
    return false
  }
  return true
}

export function clampSearchK(value: unknown): number {
  const requested = Number(value ?? SEARCH_K_MIN)
  return Math.min(SEARCH_K_MAX, Math.max(SEARCH_K_MIN, Math.trunc(Number.isFinite(requested) ? requested : SEARCH_K_MIN)))
}

function clampMultiSearchK(value: unknown): number {
  const requested = Number(value ?? SEARCH_K_MIN)
  return Math.min(SEARCH_MULTI_K_MAX, Math.max(SEARCH_K_MIN, Math.trunc(Number.isFinite(requested) ? requested : SEARCH_K_MIN)))
}

function dedupeKbIds(kbIds: readonly string[]): string[] {
  const ids: string[] = []
  const seen = new Set<string>()
  for (const raw of kbIds) {
    if (typeof raw !== 'string') continue
    const id = raw.trim()
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
    if (ids.length >= MAX_CROSS_KB_SEARCH) break
  }
  return ids
}

/** Deterministic canonical order: RRF score desc, then kbId, docId, chunkIndex, chunkId. */
function compareCanonicalHits(left: KbSearchHit, right: KbSearchHit): number {
  return (
    right.rrfScore - left.rrfScore ||
    left.kbId.localeCompare(right.kbId) ||
    left.docId.localeCompare(right.docId) ||
    left.chunkIndex - right.chunkIndex ||
    left.chunkId.localeCompare(right.chunkId)
  )
}

interface KbCandidateHit {
  hit: KbSearchHit
  /** Long chunk text clipped for reranking; never exposed in public hits. */
  rerankText: string
  /** Pure direct visual candidate excluded from text reranking and guarded by threshold/slots. */
  pureVisual: boolean
}

interface KbRerankCandidate extends KbSearchHit {
  content: string
}

function remapRerankedHits(
  candidates: readonly KbCandidateHit[],
  reranked: readonly RerankedHit<KbRerankCandidate>[]
): KbSearchHit[] {
  const byChunkId = new Map<string, KbSearchHit>()
  for (const candidate of candidates) byChunkId.set(candidate.hit.chunkId, candidate.hit)
  const out: KbSearchHit[] = []
  for (const entry of reranked) {
    const base = byChunkId.get(entry.chunkId)
    if (base === undefined) continue
    out.push(entry.rerankScore === undefined ? base : { ...base, rerankScore: entry.rerankScore })
  }
  return out
}

/** Fallback ordering for multi-KB search when rerank is disabled or fails. */
function orderFallbackMultiHits(
  candidates: readonly KbCandidateHit[],
  terms: readonly string[],
  k: number
): KbSearchHit[] {
  const need = probeCoverageNeed(terms.length)
  const gated = terms.length > 1
    ? candidates.filter((candidate) => {
        const hit = candidate.hit
        return (hit.bm25MatchedTerms ?? 0) >= need || hit.vectorRank !== null
      })
    : candidates
  const ordered = [...gated].sort((left, right) => {
    const lh = left.hit
    const rh = right.hit
    const leftDual = lh.bm25Rank !== null && lh.vectorRank !== null ? 1 : 0
    const rightDual = rh.bm25Rank !== null && rh.vectorRank !== null ? 1 : 0
    return (
      rh.rrfScore - lh.rrfScore ||
      rightDual - leftDual ||
      (rh.bm25MatchedTerms ?? 0) - (lh.bm25MatchedTerms ?? 0) ||
      lh.kbId.localeCompare(rh.kbId) ||
      lh.docId.localeCompare(rh.docId) ||
      lh.chunkIndex - rh.chunkIndex ||
      lh.chunkId.localeCompare(rh.chunkId)
    )
  })
  return ordered.slice(0, k).map((candidate) => candidate.hit)
}

export function chunkIdFromVectorId(kbId: string, vectorId: string): string | undefined {
  const prefix = `kb:${kbId}:`
  if (!vectorId.startsWith(prefix)) return undefined
  const chunkId = vectorId.slice(prefix.length)
  return chunkId === '' ? undefined : chunkId
}

function clipText(text: string, max: number): string {
  if (text.length <= max) return text
  return max > 1 ? `${text.slice(0, max - 1)}…` : text.slice(0, max)
}

/** Search snippet keeps the stored chunk body clean while surfacing anchored image notes. */
function hitSnippet(body: string, anchor: AnchorInfo | undefined): string {
  const note = anchor?.note ?? ''
  if (note === '') return clipText(body, MAX_SNIPPET_CHARS)
  const cappedNote = clipText(note, MAX_SNIPPET_CHARS)
  if (body === '' || cappedNote.length >= MAX_SNIPPET_CHARS) return cappedNote
  const room = MAX_SNIPPET_CHARS - cappedNote.length - 1
  if (room <= 1) return cappedNote
  return `${clipText(body, room)}\n${cappedNote}`
}

/** Canonical blob-less text reconstruction shared by editable reads and legacy byte_size repair. */
function reconstructChunkText(chunks: readonly KbChunkRow[]): string {
  return chunks.map((chunk) => chunk.content).join('\n\n')
}

/** UTF-8 byte length of the canonical `'\n\n'` chunk join without materializing the joined string. */
function reconstructedChunkByteLength(chunks: readonly KbChunkRow[]): number {
  let total = 0
  let allEmpty = true
  for (const chunk of chunks) {
    if (chunk.content.length > 0) allEmpty = false
    total += Buffer.byteLength(chunk.content, 'utf8')
  }
  if (allEmpty) return 0
  return total + 2 * Math.max(0, chunks.length - 1)
}

function normalizeDateField(value: string | null | undefined, field: string): string | null {
  if (value === undefined || value === null || value === '') return null
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) {
    throw new InvalidArgumentError(`${field} must be YYYY-MM-DD`)
  }
  return value
}

/**
 * Resolve 1-based `[[kb-img:N]]` placeholders into prepared image asset ids, then append
 * any prepared image token not already referenced (with its caption block).
 */
function composeImagePlaceholders(content: string, images: readonly PreparedTextImage[]): string {
  let composed = replaceImageTokens(content, (token) => {
    if (!/^[1-9]\d*$/u.test(token.assetId)) return token.raw
    const index = Number(token.assetId)
    if (!Number.isSafeInteger(index) || index < 1 || index > images.length) return token.raw
    const image = images[index - 1]
    if (image === undefined) return token.raw
    return renderImageToken(image.assetId, token.spec) ?? token.raw
  })
  const referenced = new Set(extractImagePlaceholders(composed))
  for (const image of images) {
    if (referenced.has(image.assetId)) continue
    const token = renderImageToken(image.assetId) ?? `[[kb-img:${image.assetId}]]`
    const block = image.caption === '' ? token : `${token}\n\n${image.caption}`
    composed = composed.trim() === '' ? block : `${composed.replace(/\s+$/u, '')}\n\n${block}`
  }
  return composed
}

/** Append markdown content at the end, or directly under a matching heading section. */
function appendMarkdownContent(existing: string, addition: string, section: string | undefined): string {
  const block = addition.trim()
  const separatorFor = (base: string): string => {
    if (base === '') return block
    if (base.endsWith('\n\n')) return `${base}${block}`
    if (base.endsWith('\n')) return `${base}\n${block}`
    return `${base}\n\n${block}`
  }
  const wanted = section?.trim().toLowerCase() ?? ''
  if (wanted === '') return separatorFor(existing)
  const lines = existing.split('\n')
  let start = -1
  let level = 0
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/u.exec(lines[index] ?? '')
    if (match === null) continue
    if ((match[2] ?? '').trim().toLowerCase() !== wanted) continue
    start = index
    level = (match[1] ?? '').length
    break
  }
  if (start === -1) return separatorFor(existing)
  let insertAt = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    const match = /^(#{1,6})\s+/u.exec(lines[index] ?? '')
    if (match === null) continue
    if ((match[1] ?? '').length <= level) {
      insertAt = index
      break
    }
  }
  const before = lines.slice(0, insertAt).join('\n').replace(/\s+$/u, '')
  const after = lines.slice(insertAt).join('\n').replace(/^\s+/u, '')
  if (after === '') return `${before}\n\n${block}`
  return `${before}\n\n${block}\n\n${after}`
}

function mergeRedactionCounts(...groups: readonly (readonly RedactionCount[])[]): RedactionCount[] {
  const counts = new Map<string, number>()
  for (const group of groups) {
    for (const entry of group) counts.set(entry.type, (counts.get(entry.type) ?? 0) + entry.count)
  }
  return [...counts.entries()].map(([type, count]) => ({ type, count }))
}

function obsidianExportFileName(doc: KbDocumentRow): string {
  const clean = (value: string): string =>
    value.replace(/[\\/\u0000-\u001f\u007f]/gu, '_').trim()
  const base = clean(doc.file_name)
  if (base !== '') {
    if (/\.(?:md|markdown)$/iu.test(base)) return base.replace(/\.markdown$/iu, '.md')
    const stem = base.replace(/\.[^./]+$/u, '')
    if (stem !== '') return `${stem}.md`
  }
  const title = clean(doc.title)
  return `${title === '' ? doc.id : title}.md`
}

function buildMetaJson(extra: Record<string, unknown>, counts: readonly RedactionCount[], base: Record<string, unknown> = {}): string {
  const merged: Record<string, unknown> = {
    ...base,
    ...extra,
    ...(counts.length === 0
      ? {}
      : { redactionAudit: { redacted: true, counts: mergeRedactionCounts(counts) } })
  }
  const json = JSON.stringify(merged)
  if (new TextEncoder().encode(json).byteLength > MAX_META_BYTES) {
    throw new InvalidArgumentError(`meta exceeds ${MAX_META_BYTES} bytes`)
  }
  return json
}

function validateTextLength(value: string, max: number, field: string): void {
  if (value.length > max) throw new InvalidArgumentError(`${field} exceeds ${max} characters`)
}

function normalizeKbEmbeddingDim(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  const dim = Number(value)
  if (!Number.isInteger(dim) || dim < 1 || dim > MAX_KB_EMBEDDING_DIM) {
    throw new InvalidArgumentError(`embeddingDim must be an integer between 1 and ${MAX_KB_EMBEDDING_DIM}`)
  }
  return dim
}

function readVisionMetaOf(doc: KbDocumentRow): KbVisionMeta | undefined {
  return readVisionMeta(parseMetaJson(doc.meta_json))
}

function readAudioMetaOf(doc: KbDocumentRow): KbAudioMeta | undefined {
  return readAudioMeta(parseMetaJson(doc.meta_json))
}

function hasVisionContent(meta: Pick<KbVisionMeta, 'description' | 'ocrText'> | undefined): boolean {
  if (meta === undefined) return false
  return meta.description.trim() !== '' || (meta.ocrText ?? '').trim() !== ''
}

function hasAudioContent(meta: Pick<KbAudioMeta, 'transcript'> | undefined): boolean {
  if (meta === undefined) return false
  return meta.transcript.trim() !== ''
}

function isNodeBOfflineError(error: unknown): boolean {
  return (
    error instanceof Eg2EmbedError &&
    (error.code === 'EG2_MULTIMODAL_NODE_OFFLINE' ||
      error.code === 'EG2_TIMEOUT' ||
      error.code === 'EG2_DISABLED')
  )
}

/**
 * Direct multimodal media without any recognized text (vision description/ocr or transcript
 * are empty). Status (`untranscribed`, `failed`, `pending`) must not change eligibility:
 * failed direct media still needs on-demand retry, needsTranscribe hints and visual guarding.
 */
function isUntranscribedDirectMedia(doc: KbDocumentRow): boolean {
  if (doc.kind !== 'image' && doc.kind !== 'audio') return false
  const meta = metaObject(doc.meta_json)
  if (meta['directMultimodal'] !== true) return false
  if (doc.kind === 'image') return !hasVisionContent(readVisionMeta(meta))
  return !hasAudioContent(readAudioMeta(meta))
}

/** Pure visual candidate: direct native multimodal media with no recognized text content. */
function isPureMultimodalDoc(doc: KbDocumentRow, payloadMatchSource: unknown): boolean {
  if (isInlineImageAsset(doc)) return false
  if (doc.kind !== 'image' && doc.kind !== 'audio') return false
  const meta = metaObject(doc.meta_json)
  const marker =
    meta['directMultimodal'] === true ||
    meta['embedMode'] === 'native_multimodal' ||
    payloadMatchSource === 'multimodal_vector'
  if (!marker) return false
  if (doc.kind === 'image') return !hasVisionContent(readVisionMeta(meta))
  return !hasAudioContent(readAudioMeta(meta))
}

/** True when an inline child image still needs a direct combined multimodal embedding. */
function inlineChildNeedsDirect(doc: KbDocumentRow): boolean {
  if (doc.kind !== 'image' || doc.parent_doc_id === null || doc.parent_doc_id === '') return false
  if (doc.storage_id === '') return false
  const meta = metaObject(doc.meta_json)
  const vision = readVisionMeta(meta)
  if (hasVisionContent(vision)) return false
  return (
    meta['directMultimodal'] === true ||
    vision?.status === 'untranscribed' ||
    vision?.status === 'failed' ||
    vision === undefined
  )
}

function validateEmbeddingVectors(raw: unknown, expectedCount: number): number[][] {
  if (!Array.isArray(raw) || raw.length !== expectedCount) {
    throw new Error('embedding count mismatch')
  }
  const out: number[][] = []
  for (const item of raw) {
    if (!Array.isArray(item) || item.length === 0) throw new Error('invalid embedding vector')
    const vector: number[] = []
    for (const value of item) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error('embedding vector must contain finite numbers')
      }
      vector.push(value)
    }
    out.push(vector)
  }
  return out
}

function validateQueryMedia(raw: unknown, field: 'queryImage' | 'queryAudio'): KbEmbedMedia | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) throw new InvalidArgumentError(`${field} must contain bytes and mime`)
  const bytes = raw['bytes']
  const mimeRaw = raw['mime']
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw new InvalidArgumentError(`${field}.bytes must be a non-empty Uint8Array`)
  }
  if (bytes.byteLength > MAX_QUERY_MEDIA_BYTES) {
    throw new InvalidArgumentError(`${field}.bytes exceeds ${MAX_QUERY_MEDIA_BYTES} bytes`)
  }
  if (typeof mimeRaw !== 'string') throw new InvalidArgumentError(`${field}.mime must be a string`)
  const mime = mimeRaw.trim()
  if (mime === '' || mime.length > 127 || !MIME_SETTING_PATTERN.test(mime)) {
    throw new InvalidArgumentError(`${field}.mime is invalid`)
  }
  return { bytes, mime }
}

function sanitizeMimeType(raw: string): string {
  const trimmed = raw.trim().toLowerCase()
  if (trimmed === '' || trimmed.length > 127 || !MIME_TOKEN_PATTERN.test(trimmed)) return ''
  return trimmed
}

function documentFileMime(doc: KbDocumentRow): string {
  const explicit = sanitizeMimeType(doc.mime)
  if (explicit !== '') return explicit
  const ext = extensionOf(doc.file_name) || (doc.kind === 'pdf' ? 'pdf' : '')
  if (ext !== '') {
    const inferred = mimeForExtension(ext)
    if (inferred !== 'application/octet-stream') return inferred
  }
  return doc.kind === 'pdf' ? 'application/pdf' : 'application/octet-stream'
}

function documentFileName(doc: KbDocumentRow): string {
  const raw = doc.file_name.trim() !== '' ? doc.file_name.trim() : doc.title.trim()
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/gu, '').trim()
  return cleaned !== '' ? cleaned : `${doc.id}.bin`
}

/** True when `latest` still points at the exact blob/status snapshot a PDF job started with. */
function sameVisionDocIdentity(snapshot: KbDocumentRow, latest: KbDocumentRow): boolean {
  return (
    latest.id === snapshot.id &&
    latest.kb_id === snapshot.kb_id &&
    snapshot.kind === 'pdf' &&
    latest.kind === 'pdf' &&
    latest.status === snapshot.status &&
    latest.storage_id === snapshot.storage_id &&
    latest.content_sha256 === snapshot.content_sha256
  )
}

/** Redact + map vision failures to a concise user-facing reason (never raw provider errors). */
function friendlyVisionFailure(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const safe = redactAndClip(raw, MAX_TRANSCRIBE_ERROR_CHARS)
  if (safe !== '' && /[\u3400-\u9fff]/u.test(safe)) return safe
  if (/timed? ?out/iu.test(safe)) return '视觉模型调用超时，请稍后重试。'
  if (/unavailable/iu.test(safe)) return '视觉模型服务不可用，请检查 @vision 配置。'
  return PDF_VISION_GENERIC_FAILURE_MESSAGE
}

function visionMetaOf(fields: {
  description: string
  ocrText?: string | undefined
  tags?: readonly string[] | undefined
  source: KbVisionMeta['source']
  status: KbVisionMeta['status']
  updatedAt: number
  model?: string | undefined
  error?: string | undefined
}): KbVisionMeta {
  return {
    description: fields.description,
    ...(fields.ocrText === undefined || fields.ocrText === '' ? {} : { ocrText: fields.ocrText }),
    ...(fields.tags === undefined || fields.tags.length === 0 ? {} : { tags: [...fields.tags] }),
    source: fields.source,
    ...(fields.model === undefined || fields.model === '' ? {} : { model: fields.model }),
    status: fields.status,
    updatedAt: fields.updatedAt,
    ...(fields.error === undefined || fields.error === '' ? {} : { error: fields.error })
  }
}

function audioMetaOf(fields: {
  transcript: string
  summary?: string | undefined
  tags?: readonly string[] | undefined
  durationSec?: number | undefined
  source: KbAudioMeta['source']
  status: KbAudioMeta['status']
  updatedAt: number
  model?: string | undefined
  error?: string | undefined
}): KbAudioMeta {
  return {
    transcript: fields.transcript,
    ...(fields.summary === undefined || fields.summary === '' ? {} : { summary: fields.summary }),
    ...(fields.tags === undefined || fields.tags.length === 0 ? {} : { tags: [...fields.tags] }),
    ...(typeof fields.durationSec === 'number' && Number.isFinite(fields.durationSec)
      ? { durationSec: fields.durationSec }
      : {}),
    source: fields.source,
    ...(fields.model === undefined || fields.model === '' ? {} : { model: fields.model }),
    status: fields.status,
    updatedAt: fields.updatedAt,
    ...(fields.error === undefined || fields.error === '' ? {} : { error: fields.error })
  }
}

/** Validate + redact a manual/agent multimodal text field; omitted fields return undefined. */
function prepareMediaText(value: unknown, max: number, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new InvalidArgumentError(`${field} must be a string`)
  const trimmed = value.trim()
  validateTextLength(trimmed, max, field)
  if (trimmed === '') return ''
  return redactSecrets(trimmed).text
}

/** Clip + redact an untrusted model output field without rejecting the job. */
function redactAndClip(value: string, max: number): string {
  const redacted = redactSecrets(value.trim()).text.trim()
  return redacted.length > max ? redacted.slice(0, max) : redacted
}

function roundTimingMs(value: number): number {
  return Math.round(Math.max(0, value) * 1000) / 1000
}

function createIngestClock(): IngestPhaseClock {
  return { parseMs: 0, chunkMs: 0, dbWriteMs: 0, bm25Ms: 0 }
}

function finalizeIngestTimings(clock: IngestPhaseClock, startedAt: number): KbIngestTimings {
  return {
    parseMs: roundTimingMs(clock.parseMs),
    chunkMs: roundTimingMs(clock.chunkMs),
    dbWriteMs: roundTimingMs(clock.dbWriteMs),
    bm25Ms: roundTimingMs(clock.bm25Ms),
    totalMs: roundTimingMs(performance.now() - startedAt)
  }
}

type IngestPhaseKey = keyof IngestPhaseClock

async function measureIngestPhase<T>(
  clock: IngestPhaseClock | undefined,
  phase: IngestPhaseKey,
  fn: () => Promise<T>
): Promise<T> {
  if (clock === undefined) return fn()
  const startedAt = performance.now()
  try {
    return await fn()
  } finally {
    clock[phase] += performance.now() - startedAt
  }
}

function measureIngestPhaseSync<T>(
  clock: IngestPhaseClock | undefined,
  phase: IngestPhaseKey,
  fn: () => T
): T {
  if (clock === undefined) return fn()
  const startedAt = performance.now()
  try {
    return fn()
  } finally {
    clock[phase] += performance.now() - startedAt
  }
}

function buildSearchDiagnostics(input: {
  startedAt: number
  indexLoadMs: number
  timings: { bm25Ms: number; embedMs: number; vectorMs: number; rerankMs: number }
  counts: { bm25: number; vector: number; fused: number }
  returned: number
  rerankDegraded?: boolean | undefined
  rerankReason?: string | undefined
}): KbSearchDiagnostics {
  const rerankDegraded = input.rerankDegraded === true
  const rerankReason = rerankDegraded ? (input.rerankReason ?? 'degraded') : undefined
  return {
    timings: {
      indexLoadMs: roundTimingMs(input.indexLoadMs),
      bm25Ms: roundTimingMs(input.timings.bm25Ms),
      embedMs: roundTimingMs(input.timings.embedMs),
      vectorMs: roundTimingMs(input.timings.vectorMs),
      rerankMs: roundTimingMs(input.timings.rerankMs),
      totalMs: roundTimingMs(performance.now() - input.startedAt)
    },
    candidates: {
      bm25: input.counts.bm25,
      vector: input.counts.vector,
      fused: input.counts.fused,
      returned: input.returned
    },
    ...(rerankDegraded ? { rerankDegraded: true } : {}),
    ...(rerankReason === undefined ? {} : { rerankReason })
  }
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function jsonByteLength(value: unknown): number {
  const json = JSON.stringify(value)
  if (json === undefined) return 0
  return new TextEncoder().encode(json).byteLength
}

function readEnrichmentRecords(meta: Record<string, unknown>): Record<string, EnrichmentRecord> {
  const raw = meta['enrichments']
  if (!isRecord(raw)) return {}
  const out: Record<string, EnrichmentRecord> = {}
  for (const [id, value] of Object.entries(raw)) {
    if (!isRecord(value)) continue
    const contentSha = typeof value['contentSha'] === 'string' ? value['contentSha'] : undefined
    const summary = typeof value['summary'] === 'string' ? value['summary'] : undefined
    const updatedAt =
      typeof value['updatedAt'] === 'number' && Number.isFinite(value['updatedAt'])
        ? value['updatedAt']
        : undefined
    const nested = isRecord(value['meta']) ? value['meta'] : undefined
    out[id] = { contentSha, summary, meta: nested, updatedAt }
  }
  return out
}

function sanitizeJsonValue(
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
  budget: { chars: number }
): unknown {
  if (value === null) return null
  if (typeof value === 'string') {
    const bounded = value.length > MAX_ENRICHER_META_STRING * 2
      ? value.slice(0, MAX_ENRICHER_META_STRING * 2)
      : value
    const redacted = redactSecrets(bounded).text
    const clipped = redacted.length > MAX_ENRICHER_META_STRING ? redacted.slice(0, MAX_ENRICHER_META_STRING) : redacted
    budget.chars += clipped.length
    if (budget.chars > MAX_ENRICHER_META_CHARS) return undefined
    return clipped
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'boolean') return value
  if (typeof value !== 'object') return undefined
  if (depth >= MAX_ENRICHER_META_DEPTH) return undefined
  if (seen.has(value)) return undefined
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      const out: unknown[] = []
      for (const item of value.slice(0, MAX_ENRICHER_META_ARRAY)) {
        const sanitized = sanitizeJsonValue(item, depth + 1, seen, budget)
        if (sanitized !== undefined) out.push(sanitized)
      }
      return out
    }
    if (!isRecord(value)) return undefined
    const record = value
    const out: Record<string, unknown> = {}
    let keys = 0
    for (const key of Object.keys(record)) {
      if (keys >= MAX_ENRICHER_META_KEYS) break
      if (RESERVED_META_KEYS.has(key)) continue
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
      if (key.length === 0 || key.length > 64) continue
      const sanitized = sanitizeJsonValue(record[key], depth + 1, seen, budget)
      if (sanitized === undefined) continue
      out[key] = sanitized
      keys += 1
    }
    return out
  } finally {
    seen.delete(value)
  }
}

function sanitizeEnrichmentMeta(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined
  const sanitized = sanitizeJsonValue(raw, 0, new WeakSet<object>(), { chars: 0 })
  if (!isRecord(sanitized)) return undefined
  if (jsonByteLength(sanitized) > MAX_ENRICHER_META_BYTES) return undefined
  return sanitized
}

function sanitizeEnricherTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const limit = Math.min(raw.length, 256)
  for (let index = 0; index < limit; index += 1) {
    const item: unknown = raw[index]
    if (typeof item !== 'string') continue
    const redacted = redactSecrets(item.trim()).text.trim()
    if (redacted === '') continue
    const tag = redacted.length > MAX_TAG_CHARS ? redacted.slice(0, MAX_TAG_CHARS) : redacted
    if (out.includes(tag)) continue
    out.push(tag)
    if (out.length >= MAX_TAGS) break
  }
  return out
}

function enrichmentSize(baseMeta: Record<string, unknown>, enrichments: Record<string, EnrichmentRecord>): number {
  return jsonByteLength({ ...baseMeta, enrichments })
}

/** Bound enrichment metadata so the persisted meta_json never exceeds MAX_META_BYTES. */
function fitEnrichments(
  baseMeta: Record<string, unknown>,
  source: Record<string, EnrichmentRecord>
): Record<string, EnrichmentRecord> {
  const budget = MAX_META_BYTES - 1024
  const current: Record<string, EnrichmentRecord> = {}
  for (const [id, record] of Object.entries(source)) {
    const summary = record.summary === undefined
      ? undefined
      : clipText(record.summary, MAX_ENRICHER_SUMMARY_CHARS)
    current[id] = { ...record, summary }
  }
  if (enrichmentSize(baseMeta, current) <= budget) return current
  const withMeta = Object.keys(current)
    .filter((id) => current[id]?.meta !== undefined)
    .sort((left, right) => jsonByteLength(current[right]?.meta) - jsonByteLength(current[left]?.meta))
  for (const id of withMeta) {
    const record = current[id]
    if (record === undefined) continue
    current[id] = { ...record, meta: undefined }
    if (enrichmentSize(baseMeta, current) <= budget) return current
  }
  const ids = Object.keys(current).sort(
    (left, right) => (current[left]?.updatedAt ?? 0) - (current[right]?.updatedAt ?? 0)
  )
  for (const id of ids) {
    const record = current[id]
    if (record === undefined || record.summary === undefined) continue
    current[id] = { ...record, summary: undefined }
    if (enrichmentSize(baseMeta, current) <= budget) return current
  }
  for (const id of ids) {
    delete current[id]
    if (enrichmentSize(baseMeta, current) <= budget) return current
  }
  return current
}

function validateExtractedDocument(raw: unknown): ParsedDocument {
  if (!isRecord(raw)) throw new Error('提取器返回了无效结果')
  const statusRaw = raw['status']
  if (
    statusRaw !== 'completed' &&
    statusRaw !== 'failed' &&
    statusRaw !== 'pending_transcribe'
  ) {
    throw new Error('提取器返回的文档状态无效')
  }
  const kindRaw = raw['kind']
  if (kindRaw !== 'text' && kindRaw !== 'image' && kindRaw !== 'pdf' && kindRaw !== 'audio') {
    throw new Error('提取器返回的文档类型无效')
  }
  const mimeRaw = raw['mime']
  if (typeof mimeRaw !== 'string' || mimeRaw.trim() === '' || mimeRaw.length > 255) {
    throw new Error('提取器返回的 MIME 类型无效')
  }
  const contentRaw = raw['content']
  if (contentRaw !== undefined && typeof contentRaw !== 'string') {
    throw new Error('提取器返回的内容无效')
  }
  if (typeof contentRaw === 'string' && contentRaw.length > MAX_INGEST_TEXT_CHARS) {
    throw new Error(`提取内容超过 ${MAX_INGEST_TEXT_CHARS} 字符上限`)
  }
  const parsed: ParsedDocument = {
    status: statusRaw,
    kind: kindRaw,
    mime: mimeRaw.trim(),
    ...(contentRaw === undefined ? {} : { content: contentRaw })
  }
  const pageCount = raw['pageCount']
  if (pageCount !== undefined) {
    if (typeof pageCount !== 'number' || !Number.isInteger(pageCount) || pageCount < 0) {
      throw new Error('提取器返回的页数无效')
    }
    parsed.pageCount = pageCount
  }
  const pdfType = raw['pdfType']
  if (pdfType !== undefined) {
    if (pdfType !== 'TextBased' && pdfType !== 'Scanned' && pdfType !== 'ImageBased' && pdfType !== 'Mixed') {
      throw new Error('提取器返回的 PDF 类型无效')
    }
    parsed.pdfType = pdfType
  }
  const pagesNeedingOcr = raw['pagesNeedingOcr']
  if (pagesNeedingOcr !== undefined) {
    if (
      !Array.isArray(pagesNeedingOcr) ||
      pagesNeedingOcr.length > 10_000 ||
      !pagesNeedingOcr.every((page) => typeof page === 'number' && Number.isInteger(page) && page >= 0)
    ) {
      throw new Error('提取器返回的 OCR 页码无效')
    }
    parsed.pagesNeedingOcr = pagesNeedingOcr
  }
  const docDate = raw['docDate']
  if (docDate !== undefined) {
    if (docDate !== null && typeof docDate !== 'string') {
      throw new Error('提取器返回的日期无效')
    }
    parsed.docDate = docDate
  }
  const errorMessage = raw['errorMessage']
  if (errorMessage !== undefined) {
    if (typeof errorMessage !== 'string') throw new Error('提取器返回的错误信息无效')
    parsed.errorMessage = errorMessage
  }
  return parsed
}

async function runBoundedExtensionCall<T>(
  task: (signal: AbortSignal) => Promise<T> | T,
  timeoutMs: number,
  externalSignal: AbortSignal | undefined,
  controller: AbortController,
  label: string
): Promise<T> {
  if (externalSignal?.aborted === true || controller.signal.aborted) {
    controller.abort()
    throw abortError()
  }
  const aborted = Promise.withResolvers<never>()
  const timeoutError = new Error(`${label} timed out after ${timeoutMs}ms`)
  timeoutError.name = 'TimeoutError'
  const onExternalAbort = (): void => {
    aborted.reject(abortError())
    controller.abort()
  }
  const onControllerAbort = (): void => {
    aborted.reject(abortError())
  }
  const onTimeout = (): void => {
    aborted.reject(timeoutError)
    controller.abort()
  }
  const timer = setTimeout(onTimeout, timeoutMs)
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true })
  controller.signal.addEventListener('abort', onControllerAbort, { once: true })
  const cleanup = (): void => {
    clearTimeout(timer)
    externalSignal?.removeEventListener('abort', onExternalAbort)
    controller.signal.removeEventListener('abort', onControllerAbort)
  }
  let work: Promise<T>
  try {
    work = Promise.resolve(task(controller.signal))
  } catch (error) {
    cleanup()
    throw error
  }
  work.catch(() => undefined)
  try {
    return await Promise.race([work, aborted.promise])
  } finally {
    cleanup()
  }
}

function isCustomExtractorDoc(doc: KbDocumentRow): boolean {
  const marker = parseMetaJson(doc.meta_json)['customExtractor']
  return typeof marker === 'string' && marker !== ''
}

/**
 * Hash of the canonical text that `readEnricherContent` will return after the
 * content is persisted: standard text reads back from its blob, while custom
 * extractor and PDF documents read back from their chunk rows.
 */
function canonicalEnricherContentHash(doc: KbDocumentRow, content: string): string {
  const normalized = redactSecrets(content.replace(/\r\n?/gu, '\n')).text
  if (doc.kind === 'text' && !isCustomExtractorDoc(doc)) return sha256Hex(normalized)
  const chunked = chunkDocument({
    title: doc.title,
    content: normalized,
    docDate: doc.doc_date,
    fileName: doc.file_name
  })
  return sha256Hex(chunked.chunks.map((chunk) => chunk.content).join('\n\n'))
}

function uploadMimeFor(fileName: string, sourceMime: string | undefined): string {
  const rawMime = (sourceMime ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  if (rawMime !== '') return rawMime
  return mimeForExtension(extensionOf(fileName))
}

function resolveCustomUpload(
  fileName: string,
  bytes: Uint8Array,
  extractor: RegisteredExtractor,
  requireExtMatch: boolean
): ResolvedCustomUpload {
  const safeName = assertSafeRelativePath(fileName)
  const baseName = safeName.includes('/') ? (safeName.split('/').pop() ?? safeName) : safeName
  const lowerName = baseName.toLowerCase()
  if (
    lowerName === '.env' ||
    lowerName.startsWith('.env.') ||
    lowerName === '.netrc' ||
    lowerName === '.npmrc' ||
    lowerName === '.pypirc' ||
    lowerName === '.git-credentials' ||
    /\.(?:pem|key|p12|pfx|jks|keystore|ppk|kdbx)$/u.test(lowerName) ||
    /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/u.test(lowerName)
  ) {
    throw new SecurityError('UNSUPPORTED_TYPE', `credential files are not allowed: ${baseName}`)
  }
  const ext = extensionOf(baseName)
  if (requireExtMatch && (ext === '' || !extractor.exts.includes(ext))) {
    throw new SecurityError('UNSUPPORTED_TYPE', `unsupported file type: .${ext || '(none)'}`)
  }
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw new SecurityError('EMPTY_FILE', 'file is empty')
  }
  if (bytes.byteLength > MAX_UPLOAD_BYTES) {
    throw new SecurityError('FILE_TOO_LARGE', `file exceeds ${MAX_UPLOAD_BYTES} bytes`)
  }
  const mime = extractor.mimes[0] ?? 'application/octet-stream'
  return { fileName: baseName, ext, mime, kind: 'text', magic: 'unknown' }
}

function cloneEnricherMeta(meta: Record<string, unknown>): Record<string, unknown> {
  try {
    const raw = JSON.stringify(meta)
    if (raw === undefined) return {}
    const parsed: unknown = JSON.parse(raw)
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function validateEnricherOutput(raw: unknown, doc: KbDocumentRow): ParsedEnricherOutput | undefined {
  if (raw === undefined) {
    return { content: undefined, tags: [], summary: undefined, meta: undefined }
  }
  if (!isRecord(raw)) return undefined
  let content: string | undefined
  const rawContent = raw['content']
  if (
    rawContent !== undefined &&
    typeof rawContent === 'string' &&
    rawContent.length <= MAX_INGEST_TEXT_CHARS
  ) {
    const normalized = redactSecrets(rawContent.replace(/\r\n?/gu, '\n')).text
    const isParentText = (doc.kind === 'text' || doc.kind === 'pdf') &&
      (doc.parent_doc_id === null || doc.parent_doc_id === '')
    if (isParentText && normalized.trim() !== '' && normalized.length <= MAX_INGEST_TEXT_CHARS) {
      content = normalized
    }
  }
  const rawTags = raw['tags']
  const tags = rawTags === undefined ? [] : sanitizeEnricherTags(rawTags)
  const rawSummary = raw['summary']
  let summary: string | undefined
  if (typeof rawSummary === 'string') {
    const bounded = rawSummary.length > MAX_ENRICHER_SUMMARY_CHARS * 4
      ? rawSummary.slice(0, MAX_ENRICHER_SUMMARY_CHARS * 4)
      : rawSummary
    const clipped = redactAndClip(bounded, MAX_ENRICHER_SUMMARY_CHARS)
    if (clipped !== '') summary = clipped
  }
  const rawMeta = raw['meta']
  const meta = rawMeta === undefined ? undefined : sanitizeEnrichmentMeta(rawMeta)
  return { content, tags, summary, meta }
}

/** Sanitize model-produced tags (best-effort, bounded, redacted). */
function sanitizeOutputTags(raw: readonly string[] | undefined): string[] | undefined {
  if (raw === undefined) return undefined
  const out: string[] = []
  for (const item of raw) {
    const redacted = redactSecrets(item.trim()).text.trim()
    if (redacted === '') continue
    const tag = redacted.length > MAX_VISION_TAG_CHARS ? redacted.slice(0, MAX_VISION_TAG_CHARS) : redacted
    if (out.includes(tag)) continue
    out.push(tag)
    if (out.length >= MAX_VISION_TAGS) break
  }
  return out.length > 0 ? out : undefined
}

function parseTocJson(raw: string): KbTocEntry[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const out: KbTocEntry[] = []
    for (const item of parsed) {
      if (!isRecord(item)) continue
      const title = readField(item, 'title')
      const level = readField(item, 'level')
      const headingPath = readField(item, 'heading_path')
      const start = readField(item, 'start_chunk_index')
      const end = readField(item, 'end_chunk_index')
      const chars = readField(item, 'char_count')
      if (typeof title !== 'string') continue
      out.push({
        title,
        level: typeof level === 'number' ? level : 1,
        heading_path: typeof headingPath === 'string' ? headingPath : '',
        start_chunk_index: typeof start === 'number' ? start : 0,
        end_chunk_index: typeof end === 'number' ? end : 0,
        char_count: typeof chars === 'number' ? chars : 0
      })
    }
    return out
  } catch {
    return []
  }
}

function imageExtForMime(mime: string): string | undefined {
  switch (mime.trim().toLowerCase()) {
    case 'image/png':
      return 'png'
    case 'image/jpeg':
    case 'image/jpg':
      return 'jpg'
    case 'image/gif':
      return 'gif'
    case 'image/webp':
      return 'webp'
    case 'image/bmp':
      return 'bmp'
    case 'image/tiff':
      return 'tif'
    default:
      return undefined
  }
}

function imageExtFromBytes(bytes: Uint8Array): string | undefined {
  switch (detectMagic(bytes)) {
    case 'png':
      return 'png'
    case 'jpeg':
      return 'jpg'
    case 'gif':
      return 'gif'
    case 'webp':
      return 'webp'
    case 'bmp':
      return 'bmp'
    case 'tiff':
      return 'tif'
    default:
      return undefined
  }
}

function audioExtForMime(mime: string): string | undefined {
  switch (mime.trim().toLowerCase()) {
    case 'audio/mpeg':
    case 'audio/mp3':
      return 'mp3'
    case 'audio/mp4':
    case 'audio/x-m4a':
    case 'audio/m4a':
      return 'm4a'
    case 'audio/wav':
    case 'audio/x-wav':
    case 'audio/wave':
      return 'wav'
    case 'audio/ogg':
      return 'ogg'
    case 'audio/flac':
    case 'audio/x-flac':
      return 'flac'
    case 'audio/opus':
      return 'opus'
    case 'audio/aac':
      return 'aac'
    case 'audio/webm':
      return 'webm'
    default:
      return undefined
  }
}

function audioExtFromBytes(bytes: Uint8Array): string | undefined {
  switch (detectMagic(bytes)) {
    case 'mp3':
      return 'mp3'
    case 'aac':
      return 'aac'
    case 'wav':
      return 'wav'
    case 'm4a':
      return 'm4a'
    case 'ogg':
      return 'ogg'
    case 'flac':
      return 'flac'
    case 'webm':
      return 'webm'
    default:
      return undefined
  }
}

function decodeBase64Image(raw: string): { bytes: Uint8Array; ext: string } {
  const trimmed = raw.trim()
  if (trimmed === '') throw new InvalidArgumentError('base64 image is empty')
  const dataUri = /^data:([^;,]+)(?:;[^,]*)?;base64,(.*)$/isu.exec(trimmed)
  let payload = trimmed
  let mimeExt: string | undefined
  if (dataUri !== null) {
    const mime = (dataUri[1] ?? '').toLowerCase()
    payload = dataUri[2] ?? ''
    if (!mime.startsWith('image/')) throw new InvalidArgumentError('data URI must be an image')
    mimeExt = imageExtForMime(mime)
  } else if (/^data:/iu.test(trimmed)) {
    throw new InvalidArgumentError('only base64 image data URIs are supported')
  }
  const cleaned = payload.replace(/\s+/gu, '')
  if (cleaned === '') throw new InvalidArgumentError('base64 image is empty')
  if (cleaned.length > MAX_INLINE_IMAGE_BYTES * 1.4) {
    throw new InvalidArgumentError('image exceeds size limit')
  }
  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(Buffer.from(cleaned, 'base64'))
  } catch {
    throw new InvalidArgumentError('invalid base64 image')
  }
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_INLINE_IMAGE_BYTES) {
    throw new InvalidArgumentError('image exceeds size limit')
  }
  const magicExt = imageExtFromBytes(bytes)
  if (magicExt === undefined) throw new InvalidArgumentError('unsupported image format')
  if (mimeExt !== undefined && mimeExt !== magicExt) {
    throw new InvalidArgumentError('image data URI mime does not match content')
  }
  return { bytes, ext: magicExt }
}

function decodeBase64Audio(raw: string): { bytes: Uint8Array; ext: string } {
  const trimmed = raw.trim()
  if (trimmed === '') throw new InvalidArgumentError('base64 audio is empty')
  const dataUri = /^data:([^;,]+)(?:;[^,]*)?;base64,(.*)$/isu.exec(trimmed)
  let payload = trimmed
  let mimeExt: string | undefined
  if (dataUri !== null) {
    const mime = (dataUri[1] ?? '').toLowerCase()
    payload = dataUri[2] ?? ''
    if (!mime.startsWith('audio/')) throw new InvalidArgumentError('data URI must be audio')
    mimeExt = audioExtForMime(mime)
  } else if (/^data:/iu.test(trimmed)) {
    throw new InvalidArgumentError('only base64 audio data URIs are supported')
  }
  const cleaned = payload.replace(/\s+/gu, '')
  if (cleaned === '') throw new InvalidArgumentError('base64 audio is empty')
  if (cleaned.length > MAX_UPLOAD_BYTES * 1.4) throw new InvalidArgumentError('audio exceeds size limit')
  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(Buffer.from(cleaned, 'base64'))
  } catch {
    throw new InvalidArgumentError('invalid base64 audio')
  }
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_UPLOAD_BYTES) {
    throw new InvalidArgumentError('audio exceeds size limit')
  }
  const magicExt = audioExtFromBytes(bytes)
  if (magicExt === undefined) throw new InvalidArgumentError('unsupported audio format')
  if (mimeExt !== undefined && !(mimeExt === magicExt || (mimeExt === 'opus' && magicExt === 'ogg'))) {
    throw new InvalidArgumentError('audio data URI mime does not match content')
  }
  return { bytes, ext: magicExt }
}

async function blobOfFile(filePath: string, root: string): Promise<Uint8Array> {
  const resolved = resolveInsideRoot(root, filePath)
  let realRoot: string
  let realTarget: string
  try {
    realRoot = await realpath(root)
    realTarget = await realpath(resolved)
  } catch {
    throw new SecurityError('FILE_NOT_FOUND', 'file does not exist or is unreadable')
  }
  const rel = relative(realRoot, realTarget)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new SecurityError('UNSAFE_PATH', 'file resolves outside the allowed root')
  }
  const info = await stat(realTarget)
  if (!info.isFile() || info.size <= 0) throw new SecurityError('EMPTY_FILE', 'file is empty or not a regular file')
  if (info.size > MAX_UPLOAD_BYTES) throw new SecurityError('FILE_TOO_LARGE', `file exceeds ${MAX_UPLOAD_BYTES} bytes`)
  const data = await readFile(realTarget)
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
}

export interface KbConfigEntry {
  id: string
  name: string
  description: string
  embeddingModel?: string | undefined
  embeddingDim?: number | undefined
}

export type EmbedFunction = (
  texts: readonly string[],
  model?: string | undefined
) => Promise<readonly (readonly number[])[]>

/** Input for registering/updating the EG2 provider and switching the framework @embed role. */
export interface KbFrameworkEmbedSyncInput {
  topology: KbEg2Topology
  baseURL: string
  /** Raw saved EG2 key; dual topology uses a local placeholder instead. Never persisted in logs/responses. */
  apiKey: string
  providerId: string
  routeId: string
  modelId: string
  modelAddress: string
}

/** Outcome of a successful host framework @embed sync. */
export interface KbFrameworkEmbedSyncOutcome {
  providerId: string
  modelAddress: string
  previousEmbedModel: string | null
}

/** Injectable host bridge for resolving and syncing the framework @embed role. */
export interface KbFrameworkEmbedController {
  isAvailable(): boolean
  /** Current framework @embed model address, or null when unset/unreadable. Must be synchronous and side-effect free. */
  readEmbedModel(): string | null
  /** Register/update the EG2 provider and patch global chat.model.embed; roll back provider changes on failure. */
  syncFrameworkEmbed(input: KbFrameworkEmbedSyncInput): Promise<KbFrameworkEmbedSyncOutcome>
}

export type ParserFunction = (job: KbParseJob) => Promise<ParsedDocument>

export interface KbLogger {
  warn?(message: string): void
  info?(message: string): void
  error?(message: string): void
}

export interface KbDocBriefScope {
  readonly readableKbs?: readonly string[] | string | undefined
}

export interface KbDocumentFileResult {
  status: 200
  bytes: Uint8Array
  mime: string
  fileName: string
  size: number
  storageId: string
}

export type KbDocumentFileResponse = KbDocumentFileResult | { status: 404 }

interface PdfVisionRunOutcome {
  markdown: string
  model: string
  source: 'pdf' | 'images'
  pages: number
}

export interface KbServiceOptions {
  store: KbStore
  /** Live parser worker pool handle used by `/api/kb/metrics` queue telemetry. */
  parserPool?: KbParserPoolSource | undefined
  transcribeTimeoutMs?: ((job: TranscribeQueueJob) => number) | undefined
  kbs?: readonly KbConfigEntry[] | undefined
  defaultKbId?: string | undefined
  rules?: readonly ScopeRule[] | undefined
  embeddingModel?: string | undefined
  embeddingDim?: number | undefined
  toolPrefix?: string | undefined
  exact?: boolean | undefined
  vectorExact?: boolean | null | undefined
  readVector?: (() => unknown) | undefined
  concurrency?: number | undefined
  vector?: VectorStore | undefined
  embed?: EmbedFunction | undefined
  parser?: ParserFunction | undefined
  callRerank?: CallRerank | undefined
  rerank?: unknown
  vision?: KbVisionFunction | undefined
  listen?: KbListenFunction | undefined
  embedMultimodal?: KbEmbedMultimodalFunction | undefined
  eg2Router?: Eg2EmbedRouter | undefined
  frameworkEmbed?: KbFrameworkEmbedController | undefined
  eg2?: Partial<KbEg2Settings> | undefined
  settings?: Partial<KbSettings> | undefined
  safeFetchOptions?: SafeFetchOptions | undefined
  now?: (() => number) | undefined
  logger?: KbLogger | undefined
  /** Test/ops override for the warm KB index count budget (defaults to MAX_CACHED_KB_INDEXES). */
  maxCachedKbIndexes?: number | undefined
  /** Test/ops override for the warm chunk budget (defaults to MAX_CACHED_TOTAL_CHUNKS). */
  maxCachedTotalChunks?: number | undefined
}

export interface KbSearchInput {
  kbId: string
  query?: string | undefined
  queryImage?: KbEmbedMedia | undefined
  queryAudio?: KbEmbedMedia | undefined
  k?: number | undefined
  asOfDate?: string | null | undefined
  mode?: 'hybrid' | 'keyword' | undefined
  rerank?: boolean | undefined
  folder?: string | undefined
  kind?: KbDocKind | undefined
  tags?: readonly string[] | string | undefined
}

export interface KbMultiSearchInput {
  query?: string | undefined
  queryImage?: KbEmbedMedia | undefined
  queryAudio?: KbEmbedMedia | undefined
  k?: number | undefined
  asOfDate?: string | null | undefined
  mode?: 'hybrid' | 'keyword' | undefined
  rerank?: boolean | undefined
  folder?: string | undefined
  kind?: KbDocKind | undefined
  tags?: readonly string[] | string | undefined
}

export interface KbProbeOptions {
  asOfDate?: string | null | undefined
  folder?: string | undefined
  kind?: KbDocKind | undefined
  tags?: readonly string[] | string | undefined
}

export interface KbReadOptions {
  offset?: number | undefined
  limit?: number | undefined
  section?: string | undefined
  aroundChunk?: number | undefined
  window?: number | undefined
}

export interface KbDocReadResult {
  doc: KbDocumentListView
  chunks: readonly KbChunkRow[]
  totalChunks: number
  offset: number
  nextOffset?: number
  needsTranscribe?: boolean
}

export interface KbDocumentViewsPage {
  documents: KbDocumentListView[]
  total: number
}

export interface KbLinksResult {
  docId: string
  links: readonly KbWikiLinkView[]
}

export interface KbTocResult {
  docId: string
  title: string
  toc: readonly KbTocEntry[]
}

export type KbServiceRerankConfig = RerankConfig

interface KbIndexCache {
  index: Bm25Index
  chunks: Map<string, KbChunkRow>
  docs: Map<string, KbDocumentRow>
  /** Anchored inline child images per parent chunk, in deterministic child-id order. */
  anchors: Map<string, AnchorInfo>
  /** Document-level comment-stripped chunk text for chunks that contain comments. */
  indexContents: Map<string, string>
  /** Wall-clock build duration of the initial full load in milliseconds. */
  buildMs: number
}

interface AnchorInfo {
  note: string
  assetIds: string[]
}

interface PreparedDocumentChunks {
  title: string
  fileName: string
  docDate: string | null
  sanitized: RedactionResult
  chunked: ChunkDocumentResult
}

interface PreparedIngestDocument {
  parsedContent: string
  markdownDoc: boolean
  frontmatter: ParsedObsidianFrontmatter
  visibleBody: string
  parsedDocDate: string | null
  chunks?: PreparedDocumentChunks
}

type PreparedIndexParse =
  | {
      ok: true
      fileName: string
      mime: string
      sourcePath: string
      parsed: ParsedDocument
      document?: PreparedIngestDocument
    }
  | {
      ok: false
      fileName: string
      mime: string
      sourcePath: string
      error: unknown
    }

interface KbRetrievalRequest {
  kbId: string
  cache: KbIndexCache
  guarded: GuardedQuery
  asOf: string | undefined
  filter: KbDocFilter
  mode: 'hybrid' | 'keyword'
  candidateLimit: number
  poolLimit: number
  queryEmbedding?: readonly number[] | undefined
  embedFailed?: boolean | undefined
}

interface KbRetrievalTimings {
  bm25Ms: number
  embedMs: number
  vectorMs: number
}

interface KbRetrievalCounts {
  bm25: number
  vector: number
  fused: number
}

interface KbRetrievalResult {
  candidates: KbCandidateHit[]
  degraded: boolean
  timings: KbRetrievalTimings
  counts: KbRetrievalCounts
}

interface KbRetrievalOutcome {
  kbId: string
  mode: 'hybrid' | 'keyword'
  candidates: KbCandidateHit[]
  degraded: boolean
  timings: KbRetrievalTimings
  counts: KbRetrievalCounts
}

interface KbSingleSearchOutcome {
  hits: KbSearchHit[]
  mode: 'hybrid' | 'keyword'
  degraded: boolean
  rerankDegraded?: boolean
  rerankReason?: string
  timings: KbRetrievalTimings & { rerankMs: number }
  counts: KbRetrievalCounts
}

/** Mutable per-ingest phase accumulator; `totalMs` is measured against the entry timestamp. */
interface IngestPhaseClock {
  parseMs: number
  chunkMs: number
  dbWriteMs: number
  bm25Ms: number
}

interface KbEmbedGroup {
  model: string
  representativeKbId: string
  kbIds: string[]
  embedding: readonly number[] | undefined
  failed: boolean
}

interface PreparedContentSave {
  content: string
  title?: string | undefined
  fileName?: string | undefined
  folderPath?: string | undefined
  sourcePath?: string | undefined
  docDate?: string | null | undefined
  effectiveFrom?: string | null | undefined
  effectiveUntil?: string | null | undefined
  tags?: readonly string[] | undefined
  metaPatch?: Record<string, unknown> | undefined
  skipEnrichers?: boolean | undefined
}

interface EnrichmentRecord {
  contentSha?: string | undefined
  summary?: string | undefined
  meta?: Record<string, unknown> | undefined
  updatedAt?: number | undefined
}

interface EnrichPendingEntry {
  docId: string
  kbId: string
  version: string
  generation: number
}

interface ActiveEnrichment {
  docId: string
  kbId: string
  version: string
  generation: number
  readonly controllers: Set<AbortController>
}

interface EnricherOutcome {
  id: string
  tags: readonly string[]
  summary: string | undefined
  meta: Record<string, unknown> | undefined
}

interface ParsedEnricherOutput {
  content: string | undefined
  tags: string[]
  summary: string | undefined
  meta: Record<string, unknown> | undefined
}

interface ResolvedCustomUpload {
  fileName: string
  ext: string
  mime: string
  kind: KbDocKind
  magic: string
}

interface IngestInlineImage {
  assetId: string
  storageId: string
}

interface PreparedInlineImages {
  content: string
  images: IngestInlineImage[]
}

interface LoadedIngestImage {
  bytes: Uint8Array
  fileName: string
  ext: string
  mime: string
  caption: string
  title: string
  sourcePath: string
  description: string
  ocrText: string
  tags: string[] | undefined
  width: number | null
  height: number | null
}

interface PreparedTextImage extends Omit<LoadedIngestImage, 'bytes'> {
  assetId: string
  existing: boolean
  bytes: Uint8Array | undefined
  descriptionProvided: boolean
  ocrTextProvided: boolean
}

interface LoadedIngestAudio {
  bytes: Uint8Array
  fileName: string
  ext: string
  mime: string
  sourcePath: string
}

interface PreparedMediaFields {
  description: string
  ocrText: string
  transcript: string
  summary: string
}

interface SyntheticIndexResult {
  chunks: KbChunkDraft[]
  toc: KbTocEntry[]
  charCount: number
}

export interface KbRebuildVectorFailure {
  docId: string
  title: string
  reason: string
}

interface RebuildHooks {
  signal?: AbortSignal | undefined
  onProgress?: ((update: KbJobProgressUpdate) => void) | undefined
  onFailure?: ((failure: KbRebuildVectorFailure) => void) | undefined
}

interface RebuildVectorItem {
  doc: KbDocumentRow
  chunk: KbChunkRow
  text: string
}

interface RebuildVectorBatch {
  items: RebuildVectorItem[]
}

interface RebuildDocState {
  doc: KbDocumentRow
  totalChunks: number
  upsertedChunks: number
  upsertedChunkIds: string[]
  failed: boolean
}

interface TranscribeTrackRegistration {
  onSettled: (outcome: TranscribeSettleOutcome) => void
  discard: () => void
}

interface TranscribeTrackingHooks {
  register: (kbId: string, docId: string, kind: TranscribeQueueJob['kind']) => TranscribeTrackRegistration
  shouldStop?: (() => boolean) | undefined
}

function abortError(): Error {
  const error = new Error('operation aborted')
  error.name = 'AbortError'
  return error
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw abortError()
}

export class KbService {
  readonly store: KbStore
  readonly kbs: readonly KbConfigEntry[]
  readonly defaultKbId: string
  readonly embeddingModel: string
  readonly embeddingDim: number
  readonly toolPrefix: string
  /** Effective exact mode detected from host metadata; null when unexposed. */
  exact: boolean | null
  readonly exactConfigured: boolean
  exactSource: 'backend' | 'unknown'
  readonly concurrency: number
  readonly vector: VectorStore | undefined
  readonly embedFn: EmbedFunction | undefined
  readonly parser: ParserFunction
  readonly visionFn: KbVisionFunction | undefined
  readonly listenFn: KbListenFunction | undefined
  readonly now: () => number
  readonly logger: KbLogger | undefined
  readonly rerankConfig: KbServiceRerankConfig
  private readonly readVector: (() => unknown) | undefined
  private readonly reranker: Reranker<KbRerankCandidate>
  private readonly indexCache = new Map<string, KbIndexCache>()
  private readonly cacheVersions = new Map<string, number>()
  private readonly maxCachedKbIndexes: number
  private readonly maxCachedTotalChunks: number
  private bm25CacheHits = 0
  private bm25CacheMisses = 0
  private bm25CacheEvictions = 0
  private readonly metaRows = new Map<string, KbMetaRow>()
  private readonly configRules: ScopeRule[]
  private runtimeRules: ScopeRule[]
  private rulesSource: 'db' | 'config' = 'config'
  private readonly defaultSettings: KbSettings
  private settings: KbSettings
  private settingsLoaded = false
  readonly eg2Router: Eg2EmbedRouter
  private readonly embedMultimodalFn: KbEmbedMultimodalFunction | undefined
  private readonly vectorizedKbs = new Set<string>()
  private readonly backfillGenerations = new Map<string, number>()
  private readonly backfillTokens = new Map<string, number>()
  private readonly backfillTasks = new Map<string, Promise<void>>()
  private readonly backfillTimers = new Set<NodeJS.Timeout>()
  private readonly backfillWaiters = new Set<() => void>()
  private readonly docSettleWaiters = new Map<string, Set<() => void>>()
  private warmupHandle: NodeJS.Immediate | undefined
  private readonly warming = new Map<string, Promise<void>>()
  private readonly loadingIndexes = new Map<string, Promise<KbIndexCache>>()
  private readonly queues = new Map<string, Promise<void>>()
  private ingestPrepsActive = 0
  private readonly ingestPrepWaiters: Array<() => void> = []
  private readonly parserPool: KbParserPoolSource | undefined
  private readonly vectorSync: VectorSyncManager
  private readonly transcribeQueue: TranscribeQueue
  private readonly transcribeTimeoutOverride: ((job: TranscribeQueueJob) => number) | undefined
  private readonly transcribePdfSnapshots = new Map<number, KbDocumentRow>()
  readonly jobs: KbJobManager
  private readonly extensionRegistry = new KbExtensionRegistry()
  private readonly enrichPending = new Map<string, EnrichPendingEntry>()
  private enrichActive: ActiveEnrichment | undefined
  private enrichLoop: Promise<void> | undefined
  private readonly enrichGenerations = new Map<string, number>()
  private readonly activeEnricherControllers = new Map<string, Set<AbortController>>()
  private readonly enrichWaiters = new Set<() => void>()
  private readonly safeFetchOptions: SafeFetchOptions | undefined
  private readonly frameworkEmbed: KbFrameworkEmbedController | undefined
  private readonly eg2RouterInjected: boolean
  private readonly removeRecoveryListener: (() => void) | undefined
  private readonly multimodalQueue: { kind: 'inline'; kbId: string; docId: string }[] = []
  private readonly multimodalQueuedDocs = new Set<string>()
  private readonly multimodalRerunDocs = new Set<string>()
  private readonly multimodalDocKb = new Map<string, string>()
  private readonly multimodalGenerations = new Map<string, number>()
  private readonly multimodalRecoveringDocs = new Set<string>()
  private readonly multimodalOverflowTasks = new Set<Promise<void>>()
  /** Manual/legacy active handle; production code tracks concurrent jobs in `multimodalActiveDocs`. */
  private multimodalRunning: Promise<void> | undefined
  private readonly multimodalActiveDocs = new Map<string, Promise<void>>()
  private multimodalRecoverRunning: Promise<void> | undefined
  private multimodalRecoverQueued = false
  private multimodalRecoverActive = false
  private multimodalPendingScan: { at: number; ids: ReadonlySet<string> } | undefined
  private backfillReservations = 0
  private readonly backfillCapacityWaiters = new Set<() => void>()
  private orphanSuspects = new Map<string, Set<string>>()
  private orphanTimer: NodeJS.Timeout | undefined
  private orphanGcRunning = false
  private disposed = false
  private disposePromise: Promise<void> | undefined
  private readonly eg2NodeBRecoveryHandler: () => void = () => {
    this.schedulePendingMultimodalRecovery()
  }

  constructor(options: KbServiceOptions) {
    this.store = options.store
    this.kbs = options.kbs ?? []
    this.defaultKbId = options.defaultKbId ?? this.kbs[0]?.id ?? 'default'
    this.configRules = cloneScopeRules(options.rules ?? [])
    this.runtimeRules = cloneScopeRules(this.configRules)
    this.embeddingModel = options.embeddingModel ?? ''
    this.embeddingDim = options.embeddingDim ?? DEFAULT_EMBEDDING_DIM
    this.toolPrefix = options.toolPrefix ?? KB_TOOL_PREFIX_DEFAULT
    this.exactConfigured = options.exact ?? true
    this.readVector = options.readVector
    const detected = options.vectorExact !== undefined ? options.vectorExact : detectVectorExact(options.vector)
    this.exact = typeof detected === 'boolean' ? detected : null
    this.exactSource = this.exact === null ? 'unknown' : 'backend'
    this.concurrency = options.concurrency ?? 2
    this.parserPool = options.parserPool
    this.vector = options.vector
    this.embedFn = options.embed
    this.parser = options.parser ?? ((job: KbParseJob): Promise<ParsedDocument> => parseJob(job))
    this.visionFn = options.vision
    this.listenFn = options.listen
    this.embedMultimodalFn = options.embedMultimodal
    this.frameworkEmbed = options.frameworkEmbed
    this.now = options.now ?? (() => Date.now())
    this.logger = options.logger
    const maxKbs = options.maxCachedKbIndexes
    this.maxCachedKbIndexes =
      typeof maxKbs === 'number' && Number.isFinite(maxKbs) && maxKbs >= 1
        ? Math.trunc(maxKbs)
        : MAX_CACHED_KB_INDEXES
    const maxChunks = options.maxCachedTotalChunks
    this.maxCachedTotalChunks =
      typeof maxChunks === 'number' && Number.isFinite(maxChunks) && maxChunks >= 1
        ? Math.trunc(maxChunks)
        : MAX_CACHED_TOTAL_CHUNKS
    const patch = options.settings
    const eg2Option = options.eg2
    const eg2TextUrlDefault = defaultSettingUrl(eg2Option?.textUrl, KB_SETTINGS_DEFAULTS.eg2TextUrl)
    const eg2MultimodalUrlDefault = defaultSettingUrl(eg2Option?.multimodalUrl, KB_SETTINGS_DEFAULTS.eg2MultimodalUrl)
    const eg2ApiKeyDefault = defaultSettingApiKey(eg2Option?.apiKey)
    const hasNewMode = patch?.vectorEngineMode !== undefined
    const hasNewTopology = patch?.eg2Topology !== undefined
    const hasNewStrategy = patch?.eg2IngestStrategy !== undefined
    const legacyEnabledRaw = patch?.eg2Enabled ?? eg2Option?.enabled
    const legacyDirectRaw = patch?.eg2DirectMultimodalIndex ?? eg2Option?.directMultimodalIndex
    const legacyEnabled = typeof legacyEnabledRaw === 'boolean' ? legacyEnabledRaw : undefined
    const legacyDirect = typeof legacyDirectRaw === 'boolean' ? legacyDirectRaw : undefined
    const vectorEngineMode: KbVectorEngineMode = hasNewMode
      ? (isVectorEngineMode(patch?.vectorEngineMode) ? patch.vectorEngineMode : KB_SETTINGS_DEFAULTS.vectorEngineMode)
      : (legacyEnabled === true ? 'eg2' : 'framework')
    const eg2Topology: KbEg2Topology = hasNewTopology
      ? (isEg2Topology(patch?.eg2Topology) ? patch.eg2Topology : KB_SETTINGS_DEFAULTS.eg2Topology)
      : (hasNewMode
          ? KB_SETTINGS_DEFAULTS.eg2Topology
          : (legacyEnabled === true ? 'dual' : KB_SETTINGS_DEFAULTS.eg2Topology))
    const eg2IngestStrategy: KbEg2IngestStrategy = hasNewStrategy
      ? (isEg2IngestStrategy(patch?.eg2IngestStrategy)
          ? patch.eg2IngestStrategy
          : KB_SETTINGS_DEFAULTS.eg2IngestStrategy)
      : (legacyDirect === false ? 'transcribe_both' : 'vector_first')
    this.defaultSettings = {
      vectorAutoEnabled: defaultBoolean(patch?.vectorAutoEnabled, KB_SETTINGS_DEFAULTS.vectorAutoEnabled),
      vectorDocsThreshold: defaultInteger(
        patch?.vectorDocsThreshold,
        KB_SETTINGS_DEFAULTS.vectorDocsThreshold,
        0,
        Number.MAX_SAFE_INTEGER
      ),
      vectorCharsThreshold: defaultInteger(
        patch?.vectorCharsThreshold,
        KB_SETTINGS_DEFAULTS.vectorCharsThreshold,
        0,
        Number.MAX_SAFE_INTEGER
      ),
      visionAutoOnUpload: defaultBoolean(patch?.visionAutoOnUpload, KB_SETTINGS_DEFAULTS.visionAutoOnUpload),
      pdfVisionEnabled: defaultBoolean(patch?.pdfVisionEnabled, KB_SETTINGS_DEFAULTS.pdfVisionEnabled),
      pdfVisionMaxPages: defaultInteger(patch?.pdfVisionMaxPages, KB_SETTINGS_DEFAULTS.pdfVisionMaxPages, 1, 200),
      audioListenEnabled: defaultBoolean(patch?.audioListenEnabled, KB_SETTINGS_DEFAULTS.audioListenEnabled),
      audioMaxMb: defaultInteger(patch?.audioMaxMb, KB_SETTINGS_DEFAULTS.audioMaxMb, 1, 500),
      visionModel: defaultModel(patch?.visionModel, KB_SETTINGS_DEFAULTS.visionModel),
      listenModel: defaultModel(patch?.listenModel, KB_SETTINGS_DEFAULTS.listenModel),
      vectorEngineMode,
      eg2Topology,
      eg2IngestStrategy,
      eg2Enabled: vectorEngineMode === 'eg2',
      eg2TextUrl: defaultSettingUrl(patch?.eg2TextUrl, eg2TextUrlDefault),
      eg2MultimodalUrl: defaultSettingUrl(patch?.eg2MultimodalUrl, eg2MultimodalUrlDefault),
      eg2ApiKey: patch?.eg2ApiKey === undefined ? eg2ApiKeyDefault : defaultSettingApiKey(patch.eg2ApiKey),
      eg2DirectMultimodalIndex: vectorEngineMode === 'eg2',
      eg2FallbackTranscribeOnOffline: defaultBoolean(
        patch?.eg2FallbackTranscribeOnOffline,
        eg2Option?.fallbackTranscribeOnOffline ?? KB_SETTINGS_DEFAULTS.eg2FallbackTranscribeOnOffline
      ),
      eg2PreferLocalForQuery: defaultBoolean(
        patch?.eg2PreferLocalForQuery,
        eg2Option?.preferLocalForQuery ?? KB_SETTINGS_DEFAULTS.eg2PreferLocalForQuery
      ),
      eg2MultimodalDistanceThreshold: defaultNumber(
        patch?.eg2MultimodalDistanceThreshold,
        KB_SETTINGS_DEFAULTS.eg2MultimodalDistanceThreshold,
        0,
        1
      ),
      eg2MultimodalMaxSlots: defaultInteger(
        patch?.eg2MultimodalMaxSlots,
        KB_SETTINGS_DEFAULTS.eg2MultimodalMaxSlots,
        1,
        10
      )
    }
    this.settings = { ...this.defaultSettings }
    this.eg2RouterInjected = options.eg2Router !== undefined
    const defaultRouterConfig = this.routerConfigForSettings(this.defaultSettings)
    this.eg2Router = options.eg2Router ?? new Eg2EmbedRouter({
      enabled: this.defaultSettings.vectorEngineMode === 'eg2',
      topology: this.defaultSettings.eg2Topology,
      textUrl: defaultRouterConfig.textUrl,
      multimodalUrl: defaultRouterConfig.multimodalUrl,
      apiKey: this.defaultSettings.eg2ApiKey,
      preferLocalForQuery: this.defaultSettings.eg2PreferLocalForQuery,
      now: this.now,
      log: (message) => {
        this.warn(message)
      }
    })
    if (!this.eg2RouterInjected) this.syncEg2Router()
    this.removeRecoveryListener = this.eg2Router.onNodeBRecovered(this.eg2NodeBRecoveryHandler)
    this.safeFetchOptions = options.safeFetchOptions
    this.rerankConfig = normalizeRerankConfig(options.rerank ?? { enabled: false })
    this.reranker = createReranker<KbRerankCandidate>({
      callRerank: options.callRerank,
      config: this.rerankConfig,
      logger: this.logger ?? null,
      now: this.now
    })
    this.vectorSync = new VectorSyncManager({
      store: this.store,
      vector: this.vector,
      embedTexts: (kbId, doc, texts) => this.embedTexts(texts, kbId, { role: 'document', title: doc.title }),
      embeddingTexts: (kbId, doc, chunks) => this.embeddingTextsForChunks(kbId, doc, chunks),
      onDocUpdated: (kbId, doc) => {
        this.updateCachedDoc(kbId, doc)
        this.handleVectorDocUpdated(doc)
      },
      warn: (message) => {
        this.warn(message)
      },
      runExclusive: (kbId, task) => this.enqueue(`kb:${kbId}`, task)
    })
    this.jobs = new KbJobManager({
      maxJobs: 100,
      maxConcurrent: 2,
      warn: (message) => {
        this.warn(message)
      }
    })
    this.transcribeTimeoutOverride = options.transcribeTimeoutMs
    this.transcribeQueue = new TranscribeQueue({
      concurrency: 1,
      pendingLimit: TRANSCRIBE_PENDING_LIMIT,
      timeoutMs: (job) => this.transcribeTimeoutMsFor(job),
      execute: async (job, execution) => {
        try {
          await this.runTranscribeJob(job, execution)
        } catch (error) {
          const message = redactAndClip(
            error instanceof Error ? error.message : String(error),
            MAX_TRANSCRIBE_ERROR_CHARS
          )
          this.warn(`transcribe ${job.kind} execution failed for document ${job.docId}: ${message}`)
          throw new Error(message)
        }
      },
      warn: (message) => {
        this.warn(message)
      },
      onSettled: (job, outcome) => {
        const snapshot = this.transcribePdfSnapshots.get(job.generation)
        this.transcribePdfSnapshots.delete(job.generation)
        if (outcome === 'timeout' && job.kind === 'pdf' && snapshot !== undefined) {
          this.persistPdfTranscribeTimeout(snapshot).catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error)
            this.warn(`failed to persist PDF vision timeout for document ${snapshot.id}: ${message}`)
          })
        }
      }
    })
  }

  private transcribeTimeoutMsFor(job: TranscribeQueueJob): number {
    const override = this.transcribeTimeoutOverride
    if (override !== undefined) {
      const raw = override(job)
      if (Number.isFinite(raw)) {
        const bounded = Math.floor(raw)
        if (bounded > 0) return Math.min(bounded, TRANSCRIBE_PDF_TIMEOUT_MAX_MS)
      }
    }
    if (job.kind === 'audio') return TRANSCRIBE_AUDIO_TIMEOUT_MS
    if (job.kind !== 'pdf') return TRANSCRIBE_IMAGE_TIMEOUT_MS
    const pages = Math.min(Math.max(1, this.settings.pdfVisionMaxPages), MAX_PDF_EMBEDDED_IMAGES)
    return Math.min(
      TRANSCRIBE_PDF_TIMEOUT_MAX_MS,
      TRANSCRIBE_PDF_BASE_TIMEOUT_MS + pages * TRANSCRIBE_PDF_PAGE_TIMEOUT_MS
    )
  }

  private warn(message: string): void {
    try {
      this.logger?.warn?.(message)
    } catch {
      // logging must never affect fail-open retrieval
    }
  }

  private info(message: string): void {
    try {
      this.logger?.info?.(message)
    } catch {
      // logging must never affect ingestion
    }
  }

  private enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve()
    const run = previous.then(task, task)
    const marker = run.then(
      () => undefined,
      () => undefined
    )
    this.queues.set(key, marker)
    const cleanup = (): void => {
      if (this.queues.get(key) === marker) this.queues.delete(key)
    }
    marker.then(cleanup, cleanup)
    return run
  }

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

  private bumpKbVersion(kbId: string): void {
    this.cacheVersions.set(kbId, (this.cacheVersions.get(kbId) ?? 0) + 1)
  }

  private invalidateKb(kbId: string): void {
    this.indexCache.delete(kbId)
    this.bumpKbVersion(kbId)
  }

  /** LRU touch: the most recently used KB moves to the end of the cache map. */
  private touchKbIndex(kbId: string): KbIndexCache | undefined {
    const cache = this.indexCache.get(kbId)
    if (cache === undefined) {
      this.bm25CacheMisses += 1
      return undefined
    }
    this.bm25CacheHits += 1
    this.indexCache.delete(kbId)
    this.indexCache.set(kbId, cache)
    return cache
  }

  private cachedTotalChunks(): number {
    let total = 0
    for (const cache of this.indexCache.values()) total += cache.chunks.size
    return total
  }

  /** True when admitting `incomingChunks` for `kbId` would push the cache over either budget. */
  private wouldExceedCacheBudget(kbId: string, incomingChunks: number): boolean {
    let count = 0
    let chunks = 0
    for (const [key, cache] of this.indexCache) {
      if (key === kbId) continue
      count += 1
      chunks += cache.chunks.size
    }
    return count + 1 > this.maxCachedKbIndexes || chunks + incomingChunks > this.maxCachedTotalChunks
  }

  /**
   * Evict least-recently-used indexes until both budgets hold. The KB being
   * loaded/touched is never evicted; it may alone exceed the chunk budget.
   */
  private enforceCacheBudget(protectKbId: string | undefined): void {
    let total = this.cachedTotalChunks()
    while (this.indexCache.size > this.maxCachedKbIndexes || total > this.maxCachedTotalChunks) {
      let victim: string | undefined
      for (const key of this.indexCache.keys()) {
        if (key === protectKbId) continue
        victim = key
        break
      }
      if (victim === undefined) break
      const victimCache = this.indexCache.get(victim)
      this.indexCache.delete(victim)
      total -= victimCache?.chunks.size ?? 0
      this.bm25CacheEvictions += 1
    }
  }

  private storeKbIndex(kbId: string, cache: KbIndexCache): void {
    this.indexCache.delete(kbId)
    this.indexCache.set(kbId, cache)
    this.enforceCacheBudget(kbId)
  }

  /** Snapshot of warm lexical indexes for observability (`/api/kb/metrics`, tests). */
  getBm25CacheStats(): KbBm25CacheStats {
    const entries: KbBm25CacheEntryStats[] = []
    let totalChunks = 0
    for (const [kbId, cache] of this.indexCache) {
      const chunkCount = cache.chunks.size
      totalChunks += chunkCount
      entries.push({
        kbId,
        docCount: cache.docs.size,
        chunkCount,
        termCount: cache.index.termCount,
        lastBuildMs: cache.buildMs
      })
    }
    return {
      cachedKbs: this.indexCache.size,
      maxCachedKbs: this.maxCachedKbIndexes,
      totalChunks,
      maxTotalChunks: this.maxCachedTotalChunks,
      hits: this.bm25CacheHits,
      misses: this.bm25CacheMisses,
      evictions: this.bm25CacheEvictions,
      entries
    }
  }

  private updateCachedDoc(kbId: string, doc: KbDocumentRow): void {
    const cache = this.touchKbIndex(kbId)
    if (cache !== undefined) this.cachePutDoc(cache, doc)
  }

  /** Refresh a warm KB index's document entry without changing LRU order. */
  private setWarmCachedDoc(kbId: string, doc: KbDocumentRow): void {
    const cache = this.indexCache.get(kbId)
    if (cache !== undefined) this.cachePutDoc(cache, doc)
  }

  private cachePutDoc(cache: KbIndexCache, doc: KbDocumentRow): void {
    this.multimodalPendingScan = undefined
    const prior = cache.docs.get(doc.id)
    cache.docs.set(doc.id, doc)
    if (prior !== undefined && isInlineImageAsset(prior)) {
      this.recomputeCacheAnchor(cache, prior.parent_doc_id)
    }
    if (isInlineImageAsset(doc)) {
      this.recomputeCacheAnchor(cache, doc.parent_doc_id)
    } else if (doc.kind === 'image' && doc.parent_doc_id === null) {
      this.recomputeParentsReferencingAsset(cache, doc.id)
    }
  }

  private evictCachedDoc(kbId: string, doc: KbDocumentRow): void {
    const cache = this.indexCache.get(kbId)
    if (cache === undefined) return
    const prior = cache.docs.get(doc.id)
    cache.docs.delete(doc.id)
    if (prior !== undefined && isInlineImageAsset(prior)) {
      this.recomputeCacheAnchor(cache, prior.parent_doc_id)
    } else if (prior !== undefined && prior.kind === 'image' && prior.parent_doc_id === null) {
      this.recomputeParentsReferencingAsset(cache, prior.id)
    }
  }

  /** Incrementally drop deleted documents/chunks from a warm KB index (cold KB just bumps version). */
  private applyDeletionToCache(
    kbId: string,
    docs: readonly KbDocumentRow[],
    chunkIds: readonly string[]
  ): void {
    this.multimodalPendingScan = undefined
    const cache = this.touchKbIndex(kbId)
    if (cache === undefined) {
      this.bumpKbVersion(kbId)
      return
    }
    for (const id of chunkIds) {
      cache.index.remove(id)
      cache.chunks.delete(id)
      cache.indexContents.delete(id)
    }
    for (const doc of docs) {
      this.evictCachedDoc(kbId, doc)
      const prefix = `${doc.id}:`
      for (const key of [...cache.anchors.keys()]) {
        if (key.startsWith(prefix)) cache.anchors.delete(key)
      }
    }
  }

  private recomputeParentsReferencingAsset(cache: KbIndexCache, assetId: string): void {
    const parents = new Set<string>()
    for (const chunk of cache.chunks.values()) {
      const content = cache.indexContents.get(chunk.id) ?? chunk.content
      if (!content.includes(assetId)) continue
      if (extractImagePlaceholders(content).includes(assetId)) parents.add(chunk.doc_id)
    }
    for (const parentDocId of parents) this.recomputeCacheAnchor(cache, parentDocId)
  }

  /** Recompute all content-derived anchors for one parent document and refresh its BM25 slots. */
  private recomputeCacheAnchor(cache: KbIndexCache, parentDocId: string | null): void {
    if (parentDocId === null || parentDocId === '') return
    const parentChunks: KbChunkRow[] = []
    for (const chunk of cache.chunks.values()) {
      if (chunk.doc_id === parentDocId) parentChunks.push(chunk)
    }
    parentChunks.sort((left, right) => left.chunk_index - right.chunk_index)
    const parentDoc = cache.docs.get(parentDocId)
    const stripped = parentDoc !== undefined && isMarkdownDocument(parentDoc)
      ? commentStrippedChunkTexts(parentChunks)
      : new Map<string, string>()
    for (const chunk of parentChunks) {
      const text = stripped.get(chunk.id)
      if (text === undefined) cache.indexContents.delete(chunk.id)
      else cache.indexContents.set(chunk.id, text)
    }
    const referenced = new Set<string>()
    for (const chunk of parentChunks) {
      const content = stripped.get(chunk.id) ?? chunk.content
      for (const assetId of extractImagePlaceholders(content)) referenced.add(assetId)
    }
    const assetById = new Map<string, KbDocumentRow>()
    for (const doc of cache.docs.values()) {
      if (doc.kind !== 'image') continue
      if (isInlineImageAsset(doc) && doc.parent_doc_id === parentDocId) assetById.set(doc.id, doc)
      else if (doc.parent_doc_id === null && referenced.has(doc.id)) assetById.set(doc.id, doc)
    }
    const anchors = anchorsForChunks(parentChunks, assetById, stripped)
    const prefix = `${parentDocId}:`
    for (const key of [...cache.anchors.keys()]) {
      if (key.startsWith(prefix)) cache.anchors.delete(key)
    }
    for (const [key, anchor] of anchors) cache.anchors.set(key, anchor)
    for (const chunk of parentChunks) {
      cache.index.remove(chunk.id)
      if (!isSeparatorOnlyText(chunk.content)) {
        cache.index.add({
          id: chunk.id,
          docId: chunk.doc_id,
          text: fusedChunkText(
            chunk,
            anchors.get(anchorKeyOf(chunk.doc_id, chunk.chunk_index)),
            stripped.get(chunk.id) ?? chunk.content
          )
        })
      }
    }
  }

  private async embeddingTextsForChunks(
    _kbId: string,
    doc: KbDocumentRow,
    chunks: readonly KbChunkRow[],
    strippedByChunkId?: ReadonlyMap<string, string>
  ): Promise<readonly string[]> {
    const stripped = strippedByChunkId ?? commentStrippedForDoc(doc, chunks)
    if (doc.kind === 'image' || doc.kind === 'audio') {
      return chunks.map((chunk) =>
        fusedChunkText(chunk, undefined, stripped.get(chunk.id) ?? chunk.content)
      )
    }
    const children = await this.store.listChildAssets(doc.id)
    const assetById = new Map(children.map((child) => [child.id, child]))
    const referenced = new Set<string>()
    for (const chunk of chunks) {
      const content = stripped.get(chunk.id) ?? chunk.content
      for (const assetId of extractImagePlaceholders(content)) referenced.add(assetId)
    }
    for (const assetId of referenced) {
      if (assetById.has(assetId)) continue
      const asset = await this.store.getDocument(assetId)
      if (asset === undefined || asset.kb_id !== doc.kb_id || asset.kind !== 'image') continue
      if (asset.parent_doc_id !== null && asset.parent_doc_id !== doc.id) continue
      assetById.set(assetId, asset)
    }
    const anchors = anchorsForChunks(chunks, assetById, stripped)
    return chunks.map((chunk) =>
      fusedChunkText(
        chunk,
        anchors.get(anchorKeyOf(doc.id, chunk.chunk_index)),
        stripped.get(chunk.id) ?? chunk.content
      )
    )
  }

  async refreshKbMeta(): Promise<void> {
    const rows = await this.store.listKbMeta()
    this.metaRows.clear()
    for (const row of rows) {
      if (typeof row.id === 'string' && row.id !== '') this.metaRows.set(row.id, row)
    }
  }

  async refreshRules(): Promise<void> {
    const rows = await this.store.listKbRules()
    if (rows.length === 0) {
      this.runtimeRules = cloneScopeRules(this.configRules)
      this.rulesSource = 'config'
      return
    }
    const parsed: ScopeRule[] = []
    for (const row of rows) {
      if (row.id === RULES_OVERRIDE_ID) continue
      const rule = decodeStoredRule(row.payload_json)
      if (rule === undefined) {
        this.warn(`ignoring malformed stored routing rule ${row.id}`)
        continue
      }
      parsed.push(rule)
    }
    this.runtimeRules = parsed
    this.rulesSource = 'db'
  }

  private decodeSettingsRows(rows: readonly KbSettingsRow[]): KbSettings {
    const settings: KbSettings = { ...this.defaultSettings }
    let hasMode = false
    let hasTopology = false
    let hasStrategy = false
    let storedEnabled: boolean | undefined
    let storedDirect: boolean | undefined
    for (const row of rows) {
      let parsed: unknown
      try {
        parsed = JSON.parse(row.value_json)
      } catch {
        continue
      }
      if (row.key === 'vectorEngineMode' && isVectorEngineMode(parsed)) hasMode = true
      else if (row.key === 'eg2Topology' && isEg2Topology(parsed)) hasTopology = true
      else if (row.key === 'eg2IngestStrategy' && isEg2IngestStrategy(parsed)) hasStrategy = true
      else if (row.key === 'eg2Enabled' && typeof parsed === 'boolean') storedEnabled = parsed
      else if (row.key === 'eg2DirectMultimodalIndex' && typeof parsed === 'boolean') storedDirect = parsed
      applyStoredSetting(settings, this.defaultSettings, row.key, parsed)
    }
    if (!hasMode) {
      settings.vectorEngineMode = storedEnabled === undefined
        ? this.defaultSettings.vectorEngineMode
        : (storedEnabled ? 'eg2' : 'framework')
    }
    if (!hasTopology) {
      settings.eg2Topology = hasMode
        ? KB_SETTINGS_DEFAULTS.eg2Topology
        : (storedEnabled === true
            ? 'dual'
            : (storedEnabled === false
                ? 'single'
                : this.defaultSettings.eg2Topology))
    }
    if (!hasStrategy) {
      settings.eg2IngestStrategy = storedDirect === false
        ? 'transcribe_both'
        : (storedDirect === true ? 'vector_first' : this.defaultSettings.eg2IngestStrategy)
    }
    settings.eg2Enabled = settings.vectorEngineMode === 'eg2'
    settings.eg2DirectMultimodalIndex = settings.vectorEngineMode === 'eg2'
    return settings
  }

  async refreshSettings(): Promise<void> {
    try {
      const rows = await this.store.listSettings()
      this.settings = this.decodeSettingsRows(rows)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.warn(`failed to load kb settings; falling back to defaults: ${message}`)
      this.settings = { ...this.defaultSettings }
    }
    this.settingsLoaded = true
    if (!this.eg2RouterInjected) this.syncEg2Router()
  }

  private eg2SingleUrl(settings: KbSettings): string {
    const textUrl = settings.eg2TextUrl.trim()
    return textUrl !== '' ? textUrl : settings.eg2MultimodalUrl
  }

  private routerConfigForSettings(settings: KbSettings): {
    enabled: boolean
    topology: KbEg2Topology
    textUrl: string
    multimodalUrl: string
    apiKey: string
    preferLocalForQuery: boolean
  } {
    const enabled = settings.vectorEngineMode === 'eg2'
    if (settings.eg2Topology === 'single') {
      const singleUrl = this.eg2SingleUrl(settings)
      return {
        enabled,
        topology: 'single',
        textUrl: singleUrl,
        multimodalUrl: singleUrl,
        apiKey: settings.eg2ApiKey,
        preferLocalForQuery: settings.eg2PreferLocalForQuery
      }
    }
    return {
      enabled,
      topology: 'dual',
      textUrl: settings.eg2TextUrl,
      multimodalUrl: settings.eg2MultimodalUrl,
      apiKey: settings.eg2ApiKey,
      preferLocalForQuery: settings.eg2PreferLocalForQuery
    }
  }

  private syncEg2Router(partial?: {
    enabled?: boolean | undefined
    topology?: KbEg2Topology | undefined
    textUrl?: string | undefined
    multimodalUrl?: string | undefined
    apiKey?: string | undefined
    preferLocalForQuery?: boolean | undefined
  }): void {
    if (partial !== undefined) {
      const patch: {
        enabled?: boolean
        topology?: KbEg2Topology
        textUrl?: string
        multimodalUrl?: string
        apiKey?: string
        preferLocalForQuery?: boolean
      } = {}
      if (partial.enabled !== undefined) patch.enabled = partial.enabled
      if (partial.topology !== undefined) patch.topology = partial.topology
      if (partial.textUrl !== undefined) patch.textUrl = partial.textUrl
      if (partial.multimodalUrl !== undefined) patch.multimodalUrl = partial.multimodalUrl
      if (partial.apiKey !== undefined) patch.apiKey = partial.apiKey
      if (partial.preferLocalForQuery !== undefined) patch.preferLocalForQuery = partial.preferLocalForQuery
      if (Object.keys(patch).length > 0) this.eg2Router.updateConfig(patch)
      return
    }
    if (this.eg2RouterInjected) return
    this.eg2Router.updateConfig(this.routerConfigForSettings(this.settings))
  }

  private settingsView(): KbSettingsView {
    return {
      settings: {
        ...this.settings,
        eg2ApiKey: this.settings.eg2ApiKey === '' ? '' : EG2_API_KEY_MASK
      },
      defaults: { ...this.defaultSettings, eg2ApiKey: '' }
    }
  }

  private async ensureSettingsLoaded(): Promise<void> {
    if (!this.settingsLoaded) await this.refreshSettings()
  }

  async getSettings(): Promise<KbSettingsView> {
    await this.ensureSettingsLoaded()
    return this.settingsView()
  }

  async updateSettings(input: unknown): Promise<KbSettingsView> {
    if (!isRecord(input)) throw new InvalidArgumentError('settings must be an object')
    await this.ensureSettingsLoaded()
    const next: KbSettings = { ...this.settings }
    const changed: { key: keyof KbSettings; value: boolean | number | string }[] = []
    const explicitNewMode = Object.hasOwn(input, 'vectorEngineMode')
    const explicitNewTopology = Object.hasOwn(input, 'eg2Topology')
    const explicitNewStrategy = Object.hasOwn(input, 'eg2IngestStrategy')
    for (const [key, raw] of Object.entries(input)) {
      switch (key) {
        case 'vectorAutoEnabled': {
          const value = requireSettingBoolean(raw, key)
          if (value !== next.vectorAutoEnabled) {
            next.vectorAutoEnabled = value
            changed.push({ key, value })
          }
          break
        }
        case 'vectorDocsThreshold': {
          const value = requireSettingInteger(raw, key, 0, Number.MAX_SAFE_INTEGER)
          if (value !== next.vectorDocsThreshold) {
            next.vectorDocsThreshold = value
            changed.push({ key, value })
          }
          break
        }
        case 'vectorCharsThreshold': {
          const value = requireSettingInteger(raw, key, 0, Number.MAX_SAFE_INTEGER)
          if (value !== next.vectorCharsThreshold) {
            next.vectorCharsThreshold = value
            changed.push({ key, value })
          }
          break
        }
        case 'visionAutoOnUpload': {
          const value = requireSettingBoolean(raw, key)
          if (value !== next.visionAutoOnUpload) {
            next.visionAutoOnUpload = value
            changed.push({ key, value })
          }
          break
        }
        case 'pdfVisionEnabled': {
          const value = requireSettingBoolean(raw, key)
          if (value !== next.pdfVisionEnabled) {
            next.pdfVisionEnabled = value
            changed.push({ key, value })
          }
          break
        }
        case 'pdfVisionMaxPages': {
          const value = requireSettingInteger(raw, key, 1, 200)
          if (value !== next.pdfVisionMaxPages) {
            next.pdfVisionMaxPages = value
            changed.push({ key, value })
          }
          break
        }
        case 'audioListenEnabled': {
          const value = requireSettingBoolean(raw, key)
          if (value !== next.audioListenEnabled) {
            next.audioListenEnabled = value
            changed.push({ key, value })
          }
          break
        }
        case 'audioMaxMb': {
          const value = requireSettingInteger(raw, key, 1, 500)
          if (value !== next.audioMaxMb) {
            next.audioMaxMb = value
            changed.push({ key, value })
          }
          break
        }
        case 'visionModel': {
          const value = requireSettingModel(raw, key, this.defaultSettings.visionModel)
          if (value !== next.visionModel) {
            next.visionModel = value
            changed.push({ key, value })
          }
          break
        }
        case 'listenModel': {
          const value = requireSettingModel(raw, key, this.defaultSettings.listenModel)
          if (value !== next.listenModel) {
            next.listenModel = value
            changed.push({ key, value })
          }
          break
        }
        case 'vectorEngineMode': {
          const value = requireVectorEngineMode(raw, key)
          next.vectorEngineMode = value
          changed.push({ key, value })
          break
        }
        case 'eg2Topology': {
          const value = requireEg2Topology(raw, key)
          next.eg2Topology = value
          changed.push({ key, value })
          break
        }
        case 'eg2IngestStrategy': {
          const value = requireEg2IngestStrategy(raw, key)
          next.eg2IngestStrategy = value
          changed.push({ key, value })
          break
        }
        case 'eg2Enabled': {
          const value = requireSettingBoolean(raw, key)
          if (!explicitNewMode) {
            const modeTarget: KbVectorEngineMode = value ? 'eg2' : 'framework'
            if (modeTarget !== next.vectorEngineMode) {
              next.vectorEngineMode = modeTarget
              changed.push({ key: 'vectorEngineMode', value: modeTarget })
            }
            if (value && !explicitNewTopology && next.eg2Topology !== 'dual') {
              next.eg2Topology = 'dual'
              changed.push({ key: 'eg2Topology', value: 'dual' })
            }
          }
          break
        }
        case 'eg2TextUrl': {
          const value = requireSettingUrl(raw, key, this.defaultSettings.eg2TextUrl)
          if (value !== next.eg2TextUrl) {
            next.eg2TextUrl = value
            changed.push({ key, value })
          }
          break
        }
        case 'eg2MultimodalUrl': {
          const value = requireSettingUrl(raw, key, this.defaultSettings.eg2MultimodalUrl)
          if (value !== next.eg2MultimodalUrl) {
            next.eg2MultimodalUrl = value
            changed.push({ key, value })
          }
          break
        }
        case 'eg2ApiKey': {
          if (typeof raw !== 'string') throw new InvalidArgumentError(`${key} must be a string`)
          const trimmed = raw.trim()
          if (trimmed === EG2_API_KEY_MASK) break
          if (trimmed.length > MAX_SETTING_API_KEY_CHARS) {
            throw new InvalidArgumentError(`${key} exceeds ${MAX_SETTING_API_KEY_CHARS} characters`)
          }
          if (trimmed !== next.eg2ApiKey) {
            next.eg2ApiKey = trimmed
            changed.push({ key, value: trimmed })
          }
          break
        }
        case 'eg2DirectMultimodalIndex': {
          const value = requireSettingBoolean(raw, key)
          if (!explicitNewStrategy) {
            const strategyTarget: KbEg2IngestStrategy = value ? 'vector_first' : 'transcribe_both'
            if (strategyTarget !== next.eg2IngestStrategy) {
              next.eg2IngestStrategy = strategyTarget
              changed.push({ key: 'eg2IngestStrategy', value: strategyTarget })
            }
          }
          break
        }
        case 'eg2FallbackTranscribeOnOffline': {
          const value = requireSettingBoolean(raw, key)
          if (value !== next.eg2FallbackTranscribeOnOffline) {
            next.eg2FallbackTranscribeOnOffline = value
            changed.push({ key, value })
          }
          break
        }
        case 'eg2PreferLocalForQuery': {
          const value = requireSettingBoolean(raw, key)
          if (value !== next.eg2PreferLocalForQuery) {
            next.eg2PreferLocalForQuery = value
            changed.push({ key, value })
          }
          break
        }
        case 'eg2MultimodalDistanceThreshold': {
          const value = requireSettingNumber(raw, key, 0, 1)
          if (value !== next.eg2MultimodalDistanceThreshold) {
            next.eg2MultimodalDistanceThreshold = value
            changed.push({ key, value })
          }
          break
        }
        case 'eg2MultimodalMaxSlots': {
          const value = requireSettingInteger(raw, key, 1, 10)
          if (value !== next.eg2MultimodalMaxSlots) {
            next.eg2MultimodalMaxSlots = value
            changed.push({ key, value })
          }
          break
        }
        default:
          throw new InvalidArgumentError(`unknown setting: ${key}`)
      }
    }
    const legacyEnabled = next.vectorEngineMode === 'eg2'
    if (next.eg2Enabled !== legacyEnabled) {
      next.eg2Enabled = legacyEnabled
      if (!changed.some((entry) => entry.key === 'eg2Enabled')) {
        changed.push({ key: 'eg2Enabled', value: legacyEnabled })
      }
    }
    if (next.eg2DirectMultimodalIndex !== legacyEnabled) {
      next.eg2DirectMultimodalIndex = legacyEnabled
      if (!changed.some((entry) => entry.key === 'eg2DirectMultimodalIndex')) {
        changed.push({ key: 'eg2DirectMultimodalIndex', value: legacyEnabled })
      }
    }
    const now = this.now()
    for (const entry of changed) {
      await this.store.setSetting(entry.key, JSON.stringify(entry.value), now)
    }
    this.settings = next
    this.settingsLoaded = true
    const changedKeys = new Set(changed.map((entry) => entry.key))
    const routerPatch: {
      enabled?: boolean
      topology?: KbEg2Topology
      textUrl?: string
      multimodalUrl?: string
      apiKey?: string
      preferLocalForQuery?: boolean
    } = {}
    if (changedKeys.has('vectorEngineMode') || changedKeys.has('eg2Enabled')) {
      routerPatch.enabled = next.vectorEngineMode === 'eg2'
    }
    if (changedKeys.has('eg2ApiKey')) routerPatch.apiKey = next.eg2ApiKey
    if (changedKeys.has('eg2PreferLocalForQuery')) routerPatch.preferLocalForQuery = next.eg2PreferLocalForQuery
    const topologyChanged = changedKeys.has('eg2Topology')
    const textUrlChanged = changedKeys.has('eg2TextUrl')
    const multimodalUrlChanged = changedKeys.has('eg2MultimodalUrl')
    if (topologyChanged || textUrlChanged || multimodalUrlChanged) {
      const mapped = this.routerConfigForSettings(next)
      if (topologyChanged || next.eg2Topology === 'single') {
        routerPatch.topology = mapped.topology
        routerPatch.textUrl = mapped.textUrl
        routerPatch.multimodalUrl = mapped.multimodalUrl
      } else {
        if (textUrlChanged) routerPatch.textUrl = mapped.textUrl
        if (multimodalUrlChanged) routerPatch.multimodalUrl = mapped.multimodalUrl
      }
    }
    if (Object.keys(routerPatch).length > 0) this.syncEg2Router(routerPatch)
    const vectorTouched = changed.some(
      (entry) =>
        entry.key === 'vectorAutoEnabled' ||
        entry.key === 'vectorDocsThreshold' ||
        entry.key === 'vectorCharsThreshold'
    )
    if (vectorTouched) {
      if (!next.vectorAutoEnabled) this.cancelAllBackfills()
      else this.scheduleSettingsBackfill()
    }
    const eg2RecoveryEnabled = next.vectorEngineMode === 'eg2' && changed.some(
      (entry) =>
        entry.key === 'vectorEngineMode' ||
        entry.key === 'eg2Enabled' ||
        entry.key === 'eg2Topology' ||
        entry.key === 'eg2IngestStrategy'
    )
    if (eg2RecoveryEnabled) {
      this.schedulePendingMultimodalRecovery()
    }
    return this.settingsView()
  }

  getEg2Router(): Eg2EmbedRouter {
    return this.eg2Router
  }

  /** Cached or on-demand EG2 node status plus bounded pending multimodal stats (never includes the API key). */
  async getEg2Status(options: { forceProbe?: boolean | undefined } = {}): Promise<KbEg2StatusView> {
    await this.ensureSettingsLoaded()
    const status = await this.eg2Router.refreshStatus(options.forceProbe === true)
    return this.eg2StatusView(status)
  }

  /** Force-probe both EG2 nodes; Node B offline -> online recovery runs the pending multimodal queue. */
  async probeEg2(): Promise<KbEg2StatusView> {
    await this.ensureSettingsLoaded()
    const status = await this.eg2Router.probeAll()
    if (status.nodeB.online === true && this.settings.vectorEngineMode === 'eg2') {
      this.schedulePendingMultimodalRecovery()
    }
    return this.eg2StatusView(status)
  }

  private sanitizeEg2Message(raw: string, apiKey: string): string {
    const trimmedKey = apiKey.trim()
    const scrubbed = trimmedKey === '' ? raw : raw.split(trimmedKey).join('***')
    return redactAndClip(scrubbed, 200)
  }

  private async smokeHealth(
    baseUrl: string,
    apiKey: string,
    node: 'single' | 'text' | 'multimodal'
  ): Promise<{ online: boolean; error: string | null }> {
    const router = new Eg2EmbedRouter({
      topology: node === 'text' ? 'dual' : 'single',
      textUrl: baseUrl,
      multimodalUrl: baseUrl,
      apiKey: node === 'text' ? '' : apiKey,
      preferLocalForQuery: true,
      dimensions: EG2_EMBED_SMOKE_DIMENSIONS,
      healthTimeoutMs: EG2_MAX_HEALTH_TIMEOUT_MS,
      requestTimeoutMs: EG2_DEFAULT_REQUEST_TIMEOUT_MS,
      probeIntervalMs: 0,
      now: this.now
    })
    try {
      const online = node === 'text' ? await router.probeNodeA() : await router.probeNodeB()
      return online
        ? { online: true, error: null }
        : { online: false, error: '节点离线或健康检查失败（/health）' }
    } finally {
      router.dispose()
    }
  }

  private async smokeEmbedText(
    baseUrl: string,
    apiKey: string,
    node: 'single' | 'text' | 'multimodal'
  ): Promise<{ dimension: number | null; error: string | null }> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json'
    }
    if (node !== 'text' && apiKey !== '') headers['authorization'] = `Bearer ${apiKey}`
    const inputText = formatEg2QueryText(EG2_SMOKE_TEXT)
    const payload = node === 'text'
      ? JSON.stringify({ model: EG2_DEFAULT_TEXT_MODEL, input: [inputText] })
      : JSON.stringify({ input: [inputText] })
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, EG2_DEFAULT_REQUEST_TIMEOUT_MS)
    timer.unref()
    try {
      const response = await globalThis.fetch(`${baseUrl.replace(/\/+$/u, '')}/v1/embeddings`, {
        method: 'POST',
        headers,
        body: payload,
        signal: controller.signal
      })
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel().catch(() => undefined)
        return { dimension: null, error: `认证失败（HTTP ${response.status}），请检查 API Key` }
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined)
        return { dimension: null, error: `向量请求失败（HTTP ${response.status}）` }
      }
      let body: unknown
      try {
        body = await response.json()
      } catch {
        return { dimension: null, error: timedOut ? '向量请求超时' : '向量接口返回了无效 JSON' }
      }
      if (!isRecord(body) || !Array.isArray(body['data']) || body['data'].length === 0) {
        return { dimension: null, error: '向量接口响应缺少 data' }
      }
      const item: unknown = body['data'][0]
      const embedding = isRecord(item) ? item['embedding'] : undefined
      if (!Array.isArray(embedding)) return { dimension: null, error: '向量接口响应缺少 embedding' }
      const dimension = embedding.length
      let norm = 0
      for (const value of embedding) {
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          return { dimension, error: '返回向量包含无效数值' }
        }
        norm += value * value
      }
      if (!Number.isFinite(norm) || norm <= 0) {
        return { dimension, error: '返回向量无法归一化' }
      }
      if (dimension !== EG2_EMBED_SMOKE_DIMENSIONS) {
        return { dimension, error: `返回向量维度为 ${dimension}，需要 ${EG2_EMBED_SMOKE_DIMENSIONS}` }
      }
      return { dimension, error: null }
    } catch {
      return { dimension: null, error: timedOut ? '向量请求超时' : '节点离线或无法连接' }
    } finally {
      clearTimeout(timer)
    }
  }

  private async testEg2Node(
    role: 'single' | 'text' | 'multimodal',
    baseUrl: string,
    apiKey: string
  ): Promise<KbEg2TestNodeView> {
    const startedAt = this.now()
    const health = await this.smokeHealth(baseUrl, apiKey, role)
    if (!health.online) {
      return {
        role,
        online: false,
        latencyMs: null,
        dimension: null,
        error: this.sanitizeEg2Message(health.error ?? '节点离线', apiKey)
      }
    }
    const embedded = await this.smokeEmbedText(baseUrl, apiKey, role)
    const latencyMs = Math.max(0, this.now() - startedAt)
    return {
      role,
      online: true,
      latencyMs,
      dimension: embedded.dimension,
      error: embedded.error === null ? null : this.sanitizeEg2Message(embedded.error, apiKey)
    }
  }

  private async runEg2Smoke(
    topology: KbEg2Topology,
    textUrl: string,
    multimodalUrl: string,
    apiKey: string
  ): Promise<KbEg2TestResultView> {
    let nodes: KbEg2TestNodeView[]
    if (topology === 'single') {
      nodes = [await this.testEg2Node('single', textUrl, apiKey)]
    } else {
      const [textNode, multimodalNode] = await Promise.all([
        this.testEg2Node('text', textUrl, ''),
        this.testEg2Node('multimodal', multimodalUrl, apiKey)
      ])
      nodes = [textNode, multimodalNode]
    }
    const ok = nodes.length > 0 && nodes.every(
      (node) => node.online && node.dimension === EG2_EMBED_SMOKE_DIMENSIONS && node.error === null
    )
    const firstDimension = nodes[0]?.dimension ?? null
    const dimension = ok
      ? EG2_EMBED_SMOKE_DIMENSIONS
      : (nodes.every((node) => node.dimension !== null && node.dimension === firstDimension) ? firstDimension : null)
    const latencies = nodes
      .map((node) => node.latencyMs)
      .filter((value): value is number => value !== null)
    const latencyMs = latencies.length === 0 ? null : Math.max(...latencies)
    const firstError = nodes.find((node) => node.error !== null)?.error ?? null
    return {
      ok,
      topology,
      dimension,
      latencyMs,
      nodes,
      error: ok ? null : this.sanitizeEg2Message(firstError ?? 'EG2 端点校验未通过', apiKey)
    }
  }

  /** Probe an unsaved EG2 candidate endpoint (health + 768-dim text vector) without persisting or echoing the key. */
  async testEg2Endpoint(input: unknown): Promise<KbEg2TestResultView> {
    if (!isRecord(input)) throw new InvalidArgumentError('test request must be an object')
    await this.ensureSettingsLoaded()
    const topology = requireEg2Topology(readField(input, 'topology'), 'topology')
    const readUrl = (key: 'textUrl' | 'multimodalUrl'): string | undefined => {
      const raw = readField(input, key)
      if (raw === undefined) return undefined
      if (typeof raw !== 'string') throw new InvalidArgumentError(`${key} must be a string`)
      const trimmed = raw.trim()
      if (trimmed === '') throw new InvalidArgumentError(`${key} must not be empty`)
      if (trimmed.length > MAX_SETTING_URL_CHARS) {
        throw new InvalidArgumentError(`${key} exceeds ${MAX_SETTING_URL_CHARS} characters`)
      }
      if (!isValidSettingUrl(trimmed)) throw new InvalidArgumentError(`${key} must be an http(s) URL`)
      return trimmed
    }
    const textCandidate = readUrl('textUrl')
    const multimodalCandidate = readUrl('multimodalUrl')
    const keyRaw = readField(input, 'apiKey')
    let apiKey = this.settings.eg2ApiKey
    if (keyRaw !== undefined) {
      if (typeof keyRaw !== 'string') throw new InvalidArgumentError('apiKey must be a string')
      const trimmed = keyRaw.trim()
      if (trimmed.length > MAX_SETTING_API_KEY_CHARS) {
        throw new InvalidArgumentError(`apiKey exceeds ${MAX_SETTING_API_KEY_CHARS} characters`)
      }
      if (trimmed !== '') apiKey = trimmed
    }
    if (topology === 'single') {
      const singleUrl = textCandidate ?? multimodalCandidate ?? this.eg2SingleUrl(this.settings)
      return this.runEg2Smoke('single', singleUrl, singleUrl, apiKey)
    }
    const textUrl = textCandidate ?? this.settings.eg2TextUrl
    const multimodalUrl = multimodalCandidate ?? this.settings.eg2MultimodalUrl
    return this.runEg2Smoke('dual', textUrl, multimodalUrl, apiKey)
  }

  /** Register/update the EG2 provider and switch framework @embed after a saved-settings smoke test. */
  async syncFrameworkEmbed(input: unknown): Promise<KbFrameworkEmbedSyncView> {
    if (!isRecord(input) || input['confirm'] !== true) {
      throw new InvalidArgumentError('confirm must be true')
    }
    await this.ensureSettingsLoaded()
    const topology = this.settings.eg2Topology
    const singleUrl = this.eg2SingleUrl(this.settings)
    const smoke = await this.runEg2Smoke(
      topology,
      topology === 'single' ? singleUrl : this.settings.eg2TextUrl,
      topology === 'single' ? singleUrl : this.settings.eg2MultimodalUrl,
      this.settings.eg2ApiKey
    )
    if (!smoke.ok) {
      throw new InvalidArgumentError(`EG2 端点校验失败：${smoke.error ?? '请检查端点地址与 API Key'}`)
    }
    const controller = this.frameworkEmbed
    let available = false
    try {
      available = controller !== undefined && controller.isAvailable()
    } catch {
      available = false
    }
    if (controller === undefined || !available) {
      return {
        supported: false,
        synced: false,
        providerId: null,
        modelAddress: null,
        previousEmbedModel: null,
        reason: '当前环境未加载宿主配置或路由服务，无法同步框架 @embed'
      }
    }
    let previousEmbedModel: string | null = null
    try {
      previousEmbedModel = controller.readEmbedModel()
    } catch {
      previousEmbedModel = null
    }
    const base = topology === 'single' ? singleUrl : this.settings.eg2TextUrl
    try {
      const outcome = await controller.syncFrameworkEmbed({
        topology,
        baseURL: `${base.replace(/\/+$/u, '')}/v1`,
        apiKey: this.settings.eg2ApiKey,
        providerId: EG2_FRAMEWORK_PROVIDER_ID,
        routeId: EG2_FRAMEWORK_ROUTE_ID,
        modelId: EG2_FRAMEWORK_MODEL_ID,
        modelAddress: EG2_FRAMEWORK_MODEL_ADDRESS
      })
      return {
        supported: true,
        synced: true,
        providerId: outcome.providerId === '' ? EG2_FRAMEWORK_PROVIDER_ID : outcome.providerId,
        modelAddress: outcome.modelAddress === '' ? EG2_FRAMEWORK_MODEL_ADDRESS : outcome.modelAddress,
        previousEmbedModel: outcome.previousEmbedModel ?? previousEmbedModel,
        reason: null
      }
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error)
      return {
        supported: true,
        synced: false,
        providerId: null,
        modelAddress: null,
        previousEmbedModel,
        reason: this.sanitizeEg2Message(raw, this.settings.eg2ApiKey)
      }
    }
  }

  private async eg2StatusView(status: Eg2RouterStatus): Promise<KbEg2StatusView> {
    const single = this.settings.eg2Topology === 'single'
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
      apiKeyConfigured: this.settings.eg2ApiKey !== ''
    }
  }

  private multimodalActiveSlotCount(): number {
    return (
      this.multimodalActiveDocs.size +
      (this.multimodalRunning === undefined ? 0 : 1) +
      (this.multimodalRecoverActive ? 1 : 0)
    )
  }

  private async eg2PendingStatsView(): Promise<KbEg2PendingStatsView> {
    const liveDocs = new Set<string>()
    for (const docId of this.multimodalActiveDocs.keys()) liveDocs.add(docId)
    for (const docId of this.multimodalQueuedDocs) liveDocs.add(docId)
    for (const docId of this.multimodalRecoveringDocs) liveDocs.add(docId)
    for (const docId of this.multimodalRerunDocs) liveDocs.add(docId)
    if (!this.disposed) {
      for (const docId of await this.pendingMultimodalDocScan()) liveDocs.add(docId)
    }
    return {
      active: this.multimodalActiveSlotCount(),
      queued: this.multimodalQueue.length,
      pendingDocs: liveDocs.size,
      recoverQueued: this.multimodalRecoverQueued
    }
  }

  /** Scan completed docs for `multimodalEmbedPending` with a short TTL and bounded result set. */
  private async pendingMultimodalDocScan(): Promise<ReadonlySet<string>> {
    const now = this.now()
    const cached = this.multimodalPendingScan
    if (cached !== undefined && now >= cached.at && now - cached.at < MULTIMODAL_PENDING_SCAN_TTL_MS) {
      return cached.ids
    }
    const ids = new Set<string>()
    try {
      const rows = await this.store.listPendingMultimodalDocuments(MAX_MULTIMODAL_PENDING_DOCS)
      for (const row of rows) {
        if (ids.size >= MAX_MULTIMODAL_PENDING_DOCS) break
        if (metaObject(row.meta_json)['multimodalEmbedPending'] === true) ids.add(row.id)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.warn(`pending multimodal status scan failed: ${message}`)
    }
    this.multimodalPendingScan = { at: this.now(), ids }
    return ids
  }

  /** Custom hook wins; otherwise the EG2 router wrapper when enabled; else undefined. */
  getEmbedMultimodal(): KbEmbedMultimodalFunction | undefined {
    if (this.embedMultimodalFn !== undefined) return this.embedMultimodalFn
    if (this.settings.vectorEngineMode !== 'eg2') return undefined
    return (inputs) => this.eg2Router.embed(inputs)
  }

  getEmbedCapabilities(): KbEmbedCapabilities {
    const custom = this.embedMultimodalFn !== undefined
    if (this.settings.vectorEngineMode === 'eg2') {
      const routerCaps = this.eg2Router.capabilities()
      return {
        text: true,
        image: routerCaps.image || custom,
        audio: routerCaps.audio || custom,
        queryText: true,
        documentText: true,
        multimodal: routerCaps.multimodal || custom,
        ...(routerCaps.nodeBOnline === undefined ? {} : { nodeBOnline: routerCaps.nodeBOnline })
      }
    }
    return {
      text: true,
      image: custom,
      audio: custom,
      queryText: true,
      documentText: true,
      multimodal: custom
    }
  }

  private readFrameworkEmbedModel(): string | null {
    try {
      const model = this.frameworkEmbed?.readEmbedModel() ?? null
      if (typeof model !== 'string') return null
      const trimmed = model.trim()
      return trimmed === '' ? null : trimmed
    } catch {
      return null
    }
  }

  /** Default embedding model for new KBs / empty KB model under the active engine mode. */
  defaultKbEmbeddingModel(): string {
    if (this.settings.vectorEngineMode === 'eg2') return EG2_DEFAULT_MODEL_ADDRESS
    return this.readFrameworkEmbedModel() ?? this.embeddingModel
  }

  activeEmbeddingDim(): number {
    return this.settings.vectorEngineMode === 'eg2' ? EG2_EMBED_SMOKE_DIMENSIONS : this.embeddingDim
  }

  getRules(): readonly ScopeRule[] {
    return this.runtimeRules
  }

  getRulesSource(): 'db' | 'config' {
    return this.rulesSource
  }

  async getRulesView(): Promise<{
    rules: readonly ScopeRule[]
    source: 'db' | 'config'
    kbs: readonly { id: string; name: string; description?: string }[]
  }> {
    await this.refreshRules()
    await this.refreshKbMeta()
    return {
      rules: this.runtimeRules,
      source: this.rulesSource,
      kbs: this.listKbCatalog()
    }
  }

  async setRules(input: unknown): Promise<{
    rules: readonly ScopeRule[]
    source: 'db'
    kbs: readonly { id: string; name: string; description?: string }[]
  }> {
    const rules = validateScopeRules(input)
    const now = this.now()
    const rows: KbRuleRow[] = rules.length === 0
      ? [{
          id: RULES_OVERRIDE_ID,
          payload_json: JSON.stringify({ explicit: true }),
          order_index: 0,
          updated_at: now
        }]
      : rules.map((rule, index) => ({
          id: rule.id ?? `rule-${index + 1}`,
          payload_json: JSON.stringify(rule),
          order_index: index,
          updated_at: now
        }))
    await this.store.replaceKbRules(rows)
    this.runtimeRules = rules
    this.rulesSource = 'db'
    await this.refreshKbMeta()
    return {
      rules: this.runtimeRules,
      source: 'db',
      kbs: this.listKbCatalog()
    }
  }

  private effectiveKb(kbId: string): KbConfigEntry | undefined {
    const seed = this.kbs.find((kb) => kb.id === kbId)
    const meta = this.metaRows.get(kbId)
    if (meta !== undefined) {
      if (meta.deleted === true) return undefined
      const name = typeof meta.name === 'string' ? meta.name.trim() : ''
      const description = typeof meta.description === 'string' ? meta.description : ''
      const model = typeof meta.embedding_model === 'string' ? meta.embedding_model.trim() : ''
      const dim = Number.isFinite(meta.embedding_dim) && meta.embedding_dim > 0
        ? Math.trunc(meta.embedding_dim)
        : (seed?.embeddingDim ?? this.embeddingDim)
      return {
        id: kbId,
        name: name !== '' ? name : (seed?.name ?? kbId),
        description,
        embeddingModel: model,
        embeddingDim: dim
      }
    }
    return seed
  }

  private effectiveKbs(): KbConfigEntry[] {
    const out: KbConfigEntry[] = []
    const seen = new Set<string>()
    for (const seed of this.kbs) {
      seen.add(seed.id)
      const entry = this.effectiveKb(seed.id)
      if (entry !== undefined) out.push(entry)
    }
    for (const row of this.metaRows.values()) {
      if (seen.has(row.id)) continue
      const entry = this.effectiveKb(row.id)
      if (entry !== undefined) out.push(entry)
    }
    return out
  }

  // ---- catalog / views ----------------------------------------------------

  listKbCatalog(): { id: string; name: string; description?: string }[] {
    const entries = this.effectiveKbs()
    if (entries.length > 0) {
      return entries.map((kb) => ({
        id: kb.id,
        name: kb.name,
        ...(kb.description === '' ? {} : { description: kb.description })
      }))
    }
    if (this.kbs.length > 0) return []
    return [{ id: this.defaultKbId, name: this.defaultKbId }]
  }

  findKb(kbId: string): KbConfigEntry | undefined {
    return this.effectiveKb(kbId)
  }

  private kbMeta(kbId: string): {
    name: string
    description: string
    embeddingModel: string
    embeddingDim: number
  } {
    const kb = this.effectiveKb(kbId)
    const model = typeof kb?.embeddingModel === 'string' ? kb.embeddingModel.trim() : ''
    return {
      name: kb?.name ?? kbId,
      description: kb?.description ?? '',
      embeddingModel: model === '' ? this.defaultKbEmbeddingModel() : model,
      embeddingDim: kb?.embeddingDim ?? this.embeddingDim
    }
  }

  private isEmbeddingCompatibleWithActiveEngine(model: string, dim: number): boolean {
    if (dim !== this.activeEmbeddingDim()) return false
    const modelIsEg2 = model.startsWith('eg2:') || model.startsWith('eg2-local:')
    if (this.settings.vectorEngineMode === 'eg2') return modelIsEg2
    const active = this.defaultKbEmbeddingModel()
    const activeIsEg2 = active.startsWith('eg2:') || active.startsWith('eg2-local:')
    return model === active || (modelIsEg2 && activeIsEg2)
  }

  /** Stable id/name reference used by all name-based ACL checks. */
  kbAccessRef(kbId: string): { id: string; name: string } {
    return { id: kbId, name: this.kbMeta(kbId).name }
  }

  canReadKb(scope: KbDocBriefScope | undefined, kbId: string): boolean {
    return specIncludes(scope?.readableKbs, this.kbAccessRef(kbId))
  }

  docListView(doc: KbDocumentRow): KbDocumentListView {
    return {
      id: doc.id,
      title: doc.title,
      fileName: doc.file_name,
      storageId: doc.storage_id,
      kind: doc.kind,
      status: doc.status,
      chunkCount: doc.chunk_count,
      charCount: doc.char_count,
      byteSize: doc.byte_size,
      mime: doc.mime,
      docDate: doc.doc_date,
      effectiveFrom: doc.effective_from,
      effectiveUntil: doc.effective_until,
      errorMessage: doc.error_message,
      createdAt: doc.created_at,
      updatedAt: doc.updated_at,
      parentDocId: doc.parent_doc_id,
      anchorChunkIndex: doc.anchor_chunk_index,
      folderPath: normalizeFolderPath(doc.folder_path),
      tags: metaTags(doc.meta_json)
    }
  }

  assetUrl(kbId: string, assetId: string): string {
    return `/api/kb/${encodeURIComponent(kbId)}/assets/${encodeURIComponent(assetId)}`
  }

  private assetView(asset: KbDocumentRow): KbAssetRowView {
    const meta = parseMetaJson(asset.meta_json)
    const vision = readVisionMeta(meta)
    const captionRaw = meta['caption']
    return {
      id: asset.id,
      kind: asset.kind === 'audio' ? 'audio' : 'image',
      fileName: asset.file_name,
      mime: asset.mime,
      width: asset.width,
      height: asset.height,
      status: asset.status,
      anchorChunkIndex: asset.anchor_chunk_index,
      url: this.assetUrl(asset.kb_id, asset.id),
      caption: typeof captionRaw === 'string' ? captionRaw : '',
      description: vision?.description ?? '',
      ocrText: vision?.ocrText ?? '',
      tags: metaTags(asset.meta_json),
      describeSource: vision?.source ?? '',
      visionStatus: vision?.status ?? 'none',
      hasBlob: asset.storage_id !== '',
      ...(isUntranscribedDirectMedia(asset) ? { needsTranscribe: true } : {})
    }
  }

  // ---- lazy state ---------------------------------------------------------

  async indexState(kbId: string): Promise<KbIndexState> {
    await this.ensureSettingsLoaded()
    const totals = await this.store.totals(kbId)
    const docs = await this.store.listDocuments(kbId)
    const hasVectors = this.vectorizedKbs.has(kbId) || docs.some((doc) => isVectorIndexed(doc))
    if (hasVectors) this.vectorizedKbs.add(kbId)
    const thresholdsMet = settingsThresholdsMet(totals.docCount, totals.totalChars, this.settings)
    const vectorEligible = hasVectors || thresholdsMet
    return {
      docCount: totals.docCount,
      totalChars: totals.totalChars,
      thresholdMet: this.settings.vectorAutoEnabled && vectorEligible,
      indexed: true,
      docsLimit: this.settings.vectorDocsThreshold,
      charsLimit: this.settings.vectorCharsThreshold,
      vectorAutoEnabled: this.settings.vectorAutoEnabled,
      vectorEligible
    }
  }

  async getKbStats(kbId: string): Promise<KbKbStats> {
    await this.ensureSettingsLoaded()
    const rowDocs = await this.store.listDocuments(kbId)
    let docCount = 0
    let nonImageDocCount = 0
    let totalChars = 0
    let chunkCount = 0
    let vectorCount = 0
    let pendingCount = 0
    let processingCount = 0
    let failedCount = 0
    let pendingTranscribeCount = 0
    let completedCount = 0
    for (const doc of rowDocs) {
      if (doc.kb_id !== kbId) continue
      const docChunks = Math.max(0, doc.chunk_count)
      chunkCount += docChunks
      const meta = parseMetaJson(doc.meta_json)
      if (meta['vectorIndexed'] === true) vectorCount += docChunks
      if (isInlineImageAsset(doc)) continue
      docCount += 1
      if (doc.kind !== 'image') {
        nonImageDocCount += 1
        totalChars += Math.max(0, doc.char_count)
      }
      switch (doc.status) {
        case 'pending':
          pendingCount += 1
          break
        case 'processing':
          processingCount += 1
          break
        case 'failed':
          failedCount += 1
          break
        case 'pending_transcribe':
          pendingTranscribeCount += 1
          break
        case 'completed':
          completedCount += 1
          break
      }
    }
    const hasVectors = vectorCount > 0 || rowDocs.some((doc) => isVectorIndexed(doc))
    if (hasVectors) this.vectorizedKbs.add(kbId)
    const thresholdsMet = settingsThresholdsMet(nonImageDocCount, totalChars, this.settings)
    const vectorEligible = hasVectors || thresholdsMet
    const meta = this.kbMeta(kbId)
    const expectedEmbeddingModel = this.defaultKbEmbeddingModel()
    return {
      kbId,
      name: meta.name,
      description: meta.description,
      embeddingModel: meta.embeddingModel,
      embeddingDim: meta.embeddingDim,
      embeddingCompatibleWithActiveEngine:
        this.isEmbeddingCompatibleWithActiveEngine(meta.embeddingModel, meta.embeddingDim),
      expectedEmbeddingModel,
      totalDocuments: rowDocs.length,
      docCount,
      totalChars,
      thresholdMet: this.settings.vectorAutoEnabled && vectorEligible,
      indexed: true,
      docsLimit: this.settings.vectorDocsThreshold,
      charsLimit: this.settings.vectorCharsThreshold,
      vectorAutoEnabled: this.settings.vectorAutoEnabled,
      vectorEligible,
      chunkCount,
      vectorCount,
      pendingCount,
      processingCount,
      failedCount,
      pendingTranscribeCount,
      completedCount
    }
  }

  async getOverview(activeKbId?: string, scope?: KbDocBriefScope): Promise<KbOverviewView> {
    await this.refreshKbMeta()
    const entries = this.effectiveKbs()
    const allIds = entries.length > 0 ? entries.map((kb) => kb.id) : []
    const kbIds = scope === undefined
      ? allIds
      : allIds.filter((id) => this.canReadKb(scope, id))
    const kbs = await Promise.all(kbIds.map((id) => this.getKbStats(id)))
    const active = activeKbId !== undefined && kbIds.includes(activeKbId)
      ? activeKbId
      : (kbIds.includes(this.defaultKbId) ? this.defaultKbId : (kbIds[0] ?? ''))
    return { kbs, activeKbId: active }
  }

  async createKb(input: {
    name: string
    description?: string | undefined
    embeddingModel?: string | undefined
    embeddingDim?: number | undefined
  }): Promise<KbConfigEntry> {
    await this.refreshKbMeta()
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    if (name === '') throw new InvalidArgumentError('name is required')
    validateTextLength(name, MAX_TITLE_CHARS, 'name')
    const description = (input.description ?? '').trim()
    validateTextLength(description, MAX_KB_DESCRIPTION_CHARS, 'description')
    const requestedModel = (input.embeddingModel ?? '').trim()
    const embeddingModel = requestedModel === '' ? this.defaultKbEmbeddingModel() : requestedModel
    validateTextLength(embeddingModel, MAX_KB_MODEL_CHARS, 'embeddingModel')
    const embeddingDim = normalizeKbEmbeddingDim(input.embeddingDim, this.activeEmbeddingDim())
    const id = randomUUID()
    const row: KbMetaRow = {
      id,
      name,
      description,
      embedding_model: embeddingModel,
      embedding_dim: embeddingDim,
      deleted: false,
      updated_at: this.now()
    }
    await this.store.upsertKbMeta(row)
    this.metaRows.set(id, row)
    return this.effectiveKb(id) ?? {
      id,
      name,
      description,
      embeddingModel,
      embeddingDim
    }
  }

  async updateKb(
    kbId: string,
    input: {
      name?: string | undefined
      description?: string | undefined
      embeddingModel?: string | undefined
      embeddingDim?: number | undefined
    }
  ): Promise<KbConfigEntry> {
    await this.refreshKbMeta()
    const current = this.effectiveKb(kbId)
    if (current === undefined) throw new InvalidArgumentError('knowledge base not found')
    const name = input.name === undefined ? current.name : input.name.trim()
    if (name === '') throw new InvalidArgumentError('name is required')
    validateTextLength(name, MAX_TITLE_CHARS, 'name')
    const description = input.description === undefined ? current.description : input.description.trim()
    validateTextLength(description, MAX_KB_DESCRIPTION_CHARS, 'description')
    const currentModel = (current.embeddingModel ?? '').trim()
    const embeddingModel = input.embeddingModel === undefined
      ? (currentModel === '' ? this.defaultKbEmbeddingModel() : currentModel)
      : (input.embeddingModel.trim() === '' ? this.defaultKbEmbeddingModel() : input.embeddingModel.trim())
    validateTextLength(embeddingModel, MAX_KB_MODEL_CHARS, 'embeddingModel')
    const embeddingDim = input.embeddingDim === undefined
      ? (current.embeddingDim ?? this.activeEmbeddingDim())
      : normalizeKbEmbeddingDim(input.embeddingDim, current.embeddingDim ?? this.activeEmbeddingDim())
    const row: KbMetaRow = {
      id: kbId,
      name,
      description,
      embedding_model: embeddingModel,
      embedding_dim: embeddingDim,
      deleted: false,
      updated_at: this.now()
    }
    await this.store.upsertKbMeta(row)
    this.metaRows.set(kbId, row)
    return this.effectiveKb(kbId) ?? {
      id: kbId,
      name,
      description,
      embeddingModel,
      embeddingDim
    }
  }

  async deleteKb(kbId: string): Promise<{ deleted: boolean }> {
    await this.refreshKbMeta()
    const current = this.effectiveKb(kbId)
    if (current === undefined) throw new InvalidArgumentError('knowledge base not found')
    const docs = await this.store.listDocuments(kbId)
    if (docs.length > 0) {
      throw new InvalidArgumentError('knowledge base is not empty')
    }
    this.cancelEnrichmentsForKb(kbId)
    const isSeed = this.kbs.some((kb) => kb.id === kbId)
    if (isSeed) {
      const row: KbMetaRow = {
        id: kbId,
        name: current.name,
        description: current.description,
        embedding_model: current.embeddingModel ?? '',
        embedding_dim: current.embeddingDim ?? this.embeddingDim,
        deleted: true,
        updated_at: this.now()
      }
      await this.store.upsertKbMeta(row)
      this.metaRows.set(kbId, row)
    } else {
      await this.store.removeKbMeta(kbId)
      this.metaRows.delete(kbId)
    }
    this.indexCache.delete(kbId)
    this.cacheVersions.delete(kbId)
    this.vectorizedKbs.delete(kbId)
    this.cancelBackfill(kbId)
    this.warming.delete(kbId)
    this.loadingIndexes.delete(kbId)
    this.orphanSuspects.delete(kbId)
    this.transcribeQueue.cancelKb(kbId)
    this.cancelMultimodalForKb(kbId)
    if (this.orphanSuspects.size === 0 && this.orphanTimer !== undefined) {
      clearTimeout(this.orphanTimer)
      this.orphanTimer = undefined
    }
    this.vectorSync.cancelKb(kbId)
    return { deleted: true }
  }

  getEngineView(): KbEngineView {
    if (this.exact === null && this.readVector !== undefined) {
      const detected = detectVectorExact(this.readVector())
      if (typeof detected === 'boolean') {
        this.exact = detected
        this.exactSource = 'backend'
      }
    }
    const vectorEngineMode = this.settings.vectorEngineMode
    const frameworkEmbedModel = this.readFrameworkEmbedModel()
    const defaultKbEmbeddingModel = vectorEngineMode === 'eg2'
      ? EG2_DEFAULT_MODEL_ADDRESS
      : (frameworkEmbedModel ?? this.embeddingModel)
    return {
      threshold: { docs: this.settings.vectorDocsThreshold, chars: this.settings.vectorCharsThreshold },
      exact: this.exact,
      exactConfigured: this.exactConfigured,
      exactSource: this.exactSource,
      toolPrefix: this.toolPrefix,
      embeddingModel: this.embeddingModel,
      embeddingDim: this.embeddingDim,
      vectorEngineMode,
      activeEngine: vectorEngineMode,
      activeEmbeddingModel: defaultKbEmbeddingModel,
      activeEmbeddingDim: this.activeEmbeddingDim(),
      frameworkEmbedModel,
      frameworkEmbedAligned:
        frameworkEmbedModel !== null && frameworkEmbedModel.startsWith('eg2-local:'),
      eg2Topology: this.settings.eg2Topology,
      eg2IngestStrategy: this.settings.eg2IngestStrategy,
      defaultKbEmbeddingModel,
      vectorBackend: this.vector?.name ?? null,
      rerankEnabled: this.rerankConfig.enabled,
      rerankModel: this.rerankConfig.model,
      workerConcurrency: this.concurrency,
      migration: {
        available: true,
        script: 'scripts/migrate-from-weknora-lite.mjs',
        dryRunByDefault: true,
        embeddingApiCalls: 0
      }
    }
  }

  /**
   * Read-only runtime diagnostics snapshot for `GET /api/kb/metrics`.
   * Zero-latency: reads cached counters and cached EG2 node health only; never
   * performs network probes and never exposes credentials or document content.
   */
  getMetrics(): KbMetricsView {
    const parserPool = this.parserPool
    const vectorSync = this.vectorSync.getStats()
    const status = this.eg2Router.getStatus()
    const topology = this.settings.eg2Topology
    const nodeA = topology === 'single' ? status.nodeB : status.nodeA
    const nodeB = status.nodeB
    const now = this.now()
    const cooldownRemainingMs =
      nodeB.cooldownUntil === null ? 0 : Math.max(0, nodeB.cooldownUntil - now)
    return {
      bm25Cache: this.getBm25CacheStats(),
      queues: {
        parserPool: {
          workers: parserPool?.workers ?? 0,
          active: parserPool?.active ?? 0,
          pending: parserPool?.pending ?? 0
        },
        vectorSync: {
          activeCount: vectorSync.activeCount,
          pendingCount: vectorSync.pendingCount,
          completedCount: vectorSync.completedCount,
          failedCount: vectorSync.failedCount,
          droppedCount: vectorSync.droppedCount
        },
        transcribe: {
          activeCount: this.transcribeQueue.activeCount,
          pendingCount: this.transcribeQueue.pendingCount
        },
        multimodalDirect: {
          activeCount: this.multimodalActiveSlotCount(),
          pendingCount: this.multimodalQueue.length
        },
        enrich: {
          activeCount: this.enrichActive === undefined ? 0 : 1,
          pendingCount: this.enrichPending.size
        }
      },
      reranker: this.rerankConfig.enabled ? this.reranker.snapshot() : { enabled: false },
      eg2: {
        enabled: this.settings.vectorEngineMode === 'eg2',
        topology,
        nodeA: {
          online: nodeA.online,
          latencyMs: nodeA.latencyMs,
          checkedAt: nodeA.checkedAt
        },
        nodeB: {
          online: nodeB.online,
          latencyMs: nodeB.latencyMs,
          checkedAt: nodeB.checkedAt,
          cooldownUntil: nodeB.cooldownUntil,
          cooldownRemainingMs
        }
      }
    }
  }

  // ---- ingestion ----------------------------------------------------------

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

  private buildMediaChunks(
    label: string,
    title: string,
    content: string,
    docDate: string | null,
    timing?: IngestPhaseClock
  ): SyntheticIndexResult {
    const chunked = measureIngestPhaseSync(timing, 'chunkMs', () =>
      chunkDocument({ title, content, docDate })
    )
    const prefix = `[${label} | ${title} | ${docDate ?? ''}]`.trim()
    return {
      chunks: chunked.chunks.map((chunk) => ({ ...chunk, context_prefix: prefix })),
      toc: chunked.toc,
      charCount: chunked.charCount
    }
  }

  /** Replace synthetic media chunks/BM25 and apply the auto-vector policy. */
  private async applySyntheticIndex(
    doc: KbDocumentRow,
    built: SyntheticIndexResult,
    metaBase: Record<string, unknown>,
    options: { alreadyVectorized?: boolean; rowPatch?: Partial<KbDocumentRow>; timing?: IngestPhaseClock | undefined } = {}
  ): Promise<KbDocumentRow | undefined> {
    const timing = options.timing
    const oldChunks = await measureIngestPhase(timing, 'dbWriteMs', () => this.store.listChunks(doc.id))
    const oldVectorized = isVectorIndexed(doc)
    this.vectorSync.cancelDoc(doc.kb_id, doc.id)
    let canVectorSync = false
    if (built.chunks.length > 0) {
      if (doc.kind === 'image') {
        canVectorSync = await this.shouldAutoVectorizeKb(doc.kb_id, undefined, options.alreadyVectorized)
      } else {
        const totals = await measureIngestPhase(timing, 'dbWriteMs', () => this.store.totals(doc.kb_id))
        const projected: KbDocumentTotals = {
          docCount: totals.docCount,
          totalChars: Math.max(0, totals.totalChars - Math.max(0, doc.char_count) + built.charCount)
        }
        canVectorSync = await this.shouldAutoVectorizeKb(doc.kb_id, projected, options.alreadyVectorized)
      }
    }
    const nextMeta: Record<string, unknown> = { ...metaBase, vectorIndexed: false }
    delete nextMeta['multimodalEmbedPending']
    delete nextMeta['multimodalPendingChunkIds']
    delete nextMeta['directMultimodal']
    delete nextMeta['embedMode']
    if (canVectorSync) nextMeta['vectorPending'] = true
    else delete nextMeta['vectorPending']
    const metaJson = buildMetaJson({}, [], nextMeta)
    const chunkRows = await measureIngestPhase(timing, 'dbWriteMs', () =>
      this.store.replaceChunks(doc.kb_id, doc.id, built.chunks, {
        existingRows: oldChunks
      })
    )
    const updated = await measureIngestPhase(timing, 'dbWriteMs', () =>
      this.store.updateDocument(doc.id, {
        ...options.rowPatch,
        status: 'completed',
        error_message: null,
        chunk_count: chunkRows.length,
        char_count: built.charCount,
        toc_json: JSON.stringify(built.toc),
        meta_json: metaJson
      })
    )
    if (updated === undefined) return undefined
    measureIngestPhaseSync(timing, 'bm25Ms', () =>
      this.applySavedDocumentToCache(doc.kb_id, oldChunks, chunkRows, updated)
    )
    const removeIds = oldVectorized ? oldChunks.map((chunk) => chunk.id) : []
    this.scheduleVectorSync(doc.kb_id, doc.id, removeIds, canVectorSync)
    if (oldVectorized && !canVectorSync) this.vectorizedKbs.delete(doc.kb_id)
    this.scheduleEnrichment(updated)
    return updated
  }

  /** Clear synthetic media chunks/vectors and reset to pending_transcribe. */
  private async clearSyntheticIndex(
    doc: KbDocumentRow,
    metaBase: Record<string, unknown>,
    rowPatch: Partial<KbDocumentRow> = {},
    options: { timing?: IngestPhaseClock | undefined } = {}
  ): Promise<KbDocumentRow | undefined> {
    const timing = options.timing
    const oldChunks = await measureIngestPhase(timing, 'dbWriteMs', () => this.store.listChunks(doc.id))
    const oldVectorized = isVectorIndexed(doc)
    this.vectorSync.cancelDoc(doc.kb_id, doc.id)
    if (oldChunks.length > 0 && oldVectorized) {
      await this.removeVectorsSafely(doc.kb_id, oldChunks.map((chunk) => chunk.id))
    }
    const nextMeta: Record<string, unknown> = { ...metaBase, vectorIndexed: false }
    delete nextMeta['vectorPending']
    delete nextMeta['multimodalEmbedPending']
    delete nextMeta['multimodalPendingChunkIds']
    delete nextMeta['directMultimodal']
    delete nextMeta['embedMode']
    const updated = await measureIngestPhase(timing, 'dbWriteMs', () =>
      this.store.updateDocument(doc.id, {
        ...rowPatch,
        status: 'pending_transcribe',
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
        this.store.deleteChunksByIds(oldChunks.map((chunk) => chunk.id))
      )
      measureIngestPhaseSync(timing, 'bm25Ms', () =>
        this.applySavedDocumentToCache(doc.kb_id, oldChunks, [], updated)
      )
    } else {
      this.applyDocMetadataToCache(updated)
    }
    if (oldVectorized) this.vectorizedKbs.delete(doc.kb_id)
    return updated
  }

  private async applyTranscribeFailure(
    latest: KbDocumentRow,
    kind: TranscribeQueueJob['kind'],
    message: string,
    forced: boolean
  ): Promise<void> {
    const safeMessage = redactAndClip(message, MAX_TRANSCRIBE_ERROR_CHARS)
    const meta = parseMetaJson(latest.meta_json)
    const now = this.now()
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
    const updated = await this.store.updateDocument(latest.id, {
      status: keepCompleted ? 'completed' : 'pending_transcribe',
      error_message: null,
      meta_json: metaJson
    })
    if (updated === undefined) return
    this.multimodalPendingScan = undefined
    const cache = this.indexCache.get(latest.kb_id)
    if (cache !== undefined) this.cachePutDoc(cache, updated)
    else {
      this.bumpKbVersion(latest.kb_id)
      this.scheduleWarmKbIndex(latest.kb_id)
    }
  }

  /** Failure writer usable both inside an active KB lock and from startup/prechecks. */
  private async failTranscribeDirect(
    kbId: string,
    docId: string,
    kind: TranscribeQueueJob['kind'],
    message: string,
    forced: boolean
  ): Promise<void> {
    if (this.disposed) return
    const latest = await this.store.getDocument(docId)
    if (latest === undefined || latest.kb_id !== kbId) return
    if (!forced && latest.status !== 'pending_transcribe' && !isUntranscribedDirectMedia(latest)) return
    await this.applyTranscribeFailure(latest, kind, message, forced)
  }

  private async recordRoleUnavailable(
    doc: KbDocumentRow,
    kind: TranscribeQueueJob['kind']
  ): Promise<void> {
    const error = kind === 'audio' ? '@listen role unavailable' : '@vision role unavailable'
    await this.failTranscribeDirect(doc.kb_id, doc.id, kind, error, false)
  }

  private async autoScheduleTranscribe(
    doc: KbDocumentRow,
    kind: TranscribeQueueJob['kind'],
    force = false
  ): Promise<void> {
    const limit = visionByteLimit(kind)
    if (limit !== undefined && doc.byte_size > limit) {
      await this.failTranscribeDirect(doc.kb_id, doc.id, kind, visionTooLargeMessage(kind, limit), false)
      return
    }
    const unavailable = kind === 'audio' ? this.listenFn === undefined : this.visionFn === undefined
    if (unavailable) {
      await this.recordRoleUnavailable(doc, kind)
      return
    }
    this.scheduleTranscribe(doc.kb_id, doc.id, kind, force)
  }

  private scheduleTranscribe(
    kbId: string,
    docId: string,
    kind: TranscribeQueueJob['kind'],
    force: boolean,
    onSettled?: (outcome: TranscribeSettleOutcome) => void
  ): boolean {
    if (this.disposed) return false
    const job: TranscribeQueueJob = {
      kbId,
      docId,
      kind,
      ...(force ? { force: true } : {}),
      ...(onSettled === undefined ? {} : { onSettled })
    }
    return this.transcribeQueue.schedule(job)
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
    const vision = this.visionFn
    if (vision === undefined) throw new Error('@vision role unavailable')
    if (doc.kind !== 'pdf') throw new InvalidArgumentError('document is not a PDF')
    let bytes = options.bytes
    if (bytes === undefined) {
      if (doc.storage_id === '') throw new Error('PDF 原文件不存在或不可读')
      const loaded = await this.store.readBlob(doc.storage_id)
      if (loaded === undefined) throw new Error('PDF 原文件不存在或不可读')
      bytes = loaded
    }
    if (bytes.byteLength === 0) throw new Error('PDF 原文件为空')
    if (bytes.byteLength > MAX_VISION_PDF_BYTES) {
      throw new Error(visionTooLargeMessage('pdf', MAX_VISION_PDF_BYTES))
    }
    await this.ensureSettingsLoaded()
    throwIfAborted(signal)
    const configuredModel = this.settings.visionModel || '@vision'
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
      this.warn(`pdf vision direct input failed for document ${doc.id}: ${reason}`)
    }
    throwIfAborted(signal)
    reportProgress?.({ current: 0, total: null, message: '正在提取 PDF 内嵌页图…' })
    const extracted = extractPdfEmbeddedImages(bytes)
    const maxPages = Math.max(1, options.maxPages ?? this.settings.pdfVisionMaxPages)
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
    const oldChunks = await this.store.listChunks(doc.id)
    const oldVectorized = isVectorIndexed(doc)
    this.vectorSync.cancelDoc(doc.kb_id, doc.id)
    this.cancelMultimodalForDoc(doc.id)
    const totals = await this.store.totals(doc.kb_id)
    const projected: KbDocumentTotals = {
      docCount: totals.docCount,
      totalChars: Math.max(0, totals.totalChars - Math.max(0, doc.char_count) + chunked.charCount)
    }
    const canVectorSync =
      chunked.chunks.length > 0 && (await this.shouldAutoVectorizeKb(doc.kb_id, projected))
    const meta = parseMetaJson(doc.meta_json)
    const prior = readVisionMeta(meta)
    meta['vision'] = visionMetaOf({
      description: prior?.description ?? '',
      ocrText: prior?.ocrText,
      tags: prior?.tags,
      source: 'vision',
      status: 'done',
      updatedAt: this.now(),
      model: result.model
    })
    meta['vectorIndexed'] = false
    if (canVectorSync) meta['vectorPending'] = true
    else delete meta['vectorPending']
    delete meta['multimodalEmbedPending']
    delete meta['multimodalPendingChunkIds']
    delete meta['directMultimodal']
    delete meta['embedMode']
    let attemptedReplace = false
    let replacedChunks: KbChunkRow[] | undefined
    let committed: { chunkRows: KbChunkRow[]; updated: KbDocumentRow } | undefined
    try {
      if (stopped?.() === true) throw abortError()
      attemptedReplace = true
      replacedChunks = await this.store.replaceChunks(doc.kb_id, doc.id, chunked.chunks, {
        existingRows: oldChunks
      })
      const assetIds = await this.collectAssetIds(doc, replacedChunks)
      await this.attachAssetAnchors(doc, assetIds, replacedChunks)
      if (assetIds.length > 0) meta['assets'] = assetIds
      else delete meta['assets']
      const metaJson = buildMetaJson({}, redacted.counts, meta)
      if (stopped?.() === true) throw abortError()
      const updated = await this.store.updateDocument(doc.id, {
        status: 'completed',
        error_message: null,
        chunk_count: replacedChunks.length,
        char_count: chunked.charCount,
        toc_json: JSON.stringify(chunked.toc),
        meta_json: metaJson
      })
      if (updated === undefined) throw new Error('document disappeared while saving vision content')
      committed = { chunkRows: replacedChunks, updated }
    } catch (error) {
      if (attemptedReplace) {
        try {
          await this.store.replaceChunks(doc.kb_id, doc.id, oldChunks)
          await this.ensureLexicalWarm(doc.kb_id)
        } catch (rollbackError) {
          const message = rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
          this.warn(`failed to roll back chunks for document ${doc.id}: ${message}`)
        }
        this.invalidateKb(doc.kb_id)
      }
      throw error
    }
    if (committed === undefined) return undefined
    const finalCommit = committed
    await this.bestEffortVisionCommitStep(doc, 'index cache update', () => {
      this.applySavedDocumentToCache(doc.kb_id, oldChunks, finalCommit.chunkRows, finalCommit.updated)
    })
    const removeIds = oldVectorized ? oldChunks.map((chunk) => chunk.id) : []
    await this.bestEffortVisionCommitStep(doc, 'vector sync schedule', () => {
      this.scheduleVectorSync(doc.kb_id, doc.id, removeIds, canVectorSync)
      if (oldVectorized && !canVectorSync) this.vectorizedKbs.delete(doc.kb_id)
    })
    await this.bestEffortVisionCommitStep(doc, 'child image queue', () => this.queuePendingChildImages(doc.id))
    await this.bestEffortVisionCommitStep(doc, 'enrichment schedule', () => {
      this.scheduleEnrichment(finalCommit.updated)
    })
    await this.bestEffortVisionCommitStep(doc, 'lexical warm', () => this.ensureLexicalWarm(doc.kb_id))
    await this.bestEffortVisionCommitStep(doc, 'vector backfill', () => this.maybeScheduleAutoVectorBackfill(doc.kb_id))
    return finalCommit.updated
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
      this.warn(`post-vision ${label} failed for document ${doc.id}: ${message}`)
    }
  }

  /** Record a manual reparse failure without touching parsed content, chunks or vectors. */
  private async applyPdfVisionFailure(doc: KbDocumentRow, message: string): Promise<void> {
    if (this.disposed) return
    const safeMessage = redactAndClip(message, MAX_TRANSCRIBE_ERROR_CHARS)
    const meta = parseMetaJson(doc.meta_json)
    const prior = readVisionMeta(meta)
    meta['vision'] = visionMetaOf({
      description: prior?.description ?? '',
      ocrText: prior?.ocrText,
      tags: prior?.tags,
      source: prior?.source ?? 'vision',
      status: 'failed',
      updatedAt: this.now(),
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
          updatedAt: this.now(),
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
    const updated = await this.store.updateDocument(doc.id, { meta_json: metaJson })
    if (updated === undefined) return
    this.multimodalPendingScan = undefined
    const cache = this.indexCache.get(doc.kb_id)
    if (cache !== undefined) this.cachePutDoc(cache, updated)
    else {
      this.bumpKbVersion(doc.kb_id)
      this.scheduleWarmKbIndex(doc.kb_id)
    }
  }

  /** Persist a failure only while the document still matches the job's blob/status snapshot. */
  private async persistPdfVisionFailure(
    snapshot: KbDocumentRow,
    message: string,
    cancelled: () => boolean
  ): Promise<void> {
    try {
      await this.enqueue(`kb:${snapshot.kb_id}`, async () => {
        if (this.disposed || cancelled()) return
        const latest = await this.store.getDocument(snapshot.id)
        if (latest === undefined || !sameVisionDocIdentity(snapshot, latest)) return
        await this.applyPdfVisionFailure(latest, message)
      })
    } catch (writeError) {
      const text = writeError instanceof Error ? writeError.message : String(writeError)
      this.warn(`failed to record vision failure for document ${snapshot.id}: ${text}`)
    }
  }

  /** Timeout path: token is already settled, so only identity/disposed/cancellation guards apply. */
  private async persistPdfTranscribeTimeout(snapshot: KbDocumentRow): Promise<void> {
    try {
      await this.enqueue(`kb:${snapshot.kb_id}`, async () => {
        if (this.disposed) return
        const latest = await this.store.getDocument(snapshot.id)
        if (latest === undefined || !sameVisionDocIdentity(snapshot, latest)) return
        await this.applyPdfVisionFailure(latest, PDF_VISION_TIMEOUT_MESSAGE)
      })
    } catch (writeError) {
      const text = writeError instanceof Error ? writeError.message : String(writeError)
      this.warn(`failed to record vision timeout for document ${snapshot.id}: ${text}`)
    }
  }

  async startPdfVisionReparseJob(docId: string): Promise<KbJobStarted> {
    const trimmed = typeof docId === 'string' ? docId.trim() : ''
    if (trimmed === '') throw new InvalidArgumentError('docId is required')
    const doc = await this.store.getDocument(trimmed)
    if (doc === undefined) throw new InvalidArgumentError('document not found')
    if (doc.kind !== 'pdf') throw new InvalidArgumentError('document is not a PDF')
    if (doc.storage_id === '') throw new InvalidArgumentError('document has no stored file')
    const label = doc.title.trim() || doc.file_name.trim() || doc.id
    const view = this.jobs.create({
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
    if (this.disposed || ctx.isCancelled() || ctx.signal.aborted) throw abortError()
    const doc = await this.store.getDocument(docId)
    if (doc === undefined) throw new Error('文档不存在或已被删除')
    if (doc.kind !== 'pdf' || doc.storage_id === '') throw new Error('仅支持带原文件的 PDF 文档')
    const isCancelled = (): boolean => this.disposed || ctx.isCancelled() || ctx.signal.aborted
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
      await this.enqueue(`kb:${doc.kb_id}`, async () => {
        if (isCancelled()) return
        const latest = await this.store.getDocument(doc.id)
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
    const stopped = (): boolean => this.disposed || !execution.isCurrent()
    let result: PdfVisionRunOutcome | undefined
    try {
      result = await this.runPdfVision(doc, execution.signal, { bytes })
    } catch (error) {
      if (stopped()) return
      const message = friendlyVisionFailure(error)
      this.warn(`transcribe pdf failed for document ${job.docId}: ${message}`)
      await this.persistPdfVisionFailure(doc, message, stopped)
      return
    }
    if (result === undefined || stopped()) return
    const visionResult = result
    try {
      await this.enqueue(`kb:${job.kbId}`, async () => {
        if (stopped()) return
        const latest = await this.store.getDocument(job.docId)
        if (latest === undefined || !sameVisionDocIdentity(doc, latest)) return
        if (!forced && latest.status !== 'pending_transcribe' && !isUntranscribedDirectMedia(latest)) return
        await this.applyPdfVisionSuccess(latest, visionResult, stopped)
      })
    } catch (error) {
      if (stopped()) return
      const message = friendlyVisionFailure(error)
      this.warn(`transcribe pdf commit failed for document ${job.docId}: ${message}`)
      await this.persistPdfVisionFailure(doc, message, stopped)
    }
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
        const built = this.buildMediaChunks(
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
    await this.scheduleParentAnchorVectorRefresh(kbId, updated)
    return updated
  }

  /** Re-embed the parent anchor chunk when vectors exist and are not already pending a full sync. */
  private async scheduleParentAnchorVectorRefresh(kbId: string, child: KbDocumentRow): Promise<void> {
    if (this.vector === undefined || !this.canEmbedTextForKb(kbId)) return
    if (!isInlineImageAsset(child) || child.parent_doc_id === null || child.anchor_chunk_index < 0) return
    const parent = await this.store.getDocument(child.parent_doc_id)
    if (parent === undefined || parent.kb_id !== kbId) return
    const meta = parseMetaJson(parent.meta_json)
    if (meta['vectorPending'] === true) {
      this.scheduleVectorSync(kbId, parent.id, [], true)
      return
    }
    if (meta['vectorIndexed'] !== true) return
    const chunks = await this.store.listChunks(parent.id)
    const chunkIds = chunks
      .filter((chunk) => chunk.chunk_index === child.anchor_chunk_index)
      .map((chunk) => chunk.id)
    if (chunkIds.length === 0) return
    this.vectorSync.schedule({
      kbId,
      docId: parent.id,
      removeChunkIds: [],
      vectorize: true,
      chunkIds
    })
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
  private autoTranscriptionEnabled(kind: 'image' | 'audio' | 'pdf'): boolean {
    if (this.settings.vectorEngineMode === 'eg2') {
      return this.settings.eg2IngestStrategy === 'transcribe_both'
    }
    if (kind === 'image') return this.settings.visionAutoOnUpload
    if (kind === 'audio') return this.settings.audioListenEnabled
    return this.settings.pdfVisionEnabled
  }

  private async queuePendingImageIfNeeded(row: KbDocumentRow, force = false): Promise<void> {
    if (this.disposed || !this.autoTranscriptionEnabled('image')) return
    if (row.kind !== 'image' || row.status !== 'pending_transcribe' || row.storage_id === '') return
    const vision = readVisionMetaOf(row)
    if (vision !== undefined && (vision.status === 'failed' || hasVisionContent(vision))) return
    await this.autoScheduleTranscribe(row, 'image', force)
  }

  private async queuePendingChildImages(parentDocId: string): Promise<void> {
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

  private async prepareIngestImages(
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
  private async persistPreparedImages(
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
            if (updated !== undefined) this.applyDocMetadataToCache(updated)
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
              const built = this.buildMediaChunks(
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
            this.applyDocMetadataToCache(updated)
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
      const built = this.buildMediaChunks(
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

  private async queuePendingAudioIfNeeded(row: KbDocumentRow, force = false): Promise<void> {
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
                const built = this.buildMediaChunks(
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
                this.applyDocMetadataToCache(updated)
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
          char_count: looksPlainText ? countUtf8Chars(input.bytes) : duplicate.char_count,
          meta_json: JSON.stringify(nextMeta),
          ...(input.docDate === undefined ? {} : { doc_date: docDate }),
          ...(input.effectiveFrom === undefined ? {} : { effective_from: effectiveFrom }),
          ...(input.effectiveUntil === undefined ? {} : { effective_until: effectiveUntil })
        }
        const updated = await timeDb(() => this.store.updateDocument(duplicate.id, patch))
        if (updated === undefined) throw new InvalidArgumentError('duplicate document disappeared during update')
        if (duplicate.storage_id !== '' && duplicate.storage_id !== written.storageId) {
          await timeDb(() => this.store.removeBlobIfUnreferenced(duplicate.storage_id))
        }
        if (resolved.kind !== 'image') {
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
          const built = this.buildMediaChunks(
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

  // ---- vector auto-eligibility / background backfill -----------------------

  private async shouldAutoVectorizeKb(
    kbId: string,
    totals?: KbDocumentTotals,
    alreadyVectorized?: boolean
  ): Promise<boolean> {
    if (!this.settings.vectorAutoEnabled) return false
    if (this.vector === undefined || !this.canEmbedTextForKb(kbId)) return false
    const counts = totals ?? await this.store.totals(kbId)
    if (counts.docCount <= 0 && counts.totalChars <= 0) return false
    if (alreadyVectorized === true || this.vectorizedKbs.has(kbId)) return true
    if (settingsThresholdsMet(counts.docCount, counts.totalChars, this.settings)) return true
    const docs = await this.store.listDocuments(kbId)
    const indexed = docs.some((doc) => !isInlineImageAsset(doc) && isVectorIndexed(doc))
    if (indexed) this.vectorizedKbs.add(kbId)
    return indexed
  }

  private kbCacheHasVectors(cache: KbIndexCache): boolean {
    for (const doc of cache.docs.values()) {
      if (isVectorIndexed(doc)) return true
    }
    return false
  }

  private handleVectorDocUpdated(doc: KbDocumentRow): void {
    const meta = parseMetaJson(doc.meta_json)
    if (meta['vectorPending'] === true) return
    if (meta['vectorIndexed'] === true) this.vectorizedKbs.add(doc.kb_id)
    this.notifyDocSettled(doc.id)
  }

  private notifyDocSettled(docId: string): void {
    const waiters = this.docSettleWaiters.get(docId)
    if (waiters === undefined) return
    this.docSettleWaiters.delete(docId)
    for (const handler of [...waiters]) handler()
  }

  private cancelBackfill(kbId: string): void {
    this.backfillGenerations.set(kbId, (this.backfillGenerations.get(kbId) ?? 0) + 1)
    this.backfillTokens.delete(kbId)
    this.backfillTasks.delete(kbId)
    for (const abort of [...this.backfillWaiters]) abort()
    this.notifyBackfillCapacity()
  }

  private cancelAllBackfills(): void {
    for (const kbId of [...this.backfillTokens.keys()]) this.cancelBackfill(kbId)
    for (const kbId of this.effectiveKbs().map((kb) => kb.id)) {
      this.backfillGenerations.set(kbId, (this.backfillGenerations.get(kbId) ?? 0) + 1)
    }
    for (const abort of [...this.backfillWaiters]) abort()
    this.notifyBackfillCapacity()
  }

  /**
   * Resolve once every listed document settled (or on timeout/cancel).
   * Returns the ids observed as settled so callers can drop them from tracking.
   */
  private waitForVectorBatch(ids: readonly string[]): Promise<readonly string[]> {
    if (ids.length === 0 || this.disposed) return Promise.resolve([])
    const { promise, resolve } = Promise.withResolvers<readonly string[]>()
    const unique = [...new Set(ids)]
    const remaining = new Set(unique)
    const settled = new Set<string>()
    const handlers = new Map<string, () => void>()
    let timer: NodeJS.Timeout | undefined
    let finished = false
    const finish = (): void => {
      if (finished) return
      finished = true
      if (timer !== undefined) {
        clearTimeout(timer)
        this.backfillTimers.delete(timer)
      }
      for (const [id, handler] of handlers) {
        const waiters = this.docSettleWaiters.get(id)
        if (waiters === undefined) continue
        waiters.delete(handler)
        if (waiters.size === 0) this.docSettleWaiters.delete(id)
      }
      this.backfillWaiters.delete(abort)
      resolve([...settled])
    }
    const abort = (): void => finish()
    const markSettled = (id: string): void => {
      if (!remaining.delete(id)) return
      settled.add(id)
      const handler = handlers.get(id)
      handlers.delete(id)
      if (handler !== undefined) {
        const waiters = this.docSettleWaiters.get(id)
        if (waiters !== undefined) {
          waiters.delete(handler)
          if (waiters.size === 0) this.docSettleWaiters.delete(id)
        }
      }
      if (remaining.size === 0) finish()
    }
    for (const id of unique) {
      const handler = (): void => {
        markSettled(id)
      }
      handlers.set(id, handler)
      let waiters = this.docSettleWaiters.get(id)
      if (waiters === undefined) {
        waiters = new Set()
        this.docSettleWaiters.set(id, waiters)
      }
      waiters.add(handler)
    }
    timer = setTimeout(() => finish(), BACKFILL_BATCH_TIMEOUT_MS)
    timer.unref()
    this.backfillTimers.add(timer)
    this.backfillWaiters.add(abort)
    // Reconcile docs that settled before this waiter registered (fast local embeds).
    const reconcile = async (): Promise<void> => {
      for (const id of unique) {
        if (finished) return
        if (!remaining.has(id)) continue
        let doc: KbDocumentRow | undefined
        try {
          doc = await this.store.getDocument(id)
        } catch {
          continue
        }
        if (finished) return
        if (doc === undefined || metaObject(doc.meta_json)['vectorPending'] !== true) markSettled(id)
      }
    }
    reconcile().catch(() => undefined)
    return promise
  }

  private async markVectorPending(doc: KbDocumentRow): Promise<KbDocumentRow | undefined> {
    try {
      return await this.enqueue(`kb:${doc.kb_id}`, async () => {
        if (this.disposed) return undefined
        const latest = await this.store.getDocument(doc.id)
        const base = latest ?? doc
        if (base.kb_id !== doc.kb_id || isInlineImageAsset(base)) return undefined
        const currentMeta = parseMetaJson(base.meta_json)
        if (currentMeta['vectorIndexed'] === true || currentMeta['vectorPending'] === true) return undefined
        const meta: Record<string, unknown> = { ...currentMeta, vectorIndexed: false, vectorPending: true }
        return await this.writeVectorMetaJson(base, JSON.stringify(meta))
      })
    } catch (error) {
      if (!this.disposed) {
        const message = error instanceof Error ? error.message : String(error)
        this.warn(`failed to mark document ${doc.id} for vector sync: ${message}`)
      }
      return undefined
    }
  }

  private notifyBackfillCapacity(): void {
    for (const waiter of [...this.backfillCapacityWaiters]) waiter()
  }

  /** Synchronously claim one backfill queue slot; never yields between check and increment. */
  private tryReserveBackfillSlot(): boolean {
    if (this.disposed) return false
    if (this.vectorSync.pendingCount + this.backfillReservations >= BACKFILL_PENDING_LIMIT) return false
    this.backfillReservations += 1
    return true
  }

  private releaseBackfillReservation(): void {
    if (this.backfillReservations > 0) this.backfillReservations -= 1
    this.notifyBackfillCapacity()
  }

  private waitForBackfillWakeup(): { promise: Promise<void>; cancel: () => void } {
    const { promise, resolve } = Promise.withResolvers<void>()
    let done = false
    const waiter = (): void => {
      if (done) return
      done = true
      this.backfillCapacityWaiters.delete(waiter)
      resolve()
    }
    this.backfillCapacityWaiters.add(waiter)
    return {
      promise,
      cancel: () => {
        done = true
        this.backfillCapacityWaiters.delete(waiter)
        resolve()
      }
    }
  }

  /**
   * Wait until a backfill slot is atomically reserved (or the run is cancelled).
   * Drains posted batches in chunks and races reservation release / cancel wakeups.
   */
  private async waitForBackfillCapacity(
    posted: Set<string>,
    isCurrent: () => boolean
  ): Promise<boolean> {
    for (;;) {
      if (!isCurrent()) return false
      const wakeup = this.waitForBackfillWakeup()
      try {
        if (this.tryReserveBackfillSlot()) return true
        const waits: Promise<unknown>[] = [wakeup.promise]
        const pendingAbort = new AbortController()
        try {
          const need = BACKFILL_PENDING_LIMIT - this.backfillReservations
          if (need > 0) {
            waits.push(this.vectorSync.waitForPendingBelow(need, pendingAbort.signal))
          }
          if (posted.size > 0) {
            const chunk = [...posted].slice(0, BACKFILL_BATCH_SIZE)
            waits.push(this.waitForVectorBatch(chunk).then(() => {
              for (const id of chunk) posted.delete(id)
            }))
          }
          await Promise.race(waits)
        } finally {
          pendingAbort.abort()
        }
      } finally {
        wakeup.cancel()
      }
    }
  }

  /** Bounded background scheduler that vectorizes completed docs missing vectors. */
  private scheduleAutoVectorBackfill(kbId: string): void {
    if (this.disposed || !this.settings.vectorAutoEnabled) return
    if (this.vector === undefined || !this.canEmbedTextForKb(kbId)) return
    if (this.backfillTokens.has(kbId)) return
    const generation = this.backfillGenerations.get(kbId) ?? 0
    this.backfillTokens.set(kbId, generation)
    const isCurrent = (): boolean =>
      !this.disposed &&
      this.settings.vectorAutoEnabled &&
      (this.backfillGenerations.get(kbId) ?? 0) === generation &&
      this.backfillTokens.get(kbId) === generation
    const run = async (): Promise<void> => {
      const attempted = new Set<string>()
      const posted = new Set<string>()
      for (;;) {
        if (!isCurrent()) return
        const docs = await this.store.listDocuments(kbId)
        if (!isCurrent()) return
        const batch = docs
          .filter((doc) => {
            if (isInlineImageAsset(doc) || doc.status !== 'completed' || doc.chunk_count <= 0) return false
            if (isVectorIndexed(doc) || attempted.has(doc.id)) return false
            return metaObject(doc.meta_json)['vectorPending'] !== true
          })
          .slice(0, BACKFILL_BATCH_SIZE)
        if (batch.length === 0) return
        const scheduled: string[] = []
        for (const doc of batch) {
          if (!isCurrent()) return
          if (!(await this.waitForBackfillCapacity(posted, isCurrent))) return
          let reserved = true
          try {
            const marked = await this.markVectorPending(doc)
            if (marked === undefined) {
              attempted.add(doc.id)
              continue
            }
            attempted.add(doc.id)
            for (;;) {
              if (!isCurrent()) return
              if (this.scheduleVectorSync(kbId, doc.id, [], true)) {
                this.releaseBackfillReservation()
                reserved = false
                break
              }
              // A concurrent producer filled the queue; release and wait for a fresh slot.
              this.releaseBackfillReservation()
              reserved = false
              if (!(await this.waitForBackfillCapacity(posted, isCurrent))) return
              reserved = true
            }
          } finally {
            if (reserved) this.releaseBackfillReservation()
          }
          posted.add(doc.id)
          scheduled.push(doc.id)
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
        if (scheduled.length === 0) continue
        await this.waitForVectorBatch(scheduled)
        for (const id of scheduled) posted.delete(id)
      }
    }
    const holder: { task: Promise<void> | undefined } = { task: undefined }
    const task = run().then(
      () => undefined,
      (error: unknown) => {
        if (this.disposed) return
        const message = error instanceof Error ? error.message : String(error)
        this.warn(`auto vector backfill failed for ${kbId}: ${message}`)
      }
    ).finally(() => {
      if (this.backfillTokens.get(kbId) === generation) this.backfillTokens.delete(kbId)
      if (this.backfillTasks.get(kbId) === holder.task) this.backfillTasks.delete(kbId)
    })
    holder.task = task
    this.backfillTasks.set(kbId, task)
  }

  private async maybeScheduleAutoVectorBackfill(kbId: string): Promise<void> {
    if (this.disposed || !this.settings.vectorAutoEnabled) return
    if (this.vector === undefined || !this.canEmbedTextForKb(kbId)) return
    const totals = await this.store.totals(kbId)
    if (totals.docCount <= 0 && totals.totalChars <= 0) return
    if (!settingsThresholdsMet(totals.docCount, totals.totalChars, this.settings)) return
    this.scheduleAutoVectorBackfill(kbId)
  }

  /** Non-blocking backfill sweep used after settings lower thresholds or enable auto vectors. */
  private scheduleSettingsBackfill(): void {
    if (this.disposed || !this.settings.vectorAutoEnabled) return
    if (this.vector === undefined) return
    const kbIds = this.effectiveKbs().map((kb) => kb.id)
    const run = async (): Promise<void> => {
      for (const kbId of kbIds) {
        if (this.disposed || !this.settings.vectorAutoEnabled) return
        await this.maybeScheduleAutoVectorBackfill(kbId)
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
    }
    run().then(
      () => undefined,
      (error: unknown) => {
        if (this.disposed) return
        const message = error instanceof Error ? error.message : String(error)
        this.warn(`settings vector backfill failed: ${message}`)
      }
    )
  }

  private scheduleVectorSync(
    kbId: string,
    docId: string,
    removeChunkIds: readonly string[],
    vectorize: boolean,
    chunkIds?: readonly string[]
  ): boolean {
    if (this.vector === undefined) return false
    if (!vectorize && removeChunkIds.length === 0) return true
    return this.vectorSync.schedule({
      kbId,
      docId,
      removeChunkIds,
      vectorize,
      ...(chunkIds === undefined ? {} : { chunkIds })
    })
  }

  private async removeVectorsSafely(kbId: string, chunkIds: readonly string[]): Promise<void> {
    if (this.vector === undefined || chunkIds.length === 0) return
    try {
      await this.vector.remove(
        vectorNamespace(kbId),
        chunkIds.map((chunkId) => vectorItemId(kbId, chunkId))
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.warn(`vector removal failed for ${kbId}; continuing with rows deletion: ${message}`)
    }
  }

  private async clearDocumentDerived(
    doc: KbDocumentRow,
    options: { skipVectorRemove?: boolean; referenceText?: string } = {}
  ): Promise<readonly string[]> {
    this.cancelMultimodalForDoc(doc.id)
    this.multimodalPendingScan = undefined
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

  private async listObsidianAssetRows(kbId: string): Promise<KbDocumentRow[]> {
    const images = await this.store.listDocuments(kbId, { kind: 'image' })
    const audio = await this.store.listDocuments(kbId, { kind: 'audio' })
    return [...images, ...audio]
  }

  private async materializeInlineImages(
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

  /** EG2 mode embeds every KB through the router; framework mode uses the host @embed hook. */
  private canEmbedTextForKb(_kbId: string): boolean {
    if (this.settings.vectorEngineMode === 'eg2') return true
    return this.embedFn !== undefined
  }

  private directMultimodalActive(_kbId: string): boolean {
    return this.settings.vectorEngineMode === 'eg2'
  }

  private async embedTexts(
    texts: readonly string[],
    kbId?: string,
    options: { role?: 'document' | 'query' | undefined; title?: string | undefined } = {}
  ): Promise<number[][]> {
    if (this.settings.vectorEngineMode === 'eg2') {
      if (texts.length === 0) return []
      const role = options.role ?? 'document'
      const raw: unknown = role === 'query'
        ? texts.length === 1 && texts[0] !== undefined
          ? [await this.eg2Router.embedQuery(texts[0])]
          : await this.eg2Router.embed(texts.map((text) => ({ role: 'query' as const, text })))
        : await this.eg2Router.embedDocuments(
            texts.map((text) => ({
              text,
              ...(options.title === undefined ? {} : { title: options.title })
            }))
          )
      return validateEmbeddingVectors(raw, texts.length)
    }
    if (this.embedFn === undefined) throw new Error('embed model unavailable')
    const model = kbId === undefined ? this.defaultKbEmbeddingModel() : this.effectiveEmbeddingModel(kbId)
    const raw: unknown = await this.embedFn(texts, model === '' ? undefined : model)
    return validateEmbeddingVectors(raw, texts.length)
  }

  // ---- direct multimodal indexing / pending recovery ----------------------

  private multimodalGenerationOf(docId: string): number {
    return this.multimodalGenerations.get(docId) ?? 0
  }

  private bumpMultimodalGeneration(docId: string): number {
    const next = this.multimodalGenerationOf(docId) + 1
    this.multimodalGenerations.set(docId, next)
    return next
  }

  private releaseMultimodalGeneration(docId: string, generation: number): void {
    // A cancellation may have bumped the generation while this job was running; once the
    // single serial worker for this document ends there is no live token left to check.
    if (this.multimodalGenerationOf(docId) === generation || !this.multimodalQueuedDocs.has(docId)) {
      this.multimodalGenerations.delete(docId)
    }
  }

  private cancelMultimodalForDoc(docId: string): void {
    const active = this.multimodalActiveDocs.has(docId) || this.multimodalRecoveringDocs.has(docId)
    const hasWork =
      active ||
      this.multimodalQueuedDocs.has(docId) ||
      this.multimodalRerunDocs.has(docId)
    if (hasWork) this.bumpMultimodalGeneration(docId)
    this.multimodalRerunDocs.delete(docId)
    this.multimodalQueuedDocs.delete(docId)
    for (let index = this.multimodalQueue.length - 1; index >= 0; index -= 1) {
      const job = this.multimodalQueue[index]
      if (job !== undefined && job.kind === 'inline' && job.docId === docId) {
        this.multimodalQueue.splice(index, 1)
      }
    }
    if (!active) {
      this.multimodalDocKb.delete(docId)
      this.multimodalGenerations.delete(docId)
    }
  }

  private cancelMultimodalForKb(kbId: string): void {
    for (const [docId, ownerKb] of [...this.multimodalDocKb]) {
      if (ownerKb !== kbId) continue
      this.cancelMultimodalForDoc(docId)
    }
    for (let index = this.multimodalQueue.length - 1; index >= 0; index -= 1) {
      const job = this.multimodalQueue[index]
      if (job !== undefined && job.kind === 'inline' && job.kbId === kbId) {
        this.multimodalQueue.splice(index, 1)
        this.cancelMultimodalForDoc(job.docId)
      }
    }
  }

  /** Observable bounded-queue state for diagnostics and tests. */
  getMultimodalQueueState(): {
    queued: number
    running: boolean
    active: number
    recovering: boolean
    recoverQueued: boolean
    generations: number
    recoveringDocs: number
  } {
    return {
      queued: this.multimodalQueue.length,
      running: this.multimodalActiveSlotCount() > 0,
      active: this.multimodalActiveSlotCount(),
      recovering: this.multimodalRecoverActive,
      recoverQueued: this.multimodalRecoverQueued,
      generations: this.multimodalGenerations.size,
      recoveringDocs: this.multimodalRecoveringDocs.size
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
      return { ok: true, vector: await this.eg2Router.embedMultimodal(input) }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, offline: isNodeBOfflineError(error), message }
    }
  }

  /** Embed a standalone direct image/audio document's anchor chunks from its stored blob. */
  private async buildStandaloneDirectItems(
    doc: KbDocumentRow,
    chunks: readonly KbChunkRow[]
  ): Promise<
    | { ok: true; items: VectorItem[] }
    | { ok: false; offline: boolean; message: string }
  > {
    if (chunks.length === 0) return { ok: false, offline: false, message: 'document has no anchor chunks' }
    const bytes = await this.store.readBlob(doc.storage_id)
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

  private async writeDocMetaNow(
    kbId: string,
    docId: string,
    mutate: (meta: Record<string, unknown>, doc: KbDocumentRow) => boolean
  ): Promise<KbDocumentRow | undefined> {
    if (this.disposed) return undefined
    const latest = await this.store.getDocument(docId)
    if (latest === undefined || latest.kb_id !== kbId) return undefined
    const meta = parseMetaJson(latest.meta_json)
    if (!mutate(meta, latest)) return undefined
    const result = await this.store.updateDocument(docId, { meta_json: buildMetaJson({}, [], meta) })
    if (result === undefined) return undefined
    this.applyDocMetadataToCache(result)
    return result
  }

  private async commitDocMeta(
    kbId: string,
    docId: string,
    mutate: (meta: Record<string, unknown>, doc: KbDocumentRow) => boolean
  ): Promise<KbDocumentRow | undefined> {
    let updated: KbDocumentRow | undefined
    await this.enqueue(`kb:${kbId}`, async () => {
      updated = await this.writeDocMetaNow(kbId, docId, mutate)
    })
    return updated
  }

  private directImageVisionMeta(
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

  private markDirectMediaMeta(meta: Record<string, unknown>): void {
    meta['embedMode'] = 'native_multimodal'
    meta['directMultimodal'] = true
    meta['vectorIndexed'] = false
    delete meta['vectorPending']
    delete meta['multimodalEmbedPending']
    delete meta['multimodalPendingChunkIds']
  }

  /** Create anchor chunks for a direct standalone doc and embed/upsert or mark pending. */
  private async ingestDirectStandaloneMedia(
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
      const bytes = await this.store.readBlob(row.storage_id)
      const info = bytes === undefined ? undefined : parseWavInfo(bytes)
      const plans = info === undefined ? undefined : planWavSlices(info)
      if (plans === undefined) {
        this.warn(`direct audio ingest skipped slicing for document ${row.id}: unsupported WAV layout`)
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
    const existingChunks = options.previousChunks ?? (await this.store.listChunks(row.id))
    const oldVectorized = options.previousVectorized ?? isVectorIndexed(row)
    this.vectorSync.cancelDoc(row.kb_id, row.id)
    this.cancelMultimodalForDoc(row.id)
    if (oldVectorized && existingChunks.length > 0) {
      await this.removeVectorsSafely(row.kb_id, existingChunks.map((chunk) => chunk.id))
    }
    const chunks = await this.store.replaceChunks(row.kb_id, row.id, drafts, { existingRows: existingChunks })
    const toc: KbTocEntry[] = chunks.map((chunk) => ({
      title: chunk.section_title,
      level: 1,
      heading_path: chunk.heading_path,
      start_chunk_index: chunk.chunk_index,
      end_chunk_index: chunk.chunk_index,
      char_count: 0
    }))
    const indexed = await this.store.updateDocument(row.id, {
      chunk_count: chunks.length,
      char_count: 0,
      toc_json: JSON.stringify(toc)
    })
    if (indexed === undefined) {
      this.applyDeletionToCache(
        row.kb_id,
        [row],
        existingChunks.map((chunk) => chunk.id)
      )
      return
    }
    this.applySavedDocumentToCache(row.kb_id, existingChunks, chunks, indexed)
    if (this.vector === undefined) {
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
        this.warn(`direct ${kind} embedding deferred for document ${row.id}: ${outcome.message}`)
        await this.writeDocMetaNow(row.kb_id, row.id, (meta) => {
          meta['vectorIndexed'] = false
          meta['multimodalEmbedPending'] = true
          delete meta['vectorPending']
          return true
        })
        this.maybeScheduleMultimodalRecoveryNow()
      } else {
        this.warn(`direct ${kind} embedding failed for document ${row.id}: ${outcome.message}`)
      }
      return
    }
    try {
      await this.vector.upsert(vectorNamespace(row.kb_id), outcome.items)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.warn(`direct ${kind} vector upsert failed for document ${row.id}: ${message}`)
      return
    }
    const committed = await this.writeDocMetaNow(row.kb_id, row.id, (meta) => {
      meta['vectorIndexed'] = true
      delete meta['vectorPending']
      delete meta['multimodalEmbedPending']
      delete meta['multimodalPendingChunkIds']
      return true
    })
    if (committed !== undefined) this.vectorizedKbs.add(row.kb_id)
  }

  private maybeScheduleMultimodalRecoveryNow(): void {
    if (this.eg2Router.getStatus().nodeB.online === true) this.schedulePendingMultimodalRecovery()
  }

  /** Queue a direct-combined pass for a text parent document with inline images. */
  private scheduleInlineDirect(kbId: string, docId: string): void {
    if (this.disposed) return
    if (!this.directMultimodalActive(kbId) || this.vector === undefined) return
    if (this.multimodalQueuedDocs.has(docId) || this.multimodalActiveDocs.has(docId)) {
      this.multimodalRerunDocs.add(docId)
      return
    }
    const activeSlots = this.multimodalQueue.length + this.multimodalActiveSlotCount()
    if (activeSlots >= MAX_MULTIMODAL_QUEUE) {
      this.warn(`multimodal recovery queue full (${MAX_MULTIMODAL_QUEUE}); deferring document ${docId}`)
      this.persistInlinePendingForOverflow(kbId, docId)
      return
    }
    this.multimodalDocKb.set(docId, kbId)
    this.multimodalQueuedDocs.add(docId)
    this.multimodalQueue.push({ kind: 'inline', kbId, docId })
    this.pumpMultimodal()
  }

  /** Persist pending chunk metadata when the inline queue cannot accept the document. */
  private persistInlinePendingForOverflow(kbId: string, docId: string): void {
    const run = this.enqueue(`kb:${kbId}`, async () => {
      if (this.disposed) return
      const doc = await this.store.getDocument(docId)
      if (doc === undefined || doc.kb_id !== kbId) return
      const chunks = await this.store.listChunks(docId)
      const children = await this.store.listChildAssets(docId)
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
      if (!this.disposed) this.schedulePendingMultimodalRecovery()
    }).catch((error: unknown) => {
      if (this.disposed) return
      const message = error instanceof Error ? error.message : String(error)
      this.warn(`failed to persist overflowed multimodal pending state for ${docId}: ${message}`)
    })
    this.multimodalOverflowTasks.add(run)
    run.then(
      () => this.multimodalOverflowTasks.delete(run),
      () => this.multimodalOverflowTasks.delete(run)
    )
  }

  private async docHasDirectInlineChildren(docId: string): Promise<boolean> {
    const children = await this.store.listChildAssets(docId)
    return children.some((child) => inlineChildNeedsDirect(child))
  }

  private async clearParentDirectPendingIfSatisfied(kbId: string, child: KbDocumentRow): Promise<void> {
    if (!isInlineImageAsset(child) || child.parent_doc_id === null) return
    const parent = await this.store.getDocument(child.parent_doc_id)
    if (parent === undefined || parent.kb_id !== kbId) return
    const meta = parseMetaJson(parent.meta_json)
    const rawPending = meta['multimodalPendingChunkIds']
    if (!Array.isArray(rawPending) || rawPending.length === 0) return
    const chunks = await this.store.listChunks(parent.id)
    const chunk = chunks.find((item) => item.chunk_index === child.anchor_chunk_index)
    if (chunk === undefined) return
    const pending = rawPending.filter((id): id is string => typeof id === 'string')
    if (!pending.includes(chunk.id)) return
    const siblings = await this.store.listChildAssets(parent.id)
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
    const updated = await this.store.updateDocument(parent.id, { meta_json: buildMetaJson({}, [], meta) })
    if (updated !== undefined) this.applyDocMetadataToCache(updated)
  }

  private async markParentInlinePending(
    kbId: string,
    docId: string,
    generation: number,
    chunkIds: readonly string[]
  ): Promise<void> {
    await this.commitDocMeta(kbId, docId, (meta) => {
      if (this.multimodalGenerationOf(docId) !== generation) return false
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

  private async executeInlineDirectJob(kbId: string, docId: string): Promise<void> {
    if (this.disposed || this.vector === undefined) return
    if (!this.directMultimodalActive(kbId)) return
    const generation = this.multimodalGenerationOf(docId)
    try {
      let parent = await this.store.getDocument(docId)
      if (parent === undefined || parent.kb_id !== kbId) return
      const prefetchedChildren = await this.store.listChildAssets(docId)
      if (!prefetchedChildren.some((child) => inlineChildNeedsDirect(child))) return
      if (parseMetaJson(parent.meta_json)['vectorPending'] === true) {
        await this.waitForVectorBatch([docId])
      }
      if (this.disposed || this.multimodalGenerationOf(docId) !== generation) return
      parent = await this.store.getDocument(docId)
      if (parent === undefined || parent.kb_id !== kbId) return
      const chunks = await this.store.listChunks(docId)
      const children = await this.store.listChildAssets(docId)
      const targets = this.inlineChildrenByChunk(chunks, children)
      if (targets.size === 0) return
      const strippedByChunkId = commentStrippedForDoc(parent, chunks)
      const basePayload = buildVectorPayload(parent)
      const items: VectorItem[] = []
      const chunkIds: string[] = []
      let offline = false
      let fatal = false
      for (const { chunk, child } of targets.values()) {
        if (this.disposed || this.multimodalGenerationOf(docId) !== generation) return
        const bytes = await this.store.readBlob(child.storage_id)
        if (bytes === undefined || bytes.byteLength === 0) {
          this.warn(`inline image blob missing for asset ${child.id}`)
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
          this.warn(`inline combined embedding failed for chunk ${chunk.id}: ${outcome.message}`)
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
        this.maybeScheduleMultimodalRecoveryNow()
        return
      }
      if (fatal || items.length === 0) return
      await this.vector.upsert(vectorNamespace(kbId), items)
      if (this.disposed || this.multimodalGenerationOf(docId) !== generation) {
        await this.removeVectorsSafely(kbId, chunkIds)
        return
      }
      const committed = await this.commitDocMeta(kbId, docId, (meta) => {
        if (this.multimodalGenerationOf(docId) !== generation) return false
        delete meta['multimodalPendingChunkIds']
        delete meta['multimodalEmbedPending']
        return true
      })
      if (committed !== undefined) this.vectorizedKbs.add(kbId)
    } finally {
      this.releaseMultimodalGeneration(docId, generation)
    }
  }

  /** Direct multimodal queue concurrency: 2 only while the GPU-capable Node B is online. */
  private multimodalDirectConcurrency(): number {
    if (this.settings.vectorEngineMode !== 'eg2') return 1
    return this.eg2Router.getStatus().nodeB.online === true ? 2 : 1
  }

  private pumpMultimodal(): void {
    if (this.disposed || this.multimodalRunning !== undefined) return
    if (this.multimodalRecoverActive || this.multimodalRecoverRunning !== undefined) return
    const limit = this.multimodalDirectConcurrency()
    while (this.multimodalActiveDocs.size < limit) {
      const job = this.multimodalQueue.shift()
      if (job === undefined) break
      if (this.multimodalActiveDocs.has(job.docId)) continue
      this.multimodalQueuedDocs.delete(job.docId)
      const task = this.executeInlineDirectJob(job.kbId, job.docId)
        .catch((error: unknown) => {
          if (this.disposed) return
          const message = error instanceof Error ? error.message : String(error)
          this.warn(`inline multimodal embedding failed for document ${job.docId}: ${message}`)
        })
        .finally(() => {
          this.multimodalActiveDocs.delete(job.docId)
          if (this.multimodalRerunDocs.delete(job.docId) && !this.disposed) {
            this.scheduleInlineDirect(job.kbId, job.docId)
          } else {
            this.multimodalDocKb.delete(job.docId)
          }
          if (!this.disposed) this.pumpMultimodal()
        })
      this.multimodalActiveDocs.set(job.docId, task)
    }
    if (this.multimodalActiveDocs.size > 0) return
    if (this.multimodalRecoverQueued) {
      this.multimodalRecoverQueued = false
      this.multimodalRecoverActive = true
      const task = this.recoverPendingMultimodalEmbeddings()
        .catch((error: unknown) => {
          if (this.disposed) return
          const message = error instanceof Error ? error.message : String(error)
          this.warn(`multimodal recovery failed: ${message}`)
        })
        .finally(() => {
          this.multimodalRecoverActive = false
          this.multimodalRecoverRunning = undefined
          if (!this.disposed) this.pumpMultimodal()
        })
      this.multimodalRecoverRunning = task
    }
  }

  /** Schedule a background scan/recovery of docs carrying `multimodalEmbedPending`. */
  schedulePendingMultimodalRecovery(): void {
    if (this.disposed) return
    if (this.multimodalRecoverQueued || this.multimodalRecoverActive) return
    // Keep the recovery signal even when the inline queue is full: pumpMultimodal starts
    // the scan once the queued inline jobs have drained.
    this.multimodalRecoverQueued = true
    this.pumpMultimodal()
  }

  /** Wait until every queued inline/recovery multimodal job has settled (test helper). */
  async waitForMultimodalPending(): Promise<void> {
    for (;;) {
      if (this.multimodalRunning !== undefined) {
        await this.multimodalRunning
        continue
      }
      if (this.multimodalRecoverRunning !== undefined) {
        await this.multimodalRecoverRunning
        continue
      }
      if (this.multimodalActiveDocs.size > 0) {
        await Promise.all([...this.multimodalActiveDocs.values()])
        continue
      }
      if (this.multimodalOverflowTasks.size > 0) {
        await Promise.all([...this.multimodalOverflowTasks])
        continue
      }
      if (this.multimodalQueue.length === 0 && !this.multimodalRecoverQueued) return
      this.pumpMultimodal()
      if (
        this.multimodalRunning === undefined &&
        this.multimodalRecoverRunning === undefined &&
        this.multimodalActiveDocs.size === 0 &&
        this.multimodalOverflowTasks.size === 0 &&
        this.multimodalQueue.length === 0 &&
        !this.multimodalRecoverQueued
      ) {
        return
      }
    }
  }

  /** Scan completed docs with `multimodalEmbedPending` and re-embed them; stops on Node B offline. */
  async recoverPendingMultimodalEmbeddings(): Promise<void> {
    if (this.disposed) return
    await this.ensureSettingsLoaded()
    if (this.settings.vectorEngineMode !== 'eg2') return
    if (this.vector === undefined) return
    await this.refreshKbMeta()
    let rows: KbDocumentRow[]
    try {
      rows = await this.store.listDocumentsByStatus('completed')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.warn(`pending multimodal recovery scan failed: ${message}`)
      return
    }
    for (const row of rows) {
      if (this.disposed) return
      if (metaObject(row.meta_json)['multimodalEmbedPending'] !== true) continue
      if (this.effectiveKb(row.kb_id) === undefined) continue
      const outcome = await this.recoverMultimodalDoc(row.id)
      if (outcome === 'offline') return
    }
  }

  private async recoverMultimodalDoc(docId: string): Promise<'done' | 'offline' | 'failed'> {
    const doc = await this.store.getDocument(docId)
    if (doc === undefined || this.disposed || this.vector === undefined) return 'failed'
    if (!this.directMultimodalActive(doc.kb_id)) return 'failed'
    const meta = parseMetaJson(doc.meta_json)
    if (meta['multimodalEmbedPending'] !== true) return 'done'
    if (isInlineImageAsset(doc)) return 'failed'
    const generation = this.multimodalGenerationOf(docId)
    this.multimodalRecoveringDocs.add(docId)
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
        const chunks = await this.store.listChunks(doc.id)
        const outcome = await this.buildStandaloneDirectItems(doc, chunks)
        if (!outcome.ok) {
          if (outcome.offline) return 'offline'
          this.warn(`pending direct media embedding failed for document ${doc.id}: ${outcome.message}`)
          return 'failed'
        }
        if (this.disposed || this.multimodalGenerationOf(docId) !== generation) return 'failed'
        await this.vector.upsert(vectorNamespace(doc.kb_id), outcome.items)
        let committed = false
        const updated = await this.commitDocMeta(doc.kb_id, doc.id, (next) => {
          if (this.multimodalGenerationOf(docId) !== generation) return false
          if (next['multimodalEmbedPending'] !== true) return false
          next['vectorIndexed'] = true
          delete next['vectorPending']
          delete next['multimodalEmbedPending']
          delete next['multimodalPendingChunkIds']
          committed = true
          return true
        })
        if (!committed || updated === undefined) {
          await this.removeVectorsSafely(doc.kb_id, chunks.map((chunk) => chunk.id))
          return 'failed'
        }
        this.vectorizedKbs.add(doc.kb_id)
        return 'done'
      }
      if (Array.isArray(meta['multimodalPendingChunkIds'])) {
        return await this.recoverInlineParentDoc(doc, generation)
      }
      return 'failed'
    } finally {
      this.multimodalRecoveringDocs.delete(docId)
      this.releaseMultimodalGeneration(docId, generation)
    }
  }

  private async recoverInlineParentDoc(doc: KbDocumentRow, generation: number): Promise<'done' | 'offline' | 'failed'> {
    if (this.vector === undefined) return 'failed'
    const meta = parseMetaJson(doc.meta_json)
    const rawPending = meta['multimodalPendingChunkIds']
    if (!Array.isArray(rawPending)) return 'failed'
    const pendingIds = rawPending.filter((id): id is string => typeof id === 'string')
    const chunks = await this.store.listChunks(doc.id)
    const strippedByChunkId = commentStrippedForDoc(doc, chunks)
    const chunkById = new Map(chunks.map((chunk) => [chunk.id, chunk]))
    const children = [...(await this.store.listChildAssets(doc.id))].sort((a, b) => a.id.localeCompare(b.id))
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
      if (this.disposed || this.multimodalGenerationOf(doc.id) !== generation) return 'failed'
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
      const bytes = await this.store.readBlob(child.storage_id)
      if (bytes === undefined || bytes.byteLength === 0) {
        this.warn(`inline image blob missing for asset ${child.id}`)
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
        this.warn(`inline combined recovery failed for chunk ${chunk.id}: ${outcome.message}`)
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
      if (this.disposed || this.multimodalGenerationOf(doc.id) !== generation) return 'failed'
      if (items.length > 0) {
        await this.vector.upsert(vectorNamespace(doc.kb_id), items)
        for (const item of items) {
          upsertedChunkIds.push(item.id.slice(`kb:${doc.kb_id}:`.length))
        }
      }
      let committed = false
      const updated = await this.commitDocMeta(doc.kb_id, doc.id, (next) => {
        if (this.multimodalGenerationOf(doc.id) !== generation) return false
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
          await this.removeVectorsSafely(doc.kb_id, upsertedChunkIds)
        }
        return 'failed'
      }
      if (items.length > 0) this.vectorizedKbs.add(doc.kb_id)
    }
    if (offline) return 'offline'
    return items.length > 0 || resolvedIds.size > 0 ? 'done' : 'failed'
  }

  private async indexDocument(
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
    const chunkRows = await measureIngestPhase(timing, 'dbWriteMs', () =>
      this.store.replaceChunks(doc.kb_id, doc.id, chunked.chunks, { existingIds: [] })
    )
    const assetIds = await measureIngestPhase(timing, 'dbWriteMs', () =>
      this.collectAssetIds(doc, chunkRows, undefined, markdownDoc)
    )
    await measureIngestPhase(timing, 'dbWriteMs', () =>
      this.attachAssetAnchors(doc, assetIds, chunkRows, markdownDoc)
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
    baseMeta['vectorIndexed'] = false
    delete baseMeta['vectorPending']
    delete baseMeta['multimodalEmbedPending']
    delete baseMeta['multimodalPendingChunkIds']
    if (assetIds.length > 0) baseMeta['assets'] = assetIds
    else delete baseMeta['assets']
    if (sanitized.redacted) {
      baseMeta['redactionAudit'] = { redacted: true, counts: sanitized.counts }
    }
    const updated = await measureIngestPhase(timing, 'dbWriteMs', () =>
      this.store.updateDocument(doc.id, {
        status: 'completed',
        error_message: null,
        kind: parsed.kind === undefined ? doc.kind : parsed.kind,
        mime: typeof parsed.mime === 'string' && parsed.mime !== '' ? parsed.mime : doc.mime,
        chunk_count: chunkRows.length,
        char_count: chunked.charCount,
        toc_json: JSON.stringify(chunked.toc),
        meta_json: JSON.stringify(baseMeta),
        ...(doc.doc_date === null && resolvedDocDate !== null ? { doc_date: resolvedDocDate } : {})
      })
    )
    if (updated === undefined) {
      this.invalidateKb(doc.kb_id)
      return
    }
    this.multimodalPendingScan = undefined

    const activeCache = cacheAtStart
    if (activeCache !== undefined && this.indexCache.get(doc.kb_id) === activeCache) {
      measureIngestPhaseSync(timing, 'bm25Ms', () => {
        for (const id of removedChunkIds) {
          activeCache.index.remove(id)
          activeCache.chunks.delete(id)
          activeCache.indexContents.delete(id)
        }
        for (const chunk of chunkRows) {
          if (isSeparatorOnlyText(chunk.content)) continue
          activeCache.chunks.set(chunk.id, chunk)
        }
        this.cachePutDoc(activeCache, updated)
        this.recomputeCacheAnchor(activeCache, updated.id)
        this.touchKbIndex(doc.kb_id)
        this.enforceCacheBudget(doc.kb_id)
      })
    } else {
      // Cold at start, evicted, or replaced by a concurrent load: drop any snapshot and
      // bump cacheVersions so an in-flight loader restarts against committed rows.
      this.invalidateKb(doc.kb_id)
    }
    await this.queuePendingChildImages(doc.id)
    this.scheduleEnrichment(updated)

    if (chunkRows.length === 0 || vectorizeMode === 'none') return
    if (vectorizeMode === 'inline') {
      if (this.vector === undefined || !this.canEmbedTextForKb(doc.kb_id)) return
      try {
        const rawTexts = await this.embeddingTextsForChunks(doc.kb_id, updated, chunkRows)
        const texts = rawTexts.map((text) => clipText(text, 4000))
        const embeddings = await this.embedTexts(texts, doc.kb_id, { role: 'document', title: updated.title })
        throwIfAborted(signal)
        const basePayload = buildVectorPayload(updated)
        const items: VectorItem[] = chunkRows.map((chunk, index) => {
          const embedding = embeddings[index]
          if (embedding === undefined) throw new Error('missing embedding for chunk')
          return {
            id: vectorItemId(doc.kb_id, chunk.id),
            embedding,
            payload: buildTextVectorPayloadFrom(basePayload, updated, chunk)
          }
        })
        throwIfAborted(signal)
        await this.vector.upsert(vectorNamespace(doc.kb_id), items)
        const vectorMeta = { ...baseMeta, vectorIndexed: true }
        const finalDoc = await measureIngestPhase(timing, 'dbWriteMs', () =>
          this.store.updateDocument(doc.id, { meta_json: JSON.stringify(vectorMeta) })
        )
        if (finalDoc !== undefined) {
          this.updateCachedDoc(doc.kb_id, finalDoc)
          this.vectorizedKbs.add(doc.kb_id)
        }
        if (directInlineEligible) this.scheduleInlineDirect(doc.kb_id, doc.id)
      } catch (error) {
        throwIfAborted(signal)
        const message = error instanceof Error ? error.message : String(error)
        this.warn(`embedding failed for document ${doc.id}; search will fall back to BM25: ${message}`)
      }
      return
    }
    if (!autoVectorEligible && !directInlineEligible) return
    const pendingMeta: Record<string, unknown> = { ...baseMeta, vectorPending: true }
    try {
      const pendingDoc = await measureIngestPhase(timing, 'dbWriteMs', () =>
        this.writeVectorMetaJson(updated, JSON.stringify(pendingMeta))
      )
      this.setWarmCachedDoc(doc.kb_id, pendingDoc)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.warn(`failed to schedule vector sync for document ${doc.id}: ${message}`)
      return
    }
    this.scheduleVectorSync(doc.kb_id, doc.id, [], true)
    if (directInlineEligible) this.scheduleInlineDirect(doc.kb_id, doc.id)
  }

  private async collectAssetIds(
    doc: KbDocumentRow,
    chunks: readonly KbChunkRow[],
    knownChildIds?: readonly string[],
    markdownDoc: boolean = isMarkdownDocument(doc)
  ): Promise<string[]> {
    const kbId = doc.kb_id
    const childIds =
      knownChildIds ?? (await this.store.listChildAssets(doc.id)).map((child) => child.id)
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
      const asset = await this.store.getDocument(assetId)
      if (asset !== undefined && asset.kb_id === kbId && (asset.kind === 'image' || asset.kind === 'audio')) {
        assetIdSet.add(assetId)
      }
    }
    return [...assetIdSet]
  }

  private async attachAssetAnchors(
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
      const asset = await this.store.getDocument(assetId)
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
      const updated = await this.store.updateDocument(assetId, { anchor_chunk_index: index })
      if (updated !== undefined) this.updateCachedDoc(kbId, updated)
    }
  }

  async getEditableDocument(docId: string): Promise<KbEditableDocument | undefined> {
    const id = docId.trim()
    if (id === '') return undefined
    const doc = await this.store.getDocument(id)
    if (doc === undefined) return undefined
    if (doc.kind === 'image' || doc.kind === 'audio') {
      return { docId: doc.id, title: doc.title, content: '', editable: false, source: 'chunks' }
    }
    let content = ''
    let source: 'blob' | 'chunks' = 'chunks'
    if (doc.kind === 'text' && doc.storage_id !== '' && !isCustomExtractorDoc(doc)) {
      try {
        const bytes = await this.store.readBlob(doc.storage_id)
        if (bytes !== undefined) {
          content = new TextDecoder().decode(bytes)
          source = 'blob'
        }
      } catch {
        source = 'chunks'
      }
    }
    if (source !== 'blob') {
      const chunks = await this.store.listChunks(doc.id)
      content = reconstructChunkText(chunks)
    }
    return {
      docId: doc.id,
      title: doc.title,
      content,
      editable: true,
      source
    }
  }

  private applyDocMetadataToCache(doc: KbDocumentRow): void {
    this.multimodalPendingScan = undefined
    if (this.indexCache.has(doc.kb_id)) {
      this.setWarmCachedDoc(doc.kb_id, doc)
      return
    }
    this.bumpKbVersion(doc.kb_id)
    this.scheduleWarmKbIndex(doc.kb_id)
  }

  private applySavedDocumentToCache(
    kbId: string,
    oldChunks: readonly KbChunkRow[],
    newChunks: readonly KbChunkRow[],
    doc: KbDocumentRow
  ): void {
    this.multimodalPendingScan = undefined
    const cache = this.touchKbIndex(kbId)
    if (cache === undefined) {
      this.bumpKbVersion(kbId)
      this.scheduleWarmKbIndex(kbId)
      return
    }
    for (const chunk of oldChunks) {
      cache.index.remove(chunk.id)
      cache.chunks.delete(chunk.id)
      cache.indexContents.delete(chunk.id)
    }
    for (const chunk of newChunks) {
      if (isSeparatorOnlyText(chunk.content)) continue
      cache.chunks.set(chunk.id, chunk)
    }
    this.cachePutDoc(cache, doc)
    this.recomputeCacheAnchor(cache, doc.id)
    this.enforceCacheBudget(kbId)
  }

  async updateDocContent(input: KbDocumentEditInput): Promise<KbDocumentRow | undefined> {
    const docId = typeof input.docId === 'string' ? input.docId.trim() : ''
    if (docId === '') throw new InvalidArgumentError('docId is required')
    const contentRaw = typeof input.content === 'string' ? input.content : ''
    if (contentRaw.trim() === '') throw new InvalidArgumentError('content is required')
    validateTextLength(contentRaw, MAX_INGEST_TEXT_CHARS, 'content')
    if (input.title !== undefined) {
      if (typeof input.title !== 'string' || input.title.trim() === '') {
        throw new InvalidArgumentError('title is required')
      }
      validateTextLength(input.title.trim(), MAX_TITLE_CHARS, 'title')
    }
    const initial = await this.store.getDocument(docId)
    if (initial === undefined) return undefined
    if (initial.kind === 'image' || initial.kind === 'audio') {
      throw new InvalidArgumentError('image and audio documents cannot be edited')
    }

    return this.enqueue(`kb:${initial.kb_id}`, async () => {
      const doc = await this.store.getDocument(docId)
      if (doc === undefined) return undefined
      if (doc.kind === 'image' || doc.kind === 'audio') {
        throw new InvalidArgumentError('image and audio documents cannot be edited')
      }
      return this.applyContentUpdate(doc, {
        content: contentRaw,
        ...(input.title === undefined ? {} : { title: input.title })
      })
    })
  }

  /** Atomic content save under the per-KB queue: rollback on failure, incremental BM25, async vector policy. */
  private async applyContentUpdate(
    doc: KbDocumentRow,
    save: PreparedContentSave,
    timing?: IngestPhaseClock
  ): Promise<KbDocumentRow> {
    const contentRaw = save.content
    if (contentRaw.trim() === '') throw new InvalidArgumentError('content is required')
    validateTextLength(contentRaw, MAX_INGEST_TEXT_CHARS, 'content')
    const titleRaw = save.title === undefined ? doc.title.trim() : save.title.trim()
    if (titleRaw === '') throw new InvalidArgumentError('title is required')
    validateTextLength(titleRaw, MAX_TITLE_CHARS, 'title')
    const redactedTitle = save.title === undefined ? undefined : redactSecrets(titleRaw)
    const title = redactedTitle?.text ?? doc.title

    // Match parseTier1 markdown/txt normalization; the edit path never calls the parser.
    const normalizedContent = contentRaw.replace(/\r\n?/gu, '\n')
    const redactedContent = redactSecrets(normalizedContent)
    const redactionCounts = mergeRedactionCounts(redactedContent.counts, redactedTitle?.counts ?? [])
    const bytes = new TextEncoder().encode(redactedContent.text)
    if (bytes.byteLength > MAX_INGEST_TEXT_BYTES) {
      throw new InvalidArgumentError(`content exceeds ${MAX_INGEST_TEXT_BYTES} bytes`)
    }
    const priorMeta = parseMetaJson(doc.meta_json)
    const customExtractor = typeof priorMeta['customExtractor'] === 'string' && priorMeta['customExtractor'] !== ''
    let fileName: string
    let ext: string
    if (save.fileName !== undefined) {
      const rawName = save.fileName.trim()
      validateTextLength(rawName, MAX_FILE_NAME_CHARS, 'fileName')
      fileName = assertSafeRelativePath(rawName)
      const candidate = extensionOf(fileName)
      ext = fileTypeOfExtension(candidate)?.kind === 'text' ? candidate : 'md'
      if (candidate !== ext) fileName = `${fileName.replace(/\.[^./\\]*$/u, '')}.${ext}`
    } else if (customExtractor) {
      const candidateName = doc.file_name.trim() !== '' ? doc.file_name : `${doc.id}.md`
      try {
        fileName = assertSafeRelativePath(candidateName)
      } catch {
        fileName = assertSafeRelativePath(`${doc.id}.md`)
      }
      ext = 'txt'
    } else {
      const existingExt = extensionOf(doc.file_name)
      const keepExistingName =
        doc.kind === 'text' &&
        doc.file_name.trim() !== '' &&
        (existingExt === 'md' ||
          existingExt === 'markdown' ||
          existingExt === 'txt' ||
          existingExt === 'yaml' ||
          existingExt === 'yml')
      ext =
        keepExistingName &&
        (existingExt === 'txt' || existingExt === 'yaml' || existingExt === 'yml')
          ? existingExt
          : 'md'
      fileName = keepExistingName ? doc.file_name : `${doc.id}.md`
      try {
        fileName = assertSafeRelativePath(fileName)
      } catch {
        fileName = assertSafeRelativePath(`${doc.id}.md`)
      }
    }
    const outputMime = customExtractor ? doc.mime : mimeForExtension(ext)
    const markdownDoc = isMarkdownDocument({ file_name: fileName, mime: outputMime })
    const sourcePath = save.sourcePath === undefined ? doc.source_path : validateIngestSourcePath(save.sourcePath)
    validateTextLength(sourcePath, MAX_SOURCE_PATH_CHARS, 'sourcePath')
    const folderPath = save.folderPath === undefined ? normalizeFolderPath(doc.folder_path) : validateIngestFolderPath(save.folderPath)
    const tags = save.tags === undefined ? undefined : normalizeTags(save.tags)
    const frontmatter = parseDocumentFrontmatter(redactedContent.text, markdownDoc)
    const frontmatterMeta = frontmatter.valid ? frontmatter.meta : null
    const priorExplicitTags = explicitTagsOf(priorMeta, doc.meta_json)
    const explicitTags = tags ?? priorExplicitTags
    const mergedTags = mergeTags(explicitTags, frontmatterMeta?.tags ?? [])
    const resolvedDocDate = save.docDate !== undefined
      ? save.docDate
      : doc.doc_date ?? frontmatterMeta?.date ?? null

    const oldRow: KbDocumentRow = { ...doc }
    const oldChunks = await measureIngestPhase(timing, 'dbWriteMs', () => this.store.listChunks(doc.id))
    const oldIsVectorized = isVectorIndexed(oldRow)
    // Supersede background vector work before mutating rows, preserving old removals.
    this.vectorSync.cancelDoc(doc.kb_id, doc.id)
    this.transcribeQueue.cancelDoc(doc.kb_id, doc.id)
    this.cancelMultimodalForDoc(doc.id)

    let written: KbBlobWriteResult | undefined
    let prepared: PreparedInlineImages | undefined
    let referencedAssetIds = new Set<string>()
    let oldChildren: KbDocumentRow[] = []
    let chunkRows: KbChunkRow[] | undefined
    let indexed: KbDocumentRow | undefined
    let canVectorSync = false
    let failure: string | undefined
    let directInlineEligible = false
    try {
      written = await measureIngestPhase(timing, 'dbWriteMs', () => this.store.writeBlob(bytes, ext))
      oldChildren = await measureIngestPhase(timing, 'dbWriteMs', () =>
        this.store.listChildAssets(doc.id)
      )
      const preservedChildIds = new Set(
        oldChildren.filter(isPreservedLegacyInlineChild).map((child) => child.id)
      )
      prepared = await this.materializeInlineImages(
        { ...doc, title, folder_path: folderPath, file_name: fileName, mime: outputMime },
        frontmatter.body
      )
      const currentPrepared = prepared
      const visibleContent = markdownDoc
        ? stripObsidianComments(currentPrepared.content)
        : currentPrepared.content
      referencedAssetIds = new Set(extractImagePlaceholders(visibleContent))
      const chunked = measureIngestPhaseSync(timing, 'chunkMs', () =>
        chunkDocument({
          title,
          content: currentPrepared.content,
          docDate: resolvedDocDate,
          fileName
        })
      )
      const currentChunkRows = await measureIngestPhase(timing, 'dbWriteMs', () =>
        this.store.replaceChunks(doc.kb_id, doc.id, chunked.chunks, {
          existingRows: oldChunks
        })
      )
      chunkRows = currentChunkRows
      const oldChildIds = new Set(oldChildren.map((child) => child.id))
      const childIds = [
        ...oldChildIds,
        ...currentPrepared.images.map((image) => image.assetId)
      ]
      const collectedAssetIds = await measureIngestPhase(timing, 'dbWriteMs', () =>
        this.collectAssetIds(doc, currentChunkRows, childIds, markdownDoc)
      )
      const assetIds = collectedAssetIds.filter(
        (assetId) =>
          !oldChildIds.has(assetId) ||
          referencedAssetIds.has(assetId) ||
          preservedChildIds.has(assetId)
      )
      await measureIngestPhase(timing, 'dbWriteMs', () =>
        this.attachAssetAnchors(doc, assetIds, currentChunkRows, markdownDoc)
      )
      directInlineEligible =
        this.vector !== undefined &&
        this.canEmbedTextForKb(doc.kb_id) &&
        this.directMultimodalActive(doc.kb_id) &&
        (await measureIngestPhase(timing, 'dbWriteMs', () => this.docHasDirectInlineChildren(doc.id)))

      const totals = await measureIngestPhase(timing, 'dbWriteMs', () => this.store.totals(doc.kb_id))
      const projectedTotals: KbDocumentTotals = {
        docCount: totals.docCount,
        totalChars: Math.max(0, totals.totalChars - Math.max(0, oldRow.char_count) + chunked.charCount)
      }
      canVectorSync = chunkRows.length > 0 && ((await this.shouldAutoVectorizeKb(doc.kb_id, projectedTotals)) || directInlineEligible)
      const nextMeta: Record<string, unknown> = {
        ...priorMeta,
        ...(save.metaPatch ?? {})
      }
      if (mergedTags.length > 0) nextMeta['tags'] = mergedTags
      else delete nextMeta['tags']
      if (explicitTags.length > 0) nextMeta['explicitTags'] = explicitTags
      else delete nextMeta['explicitTags']
      if (frontmatter.valid) nextMeta['obsidianFrontmatter'] = frontmatterMeta ?? {}
      else delete nextMeta['obsidianFrontmatter']
      if (assetIds.length > 0) nextMeta['assets'] = assetIds
      else delete nextMeta['assets']
      nextMeta['vectorIndexed'] = false
      delete nextMeta['multimodalEmbedPending']
      delete nextMeta['multimodalPendingChunkIds']
      delete nextMeta['directMultimodal']
      delete nextMeta['embedMode']
      if (canVectorSync) nextMeta['vectorPending'] = true
      else delete nextMeta['vectorPending']
      const metaJson = buildMetaJson({}, redactionCounts, nextMeta)
      const patch: Partial<KbDocumentRow> = {
        title,
        file_name: fileName,
        source_path: sourcePath,
        folder_path: folderPath,
        content_sha256: written.sha256,
        storage_id: written.storageId,
        kind: customExtractor ? doc.kind : 'text',
        mime: outputMime,
        byte_size: written.byteSize,
        status: 'completed',
        error_message: null,
        chunk_count: chunkRows.length,
        char_count: chunked.charCount,
        toc_json: JSON.stringify(chunked.toc),
        doc_date: resolvedDocDate,
        ...(save.effectiveFrom === undefined ? {} : { effective_from: save.effectiveFrom }),
        ...(save.effectiveUntil === undefined ? {} : { effective_until: save.effectiveUntil }),
        meta_json: metaJson
      }
      const updated = await measureIngestPhase(timing, 'dbWriteMs', () =>
        this.store.updateDocument(doc.id, patch)
      )
      if (updated === undefined) {
        failure = 'document disappeared while saving'
      } else {
        indexed = updated
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error)
    }

    if (failure !== undefined || written === undefined || chunkRows === undefined || indexed === undefined) {
      const reason = failure ?? 'document disappeared while saving'
      let rollbackFailed = false
      try {
        await this.store.upsertDocument(oldRow)
        await this.store.replaceChunks(doc.kb_id, doc.id, oldChunks)
      } catch (rollbackError) {
        rollbackFailed = true
        this.warn(`failed to roll back document ${doc.id} after edit failure: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`)
      }
      // A concurrent cold index load may have observed the new chunks before rollback.
      this.invalidateKb(doc.kb_id)
      for (const child of oldChildren) {
        try {
          await this.store.updateDocument(child.id, { anchor_chunk_index: child.anchor_chunk_index })
        } catch (cleanupError) {
          this.warn(`failed to restore anchor for asset ${child.id}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`)
        }
      }
      if (prepared !== undefined) {
        for (const image of prepared.images) {
          try {
            await this.store.deleteDocumentCascade(image.assetId)
          } catch (cleanupError) {
            this.warn(`failed to clean up inline asset ${image.assetId}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`)
          }
        }
      }
      if (written !== undefined) {
        try {
          await this.store.removeBlobIfUnreferenced(written.storageId)
        } catch (cleanupError) {
          this.warn(`failed to clean up replaced blob ${written.storageId}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`)
        }
      }
      if (!rollbackFailed) {
        const restoredMeta = parseMetaJson(oldRow.meta_json)
        if (
          restoredMeta['vectorPending'] === true &&
          oldChunks.length > 0 &&
          this.vector !== undefined &&
          this.canEmbedTextForKb(oldRow.kb_id)
        ) {
          this.scheduleVectorSync(oldRow.kb_id, oldRow.id, [], true)
        }
      }
      throw new Error(reason)
    }

    measureIngestPhaseSync(timing, 'bm25Ms', () =>
      this.applySavedDocumentToCache(doc.kb_id, oldChunks, chunkRows, indexed)
    )
    const removeChunkIds = oldIsVectorized ? oldChunks.map((chunk) => chunk.id) : []
    this.scheduleVectorSync(doc.kb_id, doc.id, removeChunkIds, canVectorSync)
    if (directInlineEligible) this.scheduleInlineDirect(doc.kb_id, doc.id)
    if (oldIsVectorized && !canVectorSync) this.vectorizedKbs.delete(doc.kb_id)

    if (oldRow.storage_id !== '' && oldRow.storage_id !== written.storageId) {
      try {
        await this.store.removeBlobIfUnreferenced(oldRow.storage_id)
      } catch (cleanupError) {
        this.warn(`failed to clean up previous blob ${oldRow.storage_id}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`)
      }
    }
    for (const child of oldChildren) {
      if (referencedAssetIds.has(child.id)) continue
      if (isPreservedLegacyInlineChild(child)) continue
      this.transcribeQueue.cancelDoc(child.kb_id, child.id)
      try {
        await this.store.deleteDocumentCascade(child.id)
        this.evictCachedDoc(doc.kb_id, child)
      } catch (cleanupError) {
        this.warn(`failed to clean up detached inline asset ${child.id}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`)
      }
    }
    if (redactionCounts.length > 0) {
      this.info(`document ${doc.id} edited with redaction: ${redactionCounts.map((entry) => `${entry.type}=${entry.count}`).join(',')}`)
    }
    await this.queuePendingChildImages(doc.id)
    await this.maybeScheduleAutoVectorBackfill(doc.kb_id)
    if (save.skipEnrichers !== true) this.scheduleEnrichment(indexed)
    return indexed
  }

  /**
   * Persist new child images before a content rewrite and roll them back if the rewrite fails.
   * Existing (reused) assetIds keep their stored rows and dimensions.
   */
  private async persistImagesAndApplyContentUpdate(
    doc: KbDocumentRow,
    preparedImages: readonly PreparedTextImage[],
    save: PreparedContentSave
  ): Promise<KbDocumentRow> {
    if (preparedImages.length === 0) return this.applyContentUpdate(doc, save)
    const createdAssets: string[] = []
    const dates = {
      docDate: save.docDate === undefined ? doc.doc_date : save.docDate,
      effectiveFrom: save.effectiveFrom === undefined ? doc.effective_from : save.effectiveFrom,
      effectiveUntil: save.effectiveUntil === undefined ? doc.effective_until : save.effectiveUntil
    }
    const folderPath = normalizeFolderPath(save.folderPath === undefined ? doc.folder_path : save.folderPath)
    try {
      await this.persistPreparedImages(doc.kb_id, doc.id, folderPath, preparedImages, dates, createdAssets)
      return await this.applyContentUpdate(doc, save)
    } catch (error) {
      for (const assetId of createdAssets) {
        try {
          const created = await this.store.getDocument(assetId)
          if (created !== undefined) this.evictCachedDoc(doc.kb_id, created)
          await this.store.deleteDocumentCascade(assetId)
        } catch {
          // best-effort rollback
        }
      }
      throw error
    }
  }

  async updateDoc(input: {
    docId: string
    title?: string | undefined
    content?: string | undefined
    images?: readonly KbIngestImageInput[] | undefined
  }): Promise<KbDocumentRow | undefined> {
    const docId = typeof input.docId === 'string' ? input.docId.trim() : ''
    if (docId === '') throw new InvalidArgumentError('docId is required')
    const rawImages = Array.isArray(input.images) ? input.images : []
    const hasImages = rawImages.length > 0
    if (input.content === undefined && input.title === undefined && !hasImages) {
      throw new InvalidArgumentError('title or content is required')
    }
    if (input.content !== undefined) {
      if (!hasImages) {
        return this.updateDocContent({
          docId,
          content: input.content,
          ...(input.title === undefined ? {} : { title: input.title })
        })
      }
      if (typeof input.content !== 'string' || input.content.trim() === '') {
        throw new InvalidArgumentError('content is required')
      }
      validateTextLength(input.content, MAX_INGEST_TEXT_CHARS, 'content')
    }
    if (input.title !== undefined) {
      if (typeof input.title !== 'string' || input.title.trim() === '') {
        throw new InvalidArgumentError('title is required')
      }
      validateTextLength(input.title.trim(), MAX_TITLE_CHARS, 'title')
    }
    if (hasImages) {
      const initial = await this.store.getDocument(docId)
      if (initial === undefined) return undefined
      if (initial.kind === 'image' || initial.kind === 'audio') {
        throw new InvalidArgumentError('image and audio documents cannot be edited')
      }
      return this.enqueue(`kb:${initial.kb_id}`, async () => {
        const doc = await this.store.getDocument(docId)
        if (doc === undefined) return undefined
        if (doc.kind === 'image' || doc.kind === 'audio') {
          throw new InvalidArgumentError('image and audio documents cannot be edited')
        }
        const preparedImages = await this.prepareIngestImages(doc.kb_id, rawImages)
        let baseContent = input.content
        if (baseContent === undefined) {
          const editable = await this.getEditableDocument(doc.id)
          baseContent = editable?.content ?? reconstructChunkText(await this.store.listChunks(doc.id))
        }
        const composed = composeImagePlaceholders(baseContent, preparedImages)
        if (composed.trim() === '') throw new InvalidArgumentError('content is required')
        validateTextLength(composed, MAX_INGEST_TEXT_CHARS, 'content')
        return this.persistImagesAndApplyContentUpdate(doc, preparedImages, {
          content: composed,
          ...(input.title === undefined ? {} : { title: input.title })
        })
      })
    }
    const title = input.title ?? ''
    if (title.trim() === '') throw new InvalidArgumentError('title is required')
    validateTextLength(title.trim(), MAX_TITLE_CHARS, 'title')
    const initial = await this.store.getDocument(docId)
    if (initial === undefined) return undefined
    return this.enqueue(`kb:${initial.kb_id}`, async () => {
      const doc = await this.store.getDocument(docId)
      if (doc === undefined) return undefined
      const nextTitle = redactSecrets(title.trim()).text
      if (doc.kind === 'image' || doc.kind === 'audio') {
        if (doc.status === 'completed' && !isInlineImageAsset(doc)) {
          const meta = parseMetaJson(doc.meta_json)
          if (doc.kind === 'image') {
            const vision = readVisionMeta(meta)
            if (vision !== undefined && hasVisionContent(vision)) {
              const built = this.buildMediaChunks(
                '图片',
                nextTitle,
                imageStructuredContent(nextTitle, vision),
                doc.doc_date
              )
              const updated = await this.applySyntheticIndex(doc, built, meta, { rowPatch: { title: nextTitle } })
              await this.ensureLexicalWarm(doc.kb_id)
              await this.maybeScheduleAutoVectorBackfill(doc.kb_id)
              return updated
            }
          } else {
            const audio = readAudioMeta(meta)
            if (audio !== undefined && hasAudioContent(audio)) {
              const built = this.buildMediaChunks(
                '音频',
                nextTitle,
                audioStructuredContent(nextTitle, audio),
                doc.doc_date
              )
              const updated = await this.applySyntheticIndex(doc, built, meta, { rowPatch: { title: nextTitle } })
              await this.ensureLexicalWarm(doc.kb_id)
              await this.maybeScheduleAutoVectorBackfill(doc.kb_id)
              return updated
            }
          }
        }
      }
      const updated = await this.store.updateDocument(doc.id, { title: nextTitle })
      if (updated === undefined) return undefined
      this.applyDocMetadataToCache(updated)
      this.scheduleEnrichment(updated)
      return updated
    })
  }

  async appendDoc(input: {
    docId: string
    content?: string | undefined
    section?: string | undefined
    images?: readonly KbIngestImageInput[] | undefined
  }): Promise<KbDocumentRow | undefined> {
    const docId = typeof input.docId === 'string' ? input.docId.trim() : ''
    if (docId === '') throw new InvalidArgumentError('docId is required')
    if (input.content !== undefined && typeof input.content !== 'string') {
      throw new InvalidArgumentError('content is required')
    }
    const rawContent = typeof input.content === 'string' ? input.content : ''
    const rawImages = Array.isArray(input.images) ? input.images : []
    const hasImages = rawImages.length > 0
    if (rawContent.trim() === '' && !hasImages) {
      throw new InvalidArgumentError('content is required')
    }
    validateTextLength(rawContent, MAX_INGEST_TEXT_CHARS, 'content')
    if (input.section !== undefined) validateTextLength(input.section, MAX_TITLE_CHARS, 'section')
    const initial = await this.store.getDocument(docId)
    if (initial === undefined) return undefined
    if (initial.kind === 'image' || initial.kind === 'audio') {
      throw new InvalidArgumentError('image and audio documents cannot be edited')
    }
    return this.enqueue(`kb:${initial.kb_id}`, async () => {
      const doc = await this.store.getDocument(docId)
      if (doc === undefined) return undefined
      if (doc.kind === 'image' || doc.kind === 'audio') {
        throw new InvalidArgumentError('image and audio documents cannot be edited')
      }
      const preparedImages = await this.prepareIngestImages(doc.kb_id, rawImages)
      const editable = await this.getEditableDocument(doc.id)
      const existing = editable?.content ?? reconstructChunkText(await this.store.listChunks(doc.id))
      const addition = preparedImages.length === 0 ? rawContent : composeImagePlaceholders(rawContent, preparedImages)
      if (addition.trim() === '') throw new InvalidArgumentError('content is required')
      const merged = appendMarkdownContent(existing, addition, input.section)
      return this.persistImagesAndApplyContentUpdate(doc, preparedImages, { content: merged })
    })
  }

  async updateMeta(input: {
    docId: string
    title?: string | undefined
    folderPath?: string | undefined
    tags?: readonly string[] | undefined
    docDate?: string | null | undefined
    effectiveFrom?: string | null | undefined
    effectiveUntil?: string | null | undefined
    description?: string | undefined
    ocrText?: string | undefined
    transcript?: string | undefined
    summary?: string | undefined
  }): Promise<KbDocumentRow | undefined> {
    const docId = typeof input.docId === 'string' ? input.docId.trim() : ''
    if (docId === '') throw new InvalidArgumentError('docId is required')
    if (input.title !== undefined) {
      if (typeof input.title !== 'string' || input.title.trim() === '') {
        throw new InvalidArgumentError('title is required')
      }
      validateTextLength(input.title.trim(), MAX_TITLE_CHARS, 'title')
    }
    if (input.folderPath !== undefined && typeof input.folderPath !== 'string') {
      throw new InvalidArgumentError('folderPath must be a string')
    }
    const tags = normalizeTags(input.tags)
    const docDate = input.docDate === undefined ? undefined : normalizeDateField(input.docDate, 'doc_date')
    const effectiveFrom =
      input.effectiveFrom === undefined ? undefined : normalizeDateField(input.effectiveFrom, 'effective_from')
    const effectiveUntil =
      input.effectiveUntil === undefined ? undefined : normalizeDateField(input.effectiveUntil, 'effective_until')
    const description = prepareMediaText(input.description, MAX_VISION_DESCRIPTION_CHARS, 'description')
    const ocrText = prepareMediaText(input.ocrText, MAX_VISION_OCR_CHARS, 'ocrText')
    const transcript = prepareMediaText(input.transcript, MAX_AUDIO_TRANSCRIPT_CHARS, 'transcript')
    const summary = prepareMediaText(input.summary, MAX_AUDIO_SUMMARY_CHARS, 'summary')
    const initial = await this.store.getDocument(docId)
    if (initial === undefined) return undefined
    return this.enqueue(`kb:${initial.kb_id}`, async () => {
      const doc = await this.store.getDocument(docId)
      if (doc === undefined) return undefined
      const nextMeta: Record<string, unknown> = { ...parseMetaJson(doc.meta_json) }
      const title = input.title === undefined ? undefined : redactSecrets(input.title.trim()).text
      const folderPath = input.folderPath === undefined ? undefined : validateIngestFolderPath(input.folderPath)
      const basePatch: Partial<KbDocumentRow> = {
        ...(title === undefined ? {} : { title }),
        ...(folderPath === undefined ? {} : { folder_path: folderPath }),
        ...(docDate === undefined ? {} : { doc_date: docDate }),
        ...(effectiveFrom === undefined ? {} : { effective_from: effectiveFrom }),
        ...(effectiveUntil === undefined ? {} : { effective_until: effectiveUntil })
      }
      const multimodalProvided =
        description !== undefined ||
        ocrText !== undefined ||
        transcript !== undefined ||
        summary !== undefined ||
        tags !== undefined
      if (multimodalProvided && (doc.kind === 'image' || doc.kind === 'audio')) {
        const now = this.now()
        const directContentChange =
          doc.kind === 'image'
            ? description !== undefined || ocrText !== undefined
            : transcript !== undefined
        if (directContentChange) this.cancelMultimodalForDoc(doc.id)
        const effectiveTitle = title ?? doc.title
        const isImage = doc.kind === 'image'
        const metadataOnly = isImage
          ? description === undefined && ocrText === undefined
          : transcript === undefined
        if (metadataOnly) {
          if (isImage) {
            const prior = readVisionMeta(nextMeta)
            const nextTags = tags !== undefined ? tags : prior?.tags
            const hasContent = hasVisionContent(prior)
            const vision = visionMetaOf({
              description: prior?.description ?? '',
              ocrText: prior?.ocrText,
              tags: nextTags,
              source: prior?.source ?? 'manual',
              status: prior?.status ?? (hasContent ? 'done' : 'pending'),
              updatedAt: now,
              model: prior?.model,
              error: prior?.error
            })
            nextMeta['vision'] = vision
            const top = mergeTags(tags !== undefined ? tags : metaTags(doc.meta_json), nextTags ?? [])
            if (top.length > 0) nextMeta['tags'] = top
            else delete nextMeta['tags']
            if (doc.status === 'completed' && hasContent && !isInlineImageAsset(doc)) {
              const built = this.buildMediaChunks(
                '图片',
                effectiveTitle,
                imageStructuredContent(effectiveTitle, vision),
                docDate === undefined ? doc.doc_date : docDate
              )
              const updated = await this.applySyntheticIndex(doc, built, nextMeta, { rowPatch: basePatch })
              await this.ensureLexicalWarm(doc.kb_id)
              await this.maybeScheduleAutoVectorBackfill(doc.kb_id)
              return updated
            }
            const updatedImage = await this.store.updateDocument(doc.id, {
              ...basePatch,
              meta_json: buildMetaJson({}, [], nextMeta)
            })
            if (updatedImage === undefined) return undefined
            this.applyDocMetadataToCache(updatedImage)
            if (doc.status === 'completed') {
              if (isInlineImageAsset(updatedImage) && hasContent) {
                await this.scheduleParentAnchorVectorRefresh(doc.kb_id, updatedImage)
              }
              return updatedImage
            }
            await this.queuePendingImageIfNeeded(updatedImage)
            return updatedImage
          }
          const prior = readAudioMeta(nextMeta)
          const nextSummary = summary !== undefined ? summary : prior?.summary
          const nextTags = tags !== undefined ? tags : prior?.tags
          const hasContent = hasAudioContent(prior)
          const audio = audioMetaOf({
            transcript: prior?.transcript ?? '',
            summary: nextSummary,
            tags: nextTags,
            durationSec: prior?.durationSec,
            source: prior?.source ?? 'manual',
            status: prior?.status ?? (hasContent ? 'done' : 'pending'),
            updatedAt: now,
            model: prior?.model,
            error: prior?.error
          })
          nextMeta['audio'] = audio
          const top = mergeTags(tags !== undefined ? tags : metaTags(doc.meta_json), nextTags ?? [])
          if (top.length > 0) nextMeta['tags'] = top
          else delete nextMeta['tags']
          if (doc.status === 'completed' && hasContent) {
            const built = this.buildMediaChunks(
              '音频',
              effectiveTitle,
              audioStructuredContent(effectiveTitle, audio),
              docDate === undefined ? doc.doc_date : docDate
            )
            const updated = await this.applySyntheticIndex(doc, built, nextMeta, { rowPatch: basePatch })
            await this.ensureLexicalWarm(doc.kb_id)
            await this.maybeScheduleAutoVectorBackfill(doc.kb_id)
            return updated
          }
          const updatedAudio = await this.store.updateDocument(doc.id, {
            ...basePatch,
            meta_json: buildMetaJson({}, [], nextMeta)
          })
          if (updatedAudio === undefined) return undefined
          this.applyDocMetadataToCache(updatedAudio)
          if (doc.status !== 'completed') await this.queuePendingAudioIfNeeded(updatedAudio)
          return updatedAudio
        }
        this.transcribeQueue.cancelDoc(doc.kb_id, doc.id)
        this.cancelMultimodalForDoc(doc.id)
        if (isImage) {
          const prior = readVisionMeta(nextMeta)
          const nextDesc = description !== undefined ? description : (prior?.description ?? '')
          const nextOcr = ocrText !== undefined ? ocrText : (prior?.ocrText ?? '')
          const nextTags = tags !== undefined ? tags : prior?.tags
          const hasContent = nextDesc !== '' || nextOcr !== ''
          const vision = visionMetaOf({
            description: nextDesc,
            ocrText: nextOcr,
            tags: nextTags,
            source: 'manual',
            status: hasContent ? 'done' : 'pending',
            updatedAt: now
          })
          nextMeta['vision'] = vision
          if (hasContent) {
            delete nextMeta['directMultimodal']
            delete nextMeta['embedMode']
          }
          const top = mergeTags(tags !== undefined ? tags : metaTags(doc.meta_json), nextTags ?? [])
          if (top.length > 0) nextMeta['tags'] = top
          else delete nextMeta['tags']
          if (isInlineImageAsset(doc)) {
            const updated = await this.store.updateDocument(doc.id, {
              ...basePatch,
              status: hasContent ? 'completed' : 'pending_transcribe',
              meta_json: buildMetaJson({}, [], nextMeta)
            })
            if (updated === undefined) return undefined
            const cache = this.indexCache.get(doc.kb_id)
            if (cache !== undefined) this.cachePutDoc(cache, updated)
            else {
              this.bumpKbVersion(doc.kb_id)
              this.scheduleWarmKbIndex(doc.kb_id)
            }
            await this.clearParentDirectPendingIfSatisfied(doc.kb_id, updated)
            await this.scheduleParentAnchorVectorRefresh(doc.kb_id, updated)
            if (!hasContent) await this.queuePendingImageIfNeeded(updated, true)
            return updated
          }
          if (hasContent) {
            const built = this.buildMediaChunks(
              '图片',
              effectiveTitle,
              imageStructuredContent(effectiveTitle, vision),
              docDate === undefined ? doc.doc_date : docDate
            )
            const updated = await this.applySyntheticIndex(doc, built, nextMeta, { rowPatch: basePatch })
            await this.ensureLexicalWarm(doc.kb_id)
            await this.maybeScheduleAutoVectorBackfill(doc.kb_id)
            return updated
          }
          const cleared = await this.clearSyntheticIndex(doc, nextMeta, basePatch)
          if (cleared !== undefined) await this.queuePendingImageIfNeeded(cleared, true)
          return cleared
        }
        const prior = readAudioMeta(nextMeta)
        const nextTranscript = transcript ?? ''
        const nextSummary = summary !== undefined ? summary : prior?.summary
        const nextTags = tags !== undefined ? tags : prior?.tags
        const hasContent = nextTranscript !== ''
        const audio = audioMetaOf({
          transcript: nextTranscript,
          summary: nextSummary,
          tags: nextTags,
          durationSec: prior?.durationSec,
          source: 'manual',
          status: hasContent ? 'done' : 'pending',
          updatedAt: now
        })
        nextMeta['audio'] = audio
        const top = mergeTags(tags !== undefined ? tags : metaTags(doc.meta_json), nextTags ?? [])
        if (top.length > 0) nextMeta['tags'] = top
        else delete nextMeta['tags']
        if (hasContent) {
          const built = this.buildMediaChunks(
            '音频',
            effectiveTitle,
            audioStructuredContent(effectiveTitle, audio),
            docDate === undefined ? doc.doc_date : docDate
          )
          const updated = await this.applySyntheticIndex(doc, built, nextMeta, { rowPatch: basePatch })
          await this.ensureLexicalWarm(doc.kb_id)
          await this.maybeScheduleAutoVectorBackfill(doc.kb_id)
          return updated
        }
        const cleared = await this.clearSyntheticIndex(doc, nextMeta, basePatch)
        if (cleared !== undefined) await this.queuePendingAudioIfNeeded(cleared, true)
        return cleared
      }
      let tagsChanged = false
      if (tags !== undefined) {
        tagsChanged = true
        const fmTags = metaFrontmatterOf(nextMeta)?.tags ?? []
        const merged = mergeTags(tags, fmTags)
        if (merged.length > 0) nextMeta['tags'] = merged
        else delete nextMeta['tags']
        if (tags.length > 0) nextMeta['explicitTags'] = tags
        else delete nextMeta['explicitTags']
      }
      if (title !== undefined && (doc.kind === 'image' || doc.kind === 'audio')) {
        if (doc.status === 'completed' && !isInlineImageAsset(doc)) {
          if (doc.kind === 'image') {
            const vision = readVisionMeta(nextMeta)
            if (vision !== undefined && hasVisionContent(vision)) {
              const built = this.buildMediaChunks(
                '图片',
                title,
                imageStructuredContent(title, vision),
                docDate === undefined ? doc.doc_date : docDate
              )
              const updated = await this.applySyntheticIndex(doc, built, nextMeta, { rowPatch: basePatch })
              await this.ensureLexicalWarm(doc.kb_id)
              await this.maybeScheduleAutoVectorBackfill(doc.kb_id)
              return updated
            }
          } else {
            const audio = readAudioMeta(nextMeta)
            if (audio !== undefined && hasAudioContent(audio)) {
              const built = this.buildMediaChunks(
                '音频',
                title,
                audioStructuredContent(title, audio),
                docDate === undefined ? doc.doc_date : docDate
              )
              const updated = await this.applySyntheticIndex(doc, built, nextMeta, { rowPatch: basePatch })
              await this.ensureLexicalWarm(doc.kb_id)
              await this.maybeScheduleAutoVectorBackfill(doc.kb_id)
              return updated
            }
          }
        }
      }
      const patch: Partial<KbDocumentRow> = {
        ...basePatch,
        ...(tagsChanged ? { meta_json: JSON.stringify(nextMeta) } : {})
      }
      if (Object.keys(patch).length === 0) return doc
      const updated = await this.store.updateDocument(doc.id, patch)
      if (updated === undefined) return undefined
      this.applyDocMetadataToCache(updated)
      return updated
    })
  }

  async reparseDoc(docId: string): Promise<KbDocumentRow | undefined> {
    const doc = await this.store.getDocument(docId)
    if (doc === undefined || doc.kind === 'image' || doc.kind === 'audio') return doc
    return this.enqueue(`kb:${doc.kb_id}`, async () => {
      try {
        await this.store.updateDocument(doc.id, {
          status: 'processing',
          error_message: null
        })
        const current = await this.store.getDocument(doc.id)
        if (current !== undefined) await this.indexDocument(current, { vectorize: 'auto' })
        await this.ensureLexicalWarm(doc.kb_id)
        await this.maybeScheduleAutoVectorBackfill(doc.kb_id)
        return await this.store.getDocument(doc.id)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.warn(`reparse failed for document ${doc.id}: ${message}`)
        try {
          await this.store.updateDocument(doc.id, {
            status: 'failed',
            error_message: clipText(message, 300)
          })
        } catch (writeError) {
          this.warn(`failed to persist failed status for document ${doc.id}: ${writeError instanceof Error ? writeError.message : String(writeError)}`)
        }
        this.invalidateKb(doc.kb_id)
        try {
          return await this.store.getDocument(doc.id)
        } catch {
          return undefined
        }
      }
    })
  }

  async rebuildIndex(kbId: string, hooks?: RebuildHooks): Promise<{ processed: number }> {
    const signal = hooks?.signal
    const onProgress = hooks?.onProgress
    return this.enqueue(`kb:${kbId}`, async () => {
      throwIfAborted(signal)
      this.vectorSync.cancelKb(kbId)
      this.cancelBackfill(kbId)
      this.vectorizedKbs.delete(kbId)
      this.invalidateKb(kbId)
      let skipVectorRemove = true
      let namespaceCleared = false
      if (this.vector !== undefined) {
        try {
          await this.vector.clear(vectorNamespace(kbId))
          namespaceCleared = true
        } catch (error) {
          skipVectorRemove = false
          const message = error instanceof Error ? error.message : String(error)
          this.warn(`vector namespace clear failed for ${kbId}; falling back to per-document removal: ${message}`)
        }
      }
      throwIfAborted(signal)
      const docs = await this.store.listDocuments(kbId)
      const targets = docs.filter((doc) => !isInlineImageAsset(doc))
      targets.sort((left, right) => left.created_at - right.created_at || left.id.localeCompare(right.id))
      const total = targets.length
      onProgress?.({ current: 0, total, message: '开始重建索引' })
      if (namespaceCleared || this.vector === undefined) {
        // No vectors can exist in the cleared namespace (or without a vector backend);
        // clear stale flags up front so early-exit paths (missing blob, parse failure) cannot claim them.
        for (let index = 0; index < targets.length; index += 1) {
          throwIfAborted(signal)
          const doc = targets[index]
          if (doc === undefined || !isVectorIndexed(doc)) continue
          const meta = { ...parseMetaJson(doc.meta_json), vectorIndexed: false }
          const metaJson = JSON.stringify(meta)
          try {
            targets[index] = await this.writeVectorMetaJson(doc, metaJson)
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            this.warn(`failed to reset vector state for document ${doc.id}: ${message}`)
            targets[index] = { ...doc, meta_json: metaJson }
          }
        }
      }
      let processed = 0
      for (let index = 0; index < targets.length; index += 1) {
        throwIfAborted(signal)
        const doc = targets[index]
        if (doc === undefined) continue
        const existingChunks = await this.store.listChunks(doc.id)
        throwIfAborted(signal)
        if (doc.status === 'completed' && existingChunks.length > 0) {
          // Already-chunked rows (including migrated KBs whose blob no longer matches chunks)
          // are re-embedded as-is instead of being reparsed from the blob.
          try {
            await this.embedAndUpsertChunks(doc, existingChunks, { signal })
            await this.scheduleInlineDirectAfterRebuild(kbId, doc)
          } catch (error) {
            if (signal?.aborted === true) throw abortError()
            const message = error instanceof Error ? error.message : String(error)
            this.warn(`vector rebuild failed for document ${doc.id}: ${message}`)
            await this.resetVectorFlagsAfterFailure(doc)
            await this.scheduleInlineDirectAfterRebuild(kbId, doc)
          }
          processed += 1
          onProgress?.({ current: index + 1, total, message: doc.title })
          continue
        }
        if (doc.kind === 'image' || doc.kind === 'audio') {
          onProgress?.({ current: index + 1, total, message: doc.title })
          continue
        }
        await this.indexDocument(doc, {
          skipVectorRemove,
          vectorize: 'inline',
          ...(signal === undefined ? {} : { signal })
        })
        processed += 1
        onProgress?.({ current: index + 1, total, message: doc.title })
      }
      if (processed > 0 && !this.disposed) {
        try {
          await this.ensureKbIndex(kbId)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          this.warn(`failed to warm lexical index for ${kbId}: ${message}`)
        }
      }
      return { processed }
    })
  }

  /** Target batch sizes for vector rebuild; EG2 Node B online raises the ceiling. */
  private rebuildVectorBatchLimits(): { chunks: number; chars: number } {
    const fastNode = this.settings.vectorEngineMode === 'eg2' &&
      this.eg2Router.getStatus().nodeB.online === true
    const chunks = fastNode ? REBUILD_VECTOR_BATCH_CHUNKS_EG2 : REBUILD_VECTOR_BATCH_CHUNKS_FALLBACK
    return {
      chunks: Math.min(REBUILD_VECTOR_BATCH_CHUNKS_HARD_CAP, chunks),
      chars: fastNode ? REBUILD_VECTOR_BATCH_CHARS_EG2 : REBUILD_VECTOR_BATCH_CHARS_FALLBACK
    }
  }

  private rebuildVectorConcurrency(): number {
    const fastNode = this.settings.vectorEngineMode === 'eg2' &&
      this.eg2Router.getStatus().nodeB.online === true
    return fastNode ? REBUILD_VECTOR_CONCURRENCY_EG2 : REBUILD_VECTOR_CONCURRENCY_FALLBACK
  }

  /** Embed a cross-doc batch with per-item titles so EG2 prompt titles stay accurate. */
  private async embedRebuildTexts(kbId: string, items: readonly RebuildVectorItem[]): Promise<number[][]> {
    if (items.length === 0) return []
    if (this.settings.vectorEngineMode === 'eg2') {
      const raw = await this.eg2Router.embedDocuments(
        items.map((item) => ({ text: item.text, title: item.doc.title }))
      )
      return validateEmbeddingVectors(raw, items.length)
    }
    return this.embedTexts(items.map((item) => item.text), kbId, { role: 'document' })
  }

  /**
   * Re-embed an existing KB's stored chunks without reparsing or re-chunking.
   * Chunks from consecutive documents are aggregated into bounded cross-doc
   * batches and processed by a small worker pipeline overlapping embed HTTP
   * with vector upserts and batched `vectorIndexed` metadata commits.
   */
  async rebuildVectors(
    kbId: string,
    hooks?: RebuildHooks
  ): Promise<{ processed: number; failed: number; chunks: number }> {
    const signal = hooks?.signal
    const onProgress = hooks?.onProgress
    const onFailure = hooks?.onFailure
    return this.enqueue(`kb:${kbId}`, async () => {
      throwIfAborted(signal)
      this.vectorSync.cancelKb(kbId)
      this.cancelBackfill(kbId)
      this.vectorizedKbs.delete(kbId)
      const vector = this.vector
      if (vector === undefined || !this.canEmbedTextForKb(kbId)) {
        onProgress?.({ current: 0, total: 0, message: '未配置向量服务' })
        return { processed: 0, failed: 0, chunks: 0 }
      }
      const namespace = vectorNamespace(kbId)
      try {
        await vector.clear(namespace)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.warn(`vector namespace clear failed for ${kbId} during vector rebuild: ${message}`)
        throw error
      }
      throwIfAborted(signal)
      const docs = (await this.store.listDocuments(kbId)).filter((doc) => !isInlineImageAsset(doc))
      const total = docs.length
      onProgress?.({ current: 0, total, message: '开始重建向量索引' })

      const limits = this.rebuildVectorBatchLimits()
      const workerCount = Math.min(this.rebuildVectorConcurrency(), Math.max(1, docs.length))
      const docStates = new Map<string, RebuildDocState>()
      const settledDocs = new Set<string>()
      let processed = 0
      let failed = 0
      let chunkTotal = 0
      let settled = 0
      const markSettled = (doc: KbDocumentRow, outcome: 'processed' | 'failed' | 'empty'): void => {
        if (settledDocs.has(doc.id)) return
        settledDocs.add(doc.id)
        if (outcome === 'processed') processed += 1
        else if (outcome === 'failed') failed += 1
        settled += 1
        onProgress?.({ current: settled, total, message: doc.title, chunks: chunkTotal })
      }
      const removeVectorIdsQuietly = async (chunkIds: readonly string[]): Promise<void> => {
        if (chunkIds.length === 0) return
        const ids = [...new Set(chunkIds)].map((chunkId) => vectorItemId(kbId, chunkId))
        try {
          await vector.remove(namespace, ids)
        } catch (error) {
          if (this.disposed) return
          const message = error instanceof Error ? error.message : String(error)
          this.warn(`vector rebuild cleanup failed for ${kbId}: ${message}`)
        }
      }
      const failDoc = async (doc: KbDocumentRow, reasonError: unknown): Promise<void> => {
        const state = docStates.get(doc.id)
        if (state?.failed === true || settledDocs.has(doc.id)) return
        let trackedChunkIds: string[] = []
        if (state !== undefined) {
          state.failed = true
          trackedChunkIds = state.upsertedChunkIds.splice(0, state.upsertedChunkIds.length)
        }
        if (trackedChunkIds.length > 0) await removeVectorIdsQuietly(trackedChunkIds)
        const rawReason = reasonError instanceof Error ? reasonError.message : String(reasonError)
        const reason = redactAndClip(rawReason, 300)
        this.warn(`vector rebuild failed for document ${doc.id} (${doc.title}): ${reason}`)
        try {
          onFailure?.({ docId: doc.id, title: doc.title, reason })
        } catch {
          // progress consumers must never break the rebuild
        }
        await this.resetVectorFlagsAfterFailure(doc)
        await this.scheduleInlineDirectAfterRebuild(kbId, doc)
        markSettled(doc, 'failed')
      }

      const queue: RebuildVectorBatch[] = []
      const pullWaiters: (() => void)[] = []
      const pushWaiters: (() => void)[] = []
      let closed = false
      let fatalError: unknown = undefined
      const closeQueue = (): void => {
        closed = true
        while (pullWaiters.length > 0) pullWaiters.shift()?.()
        while (pushWaiters.length > 0) pushWaiters.shift()?.()
      }
      const failRun = (error: unknown): void => {
        if (fatalError === undefined) fatalError = error
        closeQueue()
      }
      const pushBatch = async (batch: RebuildVectorBatch): Promise<void> => {
        while (queue.length >= REBUILD_VECTOR_PIPELINE_DEPTH && fatalError === undefined) {
          throwIfAborted(signal)
          const { promise, resolve } = Promise.withResolvers<void>()
          pushWaiters.push(resolve)
          await promise
        }
        if (fatalError !== undefined) return
        throwIfAborted(signal)
        queue.push(batch)
        pullWaiters.shift()?.()
      }
      const nextBatch = async (): Promise<RebuildVectorBatch | undefined> => {
        for (;;) {
          if (fatalError !== undefined) return undefined
          const item = queue.shift()
          if (item !== undefined) {
            pushWaiters.shift()?.()
            return item
          }
          if (closed) return undefined
          const { promise, resolve } = Promise.withResolvers<void>()
          pullWaiters.push(resolve)
          await promise
          if (signal?.aborted === true) return undefined
        }
      }

      const upsertItems = async (items: readonly RebuildVectorItem[]): Promise<RebuildVectorItem[]> => {
        throwIfAborted(signal)
        const live = items.filter((item) => docStates.get(item.doc.id)?.failed !== true)
        if (live.length === 0) return []
        const embeddings = await this.embedRebuildTexts(kbId, live)
        if (embeddings.length !== live.length) throw new Error('missing embedding for chunk')
        throwIfAborted(signal)
        const vectorItems: VectorItem[] = []
        const upserted: RebuildVectorItem[] = []
        const basePayloadByDocId = new Map<string, KbVectorPayload>()
        for (let index = 0; index < live.length; index += 1) {
          const item = live[index]
          const embedding = embeddings[index]
          if (item === undefined || embedding === undefined) throw new Error('missing embedding for chunk')
          if (docStates.get(item.doc.id)?.failed === true || settledDocs.has(item.doc.id)) continue
          let basePayload = basePayloadByDocId.get(item.doc.id)
          if (basePayload === undefined) {
            basePayload = buildVectorPayload(item.doc)
            basePayloadByDocId.set(item.doc.id, basePayload)
          }
          vectorItems.push({
            id: vectorItemId(kbId, item.chunk.id),
            embedding,
            payload: buildTextVectorPayloadFrom(basePayload, item.doc, item.chunk)
          })
          upserted.push(item)
        }
        if (vectorItems.length === 0) return []
        await vector.upsert(namespace, vectorItems)
        throwIfAborted(signal)
        return upserted
      }
      const recordUpserted = async (items: readonly RebuildVectorItem[]): Promise<void> => {
        const completedDocs = new Set<string>()
        const orphanChunkIds: string[] = []
        for (const item of items) {
          const state = docStates.get(item.doc.id)
          if (state === undefined) continue
          if (state.failed || settledDocs.has(item.doc.id)) {
            orphanChunkIds.push(item.chunk.id)
            continue
          }
          state.upsertedChunkIds.push(item.chunk.id)
          state.upsertedChunks += 1
          if (state.upsertedChunks >= state.totalChunks) completedDocs.add(item.doc.id)
        }
        if (orphanChunkIds.length > 0) await removeVectorIdsQuietly(orphanChunkIds)
        for (const docId of completedDocs) {
          const state = docStates.get(docId)
          if (state === undefined || state.failed || settledDocs.has(docId)) continue
          try {
            throwIfAborted(signal)
            await this.writeVectorFlags(state.doc, true, false)
            if (state.failed) {
              // A concurrent batch failed while flags were persisting; failed state wins.
              await this.resetVectorFlagsAfterFailure(state.doc)
              continue
            }
            this.vectorizedKbs.add(kbId)
            await this.scheduleInlineDirectAfterRebuild(kbId, state.doc)
            chunkTotal += state.totalChunks
            markSettled(state.doc, 'processed')
          } catch (error) {
            throwIfAborted(signal)
            await failDoc(state.doc, error)
          }
        }
      }
      const processItems = async (items: readonly RebuildVectorItem[]): Promise<void> => {
        const upserted = await upsertItems(items)
        if (upserted.length > 0) await recordUpserted(upserted)
      }
      const processBatch = async (batch: RebuildVectorBatch): Promise<void> => {
        throwIfAborted(signal)
        const live = batch.items.filter((item) => docStates.get(item.doc.id)?.failed !== true)
        if (live.length === 0) return
        try {
          await processItems(live)
          return
        } catch {
          throwIfAborted(signal)
        }
        // Degrade to per-document isolation so one bad doc never fails the whole batch.
        const groups = new Map<string, RebuildVectorItem[]>()
        for (const item of live) {
          const existing = groups.get(item.doc.id)
          if (existing === undefined) groups.set(item.doc.id, [item])
          else existing.push(item)
        }
        for (const group of groups.values()) {
          throwIfAborted(signal)
          const doc = group[0]?.doc
          if (doc === undefined || docStates.get(doc.id)?.failed === true || settledDocs.has(doc.id)) continue
          try {
            await processItems(group)
          } catch (docError) {
            throwIfAborted(signal)
            await failDoc(doc, docError)
          }
        }
      }
      const runWorker = async (): Promise<void> => {
        for (;;) {
          const batch = await nextBatch()
          if (batch === undefined) return
          try {
            await processBatch(batch)
          } catch (error) {
            failRun(error)
            return
          }
        }
      }
      const workers: Promise<void>[] = []
      for (let index = 0; index < workerCount; index += 1) workers.push(runWorker())

      try {
        const current: RebuildVectorItem[] = []
        let currentChars = 0
        const flush = async (): Promise<void> => {
          if (current.length === 0) return
          const batch: RebuildVectorBatch = { items: current.splice(0, current.length) }
          currentChars = 0
          await pushBatch(batch)
        }
        for (const doc of docs) {
          if (fatalError !== undefined) break
          throwIfAborted(signal)
          let chunks: KbChunkRow[]
          try {
            chunks = await this.store.listChunks(doc.id)
          } catch (error) {
            throwIfAborted(signal)
            await failDoc(doc, error)
            continue
          }
          throwIfAborted(signal)
          if (chunks.length === 0) {
            try {
              throwIfAborted(signal)
              await this.writeVectorFlags(doc, false, true)
              markSettled(doc, 'empty')
            } catch (error) {
              throwIfAborted(signal)
              await failDoc(doc, error)
            }
            continue
          }
          const docMeta = metaObject(doc.meta_json)
          const standaloneDirect =
            (doc.kind === 'image' || doc.kind === 'audio') && docMeta['directMultimodal'] === true
          if (standaloneDirect) {
            try {
              await this.embedAndUpsertChunks(doc, chunks, { signal })
              await this.scheduleInlineDirectAfterRebuild(kbId, doc)
              chunkTotal += chunks.length
              markSettled(doc, 'processed')
            } catch (error) {
              throwIfAborted(signal)
              await failDoc(doc, error)
            }
            continue
          }
          try {
            const strippedByChunkId = commentStrippedForDoc(doc, chunks)
            const rawTexts = await this.embeddingTextsForChunks(kbId, doc, chunks, strippedByChunkId)
            throwIfAborted(signal)
            if (rawTexts.length !== chunks.length) throw new Error('embedding text count mismatch')
            docStates.set(doc.id, {
              doc,
              totalChunks: chunks.length,
              upsertedChunks: 0,
              upsertedChunkIds: [],
              failed: false
            })
            for (let index = 0; index < chunks.length; index += 1) {
              const chunk = chunks[index]
              if (chunk === undefined) continue
              const text = clipText(rawTexts[index] ?? '', EMBED_TEXT_LIMIT_CHARS)
              if (
                current.length > 0 &&
                (current.length >= limits.chunks || currentChars + text.length > limits.chars)
              ) {
                await flush()
                if (fatalError !== undefined) break
              }
              current.push({ doc, chunk, text })
              currentChars += text.length
            }
          } catch (error) {
            throwIfAborted(signal)
            await failDoc(doc, error)
          }
        }
        await flush()
        closeQueue()
        await Promise.all(workers)
        if (fatalError !== undefined) throw fatalError
      } catch (error) {
        closeQueue()
        await Promise.all(workers)
        throw error
      }
      return { processed, failed, chunks: chunkTotal }
    })
  }

  async startRebuildIndexJob(kbId: string): Promise<KbJobStarted> {
    const trimmed = kbId.trim()
    const kb = this.effectiveKb(trimmed)
    if (kb === undefined) throw new InvalidArgumentError('knowledge base not found')
    const view = this.jobs.create({
      kind: 'rebuild_index',
      kbId: trimmed,
      title: `重建索引：${kb.name}`,
      run: async (ctx: KbJobContext): Promise<Record<string, unknown>> => {
        const result = await this.rebuildIndex(trimmed, {
          signal: ctx.signal,
          onProgress: (update) => {
            ctx.progress(update)
          }
        })
        return { ...result }
      }
    })
    return { jobId: view.id }
  }

  async startRebuildVectorsJob(kbId: string): Promise<KbJobStarted> {
    const trimmed = kbId.trim()
    const kb = this.effectiveKb(trimmed)
    if (kb === undefined) throw new InvalidArgumentError('knowledge base not found')
    const view = this.jobs.create({
      kind: 'rebuild_vectors',
      kbId: trimmed,
      title: `重建向量索引：${kb.name}`,
      run: async (ctx: KbJobContext): Promise<Record<string, unknown>> => {
        const failedItems: KbRebuildVectorFailure[] = []
        const result = await this.rebuildVectors(trimmed, {
          signal: ctx.signal,
          onProgress: (update) => {
            ctx.progress(update)
          },
          onFailure: (failure) => {
            if (failedItems.length < REBUILD_VECTOR_FAILURE_LIMIT) failedItems.push(failure)
            ctx.progress({ failedItem: failure })
          }
        })
        const payload: Record<string, unknown> = { ...result }
        if (failedItems.length > 0) payload['failedItems'] = failedItems
        return payload
      }
    })
    return { jobId: view.id }
  }

  /**
   * Write vector metadata without bumping `updated_at` or touching other document fields.
   * Re-reads the row so the committed object reflects the latest stored fields.
   */
  private async writeVectorMetaJson(doc: KbDocumentRow, metaJson: string): Promise<KbDocumentRow> {
    const latest = await this.store.getDocument(doc.id)
    const base = latest ?? doc
    const nextDoc: KbDocumentRow = { ...base, meta_json: metaJson }
    const saved = await this.store.upsertDocument(nextDoc)
    this.multimodalPendingScan = undefined
    this.setWarmCachedDoc(base.kb_id, saved)
    return saved
  }

  /** Persist `vectorIndexed`/`vectorPending` flags for a document and refresh a warm cache entry. */
  private async writeVectorFlags(doc: KbDocumentRow, indexed: boolean, onlyIfChanged: boolean): Promise<void> {
    const current = parseMetaJson(doc.meta_json)
    const hasPending = Object.hasOwn(current, 'vectorPending')
    if (onlyIfChanged && current['vectorIndexed'] === indexed && !hasPending) return
    const next: Record<string, unknown> = { ...current, vectorIndexed: indexed }
    delete next['vectorPending']
    await this.writeVectorMetaJson(doc, JSON.stringify(next))
  }

  /** Best-effort reset of vector flags after a rebuild failure; never throws. */
  private async resetVectorFlagsAfterFailure(doc: KbDocumentRow): Promise<void> {
    try {
      const current = parseMetaJson(doc.meta_json)
      const directStandalone =
        (doc.kind === 'image' || doc.kind === 'audio') &&
        !isInlineImageAsset(doc) &&
        current['directMultimodal'] === true
      const next: Record<string, unknown> = { ...current, vectorIndexed: false }
      delete next['vectorPending']
      if (directStandalone) next['multimodalEmbedPending'] = true
      await this.writeVectorMetaJson(doc, JSON.stringify(next))
      if (directStandalone) this.maybeScheduleMultimodalRecoveryNow()
    } catch (updateError) {
      const message = updateError instanceof Error ? updateError.message : String(updateError)
      this.warn(`failed to reset vector state for document ${doc.id}: ${message}`)
    }
  }

  /** Re-schedule the inline combined direct pass after a rebuild re-embedded only text. */
  private async scheduleInlineDirectAfterRebuild(kbId: string, doc: KbDocumentRow): Promise<void> {
    if (this.disposed || this.vector === undefined) return
    if (doc.kind === 'image' || doc.kind === 'audio') return
    if (!this.directMultimodalActive(kbId)) return
    if (await this.docHasDirectInlineChildren(doc.id)) this.scheduleInlineDirect(kbId, doc.id)
  }

  /**
   * Embed and upsert existing chunk rows in bounded batches, then commit vector meta.
   * Throws on embed/upsert/meta failure without resetting flags; callers handle recovery.
   */
  private async embedAndUpsertChunks(
    doc: KbDocumentRow,
    chunks: readonly KbChunkRow[],
    options: { signal?: AbortSignal | undefined } = {}
  ): Promise<void> {
    const signal = options.signal
    const vector = this.vector
    if (vector === undefined || !this.canEmbedTextForKb(doc.kb_id)) {
      throwIfAborted(signal)
      await this.writeVectorFlags(doc, false, true)
      return
    }
    if ((doc.kind === 'image' || doc.kind === 'audio') && metaObject(doc.meta_json)['directMultimodal'] === true) {
      const outcome = await this.buildStandaloneDirectItems(doc, chunks)
      if (!outcome.ok) throw new Error(outcome.message)
      throwIfAborted(signal)
      await vector.upsert(vectorNamespace(doc.kb_id), outcome.items)
      throwIfAborted(signal)
      await this.writeDocMetaNow(doc.kb_id, doc.id, (meta) => {
        meta['vectorIndexed'] = true
        delete meta['vectorPending']
        delete meta['multimodalEmbedPending']
        delete meta['multimodalPendingChunkIds']
        return true
      })
      this.vectorizedKbs.add(doc.kb_id)
      return
    }
    const namespace = vectorNamespace(doc.kb_id)
    const strippedByChunkId = commentStrippedForDoc(doc, chunks)
    const limits = this.rebuildVectorBatchLimits()
    const basePayload = buildVectorPayload(doc)
    let cursor = 0
    while (cursor < chunks.length) {
      throwIfAborted(signal)
      const batch: KbChunkRow[] = []
      let batchChars = 0
      while (cursor < chunks.length && batch.length < limits.chunks) {
        const chunk = chunks[cursor]
        if (chunk === undefined) {
          cursor += 1
          continue
        }
        const indexContent = strippedByChunkId.get(chunk.id) ?? chunk.content
        const length = clipText(chunkIndexTextFromContent(chunk.context_prefix, indexContent), EMBED_TEXT_LIMIT_CHARS).length
        if (batch.length > 0 && batchChars + length > limits.chars) break
        batch.push(chunk)
        batchChars += length
        cursor += 1
      }
      const rawTexts = await this.embeddingTextsForChunks(doc.kb_id, doc, batch, strippedByChunkId)
      throwIfAborted(signal)
      const texts = rawTexts.map((text) => clipText(text, EMBED_TEXT_LIMIT_CHARS))
      const embeddings = await this.embedTexts(texts, doc.kb_id, { role: 'document', title: doc.title })
      throwIfAborted(signal)
      const items: VectorItem[] = batch.map((chunk, index) => {
        const embedding = embeddings[index]
        if (embedding === undefined) throw new Error('missing embedding for chunk')
        return {
          id: vectorItemId(doc.kb_id, chunk.id),
          embedding,
          payload: buildTextVectorPayloadFrom(basePayload, doc, chunk)
        }
      })
      await vector.upsert(namespace, items)
    }
    throwIfAborted(signal)
    await this.writeVectorFlags(doc, true, false)
    this.vectorizedKbs.add(doc.kb_id)
  }

  // ---- retrieval ----------------------------------------------------------

  private async ensureKbIndex(kbId: string, options: { forWarmup?: boolean } = {}): Promise<KbIndexCache> {
    const cached = this.touchKbIndex(kbId)
    if (cached !== undefined) return cached
    const loading = this.loadingIndexes.get(kbId)
    if (loading !== undefined) return loading
    const forWarmup = options.forWarmup === true
    const holder: { promise: Promise<KbIndexCache> | undefined } = { promise: undefined }
    const load = async (): Promise<KbIndexCache> => {
      build: for (;;) {
        const startedAt = performance.now()
        const version = this.cacheVersions.get(kbId) ?? 0
        const docs = await this.store.listDocuments(kbId)
        const chunks = await this.store.listChunksForKb(kbId)
        const docsMap = new Map<string, KbDocumentRow>()
        for (const doc of docs) if (doc.kb_id === kbId) docsMap.set(doc.id, doc)
        const childById = new Map<string, KbDocumentRow>()
        for (const doc of docsMap.values()) {
          if (doc.kind === 'image') childById.set(doc.id, doc)
        }
        const validChunks = chunks.filter((chunk) => chunk.kb_id === kbId && docsMap.has(chunk.doc_id))
        const indexContents = commentStrippedForChunks(validChunks, docsMap)
        const anchors = anchorsForChunks(validChunks, childById, indexContents)
        const index = new Bm25Index()
        const chunksMap = new Map<string, KbChunkRow>()
        let builtChunks = 0
        for (const chunk of validChunks) {
          if (isSeparatorOnlyText(chunk.content)) continue
          chunksMap.set(chunk.id, chunk)
          index.add({
            id: chunk.id,
            docId: chunk.doc_id,
            text: fusedChunkText(
              chunk,
              anchors.get(anchorKeyOf(chunk.doc_id, chunk.chunk_index)),
              indexContents.get(chunk.id) ?? chunk.content
            )
          })
          builtChunks += 1
          if (builtChunks % 250 === 0) {
            await new Promise<void>((resolve) => setImmediate(resolve))
            if (this.disposed) {
              return {
                index,
                chunks: chunksMap,
                docs: docsMap,
                anchors,
                indexContents,
                buildMs: Math.max(0, performance.now() - startedAt)
              }
            }
            if ((this.cacheVersions.get(kbId) ?? 0) !== version) continue build
          }
        }
        const buildMs = Math.max(0, performance.now() - startedAt)
        const cache: KbIndexCache = { index, chunks: chunksMap, docs: docsMap, anchors, indexContents, buildMs }
        if (this.disposed) return cache
        if (this.loadingIndexes.get(kbId) !== holder.promise) return cache
        if ((this.cacheVersions.get(kbId) ?? 0) !== version) continue
        // Idle warmup must stop at the budget instead of evicting previously warmed KBs.
        if (forWarmup && this.wouldExceedCacheBudget(kbId, cache.chunks.size)) return cache
        this.storeKbIndex(kbId, cache)
        return cache
      }
    }
    const promise = load().finally(() => {
      if (this.loadingIndexes.get(kbId) === holder.promise) this.loadingIndexes.delete(kbId)
    })
    holder.promise = promise
    this.loadingIndexes.set(kbId, promise)
    return promise
  }

  private async ensureLexicalWarm(kbId: string): Promise<void> {
    if (this.disposed || this.indexCache.has(kbId)) return
    try {
      await this.ensureKbIndex(kbId)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.warn(`failed to warm lexical index for ${kbId}: ${message}`)
    }
  }

  private scheduleWarmKbIndex(kbId: string): void {
    if (this.disposed || this.warming.has(kbId)) return
    const holder: { task: Promise<void> | undefined } = { task: undefined }
    const task = this.ensureKbIndex(kbId).then(
      () => undefined,
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        this.warn(`background lexical warm failed for ${kbId}: ${message}`)
      }
    ).finally(() => {
      if (this.warming.get(kbId) === holder.task) this.warming.delete(kbId)
    })
    holder.task = task
    this.warming.set(kbId, task)
  }

  /** Idle background warmup of known KB lexical indexes; bounded, dispose-safe, never throws. */
  scheduleIdleWarmup(): void {
    if (this.disposed || this.warmupHandle !== undefined) return
    this.warmupHandle = setImmediate(() => {
      this.warmupHandle = undefined
      if (this.disposed) return
      const run = async (): Promise<void> => {
        const kbIds = this.effectiveKbs().map((kb) => kb.id)
        for (const kbId of kbIds) {
          if (this.disposed) return
          if (this.indexCache.has(kbId)) continue
          if (this.indexCache.size >= this.maxCachedKbIndexes) break
          if (this.cachedTotalChunks() >= this.maxCachedTotalChunks) break
          let loadFailed = false
          try {
            await this.ensureKbIndex(kbId, { forWarmup: true })
          } catch (error) {
            if (this.disposed) return
            loadFailed = true
            const message = error instanceof Error ? error.message : String(error)
            this.warn(`idle lexical warm failed for ${kbId}: ${message}`)
          }
          if (this.disposed) return
          // Budget would have been exceeded: stop prewarming instead of self-evicting.
          // A single KB load failure is skipped; the loop continues within budget.
          if (!loadFailed && !this.indexCache.has(kbId)) break
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
      }
      run().then(
        () => undefined,
        (error: unknown) => {
          if (this.disposed) return
          const message = error instanceof Error ? error.message : String(error)
          this.warn(`idle lexical warmup failed: ${message}`)
        }
      )
    })
    this.warmupHandle.unref()
  }

  private normalizeAsOf(asOfDate: string | null | undefined): string | undefined {
    if (asOfDate === undefined || asOfDate === null || asOfDate === '') return undefined
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(asOfDate)) {
      throw new InvalidArgumentError('as_of_date must be YYYY-MM-DD')
    }
    return asOfDate
  }

  async probe(kbId: string, query: string, options: KbProbeOptions = {}): Promise<KbProbeResult> {
    const guarded = guardQuery(query)
    if (guarded.terms.length === 0) {
      return {
        matched: false,
        score: 0,
        terms: [],
        matchedTerms: 0,
        hitCount: 0,
        state: 'ready',
        reason: 'empty_query'
      }
    }
    const asOf = this.normalizeAsOf(options.asOfDate)
    const filter = normalizeDocFilter(options)
    if (filterStopTerms(guarded.terms).length === 0) {
      return {
        matched: false,
        score: 0,
        terms: guarded.terms,
        matchedTerms: 0,
        hitCount: 0,
        state: 'ready',
        reason: 'low_signal_query'
      }
    }
    const cache = this.touchKbIndex(kbId)
    if (cache === undefined) {
      // Cold probe never waits for a full-corpus scan or vector/embed I/O; warm in background.
      this.scheduleWarmKbIndex(kbId)
      return {
        matched: false,
        score: 0,
        terms: guarded.terms,
        matchedTerms: 0,
        hitCount: 0,
        state: 'warming'
      }
    }
    const acceptProbeHit = (hit: Bm25Hit): boolean => {
      const chunk = cache.chunks.get(hit.id)
      if (chunk === undefined) return false
      const doc = cache.docs.get(chunk.doc_id)
      if (doc === undefined) return false
      if (!docMatchesFilter(doc, filter)) return false
      return isWithinValidity(doc.effective_from, doc.effective_until, asOf)
    }
    const { plan, hits } = cache.index.probeSearch(guarded.text, PROBE_HIT_LIMIT, acceptProbeHit)
    if (plan.lowSignal) {
      return {
        matched: false,
        score: 0,
        terms: plan.terms,
        matchedTerms: 0,
        hitCount: 0,
        state: 'ready',
        reason: 'low_signal_query'
      }
    }
    let best: { score: number; matchedTerms: number } | undefined
    let hitCount = 0
    for (const hit of hits) {
      if (!probeHitAccepted(plan, hit)) continue
      const chunk = cache.chunks.get(hit.id)
      if (chunk === undefined) continue
      const doc = cache.docs.get(chunk.doc_id)
      if (doc === undefined) continue
      if (!docMatchesFilter(doc, filter)) continue
      if (!isWithinValidity(doc.effective_from, doc.effective_until, asOf)) continue
      hitCount += 1
      if (best === undefined) best = { score: hit.score, matchedTerms: hit.matchedTerms }
    }
    if (best === undefined) {
      return {
        matched: false,
        score: 0,
        terms: plan.terms,
        matchedTerms: 0,
        hitCount: 0,
        state: 'ready'
      }
    }
    return {
      matched: true,
      score: best.score,
      terms: plan.terms,
      matchedTerms: best.matchedTerms,
      hitCount,
      state: 'ready'
    }
  }

  /** Cross-KB probe over at most eight de-duplicated KBs; never blocks on cold indexes. */
  async probeMulti(kbIds: readonly string[], query: string, options: KbProbeOptions = {}): Promise<KbProbeMultiResult> {
    const ids = dedupeKbIds(kbIds)
    const guarded = guardQuery(query)
    if (guarded.terms.length === 0) {
      return {
        query: '',
        terms: [],
        matched: false,
        matched_kb_ids: [],
        results: ids.map((kbId): KbProbeMultiResultItem => ({
          kbId,
          state: 'ready',
          matched: false,
          score: 0,
          matchedTerms: 0,
          hitCount: 0,
          reason: 'empty_query'
        })),
        warming_kb_ids: [],
        state: 'ready'
      }
    }
    const probed = await Promise.all(
      ids.map(async (kbId) => ({ kbId, result: await this.probe(kbId, query, options) }))
    )
    const results: KbProbeMultiResultItem[] = probed.map(({ kbId, result }): KbProbeMultiResultItem => ({
      kbId,
      state: result.state,
      matched: result.matched,
      score: result.score,
      matchedTerms: result.matchedTerms,
      hitCount: result.hitCount,
      ...(result.reason === undefined ? {} : { reason: result.reason })
    }))
    const matchedKbIds: string[] = []
    const warmingKbIds: string[] = []
    let best: { kbId: string; score: number; matchedTerms: number; hitCount: number } | undefined
    for (const item of results) {
      if (item.state === 'warming') warmingKbIds.push(item.kbId)
      if (!item.matched) continue
      matchedKbIds.push(item.kbId)
      if (best === undefined || item.score > best.score) {
        best = { kbId: item.kbId, score: item.score, matchedTerms: item.matchedTerms, hitCount: item.hitCount }
      }
    }
    const terms = probed[0]?.result.terms ?? guarded.terms
    return {
      query: guarded.text,
      terms,
      matched: matchedKbIds.length > 0,
      matched_kb_ids: matchedKbIds,
      ...(best === undefined ? {} : { best }),
      results,
      warming_kb_ids: warmingKbIds,
      state: warmingKbIds.length > 0 ? 'warming' : 'ready'
    }
  }

  private effectiveEmbeddingModel(kbId: string): string {
    const kbModel = this.findKb(kbId)?.embeddingModel?.trim()
    return kbModel !== undefined && kbModel !== '' ? kbModel : this.defaultKbEmbeddingModel()
  }

  private async retrieveKbCandidates(request: KbRetrievalRequest): Promise<KbRetrievalResult> {
    const candidateLimit = Math.max(1, Math.trunc(request.candidateLimit))
    const poolLimit = Math.max(0, Math.trunc(request.poolLimit))
    const { cache, guarded, asOf, filter, kbId } = request

    const bm25StartedAt = performance.now()
    const bm25Hits = cache.index.search(guarded.text, candidateLimit * 2)
    const bm25Candidates = bm25Hits.filter((hit) => {
      const chunk = cache.chunks.get(hit.id)
      if (chunk === undefined) return false
      const doc = cache.docs.get(chunk.doc_id)
      if (doc === undefined) return false
      return docMatchesFilter(doc, filter) && isWithinValidity(doc.effective_from, doc.effective_until, asOf)
    })
    const bm25Ids = bm25Candidates.slice(0, candidateLimit).map((hit) => hit.id)
    const bm25Info = new Map<string, { rank: number; score: number; matchedTerms: number }>()
    bm25Candidates.slice(0, candidateLimit).forEach((hit, index) => {
      bm25Info.set(hit.id, { rank: index + 1, score: hit.score, matchedTerms: hit.matchedTerms })
    })
    const bm25Ms = performance.now() - bm25StartedAt

    let degraded = false
    let embedMs = 0
    let vectorMs = 0
    const vectorIds: string[] = []
    const vectorInfo = new Map<string, { rank: number; score: number; payloadMatchSource: unknown }>()
    if (request.mode !== 'keyword') {
      if (request.embedFailed === true || this.vector === undefined || !this.canEmbedTextForKb(kbId)) {
        degraded = true
      } else {
        try {
          let queryEmbedding = request.queryEmbedding
          if (queryEmbedding === undefined) {
            const embedStartedAt = performance.now()
            try {
              const embeddings = await this.embedTexts([guarded.text], kbId, { role: 'query' })
              queryEmbedding = embeddings[0]
              if (queryEmbedding === undefined) throw new Error('missing query embedding')
            } finally {
              embedMs += performance.now() - embedStartedAt
            }
          }
          const vectorStartedAt = performance.now()
          try {
            const filterActive =
              asOf !== undefined ||
              filter.kind !== undefined ||
              filter.folder !== undefined ||
              (filter.tags !== undefined && filter.tags.length > 0)
            const baseTopK = Math.min(VECTOR_SEARCH_TOPK_MAX, candidateLimit + VECTOR_SEARCH_OVERFETCH)
            const topK = filterActive
              ? Math.min(VECTOR_SEARCH_TOPK_MAX, Math.max(baseTopK, candidateLimit * 3))
              : baseTopK
            // Legacy vectors may only carry `docId`; always judge against the loaded
            // current doc row so old vectors filter correctly without re-embedding.
            const nativeFilter = filterActive
              ? (payload: unknown): boolean => {
                  if (!isRecord(payload)) return false
                  const docId = payload['docId']
                  if (typeof docId !== 'string' || docId === '') return false
                  const doc = cache.docs.get(docId)
                  if (doc === undefined) return false
                  return docMatchesFilter(doc, filter) && isWithinValidity(doc.effective_from, doc.effective_until, asOf)
                }
              : undefined
            const rawHits: readonly VectorHit[] = await this.vector.search(
              vectorNamespace(kbId),
              queryEmbedding,
              { topK, ...(nativeFilter === undefined ? {} : { filter: nativeFilter }) }
            )
            const ordered = orderCosineAscending(rawHits)
            const seen = new Set<string>()
            for (const hit of ordered) {
              const chunkId = chunkIdFromVectorId(kbId, hit.id)
              if (chunkId === undefined || seen.has(chunkId)) continue
              const chunk = cache.chunks.get(chunkId)
              if (chunk === undefined) {
                this.noteOrphanVector(kbId, chunkId)
                continue
              }
              const doc = cache.docs.get(chunk.doc_id)
              if (doc === undefined) {
                this.noteOrphanVector(kbId, chunkId)
                continue
              }
              if (!docMatchesFilter(doc, filter)) continue
              if (!isWithinValidity(doc.effective_from, doc.effective_until, asOf)) continue
              seen.add(chunkId)
              vectorIds.push(chunkId)
              const payload = isRecord(hit.payload) ? hit.payload : undefined
              vectorInfo.set(chunkId, {
                rank: vectorIds.length,
                score: hit.score,
                payloadMatchSource: payload === undefined ? undefined : payload['matchSource']
              })
              if (vectorIds.length >= candidateLimit) break
            }
          } finally {
            vectorMs += performance.now() - vectorStartedAt
          }
        } catch (error) {
          degraded = true
          const message = error instanceof Error ? error.message : String(error)
          this.warn(`hybrid search degraded to BM25: ${message}`)
        }
      }
    }

    const fused = rrfFuse(request.mode === 'keyword' ? [bm25Ids] : [bm25Ids, vectorIds])
    const candidates: KbCandidateHit[] = []
    for (const entry of fused) {
      if (candidates.length >= poolLimit) break
      const chunk = cache.chunks.get(entry.id)
      if (chunk === undefined) continue
      const doc = cache.docs.get(chunk.doc_id)
      if (doc === undefined) continue
      if (!docMatchesFilter(doc, filter)) continue
      if (!isWithinValidity(doc.effective_from, doc.effective_until, asOf)) continue
      const bm25 = bm25Info.get(entry.id)
      const vec = vectorInfo.get(entry.id)
      const stripped = stripImagePlaceholders(
        cache.indexContents.get(chunk.id) ?? chunk.content
      ).trim()
      const anchor = cache.anchors.get(anchorKeyOf(doc.id, chunk.chunk_index))
      const note = anchor?.note ?? ''
      let fusedBody = stripped
      if (note !== '') fusedBody = stripped === '' ? note : `${stripped}\n${note}`
      const standaloneAsset = (doc.kind === 'image' || doc.kind === 'audio') && !isInlineImageAsset(doc)
      const pureVisual = isPureMultimodalDoc(doc, vec?.payloadMatchSource)
      const needsTranscribe = isUntranscribedDirectMedia(doc) || pureVisual
      let matchSource: KbHitMatchSource | undefined
      if (vec !== undefined && vec.payloadMatchSource === 'multimodal_vector') matchSource = 'multimodal_vector'
      else if (bm25 !== undefined && vec !== undefined) matchSource = 'hybrid'
      else if (bm25 !== undefined) matchSource = 'lexical'
      else if (vec !== undefined) matchSource = 'vector'
      const hit: KbSearchHit = {
        chunkId: chunk.id,
        docId: doc.id,
        kbId: doc.kb_id,
        title: doc.title,
        docKind: doc.kind,
        ...(standaloneAsset ? { assetUrl: this.assetUrl(doc.kb_id, doc.id) } : {}),
        ...(anchor !== undefined && anchor.assetIds.length > 0 ? { assetIds: [...anchor.assetIds] } : {}),
        docDate: doc.doc_date,
        effectiveFrom: doc.effective_from,
        effectiveUntil: doc.effective_until,
        chunkIndex: chunk.chunk_index,
        sectionTitle: chunk.section_title,
        headingPath: chunk.heading_path,
        headingLevel: chunk.heading_level,
        pageNo: chunk.page_no,
        snippet: hitSnippet(stripped, anchor),
        bm25Score: bm25?.score ?? null,
        bm25Rank: bm25?.rank ?? null,
        bm25MatchedTerms: bm25?.matchedTerms ?? null,
        vectorScore: vec?.score ?? null,
        vectorRank: vec?.rank ?? null,
        rrfScore: entry.rrf,
        degraded,
        ...(matchSource === undefined ? {} : { matchSource }),
        ...(needsTranscribe ? { needsTranscribe: true } : {})
      }
      candidates.push({ hit, rerankText: clipText(fusedBody, this.rerankConfig.maxDocChars), pureVisual })
    }
    return {
      candidates,
      degraded,
      timings: { bm25Ms, embedMs, vectorMs },
      counts: { bm25: bm25Ids.length, vector: vectorIds.length, fused: fused.length }
    }
  }

  private noteOrphanVector(kbId: string, chunkId: string): void {
    if (this.disposed) return
    let suspects = this.orphanSuspects.get(kbId)
    if (suspects === undefined) {
      if (this.orphanSuspects.size >= ORPHAN_SUSPECT_MAX_KBS) return
      suspects = new Set()
      this.orphanSuspects.set(kbId, suspects)
    }
    if (!suspects.has(chunkId)) {
      if (suspects.size >= ORPHAN_SUSPECT_MAX_PER_KB) return
      suspects.add(chunkId)
    }
    this.scheduleOrphanGc()
  }

  private scheduleOrphanGc(): void {
    if (this.disposed || this.orphanTimer !== undefined || this.orphanGcRunning) return
    this.orphanTimer = setTimeout(() => {
      this.orphanTimer = undefined
      this.startOrphanGc()
    }, ORPHAN_GC_DELAY_MS)
    this.orphanTimer.unref()
  }

  private startOrphanGc(): void {
    if (this.disposed || this.orphanGcRunning) return
    this.orphanGcRunning = true
    this.flushOrphanVectors()
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        this.warn(`orphan vector cleanup failed: ${message}`)
      })
      .finally(() => {
        this.orphanGcRunning = false
        if (!this.disposed && this.orphanSuspects.size > 0) this.scheduleOrphanGc()
      })
  }

  private async flushOrphanVectors(): Promise<void> {
    if (this.disposed) return
    const pending = this.orphanSuspects
    this.orphanSuspects = new Map()
    for (const [kbId, chunkIds] of pending) {
      if (this.disposed) return
      const confirmed: string[] = []
      for (const chunkId of chunkIds) {
        if (this.disposed) return
        try {
          const chunk = await this.store.getChunk(chunkId)
          if (chunk === undefined) confirmed.push(chunkId)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          this.warn(`orphan vector check failed for ${kbId}: ${message}`)
        }
      }
      if (confirmed.length > 0 && !this.disposed) {
        await this.removeVectorsSafely(kbId, confirmed)
      }
    }
  }

  private async embedQueryMedia(
    queryImage: KbEmbedMedia | undefined,
    queryAudio: KbEmbedMedia | undefined
  ): Promise<
    | { ok: true; vector: number[] }
    | { ok: false; offline: boolean; code: KbMultimodalQueryCode; message: string }
  > {
    try {
      let input: KbEmbedInput
      if (queryImage !== undefined) input = { image: queryImage }
      else if (queryAudio !== undefined) input = { audio: queryAudio }
      else {
        return {
          ok: false,
          offline: false,
          code: 'multimodal_query_unsupported',
          message: MULTIMODAL_QUERY_UNSUPPORTED_MESSAGE
        }
      }
      return { ok: true, vector: await this.eg2Router.embedMultimodal(input) }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (isNodeBOfflineError(error)) {
        return { ok: false, offline: true, code: 'multimodal_query_node_offline', message }
      }
      this.warn(`multimodal query embedding failed: ${message}`)
      return { ok: false, offline: false, code: 'multimodal_query_unsupported', message }
    }
  }

  private async transcribeQueryMedia(
    queryImage: KbEmbedMedia | undefined,
    queryAudio: KbEmbedMedia | undefined
  ): Promise<{ attempted: boolean; ok: boolean; text: string }> {
    if (queryImage !== undefined) {
      if (this.visionFn === undefined) return { attempted: false, ok: false, text: '' }
      try {
        const output = await this.visionFn({
          bytes: queryImage.bytes,
          mimeType: queryImage.mime,
          fileName: 'query-image',
          model: this.settings.visionModel || '@vision',
          prompt: VISION_PROMPT
        })
        const parsed = parseVisionOutputText(typeof output.text === 'string' ? output.text : '')
        const combined = [parsed.description.trim(), (parsed.ocrText ?? '').trim()]
          .filter((part) => part !== '')
          .join('\n')
        const text = redactSecrets(combined).text.trim()
        return { attempted: true, ok: text !== '', text }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.warn(`query image transcription failed for offline multimodal fallback: ${message}`)
        return { attempted: true, ok: false, text: '' }
      }
    }
    if (queryAudio !== undefined) {
      if (this.listenFn === undefined) return { attempted: false, ok: false, text: '' }
      try {
        const output = await this.listenFn({
          bytes: queryAudio.bytes,
          mimeType: queryAudio.mime,
          fileName: 'query-audio',
          model: this.settings.listenModel || '@listen'
        })
        const text = redactSecrets(typeof output.text === 'string' ? output.text : '').text.trim()
        return { attempted: true, ok: text !== '', text }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.warn(`query audio transcription failed for offline multimodal fallback: ${message}`)
        return { attempted: true, ok: false, text: '' }
      }
    }
    return { attempted: false, ok: false, text: '' }
  }

  private splitGuardedVisuals(candidates: readonly KbCandidateHit[]): {
    textCandidates: KbCandidateHit[]
    visualHits: KbSearchHit[]
  } {
    const textCandidates: KbCandidateHit[] = []
    const rawVisuals: KbSearchHit[] = []
    const maxDistance = this.settings.eg2MultimodalDistanceThreshold
    const directVisualsEnabled = this.settings.vectorEngineMode === 'eg2'
    for (const candidate of candidates) {
      if (candidate.pureVisual && !directVisualsEnabled) continue
      if (!candidate.pureVisual || candidate.hit.vectorRank === null) {
        textCandidates.push(candidate)
        continue
      }
      const score = candidate.hit.vectorScore
      if (score === null || score > maxDistance) continue
      rawVisuals.push(candidate.hit)
    }
    rawVisuals.sort(
      (left, right) =>
        (left.vectorScore ?? Number.POSITIVE_INFINITY) - (right.vectorScore ?? Number.POSITIVE_INFINITY) ||
        compareCanonicalHits(left, right)
    )
    const visualHits: KbSearchHit[] = []
    const seenDocs = new Set<string>()
    const seenChunks = new Set<string>()
    for (const hit of rawVisuals) {
      if (seenDocs.has(hit.docId) || seenChunks.has(hit.chunkId)) continue
      seenDocs.add(hit.docId)
      seenChunks.add(hit.chunkId)
      visualHits.push(hit)
      if (visualHits.length >= this.settings.eg2MultimodalMaxSlots) break
    }
    return { textCandidates, visualHits }
  }

  private mergeVisualHits(
    textHits: readonly KbSearchHit[],
    visualHits: readonly KbSearchHit[],
    k: number
  ): KbSearchHit[] {
    const out: KbSearchHit[] = []
    const seenDocs = new Set<string>()
    const seenChunks = new Set<string>()
    for (const hit of textHits) {
      if (out.length >= k) break
      if (seenChunks.has(hit.chunkId)) continue
      seenChunks.add(hit.chunkId)
      seenDocs.add(hit.docId)
      out.push(hit)
    }
    for (const hit of visualHits) {
      if (out.length >= k) break
      if (seenDocs.has(hit.docId) || seenChunks.has(hit.chunkId)) continue
      seenDocs.add(hit.docId)
      seenChunks.add(hit.chunkId)
      out.push(hit)
    }
    return out
  }

  private async executeSingleSearch(
    kbId: string,
    cache: KbIndexCache,
    guarded: GuardedQuery,
    options: {
      requestedMode: 'hybrid' | 'keyword'
      asOf: string | undefined
      filter: KbDocFilter
      k: number
      rerank: boolean | undefined
      queryEmbedding?: readonly number[] | undefined
      forceHybrid?: boolean | undefined
    }
  ): Promise<KbSingleSearchOutcome> {
    const hasQueryEmbedding = options.queryEmbedding !== undefined
    const mode: 'hybrid' | 'keyword' =
      (options.requestedMode === 'hybrid' || options.forceHybrid === true) &&
      (this.kbCacheHasVectors(cache) || hasQueryEmbedding)
        ? 'hybrid'
        : 'keyword'
    const visualReserve =
      this.settings.vectorEngineMode === 'eg2'
        ? this.settings.eg2MultimodalMaxSlots
        : 0
    const plan = this.reranker.plan(options.k, mode, options.rerank)
    const candidateLimit = Math.min(
      SEARCH_CANDIDATE_CAP,
      Math.max(options.k * SEARCH_CANDIDATE_MULTIPLIER, SEARCH_MIN_CANDIDATES, plan.enabled ? plan.matchCount : 0) +
        visualReserve
    )
    const poolLimit = Math.min(SEARCH_CANDIDATE_CAP, (plan.enabled ? plan.matchCount : options.k) + visualReserve)
    const retrieved = await this.retrieveKbCandidates({
      kbId,
      cache,
      guarded,
      asOf: options.asOf,
      filter: options.filter,
      mode,
      candidateLimit,
      poolLimit,
      ...(options.queryEmbedding === undefined ? {} : { queryEmbedding: options.queryEmbedding })
    })
    const split = this.splitGuardedVisuals(retrieved.candidates)
    let textHits = split.textCandidates.slice(0, options.k).map((candidate) => candidate.hit)
    let rerankMs = 0
    let rerankDegraded = plan.rerank_degraded === true
    let rerankReason = rerankDegraded ? (plan.rerank_reason ?? 'degraded') : undefined
    if (plan.enabled && guarded.text !== '' && split.textCandidates.length > 0) {
      const rerankInput: KbRerankCandidate[] = split.textCandidates.map((candidate) => ({
        ...candidate.hit,
        content: candidate.rerankText
      }))
      const rerankStartedAt = performance.now()
      const applied = await this.reranker.apply(guarded.text, rerankInput, options.k, plan)
      rerankMs = performance.now() - rerankStartedAt
      if (applied.meta.reranked) textHits = remapRerankedHits(split.textCandidates, applied.hits)
      if (applied.meta.rerank_degraded === true) {
        rerankDegraded = true
        rerankReason = applied.meta.rerank_reason ?? 'degraded'
      }
    }
    return {
      hits: this.mergeVisualHits(textHits, split.visualHits, options.k),
      mode,
      degraded: retrieved.degraded,
      ...(rerankDegraded ? { rerankDegraded: true } : {}),
      ...(rerankReason === undefined ? {} : { rerankReason }),
      timings: { ...retrieved.timings, rerankMs },
      counts: retrieved.counts
    }
  }

  private singleSearchDiagnostics(
    result: KbSingleSearchOutcome,
    params: { startedAt: number; indexLoadMs: number; extraEmbedMs?: number | undefined }
  ): KbSearchDiagnostics {
    return buildSearchDiagnostics({
      startedAt: params.startedAt,
      indexLoadMs: params.indexLoadMs,
      timings: {
        bm25Ms: result.timings.bm25Ms,
        embedMs: result.timings.embedMs + (params.extraEmbedMs ?? 0),
        vectorMs: result.timings.vectorMs,
        rerankMs: result.timings.rerankMs
      },
      counts: result.counts,
      returned: result.hits.length,
      ...(result.rerankDegraded === undefined ? {} : { rerankDegraded: result.rerankDegraded }),
      ...(result.rerankReason === undefined ? {} : { rerankReason: result.rerankReason })
    })
  }

  private async searchWithMedia(
    input: KbSearchInput,
    queryImage: KbEmbedMedia | undefined,
    queryAudio: KbEmbedMedia | undefined,
    startedAt: number
  ): Promise<KbSearchResult> {
    await this.ensureSettingsLoaded()
    const kbId = input.kbId.trim()
    const requestedMode: 'hybrid' | 'keyword' = input.mode === 'keyword' ? 'keyword' : 'hybrid'
    const asOf = this.normalizeAsOf(input.asOfDate)
    const filter = normalizeDocFilter(input)
    const guarded = guardQuery(typeof input.query === 'string' ? input.query : '')
    const k = clampSearchK(input.k)
    if (this.settings.vectorEngineMode === 'framework') {
      const transcribed = await this.transcribeQueryMedia(queryImage, queryAudio)
      if (!transcribed.attempted) {
        return {
          kbId,
          query: guarded.text,
          terms: guarded.terms,
          mode: requestedMode,
          degraded: false,
          hits: [],
          multimodal: {
            mode: 'multimodal',
            code: 'multimodal_query_unsupported',
            message: MULTIMODAL_QUERY_UNSUPPORTED_MESSAGE
          }
        }
      }
      const fallbackGuarded = guardQuery(transcribed.text)
      if (!transcribed.ok || fallbackGuarded.terms.length === 0) {
        return {
          kbId,
          query: transcribed.text,
          terms: fallbackGuarded.terms,
          mode: requestedMode,
          degraded: false,
          hits: [],
          multimodal: {
            mode: 'text_fallback',
            code: 'multimodal_query_vision_failed',
            message: MULTIMODAL_QUERY_VISION_FAILED_MESSAGE
          }
        }
      }
      const indexLoadStartedAt = performance.now()
      const cache = await this.ensureKbIndex(kbId)
      const indexLoadMs = performance.now() - indexLoadStartedAt
      const result = await this.executeSingleSearch(kbId, cache, fallbackGuarded, {
        requestedMode,
        asOf,
        filter,
        k,
        rerank: input.rerank
      })
      return {
        kbId,
        query: fallbackGuarded.text,
        terms: fallbackGuarded.terms,
        mode: result.mode,
        degraded: result.degraded,
        ...(result.degraded ? { reason: 'embed_unavailable' as const } : {}),
        hits: result.hits,
        multimodal: { mode: 'text_fallback' },
        diagnostics: this.singleSearchDiagnostics(result, { startedAt, indexLoadMs })
      }
    }
    const indexLoadStartedAt = performance.now()
    const cache = await this.ensureKbIndex(kbId)
    const indexLoadMs = performance.now() - indexLoadStartedAt
    const mediaStartedAt = performance.now()
    const media = await this.embedQueryMedia(queryImage, queryAudio)
    const mediaEmbedMs = performance.now() - mediaStartedAt
    if (media.ok) {
      const result = await this.executeSingleSearch(kbId, cache, guarded, {
        requestedMode,
        asOf,
        filter,
        k,
        rerank: input.rerank,
        queryEmbedding: media.vector,
        forceHybrid: true
      })
      return {
        kbId,
        query: guarded.text,
        terms: guarded.terms,
        mode: result.mode,
        degraded: result.degraded,
        ...(result.degraded ? { reason: 'embed_unavailable' as const } : {}),
        hits: result.hits,
        multimodal: { mode: 'multimodal' },
        diagnostics: this.singleSearchDiagnostics(result, {
          startedAt,
          indexLoadMs,
          extraEmbedMs: mediaEmbedMs
        })
      }
    }
    if (!media.offline) {
      return {
        kbId,
        query: guarded.text,
        terms: guarded.terms,
        mode: requestedMode,
        degraded: false,
        hits: [],
        multimodal: {
          mode: 'multimodal',
          code: media.code,
          message: MULTIMODAL_QUERY_UNSUPPORTED_MESSAGE
        }
      }
    }
    if (!this.settings.eg2FallbackTranscribeOnOffline) {
      return {
        kbId,
        query: guarded.text,
        terms: guarded.terms,
        mode: requestedMode,
        degraded: false,
        hits: [],
        multimodal: {
          mode: 'multimodal',
          code: 'multimodal_query_node_offline',
          message: MULTIMODAL_QUERY_OFFLINE_MESSAGE
        }
      }
    }
    const transcribed = await this.transcribeQueryMedia(queryImage, queryAudio)
    if (!transcribed.attempted) {
      return {
        kbId,
        query: guarded.text,
        terms: guarded.terms,
        mode: requestedMode,
        degraded: false,
        hits: [],
        multimodal: {
          mode: 'multimodal',
          code: 'multimodal_query_node_offline',
          message: MULTIMODAL_QUERY_OFFLINE_MESSAGE
        }
      }
    }
    if (!transcribed.ok) {
      return {
        kbId,
        query: guarded.text,
        terms: guarded.terms,
        mode: requestedMode,
        degraded: false,
        hits: [],
        multimodal: {
          mode: 'text_fallback',
          code: 'multimodal_query_vision_failed',
          message: MULTIMODAL_QUERY_VISION_FAILED_MESSAGE
        }
      }
    }
    const fallbackGuarded = guardQuery(transcribed.text)
    if (fallbackGuarded.terms.length === 0) {
      return {
        kbId,
        query: transcribed.text,
        terms: [],
        mode: requestedMode,
        degraded: false,
        hits: [],
        multimodal: {
          mode: 'text_fallback',
          code: 'multimodal_query_vision_failed',
          message: MULTIMODAL_QUERY_VISION_FAILED_MESSAGE
        }
      }
    }
    const result = await this.executeSingleSearch(kbId, cache, fallbackGuarded, {
      requestedMode,
      asOf,
      filter,
      k,
      rerank: input.rerank
    })
    return {
      kbId,
      query: fallbackGuarded.text,
      terms: fallbackGuarded.terms,
      mode: result.mode,
      degraded: result.degraded,
      ...(result.degraded ? { reason: 'embed_unavailable' as const } : {}),
      hits: result.hits,
      multimodal: { mode: 'text_fallback' },
      diagnostics: this.singleSearchDiagnostics(result, {
        startedAt,
        indexLoadMs,
        extraEmbedMs: mediaEmbedMs
      })
    }
  }

  async search(input: KbSearchInput): Promise<KbSearchResult> {
    const startedAt = performance.now()
    const kbId = input.kbId.trim()
    const requestedMode: 'hybrid' | 'keyword' = input.mode === 'keyword' ? 'keyword' : 'hybrid'
    const asOf = this.normalizeAsOf(input.asOfDate)
    const filter = normalizeDocFilter(input)
    const queryImage = validateQueryMedia(input.queryImage, 'queryImage')
    const queryAudio = validateQueryMedia(input.queryAudio, 'queryAudio')
    if (queryImage !== undefined && queryAudio !== undefined) {
      throw new InvalidArgumentError('queryImage and queryAudio cannot be combined')
    }
    if (queryImage !== undefined || queryAudio !== undefined) {
      return this.searchWithMedia(input, queryImage, queryAudio, startedAt)
    }
    const guarded = guardQuery(typeof input.query === 'string' ? input.query : '')
    const k = clampSearchK(input.k)
    if (guarded.terms.length === 0) {
      return {
        kbId,
        query: '',
        terms: [],
        mode: requestedMode,
        degraded: false,
        reason: 'empty_query',
        hits: []
      }
    }
    const indexLoadStartedAt = performance.now()
    const cache = await this.ensureKbIndex(kbId)
    const indexLoadMs = performance.now() - indexLoadStartedAt
    const result = await this.executeSingleSearch(kbId, cache, guarded, {
      requestedMode,
      asOf,
      filter,
      k,
      rerank: input.rerank
    })
    const diagnostics = this.singleSearchDiagnostics(result, { startedAt, indexLoadMs })
    if (result.degraded) {
      return {
        kbId,
        query: guarded.text,
        terms: guarded.terms,
        mode: result.mode,
        degraded: true,
        reason: 'embed_unavailable',
        hits: result.hits,
        diagnostics
      }
    }
    return {
      kbId,
      query: guarded.text,
      terms: guarded.terms,
      mode: result.mode,
      degraded: false,
      hits: result.hits,
      diagnostics
    }
  }

  private async searchMultiWithMedia(
    ids: readonly string[],
    input: KbMultiSearchInput,
    queryImage: KbEmbedMedia | undefined,
    queryAudio: KbEmbedMedia | undefined,
    startedAt: number
  ): Promise<KbMultiSearchResult> {
    await this.ensureSettingsLoaded()
    const guarded = guardQuery(typeof input.query === 'string' ? input.query : '')
    const requestedMode: 'hybrid' | 'keyword' = input.mode === 'keyword' ? 'keyword' : 'hybrid'
    const unsupported = (): KbMultiSearchResult => ({
      kbId: '*',
      searched_kb_ids: [],
      query: guarded.text,
      terms: guarded.terms,
      mode: requestedMode,
      degraded: false,
      hits: [],
      multimodal: {
        mode: 'multimodal',
        code: 'multimodal_query_unsupported',
        message: MULTIMODAL_QUERY_UNSUPPORTED_MESSAGE
      }
    })
    const visionFailed = (text: string, terms: readonly string[]): KbMultiSearchResult => ({
      kbId: '*',
      searched_kb_ids: [],
      query: text,
      terms,
      mode: requestedMode,
      degraded: false,
      hits: [],
      multimodal: {
        mode: 'text_fallback',
        code: 'multimodal_query_vision_failed',
        message: MULTIMODAL_QUERY_VISION_FAILED_MESSAGE
      }
    })
    const offlineResult = (): KbMultiSearchResult => ({
      kbId: '*',
      searched_kb_ids: [],
      query: guarded.text,
      terms: guarded.terms,
      mode: requestedMode,
      degraded: false,
      hits: [],
      multimodal: {
        mode: 'multimodal',
        code: 'multimodal_query_node_offline',
        message: MULTIMODAL_QUERY_OFFLINE_MESSAGE
      }
    })
    if (this.settings.vectorEngineMode === 'framework') {
      const transcribed = await this.transcribeQueryMedia(queryImage, queryAudio)
      if (!transcribed.attempted) return unsupported()
      const fallbackGuarded = guardQuery(transcribed.text)
      if (!transcribed.ok || fallbackGuarded.terms.length === 0) {
        return visionFailed(transcribed.text, fallbackGuarded.terms)
      }
      const result = await this.runSearchMulti(ids, input, transcribed.text, undefined, { startedAt })
      return { ...result, multimodal: { mode: 'text_fallback' } }
    }
    const eligible = ids
    if (eligible.length === 0) return unsupported()
    const mediaStartedAt = performance.now()
    const outcome = await this.embedQueryMedia(queryImage, queryAudio)
    const mediaEmbedMs = performance.now() - mediaStartedAt
    if (outcome.ok) {
      const mediaEmbeddings = new Map<string, number[]>()
      for (const kbId of eligible) mediaEmbeddings.set(kbId, outcome.vector)
      const result = await this.runSearchMulti(eligible, input, guarded.text, mediaEmbeddings, {
        startedAt,
        extraEmbedMs: mediaEmbedMs
      })
      return { ...result, multimodal: { mode: 'multimodal' } }
    }
    if (!outcome.offline) return unsupported()
    if (!this.settings.eg2FallbackTranscribeOnOffline) return offlineResult()
    const transcribed = await this.transcribeQueryMedia(queryImage, queryAudio)
    if (!transcribed.attempted) return offlineResult()
    const fallbackGuarded = guardQuery(transcribed.text)
    if (!transcribed.ok || fallbackGuarded.terms.length === 0) {
      return visionFailed(transcribed.text, fallbackGuarded.terms)
    }
    const result = await this.runSearchMulti(eligible, input, transcribed.text, undefined, {
      startedAt,
      extraEmbedMs: mediaEmbedMs
    })
    return { ...result, multimodal: { mode: 'text_fallback' } }
  }

  private async runSearchMulti(
    ids: readonly string[],
    input: KbMultiSearchInput,
    queryText: string,
    mediaEmbeddings: Map<string, number[]> | undefined,
    options?: { startedAt?: number; extraEmbedMs?: number | undefined }
  ): Promise<KbMultiSearchResult> {
    const startedAt = options?.startedAt ?? performance.now()
    const extraEmbedMs = options?.extraEmbedMs ?? 0
    const requestedMode: 'hybrid' | 'keyword' = input.mode === 'keyword' ? 'keyword' : 'hybrid'
    const asOf = this.normalizeAsOf(input.asOfDate)
    const filter = normalizeDocFilter(input)
    const guarded = guardQuery(queryText)
    const k = clampMultiSearchK(input.k)
    const hasMediaEmbeddings = mediaEmbeddings !== undefined && mediaEmbeddings.size > 0
    if (guarded.terms.length === 0 && !hasMediaEmbeddings) {
      return {
        kbId: '*',
        searched_kb_ids: [...ids],
        query: '',
        terms: [],
        mode: requestedMode,
        degraded: false,
        reason: 'empty_query',
        hits: []
      }
    }
    if (ids.length === 0) {
      return {
        kbId: '*',
        searched_kb_ids: [],
        query: guarded.text,
        terms: guarded.terms,
        mode: requestedMode,
        degraded: false,
        hits: []
      }
    }

    // Load indexes first so each KB's effective mode (hybrid only when it has vectors) is known.
    const indexLoadStartedAt = performance.now()
    const loaded = await Promise.all(
      ids.map(async (kbId): Promise<{ kbId: string; cache: KbIndexCache } | undefined> => {
        try {
          return { kbId, cache: await this.ensureKbIndex(kbId) }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          this.warn(`multi-search skipped ${kbId}: ${message}`)
          return undefined
        }
      })
    )
    const indexLoadMs = performance.now() - indexLoadStartedAt
    const ready: { kbId: string; cache: KbIndexCache }[] = []
    for (const entry of loaded) {
      if (entry !== undefined) ready.push(entry)
    }
    const effectiveModes = new Map<string, 'hybrid' | 'keyword'>()
    const hybridKbs: string[] = []
    for (const entry of ready) {
      const forceHybrid = mediaEmbeddings?.has(entry.kbId) === true
      const mode: 'hybrid' | 'keyword' =
        forceHybrid || (requestedMode === 'hybrid' && this.kbCacheHasVectors(entry.cache))
          ? 'hybrid'
          : 'keyword'
      effectiveModes.set(entry.kbId, mode)
      if (mode === 'hybrid') hybridKbs.push(entry.kbId)
    }
    const overallMode: 'hybrid' | 'keyword' = hybridKbs.length > 0 ? 'hybrid' : 'keyword'
    const plan = this.reranker.plan(k, overallMode, input.rerank)
    const visualReserve =
      this.settings.vectorEngineMode === 'eg2'
        ? this.settings.eg2MultimodalMaxSlots
        : 0
    const targetPool = plan.enabled ? plan.matchCount : k
    const perKbLimit = Math.min(
      SEARCH_CANDIDATE_CAP,
      Math.max(k, Math.min(MULTI_PER_KB_LIMIT_MAX, Math.ceil(targetPool / ids.length) + 4)) + visualReserve
    )
    const perKbCandidateLimit = Math.min(
      SEARCH_CANDIDATE_CAP,
      Math.max(perKbLimit * SEARCH_CANDIDATE_MULTIPLIER, SEARCH_MIN_CANDIDATES)
    )

    const groupsByModel = new Map<string, KbEmbedGroup>()
    const kbGroup = new Map<string, KbEmbedGroup>()
    let embedUnavailable = false
    let embedMs = 0
    if (hybridKbs.length > 0) {
      if (this.vector === undefined) {
        embedUnavailable = true
        this.warn('multi-search degraded to BM25: vector store unavailable')
      } else {
        for (const kbId of hybridKbs) {
          if (mediaEmbeddings?.has(kbId) === true) continue
          const model = this.effectiveEmbeddingModel(kbId)
          const existing = groupsByModel.get(model)
          if (existing === undefined) {
            groupsByModel.set(model, {
              model,
              representativeKbId: kbId,
              kbIds: [kbId],
              embedding: undefined,
              failed: false
            })
          } else {
            existing.kbIds.push(kbId)
          }
        }
        for (const group of groupsByModel.values()) {
          for (const kbId of group.kbIds) kbGroup.set(kbId, group)
        }
        const embedStartedAt = performance.now()
        try {
          await Promise.all(
            [...groupsByModel.values()].map(async (group) => {
              if (!this.canEmbedTextForKb(group.representativeKbId)) {
                group.failed = true
                return
              }
              try {
                const embeddings = await this.embedTexts([guarded.text], group.representativeKbId, { role: 'query' })
                const embedding = embeddings[0]
                if (embedding === undefined) throw new Error('missing query embedding')
                group.embedding = embedding
              } catch (error) {
                group.failed = true
                const message = error instanceof Error ? error.message : String(error)
                this.warn(`multi-search embedding failed for model ${group.model}; degrading to BM25: ${message}`)
              }
            })
          )
        } finally {
          embedMs += performance.now() - embedStartedAt
        }
      }
    }

    const outcomes = await Promise.all(
      ready.map(async (entry): Promise<KbRetrievalOutcome | undefined> => {
        const mode = effectiveModes.get(entry.kbId) ?? 'keyword'
        try {
          const group = kbGroup.get(entry.kbId)
          const precomputed = mediaEmbeddings?.get(entry.kbId)
          const embedFailed =
            mode === 'hybrid' && precomputed === undefined && (embedUnavailable || group === undefined || group.failed)
          const queryEmbedding = mode === 'hybrid' && !embedFailed ? (precomputed ?? group?.embedding) : undefined
          const retrieved = await this.retrieveKbCandidates({
            kbId: entry.kbId,
            cache: entry.cache,
            guarded,
            asOf,
            filter,
            mode,
            candidateLimit: perKbCandidateLimit,
            poolLimit: perKbLimit,
            ...(queryEmbedding === undefined ? {} : { queryEmbedding }),
            ...(embedFailed ? { embedFailed: true } : {})
          })
          return {
            kbId: entry.kbId,
            mode,
            candidates: retrieved.candidates,
            degraded: retrieved.degraded,
            timings: retrieved.timings,
            counts: retrieved.counts
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          this.warn(`multi-search skipped ${entry.kbId}: ${message}`)
          return undefined
        }
      })
    )

    const succeeded: KbRetrievalOutcome[] = []
    for (const outcome of outcomes) {
      if (outcome !== undefined) succeeded.push(outcome)
    }
    const searchedKbIds = succeeded.map((outcome) => outcome.kbId)
    const degraded = succeeded.some((outcome) => outcome.degraded)
    let bm25Ms = 0
    let vectorMs = 0
    let retrievalEmbedMs = 0
    let bm25Candidates = 0
    let vectorCandidates = 0
    let fusedCandidates = 0
    for (const outcome of succeeded) {
      bm25Ms += outcome.timings.bm25Ms
      vectorMs += outcome.timings.vectorMs
      retrievalEmbedMs += outcome.timings.embedMs
      bm25Candidates += outcome.counts.bm25
      vectorCandidates += outcome.counts.vector
      fusedCandidates += outcome.counts.fused
    }
    const split = this.splitGuardedVisuals(succeeded.flatMap((outcome) => outcome.candidates))
    const merged = [...split.textCandidates].sort((left, right) => compareCanonicalHits(left.hit, right.hit))

    let rerankMs = 0
    let rerankDegraded = plan.rerank_degraded === true
    let rerankReason = rerankDegraded ? (plan.rerank_reason ?? 'degraded') : undefined
    let textHits: KbSearchHit[]
    if (plan.enabled && guarded.text !== '') {
      const capped = merged.slice(0, Math.max(0, Math.trunc(plan.matchCount)))
      const rerankInput: KbRerankCandidate[] = capped.map((candidate) => ({
        ...candidate.hit,
        content: candidate.rerankText
      }))
      const rerankStartedAt = performance.now()
      const applied = await this.reranker.apply(guarded.text, rerankInput, k, plan)
      rerankMs = performance.now() - rerankStartedAt
      if (applied.meta.reranked) {
        textHits = remapRerankedHits(capped, applied.hits)
      } else {
        textHits = orderFallbackMultiHits(merged, guarded.terms, k)
      }
      if (applied.meta.rerank_degraded === true) {
        rerankDegraded = true
        rerankReason = applied.meta.rerank_reason ?? 'degraded'
      }
    } else {
      textHits = orderFallbackMultiHits(merged, guarded.terms, k)
    }
    const hits = this.mergeVisualHits(textHits, split.visualHits, k)

    const reason: KbSearchDegradeReason | undefined = degraded ? 'embed_unavailable' : undefined
    return {
      kbId: '*',
      searched_kb_ids: searchedKbIds,
      query: guarded.text,
      terms: guarded.terms,
      mode: overallMode,
      degraded,
      ...(reason === undefined ? {} : { reason }),
      hits,
      diagnostics: buildSearchDiagnostics({
        startedAt,
        indexLoadMs,
        timings: {
          bm25Ms,
          embedMs: embedMs + retrievalEmbedMs + extraEmbedMs,
          vectorMs,
          rerankMs
        },
        counts: {
          bm25: bm25Candidates,
          vector: vectorCandidates,
          fused: fusedCandidates
        },
        returned: hits.length,
        ...(rerankDegraded ? { rerankDegraded: true } : {}),
        ...(rerankReason === undefined ? {} : { rerankReason })
      })
    }
  }

  async searchMulti(kbIds: readonly string[], input: KbMultiSearchInput): Promise<KbMultiSearchResult> {
    const startedAt = performance.now()
    const ids = dedupeKbIds(kbIds)
    const queryImage = validateQueryMedia(input.queryImage, 'queryImage')
    const queryAudio = validateQueryMedia(input.queryAudio, 'queryAudio')
    if (queryImage !== undefined && queryAudio !== undefined) {
      throw new InvalidArgumentError('queryImage and queryAudio cannot be combined')
    }
    if (queryImage !== undefined || queryAudio !== undefined) {
      return this.searchMultiWithMedia(ids, input, queryImage, queryAudio, startedAt)
    }
    return this.runSearchMulti(ids, input, typeof input.query === 'string' ? input.query : '', undefined, {
      startedAt
    })
  }

  // ---- reading / navigation ----------------------------------------------

  async listDocumentViewsPage(
    kbId: string,
    options: {
      status?: KbDocStatus
      keyword?: string
      folder?: string
      kind?: KbDocKind
      tags?: readonly string[] | string
      limit?: number
      offset?: number
    } = {}
  ): Promise<KbDocumentViewsPage> {
    const limit = options.limit === undefined
      ? undefined
      : Math.min(MAX_DOC_LIST_LIMIT, Math.max(1, Math.trunc(options.limit)))
    const tags = normalizeTagFilter(options.tags)
    const kind = normalizeKindFilter(options.kind)
    const { rows, total } = await this.store.listDocumentsPage(kbId, {
      excludeChildImages: true,
      status: options.status,
      keyword: options.keyword,
      folder: options.folder,
      ...(kind === undefined ? {} : { kind }),
      ...(tags.length === 0 ? {} : { tags }),
      limit,
      offset: options.offset
    })
    const documents: KbDocumentListView[] = []
    for (const row of rows) {
      if (row.kb_id !== kbId) continue
      const chunks = row.kind === 'text' && row.byte_size <= 0 ? await this.store.listChunks(row.id) : []
      const repaired = await this.repairLegacyTextByteSize(row, chunks)
      documents.push(this.docListView(repaired))
    }
    return { documents, total }
  }

  async listDocumentViews(
    kbId: string,
    options: {
      status?: KbDocStatus
      keyword?: string
      folder?: string
      kind?: KbDocKind
      tags?: readonly string[] | string
      limit?: number
      offset?: number
    } = {}
  ): Promise<KbDocumentListView[]> {
    return (await this.listDocumentViewsPage(kbId, options)).documents
  }

  async listAllStatuses(kbId: string): Promise<KbDocumentListView[]> {
    const rows = await this.store.listDocuments(kbId, { excludeChildImages: true })
    return rows.filter((row) => row.kb_id === kbId).map((row) => this.docListView(row))
  }

  async listFolders(kbId: string): Promise<KbFoldersResponse> {
    const rows = await this.store.listDocuments(kbId, { excludeChildImages: true })
    return {
      kbId,
      folders: summarizeFolders(rows.map((row) => row.folder_path)),
      totalDocs: rows.length
    }
  }

  async toc(docId: string): Promise<KbTocResult | undefined> {
    const doc = await this.store.getDocument(docId)
    if (doc === undefined) return undefined
    return { docId: doc.id, title: doc.title, toc: parseTocJson(doc.toc_json) }
  }

  async readDoc(docId: string, options: KbReadOptions = {}): Promise<KbDocReadResult | undefined> {
    const doc = await this.store.getDocument(docId)
    if (doc === undefined) return undefined
    const allChunks = await this.store.listChunks(docId)
    const section = options.section?.trim() ?? ''
    let pool = allChunks
    if (section !== '') {
      const lower = section.toLowerCase()
      pool = allChunks.filter(
        (chunk) =>
          chunk.section_title.toLowerCase().includes(lower) ||
          chunk.heading_path.toLowerCase().includes(lower)
      )
      if (pool.length === 0) pool = allChunks
    }
    const requestedLimit = Math.trunc(Number(options.limit ?? 10) || 10)
    const limit = Math.min(MAX_READ_CHUNKS, Math.max(1, requestedLimit))
    let offset = Math.max(0, Math.trunc(Number(options.offset ?? 0) || 0))
    let rangeStart = offset
    let rangeEnd = offset + limit
    const aroundRaw = options.aroundChunk
    if (aroundRaw !== undefined && Number.isFinite(Number(aroundRaw))) {
      if (pool.length === 0) {
        return {
          doc: this.docListView(doc),
          chunks: [],
          totalChunks: 0,
          offset: 0,
          ...(isUntranscribedDirectMedia(doc) ? { needsTranscribe: true } : {})
        }
      }
      const requestedWindow = options.window === undefined ? READ_AROUND_DEFAULT_WINDOW : Math.trunc(Number(options.window))
      const windowSize = Number.isFinite(requestedWindow)
        ? Math.min(READ_AROUND_MAX_WINDOW, Math.max(0, requestedWindow))
        : READ_AROUND_DEFAULT_WINDOW
      const center = Math.min(pool.length - 1, Math.max(0, Math.trunc(Number(aroundRaw))))
      rangeStart = Math.max(0, center - windowSize)
      rangeEnd = Math.min(pool.length, center + windowSize + 1)
      offset = rangeStart
    }
    const selected: KbChunkRow[] = []
    let totalChars = 0
    for (const chunk of pool.slice(rangeStart, rangeEnd)) {
      const content = clipText(chunk.content, MAX_READ_CHUNK_CHARS)
      if (selected.length > 0 && totalChars + content.length > MAX_READ_TOTAL_CHARS) break
      totalChars += content.length
      selected.push({ ...chunk, content })
    }
    const nextOffset = rangeStart + selected.length < pool.length ? rangeStart + selected.length : undefined
    return {
      doc: this.docListView(doc),
      chunks: selected,
      totalChunks: pool.length,
      offset,
      ...(nextOffset === undefined ? {} : { nextOffset }),
      ...(isUntranscribedDirectMedia(doc) ? { needsTranscribe: true } : {})
    }
  }

  private async wikiLinksFor(
    doc: KbDocumentRow,
    chunks: readonly KbChunkRow[]
  ): Promise<KbWikiLinkView[]> {
    const stripped = commentStrippedForDoc(doc, chunks)
    const visibleChunks = chunks.map((chunk) => ({
      chunk,
      content: stripped.get(chunk.id) ?? chunk.content
    }))
    if (!visibleChunks.some((entry) => entry.content.includes('[['))) return []
    const titleMap = new Map<string, string>()
    const cache = this.touchKbIndex(doc.kb_id)
    if (cache !== undefined) {
      for (const item of cache.docs.values()) {
        if (item.kb_id !== doc.kb_id || item.kind === 'image') continue
        titleMap.set(item.id.toLowerCase(), item.id)
        titleMap.set(item.title.trim().toLowerCase(), item.id)
        if (item.file_name !== '') titleMap.set(item.file_name.trim().toLowerCase(), item.id)
      }
    } else {
      const docs = await this.store.listDocuments(doc.kb_id, { excludeImages: true })
      for (const item of docs) {
        if (item.kb_id !== doc.kb_id) continue
        titleMap.set(item.id.toLowerCase(), item.id)
        titleMap.set(item.title.trim().toLowerCase(), item.id)
        if (item.file_name !== '') titleMap.set(item.file_name.trim().toLowerCase(), item.id)
      }
    }
    const links: KbWikiLinkView[] = []
    for (const { chunk, content } of visibleChunks) {
      for (const link of parseWikiLinks(content)) {
        const resolved = titleMap.get(link.target.toLowerCase())
        links.push({
          target: link.target,
          ...(link.heading === undefined ? {} : { heading: link.heading }),
          ...(link.alias === undefined ? {} : { alias: link.alias }),
          raw: link.raw,
          chunkIndex: chunk.chunk_index,
          ...(resolved === undefined ? {} : { resolvedDocId: resolved })
        })
      }
    }
    return links
  }

  async links(docId: string): Promise<KbLinksResult | undefined> {
    const doc = await this.store.getDocument(docId)
    if (doc === undefined) return undefined
    const chunks = await this.store.listChunks(docId)
    return { docId, links: await this.wikiLinksFor(doc, chunks) }
  }

  /** Reverse lookup for wiki links in a KB pointing at a document id or title. */
  async backlinks(
    kbId: string,
    target: { docId?: string | undefined; title?: string | undefined }
  ): Promise<KbBacklinksResult> {
    const docId = typeof target.docId === 'string' ? target.docId.trim() : ''
    const rawTitle = typeof target.title === 'string' ? target.title.trim() : ''
    if (docId === '' && rawTitle === '') throw new InvalidArgumentError('docId or title is required')
    let targetDocId: string | undefined
    let targetTitle = rawTitle
    if (docId !== '') {
      const doc = await this.store.getDocument(docId)
      if (doc !== undefined && doc.kb_id === kbId) {
        targetDocId = doc.id
        targetTitle = doc.title
      } else if (rawTitle === '') {
        throw new InvalidArgumentError('target document not found')
      }
    } else if (rawTitle !== '') {
      const lookupCache = this.touchKbIndex(kbId)
      const docs = lookupCache !== undefined
        ? [...lookupCache.docs.values()]
        : await this.store.listDocuments(kbId, { excludeImages: true })
      const wantedTitle = rawTitle.toLowerCase()
      const match = docs.find(
        (doc) =>
          doc.kb_id === kbId &&
          doc.kind !== 'image' &&
          doc.title.trim().toLowerCase() === wantedTitle
      )
      if (match !== undefined) {
        targetDocId = match.id
        targetTitle = match.title
      }
    }
    const wanted = new Set<string>()
    if (targetTitle !== '') wanted.add(targetTitle.trim().toLowerCase())
    if (rawTitle !== '') wanted.add(rawTitle.toLowerCase())
    if (targetDocId !== undefined) wanted.add(targetDocId.toLowerCase())

    const entries: { doc: KbDocumentRow; chunk: KbChunkRow }[] = []
    const cache = this.touchKbIndex(kbId)
    if (cache !== undefined) {
      for (const chunk of cache.chunks.values()) {
        if (chunk.kb_id !== kbId) continue
        const doc = cache.docs.get(chunk.doc_id)
        if (doc === undefined || doc.kb_id !== kbId || doc.kind === 'image') continue
        entries.push({ doc, chunk })
      }
    } else {
      const docs = await this.store.listDocuments(kbId, { excludeImages: true })
      const docMap = new Map<string, KbDocumentRow>()
      for (const doc of docs) {
        if (doc.kb_id === kbId && doc.kind !== 'image') docMap.set(doc.id, doc)
      }
      const chunks = await this.store.listChunksForKb(kbId)
      for (const chunk of chunks) {
        const doc = docMap.get(chunk.doc_id)
        if (doc === undefined) continue
        entries.push({ doc, chunk })
      }
    }
    entries.sort(
      (left, right) =>
        left.doc.id.localeCompare(right.doc.id) || left.chunk.chunk_index - right.chunk.chunk_index
    )
    const docById = new Map<string, KbDocumentRow>()
    const chunksByDoc = new Map<string, KbChunkRow[]>()
    for (const entry of entries) {
      docById.set(entry.doc.id, entry.doc)
      const list = chunksByDoc.get(entry.doc.id)
      if (list === undefined) chunksByDoc.set(entry.doc.id, [entry.chunk])
      else list.push(entry.chunk)
    }
    const strippedByDoc = new Map<string, ReadonlyMap<string, string>>()
    for (const [docId, docChunks] of chunksByDoc) {
      const doc = docById.get(docId)
      if (doc !== undefined && isMarkdownDocument(doc)) {
        strippedByDoc.set(docId, commentStrippedChunkTexts(docChunks))
      }
    }
    const seen = new Set<string>()
    const backlinks: KbBacklink[] = []
    for (const { doc, chunk } of entries) {
      if (backlinks.length >= MAX_BACKLINKS) break
      const content = strippedByDoc.get(doc.id)?.get(chunk.id) ?? chunk.content
      if (!content.includes('[[')) continue
      const matches = parseWikiLinks(content).some((link) =>
        wanted.has(link.target.trim().toLowerCase())
      )
      if (!matches) continue
      const key = `${doc.id}:${chunk.chunk_index}`
      if (seen.has(key)) continue
      seen.add(key)
      const stripped = stripImagePlaceholders(content).trim()
      backlinks.push({
        docId: doc.id,
        title: doc.title,
        chunkIndex: chunk.chunk_index,
        sectionTitle: chunk.section_title,
        headingPath: chunk.heading_path,
        snippet: clipText(stripped, MAX_SNIPPET_CHARS)
      })
    }
    return {
      kbId,
      ...(targetDocId === undefined ? {} : { targetDocId }),
      targetTitle,
      backlinks
    }
  }

  async listAssets(kbId: string, docId?: string): Promise<KbAssetRowView[]> {
    const rows = await this.store.listDocuments(kbId, { kind: 'image' })
    const filtered = docId === undefined
      ? rows
      : rows.filter((row) => row.parent_doc_id === docId)
    return filtered.map((row) => this.assetView(row))
  }

  async getDocDetail(docId: string): Promise<KbDocDetailView | undefined> {
    const doc = await this.store.getDocument(docId)
    if (doc === undefined) return undefined
    const chunks = await this.store.listChunks(docId)
    const children = await this.store.listChildAssets(docId)
    const links = await this.wikiLinksFor(doc, chunks)
    const repaired = await this.repairLegacyTextByteSize(doc, chunks)
    const meta = parseMetaJson(repaired.meta_json)
    return {
      doc: repaired,
      toc: parseTocJson(repaired.toc_json),
      chunks,
      assets: children.map((child) => this.assetView(child)),
      assetRefs: await this.assetRefsForChunks(doc, chunks),
      frontmatter: frontmatterEntriesOf(meta, chunks, isMarkdownDocument(repaired)),
      links,
      vision: readVisionMeta(meta) ?? null,
      audio: readAudioMeta(meta) ?? null
    }
  }

  /** Existing image/audio assets referenced by valid tokens across the document chunks. */
  private async assetRefsForChunks(
    doc: KbDocumentRow,
    chunks: readonly KbChunkRow[]
  ): Promise<KbAssetRefView[]> {
    const kbId = doc.kb_id
    const ids = new Set<string>()
    if (chunks.length === 0) return []
    const stripped = commentStrippedForDoc(doc, chunks)
    for (const chunk of chunks) {
      const content = stripped.get(chunk.id) ?? chunk.content
      for (const assetId of extractImagePlaceholders(content)) ids.add(assetId)
    }
    if (ids.size === 0) return []
    const sorted = [...ids].sort((left, right) => left.localeCompare(right))
    const cache = this.touchKbIndex(kbId)
    const found = new Map<string, KbDocumentRow>()
    const missing = new Set(sorted)
    if (cache !== undefined) {
      for (const assetId of sorted) {
        const asset = cache.docs.get(assetId)
        if (asset === undefined) continue
        missing.delete(assetId)
        if (asset.kb_id === kbId && (asset.kind === 'image' || asset.kind === 'audio')) {
          found.set(assetId, asset)
        }
      }
    }
    if (missing.size > 0) {
      const [images, audio] = await Promise.all([
        this.store.listDocuments(kbId, { kind: 'image' }),
        this.store.listDocuments(kbId, { kind: 'audio' })
      ])
      for (const asset of [...images, ...audio]) {
        if (!missing.has(asset.id) || asset.kb_id !== kbId) continue
        found.set(asset.id, asset)
      }
    }
    const refs: KbAssetRefView[] = []
    for (const assetId of sorted) {
      const asset = found.get(assetId)
      if (asset === undefined) continue
      if (asset.kind !== 'image' && asset.kind !== 'audio') continue
      const meta = parseMetaJson(asset.meta_json)
      const captionRaw = meta['caption']
      refs.push({
        id: asset.id,
        kind: asset.kind === 'audio' ? 'audio' : 'image',
        fileName: asset.file_name,
        mime: asset.mime,
        width: asset.width,
        height: asset.height,
        caption: typeof captionRaw === 'string' ? captionRaw : '',
        hasBlob: asset.storage_id !== ''
      })
      if (refs.length >= 500) break
    }
    return refs
  }

  /**
   * Migrated v2 text docs can carry chunks without a source blob and byte_size 0.
   * Derive the size from the canonical chunk reconstruction once and persist it;
   * the corrected row is returned even if persisting fails so reads never break.
   */
  private async repairLegacyTextByteSize(
    doc: KbDocumentRow,
    chunks: readonly KbChunkRow[]
  ): Promise<KbDocumentRow> {
    if (doc.kind !== 'text' || doc.byte_size > 0 || doc.storage_id !== '' || chunks.length === 0) return doc
    const byteSize = reconstructedChunkByteLength(chunks)
    if (byteSize <= 0) return doc
    try {
      const updated = await this.store.setDocumentByteSize(doc.id, byteSize)
      return updated ?? { ...doc, byte_size: byteSize }
    } catch (error) {
      this.warn(`failed to persist byte_size for document ${doc.id}: ${error instanceof Error ? error.message : String(error)}`)
      return { ...doc, byte_size: byteSize }
    }
  }

  /** ACL-filtered brief for memory cards; undefined when unauthorized or missing. */
  async getDocBrief(docId: string, scope: KbDocBriefScope | undefined): Promise<KbDocBrief | undefined> {
    const doc = await this.store.getDocument(docId)
    if (doc === undefined) return undefined
    if (!this.canReadKb(scope, doc.kb_id)) return undefined
    return {
      id: doc.id,
      kbId: doc.kb_id,
      title: doc.title,
      kind: doc.kind,
      status: doc.status,
      docDate: doc.doc_date,
      effectiveFrom: doc.effective_from,
      effectiveUntil: doc.effective_until,
      charCount: doc.char_count,
      chunkCount: doc.chunk_count
    }
  }

  /**
   * Raw original document stream (e.g. PDF viewer). Unauthorized, missing KB,
   * missing document, wrong KB and unreadable blob all return 404 identically.
   */
  async getDocumentFileResponse(
    kbId: string,
    docId: string,
    scope: KbDocBriefScope | undefined,
    _options?: { download?: boolean | undefined }
  ): Promise<KbDocumentFileResponse> {
    if (!this.canReadKb(scope, kbId)) return { status: 404 }
    const doc = await this.store.getDocument(docId)
    if (doc === undefined || doc.kb_id !== kbId) return { status: 404 }
    if (doc.storage_id === '') return { status: 404 }
    if (doc.byte_size > MAX_DOCUMENT_FILE_BYTES) return { status: 404 }
    let bytes: Uint8Array | undefined
    try {
      bytes = await this.store.readBlob(doc.storage_id)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.warn(`document file read failed for ${docId}: ${message}`)
      return { status: 404 }
    }
    if (bytes === undefined || bytes.byteLength > MAX_DOCUMENT_FILE_BYTES) return { status: 404 }
    return {
      status: 200,
      bytes,
      mime: documentFileMime(doc),
      fileName: documentFileName(doc),
      size: bytes.byteLength,
      storageId: doc.storage_id
    }
  }

  /**
   * Export one text document as Obsidian Markdown. The original blob (or chunk
   * reconstruction for legacy blobless rows) is the editable source; the body
   * resolves Obsidian/relative references to existing assets, then rewrites
   * `[[kb-img:...]]` tokens to `![[<attachmentPath>|<spec>]]`.
   */
  async exportObsidian(
    kbId: string,
    docId: string,
    scope: KbDocBriefScope | undefined
  ): Promise<KbObsidianExportResponse> {
    const kb = typeof kbId === 'string' ? kbId.trim() : ''
    const id = typeof docId === 'string' ? docId.trim() : ''
    if (kb === '' || id === '') return { status: 404 }
    if (!this.canReadKb(scope, kb)) return { status: 404 }
    const doc = await this.store.getDocument(id)
    if (doc === undefined || doc.kb_id !== kb) return { status: 404 }
    if (doc.kind !== 'text') {
      throw new InvalidArgumentError('only text documents can be exported as Obsidian markdown')
    }
    const editable = await this.getEditableDocument(id)
    const original = editable?.content ?? reconstructChunkText(await this.store.listChunks(id))
    const documentMarkdown = isMarkdownDocument(doc)
    const parsedFrontmatter = parseDocumentFrontmatter(original, documentMarkdown)
    const kbAssets = await this.listObsidianAssetRows(kb)
    const resolver = createObsidianResolver({
      docId: doc.id,
      docFolderPath: doc.folder_path,
      assets: kbAssets.map((row) => obsidianCandidateFromRow(row))
    })
    const resolvedBody = resolveObsidianImageRefs(parsedFrontmatter.body, resolver, {
      skipObsidianComments: documentMarkdown
    })
    const referencedIds = new Set<string>()
    for (const token of scanImageTokens(resolvedBody)) referencedIds.add(token.assetId)
    const assetById = new Map<string, KbDocumentRow>()
    const cache = this.touchKbIndex(kb)
    for (const assetId of referencedIds) {
      const asset = cache?.docs.get(assetId) ?? (await this.store.getDocument(assetId))
      if (asset === undefined || asset.kb_id !== kb) continue
      if (asset.kind !== 'image' && asset.kind !== 'audio') continue
      assetById.set(asset.id, asset)
    }
    const pathPlan = planObsidianAttachmentPaths(
      [...assetById.values()].map((asset) => ({
        id: asset.id,
        fileName: asset.file_name,
        folderPath: asset.folder_path
      }))
    )
    const body = rewriteTokensToObsidianEmbeds(resolvedBody, pathPlan)
    const attachments: KbObsidianAttachmentView[] = []
    for (const asset of assetById.values()) {
      const path = pathPlan.get(asset.id)
      if (path === undefined) continue
      attachments.push({
        path,
        assetId: asset.id,
        fileName: asset.file_name,
        kind: asset.kind === 'audio' ? 'audio' : 'image',
        mime: asset.mime,
        width: asset.width,
        height: asset.height,
        size: asset.byte_size,
        url: this.assetUrl(kb, asset.id)
      })
    }
    attachments.sort((left, right) => left.path.localeCompare(right.path))
    const frontmatterMeta = parsedFrontmatter.valid ? parsedFrontmatter.meta : null
    const storedMeta = metaFrontmatterOf(parseMetaJson(doc.meta_json))
    const tags = mergeTags(metaTags(doc.meta_json), frontmatterMeta?.tags ?? [])
    const aliases = frontmatterMeta?.aliases ?? storedMeta?.aliases ?? []
    const date = doc.doc_date ?? frontmatterMeta?.date ?? null
    const frontmatter = buildObsidianExportFrontmatter(parsedFrontmatter, {
      title: doc.title,
      date,
      tags,
      aliases,
      kbId: doc.kb_id,
      docId: doc.id,
      folderPath: doc.folder_path,
      sourcePath: doc.source_path
    })
    const markdown = composeObsidianMarkdown(frontmatter, body)
    const frontmatterEntries: KbFrontmatterEntryView[] = Object.entries(frontmatter).map(([key, value]) => ({
      key,
      value: Array.isArray(value) ? [...value] : value
    }))
    return {
      status: 200,
      fileName: obsidianExportFileName(doc),
      markdown,
      frontmatter: frontmatterEntries,
      attachments
    }
  }

  /** Unauthorized and missing both return 404 to avoid leaking KB existence. */
  async getAssetResponse(kbId: string, assetId: string, scope: KbDocBriefScope | undefined): Promise<KbAssetResponse> {
    if (!this.canReadKb(scope, kbId)) return { status: 404 }
    const doc = await this.store.getDocument(assetId)
    if (doc === undefined || doc.kb_id !== kbId) return { status: 404 }
    if (doc.kind !== 'image' && doc.kind !== 'audio') return { status: 404 }
    const bytes = await this.store.readBlob(doc.storage_id)
    if (bytes === undefined) return { status: 404 }
    return {
      status: 200,
      asset: {
        mime: doc.mime,
        bytes,
        width: doc.width,
        height: doc.height,
        storageId: doc.storage_id
      }
    }
  }

  // ---- multimodal transcription -------------------------------------------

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
      const doc = await this.store.getDocument(docId)
      if (doc !== undefined) candidates.push(doc)
    } else if (kbId !== '') {
      const rows = await this.store.listDocuments(kbId)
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
      targetDoc = await this.store.getDocument(docId)
      if (targetDoc === undefined) throw new InvalidArgumentError('document not found')
      targetKb = this.effectiveKb(targetDoc.kb_id)
      if (targetKb === undefined) throw new InvalidArgumentError('knowledge base not found')
    } else if (kbId !== '') {
      targetKb = this.effectiveKb(kbId)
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
    const view = this.jobs.create({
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
        if (!entry.settled) this.transcribeQueue.cancelDoc(entry.kbId, entry.docId)
      }
      for (const entry of tracked) settleEntry(entry, 'cancelled')
    }
    const onAbort = (): void => {
      cancelTracked()
    }
    ctx.signal.addEventListener('abort', onAbort, { once: true })
    try {
      if (ctx.signal.aborted || this.disposed) {
        cancelTracked()
        return { queued: 0, docIds: [] }
      }
      try {
        await this.transcribeInternal(input, {
          shouldStop: () => ctx.signal.aborted || this.disposed,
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
      if (ctx.signal.aborted || this.disposed) {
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

  listJobs(filter?: {
    kbId?: string | null | undefined
    kind?: KbJobKind | undefined
    status?: KbJobStatus | undefined
  }): KbJobView[] {
    const jobs = this.jobs.list()
    if (filter === undefined) return jobs
    return jobs.filter((job) => {
      if (filter.kbId !== undefined && filter.kbId !== null && job.kbId !== filter.kbId) return false
      if (filter.kind !== undefined && job.kind !== filter.kind) return false
      if (filter.status !== undefined && job.status !== filter.status) return false
      return true
    })
  }

  getJob(jobId: string): KbJobView | undefined {
    return this.jobs.get(jobId)
  }

  async cancelJob(jobId: string): Promise<{ ok: boolean; job: KbJobView } | undefined> {
    const before = this.jobs.get(jobId)
    if (before === undefined) return undefined
    const ok = this.jobs.cancel(jobId)
    const job = this.jobs.get(jobId) ?? before
    return { ok, job }
  }

  waitJob(jobId: string): Promise<KbJobView | undefined> {
    if (this.jobs.get(jobId) === undefined) return Promise.resolve(undefined)
    return this.jobs.wait(jobId).then(
      (job) => job,
      () => undefined
    )
  }

  /** Startup sweep for pending_transcribe rows; skips failed, disabled and empty-blob records. */
  async recoverPendingTranscriptions(): Promise<void> {
    if (this.disposed) return
    await this.ensureSettingsLoaded()
    let rows: KbDocumentRow[]
    try {
      rows = await this.store.listDocumentsByStatus('pending_transcribe')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.warn(`pending transcription recovery scan failed: ${message}`)
      return
    }
    for (const doc of rows) {
      if (this.disposed) return
      if (doc.storage_id === '' || doc.byte_size <= 0) continue
      if (this.effectiveKb(doc.kb_id) === undefined) continue
      const meta = parseMetaJson(doc.meta_json)
      if (doc.kind === 'audio') {
        if (!this.autoTranscriptionEnabled('audio')) continue
        if (doc.byte_size > this.settings.audioMaxMb * 1024 * 1024) continue
        const audio = readAudioMeta(meta)
        if (audio?.status === 'failed' || hasAudioContent(audio)) continue
        await this.autoScheduleTranscribe(doc, 'audio')
        continue
      }
      if (doc.kind === 'image') {
        if (!this.autoTranscriptionEnabled('image')) continue
        if (doc.byte_size > MAX_VISION_IMAGE_BYTES) continue
        const vision = readVisionMeta(meta)
        if (vision?.status === 'failed' || hasVisionContent(vision)) continue
        await this.autoScheduleTranscribe(doc, 'image')
        continue
      }
      if (doc.kind === 'pdf') {
        if (!this.autoTranscriptionEnabled('pdf')) continue
        const vision = readVisionMeta(meta)
        if (vision?.status === 'failed') continue
        const pageCount = meta['pageCount']
        if (typeof pageCount === 'number' && pageCount > this.settings.pdfVisionMaxPages) continue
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
    await this.enqueue(`kb:${job.kbId}`, async () => {
      if (this.disposed || !execution.isCurrent()) return
      const latest = await this.store.getDocument(job.docId)
      if (latest === undefined || latest.kb_id !== job.kbId) return
      if (!execution.isCurrent()) return
      if (!forced && latest.status !== 'pending_transcribe' && !isUntranscribedDirectMedia(latest)) return
      await this.applyTranscribeFailure(latest, job.kind, message, forced)
    })
  }

  private async runTranscribeJob(job: TranscribeQueueJob, execution: TranscribeExecution): Promise<void> {
    if (this.disposed) return
    const forced = job.force === true
    const doc = await this.store.getDocument(job.docId)
    if (doc === undefined || doc.kb_id !== job.kbId) return
    if (!forced && doc.status !== 'pending_transcribe' && !isUntranscribedDirectMedia(doc)) return
    if (job.kind === 'pdf' && doc.kind === 'pdf') {
      this.transcribePdfSnapshots.set(execution.generation, doc)
    }
    const limit = visionByteLimit(job.kind)
    if (limit !== undefined && doc.byte_size > limit) {
      await this.recordTranscribeFailure(job, execution, visionTooLargeMessage(job.kind, limit), forced)
      return
    }
    if (doc.storage_id === '') return
    const bytes = await this.store.readBlob(doc.storage_id)
    if (bytes === undefined) return
    if (limit !== undefined && bytes.byteLength > limit) {
      await this.recordTranscribeFailure(job, execution, visionTooLargeMessage(job.kind, limit), forced)
      return
    }
    await this.ensureSettingsLoaded()
    if (this.disposed || !execution.isCurrent()) return
    const isAudio = job.kind === 'audio'
    const role = isAudio ? '@listen' : '@vision'
    if (isAudio ? this.listenFn === undefined : this.visionFn === undefined) {
      await this.recordTranscribeFailure(job, execution, `${role} role unavailable`, forced)
      return
    }
    const model = isAudio
      ? (this.settings.listenModel || '@listen')
      : (this.settings.visionModel || '@vision')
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
        const listen = this.listenFn
        if (listen === undefined) throw new Error('@listen role unavailable')
        output = await listen({
          bytes,
          mimeType,
          fileName: doc.file_name,
          model,
          ...signalField
        })
      } else {
        const vision = this.visionFn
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
      if (this.disposed) return
      const rawMessage = error instanceof Error ? error.message : String(error)
      const message = redactAndClip(rawMessage, MAX_TRANSCRIBE_ERROR_CHARS)
      this.warn(`transcribe ${job.kind} failed for document ${job.docId}: ${message}`)
      await this.recordTranscribeFailure(job, execution, message, forced)
      return
    }
    if (this.disposed || !execution.isCurrent()) return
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
        await this.enqueue(`kb:${job.kbId}`, async () => {
          if (this.disposed || !execution.isCurrent()) return
          const latest = await this.store.getDocument(job.docId)
          if (latest === undefined || latest.kb_id !== job.kbId) return
          if (!forced && latest.status !== 'pending_transcribe' && !isUntranscribedDirectMedia(latest)) return
          this.cancelMultimodalForDoc(latest.id)
          const meta = parseMetaJson(latest.meta_json)
          const prior = readAudioMeta(meta)
          const audio = audioMetaOf({
            transcript,
            summary: prior?.summary,
            tags: prior?.tags,
            durationSec: prior?.durationSec,
            source: 'listen',
            status: 'done',
            updatedAt: this.now(),
            model: outputModel
          })
          meta['audio'] = audio
          const top = mergeTags(metaTags(latest.meta_json), audio.tags ?? [])
          if (top.length > 0) meta['tags'] = top
          else delete meta['tags']
          if (latest.kind !== 'audio' || latest.parent_doc_id !== null) return
          const built = this.buildMediaChunks(
            '音频',
            latest.title,
            audioStructuredContent(latest.title, audio),
            latest.doc_date
          )
          await this.applySyntheticIndex(latest, built, meta)
          await this.ensureLexicalWarm(job.kbId)
          await this.maybeScheduleAutoVectorBackfill(job.kbId)
        })
      } catch (error) {
        if (this.disposed) return
        const message = redactAndClip(
          error instanceof Error ? error.message : String(error),
          MAX_TRANSCRIBE_ERROR_CHARS
        )
        this.warn(`transcribe audio commit failed for document ${job.docId}: ${message}`)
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
      await this.enqueue(`kb:${job.kbId}`, async () => {
        if (this.disposed || !execution.isCurrent()) return
        const latest = await this.store.getDocument(job.docId)
        if (latest === undefined || latest.kb_id !== job.kbId) return
        if (!forced && latest.status !== 'pending_transcribe' && !isUntranscribedDirectMedia(latest)) return
        this.cancelMultimodalForDoc(latest.id)
        const meta = parseMetaJson(latest.meta_json)
        const prior = readVisionMeta(meta)
        const mergedTags = sanitizeOutputTags([...(prior?.tags ?? []), ...(tags ?? [])])
        const vision = visionMetaOf({
          description,
          ocrText,
          tags: mergedTags,
          source: 'vision',
          status: 'done',
          updatedAt: this.now(),
          model: outputModel
        })
        meta['vision'] = vision
        delete meta['directMultimodal']
        delete meta['embedMode']
        const top = mergeTags(metaTags(latest.meta_json), mergedTags ?? [])
        if (top.length > 0) meta['tags'] = top
        else delete meta['tags']
        if (isInlineImageAsset(latest)) {
          const updated = await this.store.updateDocument(latest.id, {
            status: 'completed',
            error_message: null,
            meta_json: buildMetaJson({}, [], meta)
          })
          if (updated === undefined) return
          const cache = this.indexCache.get(job.kbId)
          if (cache !== undefined) this.cachePutDoc(cache, updated)
          else {
            this.bumpKbVersion(job.kbId)
            this.scheduleWarmKbIndex(job.kbId)
          }
          await this.clearParentDirectPendingIfSatisfied(job.kbId, updated)
          await this.scheduleParentAnchorVectorRefresh(job.kbId, updated)
          return
        }
        if (latest.kind !== 'image') return
        const built = this.buildMediaChunks(
          '图片',
          latest.title,
          imageStructuredContent(latest.title, vision),
          latest.doc_date
        )
        await this.applySyntheticIndex(latest, built, meta)
        await this.ensureLexicalWarm(job.kbId)
        await this.maybeScheduleAutoVectorBackfill(job.kbId)
      })
    } catch (error) {
      if (this.disposed) return
      const message = redactAndClip(
        error instanceof Error ? error.message : String(error),
        MAX_TRANSCRIBE_ERROR_CHARS
      )
      this.warn(`transcribe ${job.kind} commit failed for document ${job.docId}: ${message}`)
      await this.recordTranscribeFailure(job, execution, message, forced)
    }
  }

  // ---- plugin extensions / enrichment ------------------------------------

  registerExtractor(extractor: KbExtractor): () => void {
    return this.extensionRegistry.registerExtractor(extractor)
  }

  registerEnricher(enricher: KbEnricher): () => void {
    const disposeRegistration = this.extensionRegistry.registerEnricher(enricher)
    const id = enricher.id.trim()
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      disposeRegistration()
      this.cancelEnrichmentForEnricher(id)
    }
  }

  /** Test helper: resolves when queued/active enrichment work settles (bounded). */
  waitForEnrichments(docId?: string): Promise<void> {
    const target = typeof docId === 'string' ? docId.trim() : ''
    const id = target === '' ? undefined : target
    if (!this.enrichmentBusy(id)) return Promise.resolve()
    const { promise, resolve } = Promise.withResolvers<void>()
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const finish = (): void => {
      if (settled) return
      if (!this.enrichmentBusy(id)) {
        settled = true
        clearTimeout(timer)
        this.enrichWaiters.delete(finish)
        resolve()
      }
    }
    timer = setTimeout(() => {
      if (settled) return
      settled = true
      this.enrichWaiters.delete(finish)
      resolve()
    }, ENRICHMENT_WAIT_TIMEOUT_MS)
    this.enrichWaiters.add(finish)
    return promise
  }

  private enrichmentBusy(docId?: string): boolean {
    if (this.disposed) return false
    if (docId === undefined) return this.enrichPending.size > 0 || this.enrichActive !== undefined
    return this.enrichPending.has(docId) || this.enrichActive?.docId === docId
  }

  private notifyEnrichWaiters(): void {
    for (const waiter of [...this.enrichWaiters]) waiter()
  }

  private bumpEnrichGeneration(docId: string): number {
    const next = (this.enrichGenerations.get(docId) ?? 0) + 1
    this.enrichGenerations.set(docId, next)
    if (this.enrichGenerations.size > 512) {
      const activeDocId = this.enrichActive?.docId
      for (const key of [...this.enrichGenerations.keys()]) {
        if (key === activeDocId || this.enrichPending.has(key)) continue
        this.enrichGenerations.delete(key)
      }
    }
    return next
  }

  private abortActiveEnrichment(): void {
    const active = this.enrichActive
    if (active === undefined) return
    for (const controller of active.controllers) controller.abort()
    active.controllers.clear()
  }

  private cancelEnrichmentForEnricher(id: string): void {
    const controllers = this.activeEnricherControllers.get(id)
    if (controllers !== undefined) {
      for (const controller of controllers) controller.abort()
      this.activeEnricherControllers.delete(id)
    }
    if (!this.extensionRegistry.hasEnrichers()) {
      for (const docId of [...this.enrichPending.keys()]) this.bumpEnrichGeneration(docId)
      this.enrichPending.clear()
      this.abortActiveEnrichment()
      this.notifyEnrichWaiters()
    }
  }

  private cancelEnrichmentsForDoc(docId: string): void {
    this.enrichPending.delete(docId)
    this.bumpEnrichGeneration(docId)
    if (this.enrichActive?.docId === docId) this.abortActiveEnrichment()
    this.notifyEnrichWaiters()
  }

  private cancelEnrichmentsForKb(kbId: string): void {
    for (const [docId, entry] of [...this.enrichPending.entries()]) {
      if (entry.kbId !== kbId) continue
      this.enrichPending.delete(docId)
      this.bumpEnrichGeneration(docId)
    }
    const active = this.enrichActive
    if (active !== undefined && active.kbId === kbId) {
      this.bumpEnrichGeneration(active.docId)
      this.abortActiveEnrichment()
    }
    this.notifyEnrichWaiters()
  }

  private scheduleEnrichment(doc: KbDocumentRow): void {
    if (this.disposed) return
    if (doc.status !== 'completed') return
    if (isInlineImageAsset(doc)) return
    if (!this.extensionRegistry.hasEnrichers()) return
    const version = `${doc.content_sha256}:${doc.updated_at}`
    const existing = this.enrichPending.get(doc.id)
    if (existing !== undefined && existing.version === version) return
    const active = this.enrichActive
    if (active !== undefined && active.docId === doc.id) {
      if (active.version === version) return
      this.bumpEnrichGeneration(doc.id)
      this.abortActiveEnrichment()
    }
    if (existing === undefined && this.enrichPending.size >= MAX_ENRICH_PENDING) {
      this.warn(`enrichment queue is full (${MAX_ENRICH_PENDING}); dropping document ${doc.id}`)
      return
    }
    const generation = this.enrichGenerations.get(doc.id) ?? 0
    this.enrichPending.set(doc.id, { docId: doc.id, kbId: doc.kb_id, version, generation })
    this.startEnrichLoop()
  }

  private startEnrichLoop(): void {
    if (this.disposed || this.enrichLoop !== undefined) return
    this.enrichLoop = this.runEnrichLoop()
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        this.warn(`enrichment loop failed: ${message}`)
      })
      .finally(() => {
        this.enrichLoop = undefined
        this.notifyEnrichWaiters()
        if (!this.disposed && this.enrichPending.size > 0) this.startEnrichLoop()
      })
  }

  private async runEnrichLoop(): Promise<void> {
    while (!this.disposed) {
      const pair = this.enrichPending.entries().next()
      if (pair.done === true) break
      const docId = pair.value[0]
      const entry = pair.value[1]
      this.enrichPending.delete(docId)
      const generation = this.enrichGenerations.get(docId) ?? 0
      if (entry.generation !== generation) {
        this.notifyEnrichWaiters()
        continue
      }
      const active: ActiveEnrichment = {
        docId,
        kbId: entry.kbId,
        version: entry.version,
        generation,
        controllers: new Set<AbortController>()
      }
      this.enrichActive = active
      try {
        await this.runEnrichmentChain(docId, entry.kbId, generation)
      } catch (error) {
        if (!this.disposed) {
          this.warn(`enrichment failed for document ${docId}: ${error instanceof Error ? error.message : String(error)}`)
        }
      } finally {
        if (this.enrichActive === active) this.enrichActive = undefined
        this.notifyEnrichWaiters()
      }
    }
  }

  private trackEnricherController(id: string, controller: AbortController): void {
    let set = this.activeEnricherControllers.get(id)
    if (set === undefined) {
      set = new Set<AbortController>()
      this.activeEnricherControllers.set(id, set)
    }
    set.add(controller)
    this.enrichActive?.controllers.add(controller)
  }

  private untrackEnricherController(id: string, controller: AbortController): void {
    const set = this.activeEnricherControllers.get(id)
    if (set !== undefined) {
      set.delete(controller)
      if (set.size === 0) this.activeEnricherControllers.delete(id)
    }
    this.enrichActive?.controllers.delete(controller)
  }

  private enrichmentStillCurrent(
    registration: RegisteredEnricher,
    generation: number,
    docId: string
  ): boolean {
    if (this.disposed) return false
    if (!this.extensionRegistry.isEnricherCurrent(registration)) return false
    return (this.enrichGenerations.get(docId) ?? 0) === generation
  }

  private async readEnricherContent(doc: KbDocumentRow): Promise<string> {
    if (doc.kind === 'text' && doc.storage_id !== '' && !isCustomExtractorDoc(doc)) {
      try {
        const bytes = await this.store.readBlob(doc.storage_id)
        if (bytes !== undefined) return new TextDecoder().decode(bytes)
      } catch {
        // fall through to chunk reconstruction
      }
    }
    const chunks = await this.store.listChunks(doc.id)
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

  private async runEnrichmentChain(docId: string, kbId: string, generation: number): Promise<void> {
    if (this.disposed) return
    const doc = await this.store.getDocument(docId)
    if (doc === undefined || doc.kb_id !== kbId || doc.status !== 'completed' || isInlineImageAsset(doc)) return
    if ((this.enrichGenerations.get(docId) ?? 0) !== generation) return
    const registrations = this.extensionRegistry.enrichersForKind(doc.kind)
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
      if (!this.enrichmentStillCurrent(registration, generation, docId)) break
      const controller = new AbortController()
      this.trackEnricherController(registration.id, controller)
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
        if (this.enrichmentStillCurrent(registration, generation, docId)) {
          const message = error instanceof Error ? error.message : String(error)
          this.warn(`enricher ${registration.id} failed for document ${docId}: ${message}`)
        }
        continue
      } finally {
        this.untrackEnricherController(registration.id, controller)
      }
      if (!this.enrichmentStillCurrent(registration, generation, docId)) break
      if (controller.signal.aborted) continue
      const parsed = validateEnricherOutput(raw, doc)
      if (parsed === undefined) {
        this.warn(`enricher ${registration.id} returned an invalid result for document ${docId}`)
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
    if (outcomes.length === 0 || this.disposed) return
    const finalSha = nextContent !== undefined
      ? canonicalEnricherContentHash(doc, nextContent)
      : currentSha
    await this.enqueue(`kb:${kbId}`, async () => {
      if (this.disposed) return
      await this.applyEnrichmentOutcomes(docId, kbId, generation, nextContent, outcomes, finalSha)
    })
  }

  private async applyEnrichmentOutcomes(
    docId: string,
    kbId: string,
    generation: number,
    finalContent: string | undefined,
    outcomes: readonly EnricherOutcome[],
    finalSha: string
  ): Promise<void> {
    const latest = await this.store.getDocument(docId)
    if (latest === undefined || latest.kb_id !== kbId || latest.status !== 'completed' || isInlineImageAsset(latest)) return
    if ((this.enrichGenerations.get(docId) ?? 0) !== generation) return
    const meta = parseMetaJson(latest.meta_json)
    const prior = readEnrichmentRecords(meta)
    const nextRecord: Record<string, EnrichmentRecord> = { ...prior }
    const now = this.now()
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
        await this.applyContentUpdate(latest, {
          content: finalContent,
          ...(addedTags.length > 0 ? { tags: nextExplicitTags } : {}),
          metaPatch: { enrichments: fitted },
          skipEnrichers: true
        })
        return
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.warn(`enricher content update failed for document ${docId}: ${message}`)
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
        this.warn(`enricher PDF content update failed for document ${docId}: ${message}`)
      }
    }

    const current = (await this.store.getDocument(docId)) ?? latest
    if (current.status !== 'completed' || (this.enrichGenerations.get(docId) ?? 0) !== generation) return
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
      this.warn(`enrichment metadata overflow for document ${docId}; result dropped`)
      return
    }
    const updated = await this.store.updateDocument(current.id, { meta_json: json })
    if (updated !== undefined) this.applyDocMetadataToCache(updated)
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
    const chunkedProbe = chunkDocument({
      title: doc.title,
      content: redacted.text,
      docDate: doc.doc_date,
      fileName: doc.file_name
    })
    const totals = await this.store.totals(doc.kb_id)
    const projected: KbDocumentTotals = {
      docCount: totals.docCount,
      totalChars: Math.max(0, totals.totalChars - Math.max(0, doc.char_count) + chunkedProbe.charCount)
    }
    const canVectorSync = chunkedProbe.chunks.length > 0 &&
      await this.shouldAutoVectorizeKb(doc.kb_id, projected)
    baseMeta['vectorIndexed'] = false
    if (canVectorSync) baseMeta['vectorPending'] = true
    else delete baseMeta['vectorPending']
    if (redacted.redacted) baseMeta['redactionAudit'] = { redacted: true, counts: redacted.counts }
    const nextMeta: Record<string, unknown> = { ...baseMeta, enrichments: fitEnrichments(baseMeta, enrichments) }
    const metaJson = JSON.stringify(nextMeta)
    if (new TextEncoder().encode(metaJson).byteLength > MAX_META_BYTES) {
      throw new Error('meta exceeds limit')
    }
    const oldChunks = await this.store.listChunks(doc.id)
    const oldVectorized = isVectorIndexed(doc)
    this.vectorSync.cancelDoc(doc.kb_id, doc.id)
    this.transcribeQueue.cancelDoc(doc.kb_id, doc.id)
    const chunkRows = await this.store.replaceChunks(doc.kb_id, doc.id, chunkedProbe.chunks, {
      existingRows: oldChunks
    })
    const updated = await this.store.updateDocument(doc.id, {
      status: 'completed',
      error_message: null,
      chunk_count: chunkRows.length,
      char_count: chunkedProbe.charCount,
      toc_json: JSON.stringify(chunkedProbe.toc),
      meta_json: metaJson
    })
    if (updated === undefined) return undefined
    this.applySavedDocumentToCache(doc.kb_id, oldChunks, chunkRows, updated)
    const removeIds = oldVectorized ? oldChunks.map((chunk) => chunk.id) : []
    this.scheduleVectorSync(doc.kb_id, doc.id, removeIds, canVectorSync)
    if (oldVectorized && !canVectorSync) this.vectorizedKbs.delete(doc.kb_id)
    await this.maybeScheduleAutoVectorBackfill(doc.kb_id)
    return updated
  }

  async upsertBySourceKey(input: KbUpsertSourceInput): Promise<KbUpsertSourceResult> {
    const kbId = typeof input.kbId === 'string' ? input.kbId.trim() : ''
    if (kbId === '') throw new InvalidArgumentError('kbId is required')
    if (this.findKb(kbId) === undefined) throw new InvalidArgumentError('knowledge base not found')
    const sourceKey = typeof input.sourceKey === 'string' ? input.sourceKey.trim() : ''
    if (sourceKey === '') throw new InvalidArgumentError('sourceKey is required')
    if (sourceKey.length > MAX_SOURCE_KEY_CHARS) {
      throw new InvalidArgumentError(`sourceKey exceeds ${MAX_SOURCE_KEY_CHARS} characters`)
    }
    if (typeof input.title !== 'string' || input.title.trim() === '') {
      throw new InvalidArgumentError('title is required')
    }
    validateTextLength(input.title.trim(), MAX_TITLE_CHARS, 'title')
    if (typeof input.content !== 'string' || input.content.trim() === '') {
      throw new InvalidArgumentError('content is required')
    }
    validateTextLength(input.content, MAX_INGEST_TEXT_CHARS, 'content')
    const normalized = input.content.replace(/\r\n?/gu, '\n')
    const redactedNormalized = redactSecrets(normalized).text
    if (new TextEncoder().encode(redactedNormalized).byteLength > MAX_INGEST_TEXT_BYTES) {
      throw new InvalidArgumentError(`content exceeds ${MAX_INGEST_TEXT_BYTES} bytes`)
    }
    const contentHash = sha256Hex(redactedNormalized)
    const tags = normalizeTags(input.tags)
    const folderPath = input.folderPath === undefined ? undefined : validateIngestFolderPath(input.folderPath)
    const docDate = input.docDate === undefined ? undefined : normalizeDateField(input.docDate, 'doc_date')
    const effectiveFrom = input.effectiveFrom === undefined
      ? undefined
      : normalizeDateField(input.effectiveFrom, 'effective_from')
    const effectiveUntil = input.effectiveUntil === undefined
      ? undefined
      : normalizeDateField(input.effectiveUntil, 'effective_until')
    const sourcePath = input.sourcePath === undefined ? undefined : validateIngestSourcePath(input.sourcePath)
    if (input.fileName !== undefined) {
      validateTextLength(input.fileName.trim(), MAX_FILE_NAME_CHARS, 'fileName')
    }
    return this.enqueue(`source:${kbId}:${sourceKey}`, async () => {
      const docs = await this.store.listDocuments(kbId)
      let existing: KbDocumentRow | undefined
      for (const row of docs) {
        if (row.kb_id !== kbId) continue
        const meta = parseMetaJson(row.meta_json)
        if (meta['sourceKey'] === sourceKey) {
          existing = row
          break
        }
      }
      if (existing !== undefined && existing.content_sha256 === contentHash) {
        const redactedTitle = redactSecrets(input.title.trim()).text
        const existingMeta = parseMetaJson(existing.meta_json)
        const existingTags = metaTags(existing.meta_json)
        const tagsSame = tags === undefined || (
          existingTags.length === tags.length &&
          existingTags.every((tag, index) => tag === tags[index])
        )
        const titleChanged = redactedTitle !== existing.title
        const folderChanged = folderPath !== undefined && folderPath !== normalizeFolderPath(existing.folder_path)
        const docDateChanged = docDate !== undefined && docDate !== existing.doc_date
        const effectiveFromChanged = effectiveFrom !== undefined && effectiveFrom !== existing.effective_from
        const effectiveUntilChanged = effectiveUntil !== undefined && effectiveUntil !== existing.effective_until
        const sourcePathChanged = sourcePath !== undefined && sourcePath !== existing.source_path
        const metaSourcePathChanged = sourcePath !== undefined && existingMeta['sourcePath'] !== sourcePath
        if (
          !titleChanged &&
          !folderChanged &&
          !docDateChanged &&
          !effectiveFromChanged &&
          !effectiveUntilChanged &&
          !sourcePathChanged &&
          !metaSourcePathChanged &&
          tagsSame
        ) {
          return {
            doc: this.docListView(existing),
            duplicate: true,
            indexed: existing.status === 'completed',
            updated: false,
            created: false,
            unchanged: true
          }
        }
        const targetId = existing.id
        const updated = await this.enqueue(`kb:${kbId}`, async () => {
          const latest = await this.store.getDocument(targetId)
          if (latest === undefined || latest.kb_id !== kbId) return undefined
          const nextMeta: Record<string, unknown> = { ...parseMetaJson(latest.meta_json) }
          const patch: Partial<KbDocumentRow> = {}
          if (redactedTitle !== latest.title) patch.title = redactedTitle
          if (folderPath !== undefined && folderPath !== normalizeFolderPath(latest.folder_path)) {
            patch.folder_path = folderPath
          }
          if (docDate !== undefined && docDate !== latest.doc_date) patch.doc_date = docDate
          if (effectiveFrom !== undefined && effectiveFrom !== latest.effective_from) patch.effective_from = effectiveFrom
          if (effectiveUntil !== undefined && effectiveUntil !== latest.effective_until) patch.effective_until = effectiveUntil
          if (sourcePath !== undefined && sourcePath !== latest.source_path) patch.source_path = sourcePath
          if (sourcePath !== undefined && nextMeta['sourcePath'] !== sourcePath) nextMeta['sourcePath'] = sourcePath
          if (tags !== undefined) {
            const latestTags = metaTags(latest.meta_json)
            const same = latestTags.length === tags.length && latestTags.every((tag, index) => tag === tags[index])
            if (!same) {
              const fmTags = metaFrontmatterOf(nextMeta)?.tags ?? []
              const merged = mergeTags(tags, fmTags)
              if (merged.length > 0) nextMeta['tags'] = merged
              else delete nextMeta['tags']
              if (tags.length > 0) nextMeta['explicitTags'] = tags
              else delete nextMeta['explicitTags']
            }
          }
          if (nextMeta['sourceKey'] !== sourceKey) nextMeta['sourceKey'] = sourceKey
          const metaJson = buildMetaJson({}, [], nextMeta)
          if (Object.keys(patch).length === 0 && metaJson === latest.meta_json) return latest
          patch.meta_json = metaJson
          return this.store.updateDocument(latest.id, patch)
        })
        if (updated === undefined) throw new InvalidArgumentError('source document disappeared during update')
        this.applyDocMetadataToCache(updated)
        return {
          doc: this.docListView(updated),
          duplicate: true,
          indexed: updated.status === 'completed',
          updated: true,
          created: false,
          unchanged: false
        }
      }
      if (existing !== undefined) {
        const targetId = existing.id
        const updated = await this.enqueue(`kb:${kbId}`, async () => {
          const latest = await this.store.getDocument(targetId)
          if (latest === undefined || latest.kb_id !== kbId) return undefined
          return this.applyContentUpdate(latest, {
            content: normalized,
            title: input.title,
            ...(input.fileName === undefined ? {} : { fileName: input.fileName }),
            ...(folderPath === undefined ? {} : { folderPath }),
            ...(sourcePath === undefined ? {} : { sourcePath }),
            ...(tags === undefined ? {} : { tags }),
            ...(docDate === undefined ? {} : { docDate }),
            ...(effectiveFrom === undefined ? {} : { effectiveFrom }),
            ...(effectiveUntil === undefined ? {} : { effectiveUntil }),
            metaPatch: { sourceKey, ...(sourcePath === undefined ? {} : { sourcePath }) }
          })
        })
        if (updated === undefined) throw new InvalidArgumentError('source document disappeared during update')
        return {
          doc: this.docListView(updated),
          duplicate: true,
          indexed: updated.status === 'completed',
          updated: true,
          created: false,
          unchanged: false
        }
      }
      const result = await this.ingestText(
        {
          kbId,
          title: input.title,
          content: normalized,
          ...(input.fileName === undefined ? {} : { fileName: input.fileName }),
          ...(folderPath === undefined ? {} : { folderPath }),
          ...(tags === undefined ? {} : { tags }),
          ...(docDate === undefined ? {} : { docDate }),
          ...(effectiveFrom === undefined ? {} : { effectiveFrom }),
          ...(effectiveUntil === undefined ? {} : { effectiveUntil }),
          ...(sourcePath === undefined ? {} : { sourcePath }),
          meta: { sourceKey, ...(sourcePath === undefined ? {} : { sourcePath }) }
        },
        { bypassDuplicate: true }
      )
      return {
        doc: result.doc,
        duplicate: false,
        indexed: result.indexed,
        updated: false,
        created: true,
        unchanged: false
      }
    })
  }

  // ---- deletion -----------------------------------------------------------

  async deleteDoc(docId: string): Promise<KbDocumentDeleteResult> {
    const doc = await this.store.getDocument(docId)
    if (doc === undefined) {
      return { deleted: false, removedDocs: [], removedChunks: 0, removedBlobs: [] }
    }
    return this.enqueue(`kb:${doc.kb_id}`, async () => {
      const plan = await this.store.planDocumentDeletion(docId)
      if (plan.docs.length === 0) {
        return { deleted: false, removedDocs: [], removedChunks: 0, removedBlobs: [] }
      }
      for (const item of plan.docs) {
        this.cancelEnrichmentsForDoc(item.id)
        this.vectorSync.cancelDoc(item.kb_id, item.id)
        this.transcribeQueue.cancelDoc(item.kb_id, item.id)
        this.cancelMultimodalForDoc(item.id)
      }
      const vectorized = plan.docs.some((item) => isVectorIndexed(item))
      if (vectorized && plan.chunkIds.length > 0) {
        await this.removeVectorsSafely(doc.kb_id, plan.chunkIds)
        this.vectorizedKbs.delete(doc.kb_id)
      }
      const result = await this.store.applyDocumentDeletion(plan)
      this.multimodalPendingScan = undefined
      if (isInlineImageAsset(doc) && doc.parent_doc_id !== null) {
        await this.clearParentDirectPendingIfSatisfied(doc.kb_id, doc)
      }
      this.applyDeletionToCache(doc.kb_id, plan.docs, plan.chunkIds)
      return { deleted: true, ...result }
    })
  }

  // ---- calendar layer -----------------------------------------------------

  async listCalendarItems(input: {
    month?: string | undefined
    date?: string | undefined
    start?: string | undefined
    end?: string | undefined
    kbId?: string | undefined
    scope?: KbDocBriefScope | undefined
  }): Promise<KbCalendarItem[]> {
    const kbIds = input.kbId !== undefined
      ? [input.kbId]
      : this.kbs.length > 0
        ? this.kbs.map((kb) => kb.id)
        : [this.defaultKbId]
    const items: KbCalendarItem[] = []
    for (const kbId of kbIds) {
      if (!this.canReadKb(input.scope, kbId)) continue
      const docs = await this.store.listDocuments(kbId, { excludeImages: true })
      for (const doc of docs) {
        if (doc.kb_id !== kbId || doc.doc_date === null || doc.doc_date === '') continue
        if (input.month !== undefined && !doc.doc_date.startsWith(input.month)) continue
        if (input.date !== undefined && doc.doc_date !== input.date) continue
        if (input.start !== undefined && doc.doc_date < input.start) continue
        if (input.end !== undefined && doc.doc_date > input.end) continue
        items.push({
          id: `kb:${kbId}:${doc.id}`,
          date: doc.doc_date,
          title: doc.title,
          summary: this.kbMeta(kbId).name,
          link: `/kb?kbId=${encodeURIComponent(kbId)}&docId=${encodeURIComponent(doc.id)}`,
          meta: { kbId, docId: doc.id }
        })
        if (items.length >= MAX_CALENDAR_ITEMS) break
      }
      if (items.length >= MAX_CALENDAR_ITEMS) break
    }
    return items.sort((left, right) => left.date.localeCompare(right.date) || left.title.localeCompare(right.title))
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

  // ---- lifecycle ----------------------------------------------------------

  dispose(): Promise<void> {
    if (this.disposePromise !== undefined) return this.disposePromise
    this.disposed = true
    this.removeRecoveryListener?.()
    this.multimodalQueue.length = 0
    this.multimodalQueuedDocs.clear()
    this.multimodalRerunDocs.clear()
    this.multimodalDocKb.clear()
    this.multimodalGenerations.clear()
    this.multimodalRecoveringDocs.clear()
    this.multimodalOverflowTasks.clear()
    this.multimodalRecoverQueued = false
    this.multimodalPendingScan = undefined
    const multimodalIdle: Promise<void>[] = [...this.multimodalActiveDocs.values()]
    if (this.multimodalRunning !== undefined) multimodalIdle.push(this.multimodalRunning)
    if (this.multimodalRecoverRunning !== undefined) multimodalIdle.push(this.multimodalRecoverRunning)
    this.extensionRegistry.clear()
    this.enrichPending.clear()
    this.enrichGenerations.clear()
    this.activeEnricherControllers.clear()
    this.abortActiveEnrichment()
    for (const waiter of [...this.enrichWaiters]) waiter()
    this.enrichWaiters.clear()
    if (this.orphanTimer !== undefined) {
      clearTimeout(this.orphanTimer)
      this.orphanTimer = undefined
    }
    if (this.warmupHandle !== undefined) {
      clearImmediate(this.warmupHandle)
      this.warmupHandle = undefined
    }
    for (const timer of [...this.backfillTimers]) clearTimeout(timer)
    this.backfillTimers.clear()
    for (const abort of [...this.backfillWaiters]) abort()
    this.backfillWaiters.clear()
    this.notifyBackfillCapacity()
    this.backfillCapacityWaiters.clear()
    this.docSettleWaiters.clear()
    this.backfillTokens.clear()
    this.backfillTasks.clear()
    this.backfillGenerations.clear()
    this.orphanSuspects.clear()
    this.eg2Router.dispose()
    this.transcribeQueue.dispose()
    this.transcribePdfSnapshots.clear()
    this.vectorSync.dispose()
    this.reranker.dispose()
    const jobsDisposed = this.jobs.dispose()
    const pendingQueues = [...this.queues.values()]
    for (const idle of multimodalIdle) pendingQueues.push(idle.then(() => undefined, () => undefined))
    this.vectorizedKbs.clear()
    this.indexCache.clear()
    this.cacheVersions.clear()
    this.metaRows.clear()
    this.warming.clear()
    this.loadingIndexes.clear()
    this.queues.clear()
    this.disposePromise = Promise.all([jobsDisposed, ...pendingQueues]).then(
      () => undefined,
      () => undefined
    )
    return this.disposePromise
  }

  get isDisposed(): boolean {
    return this.disposed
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

export { BLOB_DIR_NAME }
