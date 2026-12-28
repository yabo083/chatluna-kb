/**
 * Stateless EG2 endpoint smoke probing, framework `@embed` alignment, and
 * multimodal embed capability helpers.
 */

import {
  EG2_DEFAULT_REQUEST_TIMEOUT_MS,
  EG2_DEFAULT_TEXT_MODEL,
  EG2_MAX_HEALTH_TIMEOUT_MS,
  Eg2EmbedRouter,
  formatEg2QueryText
} from './embed-router.ts'
import { InvalidArgumentError } from '../infra/policy/acl.ts'
import type {
  KbEg2TestNodeView,
  KbEg2TestResultView,
  KbEg2Topology,
  KbEmbedCapabilities,
  KbEmbedMultimodalFunction,
  KbFrameworkEmbedSyncView
} from '../types.ts'
import { isRecord, readField } from '../infra/unknown.ts'
import {
  EG2_EMBED_SMOKE_DIMENSIONS,
  EG2_FRAMEWORK_MODEL_ADDRESS,
  EG2_FRAMEWORK_MODEL_ID,
  EG2_FRAMEWORK_PROVIDER_ID,
  EG2_FRAMEWORK_ROUTE_ID,
  EG2_SMOKE_TEXT,
  MAX_SETTING_API_KEY_CHARS,
  MAX_SETTING_URL_CHARS
} from '../infra/constants.ts'
import { redactAndClip } from '../infra/meta.ts'
import { isValidSettingUrl, requireEg2Topology } from './settings-helpers.ts'
import { eg2SingleUrlOf, type KbRuntime } from './kb-runtime.ts'
import { ensureSettingsLoaded } from './settings.ts'

function sanitizeEg2Message(raw: string, apiKey: string): string {
  const trimmedKey = apiKey.trim()
  const scrubbed = trimmedKey === '' ? raw : raw.split(trimmedKey).join('***')
  return redactAndClip(scrubbed, 200)
}

async function smokeHealth(
  now: () => number,
  baseUrl: string,
  apiKey: string,
  node: 'single' | 'text' | 'multimodal'
): Promise<{ online: boolean; error: string | null }> {
  const router = new Eg2EmbedRouter({
    topology: node === 'text' ? 'dual' : 'single',
    textUrl: baseUrl,
    multimodalUrl: baseUrl,
    apiKey: node === 'text' ? '' : apiKey,
    preferLocalForQuery: true,
    dimensions: EG2_EMBED_SMOKE_DIMENSIONS,
    healthTimeoutMs: EG2_MAX_HEALTH_TIMEOUT_MS,
    requestTimeoutMs: EG2_DEFAULT_REQUEST_TIMEOUT_MS,
    probeIntervalMs: 0,
    now
  })
  try {
    const online = node === 'text' ? await router.probeNodeA() : await router.probeNodeB()
    return online
      ? { online: true, error: null }
      : { online: false, error: '节点离线或健康检查失败（/health）' }
  } finally {
    router.dispose()
  }
}

function validateSmokeEmbedding(
  body: unknown,
  prefix: string
): { dimension: number | null; error: string | null } {
  if (!isRecord(body) || !Array.isArray(body['data']) || body['data'].length === 0) {
    return { dimension: null, error: `${prefix}向量接口响应缺少 data` }
  }
  const item: unknown = body['data'][0]
  const embedding = isRecord(item) ? item['embedding'] : undefined
  if (!Array.isArray(embedding)) {
    return { dimension: null, error: `${prefix}向量接口响应缺少 embedding` }
  }
  const dimension = embedding.length
  let norm = 0
  for (const value of embedding) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return { dimension, error: `${prefix}返回向量包含无效数值` }
    }
    norm += value * value
  }
  if (!Number.isFinite(norm) || norm <= 0) {
    return { dimension, error: `${prefix}返回向量无法归一化` }
  }
  if (dimension !== EG2_EMBED_SMOKE_DIMENSIONS) {
    return {
      dimension,
      error: `${prefix}返回向量维度为 ${dimension}，需要 ${EG2_EMBED_SMOKE_DIMENSIONS}`
    }
  }
  return { dimension, error: null }
}

