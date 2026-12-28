import { InvalidArgumentError } from '../infra/policy/acl.ts'
import {
  KB_SETTINGS_DEFAULTS,
  type KbEg2IngestStrategy,
  type KbEg2Topology,
  type KbSettings,
  type KbVectorEngineMode
} from '../types.ts'
import {
  MAX_MODEL_SETTING_CHARS,
  MAX_SETTING_API_KEY_CHARS,
  MAX_SETTING_URL_CHARS
} from '../infra/constants.ts'

export function defaultNumber(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

export function requireSettingNumber(value: unknown, key: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new InvalidArgumentError(`${key} must be a number between ${min} and ${max}`)
  }
  return value
}

export function settingsThresholdsMet(docCount: number, totalChars: number, settings: KbSettings): boolean {
  const docsThreshold = settings.vectorDocsThreshold
  const charsThreshold = settings.vectorCharsThreshold
  if (docsThreshold === 0 && charsThreshold === 0) return docCount > 0 || totalChars > 0
  const docsGate = docsThreshold > 0 && docCount >= docsThreshold
  const charsGate = charsThreshold > 0 && totalChars >= charsThreshold
  return docsGate || charsGate
}

export function requireSettingBoolean(value: unknown, key: string): boolean {
  if (typeof value !== 'boolean') throw new InvalidArgumentError(`${key} must be a boolean`)
  return value
}

export function isVectorEngineMode(value: unknown): value is KbVectorEngineMode {
  return value === 'framework' || value === 'eg2'
}

export function isEg2Topology(value: unknown): value is KbEg2Topology {
  return value === 'single' || value === 'dual'
}

export function isEg2IngestStrategy(value: unknown): value is KbEg2IngestStrategy {
  return value === 'vector_first' || value === 'transcribe_both'
}

export function requireVectorEngineMode(value: unknown, key: string): KbVectorEngineMode {
  if (!isVectorEngineMode(value)) {
    throw new InvalidArgumentError(`${key} must be one of framework, eg2`)
  }
  return value
}

export function requireEg2Topology(value: unknown, key: string): KbEg2Topology {
  if (!isEg2Topology(value)) {
    throw new InvalidArgumentError(`${key} must be one of single, dual`)
  }
  return value
}

export function requireEg2IngestStrategy(value: unknown, key: string): KbEg2IngestStrategy {
  if (!isEg2IngestStrategy(value)) {
    throw new InvalidArgumentError(`${key} must be one of vector_first, transcribe_both`)
  }
  return value
}

export function requireSettingInteger(value: unknown, key: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new InvalidArgumentError(`${key} must be an integer between ${min} and ${max}`)
  }
  return value
}

export function defaultBoolean(value: boolean | undefined, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

export function defaultInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

export function defaultModel(value: string | undefined, roleDefault: string): string {
  if (typeof value !== 'string') return roleDefault
  const trimmed = value.trim()
  if (trimmed === '') return roleDefault
  return trimmed.length > MAX_MODEL_SETTING_CHARS ? trimmed.slice(0, MAX_MODEL_SETTING_CHARS) : trimmed
}

export function requireSettingModel(value: unknown, key: string, fallback: string): string {
  if (typeof value !== 'string') throw new InvalidArgumentError(`${key} must be a string`)
  const trimmed = value.trim()
  if (trimmed.length > MAX_MODEL_SETTING_CHARS) {
    throw new InvalidArgumentError(`${key} exceeds ${MAX_MODEL_SETTING_CHARS} characters`)
  }
  return trimmed === '' ? fallback : trimmed
}

export function isValidSettingUrl(value: string): boolean {
  try {
    const parsed = new URL(value)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname !== ''
  } catch {
    return false
  }
}

export function defaultSettingUrl(value: string | undefined, fallback: string): string {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > MAX_SETTING_URL_CHARS || !isValidSettingUrl(trimmed)) return fallback
  return trimmed
}

export function defaultSettingApiKey(value: string | undefined): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return trimmed.length > MAX_SETTING_API_KEY_CHARS ? trimmed.slice(0, MAX_SETTING_API_KEY_CHARS) : trimmed
}

export function requireSettingUrl(value: unknown, key: string, fallback: string): string {
  if (typeof value !== 'string') throw new InvalidArgumentError(`${key} must be a string`)
  const trimmed = value.trim()
  if (trimmed === '') return fallback
  if (trimmed.length > MAX_SETTING_URL_CHARS) {
    throw new InvalidArgumentError(`${key} exceeds ${MAX_SETTING_URL_CHARS} characters`)
  }
  if (!isValidSettingUrl(trimmed)) throw new InvalidArgumentError(`${key} must be an http(s) URL`)
  return trimmed
}

