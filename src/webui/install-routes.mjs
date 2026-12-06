// chatluna-kb installation routes — brings the install wizard backend to the ChatLuna server.
//
//   POST <prefix>/install/upload   raw engine package stream (tar.gz, up to maxBytes)
//   GET  <prefix>/install/status   installer state for the wizard UI
//
// Invariants (read before changing):
// - Authorization runs before the request body is touched. An unauthenticated request must
//   never open (or consume) the upload stream; 401 is sent while the body is still untouched.
// - Uploads are streamed: the readable handed to installer.installFromStream is a byte-counting
//   wrapper over the request body. A package is never buffered into a Buffer, so maxBytes is a
//   hard memory bound rather than a post-hoc size check.
// - The wrapper enforces both ends of the size contract: > maxBytes aborts the stream (413),
//   zero bytes aborts the stream (400). Content-Length is checked up front only as a shortcut;
//   chunked uploads are still bounded by the byte counter.
// - Error responses carry a stable code and a clipped message. Paths and credential-looking
//   tokens are scrubbed; the installer's internal details stay out of the HTTP body.
import { Readable } from 'node:stream'

const DEFAULT_MAX_BYTES = 300 * 1024 * 1024
const FILENAME_MAX = 128
const MESSAGE_MAX = 200
const SHA256_RE = /^[0-9a-f]{64}$/i

const defaultLogger = { info() {}, warn() {}, error() {} }

class InstallRouteError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'InstallRouteError'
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

/**
 * Strip directory components and control characters, then bound the length.
 * `x-filename` comes from the browser and is untrusted; it is only a display hint for the
 * installer and must never look like a path.
 */
export function sanitizeFilename(raw) {
  if (typeof raw !== 'string') return undefined
  const parts = raw.split(/[\\/]/)
  const last = parts[parts.length - 1] ?? ''
  // eslint-disable-next-line no-control-regex
  const name = last.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (name === '') return undefined
  return name.length > FILENAME_MAX ? name.slice(0, FILENAME_MAX) : name
}

