/**
 * Upload and container safety guards:
 * - reject drive letters, UNC paths, absolute paths and `..` traversal
 * - magic-byte MIME verification (reject spoofed extensions and executables)
 * - Zip-Bomb guard (<= 50MB uncompressed, <= 2000 entries) inside a small
 *   pure-JS ZIP reader used by the worker parser.
 */

import { inflateRawSync } from 'node:zlib'
import { lookup } from 'node:dns/promises'
import {
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type RequestOptions as HttpRequestOptions
} from 'node:http'
import { request as httpsRequest, type RequestOptions as HttpsRequestOptions } from 'node:https'
import { isIP, type LookupFunction } from 'node:net'
import { isAbsolute, relative, resolve } from 'node:path'
import type { KbDocKind } from '../types.ts'

export class SecurityError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'SecurityError'
    this.code = code
  }
}

export class ZipBombError extends SecurityError {
  constructor(message: string) {
    super('ZIP_BOMB', message)
    this.name = 'ZipBombError'
  }
}

export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024
export const MAX_ZIP_UNCOMPRESSED_BYTES = 50 * 1024 * 1024
export const MAX_ZIP_ENTRIES = 2000
const SAFE_FETCH_TIMEOUT_MS = 15_000
const SAFE_FETCH_MAX_REDIRECTS = 3
const SSRF_LOCAL_HOST_GUIDANCE =
  'local/internal URLs are not allowed and are blocked by the SSRF security policy; for local media use filePath inside an allowed media directory or a storage://<id> attachment'

export interface SafeAddress {
  address: string
  family: 4 | 6
}

export interface SafeRequestOptions {
  url: URL
  hostname: string
  port?: number | undefined
  path: string
  headers: Readonly<Record<string, string>>
  servername?: string | undefined
  timeoutMs: number
  lookup: LookupFunction
  pinnedAddresses: readonly SafeAddress[]
}

export interface SafeTransportResponse {
  statusCode: number
  header(name: string): string | null
  body: AsyncIterable<Uint8Array | string>
  cancel?: (() => void) | undefined
}

export type SafeRequestImpl = (options: SafeRequestOptions) => Promise<SafeTransportResponse>

export interface SafeFetchOptions {
  maxBytes?: number
  timeoutMs?: number
  maxRedirects?: number
  requestImpl?: SafeRequestImpl | undefined
  resolveHost?: ((hostname: string) => Promise<readonly { address: string; family?: number }[]>) | undefined
}

export interface SafeFetchResult {
  bytes: Uint8Array
  contentType: string
  finalUrl: string
  fileName: string
}

function fileNameFromUrl(raw: string): string {
  try {
    const parts = new URL(raw).pathname.split('/').filter((part) => part !== '')
    const last = parts.at(-1) ?? ''
    return decodeURIComponent(last)
  } catch {
    return ''
  }
}

function concatBytes(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

function parseIpv4(address: string): readonly [number, number, number, number] | undefined {
  const parts = address.split('.')
  if (parts.length !== 4) return undefined
  const values: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return undefined
    const value = Number(part)
    if (!Number.isInteger(value) || value < 0 || value > 255) return undefined
    values.push(value)
  }
  return [values[0] ?? 0, values[1] ?? 0, values[2] ?? 0, values[3] ?? 0]
}

/** Parse IPv6 text (compressed `::`, expanded and trailing dotted IPv4) into 16 bytes. */
function parseIpv6(address: string): number[] | undefined {
  const raw = address.trim().toLowerCase()
  if (raw === '' || raw.includes('%') || raw.includes('[') || raw.includes(']')) return undefined
  const parseSide = (side: string, allowDottedTail: boolean): number[] | undefined => {
    if (side === '') return []
    const parts = side.split(':')
    const bytes: number[] = []
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index] ?? ''
      if (part === '') return undefined
      if (part.includes('.')) {
        if (!allowDottedTail || index !== parts.length - 1) return undefined
        const v4 = parseIpv4(part)
        if (v4 === undefined) return undefined
        bytes.push(v4[0], v4[1], v4[2], v4[3])
        continue
      }
      if (!/^[0-9a-f]{1,4}$/u.test(part)) return undefined
      const value = Number.parseInt(part, 16)
      bytes.push((value >> 8) & 0xff, value & 0xff)
    }
    return bytes
  }
  const halves = raw.split('::')
  if (halves.length > 2) return undefined
  if (halves.length === 2) {
    const left = parseSide(halves[0] ?? '', false)
    const right = parseSide(halves[1] ?? '', true)
    if (left === undefined || right === undefined) return undefined
    const missing = 16 - left.length - right.length
    if (missing < 2) return undefined
    return [...left, ...new Array<number>(missing).fill(0), ...right]
  }
  const bytes = parseSide(raw, true)
  if (bytes === undefined || bytes.length !== 16) return undefined
  return bytes
}

function isRestrictedIpv4(a: number, b: number, c: number, d: number): boolean {
  if (![a, b, c, d].every((value) => Number.isInteger(value) && value >= 0 && value <= 255)) return true
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 0 && c <= 2) return true
  if (a === 192 && b === 88 && c === 99) return true
  if (a === 192 && b === 168) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a === 198 && b === 51 && c === 100) return true
  if (a === 203 && b === 0 && c === 113) return true
  return false
}

function ipv6PrefixMatch(bytes: readonly number[], prefix: readonly number[], bits: number): boolean {
  const fullBytes = Math.floor(bits / 8)
  for (let index = 0; index < fullBytes; index += 1) {
    if (bytes[index] !== prefix[index]) return false
  }
  const remaining = bits % 8
  if (remaining === 0) return true
  const mask = (0xff << (8 - remaining)) & 0xff
  return ((bytes[fullBytes] ?? 0) & mask) === ((prefix[fullBytes] ?? 0) & mask)
}

function embeddedIpv4Restricted(bytes: readonly number[]): boolean {
  const embeddedPrefixes: readonly { prefix: readonly number[]; bits: number; offset: number }[] = [
    { prefix: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], bits: 96, offset: 12 },
    { prefix: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff], bits: 96, offset: 12 },
    { prefix: [0x00, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0], bits: 96, offset: 12 },
    { prefix: [0x00, 0x64, 0xff, 0x9b, 0x00, 0x01], bits: 48, offset: 12 },
    { prefix: [0x20, 0x02], bits: 16, offset: 2 }
  ]
  for (const entry of embeddedPrefixes) {
    if (!ipv6PrefixMatch(bytes, entry.prefix, entry.bits)) continue
    const a = bytes[entry.offset] ?? 0
    const b = bytes[entry.offset + 1] ?? 0
    const c = bytes[entry.offset + 2] ?? 0
    const d = bytes[entry.offset + 3] ?? 0
    if (isRestrictedIpv4(a, b, c, d)) return true
  }
  return false
}

