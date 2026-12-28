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
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldLabel,
  Input,
  RadioGroup,
  RadioGroupItem,
  Separator,
  Switch
} from '@chatluna/ui-kit'
import { useTranslate } from '@chatluna/ui-client/client'
import { IconBook, IconChevronDown, IconLoader2, IconRefresh } from '@tabler/icons-react'
import {
  fetchEg2Status,
  fetchKbSettings,
  isPermissionError,
  probeEg2,
  syncFrameworkEmbed,
  testEg2Connection,
  updateKbSettings
} from './api.ts'
import { Eg2OnboardingDialog } from './eg2-onboarding-dialog.tsx'
import { formatTime } from './format.ts'
import { friendlyErrorMessage } from './friendly-error.ts'
import type {
  KbEg2IngestStrategy,
  KbEg2NodeStatusView,
  KbEg2StatusView,
  KbEg2TestNodeView,
  KbEg2TestRequest,
  KbEg2TestResultView,
  KbEg2Topology,
  KbEngineView,
  KbFrameworkSyncResult,
  KbSettings,
  KbSettingsView,
  KbVectorEngineMode
} from './types.ts'

type Translate = (key: string, params?: Record<string, unknown>) => string

interface SettingsForm {
  vectorEngineMode: KbVectorEngineMode
  eg2Topology: KbEg2Topology
  eg2IngestStrategy: KbEg2IngestStrategy
  vectorAutoEnabled: boolean
  vectorDocsThreshold: string
  vectorCharsThreshold: string
  visionAutoOnUpload: boolean
  pdfVisionEnabled: boolean
  pdfVisionMaxPages: string
  audioListenEnabled: boolean
  audioMaxMb: string
  visionModel: string
  listenModel: string
  eg2TextUrl: string
  eg2MultimodalUrl: string
  eg2ApiKey: string
  eg2ApiKeyClear: boolean
  eg2DirectMultimodalIndex: boolean
  eg2FallbackTranscribeOnOffline: boolean
  eg2PreferLocalForQuery: boolean
  eg2MultimodalDistanceThreshold: string
  eg2MultimodalMaxSlots: string
}

type NoticeTone = 'success' | 'error' | 'permission'

interface Notice {
  tone: NoticeTone
  message: string
}

type Eg2LoadMode = 'poll' | 'manual' | 'probe'

const EG2_STATUS_POLL_MS = 15_000
const EG2_COUNTDOWN_TICK_MS = 1_000
const SYNC_FRAMEWORK_MODEL = 'eg2-local:embeddinggemma-2'

function topologyOf(settings: KbSettings): KbEg2Topology {
  if (settings.eg2Topology === 'single' || settings.eg2Topology === 'dual') return settings.eg2Topology
  return settings.eg2Enabled ? 'dual' : 'single'
}

function formOf(settings: KbSettings): SettingsForm {
  return {
    vectorEngineMode: settings.vectorEngineMode === 'eg2' ? 'eg2' : 'framework',
    eg2Topology: topologyOf(settings),
    eg2IngestStrategy: settings.eg2IngestStrategy === 'transcribe_both' ? 'transcribe_both' : 'vector_first',
    vectorAutoEnabled: settings.vectorAutoEnabled,
    vectorDocsThreshold: String(settings.vectorDocsThreshold),
    vectorCharsThreshold: String(settings.vectorCharsThreshold),
    visionAutoOnUpload: settings.visionAutoOnUpload,
    pdfVisionEnabled: settings.pdfVisionEnabled,
    pdfVisionMaxPages: String(settings.pdfVisionMaxPages),
    audioListenEnabled: settings.audioListenEnabled,
    audioMaxMb: String(settings.audioMaxMb),
    visionModel: settings.visionModel,
    listenModel: settings.listenModel,
    eg2TextUrl: settings.eg2TextUrl,
    eg2MultimodalUrl: settings.eg2MultimodalUrl,
    eg2ApiKey: '',
    eg2ApiKeyClear: false,
    eg2DirectMultimodalIndex: settings.eg2DirectMultimodalIndex,
    eg2FallbackTranscribeOnOffline: settings.eg2FallbackTranscribeOnOffline,
    eg2PreferLocalForQuery: settings.eg2PreferLocalForQuery,
    eg2MultimodalDistanceThreshold: String(settings.eg2MultimodalDistanceThreshold),
    eg2MultimodalMaxSlots: String(settings.eg2MultimodalMaxSlots)
  }
}

function formsEqual(left: SettingsForm, right: SettingsForm): boolean {
  return (
    left.vectorEngineMode === right.vectorEngineMode &&
    left.eg2Topology === right.eg2Topology &&
    left.eg2IngestStrategy === right.eg2IngestStrategy &&
    left.vectorAutoEnabled === right.vectorAutoEnabled &&
    left.vectorDocsThreshold === right.vectorDocsThreshold &&
    left.vectorCharsThreshold === right.vectorCharsThreshold &&
    left.visionAutoOnUpload === right.visionAutoOnUpload &&
    left.pdfVisionEnabled === right.pdfVisionEnabled &&
    left.pdfVisionMaxPages === right.pdfVisionMaxPages &&
    left.audioListenEnabled === right.audioListenEnabled &&
    left.audioMaxMb === right.audioMaxMb &&
    left.visionModel === right.visionModel &&
    left.listenModel === right.listenModel &&
    left.eg2TextUrl === right.eg2TextUrl &&
    left.eg2MultimodalUrl === right.eg2MultimodalUrl &&
    left.eg2ApiKey === right.eg2ApiKey &&
    left.eg2ApiKeyClear === right.eg2ApiKeyClear &&
    left.eg2DirectMultimodalIndex === right.eg2DirectMultimodalIndex &&
    left.eg2FallbackTranscribeOnOffline === right.eg2FallbackTranscribeOnOffline &&
    left.eg2PreferLocalForQuery === right.eg2PreferLocalForQuery &&
    left.eg2MultimodalDistanceThreshold === right.eg2MultimodalDistanceThreshold &&
    left.eg2MultimodalMaxSlots === right.eg2MultimodalMaxSlots
  )
}

