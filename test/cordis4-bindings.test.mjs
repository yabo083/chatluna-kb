import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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

const urls = new Map()
for (const [specifier, source] of STUBS) {
  urls.set(specifier, `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const url = urls.get(specifier)
    if (url !== undefined) return { url, shortCircuit: true }
    return nextResolve(specifier, context)
  }
})

const { resolveLogger } = await import('../src/infra/logger.ts')
const { apply } = await import('../src/index.ts')
const { KbService } = await import('../src/service.ts')

test('resolveLogger falls back to a frozen no-op logger when std:logger and ctx.logger are absent', () => {
  const logger = resolveLogger({ get: () => undefined })
  assert.equal(typeof logger.error, 'function')
  assert.equal(typeof logger.warn, 'function')
  assert.equal(typeof logger.info, 'function')
  assert.equal(typeof logger.debug, 'function')
  logger.error('ignored %s', 'arg')
  logger.warn('ignored')
  logger.info('ignored')
  logger.debug('ignored')
  assert.equal(Object.isFrozen(logger), true)

  const bare = resolveLogger(undefined)
  bare.warn('still safe')
  assert.equal(Object.isFrozen(bare), true)

  const throwing = {
    get() {
      throw new Error('std:logger unavailable')
    }
  }
  assert.equal(Object.isFrozen(resolveLogger(throwing)), true)
})

test('resolveLogger invokes the std:logger factory with the scope and preserves receivers', () => {
  const calls = []
  const factory = (name) => ({
    marker: name,
    error(message, ...args) {
      calls.push(['error', this.marker, message, ...args])
    },
    warn(message, ...args) {
      calls.push(['warn', this.marker, message, ...args])
    },
    info(message, ...args) {
      calls.push(['info', this.marker, message, ...args])
    },
    debug(message, ...args) {
      calls.push(['debug', this.marker, message, ...args])
    }
  })
  const ctx = {
    get(name) {
      return name === 'std:logger' ? factory : undefined
    },
    logger: { warn() { throw new Error('legacy logger must not win') } }
  }
  const scoped = resolveLogger(ctx, 'kb-v3-test')
  scoped.error('failed %s', 'here')
  scoped.warn('warned', 1, 2)
  scoped.info('info')
  scoped.debug('debug')
  assert.deepEqual(calls, [
    ['error', 'kb-v3-test', 'failed %s', 'here'],
    ['warn', 'kb-v3-test', 'warned', 1, 2],
    ['info', 'kb-v3-test', 'info'],
    ['debug', 'kb-v3-test', 'debug']
  ])

  const defaultScope = resolveLogger(ctx)
  defaultScope.warn('default scope')
  assert.deepEqual(calls.at(-1), ['warn', 'chatluna-kb-v3', 'default scope'])

  const directSink = {
    mark: 'direct',
    warn(message, ...args) {
      calls.push(['direct', this.mark, message, ...args])
    }
  }
  const direct = resolveLogger({ get: () => directSink }, 'unused')
  direct.warn('hello', 'world')
  direct.info('missing method maps to noop')
  assert.deepEqual(calls.at(-1), ['direct', 'direct', 'hello', 'world'])
})

test('resolveLogger falls back to a ctx.logger mock and maps missing methods to no-ops', () => {
  const seen = []
  const legacy = {
    label: 'legacy',
    warn(message, ...args) {
      seen.push([this.label, message, ...args])
    }
  }
  const logger = resolveLogger({ logger: legacy })
  logger.warn('legacy warning %s', 'x')
  logger.error('missing error method')
  logger.info('missing info method')
  logger.debug('missing debug method')
  assert.deepEqual(seen, [['legacy', 'legacy warning %s', 'x']])
})

test('apply wires Cordis 4 bindings: std:server routes, chatluna:webui entry, chatluna:vector warmup', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'kb-cordis4-'))
  const originalSchedule = KbService.prototype.scheduleIdleWarmup
  let warmupCalls = 0
  KbService.prototype.scheduleIdleWarmup = function scheduleWarmupSpy(...args) {
    warmupCalls += 1
    return originalSchedule.apply(this, args)
  }
  const cleanups = []
  try {
    const injections = []
    const provided = new Map()
    const extended = []
    const database = {
      async get() {
        return []
      },
      async upsert() {},
      async remove() {},
      eval() {
        return 0
      }
    }
    const ctx = {
      database,
      model: {
        extend(...args) {
          extended.push(args)
        }
      },
      get() {
        return undefined
      },
      provide(name, value) {
        provided.set(name, value)
      },
      inject(names, callback) {
        injections.push({ names: [...names], callback })
        return {}
      },
      effect(setup) {
        const dispose = setup()
        cleanups.push(dispose)
        return () => {}
      },
      emit() {}
    }
    const config = {
      dataDir,
      knowledgeBaseId: 'default',
      knowledgeBases: [
        { id: 'default', name: 'Default', description: '', embeddingModel: '', embeddingDim: 768 }
      ],
      embeddingModel: '@embed',
      embeddingDim: 768,
      exact: true,
      toolPrefix: 'kb_',
      workerConcurrency: 1,
      rerankEnabled: false,
      rerankModel: '@rerank',
      mediaDir: '',
      extraRoots: [],
      maxUploadMb: 50,
      vectorAutoEnabled: false,
      vectorDocsThreshold: 0,
      vectorCharsThreshold: 0,
      visionAutoOnUpload: false,
      pdfVisionEnabled: false,
      pdfVisionMaxPages: 1,
      audioListenEnabled: false,
      audioMaxMb: 10,
      visionModel: '@vision',
      listenModel: '@listen',
      publicKbs: [],
      rules: []
    }

    await apply(ctx, config)
    assert.equal(extended.length, 5)
    assert.ok(provided.has('kb_service'))
    assert.equal(warmupCalls, 1)
    assert.equal('logger' in ctx, false)

    const names = injections.map((entry) => entry.names)
    assert.ok(names.some((entry) => entry.length === 1 && entry[0] === 'tools'))
    assert.ok(names.some((entry) => entry.length === 1 && entry[0] === 'chatluna:vector'))
    assert.ok(names.some((entry) => entry.length === 1 && entry[0] === 'chatluna:webui'))
    assert.ok(
      names.some(
        (entry) =>
          entry.length === 3 &&
          entry[0] === 'std:server' &&
          entry[1] === 'permissions' &&
          entry[2] === 'chatluna:server'
      )
    )

    const webuiInjection = injections.find((entry) => entry.names[0] === 'chatluna:webui')
    assert.ok(webuiInjection !== undefined)
    const entries = []
    webuiInjection.callback({
      chatluna: {
        webui: {
          addEntry(entry) {
            entries.push(entry)
          }
        }
      }
    })
    assert.equal(entries.length, 1)
    assert.equal(entries[0].bundle, '../dist/client.js')
    assert.equal(entries[0].source, '../client/index.ts')
    assert.ok(String(entries[0].baseUrl).startsWith('file:'))

    const routes = []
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
    const authServer = {
      async authenticate(req) {
        const header = req.headers.get('authorization')
        if (header !== 'Bearer good-token') throw new Error('invalid token')
      }
    }
    const permissions = {
      async levelOf() {
        return 5
      }
    }
    const serverInjection = injections.find((entry) => entry.names[0] === 'std:server')
    assert.ok(serverInjection !== undefined)
    serverInjection.callback({
      std: { server },
      permissions,
      get(name) {
        if (name === 'chatluna:server') return authServer
        if (name === 'permissions') return permissions
        return undefined
      }
    })
    const overview = routes.find((route) => route.method === 'GET' && route.path === '/api/kb/overview')
    assert.ok(overview !== undefined)
    const req = {
      method: 'GET',
      params: {},
      query: new URLSearchParams(),
      headers: new Headers()
    }
    const res = { headers: new Headers(), status: 200 }
    await assert.rejects(overview.fn(req, res), (error) => {
      assert.equal(error?.name, 'ApiError')
      assert.equal(error?.code, 'UNAUTHORIZED')
      return true
    })

    const vectorInjection = injections.find((entry) => entry.names[0] === 'chatluna:vector')
    assert.ok(vectorInjection !== undefined)
    vectorInjection.callback({})
    assert.equal(warmupCalls, 2)
  } finally {
    KbService.prototype.scheduleIdleWarmup = originalSchedule
    for (const cleanup of cleanups) {
      if (typeof cleanup === 'function') await cleanup()
    }
    rmSync(dataDir, { recursive: true, force: true })
  }
})
