/**
 * chatluna-kb-v3 entry: Config, inject, apply.
 *
 * Tables are created immediately on startup (zero idle cost); lexical indexing is
 * immediate while vectorization follows runtime settings thresholds persisted in
 * `kb_settings`. No Go sidecar, no Docker, no iframe.
 */

import { join, resolve } from 'node:path'
import type { Context } from 'cordis'
import { Schema, type InferOutput } from '@chatluna/schema'
import type { VectorHit, VectorItem, VectorSearchOptions, VectorService, VectorStore } from '@chatluna/vector'
import {
  BLOB_DIR_NAME,
  KB_SETTINGS_DEFAULTS,
  type KbCalendarItem,
  type KbDocBrief,
  type KbEnricher,
  type KbExtractor,
  type KbOverviewView,
  type KbUpsertSourceInput,
  type KbUpsertSourceResult
} from './types.ts'
import { bindListen, bindVision } from './multimodal.ts'
import {
  KbService,
  detectVectorExact,
  type EmbedFunction,
  type KbConfigEntry,
  type KbDocBriefScope,
  type KbFrameworkEmbedController,
  type KbFrameworkEmbedSyncInput,
  type KbFrameworkEmbedSyncOutcome
} from './service.ts'
import type { KbCatalogEntry } from './policy/acl.ts'
import { KbStore, type KbDatabase } from './store.ts'
import { createParserPool } from './parser-worker.ts'
import { registerKbTools, type KbToolsConfig } from './tools.ts'
import { registerKbRoutes, type KbRoutesConfig } from './routes.ts'
import { permissionsFromService, resolveScope } from './policy/scope.ts'
import type { CallRerank } from './rerank.ts'
import { isRecord, readField } from './unknown.ts'

export const name = 'chatluna-kb-v3'
export const inject = ['model', 'database']

const DEFAULT_DATA_DIR = 'data/chatluna/kb-v3'
const EMBED_TIMEOUT_MS = 30_000
const VECTOR_OP_TIMEOUT_MS = 15_000
const VECTOR_SEARCH_TIMEOUT_MS = 10_000

export const Config = Schema.object({
  dataDir: Schema.string().default(DEFAULT_DATA_DIR).label('数据目录（blobs/<sha256>.<ext>）'),
  knowledgeBaseId: Schema.string().default('default').label('默认知识库 ID'),
  knowledgeBases: Schema.array(
    Schema.object({
      id: Schema.string().required().label('知识库 ID'),
      name: Schema.string().required().label('名称'),
      description: Schema.string().default('').label('描述'),
      embeddingModel: Schema.string().default('').label('Embedding 模型（provider:model）'),
      embeddingDim: Schema.natural().default(768).label('Embedding 维度')
    })
  )
    .default([{ id: 'default', name: '默认知识库', description: '', embeddingModel: '', embeddingDim: 768 }])
    .label('知识库列表'),
  embeddingModel: Schema.string().default('@embed').label('Embedding 模型地址（默认 @embed，自动解析框架向量角色）'),
  embeddingDim: Schema.natural().default(768).label('Embedding 维度'),
  exact: Schema.boolean().default(true).label('向量精确检索模式（默认开启）'),
  toolPrefix: Schema.string().default('kb_').label('工具名前缀（默认 kb_ → kb_read/kb_write/kb_manage）'),
  workerConcurrency: Schema.natural().default(2).label('Worker 解析并发'),
  rerankEnabled: Schema.boolean().default(true).label('启用 Rerank（默认自动解析框架 @rerank 角色，不可用时自动降级 RRF）'),
  rerankModel: Schema.string().default('@rerank').label('Rerank 模型地址（默认 @rerank）'),
  mediaDir: Schema.string().default('').label('ingest_file 允许的媒体根目录'),
  extraRoots: Schema.array(Schema.string()).default([]).label('ingest_file 额外允许目录'),
  maxUploadMb: Schema.natural().default(50).label('单文件上限 MB'),
  vectorAutoEnabled: Schema.boolean().default(KB_SETTINGS_DEFAULTS.vectorAutoEnabled).label('自动向量化开关'),
  vectorDocsThreshold: Schema.natural().default(KB_SETTINGS_DEFAULTS.vectorDocsThreshold).label('自动向量化篇数阈值（0=忽略）'),
  vectorCharsThreshold: Schema.natural().default(KB_SETTINGS_DEFAULTS.vectorCharsThreshold).label('自动向量化字符阈值（0=忽略）'),
  visionAutoOnUpload: Schema.boolean().default(KB_SETTINGS_DEFAULTS.visionAutoOnUpload).label('图片上传自动 @vision'),
  pdfVisionEnabled: Schema.boolean().default(KB_SETTINGS_DEFAULTS.pdfVisionEnabled).label('扫描 PDF 自动 @vision'),
  pdfVisionMaxPages: Schema.natural().min(1).max(200).default(KB_SETTINGS_DEFAULTS.pdfVisionMaxPages).label('扫描 PDF 自动识别页数上限'),
  audioListenEnabled: Schema.boolean().default(KB_SETTINGS_DEFAULTS.audioListenEnabled).label('音频上传自动 @listen'),
  audioMaxMb: Schema.natural().min(1).max(500).default(KB_SETTINGS_DEFAULTS.audioMaxMb).label('音频单文件上限 MB'),
  visionModel: Schema.string().default(KB_SETTINGS_DEFAULTS.visionModel).label('识图角色模型（默认 @vision）'),
  listenModel: Schema.string().default(KB_SETTINGS_DEFAULTS.listenModel).label('语音转写角色模型（默认 @listen）'),
  publicKbs: Schema.array(Schema.string()).default([]).label('公开知识库（无规则时的默认可读白名单）'),
  rules: Schema.array(
    Schema.object({
      id: Schema.string().description('规则标识，仅用于匹配结果回显'),
      match: Schema.object({
        scene: Schema.union([Schema.const('all'), Schema.const('direct'), Schema.const('group')]).description('会话场景'),
        platform: Schema.string().description('平台名，如 onebot / discord'),
        guildId: Schema.string().description('群号'),
        userId: Schema.string().description('用户 ID'),
        minLevel: Schema.natural().description('最低权限等级 0-5')
      }),
      defaultKb: Schema.string().description('该场景的默认知识库（名称或 ID）'),
      readableKbs: Schema.array(Schema.string()).default([]).description('可读库白名单，* 表示全部'),
      writableKbs: Schema.array(Schema.string()).default([]).description('可写库白名单，空数组=只读'),
      manageableKbs: Schema.array(Schema.string()).default([]).description('可管理（重解析/删除）库白名单')
    })
  )
    .default([])
    .label('路由级权限分流规则')
})

