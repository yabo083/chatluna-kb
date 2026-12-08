// 可选、签名的 OCR 组件包管理器。
//
// 设计目标：默认安装不包含任何 tesseract/poppler/tessdata，也不调用 apt/sudo 或任何包管理器。
// 用户点击「下载 OCR 组件」后，插件从发布清单下载与当前平台匹配的 tar.gz，校验签名与哈希，
// 解包到 <dataDir>/ocr/<version>/，再把 OCR 环境变量注入托管引擎子进程。
//
// 不变量（改代码前先读）：
// - 先验签后信任：只对清单的原始字节做 Ed25519 验证，验证通过前绝不读取/使用其中的 URL、大小或哈希。
// - 全程 ExecFile/固定参数，绝无 shell 字符串；下载/解包都有字节上限与超时。
// - 解包只允许单个顶层目录与普通文件/目录：拒绝绝对路径、`..`、符号链接、硬链接、设备、FIFO、
//   重复路径、超量条目与超量字节。
// - 落盘有界：下载与解包均流式，不把整个包读进内存。
// - 所有 http 错误、日志与返回值都不包含密钥、绝对用户路径或命令原始输出。
// - install/remove 单飞；状态切换先写 state.json 再动目录，失败不破坏旧版本。
//
// 发布清单（manifest）形状：
// {
//   "schema": 1,
//   "version": "2026.12.0",
//   "generatedAt": "2026-12-09T00:00:00Z",
//   "platforms": {
//     "linux-amd64": {"url":"https://…","sha256":"<64 hex>","size":123,"archive":"tar.gz","languages":["chi_sim","eng"]},
//     "win32-amd64": {"url":"https://…","sha256":"<64 hex>","size":123,"archive":"tar.gz","languages":["chi_sim","eng"]}
//   }
// }
// 签名文件为 `${manifestUrl}.sig`：对清单原始字节签名后的 base64 文本。
//
// 离线安装（从本地上传 tar.gz）本轮不实现；未来可在同一校验/自检流程上增加 installFromFile。
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign as signBytes, verify as verifyBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createReadStream, existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { chmod, mkdir, open, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { delimiter, dirname, join, resolve, sep } from 'node:path'
import { createGunzip } from 'node:zlib'

export const DEFAULT_OCR_MANIFEST_URL =
  'https://github.com/yabo083/weknora-lite-kb/releases/download/ocr-latest/ocr-release.json'

const MANIFEST_TIMEOUT_MS = 30_000
const DOWNLOAD_TIMEOUT_MS = 15 * 60_000
const SELFTEST_TIMEOUT_MS = 10_000
const MAX_MANIFEST_BYTES = 1024 * 1024
const MAX_SIGNATURE_BYTES = 8 * 1024
const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024
const MAX_EXTRACT_BYTES = 512 * 1024 * 1024
const MAX_ENTRY_BYTES = 256 * 1024 * 1024
const MAX_ENTRIES = 4096
const MAX_LANGUAGES = 32
const REQUIRED_LANGUAGES = ['chi_sim', 'eng']
const MAX_VERSION_LENGTH = 64
const OCR_SUBDIR = 'ocr'
const STATE_FILE = 'state.json'
const TAR_BLOCK = 512

const TOOL_NAMES = ['tesseract', 'pdftoppm']

function coded(code, message) {
  const err = new Error(message)
  err.code = code
  return err
}

function safeLog(logger, level, message) {
  try {
    const fn = logger?.[level]
    if (typeof fn === 'function') fn.call(logger, message)
  } catch {
    // 日志失败绝不影响安装。
  }
}

function binaryName(name, platform) {
  return platform === 'win32' ? `${name}.exe` : name
}

function safeVersion(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text.length === 0 || text.length > MAX_VERSION_LENGTH) return null
  if (text === '.' || text === '..') return null
  // 单段、无路径分隔符、无控制字符：版本号只用于 `<ocr>/<version>/` 目录名。
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(text)) return null
  return text
}

export function platformKey(platform = process.platform, arch = process.arch) {
  const normalizedArch = arch === 'x64' ? 'amd64' : arch === 'ia32' ? '386' : arch
  return `${platform}-${normalizedArch}`
}

function parsePublicKey(input) {
  if (input !== null && typeof input === 'object' && input.type === 'public') return input
  const text = Buffer.isBuffer(input) ? input : String(input ?? '').trim().replace(/\s+/g, '')
  if (text.length === 0) throw coded('OCR_SIGNING_KEY_MISSING', '缺少 OCR 清单签名公钥')
  try {
    const der = Buffer.isBuffer(text) ? text : Buffer.from(text, 'base64')
    return createPublicKey({ key: der, format: 'der', type: 'spki' })
  } catch {
    throw coded('OCR_SIGNING_KEY_INVALID', 'OCR 清单签名公钥无效')
  }
}

