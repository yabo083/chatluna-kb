/**
 * Two-table persistence (`kb_documents`, `kb_chunks`) plus content-addressed
 * blobs at `blobs/<sha256>.<ext>`.
 *
 * Invariants:
 * - Deleting a document collects exact chunk IDs BEFORE removing rows so the
 *   vector layer can receive only existing IDs (luna-vdb throws if any ID is missing).
 * - A blob is removed only when no remaining kb_documents row references its storage_id.
 * - Document rows and chunk rows are the single source of truth; derived BM25/vector
 *   indexes are rebuilt from them.
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Query, Tables } from '@cordisjs/plugin-database'
import {
  BLOB_DIR_NAME,
  KB_CHUNKS_TABLE,
  KB_DOCUMENTS_TABLE,
  KB_META_TABLE,
  KB_RULES_TABLE,
  KB_SETTINGS_TABLE,
  type KbChunkDraft,
  type KbChunkRow,
  type KbDocKind,
  type KbDocStatus,
  type KbDocumentRow,
  type KbMetaRow,
  type KbRuleRow,
  type KbSettingsRow
} from '../types.ts'
import { folderMatches, normalizeFolderPath } from '../infra/folder-path.ts'
import { sanitizeTags } from '../infra/tags.ts'
import {
  assertSafeStorageId,
  extensionOf,
  fileTypeOfExtension,
  SecurityError
} from '../infra/security.ts'

function metaTags(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return []
    return sanitizeTags(Reflect.get(parsed, 'tags'))
  } catch {
    return []
  }
}

export interface KbDatabaseQueryOptions {
  limit?: number | undefined
  offset?: number | undefined
  sort?: Readonly<Record<string, 'asc' | 'desc'>> | undefined
  fields?: readonly string[] | undefined
}

export interface KbDatabase {
  /** True when `get` honors Minato cursor options (`offset`, `sort`, `fields`). */
  readonly supportsCursorOptions?: boolean | undefined
  get<K extends keyof Tables>(
    table: K,
    query?: Query<Tables[K]> | Readonly<Record<string, unknown>>,
    options?: KbDatabaseQueryOptions
  ): Promise<Tables[K][]>
  count?<K extends keyof Tables>(
    table: K,
    query?: Query<Tables[K]> | Readonly<Record<string, unknown>>
  ): Promise<number>
  upsert<K extends keyof Tables>(table: K, rows: readonly Tables[K][]): Promise<void>
  remove<K extends keyof Tables>(table: K, query: Query<Tables[K]>): Promise<void>
}

export interface KbStoreOptions {
  db: KbDatabase
  blobsDir: string
  now?: () => number
  newId?: () => string
}

export interface KbListDocumentsOptions {
  status?: KbDocStatus | undefined
  kind?: KbDocKind | undefined
  parentDocId?: string | null | undefined
  excludeImages?: boolean | undefined
  excludeChildImages?: boolean | undefined
  keyword?: string | undefined
  folder?: string | undefined
  tags?: readonly string[] | undefined
  limit?: number | undefined
  offset?: number | undefined
}

export interface KbDocumentPage {
  rows: KbDocumentRow[]
  total: number
}

export interface KbChunkInsert extends KbChunkDraft {
  id?: string
}

export interface KbReplaceChunksOptions {
  /** Known rows currently stored for this document; skips the discovery read. */
  existingRows?: readonly KbChunkRow[] | undefined
  /** Known existing chunk ids; skips the discovery read when provided (even empty). */
  existingIds?: readonly string[] | undefined
}

export interface KbDocumentTotals {
  docCount: number
  totalChars: number
}

export interface KbDocumentDeletionPlan {
  docs: KbDocumentRow[]
  chunkIds: string[]
  storageIds: string[]
}

export interface KbDocumentDeletionResult {
  removedDocs: string[]
  removedChunks: number
  removedBlobs: string[]
}

export interface KbBlobWriteResult {
  storageId: string
  sha256: string
  byteSize: number
}