export type KbV3Config = InferOutput<typeof Config>

export interface KbServiceFacade {
  getDocBrief(docId: string, scope: KbDocBriefScope | undefined): Promise<KbDocBrief | undefined>
  listKbs(): KbCatalogEntry[]
  getOverview(activeKbId?: string): Promise<KbOverviewView>
  registerExtractor(extractor: KbExtractor): () => void
  registerEnricher(enricher: KbEnricher): () => void
  upsertBySourceKey(input: KbUpsertSourceInput): Promise<KbUpsertSourceResult>
}

/** Build the public service facade; exported so extension tests can wire it without a Cordis host. */
export function createKbServiceFacade(service: KbService): KbServiceFacade {
  return {
    getDocBrief: (docId, scope) => service.getDocBrief(docId, scope),
    listKbs: () => service.listKbCatalog(),
    getOverview: (activeKbId) => service.getOverview(activeKbId),
    registerExtractor: (extractor) => service.registerExtractor(extractor),
    registerEnricher: (enricher) => service.registerEnricher(enricher),
    upsertBySourceKey: (input) => service.upsertBySourceKey(input)
  }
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

declare module 'cordis' {
  interface Context {
    kb_service?: KbServiceFacade
  }
}

function createDatabaseAdapter(ctx: Context): KbDatabase {
  const database = ctx.database
  return {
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
      )
  }
}

