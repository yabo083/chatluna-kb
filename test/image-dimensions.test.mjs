import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as dimensionModule from '../src/media/parsers/image-dimensions.ts'
import { KbService } from '../src/service.ts'
import { KbStore } from '../src/runtime/store.ts'
import { InvalidArgumentError } from '../src/infra/policy/acl.ts'
import { SecurityError } from '../src/infra/security.ts'

const imageDimensionsOf = dimensionModule.imageDimensionsOf ?? dimensionModule.default?.imageDimensionsOf

function pngBytes(width, height) {
  const bytes = new Uint8Array(33)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  bytes.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8)
  const view = new DataView(bytes.buffer)
  view.setUint32(16, width, false)
  view.setUint32(20, height, false)
  bytes.set([0x08, 0x06, 0x00, 0x00, 0x00], 24)
  return bytes
}

function jpegBytes(width, height) {
  const bytes = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]
  for (let index = 0; index < 14; index += 1) bytes.push(0x4a)
  bytes.push(
    0xff,
    0xc0,
    0x00,
    0x0b,
    0x08,
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x01,
    0x01,
    0x11,
    0x00,
    0xff,
    0xd9
  )
  return Uint8Array.from(bytes)
}

function gifBytes(width, height) {
  return Uint8Array.from([
    0x47,
    0x49,
    0x46,
    0x38,
    0x39,
    0x61,
    width & 0xff,
    (width >> 8) & 0xff,
    height & 0xff,
    (height >> 8) & 0xff,
    0x00,
    0x00,
    0x00
  ])
}

function webpContainer(fourcc, data) {
  const bytes = new Uint8Array(20 + data.length)
  const view = new DataView(bytes.buffer)
  bytes.set([0x52, 0x49, 0x46, 0x46], 0)
  view.setUint32(4, 4 + 8 + data.length, true)
  bytes.set([0x57, 0x45, 0x42, 0x50], 8)
  for (let index = 0; index < 4; index += 1) bytes[12 + index] = fourcc.charCodeAt(index)
  view.setUint32(16, data.length, true)
  bytes.set(data, 20)
  return bytes
}

function webpVP8Bytes(width, height) {
  const data = new Uint8Array(10)
  data.set([0x10, 0x00, 0x00, 0x9d, 0x01, 0x2a], 0)
  data[6] = width & 0xff
  data[7] = (width >> 8) & 0xff
  data[8] = height & 0xff
  data[9] = (height >> 8) & 0xff
  return webpContainer('VP8 ', data)
}

function webpVP8LBytes(width, height) {
  const data = new Uint8Array(5)
  data[0] = 0x2f
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14)
  new DataView(data.buffer).setUint32(1, bits, true)
  return webpContainer('VP8L', data)
}

function webpVP8XBytes(width, height) {
  const data = new Uint8Array(10)
  const w = width - 1
  const h = height - 1
  data[4] = w & 0xff
  data[5] = (w >> 8) & 0xff
  data[6] = (w >> 16) & 0xff
  data[7] = h & 0xff
  data[8] = (h >> 8) & 0xff
  data[9] = (h >> 16) & 0xff
  return webpContainer('VP8X', data)
}

function bmpBytes(width, height, { topDown = false } = {}) {
  const bytes = new Uint8Array(54)
  bytes.set([0x42, 0x4d], 0)
  const view = new DataView(bytes.buffer)
  view.setUint32(14, 40, true)
  view.setInt32(18, width, true)
  view.setInt32(22, topDown ? -height : height, true)
  return bytes
}

function bmpCoreBytes(width, height) {
  const bytes = new Uint8Array(26)
  bytes.set([0x42, 0x4d], 0)
  const view = new DataView(bytes.buffer)
  view.setUint32(14, 12, true)
  view.setUint16(18, width, true)
  view.setUint16(20, height, true)
  return bytes
}

class MemoryDb {
  tables = new Map()

  table(name) {
    let map = this.tables.get(name)
    if (map === undefined) {
      map = new Map()
      this.tables.set(name, map)
    }
    return map
  }

  async get(name, query = {}) {
    return [...this.table(name).values()]
      .filter((row) => matchesQuery(query, row))
      .map((row) => ({ ...row }))
  }

