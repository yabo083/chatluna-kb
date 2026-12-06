// chatluna-kb REST client — the single WeKnora access layer for the chatluna-kb plugin.
//
// No MCP, no LLM calls: every request goes through call() with the X-API-Key read from
// config.apiKeyFile at request time (never cached, never logged, never returned).
//
// Invariants (read before changing):
// - Bounded output: list_docs ≤50/page; search ≤30 hits, each content ≤700 chars;
//   read ≤20 chunks, each ≤900 chars, total ≤8000 chars; toc scans ≤400 chunks.
// - Uploads: realpath must stay inside mediaDir/extraRoots; extension whitelist; empty
//   files rejected; size checked before reading into memory; sha256 cache ≤500 entries;
//   duplicates are reported (local cache hit or server 409), never silently re-ingested.
// - No background work and no automatic scans; every call is model/user initiated.
// - summary_enabled is always false (ingesting must not trigger extra LLM consumption).
// - The API key never appears in tool results, errors, logs or tests.
import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, relative, sep } from 'node:path'

export const DOC_EXT = new Set([
  '.pdf', '.doc', '.docx', '.txt', '.md', '.markdown', '.csv', '.html', '.htm',
  '.xls', '.xlsx', '.ppt', '.pptx', '.epub', '.rtf', '.odt', '.ods', '.odp',
  // Phase C: mind maps, MHTML snapshots, images (OCR) and source/config files.
  // Never add executable binaries or archives (.exe/.jar/.zip stay out; .sh/.bash
  // are accepted only as plain text source files, matching the engine whitelist).
  '.xmind', '.mhtml', '.mht',
  '.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tif', '.tiff',
  '.json', '.yaml', '.yml', '.toml', '.xml', '.ini', '.conf', '.log',
  '.py', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.go', '.rs',
  '.java', '.c', '.cpp', '.cc', '.h', '.hpp', '.sh', '.bash', '.zsh',
  '.sql', '.css', '.scss', '.less', '.vue', '.svelte'
])
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const SEARCH_MAX = 30
export const DEFAULT_CHUNK_SIZE = 512
export const DEFAULT_CHUNK_OVERLAP = 80
const SEARCH_HIT_CHARS = 700
const READ_MAX_CHUNKS = 20
const READ_CHUNK_CHARS = 900
const READ_TOTAL_CHARS = 8000
const NAME_CACHE_MS = 60_000
const HASH_CACHE_MAX = 500
const TOC_PAGE_SIZE = 100
const TOC_SCAN_MAX = 400

const clip = (text, max) => {
  const value = typeof text === 'string' ? text : ''
  if (value.length <= max) return value
  // Keep the hard bound: the ellipsis counts against `max`.
  return max > 1 ? value.slice(0, max - 1) + '…' : value.slice(0, max)
}
const int = (value, min, max, fallback) => {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function safeName(title, fallback) {
  const picked = String(title ?? '').trim() === '' ? fallback : String(title).trim()
  const cleaned = picked.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').trim().slice(0, 120)
  if (cleaned === '') throw new Error('文件名不能为空')
  return cleaned
}

function folderOf(base) {
  const segments = String(base ?? '').split('/').filter((s) => s !== '' && s !== '.' && s !== '..')
  if (segments.length > 3) throw new Error('folder 最多 3 层')
  return segments.join('/')
}

// Accepts an attachment basename, an https URL, or an absolute path.
function mediaName(ref) {
  const raw = String(ref ?? '').trim()
  if (raw === '') throw new Error('file 不能为空')
  if (isAbsolute(raw)) return raw
  let candidate = raw
  if (/^https?:\/\//i.test(raw)) {
    try {
      candidate = new URL(raw).pathname
    } catch {
      throw new Error('URL 解析失败')
    }
  }
  const idx = candidate.lastIndexOf('/')
  return idx >= 0 ? candidate.slice(idx + 1) : candidate
}

// Pure: turn the caller's `file` argument into the candidate path to inspect.
export function resolveUploadSource(file, roots) {
  const name = mediaName(file)
  return isAbsolute(name) ? name : join(roots[0], name)
}

// Pure: symlink-resolved path must be strictly below one of the resolved roots.
export function isInsideRoots(real, realRoots) {
  return realRoots.some((root) => {
    const rel = relative(root, real)
    return rel !== '' && !rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel)
  })
}

