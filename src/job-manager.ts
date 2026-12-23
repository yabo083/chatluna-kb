/**
 * Bounded background job manager for KB maintenance work.
 *
 * Invariants:
 * - At most `maxConcurrent` jobs execute at once; queued jobs start FIFO.
 * - At most `maxJobs` records are retained. Retention pruning only removes
 *   terminal jobs; if every retained record is active, `create` rejects with a
 *   bounded-capacity error rather than growing without bound.
 * - Run results are normalized once into bounded, JSON-safe structures
 *   (<= 32 KiB estimated) and snapshots are deep-cloned from that safe copy.
 * - Every started execution reaches a terminal state, releases its concurrency
 *   slot and resolves its settled signal even when callbacks throw or a job is
 *   cancelled in the scheduling microtask window.
 * - A cancelled running job aborts its signal immediately but keeps its
 *   concurrency slot until the underlying `run` promise settles.
 * - Terminal/cancelled records drop their `spec` closure and `AbortController`
 *   reference; only bounded view data remains.
 */

export type KbJobKind = 'rebuild_index' | 'rebuild_vectors' | 'transcribe'

export type KbJobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'

export interface KbJobProgress {
  current: number
  total: number | null
  percent: number | null
  message: string | null
}

export interface KbJobThroughput {
  itemsPerSec?: number
  chunksPerSec?: number
}

/** One document failure carried by job progress and kept bounded in the job view. */
export interface KbJobFailedItem {
  docId: string
  title?: string
  reason: string
}

export interface KbJobView {
  id: string
  kind: KbJobKind
  kbId: string | null
  title: string
  status: KbJobStatus
  progress: KbJobProgress
  result: Record<string, unknown> | null
  error: string | null
  createdAt: number
  startedAt: number | null
  finishedAt: number | null
  canCancel: boolean
  throughput?: KbJobThroughput
  etaMs?: number
  failedItems?: readonly KbJobFailedItem[]
}

export interface KbJobProgressUpdate {
  current?: number
  total?: number | null
  message?: string
  /** Monotonic chunk count processed so far, used to derive `throughput.chunksPerSec`. */
  chunks?: number
  /** Explicit throughput overrides; when omitted the manager derives them from elapsed time. */
  throughput?: KbJobThroughput
  /** Explicit ETA override in milliseconds; otherwise derived from remaining items and rate. */
  etaMs?: number
  /** Append one failed document to the bounded failure list. */
  failedItem?: KbJobFailedItem
  /** Replace the bounded failure list with this snapshot (max 50 entries kept). */
  failedItems?: readonly KbJobFailedItem[]
}

export interface KbJobContext {
  signal: AbortSignal
  isCancelled(): boolean
  progress(update: KbJobProgressUpdate): void
}

export interface KbJobSpec {
  kind: KbJobKind
  kbId?: string | null
  title: string
  run(ctx: KbJobContext): Promise<Record<string, unknown> | undefined | void>
}

export interface KbJobManagerOptions {
  maxJobs?: number
  maxConcurrent?: number
  retentionMs?: number
  now?: () => number
  warn?: (message: string) => void
}

interface JobRecord {
  id: string
  seq: number
  kind: KbJobKind
  kbId: string | null
  title: string
  status: KbJobStatus
  progress: KbJobProgress
  result: Record<string, unknown> | null
  error: string | null
  createdAt: number
  startedAt: number | null
  finishedAt: number | null
  controller: AbortController | null
  cancelled: boolean
  spec: KbJobSpec | null
  settled: Promise<void>
  resolveSettled: () => void
  settledDone: boolean
  chunks: number
  failedItems: KbJobFailedItem[]
  throughput: KbJobThroughput | undefined
  etaMs: number | undefined
}

interface SanitizeState {
  bytes: number
  nodes: number
  overflow: boolean
  stack: Set<object>
}

const DEFAULT_MAX_JOBS = 100
const DEFAULT_MAX_CONCURRENT = 2
const DEFAULT_RETENTION_MS = 3_600_000
const MAX_TEXT_LENGTH = 300
const MAX_RESULT_BYTES = 32 * 1024
const MAX_RESULT_STRING_LENGTH = 2048
const MAX_RESULT_KEY_LENGTH = 128
const MAX_RESULT_KEYS = 128
const MAX_RESULT_ARRAY = 128
const MAX_RESULT_DEPTH = 8
const MAX_RESULT_NODES = 4096
const MAX_FAILED_ITEMS = 50

