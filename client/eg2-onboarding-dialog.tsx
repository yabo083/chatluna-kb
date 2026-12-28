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
  CardFooter,
  CardHeader,
  CardTitle,
  Checkbox,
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
  RadioGroup,
  RadioGroupItem,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  ToggleGroup,
  ToggleGroupItem
} from '@chatluna/ui-kit'
import { useTranslate } from '@chatluna/ui-client/client'
import { IconCheck, IconCopy, IconLoader2 } from '@tabler/icons-react'
import {
  fetchOverview,
  isPermissionError,
  syncFrameworkEmbed,
  testEg2Connection,
  updateKbSettings
} from './api.ts'
import { friendlyErrorMessage } from './friendly-error.ts'
import type {
  KbEg2TestNodeView,
  KbEg2TestRequest,
  KbEg2TestResultView,
  KbEg2Topology,
  KbEngineView,
  KbFrameworkSyncResult,
  KbKbStatsView,
  KbSettings,
  KbSettingsView
} from './types.ts'

type Translate = (key: string, params?: Record<string, unknown>) => string

type WizardStep = 1 | 2 | 3
type OnboardingScenario = 'full-single' | 'light-text' | 'dual-nodes'
type OnboardingNetwork = 'mirror' | 'direct'
type OnboardingOs = 'windows' | 'linux'

interface ScenarioOption {
  id: OnboardingScenario
  titleKey: string
  descKey: string
  endpoint: string
  recommended: boolean
}

interface CommandBlock {
  id: string
  titleKey: string
  code: string
}

interface CommandNote {
  tone: 'warning' | 'info'
  textKey: string
}

interface CommandGroup {
  id: string
  headingKey?: string
  notes: readonly CommandNote[]
  blocks: readonly CommandBlock[]
}

interface CopyState {
  id: string
  ok: boolean
}

type SaveOutcome =
  | { kind: 'no-sync' }
  | { kind: 'sync-success'; result: KbFrameworkSyncResult }
  | { kind: 'sync-unsupported'; result: KbFrameworkSyncResult }
  | { kind: 'sync-not-synced'; result: KbFrameworkSyncResult }
  | { kind: 'sync-error'; message: string }

type OverviewState = 'idle' | 'checking' | 'done' | 'failed'

const STEPS: readonly { id: WizardStep; labelKey: string }[] = [
  { id: 1, labelKey: 'onboarding.step.device' },
  { id: 2, labelKey: 'onboarding.step.commands' },
  { id: 3, labelKey: 'onboarding.step.connect' }
]

const SCENARIOS: readonly ScenarioOption[] = [
  {
    id: 'full-single',
    titleKey: 'onboarding.scenario.full.title',
    descKey: 'onboarding.scenario.full.desc',
    endpoint: 'http://127.0.0.1:18099',
    recommended: true
  },
  {
    id: 'light-text',
    titleKey: 'onboarding.scenario.light.title',
    descKey: 'onboarding.scenario.light.desc',
    endpoint: 'http://127.0.0.1:18089',
    recommended: false
  },
  {
    id: 'dual-nodes',
    titleKey: 'onboarding.scenario.dual.title',
    descKey: 'onboarding.scenario.dual.desc',
    endpoint: 'http://<Node A>:18089 / http://<Node B>:18099',
    recommended: false
  }
]

const SCENARIO_DEFAULTS: Readonly<
  Record<OnboardingScenario, { textUrl: string; multimodalUrl: string }>
> = {
  'full-single': { textUrl: 'http://127.0.0.1:18099', multimodalUrl: '' },
  'light-text': { textUrl: 'http://127.0.0.1:18089', multimodalUrl: '' },
  'dual-nodes': { textUrl: '', multimodalUrl: '' }
}

const EG2_SYNC_MODEL = 'eg2-local:embeddinggemma-2'
const HF_MODEL_ID = 'google/embeddinggemma-2'
const HF_MIRROR_ENDPOINT = 'https://hf-mirror.com'
const TSINGHUA_PYPI = 'https://pypi.tuna.tsinghua.edu.cn/simple'
const SNAPSHOT_PATTERNS = "['*.json','*.safetensors','*.model','*.jinja']"
const LIGHT_MODEL_FILE = 'embeddinggemma-2-UD-Q4_K_XL.gguf'
const LIGHT_MODEL_URL_HF =
  'https://huggingface.co/unsloth/embeddinggemma-2-GGUF/resolve/main/embeddinggemma-2-UD-Q4_K_XL.gguf'
const LIGHT_MODEL_URL_MIRROR =
  'https://hf-mirror.com/unsloth/embeddinggemma-2-GGUF/resolve/main/embeddinggemma-2-UD-Q4_K_XL.gguf'
const LLAMA_RELEASE = 'b13595'
const LLAMA_LINUX_ASSET_URL =
  'https://github.com/ggml-org/llama.cpp/releases/download/b13595/llama-b13595-bin-ubuntu-vulkan-x64.tar.gz'
const LLAMA_GITHUB_PROXY = 'https://ghfast.top/'
const CUDA_DLL_PATH_COMMAND =
  '$env:PATH = "$PWD\\venv\\Lib\\site-packages\\nvidia\\cu13\\bin\\x86_64;$env:PATH"'
const CUDA_LD_LIBRARY_PATH_COMMAND =
  'export LD_LIBRARY_PATH="$(python -c \'import sysconfig; print(sysconfig.get_paths()["purelib"])\')/nvidia/cu13/lib:${LD_LIBRARY_PATH:-}"'

function detectOs(): OnboardingOs {
  if (typeof navigator !== 'undefined' && /windows/i.test(navigator.userAgent)) return 'windows'
  return 'linux'
}

