/**
 * Thin infrastructure capability container shared across domain modules.
 *
 * Hard constraint: `KbRuntime` holds ONLY raw infrastructure handles, shared
 * runtime registries/flags, and low-level execution primitives (keyed queue,
 * logging, embedding transport, effective KB lookup). Domain business logic
 * lives in stateless functions under `runtime/`, `index/`, `document/`,
 * `search/`, and `media/`.
 */

import { Eg2EmbedRouter } from './embed-router.ts'
import { KbJobManager } from './job-manager.ts'
import { cloneScopeRules } from '../infra/policy/rules.ts'
import type { ScopeRule } from '../infra/policy/scope.ts'
import type { SafeFetchOptions } from '../infra/security.ts'
import type { KbStore } from './store.ts'
import {
  KB_SETTINGS_DEFAULTS,
  type KbEg2IngestStrategy,
  type KbEg2Topology,
  type KbEmbedMultimodalFunction,
  type KbListenFunction,
  type KbMetaRow,
  type KbParserPoolSource,
  type KbSettings,
  type KbVectorEngineMode,
  type KbVectorNamespaceMetricsEntry,
  type KbVectorStore,
  type KbVisionFunction
} from '../types.ts'
import {
  DEFAULT_EMBEDDING_DIM,
  EG2_DEFAULT_MODEL_ADDRESS,
  EG2_EMBED_SMOKE_DIMENSIONS,
  KB_TOOL_PREFIX_DEFAULT,
  MAX_CACHED_KB_INDEXES,
  MAX_CACHED_TOTAL_CHUNKS
} from '../infra/constants.ts'
import { detectVectorExact, validateEmbeddingVectors } from '../infra/meta.ts'
import {
  defaultBoolean,
  defaultInteger,
  defaultModel,
  defaultNumber,
  defaultSettingApiKey,
  defaultSettingUrl,
  isEg2IngestStrategy,
  isEg2Topology,
  isVectorEngineMode
} from './settings-helpers.ts'
import type {
  EmbedFunction,
  KbConfigEntry,
  KbFrameworkEmbedController,
  KbLogger,
  KbRuntimeOptions,
  ParserFunction
} from './types.ts'

