// chatluna-kb WebUI 服务端扩展
//
// 只做四件事：把引擎状态/分流规则/安装进度以 live state 推给浏览器、把管理员
// 动作登记为 WebUI action、把安装与 Embedding 配置动作按同一套校验登记、把
// web/client.js 注册为前端 entry。真正的进程托管、反代、安装与规则持久化都在
// deps 里，本文件不读凭据、不落盘、不 import 引擎实现。
//
// 边界：
// - 每个 action 第一行 requireActionLevel(4)；未登录由 authenticated 拦，登录但非
//   管理员由权限服务拦（FORBIDDEN），本文件不做第二套鉴权。
// - state 只回传 status()/rules()/installStatus() 的返回值，不做聚合、不缓存
//   （LiveHub 自己去重）。
// - 注册失败只记 warn：WebUI 不可用不能把插件本身拖下水。
// - 生命周期动作（start/stop/restart）仅在托管模式注册；external 模式下没有可管理
//   的进程，调用它们只会制造 404，因此干脆不暴露。
// - 安装动作只在对应 deps 存在时注册；参数校验在动作入口完成，非法输入一律
//   INVALID_ARGUMENT，且错误信息不复述用户输入。
import { ApiError } from '@chatluna/server'
import { requireActionLevel } from '@chatluna/ui-server'

/** 引擎状态变化事件；引擎管理器在 ready/failed/退出时 emit 同名事件。 */
export const KB_STATUS_EVENT = 'chatluna-kb/status'
/** 分流规则写回后广播，让所有打开的 WebUI 立即重读。 */
export const KB_RULES_EVENT = 'chatluna-kb/rules'
/** 安装/校验/解压进度变化；安装器与上传端点都会 emit 同名事件。 */
export const KB_INSTALL_EVENT = 'chatluna-kb/install'
/** 从 ChatLuna 导入模型后广播，WebUI 可据此重读模型列表。 */
export const KB_MODELS_EVENT = 'chatluna-kb/models'

const ADMIN_LEVEL = 4
/** 规则条数上限：配置会进 chatluna.yml，必须有界。 */
const RULES_MAX = 500
/** 规则序列化后的字节上限（UTF-16 长度近似值）；超过即拒绝而非截断。 */
const RULES_CHARS_MAX = 256 * 1024

/**
 * @param {import('cordis').Context} ctx
 * @param {{
 *   baseUrl: string,
 *   status?: () => unknown,
 *   rules?: () => unknown,
 *   saveRules?: (rules: object[]) => unknown,
 *   start?: () => unknown,
 *   stop?: () => unknown,
 *   restart?: () => unknown,
 *   isManaged?: () => boolean,
 *   installStatus?: () => unknown,
 *   detect?: () => unknown,
 *   installRelease?: () => unknown,
 *   installUrl?: (input: {url: string, sha256?: string}) => unknown,
 *   installPath?: (input: {path: string, sha256?: string}) => unknown,
 *   cancelInstall?: () => unknown,
 *   installDeps?: () => unknown,
 *   removeOcr?: () => unknown,
 *   testEmbedding?: (input: {baseUrl: string, model?: string, apiKey?: string}) => unknown,
 *   saveEmbedding?: (input: {baseUrl: string, model?: string, apiKeyFile?: string, apiKey?: string, dimension?: number}) => unknown,
 *   listChatlunaModels?: () => unknown,
 *   importChatlunaModel?: (input: {role: 'embedding' | 'chat' | 'vlm' | 'rerank', providerId: string, modelId: string}) => unknown,
 *   syncChatlunaModels?: (input: {items: Array<{role: string, providerId: string, modelId: string}>, bindDefaultKb: boolean}) => unknown,
 *   listWeKnoraModels?: () => unknown,
 *   ruleOptions?: () => unknown
 * }} deps
 * @returns {() => Promise<void>} dispose
 */
