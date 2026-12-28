/**
 * Host ChatLuna v2 runtime adapters: database, embedding, reranking, vector/fulltext,
 * framework @embed synchronization controller, and optional calendar layer registration.
 */

import type { Context } from 'cordis'
import { Schema } from '@chatluna/schema'
import type { VectorHit, VectorItem, VectorSearchOptions, VectorService, VectorStore } from '@chatluna/vector'
import { permissionsFromService, resolveScope, type ScopeConfig } from '../infra/policy/scope.ts'
import {
  bindHostAiOperation,
  getHostChatLuna,
  getHostAi,
  getHostCalendar,
  getHostConfig,
  getHostCredentials,
  getHostRouting,
  getHostWebUi,
  resolveHostService,
  type HostAiEmbedParams,
  type HostAiRerankParams,
  type HostChatOptions,
  type HostConfigService,
  type HostContextLike,
  type HostCredentialsService,
  type HostEmbedResult,
  type HostRerankResult,
  type HostRoutingService,
  type HostWebUiService
} from '../infra/host-services.ts'
import type { CallRerank } from '../search/rerank.ts'
import type {
  EmbedFunction,
  KbFrameworkEmbedController,
  KbFrameworkEmbedSyncInput,
  KbFrameworkEmbedSyncOutcome,
  KbService
} from '../service.ts'
import type { KbDatabase } from '../runtime/store.ts'
import type {
  KbCalendarItem,
  KbFulltextHit,
  KbFulltextItem,
  KbFulltextNamespaceStats,
  KbFulltextSearchOptions,
  KbJsonValue,
  KbVectorNamespaceStats,
  KbVectorSearchOptions,
  KbVectorStatsOptions,
  KbVectorStore
} from '../types.ts'
import { isRecord, readField } from '../infra/unknown.ts'

const EMBED_TIMEOUT_MS = 30_000
const VECTOR_OP_TIMEOUT_MS = 15_000
const VECTOR_SEARCH_TIMEOUT_MS = 10_000

interface VectorOptionalMethods {
  count?(ns: string): Promise<unknown>
  stats?(ns: string, options?: KbVectorStatsOptions): Promise<unknown>
  namespaces?(): Promise<unknown>
  upsertFulltext?(ns: string, items: readonly KbFulltextItem[]): Promise<unknown>
  searchFulltext?(ns: string, query: string, options?: KbFulltextSearchOptions): Promise<unknown>
  flush?(ns: string): Promise<unknown>
  compact?(ns: string): Promise<unknown>
}

type VectorExtraMethod = keyof VectorOptionalMethods

type HostVectorBackend = VectorStore & VectorOptionalMethods

type HostVectorService = Omit<VectorService, 'search'> &
  VectorOptionalMethods & {
    search(
      ns: string,
      embedding: readonly number[],
      options?: KbVectorSearchOptions | VectorSearchOptions
    ): Promise<readonly VectorHit[]>
  }

export interface KbCalendarSource {
  id: 'kb'
  label: string
  tone: 'slate'
  scope: 'global'
  color: string
  getMonth(input: unknown): Promise<readonly KbCalendarItem[]>
  getDay(input: unknown): Promise<readonly KbCalendarItem[]>
}

export function createDatabaseAdapter(ctx: Context): KbDatabase {
  const database = ctx.database
  const evalFn: unknown = Reflect.get(database, 'eval')
  return {
    supportsCursorOptions: true,
    get: (table, query, options) =>
      Promise.resolve(
        Reflect.apply(
          database.get,
          database,
          options === undefined ? [table, query ?? {}] : [table, query ?? {}, options]
        )
      ),
    upsert: (table, rows) =>
      Promise.resolve(Reflect.apply(database.upsert, database, [table, [...rows]])).then(
        () => undefined
      ),
    remove: (table, query) =>
      Promise.resolve(Reflect.apply(database.remove, database, [table, query])).then(
        () => undefined
      ),
    ...(typeof evalFn === 'function'
      ? {
          count: async (table, query) => {
            const total: unknown = await Promise.resolve(
              Reflect.apply(evalFn, database, [
                table,
                (row: Record<string, unknown>, $: Record<string, (field: unknown) => unknown>) => {
                  const countOp = $['count']
                  if (typeof countOp !== 'function') throw new Error('database eval $.count unavailable')
                  return countOp(row['id'])
                },
                query ?? {}
              ])
            )
            if (typeof total !== 'number' || !Number.isFinite(total)) {
              throw new Error('database eval count returned non-numeric value')
            }
            return Math.max(0, Math.trunc(total))
          }
        }
      : {})
  }
}

