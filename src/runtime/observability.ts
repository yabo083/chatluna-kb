/**
 * Stateless engine diagnostics, KB stats/overview, and runtime metrics views.
 */

import type {
  KbBm25CacheStats,
  KbEngineView,
  KbFulltextNamespaceStats,
  KbKbStats,
  KbMetricsRerankerView,
  KbMetricsView,
  KbOverviewView,
  KbVectorEngineMetricsView,
  KbVectorNamespaceMetricsEntry
} from '../types.ts'
import { EG2_DEFAULT_MODEL_ADDRESS } from '../infra/constants.ts'
import {
  fulltextNamespace,
  hasNativeFulltextSupport,
  hasNativeVectorStats,
  hasStructuredFilterSupport,
  isInlineImageAsset,
  isVectorIndexed,
  parseMetaJson,
  vectorNamespace
} from '../infra/meta.ts'
import { settingsThresholdsMet } from './settings-helpers.ts'
import type { KbDocBriefScope } from './types.ts'
import {
  canReadKb,
  isEmbeddingCompatibleWithActiveEngine,
  kbMeta,
  refreshKbMeta
} from './catalog.ts'
import type { KbRuntime } from './kb-runtime.ts'
import { ensureSettingsLoaded } from './settings.ts'

export interface KbRerankSummary {
  readonly enabled: boolean
  readonly model: string
}

export interface KbMetricsSources {
  readonly getBm25CacheStats: () => KbBm25CacheStats
  readonly getVectorSyncStats: () => {
    activeCount: number
    pendingCount: number
    completedCount: number
    failedCount: number
    droppedCount: number
  }
  readonly getTranscribeStats: () => { activeCount: number; pendingCount: number }
  readonly getMultimodalDirectStats: () => { activeCount: number; pendingCount: number }
  readonly getEnrichStats: () => { activeCount: number; pendingCount: number }
  readonly getRerankerMetrics: () => KbMetricsRerankerView
}

export function getEngineView(rt: KbRuntime, rerank: KbRerankSummary): KbEngineView {
  const { exact, exactSource } = rt.syncExactFromBackend()
  const settings = rt.settings
  const vectorEngineMode = settings.vectorEngineMode
  const frameworkEmbedModel = rt.readFrameworkEmbedModel()
  const defaultKbEmbeddingModel = vectorEngineMode === 'eg2'
    ? EG2_DEFAULT_MODEL_ADDRESS
    : (frameworkEmbedModel ?? rt.embeddingModel)
  return {
    threshold: { docs: settings.vectorDocsThreshold, chars: settings.vectorCharsThreshold },
    exact,
    exactConfigured: rt.exactConfigured,
    exactSource,
    toolPrefix: rt.toolPrefix,
    embeddingModel: rt.embeddingModel,
    embeddingDim: rt.embeddingDim,
    vectorEngineMode,
    activeEngine: vectorEngineMode,
    activeEmbeddingModel: defaultKbEmbeddingModel,
    activeEmbeddingDim: rt.activeEmbeddingDim(),
    frameworkEmbedModel,
    frameworkEmbedAligned:
      frameworkEmbedModel !== null && frameworkEmbedModel.startsWith('eg2-local:'),
    eg2Topology: settings.eg2Topology,
    eg2IngestStrategy: settings.eg2IngestStrategy,
    defaultKbEmbeddingModel,
    vectorBackend: rt.vector?.name ?? null,
    rerankEnabled: rerank.enabled,
    rerankModel: rerank.model,
    workerConcurrency: rt.concurrency,
    migration: {
      available: true,
      script: 'scripts/migrate-from-weknora-lite.mjs',
      dryRunByDefault: true,
      embeddingApiCalls: 0
    }
  }
}

function buildVectorEngineMetricsView(
  rt: KbRuntime,
  namespaces: readonly KbVectorNamespaceMetricsEntry[]
): KbVectorEngineMetricsView {
  return {
    backend: rt.vector?.name ?? null,
    fulltextMode: hasNativeFulltextSupport(rt.vector) ? 'native' : 'memory',
    structuredFilter: hasStructuredFilterSupport(rt.vector),
    statsSupported: hasNativeVectorStats(rt.vector),
    namespaces
  }
}

