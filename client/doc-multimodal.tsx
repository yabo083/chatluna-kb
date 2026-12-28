import * as React from 'react'
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Input,
  Separator,
  Textarea,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from '@chatluna/ui-kit'
import { toast, useTranslate } from '@chatluna/ui-client/client'
import {
  IconChevronDown,
  IconLoader2,
  IconPhoto,
  IconRobot
} from '@tabler/icons-react'
import {
  fetchAssetBlobUrl,
  isPermissionError,
  transcribeDocumentOrKb,
  updateDocumentMeta
} from './api.ts'
import { friendlyErrorMessage, friendlyErrorText, friendlyTextOr } from './friendly-error.ts'
import { isActiveJobEntry, useKbJobTracker } from './kb-job.ts'
import { KbJobProgressPanel } from './kb-job-progress.tsx'
import type {
  KbAssetKind,
  KbAssetView,
  KbAssetVisionStatus,
  KbAudioMeta,
  KbDocStatus,
  KbDocumentRowView,
  KbJobView,
  KbVisionMeta
} from './types.ts'

type Translate = (key: string, params?: Record<string, unknown>) => string

interface MetaNotice {
  tone: 'success' | 'info' | 'error'
  message: string
  refresh?: boolean
}

interface ImageMetaFallback {
  description: string
  ocrText: string
  tags: string[]
}

function parseTagsText(raw: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(/[,，\n]/u)) {
    const tag = part.trim()
    if (tag === '') continue
    const key = tag.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(tag)
  }
  return out
}

function readStringField(record: object, key: string): string {
  const value = Reflect.get(record, key)
  return typeof value === 'string' ? value : ''
}

function stringListOf(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const items: readonly unknown[] = value
  const out: string[] = []
  for (const item of items) {
    if (typeof item === 'string') out.push(item)
  }
  return out
}

function readImageMetaFallback(metaJson: string): ImageMetaFallback {
  try {
    const parsed: unknown = JSON.parse(metaJson)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { description: '', ocrText: '', tags: [] }
    }
    const description =
      readStringField(parsed, 'description') ||
      readStringField(parsed, 'caption') ||
      readStringField(parsed, 'alt')
    const ocrText = readStringField(parsed, 'ocrText') || readStringField(parsed, 'ocr_text')
    return {
      description: description.trim(),
      ocrText: ocrText.trim(),
      tags: stringListOf(Reflect.get(parsed, 'tags'))
    }
  } catch {
    return { description: '', ocrText: '', tags: [] }
  }
}

function transcribeFailure(reason: unknown, t: Translate): string {
  if (isPermissionError(reason)) return t('multimodal.permissionDenied')
  return friendlyErrorMessage(reason, t)
}

function jobSettledNotice(
  job: KbJobView,
  t: Translate,
  setNotice: (notice: MetaNotice | undefined) => void,
  onRefresh: () => void
) {
  if (job.status === 'completed') {
    setNotice({ tone: 'success', message: t('jobs.completed.transcribe'), refresh: true })
    toast.success(t('jobs.completed.transcribe'))
    onRefresh()
    return
  }
  if (job.status === 'failed') {
    const message = friendlyTextOr(job.error, t, t('jobs.failed'))
    setNotice({ tone: 'error', message })
    toast.error(message)
    return
  }
  setNotice({ tone: 'info', message: t('jobs.cancelled') })
  onRefresh()
}

function visionStatusOf(
  vision: KbVisionMeta | null,
  docStatus: KbDocStatus,
  hasText: boolean
): KbAssetVisionStatus {
  if (vision !== null) return vision.status
  if (docStatus === 'pending_transcribe') return 'pending'
  if (docStatus === 'failed') return 'failed'
  return hasText ? 'done' : 'none'
}

function audioStatusOf(
  audio: KbAudioMeta | null,
  docStatus: KbDocStatus,
  hasTranscript: boolean
): KbAssetVisionStatus {
  if (audio !== null) return audio.status
  if (docStatus === 'pending_transcribe') return 'pending'
  if (docStatus === 'failed') return 'failed'
  return hasTranscript ? 'done' : 'none'
}

