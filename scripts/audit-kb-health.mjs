#!/usr/bin/env node
/**
 * Read-only health audit for chatluna-kb-v3 SQLite + blob storage.
 *
 * Opens the database with `readOnly: true`, never writes the database, and
 * prints a JSON report covering SQLite page/freelist/WAL state, table row
 * counts, chunk_count drift, per-KB counts, chunk structure health, indexes,
 * large column byte footprints, and (optionally) blob orphans/dangling refs.
 *
 * Usage:
 *   node scripts/audit-kb-health.mjs --db <chatluna.db> [--blobs <blobsDir>]
 *        [--out <report.json>] [--pretty] [--quarantine-empty-blobs]
 *
 * `--quarantine-empty-blobs` is the only mutating mode: it opens the database
 * read-write, marks placeholder rows without a stored blob as failed inside a
 * transaction, and merges quarantine flags into meta_json. Without the flag
 * the database is opened read-only and never modified.
 */

import { existsSync, readdirSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { isSeparatorOnlyText } from '../src/infra/chunker.ts'

const MICRO_CHUNK_CHARS = 32
const TOP_COLUMNS = 10
const BLOB_FILE_NAME = /^[a-f0-9]{64}\.[a-z0-9]{1,12}$/u
const QUARANTINE_ERROR = '无原文件占位记录已隔离'

function parseArgs(argv) {
  const options = {
    db: '',
    blobs: '',
    out: '',
    pretty: false,
    quarantineEmptyBlobs: false,
    help: false
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--pretty') {
      options.pretty = true
      continue
    }
    if (arg === '--quarantine-empty-blobs') {
      options.quarantineEmptyBlobs = true
      continue
    }
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    const eq = arg.indexOf('=')
    const key = eq === -1 ? arg : arg.slice(0, eq)
    const inline = eq === -1 ? undefined : arg.slice(eq + 1)
    if (key !== '--db' && key !== '--blobs' && key !== '--out') {
      throw new Error(`unknown argument: ${arg}`)
    }
    const value = inline ?? argv[index + 1]
    if (inline === undefined) index += 1
    if (typeof value !== 'string' || value === '') throw new Error(`${key} requires a value`)
    if (key === '--db') options.db = value
    else if (key === '--blobs') options.blobs = value
    else options.out = value
  }
  return options
}

function usage() {
  return [
    'Usage: node scripts/audit-kb-health.mjs --db <chatluna.db> [--blobs <blobsDir>]',
    '       [--out <report.json>] [--pretty] [--quarantine-empty-blobs]',
    '',
    'Read-only health audit. Never modifies the database or blobs unless',
    '--quarantine-empty-blobs is passed, which explicitly opens the database',
    'read-write and marks empty-blob placeholder documents as failed inside a',
    'transaction.',
    '--pretty indents the JSON output; --out also writes the JSON report to a file.'
  ].join('\n')
}

function tableExists(db, name) {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
  return row !== undefined && row !== null
}

function finiteNumber(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : 0
}

