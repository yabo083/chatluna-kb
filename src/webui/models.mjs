import { readFile, writeFile } from 'node:fs/promises'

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
const SYNC_MAX_ITEMS = 32
const SYNC_CONCURRENCY = 3

const IMPORT_ROLES = new Set(['embedding', 'chat', 'vlm', 'rerank'])

// ChatLuna 角色 → WeKnora 模型类型。同步时用它与已有模型做幂等匹配。
const WEKNORA_TYPE_BY_ROLE = Object.freeze({
  embedding: 'Embedding',
  chat: 'KnowledgeQA',
  vlm: 'VLLM',
  rerank: 'Rerank'
})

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
          capabilities,
          contextWindow: safePositiveInt(model?.contextWindow),
          maxOutputTokens: safePositiveInt(model?.maxOutputTokens),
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

// ---- 批量同步 -------------------------------------------------------------

/** 归一化 baseUrl 用于幂等匹配：去首尾空白、去尾部斜杠、统一小写。 */
export function normalizeModelBaseUrl(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') return ''
  return text.replace(/\/+$/, '').toLowerCase()
}

/** ChatLuna 角色 → WeKnora 模型类型；未知角色返回空串。 */
export function weknoraTypeForRole(role) {
  return WEKNORA_TYPE_BY_ROLE[role] ?? ''
}

function validateSyncInput(input) {
  if (!isPlainObject(input)) {
    throw new ModelBridgeError('INVALID_ARGUMENT', '批量同步参数必须是对象')
  }
  const raw = input.items
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ModelBridgeError('INVALID_ARGUMENT', 'items 必须是非空数组')
  }
  if (raw.length > SYNC_MAX_ITEMS) {
    throw new ModelBridgeError('INVALID_ARGUMENT', `items 不能超过 ${SYNC_MAX_ITEMS} 条`)
  }
  const items = []
  const seen = new Set()
  for (let index = 0; index < raw.length; index += 1) {
    let parsed
    try {
      parsed = validateImportInput(raw[index])
    } catch (error) {
      throw new ModelBridgeError(
        'INVALID_ARGUMENT',
        `items[${index}]：${errorMessage(error) || '参数无效'}`
      )
    }
    const key = `${parsed.providerId}\u0000${parsed.modelId}\u0000${parsed.role}`
    if (seen.has(key)) continue
    seen.add(key)
    items.push(parsed)
  }
  return { items, bindDefaultKb: input.bindDefaultKb === true }
}

function existingModelKey(modelId, baseUrl, type) {
  return [
    typeof modelId === 'string' ? modelId.trim() : '',
    normalizeModelBaseUrl(baseUrl),
    typeof type === 'string' ? type.toLowerCase() : ''
  ].join('\u0000')
}

/** 把 WeKnora 模型列表摊平成匹配索引；`name` 是导入时写下的模型 id。 */
function toExistingModelIndex(list) {
  const source = Array.isArray(list) ? list : Array.isArray(list?.models) ? list.models : []
  const index = new Map()
  for (const raw of source) {
    if (!isPlainObject(raw)) continue
    const modelId = textOf(raw.modelId ?? raw.name, ID_MAX)
    if (modelId === '') continue
    const id = textOf(raw.id, ID_MAX) || modelId
    const key = existingModelKey(modelId, raw.baseUrl ?? raw.base_url, raw.type)
    if (!index.has(key)) index.set(key, { id })
  }
  return index
}

function failedSyncResult(item, error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  const reason = sanitizeMessage(
    errorMessage(error) || (code !== '' ? `${code}：模型同步失败` : '模型同步失败')
  )
  return {
    providerId: item.providerId,
    modelId: item.modelId,
    role: item.role,
    status: 'failed',
    reason
  }
}

/** 同 key 的导入串行化，避免两个不同 provider 的相同模型并发重复创建。 */
function keyedLock() {
  const chains = new Map()
  return (key, run) => {
    const previous = chains.get(key) ?? Promise.resolve()
    const next = previous.then(run, run)
    chains.set(
      key,
      next.then(
        () => undefined,
        () => undefined
      )
    )
    return next
  }
}

