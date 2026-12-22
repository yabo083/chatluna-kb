/**
 * Extra text-format parsers shared by the parser worker:
 * RTF, EPUB, ODF (ODT/ODS/ODP), MM/OPML outlines, subtitles, EML, ICS and IPYNB.
 *
 * Container formats reuse the ZIP directory/extraction guards from `security.ts`.
 */

import {
  decodeTextBytes,
  extractZipEntry,
  MAX_ZIP_UNCOMPRESSED_BYTES,
  readZipDirectory,
  SecurityError
} from './security.ts'
import type { ZipEntry } from './security.ts'
import { isRecord, readField } from './unknown.ts'
import type { ParsedDocument } from './types.ts'

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  epub: 'application/epub+zip',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
  rtf: 'application/rtf',
  mm: 'text/x-freemind',
  opml: 'text/x-opml',
  srt: 'application/x-subrip',
  vtt: 'text/vtt',
  ass: 'text/x-ssa',
  lrc: 'text/plain',
  eml: 'message/rfc822',
  ics: 'text/calendar',
  ipynb: 'application/x-ipynb+json'
}

export interface ExtraFormatInput {
  ext: string
  bytes: Uint8Array
  fileName: string
  mime: string
}

export function parseExtraFormat(input: ExtraFormatInput): ParsedDocument | undefined {
  const ext = input.ext.trim().toLowerCase().replace(/^\./u, '')
  if (!Object.hasOwn(MIME_BY_EXT, ext)) return undefined
  const mime = input.mime.trim() !== '' ? input.mime : (MIME_BY_EXT[ext] ?? 'text/plain')
  try {
    switch (ext) {
      case 'rtf':
        return finishDocument(mime, ext, parseRtfBytes(input.bytes))
      case 'epub':
        return finishDocument(mime, ext, parseEpub(input.bytes))
      case 'odt':
      case 'ods':
      case 'odp':
        return finishDocument(mime, ext, parseOdf(input.bytes, ext))
      case 'mm':
        return finishDocument(mime, ext, parseOutlineBytes(input.bytes, 'mm'))
      case 'opml':
        return finishDocument(mime, ext, parseOutlineBytes(input.bytes, 'opml'))
      case 'srt':
        return finishDocument(mime, ext, parseSrt(decodeTextBytes(input.bytes)))
      case 'vtt':
        return finishDocument(mime, ext, parseVtt(decodeTextBytes(input.bytes)))
      case 'ass':
        return finishDocument(mime, ext, parseAss(decodeTextBytes(input.bytes)))
      case 'lrc':
        return finishDocument(mime, ext, parseLrc(decodeTextBytes(input.bytes)))
      case 'eml':
        return finishDocument(mime, ext, parseEml(input.bytes))
      case 'ics': {
        const parsed = parseIcs(decodeTextBytes(input.bytes))
        return finishDocument(mime, ext, parsed.content, parsed.docDate)
      }
      case 'ipynb':
        return finishDocument(mime, ext, parseIpynb(decodeTextBytes(input.bytes)))
      default:
        return undefined
    }
  } catch (error) {
    if (error instanceof SecurityError) throw error
    const detail = error instanceof Error ? error.message : String(error)
    return failedDocument(
      mime,
      `无法解析 ${ext.toUpperCase()} 文件（格式无效或已损坏）/ failed to parse ${ext} file: ${detail.slice(0, 160)}`
    )
  }
}

function finishDocument(mime: string, ext: string, rawContent: string, docDate?: string): ParsedDocument {
  const content = rawContent.replace(/\r\n?/gu, '\n').trim()
  if (content === '') {
    return failedDocument(
      mime,
      `无法从 ${ext.toUpperCase()} 文件提取文本：文件为空或格式无法解析 / no extractable text found in ${ext}`
    )
  }
  return {
    status: 'completed',
    kind: 'text',
    mime,
    content,
    ...(docDate === undefined ? {} : { docDate })
  }
}

function failedDocument(mime: string, errorMessage: string): ParsedDocument {
  return { status: 'failed', kind: 'text', mime, content: '', errorMessage }
}

// ---------------------------------------------------------------------------
// Shared decoders / text helpers
// ---------------------------------------------------------------------------

function bytesToLatin1(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1')
}

function latin1ToBytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length)
  for (let i = 0; i < text.length; i += 1) out[i] = text.charCodeAt(i) & 0xff
  return out
}

const CHARSET_ALIASES: Readonly<Record<string, string>> = {
  gb2312: 'gb18030',
  gbk: 'gb18030',
  'x-gbk': 'gb18030',
  cp936: 'gb18030',
  gb18030: 'gb18030',
  utf8: 'utf-8',
  'utf-8': 'utf-8',
  latin1: 'windows-1252',
  'iso-8859-1': 'windows-1252',
  'iso8859-1': 'windows-1252',
  'windows-1252': 'windows-1252',
  cp1252: 'windows-1252',
  big5: 'big5',
  'shift_jis': 'shift_jis',
  'shift-jis': 'shift_jis',
  sjis: 'shift_jis',
  'windows-31j': 'shift_jis',
  'euc-kr': 'euc-kr',
  'ks_c_5601-1987': 'euc-kr',
  'utf-16': 'utf-16le',
  'utf-16le': 'utf-16le',
  'utf-16be': 'utf-16be'
}

function normalizeCharset(raw: string | undefined): string {
  if (raw === undefined) return 'utf-8'
  const cleaned = raw.trim().replace(/^["']|["']$/gu, '')
  const base = (cleaned.split('*')[0] ?? '').trim().toLowerCase()
  if (base === '') return 'utf-8'
  return CHARSET_ALIASES[base] ?? base
}

function createDecoder(charset: string | undefined): TextDecoder {
  const label = normalizeCharset(charset)
  try {
    return new TextDecoder(label)
  } catch {
    return new TextDecoder('utf-8')
  }
}

function decodeBytes(bytes: Uint8Array, charset: string | undefined): string {
  const text = createDecoder(charset).decode(bytes)
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  mdash: '—',
  ndash: '–',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  copy: '©',
  reg: '®',
  trade: '™',
  middot: '·',
  bull: '•',
  laquo: '«',
  raquo: '»',
  times: '×',
  divide: '÷'
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/gu, (match, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match
  })
}

function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*[A-Za-z]/gu, '')
}

// ---------------------------------------------------------------------------
// Minimal namespace-agnostic XML parser
// ---------------------------------------------------------------------------

interface XmlNode {
  name: string
  attrs: Map<string, string>
  children: Array<XmlNode | string>
}

function localName(raw: string): string {
  const trimmed = raw.trim()
  const colon = trimmed.indexOf(':')
  return (colon === -1 ? trimmed : trimmed.slice(colon + 1)).toLowerCase()
}

function findTagEnd(input: string, start: number): number {
  let quote = ''
  for (let i = start; i < input.length; i += 1) {
    const ch = input[i] ?? ''
    if (quote !== '') {
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '>') return i
  }
  return -1
}

function isSpaceChar(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f'
}

function findWhitespace(input: string): number {
  for (let i = 0; i < input.length; i += 1) {
    if (isSpaceChar(input[i] ?? '')) return i
  }
  return -1
}

function parseXmlAttrs(source: string): Map<string, string> {
  const attrs = new Map<string, string>()
  const len = source.length
  let i = 0
  while (i < len) {
    while (i < len && isSpaceChar(source[i] ?? '')) i += 1
    if (i >= len) break
    const nameStart = i
    while (i < len) {
      const ch = source[i] ?? ''
      if (isSpaceChar(ch) || ch === '=' || ch === '/' || ch === '>') break
      i += 1
    }
    if (i === nameStart) break
    const rawName = source.slice(nameStart, i)
    while (i < len && isSpaceChar(source[i] ?? '')) i += 1
    if ((source[i] ?? '') !== '=') break
    i += 1
    while (i < len && isSpaceChar(source[i] ?? '')) i += 1
    const quote = source[i] ?? ''
    if (quote !== '"' && quote !== "'") break
    i += 1
    const valueEnd = source.indexOf(quote, i)
    if (valueEnd === -1) break
    const value = source.slice(i, valueEnd)
    i = valueEnd + 1
    const name = localName(rawName)
    if (name !== '' && !attrs.has(name)) attrs.set(name, decodeEntities(value))
    const next = source[i] ?? ''
    if (i < len && !isSpaceChar(next) && next !== '/' && next !== '>') break
  }
  return attrs
}

