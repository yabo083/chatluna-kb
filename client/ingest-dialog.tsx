import * as React from 'react'
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldLabel,
  Input,
  Progress,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea
} from '@chatluna/ui-kit'
import { toast, useTranslate } from '@chatluna/ui-client/client'
import { IconUpload } from '@tabler/icons-react'
import { ingestFileKb, ingestTextKb, ingestUrlKb, ingestZipKb } from './api.ts'
import { formatBytes } from './format.ts'
import { friendlyErrorMessage, friendlyErrorText, friendlyTextOr } from './friendly-error.ts'
import type { KbIngestResultView, KbZipBatchResult } from './types.ts'

const MAX_BATCH_FILES = 20
const MAX_FILE_MB = 50
const MAX_FILE_BYTES = MAX_FILE_MB * 1024 * 1024
const MAX_ZIP_REASON_ROWS = 30
const MAX_BATCH_CONCURRENCY = 3

type IngestMode = 'file' | 'text' | 'url'
type FileStatus = 'queued' | 'uploading' | 'done' | 'failed'

interface FileQueueItem {
  id: number
  file: File
  title: string
  status: FileStatus
  error: string | undefined
  zipBatch: KbZipBatchResult | undefined
}

function titleFromFileName(name: string): string {
  const trimmed = name.trim()
  const base = trimmed.replace(/\.[^./\\]+$/u, '').trim()
  return base === '' ? trimmed : base
}

function isZipFile(file: File): boolean {
  return file.name.toLowerCase().endsWith('.zip')
}

function ZipBatchSummary({ batch }: { batch: KbZipBatchResult }) {
  const t = useTranslate('kb')
  const problems = batch.entries.filter(
    (entry) => entry.status === 'skipped' || entry.status === 'failed'
  )
  const shown = problems.slice(0, MAX_ZIP_REASON_ROWS)
  const hidden = problems.length - shown.length
  return (
    <Card size="sm" className="kb-zip-result">
      <p className="kb-zip-summary" role="status">
        {t('ingest.zipSummary', {
          imported: batch.imported,
          updated: batch.updated ?? 0,
          duplicate: batch.duplicate,
          skipped: batch.skipped,
          failed: batch.failed
        })}
      </p>
      {shown.length > 0 && (
        <Alert className="kb-zip-reasons-box" role="note">
          <AlertTitle className="kb-zip-reasons-title">{t('ingest.zipReasons')}</AlertTitle>
          <AlertDescription>
            <ul className="kb-zip-reasons">
              {shown.map((entry, index) => {
                const reason = entry.reason?.trim() ?? ''
                return (
                  <li key={`${entry.path}-${index}`} className="kb-zip-reason" data-status={entry.status}>
                    <span className="kb-zip-reason-path" title={entry.path}>
                      {entry.path}
                    </span>
                    <span className="kb-zip-reason-text">
                      {reason === ''
                        ? t('ingest.zipReasonUnknown')
                        : (friendlyErrorText(reason, t) ?? reason)}
                    </span>
                  </li>
                )
              })}
            </ul>
            {hidden > 0 && (
              <Badge variant="outline" className="kb-zip-more">
                {t('ingest.zipMore', { count: hidden })}
              </Badge>
            )}
          </AlertDescription>
        </Alert>
      )}
    </Card>
  )
}

