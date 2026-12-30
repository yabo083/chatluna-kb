import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { KbStore } from '../src/runtime/store.ts'
import { KbService } from '../src/service.ts'
import { InvalidArgumentError } from '../src/infra/policy/acl.ts'
import {
  chunkDocument,
  chunkIndexText,
  extractImagePlaceholders,
  parseWikiLinks,
  replaceInlineImages,
  scanInlineImages
} from '../src/infra/chunker.ts'
import {
  composeObsidianMarkdown,
  createObsidianResolver,
  extractImageIds,
  parseImageToken,
  parseObsidianFrontmatter,
  planObsidianAttachmentPaths,
  renderImageToken,
  resolveObsidianImageRefs,
  rewriteTokensToObsidianEmbeds,
  scanImageTokens,
  scanObsidianImageRefs,
  stripImageTokens,
  stripObsidianComments,
  stripObsidianCommentsAcrossChunks
} from '../src/infra/obsidian.ts'

const STUBS = new Map([
  [
    '@chatluna/schema',
    `
      const chain = {
        description() { return this },
        required() { return this },
        default() { return this },
        label() { return this },
        min() { return this },
        max() { return this },
        role() { return this }
      }
      export const Schema = {
        string: () => chain,
        natural: () => chain,
        boolean: () => chain,
        object: (shape) => ({ ...chain, shape }),
        union: (items) => ({ ...chain, items }),
        array: (item) => ({ ...chain, item }),
        const: (value) => ({ ...chain, value })
      }
    `
  ],
  ['@chatluna/tool', 'export function defineTool(definition) { return definition }'],
  [
    '@chatluna/server',
    `
      export class ApiError extends Error {
        constructor(code, message) {
          super(message)
          this.name = 'ApiError'
          this.code = code
        }
      }
      export function handler(fn) {
        return async (req, res) => fn(req, res)
      }
      export function ok(res, value) {
        res.status = 200
        res.body = value
      }
      export function pathParam(req, key) {
        return req.params?.[key] ?? ''
      }
    `
  ],
  [
    '@chatluna/ui-server',
    `
      export async function requireActionLevel(ctx, action, level) {
        const permissions = typeof ctx.get === 'function' ? ctx.get('permissions') : ctx.permissions
        const actual = permissions === undefined || permissions === null
          ? 0
          : await permissions.levelOf({ platform: 'webui', user: action.user })
        if (actual >= level) return
        const error = new Error('permission level ' + level + ' is required')
        error.code = 'FORBIDDEN'
        throw error
      }
    `
  ]
])
const stubUrls = new Map()
for (const [specifier, source] of STUBS) {
  stubUrls.set(specifier, `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
}
registerHooks({
  resolve(specifier, context, nextResolve) {
    const url = stubUrls.get(specifier)
    if (url !== undefined) return { url, shortCircuit: true }
    return nextResolve(specifier, context)
  }
})
const { registerKbRoutes } = await import('../src/http/routes.ts')

const encoder = new TextEncoder()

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

  rows(name) {
    return [...this.table(name).values()].map((row) => ({ ...row }))
  }

  async get(name, query = {}) {
    return this.rows(name).filter((row) => matches(query, row))
  }

  async upsert(name, rows) {
    for (const row of rows) this.table(name).set(row.id ?? row.key, { ...row })
  }

  async remove(name, query) {
    const table = this.table(name)
    for (const [key, row] of [...table.entries()]) {
      if (matches(query, row)) table.delete(key)
    }
  }
}

function matches(query, row) {
  for (const [key, expected] of Object.entries(query ?? {})) {
    if (Array.isArray(expected)) {
      if (!expected.includes(row[key])) return false
    } else if (row[key] !== expected) {
      return false
    }
  }
  return true
}

function tinyPNG(salt = 0) {
  return new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, salt, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4
  ])
}

function dataUri(bytes) {
  return `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`
}

/** Minimal stored (method 0) ZIP builder. */
function buildZip(entries) {
  const localParts = []
  const centralParts = []
  let offset = 0
  for (const entry of entries) {
    const name = encoder.encode(entry.name)
    const data = typeof entry.data === 'string' ? encoder.encode(entry.data) : entry.data
    const local = new Uint8Array(30 + name.length + data.length)
    const localView = new DataView(local.buffer)
    localView.setUint32(0, 0x04034b50, true)
    localView.setUint16(4, 20, true)
    localView.setUint16(8, 0, true)
    localView.setUint32(18, data.length, true)
    localView.setUint32(22, data.length, true)
    localView.setUint16(26, name.length, true)
    local.set(name, 30)
    local.set(data, 30 + name.length)

    const central = new Uint8Array(46 + name.length)
    const centralView = new DataView(central.buffer)
    centralView.setUint32(0, 0x02014b50, true)
    centralView.setUint16(4, 20, true)
    centralView.setUint16(6, 20, true)
    centralView.setUint32(20, data.length, true)
    centralView.setUint32(24, data.length, true)
    centralView.setUint16(28, name.length, true)
    centralView.setUint32(42, offset, true)
    central.set(name, 46)

    localParts.push(local)
    centralParts.push(central)
    offset += local.length
  }
  const centralOffset = offset
  let centralSize = 0
  for (const part of centralParts) centralSize += part.length
  const eocd = new Uint8Array(22)
  const eocdView = new DataView(eocd.buffer)
  eocdView.setUint32(0, 0x06054b50, true)
  eocdView.setUint16(8, entries.length, true)
  eocdView.setUint16(10, entries.length, true)
  eocdView.setUint32(12, centralSize, true)
  eocdView.setUint32(16, centralOffset, true)
  const out = new Uint8Array(centralOffset + centralSize + eocd.length)
  let cursor = 0
  for (const part of localParts) {
    out.set(part, cursor)
    cursor += part.length
  }
  for (const part of centralParts) {
    out.set(part, cursor)
    cursor += part.length
  }
  out.set(eocd, cursor)
  return out
}

function setup({ kbs } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-obsidian-test-'))
  const db = new MemoryDb()
  let idSeq = 0
  let clock = 2_000_000
  const store = new KbStore({
    db,
    blobsDir: join(dir, 'blobs'),
    now: () => ++clock,
    newId: () => `id-${++idSeq}`
  })
  const service = new KbService({
    store,
    vector: undefined,
    kbs: kbs ?? [{ id: 'kb1', name: 'KB1', description: 'test kb' }],
    defaultKbId: 'kb1',
    embeddingModel: 'test:embed',
    embeddingDim: 3,
    settings: { visionAutoOnUpload: false, pdfVisionEnabled: false }
  })
  return {
    dir,
    db,
    store,
    service,
    cleanup() {
      service.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

function makeRouteHarness(service, { level = 5, rules = [] } = {}) {
  const routes = []
  const permissions = {
    async levelOf() {
      return level
    }
  }
  const authServer = {
    authenticate(req) {
      if (req.headers.get('authorization') !== 'Bearer good-token') throw new Error('invalid token')
    }
  }
  const server = {
    get(path, fn) {
      routes.push({ method: 'GET', path, fn })
    },
    post(path, fn) {
      routes.push({ method: 'POST', path, fn })
    },
    put(path, fn) {
      routes.push({ method: 'PUT', path, fn })
    },
    patch(path, fn) {
      routes.push({ method: 'PATCH', path, fn })
    },
    delete(path, fn) {
      routes.push({ method: 'DELETE', path, fn })
    }
  }
  const ctx = {
    std: { server },
    permissions,
    get(name) {
      if (name === 'chatluna:server') return authServer
      if (name === 'permissions') return permissions
      return undefined
    }
  }
  registerKbRoutes({
    ctx,
    service,
    config: { knowledgeBaseId: 'kb1', publicKbs: [], maxUploadMb: 20, rules }
  })
  return async (method, pattern, { params = {}, query = {}, headers = {}, body, rawBody } = {}) => {
    const route = routes.find((item) => item.method === method && item.path === pattern)
    assert.ok(route !== undefined, `route not registered: ${method} ${pattern}`)
    const bytes = rawBody !== undefined
      ? rawBody
      : body === undefined
        ? undefined
        : encoder.encode(JSON.stringify(body))
    const req = {
      method,
      params,
      query: new URLSearchParams(query),
      headers: new Headers({ authorization: 'Bearer good-token', ...headers }),
      ...(bytes === undefined
        ? {}
        : { arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) })
    }
    const res = { headers: new Headers(), status: 200, body: undefined }
    try {
      await route.fn(req, res)
      return { res }
    } catch (error) {
      return { error }
    }
  }
}

// ---- Pure token and Obsidian parser tests --------------------------------

test('image token parser validates specs and render round-trips', () => {
  const plain = parseImageToken('[[kb-img:abc]]', 0)
  assert.equal(plain.assetId, 'abc')
  assert.equal(plain.spec, '')
  assert.equal(plain.width, null)
  const width = parseImageToken('x [[kb-img:abc|300]]', 2)
  assert.equal(width.assetId, 'abc')
  assert.equal(width.width, 300)
  assert.equal(width.height, null)
  assert.equal(width.raw, '[[kb-img:abc|300]]')
  const pair = parseImageToken('[[kb-img:abc|120x480]]', 0)
  assert.equal(pair.width, 120)
  assert.equal(pair.height, 480)
  const alt = parseImageToken('[[kb-img:abc|  diagram  ]]', 0)
  assert.equal(alt.spec, 'diagram')
  assert.equal(alt.alt, 'diagram')
  for (const invalid of ['[[kb-img:abc|0]]', '[[kb-img:abc|4097]]', '[[kb-img:abc|99999]]', '[[kb-img:abc|10x0]]', '[[kb-img:abc|1x5000]]', `[[kb-img:abc|${'a'.repeat(201)}]]`, '[[kb-img:abc|x\ny]]', '[[kb-img:]]']) {
    assert.equal(parseImageToken(invalid, 0), undefined, invalid)
  }
  assert.equal(renderImageToken('abc'), '[[kb-img:abc]]')
  assert.equal(renderImageToken('abc', ' 300 '), '[[kb-img:abc|300]]')
  assert.equal(renderImageToken('abc', '300x200'), '[[kb-img:abc|300x200]]')
  assert.equal(renderImageToken('abc', 'alt text'), '[[kb-img:abc|alt text]]')
  assert.equal(renderImageToken('abc', '9999'), undefined)
  assert.equal(renderImageToken('bad|id'), undefined)
  const text = 'a [[kb-img:abc|300]] b [[kb-img:def|alt]] c [[kb-img:bad|9999]]'
  assert.deepEqual(extractImageIds(text), ['abc', 'def'])
  assert.deepEqual(extractImagePlaceholders(text), ['abc', 'def'])
  assert.equal(stripImageTokens(text), 'a  b  c [[kb-img:bad|9999]]')
  assert.equal(scanImageTokens(text).length, 2)
})

test('Obsidian embed scanner skips code and resolves targets with frozen priority', () => {
  const text = [
    '![[附件/a b.png|300|weird]]',
    '![[foo.png#section]]',
    '![alt](<附件/with space.png>)',
    '![alt2](./%E9%99%84%E4%BB%B6/%E5%9B%BE.png)',
    '![web](https://example.com/x.png)',
    '![data](data:image/png;base64,AAAA)',
    '`![[inline.png]]`',
    '``![inline2](x.png)``',
    '```',
    '![[fenced.png]]',
    '```'
  ].join('\n')
  const refs = scanObsidianImageRefs(text)
  assert.deepEqual(refs.map((ref) => [ref.kind, ref.target, ref.spec, ref.alt]), [
    ['embed', '附件/a b.png', '300|weird', ''],
    ['embed', 'foo.png', '', ''],
    ['markdown', '附件/with space.png', '', 'alt'],
    ['markdown', '附件/图.png', '', 'alt2']
  ])
  const nestedCommentCode = [
    '%% `x` ![[hidden-embed.png]] `y` ![hidden-alt](附件/hidden.png) `z` %%',
    '![[visible.png]] ![visible-alt](附件/visible.png)'
  ].join('\n')
  assert.deepEqual(
    scanObsidianImageRefs(nestedCommentCode).map((ref) => [ref.kind, ref.target, ref.alt]),
    [
      ['embed', 'visible.png', ''],
      ['markdown', '附件/visible.png', 'visible-alt']
    ]
  )
  assert.equal(
    resolveObsidianImageRefs(nestedCommentCode, () => 'asset'),
    '%% `x` ![[hidden-embed.png]] `y` ![hidden-alt](附件/hidden.png) `z` %%\n[[kb-img:asset]] [[kb-img:asset|visible-alt]]'
  )

  const resolver = createObsidianResolver({
    docId: 'doc1',
    docFolderPath: 'notes',
    assets: [
      { id: 'child-a', kind: 'image', fileName: 'pic.png', folderPath: 'notes', parentDocId: 'doc1', sourcePath: '', obsidianRef: '' },
      { id: 'child-ref', kind: 'image', fileName: 'local.png', folderPath: 'notes', parentDocId: 'doc1', sourcePath: '', obsidianRef: 'custom/ref.png' },
      { id: 'folder-attach', kind: 'image', fileName: 'p2.png', folderPath: 'notes/附件', parentDocId: null, sourcePath: '', obsidianRef: '' },
      { id: 'unique', kind: 'image', fileName: 'global.png', folderPath: 'other', parentDocId: null, sourcePath: '', obsidianRef: '' },
      { id: 'amb-1', kind: 'image', fileName: 'dup.png', folderPath: 'a', parentDocId: null, sourcePath: '', obsidianRef: '' },
      { id: 'amb-2', kind: 'image', fileName: 'dup.png', folderPath: 'b', parentDocId: null, sourcePath: '', obsidianRef: '' }
    ]
  })
  assert.equal(resolver('pic.png'), 'child-a')
  assert.equal(resolver('PIC.PNG'), 'child-a')
  assert.equal(resolver('custom/ref.png'), 'child-ref')
  assert.equal(resolver('附件/p2.png'), 'folder-attach')
  assert.equal(resolver('p2.png'), 'folder-attach')
  assert.equal(resolver('GLOBAL.PNG'), 'unique')
  assert.equal(resolver('dup.png'), undefined)
  assert.equal(resolver('missing.png'), undefined)

  const audioResolver = createObsidianResolver({
    docId: 'doc1',
    docFolderPath: 'notes',
    assets: [
      { id: 'audio-1', kind: 'audio', fileName: '录音.mp3', folderPath: 'notes/附件', parentDocId: null, sourcePath: '', obsidianRef: '' },
      { id: 'shared-ref-1', kind: 'image', fileName: 'one.png', folderPath: 'notes', parentDocId: 'doc1', sourcePath: '', obsidianRef: 'same/ref.png' },
      { id: 'shared-ref-2', kind: 'image', fileName: 'two.png', folderPath: 'notes', parentDocId: 'doc1', sourcePath: '', obsidianRef: 'same/ref.png' }
    ]
  })
  assert.equal(audioResolver('录音.mp3'), 'audio-1')
  assert.equal(audioResolver('附件/录音.mp3'), 'audio-1')
  assert.equal(audioResolver('same/ref.png'), undefined)
  assert.equal(audioResolver('one.png'), 'shared-ref-1')

  const resolved = resolveObsidianImageRefs(
    '![[pic.png|200]] ![alt](附件/p2.png) ![[custom/ref.png]] ![ok](global.png) ![[dup.png]] ![[missing.png]]',
    resolver
  )
  assert.equal(
    resolved,
    '[[kb-img:child-a|200]] [[kb-img:folder-attach|alt]] [[kb-img:child-ref]] [[kb-img:unique|ok]] ![[dup.png]] ![[missing.png]]'
  )

  const plan = planObsidianAttachmentPaths([
    { id: 'id-1', fileName: 'same.png', folderPath: 'x' },
    { id: 'id-2', fileName: 'same.png', folderPath: '附件' }
  ])
  assert.equal(plan.get('id-1'), '附件/same.png')
  assert.equal(plan.get('id-2'), '附件/id-2-same.png')
  const traversalPlan = planObsidianAttachmentPaths([
    { id: 'a1', fileName: 'same.png', folderPath: '' },
    { id: 'a2', fileName: 'same.png', folderPath: '../evil' },
    { id: 'a3', fileName: 'same.png', folderPath: 'C:\\evil' },
    { id: 'a4', fileName: '..', folderPath: '/absolute/path' },
    { id: 'a5', fileName: 'bad:name.png', folderPath: 'nested/./..' }
  ])
  for (const [id, path] of traversalPlan) {
    assert.equal(path.startsWith('/'), false, id)
    assert.equal(path.includes('\\'), false, id)
    assert.equal(path.includes(':'), false, id)
    for (const segment of path.split('/')) {
      assert.notEqual(segment, '..', `${id}: ${path}`)
      assert.notEqual(segment, '.', `${id}: ${path}`)
      assert.notEqual(segment, '', `${id}: ${path}`)
    }
  }
  assert.equal(
    rewriteTokensToObsidianEmbeds('[[kb-img:id-1|300]] [[kb-img:id-2]] [[kb-img:ghost]]', plan),
    '![[附件/same.png|300]] ![[附件/id-2-same.png]] [[kb-img:ghost]]'
  )
})

