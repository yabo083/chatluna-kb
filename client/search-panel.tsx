import * as React from 'react'
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardAction,
  CardContent,
  CardHeader,
  CardTitle,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Field,
  FieldLabel,
  Input,
  Progress,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  ToggleGroup,
  ToggleGroupItem
} from '@chatluna/ui-kit'
import { useTranslate } from '@chatluna/ui-client/client'
import { IconChevronDown, IconLoader2, IconSearch } from '@tabler/icons-react'
import { probeKb, searchKb } from './api.ts'
import { formatInt } from './format.ts'
import { friendlyErrorMessage } from './friendly-error.ts'
import { rerankReasonLabel } from './rerank-reasons.ts'
import type {
  KbDocKind,
  KbProbeResult,
  KbSearchDiagnostics,
  KbSearchHitView,
  KbSearchResultView,
  KbSearchTimings
} from './types.ts'

type SearchMode = 'hybrid' | 'keyword'
type KindFilter = 'all' | KbDocKind

interface SearchFilters {
  folder?: string
  kind?: KbDocKind
  tags?: string[]
  asOfDate?: string
}

interface TimingRow {
  field: keyof KbSearchTimings
  labelKey: string
  isTotal?: boolean
}

const KIND_FILTERS: readonly KbDocKind[] = ['text', 'pdf', 'image', 'audio']
const SEARCH_MODES: readonly SearchMode[] = ['hybrid', 'keyword']
const TIMING_ROWS: readonly TimingRow[] = [
  { field: 'indexLoadMs', labelKey: 'searchPanel.timing.indexLoad' },
  { field: 'bm25Ms', labelKey: 'searchPanel.timing.bm25' },
  { field: 'embedMs', labelKey: 'searchPanel.timing.embed' },
  { field: 'vectorMs', labelKey: 'searchPanel.timing.vector' },
  { field: 'rerankMs', labelKey: 'searchPanel.timing.rerank' },
  { field: 'totalMs', labelKey: 'searchPanel.timing.total', isTotal: true }
]

function parseKind(value: unknown): KindFilter {
  return value === 'text' || value === 'pdf' || value === 'image' || value === 'audio'
    ? value
    : 'all'
}

function parseTags(raw: string): string[] {
  return raw
    .split(',')
    .map((tag) => tag.trim())
    .filter((tag) => tag !== '')
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
}

function formatMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—'
  if (ms >= 100) return `${Math.round(ms)} ms`
  return `${ms.toFixed(ms >= 10 ? 1 : 2)} ms`
}

function formatScore(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  return value.toFixed(4)
}

function ScoreBreakdown({
  hit,
  rerankDegraded,
  rerankDegradedHint
}: {
  hit: KbSearchHitView
  rerankDegraded: boolean
  rerankDegradedHint: string
}) {
  const t = useTranslate('kb')
  const rows: readonly { labelKey: string; value: number | null | undefined }[] = [
    { labelKey: 'searchPanel.hit.bm25', value: hit.bm25Score },
    { labelKey: 'searchPanel.hit.vector', value: hit.vectorScore },
    { labelKey: 'searchPanel.hit.rrf', value: hit.rrfScore },
    { labelKey: 'searchPanel.hit.rerank', value: hit.rerankScore }
  ]
  return (
    <dl className="kb-sp-scores">
      {rows.map((row) => (
        <div key={row.labelKey} className="kb-sp-score">
          <dt>{t(row.labelKey)}</dt>
          <dd className="kb-num">{formatScore(row.value)}</dd>
        </div>
      ))}
      {hit.degraded && (
        <div className="kb-sp-score kb-sp-score-badge">
          <Badge variant="outline" className="kb-sp-badge-warn" title={t('searchPanel.degradedHint')}>
            {t('searchPanel.degraded')}
          </Badge>
        </div>
      )}
      {rerankDegraded && (
        <div className="kb-sp-score kb-sp-score-badge">
          <Badge variant="outline" className="kb-sp-badge-warn" title={rerankDegradedHint}>
            {t('searchPanel.rerankDegraded')}
          </Badge>
        </div>
      )}
    </dl>
  )
}