function isHttpUrl(raw: string): boolean {
  const trimmed = raw.trim()
  if (trimmed === '') return false
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function nonEmpty(value: string | null | undefined): string {
  return typeof value === 'string' && value !== '' ? value : ''
}

function isKbIncompatible(kb: KbKbStatsView): boolean {
  const compatible: unknown = kb.embeddingCompatibleWithActiveEngine
  if (compatible === false) return true
  if (compatible === true) return false
  const expected = kb.expectedEmbeddingModel
  return typeof expected === 'string' && expected !== '' && kb.embeddingModel !== expected
}

async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined') {
    const clipboard = navigator.clipboard
    if (clipboard !== undefined && typeof clipboard.writeText === 'function') {
      try {
        await clipboard.writeText(text)
        return true
      } catch {
        // Fall through to the selection-based fallback below.
      }
    }
  }
  try {
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.setAttribute('readonly', '')
    textarea.style.position = 'fixed'
    textarea.style.top = '0'
    textarea.style.left = '0'
    textarea.style.opacity = '0'
    textarea.style.pointerEvents = 'none'
    document.body.appendChild(textarea)
    try {
      textarea.focus()
      textarea.select()
      textarea.setSelectionRange(0, textarea.value.length)
      return document.execCommand('copy')
    } finally {
      textarea.remove()
    }
  } catch {
    return false
  }
}

function fullInstallCommand(os: OnboardingOs, network: OnboardingNetwork): string {
  const activate = os === 'windows' ? '.\\venv\\Scripts\\Activate.ps1' : 'source venv/bin/activate'
  const indexArg = network === 'mirror' ? ` --index-url ${TSINGHUA_PYPI}` : ''
  return [
    'uv venv venv',
    activate,
    `uv pip install${indexArg} egemma2 huggingface-hub "nvidia-cuda-nvrtc>=13.0,<13.5" "nvidia-cublas>=13.0,<13.5"`
  ].join('\n')
}

function fullModelCommand(os: OnboardingOs, network: OnboardingNetwork): string {
  const snapshot =
    `python -c "from huggingface_hub import snapshot_download; ` +
    `snapshot_download('${HF_MODEL_ID}', local_dir='./embeddinggemma-2', allow_patterns=${SNAPSHOT_PATTERNS})"`
  if (network !== 'mirror') return snapshot
  const envLines =
    os === 'windows'
      ? [`$env:HF_ENDPOINT = "${HF_MIRROR_ENDPOINT}"`, '$env:HF_HUB_DISABLE_XET = "1"']
      : [`export HF_ENDPOINT=${HF_MIRROR_ENDPOINT}`, 'export HF_HUB_DISABLE_XET=1']
  return [...envLines, snapshot].join('\n')
}

function lightModelCommand(os: OnboardingOs, network: OnboardingNetwork): string {
  const url = network === 'mirror' ? LIGHT_MODEL_URL_MIRROR : LIGHT_MODEL_URL_HF
  const curl = os === 'windows' ? 'curl.exe' : 'curl'
  return `${curl} -fL -o ${LIGHT_MODEL_FILE} ${url}`
}

function lightLlamaDownloadCommand(network: OnboardingNetwork): string {
  const url =
    network === 'mirror' ? `${LLAMA_GITHUB_PROXY}${LLAMA_LINUX_ASSET_URL}` : LLAMA_LINUX_ASSET_URL
  const archive = `llama-${LLAMA_RELEASE}.tar.gz`
  return [
    `curl -fL -o ${archive} ${url}`,
    `mkdir -p llama-${LLAMA_RELEASE} && tar -xzf ${archive} -C llama-${LLAMA_RELEASE}`
  ].join('\n')
}

function lightStartCommand(os: OnboardingOs): string {
  const flags =
    '--host 127.0.0.1 --port 18089 --embeddings -fa on -ngl 99 -c 8192 -b 8192 -ub 8192 ' +
    `--model ${LIGHT_MODEL_FILE} --alias eg2-text`
  if (os === 'windows') return `llama-server.exe ${flags}`
  return [
    `LLAMA_DIR="$(dirname "$(find ./llama-${LLAMA_RELEASE} -type f -name llama-server -print -quit)")"`,
    'export PATH="$LLAMA_DIR:$PATH"',
    'export LD_LIBRARY_PATH="$LLAMA_DIR:${LD_LIBRARY_PATH:-}"',
    `llama-server ${flags}`
  ].join('\n')
}

function fullStartCommand(os: OnboardingOs, reachableNodeB: boolean): string {
  const lines: string[] = []
  if (reachableNodeB) {
    lines.push(
      os === 'windows'
        ? '$env:EGEMMA2_API_KEY = "<your-api-key>"'
        : 'export EGEMMA2_API_KEY="<your-api-key>"'
    )
  }
  if (os === 'windows') lines.push(CUDA_DLL_PATH_COMMAND)
  else lines.push(CUDA_LD_LIBRARY_PATH_COMMAND)
  const bindHttp = reachableNodeB ? '0.0.0.0:18099' : '127.0.0.1:18099'
  lines.push(
    `egemma2 --device cuda --bf16 --model-dir ./embeddinggemma-2 serve --http ${bindHttp}`
  )
  return lines.join('\n')
}

function fullCommandBlocks(
  prefix: string,
  os: OnboardingOs,
  network: OnboardingNetwork,
  reachableNodeB = false
): CommandBlock[] {
  return [
    {
      id: `${prefix}-install`,
      titleKey: 'onboarding.cmd.full.install',
      code: fullInstallCommand(os, network)
    },
    {
      id: `${prefix}-model`,
      titleKey: 'onboarding.cmd.full.model',
      code: fullModelCommand(os, network)
    },
    {
      id: `${prefix}-start`,
      titleKey: 'onboarding.cmd.full.start',
      code: fullStartCommand(os, reachableNodeB)
    }
  ]
}

function lightCommandBlocks(prefix: string, os: OnboardingOs, network: OnboardingNetwork): CommandBlock[] {
  const blocks: CommandBlock[] = [
    {
      id: `${prefix}-model`,
      titleKey: 'onboarding.cmd.light.model',
      code: lightModelCommand(os, network)
    }
  ]
  if (os === 'linux') {
    blocks.push({
      id: `${prefix}-llama`,
      titleKey: 'onboarding.cmd.light.llama',
      code: lightLlamaDownloadCommand(network)
    })
  }
  blocks.push({
    id: `${prefix}-start`,
    titleKey: 'onboarding.cmd.light.start',
    code: lightStartCommand(os)
  })
  return blocks
}