function clip(value: string): string {
  return value.length <= MAX_TEXT_LENGTH ? value : value.slice(0, MAX_TEXT_LENGTH)
}

function roundRate(value: number): number {
  return Math.round(Math.max(0, value) * 1000) / 1000
}

function validRate(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value < 0) return undefined
  return roundRate(value)
}

function normalizeFailedItem(raw: KbJobFailedItem): KbJobFailedItem | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const docId = typeof raw.docId === 'string' ? raw.docId.trim() : ''
  if (docId === '') return undefined
  const reasonRaw = typeof raw.reason === 'string' ? raw.reason.trim() : ''
  const reason = clip(reasonRaw === '' ? 'failed' : reasonRaw)
  const titleRaw = typeof raw.title === 'string' ? raw.title.trim() : ''
  return {
    docId: clip(docId),
    reason,
    ...(titleRaw === '' ? {} : { title: clip(titleRaw) })
  }
}

function isTerminal(status: KbJobStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value)
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message.length > 0 ? error.message : error.name
  }
  if (typeof error === 'string' && error.length > 0) return error
  try {
    return String(error)
  } catch {
    return 'job failed'
  }
}

function charge(state: SanitizeState, bytes: number): void {
  if (!Number.isFinite(bytes) || bytes <= 0) return
  state.bytes += bytes
  if (state.bytes > MAX_RESULT_BYTES) state.overflow = true
}

function jsonStringBytes(value: string): number {
  try {
    const text = JSON.stringify(value)
    if (typeof text === 'string') return Buffer.byteLength(text, 'utf8')
  } catch {
    // Fall through to the worst-case estimate.
  }
  return value.length * 6
}

function sanitizeValue(value: unknown, depth: number, state: SanitizeState): unknown {
  if (state.overflow) return null
  state.nodes += 1
  if (state.nodes > MAX_RESULT_NODES) {
    state.overflow = true
    return null
  }
  if (value === null) {
    charge(state, 4)
    return null
  }
  switch (typeof value) {
    case 'string': {
      const clipped =
        value.length > MAX_RESULT_STRING_LENGTH ? value.slice(0, MAX_RESULT_STRING_LENGTH) : value
      // Charge the escaped JSON bytes of the clipped value plus a worst-case
      // 6-byte escape estimate for the unscanned tail so huge strings overflow.
      charge(state, jsonStringBytes(clipped) + (value.length - clipped.length) * 6)
      return clipped
    }
    case 'number':
      charge(state, 24)
      return Number.isFinite(value) ? value : null
    case 'boolean':
      charge(state, 5)
      return value
    case 'bigint': {
      const text = value.toString()
      const clipped =
        text.length > MAX_RESULT_STRING_LENGTH ? text.slice(0, MAX_RESULT_STRING_LENGTH) : text
      charge(state, jsonStringBytes(clipped) + (text.length - clipped.length) * 6)
      return clipped
    }
    case 'undefined':
    case 'function':
    case 'symbol':
      charge(state, 4)
      return null
    case 'object': {
      if (depth >= MAX_RESULT_DEPTH) {
        charge(state, 4)
        return null
      }
      if (state.stack.has(value)) {
        charge(state, 12)
        return '[Circular]'
      }
      state.stack.add(value)
      try {
        if (isUnknownArray(value)) {
          let rawLength: unknown
          try {
            rawLength = value.length
          } catch {
            state.overflow = true
            return null
          }
          if (
            typeof rawLength !== 'number' ||
            !Number.isFinite(rawLength) ||
            rawLength < 0
          ) {
            state.overflow = true
            return null
          }
          const limit = Math.min(Math.floor(rawLength), MAX_RESULT_ARRAY)
          charge(state, 2 + limit)
          if (rawLength > limit) {
            charge(state, Math.min(rawLength - limit, MAX_RESULT_BYTES * 2))
          }
          const out: unknown[] = []
          for (let i = 0; i < limit; i++) {
            if (state.overflow) break
            let item: unknown
            try {
              item = value[i]
            } catch {
              item = null
            }
            out.push(sanitizeValue(item, depth + 1, state))
          }
          return out
        }
        if (!isRecord(value)) {
          charge(state, 2)
          return null
        }
        const out: Record<string, unknown> = {}
        let count = 0
        charge(state, 2)
        try {
          for (const key in value) {
            if (!Object.prototype.hasOwnProperty.call(value, key)) continue
            count += 1
            if (count > MAX_RESULT_KEYS) break
            if (state.overflow) break
            const safeKey =
              key.length > MAX_RESULT_KEY_LENGTH ? key.slice(0, MAX_RESULT_KEY_LENGTH) : key
            charge(
              state,
              jsonStringBytes(safeKey) + 2 + (key.length - safeKey.length) * 6
            )
            if (state.overflow) break
            let property: unknown
            try {
              property = value[key]
            } catch {
              continue
            }
            if (
              property === undefined ||
              typeof property === 'function' ||
              typeof property === 'symbol'
            ) {
              continue
            }
            const safe = sanitizeValue(property, depth + 1, state)
            if (state.overflow) break
            try {
              Object.defineProperty(out, safeKey, {
                value: safe,
                enumerable: true,
                writable: true,
                configurable: true
              })
            } catch {
              // Ignore keys that cannot be defined safely.
            }
          }
        } catch {
          // Proxy traps or hostile objects can throw during enumeration; keep
          // whatever was collected safely so far.
        }
        return out
      } finally {
        state.stack.delete(value)
      }
    }
    default:
      return null
  }
}