/**
 * 批量同步 ChatLuna 模型到 WeKnora。
 *
 * 输入 `{ items: [{ providerId, modelId, role }], bindDefaultKb?: true }`：
 * - items 非空且 <= 32 条，按 (providerId, modelId, role) 去重；
 * - 先读取 WeKnora 已有模型，按 `modelId + 归一化 baseUrl + 目标类型` 幂等跳过；
 * - 单项导入失败不中断整批，并发度 <= 3；
 * - bindDefaultKb 为 true 时，把成功/复用的 embedding 模型绑定到默认知识库，
 *   并尝试回写 bootstrap.json。
 *
 * `options` 依赖注入（均由 createModelBridge 提供）：
 * - importChatlunaModel(input) 必填，返回值至少含 `modelId`；
 * - listWeKnoraModels() 可选，返回 WeKnora 模型数组；
 * - findModel(input) 可选，默认用 options.entries + findChatlunaModel；
 * - bindKb：{ getDefaultKb, bindEmbedding, persistEmbedding }，默认知识库绑定钩子。
 *
 * @returns {Promise<{total: number, imported: number, skipped: number, failed: number,
 *   boundEmbeddingModelId: string|null,
 *   results: Array<{providerId: string, modelId: string, role: string, status: string,
 *     createdModelId?: string, reason?: string}>,
 *   bindWarning?: string}>}
 */