function fullCommandNotes(os: OnboardingOs): CommandNote[] {
  const notes: CommandNote[] = [
    { tone: 'warning', textKey: 'onboarding.cmd.full.cudaHint' },
    { tone: 'warning', textKey: 'onboarding.cmd.full.bf16Hint' }
  ]
  notes.push({
    tone: 'info',
    textKey: os === 'windows' ? 'onboarding.cmd.full.windowsHint' : 'onboarding.cmd.full.linuxHint'
  })
  return notes
}

function lightCommandNotes(
  os: OnboardingOs,
  network: OnboardingNetwork,
  includeDualHint: boolean
): CommandNote[] {
  const notes: CommandNote[] = []
  if (includeDualHint) notes.push({ tone: 'info', textKey: 'onboarding.cmd.dual.nodeAHint' })
  notes.push({
    tone: 'info',
    textKey: os === 'windows' ? 'onboarding.cmd.light.windowsHint' : 'onboarding.cmd.light.linuxHint'
  })
  if (network === 'mirror' && os === 'linux') {
    notes.push({ tone: 'info', textKey: 'onboarding.cmd.light.proxyHint' })
  }
  return notes
}

function buildCommandGroups(
  scenario: OnboardingScenario,
  os: OnboardingOs,
  network: OnboardingNetwork
): CommandGroup[] {
  if (scenario === 'dual-nodes') {
    return [
      {
        id: 'dual-node-a',
        headingKey: 'onboarding.commands.nodeA',
        notes: lightCommandNotes('linux', network, true),
        blocks: lightCommandBlocks('node-a', 'linux', network)
      },
      {
        id: 'dual-node-b',
        headingKey: 'onboarding.commands.nodeB',
        notes: [
          { tone: 'warning', textKey: 'onboarding.cmd.dual.nodeBHint' },
          ...fullCommandNotes(os)
        ],
        blocks: fullCommandBlocks('node-b', os, network, true)
      }
    ]
  }
  if (scenario === 'light-text') {
    return [
      {
        id: 'light',
        notes: lightCommandNotes(os, network, false),
        blocks: lightCommandBlocks('light', os, network)
      }
    ]
  }
  return [
    {
      id: 'full',
      notes: fullCommandNotes(os),
      blocks: fullCommandBlocks('full', os, network)
    }
  ]
}

function nodeRoleLabel(role: KbEg2TestNodeView['role'], t: Translate): string {
  if (role === 'single') return t('settings.eg2.test.role.single')
  if (role === 'text') return t('settings.eg2.test.role.text')
  return t('settings.eg2.test.role.multimodal')
}

function CommandBlockView({
  block,
  state,
  disabled,
  onCopy
}: {
  block: CommandBlock
  state: CopyState | undefined
  disabled: boolean
  onCopy(id: string, code: string): void
}) {
  const t = useTranslate('kb')
  const titleId = `${block.id}-title`
  const copied = state !== undefined && state.id === block.id ? state : undefined
  let copyLabel = t('onboarding.commands.copy')
  if (copied !== undefined) {
    copyLabel = copied.ok ? t('onboarding.commands.copied') : t('onboarding.commands.copyFailed')
  }
  return (
    <Card size="sm" className="kb-onboarding-command">
      <CardHeader className="kb-onboarding-command-head">
        <CardTitle id={titleId} className="kb-onboarding-command-title">
          {t(block.titleKey)}
        </CardTitle>
        <CardAction>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="kb-onboarding-copy"
            disabled={disabled}
            aria-describedby={titleId}
            onClick={() => onCopy(block.id, block.code)}
          >
            {copied !== undefined && copied.ok ? (
              <IconCheck size={14} aria-hidden="true" />
            ) : (
              <IconCopy size={14} aria-hidden="true" />
            )}
            <span aria-live="polite">{copyLabel}</span>
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="kb-onboarding-command-body">
        <pre className="kb-onboarding-command-code" tabIndex={0}>
          <code>{block.code}</code>
        </pre>
        {copied !== undefined && !copied.ok && (
          <Alert variant="destructive" className="kb-onboarding-copy-error">
            <AlertDescription>{t('onboarding.commands.copyFailed')}</AlertDescription>
          </Alert>
        )}
      </CardContent>
    </Card>
  )
}

function OutcomeMessage({ outcome }: { outcome: SaveOutcome }) {
  const t = useTranslate('kb')
  if (outcome.kind === 'no-sync') {
    return (
      <Alert
        className="kb-onboarding-outcome"
        data-tone="success"
        role="status"
        aria-live="polite"
      >
        <AlertTitle className="kb-onboarding-outcome-title">
          {t('onboarding.outcome.noSync')}
        </AlertTitle>
        <AlertDescription className="kb-engine-hint">
          {t('onboarding.outcome.noSyncHint')}
        </AlertDescription>
      </Alert>
    )
  }
  if (outcome.kind === 'sync-error') {
    return (
      <Alert
        variant="destructive"
        className="kb-onboarding-outcome"
        role="status"
        aria-live="polite"
      >
        <AlertTitle className="kb-onboarding-outcome-title">
          {t('onboarding.outcome.syncError', { message: outcome.message })}
        </AlertTitle>
      </Alert>
    )
  }
  const result = outcome.result
  const reason = nonEmpty(result.reason) || t('settings.sync.noReason')
  if (outcome.kind === 'sync-unsupported') {
    const manualModel = nonEmpty(result.modelAddress) || EG2_SYNC_MODEL
    return (
      <Alert
        className="kb-onboarding-outcome"
        data-tone="warning"
        role="status"
        aria-live="polite"
      >
        <AlertTitle className="kb-onboarding-outcome-title">
          {t('onboarding.outcome.syncUnsupported', { reason })}
        </AlertTitle>
        <AlertDescription className="kb-engine-hint">
          {t('onboarding.outcome.syncManual', { model: manualModel })}
        </AlertDescription>
      </Alert>
    )
  }
  if (outcome.kind === 'sync-not-synced') {
    return (
      <Alert
        className="kb-onboarding-outcome"
        data-tone="warning"
        role="status"
        aria-live="polite"
      >
        <AlertTitle className="kb-onboarding-outcome-title">
          {t('onboarding.outcome.syncNotSynced', { reason })}
        </AlertTitle>
      </Alert>
    )
  }
  const model = nonEmpty(result.modelAddress) || EG2_SYNC_MODEL
  const previous = nonEmpty(result.previousEmbedModel) || t('engine.unset')
  return (
    <Alert
      className="kb-onboarding-outcome"
      data-tone="success"
      role="status"
      aria-live="polite"
    >
      <AlertTitle className="kb-onboarding-outcome-title">
        {t('onboarding.outcome.syncDone', { model, previous })}
      </AlertTitle>
    </Alert>
  )
}