function isRestrictedIpv6(bytes: readonly number[]): boolean {
  if (ipv6PrefixMatch(bytes, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 96)) return true // ::/96
  if (ipv6PrefixMatch(bytes, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff], 96)) return true // ::ffff:0:0/96
  if (ipv6PrefixMatch(bytes, [0x00, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0], 96)) return true // 64:ff9b::/96
  if (ipv6PrefixMatch(bytes, [0x00, 0x64, 0xff, 0x9b, 0x00, 0x01], 48)) return true // 64:ff9b:1::/48
  if (ipv6PrefixMatch(bytes, [0x01, 0x00, 0, 0, 0, 0, 0, 0], 64)) return true // 100::/64
  if (ipv6PrefixMatch(bytes, [0x20, 0x01, 0, 0], 32)) return true // 2001::/32
  if (ipv6PrefixMatch(bytes, [0x20, 0x01, 0x0d, 0xb8], 32)) return true // 2001:db8::/32
  if (ipv6PrefixMatch(bytes, [0x20, 0x02], 16)) return true // 2002::/16
  if (((bytes[0] ?? 0) & 0xfe) === 0xfc) return true // fc00::/7
  if (bytes[0] === 0xfe && ((bytes[1] ?? 0) & 0xc0) === 0x80) return true // fe80::/10
  if (bytes[0] === 0xfe && ((bytes[1] ?? 0) & 0xc0) === 0xc0) return true // fec0::/10
  if (bytes[0] === 0xff) return true // ff00::/8
  return embeddedIpv4Restricted(bytes)
}

/** True when an IPv4/IPv6 literal or resolved address is loopback, private, link-local or reserved. */
export function isRestrictedAddress(address: string): boolean {
  const ip = address.trim().toLowerCase()
  if (ip === '') return true
  const version = isIP(ip)
  if (version === 6) {
    const bytes = parseIpv6(ip)
    if (bytes === undefined) return true
    return isRestrictedIpv6(bytes)
  }
  if (version !== 4) return true
  const parts = parseIpv4(ip)
  if (parts === undefined) return true
  return isRestrictedIpv4(parts[0], parts[1], parts[2], parts[3])
}

function validateRemoteUrl(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new SecurityError('UNSAFE_URL', 'invalid remote url')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SecurityError('UNSAFE_URL', 'remote url must be http(s)')
  }
  if (url.username !== '' || url.password !== '') {
    throw new SecurityError('UNSAFE_URL', 'remote url must not contain credentials')
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.$/u, '')
  if (
    host === '' ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new SecurityError('UNSAFE_URL', `remote url host is not allowed: ${SSRF_LOCAL_HOST_GUIDANCE}`)
  }
  return url
}

async function resolveSafeAddresses(
  url: URL,
  resolveHost: SafeFetchOptions['resolveHost']
): Promise<SafeAddress[]> {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.$/u, '')
  const literalVersion = isIP(host)
  if (literalVersion !== 0) {
    if (isRestrictedAddress(host)) {
      throw new SecurityError('UNSAFE_URL', `remote url host is not allowed: ${SSRF_LOCAL_HOST_GUIDANCE}`)
    }
    return [{ address: host, family: literalVersion === 6 ? 6 : 4 }]
  }
  let records: readonly { address: string; family?: number }[]
  try {
    records = resolveHost === undefined
      ? await lookup(host, { all: true, verbatim: true })
      : await resolveHost(host)
  } catch {
    throw new SecurityError('UNSAFE_URL', 'remote url host lookup failed')
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new SecurityError('UNSAFE_URL', `remote url host is not allowed: ${SSRF_LOCAL_HOST_GUIDANCE}`)
  }
  const addresses: SafeAddress[] = []
  for (const record of records) {
    const address = typeof record.address === 'string' ? record.address.trim() : ''
    const version = isIP(address)
    if (version === 0 || isRestrictedAddress(address)) {
      throw new SecurityError('UNSAFE_URL', `remote url host is not allowed: ${SSRF_LOCAL_HOST_GUIDANCE}`)
    }
    addresses.push({ address, family: version === 6 ? 6 : 4 })
  }
  return addresses
}

function createPinnedLookup(addresses: readonly SafeAddress[]): LookupFunction {
  const first = addresses[0]
  return (_hostname, options, callback) => {
    if (options.all === true) {
      callback(null, addresses.map((entry) => ({ address: entry.address, family: entry.family })))
      return
    }
    if (first === undefined) {
      callback(new Error('no verified address for host'), '')
      return
    }
    callback(null, first.address, first.family)
  }
}

async function readBodyBounded(
  body: AsyncIterable<Uint8Array | string>,
  maxBytes: number,
  onExceed: () => void
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for await (const chunk of body) {
      const bytes = typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk
      total += bytes.byteLength
      if (total > maxBytes) {
        onExceed()
        throw new SecurityError('FILE_TOO_LARGE', `remote file exceeds ${maxBytes} byte limit`)
      }
      chunks.push(bytes)
    }
  } catch (error) {
    if (error instanceof SecurityError) throw error
    throw new SecurityError(
      'REMOTE_FETCH_FAILED',
      error instanceof Error ? error.message : 'remote body read failed'
    )
  }
  return concatBytes(chunks, total)
}

