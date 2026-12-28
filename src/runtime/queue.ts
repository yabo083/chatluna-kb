/**
 * Generic bounded FIFO background execution queue with per-key serial execution,
 * monotonic generation tracking, payload coalescing, cancellation, timeouts,
 * backpressure waiters, and clean disposal.
 *
 * Shared across TranscribeQueue, VectorSyncManager, Enrichment, and MultimodalDirect.
 */

export type KeyedQueueOutcome = 'done' | 'failed' | 'timeout' | 'cancelled'

export type ActiveDuplicatePolicy = 'ignore' | 'enqueue' | 'abort-and-enqueue'

export interface KeyedQueueExecution {
  readonly generation: number
  readonly signal: AbortSignal
  isCurrent(): boolean
}

export interface KeyedCoalescingQueueOptions<Job> {
  keyOf(job: Job): string
  groupOf?(job: Job): string
  concurrency: number | (() => number)
  pendingLimit: number
  /** When true, capacity limit counts `pendingCount + activeCount` (used by multimodal direct). */
  pendingLimitIncludesActive?: boolean
  /** Optional dynamic gate; when returning false, `pump()` pauses starting new executions. */
  canStart?: () => boolean
  /** Optional per-job execution timeout in milliseconds; aborts `execution.signal` on expiry. */
  timeoutMs?: (job: Job) => number | undefined
  /**
   * Merge an incoming job into an already-queued pending job for the same key.
   * Return `'ignore'` to coalesce as a no-op (returns `false` from `schedule`).
   * Return `'drop'` to bump generation and remove the pending entry (returns `true`).
   * Return the replacement job to update pending payload and bump generation.
   * When omitted: non-forced duplicates are ignored; `force: true` replaces pending.
   */
  coalescePending?: (existing: Job, incoming: Job, force: boolean) => Job | 'ignore' | 'drop'
  /**
   * Policy when an execution for the same key is currently active and no pending job exists yet.
   * When omitted: non-forced duplicates return `'ignore'`; `force: true` returns `'enqueue'`.
   */
  onActiveDuplicate?: (active: Job, incoming: Job, force: boolean) => ActiveDuplicatePolicy
  execute(job: Job, execution: KeyedQueueExecution): Promise<void>
  onSettled?: (job: Job, generation: number, outcome: KeyedQueueOutcome) => void
  onError?: (job: Job, error: unknown, cancelled: boolean, isCurrent: boolean) => void
  onTimeout?: (job: Job, timeoutMs: number, isCurrent: boolean) => void
  onOverflow?: (job: Job) => void
  /** Invoked when the queue becomes completely idle (`activeCount === 0 && pendingCount === 0`). */
  onDrained?: () => void
  warn?: (message: string) => void
}

interface PendingEntry<Job> {
  job: Job
  generation: number
}

interface ActiveEntry<Job> {
  job: Job
  generation: number
  controller: AbortController
  timer: NodeJS.Timeout | undefined
  settled: boolean
  cancelled: boolean
  notified: boolean
}

interface KeyState<Job> {
  key: string
  group: string
  generation: number
  pending: PendingEntry<Job> | undefined
  active: ActiveEntry<Job> | undefined
}

export class KeyedCoalescingQueue<Job> {
  private readonly keyOf: (job: Job) => string
  private readonly groupOf: ((job: Job) => string) | undefined
  private readonly concurrencyOption: number | (() => number)
  private readonly pendingLimit: number
  private readonly pendingLimitIncludesActive: boolean
  private readonly canStart: (() => boolean) | undefined
  private readonly timeoutMs: ((job: Job) => number | undefined) | undefined
  private readonly coalescePending: KeyedCoalescingQueueOptions<Job>['coalescePending']
  private readonly onActiveDuplicate: KeyedCoalescingQueueOptions<Job>['onActiveDuplicate']
  private readonly execute: KeyedCoalescingQueueOptions<Job>['execute']
  private readonly onSettled: KeyedCoalescingQueueOptions<Job>['onSettled']
  private readonly onError: KeyedCoalescingQueueOptions<Job>['onError']
  private readonly onTimeout: KeyedCoalescingQueueOptions<Job>['onTimeout']
  private readonly onOverflow: KeyedCoalescingQueueOptions<Job>['onOverflow']
  private readonly onDrained: (() => void) | undefined
  private readonly warn: ((message: string) => void) | undefined