export function registerKbWebUI(ctx, deps) {
  const settings = deps ?? {}
  const has = (name) => typeof settings[name] === 'function'
  let entry
  let closing = false

  const subscribe = (sub) => {
    if (closing) return
    const webui = sub.chatluna_webui
    // logger 是「名字 → 实例」的工厂；取不到时保持 undefined，注册失败只降级为静默。
    let logger
    try {
      logger = sub.logger('chatluna-kb')
    } catch {
      logger = undefined
    }
    const warn = (label, error) => {
      const detail = error instanceof Error ? error.message : String(error)
      logger?.warn?.(`webui: cannot register ${label}: ${detail}`)
    }
    const guard = (label, register) => {
      try {
        register()
      } catch (error) {
        warn(label, error)
      }
    }

    // state：get 直接转调 deps，refreshOn 让引擎管理器用事件驱动重推。
    if (has('status')) {
      guard('state kb.status', () => {
        webui.state('kb.status', {
          get: async () => settings.status(),
          refreshOn: [KB_STATUS_EVENT]
        })
      })
    }
    if (has('rules')) {
      guard('state kb.rules', () => {
        webui.state('kb.rules', {
          get: async () => settings.rules(),
          refreshOn: [KB_RULES_EVENT]
        })
      })
    }
    if (has('installStatus')) {
      guard('state kb.install', () => {
        webui.state('kb.install', {
          get: async () => settings.installStatus(),
          refreshOn: [KB_INSTALL_EVENT]
        })
      })
    }

    // action：authenticated 保证未登录请求 401，requireActionLevel 保证非管理员 403。
    const action = (name, run) => {
      guard(`action ${name}`, () => {
        webui.action(name, { authenticated: true }, async (input, context) => {
          // 用插件自身的 ctx：permissions 在插件 inject 里，sub 只是 chatluna_webui 的 fork。
          await requireActionLevel(ctx, context, ADMIN_LEVEL)
          return run(input)
        })
      })
    }

    const managed = has('isManaged') ? settings.isManaged() !== false : true
    if (managed && has('start')) {
      action('kb.start', async () => {
        await settings.start()
        sub.emit(KB_STATUS_EVENT)
        return { ok: true }
      })
    }
    if (managed && has('stop')) {
      action('kb.stop', async () => {
        await settings.stop()
        sub.emit(KB_STATUS_EVENT)
        return { ok: true }
      })
    }
    if (managed && has('restart')) {
      action('kb.restart', async () => {
        await settings.restart()
        sub.emit(KB_STATUS_EVENT)
        return { ok: true }
      })
    }
    if (has('saveRules')) {
      action('kb.saveRules', async (input) => {
        await settings.saveRules(plainRules(input))
        sub.emit(KB_RULES_EVENT)
        return { ok: true }
      })
    }
    if (has('ruleOptions')) {
      action('kb.ruleOptions', async () => ({ ok: true, options: publicRuleOptions(await settings.ruleOptions()) }))
    }

    // ---- Phase 4 安装向导 --------------------------------------------------
    // 所有安装/Embedding 动作都走同一套参数校验：只接受纯字符串/数字，绝不
    // 把路径、URL 或密钥原样回显到错误信息里。
    const settled = (result) => {
      const value = result !== null && typeof result === 'object' && !Array.isArray(result) ? result : {}
      // 大多数 deps 返回 {ok:true,...}；testEmbedding 用 {ok:false,error} 表达连通性失败，
      // 不能在这里被统一改写成成功。
      return { ...value, ok: value.ok !== false }
    }
    const installResult = async (run) => {
      const result = await run()
      sub.emit(KB_INSTALL_EVENT)
      return settled(result)
    }

    if (has('installRelease')) {
      action('kb.install.release', async () => installResult(() => settings.installRelease()))
    }
    if (has('installUrl')) {
      action('kb.install.url', async (input) => installResult(() => settings.installUrl(installSource(input, 'url'))))
    }
    if (has('installPath')) {
      action('kb.install.path', async (input) => installResult(() => settings.installPath(installSource(input, 'path'))))
    }
    if (has('cancelInstall')) {
      action('kb.install.cancel', async () => installResult(() => settings.cancelInstall()))
    }
    if (has('installDeps')) {
      action('kb.install.deps', async () => settled(await settings.installDeps()))
    }
    if (has('removeOcr')) {
      action('kb.ocr.remove', async () => settled(await settings.removeOcr()))
    }
    if (has('detect')) {
      action('kb.detect', async () => settled(await settings.detect()))
    }
    if (has('testEmbedding')) {
      action('kb.testEmbedding', async (input) => settled(await settings.testEmbedding(embeddingProbe(input))))
    }
    if (has('saveEmbedding')) {
      action('kb.saveEmbedding', async (input) => installResult(() => settings.saveEmbedding(embeddingWrite(input))))
    }

    // ---- ChatLuna → WeKnora 模型复制 --------------------------------------
    // 列表结果只保留公开元数据；导入参数在这里校验，deps 返回值再做一次白名单投影。
    const modelCards = (value) => {
      const list = Array.isArray(value) ? value : Array.isArray(value?.models) ? value.models : []
      const out = []
      for (const item of list) {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
        const card = publicModelCard(item)
        if (card !== null) out.push(card)
      }
      return out
    }
    if (has('listChatlunaModels')) {
      action('kb.models.chatluna', async () => ({ ok: true, models: modelCards(await settings.listChatlunaModels()) }))
    }
    if (has('importChatlunaModel')) {
      action('kb.models.import', async (input) => {
        const parsed = modelImportInput(input)
        let result
        try {
          result = await settings.importChatlunaModel(parsed)
        } catch (error) {
          // 桥接层已经脱敏；这里只保留合法错误码与一行消息，避免 500 吞掉原因。
          const code =
            typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code)
              ? error.code
              : 'IMPORT_FAILED'
          const message =
            typeof error?.message === 'string' && error.message !== ''
              ? error.message.slice(0, 200)
              : '模型同步失败'
          throw new ApiError(code, message)
        }
        sub.emit(KB_MODELS_EVENT)
        return { ok: true, result: publicImportResult(result) }
      })
    }
    if (has('listWeKnoraModels')) {
      action('kb.models.weknora', async () => ({ ok: true, models: modelCards(await settings.listWeKnoraModels()) }))
    }
    if (has('syncChatlunaModels')) {
      action('kb.models.syncBatch', async (input) => {
        const parsed = modelSyncBatchInput(input)
        let result
        try {
          result = await settings.syncChatlunaModels(parsed)
        } catch (error) {
          const code =
            typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code)
              ? error.code
              : 'SYNC_FAILED'
          const message =
            typeof error?.message === 'string' && error.message !== ''
              ? error.message.slice(0, 200)
              : '模型同步失败'
          throw new ApiError(code, message)
        }
        sub.emit(KB_MODELS_EVENT)
        return { ok: true, result: publicSyncResult(result) }
      })
    }

    // entry：浏览器按 import map 加载 web/client.js，与 index.mjs 同根目录。
    if (typeof settings.baseUrl === 'string' && settings.baseUrl !== '') {
      guard('entry web/client.js', () => {
        entry = webui.addEntry({
          baseUrl: settings.baseUrl,
          source: './web/client.js',
          bundle: './web/client.js'
        })
      })
    }
  }

  let scope
  try {
    scope = ctx.inject(['chatluna_webui'], subscribe)
  } catch {
    // 上下文已失效或 inject 不可用：WebUI 扩展直接放弃注册，插件本身继续工作。
    scope = undefined
  }

  return async () => {
    closing = true
    // Entry 的销毁钩子挂在 webui 服务上而不是本插件作用域，必须显式回收，
    // 否则插件重载后旧 entry 会一直留在客户端的 entry 图里。
    try {
      entry?.dispose?.()
    } catch {
      // 服务已卸载时 removeEntry 是空操作；这里只防止旧版本实现抛错。
    }
    await scope?.dispose?.()
  }
}

