// WeKnora Lite 首次引导：auto-setup → API Key 落盘 → (可选) Embedding 模型 → 默认知识库。
//
// 不变量（改代码前先读）：
// - setup token / JWT / API key / Embedding key 只出现在内存与 0600 文件中；绝不写日志、
//   绝不发给除目标引擎以外的地址，错误信息统一脱敏并截断 200 字。
// - 每个 HTTP 请求都带超时；fetchImpl 可注入，便于离线测试。
// - 已存在的 API key 先用 GET /knowledge-bases 验证；401 才重建，其他失败直接报错。
// - bootstrap.json 只存 kbId/embeddingModelId/tenantId/updatedAt，永不存任何密钥。
// - 名称匹配的 Embedding 模型已存在就复用；同一默认知识库只创建一次。
import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const DEFAULT_TIMEOUT_MS = 15_000
const KB_INDEXING_STRATEGY = {
  vector_enabled: true,
  keyword_enabled: true,
  wiki_enabled: false,
  graph_enabled: false
}

const int = (value, min, max, fallback) => {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

const clip = (text, max) => {
  const value = typeof text === 'string' ? text : String(text ?? '')
  if (value.length <= max) return value
  return max > 1 ? value.slice(0, max - 1) + '…' : value.slice(0, max)
}

function redact(text, secrets) {
  let out = String(text ?? '')
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < 8) continue
    out = out.split(secret).join('[redacted]')
  }
  return out
}

function errorText(err, secrets) {
  return clip(redact(`：${err?.message ?? err}`, secrets), 200)
}

// 服务端可能把 data 包成数组、{items}、{list} 或直接返回数组。
function listOf(body) {
  if (Array.isArray(body)) return body
  const data = body?.data
  if (Array.isArray(data)) return data
  if (Array.isArray(data?.items)) return data.items
  if (Array.isArray(data?.list)) return data.list
  if (Array.isArray(body?.items)) return body.items
  return []
}

async function readSecret(path) {
  try {
    const value = await readFile(path, 'utf8')
    await chmod(path, 0o600).catch(() => {})
    const trimmed = value.trim()
    return trimmed === '' ? null : trimmed
  } catch (err) {
    if (err?.code === 'ENOENT') return null
    throw err
  }
}

async function writeSecret(path, content) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content, { mode: 0o600 })
  await chmod(path, 0o600).catch(() => {})
}

async function readBootstrapJson(path) {
  try {
    const value = JSON.parse(await readFile(path, 'utf8'))
    return value && typeof value === 'object' ? value : null
  } catch {
    return null
  }
}

function resolveBaseUrl(manager, config) {
  const candidate =
    (typeof manager?.baseUrl === 'string' && manager.baseUrl) ||
    (typeof manager?.getBaseUrl === 'function' && manager.getBaseUrl()) ||
    config.baseUrl ||
    ''
  const baseUrl = String(candidate).trim().replace(/\/+$/u, '')
  if (baseUrl === '') throw new Error('缺少引擎 baseUrl（manager 未启动且未提供 config.baseUrl）')
  return baseUrl
}

function makeHttp({ fetchImpl, baseUrl, timeoutMs, secrets }) {
  function httpError(label, res) {
    const body = clip(redact(String(res?.text ?? ''), secrets), 160)
    return new Error(clip(`${label}失败：HTTP ${res?.status}${body ? ` ${body}` : ''}`, 200))
  }

  async function request(method, path, options = {}) {
    const headers = { accept: 'application/json', ...(options.headers ?? {}) }
    if (options.body !== undefined) headers['content-type'] = 'application/json'
    let res
    try {
      res = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: AbortSignal.timeout(timeoutMs)
      })
    } catch (err) {
      throw new Error(
        clip(redact(`请求 ${method} ${path.split('?')[0]} 失败${errorText(err, secrets)}`, secrets), 200)
      )
    }
    const text = await res.text()
    let json = null
    try {
      json = text === '' ? null : JSON.parse(text)
    } catch {
      json = null
    }
    return { status: res.status, ok: res.ok, json, text }
  }

  return { request, httpError }
}

async function ensureSetupToken(path) {
  const existing = await readSecret(path)
  if (existing !== null) return existing
  const token = randomBytes(32).toString('hex')
  await writeSecret(path, token)
  return token
}

async function findEmbeddingModel(http, apiKey, name) {
  if (!name) return null
  try {
    const res = await http.request('GET', '/api/v1/models?type=embedding', {
      headers: { 'X-API-Key': apiKey }
    })
    if (!res.ok) return null
    const wanted = String(name)
    return (
      listOf(res.json).find(
        (model) =>
          String(model?.name ?? '') === wanted &&
          (model?.type === undefined || String(model.type).toLowerCase() === 'embedding')
      ) ?? null
    )
  } catch {
    // 列表格式/网络失败都继续尝试创建；重复模型由服务端判定。
    return null
  }
}