test('frontmatter parser handles BOM, bounds, invalid YAML and oversized blocks', () => {
  const valid = parseObsidianFrontmatter('\uFEFF\n\n---\ntitle: Note\ntags: [alpha, beta, alpha]\naliases: [Alias]\ndate: 2026-04-05\ncustom: value\ncount: 3\n---\n\n# Body\ntext')
  assert.equal(valid.valid, true)
  assert.equal(valid.body.startsWith('\n# Body'), true)
  assert.deepEqual(valid.meta.tags, ['alpha', 'beta'])
  assert.deepEqual(valid.meta.aliases, ['Alias'])
  assert.equal(valid.meta.date, '2026-04-05')
  assert.deepEqual(valid.entries.find((entry) => entry.key === 'custom'), { key: 'custom', value: 'value' })
  assert.equal(valid.entries.find((entry) => entry.key === 'count').value, '3')

  const dotted = parseObsidianFrontmatter('---\ntags: x\n...\nbody only')
  assert.equal(dotted.valid, true)
  assert.equal(dotted.body, 'body only')
  const empty = parseObsidianFrontmatter('---\n---\nbody')
  assert.equal(empty.valid, true)
  assert.equal(empty.body, 'body')

  const invalid = '---\ntags: [unclosed\n---\nbody'
  const bad = parseObsidianFrontmatter(invalid)
  assert.equal(bad.valid, false)
  assert.equal(bad.body, invalid)
  const scalar = '---\n- just a list\n---\nbody'
  assert.equal(parseObsidianFrontmatter(scalar).valid, false)
  const oversized = `---\nkey: ${'a'.repeat(17 * 1024)}\n---\nbody`
  const big = parseObsidianFrontmatter(oversized)
  assert.equal(big.valid, false)
  assert.equal(big.body, oversized)
  const unclosed = '---\ntitle: x\nbody'
  assert.equal(parseObsidianFrontmatter(unclosed).body, unclosed)

  const manyTags = Array.from({ length: 30 }, (_, index) => `t${index}${'x'.repeat(70)}`)
  const aliases = Array.from({ length: 30 }, (_, index) => `a${index}${'y'.repeat(150)}`)
  const tagBounded = parseObsidianFrontmatter(`---\ntags: [${manyTags.map((tag) => `"${tag}"`).join(', ')}]\naliases: [${aliases.map((a) => `"${a}"`).join(', ')}]\n---\nbody`)
  assert.equal(tagBounded.valid, true)
  assert.equal(tagBounded.meta.tags.length, 20)
  assert.ok(tagBounded.meta.tags.every((tag) => tag.length <= 64))
  assert.equal(tagBounded.meta.aliases.length, 20)
  assert.ok(tagBounded.meta.aliases.every((alias) => alias.length <= 128))

  const props = Object.fromEntries(Array.from({ length: 70 }, (_, index) => [
    `k${index}`,
    'z'.repeat(index < 25 ? 500 : 20)
  ]))
  const bounded = parseObsidianFrontmatter(`---\n${Object.entries(props).map(([k, v]) => `${k}: "${v}"`).join('\n')}\n---\nbody`)
  assert.equal(bounded.valid, true)
  assert.ok(bounded.entries.length <= 64)
  assert.ok(bounded.entries.every((entry) => typeof entry.value === 'string' && entry.value.length <= 500))
  assert.ok(encoder.encode(JSON.stringify(bounded.meta)).byteLength <= 8192)

  const composed = composeObsidianMarkdown({ title: 'T', tags: ['a'] }, 'Body')
  assert.match(composed, /^---\ntitle: T/)
  assert.ok(composed.endsWith('---\nBody'))
  assert.equal(parseObsidianFrontmatter(composed).body, 'Body')
})

