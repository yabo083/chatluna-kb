import * as React from 'react'
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Switch
} from '@chatluna/ui-kit'
import { toast, useTranslate } from '@chatluna/ui-client/client'
import { IconCheck, IconLoader2, IconRefresh } from '@tabler/icons-react'
import { fetchKbJobs, fetchKbMetrics, rebuildKbVectors, updateKb } from './api.ts'
import { COLORWAYS } from './colorways.ts'
import type { ColorwayId } from './colorways.ts'
import { formatInt, formatTime } from './format.ts'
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
  KbRerankSnapshotView
} from './types.ts'

type RoleKind = 'auto' | 'explicit' | 'unset'
type Translate = (key: string, params?: Record<string, unknown>) => string

function roleKindOf(model: string): RoleKind {
  if (model === '') return 'unset'
  if (model.startsWith('@')) return 'auto'
  return 'explicit'
}

function roleLabelOf(kind: RoleKind, t: Translate): string {
  if (kind === 'auto') return t('engine.roleAuto')
  if (kind === 'explicit') return t('engine.roleExplicit')
  return t('engine.roleUnset')
}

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
    <section className="kb-engine-card kb-settings-card">
      <div className="kb-engine-card-head">
        <h2 className="kb-engine-card-title">{t('settings.appearanceTitle')}</h2>
      </div>
      <div className="kb-colorway-head">
        <h3 className="kb-settings-dev-title">{t('settings.colorway')}</h3>
        <p className="kb-settings-dev-hint">{t('settings.colorwayHint')}</p>
      </div>
      <div className="kb-colorway-grid" role="radiogroup" aria-label={t('settings.colorway')}>
        {COLORWAYS.map((preset) => {
          const selected = preset.id === colorway
          return (
            <button
              key={preset.id}
              type="button"
              role="radio"
              aria-checked={selected}
              data-kb-colorway={preset.id}
              className="kb-colorway-option"
              onClick={() => onColorwayChange(preset.id)}
            >
              <span className="kb-colorway-swatch" aria-hidden="true">
                <span className="kb-colorway-dot kb-colorway-dot--link" />
                <span className="kb-colorway-dot kb-colorway-dot--tag-1" />
                <span className="kb-colorway-dot kb-colorway-dot--tag-2" />
                <span className="kb-colorway-dot kb-colorway-dot--tag-3" />
              </span>
              <span className="kb-colorway-name">{t(preset.labelKey)}</span>
              {selected && <IconCheck size={14} className="kb-colorway-check" aria-hidden="true" />}
            </button>
          )
        })}
      </div>
      <p className="kb-engine-hint">{t('settings.appearanceImmediate')}</p>
    </section>
  )
}

function DiagnosticRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="kb-engine-row">
      <span className="kb-engine-key">{label}</span>
      <span className="kb-engine-value">{value}</span>
    </div>
  )
}

