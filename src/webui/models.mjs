// ChatLuna → WeKnora 模型桥接。
//
// 不变量（改代码前必读）：
// - 模型清单只输出白名单字段；apiKey、$credential、token 从不出现在返回值里。
// - 明文密钥只在 importChatlunaModel 内存中物化一次，仅作为 POST body 的一部分
//   发给本机 WeKnora；返回值、日志、错误消息都不包含密钥（统一 redact + 200 字截断）。
// - 每个 WeKnora 请求都有超时；列表失败一律返回空数组，不向 WebUI 抛错。
// - 条目/路由/模型逐层做数量与长度上限，避免超大配置把响应撑爆。
// - 导入用 ChatLuna 的 provider 条目重建匹配，不信任调用方传来的 baseUrl/type。

const MODELS_MAX = 500
const ID_MAX = 200
const URL_MAX = 2048
const LABEL_MAX = 120
const NAME_MAX = 120
const CAPABILITIES_MAX = 32
const CAPABILITY_MAX = 64
const DIMENSION_MAX = 65536
const ROUTES_MAX = 64
const ROUTE_MODELS_MAX = 512
const MESSAGE_MAX = 200
const DEFAULT_TIMEOUT_MS = 15_000

const IMPORT_ROLES = new Set(['embedding', 'chat', 'vlm', 'rerank'])

export class ModelBridgeError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ModelBridgeError'
    this.code = code
  }
}

const clip = (text, max) => {
  const value = typeof text === 'string' ? text : ''
  return value.length <= max ? value : value.slice(0, max - 1) + '…'
}

const textOf = (value, max) => {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  return text === '' ? '' : clip(text, max)
}

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error ?? '')
}

/** 擦除密钥形态并截断到 200 字；secrets 为空时不额外替换。 */
export function sanitizeMessage(value, secrets = []) {
  let text = String(value ?? '')
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < 4) continue
    text = text.split(secret).join('[redacted]')
  }
  text = text.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-***')
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, 'Bearer ***')
  text = text.replace(
    /\b(api[_-]?key|token|secret|password|authorization|credential)\b\s*[:=]\s*['"]?[^\s'"]+/gi,
    '$1=[redacted]'
  )
  text = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
  return clip(text, MESSAGE_MAX)
}

function validateImportInput(input) {
  if (!isPlainObject(input)) {
    throw new ModelBridgeError('INVALID_ARGUMENT', '模型导入参数必须是对象')
  }
  if (typeof input.role !== 'string' || !IMPORT_ROLES.has(input.role)) {
    throw new ModelBridgeError('INVALID_ARGUMENT', 'role 必须是 embedding、chat、vlm 或 rerank')
  }
  const providerId = textOf(input.providerId, ID_MAX)
  const modelId = textOf(input.modelId, ID_MAX)
  if (providerId === '' || modelId === '') {
    throw new ModelBridgeError('INVALID_ARGUMENT', 'providerId 与 modelId 必须是非空字符串')
  }
  for (const [name, value] of [
    ['providerId', providerId],
    ['modelId', modelId]
  ]) {
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(value)) {
      throw new ModelBridgeError('INVALID_ARGUMENT', `${name} 含有非法控制字符`)
    }
  }
  return { role: input.role, providerId, modelId }
}

function capabilitiesOf(model) {
  if (!Array.isArray(model?.capabilities)) return []
  const out = []
  const seen = new Set()
  for (const raw of model.capabilities) {
    if (typeof raw !== 'string') continue
    const value = textOf(raw, CAPABILITY_MAX)
    if (value === '' || seen.has(value)) continue
    seen.add(value)
    out.push(value)
    if (out.length >= CAPABILITIES_MAX) break
  }
  return out
}

const VISION_CAPABILITIES = new Set(['vision', 'vlm'])

function normalizedCapabilities(capabilities) {
  const list = Array.isArray(capabilities) ? capabilities : []
  return list.map((item) => (typeof item === 'string' ? item.toLowerCase() : ''))
}

/**
 * ChatLuna 能力 → 复制角色。能力是叠加的，不能按「看到 vision 就是 VLM」一刀切：
 * - embed* → embedding
 * - rerank* → rerank
 * - 只有 draw（或 image* 且无 chat）→ 生图模型，不进知识库清单
 * - chat → 对话（KnowledgeQA）；同时有 vision 时附带 supportsVision
 * - 仅 vision/vlm 且无 chat/draw → 纯视觉（VLLM）
 */