function settingsPatch(current: KbSettings, next: KbSettings): Partial<KbSettings> {
  const patch: Partial<KbSettings> = {}
  if (current.vectorAutoEnabled !== next.vectorAutoEnabled) patch.vectorAutoEnabled = next.vectorAutoEnabled
  if (current.vectorDocsThreshold !== next.vectorDocsThreshold) patch.vectorDocsThreshold = next.vectorDocsThreshold
  if (current.vectorCharsThreshold !== next.vectorCharsThreshold) patch.vectorCharsThreshold = next.vectorCharsThreshold
  if (current.visionAutoOnUpload !== next.visionAutoOnUpload) patch.visionAutoOnUpload = next.visionAutoOnUpload
  if (current.pdfVisionEnabled !== next.pdfVisionEnabled) patch.pdfVisionEnabled = next.pdfVisionEnabled
  if (current.pdfVisionMaxPages !== next.pdfVisionMaxPages) patch.pdfVisionMaxPages = next.pdfVisionMaxPages
  if (current.audioListenEnabled !== next.audioListenEnabled) patch.audioListenEnabled = next.audioListenEnabled
  if (current.audioMaxMb !== next.audioMaxMb) patch.audioMaxMb = next.audioMaxMb
  if (current.visionModel !== next.visionModel) patch.visionModel = next.visionModel
  if (current.listenModel !== next.listenModel) patch.listenModel = next.listenModel
  if (current.vectorEngineMode !== next.vectorEngineMode) patch.vectorEngineMode = next.vectorEngineMode
  if (current.eg2Topology !== next.eg2Topology) patch.eg2Topology = next.eg2Topology
  if (current.eg2IngestStrategy !== next.eg2IngestStrategy) patch.eg2IngestStrategy = next.eg2IngestStrategy
  if (current.eg2Enabled !== next.eg2Enabled) patch.eg2Enabled = next.eg2Enabled
  if (current.eg2TextUrl !== next.eg2TextUrl) patch.eg2TextUrl = next.eg2TextUrl
  if (current.eg2MultimodalUrl !== next.eg2MultimodalUrl) patch.eg2MultimodalUrl = next.eg2MultimodalUrl
  if (current.eg2ApiKey !== next.eg2ApiKey) patch.eg2ApiKey = next.eg2ApiKey
  if (current.eg2DirectMultimodalIndex !== next.eg2DirectMultimodalIndex) {
    patch.eg2DirectMultimodalIndex = next.eg2DirectMultimodalIndex
  }
  if (current.eg2FallbackTranscribeOnOffline !== next.eg2FallbackTranscribeOnOffline) {
    patch.eg2FallbackTranscribeOnOffline = next.eg2FallbackTranscribeOnOffline
  }
  if (current.eg2PreferLocalForQuery !== next.eg2PreferLocalForQuery) {
    patch.eg2PreferLocalForQuery = next.eg2PreferLocalForQuery
  }
  if (current.eg2MultimodalDistanceThreshold !== next.eg2MultimodalDistanceThreshold) {
    patch.eg2MultimodalDistanceThreshold = next.eg2MultimodalDistanceThreshold
  }
  if (current.eg2MultimodalMaxSlots !== next.eg2MultimodalMaxSlots) {
    patch.eg2MultimodalMaxSlots = next.eg2MultimodalMaxSlots
  }
  return patch
}

function parseInteger(raw: string, min: number, max?: number): number | undefined {
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  const parsed = Number(trimmed)
  if (!Number.isInteger(parsed) || parsed < min) return undefined
  if (max !== undefined && parsed > max) return undefined
  return parsed
}