function fileSize(path) {
  if (!existsSync(path)) return 0
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

function roundRatio(value) {
  return Math.round(value * 10000) / 10000
}

function pragmaNumber(db, name) {
  const row = db.prepare(`PRAGMA ${name}`).get()
  return row === undefined || row === null ? 0 : finiteNumber(row[name])
}

function escapeIdent(identifier) {
  return `"${String(identifier).replaceAll('"', '""')}"`
}

function tableColumns(db, table) {
  return db
    .prepare(`PRAGMA table_info(${escapeIdent(table)})`)
    .all()
    .map((row) => String(row.name))
}

function largeColumns(db, tables) {
  const entries = []
  for (const table of tables) {
    const columns = tableColumns(db, table)
    if (columns.length === 0) continue
    const select = columns
      .map((column, index) => `COALESCE(SUM(LENGTH(CAST(${escapeIdent(column)} AS BLOB))), 0) AS "c${index}"`)
      .join(', ')
    const row = db.prepare(`SELECT ${select} FROM ${escapeIdent(table)}`).get()
    columns.forEach((column, index) => {
      const bytes = row === undefined || row === null ? 0 : finiteNumber(row[`c${index}`])
      if (bytes > 0) entries.push({ table, column, bytes })
    })
  }
  entries.sort((left, right) => right.bytes - left.bytes || left.table.localeCompare(right.table) || left.column.localeCompare(right.column))
  return entries.slice(0, TOP_COLUMNS)
}

function perKbCounts(db, docColumns, chunkColumns) {
  const merged = new Map()
  const ensure = (kbId) => {
    let entry = merged.get(kbId)
    if (entry === undefined) {
      entry = { kbId, documents: 0, chunks: 0 }
      merged.set(kbId, entry)
    }
    return entry
  }
  if (docColumns.includes('kb_id')) {
    for (const row of db.prepare('SELECT kb_id, COUNT(*) AS count FROM kb_documents GROUP BY kb_id').all()) {
      ensure(String(row.kb_id ?? '')).documents = finiteNumber(row.count)
    }
  }
  if (chunkColumns.includes('kb_id')) {
    for (const row of db.prepare('SELECT kb_id, COUNT(*) AS count FROM kb_chunks GROUP BY kb_id').all()) {
      ensure(String(row.kb_id ?? '')).chunks = finiteNumber(row.count)
    }
  }
  return [...merged.values()].sort((left, right) => left.kbId.localeCompare(right.kbId))
}

function driftReport(db, docColumns) {
  const actualTotal = finiteNumber(db.prepare('SELECT COUNT(*) AS total FROM kb_chunks').get()?.total)
  const missingColumns = ['id', 'kind', 'status', 'chunk_count'].filter((column) => !docColumns.includes(column))
  if (missingColumns.length > 0) {
    return {
      skipped: true,
      reason: 'missingColumns',
      missingColumns,
      actualTotal,
      driftDocCount: 0,
      driftDocs: []
    }
  }
  const kbIdExpr = docColumns.includes('kb_id') ? 'd.kb_id' : "''"
  const rows = db
    .prepare(
      `SELECT d.id AS id, ${kbIdExpr} AS kb_id, d.kind AS kind, d.status AS status,
              d.chunk_count AS recorded, COUNT(c.id) AS actual
         FROM kb_documents d
         LEFT JOIN kb_chunks c ON c.doc_id = d.id
        WHERE d.kind != 'image' AND d.status = 'completed'
        GROUP BY d.id
       HAVING d.chunk_count != COUNT(c.id)
        ORDER BY d.id`
    )
    .all()
  const recordedSum = finiteNumber(
    db.prepare('SELECT COALESCE(SUM(chunk_count), 0) AS total FROM kb_documents').get()?.total
  )
  return {
    skipped: false,
    recordedSum,
    actualTotal,
    driftDocCount: rows.length,
    driftDocs: rows.map((row) => ({
      id: String(row.id),
      kbId: String(row.kb_id ?? ''),
      kind: String(row.kind ?? ''),
      status: String(row.status ?? ''),
      recorded: finiteNumber(row.recorded),
      actual: finiteNumber(row.actual)
    }))
  }
}

function chunkHealth(db, chunkColumns) {
  const hasCharCount = chunkColumns.includes('char_count')
  const contentExpr = chunkColumns.includes('content') ? 'content' : "'' AS content"
  const select = hasCharCount ? `char_count, ${contentExpr}` : contentExpr
  let microChunks = 0
  let separatorOnlyChunks = 0
  for (const row of db.prepare(`SELECT ${select} FROM kb_chunks`).iterate()) {
    const content = typeof row.content === 'string' ? row.content : ''
    const storedChars = hasCharCount && row.char_count !== null && row.char_count !== undefined
      ? finiteNumber(row.char_count)
      : content.length
    if (storedChars < MICRO_CHUNK_CHARS) microChunks += 1
    if (isSeparatorOnlyText(content)) separatorOnlyChunks += 1
  }
  const missingHoleColumns = ['doc_id', 'chunk_index'].filter((column) => !chunkColumns.includes(column))
  const holeDocs = []
  if (missingHoleColumns.length === 0) {
    for (const row of db
      .prepare('SELECT doc_id, COUNT(*) AS count, MAX(chunk_index) AS max_index FROM kb_chunks GROUP BY doc_id ORDER BY doc_id')
      .all()) {
      const count = finiteNumber(row.count)
      const maxIndex = finiteNumber(row.max_index)
      if (maxIndex + 1 !== count) {
        holeDocs.push({ docId: String(row.doc_id ?? ''), count, maxIndex })
      }
    }
  }
  return {
    microChunks,
    separatorOnlyChunks,
    holeDocCount: holeDocs.length,
    holeDocs,
    ...(missingHoleColumns.length > 0 ? { holesSkipped: true, missingHoleColumns } : {})
  }
}

function indexList(db) {
  return db
    .prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name LIKE 'kb_%' ORDER BY tbl_name, name")
    .all()
    .map((row) => ({
      name: String(row.name),
      table: String(row.tbl_name),
      sql: row.sql === null || row.sql === undefined ? null : String(row.sql)
    }))
}

function placeholderDocsWhere(docColumns) {
  const missing = ['id', 'storage_id'].filter((column) => !docColumns.includes(column))
  const clauses = []
  if (docColumns.includes('status')) clauses.push("status = 'pending_transcribe'")
  if (docColumns.includes('kind')) clauses.push("kind IN ('image', 'audio', 'pdf')")
  if (docColumns.includes('error_message')) clauses.push(`error_message = '${QUARANTINE_ERROR}'`)
  if (missing.length === 0 && clauses.length === 0) missing.push('kind', 'status')
  if (missing.length > 0) return { missing, where: '' }
  return {
    missing: [],
    where: `(storage_id IS NULL OR storage_id = '') AND (${clauses.join(' OR ')})`
  }
}

function placeholderDocsReport(db, docColumns) {
  const { missing, where } = placeholderDocsWhere(docColumns)
  if (missing.length > 0) {
    return { skipped: true, reason: 'missingColumns', missingColumns: missing, count: 0, docs: [] }
  }
  const kbExpr = docColumns.includes('kb_id') ? 'kb_id' : "'' AS kb_id"
  const titleExpr = docColumns.includes('title') ? 'title' : "'' AS title"
  const kindExpr = docColumns.includes('kind') ? 'kind' : "'' AS kind"
  const statusExpr = docColumns.includes('status') ? 'status' : "'' AS status"
  const rows = db
    .prepare(
      `SELECT id AS id, ${kbExpr}, ${titleExpr}, ${kindExpr}, ${statusExpr}
         FROM kb_documents
        WHERE ${where}
        ORDER BY id`
    )
    .all()
  return {
    skipped: false,
    count: rows.length,
    docs: rows.map((row) => ({
      id: String(row.id),
      kbId: String(row.kb_id ?? ''),
      title: String(row.title ?? ''),
      kind: String(row.kind ?? ''),
      status: String(row.status ?? '')
    }))
  }
}

function mergeQuarantineMeta(raw, quarantinedAt) {
  let base = {}
  if (typeof raw === 'string' && raw.trim() !== '') {
    try {
      const parsed = JSON.parse(raw)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) base = { ...parsed }
    } catch {
      base = {}
    }
  }
  return JSON.stringify({ ...base, quarantined: true, quarantinedAt })
}