export function buildDefaultSettings(options: Pick<KbRuntimeOptions, 'settings' | 'eg2'>): KbSettings {
  const patch = options.settings
  const eg2Option = options.eg2
  const eg2TextUrlDefault = defaultSettingUrl(eg2Option?.textUrl, KB_SETTINGS_DEFAULTS.eg2TextUrl)
  const eg2MultimodalUrlDefault = defaultSettingUrl(eg2Option?.multimodalUrl, KB_SETTINGS_DEFAULTS.eg2MultimodalUrl)
  const eg2ApiKeyDefault = defaultSettingApiKey(eg2Option?.apiKey)
  const hasNewMode = patch?.vectorEngineMode !== undefined
  const hasNewTopology = patch?.eg2Topology !== undefined
  const hasNewStrategy = patch?.eg2IngestStrategy !== undefined
  const legacyEnabledRaw = patch?.eg2Enabled ?? eg2Option?.enabled
  const legacyDirectRaw = patch?.eg2DirectMultimodalIndex ?? eg2Option?.directMultimodalIndex
  const legacyEnabled = typeof legacyEnabledRaw === 'boolean' ? legacyEnabledRaw : undefined
  const legacyDirect = typeof legacyDirectRaw === 'boolean' ? legacyDirectRaw : undefined
  const vectorEngineMode: KbVectorEngineMode = hasNewMode
    ? (isVectorEngineMode(patch?.vectorEngineMode) ? patch.vectorEngineMode : KB_SETTINGS_DEFAULTS.vectorEngineMode)
    : (legacyEnabled === true ? 'eg2' : 'framework')
  const eg2Topology: KbEg2Topology = hasNewTopology
    ? (isEg2Topology(patch?.eg2Topology) ? patch.eg2Topology : KB_SETTINGS_DEFAULTS.eg2Topology)
    : (hasNewMode
        ? KB_SETTINGS_DEFAULTS.eg2Topology
        : (legacyEnabled === true ? 'dual' : KB_SETTINGS_DEFAULTS.eg2Topology))
  const eg2IngestStrategy: KbEg2IngestStrategy = hasNewStrategy
    ? (isEg2IngestStrategy(patch?.eg2IngestStrategy)
        ? patch.eg2IngestStrategy
        : KB_SETTINGS_DEFAULTS.eg2IngestStrategy)
    : (legacyDirect === false ? 'transcribe_both' : 'vector_first')
  return {
    vectorAutoEnabled: defaultBoolean(patch?.vectorAutoEnabled, KB_SETTINGS_DEFAULTS.vectorAutoEnabled),
    vectorDocsThreshold: defaultInteger(
      patch?.vectorDocsThreshold,
      KB_SETTINGS_DEFAULTS.vectorDocsThreshold,
      0,
      Number.MAX_SAFE_INTEGER
    ),
    vectorCharsThreshold: defaultInteger(
      patch?.vectorCharsThreshold,
      KB_SETTINGS_DEFAULTS.vectorCharsThreshold,
      0,
      Number.MAX_SAFE_INTEGER
    ),
    visionAutoOnUpload: defaultBoolean(patch?.visionAutoOnUpload, KB_SETTINGS_DEFAULTS.visionAutoOnUpload),
    pdfVisionEnabled: defaultBoolean(patch?.pdfVisionEnabled, KB_SETTINGS_DEFAULTS.pdfVisionEnabled),
    pdfVisionMaxPages: defaultInteger(patch?.pdfVisionMaxPages, KB_SETTINGS_DEFAULTS.pdfVisionMaxPages, 1, 200),
    audioListenEnabled: defaultBoolean(patch?.audioListenEnabled, KB_SETTINGS_DEFAULTS.audioListenEnabled),
    audioMaxMb: defaultInteger(patch?.audioMaxMb, KB_SETTINGS_DEFAULTS.audioMaxMb, 1, 500),
    visionModel: defaultModel(patch?.visionModel, KB_SETTINGS_DEFAULTS.visionModel),
    listenModel: defaultModel(patch?.listenModel, KB_SETTINGS_DEFAULTS.listenModel),
    vectorEngineMode,
    eg2Topology,
    eg2IngestStrategy,
    eg2Enabled: vectorEngineMode === 'eg2',
    eg2TextUrl: defaultSettingUrl(patch?.eg2TextUrl, eg2TextUrlDefault),
    eg2MultimodalUrl: defaultSettingUrl(patch?.eg2MultimodalUrl, eg2MultimodalUrlDefault),
    eg2ApiKey: patch?.eg2ApiKey === undefined ? eg2ApiKeyDefault : defaultSettingApiKey(patch.eg2ApiKey),
    eg2DirectMultimodalIndex: vectorEngineMode === 'eg2',
    eg2FallbackTranscribeOnOffline: defaultBoolean(
      patch?.eg2FallbackTranscribeOnOffline,
      eg2Option?.fallbackTranscribeOnOffline ?? KB_SETTINGS_DEFAULTS.eg2FallbackTranscribeOnOffline
    ),
    eg2PreferLocalForQuery: defaultBoolean(
      patch?.eg2PreferLocalForQuery,
      eg2Option?.preferLocalForQuery ?? KB_SETTINGS_DEFAULTS.eg2PreferLocalForQuery
    ),
    eg2MultimodalDistanceThreshold: defaultNumber(
      patch?.eg2MultimodalDistanceThreshold,
      KB_SETTINGS_DEFAULTS.eg2MultimodalDistanceThreshold,
      0,
      1
    ),
    eg2MultimodalMaxSlots: defaultInteger(
      patch?.eg2MultimodalMaxSlots,
      KB_SETTINGS_DEFAULTS.eg2MultimodalMaxSlots,
      1,
      10
    )
  }
}

export function eg2SingleUrlOf(settings: KbSettings): string {
  const textUrl = settings.eg2TextUrl.trim()
  return textUrl !== '' ? textUrl : settings.eg2MultimodalUrl
}

export function routerConfigForSettings(settings: KbSettings): {
  enabled: boolean
  topology: KbEg2Topology
  textUrl: string
  multimodalUrl: string
  apiKey: string
  preferLocalForQuery: boolean
} {
  const enabled = settings.vectorEngineMode === 'eg2'
  if (settings.eg2Topology === 'single') {
    const singleUrl = eg2SingleUrlOf(settings)
    return {
      enabled,
      topology: 'single',
      textUrl: singleUrl,
      multimodalUrl: singleUrl,
      apiKey: settings.eg2ApiKey,
      preferLocalForQuery: settings.eg2PreferLocalForQuery
    }
  }
  return {
    enabled,
    topology: 'dual',
    textUrl: settings.eg2TextUrl,
    multimodalUrl: settings.eg2MultimodalUrl,
    apiKey: settings.eg2ApiKey,
    preferLocalForQuery: settings.eg2PreferLocalForQuery
  }
}

