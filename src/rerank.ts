// Optional second-stage reranking for kb_read(action="search").
// Ported from .refs/kb-src/rerank.mjs with identical invariants:
// - Fail-open: any timeout, HTTP error, bad score contract or missing runtime
//   falls back to the original RRF order. kb_read never fails or blocks because
//   the reranker is unhealthy.
// - Bounded: one request per search, hard timeout (3.5s default), capped candidates
//   and a small in-flight counter; concurrency overflow goes straight to RRF.
// - Circuit breaker: closed -> open -> half-open, deterministic failures
//   (401/402/403/NoModelError) open for a long cooldown (300s).
// - No credentials here. The caller injects `callRerank`; this module only
//   passes the model address and candidate texts.

import { readField, stringField } from './unknown.ts'

export interface RerankConfig {
  enabled: boolean
  model: string
  candidateMultiplier: number
  minCandidates: number
  maxCandidates: number
  maxDocChars: number
  timeoutMs: number
  maxConcurrency: number
  failureThreshold: number
  cooldownMs: number
}

export const RERANK_DEFAULTS: Readonly<RerankConfig> = Object.freeze({
  enabled: true,
  model: '@rerank',
  candidateMultiplier: 3,
  minCandidates: 20,
  maxCandidates: 50,
  maxDocChars: 1200,
  timeoutMs: 3500,
  maxConcurrency: 2,
  failureThreshold: 3,
  cooldownMs: 60_000
})

const HARD_MAX_CANDIDATES = 60
const DETERMINISTIC_COOLDOWN_MS = 300_000
const MAX_COOLDOWN_MS = 600_000
const PROBE_STALE_MS = 30_000
const LOG_MAX = 240