function HitCard({
  hit,
  rerankDegraded,
  rerankDegradedHint,
  onOpenDoc
}: {
  hit: KbSearchHitView
  rerankDegraded: boolean
  rerankDegradedHint: string
  onOpenDoc?: (docId: string) => void
}) {
  const t = useTranslate('kb')
  return (
    <Card size="sm" className="kb-sp-hit">
      <CardHeader className="kb-sp-hit-head">
        <h4 className="kb-sp-hit-title">
          {onOpenDoc === undefined ? (
            <span>{hit.title}</span>
          ) : (
            <button
              type="button"
              className="kb-sp-hit-link"
              title={hit.title}
              onClick={() => onOpenDoc?.(hit.docId)}
            >
              {hit.title}
            </button>
          )}
        </h4>
        <div className="kb-sp-badges">
          <Badge variant="outline">{t(`kind.${hit.docKind}`)}</Badge>
          {hit.matchSource !== undefined && (
            <Badge variant="outline">{t(`multimodalSearch.matchSource.${hit.matchSource}`)}</Badge>
          )}
        </div>
      </CardHeader>
      <CardContent className="kb-sp-hit-body">
        {hit.snippet !== '' && <p className="kb-sp-snippet">{hit.snippet}</p>}
        <ScoreBreakdown
          hit={hit}
          rerankDegraded={rerankDegraded}
          rerankDegradedHint={rerankDegradedHint}
        />
      </CardContent>
    </Card>
  )
}

function TimingBars({ diagnostics }: { diagnostics: KbSearchDiagnostics }) {
  const t = useTranslate('kb')
  const timings = diagnostics.timings
  const total = Number.isFinite(timings.totalMs) && timings.totalMs > 0 ? timings.totalMs : 0
  return (
    <div className="kb-sp-timings">
      {TIMING_ROWS.map((row) => {
        const raw = timings[row.field]
        const value = Number.isFinite(raw) && raw > 0 ? raw : 0
        const width = row.isTotal === true ? (value > 0 ? 100 : 0) : total > 0 ? Math.min(100, (value / total) * 100) : 0
        const barMax = row.isTotal === true ? 100 : Math.max(1, Math.round(total))
        const barValue =
          row.isTotal === true ? width : total > 0 ? Math.min(value, barMax) : 0
        return (
          <div
            key={row.field}
            className="kb-sp-timing-row"
            data-total={row.isTotal === true ? 'true' : 'false'}
          >
            <span className="kb-sp-timing-label">{t(row.labelKey)}</span>
            <Progress
              className="kb-sp-timing-progress"
              value={barValue}
              max={barMax}
              aria-label={t(row.labelKey)}
              aria-valuetext={formatMs(value)}
            />
            <span className="kb-sp-timing-value kb-num">{formatMs(value)}</span>
          </div>
        )
      })}
    </div>
  )
}

function SearchSummary({ result }: { result: KbSearchResultView }) {
  const t = useTranslate('kb')
  const diagnostics = result.diagnostics
  const rerankReason = rerankReasonLabel(diagnostics?.rerankReason, 'searchPanel.rerankReason', t)
  return (
    <dl className="kb-sp-facts">
      <div className="kb-sp-fact kb-sp-fact-wide">
        <dt>{t('searchPanel.termsLabel')}</dt>
        <dd>
          {result.terms.length === 0 ? (
            <span className="kb-muted">{t('searchPanel.noTerms')}</span>
          ) : (
            <span className="kb-sp-chips">
              {result.terms.map((term, index) => (
                <Badge key={`${term}-${index}`} variant="secondary">
                  {term}
                </Badge>
              ))}
            </span>
          )}
        </dd>
      </div>
      <div className="kb-sp-fact">
        <dt>{t('searchPanel.hitCount')}</dt>
        <dd className="kb-num">{formatInt(result.hits.length)}</dd>
      </div>
      {diagnostics !== undefined && (
        <>
          <div className="kb-sp-fact">
            <dt>{t('searchPanel.candidates.bm25')}</dt>
            <dd className="kb-num">{formatInt(diagnostics.candidates.bm25)}</dd>
          </div>
          <div className="kb-sp-fact">
            <dt>{t('searchPanel.candidates.vector')}</dt>
            <dd className="kb-num">{formatInt(diagnostics.candidates.vector)}</dd>
          </div>
          <div className="kb-sp-fact">
            <dt>{t('searchPanel.candidates.fused')}</dt>
            <dd className="kb-num">{formatInt(diagnostics.candidates.fused)}</dd>
          </div>
          <div className="kb-sp-fact">
            <dt>{t('searchPanel.candidates.returned')}</dt>
            <dd className="kb-num">{formatInt(diagnostics.candidates.returned)}</dd>
          </div>
        </>
      )}
      {result.reason !== undefined && (
        <div className="kb-sp-fact kb-sp-fact-wide">
          <dt>{t('searchPanel.degradeReasonLabel')}</dt>
          <dd>{t(`searchPanel.degradeReason.${result.reason}`)}</dd>
        </div>
      )}
      {diagnostics?.rerankDegraded === true && (
        <div className="kb-sp-fact kb-sp-fact-wide">
          <dt>{t('searchPanel.rerankDegraded')}</dt>
          <dd>
            {t('searchPanel.rerankDegradedNote', {
              reason: rerankReason ?? t('common.unknown')
            })}
          </dd>
        </div>
      )}
      {diagnostics === undefined && (
        <div className="kb-sp-fact kb-sp-fact-wide">
          <dt>{t('searchPanel.timingsTitle')}</dt>
          <dd className="kb-muted">{t('searchPanel.timingsUnavailable')}</dd>
        </div>
      )}
    </dl>
  )
}