test('comment stripping keeps fenced code and wiki-link parsing ignores media embeds', () => {
  const raw = 'keep %%hidden%% text\n%%multi\nline hidden%%\n```\n%%inside fence%%\n```\nunclosed %%tail'
  const stripped = stripObsidianComments(raw)
  assert.equal(stripped, 'keep  text\n\n```\n%%inside fence%%\n```\nunclosed %%tail')
  assert.equal(
    stripObsidianComments('start `%%inline keep%%` middle %%hidden%% end'),
    'start `%%inline keep%%` middle  end'
  )
  assert.equal(
    stripObsidianComments('before ``%%double ` tick%%`` after %%gone%% tail'),
    'before ``%%double ` tick%%`` after  tail'
  )
  const chunkerText = chunkIndexText('[Doc]', 'visible %%secret-token%% body')
  assert.equal(chunkerText, '[Doc]\nvisible  body')
  assert.ok(!chunkerText.includes('secret-token'))

  const links = parseWikiLinks('[[Note]] ![[image.png]] ![[kb-img:abc]] [[Other|Alias]]')
  assert.deepEqual(links.map((link) => link.target), ['Note', 'Other'])

  const huge = 'x'.repeat(9000)
  const oversizedRaw = `before %%${huge}\n%% visible middle %% after`
  assert.equal(stripObsidianComments(oversizedRaw), oversizedRaw)
  assert.equal(
    stripObsidianComments(`before %%${huge}%% visible %%gone%% end`),
    `before %%${huge}%% visible  end`
  )
})

test('Obsidian embed scanning and multi-ref resolution stay linear on large inputs', () => {
  const hugeNoClose = '!['.repeat(500_000)
  assert.ok(hugeNoClose.length >= 1_000_000)
  const started = performance.now()
  assert.deepEqual(scanObsidianImageRefs(hugeNoClose), [])
  const scanElapsed = performance.now() - started
  assert.ok(scanElapsed < 1500, `1MB no-close scan took ${scanElapsed}ms`)

  const hugeAlt = '![a'.repeat(350_000)
  const altStart = performance.now()
  assert.deepEqual(scanObsidianImageRefs(hugeAlt), [])
  const altElapsed = performance.now() - altStart
  assert.ok(altElapsed < 1500, `1MB no-bracket alt scan took ${altElapsed}ms`)

  const refsText = '![[pic.png|300]] '.repeat(16_000)
  const resolveStart = performance.now()
  const resolved = resolveObsidianImageRefs(refsText, (target) => (target === 'pic.png' ? 'asset-1' : undefined))
  const resolveElapsed = performance.now() - resolveStart
  assert.ok(resolveElapsed < 1500, `16k refs resolve took ${resolveElapsed}ms`)
  assert.equal(resolved.split('[[kb-img:asset-1|300]]').length - 1, 16_000)
})

// ---- Service integration ---------------------------------------------------

test('Obsidian embeds resolve to existing standalone assets without extra rows or blobs', async () => {
  const env = setup()
  try {
    const image = await env.service.ingestFile({
      kbId: 'kb1',
      fileName: 'pic.png',
      bytes: tinyPNG(7),
      folderPath: 'notes/附件',
      description: 'standalone description'
    })
    const assetId = image.doc.id
    const rowsBefore = env.db.rows('kb_documents').length
    const blobsBefore = readdirSync(join(env.dir, 'blobs')).length

    const note = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Note',
      folderPath: 'notes',
      fileName: 'note.md',
      content: '# Note\n\n![[pic.png]]\n\n![embed](附件/pic.png)\n\n![[missing.png]]\n`![[pic.png]]`\n\n[[Other Note]]'
    })
    const chunks = await env.store.listChunks(note.doc.id)
    const joined = chunks.map((chunk) => chunk.content).join('\n')
    assert.ok(joined.includes(`[[kb-img:${assetId}]]`))
    assert.ok(joined.includes(`[[kb-img:${assetId}|embed]]`))
    assert.ok(joined.includes('![[missing.png]]'))
    assert.ok(joined.includes('`![[pic.png]]`'))
    assert.equal(env.db.rows('kb_documents').length, rowsBefore + 1)
    assert.equal(readdirSync(join(env.dir, 'blobs')).length, blobsBefore + 1)
    const assetRows = (await env.store.listDocuments('kb1', { kind: 'image' }))
    assert.equal(assetRows.length, 1)
    assert.equal(assetRows[0].parent_doc_id, null)
    assert.equal(assetRows[0].anchor_chunk_index, -1)
    assert.equal(assetRows[0].storage_id, image.doc.storageId)

    const detail = await env.service.getDocDetail(note.doc.id)
    assert.equal(detail.assets.length, 0)
    assert.deepEqual(detail.assetRefs.map((ref) => ref.id), [assetId])
    assert.equal(detail.assetRefs[0].kind, 'image')
    assert.equal(detail.assetRefs[0].fileName, 'pic.png')
    assert.equal(detail.assetRefs[0].hasBlob, true)
    assert.equal(detail.assetRefs[0].caption, '')
    const links = detail.links.map((link) => link.target)
    assert.deepEqual(links, ['Other Note'])

    // A second note reuses the same standalone asset (no copy/reparent).
    const second = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Second',
      content: '![[附件/pic.png|240]]'
    })
    const secondChunks = await env.store.listChunks(second.doc.id)
    assert.ok(secondChunks.some((chunk) => chunk.content.includes(`[[kb-img:${assetId}|240]]`)))
    assert.equal((await env.store.listDocuments('kb1', { kind: 'image' })).length, 1)
    assert.equal(env.db.rows('kb_documents').length, rowsBefore + 2)
  } finally {
    env.cleanup()
  }
})

test('content-derived anchors fuse child vision notes across chunks and survive warm cache reloads', async () => {
  const env = setup()
  try {
    const png = tinyPNG(9)
    const long = Array.from({ length: 120 }, (_, index) => `paragraph ${index} filler filler filler`).join('\n\n')
    const content = `${long}\n\nFirst token [[kb-img:1]]\n\n${long}\n\nSecond token [[kb-img:1|300]]`
    const result = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Anchors',
      content,
      images: [{ base64: dataUri(png), caption: 'Diagram' }]
    })
    const children = await env.store.listChildAssets(result.doc.id)
    assert.equal(children.length, 1)
    const child = children[0]
    await env.service.updateMeta({ docId: child.id, description: 'ZEBRAANCHOR unique vision phrase' })
    const chunks = await env.store.listChunks(result.doc.id)
    const tokenChunks = chunks.filter((chunk) => chunk.content.includes(`[[kb-img:${child.id}`))
    assert.ok(tokenChunks.length >= 1)

    const hitByNote = await env.service.search({ kbId: 'kb1', query: 'ZEBRAANCHOR', mode: 'keyword', k: 8 })
    assert.ok(hitByNote.hits.length > 0)
    assert.ok(hitByNote.hits.every((hit) => hit.docId === result.doc.id))
    assert.ok(tokenChunks.some((chunk) => hitByNote.hits.some((hit) => hit.chunkId === chunk.id)))
    const anchor = hitByNote.hits.find((hit) => hit.chunkId === tokenChunks[0].id)
    assert.deepEqual(anchor.assetIds, [child.id])

    // Content-derived anchors survive index rebuilds (cold ensureKbIndex path).
    env.service.index.invalidateKb('kb1')
    const cold = await env.service.search({ kbId: 'kb1', query: 'ZEBRAANCHOR', mode: 'keyword', k: 8 })
    assert.ok(cold.hits.length > 0)
    assert.ok(cold.hits.some((hit) => tokenChunks.some((chunk) => chunk.id === hit.chunkId && hit.assetIds?.[0] === child.id)))

    // Removing the token detaches the child; reparse keeps it if still referenced.
    const edited = await env.service.updateDocContent({
      docId: result.doc.id,
      content: 'no image token here'
    })
    const detail = await env.service.getDocDetail(edited.id)
    assert.equal(detail.assets.length, 0)
    assert.equal((await env.store.listChildAssets(result.doc.id)).length, 0)
  } finally {
    env.cleanup()
  }
})