function parseXml(text: string): XmlNode | undefined {
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const len = input.length
  const stack: XmlNode[] = []
  let root: XmlNode | undefined
  let i = 0
  const appendText = (segment: string, decode: boolean): void => {
    if (segment === '') return
    const parent = stack[stack.length - 1]
    if (parent === undefined) return
    const value = decode ? decodeEntities(segment) : segment
    if (value === '') return
    const last = parent.children[parent.children.length - 1]
    if (typeof last === 'string') parent.children[parent.children.length - 1] = last + value
    else parent.children.push(value)
  }
  while (i < len) {
    const lt = input.indexOf('<', i)
    if (lt === -1) {
      appendText(input.slice(i), true)
      break
    }
    if (lt > i) appendText(input.slice(i, lt), true)
    if (input.startsWith('<!--', lt)) {
      const end = input.indexOf('-->', lt + 4)
      i = end === -1 ? len : end + 3
      continue
    }
    if (input.startsWith('<![CDATA[', lt)) {
      const end = input.indexOf(']]>', lt + 9)
      appendText(input.slice(lt + 9, end === -1 ? len : end), false)
      i = end === -1 ? len : end + 3
      continue
    }
    if (input.startsWith('<?', lt)) {
      const end = input.indexOf('?>', lt + 2)
      i = end === -1 ? len : end + 2
      continue
    }
    if (input.startsWith('<!', lt)) {
      const end = findTagEnd(input, lt + 2)
      i = end === -1 ? len : end + 1
      continue
    }
    const gt = findTagEnd(input, lt + 1)
    if (gt === -1) break
    const inner = input.slice(lt + 1, gt)
    i = gt + 1
    if (inner.startsWith('/')) {
      const closeName = localName(inner.slice(1))
      while (stack.length > 0) {
        const node = stack.pop()
        if (node === undefined || node.name === closeName) break
      }
      continue
    }
    const selfClosing = /\/\s*$/u.test(inner)
    const body = (selfClosing ? inner.replace(/\/\s*$/u, '') : inner).trim()
    if (body === '') continue
    const spaceIdx = findWhitespace(body)
    const rawTagName = spaceIdx === -1 ? body : body.slice(0, spaceIdx)
    const attrSource = spaceIdx === -1 ? '' : body.slice(spaceIdx + 1)
    const node: XmlNode = { name: localName(rawTagName), attrs: parseXmlAttrs(attrSource), children: [] }
    if (stack.length > 0) {
      const parent = stack[stack.length - 1]
      if (parent !== undefined) parent.children.push(node)
    } else if (root === undefined) {
      root = node
    }
    if (!selfClosing) {
      if (stack.length >= 512) throw new SecurityError('XML_TOO_DEEP', 'XML nesting exceeds limit')
      stack.push(node)
    }
  }
  return root
}

function nodeAttr(node: XmlNode, name: string): string {
  return node.attrs.get(name) ?? ''
}

function findNodes(root: XmlNode, name: string): XmlNode[] {
  const out: XmlNode[] = []
  const visit = (node: XmlNode): void => {
    if (node.name === name) out.push(node)
    for (const child of node.children) {
      if (typeof child !== 'string') visit(child)
    }
  }
  visit(root)
  return out
}

function findNode(root: XmlNode, name: string): XmlNode | undefined {
  if (root.name === name) return root
  for (const child of root.children) {
    if (typeof child === 'string') continue
    const found = findNode(child, name)
    if (found !== undefined) return found
  }
  return undefined
}

// ---------------------------------------------------------------------------
// ZIP helpers (bounded extraction)
// ---------------------------------------------------------------------------

interface ZipReader {
  read(path: string): Uint8Array | undefined
  names(): string[]
}

function normalizeZipPath(path: string): string {
  return path
    .replace(/\\/gu, '/')
    .replace(/^\.\/+/u, '')
    .replace(/^\/+/u, '')
    .replace(/\/{2,}/gu, '/')
    .toLowerCase()
}

function openZip(bytes: Uint8Array): ZipReader {
  const archive = readZipDirectory(bytes)
  const byName = new Map<string, ZipEntry>()
  const names: string[] = []
  for (const entry of archive.entries) {
    if (entry.isDirectory) continue
    const key = normalizeZipPath(entry.name)
    if (key === '') continue
    names.push(key)
    if (!byName.has(key)) byName.set(key, entry)
  }
  const cache = new Map<string, Uint8Array>()
  let extracted = 0
  return {
    read(path: string): Uint8Array | undefined {
      const key = normalizeZipPath(path)
      const cached = cache.get(key)
      if (cached !== undefined) return cached
      const entry = byName.get(key)
      if (entry === undefined) return undefined
      const data = extractZipEntry(bytes, entry)
      extracted += data.byteLength
      if (extracted > MAX_ZIP_UNCOMPRESSED_BYTES) {
        throw new SecurityError('ZIP_BOMB', `zip uncompressed size exceeds ${MAX_ZIP_UNCOMPRESSED_BYTES} bytes`)
      }
      cache.set(key, data)
      return data
    },
    names(): string[] {
      return names.slice()
    }
  }
}

function safeDecodeUriComponent(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

function resolveZipPath(baseDir: string, reference: string): string | undefined {
  const withoutFragment = (reference.split('#')[0] ?? '').split('?')[0] ?? ''
  const decoded = safeDecodeUriComponent(withoutFragment).replace(/\\/gu, '/')
  if (decoded === '' || decoded.includes('\0')) return undefined
  const parts = decoded.startsWith('/')
    ? []
    : baseDir.split('/').filter((part) => part !== '' && part !== '.')
  for (const segment of decoded.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (parts.length === 0) return undefined
      parts.pop()
      continue
    }
    parts.push(segment)
  }
  if (parts.length === 0) return undefined
  return parts.join('/')
}

function dirnameOf(path: string): string {
  const slash = path.lastIndexOf('/')
  return slash === -1 ? '' : path.slice(0, slash)
}

// ---------------------------------------------------------------------------
// HTML -> structured text (shared by EPUB and EML)
// ---------------------------------------------------------------------------

const HTML_SKIP_TAGS: Readonly<Record<string, true>> = {
  script: true,
  style: true,
  nav: true,
  aside: true,
  footer: true,
  head: true,
  template: true,
  noscript: true
}

const HTML_BLOCK_TAGS: Readonly<Record<string, true>> = {
  p: true,
  div: true,
  section: true,
  article: true,
  blockquote: true,
  pre: true,
  ul: true,
  ol: true,
  dl: true,
  dt: true,
  dd: true,
  table: true,
  thead: true,
  tbody: true,
  tfoot: true,
  tr: true
}

function findClosingHtmlTag(input: string, start: number, tag: string): number {
  const len = input.length
  const tagLen = tag.length
  let pos = start
  while (pos < len) {
    const lt = input.indexOf('<', pos)
    if (lt === -1) return -1
    if (
      (input[lt + 1] ?? '') === '/' &&
      input.slice(lt + 2, lt + 2 + tagLen).toLowerCase() === tag
    ) {
      const after = input[lt + 2 + tagLen] ?? ''
      if (after === '' || after === '>' || after === '/' || isSpaceChar(after)) {
        const gt = findTagEnd(input, lt + 2 + tagLen)
        return gt === -1 ? -1 : gt + 1
      }
    }
    pos = lt + 1
  }
  return -1
}

function htmlHeadingLevel(name: string): number {
  if (name.length !== 2 || name[0] !== 'h') return 0
  const level = Number.parseInt(name[1] ?? '', 10)
  return level >= 1 && level <= 6 ? level : 0
}

