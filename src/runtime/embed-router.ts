/**
 * Eg2EmbedRouter — dual-node (Node A local text / Node B multimodal) embedding router.
 *
 * Invariants:
 * 1. Prompt templates are literal: queries use `task: search result | query: <q>`,
 *    documents use `title: <title|none> | text: <text>`; pure media carries no text prefix.
 * 2. Node B health is cached 15s; probe failures mark Node B offline with a 30s cooldown
 *    that short-circuits multimodal/text-via-B traffic without re-probing per call.
 * 3. Node B network failures (not HTTP 401/403) mark it offline + cooldown immediately;
 *    authentication failures surface EG2_AUTH without changing health.
 * 4. Text documents prefer Node B when online and fall back to Node A; pure media and
 *    combined media inputs require Node B and fail fast when it is offline.
 * 5. Vectors are validated finite, non-zero, sliced to the requested MRL dimension and
 *    L2-normalized; the API key is only ever placed in the Authorization header.
 */

import { Buffer } from 'node:buffer'
import type {
  KbEg2Topology,
  KbEmbedCapabilities,
  KbEmbedInput,
  KbEmbedMedia
} from '../types.ts'
import { isRecord, readField } from '../infra/unknown.ts'

export const EG2_API_KEY_MASK = '********'

export const EG2_DEFAULT_TEXT_URL = 'http://127.0.0.1:18089'
export const EG2_DEFAULT_MULTIMODAL_URL = 'http://10.126.126.2:18099'
export const EG2_DEFAULT_TEXT_MODEL = 'eg2-text'
export const EG2_DEFAULT_DIMENSIONS = 768
export const EG2_SUPPORTED_DIMENSIONS: readonly number[] = [128, 256, 512, 768]
export const EG2_DEFAULT_HEALTH_TIMEOUT_MS = 1500
export const EG2_MAX_HEALTH_TIMEOUT_MS = 1500
export const EG2_DEFAULT_HEALTH_CACHE_MS = 15_000
export const EG2_DEFAULT_COOLDOWN_MS = 30_000
export const EG2_DEFAULT_PROBE_INTERVAL_MS = 60_000
export const EG2_DEFAULT_REQUEST_TIMEOUT_MS = 15_000
export const EG2_MAX_REQUEST_TIMEOUT_MS = 60_000
export const EG2_LARGE_BATCH_THRESHOLD = 32
export const EG2_RETRY_LIMIT = 2
export const EG2_RETRY_BASE_DELAY_MS = 250
export const EG2_RETRY_BACKOFF_MULTIPLIER = 3
export const EG2_MAX_TEXT_CHARS = 100_000
export const EG2_MAX_TITLE_CHARS = 10_000
export const EG2_MAX_BATCH_INPUTS = 512
export const EG2_MAX_MEDIA_BYTES = 64 * 1024 * 1024
const MAX_MIME_CHARS = 127
const MAX_REQUEST_TIMEOUT_MS = 120_000
const RETRYABLE_HTTP_STATUSES: ReadonlySet<number> = new Set([429, 502, 503, 504])
const MAX_HEALTH_CACHE_MS = 600_000
const MAX_COOLDOWN_MS = 600_000
const MAX_PROBE_INTERVAL_MS = 3_600_000
const MAX_TEXT_MODEL_CHARS = 200

const SUPPORTED_DIMENSIONS: ReadonlySet<number> = new Set(EG2_SUPPORTED_DIMENSIONS)
const QUERY_TEXT_PREFIX = 'task: search result | query: '
const DOCUMENT_TEXT_PREFIX = /^title: [^\n]* \| text: /u
const MIME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/u

export type Eg2EmbedErrorCode =
  | 'EG2_DISABLED'
  | 'EG2_NODE_OFFLINE'
  | 'EG2_MULTIMODAL_NODE_OFFLINE'
  | 'EG2_AUTH'
  | 'EG2_BAD_RESPONSE'
  | 'EG2_TIMEOUT'
  | 'EG2_INVALID_INPUT'

export class Eg2EmbedError extends Error {
  readonly code: Eg2EmbedErrorCode

  constructor(code: Eg2EmbedErrorCode, message: string) {
    super(message)
    this.name = 'Eg2EmbedError'
    this.code = code
  }
}

export interface Eg2EmbedRouterOptions {
  topology?: KbEg2Topology | undefined
  textUrl?: string | undefined
  multimodalUrl?: string | undefined
  apiKey?: string | undefined
  enabled?: boolean | undefined
  preferLocalForQuery?: boolean | undefined
  textModel?: string | undefined
  dimensions?: number | undefined
  healthTimeoutMs?: number | undefined
  healthCacheMs?: number | undefined
  cooldownMs?: number | undefined
  probeIntervalMs?: number | undefined
  requestTimeoutMs?: number | undefined
  fetchImpl?: typeof fetch | undefined
  now?: (() => number) | undefined
  log?: ((message: string) => void) | undefined
}

export interface Eg2EmbedCallOptions {
  dimensions?: number | undefined
}

export interface Eg2NodeStatus {
  online: boolean | null
  checkedAt: number | null
  latencyMs: number | null
}

export interface Eg2NodeBStatus extends Eg2NodeStatus {
  cooldownUntil: number | null
}

export interface Eg2RouterStatus {
  nodeA: Eg2NodeStatus
  nodeB: Eg2NodeBStatus
}

export interface Eg2EmbedDocument {
  text: string
  title?: string | undefined
}

/** Literal query prompt template; already-prefixed text is kept idempotent. */
export function formatEg2QueryText(text: string): string {
  return text.startsWith(QUERY_TEXT_PREFIX) ? text : `${QUERY_TEXT_PREFIX}${text}`
}

/**
 * Request timeout for a batch: fixed base up to 32 inputs, widened by batch
 * size afterwards and capped at EG2_MAX_REQUEST_TIMEOUT_MS.
 */
