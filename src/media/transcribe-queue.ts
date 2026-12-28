/**
 * Bounded background transcribe queue for image/audio/pdf enrichment.
 * Backed by the shared generic `KeyedCoalescingQueue`.
 */
import { KeyedCoalescingQueue } from '../runtime/queue.ts'
import type { KeyedQueueExecution, KeyedQueueOutcome } from '../runtime/queue.ts'

export type TranscribeKind = 'image' | 'audio' | 'pdf'

export type TranscribeSettleOutcome = KeyedQueueOutcome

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

export interface TranscribeExecution extends KeyedQueueExecution {}

export interface TranscribeQueueOptions {
  concurrency?: number
  pendingLimit?: number
  timeoutMs?: (job: TranscribeQueueJob) => number
  execute: (job: TranscribeQueueJob, execution: TranscribeExecution) => Promise<void>
  warn: (message: string) => void
  onSettled?: (job: TranscribeSettledJob, outcome: TranscribeSettleOutcome) => void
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
  private readonly queue: KeyedCoalescingQueue<TranscribeQueueJob>

  constructor(options: TranscribeQueueOptions) {
    const pendingLimit = options.pendingLimit ?? DEFAULT_PENDING_LIMIT
    const warn = options.warn
    const onSettled = options.onSettled
    this.queue = new KeyedCoalescingQueue<TranscribeQueueJob>({
      keyOf: (job) => docKey(job.kbId, job.docId),
      groupOf: (job) => job.kbId,
      concurrency: options.concurrency ?? DEFAULT_CONCURRENCY,
      pendingLimit,
      timeoutMs: options.timeoutMs ?? defaultTimeoutMs,
      execute: (job, execution) => options.execute(job, execution),
      onTimeout: (job, timeout, isCurrent) => {
        if (isCurrent) {
          warn(`transcribe ${job.kind} timed out after ${timeout}ms (${job.kbId}/${job.docId})`)
        }
      },
      onError: (job, error, _cancelled, isCurrent) => {
        if (!isCurrent) return
        const message = error instanceof Error ? error.message : String(error)
        warn(`transcribe ${job.kind} failed for ${job.kbId}/${job.docId}: ${message}`)
      },
      onOverflow: (job) => {
        warn(`transcribe queue full (${pendingLimit}); dropped ${job.kind} for ${job.kbId}/${job.docId}`)
      },
      onSettled: (job, generation, outcome) => {
        if (onSettled !== undefined) {
          try {
            onSettled({ kbId: job.kbId, docId: job.docId, kind: job.kind, generation }, outcome)
          } catch (error) {
            warn(`transcribe onSettled callback failed: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        if (job.onSettled !== undefined) {
          try {
            job.onSettled(outcome)
          } catch (error) {
            warn(`transcribe job onSettled callback failed: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
      },
      warn
    })
  }

  /**
   * Queue a transcribe job. A duplicate for a pending/running document is
   * coalesced (returns false) unless `force: true` supersedes it.
   */
  schedule(job: TranscribeQueueJob): boolean {
    const normalized: TranscribeQueueJob = { ...job, force: job.force === true }
    return this.queue.schedule(normalized, { force: normalized.force === true })
  }

  /** Supersede pending/in-flight work for one document and abort its signal. */
  cancelDoc(kbId: string, docId: string): void {
    this.queue.cancelKey(docKey(kbId, docId))
  }

  /** Supersede pending/in-flight work for every document of a KB. */
  cancelKb(kbId: string): void {
    this.queue.cancelGroup(kbId)
  }

  /** True while `generation` is still the latest accepted job for the document. */
  isCurrent(kbId: string, docId: string, generation: number): boolean {
    return this.queue.isCurrent(docKey(kbId, docId), generation)
  }

  get pendingCount(): number {
    return this.queue.pendingCount
  }

  get activeCount(): number {
    return this.queue.activeCount
  }

  dispose(): void {
    this.queue.dispose()
  }
}
