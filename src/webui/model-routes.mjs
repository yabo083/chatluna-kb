// chatluna-kb 模型配置辅助路由：把 ChatLuna 已配置的模型以脱敏元数据暴露给
// WeKnora Lite 的 WebUI，并支持管理员一次性把某个模型配置复制过去。
//
//   GET  <prefix>/chatluna-models                 ChatLuna 已配置模型（脱敏）
//   POST <prefix>/models/import-from-chatluna     一次性复制 { role, providerId, modelId }
//   POST <prefix>/models/sync-from-chatluna       批量同步 { items, bindDefaultKb }
//   GET  <prefix>/models                          WeKnora 当前模型（可选回调）
//
// 不变量（改动前必读）：
// - 鉴权先于任何回调与请求体读取：未登录请求只拿到 401，listModels/importModel
//   绝不会被调用，请求体也绝不会被消费。
// - 响应只由本文件的脱敏层构造：listModels 的返回值即使夹带 apiKey/token 也不会
//   出现在响应里；importModel 的结果走通用深拷贝并丢弃密钥字段。
// - 导入请求体有硬上限（64KB）：先看 Content-Length 走捷径，chunked 请求由累计
//   字节计数器中止；超限返回 413，且不会把半截 payload 交给回调。
// - 错误消息统一擦除密钥形态并截断到 200 字符；日志只记脱敏后的消息，绝不打印
//   请求体、模型密钥或完整凭据。
import { Buffer } from 'node:buffer'

const DEFAULT_MAX_BYTES = 64 * 1024
const MESSAGE_MAX = 200
const MODELS_MAX = 500
const ID_MAX = 200
const URL_MAX = 2048
const CAPABILITY_MAX = 64
const CAPABILITIES_MAX = 32
const VALUE_STRING_MAX = 2048
const VALUE_DEPTH_MAX = 8
const VALUE_NODES_MAX = 2000
const VALUE_ARRAY_MAX = 200

const IMPORT_ROLES = new Set(['embedding', 'chat', 'vlm', 'rerank'])
const SYNC_MAX_ITEMS = 32
const CONFLICT_CODES = new Set(['CONFLICT', 'ALREADY_EXISTS', 'DUPLICATE', 'MODEL_EXISTS', 'EXISTS'])
const VALIDATION_CODES = new Set([
  'INVALID_ARGUMENT',
  'VALIDATION_ERROR',
  'BAD_REQUEST',
  'INVALID_REQUEST',
  'MODEL_NOT_FOUND',
  'NOT_FOUND',
  'MISSING_CREDENTIAL',
  'UNSUPPORTED_ROLE',
  'UNSUPPORTED_MODEL'
])

const defaultLogger = { info() {}, warn() {}, error() {} }

class ModelRouteError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ModelRouteError'
    this.code = code
  }
}

function normalizePrefix(raw) {
  const value = typeof raw === 'string' && raw !== '' ? raw : '/kb-admin'
  const withSlash = value.startsWith('/') ? value : `/${value}`
  const trimmed = withSlash.replace(/\/+$/, '')
  return trimmed === '' ? '' : trimmed
}

function headerOf(req, name) {
  const headers = req?.headers
  if (headers === undefined || headers === null) return null
  if (typeof headers.get === 'function') return headers.get(name)
  const lower = name.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== lower) continue
    const value = headers[key]
    return Array.isArray(value) ? value[0] : value
  }
  return null
}

function sendJson(res, status, body) {
  res.status = status
  res.json(body)
}

function sendError(res, status, code, message) {
  sendJson(res, status, { success: false, error: { code, message } })
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value !== ''
}

function clip(text, max) {
  return text.length <= max ? text : text.slice(0, max)
}

/** 擦除常见密钥形态与换行，然后截断到 200 字符。 */
function clipMessage(value, fallback) {
  let text = typeof value === 'string' ? value : ''
  text = text.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-***')
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, 'Bearer ***')
  text = text.replace(
    /\b(api[_-]?key|token|secret|password|authorization)\b\s*[:=]\s*['"]?[^\s'"]+/gi,
    '$1=[redacted]'
  )
  text = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
  if (text === '') text = fallback
  return clip(text, MESSAGE_MAX)
}