/** Apply one persisted `kb_settings` row onto a settings object; invalid rows are ignored. */
export function applyStoredSetting(
  target: KbSettings,
  defaults: KbSettings,
  key: string,
  value: unknown
): void {
  switch (key) {
    case 'vectorAutoEnabled':
      if (typeof value === 'boolean') target.vectorAutoEnabled = value
      break
    case 'vectorDocsThreshold':
      if (typeof value === 'number' && Number.isInteger(value) && value >= 0) target.vectorDocsThreshold = value
      break
    case 'vectorCharsThreshold':
      if (typeof value === 'number' && Number.isInteger(value) && value >= 0) target.vectorCharsThreshold = value
      break
    case 'visionAutoOnUpload':
      if (typeof value === 'boolean') target.visionAutoOnUpload = value
      break
    case 'pdfVisionEnabled':
      if (typeof value === 'boolean') target.pdfVisionEnabled = value
      break
    case 'pdfVisionMaxPages':
      if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 200) {
        target.pdfVisionMaxPages = value
      }
      break
    case 'audioListenEnabled':
      if (typeof value === 'boolean') target.audioListenEnabled = value
      break
    case 'audioMaxMb':
      if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 500) {
        target.audioMaxMb = value
      }
      break
    case 'visionModel':
      if (typeof value === 'string') {
        const trimmed = value.trim()
        if (trimmed === '') target.visionModel = defaults.visionModel
        else if (trimmed.length <= MAX_MODEL_SETTING_CHARS) target.visionModel = trimmed
      }
      break
    case 'listenModel':
      if (typeof value === 'string') {
        const trimmed = value.trim()
        if (trimmed === '') target.listenModel = defaults.listenModel
        else if (trimmed.length <= MAX_MODEL_SETTING_CHARS) target.listenModel = trimmed
      }
      break
    case 'vectorEngineMode':
      if (isVectorEngineMode(value)) target.vectorEngineMode = value
      break
    case 'eg2Topology':
      if (isEg2Topology(value)) target.eg2Topology = value
      break
    case 'eg2IngestStrategy':
      if (isEg2IngestStrategy(value)) target.eg2IngestStrategy = value
      break
    case 'eg2Enabled':
      if (typeof value === 'boolean') target.eg2Enabled = value
      break
    case 'eg2TextUrl':
      if (typeof value === 'string') {
        const trimmed = value.trim()
        if (trimmed === '') target.eg2TextUrl = defaults.eg2TextUrl
        else if (trimmed.length <= MAX_SETTING_URL_CHARS && isValidSettingUrl(trimmed)) target.eg2TextUrl = trimmed
      }
      break
    case 'eg2MultimodalUrl':
      if (typeof value === 'string') {
        const trimmed = value.trim()
        if (trimmed === '') target.eg2MultimodalUrl = defaults.eg2MultimodalUrl
        else if (trimmed.length <= MAX_SETTING_URL_CHARS && isValidSettingUrl(trimmed)) {
          target.eg2MultimodalUrl = trimmed
        }
      }
      break
    case 'eg2ApiKey':
      if (typeof value === 'string') {
        const trimmed = value.trim()
        if (trimmed.length <= MAX_SETTING_API_KEY_CHARS) target.eg2ApiKey = trimmed
      }
      break
    case 'eg2DirectMultimodalIndex':
      if (typeof value === 'boolean') target.eg2DirectMultimodalIndex = value
      break
    case 'eg2FallbackTranscribeOnOffline':
      if (typeof value === 'boolean') target.eg2FallbackTranscribeOnOffline = value
      break
    case 'eg2PreferLocalForQuery':
      if (typeof value === 'boolean') target.eg2PreferLocalForQuery = value
      break
    case 'eg2MultimodalDistanceThreshold':
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1) {
        target.eg2MultimodalDistanceThreshold = value
      }
      break
    case 'eg2MultimodalMaxSlots':
      if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 10) {
        target.eg2MultimodalMaxSlots = value
      }
      break
    default:
      break
  }
}

/** Default-settings vector threshold check (`>=`, 0 disables a gate). */
export function isIndexThresholdMet(docCount: number, totalChars: number): boolean {
  return settingsThresholdsMet(docCount, totalChars, KB_SETTINGS_DEFAULTS)
}
