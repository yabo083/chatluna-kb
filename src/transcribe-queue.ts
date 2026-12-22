/**
 * Bounded background transcribe queue for image/audio/pdf enrichment.
 *
 * Invariants:
 * - At most `concurrency` jobs run at once; at most `pendingLimit` jobs wait
 *   (active jobs are excluded from the pending cap).
 * - Every document owns a generation. A superseded or cancelled job keeps its
 *   generation in the closure but `isCurrent()` turns false so it never commits.
 * - Jobs for the same document run serially in arrival order; a forced reschedule
 *   cancels the pending job and waits behind any running one.
 * - Each execution is bounded by a timeout that aborts its signal; timeout and
 *   failure paths warn only and never reject to the caller or go unhandled.
 * - `dispose()` aborts active jobs, clears timers and state, and rejects new work.
 */

export type TranscribeKind = 'image' | 'audio' | 'pdf'

export type TranscribeSettleOutcome = 'done' | 'failed' | 'timeout' | 'cancelled'

export interface TranscribeSettledJob {
  kbId: string
  docId: string
  kind: TranscribeKind
  generation: number
}

export interface TranscribeQueueJob {
  kbId: string
  docId: string
  kind: TranscribeKind
  force?: boolean | undefined
  onSettled?: ((outcome: TranscribeSettleOutcome) => void) | undefined
}

export interface TranscribeExecution {
  generation: number
  signal: AbortSignal
  isCurrent: () => boolean
}

export interface TranscribeQueueOptions {
  concurrency?: number
  pendingLimit?: number
  timeoutMs?: (job: TranscribeQueueJob) => number
  execute: (job: TranscribeQueueJob, execution: TranscribeExecution) => Promise<void>
  warn: (message: string) => void
  onSettled?: (job: TranscribeSettledJob, outcome: TranscribeSettleOutcome) => void
}

interface PendingJob {
  kbId: string
  docId: string
  kind: TranscribeKind
  force: boolean
  generation: number
  onSettled: ((outcome: TranscribeSettleOutcome) => void) | undefined
}

interface ActiveExecution {
  generation: number
  controller: AbortController
  timer: NodeJS.Timeout | undefined
  settled: boolean
  cancelled: boolean
  notified: boolean
  job: PendingJob
}

interface DocState {
  key: string
  kbId: string
  docId: string
  generation: number
  pending: PendingJob | undefined
  active: ActiveExecution | undefined
}

const DEFAULT_CONCURRENCY = 1
const DEFAULT_PENDING_LIMIT = 200
const DEFAULT_IMAGE_TIMEOUT_MS = 45_000
const DEFAULT_AUDIO_TIMEOUT_MS = 120_000

function docKey(kbId: string, docId: string): string {
  return `${kbId}\u0000${docId}`
}

function defaultTimeoutMs(job: TranscribeQueueJob): number {
  return job.kind === 'audio' ? DEFAULT_AUDIO_TIMEOUT_MS : DEFAULT_IMAGE_TIMEOUT_MS
}

export class TranscribeQueue {
  private readonly concurrency: number
  private readonly pendingLimit: number
  private readonly timeoutMs: (job: TranscribeQueueJob) => number
  private readonly execute: TranscribeQueueOptions['execute']
  private readonly warn: TranscribeQueueOptions['warn']
  private readonly onSettled: TranscribeQueueOptions['onSettled']
  private readonly states = new Map<string, DocState>()
  private readonly pendingOrder: string[] = []
  private activeTotal = 0
  private nextGeneration = 0
  private disposed = false

  constructor(options: TranscribeQueueOptions) {
    this.concurrency = options.concurrency ?? DEFAULT_CONCURRENCY
    this.pendingLimit = options.pendingLimit ?? DEFAULT_PENDING_LIMIT
    this.timeoutMs = options.timeoutMs ?? defaultTimeoutMs
    this.execute = options.execute
    this.warn = options.warn
    this.onSettled = options.onSettled
  }

  /**
   * Queue a transcribe job. A duplicate for a pending/running document is
   * coalesced (returns false) unless `force: true` supersedes it.
   */
  schedule(job: TranscribeQueueJob): boolean {
    if (this.disposed) return false
    const key = docKey(job.kbId, job.docId)
    const existing = this.states.get(key)
    if (
      existing !== undefined &&
      job.force !== true &&
      (existing.pending !== undefined || existing.active !== undefined)
    ) {
      return false
    }
    const replacingPending = existing?.pending !== undefined
    if (!replacingPending && this.pendingOrder.length >= this.pendingLimit) {
      this.warn(`transcribe queue full (${this.pendingLimit}); dropped ${job.kind} for ${job.kbId}/${job.docId}`)
      return false
    }
    let state = existing
    if (state === undefined) {
      state = { key, kbId: job.kbId, docId: job.docId, generation: 0, pending: undefined, active: undefined }
      this.states.set(key, state)
    }
    this.nextGeneration += 1
    state.generation = this.nextGeneration
    const pending: PendingJob = {
      kbId: job.kbId,
      docId: job.docId,
      kind: job.kind,
      force: job.force === true,
      generation: state.generation,
      onSettled: job.onSettled
    }
    const replaced = state.pending
    if (state.pending === undefined) this.pendingOrder.push(key)
    state.pending = pending
    if (replaced !== undefined) this.notifySettled(replaced, 'cancelled')
    this.pump()
    return true
  }

  /** Supersede pending/in-flight work for one document and abort its signal. */
  cancelDoc(kbId: string, docId: string): void {
    if (this.disposed) return
    const state = this.states.get(docKey(kbId, docId))
    if (state === undefined) return
    this.cancelState(state)
  }

