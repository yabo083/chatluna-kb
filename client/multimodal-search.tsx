import * as React from 'react'
import { Alert, AlertDescription, Badge, Button, Field, FieldLabel, Input } from '@chatluna/ui-kit'
import { useTranslate } from '@chatluna/ui-client/client'
import {
  IconFileText,
  IconLoader2,
  IconPhoto,
  IconRobot,
  IconSearch,
  IconVolume,
  IconX
} from '@tabler/icons-react'
import { fetchAssetBlobUrl, searchKbMultimodal, transcribeDocumentOrKb } from './api.ts'
import { formatBytes } from './format.ts'
import { friendlyErrorMessage, friendlyTextOr } from './friendly-error.ts'
import { isActiveJobEntry, useKbJobTracker, type KbJobEntry } from './kb-job.ts'
import type { KbJobView, KbSearchHitView, KbSearchResultView } from './types.ts'

type SearchMode = 'text' | 'image' | 'audio'

interface MultimodalPayload {
  query?: string
  image?: string
  audio?: string
}

interface ConfidenceView {
  percent: number
  level: 'high' | 'medium' | 'low'
}

const SEARCH_MODES: readonly SearchMode[] = ['text', 'image', 'audio']
const IMAGE_MAX_BYTES = 5 * 1024 * 1024
const AUDIO_MAX_BYTES = 10 * 1024 * 1024
const IMAGE_MIME_TYPES: readonly string[] = [
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif'
]
const AUDIO_MIME_TYPES: readonly string[] = [
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/mpeg',
  'audio/mp3',
  'audio/ogg',
  'audio/opus',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/flac',
  'audio/x-flac',
  'audio/webm',
  'audio/aac'
]
const IMAGE_ACCEPT = IMAGE_MIME_TYPES.join(',')
const AUDIO_ACCEPT = AUDIO_MIME_TYPES.join(',')

function readFileAsDataUrl(file: File): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>()
  const reader = new FileReader()
  reader.onload = () => {
    if (typeof reader.result === 'string') resolve(reader.result)
    else reject(new Error('unreadable file'))
  }
  reader.onerror = () => reject(reader.error ?? new Error('file read failed'))
  reader.onabort = () => reject(new Error('file read aborted'))
  reader.readAsDataURL(file)
  return promise
}

