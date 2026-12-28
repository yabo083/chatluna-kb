/**
 * Stateless document reading, navigation, wiki-link/backlink resolution,
 * asset serving, Obsidian export, and calendar query functions.
 *
 * Layer: `document/` — depends ONLY on `../types.ts`, `../infra/*`,
 * `../runtime/*`, and `../index/*`.
 */

import type { KbIndexCoordinator } from '../index/coordinator.ts'
import {
  extractImagePlaceholders,
  parseWikiLinks,
  stripImagePlaceholders
} from '../infra/chunker.ts'
import {
  MAX_BACKLINKS,
  MAX_CALENDAR_ITEMS,
  MAX_DOC_LIST_LIMIT,
  MAX_DOCUMENT_FILE_BYTES,
  MAX_READ_CHUNK_CHARS,
  MAX_READ_CHUNKS,
  MAX_READ_TOTAL_CHARS,
  MAX_SNIPPET_CHARS,
  READ_AROUND_DEFAULT_WINDOW,
  READ_AROUND_MAX_WINDOW
} from '../infra/constants.ts'
import { summarizeFolders } from '../infra/folder-path.ts'
import {
  clipText,
  commentStrippedForDoc,
  isMarkdownDocument,
  isUntranscribedDirectMedia,
  metaTags,
  parseMetaJson
} from '../infra/meta.ts'
import { readAudioMeta, readVisionMeta } from '../infra/multimodal.ts'
import {
  buildObsidianExportFrontmatter,
  commentStrippedChunkTexts,
  composeObsidianMarkdown,
  createObsidianResolver,
  obsidianCandidateFromRow,
  planObsidianAttachmentPaths,
  resolveObsidianImageRefs,
  rewriteTokensToObsidianEmbeds,
  scanImageTokens
} from '../infra/obsidian.ts'
import { InvalidArgumentError } from '../infra/policy/acl.ts'
import { assetUrl, assetView, canReadKb, docListView, kbMeta } from '../runtime/catalog.ts'
import type { KbRuntime } from '../runtime/kb-runtime.ts'
import type { KbDocBriefScope } from '../runtime/types.ts'
import type {
  KbAssetRefView,
  KbAssetResponse,
  KbAssetRowView,
  KbBacklink,
  KbBacklinksResult,
  KbCalendarItem,
  KbChunkRow,
  KbDocBrief,
  KbDocDetailView,
  KbDocKind,
  KbDocStatus,
  KbDocumentListView,
  KbDocumentRow,
  KbEditableDocument,
  KbFoldersResponse,
  KbFrontmatterEntryView,
  KbObsidianAttachmentView,
  KbObsidianExportResponse,
  KbWikiLinkView
} from '../types.ts'
import {
  documentFileMime,
  documentFileName,
  frontmatterEntriesOf,
  isCustomExtractorDoc,
  mergeTags,
  metaFrontmatterOf,
  normalizeKindFilter,
  normalizeTagFilter,
  obsidianExportFileName,
  parseDocumentFrontmatter,
  parseTocJson,
  reconstructChunkText,
  reconstructedChunkByteLength,
  type KbDocReadResult,
  type KbDocumentFileResponse,
  type KbDocumentViewsPage,
  type KbLinksResult,
  type KbReadOptions,
  type KbTocResult
} from './helpers.ts'

async function repairLegacyTextByteSize(
  rt: KbRuntime,
  doc: KbDocumentRow,
  chunks: readonly KbChunkRow[]
): Promise<KbDocumentRow> {
  if (doc.kind !== 'text' || doc.byte_size > 0 || doc.storage_id !== '' || chunks.length === 0) return doc
  const byteSize = reconstructedChunkByteLength(chunks)
  if (byteSize <= 0) return doc
  try {
    const updated = await rt.store.setDocumentByteSize(doc.id, byteSize)
    return updated ?? { ...doc, byte_size: byteSize }
  } catch (error) {
    rt.warn(`failed to persist byte_size for document ${doc.id}: ${error instanceof Error ? error.message : String(error)}`)
    return { ...doc, byte_size: byteSize }
  }
}