function nodeRequest(options: SafeRequestOptions): Promise<SafeTransportResponse> {
  const { promise, resolve, reject } = Promise.withResolvers<SafeTransportResponse>()
  const common: HttpRequestOptions = {
    hostname: options.hostname,
    path: options.path,
    method: 'GET',
    headers: { ...options.headers },
    lookup: options.lookup,
    signal: AbortSignal.timeout(options.timeoutMs),
    ...(options.port === undefined ? {} : { port: options.port })
  }
  let settled = false
  const onResponse = (res: IncomingMessage): void => {
    if (settled) {
      res.destroy()
      return
    }
    settled = true
    resolve({
      statusCode: res.statusCode ?? 0,
      header: (name) => {
        const value = res.headers[name.toLowerCase()]
        if (Array.isArray(value)) return value[0] ?? null
        return value ?? null
      },
      body: res,
      cancel: () => {
        res.destroy()
      }
    })
  }
  const onError = (error: Error): void => {
    if (settled) return
    settled = true
    reject(error)
  }
  let request: ClientRequest
  if (options.url.protocol === 'https:') {
    const tlsOptions: HttpsRequestOptions = {
      ...common,
      ...(options.servername === undefined ? {} : { servername: options.servername })
    }
    request = httpsRequest(tlsOptions, onResponse)
  } else {
    request = httpRequest(common, onResponse)
  }
  // Defense in depth: verify the connected peer address after socket assignment.
  request.on('socket', (socket) => {
    const verify = (): void => {
      const remote = socket.remoteAddress
      if (remote !== undefined && isRestrictedAddress(remote)) {
        request.destroy(new SecurityError('UNSAFE_URL', `remote url resolved to a restricted address: ${SSRF_LOCAL_HOST_GUIDANCE}`))
      }
    }
    if (socket.remoteAddress !== undefined) verify()
    else socket.once('connect', verify)
  })
  request.on('error', onError)
  request.end()
  return promise
}

/**
 * Fetch a remote resource with SSRF guards shared by image loading and URL ingest:
 * only http(s), no URL credentials, no loopback/private/link-local targets, every
 * DNS answer validated and pinned into the connection lookup per hop (no re-resolution),
 * bounded body size and timeout.
 */
export async function fetchSafeRemoteUrl(rawUrl: string, options: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const maxBytes = options.maxBytes ?? MAX_UPLOAD_BYTES
  const timeoutMs = options.timeoutMs ?? SAFE_FETCH_TIMEOUT_MS
  const maxRedirects = Math.max(0, Math.trunc(options.maxRedirects ?? SAFE_FETCH_MAX_REDIRECTS))
  const requestImpl = options.requestImpl ?? nodeRequest
  let url = validateRemoteUrl(rawUrl)
  let addresses = await resolveSafeAddresses(url, options.resolveHost)
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.$/u, '')
    const lookup = createPinnedLookup(addresses)
    const port = url.port === '' ? undefined : Number(url.port)
    const headers: Record<string, string> = {
      accept: '*/*',
      'user-agent': 'chatluna-kb-v3'
    }
    const response = await requestImpl({
      url,
      hostname,
      ...(port === undefined ? {} : { port }),
      path: `${url.pathname}${url.search}`,
      headers: { ...headers },
      ...(url.protocol === 'https:' && isIP(hostname) === 0 ? { servername: hostname } : {}),
      timeoutMs,
      lookup,
      pinnedAddresses: addresses
    })
    if (response.statusCode >= 300 && response.statusCode < 400) {
      const location = response.header('location')
      response.cancel?.()
      if (location === null || hop === maxRedirects) {
        throw new SecurityError('UNSAFE_URL', 'remote url redirected too many times')
      }
      let next: URL
      try {
        next = new URL(location, url)
      } catch {
        throw new SecurityError('UNSAFE_URL', 'invalid redirect url')
      }
      const validated = validateRemoteUrl(next.toString())
      addresses = await resolveSafeAddresses(validated, options.resolveHost)
      url = validated
      continue
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      response.cancel?.()
      throw new SecurityError('REMOTE_FETCH_FAILED', `remote url fetch failed with status ${response.statusCode}`)
    }
    const contentLength = Number(response.header('content-length') ?? '0')
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      response.cancel?.()
      throw new SecurityError('FILE_TOO_LARGE', `remote file exceeds ${maxBytes} byte limit`)
    }
    const bytes = await readBodyBounded(response.body, maxBytes, () => {
      response.cancel?.()
    })
    const contentType = (response.header('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
    return { bytes, contentType, finalUrl: url.toString(), fileName: fileNameFromUrl(url.toString()) }
  }
  throw new SecurityError('UNSAFE_URL', 'remote url redirected too many times')
}

export type MagicKind =
  | 'text'
  | 'ole2'
  | 'rtf'
  | 'png'
  | 'jpeg'
  | 'gif'
  | 'webp'
  | 'bmp'
  | 'tiff'
  | 'pdf'
  | 'zip'
  | 'mp3'
  | 'aac'
  | 'wav'
  | 'm4a'
  | 'ogg'
  | 'flac'
  | 'webm'
  | 'executable'
  | 'unknown'

export interface FileTypeSpec {
  ext: string
  mime: string
  kind: KbDocKind
  magic: MagicKind
  /** Additional accepted magic kinds for masked legacy formats (.doc/.xls/.ppt). */
  altMagic?: readonly MagicKind[]
  /** Accept HTML/XML text masquerading as a legacy Office document. */
  markupDisguise?: boolean
}

const TEXT_EXTS: readonly string[] = [
  'md',
  'markdown',
  'txt',
  'csv',
  'tsv',
  'json',
  'jsonl',
  'yaml',
  'yml',
  'toml',
  'xml',
  'html',
  'htm',
  'mhtml',
  'mht',
  'ini',
  'conf',
  'log',
  'css',
  'scss',
  'less',
  'py',
  'js',
  'mjs',
  'cjs',
  'ts',
  'tsx',
  'jsx',
  'go',
  'rs',
  'java',
  'c',
  'cpp',
  'cc',
  'h',
  'hpp',
  'sh',
  'bash',
  'zsh',
  'sql',
  'vue',
  'svelte',
  'svg',
  'cs',
  'csx',
  'kt',
  'kts',
  'swift',
  'rb',
  'php',
  'lua',
  'r',
  'dart',
  'scala',
  'sc',
  'zig',
  'ps1',
  'psm1',
  'bat',
  'cmd',
  'proto',
  'graphql',
  'gql',
  'prisma',
  'tf',
  'tfvars',
  'hcl',
  'nix',
  'service',
  'diff',
  'patch',
  'tex',
  'rst',
  'typ',
  'mm',
  'opml',
  'srt',
  'vtt',
  'ass',
  'lrc',
  'eml',
  'ics',
  'ipynb',
  'dockerfile',
  'makefile',
  'readme',
  'license',
  'gitignore',
  'dockerignore'
]