function resolveEmbedModel(model: string): string {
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

function bindEmbed(ctx: Context, model: string): EmbedFunction {
  const resolved = resolveEmbedModel(model)
  return async (texts, overrideModel) => {
    const raw: unknown = ctx.get('chatluna')
    if (typeof raw !== 'object' || raw === null) {
      throw new Error('chatluna embed service unavailable')
    }
    const embed: unknown = Reflect.get(raw, 'embed')
    if (typeof embed !== 'function') {
      throw new Error('chatluna embed verb unavailable')
    }
    const target = overrideModel !== undefined && overrideModel.trim() !== '' ? overrideModel.trim() : resolved
    const result: unknown = await withTimeout(
      Promise.resolve(Reflect.apply(embed, raw, [texts, { model: target }])),
      EMBED_TIMEOUT_MS,
      'chatluna embed'
    )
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

function bindRerank(ctx: Context): CallRerank {
  return async (query, docs, options) => {
    const raw: unknown = ctx.get('chatluna')
    if (typeof raw !== 'object' || raw === null) {
      throw Object.assign(new Error('chatluna rerank service unavailable'), { name: 'NoModelError', code: 'NO_MODEL' })
    }
    const rerank: unknown = Reflect.get(raw, 'rerank')
    if (typeof rerank !== 'function') {
      throw Object.assign(new Error('chatluna rerank verb unavailable'), { name: 'NoModelError', code: 'NO_MODEL' })
    }
    const result: unknown = await Reflect.apply(rerank, raw, [query, docs, options])
    return result
  }
}

function isVectorService(value: unknown): value is VectorService {
  if (typeof value !== 'object' || value === null) return false
  return ['upsert', 'search', 'remove', 'clear'].every((method) => typeof Reflect.get(value, method) === 'function')
}

function bindVector(ctx: Context): VectorStore {
  const getService = (): VectorService | undefined => {
    const service: unknown = ctx.get('vector')
    return isVectorService(service) ? service : undefined
  }
  return {
    get name(): string {
      const service = getService()
      if (service === undefined) return 'chatluna-vector'
      const backend: unknown = Reflect.get(service, 'backend')
      const backendName = readField(backend, 'name')
      return typeof backendName === 'string' ? backendName : 'chatluna-vector'
    },
    upsert: async (ns: string, items: readonly VectorItem[]): Promise<void> => {
      const service = getService()
      if (service === undefined) throw new Error('vector service unavailable')
      await withTimeout(service.upsert(ns, items), VECTOR_OP_TIMEOUT_MS, 'vector upsert')
    },
    search: async (ns: string, embedding: readonly number[], options?: VectorSearchOptions): Promise<readonly VectorHit[]> => {
      const service = getService()
      if (service === undefined) return []
      return withTimeout(service.search(ns, embedding, options), VECTOR_SEARCH_TIMEOUT_MS, 'vector search')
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
    dispose: async (): Promise<void> => undefined
  }
}

function normalizePositiveInt(value: unknown, fallback: number): number {
  const number = Number(value)
  return Number.isFinite(number) && number >= 1 ? Math.trunc(number) : fallback
}

function readServiceMethod(service: unknown, name: string): unknown {
  if (typeof service !== 'object' || service === null) return undefined
  try {
    return Reflect.get(service, name)
  } catch {
    return undefined
  }
}

function callServiceMethod(service: unknown, name: string, args: readonly unknown[]): unknown {
  const method = readServiceMethod(service, name)
  if (typeof method !== 'function') throw new Error(`host service method ${name} unavailable`)
  return Reflect.apply(method, service, args)
}

const CREDENTIAL_KEY_SCHEMA = Schema.object({ apiKey: Schema.string().role('secret') })

/**
 * Host bridge for the framework @embed role: reads the resolved global role and,
 * on explicit request, registers the EG2 OpenAI-compatible provider through
 * `chatluna_config` and patches `chat.model.embed` through `routing`.
 */
export function createFrameworkEmbedController(ctx: Context): KbFrameworkEmbedController {
  const configService = (): unknown => ctx.get('chatluna_config')
  const routingService = (): unknown => ctx.get('routing')
  const webuiService = (): unknown => ctx.get('chatluna_webui')
  const credentialsService = (): unknown => ctx.get('chatluna_credentials')

  const readEmbedModel = (): string | null => {
    const routing = routingService()
    if (typeof routing !== 'object' || routing === null) return null
    try {
      const global: unknown = callServiceMethod(routing, 'rule', ['global'])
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
    if (typeof config !== 'object' || config === null) return false
    if (typeof routing !== 'object' || routing === null) return false
    const configReady =
      typeof readServiceMethod(config, 'entry') === 'function' &&
      typeof readServiceMethod(config, 'create') === 'function' &&
      typeof readServiceMethod(config, 'change') === 'function'
    const routingReady =
      typeof readServiceMethod(routing, 'patch') === 'function' ||
      (typeof readServiceMethod(routing, 'save') === 'function' &&
        typeof readServiceMethod(routing, 'rule') === 'function')
    return configReady && routingReady
  }

  const resolveRouteApiKey = (
    input: KbFrameworkEmbedSyncInput
  ): { value: string | Record<string, string>; createdRef: string | null } => {
    if (input.topology === 'dual') return { value: 'local-eg2', createdRef: null }
    const key = input.apiKey.trim()
    if (key === '') return { value: 'local-eg2', createdRef: null }
    const credentials = credentialsService()
    if (typeof credentials === 'object' && credentials !== null) {
      try {
        const available = readServiceMethod(credentials, 'available')
        if (available === true && typeof readServiceMethod(credentials, 'rewrite') === 'function') {
          const rewritten: unknown = callServiceMethod(credentials, 'rewrite', [{
            schema: CREDENTIAL_KEY_SCHEMA,
            document: { apiKey: '' },
            values: { apiKey: key }
          }])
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
    if (typeof config !== 'object' || config === null) {
      throw new Error('宿主 chatluna_config 服务不可用')
    }
    if (typeof routing !== 'object' || routing === null) {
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
        return callServiceMethod(config, 'entry', [input.providerId])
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
        await callServiceMethod(config, 'change', [{
          id: input.providerId,
          options: { config: previousConfig },
          by: 'kb-eg2',
          reason: 'rollback EG2 provider after @embed patch failure'
        }])
      } else if (typeof readServiceMethod(config, 'erase') === 'function') {
        await callServiceMethod(config, 'erase', [input.providerId, { by: 'kb-eg2' }])
      }
    }
    const revokeCreatedRef = (): void => {
      if (keyResult.createdRef === null) return
      const credentials = credentialsService()
      try {
        if (typeof readServiceMethod(credentials, 'revokeReference') === 'function') {
          callServiceMethod(credentials, 'revokeReference', [keyResult.createdRef])
        }
      } catch {
        // Best-effort cleanup only; the provider rollback is authoritative.
      }
    }
    try {
      if (existed) {
        await callServiceMethod(config, 'change', [{
          id: input.providerId,
          options: { config: nextConfig },
          by: 'kb-eg2',
          reason: 'register EG2 local embedding provider'
        }])
      } else {
        await callServiceMethod(config, 'create', [{
          name: '@chatluna/provider-aisdk',
          id: input.providerId,
          parent: 'models',
          config: nextConfig,
          by: 'kb-eg2'
        }])
      }
    } catch (error) {
      revokeCreatedRef()
      throw error
    }
    try {
      if (typeof readServiceMethod(routing, 'patch') === 'function') {
        await callServiceMethod(routing, 'patch', [
          'global',
          'chat.model',
          { embed: { model: input.modelAddress } },
          { by: 'kb-eg2' }
        ])
      } else {
        const global: unknown = callServiceMethod(routing, 'rule', ['global'])
        const globalRecord = isRecord(global) ? global : {}
        const values = isRecord(globalRecord['values']) ? globalRecord['values'] : {}
        const chatModel = isRecord(values['chat.model']) ? values['chat.model'] : {}
        await callServiceMethod(routing, 'save', [
          {
            ...globalRecord,
            values: {
              ...values,
              'chat.model': { ...chatModel, embed: { model: input.modelAddress } }
            }
          },
          { by: 'kb-eg2' }
        ])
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
    const webui = webuiService()
    try {
      const refresh = readServiceMethod(webui, 'refresh')
      if (typeof refresh === 'function') {
        const refreshed: unknown = Reflect.apply(refresh, webui, ['providers'])
        if (typeof refreshed === 'object' && refreshed !== null) {
          const then = Reflect.get(refreshed, 'then')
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

export async function apply(ctx: Context, config: KbV3Config) {
  // Tables are created immediately on startup; idle cost is zero.
  ctx.model.extend(
    'kb_documents',
    {
      id: 'string',
      kb_id: 'string',
      title: 'string',
      file_name: 'string',
      source_path: 'string',
      folder_path: 'string',
      content_sha256: 'string',
      storage_id: 'string',
      kind: 'string',
      parent_doc_id: { type: 'string', nullable: true },
      anchor_chunk_index: 'integer',
      mime: 'string',
      byte_size: 'integer',
      width: { type: 'integer', nullable: true },
      height: { type: 'integer', nullable: true },
      status: 'string',
      error_message: { type: 'string', nullable: true },
      chunk_count: 'integer',
      char_count: 'integer',
      toc_json: 'text',
      meta_json: 'text',
      doc_date: { type: 'string', nullable: true },
      effective_from: { type: 'string', nullable: true },
      effective_until: { type: 'string', nullable: true },
      created_at: 'integer',
      updated_at: 'integer'
    },
    {
      primary: 'id',
      indexes: [['kb_id'], ['parent_doc_id'], ['status'], ['content_sha256'], ['storage_id'], ['kb_id', 'updated_at']]
    }
  )
  ctx.model.extend(
    'kb_meta',
    {
      id: 'string',
      name: 'string',
      description: 'text',
      embedding_model: 'string',
      embedding_dim: 'integer',
      deleted: { type: 'boolean', initial: false },
      updated_at: 'integer'
    },
    {
      primary: 'id',
      indexes: [['deleted']]
    }
  )
  ctx.model.extend(
    'kb_rules',
    {
      id: 'string',
      payload_json: 'text',
      order_index: 'integer',
      updated_at: 'integer'
    },
    {
      primary: 'id',
      indexes: [['order_index']]
    }
  )
  ctx.model.extend(
    'kb_settings',
    {
      key: 'string',
      value_json: 'text',
      updated_at: 'integer'
    },
    {
      primary: 'key'
    }
  )
  ctx.model.extend(
    'kb_chunks',
    {
      id: 'string',
      kb_id: 'string',
      doc_id: 'string',
      chunk_index: 'integer',
      section_title: 'string',
      heading_path: 'string',
      heading_level: 'integer',
      page_no: { type: 'integer', nullable: true },
      context_prefix: 'string',
      char_count: 'integer',
      content: 'text'
    },
    {
      primary: 'id',
      indexes: [['kb_id'], ['doc_id', 'chunk_index']]
    }
  )

  const dataDir = resolve(process.cwd(), config.dataDir || DEFAULT_DATA_DIR)
  const store = new KbStore({
    db: createDatabaseAdapter(ctx),
    blobsDir: join(dataDir, BLOB_DIR_NAME)
  })

  const kbs: KbConfigEntry[] = config.knowledgeBases.map((kb) => ({
    id: kb.id,
    name: kb.name,
    description: kb.description,
    ...(kb.embeddingModel === '' ? {} : { embeddingModel: kb.embeddingModel }),
    embeddingDim: kb.embeddingDim
  }))
  if (!kbs.some((kb) => kb.id === config.knowledgeBaseId)) {
    kbs.unshift({
      id: config.knowledgeBaseId,
      name: config.knowledgeBaseId,
      description: '',
      embeddingDim: config.embeddingDim
    })
  }

  const workerConcurrency = normalizePositiveInt(config.workerConcurrency, 2)
  const parserPool = createParserPool({ concurrency: workerConcurrency })
  const rawVector: unknown = ctx.get('vector')
  const effectiveEmbedModel = resolveEmbedModel(config.embeddingModel)
  const effectiveRerankModel = config.rerankModel.trim() === '' ? '@rerank' : config.rerankModel.trim()
  const service = new KbService({
    store,
    parserPool,
    kbs,
    defaultKbId: config.knowledgeBaseId,
    rules: config.rules,
    embeddingModel: effectiveEmbedModel,
    embeddingDim: config.embeddingDim,
    toolPrefix: config.toolPrefix,
    exact: config.exact,
    vectorExact: detectVectorExact(rawVector),
    readVector: () => ctx.get('vector'),
    concurrency: workerConcurrency,
    vector: bindVector(ctx),
    embed: bindEmbed(ctx, effectiveEmbedModel),
    frameworkEmbed: createFrameworkEmbedController(ctx),
    parser: (job) => parserPool.parse(job),
    vision: bindVision(ctx),
    listen: bindListen(ctx),
    callRerank: config.rerankEnabled ? bindRerank(ctx) : undefined,
    rerank: { enabled: config.rerankEnabled, model: effectiveRerankModel },
    settings: {
      vectorAutoEnabled: config.vectorAutoEnabled,
      vectorDocsThreshold: config.vectorDocsThreshold,
      vectorCharsThreshold: config.vectorCharsThreshold,
      visionAutoOnUpload: config.visionAutoOnUpload,
      pdfVisionEnabled: config.pdfVisionEnabled,
      pdfVisionMaxPages: config.pdfVisionMaxPages,
      audioListenEnabled: config.audioListenEnabled,
      audioMaxMb: config.audioMaxMb,
      visionModel: config.visionModel,
      listenModel: config.listenModel
    },
    logger: ctx.logger
  })

  try {
    await service.refreshKbMeta()
  } catch (error) {
    ctx.logger.warn('kb meta load failed: %s', error instanceof Error ? error.message : String(error))
  }
  try {
    await service.refreshRules()
  } catch (error) {
    ctx.logger.warn('kb rules load failed: %s', error instanceof Error ? error.message : String(error))
  }
  try {
    await service.refreshSettings()
  } catch (error) {
    ctx.logger.warn('kb settings load failed: %s', error instanceof Error ? error.message : String(error))
  }
  try {
    await service.recoverStuckProcessing()
  } catch (error) {
    ctx.logger.warn('kb startup recovery failed: %s', error instanceof Error ? error.message : String(error))
  }
  service.recoverPendingTranscriptions().catch((error: unknown) => {
    ctx.logger.warn('kb pending transcription recovery failed: %s', error instanceof Error ? error.message : String(error))
  })
  service.scheduleIdleWarmup()

  ctx.effect(() => async () => {
    await service.dispose()
    await parserPool.dispose()
  })

  const facade: KbServiceFacade = createKbServiceFacade(service)
  ctx.provide('kb_service', facade)

  // Soft-register the slate `kb` layer into ctx.get('calendar') when M1 is loaded.
  registerCalendarLayer(ctx, config, service)

  const toolsConfig: KbToolsConfig = {
    knowledgeBaseId: config.knowledgeBaseId,
    publicKbs: config.publicKbs,
    mediaDir: config.mediaDir,
    extraRoots: config.extraRoots,
    toolPrefix: config.toolPrefix,
    rules: config.rules,
    getRules: () => service.getRules()
  }
  ctx.inject(['tools'], (scope) => {
    registerKbTools(scope, { service, config: toolsConfig })
  })

  ctx.inject(['chatluna_webui'], (webuiCtx) => {
    webuiCtx.chatluna_webui.addEntry({
      baseUrl: import.meta.url,
      source: '../client/index.ts',
      bundle: '../dist/client.js'
    })
  })

  const routesConfig: KbRoutesConfig = {
    knowledgeBaseId: config.knowledgeBaseId,
    publicKbs: config.publicKbs,
    maxUploadMb: normalizePositiveInt(config.maxUploadMb, 50),
    rules: config.rules,
    getRules: () => service.getRules()
  }
  ctx.inject(['server', 'permissions', 'chatluna_server'], (scope) => {
    registerKbRoutes({ ctx: scope, service, config: routesConfig })
  })
}

function registerCalendarLayer(ctx: Context, config: KbV3Config, service: KbService): void {
  const calendar: unknown = ctx.get('calendar')
  if (typeof calendar !== 'object' || calendar === null) return
  const registerSource: unknown = Reflect.get(calendar, 'registerSource')
  if (typeof registerSource !== 'function') return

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
    const dispose: unknown = Reflect.apply(registerSource, calendar, [provider])
    if (typeof dispose === 'function') {
      ctx.effect(() => () => {
        Reflect.apply(dispose, undefined, [])
      })
    }
  } catch (error) {
    ctx.logger.warn('kb calendar layer registration failed: %s', error instanceof Error ? error.message : String(error))
  }
}

export { KbService, KbStore }
export * from './types.ts'
export * from './rerank.ts'
export * from './embed-router.ts'
export { folderMatches, normalizeFolderPath, summarizeFolders, type KbFolderSummary } from './folder-path.ts'
export {
  assertKb,
  assertKnowledge,
  canDelete,
  denied,
  filterKbs,
  invalid,
  InvalidArgumentError,
  PermissionError,
  resolveKbTarget
} from './policy/acl.ts'
export { normalizeSpec, permissionsFromService, resolveScope, specIncludes } from './policy/scope.ts'
export {
  assertSafeRelativePath,
  assertSafeUpload,
  checkZipBomb,
  detectMagic,
  extractSafeZip,
  fetchSafeRemoteUrl,
  isRestrictedAddress,
  resolveInsideRoot,
  SecurityError,
  type SafeAddress,
  type SafeFetchOptions,
  type SafeFetchResult,
  type SafeRequestImpl,
  type SafeRequestOptions,
  type SafeTransportResponse,
  ZipBombError
} from './security.ts'
export { chunkDocument, parseWikiLinks, buildContextPrefix, countChars, countUtf8Chars } from './chunker.ts'
export { redactSecrets, type RedactionCount, type RedactionResult } from './redact.ts'
export { Bm25Index, guardQuery, rrfFuse } from './bm25.ts'
export { createParserPool, parseJob, parseJobSync, ParserError } from './parser-worker.ts'
export { friendlyErrorCode, friendlyErrorMessage } from './friendly-error.ts'
export {
  detectVectorExact,
  isIndexThresholdMet,
  isWithinValidity,
  MAX_VISION_IMAGE_BYTES,
  MAX_VISION_PDF_BYTES,
  vectorNamespace,
  vectorItemId
} from './service.ts'