export function eg2RequestTimeoutMs(baseTimeoutMs: number, inputCount: number): number {
  const base = Math.max(1, Math.trunc(baseTimeoutMs))
  if (inputCount <= EG2_LARGE_BATCH_THRESHOLD) return base
  const extraSlots = Math.ceil((inputCount - EG2_LARGE_BATCH_THRESHOLD) / 32)
  return Math.max(base, Math.min(EG2_MAX_REQUEST_TIMEOUT_MS, base + extraSlots * base))
}

/** Literal document prompt template; empty/blank titles become `none`. */
export function formatEg2DocumentText(text: string, title?: string): string {
  if (DOCUMENT_TEXT_PREFIX.test(text)) return text
  const trimmed = typeof title === 'string' ? title.trim() : ''
  return `title: ${trimmed === '' ? 'none' : trimmed} | text: ${text}`
}

interface NormalizedItem {
  readonly index: number
  readonly role: 'query' | 'document'
  readonly text: string | undefined
  readonly title: string | undefined
  readonly image: KbEmbedMedia | undefined
  readonly audio: KbEmbedMedia | undefined
}

interface InternalConfig {
  enabled: boolean
  topology: KbEg2Topology
  textUrl: string
  multimodalUrl: string
  apiKey: string
  preferLocalForQuery: boolean
  textModel: string
  dimensions: number
  healthTimeoutMs: number
  healthCacheMs: number
  cooldownMs: number
  probeIntervalMs: number
  requestTimeoutMs: number
}

type NodeRequestFailure =
  | { kind: 'timeout' }
  | { kind: 'network' }
  | { kind: 'auth'; status: number }
  | { kind: 'http'; status: number }
  | { kind: 'bad'; message: string }

type NodeRequestResult =
  | { ok: true; vectors: number[][] }
  | { ok: false; failure: NodeRequestFailure }

interface NodeOpToken {
  readonly generation: number
  readonly seq: number
}

/** Attach a rejection handler to a returned thenable without creating an unhandled rejection. */
function absorbThenable(value: unknown, onRejected?: () => void): void {
  if (typeof value !== 'object' || value === null) return
  const then = readField(value, 'then')
  if (typeof then !== 'function') return
  Promise.resolve(value).then(
    () => undefined,
    () => {
      try {
        onRejected?.()
      } catch {
        // rejection reporting must never leak
      }
    }
  ).catch(() => undefined)
}

/** Release an unused response body safely, swallowing any cancellation rejection. */
function cancelResponseBody(response: Response): void {
  const body: unknown = readField(response, 'body')
  if (typeof body !== 'object' || body === null) return
  const cancel = readField(body, 'cancel')
  if (typeof cancel !== 'function') return
  let result: unknown
  try {
    result = Reflect.apply(cancel, body, [])
  } catch {
    return
  }
  absorbThenable(result)
}

function clampInt(value: number, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

function normalizeBaseUrl(value: string, fallback: string): string {
  const trimmed = value.trim().replace(/\/+$/u, '')
  return trimmed === '' ? fallback : trimmed
}

function normalizeTextModel(value: string | undefined): string {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  if (trimmed === '') return EG2_DEFAULT_TEXT_MODEL
  return trimmed.length > MAX_TEXT_MODEL_CHARS ? trimmed.slice(0, MAX_TEXT_MODEL_CHARS) : trimmed
}

function invalidInput(message: string): never {
  throw new Eg2EmbedError('EG2_INVALID_INPUT', message)
}

function normalizeEmbedding(raw: unknown, dimensions: number): number[] | undefined {
  if (!Array.isArray(raw)) return undefined
  if (raw.length < dimensions) return undefined
  const values: number[] = []
  let norm = 0
  for (let index = 0; index < dimensions; index++) {
    const value: unknown = raw[index]
    if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
    values.push(value)
    norm += value * value
  }
  if (!Number.isFinite(norm) || norm <= 0) return undefined
  const scale = 1 / Math.sqrt(norm)
  const out: number[] = []
  for (const value of values) {
    const scaled = value * scale
    if (!Number.isFinite(scaled)) return undefined
    out.push(scaled)
  }
  return out
}

function parseEmbeddingResponse(
  body: unknown,
  expectedCount: number,
  dimensions: number
): { ok: true; vectors: number[][] } | { ok: false; message: string } {
  if (!isRecord(body)) return { ok: false, message: 'embedding response must be a JSON object' }
  const data = readField(body, 'data')
  if (!Array.isArray(data)) return { ok: false, message: 'embedding response data must be an array' }
  if (data.length !== expectedCount) {
    return { ok: false, message: `embedding count mismatch: expected ${expectedCount}, got ${data.length}` }
  }
  const hasAnyIndex = data.some((item: unknown) => readField(item, 'index') !== undefined)
  const positions: (number[] | undefined)[] = new Array<number[] | undefined>(expectedCount).fill(undefined)
  const seen = new Set<number>()
  for (let position = 0; position < data.length; position++) {
    const item: unknown = data[position]
    if (!isRecord(item)) return { ok: false, message: 'embedding item must be an object' }
    let target = position
    if (hasAnyIndex) {
      const rawIndex = readField(item, 'index')
      if (typeof rawIndex !== 'number' || !Number.isInteger(rawIndex) || rawIndex < 0 || rawIndex >= expectedCount) {
        return { ok: false, message: 'embedding item index is invalid' }
      }
      if (seen.has(rawIndex)) return { ok: false, message: 'embedding item index is duplicated' }
      seen.add(rawIndex)
      target = rawIndex
    }
    const vector = normalizeEmbedding(readField(item, 'embedding'), dimensions)
    if (vector === undefined) return { ok: false, message: 'embedding vector is invalid' }
    positions[target] = vector
  }
  const vectors: number[][] = []
  for (const vector of positions) {
    if (vector === undefined) return { ok: false, message: 'embedding response is missing an item' }
    vectors.push(vector)
  }
  return { ok: true, vectors }
}

function readMedia(value: unknown, label: 'image' | 'audio'): KbEmbedMedia | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) invalidInput(`embedding ${label} must be an object with bytes and mime`)
  const bytes = readField(value, 'bytes')
  const mimeRaw = readField(value, 'mime')
  if (!(bytes instanceof Uint8Array)) invalidInput(`embedding ${label}.bytes must be a Uint8Array`)
  if (bytes.byteLength === 0) invalidInput(`embedding ${label}.bytes must not be empty`)
  if (bytes.byteLength > EG2_MAX_MEDIA_BYTES) {
    invalidInput(`embedding ${label}.bytes exceeds ${EG2_MAX_MEDIA_BYTES} bytes`)
  }
  if (typeof mimeRaw !== 'string') invalidInput(`embedding ${label}.mime must be a string`)
  const mime = mimeRaw.trim()
  if (mime === '' || mime.length > MAX_MIME_CHARS || !MIME_PATTERN.test(mime)) {
    invalidInput(`embedding ${label}.mime is invalid`)
  }
  return { bytes, mime }
}