const TEXT_MIMES: Readonly<Record<string, string>> = {
  md: 'text/markdown',
  markdown: 'text/markdown',
  txt: 'text/plain',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  json: 'application/json',
  jsonl: 'application/jsonl',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  toml: 'application/toml',
  xml: 'application/xml',
  html: 'text/html',
  htm: 'text/html',
  mhtml: 'multipart/related',
  mht: 'multipart/related',
  ini: 'text/plain',
  conf: 'text/plain',
  log: 'text/plain',
  css: 'text/css',
  scss: 'text/x-scss',
  less: 'text/x-less',
  py: 'text/x-python',
  js: 'text/javascript',
  mjs: 'text/javascript',
  cjs: 'text/javascript',
  ts: 'text/typescript',
  tsx: 'text/typescript',
  jsx: 'text/javascript',
  go: 'text/x-go',
  rs: 'text/x-rust',
  java: 'text/x-java',
  c: 'text/x-c',
  cpp: 'text/x-c++',
  cc: 'text/x-c++',
  h: 'text/x-c',
  hpp: 'text/x-c++',
  sh: 'text/x-shellscript',
  bash: 'text/x-shellscript',
  zsh: 'text/x-shellscript',
  sql: 'application/sql',
  vue: 'text/x-vue',
  svelte: 'text/x-svelte',
  svg: 'image/svg+xml',
  cs: 'text/x-csharp',
  csx: 'text/x-csharp',
  kt: 'text/x-kotlin',
  kts: 'text/x-kotlin',
  swift: 'text/x-swift',
  rb: 'text/x-ruby',
  php: 'text/x-php',
  lua: 'text/x-lua',
  r: 'text/x-r',
  dart: 'text/x-dart',
  scala: 'text/x-scala',
  sc: 'text/x-scala',
  zig: 'text/x-zig',
  ps1: 'text/x-powershell',
  psm1: 'text/x-powershell',
  bat: 'text/x-bat',
  cmd: 'text/x-bat',
  proto: 'text/x-protobuf',
  graphql: 'application/graphql',
  gql: 'application/graphql',
  prisma: 'text/x-prisma',
  tf: 'text/x-hcl',
  tfvars: 'text/x-hcl',
  hcl: 'text/x-hcl',
  nix: 'text/x-nix',
  service: 'text/plain',
  diff: 'text/x-diff',
  patch: 'text/x-diff',
  tex: 'text/x-tex',
  rst: 'text/x-rst',
  typ: 'text/x-typst',
  mm: 'text/x-freemind',
  opml: 'text/x-opml',
  srt: 'application/x-subrip',
  vtt: 'text/vtt',
  ass: 'text/x-ssa',
  lrc: 'text/plain',
  eml: 'message/rfc822',
  ics: 'text/calendar',
  ipynb: 'application/x-ipynb+json',
  dockerfile: 'text/plain',
  makefile: 'text/plain',
  readme: 'text/plain',
  license: 'text/plain',
  gitignore: 'text/plain',
  dockerignore: 'text/plain'
}

const SPECIAL_TYPES: Readonly<Record<string, Omit<FileTypeSpec, 'ext'>>> = {
  pdf: { mime: 'application/pdf', kind: 'pdf', magic: 'pdf' },
  png: { mime: 'image/png', kind: 'image', magic: 'png' },
  jpg: { mime: 'image/jpeg', kind: 'image', magic: 'jpeg' },
  jpeg: { mime: 'image/jpeg', kind: 'image', magic: 'jpeg' },
  gif: { mime: 'image/gif', kind: 'image', magic: 'gif' },
  webp: { mime: 'image/webp', kind: 'image', magic: 'webp' },
  bmp: { mime: 'image/bmp', kind: 'image', magic: 'bmp' },
  tif: { mime: 'image/tiff', kind: 'image', magic: 'tiff' },
  tiff: { mime: 'image/tiff', kind: 'image', magic: 'tiff' },
  mp3: { mime: 'audio/mpeg', kind: 'audio', magic: 'mp3' },
  m4a: { mime: 'audio/mp4', kind: 'audio', magic: 'm4a' },
  wav: { mime: 'audio/wav', kind: 'audio', magic: 'wav' },
  ogg: { mime: 'audio/ogg', kind: 'audio', magic: 'ogg' },
  flac: { mime: 'audio/flac', kind: 'audio', magic: 'flac' },
  opus: { mime: 'audio/ogg', kind: 'audio', magic: 'ogg' },
  aac: { mime: 'audio/aac', kind: 'audio', magic: 'aac' },
  webm: { mime: 'audio/webm', kind: 'audio', magic: 'webm' },
  docx: {
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    kind: 'text',
    magic: 'zip'
  },
  xlsx: {
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    kind: 'text',
    magic: 'zip'
  },
  pptx: {
    mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    kind: 'text',
    magic: 'zip'
  },
  xmind: { mime: 'application/vnd.xmind.workbook', kind: 'text', magic: 'zip' },
  doc: {
    mime: 'application/msword',
    kind: 'text',
    magic: 'ole2',
    altMagic: ['rtf'],
    markupDisguise: true
  },
  xls: {
    mime: 'application/vnd.ms-excel',
    kind: 'text',
    magic: 'ole2',
    altMagic: ['rtf'],
    markupDisguise: true
  },
  ppt: {
    mime: 'application/vnd.ms-powerpoint',
    kind: 'text',
    magic: 'ole2',
    altMagic: ['rtf'],
    markupDisguise: true
  },
  rtf: { mime: 'application/rtf', kind: 'text', magic: 'rtf' },
  epub: { mime: 'application/epub+zip', kind: 'text', magic: 'zip' },
  odt: { mime: 'application/vnd.oasis.opendocument.text', kind: 'text', magic: 'zip' },
  ods: { mime: 'application/vnd.oasis.opendocument.spreadsheet', kind: 'text', magic: 'zip' },
  odp: { mime: 'application/vnd.oasis.opendocument.presentation', kind: 'text', magic: 'zip' }
}

export interface ResolvedFileType extends FileTypeSpec {
  fileName: string
}

const PSEUDO_EXTENSIONS: Readonly<Record<string, string>> = {
  dockerfile: 'dockerfile',
  containerfile: 'dockerfile',
  makefile: 'makefile',
  readme: 'readme',
  license: 'license',
  '.gitignore': 'gitignore',
  '.dockerignore': 'dockerignore'
}