export function modelTypeOf(capabilities) {
  const lower = normalizedCapabilities(capabilities)
  if (lower.some((item) => item.startsWith('embed'))) return 'embedding'
  if (lower.some((item) => item.startsWith('rerank'))) return 'rerank'
  const hasChat = lower.some((item) => item === 'chat' || item === 'knowledgeqa')
  const hasDraw = lower.some((item) => item === 'draw' || item.startsWith('image'))
  if (hasDraw && !hasChat) return null
  if (hasChat) return 'chat'
  if (lower.some((item) => VISION_CAPABILITIES.has(item))) return 'vlm'
  return null
}

/** 一个模型允许导入的角色；带视觉的对话模型可二选一。 */
export function modelRolesOf(capabilities) {
  const type = modelTypeOf(capabilities)
  if (type === null) return []
  const lower = normalizedCapabilities(capabilities)
  if (type === 'chat' && lower.some((item) => VISION_CAPABILITIES.has(item))) {
    return ['chat', 'vlm']
  }
  return [type]
}

export function modelSupportsVision(capabilities) {
  const lower = normalizedCapabilities(capabilities)
  return lower.some((item) => VISION_CAPABILITIES.has(item))
}

/** 复合路由把端点按协议拆分；按模型角色选择能用的 baseUrl。 */
export function routeBaseUrlOf(route, role = '') {
  if (route === null || typeof route !== 'object') return ''
  const candidates =
    role === 'rerank'
      ? [route.rerank, route.baseURL, route.baseUrl, route.chat, route.responses]
      : [route.baseURL, route.baseUrl, route.chat, route.responses]
  for (const candidate of candidates) {
    const value = textOf(candidate, URL_MAX)
    if (value !== '') return value.replace(/\/+$/, '')
  }
  return ''
}

/**
 * 从路由的 apiKey 池里选出该模型实际使用的一把 key。
 * ChatLuna 的 `route.apiKey` 可能是逗号/空白分隔的多把 key（splitApiKeys 去重保序），
 * `model.keys` 是这些 key 的下标数组；取第一个有效下标，否则回退第 0 把。
 */
function splitApiKeys(value) {
  if (typeof value !== 'string' || value === '') return []
  const keys = []
  const seen = new Set()
  for (const part of value.split(/[\s,]+/)) {
    if (part === '' || seen.has(part)) continue
    seen.add(part)
    keys.push(part)
  }
  return keys
}

export function selectRouteApiKey(routeApiKey, modelKeys) {
  const keys = splitApiKeys(routeApiKey)
  if (keys.length === 0) return ''
  const indexes = Array.isArray(modelKeys) ? modelKeys : []
  for (const index of indexes) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= keys.length) continue
    return keys[index]
  }
  return keys[0]
}

function protocolHintOf(route, baseUrl) {
  const pkg = textOf(route?.packageName, ID_MAX)
  if (baseUrl === '') return undefined
  if (pkg === '@ai-sdk/anthropic' && !/\/openai(?:\/|$)/i.test(baseUrl)) return 'anthropic'
  if (
    pkg === '@ai-sdk/google' &&
    /generativelanguage\.googleapis\.com/i.test(baseUrl) &&
    !/\/openai(?:\/|$)/i.test(baseUrl)
  ) {
    return 'google'
  }
  return undefined
}

function dimensionOf(model) {
  const raw = model?.embedding?.dimension ?? model?.dimension
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value <= 0 || value > DIMENSION_MAX) return null
  return value
}

function routesOf(entry) {
  const config = isPlainObject(entry?.config) ? entry.config : {}
  const routes = Array.isArray(config.routes) ? config.routes : []
  return routes.slice(0, ROUTES_MAX)
}

function modelsOf(route) {
  const models = Array.isArray(route?.models) ? route.models : []
  return models.slice(0, ROUTE_MODELS_MAX)
}

/**
 * 把 ChatLuna 配置条目摊平成模型卡片。只接受调用方传入的 entries 数组，
 * 便于单测；apply 侧传入 `ctx.chatluna_config.entries()`。
 */
