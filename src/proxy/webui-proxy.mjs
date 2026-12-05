// chatluna-kb WebUI proxy — same-origin reverse proxy for the embedded WeKnora frontend.
//
// Mounted by the ChatLuna v2 plugin on ctx.server:
//   /kb-proxy/_chatluna/session   bridge endpoint (returns the WeKnora login JSON)
//   /kb-proxy/*                    streamed reverse proxy to baseUrl()
//
// Invariants (read before changing):
// - Every proxied path requires a ChatLuna WebUI session: the `chatluna_session` cookie or a
//   Bearer token accepted by ctx.chatluna_server.auth. Unauthenticated callers get 401 and the
//   request never reaches WeKnora.
// - Request bodies are piped, never buffered: multipart uploads and large files stream straight
//   to the upstream socket. Response bodies are piped; SSE is flushed and never buffered.
// - Only the URL prefix is rewritten; the raw query string is preserved byte for byte.
// - Range/If-* headers pass through, hop-by-hop headers are dropped, and the frame headers that
//   make the iframe embed work (X-Frame-Options, CSP frame-ancestors) are kept.
// - No WeKnora API key is injected: the embedded frontend authenticates with the bridged JWT.
// - Token, cookie and Authorization values never appear in logs or error responses.
import http from 'node:http'
import https from 'node:https'
import { Readable } from 'node:stream'

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer'
])
const HEADER_TIMEOUT_MS = 30_000
const CONNECT_TIMEOUT_MS = 3000
// Errors that mean the engine socket could not be established at all: answer 503 so the WebUI
// can show its "engine offline" card instead of a raw 502.
const UNAVAILABLE_CODES = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT'
])
const SESSION_PATH = '/_chatluna/session'

const defaultLogger = { info() {}, warn() {}, error() {} }

function headerOf(req, name) {
  const headers = req?.headers
  if (headers === undefined || headers === null) return null
  if (typeof headers.get === 'function') return headers.get(name)
  const lower = name.toLowerCase()
  for (const key of Object.keys(headers)) if (key.toLowerCase() === lower) return headers[key]
  return null
}

// Strip hop-by-hop headers plus anything named in `Connection`; never forward Host.
function filterRequestHeaders(raw) {
  const out = {}
  let connectionTokens = []
  for (const [key, value] of Object.entries(raw ?? {})) {
    const name = key.toLowerCase()
    if (name === 'connection') {
      connectionTokens = String(value).split(',').map((part) => part.trim().toLowerCase())
      continue
    }
    if (name === 'host' || HOP_BY_HOP.has(name) || name.startsWith('proxy-')) continue
    out[name] = value
  }
  for (const token of connectionTokens) delete out[token]
  return out
}

function filterResponseHeaders(raw) {
  const out = {}
  let connectionTokens = []
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (value === undefined) continue
    const name = key.toLowerCase()
    if (name === 'connection') {
      connectionTokens = String(value).split(',').map((part) => part.trim().toLowerCase())
      continue
    }
    if (HOP_BY_HOP.has(name) || name.startsWith('proxy-')) continue
    out[name] = Array.isArray(value) ? value : String(value)
  }
  for (const token of connectionTokens) delete out[token]
  // Keep the iframe embeddable even when the upstream omits the frame policy.
  if (out['x-frame-options'] === undefined) out['x-frame-options'] = 'SAMEORIGIN'
  if (out['content-security-policy'] === undefined) {
    out['content-security-policy'] = "frame-ancestors 'self'"
  } else if (!/frame-ancestors/i.test(String(out['content-security-policy']))) {
    out['content-security-policy'] = `${out['content-security-policy']}; frame-ancestors 'self'`
  }
  return out
}

function normalizePrefix(prefix) {
  const raw = String(prefix ?? '/kb-proxy').trim()
  const withSlash = raw.startsWith('/') ? raw : `/${raw}`
  const trimmed = withSlash.replace(/\/+$/, '')
  return trimmed === '' ? '/' : trimmed
}

// req.path.split('?')[0] equivalent without trusting the wrapper's cached copy.
function pathnameOf(req) {
  const url = String(req?._req?.url ?? req?.url ?? '')
  const index = url.indexOf('?')
  return index === -1 ? url : url.slice(0, index)
}

function rewriteUrl(req, prefix) {
  const url = String(req?._req?.url ?? req?.url ?? '')
  const index = url.indexOf('?')
  const pathname = index === -1 ? url : url.slice(0, index)
  const search = index === -1 ? '' : url.slice(index)
  const rest = pathname.slice(prefix.length)
  return (rest === '' ? '/' : rest.startsWith('/') ? rest : `/${rest}`) + search
}

function sendJson(res, status, body) {
  res.status = status
  res.json(body)
}

function sendError(res, status, code, message) {
  sendJson(res, status, { success: false, error: { code, message } })
}

