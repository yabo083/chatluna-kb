import { InvalidArgumentError } from './acl.ts'
import {
  normalizeSpec,
  type ScopeRule,
  type ScopeRuleMatch,
  type ScopeScene
} from './scope.ts'
import { isRecord, readField } from '../unknown.ts'

export const RULES_OVERRIDE_ID = '__kb_rules_override__'
export const MAX_SCOPE_RULES = 100

const MAX_ID_CHARS = 128
const MAX_TEXT_CHARS = 256
const MAX_SPEC_ITEMS = 200

function isScopeScene(value: string): value is ScopeScene {
  return value === 'all' || value === 'direct' || value === 'group'
}

function optionalText(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new InvalidArgumentError(`${field} must be a string`)
  const trimmed = value.trim()
  if (trimmed.length > max) throw new InvalidArgumentError(`${field} exceeds ${max} chars`)
  return trimmed === '' ? undefined : trimmed
}

function validateMatch(raw: unknown, label: string): ScopeRuleMatch {
  if (!isRecord(raw)) throw new InvalidArgumentError(`${label} must be an object`)
  const out: ScopeRuleMatch = {}
  const sceneRaw = readField(raw, 'scene')
  if (sceneRaw !== undefined && sceneRaw !== null) {
    if (typeof sceneRaw !== 'string') throw new InvalidArgumentError(`${label}.scene must be a string`)
    const scene = sceneRaw.trim()
    if (scene !== '') {
      if (!isScopeScene(scene)) {
        throw new InvalidArgumentError(`${label}.scene must be all, direct or group`)
      }
      out.scene = scene
    }
  }
  const platform = optionalText(readField(raw, 'platform'), `${label}.platform`, MAX_TEXT_CHARS)
  if (platform !== undefined) out.platform = platform
  const guildId = optionalText(readField(raw, 'guildId'), `${label}.guildId`, MAX_TEXT_CHARS)
  if (guildId !== undefined) out.guildId = guildId
  const userId = optionalText(readField(raw, 'userId'), `${label}.userId`, MAX_TEXT_CHARS)
  if (userId !== undefined) out.userId = userId
  const minLevelRaw = readField(raw, 'minLevel')
  if (minLevelRaw !== undefined && minLevelRaw !== null) {
    if (typeof minLevelRaw !== 'number' || !Number.isInteger(minLevelRaw) || minLevelRaw < 0 || minLevelRaw > 5) {
      throw new InvalidArgumentError(`${label}.minLevel must be an integer between 0 and 5`)
    }
    out.minLevel = minLevelRaw
  }
  return out
}

function validateSpec(raw: unknown, field: string): string[] | undefined {
  if (raw === undefined || raw === null) return undefined
  let entries: unknown[]
  if (typeof raw === 'string') {
    entries = [raw]
  } else if (Array.isArray(raw)) {
    if (raw.length > MAX_SPEC_ITEMS) throw new InvalidArgumentError(`${field} has too many entries`)
    entries = raw
  } else {
    throw new InvalidArgumentError(`${field} must be an array of strings`)
  }
  const list: string[] = []
  for (const entry of entries) {
    if (typeof entry !== 'string') throw new InvalidArgumentError(`${field} entries must be strings`)
    const trimmed = entry.trim()
    if (trimmed === '') continue
    if (trimmed.length > MAX_TEXT_CHARS) {
      throw new InvalidArgumentError(`${field} entry exceeds ${MAX_TEXT_CHARS} chars`)
    }
    list.push(trimmed)
  }
  return normalizeSpec(list)
}

