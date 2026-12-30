import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

const SCHEMA_STUB = `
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
const schemaUrl = `data:text/javascript;base64,${Buffer.from(SCHEMA_STUB).toString('base64')}`
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@chatluna/schema') return { url: schemaUrl, shortCircuit: true }
    return nextResolve(specifier, context)
  }
})

const { bindEmbed, bindRerank, bindVector } = await import('../src/http/chatluna-runtime.ts')
const { bindListen, bindVision } = await import('../src/infra/multimodal.ts')
const { attachMediaContent, chatContentOf } = await import('../src/tools/media.ts')
const { getHostAi, getHostChatLuna, getHostStorage, resolveHostService } = await import(
  '../src/infra/host-services.ts'
)

function makeCtx(values = {}) {
  return {
    ...values,
    get(name) {
      return values[name]
    }
  }
}

test('host service resolvers tolerate ctx.get throws, non-object values and missing context', () => {
  const throwing = {
    get() {
      throw new Error('host service lookup exploded')
    }
  }
  assert.equal(getHostChatLuna(throwing), undefined)
  assert.equal(getHostAi(throwing), undefined)
  assert.equal(getHostStorage(throwing), undefined)
  assert.equal(getHostAi({ get: () => 42 }), undefined)
  assert.equal(resolveHostService(undefined, 'ai', () => true), undefined)

  const ai = { caps() { return {} } }
  assert.equal(getHostAi(makeCtx({ ai })), ai)
  const storage = { createTempFile() {} }
  assert.equal(getHostStorage(makeCtx({ 'chatluna:storage': storage })), storage)
  assert.equal(getHostChatLuna(makeCtx({ chatluna: {} })), undefined)
  assert.equal(getHostChatLuna(makeCtx({ 'chatluna:embed': () => {} }))?.embed !== undefined, true)
})

test('getHostChatLuna resolves Cordis namespace verbs and calling-throws accessors', () => {
  const namespace = {
    mark: 0,
    chat(options) {
      this.mark += 1
      return { options, mark: this.mark }
    }
  }
  const ctx = {
    get() {
      throw new Error('namespace accessor unsupported')
    },
    chatluna: namespace
  }
  const chatluna = getHostChatLuna(ctx)
  assert.ok(chatluna !== undefined)
  assert.deepEqual(chatluna.chat?.({ model: '@vision' }), { options: { model: '@vision' }, mark: 1 })
  assert.equal(namespace.mark, 1)
  assert.equal(chatluna.embed, undefined)

  const throwingCtx = {
    get() {
      throw new Error('boom')
    },
    get chatluna() {
      throw new Error('missing namespace')
    }
  }
  assert.equal(getHostChatLuna(throwingCtx), undefined)
})

test('bindEmbed prefers typed ctx.ai.embed and falls back to ctx.chatluna.embed verb', async () => {
  const primaryLog = []
  const ai = {
    embed(address) {
      primaryLog.push(['embed', address])
      return {
        async bind(options) {
          primaryLog.push(['bind', options])
          return {
            async call(params) {
              primaryLog.push(['call', params])
              return { embeddings: [[3, 4]] }
            }
          }
        }
      }
    }
  }
  const primary = bindEmbed(makeCtx({ ai }), 'default-model')
  assert.deepEqual(await primary(['a'], ' override-model '), [[3, 4]])
  assert.deepEqual(primaryLog, [
    ['embed', 'override-model'],
    ['bind', { timeout: { total: 30_000 } }],
    ['call', { values: ['a'] }]
  ])

  const verbCalls = []
  const verbCtx = makeCtx({
    chatluna: {
      async embed(values, options) {
        verbCalls.push({ values, options })
        return { embeddings: [[1, 2]] }
      }
    }
  })
  const verbFallback = bindEmbed(verbCtx, '@embed')
  assert.deepEqual(await verbFallback(['x', 'y']), [[1, 2]])
  assert.deepEqual(verbCalls, [{ values: ['x', 'y'], options: { model: '@embed' } }])

  const verbOnly = bindEmbed(
    makeCtx({
      chatluna: {
        async embed(values, options) {
          verbCalls.push({ values, options })
          return { embeddings: [[5, 6]] }
        }
      }
    }),
    'm1'
  )
  assert.deepEqual(await verbOnly(['z']), [[5, 6]])

  await assert.rejects(
    bindEmbed(makeCtx({}), '@embed')(['x']),
    /chatluna embed service unavailable/
  )
  await assert.rejects(
    bindEmbed(makeCtx({ chatluna: { rerank() {} } }), '@embed')(['x']),
    /chatluna embed verb unavailable/
  )
  const invalidAi = {
    embed: () => ({
      bind: () => ({
        call: async () => ({ embeddings: [[Number.NaN]] })
      })
    })
  }
  await assert.rejects(
    bindEmbed(makeCtx({ chatluna: {}, ai: invalidAi }), '@embed')(['x']),
    /embedding must contain finite numbers/
  )
})

test('bindRerank prefers typed ctx.ai.rerank and falls back to ctx.chatluna.rerank verb', async () => {
  const acceptSignal = new AbortController().signal
  const primaryLog = []
  const ai = {
    rerank(address) {
      primaryLog.push(['rerank', address])
      return {
        async bind(options) {
          primaryLog.push(['bind', options])
          return {
            async call(params) {
              primaryLog.push(['call', params])
              return { scores: [0.5, 0.2] }
            }
          }
        }
      }
    }
  }
  const primary = bindRerank(makeCtx({ ai }))
  assert.deepEqual(
    await primary('q', ['a', 'b'], { model: 'r2', topN: 2, signal: acceptSignal }),
    { scores: [0.5, 0.2] }
  )
  assert.deepEqual(primaryLog, [
    ['rerank', 'r2'],
    ['bind', { signal: acceptSignal }],
    ['call', { query: 'q', documents: ['a', 'b'], topN: 2 }]
  ])

  const verbCalls = []
  const verbOnly = bindRerank(
    makeCtx({
      chatluna: {
        async rerank(query, docs, options) {
          verbCalls.push({ query, docs, options })
          return { scores: docs.map(() => 1) }
        }
      }
    })
  )
  assert.deepEqual(
    await verbOnly('q', ['a', 'b'], { model: 'm', topN: 2, signal: acceptSignal }),
    { scores: [1, 1] }
  )
  assert.deepEqual(verbCalls, [
    { query: 'q', docs: ['a', 'b'], options: { model: 'm', topN: 2, signal: acceptSignal } }
  ])

  await assert.rejects(
    bindRerank(makeCtx({ chatluna: { embed() {} } }))('q', ['a'], { model: '', topN: 1, signal: acceptSignal }),
    (error) => error.name === 'NoModelError' && error.code === 'NO_MODEL' && /verb unavailable/u.test(error.message)
  )
  await assert.rejects(
    bindRerank(makeCtx({}))('q', ['a'], { model: '', topN: 1, signal: acceptSignal }),
    (error) => error.name === 'NoModelError' && error.code === 'NO_MODEL' && /service unavailable/u.test(error.message)
  )
})

test('bindListen prefers typed ctx.ai.listen with base64 audio and falls back to ctx.chatluna.listen verb', async () => {
  const wav = new Uint8Array([1, 2, 3, 4])
  const primaryLog = []
  const ai = {
    listen(address) {
      primaryLog.push(['listen', address])
      return {
        async bind(options) {
          primaryLog.push(['bind', options])
          return {
            async call(params) {
              primaryLog.push(['call', params])
              return { text: 'primary transcript' }
            }
          }
        }
      }
    }
  }
  const controller = new AbortController()
  const primary = bindListen(makeCtx({ ai }))
  assert.deepEqual(
    await primary({
      bytes: wav,
      mimeType: 'audio/wav',
      fileName: 'a.wav',
      model: ' l1 ',
      signal: controller.signal
    }),
    { text: 'primary transcript', model: 'l1' }
  )
  assert.deepEqual(primaryLog, [
    ['listen', 'l1'],
    ['bind', { signal: controller.signal, timeout: { total: 120_000 } }],
    [
      'call',
      {
        audio: {
          type: 'file',
          mediaType: 'audio/wav',
          data: { type: 'data', data: Buffer.from(wav).toString('base64') }
        }
      }
    ]
  ])

  const verbCalls = []
  const verbOnly = bindListen(
    makeCtx({
      chatluna: {
        async listen(buffer, options) {
          verbCalls.push({ buffer, options })
          return { text: 'verb transcript' }
        }
      }
    })
  )
  assert.deepEqual(
    await verbOnly({ bytes: wav, mimeType: 'audio/wav', fileName: 'a.wav', model: '' }),
    { text: 'verb transcript', model: '@listen' }
  )
  assert.equal(Buffer.isBuffer(verbCalls[0].buffer), true)
  assert.deepEqual(verbCalls[0].buffer, Buffer.from(wav))
  assert.deepEqual(verbCalls[0].options, {
    mimeType: 'audio/wav',
    model: '@listen',
    timeout: { total: 120_000 }
  })

  await assert.rejects(
    bindListen(makeCtx({}))({ bytes: wav, mimeType: 'audio/wav', fileName: 'a.wav', model: '' }),
    /chatluna listen service unavailable/
  )
  await assert.rejects(
    bindListen(makeCtx({ chatluna: { chat() {} } }))({ bytes: wav, mimeType: 'audio/wav', fileName: 'a.wav', model: '' }),
    /chatluna listen verb unavailable/
  )
})

test('bindVision prefers typed ctx.ai.chat and falls back to ctx.chatluna.chat verb', async () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
  const req = {
    bytes: png,
    mimeType: 'image/png',
    fileName: 'bind.png',
    model: '',
    prompt: 'describe'
  }
  const primaryLog = []
  const ai = {
    chat(address) {
      primaryLog.push(['chat', address])
      return {
        async bind(options) {
          primaryLog.push(['bind', options])
          return {
            call(params) {
              primaryLog.push(['call', params])
              return (async function* () {
                yield { type: 'block-end', block: { type: 'text', text: 'fallback vision' } }
              })()
            }
          }
        }
      }
    }
  }
  const primary = bindVision(makeCtx({ ai }))
  assert.deepEqual(await primary(req), { text: 'fallback vision', model: '@vision' })
  assert.equal(primaryLog[0][0], 'chat')
  assert.equal(primaryLog[0][1], '@vision')
  assert.deepEqual(primaryLog[1], ['bind', { timeout: { total: 45_000 } }])
  assert.equal(primaryLog[2][0], 'call')
  assert.equal(primaryLog[2][1].messages[0].content[0].text, 'describe')
  assert.equal(
    primaryLog[2][1].messages[0].content[1].data.data,
    Buffer.from(png).toString('base64')
  )

  const verbCalls = []
  const verbOnly = bindVision(
    makeCtx({
      chatluna: {
        chat(options) {
          verbCalls.push(options)
          return { text: 'verb vision' }
        }
      }
    })
  )
  assert.deepEqual(await verbOnly(req), { text: 'verb vision', model: '@vision' })
  assert.equal(verbCalls[0].model, '@vision')
  assert.equal(verbCalls[0].timeout.total, 45_000)
  assert.equal(verbCalls[0].cache, false)

  await assert.rejects(
    bindVision(makeCtx({ chatluna: { embed() {} } }))(req),
    /chatluna vision model unavailable/
  )
  await assert.rejects(
    bindVision(makeCtx({}))(req),
    /chatluna vision service unavailable/
  )
})

test('bindVector resolves typed VectorService capabilities and preserves method receivers', async () => {
  const calls = []
  const backend = {
    name: 'typed-store',
    async upsert(ns, items) {
      calls.push(['backend-upsert', ns, items.length])
    },
    async search(ns, _embedding, options) {
      calls.push(['backend-search', ns, options])
      return []
    },
    async remove() {},
    async clear() {},
    async dispose() {},
    async count(ns) {
      return ns === 'kb1' ? 2 : 0
    },
    async stats(_ns, options) {
      return { count: 2, exists: true, exact: options?.live !== true }
    },
    async namespaces() {
      return ['kb1', 42]
    },
    async upsertFulltext(ns, items) {
      calls.push(['backend-ft-upsert', ns, items.length])
    },
    async searchFulltext(ns, query) {
      calls.push(['backend-ft-search', ns, query])
      return [{ id: 'c1', score: 1 }]
    },
    async flush(ns) {
      return ns === 'kb1'
    },
    async compact(ns) {
      return ns === 'kb1'
    }
  }
  const service = {
    backend,
    async upsert(ns, items) {
      assert.equal(this, service)
      calls.push(['upsert', ns, items.length])
    },
    async search(ns, _embedding, options) {
      assert.equal(this, service)
      calls.push(['search', ns, options])
      return [{ id: 'c1', score: 0.5 }]
    },
    async remove() {
      assert.equal(this, service)
    },
    async clear() {
      assert.equal(this, service)
    },
    async count(ns) {
      assert.equal(this, service)
      return backend.count(ns)
    },
    async stats(ns, options) {
      assert.equal(this, service)
      return backend.stats(ns, options)
    },
    async namespaces() {
      assert.equal(this, service)
      return backend.namespaces()
    },
    async upsertFulltext(ns, items) {
      assert.equal(this, service)
      return backend.upsertFulltext(ns, items)
    },
    async searchFulltext(ns, query, options) {
      assert.equal(this, service)
      return backend.searchFulltext(ns, query, options)
    },
    async flush(ns) {
      assert.equal(this, service)
      return backend.flush(ns)
    },
    async compact(ns) {
      assert.equal(this, service)
      return backend.compact(ns)
    }
  }
  const vector = bindVector(makeCtx({ 'chatluna:vector': service }))
  assert.equal(vector.name, 'typed-store')
  assert.equal(vector.supportsNativeFulltext, true)
  assert.equal(vector.supportsNativeStats, true)
  assert.equal(vector.supportsStructuredFilter, true)
  await vector.upsert('kb1', [{ id: 'v1', embedding: [1, 0] }])
  assert.deepEqual(await vector.search('kb1', [1, 0], { topK: 5 }), [{ id: 'c1', score: 0.5 }])
  assert.equal(await vector.count('kb1'), 2)
  assert.deepEqual(await vector.stats('kb1', { live: true }), { count: 2, exists: true, exact: false })
  assert.deepEqual(await vector.namespaces(), ['kb1'])
  await vector.upsertFulltext('kb1', [{ id: 'c1', text: 'hi' }])
  assert.deepEqual(await vector.searchFulltext('kb1', 'hi'), [{ id: 'c1', score: 1 }])
  assert.equal(await vector.flush('kb1'), true)
  assert.equal(await vector.compact('kb1'), true)
  assert.ok(calls.some((entry) => entry[0] === 'search'))

  const bare = bindVector(
    makeCtx({
      'chatluna:vector': {
        backend: { name: 'bare', upsert() {}, search() {}, remove() {}, clear() {}, dispose() {} },
        upsert() {},
        async search() {
          return []
        },
        remove() {},
        clear() {}
      }
    })
  )
  assert.equal(bare.name, 'bare')
  assert.equal(bare.supportsNativeFulltext, false)
  assert.equal(bare.supportsNativeStats, false)
  assert.equal(await bare.count('x'), 0)
  assert.equal(await bare.flush('x'), false)

  const missing = bindVector(makeCtx({}))
  await assert.rejects(missing.upsert('x', []), /vector service unavailable/)
  assert.deepEqual(await missing.search('x', []), [])
})

test('ChatFileBlock.alt is emitted for images and roundtrips safely through chatContentOf', () => {
  const blocks = attachMediaContent({ ok: true }, [
    {
      mediaRef: 'storage://a',
      filename: 'a.png',
      mediaType: 'image/png',
      fileSize: 12,
      kind: 'image',
      alt: 'Caption alt'
    },
    {
      mediaRef: 'storage://b',
      filename: 'b.png',
      mediaType: 'image/png',
      fileSize: 13,
      kind: 'image'
    }
  ])
  assert.ok(Array.isArray(blocks))
  assert.equal(blocks.length, 3)
  assert.equal(blocks[1].alt, 'Caption alt')
  assert.equal(Object.hasOwn(blocks[2], 'alt'), false)
  assert.deepEqual(chatContentOf({ content: JSON.parse(JSON.stringify(blocks)) }), blocks)

  const passthrough = chatContentOf({
    content: [
      { type: 'file', mediaType: 'image/png', alt: '   ', data: { type: 'reference', reference: 'storage://c' } },
      { type: 'file', mediaType: 'image/png', alt: 7, data: { type: 'reference', reference: 'storage://d' } },
      { type: 'file', mediaType: 'image/png', alt: 'kept', data: { type: 'reference', reference: 'storage://e' } }
    ]
  })
  assert.equal(Object.hasOwn(passthrough[0], 'alt'), false)
  assert.equal(Object.hasOwn(passthrough[1], 'alt'), false)
  assert.equal(passthrough[2].alt, 'kept')
})