function htmlToStructuredText(html: string): string {
  const pieces: string[] = []
  const len = html.length
  let i = 0
  while (i < len) {
    const lt = html.indexOf('<', i)
    if (lt === -1) {
      pieces.push(html.slice(i))
      break
    }
    if (lt > i) pieces.push(html.slice(i, lt))
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4)
      if (end === -1) break
      i = end + 3
      continue
    }
    if (html.startsWith('<![CDATA[', lt)) {
      const end = html.indexOf(']]>', lt + 9)
      pieces.push(html.slice(lt + 9, end === -1 ? len : end))
      if (end === -1) break
      i = end + 3
      continue
    }
    if (html.startsWith('<?', lt)) {
      const end = html.indexOf('?>', lt + 2)
      if (end === -1) break
      i = end + 2
      continue
    }
    if (html.startsWith('<!', lt)) {
      const end = findTagEnd(html, lt + 2)
      if (end === -1) break
      i = end + 1
      continue
    }
    const next = html[lt + 1] ?? ''
    if (next !== '/' && !/[A-Za-z]/u.test(next)) {
      pieces.push('<')
      i = lt + 1
      continue
    }
    const gt = findTagEnd(html, lt + 1)
    if (gt === -1) break
    const tagContent = html.slice(lt + 1, gt).trim()
    i = gt + 1
    if (tagContent === '') continue
    const closing = tagContent.startsWith('/')
    const body = closing ? tagContent.slice(1).trimStart() : tagContent
    let nameEnd = 0
    while (nameEnd < body.length) {
      const ch = body[nameEnd] ?? ''
      if (isSpaceChar(ch) || ch === '/') break
      nameEnd += 1
    }
    if (nameEnd === 0) continue
    const name = body.slice(0, nameEnd).toLowerCase()
    const selfClosing = tagContent.endsWith('/')
    if (!closing && HTML_SKIP_TAGS[name] === true && !selfClosing) {
      const afterClose = findClosingHtmlTag(html, i, name)
      if (afterClose === -1) break
      i = afterClose
      continue
    }
    if (!closing) {
      const level = htmlHeadingLevel(name)
      if (level > 0) pieces.push(`\n\n${'#'.repeat(level)} `)
      else if (name === 'li') pieces.push('\n- ')
      else if (name === 'br') pieces.push('\n')
      else if (name === 'hr') pieces.push('\n\n')
      else if (name === 'td' || name === 'th') pieces.push('\t')
      else if (HTML_BLOCK_TAGS[name] === true) pieces.push('\n')
      continue
    }
    const level = htmlHeadingLevel(name)
    if (level > 0) pieces.push('\n\n')
    else if (name === 'li' || HTML_BLOCK_TAGS[name] === true) pieces.push('\n')
    else if (name === 'td' || name === 'th') pieces.push('\t')
  }
  const decoded = decodeEntities(pieces.join(''))
  return decoded
    .split('\n')
    .map((line) => line.replace(/[ \t]+/gu, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}

// ---------------------------------------------------------------------------
// RTF
// ---------------------------------------------------------------------------

const RTF_CODEPAGES: Readonly<Record<number, string>> = {
  874: 'windows-874',
  932: 'shift_jis',
  936: 'gb18030',
  949: 'euc-kr',
  950: 'big5',
  1250: 'windows-1250',
  1251: 'windows-1251',
  1252: 'windows-1252',
  1253: 'windows-1253',
  1254: 'windows-1254',
  1255: 'windows-1255',
  1256: 'windows-1256',
  1257: 'windows-1257',
  1258: 'windows-1258',
  54936: 'gb18030',
  65001: 'utf-8'
}

const RTF_SKIP_DESTINATIONS: Readonly<Record<string, true>> = {
  fonttbl: true,
  colortbl: true,
  stylesheet: true,
  info: true,
  pict: true,
  object: true,
  datafield: true,
  fldinst: true,
  shppict: true,
  filetbl: true,
  listtable: true,
  listoverridetable: true,
  rsidtbl: true,
  themedata: true,
  colorschememapping: true,
  latentstyles: true,
  datastore: true,
  xmlnstbl: true,
  generator: true,
  footnote: true,
  annotation: true,
  header: true,
  footer: true,
  headerl: true,
  headerr: true,
  headerf: true,
  footerl: true,
  footerr: true,
  footerf: true,
  mmathpr: true,
  pgdsctbl: true,
  revtbl: true
}

function rtfSkipGroup(raw: string, start: number): number {
  let depth = 0
  let i = start
  while (i < raw.length) {
    const ch = raw[i] ?? ''
    if (ch === '\\') {
      if ((raw[i + 1] ?? '') === "'") {
        i += 4
        continue
      }
      i += 2
      continue
    }
    if (ch === '{') {
      depth += 1
      i += 1
      continue
    }
    if (ch === '}') {
      depth -= 1
      i += 1
      if (depth <= 0) return i
      continue
    }
    i += 1
  }
  return raw.length
}

function rtfSkipFallback(raw: string, start: number, count: number): number {
  let i = start
  let remaining = Math.max(0, count)
  while (remaining > 0 && i < raw.length) {
    const ch = raw[i] ?? ''
    if (ch === '\r' || ch === '\n') {
      i += 1
      continue
    }
    if (ch === '\\') {
      const next = raw[i + 1] ?? ''
      if (next === "'") {
        const hex = raw.slice(i + 2, i + 4)
        if (/^[0-9a-fA-F]{2}$/u.test(hex)) {
          i += 4
          remaining -= 1
          continue
        }
        i += 2
        continue
      }
      if (next === '\\' || next === '{' || next === '}' || next === '~' || next === '-' || next === '_') {
        i += 2
        remaining -= 1
        continue
      }
      break
    }
    if (ch === '{' || ch === '}') break
    i += 1
    remaining -= 1
  }
  return i
}

function detectRtfCodepage(raw: string): string {
  const match = /\\ansicpg(\d+)/u.exec(raw)
  if (match === null) return 'windows-1252'
  const numeric = Number.parseInt(match[1] ?? '', 10)
  if (!Number.isFinite(numeric)) return 'windows-1252'
  return RTF_CODEPAGES[numeric] ?? 'windows-1252'
}

function normalizeRtfOutput(text: string): string {
  return text
    .replace(/\r\n?/gu, '\n')
    .replace(/[ \t]+\n/gu, '\n')
    .replace(/\n[ \t]+/gu, '\n')
    .replace(/[ \t]{2,}/gu, ' ')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}

export function parseRtfBytes(bytes: Uint8Array): string {
  const raw = bytesToLatin1(bytes)
  const decoder = createDecoder(detectRtfCodepage(raw))
  const out: string[] = []
  const pending: number[] = []
  const flush = (): void => {
    if (pending.length === 0) return
    out.push(decoder.decode(new Uint8Array(pending)))
    pending.length = 0
  }
  let uc = 1
  let i = 0
  const len = raw.length
  while (i < len) {
    const ch = raw[i] ?? ''
    if (ch === '{') {
      let j = i + 1
      while (j < len && (raw[j] === ' ' || raw[j] === '\t' || raw[j] === '\r' || raw[j] === '\n')) j += 1
      if ((raw[j] ?? '') === '\\') {
        const mark = raw[j + 1] ?? ''
        if (mark === '*') {
          i = rtfSkipGroup(raw, i)
          continue
        }
        if (/[A-Za-z]/u.test(mark)) {
          let k = j + 1
          while (k < len && /[A-Za-z]/u.test(raw[k] ?? '')) k += 1
          const word = raw.slice(j + 1, k).toLowerCase()
          if (Object.hasOwn(RTF_SKIP_DESTINATIONS, word)) {
            i = rtfSkipGroup(raw, i)
            continue
          }
        }
      }
      i += 1
      continue
    }
    if (ch === '}') {
      i += 1
      continue
    }
    if (ch === '\r' || ch === '\n') {
      i += 1
      continue
    }
    if (ch === '\\') {
      const next = raw[i + 1] ?? ''
      if (next === '') {
        i += 1
        continue
      }
      if (next === "'") {
        const hex = raw.slice(i + 2, i + 4)
        if (/^[0-9a-fA-F]{2}$/u.test(hex)) {
          pending.push(Number.parseInt(hex, 16))
          i += 4
          continue
        }
        i += 2
        continue
      }
      if (!/[A-Za-z]/u.test(next)) {
        if (next === '\\' || next === '{' || next === '}') {
          flush()
          out.push(next)
        } else if (next === '~') {
          flush()
          out.push(' ')
        } else if (next === '_') {
          flush()
          out.push('-')
        } else if (next === '\r' || next === '\n') {
          flush()
          out.push('\n')
          if (next === '\r' && (raw[i + 2] ?? '') === '\n') i += 1
        }
        i += 2
        continue
      }
      let k = i + 1
      while (k < len && /[A-Za-z]/u.test(raw[k] ?? '')) k += 1
      const word = raw.slice(i + 1, k).toLowerCase()
      let paramText = ''
      if (k < len && ((raw[k] ?? '') === '-' || /[0-9]/u.test(raw[k] ?? ''))) {
        let n = k + ((raw[k] ?? '') === '-' ? 1 : 0)
        while (n < len && /[0-9]/u.test(raw[n] ?? '')) n += 1
        paramText = raw.slice(k, n)
        k = n
      }
      if ((raw[k] ?? '') === ' ') k += 1
      i = k
      const num = paramText === '' ? undefined : Number.parseInt(paramText, 10)
      if (word === 'uc') {
        if (num !== undefined && Number.isFinite(num)) uc = Math.max(0, num)
        continue
      }
      if (word === 'u') {
        flush()
        const rawCode = num !== undefined && Number.isFinite(num) ? num : 0
        const codeUnit = rawCode < 0 ? rawCode + 65536 : rawCode
        out.push(String.fromCharCode(codeUnit))
        i = rtfSkipFallback(raw, i, uc)
        continue
      }
      flush()
      if (word === 'par' || word === 'line' || word === 'sect' || word === 'page' || word === 'row') {
        out.push('\n')
      } else if (word === 'tab') {
        out.push('\t')
      } else if (word === 'emdash') {
        out.push('—')
      } else if (word === 'endash') {
        out.push('–')
      } else if (word === 'bullet') {
        out.push('•')
      } else if (word === 'lquote') {
        out.push('‘')
      } else if (word === 'rquote') {
        out.push('’')
      } else if (word === 'ldblquote') {
        out.push('“')
      } else if (word === 'rdblquote') {
        out.push('”')
      } else if (word === 'bin') {
        if (num !== undefined && num > 0) i += num
      }
      continue
    }
    const code = ch.charCodeAt(0)
    if (code > 127) {
      pending.push(code & 0xff)
      i += 1
      continue
    }
    flush()
    out.push(ch)
    i += 1
  }
  flush()
  return normalizeRtfOutput(out.join(''))
}

// ---------------------------------------------------------------------------
// EPUB
// ---------------------------------------------------------------------------

const FONT_OBFUSCATION_ALGORITHMS: Readonly<Record<string, true>> = {
  'http://www.idpf.org/2008/embedding': true,
  'http://ns.adobe.com/pdf/enc#rc': true
}

const FONT_MEDIA_TYPES: Readonly<Record<string, true>> = {
  'application/font-woff': true,
  'application/font-woff2': true,
  'application/font-sfnt': true,
  'application/x-font-ttf': true,
  'application/x-font-opentype': true,
  'application/x-font-woff': true,
  'application/vnd.ms-opentype': true
}

function isFontMediaType(mediaType: string): boolean {
  return mediaType.startsWith('font/') || FONT_MEDIA_TYPES[mediaType] === true
}

function hasFontExtension(path: string): boolean {
  return path.endsWith('.otf') || path.endsWith('.ttf') || path.endsWith('.woff') || path.endsWith('.woff2')
}

function encryptionTargetPaths(rawUri: string): string[] {
  const withoutFragment = (rawUri.split('#')[0] ?? '').split('?')[0] ?? ''
  if (withoutFragment === '') return []
  const decoded = safeDecodeUriComponent(withoutFragment).replace(/\\/gu, '/')
  const candidates: string[] = []
  for (const base of ['', 'META-INF']) {
    const resolved = resolveZipPath(base, decoded)
    if (resolved === undefined) continue
    const lower = resolved.toLowerCase()
    if (!candidates.includes(lower)) candidates.push(lower)
  }
  return candidates
}

function assertNoEpubEncryption(zip: ZipReader, fontPaths: ReadonlySet<string>): void {
  const encrypted = zip.read('META-INF/encryption.xml')
  if (encrypted === undefined) return
  const root = parseXml(decodeTextBytes(encrypted))
  if (root === undefined) {
    if (encrypted.byteLength > 0) {
      throw new SecurityError('EPUB_ENCRYPTED', 'EPUB encryption.xml is malformed and cannot be verified')
    }
    return
  }
  for (const data of findNodes(root, 'encrypteddata')) {
    const method = findNode(data, 'encryptionmethod')
    const algorithm = (method === undefined ? '' : nodeAttr(method, 'algorithm')).trim().toLowerCase()
    const cipherRef = findNode(data, 'cipherreference')
    const rawUri = cipherRef === undefined ? '' : nodeAttr(cipherRef, 'uri').trim()
    const targets = encryptionTargetPaths(rawUri)
    const allowedAlgorithm = algorithm !== '' && Object.hasOwn(FONT_OBFUSCATION_ALGORITHMS, algorithm)
    const fontResource = targets.some((path) => fontPaths.has(path) || hasFontExtension(path))
    if (allowedAlgorithm && fontResource) continue
    throw new SecurityError('EPUB_ENCRYPTED', 'EPUB is encrypted (DRM) and cannot be parsed')
  }
}

function parseEpub(bytes: Uint8Array): string {
  const zip = openZip(bytes)
  let opfPath: string | undefined
  const containerBytes = zip.read('META-INF/container.xml')
  if (containerBytes !== undefined) {
    const container = parseXml(decodeTextBytes(containerBytes))
    if (container !== undefined) {
      const rootfile = findNode(container, 'rootfile')
      const fullPath = rootfile === undefined ? '' : nodeAttr(rootfile, 'full-path').trim()
      if (fullPath !== '') opfPath = resolveZipPath('', fullPath)
    }
  }
  let spinePaths: string[] = []
  const fontPaths = new Set<string>()
  if (opfPath !== undefined) {
    const opfBytes = zip.read(opfPath)
    if (opfBytes !== undefined) {
      const opf = parseXml(decodeTextBytes(opfBytes))
      if (opf !== undefined) {
        const baseDir = dirnameOf(opfPath)
        const manifest = new Map<string, string>()
        for (const item of findNodes(opf, 'item')) {
          const id = nodeAttr(item, 'id').trim()
          const href = nodeAttr(item, 'href').trim()
          if (href === '') continue
          const resolved = resolveZipPath(baseDir, href)
          if (resolved === undefined) continue
          if (id !== '') manifest.set(id, resolved)
          const mediaType = nodeAttr(item, 'media-type').trim().toLowerCase()
          if (isFontMediaType(mediaType)) fontPaths.add(resolved.toLowerCase())
        }
        for (const itemref of findNodes(opf, 'itemref')) {
          const idref = nodeAttr(itemref, 'idref').trim()
          const path = idref === '' ? undefined : manifest.get(idref)
          if (path !== undefined) spinePaths.push(path)
        }
      }
    }
  }
  assertNoEpubEncryption(zip, fontPaths)
  if (spinePaths.length === 0) {
    spinePaths = zip.names().filter((name) => name.endsWith('.xhtml') || name.endsWith('.html')).sort()
  }
  const sections: string[] = []
  for (const path of spinePaths) {
    const data = zip.read(path)
    if (data === undefined) continue
    const text = htmlToStructuredText(decodeTextBytes(data))
    if (text !== '') sections.push(text)
  }
  if (sections.length === 0) {
    for (const name of zip.names().filter((entry) => entry.endsWith('.xhtml') || entry.endsWith('.html')).sort()) {
      if (spinePaths.includes(name)) continue
      const data = zip.read(name)
      if (data === undefined) continue
      const text = htmlToStructuredText(decodeTextBytes(data))
      if (text !== '') sections.push(text)
    }
  }
  return sections.join('\n\n')
}

// ---------------------------------------------------------------------------
// ODF: ODT / ODS / ODP
// ---------------------------------------------------------------------------

function assertNoOdfEncryption(zip: ZipReader): void {
  const manifest = zip.read('META-INF/manifest.xml')
  if (manifest === undefined) return
  const text = decodeTextBytes(manifest)
  if (/encryption-data/iu.test(text)) {
    throw new SecurityError('OFFICE_ENCRYPTED', 'encrypted Office document is not supported')
  }
}

function cleanOdfBlock(text: string): string {
  return text
    .replace(/\r\n?/gu, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/gu, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}

function odfInline(node: XmlNode): string {
  let out = ''
  for (const child of node.children) {
    if (typeof child === 'string') {
      out += child
      continue
    }
    switch (child.name) {
      case 's': {
        const count = Number.parseInt(nodeAttr(child, 'c'), 10)
        out += ' '.repeat(Number.isFinite(count) && count > 0 ? Math.min(count, 20) : 1)
        break
      }
      case 'tab':
        out += '\t'
        break
      case 'line-break':
        out += '\n'
        break
      case 'note':
      case 'annotation':
        break
      default:
        out += odfInline(child)
    }
  }
  return out
}

function pushOdfHeading(node: XmlNode, out: string[]): void {
  const text = cleanOdfBlock(odfInline(node)).replace(/\n+/gu, ' ')
  if (text === '') return
  const rawLevel = Number.parseInt(nodeAttr(node, 'outline-level'), 10)
  const level = Number.isFinite(rawLevel) ? Math.min(6, Math.max(1, rawLevel)) : 1
  out.push(`${'#'.repeat(level)} ${text}`)
}

function renderOdfList(node: XmlNode, out: string[], depth: number): void {
  const indent = '  '.repeat(Math.min(depth, 12))
  for (const child of node.children) {
    if (typeof child === 'string') continue
    if (child.name === 'list') {
      renderOdfList(child, out, depth + 1)
      continue
    }
    if (child.name !== 'list-item') {
      const lines: string[] = []
      renderOdtNode(child, lines, depth + 1)
      out.push(...lines)
      continue
    }
    const itemLines: string[] = []
    const flushItem = (): void => {
      const lines = itemLines.splice(0)
      for (let idx = 0; idx < lines.length; idx += 1) {
        out.push(idx === 0 ? `${indent}- ${lines[idx]}` : `${indent}  ${lines[idx]}`)
      }
    }
    for (const itemChild of child.children) {
      if (typeof itemChild === 'string') continue
      if (itemChild.name === 'list') {
        flushItem()
        renderOdfList(itemChild, out, depth + 1)
        continue
      }
      renderOdtNode(itemChild, itemLines, depth + 1)
    }
    flushItem()
  }
}

function collectOdfRows(node: XmlNode, out: XmlNode[]): void {
  for (const child of node.children) {
    if (typeof child === 'string') continue
    if (child.name === 'table-row') {
      out.push(child)
      continue
    }
    if (child.name === 'table' || child.name === 'table-cell' || child.name === 'covered-table-cell') continue
    collectOdfRows(child, out)
  }
}

function collectRowCells(row: XmlNode): XmlNode[] {
  const cells: XmlNode[] = []
  for (const child of row.children) {
    if (typeof child === 'string') continue
    if (child.name === 'table-cell' || child.name === 'covered-table-cell') cells.push(child)
  }
  return cells
}

function renderOdtNode(node: XmlNode, out: string[], listDepth: number): void {
  switch (node.name) {
    case 'h':
      pushOdfHeading(node, out)
      return
    case 'p': {
      const text = cleanOdfBlock(odfInline(node))
      if (text === '') return
      for (const line of text.split('\n')) {
        if (line !== '') out.push(line)
      }
      return
    }
    case 'list':
      renderOdfList(node, out, listDepth)
      return
    case 'table':
      renderOdfTable(node, out, ' | ')
      return
    case 'note':
    case 'annotation':
      return
    default:
      for (const child of node.children) {
        if (typeof child !== 'string') renderOdtNode(child, out, listDepth)
      }
  }
}

function odfCellText(cell: XmlNode): string {
  const lines: string[] = []
  renderOdtNode(cell, lines, 0)
  const joined = lines.map((line) => line.trim()).filter((line) => line !== '').join(' ')
  if (joined !== '') return joined
  for (const key of ['string-value', 'value', 'date-value', 'boolean-value', 'time-value']) {
    const value = nodeAttr(cell, key).trim()
    if (value !== '') return value
  }
  return ''
}

function renderOdfTable(table: XmlNode, out: string[], separator: string): void {
  const rows: XmlNode[] = []
  collectOdfRows(table, rows)
  for (const row of rows) {
    const cells = collectRowCells(row).map((cell) => odfCellText(cell))
    while (cells.length > 0 && (cells[cells.length - 1] ?? '') === '') cells.pop()
    if (cells.length === 0) continue
    out.push(cells.join(separator))
  }
}

function renderOdsContent(root: XmlNode): string {
  const section = findNode(root, 'spreadsheet') ?? root
  const out: string[] = []
  let sheetIndex = 0
  for (const child of section.children) {
    if (typeof child === 'string' || child.name !== 'table') continue
    sheetIndex += 1
    const rows: string[] = []
    const tableRows: XmlNode[] = []
    collectOdfRows(child, tableRows)
    for (const row of tableRows) {
      const cells = collectRowCells(row).map((cell) => odfCellText(cell))
      while (cells.length > 0 && (cells[cells.length - 1] ?? '') === '') cells.pop()
      if (cells.length === 0) continue
      rows.push(cells.join('\t'))
    }
    if (rows.length === 0) continue
    const name = nodeAttr(child, 'name').trim() || `Sheet ${sheetIndex}`
    if (out.length > 0) out.push('')
    out.push(`## ${name}`)
    out.push(...rows)
  }
  return out.join('\n')
}

function collectOdpNotes(node: XmlNode, out: string[]): void {
  for (const child of node.children) {
    if (typeof child === 'string') continue
    if (child.name === 'notes') continue
    if (child.name === 'h' || child.name === 'p' || child.name === 'list' || child.name === 'table') {
      renderOdtNode(child, out, 0)
      continue
    }
    collectOdpNotes(child, out)
  }
}

function renderOdpContent(root: XmlNode): string {
  const section = findNode(root, 'presentation') ?? root
  let pages: XmlNode[] = []
  for (const child of section.children) {
    if (typeof child !== 'string' && child.name === 'page') pages.push(child)
  }
  if (pages.length === 0) pages = findNodes(section, 'page')
  const out: string[] = []
  pages.forEach((page, index) => {
    const contentLines: string[] = []
    const notesLines: string[] = []
    const visit = (node: XmlNode): void => {
      for (const child of node.children) {
        if (typeof child === 'string') continue
        if (child.name === 'notes') {
          collectOdpNotes(child, notesLines)
          continue
        }
        if (child.name === 'h' || child.name === 'p' || child.name === 'list' || child.name === 'table') {
          renderOdtNode(child, contentLines, 0)
          continue
        }
        visit(child)
      }
    }
    visit(page)
    if (contentLines.length === 0 && notesLines.length === 0) return
    const pageName = nodeAttr(page, 'name').trim() || `Slide ${index + 1}`
    if (out.length > 0) out.push('')
    out.push(`## ${pageName}`)
    out.push(...contentLines)
    if (notesLines.length > 0) {
      out.push('### Notes')
      out.push(...notesLines)
    }
  })
  return out.join('\n')
}

function parseOdf(bytes: Uint8Array, ext: string): string {
  const zip = openZip(bytes)
  assertNoOdfEncryption(zip)
  const contentBytes = zip.read('content.xml')
  if (contentBytes === undefined) return ''
  const root = parseXml(decodeTextBytes(contentBytes))
  if (root === undefined) return ''
  if (ext === 'ods') return renderOdsContent(root)
  if (ext === 'odp') return renderOdpContent(root)
  const section = findNode(root, 'text') ?? root
  const lines: string[] = []
  renderOdtNode(section, lines, 0)
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// FreeMind (.mm) and OPML outlines
// ---------------------------------------------------------------------------

function outlineLabel(node: XmlNode, allowTitle: boolean): string {
  const text = nodeAttr(node, 'text').replace(/\s+/gu, ' ').trim()
  if (text !== '') return text
  if (!allowTitle) return ''
  return (nodeAttr(node, 'title') || nodeAttr(node, '_title')).replace(/\s+/gu, ' ').trim()
}

function renderOutline(node: XmlNode, depth: number, out: string[], tag: string, allowTitle: boolean): void {
  const label = outlineLabel(node, allowTitle)
  if (label !== '') out.push(`${'  '.repeat(Math.min(depth, 32))}- ${label}`)
  for (const child of node.children) {
    if (typeof child !== 'string' && child.name === tag) {
      renderOutline(child, depth + 1, out, tag, allowTitle)
    }
  }
}

function parseOutlineBytes(bytes: Uint8Array, kind: 'mm' | 'opml'): string {
  const root = parseXml(decodeTextBytes(bytes))
  if (root === undefined) return ''
  const out: string[] = []
  if (kind === 'mm') {
    const container = findNode(root, 'map') ?? root
    for (const child of container.children) {
      if (typeof child !== 'string' && child.name === 'node') {
        renderOutline(child, 0, out, 'node', false)
      }
    }
    return out.join('\n')
  }
  const body = findNode(root, 'body') ?? root
  const top: XmlNode[] = []
  for (const child of body.children) {
    if (typeof child !== 'string' && child.name === 'outline') top.push(child)
  }
  if (top.length === 0) {
    const first = findNode(root, 'outline')
    if (first !== undefined) top.push(first)
  }
  for (const outline of top) renderOutline(outline, 0, out, 'outline', true)
  return out.join('\n')
}

// ---------------------------------------------------------------------------
// Subtitles: SRT / VTT / ASS / LRC
// ---------------------------------------------------------------------------

function stripBracedTags(text: string): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    const open = text.indexOf('{', i)
    if (open === -1) {
      out += text.slice(i)
      break
    }
    if ((text[open + 1] ?? '') !== '\\') {
      out += text.slice(i, open + 1)
      i = open + 1
      continue
    }
    out += text.slice(i, open)
    const close = text.indexOf('}', open + 2)
    if (close === -1) {
      out += text.slice(open)
      break
    }
    i = close + 1
  }
  return out
}

function stripAngleTags(text: string): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    const lt = text.indexOf('<', i)
    if (lt === -1) {
      out += text.slice(i)
      break
    }
    out += text.slice(i, lt)
    const gt = text.indexOf('>', lt + 1)
    if (gt === -1) {
      out += text.slice(lt)
      break
    }
    i = gt + 1
  }
  return out
}