  async upsert(name, rows) {
    for (const row of rows) this.table(name).set(row.id ?? row.key, { ...row })
  }

  async remove(name, query) {
    const table = this.table(name)
    for (const [key, row] of [...table.entries()]) {
      if (matchesQuery(query, row)) table.delete(key)
    }
  }
}

function matchesQuery(query, row) {
  for (const [key, expected] of Object.entries(query ?? {})) {
    if (Array.isArray(expected)) {
      if (!expected.includes(row[key])) return false
    } else if (row[key] !== expected) {
      return false
    }
  }
  return true
}

class FakeVectorStore {
  name = 'test-vector'
  namespaces = new Map()

  async upsert(ns, items) {
    let map = this.namespaces.get(ns)
    if (map === undefined) {
      map = new Map()
      this.namespaces.set(ns, map)
    }
    for (const item of items) {
      map.set(item.id, { embedding: [...item.embedding], payload: item.payload })
    }
  }

  async search(ns, embedding, options = {}) {
    const map = this.namespaces.get(ns) ?? new Map()
    const results = []
    for (const [id, item] of map) {
      let dot = 0
      let na = 0
      let nb = 0
      for (let index = 0; index < Math.max(embedding.length, item.embedding.length); index += 1) {
        const a = embedding[index] ?? 0
        const b = item.embedding[index] ?? 0
        dot += a * b
        na += a * a
        nb += b * b
      }
      const score = na === 0 || nb === 0 ? 1 : 1 - dot / Math.sqrt(na * nb)
      results.push({ id, score, payload: item.payload })
    }
    results.sort((left, right) => left.score - right.score || left.id.localeCompare(right.id))
    const filtered = options.filter === undefined ? results : results.filter((hit) => options.filter(hit.payload))
    return filtered.slice(0, options.topK ?? 10)
  }

  async remove(ns, ids) {
    const map = this.namespaces.get(ns)
    if (map === undefined) return
    for (const id of ids) map.delete(id)
  }

  async clear(ns) {
    this.namespaces.delete(ns)
  }

  async dispose() {}
}

function setup(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-v3-image-dims-'))
  const db = new MemoryDb()
  let idSeq = 0
  let clock = 1_000_000
  const store = new KbStore({
    db,
    blobsDir: join(dir, 'blobs'),
    now: () => ++clock,
    newId: () => `id-${++idSeq}`
  })
  const vector = new FakeVectorStore()
  const service = new KbService({
    store,
    vector,
    kbs: [{ id: 'kb1', name: 'KB1', description: 'test kb' }],
    defaultKbId: 'kb1',
    embeddingModel: 'test:embed',
    embeddingDim: 3,
    settings: { visionAutoOnUpload: false, audioListenEnabled: false, vectorAutoEnabled: false },
    ...(options.safeFetchOptions === undefined ? {} : { safeFetchOptions: options.safeFetchOptions })
  })
  return {
    dir,
    db,
    store,
    vector,
    service,
    cleanup() {
      service.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

function fakeTransportResponse(statusCode, headers = {}, chunks = []) {
  const headerMap = new Map(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)])
  )
  return {
    statusCode,
    header: (name) => headerMap.get(String(name).toLowerCase()) ?? null,
    body: (async function* () {
      for (const chunk of chunks) {
        yield chunk instanceof Uint8Array ? chunk : new TextEncoder().encode(String(chunk))
      }
    })(),
    cancel() {}
  }
}

function assertPositiveDimensions(asset) {
  assert.ok(Number.isInteger(asset.width) && asset.width > 0, `width should be a positive int, got ${asset.width}`)
  assert.ok(Number.isInteger(asset.height) && asset.height > 0, `height should be a positive int, got ${asset.height}`)
}