export function resolveEmbedModel(model: string): string {
  const trimmed = model.trim()
  return trimmed === '' ? '@embed' : trimmed
}

function withTimeout<T>(task: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  const { promise: timeout, reject } = Promise.withResolvers<never>()
  const timer = setTimeout(() => {
    reject(new Error(`${label} timed out after ${timeoutMs}ms`))
  }, timeoutMs)
  return Promise.race([task, timeout]).finally(() => {
    clearTimeout(timer)
  })
}

export function bindEmbed(ctx: Context, model: string): EmbedFunction {
  const resolved = resolveEmbedModel(model)
  const host: HostContextLike = ctx
  return async (texts, overrideModel) => {
    const target = overrideModel !== undefined && overrideModel.trim() !== '' ? overrideModel.trim() : resolved
    const chatluna = getHostChatLuna(host)
    const ai = getHostAi(host)
    const execute = async (): Promise<unknown> => {
      const chatlunaEmbed = chatluna?.embed
      if (chatluna !== undefined && typeof chatlunaEmbed === 'function') {
        return chatlunaEmbed.call(chatluna, texts, { model: target })
      }
      const createEmbed = ai?.embed
      if (ai === undefined || typeof createEmbed !== 'function') {
        throw new Error(
          chatluna === undefined ? 'chatluna embed service unavailable' : 'chatluna embed verb unavailable'
        )
      }
      const operation = createEmbed.call(ai, target)
      const bound = await bindHostAiOperation<HostAiEmbedParams, Promise<HostEmbedResult>>(operation, {
        timeout: { total: EMBED_TIMEOUT_MS }
      })
      if (bound === undefined) {
        throw new Error(
          chatluna === undefined ? 'chatluna embed service unavailable' : 'chatluna embed verb unavailable'
        )
      }
      return bound.call({ values: texts })
    }
    const result: unknown = await withTimeout(execute(), EMBED_TIMEOUT_MS, 'chatluna embed')
    const embeddings: unknown = readField(result, 'embeddings')
    if (!Array.isArray(embeddings)) throw new Error('embed result missing embeddings')
    const out: number[][] = []
    for (const item of embeddings) {
      if (!Array.isArray(item)) throw new Error('embed result must contain number arrays')
      const vector: number[] = []
      for (const value of item) {
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          throw new Error('embedding must contain finite numbers')
        }
        vector.push(value)
      }
      out.push(vector)
    }
    return out
  }
}

function noModelError(message: string): Error {
  return Object.assign(new Error(message), { name: 'NoModelError', code: 'NO_MODEL' })
}

export function bindRerank(ctx: Context): CallRerank {
  const host: HostContextLike = ctx
  return async (query, docs, options) => {
    const chatluna = getHostChatLuna(host)
    const rerank = chatluna?.rerank
    if (chatluna !== undefined && typeof rerank === 'function') {
      const result: unknown = await rerank.call(chatluna, query, docs, options)
      return result
    }
    const ai = getHostAi(host)
    const createRerank = ai?.rerank
    if (ai === undefined || typeof createRerank !== 'function') {
      throw noModelError(
        chatluna === undefined ? 'chatluna rerank service unavailable' : 'chatluna rerank verb unavailable'
      )
    }
    const requested = options.model.trim()
    const model = requested === '' ? '@rerank' : requested
    const operation = createRerank.call(ai, model)
    const bound = await bindHostAiOperation<HostAiRerankParams, Promise<HostRerankResult>>(operation, {
      signal: options.signal
    })
    if (bound === undefined) throw noModelError('chatluna rerank verb unavailable')
    return await bound.call({
      query,
      documents: docs,
      topN: options.topN
    })
  }
}

function isHostVectorService(value: unknown): value is HostVectorService {
  if (!isRecord(value)) return false
  return ['upsert', 'search', 'remove', 'clear'].every((method) => typeof value[method] === 'function')
}