function normalizeInput(raw: unknown, index: number): NormalizedItem {
  if (typeof raw === 'string') {
    if (raw.trim() === '') invalidInput('embedding text must not be empty')
    if (raw.length > EG2_MAX_TEXT_CHARS) {
      invalidInput(`embedding text exceeds ${EG2_MAX_TEXT_CHARS} characters`)
    }
    return { index, role: 'document', text: raw, title: undefined, image: undefined, audio: undefined }
  }
  if (!isRecord(raw)) invalidInput('embedding input must be a string or an object')

  const roleRaw = readField(raw, 'role')
  let role: 'query' | 'document' = 'document'
  if (roleRaw !== undefined) {
    if (roleRaw !== 'query' && roleRaw !== 'document') invalidInput('embedding role must be "query" or "document"')
    role = roleRaw
  }

  const titleRaw = readField(raw, 'title')
  let title: string | undefined
  if (titleRaw !== undefined) {
    if (typeof titleRaw !== 'string') invalidInput('embedding title must be a string')
    if (titleRaw.length > EG2_MAX_TITLE_CHARS) {
      invalidInput(`embedding title exceeds ${EG2_MAX_TITLE_CHARS} characters`)
    }
    title = titleRaw
  }

  const textRaw = readField(raw, 'text')
  if (textRaw !== undefined && typeof textRaw !== 'string') invalidInput('embedding text must be a string')
  if (typeof textRaw === 'string' && textRaw.length > EG2_MAX_TEXT_CHARS) {
    invalidInput(`embedding text exceeds ${EG2_MAX_TEXT_CHARS} characters`)
  }
  const text = typeof textRaw === 'string' && textRaw.trim() !== '' ? textRaw : undefined

  const image = readMedia(readField(raw, 'image'), 'image')
  const audio = readMedia(readField(raw, 'audio'), 'audio')
  if (image !== undefined && audio !== undefined) {
    invalidInput('embedding input cannot combine image and audio')
  }
  if (text === undefined && image === undefined && audio === undefined) {
    invalidInput('embedding input must include text, image, or audio')
  }
  return { index, role, text, title, image, audio }
}

function mediaDataUrl(media: KbEmbedMedia): string {
  return `data:${media.mime};base64,${Buffer.from(media.bytes).toString('base64')}`
}

export class Eg2EmbedRouter {
  private options: InternalConfig
  private fetchImpl: typeof fetch
  private nowFn: () => number
  private log: ((message: string) => void) | undefined
  private nodeA: Eg2NodeStatus = { online: null, checkedAt: null, latencyMs: null }
  private nodeB: Eg2NodeBStatus = { online: null, checkedAt: null, latencyMs: null, cooldownUntil: null }
  private generationA = 0
  private generationB = 0
  private opSeqA = 0
  private opSeqB = 0
  private lastAppliedSeqA = 0
  private lastAppliedSeqB = 0
  private probeAInFlight: Promise<boolean> | undefined
  private probeBInFlight: Promise<boolean> | undefined
  private probeTimer: NodeJS.Timeout | undefined
  private readonly activeControllers = new Set<AbortController>()
  private readonly recoveryListeners = new Set<() => void | Promise<void>>()
  private readonly retryTimers = new Map<NodeJS.Timeout, () => void>()
  private disposed = false

  constructor(options: Eg2EmbedRouterOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.nowFn = options.now ?? (() => Date.now())
    this.log = options.log
    const topology: KbEg2Topology = options.topology === 'single' ? 'single' : 'dual'
    const rawTextUrl = (options.textUrl ?? '').trim()
    const rawMultimodalUrl = (options.multimodalUrl ?? '').trim()
    const initialTextUrl = topology === 'single'
      ? normalizeBaseUrl(rawTextUrl !== '' ? rawTextUrl : rawMultimodalUrl, EG2_DEFAULT_TEXT_URL)
      : normalizeBaseUrl(rawTextUrl, EG2_DEFAULT_TEXT_URL)
    const initialMultimodalUrl = topology === 'single'
      ? initialTextUrl
      : normalizeBaseUrl(rawMultimodalUrl, EG2_DEFAULT_MULTIMODAL_URL)
    this.options = {
      enabled: options.enabled ?? true,
      topology,
      textUrl: initialTextUrl,
      multimodalUrl: initialMultimodalUrl,
      apiKey: (options.apiKey ?? '').trim(),
      preferLocalForQuery: options.preferLocalForQuery ?? true,
      textModel: normalizeTextModel(options.textModel),
      dimensions: this.validateDimensions(options.dimensions ?? EG2_DEFAULT_DIMENSIONS),
      healthTimeoutMs: clampInt(
        options.healthTimeoutMs ?? EG2_DEFAULT_HEALTH_TIMEOUT_MS,
        EG2_DEFAULT_HEALTH_TIMEOUT_MS,
        1,
        EG2_MAX_HEALTH_TIMEOUT_MS
      ),
      healthCacheMs: clampInt(
        options.healthCacheMs ?? EG2_DEFAULT_HEALTH_CACHE_MS,
        EG2_DEFAULT_HEALTH_CACHE_MS,
        0,
        MAX_HEALTH_CACHE_MS
      ),
      cooldownMs: clampInt(options.cooldownMs ?? EG2_DEFAULT_COOLDOWN_MS, EG2_DEFAULT_COOLDOWN_MS, 0, MAX_COOLDOWN_MS),
      probeIntervalMs: clampInt(
        options.probeIntervalMs ?? EG2_DEFAULT_PROBE_INTERVAL_MS,
        EG2_DEFAULT_PROBE_INTERVAL_MS,
        0,
        MAX_PROBE_INTERVAL_MS
      ),
      requestTimeoutMs: clampInt(
        options.requestTimeoutMs ?? EG2_DEFAULT_REQUEST_TIMEOUT_MS,
        EG2_DEFAULT_REQUEST_TIMEOUT_MS,
        1,
        MAX_REQUEST_TIMEOUT_MS
      )
    }
    this.syncProbeTimer()
  }