function normalizedBlobExt(extOrFileName: string): string {
  const raw = extOrFileName.includes('.') ? extensionOf(extOrFileName) : extOrFileName.replace(/^\./u, '')
  const ext = raw.toLowerCase()
  if (fileTypeOfExtension(ext) === undefined) {
    throw new SecurityError('UNSUPPORTED_TYPE', `unsupported blob extension: ${ext}`)
  }
  return ext
}

/** Pure helper so callers can pin a content-addressed blob before writing it. */
export function blobStorageId(sha256: string, extOrFileName: string): string {
  return `${sha256}.${normalizedBlobExt(extOrFileName)}`
}

const DB_ID_BATCH_SIZE = 400

const DOC_STATS_FIELDS = [
  'id',
  'kb_id',
  'kind',
  'parent_doc_id',
  'status',
  'chunk_count',
  'char_count',
  'meta_json'
] as const

const DOC_LIST_FIELDS = [
  'id',
  'kb_id',
  'title',
  'file_name',
  'source_path',
  'content_sha256',
  'storage_id',
  'kind',
  'parent_doc_id',
  'anchor_chunk_index',
  'mime',
  'byte_size',
  'width',
  'height',
  'status',
  'error_message',
  'chunk_count',
  'char_count',
  'meta_json',
  'doc_date',
  'effective_from',
  'effective_until',
  'folder_path',
  'created_at',
  'updated_at'
] as const