export function IngestDialog({
  kbId,
  onClose,
  onIngested
}: {
  kbId: string
  onClose(): void
  onIngested(result?: KbIngestResultView): void
}) {
  const t = useTranslate('kb')
  const [mode, setMode] = React.useState<IngestMode>('file')
  const [title, setTitle] = React.useState('')
  const [content, setContent] = React.useState('')
  const [url, setUrl] = React.useState('')
  const [docDate, setDocDate] = React.useState('')
  const [effectiveFrom, setEffectiveFrom] = React.useState('')
  const [effectiveUntil, setEffectiveUntil] = React.useState('')
  const [submitting, setSubmitting] = React.useState(false)
  const [error, setError] = React.useState<string>()
  const [items, setItems] = React.useState<FileQueueItem[]>([])
  const [notice, setNotice] = React.useState<string>()
  const [dragActive, setDragActive] = React.useState(false)
  const [processing, setProcessing] = React.useState(false)
  const processingRef = React.useRef(false)
  const fileInputRef = React.useRef<HTMLInputElement>(null)
  const idRef = React.useRef(0)

  const updateItem = (
    id: number,
    patch: Partial<Pick<FileQueueItem, 'status' | 'error' | 'zipBatch'>>
  ) => {
    setItems((current) =>
      current.map((item) => (item.id === id ? { ...item, ...patch } : item))
    )
  }

  const uploadItem = async (item: FileQueueItem) => {
    updateItem(item.id, { status: 'uploading', error: undefined })
    try {
      if (isZipFile(item.file)) {
        const zipBatch = await ingestZipKb(kbId, item.file, { fileName: item.file.name })
        updateItem(item.id, { status: 'done', zipBatch, error: undefined })
        return
      }
      const result = await ingestFileKb(kbId, item.file, { title: item.title })
      if (result.doc.status === 'failed') {
        throw new Error(friendlyTextOr(result.doc.errorMessage, t, t('ingest.parseFailed')))
      }
      updateItem(item.id, { status: 'done', error: undefined })
    } catch (reason) {
      updateItem(item.id, { status: 'failed', error: friendlyErrorMessage(reason, t) })
    }
  }

  const runBatch = async (batch: readonly FileQueueItem[]) => {
    processingRef.current = true
    setProcessing(true)
    try {
      const pending = batch.filter((item) => item.status === 'queued')
      let cursor = 0
      const worker = async (): Promise<void> => {
        for (;;) {
          const index = cursor
          cursor += 1
          const item = pending[index]
          if (item === undefined) return
          await uploadItem(item)
        }
      }
      const lanes = Math.min(MAX_BATCH_CONCURRENCY, pending.length)
      await Promise.all(Array.from({ length: lanes }, () => worker()))
    } finally {
      processingRef.current = false
      setProcessing(false)
      onIngested()
    }
  }

  const handleFiles = (picked: FileList | null) => {
    if (picked === null || processingRef.current) return
    const all = Array.from(picked)
    if (all.length === 0) return
    const accepted = all.slice(0, MAX_BATCH_FILES)
    setNotice(
      all.length > MAX_BATCH_FILES
        ? t('ingest.batchLimit', { max: MAX_BATCH_FILES })
        : undefined
    )
    const batch = accepted.map((file): FileQueueItem => {
      const oversized = file.size > MAX_FILE_BYTES
      return {
        id: idRef.current++,
        file,
        title: titleFromFileName(file.name),
        status: oversized ? 'failed' : 'queued',
        error: oversized ? t('ingest.fileTooLarge', { max: MAX_FILE_MB }) : undefined,
        zipBatch: undefined
      }
    })
    setItems(batch)
    if (!batch.some((item) => item.status === 'queued')) return
    runBatch(batch).catch((reason: unknown) => {
      toast.error(friendlyErrorMessage(reason, t))
    })
  }

  const switchMode = (next: IngestMode) => {
    if (submitting || processingRef.current) return
    setMode(next)
    setError(undefined)
  }

  const submit = (event: React.FormEvent) => {
    event.preventDefault()
    if (submitting || mode === 'file') return
    setError(undefined)
    const titleValue = title.trim()
    const docDateValue = docDate.trim()
    const effectiveFromValue = effectiveFrom.trim()
    const effectiveUntilValue = effectiveUntil.trim()
    let job: Promise<KbIngestResultView>
    if (mode === 'text') {
      if (titleValue === '' || content.trim() === '') {
        setError(t('ingest.required'))
        return
      }
      job = ingestTextKb({
        kbId,
        title: titleValue,
        content,
        ...(docDateValue === '' ? {} : { docDate: docDateValue }),
        ...(effectiveFromValue === '' ? {} : { effectiveFrom: effectiveFromValue }),
        ...(effectiveUntilValue === '' ? {} : { effectiveUntil: effectiveUntilValue })
      })
    } else {
      if (url.trim() === '') {
        setError(t('ingest.required'))
        return
      }
      job = ingestUrlKb({
        kbId,
        url: url.trim(),
        ...(titleValue === '' ? {} : { title: titleValue }),
        ...(docDateValue === '' ? {} : { docDate: docDateValue }),
        ...(effectiveFromValue === '' ? {} : { effectiveFrom: effectiveFromValue }),
        ...(effectiveUntilValue === '' ? {} : { effectiveUntil: effectiveUntilValue })
      })
    }
    setSubmitting(true)
    job
      .then((result) => {
        toast.success(
          result.duplicate
            ? t('ingest.duplicate', { title: result.doc.title })
            : t('ingest.done', { title: result.doc.title })
        )
        onIngested(result)
        onClose()
      })
      .catch((reason: unknown) => {
        const message = friendlyErrorMessage(reason, t)
        setError(message)
        toast.error(message)
      })
      .finally(() => setSubmitting(false))
  }

  const batchPercent =
    items.length === 0
      ? 0
      : Math.round(
          (items.filter((item) => item.status === 'done' || item.status === 'failed').length /
            items.length) *
            100
        )

  const titleField = (
    <Field>
      <FieldLabel htmlFor="kb-ingest-title">{t('ingest.titleField')}</FieldLabel>
      <Input
        id="kb-ingest-title"
        value={title}
        onChange={(event: React.ChangeEvent<HTMLInputElement>) => setTitle(event.target.value)}
        placeholder={t('ingest.titleField')}
      />
    </Field>
  )

  const dateFields = (
    <div className="grid gap-3 sm:grid-cols-3">
      <Field>
        <FieldLabel htmlFor="kb-ingest-doc-date">{t('ingest.docDate')}</FieldLabel>
        <Input
          id="kb-ingest-doc-date"
          type="date"
          value={docDate}
          onChange={(event: React.ChangeEvent<HTMLInputElement>) => setDocDate(event.target.value)}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor="kb-ingest-from">{t('ingest.effectiveFrom')}</FieldLabel>
        <Input
          id="kb-ingest-from"
          type="date"
          value={effectiveFrom}
          onChange={(event: React.ChangeEvent<HTMLInputElement>) => setEffectiveFrom(event.target.value)}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor="kb-ingest-until">{t('ingest.effectiveUntil')}</FieldLabel>
        <Input
          id="kb-ingest-until"
          type="date"
          value={effectiveUntil}
          onChange={(event: React.ChangeEvent<HTMLInputElement>) => setEffectiveUntil(event.target.value)}
        />
      </Field>
    </div>
  )

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !processing && !submitting) onClose()
      }}
    >
      <DialogContent className="flex max-h-[88dvh] flex-col overflow-hidden sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t('ingest.title')}</DialogTitle>
          <DialogDescription>{t('ingest.description')}</DialogDescription>
        </DialogHeader>
        <form className="flex min-h-0 flex-1 flex-col gap-3" onSubmit={submit}>
          <Tabs
            value={mode}
            onValueChange={(value: string | number) => {
              if (value === 'file' || value === 'text' || value === 'url') switchMode(value)
            }}
            className="kb-ingest-tabs"
          >
            <TabsList className="kb-ingest-mode-tabs" aria-label={t('ingest.title')}>
              <TabsTrigger value="file" disabled={submitting || processing}>
                {t('ingest.tab.file')}
              </TabsTrigger>
              <TabsTrigger value="text" disabled={submitting || processing}>
                {t('ingest.tab.text')}
              </TabsTrigger>
              <TabsTrigger value="url" disabled={submitting || processing}>
                {t('ingest.tab.url')}
              </TabsTrigger>
            </TabsList>
            <div className="-m-1 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-1">
              <TabsContent value="file" className="kb-ingest-panel">
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  hidden
                  onChange={(event) => {
                    handleFiles(event.target.files)
                    event.target.value = ''
                  }}
                />
                <Button
                  type="button"
                  variant="ghost"
                  className="kb-dropzone"
                  data-active={dragActive ? 'true' : 'false'}
                  disabled={processing}
                  aria-label={t('ingest.dropTitle')}
                  onClick={() => fileInputRef.current?.click()}
                  onDragEnter={(event) => {
                    event.preventDefault()
                    if (!processing) setDragActive(true)
                  }}
                  onDragOver={(event) => {
                    event.preventDefault()
                    if (!processing) setDragActive(true)
                  }}
                  onDragLeave={(event) => {
                    event.preventDefault()
                    const next = event.relatedTarget
                    if (next instanceof Node && event.currentTarget.contains(next)) return
                    setDragActive(false)
                  }}
                  onDrop={(event) => {
                    event.preventDefault()
                    setDragActive(false)
                    if (processing) return
                    handleFiles(event.dataTransfer.files)
                  }}
                >
                  <IconUpload size={24} aria-hidden="true" className="kb-dropzone-icon" />
                  <span className="kb-dropzone-title">{t('ingest.dropTitle')}</span>
                  <span className="kb-dropzone-hint">
                    {t('ingest.dropHint', { max: MAX_BATCH_FILES, mb: MAX_FILE_MB })}
                  </span>
                </Button>
                {notice !== undefined && (
                  <Alert className="kb-ingest-notice" data-tone="warning" role="status">
                    <AlertDescription>{notice}</AlertDescription>
                  </Alert>
                )}
                {items.length > 0 && (
                  <Progress
                    className="kb-upload-progress"
                    value={batchPercent}
                    max={100}
                    aria-label={t('ingest.tab.file')}
                  />
                )}
                {items.length > 0 && (
                  <ul className="kb-upload-list">
                    {items.map((item) => {
                      let statusLabel: string
                      if (item.status === 'queued') statusLabel = t('ingest.status.queued')
                      else if (item.status === 'uploading') {
                        statusLabel = isZipFile(item.file)
                          ? t('ingest.zipImporting')
                          : t('ingest.status.uploading')
                      } else if (item.status === 'done') statusLabel = t('ingest.status.done')
                      else {
                        statusLabel =
                          item.error === undefined ? t('ingest.status.failed') : item.error
                      }
                      let statusVariant: 'outline' | 'secondary' | 'default' | 'destructive' =
                        'outline'
                      if (item.status === 'uploading') statusVariant = 'secondary'
                      else if (item.status === 'done') statusVariant = 'default'
                      else if (item.status === 'failed') statusVariant = 'destructive'
                      return (
                        <li key={item.id}>
                          <Card size="sm" className="kb-upload-item" data-status={item.status}>
                            <span className="kb-upload-file">
                              <span className="kb-upload-name" title={item.file.name}>
                                {item.file.name}
                              </span>
                              <span className="kb-upload-size">{formatBytes(item.file.size)}</span>
                            </span>
                            <Badge
                              variant={statusVariant}
                              className="kb-upload-status"
                              data-status={item.status}
                              title={t(`ingest.statusHint.${item.status}`)}
                            >
                              {statusLabel}
                            </Badge>
                            {item.zipBatch !== undefined && <ZipBatchSummary batch={item.zipBatch} />}
                          </Card>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </TabsContent>
              <TabsContent value="text" className="kb-ingest-panel">
                {titleField}
                <Field>
                  <FieldLabel htmlFor="kb-ingest-content">{t('ingest.contentField')}</FieldLabel>
                  <Textarea
                    id="kb-ingest-content"
                    className="min-h-44"
                    value={content}
                    onChange={(event: React.ChangeEvent<HTMLTextAreaElement>) => setContent(event.target.value)}
                    placeholder={t('ingest.contentPlaceholder')}
                  />
                </Field>
                {dateFields}
              </TabsContent>
              <TabsContent value="url" className="kb-ingest-panel">
                {titleField}
                <Field>
                  <FieldLabel htmlFor="kb-ingest-url">{t('ingest.urlField')}</FieldLabel>
                  <Input
                    id="kb-ingest-url"
                    type="url"
                    value={url}
                    onChange={(event: React.ChangeEvent<HTMLInputElement>) => setUrl(event.target.value)}
                    placeholder={t('ingest.urlPlaceholder')}
                  />
                </Field>
                {dateFields}
              </TabsContent>
              {error !== undefined && (
                <Alert variant="destructive">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}
            </div>
          </Tabs>
          <DialogFooter>
            {mode === 'file' ? (
              <Button type="button" variant="outline" onClick={onClose} disabled={submitting || processing}>
                {processing ? t('ingest.uploading') : t('actions.close')}
              </Button>
            ) : (
              <>
                <Button type="button" variant="outline" onClick={onClose} disabled={submitting || processing}>
                  {t('actions.cancel')}
                </Button>
                <Button type="submit" disabled={submitting || processing}>
                  {submitting ? t('ingest.submitting') : t('ingest.submit')}
                </Button>
              </>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