function normalizeResult(value: unknown): Record<string, unknown> | null {
  if (value === undefined || value === null) return null
  const state: SanitizeState = { bytes: 0, nodes: 0, overflow: false, stack: new Set<object>() }
  let sanitized: unknown
  try {
    sanitized = sanitizeValue(value, 0, state)
  } catch {
    return { truncated: true, originalBytes: state.bytes }
  }
  if (state.overflow) return { truncated: true, originalBytes: state.bytes }
  if (sanitized === null || sanitized === undefined) return null
  const candidate: Record<string, unknown> = isRecord(sanitized)
    ? sanitized
    : { value: sanitized }
  try {
    const text = JSON.stringify(candidate)
    if (typeof text === 'string' && Buffer.byteLength(text, 'utf8') > MAX_RESULT_BYTES) {
      return { truncated: true, originalBytes: state.bytes }
    }
  } catch {
    return { truncated: true, originalBytes: state.bytes }
  }
  return candidate
}

function cloneSafeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  if (isUnknownArray(value)) {
    const out: unknown[] = []
    for (let i = 0; i < value.length; i++) out.push(cloneSafeValue(value[i]))
    return out
  }
  if (!isRecord(value)) return null
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value)) {
    Object.defineProperty(out, key, {
      value: cloneSafeValue(value[key]),
      enumerable: true,
      writable: true,
      configurable: true
    })
  }
  return out
}

export class KbJobManager {
  private readonly maxJobs: number
  private readonly maxConcurrent: number
  private readonly retentionMs: number
  private readonly now: () => number
  private readonly warn: (message: string) => void
  private readonly jobs = new Map<string, JobRecord>()
  private queue: JobRecord[] = []
  private readonly inflight = new Set<Promise<void>>()
  private runningCount = 0
  private nextSeq = 0
  private drainScheduled = false
  private disposed = false
  private disposePromise: Promise<void> | undefined

  constructor(options?: KbJobManagerOptions) {
    const clampCount = (value: number | undefined, fallback: number): number => {
      if (value === undefined || !Number.isFinite(value)) return fallback
      const floored = Math.floor(value)
      return floored < 1 ? 1 : floored
    }
    this.maxJobs = clampCount(options?.maxJobs, DEFAULT_MAX_JOBS)
    this.maxConcurrent = clampCount(options?.maxConcurrent, DEFAULT_MAX_CONCURRENT)
    const retention = options?.retentionMs
    this.retentionMs =
      retention !== undefined && Number.isFinite(retention) && retention >= 0
        ? retention
        : DEFAULT_RETENTION_MS
    this.now = options?.now ?? Date.now
    this.warn = options?.warn ?? ((message: string) => console.warn(message))
  }