function quarantineEmptyBlobDocs(db, docColumns) {
  const required = ['id', 'storage_id', 'kind', 'status', 'error_message', 'meta_json'].filter(
    (column) => !docColumns.includes(column)
  )
  if (required.length > 0) {
    return {
      applied: false,
      reason: 'missingColumns',
      missingColumns: required,
      updated: 0,
      skipped: 0
    }
  }
  const { where } = placeholderDocsWhere(docColumns)
  const rows = db
    .prepare(
      `SELECT id AS id, status AS status, meta_json AS meta_json
         FROM kb_documents
        WHERE ${where}
        ORDER BY id`
    )
    .all()
  const targets = rows.filter((row) => String(row.status ?? '') !== 'failed')
  const hasUpdatedAt = docColumns.includes('updated_at')
  const summary = {
    applied: true,
    matched: rows.length,
    updated: 0,
    skipped: rows.length - targets.length,
    errorMessage: QUARANTINE_ERROR
  }
  if (targets.length === 0) return summary
  const quarantinedAt = new Date().toISOString()
  const updateSql = `UPDATE kb_documents
        SET status = 'failed', error_message = ?, meta_json = ?${hasUpdatedAt ? ', updated_at = ?' : ''}
      WHERE id = ?`
  const statement = db.prepare(updateSql)
  const now = Date.now()
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const row of targets) {
      const metaJson = mergeQuarantineMeta(row.meta_json, quarantinedAt)
      if (hasUpdatedAt) {
        statement.run(QUARANTINE_ERROR, metaJson, now, String(row.id))
      } else {
        statement.run(QUARANTINE_ERROR, metaJson, String(row.id))
      }
      summary.updated += 1
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  summary.quarantinedAt = quarantinedAt
  return summary
}