test('imageDimensionsOf parses PNG, JPEG, GIF, WebP (VP8/VP8L/VP8X) and BMP', () => {
  assert.deepEqual(imageDimensionsOf(pngBytes(320, 200)), { width: 320, height: 200 })
  assert.deepEqual(imageDimensionsOf(jpegBytes(640, 480)), { width: 640, height: 480 })
  assert.deepEqual(imageDimensionsOf(gifBytes(120, 90)), { width: 120, height: 90 })
  assert.deepEqual(imageDimensionsOf(webpVP8Bytes(300, 250)), { width: 300, height: 250 })
  assert.deepEqual(imageDimensionsOf(webpVP8LBytes(64, 48)), { width: 64, height: 48 })
  assert.deepEqual(imageDimensionsOf(webpVP8XBytes(1024, 768)), { width: 1024, height: 768 })
  assert.deepEqual(imageDimensionsOf(bmpBytes(33, 44)), { width: 33, height: 44 })
  assert.deepEqual(imageDimensionsOf(bmpBytes(33, 44, { topDown: true })), { width: 33, height: 44 })
  assert.deepEqual(imageDimensionsOf(bmpCoreBytes(15, 25)), { width: 15, height: 25 })
})

test('imageDimensionsOf returns undefined for malformed or truncated inputs and never throws', () => {
  const invalid = [
    new Uint8Array(0),
    new Uint8Array([0x89, 0x50]),
    pngBytes(0, 10),
    pngBytes(10, 0),
    pngBytes(10, 10).subarray(0, 23),
    jpegBytes(10, 10).subarray(0, 6),
    jpegBytes(10, 10).subarray(0, 25),
    Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]),
    Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x02]),
    gifBytes(10, 10).subarray(0, 9),
    gifBytes(0, 10),
    webpVP8Bytes(10, 10).subarray(0, 29),
    Uint8Array.from([...webpContainer('VP8 ', new Uint8Array(10))].map((value, index, list) =>
      index === 23 ? 0x00 : list[index]
    )),
    new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]),
    Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x41, 0x42, 0x43, 0x44, 0, 0, 0, 0]),
    bmpBytes(10, 10).subarray(0, 20),
    Uint8Array.from([0x42, 0x4d, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x07, 0x00, 0x00, 0x00]),
    bmpBytes(0, 10)
  ]
  for (const bytes of invalid) {
    assert.equal(imageDimensionsOf(bytes), undefined)
  }
  assert.equal(imageDimensionsOf(null), undefined)
  assert.equal(imageDimensionsOf('not-bytes'), undefined)

  const fixtures = [
    pngBytes(10, 10),
    jpegBytes(10, 10),
    gifBytes(10, 10),
    webpVP8Bytes(10, 10),
    webpVP8LBytes(10, 10),
    webpVP8XBytes(10, 10),
    bmpBytes(10, 10)
  ]
  for (const fixture of fixtures) {
    for (let length = 0; length <= fixture.length; length += 1) {
      assert.doesNotThrow(() => imageDimensionsOf(fixture.subarray(0, length)))
    }
  }
})

test('ingestImage records dimensions for base64, filePath, bytes and url inputs', async () => {
  let fetchCalls = 0
  const env = setup({
    safeFetchOptions: {
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      requestImpl: async () => {
        fetchCalls += 1
        return fakeTransportResponse(200, { 'content-type': 'image/jpeg' }, [jpegBytes(200, 120)])
      }
    }
  })
  try {
    const fromBase64 = await env.service.ingestImage({
      kbId: 'kb1',
      title: 'Base64 Image',
      base64: Buffer.from(pngBytes(320, 200)).toString('base64')
    })
    const base64Row = await env.store.getDocument(fromBase64.doc.id)
    assert.equal(base64Row.width, 320)
    assert.equal(base64Row.height, 200)

    writeFileSync(join(env.dir, 'from-file.png'), pngBytes(640, 480))
    const fromFile = await env.service.ingestImage({
      kbId: 'kb1',
      title: 'File Image',
      filePath: 'from-file.png',
      root: env.dir,
      fileName: 'from-file.png'
    })
    const fileRow = await env.store.getDocument(fromFile.doc.id)
    assert.equal(fileRow.width, 640)
    assert.equal(fileRow.height, 480)

    const fromBytes = await env.service.ingestImage({
      kbId: 'kb1',
      title: 'Bytes Image',
      fileName: 'from-bytes.gif',
      bytes: gifBytes(120, 90)
    })
    const bytesRow = await env.store.getDocument(fromBytes.doc.id)
    assert.equal(bytesRow.width, 120)
    assert.equal(bytesRow.height, 90)

    const fromUrl = await env.service.ingestImage({
      kbId: 'kb1',
      title: 'Url Image',
      url: 'https://images.test/pic.jpg'
    })
    assert.equal(fetchCalls, 1)
    const urlRow = await env.store.getDocument(fromUrl.doc.id)
    assert.equal(urlRow.width, 200)
    assert.equal(urlRow.height, 120)

    const assets = await env.service.listAssets('kb1')
    for (const id of [fromBase64.doc.id, fromFile.doc.id, fromBytes.doc.id, fromUrl.doc.id]) {
      const asset = assets.find((entry) => entry.id === id)
      assert.ok(asset !== undefined)
      assert.ok(asset.width > 0 && Number.isInteger(asset.width))
      assert.ok(asset.height > 0 && Number.isInteger(asset.height))
    }
  } finally {
    env.cleanup()
  }
})