export function extensionOf(fileName: string): string {
  const clean = fileName.replace(/[?#].*$/u, '')
  const slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  const base = slash === -1 ? clean : clean.slice(slash + 1)
  const pseudo = PSEUDO_EXTENSIONS[base.toLowerCase()]
  if (pseudo !== undefined) return pseudo
  const dot = base.lastIndexOf('.')
  if (dot === -1 || dot === base.length - 1) return ''
  return base.slice(dot + 1).toLowerCase()
}

export function fileTypeOfExtension(ext: string): FileTypeSpec | undefined {
  const normalized = ext.replace(/^\./u, '').toLowerCase()
  if (normalized === '') return undefined
  const special = SPECIAL_TYPES[normalized]
  if (special !== undefined) return { ext: normalized, ...special }
  if (TEXT_EXTS.includes(normalized)) {
    return {
      ext: normalized,
      mime: TEXT_MIMES[normalized] ?? 'text/plain',
      kind: 'text',
      magic: 'text'
    }
  }
  return undefined
}

export function mimeForExtension(ext: string): string {
  return fileTypeOfExtension(ext)?.mime ?? 'application/octet-stream'
}

export function kindForExtension(ext: string): KbDocKind {
  return fileTypeOfExtension(ext)?.kind ?? 'text'
}

/** Reject drive letters, UNC paths, absolute paths, NUL and any `..` traversal segment. */
export function assertSafeRelativePath(input: string): string {
  if (typeof input !== 'string' || input.trim() === '') {
    throw new SecurityError('UNSAFE_PATH', 'path must be a non-empty relative path')
  }
  if (input.includes('\u0000')) throw new SecurityError('UNSAFE_PATH', 'path contains NUL byte')
  if (/^[A-Za-z]:/u.test(input)) throw new SecurityError('UNSAFE_PATH', 'drive-letter paths are not allowed')
  if (/^[\\/]/u.test(input)) throw new SecurityError('UNSAFE_PATH', 'absolute or UNC paths are not allowed')
  if (input.includes(':')) throw new SecurityError('UNSAFE_PATH', 'colon is not allowed in a relative path')
  const segments = input.split(/[\\/]+/u)
  const normalized: string[] = []
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') throw new SecurityError('UNSAFE_PATH', 'path traversal ("..") is not allowed')
    if (/[\u0000-\u001f\u007f]/u.test(segment)) {
      throw new SecurityError('UNSAFE_PATH', 'path contains control characters')
    }
    normalized.push(segment)
  }
  if (normalized.length === 0) throw new SecurityError('UNSAFE_PATH', 'path is empty after normalization')
  return normalized.join('/')
}

/** Resolve a safe relative path strictly inside `root`. */
export function resolveInsideRoot(root: string, relativePath: string): string {
  const safe = assertSafeRelativePath(relativePath)
  const resolvedRoot = resolve(root)
  const target = resolve(resolvedRoot, safe)
  const rel = relative(resolvedRoot, target)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new SecurityError('UNSAFE_PATH', 'path escapes the allowed root')
  }
  return target
}

export function assertSafeStorageId(storageId: string): string {
  if (!/^[a-f0-9]{64}\.[a-z0-9]{1,12}$/u.test(storageId)) {
    throw new SecurityError('UNSAFE_STORAGE_ID', 'invalid content-addressed blob id')
  }
  return storageId
}

function startsWith(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.length < prefix.length) return false
  for (let index = 0; index < prefix.length; index += 1) {
    if (bytes[index] !== prefix[index]) return false
  }
  return true
}

function asciiAt(bytes: Uint8Array, offset: number, text: string): boolean {
  if (bytes.length < offset + text.length) return false
  for (let index = 0; index < text.length; index += 1) {
    if (bytes[offset + index] !== text.charCodeAt(index)) return false
  }
  return true
}

function looksLikeUtf8Text(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] === 0) return false
  }
  try {
    return looksLikeDecodedText(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    return false
  }
}

const utf8Decoder = new TextDecoder('utf-8')
const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true })
const utf16leDecoder = new TextDecoder('utf-16le')
const utf16beDecoder = new TextDecoder('utf-16be')
const gb18030Decoder = new TextDecoder('gb18030')
const gb18030FatalDecoder = new TextDecoder('gb18030', { fatal: true })

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

function sniffUtf16(bytes: Uint8Array): 'utf-16le' | 'utf-16be' | undefined {
  const limit = Math.min(bytes.length, 4096)
  if (limit < 8) return undefined
  let evenNulls = 0
  let oddNulls = 0
  let pairs = 0
  for (let index = 0; index + 1 < limit; index += 2) {
    pairs += 1
    if (bytes[index] === 0) evenNulls += 1
    if (bytes[index + 1] === 0) oddNulls += 1
  }
  if (pairs < 4) return undefined
  if (oddNulls > pairs * 0.3 && evenNulls < pairs * 0.05) return 'utf-16le'
  if (evenNulls > pairs * 0.3 && oddNulls < pairs * 0.05) return 'utf-16be'
  return undefined
}

function looksLikeDecodedText(text: string): boolean {
  if (text.length === 0) return false
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) return false
    if (code === 0x7f) return false
    if (code >= 0x80 && code <= 0x9f) return false
  }
  return true
}

function looksLikeUtf16Text(bytes: Uint8Array): boolean {
  if (startsWith(bytes, [0xff, 0xfe])) {
    return looksLikeDecodedText(utf16leDecoder.decode(bytes.subarray(2, Math.min(bytes.length, 8192))))
  }
  if (startsWith(bytes, [0xfe, 0xff])) {
    return looksLikeDecodedText(utf16beDecoder.decode(bytes.subarray(2, Math.min(bytes.length, 8192))))
  }
  const encoding = sniffUtf16(bytes)
  if (encoding === undefined) return false
  const sample = bytes.subarray(0, Math.min(bytes.length, 8192))
  const text = encoding === 'utf-16le' ? utf16leDecoder.decode(sample) : utf16beDecoder.decode(sample)
  return looksLikeDecodedText(text)
}

function looksLikeGb18030Text(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] === 0) return false
  }
  try {
    return looksLikeDecodedText(gb18030FatalDecoder.decode(bytes))
  } catch {
    return false
  }
}

/** Decode uploaded text with BOM/UTF-16 detection, strict UTF-8 and GB18030 fallback. */
export function decodeTextBytes(bytes: Uint8Array): string {
  if (bytes.length === 0) return ''
  if (startsWith(bytes, [0xef, 0xbb, 0xbf])) return stripBom(utf8Decoder.decode(bytes.subarray(3)))
  if (startsWith(bytes, [0xff, 0xfe])) return stripBom(utf16leDecoder.decode(bytes.subarray(2)))
  if (startsWith(bytes, [0xfe, 0xff])) return stripBom(utf16beDecoder.decode(bytes.subarray(2)))
  const utf16 = sniffUtf16(bytes)
  if (utf16 === 'utf-16le') return stripBom(utf16leDecoder.decode(bytes))
  if (utf16 === 'utf-16be') return stripBom(utf16beDecoder.decode(bytes))
  try {
    return stripBom(utf8FatalDecoder.decode(bytes))
  } catch {
    return stripBom(gb18030Decoder.decode(bytes))
  }
}