  private readonly states = new Map<string, KeyState<Job>>()
  private readonly pendingOrder: string[] = []
  private readonly activePromises = new Set<Promise<void>>()
  private readonly capacityWaiters = new Set<() => void>()
  private readonly idleWaiters = new Set<() => void>()

  private activeTotal = 0
  private completedTotal = 0
  private failedTotal = 0
  private droppedTotal = 0
  private nextGeneration = 0
  private drainedNotified = true
  private disposed = false

  constructor(options: KeyedCoalescingQueueOptions<Job>) {
    this.keyOf = options.keyOf
    this.groupOf = options.groupOf
    this.concurrencyOption = options.concurrency
    this.pendingLimit = Number.isFinite(options.pendingLimit)
      ? Math.max(1, Math.trunc(options.pendingLimit))
      : 1
    this.pendingLimitIncludesActive = options.pendingLimitIncludesActive === true
    this.canStart = options.canStart
    this.timeoutMs = options.timeoutMs
    this.coalescePending = options.coalescePending
    this.onActiveDuplicate = options.onActiveDuplicate
    this.execute = options.execute
    this.onSettled = options.onSettled
    this.onError = options.onError
    this.onTimeout = options.onTimeout
    this.onOverflow = options.onOverflow
    this.onDrained = options.onDrained
    this.warn = options.warn
  }

  get activeCount(): number {
    return this.activeTotal
  }

  get pendingCount(): number {
    return this.pendingOrder.length
  }

  get completedCount(): number {
    return this.completedTotal
  }

  get failedCount(): number {
    return this.failedTotal
  }

