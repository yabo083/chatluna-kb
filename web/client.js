// chatluna-kb WebUI 页面：知识库 / 权限与路由 / 引擎状态，外加安装向导。
//
// 纯浏览器 ESM：import map 直接提供 react、react-router、@chatluna/ui-client/client 与
// @chatluna/ui-kit，无需构建。页面只消费三个 live state（kb.status、kb.rules、
// kb.install）与既有 actions；安装向导在引擎未安装且未运行时接管「知识库」tab。
// 除离线包上传（原生 fetch，原始字节流 + x-sha256）外不直接请求后端、不读凭据。
//
// 组件与样式：所有可交互控件来自 @chatluna/ui-kit；仅有的自定义排版集中在
// web/client.css 的语义化 .kb-* 类里，只消费主题令牌，不写 Tailwind 任意值。
//
// 高度策略：路由出口给满高，本页 .kb-tabs 撑满；除固定顶栏外全部留给
// iframe/滚动区；知识库 tab 的 iframe 必须撑满，否则 WeKnora 前端会按内容高度
// 折叠成一条。
import { createElement as h, useCallback, useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router'
import { apiErrorMessage, callAction, resolveIcon, toast, useIcons, useLive } from '@chatluna/ui-client/client'
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Checkbox,
  CodeValue,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  CopyButton,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Facts,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  FilterChips,
  Input,
  PageHeader,
  Progress,
  RadioGroup,
  RadioGroupItem,
  SearchBox,
  Section,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  ToggleGroup,
  ToggleGroupItem,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  matchesQuery
} from '@chatluna/ui-kit'

/** 同源反代入口；embed=chatluna 让精简前端去壳并接受主题消息。 */
const KB_FRAME_SRC = '/kb-proxy/platform/knowledge-bases?embed=chatluna'
/** 主题协议：宿主单向下发（iframe 回执只认 READY，主题消息一律忽略）。 */
const THEME_MESSAGE = 'chatluna-kb:theme'
/** iframe 挂载完成后回执，父页据此补发一次主题令牌（onLoad 可能早于子页监听）。 */
const READY_MESSAGE = 'chatluna-kb:ready'
/**
 * 传给 iframe 的主题令牌白名单。值只用于 CSS 自定义属性，长度硬性截断在
 * 200 字符以内，避免把整段样式表或超长变量值塞进 postMessage。
 * 与 WeKnora 端 useChatlunaEmbed.ts 的 THEME_TOKEN_KEYS 保持一致。
 */
const THEME_TOKEN_KEYS = [
  '--background',
  '--foreground',
  '--card',
  '--muted',
  '--muted-foreground',
  '--primary',
  '--primary-foreground',
  '--border',
  '--input',
  '--ring',
  '--destructive',
  '--status-success',
  '--status-warning',
  '--radius'
]
const MAX_THEME_TOKEN_LENGTH = 200

/** 读取当前根节点上已解析的主题令牌；超长或空值直接跳过。 */
function readThemeTokens(win = typeof window !== 'undefined' ? window : undefined) {
  const doc = win?.document
  if (!doc || typeof win?.getComputedStyle !== 'function') return undefined
  const style = win.getComputedStyle(doc.documentElement)
  const tokens = {}
  for (const key of THEME_TOKEN_KEYS) {
    const value = style.getPropertyValue(key).trim()
    if (!value || value.length > MAX_THEME_TOKEN_LENGTH) continue
    tokens[key] = value
  }
  return Object.keys(tokens).length > 0 ? tokens : undefined
}

/** 离线包上传入口：服务端按 x-sha256 校验后落盘，客户端绝不 base64 或包进 JSON。 */
const INSTALL_UPLOAD_URL = '/kb-admin/install/upload'

const WIZARD_STEPS = [
  { key: 'mode', label: '选择模式' },
  { key: 'install', label: '安装并启动' },
  { key: 'sync', label: '同步模型' },
  { key: 'done', label: '准备就绪' }
]

const INSTALL_STATE_LABELS = {
  idle: '待开始',
  queued: '排队中',
  pending: '等待中',
  downloading: '下载中',
  verifying: '校验中',
  extracting: '解压中',
  installing: '安装中',
  starting: '启动中',
  installed: '已安装',
  failed: '失败',
  cancelled: '已取消',
  canceled: '已取消'
}

const SETTLED_STATES = new Set(['', 'idle', 'installed', 'ready', 'complete', 'completed', 'done', 'failed', 'cancelled', 'canceled'])
const INSTALLED_STATES = new Set(['installed', 'ready', 'complete', 'completed', 'done'])

function isInstallActive(state) {
  if (typeof state !== 'string') return false
  const text = state.toLowerCase()
  if (SETTLED_STATES.has(text)) return false
  return (
    text.includes('download') ||
    text.includes('verif') ||
    text.includes('extract') ||
    text.includes('install') ||
    text.includes('queue') ||
    text.includes('progress') ||
    text.includes('starting')
  )
}

function installStateLabel(state) {
  if (typeof state !== 'string' || state === '') return '—'
  return INSTALL_STATE_LABELS[state.toLowerCase()] ?? state
}

const textOf = (value) => (typeof value === 'string' ? value.trim() : '')
const finite = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)

/** `kb.install` 的形状由安装器决定；这里只做容错读取，不猜测字段的来源顺序。 */
function viewInstall(snapshot, fallback) {
  const raw = snapshot?.data
  const root = raw !== null && typeof raw === 'object' ? raw : {}
  const core = root.install !== null && typeof root.install === 'object' ? root.install : root
  const source = fallback !== null && typeof fallback === 'object' ? fallback : {}
  const pickEmbedding = (value) => (value !== null && typeof value === 'object' ? value : null)
  const embeddingRaw =
    pickEmbedding(root.embedding) ?? pickEmbedding(core.embedding) ?? pickEmbedding(source.embedding) ?? {}
  const errorRaw = core.error ?? core.lastError ?? root.error ?? root.lastError
  const state = textOf(core.state) || textOf(core.phase)
  const received = finite(core.bytesReceived) ?? finite(core.received) ?? finite(core.bytes)
  const total = finite(core.bytesTotal) ?? finite(core.totalBytes) ?? finite(core.total)
  const explicit = finite(core.percent) ?? finite(core.progress)
  const percent =
    explicit !== undefined
      ? Math.min(100, Math.max(0, explicit))
      : total !== undefined && total > 0 && received !== undefined
        ? Math.min(100, Math.max(0, (received / total) * 100))
        : undefined
  return {
    live: snapshot?.status ?? 'loading',
    state,
    active: isInstallActive(state),
    installed: core.installed === true || INSTALLED_STATES.has(state.toLowerCase()) || source.installed === true,
    percent,
    received,
    total,
    message: textOf(core.message),
    error: typeof errorRaw === 'string' ? errorRaw : textOf(errorRaw?.message),
    platform: core.platform ?? root.platform,
    embedding: {
      baseUrl: textOf(embeddingRaw.baseUrl) || textOf(root.embeddingBaseUrl),
      model: textOf(embeddingRaw.model) || textOf(embeddingRaw.modelId) || textOf(root.embeddingModel),
      dimension: finite(embeddingRaw.dimension),
      apiKeyFile: textOf(embeddingRaw.apiKeyFile),
      hasKey: embeddingRaw.apiKeyConfigured === true || textOf(embeddingRaw.apiKeyFile) !== ''
    }
  }
}

/** 隐藏密钥文件的具体路径：只保留文件名，其余打码。 */
function maskPath(value) {
  if (value === '') return ''
  const parts = value.split(/[\\/]/).filter(Boolean)
  const name = parts.length > 0 ? parts[parts.length - 1] : value
  return `••••/${name}`
}

function detectSummary(data) {
  const d = data !== null && typeof data === 'object' ? data : {}
  const bits = []
  for (const key of ['platform', 'os', 'arch', 'version', 'libc']) {
    const value = textOf(d[key]) || (typeof d[key] === 'number' ? String(d[key]) : '')
    if (value !== '') bits.push(value)
  }
  const bundle = textOf(d.key)
  if (bundle !== '' && !bits.includes(bundle)) bits.push(bundle)
  if (d.supported === false) bits.push('当前平台不受支持')
  if (bits.length === 0 && typeof data === 'string') return data
  return bits.join(' · ')
}

/** 向导只在托管模式且引擎确认未安装时出现；已安装但停止/离线交给「知识库引擎离线」卡片。 */
function wizardVisible(status) {
  if (status.live === 'loading' || status.live === 'offline') return false
  if (status.live === 'missing' || status.live === 'error') return false
  if (status.running === true) return false
  if (status.managed !== true) return false
  return status.installed === false
}

/**
 * 向导会话锁：idle 只在首次可展示时进入 active；active/dismissed 是显式状态，
 * 安装或启动带来的 installed/running 翻转绝不中途卸载正在使用的 InstallWizard。
 */
export function advanceWizardSession(session, status) {
  if (session === 'active' || session === 'dismissed') return session
  return wizardVisible(status) ? 'active' : 'idle'
}

/** 同源 WeKnora 精简前端会写这些键；换实例后旧值指向别的 jwt-secret，必须清场。 */
const WEKNORA_SESSION_KEYS = [
  'weknora_token',
  'weknora_refresh_token',
  'weknora_user',
  'weknora_tenant',
  'weknora_knowledge_bases',
  'weknora_current_kb',
  'weknora_selected_tenant_id',
  'weknora_selected_tenant_name',
  'weknora_memberships'
]

/** 记录当前 iframe 属于哪个引擎实例；指纹一致时绝不重复清缓存。 */
export const WEKNORA_INSTANCE_KEY = 'chatluna-kb:weknora-instance'

function localStorageOf(storage) {
  if (storage !== undefined) return storage
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

/** 清理同源旧 WeKnora 会话；返回实际删除的键数量。隐私模式失败不阻断进入知识库。 */
export function clearStaleWeKnoraSession(storage) {
  const store = localStorageOf(storage)
  if (!store) return 0
  let removed = 0
  for (const key of WEKNORA_SESSION_KEYS) {
    try {
      if (store.getItem(key) === null) continue
      store.removeItem(key)
      removed += 1
    } catch {
      // 单个键不可写不影响其余键的清理。
    }
  }
  return removed
}

/** 引擎实例指纹：kbId 与 readyAt 共同标识一次启动的 WeKnora 实例。 */
export function weknoraInstanceFingerprint(status) {
  const kbId = textOf(status?.kbId)
  const readyAt = finite(status?.readyAt) ?? 0
  if (kbId === '' && readyAt === 0) return ''
  return `${kbId}@${readyAt}`
}

/**
 * 实例身份变化（kbId/readyAt 且本地指纹不一致）时清理旧会话，返回是否需要重载 iframe。
 * 首次只记录指纹，避免每次重渲染或首次加载都清掉可用缓存。
 */
export function syncWeKnoraInstance(status, storage) {
  const store = localStorageOf(storage)
  const fingerprint = weknoraInstanceFingerprint(status)
  if (!store || fingerprint === '') return false
  let previous = null
  try {
    previous = store.getItem(WEKNORA_INSTANCE_KEY)
  } catch {
    return false
  }
  try {
    store.setItem(WEKNORA_INSTANCE_KEY, fingerprint)
  } catch {
    // 指纹写不进去只影响下一次判定，不影响本次清理。
  }
  if (previous === null || previous === fingerprint) return false
  return clearStaleWeKnoraSession(store) > 0
}

/** 非 ASCII 文件名不能直接进 HTTP 头；安全时原样发送，否则百分号编码。 */
function headerFileName(name) {
  return /^[\x20-\x7e]*$/.test(name) ? name : encodeURIComponent(name)
}

/** 浏览器端 SHA-256：仅离线包上传时调用，结果作为 x-sha256 头。 */
async function sha256Hex(file) {
  const subtle = typeof crypto !== 'undefined' ? crypto.subtle : undefined
  if (!subtle || typeof subtle.digest !== 'function') {
    throw new Error('当前浏览器不支持 WebCrypto，无法校验离线包')
  }
  const digest = await subtle.digest('SHA-256', await file.arrayBuffer())
  let hex = ''
  for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, '0')
  return hex
}

// ---- 子页面路由 ------------------------------------------------------------
// URL 单一真源是 ?tab=rules|engine（knowledge 省略参数）；旧路径 /kb/rules、
// /kb/engine 只在首次挂载时作为兜底，之后一律以查询参数为准。
const TABS = [
  { key: 'knowledge', segment: 'knowledge' },
  { key: 'rules', segment: 'rules' },
  { key: 'engine', segment: 'engine' }
]
const TAB_KEYS = new Set(TABS.map((tab) => tab.key))

function initialTab() {
  if (typeof window === 'undefined') return 'knowledge'
  // 路径可能是 /kb 或带挂载前缀的 /<ui>/kb；取最后一个 kb 段之后的值。
  const parts = window.location.pathname.split('/').filter(Boolean)
  const at = parts.lastIndexOf('kb')
  const segment = at >= 0 ? parts[at + 1] : undefined
  return TABS.find((tab) => tab.segment === segment)?.key ?? 'knowledge'
}

function tabFromParams(params) {
  const raw = typeof params?.get === 'function' ? params.get('tab') : null
  return TAB_KEYS.has(raw) ? raw : undefined
}

function isDark(win = typeof window !== 'undefined' ? window : undefined) {
  const doc = win?.document ?? (typeof document !== 'undefined' ? document : undefined)
  return doc?.documentElement?.classList?.contains('dark') === true
}

/**
 * iframe 首帧色系提示：只在挂载时算一次（挂在 src 上）。
 * 之后宿主切主题靠 postMessage 同步，绝不重载 iframe，避免 query 参数与消息互相打架。
 */
export function kbFrameSrc(win = typeof window !== 'undefined' ? window : undefined) {
  return `${KB_FRAME_SRC}&theme=${isDark(win) ? 'dark' : 'light'}`
}

function uptimeSecondsOf(data) {
  const ms = finite(data.uptimeMs)
  if (ms !== undefined) return ms / 1000
  const startedAt = finite(data.startedAt)
  if (startedAt !== undefined && startedAt > 0) return Math.max(0, (Date.now() - startedAt) / 1000)
  return finite(data.uptime)
}

export function viewStatus(snapshot) {
  const value = snapshot?.data
  const data = value !== null && typeof value === 'object' ? value : {}
  const lastError =
    (typeof data.lastError === 'string' && data.lastError) || (typeof data.error === 'string' && data.error) || ''
  const unitCandidate = [data.unit, data.serviceUnit, data.serviceName, data.unitName].find(
    (item) => typeof item === 'string' && item.trim() !== ''
  )
  return {
    live: snapshot?.status ?? 'loading',
    liveError: typeof snapshot?.error === 'string' ? snapshot.error : '',
    mode: typeof data.mode === 'string' ? data.mode : '',
    managed: data.managed !== false && data.mode !== 'external',
    installed: typeof data.installed === 'boolean' ? data.installed : undefined,
    kbId: textOf(data.kbId),
    readyAt: finite(data.readyAt) ?? 0,
    running: data.running === true,
    ready: data.ready === true || data.running === true,
    unit: unitCandidate === undefined ? '' : unitCandidate.trim(),
    pid: finite(data.pid),
    port: finite(data.port),
    baseUrl: typeof data.baseUrl === 'string' ? data.baseUrl : '',
    health: data.health ?? data.healthy,
    ocr: data.ocr ?? (data.health !== null && typeof data.health === 'object' ? data.health.ocr : undefined),
    version: typeof data.version === 'string' ? data.version.trim() : '',
    uptime: uptimeSecondsOf(data),
    restarts: finite(data.restarts),
    rss: finite(data.rssBytes) ?? finite(data.rss) ?? finite(data.memoryBytes),
    lastError,
    // 引擎不可达时后端把 KB_ENGINE_UNAVAILABLE 写进 lastError；据此切到离线卡片。
    engineOffline:
      (data.error?.code === 'KB_ENGINE_UNAVAILABLE' || /KB_ENGINE_UNAVAILABLE|知识库引擎离线/.test(lastError)) &&
      data.running !== true,
    logs: Array.isArray(data.logs) ? data.logs.filter((line) => typeof line === 'string') : [],
    logLines: finite(data.logLines)
  }
}

function modeLabel(mode) {
  if (mode === 'managed-lite') return '托管 Lite 引擎'
  if (mode === 'systemd') return '独立 systemd 服务'
  if (mode === 'external') return '外部 WeKnora'
  return mode || '未知'
}

function formatBytes(value) {
  if (value === undefined) return '—'
  if (value < 1024) return `${value} B`
  const mb = value / 1024 / 1024
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb.toFixed(1)} MB`
}

function formatUptime(seconds) {
  if (seconds === undefined) return '—'
  const total = Math.max(0, Math.round(seconds))
  const days = Math.floor(total / 86400)
  const hours = Math.floor((total % 86400) / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  if (days > 0) return `${days} 天 ${hours} 小时`
  if (hours > 0) return `${hours} 小时 ${minutes} 分`
  if (minutes > 0) return `${minutes} 分钟`
  return `${total} 秒`
}

function formatHealth(health) {
  if (health === undefined || health === null) return '—'
  if (typeof health === 'boolean') return health ? '正常' : '异常'
  if (typeof health === 'string') return health
  if (typeof health === 'object' && health.ok === true) return '正常'
  return '异常'
}

/**
 * 日志纯前端过滤：关键字大小写无关、空格分词 AND；warningsOnly 只保留告警/错误行。
 * @param {unknown} logs
 * @param {{query?: string, warningsOnly?: boolean}} [options]
 */
export function filterLogs(logs, options = {}) {
  const list = Array.isArray(logs) ? logs.filter((line) => typeof line === 'string') : []
  const terms = (typeof options.query === 'string' ? options.query : '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((term) => term !== '')
  const warningsOnly = options.warningsOnly === true
  return list.filter((line) => {
    if (warningsOnly && !/WARN|ERROR|FATAL|panic|fail/i.test(line)) return false
    if (terms.length === 0) return true
    const haystack = line.toLowerCase()
    return terms.every((term) => haystack.includes(term))
  })
}

/** 日志行着色：错误 > 告警 > 普通。 */
export function logLineTone(line) {
  const text = typeof line === 'string' ? line : ''
  if (/ERROR|FATAL|panic|fail/i.test(text)) return 'error'
  if (/WARN/i.test(text)) return 'warning'
  return 'info'
}

const OCR_STATES = new Set(['ready', 'not_installed', 'partial', 'broken', 'disabled'])
const OCR_SOURCES = new Set(['pack', 'system', 'none'])
const OCR_STATE_TEXT = {
  ready: '已就绪',
  not_installed: '未安装',
  partial: '组件不完整',
  broken: '检测异常',
  disabled: '已禁用'
}
const OCR_SOURCE_TEXT = { pack: '组件包', system: '系统', none: '无' }

function stringList(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const text = item.trim()
    if (text !== '' && !out.includes(text)) out.push(text)
  }
  return out
}

/**
 * 解析引擎 /health 的 OCR 体检字段；兼容顶层 ocr 与 health.ocr，缺失时返回 available=false。
 * 新形状带 state/source/languages；旧引擎只有 ready/依赖布尔值，按字段推导 state。
 * @param {unknown} status
 */
export function ocrSummary(status) {
  const source = status !== null && typeof status === 'object' ? status : {}
  const health = source.health !== null && typeof source.health === 'object' ? source.health : {}
  const raw = source.ocr ?? health.ocr
  const ocr = raw !== null && typeof raw === 'object' ? raw : {}
  const hasOcr = [
    'ready',
    'state',
    'source',
    'engine',
    'binDir',
    'tessdataDir',
    'tesseractFound',
    'pdftoppmFound',
    'languages',
    'missingLanguages'
  ].some((key) => ocr[key] !== undefined)
  const hasTop = ['tesseractFound', 'pdftoppmFound', 'tessdataDir'].some((key) => source[key] !== undefined)
  if (!hasOcr && !hasTop) {
    return {
      available: false,
      ready: undefined,
      state: '',
      stateLabel: '',
      source: '',
      sourceLabel: '',
      label: '未知',
      engine: '—',
      tesseractFound: undefined,
      pdftoppmFound: undefined,
      binDir: '',
      tessdataDir: '',
      tesseractPath: '',
      pdftoppmPath: '',
      languages: [],
      missingLanguages: [],
      version: ''
    }
  }
  const pick = (key) => (ocr[key] !== undefined ? ocr[key] : source[key])
  const readyRaw = pick('ready')
  const tesseractFound = typeof pick('tesseractFound') === 'boolean' ? pick('tesseractFound') : undefined
  const pdftoppmFound = typeof pick('pdftoppmFound') === 'boolean' ? pick('pdftoppmFound') : undefined
  const explicitState = textOf(pick('state')).toLowerCase()
  const ready = readyRaw === true ? true : readyRaw === false ? false : undefined
  const state = OCR_STATES.has(explicitState)
    ? explicitState
    : ready === true
      ? 'ready'
      : ready === false
        ? tesseractFound === true || pdftoppmFound === true
          ? 'partial'
          : 'not_installed'
        : ''
  const stateKnown = OCR_STATES.has(explicitState)
  const sourceName = textOf(pick('source')).toLowerCase()
  const engine = typeof ocr.engine === 'string' && ocr.engine.trim() !== '' ? ocr.engine.trim() : 'tesseract'
  const dirOf = (key) => (typeof pick(key) === 'string' ? pick(key).trim() : '')
  return {
    available: true,
    ready: state === 'ready' ? true : state !== '' ? false : ready,
    state,
    stateLabel: OCR_STATE_TEXT[state] ?? '',
    source: OCR_SOURCES.has(sourceName) ? sourceName : '',
    sourceLabel: OCR_SOURCE_TEXT[sourceName] ?? '',
    // 旧引擎没有 state 时沿用历史文案，避免把「未就绪」误报成具体缺陷。
    label: stateKnown
      ? OCR_STATE_TEXT[state] ?? '未知'
      : ready === true
        ? '本地就绪'
        : ready === false
          ? '未就绪'
          : '未知',
    engine,
    tesseractFound,
    pdftoppmFound,
    binDir: dirOf('binDir'),
    tessdataDir: dirOf('tessdataDir'),
    tesseractPath: dirOf('tesseractPath'),
    pdftoppmPath: dirOf('pdftoppmPath'),
    languages: stringList(pick('languages')),
    missingLanguages: stringList(pick('missingLanguages')),
    version: typeof pick('version') === 'string' ? pick('version').trim() : ''
  }
}

/** 语言列表上限渲染；超出的只报数量，避免长列表撑爆侧栏。 */
function languageText(list, limit = 6) {
  if (!Array.isArray(list) || list.length === 0) return ''
  const head = list.slice(0, limit).join('、')
  return list.length > limit ? `${head} +${list.length - limit}` : head
}

function rulesOf(snapshot) {
  const value = snapshot?.data
  if (Array.isArray(value)) return value
  if (value !== null && typeof value === 'object' && Array.isArray(value.rules)) return value.rules
  return []
}

// ---- 规则视图模型（纯函数，测试直接覆盖） ---------------------------------

const WILDCARD = '*'
const SCENE_LABELS = { all: '所有场景', private: '私聊', group: '群聊' }

/** 归一化 readableKbs 等 spec：去空、去重；'*' 直接收敛成通配。 */
function specList(value) {
  if (value === null || value === undefined) return []
  const raw = Array.isArray(value) ? value : [value]
  const out = []
  const seen = new Set()
  for (const item of raw) {
    if (item === null || item === undefined) continue
    const text = String(item).trim()
    if (text === '') continue
    if (text === WILDCARD) return [WILDCARD]
    const key = text.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(text)
  }
  return out
}

function specText(list) {
  if (list.length === 0) return '无'
  if (list[0] === WILDCARD) return '全部'
  return list.length === 1 ? list[0] : `${list.length} 个库`
}

/** 规则场景归一到 private/group/all；后端实际值是 direct/group/all。 */
function sceneOf(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (text === 'group' || text === 'guild') return 'group'
  if (text === 'private' || text === 'direct' || text === 'dm') return 'private'
  return 'all'
}

/** 通配符没有信息量：一律折叠成 null，由上层隐藏而不是渲染成 '*'. */
function matchId(value) {
  if (value === null || value === undefined) return null
  const text = String(value).trim()
  return text === '' || text === WILDCARD ? null : text
}

/**
 * 单条规则的展示模型：隐藏通配符、翻译场景、汇总读/写/管权限。
 * @param {unknown} rule
 * @param {number} index
 */
export function ruleView(rule, index = 0) {
  const source = rule !== null && typeof rule === 'object' ? rule : {}
  const match = source.match !== null && typeof source.match === 'object' ? source.match : {}
  const scene = sceneOf(match.scene)
  const platform = matchId(match.platform)
  const guildId = matchId(match.guildId)
  const userId = matchId(match.userId)
  const minLevel = finite(match.minLevel)
  const hasLevel = minLevel !== undefined && minLevel > 0
  const defaultKbRaw = typeof source.defaultKb === 'string' ? source.defaultKb.trim() : ''
  const defaultKb = defaultKbRaw === '' || defaultKbRaw === WILDCARD ? null : defaultKbRaw
  const readable = specList(source.readableKbs)
  const writable = specList(source.writableKbs)
  const manageable = specList(source.manageableKbs)
  const id = typeof source.id === 'string' && source.id.trim() !== '' ? source.id.trim() : ''
  const isCatchAll = platform === null && guildId === null && userId === null && !hasLevel
  const searchText = [
    SCENE_LABELS[scene],
    platform,
    guildId,
    userId,
    hasLevel ? `lv ${minLevel}` : '',
    defaultKb,
    ...readable,
    ...writable,
    ...manageable
  ]
    .filter((value) => value !== null && value !== undefined && value !== '')
    .join('\n')
  return {
    key: id !== '' ? id : `rule-${index}`,
    id,
    index,
    ordinal: `#${index + 1}`,
    scene,
    sceneLabel: SCENE_LABELS[scene],
    platform,
    guildId,
    userId,
    minLevel,
    hasLevel,
    isCatchAll,
    defaultKb,
    readable,
    writable,
    manageable,
    readText: specText(readable),
    writeText: specText(writable),
    manageText: specText(manageable),
    searchText
  }
}

