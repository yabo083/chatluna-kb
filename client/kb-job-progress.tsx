import * as React from 'react'
import { Badge, Button, Card, Progress } from '@chatluna/ui-kit'
import { useTranslate } from '@chatluna/ui-client/client'
import { IconLoader2 } from '@tabler/icons-react'
import { friendlyTextOr } from './friendly-error.ts'
import { isActiveJobEntry, isTerminalJobStatus, type KbJobEntry } from './kb-job.ts'
import type { KbJobView } from './types.ts'

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value)))
}

type StatusBadgeVariant = 'default' | 'destructive' | 'secondary' | 'outline'

function statusBadgeVariant(status: string): StatusBadgeVariant {
  switch (status) {
    case 'completed':
      return 'secondary'
    case 'failed':
      return 'destructive'
    case 'cancelled':
    case 'queued':
      return 'secondary'
    default:
      return 'outline'
  }
}

function percentOfJob(job: KbJobView): number | null {
  if (job.status === 'queued') return 0
  const provided = job.progress.percent
  if (typeof provided === 'number' && Number.isFinite(provided)) return clampPercent(provided)
  if (job.progress.total !== null && job.progress.total > 0) {
    return clampPercent((job.progress.current / job.progress.total) * 100)
  }
  if (job.status === 'running') return null
  return job.status === 'completed' ? 100 : 0
}

export function KbJobProgressPanel({
  entry,
  onCancel,
  onDismiss
}: {
  entry: KbJobEntry
  onCancel(): void
  onDismiss(): void
}) {
  const t = useTranslate('kb')
  const job = entry.job
  const active = isActiveJobEntry(entry)
  const terminal = job !== undefined && isTerminalJobStatus(job.status)
  const percent = job === undefined ? null : percentOfJob(job)
  const label = t(`jobs.kind.${entry.kind}`)
  const status = job?.status
  const failed = job?.status === 'failed' || (entry.startError !== undefined && !active)
  const panelStatus = entry.starting
    ? 'starting'
    : (status ?? (entry.startError !== undefined ? 'failed' : 'queued'))
  const canCancel =
    job !== undefined &&
    active &&
    job.canCancel &&
    (job.status === 'queued' || job.status === 'running')

  const errorMessage = failed
    ? friendlyTextOr(job?.error, t, entry.startError ?? t('jobs.failed'))
    : undefined

  let statusLine: string
  if (entry.starting) {
    statusLine = t('jobs.starting')
  } else if (entry.startError !== undefined && job === undefined) {
    statusLine = t('jobs.status.failed')
  } else if (status !== undefined) {
    statusLine = t(`jobs.status.${status}`)
  } else {
    statusLine = t('jobs.status.queued')
  }

  const detailParts: string[] = []
  if (job !== undefined && (job.status === 'running' || job.status === 'queued')) {
    if (job.progress.total !== null) {
      detailParts.push(
        t('jobs.progressCount', { current: job.progress.current, total: job.progress.total })
      )
    }
    if (percent !== null) detailParts.push(t('jobs.progressPercent', { percent }))
  }
  const progressMessage = job?.progress.message?.trim() ?? ''

  const successMessage =
    job?.status === 'completed' ? t(`jobs.completed.${job.kind}`) : undefined
  const cancelledNotice = job?.status === 'cancelled' ? t('jobs.cancelled') : undefined

  return (
    <Card
      size="sm"
      className="kb-job-panel"
      data-kind={entry.kind}
      data-status={panelStatus}
      role={failed ? 'alert' : 'status'}
      aria-live={failed ? 'assertive' : 'polite'}
    >
      <div className="kb-job-head">
        <span className="kb-job-label">
          {active && <IconLoader2 size={14} className="kb-spin" aria-hidden="true" />}
          <span>{label}</span>
        </span>
        <Badge variant={statusBadgeVariant(panelStatus)} className="kb-job-status">
          {statusLine}
        </Badge>
        {detailParts.length > 0 && (
          <span className="kb-job-detail kb-num">{detailParts.join(' · ')}</span>
        )}
        <span className="kb-job-actions">
          {canCancel && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={entry.cancelling}
              onClick={onCancel}
            >
              {entry.cancelling ? t('jobs.cancelling') : t('jobs.cancel')}
            </Button>
          )}
          {(terminal || (entry.startError !== undefined && !active)) && (
            <Button type="button" variant="ghost" size="sm" onClick={onDismiss}>
              {t('jobs.dismiss')}
            </Button>
          )}
        </span>
      </div>
      {job !== undefined && (
        <Progress
          className="kb-job-progress"
          value={percent}
          max={100}
          aria-label={label}
        />
      )}
      {progressMessage !== '' && job !== undefined && job.status === 'running' && (
        <p className="kb-job-message">{progressMessage}</p>
      )}
      {entry.pollError !== undefined && active && (
        <p className="kb-job-note" role="status">
          {entry.pollError !== '' ? entry.pollError : t('jobs.pollError')}
        </p>
      )}
      {entry.cancelError !== undefined && (
        <p className="kb-job-error" role="alert">
          {entry.cancelError !== '' ? entry.cancelError : t('jobs.cancelFailed')}
        </p>
      )}
      {errorMessage !== undefined && (
        <p className="kb-job-error">{errorMessage}</p>
      )}
      {successMessage !== undefined && (
        <p className="kb-job-success">{successMessage}</p>
      )}
      {cancelledNotice !== undefined && (
        <p className="kb-job-note">{cancelledNotice}</p>
      )}
    </Card>
  )
}
