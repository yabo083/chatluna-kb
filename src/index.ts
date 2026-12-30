/**
 * chatluna-kb-v3 entry: Config, inject, apply.
 *
 * Tables are created immediately on startup (zero idle cost); lexical indexing is
 * immediate while vectorization follows runtime settings thresholds persisted in
 * `kb_settings`. Host runtime adapters live in `src/http/chatluna-runtime.ts`.
 */

import { join, resolve } from 'node:path'
import type { Context } from 'cordis'
import { Schema, type InferOutput } from '@chatluna/schema'
import {
  bindEmbed,
  bindRerank,
  bindVector,
  createDatabaseAdapter,
  createFrameworkEmbedController,
  normalizePositiveInt,
  registerCalendarLayer,
  resolveEmbedModel,
  type KbCalendarSource
} from './http/chatluna-runtime.ts'
import {
  BLOB_DIR_NAME,
  KB_SETTINGS_DEFAULTS,
  type KbDocBrief,
  type KbEnricher,
  type KbExtractor,
  type KbOverviewView,
  type KbUpsertSourceInput,
  type KbUpsertSourceResult
} from './types.ts'
import { bindListen, bindVision } from './infra/multimodal.ts'
import { resolveLogger } from './infra/logger.ts'
import {
  KbService,
  detectVectorExact,
  type KbConfigEntry,
  type KbDocBriefScope
} from './service.ts'
import type { KbCatalogEntry } from './infra/policy/acl.ts'
import { KbStore } from './runtime/store.ts'
import { createParserPool } from './media/parsers/worker.ts'
import { registerKbTools, type KbToolsConfig } from './tools/index.ts'
import { registerKbRoutes, type KbRoutesConfig } from './http/routes.ts'

export const name = 'chatluna-kb-v3'
export const inject = ['model', 'database']

const DEFAULT_DATA_DIR = 'data/chatluna/kb-v3'

export { createFrameworkEmbedController, type KbCalendarSource }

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

declare module 'cordis' {
  interface Context {
    kb_service?: KbServiceFacade
  }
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
  const logger = resolveLogger(ctx)
  const rawVector: unknown = ctx.get('chatluna:vector')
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
    readVector: () => ctx.get('chatluna:vector'),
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
    logger
  })

  try {
    await service.refreshKbMeta()
  } catch (error) {
    logger.warn('kb meta load failed: %s', error instanceof Error ? error.message : String(error))
  }
  try {
    await service.refreshRules()
  } catch (error) {
    logger.warn('kb rules load failed: %s', error instanceof Error ? error.message : String(error))
  }
  try {
    await service.refreshSettings()
  } catch (error) {
    logger.warn('kb settings load failed: %s', error instanceof Error ? error.message : String(error))
  }
  try {
    await service.recoverStuckProcessing()
  } catch (error) {
    logger.warn('kb startup recovery failed: %s', error instanceof Error ? error.message : String(error))
  }
  service.recoverPendingTranscriptions().catch((error: unknown) => {
    logger.warn('kb pending transcription recovery failed: %s', error instanceof Error ? error.message : String(error))
  })
  // Warm up idle caches now, and again when the ChatLuna vector service attaches
  // (scheduleIdleWarmup is idempotent) so native fulltext vs memory BM25 is chosen
  // with the vector backend present.
  service.scheduleIdleWarmup()
  ctx.inject(['chatluna:vector'], () => {
    service.scheduleIdleWarmup()
  })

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

  ctx.inject(['chatluna:webui'], (webuiCtx) => {
    webuiCtx.chatluna.webui.addEntry({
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
  ctx.inject(['std:server', 'permissions', 'chatluna:server'], (scope) => {
    registerKbRoutes({ ctx: scope, service, config: routesConfig })
  })
}

export { KbService, KbStore }
export * from './types.ts'
export * from './search/rerank.ts'
export * from './runtime/embed-router.ts'
export { folderMatches, normalizeFolderPath, summarizeFolders, type KbFolderSummary } from './infra/folder-path.ts'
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
} from './infra/policy/acl.ts'
export { normalizeSpec, permissionsFromService, resolveScope, specIncludes } from './infra/policy/scope.ts'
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
} from './infra/security.ts'
export { chunkDocument, parseWikiLinks, buildContextPrefix, countChars, countUtf8Chars } from './infra/chunker.ts'
export { redactSecrets, type RedactionCount, type RedactionResult } from './infra/redact.ts'
export { Bm25Index, guardQuery, rrfFuse } from './index/bm25.ts'
export { createParserPool, parseJob, parseJobSync, ParserError } from './media/parsers/worker.ts'
export { friendlyErrorCode, friendlyErrorMessage } from './infra/friendly-error.ts'
export {
  detectVectorExact,
  isIndexThresholdMet,
  isWithinValidity,
  MAX_VISION_IMAGE_BYTES,
  MAX_VISION_PDF_BYTES,
  vectorNamespace,
  vectorItemId
} from './service.ts'