  create(spec: KbJobSpec): KbJobView {
    if (this.disposed) throw new Error('job manager disposed')
    this.pruneExpired()
    while (this.jobs.size >= this.maxJobs) {
      const oldest = this.findOldestTerminal()
      if (oldest === undefined) {
        this.warn(`job capacity reached (${this.maxJobs}); rejected ${spec.kind}`)
        throw new Error('job limit reached')
      }
      this.jobs.delete(oldest.id)
    }
    const createdAt = this.timestamp()
    const seq = ++this.nextSeq
    const id = `job-${seq}`
    const { promise: settled, resolve } = Promise.withResolvers<void>()
    const job: JobRecord = {
      id,
      seq,
      kind: spec.kind,
      kbId: spec.kbId ?? null,
      title: clip(spec.title),
      status: 'queued',
      progress: { current: 0, total: null, percent: null, message: null },
      result: null,
      error: null,
      createdAt,
      startedAt: null,
      finishedAt: null,
      controller: new AbortController(),
      cancelled: false,
      spec,
      settled,
      resolveSettled: resolve,
      settledDone: false,
      chunks: 0,
      failedItems: [],
      throughput: undefined,
      etaMs: undefined
    }
    this.jobs.set(id, job)
    this.queue.push(job)
    this.scheduleDrain()
    return this.snapshot(job)
  }

  get(id: string): KbJobView | undefined {
    this.pruneExpired()
    const job = this.jobs.get(id)
    return job === undefined ? undefined : this.snapshot(job)
  }

  list(): KbJobView[] {
    this.pruneExpired()
    return [...this.jobs.values()]
      .sort((a, b) => b.createdAt - a.createdAt || b.seq - a.seq)
      .map((job) => this.snapshot(job))
  }

  cancel(id: string): boolean {
    const job = this.jobs.get(id)
    if (job === undefined) return false
    if (job.status !== 'queued' && job.status !== 'running') return false
    this.cancelRecord(job)
    return true
  }

  wait(id: string): Promise<KbJobView> {
    const job = this.jobs.get(id)
    if (job === undefined) return Promise.reject(new Error('job not found'))
    if (isTerminal(job.status)) return Promise.resolve(this.snapshot(job))
    return job.settled.then(() => this.snapshot(job))
  }

  dispose(): Promise<void> {
    if (this.disposePromise !== undefined) return this.disposePromise
    this.disposed = true
    for (const job of this.jobs.values()) {
      if (job.status === 'queued' || job.status === 'running') {
        this.cancelRecord(job)
      }
    }
    this.queue.length = 0
    const pending = [...this.inflight]
    this.disposePromise = Promise.all(pending).then(
      () => undefined,
      () => undefined
    )
    return this.disposePromise
  }

  private timestamp(): number {
    try {
      return this.now()
    } catch {
      return Date.now()
    }
  }

  private scheduleDrain(): void {
    if (this.drainScheduled || this.disposed) return
    this.drainScheduled = true
    queueMicrotask(() => {
      this.drainScheduled = false
      this.drain()
    })
  }

  private drain(): void {
    if (this.disposed) return
    while (this.runningCount < this.maxConcurrent) {
      const next = this.shiftQueued()
      if (next === undefined) break
      this.start(next)
    }
  }

  private shiftQueued(): JobRecord | undefined {
    while (this.queue.length > 0) {
      const candidate = this.queue.shift()
      if (candidate !== undefined && candidate.status === 'queued' && !candidate.cancelled) {
        return candidate
      }
    }
    return undefined
  }

  private start(job: JobRecord): void {
    const spec = job.spec
    const controller = job.controller
    if (spec === null || controller === null) {
      job.status = 'failed'
      job.error = 'job missing spec'
      job.finishedAt = this.timestamp()
      this.finish(job)
      return
    }
    // Capture the run entry point and release the record's closure/controller
    // ownership; the record must not retain the service spec while running.
    let run: KbJobSpec['run']
    try {
      run = spec.run
    } catch (error) {
      if (job.status !== 'queued' || job.cancelled || job.controller === null) {
        job.spec = null
        if (!job.settledDone) this.finish(job)
        return
      }
      let message = 'job failed'
      try {
        message = clip(errorMessage(error))
      } catch {
        message = 'job failed'
      }
      if (job.status !== 'queued' || job.cancelled) {
        job.spec = null
        if (!job.settledDone) this.finish(job)
        return
      }
      job.spec = null
      job.status = 'failed'
      job.error = message
      job.finishedAt = this.timestamp()
      this.finish(job)
      return
    }
    if (job.status !== 'queued' || job.cancelled || job.controller === null) {
      job.spec = null
      if (!job.settledDone) this.finish(job)
      return
    }
    job.spec = null
    job.status = 'running'
    job.startedAt = this.timestamp()
    this.runningCount += 1
    const signal = controller.signal
    const ctx: KbJobContext = {
      signal,
      isCancelled: () => job.cancelled || signal.aborted,
      progress: (update) => {
        try {
          this.applyProgress(job, update)
        } catch {
          // Progress updates must never break job execution.
        }
      }
    }
    const runPromise = Promise.resolve().then(() => {
      // A cancel in the scheduling microtask window must skip the run callback
      // entirely; the slot is still released by the settlement chain below.
      if (job.cancelled || job.status !== 'running' || signal.aborted) return undefined
      return run.call(spec, ctx)
    })
    let track: Promise<void> | undefined
    const release = (): void => {
      this.runningCount = Math.max(0, this.runningCount - 1)
      if (track !== undefined) this.inflight.delete(track)
      if (!job.settledDone) {
        if (!isTerminal(job.status)) {
          this.failJob(job, new Error('job ended without settling'))
        }
        if (!job.settledDone) this.finish(job)
      }
      this.drain()
    }
    track = runPromise
      .then(
        (value) => {
          try {
            this.completeJob(job, value)
          } catch {
            this.failJob(job, new Error('job completion failed'))
          }
        },
        (error: unknown) => {
          this.failJob(job, error)
        }
      )
      .then(release, release)
    this.inflight.add(track)
  }