export async function syncChatlunaModels(input, options = {}) {
  const { items, bindDefaultKb } = validateSyncInput(input)
  const importChatlunaModel = options.importChatlunaModel
  if (typeof importChatlunaModel !== 'function') {
    throw new ModelBridgeError('INVALID_ARGUMENT', '缺少模型导入实现')
  }
  const listWeKnoraModels =
    typeof options.listWeKnoraModels === 'function' ? options.listWeKnoraModels : null
  const resolveModel =
    typeof options.findModel === 'function'
      ? options.findModel
      : (item) => findChatlunaModel(Array.isArray(options.entries) ? options.entries : [], item)

  let existing = new Map()
  if (listWeKnoraModels !== null) {
    try {
      existing = toExistingModelIndex(await listWeKnoraModels())
    } catch (error) {
      // 列表失败不阻断同步：按“无已有模型”继续，最坏由 WeKnora 侧冲突兜底。
      options.logger?.warn?.(`models: cannot list WeKnora models for sync: ${sanitizeMessage(errorMessage(error))}`)
      existing = new Map()
    }
  }

  const withKeyLock = keyedLock()
  const processItem = async (item) => {
    let found
    try {
      found = resolveModel(item)
    } catch (error) {
      return failedSyncResult(item, error)
    }
    if (found === null || found === undefined) {
      return failedSyncResult(
        item,
        new ModelBridgeError('MODEL_NOT_FOUND', 'ChatLuna 中找不到该模型配置')
      )
    }
    const targetType = weknoraTypeForRole(item.role)
    const displayName = textOf(found.displayName, NAME_MAX) || item.modelId
    const key = existingModelKey(item.modelId, found.baseUrl ?? '', targetType)
    return withKeyLock(key, async () => {
      const hit = existing.get(key)
      if (hit !== undefined) {
        return {
          providerId: item.providerId,
          modelId: item.modelId,
          role: item.role,
          status: 'skipped',
          createdModelId: hit.id,
          name: displayName,
          reason: '知识库已存在相同模型'
        }
      }
      try {
        const result = await importChatlunaModel(item)
        const createdModelId = textOf(result?.modelId ?? result?.id, ID_MAX)
        if (createdModelId === '') {
          throw new ModelBridgeError('IMPORT_FAILED', '模型同步失败：未返回模型 id')
        }
        existing.set(key, { id: createdModelId })
        return {
          providerId: item.providerId,
          modelId: item.modelId,
          role: item.role,
          status: 'imported',
          createdModelId,
          name: displayName
        }
      } catch (error) {
        return failedSyncResult(item, error)
      }
    })
  }

  const results = new Array(items.length)
  let cursor = 0
  const worker = async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      results[index] = await processItem(items[index])
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(SYNC_CONCURRENCY, items.length) }, () => worker())
  )

  let imported = 0
  let skipped = 0
  let failed = 0
  for (const result of results) {
    if (result.status === 'imported') imported += 1
    else if (result.status === 'skipped') skipped += 1
    else failed += 1
  }

  let boundEmbeddingModelId = null
  let boundEmbeddingModelName = ''
  let boundSummaryModelId = null
  let boundSummaryModelName = ''
  let boundVlmModelId = null
  let boundVlmModelName = ''
  let bindWarning
  if (bindDefaultKb) {
    const embedding = results.find(
      (result) =>
        result.role === 'embedding' &&
        typeof result.createdModelId === 'string' &&
        result.createdModelId !== ''
    )
    const chatModel = results.find(
      (result) =>
        (result.role === 'chat' || result.role === 'vlm') &&
        typeof result.createdModelId === 'string' &&
        result.createdModelId !== ''
    )
    const vlmModel = results.find(
      (result) =>
        result.role === 'vlm' &&
        typeof result.createdModelId === 'string' &&
        result.createdModelId !== ''
    )
    // skipped 结果同时带 createdModelId；失败结果不带，因此只需看 createdModelId。
    const bind = options.bindKb
    if (bind === null || typeof bind !== 'object' || typeof bind.getDefaultKb !== 'function') {
      if (embedding !== undefined) bindWarning = '未配置默认知识库绑定能力，未绑定 Embedding 模型'
    } else {
      try {
        const kb = await bind.getDefaultKb()
        const kbId = textOf(kb?.id, ID_MAX)
        if (kbId === '') {
          if (embedding !== undefined) bindWarning = '没有可绑定的默认知识库'
        } else {
          const bound = textOf(kb?.embeddingModelId ?? kb?.embedding_model_id, ID_MAX)
          const boundSummary = textOf(kb?.summaryModelId ?? kb?.summary_model_id, ID_MAX)
          const boundVlm = textOf(kb?.vlmModelId, ID_MAX)
          const summaryId =
            boundSummary === '' && chatModel !== undefined
              ? textOf(chatModel.createdModelId, ID_MAX)
              : ''
          const vlmId =
            (kb?.vlmEnabled === true && boundVlm !== '') || vlmModel === undefined
              ? ''
              : textOf(vlmModel.createdModelId, ID_MAX)
          const embeddingId = embedding !== undefined ? textOf(embedding.createdModelId, ID_MAX) : bound
          if ((bound === '' || summaryId !== '' || vlmId !== '') && embeddingId === '') {
            bindWarning = '默认知识库尚未绑定 Embedding，无法绑定模型'
          } else if (embeddingId !== '' && (bound === '' || summaryId !== '' || vlmId !== '')) {
            const update =
              typeof bind.bindEmbedding === 'function'
                ? await bind.bindEmbedding(kbId, embeddingId, summaryId, vlmId)
                : { ok: true }
            if (update !== null && typeof update === 'object' && update.ok === false) {
              bindWarning = sanitizeMessage(update.reason ?? '绑定默认知识库失败')
            } else {
              if (bound === '' && embedding !== undefined) {
                boundEmbeddingModelId = embedding.createdModelId
                boundEmbeddingModelName = textOf(embedding.name, NAME_MAX) || embedding.modelId
              }
              if (summaryId !== '') {
                boundSummaryModelId = summaryId
                boundSummaryModelName = textOf(chatModel.name, NAME_MAX) || chatModel.modelId
              }
              if (vlmId !== '') {
                boundVlmModelId = vlmId
                boundVlmModelName = textOf(vlmModel.name, NAME_MAX) || vlmModel.modelId
              }
              if (bound === '' && embedding !== undefined && typeof bind.persistEmbedding === 'function') {
                const saved = await bind.persistEmbedding(boundEmbeddingModelId)
                if (saved !== null && typeof saved === 'object' && saved.ok === false) {
                  bindWarning = sanitizeMessage(saved.reason ?? 'bootstrap.json 未更新')
                }
              }
            }
          }
        }
      } catch (error) {
        bindWarning = sanitizeMessage(
          `绑定默认知识库失败：${errorMessage(error) || '未知错误'}`
        )
      }
    }
  }

  const result = {
    total: items.length,
    imported,
    skipped,
    failed,
    boundEmbeddingModelId,
    boundEmbeddingModelName,
    boundSummaryModelId,
    boundSummaryModelName,
    boundVlmModelId,
    boundVlmModelName,
    results
  }
  if (bindWarning !== undefined) result.bindWarning = bindWarning
  return result
}