/** 对清单原始字节签名；对象按 JSON.stringify（无空格）序列化。 */
export function signManifest(manifest, privateKey) {
  const bytes = Buffer.isBuffer(manifest)
    ? manifest
    : typeof manifest === 'string'
      ? Buffer.from(manifest, 'utf8')
      : Buffer.from(JSON.stringify(manifest), 'utf8')
  const key = privateKey !== null && typeof privateKey === 'object' && privateKey.type === 'private'
    ? privateKey
    : createPrivateKey(privateKey)
  return signBytes(null, bytes, key).toString('base64')
}

export function verifyManifestSignature(bytes, signatureBase64, publicKey) {
  const signature = Buffer.from(String(signatureBase64 ?? '').replace(/\s+/g, ''), 'base64')
  if (signature.length === 0) return false
  try {
    return verifyBytes(null, bytes, publicKey, signature)
  } catch {
    return false
  }
}

// ---- 限时/限量读取 ------------------------------------------------------
function withDeadline(ms) {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, ms)
  timer.unref?.()
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    clear: () => clearTimeout(timer)
  }
}

async function readBounded(stream, max) {
  if (!stream) throw coded('OCR_EMPTY_RESPONSE', '响应没有内容')
  const chunks = []
  let total = 0
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk ?? '')
    if (buf.length === 0) continue
    total += buf.length
    if (total > max) throw coded('OCR_RESPONSE_TOO_LARGE', `响应超过 ${max} 字节上限`)
    chunks.push(buf)
  }
  return Buffer.concat(chunks, total)
}

async function fetchBytes(fetchImpl, url, { max, timeoutMs, headers }) {
  if (typeof fetchImpl !== 'function') throw coded('OCR_FETCH_UNAVAILABLE', '当前运行环境没有可用的 fetch')
  const deadline = withDeadline(timeoutMs)
  try {
    const response = await fetchImpl(url, {
      signal: deadline.signal,
      redirect: 'follow',
      headers
    })
    if (!response || typeof response.ok !== 'boolean') throw coded('OCR_FETCH_FAILED', '响应无效')
    if (!response.ok) throw coded('OCR_FETCH_FAILED', `下载失败：HTTP ${response.status}`)
    const length = Number(response.headers?.get?.('content-length'))
    if (Number.isFinite(length) && length > max) {
      throw coded('OCR_RESPONSE_TOO_LARGE', `响应超过 ${max} 字节上限`)
    }
    return await readBounded(response.body, max)
  } catch (err) {
    if (deadline.timedOut()) throw coded('OCR_FETCH_TIMEOUT', `请求超时（${timeoutMs}ms）`)
    if (isOcrError(err)) throw err
    throw coded('OCR_FETCH_FAILED', '下载失败')
  } finally {
    deadline.clear()
  }
}

function isOcrError(err) {
  return typeof err?.code === 'string' && err.code.startsWith('OCR_')
}

