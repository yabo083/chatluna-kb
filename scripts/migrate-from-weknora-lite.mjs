#!/usr/bin/env node
/**
 * chatluna-kb-v3 migration from weknora-lite SQLite.
 *
 * Reads `knowledge_bases`, `knowledges`, `chunks`, `lite_embeddings` (+ vec0
 * `vec_embeddings_<dim>`) and `chunk_images`. Copies local files into
 * content-addressed `blobs/<sha256>.<ext>`, produces the two-table rows
 * (`kb_documents`, `kb_chunks`), and exports precomputed vectors as
 * `vectors.jsonl` with namespace `kb:<kbId>` and id `kb:<kbId>:<chunkId>`.
 *
 * ZERO Embedding API calls: this script never imports ChatLuna, fetch, or any
 * embedding provider; vectors come straight from `lite_embeddings` vec0 rows.
 *
 * Dry-run is the default. Use `--apply` to write output.
 *
 * Usage:
 *   node scripts/migrate-from-weknora-lite.mjs --src weknora.db [--kb <id|name>]
 *        [--out kb-v3-migration-out] [--db data/chatluna.db] [--apply]
 */

import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildContextPrefix, countChars } from '../src/infra/chunker.ts'
import { normalizeFolderPath } from '../src/infra/folder-path.ts'
import { extensionOf, fileTypeOfExtension, mimeForExtension } from '../src/infra/security.ts'

const MAX_EMBEDDED_FILE_BYTES = 50 * 1024 * 1024
const NON_READER_CHUNK_TYPES = new Set(['parent_text', 'image_caption'])
const STATUS_MAP = {
  completed: 'completed',
  failed: 'failed',
  processing: 'processing',
  pending: 'pending',
  unprocessed: 'pending'
}

function parseArgs(argv) {
  const options = {
    src: '',
    kb: '',
    out: 'kb-v3-migration-out',
    db: '',
    apply: false,
    help: false
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--apply') {
      options.apply = true
      continue
    }
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    const eq = arg.indexOf('=')
    const key = eq === -1 ? arg : arg.slice(0, eq)
    const inlineValue = eq === -1 ? undefined : arg.slice(eq + 1)
    if (!['--src', '--kb', '--out', '--db'].includes(key)) {
      throw new Error(`unknown argument: ${arg}`)
    }
    const value = inlineValue ?? argv[index + 1]
    if (inlineValue === undefined) index += 1
    if (typeof value !== 'string' || value === '') throw new Error(`${key} requires a value`)
    if (key === '--src') options.src = value
    else if (key === '--kb') options.kb = value
    else if (key === '--out') options.out = value
    else if (key === '--db') options.db = value
  }
  return options
}

function usage() {
  return [
    'Usage: node scripts/migrate-from-weknora-lite.mjs --src <weknora.db> [--kb <id|name>]',
    '       [--out <dir>] [--db <chatluna.db>] [--apply]',
    '',
    'Dry-run is default and writes nothing. --apply writes blobs/, JSONL files,',
    'vectors.jsonl and, when --db is given, inserts kb_documents/kb_chunks into that SQLite file.',
    'Zero Embedding API calls are made.'
  ].join('\n')
}

function tableExists(db, name) {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
  return row !== undefined && row !== null
}

function safeParseJson(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function dateToMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? Math.trunc(value) : Math.trunc(value * 1000)
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const text = value.trim()
    const parsed = Date.parse(text.includes('T') ? text : `${text.replace(' ', 'T')}Z`)
    if (Number.isFinite(parsed)) return parsed
    const fallback = Date.parse(text)
    if (Number.isFinite(fallback)) return fallback
  }
  return Date.now()
}

function dateOnly(value) {
  if (typeof value === 'string') {
    const match = /^(\d{4}-\d{2}-\d{2})/u.exec(value.trim())
    if (match !== null) return match[1]
  }
  const ms = dateToMs(value)
  return new Date(ms).toISOString().slice(0, 10)
}

function validDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(value.trim()) ? value.trim() : null
}