test('edit preserves raw blob and removing an Obsidian reference keeps standalone assets', async () => {
  const env = setup()
  try {
    const image = await env.service.ingestFile({ kbId: 'kb1', fileName: 'keep.png', bytes: tinyPNG(4) })
    const assetId = image.doc.id
    const raw = '---\ntags: [note]\n---\n# Body\n\n![[keep.png]]'
    const ingested = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Editable',
      fileName: 'editable.md',
      content: raw
    })
    const chunks = await env.store.listChunks(ingested.doc.id)
    assert.ok(chunks.some((chunk) => chunk.content.includes(`[[kb-img:${assetId}]]`)))
    assert.ok(!chunks.some((chunk) => chunk.content.includes('tags: [note]')))
    const editable = await env.service.getEditableDocument(ingested.doc.id)
    assert.equal(editable.content, raw)
    assert.equal(editable.source, 'blob')

    const updatedRaw = '# Body\n\nNo images now'
    await env.service.updateDocContent({ docId: ingested.doc.id, content: updatedRaw })
    const after = await env.store.getDocument(ingested.doc.id)
    const blobText = new TextDecoder().decode(await env.store.readBlob(after.storage_id))
    assert.equal(blobText, updatedRaw)
    const stillThere = await env.store.getDocument(assetId)
    assert.ok(stillThere !== undefined)
    assert.equal(stillThere.parent_doc_id, null)
    assert.equal(stillThere.anchor_chunk_index, -1)
    assert.equal((await env.store.listDocuments('kb1', { kind: 'image' })).length, 1)

    // Reparse of a note still referencing the standalone asset keeps it untouched.
    const withRef = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Reparse',
      fileName: 'reparse.md',
      content: '![[keep.png]]'
    })
    await env.service.reparseDoc(withRef.doc.id)
    const reparsedChunks = await env.store.listChunks(withRef.doc.id)
    assert.ok(reparsedChunks.some((chunk) => chunk.content.includes(`[[kb-img:${assetId}]]`)))
    assert.equal((await env.store.listDocuments('kb1', { kind: 'image' })).length, 1)
  } finally {
    env.cleanup()
  }
})

test('frontmatter extraction drives meta tags, doc_date, detail entries and edit removal', async () => {
  const env = setup()
  try {
    const content = '---\ntags: [inline, shared]\naliases: [Alt Name]\ndate: 2026-06-07\nauthor: Ada\nrating: 5\n---\n\n# Heading\n\nBody text'
    const created = await env.service.ingestText({
      kbId: 'kb1',
      title: 'FM',
      content,
      tags: ['shared', 'explicit']
    })
    const row = await env.store.getDocument(created.doc.id)
    assert.equal(row.doc_date, '2026-06-07')
    const meta = JSON.parse(row.meta_json)
    assert.deepEqual(meta.tags, ['shared', 'explicit', 'inline'])
    assert.deepEqual(meta.obsidianFrontmatter.tags, ['inline', 'shared'])
    assert.deepEqual(meta.obsidianFrontmatter.aliases, ['Alt Name'])
    assert.equal(meta.obsidianFrontmatter.date, '2026-06-07')
    assert.ok(meta.obsidianFrontmatter.props.some((entry) => entry.key === 'author' && entry.value === 'Ada'))
    const chunks = await env.store.listChunks(created.doc.id)
    assert.ok(!chunks.some((chunk) => chunk.content.includes('aliases:')))
    assert.ok(chunks.some((chunk) => chunk.content.includes('Body text')))

    const detail = await env.service.getDocDetail(created.doc.id)
    assert.ok(detail.frontmatter.some((entry) => entry.key === 'author' && entry.value === 'Ada'))
    assert.ok(detail.frontmatter.some((entry) => entry.key === 'tags'))

    const explicitDate = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Explicit Date',
      content: '---\ndate: 2026-01-01\n---\nbody explicit',
      docDate: '2026-09-09'
    })
    assert.equal((await env.store.getDocument(explicitDate.doc.id)).doc_date, '2026-09-09')

    // Edit with new frontmatter replaces old fm tags but keeps explicit tags.
    const edited = await env.service.updateDocContent({
      docId: created.doc.id,
      content: '---\ntags: [newfm]\ndate: 2026-07-08\n---\n\nEdited body'
    })
    const editedMeta = JSON.parse(edited.meta_json)
    assert.deepEqual(editedMeta.tags, ['shared', 'explicit', 'newfm'])
    assert.ok(!editedMeta.tags.includes('inline'))
    assert.equal(edited.doc_date, '2026-06-07')
    assert.equal(JSON.parse(edited.meta_json).obsidianFrontmatter.date, '2026-07-08')

    // Removing frontmatter removes old fm tags entirely.
    const cleared = await env.service.updateDocContent({
      docId: created.doc.id,
      content: 'Plain body without frontmatter'
    })
    const clearedMeta = JSON.parse(cleared.meta_json)
    assert.deepEqual(clearedMeta.tags, ['shared', 'explicit'])
    assert.equal(clearedMeta.obsidianFrontmatter, undefined)

    // Invalid frontmatter stays in chunks and is not recorded as structured meta.
    const invalid = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Invalid FM',
      content: '---\ntags: [broken\n---\nbody after broken'
    })
    const invalidMeta = JSON.parse((await env.store.getDocument(invalid.doc.id)).meta_json)
    assert.equal(invalidMeta.obsidianFrontmatter, undefined)
    const invalidChunks = await env.store.listChunks(invalid.doc.id)
    assert.ok(invalidChunks.some((chunk) => chunk.content.includes('tags: [broken')))
  } finally {
    env.cleanup()
  }
})

test('yaml and yml frontmatter-like blocks stay raw in chunks, index, meta, detail and export', async () => {
  const env = setup()
  try {
    for (const fileName of ['config.yaml', 'config.yml']) {
      const content = [
        '---',
        `file: ${fileName}`,
        'foo: bar',
        'tags: [fm-tag]',
        'date: 2026-01-02',
        '---',
        'baz: qux'
      ].join('\n')
      const result = await env.service.ingestText({
        kbId: 'kb1',
        title: `Yaml ${fileName}`,
        fileName,
        content
      })
      const row = await env.store.getDocument(result.doc.id)
      const meta = JSON.parse(row.meta_json)
      assert.equal(meta.obsidianFrontmatter, undefined)
      assert.equal(meta.tags, undefined)
      assert.equal(row.doc_date, null)
      const chunks = await env.store.listChunks(result.doc.id)
      assert.ok(chunks.map((chunk) => chunk.content).join('\n').includes(content))
      const detail = await env.service.getDocDetail(result.doc.id)
      assert.deepEqual(detail.frontmatter, [])
      assert.ok((await env.service.search({ kbId: 'kb1', query: 'foo', mode: 'keyword', k: 5 })).hits.length > 0)
      assert.ok((await env.service.search({ kbId: 'kb1', query: 'baz', mode: 'keyword', k: 5 })).hits.length > 0)
      const exported = await env.service.exportObsidian('kb1', result.doc.id, { readableKbs: ['kb1'] })
      assert.equal(exported.status, 200)
      assert.ok(exported.markdown.includes(content))
      assert.equal(exported.frontmatter.some((entry) => entry.key === 'file' || entry.key === 'foo' || entry.key === 'baz'), false)
      assert.deepEqual(exported.frontmatter.find((entry) => entry.key === 'tags')?.value, [])
      const editedContent = `---\nfoo: edited-${fileName}\ntags: [edit-tag]\ndate: 2026-02-03\n---\nbaz: edited`
      const edited = await env.service.updateDocContent({ docId: result.doc.id, content: editedContent })
      const editedMeta = JSON.parse(edited.meta_json)
      assert.equal(editedMeta.obsidianFrontmatter, undefined)
      assert.equal(editedMeta.tags, undefined)
      assert.equal(edited.doc_date, null)
      const editedChunks = await env.store.listChunks(result.doc.id)
      assert.ok(editedChunks.map((chunk) => chunk.content).join('\n').includes(editedContent))
    }
  } finally {
    env.cleanup()
  }
})

test('legacy chunk frontmatter fallback populates getDocDetail entries', async () => {
  const env = setup()
  try {
    const blob = await env.store.writeBlob(encoder.encode('legacy'), 'md')
    const chunks = await env.store.replaceChunks('kb1', 'legacy-doc', [{
      section_title: 'Legacy',
      heading_path: 'Legacy',
      heading_level: 1,
      page_no: null,
      context_prefix: '[Legacy | Legacy | ]',
      char_count: 32,
      content: '---\nowner: Legacy\ntags: [old]\n---\nLegacy body'
    }])
    await env.store.upsertDocument({
      id: 'legacy-doc',
      kb_id: 'kb1',
      title: 'Legacy',
      file_name: 'legacy.md',
      source_path: '',
      folder_path: '',
      content_sha256: blob.sha256,
      storage_id: blob.storageId,
      kind: 'text',
      parent_doc_id: null,
      anchor_chunk_index: -1,
      mime: 'text/markdown',
      byte_size: blob.byteSize,
      width: null,
      height: null,
      status: 'completed',
      error_message: null,
      chunk_count: chunks.length,
      char_count: 32,
      toc_json: '[]',
      meta_json: '{}',
      doc_date: null,
      effective_from: null,
      effective_until: null,
      created_at: 1,
      updated_at: 1
    })
    const detail = await env.service.getDocDetail('legacy-doc')
    assert.ok(detail.frontmatter.some((entry) => entry.key === 'owner' && entry.value === 'Legacy'))
    assert.ok(detail.frontmatter.some((entry) => entry.key === 'tags' && Array.isArray(entry.value)))
  } finally {
    env.cleanup()
  }
})