// ---- 批量同步参数/结果 ------------------------------------------------
const SYNC_ITEMS_MAX = 32

/** 有界批量输入：逐项复用单条校验，按三元组去重；输出新对象。 */
export function modelSyncBatchInput(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw invalid('input must be an object')
  }
  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw invalid('items must be a non-empty array')
  }
  if (input.items.length > SYNC_ITEMS_MAX) {
    throw invalid(`items must contain at most ${SYNC_ITEMS_MAX} entries`)
  }
  const items = []
  const seen = new Set()
  for (let index = 0; index < input.items.length; index += 1) {
    let item
    try {
      item = modelImportInput(input.items[index])
    } catch (error) {
      throw invalid(`items[${index}]: ${error?.message ?? 'invalid item'}`)
    }
    const key = `${item.providerId}\u0000${item.modelId}\u0000${item.role}`
    if (seen.has(key)) continue
    seen.add(key)
    items.push(item)
  }
  return { items, bindDefaultKb: input.bindDefaultKb === true }
}

/** 批量同步结果白名单：统计 + 逐项状态，任何密钥字段都不进入响应。 */
export function publicSyncResult(input) {
  const source = input !== null && typeof input === 'object' ? input : {}
  const toCount = (value) => {
    const n = Number(value)
    return Number.isSafeInteger(n) && n >= 0 ? n : 0
  }
  const result = {
    total: toCount(source.total),
    imported: toCount(source.imported),
    skipped: toCount(source.skipped),
    failed: toCount(source.failed),
    boundEmbeddingModelId: modelString(source.boundEmbeddingModelId, MODEL_ID_MAX) ?? null,
    boundEmbeddingModelName: modelString(source.boundEmbeddingModelName, MODEL_NAME_MAX) ?? null,
    boundSummaryModelId: modelString(source.boundSummaryModelId, MODEL_ID_MAX) ?? null,
    boundSummaryModelName: modelString(source.boundSummaryModelName, MODEL_NAME_MAX) ?? null,
    boundVlmModelId: modelString(source.boundVlmModelId, MODEL_ID_MAX) ?? null,
    boundVlmModelName: modelString(source.boundVlmModelName, MODEL_NAME_MAX) ?? null,
    results: []
  }
  const warning = modelString(source.bindWarning, MODEL_NAME_MAX)
  if (warning !== undefined) result.bindWarning = warning
  for (const raw of Array.isArray(source.results) ? source.results.slice(0, SYNC_ITEMS_MAX) : []) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const item = {
      providerId: modelString(raw.providerId, MODEL_ID_MAX) ?? '',
      modelId: modelString(raw.modelId, MODEL_ID_MAX) ?? '',
      role: modelString(raw.role, MODEL_TYPE_MAX) ?? '',
      status: modelString(raw.status, MODEL_TYPE_MAX) ?? ''
    }
    const name = modelString(raw.name, MODEL_NAME_MAX)
    if (name !== undefined) item.name = name
    const created = modelString(raw.createdModelId, MODEL_ID_MAX)
    if (created !== undefined) item.createdModelId = created
    const reason = modelString(raw.reason, MODEL_NAME_MAX)
    if (reason !== undefined) item.reason = reason
    result.results.push(item)
  }
  return result
}