/**
 * 规则列表的查询/筛选结果：counts 始终基于搜索命中的集合，行再按场景收窄。
 * @param {unknown} rules
 * @param {string} query
 * @param {'all'|'private'|'group'} scene
 */
export function rulesReport(rules, query = '', scene = 'all') {
  const views = Array.isArray(rules) ? rules.map((rule, index) => ruleView(rule, index)) : []
  const text = typeof query === 'string' ? query.trim() : ''
  const matched = text === '' ? views : views.filter((view) => matchesQuery(query, view.searchText))
  const counts = { all: matched.length, private: 0, group: 0, any: 0 }
  for (const view of matched) {
    if (view.scene === 'private') counts.private += 1
    else if (view.scene === 'group') counts.group += 1
    else counts.any += 1
  }
  // 'any' 只看通配（scene=all）规则；'all' 才是不过滤。
  const rows =
    scene === 'private' || scene === 'group'
      ? matched.filter((view) => view.scene === scene)
      : scene === 'any'
        ? matched.filter((view) => view.scene === 'all')
        : matched
  return { views, matched, counts, rows }
}

// ---- 规则编辑（纯函数，测试直接覆盖） -------------------------------------

/** 表单可选的三种场景；'private' 序列化为后端的 'direct'。 */
export const RULE_SCENES = [
  { value: 'all', label: '所有场景' },
  { value: 'private', label: '私聊' },
  { value: 'group', label: '群聊' }
]
const RULE_LEVEL_MAX = 5

/** 规则编辑器的候选目录；获取失败时仍可用手动输入。 */
export const EMPTY_RULE_OPTIONS = {
  platforms: [],
  guilds: [],
  users: [],
  kbs: [],
  levels: [
    { value: 0, label: '0 · 访客' },
    { value: 1, label: '1 · 普通用户' },
    { value: 2, label: '2 · 成员' },
    { value: 3, label: '3 · 群管' },
    { value: 4, label: '4 · 管理员' },
    { value: 5, label: '5 · 主人' }
  ]
}

/** 新建规则的空白草稿：默认兜底规则（all + 无匹配条件）。 */
export function emptyRuleDraft() {
  return {
    id: '',
    scene: 'all',
    platform: '',
    guildId: '',
    userId: '',
    minLevel: '',
    defaultKb: '',
    readableKbs: '',
    writableKbs: '',
    manageableKbs: ''
  }
}

/** 已有规则 → 表单草稿；复用 ruleView，保证列表展示与编辑内容一致。 */
export function draftFromRule(rule, index = 0) {
  const view = ruleView(rule, index)
  return {
    id: view.id,
    scene: view.scene,
    platform: view.platform ?? '',
    guildId: view.guildId ?? '',
    userId: view.userId ?? '',
    minLevel: view.hasLevel ? String(view.minLevel) : '',
    defaultKb: view.defaultKb ?? '',
    readableKbs: view.readable.join(', '),
    writableKbs: view.writable.join(', '),
    manageableKbs: view.manageable.join(', ')
  }
}

/** 逗号/换行/分号分隔的知识库列表 → 归一化 spec；任一项为 '*' 时整组收敛。 */
export function parseSpecText(value) {
  if (value === null || value === undefined) return []
  const raw = Array.isArray(value) ? value : String(value).split(/[\n,;，；]+/)
  return specList(raw)
}

/** 权限矩阵里某一列是否已勾选指定知识库；'*' 通配时不代表单库命中。 */
export function specHasValue(text, value) {
  const key = draftText(value).toLowerCase()
  if (key === '') return false
  return parseSpecText(text).some((item) => item !== WILDCARD && item.toLowerCase() === key)
}

/**
 * 勾选/取消矩阵里的单个知识库，保持草稿仍是一段逗号分隔文本。
 * - 已存在 '*' 时保持通配，绝不把宽权限悄悄收敛成单库。
 * - 取消后列表为空则回退到空字符串（序列化为 []）。
 */
export function toggleSpecValue(text, value, checked) {
  const item = draftText(value)
  const list = parseSpecText(text)
  if (item === '' || item === WILDCARD) return list.join(', ')
  if (list[0] === WILDCARD) return WILDCARD
  const key = item.toLowerCase()
  const has = list.some((entry) => entry.toLowerCase() === key)
  if (checked === true) return has ? list.join(', ') : [...list, item].join(', ')
  return has ? list.filter((entry) => entry.toLowerCase() !== key).join(', ') : list.join(', ')
}

/** 「全部 (*)」列开关：打开写入 '*'，关闭只移除通配符并保留其余显式项。 */
export function setSpecWildcard(text, all) {
  if (all === true) return WILDCARD
  return parseSpecText(text).filter((item) => item !== WILDCARD).join(', ')
}

/**
 * 权限矩阵需要渲染的库：目录中的库在前，再合并草稿里已引用但目录缺失的 ID。
 * 顺序稳定、按小写去重；'*' 不是库，跳过。
 */
export function ruleKbMatrixRows(kbs, draft) {
  const source = draft !== null && typeof draft === 'object' ? draft : {}
  const out = []
  const seen = new Set()
  const add = (id, name, known = false) => {
    const text = draftText(id)
    if (text === '' || text === WILDCARD) return
    const key = text.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    out.push({ id: text, name: draftText(name), known: known === true })
  }
  for (const kb of Array.isArray(kbs) ? kbs : []) {
    if (kb === null || typeof kb !== 'object') continue
    add(kb.id, kb.name, true)
  }
  for (const field of ['readableKbs', 'writableKbs', 'manageableKbs', 'defaultKb']) {
    for (const id of parseSpecText(source[field])) add(id, '')
  }
  return out
}

const draftText = (value) => (typeof value === 'string' ? value.trim() : '')

/** 字段级校验；只报告错误，绝不静默改写用户输入。 */
export function validateRuleDraft(draft) {
  const source = draft !== null && typeof draft === 'object' ? draft : {}
  const errors = {}
  const levelText = draftText(source.minLevel)
  if (levelText !== '') {
    const level = Number(levelText)
    if (!Number.isInteger(level) || level < 0 || level > RULE_LEVEL_MAX) {
      errors.minLevel = `最低权限等级必须是 0-${RULE_LEVEL_MAX} 的整数`
    }
  }
  const limits = { platform: 64, guildId: 128, userId: 128, defaultKb: 128 }
  for (const [field, max] of Object.entries(limits)) {
    if (draftText(source[field]).length > max) errors[field] = `最多 ${max} 个字符`
  }
  for (const field of ['readableKbs', 'writableKbs', 'manageableKbs']) {
    const list = parseSpecText(source[field])
    if (list.length > 100) errors[field] = '最多引用 100 个知识库'
  }
  return { ok: Object.keys(errors).length === 0, errors }
}

/** 生成不与现有规则冲突的稳定 ID；同一个 seed 下每次结果一致。 */
export function newRuleId(rules, seed = Date.now().toString(36)) {
  const used = new Set()
  for (const rule of Array.isArray(rules) ? rules : []) {
    const id = draftText(rule?.id)
    if (id !== '') used.add(id)
  }
  const base = `rule-${seed}`
  if (!used.has(base)) return base
  let suffix = 2
  while (used.has(`${base}-${suffix}`)) suffix += 1
  return `${base}-${suffix}`
}

/**
 * 草稿 → 后端规则对象。
 * - scene: 'private' 必须写成 'direct'（scope 只认 direct/group/all）。
 * - 编辑已有规则时传 existing，保留表单未覆盖的字段（例如 isOwner）。
 * - 不在表单里的通配符 '*' 等同「不限」，直接省略该匹配条件。
 * - 三个库列表始终写出（空数组表示显式无权限），避免回退到 publicKbs 造成意外放开。
 */
export function serializeRuleDraft(draft, options = {}) {
  const source = draft !== null && typeof draft === 'object' ? draft : {}
  if (options.validated !== true) {
    const check = validateRuleDraft(source)
    if (!check.ok) throw new Error(Object.values(check.errors)[0] ?? '规则不合法')
  }
  const existing = options.existing !== null && typeof options.existing === 'object' ? options.existing : null
  const rule = existing !== null ? { ...existing } : {}
  const id = draftText(source.id) !== '' ? draftText(source.id) : draftText(options.id)
  if (id !== '') rule.id = id

  const match = {}
  const scene = sceneOf(source.scene)
  match.scene = scene === 'private' ? 'direct' : scene === 'group' ? 'group' : 'all'
  const platform = draftText(source.platform)
  if (platform !== '' && platform !== WILDCARD) match.platform = platform
  const guildId = draftText(source.guildId)
  if (guildId !== '' && guildId !== WILDCARD) match.guildId = guildId
  const userId = draftText(source.userId)
  if (userId !== '' && userId !== WILDCARD) match.userId = userId
  const levelText = draftText(source.minLevel)
  if (levelText !== '') {
    const level = Number(levelText)
    if (level > 0) match.minLevel = level
  }
  rule.match = match

  const defaultKb = draftText(source.defaultKb)
  if (defaultKb !== '' && defaultKb !== WILDCARD) rule.defaultKb = defaultKb
  else delete rule.defaultKb
  rule.readableKbs = parseSpecText(source.readableKbs)
  rule.writableKbs = parseSpecText(source.writableKbs)
  rule.manageableKbs = parseSpecText(source.manageableKbs)
  return rule
}

function ruleList(rules) {
  return Array.isArray(rules) ? rules : []
}

/** 新增规则：追加到末尾（同分时后置规则覆盖前置）。 */
export function addRule(rules, rule) {
  return [...ruleList(rules), rule]
}

/** 按位置替换；索引越界时原样返回副本，绝不静默追加。 */
export function updateRule(rules, index, rule) {
  const list = ruleList(rules)
  if (!Number.isInteger(index) || index < 0 || index >= list.length) return list.slice()
  const next = list.slice()
  next[index] = rule
  return next
}

/** 按位置删除；索引越界时原样返回副本。 */
export function deleteRule(rules, index) {
  const list = ruleList(rules)
  if (!Number.isInteger(index) || index < 0 || index >= list.length) return list.slice()
  return list.filter((_rule, at) => at !== index)
}

/** 调整优先级：delta=-1 上移、+1 下移；越界或非整数位移时原样返回副本。 */
export function moveRule(rules, index, delta) {
  const list = ruleList(rules)
  const step = Number.isInteger(delta) ? delta : 0
  const target = index + step
  if (
    step === 0 ||
    !Number.isInteger(index) ||
    index < 0 ||
    index >= list.length ||
    target < 0 ||
    target >= list.length
  ) {
    return list.slice()
  }
  const next = list.slice()
  const [item] = next.splice(index, 1)
  next.splice(target, 0, item)
  return next
}

function sameRuleOrder(left, right) {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) if (left[i] !== right[i]) return false
  return true
}

/**
 * 把表单草稿合入当前实时规则数组（保存前调用，绝不使用打开编辑器时的快照）。
 * - 编辑：先按 draft.id 重新定位；找不到再回退打开时的 index；仍找不到则追加。
 * - 新增：追加到末尾。
 * @returns {{ok: true, rules: object[], rule: object, index: number} | {ok: false, errors: Record<string, string>}}
 */
export function applyRuleDraft(rules, draft, mode = 'create', index = -1) {
  const check = validateRuleDraft(draft)
  if (!check.ok) return { ok: false, errors: check.errors }
  const live = ruleList(rules)
  const source = draft !== null && typeof draft === 'object' ? draft : {}
  const id = draftText(source.id) !== '' ? draftText(source.id) : newRuleId(live)
  const found = mode === 'edit' ? live.findIndex((item) => draftText(item?.id) === id) : -1
  const at =
    found >= 0
      ? found
      : mode === 'edit' && Number.isInteger(index) && index >= 0 && index < live.length
        ? index
        : -1
  const existing = at >= 0 ? live[at] : undefined
  const rule = serializeRuleDraft(source, { id, existing, validated: true })
  return {
    ok: true,
    rules: at >= 0 ? updateRule(live, at, rule) : addRule(live, rule),
    rule,
    index: at
  }
}

// ---- 通用小部件 -----------------------------------------------------------

/** Tabler 图标统一入口：不写内联 SVG，不硬编码 emoji。 */
function UiIcon({ name, className = 'kb-icon' }) {
  useIcons()
  const Comp = resolveIcon(name)
  return Comp ? h(Comp, { className, 'aria-hidden': true }) : null
}

function StatusDot({ tone = 'muted' }) {
  return h('span', { className: 'kb-status-dot', 'data-tone': tone, 'aria-hidden': true })
}

function errorAlert(message, title = '操作失败') {
  return h(
    Alert,
    { variant: 'destructive' },
    h(UiIcon, { name: 'alert-circle' }),
    h(AlertTitle, null, title),
    h(AlertDescription, null, h('span', { className: 'kb-error-text' }, String(message ?? '')))
  )
}

function usableCode(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function specBadges(items) {
  if (items.length === 0) return h('span', { className: 'kb-muted-text' }, '无')
  return h(
    'div',
    { className: 'kb-fact-badges' },
    items.map((item) =>
      h(
        Badge,
        { key: item, variant: item === WILDCARD ? 'secondary' : 'outline' },
        item === WILDCARD ? '全部' : item
      )
    )
  )
}

function EngineStatusBadge({ status, onClick }) {
  const loading = status.live === 'loading'
  const broken = status.live === 'missing' || status.live === 'error' || status.engineOffline === true
  const running = status.running === true && !broken
  const tone = loading ? 'warning' : running ? 'success' : 'offline'
  const label = loading ? '连接中…' : running ? '引擎运行中' : '引擎离线'
  return h(
    'button',
    {
      type: 'button',
      className: 'kb-status-button',
      onClick,
      title: '查看引擎状态',
      'aria-label': `引擎状态：${label}`
    },
    h(
      Badge,
      { variant: 'outline', className: 'kb-status-badge' },
      h(StatusDot, { tone }),
      h('span', null, label)
    )
  )
}

function useKbActions(onEngineError, onSuccess) {
  const [pending, setPending] = useState('')
  const run = useCallback(
    async (name, message) => {
      setPending(name)
      try {
        await callAction(name, {})
        if (typeof onSuccess === 'function') onSuccess(name)
        toast.success(message)
      } catch (error) {
        const text = apiErrorMessage(error)
        const code = typeof error?.code === 'string' ? error.code : error?.data?.code
        if (
          typeof onEngineError === 'function' &&
          (code === 'KB_ENGINE_UNAVAILABLE' || /KB_ENGINE_UNAVAILABLE|知识库引擎离线/.test(text))
        ) {
          onEngineError(text)
        }
        toast.error(text)
      } finally {
        setPending('')
      }
    },
    [onEngineError, onSuccess]
  )
  return { pending, run }
}

/**
 * 宿主 → iframe 的单向主题桥。
 *
 * ChatLuna WebUI 是唯一主题真源：iframe 发来的主题消息一律忽略（只认 READY 回执并补发），
 * 绝不改写宿主 html 的 dark class。宿主的 class/style/data-theme/data-palette 或系统
 * 配色发生变化时，等一帧让 ThemeService 写完类名与 --* 令牌，再把当前主题与令牌推下去。
 */
export function createKbThemeBridge(frameRef, win = typeof window !== 'undefined' ? window : undefined) {
  const post = () => {
    const target = frameRef?.current?.contentWindow
    if (!win || !target) return
    const origin = win.location?.origin === 'null' ? '*' : win.location?.origin
    target.postMessage({ type: THEME_MESSAGE, theme: isDark(win) ? 'dark' : 'light', tokens: readThemeTokens(win) }, origin)
  }

  // 合并同一帧内的多次变更，避免主题服务连续写 class/token 时刷爆 postMessage。
  let scheduled = false
  const schedule = () => {
    if (scheduled) return
    scheduled = true
    const raf = typeof win?.requestAnimationFrame === 'function' ? win.requestAnimationFrame.bind(win) : null
    if (!raf) {
      scheduled = false
      post()
      return
    }
    raf(() => {
      scheduled = false
      post()
    })
  }

  const cleanups = []
  const doc = win?.document
  if (doc?.documentElement && typeof win?.MutationObserver === 'function') {
    const observer = new win.MutationObserver(schedule)
    observer.observe(doc.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme', 'data-palette']
    })
    cleanups.push(() => observer.disconnect())
  }

  const media = win?.matchMedia?.('(prefers-color-scheme: dark)')
  if (media?.addEventListener) {
    media.addEventListener('change', schedule)
    cleanups.push(() => media.removeEventListener('change', schedule))
  }

  const receive = (event) => {
    const target = frameRef?.current?.contentWindow
    if (!target || event?.source !== target) return
    const data = event.data
    if (data === null || typeof data !== 'object' || typeof data.type !== 'string') return
    // 子页挂载回执（onLoad 可能早于子页监听）→ 补发一次；主题等其余消息一概忽略。
    if (data.type === READY_MESSAGE) post()
  }
  if (typeof win?.addEventListener === 'function') {
    win.addEventListener('message', receive)
    cleanups.push(() => win.removeEventListener('message', receive))
  }

  return { post, schedule, dispose: () => cleanups.splice(0).forEach((fn) => fn()) }
}