function uniqueNonEmptyIds(ids: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const id of ids) {
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

export class KbStore {
  readonly db: KbDatabase
  readonly blobsDir: string
  readonly now: () => number
  readonly newId: () => string
  private readonly pinnedBlobs = new Map<string, number>()

  constructor(options: KbStoreOptions) {
    this.db = options.db
    this.blobsDir = options.blobsDir
    this.now = options.now ?? (() => Date.now())
    this.newId = options.newId ?? (() => randomUUID())
  }

  // ---- documents ----------------------------------------------------------

  async getDocument(id: string): Promise<KbDocumentRow | undefined> {
    if (id === '') return undefined
    const rows = await this.db.get(KB_DOCUMENTS_TABLE, { id })
    return rows[0]
  }

  /** Batch PK lookup for documents, chunked to stay under SQLite bind-parameter limits. */
  async getDocumentsByIds(ids: readonly string[]): Promise<KbDocumentRow[]> {
    const unique = uniqueNonEmptyIds(ids)
    if (unique.length === 0) return []
    const out: KbDocumentRow[] = []
    for (let offset = 0; offset < unique.length; offset += DB_ID_BATCH_SIZE) {
      const slice = unique.slice(offset, offset + DB_ID_BATCH_SIZE)
      const rows = await this.db.get(KB_DOCUMENTS_TABLE, { id: slice })
      for (const row of rows) out.push(row)
    }
    return out
  }

  /** Lightweight projection for KB stats & overview, skipping `toc_json` on cursor-capable DBs. */
  async listDocumentsForStats(kbId: string): Promise<KbDocumentRow[]> {
    if (this.db.supportsCursorOptions === true) {
      return this.db.get(KB_DOCUMENTS_TABLE, { kb_id: kbId }, { fields: DOC_STATS_FIELDS })
    }
    return this.db.get(KB_DOCUMENTS_TABLE, { kb_id: kbId })
  }

  private async filteredDocuments(
    kbId: string,
    options: KbListDocumentsOptions
  ): Promise<KbDocumentRow[]> {
    const query: Record<string, unknown> = { kb_id: kbId }
    if (options.status !== undefined) query['status'] = options.status
    if (options.kind !== undefined) query['kind'] = options.kind
    if (options.parentDocId !== undefined) query['parent_doc_id'] = options.parentDocId
    const rows = this.db.supportsCursorOptions === true
      ? await this.db.get(KB_DOCUMENTS_TABLE, query, { fields: DOC_LIST_FIELDS })
      : await this.db.get(KB_DOCUMENTS_TABLE, query)
    const keyword = (options.keyword ?? '').trim().toLowerCase()
    const folder = normalizeFolderPath(options.folder)
    const requestedTags = (options.tags ?? []).map((tag) => tag.trim()).filter((tag) => tag !== '')
    const filtered = rows.filter((row) => {
      if (row.kb_id !== kbId) return false
      if (options.status !== undefined && row.status !== options.status) return false
      if (options.kind !== undefined && row.kind !== options.kind) return false
      if (options.excludeImages === true && row.kind === 'image') return false
      if (options.excludeChildImages === true && row.kind === 'image' && row.parent_doc_id !== null && row.parent_doc_id !== '') {
        return false
      }
      if (options.parentDocId !== undefined && row.parent_doc_id !== options.parentDocId) return false
      if (folder !== '' && !folderMatches(normalizeFolderPath(row.folder_path), folder)) return false
      if (requestedTags.length > 0) {
        const rowTags = metaTags(row.meta_json)
        if (!requestedTags.every((tag) => rowTags.includes(tag))) return false
      }
      if (keyword !== '') {
        const haystack =
          `${row.title}\n${row.file_name}\n${row.source_path}\n${normalizeFolderPath(row.folder_path)}`.toLowerCase()
        if (!haystack.includes(keyword)) return false
      }
      return true
    })
    filtered.sort((left, right) => right.updated_at - left.updated_at || left.id.localeCompare(right.id))
    return filtered.map((row) => (typeof row.toc_json === 'string' ? row : { ...row, toc_json: '[]' }))
  }

  private buildPushdownDocQuery(
    kbId: string,
    options: KbListDocumentsOptions
  ): Record<string, unknown> | undefined {
    if (this.db.supportsCursorOptions !== true || typeof this.db.count !== 'function') return undefined
    const keyword = (options.keyword ?? '').trim()
    const folder = normalizeFolderPath(options.folder)
    const hasTags = (options.tags ?? []).some((tag) => tag.trim() !== '')
    if (keyword !== '' || folder !== '' || hasTags) return undefined
    if (options.excludeImages === true && options.kind === 'image') return undefined
    const clauses: Record<string, unknown>[] = [{ kb_id: kbId }]
    if (options.status !== undefined) clauses.push({ status: options.status })
    if (options.kind !== undefined) clauses.push({ kind: options.kind })
    if (options.parentDocId !== undefined) clauses.push({ parent_doc_id: options.parentDocId })
    if (options.excludeImages === true) clauses.push({ kind: { $ne: 'image' } })
    if (options.excludeChildImages === true && options.parentDocId === undefined && options.excludeImages !== true) {
      clauses.push({
        $or: [{ kind: { $ne: 'image' } }, { parent_doc_id: null }, { parent_doc_id: '' }]
      })
    }
    return clauses.length === 1 ? clauses[0] : { $and: clauses }
  }

  async listDocumentsPage(
    kbId: string,
    options: KbListDocumentsOptions = {}
  ): Promise<KbDocumentPage> {
    const offset = Math.max(0, Math.trunc(options.offset ?? 0))
    const limit = options.limit === undefined ? undefined : Math.max(0, Math.trunc(options.limit))
    const pushdownQuery = limit !== undefined ? this.buildPushdownDocQuery(kbId, options) : undefined
    if (pushdownQuery !== undefined && typeof this.db.count === 'function') {
      try {
        const [total, rows] = await Promise.all([
          this.db.count(KB_DOCUMENTS_TABLE, pushdownQuery),
          limit === 0
            ? Promise.resolve<KbDocumentRow[]>([])
            : this.db.get(KB_DOCUMENTS_TABLE, pushdownQuery, {
                fields: DOC_LIST_FIELDS,
                sort: { updated_at: 'desc', id: 'asc' },
                offset,
                limit
              })
        ])
        const normalized = rows.map((row) => (typeof row.toc_json === 'string' ? row : { ...row, toc_json: '[]' }))
        return { rows: normalized, total }
      } catch {
        // Fall back to in-JS filtering if a host DB driver lacks cursor/eval support.
      }
    }
    const filtered = await this.filteredDocuments(kbId, options)
    const total = filtered.length
    const rows = limit === undefined
      ? filtered.slice(offset)
      : filtered.slice(offset, offset + limit)
    return { rows, total }
  }

  async listDocuments(kbId: string, options: KbListDocumentsOptions = {}): Promise<KbDocumentRow[]> {
    const page = await this.listDocumentsPage(kbId, options)
    return page.rows
  }

  async listChildAssets(parentDocId: string): Promise<KbDocumentRow[]> {
    const rows = await this.db.get(KB_DOCUMENTS_TABLE, { parent_doc_id: parentDocId })
    return rows.filter((row) => row.parent_doc_id === parentDocId && row.kind === 'image')
  }

  /** Batch lookup of inline child image assets for a set of parent document IDs. */
  async listChildAssetsForDocs(parentDocIds: readonly string[]): Promise<KbDocumentRow[]> {
    const unique = uniqueNonEmptyIds(parentDocIds)
    if (unique.length === 0) return []
    const wanted = new Set(unique)
    const out: KbDocumentRow[] = []
    for (let offset = 0; offset < unique.length; offset += DB_ID_BATCH_SIZE) {
      const slice = unique.slice(offset, offset + DB_ID_BATCH_SIZE)
      const rows = await this.db.get(KB_DOCUMENTS_TABLE, { parent_doc_id: slice })
      for (const row of rows) {
        if (row.kind === 'image' && row.parent_doc_id !== null && wanted.has(row.parent_doc_id)) {
          out.push(row)
        }
      }
    }
    return out
  }

  async listDocumentsByStatus(status: KbDocStatus): Promise<KbDocumentRow[]> {
    const rows = await this.db.get(KB_DOCUMENTS_TABLE, { status })
    return rows.filter((row) => row.status === status)
  }

  /**
   * Bounded pushdown query for docs whose metadata carries `multimodalEmbedPending: true`.
   * The database filters by the raw meta marker and applies LIMIT; malformed JSON rows skip.
   */
  async listPendingMultimodalDocuments(limit = 5_000): Promise<KbDocumentRow[]> {
    const bounded = Math.min(5_000, Math.max(1, Math.trunc(Number.isFinite(limit) ? limit : 5_000)))
    const query: Readonly<Record<string, unknown>> = {
      meta_json: { $regex: /"multimodalEmbedPending"\s*:\s*true/u }
    }
    const rows = await this.db.get(KB_DOCUMENTS_TABLE, query, { limit: bounded })
    const pending: KbDocumentRow[] = []
    for (const row of rows) {
      if (pending.length >= bounded) break
      let meta: unknown
      try {
        meta = JSON.parse(row.meta_json)
      } catch {
        continue
      }
      if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) continue
      if (Reflect.get(meta, 'multimodalEmbedPending') !== true) continue
      pending.push(row)
    }
    return pending
  }

  async findDuplicateDocument(kbId: string, sha256: string, kind: KbDocKind): Promise<KbDocumentRow | undefined> {
    const rows = await this.db.get(KB_DOCUMENTS_TABLE, { kb_id: kbId, content_sha256: sha256 })
    return rows.find(
      (row) =>
        row.kb_id === kbId &&
        row.content_sha256 === sha256 &&
        row.kind === kind &&
        row.parent_doc_id === null
    )
  }

  async upsertDocument(doc: KbDocumentRow): Promise<KbDocumentRow> {
    await this.db.upsert(KB_DOCUMENTS_TABLE, [doc])
    return doc
  }

  async updateDocument(id: string, patch: Partial<KbDocumentRow>): Promise<KbDocumentRow | undefined> {
    const existing = await this.getDocument(id)
    if (existing === undefined) return undefined
    const next: KbDocumentRow = { ...existing, ...patch, id: existing.id, updated_at: this.now() }
    await this.db.upsert(KB_DOCUMENTS_TABLE, [next])
    return next
  }

  /** Read-path repair of derived metadata: re-reads the row and preserves updated_at. */
  async setDocumentByteSize(id: string, byteSize: number): Promise<KbDocumentRow | undefined> {
    const existing = await this.getDocument(id)
    if (existing === undefined) return undefined
    const next: KbDocumentRow = { ...existing, byte_size: byteSize }
    await this.db.upsert(KB_DOCUMENTS_TABLE, [next])
    return next
  }

  async totals(kbId: string): Promise<KbDocumentTotals> {
    const rows = this.db.supportsCursorOptions === true
      ? await this.db.get(KB_DOCUMENTS_TABLE, { kb_id: kbId }, { fields: ['kb_id', 'kind', 'char_count'] })
      : await this.db.get(KB_DOCUMENTS_TABLE, { kb_id: kbId })
    let docCount = 0
    let totalChars = 0
    for (const row of rows) {
      if (row.kb_id !== kbId) continue
      if (row.kind === 'image') continue
      docCount += 1
      totalChars += Math.max(0, row.char_count)
    }
    return { docCount, totalChars }
  }

  // ---- chunks -------------------------------------------------------------

  async getChunk(id: string): Promise<KbChunkRow | undefined> {
    if (id === '') return undefined
    const rows = await this.db.get(KB_CHUNKS_TABLE, { id })
    return rows[0]
  }

  /** Batch PK lookup for chunks, chunked to stay under SQLite bind-parameter limits. */
  async getChunksByIds(ids: readonly string[]): Promise<KbChunkRow[]> {
    const unique = uniqueNonEmptyIds(ids)
    if (unique.length === 0) return []
    const out: KbChunkRow[] = []
    for (let offset = 0; offset < unique.length; offset += DB_ID_BATCH_SIZE) {
      const slice = unique.slice(offset, offset + DB_ID_BATCH_SIZE)
      const rows = await this.db.get(KB_CHUNKS_TABLE, { id: slice })
      for (const row of rows) out.push(row)
    }
    return out
  }

  async listChunks(docId: string): Promise<KbChunkRow[]> {
    const rows = await this.db.get(KB_CHUNKS_TABLE, { doc_id: docId })
    return rows
      .filter((row) => row.doc_id === docId)
      .sort((left, right) => left.chunk_index - right.chunk_index || left.id.localeCompare(right.id))
  }

  async listChunksForKb(kbId: string): Promise<KbChunkRow[]> {
    const rows = await this.db.get(KB_CHUNKS_TABLE, { kb_id: kbId })
    return rows
      .filter((row) => row.kb_id === kbId)
      .sort((left, right) => left.doc_id.localeCompare(right.doc_id) || left.chunk_index - right.chunk_index)
  }

  /** Exact existing chunk IDs for a set of documents; the only list safe to hand to vector.remove. */
  async listChunkIds(docIds: readonly string[]): Promise<string[]> {
    const wanted = new Set(docIds.filter((id) => id !== ''))
    if (wanted.size === 0) return []
    const rows = await this.db.get(KB_CHUNKS_TABLE, { doc_id: [...wanted] })
    const ids: string[] = []
    for (const row of rows) {
      if (wanted.has(row.doc_id)) ids.push(row.id)
    }
    return ids
  }

  async deleteChunksByIds(ids: readonly string[]): Promise<number> {
    const unique = [...new Set(ids.filter((id) => id !== ''))]
    if (unique.length === 0) return 0
    await this.db.remove(KB_CHUNKS_TABLE, { id: unique })
    return unique.length
  }

  async replaceChunks(
    kbId: string,
    docId: string,
    drafts: readonly KbChunkInsert[],
    options: KbReplaceChunksOptions = {}
  ): Promise<KbChunkRow[]> {
    let existingIds: readonly string[]
    if (options.existingIds !== undefined) existingIds = options.existingIds
    else if (options.existingRows !== undefined) existingIds = options.existingRows.map((row) => row.id)
    else existingIds = (await this.listChunks(docId)).map((row) => row.id)
    await this.deleteChunksByIds(existingIds)
    if (drafts.length === 0) return []
    const rows: KbChunkRow[] = drafts.map((draft, index) => ({
      id: draft.id ?? this.newId(),
      kb_id: kbId,
      doc_id: docId,
      chunk_index: index,
      section_title: draft.section_title,
      heading_path: draft.heading_path,
      heading_level: draft.heading_level,
      page_no: draft.page_no,
      context_prefix: draft.context_prefix,
      char_count: draft.char_count,
      content: draft.content
    }))
    await this.db.upsert(KB_CHUNKS_TABLE, rows)
    return rows
  }

  // ---- deletion -----------------------------------------------------------

  async planDocumentDeletion(docId: string): Promise<KbDocumentDeletionPlan> {
    const doc = await this.getDocument(docId)
    if (doc === undefined) return { docs: [], chunkIds: [], storageIds: [] }
    const children = doc.kind === 'image' ? [] : await this.listChildAssets(docId)
    const docs = [doc, ...children].filter(
      (row, index, list) => list.findIndex((item) => item.id === row.id) === index
    )
    const chunkIds = await this.listChunkIds(docs.map((row) => row.id))
    const storageIds = [...new Set(docs.map((row) => row.storage_id).filter((id) => id !== ''))]
    return { docs, chunkIds, storageIds }
  }

  /** Delete rows and blobs whose refcount reached zero. Call vector removal BEFORE this. */
  async applyDocumentDeletion(plan: KbDocumentDeletionPlan): Promise<KbDocumentDeletionResult> {
    if (plan.docs.length === 0) return { removedDocs: [], removedChunks: 0, removedBlobs: [] }
    const removedChunks = await this.deleteChunksByIds(plan.chunkIds)
    const docIds = plan.docs.map((row) => row.id)
    await this.db.remove(KB_DOCUMENTS_TABLE, { id: docIds })
    const removedBlobs: string[] = []
    for (const storageId of plan.storageIds) {
      const removed = await this.removeBlobIfUnreferenced(storageId)
      if (removed) removedBlobs.push(storageId)
    }
    return { removedDocs: docIds, removedChunks, removedBlobs }
  }

  async deleteDocumentCascade(docId: string): Promise<KbDocumentDeletionResult> {
    const plan = await this.planDocumentDeletion(docId)
    return this.applyDocumentDeletion(plan)
  }

  // ---- kb metadata (optional, backward-compatible) -------------------------

  async listKbMeta(): Promise<KbMetaRow[]> {
    try {
      const rows = await this.db.get(KB_META_TABLE)
      if (!Array.isArray(rows)) return []
      return rows
        .filter((row) => typeof row.id === 'string' && row.id !== '')
        .map((row) => ({
          ...row,
          deleted: row.deleted === true || Number(row.deleted) === 1
        }))
    } catch {
      return []
    }
  }

  async upsertKbMeta(row: KbMetaRow): Promise<KbMetaRow> {
    try {
      await this.db.upsert(KB_META_TABLE, [row])
    } catch {
      // Old mock databases may not register kb_meta; keep seed behavior.
    }
    return row
  }

  async removeKbMeta(id: string): Promise<void> {
    if (id === '') return
    try {
      await this.db.remove(KB_META_TABLE, { id })
    } catch {
      // Optional table: absence must not break legacy stores.
    }
  }

  // ---- routing rules (optional, backward-compatible) ----------------------

  async listKbRules(): Promise<KbRuleRow[]> {
    try {
      const rows = await this.db.get(KB_RULES_TABLE)
      if (!Array.isArray(rows)) return []
      return rows
        .filter((row) => typeof row.id === 'string' && row.id !== '')
        .map((row) => ({
          ...row,
          payload_json: typeof row.payload_json === 'string' ? row.payload_json : '{}',
          order_index: Number.isFinite(Number(row.order_index)) ? Number(row.order_index) : 0,
          updated_at: Number.isFinite(Number(row.updated_at)) ? Number(row.updated_at) : 0
        }))
        .sort((left, right) => left.order_index - right.order_index || left.id.localeCompare(right.id))
    } catch {
      return []
    }
  }

  async replaceKbRules(rows: readonly KbRuleRow[]): Promise<void> {
    try {
      const existing = await this.listKbRules()
      if (existing.length > 0) {
        await this.db.remove(KB_RULES_TABLE, { id: existing.map((row) => row.id) })
      }
    } catch {
      // Old mock databases may not implement removal for optional tables.
    }
    try {
      if (rows.length > 0) await this.db.upsert(KB_RULES_TABLE, rows.map((row) => ({ ...row })))
    } catch {
      // Optional table: keep in-memory rules alive on legacy stores.
    }
  }

  // ---- runtime settings (optional, backward-compatible) -------------------

  async listSettings(): Promise<KbSettingsRow[]> {
    try {
      const rows = await this.db.get(KB_SETTINGS_TABLE)
      if (!Array.isArray(rows)) return []
      return rows.filter((row) => typeof row.key === 'string' && row.key !== '')
    } catch {
      return []
    }
  }

  async setSetting(key: string, valueJson: string, updatedAt: number): Promise<void> {
    const row: KbSettingsRow = { key, value_json: valueJson, updated_at: updatedAt }
    try {
      await this.db.upsert(KB_SETTINGS_TABLE, [row])
    } catch {
      // Old mock databases may not register kb_settings; runtime keeps in-memory values.
    }
  }

  // ---- blobs --------------------------------------------------------------

  private blobPath(storageId: string): string {
    return join(this.blobsDir, assertSafeStorageId(storageId))
  }

  /** In-process reference count for blobs written but not yet referenced by a document row. */
  pinBlob(storageId: string): void {
    if (storageId === '') return
    this.pinnedBlobs.set(storageId, (this.pinnedBlobs.get(storageId) ?? 0) + 1)
  }

  unpinBlob(storageId: string): void {
    if (storageId === '') return
    const next = (this.pinnedBlobs.get(storageId) ?? 0) - 1
    if (next <= 0) this.pinnedBlobs.delete(storageId)
    else this.pinnedBlobs.set(storageId, next)
  }

  async writeBlob(bytes: Uint8Array, extOrFileName: string): Promise<KbBlobWriteResult> {
    const ext = normalizedBlobExt(extOrFileName)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const storageId = `${sha256}.${ext}`
    const path = join(this.blobsDir, storageId)
    await mkdir(this.blobsDir, { recursive: true })
    try {
      await writeFile(path, bytes, { flag: 'wx' })
    } catch (error) {
      const code = typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined
      if (code !== 'EEXIST') throw error
    }
    return { storageId, sha256, byteSize: bytes.byteLength }
  }

  async readBlob(storageId: string): Promise<Uint8Array | undefined> {
    if (storageId === '') return undefined
    try {
      const path = this.blobPath(storageId)
      const data = await readFile(path)
      return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    } catch (error) {
      const code = typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined
      if (code === 'ENOENT') return undefined
      throw error
    }
  }

  async removeBlobIfUnreferenced(storageId: string): Promise<boolean> {
    if (storageId === '') return false
    if ((this.pinnedBlobs.get(storageId) ?? 0) > 0) return false
    const path = this.blobPath(storageId)
    const refs = await this.db.get(KB_DOCUMENTS_TABLE, { storage_id: storageId })
    if (refs.some((row) => row.storage_id === storageId)) return false
    if ((this.pinnedBlobs.get(storageId) ?? 0) > 0) return false
    try {
      await unlink(path)
      return true
    } catch (error) {
      const code = typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined
      if (code === 'ENOENT') return false
      throw error
    }
  }

  blobDirName(): string {
    return BLOB_DIR_NAME
  }
}
