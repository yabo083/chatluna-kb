/** Original PDF reader, view switch, and vision re-parse tracking for document details. */
import * as React from 'react'
import { Button } from '@chatluna/ui-kit'
import { toast, useTranslate } from '@chatluna/ui-client/client'
import {
  IconAlertTriangle,
  IconBook,
  IconCircleCheck,
  IconFileTypePdf,
  IconInfoCircle,
  IconList,
  IconLoader2,
  IconX
} from '@tabler/icons-react'
import {
  cancelKbJob,
  fetchDocumentFileBlobUrl,
  fetchKbJob,
  isPermissionError,
  visionReparseDocument
} from './api.ts'
import { friendlyErrorMessage, friendlyTextOr } from './friendly-error.ts'
import type { KbJobView } from './types.ts'

type Translate = (key: string, params?: Record<string, unknown>) => string

export type PdfViewMode = 'original' | 'parsed' | 'chunks'

export interface PdfNotice {
  tone: 'success' | 'info' | 'error'
  message: string
}

export function pdfStatusOf(reason: unknown): number | undefined {
  if (typeof reason !== 'object' || reason === null) return undefined
  const status = Reflect.get(reason, 'status')
  return typeof status === 'number' && Number.isFinite(status) ? status : undefined
}

/** Friendly message for original-file actions; 404 hides ACL detail as "not found". */
export function pdfErrorText(reason: unknown, t: Translate): string {
  if (pdfStatusOf(reason) === 404) return t('pdf.notFound')
  return friendlyErrorMessage(reason, t)
}

function visionErrorText(reason: unknown, t: Translate): string {
  if (isPermissionError(reason)) return t('pdf.visionPermissionDenied')
  if (pdfStatusOf(reason) === 404) return t('pdf.notFound')
  return friendlyErrorMessage(reason, t)
}

export interface DocumentFileBlobState {
  url: string | undefined
  loading: boolean
  error: unknown
}

/**
 * Fetches the authenticated original file into an object URL only while `enabled` is true.
 * Aborts the in-flight request and revokes the URL when the view switches, the document changes, or on unmount.
 */
export function useDocumentFileBlob(kbId: string, docId: string, enabled: boolean): DocumentFileBlobState {
  const [state, setState] = React.useState<DocumentFileBlobState>({
    url: undefined,
    loading: false,
    error: undefined
  })

  React.useEffect(() => {
    if (!enabled) {
      setState({ url: undefined, loading: false, error: undefined })
      return
    }
    const controller = new AbortController()
    let active = true
    let objectUrl: string | undefined
    setState({ url: undefined, loading: true, error: undefined })
    fetchDocumentFileBlobUrl(kbId, docId, controller.signal).then(
      (url) => {
        if (!active) {
          URL.revokeObjectURL(url)
          return
        }
        objectUrl = url
        setState({ url, loading: false, error: undefined })
      },
      (reason: unknown) => {
        if (!active || controller.signal.aborted) return
        setState({ url: undefined, loading: false, error: reason })
      }
    )
    return () => {
      active = false
      controller.abort()
      if (objectUrl !== undefined) URL.revokeObjectURL(objectUrl)
    }
  }, [kbId, docId, enabled])

  return state
}

export function PdfOriginalViewer({ url, title }: { url: string | undefined; title: string }) {
  const t = useTranslate('kb')
  if (url === undefined) {
    return (
      <div className="kb-pdf-loading" role="status" aria-live="polite" aria-busy="true">
        <IconLoader2 size={18} className="kb-spin" aria-hidden="true" />
        <span>{t('pdf.loading')}</span>
      </div>
    )
  }
  return <iframe className="kb-pdf-frame" src={url} title={title} />
}

export function PdfViewToggle({
  view,
  devMode,
  disabled,
  onChange
}: {
  view: PdfViewMode
  devMode: boolean
  disabled: boolean
  onChange(view: PdfViewMode): void
}) {
  const t = useTranslate('kb')
  return (
    <div className="kb-view-toggle kb-pdf-view-toggle" role="group" aria-label={t('pdf.viewToggle')}>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="kb-view-toggle-btn"
        aria-pressed={view === 'original'}
        aria-label={t('pdf.originalView')}
        title={t('pdf.originalView')}
        disabled={disabled}
        onClick={() => onChange('original')}
      >
        <IconFileTypePdf size={15} aria-hidden="true" />
        <span className="kb-view-toggle-label">{t('pdf.originalView')}</span>
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="kb-view-toggle-btn"
        aria-pressed={view === 'parsed'}
        aria-label={t('pdf.parsedView')}
        title={t('pdf.parsedView')}
        disabled={disabled}
        onClick={() => onChange('parsed')}
      >
        <IconBook size={15} aria-hidden="true" />
        <span className="kb-view-toggle-label">{t('pdf.parsedView')}</span>
      </Button>
      {devMode && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="kb-view-toggle-btn"
          aria-pressed={view === 'chunks'}
          aria-label={t('pdf.chunksView')}
          title={t('pdf.chunksView')}
          disabled={disabled}
          onClick={() => onChange('chunks')}
        >
          <IconList size={15} aria-hidden="true" />
          <span className="kb-view-toggle-label">{t('pdf.chunksView')}</span>
        </Button>
      )}
    </div>
  )
}

