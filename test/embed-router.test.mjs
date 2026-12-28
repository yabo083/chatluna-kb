import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  EG2_API_KEY_MASK,
  EG2_DEFAULT_DIMENSIONS,
  EG2_DEFAULT_HEALTH_TIMEOUT_MS,
  EG2_DEFAULT_REQUEST_TIMEOUT_MS,
  EG2_MAX_HEALTH_TIMEOUT_MS,
  Eg2EmbedError,
  Eg2EmbedRouter,
  formatEg2DocumentText,
  formatEg2QueryText
} from '../src/runtime/embed-router.ts'
import { KB_SETTINGS_DEFAULTS } from '../src/types.ts'
import { KbService } from '../src/service.ts'
import { KbStore } from '../src/runtime/store.ts'
import { InvalidArgumentError } from '../src/infra/policy/acl.ts'

const A_URL = 'http://node-a.test'
const B_URL = 'http://node-b.test'
const API_KEY = 'super-secret-eg2-key'
const DIM = 768

function basisVector(index, dim = DIM) {
  const vector = new Array(dim).fill(0)
  vector[index % dim] = 1
  return vector
}

function vectorWith(values, dim = DIM) {
  const vector = new Array(dim).fill(0)
  for (const [index, value] of values) vector[index] = value
  return vector
}

function norm(vector) {
  let total = 0
  for (const value of vector) total += value * value
  return Math.sqrt(total)
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

function fakeJsonResponse(value, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => value
  }
}

function abortError() {
  return new DOMException('The operation was aborted', 'AbortError')
}

