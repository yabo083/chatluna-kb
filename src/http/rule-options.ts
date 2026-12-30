/**
 * Bounded, read-only option catalog for the routing-rule editor.
 *
 * Adapter probes, routing peers and the KB catalog are external data, so every
 * probe degrades to an empty list and the pure projector bounds every field
 * and list before values leave this module.
 */

import { getContextService } from './route-acl.ts'
import { isRecord, readField } from '../infra/unknown.ts'

export interface KbRuleOptionPeer {
  platform: string
  id: string
  name?: string
}

export interface KbRuleOptionKb {
  id: string
  name: string
}

export interface KbRuleOptions {
  platforms: string[]
  guilds: KbRuleOptionPeer[]
  users: KbRuleOptionPeer[]
  kbs: KbRuleOptionKb[]
}

const MAX_BOTS = 20
const MAX_BOT_SCAN = 100
const MAX_OPTIONS = 200
const MAX_SCAN = MAX_OPTIONS * 2
const MAX_TEXT = 160
const MAX_PLATFORM = 80
const PROBE_TIMEOUT_MS = 1500

const PEER_ID_KEYS: readonly string[] = ['id', 'guildId', 'userId']
const PEER_NAME_KEYS: readonly string[] = ['name', 'nick', 'username']
const CONTROL_CHARS = /[\u0000-\u001f\u007f]+/gu

function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string' && typeof value !== 'number') return ''
  const text = String(value).replace(CONTROL_CHARS, ' ').trim()
  return text === '' ? '' : text.slice(0, max)
}

function projectPlatforms(value: unknown): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of boundedScan(value)) {
    const platform = cleanText(raw, MAX_PLATFORM)
    if (platform === '' || seen.has(platform)) continue
    seen.add(platform)
    out.push(platform)
    if (out.length >= MAX_OPTIONS) break
  }
  return out
}

function projectPeers(value: unknown): KbRuleOptionPeer[] {
  const out: KbRuleOptionPeer[] = []
  const seen = new Set<string>()
  for (const raw of boundedScan(value)) {
    if (!isRecord(raw)) continue
    const id = cleanText(readField(raw, 'id'), MAX_TEXT)
    if (id === '') continue
    const platform = cleanText(readField(raw, 'platform'), MAX_PLATFORM)
    const key = `${platform}\u0000${id}`
    if (seen.has(key)) continue
    seen.add(key)
    const name = cleanText(readField(raw, 'name'), MAX_TEXT)
    out.push({
      platform,
      id,
      ...(name === '' ? {} : { name })
    })
    if (out.length >= MAX_OPTIONS) break
  }
  return out
}

function projectKbs(value: unknown): KbRuleOptionKb[] {
  const out: KbRuleOptionKb[] = []
  const seen = new Set<string>()
  for (const raw of boundedScan(value)) {
    if (!isRecord(raw)) continue
    const id = cleanText(readField(raw, 'id'), MAX_TEXT)
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    const name = cleanText(readField(raw, 'name'), MAX_TEXT)
    out.push({ id, name: name === '' ? id : name })
    if (out.length >= MAX_OPTIONS) break
  }
  return out
}

function boundedScan(value: unknown): unknown[] {
  return Array.isArray(value) ? value.slice(0, MAX_SCAN) : []
}

/** Pure projection: clean, trim, clamp, dedupe and cap every option list. Never throws. */
export function projectRuleOptions(input: unknown): KbRuleOptions {
  const source = isRecord(input) ? input : {}
  return {
    platforms: projectPlatforms(readField(source, 'platforms')),
    guilds: projectPeers(readField(source, 'guilds')),
    users: projectPeers(readField(source, 'users')),
    kbs: projectKbs(readField(source, 'kbs'))
  }
}

function iterableValues(value: unknown, limit: number): unknown[] {
  if (typeof value !== 'object' || value === null) return []
  if (Array.isArray(value)) return value.slice(0, limit)
  const iteratorFn: unknown = Reflect.get(value, Symbol.iterator)
  if (typeof iteratorFn !== 'function') return []
  const out: unknown[] = []
  try {
    const iterator: unknown = Reflect.apply(iteratorFn, value, [])
    if (typeof iterator !== 'object' || iterator === null) return out
    const next: unknown = Reflect.get(iterator, 'next')
    if (typeof next !== 'function') return out
    while (out.length < limit) {
      const step: unknown = Reflect.apply(next, iterator, [])
      if (typeof step !== 'object' || step === null) break
      if (Reflect.get(step, 'done') === true) break
      out.push(Reflect.get(step, 'value'))
    }
  } catch {
    return out
  }
  return out
}

function liveBots(ctx: unknown): unknown[] {
  const satori = getContextService(ctx, 'satori')
  const list = readField(satori, 'bots') ?? readField(ctx, 'bots')
  return iterableValues(list, MAX_BOT_SCAN)
    .filter((bot) => readField(bot, 'hidden') !== true)
    .slice(0, MAX_BOTS)
}

function botPlatform(bot: unknown): string {
  const direct = cleanText(readField(bot, 'platform'), MAX_PLATFORM)
  if (direct !== '') return direct
  return cleanText(readField(readField(bot, 'adapter'), 'platform'), MAX_PLATFORM)
}

