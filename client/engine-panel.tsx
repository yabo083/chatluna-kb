import * as React from 'react'
import {
  Alert,
  AlertDescription,
  AlertTitle,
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
  Progress,
  RadioGroup,
  RadioGroupItem,
  Separator,
  Switch
} from '@chatluna/ui-kit'
import { toast, useTranslate } from '@chatluna/ui-client/client'
import { IconCheck, IconChevronDown, IconChevronRight, IconLoader2, IconRefresh } from '@tabler/icons-react'
import { fetchKbJobs, fetchKbMetrics, rebuildKbVectors, updateKb } from './api.ts'
import { COLORWAYS, parseColorway } from './colorways.ts'
import type { ColorwayId } from './colorways.ts'
import { formatBytes, formatInt, formatTime } from './format.ts'
import { friendlyErrorMessage, friendlyTextOr } from './friendly-error.ts'
import { isActiveJobEntry, useKbJobTracker } from './kb-job.ts'
import { KbJobProgressPanel } from './kb-job-progress.tsx'
import { KbSettingsPanel } from './kb-settings-panel.tsx'
import { rerankReasonLabel } from './rerank-reasons.ts'
import type {
  KbEngineView,
  KbJobView,
  KbKbStatsView,
  KbMetricsRerankerView,
  KbMetricsView,
  KbRerankSnapshotView,
  KbVectorNamespaceMetricsEntry
} from './types.ts'

type Translate = (key: string, params?: Record<string, unknown>) => string

function exactStateLabel(exact: boolean | null, configured: boolean, t: Translate): string {
  if (exact === true) return t('engine.exactOn')
  if (exact === false) return t('engine.exactOff')
  return configured ? t('engine.exactRequested') : t('engine.exactUnverified')
}

function isKbCompatible(kb: KbKbStatsView): boolean {
  if (kb.embeddingCompatibleWithActiveEngine === true) return true
  const expected = kb.expectedEmbeddingModel
  return (
    kb.embeddingCompatibleWithActiveEngine !== false &&
    typeof expected === 'string' &&
    expected !== '' &&
    kb.embeddingModel === expected
  )
}

function ColorwayCard({
  colorway,
  onColorwayChange
}: {
  colorway: ColorwayId
  onColorwayChange(colorway: ColorwayId): void
}) {
  const t = useTranslate('kb')
  return (
    <Card className="kb-engine-card kb-settings-card">
      <CardHeader className="kb-engine-card-head">
        <CardTitle className="kb-engine-card-title" role="heading" aria-level={2}>
          {t('settings.appearanceTitle')}
        </CardTitle>
      </CardHeader>
      <div className="kb-colorway-head">
        <h3 className="kb-settings-dev-title">{t('settings.colorway')}</h3>
        <p className="kb-settings-dev-hint">{t('settings.colorwayHint')}</p>
      </div>
      <RadioGroup
        className="kb-colorway-grid"
        value={colorway}
        onValueChange={(value) => onColorwayChange(parseColorway(value))}
        aria-label={t('settings.colorway')}
      >
        {COLORWAYS.map((preset) => {
          const selected = preset.id === colorway
          return (
            <label
              key={preset.id}
              className="kb-colorway-option"
              data-kb-colorway={preset.id}
            >
              <RadioGroupItem value={preset.id} aria-label={t(preset.labelKey)} />
              <span className="kb-colorway-name">
                <span className="kb-colorway-swatch" aria-hidden="true">
                  <span className="kb-colorway-dot kb-colorway-dot--link" />
                  <span className="kb-colorway-dot kb-colorway-dot--tag-1" />
                  <span className="kb-colorway-dot kb-colorway-dot--tag-2" />
                  <span className="kb-colorway-dot kb-colorway-dot--tag-3" />
                </span>
                <span>{t(preset.labelKey)}</span>
                {selected && <IconCheck size={14} className="kb-colorway-check" aria-hidden="true" />}
              </span>
            </label>
          )
        })}
      </RadioGroup>
      <p className="kb-engine-hint">{t('settings.appearanceImmediate')}</p>
    </Card>
  )
}

const MAX_FAILED_DOCS_SHOWN = 50

interface FailedDocRow {
  key: string
  docId: string
  title: string
  reason: string
  jobLabel: string
}

interface QueueFact {
  label: string
  value: number
}

interface QueueCardData {
  key: string
  title: string
  facts: readonly QueueFact[]
}

function rerankerSnapshotOf(reranker: KbMetricsRerankerView): KbRerankSnapshotView | undefined {
  return 'state' in reranker ? reranker : undefined
}

function eg2OnlineLabel(online: boolean | null, t: Translate): string {
  if (online === true) return t('settings.eg2.state.online')
  if (online === false) return t('settings.eg2.state.offline')
  return t('settings.eg2.state.unknown')
}