function MetaStatusBadge({ status, error }: { status: KbAssetVisionStatus; error: string | undefined }) {
  const t = useTranslate('kb')
  const detail = error === undefined ? '' : (friendlyErrorText(error, t) ?? error).trim()
  const hint = detail === ''
    ? t(`multimodal.statusHint.${status}`)
    : `${t(`multimodal.statusHint.${status}`)} · ${detail}`
  const visualStatus = status === 'untranscribed' ? 'pending' : status
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="kb-tooltip-anchor" />}>
        <Badge
          variant="outline"
          className="kb-meta-status"
          data-status={visualStatus}
          data-transcribe-status={status}
        >
          <span className="kb-meta-status-dot" aria-hidden="true" />
          {t(`multimodal.status.${status}`)}
        </Badge>
      </TooltipTrigger>
      <TooltipContent>{hint}</TooltipContent>
    </Tooltip>
  )
}

function MetaNoticeView({ notice, onRefresh }: { notice: MetaNotice; onRefresh(): void }) {
  const t = useTranslate('kb')
  return (
    <Alert
      variant={notice.tone === 'error' ? 'destructive' : 'default'}
      className="kb-meta-notice"
      data-tone={notice.tone}
      role={notice.tone === 'error' ? 'alert' : 'status'}
    >
      <AlertDescription className="kb-meta-notice-line">
        <span className="kb-meta-notice-text">{notice.message}</span>
        {notice.refresh === true && (
          <Button variant="ghost" size="sm" onClick={onRefresh}>
            {t('actions.refresh')}
          </Button>
        )}
      </AlertDescription>
    </Alert>
  )
}