async function smokeEmbedText(
  baseUrl: string,
  apiKey: string,
  node: 'single' | 'text' | 'multimodal'
): Promise<{ dimension: number | null; error: string | null }> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json'
  }
  if (node !== 'text' && apiKey !== '') headers['authorization'] = `Bearer ${apiKey}`
  const inputText = formatEg2QueryText(EG2_SMOKE_TEXT)
  const payload = node === 'text'
    ? JSON.stringify({ model: EG2_DEFAULT_TEXT_MODEL, input: [inputText] })
    : JSON.stringify({ input: [inputText] })
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, EG2_DEFAULT_REQUEST_TIMEOUT_MS)
  timer.unref()
  try {
    const response = await globalThis.fetch(`${baseUrl.replace(/\/+$/u, '')}/v1/embeddings`, {
      method: 'POST',
      headers,
      body: payload,
      signal: controller.signal
    })
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => undefined)
      return { dimension: null, error: `认证失败（HTTP ${response.status}），请检查 API Key` }
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      return { dimension: null, error: `向量请求失败（HTTP ${response.status}）` }
    }
    let body: unknown
    try {
      body = await response.json()
    } catch {
      return { dimension: null, error: timedOut ? '向量请求超时' : '向量接口返回了无效 JSON' }
    }
    return validateSmokeEmbedding(body, '')
  } catch {
    return { dimension: null, error: timedOut ? '向量请求超时' : '节点离线或无法连接' }
  } finally {
    clearTimeout(timer)
  }
}

async function smokeEmbedMultimodal(
  baseUrl: string,
  apiKey: string,
  role: 'single' | 'multimodal'
): Promise<{ ok: boolean; dimension: number | null; error: string | null }> {
  const smokePngDataUri =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json'
  }
  if (apiKey !== '') headers['authorization'] = `Bearer ${apiKey}`
  const payload = JSON.stringify({ input: [{ image: smokePngDataUri }] })
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, EG2_DEFAULT_REQUEST_TIMEOUT_MS)
  timer.unref()
  try {
    const response = await globalThis.fetch(`${baseUrl.replace(/\/+$/u, '')}/v1/embeddings`, {
      method: 'POST',
      headers,
      body: payload,
      signal: controller.signal
    })
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => undefined)
      return { ok: false, dimension: null, error: `认证失败（HTTP ${response.status}），请检查 API Key` }
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      return {
        ok: false,
        dimension: null,
        error:
          role === 'single'
            ? `该节点仅支持文本嵌入，不支持图片/音频多模态（HTTP ${response.status}）；若为纯文本 Node A，请改用双节点协同模式`
            : `多模态节点不支持图片/音频嵌入（HTTP ${response.status}），请确认 Node B 运行的是 EG2 740M 多模态服务`
      }
    }
    let body: unknown
    try {
      body = await response.json()
    } catch {
      return {
        ok: false,
        dimension: null,
        error: timedOut ? '多模态向量请求超时' : '多模态向量接口返回了无效 JSON'
      }
    }
    const checked = validateSmokeEmbedding(body, '多模态')
    return { ok: checked.error === null, dimension: checked.dimension, error: checked.error }
  } catch {
    return { ok: false, dimension: null, error: timedOut ? '多模态向量请求超时' : '多模态向量探活连接失败' }
  } finally {
    clearTimeout(timer)
  }
}

async function testEg2Node(
  now: () => number,
  role: 'single' | 'text' | 'multimodal',
  baseUrl: string,
  apiKey: string,
  requireMultimodal = true
): Promise<KbEg2TestNodeView> {
  const startedAt = now()
  const health = await smokeHealth(now, baseUrl, apiKey, role)
  if (!health.online) {
    return {
      role,
      online: false,
      latencyMs: null,
      dimension: null,
      error: sanitizeEg2Message(health.error ?? '节点离线', apiKey)
    }
  }
  const embedded = await smokeEmbedText(baseUrl, apiKey, role)
  if (
    embedded.error === null &&
    (role === 'multimodal' || (role === 'single' && requireMultimodal))
  ) {
    const mm = await smokeEmbedMultimodal(baseUrl, apiKey, role)
    const latencyMs = Math.max(0, now() - startedAt)
    return {
      role,
      online: true,
      latencyMs,
      dimension: mm.ok ? embedded.dimension : mm.dimension,
      error: mm.error === null ? null : sanitizeEg2Message(mm.error, apiKey)
    }
  }
  const latencyMs = Math.max(0, now() - startedAt)
  return {
    role,
    online: true,
    latencyMs,
    dimension: embedded.dimension,
    error: embedded.error === null ? null : sanitizeEg2Message(embedded.error, apiKey)
  }
}