function sha256Bytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function safeExt(rawName, fallback) {
  const ext = extensionOf(String(rawName ?? ''))
  return fileTypeOfExtension(ext) === undefined ? fallback : ext
}

function writeBlobOnce(blobsDir, bytes, ext) {
  const sha = sha256Bytes(bytes)
  const storageId = `${sha}.${ext}`
  const target = join(blobsDir, storageId)
  if (!existsSync(target)) {
    try {
      writeFileSync(target, bytes, { flag: 'wx' })
    } catch (error) {
      if (!(error !== null && typeof error === 'object' && Reflect.get(error, 'code') === 'EEXIST')) throw error
    }
  }
  return { sha, storageId, byteSize: bytes.byteLength }
}

function readCandidateFile(candidates) {
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate.trim() === '') continue
    if (/^[a-z]+:\/\//iu.test(candidate) && !candidate.startsWith('file://')) continue
    const path = candidate.startsWith('file://') ? fileURLToPath(candidate) : candidate
    try {
      const info = statSync(path)
      if (!info.isFile() || info.size <= 0 || info.size > MAX_EMBEDDED_FILE_BYTES) continue
      return { path, bytes: readFileSync(path) }
    } catch {
      // try next candidate
    }
  }
  return undefined
}

function isImageKnowledge(knowledge, ext) {
  const type = String(knowledge.type ?? '').toLowerCase()
  const kind = fileTypeOfExtension(ext)?.kind
  return kind === 'image' || type === 'image'
}

function isPdfKnowledge(knowledge, ext) {
  const type = String(knowledge.type ?? '').toLowerCase()
  const kind = fileTypeOfExtension(ext)?.kind
  return kind === 'pdf' || type === 'pdf'
}

function buildToc(chunkRows) {
  const sections = []
  let current
  for (const chunk of chunkRows) {
    const path = chunk.heading_path
    if (path === '') continue
    if (current === undefined || current.heading_path !== path) {
      const segments = path.split('>').map((part) => part.trim()).filter((part) => part !== '')
      current = {
        title: segments.at(-1) ?? path,
        level: Math.max(1, segments.length),
        heading_path: path,
        start_chunk_index: chunk.chunk_index,
        end_chunk_index: chunk.chunk_index,
        char_count: chunk.char_count
      }
      sections.push(current)
    } else {
      current.end_chunk_index = chunk.chunk_index
      current.char_count += chunk.char_count
    }
  }
  return sections
}

function decodeVector(blob, dimension) {
  if (!(blob instanceof Uint8Array)) return undefined
  if (dimension <= 0 || blob.byteLength < dimension * 4) return undefined
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength)
  const vector = new Array(dimension)
  for (let index = 0; index < dimension; index += 1) {
    const value = view.getFloat32(index * 4, true)
    if (!Number.isFinite(value)) return undefined
    vector[index] = value
  }
  return vector
}

function writeJsonl(path, rows) {
  const fd = openSync(path, 'w')
  try {
    for (const row of rows) {
      writeSync(fd, `${JSON.stringify(row)}\n`)
    }
  } finally {
    closeSync(fd)
  }
}