function ImageMetaEditor({
  docId,
  description,
  ocrText,
  tags,
  layout,
  allowRecognize,
  onRefresh
}: {
  docId: string
  description: string
  ocrText: string
  tags: readonly string[]
  layout: 'full' | 'compact'
  allowRecognize: boolean
  onRefresh(): void
}) {
  const t = useTranslate('kb')
  const [descriptionDraft, setDescriptionDraft] = React.useState(description)
  const [ocrDraft, setOcrDraft] = React.useState(ocrText)
  const tagsSource = tags.join(', ')
  const [tagsDraft, setTagsDraft] = React.useState(tagsSource)
  const [saving, setSaving] = React.useState(false)
  const [notice, setNotice] = React.useState<MetaNotice>()
  const jobs = useKbJobTracker({
    formatError: (reason: unknown) => transcribeFailure(reason, t),
    onSettled: (_key: string, job: KbJobView) => {
      jobSettledNotice(job, t, setNotice, onRefresh)
    }
  })
  const jobEntry = jobs.entries[docId]
  const recognizing = isActiveJobEntry(jobEntry)

  React.useEffect(() => {
    setDescriptionDraft(description)
    setOcrDraft(ocrText)
    setTagsDraft(tagsSource)
  }, [description, ocrText, tagsSource])

  const busy = saving || recognizing
  const draftDirty =
    descriptionDraft !== description ||
    ocrDraft !== ocrText ||
    tagsDraft !== tagsSource
  const hasImageMeta = description.trim() !== '' || ocrText.trim() !== ''

  const save = () => {
    if (busy) return
    setSaving(true)
    setNotice(undefined)
    updateDocumentMeta(docId, {
      description: descriptionDraft.trim(),
      ocrText: ocrDraft.trim(),
      tags: parseTagsText(tagsDraft)
    }).then(
      () => {
        toast.success(t('multimodal.saved'))
        onRefresh()
      },
      (reason: unknown) => {
        const message = friendlyErrorMessage(reason, t)
        setNotice({ tone: 'error', message })
        toast.error(message)
      }
    ).finally(() => setSaving(false))
  }

  const recognize = () => {
    if (busy) return
    setNotice(undefined)
    jobs.start(docId, 'transcribe', () => transcribeDocumentOrKb({ docId, force: true }))
  }

  return (
    <div className="kb-meta-editor" data-layout={layout}>
      <div className="kb-meta-fields">
        <label className="kb-editor-field">
          <span className="kb-editor-label">{t('multimodal.description')}</span>
          <Textarea
            className={layout === 'compact' ? 'kb-meta-textarea kb-meta-textarea--compact' : 'kb-meta-textarea'}
            value={descriptionDraft}
            onChange={(event: React.ChangeEvent<HTMLTextAreaElement>) => {
              setDescriptionDraft(event.target.value)
              setNotice(undefined)
            }}
            aria-label={t('multimodal.description')}
            placeholder={t('multimodal.descriptionPlaceholder')}
            maxLength={4000}
          />
        </label>
        <label className="kb-editor-field">
          <span className="kb-editor-label">{t('multimodal.ocrText')}</span>
          <Textarea
            className={layout === 'compact'
              ? 'kb-meta-textarea kb-meta-textarea--mono kb-meta-textarea--compact'
              : 'kb-meta-textarea kb-meta-textarea--mono'}
            value={ocrDraft}
            onChange={(event: React.ChangeEvent<HTMLTextAreaElement>) => {
              setOcrDraft(event.target.value)
              setNotice(undefined)
            }}
            aria-label={t('multimodal.ocrText')}
            placeholder={t('multimodal.ocrTextPlaceholder')}
            maxLength={8000}
          />
        </label>
        <label className="kb-editor-field kb-meta-field--wide">
          <span className="kb-editor-label">{t('multimodal.tags')}</span>
          <Input
            value={tagsDraft}
            onChange={(event: React.ChangeEvent<HTMLInputElement>) => {
              setTagsDraft(event.target.value)
              setNotice(undefined)
            }}
            aria-label={t('multimodal.tags')}
            placeholder={t('multimodal.tagsPlaceholder')}
          />
        </label>
      </div>
      {jobEntry !== undefined && (
        <KbJobProgressPanel
          entry={jobEntry}
          onCancel={() => {
            jobs.cancel(docId)
          }}
          onDismiss={() => jobs.dismiss(docId)}
        />
      )}
      {notice !== undefined && <MetaNoticeView notice={notice} onRefresh={onRefresh} />}
      <div className="kb-meta-actions">
        <Button type="button" size="sm" disabled={busy || !draftDirty} onClick={save}>
          {saving ? t('actions.saving') : t('actions.save')}
        </Button>
        {allowRecognize && (
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={recognize}>
            {recognizing ? (
              <IconLoader2 size={14} className="kb-spin" aria-hidden="true" />
            ) : (
              <IconRobot size={14} aria-hidden="true" />
            )}
            {recognizing
              ? t('multimodal.recognizing')
              : hasImageMeta
                ? t('multimodal.reRecognize')
                : t('multimodal.recognize')}
          </Button>
        )}
      </div>
    </div>
  )
}