function safeCode(value, fallback) {
  const code = typeof value === 'string' ? value.trim().toUpperCase() : ''
  return /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : fallback
}

// ---- 响应脱敏 -------------------------------------------------------------
// 允许出现在模型列表里的字段只有契约列出的元数据；其余一律丢弃。
function sanitizeModelEntry(entry) {
  if (!isPlainObject(entry)) return null
  const out = {}
  if (isNonEmptyString(entry.providerId)) out.providerId = clip(entry.providerId, ID_MAX)
  if (isNonEmptyString(entry.modelId)) out.modelId = clip(entry.modelId, ID_MAX)
  if (isNonEmptyString(entry.type)) out.type = clip(entry.type, CAPABILITY_MAX)
  if (isNonEmptyString(entry.baseUrl)) out.baseUrl = clip(entry.baseUrl, URL_MAX)
  if (entry.supportsVision === true) out.supportsVision = true
  if (isNonEmptyString(entry.protocolHint)) out.protocolHint = clip(entry.protocolHint, CAPABILITY_MAX)
  if (typeof entry.dimension === 'number' && Number.isSafeInteger(entry.dimension) && entry.dimension > 0) {
    out.dimension = entry.dimension
  }
  if (Array.isArray(entry.capabilities)) {
    out.capabilities = entry.capabilities
      .filter((item) => typeof item === 'string' && item !== '')
      .slice(0, CAPABILITIES_MAX)
      .map((item) => clip(item, CAPABILITY_MAX))
  }
  return out
}

function sanitizeModelList(result) {
  const list = Array.isArray(result) ? result : Array.isArray(result?.models) ? result.models : []
  const models = []
  for (const entry of list.slice(0, MODELS_MAX)) {
    const model = sanitizeModelEntry(entry)
    if (model === null) continue
    if (model.providerId === undefined && model.modelId === undefined) continue
    models.push(model)
  }
  return models
}

const SECRET_KEY_RE = /(?:api[_-]?key|^key$|token|secret|password|authorization|credential|bearer)/i

/**
 * 通用深拷贝：只保留纯 JSON 数据，丢弃密钥字段、函数/符号、超深与超大结构。
 * importModel 的结果形状由回调决定，因此这里做字段级兜底而不是白名单。
 */
function sanitizeValue(input) {
  const state = { nodes: 0 }
  const walk = (value, depth) => {
    state.nodes += 1
    if (state.nodes > VALUE_NODES_MAX) return undefined
    if (value === null || typeof value === 'boolean') return value
    if (typeof value === 'string') return clip(value, VALUE_STRING_MAX)
    if (typeof value === 'number') return Number.isFinite(value) ? value : null
    if (typeof value === 'bigint') {
      return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null
    }
    if (typeof value !== 'object') return undefined
    if (depth >= VALUE_DEPTH_MAX) return undefined
    if (Array.isArray(value)) {
      const out = []
      for (const item of value.slice(0, VALUE_ARRAY_MAX)) {
        const next = walk(item, depth + 1)
        if (next !== undefined) out.push(next)
      }
      return out
    }
    if (!isPlainObject(value)) return undefined
    const out = {}
    for (const key of Object.keys(value)) {
      if (SECRET_KEY_RE.test(key)) continue
      const next = walk(value[key], depth + 1)
      if (next !== undefined) out[key] = next
    }
    return out
  }
  const result = walk(input, 0)
  return result === undefined ? null : result
}

// ---- 请求体 ---------------------------------------------------------------
function isAsyncIterable(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof value[Symbol.asyncIterator] === 'function'
  )
}