function int(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

export function normalizeRerankConfig(raw: unknown): RerankConfig {
  const enabledRaw = readField(raw, 'enabled')
  const modelRaw = readField(raw, 'model')
  const model = typeof modelRaw === 'string' || typeof modelRaw === 'number'
    ? String(modelRaw).trim()
    : RERANK_DEFAULTS.model
  return {
    enabled: enabledRaw !== false,
    model,
    candidateMultiplier: int(
      readField(raw, 'candidateMultiplier'),
      1,
      6,
      RERANK_DEFAULTS.candidateMultiplier
    ),
    minCandidates: int(readField(raw, 'minCandidates'), 5, 50, RERANK_DEFAULTS.minCandidates),
    maxCandidates: int(readField(raw, 'maxCandidates'), 10, HARD_MAX_CANDIDATES, RERANK_DEFAULTS.maxCandidates),
    maxDocChars: int(readField(raw, 'maxDocChars'), 200, 4000, RERANK_DEFAULTS.maxDocChars),
    timeoutMs: int(readField(raw, 'timeoutMs'), 500, 15_000, RERANK_DEFAULTS.timeoutMs),
    maxConcurrency: int(readField(raw, 'maxConcurrency'), 1, 8, RERANK_DEFAULTS.maxConcurrency),
    failureThreshold: int(readField(raw, 'failureThreshold'), 1, 10, RERANK_DEFAULTS.failureThreshold),
    cooldownMs: int(readField(raw, 'cooldownMs'), 5_000, 600_000, RERANK_DEFAULTS.cooldownMs)
  }
}

function oneLine(value: unknown, max = LOG_MAX): string {
  const message = readField(value, 'message')
  const text = String(message ?? value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > max ? text.slice(0, max - 1) + '…' : text
}

function statusOf(error: unknown): number {
  const response = readField(error, 'response')
  const cause = readField(error, 'cause')
  const status = Number(
    readField(error, 'status') ??
      readField(error, 'statusCode') ??
      readField(response, 'status') ??
      readField(cause, 'status')
  )
  return Number.isFinite(status) ? status : 0
}

export type RerankFailureReason = 'timeout' | 'invalid_response' | 'model_unavailable' | 'upstream_error'

/** Stable reason codes exposed to tool callers; never include provider payloads. */
export function rerankFailureReason(error: unknown): RerankFailureReason {
  const name = stringField(error, 'name')
  if (name === 'AbortError' || name === 'TimeoutError') return 'timeout'
  const code = stringField(error, 'code')
  if (code === 'RERANK_TIMEOUT') return 'timeout'
  if (code === 'RERANK_INVALID_SCORES') return 'invalid_response'
  if (name === 'NoModelError' || name === 'NoProviderError') return 'model_unavailable'
  if (code === 'NO_MODEL' || code === 'NO_PROVIDER') return 'model_unavailable'
  const status = statusOf(error)
  if (status === 401 || status === 402 || status === 403) return 'model_unavailable'
  if (status === 429 || status >= 500) return 'upstream_error'
  const message = oneLine(error, 160)
  if (
    /NoModel(?:Error)?|no (?:available )?model|model.*(?:not|un)available|model.*not found|unknown model|ambiguous bare model|register an alias|not configured|未配置|模型.*(?:不存在|不可用)/iu.test(
      message
    )
  ) {
    return 'model_unavailable'
  }
  if (/abort|timeout|超时|timed out/iu.test(message)) return 'timeout'
  return 'upstream_error'
}

function isDeterministic(reason: RerankFailureReason): boolean {
  return reason === 'model_unavailable'
}

export interface RerankCandidate {
  knowledge_title?: string
  title?: string
  content?: string
  matched_content?: string
  snippet?: string
}

export type RerankedHit<T extends RerankCandidate> = T & { rerankScore?: number }

export interface RerankCallOptions {
  model: string
  topN: number
  signal: AbortSignal
}

export type CallRerank = (query: string, docs: string[], options: RerankCallOptions) => Promise<unknown>

export interface RerankLogger {
  warn?(message: string): void
}

export interface RerankPlan {
  enabled: boolean
  matchCount: number
  probe: boolean
  reranked: boolean
  rerank_degraded?: boolean
  rerank_reason?: string
  probeStamp?: number
}

export interface RerankMeta {
  reranked: boolean
  rerank_degraded?: true
  rerank_reason?: string
}

export interface RerankApplyResult<T extends RerankCandidate> {
  hits: RerankedHit<T>[]
  meta: RerankMeta
}

export interface RerankSnapshot {
  state: 'CLOSED' | 'OPEN' | 'HALF_OPEN'
  failures: number
  backoffLevel: number
  inFlight: number
  probeInFlight: boolean
  openedUntil: number
  lastReason: string
}

export interface Reranker<T extends RerankCandidate = RerankCandidate> {
  plan(limit: number, mode?: string, requested?: boolean): RerankPlan
  apply(
    query: string,
    hits: readonly T[],
    limit: number,
    planned?: RerankPlan | null
  ): Promise<RerankApplyResult<T>>
  reset(): void
  dispose(): void
  snapshot(): RerankSnapshot
  config: RerankConfig
}

export interface RerankerOptions<T extends RerankCandidate = RerankCandidate> {
  callRerank?: CallRerank | undefined
  config?: unknown
  logger?: RerankLogger | null | undefined
  now?: (() => number) | undefined
}

function candidateText(hit: RerankCandidate, maxChars: number): string {
  const rawTitle = hit.knowledge_title ?? hit.title
  const title = typeof rawTitle === 'string' ? rawTitle.trim() : ''
  const rawContent =
    typeof hit.content === 'string' && hit.content !== ''
      ? hit.content
      : (hit.matched_content ?? hit.snippet)
  const content = typeof rawContent === 'string' ? rawContent : ''
  return `${title ? `[${title}] ` : ''}${content}`.slice(0, maxChars)
}

function rerankError(message: string, name: string, code: string): Error {
  const error = new Error(message)
  Object.assign(error, { name, code })
  return error
}

/**
 * Create one reranker instance. `callRerank` is injected so tests never touch
 * the network and so the plugin can soft-reference ChatLuna's runtime service.
 */
export function createReranker<T extends RerankCandidate = RerankCandidate>(
  options: RerankerOptions<T> = {}
): Reranker<T> {
  const callRerank = options.callRerank
  const logger = options.logger ?? null
  const now = options.now ?? (() => Date.now())
  const settings = normalizeRerankConfig(options.config ?? {})

  let state: 'CLOSED' | 'OPEN' | 'HALF_OPEN' = 'CLOSED'
  let failures = 0
  let openedUntil = 0
  let backoffLevel = 0
  let inFlight = 0
  let probeInFlight = false
  let probeStartedAt = 0
  let probeSeq = 0
  let probeOwner = 0
  let activeProbes = 0
  let lastCooldown = 0
  let lastReason = ''
  let epoch = 0
  const controllers = new Set<AbortController>()

  const warn = (message: string): void => {
    try {
      if (logger !== null && typeof logger.warn === 'function') logger.warn(`[rerank] ${message}`)
    } catch {
      // Logging must never influence fail-open behavior.
    }
  }

  function off(reason: string, degraded = false): RerankPlan {
    return {
      enabled: false,
      matchCount: 0,
      probe: false,
      reranked: false,
      ...(degraded ? { rerank_degraded: true, rerank_reason: reason } : {})
    }
  }

  // 60s -> 120s -> 300s -> 600s for the default base, always monotonic even when
  // the base cooldown is configured large.
  function backoffCooldown(): number {
    const ladder = [settings.cooldownMs, settings.cooldownMs * 2, DETERMINISTIC_COOLDOWN_MS, MAX_COOLDOWN_MS]
    const level = Math.min(backoffLevel, ladder.length - 1)
    let cooldown = settings.cooldownMs
    for (let index = 1; index <= level; index += 1) {
      const step = ladder[index]
      if (step !== undefined) cooldown = Math.max(cooldown, Math.min(step, MAX_COOLDOWN_MS))
    }
    return Math.min(cooldown, MAX_COOLDOWN_MS)
  }

  function openCircuit(cooldown: number, reason: string): void {
    const capped = Math.min(MAX_COOLDOWN_MS, Math.max(0, cooldown))
    state = 'OPEN'
    openedUntil = now() + capped
    lastCooldown = capped
    lastReason = reason
  }

  function noteFailure(reason: RerankFailureReason, probe = false): void {
    failures += 1
    if (isDeterministic(reason)) {
      openCircuit(DETERMINISTIC_COOLDOWN_MS, reason)
      warn(`重排熔断 ${DETERMINISTIC_COOLDOWN_MS / 1000}s：${reason}`)
      return
    }
    if (failures >= settings.failureThreshold) {
      // A failed half-open probe always doubles the cooldown it was probing;
      // transient errors after a deterministic open must not shorten it.
      const cooldown = probe ? Math.max(backoffCooldown(), lastCooldown * 2) : backoffCooldown()
      openCircuit(cooldown, reason)
      backoffLevel = Math.min(backoffLevel + 1, 3)
      warn(`连续失败 ${failures} 次，重排熔断 ${cooldown / 1000}s：${reason}`)
    }
  }

  function noteSuccess(): void {
    if (state !== 'CLOSED') warn('重排已恢复')
    state = 'CLOSED'
    failures = 0
    openedUntil = 0
    backoffLevel = 0
    lastCooldown = 0
    lastReason = ''
  }

  function plan(limit: number, mode = 'hybrid', requested?: boolean): RerankPlan {
    const max = Math.max(1, Math.trunc(Number(limit) || 10))
    if (!settings.enabled) return off('disabled')
    if (requested === false) return off('requested_off')
    if (settings.model === '') return off('model_unavailable')
    // keyword search defaults to bare RRF, but an explicit `rerank: true` opts back in.
    if (String(mode).toLowerCase() === 'keyword' && requested !== true) return off('keyword_mode')
    if (typeof callRerank !== 'function') return off('model_unavailable')

    const at = now()
    if (state === 'OPEN') {
      if (at < openedUntil) return off('circuit_open', true)
      state = 'HALF_OPEN'
    }

    if (inFlight >= settings.maxConcurrency) return off('concurrency_limited', true)

    let probe = false
    if (state === 'HALF_OPEN') {
      if (probeInFlight) {
        // Only an abandoned reservation may expire; a probe that actually
        // reached the provider is untouchable until it settles.
        if (activeProbes > 0 || at - probeStartedAt < PROBE_STALE_MS) return off('circuit_open', true)
        probeInFlight = false
      }
      probeInFlight = true
      probeStartedAt = at
      probeSeq += 1
      probeOwner = probeSeq
      probe = true
    }

    const sampled = Math.max(max * settings.candidateMultiplier, settings.minCandidates)
    const cap = Math.max(max, settings.maxCandidates)
    const matchCount = Math.min(HARD_MAX_CANDIDATES, cap, Math.max(max, sampled))
    return {
      enabled: true,
      matchCount,
      probe,
      reranked: false,
      ...(probe ? { probeStamp: probeOwner } : {})
    }
  }

  async function apply(
    query: string,
    hits: readonly T[],
    limit: number,
    planned: RerankPlan | null = null
  ): Promise<RerankApplyResult<T>> {
    const list = Array.isArray(hits) ? hits : []
    const max = Math.max(1, Math.trunc(Number(limit) || 10))
    const planResult = planned ?? plan(max, 'hybrid', undefined)
    const probe = planResult.probe === true
    // Probe plans must carry the stamp issued by plan(); a plan replayed after
    // its reservation was superseded must never touch the newer reservation.
    const probeStamp = probe && Number.isInteger(planResult.probeStamp) ? Number(planResult.probeStamp) : probe ? -1 : 0
    const releaseProbe = (): void => {
      if (probe && probeInFlight && probeOwner === probeStamp) {
        probeInFlight = false
        probeStartedAt = 0
        probeOwner = 0
      }
    }
    const circuitOpenOnly = (): RerankApplyResult<T> => ({
      hits: list.slice(0, max),
      meta: { reranked: false, rerank_degraded: true, rerank_reason: 'circuit_open' }
    })
    if (!planResult.enabled || list.length <= 1) {
      releaseProbe()
      return {
        hits: list.slice(0, max),
        meta: {
          reranked: false,
          ...(planResult.rerank_degraded === true
            ? { rerank_degraded: true, rerank_reason: planResult.rerank_reason ?? 'degraded' }
            : {})
        }
      }
    }
    if (probe) {
      if (probeOwner !== probeStamp) return circuitOpenOnly()
      // Consume the reservation within its window; otherwise free it so the
      // next plan can probe.
      if (activeProbes === 0 && now() - probeStartedAt >= PROBE_STALE_MS) {
        releaseProbe()
        return circuitOpenOnly()
      }
    }
    // One half-open probe at a time, even if the same plan object is applied
    // twice or a superseded reservation is replayed.
    if (probe && activeProbes > 0) return circuitOpenOnly()
    if (inFlight >= settings.maxConcurrency) {
      releaseProbe()
      return {
        hits: list.slice(0, max),
        meta: { reranked: false, rerank_degraded: true, rerank_reason: 'concurrency_limited' }
      }
    }

    const startEpoch = epoch
    inFlight += 1
    if (probe) activeProbes += 1
    // Never forward more than the planned candidate pool (or the hard cap),
    // even if the caller hands us a larger hit list.
    const plannedCount = Number.isFinite(planResult.matchCount) ? Math.trunc(planResult.matchCount) : list.length
    const candidates = list.slice(0, Math.min(HARD_MAX_CANDIDATES, Math.max(max, plannedCount, 1)))
    const controller = new AbortController()
    controllers.add(controller)
    const timeout = Promise.withResolvers<never>()
    const timer = setTimeout(() => {
      controller.abort()
      timeout.reject(rerankError('rerank timeout', 'TimeoutError', 'RERANK_TIMEOUT'))
    }, settings.timeoutMs)

    try {
      const docs = candidates.map((hit) => candidateText(hit, settings.maxDocChars))
      // Promise.race makes the budget absolute even if the injected provider
      // ignores AbortSignal; the signal still cancels the underlying request.
      const result: unknown = await Promise.race([
        typeof callRerank === 'function'
          ? callRerank(query, docs, { model: settings.model, topN: docs.length, signal: controller.signal })
          : Promise.resolve(undefined),
        timeout.promise
      ])
      const scoresRaw = readField(result, 'scores')
      if (!Array.isArray(scoresRaw) || scoresRaw.length !== docs.length) {
        throw rerankError('rerank score count mismatch', 'Error', 'RERANK_INVALID_SCORES')
      }
      // Index loop, not Array#every: `every` skips sparse holes and would
      // accept `new Array(n)` as a valid score vector.
      const scores: number[] = []
      for (let index = 0; index < scoresRaw.length; index += 1) {
        const score: unknown = scoresRaw[index]
        if (typeof score !== 'number' || !Number.isFinite(score)) {
          throw rerankError('rerank scores must be finite numbers', 'Error', 'RERANK_INVALID_SCORES')
        }
        scores.push(score)
      }

      const ranked: RerankedHit<T>[] = candidates
        .map((hit, index) => ({ hit, index, score: scores[index] ?? Number.NEGATIVE_INFINITY }))
        .sort((left, right) => right.score - left.score || left.index - right.index)
        .slice(0, max)
        .map(({ hit, score }) => ({ ...hit, rerankScore: score }))
      // Late results from requests started before the breaker opened (or
      // before a reset) must not rewrite circuit state.
      if (startEpoch === epoch && (probe || state === 'CLOSED')) noteSuccess()
      return { hits: ranked, meta: { reranked: true } }
    } catch (error) {
      const reason = rerankFailureReason(error)
      if (startEpoch === epoch && (probe || state === 'CLOSED')) {
        noteFailure(reason, probe)
        warn(`本次降级 RRF：${reason}（${oneLine(error)}）`)
      }
      return {
        hits: list.slice(0, max),
        meta: { reranked: false, rerank_degraded: true, rerank_reason: reason }
      }
    } finally {
      clearTimeout(timer)
      controllers.delete(controller)
      if (startEpoch === epoch) {
        inFlight -= 1
        if (probe) activeProbes -= 1
      }
      releaseProbe()
    }
  }

  function snapshot(): RerankSnapshot {
    return { state, failures, backoffLevel, inFlight, probeInFlight, openedUntil, lastReason }
  }

  function reset(): void {
    // Invalidate every request started before this point: their late results
    // must not decrement counters twice or reopen a freshly reset breaker.
    epoch += 1
    state = 'CLOSED'
    failures = 0
    openedUntil = 0
    backoffLevel = 0
    lastCooldown = 0
    probeInFlight = false
    probeStartedAt = 0
    probeOwner = 0
    activeProbes = 0
    inFlight = 0
    lastReason = ''
    for (const controller of controllers) controller.abort()
    controllers.clear()
  }

  function dispose(): void {
    reset()
  }

  return { plan, apply, reset, dispose, snapshot, config: settings }
}