function AudioMetaEditor({
  docId,
  transcript,
  summary,
  tags,
  onRefresh
}: {
  docId: string
  transcript: string
  summary: string
  tags: readonly string[]
  onRefresh(): void
}) {
  const t = useTranslate('kb')
  const [transcriptDraft, setTranscriptDraft] = React.useState(transcript)
  const [summaryDraft, setSummaryDraft] = React.useState(summary)
  const tagsSource = tags.join(', ')
  const [tagsDraft, setTagsDraft] = React.useState(tagsSource)
  const [saving, setSaving] = React.useState(false)
  const [notice, setNotice] = React.useState<MetaNotice>()
  const jobs = useKbJobTracker({
    formatError: (reason: unknown) => transcribeFailure(reason, t),
    onSettled: (_key: string, job: KbJobView) => {
      jobSettledNotice(job, t, setNotice, onRefresh)
    }
  })
  const jobEntry = jobs.entries[docId]
  const transcribing = isActiveJobEntry(jobEntry)

  React.useEffect(() => {
    setTranscriptDraft(transcript)
    setSummaryDraft(summary)
    setTagsDraft(tagsSource)
  }, [transcript, summary, tagsSource])

  const busy = saving || transcribing
  const draftDirty =
    transcriptDraft !== transcript ||
    summaryDraft !== summary ||
    tagsDraft !== tagsSource
  const hasTranscript = transcript.trim() !== ''

  const save = () => {
    if (busy) return
    setSaving(true)
    setNotice(undefined)
    updateDocumentMeta(docId, {
      transcript: transcriptDraft.trim(),
      summary: summaryDraft.trim(),
      tags: parseTagsText(tagsDraft)
    }).then(
      () => {
        toast.success(t('multimodal.saved'))
        onRefresh()
      },
      (reason: unknown) => {
        const message = friendlyErrorMessage(reason, t)
        setNotice({ tone: 'error', message })
        toast.error(message)
      }
    ).finally(() => setSaving(false))
  }

  const transcribe = () => {
    if (busy) return
    setNotice(undefined)
    jobs.start(docId, 'transcribe', () => transcribeDocumentOrKb({ docId, force: true }))
  }

  return (
    <div className="kb-meta-editor" data-layout="full">
      {transcriptDraft.trim() === '' && (
        <p className="kb-meta-pending-note" role="status">
          {t('multimodal.audioPending')}
        </p>
      )}
      <div className="kb-meta-fields">
        <label className="kb-editor-field kb-meta-field--wide">
          <span className="kb-editor-label">{t('multimodal.transcript')}</span>
          <Textarea
            className="kb-meta-textarea kb-meta-textarea--transcript"
            value={transcriptDraft}
            onChange={(event: React.ChangeEvent<HTMLTextAreaElement>) => {
              setTranscriptDraft(event.target.value)
              setNotice(undefined)
            }}
            aria-label={t('multimodal.transcript')}
            placeholder={t('multimodal.transcriptPlaceholder')}
          />
        </label>
        <label className="kb-editor-field kb-meta-field--wide">
          <span className="kb-editor-label">{t('multimodal.summary')}</span>
          <Input
            value={summaryDraft}
            onChange={(event: React.ChangeEvent<HTMLInputElement>) => {
              setSummaryDraft(event.target.value)
              setNotice(undefined)
            }}
            aria-label={t('multimodal.summary')}
            placeholder={t('multimodal.summaryPlaceholder')}
          />
        </label>
        <label className="kb-editor-field kb-meta-field--wide">
          <span className="kb-editor-label">{t('multimodal.tags')}</span>
          <Input
            value={tagsDraft}
            onChange={(event: React.ChangeEvent<HTMLInputElement>) => {
              setTagsDraft(event.target.value)
              setNotice(undefined)
            }}
            aria-label={t('multimodal.tags')}
            placeholder={t('multimodal.tagsPlaceholder')}
          />
        </label>
      </div>
      {jobEntry !== undefined && (
        <KbJobProgressPanel
          entry={jobEntry}
          onCancel={() => {
            jobs.cancel(docId)
          }}
          onDismiss={() => jobs.dismiss(docId)}
        />
      )}
      {notice !== undefined && <MetaNoticeView notice={notice} onRefresh={onRefresh} />}
      <div className="kb-meta-actions">
        <Button type="button" size="sm" disabled={busy || !draftDirty} onClick={save}>
          {saving ? t('actions.saving') : t('actions.save')}
        </Button>
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={transcribe}>
          {transcribing ? (
            <IconLoader2 size={14} className="kb-spin" aria-hidden="true" />
          ) : (
            <IconRobot size={14} aria-hidden="true" />
          )}
          {transcribing
            ? t('multimodal.transcribing')
            : hasTranscript
              ? t('multimodal.reTranscribe')
              : t('multimodal.transcribe')}
        </Button>
      </div>
    </div>
  )
}