export async function fetchVectorNamespaceMetrics(
  rt: KbRuntime,
  kbId: string,
  dbChunks: number
): Promise<KbVectorNamespaceMetricsEntry | undefined> {
  const vector = rt.vector
  if (vector === undefined || !hasNativeVectorStats(vector) || typeof vector.stats !== 'function') {
    return undefined
  }
  try {
    const stats = await vector.stats(vectorNamespace(kbId), { live: false })
    const vectorCount = Math.max(0, Math.trunc(stats.count))
    let fulltextStats: KbFulltextNamespaceStats | undefined = stats.fulltext
    if (hasNativeFulltextSupport(vector)) {
      try {
        const ftResp = await vector.stats(fulltextNamespace(kbId), { live: false })
        fulltextStats = ftResp.fulltext ?? {
          count: ftResp.count,
          ...(ftResp.exists === undefined ? {} : { exists: ftResp.exists }),
          ...(ftResp.bytes === undefined ? {} : { bytes: ftResp.bytes }),
          ...(ftResp.loaded === undefined ? {} : { loaded: ftResp.loaded }),
          ...(ftResp.memoryBytes === undefined ? {} : { memoryBytes: ftResp.memoryBytes })
        }
      } catch {
        // Leave fulltextStats from primary namespace if dedicated stats call fails.
      }
    }
    const fulltextCount =
      fulltextStats === undefined ? null : Math.max(0, Math.trunc(fulltextStats.count))
    const entry: KbVectorNamespaceMetricsEntry = {
      kbId,
      dbChunks,
      vectorCount,
      fulltextCount,
      drift: dbChunks - vectorCount,
      fulltextDrift: fulltextCount === null ? null : dbChunks - fulltextCount,
      dimension: stats.dimension ?? null,
      exact: stats.exact ?? null,
      mode: stats.mode ?? (stats.exact === true ? 'exact' : stats.exact === false ? 'ivf' : null),
      quantization: stats.quantization ?? null,
      vectorBytes: stats.bytes ?? null,
      fulltextBytes: fulltextStats?.bytes ?? null,
      fulltextSegments: fulltextStats?.segments ?? null,
      loaded: stats.loaded ?? null,
      memoryBytes: stats.memoryBytes ?? null,
      fulltextMemoryBytes: fulltextStats?.memoryBytes ?? null
    }
    rt.cachedVectorStats.set(kbId, entry)
    return entry
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    rt.warn(`failed to read vector stats for ${kbId}: ${message}`)
    return rt.cachedVectorStats.get(kbId)
  }
}

export async function getKbStats(rt: KbRuntime, kbId: string): Promise<KbKbStats> {
  await ensureSettingsLoaded(rt)
  const settings = rt.settings
  const rowDocs = await rt.store.listDocumentsForStats(kbId)
  let docCount = 0
  let nonImageDocCount = 0
  let totalChars = 0
  let chunkCount = 0
  let vectorCount = 0
  let pendingCount = 0
  let processingCount = 0
  let failedCount = 0
  let pendingTranscribeCount = 0
  let completedCount = 0
  for (const doc of rowDocs) {
    if (doc.kb_id !== kbId) continue
    const docChunks = Math.max(0, doc.chunk_count)
    chunkCount += docChunks
    const meta = parseMetaJson(doc.meta_json)
    if (meta['vectorIndexed'] === true) vectorCount += docChunks
    if (isInlineImageAsset(doc)) continue
    docCount += 1
    if (doc.kind !== 'image') {
      nonImageDocCount += 1
      totalChars += Math.max(0, doc.char_count)
    }
    switch (doc.status) {
      case 'pending':
        pendingCount += 1
        break
      case 'processing':
        processingCount += 1
        break
      case 'failed':
        failedCount += 1
        break
      case 'pending_transcribe':
        pendingTranscribeCount += 1
        break
      case 'completed':
        completedCount += 1
        break
    }
  }
  const vectorStats = await fetchVectorNamespaceMetrics(rt, kbId, chunkCount)
  const effectiveVectorCount =
    vectorStats !== undefined ? vectorStats.vectorCount : vectorCount
  const hasVectors =
    vectorStats !== undefined
      ? effectiveVectorCount > 0
      : effectiveVectorCount > 0 || rowDocs.some((doc) => isVectorIndexed(doc))
  if (hasVectors) rt.vectorizedKbs.add(kbId)
  else rt.vectorizedKbs.delete(kbId)
  const thresholdsMet = settingsThresholdsMet(nonImageDocCount, totalChars, settings)
  const vectorEligible = hasVectors || thresholdsMet
  const meta = kbMeta(rt, kbId)
  const expectedEmbeddingModel = rt.defaultKbEmbeddingModel()
  return {
    kbId,
    name: meta.name,
    description: meta.description,
    embeddingModel: meta.embeddingModel,
    embeddingDim: meta.embeddingDim,
    embeddingCompatibleWithActiveEngine:
      isEmbeddingCompatibleWithActiveEngine(rt, meta.embeddingModel, meta.embeddingDim),
    expectedEmbeddingModel,
    totalDocuments: rowDocs.length,
    docCount,
    totalChars,
    thresholdMet: settings.vectorAutoEnabled && vectorEligible,
    indexed: true,
    docsLimit: settings.vectorDocsThreshold,
    charsLimit: settings.vectorCharsThreshold,
    vectorAutoEnabled: settings.vectorAutoEnabled,
    vectorEligible,
    chunkCount,
    vectorCount: effectiveVectorCount,
    pendingCount,
    processingCount,
    failedCount,
    pendingTranscribeCount,
    completedCount,
    ...(vectorStats === undefined ? {} : { vectorStats })
  }
}