function fieldText(record: unknown, keys: readonly string[], max: number): string {
  for (const key of keys) {
    const value = readField(record, key)
    if (value === undefined || value === null) continue
    const text = cleanText(value, max)
    if (text !== '') return text
  }
  return ''
}

function rowsOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  const data = readField(value, 'data')
  return Array.isArray(data) ? data : []
}

function callBounded(
  target: unknown,
  fn: unknown,
  args: readonly unknown[],
  timeoutMs: number
): Promise<unknown> {
  if (typeof fn !== 'function') return Promise.resolve(undefined)
  const { promise, resolve } = Promise.withResolvers<unknown>()
  let settled = false
  const finish = (value: unknown): void => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    resolve(value)
  }
  const timer = setTimeout(() => finish(undefined), timeoutMs)
  let result: unknown
  try {
    result = Reflect.apply(fn, target, [...args])
  } catch {
    finish(undefined)
    return promise
  }
  Promise.resolve(result).then(finish, () => finish(undefined))
  return promise
}

async function probeBotPeers(bot: unknown, method: string): Promise<unknown[]> {
  const fn = readField(bot, method)
  if (typeof fn !== 'function') return []
  const result = await callBounded(bot, fn, [], PROBE_TIMEOUT_MS)
  const platform = botPlatform(bot)
  const out: unknown[] = []
  for (const row of rowsOf(result).slice(0, MAX_OPTIONS)) {
    const id = fieldText(row, PEER_ID_KEYS, MAX_TEXT)
    if (id === '') continue
    const name = fieldText(row, PEER_NAME_KEYS, MAX_TEXT)
    out.push({ platform, id, ...(name === '' ? {} : { name }) })
    if (out.length >= MAX_OPTIONS) break
  }
  return out
}

async function collectBotPeers(bots: readonly unknown[], method: string): Promise<unknown[]> {
  const lists = await Promise.all(bots.map((bot) => probeBotPeers(bot, method)))
  const out: unknown[] = []
  for (const list of lists) {
    for (const row of list) {
      if (out.length >= MAX_OPTIONS) return out
      out.push(row)
    }
  }
  return out
}

async function collectPeerSearch(ctx: unknown, kind: string): Promise<unknown[]> {
  const routing = getContextService(ctx, 'chatluna:routing')
  const peers = readField(routing, 'peers')
  const search = readField(peers, 'search')
  if (typeof search !== 'function') return []
  const result = await callBounded(peers, search, [{ kind, limit: MAX_OPTIONS }], PROBE_TIMEOUT_MS)
  const out: unknown[] = []
  for (const row of rowsOf(result).slice(0, MAX_OPTIONS)) {
    if (!isRecord(row)) continue
    const id = fieldText(row, PEER_ID_KEYS, MAX_TEXT)
    if (id === '') continue
    const platform = cleanText(readField(row, 'platform'), MAX_PLATFORM)
    const name = fieldText(row, PEER_NAME_KEYS, MAX_TEXT)
    out.push({ platform, id, ...(name === '' ? {} : { name }) })
  }
  return out
}

function mergePeers(base: readonly unknown[], extra: readonly unknown[]): unknown[] {
  const out: unknown[] = []
  const seen = new Set<string>()
  for (const row of [...base, ...extra]) {
    const platform = cleanText(readField(row, 'platform'), MAX_PLATFORM)
    const id = cleanText(readField(row, 'id'), MAX_TEXT)
    if (id === '') continue
    const key = `${platform}\u0000${id}`
    if (seen.has(key)) continue
    seen.add(key)
    const name = cleanText(readField(row, 'name'), MAX_TEXT)
    out.push({ platform, id, ...(name === '' ? {} : { name }) })
    if (out.length >= MAX_OPTIONS) break
  }
  return out
}

/**
 * Collect selectable platforms, guilds, users and KBs for the rule editor.
 * Adapter probes run concurrently and are each raced against a 1.5s timeout, so
 * total latency stays bounded regardless of bot count or slow adapters.
 */
export async function collectRuleOptions(ctx: unknown, kbs?: unknown): Promise<KbRuleOptions> {
  try {
    const bots = liveBots(ctx)
    const platforms: unknown[] = []
    for (const bot of bots) {
      const platform = botPlatform(bot)
      if (platform !== '') platforms.push(platform)
    }
    const [botGuilds, botUsers, guildPeers, userPeers] = await Promise.all([
      collectBotPeers(bots, 'getGuildList'),
      collectBotPeers(bots, 'getFriendList'),
      collectPeerSearch(ctx, 'guild'),
      collectPeerSearch(ctx, 'user')
    ])
    const guilds = mergePeers(botGuilds, guildPeers)
    const users = mergePeers(botUsers, userPeers)
    for (const peer of [...guilds, ...users]) {
      const platform = cleanText(readField(peer, 'platform'), MAX_PLATFORM)
      if (platform !== '') platforms.push(platform)
    }
    return projectRuleOptions({ platforms, guilds, users, kbs })
  } catch {
    return projectRuleOptions({ kbs })
  }
}
