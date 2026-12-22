import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { migrate } from '../scripts/migrate-from-weknora-lite.mjs'
import { repair } from '../scripts/repair-legacy-migration.mjs'

function tinyPNG() {
  return Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
    0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
    0x42, 0x60, 0x82
  ])
}

function buildSource(dbPath, sourceDir) {
  mkdirSync(join(sourceDir, 'images'), { recursive: true })
  writeFileSync(join(sourceDir, 'd1.md'), '# Doc One\n\nHello migrated world\n')
  writeFileSync(join(sourceDir, 'images', 'a.png'), tinyPNG())
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE knowledge_bases (id TEXT PRIMARY KEY, name TEXT, description TEXT, embedding_model_id TEXT);
    CREATE TABLE knowledges (
      id TEXT PRIMARY KEY, knowledge_base_id TEXT, title TEXT, file_name TEXT, file_type TEXT,
      file_path TEXT, content TEXT, metadata TEXT, custom_metadata TEXT, parse_status TEXT,
      error_message TEXT, embedding_model_id TEXT, source TEXT, file_hash TEXT,
      created_at TEXT, updated_at TEXT, processed_at TEXT, deleted_at TEXT, folder_path TEXT
    );
    CREATE TABLE chunks (
      id TEXT PRIMARY KEY, knowledge_id TEXT, knowledge_base_id TEXT, content TEXT,
      chunk_index INTEGER, context_header TEXT, metadata TEXT, deleted_at TEXT, chunk_type TEXT
    );
    CREATE TABLE lite_embeddings (
      id INTEGER PRIMARY KEY, knowledge_base_id TEXT, knowledge_id TEXT, chunk_id TEXT,
      dimension INTEGER, is_enabled INTEGER
    );
    CREATE TABLE vec_embeddings_3 (embedding BLOB);
    CREATE TABLE chunk_images (
      id TEXT PRIMARY KEY, chunk_id TEXT, knowledge_id TEXT, image_index INTEGER, url TEXT,
      original_url TEXT, caption TEXT, ocr_text TEXT, attrs TEXT, is_enabled INTEGER,
      created_at TEXT, updated_at TEXT
    );
    INSERT INTO knowledge_bases VALUES ('kb-alpha', 'Alpha Base', 'alpha description', 'test:embed');
    INSERT INTO knowledges VALUES (
      'd1', 'kb-alpha', 'Doc One', 'd1.md', 'markdown', 'd1.md', '', '{"doc_date":"2026-12-21"}', '{}',
      'completed', NULL, 'test:embed', 'upload', NULL, '2026-12-20T00:00:00Z', '2026-12-20T01:00:00Z', '2026-12-20T01:00:00Z', NULL,
      '设计\\hd2IAS/系统/'
    );
    INSERT INTO chunks VALUES ('c1', 'd1', 'kb-alpha', 'Hello migrated world', 0, 'Intro', '{}', NULL, 'text');
    INSERT INTO lite_embeddings VALUES (7, '', 'd1', 'c1', 3, 1);
    INSERT INTO chunk_images VALUES (
      'ci1', 'c1', 'd1', 0, 'images/a.png', '', 'Caption', 'OCR text', '{}', 1,
      '2026-12-20T00:00:00Z', '2026-12-20T00:00:00Z'
    );
  `)
  const dim = 3
  const embedding = Buffer.alloc(dim * 4)
  new DataView(embedding.buffer, embedding.byteOffset, embedding.byteLength).setFloat32(0, 1, true)
  db.prepare('INSERT INTO vec_embeddings_3 (rowid, embedding) VALUES (?, ?)').run(7, embedding)
  db.close()
}

test('migration: dry-run matches apply, links chunk_images via kb-img tokens and keeps zero embedding API calls', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-migration-test-'))
  try {
    const sourceDir = join(dir, 'source')
    mkdirSync(sourceDir, { recursive: true })
    const src = join(sourceDir, 'weknora.db')
    buildSource(src, sourceDir)
    const outDir = join(dir, 'out')
    const targetDb = join(dir, 'target.db')

    const dry = migrate({ src, out: outDir, db: targetDb, apply: false, kb: '' })
    assert.equal(dry.dryRun, true)
    assert.equal(dry.embeddingApiCalls, 0)
    assert.equal(existsSync(outDir), false)
    assert.equal(dry.knowledgeBases[0].id, 'kb-alpha')
    assert.equal(dry.knowledgeBases[0].embeddingDim, 3)

    const applied = migrate({ src, out: outDir, db: targetDb, apply: true, kb: '' })
    assert.equal(applied.dryRun, false)
    assert.equal(applied.embeddingApiCalls, 0)
    assert.deepEqual(applied.counts, dry.counts)
    assert.equal(applied.counts.chunks, 1)
    assert.equal(applied.counts.vectors, 1)
    assert.equal(applied.counts.images, 1)
    assert.equal(applied.counts.blobs, 2)

    const documents = readFileSync(join(outDir, 'kb_documents.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    const chunks = readFileSync(join(outDir, 'kb_chunks.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    const vectors = readFileSync(join(outDir, 'vectors.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    const bases = JSON.parse(readFileSync(join(outDir, 'kb_bases.json'), 'utf8'))

    const parent = documents.find((doc) => doc.id === 'd1')
    const image = documents.find((doc) => doc.id === 'img-c1-0')
    assert.ok(parent !== undefined)
    assert.ok(image !== undefined)
    assert.equal(image.kind, 'image')
    assert.equal(image.status, 'pending_transcribe')
    assert.equal(image.parent_doc_id, 'd1')
    assert.equal(image.anchor_chunk_index, 0)
    assert.equal(parent.folder_path, '设计/hd2IAS/系统')
    assert.equal(image.folder_path, '设计/hd2IAS/系统')

    assert.equal(chunks.length, 1)
    assert.ok(chunks[0].content.includes('Hello migrated world'))
    assert.ok(chunks[0].content.includes('[[kb-img:img-c1-0]]'))
    assert.equal(chunks[0].char_count, Array.from(chunks[0].content).length)

    assert.equal(vectors.length, 1)
    assert.equal(vectors[0].namespace, 'kb:kb-alpha')
    assert.equal(vectors[0].id, 'kb:kb-alpha:c1')
    assert.equal(vectors[0].payload.docId, 'd1')
    assert.deepEqual(vectors[0].embedding, [1, 0, 0])
    assert.equal(JSON.parse(parent.meta_json).vectorIndexed, true)
    assert.equal(bases[0].id, 'kb-alpha')

    assert.equal(readdirSync(join(outDir, 'blobs')).length, 2)

    const target = new DatabaseSync(targetDb)
    try {
      const row = target.prepare('SELECT content FROM kb_chunks WHERE id = ?').get('c1')
      assert.ok(row !== undefined)
      assert.ok(String(row.content).includes('[[kb-img:img-c1-0]]'))
      const imageRow = target.prepare('SELECT status, folder_path FROM kb_documents WHERE id = ?').get('img-c1-0')
      assert.equal(imageRow.status, 'pending_transcribe')
      assert.equal(imageRow.folder_path, '设计/hd2IAS/系统')
    } finally {
      target.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('migration: skips legacy parent_text/image_caption chunks, preserves folder_path and keeps image anchors', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-migration-legacy-test-'))
  try {
    const sourceDir = join(dir, 'source')
    mkdirSync(sourceDir, { recursive: true })
    const src = join(sourceDir, 'weknora.db')
    buildSource(src, sourceDir)
    const source = new DatabaseSync(src)
    try {
      source.exec(`
        INSERT INTO chunks VALUES (
          'c-parent', 'd1', 'kb-alpha', 'Parent text should not migrate', 0, 'ParentOnly', '{}', NULL, 'parent_text'
        );
        INSERT INTO chunks VALUES (
          'c-cap', 'd1', 'kb-alpha', 'Image caption chunk should not migrate', 0, 'CaptionOnly', '{}', NULL, 'image_caption'
        );
        INSERT INTO chunks VALUES (
          'c-deleted-parent', 'd1', 'kb-alpha', 'Deleted legacy parent', 0, 'DeletedParent', '{}', '2026-12-19T00:00:00Z', 'parent_text'
        );
        INSERT INTO lite_embeddings VALUES (8, '', 'd1', 'c-parent', 3, 1);
        INSERT INTO lite_embeddings VALUES (9, '', 'd1', 'c-cap', 3, 1);
        INSERT INTO chunk_images VALUES (
          'ci2', 'c-cap', 'd1', 0, 'images/a.png', '', 'Caption from caption chunk', '', '{}', 1,
          '2026-12-20T00:00:00Z', '2026-12-20T00:00:00Z'
        );
      `)
      const embedding = Buffer.alloc(3 * 4)
      new DataView(embedding.buffer, embedding.byteOffset, embedding.byteLength).setFloat32(0, 1, true)
      source.prepare('INSERT INTO vec_embeddings_3 (rowid, embedding) VALUES (?, ?)').run(8, embedding)
      source.prepare('INSERT INTO vec_embeddings_3 (rowid, embedding) VALUES (?, ?)').run(9, embedding)
    } finally {
      source.close()
    }
    const outDir = join(dir, 'out')
    const targetDb = join(dir, 'target.db')

    const applied = migrate({ src, out: outDir, db: targetDb, apply: true, kb: '' })
    assert.equal(applied.counts.chunks, 1)
    assert.equal(applied.counts.vectors, 1)
    assert.equal(applied.counts.documents, 3)
    assert.equal(applied.counts.images, 2)

    const documents = readFileSync(join(outDir, 'kb_documents.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    const chunks = readFileSync(join(outDir, 'kb_chunks.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    const vectors = readFileSync(join(outDir, 'vectors.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))

    assert.equal(chunks.length, 1)
    assert.equal(chunks[0].id, 'c1')
    assert.ok(chunks.every((chunk) => chunk.id !== 'c-parent' && chunk.id !== 'c-cap'))
    assert.equal(chunks[0].content, 'Hello migrated world\n[[kb-img:img-c1-0]]')

    const parent = documents.find((doc) => doc.id === 'd1')
    assert.ok(parent !== undefined)
    assert.equal(parent.folder_path, '设计/hd2IAS/系统')
    assert.equal(parent.chunk_count, 1)
    assert.equal(parent.char_count, chunks[0].char_count)
    const toc = JSON.parse(parent.toc_json)
    assert.equal(toc.length, 1)
    assert.equal(toc[0].title, 'Intro')
    assert.equal(toc[0].start_chunk_index, 0)
    assert.equal(toc[0].end_chunk_index, 0)
    assert.equal(JSON.stringify(toc).includes('ParentOnly'), false)
    assert.equal(JSON.stringify(toc).includes('CaptionOnly'), false)

    assert.equal(vectors.length, 1)
    assert.equal(vectors[0].id, 'kb:kb-alpha:c1')

    const textImage = documents.find((doc) => doc.id === 'img-c1-0')
    const captionImage = documents.find((doc) => doc.id === 'img-c-cap-0')
    assert.ok(textImage !== undefined)
    assert.ok(captionImage !== undefined)
    assert.equal(textImage.parent_doc_id, 'd1')
    assert.equal(textImage.anchor_chunk_index, 0)
    assert.equal(captionImage.kind, 'image')
    assert.equal(captionImage.parent_doc_id, 'd1')
    assert.equal(captionImage.anchor_chunk_index, 0)
    assert.equal(captionImage.folder_path, parent.folder_path)
    assert.equal(JSON.parse(captionImage.meta_json).caption, 'Caption from caption chunk')

    const target = new DatabaseSync(targetDb)
    try {
      const chunkRows = target.prepare('SELECT id FROM kb_chunks ORDER BY id').all()
      assert.deepEqual(chunkRows.map((row) => row.id), ['c1'])
      const parentRow = target.prepare('SELECT folder_path, chunk_count, char_count, toc_json FROM kb_documents WHERE id = ?').get('d1')
      assert.equal(parentRow.folder_path, '设计/hd2IAS/系统')
      assert.equal(parentRow.chunk_count, 1)
      assert.equal(parentRow.char_count, chunks[0].char_count)
      assert.deepEqual(JSON.parse(parentRow.toc_json), toc)
      const captionRow = target.prepare('SELECT anchor_chunk_index, folder_path FROM kb_documents WHERE id = ?').get('img-c-cap-0')
      assert.equal(captionRow.anchor_chunk_index, 0)
      assert.equal(captionRow.folder_path, '设计/hd2IAS/系统')
    } finally {
      target.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function buildRepairFixture(dir) {
  const src = join(dir, 'weknora.db')
  const target = join(dir, 'chatluna.db')
  const source = new DatabaseSync(src)
  try {
    source.exec(`
      CREATE TABLE knowledges (id TEXT PRIMARY KEY, folder_path TEXT, deleted_at TEXT);
      CREATE TABLE chunks (
        id TEXT PRIMARY KEY, knowledge_id TEXT, chunk_index INTEGER, chunk_type TEXT, deleted_at TEXT
      );
      INSERT INTO knowledges VALUES ('d1', '设计\\hd2/', NULL);
      INSERT INTO knowledges VALUES ('d2', ' docs//notes ', NULL);
      INSERT INTO knowledges VALUES ('d3', 'a//b', NULL);
      INSERT INTO knowledges VALUES ('d4', '', NULL);
      INSERT INTO knowledges VALUES ('d-gone', 'deleted/folder', '2026-01-01T00:00:00Z');
      INSERT INTO chunks VALUES ('p1', 'd1', 0, 'parent_text', NULL);
      INSERT INTO chunks VALUES ('p2', 'd1', 0, 'image_caption', NULL);
      INSERT INTO chunks VALUES ('p3', 'd2', 1, 'text', NULL);
      INSERT INTO chunks VALUES ('p4', 'd1', 0, 'parent_text', '2026-01-01T00:00:00Z');
    `)
  } finally {
    source.close()
  }
  const db = new DatabaseSync(target)
  try {
    db.exec(`
      CREATE TABLE kb_documents (
        id TEXT PRIMARY KEY, kb_id TEXT, title TEXT, chunk_count INTEGER, char_count INTEGER,
        toc_json TEXT, byte_size INTEGER, updated_at INTEGER, parent_doc_id TEXT
      );
      CREATE TABLE kb_chunks (
        id TEXT PRIMARY KEY, kb_id TEXT, doc_id TEXT, chunk_index INTEGER,
        heading_path TEXT, char_count INTEGER, content TEXT
      );
      INSERT INTO kb_documents VALUES ('d1', 'kb1', 'Doc One', 6, 999, '[]', 1234, 5555, NULL);
      INSERT INTO kb_documents VALUES ('d2', 'kb1', 'Doc Two', 2, 12, '[]', 10, 4444, NULL);
      INSERT INTO kb_documents VALUES ('d3', 'kb1', 'Doc Three', 1, 5, '[]', 10, 3333, NULL);
      INSERT INTO kb_documents VALUES ('img-p1-0', 'kb1', 'Caption image', 0, 0, '[]', 50, 6666, 'd1');
      INSERT INTO kb_chunks VALUES ('c1', 'kb1', 'd1', 0, 'Intro', 5, 'hello');
      INSERT INTO kb_chunks VALUES ('c2', 'kb1', 'd1', 1, 'Intro', 4, 'more');
      INSERT INTO kb_chunks VALUES ('c3', 'kb1', 'd1', 2, 'Intro > Details', 6, 'detail');
      INSERT INTO kb_chunks VALUES ('c4', 'kb1', 'd1', 3, '', 2, 'tail');
      INSERT INTO kb_chunks VALUES ('p1', 'kb1', 'd1', 0, 'Parent', 100, 'dup parent');
      INSERT INTO kb_chunks VALUES ('p2', 'kb1', 'd1', 0, 'Caption', 100, 'dup caption');
      INSERT INTO kb_chunks VALUES ('c5', 'kb1', 'd2', 0, 'Only', 5, 'only');
      INSERT INTO kb_chunks VALUES ('p3', 'kb1', 'd2', 1, 'Reader', 7, 'kept reader');
    `)
  } finally {
    db.close()
  }
  return { src, target }
}

test('repair script: dry-run reports counts, apply backfills folders and removes legacy duplicate chunks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-repair-test-'))
  try {
    const { src, target } = buildRepairFixture(dir)

    const dry = repair({ src, db: target, apply: false })
    assert.equal(dry.dryRun, true)
    assert.equal(dry.schema.folderPathColumnExists, false)
    assert.equal(dry.schema.addedFolderPathColumn, false)
    assert.equal(dry.folderPath.updated, 3)
    assert.equal(dry.folderPath.childUpdated, 1)
    assert.equal(dry.legacyChunks.rows, 2)
    assert.equal(dry.legacyChunks.matched, 2)
    assert.deepEqual(dry.legacyChunks.deleted, { parent_text: 1, image_caption: 1 })
    assert.equal(dry.documents.recomputed, 1)
    assert.equal(dry.duplicates.before, 1)
    assert.equal(dry.duplicates.after, 0)

    const untouched = new DatabaseSync(target, { readOnly: true })
    try {
      const columns = untouched.prepare('PRAGMA table_info(kb_documents)').all().map((row) => String(row.name))
      assert.equal(columns.includes('folder_path'), false)
      assert.equal(untouched.prepare('SELECT COUNT(*) AS c FROM kb_chunks').get().c, 8)
    } finally {
      untouched.close()
    }

    const applied = repair({ src, db: target, apply: true })
    assert.equal(applied.dryRun, false)
    assert.equal(applied.schema.folderPathColumnExists, false)
    assert.equal(applied.schema.addedFolderPathColumn, true)
    assert.equal(applied.folderPath.updated, 3)
    assert.equal(applied.folderPath.childUpdated, 1)
    assert.equal(applied.folderPath.unchanged, 0)
    assert.equal(applied.legacyChunks.matched, 2)
    assert.deepEqual(applied.legacyChunks.deleted, { parent_text: 1, image_caption: 1 })
    assert.equal(applied.documents.recomputed, 1)
    assert.equal(applied.duplicates.before, 1)
    assert.equal(applied.duplicates.after, 0)

    const verify = new DatabaseSync(target, { readOnly: true })
    try {
      const docs = verify.prepare('SELECT id, folder_path, chunk_count, char_count, toc_json, byte_size, updated_at FROM kb_documents ORDER BY id').all()
      assert.deepEqual(docs.map((row) => ({ id: row.id, folderPath: row.folder_path })), [
        { id: 'd1', folderPath: '设计/hd2' },
        { id: 'd2', folderPath: 'docs/notes' },
        { id: 'd3', folderPath: 'a/b' },
        { id: 'img-p1-0', folderPath: '设计/hd2' }
      ])
      const child = docs.find((row) => row.id === 'img-p1-0')
      assert.equal(child.byte_size, 50)
      assert.equal(child.updated_at, 6666)
      const d1 = docs.find((row) => row.id === 'd1')
      assert.equal(d1.chunk_count, 4)
      assert.equal(d1.char_count, 5 + 4 + 6 + 2)
      assert.deepEqual(JSON.parse(d1.toc_json), [
        { title: 'Intro', level: 1, heading_path: 'Intro', start_chunk_index: 0, end_chunk_index: 1, char_count: 9 },
        { title: 'Details', level: 2, heading_path: 'Intro > Details', start_chunk_index: 2, end_chunk_index: 2, char_count: 6 }
      ])
      assert.equal(d1.byte_size, 1234)
      assert.equal(d1.updated_at, 5555)
      const d2 = docs.find((row) => row.id === 'd2')
      assert.equal(d2.chunk_count, 2)
      assert.equal(d2.char_count, 12)
      assert.equal(d2.updated_at, 4444)

      const chunkIds = verify.prepare('SELECT id FROM kb_chunks ORDER BY id').all().map((row) => row.id)
      assert.deepEqual(chunkIds, ['c1', 'c2', 'c3', 'c4', 'c5', 'p3'])
    } finally {
      verify.close()
    }

    const idempotent = repair({ src, db: target, apply: true })
    assert.equal(idempotent.schema.folderPathColumnExists, true)
    assert.equal(idempotent.schema.addedFolderPathColumn, false)
    assert.equal(idempotent.folderPath.updated, 0)
    assert.equal(idempotent.folderPath.childUpdated, 0)
    assert.equal(idempotent.legacyChunks.matched, 0)
    assert.deepEqual(idempotent.legacyChunks.deleted, { parent_text: 0, image_caption: 0 })
    assert.equal(idempotent.documents.recomputed, 0)
    assert.equal(idempotent.duplicates.before, 0)
    assert.equal(idempotent.duplicates.after, 0)

    // A non-normalized current folder differs from the normalized legacy value and gets repaired.
    const mutate = new DatabaseSync(target)
    try {
      mutate.prepare('UPDATE kb_documents SET folder_path = ? WHERE id = ?').run('设计/old', 'd1')
    } finally {
      mutate.close()
    }
    const fixed = repair({ src, db: target, apply: true })
    assert.equal(fixed.folderPath.updated, 1)
    assert.equal(fixed.folderPath.childUpdated, 0)
    assert.equal(fixed.documents.recomputed, 0)
    const reloaded = new DatabaseSync(target, { readOnly: true })
    try {
      assert.equal(reloaded.prepare('SELECT folder_path FROM kb_documents WHERE id = ?').get('d1').folder_path, '设计/hd2')
      assert.equal(reloaded.prepare('SELECT folder_path FROM kb_documents WHERE id = ?').get('img-p1-0').folder_path, '设计/hd2')
    } finally {
      reloaded.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('migration: blob-less text doc gets byte_size from its reconstructed chunks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-migration-byte-test-'))
  try {
    const sourceDir = join(dir, 'source')
    mkdirSync(sourceDir, { recursive: true })
    const src = join(sourceDir, 'weknora.db')
    buildSource(src, sourceDir)
    rmSync(join(sourceDir, 'd1.md'))
    const outDir = join(dir, 'out')
    const targetDb = join(dir, 'target.db')

    migrate({ src, out: outDir, db: targetDb, apply: true, kb: '' })
    const documents = readFileSync(join(outDir, 'kb_documents.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    const chunks = readFileSync(join(outDir, 'kb_chunks.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    const parent = documents.find((doc) => doc.id === 'd1')
    assert.ok(parent !== undefined)
    assert.equal(parent.kind, 'text')
    assert.equal(parent.storage_id, '')
    const expected = Buffer.byteLength(chunks.map((chunk) => chunk.content).join('\n\n'), 'utf8')
    assert.ok(expected > 0)
    assert.equal(parent.byte_size, expected)

    const target = new DatabaseSync(targetDb)
    try {
      const row = target.prepare('SELECT byte_size, storage_id FROM kb_documents WHERE id = ?').get('d1')
      assert.equal(row.byte_size, expected)
      assert.equal(row.storage_id, '')
    } finally {
      target.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