export function Eg2OnboardingDialog({
  open,
  onOpenChange,
  engine,
  savedSettings,
  busy,
  onSettingsSaved,
  onRefresh,
  onRequestRebuild
}: {
  open: boolean
  onOpenChange(open: boolean): void
  engine: KbEngineView | undefined
  savedSettings: KbSettings | undefined
  busy?: boolean
  onSettingsSaved(updated: KbSettingsView): void
  onRefresh(): void
  onRequestRebuild?(): void
}) {
  const t = useTranslate('kb')
  const [step, setStep] = React.useState<WizardStep>(1)
  const [scenario, setScenario] = React.useState<OnboardingScenario>('full-single')
  const [network, setNetwork] = React.useState<OnboardingNetwork>('mirror')
  const [os, setOs] = React.useState<OnboardingOs>(() => detectOs())
  const [textUrl, setTextUrl] = React.useState('http://127.0.0.1:18099')
  const [multimodalUrl, setMultimodalUrl] = React.useState('')
  const [apiKey, setApiKey] = React.useState('')
  const [testing, setTesting] = React.useState(false)
  const [testResult, setTestResult] = React.useState<KbEg2TestResultView>()
  const [testError, setTestError] = React.useState<string>()
  const [consent, setConsent] = React.useState(false)
  const [saving, setSaving] = React.useState(false)
  const [syncing, setSyncing] = React.useState(false)
  const [saved, setSaved] = React.useState(false)
  const [saveError, setSaveError] = React.useState<string>()
  const [outcome, setOutcome] = React.useState<SaveOutcome>()
  const [copyState, setCopyState] = React.useState<CopyState>()
  const [overviewState, setOverviewState] = React.useState<OverviewState>('idle')
  const [rebuildKbs, setRebuildKbs] = React.useState<KbKbStatsView[]>([])
  const aliveRef = React.useRef(true)
  const testSeqRef = React.useRef(0)
  const overviewSeqRef = React.useRef(0)
  const copyTimerRef = React.useRef<number | undefined>(undefined)

  React.useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      if (copyTimerRef.current !== undefined) {
        window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = undefined
      }
    }
  }, [])

  React.useEffect(() => {
    testSeqRef.current += 1
    overviewSeqRef.current += 1
    if (!open) {
      setTesting(false)
      return
    }
    const defaults = SCENARIO_DEFAULTS['full-single']
    if (copyTimerRef.current !== undefined) {
      window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = undefined
    }
    setStep(1)
    setScenario('full-single')
    setNetwork('mirror')
    setOs(detectOs())
    setTextUrl(defaults.textUrl)
    setMultimodalUrl(defaults.multimodalUrl)
    setApiKey('')
    setTesting(false)
    setTestResult(undefined)
    setTestError(undefined)
    setConsent(false)
    setSaving(false)
    setSyncing(false)
    setSaved(false)
    setSaveError(undefined)
    setOutcome(undefined)
    setCopyState(undefined)
    setOverviewState('idle')
    setRebuildKbs([])
  }, [open])

  const locked = busy === true || saving || syncing
  const dual = scenario === 'dual-nodes'
  const textUrlValid = isHttpUrl(textUrl)
  const multimodalUrlValid = !dual || isHttpUrl(multimodalUrl)
  const urlsValid = textUrlValid && multimodalUrlValid
  const testPassed = testResult !== undefined && testResult.ok && testResult.dimension === 768
  const savedKeyConfigured = savedSettings !== undefined && savedSettings.eg2ApiKey !== ''
  const currentFrameworkEmbed =
    engine !== undefined && engine.frameworkEmbedModel !== null && engine.frameworkEmbedModel !== ''
      ? engine.frameworkEmbedModel
      : t('engine.unset')
  const showRebuild = saved && overviewState === 'done' && rebuildKbs.length > 0
  const textUrlShowInvalid = textUrl.trim() !== '' && !textUrlValid
  const multimodalUrlShowInvalid = dual && multimodalUrl.trim() !== '' && !multimodalUrlValid
  const commandGroups = React.useMemo(
    () => buildCommandGroups(scenario, os, network),
    [scenario, os, network]
  )
  const textUrlPlaceholder = dual
    ? t('onboarding.url.nodeAPlaceholder')
    : SCENARIO_DEFAULTS[scenario].textUrl

  const clearCopy = () => {
    if (copyTimerRef.current !== undefined) {
      window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = undefined
    }
    setCopyState(undefined)
  }

  const invalidateTest = () => {
    testSeqRef.current += 1
    setTesting(false)
    setTestResult(undefined)
    setTestError(undefined)
    setConsent(false)
  }

  const selectScenario = (next: OnboardingScenario) => {
    if (locked || saved) return
    setScenario(next)
    const defaults = SCENARIO_DEFAULTS[next]
    setTextUrl(defaults.textUrl)
    setMultimodalUrl(defaults.multimodalUrl)
    invalidateTest()
    setSaveError(undefined)
    setOutcome(undefined)
    clearCopy()
  }

  const selectNetwork = (next: OnboardingNetwork) => {
    if (locked || saved) return
    setNetwork(next)
    clearCopy()
  }

  const selectOs = (next: OnboardingOs) => {
    if (locked || saved) return
    setOs(next)
    clearCopy()
  }

  const handleStepChange = (value: string | number) => {
    if (typeof value !== 'number') return
    if (value !== 1 && value !== 2 && value !== 3) return
    if (locked || saved) return
    if (value === step) return
    if (value !== step - 1 && value !== step + 1) return
    setStep(value)
    clearCopy()
  }

  const editUrl = (which: 'text' | 'multimodal', value: string) => {
    if (which === 'text') setTextUrl(value)
    else setMultimodalUrl(value)
    invalidateTest()
    setSaveError(undefined)
    setOutcome(undefined)
  }

  const editApiKey = (value: string) => {
    setApiKey(value)
    invalidateTest()
    setSaveError(undefined)
    setOutcome(undefined)
  }

  const handleCopy = (id: string, code: string) => {
    copyText(code).then((ok) => {
      if (!aliveRef.current) return
      if (copyTimerRef.current !== undefined) {
        window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = undefined
      }
      setCopyState({ id, ok })
      if (ok) {
        copyTimerRef.current = window.setTimeout(() => {
          if (!aliveRef.current) return
          copyTimerRef.current = undefined
          setCopyState(undefined)
        }, 1800)
      }
    })
  }

  const runTest = () => {
    if (!urlsValid || testing || locked || saved) return
    const topology: KbEg2Topology = scenario === 'dual-nodes' ? 'dual' : 'single'
    const input: KbEg2TestRequest = { topology }
    input.textUrl = textUrl.trim()
    if (topology === 'dual') input.multimodalUrl = multimodalUrl.trim()
    else if (scenario === 'light-text') input.requireMultimodal = false
    const typedKey = apiKey.trim()
    if (typedKey !== '') input.apiKey = typedKey
    const seq = testSeqRef.current + 1
    testSeqRef.current = seq
    setTesting(true)
    setTestResult(undefined)
    setTestError(undefined)
    setConsent(false)
    setSaveError(undefined)
    testEg2Connection(input)
      .then(
        (result) => {
          if (!aliveRef.current || seq !== testSeqRef.current) return
          setTestResult(result)
        },
        (reason: unknown) => {
          if (!aliveRef.current || seq !== testSeqRef.current) return
          setTestError(friendlyErrorMessage(reason, t))
        }
      )
      .finally(() => {
        if (aliveRef.current && seq === testSeqRef.current) setTesting(false)
      })
  }

  const refreshOverviewState = () => {
    const seq = overviewSeqRef.current + 1
    overviewSeqRef.current = seq
    setOverviewState('checking')
    setRebuildKbs([])
    fetchOverview().then(
      (overview) => {
        if (!aliveRef.current || seq !== overviewSeqRef.current) return
        setRebuildKbs(overview.kbs.filter(isKbIncompatible))
        setOverviewState('done')
      },
      () => {
        if (!aliveRef.current || seq !== overviewSeqRef.current) return
        setRebuildKbs([])
        setOverviewState('failed')
      }
    )
  }

  const save = () => {
    if (!testPassed || locked || saved) return
    const topology: KbEg2Topology = scenario === 'dual-nodes' ? 'dual' : 'single'
    const patch: Partial<KbSettings> = {
      vectorEngineMode: 'eg2',
      eg2Enabled: true,
      eg2Topology: topology,
      eg2TextUrl: textUrl.trim()
    }
    if (topology === 'dual') patch.eg2MultimodalUrl = multimodalUrl.trim()
    if (scenario === 'light-text') patch.eg2DirectMultimodalIndex = false
    const typedKey = apiKey.trim()
    if (typedKey !== '') patch.eg2ApiKey = typedKey
    const shouldSync = consent
    setSaving(true)
    setSaveError(undefined)
    setOutcome(undefined)
    updateKbSettings(patch).then(
      (updated) => {
        if (!aliveRef.current) return
        setSaving(false)
        setSaved(true)
        onSettingsSaved(updated)
        if (!shouldSync) {
          setOutcome({ kind: 'no-sync' })
          onRefresh()
          refreshOverviewState()
          return
        }
        setSyncing(true)
        syncFrameworkEmbed()
          .then(
            (result) => {
              if (!aliveRef.current) return
              if (result.supported && result.synced) {
                setOutcome({ kind: 'sync-success', result })
                return
              }
              if (!result.supported) {
                setOutcome({ kind: 'sync-unsupported', result })
                return
              }
              setOutcome({ kind: 'sync-not-synced', result })
            },
            (reason: unknown) => {
              if (!aliveRef.current) return
              setOutcome({ kind: 'sync-error', message: friendlyErrorMessage(reason, t) })
            }
          )
          .finally(() => {
            if (!aliveRef.current) return
            setSyncing(false)
            onRefresh()
            refreshOverviewState()
          })
      },
      (reason: unknown) => {
        if (!aliveRef.current) return
        setSaving(false)
        if (isPermissionError(reason)) setSaveError(t('onboarding.save.permissionDenied'))
        else setSaveError(t('onboarding.save.failed', { message: friendlyErrorMessage(reason, t) }))
      }
    )
  }

  const overviewChecking = overviewState === 'checking' || (saved && overviewState === 'idle')

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && (saving || syncing || overviewChecking)) return
    onOpenChange(nextOpen)
  }

  const closeDialog = () => {
    if (saving || syncing || overviewChecking) return
    onOpenChange(false)
  }

  const goNext = () => {
    if (locked || saved) return
    setStep((current) => {
      if (current === 1) return 2
      if (current === 2) return 3
      return current
    })
    clearCopy()
  }

  const goBack = () => {
    if (locked || saved) return
    setStep((current) => {
      if (current === 3) return 2
      if (current === 2) return 1
      return current
    })
    clearCopy()
  }

  const testPassedMessage = testPassed ? t('onboarding.test.passed') : t('onboarding.test.failed')
  const resultDimMismatch =
    testResult !== undefined && testResult.ok && testResult.dimension !== 768
  const testErrorText = testResult !== undefined ? nonEmpty(testResult.error) : ''
  let textUrlHint = t('onboarding.url.singleHint')
  if (dual) textUrlHint = t('onboarding.url.nodeAHint')
  else if (scenario === 'light-text') textUrlHint = t('onboarding.url.singleLightHint')

  const renderFooter = () => {
    if (saved) {
      if (showRebuild) return null
      if (syncing) {
        return (
          <DialogFooter className="kb-onboarding-footer">
            <div className="kb-onboarding-footer-actions">
              <Button type="button" size="sm" disabled>
                <IconLoader2 size={14} className="kb-spin" aria-hidden="true" />
                <span>{t('onboarding.save.syncing')}</span>
              </Button>
            </div>
          </DialogFooter>
        )
      }
      if (overviewState === 'checking' || overviewState === 'idle') {
        return (
          <DialogFooter className="kb-onboarding-footer">
            <div className="kb-onboarding-footer-actions">
              <Button type="button" size="sm" disabled>
                <IconLoader2 size={14} className="kb-spin" aria-hidden="true" />
                <span>{t('onboarding.overview.checking')}</span>
              </Button>
            </div>
          </DialogFooter>
        )
      }
      return (
        <DialogFooter className="kb-onboarding-footer">
          <div className="kb-onboarding-footer-actions">
            <Button type="button" size="sm" onClick={closeDialog} disabled={saving || syncing}>
              <span>{t('onboarding.done')}</span>
            </Button>
          </div>
        </DialogFooter>
      )
    }
    return (
      <DialogFooter className="kb-onboarding-footer">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="kb-onboarding-retreat"
          disabled={locked}
          onClick={closeDialog}
        >
          {t('onboarding.stayStandard')}
        </Button>
        <div className="kb-onboarding-footer-actions">
          {step > 1 && (
            <Button type="button" variant="outline" size="sm" disabled={locked} onClick={goBack}>
              {t('onboarding.back')}
            </Button>
          )}
          {step === 1 && (
            <Button type="button" size="sm" disabled={locked} onClick={goNext}>
              {t('onboarding.next')}
            </Button>
          )}
          {step === 2 && (
            <Button type="button" size="sm" disabled={locked} onClick={goNext}>
              {t('onboarding.nextToConnect')}
            </Button>
          )}
          {step === 3 && (
            <Button
              type="button"
              size="sm"
              disabled={!testPassed || locked || saved}
              onClick={save}
            >
              {saving && <IconLoader2 size={14} className="kb-spin" aria-hidden="true" />}
              <span>{saving ? t('onboarding.save.saving') : t('onboarding.save.action')}</span>
            </Button>
          )}
        </div>
      </DialogFooter>
    )
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="kb-onboarding-dialog flex sm:max-w-3xl">
        <DialogHeader className="kb-onboarding-header">
          <DialogTitle>{t('onboarding.title')}</DialogTitle>
          <DialogDescription>{t('onboarding.description')}</DialogDescription>
        </DialogHeader>
        <Tabs value={step} onValueChange={handleStepChange} className="kb-onboarding-tabs">
          <TabsList
            variant="line"
            className="kb-onboarding-steps"
            aria-label={t('onboarding.stepsLabel')}
          >
            {STEPS.map((item) => {
              let state: 'done' | 'active' | 'todo' = 'todo'
              if (item.id < step) state = 'done'
              else if (item.id === step) state = 'active'
              const reachable = item.id === step || item.id === step - 1 || item.id === step + 1
              return (
                <TabsTrigger
                  key={item.id}
                  value={item.id}
                  className="kb-onboarding-step"
                  data-state={state}
                  aria-current={item.id === step ? 'step' : undefined}
                  disabled={locked || saved || !reachable}
                >
                  <span className="kb-onboarding-step-index" aria-hidden="true">
                    {item.id < step ? <IconCheck size={13} /> : item.id}
                  </span>
                  <span className="kb-onboarding-step-label">{t(item.labelKey)}</span>
                </TabsTrigger>
              )
            })}
          </TabsList>
          <Progress
            className="kb-onboarding-progress"
            value={Math.round((step / STEPS.length) * 100)}
            max={100}
            aria-label={t('onboarding.stepsLabel')}
          />

          <div className="kb-onboarding-body">
            <TabsContent value={1} className="kb-onboarding-step-panel">
              <div className="kb-onboarding-section-head">
                <h3 className="kb-onboarding-heading">{t('onboarding.device.heading')}</h3>
                <p className="kb-onboarding-hint">{t('onboarding.device.hint')}</p>
              </div>
              <RadioGroup
                className="kb-onboarding-scenarios"
                aria-label={t('onboarding.device.heading')}
                value={scenario}
                onValueChange={(value) => {
                  if (
                    typeof value === 'string' &&
                    (value === 'full-single' || value === 'light-text' || value === 'dual-nodes')
                  ) {
                    selectScenario(value)
                  }
                }}
                disabled={locked || saved}
              >
                {SCENARIOS.map((option) => {
                  const selected = option.id === scenario
                  const inputId = `kb-onboarding-scenario-${option.id}`
                  return (
                    <label
                      key={option.id}
                      htmlFor={inputId}
                      className="kb-onboarding-scenario"
                      data-state={selected ? 'checked' : 'unchecked'}
                      data-disabled={locked || saved ? 'true' : undefined}
                      onClick={() => {
                        if (selected) selectScenario(option.id)
                      }}
                    >
                      <span className="kb-onboarding-scenario-head">
                        <RadioGroupItem
                          id={inputId}
                          value={option.id}
                          className="kb-onboarding-scenario-radio"
                          aria-label={t(option.titleKey)}
                        />
                        <span className="kb-onboarding-scenario-title">
                          {t(option.titleKey)}
                        </span>
                        {option.recommended && (
                          <Badge variant="secondary" className="kb-onboarding-scenario-badge">
                            {t('onboarding.device.recommended')}
                          </Badge>
                        )}
                      </span>
                      <span className="kb-onboarding-scenario-desc">{t(option.descKey)}</span>
                      <span className="kb-onboarding-scenario-meta">
                        {t('onboarding.device.endpoint', { url: option.endpoint })}
                      </span>
                    </label>
                  )
                })}
              </RadioGroup>
            </TabsContent>

            <TabsContent value={2} className="kb-onboarding-step-panel">
              <div className="kb-onboarding-section-head">
                <h3 className="kb-onboarding-heading">{t('onboarding.commands.heading')}</h3>
                <p className="kb-onboarding-hint">{t('onboarding.commands.hint')}</p>
              </div>
              <div className="kb-onboarding-toggles">
                <div className="kb-onboarding-toggle-group">
                  <span className="kb-onboarding-toggle-label" id="kb-onboarding-network-label">
                    {t('onboarding.network.label')}
                  </span>
                  <ToggleGroup
                    className="kb-onboarding-toggle"
                    aria-labelledby="kb-onboarding-network-label"
                    value={[network]}
                    onValueChange={(next) => {
                      const picked = next[0]
                      if (picked === 'mirror' || picked === 'direct') selectNetwork(picked)
                      else if (next.length === 0) selectNetwork(network)
                    }}
                    disabled={locked || saved}
                  >
                    <ToggleGroupItem value="mirror" disabled={locked || saved}>
                      {t('onboarding.network.mirror')}
                    </ToggleGroupItem>
                    <ToggleGroupItem value="direct" disabled={locked || saved}>
                      {t('onboarding.network.direct')}
                    </ToggleGroupItem>
                  </ToggleGroup>
                  <p className="kb-onboarding-toggle-hint">
                    {network === 'mirror'
                      ? t('onboarding.network.mirrorHint')
                      : t('onboarding.network.directHint')}
                  </p>
                </div>
                <div className="kb-onboarding-toggle-group">
                  <span className="kb-onboarding-toggle-label" id="kb-onboarding-os-label">
                    {t('onboarding.os.label')}
                  </span>
                  <ToggleGroup
                    className="kb-onboarding-toggle"
                    aria-labelledby="kb-onboarding-os-label"
                    value={[os]}
                    onValueChange={(next) => {
                      const picked = next[0]
                      if (picked === 'windows' || picked === 'linux') selectOs(picked)
                      else if (next.length === 0) selectOs(os)
                    }}
                    disabled={locked || saved}
                  >
                    <ToggleGroupItem value="windows" disabled={locked || saved}>
                      {t('onboarding.os.windows')}
                    </ToggleGroupItem>
                    <ToggleGroupItem value="linux" disabled={locked || saved}>
                      {t('onboarding.os.linux')}
                    </ToggleGroupItem>
                  </ToggleGroup>
                </div>
              </div>
              {commandGroups.map((group) => (
                <section key={group.id} className="kb-onboarding-command-group">
                  {group.headingKey !== undefined && (
                    <h4 className="kb-onboarding-command-group-title">{t(group.headingKey)}</h4>
                  )}
                  {group.notes.map((note) => (
                    <Alert
                      key={note.textKey}
                      className="kb-onboarding-note"
                      data-tone={note.tone}
                      role="note"
                    >
                      <AlertDescription>{t(note.textKey)}</AlertDescription>
                    </Alert>
                  ))}
                  {group.blocks.map((block) => (
                    <CommandBlockView
                      key={block.id}
                      block={block}
                      state={copyState}
                      disabled={locked}
                      onCopy={handleCopy}
                    />
                  ))}
                </section>
              ))}
            </TabsContent>

            <TabsContent value={3} className="kb-onboarding-step-panel">
              <div className="kb-onboarding-section-head">
                <h3 className="kb-onboarding-heading">{t('onboarding.connect.heading')}</h3>
                <p className="kb-onboarding-hint">{t('onboarding.connect.hint')}</p>
              </div>
              <div className="kb-onboarding-fields">
                <Field>
                  <FieldLabel htmlFor="kb-onboarding-text-url">
                    {dual ? t('onboarding.url.nodeA') : t('onboarding.url.single')}
                  </FieldLabel>
                  <Input
                    id="kb-onboarding-text-url"
                    type="url"
                    inputMode="url"
                    spellCheck={false}
                    value={textUrl}
                    disabled={locked || saved}
                    placeholder={textUrlPlaceholder}
                    aria-invalid={textUrlShowInvalid}
                    aria-describedby="kb-onboarding-text-url-hint"
                    onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
                      editUrl('text', event.target.value)
                    }
                  />
                  <p className="kb-engine-hint" id="kb-onboarding-text-url-hint">
                    {textUrlHint}
                  </p>
                  {textUrlShowInvalid && (
                    <Alert variant="destructive">
                      <AlertDescription>{t('onboarding.url.invalid')}</AlertDescription>
                    </Alert>
                  )}
                </Field>
                {dual && (
                  <Field>
                    <FieldLabel htmlFor="kb-onboarding-multimodal-url">
                      {t('onboarding.url.nodeB')}
                    </FieldLabel>
                    <Input
                      id="kb-onboarding-multimodal-url"
                      type="url"
                      inputMode="url"
                      spellCheck={false}
                      value={multimodalUrl}
                      disabled={locked || saved}
                      placeholder={t('onboarding.url.nodeBPlaceholder')}
                      aria-invalid={multimodalUrlShowInvalid}
                      aria-describedby="kb-onboarding-multimodal-url-hint"
                      onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
                        editUrl('multimodal', event.target.value)
                      }
                    />
                    <p className="kb-engine-hint" id="kb-onboarding-multimodal-url-hint">
                      {t('onboarding.url.nodeBHint')}
                    </p>
                    {multimodalUrlShowInvalid && (
                      <Alert variant="destructive">
                        <AlertDescription>{t('onboarding.url.invalid')}</AlertDescription>
                      </Alert>
                    )}
                  </Field>
                )}
                <Field>
                  <FieldLabel htmlFor="kb-onboarding-api-key">{t('onboarding.apiKey.label')}</FieldLabel>
                  <Input
                    id="kb-onboarding-api-key"
                    type="password"
                    autoComplete="new-password"
                    spellCheck={false}
                    value={apiKey}
                    disabled={locked || saved}
                    placeholder={
                      savedKeyConfigured
                        ? t('onboarding.apiKey.placeholderSaved')
                        : t('onboarding.apiKey.placeholderEmpty')
                    }
                    aria-describedby="kb-onboarding-api-key-hint"
                    onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
                      editApiKey(event.target.value)
                    }
                  />
                  <p className="kb-engine-hint" id="kb-onboarding-api-key-hint">
                    {t('onboarding.apiKey.hint')}
                  </p>
                </Field>
              </div>

              <div className="kb-onboarding-test">
                <Button
                  type="button"
                  variant="outline"
                  disabled={!urlsValid || testing || locked || saved}
                  onClick={runTest}
                >
                  {testing && <IconLoader2 size={14} className="kb-spin" aria-hidden="true" />}
                  <span>{testing ? t('onboarding.test.testing') : t('onboarding.test.action')}</span>
                </Button>
                {testError !== undefined && (
                  <Alert variant="destructive">
                    <AlertDescription>
                      {t('onboarding.test.failedWithMessage', { message: testError })}
                    </AlertDescription>
                  </Alert>
                )}
                {testResult !== undefined && (
                  <Alert
                    variant={testPassed ? 'default' : 'destructive'}
                    className="kb-onboarding-test-result"
                    data-tone={testPassed ? 'success' : 'danger'}
                    role="status"
                    aria-live="polite"
                  >
                    <div className="kb-onboarding-test-head">
                      <Badge
                        variant={testPassed ? 'secondary' : 'destructive'}
                        className="kb-eg2-badge"
                        data-tone={testPassed ? 'success' : 'danger'}
                      >
                        <span
                          className="kb-status-dot"
                          data-tone={testPassed ? 'success' : 'danger'}
                          aria-hidden="true"
                        />
                        <span>{testPassedMessage}</span>
                      </Badge>
                      {testResult.dimension !== null && (
                        <span className="kb-num">
                          {t('settings.eg2.test.dimension', { dim: testResult.dimension })}
                        </span>
                      )}
                      {testResult.latencyMs !== null && (
                        <span className="kb-num">
                          {t('settings.eg2.latencyMs', { value: testResult.latencyMs })}
                        </span>
                      )}
                    </div>
                    {testErrorText !== '' && !testPassed && (
                      <p className="kb-onboarding-test-node-error">{testErrorText}</p>
                    )}
                    {resultDimMismatch && (
                      <p className="kb-onboarding-test-node-error">
                        {t('onboarding.test.dimensionMismatch', {
                          dim: testResult.dimension ?? 0
                        })}
                      </p>
                    )}
                    {testResult.nodes.length > 0 && (
                      <ul className="kb-onboarding-test-nodes">
                        {testResult.nodes.map((node, index) => (
                          <li key={`${node.role}-${index}`} className="kb-onboarding-test-node">
                            <span
                              className="kb-status-dot"
                              data-tone={node.online ? 'success' : 'danger'}
                              aria-hidden="true"
                            />
                            <span>{nodeRoleLabel(node.role, t)}</span>
                            <span className="kb-num">
                              {node.online
                                ? t('settings.eg2.state.online')
                                : t('settings.eg2.state.offline')}
                            </span>
                            {node.dimension !== null && (
                              <span className="kb-num">
                                {t('settings.eg2.test.dimension', { dim: node.dimension })}
                              </span>
                            )}
                            {node.latencyMs !== null && (
                              <span className="kb-num">
                                {t('settings.eg2.latencyMs', { value: node.latencyMs })}
                              </span>
                            )}
                            {node.error !== null && node.error !== '' && (
                              <span className="kb-onboarding-test-node-error">{node.error}</span>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </Alert>
                )}
              </div>

              {testPassed && !saved && (
                <Card size="sm" className="kb-onboarding-consent">
                  <CardContent className="kb-onboarding-consent-body">
                    <label className="kb-onboarding-consent-row">
                      <Checkbox
                        checked={consent}
                        disabled={locked}
                        aria-describedby="kb-onboarding-consent-notes"
                        onCheckedChange={(checked) => setConsent(checked === true)}
                      />
                      <span className="kb-onboarding-consent-text">
                        <span className="kb-onboarding-consent-title">
                          {t('onboarding.consent.label')}
                        </span>
                        <span className="kb-onboarding-consent-current">
                          {t('onboarding.consent.current', { model: currentFrameworkEmbed })}
                        </span>
                      </span>
                    </label>
                    <ul className="kb-onboarding-consent-notes" id="kb-onboarding-consent-notes">
                      <li>{t('onboarding.consent.ecosystem')}</li>
                      <li>{t('onboarding.consent.rebuild')}</li>
                      <li>{t('onboarding.consent.unchecked')}</li>
                    </ul>
                  </CardContent>
                </Card>
              )}

              {saveError !== undefined && (
                <Alert
                  variant={
                    saveError === t('onboarding.save.permissionDenied') ? 'default' : 'destructive'
                  }
                  className={
                    saveError === t('onboarding.save.permissionDenied') ? 'kb-muted' : undefined
                  }
                  role="alert"
                >
                  <AlertDescription>{saveError}</AlertDescription>
                </Alert>
              )}

              {saved && syncing && (
                <Alert
                  className="kb-onboarding-outcome"
                  data-tone="pending"
                  role="status"
                  aria-live="polite"
                >
                  <IconLoader2 size={14} className="kb-spin" aria-hidden="true" />
                  <AlertDescription>{t('onboarding.save.syncing')}</AlertDescription>
                </Alert>
              )}
              {saved && outcome !== undefined && <OutcomeMessage outcome={outcome} />}

              {saved && overviewState === 'failed' && (
                <Alert variant="destructive">
                  <AlertDescription>{t('onboarding.overview.failed')}</AlertDescription>
                </Alert>
              )}
              {saved && overviewState === 'done' && rebuildKbs.length === 0 && (
                <Alert
                  className="kb-onboarding-outcome"
                  data-tone="success"
                  role="status"
                >
                  <AlertDescription>{t('onboarding.overview.clean')}</AlertDescription>
                </Alert>
              )}

              {showRebuild && (
                <Card size="sm" className="kb-onboarding-rebuild">
                  <CardHeader>
                    <CardTitle className="kb-onboarding-rebuild-title">
                      {t('onboarding.rebuild.title', { count: rebuildKbs.length })}
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="kb-onboarding-rebuild-content">
                    <p className="kb-onboarding-rebuild-body">{t('onboarding.rebuild.body')}</p>
                    <ul className="kb-onboarding-rebuild-list">
                      {rebuildKbs.map((kb) => (
                        <li key={kb.kbId}>{kb.name}</li>
                      ))}
                    </ul>
                  </CardContent>
                  <CardFooter className="kb-onboarding-rebuild-actions">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={closeDialog}
                    >
                      {t('onboarding.rebuild.later')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => {
                        onRequestRebuild?.()
                        closeDialog()
                      }}
                    >
                      {t('onboarding.rebuild.go')}
                    </Button>
                  </CardFooter>
                </Card>
              )}
            </TabsContent>
          </div>
        </Tabs>

        {renderFooter()}
      </DialogContent>
    </Dialog>
  )
}