/**
 * Lightweight lifecycle hooks wired once at composition time so lower layers
 * (`runtime/`, `index/`, `document/`) never import higher/sibling domains.
 */
export interface KbRuntimeHooks {
  onFulltextSeededLoaded: (ids: Iterable<string>) => void
  onKbCreated: (kbId: string) => Promise<void>
  cancelAllBackfills: () => void
  scheduleSettingsBackfill: () => void
  schedulePendingMultimodalRecovery: () => void
  cancelEnrichmentsForKb: (kbId: string) => void
  cleanupDeletedKb: (kbId: string) => Promise<void>
}

export class KbRuntime {
  readonly store: KbStore
  readonly kbs: readonly KbConfigEntry[]
  readonly defaultKbId: string
  readonly embeddingModel: string
  readonly embeddingDim: number
  readonly toolPrefix: string
  readonly exactConfigured: boolean
  exact: boolean | null
  exactSource: 'backend' | 'unknown'
  readonly concurrency: number
  readonly vector: KbVectorStore | undefined
  readonly embedFn: EmbedFunction | undefined
  readonly embedMultimodalFn: KbEmbedMultimodalFunction | undefined
  readonly parser: ParserFunction
  readonly visionFn: KbVisionFunction | undefined
  readonly listenFn: KbListenFunction | undefined
  readonly frameworkEmbed: KbFrameworkEmbedController | undefined
  readonly parserPool: KbParserPoolSource | undefined
  readonly safeFetchOptions: SafeFetchOptions | undefined
  readonly now: () => number
  readonly logger: KbLogger | undefined
  readonly maxCachedKbIndexes: number
  readonly maxCachedTotalChunks: number
  readonly eg2Router: Eg2EmbedRouter
  readonly eg2RouterInjected: boolean
  readonly jobs: KbJobManager

  readonly configRules: ScopeRule[]
  runtimeRules: ScopeRule[]
  rulesSource: 'db' | 'config' = 'config'

  readonly defaultSettings: KbSettings
  settings: KbSettings
  settingsLoaded = false

  readonly metaRows = new Map<string, KbMetaRow>()
  readonly vectorizedKbs = new Set<string>()
  readonly vectorPayloadV2Kbs = new Set<string>()
  readonly cachedVectorStats = new Map<string, KbVectorNamespaceMetricsEntry>()

  readonly hooks: KbRuntimeHooks = {
    onFulltextSeededLoaded: () => undefined,
    onKbCreated: async () => undefined,
    cancelAllBackfills: () => undefined,
    scheduleSettingsBackfill: () => undefined,
    schedulePendingMultimodalRecovery: () => undefined,
    cancelEnrichmentsForKb: () => undefined,
    cleanupDeletedKb: async () => undefined
  }

  private readonly readVector: (() => unknown) | undefined
  private readonly queues = new Map<string, Promise<void>>()
  private persistedMarkerWriteChain: Promise<void> = Promise.resolve()
  private disposed = false

