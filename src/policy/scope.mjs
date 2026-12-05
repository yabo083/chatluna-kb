// 路由级知识库作用域解析（设计文档 §4.3）。
//
// 单一真源：一条最佳匹配规则决定 readable/writable/manageable，绝不合并多条规则。
// 规则缺省字段回退全局默认；无规则命中时回退开箱安全默认（主人私聊全权，其余只读公开库）。
// 本模块不做 I/O 之外的副作用，也不缓存任何调用主体。

export const WILDCARD = '*'

/**
 * 归一化知识库 spec：字符串或数组 → 去空、去重、保留 '*'.
 * @param {unknown} value
 * @returns {string[]}
 */
export function normalizeSpec(value) {
  if (value === undefined || value === null) return []
  const list = Array.isArray(value) ? value : [value]
  const out = []
  const seen = new Set()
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

/**
 * spec 是否包含某知识库（按 id 或名称，大小写不敏感）；'*' 全命中。
 * @param {unknown} spec
 * @param {{ id?: unknown, name?: unknown }} kb
 * @returns {boolean}
 */
export function specIncludes(spec, kb) {
  if (kb === null || typeof kb !== 'object') return false
  const list = normalizeSpec(spec)
  if (list.length === 0) return false
  const id = String(kb.id ?? '').trim().toLowerCase()
  const name = String(kb.name ?? '').trim().toLowerCase()
  if (id === '' && name === '') return false
  for (const entry of list) {
    if (entry === WILDCARD) return true
    const value = entry.toLowerCase()
    if (value === id || value === name) return true
  }
  return false
}

const LEVEL_MIN = 0
const LEVEL_MAX = 5

function clampLevel(value) {
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) return 0
  if (number < LEVEL_MIN) return LEVEL_MIN
  if (number > LEVEL_MAX) return LEVEL_MAX
  return number
}

function textOf(value) {
  if (value === undefined || value === null) return ''
  return String(value).trim()
}

function sameText(a, b) {
  const left = textOf(a).toLowerCase()
  const right = textOf(b).toLowerCase()
  return left !== '' && right !== '' && left === right
}

/**
 * 匹配单条规则；返回分数或 -1（不命中）。
 * 分数：userId +16、guildId +8、platform +4、非 all scene +2、minLevel>0 +1。
 */
function scoreRule(rule, ctx) {
  if (rule === null || typeof rule !== 'object') return -1
  const match = rule.match && typeof rule.match === 'object' ? rule.match : {}
  const scene = typeof match.scene === 'string' ? match.scene : 'all'
  const currentScene = ctx.isDirect ? 'direct' : 'group'
  if (scene !== 'all' && scene !== currentScene) return -1

  if (match.platform !== undefined) {
    if (!sameText(match.platform, ctx.platform)) return -1
  }
  if (match.guildId !== undefined) {
    if (!sameText(match.guildId, ctx.guildId)) return -1
  }
  if (match.userId !== undefined) {
    if (!sameText(match.userId, ctx.userId)) return -1
  }
  if (match.minLevel !== undefined) {
    const minLevel = Number(match.minLevel)
    if (!Number.isFinite(minLevel) || ctx.level < minLevel) return -1
  }

  let score = 0
  if (match.userId !== undefined) score += 16
  if (match.guildId !== undefined) score += 8
  if (match.platform !== undefined) score += 4
  if (scene !== 'all') score += 2
  if (match.minLevel !== undefined && Number(match.minLevel) > 0) score += 1
  return score
}

async function readLevel(ctx, subject, call) {
  const permissions = ctx?.permissions
  if (!permissions || typeof permissions.levelOf !== 'function') return 0
  try {
    return clampLevel(await permissions.levelOf(subject, undefined, call?.turn))
  } catch {
    return 0
  }
}

/**
 * 解析当前调用的知识库作用域。
 * @param {any} ctx ChatLuna 插件上下文（需要可选的 ctx.permissions.levelOf）
 * @param {any} config 插件配置（rules / knowledgeBaseId / publicKbs）
 * @param {any} call 工具调用上下文（call.location / call.actor / call.turn）
 * @returns {Promise<{
 *   isDirect: boolean, platform: any, guildId: any, channelId: any, userId: any,
 *   level: number, isOwner: boolean, matchedRuleId: string | null,
 *   defaultKb: any, readableKbs: string[], writableKbs: string[], manageableKbs: string[]
 * }>}
 */
export async function resolveScope(ctx, config, call) {
  const invocation = call && typeof call === 'object' ? call : {}
  const location = invocation.location && typeof invocation.location === 'object' ? invocation.location : {}
  // 失败即关闭：只有 location.isDirect === true 才算私聊。缺失/非布尔一律按群聊处理，
  // 否则任何忘记标注 isDirect 的群消息都会意外拿到主人私聊的全权。
  const isDirect = location.isDirect === true
  // 调用主体只认 actor.user；location.user 仅在已确认的私聊上下文中兜底。
  // 群聊里没有 actor 时绝不能把 location.user（可能是频道/成员占位）当成调用者。
  const actorUser = invocation.actor !== null && typeof invocation.actor === 'object' ? invocation.actor.user : undefined
  const user = textOf(actorUser) !== '' ? actorUser : isDirect ? location.user : undefined
  const subject = { ...location, user }

  // 群聊没有可识别主体就没有权限等级，也不向权限服务发问；私聊仍可交给权限服务按会话判定。
  const level = isDirect || textOf(subject.user) !== '' ? await readLevel(ctx, subject, invocation) : 0
  const platform = location.platform
  const guildId = location.guild
  const channelId = location.channel
  const userId = subject.user

  const settings = config && typeof config === 'object' ? config : {}
  const rules = Array.isArray(settings.rules) ? settings.rules : []
  const globalDefaultKb = settings.knowledgeBaseId ?? null
  const publicKbs = normalizeSpec(settings.publicKbs)

  const matchContext = { isDirect, platform, guildId, userId, level }

  let best = null
  let bestScore = -1
  for (const rule of rules) {
    const score = scoreRule(rule, matchContext)
    // 同分取靠后的一条：使用 >= 允许后置规则覆盖。
    if (score >= 0 && score >= bestScore) {
      best = rule
      bestScore = score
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
      matchedRuleId: best.id ?? null,
      defaultKb: best.defaultKb ?? globalDefaultKb,
      readableKbs: normalizeSpec(best.readableKbs ?? publicKbs),
      writableKbs: normalizeSpec(best.writableKbs ?? []),
      manageableKbs: normalizeSpec(best.manageableKbs ?? [])
    }
  }

  if (isDirect && level >= LEVEL_MAX) {
    return {
      isDirect,
      platform,
      guildId,
      channelId,
      userId,
      level,
      isOwner: true,
      matchedRuleId: null,
      defaultKb: globalDefaultKb,
      readableKbs: [WILDCARD],
      writableKbs: [WILDCARD],
      manageableKbs: [WILDCARD]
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