function AssetThumb({
  kbId,
  assetId,
  alt,
  kind = 'image',
  hasBlob,
  width,
  height
}: {
  kbId: string
  assetId: string
  alt: string
  kind?: KbAssetKind
  hasBlob: boolean
  width?: number | null
  height?: number | null
}) {
  const t = useTranslate('kb')
  const [src, setSrc] = React.useState<string>()
  const [missing, setMissing] = React.useState(false)

  React.useEffect(() => {
    if (!hasBlob) {
      setSrc(undefined)
      setMissing(false)
      return
    }
    const controller = new AbortController()
    let active = true
    let objectUrl: string | undefined
    setSrc(undefined)
    setMissing(false)
    fetchAssetBlobUrl(kbId, assetId, controller.signal).then(
      (url) => {
        if (!active) {
          URL.revokeObjectURL(url)
          return
        }
        objectUrl = url
        setSrc(url)
      },
      () => {
        if (active) setMissing(true)
      }
    )
    return () => {
      active = false
      controller.abort()
      if (objectUrl !== undefined) URL.revokeObjectURL(objectUrl)
    }
  }, [kbId, assetId, hasBlob])

  if (!hasBlob || missing) {
    const missingLabel = kind === 'audio' ? t('multimodal.audioMissing') : t('multimodal.originalMissing')
    return (
      <span
        className="kb-asset-thumb kb-asset-thumb--missing"
        role="img"
        aria-label={missingLabel}
        title={missingLabel}
      >
        <IconPhoto size={18} aria-hidden="true" />
      </span>
    )
  }
  if (src === undefined) {
    return (
      <span className="kb-asset-thumb kb-asset-thumb--loading" aria-busy="true" aria-label={t('common.loading')}>
        <IconLoader2 size={16} className="kb-spin" aria-hidden="true" />
      </span>
    )
  }
  if (kind === 'audio') {
    return (
      <span className="kb-asset-thumb kb-asset-thumb--audio">
        <audio
          className="kb-asset-audio"
          controls
          preload="metadata"
          src={src}
          aria-label={alt}
        />
      </span>
    )
  }
  return (
    <span className="kb-asset-thumb">
      <img
        className="kb-asset-thumb-img"
        src={src}
        alt={alt}
        loading="lazy"
        width={width ?? undefined}
        height={height ?? undefined}
      />
    </span>
  )
}

function AssetStatusBadge({ asset, hasMeta }: { asset: KbAssetView; hasMeta: boolean }) {
  const t = useTranslate('kb')
  if (!asset.hasBlob) {
    const hint = hasMeta ? t('multimodal.statusHint.describedNoBlob') : t('multimodal.statusHint.noBlob')
    return (
      <Tooltip>
        <TooltipTrigger render={<span className="kb-tooltip-anchor" />}>
          <Badge
            variant="outline"
            className="kb-meta-status"
            data-status="neutral"
            data-asset-status={hasMeta ? 'described-no-blob' : 'no-blob'}
          >
            <span className="kb-meta-status-dot" aria-hidden="true" />
            {hasMeta ? t('multimodal.status.describedNoBlob') : t('multimodal.status.noBlob')}
          </Badge>
        </TooltipTrigger>
        <TooltipContent>{hint}</TooltipContent>
      </Tooltip>
    )
  }
  if (hasMeta) {
    const status = asset.visionStatus === 'failed' ? 'failed' : 'done'
    return <MetaStatusBadge status={status} error={undefined} />
  }
  const status = asset.visionStatus === 'failed' ? 'failed' : 'pending'
  return <MetaStatusBadge status={status} error={undefined} />
}

function InlineAssetCard({
  kbId,
  asset,
  onRefresh
}: {
  kbId: string
  asset: KbAssetView
  onRefresh(): void
}) {
  const t = useTranslate('kb')
  const kind = asset.kind ?? 'image'
  const description = asset.description.trim() !== '' ? asset.description : asset.caption
  const alt = description.trim() !== '' ? description : asset.fileName
  const hasMeta = description.trim() !== '' || asset.ocrText.trim() !== ''
  return (
    <Card size="sm" className="kb-asset-card" data-asset-kind={kind}>
      <div className="kb-asset-card-media">
        <AssetThumb
          kbId={kbId}
          assetId={asset.id}
          alt={alt}
          kind={kind}
          hasBlob={asset.hasBlob}
          width={asset.width}
          height={asset.height}
        />
        <span className="kb-asset-card-name" title={asset.fileName}>
          {asset.fileName}
        </span>
      </div>
      <CardContent className="kb-asset-card-body">
        <header className="kb-asset-card-head">
          <AssetStatusBadge asset={asset} hasMeta={hasMeta} />
          {asset.describeSource !== '' && (
            <span className="kb-muted">{t(`multimodal.source.${asset.describeSource}`)}</span>
          )}
        </header>
        {!asset.hasBlob && (
          <p className="kb-meta-pending-note" role="status">
            {kind === 'audio' ? t('multimodal.audioMissing') : t('multimodal.originalMissingShort')}
          </p>
        )}
        {kind === 'audio' ? (
          description.trim() !== '' ? (
            <p className="kb-muted kb-asset-card-audio-desc">{description}</p>
          ) : null
        ) : (
          <ImageMetaEditor
            docId={asset.id}
            description={description}
            ocrText={asset.ocrText}
            tags={asset.tags}
            layout="compact"
            allowRecognize={asset.hasBlob}
            onRefresh={onRefresh}
          />
        )}
      </CardContent>
    </Card>
  )
}