test('ingestText records dimensions for provided images and inline data URI images', async () => {
  const env = setup()
  try {
    const inlinePng = pngBytes(32, 16)
    const inlineUrl = `data:image/png;base64,${Buffer.from(inlinePng).toString('base64')}`
    const result = await env.service.ingestText({
      id: 'text-with-images',
      kbId: 'kb1',
      title: 'Mixed Images',
      content: `Body [[kb-img:1]] [[kb-img:2]] [[kb-img:9]] ![inline](${inlineUrl})`,
      images: [
        { base64: Buffer.from(pngBytes(400, 300)).toString('base64'), caption: 'first' },
        { base64: Buffer.from(pngBytes(50, 25)).toString('base64'), caption: 'second' }
      ]
    })
    const doc = await env.store.getDocument(result.doc.id)
    assert.equal(doc.width, null)
    assert.equal(doc.height, null)
    const bytes = await env.store.readBlob(doc.storage_id)
    assert.ok(bytes !== undefined)
    const text = new TextDecoder().decode(bytes)
    assert.ok(!text.includes('[[kb-img:1]]'), 'in-range placeholder should be replaced')
    assert.ok(!text.includes('[[kb-img:2]]'), 'in-range placeholder should be replaced')
    assert.ok(text.includes('[[kb-img:9]]'), 'out-of-range placeholder stays untouched')

    const children = await env.store.listChildAssets(doc.id)
    assert.equal(children.length, 3)
    const detail = await env.service.getDocDetail(doc.id)
    assert.ok(detail !== undefined)
    assert.equal(detail.assets.length, 3)
    const byId = new Map(detail.assets.map((asset) => [asset.id, asset]))
    const listAssets = await env.service.listAssets('kb1', doc.id)
    assert.equal(listAssets.length, 3)
    assert.deepEqual(
      detail.assets
        .map((asset) => asset.caption)
        .filter((caption) => caption !== '')
        .sort(),
      ['first', 'second']
    )
    for (const child of children) {
      const asset = byId.get(child.id)
      assert.ok(asset !== undefined)
      assertPositiveDimensions(asset)
      assert.equal(child.width, asset.width)
      assert.equal(child.height, asset.height)
      const listed = listAssets.find((entry) => entry.id === child.id)
      assert.ok(listed !== undefined)
      assertPositiveDimensions(listed)
    }
    const sizes = new Set(children.map((child) => `${child.width}x${child.height}`))
    assert.ok(sizes.has('400x300'))
    assert.ok(sizes.has('50x25'))
    assert.ok(sizes.has('32x16'))
  } finally {
    env.cleanup()
  }
})

test('ingestFile image rows and duplicate updates record dimensions', async () => {
  const env = setup()
  try {
    const bytes = pngBytes(300, 180)
    const first = await env.service.ingestFile({
      kbId: 'kb1',
      fileName: 'pic.png',
      bytes,
      title: 'File Image'
    })
    assert.equal(first.duplicate, false)
    let row = await env.store.getDocument(first.doc.id)
    assert.equal(row.width, 300)
    assert.equal(row.height, 180)

    // Clear stored dimensions so the duplicate-update rowPatch path is exercised directly.
    await env.store.updateDocument(first.doc.id, { width: null, height: null })
    const updated = await env.service.ingestFile({
      kbId: 'kb1',
      fileName: 'pic.png',
      bytes,
      title: 'File Image Updated',
      onDuplicate: 'update'
    })
    assert.equal(updated.duplicate, true)
    assert.equal(updated.updated, true)
    row = await env.store.getDocument(first.doc.id)
    assert.equal(row.width, 300)
    assert.equal(row.height, 180)
  } finally {
    env.cleanup()
  }
})