function KbFrame() {
  const frame = useRef(null)
  const bridge = useRef(null)
  const [ready, setReady] = useState(false)

  // src 冻结在挂载那一刻：宿主后续切主题只走消息，改 src 会重载 iframe。
  const [src] = useState(kbFrameSrc)

  const ensureBridge = useCallback(() => {
    if (!bridge.current) bridge.current = createKbThemeBridge(frame)
    return bridge.current
  }, [])

  useEffect(() => {
    const active = ensureBridge()
    active.post()
    return () => {
      active.dispose()
      if (bridge.current === active) bridge.current = null
    }
  }, [ensureBridge])

  // Keep the iframe transparent until the first document (or its READY post)
  // arrives, so the browser's default white canvas never flashes through.
  return h('iframe', {
    ref: frame,
    src,
    title: '知识库',
    onLoad: () => {
      ensureBridge().post()
      setReady(true)
    },
    className: 'kb-frame',
    style: { opacity: ready ? 1 : 0 }
  })
}

function Centered({ children }) {
  return h(
    'div',
    { className: 'kb-center' },
    h(Card, { size: 'sm', className: 'kb-center-card' }, h(CardContent, null, h('div', { className: 'kb-card-stack' }, children)))
  )
}

/** 「知识库引擎离线」诊断卡：错误、日志尾部、重试/重启，外部模式明确禁用重启。 */
function engineOfflineCard(status, actions, options) {
  const busy = actions.pending !== ''
  const retrying = options.retrying === true
  const external = !status.managed
  const recent = status.logs.slice(-10)
  const recentText = recent.join('\n')
  const restart = h(
    Button,
    {
      variant: 'default',
      size: 'sm',
      disabled: busy || external,
      onClick: () => actions.run('kb.restart', '引擎已重启')
    },
    h(UiIcon, { name: 'rotate-clockwise-2' }),
    actions.pending === 'kb.restart' ? '重启中…' : '重启引擎'
  )
  return h(
    'div',
    { className: 'kb-center' },
    h(
      Card,
      { className: 'kb-center-card' },
      h(
        CardHeader,
        null,
        h(
          CardTitle,
          null,
          h('span', { className: 'kb-title-with-dot' }, h(StatusDot, { tone: 'offline' }), '知识库引擎离线')
        ),
        h(
          CardDescription,
          null,
          `模式：${modeLabel(status.mode)}${status.unit === '' ? '' : ` · Unit：${status.unit}`}`
        ),
        h(CardAction, null, h(Badge, { variant: 'destructive' }, '离线'))
      ),
      h(
        CardContent,
        null,
        h(
          'div',
          { className: 'kb-card-stack' },
          typeof options.message === 'string' && options.message !== ''
            ? h(
                Alert,
                { className: 'kb-alert-muted' },
                h(UiIcon, { name: 'alert-circle' }),
                h(AlertTitle, null, '连接消息'),
                h(AlertDescription, null, options.message)
              )
            : null,
          status.lastError !== '' ? errorAlert(status.lastError, '引擎错误') : null,
          h(
            Collapsible,
            { defaultOpen: true },
            h(
              'div',
              { className: 'kb-log-head' },
              h(
                CollapsibleTrigger,
                { render: h(Button, { variant: 'ghost', size: 'sm' }, h(UiIcon, { name: 'chevron-down' }), '最近日志') }
              ),
              recent.length > 0
                ? h(CopyButton, { value: recentText, label: '复制日志' })
                : h('span', { className: 'kb-rule-muted' }, '暂无日志')
            ),
            h(
              CollapsibleContent,
              null,
              h(
                'pre',
                { className: 'kb-log', 'data-wrap': 'true' },
                recent.length > 0 ? recentText : '暂无日志'
              )
            )
          ),
          external
            ? h(
                'p',
                { className: 'kb-hint-text' },
                '外部模式：ChatLuna 不托管该引擎，请到外部服务重启后再点「重试连接」。'
              )
            : null
        )
      ),
      h(
        CardFooter,
        null,
        h(
          'div',
          { className: 'kb-card-footer-actions' },
          h(
            Button,
            {
              variant: 'outline',
              size: 'sm',
              disabled: busy || retrying || typeof options.onRetry !== 'function',
              onClick: options.onRetry
            },
            h(UiIcon, { name: 'refresh' }),
            retrying ? '重试中…' : '重试连接'
          ),
          external
            ? h(
                Tooltip,
                null,
                h(
                  TooltipTrigger,
                  {
                    render: h('span', {
                      className: 'kb-tooltip-anchor',
                      title: '外部模式：引擎由外部服务托管，请到外部服务里重启'
                    })
                  },
                  restart
                ),
                h(TooltipContent, null, '外部模式：引擎由外部服务托管，请到外部服务里重启')
              )
            : restart
        )
      )
    )
  )
}

// ---- 从 ChatLuna 同步模型配置 ---------------------------------------------
// 列表只来自服务端脱敏元数据；页面从不接收、保存或展示 API Key。
const MODEL_TYPE_LABELS = {
  chat: '对话模型',
  embedding: 'Embedding 模型',
  vlm: '视觉模型（VLM）',
  rerank: 'ReRank 模型'
}
const MODEL_TYPE_ORDER = ['chat', 'embedding', 'vlm', 'rerank']
const MODEL_ROLE_LABELS = { chat: '对话', embedding: 'Embedding', vlm: 'VLM', rerank: 'ReRank' }
const MODEL_GROUP_LIMIT = 5
const MODEL_SYNC_LIMIT = 32

function modelRoleLabel(role) {
  return MODEL_ROLE_LABELS[role] ?? 'Embedding'
}

function importRolesFor(item) {
  const roles = [item?.type]
  if (item?.type === 'chat' && item?.supportsVision === true) roles.push('vlm')
  return roles.filter((role) => MODEL_TYPE_LABELS[role] !== undefined)
}

function shortenUrl(value, max = 52) {
  const text = typeof value === 'string' ? value : ''
  if (text === '') return '未配置 baseUrl'
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

/** ChatLuna 侧模型标识：脱敏卡片可能用 modelId、name 或 id 作为唯一键。 */
function modelIdOf(item) {
  return textOf(item?.modelId) || textOf(item?.name) || textOf(item?.id)
}

function modelBaseUrlOf(item) {
  return textOf(item?.baseUrl) || textOf(item?.base_url)
}

function modelSelectionKey(item) {
  return `${item?.providerId ?? ''}\u0000${item?.modelId ?? ''}\u0000${item?.type ?? ''}`
}

/** baseUrl 归一化：去空白、去尾斜杠、主机与路径大小写不敏感。 */
export function normalizeModelBaseUrl(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') return ''
  return text.replace(/\/+$/, '').toLowerCase()
}

/** 知识库里已有模型的匹配键：modelId + baseUrl + type。 */
/** WeKnora 后端类型 → 前端角色；ChatLuna 卡片本身已是 chat/vlm/embedding/rerank。 */
export function canonicalModelRole(value) {
  const role = textOf(value).toLowerCase()
  if (role === 'knowledgeqa' || role === 'knowledge_qa' || role === 'qa' || role === 'chat') return 'chat'
  if (role === 'embedding') return 'embedding'
  if (role === 'vllm' || role === 'vlm') return 'vlm'
  if (role === 'rerank') return 'rerank'
  return role
}

function modelTargetKey(item, role = '') {
  return `${modelIdOf(item)}\u0000${normalizeModelBaseUrl(modelBaseUrlOf(item))}\u0000${
    canonicalModelRole(role || textOf(item?.type))
  }`
}

/** 把 `kb.models.weknora` 的返回（数组或 {models}）摊平成可匹配的键集合。 */
export function syncedModelKeys(value) {
  const list = Array.isArray(value) ? value : Array.isArray(value?.models) ? value.models : []
  const keys = new Set()
  for (const item of list) {
    if (item === null || typeof item !== 'object') continue
    const role = textOf(item.role) || textOf(item.type)
    const key = modelTargetKey(item, role)
    if (modelIdOf(item) !== '') keys.add(key)
  }
  return keys
}

function keySetOf(value) {
  if (value instanceof Set) return value
  return new Set(Array.isArray(value) ? value : [])
}

/** 工作站/向导共用的已同步判定；role 缺省时用卡片自身的 type。 */
export function modelIsSynced(item, role, syncedKeys) {
  const set = keySetOf(syncedKeys)
  const requested = role || textOf(item?.type)
  if (requested === 'both') {
    return set.has(modelTargetKey(item, 'chat')) && set.has(modelTargetKey(item, 'vlm'))
  }
  return set.has(modelTargetKey(item, requested))
}

const MODEL_FILTER_LABELS = {
  chat: '对话',
  embedding: 'Embedding',
  vlm: 'VLM',
  rerank: 'ReRank'
}

const providerGroupOf = (item) => {
  const label = typeof item?.providerLabel === 'string' ? item.providerLabel.trim() : ''
  if (label !== '') return label
  const id = typeof item?.providerId === 'string' ? item.providerId.trim() : ''
  return id === '' ? '—' : id
}

/** 分组展示名：去掉 chatluna 内部前缀与 8+ 位实例后缀；原值仍用于 key/title。 */
export function modelProviderLabel(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (raw === '') return '—'
  const stripped = raw.replace(/^chatluna-provider-/i, '').replace(/-[a-z0-9]{8,}$/i, '')
  return stripped === '' ? raw : stripped
}

function roleFor(item, roles) {
  const key = modelSelectionKey(item)
  const requested = typeof roles === 'object' && roles !== null ? roles[key] : undefined
  const choices = importRolesFor(item)
  // 多模态对话模型默认双角色：一次勾选同时注册 KnowledgeQA + VLLM。
  if (choices.includes('chat') && choices.includes('vlm')) {
    if (requested === 'both' || requested === 'chat' || requested === 'vlm') return requested
    return 'both'
  }
  return choices.includes(requested) ? requested : item.type
}

/** 角色选择项：视觉对话模型提供双角色/仅对话/仅视觉。 */
function roleChoices(item) {
  const roles = importRolesFor(item)
  if (roles.includes('chat') && roles.includes('vlm')) return ['both', 'chat', 'vlm']
  return roles
}

/** 一个勾选模型展开为一次同步的角色记录列表。 */
export function rolesForSync(item, roles) {
  const role = roleFor(item, roles)
  return role === 'both' ? ['chat', 'vlm'] : [role]
}

/** 已选统计：按实际同步角色（VLM 切换后计入 VLM）分类。 */
export function syncSelectionSummary(models, selectedKeys, roles = {}) {
  const list = Array.isArray(models) ? models : []
  const chosen = keySetOf(selectedKeys)
  const counts = { chat: 0, embedding: 0, vlm: 0, rerank: 0 }
  for (const item of list) {
    if (!chosen.has(modelSelectionKey(item))) continue
    const role = roleFor(item, roles)
    for (const one of role === 'both' ? ['chat', 'vlm'] : [role]) {
      if (counts[one] !== undefined) counts[one] += 1
    }
  }
  const total = MODEL_TYPE_ORDER.reduce((sum, role) => sum + counts[role], 0)
  const parts = MODEL_TYPE_ORDER.filter((role) => counts[role] > 0).map(
    (role) => `${MODEL_ROLE_LABELS[role]} ${counts[role]}`
  )
  return {
    total,
    counts,
    label: total === 0 ? '请选择要同步的模型' : `已选 ${total} 个（${parts.join(' · ')}）`
  }
}

/** 推荐预选：一个未同步的 Embedding + 一个未同步的对话/多模态模型。 */
export function recommendModelKeys(models, syncedKeys = []) {
  const list = Array.isArray(models) ? models.filter((item) => item !== null && typeof item === 'object') : []
  const ready = (item) => importRolesFor(item).length > 0 && !modelIsSynced(item, roleFor(item, {}), syncedKeys)
  const embedding = list.find((item) => item.type === 'embedding' && ready(item))
  const chat =
    list.find((item) => item.type === 'chat' && item.supportsVision === true && ready(item)) ??
    list.find((item) => item.type === 'chat' && ready(item)) ??
    list.find((item) => item.type === 'vlm' && ready(item))
  return [embedding, chat].filter((item) => item !== undefined).map(modelSelectionKey)
}

/**
 * 模型同步列表的搜索/类型筛选/厂商分组（纯函数，SSR 与单测共用）。
 * - 类型计数与 chips 基于完整目录，只展示有模型的类型；
 * - 每个厂商默认最多 5 行；已勾选行自动展开到可见范围。
 * @returns {{matched: object[], counts: Record<string, number>, typeOptions: object[], activeType: string, groups: object[], empty: boolean}}
 */
export function modelCopyReport(models, options = {}) {
  const list = Array.isArray(models) ? models.filter((item) => item !== null && typeof item === 'object') : []
  const query = typeof options.query === 'string' ? options.query.trim() : ''
  const requestedType = typeof options.type === 'string' && options.type !== '' ? options.type : 'all'
  const selectedKeys =
    Array.isArray(options.selectedKeys) && options.selectedKeys.length > 0
      ? options.selectedKeys
      : typeof options.selectedKey === 'string' && options.selectedKey !== ''
        ? [options.selectedKey]
        : []
  const selectedSet = keySetOf(selectedKeys)
  const expanded = options.expanded !== null && typeof options.expanded === 'object' ? options.expanded : {}
  const matched =
    query === ''
      ? list
      : list.filter((item) =>
          matchesQuery(query, item.providerLabel, item.providerId, item.modelId, item.baseUrl)
        )
  // 计数基于完整目录，chips 在搜索过程中保持稳定；只展示有模型的类型。
  const counts = { all: list.length }
  for (const item of list) {
    if (MODEL_TYPE_LABELS[item.type] === undefined) continue
    counts[item.type] = (counts[item.type] ?? 0) + 1
  }
  const typeOptions = [
    { value: 'all', label: '全部', count: counts.all },
    ...MODEL_TYPE_ORDER.filter((type) => (counts[type] ?? 0) > 0).map((type) => ({
      value: type,
      label: MODEL_FILTER_LABELS[type] ?? type,
      count: counts[type]
    }))
  ]
  const activeType = requestedType === 'all' || counts[requestedType] > 0 ? requestedType : 'all'
  const typed = activeType === 'all' ? matched : matched.filter((item) => item.type === activeType)
  const groupMap = new Map()
  for (const item of typed) {
    const key = providerGroupOf(item)
    if (!groupMap.has(key)) groupMap.set(key, [])
    groupMap.get(key).push(item)
  }
  const groups = []
  for (const [key, items] of groupMap) {
    const selectedIndex = items.findIndex((item) => selectedSet.has(modelSelectionKey(item)))
    const isExpanded = expanded[key] === true
    const limit = isExpanded
      ? items.length
      : selectedIndex >= MODEL_GROUP_LIMIT
        ? selectedIndex + 1
        : Math.min(items.length, MODEL_GROUP_LIMIT)
    const visible = items.slice(0, limit)
    groups.push({
      key,
      label: modelProviderLabel(key),
      items: visible,
      allItems: items,
      total: items.length,
      hidden: items.length - visible.length,
      expanded: isExpanded,
      hasSelected: selectedIndex >= 0
    })
  }
  return { matched, counts, typeOptions, activeType, groups, empty: typed.length === 0 }
}

/** 后端脱敏滤网之外再收窄一次：失败原因里绝不回显疑似密钥。 */
export function sanitizeSyncReason(value) {
  let text = typeof value === 'string' ? value : textOf(value?.message)
  text = text
    .replace(/(?:sk|api|key)[-_]?[A-Za-z0-9]{8,}/gi, '••••')
    .replace(/Bearer\s+\S+/gi, 'Bearer ••••')
    .replace(/api[_-]?key\s*[=:]\s*\S+/gi, 'apiKey=••••')
  return text.length > 160 ? `${text.slice(0, 159)}…` : text
}

/** 批量同步响应归一化：兼容 {result}、{summary} 与直接返回三种形状。 */
export function syncBatchOutcome(response, items = []) {
  const data =
    response?.result !== undefined && response.result !== null
      ? response.result
      : response?.summary !== undefined && response.summary !== null
        ? response.summary
        : response
  const source = data !== null && typeof data === 'object' ? data : {}
  const results = Array.isArray(source.results)
    ? source.results.filter((item) => item !== null && typeof item === 'object')
    : []
  const statusOf = (item) => textOf(item.status).toLowerCase()
  const count = (...names) => results.filter((item) => names.includes(statusOf(item))).length
  const imported = finite(source.imported) ?? count('imported', 'created', 'synced', 'ok', 'success')
  const skipped = finite(source.skipped) ?? count('skipped', 'exists', 'existed')
  const failed = finite(source.failed) ?? count('failed', 'error')
  return {
    total: finite(source.total) ?? (items.length > 0 ? items.length : results.length),
    imported,
    skipped,
    failed,
    boundEmbeddingModelId: textOf(source.boundEmbeddingModelId) || '',
    boundEmbeddingModelName: textOf(source.boundEmbeddingModelName) || '',
    boundSummaryModelId: textOf(source.boundSummaryModelId) || '',
    boundSummaryModelName: textOf(source.boundSummaryModelName) || '',
    boundVlmModelId: textOf(source.boundVlmModelId) || '',
    boundVlmModelName: textOf(source.boundVlmModelName) || '',
    results
  }
}

export function syncOutcomeLabel(summary) {
  if (summary === null || typeof summary !== 'object') return ''
  const imported = finite(summary.imported) ?? 0
  const skipped = finite(summary.skipped) ?? 0
  const failed = finite(summary.failed) ?? 0
  return `同步完成：成功 ${imported} 个 · 跳过 ${skipped} 个（已存在） · 失败 ${failed} 个`
}

/**
 * 批量同步后的本地状态折叠（纯函数）：成功/跳过的项取消勾选并点亮已同步，
 * 失败项保留勾选并写入脱敏原因。全成功时由调用方决定是否自动进入下一步。
 */
export function applySyncOutcome(state, items, response) {
  const models = Array.isArray(state?.models) ? state.models : []
  const roles = state?.roles !== null && typeof state?.roles === 'object' ? state.roles : {}
  const nextSynced = new Set(keySetOf(state?.syncedKeys))
  const remaining = new Set(keySetOf(state?.selectedKeys))
  const itemErrors = {}
  const successes = []
  const findings = syncBatchOutcome(response, items)
  const results =
    findings.results.length > 0
      ? findings.results
      : findings.failed === 0
        ? items.map((item) => ({ ...item, status: 'imported' }))
        : []
  const summary = results === findings.results ? findings : { ...findings, results }
  for (const item of items) {
    const match = results.find(
      (entry) =>
        textOf(entry.providerId) === textOf(item.providerId) &&
        textOf(entry.modelId) === textOf(item.modelId) &&
        textOf(entry.role) === textOf(item.role)
    )
    if (match === undefined) continue
    const model = models.find(
      (candidate) =>
        textOf(candidate.providerId) === textOf(item.providerId) &&
        textOf(candidate.modelId) === textOf(item.modelId) &&
        rolesForSync(candidate, roles).includes(item.role)
    )
    if (model === undefined) continue
    const status = textOf(match.status).toLowerCase()
    if (status === 'skipped' || status === 'exists' || status === 'existed') {
      remaining.delete(modelSelectionKey(model))
      nextSynced.add(modelTargetKey(model, item.role))
      successes.push(item)
    } else if (
      status === 'imported' ||
      status === 'created' ||
      status === 'synced' ||
      status === 'ok' ||
      status === 'success'
    ) {
      remaining.delete(modelSelectionKey(model))
      nextSynced.add(modelTargetKey(model, item.role))
      successes.push(item)
    } else {
      itemErrors[modelSelectionKey(model)] = sanitizeSyncReason(match.reason || match.error || '同步失败')
    }
  }
  return {
    summary,
    syncedKeys: [...nextSynced],
    selectedKeys: [...remaining],
    itemErrors,
    successes,
    complete: summary.failed === 0 && successes.length === items.length
  }
}

/**
 * 纯渲染层：多选同步工作台，弹窗与向导共用。
 * @param {{
 *   layout?: 'workbench'|'wizard',
 *   state: 'idle'|'loading'|'ready'|'error',
 *   models: Array<object>,
 *   error?: string,
 *   selectedKeys?: string[],
 *   roles?: object,
 *   syncedKeys?: string[]|Set<string>,
 *   query?: string,
 *   type?: string,
 *   expanded?: object,
 *   syncing?: boolean,
 *   syncProgress?: {done: number, total: number},
 *   syncSummary?: object|null,
 *   syncError?: string,
 *   itemErrors?: object,
 *   bindDefaultKb?: boolean,
 *   onLoad?: Function,
 *   onToggle?: Function,
 *   onGroupSelect?: Function,
 *   onClear?: Function,
 *   onRoleChange?: Function,
 *   onQueryChange?: Function,
 *   onTypeChange?: Function,
 *   onToggleGroup?: Function,
 *   onSync?: Function,
 *   onClose?: Function,
 *   onSkip?: Function
 * }} m
 */
export function modelCopyView(m = {}) {
  const models = Array.isArray(m.models) ? m.models : []
  const selectedKeys = Array.isArray(m.selectedKeys) ? m.selectedKeys : []
  const selectedSet = keySetOf(selectedKeys)
  const roles = m.roles !== null && typeof m.roles === 'object' ? m.roles : {}
  const synced = keySetOf(m.syncedKeys)
  const query = typeof m.query === 'string' ? m.query : ''
  const report = modelCopyReport(models, {
    query,
    type: m.type,
    expanded: m.expanded,
    selectedKeys
  })
  const summary = syncSelectionSummary(models, selectedKeys, roles)
  const total = summary.total
  const wizard = m.layout === 'wizard'
  const state = typeof m.state === 'string' ? m.state : 'idle'
  const loadLabel = state === 'loading' ? '刷新中…' : '刷新'
  const fullLabel = (item) => `${item.providerLabel || item.providerId || '—'} · ${item.modelId || '—'}`
  const syncResult = m.syncSummary !== null && typeof m.syncSummary === 'object' ? m.syncSummary : null
  const progress = m.syncProgress !== null && typeof m.syncProgress === 'object' ? m.syncProgress : {}
  const errorOf = (key) => (m.itemErrors !== null && typeof m.itemErrors === 'object' ? m.itemErrors[key] : undefined)
  const doToggle = (key) => (typeof m.onToggle === 'function' ? () => m.onToggle(key) : undefined)
  const doRole = (key, role) =>
    typeof m.onRoleChange === 'function'
      ? (event) => {
          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
          m.onRoleChange(key, role)
        }
      : undefined

  const syncLabel = () => {
    if (m.syncing === true) {
      const done = finite(progress.done) ?? 0
      const limit = finite(progress.total) ?? Math.max(1, total)
      return `同步中 (${done}/${limit})…`
    }
    if (total === 0) return '同步到知识库'
    return wizard ? `同步所选模型并继续 (${total})` : `同步所选模型 (${total})`
  }

  const syncButton = () =>
    h(
      Button,
      {
        size: 'sm',
        disabled: total === 0 || m.syncing === true || typeof m.onSync !== 'function',
        onClick: typeof m.onSync === 'function' ? m.onSync : undefined
      },
      syncLabel()
    )

  const roleSwitch = (item) => {
    const key = modelSelectionKey(item)
    const active = roleFor(item, roles)
    return h(
      'div',
      { className: 'kb-model-inline-role', role: 'group', 'aria-label': '同步为' },
      roleChoices(item).map((role) =>
        h(
          Button,
          {
            key: role,
            type: 'button',
            variant: active === role ? 'secondary' : 'ghost',
            size: 'sm',
            'aria-pressed': active === role ? 'true' : 'false',
            onClick: doRole(key, role)
          },
          role === 'both' ? '对话 + 视觉（推荐）' : role === 'vlm' ? '仅视觉' : '仅对话'
        )
      )
    )
  }

  const itemCard = (item) => {
    const key = modelSelectionKey(item)
    const active = selectedSet.has(key)
    const role = roleFor(item, roles)
    const already = modelIsSynced(item, role, synced)
    const failure = sanitizeSyncReason(errorOf(key))
    return h(
      'div',
      {
        key,
        className: `kb-model-item${active ? ' kb-model-item-selected' : ''}${already ? ' kb-model-item-synced' : ''}`,
        title: fullLabel(item),
        role: 'checkbox',
        tabIndex: 0,
        'aria-checked': active ? 'true' : 'false',
        'aria-pressed': active ? 'true' : 'false',
        onClick: doToggle(key),
        onKeyDown:
          typeof m.onToggle === 'function'
            ? (event) => {
                if (event.target !== event.currentTarget) return
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault?.()
                  m.onToggle(key)
                }
              }
            : undefined
      },
      h(
        'span',
        { className: 'kb-model-main' },
        h(
          'span',
          { className: 'kb-model-title' },
          h('span', { className: 'kb-model-model-id' }, modelIdOf(item) || '—'),
          h(Badge, { variant: item.type === 'embedding' ? 'secondary' : 'outline' }, modelRoleLabel(item.type)),
          item.supportsVision === true && item.type !== 'vlm'
            ? h(Badge, { variant: 'secondary' }, '支持视觉')
            : null,
          item.protocolHint ? h(Badge, { variant: 'outline' }, '原生协议') : null,
          already ? h(Badge, { className: 'kb-model-synced-badge' }, '已同步') : null
        ),
        h('span', { className: 'kb-model-url', title: modelBaseUrlOf(item) }, shortenUrl(modelBaseUrlOf(item))),
        item.protocolHint
          ? h(
              'span',
              { className: 'kb-muted-text' },
              '该路由使用非 OpenAI 原生协议，同步后可能需要在知识库设置中调整接口类型。'
            )
          : null,
        active && roleSwitch(item)
      ),
      failure !== ''
        ? h('span', { className: 'kb-model-error' }, `原因：${failure}`)
        : null,
      h(
        'span',
        {
          className: 'kb-model-checkbox',
          'data-checked': active ? 'true' : 'false',
          'aria-hidden': 'true'
        },
        active ? h(UiIcon, { name: 'check' }) : null
      )
    )
  }

  const groupBody = (group) => {
    const selectable = group.allItems
      .filter((item) => !modelIsSynced(item, roleFor(item, roles), synced))
      .map(modelSelectionKey)
    const everyKey = group.allItems.map(modelSelectionKey)
    return h(
      'div',
      { key: group.key, className: 'kb-model-group' },
      h(
        'div',
        { className: 'kb-model-group-head' },
        h('p', { className: 'kb-model-group-title' }, group.label),
        h('div', { className: 'kb-model-group-actions' },
          h(Badge, { variant: 'outline' }, String(group.total)),
          h(
            Button,
            {
              variant: 'ghost',
              size: 'sm',
              disabled: typeof m.onGroupSelect !== 'function',
              onClick:
                typeof m.onGroupSelect === 'function' ? () => m.onGroupSelect(selectable, true) : undefined
            },
            '全选本组'
          ),
          h(
            Button,
            {
              variant: 'ghost',
              size: 'sm',
              disabled: typeof m.onGroupSelect !== 'function',
              onClick:
                typeof m.onGroupSelect === 'function' ? () => m.onGroupSelect(everyKey, false) : undefined
            },
            '取消本组'
          )
        )
      ),
      h('div', { className: 'kb-model-list' }, group.items.map(itemCard)),
      group.hidden > 0
        ? h(
            Button,
            {
              variant: 'ghost',
              size: 'sm',
              className: 'kb-model-more',
              onClick: () =>
                typeof m.onToggleGroup === 'function' ? m.onToggleGroup(group.key) : undefined
            },
            `显示更多 ${group.hidden}`
          )
        : null,
      group.expanded && group.total > MODEL_GROUP_LIMIT
        ? h(
            Button,
            {
              variant: 'ghost',
              size: 'sm',
              className: 'kb-model-more',
              onClick: () =>
                typeof m.onToggleGroup === 'function' ? m.onToggleGroup(group.key) : undefined
            },
            '收起'
          )
        : null
    )
  }

  const resultBar = () => {
    if (!m.syncError && syncResult === null) return null
    return h(
      'div',
      { className: 'kb-model-result' },
      m.syncError ? errorAlert(m.syncError, '同步失败') : null,
      syncResult !== null
        ? h(
            Alert,
            { className: syncResult.failed > 0 ? 'kb-alert-warning' : 'kb-alert-success' },
            h(UiIcon, { name: syncResult.failed > 0 ? 'alert-circle' : 'check' }),
            h(AlertTitle, null, syncOutcomeLabel(syncResult)),
            syncResult.boundEmbeddingModelId !== ''
              ? h(AlertDescription, null, '已自动绑定默认知识库的 Embedding 模型。')
              : null
          )
        : null
    )
  }

  let body
  if (state === 'loading') {
    body = h(
      'div',
      { className: 'kb-model-scroll' },
      h(Skeleton, { className: 'kb-skeleton-row' }),
      h(Skeleton, { className: 'kb-skeleton-row' })
    )
  } else if (state === 'error' && typeof m.error === 'string' && m.error !== '') {
    body = h('div', { className: 'kb-model-scroll' }, errorAlert(m.error, '读取模型列表失败'))
  } else if (state === 'idle') {
    body = h('div', { className: 'kb-model-scroll' }, h('p', { className: 'kb-muted-text' }, '点击刷新加载模型列表。'))
  } else if (models.length === 0) {
    body = h(
      'div',
      { className: 'kb-model-scroll' },
      h('p', { className: 'kb-muted-text' }, 'ChatLuna 暂无可用于同步的知识库模型。')
    )
  } else if (report.groups.length === 0) {
    body = h(
      'div',
      { className: 'kb-model-scroll' },
      h('p', { className: 'kb-muted-text' }, '没有匹配的模型；调整搜索关键词或类型筛选。')
    )
  } else {
    body = h('div', { className: 'kb-model-scroll' }, report.groups.map(groupBody))
  }

  return h(
    'div',
    { className: `kb-model-workbench${wizard ? ' kb-model-workbench-wizard' : ''}` },
    wizard
      ? null
      : h(
          'div',
          { className: 'kb-model-workbench-header' },
          h(DialogTitle, { className: 'kb-model-workbench-title' }, '从 ChatLuna 同步模型'),
          h(
            'p',
            { className: 'kb-model-workbench-subtitle' },
            '勾选已配置的模型一次性同步到知识库；仅读取配置元数据，不会暴露 API Key。'
          )
        ),
    h(
      'div',
      { className: 'kb-model-toolbar' },
      h(SearchBox, {
        value: query,
        onChange: (value) => (typeof m.onQueryChange === 'function' ? m.onQueryChange(value) : undefined),
        placeholder: '搜索厂商、模型或地址…',
        clearLabel: '清除搜索'
      }),
      h(FilterChips, {
        options: report.typeOptions,
        value: report.activeType,
        onChange: (value) => (typeof m.onTypeChange === 'function' ? m.onTypeChange(value) : undefined),
        label: '按模型类型筛选'
      }),
      h(
        Button,
        {
          variant: 'outline',
          size: 'sm',
          disabled: state === 'loading' || typeof m.onLoad !== 'function',
          onClick: typeof m.onLoad === 'function' ? m.onLoad : undefined
        },
        loadLabel
      )
    ),
    body,
    resultBar(),
    h(
      'div',
      { className: 'kb-model-dialog-footer' },
      h(
        'div',
        { className: 'kb-model-selection' },
        h('span', { className: 'kb-model-selection-text' }, summary.label),
        total > 0
          ? h(
              Button,
              {
                variant: 'ghost',
                size: 'sm',
                onClick: typeof m.onClear === 'function' ? m.onClear : undefined
              },
              '清空已选'
            )
          : null
      ),
      h(
        'div',
        { className: 'kb-model-footer-actions' },
        wizard && typeof m.onSkip === 'function'
          ? h(Button, { variant: 'outline', size: 'sm', onClick: m.onSkip }, '跳过，稍后同步')
          : null,
        !wizard && typeof m.onClose === 'function'
          ? h(Button, { variant: 'outline', size: 'sm', onClick: m.onClose }, '取消')
          : null,
        syncButton()
      )
    )
  )
}

