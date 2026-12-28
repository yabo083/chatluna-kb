#!/usr/bin/env node
/**
 * Repair chatluna-kb-v3 data after migrating from weknora-lite SQLite.
 *
 * Fixes:
 * 1. Adds `kb_documents.folder_path` when the column is missing and backfills it
 *    from old `knowledges.folder_path` (normalized legacy folder taxonomy).
 * 2. Deletes migrated legacy non-reader chunks (`parent_text`, `image_caption`)
 *    whose `chunk_index` duplicated real reader chunks.
 * 3. Recomputes `chunk_count`, `char_count` and `toc_json` for affected v3
 *    documents without touching `updated_at` or `byte_size`.
 *
 * Dry-run is the default and writes nothing. Stop the chatluna service before
 * running with `--apply`, and back up the target `chatluna.db` first.
 *
 * Usage:
 *   node scripts/repair-legacy-migration.mjs --src <weknora.db> --db <chatluna.db> [--apply]
 */

import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { normalizeFolderPath } from '../src/infra/folder-path.ts'

const LEGACY_CHUNK_TYPES = ['parent_text', 'image_caption']
const BATCH_SIZE = 400

function parseArgs(argv) {
  const options = { src: '', db: '', apply: false, help: false }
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
    if (!['--src', '--db'].includes(key)) {
      throw new Error(`unknown argument: ${arg}`)
    }
    const value = inlineValue ?? argv[index + 1]
    if (inlineValue === undefined) index += 1
    if (typeof value !== 'string' || value === '') throw new Error(`${key} requires a value`)
    if (key === '--src') options.src = value
    else if (key === '--db') options.db = value
  }
  return options
}

function usage() {
  return [
    'Usage: node scripts/repair-legacy-migration.mjs --src <weknora.db> --db <chatluna.db> [--apply]',
    '',
    'Dry-run is the default and writes nothing. --apply repairs kb_documents.folder_path,',
    'removes migrated parent_text/image_caption duplicate chunks and recomputes',
    'chunk_count/char_count/toc_json for affected documents in one transaction.',
    'Stop the chatluna service and back up chatluna.db before using --apply.'
  ].join('\n')
}

function tableExists(db, name) {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
  return row !== undefined && row !== null
}

function tableColumns(db, table) {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all()
  return new Set(rows.map((row) => String(row.name)))
}

function chunkList(values, size) {
  const batches = []
  for (let index = 0; index < values.length; index += size) {
    batches.push(values.slice(index, index + size))
  }
  return batches
}

function placeholders(count) {
  return new Array(count).fill('?').join(', ')
}