// Cookie session first; otherwise a Bearer token accepted by the ChatLuna access-token store.
function isAuthorized(ctx, req, logger) {
  const server = ctx.chatluna_server
  if (server === undefined || server === null) return false
  try {
    if (server.verifyCookie(req)) return true
  } catch {
    // malformed cookie: fall through to the bearer token
  }
  const authorization = headerOf(req, 'authorization')
  if (typeof authorization !== 'string') return false
  const match = /^bearer\s+(.+)$/i.exec(authorization.trim())
  if (match === null) return false
  const token = match[1].trim()
  if (token === '') return false
  const from = req?._req?.socket?.remoteAddress ?? ''
  try {
    if (server.auth.verify(token)) return true
  } catch {
    // an invalid session is not an error
  }
  try {
    if (server.auth.check(token, from)) return true
  } catch (error) {
    // RATE_LIMITED or any other refusal is still "not authorized"; never log the token.
    logger.warn('kb-proxy: access token rejected (%s)', error?.code ?? 'invalid-token')
  }
  return false
}

async function handleSession(options, req, res, logger) {
  if (String(req?.method ?? '').toUpperCase() !== 'GET') {
    res.headers.set('allow', 'GET')
    sendError(res, 405, 'METHOD_NOT_ALLOWED', 'GET only')
    return
  }
  let login
  try {
    login = await options.session()
  } catch {
    // Never echo the provider error: session setup may carry a setup token.
    logger.error('kb-proxy: session bridge failed')
    sendError(res, 502, 'SESSION_BRIDGE_UNAVAILABLE', 'WeKnora session bridge is unavailable')
    return
  }
  if (login === undefined || login === null) {
    sendError(res, 404, 'SESSION_BRIDGE_UNAVAILABLE', 'WeKnora session bridge is not configured')
    return
  }
  res.headers.set('cache-control', 'no-store')
  sendJson(res, 200, login)
}

// While the managed engine bootstraps, baseUrl() is empty and early WebUI requests hit the
// proxy before it can serve. That is a transient, not an error: answer ENGINE_NOT_READY and
// warn once per empty->invalid episode (the latch resets on the next valid baseUrl).
function handleProxy(options, req, res, logger, state) {
  const rawReq = req?._req
  const rawRes = res?._res
  if (rawReq === undefined || rawRes === undefined) {
    sendError(res, 502, 'BAD_GATEWAY', 'WeKnora upstream is unavailable')
    return
  }

  let rawBase = ''
  try {
    rawBase = String(options.baseUrl() ?? '').trim()
  } catch {
    rawBase = ''
  }

  let target = null
  if (rawBase !== '') {
    try {
      target = new URL(rawBase)
    } catch {
      target = null
    }
  }
  if (target === null) {
    if (!state.warnedUnavailable) {
      state.warnedUnavailable = true
      logger.warn('kb-proxy: WeKnora engine not ready yet; proxy requests will retry')
    }
    sendError(res, 503, 'ENGINE_NOT_READY', 'WeKnora engine is starting')
    return
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    sendError(res, 502, 'BAD_GATEWAY', 'WeKnora upstream address is invalid')
    return
  }
  state.warnedUnavailable = false

  const basePath = target.pathname.replace(/\/+$/, '')
  const path = basePath + rewriteUrl(req, options.prefix)
  const transport = target.protocol === 'https:' ? https : http
  const headers = filterRequestHeaders(rawReq.headers)
  const port = target.port === '' ? undefined : Number(target.port)

  // The response must stay claimed while the reverse proxy is in flight: resolve only once the
  // upstream headers are written (or an error body is staged), so the server's post-middleware
  // _end() sees `claimed` and never appends a 404 to the live stream.
  return new Promise((resolve) => {
    let settled = false
    let responded = false
    let timedOut = false
    let connectExpired = false
    let clientGone = false
    let resolved = false
    let bodyStream = null
    const finish = () => {
      if (resolved) return
      resolved = true
      resolve()
    }

    let upstreamReq
    try {
      upstreamReq = transport.request({
        protocol: target.protocol,
        hostname: target.hostname,
        port,
        method: rawReq.method,
        path,
        headers
      })
    } catch (error) {
      logger.error('kb-proxy: cannot create upstream request: %s', error instanceof Error ? error.message : String(error))
      sendError(res, 502, 'BAD_GATEWAY', 'WeKnora upstream is unavailable')
      finish()
      return
    }

    const destroyUpstream = () => {
      if (!upstreamReq.destroyed) upstreamReq.destroy()
    }

    const cleanup = () => {
      rawReq.off?.('error', onClientAbort)
      rawReq.off?.('aborted', onClientAbort)
      rawRes.off?.('close', onClientClose)
      bodyStream?.destroy()
      bodyStream = null
    }
    const onClientAbort = () => {
      clientGone = true
      destroyUpstream()
      cleanup()
      finish()
    }
    const onClientClose = () => {
      clientGone = true
      destroyUpstream()
      cleanup()
      finish()
    }

    rawReq.once('error', onClientAbort)
    rawReq.once('aborted', onClientAbort)
    rawRes.once('close', onClientClose)

    const headerTimer = setTimeout(() => {
      timedOut = true
      destroyUpstream()
    }, HEADER_TIMEOUT_MS)
    headerTimer.unref?.()

    // Separate connect budget: a refused/hung TCP connect fails fast as "engine offline"
    // instead of waiting for the header timeout.
    const connectTimer = setTimeout(() => {
      connectExpired = true
      destroyUpstream()
    }, CONNECT_TIMEOUT_MS)
    connectTimer.unref?.()
    upstreamReq.on('socket', (socket) => {
      if (socket.connecting === false) clearTimeout(connectTimer)
      else socket.once('connect', () => clearTimeout(connectTimer))
    })

    const fail = (status, code, message) => {
      if (settled || responded) return
      settled = true
      clearTimeout(headerTimer)
      clearTimeout(connectTimer)
      cleanup()
      destroyUpstream()
      if (!clientGone) sendError(res, status, code, message)
      finish()
    }

    upstreamReq.on('response', (upstreamRes) => {
      if (settled) {
        upstreamRes.destroy()
        return
      }
      settled = true
      responded = true
      clearTimeout(headerTimer)
      clearTimeout(connectTimer)

      if (rawRes.destroyed || rawRes.writableEnded) {
        upstreamRes.destroy()
        destroyUpstream()
        cleanup()
        finish()
        return
      }

      const status = Number(upstreamRes.statusCode) || 502
      const responseHeaders = filterResponseHeaders(upstreamRes.headers)
      res.status = status
      rawRes.writeHead(status, responseHeaders)
      rawRes.flushHeaders?.()

      upstreamRes.pipe(rawRes)
      upstreamRes.on('error', () => {
        rawRes.destroy()
      })
      upstreamRes.on('end', cleanup)
      rawRes.once('finish', () => {
        cleanup()
        destroyUpstream()
      })
      finish()
    })

    upstreamReq.on('error', (error) => {
      clearTimeout(connectTimer)
      if (timedOut || connectExpired) {
        fail(503, 'KB_ENGINE_UNAVAILABLE', '知识库引擎离线')
        return
      }
      if (settled && responded) {
        if (!rawRes.writableEnded && !rawRes.destroyed) rawRes.destroy()
        cleanup()
        finish()
        return
      }
      if (!clientGone) logger.warn('kb-proxy: upstream request failed: %s', error?.code ?? 'error')
      if (UNAVAILABLE_CODES.has(error?.code)) {
        fail(503, 'KB_ENGINE_UNAVAILABLE', '知识库引擎离线')
        return
      }
      fail(502, 'BAD_GATEWAY', 'WeKnora upstream is unavailable')
    })

    // Pipe the client body straight into the upstream socket (uploads, big files, chunked).
    // Cordis wraps _req in Readable.toWeb() for req.body, which locks the raw IncomingMessage;
    // the web stream is the only usable source, and Readable.fromWeb keeps it streaming.
    try {
      if (req.body !== undefined && req.body !== null) {
        bodyStream = Readable.fromWeb(req.body)
        bodyStream.on('error', () => destroyUpstream())
        bodyStream.pipe(upstreamReq, { end: true })
      } else {
        rawReq.pipe(upstreamReq, { end: true })
      }
    } catch (error) {
      logger.error('kb-proxy: cannot pipe request body: %s', error instanceof Error ? error.message : String(error))
      fail(502, 'BAD_GATEWAY', 'WeKnora upstream is unavailable')
    }
  })
}