function ModelSyncPanel({
  layout = 'workbench',
  autoLoad = false,
  autoRecommend = false,
  bindDefaultKb = false,
  onClose,
  onSkip,
  onDone
} = {}) {
  const [state, setState] = useState('idle')
  const [models, setModels] = useState([])
  const [error, setError] = useState('')
  const [selectedKeys, setSelectedKeys] = useState([])
  const [roles, setRoles] = useState({})
  const [syncedKeys, setSyncedKeys] = useState([])
  const [query, setQuery] = useState('')
  const [modelType, setModelType] = useState('all')
  const [expanded, setExpanded] = useState({})
  const [syncing, setSyncing] = useState(false)
  const [syncProgress, setSyncProgress] = useState({ done: 0, total: 0 })
  const [syncSummary, setSyncSummary] = useState(null)
  const [syncError, setSyncError] = useState('')
  const [itemErrors, setItemErrors] = useState({})
  const autoLoadRef = useRef(false)

  const load = useCallback(async () => {
    setState('loading')
    setError('')
    try {
      const [chatluna, weknora] = await Promise.allSettled([
        callAction('kb.models.chatluna', {}),
        callAction('kb.models.weknora', {})
      ])
      if (chatluna.status === 'rejected') throw chatluna.reason
      const list = Array.isArray(chatluna.value?.models) ? chatluna.value.models : []
      const existing = weknora.status === 'fulfilled' ? syncedModelKeys(weknora.value) : new Set()
      setModels(list)
      setSyncedKeys([...existing])
      setSelectedKeys(autoRecommend ? recommendModelKeys(list, existing) : [])
      setRoles({})
      setQuery('')
      setModelType('all')
      setExpanded({})
      setSyncSummary(null)
      setSyncError('')
      setItemErrors({})
      setState('ready')
    } catch (err) {
      setError(apiErrorMessage(err))
      setState('error')
    }
  }, [autoRecommend])

  // 工作台/向导首次出现时懒加载一次；不阻塞页面首屏。
  useEffect(() => {
    if (!autoLoad || autoLoadRef.current || state !== 'idle') return
    autoLoadRef.current = true
    load()
  }, [autoLoad, state, load])

  const sync = useCallback(async () => {
    const chosen = models.filter((item) => selectedKeys.includes(modelSelectionKey(item)))
    if (chosen.length === 0) return
    const items = chosen.flatMap((item) =>
      rolesForSync(item, roles).map((role) => ({
        providerId: item.providerId,
        modelId: item.modelId,
        role
      }))
    )
    if (items.length > MODEL_SYNC_LIMIT) {
      setSyncError(`一次最多同步 ${MODEL_SYNC_LIMIT} 条模型记录，请减少勾选后再试。`)
      return
    }
    setSyncing(true)
    setSyncError('')
    setSyncSummary(null)
    setItemErrors({})
    setSyncProgress({ done: 0, total: items.length })
    try {
      const response = await callAction('kb.models.syncBatch', {
        items,
        bindDefaultKb: bindDefaultKb === true
      })
      const applied = applySyncOutcome(
        { models, selectedKeys, syncedKeys, roles },
        items,
        response
      )
      setSyncedKeys(applied.syncedKeys)
      setSelectedKeys(applied.selectedKeys)
      setItemErrors(applied.itemErrors)
      setSyncProgress({ done: items.length, total: items.length })
      setSyncSummary(applied.summary)
      if (applied.complete && typeof onDone === 'function') {
        onDone(applied.summary, applied.successes)
      }
    } catch (err) {
      setSyncError(apiErrorMessage(err))
    } finally {
      setSyncing(false)
    }
  }, [models, selectedKeys, roles, syncedKeys, bindDefaultKb, onDone])

  const toggleGroup = useCallback(
    (keys, select) => {
      const list = Array.isArray(keys) ? keys : []
      setSelectedKeys((current) => {
        const next = new Set(current)
        for (const key of list) {
          if (select) next.add(key)
          else next.delete(key)
        }
        return [...next]
      })
    },
    []
  )

  return modelCopyView({
    layout,
    state,
    models,
    error,
    selectedKeys,
    roles,
    syncedKeys,
    query,
    type: modelType,
    expanded,
    syncing,
    syncProgress,
    syncSummary,
    syncError,
    itemErrors,
    bindDefaultKb,
    onLoad: load,
    onToggle: (key) => {
      setSelectedKeys((current) =>
        current.includes(key) ? current.filter((item) => item !== key) : [...current, key]
      )
      setItemErrors((current) => {
        if (current[key] === undefined) return current
        const next = { ...current }
        delete next[key]
        return next
      })
    },
    onGroupSelect: toggleGroup,
    onClear: () => {
      setSelectedKeys([])
      setRoles({})
    },
    onRoleChange: (key, role) => setRoles((current) => ({ ...current, [key]: role })),
    onQueryChange: (value) => setQuery(value),
    onTypeChange: (value) => setModelType(value === '' ? 'all' : value),
    onToggleGroup: (key) =>
      setExpanded((current) => ({ ...current, [key]: current[key] !== true })),
    onSync: sync,
    onClose,
    onSkip
  })
}

// ---- Phase 4 安装向导 ------------------------------------------------------
// 结构：InstallWizard 持有全部表单/请求状态；WizardPanel 是纯渲染层，接收一个
// model，便于 SSR 桩测试逐步渲染 0..3。所有网络调用都经由 callAction 或原生
// fetch，绝不把密钥写进页面文本。
//
// 新版 OOBE：模式 → 安装并启动（仅拉起引擎，OCR 组件改为按需下载）→ 同步模型 →
// 准备就绪。安装完成后的 start 串联全部软降级，绝不用可选组件事务卡死主流程。

function TextField({ id, label, value, onChange, placeholder, type, hint, disabled, autoComplete }) {
  return h(
    Field,
    null,
    h(FieldLabel, { htmlFor: id }, label),
    h(Input, {
      id,
      type: type ?? 'text',
      value,
      placeholder,
      disabled,
      autoComplete: autoComplete ?? 'off',
      onChange: (event) => onChange(event.target.value)
    }),
    hint ? h(FieldDescription, null, hint) : null
  )
}

function WizardSteps({ step }) {
  return h(
    'ol',
    { className: 'kb-steps', 'aria-label': '安装步骤' },
    WIZARD_STEPS.map((item, index) => {
      const state = index === step ? 'current' : index < step ? 'done' : 'todo'
      return h(
        'li',
        { key: item.key, className: 'kb-step', 'aria-current': index === step ? 'step' : undefined },
        h('span', { className: 'kb-step-dot', 'data-state': state, 'aria-hidden': true }, String(index + 1)),
        h('span', { className: 'kb-step-label', 'data-state': state }, item.label),
        index < WIZARD_STEPS.length - 1 ? h('span', { className: 'kb-step-line', 'aria-hidden': true }) : null
      )
    })
  )
}

function ModeCard({ title, description, badge, selected, onClick }) {
  return h(
    'button',
    { type: 'button', className: 'kb-mode-card', 'aria-pressed': selected, onClick },
    h(
      'span',
      { className: 'kb-mode-title' },
      title,
      badge ? h(Badge, { variant: 'secondary' }, badge) : null
    ),
    h('span', { className: 'kb-mode-desc' }, description)
  )
}

function installFeedback(install) {
  if (install.error !== '') return errorAlert(install.error, '安装失败')
  if (install.state === '' || install.state === 'idle') return null
  const detail = install.message !== '' ? install.message : install.active ? '正在处理…' : ''
  const bytes =
    install.total !== undefined
      ? `${formatBytes(install.received ?? 0)} / ${formatBytes(install.total)}`
      : install.received !== undefined
        ? formatBytes(install.received)
        : ''
  return h(
    Alert,
    { 'aria-live': 'polite', className: 'kb-alert-status' },
    h(AlertTitle, null, installStateLabel(install.state)),
    h(
      AlertDescription,
      null,
      h(
        'div',
        { className: 'kb-card-stack' },
        install.active || (install.percent !== undefined && install.percent < 100)
          ? h(Progress, { value: install.percent ?? null, 'aria-label': '安装进度' })
          : null,
        detail !== '' ? h('p', null, detail) : null,
        bytes !== '' ? h('p', { className: 'kb-num' }, bytes) : null
      )
    )
  )
}

const isOkay = (value) => value.state === 'ok'

function ocrReadyOf(status, detect) {
  const fromDetect = detect !== null && typeof detect === 'object' ? ocrSummary(detect) : null
  if (fromDetect !== null && fromDetect.available) return fromDetect
  return ocrSummary(status)
}

/** 托管引擎且 OCR 组件包可下载时，才给「下载 OCR 组件」入口；系统组件不做移除。 */
function ocrPackInstallable(status, ocr) {
  return status?.managed !== false && ocr.ready !== true && ocr.state !== 'disabled' && ocr.source !== 'system'
}

/** 已安装且运行的实例重进向导时直达同步步；已安装未运行停在安装步自动拉起。 */
export function initialWizardStep(status = {}, install = {}) {
  const installed = install.installed === true || status.installed === true
  const running = status.running === true
  if (installed && running) return 2
  if (installed) return 1
  return 0
}

/** 启动成功（或 live 状态翻到 running）后自动进入同步步；只会推进一次。 */
export function wizardAdvanceAfterStart({ step, started, running }) {
  if (step !== 1) return null
  return started === true || running === true ? 2 : null
}