function hangUntilAbort(signal) {
  return new Promise((_, reject) => {
    const onAbort = () => reject(abortError())
    if (signal?.aborted === true) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function defaultEmbedResponse(call) {
  const inputs = Array.isArray(call.body?.input) ? call.body.input : []
  return jsonResponse({
    data: inputs.map((_, index) => ({ index, embedding: basisVector(index) }))
  })
}

function createMockFetch(initial = {}) {
  const calls = []
  const state = {
    nodeA: { health: 'ok', embed: undefined, ...(initial.nodeA ?? {}) },
    nodeB: { health: 'ok', embed: undefined, ...(initial.nodeB ?? {}) }
  }
  async function fetchImpl(input, init = {}) {
    const url = String(input)
    const method = (init.method ?? 'GET').toUpperCase()
    const headers = {}
    if (init.headers && typeof init.headers === 'object') {
      for (const [key, value] of Object.entries(init.headers)) headers[key.toLowerCase()] = String(value)
    }
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    const call = { url, method, headers, body, signal: init.signal }
    calls.push(call)

    let server
    if (url.startsWith('http://node-a.test') || url.startsWith('http://node-a2.test') || url.startsWith('http://eg2-a.test')) {
      server = state.nodeA
    } else if (url.startsWith('http://node-b.test') || url.startsWith('http://node-b2.test') || url.startsWith('http://eg2-b.test')) {
      server = state.nodeB
    } else {
      throw new Error(`unexpected request URL: ${url}`)
    }

    if (url.endsWith('/health')) {
      const health = server.health
      if (health === 'ok') return jsonResponse({ status: 'ok' })
      if (health === 'fail') throw new Error('connect ECONNREFUSED')
      if (health === 'http500') return jsonResponse({ error: 'down' }, 500)
      if (health === 'hang') return hangUntilAbort(call.signal)
      if (typeof health === 'function') return health(call)
      throw new Error(`unknown health behavior: ${String(health)}`)
    }
    if (url.endsWith('/v1/embeddings')) {
      const embed = server.embed
      if (embed === undefined) return defaultEmbedResponse(call)
      if (embed === 'hang') return hangUntilAbort(call.signal)
      if (embed === 'network') throw new Error('socket hang up')
      if (typeof embed === 'function') return embed(call)
      throw new Error(`unknown embed behavior: ${String(embed)}`)
    }
    throw new Error(`unexpected path: ${url}`)
  }
  return { calls, state, fetchImpl }
}

async function waitFor(check, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (check()) return
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function media(bytes = [1, 2, 3, 4], mime = 'image/png') {
  return { bytes: new Uint8Array(bytes), mime }
}

function baseRouterOptions(overrides = {}) {
  return {
    textUrl: A_URL,
    multimodalUrl: B_URL,
    dimensions: 768,
    probeIntervalMs: 0,
    ...overrides
  }
}

test('prompt templates are literal and idempotent; pure media carries no text prefix', async () => {
  assert.equal(formatEg2QueryText('红色苹果'), 'task: search result | query: 红色苹果')
  assert.equal(formatEg2QueryText(formatEg2QueryText('红色苹果')), 'task: search result | query: 红色苹果')
  assert.equal(formatEg2DocumentText('chunk body'), 'title: none | text: chunk body')
  assert.equal(formatEg2DocumentText('chunk body', '   '), 'title: none | text: chunk body')
  assert.equal(formatEg2DocumentText('chunk body', '  My Title  '), 'title: My Title | text: chunk body')
  assert.equal(formatEg2DocumentText(formatEg2DocumentText('chunk body', 'My Title'), 'My Title'), 'title: My Title | text: chunk body')

  const mock = createMockFetch()
  const router = new Eg2EmbedRouter(baseRouterOptions({ fetchImpl: mock.fetchImpl }))
  try {
    await router.embedMultimodal({ image: media([1, 2, 3, 4], 'image/png'), title: 'Ignored Title' })
    await router.embedMultimodal({ audio: media([5, 6], 'audio/wav') })
    await router.embedMultimodal({
      text: 'caption',
      title: 'Photo',
      image: media([9, 8, 7], 'image/jpeg')
    })
    await router.embedMultimodal({ text: 'clip', title: 'Clip', audio: media([3, 3], 'audio/wav') })
    const embeds = mock.calls.filter((call) => call.url.endsWith('/v1/embeddings') && call.method === 'POST')
    assert.equal(embeds.length, 4)
    assert.deepEqual(embeds[0].body, {
      input: [{ image: `data:image/png;base64,${Buffer.from([1, 2, 3, 4]).toString('base64')}` }]
    })
    assert.deepEqual(embeds[1].body, {
      input: [{ audio: `data:audio/wav;base64,${Buffer.from([5, 6]).toString('base64')}` }]
    })
    assert.deepEqual(embeds[2].body, {
      input: [{
        text: 'title: Photo | text: caption',
        image: `data:image/jpeg;base64,${Buffer.from([9, 8, 7]).toString('base64')}`
      }]
    })
    assert.deepEqual(embeds[3].body, {
      input: [{
        text: 'title: Clip | text: clip',
        audio: `data:audio/wav;base64,${Buffer.from([3, 3]).toString('base64')}`
      }]
    })
  } finally {
    router.dispose()
  }
})

test('routing matrix: queries prefer Node A, documents prefer Node B with fallback, request bodies and headers', async () => {
  const mock = createMockFetch()
  const router = new Eg2EmbedRouter(baseRouterOptions({
    fetchImpl: mock.fetchImpl,
    apiKey: API_KEY
  }))
  try {
    const queryVector = await router.embedQuery('hello world')
    assert.equal(queryVector.length, DIM)
    assert.ok(Math.abs(norm(queryVector) - 1) < 1e-9)
    assert.equal(mock.calls.length, 2)
    assert.equal(mock.calls[0].method, 'GET')
    assert.equal(mock.calls[0].url, `${A_URL}/health`)
    assert.equal(mock.calls[1].method, 'POST')
    assert.equal(mock.calls[1].url, `${A_URL}/v1/embeddings`)
    assert.deepEqual(mock.calls[1].body, {
      model: 'eg2-text',
      input: ['task: search result | query: hello world']
    })
    assert.equal(mock.calls[1].headers.authorization, undefined)

    mock.calls.length = 0
    const bare = await router.embed(['bare document string'])
    assert.equal(bare.length, 1)
    assert.equal(mock.calls[0].url, `${B_URL}/health`)
    assert.equal(mock.calls[1].url, `${B_URL}/v1/embeddings`)
    assert.equal(mock.calls[1].headers.authorization, `Bearer ${API_KEY}`)
    assert.equal(mock.calls[1].headers['content-type'], 'application/json')
    assert.deepEqual(mock.calls[1].body, {
      input: ['title: none | text: bare document string']
    })
    assert.equal(Object.hasOwn(mock.calls[1].body, 'model'), false)

    mock.calls.length = 0
    const docs = await router.embedDocuments([
      { text: 'first chunk', title: 'Doc One' },
      { text: 'second chunk' }
    ])
    assert.equal(docs.length, 2)
    assert.equal(mock.calls.filter((call) => call.url.endsWith('/health')).length, 0)
    assert.equal(mock.calls.length, 1)
    assert.deepEqual(mock.calls[0].body, {
      input: ['title: Doc One | text: first chunk', 'title: none | text: second chunk']
    })
  } finally {
    router.dispose()
  }
})

test('preferLocalForQuery=false sends queries to Node B when online and falls back to Node A when offline', async () => {
  const mock = createMockFetch()
  const router = new Eg2EmbedRouter(baseRouterOptions({
    fetchImpl: mock.fetchImpl,
    apiKey: API_KEY,
    preferLocalForQuery: false
  }))
  try {
    await router.embedQuery('prefer b')
    assert.equal(mock.calls[0].url, `${B_URL}/health`)
    assert.equal(mock.calls[1].url, `${B_URL}/v1/embeddings`)
    assert.equal(mock.calls[1].headers.authorization, `Bearer ${API_KEY}`)
    assert.deepEqual(mock.calls[1].body, {
      input: ['task: search result | query: prefer b']
    })

    mock.calls.length = 0
    mock.state.nodeB.health = 'fail'
    const clock = { value: 2_000_000 }
    router.updateConfig({ now: () => clock.value, multimodalUrl: 'http://node-b2.test' })
    const query = await router.embedQuery('fallback a')
    const bHealth = mock.calls.find((call) => call.url.startsWith('http://node-b2.test') && call.url.endsWith('/health'))
    assert.ok(bHealth)
    assert.equal(router.getStatus().nodeB.online, false)
    assert.equal(router.getStatus().nodeB.cooldownUntil, clock.value + 30_000)
    const aEmbed = mock.calls.find((call) => call.url.endsWith('/v1/embeddings') && call.url.startsWith('http://node-a'))
    assert.ok(aEmbed)
    assert.deepEqual(aEmbed.body.input, ['task: search result | query: fallback a'])
    assert.equal(query.length, DIM)

    // During cooldown, another query falls back to Node A without re-probing Node B.
    const callsBefore = mock.calls.length
    await router.embedQuery('during cooldown')
    const newCalls = mock.calls.slice(callsBefore)
    assert.equal(newCalls.some((call) => call.url.startsWith('http://node-b2.test')), false)
    assert.ok(newCalls.some((call) => call.url.includes('/v1/embeddings') && call.url.startsWith('http://node-a')))
  } finally {
    router.dispose()
  }
})

test('text document batches use Node B when online and fall back to Node A without failing when Node B is offline', async () => {
  const clock = { value: 1_000_000 }
  const mock = createMockFetch({ nodeB: { health: 'fail' } })
  const router = new Eg2EmbedRouter(baseRouterOptions({
    fetchImpl: mock.fetchImpl,
    now: () => clock.value
  }))
  try {
    const vectors = await router.embedDocuments([{ text: 'doc one' }, { text: 'doc two', title: 'T' }])
    assert.equal(vectors.length, 2)
    const bHealthCalls = mock.calls.filter((call) => call.url.startsWith(B_URL) && call.url.endsWith('/health'))
    const bEmbedCalls = mock.calls.filter((call) => call.url.startsWith(B_URL) && call.url.endsWith('/v1/embeddings'))
    assert.equal(bHealthCalls.length, 1)
    assert.equal(bEmbedCalls.length, 0)
    const aEmbed = mock.calls.find((call) => call.url === `${A_URL}/v1/embeddings`)
    assert.ok(aEmbed)
    assert.deepEqual(aEmbed.body, {
      model: 'eg2-text',
      input: ['title: none | text: doc one', 'title: T | text: doc two']
    })
    assert.equal(router.getStatus().nodeB.online, false)
    assert.equal(router.getStatus().nodeB.cooldownUntil, clock.value + 30_000)

    // Cooldown avoids a second health probe; batch still falls back to Node A.
    clock.value += 10_000
    const before = mock.calls.length
    const again = await router.embed(['doc three'])
    assert.equal(again.length, 1)
    const newCalls = mock.calls.slice(before)
    assert.equal(newCalls.some((call) => call.url.startsWith(B_URL)), false)
    assert.ok(newCalls.some((call) => call.url === `${A_URL}/v1/embeddings`))
  } finally {
    router.dispose()
  }
})

test('Node B recovers after cooldown, fires recovery listeners once, and isolates listener failures', async () => {
  const clock = { value: 5_000_000 }
  const mock = createMockFetch({ nodeB: { health: 'fail' } })
  const recovered = []
  const logs = []
  const router = new Eg2EmbedRouter(baseRouterOptions({
    fetchImpl: mock.fetchImpl,
    now: () => clock.value,
    log: (message) => logs.push(message)
  }))
  let unsubscribeThrowing
  try {
    unsubscribeThrowing = router.onNodeBRecovered(() => {
      recovered.push('throwing')
      throw new Error('listener failure')
    })
    const unsubscribeGood = router.onNodeBRecovered(() => {
      recovered.push('good')
    })
    await assert.rejects(
      router.embedMultimodal({ image: media() }),
      (error) => error instanceof Eg2EmbedError && error.code === 'EG2_MULTIMODAL_NODE_OFFLINE'
    )
    assert.deepEqual(recovered, [])
    assert.equal(router.getStatus().nodeB.online, false)
    const cooldownUntil = router.getStatus().nodeB.cooldownUntil
    assert.equal(cooldownUntil, clock.value + 30_000)

    // Still inside cooldown: fast fail with zero network calls.
    const callsDuringCooldown = mock.calls.length
    await assert.rejects(
      router.embedMultimodal({ image: media() }),
      (error) => error instanceof Eg2EmbedError && error.code === 'EG2_MULTIMODAL_NODE_OFFLINE'
    )
    assert.equal(mock.calls.length, callsDuringCooldown)

    mock.state.nodeB.health = 'ok'
    clock.value += 30_000
    assert.ok(clock.value < cooldownUntil + 1)
    // Cooldown expired, but before traffic use explicit force probe.
    assert.equal(await router.probeNodeB(), true)
    assert.deepEqual(recovered, ['throwing', 'good'])
    assert.equal(router.getStatus().nodeB.online, true)
    assert.equal(router.getStatus().nodeB.cooldownUntil, null)
    assert.ok(router.getStatus().nodeB.checkedAt !== null)
    assert.ok(router.getStatus().nodeB.latencyMs !== null)

    // Online -> online never refires recovery.
    assert.equal(await router.probeNodeB(), true)
    assert.deepEqual(recovered, ['throwing', 'good'])
    assert.equal(logs.some((line) => line.includes(API_KEY)), false)
    unsubscribeThrowing()
    unsubscribeThrowing()
    unsubscribeGood()
  } finally {
    unsubscribeThrowing?.()
    router.dispose()
  }
})

test('refreshStatus probes unknown/stale nodes within cache and probeAll forces both with single recovery fire', async () => {
  const clock = { value: 2_000_000 }
  const mock = createMockFetch({ nodeB: { health: 'fail' } })
  const router = new Eg2EmbedRouter(baseRouterOptions({
    fetchImpl: mock.fetchImpl,
    now: () => clock.value
  }))
  const recovered = []
  router.onNodeBRecovered(() => {
    recovered.push('node-b')
  })
  const healthCalls = () => mock.calls.filter((call) => call.url.endsWith('/health')).length
  try {
    const first = await router.refreshStatus()
    assert.equal(first.nodeA.online, true)
    assert.equal(first.nodeB.online, false)
    assert.equal(healthCalls(), 2)

    const cached = await router.refreshStatus()
    assert.equal(cached.nodeA.online, true)
    assert.equal(cached.nodeB.online, false)
    assert.equal(healthCalls(), 2)

    clock.value += 15_000
    mock.state.nodeA.health = 'fail'
    const stale = await router.refreshStatus()
    assert.equal(stale.nodeA.online, false)
    assert.equal(stale.nodeB.online, false)
    assert.equal(healthCalls(), 4)

    mock.state.nodeA.health = 'ok'
    mock.state.nodeB.health = 'ok'
    const forced = await router.probeAll()
    assert.equal(forced.nodeA.online, true)
    assert.equal(forced.nodeB.online, true)
    assert.equal(forced.nodeB.cooldownUntil, null)
    assert.equal(healthCalls(), 6)
    assert.deepEqual(recovered, ['node-b'])

    const forcedAgain = await router.probeAll()
    assert.equal(forcedAgain.nodeB.online, true)
    assert.equal(healthCalls(), 8)
    assert.deepEqual(recovered, ['node-b'])

    assert.equal(await router.probeNodeA(), true)
    assert.equal(healthCalls(), 9)
  } finally {
    router.dispose()
  }
  assert.equal(await router.probeNodeA(), false)
  assert.equal(await router.probeAll().then((status) => status.nodeB.online), true)
})

test('Node B health cache (15s), embedding network failure marks offline/cooldown, and auth 401 stays online', async () => {
  const clock = { value: 9_000_000 }
  const mock = createMockFetch()
  const router = new Eg2EmbedRouter(baseRouterOptions({
    fetchImpl: mock.fetchImpl,
    now: () => clock.value,
    apiKey: API_KEY
  }))
  try {
    await router.embed(['doc one'])
    let healthCalls = mock.calls.filter((call) => call.url === `${B_URL}/health`)
    assert.equal(healthCalls.length, 1)
    await router.embed(['doc two'])
    healthCalls = mock.calls.filter((call) => call.url === `${B_URL}/health`)
    assert.equal(healthCalls.length, 1, 'health cache suppresses repeated probes within 15s')
    clock.value += 14_999
    await router.embed(['doc three'])
    assert.equal(mock.calls.filter((call) => call.url === `${B_URL}/health`).length, 1)
    // A successful embedding refreshes the cached online timestamp; 15s after it the next call re-probes.
    clock.value += 15_001
    await router.embed(['doc four'])
    assert.equal(mock.calls.filter((call) => call.url === `${B_URL}/health`).length, 2)

    // Embedding network failure marks Node B offline immediately even though health was cached online.
    mock.state.nodeB.embed = 'network'
    const fallbackVector = await router.embed(['doc five'])
    assert.equal(fallbackVector.length, 1)
    // Document batches fall back to Node A on Node B network failure.
    const fallbackA = mock.calls.find((call) => call.url === `${A_URL}/v1/embeddings`)
    assert.ok(fallbackA)
    const status = router.getStatus()
    assert.equal(status.nodeB.online, false)
    assert.equal(status.nodeB.cooldownUntil, clock.value + 30_000)
    assert.equal(status.nodeB.latencyMs, null)

    // After cooldown, a fresh probe says online again; 401 keeps it online (no offline marking).
    clock.value += 30_000
    mock.state.nodeB.embed = () => jsonResponse({ error: 'unauthorized' }, 401)
    await assert.rejects(router.embed(['doc six']), (error) => error instanceof Eg2EmbedError && error.code === 'EG2_AUTH')
    const authStatus = router.getStatus()
    assert.equal(authStatus.nodeB.online, true)
    assert.equal(authStatus.nodeB.cooldownUntil, null)
  } finally {
    router.dispose()
  }
})

test('Node B 4xx client errors do not trigger the offline cooldown', async () => {
  const clock = { value: 9_100_000 }
  const mock = createMockFetch()
  const router = new Eg2EmbedRouter(baseRouterOptions({
    fetchImpl: mock.fetchImpl,
    now: () => clock.value,
    apiKey: API_KEY
  }))
  try {
    mock.state.nodeB.embed = () => jsonResponse({ error: 'bad request' }, 400)
    const vectors = await router.embed(['doc with bad input'])
    assert.equal(vectors.length, 1)
    const status = router.getStatus()
    assert.equal(status.nodeB.online, true)
    assert.equal(status.nodeB.cooldownUntil, null)

    mock.state.nodeB.embed = undefined
    const before = mock.calls.filter((call) => call.url === `${B_URL}/v1/embeddings`).length
    await router.embed(['next doc'])
    const after = mock.calls.filter((call) => call.url === `${B_URL}/v1/embeddings`).length
    assert.equal(after, before + 1, 'Node B stays eligible after a 400 client error')
  } finally {
    router.dispose()
  }
})

test('probe timeout aborts within configured bound and dispose aborts in-flight requests', async () => {
  const mock = createMockFetch({ nodeB: { health: 'hang' } })
  const router = new Eg2EmbedRouter(baseRouterOptions({
    fetchImpl: mock.fetchImpl,
    healthTimeoutMs: 25
  }))
  try {
    const startedAt = Date.now()
    await assert.rejects(
      router.embedMultimodal({ image: media() }),
      (error) => error instanceof Eg2EmbedError && error.code === 'EG2_MULTIMODAL_NODE_OFFLINE'
    )
    const elapsed = Date.now() - startedAt
    assert.ok(elapsed < 1000, `probe timeout took ${elapsed}ms`)
    assert.equal(mock.calls.length, 1)
    assert.equal(mock.calls[0].signal.aborted, true)
    assert.equal(router.getStatus().nodeB.online, false)
    assert.equal(EG2_MAX_HEALTH_TIMEOUT_MS, 1500)
    assert.equal(EG2_DEFAULT_HEALTH_TIMEOUT_MS, 1500)

    const hanging = createMockFetch({ nodeB: { health: 'hang' } })
    const second = new Eg2EmbedRouter(baseRouterOptions({ fetchImpl: hanging.fetchImpl, healthTimeoutMs: 5000 }))
    const pending = second.embedMultimodal({ image: media() })
    await waitFor(() => hanging.calls.length === 1)
    second.dispose()
    second.dispose()
    await assert.rejects(pending, (error) => error instanceof Eg2EmbedError)
    assert.equal(hanging.calls[0].signal.aborted, true)
    await assert.rejects(
      second.embedQuery('after dispose'),
      (error) => error instanceof Eg2EmbedError && error.code === 'EG2_DISABLED'
    )
  } finally {
    router.dispose()
  }
})

test('background probe timer recovers Node B, unrefs, and dispose clears the timer', async () => {
  const clock = { value: 12_000_000 }
  const mock = createMockFetch({ nodeB: { health: 'fail' } })
  const router = new Eg2EmbedRouter(baseRouterOptions({
    fetchImpl: mock.fetchImpl,
    now: () => clock.value,
    probeIntervalMs: 15
  }))
  try {
    let recovered = 0
    router.onNodeBRecovered(() => {
      recovered += 1
    })
    await waitFor(() => mock.calls.length >= 1)
    assert.equal(router.getStatus().nodeB.online, false)
    mock.state.nodeB.health = 'ok'
    await waitFor(() => recovered === 1)
    assert.equal(router.getStatus().nodeB.online, true)
    router.dispose()
    const callsAfterDispose = mock.calls.length
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(mock.calls.length, callsAfterDispose)
    assert.equal(recovered, 1)
  } finally {
    router.dispose()
  }
})

test('Node A failures surface EG2_NODE_OFFLINE / EG2_TIMEOUT and mark status offline', async () => {
  const mock = createMockFetch({ nodeA: { health: 'fail' } })
  const router = new Eg2EmbedRouter(baseRouterOptions({ fetchImpl: mock.fetchImpl }))
  try {
    await assert.rejects(
      router.embedQuery('q'),
      (error) => error instanceof Eg2EmbedError && error.code === 'EG2_NODE_OFFLINE'
    )
    assert.equal(router.getStatus().nodeA.online, false)
    assert.equal(mock.calls.filter((call) => call.url.endsWith('/v1/embeddings')).length, 0)

    mock.state.nodeA.health = 'ok'
    mock.state.nodeA.embed = 'hang'
    const timing = new Eg2EmbedRouter(baseRouterOptions({
      fetchImpl: mock.fetchImpl,
      requestTimeoutMs: 20
    }))
    try {
      await assert.rejects(
        timing.embedQuery('slow'),
        (error) => error instanceof Eg2EmbedError && error.code === 'EG2_TIMEOUT'
      )
      assert.equal(timing.getStatus().nodeA.online, false)
      const hangCall = mock.calls[mock.calls.length - 1]
      assert.equal(hangCall.url, `${A_URL}/v1/embeddings`)
      assert.equal(hangCall.signal.aborted, true)
    } finally {
      timing.dispose()
    }
    assert.equal(EG2_DEFAULT_REQUEST_TIMEOUT_MS, 15_000)
  } finally {
    router.dispose()
  }
})

test('MRL dimensions truncate then L2-normalize, default 768, and invalid vectors are rejected', async () => {
  const fullVector = vectorWith([[0, 3], [1, 4], ...Array.from({ length: DIM - 128 }, (_, i) => [128 + i, 1000])])
  const mock = createMockFetch({
    nodeA: {
      health: 'ok',
      embed: () => jsonResponse({ data: [{ embedding: fullVector }] })
    }
  })
  const router = new Eg2EmbedRouter(baseRouterOptions({ fetchImpl: mock.fetchImpl }))
  try {
    assert.equal(EG2_DEFAULT_DIMENSIONS, 768)
    const defaultVector = await router.embedQuery('default dims')
    assert.equal(defaultVector.length, 768)
    assert.ok(Math.abs(norm(defaultVector) - 1) < 1e-9)

    for (const dimensions of [512, 256, 128]) {
      const slicedSource = vectorWith([
        [0, 3],
        [1, 4],
        ...Array.from({ length: DIM - dimensions }, (_, i) => [dimensions + i, 1000])
      ])
      const slicedMock = createMockFetch({
        nodeA: {
          health: 'ok',
          embed: () => jsonResponse({ data: [{ embedding: slicedSource }] })
        }
      })
      const slicedRouter = new Eg2EmbedRouter(baseRouterOptions({ fetchImpl: slicedMock.fetchImpl }))
      try {
        const vector = await slicedRouter.embedQuery('mrl', { dimensions })
        assert.equal(vector.length, dimensions)
        assert.ok(Math.abs(vector[0] - 0.6) < 1e-9)
        assert.ok(Math.abs(vector[1] - 0.8) < 1e-9)
        assert.equal(vector[2], 0)
        assert.ok(Math.abs(norm(vector) - 1) < 1e-9)
      } finally {
        slicedRouter.dispose()
      }
    }

    const shortMock = createMockFetch({
      nodeA: {
        health: 'ok',
        embed: () => jsonResponse({ data: [{ embedding: new Array(127).fill(1) }] })
      }
    })
    const shortRouter = new Eg2EmbedRouter(baseRouterOptions({ fetchImpl: shortMock.fetchImpl }))
    try {
      await assert.rejects(
        shortRouter.embedQuery('short', { dimensions: 128 }),
        (error) => error instanceof Eg2EmbedError && error.code === 'EG2_BAD_RESPONSE'
      )
    } finally {
      shortRouter.dispose()
    }

    const nanMock = createMockFetch({
      nodeA: {
        health: 'ok',
        embed: () => fakeJsonResponse({ data: [{ embedding: [...new Array(DIM - 1).fill(1), Number.NaN] }] })
      }
    })
    const nanRouter = new Eg2EmbedRouter(baseRouterOptions({ fetchImpl: nanMock.fetchImpl }))
    try {
      await assert.rejects(
        nanRouter.embedQuery('nan'),
        (error) => error instanceof Eg2EmbedError && error.code === 'EG2_BAD_RESPONSE'
      )
    } finally {
      nanRouter.dispose()
    }

    const infMock = createMockFetch({
      nodeA: {
        health: 'ok',
        embed: () => fakeJsonResponse({ data: [{ embedding: [...new Array(DIM - 1).fill(1), Number.POSITIVE_INFINITY] }] })
      }
    })
    const infRouter = new Eg2EmbedRouter(baseRouterOptions({ fetchImpl: infMock.fetchImpl }))
    try {
      await assert.rejects(
        infRouter.embedQuery('inf'),
        (error) => error instanceof Eg2EmbedError && error.code === 'EG2_BAD_RESPONSE'
      )
    } finally {
      infRouter.dispose()
    }

    const zeroMock = createMockFetch({
      nodeA: {
        health: 'ok',
        embed: () => jsonResponse({ data: [{ embedding: new Array(DIM).fill(0) }] })
      }
    })
    const zeroRouter = new Eg2EmbedRouter(baseRouterOptions({ fetchImpl: zeroMock.fetchImpl }))
    try {
      await assert.rejects(
        zeroRouter.embedQuery('zero'),
        (error) => error instanceof Eg2EmbedError && error.code === 'EG2_BAD_RESPONSE'
      )
    } finally {
      zeroRouter.dispose()
    }

    const mismatchMock = createMockFetch({
      nodeA: {
        health: 'ok',
        embed: () => jsonResponse({ data: [{ embedding: basisVector(0) }, { embedding: basisVector(1) }] })
      }
    })
    const mismatchRouter = new Eg2EmbedRouter(baseRouterOptions({ fetchImpl: mismatchMock.fetchImpl }))
    try {
      await assert.rejects(
        mismatchRouter.embedQuery('one input two vectors'),
        (error) => error instanceof Eg2EmbedError && error.code === 'EG2_BAD_RESPONSE'
      )
    } finally {
      mismatchRouter.dispose()
    }

    const badJsonMock = createMockFetch({
      nodeA: {
        health: 'ok',
        embed: () => new Response('not-json', { status: 200 })
      }
    })
    const badJsonRouter = new Eg2EmbedRouter(baseRouterOptions({ fetchImpl: badJsonMock.fetchImpl }))
    try {
      await assert.rejects(
        badJsonRouter.embedQuery('bad json'),
        (error) => error instanceof Eg2EmbedError && error.code === 'EG2_BAD_RESPONSE'
      )
    } finally {
      badJsonRouter.dispose()
    }
  } finally {
    router.dispose()
  }
})

test('response index mapping preserves input order for Node A and Node B', async () => {
  const mock = createMockFetch({
    nodeA: {
      health: 'ok',
      embed: (call) => {
        const inputs = call.body.input
        assert.equal(inputs.length, 2)
        return jsonResponse({
          data: [
            { index: 1, embedding: basisVector(7) },
            { index: 0, embedding: basisVector(3) }
          ]
        })
      }
    },
    nodeB: {
      health: 'ok',
      embed: (call) => {
        const inputs = call.body.input
        assert.equal(inputs.length, 2)
        return jsonResponse({
          data: [
            { index: 1, embedding: basisVector(9) },
            { index: 0, embedding: basisVector(5) }
          ]
        })
      }
    }
  })
  const router = new Eg2EmbedRouter(baseRouterOptions({ fetchImpl: mock.fetchImpl, apiKey: API_KEY }))
  try {
    const a = await router.embed([
      { role: 'query', text: 'first' },
      { role: 'query', text: 'second' }
    ])
    assert.equal(a.length, 2)
    assert.equal(a[0][3], 1)
    assert.equal(a[1][7], 1)

    const b = await router.embedDocuments([{ text: 'doc one' }, { text: 'doc two' }])
    assert.equal(b.length, 2)
    assert.equal(b[0][5], 1)
    assert.equal(b[1][9], 1)
  } finally {
    router.dispose()
  }
})

test('input bounds and validation: disabled, empty, oversized, invalid media/dimensions', async () => {
  const mock = createMockFetch()
  const router = new Eg2EmbedRouter(baseRouterOptions({ fetchImpl: mock.fetchImpl }))
  try {
    assert.deepEqual(await router.embed([]), [])
    assert.equal(mock.calls.length, 0)

    for (const bad of [
      [''],
      ['   '],
      [{}],
      [{ text: '   ' }],
      [null],
      [42],
      [{ text: 'x'.repeat(100_001) }],
      [{ image: media([], 'image/png') }],
      [{ image: media([1], 'not a mime') }],
      [{ image: media([1], '') }],
      [{ image: 'data' }],
      [{ image: media(), audio: media() }],
      [{ image: media() }, { text: 'ok' }, ...new Array(511).fill('x')]
    ]) {
      if (Array.isArray(bad) && bad.length > 512) {
        await assert.rejects(
          router.embed(bad),
          (error) => error instanceof Eg2EmbedError && error.code === 'EG2_INVALID_INPUT'
        )
        continue
      }
      await assert.rejects(
        router.embed(bad),
        (error) => error instanceof Eg2EmbedError && error.code === 'EG2_INVALID_INPUT'
      )
    }
    await assert.rejects(
      router.embed(['ok'], { dimensions: 200 }),
      (error) => error instanceof Eg2EmbedError && error.code === 'EG2_INVALID_INPUT'
    )
    await assert.rejects(
      router.embed([{ text: 'ok', audio: media([1], 'audio/wav'), image: media([1], 'image/png') }]),
      (error) => error instanceof Eg2EmbedError && error.code === 'EG2_INVALID_INPUT'
    )
    assert.equal(mock.calls.length, 0)

    const disabledMock = createMockFetch()
    const disabled = new Eg2EmbedRouter(baseRouterOptions({ enabled: false, fetchImpl: disabledMock.fetchImpl }))
    try {
      await assert.rejects(
        disabled.embedQuery('no'),
        (error) => error instanceof Eg2EmbedError && error.code === 'EG2_DISABLED'
      )
      assert.equal(disabledMock.calls.length, 0)
    } finally {
      disabled.dispose()
    }
  } finally {
    router.dispose()
  }
})

test('API key is only sent as Bearer, never returned in status/errors, and updateConfig updates routing state', async () => {
  const clock = { value: 3_000_000 }
  const mock = createMockFetch({
    nodeB: {
      health: 'ok',
      embed: () => jsonResponse({ error: 'denied' }, 403)
    }
  })
  const logs = []
  const router = new Eg2EmbedRouter(baseRouterOptions({
    fetchImpl: mock.fetchImpl,
    apiKey: API_KEY,
    now: () => clock.value,
    log: (message) => logs.push(message)
  }))
  try {
    await assert.rejects(
      router.embed(['secret doc']),
      (error) => {
        assert.ok(error instanceof Eg2EmbedError)
        assert.equal(error.code, 'EG2_AUTH')
        assert.equal(error.message.includes(API_KEY), false)
        return true
      }
    )
    const statusJson = JSON.stringify(router.getStatus())
    assert.equal(statusJson.includes(API_KEY), false)
    assert.equal(logs.some((line) => line.includes(API_KEY)), false)
    const bCall = mock.calls.find((call) => call.url.endsWith('/v1/embeddings'))
    assert.ok(bCall)
    assert.equal(bCall.headers.authorization, `Bearer ${API_KEY}`)
    assert.equal(Object.values(bCall.headers).some((value) => value.includes(API_KEY) && value !== `Bearer ${API_KEY}`), false)
    assert.equal(router.getStatus().nodeB.online, true)

    // updateConfig key rotation and clearing.
    mock.state.nodeB.embed = () => jsonResponse({ data: [{ embedding: basisVector(0) }] })
    router.updateConfig({ apiKey: 'rotated-key-2' })
    await router.embed(['rotated'])
    const rotatedCall = mock.calls[mock.calls.length - 1]
    assert.equal(rotatedCall.headers.authorization, 'Bearer rotated-key-2')
    router.updateConfig({ apiKey: '' })
    await router.embed(['no key'])
    const noKeyCall = mock.calls[mock.calls.length - 1]
    assert.equal(noKeyCall.headers.authorization, undefined)

    // URL change resets only the changed node's state; same URL preserves state.
    await router.embedQuery('check node a')
    assert.equal(router.getStatus().nodeA.online, true)
    assert.equal(router.getStatus().nodeB.online, true)
    router.updateConfig({ multimodalUrl: 'http://node-b2.test' })
    assert.equal(router.getStatus().nodeA.online, true)
    assert.equal(router.getStatus().nodeB.online, null)
    assert.equal(router.getStatus().nodeB.checkedAt, null)
    assert.equal(router.getStatus().nodeB.cooldownUntil, null)
    await router.embed(['probe b2'])
    assert.equal(mock.calls.some((call) => call.url === 'http://node-b2.test/health'), true)
    assert.equal(router.getStatus().nodeB.online, true)
    const checkedAt = router.getStatus().nodeB.checkedAt
    clock.value += 1000
    router.updateConfig({ multimodalUrl: 'http://node-b2.test' })
    assert.equal(router.getStatus().nodeB.online, true)
    assert.equal(router.getStatus().nodeB.checkedAt, checkedAt)

    // preferLocalForQuery and dimensions updates.
    router.updateConfig({ preferLocalForQuery: false })
    const before = mock.calls.length
    await router.embedQuery('prefer b updated')
    assert.equal(mock.calls.slice(before).some((call) => call.url === `${B_URL}/v1/embeddings`), false)
    assert.equal(mock.calls.slice(before).some((call) => call.url === 'http://node-b2.test/v1/embeddings'), true)

    router.updateConfig({ dimensions: 512 })
    const dimsVector = await router.embedQuery('dims updated')
    assert.equal(dimsVector.length, 512)
    assert.throws(
      () => router.updateConfig({ dimensions: 200 }),
      (error) => error instanceof Eg2EmbedError && error.code === 'EG2_INVALID_INPUT'
    )
    assert.equal(router.capabilities().nodeBOnline, true)
  } finally {
    router.dispose()
  }
})

test('concurrent Node A: stale timeout after newer success/probe cannot revert online state', async () => {
  const clock = { value: 1_000_000 }
  let postCount = 0
  const slowStarted = deferred()
  const mock = createMockFetch({
    nodeA: {
      health: 'ok',
      embed: (call) => {
        postCount += 1
        // Attempt 1 and the two retries keep timing out; attempt 2 is the fast request.
        if (postCount === 1 || postCount > 2) {
          if (postCount === 1) slowStarted.resolve()
          return hangUntilAbort(call.signal)
        }
        return jsonResponse({ data: [{ embedding: basisVector(0) }] })
      }
    }
  })
  const router = new Eg2EmbedRouter(baseRouterOptions({
    fetchImpl: mock.fetchImpl,
    now: () => clock.value,
    requestTimeoutMs: 50
  }))
  try {
    const slow = router.embedQuery('slow')
    await slowStarted.promise
    // Expire the health cache so the fast request also runs a newer probe before its POST.
    clock.value += 15_001
    const fast = await router.embedQuery('fast')
    assert.equal(fast.length, DIM)
    assert.equal(router.getStatus().nodeA.online, true)
    await assert.rejects(slow, (error) => error instanceof Eg2EmbedError && error.code === 'EG2_TIMEOUT')
    const status = router.getStatus()
    assert.equal(status.nodeA.online, true)
    assert.ok(status.nodeA.latencyMs !== null)
    assert.equal(postCount, 4)
    assert.equal(mock.calls.filter((call) => call.url === `${A_URL}/health`).length, 2)
  } finally {
    router.dispose()
  }
})

test('concurrent Node B: stale timeout after newer success cannot mark offline/cooldown', async () => {
  const clock = { value: 2_000_000 }
  let postCount = 0
  const slowStarted = deferred()
  const mock = createMockFetch({
    nodeB: {
      health: 'ok',
      embed: (call) => {
        postCount += 1
        // Attempt 1 and the two retries keep timing out; attempt 2 is the fast request.
        if (postCount === 1 || postCount > 2) {
          if (postCount === 1) slowStarted.resolve()
          return hangUntilAbort(call.signal)
        }
        return jsonResponse({ data: [{ embedding: basisVector(0) }] })
      }
    }
  })
  const router = new Eg2EmbedRouter(baseRouterOptions({
    fetchImpl: mock.fetchImpl,
    now: () => clock.value,
    requestTimeoutMs: 50
  }))
  try {
    const slow = router.embedMultimodal({ image: media() })
    await slowStarted.promise
    const fast = await router.embedMultimodal({ image: media() })
    assert.equal(fast.length, DIM)
    assert.equal(router.getStatus().nodeB.online, true)
    await assert.rejects(slow, (error) => error instanceof Eg2EmbedError && error.code === 'EG2_TIMEOUT')
    const status = router.getStatus()
    assert.equal(status.nodeB.online, true)
    assert.equal(status.nodeB.cooldownUntil, null)
    assert.ok(status.nodeB.latencyMs !== null)
    assert.equal(postCount, 4)
  } finally {
    router.dispose()
  }
})

test('stale probe and stale embedding completions cannot overwrite newer state (both directions)', async () => {
  const clock = { value: 3_000_000 }
  const probeGate = deferred()
  let healthCount = 0
  const mock = createMockFetch({
    nodeB: {
      health: () => {
        healthCount += 1
        if (healthCount === 1) return jsonResponse({ status: 'ok' })
        return probeGate.promise
      }
    }
  })
  const router = new Eg2EmbedRouter(baseRouterOptions({
    fetchImpl: mock.fetchImpl,
    now: () => clock.value,
    requestTimeoutMs: 50
  }))
  try {
    await router.embed(['warm'])
    assert.equal(router.getStatus().nodeB.online, true)
    clock.value += 100

    // Old probe starts, then a newer embedding succeeds before the probe responds.
    const forcedProbe = router.probeNodeB()
    await waitFor(() => healthCount === 2)
    await router.embedMultimodal({ image: media() })
    const checkedAtAfterEmbed = router.getStatus().nodeB.checkedAt
    assert.equal(checkedAtAfterEmbed, clock.value)
    probeGate.resolve(jsonResponse({ error: 'stale failure' }, 503))
    await forcedProbe
    const afterProbe = router.getStatus()
    assert.equal(afterProbe.nodeB.online, true)
    assert.equal(afterProbe.nodeB.cooldownUntil, null)
    assert.equal(afterProbe.nodeB.checkedAt, checkedAtAfterEmbed)
  } finally {
    router.dispose()
  }

  const secondClock = { value: 4_000_000 }
  let secondPostCount = 0
  const slowStarted = deferred()
  const secondMock = createMockFetch({
    nodeB: {
      health: 'ok',
      embed: (call) => {
        secondPostCount += 1
        if (secondPostCount === 2) slowStarted.resolve()
        if (secondPostCount >= 2) return hangUntilAbort(call.signal)
        return jsonResponse({ data: [{ embedding: basisVector(0) }] })
      }
    }
  })
  const secondRouter = new Eg2EmbedRouter(baseRouterOptions({
    fetchImpl: secondMock.fetchImpl,
    now: () => secondClock.value,
    requestTimeoutMs: 50
  }))
  try {
    await secondRouter.embed(['warm'])
    const slow = secondRouter.embedMultimodal({ image: media() })
    await slowStarted.promise
    // Newer forced probe succeeds while the older embedding is still pending.
    assert.equal(await secondRouter.probeNodeB(), true)
    assert.equal(secondRouter.getStatus().nodeB.online, true)
    await assert.rejects(slow, (error) => error instanceof Eg2EmbedError && error.code === 'EG2_TIMEOUT')
    const status = secondRouter.getStatus()
    assert.equal(status.nodeB.online, true)
    assert.equal(status.nodeB.cooldownUntil, null)
    assert.ok(status.nodeB.latencyMs !== null)
  } finally {
    secondRouter.dispose()
  }
})

test('URL reset discards stale in-flight operation results via generation', async () => {
  const clock = { value: 5_500_000 }
  let postCount = 0
  const slowStarted = deferred()
  const mock = createMockFetch({
    nodeB: {
      health: 'ok',
      embed: (call) => {
        postCount += 1
        if (postCount === 1) {
          slowStarted.resolve()
          return hangUntilAbort(call.signal)
        }
        return jsonResponse({ data: [{ embedding: basisVector(0) }] })
      }
    }
  })
  const router = new Eg2EmbedRouter(baseRouterOptions({
    fetchImpl: mock.fetchImpl,
    now: () => clock.value,
    requestTimeoutMs: 50
  }))
  try {
    const slow = router.embedMultimodal({ image: media() })
    await slowStarted.promise
    clock.value += 50
    router.updateConfig({ multimodalUrl: 'http://node-b2.test' })
    assert.equal(router.getStatus().nodeB.online, null)
    const fresh = await router.embedMultimodal({ image: media() })
    assert.equal(fresh.length, DIM)
    const statusBefore = router.getStatus()
    assert.equal(statusBefore.nodeB.online, true)
    await assert.rejects(slow, (error) => error instanceof Eg2EmbedError && error.code === 'EG2_TIMEOUT')
    const statusAfter = router.getStatus()
    assert.equal(statusAfter.nodeB.online, true)
    assert.equal(statusAfter.nodeB.checkedAt, statusBefore.nodeB.checkedAt)
    assert.equal(statusAfter.nodeB.cooldownUntil, null)
    assert.equal(mock.calls.filter((call) => call.url === 'http://node-b2.test/health').length, 1)
    assert.equal(mock.calls.filter((call) => call.url === `${B_URL}/health`).length, 1)
  } finally {
    router.dispose()
  }
})

test('probe and non-OK response bodies are cancelled safely; JSON success path stays consumed', async () => {
  const unhandled = []
  const onUnhandled = (reason) => {
    unhandled.push(reason)
  }
  process.on('unhandledRejection', onUnhandled)
  const counts = { health: 0, auth: 0, http: 0, okJson: 0, okCancel: 0 }
  const mock = createMockFetch()
  mock.state.nodeB.health = () => ({
    ok: true,
    status: 200,
    body: {
      cancel: () => {
        counts.health += 1
        return Promise.reject(new Error('health body cancel rejected'))
      }
    },
    json: async () => {
      throw new Error('health body must never be parsed')
    }
  })
  let mode = '401'
  mock.state.nodeB.embed = () => {
    if (mode === '401') {
      return {
        ok: false,
        status: 401,
        body: {
          cancel: () => {
            counts.auth += 1
            return Promise.reject(new Error('auth body cancel rejected'))
          }
        },
        json: async () => {
          throw new Error('401 body must never be parsed')
        }
      }
    }
    if (mode === '500') {
      return {
        ok: false,
        status: 500,
        body: {
          cancel: () => {
            counts.http += 1
            return Promise.resolve()
          }
        },
        json: async () => {
          throw new Error('500 body must never be parsed')
        }
      }
    }
    return {
      ok: true,
      status: 200,
      body: {
        cancel: () => {
          counts.okCancel += 1
          return Promise.resolve()
        }
      },
      json: async () => {
        counts.okJson += 1
        return { data: [{ embedding: basisVector(0) }] }
      }
    }
  }
  const router = new Eg2EmbedRouter(baseRouterOptions({
    fetchImpl: mock.fetchImpl,
    apiKey: API_KEY,
    probeIntervalMs: 0
  }))
  try {
    await assert.rejects(
      router.embed(['doc401']),
      (error) => error instanceof Eg2EmbedError && error.code === 'EG2_AUTH'
    )
    assert.equal(counts.health, 1)
    assert.equal(counts.auth, 1)

    mode = 'ok'
    const okVector = await router.embed(['doc200'])
    assert.equal(okVector.length, 1)
    assert.equal(counts.okJson, 1)
    assert.equal(counts.okCancel, 0)

    mode = '500'
    const fallback = await router.embed(['doc500'])
    assert.equal(fallback.length, 1)
    assert.equal(counts.http, 1)
    assert.equal(counts.auth, 1)
    assert.equal(counts.okJson, 1)
    assert.equal(counts.okCancel, 0)

    await new Promise((resolve) => setTimeout(resolve, 15))
    assert.deepEqual(unhandled, [])
  } finally {
    process.off('unhandledRejection', onUnhandled)
    router.dispose()
  }
})

test('async recovery listeners are isolated and rejections never become unhandled', async () => {
  const unhandled = []
  const onUnhandled = (reason) => {
    unhandled.push(reason)
  }
  process.on('unhandledRejection', onUnhandled)
  const clock = { value: 7_000_000 }
  const mock = createMockFetch({ nodeB: { health: 'fail' } })
  const logs = []
  const router = new Eg2EmbedRouter(baseRouterOptions({
    fetchImpl: mock.fetchImpl,
    now: () => clock.value,
    log: (message) => logs.push(message)
  }))
  try {
    const order = []
    router.onNodeBRecovered(async () => {
      order.push('async-throw')
      await Promise.resolve()
      throw new Error(`async listener failed with ${API_KEY}`)
    })
    router.onNodeBRecovered(() => {
      order.push('sync-throw')
      throw new Error(`sync listener failed with ${API_KEY}`)
    })
    router.onNodeBRecovered(async () => {
      order.push('async-ok')
    })
    await assert.rejects(
      router.embedMultimodal({ image: media() }),
      (error) => error instanceof Eg2EmbedError && error.code === 'EG2_MULTIMODAL_NODE_OFFLINE'
    )
    mock.state.nodeB.health = 'ok'
    clock.value += 30_000
    assert.equal(await router.probeNodeB(), true)
    assert.deepEqual(order, ['async-throw', 'sync-throw', 'async-ok'])
    await new Promise((resolve) => setTimeout(resolve, 15))
    assert.deepEqual(unhandled, [])
    assert.equal(logs.some((line) => line.includes(API_KEY)), false)
    assert.ok(logs.includes('eg2 node B recovery listener failed'))
    assert.ok(logs.includes('eg2 node B recovery listener rejected'))
  } finally {
    process.off('unhandledRejection', onUnhandled)
    router.dispose()
  }
})

test('single topology routes text queries, documents and media through one egemma2 node with Bearer', async () => {
  const mock = createMockFetch()
  const router = new Eg2EmbedRouter({
    topology: 'single',
    multimodalUrl: B_URL,
    apiKey: API_KEY,
    dimensions: DIM,
    probeIntervalMs: 0,
    fetchImpl: mock.fetchImpl
  })
  try {
    const query = await router.embedQuery('红色苹果')
    const docs = await router.embedDocuments([{ text: 'chunk body', title: 'My Title' }])
    const image = await router.embedMultimodal({
      image: media([1, 2, 3, 4], 'image/png'),
      text: 'caption',
      title: 'Photo'
    })
    assert.equal(query.length, DIM)
    assert.equal(docs.length, 1)
    assert.equal(docs[0].length, DIM)
    assert.equal(image.length, DIM)
    const embeds = mock.calls.filter((call) => call.url.endsWith('/v1/embeddings'))
    assert.equal(embeds.length, 3)
    for (const call of embeds) {
      assert.equal(call.url, `${B_URL}/v1/embeddings`)
      assert.equal(call.headers.authorization, `Bearer ${API_KEY}`)
      assert.equal(Object.hasOwn(call.body, 'model'), false)
      assert.ok(Array.isArray(call.body.input))
    }
    assert.deepEqual(embeds[0].body, { input: ['task: search result | query: 红色苹果'] })
    assert.deepEqual(embeds[1].body, { input: ['title: My Title | text: chunk body'] })
    assert.equal(typeof embeds[2].body.input[0], 'object')
    assert.ok(embeds[2].body.input[0].image.startsWith('data:image/png;base64,'))
    assert.equal(embeds[2].body.input[0].text, 'title: Photo | text: caption')
    assert.equal(mock.calls.some((call) => call.url.startsWith(A_URL)), false)

    const status = router.getStatus()
    assert.equal(status.nodeA.online, true)
    assert.equal(status.nodeB.online, true)
    assert.equal(status.nodeA.checkedAt, status.nodeB.checkedAt)
    assert.equal(status.nodeA.latencyMs, status.nodeB.latencyMs)
    assert.equal(status.nodeB.cooldownUntil, null)
    const healthBefore = mock.calls.filter((call) => call.url.endsWith('/health')).length
    await router.probeAll()
    const healthAfter = mock.calls.filter((call) => call.url.endsWith('/health')).length
    assert.equal(healthAfter - healthBefore, 1)

    await router.updateConfig({ topology: 'dual', textUrl: A_URL, multimodalUrl: B_URL })
    assert.deepEqual(router.getStatus(), {
      nodeA: { online: null, checkedAt: null, latencyMs: null },
      nodeB: { online: null, checkedAt: null, latencyMs: null, cooldownUntil: null }
    })
    mock.calls.length = 0
    await router.embedQuery('dual query')
    await router.embedDocuments([{ text: 'dual doc' }])
    const aCall = mock.calls.find((call) => call.url === `${A_URL}/v1/embeddings`)
    const bCall = mock.calls.find((call) => call.url === `${B_URL}/v1/embeddings`)
    assert.ok(aCall)
    assert.ok(bCall)
    assert.equal(aCall.body.model, 'eg2-text')
    assert.equal(aCall.headers.authorization, undefined)
    assert.equal(bCall.headers.authorization, `Bearer ${API_KEY}`)
  } finally {
    router.dispose()
  }
})

test('single topology cooldown, offline errors, auth failure and recovery listener', async () => {
  const clock = { value: 1000 }
  const mock = createMockFetch()
  mock.state.nodeB.health = 'fail'
  const router = new Eg2EmbedRouter({
    topology: 'single',
    textUrl: B_URL,
    apiKey: API_KEY,
    dimensions: DIM,
    probeIntervalMs: 0,
    cooldownMs: 500,
    fetchImpl: mock.fetchImpl,
    now: () => clock.value
  })
  try {
    await assert.rejects(
      router.embedQuery('offline'),
      (error) => error instanceof Eg2EmbedError && error.code === 'EG2_NODE_OFFLINE'
    )
    const callsAfterOffline = mock.calls.length
    await assert.rejects(
      router.embedMultimodal({ image: media() }),
      (error) => error instanceof Eg2EmbedError && error.code === 'EG2_MULTIMODAL_NODE_OFFLINE'
    )
    assert.equal(mock.calls.length, callsAfterOffline, 'cooldown short-circuits repeated offline calls')
    const offline = router.getStatus()
    assert.equal(offline.nodeA.online, false)
    assert.equal(offline.nodeB.online, false)
    assert.equal(offline.nodeB.cooldownUntil, 1500)
    assert.equal(offline.nodeA.cooldownUntil, undefined)

    let recovered = 0
    router.onNodeBRecovered(() => {
      recovered += 1
    })
    clock.value = 2000
    mock.state.nodeB.health = 'ok'
    const probed = await router.probeNodeB()
    assert.equal(probed, true)
    assert.equal(recovered, 1)
    const online = router.getStatus()
    assert.equal(online.nodeA.online, true)
    assert.equal(online.nodeB.online, true)
    assert.equal(online.nodeB.cooldownUntil, null)
    assert.equal(online.nodeA.checkedAt, online.nodeB.checkedAt)

    mock.state.nodeB.embed = (call) =>
      jsonResponse({ error: 'invalid api key' }, 401)
    await assert.rejects(
      router.embedDocuments([{ text: 'auth fails' }]),
      (error) => error instanceof Eg2EmbedError && error.code === 'EG2_AUTH'
    )
    assert.equal(router.getStatus().nodeB.online, true)
    assert.equal(JSON.stringify(router.getStatus()).includes(API_KEY), false)
  } finally {
    router.dispose()
  }
})

test('service integration: defaults, masking, persistence, router sync, and legacy embed path', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-eg2-test-'))
  const db = new MemoryDb()
  const store = new KbStore({ db, blobsDir: join(dir, 'blobs') })
  const embedCalls = []
  const originalFetch = globalThis.fetch
  const mock = createMockFetch()
  globalThis.fetch = mock.fetchImpl
  const clock = { value: 1000 }
  const service = new KbService({
    store,
    kbs: [{ id: 'kb1', name: 'KB1', description: '' }],
    defaultKbId: 'kb1',
    embeddingModel: 'test:embed',
    embeddingDim: 3,
    embed: async (texts, model) => {
      embedCalls.push({ texts: [...texts], model })
      return texts.map(() => [1, 0, 0])
    },
    now: () => clock.value
  })
  try {
    const initial = await service.getSettings()
    assert.deepEqual(initial.settings, KB_SETTINGS_DEFAULTS)
    assert.deepEqual(initial.defaults, KB_SETTINGS_DEFAULTS)
    assert.equal(initial.settings.eg2Enabled, false)
    assert.equal(initial.defaults.eg2ApiKey, '')
    assert.equal(service.getEmbedMultimodal(), undefined)
    assert.deepEqual(service.getEmbedCapabilities(), {
      text: true,
      image: false,
      audio: false,
      queryText: true,
      documentText: true,
      multimodal: false
    })
    assert.deepEqual(service.getEg2Router().getStatus(), {
      nodeA: { online: null, checkedAt: null, latencyMs: null },
      nodeB: { online: null, checkedAt: null, latencyMs: null, cooldownUntil: null }
    })

    // Legacy @embed path untouched by EG2.
    const legacy = await service.rt.embedTexts(['legacy text'], 'kb1')
    assert.deepEqual(legacy, [[1, 0, 0]])
    assert.deepEqual(embedCalls, [{ texts: ['legacy text'], model: 'test:embed' }])
    assert.equal(mock.calls.length, 0)

    for (const bad of [
      { eg2Enabled: 'yes' },
      { eg2TextUrl: 123 },
      { eg2TextUrl: 'ftp://example.com' },
      { eg2TextUrl: 'not-a-url' },
      { eg2TextUrl: `http://${'a'.repeat(500)}` },
      { eg2MultimodalUrl: 'ws://example.com' },
      { eg2ApiKey: 42 },
      { eg2ApiKey: 'k'.repeat(513) },
      { eg2DirectMultimodalIndex: 'no' },
      { eg2FallbackTranscribeOnOffline: 0 },
      { eg2PreferLocalForQuery: null }
    ]) {
      await assert.rejects(service.updateSettings(bad), (error) => error instanceof InvalidArgumentError)
    }

    const updated = await service.updateSettings({
      eg2Enabled: true,
      eg2TextUrl: ' http://eg2-a.test/ ',
      eg2MultimodalUrl: 'http://eg2-b.test',
      eg2ApiKey: ` ${API_KEY} `,
      eg2DirectMultimodalIndex: false,
      eg2FallbackTranscribeOnOffline: false,
      eg2PreferLocalForQuery: false
    })
    assert.equal(updated.settings.eg2Enabled, true)
    assert.equal(updated.settings.vectorEngineMode, 'eg2')
    assert.equal(updated.settings.eg2Topology, 'dual')
    assert.equal(updated.settings.eg2IngestStrategy, 'transcribe_both')
    assert.equal(updated.settings.eg2TextUrl, 'http://eg2-a.test/')
    assert.equal(updated.settings.eg2MultimodalUrl, 'http://eg2-b.test')
    assert.equal(updated.settings.eg2ApiKey, EG2_API_KEY_MASK)
    assert.equal(updated.settings.eg2DirectMultimodalIndex, true)
    assert.equal(updated.settings.eg2FallbackTranscribeOnOffline, false)
    assert.equal(updated.settings.eg2PreferLocalForQuery, false)
    assert.equal(updated.defaults.eg2ApiKey, '')
    assert.equal(JSON.stringify(updated).includes(API_KEY), false)
    assert.equal(JSON.stringify(await service.getSettings()).includes(API_KEY), false)

    const rows = db.rows('kb_settings')
    const byKey = new Map(rows.map((row) => [row.key, row]))
    assert.deepEqual([...byKey.keys()].sort(), [
      'eg2ApiKey',
      'eg2DirectMultimodalIndex',
      'eg2Enabled',
      'eg2FallbackTranscribeOnOffline',
      'eg2IngestStrategy',
      'eg2MultimodalUrl',
      'eg2PreferLocalForQuery',
      'eg2TextUrl',
      'eg2Topology',
      'vectorEngineMode'
    ])
    assert.equal(JSON.parse(byKey.get('eg2ApiKey').value_json), API_KEY)
    assert.equal(JSON.parse(byKey.get('eg2Enabled').value_json), true)
    assert.equal(JSON.parse(byKey.get('vectorEngineMode').value_json), 'eg2')
    assert.equal(JSON.parse(byKey.get('eg2Topology').value_json), 'dual')
    assert.equal(JSON.parse(byKey.get('eg2IngestStrategy').value_json), 'transcribe_both')
    assert.equal(JSON.parse(byKey.get('eg2DirectMultimodalIndex').value_json), true)

    const router = service.getEg2Router()
    assert.equal(service.getEmbedMultimodal() !== undefined, true)
    assert.equal(service.getEmbedCapabilities().multimodal, true)
    const mm = service.getEmbedMultimodal()
    const vectors = await mm([{ role: 'query', text: 'hello' }])
    assert.equal(vectors.length, 1)
    assert.equal(vectors[0].length, DIM)
    const bHealth = mock.calls.find((call) => call.url === 'http://eg2-b.test/health')
    assert.ok(bHealth, 'router uses updated multimodal URL')
    const bEmbed = mock.calls.find((call) => call.url === 'http://eg2-b.test/v1/embeddings')
    assert.ok(bEmbed)
    assert.equal(bEmbed.headers.authorization, `Bearer ${API_KEY}`)
    assert.deepEqual(bEmbed.body, { input: ['task: search result | query: hello'] })

    // Masked patch preserves the stored key and sends no new row update.
    const rowsBefore = rows.length
    const masked = await service.updateSettings({ eg2ApiKey: EG2_API_KEY_MASK })
    assert.equal(masked.settings.eg2ApiKey, EG2_API_KEY_MASK)
    assert.equal(db.rows('kb_settings').length, rowsBefore)
    const maskedCallsBefore = mock.calls.length
    await service.getEmbedMultimodal()([{ role: 'query', text: 'still masked' }])
    const maskedEmbed = mock.calls.slice(maskedCallsBefore).find((call) => call.url.endsWith('/v1/embeddings'))
    assert.equal(maskedEmbed.headers.authorization, `Bearer ${API_KEY}`)

    // Empty string clears the key and stops sending Authorization.
    const cleared = await service.updateSettings({ eg2ApiKey: '' })
    assert.equal(cleared.settings.eg2ApiKey, '')
    const clearedRow = db.rows('kb_settings').find((row) => row.key === 'eg2ApiKey')
    assert.equal(JSON.parse(clearedRow.value_json), '')
    const clearCallsBefore = mock.calls.length
    await service.getEmbedMultimodal()([{ role: 'query', text: 'no key' }])
    const clearedEmbed = mock.calls.slice(clearCallsBefore).find((call) => call.url.endsWith('/v1/embeddings'))
    assert.equal(clearedEmbed.headers.authorization, undefined)

    // Disabling EG2 removes the multimodal wrapper and the router rejects with EG2_DISABLED.
    const disabled = await service.updateSettings({ eg2Enabled: false })
    assert.equal(disabled.settings.eg2Enabled, false)
    assert.equal(service.getEmbedMultimodal(), undefined)
    assert.deepEqual(service.getEmbedCapabilities(), {
      text: true,
      image: false,
      audio: false,
      queryText: true,
      documentText: true,
      multimodal: false
    })
    await assert.rejects(
      router.embedQuery('disabled'),
      (error) => error instanceof Eg2EmbedError && error.code === 'EG2_DISABLED'
    )

    // Fresh instance decodes persisted settings and syncs its router.
    const freshClock = { value: 2000 }
    const fresh = new KbService({
      store,
      kbs: [{ id: 'kb1', name: 'KB1', description: '' }],
      defaultKbId: 'kb1',
      embeddingModel: 'test:embed',
      embeddingDim: 3,
      now: () => freshClock.value
    })
    try {
      await fresh.refreshSettings()
      const view = await fresh.getSettings()
      assert.equal(view.settings.eg2TextUrl, 'http://eg2-a.test/')
      assert.equal(view.settings.eg2MultimodalUrl, 'http://eg2-b.test')
      assert.equal(view.settings.eg2DirectMultimodalIndex, false)
      assert.equal(view.settings.eg2ApiKey, '')
      assert.equal(view.settings.eg2Enabled, false)
      assert.equal(view.settings.vectorEngineMode, 'framework')
      assert.equal(view.settings.eg2Topology, 'dual')
      assert.equal(view.settings.eg2IngestStrategy, 'transcribe_both')
      assert.equal(view.defaults.eg2ApiKey, '')
    } finally {
      await fresh.dispose()
    }
  } finally {
    await service.dispose()
    globalThis.fetch = originalFetch
    rmSync(dir, { recursive: true, force: true })
  }
})

test('service custom embedMultimodal hook is preserved and exposed in capabilities', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-eg2-custom-'))
  const db = new MemoryDb()
  const store = new KbStore({ db, blobsDir: join(dir, 'blobs') })
  const custom = async (inputs) => inputs.map(() => [0.5, 0.5])
  const service = new KbService({
    store,
    kbs: [{ id: 'kb1', name: 'KB1', description: '' }],
    defaultKbId: 'kb1',
    embeddingModel: 'test:embed',
    embeddingDim: 2,
    embedMultimodal: custom,
    eg2: {
      enabled: false,
      textUrl: 'http://opt-a.test',
      multimodalUrl: 'http://opt-b.test',
      apiKey: 'opt-secret',
      preferLocalForQuery: false
    }
  })
  try {
    assert.equal(service.getEmbedMultimodal(), custom)
    assert.deepEqual(service.getEmbedCapabilities(), {
      text: true,
      image: true,
      audio: true,
      queryText: true,
      documentText: true,
      multimodal: true
    })
    const view = await service.getSettings()
    assert.equal(view.settings.eg2TextUrl, 'http://opt-a.test')
    assert.equal(view.settings.eg2MultimodalUrl, 'http://opt-b.test')
    assert.equal(view.settings.eg2ApiKey, EG2_API_KEY_MASK)
    assert.equal(view.settings.eg2PreferLocalForQuery, false)
    assert.equal(view.defaults.eg2ApiKey, '')
    assert.equal(JSON.stringify(view).includes('opt-secret'), false)
    assert.deepEqual(await service.getEmbedMultimodal()([{ text: 'custom input' }]), [[0.5, 0.5]])
  } finally {
    await service.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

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

  async get(name, query = {}, options = {}) {
    const rows = this.rows(name).filter((row) => matchesMemoryRowQuery(query, row))
    const limit = typeof options?.limit === 'number' ? Math.max(0, Math.trunc(options.limit)) : undefined
    return limit === undefined ? rows : rows.slice(0, limit)
  }

  async upsert(name, rows) {
    for (const row of rows) this.table(name).set(row.id ?? row.key, { ...row })
  }

  async remove(name, query = {}) {
    const table = this.table(name)
    for (const [key, row] of [...table.entries()]) {
      if (matchesMemoryRowQuery(query, row)) table.delete(key)
    }
  }
}

function matchesMemoryRowQuery(query, row) {
  for (const [key, expected] of Object.entries(query ?? {})) {
    if (key === '$and') {
      if (!Array.isArray(expected) || !expected.every((clause) => matchesMemoryRowQuery(clause, row))) return false
      continue
    }
    if (expected instanceof RegExp) {
      if (!expected.test(String(row[key] ?? ''))) return false
      continue
    }
    if (
      expected !== null &&
      typeof expected === 'object' &&
      !Array.isArray(expected) &&
      '$regex' in expected
    ) {
      const pattern = expected.$regex
      if (pattern instanceof RegExp) {
        if (!pattern.test(String(row[key] ?? ''))) return false
      } else if (typeof pattern === 'string') {
        if (!new RegExp(pattern).test(String(row[key] ?? ''))) return false
      } else {
        return false
      }
      continue
    }
    if (Array.isArray(expected)) {
      if (!expected.includes(row[key])) return false
    } else if (row[key] !== expected) {
      return false
    }
  }
  return true
}