/**
 * Register the /kb-proxy same-origin reverse proxy on the ChatLuna server.
 *
 * @param {object} ctx ChatLuna/Cordis context (`ctx.server`, `ctx.chatluna_server`).
 * @param {object} options
 * @param {string} [options.prefix='/kb-proxy'] Mount path.
 * @param {() => string} options.baseUrl Upstream origin, evaluated per request.
 * @param {() => Promise<object|null>} options.session Bridge login JSON, or null when unavailable.
 * @param {object} [options.logger] Optional logger with info/warn/error.
 * @returns {() => void} Removes the middleware.
 */
export function registerKbProxy(ctx, options = {}) {
  if (ctx?.server === undefined || typeof ctx.server.use !== 'function') {
    throw new TypeError('registerKbProxy: ctx.server.use is required')
  }
  if (typeof options.baseUrl !== 'function') {
    throw new TypeError('registerKbProxy: options.baseUrl must be a function')
  }
  if (typeof options.session !== 'function') {
    throw new TypeError('registerKbProxy: options.session must be a function')
  }

  const logger = options.logger ?? defaultLogger
  const prefix = normalizePrefix(options.prefix)
  const settings = { ...options, prefix }
  const state = { warnedUnavailable: false }

  const middleware = async (req, res, next) => {
    const pathname = pathnameOf(req)
    if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) return next()

    if (!isAuthorized(ctx, req, logger)) {
      sendError(res, 401, 'UNAUTHORIZED', 'ChatLuna WebUI login required')
      return
    }

    if (pathname === `${prefix}${SESSION_PATH}`) {
      await handleSession(settings, req, res, logger)
      return
    }

    await handleProxy(settings, req, res, logger, state)
  }

  const disposeNative = ctx.server.use(middleware)
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    if (typeof disposeNative === 'function') disposeNative()
    else if (typeof disposeNative?.dispose === 'function') disposeNative.dispose()
  }
}