async function readText(source, maxBytes) {
  if (typeof source === 'string') {
    if (Buffer.byteLength(source) > maxBytes) {
      throw new ModelRouteError('PAYLOAD_TOO_LARGE', `请求体超过 ${maxBytes} 字节上限`)
    }
    return source
  }
  if (Buffer.isBuffer(source) || source instanceof Uint8Array) {
    if (source.length > maxBytes) {
      throw new ModelRouteError('PAYLOAD_TOO_LARGE', `请求体超过 ${maxBytes} 字节上限`)
    }
    return Buffer.from(source).toString('utf8')
  }
  if (!isAsyncIterable(source)) {
    throw new ModelRouteError('INVALID_JSON', '无法读取请求体')
  }
  const chunks = []
  let total = 0
  for await (const chunk of source) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) {
      throw new ModelRouteError('PAYLOAD_TOO_LARGE', `请求体超过 ${maxBytes} 字节上限`)
    }
    chunks.push(buf)
  }
  if (total === 0) throw new ModelRouteError('EMPTY_BODY', '请求体为空')
  return Buffer.concat(chunks, total).toString('utf8')
}

async function readJsonBody(req, maxBytes) {
  const declared = headerOf(req, 'content-length')
  const length = typeof declared === 'string' && /^\d+$/.test(declared.trim())
    ? Number(declared.trim())
    : null
  if (length !== null && length > maxBytes) {
    throw new ModelRouteError('PAYLOAD_TOO_LARGE', `请求体超过 ${maxBytes} 字节上限`)
  }
  if (length === 0) throw new ModelRouteError('EMPTY_BODY', '请求体为空')

  const raw = req?.body
  // 某些宿主会先把 JSON 解析成对象；这里重新序列化以确认大小并剥掉原型/访问器。
  if (isPlainObject(raw)) {
    let text
    try {
      text = JSON.stringify(raw)
    } catch {
      throw new ModelRouteError('INVALID_JSON', '请求体不是合法的 JSON')
    }
    if (Buffer.byteLength(text) > maxBytes) {
      throw new ModelRouteError('PAYLOAD_TOO_LARGE', `请求体超过 ${maxBytes} 字节上限`)
    }
    if (text === '') throw new ModelRouteError('EMPTY_BODY', '请求体为空')
    try {
      return JSON.parse(text)
    } catch {
      throw new ModelRouteError('INVALID_JSON', '请求体不是合法的 JSON')
    }
  }

  const source = raw !== undefined && raw !== null ? raw : req?._req ?? null
  if (source === null) throw new ModelRouteError('EMPTY_BODY', '请求体为空')
  const text = await readText(source, maxBytes)
  if (text.trim() === '') throw new ModelRouteError('EMPTY_BODY', '请求体为空')
  try {
    return JSON.parse(text)
  } catch {
    throw new ModelRouteError('INVALID_JSON', '请求体不是合法的 JSON')
  }
}

function cleanId(value, name) {
  if (typeof value !== 'string') {
    throw new ModelRouteError('INVALID_ARGUMENT', `${name} 必须是非空字符串`)
  }
  const text = value.trim()
  if (text === '') throw new ModelRouteError('INVALID_ARGUMENT', `${name} 必须是非空字符串`)
  if (text.length > ID_MAX) {
    throw new ModelRouteError('INVALID_ARGUMENT', `${name} 不能超过 ${ID_MAX} 字符`)
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(text)) {
    throw new ModelRouteError('INVALID_ARGUMENT', `${name} 含有非法控制字符`)
  }
  return text
}

function validateImport(body) {
  if (!isPlainObject(body)) {
    throw new ModelRouteError('INVALID_ARGUMENT', '请求体必须是 JSON 对象')
  }
  if (typeof body.role !== 'string' || !IMPORT_ROLES.has(body.role)) {
    throw new ModelRouteError('INVALID_ARGUMENT', 'role 必须是 embedding、chat、vlm 或 rerank')
  }
  return {
    role: body.role,
    providerId: cleanId(body.providerId, 'providerId'),
    modelId: cleanId(body.modelId, 'modelId')
  }
}

function validateSync(body) {
  if (!isPlainObject(body)) {
    throw new ModelRouteError('INVALID_ARGUMENT', '请求体必须是 JSON 对象')
  }
  if (!Array.isArray(body.items) || body.items.length === 0) {
    throw new ModelRouteError('INVALID_ARGUMENT', 'items 必须是非空数组')
  }
  if (body.items.length > SYNC_MAX_ITEMS) {
    throw new ModelRouteError('INVALID_ARGUMENT', `items 不能超过 ${SYNC_MAX_ITEMS} 条`)
  }
  const items = body.items.map((item, index) => {
    try {
      return validateImport(item)
    } catch (error) {
      throw new ModelRouteError(
        'INVALID_ARGUMENT',
        `items[${index}]：${error instanceof Error ? error.message : '参数无效'}`
      )
    }
  })
  return { items, bindDefaultKb: body.bindDefaultKb === true }
}

