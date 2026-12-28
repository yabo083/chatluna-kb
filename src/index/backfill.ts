/**
 * Automatic vector eligibility and bounded background backfill scheduler.
 *
 * Layer: `index/` — depends ONLY on `../types.ts`, `../infra/*`,
 * `../runtime/*`, and sibling `index/*`.
 */

import {
  BACKFILL_BATCH_SIZE,
  BACKFILL_BATCH_TIMEOUT_MS,
  BACKFILL_PENDING_LIMIT
} from '../infra/constants.ts'
import { isInlineImageAsset, isVectorIndexed, metaObject, parseMetaJson } from '../infra/meta.ts'
import type { KbRuntime } from '../runtime/kb-runtime.ts'
import { settingsThresholdsMet } from '../runtime/settings-helpers.ts'
import type { KbDocumentTotals } from '../runtime/store.ts'
import type { KbDocumentRow } from '../types.ts'
import type { VectorSyncManager } from './vector-sync.ts'

export interface KbBackfillDeps {
  readonly writeVectorMetaJson: (doc: KbDocumentRow, metaJson: string) => Promise<KbDocumentRow>
  readonly scheduleVectorSync: (
    kbId: string,
    docId: string,
    removeChunkIds: readonly string[],
    vectorize: boolean,
    chunkIds?: readonly string[]
  ) => boolean
}

export class KbBackfillManager {
  private readonly generations = new Map<string, number>()
  private readonly tokens = new Map<string, number>()
  private readonly tasks = new Map<string, Promise<void>>()
  private readonly timers = new Set<NodeJS.Timeout>()
  private readonly waiters = new Set<() => void>()
  private readonly docSettleWaiters = new Map<string, Set<() => void>>()
  private reservations = 0
  private readonly capacityWaiters = new Set<() => void>()

  private readonly rt: KbRuntime
  private readonly vectorSync: VectorSyncManager
  private readonly deps: KbBackfillDeps

  constructor(rt: KbRuntime, vectorSync: VectorSyncManager, deps: KbBackfillDeps) {
    this.rt = rt
    this.vectorSync = vectorSync
    this.deps = deps
  }

  async shouldAutoVectorizeKb(
    kbId: string,
    totals?: KbDocumentTotals,
    alreadyVectorized?: boolean
  ): Promise<boolean> {
    const settings = this.rt.settings
    if (!settings.vectorAutoEnabled) return false
    if (this.rt.vector === undefined || !this.rt.canEmbedTextForKb(kbId)) return false
    const counts = totals ?? await this.rt.store.totals(kbId)
    if (counts.docCount <= 0 && counts.totalChars <= 0) return false
    if (alreadyVectorized === true || this.rt.vectorizedKbs.has(kbId)) return true
    if (settingsThresholdsMet(counts.docCount, counts.totalChars, settings)) return true
    const docs = await this.rt.store.listDocuments(kbId)
    const indexed = docs.some((doc) => !isInlineImageAsset(doc) && isVectorIndexed(doc))
    if (indexed) this.rt.vectorizedKbs.add(kbId)
    return indexed
  }

  handleVectorDocUpdated(doc: KbDocumentRow): void {
    const meta = parseMetaJson(doc.meta_json)
    if (meta['vectorPending'] === true) return
    if (meta['vectorIndexed'] === true) this.rt.vectorizedKbs.add(doc.kb_id)
    this.notifyDocSettled(doc.id)
  }

  private notifyDocSettled(docId: string): void {
    const waiters = this.docSettleWaiters.get(docId)
    if (waiters === undefined) return
    this.docSettleWaiters.delete(docId)
    for (const handler of [...waiters]) handler()
  }

  cancel(kbId: string): void {
    this.generations.set(kbId, (this.generations.get(kbId) ?? 0) + 1)
    this.tokens.delete(kbId)
    this.tasks.delete(kbId)
    for (const abort of [...this.waiters]) abort()
    this.notifyCapacity()
  }

  cancelAll(): void {
    for (const kbId of [...this.tokens.keys()]) this.cancel(kbId)
    for (const kbId of this.rt.effectiveKbs().map((kb) => kb.id)) {
      this.generations.set(kbId, (this.generations.get(kbId) ?? 0) + 1)
    }
    for (const abort of [...this.waiters]) abort()
    this.notifyCapacity()
  }

  dispose(): void {
    for (const timer of [...this.timers]) clearTimeout(timer)
    this.timers.clear()
    for (const abort of [...this.waiters]) abort()
    this.waiters.clear()
    this.notifyCapacity()
    this.capacityWaiters.clear()
    this.docSettleWaiters.clear()
    this.tokens.clear()
    this.tasks.clear()
    this.generations.clear()
  }

