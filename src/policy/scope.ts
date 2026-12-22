// Route-level knowledge base scope resolution, ported from .refs/kb-src/policy/scope.mjs.
//
// Single source of truth: one best-matching rule decides readable/writable/manageable;
// rules never merge. Permission level 5 owners always resolve through the built-in owner
// system rule (wildcard access in every scene), while inheriting the best rule's default KB
// when it sets one. Missing rule fields fall back to global defaults; no match falls back to
// the safe default (read-only public KBs, no write or manage). The module has no external
// dependencies and caches no caller identity.

import { isRecord, readField, stringField } from '../unknown.ts'

export const WILDCARD = '*'
export const OWNER_SYSTEM_RULE_ID = 'system:owner'

export type ScopeScene = 'all' | 'direct' | 'group'

export interface ScopeRuleMatch {
  scene?: ScopeScene | string
  platform?: string
  guildId?: string
  userId?: string
  minLevel?: number
}

export interface ScopeRule {
  id?: string
  match?: ScopeRuleMatch
  isOwner?: boolean
  defaultKb?: string
  readableKbs?: readonly string[] | string
  writableKbs?: readonly string[] | string
  manageableKbs?: readonly string[] | string
}

export interface ScopeConfig {
  rules?: readonly ScopeRule[] | undefined
  getRules?: (() => readonly ScopeRule[] | undefined) | undefined
  knowledgeBaseId?: string | undefined
  publicKbs?: readonly string[] | string | undefined
}

export interface KbScope {
  isDirect: boolean
  platform: string
  guildId: string
  channelId: string
  userId: string
  level: number
  isOwner: boolean
  matchedRuleId: string | null
  defaultKb: string | undefined
  readableKbs: string[]
  writableKbs: string[]
  manageableKbs: string[]
}

export interface ScopePermissions {
  levelOf(subject: unknown, options?: unknown, turn?: unknown): number | Promise<number>
}

export interface ScopeContext {
  permissions?: ScopePermissions | undefined
}

/** Soft bridge from an optional permissions service (`ctx.get('permissions')`) to ScopePermissions. */
export function permissionsFromService(raw: unknown): ScopePermissions | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const levelOf: unknown = Reflect.get(raw, 'levelOf')
  if (typeof levelOf !== 'function') return undefined
  return {
    async levelOf(subject, options, turn) {
      const result: unknown = Reflect.apply(levelOf, raw, [subject, options, turn])
      if (typeof result === 'number') return result
      const awaited: unknown = await result
      return Number(awaited)
    }
  }
}

const LEVEL_MIN = 0
const LEVEL_MAX = 5

function clampLevel(value: unknown): number {
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) return 0
  if (number < LEVEL_MIN) return LEVEL_MIN
  if (number > LEVEL_MAX) return LEVEL_MAX
  return number
}

