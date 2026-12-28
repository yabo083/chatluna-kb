#!/usr/bin/env node
/**
 * Remove separator-only chunks (markdown thematic breaks such as `---`, `***`,
 * `___`) from chatluna-kb-v3 SQLite data and recompute affected documents'
 * chunk_count and toc_json. The document-level char_count, updated_at,
 * byte_size and stored chunk_index values of remaining chunks are preserved.
 *
 * Dry-run is the default and writes nothing. Stop the chatluna service before
 * running with `--apply`, and back up the target `chatluna.db` first.
 *
 * Usage:
 *   node scripts/cleanup-separator-chunks.mjs --db <chatluna.db> [--apply]
 */

import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { isSeparatorOnlyText } from '../src/infra/chunker.ts'

function parseArgs(argv) {
  const options = { db: '', apply: false, help: false }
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
    if (key !== '--db') throw new Error(`unknown argument: ${arg}`)
    const value = inlineValue ?? argv[index + 1]
    if (inlineValue === undefined) index += 1
    if (typeof value !== 'string' || value === '') throw new Error('--db requires a value')
    options.db = value
  }
  return options
}

function usage() {
  return [
    'Usage: node scripts/cleanup-separator-chunks.mjs --db <chatluna.db> [--apply]',
    '',
    'Dry-run is the default and writes nothing. --apply deletes separator-only',
    'kb_chunks rows and recomputes chunk_count/toc_json for affected',
    'kb_documents rows in one transaction, preserving char_count, updated_at and byte_size.',
    'Stop the chatluna service and back up chatluna.db before using --apply.'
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

function parseTocLength(raw) {
  try {
    const parsed = JSON.parse(typeof raw === 'string' ? raw : '[]')
    return Array.isArray(parsed) ? parsed.length : 0
  } catch {
    return 0
  }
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

function countRemainingSeparators(db) {
  let count = 0
  for (const row of db.prepare('SELECT content FROM kb_chunks').all()) {
    if (isSeparatorOnlyText(typeof row.content === 'string' ? row.content : '')) count += 1
  }
  return count
}

export function cleanup(options) {
  const dbRaw = typeof options.db === 'string' ? options.db.trim() : ''
  if (dbRaw === '') throw new Error('--db is required')
  const dbPath = resolve(dbRaw)
  if (!existsSync(dbPath)) throw new Error(`database not found: ${dbPath}`)
  const apply = options.apply === true
  const target = new DatabaseSync(dbPath, apply ? {} : { readOnly: true })
  try {
    for (const required of ['kb_documents', 'kb_chunks']) {
      if (!tableExists(target, required)) throw new Error(`database is missing table: ${required}`)
    }

    const separatorRows = []
    for (const row of target.prepare('SELECT id, doc_id, content FROM kb_chunks').all()) {
      if (!isSeparatorOnlyText(typeof row.content === 'string' ? row.content : '')) continue
      separatorRows.push({ id: String(row.id), docId: String(row.doc_id ?? '') })
    }
    const targetIds = new Set(separatorRows.map((row) => row.id))
    const affectedDocIds = [...new Set(separatorRows.map((row) => row.docId))]
      .filter((docId) => docId !== '')
      .sort()

    const loadDoc = target.prepare(
      'SELECT id, title, chunk_count, char_count, toc_json FROM kb_documents WHERE id = ?'
    )
    const loadDocChunks = target.prepare(
      'SELECT id, chunk_index, heading_path, char_count FROM kb_chunks WHERE doc_id = ? ORDER BY chunk_index, id'
    )

    const plans = affectedDocIds.map((docId) => {
      const docRow = loadDoc.get(docId)
      const remaining = []
      for (const row of loadDocChunks.all(docId)) {
        if (targetIds.has(String(row.id))) continue
        remaining.push({
          chunk_index: finiteNumber(row.chunk_index),
          heading_path: typeof row.heading_path === 'string' ? row.heading_path : '',
          char_count: finiteNumber(row.char_count)
        })
      }
      const chunkCount = remaining.length
      const preservedChars = docRow === undefined ? 0 : finiteNumber(docRow.char_count)
      const toc = buildToc(remaining)
      return {
        id: docId,
        title: docRow === undefined ? '' : String(docRow.title ?? ''),
        found: docRow !== undefined,
        chunksBefore: docRow === undefined ? 0 : finiteNumber(docRow.chunk_count),
        chunksAfter: chunkCount,
        charsBefore: preservedChars,
        charsAfter: preservedChars,
        tocEntriesBefore: docRow === undefined ? 0 : parseTocLength(docRow.toc_json),
        tocEntriesAfter: toc.length,
        tocJson: JSON.stringify(toc)
      }
    })

    let deleted = 0
    let remainingSeparatorChunks
    if (apply) target.exec('BEGIN')
    try {
      if (apply) {
        const remove = target.prepare('DELETE FROM kb_chunks WHERE id = ?')
        for (const row of separatorRows) deleted += Number(remove.run(row.id).changes)
        const updateDoc = target.prepare(
          'UPDATE kb_documents SET chunk_count = ?, toc_json = ? WHERE id = ?'
        )
        for (const plan of plans) {
          if (!plan.found) continue
          updateDoc.run(plan.chunksAfter, plan.tocJson, plan.id)
        }
        target.exec('COMMIT')
        remainingSeparatorChunks = countRemainingSeparators(target)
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
    }

    return {
      mode: apply ? 'apply' : 'dry-run',
      dryRun: !apply,
      database: dbPath,
      separatorChunks: {
        total: separatorRows.length,
        wouldDelete: apply ? 0 : separatorRows.length,
        deleted
      },
      affectedDocuments: plans.map((plan) => ({
        id: plan.id,
        title: plan.title,
        ...(plan.found ? {} : { missingDocument: true }),
        chunksBefore: plan.chunksBefore,
        chunksAfter: plan.chunksAfter,
        charsBefore: plan.charsBefore,
        charsAfter: plan.charsAfter,
        tocEntriesBefore: plan.tocEntriesBefore,
        tocEntriesAfter: plan.tocEntriesAfter
      })),
      ...(apply ? { remainingSeparatorChunks } : {})
    }
  } finally {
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
  if (options.db === '') {
    console.error('--db is required')
    console.error(usage())
    process.exitCode = 2
    return
  }
  try {
    const report = cleanup(options)
    console.log(JSON.stringify(report, null, 2))
    if (report.dryRun) {
      console.error('Dry-run only; re-run with --apply to delete separator-only chunks.')
      return
    }
    if (report.remainingSeparatorChunks !== 0) {
      console.error(`separator-only chunks remain after apply: ${report.remainingSeparatorChunks}`)
      process.exitCode = 1
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main()
}