  get droppedCount(): number {
    return this.droppedTotal
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  get stateCount(): number {
    return this.states.size
  }

  /** Schedule or coalesce a job. Returns true when accepted/queued, false when ignored, full, or disposed. */
  schedule(job: Job, options?: { force?: boolean }): boolean {
    if (this.disposed) return false
    const force = options?.force === true
    const key = this.keyOf(job)
    const group = this.groupOf?.(job) ?? ''
    const existing = this.states.get(key)

    if (existing?.pending !== undefined) {
      let nextJob: Job | 'ignore' | 'drop'
      if (this.coalescePending !== undefined) {
        nextJob = this.coalescePending(existing.pending.job, job, force)
      } else {
        nextJob = force ? job : 'ignore'
      }
      if (nextJob === 'ignore') return false
      const replaced = existing.pending
      this.nextGeneration += 1
      existing.generation = this.nextGeneration
      existing.group = group
      if (nextJob === 'drop') {
        existing.pending = undefined
        this.removePendingKey(key)
        this.cleanupState(existing)
        this.notifyIdleWaiters()
        return true
      }
      existing.pending = { job: nextJob, generation: existing.generation }
      // Only emit 'cancelled' for force-replacement when caller did not merge into existing payload.
      if (this.coalescePending === undefined) {
        this.notifySettled(replaced.job, replaced.generation, 'cancelled')
      }
      this.pump()
      return true
    }

    let abortExistingActive = false
    if (existing?.active !== undefined) {
      const policy: ActiveDuplicatePolicy =
        this.onActiveDuplicate !== undefined
          ? this.onActiveDuplicate(existing.active.job, job, force)
          : force
            ? 'enqueue'
            : 'ignore'
      if (policy === 'ignore') return false
      abortExistingActive = policy === 'abort-and-enqueue'
    }

    const usedSlots = this.pendingLimitIncludesActive
      ? this.pendingOrder.length + this.activeTotal
      : this.pendingOrder.length
    if (usedSlots >= this.pendingLimit) {
      this.droppedTotal += 1
      this.safeCallback('onOverflow', () => this.onOverflow?.(job))
      return false
    }

    let state = existing
    if (state === undefined) {
      state = { key, group, generation: 0, pending: undefined, active: undefined }
      this.states.set(key, state)
    }
    this.drainedNotified = false
    this.nextGeneration += 1
    state.generation = this.nextGeneration
    state.group = group
    state.pending = { job, generation: state.generation }
    this.pendingOrder.push(key)

    if (abortExistingActive && state.active !== undefined) {
      state.active.cancelled = true
      this.abortQuietly(state.active.controller)
    }

    this.pump()
    return true
  }

  /**
   * Transform or drop a key's pending entry while bumping its generation (cancelling any active
   * generation check without discarding preserved pending cleanup work).
   */
  modifyPending(
    key: string,
    updater: (pending: Job, generation: number) => Job | undefined,
    options?: { group?: string; abortActive?: boolean }
  ): void {
    if (this.disposed) return
    const state = this.states.get(key)
    if (state === undefined) return
    if (options?.group !== undefined && state.group !== options.group) return
    this.applyModifyState(state, updater, options?.abortActive === true)
  }

  /** Apply `modifyPending` to every tracked key belonging to `group`. */
  modifyPendingByGroup(
    group: string,
    updater: (pending: Job, generation: number) => Job | undefined,
    options?: { abortActive?: boolean }
  ): void {
    if (this.disposed) return
    for (const state of [...this.states.values()]) {
      if (state.group !== group) continue
      this.applyModifyState(state, updater, options?.abortActive === true)
    }
  }

  /** Cancel pending and abort in-flight work for a single key. */
  cancelKey(key: string): void {
    if (this.disposed) return
    const state = this.states.get(key)
    if (state === undefined) return
    this.cancelState(state)
    this.notifyIdleWaiters()
  }

  /** Cancel pending and abort in-flight work for every key matching `group`. */
  cancelGroup(group: string): void {
    if (this.disposed) return
    for (const state of [...this.states.values()]) {
      if (state.group === group) this.cancelState(state)
    }
    this.notifyIdleWaiters()
  }

  /** Cancel every pending and active job without permanently disposing the queue. */
  cancelAll(): void {
    if (this.disposed) return
    for (const state of [...this.states.values()]) {
      this.cancelState(state)
    }
    this.notifyIdleWaiters()
  }

  /** True while `generation` is still the latest accepted job for `key`. */
  isCurrent(key: string, generation: number): boolean {
    if (this.disposed) return false
    const state = this.states.get(key)
    if (state === undefined || state.generation !== generation) return false
    return state.active?.generation === generation || state.pending?.generation === generation
  }

  /** True while `key` (or any key when omitted) has active or pending work. */
  isBusy(key?: string): boolean {
    if (this.disposed) return false
    if (key === undefined) return this.activeTotal > 0 || this.pendingOrder.length > 0
    const state = this.states.get(key)
    return state !== undefined && (state.active !== undefined || state.pending !== undefined)
  }

  /** True while `key` has a queued pending job waiting to run. */
  hasPending(key: string): boolean {
    if (this.disposed) return false
    return this.states.get(key)?.pending !== undefined
  }

  /** Snapshot all keys currently pending or active, optionally filtered by `group`. */
  liveKeys(group?: string): string[] {
    const out: string[] = []
    for (const [key, state] of this.states) {
      if (group !== undefined && state.group !== group) continue
      if (state.active !== undefined || state.pending !== undefined) out.push(key)
    }
    return out
  }

  /** Snapshot currently executing promises so callers can await in-flight work during shutdown. */
  activeSnapshot(): Promise<void>[] {
    return [...this.activePromises]
  }

  /** Resolve once `pendingCount < limit` (or on dispose/abort). */
  waitForPendingBelow(limit: number, signal?: AbortSignal): Promise<void> {
    if (this.disposed || limit <= 0 || this.pendingOrder.length < limit || signal?.aborted === true) {
      return Promise.resolve()
    }
    const { promise, resolve } = Promise.withResolvers<void>()
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      this.capacityWaiters.delete(check)
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }
    const check = (): void => {
      if (!this.disposed && this.pendingOrder.length >= limit) return
      finish()
    }
    const onAbort = (): void => finish()
    this.capacityWaiters.add(check)
    signal?.addEventListener('abort', onAbort, { once: true })
    return promise
  }