// realpath + containment + regular/empty/size/extension checks. Never widens the old rules.
export async function assertUploadPath(target, roots, maxBytes, maxMb = maxBytes / (1024 * 1024)) {
  const real = await realpath(target)
  const realRoots = await Promise.all(roots.map((root) => realpath(root).catch(() => root)))
  if (!isInsideRoots(real, realRoots)) throw new Error('只允许上传媒体目录或白名单目录内的文件')
  const info = await stat(real)
  if (!info.isFile()) throw new Error('不是普通文件')
  if (info.size === 0) throw new Error('空文件')
  if (info.size > maxBytes) throw new Error(`文件 ${info.size} 字节，超过上限 ${maxMb} MB`)
  const ext = extname(real).toLowerCase()
  if (!DOC_EXT.has(ext)) throw new Error(`不支持的文件类型：${ext || '(无扩展名)'}`)
  return { real, size: info.size, ext }
}

// Keep only well-formed server entries; section reads depend on the index range being numeric.
function normalizeToc(list) {
  const out = []
  for (const entry of list) {
    if (entry === null || typeof entry !== 'object') continue
    const title = String(entry.title ?? '').trim()
    if (title === '') continue
    const start = Number(entry.start_chunk_index)
    const end = Number(entry.end_chunk_index)
    const startIndex = Number.isFinite(start) ? Math.max(0, Math.trunc(start)) : 0
    out.push({
      level: int(entry.level, 1, 6, 1),
      title,
      start_chunk_index: startIndex,
      start_chunk_id: entry.start_chunk_id ?? null,
      end_chunk_index: Number.isFinite(end) ? Math.max(startIndex, Math.trunc(end)) : startIndex,
      char_count: Number.isFinite(Number(entry.char_count)) ? Math.max(0, Math.trunc(Number(entry.char_count))) : 0
    })
  }
  return out
}