function cleanSubtitleLine(line: string): string {
  const withoutTags = stripAngleTags(stripBracedTags(line))
  return decodeEntities(withoutTags).replace(/\s+/gu, ' ').trim()
}

const CJK_CHAR = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/u
const SENTENCE_END = /[.!?。！？…]["'”’」』）)]?$/u

function mergeSubtitleLines(rawLines: readonly string[]): string {
  const deduped: string[] = []
  for (const raw of rawLines) {
    const line = raw.replace(/\s+/gu, ' ').trim()
    if (line === '') continue
    if (deduped[deduped.length - 1] === line) continue
    deduped.push(line)
  }
  const paragraphs: string[] = []
  let current = ''
  for (const line of deduped) {
    if (current === '') {
      current = line
      continue
    }
    const left = current[current.length - 1] ?? ''
    const right = line[0] ?? ''
    const joiner = CJK_CHAR.test(left) || CJK_CHAR.test(right) ? '' : ' '
    current += joiner + line
    if (SENTENCE_END.test(current)) {
      paragraphs.push(current)
      current = ''
    }
  }
  if (current !== '') paragraphs.push(current)
  return paragraphs.join('\n')
}

function parseSrt(text: string): string {
  const blocks = text.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n').split(/\n{2,}/u)
  const lines: string[] = []
  for (const block of blocks) {
    const blockLines = block.split('\n').map((line) => line.trim()).filter((line) => line !== '')
    if (blockLines.length === 0) continue
    let idx = 0
    if (/^\d+$/u.test(blockLines[0] ?? '')) idx = 1
    if ((blockLines[idx] ?? '').includes('-->')) idx += 1
    for (; idx < blockLines.length; idx += 1) {
      const line = blockLines[idx] ?? ''
      if (line.includes('-->')) continue
      const cleaned = cleanSubtitleLine(line)
      if (cleaned !== '') lines.push(cleaned)
    }
  }
  return mergeSubtitleLines(lines)
}

function parseVtt(text: string): string {
  const blocks = text.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n').split(/\n{2,}/u)
  const lines: string[] = []
  let firstBlock = true
  for (const block of blocks) {
    const blockLines = block.split('\n').map((line) => line.trim()).filter((line) => line !== '')
    if (blockLines.length === 0) continue
    const first = blockLines[0] ?? ''
    if (firstBlock && /^WEBVTT\b/u.test(first)) {
      firstBlock = false
      if (!blockLines.some((line) => line.includes('-->'))) continue
    }
    firstBlock = false
    if (/^(?:NOTE|STYLE|REGION)\b/u.test(first)) continue
    const tsIndex = blockLines.findIndex((line) => line.includes('-->'))
    if (tsIndex === -1) continue
    for (let i = tsIndex + 1; i < blockLines.length; i += 1) {
      const cleaned = cleanSubtitleLine(blockLines[i] ?? '')
      if (cleaned !== '') lines.push(cleaned)
    }
  }
  return mergeSubtitleLines(lines)
}

function splitFields(value: string, sections: number): string[] {
  if (sections <= 1) return [value]
  const out: string[] = []
  let start = 0
  for (let i = 0; i < value.length && out.length < sections - 1; i += 1) {
    if (value[i] === ',') {
      out.push(value.slice(start, i))
      start = i + 1
    }
  }
  out.push(value.slice(start))
  return out
}

function cleanAssText(raw: string): string[] {
  const cleaned = stripBracedTags(raw)
    .replace(/\\[Nn]/gu, '\n')
    .replace(/\\h/gu, ' ')
  const out: string[] = []
  for (const part of cleaned.split('\n')) {
    const line = cleanSubtitleLine(part)
    if (line !== '') out.push(line)
  }
  return out
}

function parseAss(text: string): string {
  const lines = text.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n').split('\n')
  const outLines: string[] = []
  let inEvents = false
  let formatFields: string[] = []
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (line === '') continue
    if (line.startsWith('[') && line.endsWith(']')) {
      inEvents = line.toLowerCase() === '[events]'
      continue
    }
    if (!inEvents) continue
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const key = line.slice(0, colon).trim().toLowerCase()
    const value = line.slice(colon + 1).trimStart()
    if (key === 'format') {
      formatFields = value.split(',').map((field) => field.trim().toLowerCase())
      continue
    }
    if (key !== 'dialogue') continue
    const sections = formatFields.length > 0 ? formatFields.length : 10
    const fields = splitFields(value, sections)
    const textIndex = formatFields.length > 0 ? formatFields.indexOf('text') : -1
    const textRaw = textIndex >= 0 ? (fields[textIndex] ?? '') : (fields[fields.length - 1] ?? '')
    outLines.push(...cleanAssText(textRaw))
  }
  return mergeSubtitleLines(outLines)
}