test('raw chunks keep cross-chunk comments while BM25 index text drops them consistently', async () => {
  const env = setup()
  try {
    const hiddenParagraphs = Array.from(
      { length: 10 },
      (_, index) => `CROSSHIDDEN${index} ${'hidden filler words '.repeat(12)}`
    ).join('\n\n')
    const rawContent = [
      'Visible word alpha %%inline-hidden zeta%% tail',
      'Before block epsilon',
      `%%comment opens CROSSHIDDEN0\n\n${hiddenParagraphs}`,
      'closes here%% VisibleMiddle beta',
      '```',
      '%%fenced keep%%',
      '```',
      'Inline `%%inline keep%%` code.',
      'After delta'
    ].join('\n\n')
    const result = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Comments',
      content: rawContent
    })
    const chunks = await env.store.listChunks(result.doc.id)
    assert.ok(chunks.length >= 3, `expected multiple chunks, got ${chunks.length}`)
    const joined = chunks.map((chunk) => chunk.content).join('\n')
    assert.ok(joined.includes('%%comment opens CROSSHIDDEN0'))
    assert.ok(joined.includes('closes here%% VisibleMiddle beta'))
    assert.ok(joined.includes('CROSSHIDDEN5'))
    assert.ok(joined.includes('%%fenced keep%%'))
    assert.ok(joined.includes('`%%inline keep%%`'))
    for (const visible of ['alpha', 'beta', 'Before', 'epsilon', 'VisibleMiddle', 'delta', 'After']) {
      assert.ok(joined.includes(visible), visible)
    }
    const blob = new TextDecoder().decode(await env.store.readBlob((await env.store.getDocument(result.doc.id)).storage_id))
    assert.equal(blob, rawContent)
    const editable = await env.service.getEditableDocument(result.doc.id)
    assert.equal(editable.content, rawContent)

    const stripped = stripObsidianCommentsAcrossChunks(chunks.map((chunk) => chunk.content))
    const strippedJoined = stripped.join('\n')
    for (const hidden of ['CROSSHIDDEN0', 'CROSSHIDDEN5', 'CROSSHIDDEN9', 'comment opens', 'closes here', 'inline-hidden', 'zeta']) {
      assert.equal(strippedJoined.includes(hidden), false, hidden)
    }
    for (const visible of ['alpha', 'beta', 'Before', 'epsilon', 'VisibleMiddle', 'delta', 'After', '%%fenced keep%%', '`%%inline keep%%`']) {
      assert.ok(strippedJoined.includes(visible), visible)
    }

    for (const query of ['CROSSHIDDEN1', 'CROSSHIDDEN8', 'zeta']) {
      assert.equal((await env.service.search({ kbId: 'kb1', query, mode: 'keyword', k: 5 })).hits.length, 0, `warm ${query}`)
    }
    for (const query of ['alpha', 'beta', 'VisibleMiddle', 'fenced']) {
      assert.ok((await env.service.search({ kbId: 'kb1', query, mode: 'keyword', k: 5 })).hits.length > 0, `warm ${query}`)
    }
    env.service.index.invalidateKb('kb1')
    for (const query of ['CROSSHIDDEN1', 'CROSSHIDDEN8', 'zeta']) {
      assert.equal((await env.service.search({ kbId: 'kb1', query, mode: 'keyword', k: 5 })).hits.length, 0, `cold ${query}`)
    }
    for (const query of ['alpha', 'beta', 'VisibleMiddle', 'fenced']) {
      assert.ok((await env.service.search({ kbId: 'kb1', query, mode: 'keyword', k: 5 })).hits.length > 0, `cold ${query}`)
    }

    const editedContent = 'Visible gamma\n\n%%edit hidden EDITZETA%%\n\ntail omega'
    await env.service.updateDocContent({ docId: result.doc.id, content: editedContent })
    const editedRow = await env.store.getDocument(result.doc.id)
    const editedBlob = new TextDecoder().decode(await env.store.readBlob(editedRow.storage_id))
    assert.equal(editedBlob, editedContent)
    const editedChunks = await env.store.listChunks(result.doc.id)
    const editedJoined = editedChunks.map((chunk) => chunk.content).join('\n')
    assert.ok(editedJoined.includes('%%edit hidden EDITZETA%%'))
    assert.ok(editedJoined.includes('gamma') && editedJoined.includes('omega'))
    assert.equal((await env.service.search({ kbId: 'kb1', query: 'EDITZETA', mode: 'keyword', k: 5 })).hits.length, 0)
    assert.ok((await env.service.search({ kbId: 'kb1', query: 'gamma', mode: 'keyword', k: 5 })).hits.length > 0)
  } finally {
    env.cleanup()
  }
})

test('literal percent pairs in source-like chunks stay raw', async () => {
  const env = setup()
  try {
    const source = 'const s = \'printf("100%%"); foo_bar(); printf("%%");\'\n\nvisible omega_word'
    const result = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Source Percent',
      fileName: 'snippet.txt',
      content: source
    })
    const chunks = await env.store.listChunks(result.doc.id)
    const joined = chunks.map((chunk) => chunk.content).join('\n')
    assert.ok(joined.includes('printf("100%%"); foo_bar(); printf("%%");'))
    assert.ok(joined.includes('visible omega_word'))
    const blob = new TextDecoder().decode(await env.store.readBlob((await env.store.getDocument(result.doc.id)).storage_id))
    assert.equal(blob, source)
    assert.ok((await env.service.search({ kbId: 'kb1', query: 'omega_word', mode: 'keyword', k: 5 })).hits.length > 0)
    assert.ok(
      (await env.service.search({ kbId: 'kb1', query: 'foo_bar', mode: 'keyword', k: 5 })).hits.length > 0,
      'non-markdown text must keep literal %% and index surrounding source tokens'
    )
  } finally {
    env.cleanup()
  }
})

test('links and backlinks ignore markdown comments and snippets exclude hidden text', async () => {
  const env = setup()
  try {
    const hidden = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Hidden Target',
      content: 'hidden target body'
    })
    const visible = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Visible Target',
      content: 'visible target body'
    })
    const note = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Linker',
      fileName: 'linker.md',
      content: '%%[[Hidden Target]] secretword%%\n\nVisible [[Visible Target]] link'
    })
    const detail = await env.service.getDocDetail(note.doc.id)
    assert.equal(detail.links.some((link) => link.target === 'Hidden Target'), false)
    const visibleLink = detail.links.find((link) => link.target === 'Visible Target')
    assert.ok(visibleLink !== undefined)
    assert.equal(visibleLink.resolvedDocId, visible.doc.id)
    const directLinks = await env.service.links(note.doc.id)
    assert.equal(directLinks.links.some((link) => link.target === 'Hidden Target'), false)
    assert.ok(directLinks.links.some((link) => link.target === 'Visible Target'))
    const hiddenBacklinks = await env.service.backlinks('kb1', { docId: hidden.doc.id })
    assert.equal(hiddenBacklinks.backlinks.length, 0)
    const visibleBacklinks = await env.service.backlinks('kb1', { docId: visible.doc.id })
    const entry = visibleBacklinks.backlinks.find((item) => item.docId === note.doc.id)
    assert.ok(entry !== undefined)
    assert.equal(entry.snippet.includes('secretword'), false)
    assert.ok(entry.snippet.includes('Visible'))
  } finally {
    env.cleanup()
  }
})

test('markdown comments containing multiple inline code spans do not resolve embeds or relative images', async () => {
  const env = setup()
  try {
    await env.service.ingestFile({ kbId: 'kb1', fileName: 'pic.png', bytes: tinyPNG(72) })
    const comment = '%% `x` ![[pic.png]] `y` ![hidden](附件/pic.png) `z` %%'
    const result = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Comment Code',
      fileName: 'comment-code.md',
      content: `${comment}\n\nVisible body`
    })
    assert.equal((await env.store.listChildAssets(result.doc.id)).length, 0)
    const chunks = await env.store.listChunks(result.doc.id)
    const joined = chunks.map((chunk) => chunk.content).join('\n')
    assert.ok(joined.includes(comment))
    assert.equal(joined.includes('[[kb-img:'), false)
    const detail = await env.service.getDocDetail(result.doc.id)
    assert.deepEqual(detail.assetRefs, [])
    assert.equal(detail.assets.length, 0)
  } finally {
    env.cleanup()
  }
})

test('data-URI images inside markdown comments are not materialized', async () => {
  const env = setup()
  try {
    const dataUrl = `data:image/png;base64,${Buffer.from(tinyPNG(71)).toString('base64')}`
    const content = `Visible start\n\n%% hidden image ![secret](${dataUrl}) %%\n\nvisible end`
    const result = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Comment Image',
      fileName: 'comment-image.md',
      content
    })
    assert.equal((await env.store.listChildAssets(result.doc.id)).length, 0)
    assert.equal((await env.store.listDocuments('kb1', { kind: 'image' })).length, 0)
    const chunks = await env.store.listChunks(result.doc.id)
    const joined = chunks.map((chunk) => chunk.content).join('\n')
    assert.ok(joined.includes(dataUrl), 'comment image markup must stay raw in chunks')
    assert.equal(joined.includes('[[kb-img:'), false)
    assert.equal(readdirSync(join(env.dir, 'blobs')).length, 1)
    const blob = new TextDecoder().decode(
      await env.store.readBlob((await env.store.getDocument(result.doc.id)).storage_id)
    )
    assert.equal(blob, content)
  } finally {
    env.cleanup()
  }
})