function assetIdFromUrl(assetUrl: string | undefined): string | undefined {
  if (assetUrl === undefined || assetUrl === '') return undefined
  const marker = '/assets/'
  const index = assetUrl.indexOf(marker)
  if (index === -1) return undefined
  const rest = assetUrl.slice(index + marker.length)
  const queryStart = rest.search(/[?#]/u)
  const raw = queryStart === -1 ? rest : rest.slice(0, queryStart)
  if (raw === '') return undefined
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

/**
 * Normalizes hit scores into a readable confidence:
 * - rerankScore is only used when it is a finite 0..1 relevance score; raw logits outside 0..1
 *   fall through to vector/BM25 normalization instead of saturating at 100% or 0%.
 * - vectorScore is a cosine distance (1 - cos θ, lower is closer), so similarity is 1 - distance.
 * - lexical-only hits use a bounded saturating BM25 fallback.
 * - NaN, missing, or out-of-range scores fall back safely to 0.
 */
function confidenceOf(hit: KbSearchHitView): ConfidenceView {
  let raw = 0
  const rerank = hit.rerankScore
  if (typeof rerank === 'number' && Number.isFinite(rerank) && rerank >= 0 && rerank <= 1) {
    raw = rerank
  } else if (typeof hit.vectorScore === 'number' && Number.isFinite(hit.vectorScore)) {
    raw = 1 - Math.min(1, Math.max(0, hit.vectorScore))
  } else if (typeof hit.bm25Score === 'number' && Number.isFinite(hit.bm25Score) && hit.bm25Score > 0) {
    raw = hit.bm25Score / (hit.bm25Score + 2)
  }
  const clamped = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0
  const percent = Math.round(clamped * 100)
  const level: ConfidenceView['level'] = clamped >= 0.66 ? 'high' : clamped >= 0.33 ? 'medium' : 'low'
  return { percent, level }
}

function warningKeyOf(result: KbSearchResultView): string | undefined {
  const meta = result.multimodal
  if (meta !== undefined) {
    if (meta.code === 'multimodal_query_node_offline') return 'multimodalSearch.warning.nodeOffline'
    if (meta.code === 'multimodal_query_vision_failed') return 'multimodalSearch.warning.visionFailed'
    if (meta.code === 'multimodal_query_unsupported') return 'multimodalSearch.warning.unsupported'
    if (meta.mode === 'text_fallback') return 'multimodalSearch.warning.textFallback'
  }
  if (result.degraded) return 'multimodalSearch.warning.degraded'
  return undefined
}

function HitImage({
  kbId,
  assetId,
  assetUrl,
  alt
}: {
  kbId: string
  assetId: string | undefined
  assetUrl: string | undefined
  alt: string
}) {
  const t = useTranslate('kb')
  const [src, setSrc] = React.useState<string>()
  const [failed, setFailed] = React.useState(false)

  React.useEffect(() => {
    setSrc(undefined)
    setFailed(false)
    if (assetId === undefined || assetId === '') {
      if (assetUrl !== undefined && assetUrl !== '') {
        setSrc(assetUrl)
        return
      }
      setFailed(true)
      return
    }
    const controller = new AbortController()
    let active = true
    let objectUrl: string | undefined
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
        if (active) setFailed(true)
      }
    )
    return () => {
      active = false
      controller.abort()
      if (objectUrl !== undefined) URL.revokeObjectURL(objectUrl)
    }
  }, [kbId, assetId, assetUrl])

  if (failed) {
    return (
      <span
        className="kb-mm-thumb kb-mm-thumb--missing"
        role="img"
        aria-label={t('multimodalSearch.thumbFailed')}
        title={t('multimodalSearch.thumbFailed')}
      >
        <IconPhoto size={20} aria-hidden="true" />
      </span>
    )
  }
  if (src === undefined) {
    return (
      <span className="kb-mm-thumb kb-mm-thumb--loading" aria-busy="true" aria-label={t('common.loading')}>
        <IconLoader2 size={16} className="kb-spin" aria-hidden="true" />
      </span>
    )
  }
  return (
    <span className="kb-mm-thumb">
      <img
        className="kb-mm-thumb-img"
        src={src}
        alt={alt}
        loading="lazy"
        onError={() => setFailed(true)}
      />
    </span>
  )
}

function HitAudio({
  kbId,
  assetId,
  assetUrl,
  title
}: {
  kbId: string
  assetId: string | undefined
  assetUrl: string | undefined
  title: string
}) {
  const t = useTranslate('kb')
  const [src, setSrc] = React.useState<string>()
  const [failed, setFailed] = React.useState(false)

  React.useEffect(() => {
    setSrc(undefined)
    setFailed(false)
    if (assetId === undefined || assetId === '') {
      if (assetUrl !== undefined && assetUrl !== '') {
        setSrc(assetUrl)
        return
      }
      setFailed(true)
      return
    }
    const controller = new AbortController()
    let active = true
    let objectUrl: string | undefined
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
        if (active) setFailed(true)
      }
    )
    return () => {
      active = false
      controller.abort()
      if (objectUrl !== undefined) URL.revokeObjectURL(objectUrl)
    }
  }, [kbId, assetId, assetUrl])

  if (failed) {
    return (
      <p className="kb-mm-media-note" role="status">
        {t('multimodalSearch.audioUnavailable')}
      </p>
    )
  }
  if (src === undefined) {
    return (
      <p className="kb-mm-media-note" role="status">
        {t('multimodal.audioLoading')}
      </p>
    )
  }
  return (
    <audio
      className="kb-audio-player kb-mm-audio"
      controls
      preload="none"
      src={src}
      aria-label={t('multimodal.audioPlayerLabel', { title })}
      onError={() => setFailed(true)}
    >
      {t('multimodal.audioUnsupported')}
    </audio>
  )
}