export function collectChatlunaModels(entries) {
  const list = Array.isArray(entries) ? entries : []
  const out = []
  const seen = new Set()
  for (const entry of list) {
    if (!isPlainObject(entry) || entry.disabled === true) continue
    const providerId = textOf(entry.id, ID_MAX)
    if (providerId === '') continue
    for (const route of routesOf(entry)) {
      if (!isPlainObject(route)) continue
      const routeId = textOf(route.id, ID_MAX)
      for (const model of modelsOf(route)) {
        if (!isPlainObject(model)) continue
        const modelId = textOf(model.id, ID_MAX)
        if (modelId === '') continue
        const capabilities = capabilitiesOf(model)
        const type = modelTypeOf(capabilities)
        if (type === null) continue
        const key = `${providerId}\u0000${routeId}\u0000${modelId}\u0000${type}`
        if (seen.has(key)) continue
        seen.add(key)
        const baseUrl = routeBaseUrlOf(route, type)
        const supportsVision = modelSupportsVision(capabilities)
        const protocolHint = protocolHintOf(route, baseUrl)
        const card = {
          providerId,
          providerLabel:
            textOf(entry.label, LABEL_MAX) || textOf(route.displayName, LABEL_MAX) || providerId,
          routeId,
          modelId,
          type,
          baseUrl,
          dimension: dimensionOf(model),
          capabilities
        }
        if (supportsVision) card.supportsVision = true
        if (protocolHint !== undefined) card.protocolHint = protocolHint
        out.push(card)
        if (out.length >= MODELS_MAX) return out
      }
    }
  }
  return out
}

/** 重新枚举并找到唯一匹配；导入只使用服务端重新读取到的配置。 */
export function findChatlunaModel(entries, input) {
  const wanted = validateImportInput(input)
  const list = Array.isArray(entries) ? entries : []
  for (const entry of list) {
    if (!isPlainObject(entry) || entry.disabled === true) continue
    if (textOf(entry.id, ID_MAX) !== wanted.providerId) continue
    const routes = routesOf(entry)
    for (const route of routes) {
      if (!isPlainObject(route)) continue
      for (const model of modelsOf(route)) {
        if (!isPlainObject(model) || textOf(model.id, ID_MAX) !== wanted.modelId) continue
        const capabilities = capabilitiesOf(model)
        if (!modelRolesOf(capabilities).includes(wanted.role)) continue
        return {
          input: wanted,
          entry,
          route,
          model,
          type: wanted.role,
          baseUrl: routeBaseUrlOf(route, wanted.role),
          dimension: dimensionOf(model),
          supportsVision: modelSupportsVision(capabilities),
          protocolHint: protocolHintOf(route, routeBaseUrlOf(route, wanted.role)),
          displayName:
            textOf(model.displayName, NAME_MAX) ||
            textOf(model.name, NAME_MAX) ||
            textOf(model.id, NAME_MAX)
        }
      }
    }
  }
  return null
}

function parseList(body) {
  if (Array.isArray(body)) return body
  const data = body?.data
  if (Array.isArray(data)) return data
  if (Array.isArray(data?.items)) return data.items
  if (Array.isArray(data?.list)) return data.list
  if (Array.isArray(body?.items)) return body.items
  return []
}

function sessionTokenOf(login) {
  if (typeof login === 'string') return login.trim()
  if (!isPlainObject(login)) return ''
  const root = isPlainObject(login.data) ? login.data : login
  const token = root.token ?? login.token ?? root.access_token ?? login.access_token
  return typeof token === 'string' ? token.trim() : ''
}