function QueueCard({ title, facts }: { title: string; facts: readonly QueueFact[] }) {
  return (
    <Card className="kb-metrics-queue" size="sm">
      <CardHeader>
        <CardTitle className="kb-metrics-queue-title" role="heading" aria-level={4}>
          {title}
        </CardTitle>
      </CardHeader>
      <CardContent>
        <dl className="kb-metrics-queue-facts">
          {facts.map((fact) => (
            <div key={fact.label}>
              <dt>{fact.label}</dt>
              <dd className="kb-num">{formatInt(fact.value)}</dd>
            </div>
          ))}
        </dl>
      </CardContent>
    </Card>
  )
}

function ratioPercent(value: number, max: number): number | null {
  if (!Number.isFinite(value) || !Number.isFinite(max) || max <= 0) return null
  return Math.max(0, Math.min(100, (value / max) * 100))
}

function DiagnosticRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="kb-engine-row">
      <span className="kb-engine-key">{label}</span>
      <span className="kb-engine-value">{value}</span>
    </div>
  )
}

function DeveloperDiagnosticsCard({
  engine,
  error,
  kbs,
  overviewLoading,
  overviewError,
  onRefresh,
  onOpenKb
}: {
  engine: KbEngineView | undefined
  error: string | undefined
  kbs: readonly KbKbStatsView[]
  overviewLoading: boolean
  overviewError: string | undefined
  onRefresh(): void
  onOpenKb(kbId: string): void
}) {
  const t = useTranslate('kb')
  const [metrics, setMetrics] = React.useState<KbMetricsView>()
  const [jobs, setJobs] = React.useState<readonly KbJobView[]>([])
  const [metricsError, setMetricsError] = React.useState<{ reason: unknown }>()
  const [jobsError, setJobsError] = React.useState<{ reason: unknown }>()
  const [loading, setLoading] = React.useState(true)
  const [tick, setTick] = React.useState(0)
  const [showQueues, setShowQueues] = React.useState(false)

  const refreshAll = React.useCallback(() => {
    onRefresh()
    setTick((value) => value + 1)
  }, [onRefresh])

  React.useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    Promise.allSettled([
      fetchKbMetrics({ signal: controller.signal }),
      fetchKbJobs({}, { signal: controller.signal })
    ]).then((results) => {
      if (controller.signal.aborted) return
      const metricsResult = results[0]
      const jobsResult = results[1]
      if (metricsResult.status === 'fulfilled') {
        setMetrics(metricsResult.value)
        setMetricsError(undefined)
      } else {
        setMetricsError({ reason: metricsResult.reason })
      }
      if (jobsResult.status === 'fulfilled') {
        setJobs(jobsResult.value)
        setJobsError(undefined)
      } else {
        setJobsError({ reason: jobsResult.reason })
      }
      setLoading(false)
    })
    return () => controller.abort()
  }, [tick])

  const jobTracker = useKbJobTracker({
    formatError: (reason: unknown) => friendlyErrorMessage(reason, t),
    onSettled: (_key: string, job: KbJobView) => {
      if (job.status === 'completed') toast.success(t(`jobs.completed.${job.kind}`))
      else if (job.status === 'failed') toast.error(friendlyTextOr(job.error, t, t('jobs.failed')))
      else toast.info(t('jobs.cancelled'))
      refreshAll()
    }
  })

  const handleRebuild = (kb: KbKbStatsView, compatible: boolean) => {
    const entry = jobTracker.entries[kb.kbId]
    if (isActiveJobEntry(entry)) return
    const expected =
      typeof kb.expectedEmbeddingModel === 'string' && kb.expectedEmbeddingModel !== ''
        ? kb.expectedEmbeddingModel
        : engine?.defaultKbEmbeddingModel ?? ''
    jobTracker
      .start(kb.kbId, 'rebuild_vectors', async () => {
        if (!compatible && expected !== '') {
          await updateKb(kb.kbId, {
            embeddingModel: expected,
            ...(engine !== undefined && engine.activeEmbeddingDim > 0
              ? { embeddingDim: engine.activeEmbeddingDim }
              : {})
          })
        }
        return rebuildKbVectors(kb.kbId)
      })
      .then(() => {
        refreshAll()
      })
  }

  const metricsErrorText = React.useMemo(
    () => (metricsError === undefined ? undefined : friendlyErrorMessage(metricsError.reason, t)),
    [metricsError, t]
  )
  const jobsErrorText = React.useMemo(
    () => (jobsError === undefined ? undefined : friendlyErrorMessage(jobsError.reason, t)),
    [jobsError, t]
  )

  const failedRows = React.useMemo<readonly FailedDocRow[]>(() => {
    const rows: FailedDocRow[] = []
    for (const job of jobs) {
      const items = job.failedItems ?? []
      if (items.length === 0) continue
      const jobLabel = job.title.trim() !== '' ? job.title : t(`jobs.kind.${job.kind}`)
      for (const item of items) {
        const rawTitle = typeof item.title === 'string' ? item.title.trim() : ''
        const rawReason = item.reason.trim()
        rows.push({
          key: `${job.id}:${item.docId}:${rows.length}`,
          docId: item.docId,
          title: rawTitle === '' ? item.docId : rawTitle,
          reason:
            rawReason === ''
              ? t('metrics.failedItems.unknownReason')
              : friendlyTextOr(rawReason, t, rawReason),
          jobLabel
        })
      }
    }
    return rows
  }, [jobs, t])

  const nsByKbId = React.useMemo(() => {
    const map = new Map<string, KbVectorNamespaceMetricsEntry>()
    for (const ns of metrics?.vectorEngine?.namespaces ?? []) map.set(ns.kbId, ns)
    return map
  }, [metrics])

  const kbNameOf = (kbId: string): string => {
    const kb = kbs.find((item) => item.kbId === kbId)
    return kb === undefined || kb.name === '' ? kbId : kb.name
  }

  const snapshot = metrics === undefined ? undefined : rerankerSnapshotOf(metrics.reranker)
  const rerankerAlert =
    snapshot !== undefined &&
    (snapshot.state !== 'CLOSED' ||
      snapshot.failures > 0 ||
      snapshot.backoffLevel > 0 ||
      snapshot.probeInFlight)
  const rerankerLastReason =
    snapshot === undefined
      ? undefined
      : rerankReasonLabel(snapshot.lastReason, 'metrics.reranker.reason', t)

  const queuesBusy =
    metrics !== undefined &&
    (metrics.queues.parserPool.active > 0 ||
      metrics.queues.parserPool.pending > 0 ||
      metrics.queues.vectorSync.activeCount > 0 ||
      metrics.queues.vectorSync.pendingCount > 0 ||
      metrics.queues.transcribe.activeCount > 0 ||
      metrics.queues.transcribe.pendingCount > 0 ||
      metrics.queues.multimodalDirect.activeCount > 0 ||
      metrics.queues.multimodalDirect.pendingCount > 0 ||
      metrics.queues.enrich.activeCount > 0 ||
      metrics.queues.enrich.pendingCount > 0)
  const queueHistoryIssues =
    metrics !== undefined &&
    (metrics.queues.vectorSync.failedCount > 0 || metrics.queues.vectorSync.droppedCount > 0)

  const queueCards: readonly QueueCardData[] =
    metrics === undefined
      ? []
      : [
          {
            key: 'parserPool',
            title: t('metrics.queue.parserPool'),
            facts: [
              { label: t('metrics.queue.workers'), value: metrics.queues.parserPool.workers },
              { label: t('metrics.queue.active'), value: metrics.queues.parserPool.active },
              { label: t('metrics.queue.pending'), value: metrics.queues.parserPool.pending }
            ]
          },
          {
            key: 'vectorSync',
            title: t('metrics.queue.vectorSync'),
            facts: [
              { label: t('metrics.queue.active'), value: metrics.queues.vectorSync.activeCount },
              { label: t('metrics.queue.pending'), value: metrics.queues.vectorSync.pendingCount },
              { label: t('metrics.queue.completed'), value: metrics.queues.vectorSync.completedCount },
              { label: t('metrics.queue.failed'), value: metrics.queues.vectorSync.failedCount },
              { label: t('metrics.queue.dropped'), value: metrics.queues.vectorSync.droppedCount }
            ]
          },
          {
            key: 'transcribe',
            title: t('metrics.queue.transcribe'),
            facts: [
              { label: t('metrics.queue.active'), value: metrics.queues.transcribe.activeCount },
              { label: t('metrics.queue.pending'), value: metrics.queues.transcribe.pendingCount }
            ]
          },
          {
            key: 'multimodalDirect',
            title: t('metrics.queue.multimodalDirect'),
            facts: [
              { label: t('metrics.queue.active'), value: metrics.queues.multimodalDirect.activeCount },
              { label: t('metrics.queue.pending'), value: metrics.queues.multimodalDirect.pendingCount }
            ]
          },
          {
            key: 'enrich',
            title: t('metrics.queue.enrich'),
            facts: [
              { label: t('metrics.queue.active'), value: metrics.queues.enrich.activeCount },
              { label: t('metrics.queue.pending'), value: metrics.queues.enrich.pendingCount }
            ]
          }
        ]

  const showBm25Section =
    metrics !== undefined &&
    (metrics.vectorEngine?.fulltextMode !== 'native' ||
      metrics.bm25Cache.cachedKbs > 0 ||
      metrics.bm25Cache.entries.length > 0)

  const shownFailedRows = failedRows.slice(0, MAX_FAILED_DOCS_SHOWN)
  const hiddenFailedCount = failedRows.length - shownFailedRows.length
  const showFailedSection = jobsErrorText !== undefined || shownFailedRows.length > 0

  const activeEg2 = engine !== undefined && engine.activeEngine === 'eg2'
  const compatibleLabel = activeEg2
    ? t('settings.kbStatus.compatibleEg2', { dim: engine !== undefined ? engine.activeEmbeddingDim : 0 })
    : t('settings.kbStatus.compatible')

  const vectorBackend = metrics?.vectorEngine?.backend ?? engine?.vectorBackend ?? null

  return (
    <Card className="kb-engine-card kb-settings-card kb-metrics-card">
      <CardHeader className="kb-engine-card-head">
        <CardTitle className="kb-engine-card-title" role="heading" aria-level={2}>
          {t('settings.diagnosticsTitle')}
        </CardTitle>
        <CardAction>
          <Button type="button" variant="outline" size="sm" onClick={refreshAll}>
            {loading ? (
              <IconLoader2 size={14} className="kb-spin" aria-hidden="true" />
            ) : (
              <IconRefresh size={14} aria-hidden="true" />
            )}
            <span>{loading ? t('metrics.refreshing') : t('actions.refresh')}</span>
          </Button>
        </CardAction>
      </CardHeader>

      {loading &&
        engine === undefined &&
        metrics === undefined &&
        error === undefined &&
        metricsErrorText === undefined && <p className="kb-muted">{t('common.loading')}</p>}

      {error !== undefined && (
        <Alert variant="destructive">
          <AlertTitle>{t('common.error')}</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {metricsErrorText !== undefined && (
        <Alert variant="destructive">
          <AlertDescription>{t('metrics.loadFailed', { message: metricsErrorText })}</AlertDescription>
        </Alert>
      )}
      {overviewError !== undefined && (
        <Alert variant="destructive">
          <AlertDescription>{overviewError}</AlertDescription>
        </Alert>
      )}

      {(engine !== undefined || metrics !== undefined) && (
        <div className="kb-engine-section">
          <dl className="kb-metrics-facts">
            <div>
              <dt>{t('engine.vectorBackend')}</dt>
              <dd>
                {vectorBackend === null ? t('engine.noVectorBackend') : <code>{vectorBackend}</code>}
              </dd>
            </div>
            {metrics?.vectorEngine !== undefined && (
              <div>
                <dt>{t('metrics.vectorEngine.fulltextMode')}</dt>
                <dd>
                  <Badge variant={metrics.vectorEngine.fulltextMode === 'native' ? 'secondary' : 'outline'}>
                    {t(`metrics.vectorEngine.fulltextMode.${metrics.vectorEngine.fulltextMode}`)}
                  </Badge>
                </dd>
              </div>
            )}
            {metrics?.vectorEngine !== undefined && (
              <div>
                <dt>{t('metrics.vectorEngine.structuredFilter')}</dt>
                <dd>
                  <Badge variant={metrics.vectorEngine.structuredFilter ? 'secondary' : 'outline'}>
                    {metrics.vectorEngine.structuredFilter
                      ? t('metrics.vectorEngine.enabled')
                      : t('metrics.vectorEngine.fallback')}
                  </Badge>
                </dd>
              </div>
            )}
            {engine !== undefined && (
              <div>
                <dt>{t('engine.exact')}</dt>
                <dd>
                  <Badge variant={engine.exact === true ? 'secondary' : 'outline'}>
                    {exactStateLabel(engine.exact, engine.exactConfigured, t)}
                  </Badge>
                </dd>
              </div>
            )}
            <div>
              <dt>{t('engine.rerank')}</dt>
              <dd>
                {snapshot === undefined ? (
                  <Badge variant="outline">
                    {engine?.rerankEnabled ? t('engine.enabled') : t('metrics.reranker.disabled')}
                  </Badge>
                ) : (
                  <Badge variant={snapshot.state === 'CLOSED' ? 'secondary' : 'destructive'}>
                    {t(`metrics.reranker.state.${snapshot.state}`)}
                  </Badge>
                )}
              </dd>
            </div>
            {engine !== undefined && (
              <div>
                <dt>{t('engine.worker')}</dt>
                <dd className="kb-num">{formatInt(engine.workerConcurrency)}</dd>
              </div>
            )}
          </dl>

          {engine !== undefined && (
            <p className="kb-engine-hint kb-diag-runtime-meta">
              {engine.activeEmbeddingModel !== '' && (
                <span>
                  <code>{engine.activeEmbeddingModel}</code>
                  {engine.activeEmbeddingDim > 0 &&
                    ` (${t('engine.kpi.dimValue', { dim: engine.activeEmbeddingDim })})`}
                  {' · '}
                </span>
              )}
              <span>
                {t('engine.toolPrefix')} <code>{engine.toolPrefix}read</code> /{' '}
                <code>{engine.toolPrefix}write</code> / <code>{engine.toolPrefix}manage</code>
              </span>
              {engine.rerankModel !== '' && (
                <span>
                  {' · '}
                  {t('engine.rerank')} <code>{engine.rerankModel}</code>
                </span>
              )}
              {!engine.migration.available && (
                <span>
                  {' · '}
                  {t('engine.migration')}: {t('engine.unavailable')}
                </span>
              )}
            </p>
          )}

          {rerankerAlert && snapshot !== undefined && (
            <Card className="kb-diag-rerank-alert" size="sm" role="status">
              <CardHeader>
                <CardTitle className="kb-metrics-section-title" role="heading" aria-level={3}>
                  {t('metrics.section.reranker')}
                </CardTitle>
              </CardHeader>
              <CardContent>
                <span className="kb-diag-rerank-facts kb-num">
                  {t('metrics.reranker.failures')} {formatInt(snapshot.failures)}
                  {' · '}
                  {t('metrics.reranker.backoffLevel')} {formatInt(snapshot.backoffLevel)}
                  {' · '}
                  {t('metrics.reranker.inFlight')} {formatInt(snapshot.inFlight)}
                  {snapshot.probeInFlight ? ` (${t('metrics.reranker.probeInFlight')})` : ''}
                  {snapshot.openedUntil > 0
                    ? ` · ${t('metrics.reranker.openedUntil')} ${formatTime(snapshot.openedUntil)}`
                    : ''}
                  {rerankerLastReason !== undefined ? ` · ${rerankerLastReason}` : ''}
                </span>
              </CardContent>
            </Card>
          )}
        </div>
      )}

      {metrics !== undefined && metrics.eg2.enabled && (
        <Card size="sm">
          <CardHeader className="kb-diag-subhead">
            <CardTitle className="kb-metrics-section-title" role="heading" aria-level={3}>
              {t('metrics.section.eg2')}
            </CardTitle>
            <Badge variant="outline">
              {t(
                metrics.eg2.topology === 'single'
                  ? 'settings.topology.singleShort'
                  : 'settings.topology.dualShort'
              )}
            </Badge>
          </CardHeader>
          <CardContent className="kb-engine-rows">
            {metrics.eg2.topology === 'single' ? (
              <DiagnosticRow
                label={t('metrics.eg2.singleNode')}
                value={
                  <span>
                    <Badge variant={metrics.eg2.nodeA.online === true ? 'secondary' : 'outline'}>
                      {eg2OnlineLabel(metrics.eg2.nodeA.online, t)}
                    </Badge>{' '}
                    <span className="kb-num">
                      {metrics.eg2.nodeA.latencyMs === null
                        ? '—'
                        : t('settings.eg2.latencyMs', { value: Math.round(metrics.eg2.nodeA.latencyMs) })}
                    </span>
                  </span>
                }
              />
            ) : (
              <>
                <DiagnosticRow
                  label={t('metrics.eg2.nodeA')}
                  value={
                    <span>
                      <Badge variant={metrics.eg2.nodeA.online === true ? 'secondary' : 'outline'}>
                        {eg2OnlineLabel(metrics.eg2.nodeA.online, t)}
                      </Badge>{' '}
                      <span className="kb-num">
                        {metrics.eg2.nodeA.latencyMs === null
                          ? '—'
                          : t('settings.eg2.latencyMs', { value: Math.round(metrics.eg2.nodeA.latencyMs) })}
                      </span>
                    </span>
                  }
                />
                <DiagnosticRow
                  label={t('metrics.eg2.nodeB')}
                  value={
                    <span>
                      <Badge variant={metrics.eg2.nodeB.online === true ? 'secondary' : 'outline'}>
                        {eg2OnlineLabel(metrics.eg2.nodeB.online, t)}
                      </Badge>{' '}
                      <span className="kb-num">
                        {metrics.eg2.nodeB.latencyMs === null
                          ? '—'
                          : t('settings.eg2.latencyMs', { value: Math.round(metrics.eg2.nodeB.latencyMs) })}
                      </span>
                      {metrics.eg2.nodeB.cooldownRemainingMs > 0 && (
                        <>
                          {' · '}
                          <span className="kb-num">
                            {t('metrics.eg2.cooldownRemaining', {
                              seconds: Math.ceil(metrics.eg2.nodeB.cooldownRemainingMs / 1000)
                            })}
                          </span>
                        </>
                      )}
                    </span>
                  }
                />
              </>
            )}
          </CardContent>
        </Card>
      )}

      <div className="kb-engine-section">
        <div className="kb-diag-subhead">
          <h3 className="kb-metrics-section-title">{t('settings.kbStatus.title')}</h3>
          <span className="kb-muted kb-num">
            {t('list.summary.kbs')} {formatInt(kbs.length)}
          </span>
        </div>

        {overviewLoading && kbs.length === 0 && <p className="kb-muted">{t('common.loading')}</p>}

        {!overviewLoading && overviewError === undefined && kbs.length === 0 && (
          <Empty className="py-8">
            <EmptyHeader>
              <EmptyTitle>{t('list.emptyTitle')}</EmptyTitle>
              <EmptyDescription>{t('list.emptyHint')}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}

        {kbs.length > 0 && (
          <div className="kb-kb-status-list">
            {kbs.map((kb) => {
              const compatible = isKbCompatible(kb)
              const expected =
                typeof kb.expectedEmbeddingModel === 'string' && kb.expectedEmbeddingModel !== ''
                  ? kb.expectedEmbeddingModel
                  : engine?.defaultKbEmbeddingModel ?? ''
              const entry = jobTracker.entries[kb.kbId]
              const jobBusy = isActiveJobEntry(entry)
              const badgeTone = compatible ? 'success' : 'warning'
              const ns = nsByKbId.get(kb.kbId)
              const vecUnindexed = ns !== undefined && ns.vectorCount === 0 && ns.dbChunks > 0
              const hasVectorDrift = ns !== undefined && !vecUnindexed && ns.drift !== 0
              const hasFulltextDrift =
                ns !== undefined && ns.fulltextDrift !== null && ns.fulltextDrift !== 0
              const hasDrift = hasVectorDrift || hasFulltextDrift
              const totalDisk = ns === undefined ? 0 : (ns.vectorBytes ?? 0) + (ns.fulltextBytes ?? 0)
              const modeLabel =
                ns?.mode === 'exact'
                  ? t('metrics.vectorEngine.mode.exact')
                  : ns?.mode === 'ivf'
                    ? t('metrics.vectorEngine.mode.ivf')
                    : (ns?.mode ?? '—')

              return (
                <Card
                  key={kb.kbId}
                  className="kb-kb-status-row"
                  data-compatible={compatible ? 'true' : 'false'}
                  size="sm"
                >
                  <CardHeader className="kb-kb-status-head">
                    <CardTitle className="kb-kb-status-name" title={kb.name}>
                      {kb.name}
                    </CardTitle>
                    <Badge
                      variant={compatible ? 'secondary' : 'outline'}
                      className="kb-kb-status-badge"
                      data-tone={badgeTone}
                      role="status"
                    >
                      <span className="kb-status-dot" data-tone={badgeTone} aria-hidden="true" />
                      <span>{compatible ? compatibleLabel : t('settings.kbStatus.incompatible')}</span>
                    </Badge>
                    {ns !== undefined && (
                      <Badge variant={hasDrift ? 'destructive' : vecUnindexed ? 'outline' : 'secondary'}>
                        {hasDrift
                          ? t('metrics.vectorEngine.drift', {
                              vec: ns.drift > 0 ? `+${ns.drift}` : String(ns.drift),
                              ft:
                                ns.fulltextDrift === null
                                  ? '—'
                                  : ns.fulltextDrift > 0
                                    ? `+${ns.fulltextDrift}`
                                    : String(ns.fulltextDrift)
                            })
                          : vecUnindexed
                            ? t('metrics.vectorEngine.unvectorized')
                            : t('metrics.vectorEngine.synced')}
                      </Badge>
                    )}
                    <div className="kb-kb-status-head-actions">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => onOpenKb(kb.kbId)}
                      >
                        {t('engine.openKb')}
                      </Button>
                      <Button
                        type="button"
                        variant={compatible ? 'outline' : 'default'}
                        size="sm"
                        disabled={jobBusy}
                        aria-label={`${compatible ? t('settings.kbStatus.rebuild') : t('settings.kbStatus.rebuildWithFix')} · ${kb.name}`}
                        onClick={() => handleRebuild(kb, compatible)}
                      >
                        {jobBusy ? (
                          <IconLoader2 size={14} className="kb-spin" aria-hidden="true" />
                        ) : (
                          <IconRefresh size={14} aria-hidden="true" />
                        )}
                        <span>
                          {jobBusy
                            ? t('settings.kbStatus.rebuilding')
                            : compatible
                              ? t('settings.kbStatus.rebuild')
                              : t('settings.kbStatus.rebuildWithFix')}
                        </span>
                      </Button>
                    </div>
                  </CardHeader>
                  <Separator />
                  <CardContent className="kb-kb-status-meta kb-num">
                    <span>
                      {ns !== undefined
                        ? t('metrics.kbUnifiedFacts', {
                            docs: formatInt(kb.docCount),
                            chunks: formatInt(ns.dbChunks),
                            vectors: formatInt(ns.vectorCount),
                            fulltext: ns.fulltextCount === null ? '—' : formatInt(ns.fulltextCount),
                            mode: modeLabel,
                            disk: totalDisk > 0 ? formatBytes(totalDisk) : '—'
                          })
                        : t('metrics.kbBasicFacts', {
                            docs: formatInt(kb.docCount),
                            vectors: formatInt(kb.vectorCount)
                          })}
                    </span>
                    <span className="kb-kb-status-model">
                      <code>{kb.embeddingModel === '' ? t('engine.unset') : kb.embeddingModel}</code>
                      {kb.embeddingDim > 0 && ` · ${t('engine.kpi.dimValue', { dim: kb.embeddingDim })}`}
                    </span>
                  </CardContent>
                  {!compatible && expected !== '' && (
                    <p className="kb-engine-hint">
                      {t('settings.kbStatus.incompatibleHint', { expected })}
                    </p>
                  )}
                  {entry !== undefined && (
                    <KbJobProgressPanel
                      entry={entry}
                      onCancel={() => {
                        jobTracker.cancel(kb.kbId)
                      }}
                      onDismiss={() => jobTracker.dismiss(kb.kbId)}
                    />
                  )}
                </Card>
              )
            })}
          </div>
        )}
      </div>

      {metrics !== undefined && (
        <Collapsible
          className="kb-engine-section"
          open={queuesBusy || showQueues}
          onOpenChange={(next) => setShowQueues(next)}
        >
          <div className="kb-diag-subhead">
            <div className="kb-diag-inline-row">
              <h3 className="kb-metrics-section-title">{t('metrics.section.queues')}</h3>
              {!queuesBusy && <Badge variant="secondary">{t('metrics.queues.allIdle')}</Badge>}
              {!queuesBusy && queueHistoryIssues && (
                <Badge variant="outline">
                  {t('metrics.queue.failed')} {formatInt(metrics.queues.vectorSync.failedCount)} /{' '}
                  {t('metrics.queue.dropped')} {formatInt(metrics.queues.vectorSync.droppedCount)}
                </Badge>
              )}
            </div>
            {!queuesBusy && (
              <CollapsibleTrigger render={<Button type="button" variant="ghost" size="sm" />}>
                {showQueues ? (
                  <IconChevronDown size={14} aria-hidden="true" />
                ) : (
                  <IconChevronRight size={14} aria-hidden="true" />
                )}
                <span>{showQueues ? t('metrics.queues.collapse') : t('metrics.queues.expand')}</span>
              </CollapsibleTrigger>
            )}
          </div>
          <CollapsibleContent className="kb-metrics-queues">
            {queueCards.map((card) => (
              <QueueCard key={card.key} title={card.title} facts={card.facts} />
            ))}
          </CollapsibleContent>
        </Collapsible>
      )}

      {showBm25Section && metrics !== undefined && (
        <Card size="sm">
          <CardHeader>
            <CardTitle className="kb-metrics-section-title" role="heading" aria-level={3}>
              {t('metrics.section.bm25')}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <dl className="kb-metrics-facts">
              <div>
                <dt>{t('metrics.bm25.cached')}</dt>
                <dd className="kb-num">
                  {t('metrics.bm25.cachedValue', {
                    cached: formatInt(metrics.bm25Cache.cachedKbs),
                    max: formatInt(metrics.bm25Cache.maxCachedKbs)
                  })}
                  <Progress
                    value={ratioPercent(metrics.bm25Cache.cachedKbs, metrics.bm25Cache.maxCachedKbs)}
                    aria-label={t('metrics.bm25.cached')}
                  />
                </dd>
              </div>
              <div>
                <dt>{t('metrics.bm25.chunks')}</dt>
                <dd className="kb-num">
                  {t('metrics.bm25.chunksValue', {
                    chunks: formatInt(metrics.bm25Cache.totalChunks),
                    max: formatInt(metrics.bm25Cache.maxTotalChunks)
                  })}
                  <Progress
                    value={ratioPercent(metrics.bm25Cache.totalChunks, metrics.bm25Cache.maxTotalChunks)}
                    aria-label={t('metrics.bm25.chunks')}
                  />
                </dd>
              </div>
              <div>
                <dt>{t('metrics.bm25.hits')}</dt>
                <dd className="kb-num">{formatInt(metrics.bm25Cache.hits)}</dd>
              </div>
              <div>
                <dt>{t('metrics.bm25.misses')}</dt>
                <dd className="kb-num">{formatInt(metrics.bm25Cache.misses)}</dd>
              </div>
              <div>
                <dt>{t('metrics.bm25.evictions')}</dt>
                <dd className="kb-num">{formatInt(metrics.bm25Cache.evictions)}</dd>
              </div>
            </dl>
            {metrics.bm25Cache.entries.length === 0 ? (
              <Empty>
                <EmptyHeader>
                  <EmptyDescription>{t('metrics.bm25.empty')}</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <ul className="kb-metrics-cache-list">
                {metrics.bm25Cache.entries.map((entry) => (
                  <li key={entry.kbId} className="kb-metrics-cache-item">
                    <span className="kb-metrics-cache-name" title={kbNameOf(entry.kbId)}>
                      {kbNameOf(entry.kbId)}
                    </span>
                    <span className="kb-metrics-cache-facts kb-num">
                      {t('metrics.bm25.entryFacts', {
                        docs: formatInt(entry.docCount),
                        chunks: formatInt(entry.chunkCount),
                        terms: formatInt(entry.termCount),
                        ms: Math.round(entry.lastBuildMs)
                      })}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      )}

      {showFailedSection && (
        <div className="kb-engine-section">
          <h3 className="kb-metrics-section-title">{t('metrics.section.failedItems')}</h3>
          {jobsErrorText !== undefined ? (
            <Alert variant="destructive">
              <AlertDescription>{t('metrics.failedItems.loadFailed', { message: jobsErrorText })}</AlertDescription>
            </Alert>
          ) : (
            <>
              <ul className="kb-metrics-failed-list">
                {shownFailedRows.map((row) => (
                  <li key={row.key} className="kb-metrics-failed-item">
                    <div className="kb-metrics-failed-head">
                      <span className="kb-metrics-failed-title" title={row.title}>
                        {row.title}
                      </span>
                      <span className="kb-metrics-failed-job">{row.jobLabel}</span>
                    </div>
                    <p className="kb-metrics-failed-reason">{row.reason}</p>
                  </li>
                ))}
              </ul>
              {hiddenFailedCount > 0 && (
                <p className="kb-engine-hint">
                  {t('metrics.failedItems.more', { count: formatInt(hiddenFailedCount) })}
                </p>
              )}
            </>
          )}
        </div>
      )}
    </Card>
  )
}

export function SettingsPanel({
  engine,
  error,
  kbs,
  overviewLoading,
  overviewError,
  devMode,
  colorway,
  onDevModeChange,
  onColorwayChange,
  onRefresh,
  onOpenKb
}: {
  engine: KbEngineView | undefined
  error: string | undefined
  kbs: readonly KbKbStatsView[]
  overviewLoading: boolean
  overviewError: string | undefined
  devMode: boolean
  colorway: ColorwayId
  onDevModeChange(devMode: boolean): void
  onColorwayChange(colorway: ColorwayId): void
  onRefresh(): void
  onOpenKb(kbId: string): void
}) {
  const t = useTranslate('kb')
  const requestRebuild = () => {
    onDevModeChange(true)
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        const target = document.querySelector('.kb-kb-status-list')
        target?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      })
    })
  }
  return (
    <div className="kb-pane-scroll">
      <div className="kb-engine-workbench kb-content-frame">
        <KbSettingsPanel
          engine={engine}
          engineError={error}
          devMode={devMode}
          onRefresh={onRefresh}
          onRequestRebuild={requestRebuild}
        >
          <ColorwayCard colorway={colorway} onColorwayChange={onColorwayChange} />
          <Card className="kb-engine-card kb-settings-devmode">
            <div className="kb-settings-dev-row">
              <div className="kb-settings-dev-text">
                <h2 className="kb-settings-dev-title">{t('settings.devMode')}</h2>
                <p className="kb-settings-dev-hint">{t('settings.devModeHint')}</p>
              </div>
              <Switch
                checked={devMode}
                onCheckedChange={onDevModeChange}
                aria-label={t('settings.devMode')}
              />
            </div>
          </Card>
          {devMode && (
            <DeveloperDiagnosticsCard
              engine={engine}
              error={error}
              kbs={kbs}
              overviewLoading={overviewLoading}
              overviewError={overviewError}
              onRefresh={onRefresh}
              onOpenKb={onOpenKb}
            />
          )}
        </KbSettingsPanel>
      </div>
    </div>
  )
}