function percentOfJob(job: KbJobView): number | null {
  if (job.status === 'queued') return 0
  const provided = job.progress.percent
  if (typeof provided === 'number' && Number.isFinite(provided)) {
    return Math.min(100, Math.max(0, Math.round(provided)))
  }
  if (job.progress.total !== null && job.progress.total > 0) {
    return Math.min(100, Math.max(0, Math.round((job.progress.current / job.progress.total) * 100)))
  }
  return job.status === 'running' ? null : 0
}

export function PdfStatusNotice({
  tone,
  message,
  onDismiss
}: {
  tone: PdfNotice['tone']
  message: string
  onDismiss(): void
}) {
  const t = useTranslate('kb')
  return (
    <div
      className="kb-pdf-status"
      data-tone={tone}
      role={tone === 'error' ? 'alert' : 'status'}
      aria-live={tone === 'error' ? 'assertive' : 'polite'}
    >
      <div className="kb-pdf-status-line">
        {tone === 'success' ? (
          <IconCircleCheck size={14} aria-hidden="true" />
        ) : tone === 'error' ? (
          <IconAlertTriangle size={14} aria-hidden="true" />
        ) : (
          <IconInfoCircle size={14} aria-hidden="true" />
        )}
        <span className="kb-pdf-status-text">{message}</span>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={t('pdf.dismiss')}
          title={t('pdf.dismiss')}
          onClick={onDismiss}
        >
          <IconX size={14} aria-hidden="true" />
        </Button>
      </div>
    </div>
  )
}

export interface VisionReparseController {
  starting: boolean
  active: boolean
  job: KbJobView | undefined
  cancelling: boolean
  notice: PdfNotice | undefined
  start(): void
  cancel(): void
  dismissNotice(): void
}

