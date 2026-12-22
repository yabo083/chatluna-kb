import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const AUDIT_SCRIPT = fileURLToPath(new URL('../scripts/audit-kb-health.mjs', import.meta.url))
const MAINTAIN_SCRIPT = fileURLToPath(new URL('../scripts/maintain-kb.mjs', import.meta.url))

const SEPARATOR_CHUNK = Array.from({ length: 11 }, () => '---').join('\n')
const REFERENCED_BLOB_NAME = `${'a'.repeat(64)}.md`
const OLD_ORPHAN_NAME = `${'b'.repeat(64)}.md`
const FRESH_ORPHAN_NAME = `${'c'.repeat(64)}.md`
const MISSING_REF_NAME = `${'d'.repeat(64)}.txt`
const IGNORED_FILE_NAME = 'notes.keep'

function createFixture(dir) {
  const dbPath = join(dir, 'chatluna.db')
  const blobsDir = join(dir, 'blobs')
  mkdirSync(blobsDir, { recursive: true })
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      CREATE TABLE kb_documents (
        id TEXT PRIMARY KEY,
        kb_id TEXT NOT NULL,
        title TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        chunk_count INTEGER NOT NULL DEFAULT 0,
        storage_id TEXT NOT NULL DEFAULT '',
        toc_json TEXT NOT NULL DEFAULT '[]',
        meta_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX idx_kb_documents_kb_id ON kb_documents(kb_id);
      CREATE TABLE kb_chunks (
        id TEXT PRIMARY KEY,
        kb_id TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        char_count INTEGER NOT NULL DEFAULT 0,
        content TEXT NOT NULL
      );
      CREATE INDEX idx_kb_chunks_doc_id ON kb_chunks(doc_id);
    `)
    const insertDoc = db.prepare(
      'INSERT INTO kb_documents (id, kb_id, title, kind, status, chunk_count, storage_id) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    insertDoc.run('doc-ok', 'kb1', 'Healthy doc', 'text', 'completed', 1, REFERENCED_BLOB_NAME)
    insertDoc.run('doc-drift', 'kb1', 'Drifting doc', 'text', 'completed', 5, '')
    insertDoc.run('img-1', 'kb1', 'Image doc', 'image', 'completed', 1, MISSING_REF_NAME)

    const insertChunk = db.prepare(
      'INSERT INTO kb_chunks (id, kb_id, doc_id, chunk_index, char_count, content) VALUES (?, ?, ?, ?, ?, ?)'
    )
    const healthy = 'This is a healthy normal chunk with plenty of characters for structure checks.'
    insertChunk.run('c-ok', 'kb1', 'doc-ok', 0, healthy.length, healthy)
    insertChunk.run('c-micro', 'kb1', 'doc-drift', 0, 2, 'ab')
    const normal = 'A normal sized chunk in the drifting document that has more than thirty-two characters.'
    insertChunk.run('c-normal', 'kb1', 'doc-drift', 2, normal.length, normal)
    insertChunk.run('c-sep', 'kb1', 'doc-drift', 3, SEPARATOR_CHUNK.length, SEPARATOR_CHUNK)
  } finally {
    db.close()
  }

  const referencedBlob = join(blobsDir, REFERENCED_BLOB_NAME)
  const oldOrphan = join(blobsDir, OLD_ORPHAN_NAME)
  const freshOrphan = join(blobsDir, FRESH_ORPHAN_NAME)
  const ignoredFile = join(blobsDir, IGNORED_FILE_NAME)
  writeFileSync(referencedBlob, 'REFERENCED')
  writeFileSync(oldOrphan, 'OLD-ORPHAN')
  writeFileSync(freshOrphan, 'FRESH')
  writeFileSync(ignoredFile, 'KEEP')
  const oldTime = new Date(Date.now() - 60 * 60 * 1000)
  utimesSync(referencedBlob, oldTime, oldTime)
  utimesSync(oldOrphan, oldTime, oldTime)
  utimesSync(ignoredFile, oldTime, oldTime)
  return { dbPath, blobsDir, referencedBlob, oldOrphan, freshOrphan, ignoredFile }
}

function createPartialFixture(dir) {
  const dbPath = join(dir, 'partial.db')
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      CREATE TABLE kb_documents (
        id TEXT PRIMARY KEY,
        kb_id TEXT NOT NULL,
        storage_id TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE kb_chunks (
        id TEXT PRIMARY KEY,
        kb_id TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        content TEXT NOT NULL
      );
    `)
    db.prepare('INSERT INTO kb_documents (id, kb_id, storage_id) VALUES (?, ?, ?)').run('p1', 'kb1', '')
    const insertChunk = db.prepare(
      'INSERT INTO kb_chunks (id, kb_id, doc_id, chunk_index, content) VALUES (?, ?, ?, ?, ?)'
    )
    insertChunk.run('p-c1', 'kb1', 'p1', 0, 'ab')
    insertChunk.run('p-c2', 'kb1', 'p1', 1, SEPARATOR_CHUNK)
    const normal = 'A partial-schema chunk whose content length exceeds thirty-two characters.'
    insertChunk.run('p-c3', 'kb1', 'p1', 3, normal)
  } finally {
    db.close()
  }
  return dbPath
}