function blobReport(db, blobsDir, docColumns) {
  const referenced = new Set(
    docColumns.includes('storage_id')
      ? db
        .prepare("SELECT DISTINCT storage_id FROM kb_documents WHERE storage_id IS NOT NULL AND storage_id != ''")
        .all()
        .map((row) => String(row.storage_id))
        .filter((id) => BLOB_FILE_NAME.test(id))
      : []
  )
  const resolved = resolve(blobsDir)
  const exists = existsSync(resolved) && statSync(resolved).isDirectory()
  const fileNames = new Set()
  let totalFiles = 0
  let totalBytes = 0
  let orphanBlobs = 0
  let orphanBytes = 0
  let nonBlobFiles = 0
  let nonBlobBytes = 0
  if (exists) {
    for (const entry of readdirSync(resolved, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      let size = 0
      try {
        size = statSync(join(resolved, entry.name)).size
      } catch {
        continue
      }
      if (!BLOB_FILE_NAME.test(entry.name)) {
        nonBlobFiles += 1
        nonBlobBytes += size
        continue
      }
      fileNames.add(entry.name)
      totalFiles += 1
      totalBytes += size
      if (!referenced.has(entry.name)) {
        orphanBlobs += 1
        orphanBytes += size
      }
    }
  }
  const referencedFiles = [...referenced].filter((id) => fileNames.has(id)).length
  const danglingRefs = [...referenced].filter((id) => !fileNames.has(id)).length
  return {
    path: resolved,
    exists,
    totalFiles,
    totalBytes,
    referencedStorageIds: referenced.size,
    referencedFiles,
    orphanBlobs,
    orphanBytes,
    nonBlobFiles,
    nonBlobBytes,
    danglingRefs
  }
}

export function audit(options) {
  const dbRaw = typeof options.db === 'string' ? options.db.trim() : ''
  if (dbRaw === '') throw new Error('--db is required')
  const dbPath = resolve(dbRaw)
  if (!existsSync(dbPath)) throw new Error(`database not found: ${dbPath}`)

  const quarantine = options.quarantineEmptyBlobs === true
  const db = new DatabaseSync(dbPath, { readOnly: !quarantine })
  try {
    for (const required of ['kb_documents', 'kb_chunks']) {
      if (!tableExists(db, required)) throw new Error(`database is missing table: ${required}`)
    }

    const pageSize = pragmaNumber(db, 'page_size')
    const pageCount = pragmaNumber(db, 'page_count')
    const freelistCount = pragmaNumber(db, 'freelist_count')
    const journalMode = String(db.prepare('PRAGMA journal_mode').get()?.journal_mode ?? '')
    const walPath = `${dbPath}-wal`
    const shmPath = `${dbPath}-shm`
    const docColumns = tableColumns(db, 'kb_documents')
    const chunkColumns = tableColumns(db, 'kb_chunks')
    const quarantineSummary = quarantine ? quarantineEmptyBlobDocs(db, docColumns) : undefined
    const documentCount = finiteNumber(db.prepare('SELECT COUNT(*) AS total FROM kb_documents').get()?.total)
    const chunkCount = finiteNumber(db.prepare('SELECT COUNT(*) AS total FROM kb_chunks').get()?.total)

    const report = {
      generatedAt: new Date().toISOString(),
      database: {
        path: dbPath,
        bytes: fileSize(dbPath),
        pageSize,
        pageCount,
        freelistCount,
        freelistRatio: pageCount > 0 ? roundRatio(freelistCount / pageCount) : 0,
        journalMode,
        walBytes: fileSize(walPath),
        shmBytes: fileSize(shmPath)
      },
      tables: {
        kb_documents: documentCount,
        kb_chunks: chunkCount
      },
      chunkCount: driftReport(db, docColumns),
      perKb: perKbCounts(db, docColumns, chunkColumns),
      chunkHealth: chunkHealth(db, chunkColumns),
      emptyBlobDocs: placeholderDocsReport(db, docColumns),
      indexes: indexList(db),
      largeColumns: largeColumns(db, ['kb_documents', 'kb_chunks']),
      ...(quarantineSummary === undefined ? {} : { quarantine: quarantineSummary })
    }

    const blobsRaw = typeof options.blobs === 'string' ? options.blobs.trim() : ''
    if (blobsRaw !== '') report.blobs = blobReport(db, blobsRaw, docColumns)
    return report
  } finally {
    db.close()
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
  if (options.help) {
    console.log(usage())
    return
  }
  try {
    const report = audit(options)
    const text = JSON.stringify(report, null, options.pretty ? 2 : undefined)
    if (options.out !== '') {
      const outPath = resolve(options.out)
      mkdirSync(dirname(outPath), { recursive: true })
      writeFileSync(outPath, `${text}\n`)
    }
    console.log(text)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main()
}