// ---- 规则选项（只读、脱敏、有界） -----------------------------------------
const OPTION_MAX = 200
const OPTION_TEXT_MAX = 160

function optionText(value) {
  if (typeof value !== 'string') return ''
  // 群名/昵称来自适配器，可能夹带控制字符；先清洗再截断。
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
  return text === '' ? '' : text.slice(0, OPTION_TEXT_MAX)
}

function optionList(value) {
  return Array.isArray(value) ? value.slice(0, OPTION_MAX) : []
}

/** 只投影规则编辑器需要的字段；bot/guild/user 的其他属性一律丢弃。 */
export function publicRuleOptions(input) {
  const source = input !== null && typeof input === 'object' ? input : {}
  const platforms = []
  const seenPlatforms = new Set()
  for (const raw of optionList(source.platforms)) {
    const value = optionText(raw)
    if (value === '' || seenPlatforms.has(value)) continue
    seenPlatforms.add(value)
    platforms.push(value)
  }
  const people = (key) => {
    const out = []
    const seen = new Set()
    for (const raw of optionList(source[key])) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
      const platform = optionText(raw.platform)
      const id = optionText(raw.id)
      if (id === '') continue
      const dedupe = `${platform}\u0000${id}`
      if (seen.has(dedupe)) continue
      seen.add(dedupe)
      const item = { platform, id }
      const name = optionText(raw.name)
      if (name !== '') item.name = name
      out.push(item)
    }
    return out
  }
  const kbs = []
  const seenKbs = new Set()
  for (const raw of optionList(source.kbs)) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const id = optionText(raw.id)
    if (id === '' || seenKbs.has(id)) continue
    seenKbs.add(id)
    const item = { id }
    const name = optionText(raw.name)
    if (name !== '') item.name = name
    kbs.push(item)
  }
  return {
    platforms,
    guilds: people('guilds'),
    users: people('users'),
    kbs,
    levels: [
      { value: 0, label: '0 · 访客' },
      { value: 1, label: '1 · 普通用户' },
      { value: 2, label: '2 · 成员' },
      { value: 3, label: '3 · 群管' },
      { value: 4, label: '4 · 管理员' },
      { value: 5, label: '5 · 主人' }
    ]
  }
}