  waitForVectorBatch(ids: readonly string[]): Promise<readonly string[]> {
    if (ids.length === 0 || this.rt.isDisposed) return Promise.resolve([])
    const { promise, resolve } = Promise.withResolvers<readonly string[]>()
    const unique = [...new Set(ids)]
    const remaining = new Set(unique)
    const settled = new Set<string>()
    const handlers = new Map<string, () => void>()
    let timer: NodeJS.Timeout | undefined
    let finished = false
    const finish = (): void => {
      if (finished) return
      finished = true
      if (timer !== undefined) {
        clearTimeout(timer)
        this.timers.delete(timer)
      }
      for (const [id, handler] of handlers) {
        const waiters = this.docSettleWaiters.get(id)
        if (waiters === undefined) continue
        waiters.delete(handler)
        if (waiters.size === 0) this.docSettleWaiters.delete(id)
      }
      this.waiters.delete(abort)
      resolve([...settled])
    }
    const abort = (): void => finish()
    const markSettled = (id: string): void => {
      if (!remaining.delete(id)) return
      settled.add(id)
      const handler = handlers.get(id)
      handlers.delete(id)
      if (handler !== undefined) {
        const waiters = this.docSettleWaiters.get(id)
        if (waiters !== undefined) {
          waiters.delete(handler)
          if (waiters.size === 0) this.docSettleWaiters.delete(id)
        }
      }
      if (remaining.size === 0) finish()
    }
    for (const id of unique) {
      const handler = (): void => {
        markSettled(id)
      }
      handlers.set(id, handler)
      let waiters = this.docSettleWaiters.get(id)
      if (waiters === undefined) {
        waiters = new Set()
        this.docSettleWaiters.set(id, waiters)
      }
      waiters.add(handler)
    }
    timer = setTimeout(() => finish(), BACKFILL_BATCH_TIMEOUT_MS)
    timer.unref()
    this.timers.add(timer)
    this.waiters.add(abort)
    const reconcile = async (): Promise<void> => {
      for (const id of unique) {
        if (finished) return
        if (!remaining.has(id)) continue
        let doc: KbDocumentRow | undefined
        try {
          doc = await this.rt.store.getDocument(id)
        } catch {
          continue
        }
        if (finished) return
        if (doc === undefined || metaObject(doc.meta_json)['vectorPending'] !== true) markSettled(id)
      }
    }
    reconcile().catch(() => undefined)
    return promise
  }

  private async markVectorPending(doc: KbDocumentRow): Promise<KbDocumentRow | undefined> {
    try {
      return await this.rt.enqueueKb(doc.kb_id, async () => {
        if (this.rt.isDisposed) return undefined
        const latest = await this.rt.store.getDocument(doc.id)
        const base = latest ?? doc
        if (base.kb_id !== doc.kb_id || isInlineImageAsset(base)) return undefined
        const currentMeta = parseMetaJson(base.meta_json)
        if (currentMeta['vectorIndexed'] === true || currentMeta['vectorPending'] === true) return undefined
        const meta: Record<string, unknown> = { ...currentMeta, vectorIndexed: false, vectorPending: true }
        return await this.deps.writeVectorMetaJson(base, JSON.stringify(meta))
      })
    } catch (error) {
      if (!this.rt.isDisposed) {
        const message = error instanceof Error ? error.message : String(error)
        this.rt.warn(`failed to mark document ${doc.id} for vector sync: ${message}`)
      }
      return undefined
    }
  }

  private notifyCapacity(): void {
    for (const waiter of [...this.capacityWaiters]) waiter()
  }

  private tryReserveSlot(): boolean {
    if (this.rt.isDisposed) return false
    if (this.vectorSync.pendingCount + this.reservations >= BACKFILL_PENDING_LIMIT) return false
    this.reservations += 1
    return true
  }

  private releaseReservation(): void {
    if (this.reservations > 0) this.reservations -= 1
    this.notifyCapacity()
  }

  private waitForWakeup(): { promise: Promise<void>; cancel: () => void } {
    const { promise, resolve } = Promise.withResolvers<void>()
    let done = false
    const waiter = (): void => {
      if (done) return
      done = true
      this.capacityWaiters.delete(waiter)
      resolve()
    }
    this.capacityWaiters.add(waiter)
    return {
      promise,
      cancel: () => {
        done = true
        this.capacityWaiters.delete(waiter)
        resolve()
      }
    }
  }