test('updateDoc with images composes placeholders, keeps referenced children and removes orphaned ones', async () => {
  const env = setup()
  try {
    await env.service.ingestText({
      id: 'edit-doc',
      kbId: 'kb1',
      title: 'Edit Doc',
      content: 'Original [[kb-img:keep]] [[kb-img:drop]]',
      images: [
        { assetId: 'keep', base64: Buffer.from(pngBytes(100, 80)).toString('base64'), caption: 'keep' },
        { assetId: 'drop', base64: Buffer.from(pngBytes(90, 70)).toString('base64'), caption: 'drop' }
      ]
    })
    const updated = await env.service.updateDoc({
      docId: 'edit-doc',
      title: 'Edited',
      content: 'Updated [[kb-img:keep]] [[kb-img:1]]',
      images: [{ base64: Buffer.from(pngBytes(200, 150)).toString('base64'), caption: 'new one' }]
    })
    assert.ok(updated !== undefined)
    assert.equal(updated.title, 'Edited')
    assert.equal(await env.store.getDocument('drop'), undefined)
    assert.ok(await env.store.getDocument('keep') !== undefined)
    const children = await env.store.listChildAssets('edit-doc')
    assert.equal(children.length, 2)
    const added = children.find((child) => child.id !== 'keep')
    assert.ok(added !== undefined)
    assert.equal(added.width, 200)
    assert.equal(added.height, 150)
    const editable = await env.service.getEditableDocument('edit-doc')
    assert.ok(editable.content.includes('[[kb-img:keep]]'))
    assert.ok(editable.content.includes(`[[kb-img:${added.id}]]`))
    const meta = JSON.parse(updated.meta_json)
    assert.deepEqual(new Set(meta.assets), new Set(['keep', added.id]))
    const assets = await env.service.listAssets('kb1', 'edit-doc')
    assert.equal(assets.length, 2)
    for (const asset of assets) assertPositiveDimensions(asset)

    // Existing assetId reuse and images-only update: existing content is kept and composed.
    const imagesOnly = await env.service.updateDoc({
      docId: 'edit-doc',
      images: [
        { assetId: 'keep', caption: 'keep updated' },
        { base64: Buffer.from(pngBytes(44, 33)).toString('base64'), caption: 'appended' }
      ]
    })
    assert.ok(imagesOnly !== undefined)
    const imagesOnlyChildren = await env.store.listChildAssets('edit-doc')
    assert.equal(imagesOnlyChildren.length, 3)
    const imagesOnlyEditable = await env.service.getEditableDocument('edit-doc')
    assert.ok(imagesOnlyEditable.content.includes('Updated'))
    assert.ok(imagesOnlyEditable.content.includes('[[kb-img:keep]]'))
    const appended = imagesOnlyChildren.find((child) => child.id !== 'keep' && child.id !== added.id)
    assert.ok(appended !== undefined)
    assert.equal(appended.width, 44)
    assert.equal(appended.height, 33)
    assert.ok(imagesOnlyEditable.content.includes(`[[kb-img:${appended.id}]]`))
    const keptRow = await env.store.getDocument('keep')
    assert.equal(keptRow.width, 100)
    assert.equal(keptRow.height, 80)
  } finally {
    env.cleanup()
  }
})