  /** Update mutable routing configuration; URL/topology changes reset affected cached health. */
  updateConfig(partial: Partial<Eg2EmbedRouterOptions>): void {
    let timerTouched = false
    const topologyChanged = partial.topology !== undefined &&
      (partial.topology === 'single' ? 'single' : 'dual') !== this.options.topology
    if (topologyChanged) {
      this.options.topology = partial.topology === 'single' ? 'single' : 'dual'
      this.resetNodeState('a')
      this.resetNodeState('b')
    }
    if (this.options.topology === 'single') {
      if (partial.textUrl !== undefined || partial.multimodalUrl !== undefined || topologyChanged) {
        const preferredRaw = partial.textUrl !== undefined && partial.textUrl.trim() !== ''
          ? partial.textUrl
          : partial.multimodalUrl !== undefined && partial.multimodalUrl.trim() !== ''
            ? partial.multimodalUrl
            : this.options.textUrl
        const next = normalizeBaseUrl(preferredRaw, EG2_DEFAULT_TEXT_URL)
        if (next !== this.options.textUrl || next !== this.options.multimodalUrl) {
          this.options.textUrl = next
          this.options.multimodalUrl = next
          this.resetNodeState('a')
          this.resetNodeState('b')
        }
      }
    } else {
      if (partial.textUrl !== undefined) {
        const next = normalizeBaseUrl(partial.textUrl, EG2_DEFAULT_TEXT_URL)
        if (next !== this.options.textUrl) {
          this.options.textUrl = next
          this.resetNodeState('a')
        }
      }
      if (partial.multimodalUrl !== undefined) {
        const next = normalizeBaseUrl(partial.multimodalUrl, EG2_DEFAULT_MULTIMODAL_URL)
        if (next !== this.options.multimodalUrl) {
          this.options.multimodalUrl = next
          this.resetNodeState('b')
        }
      }
    }
    if (partial.apiKey !== undefined) {
      this.options.apiKey = partial.apiKey.trim()
    }
    if (partial.enabled !== undefined) {
      this.options.enabled = partial.enabled
      timerTouched = true
    }
    if (partial.preferLocalForQuery !== undefined) {
      this.options.preferLocalForQuery = partial.preferLocalForQuery
    }
    if (partial.textModel !== undefined) {
      this.options.textModel = normalizeTextModel(partial.textModel)
    }
    if (partial.dimensions !== undefined) {
      this.options.dimensions = this.validateDimensions(partial.dimensions)
    }
    if (partial.healthTimeoutMs !== undefined) {
      this.options.healthTimeoutMs = clampInt(
        partial.healthTimeoutMs,
        EG2_DEFAULT_HEALTH_TIMEOUT_MS,
        1,
        EG2_MAX_HEALTH_TIMEOUT_MS
      )
    }
    if (partial.healthCacheMs !== undefined) {
      this.options.healthCacheMs = clampInt(partial.healthCacheMs, EG2_DEFAULT_HEALTH_CACHE_MS, 0, MAX_HEALTH_CACHE_MS)
    }
    if (partial.cooldownMs !== undefined) {
      this.options.cooldownMs = clampInt(partial.cooldownMs, EG2_DEFAULT_COOLDOWN_MS, 0, MAX_COOLDOWN_MS)
    }
    if (partial.probeIntervalMs !== undefined) {
      this.options.probeIntervalMs = clampInt(
        partial.probeIntervalMs,
        EG2_DEFAULT_PROBE_INTERVAL_MS,
        0,
        MAX_PROBE_INTERVAL_MS
      )
      timerTouched = true
    }
    if (partial.requestTimeoutMs !== undefined) {
      this.options.requestTimeoutMs = clampInt(
        partial.requestTimeoutMs,
        EG2_DEFAULT_REQUEST_TIMEOUT_MS,
        1,
        MAX_REQUEST_TIMEOUT_MS
      )
    }
    if (partial.fetchImpl !== undefined) this.fetchImpl = partial.fetchImpl
    if (partial.now !== undefined) this.nowFn = partial.now
    if (partial.log !== undefined) this.log = partial.log
    if (timerTouched) this.syncProbeTimer()
  }

  /** Sanitized status view (never includes the API key or Authorization header). */
  getStatus(): Eg2RouterStatus {
    if (this.options.topology === 'single') {
      const single = {
        online: this.nodeB.online,
        checkedAt: this.nodeB.checkedAt,
        latencyMs: this.nodeB.latencyMs
      }
      return {
        nodeA: { ...single },
        nodeB: { ...single, cooldownUntil: this.nodeB.cooldownUntil }
      }
    }
    return {
      nodeA: {
        online: this.nodeA.online,
        checkedAt: this.nodeA.checkedAt,
        latencyMs: this.nodeA.latencyMs
      },
      nodeB: {
        online: this.nodeB.online,
        checkedAt: this.nodeB.checkedAt,
        latencyMs: this.nodeB.latencyMs,
        cooldownUntil: this.nodeB.cooldownUntil
      }
    }
  }

  getConfigStatus(): Eg2RouterStatus {
    return this.getStatus()
  }

  /** Static EG2 capability matrix plus Node B reachability when known. */
  capabilities(): KbEmbedCapabilities {
    const nodeBOnline = this.nodeB.online === null ? undefined : this.nodeB.online
    return {
      text: true,
      image: true,
      audio: true,
      queryText: true,
      documentText: true,
      multimodal: true,
      ...(nodeBOnline === undefined ? {} : { nodeBOnline })
    }
  }

