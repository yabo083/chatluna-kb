#!/usr/bin/env node
/**
 * Maintenance actions for chatluna-kb-v3 SQLite + blob storage.
 *
 * Dry-run is the default and writes nothing. `--apply` is required to mutate
 * anything. At least one action flag must be selected:
 *   --checkpoint   PRAGMA wal_checkpoint(TRUNCATE)
 *   --clean-blobs  delete unreferenced blob files older than 10 minutes
 *   --fix-drift    set kb_documents.chunk_count to the actual chunk count
 *   --vacuum       VACUUM the database (stop the service and back up first)
 *
 * Usage:
 *   node scripts/maintain-kb.mjs --db <chatluna.db> [--blobs <blobsDir>]
 *        [--apply] [--checkpoint] [--clean-blobs] [--fix-drift] [--vacuum]
 */

import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

const FRESH_BLOB_AGE_MS = 10 * 60 * 1000
const BLOB_FILE_NAME = /^[a-f0-9]{64}\.[a-z0-9]{1,12}$/u

function parseArgs(argv) {
  const options = {
    db: '',
    blobs: '',
    apply: false,
    checkpoint: false,
    cleanBlobs: false,
    fixDrift: false,
    vacuum: false,
    help: false
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--apply') {
      options.apply = true
      continue
    }
    if (arg === '--checkpoint') {
      options.checkpoint = true
      continue
    }
    if (arg === '--clean-blobs') {
      options.cleanBlobs = true
      continue
    }
    if (arg === '--fix-drift') {
      options.fixDrift = true
      continue
    }
    if (arg === '--vacuum') {
      options.vacuum = true
      continue
    }
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    const eq = arg.indexOf('=')
    const key = eq === -1 ? arg : arg.slice(0, eq)
    const inline = eq === -1 ? undefined : arg.slice(eq + 1)
    if (key !== '--db' && key !== '--blobs') throw new Error(`unknown argument: ${arg}`)
    const value = inline ?? argv[index + 1]
    if (inline === undefined) index += 1
    if (typeof value !== 'string' || value === '') throw new Error(`${key} requires a value`)
    if (key === '--db') options.db = value
    else options.blobs = value
  }
  return options
}