async function findSummaryModel(http, apiKey) {
  try {
    const res = await http.request('GET', '/api/v1/models', {
      headers: { 'X-API-Key': apiKey }
    })
    if (!res.ok) return null
    const model = listOf(res.json).find(
      (item) =>
        item &&
        typeof item === 'object' &&
        String(item.id ?? '') !== '' &&
        (String(item.type ?? '') === 'KnowledgeQA' || String(item.type ?? '') === 'chat') &&
        (item.status === undefined || String(item.status) === 'active')
    )
    return model ? String(model.id) : null
  } catch {
    return null
  }
}

async function createEmbeddingModel(http, apiKey, embedding, embeddingKey, logger, secrets) {
  if (!embedding?.model) throw new Error('embedding.model 未配置')
  if (!embedding?.baseUrl) throw new Error('embedding.baseUrl 未配置')
  const body = {
    name: embedding.model,
    type: 'Embedding',
    source: 'remote',
    display_name: embedding.displayName ?? embedding.model,
    description: embedding.description ?? 'ChatLuna 自动配置的 Embedding 模型',
    parameters: {
      base_url: embedding.baseUrl,
      api_key: embeddingKey ?? '',
      interface_type: 'openai',
      provider: 'openai',
      embedding_parameters: {
        dimension: Number.isFinite(Number(embedding.dimension))
          ? Math.trunc(Number(embedding.dimension))
          : undefined
      }
    }
  }
  const res = await http.request('POST', '/api/v1/models', {
    headers: { 'X-API-Key': apiKey },
    body
  })
  if (!res.ok) throw http.httpError('创建 Embedding 模型', res)
  const id = res.json?.data?.id ?? res.json?.id
  if (id === undefined || id === null || String(id) === '') {
    throw new Error('创建 Embedding 模型未返回 id')
  }
  logger?.info?.('chatluna-kb: 已创建 Embedding 模型记录')
  return String(id)
}

/**
 * @param {{ manager?: { baseUrl?: string }, config?: object, logger?: object }} params
 * @returns {Promise<{ token: string|null, apiKey: string, apiKeyFile: string, kbId: string,
 *   embeddingModelId: string|null, tenantId: string|number|null, baseUrl: string }>}
 */