export function normalizeSpec(value: unknown): string[] {
  if (value === undefined || value === null) return []
  const list = Array.isArray(value) ? value : [value]
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of list) {
    if (item === undefined || item === null) continue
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

export function specIncludes(spec: unknown, kb: unknown): boolean {
  if (typeof kb !== 'object' || kb === null) return false
  const list = normalizeSpec(spec)
  if (list.length === 0) return false
  const id = stringField(kb, 'id').toLowerCase()
  const name = stringField(kb, 'name').toLowerCase()
  if (id === '' && name === '') return false
  for (const entry of list) {
    if (entry === WILDCARD) return true
    const value = entry.toLowerCase()
    if (value === id || value === name) return true
  }
  return false
}

interface MatchContext {
  isDirect: boolean
  platform: string
  guildId: string
  userId: string
  level: number
}

function sameText(left: string, right: string): boolean {
  const a = left.trim().toLowerCase()
  const b = right.trim().toLowerCase()
  return a !== '' && b !== '' && a === b
}

function scoreRule(rule: unknown, ctx: MatchContext): number {
  if (!isRecord(rule)) return -1
  const match = isRecord(readField(rule, 'match')) ? readField(rule, 'match') : {}
  const sceneRaw = stringField(match, 'scene')
  const scene = sceneRaw === '' ? 'all' : sceneRaw
  // WebUI is neither a DM nor a group chat: only scene-neutral rules apply.
  const currentScene = ctx.platform === 'webui' ? 'webui' : ctx.isDirect ? 'direct' : 'group'
  if (scene !== 'all' && scene !== currentScene) return -1

  const platform = readField(match, 'platform')
  if (platform !== undefined && !sameText(stringField(match, 'platform'), ctx.platform)) return -1
  const guildId = readField(match, 'guildId')
  if (guildId !== undefined && !sameText(stringField(match, 'guildId'), ctx.guildId)) return -1
  const userId = readField(match, 'userId')
  if (userId !== undefined && !sameText(stringField(match, 'userId'), ctx.userId)) return -1
  const minLevelRaw = readField(match, 'minLevel')
  if (minLevelRaw !== undefined) {
    const minLevel = Number(minLevelRaw)
    if (!Number.isFinite(minLevel) || ctx.level < minLevel) return -1
  }

  let score = 0
  if (userId !== undefined) score += 16
  if (guildId !== undefined) score += 8
  if (platform !== undefined) score += 4
  if (scene !== 'all') score += 2
  if (minLevelRaw !== undefined && Number(minLevelRaw) > 0) score += 1
  return score
}

async function readLevel(
  ctx: ScopeContext | undefined,
  subject: Record<string, unknown>,
  turn: unknown
): Promise<number> {
  const permissions = ctx?.permissions
  if (permissions === undefined || typeof permissions.levelOf !== 'function') return 0
  try {
    return clampLevel(await permissions.levelOf(subject, undefined, turn))
  } catch {
    return 0
  }
}

function rulesOf(config: ScopeConfig | undefined): ScopeRule[] {
  if (config === undefined) return []
  const getRules = readField(config, 'getRules')
  let raw: unknown
  if (typeof getRules === 'function') {
    try {
      raw = Reflect.apply(getRules, config, [])
    } catch {
      raw = readField(config, 'rules')
    }
  } else {
    raw = readField(config, 'rules')
  }
  if (!Array.isArray(raw)) {
    const fallback = readField(config, 'rules')
    raw = Array.isArray(fallback) ? fallback : []
  }
  const list: unknown[] = Array.isArray(raw) ? raw : []
  return list.filter((item): item is ScopeRule => isRecord(item))
}

export async function resolveScope(
  ctx: ScopeContext | undefined,
  config: ScopeConfig | undefined,
  call: unknown
): Promise<KbScope> {
  const invocation = isRecord(call) ? call : {}
  const location = isRecord(readField(invocation, 'location')) ? readField(invocation, 'location') : {}
  const locationRecord = isRecord(location) ? location : {}
  // Fail closed: only location.isDirect === true is a private chat. Missing/non-boolean is a group chat.
  const isDirect = readField(locationRecord, 'isDirect') === true
  const actor = readField(invocation, 'actor')
  const actorUser = isRecord(actor) ? readField(actor, 'user') : undefined
  const locationUser = readField(locationRecord, 'user')
  const user = stringField({ user: actorUser }, 'user') !== ''
    ? actorUser
    : isDirect
      ? locationUser
      : undefined
  const subject: Record<string, unknown> = { ...locationRecord, user }

  const level = isDirect || stringField({ user }, 'user') !== ''
    ? await readLevel(ctx, subject, readField(invocation, 'turn'))
    : 0
  const platform = stringField(locationRecord, 'platform')
  const guildId = stringField(locationRecord, 'guild')
  const channelId = stringField(locationRecord, 'channel')
  const userId = stringField({ user }, 'user')

  const settings = isRecord(config) ? config : {}
  const rules = rulesOf(config)
  const globalDefaultKb = stringField(settings, 'knowledgeBaseId') || undefined
  const publicKbs = normalizeSpec(readField(settings, 'publicKbs'))

  const matchContext: MatchContext = { isDirect, platform, guildId, userId, level }
  let best: ScopeRule | null = null
  let bestScore = -1
  for (const rule of rules) {
    const score = scoreRule(rule, matchContext)
    // Equal scores pick the later rule, allowing later rules to override earlier ones.
    if (score >= 0 && score >= bestScore) {
      best = rule
      bestScore = score
    }
  }

  if (level >= LEVEL_MAX) {
    const defaultKb = best !== null && typeof best.defaultKb === 'string' && best.defaultKb.trim() !== ''
      ? best.defaultKb
      : globalDefaultKb
    return {
      isDirect,
      platform,
      guildId,
      channelId,
      userId,
      level,
      isOwner: true,
      matchedRuleId: OWNER_SYSTEM_RULE_ID,
      defaultKb,
      readableKbs: [WILDCARD],
      writableKbs: [WILDCARD],
      manageableKbs: [WILDCARD]
    }
  }

  if (best !== null) {
    return {
      isDirect,
      platform,
      guildId,
      channelId,
      userId,
      level,
      isOwner: best.isOwner === true,
      matchedRuleId: typeof best.id === 'string' ? best.id : null,
      defaultKb: typeof best.defaultKb === 'string' ? best.defaultKb : globalDefaultKb,
      readableKbs: normalizeSpec(best.readableKbs ?? publicKbs),
      writableKbs: normalizeSpec(best.writableKbs ?? []),
      manageableKbs: normalizeSpec(best.manageableKbs ?? [])
    }
  }

  return {
    isDirect,
    platform,
    guildId,
    channelId,
    userId,
    level,
    isOwner: false,
    matchedRuleId: null,
    defaultKb: globalDefaultKb,
    readableKbs: publicKbs,
    writableKbs: [],
    manageableKbs: []
  }
}