/**
 * 只接受 [{ ... }] 这种纯数据数组：JSON 往返顺带丢掉函数/原型并给出确定性大小上界。
 * 规则解释（match 字段、白名单语义）属于 policy 层，这里不重复实现。
 */
export function plainRules(input) {
  const rules = input !== null && typeof input === 'object' ? input.rules : undefined
  if (!Array.isArray(rules)) throw new ApiError('INVALID_ARGUMENT', 'rules must be an array')
  if (rules.length > RULES_MAX) {
    throw new ApiError('INVALID_ARGUMENT', `rules must contain at most ${RULES_MAX} entries`)
  }
  let text
  try {
    text = JSON.stringify(rules)
  } catch {
    throw new ApiError('INVALID_ARGUMENT', 'rules must be plain JSON data')
  }
  if (typeof text !== 'string') throw new ApiError('INVALID_ARGUMENT', 'rules must be plain JSON data')
  if (text.length > RULES_CHARS_MAX) {
    throw new ApiError('INVALID_ARGUMENT', `rules must stay under ${RULES_CHARS_MAX} characters when serialized`)
  }
  const parsed = JSON.parse(text)
  for (const rule of parsed) {
    if (rule === null || typeof rule !== 'object' || Array.isArray(rule)) {
      throw new ApiError('INVALID_ARGUMENT', 'each rule must be an object')
    }
  }
  return parsed
}

// ---- Phase 4 参数校验 ------------------------------------------------------
// 只接受纯字符串/数字；错误信息不复述用户输入（路径与密钥不上日志、不回显）。

const URL_MAX = 2048
const PATH_MAX = 4096
const MODEL_MAX = 256
const API_KEY_MAX = 8192
const DIMENSION_MAX = 65536
const SHA256_RE = /^[0-9a-f]{64}$/i

const invalid = (message) => new ApiError('INVALID_ARGUMENT', message)
const asText = (value) => (typeof value === 'string' ? value.trim() : '')

function absolutePath(value) {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(value)
}

function httpBaseUrl(value) {
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    throw invalid('baseUrl must be an absolute http(s) URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw invalid('baseUrl must be an absolute http(s) URL')
  }
  return value
}