/** POST body 构造单独导出，测试可以断言明文 key 只出现在 parameters.api_key。 */
export function buildModelCreateBody({
  role,
  baseUrl,
  apiKey,
  modelId,
  displayName,
  dimension,
  supportsVision = false,
  protocolHint = ''
}) {
  const embedding = role === 'embedding'
  const chat = role === 'chat'
  const rerank = role === 'rerank'
  const provider = rerank
    ? 'generic'
    : protocolHint === 'anthropic'
      ? 'anthropic'
      : protocolHint === 'google'
        ? 'gemini'
        : 'openai'
  const body = {
    name: textOf(modelId, ID_MAX),
    display_name: textOf(displayName, NAME_MAX) || textOf(modelId, ID_MAX),
    type: embedding ? 'Embedding' : chat ? 'KnowledgeQA' : rerank ? 'Rerank' : 'VLLM',
    source: 'remote',
    description: embedding
      ? '从 ChatLuna 复制的 Embedding 模型'
      : chat
        ? '从 ChatLuna 复制的对话模型'
        : rerank
          ? '从 ChatLuna 复制的 ReRank 模型'
          : '从 ChatLuna 复制的视觉模型',
    parameters: {
      base_url: textOf(baseUrl, URL_MAX),
      api_key: typeof apiKey === 'string' ? apiKey : '',
      interface_type: 'openai',
      provider
    }
  }
  if (embedding && Number.isSafeInteger(dimension) && dimension > 0) {
    body.parameters.embedding_parameters = { dimension }
  }
  if (supportsVision || role === 'vlm') body.parameters.supports_vision = true
  return body
}

/**
 * @param {{
 *   ctx?: object,
 *   baseUrl?: () => string,
 *   session?: () => unknown | Promise<unknown>,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   logger?: { warn?: Function, error?: Function },
 *   onChange?: () => void
 * }} options
 */