/** 正整数读取；超出安全范围/非正数返回 null，避免把脏配置写进引擎。 */
function safePositiveInt(value) {
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

/** ChatLuna 能力 → WeKnora spec.input 白名单。 */
function modelInputs(capabilities) {
  const lower = (Array.isArray(capabilities) ? capabilities : [])
    .map((item) => (typeof item === 'string' ? item.toLowerCase() : ''))
  const inputs = ['text']
  if (lower.some((item) => item === 'vision' || item === 'vlm')) inputs.push('image')
  if (lower.some((item) => item === 'audio' || item === 'listen')) inputs.push('audio')
  return inputs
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
  protocolHint = '',
  capabilities = [],
  contextWindow = null,
  maxOutputTokens = null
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
      ? '从 ChatLuna 同步的 Embedding 模型'
      : chat
        ? '从 ChatLuna 同步的对话模型'
        : rerank
          ? '从 ChatLuna 同步的 ReRank 模型'
          : '从 ChatLuna 同步的视觉模型',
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
  // 保留 ChatLuna 的能力元数据：WeKnora 模型响应从 parameters.spec 重建
  // input/context_window/max_output_tokens/reasoning，否则导入后能力全丢。
  const ctxWindow = safePositiveInt(contextWindow)
  const outputTokens = safePositiveInt(maxOutputTokens)
  if (ctxWindow !== null) {
    body.parameters.context_window = ctxWindow
    body.parameters.spec = { ...(body.parameters.spec ?? {}), context_window: ctxWindow }
  }
  if (outputTokens !== null) {
    body.parameters.max_output_tokens = outputTokens
    body.parameters.spec = { ...(body.parameters.spec ?? {}), max_output_tokens: outputTokens }
  }
  if (chat || role === 'vlm') {
    const inputs = modelInputs(capabilities)
    const reasoning = (Array.isArray(capabilities) ? capabilities : []).some(
      (item) => typeof item === 'string' && item.toLowerCase() === 'reasoning'
    )
    body.parameters.spec = {
      ...(body.parameters.spec ?? {}),
      input: inputs,
      ...(reasoning ? { reasoning: true } : {})
    }
  }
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
 *   onChange?: () => void,
 *   bootstrapFile?: string,
 *   defaultKbId?: string
 * }} options
 * `bootstrapFile` 指向 <dataDir>/bootstrap.json；`defaultKbId` 可覆盖从 bootstrap 读取的默认知识库。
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
  const bootstrapFile =
    typeof options.bootstrapFile === 'string' && options.bootstrapFile.trim() !== ''
      ? options.bootstrapFile.trim()
      : ''
  const configuredKbId =
    typeof options.defaultKbId === 'string' ? options.defaultKbId.trim() : ''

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
      throw new ModelBridgeError('MODEL_NOT_FOUND', '该模型路由缺少 baseURL，无法同步')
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
      capabilities: found.capabilities,
      contextWindow: found.contextWindow,
      maxOutputTokens: found.maxOutputTokens,
      protocolHint: found.protocolHint
    })

    let response
    try {
      response = await request('POST', '/api/v1/models', { token, body })
    } catch (error) {
      throw new ModelBridgeError(
        'IMPORT_FAILED',
        sanitizeMessage(`同步模型失败：${errorMessage(error)}`, secrets)
      )
    }
    if (!response.res.ok) {
      const code =
        response.res.status === 409 ? 'CONFLICT' : response.res.status >= 500 ? 'IMPORT_FAILED' : 'INVALID_ARGUMENT'
      throw new ModelBridgeError(
        code,
        sanitizeMessage(`同步模型失败：HTTP ${response.res.status} ${clip(response.text, 160)}`, secrets)
      )
    }
    const payload = response.json?.data ?? response.json ?? {}
    const id = payload?.id ?? payload?.model_id ?? response.json?.id
    if (id === undefined || id === null || String(id).trim() === '') {
      throw new ModelBridgeError('IMPORT_FAILED', '同步模型失败：WeKnora 未返回模型 id')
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
        const displayName = textOf(raw.display_name ?? raw.displayName, NAME_MAX)
        if (displayName !== '') item.displayName = displayName
        const baseUrl = textOf(
          raw.parameters?.base_url ?? raw.base_url ?? raw.baseUrl,
          URL_MAX
        )
        if (baseUrl !== '') item.baseUrl = baseUrl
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

  const readBootstrap = async () => {
    if (bootstrapFile === '') return null
    try {
      const raw = await readFile(bootstrapFile, 'utf8')
      const parsed = JSON.parse(raw)
      return isPlainObject(parsed) ? parsed : null
    } catch {
      return null
    }
  }

  const getDefaultKb = async () => {
    const token = await tokenOf()
    const { res, json } = await request('GET', '/api/v1/knowledge-bases', { token })
    if (!res.ok) {
      throw new ModelBridgeError('IMPORT_FAILED', `读取默认知识库失败：HTTP ${res.status}`)
    }
    const list = parseList(json).filter((item) => isPlainObject(item) && item.id !== undefined)
    const persisted = await readBootstrap()
    const wanted = configuredKbId !== '' ? configuredKbId : textOf(persisted?.kbId, ID_MAX)
    let kb = null
    if (wanted !== '') {
      kb = list.find((item) => String(item.id) === wanted) ?? null
    }
    if (kb === null) kb = list[0] ?? null
    if (kb === null) return null
    return {
      id: textOf(kb.id, ID_MAX),
      name: textOf(kb.name, NAME_MAX),
      embeddingModelId: textOf(kb.embedding_model_id ?? kb.embeddingModelId, ID_MAX),
      summaryModelId: textOf(kb.summary_model_id ?? kb.summaryModelId, ID_MAX),
      vlmModelId: textOf(kb.vlm_config?.model_id ?? kb.vlmConfig?.modelId, ID_MAX),
      vlmEnabled: (kb.vlm_config?.enabled ?? kb.vlmConfig?.enabled) === true
    }
  }

  const bindDefaultKbEmbedding = async (kbId, modelId, summaryModelId = '', vlmModelId = '') => {
    const token = await tokenOf()
    // 走 PATCH：UpdateKnowledgeBase（PUT）要求 name 必填且不接收 embedding_model_id；
    // PatchKnowledgeBase 明确支持只改 embedding_model_id / summary_model_id / vlm_config。
    const body = { embedding_model_id: modelId }
    if (summaryModelId !== '') body.summary_model_id = summaryModelId
    if (vlmModelId !== '') body.vlm_config = { enabled: true, model_id: vlmModelId }
    const { res, text } = await request(
      'PATCH',
      `/api/v1/knowledge-bases/${encodeURIComponent(kbId)}`,
      { token, body }
    )
    if (!res.ok) {
      return { ok: false, reason: `绑定默认知识库失败：HTTP ${res.status} ${clip(text, 160)}` }
    }
    return { ok: true }
  }

  const persistBootstrapEmbedding = async (modelId) => {
    if (bootstrapFile === '') {
      return { ok: false, reason: '未配置 bootstrap.json 路径，未写入' }
    }
    let previous
    try {
      const raw = await readFile(bootstrapFile, 'utf8')
      previous = JSON.parse(raw)
      if (!isPlainObject(previous)) throw new Error('内容不是 JSON 对象')
    } catch (error) {
      return {
        ok: false,
        reason: `bootstrap.json 未更新：${sanitizeMessage(errorMessage(error))}`
      }
    }
    const record = {
      ...previous,
      embeddingModelId: modelId,
      updatedAt: new Date().toISOString()
    }
    try {
      await writeFile(bootstrapFile, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
    } catch (error) {
      return {
        ok: false,
        reason: `bootstrap.json 未更新：${sanitizeMessage(errorMessage(error))}`
      }
    }
    return { ok: true }
  }

  const syncChatlunaModelsInBridge = (input) =>
    syncChatlunaModels(input, {
      importChatlunaModel,
      listWeKnoraModels,
      findModel: (item) => findChatlunaModel(entries(), item),
      logger,
      bindKb: {
        getDefaultKb,
        bindEmbedding: bindDefaultKbEmbedding,
        persistEmbedding: persistBootstrapEmbedding
      }
    })

  return {
    listChatlunaModels,
    importChatlunaModel,
    listWeKnoraModels,
    syncChatlunaModels: syncChatlunaModelsInBridge
  }
}