function parseLrc(text: string): string {
  const rawLines = text.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n').split('\n')
  const timed: Array<{ time: number; text: string }> = []
  const plain: string[] = []
  for (const rawLine of rawLines) {
    const line = rawLine.trim()
    if (line === '') continue
    if (/^\[[a-zA-Z]{1,12}:[^\]]*\]$/u.test(line)) continue
    const times: number[] = []
    const withoutTimes = line
      .replace(
        /\[(?:(\d{1,3}):)?(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/gu,
        (
          match,
          hoursRaw: string | undefined,
          minRaw: string,
          secRaw: string,
          fracRaw: string | undefined
        ) => {
          const min = Number.parseInt(minRaw, 10)
          const sec = Number.parseInt(secRaw, 10)
          if (!Number.isFinite(min) || !Number.isFinite(sec)) return match
          let frac = 0
          if (fracRaw !== undefined && fracRaw !== '') {
            frac = Number.parseInt(fracRaw.padEnd(3, '0').slice(0, 3), 10) / 1000
          }
          const hours = hoursRaw === undefined ? 0 : Number.parseInt(hoursRaw, 10)
          times.push((Number.isFinite(hours) ? hours : 0) * 3600 + min * 60 + sec + frac)
          return ''
        }
      )
    const cleaned = cleanSubtitleLine(withoutTimes)
    if (times.length > 0) {
      if (cleaned === '') continue
      for (const time of times) timed.push({ time, text: cleaned })
    } else if (cleaned !== '') {
      plain.push(cleaned)
    }
  }
  if (timed.length === 0) return mergeSubtitleLines(plain)
  timed.sort((left, right) => left.time - right.time)
  return mergeSubtitleLines(timed.map((entry) => entry.text))
}

// ---------------------------------------------------------------------------
// EML (RFC 822 / MIME)
// ---------------------------------------------------------------------------

function decodeBase64Text(text: string): Uint8Array {
  const clean = text.replace(/\s+/gu, '')
  const buffer = Buffer.from(clean, 'base64')
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
}

function decodeQuotedPrintable(text: string): Uint8Array {
  const out: number[] = []
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? ''
    if (ch === '=') {
      const next = text[i + 1] ?? ''
      if (next === '\n') {
        i += 1
        continue
      }
      const hex = text.slice(i + 1, i + 3)
      if (/^[0-9a-fA-F]{2}$/u.test(hex)) {
        out.push(Number.parseInt(hex, 16))
        i += 2
        continue
      }
    }
    out.push(text.charCodeAt(i) & 0xff)
  }
  return new Uint8Array(out)
}