const MARKUP_MARKERS: readonly string[] = [
  '<!doctype html',
  '<html',
  '<head',
  '<table',
  '<?xml',
  '<meta',
  '<style'
]

export function looksLikeMarkupDocument(bytes: Uint8Array): boolean {
  const sample = bytes.subarray(0, Math.min(bytes.length, 8192))
  let text = decodeTextBytes(sample).trimStart().toLowerCase()
  while (text.startsWith('<!--')) {
    const end = text.indexOf('-->')
    if (end === -1) break
    text = text.slice(end + 3).trimStart()
  }
  return MARKUP_MARKERS.some((marker) => text.startsWith(marker))
}

export function looksLikeRtfBytes(bytes: Uint8Array): boolean {
  let offset = startsWith(bytes, [0xef, 0xbb, 0xbf]) ? 3 : 0
  while (offset < bytes.length) {
    const byte = bytes[offset]
    if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0b && byte !== 0x0c && byte !== 0x0d) break
    offset += 1
  }
  return asciiAt(bytes, offset, '{\\rtf')
}

const CREDENTIAL_NAMES: Readonly<Record<string, true>> = {
  '.env': true,
  '.netrc': true,
  '.npmrc': true,
  '.pypirc': true,
  '.git-credentials': true,
  id_rsa: true,
  id_dsa: true,
  id_ecdsa: true,
  id_ed25519: true
}
const CREDENTIAL_EXT_PATTERN = /\.(?:pem|key|p12|pfx|jks|keystore|ppk|kdbx)$/u
const ID_KEY_PATTERN = /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/u

function isCredentialFileName(baseName: string): boolean {
  const lower = baseName.toLowerCase()
  if (CREDENTIAL_NAMES[lower] === true || lower.startsWith('.env.')) return true
  return CREDENTIAL_EXT_PATTERN.test(lower) || ID_KEY_PATTERN.test(lower)
}

export function detectMagic(bytes: Uint8Array): MagicKind {
  if (startsWith(bytes, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) return 'ole2'
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png'
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'jpeg'
  if (asciiAt(bytes, 0, 'GIF87a') || asciiAt(bytes, 0, 'GIF89a')) return 'gif'
  if (asciiAt(bytes, 0, 'RIFF') && asciiAt(bytes, 8, 'WEBP')) return 'webp'
  if (asciiAt(bytes, 0, 'RIFF') && asciiAt(bytes, 8, 'WAVE')) return 'wav'
  if (asciiAt(bytes, 0, 'BM')) return 'bmp'
  if (startsWith(bytes, [0x49, 0x49, 0x2a, 0x00]) || startsWith(bytes, [0x4d, 0x4d, 0x00, 0x2a])) return 'tiff'
  if (asciiAt(bytes, 0, '%PDF-')) return 'pdf'
  if (looksLikeRtfBytes(bytes)) return 'rtf'
  if (asciiAt(bytes, 4, 'ftyp')) return 'm4a'
  if (asciiAt(bytes, 0, 'OggS')) return 'ogg'
  if (asciiAt(bytes, 0, 'fLaC')) return 'flac'
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return 'webm'
  if (asciiAt(bytes, 0, 'ID3')) return 'mp3'
  if (startsWith(bytes, [0xff, 0xfe]) && looksLikeUtf16Text(bytes)) return 'text'
  if (bytes.length >= 2 && bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xf0) === 0xf0) {
    const second = bytes[1] ?? 0
    // ADTS AAC uses a 12-bit syncword and leaves the layer bits at zero.
    if ((second & 0x06) === 0) return 'aac'
    // MPEG audio needs a valid version (not reserved) and a non-zero layer.
    const version = (second >> 3) & 0x03
    if (version !== 1) return 'mp3'
  }
  if (
    startsWith(bytes, [0x50, 0x4b, 0x03, 0x04]) ||
    startsWith(bytes, [0x50, 0x4b, 0x05, 0x06]) ||
    startsWith(bytes, [0x50, 0x4b, 0x07, 0x08])
  ) {
    return 'zip'
  }
  if (
    startsWith(bytes, [0x4d, 0x5a]) || // PE / MZ
    startsWith(bytes, [0x7f, 0x45, 0x4c, 0x46]) || // ELF
    startsWith(bytes, [0xfe, 0xed, 0xfa, 0xce]) ||
    startsWith(bytes, [0xfe, 0xed, 0xfa, 0xcf]) ||
    startsWith(bytes, [0xce, 0xfa, 0xed, 0xfe]) ||
    startsWith(bytes, [0xcf, 0xfa, 0xed, 0xfe])
  ) {
    return 'executable'
  }
  if (looksLikeUtf8Text(bytes) || looksLikeUtf16Text(bytes)) return 'text'
  return looksLikeGb18030Text(bytes) ? 'text' : 'unknown'
}

function matchesSpecMagic(spec: FileTypeSpec, magic: MagicKind, bytes: Uint8Array): boolean {
  if (magic === spec.magic) return true
  if (spec.altMagic?.includes(magic) === true) return true
  if (spec.markupDisguise === true && (magic === 'text' || magic === 'unknown')) {
    if (looksLikeMarkupDocument(bytes)) return true
    const sample = decodeTextBytes(bytes.subarray(0, Math.min(bytes.length, 8192))).trimStart().toLowerCase()
    return sample.startsWith('{\\rtf')
  }
  return false
}

/** Validate upload name, extension, size and magic-byte MIME agreement. */
export function assertSafeUpload(fileName: string, bytes: Uint8Array): ResolvedFileType {
  const safeName = assertSafeRelativePath(fileName)
  const baseName = safeName.includes('/') ? (safeName.split('/').pop() ?? safeName) : safeName
  if (isCredentialFileName(baseName)) {
    throw new SecurityError('UNSUPPORTED_TYPE', `credential files are not allowed: ${baseName}`)
  }
  const ext = extensionOf(baseName)
  const spec = fileTypeOfExtension(ext)
  if (spec === undefined) throw new SecurityError('UNSUPPORTED_TYPE', `unsupported file type: .${ext || '(none)'}`)
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw new SecurityError('EMPTY_FILE', 'file is empty')
  }
  if (bytes.byteLength > MAX_UPLOAD_BYTES) {
    throw new SecurityError('FILE_TOO_LARGE', `file exceeds ${MAX_UPLOAD_BYTES} bytes`)
  }
  const magic = detectMagic(bytes)
  if (!matchesSpecMagic(spec, magic, bytes)) {
    throw new SecurityError(
      'FILE_SIGNATURE_MISMATCH',
      `file content magic (${magic}) does not match extension .${ext}`
    )
  }
  return { ...spec, fileName: baseName }
}