async function runEg2Smoke(
  now: () => number,
  topology: KbEg2Topology,
  textUrl: string,
  multimodalUrl: string,
  apiKey: string,
  options?: { requireMultimodal?: boolean }
): Promise<KbEg2TestResultView> {
  const requireMultimodal = options?.requireMultimodal ?? true
  let nodes: KbEg2TestNodeView[]
  if (topology === 'single') {
    nodes = [await testEg2Node(now, 'single', textUrl, apiKey, requireMultimodal)]
  } else {
    const [textNode, multimodalNode] = await Promise.all([
      testEg2Node(now, 'text', textUrl, '', false),
      testEg2Node(now, 'multimodal', multimodalUrl, apiKey, true)
    ])
    nodes = [textNode, multimodalNode]
  }
  const ok = nodes.length > 0 && nodes.every(
    (node) => node.online && node.dimension === EG2_EMBED_SMOKE_DIMENSIONS && node.error === null
  )
  const firstDimension = nodes[0]?.dimension ?? null
  const dimension = ok
    ? EG2_EMBED_SMOKE_DIMENSIONS
    : (nodes.every((node) => node.dimension !== null && node.dimension === firstDimension) ? firstDimension : null)
  const latencies = nodes
    .map((node) => node.latencyMs)
    .filter((value): value is number => value !== null)
  const latencyMs = latencies.length === 0 ? null : Math.max(...latencies)
  const firstError = nodes.find((node) => node.error !== null)?.error ?? null
  return {
    ok,
    topology,
    dimension,
    latencyMs,
    nodes,
    error: ok ? null : sanitizeEg2Message(firstError ?? 'EG2 端点校验未通过', apiKey)
  }
}

/** Probe an unsaved EG2 candidate endpoint without persisting or echoing the key. */
export async function testEg2Endpoint(rt: KbRuntime, input: unknown): Promise<KbEg2TestResultView> {
  if (!isRecord(input)) throw new InvalidArgumentError('test request must be an object')
  await ensureSettingsLoaded(rt)
  const settings = rt.settings
  const topology = requireEg2Topology(readField(input, 'topology'), 'topology')
  const requireMultimodalRaw = readField(input, 'requireMultimodal')
  if (requireMultimodalRaw !== undefined && typeof requireMultimodalRaw !== 'boolean') {
    throw new InvalidArgumentError('requireMultimodal must be a boolean')
  }
  const requireMultimodal = requireMultimodalRaw ?? true
  const readUrl = (key: 'textUrl' | 'multimodalUrl'): string | undefined => {
    const raw = readField(input, key)
    if (raw === undefined) return undefined
    if (typeof raw !== 'string') throw new InvalidArgumentError(`${key} must be a string`)
    const trimmed = raw.trim()
    if (trimmed === '') throw new InvalidArgumentError(`${key} must not be empty`)
    if (trimmed.length > MAX_SETTING_URL_CHARS) {
      throw new InvalidArgumentError(`${key} exceeds ${MAX_SETTING_URL_CHARS} characters`)
    }
    if (!isValidSettingUrl(trimmed)) throw new InvalidArgumentError(`${key} must be an http(s) URL`)
    return trimmed
  }
  const textCandidate = readUrl('textUrl')
  const multimodalCandidate = readUrl('multimodalUrl')
  const keyRaw = readField(input, 'apiKey')
  let apiKey = settings.eg2ApiKey
  if (keyRaw !== undefined) {
    if (typeof keyRaw !== 'string') throw new InvalidArgumentError('apiKey must be a string')
    const trimmed = keyRaw.trim()
    if (trimmed.length > MAX_SETTING_API_KEY_CHARS) {
      throw new InvalidArgumentError(`apiKey exceeds ${MAX_SETTING_API_KEY_CHARS} characters`)
    }
    if (trimmed !== '') apiKey = trimmed
  }
  if (topology === 'single') {
    const singleUrl = textCandidate ?? multimodalCandidate ?? eg2SingleUrlOf(settings)
    return runEg2Smoke(rt.now, 'single', singleUrl, singleUrl, apiKey, { requireMultimodal })
  }
  const textUrl = textCandidate ?? settings.eg2TextUrl
  const multimodalUrl = multimodalCandidate ?? settings.eg2MultimodalUrl
  return runEg2Smoke(rt.now, 'dual', textUrl, multimodalUrl, apiKey)
}