function createQuarantineFixture(dir) {
  const dbPath = join(dir, 'quarantine.db')
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      CREATE TABLE kb_documents (
        id TEXT PRIMARY KEY,
        kb_id TEXT NOT NULL,
        title TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        error_message TEXT,
        chunk_count INTEGER NOT NULL DEFAULT 0,
        storage_id TEXT NOT NULL DEFAULT '',
        meta_json TEXT NOT NULL DEFAULT '{}',
        updated_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE kb_chunks (
        id TEXT PRIMARY KEY,
        kb_id TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        char_count INTEGER NOT NULL DEFAULT 0,
        content TEXT NOT NULL
      );
    `)
    const insertDoc = db.prepare(
      `INSERT INTO kb_documents
        (id, kb_id, title, kind, status, error_message, chunk_count, storage_id, meta_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    insertDoc.run('empty-pending', 'kb1', 'Pending placeholder', 'text', 'pending_transcribe', null, 0, '', '{"keep":"yes","nested":{"a":1}}', 10)
    insertDoc.run('empty-image', 'kb1', 'Image placeholder', 'image', 'pending_transcribe', null, 0, '', '{}', 11)
    insertDoc.run('empty-audio', 'kb2', 'Audio placeholder', 'audio', 'pending_transcribe', null, 0, '', '{"old":true}', 12)
    insertDoc.run('empty-pdf', 'kb1', 'PDF placeholder', 'pdf', 'completed', null, 0, '', '{"pages":2}', 13)
    insertDoc.run('empty-text-legacy', 'kb1', 'Legacy inline text', 'text', 'completed', null, 1, '', '{"keep":"text"}', 14)
    insertDoc.run('blob-audio-pending', 'kb1', 'Audio with blob', 'audio', 'pending_transcribe', null, 0, REFERENCED_BLOB_NAME, '{"keep":"blob"}', 15)
    insertDoc.run('blob-text-done', 'kb1', 'Completed text', 'text', 'completed', null, 1, MISSING_REF_NAME, '{"x":1}', 16)
    db.prepare(
      'INSERT INTO kb_chunks (id, kb_id, doc_id, chunk_index, char_count, content) VALUES (?, ?, ?, ?, ?, ?)'
    ).run('c-legacy', 'kb1', 'empty-text-legacy', 0, 20, 'Legacy inline text content.')
  } finally {
    db.close()
  }
  return dbPath
}

function readDocRows(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return Object.fromEntries(
      db
        .prepare('SELECT id, status, error_message, meta_json, updated_at FROM kb_documents ORDER BY id')
        .all()
        .map((row) => [
          row.id,
          {
            status: row.status,
            error_message: row.error_message,
            meta_json: row.meta_json,
            updated_at: row.updated_at
          }
        ])
    )
  } finally {
    db.close()
  }
}

function runJson(script, args) {
  return JSON.parse(
    execFileSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    })
  )
}