  /** Resolve once `key` (or the whole queue) has no active or pending work, bounded by optional timeout. */
  waitForIdle(key?: string, timeoutMs?: number): Promise<void> {
    if (!this.isBusy(key)) return Promise.resolve()
    const { promise, resolve } = Promise.withResolvers<void>()
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const finish = (): void => {
      if (settled) return
      if (!this.isBusy(key)) {
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        this.idleWaiters.delete(finish)
        resolve()
      }
    }
    if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return
        settled = true
        this.idleWaiters.delete(finish)
        resolve()
      }, timeoutMs)
      timer.unref()
    }
    this.idleWaiters.add(finish)
    return promise
  }

  /** Try starting eligible pending jobs (call after external `canStart` gate re-opens). */
  pump(): void {
    if (this.disposed) return
    if (this.canStart !== undefined && !this.canStart()) return
    const limit = this.currentConcurrency()
    while (this.activeTotal < limit) {
      const index = this.pendingOrder.findIndex((key) => {
        const state = this.states.get(key)
        return state !== undefined && state.pending !== undefined && state.active === undefined
      })
      if (index === -1) return
      const key = this.pendingOrder[index]
      this.pendingOrder.splice(index, 1)
      if (key === undefined) continue
      const state = this.states.get(key)
      const pending = state?.pending
      if (state === undefined || pending === undefined) continue
      state.pending = undefined
      this.notifyCapacityWaiters()
      this.startJob(state, pending)
    }
  }

  /** Abort all active jobs, clear pending entries, wake all waiters, and reject future schedules. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const state of this.states.values()) {
      if (state.pending !== undefined) {
        const pending = state.pending
        state.pending = undefined
        this.notifySettled(pending.job, pending.generation, 'cancelled')
      }
      const active = state.active
      if (active !== undefined) {
        if (!active.settled) {
          active.settled = true
          active.cancelled = true
          if (active.timer !== undefined) clearTimeout(active.timer)
          this.abortQuietly(active.controller)
          this.notifyToken(active, 'cancelled')
        }
        state.active = undefined
      }
    }
    this.states.clear()
    this.pendingOrder.length = 0
    this.activeTotal = 0
    this.notifyCapacityWaiters()
    this.notifyIdleWaiters()
  }

  private currentConcurrency(): number {
    const raw = typeof this.concurrencyOption === 'function' ? this.concurrencyOption() : this.concurrencyOption
    return Math.max(1, Math.trunc(Number.isFinite(raw) ? raw : 1))
  }

  private applyModifyState(
    state: KeyState<Job>,
    updater: (pending: Job, generation: number) => Job | undefined,
    abortActive: boolean
  ): void {
    this.nextGeneration += 1
    state.generation = this.nextGeneration
    if (state.pending !== undefined) {
      const updated = updater(state.pending.job, state.generation)
      if (updated === undefined) {
        state.pending = undefined
        this.removePendingKey(state.key)
      } else {
        state.pending = { job: updated, generation: state.generation }
      }
    }
    if (abortActive && state.active !== undefined) {
      state.active.cancelled = true
      this.abortQuietly(state.active.controller)
    }
    this.cleanupState(state)
    this.notifyIdleWaiters()
  }

  private cancelState(state: KeyState<Job>): void {
    this.nextGeneration += 1
    state.generation = this.nextGeneration
    if (state.pending !== undefined) {
      const pending = state.pending
      state.pending = undefined
      this.removePendingKey(state.key)
      this.notifySettled(pending.job, pending.generation, 'cancelled')
    }
    const active = state.active
    if (active !== undefined) {
      active.cancelled = true
      this.abortQuietly(active.controller)
    }
    this.cleanupState(state)
  }

  private removePendingKey(key: string): void {
    const index = this.pendingOrder.indexOf(key)
    if (index !== -1) {
      this.pendingOrder.splice(index, 1)
      this.notifyCapacityWaiters()
    }
  }

  private startJob(state: KeyState<Job>, pending: PendingEntry<Job>): void {
    const controller = new AbortController()
    const token: ActiveEntry<Job> = {
      job: pending.job,
      generation: pending.generation,
      controller,
      timer: undefined,
      settled: false,
      cancelled: false,
      notified: false
    }
    state.active = token
    this.activeTotal += 1
    this.drainedNotified = false
    let timeout: number | undefined
    if (this.timeoutMs !== undefined) {
      try {
        timeout = this.timeoutMs(pending.job)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.warn?.(`queue timeoutMs callback failed: ${message}`)
      }
    }
    if (timeout !== undefined && Number.isFinite(timeout) && timeout > 0) {
      token.timer = setTimeout(() => {
        if (token.settled) return
        this.safeCallback('onTimeout', () =>
          this.onTimeout?.(pending.job, timeout, state.generation === pending.generation)
        )
        this.settleJob(state, token, 'timeout')
      }, timeout)
      token.timer.unref()
    }
    const execution: KeyedQueueExecution = {
      generation: pending.generation,
      signal: controller.signal,
      isCurrent: () =>
        !this.disposed && state.generation === pending.generation && state.active === token && !token.settled
    }
    let promise: Promise<void>
    try {
      promise = this.execute(pending.job, execution)
    } catch (error) {
      this.handleJobFailure(state, token, error)
      return
    }
    const tracked: Promise<void> = promise.then(
      () => {
        this.settleJob(state, token, token.cancelled || this.disposed ? 'cancelled' : 'done')
      },
      (error: unknown) => {
        this.handleJobFailure(state, token, error)
      }
    ).finally(() => {
      this.activePromises.delete(tracked)
    })
    this.activePromises.add(tracked)
  }

  private handleJobFailure(state: KeyState<Job>, token: ActiveEntry<Job>, error: unknown): void {
    if (token.settled) return
    const cancelled = token.cancelled || this.disposed
    const isCurrent = !cancelled && state.active === token && state.generation === token.generation
    this.safeCallback('onError', () => this.onError?.(token.job, error, cancelled, isCurrent))
    this.settleJob(state, token, cancelled ? 'cancelled' : 'failed')
  }

  private settleJob(state: KeyState<Job>, token: ActiveEntry<Job>, outcome: KeyedQueueOutcome): void {
    if (token.settled) return
    token.settled = true
    if (token.timer !== undefined) clearTimeout(token.timer)
    if (outcome === 'timeout') {
      token.cancelled = true
      this.abortQuietly(token.controller)
    }
    if (outcome === 'done' && !this.disposed) this.completedTotal += 1
    else if ((outcome === 'failed' || outcome === 'timeout') && !this.disposed) this.failedTotal += 1
    if (state.active === token) {
      state.active = undefined
      if (this.activeTotal > 0) this.activeTotal -= 1
    }
    this.cleanupState(state)
    this.notifyToken(token, outcome)
    this.pump()
    this.notifyIdleWaiters()
    if (!this.disposed && this.activeTotal === 0 && this.pendingOrder.length === 0 && !this.drainedNotified) {
      this.drainedNotified = true
      this.safeCallback('onDrained', () => this.onDrained?.())
    }
  }

  private safeCallback(name: string, fn: () => void): void {
    try {
      fn()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.warn?.(`queue ${name} callback failed: ${message}`)
    }
  }

  private notifySettled(job: Job, generation: number, outcome: KeyedQueueOutcome): void {
    if (this.onSettled === undefined) return
    try {
      this.onSettled(job, generation, outcome)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.warn?.(`queue onSettled callback failed: ${message}`)
    }
  }

  private notifyToken(token: ActiveEntry<Job>, outcome: KeyedQueueOutcome): void {
    if (token.notified) return
    token.notified = true
    this.notifySettled(token.job, token.generation, outcome)
  }

  private notifyCapacityWaiters(): void {
    for (const waiter of [...this.capacityWaiters]) waiter()
  }

  private notifyIdleWaiters(): void {
    for (const waiter of [...this.idleWaiters]) waiter()
  }

  private cleanupState(state: KeyState<Job>): void {
    if (state.pending !== undefined || state.active !== undefined) return
    if (this.states.get(state.key) === state) this.states.delete(state.key)
  }

  private abortQuietly(controller: AbortController): void {
    try {
      controller.abort()
    } catch {
      // Abort listeners throwing must not break queue transitions.
    }
  }
}