function decodeQEncoding(payload: string): Uint8Array {
  const bytes: number[] = []
  for (let i = 0; i < payload.length; i += 1) {
    const ch = payload[i] ?? ''
    if (ch === '_') {
      bytes.push(0x20)
      continue
    }
    if (ch === '=') {
      const hex = payload.slice(i + 1, i + 3)
      if (/^[0-9a-fA-F]{2}$/u.test(hex)) {
        bytes.push(Number.parseInt(hex, 16))
        i += 2
        continue
      }
    }
    bytes.push(ch.charCodeAt(0) & 0xff)
  }
  return new Uint8Array(bytes)
}

function decodeHeaderChunk(chunk: string): string {
  if (chunk === '') return ''
  let hasHigh = false
  for (let i = 0; i < chunk.length; i += 1) {
    if (chunk.charCodeAt(i) > 127) {
      hasHigh = true
      break
    }
  }
  if (!hasHigh) return chunk
  const bytes = latin1ToBytes(chunk)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return createDecoder('windows-1252').decode(bytes)
  }
}

const ENCODED_WORD_SPLIT = /(=\?[^?\s]+\?[bBqQ]\?[^?\s]*\?=)/gu
const ENCODED_WORD_FULL = /^=\?([^?\s]+)\?([bBqQ])\?([^?\s]*)\?=$/u