function optionalSha256(input) {
  const raw = input?.sha256
  if (raw === undefined || raw === null || raw === '') return undefined
  if (typeof raw !== 'string') throw invalid('sha256 must be a hex string')
  const value = raw.trim()
  if (!SHA256_RE.test(value)) throw invalid('sha256 must be 64 hexadecimal characters')
  return value.toLowerCase()
}

/**
 * `url` 与 `path` 共用骨架：必填、长度有界、协议/绝对路径正确，sha256 可选但必须合法。
 * 返回新对象：调用方的 input 不会被改写，也不会有多余字段漏给安装器。
 */
export function installSource(input, field) {
  const value = asText(input?.[field])
  if (value === '') throw invalid(`${field} is required`)
  if (field === 'url') {
    if (value.length > URL_MAX) throw invalid(`url must stay under ${URL_MAX} characters`)
    httpBaseUrl(value)
  } else if (field === 'path') {
    if (value.length > PATH_MAX) throw invalid(`path must stay under ${PATH_MAX} characters`)
    if (!absolutePath(value)) throw invalid('path must be absolute')
  } else {
    throw invalid(`unknown install source ${field}`)
  }
  const sha256 = optionalSha256(input)
  return sha256 === undefined ? { [field]: value } : { [field]: value, sha256 }
}

/** 测试连通性：baseUrl 必填；model/apiKey 可选，空串视作「沿用服务端已保存配置」。 */
export function embeddingProbe(input) {
  const baseUrl = asText(input?.baseUrl)
  if (baseUrl === '') throw invalid('baseUrl is required')
  if (baseUrl.length > URL_MAX) throw invalid(`baseUrl must stay under ${URL_MAX} characters`)
  httpBaseUrl(baseUrl)
  const out = { baseUrl }
  const model = asText(input?.model)
  if (model !== '') {
    if (model.length > MODEL_MAX) throw invalid(`model must stay under ${MODEL_MAX} characters`)
    out.model = model
  }
  const apiKey = asText(input?.apiKey)
  if (apiKey !== '') {
    if (apiKey.length > API_KEY_MAX) throw invalid(`apiKey must stay under ${API_KEY_MAX} characters`)
    out.apiKey = apiKey
  }
  return out
}

/** 写回配置：在测试参数之上允许 apiKeyFile 与正整数维度；两者都做形状校验。 */
export function embeddingWrite(input) {
  const out = embeddingProbe(input)
  const apiKeyFile = asText(input?.apiKeyFile)
  if (apiKeyFile !== '') {
    if (apiKeyFile.length > PATH_MAX) throw invalid(`apiKeyFile must stay under ${PATH_MAX} characters`)
    if (!absolutePath(apiKeyFile)) throw invalid('apiKeyFile must be absolute')
    out.apiKeyFile = apiKeyFile
  }
  const raw = input?.dimension
  if (raw !== undefined && raw !== null && raw !== '') {
    const dimension = typeof raw === 'number' ? raw : Number(raw)
    if (!Number.isInteger(dimension) || dimension < 1 || dimension > DIMENSION_MAX) {
      throw invalid(`dimension must be an integer between 1 and ${DIMENSION_MAX}`)
    }
    out.dimension = dimension
  }
  return out
}

// ---- ChatLuna → WeKnora 模型复制参数校验 -----------------------------------
// 与 install/embedding 动作同样只接受纯字符串，错误信息不复述用户输入。

const MODEL_ID_MAX = 200
const MODEL_TYPE_MAX = 64
const MODEL_NAME_MAX = 200
const MODEL_URL_MAX = 2048
const MODEL_CAP_MAX = 32
const MODEL_CAP_LEN_MAX = 64
const MODEL_DIMENSION_MAX = 65536
const MODEL_ROLES = new Set(['embedding', 'chat', 'vlm', 'rerank'])
const CONTROL_RE = /[\u0000-\u001f\u007f]/