function wizardBody(m) {
  const step = m.step
  const status = m.status
  const install = m.install
  const embedding = m.embedding

  if (step === 0) {
    const detected = m.detect
    const ocr = ocrReadyOf(status, detected.data)
    const platformText = detectSummary(detected.data)
    const ocrText =
      ocr.ready === true
        ? '本地 OCR 组件已就绪 ✓'
        : ocr.available && ocr.ready === false
          ? '本地 OCR 组件未就绪（扫描件识别为可选能力）'
          : '尚未检测本地 OCR 组件'
    return h(
      'div',
      { className: 'kb-card-stack' },
      h('p', { className: 'kb-section-lead' }, '选择知识库引擎的安装方式'),
      h(
        'div',
        { className: 'kb-mode-grid' },
        h(ModeCard, {
          title: '一键安装轻量引擎',
          badge: '推荐',
          description: '零 Docker，下载 WeKnora Lite 到本地数据目录；由 ChatLuna 托管进程。',
          selected: m.mode === 'lite',
          onClick: () => m.onMode('lite')
        }),
        h(ModeCard, {
          title: '连接已有 WeKnora 服务',
          description: '使用外部部署的 WeKnora，本向导不改写配置，只展示当前连接信息。',
          selected: m.mode === 'external',
          onClick: () => m.onMode('external')
        })
      ),
      h(
        'div',
        { className: 'kb-detect-row' },
        h('span', null, '环境预览'),
        h(
          'span',
          { 'data-error': detected.state === 'error' ? 'true' : undefined },
          detected.state === 'loading'
            ? '检测中…'
            : detected.state === 'error'
              ? '检测失败'
              : `${platformText !== '' ? platformText : '未知平台'} · ${ocrText}`
        )
      ),
      m.mode === 'external'
        ? h(
            Alert,
            null,
            h(UiIcon, { name: 'alert-circle' }),
            h(AlertTitle, null, '外部模式'),
            h(
              AlertDescription,
              null,
              h(
                'div',
                { className: 'kb-card-stack' },
                h(
                  'p',
                  null,
                  '当前为外部模式：ChatLuna 只连接已有 WeKnora，不会写入任何配置。请在插件配置中将 mode 设为 external，并填写 baseUrl 与 apiKeyFile 后重启插件。'
                ),
                embedding.baseUrl !== ''
                  ? h(CodeValue, { value: embedding.baseUrl })
                  : h('p', { className: 'kb-muted-text' }, '尚未读取到 baseUrl。'),
                h('p', { className: 'kb-muted-text' }, '连通正常时可继续把 ChatLuna 模型同步到外部引擎。')
              )
            )
          )
        : null,
      h(
        'div',
        { className: 'kb-form-actions' },
        m.mode === 'external'
          ? h(Button, { onClick: () => m.onStep(2) }, '下一步：同步模型')
          : h(Button, { onClick: () => m.onStep(1) }, '下一步：安装并启动')
      )
    )
  }

  if (step === 1) {
    const detected = m.detect
    const platformText = detectSummary(detected.data)
    const ocr = ocrReadyOf(status, detected.data)
    const running = status.running === true || m.started === true
    return h(
      'div',
      { className: 'kb-card-stack' },
      h('p', { className: 'kb-section-lead' }, '安装并启动引擎'),
      h(
        'div',
        { className: 'kb-detect-row' },
        h('span', null, '目标平台'),
        h(
          'span',
          { 'data-error': detected.state === 'error' ? 'true' : undefined },
          detected.state === 'loading'
            ? '检测中…'
            : detected.state === 'error'
              ? '检测失败'
              : platformText !== ''
                ? platformText
                : '未知'
        )
      ),
      detected.state === 'error' && detected.error ? errorAlert(detected.error, '平台检测失败') : null,
      ocr.ready === true
        ? h('p', { className: 'kb-ocr-ready' }, h(UiIcon, { name: 'check' }), '本地 OCR 组件已就绪 ✓')
        : h(
            'p',
            { className: 'kb-muted-text' },
            '扫描件 / 图片 OCR 为可选能力，暂不安装；安装完成后可在引擎状态页按需下载 OCR 组件。'
          ),
      h(
        Tabs,
        { value: m.source, onValueChange: (value) => m.onSource(String(value)) },
        h(
          TabsList,
          null,
          h(TabsTrigger, { value: 'release' }, h(UiIcon, { name: 'sparkles' }), '推荐一键安装'),
          h(TabsTrigger, { value: 'url' }, h(UiIcon, { name: 'download' }), '自定义 URL'),
          h(TabsTrigger, { value: 'upload' }, h(UiIcon, { name: 'upload' }), '离线包上传')
        ),
        h(
          TabsContent,
          { value: m.source, className: 'kb-source-body' },
          m.source === 'release'
            ? h(
                'div',
                { className: 'kb-card-stack' },
                (() => {
                  const release = detected.data && typeof detected.data === 'object' ? detected.data.release : null
                  if (!release || release.available !== true) {
                    return h(
                      Alert,
                      { variant: 'destructive' },
                      h(UiIcon, { name: 'alert-circle' }),
                      h(AlertTitle, null, '发布清单不可用'),
                      h(AlertDescription, null, release?.error || '检测失败或当前平台没有发布包。可切换到自定义 URL 或离线包上传。')
                    )
                  }
                  return h(
                    'div',
                    { className: 'kb-card-stack' },
                    h(
                      'div',
                      { className: 'kb-detect-row' },
                      h('span', null, '可安装版本'),
                      h('span', null, `${release.version || 'latest'} · ${formatBytes(release.size ?? 0)}`)
                    ),
                    h(
                      'p',
                      { className: 'kb-muted-text' },
                      `平台 ${detected.data?.platformKey || detected.data?.platform || ''} · 下载后强制校验 SHA-256。`
                    ),
                    h(
                      'p',
                      { className: 'kb-muted-text' },
                      ocr.ready
                        ? '本地 OCR 已就绪。'
                        : '扫描件 / 图片 OCR 为可选能力；安装完成后可在引擎状态页按需下载 OCR 组件，不影响文本 / Office 解析。'
                    ),
                    h(
                      'div',
                      { className: 'kb-form-actions' },
                      h(
                        Button,
                        { disabled: m.busy !== '' || install.active, onClick: m.onInstallRelease },
                        m.busy === 'install'
                          ? '准备安装…'
                          : m.installed
                            ? '一键启动引擎'
                            : '一键安装并启动'
                      )
                    )
                  )
                })()
              )
            : m.source === 'url'
            ? h(
                'div',
                { className: 'kb-card-stack' },
                h(TextField, {
                  id: 'kb-install-url',
                  label: '安装包 URL',
                  value: m.url,
                  onChange: m.onUrl,
                  placeholder: 'https://…/weknora-lite-kb-linux-amd64.tar.gz',
                  disabled: install.active
                }),
                h(TextField, {
                  id: 'kb-install-sha',
                  label: 'SHA-256（建议填写）',
                  value: m.sha,
                  onChange: m.onSha,
                  placeholder: '64 位十六进制',
                  disabled: install.active,
                  hint: '留空则由安装器决定是否跳过校验；填写时必须与服务端一致。'
                }),
                h(
                  'div',
                  { className: 'kb-form-actions' },
                  h(
                    Button,
                    { disabled: m.busy !== '' || install.active, onClick: m.onInstallUrl },
                    m.busy === 'install' ? '提交中…' : '开始下载安装'
                  )
                )
              )
            : h(
                'div',
                { className: 'kb-card-stack' },
                h(
                  Field,
                  null,
                  h(FieldLabel, { htmlFor: 'kb-install-file' }, '离线安装包（.tar.gz）'),
                  h(Input, {
                    id: 'kb-install-file',
                    type: 'file',
                    accept: '.tar.gz,.tgz,application/gzip',
                    disabled: m.busy !== '' || install.active,
                    onChange: (event) => {
                      const file = event.target.files && event.target.files[0]
                      if (file) m.onUpload(file)
                    }
                  }),
                  h(
                    FieldDescription,
                    null,
                    '上传前在浏览器内计算 SHA-256；文件以原始字节流作为请求体发送，不做 Base64 或 JSON 包装。'
                  )
                ),
                m.upload
                  ? h(
                      'p',
                      { className: 'kb-muted-text', 'aria-live': 'polite' },
                      `${m.upload.name}（${formatBytes(m.upload.size)}）· ${
                        m.upload.phase === 'hashing'
                          ? '正在计算校验和…'
                          : m.upload.phase === 'uploading'
                            ? '正在上传…'
                            : m.upload.phase === 'done'
                              ? '上传完成，等待服务端校验'
                              : m.upload.phase
                      }`
                    )
                  : null
              )
        )
      ),
      installFeedback(install),
      m.pipeline && m.pipeline.message !== ''
        ? h('p', { className: 'kb-muted-text', role: 'status' }, m.pipeline.message)
        : null,
      m.installed
        ? h(
            Alert,
            { className: 'kb-alert-muted', 'aria-live': 'polite' },
            h(UiIcon, { name: 'check' }),
            h(AlertTitle, null, running ? '引擎已启动' : '安装完成'),
            h(
              AlertDescription,
              null,
              running
                ? '正在进入模型同步；可随时点「上一步」回看安装结果。'
                : '正在拉起并初始化引擎…'
            )
          )
        : null,
      m.error !== '' && install.error === '' ? errorAlert(m.error) : null,
      m.startError !== '' ? errorAlert(m.startError, '启动失败') : null,
      h(
        'div',
        { className: 'kb-card-footer-actions' },
        h(Button, { variant: 'outline', onClick: () => m.onStep(0) }, '上一步'),
        install.active
          ? h(Button, { disabled: m.busy === 'cancel', onClick: m.onCancel }, m.busy === 'cancel' ? '取消中…' : '取消安装')
          : install.error !== ''
            ? h(Button, { disabled: m.busy !== '', onClick: m.onRetry }, '重试')
            : null,
        !running && (install.error !== '' || m.startError !== '')
          ? h(Button, { disabled: m.busy !== '', onClick: m.onStart }, m.busy === 'start' ? '启动中…' : '重试启动')
          : null,
        running ? h(Button, { onClick: () => m.onStep(2) }, '下一步：同步模型') : null
      )
    )
  }

  if (step === 2) {
    const running = status.running === true || m.started === true
    return h(
      'div',
      { className: 'kb-card-stack kb-wizard-sync' },
      h('p', { className: 'kb-section-lead' }, '同步模型'),
      h(
        'p',
        { className: 'kb-muted-text' },
        '引擎已在运行，勾选 ChatLuna 已配置的对话 / 视觉 / Embedding / ReRank 模型一次性同步到知识库；默认不预选已同步项。'
      ),
      running
        ? h(ModelSyncPanel, {
            layout: 'wizard',
            autoLoad: true,
            autoRecommend: true,
            bindDefaultKb: true,
            onSkip: () => m.onStep(3),
            onDone: (summary, items) =>
              typeof m.onSyncDone === 'function' ? m.onSyncDone(summary, items) : undefined
          })
        : h(
            Alert,
            { className: 'kb-alert-muted' },
            h(UiIcon, { name: 'alert-circle' }),
            h(AlertTitle, null, '引擎尚未启动'),
            h(
              AlertDescription,
              null,
              '引擎运行后才能写入模型；可先重试启动，或稍后再同步。'
            )
          ),
      running
        ? h(
            Collapsible,
            {
              open: m.manualOpen,
              onOpenChange: (next) => {
                if (next !== m.manualOpen) m.onToggleManual()
              }
            },
            h(
              CollapsibleTrigger,
              {
                render: h(Button, { variant: 'ghost', size: 'sm' })
              },
              h(UiIcon, { name: m.manualOpen ? 'chevron-down' : 'chevron-right' }),
              '手动配置自定义 Embedding（可选）'
            ),
            h(
              CollapsibleContent,
              null,
              h(
                'div',
                { className: 'kb-card-stack' },
                embedding.baseUrl !== ''
                  ? h(
                      'p',
                      { className: 'kb-muted-text' },
                      `当前默认复用：${embedding.baseUrl}${embedding.model !== '' ? ` · ${embedding.model}` : ''}`
                    )
                  : h('p', { className: 'kb-muted-text' }, '尚未检测到 Embedding 配置；可手动填写。'),
                h(TextField, {
                  id: 'kb-embedding-base',
                  label: 'baseUrl',
                  value: m.form.baseUrl,
                  onChange: (value) => m.onForm('baseUrl', value),
                  placeholder: 'https://api.openai.com/v1'
                }),
                h(TextField, {
                  id: 'kb-embedding-model',
                  label: '模型',
                  value: m.form.model,
                  onChange: (value) => m.onForm('model', value),
                  placeholder: 'text-embedding-3-small'
                }),
                h(TextField, {
                  id: 'kb-embedding-key',
                  label: 'API Key',
                  value: m.form.apiKey,
                  onChange: (value) => m.onForm('apiKey', value),
                  type: 'password',
                  autoComplete: 'new-password',
                  placeholder: '仅提交给本机服务，不回显'
                }),
                h(TextField, {
                  id: 'kb-embedding-dimension',
                  label: '维度（可选）',
                  value: m.form.dimension,
                  onChange: (value) => m.onForm('dimension', value),
                  placeholder: '1536'
                }),
                h(
                  'div',
                  { className: 'kb-form-actions' },
                  h(
                    Button,
                    { variant: 'outline', disabled: m.test.state === 'running', onClick: m.onTest },
                    m.test.state === 'running' ? '测试中…' : '测试连通性'
                  ),
                  isOkay(m.test)
                    ? h(
                        'span',
                        { className: 'kb-muted-text' },
                        `连接正常 · 维度 ${m.test.dimension ?? '—'}`
                      )
                    : null,
                  h(
                    Button,
                    { disabled: m.busy !== '', onClick: m.onSave },
                    m.busy === 'save' ? '保存中…' : '保存配置'
                  )
                ),
                m.test.state === 'error' && m.test.error ? errorAlert(m.test.error, '连通性测试失败') : null,
                m.saved !== '' ? h('p', { className: 'kb-muted-text', role: 'status' }, m.saved) : null,
                m.formError !== '' ? errorAlert(m.formError, '保存失败') : null
              )
            )
          )
        : null,
      h(
        'div',
        { className: 'kb-card-footer-actions' },
        h(Button, { variant: 'outline', onClick: () => m.onStep(1) }, '上一步：安装与启动'),
        !running
          ? h(
              Button,
              { disabled: m.busy !== '', onClick: m.onStart },
              m.busy === 'start' ? '启动中…' : '重试启动'
            )
          : null
      )
    )
  }

  const running = status.running || m.started
  const installed = install.installed || status.installed === true
  const ocr = ocrSummary(status)
  const summary = m.syncSummary !== null && typeof m.syncSummary === 'object' ? m.syncSummary : null
  const results = Array.isArray(summary?.results) ? summary.results : []
  const syncedByModel = new Map()
  for (const entry of results) {
    if (['failed', 'error'].includes(textOf(entry.status).toLowerCase())) continue
    const name = textOf(entry.name) || textOf(entry.modelId) || '—'
    const key = `${textOf(entry.providerId)}|${textOf(entry.modelId)}|${name}`
    const row = syncedByModel.get(key) ?? { key, name, roles: [] }
    const role = textOf(entry.role)
    if (role !== '' && !row.roles.includes(role)) row.roles.push(role)
    syncedByModel.set(key, row)
  }
  const syncedRows = [...syncedByModel.values()]
  const syncedCount = syncedRows.length
  const ocrLabel =
    ocr.ready === true
      ? `OCR 已就绪${ocr.sourceLabel !== '' ? ` · 来源：${ocr.sourceLabel}` : ''}${
          ocr.version !== '' ? ` · v${ocr.version}` : ''
        }`
      : ocr.state === 'disabled'
        ? 'OCR 已在配置中禁用；文本 / Office 解析不受影响'
        : '文本 / Office 解析已就绪；扫描件 OCR 为可选能力'
  const canInstallOcr = installed && ocrPackInstallable(status, ocr)
  return h(
    'div',
    { className: 'kb-card-stack' },
    h('p', { className: 'kb-section-lead' }, '准备就绪，开始使用'),
    h(
      'div',
      { className: 'kb-done-overview' },
      h(
        'div',
        { className: 'kb-done-row' },
        h(StatusDot, { tone: running ? 'success' : 'offline' }),
        h(
          'span',
          { className: 'kb-done-text' },
          h('strong', null, running ? '引擎运行中' : installed ? '引擎已安装，尚未启动' : '引擎尚未安装'),
          h(
            'span',
            { className: 'kb-muted-text' },
            installed
              ? `模式：${modeLabel(status.mode)}${status.port !== undefined ? ` · 端口 ${status.port}` : ''}`
              : '请返回上一步完成引擎安装。'
          )
        )
      ),
      h(
        'div',
        { className: 'kb-done-row' },
        h(StatusDot, { tone: ocr.ready === true ? 'success' : 'warning' }),
        h(
          'span',
          { className: 'kb-done-text' },
          h('strong', null, ocr.ready === true ? '文档与 OCR 解析' : '文档解析'),
          h('span', { className: 'kb-muted-text' }, ocrLabel),
          canInstallOcr
            ? h(
                'span',
                { className: 'kb-ocr-action-row' },
                h(
                  Button,
                  {
                    size: 'sm',
                    variant: 'outline',
                    disabled: m.ocrBusy !== '',
                    onClick: m.onOcrInstall
                  },
                  h(UiIcon, { name: 'download' }),
                  m.ocrBusy === 'install' ? '安装中…' : '下载 OCR 组件'
                ),
                m.ocrMessage !== ''
                  ? h('span', { className: 'kb-muted-text', role: 'status' }, m.ocrMessage)
                  : null
              )
            : null
        )
      ),
      h(
        'div',
        { className: 'kb-done-row' },
        h(StatusDot, { tone: syncedCount > 0 ? 'success' : 'muted' }),
        h(
          'span',
          { className: 'kb-done-text' },
          h(
            'strong',
            null,
            syncedCount > 0 ? `已同步 ${syncedCount} 个模型` : '尚未同步模型'
          ),
          syncedRows.length > 0
            ? h(
                'span',
                { className: 'kb-done-models' },
                syncedRows.map((row) =>
                  h(
                    'span',
                    { key: row.key, className: 'kb-done-model' },
                    h('span', { className: 'kb-model-model-id' }, row.name),
                    h(
                      'span',
                      { className: 'kb-done-model-role' },
                      `· ${row.roles.map(modelRoleLabel).join(' + ')}`
                    )
                  )
                )
              )
            : h('span', { className: 'kb-muted-text' }, '可返回同步更多模型，或稍后在引擎状态中同步。'),
          summary?.boundEmbeddingModelId
            ? h(
                'span',
                { className: 'kb-muted-text' },
                `已自动绑定默认 Embedding：${summary.boundEmbeddingModelName || summary.boundEmbeddingModelId} ✓`
              )
            : null,
          summary?.boundSummaryModelId
            ? h(
                'span',
                { className: 'kb-muted-text' },
                `已自动绑定默认对话模型：${summary.boundSummaryModelName || summary.boundSummaryModelId} ✓`
              )
            : null,
          summary?.boundVlmModelId
            ? h(
                'span',
                { className: 'kb-muted-text' },
                `已自动绑定默认视觉模型：${summary.boundVlmModelName || summary.boundVlmModelId} ✓`
              )
            : null
        )
      )
    ),
    m.startError !== '' ? errorAlert(m.startError, '启动失败') : null,
    h(
      'div',
      { className: 'kb-card-footer-actions' },
      h(Button, { variant: 'outline', onClick: () => m.onStep(2) }, '返回同步更多模型'),
      running
        ? h(Button, { onClick: m.onEnter }, '进入知识库')
        : installed
          ? h(
              Button,
              { disabled: m.busy !== '', onClick: m.onStart },
              m.busy === 'start' ? '启动中…' : '重试启动'
            )
          : h(Button, { onClick: () => m.onStep(1) }, '去安装')
    )
  )
}

/** 纯渲染层：model 由 InstallWizard 组装；测试可绕开 hooks 直接渲染任一步。 */
export function WizardPanel({ model }) {
  const m = model
  return h(
    'div',
    { className: 'kb-wizard' },
    h(
      'div',
      { className: 'kb-wizard-scroll' },
      h(
        'div',
        { className: 'kb-wizard-inner' },
        h(
          'div',
          { className: 'kb-wizard-header' },
          h(
            'div',
            { className: 'kb-wizard-heading' },
            h('h2', { className: 'kb-wizard-title' }, '知识库配置向导'),
            h(
              'p',
              { className: 'kb-wizard-desc' },
              '安装并启动本地知识库引擎，直接完成模型同步后即可使用。'
            )
          ),
          m.onDismiss
            ? h(Button, { variant: 'outline', size: 'sm', onClick: m.onDismiss }, '稍后设置')
            : null
        ),
        h('div', { className: 'kb-wizard-body' }, h(WizardSteps, { step: m.step }), wizardBody(m))
      )
    )
  )
}

const INSTALL_AUTO_ADVANCE_MS = 600