test('scanInlineImages and replaceInlineImages stay linear on 1MB unclosed brackets', () => {
  const huge = '![a'.repeat(350_000)
  assert.ok(huge.length >= 1_000_000)
  const scanStart = performance.now()
  assert.deepEqual(scanInlineImages(huge), [])
  const scanElapsed = performance.now() - scanStart
  assert.ok(scanElapsed < 1500, `inline scan took ${scanElapsed}ms`)
  const replaceStart = performance.now()
  let calls = 0
  assert.equal(replaceInlineImages(huge, () => { calls += 1; return 'id' }), huge)
  const replaceElapsed = performance.now() - replaceStart
  assert.ok(replaceElapsed < 1500, `inline replace took ${replaceElapsed}ms`)
  assert.equal(calls, 0)
})

// ---- ZIP import ------------------------------------------------------------

test('ingestZip imports attachments first, keeps zip source paths and reports updated entries', async () => {
  const env = setup()
  try {
    const png = tinyPNG(11)
    const zip = buildZip([
      { name: 'a.md', data: '# A\n\n![[pic.png]]\n\nhello zip' },
      { name: 'images/pic.png', data: png }
    ])
    const first = await env.service.ingestZip({ kbId: 'kb1', fileName: 'pack.zip', bytes: zip })
    assert.equal(first.total, 2)
    assert.equal(first.imported, 2)
    assert.equal(first.updated, 0)
    assert.equal(first.duplicate, 0)
    assert.deepEqual(first.entries.map((entry) => entry.path), ['a.md', 'images/pic.png'])
    const noteEntry = first.entries.find((entry) => entry.path === 'a.md')
    const imageEntry = first.entries.find((entry) => entry.path === 'images/pic.png')
    const imageRow = await env.store.getDocument(imageEntry.docId)
    const noteRow = await env.store.getDocument(noteEntry.docId)
    assert.equal(imageRow.source_path, 'images/pic.png')
    assert.equal(imageRow.folder_path, 'images')
    assert.equal(noteRow.source_path, 'a.md')
    assert.equal(noteRow.folder_path, '')
    const noteChunks = await env.store.listChunks(noteEntry.docId)
    assert.ok(noteChunks.some((chunk) => chunk.content.includes(`[[kb-img:${imageEntry.docId}]]`)))

    const skipped = await env.service.ingestZip({ kbId: 'kb1', fileName: 'pack.zip', bytes: zip })
    assert.equal(skipped.duplicate, 2)
    assert.equal(skipped.updated, 0)
    assert.equal(skipped.entries.find((entry) => entry.path === 'a.md').status, 'duplicate')

    const updated = await env.service.ingestZip({
      kbId: 'kb1',
      fileName: 'pack.zip',
      bytes: zip,
      onDuplicate: 'update'
    })
    assert.equal(updated.updated, 2)
    assert.equal(updated.duplicate, 0)
    assert.ok(updated.entries.every((entry) => entry.status === 'updated'))
    assert.deepEqual(updated.entries.map((entry) => entry.path), ['a.md', 'images/pic.png'])
  } finally {
    env.cleanup()
  }
})

// ---- Export service and route ---------------------------------------------

test('exportObsidian rewrites tokens, resolves relative refs, plans collisions and preserves frontmatter', async () => {
  const env = setup({
    kbs: [
      { id: 'kb1', name: 'KB1', description: '' },
      { id: 'kb2', name: 'KB2', description: '' }
    ]
  })
  try {
    const first = await env.service.ingestFile({
      kbId: 'kb1',
      fileName: 'same.png',
      bytes: tinyPNG(21),
      folderPath: 'notes/附件',
      description: 'first'
    })
    const second = await env.service.ingestFile({
      kbId: 'kb1',
      fileName: 'same.png',
      bytes: tinyPNG(22),
      folderPath: '附件',
      description: 'second'
    })
    const note = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Export Note',
      fileName: 'export.md',
      folderPath: 'notes',
      tags: ['explicit'],
      content: [
        '---',
        'tags: [fm-tag]',
        'aliases: [Alias One]',
        'date: 2026-03-04',
        'custom: keep-me',
        '---',
        '',
        '# Export Body',
        '',
        `Inline token [[kb-img:${first.doc.id}|300]] and ghost [[kb-img:ghost-id]].`,
        '',
        `Relative ![alt text](附件/same.png) and existing [[kb-img:${second.doc.id}|500x200]].`
      ].join('\n')
    })
    const result = await env.service.exportObsidian('kb1', note.doc.id, { readableKbs: ['kb1'] })
    assert.equal(result.status, 200)
    assert.equal(result.fileName, 'export.md')
    assert.match(result.markdown, /^---\n/)
    const parsed = parseObsidianFrontmatter(result.markdown)
    assert.equal(parsed.valid, true)
    assert.equal(parsed.entries.find((entry) => entry.key === 'title').value, 'Export Note')
    assert.equal(parsed.entries.find((entry) => entry.key === 'date').value, '2026-03-04')
    assert.equal(parsed.entries.find((entry) => entry.key === 'custom').value, 'keep-me')
    assert.equal(parsed.entries.find((entry) => entry.key === 'kb_id').value, 'kb1')
    assert.equal(parsed.entries.find((entry) => entry.key === 'doc_id').value, note.doc.id)
    assert.equal(parsed.entries.find((entry) => entry.key === 'folder_path').value, 'notes')
    assert.equal(parsed.entries.find((entry) => entry.key === 'source_path').value, '')
    assert.deepEqual(parsed.entries.find((entry) => entry.key === 'aliases').value, ['Alias One'])
    const tags = parsed.entries.find((entry) => entry.key === 'tags').value
    assert.ok(tags.includes('fm-tag') && tags.includes('explicit'))

    assert.ok(result.markdown.includes('![[附件/same.png|300]]'))
    assert.ok(result.markdown.includes(`![[附件/${second.doc.id.slice(0, 8)}-same.png|500x200]]`))
    assert.ok(result.markdown.includes('[[kb-img:ghost-id]]'))
    assert.ok(result.markdown.includes('![[附件/same.png|alt text]]'))
    assert.equal(result.attachments.length, 2)
    const paths = result.attachments.map((attachment) => attachment.path)
    assert.deepEqual(paths, [...paths].sort((left, right) => left.localeCompare(right)))
    assert.equal(new Set(result.attachments.map((attachment) => attachment.assetId)).size, 2)
    assert.ok(result.attachments.every((attachment) => attachment.kind === 'image' && attachment.url.startsWith('/api/kb/kb1/assets/')))

    // ACL and wrong kb / non-text are enforced.
    assert.deepEqual(await env.service.exportObsidian('kb1', note.doc.id, { readableKbs: ['kb2'] }), { status: 404 })
    assert.deepEqual(await env.service.exportObsidian('kb2', note.doc.id, { readableKbs: ['kb1', 'kb2'] }), { status: 404 })
    await assert.rejects(
      env.service.exportObsidian('kb1', first.doc.id, { readableKbs: ['kb1'] }),
      /only text documents/
    )
  } finally {
    env.cleanup()
  }
})