function isHostVectorBackend(value: unknown): value is HostVectorBackend {
  return isRecord(value)
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function isJsonValue(value: unknown): value is KbJsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every(isJsonValue)
  if (isRecord(value)) return Object.values(value).every(isJsonValue)
  return false
}

function parseFulltextStats(raw: unknown): KbFulltextNamespaceStats | undefined {
  if (!isRecord(raw)) return undefined
  const count = readFiniteNumber(raw['count'])
  if (count === undefined) return undefined
  const out: KbFulltextNamespaceStats = { count }
  if (typeof raw['exists'] === 'boolean') out.exists = raw['exists']
  const docCount = readFiniteNumber(raw['docCount'])
  if (docCount !== undefined) out.docCount = docCount
  const deleted = readFiniteNumber(raw['deleted'])
  if (deleted !== undefined) out.deleted = deleted
  const memDocs = readFiniteNumber(raw['memDocs'])
  if (memDocs !== undefined) out.memDocs = memDocs
  const segments = readFiniteNumber(raw['segments'])
  if (segments !== undefined) out.segments = segments
  const bytes = readFiniteNumber(raw['bytes'])
  if (bytes !== undefined) out.bytes = bytes
  if (typeof raw['loaded'] === 'boolean') out.loaded = raw['loaded']
  const updatedAt = readFiniteNumber(raw['updatedAt'])
  if (updatedAt !== undefined) out.updatedAt = updatedAt
  const termCount = readFiniteNumber(raw['termCount'])
  if (termCount !== undefined) out.termCount = termCount
  const memoryBytes = readFiniteNumber(raw['memoryBytes'])
  if (memoryBytes !== undefined) out.memoryBytes = memoryBytes
  return out
}

function parseVectorNamespaceStats(raw: unknown): KbVectorNamespaceStats {
  if (!isRecord(raw)) return { count: 0, exists: false }
  const count = readFiniteNumber(raw['count']) ?? 0
  const out: KbVectorNamespaceStats = { count }
  if (typeof raw['exists'] === 'boolean') out.exists = raw['exists']
  const dimension = readFiniteNumber(raw['dimension'])
  if (dimension !== undefined) out.dimension = dimension
  const bytes = readFiniteNumber(raw['bytes'])
  if (bytes !== undefined) out.bytes = bytes
  if (typeof raw['exact'] === 'boolean') out.exact = raw['exact']
  if (typeof raw['indexed'] === 'boolean') out.indexed = raw['indexed']
  if (typeof raw['loaded'] === 'boolean') out.loaded = raw['loaded']
  if (typeof raw['quantization'] === 'string') out.quantization = raw['quantization']
  if (typeof raw['mode'] === 'string') out.mode = raw['mode']
  const updatedAt = readFiniteNumber(raw['updatedAt'])
  if (updatedAt !== undefined) out.updatedAt = updatedAt
  const memoryBytes = readFiniteNumber(raw['memoryBytes'])
  if (memoryBytes !== undefined) out.memoryBytes = memoryBytes
  const fulltext = parseFulltextStats(raw['fulltext'])
  if (fulltext !== undefined) out.fulltext = fulltext
  return out
}

function parseFulltextHits(raw: unknown): KbFulltextHit[] {
  if (!Array.isArray(raw)) return []
  const hits: KbFulltextHit[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    const id = item['id']
    const score = item['score']
    if (typeof id !== 'string' || typeof score !== 'number' || !Number.isFinite(score)) continue
    const payload = item['payload']
    hits.push(isJsonValue(payload) ? { id, score, payload } : { id, score })
  }
  return hits
}