function readChunkCounts(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return Object.fromEntries(
      db.prepare('SELECT id, chunk_count FROM kb_documents ORDER BY id').all().map((row) => [row.id, row.chunk_count])
    )
  } finally {
    db.close()
  }
}

test('maintenance script audit quarantines empty-blob placeholders only when opted in', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-quarantine-test-'))
  try {
    const dbPath = createQuarantineFixture(dir)
    const before = readDocRows(dbPath)
    const statBefore = statSync(dbPath)

    const audit = runJson(AUDIT_SCRIPT, ['--db', dbPath])
    assert.equal(audit.emptyBlobDocs.skipped, false)
    assert.equal(audit.emptyBlobDocs.count, 4)
    assert.deepEqual(
      audit.emptyBlobDocs.docs.map((doc) => doc.id),
      ['empty-audio', 'empty-image', 'empty-pdf', 'empty-pending']
    )
    assert.deepEqual(audit.emptyBlobDocs.docs[0], {
      id: 'empty-audio',
      kbId: 'kb2',
      title: 'Audio placeholder',
      kind: 'audio',
      status: 'pending_transcribe'
    })
    assert.equal(Object.hasOwn(audit, 'quarantine'), false)
    assert.deepEqual(readDocRows(dbPath), before)
    const statAfterAudit = statSync(dbPath)
    assert.equal(statAfterAudit.size, statBefore.size)
    assert.equal(statAfterAudit.mtimeMs, statBefore.mtimeMs)

    const quarantined = runJson(AUDIT_SCRIPT, ['--db', dbPath, '--quarantine-empty-blobs'])
    assert.equal(quarantined.quarantine.applied, true)
    assert.equal(quarantined.quarantine.matched, 4)
    assert.equal(quarantined.quarantine.updated, 4)
    assert.equal(quarantined.quarantine.skipped, 0)
    assert.equal(quarantined.quarantine.errorMessage, '无原文件占位记录已隔离')
    const afterFirst = readDocRows(dbPath)

    for (const id of ['empty-pending', 'empty-image', 'empty-audio', 'empty-pdf']) {
      const row = afterFirst[id]
      assert.equal(row.status, 'failed')
      assert.equal(row.error_message, '无原文件占位记录已隔离')
      const meta = JSON.parse(row.meta_json)
      assert.equal(meta.quarantined, true)
      assert.equal(typeof meta.quarantinedAt, 'string')
      assert.ok(!Number.isNaN(Date.parse(meta.quarantinedAt)))
      assert.ok(row.updated_at > before[id].updated_at)
    }
    const pendingMeta = JSON.parse(afterFirst['empty-pending'].meta_json)
    assert.equal(pendingMeta.keep, 'yes')
    assert.deepEqual(pendingMeta.nested, { a: 1 })
    assert.equal(JSON.parse(afterFirst['empty-audio'].meta_json).old, true)
    assert.equal(afterFirst['empty-text-legacy'].status, 'completed')
    assert.equal(afterFirst['empty-text-legacy'].meta_json, before['empty-text-legacy'].meta_json)
    assert.equal(afterFirst['empty-text-legacy'].updated_at, before['empty-text-legacy'].updated_at)
    assert.deepEqual(afterFirst['blob-audio-pending'], before['blob-audio-pending'])
    assert.deepEqual(afterFirst['blob-text-done'], before['blob-text-done'])

    const second = runJson(AUDIT_SCRIPT, ['--db', dbPath, '--quarantine-empty-blobs'])
    assert.equal(second.quarantine.applied, true)
    assert.equal(second.quarantine.matched, 4)
    assert.equal(second.quarantine.updated, 0)
    assert.equal(second.quarantine.skipped, 4)
    assert.deepEqual(readDocRows(dbPath), afterFirst)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('maintenance scripts: audit, dry-run, apply fix/clean, vacuum', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-maintenance-test-'))
  try {
    const fixture = createFixture(dir)

    const audit = runJson(AUDIT_SCRIPT, ['--db', fixture.dbPath, '--blobs', fixture.blobsDir])
    assert.ok(audit.database.bytes > 0)
    assert.ok(audit.database.pageSize > 0)
    assert.ok(audit.database.pageCount > 0)
    assert.equal(typeof audit.database.freelistCount, 'number')
    assert.equal(typeof audit.database.freelistRatio, 'number')
    assert.equal(typeof audit.database.journalMode, 'string')
    assert.equal(typeof audit.database.walBytes, 'number')
    assert.equal(typeof audit.database.shmBytes, 'number')

    assert.deepEqual(audit.tables, { kb_documents: 3, kb_chunks: 4 })
    assert.equal(audit.chunkCount.skipped, false)
    assert.equal(audit.chunkCount.recordedSum, 7)
    assert.equal(audit.chunkCount.actualTotal, 4)
    assert.equal(audit.chunkCount.driftDocCount, 1)
    assert.equal(audit.chunkCount.driftDocs.length, 1)
    assert.deepEqual(audit.chunkCount.driftDocs[0], {
      id: 'doc-drift',
      kbId: 'kb1',
      kind: 'text',
      status: 'completed',
      recorded: 5,
      actual: 3
    })
    assert.deepEqual(audit.perKb, [{ kbId: 'kb1', documents: 3, chunks: 4 }])

    assert.equal(audit.chunkHealth.microChunks, 1)
    assert.equal(audit.chunkHealth.separatorOnlyChunks, 1)
    assert.equal(audit.chunkHealth.holeDocCount, 1)
    assert.deepEqual(audit.chunkHealth.holeDocs, [{ docId: 'doc-drift', count: 3, maxIndex: 3 }])

    const indexNames = audit.indexes.map((index) => index.name)
    assert.ok(indexNames.includes('idx_kb_documents_kb_id'))
    assert.ok(indexNames.includes('idx_kb_chunks_doc_id'))
    assert.ok(audit.largeColumns.some((entry) => entry.table === 'kb_chunks' && entry.column === 'content' && entry.bytes > 0))

    assert.equal(audit.blobs.exists, true)
    assert.equal(audit.blobs.totalFiles, 3)
    assert.equal(audit.blobs.totalBytes, 25)
    assert.equal(audit.blobs.referencedStorageIds, 2)
    assert.equal(audit.blobs.referencedFiles, 1)
    assert.equal(audit.blobs.orphanBlobs, 2)
    assert.equal(audit.blobs.orphanBytes, 15)
    assert.equal(audit.blobs.nonBlobFiles, 1)
    assert.equal(audit.blobs.nonBlobBytes, 4)
    assert.equal(audit.blobs.danglingRefs, 1)

    const missingBlobs = runJson(AUDIT_SCRIPT, ['--db', fixture.dbPath, '--blobs', join(dir, 'no-such-blobs')])
    assert.equal(missingBlobs.blobs.exists, false)

    const partialDb = createPartialFixture(dir)
    const partialAudit = runJson(AUDIT_SCRIPT, ['--db', partialDb])
    assert.deepEqual(partialAudit.tables, { kb_documents: 1, kb_chunks: 3 })
    assert.equal(partialAudit.chunkCount.skipped, true)
    assert.equal(partialAudit.chunkCount.reason, 'missingColumns')
    assert.deepEqual(partialAudit.chunkCount.missingColumns, ['kind', 'status', 'chunk_count'])
    assert.equal(partialAudit.chunkCount.actualTotal, 3)
    assert.deepEqual(partialAudit.perKb, [{ kbId: 'kb1', documents: 1, chunks: 3 }])
    assert.equal(partialAudit.chunkHealth.microChunks, 1)
    assert.equal(partialAudit.chunkHealth.separatorOnlyChunks, 1)
    assert.equal(partialAudit.chunkHealth.holeDocCount, 1)
    assert.deepEqual(partialAudit.chunkHealth.holeDocs, [{ docId: 'p1', count: 3, maxIndex: 3 }])
    assert.ok(partialAudit.largeColumns.some((entry) => entry.table === 'kb_chunks' && entry.column === 'content' && entry.bytes > 0))

    const dbStatBefore = statSync(fixture.dbPath)
    const dry = runJson(MAINTAIN_SCRIPT, [
      '--db',
      fixture.dbPath,
      '--blobs',
      fixture.blobsDir,
      '--fix-drift',
      '--clean-blobs'
    ])
    assert.equal(dry.mode, 'dry-run')
    assert.equal(dry.dryRun, true)
    assert.equal(dry.fixDrift.applied, false)
    assert.equal(dry.fixDrift.planned, 2)
    assert.equal(dry.fixDrift.before.mismatchedDocs, 2)
    assert.deepEqual(dry.fixDrift.before.docs.map((doc) => doc.id), ['doc-drift', 'img-1'])
    assert.equal(dry.cleanBlobs.applied, false)
    assert.equal(dry.cleanBlobs.orphanCount, 2)
    assert.equal(dry.cleanBlobs.orphanBytes, 15)
    assert.equal(dry.cleanBlobs.eligibleCount, 1)
    assert.equal(dry.cleanBlobs.eligibleBytes, 10)
    assert.equal(dry.cleanBlobs.freshCount, 1)
    assert.equal(dry.cleanBlobs.removedCount, 0)
    assert.equal(dry.cleanBlobs.ignoredCount, 1)
    assert.deepEqual(readChunkCounts(fixture.dbPath), { 'doc-drift': 5, 'doc-ok': 1, 'img-1': 1 })
    assert.ok(existsSync(fixture.oldOrphan))
    assert.ok(existsSync(fixture.freshOrphan))
    assert.ok(existsSync(fixture.referencedBlob))
    assert.ok(existsSync(fixture.ignoredFile))
    const dbStatAfterDry = statSync(fixture.dbPath)
    assert.equal(dbStatAfterDry.size, dbStatBefore.size)
    assert.equal(dbStatAfterDry.mtimeMs, dbStatBefore.mtimeMs)

    const applied = runJson(MAINTAIN_SCRIPT, [
      '--db',
      fixture.dbPath,
      '--blobs',
      fixture.blobsDir,
      '--apply',
      '--fix-drift',
      '--clean-blobs'
    ])
    assert.equal(applied.mode, 'apply')
    assert.equal(applied.dryRun, false)
    assert.equal(applied.fixDrift.applied, true)
    assert.equal(applied.fixDrift.updated, 2)
    assert.equal(applied.fixDrift.before.mismatchedDocs, 2)
    assert.equal(applied.fixDrift.after.mismatchedDocs, 0)
    assert.deepEqual(readChunkCounts(fixture.dbPath), { 'doc-drift': 3, 'doc-ok': 1, 'img-1': 0 })
    assert.equal(applied.cleanBlobs.applied, true)
    assert.equal(applied.cleanBlobs.eligibleCount, 1)
    assert.equal(applied.cleanBlobs.removedCount, 1)
    assert.equal(applied.cleanBlobs.removedBytes, 10)
    assert.equal(applied.cleanBlobs.freshCount, 1)
    assert.equal(applied.cleanBlobs.ignoredCount, 1)
    assert.equal(existsSync(fixture.oldOrphan), false)
    assert.equal(existsSync(fixture.freshOrphan), true)
    assert.equal(existsSync(fixture.referencedBlob), true)
    assert.equal(existsSync(fixture.ignoredFile), true)
    assert.equal(readFileSync(fixture.ignoredFile, 'utf8'), 'KEEP')
    assert.equal(readFileSync(fixture.referencedBlob, 'utf8'), 'REFERENCED')
    assert.equal(readFileSync(fixture.freshOrphan, 'utf8'), 'FRESH')

    const vacuumed = runJson(MAINTAIN_SCRIPT, ['--db', fixture.dbPath, '--apply', '--checkpoint', '--vacuum'])
    assert.equal(vacuumed.checkpoint.applied, true)
    assert.equal(vacuumed.vacuum.applied, true)
    assert.equal(vacuumed.vacuum.after.freelistCount, 0)
    assert.ok(vacuumed.vacuum.after.bytes <= vacuumed.vacuum.before.bytes)
    assert.deepEqual(readChunkCounts(fixture.dbPath), { 'doc-drift': 3, 'doc-ok': 1, 'img-1': 0 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