  /** Subscribe to Node B offline -> online transitions; sync throws and async rejections are isolated. */
  onNodeBRecovered(listener: () => void | Promise<void>): () => void {
    this.recoveryListeners.add(listener)
    let active = true
    return () => {
      if (!active) return
      active = false
      this.recoveryListeners.delete(listener)
    }
  }

  /** Explicit force health check for Node A (bypasses cache). Single topology probes its one node. */
  async probeNodeA(): Promise<boolean> {
    if (this.disposed || !this.options.enabled) return false
    if (this.options.topology === 'single') return this.probeNodeBInternal()
    return this.probeNodeAInternal()
  }

  /** Explicit force health check for Node B (bypasses cache and cooldown). */
  async probeNodeB(): Promise<boolean> {
    if (this.disposed || !this.options.enabled) return false
    return this.probeNodeBInternal()
  }

  /**
   * Force-probe both nodes in parallel (bypasses cache and cooldown).
   * Node B offline -> online transitions still fire recovery listeners once.
   */
  async probeAll(): Promise<Eg2RouterStatus> {
    return this.refreshStatus(true)
  }

  /**
   * Probe unknown/stale node statuses, or both nodes in parallel when forced.
   * In-flight probes are coalesced and bounded by the configured health timeout.
   */
  async refreshStatus(force = false): Promise<Eg2RouterStatus> {
    if (this.disposed || !this.options.enabled) return this.getStatus()
    const now = this.nowFn()
    const tasks: Promise<boolean>[] = []
    if (
      this.options.topology !== 'single' &&
      (force || this.nodeA.checkedAt === null || now - this.nodeA.checkedAt >= this.options.healthCacheMs)
    ) {
      tasks.push(this.probeNodeAInternal())
    }
    if (force || this.nodeB.checkedAt === null || now - this.nodeB.checkedAt >= this.options.healthCacheMs) {
      tasks.push(this.probeNodeBInternal())
    }
    if (tasks.length > 0) await Promise.all(tasks)
    return this.getStatus()
  }

