// WeKnora Lite 引擎安装器（设计文档 §5 Phase 4）。
//
// 不变量（改代码前先读）：
// - 下载、校验、解压全部流式进行：内存里最多一个 512B tar 头 + 1MiB 元数据；绝不整包读入。
// - 写入只发生在 <dataDir>/.install-<ts>/raw；每条归档路径都先校验（拒绝绝对路径、..、
//   符号链接、硬链接、设备/FIFO），校验通过后才原子 rename 到目标；失败不破坏旧版本。
// - 归档只接受单顶层目录（strip 一层）或裸布局，但必须含平台对应的引擎二进制
//   （win32 为 weknora-lite.exe，其余为 weknora-lite）、web/index.html、config/config.yaml；
//   二进制只 chmod（Windows 跳过），绝不执行。
// - 同时只允许一个安装任务；cancel() 幂等，只 abort 当前任务，不删除已安装版本。
// - 下载/解压/安装受 maxBytes、条目数、解压总量三重上限约束；错误统一带 code。
// - 发布清单只接受白名单平台、http(s) URL、64 位 sha256 与正整数 size；清单与安装包都受
//   超时/字节上限约束，清单缺失平台或校验失败一律显式报错，绝不静默降级为不安全安装。
// - 状态快照与 onStatus 回调只暴露纯数据；回调异常被吞掉，绝不打断安装。
import { createHash } from 'node:crypto'
import {
  createReadStream,
  createWriteStream,
  readFileSync,
  statSync
} from 'node:fs'
import { once } from 'node:events'
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink
} from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { createGunzip } from 'node:zlib'

const DEFAULT_MAX_BYTES = 300 * 1024 * 1024
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 600_000
const DEFAULT_MANIFEST_TIMEOUT_MS = 10_000
const DEFAULT_MANIFEST_TTL_MS = 60_000
const MAX_MANIFEST_BYTES = 256 * 1024
const MAX_ENTRIES = 200_000
const MAX_META_BYTES = 1024 * 1024
const EMIT_INTERVAL_MS = 120

// Windows 的可执行文件必须带 .exe；其余平台没有后缀（包内与安装后同名）。
export function engineBinaryName(platform = process.platform) {
  return platform === 'win32' ? 'weknora-lite.exe' : 'weknora-lite'
}

// 必需文件随安装包平台变化：'win32-amd64' → weknora-lite.exe。
function requiredFiles(platformKey) {
  const os = String(platformKey ?? '').split('-')[0] || process.platform
  return [engineBinaryName(os), 'web/index.html', 'config/config.yaml']
}

// 发布清单默认地址：GitHub releases 的 latest 重定向，可用配置覆盖。
export const DEFAULT_RELEASE_MANIFEST_URL =
  'https://github.com/yabo083/weknora-lite-kb/releases/latest/download/release.json'

const SUPPORTED_PLATFORMS = new Set([
  'linux-amd64',
  'linux-arm64',
  'darwin-arm64',
  'win32-amd64'
])

const KNOWN_CODES = new Set([
  'IN_PROGRESS',
  'ABORTED',
  'DOWNLOAD_FAILED',
  'DOWNLOAD_TIMEOUT',
  'TOO_LARGE',
  'SHA256_MISMATCH',
  'CORRUPT_ARCHIVE',
  'UNSAFE_ARCHIVE',
  'INVALID_PACKAGE',
  'INSTALL_FAILED',
  'FILE_NOT_FOUND',
  'INVALID_INPUT',
  'MANIFEST_FETCH_FAILED',
  'INVALID_MANIFEST',
  'PLATFORM_UNAVAILABLE',
  'SIZE_MISMATCH',
  'PLUGIN_TOO_OLD'
])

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

function coded(code, message) {
  const err = new Error(message)
  err.code = code
  return err
}

// VERSION 只取第一行；空内容视为无版本。
function firstLine(text) {
  const line = String(text ?? '').split(/\r?\n/, 1)[0].trim()
  return line ? clip(line, 64) : null
}

function toInstallerError(err, fallback = 'INSTALL_FAILED') {
  if (err && KNOWN_CODES.has(err.code)) return err
  return coded(fallback, clip(err?.message ?? err, 300) || fallback)
}

