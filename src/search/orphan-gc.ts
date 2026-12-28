/**
 * Deferred orphan-vector suspect collector and background verification/GC.
 *
 * Layer: `search/` — depends ONLY on `../infra/*`, `../runtime/*`, and `../index/*`.
 */

import type { KbIndexCoordinator } from '../index/coordinator.ts'
import {
  ORPHAN_GC_DELAY_MS,
  ORPHAN_SUSPECT_MAX_KBS,
  ORPHAN_SUSPECT_MAX_PER_KB
} from '../infra/constants.ts'
import type { KbRuntime } from '../runtime/kb-runtime.ts'

export class KbOrphanVectorGc {
  private suspects = new Map<string, Set<string>>()
  private timer: NodeJS.Timeout | undefined
  private running = false

  private readonly rt: KbRuntime
  private readonly index: KbIndexCoordinator

  constructor(rt: KbRuntime, index: KbIndexCoordinator) {
    this.rt = rt
    this.index = index
  }

  note(kbId: string, chunkId: string): void {
    if (this.rt.isDisposed) return
    let set = this.suspects.get(kbId)
    if (set === undefined) {
      if (this.suspects.size >= ORPHAN_SUSPECT_MAX_KBS) return
      set = new Set()
      this.suspects.set(kbId, set)
    }
    if (!set.has(chunkId)) {
      if (set.size >= ORPHAN_SUSPECT_MAX_PER_KB) return
      set.add(chunkId)
    }
    this.schedule()
  }

  onKbDeleted(kbId: string): void {
    this.suspects.delete(kbId)
    if (this.suspects.size === 0 && this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }

  dispose(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    this.suspects.clear()
  }

  private schedule(): void {
    if (this.rt.isDisposed || this.timer !== undefined || this.running) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.start()
    }, ORPHAN_GC_DELAY_MS)
    this.timer.unref()
  }

  private start(): void {
    if (this.rt.isDisposed || this.running) return
    this.running = true
    this.flush()
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        this.rt.warn(`orphan vector cleanup failed: ${message}`)
      })
      .finally(() => {
        this.running = false
        if (!this.rt.isDisposed && this.suspects.size > 0) this.schedule()
      })
  }

  private async flush(): Promise<void> {
    if (this.rt.isDisposed) return
    const pending = this.suspects
    this.suspects = new Map()
    for (const [kbId, chunkIds] of pending) {
      if (this.rt.isDisposed) return
      const confirmed: string[] = []
      for (const chunkId of chunkIds) {
        if (this.rt.isDisposed) return
        try {
          const chunk = await this.rt.store.getChunk(chunkId)
          if (chunk === undefined) confirmed.push(chunkId)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          this.rt.warn(`orphan vector check failed for ${kbId}: ${message}`)
        }
      }
      if (confirmed.length > 0 && !this.rt.isDisposed) {
        await this.index.removeVectorsSafely(kbId, confirmed)
      }
    }
  }
}