/** Register/update the EG2 provider and switch framework @embed after a saved-settings smoke test. */
export async function syncFrameworkEmbed(rt: KbRuntime, input: unknown): Promise<KbFrameworkEmbedSyncView> {
  if (!isRecord(input) || input['confirm'] !== true) {
    throw new InvalidArgumentError('confirm must be true')
  }
  await ensureSettingsLoaded(rt)
  const settings = rt.settings
  const topology = settings.eg2Topology
  const singleUrl = eg2SingleUrlOf(settings)
  // Framework @embed only issues text embeddings against the single node or dual Node A;
  // on-demand dual Node B may be powered off and must not block aligning framework @embed.
  const smokeNode =
    topology === 'single'
      ? await testEg2Node(rt.now, 'single', singleUrl, settings.eg2ApiKey, false)
      : await testEg2Node(rt.now, 'text', settings.eg2TextUrl, '', false)
  if (!smokeNode.online || smokeNode.dimension !== EG2_EMBED_SMOKE_DIMENSIONS || smokeNode.error !== null) {
    throw new InvalidArgumentError(
      `EG2 端点校验失败：${smokeNode.error ?? '请检查端点地址与 API Key'}`
    )
  }
  const controller = rt.frameworkEmbed
  let available = false
  try {
    available = controller !== undefined && controller.isAvailable()
  } catch {
    available = false
  }
  if (controller === undefined || !available) {
    return {
      supported: false,
      synced: false,
      providerId: null,
      modelAddress: null,
      previousEmbedModel: null,
      reason: '当前环境未加载宿主配置或路由服务，无法同步框架 @embed'
    }
  }
  let previousEmbedModel: string | null = null
  try {
    previousEmbedModel = controller.readEmbedModel()
  } catch {
    previousEmbedModel = null
  }
  const base = topology === 'single' ? singleUrl : settings.eg2TextUrl
  try {
    const outcome = await controller.syncFrameworkEmbed({
      topology,
      baseURL: `${base.replace(/\/+$/u, '')}/v1`,
      apiKey: settings.eg2ApiKey,
      providerId: EG2_FRAMEWORK_PROVIDER_ID,
      routeId: EG2_FRAMEWORK_ROUTE_ID,
      modelId: EG2_FRAMEWORK_MODEL_ID,
      modelAddress: EG2_FRAMEWORK_MODEL_ADDRESS
    })
    return {
      supported: true,
      synced: true,
      providerId: outcome.providerId === '' ? EG2_FRAMEWORK_PROVIDER_ID : outcome.providerId,
      modelAddress: outcome.modelAddress === '' ? EG2_FRAMEWORK_MODEL_ADDRESS : outcome.modelAddress,
      previousEmbedModel: outcome.previousEmbedModel ?? previousEmbedModel,
      reason: null
    }
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error)
    return {
      supported: true,
      synced: false,
      providerId: null,
      modelAddress: null,
      previousEmbedModel,
      reason: sanitizeEg2Message(raw, settings.eg2ApiKey)
    }
  }
}

export function getEmbedMultimodal(rt: KbRuntime): KbEmbedMultimodalFunction | undefined {
  if (rt.embedMultimodalFn !== undefined) return rt.embedMultimodalFn
  if (rt.settings.vectorEngineMode !== 'eg2') return undefined
  return (inputs) => rt.eg2Router.embed(inputs)
}

export function getEmbedCapabilities(rt: KbRuntime): KbEmbedCapabilities {
  const custom = rt.embedMultimodalFn !== undefined
  if (rt.settings.vectorEngineMode === 'eg2') {
    const routerCaps = rt.eg2Router.capabilities()
    return {
      text: true,
      image: routerCaps.image || custom,
      audio: routerCaps.audio || custom,
      queryText: true,
      documentText: true,
      multimodal: routerCaps.multimodal || custom,
      ...(routerCaps.nodeBOnline === undefined ? {} : { nodeBOnline: routerCaps.nodeBOnline })
    }
  }
  return {
    text: true,
    image: custom,
    audio: custom,
    queryText: true,
    documentText: true,
    multimodal: custom
  }
}
