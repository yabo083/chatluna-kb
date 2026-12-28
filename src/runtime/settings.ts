/**
 * Stateless settings, persisted markers, and scope-routing rules operations.
 */

import { EG2_API_KEY_MASK } from './embed-router.ts'
import { InvalidArgumentError } from '../infra/policy/acl.ts'
import {
  KB_SETTINGS_DEFAULTS,
  type KbEg2IngestStrategy,
  type KbEg2Topology,
  type KbSettings,
  type KbSettingsRow,
  type KbSettingsView,
  type KbVectorEngineMode
} from '../types.ts'
import { isRecord } from '../infra/unknown.ts'
import { MAX_SETTING_API_KEY_CHARS } from '../infra/constants.ts'
import {
  applyStoredSetting,
  isEg2IngestStrategy,
  isEg2Topology,
  isVectorEngineMode,
  requireEg2IngestStrategy,
  requireEg2Topology,
  requireSettingBoolean,
  requireSettingInteger,
  requireSettingModel,
  requireSettingNumber,
  requireSettingUrl,
  requireVectorEngineMode
} from './settings-helpers.ts'
import {
  routerConfigForSettings,
  type KbRuntime
} from './kb-runtime.ts'

function decodeSettingsRows(defaults: KbSettings, rows: readonly KbSettingsRow[]): KbSettings {
  const settings: KbSettings = { ...defaults }
  let hasMode = false
  let hasTopology = false
  let hasStrategy = false
  let storedEnabled: boolean | undefined
  let storedDirect: boolean | undefined
  for (const row of rows) {
    let parsed: unknown
    try {
      parsed = JSON.parse(row.value_json)
    } catch {
      continue
    }
    if (row.key === 'vectorEngineMode' && isVectorEngineMode(parsed)) hasMode = true
    else if (row.key === 'eg2Topology' && isEg2Topology(parsed)) hasTopology = true
    else if (row.key === 'eg2IngestStrategy' && isEg2IngestStrategy(parsed)) hasStrategy = true
    else if (row.key === 'eg2Enabled' && typeof parsed === 'boolean') storedEnabled = parsed
    else if (row.key === 'eg2DirectMultimodalIndex' && typeof parsed === 'boolean') storedDirect = parsed
    applyStoredSetting(settings, defaults, row.key, parsed)
  }
  if (!hasMode) {
    settings.vectorEngineMode = storedEnabled === undefined
      ? defaults.vectorEngineMode
      : (storedEnabled ? 'eg2' : 'framework')
  }
  if (!hasTopology) {
    settings.eg2Topology = hasMode
      ? KB_SETTINGS_DEFAULTS.eg2Topology
      : (storedEnabled === true
          ? 'dual'
          : (storedEnabled === false
              ? 'single'
              : defaults.eg2Topology))
  }
  if (!hasStrategy) {
    settings.eg2IngestStrategy = storedDirect === false
      ? 'transcribe_both'
      : (storedDirect === true ? 'vector_first' : defaults.eg2IngestStrategy)
  }
  settings.eg2Enabled = settings.vectorEngineMode === 'eg2'
  settings.eg2DirectMultimodalIndex = settings.vectorEngineMode === 'eg2'
  return settings
}

function parsePersistedIdSet(rows: readonly KbSettingsRow[], key: string): Set<string> {
  const out = new Set<string>()
  for (const row of rows) {
    if (row.key !== key) continue
    try {
      const parsed: unknown = JSON.parse(row.value_json)
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string' && item !== '') out.add(item)
        }
      }
    } catch {
      // Ignore corrupt persisted marker; KB will re-verify safely.
    }
  }
  return out
}

function settingsViewOf(rt: KbRuntime): KbSettingsView {
  return {
    settings: {
      ...rt.settings,
      eg2ApiKey: rt.settings.eg2ApiKey === '' ? '' : EG2_API_KEY_MASK
    },
    defaults: { ...rt.defaultSettings, eg2ApiKey: '' }
  }
}