function buildToc(chunkRows) {
  const sections = []
  let current
  for (const chunk of chunkRows) {
    const path = typeof chunk.heading_path === 'string' ? chunk.heading_path : ''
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

function finiteNumber(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : 0
}

function loadDuplicateGroups(db) {
  return db
    .prepare(
      'SELECT doc_id, chunk_index FROM kb_chunks GROUP BY doc_id, chunk_index HAVING COUNT(*) > 1'
    )
    .all()
    .map((row) => ({ docId: String(row.doc_id), chunkIndex: Number(row.chunk_index) }))
}

export function repair(options) {
  const srcRaw = typeof options.src === 'string' ? options.src.trim() : ''
  const dbRaw = typeof options.db === 'string' ? options.db.trim() : ''
  if (srcRaw === '' || dbRaw === '') throw new Error('--src and --db are required')
  const sourcePath = resolve(srcRaw)
  const targetPath = resolve(dbRaw)
  if (!existsSync(sourcePath)) throw new Error(`source database not found: ${sourcePath}`)
  if (!existsSync(targetPath)) throw new Error(`target database not found: ${targetPath}`)
  const apply = options.apply === true

  const source = new DatabaseSync(sourcePath, { readOnly: true })
  const target = new DatabaseSync(targetPath, apply ? {} : { readOnly: true })
  try {
    for (const required of ['knowledges', 'chunks']) {
      if (!tableExists(source, required)) throw new Error(`source database is missing table: ${required}`)
    }
    for (const required of ['kb_documents', 'kb_chunks']) {
      if (!tableExists(target, required)) throw new Error(`target database is missing table: ${required}`)
    }

    // ---- read legacy source -------------------------------------------------
    const knowledgeColumns = tableColumns(source, 'knowledges')
    const oldFolderById = new Map()
    if (knowledgeColumns.has('folder_path')) {
      const where = knowledgeColumns.has('deleted_at') ? 'WHERE deleted_at IS NULL' : ''
      for (const row of source.prepare(`SELECT id, folder_path FROM knowledges ${where}`).all()) {
        const normalized = normalizeFolderPath(row.folder_path)
        if (normalized !== '') oldFolderById.set(String(row.id), normalized)
      }
    }

    const chunkColumns = tableColumns(source, 'chunks')
    const legacyChunks = []
    if (chunkColumns.has('chunk_type')) {
      const clauses = [`chunk_type IN (${LEGACY_CHUNK_TYPES.map(() => '?').join(', ')})`]
      if (chunkColumns.has('deleted_at')) clauses.push('deleted_at IS NULL')
      const rows = source
        .prepare(
          `SELECT id, knowledge_id, chunk_index, chunk_type FROM chunks WHERE ${clauses.join(' AND ')}`
        )
        .all(...LEGACY_CHUNK_TYPES)
      for (const row of rows) {
        legacyChunks.push({
          id: String(row.id),
          knowledgeId: String(row.knowledge_id ?? ''),
          chunkIndex: Number(row.chunk_index ?? 0),
          type: String(row.chunk_type)
        })
      }
    }
    const legacyById = new Map(legacyChunks.map((chunk) => [chunk.id, chunk.type]))

    // ---- schema / folder paths ---------------------------------------------
    const hadFolderColumn = tableColumns(target, 'kb_documents').has('folder_path')
    let addedFolderColumn = false
    if (apply) {
      target.exec('BEGIN')
      if (!hadFolderColumn) {
        target.exec("ALTER TABLE kb_documents ADD COLUMN folder_path TEXT NOT NULL DEFAULT ''")
        addedFolderColumn = true
      }
    }

    const docRows = hadFolderColumn || addedFolderColumn
      ? target.prepare('SELECT id, parent_doc_id, folder_path FROM kb_documents').all()
      : target.prepare('SELECT id, parent_doc_id FROM kb_documents').all()
    const docIds = new Set(docRows.map((row) => String(row.id)))
    const folderUpdates = []
    let folderUnchanged = 0
    const projectedFolderById = new Map()
    for (const row of docRows) {
      projectedFolderById.set(String(row.id), normalizeFolderPath(row.folder_path))
    }
    for (const row of docRows) {
      const id = String(row.id)
      const oldFolder = oldFolderById.get(id)
      if (oldFolder === undefined) continue
      const current = normalizeFolderPath(row.folder_path)
      if (current === oldFolder) {
        folderUnchanged += 1
        continue
      }
      folderUpdates.push({ id, folderPath: oldFolder })
      projectedFolderById.set(id, oldFolder)
    }
    const childFolderUpdates = []
    for (const row of docRows) {
      const id = String(row.id)
      const parentDocId = row.parent_doc_id === null || row.parent_doc_id === undefined
        ? ''
        : String(row.parent_doc_id)
      if (parentDocId === '') continue
      const currentRaw = typeof row.folder_path === 'string' ? row.folder_path : ''
      if (currentRaw !== '') continue
      const parentFolder = projectedFolderById.get(parentDocId)
      if (parentFolder === undefined || parentFolder === '') continue
      childFolderUpdates.push({ id, folderPath: parentFolder })
    }

    // ---- match legacy duplicate chunks in v3 --------------------------------
    const matchedChunks = new Map()
    for (const batch of chunkList([...legacyById.keys()], BATCH_SIZE)) {
      if (batch.length === 0) continue
      const rows = target
        .prepare(`SELECT id, doc_id FROM kb_chunks WHERE id IN (${placeholders(batch.length)})`)
        .all(...batch)
      for (const row of rows) {
        matchedChunks.set(String(row.id), String(row.doc_id))
      }
    }
    const affectedDocs = new Set(matchedChunks.values())
    const deletedByType = { parent_text: 0, image_caption: 0 }
    for (const id of matchedChunks.keys()) {
      const type = legacyById.get(id)
      if (type === 'parent_text') deletedByType.parent_text += 1
      else if (type === 'image_caption') deletedByType.image_caption += 1
    }

    const duplicateGroupsBefore = loadDuplicateGroups(target)

    // ---- apply deletes + folder updates ------------------------------------
    if (apply) {
      const updateFolder = target.prepare('UPDATE kb_documents SET folder_path = ? WHERE id = ?')
      for (const update of folderUpdates) updateFolder.run(update.folderPath, update.id)
      for (const update of childFolderUpdates) updateFolder.run(update.folderPath, update.id)
      for (const batch of chunkList([...matchedChunks.keys()], BATCH_SIZE)) {
        if (batch.length === 0) continue
        target.prepare(`DELETE FROM kb_chunks WHERE id IN (${placeholders(batch.length)})`).run(...batch)
      }
    }

    // ---- recompute affected documents --------------------------------------
    const affectedDocIds = [...affectedDocs].filter((id) => docIds.has(id)).sort()
    const loadDocChunks = target.prepare(
      'SELECT id, chunk_index, heading_path, char_count FROM kb_chunks WHERE doc_id = ? ORDER BY chunk_index, id'
    )
    const updateDoc = apply
      ? target.prepare('UPDATE kb_documents SET chunk_count = ?, char_count = ?, toc_json = ? WHERE id = ?')
      : undefined
    let docsRecomputed = 0
    let affectedDuplicateGroupsRemaining = 0
    const beforeGroupsByDoc = new Map()
    for (const group of duplicateGroupsBefore) {
      const list = beforeGroupsByDoc.get(group.docId) ?? []
      list.push(group.chunkIndex)
      beforeGroupsByDoc.set(group.docId, list)
    }
    const affectedGroupDocIds = new Set(
      duplicateGroupsBefore
        .filter((group) => affectedDocs.has(group.docId))
        .map((group) => group.docId)
    )
    let unaffectedDuplicateGroups = 0
    for (const group of duplicateGroupsBefore) {
      if (!affectedGroupDocIds.has(group.docId)) unaffectedDuplicateGroups += 1
    }

    for (const docId of affectedDocIds) {
      const remaining = []
      for (const row of loadDocChunks.all(docId)) {
        if (!apply && matchedChunks.has(String(row.id))) continue
        remaining.push({
          chunk_index: finiteNumber(row.chunk_index),
          heading_path: typeof row.heading_path === 'string' ? row.heading_path : '',
          char_count: finiteNumber(row.char_count)
        })
      }
      const chunkCount = remaining.length
      const charCount = remaining.reduce((sum, chunk) => sum + chunk.char_count, 0)
      const tocJson = JSON.stringify(buildToc(remaining))
      if (updateDoc !== undefined) {
        updateDoc.run(chunkCount, charCount, tocJson, docId)
      }
      docsRecomputed += 1
      if (!apply && beforeGroupsByDoc.has(docId)) {
        const indexCounts = new Map()
        for (const chunk of remaining) {
          const previous = indexCounts.get(chunk.chunk_index) ?? 0
          indexCounts.set(chunk.chunk_index, previous + 1)
        }
        for (const chunkIndex of beforeGroupsByDoc.get(docId) ?? []) {
          if ((indexCounts.get(chunkIndex) ?? 0) > 1) affectedDuplicateGroupsRemaining += 1
        }
      }
    }

    const duplicatesAfter = apply
      ? loadDuplicateGroups(target).length
      : unaffectedDuplicateGroups + affectedDuplicateGroupsRemaining

    if (apply) target.exec('COMMIT')

    return {
      mode: apply ? 'apply' : 'dry-run',
      dryRun: !apply,
      source: sourcePath,
      target: targetPath,
      schema: {
        folderPathColumnExists: hadFolderColumn,
        addedFolderPathColumn: addedFolderColumn
      },
      folderPath: {
        legacyPaths: oldFolderById.size,
        updated: folderUpdates.length,
        childUpdated: childFolderUpdates.length,
        unchanged: folderUnchanged
      },
      legacyChunks: {
        rows: legacyChunks.length,
        matched: matchedChunks.size,
        deleted: deletedByType
      },
      documents: {
        affected: affectedDocIds.length,
        recomputed: docsRecomputed
      },
      duplicates: {
        before: duplicateGroupsBefore.length,
        after: duplicatesAfter
      }
    }
  } catch (error) {
    if (apply) {
      try {
        target.exec('ROLLBACK')
      } catch {
        // rollback failure should not hide the original error
      }
    }
    throw error
  } finally {
    source.close()
    target.close()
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
  if (options.src === '' || options.db === '') {
    console.error('--src and --db are required')
    console.error(usage())
    process.exitCode = 2
    return
  }
  try {
    const report = repair(options)
    console.log(JSON.stringify(report, null, 2))
    if (report.dryRun) {
      console.error('Dry-run only; re-run with --apply to repair the target database.')
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main()
}