export function bindVector(ctx: Context): KbVectorStore {
  const host: HostContextLike = ctx
  const getService = (): HostVectorService | undefined =>
    resolveHostService(host, 'vector', isHostVectorService)
  const getBackend = (): HostVectorBackend | undefined => {
    const service = getService()
    if (service === undefined) return undefined
    const backend: unknown = service.backend
    return isHostVectorBackend(backend) ? backend : undefined
  }
  const hasBackendMethod = (method: VectorExtraMethod): boolean => {
    const service = getService()
    if (service === undefined) return false
    if (typeof service[method] !== 'function') return false
    const backend = getBackend()
    return backend !== undefined && typeof backend[method] === 'function'
  }
  return {
    get name(): string {
      const backend = getBackend()
      const backendName = backend?.name
      return typeof backendName === 'string' ? backendName : 'chatluna-vector'
    },
    get supportsNativeFulltext(): boolean {
      return hasBackendMethod('upsertFulltext') && hasBackendMethod('searchFulltext')
    },
    get supportsNativeStats(): boolean {
      return hasBackendMethod('stats')
    },
    get supportsStructuredFilter(): boolean {
      return hasBackendMethod('stats') || hasBackendMethod('searchFulltext')
    },
    upsert: async (ns: string, items: readonly VectorItem[]): Promise<void> => {
      const service = getService()
      if (service === undefined) throw new Error('vector service unavailable')
      await withTimeout(service.upsert(ns, items), VECTOR_OP_TIMEOUT_MS, 'vector upsert')
    },
    search: async (
      ns: string,
      embedding: readonly number[],
      options?: KbVectorSearchOptions | VectorSearchOptions
    ): Promise<readonly VectorHit[]> => {
      const service = getService()
      if (service === undefined) return []
      const searchFn = service.search
      if (typeof searchFn !== 'function') return []
      const result: unknown = await withTimeout(
        Promise.resolve(searchFn.call(service, ns, embedding, options)),
        VECTOR_SEARCH_TIMEOUT_MS,
        'vector search'
      )
      return Array.isArray(result) ? result : []
    },
    remove: async (ns: string, ids: readonly string[]): Promise<void> => {
      const service = getService()
      if (service === undefined) return
      await withTimeout(service.remove(ns, ids), VECTOR_OP_TIMEOUT_MS, 'vector remove')
    },
    clear: async (ns: string): Promise<void> => {
      const service = getService()
      if (service === undefined) return
      await withTimeout(service.clear(ns), VECTOR_OP_TIMEOUT_MS, 'vector clear')
    },
    count: async (ns: string): Promise<number> => {
      const service = getService()
      if (service === undefined || !hasBackendMethod('count')) return 0
      const count = service.count
      if (typeof count !== 'function') return 0
      const result: unknown = await withTimeout(
        Promise.resolve(count.call(service, ns)),
        VECTOR_SEARCH_TIMEOUT_MS,
        'vector count'
      )
      return readFiniteNumber(result) ?? 0
    },
    stats: async (ns: string, options?: KbVectorStatsOptions): Promise<KbVectorNamespaceStats> => {
      const service = getService()
      if (service === undefined || !hasBackendMethod('stats')) return { count: 0, exists: false }
      const stats = service.stats
      if (typeof stats !== 'function') return { count: 0, exists: false }
      const result: unknown = await withTimeout(
        Promise.resolve(options === undefined ? stats.call(service, ns) : stats.call(service, ns, options)),
        VECTOR_SEARCH_TIMEOUT_MS,
        'vector stats'
      )
      return parseVectorNamespaceStats(result)
    },
    namespaces: async (): Promise<readonly string[]> => {
      const service = getService()
      if (service === undefined || !hasBackendMethod('namespaces')) return []
      const namespaces = service.namespaces
      if (typeof namespaces !== 'function') return []
      const result: unknown = await withTimeout(
        Promise.resolve(namespaces.call(service)),
        VECTOR_SEARCH_TIMEOUT_MS,
        'vector namespaces'
      )
      return Array.isArray(result) ? result.filter((item): item is string => typeof item === 'string') : []
    },
    upsertFulltext: async (ns: string, items: readonly KbFulltextItem[]): Promise<void> => {
      const service = getService()
      if (service === undefined || !hasBackendMethod('upsertFulltext')) {
        throw new Error('vector fulltext service unavailable')
      }
      const upsertFulltext = service.upsertFulltext
      if (typeof upsertFulltext !== 'function') throw new Error('vector fulltext service unavailable')
      await withTimeout(
        Promise.resolve(upsertFulltext.call(service, ns, items)),
        VECTOR_OP_TIMEOUT_MS,
        'vector fulltext upsert'
      )
    },
    searchFulltext: async (
      ns: string,
      query: string,
      options?: KbFulltextSearchOptions
    ): Promise<readonly KbFulltextHit[]> => {
      const service = getService()
      if (service === undefined || !hasBackendMethod('searchFulltext')) return []
      const searchFulltext = service.searchFulltext
      if (typeof searchFulltext !== 'function') return []
      const result: unknown = await withTimeout(
        Promise.resolve(
          options === undefined
            ? searchFulltext.call(service, ns, query)
            : searchFulltext.call(service, ns, query, options)
        ),
        VECTOR_SEARCH_TIMEOUT_MS,
        'vector fulltext search'
      )
      return parseFulltextHits(result)
    },
    flush: async (ns: string): Promise<boolean> => {
      const service = getService()
      if (service === undefined || !hasBackendMethod('flush')) return false
      const flush = service.flush
      if (typeof flush !== 'function') return false
      const result: unknown = await withTimeout(
        Promise.resolve(flush.call(service, ns)),
        VECTOR_OP_TIMEOUT_MS,
        'vector flush'
      )
      return result === true
    },
    compact: async (ns: string): Promise<boolean> => {
      const service = getService()
      if (service === undefined || !hasBackendMethod('compact')) return false
      const compact = service.compact
      if (typeof compact !== 'function') return false
      const result: unknown = await withTimeout(
        Promise.resolve(compact.call(service, ns)),
        VECTOR_OP_TIMEOUT_MS,
        'vector compact'
      )
      return result === true
    },
    dispose: async (): Promise<void> => undefined
  }
}