function InstallWizard({ status, install, onEnter, onDismiss }) {
  const [step, setStep] = useState(() => initialWizardStep(status, install))
  const [mode, setMode] = useState(status.mode === 'external' ? 'external' : 'lite')
  const [detect, setDetect] = useState({ state: 'idle' })
  const [source, setSource] = useState('release')
  const [url, setUrl] = useState('')
  const [sha, setSha] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [upload, setUpload] = useState(null)
  const [manualOpen, setManualOpen] = useState(false)
  const [form, setForm] = useState({ baseUrl: '', model: '', apiKey: '', dimension: '' })
  const [test, setTest] = useState({ state: 'idle' })
  const [saved, setSaved] = useState('')
  const [formError, setFormError] = useState('')
  const [started, setStarted] = useState(false)
  const [startFallback, setStartFallback] = useState(false)
  const [startError, setStartError] = useState('')
  const [ocrBusy, setOcrBusy] = useState('')
  const [ocrMessage, setOcrMessage] = useState('')
  const [pipeline, setPipeline] = useState({ phase: '', message: '' })
  const [syncSummary, setSyncSummary] = useState(null)
  const lastRequest = useRef(null)
  const lastFile = useRef(null)
  const autoFlow = useRef(false)
  const advanceOnce = useRef(false)

  // 进入选择模式/安装步都探测平台，Step 0 的环境预览才有数据；失败可重进重试。
  useEffect(() => {
    if (step !== 0 && step !== 1) return
    let live = true
    setDetect({ state: 'loading' })
    callAction('kb.detect', {})
      .then((data) => {
        if (live) setDetect({ state: 'ok', data })
      })
      .catch((err) => {
        if (live) setDetect({ state: 'error', error: apiErrorMessage(err) })
      })
    return () => {
      live = false
    }
  }, [step])

  const installed = install.installed || status.installed === true

  const startEngine = useCallback(async () => {
    setBusy('start')
    setStartError('')
    try {
      await callAction('kb.start', {})
      setStarted(true)
    } catch (err) {
      setStartError(apiErrorMessage(err))
    } finally {
      setBusy('')
    }
  }, [])

  // 可选 OCR 组件只在用户点击时安装；安装器绝不再自动下载组件包。
  const installOcr = useCallback(async () => {
    setOcrBusy('install')
    setOcrMessage('')
    try {
      const response = await callAction('kb.install.deps', {})
      if (response !== null && typeof response === 'object' && response.ok === false) {
        throw new Error(textOf(response.message) || textOf(response.code) || 'OCR 组件安装失败')
      }
      setOcrMessage('OCR 组件已安装 ✓')
      try {
        const data = await callAction('kb.detect', {})
        setDetect({ state: 'ok', data })
      } catch {
        // 检测失败不影响安装结果，等 live 状态刷新即可。
      }
    } catch (err) {
      setOcrMessage(apiErrorMessage(err))
    } finally {
      setOcrBusy('')
    }
  }, [])

  // 安装完成后自动串联：拉起并初始化。OCR 组件不再自动安装，绝不阻塞主流程。
  useEffect(() => {
    if (step !== 1 || !installed || autoFlow.current || mode === 'external') return undefined
    autoFlow.current = true
    let live = true
    const run = async () => {
      setPipeline({ phase: 'starting', message: '正在拉起并初始化知识库引擎…' })
      try {
        await callAction('kb.start', {})
        if (live) setStarted(true)
      } catch (err) {
        if (live) setStartError(apiErrorMessage(err))
        if (live) setPipeline({ phase: 'error', message: '' })
        return
      }
      if (live) setPipeline({ phase: 'done', message: '' })
    }
    run()
    return () => {
      live = false
    }
  }, [step, installed, mode])

  // 等待 live 状态翻到 running；状态通道异常时 5 秒后按启动返回值兜底推进。
  useEffect(() => {
    if (started !== true) return undefined
    const timer = setTimeout(() => setStartFallback(true), 5000)
    return () => clearTimeout(timer)
  }, [started])

  // 启动成功后平滑推进到同步步；只推进一次，避免用户回看安装步时被再次弹走。
  useEffect(() => {
    if (advanceOnce.current) return undefined
    const target = wizardAdvanceAfterStart({
      step,
      started: startFallback === true,
      running: status.running === true && started === true
    })
    if (target === null) return undefined
    advanceOnce.current = true
    const timer = setTimeout(() => setStep(target), INSTALL_AUTO_ADVANCE_MS)
    return () => clearTimeout(timer)
  }, [step, started, startFallback, status.running])

  const submitUrl = useCallback(async (payload) => {
    setBusy('install')
    setError('')
    lastRequest.current = () => submitUrl(payload)
    lastFile.current = null
    try {
      await callAction('kb.install.url', payload)
    } catch (err) {
      setError(apiErrorMessage(err))
    } finally {
      setBusy('')
    }
  }, [])

  const onInstallUrl = useCallback(() => {
    const value = url.trim()
    if (value === '') {
      setError('请填写安装包 URL')
      return
    }
    const digest = sha.trim()
    if (digest !== '' && !/^[0-9a-f]{64}$/i.test(digest)) {
      setError('SHA-256 需为 64 位十六进制')
      return
    }
    if (install.active) return
    submitUrl(digest === '' ? { url: value } : { url: value, sha256: digest.toLowerCase() })
  }, [url, sha, install.active, submitUrl])

  const onInstallRelease = useCallback(async () => {
    if (install.active) return
    if (installed) {
      await startEngine()
      return
    }
    const release = detect.data && typeof detect.data === 'object' ? detect.data.release : null
    if (!release || release.available !== true) {
      setError(release?.error || '当前没有可用的发布清单')
      return
    }
    setBusy('install')
    setError('')
    lastRequest.current = onInstallRelease
    lastFile.current = null
    try {
      await callAction('kb.install.release', {})
    } catch (err) {
      setError(apiErrorMessage(err))
    } finally {
      setBusy('')
    }
  }, [detect.data, install.active, installed, startEngine])

  const onUpload = useCallback(
    async (file) => {
      setBusy('upload')
      setError('')
      setUpload({ phase: 'hashing', name: file.name, size: file.size })
      lastFile.current = file
      lastRequest.current = null
      try {
        const provided = sha.trim()
        if (provided !== '' && !/^[0-9a-f]{64}$/i.test(provided)) throw new Error('SHA-256 需为 64 位十六进制')
        const digest = provided !== '' ? provided.toLowerCase() : await sha256Hex(file)
        setUpload({ phase: 'uploading', name: file.name, size: file.size })
        const response = await fetch(INSTALL_UPLOAD_URL, {
          method: 'POST',
          credentials: 'include',
          headers: { 'x-sha256': digest, 'x-filename': headerFileName(file.name) },
          body: file
        })
        if (!response.ok) {
          let message = `上传失败（HTTP ${response.status}）`
          try {
            const body = await response.json()
            message = body?.error?.message || body?.message || message
          } catch {
            // 非 JSON 响应保留状态码信息
          }
          throw new Error(message)
        }
        setUpload({ phase: 'done', name: file.name, size: file.size })
      } catch (err) {
        setUpload(null)
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setBusy('')
      }
    },
    [sha]
  )

  const onCancel = useCallback(async () => {
    setBusy('cancel')
    setError('')
    try {
      await callAction('kb.install.cancel', {})
    } catch (err) {
      setError(apiErrorMessage(err))
    } finally {
      setBusy('')
    }
  }, [])

  const onRetry = useCallback(() => {
    if (typeof lastRequest.current === 'function') lastRequest.current()
    else if (lastFile.current !== null) onUpload(lastFile.current)
  }, [onUpload])

  const onTest = useCallback(async () => {
    const baseUrl = manualOpen && form.baseUrl.trim() !== '' ? form.baseUrl.trim() : install.embedding.baseUrl
    if (baseUrl === '') {
      setTest({ state: 'error', error: '请先填写 baseUrl' })
      return
    }
    const payload = { baseUrl }
    const model = manualOpen && form.model.trim() !== '' ? form.model.trim() : install.embedding.model
    if (model !== '') payload.model = model
    if (manualOpen && form.apiKey.trim() !== '') payload.apiKey = form.apiKey.trim()
    setTest({ state: 'running' })
    try {
      const result = await callAction('kb.testEmbedding', payload)
      if (result && result.ok === false) {
        setTest({ state: 'error', error: result.error || result.message || '测试失败' })
      } else {
        setTest({
          state: 'ok',
          dimension: finite(result?.dimension) ?? finite(result?.embeddingDimension),
          latencyMs: finite(result?.ms) ?? finite(result?.latencyMs) ?? finite(result?.latency)
        })
      }
    } catch (err) {
      setTest({ state: 'error', error: apiErrorMessage(err) })
    }
  }, [manualOpen, form, install.embedding])

  const onSave = useCallback(async () => {
    setFormError('')
    setSaved('')
    const baseUrl = form.baseUrl.trim() !== '' ? form.baseUrl.trim() : install.embedding.baseUrl
    if (baseUrl === '') {
      setFormError('请先填写 baseUrl')
      return
    }
    const payload = { baseUrl }
    if (form.model.trim() !== '') payload.model = form.model.trim()
    if (form.apiKey.trim() !== '') payload.apiKey = form.apiKey.trim()
    if (install.embedding.apiKeyFile !== '') payload.apiKeyFile = install.embedding.apiKeyFile
    if (form.dimension.trim() !== '') {
      const dimension = Number(form.dimension.trim())
      if (!Number.isInteger(dimension) || dimension < 1) {
        setFormError('维度需为正整数')
        return
      }
      payload.dimension = dimension
    }
    setBusy('save')
    try {
      await callAction('kb.saveEmbedding', payload)
      setSaved('已保存；重启 ChatLuna 插件后生效。')
      setTest({ state: 'idle' })
    } catch (err) {
      setFormError(apiErrorMessage(err))
    } finally {
      setBusy('')
    }
  }, [form, install.embedding])

  const onSyncDone = useCallback((summary) => {
    setSyncSummary(summary)
    setStep(3)
  }, [])

  const model = {
    step,
    status,
    install,
    embedding: install.embedding,
    installed,
    mode,
    detect,
    source,
    url,
    sha,
    busy,
    error,
    upload,
    test,
    manualOpen,
    form,
    saved,
    formError,
    started,
    startError,
    ocrBusy,
    ocrMessage,
    pipeline,
    syncSummary,
    onStep: setStep,
    onMode: setMode,
    onSource: setSource,
    onUrl: setUrl,
    onSha: setSha,
    onInstallUrl,
    onInstallRelease,
    onUpload,
    onCancel,
    onRetry,
    onToggleManual: () => setManualOpen((open) => !open),
    onForm: (key, value) => setForm((current) => ({ ...current, [key]: value })),
    onTest,
    onSave,
    onStart: startEngine,
    onOcrInstall: installOcr,
    onSyncDone,
    onEnter,
    onDismiss
  }
  return h(WizardPanel, { model })
}

export function knowledgeTab(status, actions, install, wizard) {
  if (wizard.visible) {
    return h(InstallWizard, {
      status,
      install,
      onEnter: wizard.onEnter,
      onDismiss: wizard.onDismiss
    })
  }
  // 暂缓引导但引擎都还没装：给专属空态，绝不能落「重启引擎」离线卡。
  if (status.managed === true && status.installed === false) {
    return h(
      Centered,
      null,
      h('p', { className: 'kb-section-lead' }, '知识库尚未初始化'),
      h('p', { className: 'kb-muted-text' }, '当前尚未安装本地知识库引擎，完成简短引导后即可使用。'),
      h(
        'div',
        { className: 'kb-form-actions' },
        h(
          Button,
          {
            onClick: typeof wizard.onReopen === 'function' ? wizard.onReopen : undefined
          },
          h(UiIcon, { name: 'download' }),
          '继续安装引导'
        ),
        h(
          Button,
          {
            variant: 'outline',
            onClick: typeof wizard.onOpenEngine === 'function' ? wizard.onOpenEngine : undefined
          },
          '查看引擎状态'
        )
      )
    )
  }
  if (status.live === 'loading') {
    return h(Centered, null, h('p', { className: 'kb-muted-text' }, '正在读取引擎状态…'))
  }
  if (status.live === 'offline') {
    return h(
      Centered,
      null,
      h('p', { className: 'kb-section-lead' }, 'WebUI 实时连接已断开'),
      h('p', { className: 'kb-muted-text' }, '页面会自动重连；恢复前无法托管知识库界面。')
    )
  }
  if (status.live === 'missing' || status.live === 'error') {
    const engineOfflineLive =
      status.engineOffline === true || /KB_ENGINE_UNAVAILABLE|知识库引擎离线/.test(status.liveError)
    if (status.live === 'error' && engineOfflineLive) {
      return engineOfflineCard(status, actions, {
        message: status.liveError || '',
        retrying: wizard.retrying,
        onRetry: wizard.onRetry
      })
    }
    return h(
      Centered,
      null,
      h('p', { className: 'kb-section-lead' }, '引擎状态不可用'),
      h(
        'p',
        { className: 'kb-muted-text' },
        status.liveError || 'live 通道未提供 kb.status，请确认插件已启用 WebUI 扩展。'
      )
    )
  }
  // 运行中但动作层已报引擎不可达（或状态本身标记离线）时，也要切到离线卡片。
  const offline = status.running !== true || status.engineOffline === true || wizard.engineOffline === true
  if (offline) {
    return engineOfflineCard(status, actions, {
      message: wizard.engineOfflineMessage || (status.engineOffline ? status.lastError : '') || '',
      retrying: wizard.retrying,
      onRetry: wizard.onRetry
    })
  }
  // iframe 的 src 是固定路径；引擎恢复后必须换 key 重新挂载，否则会一直显示之前的
  // 503 JSON 响应体。frameKey 由「未运行→运行」状态跃迁、启动/重启成功、重试 200 递增。
  return h('div', { className: 'kb-frame-fill' }, h(KbFrame, { key: `kb-frame-${wizard.frameKey ?? 0}` }))
}

// ---- 子页面 2：权限与路由 --------------------------------------------------

function policyCard({ onCreate, canEdit }) {
  return h(
    Card,
    { size: 'sm' },
    h(
      CardHeader,
      null,
      h(CardTitle, null, '访问与路由策略'),
      h(
        CardDescription,
        null,
        '规则按匹配精度择优生效（同分取靠后一条）；未命中任何规则时执行下方默认策略。'
      ),
      h(
        CardAction,
        null,
        h(
          'div',
          { className: 'kb-card-actions' },
          h(Badge, { variant: 'outline' }, '可编辑 · 保存到 rules.json'),
          h(
            Button,
            { size: 'sm', onClick: onCreate, disabled: canEdit !== true },
            h(UiIcon, { name: 'plus' }),
            '新增规则'
          )
        )
      )
    ),
    h(
      CardContent,
      null,
      h(
        'div',
        { className: 'kb-policy-badges' },
        h(Badge, { variant: 'secondary' }, '主人私聊：全权（读 / 写 / 管理）'),
        h(Badge, { variant: 'outline' }, '其他会话：仅 publicKbs 只读'),
        h(Badge, { variant: 'destructive' }, '群聊默认：禁止删除操作')
      )
    )
  )
}

function RuleRow({
  view,
  total,
  busy,
  confirming,
  onEdit,
  onMoveUp,
  onMoveDown,
  onDeleteRequest,
  onDeleteConfirm,
  onDeleteCancel
}) {
  const [open, setOpen] = useState(false)
  const facts = [
    { label: '规则 ID', value: usableCode(view.id) ? h(CodeValue, { value: view.id }) : '—' },
    { label: '场景', value: view.sceneLabel },
    { label: '平台', value: view.platform ?? '不限' },
    view.guildId !== null && {
      label: '群 ID',
      value: h(CodeValue, { value: view.guildId, copy: '复制群 ID' })
    },
    view.userId !== null && {
      label: '用户 ID',
      value: h(CodeValue, { value: view.userId, copy: '复制用户 ID' })
    },
    { label: '最低权限等级', value: view.hasLevel ? `Lv ≥ ${view.minLevel}` : '不限' },
    {
      label: '默认知识库',
      value: view.defaultKb !== null ? h(CodeValue, { value: view.defaultKb, copy: '复制知识库' }) : '不指定默认库'
    },
    { label: '可读知识库', value: specBadges(view.readable) },
    { label: '可写知识库', value: specBadges(view.writable) },
    { label: '可管理知识库', value: specBadges(view.manageable) }
  ]
  const canUp = view.index > 0
  const canDown = view.index < total - 1
  return h(
    'div',
    { className: 'kb-rule-row' },
    h(
      'div',
      { className: 'kb-rule-bar' },
      h(
        'button',
        {
          type: 'button',
          className: 'kb-rule-head',
          'aria-expanded': open,
          onClick: () => setOpen((value) => !value)
        },
        h(
          'span',
          { className: 'kb-rule-chevron', 'data-open': open ? 'true' : 'false', 'aria-hidden': true },
          h(UiIcon, { name: 'chevron-right' })
        ),
        h('span', { className: 'kb-rule-index' }, view.ordinal),
        h(
          'span',
          { className: 'kb-rule-main' },
          h(
            'span',
            { className: 'kb-rule-line' },
            h(Badge, { variant: 'outline' }, view.sceneLabel),
            view.platform !== null ? h(Badge, { variant: 'secondary' }, view.platform) : null,
            view.guildId !== null
              ? h('span', { className: 'kb-id-text', title: view.guildId }, `群 ${view.guildId}`)
              : null,
            view.userId !== null
              ? h('span', { className: 'kb-id-text', title: view.userId }, `用户 ${view.userId}`)
              : null,
            view.hasLevel ? h(Badge, { variant: 'outline' }, `Lv ≥ ${view.minLevel}`) : null,
            view.isCatchAll ? h('span', { className: 'kb-rule-muted' }, '匹配所有会话（兜底规则）') : null
          ),
          h(
            'span',
            { className: 'kb-rule-kb' },
            h('span', { className: 'kb-rule-kb-label' }, '默认库：'),
            view.defaultKb !== null
              ? h(CodeValue, { value: view.defaultKb })
              : h('span', { className: 'kb-rule-muted' }, '不指定默认库')
          )
        ),
        h(
          'span',
          { className: 'kb-rule-perms' },
          h(Badge, { variant: 'secondary' }, `读：${view.readText}`),
          h(
            Badge,
            { variant: 'outline', className: view.writable.length > 0 ? 'kb-badge-write' : 'kb-badge-muted' },
            `写：${view.writeText}`
          ),
          h(Badge, { variant: 'default' }, `管：${view.manageText}`)
        )
      ),
      h(
        'div',
        { className: 'kb-rule-actions' },
        h(
          Button,
          {
            variant: 'ghost',
            size: 'icon-sm',
            title: '编辑规则',
            'aria-label': `编辑规则 ${view.ordinal}`,
            disabled: busy,
            onClick: () => onEdit(view)
          },
          h(UiIcon, { name: 'pencil' })
        ),
        h(
          Button,
          {
            variant: 'ghost',
            size: 'icon-sm',
            title: '上移（降低同分优先级）',
            'aria-label': `上移规则 ${view.ordinal}`,
            disabled: busy || !canUp,
            onClick: () => onMoveUp(view.index)
          },
          h(UiIcon, { name: 'arrow-up' })
        ),
        h(
          Button,
          {
            variant: 'ghost',
            size: 'icon-sm',
            title: '下移（提高同分优先级）',
            'aria-label': `下移规则 ${view.ordinal}`,
            disabled: busy || !canDown,
            onClick: () => onMoveDown(view.index)
          },
          h(UiIcon, { name: 'arrow-down' })
        ),
        h(
          Button,
          {
            variant: 'ghost',
            size: 'icon-sm',
            title: '删除规则',
            'aria-label': `删除规则 ${view.ordinal}`,
            disabled: busy,
            onClick: () => onDeleteRequest(view)
          },
          h(UiIcon, { name: 'trash' })
        )
      )
    ),
    open ? h('div', { className: 'kb-rule-detail' }, h(Facts, { rows: facts })) : null,
    confirming
      ? h(
          'div',
          { className: 'kb-rule-confirm', role: 'alert' },
          h('span', null, `确认删除规则 ${view.ordinal}？保存后会立即写入 rules.json。`),
          h(
            'div',
            { className: 'kb-form-actions' },
            h(Button, { variant: 'outline', size: 'sm', disabled: busy, onClick: onDeleteCancel }, '取消'),
            h(
              Button,
              { variant: 'destructive', size: 'sm', disabled: busy, onClick: onDeleteConfirm },
              '确认删除'
            )
          )
        )
      : null
  )
}

function RuleField({ id, label, error, hint, children }) {
  return h(
    Field,
    { 'data-invalid': error !== undefined && error !== '' ? 'true' : undefined },
    h(FieldLabel, { htmlFor: id }, label),
    children,
    hint ? h(FieldDescription, null, hint) : null,
    error ? h(FieldError, null, error) : null
  )
}

function RuleSceneToggle({ value, disabled, onChange }) {
  return h(
    ToggleGroup,
    {
      id: 'kb-rule-scene',
      value: [value],
      disabled,
      variant: 'outline',
      size: 'sm',
      spacing: 0,
      'aria-label': '场景',
      onValueChange: (next) => {
        const picked = RULE_SCENES.find((option) => next.includes(option.value) && option.value !== value)
        if (picked !== undefined) onChange(picked.value)
      }
    },
    RULE_SCENES.map((option) => h(ToggleGroupItem, { key: option.value, value: option.value }, option.label))
  )
}

function RuleLevelSelect({ value, options, disabled, onChange }) {
  const levels = Array.isArray(options?.levels) ? options.levels : EMPTY_RULE_OPTIONS.levels
  const selected = value === '' ? 'none' : value
  return h(
    Select,
    { value: selected, disabled, onValueChange: (next) => onChange(next === 'none' ? '' : String(next)) },
    h(
      SelectTrigger,
      { id: 'kb-rule-minLevel', className: 'kb-rule-select', 'aria-label': '最低权限等级' },
      h(
        SelectValue,
        null,
        value === ''
          ? '不限'
          : levels.find((level) => String(level.value) === String(value))?.label ?? `${value} 级`
      )
    ),
    h(
      SelectContent,
      null,
      h(SelectItem, { value: 'none' }, '不限'),
      levels.map((level) =>
        h(SelectItem, { key: String(level.value), value: String(level.value) }, level.label)
      )
    )
  )
}

/** 候选匹配只看「名称 · ID」文本，大小写无关；空查询不过滤。 */
export function pickerMatches(label, query) {
  const needle = String(query ?? '').trim().toLowerCase()
  if (needle === '') return true
  return String(label ?? '').toLowerCase().includes(needle)
}

/**
 * 可搜索 + 可手输的候选选择器：Combobox 提供真实下拉列表，输入框本身负责手输兜底。
 * 目录为空时仍可输入任意 ID，留空表示不限；已选旧值不在目录中时照常回显。
 */
function RulePicker({ id, value, options, placeholder, emptyLabel, disabled, onChange }) {
  const items = []
  const labels = new Map()
  for (const item of Array.isArray(options) ? options : []) {
    const raw = String(item.id)
    if (labels.has(raw)) continue
    items.push(raw)
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    labels.set(raw, name === '' ? raw : `${name} · ${raw}`)
  }
  return h(
    Combobox,
    {
      items,
      // 只有命中目录的值才算选中；手输的任意 ID 依靠 inputValue 回显。
      value: items.includes(value) ? value : null,
      inputValue: value ?? '',
      disabled,
      filter: (item, query) => pickerMatches(labels.get(String(item)) ?? String(item), query),
      onInputValueChange: (next) => onChange(typeof next === 'string' ? next : ''),
      onValueChange: (next) => onChange(next === null || next === undefined ? '' : String(next))
    },
    h(ComboboxInput, {
      id,
      className: 'kb-rule-picker-input',
      placeholder,
      disabled,
      autoComplete: 'off',
      'aria-label': placeholder
    }),
    h(
      ComboboxContent,
      null,
      h(ComboboxEmpty, null, emptyLabel ?? '无匹配，可直接输入 ID'),
      h(ComboboxList, null, (raw) =>
        h(
          ComboboxItem,
          { key: raw, value: raw },
          h('span', { className: 'kb-rule-picker-name' }, labels.get(String(raw)) ?? String(raw))
        )
      )
    )
  )
}

const RULE_PLATFORM_NONE = '__platform_none__'
const RULE_PLATFORM_MANUAL = '__platform_manual__'

/** 平台优先从已知目录里选；选「其他平台」后回到 Input 手输，自定义值也保持可编辑。 */
function RulePlatformSelect({ value, options, disabled, onChange }) {
  const platforms = (Array.isArray(options) ? options : []).map((item) => String(item.id))
  const known = value !== '' && platforms.includes(value)
  const custom = value !== '' && !known
  const [manual, setManual] = useState(custom)
  // 自定义值始终可编辑；已进入已知目录的值优先回到下拉项。
  const showManual = !known && (manual || custom)
  const selected = showManual ? RULE_PLATFORM_MANUAL : value === '' ? RULE_PLATFORM_NONE : value
  return h(
    'div',
    { className: 'kb-rule-picker' },
    h(
      Select,
      {
        value: selected,
        disabled,
        onValueChange: (next) => {
          const picked = String(next)
          if (picked === RULE_PLATFORM_MANUAL) {
            setManual(true)
            if (!custom) onChange('')
            return
          }
          setManual(false)
          onChange(picked === RULE_PLATFORM_NONE ? '' : picked)
        }
      },
      h(
        SelectTrigger,
        { id: 'kb-rule-platform', className: 'kb-rule-select', 'aria-label': '平台' },
        h(SelectValue, null, showManual ? '其他平台（手动输入）' : value === '' ? '不限' : value)
      ),
      h(
        SelectContent,
        null,
        h(SelectItem, { value: RULE_PLATFORM_NONE }, '不限'),
        platforms.map((platform) => h(SelectItem, { key: platform, value: platform }, platform)),
        h(SelectItem, { value: RULE_PLATFORM_MANUAL }, '其他平台（手动输入）')
      )
    ),
    showManual
      ? h(Input, {
          id: 'kb-rule-platform-manual',
          type: 'text',
          value: value ?? '',
          placeholder: '输入平台名，例如 onebot',
          disabled,
          autoComplete: 'off',
          'aria-label': '自定义平台',
          onChange: (event) => onChange(event.target.value)
        })
      : null
  )
}