  private applyProgress(job: JobRecord, update: KbJobProgressUpdate): void {
    if (job.status !== 'running' || job.cancelled) return
    const previous = job.progress
    let total = previous.total
    if (update.total !== undefined) {
      if (update.total === null) {
        total = null
      } else if (Number.isFinite(update.total)) {
        total = Math.max(0, update.total)
      }
    }
    let current = previous.current
    if (update.current !== undefined && Number.isFinite(update.current)) {
      current = Math.max(current, Math.max(0, update.current))
    }
    if (total !== null) current = Math.min(current, total)
    const percent =
      total !== null && total > 0
        ? Math.round(Math.min(100, Math.max(0, (current / total) * 100)) * 10) / 10
        : null
    let message = previous.message
    if (update.message !== undefined) message = clip(update.message)
    if (job.status !== 'running' || job.cancelled) return
    job.progress = { current, total, percent, message }
    if (update.failedItems !== undefined) {
      const next: KbJobFailedItem[] = []
      const source = update.failedItems
      const scanLimit = Math.min(source.length, MAX_FAILED_ITEMS * 4)
      for (let index = 0; index < scanLimit && next.length < MAX_FAILED_ITEMS; index += 1) {
        const raw = source[index]
        if (raw === undefined) continue
        const item = normalizeFailedItem(raw)
        if (item === undefined || next.some((existing) => existing.docId === item.docId)) continue
        next.push(item)
      }
      job.failedItems = next
    }
    if (update.failedItem !== undefined) {
      const item = normalizeFailedItem(update.failedItem)
      if (
        item !== undefined &&
        job.failedItems.length < MAX_FAILED_ITEMS &&
        !job.failedItems.some((existing) => existing.docId === item.docId)
      ) {
        job.failedItems.push(item)
      }
    }
    if (update.chunks !== undefined && Number.isFinite(update.chunks)) {
      job.chunks = Math.max(job.chunks, Math.max(0, Math.trunc(update.chunks)))
    }
    const elapsedMs = job.startedAt === null ? 0 : Math.max(0, this.timestamp() - job.startedAt)
    const elapsedSec = elapsedMs / 1000
    const prior = job.throughput
    const itemsPerSec =
      validRate(update.throughput?.itemsPerSec) ??
      (elapsedSec > 0 ? roundRate(current / elapsedSec) : prior?.itemsPerSec)
    const chunksPerSec =
      validRate(update.throughput?.chunksPerSec) ??
      (elapsedSec > 0 && (update.chunks !== undefined || job.chunks > 0)
        ? roundRate(job.chunks / elapsedSec)
        : prior?.chunksPerSec)
    if (itemsPerSec !== undefined || chunksPerSec !== undefined) {
      job.throughput = {
        ...(itemsPerSec === undefined ? {} : { itemsPerSec }),
        ...(chunksPerSec === undefined ? {} : { chunksPerSec })
      }
    }
    let etaMs = update.etaMs
    if (etaMs !== undefined && (!Number.isFinite(etaMs) || etaMs < 0)) etaMs = undefined
    if (etaMs === undefined && total !== null && total > 0) {
      if (current >= total) etaMs = 0
      else if (itemsPerSec !== undefined && itemsPerSec > 0) {
        etaMs = Math.max(0, Math.round(((total - current) / itemsPerSec) * 1000))
      }
    }
    if (etaMs !== undefined) job.etaMs = etaMs
  }