export interface ZipSizeEntry {
  name: string
  uncompressedSize: number
}

export interface ZipBombSummary {
  count: number
  totalBytes: number
}

/** Guard a ZIP directory before any inflation. */
export function checkZipBomb(entries: readonly ZipSizeEntry[]): ZipBombSummary {
  if (entries.length > MAX_ZIP_ENTRIES) {
    throw new ZipBombError(`zip has ${entries.length} entries (limit ${MAX_ZIP_ENTRIES})`)
  }
  let totalBytes = 0
  for (const entry of entries) {
    if (!Number.isFinite(entry.uncompressedSize) || entry.uncompressedSize < 0) {
      throw new SecurityError('ZIP_INVALID', `zip entry has an invalid size: ${entry.name}`)
    }
    totalBytes += entry.uncompressedSize
    if (totalBytes > MAX_ZIP_UNCOMPRESSED_BYTES) {
      throw new ZipBombError(`zip uncompressed size exceeds ${MAX_ZIP_UNCOMPRESSED_BYTES} bytes`)
    }
  }
  return { count: entries.length, totalBytes }
}

export interface ZipEntry {
  name: string
  method: number
  flags: number
  crc32: number
  compressedSize: number
  uncompressedSize: number
  localHeaderOffset: number
  isDirectory: boolean
}

export interface ZipArchive {
  entries: readonly ZipEntry[]
  totalBytes: number
}

const EOCD_SIGNATURE = 0x06054b50
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50
const ZIP64_EOCD_SIGNATURE = 0x06064b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50
const EOCD_MIN_SIZE = 22
const MAX_ZIP_COMMENT = 65_535
const ZIP64_SENTINEL_16 = 0xffff
const ZIP64_SENTINEL_32 = 0xffffffff
const ZIP_UTF8_FLAG = 0x0800

function readUint64Safe(view: DataView, offset: number): number {
  const low = view.getUint32(offset, true)
  const high = view.getUint32(offset + 4, true)
  const value = high * 0x100000000 + low
  if (!Number.isSafeInteger(value)) {
    throw new SecurityError('ZIP_INVALID', 'zip64 integer field exceeds safe range')
  }
  return value
}

function decodeZipEntryName(rawBytes: Uint8Array, flags: number): string {
  if ((flags & ZIP_UTF8_FLAG) !== 0) {
    return new TextDecoder('utf-8').decode(rawBytes)
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(rawBytes)
  } catch {
    try {
      return new TextDecoder('gb18030', { fatal: true }).decode(rawBytes)
    } catch {
      return new TextDecoder('windows-1252').decode(rawBytes)
    }
  }
}

function parseZip64ExtraField(
  view: DataView,
  extraStart: number,
  extraLength: number,
  needUncompressed: boolean,
  needCompressed: boolean,
  needLocalOffset: boolean
): { uncompressedSize?: number; compressedSize?: number; localHeaderOffset?: number } {
  const extraEnd = extraStart + extraLength
  let pos = extraStart
  while (pos + 4 <= extraEnd) {
    const headerId = view.getUint16(pos, true)
    const fieldSize = view.getUint16(pos + 2, true)
    const dataStart = pos + 4
    const dataEnd = dataStart + fieldSize
    if (dataEnd > extraEnd) break
    if (headerId === 0x0001) {
      let cursor = dataStart
      const out: { uncompressedSize?: number; compressedSize?: number; localHeaderOffset?: number } = {}
      if (needUncompressed) {
        if (cursor + 8 > dataEnd) throw new SecurityError('ZIP_INVALID', 'truncated zip64 uncompressed size')
        out.uncompressedSize = readUint64Safe(view, cursor)
        cursor += 8
      }
      if (needCompressed) {
        if (cursor + 8 > dataEnd) throw new SecurityError('ZIP_INVALID', 'truncated zip64 compressed size')
        out.compressedSize = readUint64Safe(view, cursor)
        cursor += 8
      }
      if (needLocalOffset) {
        if (cursor + 8 > dataEnd) throw new SecurityError('ZIP_INVALID', 'truncated zip64 local header offset')
        out.localHeaderOffset = readUint64Safe(view, cursor)
      }
      return out
    }
    pos = dataEnd
  }
  return {}
}

function findEndOfCentralDirectory(view: DataView): number {
  const start = Math.max(0, view.byteLength - EOCD_MIN_SIZE - MAX_ZIP_COMMENT)
  for (let offset = view.byteLength - EOCD_MIN_SIZE; offset >= start; offset -= 1) {
    if (view.getUint32(offset, true) === EOCD_SIGNATURE) return offset
  }
  return -1
}