function mirrorTargets(url, mirrors) {
  const primary = String(url ?? '').trim()
  if (!/^https?:\/\//i.test(primary)) throw coded('OCR_INVALID_URL', '下载地址必须是 http(s) URL')
  const targets = [primary]
  for (const mirror of mirrors) {
    if (typeof mirror !== 'string' || mirror.trim() === '') continue
    targets.push(mirror.includes('{url}') ? mirror.replaceAll('{url}', primary) : mirror)
  }
  return targets
}

async function fetchManifestWithSignature(fetchImpl, manifestUrl, mirrors) {
  const targets = mirrorTargets(manifestUrl, mirrors.filter((m) => m.includes('{url}')))
  let lastError = null
  for (const target of targets) {
    try {
      const bytes = await fetchBytes(fetchImpl, target, {
        max: MAX_MANIFEST_BYTES,
        timeoutMs: MANIFEST_TIMEOUT_MS,
        headers: { accept: 'application/json' }
      })
      const signatureBytes = await fetchBytes(fetchImpl, `${target}.sig`, {
        max: MAX_SIGNATURE_BYTES,
        timeoutMs: MANIFEST_TIMEOUT_MS,
        headers: { accept: 'text/plain' }
      })
      return { bytes, signature: signatureBytes.toString('utf8').trim() }
    } catch (err) {
      lastError = err
    }
  }
  throw lastError ?? coded('OCR_FETCH_FAILED', '发布清单下载失败')
}

function parseManifest(bytes) {
  let raw
  try {
    raw = JSON.parse(bytes.toString('utf8'))
  } catch {
    throw coded('OCR_INVALID_MANIFEST', '发布清单不是合法 JSON')
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw coded('OCR_INVALID_MANIFEST', '发布清单结构无效')
  }
  if (raw.schema !== 1) throw coded('OCR_INVALID_MANIFEST', '发布清单 schema 不受支持')
  const version = safeVersion(raw.version)
  if (version === null) throw coded('OCR_INVALID_MANIFEST', '发布清单版本号无效')
  return { version, platforms: raw.platforms }
}

function validatePlatformEntry(rawEntry, key) {
  if (rawEntry === null || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
    throw coded('OCR_INVALID_MANIFEST', `平台 ${key} 的条目无效`)
  }
  const url = String(rawEntry.url ?? '').trim()
  if (!/^https?:\/\//i.test(url)) throw coded('OCR_INVALID_MANIFEST', `平台 ${key} 的下载地址无效`)
  const sha256 = String(rawEntry.sha256 ?? '').trim().toLowerCase()
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw coded('OCR_INVALID_MANIFEST', `平台 ${key} 的 sha256 无效`)
  const size = Number(rawEntry.size)
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw coded('OCR_INVALID_MANIFEST', `平台 ${key} 的 size 无效`)
  }
  if (size > MAX_DOWNLOAD_BYTES) throw coded('OCR_INVALID_MANIFEST', `平台 ${key} 的包超过大小上限`)
  if (rawEntry.archive !== 'tar.gz') {
    throw coded('OCR_INVALID_MANIFEST', `平台 ${key} 的 archive 仅支持 tar.gz`)
  }
  const languages = Array.isArray(rawEntry.languages)
    ? rawEntry.languages.filter((item) => typeof item === 'string' && item.trim() !== '').map((item) => item.trim())
    : []
  return { url, sha256, size, languages }
}

// ---- tar.gz 安全解包 ----------------------------------------------------
function parseOctal(buf) {
  const text = buf.toString('ascii').replace(/\0.*$/s, '').trim()
  if (text === '') return 0
  if (!/^[0-7]+$/.test(text)) return null
  const value = Number.parseInt(text, 8)
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

function headerName(block) {
  const name = block.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '')
  const prefix = block.subarray(345, 500).toString('utf8').replace(/\0.*$/s, '')
  return prefix ? `${prefix}/${name}` : name
}

function headerChecksumValid(block) {
  const stored = parseOctal(block.subarray(148, 156))
  if (stored === null) return false
  let sum = 0
  for (let i = 0; i < TAR_BLOCK; i += 1) sum += i >= 148 && i < 156 ? 0x20 : block[i]
  return stored === sum
}

function isZeroBlock(block) {
  for (let i = 0; i < TAR_BLOCK; i += 1) if (block[i] !== 0) return false
  return true
}

function safeSegments(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.includes('\0')) {
    throw coded('OCR_UNSAFE_ARCHIVE', '压缩包包含非法路径')
  }
  const text = raw.replaceAll('\\', '/')
  if (text.startsWith('/') || /^[A-Za-z]:/.test(text)) {
    throw coded('OCR_UNSAFE_ARCHIVE', '压缩包包含绝对路径')
  }
  const segments = []
  for (const part of text.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') throw coded('OCR_UNSAFE_ARCHIVE', '压缩包包含路径穿越')
    if (part.length > 255) throw coded('OCR_UNSAFE_ARCHIVE', '压缩包路径过长')
    segments.push(part)
  }
  if (segments.length === 0) throw coded('OCR_UNSAFE_ARCHIVE', '压缩包包含空路径')
  return segments
}

class ByteReader {
  constructor(stream) {
    this.iterator = stream[Symbol.asyncIterator]()
    this.buffer = Buffer.alloc(0)
    this.ended = false
  }