function newStamp() {
  return `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
}

function padTo512(size) {
  return (512 - (size % 512)) % 512
}

// ---- 平台判定 -------------------------------------------------------------

export function platformInfo(os, arch) {
  const mapped = arch === 'x64' ? 'amd64' : arch === 'ia32' ? '386' : arch === 'aarch64' ? 'arm64' : arch
  const key = `${os}-${mapped}`
  return { key, supported: SUPPORTED_PLATFORMS.has(key) }
}

function platformFromFilename(filename) {
  const base = basename(String(filename ?? '').replace(/\\/g, '/')).toLowerCase()
  const match = /-(linux|darwin|win32)-(amd64|arm64|arm|x64|aarch64)\.(?:tar\.gz|tgz)$/.exec(base)
  if (!match) return null
  const arch = match[2] === 'x64' ? 'amd64' : match[2] === 'aarch64' ? 'arm64' : match[2]
  return `${match[1]}-${arch}`
}

function sanitizeFilename(value) {
  const base = basename(String(value ?? '').replace(/\\/g, '/'))
  const safe = base.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 120)
  return safe || ''
}

function safeRemoteName(value) {
  try {
    const parsed = new URL(String(value))
    const last = basename(parsed.pathname || '/') || parsed.hostname
    return clip(decodeURIComponent(last), 80)
  } catch {
    return clip(basename(String(value ?? '')), 80)
  }
}

function filenameFromUrl(value) {
  try {
    const parsed = new URL(String(value))
    return sanitizeFilename(basename(parsed.pathname || '')) || 'weknora-lite-kb.tar.gz'
  } catch {
    return sanitizeFilename(basename(String(value ?? ''))) || 'package.tar.gz'
  }
}

function normalizeSha(value) {
  const text = String(value ?? '').trim().toLowerCase()
  if (!text) return ''
  return text.split(/\s+/)[0]
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseVersion(value) {
  const text = String(value ?? '').trim()
  return /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/.test(text) ? text : null
}

// 发布清单形状（与引擎 release 脚本共享）：
// { version, minPluginVersion, platforms: { 'linux-amd64': { url, sha256, size } } }
// 只保留白名单字段；任何非法平台项原样报错，绝不静默跳过不安全条目。
function parseManifest(raw) {
  if (!isPlainObject(raw)) throw coded('INVALID_MANIFEST', '发布清单不是 JSON 对象')
  const version = parseVersion(raw.version)
  if (version === null) throw coded('INVALID_MANIFEST', '发布清单缺少合法 version')
  const minPluginVersion = raw.minPluginVersion == null ? null : parseVersion(raw.minPluginVersion)
  if (raw.minPluginVersion != null && minPluginVersion === null) {
    throw coded('INVALID_MANIFEST', '发布清单 minPluginVersion 非法')
  }
  if (!isPlainObject(raw.platforms)) throw coded('INVALID_MANIFEST', '发布清单缺少 platforms 对象')
  const platforms = {}
  for (const [key, entry] of Object.entries(raw.platforms)) {
    if (!SUPPORTED_PLATFORMS.has(key)) continue
    platforms[key] = entry
  }
  return { version, minPluginVersion, platforms }
}

function selectRelease(manifest, platformKey) {
  const entry = manifest.platforms[platformKey]
  if (!isPlainObject(entry)) {
    const available = Object.keys(manifest.platforms).sort()
    throw coded(
      'PLATFORM_UNAVAILABLE',
      `发布清单没有 ${platformKey} 安装包${available.length ? `（可用：${available.join(', ')}）` : ''}`
    )
  }
  const url = String(entry.url ?? '').trim()
  let parsed = null
  try {
    parsed = new URL(url)
  } catch {}
  if (url === '' || parsed === null || !/^https?:$/.test(parsed.protocol)) {
    throw coded('INVALID_MANIFEST', `发布清单 ${platformKey} 缺少合法 http(s) 下载地址`)
  }
  const sha256 = normalizeSha(entry.sha256)
  if (!/^[a-f0-9]{64}$/.test(sha256)) {
    throw coded('INVALID_MANIFEST', `发布清单 ${platformKey} 缺少合法 sha256`)
  }
  const size = Number(entry.size)
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw coded('INVALID_MANIFEST', `发布清单 ${platformKey} 缺少合法 size`)
  }
  return { platform: platformKey, url, sha256, size }
}

function versionParts(value) {
  return String(value ?? '')
    .trim()
    .split('-', 1)[0]
    .split('.')
    .map((part) => Number.parseInt(part, 10))
}

// 只比较点分段数字；预发布后缀忽略（安装门槛不因 rc 更严格）。
function compareVersions(a, b) {
  const left = versionParts(a)
  const right = versionParts(b)
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const ln = Number.isFinite(left[i]) ? left[i] : 0
    const rn = Number.isFinite(right[i]) ? right[i] : 0
    if (ln !== rn) return ln < rn ? -1 : 1
  }
  return 0
}

// ---- tar 解析 -------------------------------------------------------------

function cstr(buf, start, end) {
  let i = start
  while (i < end && buf[i] !== 0) i += 1
  return buf.toString('utf8', start, i)
}

function parseOctal(buf, start, end) {
  const raw = buf.toString('ascii', start, end)
  const cut = raw.indexOf('\0')
  const text = (cut >= 0 ? raw.slice(0, cut) : raw).trim()
  if (!text) return 0
  if (!/^[0-7]+$/.test(text)) return null
  return Number.parseInt(text, 8)
}

function parseNumber(buf, start, end) {
  if (buf[start] & 0x80) {
    let value = BigInt(buf[start] & 0x7f)
    for (let i = start + 1; i < end; i += 1) value = (value << 8n) | BigInt(buf[i])
    const n = Number(value)
    return Number.isSafeInteger(n) && n >= 0 ? n : null
  }
  return parseOctal(buf, start, end)
}

function parseTarHeader(block) {
  let zero = true
  for (let i = 0; i < 512; i += 1) {
    if (block[i] !== 0) {
      zero = false
      break
    }
  }
  if (zero) return null

  const stored = parseOctal(block, 148, 156)
  let unsigned = 0
  let signed = 0
  for (let i = 0; i < 512; i += 1) {
    const byte = i >= 148 && i < 156 ? 32 : block[i]
    unsigned += byte
    signed += byte > 127 ? byte - 256 : byte
  }
  if (stored == null || (stored !== unsigned && stored !== signed)) {
    throw coded('CORRUPT_ARCHIVE', 'tar 头部校验和不符')
  }

  const size = parseNumber(block, 124, 136)
  if (size == null || size < 0) throw coded('CORRUPT_ARCHIVE', 'tar 大小字段非法')

  const typeByte = block[156]
  const type = typeByte === 0 ? '0' : String.fromCharCode(typeByte)
  const prefix = cstr(block, 345, 500)
  const baseName = cstr(block, 0, 100)
  return {
    name: prefix ? `${prefix}/${baseName}` : baseName,
    size,
    type,
    mode: parseOctal(block, 100, 108) ?? 0,
    linkname: cstr(block, 157, 257)
  }
}

function parsePax(payload) {
  const out = {}
  let position = 0
  while (position < payload.length) {
    const space = payload.indexOf(32, position)
    if (space < 0) break
    const length = Number(payload.toString('utf8', position, space))
    if (!Number.isFinite(length) || length <= 0 || position + length > payload.length) break
    const record = payload.toString('utf8', space + 1, position + length - 1)
    const eq = record.indexOf('=')
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1)
    position += length
  }
  return out
}

function resolveEntry(root, rawName) {
  const raw = String(rawName ?? '')
  if (!raw || raw.includes('\0')) throw coded('UNSAFE_ARCHIVE', '归档条目名为空或含 NUL')
  const normalized = raw.replace(/\\/g, '/')
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw coded('UNSAFE_ARCHIVE', `绝对路径条目被拒绝：${clip(raw, 100)}`)
  }
  const parts = normalized.split('/').filter((part) => part !== '' && part !== '.')
  if (parts.some((part) => part === '..')) {
    throw coded('UNSAFE_ARCHIVE', `路径穿越条目被拒绝：${clip(raw, 100)}`)
  }
  const target = resolve(root, ...parts)
  if (target !== root && !target.startsWith(root + sep)) {
    throw coded('UNSAFE_ARCHIVE', `条目逃逸目标目录：${clip(raw, 100)}`)
  }
  return { target, parts }
}

// 顺序读取 gunzip 流，支持“恰好 n 字节”读取与直写文件，避免整包驻留内存。
class ChunkReader {
  constructor(asyncIterator, limitBytes) {
    this.iterator = asyncIterator
    this.chunks = []
    this.length = 0
    this.consumed = 0
    this.limit = limitBytes
    this.closed = false
  }

  async pull() {
    const { value, done } = await this.iterator.next()
    if (done) return false
    const buf = Buffer.isBuffer(value) ? value : Buffer.from(value ?? '')
    if (buf.length) {
      this.chunks.push(buf)
      this.length += buf.length
    }
    return true
  }

  async ensure(n) {
    while (this.length < n) {
      if (!(await this.pull())) return false
    }
    return true
  }

  count(n) {
    this.consumed += n
    if (this.consumed > this.limit) {
      throw coded('TOO_LARGE', `解压后体积超过上限 ${this.limit} 字节`)
    }
  }

  async take(n) {
    if (n === 0) return Buffer.alloc(0)
    if (!(await this.ensure(n))) throw coded('CORRUPT_ARCHIVE', '压缩包意外结束')
    const out = Buffer.allocUnsafe(n)
    let offset = 0
    while (offset < n) {
      const head = this.chunks[0]
      const take = Math.min(head.length, n - offset)
      head.copy(out, offset, 0, take)
      offset += take
      if (take === head.length) this.chunks.shift()
      else this.chunks[0] = head.subarray(take)
      this.length -= take
    }
    this.count(n)
    return out
  }

  async skip(n) {
    let remaining = n
    while (remaining > 0) {
      if (!this.length && !(await this.pull())) {
        throw coded('CORRUPT_ARCHIVE', '压缩包意外结束')
      }
      const head = this.chunks[0]
      const take = Math.min(head.length, remaining)
      if (take === head.length) this.chunks.shift()
      else this.chunks[0] = head.subarray(take)
      this.length -= take
      remaining -= take
      this.count(take)
    }
  }

  async writeTo(n, writable) {
    let remaining = n
    while (remaining > 0) {
      if (!this.length && !(await this.pull())) {
        throw coded('CORRUPT_ARCHIVE', '压缩包意外结束')
      }
      const head = this.chunks[0]
      const take = Math.min(head.length, remaining)
      const piece = take === head.length ? head : head.subarray(0, take)
      if (take === head.length) this.chunks.shift()
      else this.chunks[0] = head.subarray(take)
      this.length -= take
      remaining -= take
      this.count(take)
      if (!writable.write(piece)) await once(writable, 'drain')
    }
  }

  async close() {
    if (this.closed) return
    this.closed = true
    try {
      await this.iterator.return?.()
    } catch {
      // 关闭失败不影响安装结果
    }
  }
}

function finishStream(writable) {
  return new Promise((resolvePromise, reject) => {
    writable.once('error', reject)
    writable.end(() => {
      writable.removeListener('error', reject)
      resolvePromise()
    })
  })
}

// 取消/失败时先等 fd 真正关闭，否则随后 unlink 可能被延迟的 open 重新创建文件。
async function closeWriteStream(writable) {
  if (writable.closed) return
  writable.destroy()
  await once(writable, 'close').catch(() => {})
}

async function* iterateSource(source) {
  if (!source) throw coded('INVALID_INPUT', '安装包数据源为空')
  if (typeof source[Symbol.asyncIterator] === 'function') {
    yield* source
    return
  }
  if (typeof source.getReader === 'function') {
    const reader = source.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return
        if (value) yield Buffer.isBuffer(value) ? value : Buffer.from(value)
      }
    } finally {
      try {
        reader.releaseLock()
      } catch {
        // 忽略释放失败
      }
    }
  }
  if (typeof source[Symbol.iterator] === 'function') {
    yield* source
    return
  }
  throw coded('INVALID_INPUT', '不可读取的安装包数据源')
}

// ---- 安装器 ---------------------------------------------------------------

export function createInstaller(config = {}) {
  if (!config || typeof config !== 'object') throw new TypeError('createInstaller: config 必填')
  const dataDir = typeof config.dataDir === 'string' && config.dataDir.trim() ? resolve(config.dataDir) : ''
  if (!dataDir) throw new TypeError('createInstaller: dataDir 必填')

  const targetDir = config.binaryDir ? resolve(config.binaryDir) : join(dataDir, 'weknora-lite')
  const downloadsDir = join(dataDir, 'downloads')
  const maxBytes = int(config.maxBytes, 1, Number.MAX_SAFE_INTEGER, DEFAULT_MAX_BYTES)
  const downloadTimeoutMs = int(config.downloadTimeoutMs, 1_000, 24 * 60 * 60 * 1_000, DEFAULT_DOWNLOAD_TIMEOUT_MS)
  const manifestTimeoutMs = int(config.manifestTimeoutMs, 1_000, 5 * 60 * 1_000, DEFAULT_MANIFEST_TIMEOUT_MS)
  const manifestTtlMs = int(config.manifestTtlMs, 0, 24 * 60 * 60 * 1_000, DEFAULT_MANIFEST_TTL_MS)
  const releaseManifestUrl = typeof config.releaseManifestUrl === 'string' && config.releaseManifestUrl.trim()
    ? config.releaseManifestUrl.trim()
    : DEFAULT_RELEASE_MANIFEST_URL
  const pluginVersion = parseVersion(config.pluginVersion) ?? ''
  const mirrors = Array.isArray(config.mirrors)
    ? config.mirrors.filter((item) => typeof item === 'string' && item.trim())
    : []
  const fetchImpl = typeof config.fetchImpl === 'function'
    ? config.fetchImpl
    : typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null
  const logger = config.logger
  const onStatus = typeof config.onStatus === 'function' ? config.onStatus : null
  const maxUncompressedBytes = Math.max(maxBytes * 8, 512 * 1024 * 1024)
  // 安装包平台默认取本机平台；测试/离线场景可显式指定（validatePackage 校验 .exe 用）。
  const hostPlatform = typeof config.platform === 'string' && config.platform.trim()
    ? config.platform.trim()
    : process.platform
  const hostArch = typeof config.arch === 'string' && config.arch.trim()
    ? config.arch.trim()
    : process.arch
  const hostPlatformKey = platformInfo(hostPlatform, hostArch).key

  let state = 'idle'
  let bytes = 0
  let total = null
  let percent = 0
  let message = ''
  let lastError
  let version
  let updatedAt = new Date().toISOString()
  let lastSig = null
  let lastEmittedBytes = -1
  let lastEmitAt = 0
  let active = null
  let manifestCache = null

  const log = (level, text) => {
    const fn = logger && typeof logger[level] === 'function'
      ? logger[level].bind(logger)
      : typeof logger === 'function' ? logger : null
    if (!fn) return
    try {
      fn(clip(`[installer] ${text}`, 300))
    } catch {
      // 日志失败不影响安装
    }
  }

  function snapshot() {
    const snap = { state, bytes, total, percent, message, updatedAt }
    if (lastError) snap.error = lastError
    if (version) snap.version = version
    return snap
  }

  function emit(force = false) {
    if (!onStatus) return
    const snap = snapshot()
    const sig = [snap.state, snap.total, snap.message, snap.error ?? '', snap.version ?? ''].join('|')
    const changed = sig !== lastSig
    const grew = snap.bytes !== lastEmittedBytes
    const now = Date.now()
    const completedProgress = Boolean(snap.total && snap.bytes >= snap.total)
    if (!force && !changed && !(grew && (now - lastEmitAt >= EMIT_INTERVAL_MS || completedProgress))) return
    lastSig = sig
    lastEmittedBytes = snap.bytes
    lastEmitAt = now
    try {
      onStatus(snap)
    } catch (err) {
      log('warn', `onStatus 回调异常：${err?.message ?? err}`)
    }
  }

  function update(nextState, patch = {}) {
    if (nextState) state = nextState
    if ('bytes' in patch) bytes = Math.max(0, Number(patch.bytes) || 0)
    if ('total' in patch) {
      total = typeof patch.total === 'number' && Number.isFinite(patch.total) && patch.total > 0
        ? patch.total
        : null
    }
    if ('message' in patch) message = clip(patch.message, 200)
    if ('error' in patch) lastError = patch.error == null ? undefined : clip(patch.error, 300)
    if ('version' in patch) version = patch.version == null ? undefined : clip(patch.version, 64)
    percent = state === 'ready'
      ? 100
      : total && total > 0 ? Math.min(100, Math.round((bytes / total) * 100)) : 0
    updatedAt = new Date().toISOString()
    emit()
  }

  function checkAborted(job) {
    if (job.signal.aborted) throw coded('ABORTED', '安装已取消')
  }

  function beginJob(options = {}) {
    if (active) throw coded('IN_PROGRESS', '已有安装任务正在进行')
    const controller = new AbortController()
    const job = { ts: newStamp(), controller, signal: controller.signal, partPath: null }
    const external = options.signal
    if (external) {
      if (external.aborted) throw coded('ABORTED', '安装已取消')
      const relay = () => controller.abort(coded('ABORTED', '安装已取消'))
      external.addEventListener('abort', relay, { once: true })
      job.detachExternal = () => external.removeEventListener('abort', relay)
    }
    active = job
    lastError = undefined
    version = undefined
    bytes = 0
    total = null
    message = ''
    update('downloading', { message: '准备安装' })
    return job
  }

  function endJob(job) {
    job.detachExternal?.()
    if (active === job) active = null
  }

  async function cleanupJob(job) {
    await rm(join(dataDir, `.install-${job.ts}`), { recursive: true, force: true }).catch(() => {})
    if (job.partPath) await rm(job.partPath, { force: true }).catch(() => {})
  }

  async function runJob(job, work) {
    try {
      return await work()
    } catch (err) {
      const aborted = job.signal.aborted || err?.code === 'ABORTED'
      const failure = aborted ? coded('ABORTED', '安装已取消') : toInstallerError(err)
      await cleanupJob(job)
      if (aborted) {
        update('idle', { bytes: 0, total: null, message: '已取消', error: null })
      } else {
        log('warn', `安装失败：${failure.code} ${failure.message}`)
        update('error', { error: `${failure.code}: ${failure.message}` })
      }
      throw failure
    } finally {
      endJob(job)
    }
  }

  async function ensureDirs() {
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    await mkdir(downloadsDir, { recursive: true, mode: 0o700 })
  }

  // ---- 发布清单（release.json） ------------------------------------------
  function manifestTargets(url) {
    const primary = String(url ?? '').trim()
    if (!primary) throw coded('MANIFEST_FETCH_FAILED', '发布清单地址为空')
    const targets = [primary]
    for (const mirror of mirrors) {
      // 只把带 {url} 占位的镜像用于清单；无占位的镜像按安装包地址处理。
      if (mirror.includes('{url}')) targets.push(mirror.replaceAll('{url}', primary))
    }
    return targets
  }

  async function readBounded(body, max) {
    const chunks = []
    let total = 0
    for await (const chunk of iterateSource(body)) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk ?? '')
      if (!buf.length) continue
      total += buf.length
      if (total > max) throw coded('INVALID_MANIFEST', `发布清单超过 ${max} 字节`)
      chunks.push(buf)
    }
    return Buffer.concat(chunks, total).toString('utf8')
  }

  async function downloadManifest(manifestUrl, signal) {
    if (typeof fetchImpl !== 'function') {
      throw coded('MANIFEST_FETCH_FAILED', '当前运行环境没有可用的 fetch')
    }
    const targets = manifestTargets(manifestUrl)
    let lastFailure = null
    for (const target of targets) {
      if (signal?.aborted) throw coded('ABORTED', '安装已取消')
      const attempt = new AbortController()
      const relay = () => attempt.abort(signal?.reason)
      signal?.addEventListener('abort', relay, { once: true })
      const timer = setTimeout(
        () => attempt.abort(coded('MANIFEST_FETCH_FAILED', `发布清单下载超时（${manifestTimeoutMs}ms）`)),
        manifestTimeoutMs
      )
      try {
        const response = await fetchImpl(target, {
          signal: attempt.signal,
          redirect: 'follow',
          headers: { accept: 'application/json' }
        })
        if (!response || typeof response.ok !== 'boolean') {
          throw coded('MANIFEST_FETCH_FAILED', '发布清单响应无效')
        }
        if (!response.ok) {
          throw coded('MANIFEST_FETCH_FAILED', `发布清单下载失败：HTTP ${response.status} ${safeRemoteName(target)}`)
        }
        if (!response.body) throw coded('MANIFEST_FETCH_FAILED', '发布清单响应没有内容')
        const text = await readBounded(response.body, MAX_MANIFEST_BYTES)
        let raw
        try {
          raw = JSON.parse(text)
        } catch {
          throw coded('INVALID_MANIFEST', '发布清单不是合法 JSON')
        }
        return parseManifest(raw)
      } catch (err) {
        if (signal?.aborted) throw coded('ABORTED', '安装已取消')
        if (attempt.signal.aborted && attempt.signal.reason?.code === 'MANIFEST_FETCH_FAILED') {
          throw attempt.signal.reason
        }
        if (err?.code === 'INVALID_MANIFEST' || err?.code === 'MANIFEST_FETCH_FAILED') {
          lastFailure = toInstallerError(err)
        } else {
          lastFailure = toInstallerError(err, 'MANIFEST_FETCH_FAILED')
        }
        log('warn', `发布清单候选失败：${safeRemoteName(target)} ${lastFailure.message}`)
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', relay)
      }
    }
    throw lastFailure ?? coded('MANIFEST_FETCH_FAILED', '所有发布清单地址均不可用')
  }

  async function fetchManifest(options = {}) {
    const url = String(options.manifestUrl ?? releaseManifestUrl).trim() || releaseManifestUrl
    const now = Date.now()
    if (manifestCache !== null && manifestCache.url === url && now - manifestCache.at < manifestTtlMs) {
      return manifestCache.value
    }
    const manifest = await downloadManifest(url, options.signal)
    manifestCache = { url, at: now, value: manifest }
    return manifest
  }

  function describeRelease(manifest, platformKey, base) {
    const compatible = pluginVersion && manifest.minPluginVersion
      ? compareVersions(pluginVersion, manifest.minPluginVersion) >= 0
      : null
    const summary = {
      ...base,
      version: manifest.version,
      minPluginVersion: manifest.minPluginVersion,
      pluginCompatible: compatible,
      platforms: Object.keys(manifest.platforms).sort()
    }
    try {
      const selected = selectRelease(manifest, platformKey)
      return {
        ...summary,
        ok: true,
        available: true,
        url: selected.url,
        size: selected.size,
        sha256: selected.sha256
      }
    } catch (err) {
      const failure = toInstallerError(err, 'INVALID_MANIFEST')
      return {
        ...summary,
        ok: false,
        available: false,
        code: failure.code,
        error: `${failure.code}: ${failure.message}`
      }
    }
  }

  function releaseBase(options = {}) {
    const os = options.platform ?? hostPlatform
    const arch = options.arch ?? hostArch
    const { key, supported } = platformInfo(os, arch)
    const manifestUrl = String(options.manifestUrl ?? releaseManifestUrl).trim() || releaseManifestUrl
    return {
      manifestUrl,
      platform: key,
      platformSupported: supported,
      pluginVersion: pluginVersion || null
    }
  }

  async function releaseStatus(options = {}) {
    const base = releaseBase(options)
    let manifest
    try {
      manifest = await fetchManifest({ ...options, manifestUrl: base.manifestUrl })
    } catch (err) {
      const failure = toInstallerError(err, 'MANIFEST_FETCH_FAILED')
      return {
        ...base,
        ok: false,
        available: false,
        code: failure.code,
        error: `${failure.code}: ${failure.message}`
      }
    }
    return describeRelease(manifest, base.platform, base)
  }

  // 同步快照：只读已有清单缓存，绝不触发网络；状态快照用它展示 release 可用性。
  function releaseSnapshot(options = {}) {
    const base = releaseBase(options)
    const now = Date.now()
    if (
      manifestCache === null ||
      manifestCache.url !== base.manifestUrl ||
      now - manifestCache.at >= manifestTtlMs
    ) {
      return {
        ...base,
        cached: false,
        ok: null,
        available: null
      }
    }
    return {
      ...describeRelease(manifestCache.value, base.platform, base),
      cached: true,
      fetchedAt: manifestCache.at
    }
  }

  // 把任意源写到 part 文件，边写边算 sha256。
  async function writeChunks(iterable, partPath, job, totalHint, signals) {
    const hash = createHash('sha256')
    let written = 0
    const out = createWriteStream(partPath, { flags: 'w', mode: 0o600 })
    // 先挂一个兜底监听：取消时 destroy(err) 的错误事件不能变成未捕获异常。
    out.on('error', () => {})
    const onAbort = () => out.destroy(coded('ABORTED', '安装已取消'))
    for (const signal of signals) signal.addEventListener('abort', onAbort, { once: true })
    try {
      for await (const chunk of iterable) {
        if (signals.some((signal) => signal.aborted)) throw coded('ABORTED', '安装已取消')
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk ?? '')
        if (!buf.length) continue
        written += buf.length
        if (written > maxBytes) throw coded('TOO_LARGE', `安装包超过上限 ${maxBytes} 字节`)
        hash.update(buf)
        if (!out.write(buf)) await once(out, 'drain')
        if (totalHint == null) update('downloading', { bytes: written })
        else update('downloading', { bytes: written, total: totalHint })
      }
      if (signals.some((signal) => signal.aborted)) throw coded('ABORTED', '安装已取消')
      await finishStream(out)
      if (written === 0) throw coded('DOWNLOAD_FAILED', '安装包内容为空')
      return { bytes: written, sha256: hash.digest('hex') }
    } catch (err) {
      await closeWriteStream(out)
      if (signals.some((signal) => signal.aborted)) throw coded('ABORTED', '安装已取消')
      throw toInstallerError(err)
    } finally {
      for (const signal of signals) signal.removeEventListener('abort', onAbort)
    }
  }

  async function extractArchive(job, archivePath, rawDir) {
    await mkdir(rawDir, { recursive: true, mode: 0o700 })
    const source = createReadStream(archivePath)
    const gunzip = createGunzip()
    source.on('error', (err) => gunzip.destroy(err))
    source.pipe(gunzip)
    const reader = new ChunkReader(gunzip[Symbol.asyncIterator](), maxUncompressedBytes)
    let pending = null
    let entries = 0
    try {
      for (;;) {
        checkAborted(job)
        if (!(await reader.ensure(512))) break
        const header = parseTarHeader(await reader.take(512))
        if (!header) break
        entries += 1
        if (entries > MAX_ENTRIES) throw coded('TOO_LARGE', `安装包条目超过 ${MAX_ENTRIES}`)

        let name = header.name
        let size = header.size
        if (pending) {
          if (pending.name) name = pending.name
          if (pending.size != null) size = pending.size
          pending = null
        }

        if (header.type === 'L') {
          if (header.size > MAX_META_BYTES) throw coded('UNSAFE_ARCHIVE', '元数据条目过大')
          const text = cstr(await reader.take(header.size), 0, header.size)
          await reader.skip(padTo512(header.size))
          pending = { name: text }
          continue
        }
        if (header.type === 'x' || header.type === 'g') {
          if (header.size > MAX_META_BYTES) throw coded('UNSAFE_ARCHIVE', 'pax 元数据过大')
          const payload = await reader.take(header.size)
          await reader.skip(padTo512(header.size))
          if (header.type === 'x') pending = { ...(pending ?? {}), ...parsePax(payload) }
          continue
        }
        if (header.type === 'V') {
          await reader.skip(header.size + padTo512(header.size))
          continue
        }
        if (header.type !== '0' && header.type !== '7' && header.type !== '5') {
          throw coded(
            'UNSAFE_ARCHIVE',
            `归档包含不允许的条目类型 ${header.type}：${clip(name, 100)}`
          )
        }

        const { target, parts } = resolveEntry(rawDir, name)
        if (parts.length === 0) {
          await reader.skip(size + padTo512(size))
          continue
        }
        if (header.type === '5') {
          await mkdir(target, { recursive: true, mode: 0o755 })
          await reader.skip(size + padTo512(size))
          continue
        }

        await mkdir(dirname(target), { recursive: true, mode: 0o755 })
        const writable = createWriteStream(target, { flags: 'w', mode: 0o600 })
        try {
          await reader.writeTo(size, writable)
          await finishStream(writable)
        } catch (err) {
          writable.destroy()
          throw err
        }
        const perm = (header.mode & 0o777) || 0o644
        await chmod(target, perm | 0o600)
        await reader.skip(padTo512(size))
      }
      if (entries === 0) throw coded('INVALID_PACKAGE', '安装包为空')
    } catch (err) {
      if (job.signal.aborted) throw coded('ABORTED', '安装已取消')
      throw toInstallerError(err, 'CORRUPT_ARCHIVE')
    } finally {
      await reader.close()
      gunzip.destroy()
      source.destroy()
    }
  }

  async function resolvePackageRoot(rawDir) {
    const top = await readdir(rawDir, { withFileTypes: true }).catch(() => [])
    if (top.length === 0) throw coded('INVALID_PACKAGE', '安装包为空')
    if (top.length === 1 && top[0].isDirectory()) return join(rawDir, top[0].name)
    return rawDir
  }

  async function validatePackage(root, platformKey) {
    for (const rel of requiredFiles(platformKey)) {
      const info = await stat(join(root, rel)).catch(() => null)
      if (!info || !info.isFile()) {
        throw coded('INVALID_PACKAGE', `安装包缺少必需文件 ${rel}`)
      }
    }
    const os = String(platformKey ?? '').split('-')[0] || process.platform
    // Windows 没有可执行位，chmod 无意义且会被忽略；只对类 Unix 平台设置。
    if (os === 'win32') return
    await chmod(join(root, engineBinaryName(os)), 0o755)
  }

  async function readVersion(root) {
    try {
      const text = await readFile(join(root, 'VERSION'), 'utf8')
      return firstLine(text)
    } catch {
      return null
    }
  }

  async function pruneBackups() {
    const names = await readdir(dataDir).catch(() => [])
    const backups = names
      .filter((name) => /^\.backup-\d+/.test(name))
      .map((name) => ({ name, at: Number(name.slice('.backup-'.length).split('-')[0]) || 0 }))
      .sort((a, b) => b.at - a.at)
    for (const entry of backups.slice(1)) {
      await rm(join(dataDir, entry.name), { recursive: true, force: true }).catch(() => {})
    }
  }

  async function swapInstall(sourceDir, ts) {
    await mkdir(dirname(targetDir), { recursive: true, mode: 0o700 })
    const backup = join(dataDir, `.backup-${ts}`)
    const hadOld = await stat(targetDir).then(() => true).catch(() => false)
    if (hadOld) {
      try {
        await rename(targetDir, backup)
      } catch (err) {
        throw coded('INSTALL_FAILED', `备份旧版本失败：${err?.message ?? err}`)
      }
    }
    try {
      await rename(sourceDir, targetDir)
    } catch (err) {
      if (hadOld) await rename(backup, targetDir).catch(() => {})
      throw coded('INSTALL_FAILED', `切换到目标目录失败：${err?.message ?? err}`)
    }
    await pruneBackups()
  }

  async function finalize(job, { bytes: written, sha256: computed, filename, expectedSha, expectedSize }) {
    const expected = normalizeSha(expectedSha)
    update('verifying', { bytes: written, total: written, message: '校验安装包' })
    if (expectedSize != null && written !== expectedSize) {
      throw coded(
        'SIZE_MISMATCH',
        `安装包大小不匹配：期望 ${expectedSize} 字节，实际 ${written} 字节`
      )
    }
    if (expected && expected !== computed) {
      throw coded(
        'SHA256_MISMATCH',
        `sha256 不匹配：期望 ${clip(expected, 16)}…，实际 ${clip(computed, 16)}…`
      )
    }

    const installDir = join(dataDir, `.install-${job.ts}`)
    const rawDir = join(installDir, 'raw')
    try {
      update('extracting', { message: '解压安装包' })
      await extractArchive(job, job.partPath, rawDir)
      checkAborted(job)

      const root = await resolvePackageRoot(rawDir)
      // 包平台优先按文件名判定（win32-amd64.tar.gz），无平台文件名时退回本机平台。
      const packagePlatform = platformFromFilename(filename) ?? hostPlatformKey
      await validatePackage(root, packagePlatform)
      checkAborted(job)
      const versionText = await readVersion(root)

      update('installing', { message: '切换到新版本' })
      await swapInstall(root, job.ts)
      await rm(job.partPath, { force: true }).catch(() => {})

      const installedAt = new Date().toISOString()
      update('ready', {
        bytes: written,
        total: written,
        message: '安装完成',
        version: versionText ?? undefined
      })
      return {
        ok: true,
        version: versionText,
        platform: packagePlatform,
        bytes: written,
        sha256: computed,
        installedAt
      }
    } finally {
      await rm(installDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  async function downloadToPart(job, url) {
    const primary = String(url ?? '').trim()
    if (!primary) throw coded('DOWNLOAD_FAILED', '下载地址为空')
    const targets = [primary]
    for (const mirror of mirrors) {
      targets.push(mirror.includes('{url}') ? mirror.replaceAll('{url}', primary) : mirror)
    }

    let lastFailure = null
    for (const target of targets) {
      checkAborted(job)
      const attempt = new AbortController()
      const relay = () => attempt.abort(job.signal.reason)
      job.signal.addEventListener('abort', relay, { once: true })
      const timer = setTimeout(
        () => attempt.abort(coded('DOWNLOAD_TIMEOUT', `下载超时（${downloadTimeoutMs}ms）`)),
        downloadTimeoutMs
      )
      let body = null
      try {
        const response = await fetchImpl(target, {
          signal: attempt.signal,
          redirect: 'follow',
          headers: { accept: 'application/octet-stream' }
        })
        if (!response || typeof response.ok !== 'boolean') {
          throw coded('DOWNLOAD_FAILED', '下载响应无效')
        }
        if (!response.ok) {
          throw coded('DOWNLOAD_FAILED', `下载失败：HTTP ${response.status} ${safeRemoteName(target)}`)
        }
        body = response.body
        if (!body) throw coded('DOWNLOAD_FAILED', '下载响应没有内容')
        const length = Number(response.headers?.get?.('content-length'))
        const hint = Number.isFinite(length) && length > 0 ? length : null
        if (hint && hint > maxBytes) {
          throw coded('TOO_LARGE', `安装包 ${hint} 字节超过上限 ${maxBytes}`)
        }
        update('downloading', { bytes: 0, total: hint, message: `下载 ${safeRemoteName(target)}` })
        const written = await writeChunks(iterateSource(body), job.partPath, job, hint, [job.signal, attempt.signal])
        return { ...written, finalUrl: typeof response.url === 'string' && response.url ? response.url : target }
      } catch (err) {
        try {
          await body?.cancel?.()
        } catch {
          // 忽略 body 取消失败
        }
        if (job.signal.aborted) throw coded('ABORTED', '安装已取消')
        if (attempt.signal.aborted && attempt.signal.reason?.code === 'DOWNLOAD_TIMEOUT') {
          throw attempt.signal.reason
        }
        if (err?.code === 'TOO_LARGE' || err?.code === 'DOWNLOAD_TIMEOUT') {
          throw toInstallerError(err)
        }
        lastFailure = toInstallerError(err, 'DOWNLOAD_FAILED')
        log('warn', `下载候选失败：${safeRemoteName(target)} ${lastFailure.message}`)
      } finally {
        clearTimeout(timer)
        job.signal.removeEventListener('abort', relay)
      }
    }
    throw lastFailure ?? coded('DOWNLOAD_FAILED', '所有下载地址均不可用')
  }

  // ---- 公开方法 -----------------------------------------------------------

  function detect(overrides = {}) {
    const os = overrides.platform ?? hostPlatform
    const arch = overrides.arch ?? hostArch
    const { key, supported } = platformInfo(os, arch)
    return {
      os,
      arch,
      key,
      supported,
      existing: readExistingSync(key),
      manifestUrl: String(overrides.manifestUrl ?? releaseManifestUrl),
      pluginVersion: pluginVersion || null
    }
  }

  function readExistingSync(platformKey = hostPlatformKey) {
    try {
      if (!statSync(targetDir).isDirectory()) return { installed: false, version: null }
      for (const rel of requiredFiles(platformKey)) {
        if (!statSync(join(targetDir, rel)).isFile()) return { installed: false, version: null }
      }
      let installedVersion = null
      try {
        const text = readFileSync(join(targetDir, 'VERSION'), 'utf8')
        installedVersion = firstLine(text)
      } catch {
        installedVersion = null
      }
      return { installed: true, version: installedVersion }
    } catch {
      return { installed: false, version: null }
    }
  }

  // 从发布清单自动选择当前平台安装包：清单/哈希/大小任一不合法都在改状态前失败。
  async function installFromRelease(options = {}) {
    const os = options.platform ?? hostPlatform
    const arch = options.arch ?? hostArch
    const { key } = platformInfo(os, arch)
    const manifest = await fetchManifest(options)
    const selected = selectRelease(manifest, key)
    if (pluginVersion && manifest.minPluginVersion && compareVersions(pluginVersion, manifest.minPluginVersion) < 0) {
      throw coded(
        'PLUGIN_TOO_OLD',
        `插件版本 ${pluginVersion} 低于发布清单要求的 ${manifest.minPluginVersion}`
      )
    }
    const result = await installFromUrl(selected.url, {
      sha256: selected.sha256,
      size: selected.size,
      filename: options.filename,
      signal: options.signal
    })
    return {
      ...result,
      releaseVersion: manifest.version,
      releasePlatform: selected.platform,
      releaseUrl: selected.url
    }
  }

  async function installFromUrl(url, options = {}) {
    const job = beginJob(options)
    return runJob(job, async () => {
      if (typeof fetchImpl !== 'function') {
        throw coded('DOWNLOAD_FAILED', '当前运行环境没有可用的 fetch')
      }
      await ensureDirs()
      job.partPath = join(downloadsDir, `${job.ts}.tar.gz.part`)
      const result = await downloadToPart(job, url)
      const filename = options.filename
        ? sanitizeFilename(options.filename)
        : filenameFromUrl(result.finalUrl ?? url)
      return finalize(job, {
        bytes: result.bytes,
        sha256: result.sha256,
        filename,
        expectedSha: options.sha256,
        expectedSize: options.size
      })
    })
  }

  async function installFromFile(filePath, options = {}) {
    const job = beginJob(options)
    return runJob(job, async () => {
      const source = resolve(String(filePath ?? ''))
      const info = await stat(source).catch(() => null)
      if (!info || !info.isFile()) {
        throw coded('FILE_NOT_FOUND', `安装包不存在：${clip(basename(source), 120)}`)
      }
      if (info.size > maxBytes) {
        throw coded('TOO_LARGE', `安装包 ${info.size} 字节超过上限 ${maxBytes}`)
      }
      await ensureDirs()
      job.partPath = join(downloadsDir, `${job.ts}.tar.gz.part`)
      update('downloading', { bytes: 0, total: info.size, message: '读取本地安装包' })
      const result = await writeChunks(createReadStream(source), job.partPath, job, info.size, [job.signal])
      return finalize(job, {
        bytes: result.bytes,
        sha256: result.sha256,
        filename: basename(source),
        expectedSha: options.sha256
      })
    })
  }

  async function installFromStream(streamOrIterable, options = {}) {
    const job = beginJob(options)
    return runJob(job, async () => {
      const filename = sanitizeFilename(options.filename) || 'upload.tar.gz'
      await ensureDirs()
      job.partPath = join(downloadsDir, `${job.ts}.tar.gz.part`)
      update('downloading', { bytes: 0, total: null, message: `接收上传 ${filename}` })
      const result = await writeChunks(
        iterateSource(streamOrIterable),
        job.partPath,
        job,
        null,
        [job.signal]
      )
      return finalize(job, {
        bytes: result.bytes,
        sha256: result.sha256,
        filename,
        expectedSha: options.sha256
      })
    })
  }

  function cancel() {
    const job = active
    if (!job) return { cancelled: false }
    job.controller.abort(coded('ABORTED', '安装已取消'))
    return { cancelled: true }
  }

  function status() {
    return snapshot()
  }

  return {
    detect,
    releaseStatus,
    releaseSnapshot,
    installFromRelease,
    installFromUrl,
    installFromFile,
    installFromStream,
    status,
    cancel
  }
}