function normalizeRule(raw: unknown, label: string): ScopeRule | undefined {
  if (!isRecord(raw)) return undefined
  const idRaw = readField(raw, 'id')
  if (typeof idRaw !== 'string' || idRaw.trim() === '') {
    throw new InvalidArgumentError(`${label}.id is required`)
  }
  const id = idRaw.trim()
  if (id.length > MAX_ID_CHARS) throw new InvalidArgumentError(`${label}.id exceeds ${MAX_ID_CHARS} chars`)
  if (id === RULES_OVERRIDE_ID) throw new InvalidArgumentError(`${label}.id is reserved`)

  const matchRaw = readField(raw, 'match')
  const match = matchRaw === undefined || matchRaw === null
    ? undefined
    : validateMatch(matchRaw, `${label}.match`)
  const defaultKb = optionalText(readField(raw, 'defaultKb'), `${label}.defaultKb`, MAX_TEXT_CHARS)
  const readableKbs = validateSpec(readField(raw, 'readableKbs'), `${label}.readableKbs`)
  const writableKbs = validateSpec(readField(raw, 'writableKbs'), `${label}.writableKbs`)
  const manageableKbs = validateSpec(readField(raw, 'manageableKbs'), `${label}.manageableKbs`)
  const isOwnerRaw = readField(raw, 'isOwner')
  if (isOwnerRaw !== undefined && isOwnerRaw !== null && typeof isOwnerRaw !== 'boolean') {
    throw new InvalidArgumentError(`${label}.isOwner must be a boolean`)
  }

  return {
    id,
    ...(match === undefined ? {} : { match }),
    ...(defaultKb === undefined ? {} : { defaultKb }),
    ...(readableKbs === undefined ? {} : { readableKbs }),
    ...(writableKbs === undefined ? {} : { writableKbs }),
    ...(manageableKbs === undefined ? {} : { manageableKbs }),
    ...(isOwnerRaw === true ? { isOwner: true } : {})
  }
}

/** Strict validation for PUT /api/kb/rules. Throws InvalidArgumentError on bad shape. */
export function validateScopeRules(input: unknown): ScopeRule[] {
  if (!Array.isArray(input)) throw new InvalidArgumentError('rules must be an array')
  if (input.length > MAX_SCOPE_RULES) {
    throw new InvalidArgumentError(`at most ${MAX_SCOPE_RULES} rules are allowed`)
  }
  const out: ScopeRule[] = []
  const seen = new Set<string>()
  for (let index = 0; index < input.length; index += 1) {
    const label = `rules[${index}]`
    const raw = input[index]
    if (!isRecord(raw)) throw new InvalidArgumentError(`${label} must be an object`)
    const rule = normalizeRule(raw, label)
    if (rule === undefined || rule.id === undefined) throw new InvalidArgumentError(`${label} is invalid`)
    if (seen.has(rule.id)) throw new InvalidArgumentError(`duplicate rule id: ${rule.id}`)
    seen.add(rule.id)
    out.push(rule)
  }
  return out
}

/** Lenient per-row decoder for persisted kb_rules rows (skips corrupt rows). */
export function decodeStoredRule(payloadJson: string): ScopeRule | undefined {
  try {
    const parsed: unknown = JSON.parse(payloadJson)
    return normalizeRule(parsed, 'stored rule')
  } catch {
    return undefined
  }
}

export function cloneScopeRules(rules: readonly ScopeRule[]): ScopeRule[] {
  return rules.map((rule) => ({
    ...(rule.id === undefined ? {} : { id: rule.id }),
    ...(rule.match === undefined ? {} : { match: { ...rule.match } }),
    ...(rule.isOwner === true ? { isOwner: true } : {}),
    ...(rule.defaultKb === undefined ? {} : { defaultKb: rule.defaultKb }),
    ...(rule.readableKbs === undefined
      ? {}
      : { readableKbs: Array.isArray(rule.readableKbs) ? [...rule.readableKbs] : rule.readableKbs }),
    ...(rule.writableKbs === undefined
      ? {}
      : { writableKbs: Array.isArray(rule.writableKbs) ? [...rule.writableKbs] : rule.writableKbs }),
    ...(rule.manageableKbs === undefined
      ? {}
      : { manageableKbs: Array.isArray(rule.manageableKbs) ? [...rule.manageableKbs] : rule.manageableKbs })
  }))
}
