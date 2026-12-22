/** Background job tracking with non-overlapping polling and per-key state. */
import * as React from 'react'
import { cancelKbJob, fetchKbJob } from './api.ts'
import type { KbJobKind, KbJobStartedView, KbJobStatus, KbJobView } from './types.ts'

export const KB_JOB_POLL_MS = 700

export interface KbJobEntry {
  key: string
  kind: KbJobKind
  jobId: string | undefined
  job: KbJobView | undefined
  starting: boolean
  cancelling: boolean
  startError: string | undefined
  pollError: string | undefined
  cancelError: string | undefined
  settled: boolean
}

export type KbJobEntryMap = Readonly<Record<string, KbJobEntry>>

export function isTerminalJobStatus(status: KbJobStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

export function isActiveJobEntry(entry: KbJobEntry | undefined): boolean {
  if (entry === undefined) return false
  if (entry.starting || entry.cancelling) return true
  if (entry.jobId === undefined) return false
  if (entry.job === undefined) return true
  return !isTerminalJobStatus(entry.job.status)
}

export interface KbJobTrackerOptions {
  formatError(reason: unknown): string
  onSettled?(key: string, job: KbJobView): void
}

export interface KbJobTracker {
  entries: KbJobEntryMap
  start(key: string, kind: KbJobKind, starter: () => Promise<KbJobStartedView>): Promise<void>
  cancel(key: string): Promise<void>
  adopt(key: string, job: KbJobView): void
  dismiss(key: string): void
}

function hasPollableEntry(entries: KbJobEntryMap): boolean {
  return Object.values(entries).some(
    (entry) =>
      entry.jobId !== undefined &&
      !(entry.job !== undefined && isTerminalJobStatus(entry.job.status))
  )
}

export function useKbJobTracker(options: KbJobTrackerOptions): KbJobTracker {
  const [entries, setEntries] = React.useState<KbJobEntryMap>({})
  const entriesRef = React.useRef<KbJobEntryMap>({})
  const formatErrorRef = React.useRef(options.formatError)
  const onSettledRef = React.useRef(options.onSettled)
  const aliveRef = React.useRef(true)
  const kickRef = React.useRef<(immediate?: boolean) => void>(() => undefined)

  const commit = React.useCallback((updater: (previous: KbJobEntryMap) => KbJobEntryMap) => {
    const next = updater(entriesRef.current)
    entriesRef.current = next
    setEntries(next)
  }, [])

  React.useEffect(() => {
    formatErrorRef.current = options.formatError
    onSettledRef.current = options.onSettled
  })

  React.useEffect(() => {
    aliveRef.current = true
    let stopped = false
    let timer: number | undefined
    let running = false
    let controller: AbortController | undefined

    function schedule(delay: number) {
      if (stopped || timer !== undefined) return
      timer = window.setTimeout(() => {
        timer = undefined
        tick()
      }, delay)
    }

    async function tick() {
      if (stopped || running) return
      const targets = Object.values(entriesRef.current).filter(
        (entry) =>
          entry.jobId !== undefined &&
          !(entry.job !== undefined && isTerminalJobStatus(entry.job.status))
      )
      if (targets.length === 0) return
      running = true
      const batchController = new AbortController()
      controller = batchController
      try {
        await Promise.all(
          targets.map(async (target) => {
            const jobId = target.jobId
            if (jobId === undefined) return
            try {
              const job = await fetchKbJob(jobId, { signal: batchController.signal })
              if (stopped || batchController.signal.aborted) return
              const current = entriesRef.current[target.key]
              if (current === undefined || current.jobId !== jobId) return
              if (current.job !== undefined && isTerminalJobStatus(current.job.status)) return
              const terminal = isTerminalJobStatus(job.status)
              const shouldNotify = terminal && !current.settled
              commit((previous) => {
                const entry = previous[target.key]
                if (entry === undefined || entry.jobId !== jobId) return previous
                if (entry.job !== undefined && isTerminalJobStatus(entry.job.status)) return previous
                return {
                  ...previous,
                  [target.key]: {
                    ...entry,
                    job,
                    pollError: undefined,
                    cancelError: terminal ? undefined : entry.cancelError,
                    settled: entry.settled || terminal
                  }
                }
              })
              if (shouldNotify) {
                onSettledRef.current?.(target.key, job)
              }
            } catch (reason) {
              if (stopped || batchController.signal.aborted) return
              const current = entriesRef.current[target.key]
              if (current === undefined || current.jobId !== jobId) return
              const statusValue =
                typeof reason === 'object' && reason !== null ? Reflect.get(reason, 'status') : undefined
              const codeValue =
                typeof reason === 'object' && reason !== null ? Reflect.get(reason, 'code') : undefined
              if (statusValue === 404 || codeValue === 'NOT_FOUND' || codeValue === 'JOB_NOT_FOUND') {
                commit((previous) => {
                  const entry = previous[target.key]
                  if (entry === undefined || entry.jobId !== jobId) return previous
                  return {
                    ...previous,
                    [target.key]: {
                      ...entry,
                      jobId: undefined,
                      job: undefined,
                      startError: formatErrorRef.current(reason),
                      pollError: undefined,
                      cancelError: undefined
                    }
                  }
                })
                return
              }
              commit((previous) => {
                const entry = previous[target.key]
                if (entry === undefined || entry.jobId !== jobId) return previous
                return { ...previous, [target.key]: { ...entry, pollError: formatErrorRef.current(reason) } }
              })
            }
          })
        )
      } finally {
        running = false
        controller = undefined
        if (!stopped && hasPollableEntry(entriesRef.current)) schedule(KB_JOB_POLL_MS)
      }
    }

    kickRef.current = (immediate = true) => {
      if (stopped) return
      if (timer !== undefined) {
        if (!immediate) return
        window.clearTimeout(timer)
        timer = undefined
      }
      schedule(immediate ? 0 : KB_JOB_POLL_MS)
    }

    return () => {
      stopped = true
      aliveRef.current = false
      if (timer !== undefined) {
        window.clearTimeout(timer)
        timer = undefined
      }
      controller?.abort()
    }
  }, [commit])

  const start = React.useCallback(
    async (key: string, kind: KbJobKind, starter: () => Promise<KbJobStartedView>): Promise<void> => {
      const existing = entriesRef.current[key]
      if (isActiveJobEntry(existing)) return
      const startingEntry: KbJobEntry = {
        key,
        kind,
        jobId: undefined,
        job: undefined,
        starting: true,
        cancelling: false,
        startError: undefined,
        pollError: undefined,
        cancelError: undefined,
        settled: false
      }
      commit((previous) => ({ ...previous, [key]: startingEntry }))
      try {
        const { jobId } = await starter()
        if (!aliveRef.current) return
        const current = entriesRef.current[key]
        if (current === undefined || !current.starting || current.kind !== kind) return
        commit((previous) => {
          const entry = previous[key]
          if (entry === undefined || !entry.starting || entry.kind !== kind) return previous
          return {
            ...previous,
            [key]: { ...entry, jobId, starting: false, startError: undefined }
          }
        })
        kickRef.current(true)
      } catch (reason) {
        if (!aliveRef.current) return
        const current = entriesRef.current[key]
        if (current === undefined || !current.starting || current.kind !== kind) return
        const message = formatErrorRef.current(reason)
        commit((previous) => {
          const entry = previous[key]
          if (entry === undefined || !entry.starting || entry.kind !== kind) return previous
          return { ...previous, [key]: { ...entry, starting: false, startError: message } }
        })
      }
    },
    [commit]
  )

  const cancel = React.useCallback(
    async (key: string): Promise<void> => {
      const entry = entriesRef.current[key]
      if (entry === undefined || entry.cancelling) return
      const jobId = entry.jobId
      if (jobId === undefined) return
      if (entry.job !== undefined && isTerminalJobStatus(entry.job.status)) return
      commit((previous) => {
        const current = previous[key]
        if (current === undefined) return previous
        return { ...previous, [key]: { ...current, cancelling: true, cancelError: undefined } }
      })
      try {
        const result = await cancelKbJob(jobId)
        if (!aliveRef.current) return
        const current = entriesRef.current[key]
        if (current === undefined || current.jobId !== jobId) return
        const terminal = isTerminalJobStatus(result.job.status)
        const shouldNotify = terminal && !current.settled
        const cancelFailed = !result.ok && !terminal
        commit((previous) => {
          const item = previous[key]
          if (item === undefined || item.jobId !== jobId) return previous
          return {
            ...previous,
            [key]: {
              ...item,
              cancelling: false,
              job: result.job,
              cancelError: cancelFailed ? '' : undefined,
              pollError: terminal ? undefined : item.pollError,
              settled: item.settled || terminal
            }
          }
        })
        if (shouldNotify) {
          onSettledRef.current?.(key, result.job)
        }
      } catch (reason) {
        if (!aliveRef.current) return
        const current = entriesRef.current[key]
        if (current === undefined || current.jobId !== jobId) return
        const message = formatErrorRef.current(reason)
        commit((previous) => {
          const item = previous[key]
          if (item === undefined || item.jobId !== jobId) return previous
          return { ...previous, [key]: { ...item, cancelling: false, cancelError: message } }
        })
      }
    },
    [commit]
  )

  const adopt = React.useCallback(
    (key: string, job: KbJobView): void => {
      const existing = entriesRef.current[key]
      if (isActiveJobEntry(existing)) return
      commit((previous) => ({
        ...previous,
        [key]: {
          key,
          kind: job.kind,
          jobId: job.id,
          job,
          starting: false,
          cancelling: false,
          startError: undefined,
          pollError: undefined,
          cancelError: undefined,
          settled: isTerminalJobStatus(job.status)
        }
      }))
      if (!isTerminalJobStatus(job.status)) kickRef.current(true)
    },
    [commit]
  )

  const dismiss = React.useCallback(
    (key: string): void => {
      const entry = entriesRef.current[key]
      if (entry === undefined || isActiveJobEntry(entry)) return
      commit((previous) => {
        if (!(key in previous)) return previous
        const next: Record<string, KbJobEntry> = { ...previous }
        delete next[key]
        return next
      })
    },
    [commit]
  )

  return { entries, start, cancel, adopt, dismiss }
}