// Scan chunk contents for Markdown ATX headings (levels 1-4), ignoring fenced code blocks.
function sectionsFromChunks(chunks) {
  const sections = []
  const lengths = new Map()
  let fence = null
  let current = null
  let lastIndex = -1

  for (const chunk of chunks) {
    const idx = Number(chunk?.chunk_index)
    const at = Number.isFinite(idx) ? Math.trunc(idx) : lastIndex + 1
    lastIndex = at
    const content = typeof chunk?.content === 'string' ? chunk.content : ''
    lengths.set(at, (lengths.get(at) ?? 0) + content.length)

    for (const line of content.split('\n')) {
      const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(line)
      if (fence !== null) {
        // Only a fence of the same character closes the block.
        if (fenceMatch !== null && fenceMatch[1][0] === fence) fence = null
        continue
      }
      if (fenceMatch !== null) {
        fence = fenceMatch[1][0]
        continue
      }
      const heading = /^\s{0,3}(#{1,6})\s+(.+?)\s*$/.exec(line)
      if (heading === null) continue
      const level = heading[1].length
      if (level > 4) continue
      const title = heading[2].replace(/\s+#+\s*$/, '').trim()
      if (title === '') continue
      if (current !== null) current.end_chunk_index = Math.max(current.start_chunk_index, at - 1)
      current = {
        level,
        title,
        start_chunk_index: at,
        start_chunk_id: chunk?.id ?? null,
        end_chunk_index: at,
        char_count: 0
      }
      sections.push(current)
    }
  }

  for (const section of sections) {
    if (section === current) section.end_chunk_index = Math.max(lastIndex, section.start_chunk_index)
    let chars = 0
    for (let i = section.start_chunk_index; i <= section.end_chunk_index; i += 1) chars += lengths.get(i) ?? 0
    section.char_count = chars
  }
  return sections
}

function findSection(toc, title) {
  const needle = String(title ?? '').trim()
  if (needle === '') return null
  const exact = toc.find((entry) => entry.title === needle)
  if (exact !== undefined) return exact
  const lower = needle.toLowerCase()
  return toc.find((entry) => entry.title.toLowerCase().includes(lower)) ?? null
}

export function createClient(ctx, config) {
  const base = String(config.baseUrl ?? '').replace(/\/+$/, '')
  const defaultKb = String(config.knowledgeBaseId ?? '').trim()
  const maxMb = Math.max(1, Number(config.maxMb) || 50)
  const maxBytes = maxMb * 1024 * 1024
  const timeoutMs = int(config.timeoutMs, 1000, 600_000, 15_000)
  const connectTimeoutMs = int(config.connectTimeoutMs, 100, 60_000, 3000)
  const uploadTimeoutMs = int(config.uploadTimeoutMs, 1000, 900_000, 180_000)
  const fetchImpl = typeof config.fetchImpl === 'function' ? config.fetchImpl : globalThis.fetch
  const reranker = config.reranker ?? null
  const roots = [config.mediaDir, ...(config.extraRoots ?? [])].filter((p) => typeof p === 'string' && p !== '')
  const nameCache = new Map()
  const hashCache = new Map()

  async function apiKey() {
    const raw = await readFile(config.apiKeyFile, 'utf8')
    const key = raw.trim()
    if (key === '') throw new Error(`${config.apiKeyFile} 为空`)
    return key
  }

  function explain(status, json, text) {
    const upstream = typeof json?.error?.message === 'string' ? json.error.message : clip(text, 160)
    if (status === 401 || status === 403) return `WeKnora 拒绝访问（HTTP ${status}）：检查 ${config.apiKeyFile} 的权限${upstream ? `（${upstream}）` : ''}`
    if (status === 404) return `WeKnora 找不到对象（HTTP 404）${upstream ? `：${upstream}` : ''}；先用 list_kbs / list_docs 确认 id`
    if (status === 413) return `WeKnora 拒绝：文件超过服务端上限${upstream ? `（${upstream}）` : ''}`
    if (status >= 500) return `WeKnora 服务端错误（HTTP ${status}）${upstream ? `：${upstream}` : ''}；可稍后重试`
    return `WeKnora 请求失败（HTTP ${status}）${upstream ? `：${upstream}` : ''}`
  }

  // Errors that mean "the engine is not reachable at all" never carry the API key: the
  // message only names the sanitized base origin so it is safe to show to users and logs.
  function unavailable(reason) {
    const origin = (() => {
      try {
        const parsed = new URL(base)
        return `${parsed.protocol}//${parsed.host}`
      } catch {
        return base
      }
    })()
    const error = new Error(`知识库引擎不可用（${origin}）：${reason}`)
    error.code = 'KB_ENGINE_UNAVAILABLE'
    return error
  }

  function networkReason(error) {
    if (error?.name === 'TimeoutError') return '请求超时'
    const code = error?.code ?? error?.cause?.code
    if (code === 'ECONNREFUSED') return '连接被拒绝'
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return '域名解析失败'
    if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return '网络不可达'
    if (code === 'ECONNRESET') return '连接被重置'
    if (code === 'ETIMEDOUT') return '连接超时'
    if (error?.name === 'AbortError') return '请求超时'
    return '无法连接'
  }

  async function call(path, { method = 'GET', query, json, form, timeout = timeoutMs, allow = [409] } = {}) {
    let url = `${base}/api/v1${path}`
    if (query !== undefined) {
      const qs = new URLSearchParams()
      for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v))
      if ([...qs].length > 0) url += `?${qs}`
    }
    const headers = { 'X-API-Key': await apiKey() }
    let body = form
    if (json !== undefined) {
      headers['Content-Type'] = 'application/json'
      body = JSON.stringify(json)
    }
    // Two-phase budget: the connect phase is capped at min(connectTimeoutMs, timeout); once the
    // response headers arrive only the request budget remains. Uploads keep uploadTimeoutMs.
    const controller = new AbortController()
    let connectExpired = false
    let requestExpired = false
    const connectTimer = setTimeout(() => {
      connectExpired = true
      controller.abort()
    }, Math.min(connectTimeoutMs, timeout))
    const requestTimer = setTimeout(() => {
      requestExpired = true
      controller.abort()
    }, timeout)
    connectTimer.unref?.()
    requestTimer.unref?.()
    try {
      let res
      try {
        res = await fetchImpl(url, { method, headers, body, signal: controller.signal })
      } catch (err) {
        throw unavailable(connectExpired ? '连接超时' : requestExpired ? '请求超时' : networkReason(err))
      }
      clearTimeout(connectTimer)
      let text
      try {
        text = await res.text()
      } catch (err) {
        throw unavailable(requestExpired ? '请求超时' : networkReason(err))
      }
      let parsed = null
      try {
        parsed = JSON.parse(text)
      } catch {
        // non-JSON body: keep text for the error message
      }
      if (!res.ok && !allow.includes(res.status)) throw new Error(explain(res.status, parsed, text))
      return { status: res.status, json: parsed, text }
    } finally {
      clearTimeout(connectTimer)
      clearTimeout(requestTimer)
    }
  }

  async function listKbsRaw() {
    const { json } = await call('/knowledge-bases', { query: { page: 1, page_size: 100 } })
    return Array.isArray(json?.data) ? json.data : []
  }

  async function listModelsRaw() {
    try {
      const { json } = await call('/models')
      if (Array.isArray(json?.data)) return json.data
      if (Array.isArray(json)) return json
    } catch {
      // Model discovery is best-effort: a KB can still be created without bindings.
    }
    return []
  }

  function pickModelId(models, accept) {
    const found = models.find((model) => {
      if (model === null || typeof model !== 'object') return false
      if (typeof model.id !== 'string' || model.id.trim() === '') return false
      if (model.status !== undefined && String(model.status).toLowerCase() !== 'active') return false
      return accept(String(model.type ?? '').toLowerCase())
    })
    return found === undefined ? '' : found.id.trim()
  }

  // Creates a KB with the engine's default models and Chinese-friendly chunking.
  // Callers must enforce permission (direct chat + '*') before invoking this.
  // The summary model is bound only because the engine's KB UI/initialization expects
  // one; every ingest/reparse path still sends process_config.summary_enabled=false,
  // so binding it never triggers an extra summary LLM call.
  async function createKb(input = {}) {
    const name = String(input.name ?? '').trim()
    if (name === '') throw new Error('name 不能为空')
    if (name.length > 120) throw new Error('name 最多 120 个字符')
    const description = String(input.description ?? '').trim()
    let embeddingModelId = String(input.embedding_model_id ?? input.embeddingModelId ?? '').trim()
    let summaryModelId = String(input.summary_model_id ?? input.summaryModelId ?? '').trim()
    if (embeddingModelId === '' || summaryModelId === '') {
      const models = await listModelsRaw()
      if (embeddingModelId === '') {
        embeddingModelId = pickModelId(models, (type) => type === 'embedding')
      }
      if (summaryModelId === '') {
        summaryModelId = pickModelId(models, (type) => type === 'knowledgeqa' || type === 'chat')
      }
    }
    const body = {
      name,
      chunking_config: { chunk_size: DEFAULT_CHUNK_SIZE, chunk_overlap: DEFAULT_CHUNK_OVERLAP },
      indexing_strategy: { vector_enabled: true, keyword_enabled: true, wiki_enabled: false, graph_enabled: false }
    }
    if (description !== '') body.description = description
    if (embeddingModelId !== '') body.embedding_model_id = embeddingModelId
    if (summaryModelId !== '') body.summary_model_id = summaryModelId
    const { json } = await call('/knowledge-bases', { method: 'POST', json: body })
    const kb = json?.data ?? json
    if (kb === null || typeof kb !== 'object' || kb.id === undefined || kb.id === null) {
      throw new Error('创建知识库未返回 id')
    }
    return {
      ok: true,
      knowledge_base_id: String(kb.id),
      name: kb.name ?? name,
      description: kb.description ?? description,
      embedding_model_id: kb.embedding_model_id ?? (embeddingModelId || null),
      summary_model_id: kb.summary_model_id ?? (summaryModelId || null),
      chunk_size: DEFAULT_CHUNK_SIZE,
      chunk_overlap: DEFAULT_CHUNK_OVERLAP
    }
  }

  async function resolveKb(requested) {
    const raw = String(requested ?? '').trim()
    if (raw === '') {
      if (defaultKb === '') throw new Error('没有指定知识库，也没有配置默认知识库')
      return defaultKb
    }
    if (UUID.test(raw)) return raw
    const cached = nameCache.get(raw.toLowerCase())
    if (cached !== undefined && Date.now() - cached.at < NAME_CACHE_MS) return cached.id
    const list = await listKbsRaw()
    const found = list.find((item) => String(item?.name ?? '').trim().toLowerCase() === raw.toLowerCase())
    if (found === undefined) {
      const names = list.slice(0, 20).map((item) => item?.name).filter((n) => typeof n === 'string')
      throw new Error(`找不到知识库「${raw}」；可用：${names.join('、') || '(无)'}`)
    }
    nameCache.set(raw.toLowerCase(), { id: found.id, at: Date.now() })
    return found.id
  }

  function rememberHash(hash, knowledgeId) {
    hashCache.set(hash, { id: knowledgeId, at: Date.now() })
    if (hashCache.size > HASH_CACHE_MAX) {
      const oldest = [...hashCache.entries()].sort((a, b) => a[1].at - b[1].at)[0]
      if (oldest !== undefined) hashCache.delete(oldest[0])
    }
  }

  async function getKnowledge(knowledgeId) {
    const id = String(knowledgeId ?? '').trim()
    if (id === '') throw new Error('knowledge_id 不能为空')
    const { json } = await call(`/knowledge/${encodeURIComponent(id)}`)
    const doc = json?.data
    if (doc === null || typeof doc !== 'object' || doc.id === undefined) throw new Error(`找不到知识（knowledge_id=${id}）`)
    return {
      id: doc.id,
      title: doc.title ?? null,
      knowledge_base_id: doc.knowledge_base_id ?? null,
      parse_status: doc.parse_status ?? null,
      file_name: doc.file_name ?? null
    }
  }

  async function listDocs(input) {
    const kbId = await resolveKb(input.knowledge_base)
    const page = int(input.page, 1, 10_000, 1)
    const pageSize = int(input.page_size, 1, 50, 20)
    const query = { page, page_size: pageSize, keyword: input.keyword, parse_status: input.parse_status }
    const { json } = await call(`/knowledge-bases/${encodeURIComponent(kbId)}/knowledge`, { query })
    const list = Array.isArray(json?.data) ? json.data : []
    const total = typeof json?.total === 'number' ? json.total : list.length
    return {
      knowledge_base_id: kbId,
      total,
      page,
      page_size: pageSize,
      has_more: page * pageSize < total,
      documents: list.slice(0, pageSize).map((doc) => ({
        knowledge_id: doc.id,
        title: clip(doc.title, 120),
        file_name: clip(doc.file_name, 120),
        file_type: doc.file_type,
        parse_status: doc.parse_status,
        enabled: doc.enable_status,
        created_at: doc.created_at
      }))
    }
  }

  async function search(input) {
    const kbId = await resolveKb(input.knowledge_base)
    const text = String(input.query_text ?? input.query ?? '').trim()
    if (text === '') throw new Error('query_text 不能为空')
    const limit = int(input.limit, 1, SEARCH_MAX, 10)
    const mode = String(input.mode ?? 'hybrid').toLowerCase()
    // Validate before plan(): an illegal mode (direct client callers can bypass the tool
    // schema) must never reserve a half-open probe or touch the reranker.
    if (mode !== 'hybrid' && mode !== 'semantic' && mode !== 'keyword') {
      throw new Error('mode 只能是 hybrid / semantic / keyword')
    }
    const planned = reranker?.plan(limit, mode, input.rerank) ?? null
    // Over-sample only when the reranker actually plans to run; every skip path keeps
    // today's exact match_count so a disabled reranker costs nothing extra.
    const matchCount = planned?.enabled === true
      ? Math.max(limit, Number(planned.matchCount) || 0)
      : limit
    const body = { query_text: text, match_count: matchCount }
    if (mode === 'semantic') body.disable_keywords_match = true
    else if (mode === 'keyword') body.disable_vector_match = true
    if (Array.isArray(input.knowledge_ids) && input.knowledge_ids.length > 0) {
      body.knowledge_ids = input.knowledge_ids.map((id) => String(id).trim()).filter((id) => id !== '').slice(0, 50)
    }
    const { json } = await call(`/knowledge-bases/${encodeURIComponent(kbId)}/hybrid-search`, { method: 'POST', json: body })
    const rawHits = Array.isArray(json?.data) ? json.data : []
    let reranked
    if (reranker === null) {
      reranked = { hits: rawHits, meta: { reranked: false } }
    } else {
      try {
        reranked = await reranker.apply(text, rawHits, limit, planned)
      } catch {
        // The reranker is fail-open by contract; keep kb_read.search working even if a
        // replacement implementation breaks that contract.
        reranked = {
          hits: rawHits,
          meta: { reranked: false, rerank_degraded: true, rerank_reason: 'internal_error' }
        }
      }
    }
    const hits = Array.isArray(reranked.hits) ? reranked.hits : rawHits
    const results = hits.slice(0, limit).map((hit) => {
      const content = typeof hit.content === 'string' && hit.content !== '' ? hit.content : hit.matched_content
      const rrfScore = typeof hit.score === 'number' ? Math.round(hit.score * 1000) / 1000 : hit.score
      const rerankScore = typeof hit.rerank_score === 'number' && Number.isFinite(hit.rerank_score)
        ? Math.round(hit.rerank_score * 1000) / 1000
        : undefined
      return {
        chunk_id: hit.id,
        knowledge_id: hit.knowledge_id,
        knowledge_title: clip(hit.knowledge_title, 120),
        knowledge_filename: clip(hit.knowledge_filename, 120) || undefined,
        chunk_index: hit.chunk_index,
        score: rerankScore ?? rrfScore,
        ...(rerankScore !== undefined ? { base_score: rrfScore, rerank_score: rerankScore } : {}),
        content: clip(content, SEARCH_HIT_CHARS),
        truncated: typeof content === 'string' && content.length > SEARCH_HIT_CHARS
      }
    })
    const meta = reranked.meta !== null && typeof reranked.meta === 'object' ? reranked.meta : {}
    const reason = typeof meta.rerank_reason === 'string' && meta.rerank_reason !== '' ? meta.rerank_reason : undefined
    return {
      knowledge_base_id: kbId,
      mode,
      count: results.length,
      results,
      // Additive observability fields; the pre-rerank shape above is untouched.
      reranked: meta.reranked === true,
      rerank_degraded: meta.rerank_degraded === true,
      ...(reason !== undefined ? { rerank_reason: reason } : {})
    }
  }

  // GET /knowledge/:id/toc, falling back to a bounded client-side scan of /chunks when the
  // backend predates the endpoint (mode: 'external' on upstream WeKnora).
  async function toc(knowledgeId) {
    const id = String(knowledgeId ?? '').trim()
    if (id === '') throw new Error('knowledge_id 不能为空')

    try {
      const { json } = await call(`/knowledge/${encodeURIComponent(id)}/toc`)
      if (Array.isArray(json?.data?.toc)) {
        return { knowledge_id: id, toc: normalizeToc(json.data.toc), source: 'server', degraded: false, scanned_chunks: 0 }
      }
    } catch {
      // Non-2xx (e.g. 404 on older builds) or a malformed answer: degrade below.
    }

    const chunks = []
    let total = null
    for (let page = 1; chunks.length < TOC_SCAN_MAX; page += 1) {
      const { json } = await call(`/chunks/${encodeURIComponent(id)}`, { query: { page, page_size: TOC_PAGE_SIZE } })
      const list = Array.isArray(json?.data) ? json.data : []
      if (typeof json?.total === 'number') total = json.total
      for (const chunk of list.slice(0, TOC_SCAN_MAX - chunks.length)) chunks.push(chunk)
      if (list.length === 0) break
      if (total !== null && chunks.length >= total) break
      if (list.length < TOC_PAGE_SIZE) break
    }

    return {
      knowledge_id: id,
      toc: sectionsFromChunks(chunks),
      source: 'client',
      degraded: true,
      scanned_chunks: chunks.length,
      truncated: total !== null && total > chunks.length
    }
  }

  async function metaOf(knowledgeId) {
    const { json } = await call(`/knowledge/${encodeURIComponent(knowledgeId)}`)
    return json?.data ?? {}
  }

  async function readDoc(input) {
    const knowledgeId = String(input.knowledge_id ?? '').trim()
    if (knowledgeId === '') throw new Error('knowledge_id 不能为空')
    const sectionTitle = String(input.section ?? '').trim()

    if (sectionTitle !== '') {
      const tree = await toc(knowledgeId)
      const section = findSection(tree.toc, sectionTitle)
      if (section === null) throw new Error(`SECTION_NOT_FOUND: ${sectionTitle}`)

      const meta = await metaOf(knowledgeId)
      const limit = int(input.limit, 1, READ_MAX_CHUNKS, 20)
      const offset = int(input.offset, 0, 10_000_000, 0)
      const startIndex = section.start_chunk_index
      const endIndex = Math.max(startIndex, section.end_chunk_index)
      const total = endIndex - startIndex + 1
      const effective = startIndex + offset
      const head = {
        knowledge_id: knowledgeId,
        title: clip(meta.title, 120),
        mode: 'section',
        section: {
          title: section.title,
          level: section.level,
          start_chunk_index: section.start_chunk_index,
          end_chunk_index: section.end_chunk_index
        },
        total
      }
      if (effective > endIndex) return { ...head, offset, limit, count: 0, truncated: false, next_offset: null, chunks: [] }

      // offset counts chunks inside the section; page = floor(position / limit) + 1.
      const page = Math.floor(effective / limit) + 1
      const { json } = await call(`/chunks/${encodeURIComponent(knowledgeId)}`, { query: { page, page_size: limit } })
      const list = Array.isArray(json?.data) ? json.data : []
      let budget = READ_TOTAL_CHARS
      let clipped = false
      const chunks = []
      for (const chunk of list) {
        const index = Number(chunk?.chunk_index)
        if (!Number.isFinite(index) || index < effective || index > endIndex) continue
        if (chunks.length >= limit || budget <= 0) break
        const raw = typeof chunk.content === 'string' ? chunk.content : ''
        const allowed = Math.min(READ_CHUNK_CHARS, budget)
        if (raw.length > allowed) clipped = true
        const content = clip(raw, allowed)
        budget -= content.length
        chunks.push({ chunk_id: chunk.id, chunk_index: chunk.chunk_index, chunk_type: chunk.chunk_type, content })
      }
      const consumed = offset + chunks.length
      const truncated = clipped || consumed <= endIndex - startIndex
      return {
        ...head,
        offset,
        limit,
        count: chunks.length,
        truncated,
        next_offset: truncated ? consumed : null,
        chunks
      }
    }

    const limit = int(input.limit, 1, READ_MAX_CHUNKS, 10)
    const meta = await metaOf(knowledgeId)
    const kbId = String(meta.knowledge_base_id ?? '').trim()

    // Query mode has no REST full-scan equivalent: degrade to keyword retrieval inside this document,
    // which returns the best matching chunks (bounded) instead of every match in reading order.
    const q = String(input.query ?? '').trim()
    if (q !== '') {
      if (kbId === '') throw new Error('无法确定该文档所属知识库，不能按 query 检索')
      const { json } = await call(`/knowledge-bases/${encodeURIComponent(kbId)}/hybrid-search`, {
        method: 'POST',
        json: { query_text: q, match_count: limit, knowledge_ids: [knowledgeId], disable_vector_match: true }
      })
      const hits = Array.isArray(json?.data) ? json.data : []
      let budget = READ_TOTAL_CHARS
      const chunks = []
      for (const hit of hits) {
        if (chunks.length >= limit || budget <= 0) break
        const content = clip(hit.content ?? hit.matched_content, Math.min(READ_CHUNK_CHARS, budget))
        budget -= content.length
        chunks.push({ chunk_id: hit.id, chunk_index: hit.chunk_index, score: hit.score, content })
      }
      return {
        knowledge_id: knowledgeId,
        title: clip(meta.title, 120),
        mode: 'query',
        degraded: true,
        note: 'query 模式由文档内关键词召回实现：只返回最相关的分块，不是按阅读顺序全文扫描；需要顺序翻页请用 offset/limit。',
        count: chunks.length,
        truncated: hits.length > chunks.length,
        chunks
      }
    }

    // offset counts chunks, not characters: page = floor(offset / limit) + 1.
    const offset = int(input.offset, 0, 10_000_000, 0)
    const page = Math.floor(offset / limit) + 1
    const { json } = await call(`/chunks/${encodeURIComponent(knowledgeId)}`, { query: { page, page_size: limit } })
    const list = Array.isArray(json?.data) ? json.data : []
    const total = typeof json?.total === 'number' ? json.total : null
    let budget = READ_TOTAL_CHARS
    const chunks = []
    for (const chunk of list.slice(0, limit)) {
      if (budget <= 0) break
      const content = clip(chunk.content, Math.min(READ_CHUNK_CHARS, budget))
      budget -= content.length
      chunks.push({ chunk_id: chunk.id, chunk_index: chunk.chunk_index, chunk_type: chunk.chunk_type, content })
    }
    const nextOffset = offset + chunks.length
    return {
      knowledge_id: knowledgeId,
      title: clip(meta.title, 120),
      mode: 'offset',
      offset,
      limit,
      total,
      count: chunks.length,
      truncated: total !== null ? nextOffset < total : list.length >= limit,
      next_offset: total !== null ? (nextOffset < total ? nextOffset : null) : list.length >= limit ? nextOffset : null,
      chunks
    }
  }

  async function uploadFile(input) {
    const target = resolveUploadSource(input.file, roots)
    const { real, ext: srcExt } = await assertUploadPath(target, roots, maxBytes, maxMb)

    const data = await readFile(real)
    const hash = createHash('sha256').update(data).digest('hex')
    const known = hashCache.get(hash)
    if (known !== undefined) return { ok: true, duplicate: true, knowledge_id: known.id, note: '同内容此前已入库（本地 sha256 缓存）' }
  
    const kbId = await resolveKb(input.knowledge_base ?? input.knowledgeBase)
    let filename = safeName(input.title, basename(real))
    if (!DOC_EXT.has(extname(filename).toLowerCase())) filename += srcExt
    const folder = folderOf(input.folder ?? config.folder)
    const form = new FormData()
    form.append('file', new Blob([data]), filename)
    form.append('fileName', folder === '' ? filename : `${folder}/${filename}`)
    form.append('channel', 'chatluna-bot')
    form.append('process_config', JSON.stringify({ summary_enabled: false }))
    const { status, json, text } = await call(`/knowledge-bases/${encodeURIComponent(kbId)}/knowledge/file`, {
      method: 'POST', form, timeout: uploadTimeoutMs, allow: [409]
    })
    if (status === 409) {
      const existing = json?.data
      if (existing?.id) rememberHash(hash, existing.id)
      return { ok: true, duplicate: true, knowledge_id: existing?.id ?? null, title: existing?.title ?? null, note: '服务端判定重复（同名同内容），未新建' }
    }
    const doc = json?.data
    if (!doc?.id) throw new Error(`上传返回异常：${clip(text, 160)}`)
    rememberHash(hash, doc.id)
    return {
      ok: true,
      duplicate: false,
      knowledge_id: doc.id,
      knowledge_base_id: kbId,
      title: doc.title,
      file_name: doc.file_name,
      parse_status: doc.parse_status,
      note: '已提交解析；用 list_docs 或 read 查看 parse_status'
    }
  }

  async function ingestText(input) {
    const kbId = await resolveKb(input.knowledge_base ?? input.knowledgeBase)
    const title = safeName(input.title, '未命名笔记')
    const content = typeof input.content === 'string' ? input.content : ''
    if (content.trim() === '') throw new Error('content 不能为空')
    if (content.length > 500_000) throw new Error(`文本 ${content.length} 字符，超过上限 50 万`)
    const { json } = await call(`/knowledge-bases/${encodeURIComponent(kbId)}/knowledge/manual`, {
      method: 'POST',
      // The engine defaults summary_enabled to true when omitted; ingestion must never
      // spend an extra summary LLM call, even though createKb binds a summary model for the UI.
      json: { title, content, status: 'publish', channel: 'chatluna-bot', process_config: { summary_enabled: false } }
    })
    const doc = json?.data
    return { ok: true, knowledge_id: doc?.id ?? null, knowledge_base_id: kbId, title: doc?.title ?? title, parse_status: doc?.parse_status ?? null }
  }

  async function ingestUrl(input) {
    const kbId = await resolveKb(input.knowledge_base ?? input.knowledgeBase)
    const url = String(input.url ?? '').trim()
    if (!/^https?:\/\//i.test(url)) throw new Error('url 必须是 http(s) 地址')
    try {
      new URL(url)
    } catch {
      throw new Error('url 解析失败')
    }
    const body = { url, channel: 'chatluna-bot', process_config: { summary_enabled: false } }
    if (typeof input.title === 'string' && input.title.trim() !== '') body.title = safeName(input.title, '')
    const { status, json } = await call(`/knowledge-bases/${encodeURIComponent(kbId)}/knowledge/url`, {
      method: 'POST', json: body, allow: [409]
    })
    if (status === 409) return { ok: true, duplicate: true, knowledge_id: json?.data?.id ?? null, note: '同一 URL 已导入过' }
    const doc = json?.data
    return { ok: true, duplicate: false, knowledge_id: doc?.id ?? null, knowledge_base_id: kbId, title: doc?.title ?? null, parse_status: doc?.parse_status ?? null }
  }

  async function reparse(input) {
    const ids = Array.isArray(input.knowledge_ids)
      ? input.knowledge_ids.map((id) => String(id).trim()).filter((id) => id !== '')
      : []
    if (ids.length === 0 && typeof input.knowledge_id === 'string' && input.knowledge_id.trim() !== '') ids.push(input.knowledge_id.trim())
    if (ids.length === 0) throw new Error('knowledge_id 或 knowledge_ids 至少给一个')
    if (ids.length > 200) throw new Error('一次最多 200 条')
    if (ids.length === 1 && input.knowledge_base === undefined) {
      const { json } = await call(`/knowledge/${encodeURIComponent(ids[0])}/reparse`, {
        method: 'POST',
        json: { process_config: { summary_enabled: false } }
      })
      return { ok: true, submitted: 1, knowledge_id: ids[0], parse_status: json?.data?.parse_status ?? null, note: '重解析已提交' }
    }
    const kbId = await resolveKb(input.knowledge_base)
    const { json } = await call('/knowledge/batch-reparse', {
      method: 'POST',
      json: { kb_id: kbId, ids, process_config: { summary_enabled: false } }
    })
    return { ok: true, knowledge_base_id: kbId, submitted: json?.data?.reparse_count ?? ids.length, task_id: json?.data?.task_id ?? null, note: '批量重解析已提交' }
  }

  async function remove(input) {
    const knowledgeId = String(input.knowledge_id ?? '').trim()
    if (knowledgeId === '') throw new Error('knowledge_id 不能为空')
    const { json } = await call(`/knowledge/${encodeURIComponent(knowledgeId)}`, { method: 'DELETE' })
    return { ok: true, knowledge_id: knowledgeId, task_id: json?.data?.task_id ?? null, note: '删除已提交（异步任务）' }
  }

  return {
    listKbsRaw,
    createKb,
    listDocs,
    search,
    getKnowledge,
    toc,
    readDoc,
    uploadFile,
    ingestText,
    ingestUrl,
    reparse,
    remove
  }
}