  private finalizeMetrics(job: JobRecord): void {
    if (job.startedAt === null || job.finishedAt === null) return
    const elapsedSec = Math.max(0, job.finishedAt - job.startedAt) / 1000
    if (elapsedSec > 0) {
      const prior = job.throughput
      const itemsPerSec =
        job.progress.current > 0 ? roundRate(job.progress.current / elapsedSec) : (prior?.itemsPerSec ?? 0)
      const chunksPerSec =
        job.chunks > 0 || prior?.chunksPerSec !== undefined
          ? roundRate(job.chunks / elapsedSec)
          : prior?.chunksPerSec
      job.throughput = {
        itemsPerSec,
        ...(chunksPerSec === undefined ? {} : { chunksPerSec })
      }
    }
    job.etaMs = 0
  }

  private completeJob(job: JobRecord, value: unknown): void {
    if (job.cancelled || job.status !== 'running') return
    let result: Record<string, unknown> | null
    try {
      result = normalizeResult(value)
    } catch {
      result = { truncated: true, originalBytes: 0 }
    }
    if (job.cancelled || job.status !== 'running') return
    job.result = result
    job.status = 'completed'
    job.finishedAt = this.timestamp()
    this.finalizeMetrics(job)
    this.finish(job)
  }

  private failJob(job: JobRecord, error: unknown): void {
    if (job.cancelled || isTerminal(job.status)) return
    let message = 'job failed'
    try {
      message = clip(errorMessage(error))
    } catch {
      message = 'job failed'
    }
    if (job.cancelled || isTerminal(job.status)) return
    job.error = message
    job.status = 'failed'
    job.finishedAt = this.timestamp()
    this.finalizeMetrics(job)
    this.finish(job)
  }

  private cancelRecord(job: JobRecord): void {
    if (job.status === 'queued') {
      this.queue = this.queue.filter((item) => item !== job)
    }
    job.cancelled = true
    const controller = job.controller
    job.controller = null
    job.spec = null
    if (controller !== null) {
      try {
        controller.abort()
      } catch {
        // Abort listeners throwing must not break cancellation.
      }
    }
    job.status = 'cancelled'
    job.finishedAt = this.timestamp()
    this.finalizeMetrics(job)
    this.finish(job)
  }

  private finish(job: JobRecord): void {
    job.spec = null
    job.controller = null
    if (job.settledDone) return
    job.settledDone = true
    try {
      job.resolveSettled()
    } catch {
      // Promise resolvers do not throw; guard regardless.
    }
  }

  private pruneExpired(): void {
    const current = this.timestamp()
    for (const job of [...this.jobs.values()]) {
      if (
        isTerminal(job.status) &&
        job.finishedAt !== null &&
        current - job.finishedAt > this.retentionMs
      ) {
        this.jobs.delete(job.id)
      }
    }
  }

  private findOldestTerminal(): JobRecord | undefined {
    let oldest: JobRecord | undefined
    for (const job of this.jobs.values()) {
      if (!isTerminal(job.status)) continue
      if (
        oldest === undefined ||
        (job.finishedAt ?? job.createdAt) < (oldest.finishedAt ?? oldest.createdAt) ||
        ((job.finishedAt ?? job.createdAt) === (oldest.finishedAt ?? oldest.createdAt) &&
          job.seq < oldest.seq)
      ) {
        oldest = job
      }
    }
    return oldest
  }

  private snapshot(job: JobRecord): KbJobView {
    let result: Record<string, unknown> | null = null
    if (job.result !== null) {
      try {
        const cloned = cloneSafeValue(job.result)
        result = isRecord(cloned) ? cloned : { value: cloned }
      } catch {
        result = { truncated: true, originalBytes: 0 }
      }
    }
    return {
      id: job.id,
      kind: job.kind,
      kbId: job.kbId,
      title: job.title,
      status: job.status,
      progress: { ...job.progress },
      result,
      error: job.error,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      canCancel: job.status === 'queued' || job.status === 'running',
      ...(job.throughput === undefined ? {} : { throughput: { ...job.throughput } }),
      ...(job.etaMs === undefined ? {} : { etaMs: job.etaMs }),
      ...(job.failedItems.length === 0
        ? {}
        : { failedItems: job.failedItems.map((item) => ({ ...item })) })
    }
  }
}