function statusForError(error) {
  const status = Number(error?.status ?? error?.statusCode)
  if (status === 409) return 409
  if (status === 400 || status === 422) return 400
  const code = typeof error?.code === 'string' ? error.code.trim().toUpperCase() : ''
  if (CONFLICT_CODES.has(code)) return 409
  if (VALIDATION_CODES.has(code)) return 400
  return 500
}

function disposeOf(handle) {
  if (typeof handle === 'function') handle()
  else if (typeof handle?.dispose === 'function') handle.dispose()
}

/**
 * Register the model-copy endpoints on the ChatLuna server.
 *
 * @param {object} ctx ChatLuna/Cordis context (`ctx.server`).
 * @param {object} options
 * @param {string} [options.prefix='/kb-admin']
 * @param {(ctx: object, req: object) => boolean | Promise<boolean>} options.authorize
 * @param {() => unknown | Promise<unknown>} options.listModels
 * @param {(input: { role: 'embedding' | 'chat' | 'vlm' | 'rerank', providerId: string, modelId: string }) => unknown | Promise<unknown>} options.importModel
 * @param {(input: { items: Array<{ role: 'embedding' | 'chat' | 'vlm' | 'rerank', providerId: string, modelId: string }>, bindDefaultKb: boolean }) => unknown | Promise<unknown>} [options.syncModels]
 * @param {() => unknown | Promise<unknown>} [options.listWeKnoraModels]
 * @param {object} [options.logger]
 * @returns {() => void} dispose
 */