function cleanModelId(value) {
  const text = asText(value)
  if (text === '') throw invalid('providerId and modelId are required')
  if (text.length > MODEL_ID_MAX) throw invalid(`model ids must stay under ${MODEL_ID_MAX} characters`)
  if (CONTROL_RE.test(text)) throw invalid('model ids contain illegal control characters')
  return text
}

/** 校验 `{ role, providerId, modelId }`；返回新对象，绝不放行多余字段。 */
export function modelImportInput(input) {
  const role = asText(input?.role)
  if (!MODEL_ROLES.has(role)) throw invalid('role must be embedding, chat, vlm or rerank')
  return {
    role,
    providerId: cleanModelId(input?.providerId),
    modelId: cleanModelId(input?.modelId)
  }
}

const modelString = (value, max) => {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text === '' ? undefined : text.length <= max ? text : text.slice(0, max)
}

/**
 * 列表白名单：只投影契约字段。即使 deps 返回值夹带 apiKey/$credential，
 * 也不会出现在响应里。
 */
export function publicModelCard(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return null
  const out = {}
  const id = modelString(input.id, MODEL_ID_MAX)
  if (id !== undefined) out.id = id
  const providerId = modelString(input.providerId, MODEL_ID_MAX)
  if (providerId !== undefined) out.providerId = providerId
  const providerLabel = modelString(input.providerLabel, MODEL_NAME_MAX)
  if (providerLabel !== undefined) out.providerLabel = providerLabel
  const routeId = modelString(input.routeId, MODEL_ID_MAX)
  if (routeId !== undefined) out.routeId = routeId
  const modelId = modelString(input.modelId, MODEL_ID_MAX)
  if (modelId !== undefined) out.modelId = modelId
  const name = modelString(input.name, MODEL_NAME_MAX)
  if (name !== undefined) out.name = name
  const type = modelString(input.type, MODEL_TYPE_MAX)
  if (type !== undefined) out.type = type
  const baseUrl = modelString(input.baseUrl, MODEL_URL_MAX)
  if (input.supportsVision === true) out.supportsVision = true
  const protocolHint = modelString(input.protocolHint, MODEL_TYPE_MAX)
  if (protocolHint !== undefined) out.protocolHint = protocolHint
  if (baseUrl !== undefined) out.baseUrl = baseUrl
  const source = modelString(input.source, MODEL_TYPE_MAX)
  if (source !== undefined) out.source = source
  const status = modelString(input.status, MODEL_TYPE_MAX)
  if (status !== undefined) out.status = status
  if (typeof input.is_default === 'boolean') out.is_default = input.is_default
  const dimension = Number(input.dimension)
  if (Number.isSafeInteger(dimension) && dimension > 0 && dimension <= MODEL_DIMENSION_MAX) {
    out.dimension = dimension
  }
  if (Array.isArray(input.capabilities)) {
    out.capabilities = input.capabilities
      .filter((item) => typeof item === 'string' && item !== '')
      .slice(0, MODEL_CAP_MAX)
      .map((item) => item.length <= MODEL_CAP_LEN_MAX ? item : item.slice(0, MODEL_CAP_LEN_MAX))
  }
  if (out.providerId === undefined && out.modelId === undefined && out.id === undefined && out.name === undefined) {
    return null
  }
  return out
}

/** 导入结果只回传模型 id、名称、角色与维度；任何密钥形态字段都被丢弃。 */
export function publicImportResult(input) {
  const value = input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const result = { ok: value.ok !== false }
  const modelId = modelString(value.modelId, MODEL_ID_MAX)
  if (modelId !== undefined) result.modelId = modelId
  const name = modelString(value.name, MODEL_NAME_MAX)
  if (name !== undefined) result.name = name
  const type = modelString(value.type, MODEL_TYPE_MAX)
  if (type !== undefined) result.type = type
  if (value.supportsVision === true) result.supportsVision = true
  const dimension = Number(value.dimension)
  if (Number.isSafeInteger(dimension) && dimension > 0 && dimension <= MODEL_DIMENSION_MAX) {
    result.dimension = dimension
  }
  return result
}