function isValidHttpUrl(raw: string): boolean {
  if (raw === '') return true
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function nonEmpty(value: string | null | undefined): string {
  return typeof value === 'string' && value !== '' ? value : ''
}

function useEg2Status(enabled: boolean): {
  status: KbEg2StatusView | undefined
  loading: boolean
  error: string | undefined
  probing: boolean
  refresh(): void
  probe(): void
} {
  const t = useTranslate('kb')
  const tRef = React.useRef(t)
  const [status, setStatus] = React.useState<KbEg2StatusView>()
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string>()
  const [probing, setProbing] = React.useState(false)
  const aliveRef = React.useRef(false)
  const busyRef = React.useRef(false)
  const seqRef = React.useRef(0)
  const queuedRef = React.useRef<Eg2LoadMode | undefined>(undefined)
  const controllerRef = React.useRef<AbortController | undefined>(undefined)
  const runRef = React.useRef<(mode: Eg2LoadMode) => void>(() => undefined)

  React.useEffect(() => {
    tRef.current = t
  }, [t])

  const run = React.useCallback((mode: Eg2LoadMode) => {
    if (!aliveRef.current) return
    if (busyRef.current) {
      if (mode === 'probe') {
        queuedRef.current = 'probe'
        setProbing(true)
      } else if (mode === 'manual' && queuedRef.current === undefined) {
        queuedRef.current = 'manual'
      }
      return
    }
    busyRef.current = true
    if (mode === 'probe') setProbing(true)
    const seq = seqRef.current + 1
    seqRef.current = seq
    const controller = new AbortController()
    controllerRef.current = controller
    const pendingRequest =
      mode === 'probe'
        ? probeEg2({ signal: controller.signal })
        : fetchEg2Status({ signal: controller.signal })
    pendingRequest
      .then(
        (next) => {
          if (!aliveRef.current || controller.signal.aborted || seqRef.current !== seq) return
          setStatus(next)
          setError(undefined)
          setLoading(false)
        },
        (reason: unknown) => {
          if (!aliveRef.current || controller.signal.aborted || seqRef.current !== seq) return
          setError(friendlyErrorMessage(reason, tRef.current))
          setLoading(false)
        }
      )
      .finally(() => {
        if (controllerRef.current !== controller) return
        controllerRef.current = undefined
        busyRef.current = false
        const queued = queuedRef.current
        const shouldContinue = queued !== undefined && aliveRef.current
        if (mode === 'probe') setProbing(shouldContinue && queued === 'probe')
        if (shouldContinue) {
          queuedRef.current = undefined
          runRef.current(queued)
        }
      })
  }, [])

  React.useEffect(() => {
    runRef.current = run
  }, [run])

  React.useEffect(() => {
    if (!enabled) {
      aliveRef.current = false
      return
    }
    aliveRef.current = true
    setLoading(true)
    runRef.current('poll')
    const timer = window.setInterval(() => {
      runRef.current('poll')
    }, EG2_STATUS_POLL_MS)
    return () => {
      aliveRef.current = false
      window.clearInterval(timer)
      queuedRef.current = undefined
      controllerRef.current?.abort()
      controllerRef.current = undefined
      busyRef.current = false
      setProbing(false)
    }
  }, [enabled])

  const refresh = React.useCallback(() => {
    runRef.current('manual')
  }, [])

  const probe = React.useCallback(() => {
    runRef.current('probe')
  }, [])

  return { status, loading, error, probing, refresh, probe }
}

function shortEndpoint(url: string, fallback: string): string {
  const trimmed = url.trim()
  if (trimmed === '') return fallback
  return trimmed.replace(/^https?:\/\//u, '').replace(/\/+$/u, '')
}

function Disclosure({
  id,
  title,
  summary,
  defaultOpen = false,
  children
}: {
  id: string
  title: string
  summary: string
  defaultOpen?: boolean
  children: React.ReactNode
}) {
  const [open, setOpen] = React.useState(defaultOpen)
  return (
    <Collapsible
      className="kb-settings-disclosure"
      open={open}
      onOpenChange={(next) => setOpen(next)}
    >
      <CollapsibleTrigger className="kb-settings-disclosure-trigger">
        <span className="kb-settings-disclosure-title">{title}</span>
        <span className="kb-settings-disclosure-summary">{summary}</span>
        <IconChevronDown size={15} className="kb-settings-disclosure-chevron" aria-hidden="true" />
      </CollapsibleTrigger>
      <CollapsibleContent id={id} className="kb-settings-disclosure-body">
        {children}
      </CollapsibleContent>
    </Collapsible>
  )
}

function SettingSwitch({
  label,
  hint,
  checked,
  disabled,
  onChange
}: {
  label: string
  hint: string
  checked: boolean
  disabled: boolean
  onChange(checked: boolean): void
}) {
  return (
    <div className="kb-settings-switch-row">
      <div className="kb-settings-dev-text">
        <span className="kb-settings-switch-label">{label}</span>
        <p className="kb-settings-dev-hint">{hint}</p>
      </div>
      <Switch checked={checked} disabled={disabled} onCheckedChange={onChange} aria-label={label} />
    </div>
  )
}

function EngineLiveSummary({
  engine,
  error,
  onRefresh
}: {
  engine: KbEngineView | undefined
  error: string | undefined
  onRefresh(): void
}) {
  const t = useTranslate('kb')
  if (error !== undefined) {
    return (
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
    )
  }
  if (engine === undefined) return <p className="kb-muted">{t('common.loading')}</p>
  const liveMode: KbVectorEngineMode = engine.activeEngine === 'eg2' ? 'eg2' : 'framework'
  if (liveMode === 'framework') {
    const model = engine.activeEmbeddingModel !== '' ? engine.activeEmbeddingModel : t('engine.unset')
    return (
      <Card className="kb-engine-live" size="sm" role="status">
        <CardContent className="kb-engine-live-row">
          <span className="kb-engine-live-main">
            <span
              className="kb-status-dot"
              data-tone={engine.activeEmbeddingModel === '' ? 'warning' : 'success'}
              aria-hidden="true"
            />
            <span>{t('settings.live.framework', { model })}</span>
          </span>
          {engine.activeEmbeddingDim > 0 && (
            <span className="kb-engine-live-meta kb-num">
              {t('engine.kpi.dimValue', { dim: engine.activeEmbeddingDim })}
            </span>
          )}
        </CardContent>
      </Card>
    )
  }
  const topology = engine.eg2Topology === 'dual' ? t('settings.topology.dualShort') : t('settings.topology.singleShort')
  return (
    <Card className="kb-engine-live" size="sm" role="status">
      <CardContent className="kb-engine-live-row">
        <span className="kb-engine-live-main">
          <span className="kb-status-dot" data-tone="success" aria-hidden="true" />
          <span>{t('settings.live.eg2', { topology })}</span>
        </span>
        <Badge
          variant={engine.frameworkEmbedAligned ? 'secondary' : 'outline'}
          className="kb-eg2-badge"
          data-tone={engine.frameworkEmbedAligned ? 'success' : 'warning'}
        >
          {engine.frameworkEmbedAligned ? t('settings.live.aligned') : t('settings.live.unaligned')}
        </Badge>
        <span className="kb-engine-live-meta">
          {t('settings.live.frameworkModel', {
            model: nonEmpty(engine.frameworkEmbedModel) || t('engine.unset')
          })}
        </span>
        {engine.activeEmbeddingDim > 0 && (
          <span className="kb-engine-live-meta kb-num">
            {t('engine.kpi.dimValue', { dim: engine.activeEmbeddingDim })}
          </span>
        )}
      </CardContent>
    </Card>
  )
}

function Eg2NodePill({
  label,
  node,
  now,
  showCooldown
}: {
  label: string
  node: KbEg2NodeStatusView
  now: number
  showCooldown: boolean
}) {
  const t = useTranslate('kb')
  const state = node.online === true ? 'online' : node.online === false ? 'offline' : 'unknown'
  const tone = state === 'online' ? 'success' : state === 'offline' ? 'danger' : 'muted'
  const cooldownUntil = node.cooldownUntil
  const cooldownRemaining =
    showCooldown && cooldownUntil !== null && cooldownUntil > now
      ? Math.ceil((cooldownUntil - now) / 1000)
      : 0
  const checkedTitle =
    typeof node.checkedAt === 'number' && Number.isFinite(node.checkedAt) && node.checkedAt > 0
      ? `${t('settings.eg2.checkedAt')}: ${formatTime(node.checkedAt)}`
      : undefined
  return (
    <Badge
      variant={state === 'online' ? 'secondary' : state === 'offline' ? 'destructive' : 'outline'}
      className="kb-eg2-node-pill"
      data-state={state}
      title={checkedTitle}
      role="status"
    >
      <span className="kb-status-dot" data-tone={tone} aria-hidden="true" />
      <span className="kb-eg2-node-pill-name">{label}</span>
      <span className="kb-eg2-node-pill-state">{t(`settings.eg2.state.${state}`)}</span>
      {typeof node.latencyMs === 'number' && Number.isFinite(node.latencyMs) && (
        <span className="kb-eg2-node-pill-meta kb-num">
          {t('settings.eg2.latencyMs', { value: Math.round(node.latencyMs) })}
        </span>
      )}
      {cooldownRemaining > 0 && (
        <span className="kb-eg2-node-pill-cooldown kb-num">
          {t('metrics.eg2.cooldownRemaining', { seconds: cooldownRemaining })}
        </span>
      )}
    </Badge>
  )
}

function Eg2TestNodeRoleLabel({ role, t }: { role: KbEg2TestNodeView['role']; t: Translate }) {
  if (role === 'single') return <>{t('settings.eg2.test.role.single')}</>
  if (role === 'text') return <>{t('settings.eg2.test.role.text')}</>
  return <>{t('settings.eg2.test.role.multimodal')}</>
}

function Eg2TestPanel({ result }: { result: KbEg2TestResultView }) {
  const t = useTranslate('kb')
  const tone = result.ok ? 'success' : 'danger'
  const topDimension =
    typeof result.dimension === 'number' && Number.isFinite(result.dimension) ? result.dimension : undefined
  const topLatency =
    typeof result.latencyMs === 'number' && Number.isFinite(result.latencyMs) ? result.latencyMs : undefined
  const topError = nonEmpty(result.error)
  return (
    <div className="kb-eg2-test" role="status" aria-live="polite">
      <div className="kb-eg2-test-head">
        <Badge
          variant={result.ok ? 'secondary' : 'destructive'}
          className="kb-eg2-badge"
          data-tone={tone}
        >
          <span className="kb-status-dot" data-tone={tone} aria-hidden="true" />
          <span>{result.ok ? t('settings.eg2.test.ok') : t('settings.eg2.test.failed')}</span>
        </Badge>
        {topDimension !== undefined && (
          <span className="kb-num">{t('settings.eg2.test.dimension', { dim: topDimension })}</span>
        )}
        {topLatency !== undefined && (
          <span className="kb-num">{t('settings.eg2.latencyMs', { value: topLatency })}</span>
        )}
      </div>
      {topError !== '' && <p className="kb-settings-feedback kb-settings-feedback-error">{topError}</p>}
      {result.nodes.length > 0 && (
        <div className="kb-eg2-test-nodes">
          {result.nodes.map((node, index) => {
            const nodeTone = node.online ? 'success' : 'danger'
            const latency =
              typeof node.latencyMs === 'number' && Number.isFinite(node.latencyMs) ? node.latencyMs : undefined
            const dimension =
              typeof node.dimension === 'number' && Number.isFinite(node.dimension) ? node.dimension : undefined
            const nodeError = nonEmpty(node.error)
            return (
              <div key={`${node.role}-${index}`} className="kb-eg2-test-node">
                <span className="kb-eg2-test-node-name">
                  <span className="kb-status-dot" data-tone={nodeTone} aria-hidden="true" />
                  <span>
                    <Eg2TestNodeRoleLabel role={node.role} t={t} />
                  </span>
                  <Badge variant={node.online ? 'secondary' : 'destructive'}>
                    {node.online ? t('settings.eg2.state.online') : t('settings.eg2.state.offline')}
                  </Badge>
                </span>
                <span className="kb-eg2-test-node-facts kb-num">
                  {latency !== undefined && (
                    <span>{t('settings.eg2.latencyMs', { value: latency })}</span>
                  )}
                  {dimension !== undefined && (
                    <span>{t('settings.eg2.test.dimension', { dim: dimension })}</span>
                  )}
                </span>
                {nodeError !== '' && <span className="kb-eg2-test-node-error">{nodeError}</span>}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

function SyncConfirmDialog({
  onCancel,
  onConfirm
}: {
  onCancel(): void
  onConfirm(): void
}) {
  const t = useTranslate('kb')
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel()
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('settings.sync.confirmTitle')}</DialogTitle>
          <DialogDescription>{t('settings.sync.confirmBody')}</DialogDescription>
        </DialogHeader>
        <ul className="kb-eg2-confirm-list">
          <li>{t('settings.sync.impact.ecosystem')}</li>
          <li>{t('settings.sync.impact.memory')}</li>
          <li>{t('settings.sync.impact.rebuild')}</li>
        </ul>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onCancel}>
            {t('actions.cancel')}
          </Button>
          <Button type="button" onClick={onConfirm}>
            {t('settings.sync.confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function SyncResultNotice({ result }: { result: KbFrameworkSyncResult }) {
  const t = useTranslate('kb')
  const reason = nonEmpty(result.reason)
  if (!result.supported) {
    const model = nonEmpty(result.modelAddress) || SYNC_FRAMEWORK_MODEL
    return (
      <div className="kb-settings-sync-result" role="status">
        <p className="kb-settings-feedback kb-settings-feedback-error">
          {t('settings.sync.unsupported', { reason: reason !== '' ? reason : t('settings.sync.noReason') })}
        </p>
        <p className="kb-engine-hint">{t('settings.sync.manualGuide', { model })}</p>
      </div>
    )
  }
  if (result.synced) {
    const model = nonEmpty(result.modelAddress) || t('engine.unset')
    const previous = nonEmpty(result.previousEmbedModel) || t('engine.unset')
    return (
      <p className="kb-settings-feedback kb-settings-feedback-success" role="status">
        {t('settings.sync.done', { model, previous })}
      </p>
    )
  }
  return (
    <p className="kb-settings-feedback kb-settings-feedback-error" role="status">
      {t('settings.sync.notSynced', { reason: reason !== '' ? reason : t('settings.sync.noReason') })}
    </p>
  )
}

export function KbSettingsPanel({
  engine,
  engineError,
  devMode,
  onRefresh,
  onRequestRebuild,
  children
}: {
  engine: KbEngineView | undefined
  engineError: string | undefined
  devMode: boolean
  onRefresh(): void
  onRequestRebuild?(): void
  children?: React.ReactNode
}) {
  const t = useTranslate('kb')
  const [view, setView] = React.useState<KbSettingsView>()
  const [form, setForm] = React.useState<SettingsForm>()
  const [loading, setLoading] = React.useState(true)
  const [loadError, setLoadError] = React.useState<string>()
  const [loadForbidden, setLoadForbidden] = React.useState(false)
  const [pending, setPending] = React.useState<'save'>()
  const [notice, setNotice] = React.useState<Notice>()
  const [now, setNow] = React.useState(() => Date.now())
  const [testing, setTesting] = React.useState(false)
  const [testResult, setTestResult] = React.useState<KbEg2TestResultView>()
  const [testError, setTestError] = React.useState<string>()
  const [syncing, setSyncing] = React.useState(false)
  const [syncConfirmOpen, setSyncConfirmOpen] = React.useState(false)
  const [syncResult, setSyncResult] = React.useState<KbFrameworkSyncResult>()
  const [syncError, setSyncError] = React.useState<string>()
  const [onboardingOpen, setOnboardingOpen] = React.useState(false)
  const aliveRef = React.useRef(true)
  const eg2 = useEg2Status(view !== undefined && form !== undefined && form.vectorEngineMode === 'eg2')

  React.useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const hasActiveCooldown =
    form?.vectorEngineMode === 'eg2' &&
    eg2.status?.nodeB.cooldownUntil !== null &&
    eg2.status?.nodeB.cooldownUntil !== undefined &&
    eg2.status.nodeB.cooldownUntil > now

  React.useEffect(() => {
    if (!hasActiveCooldown) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), EG2_COUNTDOWN_TICK_MS)
    return () => window.clearInterval(timer)
  }, [hasActiveCooldown])

  React.useEffect(() => {
    const controller = new AbortController()
    let active = true
    fetchKbSettings({ signal: controller.signal }).then(
      (loaded) => {
        if (!active) return
        setView(loaded)
        setForm(formOf(loaded.settings))
        setLoadForbidden(false)
        setLoadError(undefined)
        setLoading(false)
      },
      (reason: unknown) => {
        if (!active) return
        if (isPermissionError(reason)) {
          setLoadForbidden(true)
          setLoadError(undefined)
        } else {
          setLoadForbidden(false)
          setLoadError(friendlyErrorMessage(reason, t))
        }
        setLoading(false)
      }
    )
    return () => {
      active = false
      controller.abort()
    }
  }, [])

  const busy = pending !== undefined
  const dirty = view !== undefined && form !== undefined && !formsEqual(form, formOf(view.settings))

  React.useEffect(() => {
    if (dirty) setSyncConfirmOpen(false)
  }, [dirty])

  const patchForm = (patch: Partial<SettingsForm>) => {
    setForm((current) => (current === undefined ? current : { ...current, ...patch }))
    setNotice(undefined)
    if (
      'vectorEngineMode' in patch ||
      'eg2TextUrl' in patch ||
      'eg2MultimodalUrl' in patch ||
      'eg2Topology' in patch ||
      'eg2ApiKey' in patch ||
      'eg2ApiKeyClear' in patch
    ) {
      setTestResult(undefined)
      setTestError(undefined)
    }
  }

  const discard = () => {
    if (view === undefined || pending !== undefined) return
    setForm(formOf(view.settings))
    setNotice(undefined)
    setTestResult(undefined)
    setTestError(undefined)
  }

  const resetDefaults = () => {
    if (view === undefined || form === undefined || pending !== undefined) return
    const defaultsForm = formOf(view.defaults)
    setForm(defaultsForm)
    setNotice(
      formsEqual(defaultsForm, formOf(view.settings))
        ? { tone: 'success', message: t('settings.resetDone') }
        : undefined
    )
    setTestResult(undefined)
    setTestError(undefined)
  }

  const save = () => {
    if (view === undefined || form === undefined || pending !== undefined) return
    const docsThreshold = parseInteger(form.vectorDocsThreshold, 0)
    if (docsThreshold === undefined) {
      setNotice({ tone: 'error', message: t('settings.invalidThreshold') })
      return
    }
    const charsThreshold = parseInteger(form.vectorCharsThreshold, 0)
    if (charsThreshold === undefined) {
      setNotice({ tone: 'error', message: t('settings.invalidThreshold') })
      return
    }
    const pdfPages = parseInteger(form.pdfVisionMaxPages, 1, 200)
    if (pdfPages === undefined) {
      setNotice({ tone: 'error', message: t('settings.invalidPdfPages') })
      return
    }
    const audioMaxMb = parseInteger(form.audioMaxMb, 1, 500)
    if (audioMaxMb === undefined) {
      setNotice({ tone: 'error', message: t('settings.invalidAudioMaxMb') })
      return
    }
    const thresholdText = form.eg2MultimodalDistanceThreshold.trim()
    const threshold = Number(thresholdText)
    if (thresholdText === '' || !Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
      setNotice({ tone: 'error', message: t('settings.invalidEg2Threshold') })
      return
    }
    const maxSlots = parseInteger(form.eg2MultimodalMaxSlots, 1, 10)
    if (maxSlots === undefined) {
      setNotice({ tone: 'error', message: t('settings.invalidEg2Slots') })
      return
    }
    const eg2TextUrl = form.eg2TextUrl.trim()
    const eg2MultimodalUrl = form.eg2MultimodalUrl.trim()
    const urlsToValidate =
      form.vectorEngineMode === 'eg2'
        ? form.eg2Topology === 'dual'
          ? [eg2TextUrl, eg2MultimodalUrl]
          : [eg2TextUrl]
        : [
            eg2TextUrl === view.settings.eg2TextUrl.trim() ? '' : eg2TextUrl,
            eg2MultimodalUrl === view.settings.eg2MultimodalUrl.trim() ? '' : eg2MultimodalUrl
          ]
    if (!urlsToValidate.every(isValidHttpUrl)) {
      setNotice({ tone: 'error', message: t('settings.invalidEg2Url') })
      return
    }
    const typedApiKey = form.eg2ApiKey.trim()
    const eg2ApiKey = form.eg2ApiKeyClear
      ? ''
      : typedApiKey !== ''
        ? typedApiKey
        : view.settings.eg2ApiKey
    const next: KbSettings = {
      vectorAutoEnabled: form.vectorAutoEnabled,
      vectorDocsThreshold: docsThreshold,
      vectorCharsThreshold: charsThreshold,
      visionAutoOnUpload: form.visionAutoOnUpload,
      pdfVisionEnabled: form.pdfVisionEnabled,
      pdfVisionMaxPages: pdfPages,
      audioListenEnabled: form.audioListenEnabled,
      audioMaxMb,
      visionModel: form.visionModel.trim(),
      listenModel: form.listenModel.trim(),
      vectorEngineMode: form.vectorEngineMode,
      eg2Topology: form.eg2Topology,
      eg2IngestStrategy: form.eg2IngestStrategy,
      eg2Enabled: form.vectorEngineMode === 'eg2',
      eg2TextUrl,
      eg2MultimodalUrl,
      eg2ApiKey,
      eg2DirectMultimodalIndex: form.eg2DirectMultimodalIndex,
      eg2FallbackTranscribeOnOffline: form.eg2FallbackTranscribeOnOffline,
      eg2PreferLocalForQuery: form.eg2PreferLocalForQuery,
      eg2MultimodalDistanceThreshold: threshold,
      eg2MultimodalMaxSlots: maxSlots
    }
    const patch = settingsPatch(view.settings, next)
    if (Object.keys(patch).length === 0) {
      setForm(formOf(view.settings))
      setNotice({ tone: 'success', message: t('settings.saved') })
      return
    }
    setPending('save')
    setNotice(undefined)
    updateKbSettings(patch).then(
      (updated) => {
        if (!aliveRef.current) return
        setView(updated)
        setForm(formOf(updated.settings))
        setNotice({ tone: 'success', message: t('settings.saved') })
        eg2.refresh()
        onRefresh()
      },
      (reason: unknown) => {
        if (!aliveRef.current) return
        if (isPermissionError(reason)) {
          setNotice({ tone: 'permission', message: t('settings.permissionDenied') })
        } else {
          setNotice({
            tone: 'error',
            message: t('settings.saveFailed', { message: friendlyErrorMessage(reason, t) })
          })
        }
      }
    ).finally(() => {
      if (aliveRef.current) setPending(undefined)
    })
  }

  const runTest = () => {
    if (form === undefined || testing) return
    setTesting(true)
    setTestError(undefined)
    setTestResult(undefined)
    const input: KbEg2TestRequest = { topology: form.eg2Topology }
    const textUrl = form.eg2TextUrl.trim()
    if (textUrl !== '') input.textUrl = textUrl
    if (form.eg2Topology === 'dual') {
      const multimodalUrl = form.eg2MultimodalUrl.trim()
      if (multimodalUrl !== '') input.multimodalUrl = multimodalUrl
    } else if (!form.eg2DirectMultimodalIndex) {
      input.requireMultimodal = false
    }
    if (!form.eg2ApiKeyClear) {
      const apiKey = form.eg2ApiKey.trim()
      if (apiKey !== '') input.apiKey = apiKey
    }
    testEg2Connection(input).then(
      (result) => {
        if (!aliveRef.current) return
        setTestResult(result)
      },
      (reason: unknown) => {
        if (!aliveRef.current) return
        setTestError(friendlyErrorMessage(reason, t))
      }
    ).finally(() => {
      if (aliveRef.current) setTesting(false)
    })
  }

  const handleOnboardingSaved = (updated: KbSettingsView) => {
    setView(updated)
    setForm(formOf(updated.settings))
    setTestResult(undefined)
    setTestError(undefined)
    setNotice({ tone: 'success', message: t('settings.saved') })
    eg2.refresh()
    onRefresh()
  }

  const runSync = () => {
    if (syncing || dirty || view === undefined || form === undefined) {
      setSyncConfirmOpen(false)
      return
    }
    setSyncConfirmOpen(false)
    setSyncing(true)
    setSyncError(undefined)
    setSyncResult(undefined)
    syncFrameworkEmbed().then(
      (result) => {
        if (!aliveRef.current) return
        setSyncResult(result)
        if (result.supported && result.synced) {
          eg2.refresh()
          onRefresh()
        }
      },
      (reason: unknown) => {
        if (!aliveRef.current) return
        setSyncError(friendlyErrorMessage(reason, t))
      }
    ).finally(() => {
      if (aliveRef.current) setSyncing(false)
    })
  }

  if (loading) {
    return (
      <>
        <Card>
          <CardContent>
            <p className="kb-muted">{t('common.loading')}</p>
          </CardContent>
        </Card>
        {children}
      </>
    )
  }

  if (loadForbidden) {
    return (
      <>
        <Card>
          <CardContent>
            <p className="kb-muted" role="alert">
              {t('settings.permissionDenied')}
            </p>
          </CardContent>
        </Card>
        {children}
      </>
    )
  }

  if (loadError !== undefined) {
    return (
      <>
        <Card>
          <CardContent>
            <Alert variant="destructive">
              <AlertTitle>{t('common.error')}</AlertTitle>
              <AlertDescription>{t('settings.loadFailed', { message: loadError })}</AlertDescription>
            </Alert>
          </CardContent>
        </Card>
        {children}
      </>
    )
  }

  if (view === undefined || form === undefined) return <>{children}</>

  const eg2KeyConfigured = view.settings.eg2ApiKey !== ''
  const docsThresholdNum = parseInteger(form.vectorDocsThreshold, 0)
  const charsThresholdNum = parseInteger(form.vectorCharsThreshold, 0)
  const eg2ThresholdTip =
    form.vectorEngineMode === 'eg2' &&
    ((docsThresholdNum !== undefined && docsThresholdNum > 0) ||
      (charsThresholdNum !== undefined && charsThresholdNum > 0))
  const thresholdsSummary = form.vectorAutoEnabled
    ? t('settings.vectorAutoSummaryOn', {
        docs: form.vectorDocsThreshold.trim() === '' ? '0' : form.vectorDocsThreshold,
        chars: form.vectorCharsThreshold.trim() === '' ? '0' : form.vectorCharsThreshold
      })
    : t('settings.vectorAutoSummaryOff')
  const status = eg2.status
  const singleTopology = form.eg2Topology === 'single'
  const activeTopology = topologyOf(view.settings)
  const topologyPendingSave = form.eg2Topology !== activeTopology
  const frameworkAligned = engine?.frameworkEmbedAligned === true
  const eg2ConnectionSummary = singleTopology
    ? `${t('settings.topology.singleShort')} · ${shortEndpoint(form.eg2TextUrl, '127.0.0.1:18089')}`
    : `${t('settings.topology.dualShort')} · ${shortEndpoint(form.eg2TextUrl, '127.0.0.1:18089')} + ${shortEndpoint(form.eg2MultimodalUrl, 'Node B')}`
  const renderSyncRow = () => (
    <>
      <Separator />
      <div className="kb-eg2-sync-row">
        <div className="kb-settings-dev-text">
          <span className="kb-settings-switch-label">{t('settings.sync.title')}</span>
          <p className="kb-settings-dev-hint" id="kb-settings-sync-hint">
            {dirty ? t('settings.sync.dirtyHint') : t('settings.sync.hint')}
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy || syncing || dirty}
          title={dirty ? t('settings.sync.dirtyHint') : t('settings.sync.button')}
          aria-describedby="kb-settings-sync-hint"
          onClick={() => {
            if (dirty) return
            setSyncConfirmOpen(true)
          }}
        >
          {syncing ? (
            <IconLoader2 size={14} className="kb-spin" aria-hidden="true" />
          ) : (
            <IconRefresh size={14} aria-hidden="true" />
          )}
          <span>{syncing ? t('settings.sync.syncing') : t('settings.sync.button')}</span>
        </Button>
      </div>
    </>
  )
  const renderVectorAutoControls = () => (
    <>
      <SettingSwitch
        label={t('settings.vectorAutoEnabled')}
        hint={t('settings.vectorAutoHint')}
        checked={form.vectorAutoEnabled}
        disabled={busy}
        onChange={(checked) => patchForm({ vectorAutoEnabled: checked })}
      />
      <div className="kb-settings-fields">
        <Field>
          <FieldLabel htmlFor="kb-settings-vector-docs">{t('settings.vectorDocsThreshold')}</FieldLabel>
          <Input
            id="kb-settings-vector-docs"
            type="number"
            min={0}
            step={1}
            inputMode="numeric"
            value={form.vectorDocsThreshold}
            disabled={busy}
            onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
              patchForm({ vectorDocsThreshold: event.target.value })
            }
          />
          <p className="kb-engine-hint">{t('settings.vectorDocsThresholdHint')}</p>
        </Field>
        <Field>
          <FieldLabel htmlFor="kb-settings-vector-chars">{t('settings.vectorCharsThreshold')}</FieldLabel>
          <Input
            id="kb-settings-vector-chars"
            type="number"
            min={0}
            step={1}
            inputMode="numeric"
            value={form.vectorCharsThreshold}
            disabled={busy}
            onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
              patchForm({ vectorCharsThreshold: event.target.value })
            }
          />
          <p className="kb-engine-hint">{t('settings.vectorCharsThresholdHint')}</p>
        </Field>
      </div>
      <p className="kb-engine-hint">{t('settings.vectorLazyHint')}</p>
      {eg2ThresholdTip && (
        <div className="kb-settings-tip">
          <span>{t('settings.vectorAutoEg2Tip')}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() =>
              patchForm({
                vectorAutoEnabled: true,
                vectorDocsThreshold: '0',
                vectorCharsThreshold: '0'
              })
            }
          >
            {t('settings.vectorAutoEnableAll')}
          </Button>
        </div>
      )}
    </>
  )
  const showOnboardingGuide =
    form.vectorEngineMode === 'eg2' ||
    (form.vectorEngineMode === 'framework' && engine?.activeEngine === 'eg2')

  return (
    <>
      <div className="kb-settings-panel">
        <Card>
          <CardHeader>
            <CardTitle role="heading" aria-level={2}>{t('settings.vectorModeTitle')}</CardTitle>
            {showOnboardingGuide && (
              <CardAction>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => setOnboardingOpen(true)}
                >
                  <IconBook size={14} aria-hidden="true" />
                  <span>{t('settings.eg2Guide')}</span>
                </Button>
              </CardAction>
            )}
          </CardHeader>
          <CardContent className="kb-settings-stack">
            <EngineLiveSummary engine={engine} error={engineError} onRefresh={onRefresh} />

            <RadioGroup
              className="kb-choice-grid"
              aria-label={t('settings.engineModeLabel')}
              value={form.vectorEngineMode}
              onValueChange={(value: unknown) => {
                if (value === 'framework' || value === 'eg2') patchForm({ vectorEngineMode: value })
              }}
              disabled={busy}
            >
              <label className="kb-choice-card">
                <span className="kb-choice-card-head">
                  <RadioGroupItem value="framework" disabled={busy} aria-label={t('settings.mode.framework')} />
                  <span className="kb-choice-title">{t('settings.mode.framework')}</span>
                </span>
                <span className="kb-choice-hint">{t('settings.mode.frameworkHint')}</span>
              </label>
              <label className="kb-choice-card">
                <span className="kb-choice-card-head">
                  <RadioGroupItem value="eg2" disabled={busy} aria-label={t('settings.mode.eg2')} />
                  <span className="kb-choice-title">{t('settings.mode.eg2')}</span>
                </span>
                <span className="kb-choice-hint">{t('settings.mode.eg2Hint')}</span>
              </label>
            </RadioGroup>

            {form.vectorEngineMode === 'framework' ? (
              <div className="kb-upgrade-banner">
                <div className="kb-upgrade-banner-body">
                  <span className="kb-upgrade-banner-title">{t('settings.upgrade.title')}</span>
                  <p className="kb-upgrade-banner-hint">{t('settings.upgrade.hint')}</p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => setOnboardingOpen(true)}
                >
                  {t('settings.upgrade.action')}
                </Button>
              </div>
            ) : (
              <div className="kb-eg2-config">
                <div className="kb-eg2-live-bar">
                  <div className="kb-eg2-live-pills">
                    {status === undefined && eg2.loading && (
                      <span className="kb-engine-hint">{t('common.loading')}</span>
                    )}
                    {status !== undefined &&
                      (activeTopology === 'single' ? (
                        <Eg2NodePill
                          label={t('settings.eg2.singleNodeShort')}
                          node={status.nodeB}
                          now={now}
                          showCooldown
                        />
                      ) : (
                        <>
                          <Eg2NodePill
                            label={t('settings.eg2.nodeAShort')}
                            node={status.nodeA}
                            now={now}
                            showCooldown={false}
                          />
                          <Eg2NodePill
                            label={t('settings.eg2.nodeBShort')}
                            node={status.nodeB}
                            now={now}
                            showCooldown
                          />
                        </>
                      ))}
                    {topologyPendingSave && (
                      <Badge variant="outline">{t('settings.eg2.topologyPendingSave')}</Badge>
                    )}
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={eg2.probing}
                    onClick={eg2.probe}
                  >
                    {eg2.probing ? (
                      <IconLoader2 size={14} className="kb-spin" aria-hidden="true" />
                    ) : (
                      <IconRefresh size={14} aria-hidden="true" />
                    )}
                    <span>{eg2.probing ? t('settings.eg2.probing') : t('settings.eg2.refreshStatus')}</span>
                  </Button>
                </div>
                {eg2.error !== undefined && (
                  <p className="kb-settings-feedback kb-settings-feedback-error" role="alert">
                    {t('settings.eg2.statusFailed', { message: eg2.error })}
                  </p>
                )}

                {!frameworkAligned && renderSyncRow()}
                {syncError !== undefined && (
                  <p className="kb-settings-feedback kb-settings-feedback-error" role="alert">
                    {t('settings.sync.failed', { message: syncError })}
                  </p>
                )}
                {syncResult !== undefined && <SyncResultNotice result={syncResult} />}

                <Disclosure
                  id="kb-settings-eg2-connection"
                  title={t('settings.eg2.connectionTitle')}
                  summary={eg2ConnectionSummary}
                  defaultOpen={view.settings.vectorEngineMode !== 'eg2'}
                >
                  <div className="kb-settings-subsection">
                    <h3 className="kb-settings-subtitle">{t('settings.topologyTitle')}</h3>
                    <RadioGroup
                      className="kb-choice-grid"
                      aria-label={t('settings.topologyTitle')}
                      value={form.eg2Topology}
                      onValueChange={(value: unknown) => {
                        if (value === 'single' || value === 'dual') patchForm({ eg2Topology: value })
                      }}
                      disabled={busy}
                    >
                      <label className="kb-choice-card">
                        <span className="kb-choice-card-head">
                          <RadioGroupItem value="single" disabled={busy} aria-label={t('settings.topology.single')} />
                          <span className="kb-choice-title">{t('settings.topology.single')}</span>
                        </span>
                        <span className="kb-choice-hint">{t('settings.topology.singleHint')}</span>
                      </label>
                      <label className="kb-choice-card">
                        <span className="kb-choice-card-head">
                          <RadioGroupItem value="dual" disabled={busy} aria-label={t('settings.topology.dual')} />
                          <span className="kb-choice-title">{t('settings.topology.dual')}</span>
                        </span>
                        <span className="kb-choice-hint">{t('settings.topology.dualHint')}</span>
                      </label>
                    </RadioGroup>
                  </div>

                  <div
                    className={
                      singleTopology
                        ? 'kb-settings-fields kb-settings-fields--single'
                        : 'kb-settings-fields'
                    }
                  >
                    <Field>
                      <FieldLabel htmlFor="kb-settings-eg2-text-url">
                        {singleTopology ? t('settings.eg2NodeUrlSingle') : t('settings.eg2TextUrl')}
                      </FieldLabel>
                      <Input
                        id="kb-settings-eg2-text-url"
                        type="url"
                        value={form.eg2TextUrl}
                        disabled={busy}
                        placeholder={t('settings.eg2TextUrlPlaceholder')}
                        onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
                          patchForm({ eg2TextUrl: event.target.value })
                        }
                      />
                      <p className="kb-engine-hint">
                        {singleTopology ? t('settings.eg2NodeUrlSingleHint') : t('settings.eg2TextUrlHint')}
                      </p>
                    </Field>
                    {form.eg2Topology === 'dual' && (
                      <Field>
                        <FieldLabel htmlFor="kb-settings-eg2-multimodal-url">
                          {t('settings.eg2MultimodalUrl')}
                        </FieldLabel>
                        <Input
                          id="kb-settings-eg2-multimodal-url"
                          type="url"
                          value={form.eg2MultimodalUrl}
                          disabled={busy}
                          placeholder={t('settings.eg2MultimodalUrlPlaceholder')}
                          onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
                            patchForm({ eg2MultimodalUrl: event.target.value })
                          }
                        />
                        <p className="kb-engine-hint">{t('settings.eg2MultimodalUrlHint')}</p>
                      </Field>
                    )}
                  </div>

                  <Field>
                    <FieldLabel htmlFor="kb-settings-eg2-api-key">{t('settings.eg2ApiKey')}</FieldLabel>
                    <Input
                      id="kb-settings-eg2-api-key"
                      type="password"
                      autoComplete="new-password"
                      spellCheck={false}
                      value={form.eg2ApiKey}
                      disabled={busy || form.eg2ApiKeyClear}
                      placeholder={
                        eg2KeyConfigured
                          ? t('settings.eg2ApiKeyReplacePlaceholder')
                          : t('settings.eg2ApiKeyPlaceholder')
                      }
                      aria-describedby="kb-settings-eg2-api-key-hint"
                      onChange={(event: React.ChangeEvent<HTMLInputElement>) => {
                        const value = event.target.value
                        patchForm({
                          eg2ApiKey: value,
                          ...(value.trim() === '' ? {} : { eg2ApiKeyClear: false })
                        })
                      }}
                    />
                    <div className="kb-eg2-apikey-row">
                      <p className="kb-engine-hint" id="kb-settings-eg2-api-key-hint">
                        {eg2KeyConfigured
                          ? t('settings.eg2.apiKeyConfiguredMasked')
                          : t('settings.eg2.apiKeyUnconfigured')}
                        {form.eg2ApiKeyClear ? ` · ${t('settings.eg2.apiKeyWillClear')}` : ''}
                      </p>
                      <div className="kb-eg2-status-actions">
                        {(eg2KeyConfigured || form.eg2ApiKeyClear) && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={busy}
                            aria-pressed={form.eg2ApiKeyClear}
                            onClick={() => patchForm({ eg2ApiKeyClear: !form.eg2ApiKeyClear, eg2ApiKey: '' })}
                          >
                            {form.eg2ApiKeyClear ? t('settings.eg2.apiKeyKeep') : t('settings.eg2.apiKeyClear')}
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={busy || testing}
                          onClick={runTest}
                        >
                          {testing && <IconLoader2 size={14} className="kb-spin" aria-hidden="true" />}
                          <span>{testing ? t('settings.eg2.testing') : t('settings.eg2.test')}</span>
                        </Button>
                      </div>
                    </div>
                  </Field>
                  {testError !== undefined && (
                    <p className="kb-settings-feedback kb-settings-feedback-error" role="alert">
                      {t('settings.eg2.testFailed', { message: testError })}
                    </p>
                  )}
                  {testResult !== undefined && <Eg2TestPanel result={testResult} />}
                </Disclosure>

                <Disclosure
                  id="kb-settings-eg2-advanced"
                  title={t('settings.advanced')}
                  summary={`${t('settings.eg2.advancedSummary')} · ${thresholdsSummary}`}
                >
                  <div className="kb-settings-fields">
                    <Field>
                      <FieldLabel htmlFor="kb-settings-eg2-threshold">
                        {t('settings.eg2MultimodalDistanceThreshold')}
                      </FieldLabel>
                      <Input
                        id="kb-settings-eg2-threshold"
                        type="number"
                        min={0}
                        max={1}
                        step={0.05}
                        inputMode="decimal"
                        value={form.eg2MultimodalDistanceThreshold}
                        disabled={busy}
                        onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
                          patchForm({ eg2MultimodalDistanceThreshold: event.target.value })
                        }
                      />
                      <p className="kb-engine-hint">{t('settings.eg2MultimodalDistanceThresholdHint')}</p>
                    </Field>
                    <Field>
                      <FieldLabel htmlFor="kb-settings-eg2-max-slots">
                        {t('settings.eg2MultimodalMaxSlots')}
                      </FieldLabel>
                      <Input
                        id="kb-settings-eg2-max-slots"
                        type="number"
                        min={1}
                        max={10}
                        step={1}
                        inputMode="numeric"
                        value={form.eg2MultimodalMaxSlots}
                        disabled={busy}
                        onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
                          patchForm({ eg2MultimodalMaxSlots: event.target.value })
                        }
                      />
                      <p className="kb-engine-hint">{t('settings.eg2MultimodalMaxSlotsHint')}</p>
                    </Field>
                  </div>
                  <SettingSwitch
                    label={t('settings.eg2PreferLocalForQuery')}
                    hint={t('settings.eg2PreferLocalForQueryHint')}
                    checked={form.eg2PreferLocalForQuery}
                    disabled={busy}
                    onChange={(checked) => patchForm({ eg2PreferLocalForQuery: checked })}
                  />
                  <SettingSwitch
                    label={t('settings.eg2FallbackTranscribeOnOffline')}
                    hint={t('settings.eg2FallbackTranscribeOnOfflineHint')}
                    checked={form.eg2FallbackTranscribeOnOffline}
                    disabled={busy}
                    onChange={(checked) => patchForm({ eg2FallbackTranscribeOnOffline: checked })}
                  />
                  {renderVectorAutoControls()}
                  {frameworkAligned && renderSyncRow()}
                </Disclosure>
              </div>
            )}

            {form.vectorEngineMode === 'framework' && (
              <Disclosure
                id="kb-settings-vector-auto"
                title={t('settings.vectorAutoSection')}
                summary={thresholdsSummary}
              >
                {renderVectorAutoControls()}
              </Disclosure>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle role="heading" aria-level={2}>{t('settings.processingTitle')}</CardTitle>
          </CardHeader>
          <CardContent className="kb-settings-stack">
            {form.vectorEngineMode === 'eg2' ? (
              <>
                <RadioGroup
                  className="kb-choice-grid"
                  aria-label={t('settings.ingestStrategyLabel')}
                  value={form.eg2IngestStrategy}
                  onValueChange={(value: unknown) => {
                    if (value === 'vector_first' || value === 'transcribe_both') {
                      patchForm({ eg2IngestStrategy: value })
                    }
                  }}
                  disabled={busy}
                >
                  <label className="kb-choice-card">
                    <span className="kb-choice-card-head">
                      <RadioGroupItem value="vector_first" disabled={busy} aria-label={t('settings.ingest.vectorFirst')} />
                      <span className="kb-choice-title">{t('settings.ingest.vectorFirst')}</span>
                    </span>
                    <span className="kb-choice-hint">{t('settings.ingest.vectorFirstHint')}</span>
                  </label>
                  <label className="kb-choice-card">
                    <span className="kb-choice-card-head">
                      <RadioGroupItem value="transcribe_both" disabled={busy} aria-label={t('settings.ingest.transcribeBoth')} />
                      <span className="kb-choice-title">{t('settings.ingest.transcribeBoth')}</span>
                    </span>
                    <span className="kb-choice-hint">{t('settings.ingest.transcribeBothHint')}</span>
                  </label>
                </RadioGroup>
                <p className="kb-engine-hint">{t('settings.ingest.note')}</p>
              </>
            ) : (
              <>
                <SettingSwitch
                  label={t('settings.visionAutoOnUpload')}
                  hint={t('settings.visionAutoOnUploadHint')}
                  checked={form.visionAutoOnUpload}
                  disabled={busy}
                  onChange={(checked) => patchForm({ visionAutoOnUpload: checked })}
                />
                <SettingSwitch
                  label={t('settings.pdfVisionEnabled')}
                  hint={t('settings.pdfVisionEnabledHint')}
                  checked={form.pdfVisionEnabled}
                  disabled={busy}
                  onChange={(checked) => patchForm({ pdfVisionEnabled: checked })}
                />
                <SettingSwitch
                  label={t('settings.audioListenEnabled')}
                  hint={t('settings.audioListenEnabledHint')}
                  checked={form.audioListenEnabled}
                  disabled={busy}
                  onChange={(checked) => patchForm({ audioListenEnabled: checked })}
                />
                <div className="kb-settings-fields">
                  <Field>
                    <FieldLabel htmlFor="kb-settings-pdf-pages">{t('settings.pdfVisionMaxPages')}</FieldLabel>
                    <Input
                      id="kb-settings-pdf-pages"
                      type="number"
                      min={1}
                      max={200}
                      step={1}
                      inputMode="numeric"
                      value={form.pdfVisionMaxPages}
                      disabled={busy}
                      onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
                        patchForm({ pdfVisionMaxPages: event.target.value })
                      }
                    />
                    <p className="kb-engine-hint">{t('settings.pdfVisionMaxPagesHint')}</p>
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="kb-settings-audio-max-mb">{t('settings.audioMaxMb')}</FieldLabel>
                    <Input
                      id="kb-settings-audio-max-mb"
                      type="number"
                      min={1}
                      max={500}
                      step={1}
                      inputMode="numeric"
                      value={form.audioMaxMb}
                      disabled={busy}
                      onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
                        patchForm({ audioMaxMb: event.target.value })
                      }
                    />
                    <p className="kb-engine-hint">{t('settings.audioMaxMbHint')}</p>
                  </Field>
                </div>
                <p className="kb-engine-hint">{t('settings.processing.hint')}</p>
              </>
            )}
          </CardContent>
        </Card>

        {devMode && (
          <Card>
            <CardHeader>
              <CardTitle role="heading" aria-level={2}>{t('settings.devModelTitle')}</CardTitle>
            </CardHeader>
            <CardContent className="kb-settings-stack">
              <p className="kb-engine-hint">{t('settings.devModelHint')}</p>
              <div className="kb-settings-fields">
                <Field>
                  <FieldLabel htmlFor="kb-settings-vision-model">{t('settings.visionModel')}</FieldLabel>
                  <Input
                    id="kb-settings-vision-model"
                    type="text"
                    value={form.visionModel}
                    disabled={busy}
                    placeholder={t('settings.visionModelPlaceholder')}
                    onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
                      patchForm({ visionModel: event.target.value })
                    }
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="kb-settings-listen-model">{t('settings.listenModel')}</FieldLabel>
                  <Input
                    id="kb-settings-listen-model"
                    type="text"
                    value={form.listenModel}
                    disabled={busy}
                    placeholder={t('settings.listenModelPlaceholder')}
                    onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
                      patchForm({ listenModel: event.target.value })
                    }
                  />
                </Field>
              </div>
              <p className="kb-engine-hint">{t('settings.modelRoleHint')}</p>
            </CardContent>
          </Card>
        )}

        {notice !== undefined && !dirty && (
          <p
            className={
              notice.tone === 'permission'
                ? 'kb-muted'
                : notice.tone === 'error'
                  ? 'kb-settings-feedback kb-settings-feedback-error'
                  : 'kb-settings-feedback kb-settings-feedback-success'
            }
            role={notice.tone === 'success' ? 'status' : 'alert'}
          >
            {notice.message}
          </p>
        )}
      </div>

      {children}

      {dirty && (
        <div className="kb-settings-savebar" role="region" aria-label={t('settings.unsavedLabel')}>
          <div className="kb-settings-savebar-info">
            <span className="kb-settings-savebar-text">{t('settings.unsavedChanges')}</span>
            {notice !== undefined && (
              <span
                className={
                  notice.tone === 'permission'
                    ? 'kb-muted'
                    : notice.tone === 'error'
                      ? 'kb-settings-feedback kb-settings-feedback-error'
                      : 'kb-settings-feedback kb-settings-feedback-success'
                }
                role={notice.tone === 'success' ? 'status' : 'alert'}
              >
                {notice.message}
              </span>
            )}
          </div>
          <div className="kb-settings-savebar-actions">
            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={discard}>
              {t('settings.discard')}
            </Button>
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={resetDefaults}>
              {t('settings.resetDefaults')}
            </Button>
            <Button type="button" size="sm" disabled={busy} onClick={save}>
              {pending === 'save' ? t('settings.saving') : t('settings.save')}
            </Button>
          </div>
        </div>
      )}

      {syncConfirmOpen && !dirty && (
        <SyncConfirmDialog onCancel={() => setSyncConfirmOpen(false)} onConfirm={runSync} />
      )}

      <Eg2OnboardingDialog
        open={onboardingOpen}
        onOpenChange={setOnboardingOpen}
        engine={engine}
        savedSettings={view.settings}
        busy={busy}
        onSettingsSaved={handleOnboardingSaved}
        onRefresh={onRefresh}
        {...(onRequestRebuild === undefined ? {} : { onRequestRebuild })}
      />
    </>
  )
}