function decodeEncodedWords(value: string): string {
  if (!value.includes('=?')) return decodeHeaderChunk(value)
  const compact = value.replace(/(\?=)\s+(?==\?)/gu, '$1')
  const tokens = compact.split(ENCODED_WORD_SPLIT)
  let out = ''
  for (const token of tokens) {
    if (token === '') continue
    const encoded = ENCODED_WORD_FULL.exec(token)
    if (encoded === null) {
      out += decodeHeaderChunk(token)
      continue
    }
    const charset = encoded[1] ?? ''
    const encoding = (encoded[2] ?? '').toLowerCase()
    const payload = encoded[3] ?? ''
    const bytes = encoding === 'b' ? decodeBase64Text(payload) : decodeQEncoding(payload)
    out += decodeBytes(bytes, charset)
  }
  return out
}

function parseHeaderBlock(block: string): Map<string, string[]> {
  const map = new Map<string, string[]>()
  let currentName = ''
  let currentValue = ''
  const commit = (): void => {
    if (currentName === '') return
    const list = map.get(currentName)
    const value = currentValue.trim()
    if (list === undefined) map.set(currentName, [value])
    else list.push(value)
  }
  for (const line of block.split('\n')) {
    if (line.startsWith(' ') || line.startsWith('\t')) {
      if (currentName !== '') currentValue += line
      continue
    }
    commit()
    const colon = line.indexOf(':')
    if (colon <= 0) {
      currentName = ''
      currentValue = ''
      continue
    }
    currentName = line.slice(0, colon).trim().toLowerCase()
    currentValue = line.slice(colon + 1).trimStart()
  }
  commit()
  return map
}

function splitHeadersBody(text: string): { headerBlock: string; body: string } {
  if (text.startsWith('\n')) return { headerBlock: '', body: text.slice(1) }
  const idx = text.indexOf('\n\n')
  if (idx === -1) return { headerBlock: text, body: '' }
  return { headerBlock: text.slice(0, idx), body: text.slice(idx + 2) }
}

function headerFirst(headers: ReadonlyMap<string, readonly string[]>, name: string): string | undefined {
  const values = headers.get(name.toLowerCase())
  if (values === undefined || values.length === 0) return undefined
  return values[0]
}

function headerText(headers: ReadonlyMap<string, readonly string[]>, name: string): string {
  const values = headers.get(name.toLowerCase())
  if (values === undefined) return ''
  return decodeEncodedWords(values.join(', ')).trim()
}

function splitSemicolon(raw: string): string[] {
  const parts: string[] = []
  let current = ''
  let quote = ''
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] ?? ''
    if (quote !== '') {
      current += ch
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === ';') {
      parts.push(current)
      current = ''
      continue
    }
    current += ch
  }
  parts.push(current)
  return parts
}

function parseContentType(raw: string | undefined): { type: string; params: Record<string, string> } {
  if (raw === undefined || raw.trim() === '') return { type: 'text/plain', params: {} }
  const parts = splitSemicolon(raw)
  const type = (parts[0] ?? '').trim().toLowerCase()
  const params: Record<string, string> = {}
  for (const segment of parts.slice(1)) {
    const eq = segment.indexOf('=')
    if (eq <= 0) continue
    const key = segment.slice(0, eq).trim().toLowerCase()
    let value = segment.slice(eq + 1).trim()
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1).replace(/\\(.)/gu, '$1')
    }
    params[key] = value
  }
  return { type, params }
}

function splitMultipart(body: string, boundary: string): string[] {
  const delimiter = `--${boundary}`
  const closing = `${delimiter}--`
  const parts: string[] = []
  let current: string[] | undefined
  for (const line of body.split('\n')) {
    const trimmed = line.trimEnd()
    if (trimmed === closing) {
      if (current !== undefined) parts.push(current.join('\n'))
      current = undefined
      break
    }
    if (trimmed === delimiter) {
      if (current !== undefined) parts.push(current.join('\n'))
      current = []
      continue
    }
    if (current !== undefined) current.push(line)
  }
  if (current !== undefined && current.length > 0) parts.push(current.join('\n'))
  return parts
}

interface MailAccum {
  plain: string[]
  html: string[]
}

function collectMailPart(
  headers: ReadonlyMap<string, readonly string[]>,
  body: string,
  accum: MailAccum,
  depth: number
): void {
  if (depth > 8) return
  const disposition = headerFirst(headers, 'content-disposition') ?? ''
  if (/^\s*attachment\b/iu.test(disposition)) return
  const contentType = parseContentType(headerFirst(headers, 'content-type'))
  const type = contentType.type
  if (type.startsWith('multipart/')) {
    const boundary = contentType.params['boundary']
    if (boundary === undefined || boundary === '') return
    for (const part of splitMultipart(body, boundary)) {
      const split = splitHeadersBody(part)
      collectMailPart(parseHeaderBlock(split.headerBlock), split.body, accum, depth + 1)
    }
    return
  }
  if (type === 'message/rfc822') {
    const split = splitHeadersBody(body)
    collectMailPart(parseHeaderBlock(split.headerBlock), split.body, accum, depth + 1)
    return
  }
  if (type !== 'text/plain' && type !== 'text/html') return
  const cte = (headerFirst(headers, 'content-transfer-encoding') ?? '').trim().toLowerCase()
  let bytes: Uint8Array
  if (cte === 'base64') bytes = decodeBase64Text(body)
  else if (cte === 'quoted-printable') bytes = decodeQuotedPrintable(body)
  else bytes = latin1ToBytes(body)
  const decoded = decodeBytes(bytes, contentType.params['charset'])
  if (type === 'text/plain') accum.plain.push(decoded)
  else accum.html.push(decoded)
}

function parseEml(bytes: Uint8Array): string {
  const text = bytesToLatin1(bytes).replace(/\r\n?/gu, '\n')
  const top = splitHeadersBody(text)
  const headers = parseHeaderBlock(top.headerBlock)
  const accum: MailAccum = { plain: [], html: [] }
  collectMailPart(headers, top.body, accum, 0)
  const plainText = accum.plain
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .join('\n\n')
  const htmlText = accum.html
    .map((part) => htmlToStructuredText(part))
    .filter((part) => part !== '')
    .join('\n\n')
  const bodyText = plainText !== '' ? plainText : htmlText
  const lines: string[] = []
  const subject = headerText(headers, 'subject')
  if (subject !== '') lines.push(`Subject: ${subject}`)
  const from = headerText(headers, 'from')
  if (from !== '') lines.push(`From: ${from}`)
  const to = headerText(headers, 'to')
  if (to !== '') lines.push(`To: ${to}`)
  const date = headerText(headers, 'date')
  if (date !== '') lines.push(`Date: ${date}`)
  const headerOut = lines.join('\n')
  if (headerOut === '') return bodyText
  if (bodyText === '') return headerOut
  return `${headerOut}\n\n${bodyText}`
}