  constructor(options: KbRuntimeOptions) {
    this.store = options.store
    this.kbs = options.kbs ?? []
    this.defaultKbId = options.defaultKbId ?? this.kbs[0]?.id ?? 'default'
    this.embeddingModel = options.embeddingModel ?? ''
    this.embeddingDim = options.embeddingDim ?? DEFAULT_EMBEDDING_DIM
    this.toolPrefix = options.toolPrefix ?? KB_TOOL_PREFIX_DEFAULT
    this.exactConfigured = options.exact ?? true
    this.readVector = options.readVector
    const detected = options.vectorExact !== undefined ? options.vectorExact : detectVectorExact(options.vector)
    this.exact = typeof detected === 'boolean' ? detected : null
    this.exactSource = this.exact === null ? 'unknown' : 'backend'
    this.concurrency = options.concurrency ?? 2
    this.parserPool = options.parserPool
    this.vector = options.vector
    this.embedFn = options.embed
    this.embedMultimodalFn = options.embedMultimodal
    this.parser = options.parser
    this.visionFn = options.vision
    this.listenFn = options.listen
    this.frameworkEmbed = options.frameworkEmbed
    this.safeFetchOptions = options.safeFetchOptions
    this.now = options.now ?? (() => Date.now())
    this.logger = options.logger

    const maxKbs = options.maxCachedKbIndexes
    this.maxCachedKbIndexes =
      typeof maxKbs === 'number' && Number.isFinite(maxKbs) && maxKbs >= 1
        ? Math.trunc(maxKbs)
        : MAX_CACHED_KB_INDEXES
    const maxChunks = options.maxCachedTotalChunks
    this.maxCachedTotalChunks =
      typeof maxChunks === 'number' && Number.isFinite(maxChunks) && maxChunks >= 1
        ? Math.trunc(maxChunks)
        : MAX_CACHED_TOTAL_CHUNKS

    this.configRules = cloneScopeRules(options.rules ?? [])
    this.runtimeRules = cloneScopeRules(this.configRules)

    this.defaultSettings = buildDefaultSettings(options)
    this.settings = { ...this.defaultSettings }
    this.eg2RouterInjected = options.eg2Router !== undefined
    const defaultRouterConfig = routerConfigForSettings(this.defaultSettings)
    this.eg2Router = options.eg2Router ?? new Eg2EmbedRouter({
      enabled: this.defaultSettings.vectorEngineMode === 'eg2',
      topology: this.defaultSettings.eg2Topology,
      textUrl: defaultRouterConfig.textUrl,
      multimodalUrl: defaultRouterConfig.multimodalUrl,
      apiKey: this.defaultSettings.eg2ApiKey,
      preferLocalForQuery: this.defaultSettings.eg2PreferLocalForQuery,
      now: this.now,
      log: (message) => {
        this.warn(message)
      }
    })
    if (!this.eg2RouterInjected) {
      this.eg2Router.updateConfig(defaultRouterConfig)
    }

    this.jobs = new KbJobManager({
      maxJobs: 100,
      maxConcurrent: 2,
      warn: (message) => {
        this.warn(message)
      }
    })
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  markDisposed(): void {
    this.disposed = true
  }

  warn(message: string): void {
    try {
      this.logger?.warn?.(message)
    } catch {
      // logging must never affect fail-open retrieval
    }
  }

  info(message: string): void {
    try {
      this.logger?.info?.(message)
    } catch {
      // logging must never affect ingestion
    }
  }

  enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve()
    const run = previous.then(task, task)
    const marker = run.then(
      () => undefined,
      () => undefined
    )
    this.queues.set(key, marker)
    const cleanup = (): void => {
      if (this.queues.get(key) === marker) this.queues.delete(key)
    }
    marker.then(cleanup, cleanup)
    return run
  }

  enqueueKb<T>(kbId: string, task: () => Promise<T>): Promise<T> {
    return this.enqueue(`kb:${kbId}`, task)
  }

  enqueuePersistedMarkerWrite(task: () => Promise<void>): Promise<void> {
    const next = this.persistedMarkerWriteChain.then(task, task)
    this.persistedMarkerWriteChain = next.catch(() => undefined)
    return next
  }

  pendingQueuePromises(): Promise<void>[] {
    return [...this.queues.values()]
  }

  clearState(): void {
    this.vectorizedKbs.clear()
    this.metaRows.clear()
    this.cachedVectorStats.clear()
    this.queues.clear()
  }

  syncExactFromBackend(): { exact: boolean | null; exactSource: 'backend' | 'unknown' } {
    if (this.exact === null && this.readVector !== undefined) {
      const detected = detectVectorExact(this.readVector())
      if (typeof detected === 'boolean') {
        this.exact = detected
        this.exactSource = 'backend'
      }
    }
    return { exact: this.exact, exactSource: this.exactSource }
  }

  readFrameworkEmbedModel(): string | null {
    try {
      const model = this.frameworkEmbed?.readEmbedModel() ?? null
      if (typeof model !== 'string') return null
      const trimmed = model.trim()
      return trimmed === '' ? null : trimmed
    } catch {
      return null
    }
  }

  defaultKbEmbeddingModel(): string {
    if (this.settings.vectorEngineMode === 'eg2') return EG2_DEFAULT_MODEL_ADDRESS
    return this.readFrameworkEmbedModel() ?? this.embeddingModel
  }

  activeEmbeddingDim(): number {
    return this.settings.vectorEngineMode === 'eg2' ? EG2_EMBED_SMOKE_DIMENSIONS : this.embeddingDim
  }