test('appendDoc supports placeholders, images-only appends and preserves referenced children', async () => {
  const env = setup()
  try {
    await env.service.ingestText({
      id: 'append-doc',
      kbId: 'kb1',
      title: 'Append Doc',
      content: 'Root [[kb-img:root]]',
      images: [{ assetId: 'root', base64: Buffer.from(pngBytes(60, 50)).toString('base64'), caption: 'root' }]
    })
    const appended = await env.service.appendDoc({
      docId: 'append-doc',
      content: '## Appended\n\nPlaced [[kb-img:1]]',
      section: 'Appended',
      images: [{ base64: Buffer.from(pngBytes(150, 100)).toString('base64'), caption: 'placed' }]
    })
    assert.ok(appended !== undefined)
    let children = await env.store.listChildAssets('append-doc')
    assert.equal(children.length, 2)
    const placed = children.find((child) => child.id !== 'root')
    assert.ok(placed !== undefined)
    assert.equal(placed.width, 150)
    assert.equal(placed.height, 100)
    let editable = await env.service.getEditableDocument('append-doc')
    assert.ok(editable.content.includes(`[[kb-img:${placed.id}]]`))
    assert.ok(editable.content.includes('[[kb-img:root]]'))
    assert.ok(!editable.content.includes('[[kb-img:1]]'))

    const imagesOnly = await env.service.appendDoc({
      docId: 'append-doc',
      content: '',
      images: [{ base64: Buffer.from(pngBytes(70, 40)).toString('base64'), caption: 'tail caption' }]
    })
    assert.ok(imagesOnly !== undefined)
    children = await env.store.listChildAssets('append-doc')
    assert.equal(children.length, 3)
    const tail = children.find((child) => child.id !== 'root' && child.id !== placed.id)
    assert.ok(tail !== undefined)
    assert.equal(tail.width, 70)
    assert.equal(tail.height, 40)
    editable = await env.service.getEditableDocument('append-doc')
    assert.ok(editable.content.includes(`[[kb-img:${tail.id}]]`))
    assert.ok(editable.content.includes('tail caption'))

    await assert.rejects(
      env.service.appendDoc({ docId: 'append-doc', content: '' }),
      (error) => error instanceof InvalidArgumentError
    )
    await assert.rejects(
      env.service.updateDoc({ docId: 'append-doc', content: '' }),
      (error) => error instanceof InvalidArgumentError
    )
  } finally {
    env.cleanup()
  }
})

test('duplicate assetId in one images list is rejected before any row or blob is written', async () => {
  const env = setup()
  try {
    await env.service.ingestText({
      id: 'dup-seed',
      kbId: 'kb1',
      title: 'Seed',
      content: 'Seed [[kb-img:existing]]',
      images: [{ assetId: 'existing', base64: Buffer.from(pngBytes(20, 10)).toString('base64'), caption: 'existing' }]
    })
    const blobDir = join(env.dir, 'blobs')
    const docsBefore = (await env.store.listDocuments('kb1')).length
    const blobsBefore = readdirSync(blobDir).length
    const seedBefore = await env.store.getDocument('dup-seed')

    await assert.rejects(
      env.service.ingestText({
        id: 'dup-new-doc',
        kbId: 'kb1',
        title: 'Duplicate Asset',
        content: 'Body',
        images: [
          { assetId: 'dup-new-asset', base64: Buffer.from(pngBytes(10, 10)).toString('base64') },
          { assetId: 'dup-new-asset', base64: Buffer.from(pngBytes(20, 20)).toString('base64') }
        ]
      }),
      (error) => error instanceof InvalidArgumentError && error.message.includes('duplicate assetId in images')
    )
    assert.equal(await env.store.getDocument('dup-new-doc'), undefined)
    assert.equal(await env.store.getDocument('dup-new-asset'), undefined)
    assert.equal((await env.store.listDocuments('kb1')).length, docsBefore)
    assert.equal(readdirSync(blobDir).length, blobsBefore)

    await assert.rejects(
      env.service.updateDoc({
        docId: 'dup-seed',
        content: 'Changed [[kb-img:existing]]',
        images: [
          { assetId: 'existing' },
          { assetId: 'existing', base64: Buffer.from(pngBytes(30, 30)).toString('base64') }
        ]
      }),
      (error) => error instanceof InvalidArgumentError && error.message.includes('duplicate assetId in images')
    )
    await assert.rejects(
      env.service.updateDoc({
        docId: 'dup-seed',
        content: 'Changed [[kb-img:1]] [[kb-img:2]]',
        images: [
          { assetId: 'dup-update', base64: Buffer.from(pngBytes(40, 40)).toString('base64') },
          { assetId: 'dup-update', base64: Buffer.from(pngBytes(50, 50)).toString('base64') }
        ]
      }),
      (error) => error instanceof InvalidArgumentError && error.message.includes('duplicate assetId in images')
    )
    assert.equal(await env.store.getDocument('dup-update'), undefined)
    const seedAfter = await env.store.getDocument('dup-seed')
    assert.equal(seedAfter.title, seedBefore.title)
    assert.equal(seedAfter.storage_id, seedBefore.storage_id)
    assert.equal((await env.store.listDocuments('kb1')).length, docsBefore)
    assert.equal(readdirSync(blobDir).length, blobsBefore)
    assert.deepEqual((await env.store.listChildAssets('dup-seed')).map((child) => child.id), ['existing'])
  } finally {
    env.cleanup()
  }
})