/** Parse the central directory with ZIP64, non-UTF-8 filename fallback, Zip-Bomb and Zip-Slip guards. */
export function readZipDirectory(bytes: Uint8Array): ZipArchive {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const eocd = findEndOfCentralDirectory(view)
  if (eocd === -1) throw new SecurityError('ZIP_INVALID', 'zip end-of-central-directory record not found')
  let totalEntries = view.getUint16(eocd + 10, true)
  let directorySize = view.getUint32(eocd + 12, true)
  let directoryOffset = view.getUint32(eocd + 16, true)

  if (
    totalEntries === ZIP64_SENTINEL_16 ||
    directorySize === ZIP64_SENTINEL_32 ||
    directoryOffset === ZIP64_SENTINEL_32
  ) {
    const locatorOffset = eocd - 20
    if (locatorOffset < 0 || view.getUint32(locatorOffset, true) !== ZIP64_EOCD_LOCATOR_SIGNATURE) {
      throw new SecurityError('ZIP_INVALID', 'zip64 end-of-central-directory locator not found')
    }
    const zip64EocdOffset = readUint64Safe(view, locatorOffset + 8)
    if (zip64EocdOffset + 56 > bytes.byteLength || view.getUint32(zip64EocdOffset, true) !== ZIP64_EOCD_SIGNATURE) {
      throw new SecurityError('ZIP_INVALID', 'invalid zip64 end-of-central-directory record')
    }
    totalEntries = readUint64Safe(view, zip64EocdOffset + 32)
    directorySize = readUint64Safe(view, zip64EocdOffset + 40)
    directoryOffset = readUint64Safe(view, zip64EocdOffset + 48)
  }

  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new ZipBombError(`zip has ${totalEntries} entries (limit ${MAX_ZIP_ENTRIES})`)
  }
  if (directoryOffset + directorySize > bytes.byteLength) {
    throw new SecurityError('ZIP_INVALID', 'zip central directory is out of bounds')
  }

  const entries: ZipEntry[] = []
  let cursor = directoryOffset
  let totalBytes = 0
  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + 46 > bytes.byteLength) throw new SecurityError('ZIP_INVALID', 'truncated zip central directory')
    if (view.getUint32(cursor, true) !== CENTRAL_SIGNATURE) {
      throw new SecurityError('ZIP_INVALID', 'invalid zip central directory entry')
    }
    const flags = view.getUint16(cursor + 8, true)
    const method = view.getUint16(cursor + 10, true)
    const crc32 = view.getUint32(cursor + 16, true)
    let compressedSize = view.getUint32(cursor + 20, true)
    let uncompressedSize = view.getUint32(cursor + 24, true)
    const nameLength = view.getUint16(cursor + 28, true)
    const extraLength = view.getUint16(cursor + 30, true)
    const commentLength = view.getUint16(cursor + 32, true)
    let localHeaderOffset = view.getUint32(cursor + 42, true)
    const recordEnd = cursor + 46 + nameLength + extraLength + commentLength
    if (recordEnd > bytes.byteLength) throw new SecurityError('ZIP_INVALID', 'truncated zip file record')
    if ((flags & 0x1) !== 0) throw new SecurityError('ZIP_INVALID', 'encrypted zip entries are not supported')
    if (method !== 0 && method !== 8) {
      throw new SecurityError('ZIP_INVALID', `unsupported zip compression method ${method}`)
    }
    const needUncompressed = uncompressedSize === ZIP64_SENTINEL_32
    const needCompressed = compressedSize === ZIP64_SENTINEL_32
    const needLocalOffset = localHeaderOffset === ZIP64_SENTINEL_32
    if (needUncompressed || needCompressed || needLocalOffset) {
      const z64 = parseZip64ExtraField(
        view,
        cursor + 46 + nameLength,
        extraLength,
        needUncompressed,
        needCompressed,
        needLocalOffset
      )
      if (needUncompressed) {
        if (z64.uncompressedSize === undefined) throw new SecurityError('ZIP_INVALID', 'missing zip64 uncompressed size')
        uncompressedSize = z64.uncompressedSize
      }
      if (needCompressed) {
        if (z64.compressedSize === undefined) throw new SecurityError('ZIP_INVALID', 'missing zip64 compressed size')
        compressedSize = z64.compressedSize
      }
      if (needLocalOffset) {
        if (z64.localHeaderOffset === undefined) throw new SecurityError('ZIP_INVALID', 'missing zip64 local header offset')
        localHeaderOffset = z64.localHeaderOffset
      }
    }
    const rawName = decodeZipEntryName(bytes.subarray(cursor + 46, cursor + 46 + nameLength), flags)
    const isDirectory = rawName.endsWith('/')
    const safeName = assertSafeRelativePath(isDirectory ? rawName.replace(/\/+$/u, '') : rawName)
    totalBytes += uncompressedSize
    if (totalBytes > MAX_ZIP_UNCOMPRESSED_BYTES) {
      throw new ZipBombError(`zip uncompressed size exceeds ${MAX_ZIP_UNCOMPRESSED_BYTES} bytes`)
    }
    entries.push({
      name: safeName,
      method,
      flags,
      crc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      isDirectory
    })
    cursor = recordEnd
  }
  checkZipBomb(entries.map((entry) => ({ name: entry.name, uncompressedSize: entry.uncompressedSize })))
  return { entries, totalBytes }
}

export function extractZipEntry(bytes: Uint8Array, entry: ZipEntry): Uint8Array {
  if ((entry.flags & 0x1) !== 0) throw new SecurityError('ZIP_INVALID', 'encrypted zip entries are not supported')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const offset = entry.localHeaderOffset
  if (offset + 30 > bytes.byteLength || view.getUint32(offset, true) !== LOCAL_SIGNATURE) {
    throw new SecurityError('ZIP_INVALID', 'invalid zip local header')
  }
  const nameLength = view.getUint16(offset + 26, true)
  const extraLength = view.getUint16(offset + 28, true)
  const dataStart = offset + 30 + nameLength + extraLength
  const dataEnd = dataStart + entry.compressedSize
  if (dataEnd > bytes.byteLength) throw new SecurityError('ZIP_INVALID', 'zip entry data is out of bounds')
  const compressed = bytes.subarray(dataStart, dataEnd)
  if (entry.method === 0) {
    if (compressed.byteLength !== entry.uncompressedSize) {
      throw new SecurityError('ZIP_INVALID', 'stored zip entry size mismatch')
    }
    return compressed.slice()
  }
  try {
    const inflated = inflateRawSync(compressed, { maxOutputLength: Math.max(1, entry.uncompressedSize) })
    if (inflated.byteLength !== entry.uncompressedSize) {
      throw new SecurityError('ZIP_INVALID', 'inflated zip entry size mismatch')
    }
    return new Uint8Array(inflated)
  } catch (error) {
    if (error instanceof SecurityError) throw error
    throw new SecurityError('ZIP_INVALID', 'failed to inflate zip entry')
  }
}

export interface ExtractedZipEntry {
  name: string
  data: Uint8Array
}

/** Extract every non-directory entry under the same Zip-Bomb limits. */
export function extractSafeZip(bytes: Uint8Array): { entries: ExtractedZipEntry[]; totalBytes: number } {
  const archive = readZipDirectory(bytes)
  const entries: ExtractedZipEntry[] = []
  let actualBytes = 0
  for (const entry of archive.entries) {
    if (entry.isDirectory) continue
    const data = extractZipEntry(bytes, entry)
    actualBytes += data.byteLength
    if (actualBytes > MAX_ZIP_UNCOMPRESSED_BYTES) {
      throw new ZipBombError(`zip uncompressed size exceeds ${MAX_ZIP_UNCOMPRESSED_BYTES} bytes`)
    }
    entries.push({ name: entry.name, data })
  }
  return { entries, totalBytes: actualBytes }
}