const RULE_DEFAULT_GLOBAL = '__default_global__'

function RulePermissionMatrix({ draft, options, disabled, onChange }) {
  // 目录中的库 + 草稿已引用但目录缺失的 ID，保证旧规则里的库仍可逐项调整。
  const rows = ruleKbMatrixRows(options?.kbs, draft)
  const columns = [
    { key: 'readableKbs', label: '可读' },
    { key: 'writableKbs', label: '可写' },
    { key: 'manageableKbs', label: '可管理' }
  ]
  const wildcardOf = (key) => parseSpecText(draft[key]).includes(WILDCARD)
  const currentDefault = draft.defaultKb ?? ''
  return h(
    'div',
    { className: 'kb-rule-matrix' + (disabled ? ' kb-rule-matrix-disabled' : '') },
    h(
      'div',
      { className: 'kb-rule-matrix-global' },
      h('span', { className: 'kb-rule-matrix-title' }, '全部知识库 (*)'),
      columns.map((column) =>
        h(
          'label',
          { key: column.key, className: 'kb-rule-check' },
          h(Checkbox, {
            checked: wildcardOf(column.key),
            disabled,
            'aria-label': `${column.label}全部`,
            onCheckedChange: (next) => onChange(column.key, setSpecWildcard(draft[column.key], next === true))
          }),
          h('span', null, column.label)
        )
      )
    ),
    rows.length === 0
      ? h('p', { className: 'kb-muted-text' }, '引擎离线或暂无知识库；可在下方手动填写 ID。')
      : null,
    h(
      RadioGroup,
      {
        className: 'kb-rule-matrix-body',
        value: currentDefault === '' ? RULE_DEFAULT_GLOBAL : currentDefault,
        disabled,
        onValueChange: (next) => onChange('defaultKb', next === RULE_DEFAULT_GLOBAL ? '' : String(next))
      },
      rows.length === 0
        ? null
        : h(
            'div',
            { className: 'kb-rule-matrix-row kb-rule-matrix-head' },
            h('span', null, '知识库'),
            columns.map((column) => h('span', { key: column.key }, column.label)),
            h('span', null, '默认')
          ),
      rows.map((kb) =>
        h(
          'div',
          { key: kb.id, className: 'kb-rule-matrix-row' },
          h(
            'span',
            { className: 'kb-rule-matrix-kb', title: kb.id },
            h('span', { className: 'kb-rule-matrix-name' }, kb.known ? kb.name || kb.id : '（目录外知识库）'),
            h('code', { className: 'kb-rule-matrix-id' }, kb.id)
          ),
          columns.map((column) => {
            const wildcard = wildcardOf(column.key)
            return h(
              'label',
              { key: column.key, className: 'kb-rule-check' },
              h(Checkbox, {
                checked: wildcard || specHasValue(draft[column.key], kb.id),
                disabled: disabled || wildcard,
                'aria-label': `${column.label} ${kb.id}`,
                onCheckedChange: (next) =>
                  onChange(column.key, toggleSpecValue(draft[column.key], kb.id, next === true))
              })
            )
          }),
          h(
            'span',
            { className: 'kb-rule-matrix-cell' },
            h(RadioGroupItem, { value: kb.id, 'aria-label': `默认知识库 ${kb.name || kb.id}` })
          )
        )
      ),
      h(
        'div',
        { className: 'kb-rule-matrix-row kb-rule-matrix-default-row' },
        h('span', { className: 'kb-rule-matrix-default-label' }, '默认知识库沿用全局默认'),
        h(
          'span',
          { className: 'kb-rule-matrix-cell' },
          h(RadioGroupItem, { value: RULE_DEFAULT_GLOBAL, 'aria-label': '默认知识库沿用全局默认' })
        )
      )
    ),
    h(
      'details',
      { className: 'kb-rule-advanced' },
      h('summary', null, '自定义知识库 ID（兜底）'),
      columns.map((column) =>
        h(
          RuleField,
          { key: column.key, id: `kb-rule-${column.key}`, label: column.label },
          h(RuleInput, {
            id: `kb-rule-${column.key}`,
            value: draft[column.key] ?? '',
            placeholder: '逗号分隔；* 表示全部',
            disabled,
            onChange: (next) => onChange(column.key, next)
          })
        )
      ),
      h(
        RuleField,
        { id: 'kb-rule-defaultKb', label: '默认知识库 ID / 名称' },
        h(RuleInput, {
          id: 'kb-rule-defaultKb',
          value: draft.defaultKb ?? '',
          placeholder: '留空使用全局默认',
          disabled,
          onChange: (next) => onChange('defaultKb', next)
        })
      )
    )
  )
}

function RuleInput({ id, value, onChange, placeholder, type, disabled }) {
  return h(Input, {
    id,
    type: type ?? 'text',
    value,
    placeholder,
    disabled,
    autoComplete: 'off',
    onChange: (event) => onChange(event.target.value)
  })
}

/**
 * 规则编辑对话框：纯渲染，草稿/错误/保存状态全部由 RulesTab 持有。
 * 私聊场景在提交时由 serializeRuleDraft 写成 direct。
 */
export function RuleEditor({
  open,
  mode = 'create',
  draft = emptyRuleDraft(),
  errors = {},
  formError = '',
  saving = false,
  options = EMPTY_RULE_OPTIONS,
  onChange,
  onClose,
  onSubmit
}) {
  const change = (key) => (value) => {
    if (typeof onChange === 'function') onChange(key, value)
  }
  const scene = draft.scene ?? 'all'
  const platforms = (Array.isArray(options?.platforms) ? options.platforms : []).map((platform) => ({
    id: String(platform),
    name: String(platform)
  }))
  // 未选平台时展示全部候选；选了平台才按平台收窄。
  const byPlatform = (items) =>
    draft.platform === ''
      ? items
      : items.filter(
          (item) => item?.platform === undefined || item.platform === '' || item.platform === draft.platform
        )
  const guilds = byPlatform(Array.isArray(options?.guilds) ? options.guilds : [])
  const users = byPlatform(Array.isArray(options?.users) ? options.users : [])
  return h(
    Dialog,
    {
      open: open === true,
      onOpenChange: (next) => {
        if (next !== true && typeof onClose === 'function') onClose()
      }
    },
    h(
      DialogContent,
      { className: 'kb-rule-dialog kb-rule-dialog-wide' },
      h(
        DialogHeader,
        null,
        h(DialogTitle, null, mode === 'edit' ? '编辑分流规则' : '新增分流规则'),
        h(
          DialogDescription,
          null,
          '能选的都不用手填；需要离线对象时仍可直接输入 ID。私聊保存为后端 direct，保存后以实时规则为准。'
        )
      ),
      formError !== '' ? errorAlert(formError, '保存失败') : null,
      h(
        'div',
        { className: 'kb-rule-form' },
        h(
          'div',
          { className: 'kb-rule-form-grid' },
          h(
            RuleField,
            { id: 'kb-rule-scene', label: '场景' },
            h(RuleSceneToggle, {
              value: scene,
              disabled: saving,
              onChange: (next) => {
                change('scene')(next)
                if (next === 'private' && (draft.guildId ?? '') !== '') change('guildId')('')
              }
            })
          ),
          h(
            RuleField,
            { id: 'kb-rule-minLevel', label: '最低权限等级', error: errors.minLevel },
            h(RuleLevelSelect, {
              value: draft.minLevel ?? '',
              options,
              disabled: saving,
              onChange: change('minLevel')
            })
          ),
          h(
            RuleField,
            { id: 'kb-rule-platform', label: '平台', error: errors.platform },
            h(RulePlatformSelect, {
              value: draft.platform ?? '',
              options: platforms,
              disabled: saving,
              onChange: change('platform')
            })
          ),
          scene !== 'private'
            ? h(
                RuleField,
                { id: 'kb-rule-guildId', label: '群', error: errors.guildId },
                h(RulePicker, {
                  id: 'kb-rule-guildId',
                  value: draft.guildId ?? '',
                  options: guilds,
                  placeholder: '不限；搜索群名称或直接输入群 ID',
                  emptyLabel: '引擎离线或暂无群，可直接输入群 ID',
                  disabled: saving,
                  onChange: change('guildId')
                })
              )
            : null,
          h(
            RuleField,
            { id: 'kb-rule-userId', label: '用户', error: errors.userId },
            h(RulePicker, {
              id: 'kb-rule-userId',
              value: draft.userId ?? '',
              options: users,
              placeholder: '不限；搜索昵称或直接输入用户 ID',
              emptyLabel: '引擎离线或暂无用户，可直接输入用户 ID',
              disabled: saving,
              onChange: change('userId')
            })
          )
        ),
        h(
          RuleField,
          { id: 'kb-rule-permissions', label: '知识库权限', error: errors.readableKbs || errors.writableKbs || errors.manageableKbs },
          h(RulePermissionMatrix, {
            draft,
            options,
            disabled: saving,
            onChange: (key, value) => change(key)(value)
          })
        )
      ),
      h(
        DialogFooter,
        null,
        h(Button, { key: 'cancel', variant: 'outline', size: 'sm', disabled: saving, onClick: onClose }, '取消'),
        h(Button, { key: 'save', size: 'sm', disabled: saving, onClick: onSubmit }, saving ? '保存中…' : '保存规则')
      )
    )
  )
}