export async function listObsidianAssetRows(rt: KbRuntime, kbId: string): Promise<KbDocumentRow[]> {
  const images = await rt.store.listDocuments(kbId, { kind: 'image' })
  const audio = await rt.store.listDocuments(kbId, { kind: 'audio' })
  return [...images, ...audio]
}

export async function getEditableDocument(
  rt: KbRuntime,
  docId: string
): Promise<KbEditableDocument | undefined> {
  const id = docId.trim()
  if (id === '') return undefined
  const doc = await rt.store.getDocument(id)
  if (doc === undefined) return undefined
  if (doc.kind === 'image' || doc.kind === 'audio') {
    return { docId: doc.id, title: doc.title, content: '', editable: false, source: 'chunks' }
  }
  let content = ''
  let source: 'blob' | 'chunks' = 'chunks'
  if (doc.kind === 'text' && doc.storage_id !== '' && !isCustomExtractorDoc(doc)) {
    try {
      const bytes = await rt.store.readBlob(doc.storage_id)
      if (bytes !== undefined) {
        content = new TextDecoder().decode(bytes)
        source = 'blob'
      }
    } catch {
      source = 'chunks'
    }
  }
  if (source !== 'blob') {
    const chunks = await rt.store.listChunks(doc.id)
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

export async function listDocumentViewsPage(
  rt: KbRuntime,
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
  const { rows, total } = await rt.store.listDocumentsPage(kbId, {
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
    const chunks = row.kind === 'text' && row.byte_size <= 0 ? await rt.store.listChunks(row.id) : []
    const repaired = await repairLegacyTextByteSize(rt, row, chunks)
    documents.push(docListView(repaired))
  }
  return { documents, total }
}

export async function listDocumentViews(
  rt: KbRuntime,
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
  return (await listDocumentViewsPage(rt, kbId, options)).documents
}

export async function listAllStatuses(rt: KbRuntime, kbId: string): Promise<KbDocumentListView[]> {
  const rows = await rt.store.listDocuments(kbId, { excludeChildImages: true })
  return rows.filter((row) => row.kb_id === kbId).map((row) => docListView(row))
}

export async function listFolders(rt: KbRuntime, kbId: string): Promise<KbFoldersResponse> {
  const rows = await rt.store.listDocuments(kbId, { excludeChildImages: true })
  return {
    kbId,
    folders: summarizeFolders(rows.map((row) => row.folder_path)),
    totalDocs: rows.length
  }
}

export async function toc(rt: KbRuntime, docId: string): Promise<KbTocResult | undefined> {
  const doc = await rt.store.getDocument(docId)
  if (doc === undefined) return undefined
  return { docId: doc.id, title: doc.title, toc: parseTocJson(doc.toc_json) }
}

export async function readDoc(
  rt: KbRuntime,
  docId: string,
  options: KbReadOptions = {}
): Promise<KbDocReadResult | undefined> {
  const doc = await rt.store.getDocument(docId)
  if (doc === undefined) return undefined
  const allChunks = await rt.store.listChunks(docId)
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
        doc: docListView(doc),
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
    doc: docListView(doc),
    chunks: selected,
    totalChunks: pool.length,
    offset,
    ...(nextOffset === undefined ? {} : { nextOffset }),
    ...(isUntranscribedDirectMedia(doc) ? { needsTranscribe: true } : {})
  }
}

export async function wikiLinksFor(
  rt: KbRuntime,
  index: KbIndexCoordinator,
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
  const cache = index.bm25.touch(doc.kb_id)
  if (cache !== undefined) {
    for (const item of cache.docs.values()) {
      if (item.kb_id !== doc.kb_id || item.kind === 'image') continue
      titleMap.set(item.id.toLowerCase(), item.id)
      titleMap.set(item.title.trim().toLowerCase(), item.id)
      if (item.file_name !== '') titleMap.set(item.file_name.trim().toLowerCase(), item.id)
    }
  } else {
    const docs = await rt.store.listDocuments(doc.kb_id, { excludeImages: true })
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

export async function links(
  rt: KbRuntime,
  index: KbIndexCoordinator,
  docId: string
): Promise<KbLinksResult | undefined> {
  const doc = await rt.store.getDocument(docId)
  if (doc === undefined) return undefined
  const chunks = await rt.store.listChunks(docId)
  return { docId, links: await wikiLinksFor(rt, index, doc, chunks) }
}

export async function backlinks(
  rt: KbRuntime,
  index: KbIndexCoordinator,
  kbId: string,
  target: { docId?: string | undefined; title?: string | undefined }
): Promise<KbBacklinksResult> {
  const docId = typeof target.docId === 'string' ? target.docId.trim() : ''
  const rawTitle = typeof target.title === 'string' ? target.title.trim() : ''
  if (docId === '' && rawTitle === '') throw new InvalidArgumentError('docId or title is required')
  let targetDocId: string | undefined
  let targetTitle = rawTitle
  if (docId !== '') {
    const doc = await rt.store.getDocument(docId)
    if (doc !== undefined && doc.kb_id === kbId) {
      targetDocId = doc.id
      targetTitle = doc.title
    } else if (rawTitle === '') {
      throw new InvalidArgumentError('target document not found')
    }
  } else if (rawTitle !== '') {
    const lookupCache = index.bm25.touch(kbId)
    const docs = lookupCache !== undefined
      ? [...lookupCache.docs.values()]
      : await rt.store.listDocuments(kbId, { excludeImages: true })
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
  const cache = index.bm25.touch(kbId)
  if (cache !== undefined) {
    for (const chunk of cache.chunks.values()) {
      if (chunk.kb_id !== kbId) continue
      const doc = cache.docs.get(chunk.doc_id)
      if (doc === undefined || doc.kb_id !== kbId || doc.kind === 'image') continue
      entries.push({ doc, chunk })
    }
  } else {
    const docs = await rt.store.listDocuments(kbId, { excludeImages: true })
    const docMap = new Map<string, KbDocumentRow>()
    for (const doc of docs) {
      if (doc.kb_id === kbId && doc.kind !== 'image') docMap.set(doc.id, doc)
    }
    const chunks = await rt.store.listChunksForKb(kbId)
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
  for (const [entryDocId, docChunks] of chunksByDoc) {
    const doc = docById.get(entryDocId)
    if (doc !== undefined && isMarkdownDocument(doc)) {
      strippedByDoc.set(entryDocId, commentStrippedChunkTexts(docChunks))
    }
  }
  const seen = new Set<string>()
  const out: KbBacklink[] = []
  for (const { doc, chunk } of entries) {
    if (out.length >= MAX_BACKLINKS) break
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
    out.push({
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
    backlinks: out
  }
}

export async function listAssets(rt: KbRuntime, kbId: string, docId?: string): Promise<KbAssetRowView[]> {
  const rows = await rt.store.listDocuments(kbId, { kind: 'image' })
  const filtered = docId === undefined
    ? rows
    : rows.filter((row) => row.parent_doc_id === docId)
  return filtered.map((row) => assetView(row))
}

async function assetRefsForChunks(
  rt: KbRuntime,
  index: KbIndexCoordinator,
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
  const cache = index.bm25.touch(kbId)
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
      rt.store.listDocuments(kbId, { kind: 'image' }),
      rt.store.listDocuments(kbId, { kind: 'audio' })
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

export async function getDocDetail(
  rt: KbRuntime,
  index: KbIndexCoordinator,
  docId: string
): Promise<KbDocDetailView | undefined> {
  const doc = await rt.store.getDocument(docId)
  if (doc === undefined) return undefined
  const chunks = await rt.store.listChunks(docId)
  const children = await rt.store.listChildAssets(docId)
  const docLinks = await wikiLinksFor(rt, index, doc, chunks)
  const repaired = await repairLegacyTextByteSize(rt, doc, chunks)
  const meta = parseMetaJson(repaired.meta_json)
  return {
    doc: repaired,
    toc: parseTocJson(repaired.toc_json),
    chunks,
    assets: children.map((child) => assetView(child)),
    assetRefs: await assetRefsForChunks(rt, index, doc, chunks),
    frontmatter: frontmatterEntriesOf(meta, chunks, isMarkdownDocument(repaired)),
    links: docLinks,
    vision: readVisionMeta(meta) ?? null,
    audio: readAudioMeta(meta) ?? null
  }
}

export async function getDocBrief(
  rt: KbRuntime,
  docId: string,
  scope: KbDocBriefScope | undefined
): Promise<KbDocBrief | undefined> {
  const doc = await rt.store.getDocument(docId)
  if (doc === undefined) return undefined
  if (!canReadKb(rt, scope, doc.kb_id)) return undefined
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

export async function getDocumentFileResponse(
  rt: KbRuntime,
  kbId: string,
  docId: string,
  scope: KbDocBriefScope | undefined
): Promise<KbDocumentFileResponse> {
  if (!canReadKb(rt, scope, kbId)) return { status: 404 }
  const doc = await rt.store.getDocument(docId)
  if (doc === undefined || doc.kb_id !== kbId) return { status: 404 }
  if (doc.storage_id === '') return { status: 404 }
  if (doc.byte_size > MAX_DOCUMENT_FILE_BYTES) return { status: 404 }
  let bytes: Uint8Array | undefined
  try {
    bytes = await rt.store.readBlob(doc.storage_id)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    rt.warn(`document file read failed for ${docId}: ${message}`)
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

export async function exportObsidian(
  rt: KbRuntime,
  index: KbIndexCoordinator,
  kbId: string,
  docId: string,
  scope: KbDocBriefScope | undefined
): Promise<KbObsidianExportResponse> {
  const kb = typeof kbId === 'string' ? kbId.trim() : ''
  const id = typeof docId === 'string' ? docId.trim() : ''
  if (kb === '' || id === '') return { status: 404 }
  if (!canReadKb(rt, scope, kb)) return { status: 404 }
  const doc = await rt.store.getDocument(id)
  if (doc === undefined || doc.kb_id !== kb) return { status: 404 }
  if (doc.kind !== 'text') {
    throw new InvalidArgumentError('only text documents can be exported as Obsidian markdown')
  }
  const editable = await getEditableDocument(rt, id)
  const original = editable?.content ?? reconstructChunkText(await rt.store.listChunks(id))
  const documentMarkdown = isMarkdownDocument(doc)
  const parsedFrontmatter = parseDocumentFrontmatter(original, documentMarkdown)
  const kbAssets = await listObsidianAssetRows(rt, kb)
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
  const cache = index.bm25.touch(kb)
  for (const assetId of referencedIds) {
    const asset = cache?.docs.get(assetId) ?? (await rt.store.getDocument(assetId))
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
      url: assetUrl(kb, asset.id)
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

export async function getAssetResponse(
  rt: KbRuntime,
  kbId: string,
  assetId: string,
  scope: KbDocBriefScope | undefined
): Promise<KbAssetResponse> {
  if (!canReadKb(rt, scope, kbId)) return { status: 404 }
  const doc = await rt.store.getDocument(assetId)
  if (doc === undefined || doc.kb_id !== kbId) return { status: 404 }
  if (doc.kind !== 'image' && doc.kind !== 'audio') return { status: 404 }
  const bytes = await rt.store.readBlob(doc.storage_id)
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

export async function listCalendarItems(
  rt: KbRuntime,
  input: {
    month?: string | undefined
    date?: string | undefined
    start?: string | undefined
    end?: string | undefined
    kbId?: string | undefined
    scope?: KbDocBriefScope | undefined
  }
): Promise<KbCalendarItem[]> {
  const kbIds = input.kbId !== undefined
    ? [input.kbId]
    : rt.kbs.length > 0
      ? rt.kbs.map((kb) => kb.id)
      : [rt.defaultKbId]
  const items: KbCalendarItem[] = []
  for (const kbId of kbIds) {
    if (!canReadKb(rt, input.scope, kbId)) continue
    const docs = await rt.store.listDocuments(kbId, { excludeImages: true })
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
        summary: kbMeta(rt, kbId).name,
        link: `/kb?kbId=${encodeURIComponent(kbId)}&docId=${encodeURIComponent(doc.id)}`,
        meta: { kbId, docId: doc.id }
      })
      if (items.length >= MAX_CALENDAR_ITEMS) break
    }
    if (items.length >= MAX_CALENDAR_ITEMS) break
  }
  return items.sort((left, right) => left.date.localeCompare(right.date) || left.title.localeCompare(right.title))
}