  async ensure(min) {
    while (this.buffer.length < min && !this.ended) {
      const next = await this.iterator.next()
      if (next.done) {
        this.ended = true
        break
      }
      const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value ?? '')
      if (chunk.length === 0) continue
      this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    }
    return this.buffer.length >= min
  }

  async readExact(size) {
    if (size === 0) return Buffer.alloc(0)
    if (!(await this.ensure(size))) throw coded('OCR_INVALID_ARCHIVE', '压缩包被截断')
    const out = this.buffer.subarray(0, size)
    this.buffer = this.buffer.subarray(size)
    return out
  }

  async skip(size) {
    let remaining = size
    while (remaining > 0) {
      if (this.buffer.length === 0 && !(await this.ensure(1))) {
        throw coded('OCR_INVALID_ARCHIVE', '压缩包被截断')
      }
      const take = Math.min(remaining, this.buffer.length)
      this.buffer = this.buffer.subarray(take)
      remaining -= take
    }
  }

  async writeTo(handle, size) {
    let remaining = size
    while (remaining > 0) {
      if (this.buffer.length === 0 && !(await this.ensure(1))) {
        throw coded('OCR_INVALID_ARCHIVE', '压缩包被截断')
      }
      const take = Math.min(remaining, this.buffer.length)
      const chunk = this.buffer.subarray(0, take)
      this.buffer = this.buffer.subarray(take)
      remaining -= take
      await handle.write(chunk)
    }
  }
}

function paddingFor(size) {
  return (TAR_BLOCK - (size % TAR_BLOCK)) % TAR_BLOCK
}

function containsPath(root, target) {
  const base = resolve(root)
  const abs = resolve(target)
  return abs === base || abs.startsWith(base + sep)
}

async function extractTarGz(archivePath, destDir) {
  const gunzip = createGunzip()
  const source = createReadStream(archivePath)
  source.on('error', (err) => gunzip.destroy(err))
  source.pipe(gunzip)
  gunzip.on('error', (err) => source.destroy(err))
  const reader = new ByteReader(gunzip)
  const entries = new Set()
  let count = 0
  let totalBytes = 0
  let root = null
  let longName = null

  try {
    for (;;) {
      const block = await reader.readExact(TAR_BLOCK)
      if (isZeroBlock(block)) {
        const second = await reader.readExact(TAR_BLOCK).catch(() => null)
        if (second !== null && !isZeroBlock(second)) {
          throw coded('OCR_INVALID_ARCHIVE', '压缩包结构无效')
        }
        break
      }
      if (!headerChecksumValid(block)) throw coded('OCR_INVALID_ARCHIVE', '压缩包校验和无效')

      const type = String.fromCharCode(block[156]) || '0'
      const size = parseOctal(block.subarray(124, 136))
      if (size === null) throw coded('OCR_INVALID_ARCHIVE', '压缩包条目大小无效')
      if (size > MAX_ENTRY_BYTES) throw coded('OCR_ARCHIVE_TOO_LARGE', '压缩包单文件超过上限')
      const mode = parseOctal(block.subarray(100, 108)) ?? 0o600

      // GNU 长文件名头：内容就是真正的名字，随后继续读下一个 header。
      if (type === 'L') {
        const raw = await reader.readExact(size)
        await reader.skip(paddingFor(size))
        longName = raw.toString('utf8').replace(/\0.*$/s, '')
        continue
      }
      // PAX 扩展头与全局头只跳过；路径在下一个 header 里（超长路径随包体拒绝）。
      if (type === 'x' || type === 'g') {
        await reader.skip(size + paddingFor(size))
        continue
      }
      if (type === '1' || type === '2') throw coded('OCR_UNSAFE_ARCHIVE', '压缩包包含链接')
      if (type !== '0' && type !== '5') throw coded('OCR_UNSAFE_ARCHIVE', '压缩包包含不支持的条目类型')

      const name = longName ?? headerName(block)
      longName = null
      const segments = safeSegments(name)
      const top = segments[0]
      if (root === null) root = top
      else if (top !== root) throw coded('OCR_UNSAFE_ARCHIVE', '压缩包包含多个顶层目录')
      if (segments.length === 1 && type !== '5') throw coded('OCR_UNSAFE_ARCHIVE', '压缩包顶层必须是单个目录')

      count += 1
      if (count > MAX_ENTRIES) throw coded('OCR_ARCHIVE_TOO_LARGE', '压缩包条目过多')
      totalBytes += size
      if (totalBytes > MAX_EXTRACT_BYTES) throw coded('OCR_ARCHIVE_TOO_LARGE', '压缩包解包后超过上限')

      const rel = segments.join('/')
      if (entries.has(rel)) throw coded('OCR_UNSAFE_ARCHIVE', '压缩包包含重复路径')
      entries.add(rel)
      const target = join(destDir, ...segments)
      if (!containsPath(destDir, target)) throw coded('OCR_UNSAFE_ARCHIVE', '压缩包路径越界')

      if (type === '5') {
        await mkdir(target, { recursive: true, mode: 0o700 })
        await chmod(target, 0o700).catch(() => {})
        await reader.skip(size + paddingFor(size))
        continue
      }

      await mkdir(dirname(target), { recursive: true, mode: 0o700 })
      const handle = await open(target, 'wx', 0o600)
      try {
        await reader.writeTo(handle, size)
      } finally {
        await handle.close()
      }
      await reader.skip(paddingFor(size))
      // 二进制必须可执行；其余文件/目录保持 0600/0700。
      await chmod(target, (mode & 0o111) !== 0 ? 0o700 : 0o600).catch(() => {})
    }
  } finally {
    source.destroy()
    gunzip.destroy()
  }

  if (root === null) throw coded('OCR_INVALID_ARCHIVE', '压缩包为空')
  const rootPath = join(destDir, root)
  if (!containsPath(destDir, rootPath)) throw coded('OCR_UNSAFE_ARCHIVE', '压缩包路径越界')
  return { rootName: root, rootPath }
}