export function InlineAssetsPanel({
  kbId,
  assets,
  onRefresh
}: {
  kbId: string
  assets: readonly KbAssetView[]
  onRefresh(): void
}) {
  const t = useTranslate('kb')
  const [expanded, setExpanded] = React.useState(false)
  const listId = React.useId()
  if (assets.length === 0) return null
  const summary = expanded
    ? t('multimodal.assetsSummaryExpanded', { count: assets.length })
    : t('multimodal.assetsSummary', { count: assets.length })
  return (
    <section className="kb-asset-panel" aria-label={t('multimodal.assetsTitle')}>
      <Collapsible className="kb-asset-collapsible" open={expanded} onOpenChange={setExpanded}>
        <CollapsibleTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="kb-asset-summary"
              title={summary}
            />
          }
        >
          <IconPhoto size={15} aria-hidden="true" />
          <span className="kb-asset-summary-text">{summary}</span>
          <IconChevronDown size={15} aria-hidden="true" className="kb-asset-summary-chevron" />
        </CollapsibleTrigger>
        <CollapsibleContent id={listId} className="kb-asset-expanded">
          <header className="kb-asset-panel-head">
            <h3 className="kb-asset-panel-title">
              <span>{t('multimodal.assetsTitle')}</span>
              <Badge variant="secondary" className="kb-num">
                {assets.length}
              </Badge>
            </h3>
            <p className="kb-asset-panel-hint">{t('multimodal.assetsHint')}</p>
          </header>
          <div className="kb-asset-list">
            {assets.map((asset) => (
              <InlineAssetCard key={asset.id} kbId={kbId} asset={asset} onRefresh={onRefresh} />
            ))}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </section>
  )
}

export function ImageDocumentPanel({
  doc,
  vision,
  onRefresh
}: {
  doc: KbDocumentRowView
  vision: KbVisionMeta | null
  onRefresh(): void
}) {
  const t = useTranslate('kb')
  const fallback = React.useMemo(() => readImageMetaFallback(doc.meta_json), [doc.meta_json])
  const description = vision === null ? fallback.description : vision.description
  const ocrText = vision === null ? fallback.ocrText : vision.ocrText ?? fallback.ocrText
  const tags = vision === null ? fallback.tags : vision.tags ?? fallback.tags
  const visionStatus = visionStatusOf(
    vision,
    doc.status,
    description.trim() !== '' || ocrText.trim() !== ''
  )
  const error = friendlyErrorText(vision?.error, t) ?? vision?.error
  const hasError = error !== undefined && error.trim() !== ''

  return (
    <Card
      size="sm"
      className="kb-multimodal-panel"
      role="region"
      aria-label={t('multimodal.imageTitle')}
    >
      <CardHeader className="kb-multimodal-head">
        <div className="kb-multimodal-title-row">
          <IconPhoto size={16} aria-hidden="true" />
          <CardTitle className="kb-multimodal-title" role="heading" aria-level={3}>
            {t('multimodal.imageTitle')}
          </CardTitle>
          <MetaStatusBadge status={visionStatus} error={error} />
          {vision !== null && (
            <span className="kb-muted kb-multimodal-source">
              {t(`multimodal.source.${vision.source}`)}
              {vision.model !== undefined && vision.model !== '' ? ` · ${vision.model}` : ''}
            </span>
          )}
        </div>
        <CardDescription className="kb-multimodal-hint">{t('multimodal.imageHint')}</CardDescription>
      </CardHeader>
      <Separator />
      <CardContent className="kb-multimodal-body">
        {hasError && (
          <Alert variant="destructive">
            <AlertDescription>
              {t('multimodal.lastError')}: {error}
            </AlertDescription>
          </Alert>
        )}
        {visionStatus === 'pending' && (
          <p className="kb-meta-pending-note" role="status">
            {t('multimodal.pending')}
          </p>
        )}
        {visionStatus === 'none' && (
          <p className="kb-meta-pending-note" role="status">
            {t('multimodal.noDescription')}
          </p>
        )}
        <ImageMetaEditor
          docId={doc.id}
          description={description}
          ocrText={ocrText}
          tags={tags}
          layout="full"
          allowRecognize
          onRefresh={onRefresh}
        />
      </CardContent>
    </Card>
  )
}