function usage() {
  return [
    'Usage: node scripts/maintain-kb.mjs --db <chatluna.db> [--blobs <blobsDir>]',
    '       [--apply] [--checkpoint] [--clean-blobs] [--fix-drift] [--vacuum]',
    '',
    'Dry-run is the default and prints planned counts/bytes without mutating.',
    'Select at least one action. --apply performs the selected mutations.',
    'Stop the chatluna service and back up the database before --vacuum.'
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

function databaseState(db, dbPath) {
  const pageSize = pragmaNumber(db, 'page_size')
  const pageCount = pragmaNumber(db, 'page_count')
  const freelistCount = pragmaNumber(db, 'freelist_count')
  return {
    bytes: fileSize(dbPath),
    pageSize,
    pageCount,
    freelistCount,
    freelistRatio: pageCount > 0 ? roundRatio(freelistCount / pageCount) : 0,
    walBytes: fileSize(`${dbPath}-wal`)
  }
}

function driftSummary(rows) {
  return {
    mismatchedDocs: rows.length,
    recordedSum: rows.reduce((total, row) => total + row.recorded, 0),
    actualSum: rows.reduce((total, row) => total + row.actual, 0),
    docs: rows.map((row) => ({
      id: row.id,
      kbId: row.kbId,
      kind: row.kind,
      status: row.status,
      recorded: row.recorded,
      actual: row.actual
    }))
  }
}

function driftRows(db) {
  return db
    .prepare(
      `SELECT d.id AS id, d.kb_id AS kb_id, d.kind AS kind, d.status AS status,
              COALESCE(d.chunk_count, 0) AS recorded, COUNT(c.id) AS actual
         FROM kb_documents d
         LEFT JOIN kb_chunks c ON c.doc_id = d.id
        GROUP BY d.id
       HAVING COALESCE(d.chunk_count, -1) != COUNT(c.id)
        ORDER BY d.id`
    )
    .all()
    .map((row) => ({
      id: String(row.id),
      kbId: String(row.kb_id ?? ''),
      kind: String(row.kind ?? ''),
      status: String(row.status ?? ''),
      recorded: finiteNumber(row.recorded),
      actual: finiteNumber(row.actual)
    }))
}

function fixDrift(db, apply) {
  const rows = driftRows(db)
  const before = driftSummary(rows)
  if (!apply) return { applied: false, planned: rows.length, updated: 0, before }

  let updated = 0
  db.exec('BEGIN')
  try {
    const update = db.prepare('UPDATE kb_documents SET chunk_count = ? WHERE id = ?')
    for (const row of rows) {
      updated += Number(update.run(row.actual, row.id).changes)
    }
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // rollback failure should not hide the original error
    }
    throw error
  }
  return { applied: true, planned: rows.length, updated, before, after: driftSummary(driftRows(db)) }
}

function cleanBlobs(db, blobsRaw, apply) {
  const blobsDir = resolve(blobsRaw)
  if (!existsSync(blobsDir) || !statSync(blobsDir).isDirectory()) {
    throw new Error(`blobs directory not found: ${blobsDir}`)
  }
  const referenced = new Set(
    db
      .prepare("SELECT DISTINCT storage_id FROM kb_documents WHERE storage_id IS NOT NULL AND storage_id != ''")
      .all()
      .map((row) => String(row.storage_id))
  )
  const cutoff = Date.now() - FRESH_BLOB_AGE_MS
  const eligible = []
  const summary = {
    applied: apply,
    blobsDir,
    minAgeMs: FRESH_BLOB_AGE_MS,
    totalFiles: 0,
    totalBytes: 0,
    referencedStorageIds: referenced.size,
    referencedFiles: 0,
    orphanCount: 0,
    orphanBytes: 0,
    eligibleCount: 0,
    eligibleBytes: 0,
    freshCount: 0,
    freshBytes: 0,
    removedCount: 0,
    removedBytes: 0,
    ignoredCount: 0
  }
  for (const entry of readdirSync(blobsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !BLOB_FILE_NAME.test(entry.name)) {
      summary.ignoredCount += 1
      continue
    }
    const path = join(blobsDir, entry.name)
    let stat
    try {
      stat = statSync(path)
    } catch {
      continue
    }
    summary.totalFiles += 1
    summary.totalBytes += stat.size
    if (referenced.has(entry.name)) {
      summary.referencedFiles += 1
      continue
    }
    summary.orphanCount += 1
    summary.orphanBytes += stat.size
    if (stat.mtimeMs < cutoff) {
      summary.eligibleCount += 1
      summary.eligibleBytes += stat.size
      eligible.push({ name: entry.name, size: stat.size })
    } else {
      summary.freshCount += 1
      summary.freshBytes += stat.size
    }
  }
  if (!apply) return summary
  for (const blob of eligible) {
    try {
      unlinkSync(join(blobsDir, blob.name))
    } catch (error) {
      if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') continue
      throw error
    }
    summary.removedCount += 1
    summary.removedBytes += blob.size
  }
  return summary
}

function checkpoint(db, dbPath, apply) {
  const walBytesBefore = fileSize(`${dbPath}-wal`)
  if (!apply) return { applied: false, walBytesBefore }
  const row = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
  return {
    applied: true,
    busy: finiteNumber(row?.busy),
    log: finiteNumber(row?.log),
    checkpointed: finiteNumber(row?.checkpointed),
    walBytesBefore,
    walBytesAfter: fileSize(`${dbPath}-wal`)
  }
}

function vacuum(db, dbPath, apply) {
  const before = databaseState(db, dbPath)
  if (!apply) return { applied: false, before }
  db.exec('VACUUM')
  return { applied: true, before, after: databaseState(db, dbPath) }
}

export function maintain(options) {
  const dbRaw = typeof options.db === 'string' ? options.db.trim() : ''
  if (dbRaw === '') throw new Error('--db is required')
  const apply = options.apply === true
  const actions = []
  if (options.checkpoint === true) actions.push('checkpoint')
  if (options.cleanBlobs === true) actions.push('clean-blobs')
  if (options.fixDrift === true) actions.push('fix-drift')
  if (options.vacuum === true) actions.push('vacuum')
  if (actions.length === 0) throw new Error('at least one action is required (--checkpoint, --clean-blobs, --fix-drift, or --vacuum)')
  const blobsRaw = typeof options.blobs === 'string' ? options.blobs.trim() : ''
  if (options.cleanBlobs === true && blobsRaw === '') throw new Error('--clean-blobs requires --blobs')

  const dbPath = resolve(dbRaw)
  if (!existsSync(dbPath)) throw new Error(`database not found: ${dbPath}`)

  const db = new DatabaseSync(dbPath, apply ? {} : { readOnly: true })
  try {
    for (const required of ['kb_documents', 'kb_chunks']) {
      if (!tableExists(db, required)) throw new Error(`database is missing table: ${required}`)
    }
    const summary = {
      mode: apply ? 'apply' : 'dry-run',
      dryRun: !apply,
      database: dbPath,
      actions,
      before: databaseState(db, dbPath)
    }
    if (options.fixDrift === true) summary.fixDrift = fixDrift(db, apply)
    if (options.cleanBlobs === true) summary.cleanBlobs = cleanBlobs(db, blobsRaw, apply)
    if (options.checkpoint === true) summary.checkpoint = checkpoint(db, dbPath, apply)
    if (options.vacuum === true) summary.vacuum = vacuum(db, dbPath, apply)
    return summary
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
  if (options.db === '') {
    console.error('--db is required')
    console.error(usage())
    process.exitCode = 2
    return
  }
  try {
    const report = maintain(options)
    console.log(JSON.stringify(report, null, 2))
    if (report.dryRun) {
      console.error('Dry-run only; re-run with --apply to perform the selected actions.')
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main()
}