// ---- 包布局与自检 ------------------------------------------------------
function packLayout(root, platform) {
  const binDir = join(root, 'bin')
  const tessdataDir = join(root, 'tessdata')
  return { binDir, tessdataDir }
}

function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function listLanguagesSync(dir) {
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith('.traineddata'))
      .map((name) => name.slice(0, -'.traineddata'.length))
      .filter((name) => name !== '')
      .sort()
      .slice(0, MAX_LANGUAGES)
  } catch {
    return []
  }
}

function layoutValidSync(root, platform) {
  try {
    if (!statSync(root).isDirectory()) return false
  } catch {
    return false
  }
  const { binDir, tessdataDir } = packLayout(root, platform)
  for (const tool of TOOL_NAMES) if (!isFile(join(binDir, binaryName(tool, platform)))) return false
  for (const language of REQUIRED_LANGUAGES) if (!isFile(join(tessdataDir, `${language}.traineddata`))) return false
  return true
}

async function validateExtractedLayout(root, platform) {
  const { binDir, tessdataDir } = packLayout(root, platform)
  const fail = (detail) => {
    throw coded('OCR_INVALID_PACK', `OCR 组件包缺少必要文件：${detail}`)
  }
  for (const tool of TOOL_NAMES) {
    const file = join(binDir, binaryName(tool, platform))
    if (!isFile(file)) fail(`bin/${binaryName(tool, platform)}`)
  }
  for (const language of REQUIRED_LANGUAGES) {
    const file = join(tessdataDir, `${language}.traineddata`)
    if (!isFile(file)) fail(`tessdata/${language}.traineddata`)
  }
  // 许可/声明文件：根目录或 licenses/ 下的 LICENSE/NOTICE/COPYING 等。
  const names = await readdir(root).catch(() => [])
  const licenseAtRoot = names.some((name) => /^(licen[cs]e|notice|copying|third[-_]?party)/i.test(name))
  let licenseInDir = false
  for (const name of names) {
    if (!/^(licen[cs]es?|third[-_]?party)$/i.test(name)) continue
    const nested = await readdir(join(root, name)).catch(() => [])
    if (nested.some((entry) => /^(licen[cs]e|notice|copying)/i.test(entry))) {
      licenseInDir = true
      break
    }
  }
  if (!licenseAtRoot && !licenseInDir) fail('LICENSE/NOTICE')
  return { binDir, tessdataDir }
}

