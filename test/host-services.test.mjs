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
  assert.equal(getHostStorage(makeCtx({ chatluna_storage: storage })), storage)
})

test('bindEmbed prefers ctx.chatluna.embed and falls back to typed ctx.ai.embed', async () => {
  const primaryCalls = []
  const primaryCtx = makeCtx({
    chatluna: {
      async embed(values, options) {
        primaryCalls.push({ values, options })
        return { embeddings: [[1, 2]] }
      }
    }
  })
  const primary = bindEmbed(primaryCtx, 'default-model')
  assert.deepEqual(await primary(['a'], ' override-model '), [[1, 2]])
  assert.deepEqual(primaryCalls, [{ values: ['a'], options: { model: 'override-model' } }])

  const fallbackLog = []
  const ai = {
    embed(address) {
      fallbackLog.push(['embed', address])
      return {
        async bind(options) {
          fallbackLog.push(['bind', options])
          return {
            async call(params) {
              fallbackLog.push(['call', params])
              return { embeddings: [[3, 4]] }
            }
          }
        }
      }
    }
  }
  const fallback = bindEmbed(makeCtx({ chatluna: {}, ai }), '@embed')
  assert.deepEqual(await fallback(['x', 'y']), [[3, 4]])
  assert.deepEqual(fallbackLog, [
    ['embed', '@embed'],
    ['bind', { timeout: { total: 30_000 } }],
    ['call', { values: ['x', 'y'] }]
  ])

  const missingChatluna = bindEmbed(makeCtx({ ai }), 'm1')
  assert.deepEqual(await missingChatluna(['z']), [[3, 4]])

  await assert.rejects(
    bindEmbed(makeCtx({}), '@embed')(['x']),
    /chatluna embed service unavailable/
  )
  await assert.rejects(
    bindEmbed(makeCtx({ chatluna: {} }), '@embed')(['x']),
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

test('bindRerank prefers ctx.chatluna.rerank and falls back to typed ctx.ai.rerank', async () => {
  const acceptSignal = new AbortController().signal
  const primaryCalls = []
  const primary = bindRerank(
    makeCtx({
      chatluna: {
        async rerank(query, docs, options) {
          primaryCalls.push({ query, docs, options })
          return { scores: docs.map(() => 1) }
        }
      }
    })
  )
  assert.deepEqual(
    await primary('q', ['a', 'b'], { model: 'm', topN: 2, signal: acceptSignal }),
    { scores: [1, 1] }
  )
  assert.deepEqual(primaryCalls, [
    { query: 'q', docs: ['a', 'b'], options: { model: 'm', topN: 2, signal: acceptSignal } }
  ])

  const fallbackLog = []
  const ai = {
    rerank(address) {
      fallbackLog.push(['rerank', address])
      return {
        async bind(options) {
          fallbackLog.push(['bind', options])
          return {
            async call(params) {
              fallbackLog.push(['call', params])
              return { scores: [0.5, 0.2] }
            }
          }
        }
      }
    }
  }
  const fallback = bindRerank(makeCtx({ ai }))
  assert.deepEqual(
    await fallback('q', ['a', 'b'], { model: 'r2', topN: 2, signal: acceptSignal }),
    { scores: [0.5, 0.2] }
  )
  assert.deepEqual(fallbackLog, [
    ['rerank', 'r2'],
    ['bind', { signal: acceptSignal }],
    ['call', { query: 'q', documents: ['a', 'b'], topN: 2 }]
  ])

  await assert.rejects(
    bindRerank(makeCtx({ chatluna: {} }))('q', ['a'], { model: '', topN: 1, signal: acceptSignal }),
    (error) => error.name === 'NoModelError' && error.code === 'NO_MODEL'
  )
  await assert.rejects(
    bindRerank(makeCtx({}))('q', ['a'], { model: '', topN: 1, signal: acceptSignal }),
    (error) => error.name === 'NoModelError' && error.code === 'NO_MODEL' && /service unavailable/u.test(error.message)
  )
})

test('bindListen prefers ctx.chatluna.listen and falls back to typed ctx.ai.listen with base64 audio', async () => {
  const wav = new Uint8Array([1, 2, 3, 4])
  const primaryCalls = []
  const primary = bindListen(
    makeCtx({
      chatluna: {
        async listen(buffer, options) {
          primaryCalls.push({ buffer, options })
          return { text: 'primary transcript' }
        }
      }
    })
  )
  assert.deepEqual(
    await primary({ bytes: wav, mimeType: 'audio/wav', fileName: 'a.wav', model: '' }),
    { text: 'primary transcript', model: '@listen' }
  )
  assert.equal(Buffer.isBuffer(primaryCalls[0].buffer), true)
  assert.deepEqual(primaryCalls[0].buffer, Buffer.from(wav))
  assert.deepEqual(primaryCalls[0].options, {
    mimeType: 'audio/wav',
    model: '@listen',
    timeout: { total: 120_000 }
  })

  const fallbackLog = []
  const ai = {
    listen(address) {
      fallbackLog.push(['listen', address])
      return {
        async bind(options) {
          fallbackLog.push(['bind', options])
          return {
            async call(params) {
              fallbackLog.push(['call', params])
              return { text: 'fallback transcript' }
            }
          }
        }
      }
    }
  }
  const controller = new AbortController()
  const fallback = bindListen(makeCtx({ ai }))
  assert.deepEqual(
    await fallback({
      bytes: wav,
      mimeType: 'audio/wav',
      fileName: 'a.wav',
      model: ' l1 ',
      signal: controller.signal
    }),
    { text: 'fallback transcript', model: 'l1' }
  )
  assert.deepEqual(fallbackLog, [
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

  await assert.rejects(
    bindListen(makeCtx({}))({ bytes: wav, mimeType: 'audio/wav', fileName: 'a.wav', model: '' }),
    /chatluna listen service unavailable/
  )
  await assert.rejects(
    bindListen(makeCtx({ chatluna: {} }))({ bytes: wav, mimeType: 'audio/wav', fileName: 'a.wav', model: '' }),
    /chatluna listen verb unavailable/
  )
})

test('bindVision prefers ctx.chatluna.chat and falls back to typed ctx.ai.chat when chatluna is missing', async () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
  const req = {
    bytes: png,
    mimeType: 'image/png',
    fileName: 'bind.png',
    model: '',
    prompt: 'describe'
  }
  const primaryCalls = []
  const primary = bindVision(
    makeCtx({
      chatluna: {
        chat(options) {
          primaryCalls.push(options)
          return { text: 'primary vision' }
        }
      }
    })
  )
  assert.deepEqual(await primary(req), { text: 'primary vision', model: '@vision' })
  assert.equal(primaryCalls[0].model, '@vision')
  assert.equal(primaryCalls[0].timeout.total, 45_000)
  assert.equal(primaryCalls[0].cache, false)

  const fallbackLog = []
  const ai = {
    chat(address) {
      fallbackLog.push(['chat', address])
      return {
        async bind(options) {
          fallbackLog.push(['bind', options])
          return {
            call(params) {
              fallbackLog.push(['call', params])
              return (async function* () {
                yield { type: 'block-end', block: { type: 'text', text: 'fallback vision' } }
              })()
            }
          }
        }
      }
    }
  }
  const fallback = bindVision(makeCtx({ ai }))
  assert.deepEqual(await fallback(req), { text: 'fallback vision', model: '@vision' })
  assert.equal(fallbackLog[0][0], 'chat')
  assert.equal(fallbackLog[0][1], '@vision')
  assert.deepEqual(fallbackLog[1], ['bind', { timeout: { total: 45_000 } }])
  assert.equal(fallbackLog[2][0], 'call')
  assert.equal(fallbackLog[2][1].messages[0].content[0].text, 'describe')
  assert.equal(
    fallbackLog[2][1].messages[0].content[1].data.data,
    Buffer.from(png).toString('base64')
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
  const vector = bindVector(makeCtx({ vector: service }))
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
      vector: {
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