export function normalizePositiveInt(value: unknown, fallback: number): number {
  const number = Number(value)
  return Number.isFinite(number) && number >= 1 ? Math.trunc(number) : fallback
}

const CREDENTIAL_KEY_SCHEMA = Schema.object({ apiKey: Schema.string().role('secret') })

/**
 * Host bridge for the framework @embed role: reads the resolved global role and,
 * on explicit request, registers the EG2 OpenAI-compatible provider through
 * `chatluna_config` and patches `chat.model.embed` through `routing`.
 */
export function createFrameworkEmbedController(ctx: Context): KbFrameworkEmbedController {
  const host: HostContextLike = ctx
  const configService = (): HostConfigService | undefined => getHostConfig(host)
  const routingService = (): HostRoutingService | undefined => getHostRouting(host)
  const webUiService = (): HostWebUiService | undefined => getHostWebUi(host)
  const credentialsService = (): HostCredentialsService | undefined => getHostCredentials(host)

  const readEmbedModel = (): string | null => {
    const routing = routingService()
    if (routing === undefined) return null
    try {
      const global: unknown = routing.rule('global')
      if (!isRecord(global)) return null
      const values = global['values']
      if (!isRecord(values)) return null
      const chatModel = values['chat.model']
      if (!isRecord(chatModel)) return null
      const embed = chatModel['embed']
      const model = typeof embed === 'string'
        ? embed
        : (isRecord(embed) && typeof embed['model'] === 'string' ? embed['model'] : '')
      const trimmed = model.trim()
      return trimmed === '' ? null : trimmed
    } catch {
      return null
    }
  }

  const isAvailable = (): boolean => {
    const config = configService()
    const routing = routingService()
    if (config === undefined || routing === undefined) return false
    const configReady =
      typeof config.entry === 'function' &&
      typeof config.create === 'function' &&
      typeof config.change === 'function'
    const routingReady =
      typeof routing.patch === 'function' ||
      (typeof routing.save === 'function' && typeof routing.rule === 'function')
    return configReady && routingReady
  }

  const resolveRouteApiKey = (
    input: KbFrameworkEmbedSyncInput
  ): { value: string | Record<string, string>; createdRef: string | null } => {
    if (input.topology === 'dual') return { value: 'local-eg2', createdRef: null }
    const key = input.apiKey.trim()
    if (key === '') return { value: 'local-eg2', createdRef: null }
    const credentials = credentialsService()
    if (credentials !== undefined) {
      try {
        if (credentials.available === true && typeof credentials.rewrite === 'function') {
          const rewritten: unknown = credentials.rewrite({
            schema: CREDENTIAL_KEY_SCHEMA,
            document: { apiKey: '' },
            values: { apiKey: key }
          })
          const field = isRecord(rewritten) ? rewritten['apiKey'] : undefined
          const refId = isRecord(field) ? field['$credential'] : undefined
          if (typeof refId === 'string' && refId !== '') {
            return { value: { $credential: refId }, createdRef: refId }
          }
        }
      } catch {
        // Credential service unavailable or unwritable: fall through to the literal key.
      }
    }
    return { value: key, createdRef: null }
  }

  const syncFrameworkEmbed = async (input: KbFrameworkEmbedSyncInput): Promise<KbFrameworkEmbedSyncOutcome> => {
    const config = configService()
    const routing = routingService()
    if (config === undefined) {
      throw new Error('宿主 chatluna_config 服务不可用')
    }
    if (routing === undefined) {
      throw new Error('宿主 routing 服务不可用')
    }
    const previousEmbedModel = readEmbedModel()
    const keyResult = resolveRouteApiKey(input)
    const route: Record<string, unknown> = {
      id: input.routeId,
      packageName: '@ai-sdk/openai',
      factoryName: 'createOpenAI',
      apiMode: 'chat',
      baseURL: input.baseURL,
      apiKey: keyResult.value,
      displayName: 'EG2 本地向量',
      models: [
        {
          id: input.modelId,
          capabilities: ['embed'],
          contextWindow: 8192
        }
      ]
    }
    const existing: unknown = (() => {
      try {
        return config.entry(input.providerId)
      } catch {
        return undefined
      }
    })()
    const existed = existing !== undefined && existing !== null
    const previousConfig = existed && isRecord(existing) && isRecord(existing['config'])
      ? structuredClone(existing['config'])
      : {}
    const nextConfig = { ...previousConfig, routes: [route] }
    const rollbackProvider = async (): Promise<void> => {
      if (existed) {
        await config.change({
          id: input.providerId,
          options: { config: previousConfig },
          by: 'kb-eg2',
          reason: 'rollback EG2 provider after @embed patch failure'
        })
      } else if (typeof config.erase === 'function') {
        await config.erase(input.providerId, { by: 'kb-eg2' })
      }
    }
    const revokeCreatedRef = (): void => {
      if (keyResult.createdRef === null) return
      const credentials = credentialsService()
      try {
        if (credentials !== undefined && typeof credentials.revokeReference === 'function') {
          credentials.revokeReference(keyResult.createdRef)
        }
      } catch {
        // Best-effort cleanup only; the provider rollback is authoritative.
      }
    }
    try {
      if (existed) {
        await config.change({
          id: input.providerId,
          options: { config: nextConfig },
          by: 'kb-eg2',
          reason: 'register EG2 local embedding provider'
        })
      } else {
        await config.create({
          name: '@chatluna/provider-aisdk',
          id: input.providerId,
          parent: 'models',
          config: nextConfig,
          by: 'kb-eg2'
        })
      }
    } catch (error) {
      revokeCreatedRef()
      throw error
    }
    try {
      if (typeof routing.patch === 'function') {
        await routing.patch(
          'global',
          'chat.model',
          { embed: { model: input.modelAddress } },
          { by: 'kb-eg2' }
        )
      } else {
        const global: unknown = routing.rule('global')
        const globalRecord = isRecord(global) ? global : {}
        const values = isRecord(globalRecord['values']) ? globalRecord['values'] : {}
        const chatModel = isRecord(values['chat.model']) ? values['chat.model'] : {}
        if (typeof routing.save !== 'function') throw new Error('host service method save unavailable')
        await routing.save(
          {
            ...globalRecord,
            values: {
              ...values,
              'chat.model': { ...chatModel, embed: { model: input.modelAddress } }
            }
          },
          { by: 'kb-eg2' }
        )
      }
    } catch (error) {
      let rollbackError: unknown
      try {
        await rollbackProvider()
      } catch (failed) {
        rollbackError = failed
      }
      if (rollbackError === undefined) revokeCreatedRef()
      const secret = input.apiKey.trim()
      const scrub = (text: string): string => secret === '' ? text : text.split(secret).join('***')
      const message = scrub(error instanceof Error ? error.message : String(error))
      const suffix = rollbackError === undefined
        ? ''
        : `（回滚失败：${scrub(rollbackError instanceof Error ? rollbackError.message : String(rollbackError))}）`
      throw new Error(`切换框架 @embed 失败，已回滚提供商配置：${message}${suffix}`)
    }
    const webui = webUiService()
    try {
      const refresh = webui?.refresh
      if (webui !== undefined && typeof refresh === 'function') {
        const refreshed: unknown = refresh.call(webui, 'providers')
        if (typeof refreshed === 'object' && refreshed !== null) {
          const then = readField(refreshed, 'then')
          if (typeof then === 'function') Promise.resolve(refreshed).catch(() => undefined)
        }
      }
    } catch {
      // UI refresh is best-effort; the config transaction already committed.
    }
    return {
      providerId: input.providerId,
      modelAddress: input.modelAddress,
      previousEmbedModel
    }
  }

  return { isAvailable, readEmbedModel, syncFrameworkEmbed }
}