test('updateDoc rolls back newly created image children when the content save fails', async () => {
  const env = setup()
  try {
    await env.service.ingestText({
      id: 'rollback-doc',
      kbId: 'kb1',
      title: 'Stable',
      content: 'Stable [[kb-img:old]]',
      images: [{ assetId: 'old', base64: Buffer.from(pngBytes(20, 10)).toString('base64'), caption: 'old' }]
    })
    const before = await env.store.getDocument('rollback-doc')
    const blobDir = join(env.dir, 'blobs')
    const originalUpdate = env.store.updateDocument.bind(env.store)
    let failNext = true
    env.store.updateDocument = async (id, patch) => {
      if (failNext && id === 'rollback-doc' && patch.title === 'Broken') {
        failNext = false
        throw new Error('synthetic update failure')
      }
      return originalUpdate(id, patch)
    }
    await assert.rejects(
      env.service.updateDoc({
        docId: 'rollback-doc',
        title: 'Broken',
        content: 'Broken [[kb-img:1]]',
        images: [{ base64: Buffer.from(pngBytes(99, 88)).toString('base64'), caption: 'rollback' }]
      }),
      /synthetic update failure/
    )
    env.store.updateDocument = originalUpdate
    const after = await env.store.getDocument('rollback-doc')
    assert.equal(after.title, 'Stable')
    assert.equal(after.storage_id, before.storage_id)
    const children = await env.store.listChildAssets('rollback-doc')
    assert.deepEqual(children.map((child) => child.id), ['old'])
    const allImages = await env.service.listAssets('kb1')
    assert.equal(allImages.some((asset) => asset.id !== 'old' && asset.width === 99), false)
    const blobFiles = readdirSync(blobDir)
    assert.equal(blobFiles.length, 2, 'only the original text blob and old image blob should remain')
  } finally {
    env.cleanup()
  }
})

test('blocked local and intranet URLs explain filePath/storage usage and fetch nothing', async () => {
  let requestCalls = 0
  const env = setup({
    safeFetchOptions: {
      resolveHost: async (host) => {
        if (host === 'private.test') return [{ address: '10.0.0.5', family: 4 }]
        return [{ address: '93.184.216.34', family: 4 }]
      },
      requestImpl: async () => {
        requestCalls += 1
        throw new Error('network must not be called for blocked URLs')
      }
    }
  })
  try {
    const blockedUrls = [
      'http://localhost/a.txt',
      'http://printer.local/a.txt',
      'http://service.internal/a.txt',
      'http://127.0.0.1/a.txt',
      'http://10.0.0.1/a.txt',
      'http://private.test/a.txt'
    ]
    for (const url of blockedUrls) {
      await assert.rejects(
        env.service.ingestUrl({ kbId: 'kb1', url }),
        (error) => {
          assert.ok(error instanceof Error)
          assert.ok(error.message.includes('filePath'), `${url}: ${error.message}`)
          assert.ok(error.message.includes('storage://'), `${url}: ${error.message}`)
          if (error instanceof SecurityError) assert.equal(error.code, 'UNSAFE_URL')
          return true
        }
      )
      await assert.rejects(
        env.service.ingestImage({ kbId: 'kb1', url }),
        (error) => {
          assert.ok(error instanceof InvalidArgumentError)
          assert.ok(error.message.includes('filePath'), `${url}: ${error.message}`)
          assert.ok(error.message.includes('storage://'), `${url}: ${error.message}`)
          return true
        }
      )
    }
    assert.equal(requestCalls, 0)

    // Credential and protocol errors keep their existing messages.
    await assert.rejects(
      env.service.ingestUrl({ kbId: 'kb1', url: 'http://user:pass@93.184.216.34/a.txt' }),
      /credentials/
    )
    await assert.rejects(
      env.service.ingestUrl({ kbId: 'kb1', url: 'ftp://93.184.216.34/a.txt' }),
      /valid http\(s\) URL/
    )
    assert.equal(requestCalls, 0)
  } finally {
    env.cleanup()
  }
})