const KB_DOCUMENTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS kb_documents (
  id TEXT PRIMARY KEY,
  kb_id TEXT NOT NULL,
  title TEXT NOT NULL,
  file_name TEXT NOT NULL,
  source_path TEXT NOT NULL DEFAULT '',
  folder_path TEXT NOT NULL DEFAULT '',
  content_sha256 TEXT NOT NULL DEFAULT '',
  storage_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  parent_doc_id TEXT,
  anchor_chunk_index INTEGER NOT NULL DEFAULT -1,
  mime TEXT NOT NULL DEFAULT '',
  byte_size INTEGER NOT NULL DEFAULT 0,
  width INTEGER,
  height INTEGER,
  status TEXT NOT NULL,
  error_message TEXT,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  char_count INTEGER NOT NULL DEFAULT 0,
  toc_json TEXT NOT NULL DEFAULT '[]',
  meta_json TEXT NOT NULL DEFAULT '{}',
  doc_date TEXT,
  effective_from TEXT,
  effective_until TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS kb_documents_kb_id ON kb_documents(kb_id);
CREATE INDEX IF NOT EXISTS kb_documents_parent ON kb_documents(parent_doc_id);
CREATE INDEX IF NOT EXISTS kb_documents_sha ON kb_documents(content_sha256);
`

const KB_CHUNKS_SCHEMA = `
CREATE TABLE IF NOT EXISTS kb_chunks (
  id TEXT PRIMARY KEY,
  kb_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  section_title TEXT NOT NULL,
  heading_path TEXT NOT NULL DEFAULT '',
  heading_level INTEGER NOT NULL DEFAULT 0,
  page_no INTEGER,
  context_prefix TEXT NOT NULL,
  char_count INTEGER NOT NULL DEFAULT 0,
  content TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS kb_chunks_kb_id ON kb_chunks(kb_id);
CREATE INDEX IF NOT EXISTS kb_chunks_doc_id ON kb_chunks(doc_id);
CREATE INDEX IF NOT EXISTS kb_chunks_doc_index ON kb_chunks(doc_id, chunk_index);
`

function insertIntoDatabase(dbPath, documents, chunks) {
  const target = new DatabaseSync(dbPath)
  try {
    target.exec('BEGIN')
    target.exec(KB_DOCUMENTS_SCHEMA)
    target.exec(KB_CHUNKS_SCHEMA)
    const hasFolderPath = target
      .prepare('PRAGMA table_info(kb_documents)')
      .all()
      .some((row) => String(row.name) === 'folder_path')
    if (!hasFolderPath) {
      target.exec("ALTER TABLE kb_documents ADD COLUMN folder_path TEXT NOT NULL DEFAULT ''")
    }
    const insertDoc = target.prepare(`
      INSERT OR REPLACE INTO kb_documents (
        id, kb_id, title, file_name, source_path, folder_path, content_sha256, storage_id, kind,
        parent_doc_id, anchor_chunk_index, mime, byte_size, width, height, status,
        error_message, chunk_count, char_count, toc_json, meta_json, doc_date,
        effective_from, effective_until, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    for (const doc of documents) {
      insertDoc.run(
        doc.id, doc.kb_id, doc.title, doc.file_name, doc.source_path, doc.folder_path,
        doc.content_sha256, doc.storage_id, doc.kind, doc.parent_doc_id, doc.anchor_chunk_index,
        doc.mime, doc.byte_size, doc.width, doc.height, doc.status, doc.error_message,
        doc.chunk_count, doc.char_count, doc.toc_json, doc.meta_json, doc.doc_date,
        doc.effective_from, doc.effective_until, doc.created_at, doc.updated_at
      )
    }
    const insertChunk = target.prepare(`
      INSERT OR REPLACE INTO kb_chunks (
        id, kb_id, doc_id, chunk_index, section_title, heading_path, heading_level,
        page_no, context_prefix, char_count, content
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    for (const chunk of chunks) {
      insertChunk.run(
        chunk.id, chunk.kb_id, chunk.doc_id, chunk.chunk_index, chunk.section_title,
        chunk.heading_path, chunk.heading_level, chunk.page_no, chunk.context_prefix,
        chunk.char_count, chunk.content
      )
    }
    target.exec('COMMIT')
  } catch (error) {
    try {
      target.exec('ROLLBACK')
    } catch {
      // rollback failure should not hide the original error
    }
    throw error
  } finally {
    target.close()
  }
}

export function migrate(options) {
  const sourcePath = resolve(options.src)
  if (!existsSync(sourcePath)) throw new Error(`source database not found: ${sourcePath}`)
  const sourceDir = dirname(sourcePath)
  const outDir = resolve(options.out)
  const blobsDir = join(outDir, 'blobs')
  if (options.apply) {
    mkdirSync(blobsDir, { recursive: true })
  }

  const source = new DatabaseSync(sourcePath, { readOnly: true })
  try {
    for (const required of ['knowledge_bases', 'knowledges', 'chunks']) {
      if (!tableExists(source, required)) throw new Error(`source database is missing table: ${required}`)
    }
    const hasEmbeddings = tableExists(source, 'lite_embeddings')
    const hasImages = tableExists(source, 'chunk_images')

    let knowledgeBases = source.prepare('SELECT * FROM knowledge_bases').all()
    if (options.kb !== '') {
      const wanted = options.kb.trim().toLowerCase()
      knowledgeBases = knowledgeBases.filter(
        (kb) => String(kb.id).toLowerCase() === wanted || String(kb.name ?? '').trim().toLowerCase() === wanted
      )
      if (knowledgeBases.length === 0) throw new Error(`knowledge base not found: ${options.kb}`)
    }
    const kbIds = new Set(knowledgeBases.map((kb) => String(kb.id)))
    const kbById = new Map(knowledgeBases.map((kb) => [String(kb.id), kb]))

    const knowledgeRows = source.prepare('SELECT * FROM knowledges').all().filter((row) => {
      if (!kbIds.has(String(row.knowledge_base_id))) return false
      return row.deleted_at === null || row.deleted_at === undefined
    })
    const knowledgeIds = new Set(knowledgeRows.map((row) => String(row.id)))

    const chunkRows = source.prepare('SELECT * FROM chunks').all().filter((row) => {
      if (!knowledgeIds.has(String(row.knowledge_id))) return false
      return row.deleted_at === null || row.deleted_at === undefined
    })
    // Raw map keeps every active legacy chunk so image anchors (chunk_images.chunk_id
    // usually references `image_caption` chunks) still resolve to a chunk_index.
    const chunkById = new Map(chunkRows.map((row) => [String(row.id), row]))
    // Only reader-facing chunks are migrated; parent_text/image_caption rows duplicate
    // real chunk_index values and their content is already represented elsewhere.
    const readerChunkRows = chunkRows.filter(
      (row) => !NON_READER_CHUNK_TYPES.has(String(row.chunk_type ?? ''))
    )
    const readerChunkById = new Map(readerChunkRows.map((row) => [String(row.id), row]))
    const chunksByKnowledge = new Map()
    for (const row of readerChunkRows) {
      const list = chunksByKnowledge.get(row.knowledge_id) ?? []
      list.push(row)
      chunksByKnowledge.set(row.knowledge_id, list)
    }

    let imageRows = []
    if (hasImages) {
      imageRows = source.prepare('SELECT * FROM chunk_images').all().filter((row) => {
        if (!knowledgeIds.has(String(row.knowledge_id))) return false
        return row.is_enabled === undefined || row.is_enabled === null || Number(row.is_enabled) !== 0
      })
    }
    const imagesByChunk = new Map()
    for (const image of imageRows) {
      const chunkId = String(image.chunk_id ?? '')
      const imageIndex = Math.trunc(Number(image.image_index ?? 0))
      const assetId = `img-${chunkId}-${imageIndex}`
      const list = imagesByChunk.get(chunkId) ?? []
      list.push({ assetId, imageIndex })
      imagesByChunk.set(chunkId, list)
    }

    const documents = []
    const chunks = []
    const documentByKnowledge = new Map()
    const blobCount = { written: 0 }

    for (const knowledge of knowledgeRows) {
      const knowledgeId = String(knowledge.id)
      const kbId = String(knowledge.knowledge_base_id)
      const meta = { ...safeParseJson(knowledge.metadata), ...safeParseJson(knowledge.custom_metadata) }
      const sourceFilePath = typeof knowledge.file_path === 'string' ? knowledge.file_path : ''
      const fileName = String(knowledge.file_name ?? '').trim() || (sourceFilePath === '' ? '' : basename(sourceFilePath)) || `${knowledgeId}.md`
      const ext = safeExt(fileName, 'md')
      const kind = isImageKnowledge(knowledge, ext) ? 'image' : isPdfKnowledge(knowledge, ext) ? 'pdf' : 'text'
      const title = String(knowledge.title ?? '').trim() || fileName

      let storageId = ''
      let contentSha = ''
      let byteSize = 0
      const candidates = [sourceFilePath, join(sourceDir, sourceFilePath)]
      const fileFound = readCandidateFile(candidates)
      if (fileFound !== undefined) {
        const fileExt = safeExt(fileFound.path, ext)
        if (options.apply) {
          const written = writeBlobOnce(blobsDir, fileFound.bytes, fileExt)
          storageId = written.storageId
          contentSha = written.sha
          byteSize = written.byteSize
          blobCount.written += 1
        } else {
          contentSha = sha256Bytes(fileFound.bytes)
          storageId = `${contentSha}.${fileExt}`
          byteSize = fileFound.bytes.byteLength
          blobCount.written += 1
        }
      } else if (typeof meta.content === 'string' && meta.content !== '') {
        const bytes = Buffer.from(meta.content, 'utf8')
        if (options.apply) {
          const written = writeBlobOnce(blobsDir, bytes, 'md')
          storageId = written.storageId
          contentSha = written.sha
          byteSize = written.byteSize
          blobCount.written += 1
        } else {
          contentSha = sha256Bytes(bytes)
          storageId = `${contentSha}.md`
          byteSize = bytes.byteLength
          blobCount.written += 1
        }
      } else if (typeof knowledge.file_hash === 'string' && /^[0-9a-f]{64}$/iu.test(knowledge.file_hash)) {
        contentSha = knowledge.file_hash.toLowerCase()
      }

      const docDate = validDate(meta.doc_date) ?? validDate(meta.event_date) ?? dateOnly(knowledge.processed_at ?? knowledge.created_at)
      const effectiveFrom = validDate(meta.effective_from) ?? validDate(meta.valid_from)
      const effectiveUntil = validDate(meta.effective_until) ?? validDate(meta.valid_until)
      const rawChunks = (chunksByKnowledge.get(knowledgeId) ?? []).slice().sort(
        (left, right) => Number(left.chunk_index ?? 0) - Number(right.chunk_index ?? 0)
      )

      const migratedChunks = rawChunks.map((chunk) => {
        const contextHeader = typeof chunk.context_header === 'string' ? chunk.context_header.trim() : ''
        const chunkMeta = safeParseJson(chunk.metadata)
        const headingPath = contextHeader || (typeof chunkMeta.heading_path === 'string' ? chunkMeta.heading_path : '')
        const headingSegments = headingPath.split('>').map((part) => part.trim()).filter((part) => part !== '')
        let content = String(chunk.content ?? '')
        for (const image of imagesByChunk.get(String(chunk.id)) ?? []) {
          const token = `[[kb-img:${image.assetId}]]`
          if (!content.includes(token)) content = content === '' ? token : `${content}\n${token}`
        }
        return {
          id: String(chunk.id),
          kb_id: kbId,
          doc_id: knowledgeId,
          chunk_index: Number.isFinite(Number(chunk.chunk_index)) ? Math.trunc(Number(chunk.chunk_index)) : 0,
          section_title: headingSegments.at(-1) ?? title,
          heading_path: headingPath,
          heading_level: headingSegments.length,
          page_no: null,
          context_prefix: buildContextPrefix(title, headingPath, docDate),
          char_count: countChars(content),
          content
        }
      })
      chunks.push(...migratedChunks)
      if (kind === 'text' && byteSize === 0 && storageId === '' && migratedChunks.length > 0) {
        let contentBytes = 0
        let hasContent = false
        for (const chunk of migratedChunks) {
          if (chunk.content.length > 0) hasContent = true
          contentBytes += Buffer.byteLength(chunk.content, 'utf8')
        }
        byteSize = hasContent ? contentBytes + 2 * (migratedChunks.length - 1) : 0
      }

      const rawStatus = String(knowledge.parse_status ?? '').toLowerCase()
      let status = STATUS_MAP[rawStatus] ?? 'pending'
      if (migratedChunks.length > 0 && status === 'pending') status = 'completed'
      if (kind === 'image' && migratedChunks.length === 0) status = 'pending_transcribe'
      const charCount = migratedChunks.reduce((sum, chunk) => sum + chunk.char_count, 0)
      const toc = buildToc(migratedChunks)
      const createdAt = dateToMs(knowledge.created_at)
      const updatedAt = dateToMs(knowledge.processed_at ?? knowledge.updated_at ?? knowledge.created_at)
      const doc = {
        id: knowledgeId,
        kb_id: kbId,
        title,
        file_name: fileName,
        source_path: sourceFilePath || String(knowledge.source ?? ''),
        folder_path: normalizeFolderPath(knowledge.folder_path),
        content_sha256: contentSha,
        storage_id: storageId,
        kind,
        parent_doc_id: null,
        anchor_chunk_index: -1,
        mime: mimeForExtension(ext),
        byte_size: byteSize,
        width: null,
        height: null,
        status,
        error_message: typeof knowledge.error_message === 'string' && knowledge.error_message !== '' ? knowledge.error_message : null,
        chunk_count: migratedChunks.length,
        char_count: charCount,
        toc_json: JSON.stringify(toc),
        meta_json: JSON.stringify({
          migratedFrom: 'weknora-lite',
          sourceType: knowledge.type ?? null,
          parseStatus: knowledge.parse_status ?? null,
          embeddingModelId: kbById.get(kbId)?.embedding_model_id ?? knowledge.embedding_model_id ?? null
        }),
        doc_date: docDate,
        effective_from: effectiveFrom,
        effective_until: effectiveUntil,
        created_at: createdAt,
        updated_at: updatedAt
      }
      documents.push(doc)
      documentByKnowledge.set(knowledgeId, doc)
    }

    for (const image of imageRows) {
      const knowledgeId = String(image.knowledge_id)
      const parent = documentByKnowledge.get(knowledgeId)
      if (parent === undefined) continue
      const chunkId = String(image.chunk_id)
      const chunk = chunkById.get(chunkId)
      const chunkIndex = chunk === undefined ? -1 : Math.trunc(Number(chunk.chunk_index ?? 0))
      const url = String(image.url ?? '')
      const originalUrl = String(image.original_url ?? '')
      const imageIndex = Math.trunc(Number(image.image_index ?? 0))
      const ext = safeExt(url || originalUrl, 'png')
      const fileName = (() => {
        const raw = url || originalUrl
        if (raw === '') return `image-${imageIndex}.${ext}`
        const clean = raw.split('?')[0] ?? raw
        const last = clean.split('/').pop() ?? ''
        return last === '' ? `image-${imageIndex}.${ext}` : last
      })()
      let storageId = ''
      let imageSha = ''
      let imageSize = 0
      const found = readCandidateFile([url, originalUrl, join(sourceDir, url), join(sourceDir, originalUrl)])
      if (found !== undefined) {
        const imageExt = safeExt(found.path, ext)
        if (options.apply) {
          const written = writeBlobOnce(blobsDir, found.bytes, imageExt)
          storageId = written.storageId
          imageSha = written.sha
          imageSize = written.byteSize
          blobCount.written += 1
        } else {
          imageSha = sha256Bytes(found.bytes)
          storageId = `${imageSha}.${imageExt}`
          imageSize = found.bytes.byteLength
          blobCount.written += 1
        }
      }
      const caption = String(image.caption ?? '').trim()
      const ocrText = String(image.ocr_text ?? '').trim()
      const createdAt = dateToMs(image.created_at ?? parent.created_at)
      documents.push({
        id: `img-${chunkId}-${imageIndex}`,
        kb_id: parent.kb_id,
        title: caption || ocrText.slice(0, 60) || `${parent.title} image ${imageIndex}`,
        file_name: fileName,
        source_path: url || originalUrl,
        folder_path: parent.folder_path,
        content_sha256: imageSha,
        storage_id: storageId,
        kind: 'image',
        parent_doc_id: parent.id,
        anchor_chunk_index: chunkIndex,
        mime: mimeForExtension(ext),
        byte_size: imageSize,
        width: null,
        height: null,
        status: 'pending_transcribe',
        error_message: null,
        chunk_count: 0,
        char_count: 0,
        toc_json: '[]',
        meta_json: JSON.stringify({
          migratedFrom: 'weknora-lite',
          inline: true,
          url,
          originalUrl,
          caption,
          ocrText,
          attrs: safeParseJson(image.attrs)
        }),
        doc_date: parent.doc_date,
        effective_from: parent.effective_from,
        effective_until: parent.effective_until,
        created_at: createdAt,
        updated_at: dateToMs(image.updated_at ?? image.created_at ?? createdAt)
      })
    }

    // Vectors: read directly from lite_embeddings + vec_embeddings_<dim> (0 API calls).
    // Dry-run and --apply share the same filters, KB id source and skip counters;
    // only --apply materializes decoded embeddings.
    const vectorRows = []
    const vectorDocIds = new Set()
    const vectorDeleteCount = { skippedDisabled: 0, skippedMissingChunk: 0, skippedMissingVector: 0 }
    if (hasEmbeddings) {
      const embeddings = source.prepare('SELECT * FROM lite_embeddings').all()
      const dimensions = [...new Set(embeddings.map((row) => Math.trunc(Number(row.dimension ?? 0))))].filter((dim) => dim > 0)
      const availableTables = new Set()
      for (const dim of dimensions) {
        if (tableExists(source, `vec_embeddings_${dim}`)) availableTables.add(dim)
      }
      const vectorBlobs = new Map()
      const shadowReady = new Set()
      for (const dim of availableTables) {
        const hasShadow =
          tableExists(source, `vec_embeddings_${dim}_rowids`) &&
          tableExists(source, `vec_embeddings_${dim}_vector_chunks00`)
        if (hasShadow) {
          // Read raw Float32 vectors directly from sqlite-vec shadow tables (no vec0 extension required!)
          const chunkBufs = new Map()
          for (const cRow of source.prepare(`SELECT rowid, vectors FROM "vec_embeddings_${dim}_vector_chunks00"`).all()) {
            chunkBufs.set(Math.trunc(Number(cRow.rowid)), cRow.vectors)
          }
          const byteStride = dim * 4
          for (const rRow of source.prepare(`SELECT rowid, chunk_id, chunk_offset FROM "vec_embeddings_${dim}_rowids"`).all()) {
            const buf = chunkBufs.get(Math.trunc(Number(rRow.chunk_id)))
            if (buf === undefined) continue
            const start = Math.trunc(Number(rRow.chunk_offset)) * byteStride
            if (start < 0 || start + byteStride > buf.byteLength) continue
            const slice = buf.buffer.slice(buf.byteOffset + start, buf.byteOffset + start + byteStride)
            vectorBlobs.set(Math.trunc(Number(rRow.rowid)), new Uint8Array(slice))
          }
          shadowReady.add(dim)
          continue
        }
        try {
          const rows = source.prepare(`SELECT rowid AS row_key, embedding FROM "vec_embeddings_${dim}"`).all()
          for (const row of rows) vectorBlobs.set(Math.trunc(Number(row.row_key)), row.embedding)
        } catch (err) {
          if (shadowReady.has(dim)) continue
          throw err
        }
      }
      for (const row of embeddings) {
        if (row.is_enabled !== undefined && row.is_enabled !== null && Number(row.is_enabled) === 0) {
          vectorDeleteCount.skippedDisabled += 1
          continue
        }
        const chunkId = String(row.chunk_id ?? '')
        const chunk = readerChunkById.get(chunkId)
        const doc = chunk === undefined ? undefined : documentByKnowledge.get(String(chunk.knowledge_id))
        if (chunk === undefined || doc === undefined) {
          vectorDeleteCount.skippedMissingChunk += 1
          continue
        }
        const dim = Math.trunc(Number(row.dimension ?? 0))
        const rowKey = Math.trunc(Number(row.id))
        if (!availableTables.has(dim)) {
          vectorDeleteCount.skippedMissingVector += 1
          continue
        }
        const kbId = doc.kb_id
        const blob = vectorBlobs.get(rowKey)
        const embedding = decodeVector(blob, dim)
        if (embedding === undefined) {
          vectorDeleteCount.skippedMissingVector += 1
          continue
        }
        vectorDocIds.add(doc.id)
        vectorRows.push(
          options.apply
            ? {
                namespace: `kb:${kbId}`,
                id: `kb:${kbId}:${chunkId}`,
                embedding,
                payload: {
                  docId: doc.id,
                  effectiveFrom: doc.effective_from,
                  effectiveUntil: doc.effective_until
                }
              }
            : {
                namespace: `kb:${kbId}`,
                id: `kb:${kbId}:${chunkId}`,
                dimension: dim
              }
        )
      }
    }

    for (const doc of documents) {
      if (!vectorDocIds.has(doc.id)) continue
      const meta = safeParseJson(doc.meta_json)
      meta.vectorIndexed = true
      doc.meta_json = JSON.stringify(meta)
    }

    const dimensionsByKb = new Map()
    if (hasEmbeddings) {
      for (const row of source.prepare('SELECT * FROM lite_embeddings').all()) {
        const dimension = Math.trunc(Number(row.dimension ?? 0))
        if (dimension <= 0) continue
        const doc = documentByKnowledge.get(String(row.knowledge_id ?? ''))
        const kbId = doc?.kb_id ?? String(row.knowledge_base_id ?? '')
        if (!dimensionsByKb.has(kbId)) dimensionsByKb.set(kbId, dimension)
      }
    }
    const kbConfig = knowledgeBases.map((kb) => ({
      id: String(kb.id),
      name: String(kb.name ?? kb.id),
      description: String(kb.description ?? ''),
      embeddingModel: String(kb.embedding_model_id ?? ''),
      embeddingDim: dimensionsByKb.get(String(kb.id)) ?? 768
    }))

    const report = {
      source: sourcePath,
      dryRun: !options.apply,
      embeddingApiCalls: 0,
      knowledgeBases: kbConfig,
      counts: {
        documents: documents.length,
        knowledgeDocs: knowledgeRows.length,
        chunks: chunks.length,
        vectors: vectorRows.length,
        images: imageRows.length,
        blobs: blobCount.written
      },
      vector: {
        dimensions: hasEmbeddings
          ? [...new Set(source.prepare('SELECT DISTINCT dimension FROM lite_embeddings').all().map((row) => Number(row.dimension)).filter((dim) => dim > 0))]
          : [],
        skipped: vectorDeleteCount
      },
      outputs: options.apply
        ? {
            blobs: blobsDir,
            bases: join(outDir, 'kb_bases.json'),
            documents: join(outDir, 'kb_documents.jsonl'),
            chunks: join(outDir, 'kb_chunks.jsonl'),
            vectors: join(outDir, 'vectors.jsonl'),
            report: join(outDir, 'migration-report.json'),
            sqlite: options.db === '' ? null : resolve(options.db)
          }
        : null
    }

    if (options.apply) {
      writeFileSync(join(outDir, 'kb_bases.json'), `${JSON.stringify(kbConfig, null, 2)}\n`)
      writeJsonl(join(outDir, 'kb_documents.jsonl'), documents)
      writeJsonl(join(outDir, 'kb_chunks.jsonl'), chunks)
      writeJsonl(join(outDir, 'vectors.jsonl'), vectorRows)
      writeFileSync(join(outDir, 'migration-report.json'), `${JSON.stringify(report, null, 2)}\n`)
      if (options.db !== '') {
        insertIntoDatabase(resolve(options.db), documents, chunks)
      }
    }

    return report
  } finally {
    source.close()
  }
}

function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    console.error(usage())
    process.exitCode = 2
    return
  }
  if (options.help || options.src === '') {
    console.log(usage())
    return
  }
  try {
    const report = migrate(options)
    console.log(JSON.stringify(report, null, 2))
    if (report.dryRun) {
      console.error('Dry-run only; re-run with --apply to write blobs/, JSONL and (optional) SQLite rows.')
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main()
}