export async function getOverview(
  rt: KbRuntime,
  activeKbId?: string,
  scope?: KbDocBriefScope
): Promise<KbOverviewView> {
  await refreshKbMeta(rt)
  const entries = rt.effectiveKbs()
  const allIds = entries.length > 0 ? entries.map((kb) => kb.id) : []
  const kbIds = scope === undefined
    ? allIds
    : allIds.filter((id) => canReadKb(rt, scope, id))
  const kbs = await Promise.all(kbIds.map((id) => getKbStats(rt, id)))
  const active = activeKbId !== undefined && kbIds.includes(activeKbId)
    ? activeKbId
    : (kbIds.includes(rt.defaultKbId) ? rt.defaultKbId : (kbIds[0] ?? ''))
  return { kbs, activeKbId: active }
}

/**
 * Read-only runtime diagnostics snapshot for `GET /api/kb/metrics`.
 * Zero-latency: reads cached counters and cached EG2 node health only.
 */
export function getMetrics(rt: KbRuntime, sources: KbMetricsSources): KbMetricsView {
  const parserPool = rt.parserPool
  const vectorSync = sources.getVectorSyncStats()
  const transcribe = sources.getTranscribeStats()
  const multimodalDirect = sources.getMultimodalDirectStats()
  const enrich = sources.getEnrichStats()
  const status = rt.eg2Router.getStatus()
  const settings = rt.settings
  const topology = settings.eg2Topology
  const nodeA = topology === 'single' ? status.nodeB : status.nodeA
  const nodeB = status.nodeB
  const now = rt.now()
  const cooldownRemainingMs =
    nodeB.cooldownUntil === null ? 0 : Math.max(0, nodeB.cooldownUntil - now)
  const namespaces = [...rt.cachedVectorStats.values()]
  return {
    bm25Cache: sources.getBm25CacheStats(),
    queues: {
      parserPool: {
        workers: parserPool?.workers ?? 0,
        active: parserPool?.active ?? 0,
        pending: parserPool?.pending ?? 0
      },
      vectorSync: {
        activeCount: vectorSync.activeCount,
        pendingCount: vectorSync.pendingCount,
        completedCount: vectorSync.completedCount,
        failedCount: vectorSync.failedCount,
        droppedCount: vectorSync.droppedCount
      },
      transcribe: {
        activeCount: transcribe.activeCount,
        pendingCount: transcribe.pendingCount
      },
      multimodalDirect: {
        activeCount: multimodalDirect.activeCount,
        pendingCount: multimodalDirect.pendingCount
      },
      enrich: {
        activeCount: enrich.activeCount,
        pendingCount: enrich.pendingCount
      }
    },
    reranker: sources.getRerankerMetrics(),
    eg2: {
      enabled: settings.vectorEngineMode === 'eg2',
      topology,
      nodeA: {
        online: nodeA.online,
        latencyMs: nodeA.latencyMs,
        checkedAt: nodeA.checkedAt
      },
      nodeB: {
        online: nodeB.online,
        latencyMs: nodeB.latencyMs,
        checkedAt: nodeB.checkedAt,
        cooldownUntil: nodeB.cooldownUntil,
        cooldownRemainingMs
      }
    },
    vectorEngine: buildVectorEngineMetricsView(rt, namespaces)
  }
}

export async function getMetricsAsync(
  rt: KbRuntime,
  sources: KbMetricsSources
): Promise<KbMetricsView> {
  if (hasNativeVectorStats(rt.vector)) {
    await refreshKbMeta(rt)
    const kbIds = rt.effectiveKbs().map((kb) => kb.id)
    const entries = await Promise.all(
      kbIds.map(async (kbId): Promise<KbVectorNamespaceMetricsEntry | undefined> => {
        const docs = await rt.store.listDocumentsForStats(kbId)
        let dbChunks = 0
        for (const doc of docs) {
          if (doc.kb_id === kbId) dbChunks += Math.max(0, doc.chunk_count)
        }
        return fetchVectorNamespaceMetrics(rt, kbId, dbChunks)
      })
    )
    const namespaces: KbVectorNamespaceMetricsEntry[] = []
    for (const entry of entries) {
      if (entry !== undefined) namespaces.push(entry)
    }
    return {
      ...getMetrics(rt, sources),
      vectorEngine: buildVectorEngineMetricsView(rt, namespaces)
    }
  }
  return getMetrics(rt, sources)
}