function runTool(file, args, env) {
  return new Promise((resolvePromise) => {
    try {
      execFile(
        file,
        args,
        {
          timeout: SELFTEST_TIMEOUT_MS,
          killSignal: 'SIGKILL',
          maxBuffer: 256 * 1024,
          windowsHide: true,
          env
        },
        (err, stdout, stderr) => {
          resolvePromise({ err, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
        }
      )
    } catch (err) {
      resolvePromise({ err, stdout: '', stderr: '' })
    }
  })
}

async function selfTestPackage(binDir, tessdataDir, platform, baseEnv) {
  const env = { ...(baseEnv ?? process.env), TESSDATA_PREFIX: tessdataDir }
  const tesseract = join(binDir, binaryName('tesseract', platform))
  const pdftoppm = join(binDir, binaryName('pdftoppm', platform))

  const version = await runTool(tesseract, ['--version'], env)
  if (version.err && version.err.code !== 'ENOENT') {
    // 非零退出也可能是正常版本输出；只有超时时一定失败。
    if (version.err.killed) throw coded('OCR_SELFTEST_FAILED', 'tesseract 自检超时')
  }
  if (version.err?.code === 'ENOENT') throw coded('OCR_SELFTEST_FAILED', 'tesseract 无法执行')
  if (!version.err && `${version.stdout}${version.stderr}`.trim() === '') {
    throw coded('OCR_SELFTEST_FAILED', 'tesseract 没有版本输出')
  }

  const langs = await runTool(tesseract, ['--list-langs'], env)
  if (langs.err) throw coded('OCR_SELFTEST_FAILED', 'tesseract --list-langs 失败')
  const available = new Set(`${langs.stdout}\n${langs.stderr}`.split(/\s+/).filter(Boolean))
  const missing = REQUIRED_LANGUAGES.filter((language) => !available.has(language))
  if (missing.length > 0) {
    throw coded('OCR_SELFTEST_FAILED', `tesseract 缺少语言包：${missing.join(', ')}`)
  }

  const poppler = await runTool(pdftoppm, ['-v'], env)
  if (poppler.err?.code === 'ENOENT') throw coded('OCR_SELFTEST_FAILED', 'pdftoppm 无法执行')
  if (poppler.err?.killed) throw coded('OCR_SELFTEST_FAILED', 'pdftoppm 自检超时')
  if (!poppler.err && `${poppler.stdout}${poppler.stderr}`.trim() === '') {
    throw coded('OCR_SELFTEST_FAILED', 'pdftoppm 没有版本输出')
  }
  return true
}

// ---- 管理器 ------------------------------------------------------------
export function createOcrPackManager(options = {}) {
  const dataDir = String(options.dataDir ?? '').trim()
  if (dataDir === '') throw new TypeError('createOcrPackManager: dataDir is required')
  const platform = String(options.platform ?? process.platform)
  const arch = String(options.arch ?? process.arch)
  const manifestUrl = String(options.manifestUrl ?? DEFAULT_OCR_MANIFEST_URL).trim() || DEFAULT_OCR_MANIFEST_URL
  const mirrors = Array.isArray(options.mirrors)
    ? options.mirrors.filter((item) => typeof item === 'string' && item.trim() !== '')
    : []
  const logger = options.logger
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch
  const execEnv = options.env && typeof options.env === 'object' ? options.env : process.env
  const key = platformKey(platform, arch)

  let publicKey = null
  try {
    publicKey = parsePublicKey(options.publicKey)
  } catch (err) {
    publicKey = null
    safeLog(logger, 'warn', `OCR 签名公钥不可用：${err?.code ?? 'INVALID'}`)
  }

  const ocrRoot = join(dataDir, OCR_SUBDIR)
  const statePath = join(ocrRoot, STATE_FILE)

  function packRoot(version) {
    return join(ocrRoot, version)
  }

  function readStateSync() {
    try {
      return JSON.parse(readFileSync(statePath, 'utf8'))
    } catch {
      return null
    }
  }

  function currentStatus() {
    const state = readStateSync()
    const version = safeVersion(state?.activeVersion)
    if (state?.mode === 'pack' && version !== null) {
      const root = packRoot(version)
      if (layoutValidSync(root, platform)) {
        const { binDir, tessdataDir } = packLayout(root, platform)
        return {
          installed: true,
          mode: 'pack',
          activeVersion: version,
          binDir,
          tessdataDir,
          languages: listLanguagesSync(tessdataDir),
          source: 'pack',
          sha256: typeof state.sha256 === 'string' ? state.sha256 : null,
          installedAt: typeof state.installedAt === 'string' ? state.installedAt : null,
          platform: key
        }
      }
    }
    return {
      installed: false,
      mode: 'system',
      activeVersion: null,
      binDir: '',
      tessdataDir: '',
      languages: [],
      source: 'none',
      platform: key
    }
  }

  function status() {
    try {
      return currentStatus()
    } catch {
      return {
        installed: false,
        mode: 'system',
        activeVersion: null,
        binDir: '',
        tessdataDir: '',
        languages: [],
        source: 'none',
        platform: key
      }
    }
  }

  function resolveEnv() {
    const snap = status()
    if (snap.mode !== 'pack' || snap.installed !== true) return {}
    // WEKNORA_OCR_BIN_DIR is the explicit contract for the current engine.
    // Prepending the pack to PATH also makes an older engine (which only used
    // exec.LookPath) pick up the optional pack without a coordinated release.
    const inherited = String(execEnv.PATH ?? execEnv.Path ?? process.env.PATH ?? '')
    const pathValue = inherited === '' ? snap.binDir : `${snap.binDir}${delimiter}${inherited}`
    return {
      WEKNORA_OCR_BIN_DIR: snap.binDir,
      WEKNORA_TESSDATA_DIR: snap.tessdataDir,
      PATH: pathValue
    }
  }

  async function writeState(record) {
    await mkdir(ocrRoot, { recursive: true, mode: 0o700 })
    const body = JSON.stringify(record)
    const tmp = join(ocrRoot, `.state-${randomBytes(6).toString('hex')}.tmp`)
    await writeFile(tmp, body, { mode: 0o600 })
    await chmod(tmp, 0o600).catch(() => {})
    await rename(tmp, statePath)
    await chmod(statePath, 0o600).catch(() => {})
  }

  async function cleanupStale() {
    let names = []
    try {
      names = await readdir(ocrRoot)
    } catch {
      return
    }
    for (const name of names) {
      if (!name.startsWith('.staging-') && !name.startsWith('.download-') && !name.startsWith('.state-')) continue
      // .state-*.tmp 只在写状态时短暂存在；这里清理的是崩溃残留。
      await rm(join(ocrRoot, name), { recursive: true, force: true }).catch(() => {})
    }
  }

  async function pruneVersions(activeVersion) {
    let entries = []
    try {
      entries = await readdir(ocrRoot, { withFileTypes: true })
    } catch {
      return
    }
    const versions = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const name = entry.name
      if (name.startsWith('.')) continue
      const version = safeVersion(name)
      if (version === null) continue
      const info = await stat(join(ocrRoot, name)).catch(() => null)
      versions.push({ version, mtime: info?.mtimeMs ?? 0 })
    }
    versions.sort((a, b) => b.mtime - a.mtime)
    const keep = new Set()
    if (versions.some((item) => item.version === activeVersion)) keep.add(activeVersion)
    for (const item of versions) {
      if (keep.size >= 2) break
      keep.add(item.version)
    }
    for (const item of versions) {
      if (keep.has(item.version)) continue
      await rm(join(ocrRoot, item.version), { recursive: true, force: true }).catch(() => {})
    }
  }

  async function downloadArchive(entry, targetPath) {
    const targets = mirrorTargets(entry.url, mirrors)
    let lastError = null
    for (const target of targets) {
      const deadline = withDeadline(DOWNLOAD_TIMEOUT_MS)
      let handle = null
      try {
        const response = await fetchImpl(target, {
          signal: deadline.signal,
          redirect: 'follow',
          headers: { accept: 'application/octet-stream' }
        })
        if (!response || typeof response.ok !== 'boolean') throw coded('OCR_FETCH_FAILED', '下载响应无效')
        if (!response.ok) throw coded('OCR_DOWNLOAD_FAILED', `下载失败：HTTP ${response.status}`)
        if (!response.body) throw coded('OCR_EMPTY_RESPONSE', '下载响应没有内容')
        const length = Number(response.headers?.get?.('content-length'))
        if (Number.isFinite(length) && length > entry.size) {
          throw coded('OCR_SIZE_MISMATCH', '下载内容超过清单大小')
        }
        const hash = createHash('sha256')
        let total = 0
        handle = await open(targetPath, 'wx', 0o600)
        for await (const chunk of response.body) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk ?? '')
          if (buf.length === 0) continue
          total += buf.length
          if (total > entry.size || total > MAX_DOWNLOAD_BYTES) {
            throw coded('OCR_SIZE_MISMATCH', '下载内容超过清单大小')
          }
          hash.update(buf)
          await handle.write(buf)
        }
        await handle.close()
        handle = null
        if (total !== entry.size) throw coded('OCR_SIZE_MISMATCH', '下载内容与清单大小不一致')
        const digest = hash.digest('hex')
        if (digest !== entry.sha256) throw coded('OCR_HASH_MISMATCH', 'OCR 组件包 sha256 校验失败')
        return digest
      } catch (err) {
        if (handle !== null) await handle.close().catch(() => {})
        await rm(targetPath, { force: true }).catch(() => {})
        if (deadline.timedOut()) {
          lastError = coded('OCR_DOWNLOAD_TIMEOUT', `下载超时（${DOWNLOAD_TIMEOUT_MS}ms）`)
        } else {
          lastError = isOcrError(err) ? err : coded('OCR_DOWNLOAD_FAILED', 'OCR 组件包下载失败')
        }
      } finally {
        deadline.clear()
      }
    }
    throw lastError ?? coded('OCR_DOWNLOAD_FAILED', 'OCR 组件包下载失败')
  }

  let installJob = null
  let removeJob = null

  async function runInstall() {
    if (publicKey === null) throw coded('OCR_SIGNING_KEY_MISSING', '缺少可用的 OCR 清单签名公钥')
    await mkdir(ocrRoot, { recursive: true, mode: 0o700 })
    await chmod(ocrRoot, 0o700).catch(() => {})
    await cleanupStale()

    safeLog(logger, 'info', 'OCR 组件：获取签名清单')
    const { bytes, signature } = await fetchManifestWithSignature(fetchImpl, manifestUrl, mirrors)
    if (!verifyManifestSignature(bytes, signature, publicKey)) {
      throw coded('OCR_SIGNATURE_INVALID', 'OCR 发布清单签名无效')
    }

    const manifest = parseManifest(bytes)
    const rawEntry = manifest.platforms?.[key]
    if (rawEntry === undefined || rawEntry === null) {
      throw coded('OCR_PLATFORM_UNSUPPORTED', `当前平台（${key}）没有可用的 OCR 组件包`)
    }
    const entry = validatePlatformEntry(rawEntry, key)

    const id = randomBytes(8).toString('hex')
    const downloadPath = join(ocrRoot, `.download-${id}.tar.gz`)
    const stagingDir = join(ocrRoot, `.staging-${id}`)
    let finalPath = null
    try {
      safeLog(logger, 'info', `OCR 组件：下载 ${manifest.version}`)
      const digest = await downloadArchive(entry, downloadPath)

      await mkdir(stagingDir, { recursive: true, mode: 0o700 })
      safeLog(logger, 'info', 'OCR 组件：解包')
      const extracted = await extractTarGz(downloadPath, stagingDir)
      const layout = await validateExtractedLayout(extracted.rootPath, platform)

      safeLog(logger, 'info', 'OCR 组件：自检')
      await selfTestPackage(layout.binDir, layout.tessdataDir, platform, execEnv)

      const target = packRoot(manifest.version)
      let displaced = null
      if (existsSync(target)) {
        displaced = join(ocrRoot, `.old-${id}`)
        await rename(target, displaced)
      }
      try {
        await rename(extracted.rootPath, target)
        finalPath = target
      } catch (err) {
        if (displaced !== null) await rename(displaced, target).catch(() => {})
        throw err
      }

      try {
        await writeState({
          schema: 1,
          mode: 'pack',
          activeVersion: manifest.version,
          source: 'pack',
          installedAt: new Date().toISOString(),
          sha256: digest,
          platform: key
        })
      } catch (err) {
        // State still points at the old version (or system). Restore the
        // displaced directory before removing the new one, otherwise a failed
        // state write would leave the engine with no package at all.
        await rm(target, { recursive: true, force: true }).catch(() => {})
        if (displaced !== null) await rename(displaced, target).catch(() => {})
        finalPath = null
        throw coded('OCR_STATE_WRITE_FAILED', '写入 OCR 安装状态失败')
      }
      if (displaced !== null) await rm(displaced, { recursive: true, force: true }).catch(() => {})

      await pruneVersions(manifest.version)
      safeLog(logger, 'info', `OCR 组件：安装完成 ${manifest.version}`)
      return { ok: true, ...status() }
    } finally {
      await rm(downloadPath, { force: true }).catch(() => {})
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {})
      // finalPath 非空说明已经切换成功；失败时保留旧 active 版本不变。
      if (finalPath === null) safeLog(logger, 'warn', 'OCR 组件：安装失败，保留原状态')
    }
  }

  function installFromRelease() {
    if (installJob !== null) return installJob
    installJob = runInstall().finally(() => {
      installJob = null
    })
    return installJob
  }

  async function runRemove() {
    const state = readStateSync()
    const version = safeVersion(state?.activeVersion)
    const root = version !== null ? packRoot(version) : null
    if (!containsPath(ocrRoot, root ?? ocrRoot)) throw coded('OCR_REMOVE_UNSAFE', 'OCR 目录越界')

    // 先切状态，再删目录：即使删除失败也不会让引擎继续指向半个包。
    await writeState({
      schema: 1,
      mode: 'system',
      activeVersion: null,
      source: 'none',
      removedAt: new Date().toISOString(),
      platform: key
    })
    if (root !== null) await rm(root, { recursive: true, force: true }).catch(() => {})
    await cleanupStale()
    safeLog(logger, 'info', 'OCR 组件：已移除，回退到系统组件')
    return { ok: true, ...status() }
  }

  function remove() {
    if (removeJob !== null) return removeJob
    removeJob = runRemove().finally(() => {
      removeJob = null
    })
    return removeJob
  }

  return { status, resolveEnv, installFromRelease, remove }
}