export function RulesTab({ snapshot }) {
  const [query, setQuery] = useState('')
  const [scene, setScene] = useState('all')
  const [editor, setEditor] = useState(null)
  const [errors, setErrors] = useState({})
  const [formError, setFormError] = useState('')
  const [saving, setSaving] = useState(false)
  const [confirmTarget, setConfirmTarget] = useState(null)
  const [ruleOptions, setRuleOptions] = useState(EMPTY_RULE_OPTIONS)
  // React 的 setState 不是同步生效的；用 ref 拦住同一帧内的重复提交。
  const savingRef = useRef(false)
  const optionsRequestedRef = useRef(false)
  const rules = rulesOf(snapshot)
  const live = snapshot?.status ?? 'loading'
  const report = rulesReport(rules, query, scene)
  const filters = [
    { value: 'all', label: '全部', count: report.counts.all },
    { value: 'private', label: '私聊', count: report.counts.private },
    { value: 'group', label: '群聊', count: report.counts.group },
    { value: 'any', label: '不限', count: report.counts.any }
  ]
  const broken = live === 'missing' || live === 'error' || live === 'offline'
  const ready = !broken && live !== 'loading'
  const busy = saving

  // 候选目录只用于选择题供数；ready 后只请求一次，失败保持空数组，手动输入始终可用。
  useEffect(() => {
    if (!ready || optionsRequestedRef.current) return undefined
    optionsRequestedRef.current = true
    let current = true
    callAction('kb.ruleOptions', {})
      .then((response) => {
        const options = response?.options ?? response
        if (current && options !== null && typeof options === 'object') {
          setRuleOptions({
            platforms: Array.isArray(options.platforms) ? options.platforms : [],
            guilds: Array.isArray(options.guilds) ? options.guilds : [],
            users: Array.isArray(options.users) ? options.users : [],
            kbs: Array.isArray(options.kbs) ? options.kbs : [],
            levels: Array.isArray(options.levels) && options.levels.length > 0 ? options.levels : EMPTY_RULE_OPTIONS.levels
          })
        }
      })
      .catch(() => {})
    return () => {
      current = false
    }
  }, [ready])

  // 写入只走 kb.saveRules；保存前重读实时规则，列表与顺序永远以 live 为准。
  const persist = async (nextRules, message) => {
    if (savingRef.current) return false
    savingRef.current = true
    setSaving(true)
    setFormError('')
    try {
      await callAction('kb.saveRules', { rules: nextRules })
      toast.success(message)
      return true
    } catch (error) {
      const text = apiErrorMessage(error)
      setFormError(text)
      toast.error(text)
      return false
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  const openCreate = () => {
    if (!ready || savingRef.current) return
    setErrors({})
    setFormError('')
    setEditor({ mode: 'create', index: -1, draft: emptyRuleDraft() })
  }

  const openEdit = (view) => {
    if (!ready || savingRef.current) return
    const rule = rules[view.index]
    if (rule === undefined) return
    setErrors({})
    setFormError('')
    setEditor({ mode: 'edit', index: view.index, draft: draftFromRule(rule, view.index) })
  }

  const closeEditor = () => {
    if (savingRef.current) return
    setEditor(null)
    setErrors({})
    setFormError('')
  }

  const updateDraft = (key, value) => {
    setEditor((current) =>
      current === null ? current : { ...current, draft: { ...current.draft, [key]: value } }
    )
    setErrors((current) => {
      if (current[key] === undefined) return current
      const next = { ...current }
      delete next[key]
      return next
    })
  }

  const submitEditor = async () => {
    if (editor === null || savingRef.current) return
    // 保存前重读实时规则：编辑器只持有草稿，列表与顺序永远以 live 为准。
    const current = rulesOf(snapshot)
    const applied = applyRuleDraft(current, editor.draft, editor.mode, editor.index)
    if (!applied.ok) {
      setErrors(applied.errors)
      toast.error(Object.values(applied.errors)[0] ?? '请检查规则表单')
      return
    }
    const ok = await persist(applied.rules, editor.mode === 'edit' ? '规则已保存' : '规则已新增')
    if (ok) {
      setEditor(null)
      setErrors({})
    }
  }

  const move = async (index, delta) => {
    if (savingRef.current) return
    const current = rulesOf(snapshot)
    const next = moveRule(current, index, delta)
    if (sameRuleOrder(current, next)) return
    setConfirmTarget(null)
    await persist(next, '规则优先级已调整')
  }

  const requestDelete = (view) => {
    if (savingRef.current) return
    setConfirmTarget((current) =>
      current !== null && current.key === view.key
        ? null
        : { key: view.key, id: view.id, index: view.index }
    )
  }

  const cancelDelete = () => setConfirmTarget(null)

  const confirmDelete = async () => {
    if (savingRef.current || confirmTarget === null) return
    const current = rulesOf(snapshot)
    // 优先按规则 ID 定位；没有 ID 的旧规则才回退打开确认时的位置。
    const at =
      confirmTarget.id !== ''
        ? current.findIndex((rule) => draftText(rule?.id) === confirmTarget.id)
        : confirmTarget.index >= 0 && confirmTarget.index < current.length
          ? confirmTarget.index
          : -1
    if (at < 0) {
      setConfirmTarget(null)
      toast.error('规则已变化，请刷新后重新确认')
      return
    }
    await persist(deleteRule(current, at), '规则已删除')
    setConfirmTarget(null)
  }

  let body
  if (live === 'loading') {
    body = h(Skeleton, { className: 'kb-skeleton-block' })
  } else if (broken) {
    const message =
      live === 'offline'
        ? 'WebUI 实时连接已断开，页面会自动重连。'
        : snapshot?.error || 'kb.rules 实时通道不可用'
    body = errorAlert(message, '规则暂不可用')
  } else if (rules.length === 0) {
    body = h(
      Card,
      { size: 'sm' },
      h(
        CardContent,
        null,
        h(EmptyState, {
          art: 'empty',
          title: '暂未配置自定义分流规则',
          hint: '当前所有会话均按上方默认策略执行；如需按群聊、成员或权限等级分流，点击「新增规则」创建。',
          actions: h(
            Button,
            { variant: 'outline', size: 'sm', onClick: openCreate, disabled: !ready },
            h(UiIcon, { name: 'plus' }),
            '新增规则'
          )
        })
      )
    )
  } else {
    body = h(
      'div',
      { className: 'kb-card-stack' },
      h(
        'div',
        { className: 'kb-toolbar' },
        h(SearchBox, {
          value: query,
          onChange: setQuery,
          placeholder: '搜索群号、用户、知识库或平台…',
          clearLabel: '清除搜索'
        }),
        h(FilterChips, {
          options: filters,
          value: scene,
          onChange: (value) => setScene(value),
          label: '按场景筛选'
        })
      ),
      report.rows.length === 0
        ? h(
            EmptyState,
            {
              art: 'search',
              title: '没有匹配的规则',
              hint: '换一个关键词，或把场景筛选切回「全部」。',
              actions: h(
                Button,
                {
                  variant: 'outline',
                  size: 'sm',
                  onClick: () => {
                    setQuery('')
                    setScene('all')
                  }
                },
                '清除筛选'
              )
            }
          )
        : h(
            'div',
            { className: 'kb-rowlist' },
            report.rows.map((view) =>
              h(RuleRow, {
                key: view.key,
                view,
                total: rules.length,
                busy,
                confirming: confirmTarget !== null && confirmTarget.key === view.key,
                onEdit: openEdit,
                onMoveUp: (index) => move(index, -1),
                onMoveDown: (index) => move(index, 1),
                onDeleteRequest: requestDelete,
                onDeleteConfirm: confirmDelete,
                onDeleteCancel: cancelDelete
              })
            )
          )
    )
  }
  return h(
    'div',
    { className: 'kb-page-stack' },
    policyCard({ onCreate: openCreate, canEdit: ready && !busy }),
    body,
    editor !== null
      ? h(RuleEditor, {
          open: true,
          mode: editor.mode,
          draft: editor.draft,
          errors,
          formError,
          saving,
          options: ruleOptions,
          onChange: updateDraft,
          onClose: closeEditor,
          onSubmit: submitEditor
        })
      : null
  )
}

// ---- 子页面 3：引擎状态 ----------------------------------------------------

function Kpi({ label, value, tone }) {
  return h(
    'div',
    { className: 'kb-kpi' },
    h('p', { className: 'kb-kpi-label' }, label),
    h('p', { className: 'kb-kpi-value', 'data-tone': tone }, value)
  )
}

function EngineSideCard({ title, children }) {
  return h(
    'section',
    { className: 'kb-engine-side-card' },
    h('h3', { className: 'kb-engine-side-title' }, title),
    h('div', { className: 'kb-side-rows' }, children)
  )
}

function EngineSideRow({ label, children }) {
  return h(
    'div',
    { className: 'kb-side-row' },
    h('span', { className: 'kb-side-label' }, label),
    h('span', { className: 'kb-side-value' }, children)
  )
}

function OcrDepBadge({ name, found }) {
  const state = found === true ? 'ok' : found === false ? 'missing' : 'unknown'
  return h(
    'span',
    { className: 'kb-ocr-dep', 'data-state': state },
    `${name} ${found === true ? '✓' : found === false ? '✗' : '?'}`
  )
}

function ocrTone(ocr) {
  if (ocr.ready === true) return 'success'
  if (ocr.state === 'disabled') return 'muted'
  if (ocr.state === 'broken') return 'danger'
  if (ocr.state === 'partial' || ocr.state === 'not_installed') return 'warning'
  return ocr.ready === false ? 'danger' : 'muted'
}

/** 引擎状态页 OCR 卡片：展示状态/来源/语言，托管模式按需下载或移除可选组件包。 */
function OcrHealthCard({ status }) {
  const base = ocrSummary(status)
  const [detected, setDetected] = useState(null)
  const [busy, setBusy] = useState('')
  const [detecting, setDetecting] = useState(false)
  const [notice, setNotice] = useState('')
  const [skipped, setSkipped] = useState(false)
  const ocr = detected ?? base
  const managed = status?.managed !== false
  const canInstall = ocrPackInstallable(status, ocr) && !skipped
  const canRemove = ocr.source === 'pack' && ocr.state !== 'disabled'

  const refresh = async () => {
    setDetecting(true)
    setNotice('')
    try {
      const data = await callAction('kb.detect', {})
      const next = ocrSummary(data)
      if (next.available) setDetected(next)
      setSkipped(false)
    } catch (error) {
      setNotice(apiErrorMessage(error))
    } finally {
      setDetecting(false)
    }
  }

  const runAction = async (kind) => {
    const name = kind === 'install' ? 'kb.install.deps' : 'kb.ocr.remove'
    setBusy(kind)
    setNotice('')
    try {
      const response = await callAction(name, {})
      if (response !== null && typeof response === 'object' && response.ok === false) {
        throw new Error(textOf(response.message) || textOf(response.code) || '操作失败')
      }
      toast.success(kind === 'install' ? 'OCR 组件已安装' : 'OCR 组件已移除')
      setSkipped(false)
      try {
        const data = await callAction('kb.detect', {})
        const next = ocrSummary(data)
        if (next.available) setDetected(next)
      } catch {
        // detect 失败时用动作返回体兜底，等 live 状态刷新后再校准。
        if (response !== null && typeof response === 'object') {
          setDetected(
            ocrSummary({
              ocr: {
                ready: response.state === 'ready' || response.installed === true,
                state: textOf(response.state) || (kind === 'install' ? 'ready' : 'not_installed'),
                source: textOf(response.source) || (kind === 'install' ? 'pack' : 'none'),
                version: textOf(response.version),
                languages: response.languages
              }
            })
          )
        }
      }
    } catch (error) {
      setNotice(apiErrorMessage(error))
      toast.error(apiErrorMessage(error))
    } finally {
      setBusy('')
    }
  }

  const actions = []
  if (managed && ocr.state !== 'disabled' && ocr.ready !== true) {
    if (canInstall) {
      actions.push(
        h(
          Button,
          {
            key: 'install',
            size: 'sm',
            disabled: busy !== '',
            onClick: () => runAction('install')
          },
          h(UiIcon, { name: 'download' }),
          busy === 'install' ? '下载中…' : '下载 OCR 组件'
        )
      )
    }
    actions.push(
      h(
        Button,
        {
          key: 'detect',
          variant: 'outline',
          size: 'sm',
          disabled: detecting || busy !== '',
          onClick: refresh
        },
        h(UiIcon, { name: 'refresh' }),
        detecting ? '检测中…' : '重试检测'
      )
    )
    if (canInstall) {
      actions.push(
        h(
          Button,
          { key: 'skip', variant: 'ghost', size: 'sm', disabled: busy !== '', onClick: () => setSkipped(true) },
          '跳过'
        )
      )
    }
  } else if (!managed) {
    actions.push(
      h(
        Button,
        {
          key: 'detect',
          variant: 'outline',
          size: 'sm',
          disabled: detecting,
          onClick: refresh
        },
        h(UiIcon, { name: 'refresh' }),
        detecting ? '检测中…' : '重试检测'
      )
    )
  }
  if (canRemove) {
    actions.push(
      h(
        Button,
        {
          key: 'remove',
          variant: 'ghost',
          size: 'sm',
          disabled: busy !== '',
          onClick: () => runAction('remove')
        },
        busy === 'remove' ? '移除中…' : '移除 OCR 组件'
      )
    )
  }

  return h(
    EngineSideCard,
    { title: '解析与 OCR 状态' },
    h(
      EngineSideRow,
      { label: 'OCR 状态' },
      h(
        'span',
        { className: 'kb-ocr-state', 'data-state': ocr.ready === true ? 'ok' : ocr.available ? 'missing' : 'unknown' },
        h(StatusDot, { tone: ocrTone(ocr) }),
        ocr.available ? ocr.label : '由引擎自动检测'
      )
    ),
    ocr.available
      ? [
          ocr.sourceLabel !== ''
            ? h(
                EngineSideRow,
                { key: 'source', label: '组件来源' },
                h('span', null, `${ocr.sourceLabel}${ocr.version !== '' ? ` · v${ocr.version}` : ''}`)
              )
            : null,
          h(
            EngineSideRow,
            { key: 'engine', label: '解析引擎' },
            h('span', null, ocr.engine)
          ),
          h(
            EngineSideRow,
            { key: 'deps', label: '依赖检查' },
            h(
              'span',
              { className: 'kb-side-value kb-ocr-deps' },
              h(OcrDepBadge, { name: 'tesseract', found: ocr.tesseractFound }),
              h(OcrDepBadge, { name: 'pdftoppm', found: ocr.pdftoppmFound })
            )
          ),
          ocr.missingLanguages.length > 0
            ? h(
                EngineSideRow,
                { key: 'missing-languages', label: '缺失语言' },
                h('span', null, languageText(ocr.missingLanguages))
              )
            : null,
          ocr.languages.length > 0
            ? h(
                EngineSideRow,
                { key: 'languages', label: '已装语言' },
                h('span', null, languageText(ocr.languages))
              )
            : null,
          ocr.binDir !== '' || ocr.tessdataDir !== ''
            ? h(
                EngineSideRow,
                { key: 'dirs', label: ocr.tessdataDir !== '' ? '词库目录' : '组件目录' },
                h(CodeValue, { value: ocr.tessdataDir !== '' ? ocr.tessdataDir : ocr.binDir, copy: '复制路径' })
              )
            : null
        ]
      : h(
          'p',
          { className: 'kb-side-note' },
          '当前引擎未返回 OCR 组件信息；可点「重试检测」或直接安装可选 OCR 组件。'
        ),
    actions.length > 0 ? h('div', { className: 'kb-ocr-action-row' }, actions) : null,
    ocr.state === 'disabled'
      ? h('p', { className: 'kb-side-note' }, 'OCR 已在插件配置中禁用；文本 / Office 解析不受影响。')
      : null,
    !managed && ocr.available
      ? h('p', { className: 'kb-side-note' }, '外部 WeKnora 的 OCR 组件由远端引擎自行维护，此处仅展示检测结果。')
      : null,
    notice !== ''
      ? h('p', { className: 'kb-side-note', role: 'status' }, notice)
      : null
  )
}

function LogConsole({
  logs,
  fallback,
  query,
  warningsOnly,
  wrap,
  logRef,
  onQuery,
  onWarningsOnly,
  onWrap,
  onJump
}) {
  const logLines = filterLogs(logs, { query, warningsOnly })
  const logsText = logs.join('\n')
  const filterValue = warningsOnly ? 'warn' : 'all'
  return h(
    'section',
    { className: 'kb-engine-panel kb-engine-log-panel' },
    h(
      'div',
      { className: 'kb-engine-panel-head' },
      h(
        'div',
        { className: 'kb-engine-panel-title' },
        h('span', null, '运行日志'),
        h(Badge, { variant: 'outline', className: 'kb-count' }, String(logs.length))
      ),
      h(
        'div',
        { className: 'kb-engine-log-tools' },
        h(
          ToggleGroup,
          {
            value: [filterValue],
            variant: 'outline',
            size: 'sm',
            spacing: 0,
            'aria-label': '日志筛选',
            onValueChange: (next) => {
              const picked = next.find((value) => value !== filterValue)
              if (picked === 'warn' || picked === 'all') onWarningsOnly(picked === 'warn')
            }
          },
          h(ToggleGroupItem, { value: 'all' }, '全部'),
          h(ToggleGroupItem, { value: 'warn' }, '仅警告与错误')
        ),
        h(SearchBox, {
          className: 'kb-log-search',
          value: query,
          onChange: onQuery,
          placeholder: '过滤日志关键字…',
          clearLabel: '清除日志过滤'
        }),
        h(
          Button,
          {
            variant: 'ghost',
            size: 'sm',
            'aria-pressed': wrap,
            onClick: onWrap
          },
          h(UiIcon, { name: 'wrap-text' }),
          '自动换行'
        ),
        h(
          Button,
          { variant: 'ghost', size: 'sm', onClick: onJump },
          h(UiIcon, { name: 'arrow-down' }),
          '跳至底部'
        ),
        h(CopyButton, { value: logsText, label: '复制日志' })
      )
    ),
    logs.length > 0
      ? h(
          'div',
          {
            ref: logRef,
            className: 'kb-log-console',
            role: 'log',
            'aria-label': '运行日志内容',
            'data-wrap': wrap ? 'true' : 'false'
          },
          logLines.length === 0
            ? h('p', { className: 'kb-log-empty' }, '没有匹配的日志行。')
            : logLines.map((line, index) =>
                h(
                  'div',
                  { key: `${index}-${line.length}`, className: 'kb-log-line', 'data-tone': logLineTone(line) },
                  line
                )
              )
        )
      : h('div', { className: 'kb-log-console kb-log-console-empty' }, h('p', { className: 'kb-log-empty' }, fallback)),
    h(
      'div',
      { className: 'kb-log-footer' },
      h('span', null, `显示 ${logs.length > 0 ? logLines.length : 0} / ${logs.length} 行`),
      logs.length > 0 ? h('span', { className: 'kb-log-footer-hint' }, 'WARN / ERROR 已着色') : null
    )
  )
}

/** 左栏档案卡暂不进入 UI；组件保留，便于以后恢复。 */
const SHOW_ENGINE_RAIL = false

/** 低频模型同步：Dialog 覆盖层，关闭后日志 DOM/滚动位置完全不变。 */
export function ModelCopyDialog({ open = false, onOpenChange, children }) {
  const close = () => {
    if (typeof onOpenChange === 'function') onOpenChange(false)
  }
  return h(
    Dialog,
    {
      open: open === true,
      onOpenChange: (next) => {
        if (next !== true) close()
      }
    },
    h(
      DialogContent,
      { className: 'flex flex-col kb-model-copy-dialog' },
      children !== undefined
        ? children
        : open === true
          ? h(ModelSyncPanel, {
              layout: 'workbench',
              autoLoad: true,
              bindDefaultKb: true,
              onClose: close
            })
          : null
    )
  )
}

export function EngineTab({ status, actions, retrying, onRetry, onWizard }) {
  const [wrap, setWrap] = useState(true)
  const [logQuery, setLogQuery] = useState('')
  const [warningsOnly, setWarningsOnly] = useState(false)
  const [modelOpen, setModelOpen] = useState(false)
  const logRef = useRef(null)
  const busy = actions.pending !== ''
  const loading = status.live === 'loading'
  const broken =
    status.live === 'missing' || status.live === 'error' || status.live === 'offline' || status.engineOffline === true
  const running = status.running === true && !broken
  const stateLabel = loading ? '连接中' : broken ? '异常' : running ? '运行中' : '已停止'
  const stateTone = loading ? 'warning' : broken ? 'danger' : running ? 'success' : 'muted'
  const health = formatHealth(status.health)
  const healthTone = health === '正常' ? 'success' : health === '异常' ? 'danger' : undefined
  const restarts = status.restarts

  const buttons = []
  if (!status.managed) {
    buttons.push(
      h(
        Button,
        {
          key: 'detect',
          variant: 'outline',
          size: 'sm',
          disabled: retrying === true || typeof onRetry !== 'function',
          onClick: typeof onRetry === 'function' ? onRetry : undefined
        },
        h(UiIcon, { name: 'refresh' }),
        retrying === true ? '检测中…' : '重新检测'
      )
    )
  } else if (status.installed === false) {
    // 引擎还没装：重启/停止必然失败，直接给安装引导主入口。
    buttons.push(
      h(
        Button,
        {
          key: 'install-wizard',
          size: 'sm',
          disabled: loading || typeof onWizard !== 'function',
          onClick: typeof onWizard === 'function' ? onWizard : undefined
        },
        h(UiIcon, { name: 'download' }),
        '开始安装引导'
      )
    )
  } else if (running) {
    buttons.push(
      h(
        Button,
        {
          key: 'restart',
          variant: 'outline',
          size: 'sm',
          disabled: busy,
          onClick: () => actions.run('kb.restart', '引擎已重启')
        },
        h(UiIcon, { name: 'rotate-clockwise-2' }),
        actions.pending === 'kb.restart' ? '重启中…' : '重启'
      )
    )
    buttons.push(
      h(
        Button,
        {
          key: 'stop',
          variant: 'destructive',
          size: 'sm',
          disabled: busy,
          onClick: () => actions.run('kb.stop', '引擎已停止')
        },
        h(UiIcon, { name: 'player-stop' }),
        actions.pending === 'kb.stop' ? '停止中…' : '停止'
      )
    )
  } else {
    buttons.push(
      h(
        Button,
        {
          key: 'start',
          size: 'sm',
          disabled: busy || loading,
          onClick: () => actions.run('kb.start', '引擎已启动')
        },
        h(UiIcon, { name: 'player-play' }),
        actions.pending === 'kb.start' ? '启动中…' : '启动引擎'
      )
    )
  }
  // 已安装的托管引擎保留轻量入口，方便复查 Embedding 或重新拉起。
  if (status.managed && status.installed === true && typeof onWizard === 'function') {
    buttons.push(
      h(
        Button,
        { key: 'rewizard', variant: 'ghost', size: 'sm', onClick: onWizard },
        h(UiIcon, { name: 'settings' }),
        '配置向导'
      )
    )
  }

  const detailRows = [
    { label: '运行模式', value: modeLabel(status.mode) },
    typeof status.unit === 'string' && status.unit !== '' && {
      label: 'systemd Unit',
      value: h(CodeValue, { value: status.unit, copy: '复制 Unit 名称' })
    },
    { label: '进程 PID', value: h('span', { className: 'kb-num' }, status.pid ?? '—') },
    { label: '监听端口', value: h('span', { className: 'kb-num' }, status.port ?? '—') },
    {
      label: '后端地址',
      value: status.baseUrl !== '' ? h(CodeValue, { value: status.baseUrl, copy: '复制地址' }) : '—'
    },
    broken && { label: '状态通道', value: status.liveError || '不可用' }
  ].filter(Boolean)

  const logs = Array.isArray(status.logs) ? status.logs : []
  const logFallback =
    status.logLines !== undefined && status.logLines > 0
      ? `共 ${status.logLines} 行（status.logs 未提供，无法展示尾部）`
      : '暂无引擎输出日志'

  const jumpToBottom = () => {
    const node = logRef.current
    if (!node) return
    if (typeof node.scrollTo === 'function') node.scrollTo({ top: node.scrollHeight, behavior: 'smooth' })
    else node.scrollTop = node.scrollHeight
  }

  return h(
    'div',
    { className: 'kb-engine-workbench' },
    h(
      'section',
      { className: 'kb-engine-hero' },
      h(
        'div',
        { className: 'kb-engine-hero-bar' },
        h(
          'div',
          { className: 'kb-engine-identity' },
          h(
            'span',
            { className: 'kb-engine-state' },
            h(StatusDot, { tone: stateTone }),
            stateLabel
          ),
          h(Badge, { variant: 'secondary' }, modeLabel(status.mode)),
          typeof status.version === 'string' && status.version !== ''
            ? h(Badge, { variant: 'outline' }, status.version)
            : null
        ),
        h(
          'div',
          { className: 'kb-hero-actions' },
          buttons,
          h(
            Button,
            { variant: 'ghost', size: 'sm', onClick: () => setModelOpen(true) },
            h(UiIcon, { name: 'refresh' }),
            '同步模型'
          )
        )
      ),
      h(
        'div',
        { className: 'kb-engine-kpis' },
        h(Kpi, { label: '健康状态', value: health, tone: healthTone }),
        h(Kpi, { label: '运行时长', value: formatUptime(status.uptime) }),
        h(Kpi, { label: '内存占用 (RSS)', value: formatBytes(status.rss) }),
        h(Kpi, {
          label: '重启次数',
          value: restarts ?? '—',
          tone: restarts !== undefined && restarts > 0 ? 'warning' : undefined
        })
      ),
      typeof status.lastError === 'string' && status.lastError !== ''
        ? h(
            Alert,
            { variant: 'destructive', className: 'kb-hero-alert' },
            h(UiIcon, { name: 'alert-circle' }),
            h(AlertTitle, null, '最新错误'),
            h(AlertDescription, null, h('span', { className: 'kb-error-text' }, status.lastError)),
            h(AlertAction, null, h(CopyButton, { value: status.lastError, label: '复制错误信息' }))
          )
        : null
    ),
    SHOW_ENGINE_RAIL
      ? h(
          'aside',
          { className: 'kb-engine-rail' },
          h(
            EngineSideCard,
            { title: '运行详情' },
            detailRows.map((row) =>
              h(EngineSideRow, { key: row.label, label: row.label }, row.value)
            )
          )
        )
      : null,
    h(OcrHealthCard, { status }),
    h(LogConsole, {
      logs,
      fallback: logFallback,
      query: logQuery,
      warningsOnly,
      wrap,
      logRef,
      onQuery: setLogQuery,
      onWarningsOnly: setWarningsOnly,
      onWrap: () => setWrap((value) => !value),
      onJump: jumpToBottom
    }),
    h(ModelCopyDialog, {
      open: modelOpen,
      onOpenChange: (next) => setModelOpen(next === true)
    })
  )
}

// ---- 页面外壳 --------------------------------------------------------------

export function KBPage() {
  const [params, setParams] = useSearchParams()
  const [tab, setTab] = useState(() => tabFromParams(params) ?? initialTab())
  const legacyPath = useRef(initialTab() !== 'knowledge')
  const [wizardSession, setWizardSession] = useState('idle')
  const [offlineMessage, setOfflineMessage] = useState('')
  const [retrying, setRetrying] = useState(false)
  const [frameKey, setFrameKey] = useState(0)
  const statusSnapshot = useLive('kb.status')
  const rulesSnapshot = useLive('kb.rules')
  const installSnapshot = useLive('kb.install')
  const status = viewStatus(statusSnapshot)
  const install = viewInstall(installSnapshot, statusSnapshot?.data)
  const rules = rulesOf(rulesSnapshot)

  const changeTab = useCallback(
    (next) => {
      if (!TAB_KEYS.has(next)) return
      setTab(next)
      setParams(
        (current) => {
          const copy = new URLSearchParams(current)
          // 默认 knowledge 省略参数；若初始是旧路径 /kb/rules|engine，则显式写入，
          // 否则刷新时路径兜底会把用户弹回旧 tab。
          if (next === 'knowledge' && !legacyPath.current) copy.delete('tab')
          else copy.set('tab', next)
          return copy
        },
        { replace: true }
      )
    },
    [setParams]
  )

  const markOffline = useCallback((message) => setOfflineMessage(message || '知识库引擎离线'), [])
  const reloadFrame = useCallback(() => setFrameKey((value) => value + 1), [])
  // 启动/重启成功后立刻换 key：此时 live 状态可能还没翻到 running，但旧 iframe 里仍是 503 JSON。
  const onActionSuccess = useCallback(
    (name) => {
      if (name === 'kb.restart' || name === 'kb.start') reloadFrame()
    },
    [reloadFrame]
  )
  const actions = useKbActions(markOffline, onActionSuccess)

  // 「未运行 → 运行」的状态跃迁同样强制 iframe 重新挂载。
  const lastRunning = useRef(status.running)
  useEffect(() => {
    if (status.running && !lastRunning.current) reloadFrame()
    lastRunning.current = status.running
  }, [status.running, reloadFrame])

  // 会话锁：首次可展示时进入 active；之后 installed/running 翻转都不再卸载向导。
  useEffect(() => {
    setWizardSession((current) => advanceWizardSession(current, status))
  }, [status.live, status.managed, status.installed, status.running])

  // 引擎实例身份变化（kbId/readyAt 且本地指纹不一致）：清旧 WeKnora 会话并重载 iframe。
  useEffect(() => {
    if (syncWeKnoraInstance(status)) reloadFrame()
  }, [status.kbId, status.readyAt, reloadFrame])

  const enterKnowledge = useCallback(() => {
    // 同源残留的旧实例 token 会让 WeKnora 撞死在登录页；进入前先清场再重载 iframe。
    clearStaleWeKnoraSession()
    reloadFrame()
    setWizardSession('dismissed')
  }, [reloadFrame])
  const dismissWizard = useCallback(() => setWizardSession('dismissed'), [])
  const reopenWizard = useCallback(() => {
    changeTab('knowledge')
    setWizardSession('active')
  }, [changeTab])

  // 「重试连接」直接探测同源反代：200 说明引擎已恢复，503 则继续展示离线卡片。
  const probe = useCallback(async () => {
    setRetrying(true)
    try {
      const response = await fetch(KB_FRAME_SRC, {
        method: 'GET',
        cache: 'no-store',
        headers: { accept: 'text/html' }
      })
      if (response.ok) {
        setOfflineMessage('')
        reloadFrame()
        toast.success('引擎连接已恢复')
        return
      }
      let message = `知识库引擎离线（HTTP ${response.status}）`
      try {
        const body = await response.json()
        if (typeof body?.error?.message === 'string' && body.error.message !== '') message = body.error.message
      } catch {
        // 非 JSON 响应沿用状态码提示
      }
      setOfflineMessage(message)
      toast.error(message)
    } catch (error) {
      const message = apiErrorMessage(error)
      setOfflineMessage(message)
      toast.error(message)
    } finally {
      setRetrying(false)
    }
  }, [reloadFrame])

  const showWizard = wizardSession === 'active'

  // 三个面板常驻，只切换 display；知识库 iframe 绝不能因切 Tab 被卸载重载。
  const knowledgePane = h(
    'div',
    {
      key: 'pane-knowledge',
      className: 'kb-pane-frame',
      style: { display: tab === 'knowledge' ? 'flex' : 'none' }
    },
    knowledgeTab(status, actions, install, {
      visible: showWizard,
      onEnter: enterKnowledge,
      onDismiss: dismissWizard,
      onReopen: reopenWizard,
      onOpenEngine: () => changeTab('engine'),
      engineOffline: offlineMessage !== '',
      engineOfflineMessage: offlineMessage,
      retrying,
      onRetry: probe,
      frameKey
    })
  )
  const rulesPane = h(
    'div',
    { key: 'pane-rules', className: 'kb-pane-scroll', style: { display: tab === 'rules' ? 'block' : 'none' } },
    h(RulesTab, { snapshot: rulesSnapshot })
  )
  const enginePane = h(
    'div',
    { key: 'pane-engine', className: 'kb-pane-scroll', style: { display: tab === 'engine' ? 'block' : 'none' } },
    h(EngineTab, { status, actions, retrying, onRetry: probe, onWizard: reopenWizard })
  )

  const engineAlert =
    status.live !== 'loading' &&
    (!status.running || status.live === 'missing' || status.live === 'error' || status.engineOffline === true)

  return h(
    Tabs,
    { className: 'kb-tabs', value: tab, onValueChange: (next) => changeTab(String(next)) },
    h(
      'div',
      { className: 'kb-header' },
      h(PageHeader, {
        flush: true,
        title: '知识库',
        actions: h(EngineStatusBadge, { status, onClick: () => changeTab('engine') })
      }),
      h(
        TabsList,
        null,
        h(TabsTrigger, { value: 'knowledge' }, '知识库'),
        h(
          TabsTrigger,
          { value: 'rules' },
          '权限与路由',
          rules.length > 0 ? h(Badge, { variant: 'secondary' }, String(rules.length)) : null
        ),
        h(
          TabsTrigger,
          { value: 'engine' },
          '引擎状态',
          engineAlert ? h('span', { className: 'kb-tab-dot', 'aria-hidden': true }) : null
        )
      )
    ),
    knowledgePane,
    rulesPane,
    enginePane
  )
}

export default function apply(ctx) {
  ctx.slots.route({
    path: '/kb/:tab?',
    title: '知识库',
    icon: 'book',
    group: 'capabilities',
    order: 36,
    component: KBPage
  })
}