export function useVisionReparse(docId: string, onCompleted: () => void): VisionReparseController {
  const t = useTranslate('kb')
  const tRef = React.useRef(t)
  tRef.current = t
  const onCompletedRef = React.useRef(onCompleted)
  onCompletedRef.current = onCompleted
  const [starting, setStarting] = React.useState(false)
  const [jobId, setJobId] = React.useState<string | undefined>(undefined)
  const [job, setJob] = React.useState<KbJobView | undefined>(undefined)
  const [notice, setNotice] = React.useState<PdfNotice | undefined>(undefined)
  const [cancelling, setCancelling] = React.useState(false)
  const aliveRef = React.useRef(true)
  const docIdRef = React.useRef(docId)
  docIdRef.current = docId

  React.useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  React.useEffect(() => {
    setStarting(false)
    setJobId(undefined)
    setJob(undefined)
    setNotice(undefined)
    setCancelling(false)
  }, [docId])

  const start = React.useCallback(() => {
    if (starting || jobId !== undefined) return
    const requestedDocId = docId
    setStarting(true)
    setNotice(undefined)
    setJob(undefined)
    visionReparseDocument(requestedDocId).then(
      (result) => {
        if (!aliveRef.current || docIdRef.current !== requestedDocId) return
        setStarting(false)
        setJobId(result.jobId)
      },
      (reason: unknown) => {
        if (!aliveRef.current || docIdRef.current !== requestedDocId) return
        setStarting(false)
        const message = visionErrorText(reason, tRef.current)
        setNotice({ tone: 'error', message })
        toast.error(message)
      }
    )
  }, [docId, starting, jobId])

  React.useEffect(() => {
    if (jobId === undefined) return
    let stopped = false
    let timer: number | undefined
    let controller: AbortController | undefined
    let failures = 0

    const clearTimer = () => {
      if (timer === undefined) return
      window.clearTimeout(timer)
      timer = undefined
    }
    const settle = (tone: PdfNotice['tone'], message: string) => {
      if (stopped) return
      stopped = true
      clearTimer()
      controller?.abort()
      setJobId(undefined)
      setJob(undefined)
      setCancelling(false)
      setNotice({ tone, message })
    }
    const schedule = (delay: number) => {
      if (stopped) return
      clearTimer()
      timer = window.setTimeout(tick, delay)
    }
    const tick = () => {
      timer = undefined
      if (stopped) return
      const activeController = new AbortController()
      controller = activeController
      fetchKbJob(jobId, { signal: activeController.signal }).then(
        (next) => {
          if (stopped || activeController.signal.aborted) return
          failures = 0
          const translate = tRef.current
          if (next.status === 'completed') {
            settle('success', translate('pdf.visionCompleted'))
            toast.success(translate('pdf.visionCompleted'))
            onCompletedRef.current()
            return
          }
          if (next.status === 'failed') {
            const message = friendlyTextOr(next.error, translate, translate('pdf.visionFailed'))
            settle('error', message)
            toast.error(message)
            return
          }
          if (next.status === 'cancelled') {
            const message = translate('pdf.visionCancelled')
            settle('info', message)
            toast.info(message)
            return
          }
          setJob(next)
          schedule(1000)
        },
        (reason: unknown) => {
          if (stopped || activeController.signal.aborted) return
          const translate = tRef.current
          if (isPermissionError(reason) || pdfStatusOf(reason) === 404) {
            const message = visionErrorText(reason, translate)
            settle('error', message)
            toast.error(message)
            return
          }
          failures += 1
          if (failures >= 3) {
            const message = friendlyErrorMessage(reason, translate)
            settle('error', message)
            toast.error(message)
            return
          }
          schedule(1000)
        }
      )
    }

    schedule(250)
    return () => {
      stopped = true
      clearTimer()
      controller?.abort()
    }
  }, [jobId])

  const cancel = React.useCallback(() => {
    if (jobId === undefined || cancelling) return
    const activeJobId = jobId
    setCancelling(true)
    cancelKbJob(activeJobId).then(
      (result) => {
        if (!aliveRef.current) return
        setCancelling(false)
        setJob(result.job)
      },
      (reason: unknown) => {
        if (!aliveRef.current) return
        setCancelling(false)
        toast.error(visionErrorText(reason, tRef.current))
      }
    )
  }, [jobId, cancelling])

  const dismissNotice = React.useCallback(() => {
    setNotice(undefined)
  }, [])

  return {
    starting,
    active: starting || jobId !== undefined,
    job,
    cancelling,
    notice,
    start,
    cancel,
    dismissNotice
  }
}

export function PdfVisionStatusBar({ controller }: { controller: VisionReparseController }) {
  const t = useTranslate('kb')
  if (!controller.active) {
    if (controller.notice === undefined) return null
    return (
      <PdfStatusNotice
        tone={controller.notice.tone}
        message={controller.notice.message}
        onDismiss={controller.dismissNotice}
      />
    )
  }
  const job = controller.job
  const percent = job === undefined ? null : percentOfJob(job)
  const statusLabel = controller.starting
    ? t('pdf.visionStarting')
    : job?.status === 'queued'
      ? t('pdf.visionQueued')
      : t('pdf.visionRunning')
  const detailParts: string[] = []
  if (percent !== null) detailParts.push(t('pdf.visionPercent', { percent }))
  if (job !== undefined && job.progress.total !== null) {
    detailParts.push(
      t('pdf.visionProgressCount', { current: job.progress.current, total: job.progress.total })
    )
  }
  const progressMessage = job?.progress.message?.trim() ?? ''
  if (progressMessage !== '') detailParts.push(progressMessage)
  const canCancel =
    job !== undefined &&
    job.canCancel &&
    (job.status === 'queued' || job.status === 'running')

  return (
    <div className="kb-pdf-status" data-tone="info" role="status" aria-live="polite">
      <div className="kb-pdf-status-line">
        <IconLoader2 size={14} className="kb-spin" aria-hidden="true" />
        <span className="kb-pdf-status-text">
          {statusLabel}
          {detailParts.length > 0 ? ` · ${detailParts.join(' · ')}` : ''}
        </span>
        {canCancel && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={controller.cancelling}
            onClick={controller.cancel}
          >
            {controller.cancelling ? t('jobs.cancelling') : t('actions.cancel')}
          </Button>
        )}
      </div>
      <div
        className="kb-pdf-progress"
        role="progressbar"
        aria-label={t('pdf.visionReparse')}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent === null ? undefined : percent}
      >
        {percent === null ? (
          <span className="kb-pdf-progress-bar kb-pdf-progress-bar--indeterminate" />
        ) : (
          <span className="kb-pdf-progress-bar" style={{ width: `${percent}%` }} />
        )}
      </div>
    </div>
  )
}