function EngineDiagnostics({
  engine,
  error,
  onRefresh
}: {
  engine: KbEngineView | undefined
  error: string | undefined
  onRefresh(): void
}) {
  const t = useTranslate('kb')
  const rerankModel = engine?.rerankModel ?? ''
  const rerankKind = roleKindOf(rerankModel)
  const engineLoading = engine === undefined && error === undefined
  return (
    <section className="kb-engine-card kb-settings-card">
      <div className="kb-engine-card-head">
        <h2 className="kb-engine-card-title">{t('settings.diagnosticsTitle')}</h2>
        <Button type="button" variant="outline" size="sm" onClick={onRefresh}>
          <IconRefresh size={14} aria-hidden="true" />
          <span>{t('actions.refresh')}</span>
        </Button>
      </div>
      {error !== undefined && (
        <Alert variant="destructive">
          <AlertTitle>{t('common.error')}</AlertTitle>
          <AlertDescription>
            <div className="kb-banner-body">
              <span>{error}</span>
              <Button variant="outline" size="sm" onClick={onRefresh}>
                {t('actions.refresh')}
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}
      {engineLoading && <p className="kb-muted">{t('common.loading')}</p>}
      {engine !== undefined && (
        <div className="kb-engine-rows">
          <DiagnosticRow
            label={t('settings.diag.activeEngine')}
            value={
              <Badge variant={engine.activeEngine === 'eg2' ? 'secondary' : 'outline'}>
                {engine.activeEngine === 'eg2'
                  ? t('settings.diag.engine.eg2')
                  : t('settings.diag.engine.framework')}
              </Badge>
            }
          />
          <DiagnosticRow
            label={t('settings.diag.activeModel')}
            value={
              <code>{engine.activeEmbeddingModel === '' ? t('engine.unset') : engine.activeEmbeddingModel}</code>
            }
          />
          <DiagnosticRow
            label={t('engine.kpi.embeddingDim')}
            value={
              <span className="kb-num">{t('engine.kpi.dimValue', { dim: engine.activeEmbeddingDim })}</span>
            }
          />
          <DiagnosticRow
            label={t('settings.diag.frameworkEmbed')}
            value={
              <code>
                {engine.frameworkEmbedModel === null || engine.frameworkEmbedModel === ''
                  ? t('engine.unset')
                  : engine.frameworkEmbedModel}
              </code>
            }
          />
          <DiagnosticRow
            label={t('settings.diag.aligned')}
            value={
              <Badge variant={engine.frameworkEmbedAligned ? 'secondary' : 'outline'}>
                {engine.frameworkEmbedAligned ? t('settings.live.aligned') : t('settings.live.unaligned')}
              </Badge>
            }
          />
          <DiagnosticRow
            label={t('engine.vectorBackend')}
            value={
              engine.vectorBackend === null ? (
                t('engine.noVectorBackend')
              ) : (
                <code>{engine.vectorBackend}</code>
              )
            }
          />
          <DiagnosticRow
            label={t('engine.rerank')}
            value={
              <>
                <code>{rerankModel === '' ? t('engine.unset') : rerankModel}</code>{' '}
                <Badge variant={rerankKind === 'auto' ? 'secondary' : 'outline'}>
                  {roleLabelOf(rerankKind, t)}
                </Badge>{' '}
                <Badge variant={engine.rerankEnabled ? 'secondary' : 'outline'}>
                  {engine.rerankEnabled ? t('engine.enabled') : t('engine.disabled')}
                </Badge>
              </>
            }
          />
          <DiagnosticRow
            label={t('engine.exact')}
            value={
              <Badge variant={engine.exact === true ? 'secondary' : 'outline'}>
                {exactStateLabel(engine.exact, engine.exactConfigured, t)}
              </Badge>
            }
          />
          <DiagnosticRow
            label={t('engine.worker')}
            value={<span className="kb-num">{String(engine.workerConcurrency)}</span>}
          />
          <DiagnosticRow
            label={t('engine.toolPrefix')}
            value={
              <>
                <code>{engine.toolPrefix}read</code> / <code>{engine.toolPrefix}write</code> /{' '}
                <code>{engine.toolPrefix}manage</code>
              </>
            }
          />
          <DiagnosticRow
            label={t('engine.migration')}
            value={
              <Badge variant={engine.migration.available ? 'secondary' : 'destructive'}>
                {engine.migration.available ? t('engine.available') : t('engine.unavailable')}
              </Badge>
            }
          />
        </div>
      )}
    </section>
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

function QueueCard({ title, facts }: { title: string; facts: readonly QueueFact[] }) {
  return (
    <div className="kb-metrics-queue">
      <h3 className="kb-metrics-queue-title">{title}</h3>
      <dl className="kb-metrics-queue-facts">
        {facts.map((fact) => (
          <div key={fact.label}>
            <dt>{fact.label}</dt>
            <dd className="kb-num">{formatInt(fact.value)}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

function EngineMetricsCard({ kbs }: { kbs: readonly KbKbStatsView[] }) {
  const t = useTranslate('kb')
  const [metrics, setMetrics] = React.useState<KbMetricsView>()
  const [jobs, setJobs] = React.useState<readonly KbJobView[]>([])
  const [metricsError, setMetricsError] = React.useState<{ reason: unknown }>()
  const [jobsError, setJobsError] = React.useState<{ reason: unknown }>()
  const [loading, setLoading] = React.useState(true)
  const [tick, setTick] = React.useState(0)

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

  const kbNameOf = (kbId: string): string => {
    const kb = kbs.find((item) => item.kbId === kbId)
    return kb === undefined || kb.name === '' ? kbId : kb.name
  }

  const snapshot = metrics === undefined ? undefined : rerankerSnapshotOf(metrics.reranker)
  const rerankerLastReason =
    snapshot === undefined
      ? undefined
      : rerankReasonLabel(snapshot.lastReason, 'metrics.reranker.reason', t)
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

  const shownFailedRows = failedRows.slice(0, MAX_FAILED_DOCS_SHOWN)
  const hiddenFailedCount = failedRows.length - shownFailedRows.length

  return (
    <section className="kb-engine-card kb-settings-card kb-metrics-card">
      <div className="kb-engine-card-head">
        <h2 className="kb-engine-card-title">{t('metrics.title')}</h2>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={loading}
          onClick={() => setTick((value) => value + 1)}
        >
          {loading ? (
            <IconLoader2 size={14} className="kb-spin" aria-hidden="true" />
          ) : (
            <IconRefresh size={14} aria-hidden="true" />
          )}
          <span>{loading ? t('metrics.refreshing') : t('metrics.refresh')}</span>
        </Button>
      </div>
      <p className="kb-engine-hint">{t('metrics.hint')}</p>

      {metricsErrorText !== undefined && (
        <Alert variant="destructive">
          <AlertDescription>{t('metrics.loadFailed', { message: metricsErrorText })}</AlertDescription>
        </Alert>
      )}
      {loading && metrics === undefined && metricsErrorText === undefined && (
        <p className="kb-muted">{t('metrics.loading')}</p>
      )}

      {metrics !== undefined && (
        <>
          <div className="kb-engine-section">
            <h3 className="kb-metrics-section-title">{t('metrics.section.queues')}</h3>
            <div className="kb-metrics-queues">
              {queueCards.map((card) => (
                <QueueCard key={card.key} title={card.title} facts={card.facts} />
              ))}
            </div>
          </div>

          <div className="kb-engine-section">
            <h3 className="kb-metrics-section-title">{t('metrics.section.bm25')}</h3>
            <dl className="kb-metrics-facts">
              <div>
                <dt>{t('metrics.bm25.cached')}</dt>
                <dd className="kb-num">
                  {t('metrics.bm25.cachedValue', {
                    cached: formatInt(metrics.bm25Cache.cachedKbs),
                    max: formatInt(metrics.bm25Cache.maxCachedKbs)
                  })}
                </dd>
              </div>
              <div>
                <dt>{t('metrics.bm25.chunks')}</dt>
                <dd className="kb-num">
                  {t('metrics.bm25.chunksValue', {
                    chunks: formatInt(metrics.bm25Cache.totalChunks),
                    max: formatInt(metrics.bm25Cache.maxTotalChunks)
                  })}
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
              <p className="kb-muted">{t('metrics.bm25.empty')}</p>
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
          </div>

          <div className="kb-engine-section">
            <h3 className="kb-metrics-section-title">{t('metrics.section.reranker')}</h3>
            {snapshot === undefined ? (
              <div className="kb-engine-rows">
                <DiagnosticRow
                  label={t('metrics.reranker.state')}
                  value={
                    <Badge variant="outline">{t('metrics.reranker.disabled')}</Badge>
                  }
                />
              </div>
            ) : (
              <div className="kb-engine-rows">
                <DiagnosticRow
                  label={t('metrics.reranker.state')}
                  value={
                    <Badge
                      variant={snapshot.state === 'CLOSED' ? 'secondary' : 'destructive'}
                    >
                      {t(`metrics.reranker.state.${snapshot.state}`)}
                    </Badge>
                  }
                />
                <DiagnosticRow
                  label={t('metrics.reranker.failures')}
                  value={<span className="kb-num">{formatInt(snapshot.failures)}</span>}
                />
                <DiagnosticRow
                  label={t('metrics.reranker.backoffLevel')}
                  value={<span className="kb-num">{formatInt(snapshot.backoffLevel)}</span>}
                />
                <DiagnosticRow
                  label={t('metrics.reranker.inFlight')}
                  value={
                    <span className="kb-num">
                      {formatInt(snapshot.inFlight)}
                      {snapshot.probeInFlight ? ` · ${t('metrics.reranker.probeInFlight')}` : ''}
                    </span>
                  }
                />
                <DiagnosticRow
                  label={t('metrics.reranker.openedUntil')}
                  value={
                    snapshot.openedUntil > 0 ? (
                      <span className="kb-num">{formatTime(snapshot.openedUntil)}</span>
                    ) : (
                      '—'
                    )
                  }
                />
                <DiagnosticRow
                  label={t('metrics.reranker.lastReason')}
                  value={<span>{rerankerLastReason === undefined ? '—' : rerankerLastReason}</span>}
                />
              </div>
            )}
          </div>

          <div className="kb-engine-section">
            <h3 className="kb-metrics-section-title">{t('metrics.section.eg2')}</h3>
            {!metrics.eg2.enabled ? (
              <div className="kb-engine-rows">
                <DiagnosticRow
                  label={t('metrics.eg2.state')}
                  value={<Badge variant="outline">{t('metrics.eg2.disabled')}</Badge>}
                />
              </div>
            ) : (
              <div className="kb-engine-rows">
                <DiagnosticRow
                  label={t('metrics.eg2.topology')}
                  value={
                    <Badge variant="outline">
                      {t(
                        metrics.eg2.topology === 'single'
                          ? 'settings.topology.singleShort'
                          : 'settings.topology.dualShort'
                      )}
                    </Badge>
                  }
                />
                <DiagnosticRow
                  label={t('metrics.eg2.nodeA')}
                  value={
                    <span>
                      <Badge variant={metrics.eg2.nodeA.online === true ? 'secondary' : 'outline'}>
                        {t(
                          metrics.eg2.nodeA.online === true
                            ? 'settings.eg2.state.online'
                            : metrics.eg2.nodeA.online === false
                              ? 'settings.eg2.state.offline'
                              : 'settings.eg2.state.unknown'
                        )}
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
                        {t(
                          metrics.eg2.nodeB.online === true
                            ? 'settings.eg2.state.online'
                            : metrics.eg2.nodeB.online === false
                              ? 'settings.eg2.state.offline'
                              : 'settings.eg2.state.unknown'
                        )}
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
              </div>
            )}
          </div>
        </>
      )}

      <div className="kb-engine-section">
        <h3 className="kb-metrics-section-title">{t('metrics.section.failedItems')}</h3>
        {jobsErrorText !== undefined ? (
          <Alert variant="destructive">
            <AlertDescription>{t('metrics.failedItems.loadFailed', { message: jobsErrorText })}</AlertDescription>
          </Alert>
        ) : loading && jobs.length === 0 ? (
          <p className="kb-muted">{t('common.loading')}</p>
        ) : shownFailedRows.length === 0 ? (
          <p className="kb-muted">{t('metrics.failedItems.empty')}</p>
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
    </section>
  )
}

function KbVectorStatus({
  engine,
  kbs,
  overviewLoading,
  overviewError,
  onRefresh,
  onOpenKb
}: {
  engine: KbEngineView | undefined
  kbs: readonly KbKbStatsView[]
  overviewLoading: boolean
  overviewError: string | undefined
  onRefresh(): void
  onOpenKb(kbId: string): void
}) {
  const t = useTranslate('kb')
  const jobTracker = useKbJobTracker({
    formatError: (reason: unknown) => friendlyErrorMessage(reason, t),
    onSettled: (_key: string, job: KbJobView) => {
      if (job.status === 'completed') toast.success(t(`jobs.completed.${job.kind}`))
      else if (job.status === 'failed') toast.error(friendlyTextOr(job.error, t, t('jobs.failed')))
      else toast.info(t('jobs.cancelled'))
      onRefresh()
    }
  })

  const handleRebuild = (kb: KbKbStatsView, compatible: boolean) => {
    const entry = jobTracker.entries[kb.kbId]
    if (isActiveJobEntry(entry)) return
    const expected =
      typeof kb.expectedEmbeddingModel === 'string' && kb.expectedEmbeddingModel !== ''
        ? kb.expectedEmbeddingModel
        : engine?.defaultKbEmbeddingModel ?? ''
    jobTracker.start(kb.kbId, 'rebuild_vectors', async () => {
      if (!compatible && expected !== '') {
        await updateKb(kb.kbId, {
          embeddingModel: expected,
          ...(engine !== undefined && engine.activeEmbeddingDim > 0
            ? { embeddingDim: engine.activeEmbeddingDim }
            : {})
        })
      }
      return rebuildKbVectors(kb.kbId)
    }).then(() => {
      onRefresh()
    })
  }

  const activeEg2 = engine !== undefined && engine.activeEngine === 'eg2'
  const compatibleLabel = activeEg2
    ? t('settings.kbStatus.compatibleEg2', { dim: engine !== undefined ? engine.activeEmbeddingDim : 0 })
    : t('settings.kbStatus.compatible')

  return (
    <section className="kb-engine-section">
      <div className="kb-section-head">
        <h2 className="kb-section-title">{t('settings.kbStatus.title')}</h2>
        <span className="kb-muted">
          {t('list.summary.kbs')} {kbs.length}
        </span>
      </div>

      {overviewError !== undefined && (
        <Alert variant="destructive">
          <AlertDescription>{overviewError}</AlertDescription>
        </Alert>
      )}

      {overviewLoading && kbs.length === 0 && <p className="kb-muted">{t('common.loading')}</p>}

      {!overviewLoading && overviewError === undefined && kbs.length === 0 && (
        <Empty className="py-10">
          <EmptyHeader>
            <EmptyTitle>{t('list.emptyTitle')}</EmptyTitle>
            <EmptyDescription>{t('list.emptyHint')}</EmptyDescription>
          </EmptyHeader>
          <EmptyContent />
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
            return (
              <div
                key={kb.kbId}
                className="kb-kb-status-row"
                data-compatible={compatible ? 'true' : 'false'}
              >
                <div className="kb-kb-status-head">
                  <span className="kb-kb-status-name" title={kb.name}>
                    {kb.name}
                  </span>
                  <span className="kb-kb-status-badge" data-tone={badgeTone} role="status">
                    <span className="kb-status-dot" data-tone={badgeTone} aria-hidden="true" />
                    <span>{compatible ? compatibleLabel : t('settings.kbStatus.incompatible')}</span>
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => onOpenKb(kb.kbId)}
                  >
                    {t('engine.openKb')}
                  </Button>
                </div>
                <dl className="kb-kb-status-facts">
                  <div>
                    <dt>{t('settings.kbStatus.effectiveModel')}</dt>
                    <dd>
                      <code>{kb.embeddingModel === '' ? t('engine.unset') : kb.embeddingModel}</code>
                      {kb.embeddingDim > 0 && (
                        <span className="kb-muted">
                          {' '}
                          · {t('engine.kpi.dimValue', { dim: kb.embeddingDim })}
                        </span>
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt>{t('settings.kbStatus.expectedModel')}</dt>
                    <dd>
                      <code>{expected === '' ? '—' : expected}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>
                      {t('stats.docs')} / {t('stats.vectors')}
                    </dt>
                    <dd className="kb-num">
                      {formatInt(kb.docCount)} / {formatInt(kb.vectorCount)}
                    </dd>
                  </div>
                </dl>
                {!compatible && expected !== '' && (
                  <p className="kb-engine-hint">
                    {t('settings.kbStatus.incompatibleHint', { expected })}
                  </p>
                )}
                <div className="kb-kb-status-actions">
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
                {entry !== undefined && (
                  <KbJobProgressPanel
                    entry={entry}
                    onCancel={() => {
                      jobTracker.cancel(kb.kbId)
                    }}
                    onDismiss={() => jobTracker.dismiss(kb.kbId)}
                  />
                )}
              </div>
            )
          })}
        </div>
      )}
    </section>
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
        <ColorwayCard colorway={colorway} onColorwayChange={onColorwayChange} />
        <KbSettingsPanel
          engine={engine}
          engineError={error}
          devMode={devMode}
          onRefresh={onRefresh}
          onRequestRebuild={requestRebuild}
        >
          <section className="kb-engine-card kb-settings-devmode">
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
          </section>
          {devMode && (
            <>
              <EngineDiagnostics engine={engine} error={error} onRefresh={onRefresh} />
              <EngineMetricsCard kbs={kbs} />
              <KbVectorStatus
                engine={engine}
                kbs={kbs}
                overviewLoading={overviewLoading}
                overviewError={overviewError}
                onRefresh={onRefresh}
                onOpenKb={onOpenKb}
              />
            </>
          )}
        </KbSettingsPanel>
      </div>
    </div>
  )
}