export async function persistVectorPayloadV2Kbs(rt: KbRuntime): Promise<void> {
  await rt.enqueuePersistedMarkerWrite(async () => {
    try {
      await rt.store.setSetting(
        'internal:vectorPayloadV2Kbs',
        JSON.stringify([...rt.vectorPayloadV2Kbs].sort()),
        rt.now()
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      rt.warn(`failed to persist vector payload v2 marker: ${message}`)
    }
  })
}

export async function refreshSettings(rt: KbRuntime): Promise<void> {
  try {
    const rows = await rt.store.listSettings()
    rt.settings = decodeSettingsRows(rt.defaultSettings, rows)
    rt.hooks.onFulltextSeededLoaded(parsePersistedIdSet(rows, 'internal:fulltextSeededKbs'))
    rt.vectorPayloadV2Kbs.clear()
    for (const id of parsePersistedIdSet(rows, 'internal:vectorPayloadV2Kbs')) {
      rt.vectorPayloadV2Kbs.add(id)
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    rt.warn(`failed to load kb settings; falling back to defaults: ${message}`)
    rt.settings = { ...rt.defaultSettings }
  }
  rt.settingsLoaded = true
  if (!rt.eg2RouterInjected) rt.syncEg2Router()
}

export async function ensureSettingsLoaded(rt: KbRuntime): Promise<void> {
  if (!rt.settingsLoaded) await refreshSettings(rt)
}

export async function getSettings(rt: KbRuntime): Promise<KbSettingsView> {
  await ensureSettingsLoaded(rt)
  return settingsViewOf(rt)
}

export async function updateSettings(rt: KbRuntime, input: unknown): Promise<KbSettingsView> {
  if (!isRecord(input)) throw new InvalidArgumentError('settings must be an object')
  await ensureSettingsLoaded(rt)
  const next: KbSettings = { ...rt.settings }
  const changed: { key: keyof KbSettings; value: boolean | number | string }[] = []
  const explicitNewMode = Object.hasOwn(input, 'vectorEngineMode')
  const explicitNewTopology = Object.hasOwn(input, 'eg2Topology')
  const explicitNewStrategy = Object.hasOwn(input, 'eg2IngestStrategy')
  for (const [key, raw] of Object.entries(input)) {
    switch (key) {
      case 'vectorAutoEnabled': {
        const value = requireSettingBoolean(raw, key)
        if (value !== next.vectorAutoEnabled) {
          next.vectorAutoEnabled = value
          changed.push({ key, value })
        }
        break
      }
      case 'vectorDocsThreshold': {
        const value = requireSettingInteger(raw, key, 0, Number.MAX_SAFE_INTEGER)
        if (value !== next.vectorDocsThreshold) {
          next.vectorDocsThreshold = value
          changed.push({ key, value })
        }
        break
      }
      case 'vectorCharsThreshold': {
        const value = requireSettingInteger(raw, key, 0, Number.MAX_SAFE_INTEGER)
        if (value !== next.vectorCharsThreshold) {
          next.vectorCharsThreshold = value
          changed.push({ key, value })
        }
        break
      }
      case 'visionAutoOnUpload': {
        const value = requireSettingBoolean(raw, key)
        if (value !== next.visionAutoOnUpload) {
          next.visionAutoOnUpload = value
          changed.push({ key, value })
        }
        break
      }
      case 'pdfVisionEnabled': {
        const value = requireSettingBoolean(raw, key)
        if (value !== next.pdfVisionEnabled) {
          next.pdfVisionEnabled = value
          changed.push({ key, value })
        }
        break
      }
      case 'pdfVisionMaxPages': {
        const value = requireSettingInteger(raw, key, 1, 200)
        if (value !== next.pdfVisionMaxPages) {
          next.pdfVisionMaxPages = value
          changed.push({ key, value })
        }
        break
      }
      case 'audioListenEnabled': {
        const value = requireSettingBoolean(raw, key)
        if (value !== next.audioListenEnabled) {
          next.audioListenEnabled = value
          changed.push({ key, value })
        }
        break
      }
      case 'audioMaxMb': {
        const value = requireSettingInteger(raw, key, 1, 500)
        if (value !== next.audioMaxMb) {
          next.audioMaxMb = value
          changed.push({ key, value })
        }
        break
      }
      case 'visionModel': {
        const value = requireSettingModel(raw, key, rt.defaultSettings.visionModel)
        if (value !== next.visionModel) {
          next.visionModel = value
          changed.push({ key, value })
        }
        break
      }
      case 'listenModel': {
        const value = requireSettingModel(raw, key, rt.defaultSettings.listenModel)
        if (value !== next.listenModel) {
          next.listenModel = value
          changed.push({ key, value })
        }
        break
      }
      case 'vectorEngineMode': {
        const value = requireVectorEngineMode(raw, key)
        next.vectorEngineMode = value
        changed.push({ key, value })
        break
      }
      case 'eg2Topology': {
        const value = requireEg2Topology(raw, key)
        next.eg2Topology = value
        changed.push({ key, value })
        break
      }
      case 'eg2IngestStrategy': {
        const value = requireEg2IngestStrategy(raw, key)
        next.eg2IngestStrategy = value
        changed.push({ key, value })
        break
      }
      case 'eg2Enabled': {
        const value = requireSettingBoolean(raw, key)
        if (!explicitNewMode) {
          const modeTarget: KbVectorEngineMode = value ? 'eg2' : 'framework'
          if (modeTarget !== next.vectorEngineMode) {
            next.vectorEngineMode = modeTarget
            changed.push({ key: 'vectorEngineMode', value: modeTarget })
          }
          if (value && !explicitNewTopology && next.eg2Topology !== 'dual') {
            next.eg2Topology = 'dual'
            changed.push({ key: 'eg2Topology', value: 'dual' })
          }
        }
        break
      }
      case 'eg2TextUrl': {
        const value = requireSettingUrl(raw, key, rt.defaultSettings.eg2TextUrl)
        if (value !== next.eg2TextUrl) {
          next.eg2TextUrl = value
          changed.push({ key, value })
        }
        break
      }
      case 'eg2MultimodalUrl': {
        const value = requireSettingUrl(raw, key, rt.defaultSettings.eg2MultimodalUrl)
        if (value !== next.eg2MultimodalUrl) {
          next.eg2MultimodalUrl = value
          changed.push({ key, value })
        }
        break
      }
      case 'eg2ApiKey': {
        if (typeof raw !== 'string') throw new InvalidArgumentError(`${key} must be a string`)
        const trimmed = raw.trim()
        if (trimmed === EG2_API_KEY_MASK) break
        if (trimmed.length > MAX_SETTING_API_KEY_CHARS) {
          throw new InvalidArgumentError(`${key} exceeds ${MAX_SETTING_API_KEY_CHARS} characters`)
        }
        if (trimmed !== next.eg2ApiKey) {
          next.eg2ApiKey = trimmed
          changed.push({ key, value: trimmed })
        }
        break
      }
      case 'eg2DirectMultimodalIndex': {
        const value = requireSettingBoolean(raw, key)
        if (!explicitNewStrategy) {
          const strategyTarget: KbEg2IngestStrategy = value ? 'vector_first' : 'transcribe_both'
          if (strategyTarget !== next.eg2IngestStrategy) {
            next.eg2IngestStrategy = strategyTarget
            changed.push({ key: 'eg2IngestStrategy', value: strategyTarget })
          }
        }
        break
      }
      case 'eg2FallbackTranscribeOnOffline': {
        const value = requireSettingBoolean(raw, key)
        if (value !== next.eg2FallbackTranscribeOnOffline) {
          next.eg2FallbackTranscribeOnOffline = value
          changed.push({ key, value })
        }
        break
      }
      case 'eg2PreferLocalForQuery': {
        const value = requireSettingBoolean(raw, key)
        if (value !== next.eg2PreferLocalForQuery) {
          next.eg2PreferLocalForQuery = value
          changed.push({ key, value })
        }
        break
      }
      case 'eg2MultimodalDistanceThreshold': {
        const value = requireSettingNumber(raw, key, 0, 1)
        if (value !== next.eg2MultimodalDistanceThreshold) {
          next.eg2MultimodalDistanceThreshold = value
          changed.push({ key, value })
        }
        break
      }
      case 'eg2MultimodalMaxSlots': {
        const value = requireSettingInteger(raw, key, 1, 10)
        if (value !== next.eg2MultimodalMaxSlots) {
          next.eg2MultimodalMaxSlots = value
          changed.push({ key, value })
        }
        break
      }
      default:
        throw new InvalidArgumentError(`unknown setting: ${key}`)
    }
  }
  const legacyEnabled = next.vectorEngineMode === 'eg2'
  if (next.eg2Enabled !== legacyEnabled) {
    next.eg2Enabled = legacyEnabled
    if (!changed.some((entry) => entry.key === 'eg2Enabled')) {
      changed.push({ key: 'eg2Enabled', value: legacyEnabled })
    }
  }
  if (next.eg2DirectMultimodalIndex !== legacyEnabled) {
    next.eg2DirectMultimodalIndex = legacyEnabled
    if (!changed.some((entry) => entry.key === 'eg2DirectMultimodalIndex')) {
      changed.push({ key: 'eg2DirectMultimodalIndex', value: legacyEnabled })
    }
  }
  const now = rt.now()
  for (const entry of changed) {
    await rt.store.setSetting(entry.key, JSON.stringify(entry.value), now)
  }
  rt.settings = next
  rt.settingsLoaded = true
  const changedKeys = new Set(changed.map((entry) => entry.key))
  const routerPatch: {
    enabled?: boolean
    topology?: KbEg2Topology
    textUrl?: string
    multimodalUrl?: string
    apiKey?: string
    preferLocalForQuery?: boolean
  } = {}
  if (changedKeys.has('vectorEngineMode') || changedKeys.has('eg2Enabled')) {
    routerPatch.enabled = next.vectorEngineMode === 'eg2'
  }
  if (changedKeys.has('eg2ApiKey')) routerPatch.apiKey = next.eg2ApiKey
  if (changedKeys.has('eg2PreferLocalForQuery')) routerPatch.preferLocalForQuery = next.eg2PreferLocalForQuery
  const topologyChanged = changedKeys.has('eg2Topology')
  const textUrlChanged = changedKeys.has('eg2TextUrl')
  const multimodalUrlChanged = changedKeys.has('eg2MultimodalUrl')
  if (topologyChanged || textUrlChanged || multimodalUrlChanged) {
    const mapped = routerConfigForSettings(next)
    if (topologyChanged || next.eg2Topology === 'single') {
      routerPatch.topology = mapped.topology
      routerPatch.textUrl = mapped.textUrl
      routerPatch.multimodalUrl = mapped.multimodalUrl
    } else {
      if (textUrlChanged) routerPatch.textUrl = mapped.textUrl
      if (multimodalUrlChanged) routerPatch.multimodalUrl = mapped.multimodalUrl
    }
  }
  if (Object.keys(routerPatch).length > 0) rt.syncEg2Router(routerPatch)
  const vectorTouched = changed.some(
    (entry) =>
      entry.key === 'vectorAutoEnabled' ||
      entry.key === 'vectorDocsThreshold' ||
      entry.key === 'vectorCharsThreshold'
  )
  if (vectorTouched) {
    if (!next.vectorAutoEnabled) rt.hooks.cancelAllBackfills()
    else rt.hooks.scheduleSettingsBackfill()
  }
  const eg2RecoveryEnabled = next.vectorEngineMode === 'eg2' && changed.some(
    (entry) =>
      entry.key === 'vectorEngineMode' ||
      entry.key === 'eg2Enabled' ||
      entry.key === 'eg2Topology' ||
      entry.key === 'eg2IngestStrategy'
  )
  if (eg2RecoveryEnabled) {
    rt.hooks.schedulePendingMultimodalRecovery()
  }
  return settingsViewOf(rt)
}