export function registerModelRoutes(ctx, options = {}) {
  if (ctx?.server === undefined || ctx?.server === null) {
    throw new TypeError('registerModelRoutes: ctx.server is required')
  }
  if (typeof ctx.server.post !== 'function' || typeof ctx.server.get !== 'function') {
    throw new TypeError('registerModelRoutes: ctx.server.post/get are required')
  }
  if (typeof options.authorize !== 'function') {
    throw new TypeError('registerModelRoutes: options.authorize must be a function')
  }
  if (typeof options.listModels !== 'function') {
    throw new TypeError('registerModelRoutes: options.listModels must be a function')
  }
  if (typeof options.importModel !== 'function') {
    throw new TypeError('registerModelRoutes: options.importModel must be a function')
  }

  const prefix = normalizePrefix(options.prefix)
  const maxBytes = DEFAULT_MAX_BYTES
  const logger = options.logger ?? defaultLogger
  const authorize = options.authorize
  const listModels = options.listModels
  const importModel = options.importModel
  const syncModels = typeof options.syncModels === 'function' ? options.syncModels : null
  const listWeKnoraModels =
    typeof options.listWeKnoraModels === 'function' ? options.listWeKnoraModels : null

  const allowed = async (req) => {
    try {
      return (await authorize(ctx, req)) === true
    } catch {
      // 鉴权检查自身抛错按未登录处理，不向调用方泄露实现细节。
      return false
    }
  }

  const chatlunaModelsHandler = async (req, res) => {
    if (!(await allowed(req))) {
      sendError(res, 401, 'UNAUTHORIZED', '需要 ChatLuna WebUI 管理员登录')
      return
    }
    let result
    try {
      result = await listModels()
    } catch (error) {
      logger.error?.('model-routes: list chatluna models failed: %s', clipMessage(error?.message, 'error'))
      sendError(res, 500, 'LIST_FAILED', '无法读取 ChatLuna 模型列表')
      return
    }
    sendJson(res, 200, { success: true, data: { models: sanitizeModelList(result) } })
  }

  const importHandler = async (req, res) => {
    if (!(await allowed(req))) {
      sendError(res, 401, 'UNAUTHORIZED', '需要 ChatLuna WebUI 管理员登录')
      return
    }

    let input
    try {
      input = validateImport(await readJsonBody(req, maxBytes))
    } catch (error) {
      if (error instanceof ModelRouteError) {
        const status = error.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400
        sendError(res, status, error.code, clipMessage(error.message, '请求无效'))
        return
      }
      logger.error?.('model-routes: cannot read import body: %s', clipMessage(error?.message, 'error'))
      sendError(res, 400, 'INVALID_ARGUMENT', '请求体无法解析')
      return
    }

    let result
    try {
      result = await importModel(input)
    } catch (error) {
      const status = statusForError(error)
      const code = status === 500 ? 'IMPORT_FAILED' : safeCode(error?.code, status === 409 ? 'CONFLICT' : 'INVALID_ARGUMENT')
      // 只记录脱敏后的一行消息；请求体（含密钥）绝不进日志。
      logger.error?.('model-routes: import failed (status %d): %s', status, clipMessage(error?.message, code))
      const message = status === 500 ? '模型配置导入失败' : clipMessage(error?.message, '模型配置导入失败')
      sendError(res, status, code, message)
      return
    }
    sendJson(res, 200, { success: true, data: sanitizeValue(result ?? null) })
  }

  const syncHandler = async (req, res) => {
    if (!(await allowed(req))) {
      sendError(res, 401, 'UNAUTHORIZED', '需要 ChatLuna WebUI 管理员登录')
      return
    }
    if (syncModels === null) {
      sendError(res, 501, 'NOT_IMPLEMENTED', '当前部署未提供批量模型同步')
      return
    }

    let input
    try {
      input = validateSync(await readJsonBody(req, maxBytes))
    } catch (error) {
      if (error instanceof ModelRouteError) {
        const status = error.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400
        sendError(res, status, error.code, clipMessage(error.message, '请求无效'))
        return
      }
      logger.error?.('model-routes: cannot read sync body: %s', clipMessage(error?.message, 'error'))
      sendError(res, 400, 'INVALID_ARGUMENT', '请求体无法解析')
      return
    }

    let result
    try {
      result = await syncModels(input)
    } catch (error) {
      const status = statusForError(error)
      const code =
        status === 500
          ? 'SYNC_FAILED'
          : safeCode(error?.code, status === 409 ? 'CONFLICT' : 'INVALID_ARGUMENT')
      logger.error?.('model-routes: sync failed (status %d): %s', status, clipMessage(error?.message, code))
      const message = status === 500 ? '模型同步失败' : clipMessage(error?.message, '模型同步失败')
      sendError(res, status, code, message)
      return
    }
    sendJson(res, 200, { success: true, data: sanitizeValue(result ?? null) })
  }

  const weknoraModelsHandler = async (req, res) => {
    if (!(await allowed(req))) {
      sendError(res, 401, 'UNAUTHORIZED', '需要 ChatLuna WebUI 管理员登录')
      return
    }
    if (listWeKnoraModels === null) {
      sendError(res, 501, 'NOT_IMPLEMENTED', '当前部署未提供 WeKnora 模型列表')
      return
    }
    let result
    try {
      result = await listWeKnoraModels()
    } catch (error) {
      logger.error?.('model-routes: list weknora models failed: %s', clipMessage(error?.message, 'error'))
      sendError(res, 500, 'LIST_FAILED', '无法读取 WeKnora 模型列表')
      return
    }
    sendJson(res, 200, { success: true, data: sanitizeValue(result ?? null) })
  }

  const registered = []
  try {
    registered.push(ctx.server.get(`${prefix}/chatluna-models`, chatlunaModelsHandler))
    registered.push(ctx.server.post(`${prefix}/models/import-from-chatluna`, importHandler))
    registered.push(ctx.server.post(`${prefix}/models/sync-from-chatluna`, syncHandler))
    registered.push(ctx.server.get(`${prefix}/models`, weknoraModelsHandler))
  } catch (error) {
    for (const handle of registered) {
      try {
        disposeOf(handle)
      } catch {
        // 注册失败的清理是尽力而为。
      }
    }
    throw error
  }

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    for (const handle of registered) {
      try {
        disposeOf(handle)
      } catch {
        // 服务卸载时路由可能已不存在；销毁只保证幂等。
      }
    }
  }
}