test('GET export route serves text with headers, download disposition, manifest, ACL 404 and non-text 400', async () => {
  const env = setup({
    kbs: [
      { id: 'kb1', name: 'KB1', description: '' },
      { id: 'kb2', name: 'KB2', description: '' }
    ]
  })
  try {
    const image = await env.service.ingestFile({ kbId: 'kb1', fileName: 'img.png', bytes: tinyPNG(31) })
    const note = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Route Export',
      fileName: 'route-export.md',
      content: '---\ntitle: Orig\n---\n\n# Body\n\ntext here'
    })
    const call = makeRouteHarness(env.service)
    const encode5987 = (name) => encodeURIComponent(name).replace(
      /[!'()*]/g,
      (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
    )

    const text = await call('GET', '/api/kb/:kbId/documents/:docId/export', {
      params: { kbId: 'kb1', docId: note.doc.id },
      query: { format: 'obsidian' }
    })
    assert.equal(text.error, undefined)
    assert.equal(text.res.status, 200)
    assert.match(text.res.headers.get('content-type') ?? '', /^text\/markdown;\s*charset=utf-8$/i)
    assert.equal(text.res.headers.get('cache-control'), 'private, no-store')
    assert.equal(text.res.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(text.res.headers.get('content-length'), String(text.res.body.byteLength))
    assert.ok((text.res.headers.get('content-disposition') ?? '').startsWith('inline; '))
    assert.ok(text.res.headers.get('content-disposition').includes(`filename*=UTF-8''${encode5987('route-export.md')}`))
    const decoded = new TextDecoder().decode(text.res.body)
    assert.match(decoded, /^---\n/)
    assert.ok(decoded.includes('text here'))

    const download = await call('GET', '/api/kb/:kbId/documents/:docId/export', {
      params: { kbId: 'kb1', docId: note.doc.id },
      query: { format: 'obsidian', download: '1' }
    })
    assert.ok((download.res.headers.get('content-disposition') ?? '').startsWith('attachment; '))

    const manifest = await call('GET', '/api/kb/:kbId/documents/:docId/export', {
      params: { kbId: 'kb1', docId: note.doc.id },
      query: { format: 'obsidian', manifest: '1' }
    })
    assert.equal(manifest.res.body.format, 'obsidian')
    assert.equal(manifest.res.body.fileName, 'route-export.md')
    assert.ok(Array.isArray(manifest.res.body.frontmatter))
    assert.ok(manifest.res.body.frontmatter.some((entry) => entry.key === 'title' && entry.value === 'Route Export'))
    assert.ok(Array.isArray(manifest.res.body.attachments))

    const acceptJson = await call('GET', '/api/kb/:kbId/documents/:docId/export', {
      params: { kbId: 'kb1', docId: note.doc.id },
      query: { format: 'obsidian' },
      headers: { accept: 'application/json' }
    })
    assert.equal(acceptJson.res.body.format, 'obsidian')

    const nonText = await call('GET', '/api/kb/:kbId/documents/:docId/export', {
      params: { kbId: 'kb1', docId: image.doc.id },
      query: { format: 'obsidian' }
    })
    assert.equal(nonText.error?.code, 'INVALID_ARGUMENT')
    const badFormat = await call('GET', '/api/kb/:kbId/documents/:docId/export', {
      params: { kbId: 'kb1', docId: note.doc.id },
      query: { format: 'zip' }
    })
    assert.equal(badFormat.error?.code, 'INVALID_ARGUMENT')
    const missing = await call('GET', '/api/kb/:kbId/documents/:docId/export', {
      params: { kbId: 'kb1', docId: 'missing' }
    })
    assert.equal(missing.error?.code, 'NOT_FOUND')
    const wrongKb = await call('GET', '/api/kb/:kbId/documents/:docId/export', {
      params: { kbId: 'kb2', docId: note.doc.id }
    })
    assert.equal(wrongKb.error?.code, 'NOT_FOUND')

    const scoped = makeRouteHarness(env.service, {
      level: 4,
      rules: [{
        id: 'kb2-only',
        match: { platform: 'webui' },
        readableKbs: ['kb2'],
        writableKbs: ['kb2'],
        manageableKbs: ['kb2']
      }]
    })
    const denied = await scoped('GET', '/api/kb/:kbId/documents/:docId/export', {
      params: { kbId: 'kb1', docId: note.doc.id },
      query: { format: 'obsidian' }
    })
    assert.equal(denied.error?.code, 'NOT_FOUND')
  } finally {
    env.cleanup()
  }
})

test('ingest routes validate and forward Obsidian-compat parameters', async () => {
  const env = setup()
  try {
    const call = makeRouteHarness(env.service)
    const text = await call('POST', '/api/kb/ingest/text', {
      body: {
        kbId: 'kb1',
        title: 'Route Text',
        content: '---\ntags: [fm]\n---\n\nbody',
        folderPath: 'notes',
        sourcePath: 'obsidian/route.md',
        onDuplicate: 'update',
        tags: ['explicit']
      }
    })
    assert.equal(text.error, undefined)
    assert.equal(text.res.body.doc.folderPath, 'notes')
    const row = await env.store.getDocument(text.res.body.doc.id)
    assert.equal(row.source_path, 'obsidian/route.md')
    assert.deepEqual(JSON.parse(row.meta_json).tags, ['explicit', 'fm'])

    const badText = await call('POST', '/api/kb/ingest/text', {
      body: { kbId: 'kb1', title: 'Bad', content: 'x', onDuplicate: 'replace' }
    })
    assert.equal(badText.error?.code, 'INVALID_ARGUMENT')

    const file = await call('POST', '/api/kb/ingest/file', {
      query: {
        kbId: 'kb1',
        fileName: 'upload.md',
        folderPath: 'docs',
        sourcePath: 'src/upload.md',
        onDuplicate: 'skip'
      },
      rawBody: encoder.encode('file body')
    })
    assert.equal(file.error, undefined)
    const fileRow = await env.store.getDocument(file.res.body.doc.id)
    assert.equal(fileRow.folder_path, 'docs')
    assert.equal(fileRow.source_path, 'src/upload.md')
    const badFile = await call('POST', '/api/kb/ingest/file', {
      query: { kbId: 'kb1', fileName: 'upload.md', onDuplicate: 'nope' },
      rawBody: encoder.encode('body')
    })
    assert.equal(badFile.error?.code, 'INVALID_ARGUMENT')

    const zip = buildZip([{ name: 'z.md', data: 'zip route body' }])
    const zipFirst = await call('POST', '/api/kb/ingest/zip', {
      query: { kbId: 'kb1', fileName: 'z.zip' },
      rawBody: zip
    })
    assert.equal(zipFirst.error, undefined)
    assert.equal(zipFirst.res.body.batch.entries[0].status, 'imported')
    const zipCall = await call('POST', '/api/kb/ingest/zip', {
      query: { kbId: 'kb1', fileName: 'z.zip', onDuplicate: 'update' },
      rawBody: zip
    })
    assert.equal(zipCall.error, undefined)
    assert.equal(zipCall.res.body.batch.entries[0].status, 'updated')
    assert.equal(zipCall.res.body.batch.updated, 1)
    const badZip = await call('POST', '/api/kb/ingest/zip', {
      query: { kbId: 'kb1', fileName: 'z.zip', onDuplicate: 'wrong' },
      rawBody: zip
    })
    assert.equal(badZip.error?.code, 'INVALID_ARGUMENT')

    const normalized = await call('POST', '/api/kb/ingest/text', {
      body: {
        kbId: 'kb1',
        title: 'Path Normalize',
        content: 'path normalize body',
        folderPath: 'a\\b',
        sourcePath: 'src\\normalized.md'
      }
    })
    assert.equal(normalized.error, undefined)
    const normalizedRow = await env.store.getDocument(normalized.res.body.doc.id)
    assert.equal(normalizedRow.folder_path, 'a/b')
    assert.equal(normalizedRow.source_path, 'src/normalized.md')

    for (const body of [
      { kbId: 'kb1', title: 'Bad Traversal', content: 'bad path text one', folderPath: '../evil' },
      { kbId: 'kb1', title: 'Bad Drive', content: 'bad path text two', folderPath: 'C:\\evil' },
      { kbId: 'kb1', title: 'Bad Source Traversal', content: 'bad path text three', sourcePath: '..\\evil\\note.md' },
      { kbId: 'kb1', title: 'Bad Source Drive', content: 'bad path text four', sourcePath: 'C:\\evil\\note.md' }
    ]) {
      const rejected = await call('POST', '/api/kb/ingest/text', { body })
      assert.equal(rejected.error?.code, 'INVALID_ARGUMENT', JSON.stringify(body))
    }
    for (const query of [
      { kbId: 'kb1', fileName: 'p.md', folderPath: '..\\evil' },
      { kbId: 'kb1', fileName: 'p.md', folderPath: 'C:\\evil' },
      { kbId: 'kb1', fileName: 'p.md', sourcePath: 'C:evil.md' }
    ]) {
      const rejected = await call('POST', '/api/kb/ingest/file', {
        query,
        rawBody: encoder.encode('path bad body')
      })
      assert.equal(rejected.error?.code, 'INVALID_ARGUMENT', JSON.stringify(query))
    }
    const badZipPath = await call('POST', '/api/kb/ingest/zip', {
      query: { kbId: 'kb1', fileName: 'z.zip', folderPath: '../evil' },
      rawBody: zip
    })
    assert.equal(badZipPath.error?.code, 'INVALID_ARGUMENT')

    for (const input of [
      { folderPath: '../evil' },
      { folderPath: 'C:\\evil' },
      { sourcePath: '..\\evil.md' },
      { sourcePath: 'C:\\evil.md' }
    ]) {
      await assert.rejects(
        env.service.ingestText({
          kbId: 'kb1',
          title: 'Service Bad Path',
          content: `service bad path ${JSON.stringify(input)}`,
          ...input
        }),
        (error) => error instanceof InvalidArgumentError,
        JSON.stringify(input)
      )
    }
  } finally {
    env.cleanup()
  }
})

test('audio Obsidian embeds resolve with the same priority and report audio assetRefs', async () => {
  const env = setup()
  try {
    const audioBytes = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00])
    const audio = await env.service.ingestFile({
      kbId: 'kb1',
      fileName: '录音.mp3',
      bytes: audioBytes,
      folderPath: 'notes/附件'
    })
    const image = await env.service.ingestFile({
      kbId: 'kb1',
      fileName: 'pic.png',
      bytes: tinyPNG(41),
      folderPath: 'notes/附件'
    })
    const rowsBefore = env.db.rows('kb_documents').length
    const blobsBefore = readdirSync(join(env.dir, 'blobs')).length
    const note = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Media Note',
      folderPath: 'notes',
      content: '# Media\n\n![[录音.mp3]]\n\n![[附件/录音.mp3|300]]\n\n![pic](附件/pic.png)\n\n![[missing.mp3]]'
    })
    const chunks = await env.store.listChunks(note.doc.id)
    const joined = chunks.map((chunk) => chunk.content).join('\n')
    assert.ok(joined.includes(`[[kb-img:${audio.doc.id}]]`))
    assert.ok(joined.includes(`[[kb-img:${audio.doc.id}|300]]`))
    assert.ok(joined.includes(`[[kb-img:${image.doc.id}|pic]]`))
    assert.ok(joined.includes('![[missing.mp3]]'))
    assert.equal(env.db.rows('kb_documents').length, rowsBefore + 1)
    assert.equal(readdirSync(join(env.dir, 'blobs')).length, blobsBefore + 1)
    const audioRow = await env.store.getDocument(audio.doc.id)
    assert.equal(audioRow.kind, 'audio')
    assert.equal(audioRow.parent_doc_id, null)
    assert.equal(audioRow.anchor_chunk_index, -1)
    const detail = await env.service.getDocDetail(note.doc.id)
    assert.equal(detail.assets.length, 0)
    const byId = new Map(detail.assetRefs.map((ref) => [ref.id, ref]))
    assert.equal(byId.get(audio.doc.id)?.kind, 'audio')
    assert.equal(byId.get(image.doc.id)?.kind, 'image')
    assert.deepEqual(detail.assetRefs.map((ref) => ref.id), [...detail.assetRefs.map((ref) => ref.id)].sort((a, b) => a.localeCompare(b)))
  } finally {
    env.cleanup()
  }
})