export function SearchPanel({
  kbId,
  onOpenDoc
}: {
  kbId: string
  onOpenDoc?(docId: string): void
}) {
  const t = useTranslate('kb')
  const idBase = React.useId()
  const [query, setQuery] = React.useState('')
  const [mode, setMode] = React.useState<SearchMode>('hybrid')
  const [folder, setFolder] = React.useState('')
  const [kindFilter, setKindFilter] = React.useState<KindFilter>('all')
  const [tagsInput, setTagsInput] = React.useState('')
  const [asOfDate, setAsOfDate] = React.useState('')
  const [formError, setFormError] = React.useState<string>()
  const [busy, setBusy] = React.useState<'probe' | 'search' | undefined>(undefined)
  const [probe, setProbe] = React.useState<KbProbeResult>()
  const [probeElapsedMs, setProbeElapsedMs] = React.useState<number>()
  const [probeError, setProbeError] = React.useState<string>()
  const [result, setResult] = React.useState<KbSearchResultView>()
  const [searchElapsedMs, setSearchElapsedMs] = React.useState<number>()
  const [searchError, setSearchError] = React.useState<string>()
  const [timingsOpen, setTimingsOpen] = React.useState(true)
  const seqRef = React.useRef(0)
  const abortRef = React.useRef<AbortController | undefined>(undefined)
  const aliveRef = React.useRef(true)

  React.useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      seqRef.current += 1
      abortRef.current?.abort()
      abortRef.current = undefined
    }
  }, [])

  React.useEffect(() => {
    seqRef.current += 1
    abortRef.current?.abort()
    abortRef.current = undefined
    setBusy(undefined)
    setFormError(undefined)
    setProbe(undefined)
    setProbeElapsedMs(undefined)
    setProbeError(undefined)
    setResult(undefined)
    setSearchElapsedMs(undefined)
    setSearchError(undefined)
  }, [kbId])

  const collectFilters = (): SearchFilters => {
    const trimmedFolder = folder.trim()
    const tags = parseTags(tagsInput)
    const trimmedAsOf = asOfDate.trim()
    return {
      ...(trimmedFolder === '' ? {} : { folder: trimmedFolder }),
      ...(kindFilter === 'all' ? {} : { kind: kindFilter }),
      ...(tags.length === 0 ? {} : { tags }),
      ...(trimmedAsOf === '' ? {} : { asOfDate: trimmedAsOf })
    }
  }

  const runProbe = () => {
    if (busy !== undefined) return
    const trimmed = query.trim()
    if (trimmed === '') {
      setFormError(t('searchPanel.queryRequired'))
      return
    }
    setFormError(undefined)
    setProbeError(undefined)
    setProbe(undefined)
    setProbeElapsedMs(undefined)
    const seq = seqRef.current + 1
    seqRef.current = seq
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    setBusy('probe')
    const startedAt = nowMs()
    probeKb({ kbId, query: trimmed, ...collectFilters(), signal: controller.signal })
      .then(
        (next) => {
          if (!aliveRef.current || controller.signal.aborted || seqRef.current !== seq) return
          setProbe(next)
          setProbeElapsedMs(Math.max(0, nowMs() - startedAt))
        },
        (reason: unknown) => {
          if (!aliveRef.current || controller.signal.aborted || seqRef.current !== seq) return
          setProbeError(friendlyErrorMessage(reason, t))
        }
      )
      .finally(() => {
        if (!aliveRef.current || controller.signal.aborted || seqRef.current !== seq) return
        if (abortRef.current === controller) abortRef.current = undefined
        setBusy(undefined)
      })
  }

  const runSearch = () => {
    if (busy !== undefined) return
    const trimmed = query.trim()
    if (trimmed === '') {
      setFormError(t('searchPanel.queryRequired'))
      return
    }
    setFormError(undefined)
    setSearchError(undefined)
    setResult(undefined)
    setSearchElapsedMs(undefined)
    const seq = seqRef.current + 1
    seqRef.current = seq
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    setBusy('search')
    const startedAt = nowMs()
    searchKb({ kbId, query: trimmed, mode, ...collectFilters(), signal: controller.signal })
      .then(
        (next) => {
          if (!aliveRef.current || controller.signal.aborted || seqRef.current !== seq) return
          setResult(next)
          setSearchElapsedMs(Math.max(0, nowMs() - startedAt))
        },
        (reason: unknown) => {
          if (!aliveRef.current || controller.signal.aborted || seqRef.current !== seq) return
          setSearchError(friendlyErrorMessage(reason, t))
        }
      )
      .finally(() => {
        if (!aliveRef.current || controller.signal.aborted || seqRef.current !== seq) return
        if (abortRef.current === controller) abortRef.current = undefined
        setBusy(undefined)
      })
  }

  const busyNow = busy !== undefined
  const rerankDegraded = result?.diagnostics?.rerankDegraded === true
  const rerankDegradedHint =
    rerankDegraded === true
      ? t('searchPanel.rerankDegradedNote', {
          reason:
            rerankReasonLabel(result?.diagnostics?.rerankReason, 'searchPanel.rerankReason', t) ??
            t('common.unknown')
        })
      : t('searchPanel.rerankDegraded')

  return (
    <section className="kb-sp" aria-label={t('searchPanel.title')} aria-busy={busyNow}>
      <header className="kb-sp-head">
        <h2 className="kb-sp-title">
          <IconSearch size={17} aria-hidden="true" />
          <span>{t('searchPanel.title')}</span>
        </h2>
        <p className="kb-sp-hint">{t('searchPanel.hint')}</p>
      </header>

      <form
        className="kb-sp-form"
        onSubmit={(event: React.FormEvent<HTMLFormElement>) => {
          event.preventDefault()
          runSearch()
        }}
      >
        <Field>
          <FieldLabel htmlFor={`${idBase}-query`}>{t('searchPanel.queryLabel')}</FieldLabel>
          <Input
            id={`${idBase}-query`}
            type="text"
            value={query}
            disabled={busyNow}
            placeholder={t('searchPanel.queryPlaceholder')}
            onChange={(event: React.ChangeEvent<HTMLInputElement>) => {
              setQuery(event.target.value)
              setFormError(undefined)
            }}
          />
        </Field>

        <div className="kb-sp-filters">
          <div className="kb-sp-field">
            <span className="kb-sp-label" id={`${idBase}-mode-label`}>
              {t('searchPanel.modeLabel')}
            </span>
            <ToggleGroup
              className="kb-sp-modes"
              aria-labelledby={`${idBase}-mode-label`}
              size="sm"
              spacing={0}
              variant="outline"
              wrap
              value={[mode]}
              disabled={busyNow}
              onValueChange={(next) => {
                const picked = next[0]
                if (picked === 'hybrid' || picked === 'keyword') setMode(picked)
              }}
            >
              {SEARCH_MODES.map((item) => (
                <ToggleGroupItem key={item} value={item} disabled={busyNow}>
                  {t(`searchPanel.mode.${item}`)}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </div>

          <Field>
            <FieldLabel htmlFor={`${idBase}-folder`}>{t('searchPanel.folderLabel')}</FieldLabel>
            <Input
              id={`${idBase}-folder`}
              type="text"
              value={folder}
              disabled={busyNow}
              placeholder={t('searchPanel.folderPlaceholder')}
              onChange={(event: React.ChangeEvent<HTMLInputElement>) => setFolder(event.target.value)}
            />
          </Field>

          <div className="kb-sp-field">
            <span className="kb-sp-label" id={`${idBase}-kind-label`}>
              {t('searchPanel.kindLabel')}
            </span>
            <Select
              value={kindFilter}
              disabled={busyNow}
              onValueChange={(value: unknown) => setKindFilter(parseKind(value))}
            >
              <SelectTrigger
                size="sm"
                className="kb-sp-kind-select"
                aria-label={t('searchPanel.kindLabel')}
              >
                <SelectValue>
                  {kindFilter === 'all' ? t('searchPanel.kindAny') : t(`kind.${kindFilter}`)}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem value="all">{t('searchPanel.kindAny')}</SelectItem>
                  {KIND_FILTERS.map((kind) => (
                    <SelectItem key={kind} value={kind}>
                      {t(`kind.${kind}`)}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>

          <Field>
            <FieldLabel htmlFor={`${idBase}-tags`}>{t('searchPanel.tagsLabel')}</FieldLabel>
            <Input
              id={`${idBase}-tags`}
              type="text"
              value={tagsInput}
              disabled={busyNow}
              placeholder={t('searchPanel.tagsPlaceholder')}
              aria-describedby={`${idBase}-tags-hint`}
              onChange={(event: React.ChangeEvent<HTMLInputElement>) => setTagsInput(event.target.value)}
            />
            <p className="kb-engine-hint" id={`${idBase}-tags-hint`}>
              {t('searchPanel.tagsHint')}
            </p>
          </Field>

          <Field>
            <FieldLabel htmlFor={`${idBase}-asof`}>{t('searchPanel.asOfLabel')}</FieldLabel>
            <Input
              id={`${idBase}-asof`}
              type="date"
              value={asOfDate}
              disabled={busyNow}
              aria-describedby={`${idBase}-asof-hint`}
              onChange={(event: React.ChangeEvent<HTMLInputElement>) => setAsOfDate(event.target.value)}
            />
            <p className="kb-engine-hint" id={`${idBase}-asof-hint`}>
              {t('searchPanel.asOfHint')}
            </p>
          </Field>
        </div>

        {formError !== undefined && (
          <p className="kb-settings-feedback kb-settings-feedback-error" role="alert">
            {formError}
          </p>
        )}

        <div className="kb-sp-submit-row">
          <Button type="submit" size="sm" disabled={busyNow}>
            {busy === 'search' ? (
              <IconLoader2 size={14} className="kb-spin" aria-hidden="true" />
            ) : (
              <IconSearch size={14} aria-hidden="true" />
            )}
            <span>{busy === 'search' ? t('searchPanel.searching') : t('searchPanel.search')}</span>
          </Button>
          <Button type="button" variant="outline" size="sm" disabled={busyNow} onClick={runProbe}>
            {busy === 'probe' ? (
              <IconLoader2 size={14} className="kb-spin" aria-hidden="true" />
            ) : (
              <IconSearch size={14} aria-hidden="true" />
            )}
            <span>{busy === 'probe' ? t('searchPanel.probing') : t('searchPanel.probe')}</span>
          </Button>
        </div>
      </form>

      {probeError !== undefined && (
        <Alert variant="destructive">
          <AlertDescription>
            {t('searchPanel.probeFailed', { message: probeError })}
          </AlertDescription>
        </Alert>
      )}

      {probe !== undefined && (
        <Card
          size="sm"
          className="kb-sp-card"
          role="region"
          aria-label={t('searchPanel.probe.title')}
        >
          <CardHeader className="kb-sp-card-head">
            <CardTitle className="kb-sp-card-title" role="heading" aria-level={3}>
              {t('searchPanel.probe.title')}
            </CardTitle>
            <div className="kb-sp-badges">
              <Badge variant={probe.matched ? 'secondary' : 'outline'}>
                {probe.matched ? t('searchPanel.probe.matched') : t('searchPanel.probe.missed')}
              </Badge>
              <Badge variant={probe.state === 'ready' ? 'outline' : 'secondary'}>
                {t(`searchPanel.probe.state.${probe.state}`)}
              </Badge>
              {probe.reason !== undefined && (
                <Badge variant="outline">{t(`searchPanel.probe.reason.${probe.reason}`)}</Badge>
              )}
            </div>
          </CardHeader>
          <CardContent>
            <dl className="kb-sp-facts">
              <div className="kb-sp-fact kb-sp-fact-wide">
                <dt>{t('searchPanel.probe.terms')}</dt>
                <dd>
                  {probe.terms.length === 0 ? (
                    <span className="kb-muted">{t('searchPanel.noTerms')}</span>
                  ) : (
                    <span className="kb-sp-chips">
                      {probe.terms.map((term, index) => (
                        <Badge key={`${term}-${index}`} variant="secondary">
                          {term}
                        </Badge>
                      ))}
                    </span>
                  )}
                </dd>
              </div>
              <div className="kb-sp-fact">
                <dt>{t('searchPanel.probe.matchedTerms')}</dt>
                <dd className="kb-num">{formatInt(probe.matchedTerms)}</dd>
              </div>
              <div className="kb-sp-fact">
                <dt>{t('searchPanel.probe.hitCount')}</dt>
                <dd className="kb-num">{formatInt(probe.hitCount)}</dd>
              </div>
              <div className="kb-sp-fact">
                <dt>{t('searchPanel.probe.score')}</dt>
                <dd className="kb-num">{formatScore(probe.score)}</dd>
              </div>
              <div className="kb-sp-fact">
                <dt>{t('searchPanel.probe.elapsed')}</dt>
                <dd className="kb-num">
                  {probeElapsedMs === undefined ? '—' : formatMs(probeElapsedMs)}
                </dd>
              </div>
            </dl>
            {probe.state === 'warming' && (
              <p className="kb-sp-note">{t('searchPanel.probe.warmingHint')}</p>
            )}
          </CardContent>
        </Card>
      )}

      {searchError !== undefined && (
        <Alert variant="destructive">
          <AlertDescription>{t('searchPanel.failed', { message: searchError })}</AlertDescription>
        </Alert>
      )}

      {result !== undefined && (
        <>
          <Card
            size="sm"
            className="kb-sp-card"
            role="region"
            aria-label={t('searchPanel.resultTitle')}
          >
            <CardHeader className="kb-sp-card-head">
              <CardTitle className="kb-sp-card-title" role="heading" aria-level={3}>
                {t('searchPanel.resultTitle')}
              </CardTitle>
              <div className="kb-sp-badges">
                <Badge variant="outline">{t(`searchPanel.mode.${result.mode}`)}</Badge>
                {result.degraded && (
                  <Badge
                    variant="outline"
                    className="kb-sp-badge-warn"
                    title={t('searchPanel.degradedHint')}
                  >
                    {t('searchPanel.degraded')}
                  </Badge>
                )}
                {rerankDegraded && (
                  <Badge
                    variant="outline"
                    className="kb-sp-badge-warn"
                    title={rerankDegradedHint}
                  >
                    {t('searchPanel.rerankDegraded')}
                  </Badge>
                )}
                <span className="kb-sp-elapsed">
                  {t('searchPanel.elapsed', {
                    ms: searchElapsedMs === undefined ? '—' : formatMs(searchElapsedMs)
                  })}
                </span>
              </div>
            </CardHeader>
            <CardContent>
              <SearchSummary result={result} />
            </CardContent>
          </Card>

          {result.diagnostics !== undefined && (
            <Card
              size="sm"
              className="kb-sp-card"
              role="region"
              aria-label={t('searchPanel.timingsTitle')}
            >
              <Collapsible
                className="kb-sp-collapsible"
                open={timingsOpen}
                onOpenChange={setTimingsOpen}
              >
                <CardHeader className="kb-sp-card-head">
                  <CardTitle className="kb-sp-card-title" role="heading" aria-level={3}>
                    {t('searchPanel.timingsTitle')}
                  </CardTitle>
                  <CardAction>
                    <CollapsibleTrigger
                      render={
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          className="kb-sp-collapse-trigger"
                          aria-label={t('searchPanel.timingsTitle')}
                        />
                      }
                    >
                      <IconChevronDown size={15} aria-hidden="true" className="kb-sp-chevron" />
                    </CollapsibleTrigger>
                  </CardAction>
                </CardHeader>
                <CollapsibleContent>
                  <CardContent>
                    <TimingBars diagnostics={result.diagnostics} />
                  </CardContent>
                </CollapsibleContent>
              </Collapsible>
            </Card>
          )}

          {result.hits.length === 0 ? (
            <Empty className="kb-sp-empty">
              <EmptyHeader>
                <EmptyTitle>{t('searchPanel.empty')}</EmptyTitle>
                <EmptyDescription>{t('searchPanel.emptyHint')}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <div className="kb-sp-hits">
              {result.hits.map((hit) => (
                <HitCard
                  key={hit.chunkId}
                  hit={hit}
                  rerankDegraded={rerankDegraded}
                  rerankDegradedHint={rerankDegradedHint}
                  {...(onOpenDoc === undefined ? {} : { onOpenDoc })}
                />
              ))}
            </div>
          )}
        </>
      )}

      {result === undefined && probe === undefined && !busyNow && probeError === undefined && searchError === undefined && (
        <p className="kb-sp-idle">{t('searchPanel.idleHint')}</p>
      )}
    </section>
  )
}