  /** Stop probes/requests and release timers; idempotent. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stopProbeTimer()
    this.recoveryListeners.clear()
    this.probeAInFlight = undefined
    this.probeBInFlight = undefined
    for (const controller of [...this.activeControllers]) controller.abort()
    this.activeControllers.clear()
    for (const [timer, done] of [...this.retryTimers]) {
      clearTimeout(timer)
      done()
    }
    this.retryTimers.clear()
  }

  async embed(inputs: readonly KbEmbedInput[], options: Eg2EmbedCallOptions = {}): Promise<number[][]> {
    if (this.disposed) throw new Eg2EmbedError('EG2_DISABLED', 'embedding router has been disposed')
    if (!this.options.enabled) throw new Eg2EmbedError('EG2_DISABLED', 'EG2 embedding router is disabled')
    const dimensions = options.dimensions === undefined
      ? this.options.dimensions
      : this.validateDimensions(options.dimensions)
    if (inputs.length === 0) return []
    if (inputs.length > EG2_MAX_BATCH_INPUTS) {
      invalidInput(`embedding batch exceeds ${EG2_MAX_BATCH_INPUTS} inputs`)
    }

    const items: NormalizedItem[] = []
    for (let index = 0; index < inputs.length; index++) {
      const raw: unknown = inputs[index]
      items.push(normalizeInput(raw, index))
    }

    const hasMedia = items.some((item) => item.image !== undefined || item.audio !== undefined)
    if (this.options.topology === 'single') {
      const online = await this.ensureNodeBOnline()
      if (!online) {
        if (hasMedia) {
          throw new Eg2EmbedError('EG2_MULTIMODAL_NODE_OFFLINE', 'multimodal embedding node is offline')
        }
        throw new Eg2EmbedError('EG2_NODE_OFFLINE', 'embedding node is offline')
      }
      const outcome = await this.requestNodeBGroup(items, dimensions)
      if (outcome.ok) return outcome.vectors
      const failure = outcome.failure
      if (failure.kind === 'auth') {
        throw new Eg2EmbedError('EG2_AUTH', `embedding authentication failed (HTTP ${failure.status})`)
      }
      if (failure.kind === 'bad') throw new Eg2EmbedError('EG2_BAD_RESPONSE', failure.message)
      if (failure.kind === 'timeout') throw new Eg2EmbedError('EG2_TIMEOUT', 'embedding request timed out')
      if (hasMedia) {
        throw new Eg2EmbedError('EG2_MULTIMODAL_NODE_OFFLINE', 'multimodal embedding node is offline')
      }
      const suffix = failure.kind === 'http' ? ` (HTTP ${failure.status})` : ''
      throw new Eg2EmbedError('EG2_NODE_OFFLINE', `embedding request failed${suffix}`)
    }
    let bOnline: boolean | undefined
    const ensureB = async (): Promise<boolean> => {
      if (bOnline === undefined) bOnline = await this.ensureNodeBOnline()
      return bOnline
    }
    if (hasMedia && !(await ensureB())) {
      throw new Eg2EmbedError('EG2_MULTIMODAL_NODE_OFFLINE', 'multimodal embedding node is offline')
    }

    const groupA: NormalizedItem[] = []
    const groupB: NormalizedItem[] = []
    for (const item of items) {
      if (item.image !== undefined || item.audio !== undefined) {
        groupB.push(item)
        continue
      }
      if (item.role === 'query' && this.options.preferLocalForQuery) {
        groupA.push(item)
        continue
      }
      if (await ensureB()) groupB.push(item)
      else groupA.push(item)
    }

    const results: (number[] | undefined)[] = new Array<number[] | undefined>(inputs.length).fill(undefined)
    let fallbackText: NormalizedItem[] = []

    if (groupB.length > 0) {
      const outcome = await this.requestNodeBGroup(groupB, dimensions)
      if (outcome.ok) {
        for (let local = 0; local < groupB.length; local++) {
          const item = groupB[local]
          const vector = outcome.vectors[local]
          if (item !== undefined && vector !== undefined) results[item.index] = vector
        }
      } else {
        const failure = outcome.failure
        if (failure.kind === 'auth') {
          throw new Eg2EmbedError('EG2_AUTH', `multimodal embedding authentication failed (HTTP ${failure.status})`)
        }
        if (failure.kind === 'bad') {
          throw new Eg2EmbedError('EG2_BAD_RESPONSE', failure.message)
        }
        // requestNodeBGroup already marked Node B offline with its captured generation.
        const groupHasMedia = groupB.some((item) => item.image !== undefined || item.audio !== undefined)
        if (groupHasMedia) {
          if (failure.kind === 'timeout') {
            throw new Eg2EmbedError('EG2_TIMEOUT', 'multimodal embedding request timed out')
          }
          throw new Eg2EmbedError('EG2_MULTIMODAL_NODE_OFFLINE', 'multimodal embedding node is offline')
        }
        fallbackText = groupB
      }
    }

    const textItems: NormalizedItem[] = [...groupA, ...fallbackText]
    textItems.sort((left, right) => left.index - right.index)
    if (textItems.length > 0) {
      const vectors = await this.embedNodeAText(textItems, dimensions)
      for (let local = 0; local < textItems.length; local++) {
        const item = textItems[local]
        const vector = vectors[local]
        if (item === undefined || vector === undefined) {
          throw new Eg2EmbedError('EG2_BAD_RESPONSE', 'embedding response is missing an item')
        }
        results[item.index] = vector
      }
    }

    const output: number[][] = []
    for (const vector of results) {
      if (vector === undefined) {
        throw new Eg2EmbedError('EG2_BAD_RESPONSE', 'embedding response is missing an item')
      }
      output.push(vector)
    }
    return output
  }

  async embedQuery(text: string, options: Eg2EmbedCallOptions = {}): Promise<number[]> {
    const vectors = await this.embed([{ role: 'query', text }], options)
    const first = vectors[0]
    if (first === undefined) throw new Eg2EmbedError('EG2_BAD_RESPONSE', 'embedding response is missing an item')
    return first
  }

  async embedDocuments(
    documents: readonly Eg2EmbedDocument[],
    options: Eg2EmbedCallOptions = {}
  ): Promise<number[][]> {
    const inputs: KbEmbedInput[] = documents.map((doc) => ({
      role: 'document',
      text: doc.text,
      ...(doc.title === undefined ? {} : { title: doc.title })
    }))
    return this.embed(inputs, options)
  }

  async embedMultimodal(input: KbEmbedInput, options: Eg2EmbedCallOptions = {}): Promise<number[]> {
    const vectors = await this.embed([input], options)
    const first = vectors[0]
    if (first === undefined) throw new Eg2EmbedError('EG2_BAD_RESPONSE', 'embedding response is missing an item')
    return first
  }

  private validateDimensions(value: number): number {
    if (!Number.isInteger(value) || !SUPPORTED_DIMENSIONS.has(value)) {
      throw new Eg2EmbedError(
        'EG2_INVALID_INPUT',
        `unsupported embedding dimensions: ${String(value)} (supported: 128, 256, 512, 768)`
      )
    }
    return value
  }

  private resetNodeState(kind: 'a' | 'b'): void {
    if (kind === 'a') {
      this.generationA += 1
      this.opSeqA = 0
      this.lastAppliedSeqA = 0
      this.probeAInFlight = undefined
      this.nodeA = { online: null, checkedAt: null, latencyMs: null }
    } else {
      this.generationB += 1
      this.opSeqB = 0
      this.lastAppliedSeqB = 0
      this.probeBInFlight = undefined
      this.nodeB = { online: null, checkedAt: null, latencyMs: null, cooldownUntil: null }
    }
  }

  private createOpToken(kind: 'a' | 'b'): NodeOpToken {
    if (kind === 'a') {
      this.opSeqA += 1
      return { generation: this.generationA, seq: this.opSeqA }
    }
    this.opSeqB += 1
    return { generation: this.generationB, seq: this.opSeqB }
  }

  private applyNodeAState(token: NodeOpToken, next: Eg2NodeStatus): boolean {
    if (this.disposed || token.generation !== this.generationA || token.seq < this.lastAppliedSeqA) return false
    this.lastAppliedSeqA = token.seq
    const wasOnline = this.nodeA.online === true
    this.nodeA = next
    if (!next.online && wasOnline) this.logMessage('eg2 local text node marked offline')
    return true
  }

  private applyNodeBState(token: NodeOpToken, next: Eg2NodeBStatus): boolean {
    if (this.disposed || token.generation !== this.generationB || token.seq < this.lastAppliedSeqB) return false
    this.lastAppliedSeqB = token.seq
    const wasOffline = this.nodeB.online === false
    const wasOnline = this.nodeB.online === true
    this.nodeB = next
    if (next.online) {
      if (wasOffline) this.emitRecovered()
    } else if (wasOnline) {
      this.logMessage('eg2 multimodal node marked offline')
    }
    return true
  }

  private syncProbeTimer(): void {
    this.stopProbeTimer()
    if (this.disposed || !this.options.enabled || this.options.probeIntervalMs <= 0) return
    const timer = setInterval(() => {
      this.runBackgroundProbe()
    }, this.options.probeIntervalMs)
    timer.unref()
    this.probeTimer = timer
  }

  private stopProbeTimer(): void {
    if (this.probeTimer === undefined) return
    clearInterval(this.probeTimer)
    this.probeTimer = undefined
  }

  private runBackgroundProbe(): void {
    if (this.disposed || !this.options.enabled) return
    this.probeNodeBInternal().catch(() => false)
  }

  private logMessage(message: string): void {
    try {
      this.log?.(message)
    } catch {
      // diagnostics must never affect routing
    }
  }

  private emitRecovered(): void {
    this.logMessage('eg2 node B recovered')
    for (const listener of [...this.recoveryListeners]) {
      let result: unknown
      try {
        result = listener()
      } catch {
        this.logMessage('eg2 node B recovery listener failed')
        continue
      }
      absorbThenable(result, () => {
        this.logMessage('eg2 node B recovery listener rejected')
      })
    }
  }

  private async ensureNodeAOnline(): Promise<boolean> {
    if (this.disposed || !this.options.enabled) return false
    if (this.options.topology === 'single') return this.ensureNodeBOnline()
    const now = this.nowFn()
    if (
      this.nodeA.online === true &&
      this.nodeA.checkedAt !== null &&
      now - this.nodeA.checkedAt < this.options.healthCacheMs
    ) {
      return true
    }
    return this.probeNodeAInternal()
  }

  private async probeNodeAInternal(): Promise<boolean> {
    if (this.disposed) return false
    const existing = this.probeAInFlight
    if (existing !== undefined) return existing
    const token = this.createOpToken('a')
    const probe = this.runProbe('a', this.options.healthTimeoutMs, token)
    this.probeAInFlight = probe
    try {
      return await probe
    } finally {
      if (this.probeAInFlight === probe) this.probeAInFlight = undefined
    }
  }

  private async ensureNodeBOnline(): Promise<boolean> {
    if (this.disposed || !this.options.enabled) return false
    const now = this.nowFn()
    if (
      this.nodeB.online === true &&
      this.nodeB.checkedAt !== null &&
      now - this.nodeB.checkedAt < this.options.healthCacheMs
    ) {
      return true
    }
    if (
      this.nodeB.online === false &&
      this.nodeB.cooldownUntil !== null &&
      now < this.nodeB.cooldownUntil
    ) {
      return false
    }
    return this.probeNodeBInternal()
  }

  private async probeNodeBInternal(): Promise<boolean> {
    if (this.disposed) return false
    const existing = this.probeBInFlight
    if (existing !== undefined) return existing
    const token = this.createOpToken('b')
    const probe = this.runProbe('b', this.options.healthTimeoutMs, token)
    this.probeBInFlight = probe
    try {
      return await probe
    } finally {
      if (this.probeBInFlight === probe) this.probeBInFlight = undefined
    }
  }

  private async runProbe(kind: 'a' | 'b', timeoutMs: number, token: NodeOpToken): Promise<boolean> {
    if (this.disposed) return false
    const startedAt = this.nowFn()
    const base = kind === 'a' ? this.options.textUrl : this.options.multimodalUrl
    const controller = new AbortController()
    this.activeControllers.add(controller)
    const timer = setTimeout(() => {
      controller.abort()
    }, timeoutMs)
    timer.unref()
    let online = false
    try {
      const response = await this.fetchImpl(`${base}/health`, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: controller.signal
      })
      online = response.ok
      cancelResponseBody(response)
    } catch {
      online = false
    } finally {
      clearTimeout(timer)
      this.activeControllers.delete(controller)
    }
    if (this.disposed) return false
    const checkedAt = this.nowFn()
    const latencyMs = online ? Math.max(0, checkedAt - startedAt) : null
    if (kind === 'a') {
      const applied = this.applyNodeAState(token, { online, checkedAt, latencyMs })
      return applied ? online : this.nodeA.online === true
    }
    const applied = this.applyNodeBState(token, {
      online,
      checkedAt,
      latencyMs,
      cooldownUntil: online ? null : checkedAt + this.options.cooldownMs
    })
    return applied ? online : this.nodeB.online === true
  }

  private recordNodeASuccess(token: NodeOpToken, startedAt: number): void {
    if (this.disposed || token.generation !== this.generationA || token.seq < this.lastAppliedSeqA) return
    const finished = this.nowFn()
    this.applyNodeAState(token, {
      online: true,
      checkedAt: finished,
      latencyMs: Math.max(0, finished - startedAt)
    })
  }

  private markNodeAOffline(token: NodeOpToken): void {
    if (this.disposed || token.generation !== this.generationA || token.seq < this.lastAppliedSeqA) return
    this.applyNodeAState(token, { online: false, checkedAt: this.nowFn(), latencyMs: null })
  }

  private recordNodeBSuccess(token: NodeOpToken, startedAt: number): void {
    if (this.disposed || token.generation !== this.generationB || token.seq < this.lastAppliedSeqB) return
    const finished = this.nowFn()
    this.applyNodeBState(token, {
      online: true,
      checkedAt: finished,
      latencyMs: Math.max(0, finished - startedAt),
      cooldownUntil: null
    })
  }

  private markNodeBUnavailable(token: NodeOpToken): void {
    if (this.disposed || token.generation !== this.generationB || token.seq < this.lastAppliedSeqB) return
    const now = this.nowFn()
    this.applyNodeBState(token, {
      online: false,
      checkedAt: now,
      latencyMs: null,
      cooldownUntil: now + this.options.cooldownMs
    })
  }

  private async embedNodeAText(items: readonly NormalizedItem[], dimensions: number): Promise<number[][]> {
    const online = await this.ensureNodeAOnline()
    if (!online) throw new Eg2EmbedError('EG2_NODE_OFFLINE', 'local text embedding node is offline')
    const inputs = items.map((item) => this.formatTextForNodeA(item))
    const startedAt = this.nowFn()
    const token = this.createOpToken('a')
    const outcome = await this.requestEmbeddings('a', inputs, dimensions)
    if (!outcome.ok) {
      const failure = outcome.failure
      if (failure.kind === 'auth') {
        throw new Eg2EmbedError('EG2_AUTH', `local text embedding authentication failed (HTTP ${failure.status})`)
      }
      if (failure.kind === 'bad') throw new Eg2EmbedError('EG2_BAD_RESPONSE', failure.message)
      this.markNodeAOffline(token)
      if (failure.kind === 'timeout') {
        throw new Eg2EmbedError('EG2_TIMEOUT', 'local text embedding request timed out')
      }
      const suffix = failure.kind === 'http' ? ` (HTTP ${failure.status})` : ''
      throw new Eg2EmbedError('EG2_NODE_OFFLINE', `local text embedding request failed${suffix}`)
    }
    this.recordNodeASuccess(token, startedAt)
    return outcome.vectors
  }

  private async requestNodeBGroup(items: readonly NormalizedItem[], dimensions: number): Promise<NodeRequestResult> {
    const token = this.createOpToken('b')
    const inputs = items.map((item) => this.buildNodeBItem(item))
    const startedAt = this.nowFn()
    const outcome = await this.requestEmbeddings('b', inputs, dimensions)
    if (outcome.ok) {
      this.recordNodeBSuccess(token, startedAt)
    } else if (
      outcome.failure.kind === 'network' ||
      outcome.failure.kind === 'timeout' ||
      (outcome.failure.kind === 'http' &&
        (outcome.failure.status === 429 || outcome.failure.status >= 500))
    ) {
      this.markNodeBUnavailable(token)
    }
    return outcome
  }

  private formatTextForNodeA(item: NormalizedItem): string {
    const text = item.text
    if (text === undefined) invalidInput('embedding input has no text content')
    return item.role === 'query'
      ? formatEg2QueryText(text)
      : formatEg2DocumentText(text, item.title)
  }

  private buildNodeBItem(item: NormalizedItem): string | Record<string, string> {
    if (item.image !== undefined || item.audio !== undefined) {
      if (item.text !== undefined) {
        const formatted = formatEg2DocumentText(item.text, item.title)
        if (item.image !== undefined) return { text: formatted, image: mediaDataUrl(item.image) }
        if (item.audio !== undefined) return { text: formatted, audio: mediaDataUrl(item.audio) }
      }
      if (item.image !== undefined) return { image: mediaDataUrl(item.image) }
      if (item.audio !== undefined) return { audio: mediaDataUrl(item.audio) }
      invalidInput('embedding input has no content')
    }
    const text = item.text
    if (text === undefined) invalidInput('embedding input has no text content')
    return item.role === 'query'
      ? formatEg2QueryText(text)
      : formatEg2DocumentText(text, item.title)
  }

  private async waitRetryDelay(ms: number): Promise<void> {
    if (this.disposed) return
    const { promise, resolve } = Promise.withResolvers<void>()
    let timer: NodeJS.Timeout | undefined
    const done = (): void => {
      if (timer !== undefined) this.retryTimers.delete(timer)
      resolve()
    }
    timer = setTimeout(done, ms)
    timer.unref()
    this.retryTimers.set(timer, done)
    await promise
  }

  private isRetryableFailure(failure: NodeRequestFailure): boolean {
    if (failure.kind === 'network' || failure.kind === 'timeout') return true
    if (failure.kind === 'http') return RETRYABLE_HTTP_STATUSES.has(failure.status)
    return false
  }

  /**
   * Retry transient failures with jittered exponential backoff before callers
   * flip Node B into a 30s cooldown. Large batches get a widened timeout.
   */
  private async requestEmbeddings(
    target: 'a' | 'b',
    inputs: readonly unknown[],
    dimensions: number
  ): Promise<NodeRequestResult> {
    const startGeneration = target === 'a' ? this.generationA : this.generationB
    let lastFailure: NodeRequestFailure = { kind: 'network' }
    for (let attempt = 0; attempt <= EG2_RETRY_LIMIT; attempt += 1) {
      if (this.disposed) return { ok: false, failure: lastFailure }
      const outcome = await this.requestEmbeddingsOnce(target, inputs, dimensions)
      if (outcome.ok) return outcome
      lastFailure = outcome.failure
      if (!this.isRetryableFailure(lastFailure) || attempt >= EG2_RETRY_LIMIT) return outcome
      if (this.disposed) return outcome
      const currentGeneration = target === 'a' ? this.generationA : this.generationB
      if (currentGeneration !== startGeneration) return outcome
      const baseDelay = EG2_RETRY_BASE_DELAY_MS * Math.pow(EG2_RETRY_BACKOFF_MULTIPLIER, attempt)
      const jitter = 0.8 + Math.random() * 0.4
      await this.waitRetryDelay(Math.round(baseDelay * jitter))
      if (this.disposed) return outcome
      const afterDelayGeneration = target === 'a' ? this.generationA : this.generationB
      if (afterDelayGeneration !== startGeneration) return outcome
    }
    return { ok: false, failure: lastFailure }
  }