test('cold and warm anchor fusion never leaks another document child vision note', async () => {
  const env = setup()
  try {
    const png = tinyPNG(51)
    const docA = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Doc A',
      content: 'Alpha body',
      images: [{ base64: dataUri(png), caption: 'A image' }]
    })
    const childA = (await env.store.listChildAssets(docA.doc.id))[0]
    await env.service.updateMeta({ docId: childA.id, description: 'LEAKNOTE unique vision phrase' })
    const anchorBefore = (await env.store.getDocument(childA.id)).anchor_chunk_index
    const docB = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Doc B',
      content: `Beta body [[kb-img:${childA.id}]]`
    })
    assert.equal((await env.store.getDocument(childA.id)).anchor_chunk_index, anchorBefore)
    assert.equal((await env.store.getDocument(childA.id)).parent_doc_id, docA.doc.id)

    const warm = await env.service.search({ kbId: 'kb1', query: 'LEAKNOTE', mode: 'keyword', k: 8 })
    assert.ok(warm.hits.some((hit) => hit.docId === docA.doc.id))
    assert.equal(warm.hits.some((hit) => hit.docId === docB.doc.id), false)

    env.service.index.invalidateKb('kb1')
    const cold = await env.service.search({ kbId: 'kb1', query: 'LEAKNOTE', mode: 'keyword', k: 8 })
    assert.ok(cold.hits.some((hit) => hit.docId === docA.doc.id))
    assert.equal(cold.hits.some((hit) => hit.docId === docB.doc.id), false)
  } finally {
    env.cleanup()
  }
})

test('standalone asset vision fusion follows token references on warm and cold indexes', async () => {
  const env = setup()
  try {
    const image = await env.service.ingestFile({
      kbId: 'kb1',
      fileName: 'solo.png',
      bytes: tinyPNG(52),
      description: 'SOLONOTE standalone vision phrase'
    })
    const note = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Solo Note',
      content: `Body with token [[kb-img:${image.doc.id}|300]]`
    })
    const warm = await env.service.search({ kbId: 'kb1', query: 'SOLONOTE', mode: 'keyword', k: 8 })
    const warmHit = warm.hits.find((hit) => hit.docId === note.doc.id)
    assert.ok(warmHit !== undefined)
    assert.deepEqual(warmHit.assetIds, [image.doc.id])

    env.service.index.invalidateKb('kb1')
    const cold = await env.service.search({ kbId: 'kb1', query: 'SOLONOTE', mode: 'keyword', k: 8 })
    const coldHit = cold.hits.find((hit) => hit.docId === note.doc.id)
    assert.ok(coldHit !== undefined)
    assert.deepEqual(coldHit.assetIds, [image.doc.id])
  } finally {
    env.cleanup()
  }
})

test('assetRefs resolves existing assets before applying the 500 cap', async () => {
  const env = setup()
  try {
    const real = await env.service.ingestFile({ kbId: 'kb1', fileName: 'real.png', bytes: tinyPNG(61) })
    const ghosts = Array.from({ length: 600 }, (_, index) => `[[kb-img:a${String(index).padStart(4, '0')}]]`).join(' ')
    const note = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Ghosts',
      content: `${ghosts} real [[kb-img:${real.doc.id}|300]]`
    })
    const detail = await env.service.getDocDetail(note.doc.id)
    assert.ok(detail.assetRefs.some((ref) => ref.id === real.doc.id))
    assert.equal(detail.assetRefs.length, 1)
  } finally {
    env.cleanup()
  }
})

test('cold cache assetRefs batches media lookups instead of per-id getDocument', async () => {
  const env = setup()
  try {
    const real = await env.service.ingestFile({ kbId: 'kb1', fileName: 'batch.png', bytes: tinyPNG(62) })
    const ghosts = Array.from({ length: 600 }, (_, index) => `[[kb-img:g${String(index).padStart(4, '0')}]]`).join(' ')
    const note = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Cold Ghosts',
      content: `${ghosts} real [[kb-img:${real.doc.id}]]`
    })
    env.service.index.invalidateKb('kb1')
    const originalGetDocument = env.store.getDocument.bind(env.store)
    let getDocumentCalls = 0
    env.store.getDocument = async (...args) => {
      getDocumentCalls += 1
      return originalGetDocument(...args)
    }
    try {
      const detail = await env.service.getDocDetail(note.doc.id)
      assert.ok(detail.assetRefs.some((ref) => ref.id === real.doc.id))
      assert.equal(detail.assetRefs.length, 1)
      assert.ok(getDocumentCalls <= 2, `expected bounded getDocument calls, got ${getDocumentCalls}`)
    } finally {
      env.store.getDocument = originalGetDocument
    }
  } finally {
    env.cleanup()
  }
})

test('enrichment tags stay explicit while frontmatter tags remain removable', async () => {
  const env = setup()
  try {
    const disposeTagger = env.service.registerEnricher({
      id: 'tag-enricher',
      enrich() {
        return { tags: ['enr'] }
      }
    })
    const withFm = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Fm Enriched',
      content: '---\ntags: [fm]\n---\n\noriginal body'
    })
    await env.service.waitForEnrichments(withFm.doc.id)
    const meta = JSON.parse((await env.store.getDocument(withFm.doc.id)).meta_json)
    assert.deepEqual(meta.tags, ['enr', 'fm'])
    assert.deepEqual(meta.explicitTags, ['enr'])
    const edited = await env.service.updateDocContent({
      docId: withFm.doc.id,
      content: 'plain body after edit'
    })
    const editedMeta = JSON.parse(edited.meta_json)
    assert.deepEqual(editedMeta.tags, ['enr'])
    assert.deepEqual(editedMeta.explicitTags, ['enr'])
    disposeTagger()

    const disposeContent = env.service.registerEnricher({
      id: 'content-enricher',
      enrich() {
        return { content: '# Replaced\n\nreplaced body text', tags: ['enr2'] }
      }
    })
    const replaced = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Content Enriched',
      content: '---\ntags: [fm2]\n---\n\nbefore replace'
    })
    await env.service.waitForEnrichments(replaced.doc.id)
    const replacedMeta = JSON.parse((await env.store.getDocument(replaced.doc.id)).meta_json)
    assert.deepEqual(replacedMeta.explicitTags, ['enr2'])
    assert.equal(replacedMeta.tags.includes('fm2'), false)
    const withFm2 = await env.service.updateDocContent({
      docId: replaced.doc.id,
      content: '---\ntags: [fm3]\n---\n\nfm3 body'
    })
    assert.deepEqual(JSON.parse(withFm2.meta_json).tags, ['enr2', 'fm3'])
    const withoutFm = await env.service.updateDocContent({
      docId: replaced.doc.id,
      content: 'no frontmatter after replace'
    })
    const finalMeta = JSON.parse(withoutFm.meta_json)
    assert.deepEqual(finalMeta.tags, ['enr2'])
    assert.deepEqual(finalMeta.explicitTags, ['enr2'])
    disposeContent()
  } finally {
    env.cleanup()
  }
})

test('export manifest frontmatter is lossless for long paths, long titles and >64 entries', async () => {
  const env = setup()
  try {
    const frontmatterProps = Array.from({ length: 64 }, (_, index) => `p${String(index).padStart(2, '0')}: value${index}`).join('\n')
    const content = `---\n${frontmatterProps}\naliases: [Alias One]\n---\n\nbody export long`
    const longTitle = `Title ${'T'.repeat(450)}`
    const longSource = `${'s/'.repeat(700)}note.md`
    const note = await env.service.ingestText({
      kbId: 'kb1',
      title: longTitle,
      content,
      fileName: 'long.md',
      sourcePath: longSource,
      tags: ['explicit']
    })
    const result = await env.service.exportObsidian('kb1', note.doc.id, { readableKbs: ['kb1'] })
    assert.equal(result.status, 200)
    assert.ok(result.frontmatter.length > 64, `expected >64 entries, got ${result.frontmatter.length}`)
    const byKey = new Map(result.frontmatter.map((entry) => [entry.key, entry.value]))
    assert.equal(byKey.get('title'), longTitle)
    assert.equal(byKey.get('source_path'), longSource)
    assert.equal(byKey.get('kb_id'), 'kb1')
    assert.equal(byKey.get('doc_id'), note.doc.id)
    assert.equal(byKey.get('folder_path'), '')
    assert.equal(byKey.get('p00'), 'value0')
    assert.equal(byKey.get('p63'), 'value63')
    assert.deepEqual(byKey.get('aliases'), ['Alias One'])
    assert.equal(result.markdown.includes(longSource), true)

    const call = makeRouteHarness(env.service)
    const manifest = await call('GET', '/api/kb/:kbId/documents/:docId/export', {
      params: { kbId: 'kb1', docId: note.doc.id },
      query: { format: 'obsidian', manifest: '1' }
    })
    assert.equal(manifest.error, undefined)
    assert.equal(manifest.res.body.frontmatter.length, result.frontmatter.length)
    assert.deepEqual(manifest.res.body.frontmatter, result.frontmatter)
    const manifestKeys = new Map(manifest.res.body.frontmatter.map((entry) => [entry.key, entry.value]))
    assert.equal(manifestKeys.get('source_path'), longSource)
    assert.equal(manifestKeys.get('title'), longTitle)
  } finally {
    env.cleanup()
  }
})

test('getDocDetail with no image tokens does not trigger full KB asset scans', async () => {
  const env = setup()
  try {
    const note = await env.service.ingestText({
      kbId: 'kb1',
      title: 'Plain',
      content: 'plain body without media tokens'
    })
    const originalListDocuments = env.store.listDocuments.bind(env.store)
    let listDocumentCalls = 0
    env.store.listDocuments = async (...args) => {
      listDocumentCalls += 1
      return originalListDocuments(...args)
    }
    try {
      const detail = await env.service.getDocDetail(note.doc.id)
      assert.deepEqual(detail.assetRefs, [])
      assert.equal(listDocumentCalls, 0)
    } finally {
      env.store.listDocuments = originalListDocuments
    }
  } finally {
    env.cleanup()
  }
})