export function AudioDocumentPanel({
  doc,
  audio,
  onRefresh
}: {
  doc: KbDocumentRowView
  audio: KbAudioMeta | null
  onRefresh(): void
}) {
  const t = useTranslate('kb')
  const hasBlob = doc.storage_id !== ''
  const [src, setSrc] = React.useState<string>()
  const [missing, setMissing] = React.useState(false)

  React.useEffect(() => {
    if (!hasBlob) {
      setSrc(undefined)
      setMissing(false)
      return
    }
    const controller = new AbortController()
    let active = true
    let objectUrl: string | undefined
    setSrc(undefined)
    setMissing(false)
    fetchAssetBlobUrl(doc.kb_id, doc.id, controller.signal).then(
      (url) => {
        if (!active) {
          URL.revokeObjectURL(url)
          return
        }
        objectUrl = url
        setSrc(url)
      },
      () => {
        if (active) setMissing(true)
      }
    )
    return () => {
      active = false
      controller.abort()
      if (objectUrl !== undefined) URL.revokeObjectURL(objectUrl)
    }
  }, [hasBlob, doc.kb_id, doc.id])

  const transcript = audio?.transcript ?? ''
  const summary = audio?.summary ?? ''
  const tags = audio?.tags ?? []
  const audioStatus = audioStatusOf(audio, doc.status, transcript.trim() !== '')
  const error = friendlyErrorText(audio?.error, t) ?? audio?.error
  const hasError = error !== undefined && error.trim() !== ''

  return (
    <Card
      size="sm"
      className="kb-multimodal-panel kb-audio-panel"
      role="region"
      aria-label={t('multimodal.audioTitle')}
    >
      <CardHeader className="kb-multimodal-head">
        <div className="kb-multimodal-title-row">
          <CardTitle className="kb-multimodal-title" role="heading" aria-level={3}>
            {t('multimodal.audioTitle')}
          </CardTitle>
          <MetaStatusBadge status={audioStatus} error={error} />
          {audio !== null && (
            <span className="kb-muted kb-multimodal-source">
              {t(`multimodal.source.${audio.source}`)}
              {audio.model !== undefined && audio.model !== '' ? ` · ${audio.model}` : ''}
            </span>
          )}
        </div>
        <CardDescription className="kb-multimodal-hint">{t('multimodal.audioHint')}</CardDescription>
      </CardHeader>
      <Separator />
      <CardContent className="kb-multimodal-body">
        {hasError && (
          <Alert variant="destructive">
            <AlertDescription>
              {t('multimodal.lastError')}: {error}
            </AlertDescription>
          </Alert>
        )}
        <div className="kb-audio-player-box">
          {!hasBlob || missing ? (
            <p className="kb-meta-pending-note" role="status">
              {t('multimodal.audioMissing')}
            </p>
          ) : src === undefined ? (
            <p className="kb-muted" role="status">
              {t('multimodal.audioLoading')}
            </p>
          ) : (
            <audio
              className="kb-audio-player"
              controls
              preload="metadata"
              src={src}
              aria-label={t('multimodal.audioPlayerLabel', { title: doc.title })}
            >
              {t('multimodal.audioUnsupported')}
            </audio>
          )}
        </div>
        <AudioMetaEditor
          docId={doc.id}
          transcript={transcript}
          summary={summary}
          tags={tags}
          onRefresh={onRefresh}
        />
      </CardContent>
    </Card>
  )
}