export function registerCalendarLayer(ctx: Context, config: { readonly knowledgeBaseId: string; readonly publicKbs: readonly string[]; readonly rules: ScopeConfig['rules'] }, service: KbService): void {
  const calendar = getHostCalendar(ctx)
  if (calendar === undefined) return

  const scopeOfActor = async (actor: unknown) => {
    const record = isRecord(actor) ? actor : {}
    const platform = readField(record, 'platform')
    const user = readField(record, 'user')
    const guild = readField(record, 'guild') ?? readField(record, 'guildId')
    const channel = readField(record, 'channel') ?? readField(record, 'channelId')
    const isDirect = readField(record, 'isDirect')
    const location: Record<string, unknown> = {}
    if (typeof platform === 'string') location['platform'] = platform
    if (typeof user === 'string') location['user'] = user
    if (typeof guild === 'string') location['guild'] = guild
    if (typeof channel === 'string') location['channel'] = channel
    if (typeof isDirect === 'boolean') location['isDirect'] = isDirect
    return resolveScope(
      { permissions: permissionsFromService(ctx.get('permissions')) },
      {
        rules: config.rules,
        getRules: () => service.getRules(),
        knowledgeBaseId: config.knowledgeBaseId,
        publicKbs: config.publicKbs
      },
      { location, actor: record }
    )
  }

  const scopeOfRange = async (input: unknown) => {
    const record = isRecord(input) ? input : {}
    const actor = readField(record, 'actor')
    const consoleFlag = readField(record, 'console') === true
    // Calendar routes only set `console` after re-verifying the WebUI bearer session.
    if (consoleFlag && !isRecord(actor)) return { readableKbs: ['*'] }
    return scopeOfActor(actor)
  }
  const dateField = (input: unknown, key: string): string | undefined => {
    const raw = isRecord(input) ? readField(input, key) : undefined
    return typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(raw) ? raw : undefined
  }
  const monthField = (input: unknown): string | undefined => {
    const raw = isRecord(input) ? readField(input, 'month') : undefined
    return typeof raw === 'string' && /^\d{4}-\d{2}$/u.test(raw) ? raw : undefined
  }

  const provider: KbCalendarSource = {
    id: 'kb',
    label: '知识库',
    tone: 'slate',
    scope: 'global',
    color: '#64748b',
    async getMonth(input) {
      const month = monthField(input)
      const start = dateField(input, 'start')
      const end = dateField(input, 'end')
      const scope = await scopeOfRange(input)
      return service.listCalendarItems({
        ...(month === undefined ? {} : { month }),
        ...(start === undefined ? {} : { start }),
        ...(end === undefined ? {} : { end }),
        scope
      })
    },
    async getDay(input) {
      const date = dateField(input, 'date')
      const scope = await scopeOfRange(input)
      return service.listCalendarItems({
        ...(date === undefined ? {} : { date }),
        scope
      })
    }
  }

  try {
    const dispose: unknown = calendar.registerSource(provider)
    if (typeof dispose === 'function') {
      ctx.effect(() => () => {
        dispose()
      })
    }
  } catch (error) {
    ctx.logger.warn('kb calendar layer registration failed: %s', error instanceof Error ? error.message : String(error))
  }
}