function HitCard({
  kbId,
  hit,
  jobEntry,
  onOpenDoc,
  onTranscribe
}: {
  kbId: string
  hit: KbSearchHitView
  jobEntry: KbJobEntry | undefined
  onOpenDoc(docId: string): void
  onTranscribe(docId: string): void
}) {
  const t = useTranslate('kb')
  const confidence = confidenceOf(hit)
  const parsedAssetId = assetIdFromUrl(hit.assetUrl)
  const assetId = parsedAssetId ?? hit.assetIds?.[0]
  const hasMediaAsset = hit.assetUrl !== undefined || assetId !== undefined
  const showImage = hit.docKind === 'image' && hasMediaAsset
  const showAudio = hit.docKind === 'audio' && hasMediaAsset
  const activeJob = isActiveJobEntry(jobEntry)
  const starting = jobEntry?.starting === true
  const jobFailed = jobEntry?.job?.status === 'failed'
  const transcribeError =
    jobEntry?.startError !== undefined && jobEntry.startError !== ''
      ? jobEntry.startError
      : jobEntry?.pollError !== undefined && jobEntry.pollError !== ''
        ? jobEntry.pollError
        : jobFailed
          ? friendlyTextOr(jobEntry?.job?.error, t, t('multimodalSearch.transcribeFailed'))
          : undefined
  const transcribeLabel = starting
    ? t('multimodalSearch.transcribing')
    : activeJob
      ? jobEntry?.job?.status === 'queued'
        ? t('multimodalSearch.transcribeQueued')
        : t('multimodalSearch.transcribing')
      : t('multimodalSearch.transcribe')

  return (
    <article className="kb-mm-card">
      {showImage && (
        <div className="kb-mm-card-media">
          <HitImage kbId={kbId} assetId={assetId} assetUrl={hit.assetUrl} alt={hit.title} />
        </div>
      )}
      <div className="kb-mm-card-body">
        <h3 className="kb-mm-card-heading">
          <button
            type="button"
            className="kb-mm-card-title"
            title={hit.title}
            onClick={() => onOpenDoc(hit.docId)}
          >
            {hit.title}
          </button>
        </h3>
        <div className="kb-mm-card-badges">
          <Badge variant="outline">{t(`kind.${hit.docKind}`)}</Badge>
          {hit.matchSource !== undefined && (
            <Badge
              variant="outline"
              className="kb-mm-match-badge"
              data-source={hit.matchSource}
            >
              {t(`multimodalSearch.matchSource.${hit.matchSource}`)}
            </Badge>
          )}
          {hit.needsTranscribe === true && (
            <Badge variant="outline" className="kb-mm-needs-badge">
              {t('multimodalSearch.needsTranscribe')}
            </Badge>
          )}
        </div>
        {hit.snippet !== '' && <p className="kb-mm-snippet">{hit.snippet}</p>}
        {showAudio && (
          <HitAudio kbId={kbId} assetId={assetId} assetUrl={hit.assetUrl} title={hit.title} />
        )}
        <div className="kb-mm-confidence">
          <span className="kb-mm-confidence-label">
            {t(`multimodalSearch.confidence.${confidence.level}`)}
          </span>
          <span
            className="kb-mm-confidence-bar"
            role="progressbar"
            aria-label={t('multimodalSearch.confidenceLabel')}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={confidence.percent}
          >
            <span className="kb-mm-confidence-fill" style={{ width: `${confidence.percent}%` }} />
          </span>
          <span className="kb-num">
            {t('multimodalSearch.confidencePercent', { percent: confidence.percent })}
          </span>
        </div>
        {hit.needsTranscribe === true && (
          <div className="kb-mm-card-actions">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={activeJob}
              title={t('multimodalSearch.transcribeHint')}
              onClick={() => onTranscribe(hit.docId)}
            >
              {activeJob ? (
                <IconLoader2 size={14} className="kb-spin" aria-hidden="true" />
              ) : (
                <IconRobot size={14} aria-hidden="true" />
              )}
              <span>{transcribeLabel}</span>
            </Button>
            {transcribeError !== undefined && (
              <span className="kb-mm-action-error" role="alert">
                {t('multimodalSearch.transcribeError', { message: transcribeError })}
              </span>
            )}
          </div>
        )}
      </div>
    </article>
  )
}