  /** Supersede pending/in-flight work for every document of a KB. */
  cancelKb(kbId: string): void {
    if (this.disposed) return
    for (const state of [...this.states.values()]) {
      if (state.kbId === kbId) this.cancelState(state)
    }
  }

  /** True while `generation` is still the latest accepted job for the document. */
  isCurrent(kbId: string, docId: string, generation: number): boolean {
    if (this.disposed) return false
    const state = this.states.get(docKey(kbId, docId))
    if (state === undefined || state.generation !== generation) return false
    return state.active?.generation === generation || state.pending?.generation === generation
  }

  get pendingCount(): number {
    return this.pendingOrder.length
  }

  get activeCount(): number {
    return this.activeTotal
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const state of this.states.values()) {
      if (state.pending !== undefined) {
        const pending = state.pending
        state.pending = undefined
        this.notifySettled(pending, 'cancelled')
      }
      const active = state.active
      if (active !== undefined) {
        if (!active.settled) {
          active.settled = true
          active.cancelled = true
          clearTimeout(active.timer)
          try {
            active.controller.abort()
          } catch {
            // Abort listeners throwing must not break disposal.
          }
          this.notifyToken(active, 'cancelled')
        }
        state.active = undefined
      }
    }
    this.states.clear()
    this.pendingOrder.length = 0
    this.activeTotal = 0
  }

  private notifySettled(job: PendingJob, outcome: TranscribeSettleOutcome): void {
    const settledJob: TranscribeSettledJob = {
      kbId: job.kbId,
      docId: job.docId,
      kind: job.kind,
      generation: job.generation
    }
    if (this.onSettled !== undefined) {
      try {
        this.onSettled(settledJob, outcome)
      } catch (error) {
        this.warn(`transcribe onSettled callback failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (job.onSettled !== undefined) {
      try {
        job.onSettled(outcome)
      } catch (error) {
        this.warn(`transcribe job onSettled callback failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  private notifyToken(token: ActiveExecution, outcome: TranscribeSettleOutcome): void {
    if (token.notified) return
    token.notified = true
    this.notifySettled(token.job, outcome)
  }

  private cancelState(state: DocState): void {
    this.nextGeneration += 1
    state.generation = this.nextGeneration
    if (state.pending !== undefined) {
      const pending = state.pending
      state.pending = undefined
      const index = this.pendingOrder.indexOf(state.key)
      if (index !== -1) this.pendingOrder.splice(index, 1)
      this.notifySettled(pending, 'cancelled')
    }
    const active = state.active
    if (active !== undefined) {
      active.cancelled = true
      try {
        active.controller.abort()
      } catch {
        // Abort listeners throwing must not break cancellation.
      }
    }
    this.cleanupState(state)
  }

  private pump(): void {
    if (this.disposed) return
    while (this.activeTotal < this.concurrency) {
      const index = this.pendingOrder.findIndex((key) => {
        const state = this.states.get(key)
        return state !== undefined && state.pending !== undefined && state.active === undefined
      })
      if (index === -1) return
      const key = this.pendingOrder[index]
      if (key === undefined) {
        this.pendingOrder.splice(index, 1)
        continue
      }
      const state = this.states.get(key)
      const job = state?.pending
      this.pendingOrder.splice(index, 1)
      if (state === undefined || job === undefined) continue
      state.pending = undefined
      this.startJob(state, job)
    }
  }

  private startJob(state: DocState, job: PendingJob): void {
    const controller = new AbortController()
    const token: ActiveExecution = {
      generation: job.generation,
      controller,
      timer: undefined,
      settled: false,
      cancelled: false,
      notified: false,
      job
    }
    state.active = token
    this.activeTotal += 1
    const timeout = this.timeoutMs(job)
    token.timer = setTimeout(() => {
      if (token.settled) return
      if (state.generation === job.generation) {
        this.warn(`transcribe ${job.kind} timed out after ${timeout}ms (${job.kbId}/${job.docId})`)
      }
      this.settleJob(state, token, 'timeout')
    }, timeout)
    const execution: TranscribeExecution = {
      generation: job.generation,
      signal: controller.signal,
      isCurrent: () =>
        !this.disposed && state.generation === job.generation && state.active === token && !token.settled
    }
    let promise: Promise<void>
    try {
      promise = this.execute(job, execution)
    } catch (error) {
      this.handleJobFailure(state, token, job, error)
      return
    }
    promise.then(
      () => {
        this.settleJob(state, token, token.cancelled || this.disposed ? 'cancelled' : 'done')
      },
      (error: unknown) => {
        this.handleJobFailure(state, token, job, error)
      }
    )
  }

  private handleJobFailure(state: DocState, token: ActiveExecution, job: PendingJob, error: unknown): void {
    if (token.settled) return
    const cancelled = token.cancelled || this.disposed
    const message = error instanceof Error ? error.message : String(error)
    if (!cancelled && state.active === token && state.generation === job.generation) {
      this.warn(`transcribe ${job.kind} failed for ${job.kbId}/${job.docId}: ${message}`)
    }
    this.settleJob(state, token, cancelled ? 'cancelled' : 'failed')
  }

  private settleJob(state: DocState, token: ActiveExecution, outcome: TranscribeSettleOutcome): void {
    if (token.settled) return
    token.settled = true
    clearTimeout(token.timer)
    if (outcome === 'timeout') {
      token.cancelled = true
      try {
        token.controller.abort()
      } catch {
        // Abort listeners throwing must not break settlement.
      }
    }
    if (state.active === token) {
      state.active = undefined
      if (this.activeTotal > 0) this.activeTotal -= 1
    }
    this.cleanupState(state)
    this.notifyToken(token, outcome)
    this.pump()
  }

  private cleanupState(state: DocState): void {
    if (state.pending !== undefined || state.active !== undefined) return
    if (this.states.get(state.key) === state) this.states.delete(state.key)
  }
}