  private async waitForCapacity(
    posted: Set<string>,
    isCurrent: () => boolean
  ): Promise<boolean> {
    for (;;) {
      if (!isCurrent()) return false
      const wakeup = this.waitForWakeup()
      try {
        if (this.tryReserveSlot()) return true
        const waits: Promise<unknown>[] = [wakeup.promise]
        const pendingAbort = new AbortController()
        try {
          const need = BACKFILL_PENDING_LIMIT - this.reservations
          if (need > 0) {
            waits.push(this.vectorSync.waitForPendingBelow(need, pendingAbort.signal))
          }
          if (posted.size > 0) {
            const chunk = [...posted].slice(0, BACKFILL_BATCH_SIZE)
            waits.push(this.waitForVectorBatch(chunk).then(() => {
              for (const id of chunk) posted.delete(id)
            }))
          }
          await Promise.race(waits)
        } finally {
          pendingAbort.abort()
        }
      } finally {
        wakeup.cancel()
      }
    }
  }

  scheduleAutoVectorBackfill(kbId: string): void {
    if (this.rt.isDisposed || !this.rt.settings.vectorAutoEnabled) return
    if (this.rt.vector === undefined || !this.rt.canEmbedTextForKb(kbId)) return
    if (this.tokens.has(kbId)) return
    const generation = this.generations.get(kbId) ?? 0
    this.tokens.set(kbId, generation)
    const isCurrent = (): boolean =>
      !this.rt.isDisposed &&
      this.rt.settings.vectorAutoEnabled &&
      (this.generations.get(kbId) ?? 0) === generation &&
      this.tokens.get(kbId) === generation
    const run = async (): Promise<void> => {
      const attempted = new Set<string>()
      const posted = new Set<string>()
      for (;;) {
        if (!isCurrent()) return
        const docs = await this.rt.store.listDocuments(kbId)
        if (!isCurrent()) return
        const batch = docs
          .filter((doc) => {
            if (isInlineImageAsset(doc) || doc.status !== 'completed' || doc.chunk_count <= 0) return false
            if (isVectorIndexed(doc) || attempted.has(doc.id)) return false
            return metaObject(doc.meta_json)['vectorPending'] !== true
          })
          .slice(0, BACKFILL_BATCH_SIZE)
        if (batch.length === 0) return
        const scheduled: string[] = []
        for (const doc of batch) {
          if (!isCurrent()) return
          if (!(await this.waitForCapacity(posted, isCurrent))) return
          let reserved = true
          try {
            const marked = await this.markVectorPending(doc)
            if (marked === undefined) {
              attempted.add(doc.id)
              continue
            }
            attempted.add(doc.id)
            for (;;) {
              if (!isCurrent()) return
              if (this.deps.scheduleVectorSync(kbId, doc.id, [], true)) {
                this.releaseReservation()
                reserved = false
                break
              }
              this.releaseReservation()
              reserved = false
              if (!(await this.waitForCapacity(posted, isCurrent))) return
              reserved = true
            }
          } finally {
            if (reserved) this.releaseReservation()
          }
          posted.add(doc.id)
          scheduled.push(doc.id)
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
        if (scheduled.length === 0) continue
        await this.waitForVectorBatch(scheduled)
        for (const id of scheduled) posted.delete(id)
      }
    }
    const holder: { task: Promise<void> | undefined } = { task: undefined }
    const task = run().then(
      () => undefined,
      (error: unknown) => {
        if (this.rt.isDisposed) return
        const message = error instanceof Error ? error.message : String(error)
        this.rt.warn(`auto vector backfill failed for ${kbId}: ${message}`)
      }
    ).finally(() => {
      if (this.tokens.get(kbId) === generation) this.tokens.delete(kbId)
      if (this.tasks.get(kbId) === holder.task) this.tasks.delete(kbId)
    })
    holder.task = task
    this.tasks.set(kbId, task)
  }

  async maybeScheduleAutoVectorBackfill(kbId: string): Promise<void> {
    const settings = this.rt.settings
    if (this.rt.isDisposed || !settings.vectorAutoEnabled) return
    if (this.rt.vector === undefined || !this.rt.canEmbedTextForKb(kbId)) return
    const totals = await this.rt.store.totals(kbId)
    if (totals.docCount <= 0 && totals.totalChars <= 0) return
    if (!settingsThresholdsMet(totals.docCount, totals.totalChars, settings)) return
    this.scheduleAutoVectorBackfill(kbId)
  }

  scheduleSettingsBackfill(): void {
    if (this.rt.isDisposed || !this.rt.settings.vectorAutoEnabled) return
    if (this.rt.vector === undefined) return
    const kbIds = this.rt.effectiveKbs().map((kb) => kb.id)
    const run = async (): Promise<void> => {
      for (const kbId of kbIds) {
        if (this.rt.isDisposed || !this.rt.settings.vectorAutoEnabled) return
        await this.maybeScheduleAutoVectorBackfill(kbId)
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
    }
    run().then(
      () => undefined,
      (error: unknown) => {
        if (this.rt.isDisposed) return
        const message = error instanceof Error ? error.message : String(error)
        this.rt.warn(`settings backfill sweep failed: ${message}`)
      }
    )
  }
}