export function createModelBridge(options = {}) {
  const ctx = options.ctx
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const baseUrlOf =
    typeof options.baseUrl === 'function' ? options.baseUrl : () => String(options.baseUrl ?? '')
  const session = options.session
  const logger = options.logger ?? {}
  const onChange = typeof options.onChange === 'function' ? options.onChange : null
  const timeoutMs =
    Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
      ? Math.trunc(Number(options.timeoutMs))
      : DEFAULT_TIMEOUT_MS

  const entries = () => {
    try {
      const service = ctx?.chatluna_config
      const list = typeof service?.entries === 'function' ? service.entries() : []
      return Array.isArray(list) ? list : []
    } catch (error) {
      logger.warn?.(`models: cannot read ChatLuna config: ${sanitizeMessage(errorMessage(error))}`)
      return []
    }
  }

  const listChatlunaModels = async () => collectChatlunaModels(entries())

  const baseOf = () => {
    let raw = ''
    try {
      raw = String(baseUrlOf() ?? '').trim().replace(/\/+$/, '')
    } catch {
      raw = ''
    }
    if (!/^https?:\/\//i.test(raw)) {
      throw new ModelBridgeError('ENGINE_UNAVAILABLE', '知识库引擎尚未就绪')
    }
    return raw
  }

  const tokenOf = async () => {
    if (typeof session !== 'function') {
      throw new ModelBridgeError('MISSING_CREDENTIAL', '缺少 WeKnora 会话令牌')
    }
    let login
    try {
      login = await session()
    } catch (error) {
      throw new ModelBridgeError('MISSING_CREDENTIAL', sanitizeMessage(errorMessage(error)))
    }
    const token = sessionTokenOf(login)
    if (token === '') throw new ModelBridgeError('MISSING_CREDENTIAL', '无法获取 WeKnora 会话令牌')
    return token
  }

  const request = async (method, path, { token, body } = {}) => {
    const base = baseOf()
    const headers = { accept: 'application/json' }
    if (token) headers.authorization = `Bearer ${token}`
    if (body !== undefined) headers['content-type'] = 'application/json'
    const init = { method, headers }
    if (body !== undefined) init.body = JSON.stringify(body)
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      init.signal = AbortSignal.timeout(timeoutMs)
    }
    const res = await fetchImpl(`${base}${path}`, init)
    const text = await res.text()
    let json = null
    try {
      json = text === '' ? null : JSON.parse(text)
    } catch {
      json = null
    }
    return { res, json, text }
  }

  const materialize = (entry) => {
    const credentials = ctx?.chatluna_credentials
    if (typeof credentials?.withExecutionConfig !== 'function') return entry?.config
    return credentials.withExecutionConfig(entry.config, undefined, (config) => config)
  }

  const importChatlunaModel = async (input) => {
    const found = findChatlunaModel(entries(), input)
    if (found === null) {
      throw new ModelBridgeError('MODEL_NOT_FOUND', 'ChatLuna 中找不到该模型配置')
    }
    if (found.baseUrl === '') {
      throw new ModelBridgeError('MODEL_NOT_FOUND', '该模型路由缺少 baseURL，无法复制')
    }

    let materializedConfig
    try {
      materializedConfig = materialize(found.entry)
    } catch (error) {
      throw new ModelBridgeError(
        'MISSING_CREDENTIAL',
        sanitizeMessage(`无法解析模型凭据：${errorMessage(error)}`)
      )
    }
    const routes = Array.isArray(materializedConfig?.routes) ? materializedConfig.routes : []
    const originalRoutes = Array.isArray(found.entry?.config?.routes) ? found.entry.config.routes : []
    const index = originalRoutes.indexOf(found.route)
    const materializedRoute =
      (index >= 0 ? routes[index] : undefined) ??
      routes.find((route) => isPlainObject(route) && route.id === found.route.id)
    const keyPool = textOf(materializedRoute?.apiKey, 8192)
    const apiKey = selectRouteApiKey(keyPool, found.model?.keys)
    if (apiKey === '') {
      throw new ModelBridgeError('MISSING_CREDENTIAL', '该模型配置缺少可用的 API Key')
    }

    const token = await tokenOf()
    // 密钥只进这一次请求体；错误按整池、单 key 与 token 一起擦除。
    const secrets = [keyPool, ...splitApiKeys(keyPool), apiKey, token]
    const body = buildModelCreateBody({
      role: found.type,
      baseUrl: found.baseUrl,
      apiKey,
      modelId: found.input.modelId,
      displayName: found.displayName,
      dimension: found.dimension,
      supportsVision: found.supportsVision,
      protocolHint: found.protocolHint
    })

    let response
    try {
      response = await request('POST', '/api/v1/models', { token, body })
    } catch (error) {
      throw new ModelBridgeError(
        'IMPORT_FAILED',
        sanitizeMessage(`复制模型失败：${errorMessage(error)}`, secrets)
      )
    }
    if (!response.res.ok) {
      const code =
        response.res.status === 409 ? 'CONFLICT' : response.res.status >= 500 ? 'IMPORT_FAILED' : 'INVALID_ARGUMENT'
      throw new ModelBridgeError(
        code,
        sanitizeMessage(`复制模型失败：HTTP ${response.res.status} ${clip(response.text, 160)}`, secrets)
      )
    }
    const payload = response.json?.data ?? response.json ?? {}
    const id = payload?.id ?? payload?.model_id ?? response.json?.id
    if (id === undefined || id === null || String(id).trim() === '') {
      throw new ModelBridgeError('IMPORT_FAILED', '复制模型失败：WeKnora 未返回模型 id')
    }
    const declaredDimension = Number(payload?.parameters?.embedding_parameters?.dimension ?? payload?.dimension)
    const result = {
      ok: true,
      modelId: clip(String(id).trim(), ID_MAX),
      name: body.display_name,
      type: found.type,
      dimension:
        Number.isSafeInteger(declaredDimension) && declaredDimension > 0
          ? declaredDimension
          : found.dimension
    }
    if (found.supportsVision === true) result.supportsVision = true
    if (onChange !== null) {
      try {
        onChange()
      } catch {
        // 状态广播失败不影响导入结果。
      }
    }
    return result
  }

  const listWeKnoraModels = async () => {
    let token
    let base
    try {
      base = baseOf()
      token = await tokenOf()
    } catch {
      return []
    }
    try {
      const { res, json } = await request('GET', '/api/v1/models', { token })
      if (!res.ok) return []
      const out = []
      for (const raw of parseList(json)) {
        if (!isPlainObject(raw)) continue
        const id = textOf(raw.id, ID_MAX)
        if (id === '') continue
        const item = { id }
        const name = textOf(raw.name, NAME_MAX)
        if (name !== '') item.name = name
        const type = textOf(raw.type, CAPABILITY_MAX)
        if (type !== '') item.type = type
        const source = textOf(raw.source, CAPABILITY_MAX)
        if (source !== '') item.source = source
        const status = textOf(raw.status, CAPABILITY_MAX)
        if (status !== '') item.status = status
        if (typeof raw.is_default === 'boolean') item.is_default = raw.is_default
        out.push(item)
        if (out.length >= MODELS_MAX) break
      }
      return out
    } catch (error) {
      logger.warn?.(`models: cannot list WeKnora models: ${sanitizeMessage(errorMessage(error), [token])}`)
      return []
    }
  }

  return { listChatlunaModels, importChatlunaModel, listWeKnoraModels }
}