/** Scrub path-like fragments and credential-looking tokens, then clip to 200 chars. */
function clipMessage(value, fallback) {
  let text = typeof value === 'string' ? value : ''
  text = text.replace(/(?:[A-Za-z]:)?[\\/][^\s'"]+/g, '[path]')
  text = text.replace(/\b(?:sk|key|token|secret)[-_][A-Za-z0-9_-]{8,}\b/gi, '[redacted]')
  text = text.trim()
  if (text === '') text = fallback
  return text.length > MESSAGE_MAX ? text.slice(0, MESSAGE_MAX) : text
}

function bodySource(req) {
  if (req?.body !== undefined && req?.body !== null) {
    try {
      return Readable.fromWeb(req.body)
    } catch {
      // req.body is locked or not a web stream; fall back to the raw IncomingMessage below.
    }
  }
  if (req?._req !== undefined && req?._req !== null) return req._req
  return null
}

/**
 * Wrap the source in a streaming, byte-bounded readable.
 * `state` is shared with the handler so limit/empty violations are still detectable even if
 * the installer wraps or swallows the stream error.
 */
function boundedStream(source, maxBytes, state) {
  return Readable.from(
    (async function* () {
      for await (const chunk of source) {
        const data = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
        state.total += data.length
        if (state.total > maxBytes) {
          state.tooLarge = true
          throw new InstallRouteError('PAYLOAD_TOO_LARGE', '上传内容超过大小上限')
        }
        yield data
      }
      if (state.total === 0) {
        state.empty = true
        throw new InstallRouteError('EMPTY_BODY', '请求体为空')
      }
    })()
  )
}

function disposeOf(handle) {
  if (typeof handle === 'function') handle()
  else if (typeof handle?.dispose === 'function') handle.dispose()
}

const INSTALLED_STATES = new Set(['ready', 'installed'])
const FAILED_STATES = new Set(['error', 'failed'])
const TERMINAL_STATES = new Set([...INSTALLED_STATES, ...FAILED_STATES, 'cancelled'])

/**
 * Bridge installer snapshots to ChatLuna events.
 *
 * Every snapshot feeds the `install` event (progress). A `status` broadcast is added only when
 * the installer reaches a terminal state (installed / failed / cancelled) or when `installed`
 * flips, so the WebUI sees the outcome of all three install paths — release download, URL and
 * offline upload — without a page reload. The same conclusion is emitted once: the terminal
 * outcome plus the installed flag form the dedupe key, and the key resets when a new job starts
 * (busy state entered from a settled one) so a retry still announces its own result.
 *
 * Snapshots only produce events; nothing here logs.
 */
export function createInstallStatusBridge(options = {}) {
  const emitInstall = typeof options.emitInstall === 'function' ? options.emitInstall : () => {}
  const emitStatus = typeof options.emitStatus === 'function' ? options.emitStatus : () => {}
  const isInstalled = typeof options.isInstalled === 'function' ? options.isInstalled : null

  let lastState = null
  let lastInstalled = false
  let lastKey = ''

  return {
    /** @param {{ state?: string, message?: string, error?: string }} [snap] installer snapshot */
    handleStatus(snap) {
      emitInstall()
      if (snap === null || typeof snap !== 'object') return

      const state = typeof snap.state === 'string' ? snap.state.trim().toLowerCase() : ''
      const previous = lastState
      lastState = state

      const previousBusy =
        previous !== null && previous !== '' && previous !== 'idle' && !TERMINAL_STATES.has(previous)
      const busy = state !== '' && state !== 'idle' && !TERMINAL_STATES.has(state)
      if (busy && !previousBusy) lastKey = ''

      let outcome = ''
      if (INSTALLED_STATES.has(state)) outcome = 'installed'
      else if (FAILED_STATES.has(state)) outcome = 'failed'
      else if (state === 'cancelled' || (state === 'idle' && previousBusy)) outcome = 'cancelled'

      let installed = lastInstalled
      if (isInstalled !== null) installed = isInstalled() === true
      const installedChanged = installed !== lastInstalled
      lastInstalled = installed

      if (outcome === '' && !installedChanged) return
      const key = `${outcome}|${installed}`
      if (key === lastKey) return
      lastKey = key
      emitStatus()
    }
  }
}

/**
 * Register the install wizard endpoints on the ChatLuna server.
 *
 * @param {object} ctx ChatLuna/Cordis context (`ctx.server`).
 * @param {object} options
 * @param {string} [options.prefix='/kb-admin']
 * @param {{ installFromStream: (stream: import('node:stream').Readable, meta: { sha256?: string, filename?: string }) => Promise<unknown>, status: () => unknown }} options.installer
 * @param {(ctx: object, req: object) => boolean | Promise<boolean>} options.authorize
 * @param {(snapshot: unknown) => void} [options.onInstalled] runs after a successful upload with
 *   the fresh installer status so the host can broadcast `chatluna-kb/status`
 * @param {number} [options.maxBytes=314572800]
 * @param {object} [options.logger]
 * @returns {() => void} dispose
 */
export function registerInstallRoutes(ctx, options = {}) {
  if (ctx?.server === undefined || ctx?.server === null) {
    throw new TypeError('registerInstallRoutes: ctx.server is required')
  }
  if (typeof ctx.server.post !== 'function' || typeof ctx.server.get !== 'function') {
    throw new TypeError('registerInstallRoutes: ctx.server.post/get are required')
  }
  const installer = options.installer
  if (installer === undefined || installer === null) {
    throw new TypeError('registerInstallRoutes: options.installer is required')
  }
  if (typeof installer.installFromStream !== 'function' || typeof installer.status !== 'function') {
    throw new TypeError('registerInstallRoutes: installer.installFromStream and installer.status are required')
  }
  if (typeof options.authorize !== 'function') {
    throw new TypeError('registerInstallRoutes: options.authorize must be a function')
  }
  if (options.onInstalled !== undefined && typeof options.onInstalled !== 'function') {
    throw new TypeError('registerInstallRoutes: options.onInstalled must be a function')
  }

  const prefix = normalizePrefix(options.prefix)
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new TypeError('registerInstallRoutes: options.maxBytes must be a positive integer')
  }
  const logger = options.logger ?? defaultLogger
  const authorize = options.authorize
  const onInstalled = options.onInstalled

  const allowed = async (req) => {
    try {
      return (await authorize(ctx, req)) === true
    } catch {
      // A thrown authorization check is a failed login, not a server error.
      return false
    }
  }

  const uploadHandler = async (req, res) => {
    if (!(await allowed(req))) {
      sendError(res, 401, 'UNAUTHORIZED', '需要 ChatLuna WebUI 管理员登录')
      return
    }

    const rawSha = headerOf(req, 'x-sha256')
    const sha256Raw = typeof rawSha === 'string' ? rawSha.trim() : ''
    if (sha256Raw !== '' && !SHA256_RE.test(sha256Raw)) {
      sendError(res, 400, 'INVALID_ARGUMENT', 'x-sha256 必须是 64 位十六进制字符串')
      return
    }
    const sha256 = sha256Raw === '' ? undefined : sha256Raw.toLowerCase()
    const filename = sanitizeFilename(headerOf(req, 'x-filename'))

    const rawLength = headerOf(req, 'content-length')
    const contentLength = typeof rawLength === 'string' && /^\d+$/.test(rawLength.trim())
      ? Number(rawLength.trim())
      : null
    if (contentLength !== null && contentLength > maxBytes) {
      sendError(res, 413, 'PAYLOAD_TOO_LARGE', `上传内容超过大小上限 ${maxBytes} 字节`)
      return
    }
    if (contentLength === 0) {
      sendError(res, 400, 'EMPTY_BODY', '请求体为空')
      return
    }

    const source = bodySource(req)
    if (source === null) {
      sendError(res, 400, 'EMPTY_BODY', '请求体为空')
      return
    }

    const state = { total: 0, tooLarge: false, empty: false }
    const stream = boundedStream(source, maxBytes, state)
    let result
    try {
      result = await installer.installFromStream(stream, { sha256, filename })
    } catch (error) {
      if (state.tooLarge) {
        sendError(res, 413, 'PAYLOAD_TOO_LARGE', `上传内容超过大小上限 ${maxBytes} 字节`)
        return
      }
      if (state.empty) {
        sendError(res, 400, 'EMPTY_BODY', '请求体为空')
        return
      }
      const code = typeof error?.code === 'string' ? error.code : ''
      if (code === 'SHA256_MISMATCH') {
        sendError(res, 409, 'SHA256_MISMATCH', clipMessage(error?.message, '安装包 sha256 校验失败'))
        return
      }
      if (code === 'PAYLOAD_TOO_LARGE') {
        sendError(res, 413, 'PAYLOAD_TOO_LARGE', `上传内容超过大小上限 ${maxBytes} 字节`)
        return
      }
      logger.error?.('install: upload failed: %s', clipMessage(error?.message, code || 'error'))
      sendError(res, 500, 'INSTALL_FAILED', clipMessage(error?.message, '安装失败，请检查安装日志'))
      return
    }

    // A lenient installer may resolve without surfacing the stream error; honour the counter.
    if (state.tooLarge) {
      sendError(res, 413, 'PAYLOAD_TOO_LARGE', `上传内容超过大小上限 ${maxBytes} 字节`)
      return
    }
    if (state.empty) {
      sendError(res, 400, 'EMPTY_BODY', '请求体为空')
      return
    }

    let snapshot
    try {
      snapshot = await installer.status()
    } catch (error) {
      logger.error?.('install: cannot read status after upload: %s', clipMessage(error?.message, 'error'))
      sendError(res, 500, 'INSTALL_FAILED', '无法读取安装状态')
      return
    }
    if (onInstalled !== undefined) {
      try {
        onInstalled(snapshot)
      } catch {
        // Broadcasting is best-effort: a listener failure must not turn a finished upload into a 500.
      }
    }
    sendJson(res, 200, { success: true, data: snapshot })
  }

  const statusHandler = async (req, res) => {
    if (!(await allowed(req))) {
      sendError(res, 401, 'UNAUTHORIZED', '需要 ChatLuna WebUI 管理员登录')
      return
    }
    try {
      sendJson(res, 200, { success: true, data: await installer.status() })
    } catch (error) {
      logger.error?.('install: cannot read status: %s', clipMessage(error?.message, 'error'))
      sendError(res, 500, 'INSTALL_FAILED', '无法读取安装状态')
    }
  }

  const disposers = [
    ctx.server.post(`${prefix}/install/upload`, uploadHandler),
    ctx.server.get(`${prefix}/install/status`, statusHandler)
  ]
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    for (const handle of disposers) {
      try {
        disposeOf(handle)
      } catch {
        // The route may already be gone when the server unloads; disposal is best-effort.
      }
    }
  }
}