export async function ensureBootstrap({ manager, config = {}, logger } = {}) {
  const dataDir = typeof config.dataDir === 'string' ? config.dataDir.trim() : ''
  if (dataDir === '') throw new Error('bootstrap.dataDir 未配置')
  const kbName = typeof config.kbName === 'string' && config.kbName.trim() !== ''
    ? config.kbName.trim()
    : '默认知识库'
  const setupTokenFile =
    String(config.setupTokenFile ?? '').trim() || join(dataDir, 'setup-token')
  const apiKeyFile = join(dataDir, 'api-key')
  const bootstrapFile = join(dataDir, 'bootstrap.json')
  const fetchImpl = config.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') throw new Error('缺少 fetch 实现')
  const timeoutMs = int(config.timeoutMs, 1_000, 120_000, DEFAULT_TIMEOUT_MS)

  await mkdir(dataDir, { recursive: true })
  const setupToken = await ensureSetupToken(setupTokenFile)
  const baseUrl = resolveBaseUrl(manager, config)

  const secrets = new Set([setupToken])
  const http = makeHttp({ fetchImpl, baseUrl, timeoutMs, secrets })
  const persisted = await readBootstrapJson(bootstrapFile)

  // ---- 1. auto-setup ----
  let token = null
  let tenantId = persisted?.tenantId ?? null
  let autoSetupError = null
  try {
    const res = await http.request('POST', '/api/v1/auth/auto-setup', {
      headers: { 'X-WeKnora-Desktop-Token': setupToken },
      body: {}
    })
    if (!res.ok) throw http.httpError('auto-setup', res)
    const root = res.json?.data ?? res.json ?? {}
    token = root.token ?? res.json?.token ?? null
    const user = root.user ?? res.json?.user
    const activeTenant = root.active_tenant ?? root.activeTenant ?? res.json?.active_tenant
    const picked = user?.tenant_id ?? user?.tenantId ?? activeTenant?.id
    if (picked !== undefined && picked !== null) tenantId = picked
    if (typeof token === 'string' && token !== '') secrets.add(token)
    logger?.info?.('chatluna-kb: auto-setup 完成')
  } catch (err) {
    autoSetupError = err
    logger?.warn?.(`chatluna-kb: auto-setup 失败${errorText(err, secrets)}`)
  }

  // ---- 2. API Key（复用 / 401 重建）----
  let apiKey = await readSecret(apiKeyFile)
  let kbList = null
  let keyValid = false
  if (apiKey !== null) {
    secrets.add(apiKey)
    const probe = await http.request('GET', '/api/v1/knowledge-bases', {
      headers: { 'X-API-Key': apiKey }
    })
    if (probe.ok) {
      keyValid = true
      kbList = listOf(probe.json)
    } else if (probe.status !== 401) {
      throw http.httpError('读取知识库列表', probe)
    }
  }

  if (!keyValid) {
    if (autoSetupError) throw autoSetupError
    if (typeof token !== 'string' || token === '') {
      throw new Error('auto-setup 未返回 token，无法创建 API key')
    }
    if (tenantId === null || tenantId === undefined || String(tenantId) === '') {
      throw new Error('auto-setup 未返回 tenant_id，无法创建 API key')
    }
    const res = await http.request(
      'POST',
      `/api/v1/tenants/${encodeURIComponent(String(tenantId))}/api-keys`,
      {
        headers: { Authorization: `Bearer ${token}` },
        body: { name: 'chatluna-kb', full_access: true }
      }
    )
    if (!res.ok) throw http.httpError('创建 API key', res)
    const created = res.json?.data?.token ?? res.json?.token
    if (created === undefined || created === null || String(created) === '') {
      throw new Error('创建 API key 未返回 token')
    }
    apiKey = String(created)
    secrets.add(apiKey)
    await writeSecret(apiKeyFile, apiKey)
    kbList = null
    logger?.info?.('chatluna-kb: 已签发新的 API key')
  }

  const apiKeyHeader = { 'X-API-Key': apiKey }

  if (kbList === null) {
    const res = await http.request('GET', '/api/v1/knowledge-bases', { headers: apiKeyHeader })
    if (!res.ok) throw http.httpError('读取知识库列表', res)
    kbList = listOf(res.json)
  }

  // ---- 3. Embedding 模型（可选）----
  let embeddingModelId = persisted?.embeddingModelId
    ? String(persisted.embeddingModelId)
    : null
  const embedding = config.embedding
  if (embedding && typeof embedding === 'object') {
    let embeddingKey = null
    if (embedding.apiKeyFile) {
      embeddingKey = await readSecret(embedding.apiKeyFile)
      if (embeddingKey === null) throw new Error('embedding.apiKeyFile 不存在或为空')
      secrets.add(embeddingKey)
    }
    const existing = await findEmbeddingModel(http, apiKey, embedding.model)
    if (existing?.id !== undefined && existing?.id !== null && String(existing.id) !== '') {
      embeddingModelId = String(existing.id)
    } else {
      embeddingModelId = await createEmbeddingModel(
        http,
        apiKey,
        embedding,
        embeddingKey,
        logger,
        secrets
      )
    }
  }

  // The WeKnora KB list marks a KB uninitialized until a summary (chat)
  // model is bound, even though indexing only needs the embedding model.
  // Bind the workspace's first active KnowledgeQA model when one exists.
  const summaryModelId = await findSummaryModel(http, apiKey)

  // ---- 4. 默认知识库 ----
  let kb = kbList.find((item) => item && typeof item === 'object' && item.id !== undefined) ?? null
  if (!kb) {
    const body = { name: kbName }
    if (embeddingModelId !== null) body.embedding_model_id = embeddingModelId
    if (summaryModelId !== null) body.summary_model_id = summaryModelId
    body.indexing_strategy = { ...KB_INDEXING_STRATEGY }
    const res = await http.request('POST', '/api/v1/knowledge-bases', {
      headers: apiKeyHeader,
      body
    })
    if (!res.ok) throw http.httpError('创建默认知识库', res)
    kb = res.json?.data ?? res.json
    if (!kb || typeof kb !== 'object' || kb.id === undefined || kb.id === null) {
      throw new Error('创建知识库未返回 id')
    }
    logger?.info?.('chatluna-kb: 已创建默认知识库')
  } else if (
    (embeddingModelId !== null && !kb.embedding_model_id) ||
    (summaryModelId !== null && !kb.summary_model_id)
  ) {
    const body = {}
    if (embeddingModelId !== null && !kb.embedding_model_id) body.embedding_model_id = embeddingModelId
    if (summaryModelId !== null && !kb.summary_model_id) body.summary_model_id = summaryModelId
    const res = await http.request(
      'PUT',
      `/api/v1/knowledge-bases/${encodeURIComponent(String(kb.id))}`,
      { headers: apiKeyHeader, body }
    )
    if (res.ok) {
      Object.assign(kb, body)
    } else {
      logger?.warn?.(`chatluna-kb: 绑定默认知识库模型失败（HTTP ${res.status}），继续`)
    }
  }

  const kbId = String(kb.id)
  const record = {
    kbId,
    embeddingModelId: embeddingModelId ?? null,
    tenantId: tenantId ?? null,
    updatedAt: new Date().toISOString()
  }
  await writeSecret(bootstrapFile, `${JSON.stringify(record, null, 2)}\n`)

  return {
    token: typeof token === 'string' && token !== '' ? token : null,
    apiKey,
    apiKeyFile,
    kbId,
    embeddingModelId: embeddingModelId ?? null,
    tenantId: tenantId ?? null,
    baseUrl
  }
}