  private async requestEmbeddingsOnce(
    target: 'a' | 'b',
    inputs: readonly unknown[],
    dimensions: number
  ): Promise<NodeRequestResult> {
    const base = target === 'a' ? this.options.textUrl : this.options.multimodalUrl
    const url = `${base}/v1/embeddings`
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json'
    }
    if (target === 'b' && this.options.apiKey !== '') {
      headers['authorization'] = `Bearer ${this.options.apiKey}`
    }
    const payload = target === 'a'
      ? JSON.stringify({ model: this.options.textModel, input: inputs })
      : JSON.stringify({ input: inputs })

    const controller = new AbortController()
    this.activeControllers.add(controller)
    let timedOut = false
    const timeoutMs = eg2RequestTimeoutMs(this.options.requestTimeoutMs, inputs.length)
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    timer.unref()
    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: payload,
        signal: controller.signal
      })
      if (response.status === 401 || response.status === 403) {
        cancelResponseBody(response)
        return { ok: false, failure: { kind: 'auth', status: response.status } }
      }
      if (!response.ok) {
        cancelResponseBody(response)
        return { ok: false, failure: { kind: 'http', status: response.status } }
      }
      let body: unknown
      try {
        body = await response.json()
      } catch {
        if (timedOut) return { ok: false, failure: { kind: 'timeout' } }
        return { ok: false, failure: { kind: 'bad', message: 'embedding response is not valid JSON' } }
      }
      const parsed = parseEmbeddingResponse(body, inputs.length, dimensions)
      if (!parsed.ok) return { ok: false, failure: { kind: 'bad', message: parsed.message } }
      return { ok: true, vectors: parsed.vectors }
    } catch {
      if (timedOut) return { ok: false, failure: { kind: 'timeout' } }
      return { ok: false, failure: { kind: 'network' } }
    } finally {
      clearTimeout(timer)
      this.activeControllers.delete(controller)
    }
  }
}