export function MultimodalSearch({
  kbId,
  onOpenDoc,
  onClose,
  onMutated
}: {
  kbId: string
  onOpenDoc(docId: string): void
  onClose(): void
  onMutated?(): void
}) {
  const t = useTranslate('kb')
  const [mode, setMode] = React.useState<SearchMode>('text')
  const [query, setQuery] = React.useState('')
  const [file, setFile] = React.useState<File>()
  const [formError, setFormError] = React.useState<string>()
  const [reading, setReading] = React.useState(false)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string>()
  const [result, setResult] = React.useState<KbSearchResultView>()
  const fileInputRef = React.useRef<HTMLInputElement | null>(null)
  const abortRef = React.useRef<AbortController | undefined>(undefined)
  const seqRef = React.useRef(0)
  const aliveRef = React.useRef(true)
  const loadingRef = React.useRef(false)
  const lastPayloadRef = React.useRef<MultimodalPayload | undefined>(undefined)

  React.useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      seqRef.current += 1
      abortRef.current?.abort()
      abortRef.current = undefined
    }
  }, [])

  const performSearch = React.useCallback(
    (payload: MultimodalPayload, options?: { silent?: boolean }) => {
      if (!aliveRef.current) return
      const silent = options?.silent === true
      // Never preempt an in-flight user search with a background refresh: doing so would leave
      // the user's loading state without its finalizer and could lock the UI in "searching".
      if (silent && loadingRef.current) return
      const seq = seqRef.current + 1
      seqRef.current = seq
      abortRef.current?.abort()
      const controller = new AbortController()
      abortRef.current = controller
      lastPayloadRef.current = payload
      if (!silent) {
        loadingRef.current = true
        setLoading(true)
        setResult(undefined)
      }
      setError(undefined)
      searchKbMultimodal(kbId, {
        ...(payload.query === undefined ? {} : { query: payload.query }),
        ...(payload.image === undefined ? {} : { image: payload.image }),
        ...(payload.audio === undefined ? {} : { audio: payload.audio }),
        signal: controller.signal
      })
        .then(
          (next) => {
            if (!aliveRef.current || controller.signal.aborted || seqRef.current !== seq) return
            setResult(next)
            setError(undefined)
          },
          (reason: unknown) => {
            if (!aliveRef.current || controller.signal.aborted || seqRef.current !== seq) return
            setError(friendlyErrorMessage(reason, t))
            if (!silent) setResult(undefined)
          }
        )
        .finally(() => {
          if (!aliveRef.current || controller.signal.aborted || seqRef.current !== seq) return
          if (abortRef.current === controller) abortRef.current = undefined
          if (!silent) loadingRef.current = false
          // The latest request owns the shared loading state, even when it is a silent refresh.
          setLoading(false)
        })
    },
    [kbId, t]
  )

  const jobs = useKbJobTracker({
    formatError: (reason: unknown) => friendlyErrorMessage(reason, t),
    onSettled: (_key: string, job: KbJobView) => {
      if (job.status === 'completed' && lastPayloadRef.current !== undefined) {
        performSearch(lastPayloadRef.current, { silent: true })
      }
      onMutated?.()
    }
  })

  const resetFile = () => {
    setFile(undefined)
    if (fileInputRef.current !== null) fileInputRef.current.value = ''
  }

  const changeMode = (next: SearchMode) => {
    if (next === mode || loading || reading) return
    setMode(next)
    resetFile()
    setFormError(undefined)
  }

  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    setFormError(undefined)
    const selected = event.target.files?.[0]
    if (selected === undefined) {
      setFile(undefined)
      return
    }
    const allowedTypes = mode === 'image' ? IMAGE_MIME_TYPES : AUDIO_MIME_TYPES
    const normalizedType = selected.type.trim().toLowerCase()
    if (normalizedType === '' || !allowedTypes.includes(normalizedType)) {
      resetFile()
      setFormError(t('multimodalSearch.invalidFileType'))
      return
    }
    if (selected.size <= 0) {
      resetFile()
      setFormError(t('multimodalSearch.emptyFile'))
      return
    }
    const limit = mode === 'image' ? IMAGE_MAX_BYTES : AUDIO_MAX_BYTES
    if (selected.size > limit) {
      resetFile()
      setFormError(t('multimodalSearch.fileTooLarge', { limit: mode === 'image' ? 5 : 10 }))
      return
    }
    setFile(selected)
  }

  const submit = () => {
    if (loading || reading) return
    setFormError(undefined)
    setError(undefined)
    const trimmed = query.trim()
    if (mode === 'text') {
      if (trimmed === '') {
        setFormError(t('multimodalSearch.queryRequired'))
        return
      }
      performSearch({ query: trimmed })
      return
    }
    if (file === undefined) {
      setFormError(t('multimodalSearch.fileRequired'))
      return
    }
    const selectedFile = file
    const selectedMode = mode
    setReading(true)
    readFileAsDataUrl(selectedFile).then(
      (dataUri) => {
        if (!aliveRef.current) return
        setReading(false)
        const payload: MultimodalPayload = trimmed === '' ? {} : { query: trimmed }
        if (selectedMode === 'image') payload.image = dataUri
        else payload.audio = dataUri
        performSearch(payload)
      },
      () => {
        if (!aliveRef.current) return
        setReading(false)
        setFormError(t('multimodalSearch.readFailed'))
      }
    )
  }

  const clearSearch = () => {
    seqRef.current += 1
    abortRef.current?.abort()
    abortRef.current = undefined
    lastPayloadRef.current = undefined
    loadingRef.current = false
    setQuery('')
    resetFile()
    setFormError(undefined)
    setError(undefined)
    setResult(undefined)
    setLoading(false)
    setReading(false)
  }

  const close = () => {
    seqRef.current += 1
    abortRef.current?.abort()
    abortRef.current = undefined
    onClose()
  }

  const warningKey = result === undefined ? undefined : warningKeyOf(result)
  const busyInput = loading || reading
  const queryLabel =
    mode === 'text' ? t('multimodalSearch.queryLabel') : t('multimodalSearch.queryOptionalLabel')

  return (
    <section className="kb-mm-search" aria-label={t('multimodalSearch.title')}>
      <header className="kb-mm-head">
        <h2 className="kb-mm-title">
          <IconSearch size={17} aria-hidden="true" />
          <span>{t('multimodalSearch.title')}</span>
        </h2>
        <div className="kb-mm-head-actions">
          <Button type="button" variant="outline" size="sm" onClick={clearSearch} disabled={busyInput}>
            {t('multimodalSearch.clear')}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={close}
            aria-label={t('multimodalSearch.close')}
            title={t('multimodalSearch.close')}
          >
            <IconX size={15} aria-hidden="true" />
            <span>{t('actions.close')}</span>
          </Button>
        </div>
      </header>

      <form
        className="kb-mm-form"
        onSubmit={(event: React.FormEvent<HTMLFormElement>) => {
          event.preventDefault()
          submit()
        }}
      >
        <div className="kb-mm-mode-row">
          <div className="kb-mm-modes" role="group" aria-label={t('multimodalSearch.modeLabel')}>
            {SEARCH_MODES.map((item) => (
              <button
                key={item}
                type="button"
                className="kb-mm-mode"
                aria-pressed={mode === item}
                disabled={busyInput}
                onClick={() => changeMode(item)}
              >
                {item === 'text' ? (
                  <IconFileText size={14} aria-hidden="true" />
                ) : item === 'image' ? (
                  <IconPhoto size={14} aria-hidden="true" />
                ) : (
                  <IconVolume size={14} aria-hidden="true" />
                )}
                <span>{t(`multimodalSearch.mode.${item}`)}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="kb-mm-query-field">
          <Field>
            <FieldLabel htmlFor="kb-mm-query">{queryLabel}</FieldLabel>
            <Input
              id="kb-mm-query"
              type="text"
              value={query}
              disabled={busyInput}
              placeholder={t(`multimodalSearch.placeholder.${mode}`)}
              onChange={(event: React.ChangeEvent<HTMLInputElement>) => {
                setQuery(event.target.value)
                setFormError(undefined)
              }}
            />
          </Field>
        </div>
        {mode !== 'text' && (
          <div className="kb-mm-file-field">
            <Field>
              <FieldLabel htmlFor="kb-mm-file">
                {mode === 'image' ? t('multimodalSearch.imageFile') : t('multimodalSearch.audioFile')}
              </FieldLabel>
              <input
                ref={fileInputRef}
                id="kb-mm-file"
                type="file"
                className="kb-mm-file-input"
                accept={mode === 'image' ? IMAGE_ACCEPT : AUDIO_ACCEPT}
                disabled={busyInput}
                aria-describedby="kb-mm-file-hint"
                onChange={handleFileChange}
              />
              <p className="kb-engine-hint" id="kb-mm-file-hint">
                {mode === 'image'
                  ? t('multimodalSearch.imageFileHint')
                  : t('multimodalSearch.audioFileHint')}
              </p>
            </Field>
            {file !== undefined && (
              <p className="kb-mm-file-name" title={file.name}>
                {t('multimodalSearch.selectedFile', {
                  name: file.name,
                  size: formatBytes(file.size)
                })}
              </p>
            )}
          </div>
        )}
        {formError !== undefined && (
          <p className="kb-settings-feedback kb-settings-feedback-error" role="alert">
            {formError}
          </p>
        )}
        <div className="kb-mm-submit-row">
          <Button type="submit" size="sm" disabled={busyInput}>
            {busyInput ? (
              <IconLoader2 size={14} className="kb-spin" aria-hidden="true" />
            ) : (
              <IconSearch size={14} aria-hidden="true" />
            )}
            <span>
              {reading
                ? t('multimodalSearch.reading')
                : loading
                  ? t('multimodalSearch.searching')
                  : t('multimodalSearch.submit')}
            </span>
          </Button>
        </div>
      </form>

      {error !== undefined && (
        <Alert variant="destructive">
          <AlertDescription>{t('multimodalSearch.failed', { message: error })}</AlertDescription>
        </Alert>
      )}

      {warningKey !== undefined && (
        <div className="kb-mm-warning" role="status">
          <span className="kb-mm-warning-dot" aria-hidden="true" />
          <span>{t(warningKey)}</span>
        </div>
      )}

      {loading && (
        <p className="kb-mm-state" role="status">
          {t('multimodalSearch.searching')}
        </p>
      )}

      {!loading && result !== undefined && (
        result.hits.length === 0 ? (
          <div className="kb-mm-empty">
            <strong>{t('multimodalSearch.empty')}</strong>
            <span>{t('multimodalSearch.emptyHint')}</span>
          </div>
        ) : (
          <div className="kb-mm-results">
            {result.hits.map((hit) => (
              <HitCard
                key={hit.chunkId}
                kbId={kbId}
                hit={hit}
                jobEntry={jobs.entries[hit.docId]}
                onOpenDoc={onOpenDoc}
                onTranscribe={(docId) => {
                  jobs.start(docId, 'transcribe', () => transcribeDocumentOrKb({ docId, force: false }))
                }}
              />
            ))}
          </div>
        )
      )}

      {!loading && result === undefined && error === undefined && (
        <p className="kb-mm-hint">{t('multimodalSearch.hint')}</p>
      )}
    </section>
  )
}
