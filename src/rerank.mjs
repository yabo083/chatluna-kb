// Optional second-stage reranking for kb_read(action="search").
//
// Design invariants:
// - Fail-open: any timeout, HTTP error, bad score contract or missing runtime
//   falls back to the original WeKnora RRF order. kb_read must never fail or
//   block because the reranker is unhealthy.
// - Bounded: one request per search, hard timeout, capped candidates and a
//   small in-flight counter; concurrency overflow goes straight to RRF.
// - No credentials here. The caller injects `callRerank`; this module only
//   passes the model address and candidate texts.
export const RERANK_DEFAULTS = Object.freeze({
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
// A half-open reservation is taken synchronously in `plan()` but only consumed
// by a later `apply()`. If the caller abandons the plan (e.g. the search call
// itself failed), the reservation must expire instead of pinning the breaker
// in HALF_OPEN forever.
const PROBE_STALE_MS = 30_000
const LOG_MAX = 240

function int(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

export function normalizeRerankConfig(raw) {
  const cfg = raw !== null && typeof raw === 'object' ? raw : {}
  return {
    enabled: cfg.enabled !== false,
    model: String(cfg.model ?? RERANK_DEFAULTS.model).trim(),
    candidateMultiplier: int(cfg.candidateMultiplier, 1, 6, RERANK_DEFAULTS.candidateMultiplier),
    minCandidates: int(cfg.minCandidates, 5, 50, RERANK_DEFAULTS.minCandidates),
    maxCandidates: int(cfg.maxCandidates, 10, HARD_MAX_CANDIDATES, RERANK_DEFAULTS.maxCandidates),
    maxDocChars: int(cfg.maxDocChars, 200, 4000, RERANK_DEFAULTS.maxDocChars),
    timeoutMs: int(cfg.timeoutMs, 500, 15_000, RERANK_DEFAULTS.timeoutMs),
    maxConcurrency: int(cfg.maxConcurrency, 1, 8, RERANK_DEFAULTS.maxConcurrency),
    failureThreshold: int(cfg.failureThreshold, 1, 10, RERANK_DEFAULTS.failureThreshold),
    cooldownMs: int(cfg.cooldownMs, 5_000, 600_000, RERANK_DEFAULTS.cooldownMs)
  }
}

function oneLine(value, max = LOG_MAX) {
  const text = String(value?.message ?? value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? text.slice(0, max - 1) + '…' : text
}

function statusOf(error) {
  const status = Number(
    error?.status ?? error?.statusCode ?? error?.response?.status ?? error?.cause?.status
  )
  return Number.isFinite(status) ? status : 0
}

/** Stable reason codes exposed to tool callers; never include provider payloads. */
export function rerankFailureReason(error) {
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError') return 'timeout'
  if (error?.code === 'RERANK_TIMEOUT') return 'timeout'
  if (error?.code === 'RERANK_INVALID_SCORES') return 'invalid_response'
  // Real ChatLuna runtime shapes: missing role/provider is deterministic and
  // must not be retried on every search.
  if (error?.name === 'NoModelError' || error?.name === 'NoProviderError') return 'model_unavailable'
  if (error?.code === 'NO_MODEL' || error?.code === 'NO_PROVIDER') return 'model_unavailable'
  const status = statusOf(error)
  // 402 = quota exhausted / free tier expired: retrying cannot help.
  if (status === 401 || status === 402 || status === 403) return 'model_unavailable'
  if (status === 429 || status >= 500) return 'upstream_error'
  const message = oneLine(error, 160)
  if (/NoModel(?:Error)?|no (?:available )?model|model.*(?:not|un)available|model.*not found|unknown model|ambiguous bare model|register an alias|not configured|未配置|模型.*(?:不存在|不可用)/iu.test(message)) {
    return 'model_unavailable'
  }
  if (/abort|timeout|超时|timed out/iu.test(message)) return 'timeout'
  return 'upstream_error'
}

function isDeterministic(reason) {
  return reason === 'model_unavailable'
}

function candidateText(hit, maxChars) {
  const title = typeof hit?.knowledge_title === 'string' ? hit.knowledge_title.trim() : ''
  const raw = typeof hit?.content === 'string' && hit.content !== '' ? hit.content : hit?.matched_content
  const content = typeof raw === 'string' ? raw : ''
  return `${title ? `[${title}] ` : ''}${content}`.slice(0, maxChars)
}

/**
 * Create one reranker instance. `callRerank` is injected so tests never touch
 * the network and so the plugin can soft-reference ChatLuna's runtime service.
 */
export function createReranker({
  callRerank,
  config = {},
  logger = null,
  now = () => Date.now()
} = {}) {
  const settings = normalizeRerankConfig(config)
  let state = 'CLOSED'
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
  const controllers = new Set()

  const warn = (message) => {
    try {
      if (typeof logger?.warn === 'function') logger.warn(`[rerank] ${message}`)
    } catch {
      // Logging must never influence fail-open behavior.
    }
  }

  function off(reason, degraded = false) {
    return {
      enabled: false,
      matchCount: 0,
      probe: false,
      reranked: false,
      ...(degraded ? { rerank_degraded: true, rerank_reason: reason } : {})
    }
  }

  // 60s → 120s → 300s → 600s for the default base, always monotonic even when
  // the base cooldown is configured large.
  function backoffCooldown() {
    const ladder = [
      settings.cooldownMs,
      settings.cooldownMs * 2,
      DETERMINISTIC_COOLDOWN_MS,
      MAX_COOLDOWN_MS
    ]
    const level = Math.min(backoffLevel, ladder.length - 1)
    let cooldown = settings.cooldownMs
    for (let index = 1; index <= level; index += 1) {
      cooldown = Math.max(cooldown, Math.min(ladder[index], MAX_COOLDOWN_MS))
    }
    return Math.min(cooldown, MAX_COOLDOWN_MS)
  }

  function openCircuit(cooldown, reason) {
    const capped = Math.min(MAX_COOLDOWN_MS, Math.max(0, cooldown))
    state = 'OPEN'
    openedUntil = now() + capped
    lastCooldown = capped
    lastReason = reason
  }

  function noteFailure(reason, probe = false) {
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

  function noteSuccess() {
    if (state !== 'CLOSED') warn('重排已恢复')
    state = 'CLOSED'
    failures = 0
    openedUntil = 0
    backoffLevel = 0
    lastCooldown = 0
    lastReason = ''
  }

  function plan(limit, mode = 'hybrid', requested) {
    const max = Math.max(1, Math.trunc(Number(limit) || 10))
    if (!settings.enabled) return off('disabled')
    if (requested === false) return off('requested_off')
    if (settings.model === '') return off('model_unavailable')
    // keyword search defaults to bare RRF, but an explicit `rerank: true`
    // opts back in.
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

  async function apply(query, hits, limit, planned = null) {
    const list = Array.isArray(hits) ? hits : []
    const max = Math.max(1, Math.trunc(Number(limit) || 10))
    const planResult = planned ?? plan(max, 'hybrid', undefined)
    const probe = planResult.probe === true
    // Probe plans must carry the stamp issued by plan(); a plan replayed after
    // its reservation was superseded must never touch the newer reservation.
    const probeStamp = probe && Number.isInteger(planResult.probeStamp) ? planResult.probeStamp : probe ? -1 : 0
    const releaseProbe = () => {
      if (probe && probeInFlight && probeOwner === probeStamp) {
        probeInFlight = false
        probeStartedAt = 0
        probeOwner = 0
      }
    }
    const circuitOpenOnly = () => ({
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
            ? { rerank_degraded: true, rerank_reason: planResult.rerank_reason }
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
    // twice or a superseded reservation is replayed. Check this before the
    // concurrency branch so a replay never releases the running probe.
    if (probe && activeProbes > 0) {
      return circuitOpenOnly()
    }
    if (inFlight >= settings.maxConcurrency) {
      releaseProbe()
      return { hits: list.slice(0, max), meta: { reranked: false, rerank_degraded: true, rerank_reason: 'concurrency_limited' } }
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
    let timer = null
    const timedOut = new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        const error = new Error('rerank timeout')
        error.name = 'TimeoutError'
        error.code = 'RERANK_TIMEOUT'
        reject(error)
      }, settings.timeoutMs)
      timer.unref?.()
    })

    try {
      const docs = candidates.map((hit) => candidateText(hit, settings.maxDocChars))
      // Promise.race makes the budget absolute even if the injected provider
      // ignores AbortSignal; the signal still cancels the underlying request.
      const result = await Promise.race([
        callRerank(query, docs, {
          model: settings.model,
          topN: docs.length,
          signal: controller.signal
        }),
        timedOut
      ])
      const scores = result?.scores
      if (!Array.isArray(scores) || scores.length !== docs.length) {
        const error = new Error('rerank score count mismatch')
        error.code = 'RERANK_INVALID_SCORES'
        throw error
      }
      // Index loop, not Array#every: `every` skips sparse holes and would
      // accept `new Array(n)` as a valid score vector.
      for (let index = 0; index < scores.length; index += 1) {
        const score = scores[index]
        if (typeof score !== 'number' || !Number.isFinite(score)) {
          const error = new Error('rerank scores must be finite numbers')
          error.code = 'RERANK_INVALID_SCORES'
          throw error
        }
      }

      const ranked = candidates
        .map((hit, index) => ({ hit, index, score: scores[index] }))
        .sort((left, right) => right.score - left.score || left.index - right.index)
        .slice(0, max)
        .map(({ hit, score }) => ({ ...hit, rerank_score: score }))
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

  function snapshot() {
    return { state, failures, backoffLevel, inFlight, probeInFlight, openedUntil, lastReason }
  }

  function reset() {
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

  function dispose() {
    reset()
  }

  return { plan, apply, reset, dispose, snapshot, config: settings }
}