// ---------------------------------------------------------------------------
// ICS
// ---------------------------------------------------------------------------

function unescapeIcsText(value: string): string {
  return value.replace(/\\([nN,;\\])/gu, (_match, char: string) => {
    if (char === 'n' || char === 'N') return '\n'
    return char
  })
}

function parseIcsDate(raw: string): { display: string; date: string } | undefined {
  const value = raw.trim()
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?Z?)?$/u.exec(value)
  if (match === null) return undefined
  const year = match[1] ?? ''
  const month = match[2] ?? ''
  const day = match[3] ?? ''
  const monthNum = Number.parseInt(month, 10)
  const dayNum = Number.parseInt(day, 10)
  if (!Number.isFinite(monthNum) || !Number.isFinite(dayNum)) return undefined
  if (monthNum < 1 || monthNum > 12 || dayNum < 1 || dayNum > 31) return undefined
  const date = `${year}-${month}-${day}`
  const hour = match[4]
  const minute = match[5]
  if (hour === undefined || minute === undefined) return { display: date, date }
  const utc = value.endsWith('Z') ? ' UTC' : ''
  return { display: `${date} ${hour}:${minute}${utc}`, date }
}

function splitIcsProperty(line: string): { name: string; value: string } | undefined {
  let quote = ''
  let colon = -1
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? ''
    if (quote !== '') {
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"') {
      quote = ch
      continue
    }
    if (ch === ':') {
      colon = i
      break
    }
  }
  if (colon <= 0) return undefined
  const head = line.slice(0, colon)
  const value = line.slice(colon + 1)
  const name = (head.split(';')[0] ?? '').trim().toUpperCase()
  if (name === '') return undefined
  return { name, value }
}

interface IcsEvent {
  summary: string
  start: string
  end: string
  location: string
  description: string
}

function parseIcs(text: string): { content: string; docDate?: string } {
  const normalized = text.replace(/^\uFEFF/u, '').replace(/\r?\n[ \t]/gu, '').replace(/\r\n?/gu, '\n')
  const events: IcsEvent[] = []
  let current: IcsEvent | undefined
  let inEvent = false
  let inAlarm = false
  let docDate: string | undefined
  for (const line of normalized.split('\n')) {
    const upper = line.trim().toUpperCase()
    if (inAlarm) {
      if (upper === 'END:VALARM') inAlarm = false
      continue
    }
    if (upper === 'BEGIN:VALARM') {
      if (inEvent) inAlarm = true
      continue
    }
    if (upper === 'BEGIN:VEVENT') {
      inEvent = true
      current = { summary: '', start: '', end: '', location: '', description: '' }
      continue
    }
    if (upper === 'END:VEVENT') {
      if (current !== undefined) events.push(current)
      current = undefined
      inEvent = false
      continue
    }
    if (!inEvent || current === undefined) continue
    const prop = splitIcsProperty(line)
    if (prop === undefined) continue
    switch (prop.name) {
      case 'SUMMARY':
        current.summary = unescapeIcsText(prop.value).trim()
        break
      case 'DTSTART': {
        const parsed = parseIcsDate(prop.value)
        current.start = parsed === undefined ? prop.value.trim() : parsed.display
        if (docDate === undefined && parsed !== undefined) docDate = parsed.date
        break
      }
      case 'DTEND': {
        const parsed = parseIcsDate(prop.value)
        current.end = parsed === undefined ? prop.value.trim() : parsed.display
        break
      }
      case 'LOCATION':
        current.location = unescapeIcsText(prop.value).trim()
        break
      case 'DESCRIPTION':
        current.description = unescapeIcsText(prop.value).trim()
        break
      default:
        break
    }
  }
  const blocks = events.map((event) => {
    const lines: string[] = [event.summary === '' ? '## (untitled event)' : `## ${event.summary}`]
    const times: string[] = []
    if (event.start !== '') times.push(event.start)
    if (event.end !== '') times.push(event.end)
    if (times.length > 0) lines.push(`Time: ${times.join(' - ')}`)
    if (event.location !== '') lines.push(`Location: ${event.location}`)
    if (event.description !== '') lines.push(`Description: ${event.description}`)
    return lines.join('\n')
  })
  const content = blocks.join('\n\n')
  if (docDate === undefined) return { content }
  return { content, docDate }
}

// ---------------------------------------------------------------------------
// IPYNB
// ---------------------------------------------------------------------------

const MAX_IPYNB_OUTPUT_CHARS = 20_000
const MAX_IPYNB_TOTAL_CHARS = 200_000

function notebookSource(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value.filter((line): line is string => typeof line === 'string').join('')
  }
  return ''
}

function truncateNotebookText(text: string, limit: number): string {
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n… [已截断 / truncated]`
}

function notebookOutputBlocks(output: unknown): string[] {
  if (!isRecord(output)) return []
  const blocks: string[] = []
  const type = readField(output, 'output_type')
  if (type === 'stream') {
    const text = notebookSource(readField(output, 'text'))
    if (text.trim() !== '') blocks.push(truncateNotebookText(text.trimEnd(), MAX_IPYNB_OUTPUT_CHARS))
    return blocks
  }
  if (type === 'error') {
    const tracebackRaw = readField(output, 'traceback')
    const traceback = Array.isArray(tracebackRaw)
      ? tracebackRaw.filter((line): line is string => typeof line === 'string').join('\n')
      : notebookSource(tracebackRaw)
    const cleaned = stripAnsi(traceback).trim()
    const ename = readField(output, 'ename')
    const evalue = readField(output, 'evalue')
    const fallback = `${typeof ename === 'string' ? ename : ''}: ${typeof evalue === 'string' ? evalue : ''}`.trim()
    const text = cleaned !== '' ? cleaned : fallback.replace(/^:\s*$/u, '')
    if (text !== '') blocks.push(truncateNotebookText(text, MAX_IPYNB_OUTPUT_CHARS))
    return blocks
  }
  if (type === 'execute_result' || type === 'display_data') {
    const data = readField(output, 'data')
    if (!isRecord(data)) return blocks
    const textPlain = notebookSource(readField(data, 'text/plain'))
    if (textPlain.trim() !== '') {
      blocks.push(truncateNotebookText(textPlain.trimEnd(), MAX_IPYNB_OUTPUT_CHARS))
    }
    const hasImage = Object.keys(data).some((key) => key.toLowerCase().startsWith('image/'))
    if (hasImage) blocks.push('[图像输出已省略]')
    return blocks
  }
  return blocks
}

function parseIpynb(text: string): string {
  const parsed: unknown = JSON.parse(text)
  const cells = readField(parsed, 'cells')
  if (!Array.isArray(cells)) throw new Error('notebook cells are missing or invalid')
  const blocks: string[] = []
  for (const rawCell of cells) {
    if (!isRecord(rawCell)) continue
    const cellType = readField(rawCell, 'cell_type')
    const source = notebookSource(readField(rawCell, 'source'))
    if (cellType === 'markdown') {
      const markdown = source.trim()
      if (markdown !== '') blocks.push(markdown)
      continue
    }
    if (cellType === 'raw') {
      const rawText = source.trim()
      if (rawText !== '') blocks.push(rawText)
      continue
    }
    if (cellType !== 'code') continue
    const code = source.trimEnd()
    if (code.trim() !== '') blocks.push(`\`\`\`\n${code}\n\`\`\``)
    const outputs = readField(rawCell, 'outputs')
    if (!Array.isArray(outputs)) continue
    for (const output of outputs) {
      for (const block of notebookOutputBlocks(output)) blocks.push(block)
    }
  }
  const content = blocks.join('\n\n')
  if (content.length <= MAX_IPYNB_TOTAL_CHARS) return content
  return `${content.slice(0, MAX_IPYNB_TOTAL_CHARS)}\n\n… [内容已截断 / content truncated]`
}