  effectiveKb(kbId: string): KbConfigEntry | undefined {
    const seed = this.kbs.find((kb) => kb.id === kbId)
    const meta = this.metaRows.get(kbId)
    if (meta !== undefined) {
      if (meta.deleted === true) return undefined
      const name = typeof meta.name === 'string' ? meta.name.trim() : ''
      const description = typeof meta.description === 'string' ? meta.description : ''
      const model = typeof meta.embedding_model === 'string' ? meta.embedding_model.trim() : ''
      const dim = Number.isFinite(meta.embedding_dim) && meta.embedding_dim > 0
        ? Math.trunc(meta.embedding_dim)
        : (seed?.embeddingDim ?? this.embeddingDim)
      return {
        id: kbId,
        name: name !== '' ? name : (seed?.name ?? kbId),
        description,
        embeddingModel: model,
        embeddingDim: dim
      }
    }
    return seed
  }

  effectiveKbs(): KbConfigEntry[] {
    const out: KbConfigEntry[] = []
    const seen = new Set<string>()
    for (const seed of this.kbs) {
      seen.add(seed.id)
      const entry = this.effectiveKb(seed.id)
      if (entry !== undefined) out.push(entry)
    }
    for (const row of this.metaRows.values()) {
      if (seen.has(row.id)) continue
      const entry = this.effectiveKb(row.id)
      if (entry !== undefined) out.push(entry)
    }
    return out
  }

  canEmbedTextForKb(_kbId: string): boolean {
    if (this.settings.vectorEngineMode === 'eg2') return true
    return this.embedFn !== undefined
  }

  directMultimodalActive(_kbId: string): boolean {
    return this.settings.vectorEngineMode === 'eg2'
  }

  async embedTexts(
    texts: readonly string[],
    kbId?: string,
    options: { role?: 'document' | 'query' | undefined; title?: string | undefined } = {}
  ): Promise<number[][]> {
    if (this.settings.vectorEngineMode === 'eg2') {
      if (texts.length === 0) return []
      const role = options.role ?? 'document'
      const raw: unknown = role === 'query'
        ? texts.length === 1 && texts[0] !== undefined
          ? [await this.eg2Router.embedQuery(texts[0])]
          : await this.eg2Router.embed(texts.map((text) => ({ role: 'query' as const, text })))
        : await this.eg2Router.embedDocuments(
            texts.map((text) => ({
              text,
              ...(options.title === undefined ? {} : { title: options.title })
            }))
          )
      return validateEmbeddingVectors(raw, texts.length)
    }
    if (this.embedFn === undefined) throw new Error('embed model unavailable')
    const kb = kbId === undefined ? undefined : this.effectiveKb(kbId)
    const kbModel = typeof kb?.embeddingModel === 'string' ? kb.embeddingModel.trim() : ''
    const model = kbModel !== '' ? kbModel : this.defaultKbEmbeddingModel()
    const raw: unknown = await this.embedFn(texts, model === '' ? undefined : model)
    return validateEmbeddingVectors(raw, texts.length)
  }

  syncEg2Router(partial?: {
    enabled?: boolean | undefined
    topology?: KbEg2Topology | undefined
    textUrl?: string | undefined
    multimodalUrl?: string | undefined
    apiKey?: string | undefined
    preferLocalForQuery?: boolean | undefined
  }): void {
    if (partial !== undefined) {
      const patch: {
        enabled?: boolean
        topology?: KbEg2Topology
        textUrl?: string
        multimodalUrl?: string
        apiKey?: string
        preferLocalForQuery?: boolean
      } = {}
      if (partial.enabled !== undefined) patch.enabled = partial.enabled
      if (partial.topology !== undefined) patch.topology = partial.topology
      if (partial.textUrl !== undefined) patch.textUrl = partial.textUrl
      if (partial.multimodalUrl !== undefined) patch.multimodalUrl = partial.multimodalUrl
      if (partial.apiKey !== undefined) patch.apiKey = partial.apiKey
      if (partial.preferLocalForQuery !== undefined) patch.preferLocalForQuery = partial.preferLocalForQuery
      if (Object.keys(patch).length > 0) this.eg2Router.updateConfig(patch)
      return
    }
    if (this.eg2RouterInjected) return
    this.eg2Router.updateConfig(routerConfigForSettings(this.settings))
  }
}
